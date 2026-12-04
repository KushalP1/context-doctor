/**
 * J4: Claude Code's own idle compaction, counted before we advise. Claude
 * Code 2.1.332 compacts an idle session under 70% of the limits too, so the
 * cold returns it would take (a 1-hour cache, 200k+ tokens, limits under
 * 70%, 2.1.332+) are said apart from the user's own, in `savings`, `fix` and
 * `cache-misses`; `doctor` says when 2.1.332+ sessions sat idle in that case
 * and none was compacted while idle. A hand-split fixture, and the doctor
 * line on and off.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coldResumeEvents, emptyIdleSplit, idleCompactionCase, idleCompactionSeen, idleSplitText, isIdleCompactNotice, limitAt, IDLE_COMPACT_AWAY_NOTICE } from "../coldresume.js";
import { coldReturns, renderColdReturns } from "../coldreturns.js";
import { estimateSavings, renderSavings } from "../savings.js";
import { idleCompactionCheck } from "../doctor.js";
import { renderFixPlan } from "../fix.js";
import { clearScanMemo } from "../scan.js";
import { withSandboxHome } from "./sandbox.js";
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const iso = (t) => new Date(t).toISOString();
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);
let n = 0;
/** A main-thread reply whose prompt is `total` tokens, written at the 1-hour or 5-minute cache. */
function reply(at, total, version, ttl = "1h", write = 1000) {
    const id = `msg_${++n}`;
    return {
        type: "assistant", uuid: `a-${n}`, timestamp: iso(at), version, entrypoint: "claude-desktop",
        message: { id, model: "claude-opus-5-5", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 2, cache_read_input_tokens: total - 2 - write, cache_creation_input_tokens: write, cache_creation: ttl === "1h" ? { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 } : { ephemeral_5m_input_tokens: write, ephemeral_1h_input_tokens: 0 }, output_tokens: 50 } },
    };
}
/** A return after the cache expired: the whole context written again. */
function back(at, total, version, ttl = "1h") {
    return reply(at, total, version, ttl, total - 2);
}
/**
 * Five cold returns, each two hours after a quiet session (and 30 warm replies after each, so /compact pays on the requests after it):
 *  A: 2.1.332, 1-hour cache, 300k, limits at 40%: Claude Code's ("claude");
 *  B: 2.1.331, the same: Claude Code's once updated ("older");
 *  C: 2.1.332, a 5-minute cache: yours;
 *  D: 2.1.332, 180k (under the 200k minimum, over the 150k offer): yours;
 *  E: 2.1.332, 300k, the weekly at 75%: yours.
 */
function scenario(t0) {
    const rows = [{ type: "user", uuid: "u0", timestamp: iso(t0 - 1000), message: { role: "user", content: "go" } }];
    const cases = [["2.1.332", "1h", 300_000], ["2.1.331", "1h", 300_000], ["2.1.332", "5m", 300_000], ["2.1.332", "1h", 180_000], ["2.1.332", "1h", 300_000]];
    const idleAt = [];
    let t = t0;
    for (const [v, ttl, total] of cases) {
        rows.push(reply(t, total, v, ttl));
        idleAt.push(t);
        t += 2 * HOUR;
        rows.push(back(t, total + 1000, v, ttl));
        for (let i = 1; i <= 30; i++)
            rows.push(reply(t + i * 60_000, total + 1000 + i * 500, v, ttl, 500));
        t += 31 * 60_000;
    }
    return { rows, idleAt };
}
/** Limits: 40% everywhere, except the weekly at 75% around E's idle start (E is the fifth). */
function readings(idleAt) {
    const reset = NOW + 3 * 24 * HOUR;
    const out = [{ ts: idleAt[0] - 60_000, window: "seven_day", pct: 40, resetsAt: reset }, { ts: idleAt[0] - 60_000, window: "five_hour", pct: 40, resetsAt: idleAt[0] + 4 * HOUR }];
    out.push({ ts: idleAt[4] - 60_000, window: "seven_day", pct: 75, resetsAt: reset });
    return out;
}
async function inHome(fn) {
    const home = mkdtempSync(join(tmpdir(), "cd-j4-"));
    const real = Date.now;
    const saved = process.env.CONTEXT_DOCTOR_CACHE_DIR;
    process.env.CONTEXT_DOCTOR_CACHE_DIR = join(home, ".cache-cd");
    Date.now = () => NOW;
    clearScanMemo();
    try {
        return await withSandboxHome(home, () => fn(home));
    }
    finally {
        Date.now = real;
        if (saved === undefined)
            delete process.env.CONTEXT_DOCTOR_CACHE_DIR;
        else
            process.env.CONTEXT_DOCTOR_CACHE_DIR = saved;
        clearScanMemo();
        rmSync(home, { recursive: true, force: true });
    }
}
function writeTranscript(home, rows, name = "s1") {
    const dir = join(home, ".claude", "projects", "-work-app");
    mkdirSync(dir, { recursive: true });
    const p = join(dir, `${name}.jsonl`);
    writeFileSync(p, jsonl(rows));
    utimesSync(p, (NOW - 60_000) / 1000, (NOW - 60_000) / 1000);
    return p;
}
function writeLedger(home, rs) {
    writeFileSync(join(home, ".claude", ".context-doctor-limits.jsonl"), jsonl(rs.map((r) => ({ ts: r.ts, app: "claude", w: r.window, pct: r.pct, reset: Math.round(r.resetsAt / 1000), src: "mod" }))));
}
test("who would compact each cold return: Claude Code 2.1.332+ under 70% on a 1-hour cache at 200k+, an older one once updated, else yours", () => {
    const lim = limitAt([{ ts: 0, window: "seven_day", pct: 40, resetsAt: 10 * HOUR }, { ts: 5 * HOUR, window: "seven_day", pct: 72, resetsAt: 10 * HOUR }, { ts: HOUR, window: "five_hour", pct: 80, resetsAt: 2 * HOUR }]);
    assert.equal(lim(HOUR / 2), 40);
    assert.equal(lim(1.5 * HOUR), 80, "the fuller window");
    assert.equal(lim(3 * HOUR), 40, "the 5-hour reading reset");
    assert.equal(lim(6 * HOUR), 72);
    assert.equal(lim(11 * HOUR), undefined, "every reading stale: nothing said");
    const prev = { at: HOUR / 2, total: 300_000, ttl: HOUR, version: "2.1.332" };
    assert.equal(idleCompactionCase(prev, lim), "claude");
    assert.equal(idleCompactionCase({ ...prev, version: "2.1.331" }, lim), "older");
    assert.equal(idleCompactionCase({ ...prev, version: undefined }, lim), undefined, "no version recorded: not said");
    assert.equal(idleCompactionCase({ ...prev, version: "2.1.400" }, lim), "claude");
    assert.equal(idleCompactionCase({ ...prev, ttl: 5 * 60_000 }, lim), undefined, "a 5-minute cache");
    assert.equal(idleCompactionCase({ ...prev, total: 199_999 }, lim), undefined, "under 200k");
    assert.equal(idleCompactionCase({ ...prev, total: 150_000 }, lim, 120_000), "claude", "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS lower");
    assert.equal(idleCompactionCase({ ...prev, at: 1.5 * HOUR }, lim), undefined, "a limit at 70%+");
    assert.equal(idleCompactionCase({ ...prev, at: 11 * HOUR }, lim), "claude", "no reading: the limit is not applied");
    // Both notices count as an idle compaction: the terminal's and the Desktop app's away summary.
    assert.ok(isIdleCompactNotice({ type: "system", content: "Compacted while idle, before the prompt cache expired" }));
    assert.ok(isIdleCompactNotice({ type: "system", content: `${IDLE_COMPACT_AWAY_NOTICE} · turn off with "idleCompaction": false in settings.json` }));
    assert.ok(!isIdleCompactNotice({ type: "system", content: "Conversation compacted" }));
});
test("a hand-split fixture: A is Claude Code's, B is Claude Code's once updated, C, D and E are yours; savings, fix and cache-misses say both parts", async () => {
    await inHome((home) => {
        const t0 = NOW - 20 * HOUR;
        const { rows, idleAt } = scenario(t0);
        const p = writeTranscript(home, rows);
        const rs = readings(idleAt);
        const ev = coldResumeEvents(p, undefined, undefined, undefined, limitAt(rs));
        assert.equal(ev.length, 5, "five cold returns, each offered");
        assert.deepEqual(ev.map((e) => e.idle), ["claude", "older", undefined, undefined, undefined]);
        // By hand: each part is its returns' own net saving.
        const [a, b] = ev;
        assert.ok(ev.every((e) => e.netUsd > 0), "each pays");
        const total = ev.reduce((t, e) => t + e.netUsd, 0);
        // The ledger the reports read.
        writeLedger(home, rs);
        const r = estimateSavings(30, {}, [p], undefined, false);
        assert.equal(r.coldResumes, 5);
        near(r.coldResumeNetUsd, total, "savings: all of it");
        near(r.coldResumeIdle.claudeUsd, a.netUsd, "savings: Claude Code's part is A");
        near(r.coldResumeIdle.olderUsd, b.netUsd, "savings: B, once updated");
        assert.deepEqual([r.coldResumeIdle.claude, r.coldResumeIdle.older], [1, 1]);
        const money = (x) => `$${x.toFixed(2)}`;
        const text = renderSavings(r).replace(/\n\s+/g, " ");
        assert.match(text, new RegExp(`Claude Code's own idle compaction could have taken 1 return of these \\(\\${money(a.netUsd)}\\): Claude Code 2\\.1\\.332\\+`));
        assert.match(text, new RegExp(`Yours: \\${money(total - a.netUsd)} over 4 returns`));
        assert.match(text, new RegExp(`1 return \\(\\${money(b.netUsd)}\\) ran on Claude Code before 2\\.1\\.332`));
        // C, D and E ran on 2.1.332 already: no update is ahead, so no "after an update" figure (L1).
        assert.match(text, /: you run 2\.1\.332 now, whose own idle compaction takes such returns while you are away, except on usage credits or with a 5-minute cache, where it does not run\./);
        assert.doesNotMatch(text, /after an update/);
        assert.equal(r.coldResumeIdle.newest, "2.1.332");
        // fix's advice says the same parts.
        const plan = renderFixPlan(30, 1000, [], [], undefined, { netUsd: total, returns: 5, hooked: true, idle: r.coldResumeIdle });
        assert.match(plan, new RegExp(`/compact when you come back to a big session after the cache expired: \\${money(total)} over 5 returns\\.\\n  Claude Code's own idle compaction could have taken 1 return`));
        // cache-misses: the compacted column's saving, split the same way.
        const cr = coldReturns(30, [p], NOW);
        near(cr.idle.claudeUsd, a.netUsd, "cache-misses: A");
        near(cr.idle.olderUsd, b.netUsd, "cache-misses: B");
        assert.match(renderColdReturns(cr).join(" "), /Claude Code's own idle compaction could have taken 1 return of these/);
    });
});
test("nothing Claude Code would take: the split says it is all yours; no returns, nothing said", async () => {
    assert.deepEqual(idleSplitText(10, 3, emptyIdleSplit()), ["All of it is yours: Claude Code's own idle compaction skips these (under 200k tokens, a 5-minute cache, on usage credits, or a limit at 70%+)."]);
    assert.deepEqual(idleSplitText(0, 0, emptyIdleSplit()), []);
    // A part that saved under a cent is not a sentence.
    assert.deepEqual(idleSplitText(1, 3, { claudeUsd: 0, claude: 0, olderUsd: 0.001, older: 2 }), []);
});
test("doctor: sessions on 2.1.332+ idle in the case it covers and no idle compaction on record give one ! line; a notice, an older version or a setting change it", async () => {
    const idle = (version, notice) => {
        const t0 = NOW - 10 * HOUR;
        const rows = [{ type: "user", uuid: "u0", timestamp: iso(t0 - 1000), message: { role: "user", content: "go" } }, reply(t0, 300_000, version)];
        if (notice) {
            rows.push({ type: "system", subtype: "compact_boundary", uuid: "b1", timestamp: iso(t0 + 2 * HOUR), version, compactMetadata: { trigger: "auto", preTokens: 300_000, precomputed: true } });
            rows.push({ type: "system", subtype: "informational", level: "notice", timestamp: iso(t0 + 2 * HOUR + 10), version, content: `${IDLE_COMPACT_AWAY_NOTICE} · turn off with "idleCompaction": false in settings.json` });
            rows.push(reply(t0 + 2 * HOUR + 5000, 30_000, version));
        }
        else
            rows.push(back(t0 + 2 * HOUR, 301_000, version));
        return rows;
    };
    await inHome((home) => {
        writeTranscript(home, idle("2.1.332", false));
        const c = idleCompactionCheck(30, NOW);
        assert.equal(c.status, "warn");
        assert.equal(c.label, "Idle compaction");
        assert.match(c.detail, /^did not run: 1 time a session on Claude Code 2\.1\.332\+ sat idle over 54 minutes on a 1-hour cache with 200k\+ tokens and limits under 70%, and none was compacted while idle in the last 30 days\. Claude Code turns it on account by account/);
        // The setting that turns it off is named.
        writeFileSync(join(home, ".claude", "settings.json"), '{ "idleCompaction": false }\n');
        assert.match(idleCompactionCheck(30, NOW).detail, /"idleCompaction": false in .*settings\.json turns it off/);
        // Over 70% of a limit at the turn's end: 2.1.332 skips it too, so no line.
        writeFileSync(join(home, ".claude", "settings.json"), "{}\n");
        writeLedger(home, [{ ts: NOW - 11 * HOUR, window: "seven_day", pct: 80, resetsAt: NOW + 2 * 24 * HOUR }]);
        assert.equal(idleCompactionCheck(30, NOW), undefined);
    });
    // One idle compaction on record (the Desktop app's away summary): it runs, no line.
    await inHome((home) => {
        writeTranscript(home, idle("2.1.332", false), "s1");
        writeTranscript(home, idle("2.1.332", true), "s2");
        assert.deepEqual(idleCompactionSeen([join(home, ".claude", "projects", "-work-app", "s1.jsonl"), join(home, ".claude", "projects", "-work-app", "s2.jsonl")], 0), { missed: 1, compacted: 1 });
        assert.equal(idleCompactionCheck(30, NOW), undefined);
    });
    // Before 2.1.332 a near-limit skip explains it: no line.
    await inHome((home) => {
        writeTranscript(home, idle("2.1.331", false));
        assert.equal(idleCompactionCheck(30, NOW), undefined);
    });
});
