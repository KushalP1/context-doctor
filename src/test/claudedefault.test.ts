/**
 * Claude Code's own auto-compact window (ROADMAP K1). Claude Code 2.1.334
 * sets its "auto" window near 400k on most current 1M models by itself. The
 * window in effect is read from auto compactions that were not written
 * ahead (`precomputed: true`) and did not follow an idle gap; where it is
 * Claude Code's 400k with no window set, `fix` and `savings` show the lever
 * as already applied (not ranked, not counted), and `compact-window`
 * replays smaller sizes against 400k. Older versions at ~1M are unchanged.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeDefaultInputs, claudeDefaultText, compactWindowAuto, currentCompactWindow, detectClaudeDefault, estimateCompactWindows, renderCompactWindows, windowAt, windowsSeenIn } from "../compactwindow.js";
import { readAppWindows } from "../appwindow.js";
import { planFixes, renderFixPlan, type FixInputs } from "../fix.js";
import { estimateSavings, renderSavings } from "../savings.js";
import { autoCompactWindowCheck } from "../doctor.js";

const NO_ENV = { CONTEXT_DOCTOR_NO_MANAGED_SETTINGS: "1" } as NodeJS.ProcessEnv;
const MIN = 60_000;
const DAY0 = Date.now() - 2 * 86_400_000;
let n = 0;

interface Compaction {
  pre: number;
  /** Written ahead while the person was away (another path). */
  precomputed?: boolean;
  /** Time from the request before it. */
  gapMs?: number;
  /** Claude Code's idle-compaction notice after it. */
  idleNotice?: boolean;
}

/**
 * A main-thread transcript on `model` and `version`: 30 (or `count`)
 * requests a minute apart growing 100k -> 390k (or to `peak`), then `compaction` if any, then
 * 15 requests growing from 80k.
 */
function session(dir: string, model: string, version: string, compaction?: Compaction, opts: { start?: number; peak?: number; count?: number } = {}): string {
  const p = join(dir, `s${++n}.jsonl`);
  const rows: unknown[] = [];
  let t = opts.start ?? DAY0;
  const count = opts.count ?? 30;
  const step = ((opts.peak ?? 390_000) - 100_000) / (count - 1);
  const req = (prompt: number) => {
    rows.push({ type: "assistant", uuid: `u${n}-${rows.length}`, version, timestamp: new Date(t).toISOString(), message: { id: `m${n}-${rows.length}`, model, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, cache_read_input_tokens: Math.round(prompt) - 5, cache_creation_input_tokens: 0, output_tokens: 10 } } });
  };
  for (let i = 0; i < count; i++) { req(100_000 + i * step); t += MIN; }
  if (compaction) {
    t += (compaction.gapMs ?? MIN) - MIN;
    rows.push({ type: "system", subtype: "compact_boundary", uuid: `c${n}`, version, timestamp: new Date(t).toISOString(), compactMetadata: { trigger: "auto", preTokens: compaction.pre, ...(compaction.precomputed ? { precomputed: true, durationMs: 50 } : { durationMs: 64_000 }) } });
    if (compaction.idleNotice) rows.push({ type: "system", subtype: "informational", uuid: `i${n}`, version, timestamp: new Date(t).toISOString(), content: "Compacted while idle" });
    t += MIN;
    for (let i = 0; i < 15; i++) { req(80_000 + i * 10_000); t += MIN; }
  }
  writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return p;
}

const dirOf = (tag: string) => mkdtempSync(join(tmpdir(), `cd-k1-${tag}-`));

test("2.1.334 compacting at 368k with no window set is Claude Code's own 400k; the window per model and version is read from it", () => {
  const dir = dirOf("own");
  const own = session(dir, "claude-opus-5-5", "2.1.334", { pre: 367_870 });
  const old = session(dir, "claude-opus-5-5", "2.1.331", { pre: 965_000 }, { start: DAY0 - 86_400_000, peak: 960_000 });
  const seen = windowsSeenIn([old, own], 0).seen;
  assert.equal(seen.length, 2);
  const cd = detectClaudeDefault(seen);
  assert.ok(cd, "found");
  assert.equal(cd.window, 400_000);
  assert.equal(cd.preTokens, 367_870);
  assert.equal(cd.version, "2.1.334");
  assert.deepEqual(cd.models, ["claude-opus-5-5"]);
  assert.match(claudeDefaultText(cd), /^Claude Code compacts near 400k by itself now: it compacted at 368k on Opus 5\.5 on \d{4}-\d\d-\d\d \(Claude Code 2\.1\.334, no window set\)$/);
  const r = estimateCompactWindows([400_000], 30, [old, own]);
  assert.deepEqual(r.windowsSeen?.map((w) => [w.model, w.version, w.window]), [["claude-opus-5-5", "2.1.331", 1_000_000], ["claude-opus-5-5", "2.1.334", 400_000]]);
  assert.equal(windowAt(965_000), 1_000_000);
  assert.equal(windowAt(367_870), 400_000);
});

test("2.1.331 at 965k is unchanged: no default, the report as before", () => {
  const dir = dirOf("old");
  const old = session(dir, "claude-opus-5-5", "2.1.331", { pre: 965_000 }, { peak: 960_000 });
  // A 2.1.334 session that never reached a compaction says nothing either.
  const quiet = session(dir, "claude-opus-5-5", "2.1.334");
  assert.equal(detectClaudeDefault(windowsSeenIn([old, quiet], 0).seen), undefined);
  const r = estimateCompactWindows([400_000], 30, [old]);
  assert.equal(r.claudeDefault, undefined);
  assert.ok(r.estimates[0].savedUsd > 0, "the 400k lever stays");
  assert.ok(Math.abs(r.estimates[0].withWindowUsd - (r.estimates[0].baselineUsd - r.estimates[0].savedUsd)) < 1e-9);
});

test("precomputed rows, idle compactions and compactions after an idle gap are not the window", () => {
  const dir = dirOf("ignored");
  const pre = session(dir, "claude-opus-5-5", "2.1.334", { pre: 368_000, precomputed: true });
  const idle = session(dir, "claude-opus-5-5", "2.1.334", { pre: 368_000, idleNotice: true, gapMs: 54 * MIN });
  const gap = session(dir, "claude-opus-5-5", "2.1.334", { pre: 368_000, gapMs: 2 * 60 * MIN });
  const manual = join(dir, "manual.jsonl");
  writeFileSync(manual, JSON.stringify({ type: "assistant", version: "2.1.334", timestamp: new Date(DAY0).toISOString(), message: { id: "x", model: "claude-opus-5-5", usage: { input_tokens: 368_000 } } }) + "\n" +
    JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "cm", version: "2.1.334", timestamp: new Date(DAY0 + MIN).toISOString(), compactMetadata: { trigger: "manual", preTokens: 368_000 } }) + "\n");
  assert.deepEqual(windowsSeenIn([pre, idle, gap, manual], 0).seen, []);
  const r = estimateCompactWindows([400_000], 30, [pre, idle, gap, manual]);
  assert.equal(r.claudeDefault, undefined);
  assert.equal(r.windowsSeen, undefined);
});

test("a window set by the user, a model still at 1M on 2.1.334, and the models Claude Code's own record lists", () => {
  const dir = dirOf("set");
  const own = session(dir, "claude-opus-5-5", "2.1.334", { pre: 368_000 });
  const seen = windowsSeenIn([own], 0).seen;
  // A number set for every model, or for this one: the person's window, not Claude Code's.
  assert.equal(detectClaudeDefault(seen, { windowSet: () => true }), undefined);
  // Its latest 2.1.334 compaction back near 1M (opted out with /autocompact 1m, say): not on the lower window.
  const later = session(dir, "claude-opus-5-5", "2.1.334", { pre: 966_000 }, { start: DAY0 + 3_600_000 * 5, peak: 960_000 });
  assert.equal(detectClaudeDefault(windowsSeenIn([own, later], 0).seen), undefined);
  // Listed by Claude Code's record: counted once one is seen, never alone.
  const listed = [{ model: "claude-fable-5-2", window: 400_000 }, { model: "claude-opus-5-5", window: 400_000 }, { model: "claude-haiku-4-5", window: 400_000 }];
  const cd = detectClaudeDefault(seen, { listed });
  assert.deepEqual(cd?.models, ["claude-opus-5-5", "claude-fable-5-2"]);
  assert.deepEqual(cd?.listedOnly, ["claude-fable-5-2"]);
  assert.match(claudeDefaultText(cd!), /Claude Code's own settings list the same 400k for Fable 5\.2$/);
  // Only the models the sessions ran on are named.
  assert.deepEqual(detectClaudeDefault(seen, { listed, used: ["claude-opus-5-5"] })?.listedOnly, []);
  const fableOnly = session(dir, "claude-fable-5-2", "2.1.334");
  assert.equal(detectClaudeDefault(windowsSeenIn([fableOnly], 0).seen, { listed }), undefined);
});

test("compact-window replays smaller sizes against Claude Code's 400k, not 1M, and says so", () => {
  const dir = dirOf("replay");
  // Last month on 2.1.331: up to 900k, no compaction. Today on 2.1.334: compacted at 368k.
  const big = session(dir, "claude-opus-5-5", "2.1.331", undefined, { peak: 900_000, count: 120 });
  const own = session(dir, "claude-opus-5-5", "2.1.334", { pre: 368_000 });
  const windows = [200_000, 400_000, 600_000];
  const asSet = estimateCompactWindows(windows, 30, [big, own], 0, undefined, { windowSet: () => true });
  const r = estimateCompactWindows(windows, 30, [big, own]);
  assert.ok(r.claudeDefault);
  assert.equal(r.claudeDefault.sessions, 2);
  const [w200, w400, w600] = r.estimates;
  assert.ok(Math.abs(w400.savedUsd) < 1e-9, "400k saves nothing over Claude Code's own 400k");
  // 600k: against 400k too, not against how the sessions ran.
  assert.ok(Math.abs(w600.savedUsd - (asSet.estimates[2].savedUsd - asSet.estimates[1].savedUsd)) < 1e-9);
  // What Claude Code's 400k saves is what the 400k lever used to claim.
  assert.ok(Math.abs(r.claudeDefault.savedUsd - asSet.estimates[1].savedUsd) < 1e-9);
  assert.ok(r.claudeDefault.savedUsd > 0);
  // 200k: only what it saves beyond 400k.
  assert.ok(Math.abs(w200.savedUsd - (asSet.estimates[0].savedUsd - asSet.estimates[1].savedUsd)) < 1e-9);
  assert.ok(Math.abs(r.claudeDefault.inEffectUsd - (w400.baselineUsd - r.claudeDefault.savedUsd)) < 1e-9);
  // The cost columns are what each window would cost, as before.
  for (const [i, e] of r.estimates.entries()) assert.ok(Math.abs(e.withWindowUsd - asSet.estimates[i].withWindowUsd) < 1e-9);
  const text = renderCompactWindows(r);
  const flat = text.replace(/\s+/g, " ");
  assert.match(text, /Now: not set: Claude Code's own default, near 400k for Opus 5\.5\./);
  assert.match(flat, /Claude Code compacts near 400k by itself now: it compacted at 368k on Opus 5\.5/);
  assert.match(flat, /Where it compacted mid-work: Opus 5\.5 near 400k on 2\.1\.334 \(1\)\./);
  assert.match(text, /400k .*← Claude Code's default/);
  assert.match(flat, /Each window's saving is against the window in effect: on the 2 sessions mostly on Opus 5\.5, Claude Code's own 400k, which would have saved \$\d+\.\d\d \(\d+%\) of them by itself/);
  // A window the person set: as before, nothing about Claude Code's.
  const mine = renderCompactWindows(r, 300_000);
  assert.doesNotMatch(mine, /Claude Code's default/);
});

test("fix: Claude Code's 400k leaves the ranking for already applied; the rest of the sessions stay a lever", () => {
  const base: FixInputs = { days: 30, billedUsd: 2_496 };
  const cd = { window: 400_000, text: "Claude Code compacts near 400k by itself now: it compacted at 368k on Opus 5.5 on 2026-12-02 (Claude Code 2.1.334, no window set)", savedUsd: 773 };
  const fixes = planFixes({ ...base, compactWindow: { window: 400_000, savedUsd: 0, savedShare: 0, compactionsPerWeek: 9, nowPerWeek: 1, claudeDefault: cd } });
  const f = fixes.find((x) => x.id === "compact-window")!;
  assert.equal(f.state, "applied");
  assert.equal(f.savedUsd, undefined);
  const text = renderFixPlan(30, 2_496, fixes, []);
  assert.doesNotMatch(text, /^\d+\. Compact earlier/m);
  assert.match(text, /Already applied\n  ✓ Compact earlier: Claude Code compacts near 400k by itself now: it compacted at 368k on Opus 5\.5 on 2026-12-02 \(Claude Code 2\.1\.334, no window set\)\. On your last 30 days that is about \$773: Claude Code's saving, not context-doctor's, so not counted here/);
  // Sessions on another model still pay: ranked, with Claude Code's part said beside it.
  const rest = planFixes({ ...base, compactWindow: { window: 400_000, savedUsd: 120, savedShare: 0.05, compactionsPerWeek: 9, nowPerWeek: 1, claudeDefault: cd } });
  const g = rest.find((x) => x.id === "compact-window")!;
  assert.equal(g.state, "available");
  assert.equal(g.savedUsd, 120);
  assert.match(g.detail!.join("\n"), /The figure above is only the sessions on other models\./);
  // A window the person set wins over everything: as before.
  const set = planFixes({ ...base, compactWindow: { window: 400_000, savedUsd: 0, savedShare: 0, compactionsPerWeek: 0, nowPerWeek: 0, current: 400_000, claudeDefault: cd } });
  assert.equal(set.find((x) => x.id === "compact-window")!.note, "autoCompactWindow is 400000");
});

test("savings: the lever reads 'applied by Claude Code' with no figure in the ranking", () => {
  const dir = dirOf("savings");
  const paths = [session(dir, "claude-opus-5-5", "2.1.334", { pre: 368_000 })];
  const r = estimateSavings(30, {}, paths);
  const cd = { window: 400_000, text: "Claude Code compacts near 400k by itself now: it compacted at 368k on Opus 5.5 on 2026-12-02 (Claude Code 2.1.334, no window set)", savedUsd: 773 };
  const text = renderSavings(r, false, { window: 400_000, savedUsd: 0, compactionsPerWeek: 2, nowPerWeek: 1, isCurrent: false, claudeDefault: cd });
  assert.match(text, /3\. Compact earlier \(400k window\) +applied   by Claude Code/);
  assert.match(text, /Claude\s+Code's saving, not context-doctor's, so not counted here\.\s+Nothing\s+to set\./);
  assert.doesNotMatch(text, /Set it with: context-doctor compact-window/);
  // Sessions on other models still pay (audit 2026-12-08): setting 400k reaches only those, and the line says so.
  const rest = renderSavings(r, false, { window: 400_000, savedUsd: 30, compactionsPerWeek: 2, nowPerWeek: 1, isCurrent: false, claudeDefault: cd });
  assert.doesNotMatch(rest, /Set it with: context-doctor compact-window/);
  assert.match(rest, /For the other models too: context-doctor compact-window 400k \(no\s+change\s+where Claude Code already compacts there\)/);
  // Without it, as before.
  const before = renderSavings(r, false, { window: 400_000, savedUsd: 500, compactionsPerWeek: 2, nowPerWeek: 1, isCurrent: false });
  assert.match(before, /Set it with: context-doctor compact-window 400k/);
});

test("autoCompactWindow \"auto\" is Claude Code's default; a number, or a per-model one, is a window set", () => {
  const home = mkdtempSync(join(tmpdir(), "cd-k1-auto-"));
  mkdirSync(join(home, ".claude"));
  const settings = (s: unknown) => writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(s));
  settings({ autoCompactWindow: "auto" });
  assert.equal(currentCompactWindow(home, NO_ENV, home), undefined);
  assert.match(compactWindowAuto(home, NO_ENV, home)!, /autoCompactWindow in .*settings\.json/);
  assert.equal(claudeDefaultInputs({ home, cwd: home, env: NO_ENV }).windowSet("claude-opus-5-5"), false);
  const empty = estimateCompactWindows([400_000], 30, []);
  assert.match(renderCompactWindows(empty, undefined, undefined, [], false, compactWindowAuto(home, NO_ENV, home)), /Now: "auto" in .*: Claude Code's own default/);
  settings({ autoCompactWindow: 500_000 });
  assert.equal(compactWindowAuto(home, NO_ENV, home), undefined);
  assert.equal(claudeDefaultInputs({ home, cwd: home, env: NO_ENV }).windowSet("claude-opus-5-5"), true);
  settings({ modelSettings: { "claude-opus-5-5": { autoCompactWindow: 1_000_000 } } });
  const per = claudeDefaultInputs({ home, cwd: home, env: NO_ENV }).windowSet;
  assert.equal(per("claude-opus-5-5-20261101"), true);
  assert.equal(per("claude-fable-5-2"), false);
});

test("Claude Code's own record of its lower window is read from ~/.claude.json, never written", () => {
  const home = mkdtempSync(join(tmpdir(), "cd-k1-listed-"));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ cachedGrowthBookFeatures: { tengu_glimmering_blanket: { windows: { "claude-opus-5-5": 400_000, "claude-fable-5-2": 400_000, default: 1 }, hostPercent: 92 } } }));
  assert.deepEqual(readAppWindows({ home, cwd: home, env: NO_ENV }).listed, [{ model: "claude-fable-5-2", window: 400_000 }, { model: "claude-opus-5-5", window: 400_000 }]);
  const bare = mkdtempSync(join(tmpdir(), "cd-k1-listed-bare-"));
  writeFileSync(join(bare, ".claude.json"), "{}");
  assert.equal(readAppWindows({ home: bare, cwd: bare, env: NO_ENV }).listed, undefined);
});

test("doctor says it once the history shows it, and nothing otherwise", () => {
  const home = mkdtempSync(join(tmpdir(), "cd-k1-doctor-"));
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), "{}");
  const dir = dirOf("doctor");
  const own = session(dir, "claude-opus-5-5", "2.1.334", { pre: 368_000 });
  const old = session(dir, "claude-opus-5-5", "2.1.331", { pre: 965_000 }, { peak: 960_000 });
  const c = autoCompactWindowCheck(30, Date.now(), { home, cwd: home, env: NO_ENV, paths: [own] });
  assert.equal(c?.status, "ok");
  assert.match(c!.detail!, /^Claude Code compacts near 400k by itself now: .*\. Nothing to set$/);
  assert.equal(autoCompactWindowCheck(30, Date.now(), { home, cwd: home, env: NO_ENV, paths: [old] }), undefined);
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ autoCompactWindow: 400_000 }));
  assert.equal(autoCompactWindowCheck(30, Date.now(), { home, cwd: home, env: NO_ENV, paths: [own] }), undefined);
});
