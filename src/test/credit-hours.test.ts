/**
 * L1: on usage credits Claude Code writes a 5-minute cache unless a setting
 * says otherwise. cache-misses names those hours instead of blaming the
 * version, the cache-ttl lever prices its part from them net of the 1-hour
 * write premium, and the idle-compaction wording stops promising an update
 * to someone already on 2.1.332+.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheMisses, renderCacheMisses } from "../cachemisses.js";
import { creditsTtlLine, creditsTtlSaving, estimateCacheTtl, renderCacheTtl } from "../cachettl.js";
import { creditHoursOf, creditHoursText, type CreditsInputs } from "../credits.js";
import { emptyIdleSplit, idleSplitText, addToSplit } from "../coldresume.js";
import { planFixes, renderFixPlan, type FixInputs } from "../fix.js";
import type { LimitReading } from "../limits.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const M = "claude-opus-5-5";

function transcript(rows: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "cd-credit-hours-"));
  const p = join(dir, "s.jsonl");
  writeFileSync(p, rows.join("\n") + "\n");
  return p;
}

let n = 0;
/** One reply: `read` from the cache, `write` to it at 1 hour or 5 minutes, on `version`, in the Desktop app. */
function reply(at: number, read: number, write: number, oneHour: boolean, version: string): string {
  const id = n++;
  return JSON.stringify({
    type: "assistant", timestamp: new Date(at).toISOString(), version, entrypoint: "claude-desktop", uuid: `ch-${id}`, isSidechain: false,
    message: { id: `msg_ch${id}`, role: "assistant", model: M, content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: oneHour ? 0 : write, ephemeral_1h_input_tokens: oneHour ? write : 0 } } },
  });
}

/** `count` requests a minute apart that read a growing 50k context, on one version and lifetime. */
function steady(start: number, count: number, oneHour: boolean, version: string): string[] {
  const rows: string[] = [];
  let ctx = 50_000;
  for (let i = 0; i < count; i++) {
    rows.push(reply(start + i * MIN, i === 0 ? 0 : ctx, i === 0 ? ctx : 500, oneHour, version));
    if (i > 0) ctx += 500;
  }
  return rows;
}

/** The weekly limit: 60% a day before `full`, 100% at `full`, resetting two days after it. */
function ledger(full: number, now: number): CreditsInputs {
  const resetsAt = full + 2 * DAY;
  const r = (ts: number, pct: number): LimitReading => ({ ts, app: "claude", window: "seven_day", pct, resetsAt, windowMs: 7 * DAY, source: "mod" });
  return { readings: [r(full - DAY, 60), r(full, 100), r(full + HOUR, 100)], overage: [], extraUsage: { enabled: true }, now };
}

test("2.1.331 going from 1-hour to 5-minute writes at a 100% reading is credits, not the version", () => {
  const now = Date.now();
  const t0 = now - 6 * DAY;
  const full = t0 + 3 * DAY;
  const paths: string[] = [];
  // 2.1.330: all 1 hour. 2.1.331: 1 hour until the weekly read 100%, 5 minutes after it.
  for (let s = 0; s < 5; s++) paths.push(transcript(steady(t0 + s * 2 * HOUR, 50, true, "2.1.330")));
  for (let s = 0; s < 5; s++) paths.push(transcript(steady(t0 + DAY + s * 2 * HOUR, 50, true, "2.1.331")));
  for (let s = 0; s < 5; s++) paths.push(transcript(steady(full + HOUR + s * 2 * HOUR, 50, false, "2.1.331")));
  // And on credits, returns 10 minutes apart on the 5-minute cache: each writes the whole 100k again.
  const back: string[] = [];
  for (let i = 0; i < 4; i++) back.push(reply(full + DAY + i * 10 * MIN, 0, 100_000, false, "2.1.331"));
  paths.push(transcript(back));

  // Without the ledger's word, the fall reads as the version's.
  const blind = cacheMisses(30, paths, undefined, undefined, null);
  assert.ok(blind.regressions.some((g) => g.metric === "1-hour cache share" && g.from === "2.1.330" && g.to === "2.1.331"), JSON.stringify(blind.regressions));
  assert.equal(blind.credits, undefined);

  const credits = creditHoursOf(ledger(full, now), now - 30 * DAY)!;
  assert.deepEqual(credits.spans, [{ from: full, to: full + 2 * DAY }]);
  assert.equal(credits.at(full + HOUR), true);
  assert.equal(credits.at(full - HOUR), false);
  const r = cacheMisses(30, paths, undefined, undefined, credits);
  assert.deepEqual(r.regressions.filter((g) => g.metric === "1-hour cache share"), [], "the version is not blamed");
  // The table still shows the version's whole share; the credit hours are named apart.
  assert.equal(r.byVersion.find((v) => v.version === "2.1.331")!.oneHourShare! < 0.6, true);
  const c = r.credits!;
  assert.equal(c.requests, 5 * 50 + 4);
  assert.equal(c.oneHourShare, 0);
  assert.equal(c.otherOneHourShare, 1);
  assert.equal(c.when, creditHoursText(credits));
  // Three returns (the first request has nothing before it), each 10 minutes after the last, same model.
  assert.equal(c.returns!.returns, 3);
  assert.equal(c.returns!.withinHour, 3);
  // Each: the 100k context at the 5-minute write rate less a read, $4 x 1.25 - $0.20 per million.
  assert.ok(Math.abs(c.returns!.withinHourUsd - (3 * 100_000 * (4 * 1.25 - 0.2)) / 1e6) < 1e-9, String(c.returns!.withinHourUsd));
  const text = renderCacheMisses(r).replace(/\n/g, " ");
  assert.match(text, /On usage credits \([^)]+, 2 days\) Claude Code writes a 5-minute cache unless promptCacheTtl says otherwise\. 0% of cache writes were 1 hour then, 100% the rest of the time\. 3 returns within the hour re-wrote \$1\.44 above cache-read price; a 1-hour cache would have read them\. These hours are left out of "Changes after an upgrade": the 5-minute cache there is credits, not the version\./);
  assert.doesNotMatch(text, /1-hour TTL went from/);
});

test("off the ledger's word nothing changes: extra usage off, or no window at 100%", () => {
  const now = Date.now();
  const full = now - 2 * DAY;
  assert.equal(creditHoursOf({ ...ledger(full, now), extraUsage: { enabled: false } }, now - 30 * DAY), undefined);
  // Off now, but requests kept going through hours after the 100% reading: it was on then (audit 2026-12-08).
  // Off now, but Opus kept going through hours after the 100% reading: probably on credits then (audit 2026-12-08).
  const reqs = (model: string) => Array.from({ length: 20 }, (_, i) => ({ ts: full + 3 * HOUR + i * MIN, model }));
  const offNow = creditHoursOf({ ...ledger(full, now), extraUsage: { enabled: false } }, now - 30 * DAY, reqs("claude-opus-5-5"));
  assert.deepEqual(offNow?.spans, [{ from: full, to: full + 2 * DAY }]);
  assert.equal(creditHoursOf({ ...ledger(full, now), extraUsage: { enabled: false } }, now - 30 * DAY, reqs("claude-fable-5-2")), undefined, "Fable alone: its own allowance");
  assert.equal(creditHoursOf({ ...ledger(full, now), extraUsage: { enabled: false } }, now - 30 * DAY, reqs("claude-opus-5-5").slice(0, 5)), undefined, "a handful proves nothing");
  const under = ledger(full, now);
  under.readings = under.readings.map((x) => ({ ...x, pct: Math.min(x.pct, 90) }));
  assert.equal(creditHoursOf(under, now - 30 * DAY), undefined);
  // The API's own word wins where it speaks: in use is credits, not in use is not, even in a spent window.
  const told = { ...ledger(full, now), overage: [{ ts: full + 3 * HOUR, inUse: false }, { ts: full - 5 * HOUR, inUse: true }] } as CreditsInputs;
  const c = creditHoursOf(told, now - 30 * DAY)!;
  assert.equal(c.at(full + 3 * HOUR + MIN), false);
  assert.equal(c.at(full - 5 * HOUR + MIN), true);
  assert.equal(c.at(full + 5 * HOUR), true);
});

test("the cache-ttl replay prices the credit hours' part net of the 1-hour write premium", () => {
  const now = Date.now();
  const t0 = now - 3 * DAY;
  // On credits: a 100k write, then the same 100k written again 10 minutes later (a 5-minute cache gone cold).
  // Off credits, a day later: the same pair.
  const p = transcript([
    reply(t0, 0, 100_000, false, "2.1.334"),
    reply(t0 + 10 * MIN, 0, 100_000, false, "2.1.334"),
    reply(t0 + DAY, 0, 100_000, false, "2.1.334"),
    reply(t0 + DAY + 10 * MIN, 0, 100_000, false, "2.1.334"),
  ]);
  const onCredits = (ts: number) => ts < t0 + HOUR;
  const r = estimateCacheTtl(30, { paths: [p], subagentPaths: [], minRequests: 1, credits: onCredits });
  // As billed, two 100k writes at 1.25 x $4: $1.00. At 1 hour, the first write at 2 x $4 ($0.80, the premium)
  // and the return reads the 100k instead ($0.02): $0.82, so $0.18 saved net of the premium.
  const c = r.main.credits!;
  assert.equal(c.requests, 2);
  assert.ok(Math.abs(c.billedUsd - 1.0) < 1e-9, String(c.billedUsd));
  assert.ok(Math.abs(c.at1hUsd - 0.82) < 1e-9, String(c.at1hUsd));
  assert.equal(c.keptWarmAt1h, 1);
  const s = creditsTtlSaving(r.main)!;
  assert.ok(Math.abs(s.usd - 0.18) < 1e-9);
  // The whole period saves twice that; the credit hours are half of it.
  assert.ok(Math.abs(r.main.billedUsd - r.main.at1hUsd - 0.36) < 1e-9);
  assert.equal(creditsTtlLine(r.main, "Dec 1 11:15 to Dec 5 00:30"), 'On usage credits (Dec 1 11:15 to Dec 5 00:30, 2 requests) Claude Code writes a 5-minute cache unless promptCacheTtl says otherwise: "1h" there would have saved $0.18, net of the 1-hour write premium (1 return kept warm).');
  assert.match(renderCacheTtl(r, { overrides: [] }, [], undefined, "Dec 1 11:15 to Dec 5 00:30"), /On usage credits \(Dec 1 11:15 to Dec 5 00:30, 2 requests\)/);
  // With promptCacheTtl already set, nothing is said; with no credit hours, nothing either.
  assert.doesNotMatch(renderCacheTtl(r, { main: "1h", overrides: [] }), /usage credits/);
  assert.equal(estimateCacheTtl(30, { paths: [p], subagentPaths: [], minRequests: 1 }).main.credits, undefined);
  // A return past the hour gains nothing from 1 hour: only the premium, said as a cost.
  const late = transcript([reply(t0, 0, 100_000, false, "2.1.334"), reply(t0 + 2 * HOUR, 0, 100_000, false, "2.1.334")]);
  const lr = estimateCacheTtl(30, { paths: [late], subagentPaths: [], minRequests: 1, credits: () => true });
  assert.match(creditsTtlLine(lr.main)!, /"1h" there would have cost \$0\.60 more, the 1-hour write premium above what it keeps warm\.$/);
});

test("fix: the cache-ttl lever's credit-hours part under it, and one line when on credits now", () => {
  const base: FixInputs = {
    days: 30,
    billedUsd: 2000,
    ttl: { days: 30, main: { transcripts: 10, requests: 5000, billedUsd: 2000, at5mUsd: 2600, at1hUsd: 1770, oneHourShare: 0.66, keptWarmAt1h: 171, wentColdAt5m: 0, unpriced: 0, credits: { requests: 3212, billedUsd: 700, at1hUsd: 500, keptWarmAt1h: 157 } }, subagents: { transcripts: 0, requests: 0, billedUsd: 0, at5mUsd: 0, at1hUsd: 0, oneHourShare: 0, keptWarmAt1h: 0, wentColdAt5m: 0, unpriced: 0 } },
    currentTtl: { overrides: [] },
  };
  const when = "Dec 1 11:15 to Dec 5 00:30";
  const fix = planFixes({ ...base, creditHours: { when, hours: 85, now: "seven_day" } }).find((f) => f.id === "cache-ttl")!;
  assert.equal(fix.savedUsd, 230);
  assert.deepEqual(fix.creditHours, { savedUsd: 200, requests: 3212, keptWarm: 157, when });
  assert.deepEqual(fix.detail, [
    "$200 of it in the hours on usage credits (Dec 1 11:15 to Dec 5 00:30, 3,212 requests), net of the 1-hour write premium: 157 returns kept warm. On credits Claude Code writes a 5-minute cache unless this setting says otherwise.",
    "You are on usage credits now (your weekly limit is used up): until it resets, each pause over 5 minutes writes the whole context again unless this is set.",
  ]);
  const plan = renderFixPlan(30, 2000, [fix], [], undefined, undefined, undefined, 0, undefined, "seven_day");
  assert.match(plan, /\[cache-ttl\]\n {5}\$200 of it in the hours on usage credits/);
  // Not on credits now: the part, without the line.
  assert.equal(planFixes({ ...base, creditHours: { when, hours: 85 } }).find((f) => f.id === "cache-ttl")!.detail!.length, 1);
  // No credit hours on file, or the setting already 1 hour: nothing added.
  assert.equal(planFixes(base).find((f) => f.id === "cache-ttl")!.detail, undefined);
  assert.equal(planFixes({ ...base, currentTtl: { main: "1h", overrides: [] }, creditHours: { when, hours: 85 } }).find((f) => f.id === "cache-ttl")!.state, "applied");
});

test("savings' wording: no update promised to someone on 2.1.332+, and idle compaction never runs on credits", () => {
  const older = { claudeUsd: 0, claude: 0, olderUsd: 181, older: 102 };
  const before = idleSplitText(415, 243, older).join(" ");
  assert.match(before, /so after an update yours may be as little as \$234\./);
  const s = emptyIdleSplit();
  addToSplit(s, "older", 181, "2.1.331");
  assert.equal(s.newest, undefined, "2.1.331 is before 2.1.332: an update is still ahead");
  addToSplit(s, undefined, 10, "2.1.334");
  addToSplit(s, undefined, 10, "2.1.332");
  assert.equal(s.newest, "2.1.334");
  const now = idleSplitText(415, 243, { ...older, newest: "2.1.334" }).join(" ");
  assert.equal(now, "102 returns ($181) ran on Claude Code before 2.1.332, with a 1-hour cache, 200k+ tokens and limits under 70% (where the limits ledger has a reading): you run 2.1.334 now, whose own idle compaction takes such returns while you are away, except on usage credits or with a 5-minute cache, where it does not run.");
  assert.doesNotMatch(now, /after an update/);
  assert.match(idleSplitText(10, 3, emptyIdleSplit()).join(" "), /a 5-minute cache, on usage credits, or a limit at 70%\+/);
});
