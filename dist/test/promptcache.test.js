/**
 * K4: Claude Code's own cache clock and miss causes.
 *
 * Claude Code 2.1.333 hands a mod `promptCache` (`isWarm`, `expiresAt` in
 * ms, `ttl`, `lastMissCauses`, `recacheTokens`; read from the 2.1.334
 * binary), and the status line has carried `prompt_cache` (with
 * `miss_causes`, the session's misses per cause) since at least 2.1.311.
 * These check that the mod's misses reach the miss log once, that
 * `cache-misses` gives each miss Claude Code's cause where it named one and
 * the transcript's otherwise (and says which), that keep-warm stands down
 * when Claude Code keeps the cache warm by itself, and that an older Claude
 * Code (no `promptCache`, no flag) changes nothing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { diagnosedMisses, recordMiss, recordModMiss, statedMisses } from "../missledger.js";
import { attachStated, cacheMisses, keepaliveNote, renderCacheMisses, rewritesInTranscript } from "../cachemisses.js";
import { readCacheKeepalive } from "../claudedir.js";
import { promptCacheOf } from "../modmeasure.js";
import { band, cacheExpiry, cacheLine, claudeKeepsWarm, keepWarmRefusal, keepWarmStatusText, keepWarmStep } from "../mod/logic.js";
import { sandboxEnv } from "./sandbox.js";
const cliPath = join(fileURLToPath(new URL(".", import.meta.url)), "..", "cli.js");
const MIN = 60_000;
const logIn = () => join(mkdtempSync(join(tmpdir(), "cd-k4-log-")), "misses.jsonl");
const lines = (p) => readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
// Three days back, on the hour: inside the 30-day window.
const T0 = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3 * 86_400_000;
const M = "claude-opus-5-5";
let n = 0;
function reply(at, read, write, extra = {}) {
    return JSON.stringify({
        type: "assistant",
        timestamp: new Date(at).toISOString(),
        message: { id: `msg_k4_${n++}`, role: "assistant", model: M, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: write } } },
        ...extra,
    });
}
/** A transcript named `<sid>.jsonl`: the session id `cache-misses` matches the miss log by. */
function transcript(sid, rows) {
    const p = join(mkdtempSync(join(tmpdir(), "cd-k4-t-")), `${sid}.jsonl`);
    writeFileSync(p, rows.join("\n") + "\n");
    return p;
}
// -- What Claude Code sends -------------------------------------------------------------
test("promptCacheOf: the 2.1.334 shape is read; a missing or odd one is nothing", () => {
    const now = T0;
    assert.deepEqual(promptCacheOf({ isWarm: true, expiresAt: now + 50 * MIN, ttl: "1h", lastMissCauses: ["tools_changed", "Robert'); DROP"], recacheTokens: 400_000 }, now), { isWarm: true, expiresAt: now + 50 * MIN, ttlMs: 60 * MIN, lastMissCauses: ["tools_changed"] });
    assert.deepEqual(promptCacheOf({ isWarm: false, ttl: "5m" }, now), { isWarm: false, ttlMs: 5 * MIN }, "no expiresAt: the last reply reported no cache tokens");
    // Seconds instead of ms, or far ahead: no expiry.
    assert.equal(promptCacheOf({ isWarm: true, expiresAt: Math.floor(now / 1000) + 3000, ttl: "1h" }, now).expiresAt, undefined);
    assert.equal(promptCacheOf({ isWarm: true, expiresAt: now + 5 * 3_600_000, ttl: "1h" }, now).expiresAt, undefined);
    for (const v of [undefined, null, "warm", [], { ttl: "1h" }])
        assert.equal(promptCacheOf(v, now), undefined);
});
// -- The miss log, from the mod --------------------------------------------------------------
test("the mod's misses: Claude Code's causes on the transcript's newest re-write, once; nothing before a miss or for a session the status line logs", () => {
    const path = logIn();
    const pc = (causes) => ({ isWarm: true, expiresAt: T0 + 50 * MIN, ttl: "1h", ...(causes ? { lastMissCauses: causes } : {}) });
    const rw = (sec, write) => ({ at: T0 + sec * 1000, write });
    // No miss named yet, or none in the transcript: nothing written.
    assert.equal(recordModMiss(pc(), "s1", M, [rw(60, 300_000)], T0, path), 0);
    assert.equal(recordModMiss(pc(["tools_changed"]), "s1", M, [], T0, path), 0);
    assert.equal(existsSync(path), false);
    // The first line takes only the newest re-write: the older ones may predate these causes.
    assert.equal(recordModMiss(pc(["tools_changed"]), "s1", M, [rw(60, 300_000), rw(600, 310_000)], T0, path), 1);
    // The next turn, no new re-write: the same miss, not written again.
    assert.equal(recordModMiss(pc(["tools_changed"]), "s1", M, [rw(60, 300_000), rw(600, 310_000)], T0, path), 0);
    // Two new re-writes in one turn: the newest takes the causes, the other is counted as not seen.
    assert.equal(recordModMiss(pc(["ttl_expired_1h"]), "s1", M, [rw(60, 300_000), rw(600, 310_000), rw(900, 100_000), rw(1200, 320_000)], T0, path), 1);
    const got = lines(path);
    assert.deepEqual(got.map((l) => [l.at, l.causes, l.n, l.tok, l.src, l.ttl]), [
        [Math.floor((T0 + 600_000) / 1000), ["tools_changed"], 1, 310_000, "mod", "1h"],
        [Math.floor((T0 + 1_200_000) / 1000), ["ttl_expired_1h"], 3, 730_000, "mod", "1h"],
    ]);
    const d = diagnosedMisses(0, path);
    assert.equal(d.misses, 3);
    assert.equal(d.tokens, 730_000);
    assert.deepEqual(d.byCause.map((c) => [c.cause, c.misses]).sort(), [["tools_changed", 1], ["ttl_expired_1h", 1], ["unseen", 1]]);
    // A session the status line logs (the terminal): the mod writes nothing more for it, and its earlier mod lines step aside.
    recordMiss({ warm: true, ttl: "1h", misses: 4, miss_recache_tokens: 900_000, last_miss_at: Math.floor(T0 / 1000) + 1500, last_miss_cause: { causes: ["model_changed"] } }, "s1", M, T0, path);
    assert.equal(recordModMiss(pc(["model_changed"]), "s1", M, [rw(1600, 300_000)], T0, path), 0);
    const after = diagnosedMisses(0, path);
    assert.equal(after.misses, 4, "the status line's running count alone");
    assert.deepEqual(after.byCause.map((c) => c.cause).sort(), ["model_changed", "unseen"]);
    assert.deepEqual(statedMisses(0, path).map((m) => [m.s, m.causes]), [["s1", ["model_changed"]]]);
});
test("rewritesInTranscript: re-writes at any gap; compactions, context edits and small contexts are expected rebuilds", () => {
    const p = transcript("rw", [
        reply(T0, 0, 100_000),
        reply(T0 + MIN, 100_000, 2_000), // a read
        reply(T0 + 2 * MIN, 0, 103_000), // a re-write
        reply(T0 + 3 * 3_600_000, 0, 104_000), // after three hours: still a re-write (Claude Code's ttl_expired_1h)
        JSON.stringify({ type: "system", subtype: "compact_boundary" }),
        reply(T0 + 4 * 3_600_000, 0, 30_000), // after a compaction: expected
        reply(T0 + 4 * 3_600_000 + MIN, 0, 31_000, { message: undefined }), // no usage: skipped
        reply(T0 + 4 * 3_600_000 + 2 * MIN, 0, 31_000).replace('"usage":{', '"context_management":{"applied_edits":[{"type":"clear"}]},"usage":{'), // a context edit: expected
        reply(T0 + 4 * 3_600_000 + 3 * MIN, 0, 10_000), // previous context 31k: written 10k, not a re-write
    ]);
    assert.deepEqual(rewritesInTranscript(p).map((r) => [r.at - T0, r.write]), [[2 * MIN, 103_000], [3 * 3_600_000, 104_000]]);
});
// -- The status line's `miss_causes` ------------------------------------------------------------
test("the status line: `miss_causes` is kept and splits two misses between runs by their own causes; without it, as before", () => {
    const path = logIn();
    const pc = (misses, tok, at, causes, mc) => ({ warm: true, ttl: "1h", misses, miss_recache_tokens: tok, last_miss_at: at, last_miss_cause: { causes }, ...(mc ? { miss_causes: mc } : {}) });
    const t = Math.floor(T0 / 1000);
    recordMiss(pc(1, 100_000, t, ["tools_changed"], { tools_changed: 1 }), "a", M, T0, path);
    recordMiss(pc(3, 700_000, t + 300, ["ttl_expired_1h"], { tools_changed: 1, model_changed: 1, ttl_expired_1h: 1, bogus_NAME: 4 }), "a", M, T0, path);
    assert.deepEqual(lines(path)[1].mc, { tools_changed: 1, model_changed: 1, ttl_expired_1h: 1 });
    const d = diagnosedMisses(0, path);
    assert.equal(d.misses, 3);
    assert.deepEqual(d.byCause.map((c) => [c.cause, c.misses, c.tokens]).sort(), [["model_changed", 1, 300_000], ["tools_changed", 1, 100_000], ["ttl_expired_1h", 1, 300_000]], "no 'unseen': Claude Code counted each");
    // An older Claude Code: no miss_causes, the second miss stays "not seen".
    const old = logIn();
    recordMiss(pc(1, 100_000, t, ["tools_changed"]), "a", M, T0, old);
    recordMiss(pc(3, 700_000, t + 300, ["ttl_expired_1h"]), "a", M, T0, old);
    assert.equal(lines(old)[1].mc, undefined);
    assert.deepEqual(diagnosedMisses(0, old).byCause.map((c) => [c.cause, c.misses]).sort(), [["tools_changed", 1], ["ttl_expired_1h", 1], ["unseen", 1]]);
});
test("`statusline` with and without `prompt_cache`: the miss and its per-cause counts are logged; none, no file", () => {
    const home = mkdtempSync(join(tmpdir(), "cd-k4-sl-"));
    mkdirSync(join(home, ".claude"));
    const now = Math.floor(Date.now() / 1000);
    const input = { session_id: "sl-1", model: { id: M }, prompt_cache: { warm: true, caching_observed: true, ttl: "1h", expires_at: now + 3000, requests: 40, misses: 2, expected_rebuilds: 1, hit_ratio: 0.93, cache_write_tokens: 900_000, miss_recache_tokens: 410_000, last_miss_at: now - 60, last_miss_cause: { causes: ["tools_changed"], tools_added: 3, tools_removed: 0 }, miss_causes: { tools_changed: 1, likely_server_side: 1 }, recache_tokens_if_cold: 420_000 } };
    const r = spawnSync(process.execPath, [cliPath, "statusline"], { input: JSON.stringify(input), env: sandboxEnv(home), encoding: "utf8" });
    assert.match(r.stdout, /warm till .* \(1h\)/);
    const log = join(home, ".claude", ".context-doctor-misses.jsonl");
    const [l] = lines(log);
    assert.deepEqual([l.s, l.causes, l.n, l.tok, l.added, l.mc], ["sl-1", ["tools_changed"], 2, 410_000, 3, { tools_changed: 1, likely_server_side: 1 }]);
    const home2 = mkdtempSync(join(tmpdir(), "cd-k4-sl2-"));
    mkdirSync(join(home2, ".claude"));
    const { prompt_cache: _, ...older } = input;
    spawnSync(process.execPath, [cliPath, "statusline"], { input: JSON.stringify(older), env: sandboxEnv(home2), encoding: "utf8" });
    assert.equal(existsSync(join(home2, ".claude", ".context-doctor-misses.jsonl")), false);
});
// -- cache-misses: Claude Code's cause, else the transcript's ------------------------------------------
test("cache-misses: each miss takes Claude Code's cause where the log names it, the transcript's otherwise, and says which", () => {
    const path = logIn();
    const p = transcript("sess-k4", [
        reply(T0, 0, 200_000),
        reply(T0 + MIN, 0, 205_000), // a miss: tools changed, says Claude Code (the status line's time, 40 s before the row)
        reply(T0 + 2 * MIN, 205_000, 1_000),
        reply(T0 + 10 * MIN, 0, 210_000), // a miss Claude Code logged nothing for: the transcript's guess
        reply(T0 + 11 * MIN, 0, 212_000), // another miss Claude Code logged nothing for
    ]);
    const t = Math.floor(T0 / 1000);
    recordMiss({ warm: true, ttl: "1h", misses: 1, miss_recache_tokens: 205_000, last_miss_at: t + 20, last_miss_cause: { causes: ["tools_changed"] } }, "sess-k4", M, T0, path);
    // Another session's miss at the same moment is not this one's.
    recordMiss({ warm: true, ttl: "1h", misses: 1, miss_recache_tokens: 5_000, last_miss_at: t + 600, last_miss_cause: { causes: ["model_changed"] } }, "other", M, T0, path);
    recordModMiss({ isWarm: true, ttl: "1h", lastMissCauses: ["system_prompt_changed", "tools_changed"] }, "sess-mod", M, [{ at: T0 + 11 * MIN, write: 212_000 }], T0, path);
    // The mod logged it under the same file name: one more session to match.
    const pMod = transcript("sess-mod", [reply(T0 + 10 * MIN, 0, 210_000), reply(T0 + 11 * MIN, 0, 212_000)]);
    const r = cacheMisses(30, [p, pMod], undefined, path);
    assert.equal(r.misses, 4);
    assert.deepEqual(r.stated.map((g) => [g.label, g.misses]), [["system prompt changed + tool definitions changed", 1], ["tool definitions changed", 1]], "the costlier first");
    assert.equal(r.causes["nothing visible"], 2, "the two Claude Code logged nothing for keep the transcript's cause");
    const text = renderCacheMisses(r);
    assert.match(text, /Cause in Claude Code's own words, for 2 of 4 \(logged by the status line or the plugin's mod\):/);
    assert.match(text, /Cause of the other 2, inferred from the transcript \(Claude Code logged none for them\):\n\s+2  nothing visible/);
    assert.match(text, /tool definitions changed \(Claude Code\)/);
    // No log: as before, word for word.
    const before = renderCacheMisses(cacheMisses(30, [p, pMod], undefined, logIn()));
    assert.match(before, /Cause, where the transcript shows one:\n\s+4  nothing visible/);
    assert.doesNotMatch(before, /Claude Code's own words, for/);
    assert.equal(cacheMisses(30, [p], undefined, logIn()).stated, undefined, "--json unchanged without a log");
});
test("attachStated: nearest logged miss of the same session, within ten minutes before or one after, each used once", () => {
    const miss = (sec, sid = "s") => ({ path: `/x/${sid}.jsonl`, at: new Date(T0 + sec * 1000).toISOString(), model: M, previousModel: M, contextTokens: 1, writeTokens: 1, readShare: 0, gapSeconds: 1, cause: "nothing visible" });
    const ms = [miss(0), miss(100), miss(5000)];
    const got = attachStated(ms, [
        { s: "s", at: T0 + 95_000, causes: ["a"] }, // nearest to 100
        { s: "s", at: T0 - 30_000, causes: ["b"] }, // 30 s before 0
        { s: "s", at: T0 + 5000_000 + 120_000, causes: ["c"] }, // 2 min after 5000: too late
        { s: "t", at: T0, causes: ["d"] },
    ]);
    assert.equal(got, 2);
    assert.deepEqual(ms.map((m) => m.stated), [["b"], ["a"], undefined]);
});
// -- Claude Code's own keepalive --------------------------------------------------------------
test("readCacheKeepalive: the cached server flag, on as an object, off as false; no flag or no file is unknown", () => {
    const home = mkdtempSync(join(tmpdir(), "cd-k4-ka-"));
    const env = sandboxEnv(home);
    assert.equal(readCacheKeepalive(home, env), undefined);
    const write = (v) => writeFileSync(join(home, ".claude.json"), JSON.stringify({ cachedGrowthBookFeatures: v }));
    write({ other: true });
    assert.equal(readCacheKeepalive(home, env), undefined);
    write({ tengu_sequential_cloud: false });
    assert.deepEqual(readCacheKeepalive(home, env), { on: false, activityMinutes: 60, touchSeconds: 30 });
    write({ tengu_sequential_cloud: { enabled: true, touchIntervalSeconds: 30, activityWindowMinutes: 90 } });
    assert.deepEqual(readCacheKeepalive(home, env), { on: true, activityMinutes: 90, touchSeconds: 30 });
    write({ tengu_sequential_cloud: {} });
    assert.deepEqual(readCacheKeepalive(home, env), { on: true, activityMinutes: 60, touchSeconds: 30 }, "Claude Code's defaults");
    write({ tengu_sequential_cloud: { enabled: false } });
    assert.equal(readCacheKeepalive(home, env).on, false);
    writeFileSync(join(home, ".claude.json"), "{not json");
    assert.equal(readCacheKeepalive(home, env), undefined);
});
const T = Date.parse("2026-12-02T12:00:00Z");
const data = (over = {}) => ({
    at: T, coldMinTokens: 150_000, thresholds: [25, 100, 500],
    tokens: 520_000, model: M, lastReplyAt: T, ttlMs: 60 * MIN, coldMarginMs: 5 * MIN,
    rewriteUsd: 5.2, perMessageUsd: 0.26, afterCompactPerMessageUsd: 0.02, usd: 12.5, ...over,
});
test("keep-warm stands down on a 1-hour cache Claude Code renews itself, says why, and stops one already running; a 5-minute cache or no flag: as before", () => {
    const on = data({ keepalive: { minutes: 60 } });
    assert.ok(claudeKeepsWarm(on));
    assert.match(keepWarmRefusal(on, T + 10 * MIN), /^Claude Code keeps this session's cache warm by itself: its own keepalive is on for your account and renews the cache for 1h 00m after your last message, then the cache lasts its hour \(2h 00m in all\)\. context-doctor's pings would only add cost, so keep-warm stands down\.$/);
    assert.match(keepWarmStatusText(undefined, on, T), /keep-warm stands down/);
    const kw = { armedAt: T, until: T + 2 * 60 * MIN, capUsd: 2, spentUsd: 0, pings: 0 };
    assert.deepEqual(keepWarmStep(kw, on, T + 54.5 * MIN), { do: "stop", why: "Claude Code now keeps the cache warm by itself (its own keepalive is on)" });
    // On usage credits or an API key the cache is 5 minutes: Claude Code's keepalive does not run there.
    const five = data({ keepalive: { minutes: 60 }, ttlMs: 5 * MIN });
    assert.equal(claudeKeepsWarm(five), false);
    assert.equal(keepWarmRefusal(five, T + MIN), undefined);
    assert.deepEqual(keepWarmStep(kw, five, T + 4 * MIN), { do: "ping" });
    // No flag (an older Claude Code, or off): as before.
    assert.equal(keepWarmRefusal(data(), T + 10 * MIN), undefined);
    assert.deepEqual(keepWarmStep(kw, data(), T + 54.5 * MIN), { do: "ping" });
    assert.doesNotMatch(keepWarmStatusText(undefined, data(), T), /stands down/);
});
test("Claude Code's clock: its expiresAt over the transcript's guess in the band, the pane and keep-warm; a later ping still counts", () => {
    const cc = data({ expiresAt: T + 40 * MIN });
    assert.equal(cacheExpiry(cc), T + 40 * MIN);
    assert.equal(cacheExpiry(data()), T + 60 * MIN, "no promptCache: the last reply plus its lifetime, as before");
    assert.match(band(cc, T + 10 * MIN, "desktop", { always: true }).text, /cache warm for 30 min/);
    assert.match(band(data(), T + 10 * MIN, "desktop", { always: true }).text, /cache warm for 50 min/);
    assert.match(cacheLine(cc, undefined, T + 10 * MIN), /^Cache warm for 30 min\./);
    assert.match(cacheLine(cc, undefined, T + 45 * MIN), /^Cache expired 5 min ago\./);
    assert.match(cacheLine(cc, undefined, T + 45 * MIN, T + 30 * MIN), /^Cache warm for 45 min\./, "a ping at 30 min renews it for its hour");
    assert.match(keepWarmRefusal(cc, T + 41 * MIN), /already expired/);
    const kw = { armedAt: T, until: T + 2 * 60 * MIN, capUsd: 2, spentUsd: 0, pings: 0 };
    assert.deepEqual(keepWarmStep(kw, cc, T + 41 * MIN), { do: "stop", why: "the cache expired before a ping could go out (Claude Code closed, or the machine asleep)" });
    // A ping a tick before 55 minutes after the last renewal by Claude Code's clock (40 - 60 = -20 min): at 34.5 min.
    assert.deepEqual(keepWarmStep(kw, cc, T + 35 * MIN), { do: "ping" });
    assert.deepEqual(keepWarmStep(kw, cc, T + 34 * MIN), { do: "wait" });
});
test("cache-misses names Claude Code's keepalive under the cold returns only when it is on", () => {
    assert.deepEqual(keepaliveNote(undefined), []);
    assert.deepEqual(keepaliveNote({ on: false, activityMinutes: 60, touchSeconds: 30 }), []);
    const note = keepaliveNote({ on: true, activityMinutes: 60, touchSeconds: 30 }).join(" ");
    assert.match(note, /Claude Code keeps a 1-hour cache warm by itself on your account/);
    assert.match(note, /\/context-doctor-keep-warm stands down there; it still runs on a 5-minute cache/);
});
