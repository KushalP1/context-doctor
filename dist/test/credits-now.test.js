/**
 * On usage credits now (ROADMAP K3): a Claude window that reads 100% with
 * extra usage on puts every request until its reset on usage credits.
 * `limits` and `budget` say about how much more, as a range between the
 * last 24 hours' dollars and the window's average since it began (the
 * checked pace named when there is one), and `limits` how to cap it; the
 * pace line says the meter is at 100% instead of a % an hour; `fix`'s
 * header says the levers save real dollars now. Nothing with extra usage
 * off or under 100%; nothing in the hook.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { creditsNow, creditsNowFor, creditsNowLine, onCreditsNow, spentWindow } from "../credits.js";
import { renderFixPlan } from "../fix.js";
import { renderLimits } from "../limits.js";
import { frozenClock } from "./history-fixture.js";
import { cleanEnv } from "./golden-run.js";
const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** Wednesday 2026-10-14, 15:00 UTC (the tests run with TZ=UTC). */
const NOW = Date.UTC(2026, 9, 14, 15, 0, 0);
/** The weekly window began 4 days ago and resets in 3 days. */
const RESET = NOW + 3 * DAY;
const START = RESET - 7 * DAY;
const ON = { enabled: true, disabledReason: null };
const status = (over = {}) => ({
    window: "seven_day", label: "Claude weekly", app: "claude", pct: 100, at: NOW - 10 * MIN, resetsAt: RESET, resetSince: false, readings: 90,
    recentPerHour: 0.4, averagePerHour: 1.1, ...over,
});
/**
 * The last day: one $0.20 request an hour ($0.20 an hour). The 72 hours
 * before it: two an hour ($0.40 an hour). The window's 96 hours: $33.60,
 * $0.35 an hour (the last day is not under half of it: no lull).
 */
const usage = () => {
    const out = [];
    for (let i = 0; i < 96; i++)
        for (let k = 0; k < (i < 24 ? 1 : 2); k++)
            out.push({ ts: NOW - i * HOUR - (k + 1) * MIN, usd: 0.2 });
    return out;
};
test("at 100% with extra usage on: the hours to the reset at both paces, by hand", () => {
    const c = creditsNow(status(), ON, usage(), NOW);
    assert.ok(c);
    assert.equal(c.window, "seven_day");
    assert.equal(c.hours, 72);
    assert.equal(c.recentUsdPerHour.toFixed(4), "0.2000");
    assert.equal(c.averageUsdPerHour.toFixed(4), "0.3500");
    // 72 hours at $0.20 and at $0.50 an hour.
    assert.equal(c.usdLow.toFixed(2), "14.40");
    assert.equal(c.usdHigh.toFixed(2), "25.20");
    assert.equal(c.pace, undefined, "no checked pace without closed weeks");
    assert.equal(creditsNowLine(c, { capHint: true }), "Extra usage is on, so the 3 days to the reset run on usage credits, about $14.40 to $25.20 more at your pace: $14.40 at the last 24 hours' $4.80 a day, $25.20 at this window's average $8.40 a day; at API list prices, an estimate. To cap it: context-doctor budget <dollars>/day --block.");
    assert.doesNotMatch(creditsNowLine(c), /To cap it/, "budget's own status leaves the hint out: a budget is set");
});
test("the checked pace (J3) is named and priced; the 5-hour window in dollars an hour", () => {
    const check = { windows: 2, checks: 20, recentMiss: 30, averageMiss: 11, pace: "average" };
    const c = creditsNow(status({ paceCheck: check }), ON, usage(), NOW);
    assert.equal(c.pace, "average");
    assert.equal(c.usd.toFixed(2), "25.20");
    assert.match(creditsNowLine(c), /about \$14\.40 to \$25\.20 more at your pace: \$25\.20 at this window's average \$8\.40 a day \(the pace that missed less on your past weeks\), \$14\.40 at the last 24 hours' \$4\.80 a day; at API list prices, an estimate\.$/);
    const r = creditsNow(status({ paceCheck: { ...check, pace: "recent" } }), ON, usage(), NOW);
    assert.equal(r.usd.toFixed(2), "14.40");
    assert.match(creditsNowLine(r), /more at your pace: \$14\.40 at the last 24 hours' \$4\.80 a day \(the pace that missed less on your past weeks\), \$25\.20 at this window's average/);
    // The 5-hour window, used up 2 hours into it: 3 hours left, its own average over the 2 hours ($0.20 then $0.60 an hour).
    const five = status({ window: "five_hour", label: "Claude 5-hour", resetsAt: NOW + 3 * HOUR });
    const f = creditsNow(five, ON, usage(), NOW);
    assert.equal(f.hours, 3);
    assert.equal(f.averageUsdPerHour.toFixed(4), "0.2000");
    assert.equal(creditsNowLine(f), "Extra usage is on, so the 3 hours to the reset run on usage credits, about $0.60 more at the last 24 hours' $0.20 an hour; at API list prices, an estimate.");
    // Both used up: the weekly one, which holds longer.
    assert.equal(spentWindow([five, status()], NOW)?.window, "seven_day");
    assert.equal(spentWindow([five, status({ pct: 97 })], NOW)?.window, "five_hour");
});
test("nothing with extra usage off or held back, under 100%, after the reset, or with no dollars", () => {
    assert.equal(creditsNow(status(), { enabled: false }, usage(), NOW), undefined);
    assert.equal(creditsNow(status(), undefined, usage(), NOW), undefined);
    assert.equal(creditsNow(status(), { enabled: true, disabledReason: "out_of_credits" }, usage(), NOW), undefined);
    assert.equal(creditsNow(status({ pct: 99.9 }), ON, usage(), NOW), undefined);
    assert.equal(creditsNow(status({ resetSince: true }), ON, usage(), NOW), undefined);
    assert.equal(creditsNow(status({ resetsAt: NOW - MIN }), ON, usage(), NOW), undefined);
    assert.equal(creditsNow(status({ app: "codex" }), ON, usage(), NOW), undefined);
    assert.equal(creditsNow(status(), ON, [], NOW), undefined);
});
test("the pace line at 100% says the meter is at 100%, not a % an hour; under 100% as before", () => {
    const report = (s) => ({ days: 30, now: NOW, claudeLog: "/x", claudeReadings: 90, codexReadings: 0, windows: [s], fits: [], resets: [], changes: [], claudeWindows: ["seven_day"], claudeSources: {}, exchange: [] });
    const at100 = renderLimits(report(status()));
    assert.match(at100, /Claude weekly: 100% used, read 10 min ago\n  Resets .*\n  At 100%: the meter stays there until the reset, so it shows no pace\./);
    assert.doesNotMatch(at100, /of the limit an hour|Extra usage is on/);
    const withLine = renderLimits(report(status()), [], undefined, { window: "seven_day", line: "LINE" });
    assert.match(withLine, /so it shows no pace\.\n  LINE\n/);
    assert.doesNotMatch(renderLimits(report(status()), [], undefined, { window: "five_hour", line: "LINE" }), /LINE/, "under its own window only");
    const under = renderLimits(report(status({ pct: 80 })));
    assert.match(under, /Pace: 0\.40% of the limit an hour lately/);
    assert.doesNotMatch(under, /At 100%/);
});
test("fix's header: one line past a limit with extra usage on, none otherwise", () => {
    assert.match(renderFixPlan(30, 2000, [], [], undefined, undefined, undefined, 0, undefined, "seven_day"), /\(subagents not counted\) .*\nYour weekly limit is used up and extra usage is on, so until it resets every request is paid from usage credits: these levers save real dollars now\.\n─/);
    assert.doesNotMatch(renderFixPlan(30, 2000, [], []), /used up/);
});
/** A throwaway home: the window's requests (claude-sonnet-5, 100k uncached input at $2 / 1M: $0.20 each), a weekly ledger to `peak`, `~/.claude.json`. */
function setup(o = {}) {
    const home = mkdtempSync(join(tmpdir(), "cd-now-"));
    const cache = mkdtempSync(join(tmpdir(), "cd-now-cache-"));
    const transcript = join(home, ".claude", "projects", "-work-app", "s1.jsonl");
    mkdirSync(dirname(transcript), { recursive: true });
    mkdirSync(join(home, "work", "app"), { recursive: true });
    writeFileSync(transcript, usage().sort((a, b) => a.ts - b.ts).map((p, i) => JSON.stringify({
        type: "assistant", uuid: `u${i}`, timestamp: new Date(p.ts).toISOString(), cwd: join(home, "work", "app"), sessionId: "s1",
        message: { id: `msg_${i}`, model: "claude-sonnet-5", role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 100_000, output_tokens: 0 } },
    })).join("\n") + "\n");
    // Hourly readings from the window's start: up to `peak` by 20 hours ago, then held there.
    const peak = o.peak ?? 100;
    const log = join(home, ".claude", ".context-doctor-limits.jsonl");
    writeFileSync(log, Array.from({ length: 96 }, (_, i) => JSON.stringify({ ts: START + (i + 1) * HOUR - 5 * MIN, app: "claude", w: "seven_day", pct: Math.min(peak, Math.round(((i + 1) / 76) * 1000) / 10), reset: RESET / 1000, src: "mod" })).join("\n") + "\n");
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { hasExtraUsageEnabled: o.extra ?? true }, cachedExtraUsageDisabledReason: null }));
    return { home, cache, log, transcript, env: cleanEnv(home, { CONTEXT_DOCTOR_CACHE_DIR: cache }) };
}
function run(env, args) {
    const r = spawnSync(process.execPath, [...frozenClock(NOW), cli, ...args], { env, encoding: "utf8", timeout: 60_000 });
    return { out: r.stdout, err: r.stderr, status: r.status };
}
test("a fixture ledger at 100% with extra usage on: limits and budget give the range, limits the budget hint; never the hook", () => {
    const { home, cache, log, transcript, env } = setup();
    try {
        const lim = run(env, ["limits"]);
        assert.equal(lim.status, 0, lim.err);
        assert.match(lim.out, /Claude weekly: 100% used, read 5 min ago\n  Resets .*\n  At 100%: the meter stays there until the reset, so it shows no pace\.\n  Extra usage is on, so the 3 days to the reset run on usage credits, about \$14\.40 to \$25\.20 more at your pace: \$14\.40 at the last 24 hours' \$4\.80 a day, \$25\.20 at this window's average \$8\.40 a day; at API list prices, an estimate\. To cap it: context-doctor budget <dollars>\/day --block\.\n/);
        assert.doesNotMatch(lim.out, /of the limit an hour lately/);
        const json = JSON.parse(run(env, ["limits", "--json"]).out);
        assert.equal(json.creditsNow.window, "seven_day");
        assert.equal(json.creditsNow.usdLow.toFixed(2), "14.40");
        assert.equal(json.creditsNow.usdHigh.toFixed(2), "25.20");
        // The library call agrees, on the same files.
        const lib = creditsNowFor({ now: NOW, logPath: log, claudePaths: [transcript], extraUsage: ON });
        assert.equal(lib.usdHigh.toFixed(2), "25.20");
        assert.equal(onCreditsNow({ now: NOW, logPath: log, extraUsage: ON }), "seven_day");
        assert.equal(onCreditsNow({ now: NOW, logPath: log, extraUsage: { enabled: false } }), undefined);
        assert.equal(run(env, ["budget", "50/day"]).status, 0);
        const b = run(env, ["budget"]);
        assert.match(b.out, /^Extra usage is on, so the 3 days to the reset run on usage credits, about \$14\.40 to \$25\.20 more at your pace: .*an estimate\.$/m);
        assert.doesNotMatch(b.out, /To cap it/);
        assert.equal(JSON.parse(run(env, ["budget", "--json"]).out).creditsNow.usdLow.toFixed(2), "14.40");
        const hook = spawnSync(process.execPath, [...frozenClock(NOW), cli, "hook"], { env, input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: "/work/app", prompt: "go on" }), encoding: "utf8" });
        assert.doesNotMatch(hook.stdout, /Extra usage is on|run on usage credits|real dollars now/);
    }
    finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(cache, { recursive: true, force: true });
    }
    for (const o of [{ extra: false }, { peak: 90 }]) {
        const s = setup(o);
        try {
            const lim = run(s.env, ["limits"]);
            assert.equal(lim.status, 0, lim.err);
            assert.doesNotMatch(lim.out, /Extra usage is on|run on usage credits|To cap it/, JSON.stringify(o));
            if (o.peak)
                assert.doesNotMatch(lim.out, /At 100%/);
            assert.equal(JSON.parse(run(s.env, ["limits", "--json"]).out).creditsNow, undefined);
            run(s.env, ["budget", "50/day"]);
            assert.doesNotMatch(run(s.env, ["budget"]).out, /run on usage credits/);
            assert.equal(JSON.parse(run(s.env, ["budget", "--json"]).out).creditsNow, null);
            assert.equal(onCreditsNow({ now: NOW, logPath: s.log, extraUsage: o.extra === false ? { enabled: false } : ON }), undefined);
        }
        finally {
            rmSync(s.home, { recursive: true, force: true });
            rmSync(s.cache, { recursive: true, force: true });
        }
    }
});
