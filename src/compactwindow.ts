/**
 * `context-doctor compact-window`: compact earlier, automatically, in every
 * Claude Code surface, including the desktop app.
 *
 * Claude Code auto-compacts near the model's window. With a 1M-token window
 * that is ~970k (measured: 31 compactions on the author's machine, median
 * preTokens 970,119), so long sessions spend most of their life re-reading
 * 400k-900k tokens on every message. Claude Code has a native setting for
 * this, `autoCompactWindow` in ~/.claude/settings.json ("Auto-compact window
 * size"): it compacts as if the window were that size. It is a settings key,
 * not an environment variable, so the desktop app (which filters settings env
 * it sets itself) honours it, and no proxy or hook is involved.
 *
 * The trade-off is real: more compactions, each replacing history with a
 * summary. So this measures both sides on the user's own history and changes
 * nothing until asked. The replay uses the usage every transcript records;
 * its baseline came within 9% of the billed figure on the author's history.
 * Like `savings`, the replay decides each session's SHARE saved, and that
 * share is applied to what the session was billed (its recorded usage at
 * list price): "as now" is the same billed figure `savings` shows, over the
 * same sessions (10+ requests in the window), so the two never disagree.
 *
 * Claude Code 2.1.334 sets its own "auto" window near 400k on most current
 * 1M models (CHANGELOG: "Changed auto-compact's per-model auto setting to
 * near 400K on most current 1M models", rolling out). Where the person's
 * own history shows it doing so (an auto compaction, not written ahead and
 * not while idle, near 400k on 2.1.334+, with no window set), the window in
 * effect is that one: sessions on those models are measured against it, and
 * what it saves is Claude Code's, not a lever of ours (ROADMAP K1).
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { listSessions, replyCounter, isClaudeSession } from "./session.js";
import { billedCost, cacheWriteSplit, rateCard, ratesAt, requestCost, writeMultiplier, writePerM, type ModelPricing, type RateCard } from "./pricing.js";
import { priceBasis } from "./orgrates.js";
import { realModel } from "./tokens.js";
import { backupOnce } from "./install.js";
import { ABSENT, readSettings, setJsonPath, withSettingsLock, writeAtomic } from "./settingsedit.js";
import { compactWindowOverrides, effectiveCompactWindow, settingsSources } from "./effective.js";
import { withInvocation } from "./invocation.js";
import { IDLE_COMPACT_AT, idleCompactMinTokens, isIdleCompactNotice, REQUEST_ROWS } from "./coldresume.js";
import { rowsOf } from "./scan.js";
import { claudeDir, tilde } from "./claudedir.js";
import { modelKey, readAppWindows, sameModel } from "./appwindow.js";
import { compareVersions } from "./modelswitch.js";
import { contextWindowFor } from "./tokens.js";
import { modelName } from "./subagentmodel.js";

/** Claude Code compacts at about this share of the window (970k of 1M, measured). */
const TRIGGER_SHARE = 0.97;
/** Context right after a compaction: system prompt, tools and the summary (median 75,447, measured). */
const AFTER_COMPACT = 75_000;
/** Output tokens a compaction summary costs, at the model's output price. */
const SUMMARY_OUTPUT = 20_000;
const TTL_MS = 3_600_000;

export const MIN_WINDOW = 100_000;
export const MAX_WINDOW = 1_000_000;

/** The Claude Code version whose own "auto" window is near 400k on most current 1M models (CHANGELOG, 2026-12-01). */
export const DEFAULT_WINDOW_SINCE = "2.1.334";
/** That window. */
export const CLAUDE_DEFAULT_WINDOW = 400_000;
/**
 * A mid-work auto compaction in this band, on a 1M model, is at a window near
 * 400k, not 1M (the author's: 368k on 2.1.334; every earlier one ~965k).
 */
const NEAR_DEFAULT = [300_000, 450_000] as const;
/** Claude Code compacts this far under its window (965k of 1M, 368k of 400k, measured). */
const COMPACT_BUFFER = 32_000;
/**
 * A compaction this long after the request before it may be Claude Code's
 * idle compaction (it acts at 90% of a 1-hour cache), not one at the window.
 */
const IDLE_GAP_MS = IDLE_COMPACT_AT * TTL_MS;

/**
 * One auto compaction at the window: not written ahead while the person was
 * away (`precomputed: true`, 200k-650k in ~50 ms, another path), not an idle
 * compaction, and not after an idle gap. `preTokens` is the context it read.
 */
export interface WindowSeen {
  /** The model of the request before it. */
  model: string;
  /** The Claude Code version that wrote it. */
  version?: string;
  at: number;
  preTokens: number;
}

/** The window in effect for a model on a version, inferred from where it compacted. */
export interface WindowInEffect {
  model: string;
  version?: string;
  /** Compactions it is read from. */
  compactions: number;
  /** Their median context. */
  preTokens: number;
  /** The window that compacts there, to the nearest 50k. */
  window: number;
}

/** Claude Code's own lower window, as seen on this machine. */
export interface ClaudeDefault {
  window: number;
  /** The first compaction near it: when, at what context, on which model and version. */
  firstAt: number;
  preTokens: number;
  model: string;
  version: string;
  /** The models it applies to (settings keys): those seen compacting near it, and those Claude Code's own record lists at it. */
  models: string[];
  /** Of them, the ones only Claude Code's record lists (none seen compacting near it yet). */
  listedOnly: string[];
}

/** What a report says about Claude Code's own window once measured on the sessions. */
export type ClaudeDefaultMeasured = ClaudeDefault & {
  /** Sessions measured against it. */
  sessions: number;
  /** What it saves on them against how they were billed: Claude Code's saving, not context-doctor's. */
  savedUsd: number;
  /** All sessions' input with it in effect (the rest as billed). */
  inEffectUsd: number;
  /** Compactions there would be over the period with it. */
  compactions: number;
};

export interface WindowEstimate {
  window: number;
  /** Input billed as the sessions ran ("as now"): recorded usage at list price, as `savings` reports it. */
  baselineUsd: number;
  /** The replay's own model of the same baseline, from which each session's share saved is taken. */
  replayBaselineUsd: number;
  withWindowUsd: number;
  savedUsd: number;
  savedPct: number;
  /** Compactions there would be over the period with this window. */
  compactions: number;
}

export interface CompactWindowReport {
  days: number;
  /** Sessions with 10+ requests in the period: the ones replayed (the same rule as `savings`). */
  sessions: number;
  /** Claude Code transcripts written in the period, replayed or not. */
  transcripts: number;
  /** Compactions that actually happened over the period (Claude Code's own, or /compact). */
  actualCompactions: number;
  /** Of those, Claude Code's idle compactions (a quiet session compacted before its cache expired). */
  idleCompactions?: number;
  estimates: WindowEstimate[];
  /** Re-read tokens charged to each simulated compaction (0 when not measured). */
  rereadTokens?: number;
  /**
   * Sessions not replayed at the windows because most of their requests ran
   * on a model whose window the Desktop app asked about (appwindow.ts): in
   * "as now", saving nothing. Absent when none.
   */
  leftAlone?: { sessions: number; models: string[] };
  /** The window in effect per model and Claude Code version, from the period's auto compactions at the window (with `claudeDefault`). */
  windowsSeen?: WindowInEffect[];
  /**
   * Claude Code's own lower window, when the history shows it and no window
   * is set: sessions mostly on its models are measured against it (each
   * estimate's `savedUsd` is against the window in effect, not 1M). Absent
   * otherwise, and the report is as before.
   */
  claudeDefault?: ClaudeDefaultMeasured;
}

/**
 * A request with its own rate card (its model's prices, fast mode and
 * US-only as it recorded them, and a long-prompt tier the replay applies to
 * each simulated prompt: a smaller window can take a Haiku 5.5 prompt under
 * 100k, where all of it bills at the lower rates), or a compaction. `copy`:
 * already counted from another transcript (a fork copies its parent's
 * history); it still shapes the replay, it is not billed twice.
 */
type Req =
  | { at: number; prompt: number; card?: RateCard; copy: boolean; billedUsd: number }
  | { compact: true; copy: boolean; idle?: boolean; seen?: WindowSeen };

const UNPRICED: ModelPricing = { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0 };

/**
 * `writeMult`: what this session pays to write a token to the cache,
 * relative to input, from the 5-minute and 1-hour writes its usage records.
 * The replay charges writes that never happened (a cold re-read, a fresh
 * context after a simulated compaction); the harness would have written
 * those at the TTL it writes everything else at, mostly 1 hour (2x) for
 * Claude Code's main thread, not the 1.25x a constant assumed.
 */
function readRequests(path: string, runRows?: Set<string>): { reqs: Req[]; writeMult: number; priced: boolean; models: Map<string, number>; seen: WindowSeen[] } {
  const reqs: Req[] = [];
  const models = new Map<string, number>();
  let model: string | undefined, writes5m = 0, writes1h = 0, priced = false, lastAt: number | undefined;
  const sighting = replyCounter(runRows);
  rowsOf(path, REQUEST_ROWS).forEach((e) => {
    if (!e || e.isSidechain) return;
    if (e.type === "system" && e.subtype === "compact_boundary") {
      const copy = typeof e.uuid === "string" && !!runRows?.has(e.uuid);
      if (typeof e.uuid === "string") runRows?.add(e.uuid);
      // An auto compaction at the window: not precomputed (written ahead while away), and right after work.
      const md = e.compactMetadata ?? {};
      const at = Date.parse(e.timestamp);
      const atWindow = !copy && md.trigger === "auto" && md.precomputed !== true && typeof md.preTokens === "number" && md.preTokens > 0
        && model !== undefined && lastAt !== undefined && Number.isFinite(at) && at - lastAt < IDLE_GAP_MS;
      reqs.push({ compact: true, copy, ...(atWindow ? { seen: { model: model!, ...(typeof e.version === "string" ? { version: e.version } : {}), at, preTokens: md.preTokens } } : {}) });
      return;
    }
    // Claude Code's idle compaction marks its boundary with a notice row.
    if (isIdleCompactNotice(e)) {
      const last = reqs[reqs.length - 1];
      if (last && "compact" in last) last.idle = true;
      return;
    }
    if (e.type !== "assistant" || !e.message) return;
    const seen = sighting(e);
    if (seen === "repeat") return;
    const u = e.message.usage ?? {};
    const prompt = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    const at = Date.parse(e.timestamp);
    if (!(prompt > 0) || !Number.isFinite(at)) return;
    lastAt = at;
    // Each request at its own model's price; "<synthetic>" rows carry no usage.
    model = realModel(e.message.model) ?? model;
    if (model && seen !== "copy") models.set(model, (models.get(model) ?? 0) + 1);
    const card = rateCard(model, u, at);
    if (card) priced = true;
    const w = cacheWriteSplit(u);
    writes5m += w.fiveMinute;
    writes1h += w.oneHour;
    reqs.push({ at, prompt, ...(card ? { card } : {}), copy: seen === "copy", billedUsd: billedCost(model, u, at)?.promptUsd ?? 0 });
  });
  // An idle compaction (its notice follows the boundary) is not one at the window.
  const seen = reqs.flatMap((r) => ("compact" in r && r.seen && !r.idle ? [r.seen] : []));
  return { reqs, writeMult: writeMultiplier(writes5m, writes1h), priced, models, seen };
}

/** The auto compactions at the window in these transcripts since `since` (a fork's copy counted once). */
export function windowsSeenIn(paths: string[], since: number): { seen: WindowSeen[]; used: string[] } {
  const runRows = new Set<string>();
  const seen: WindowSeen[] = [];
  const used = new Set<string>();
  for (const p of paths) {
    try {
      const r = readRequests(p, runRows);
      seen.push(...r.seen.filter((s) => s.at >= since));
      for (const m of r.models.keys()) used.add(modelKey(m));
    } catch { /* unreadable: skipped */ }
  }
  return { seen, used: [...used] };
}

/** The window that compacts at `preTokens`, to the nearest 50k. */
export function windowAt(preTokens: number): number {
  return Math.round((preTokens + COMPACT_BUFFER) / 50_000) * 50_000;
}

/** The window in effect per model and Claude Code version, from compactions at the window. */
export function windowsInEffect(seen: WindowSeen[]): WindowInEffect[] {
  const groups = new Map<string, WindowSeen[]>();
  for (const s of seen) {
    const key = `${modelKey(s.model)} ${s.version ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  return [...groups.values()].map((g) => {
    const pre = g.map((s) => s.preTokens).sort((a, b) => a - b);
    const median = pre[Math.floor((pre.length - 1) / 2)];
    return { model: modelKey(g[0].model), ...(g[0].version ? { version: g[0].version } : {}), compactions: g.length, preTokens: median, window: windowAt(median) };
  }).sort((a, b) => a.model.localeCompare(b.model) || compareVersions(a.version ?? "0", b.version ?? "0"));
}

const nearDefault = (pre: number) => pre >= NEAR_DEFAULT[0] && pre <= NEAR_DEFAULT[1];
const onDefaultVersion = (v: string | undefined) => v !== undefined && compareVersions(v, DEFAULT_WINDOW_SINCE) >= 0;
const isBig = (model: string) => (contextWindowFor(model) ?? 0) >= 900_000;

/**
 * Claude Code's own lower window, when this machine shows it: an auto
 * compaction at the window near 400k on a 1M model on 2.1.334+, for a model
 * no setting gives a window. Its models are those seen there, plus, once one
 * is seen (the rollout reached this account), the ones Claude Code's own
 * record lists at that window (`listed`, appwindow.ts), less any whose
 * latest compaction on 2.1.334+ was still near the full window. Older
 * versions, and compactions near 1M, change nothing.
 */
export function detectClaudeDefault(seen: WindowSeen[], opts: { windowSet?: (model: string) => boolean; listed?: Array<{ model: string; window: number }>; used?: string[] } = {}): ClaudeDefault | undefined {
  const set = opts.windowSet ?? (() => false);
  const recent = seen.filter((s) => onDefaultVersion(s.version) && isBig(s.model) && !set(s.model)).sort((a, b) => a.at - b.at);
  // A model whose latest compaction on 2.1.334+ was not near 400k is not on the lower window (yet, or opted out).
  const latest = new Map<string, WindowSeen>();
  for (const s of recent) latest.set(modelKey(s.model), s);
  const off = new Set([...latest.entries()].filter(([, s]) => !nearDefault(s.preTokens)).map(([m]) => m));
  const near = recent.filter((s) => nearDefault(s.preTokens) && !off.has(modelKey(s.model)));
  if (!near.length) return undefined;
  const seenModels = [...new Set(near.map((s) => modelKey(s.model)))];
  const listedOnly = [...new Set((opts.listed ?? [])
    .filter((l) => l.window === CLAUDE_DEFAULT_WINDOW && isBig(l.model) && !set(l.model))
    .map((l) => modelKey(l.model)))]
    // Only the models the sessions ran on (`used`, when given): the rest of the list says nothing about them.
    .filter((m) => !seenModels.includes(m) && !off.has(m) && (!opts.used || opts.used.includes(m))).sort();
  const first = near[0];
  return { window: CLAUDE_DEFAULT_WINDOW, firstAt: first.at, preTokens: first.preTokens, model: modelKey(first.model), version: first.version!, models: [...seenModels, ...listedOnly], listedOnly };
}

/**
 * Replay one session twice: as it ran, and with compaction whenever the
 * context reaches the window's trigger. Both arms are priced as the prompt
 * cache bills, in USD at each request's own model (warm: the cache-read rate
 * on what was there + a write for what is new; cold after an hour idle: a
 * write for everything, writes at the session's own `writeMult`); each
 * simulated compaction also pays its own request and summary.
 *
 * `reread`: tokens a session fetches again after a compaction because the
 * summary dropped them (measured by `context-doctor compactions`). Each
 * simulated compaction writes them to the cache and carries them onward.
 */
function replay(reqs: Req[], window: number, since: number, reread = 0, writeMult = 1.25, idleMin = idleCompactMinTokens()): { base: number; sim: number; extra: number; actual: number; idle: number } {
  let base = 0, sim = 0, extra = 0, actual = 0, idle = 0;
  let removed = 0, prevActual: number | undefined, prevSim: number | undefined, prevAt: number | undefined;
  for (const r of reqs) {
    if ("compact" in r) {
      if (prevAt !== undefined && prevAt >= since && !r.copy) { actual++; if (r.idle) idle++; }
      // An idle compaction acts only on a context of idleMin or more: where
      // the smaller window had already left less, Claude Code would not have
      // compacted the simulated session here. It keeps its own context (now
      // larger than the real one, so `removed` turns negative), and its cache.
      if (r.idle && removed > 0 && prevSim !== undefined && prevSim < idleMin) {
        removed = AFTER_COMPACT - prevSim;
        prevActual = undefined;
        continue;
      }
      // A real compaction in the transcript: the simulated arm compacts there too.
      if (prevAt !== undefined && prevAt >= since && removed === 0 && !r.copy) extra++;
      removed = 0; prevActual = prevSim = undefined; continue;
    }
    // Requests before the window, or already counted from a forked copy,
    // still shape both arms; only the rest are billed.
    const counted = r.at >= since && !r.copy;
    const cold = prevAt === undefined || r.at - prevAt > TTL_MS;
    // Each prompt, real or simulated, at its own tier's rates.
    const rates = (ctx: number) => (r.card ? ratesAt(r.card, ctx) : UNPRICED);
    const cost = (ctx: number, prev: number | undefined) => {
      const p = rates(ctx);
      const write = writePerM(p, writeMult);
      if (cold) return write * ctx;
      const fresh = prev === undefined || ctx < prev ? ctx : ctx - prev;
      return p.cacheReadPerM * (ctx - fresh) + write * fresh;
    };
    if (counted) base += cost(r.prompt, prevActual);
    let ctx = r.prompt - removed;
    // The real context fell below what we had removed (a rewind with no
    // compaction marker): the two arms are back in step.
    if (ctx < AFTER_COMPACT && removed > 0) { removed = 0; ctx = r.prompt; }
    let simPrev = prevSim;
    if (ctx >= TRIGGER_SHARE * window) {
      const p = rates(ctx);
      if (counted) { sim += p.cacheReadPerM * ctx + p.outputPerM * SUMMARY_OUTPUT + writePerM(p, writeMult) * reread; extra++; }
      removed = r.prompt - AFTER_COMPACT - reread;
      ctx = AFTER_COMPACT + reread;
      simPrev = undefined; // everything after a compaction is new to the cache
    }
    if (counted) sim += cost(ctx, simPrev);
    prevActual = r.prompt;
    prevSim = ctx;
    prevAt = r.at;
  }
  return { base, sim, extra, actual, idle };
}

export function estimateCompactWindows(
  windows: number[],
  days = 30,
  paths?: string[],
  rereadTokens = 0,
  onProgress?: (done: number, total: number) => void,
  opts: {
    /** Models whose window the Desktop app asked about: a session mostly on one is left as it ran. */
    leaveModels?: string[];
    /** Whether a setting gives this model a window (a number): Claude Code's own window does not apply to it. */
    windowSet?: (model: string) => boolean;
    /** The windows Claude Code's own record lists per model (appwindow.ts `listed`). */
    listed?: Array<{ model: string; window: number }>;
  } = {}
): CompactWindowReport {
  const since = Date.now() - days * 86_400_000;
  const targets = paths ?? listSessions(10_000).filter((s) => isClaudeSession(s) && s.modifiedAt.getTime() >= since).map((s) => s.path);
  // Read first, replay after: where Claude Code compacted (every session's) decides the window in effect for each.
  const parsedAll: Array<ReturnType<typeof readRequests>> = [];
  const seen: WindowSeen[] = [];
  // Shared by every transcript of the run, so a fork's copy counts once.
  const runRows = new Set<string>();
  for (const [i, p] of targets.entries()) {
    onProgress?.(i, targets.length);
    let parsed: ReturnType<typeof readRequests>;
    try { parsed = readRequests(p, runRows); } catch { continue; }
    parsedAll.push(parsed);
    seen.push(...parsed.seen.filter((s) => s.at >= since));
  }
  const used = [...new Set(parsedAll.flatMap((x) => [...x.models.keys()].map(modelKey)))];
  const found = detectClaudeDefault(seen, { windowSet: opts.windowSet, listed: opts.listed, used });
  const acc = windows.map((w) => ({ window: w, billed: 0, saved: 0, replayBase: 0, extra: 0 }));
  let sessions = 0, actualCompactions = 0, idleCompactions = 0, left = 0;
  let cdSessions = 0, cdSaved = 0, cdCompactions = 0, billedAll = 0;
  const leftModels = new Set<string>();
  for (const parsed of parsedAll) {
    // The same sessions `savings` counts: 10+ requests of its own in the
    // period. An unpriced session counts too, at $0, as it does there.
    const counted = parsed.reqs.filter((r): r is Extract<Req, { at: number }> => !("compact" in r) && r.at >= since && !r.copy);
    if (counted.length < 10) continue;
    sessions++;
    const billed = counted.reduce((n, r) => n + r.billedUsd, 0);
    billedAll += billed;
    const asNow = replay(parsed.reqs, Number.MAX_SAFE_INTEGER, since, 0, parsed.writeMult);
    actualCompactions += asNow.actual;
    idleCompactions += asNow.idle;
    // Most of its requests on a model the Desktop app asked about: that window is the person's, left alone.
    const main = [...parsed.models.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
    const leave = main ? opts.leaveModels?.find((m) => sameModel(m, main)) : undefined;
    if (leave) {
      left++;
      leftModels.add(leave);
      for (const a of acc) { a.billed += billed; a.replayBase += asNow.base / 1e6; a.extra += asNow.actual; }
      continue;
    }
    // Mostly on a model Claude Code now compacts near 400k by itself: each window is measured against that one, not the full window.
    const share = (r: { base: number; sim: number }) => (r.base > 0 ? (r.base - r.sim) / r.base : 0);
    let inEffect = 0;
    if (found && main && found.models.includes(modelKey(main))) {
      const d = replay(parsed.reqs, found.window, since, rereadTokens, parsed.writeMult);
      inEffect = share(d);
      cdSessions++;
      cdSaved += inEffect * billed;
      cdCompactions += d.extra;
    }
    for (const a of acc) {
      const r = replay(parsed.reqs, a.window, since, rereadTokens, parsed.writeMult);
      // The replay's share saved, applied to what this session was billed.
      const s = share(r);
      a.billed += billed;
      a.saved += (s - inEffect) * billed;
      a.replayBase += r.base / 1e6;
      a.extra += r.extra;
    }
  }
  onProgress?.(targets.length, targets.length);
  return {
    days,
    sessions,
    transcripts: targets.length,
    actualCompactions,
    idleCompactions,
    rereadTokens,
    ...(left ? { leftAlone: { sessions: left, models: [...leftModels] } } : {}),
    // Said only with Claude Code's own window, so a report without it reads as before.
    ...(found ? { windowsSeen: windowsInEffect(seen), claudeDefault: { ...found, sessions: cdSessions, savedUsd: cdSaved, inEffectUsd: billedAll - cdSaved, compactions: cdCompactions } } : {}),
    estimates: acc.map((a) => ({
      window: a.window,
      baselineUsd: a.billed,
      replayBaselineUsd: a.replayBase,
      // Billed, less Claude Code's own window's saving where it is in effect, less this window's against it.
      withWindowUsd: a.billed - cdSaved - a.saved,
      savedUsd: a.saved,
      savedPct: a.billed > 0 ? a.saved / a.billed : 0,
      compactions: a.extra,
    })),
  };
}

/** "37 sessions with 10+ requests (of 85 transcripts)": what the replayed reports count, said the same way. */
export function sessionsLabel(sessions: number, transcripts: number): string {
  const s = `${sessions} session${sessions === 1 ? "" : "s"} with 10+ requests`;
  return transcripts > sessions ? `${s} (of ${transcripts} transcripts)` : s;
}

export function settingsPath(home?: string): string {
  return join(claudeDir(home), "settings.json");
}

/**
 * The auto-compact window Claude Code will use, when it is a number: managed,
 * project and user settings merged, CLAUDE_CODE_AUTO_COMPACT_WINDOW first
 * (CLAUDE_CONFIG_DIR honoured). Undefined when none is set or it is "auto".
 */
export function currentCompactWindow(home?: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): number | undefined {
  const v = effectiveCompactWindow(settingsSources({ home, cwd, env }), env).value;
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Where `autoCompactWindow: "auto"` is the setting in effect (Claude Code's
 * own default, which 2.1.334 lowers near 400k on most 1M models), else
 * undefined.
 */
export function compactWindowAuto(home?: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string | undefined {
  const e = effectiveCompactWindow(settingsSources({ home, cwd, env }), env);
  return typeof e.value === "string" && e.value.trim().toLowerCase() === "auto" ? e.where : undefined;
}

/**
 * What the replay needs to tell Claude Code's own window: which models a
 * setting gives a window (a number, per model or for all; "auto" is Claude
 * Code's default, not a window), and the windows Claude Code's own record
 * lists. Read-only.
 */
export function claudeDefaultInputs(opts: { home?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {}): { windowSet: (model: string) => boolean; listed: Array<{ model: string; window: number }> } {
  const env = opts.env ?? process.env;
  const sources = settingsSources({ home: opts.home, cwd: opts.cwd ?? process.cwd(), env });
  const windowSet = (model: string) => {
    const v = effectiveCompactWindow(sources, env, modelKey(model)).value;
    return typeof v === "number" || (typeof v === "string" && Number(v) > 0);
  };
  let listed: Array<{ model: string; window: number }> = [];
  try { listed = readAppWindows({ home: opts.home, cwd: opts.cwd, env }).listed ?? []; } catch { /* nothing listed */ }
  return { windowSet, listed };
}

/** What keeps a user-level autoCompactWindow from taking effect: environment, project or managed settings, per-model windows. */
export function compactWindowBlockers(home?: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string[] {
  return compactWindowOverrides(settingsSources({ home, cwd, env }), env);
}

/** What setCompactWindow did, so the CLI can say exactly that. */
export interface SetWindowResult {
  /** False when the setting already was what was asked (or, for off, was never set). */
  changed: boolean;
  /** settings.json did not exist and was created. */
  created: boolean;
  /** The copy of the previous settings.json, when there was one to copy. */
  backup?: string;
  /** The value before, as written (undefined: not set). */
  previous?: unknown;
}

/**
 * Set (or with undefined, remove) autoCompactWindow in the user's
 * settings.json, editing only that key. Nothing is written when nothing
 * changes: `off` with no window set used to create a settings.json of `{}`.
 * A .backup is kept when there was a file.
 */
export function setCompactWindow(window: number | undefined, home?: string): SetWindowResult {
  if (window !== undefined && (!Number.isInteger(window) || window < MIN_WINDOW || window > MAX_WINDOW)) {
    throw new Error(`window must be a whole number of tokens between ${MIN_WINDOW} and ${MAX_WINDOW}`);
  }
  const p = settingsPath(home);
  // Read and written under the lock fix and autopilot take: a concurrent writer's key is not lost.
  return withSettingsLock(p, () => {
    const cur = readSettings(p);
    const previous = cur.data.autoCompactWindow;
    if (window === undefined ? previous === undefined : previous === window) return { changed: false, created: false, ...(previous !== undefined ? { previous } : {}) };
    const next = setJsonPath(cur.text, ["autoCompactWindow"], window === undefined ? ABSENT : window);
    backupOnce(p);
    writeAtomic(p, next);
    return { changed: true, created: cur.text === undefined, backup: cur.text !== undefined ? `${p}.context-doctor.backup` : undefined, previous };
  });
}

/** "400k" / "400000" / "0.4m" -> 400000. Undefined when unparseable. */
export function parseWindow(raw: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([km]?)\s*$/i.exec(raw);
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2].toLowerCase() === "m" ? 1e6 : m[2].toLowerCase() === "k" ? 1e3 : 1);
  return Math.round(n);
}

// A window that costs more reads "-$296", not "$-296".
const usd = (n: number) => `${n < 0 && (Math.abs(n) >= 100 ? Math.round(n) !== 0 : Number(n.toFixed(2)) !== 0) ? "-" : ""}${Math.abs(n) >= 100 ? `$${Math.round(Math.abs(n)).toLocaleString("en-US")}` : `$${Math.abs(n).toFixed(2)}`}`;
const k = (n: number) => `${Math.round(n / 1000)}k`;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** "Opus 5.5, Fable 5.2 and Sonnet 5.5". */
const names = (models: string[]) => models.map((m) => modelName(m)).join(", ").replace(/, ([^,]+)$/, " and $1");

/**
 * What Claude Code does now, in one plain sentence: "Claude Code compacts
 * near 400k by itself now: it compacted at 368k on Opus 5.5 on 2026-12-02
 * (Claude Code 2.1.334, no window set)", and the models only its own record
 * lists. `auto`: where "auto" is set, else none is.
 */
export function claudeDefaultText(cd: ClaudeDefault, auto?: string): string {
  const set = auto ? `"auto" in ${auto}` : "no window set";
  const listed = cd.listedOnly.length ? `; Claude Code's own settings list the same ${k(cd.window)} for ${names(cd.listedOnly)}` : "";
  return `Claude Code compacts near ${k(cd.window)} by itself now: it compacted at ${k(cd.preTokens)} on ${modelName(cd.model)} on ${day(cd.firstAt)} (Claude Code ${cd.version}, ${set})${listed}`;
}

/** "Opus 5.5 near 1M on 2.1.331 (4), near 400k on 2.1.334 (1)": where Claude Code compacted mid-work, per model and version. */
export function windowsSeenText(seen: WindowInEffect[]): string {
  const byModel = new Map<string, WindowInEffect[]>();
  for (const w of seen) byModel.set(w.model, [...(byModel.get(w.model) ?? []), w]);
  const win = (n: number) => (n >= 999_500 ? `${Number((n / 1e6).toFixed(1))}M` : k(n));
  return [...byModel.entries()].map(([m, ws]) => `${modelName(m)} ${ws.map((w) => `near ${win(w.window)} on ${w.version ?? "an unknown version"} (${w.compactions})`).join(", ")}`).join("; ");
}

/**
 * `auto`: where `autoCompactWindow: "auto"` is set (Claude Code's own
 * default), when it is.
 */
export function renderCompactWindows(r: CompactWindowReport, current?: number, limitLines?: (estimates: WindowEstimate[]) => string[], appLines: string[] = [], serverSet = false, auto?: string): string {
  const lines: string[] = [];
  lines.push("Auto-compact window: compact earlier, automatically (Claude Code's own setting)");
  // Counted and said exactly as `savings` says it, so the two screens agree.
  lines.push(`Last ${r.days} days, ${sessionsLabel(r.sessions, r.transcripts ?? r.sessions)}, ${priceBasis()}`);
  lines.push("─".repeat(66));
  const cd = current ? undefined : r.claudeDefault;
  // `serverSet`: Anthropic's server sets a window for some model (appwindow.ts), which Claude Code uses where no setting does.
  const unset = auto
    ? `"auto" in ${auto}: Claude Code's own default (near the model's full window before Claude Code ${DEFAULT_WINDOW_SINCE}; near 400k on most 1M models from it)`
    : serverSet
      ? "not set in your settings: Claude Code compacts at the window Anthropic's server sets (below), else near the model's full window"
      : "not set: Claude Code compacts near the model's full window";
  if (current) lines.push(`Now: ${k(current)} (set in ${tilde(settingsPath())})`);
  else if (cd) {
    // Claude Code's own lower window, seen on this machine (ROADMAP K1).
    lines.push(`Now: ${auto ? `"auto" in ${auto}` : "not set"}: Claude Code's own default, near ${k(cd.window)} for ${names(cd.models)}.`);
    lines.push(...wrapText(`${claudeDefaultText(cd, auto)}.`));
    if (r.windowsSeen?.length) lines.push(...wrapText(`Where it compacted mid-work: ${windowsSeenText(r.windowsSeen)}.`));
  } else lines.push(`Now: ${unset}`);
  // What the Desktop app asked, and what the server sets: only when something is on file.
  lines.push(...appLines);
  if (r.sessions === 0) {
    lines.push("No sessions with 10+ requests in the window to replay.");
    return withInvocation(lines.join("\n"));
  }
  lines.push("");
  lines.push("  window   input cost   saved            compactions");
  for (const e of r.estimates) {
    const mark = current === e.window ? "  ← current" : cd && e.window === cd.window ? "  ← Claude Code's default" : "";
    lines.push(`  ${k(e.window).padStart(6)}   ${usd(e.withWindowUsd).padStart(10)}   ${(usd(e.savedUsd) + ` (${Math.round(e.savedPct * 100)}%)`).padEnd(16)} ${String(e.compactions).padStart(4)} (${((e.compactions / r.days) * 7).toFixed(1)}/week)${mark}`);
  }
  lines.push(`  as now   ${usd(r.estimates[0]?.baselineUsd ?? 0).padStart(10)}                    ${String(r.actualCompactions).padStart(4)} (${((r.actualCompactions / r.days) * 7).toFixed(1)}/week${r.idleCompactions ? `; ${r.idleCompactions} while idle` : ""})`);
  const inLimitLines = limitLines?.(r.estimates) ?? [];
  if (inLimitLines.length) {
    lines.push("");
    lines.push(...inLimitLines);
  }
  lines.push("");
  lines.push("\"as now\" is what you were billed (transcript usage at list price, as in");
  if (cd) {
    const pct = r.estimates[0]?.baselineUsd ? ` (${Math.round((cd.savedUsd / r.estimates[0].baselineUsd) * 100)}%)` : "";
    lines.push("`context-doctor savings`). Each window's saving is against the window in");
    lines.push(...wrapText(`effect: on ${cd.sessions === 1 ? "the session" : `the ${cd.sessions} sessions`} mostly on ${names(cd.models)}, Claude Code's own ${k(cd.window)}, which would have saved ${usd(cd.savedUsd)}${pct} of them by itself (Claude Code's saving, not one to set). Elsewhere, against the full window.`));
  } else {
    lines.push("`context-doctor savings`); each window saves the replay's share of it.");
  }
  if (r.rereadTokens) {
    lines.push(`Each simulated compaction also pays for ~${Math.round(r.rereadTokens / 100) / 10}k tokens of files read again afterwards`);
    lines.push("(measured on your compactions: context-doctor compactions).");
  }
  lines.push("Each compaction replaces the session's history with a summary, so a smaller");
  lines.push(cd
    ? "window trades detail for cost. Set one with:  context-doctor compact-window 300k"
    : "window trades detail for cost. Set one with:  context-doctor compact-window 400k");
  lines.push("Undo with:  context-doctor compact-window off");
  return withInvocation(lines.join("\n"));
}

/** Plain text in lines of at most 76 characters, at word boundaries. */
function wrapText(text: string, width = 76): string[] {
  const out: string[] = [];
  let line = "";
  for (const w of text.split(" ")) {
    if (line && line.length + 1 + w.length > width) { out.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out;
}
