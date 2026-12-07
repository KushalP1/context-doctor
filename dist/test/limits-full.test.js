/**
 * A meter stuck at 100% (ROADMAP L2): once a window reads 100% it stays
 * there until the reset, whatever is spent, so the dollars after that
 * reading say nothing about what 1% buys. A week that reached 100% and then
 * ran four days on usage credits gets its dollars per 1% from before the
 * 100% reading only (no false "2.9x more use per 1%" against the week
 * before), says how much it left out, and keeps it out of the model split
 * and the fit; the 5-hour exchange stops at the weekly's 100% reading and
 * says when it was last measured instead of "unchanged since".
 */
// The exchange line's dates are on this computer's clock: one zone here, so the test holds in every zone.
process.env.TZ = "UTC";
import { test } from "node:test";
import assert from "node:assert/strict";
import { exchangeLine, exchangeOf, fitWindow, renderLimits, renderLimitsReport, resetWindowsOf, segmentsOf, slopeChanges } from "../limits.js";
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, WEEK = 7 * DAY;
const T0 = Date.parse("2026-10-20T08:00:00Z");
const point = (ts, usd) => ({ ts, app: "claude", model: "claude-opus-5-5", input: 0, read: 0, write: 0, output: 1000, usd, entrypoint: "cli", version: "2.1.330" });
/**
 * Two weekly windows at $10 per 1%: half-hour stretches of three $5
 * requests, the % up 1.5 points after each. The first stops at 60%. The
 * second reaches 100% after 67 stretches ($1,005), then four days at 100%:
 * a $5 request and a reading every 15 minutes, $1,920 on usage credits.
 * Counted whole, that week would read ($1,005 + $1,920) / 100 = $29.25 per 1%.
 */
function stuckWeek() {
    const readings = [];
    const usage = [];
    let fullAt = 0;
    [40, 67].forEach((stretches, k) => {
        const reset = T0 + (k + 1) * WEEK;
        let t = T0 + k * WEEK + HOUR, pct = 0;
        const read = () => readings.push({ ts: t, app: "claude", window: "seven_day", pct: Math.min(100, Math.round(pct * 10) / 10), resetsAt: reset, windowMs: WEEK, source: "mod" });
        read();
        for (let s = 0; s < stretches; s++) {
            for (let i = 1; i <= 3; i++)
                usage.push(point(t + i * 5 * MIN, 5));
            pct += 1.5;
            t += 30 * MIN;
            read();
        }
        if (k === 1) {
            fullAt = t;
            for (let q = 0; q < 4 * 96; q++) {
                usage.push(point(t + MIN, 5));
                t += 15 * MIN;
                read();
            }
        }
    });
    return { readings, usage, fullAt };
}
test("a week stuck at 100% for four days: dollars per 1% from before the 100% reading only, and the rest said to be left out", () => {
    const { readings, usage, fullAt } = stuckWeek();
    const ws = resetWindowsOf(readings, usage, { now: T0 + 3 * WEEK });
    assert.equal(ws.length, 2);
    assert.equal(ws[0].usdPerPct.toFixed(2), "10.00");
    assert.equal(ws[0].pastFull, undefined);
    // $1,005 over the 100 points it rose: not $29.25 with the credit dollars in.
    assert.equal(ws[1].pctUsed, 100);
    assert.equal(ws[1].usdPerPct.toFixed(2), "10.05");
    assert.equal(ws[1].usd.toFixed(2), "1005.00");
    assert.deepEqual({ at: ws[1].pastFull.at, usd: ws[1].pastFull.usd, requests: ws[1].pastFull.requests }, { at: fullAt, usd: 1920, requests: 384 });
    // The model split counts the same stretches: no credit dollars in it.
    assert.equal(ws[1].byModel.reduce((a, t) => a + t.usd, 0).toFixed(2), "1005.00");
    // No move between the two weeks: 10.05 against 10.00.
    assert.deepEqual(slopeChanges(ws, usage, readings), []);
    // The fit stops there too, and says so.
    const fit = fitWindow(readings, usage);
    assert.equal(fit.usd.toFixed(2), "1605.00");
    assert.deepEqual(fit.pastFull, { periods: 1, usd: 1920, requests: 384 });
    assert.equal(segmentsOf(readings, usage).segments.every((s) => s.to <= fullAt || s.from < T0 + WEEK), true);
    const report = { days: 30, now: T0 + 3 * WEEK, claudeLog: "/x", claudeReadings: readings.length, codexReadings: 0, windows: [], fits: [fit], resets: ws, changes: [], claudeWindows: ["seven_day"], claudeSources: {}, exchange: [] };
    const text = renderLimits(report, [], undefined, undefined, { extraUsage: true });
    assert.match(text, /: 100% used; \$10\.05 per 1% ±\d+%, [\d.]+k? tokens per 1%\n  \$1,920 after it read 100% \(Oct 2\d \d\d:\d\d\) left out: that went on usage credits\.\n/);
    assert.match(text, /What 1% buys held steady across these windows/);
    assert.doesNotMatch(text, /\dx (more|less) use per 1%/);
    assert.match(text, /\n  \$1,920 spent after the window read 100% left out: that went on usage credits\.\n/);
    // With extra usage off, the meter's reason instead of credits.
    const off = renderLimits(report);
    assert.match(off, /\$1,920 after it read 100% \(.+\) left out: the meter stays at 100% until the reset, so it measures nothing\./);
    assert.doesNotMatch(off, /usage credits/);
    // The paste block says it too, in UTC.
    assert.match(renderLimitsReport(report), /\n- 2026-10-27 to 2026-11-03: \$1,920 after it read 100% \(2026-10-2\d \d\d:\d\d UTC\) left out: the meter stays at 100% until the reset/);
});
test("a window whose first reading is already 100% measures nothing; a rise to 100% is still the last one measured", () => {
    const reset = T0 + WEEK;
    const r = (ts, pct) => ({ ts, app: "claude", window: "seven_day", pct, resetsAt: reset, windowMs: WEEK, source: "mod" });
    const usage = [point(T0 + 10 * MIN, 4), point(T0 + 40 * MIN, 4), point(T0 + 70 * MIN, 4)];
    const at100 = segmentsOf([r(T0, 100), r(T0 + 30 * MIN, 100), r(T0 + 60 * MIN, 100), r(T0 + 90 * MIN, 100)], usage);
    assert.equal(at100.segments.length, 0);
    assert.deepEqual(at100.pastFull.map((f) => [f.at, f.usd, f.requests]), [[T0, 12, 3]]);
    // 98.4% to 100% in a short stretch (0.1% steps: half-hour stretches): counted, then nothing.
    const rise = segmentsOf([r(T0, 90.4), r(T0 + 30 * MIN, 98.4), r(T0 + 45 * MIN, 100), r(T0 + 90 * MIN, 100)], usage);
    assert.deepEqual(rise.segments.map((s) => [Math.round(s.dpct * 10) / 10, s.usd]), [[8, 4], [1.6, 4]]);
    assert.deepEqual(rise.pastFull.map((f) => [f.usd, f.requests]), [[4, 1]]);
});
/**
 * Both Claude windows read together every 5 minutes, two weeks from Nov 7:
 * back-to-back 5-hour windows rising 60 points each, the weekly a sixth of
 * that (10 points a window), so the weekly reads 100% after ten windows
 * (Nov 9 and Nov 16) and stays there for twenty more.
 */
function stuckExchange() {
    const W0 = Date.parse("2026-11-07T11:00:00Z");
    const five = [], week = [];
    for (let w = 0; w < 2; w++) {
        const weekStart = W0 + w * WEEK, weekReset = weekStart + WEEK;
        let weekly = 0;
        for (let j = 0; j < 30; j++) {
            const from = weekStart + HOUR + j * 5 * HOUR;
            for (let t = 0; t <= 30; t++) {
                const ts = from + t * 5 * MIN;
                if (t)
                    weekly += 2 / 6;
                five.push({ ts, app: "claude", window: "five_hour", pct: 2 * t, resetsAt: from + 5 * HOUR, windowMs: 5 * HOUR, source: "mod" });
                week.push({ ts, app: "claude", window: "seven_day", pct: Math.min(100, Math.floor(weekly + 1e-9)), resetsAt: weekReset, windowMs: WEEK, source: "mod" });
            }
        }
    }
    return { five, week };
}
test("the exchange stops at the weekly's 100% reading and says when it was last measured, not 'unchanged since'", () => {
    const { five, week } = stuckExchange();
    const e = exchangeOf(five, week, { app: "claude", label: "Claude", now: Date.parse("2026-11-21T12:00:00Z") });
    // A sixth of a 5-hour window: the twenty windows at 100% would have pulled it to about 5.6%.
    assert.ok(Math.abs(e.pct - 100 / 6) < 0.5, String(e.pct));
    assert.equal(e.compared, 2);
    assert.deepEqual(e.moves, []);
    assert.equal(e.weeks.every((w) => w.fivePct === 600), true, JSON.stringify(e.weeks.map((w) => w.fivePct)));
    assert.equal(new Date(e.lastMeasured).toISOString().slice(0, 10), "2026-11-16");
    const line = exchangeLine(e);
    assert.match(line, /^A full 5-hour window is 16\.\d% of your weekly limit \(±\d+\.\d\), about 6 a week; last measured Nov 16 \(no move from Nov 7 to then\)\.$/);
    assert.doesNotMatch(line, /unchanged since/);
});
