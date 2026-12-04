/**
 * Cold resume: coming back to a large session after the prompt cache expired.
 *
 * Claude Code caches the conversation for an hour on a subscription (five
 * minutes on the API). Come back later and the next message re-sends the
 * whole context at the cache-WRITE rate (2x input for the 1-hour cache,
 * 1.25x for 5 minutes), and every message after it re-reads it (the model's
 * cache-read rate, 2.5-10% of input). On a 500k-token session that is the
 * most expensive moment of the day, and the one moment `/compact` is
 * cheapest to accept: the cache is being rebuilt anyway.
 *
 * Measured on the author's 133 days of Claude Code history: 401 returns to a
 * session over 150k tokens after more than 65 idle minutes (median context
 * 517k). Compacting right after the first reply, counting the compaction
 * request itself and only the messages up to the next such return, would have
 * saved $4,053 at list price, about $914 a month; it paid off in 296 of 401
 * cases, and the worst single loss was $2.30 (sessions left after a few more
 * messages). So this advises, with the numbers, and the user decides. (That
 * replay priced reads at 0.1x and writes at 1.25x of the session's first
 * model. At each model's own read rate, Opus 5.5 at 5% and Fable 5.1 at
 * 2.5%, the re-reads compaction avoids cost far less: the author's last 7
 * days went from $332 to $139.)
 *
 * It works where the proxy cannot: the desktop app's Code tab runs Claude Code
 * host-orchestrated and drops a settings-file ANTHROPIC_BASE_URL, but it runs
 * the every-prompt hook, which is where this is called from.
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { forEachLine, replyCounter, textOf } from "./session.js";
import { pick, rowsOf, slimUsage, type Extractor } from "./scan.js";
import { cacheWriteSplit, formatUsd, rateCard, ratesAt, writeMultiplier, writePerM, type ModelPricing, type RateCard } from "./pricing.js";
import { contextWindowFor, formatTokens, isCodeLike, realModel } from "./tokens.js";
import { claudeDir } from "./claudedir.js";

/**
 * Claude Code's own idle compaction (2.1.290+, account-gated by a server
 * flag; the `idleCompaction` setting can only turn it off). Read from the
 * 2.1.295 and 2.1.299 binaries: while a session sits idle on the 1-hour
 * cache, it compacts at 90% of the cache's lifetime (~54 minutes), while the
 * cache is still warm, when the context holds at least
 * CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS (floor 100k; default 200,000). It
 * skips 5-minute caches ("not_one_hour"), smaller sessions ("small"), a cache
 * that already lapsed (a machine asleep) and sessions near a usage limit.
 * The compact boundary it writes says trigger "auto", the same as a full
 * window, and is followed by an informational row with this text; the
 * headless host's variant (CLAUDE_CODE_SLEEP_COMPACT) queues a hidden
 * `/compact` instead. Either way a compaction ends the idle period, so the
 * cold-resume offer below stays silent after it, and keeps covering what
 * idle compaction skips: 5-minute caches, sessions of 150k-200k tokens, and
 * returns after the machine slept through the compaction moment.
 */
export const IDLE_COMPACT_NOTICE = "Compacted while idle";
/**
 * The same, as the Desktop app's Code tab and VS Code do it (2.1.314+): the
 * summary is written while the person is away and swapped in at their next
 * message once the cache has expired, so the boundary (`precomputed: true`)
 * and this notice come at the return, not at ~54 minutes. On the author's
 * machine 40 of these in 30 days (2.1.309 to 2.1.331), all in the Desktop
 * app, which this file counted as none until 2026-11-28.
 */
export const IDLE_COMPACT_AWAY_NOTICE = "Compacted using a summary written while you were away";
/**
 * The third (ROADMAP L5, read from the 2.1.334 binary): the same swap of a
 * summary written ahead, when Claude Code installs it because the prompt
 * cache expired rather than after an idle stretch (its `installedOnCacheExpiry`
 * is not "idle"). Claude Code's own compaction all the same: the return is
 * not offered `/compact`.
 */
export const IDLE_COMPACT_EXPIRED_NOTICE = "Compacted because the prompt cache expired, using a summary written earlier";
/** Claude Code's idle-compaction minimum when CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS is unset (2.1.299, unchanged in 2.1.332). */
export const IDLE_COMPACT_MIN_TOKENS = 200_000;
/** Its floor for CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS (2.1.332: `Math.max(1e5, ...)`). */
export const IDLE_COMPACT_FLOOR_TOKENS = 100_000;

/** The row Claude Code writes after an idle compaction's boundary (any of the three kinds). */
export function isIdleCompactNotice(e: any): boolean {
  return e?.type === "system" && typeof e.content === "string" && [IDLE_COMPACT_NOTICE, IDLE_COMPACT_AWAY_NOTICE, IDLE_COMPACT_EXPIRED_NOTICE].some((n) => e.content.startsWith(n));
}

/**
 * Claude Code 2.1.332 compacts an idle session near a usage limit too, up
 * to a point. Through 2.1.331 it skipped any session whose limit status was
 * not "allowed" ("near_limit"), so a warning on either window stopped it;
 * from 2.1.332 it skips only a status that is rejected, or a warning at 70%
 * or more of the window that raised it (`utilization < 0.7`, no surpassed
 * threshold). Read from the two binaries. Everything else is unchanged: the
 * 1-hour cache only, the 200k default (100k floor), at 90% of the cache's
 * lifetime while it is still warm, `"idleCompaction": false` in settings to
 * turn it off (and, for the Desktop app's away summary,
 * `precomputeCompactionEnabled`), and a server flag per account.
 */
export const IDLE_COMPACT_UNDER_LIMIT_SINCE = "2.1.332";
/** The share of a limit window (%) at which 2.1.332 still skips idle compaction. */
export const IDLE_COMPACT_LIMIT_PCT = 70;
/** Claude Code arms idle compaction for this share of the cache's lifetime after the last request (2.1.332's 0.9: ~54 minutes). */
export const IDLE_COMPACT_AT = 0.9;

/** a >= b, dotted versions; false when `a` is unknown. */
function versionAtLeast(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0), y = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return true;
}

/** A limit reading as the ledger keeps it (limits.ts LimitReading): only what this needs. */
export interface LimitPoint { ts: number; window: string; pct: number; resetsAt?: number; windowMs?: number }

/**
 * How full the fuller of Claude's two limit windows was at `ts`, from the
 * limits ledger: each window's latest reading at or before it, while that
 * reading's window had not reset. Undefined when the ledger says nothing for
 * that moment (no reading, or every one stale): the limit condition is then
 * not applied.
 */
export function limitAt(readings: LimitPoint[]): (ts: number) => number | undefined {
  const byWindow = new Map<string, LimitPoint[]>();
  for (const r of readings) {
    if (r.window !== "five_hour" && r.window !== "seven_day") continue;
    (byWindow.get(r.window) ?? byWindow.set(r.window, []).get(r.window)!).push(r);
  }
  for (const list of byWindow.values()) list.sort((a, b) => a.ts - b.ts);
  return (ts: number) => {
    let most: number | undefined;
    for (const list of byWindow.values()) {
      let lo = 0, hi = list.length - 1, at = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (list[mid].ts <= ts) { at = mid; lo = mid + 1; } else hi = mid - 1; }
      if (at < 0) continue;
      const r = list[at];
      const ends = r.resetsAt ?? r.ts + (r.windowMs ?? (r.window === "five_hour" ? 5 : 168) * HOUR_MS);
      if (ts >= ends) continue;
      most = Math.max(most ?? 0, r.pct);
    }
    return most;
  };
}

/**
 * Whether Claude Code's own idle compaction would have compacted a session
 * left idle after request `prev` (ended at `prev.at`): its cache was the
 * 1-hour one, its context at least the minimum, and neither limit window was
 * at 70% or more then (when the ledger says). "claude": it ran on 2.1.332 or
 * later, so Claude Code compacts it itself (when idle compaction is on for
 * the account and the machine stays awake: an upper bound); "older": an
 * earlier Claude Code, which would once updated. Undefined: it would not,
 * or the transcript does not say which Claude Code ran it.
 */
export function idleCompactionCase(prev: { at: number; total: number; ttl: number; version?: string }, limit?: (ts: number) => number | undefined, minTokens = idleCompactMinTokens()): "claude" | "older" | undefined {
  // A reply with no version recorded is not said to be either.
  if (prev.ttl < HOUR_MS || prev.total < minTokens || !prev.version) return undefined;
  const pct = limit?.(prev.at);
  if (pct !== undefined && pct >= IDLE_COMPACT_LIMIT_PCT) return undefined;
  return versionAtLeast(prev.version, IDLE_COMPACT_UNDER_LIMIT_SINCE) ? "claude" : "older";
}

/** Cold returns split by who would compact them (idleCompactionCase): their net /compact saving and count. */
export interface IdleSplit {
  claudeUsd: number;
  claude: number;
  olderUsd: number;
  older: number;
  /** The newest Claude Code these returns ran on, when it is IDLE_COMPACT_UNDER_LIMIT_SINCE or later (absent otherwise): the person already runs it, so no update is ahead. */
  newest?: string;
}

export const emptyIdleSplit = (): IdleSplit => ({ claudeUsd: 0, claude: 0, olderUsd: 0, older: 0 });

/** Add one cold return's net saving to the split; `version`, the Claude Code it ran on, keeps the newest at 2.1.332+. */
export function addToSplit(s: IdleSplit, idle: "claude" | "older" | undefined, netUsd: number, version?: string): void {
  if (idle === "claude") { s.claudeUsd += netUsd; s.claude++; }
  else if (idle === "older") { s.olderUsd += netUsd; s.older++; }
  const newest = newerSince(s.newest, version);
  if (newest) s.newest = newest;
}

/** The newer of two Claude Code versions, counting only IDLE_COMPACT_UNDER_LIMIT_SINCE or later (L1). */
export function newerSince(a: string | undefined, b: string | undefined): string | undefined {
  const ok = (v: string | undefined) => (v && versionAtLeast(v, IDLE_COMPACT_UNDER_LIMIT_SINCE) ? v : undefined);
  const x = ok(a), y = ok(b);
  return x && y ? (versionAtLeast(x, y) ? x : y) : x ?? y;
}

const usd0 = (n: number) => (Math.abs(n) >= 100 ? `$${Math.round(n).toLocaleString("en-US")}` : `$${n.toFixed(2)}`);

/**
 * The cold returns' /compact saving in two parts, in words: what Claude
 * Code's own idle compaction does (2.1.332+), and what is yours to do. So
 * the advice is not counted twice once Claude Code compacts those itself.
 */
export function idleSplitText(totalUsd: number, returns: number, s: IdleSplit, minTokens = idleCompactMinTokens()): string[] {
  const k = `${Math.round(minTokens / 1000)}k`;
  const when = `a 1-hour cache, ${k}+ tokens and limits under ${IDLE_COMPACT_LIMIT_PCT}% (where the limits ledger has a reading)`;
  const plural = (n: number) => `${n} return${n === 1 ? "" : "s"}`;
  const out: string[] = [];
  // A part worth under a cent (returns /compact barely paid on) is not worth a sentence.
  if (s.claude > 0 && s.claudeUsd >= 0.005) {
    out.push(`Claude Code's own idle compaction could have taken ${plural(s.claude)} of these (${usd0(Math.max(0, s.claudeUsd))}): Claude Code ${IDLE_COMPACT_UNDER_LIMIT_SINCE}+, with ${when}. It did not (context-doctor doctor says why when it never runs). Yours: ${usd0(Math.max(0, totalUsd - s.claudeUsd))} over ${plural(returns - s.claude)}.`);
  }
  if (s.older > 0 && s.olderUsd >= 0.005) {
    // Already on 2.1.332+ (L1): no update is ahead, and on usage credits idle compaction does not run at all.
    out.push(s.newest
      ? `${plural(s.older)} (${usd0(Math.max(0, s.olderUsd))}) ran on Claude Code before ${IDLE_COMPACT_UNDER_LIMIT_SINCE}, with ${when}: you run ${s.newest} now, whose own idle compaction takes such returns while you are away, except on usage credits or with a 5-minute cache, where it does not run.`
      : `${plural(s.older)} (${usd0(Math.max(0, s.olderUsd))}) ran on Claude Code before ${IDLE_COMPACT_UNDER_LIMIT_SINCE}, with ${when}: from ${IDLE_COMPACT_UNDER_LIMIT_SINCE} Claude Code's own idle compaction can take those while you are away (not if the computer sleeps through it), so after an update yours may be as little as ${usd0(Math.max(0, totalUsd - s.claudeUsd - s.olderUsd))}.`);
  }
  if (!s.claude && !s.older && returns > 0) out.push(`All of it is yours: Claude Code's own idle compaction skips these (under ${k} tokens, a 5-minute cache, on usage credits, or a limit at ${IDLE_COMPACT_LIMIT_PCT}%+).`);
  return out;
}

/**
 * What the request replays (`cache-ttl`, `compact-window`, the cold returns
 * of `savings`, `overhead`'s session starts) take from a Claude Code
 * transcript, as rows of the same shape, cut to what they read: assistant
 * rows (id, model, usage, time, uuid, thread), compaction boundaries, idle
 * compaction notices (either kind, as one), the Claude Code version of each
 * reply and notice, and the first user message with text (its length and
 * whether it reads as code: what the token estimate needs of it). A later row of a
 * reply already kept, in the same thread and with usage, is left out: every
 * reader meets it as a repeat of that reply and skips it.
 */
export const REQUEST_ROWS: Extractor<{ ids: Record<string, number>; user: boolean }> = {
  id: "requests.5",
  init: () => ({ ids: {}, user: false }),
  line(raw, row, out, st) {
    let e: any;
    try { e = row(); } catch { return; }
    if (!e || typeof e !== "object") return;
    if (e.type === "system") {
      // What compact-window reads of it to tell the window in effect: the trigger, the context it read, whether it was written ahead (precomputed), and the version.
      if (e.subtype === "compact_boundary") out.push(pick({ ...e, ...(e.compactMetadata && typeof e.compactMetadata === "object" ? { compactMetadata: pick(e.compactMetadata, ["trigger", "preTokens", "precomputed"]) } : {}) }, ["type", "subtype", "isSidechain", "uuid", "timestamp", "version", "compactMetadata"]));
      else if (isIdleCompactNotice(e)) out.push(pick({ ...e, content: IDLE_COMPACT_NOTICE }, ["type", "subtype", "content", "isSidechain", "uuid", "timestamp", "version"]));
      return;
    }
    if (e.type === "user") {
      if (st.user || e.isSidechain || e.isMeta) return;
      const text = textOf(e.message?.content);
      if (!text) return;
      st.user = true;
      // What the estimate reads of it, not the message itself: the cache keeps no message text.
      out.push({ type: "user", text: { len: text.length, code: isCodeLike(text) } });
      return;
    }
    if (e.type !== "assistant") return;
    const m = e.message;
    const thread = e.isSidechain ? 2 : 1;
    if (m && typeof m === "object" && typeof m.id === "string") {
      if ((st.ids[m.id] ?? 0) & thread) return;
      if (m.usage) st.ids[m.id] = (st.ids[m.id] ?? 0) | thread;
    }
    out.push(pick({ ...e, message: m && typeof m === "object" && !Array.isArray(m) ? pick({ ...m, usage: slimUsage(m.usage, { iterations: true }) }, ["id", "model", "usage"]) : m }, ["type", "isSidechain", "uuid", "timestamp", "message", "version"]));
  },
};

/** The context at which Claude Code's idle compaction acts, as it reads the environment. */
export function idleCompactMinTokens(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS);
  return env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS && Number.isFinite(n) ? Math.max(IDLE_COMPACT_FLOOR_TOKENS, n) : IDLE_COMPACT_MIN_TOKENS;
}

/**
 * The context at which Claude Code is certain to compact before sending:
 * its auto-compact window, which is the model's, or smaller when
 * CLAUDE_CODE_AUTO_COMPACT_WINDOW or the `autoCompactWindow` setting says
 * so. Not a share of it: on the author's history, cold returns at 95-99% of
 * a 1M window went on for 2 to 51 requests before Claude Code compacted, so
 * an offer there still paid; the one that compacted on the spot came at 96%.
 * The note to the model covers that case instead.
 *
 * With no window set, `sessionWindow` is the one Claude Code has put this
 * session on, when its transcript shows it (`ColdResume.claudeWindow`):
 * Claude Code 2.1.334's own lower window (ROADMAP K1, K6). Not the model's
 * list alone: 2.1.334 keeps a session that was already long when the lower
 * window came in at its full window (on the author's machine, Dec 2 04:56
 * UTC, a session at 860k on Opus 5.5 came back cold and was sent whole at
 * 869k, 40 minutes after another session had compacted at 368k), so taking
 * 400k for every 1M session would have silenced that offer.
 *
 * Undefined when auto-compaction is off or the window is unknown.
 */
export function autoCompactsAt(model: string | undefined, home = homedir(), env: NodeJS.ProcessEnv = process.env, sessionWindow?: number): number | undefined {
  if (env.DISABLE_AUTO_COMPACT || env.DISABLE_COMPACT) return undefined;
  let settings: any = {};
  try { settings = JSON.parse(readFileSync(join(claudeDir(home), "settings.json"), "utf8")) ?? {}; } catch { /* no settings */ }
  if (settings.autoCompactEnabled === false) return undefined;
  const window = contextWindowFor(model);
  const fromEnv = Number(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  const set = fromEnv > 0 ? fromEnv : typeof settings.autoCompactWindow === "number" && settings.autoCompactWindow > 0 ? settings.autoCompactWindow : undefined;
  if (set !== undefined) return Math.min(window ?? set, set);
  return sessionWindow !== undefined && sessionWindow > 0 ? Math.min(window ?? sessionWindow, sessionWindow) : window;
}

/** The Claude Code version whose own "auto" window is near 400k on most current 1M models (CHANGELOG, 2026-12-01). */
export const DEFAULT_WINDOW_SINCE = "2.1.334";
/** That window. */
export const CLAUDE_DEFAULT_WINDOW = 400_000;
/**
 * A mid-work auto compaction in this band, on a 1M model, is at a window near
 * 400k, not 1M (the author's: 368k on 2.1.334; every earlier one ~965k).
 */
export const NEAR_DEFAULT = [300_000, 450_000] as const;

/**
 * A transcript row that shows Claude Code compacting at its own lower window
 * (K1's test, per row): an automatic compaction on 2.1.334+, not written
 * ahead while the person was away (`precomputed`), that read a context near
 * 400k. Its window then, else undefined.
 */
export function lowerWindowCompaction(e: any): number | undefined {
  if (e?.type !== "system" || e.subtype !== "compact_boundary" || e.isSidechain) return undefined;
  const m = e.compactMetadata;
  if (!m || m.trigger !== "auto" || m.precomputed === true || typeof m.preTokens !== "number") return undefined;
  if (m.preTokens < NEAR_DEFAULT[0] || m.preTokens > NEAR_DEFAULT[1] || !versionAtLeast(e.version, DEFAULT_WINDOW_SINCE)) return undefined;
  return CLAUDE_DEFAULT_WINDOW;
}

/** Just past Claude Code's one-hour cache, as Claude Code's own idle clearing uses. */
export const COLD_IDLE_MS = 65 * 60_000;
/** Margin past a cache's lifetime before a return counts as cold. */
export const COLD_MARGIN_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const FIVE_MIN_MS = 5 * 60_000;

/**
 * How long the cache entry a reply left behind lives: one hour when the reply
 * wrote the 1-hour cache, five minutes when it wrote only the 5-minute one,
 * and otherwise whatever the last write before it used (a read refreshes an
 * entry at its own lifetime). Claude Code's main thread wrote the 1-hour cache
 * until 2.1.295, which often writes the 5-minute one (in the author's last 3
 * days, 1,307 main-thread replies wrote only 5-minute entries): a gate fixed
 * at 65 minutes missed every return between 10 and 65 minutes to those
 * sessions, cold as they were. Undefined when nothing says.
 */
export function writtenTtlMs(u: any): number | undefined {
  // Only an explicit split says: cacheWriteSplit books unsplit writes as
  // 5-minute for pricing, which would make every old transcript look short-lived.
  const split = u?.cache_creation;
  if (!split) return undefined;
  if ((split.ephemeral_1h_input_tokens ?? 0) > 0) return HOUR_MS;
  if ((split.ephemeral_5m_input_tokens ?? 0) > 0) return FIVE_MIN_MS;
  return undefined;
}
/** Below this, a rebuilt cache is cheap and compaction is not worth the interruption. */
export const COLD_MIN_TOKENS = 150_000;
/** What a compacted session restarts from: system prompt and tools plus the summary. */
export const AFTER_COMPACT_TOKENS = 45_000;
/** Output tokens a compaction summary costs, at the model's output price. */
const SUMMARY_OUTPUT_TOKENS = 8_000;

export interface ColdResume {
  idleMs: number;
  /** Context size at the last request, from the API's own usage. */
  tokens: number;
  model?: string;
  /** Timestamp of the last assistant reply: identifies this idle period. */
  lastReplyAt: number;
  /** This message's cost to rebuild the cache, at list price and the session's write TTL mix. */
  resumeUsd?: number;
  /** Each later message's cost to re-read the context, at list price. */
  perMessageUsd?: number;
  /** `resumeUsd` is Claude Code's own estimate (SessionStart), which honours a managed modelPricing. */
  claudeCodePriced?: boolean;
  /** How long the cache the last reply left behind lives, as the gate counted it. */
  ttlMs?: number;
  /**
   * The window Claude Code has put this session on, when the transcript's
   * tail shows it compacting there before the last reply (Claude Code
   * 2.1.334's lower window: lowerWindowCompaction); absent otherwise.
   */
  claudeWindow?: number;
}

/**
 * What Claude Code's SessionStart hook says on a resume (2.1.29x):
 * `seconds_since_last_response`, `context_tokens`,
 * `prompt_cache_likely_expired` (idle past the TTL the transcript wrote at)
 * and `estimated_cache_write_usd` (re-caching context_tokens at that TTL, at
 * the managed modelPricing when set, otherwise list price). The hook keeps
 * it with the session's state, and the first prompt after the resume uses
 * it: Claude Code's verdict and price over the transcript's inference.
 */
export interface ResumeVerdict {
  /** When the resumed transcript's last reply was written (now - seconds_since_last_response). */
  replyAt: number;
  /** When the session started (the verdict's moment). */
  at: number;
  expired: boolean;
  usd?: number;
}

export function resumeVerdict(input: any, now = Date.now()): ResumeVerdict | undefined {
  if (input?.hook_event_name !== "SessionStart" || (input.source !== "resume" && input.source !== "fork")) return undefined;
  const secs = input.seconds_since_last_response;
  if (typeof input.prompt_cache_likely_expired !== "boolean" || typeof secs !== "number" || !Number.isFinite(secs)) return undefined;
  const usd = input.estimated_cache_write_usd;
  return { replyAt: now - secs * 1000, at: now, expired: input.prompt_cache_likely_expired, usd: typeof usd === "number" && Number.isFinite(usd) ? usd : undefined };
}

/**
 * Apply Claude Code's resume verdict to what the transcript showed. It
 * describes this idle period when its reply time matches (seconds are
 * rounded); a "still warm" verdict holds only for the cache's shortest life
 * after it was given. Undefined: no offer.
 */
export function withResumeVerdict(c: ColdResume | undefined, v: ResumeVerdict | undefined, now = Date.now()): ColdResume | undefined {
  if (!c || !v || Math.abs(c.lastReplyAt - v.replyAt) > 5_000) return c;
  if (!v.expired) return now - v.at < FIVE_MIN_MS ? undefined : c;
  return v.usd !== undefined ? { ...c, resumeUsd: v.usd, claudeCodePriced: true } : c;
}

function tailLines(path: string, bytes = 256 * 1024): string[] {
  const size = statSync(path).size;
  const n = Math.min(size, bytes);
  const fd = openSync(path, "r");
  const buf = Buffer.alloc(n);
  try {
    readSync(fd, buf, 0, n, size - n);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8").split("\n").reverse();
}

/**
 * Is the prompt being submitted now a return to a large, cache-cold session?
 * Reads only the transcript's tail. Undefined when not (or when unreadable).
 */
export function detectColdResume(path: string, now = Date.now(), idleMs?: number, minTokens = COLD_MIN_TOKENS): ColdResume | undefined {
  try {
    const lines = tailLines(path);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      // Compacted since the last reply: the old usage no longer describes the
      // context, and there is nothing large left to warn about.
      if (e?.type === "system" && e.subtype === "compact_boundary") return undefined;
      if (e?.isCompactSummary || isIdleCompactNotice(e)) return undefined;
      if (e?.type !== "assistant" || e.isSidechain) continue;
      const u = e.message?.usage;
      if (!u) continue;
      const tokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (tokens <= 0) continue;
      const lastReplyAt = Date.parse(e.timestamp);
      if (!Number.isFinite(lastReplyAt)) return undefined;
      const idle = now - lastReplyAt;
      // The cache lives as long as the last write said (see writtenTtlMs);
      // with nothing recorded, the hour Claude Code used to write.
      let ttl = writtenTtlMs(u);
      for (let j = i + 1; ttl === undefined && j < lines.length; j++) {
        try {
          const earlier = JSON.parse(lines[j]);
          if (earlier?.type === "assistant" && !earlier.isSidechain) ttl = writtenTtlMs(earlier.message?.usage);
        } catch { /* partial line at the tail's start */ }
      }
      const gate = idleMs ?? (ttl ?? HOUR_MS) + COLD_MARGIN_MS;
      if (idle < gate || tokens < minTokens) return undefined;
      // The window Claude Code put this session on, if the tail already read shows it compacting there (no further read).
      let claudeWindow: number | undefined;
      for (let j = i + 1; claudeWindow === undefined && j < lines.length; j++) {
        if (!lines[j].includes('"compact_boundary"')) continue;
        try { claudeWindow = lowerWindowCompaction(JSON.parse(lines[j])); } catch { /* partial line at the tail's start */ }
      }
      const model = realModel(e.message?.model);
      // As the resuming request bills: fast mode and US-only as the last one recorded, its prompt's tier.
      const card = rateCard(model, u, now);
      const p = card && ratesAt(card, tokens);
      // The rebuild is written at the TTL this session writes at: Claude
      // Code's main thread has mostly written the 1-hour cache (2x input,
      // 97% of the author's main-thread writes), which a flat 1.25x
      // underpriced by 37%. Re-reads at the model's own read rate (Opus 5.5
      // reads at 5% of input, not 10%).
      return {
        idleMs: idle,
        tokens,
        model,
        lastReplyAt,
        resumeUsd: p ? (tokens * writePerM(p, sessionWriteMultiplier(path))) / 1e6 : undefined,
        perMessageUsd: p ? (tokens * p.cacheReadPerM) / 1e6 : undefined,
        ttlMs: ttl ?? HOUR_MS,
        ...(claudeWindow !== undefined ? { claudeWindow } : {}),
      };
    }
  } catch {
    /* unreadable transcript: no advice */
  }
  return undefined;
}

/**
 * What this session pays to write a token to the cache, relative to input:
 * the 5-minute/1-hour mix of the main-thread writes in the transcript's
 * tail (subagents write 5 minutes and are not this context). The tail, not
 * the whole file, because it is the TTL the harness writes at now: on the
 * author's machine Claude Code 2.1.295 (desktop app) moved main-thread
 * writes from 1 hour to 5 minutes, and 7 of the 12 largest recent sessions
 * switched mid-file. 1.25x when the tail records no split or no writes.
 * Reads only the tail, so the every-prompt hook can afford it.
 */
export function sessionWriteMultiplier(path: string): number {
  let writes5m = 0, writes1h = 0;
  try {
    const ids = new Set<string>();
    for (const line of tailLines(path)) {
      if (!line.includes('"cache_creation_input_tokens"')) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      if (e?.type !== "assistant" || e.isSidechain || !e.message?.usage) continue;
      // One reply is several rows carrying the same usage.
      const id = e.message.id;
      if (typeof id === "string") {
        if (ids.has(id)) continue;
        ids.add(id);
      }
      const w = cacheWriteSplit(e.message.usage);
      writes5m += w.fiveMinute;
      writes1h += w.oneHour;
    }
  } catch {
    /* unreadable transcript: the API's default TTL */
  }
  return writeMultiplier(writes5m, writes1h);
}

function duration(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 90) return `${m} minutes`;
  const h = ms / 3_600_000;
  return h < 48 ? `${h.toFixed(h < 10 ? 1 : 0)} hours` : `${Math.round(h / 24)} days`;
}

/**
 * The one line shown to the USER in the app (hook `systemMessage`). In the
 * first week the offer lived only inside the model's reply and was acted on
 * 1 time in 33; a notice of its own is harder to miss.
 */
export function renderColdResumeNotice(c: ColdResume): string {
  const cheaper = Math.max(0, Math.round((1 - AFTER_COMPACT_TOKENS / c.tokens) * 100));
  const money = c.resumeUsd !== undefined ? ` (~${formatUsd(c.resumeUsd)} ${c.claudeCodePriced ? "by Claude Code's estimate" : "at list price"})` : "";
  return `context-doctor: idle ${duration(c.idleMs)}, so this message re-sent the whole ~${formatTokens(c.tokens)}-token context${money}. If you keep working here, /compact now makes each later message ~${cheaper}% cheaper.`;
}

/** The note the hook hands the model: the numbers, and one sentence to say. */
export function renderColdResume(c: ColdResume): string {
  const cheaper = Math.max(0, Math.round((1 - AFTER_COMPACT_TOKENS / c.tokens) * 100));
  const money = c.resumeUsd !== undefined
    ? ` (~${formatUsd(c.resumeUsd)} ${c.claudeCodePriced ? "by Claude Code's estimate" : "at list price"}), and every later message re-reads it${c.perMessageUsd !== undefined ? ` (~${formatUsd(c.perMessageUsd)} each)` : ""}`
    : ", and every later message re-reads it";
  return [
    `This session was idle for ${duration(c.idleMs)}, longer than the prompt cache lasts, so this message re-sends the whole ~${formatTokens(c.tokens)}-token context at the full cache-write rate${money}.`,
    `If the user is going to keep working in this session, running /compact now restarts it from a short summary and makes each later message roughly ${cheaper}% cheaper; the cache is being rebuilt anyway, so now is when compaction costs least.`,
    "Begin your reply with one short sentence offering that (only the user can run /compact), then answer the request normally; if the conversation was compacted just before this message, say nothing about it. Do not raise it again this session unless it goes idle again.",
  ].join("\n");
}

export interface ColdResumeEvent {
  at: number;
  tokens: number;
  /** Messages until the session ended, was compacted, or went cold again. */
  messagesAfter: number;
  /** Net USD compaction after the first reply would have saved (negative: cost). */
  netUsd: number;
  /** Whether Claude Code's own idle compaction would have taken it (idleCompactionCase). */
  idle?: "claude" | "older";
  /** The Claude Code the session ran on before the pause. */
  version?: string;
}

/**
 * Replay a transcript's billed usage and price what compacting at each cold
 * resume would have saved. Each resume only counts the messages up to the
 * next one (no double counting), and the compaction request is a cost.
 *
 * Each request at its own model's prices: a session that moved from a $4 to
 * a $10 model was priced at the first throughout, and one that opened with
 * a "<synthetic>" row not at all. A re-write that never happened (a cold
 * read of what compaction would have removed, the fresh context after it)
 * at the session's own 5-minute/1-hour write mix, not 1.25x. `runRows` is
 * shared by every transcript of one report (see replyCounter): a forked
 * session's copy of its parent's history shapes the timeline, but a resume
 * in it was counted under the transcript that met it first.
 */
export function coldResumeEvents(path: string, idleMs?: number, minTokens = COLD_MIN_TOKENS, runRows?: Set<string>, limit?: (ts: number) => number | undefined): ColdResumeEvent[] {
  /** `ttl`: how long the cache this request left behind lives (see writtenTtlMs). */
  type Req = { at: number; total: number; card?: RateCard; copy: boolean; ttl: number; version?: string } | "compact";
  let ttl = HOUR_MS;
  const reqs: Req[] = [];
  let model: string | undefined, writes5m = 0, writes1h = 0;
  const sighting = replyCounter(runRows);
  rowsOf(path, REQUEST_ROWS).forEach((e) => {
    if (!e || e.isSidechain) return;
    if (e.type === "system" && e.subtype === "compact_boundary") { reqs.push("compact"); return; }
    if (e.type !== "assistant" || !e.message) return;
    const seen = sighting(e);
    if (seen === "repeat") return;
    const u = e.message.usage ?? {};
    const total = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    const at = Date.parse(e.timestamp);
    if (!(total > 0) || !Number.isFinite(at)) return;
    model = realModel(e.message.model) ?? model;
    const w = cacheWriteSplit(u);
    writes5m += w.fiveMinute;
    writes1h += w.oneHour;
    ttl = writtenTtlMs(u) ?? ttl;
    reqs.push({ at, total, card: rateCard(model, u, at), copy: seen === "copy", ttl, ...(typeof e.version === "string" ? { version: e.version } : {}) });
  });
  const mix = writeMultiplier(writes5m, writes1h);
  const real = reqs.filter((r) => r !== "compact");
  if (real.length < 2) return [];
  const events: ColdResumeEvent[] = [];
  for (let i = 1; i < reqs.length; i++) {
    const a = reqs[i - 1], b = reqs[i];
    if (a === "compact" || b === "compact") continue;
    // Cold once the gap outlives the cache the previous request left behind.
    const gate = (r: { ttl: number }) => idleMs ?? r.ttl + COLD_MARGIN_MS;
    if (b.at - a.at <= gate(a) || b.total < minTokens) continue;
    if (b.copy || !b.card) continue;
    const price = ratesAt(b.card, b.total);
    const removed = Math.max(0, b.total - AFTER_COMPACT_TOKENS);
    let saved = 0, n = 0, prev: { at: number; ttl: number } = b;
    for (const c of reqs.slice(i + 1)) {
      if (c === "compact") break;
      if (c.at - prev.at > gate(prev) && c.total >= minTokens) break;
      const card = c.card ?? b.card;
      const cold = c.at - prev.at > prev.ttl;
      const per = (p: ModelPricing) => (cold ? writePerM(p, mix) : p.cacheReadPerM);
      // A long-prompt tier: the smaller prompt may bill all of it at the lower rates.
      const after = Math.max(0, c.total - removed);
      const hi = ratesAt(card, c.total), lo = ratesAt(card, after);
      saved += hi === lo ? removed * per(hi) : c.total * per(hi) - after * per(lo);
      prev = c;
      n++;
    }
    // The compaction re-reads the context just rebuilt and writes a summary;
    // the next request writes the fresh context.
    const cost = b.total * price.cacheReadPerM + SUMMARY_OUTPUT_TOKENS * price.outputPerM + AFTER_COMPACT_TOKENS * writePerM(ratesAt(b.card, AFTER_COMPACT_TOKENS), mix);
    const idle = idleCompactionCase(a, limit);
    events.push({ at: b.at, tokens: b.total, messagesAfter: n, netUsd: (saved - cost) / 1e6, ...(idle ? { idle } : {}), ...(a.version ? { version: a.version } : {}) });
  }
  return events;
}

/** A /compact within this long of the offer counts as acting on it. */
const FOLLOW_MS = 60 * 60_000;

/**
 * How often the cold-resume offer was acted on: offers (ledger events) whose
 * session has a compaction within an hour after. `sessionPaths` maps the
 * ledger's 12-char session id to its transcript. Only lines that mention a
 * compact boundary are parsed, so even very large transcripts scan quickly.
 */
export function coldResumeFollowThrough(
  offers: { ts: number; sid?: string }[],
  sessionPaths: Map<string, string>
): { offers: number; compacted: number } {
  const compactsBySid = new Map<string, number[]>();
  let compacted = 0;
  for (const o of offers) {
    const path = o.sid ? sessionPaths.get(o.sid) : undefined;
    if (!path) continue;
    let times = compactsBySid.get(o.sid!);
    if (!times) {
      const found: number[] = [];
      try {
        forEachLine(path, (line) => {
          if (!line.includes("compact_boundary")) return;
          try {
            const e = JSON.parse(line);
            const at = Date.parse(e.timestamp);
            if (e.subtype === "compact_boundary" && Number.isFinite(at)) found.push(at);
          } catch { /* not a full JSON row */ }
        });
      } catch { /* unreadable transcript: no compactions known */ }
      compactsBySid.set(o.sid!, (times = found));
    }
    if (times.some((t) => t >= o.ts && t - o.ts <= FOLLOW_MS)) compacted++;
  }
  return { offers: offers.length, compacted };
}

/**
 * For `doctor`: in main transcripts written since `since`, the idle periods
 * Claude Code 2.1.332+ would have compacted (idleCompactionCase "claude",
 * idle past 90% of the hour, and no compaction before the next request), and
 * the idle compactions it recorded on 2.1.332+ (either notice). Periods with
 * none recorded mean idle compaction did not run: off for the account, or
 * turned off in settings.
 */
export function idleCompactionSeen(paths: string[], since: number, limit?: (ts: number) => number | undefined, minTokens = idleCompactMinTokens()): { missed: number; compacted: number } {
  let missed = 0, compacted = 0;
  for (const path of paths) {
    let rows: any[];
    try { rows = rowsOf(path, REQUEST_ROWS); } catch { continue; }
    let prev: { at: number; total: number; ttl: number; version?: string } | undefined;
    let ttl = HOUR_MS;
    const ids = new Set<string>();
    for (const e of rows) {
      if (!e || e.isSidechain) continue;
      if (e.type === "system") {
        if (isIdleCompactNotice(e) && versionAtLeast(e.version, IDLE_COMPACT_UNDER_LIMIT_SINCE) && Date.parse(e.timestamp) >= since) compacted++;
        if (e.subtype === "compact_boundary" || isIdleCompactNotice(e)) prev = undefined;
        continue;
      }
      if (e.type !== "assistant" || !e.message?.usage) continue;
      const id = e.message.id;
      if (typeof id === "string") { if (ids.has(id)) continue; ids.add(id); }
      const u = e.message.usage;
      const total = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      const at = Date.parse(e.timestamp);
      if (!(total > 0) || !Number.isFinite(at)) continue;
      if (prev && prev.at >= since && at - prev.at > IDLE_COMPACT_AT * prev.ttl + COLD_MARGIN_MS && idleCompactionCase(prev, limit, minTokens) === "claude") missed++;
      ttl = writtenTtlMs(u) ?? ttl;
      prev = { at, total, ttl, ...(typeof e.version === "string" ? { version: e.version } : {}) };
    }
  }
  return { missed, compacted };
}
