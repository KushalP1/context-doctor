/**
 * The credits forecast, graded at the reset (ROADMAP L3). K3's Dec 2 range
 * ($519-$1,085 for 78 hours) ran 30-55% low and nothing said so; its "last
 * 24 hours" pace had been read over a lull. Each forecast `limits` or
 * `budget` prints is recorded beside the limits log (one per window period
 * an hour at most); after that window resets, `limits` grades the first one
 * against the dollars that followed, in one line. A last 24 hours under half
 * the window's average is a lull: not the low end of the range.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { creditsNow, creditsNowLine, forecastGradeLine, forecastsDue, gradeForecast, readForecasts, recordForecast, type CreditsNow, type ForecastRecord } from "../credits.js";
import type { WindowStatus } from "../limits.js";
import { frozenClock } from "./history-fixture.js";
import { cleanEnv } from "./golden-run.js";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** Wednesday 2026-10-14, 15:00 UTC: the weekly window began 4 days ago and resets in 3 days. */
const NOW = Date.UTC(2026, 9, 14, 15, 0, 0);
const RESET = NOW + 3 * DAY;
const START = RESET - 7 * DAY;
const ON = { enabled: true, disabledReason: null };

const status = (over: Partial<WindowStatus> = {}): WindowStatus => ({
  window: "seven_day", label: "Claude weekly", app: "claude", pct: 100, at: NOW - 10 * MIN, resetsAt: RESET, resetSince: false, readings: 90, ...over,
});

/** $0.20 requests: `lastDay` an hour over the last 24 hours, `before` an hour over the 72 hours before them. */
const usage = (lastDay: number, before: number): Array<{ ts: number; usd: number }> => {
  const out: Array<{ ts: number; usd: number }> = [];
  for (let i = 0; i < 96; i++) for (let k = 0; k < (i < 24 ? lastDay : before); k++) out.push({ ts: NOW - i * HOUR - (k + 1) * MIN, usd: 0.2 });
  return out;
};

test("a last 24 hours under half the window's average is a lull: the average alone, and why", () => {
  // $0.20 an hour lately against (24 × 0.2 + 72 × 1.0) / 96 = $0.80 on average.
  const c = creditsNow(status(), ON, usage(1, 5), NOW)!;
  assert.equal(c.recentUsdPerHour.toFixed(2), "0.20");
  assert.equal(c.averageUsdPerHour.toFixed(2), "0.80");
  assert.equal(c.lull, true);
  assert.equal(c.usdLow.toFixed(2), "57.60");
  assert.equal(c.usdHigh.toFixed(2), "57.60");
  assert.equal(creditsNowLine(c), "Extra usage is on, so the 3 days to the reset run on usage credits, about $57.60 more at this window's average $19.20 a day; not at the last 24 hours' $4.80 a day: a lull, under half the average; at API list prices, an estimate.");
  // The checked pace was the recent one: still not used in a lull.
  const checked = creditsNow(status({ paceCheck: { windows: 2, checks: 20, recentMiss: 10, averageMiss: 30, pace: "recent" } }), ON, usage(1, 5), NOW)!;
  assert.equal(checked.usd!.toFixed(2), "57.60");
  assert.doesNotMatch(creditsNowLine(checked), /missed less/);
  const avg = creditsNow(status({ paceCheck: { windows: 2, checks: 20, recentMiss: 30, averageMiss: 10, pace: "average" } }), ON, usage(1, 5), NOW)!;
  assert.match(creditsNowLine(avg), /about \$57\.60 more at this window's average \$19\.20 a day \(the pace that missed less on your past weeks\); not at the last 24 hours'/);
  // Over half (0.20 against 0.35) is no lull: the range as before.
  const over = creditsNow(status(), ON, usage(1, 2), NOW)!;
  assert.equal(over.averageUsdPerHour.toFixed(2), "0.35");
  assert.equal(over.lull, undefined);
  assert.equal(over.usdLow.toFixed(2), "14.40");
  assert.equal(over.usdHigh.toFixed(2), "25.20");
  // A busy last day is never a lull: the range low to high.
  const busy = creditsNow(status(), ON, usage(5, 1), NOW)!;
  assert.equal(busy.lull, undefined);
  assert.ok(busy.usdLow < busy.usdHigh);
});

const forecast = (over: Partial<CreditsNow> = {}): CreditsNow => ({ window: "seven_day", resetsAt: RESET, hours: 72, recentUsdPerHour: 7.2, averageUsdPerHour: 15.07, usdLow: 519, usdHigh: 1085, ...over });

test("a forecast is recorded once an hour per window period, beside the limits log, never without its folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "cd-forecast-"));
  try {
    const path = join(dir, ".context-doctor-forecasts.jsonl");
    assert.equal(recordForecast(forecast(), NOW, path), true);
    assert.equal(recordForecast(forecast({ usdLow: 600 }), NOW + 30 * MIN, path), false, "the same window period within the hour");
    assert.equal(recordForecast(forecast({ resetsAt: RESET + 2 * MIN }), NOW + 40 * MIN, path), false, "a reset a few minutes off is the same period");
    assert.equal(recordForecast(forecast({ window: "five_hour", resetsAt: NOW + 2 * HOUR, hours: 2 }), NOW + 40 * MIN, path), true, "another window");
    assert.equal(recordForecast(forecast({ usdLow: 600, hours: 70 }), NOW + 2 * HOUR, path), true, "an hour later");
    const list = readForecasts(path);
    assert.deepEqual(list.map((f) => [f.window, f.at, f.low]), [["seven_day", NOW, 519], ["five_hour", NOW + 40 * MIN, 519], ["seven_day", NOW + 2 * HOUR, 600]]);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8").split("\n")[0]), { at: NOW, w: "seven_day", reset: RESET, hours: 72, low: 519, high: 1085 });
    // A torn line is skipped, not fatal.
    writeFileSync(path, readFileSync(path, "utf8") + "{\"at\":1,\"w\n");
    assert.equal(readForecasts(path).length, 3);
    // No state folder: nothing written, nothing created.
    const gone = join(dir, "missing", "f.jsonl");
    assert.equal(recordForecast(forecast(), NOW, gone), false);
    assert.equal(existsSync(dirname(gone)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("after the reset the period's first forecast is graded against the dollars that followed, in one line", () => {
  const first: ForecastRecord = { at: NOW, window: "seven_day", resetsAt: RESET, hours: 72, low: 519, high: 1085 };
  const later: ForecastRecord = { ...first, at: NOW + DAY, hours: 48, low: 700, high: 900 };
  const list = [later, first];
  assert.deepEqual(forecastsDue(list, RESET - MIN), [], "not before the reset");
  assert.deepEqual(forecastsDue(list, RESET + 7 * DAY + MIN), [], "not past the next week");
  assert.deepEqual(forecastsDue(list, RESET + HOUR), [first]);
  // $1,510 after the forecast, $50 before it and $90 after the reset: not counted.
  const spent = [{ ts: NOW - HOUR, usd: 50 }, ...Array.from({ length: 10 }, (_, i) => ({ ts: NOW + (i + 1) * 6 * HOUR, usd: 151 })), { ts: RESET + 10 * MIN, usd: 90 }];
  const g = gradeForecast(first, spent);
  assert.equal(g.usd, 1510);
  assert.equal(g.requests, 10);
  // The forecast's day on this computer's clock (Oct 14 in UTC, Oct 15 east of UTC+9): the test holds in every zone.
  const day = new Date(NOW).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  assert.equal(forecastGradeLine(g, RESET + HOUR), `Forecast on ${day}: $519-$1,085 on usage credits for the 3 days to the weekly reset; it came to $1,510 (at list, an estimate), above the range (1.4x its top).`);
  assert.match(forecastGradeLine({ ...g, usd: 800 }, RESET + HOUR), /it came to \$800 \(at list, an estimate\), within the range\.$/);
  assert.match(forecastGradeLine({ ...g, usd: 300 }, RESET + HOUR), /, below the range\.$/);
  // A lull's single figure.
  assert.match(forecastGradeLine({ forecast: { ...first, low: 1085, lull: true }, usd: 1100, requests: 9 }, RESET + HOUR), new RegExp(`^Forecast on ${day}: about \\$1,085 on usage credits .*it came to \\$1,100 \\(at list, an estimate\\), close to it\\.$`));
  // The 5-hour window's, graded only within 5 hours of its reset.
  const five: ForecastRecord = { at: NOW, window: "five_hour", resetsAt: NOW + 2 * HOUR, hours: 2, low: 4, high: 6 };
  assert.deepEqual(forecastsDue([five], NOW + 3 * HOUR), [five]);
  assert.deepEqual(forecastsDue([five], NOW + 8 * HOUR), []);
});

/** A throwaway home: a weekly ledger at 100%, `~/.claude.json` with extra usage on, and a transcript of $0.20 requests at `times`. */
function setup() {
  const home = mkdtempSync(join(tmpdir(), "cd-forecast-home-"));
  const cache = mkdtempSync(join(tmpdir(), "cd-forecast-cache-"));
  const transcript = join(home, ".claude", "projects", "-work-app", "s1.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  mkdirSync(join(home, "work", "app"), { recursive: true });
  const log = join(home, ".claude", ".context-doctor-limits.jsonl");
  // Hourly readings from the window's start: up to 100% 20 hours ago, then held there.
  writeFileSync(log, Array.from({ length: 96 }, (_, i) => JSON.stringify({ ts: START + (i + 1) * HOUR - 5 * MIN, app: "claude", w: "seven_day", pct: Math.min(100, Math.round(((i + 1) / 76) * 1000) / 10), reset: RESET / 1000, src: "mod" })).join("\n") + "\n");
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { hasExtraUsageEnabled: true }, cachedExtraUsageDisabledReason: null }));
  const write = (times: number[]) => writeFileSync(transcript, times.sort((a, b) => a - b).map((ts, i) => JSON.stringify({
    type: "assistant", uuid: `u${i}`, timestamp: new Date(ts).toISOString(), cwd: join(home, "work", "app"), sessionId: "s1",
    message: { id: `msg_${i}`, model: "claude-sonnet-5", role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 100_000, output_tokens: 0 } },
  })).join("\n") + "\n");
  return { home, cache, write, env: cleanEnv(home, { CONTEXT_DOCTOR_CACHE_DIR: cache }), forecasts: join(home, ".claude", ".context-doctor-forecasts.jsonl") };
}

const run = (env: NodeJS.ProcessEnv, at: number, args: string[]) => spawnSync(process.execPath, [...frozenClock(at), cli, ...args], { env, encoding: "utf8", timeout: 60_000 });

test("end to end: budget and limits record the forecast once; after the reset limits grades it, and --json carries it", () => {
  const s = setup();
  try {
    // Before: one request an hour over the last day, two an hour before it ($0.20 each): $14.40-$25.20 for the 72 hours.
    const before = usage(1, 2).map((p) => p.ts);
    s.write(before);
    assert.equal(run(s.env, NOW, ["budget", "50/day"]).status, 0);
    const b = run(s.env, NOW, ["budget"]);
    assert.match(b.stdout, /about \$14\.40 to \$25\.20 more at your pace/);
    const lim = run(s.env, NOW + 10 * MIN, ["limits"]);
    assert.equal(lim.status, 0, lim.stderr);
    assert.doesNotMatch(lim.stdout, /^Forecast on/m, "nothing to grade before the reset");
    const recorded = readForecasts(s.forecasts);
    assert.equal(recorded.length, 1, "budget recorded it; limits ten minutes later did not again");
    assert.deepEqual([recorded[0].at, recorded[0].window, recorded[0].resetsAt, recorded[0].low, recorded[0].high], [NOW, "seven_day", RESET, 14.4, 25.2]);

    // The 72 hours after it: three requests an hour, $43.20, then one after the reset (not counted).
    const after = Array.from({ length: 72 * 3 }, (_, i) => NOW + (i + 1) * 20 * MIN - MIN);
    s.write([...before, ...after, RESET + 30 * MIN]);
    const graded = run(s.env, RESET + HOUR, ["limits"]);
    assert.equal(graded.status, 0, graded.stderr);
    assert.match(graded.stdout, /\nForecast on Oct 14: \$14\.40-\$25\.20 on usage credits for the 3 days to the weekly reset; it came to \$43\.20 \(at list, an estimate\), above the range \(1\.7x its top\)\.\n/);
    const json = JSON.parse(run(s.env, RESET + HOUR, ["limits", "--json"]).stdout);
    assert.equal(json.forecastGrades.length, 1);
    assert.equal(json.forecastGrades[0].usd.toFixed(2), "43.20");
    assert.equal(json.forecastGrades[0].forecast.low, 14.4);
    // Past the reset no new forecast is made, so nothing more is recorded.
    assert.equal(readForecasts(s.forecasts).length, 1);
  } finally {
    rmSync(s.home, { recursive: true, force: true });
    rmSync(s.cache, { recursive: true, force: true });
  }
});
