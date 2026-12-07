/**
 * Past the plan's limit: which Claude Code requests were paid from usage
 * credits ("extra usage"), and about how much.
 *
 * With extra usage on, Claude Code keeps working when a weekly or 5-hour
 * limit runs out and the requests are paid from credits: real money that
 * the limits' % no longer shows. Three sources say when:
 *
 *  - The proxy records the API's `anthropic-ratelimit-unified-overage-*`
 *    headers into the limits ledger (limits.ts recordOverage). A request
 *    made while the newest of those readings (at most 16 minutes old) said
 *    `in-use: true` was paid from credits; `false` says it was not.
 *  - The plugin's mod and the status line hand over only the windows' %,
 *    nothing about credits. A request that still went through (it has
 *    usage in its transcript) after a window read 100% and before that
 *    window reset is past the limit, and with extra usage on most likely
 *    paid from credits: counted as inferred, and said to be. With extra
 *    usage off (`~/.claude.json`, claudedir.ts readExtraUsage) nothing is
 *    inferred.
 *  - Claude Code's own cache (cacheStretchesOf, below): from 2.1.331 on a
 *    subscription it writes the main conversation's cache for 1 hour, and
 *    for 5 minutes only while it is on usage credits (or a setting says
 *    so). One model's main-thread writes going from 1 hour to 5 minutes
 *    while another model's stay at 1 hour is that model's own limit (the
 *    Fable limit) running out: counted as inferred, said to be.
 *
 * Dollars are each request at API list prices, as `spend` prices it.
 * Whether usage credits are billed at exactly those prices is not verified
 * here, so every figure is said to be an estimate. Read only by commands
 * the user runs (`limits`, `spend`, `doctor`, `budget`), and by the
 * budget's hook at a threshold it already speaks at: nothing is drawn or sent.
 */

import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { claudeJsonPath, readExtraUsage, type ExtraUsage } from "./claudedir.js";
import { claudeFileUsage, claudeUsage, claudeUsageFiles, claudeWeeklyStatus, cleanReadings, CLAUDE_WINDOWS, HOST_ROWS, limitsLogPath, modelLabel, paceName, readClaudeReadings, readOverageReadings, USAGE_ROWS, windowStatus, type LimitReading, type OverageReading, type UsagePoint, type WindowStatus } from "./limits.js";
import { prescan, rowsOf } from "./scan.js";
import { effectiveEnv, effectiveTtl, settingsSources } from "./effective.js";
// The forecasts' own small ledger (L3), beside the limits log.
import { appendFileSync, existsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A credits reading stands for this long: the proxy writes it again every 15 minutes while it holds. */
const HEADER_STALE_MS = 16 * MIN;
/** A reading written this long after a request's row still speaks for it (the row and the reading are written around the same reply). */
const HEADER_LAG_MS = MIN;
/** Two readings' resets this close name the same window period. */
const SAME_RESET_MS = 10 * MIN;
/** Credited requests with no window to tie them to start a new episode after this long apart. */
const EPISODE_GAP_MS = 5 * HOUR;

/** A window that read 100%: from that reading until it reset. */
export interface SpentSpan {
  window: "five_hour" | "seven_day";
  /** The first reading at 100% or more. */
  from: number;
  /** Its reset, else the next reading of a new period, else its last reading at 100% plus the keepalive. */
  to: number;
  resetsAt?: number;
}

/**
 * The stretches in which a Claude window stood at 100% or more: from its
 * first such reading to the window's reset. Within a period the % never
 * falls, so once a window reads 100% it is spent until it resets.
 */
export function spentSpans(readings: LimitReading[]): SpentSpan[] {
  const out: SpentSpan[] = [];
  for (const w of CLAUDE_WINDOWS) {
    const rs = cleanReadings(readings.filter((r) => r.app === "claude" && r.window === w));
    let open: (SpentSpan & { last: number }) | undefined;
    const close = (next?: number) => {
      if (!open) return;
      const end = Math.min(open.resetsAt ?? Infinity, next ?? Infinity);
      out.push({ window: w, from: open.from, to: Number.isFinite(end) ? end : open.last + HEADER_STALE_MS, ...(open.resetsAt !== undefined ? { resetsAt: open.resetsAt } : {}) });
      open = undefined;
    };
    for (const r of rs) {
      if (open) {
        const same = open.resetsAt !== undefined && r.resetsAt !== undefined ? Math.abs(open.resetsAt - r.resetsAt) <= SAME_RESET_MS : r.pct >= 100;
        if (same && !(open.resetsAt !== undefined && r.ts >= open.resetsAt)) {
          open.last = r.ts;
          continue;
        }
        close(r.ts);
      }
      if (r.pct >= 100) open = { window: w, from: r.ts, to: 0, last: r.ts, ...(r.resetsAt !== undefined ? { resetsAt: r.resetsAt } : {}) };
    }
    close();
  }
  return out.sort((a, b) => a.from - b.from);
}

/**
 * `~/.claude.json`'s extra usage is the account now, not then: an
 * organization can turn it off after a week on credits (the author's, Dec 8
 * 2026: `org_level_disabled` after Dec 1-5 on credits, and every report
 * dropped that week). With it off Claude Code stops at a used-up limit, so
 * requests that still went through this long after a window's first 100%
 * reading probably went on credits then. Inside it a request may only have
 * been in flight.
 */
export const PAID_PROOF_MS = 10 * MIN;
/** And at least this many of them, on models the plan's meter stops (not a handful: the last ones before the block, retries). */
export const PAID_PROOF_MIN = 20;

/**
 * Models with a weekly allowance of their own (Claude Code's
 * `seven_day_overage_included`, the "Fable limit": FABLE_WINDOW in
 * limits.ts). Past the plan's 100% they may run on that allowance, not on
 * credits: on the author's Dec 6, 1,675 Fable 5.2 requests went through two
 * 5-hour windows at 100%, beside 75 Opus 5.5 ones. With extra usage reading
 * off now they prove nothing and are not counted.
 */
export const OWN_LIMIT_MODEL = /^claude-fable-/i;
export const ownLimitModel = (model: string | undefined): boolean => !!model && OWN_LIMIT_MODEL.test(model);

/**
 * The spent windows that count as on credits: every one, unless extra usage
 * reads off now; then only those in which at least PAID_PROOF_MIN requests on
 * models the meter stops (not ownLimitModel) kept going through past
 * PAID_PROOF_MS.
 */
export function paidSpans(spans: SpentSpan[], extra: ExtraUsage | undefined, points: Array<{ ts: number; model?: string }> = []): SpentSpan[] {
  if (extra?.enabled !== false) return spans;
  return spans.filter((s) => {
    let n = 0;
    for (const p of points) if (p.ts > s.from + PAID_PROOF_MS && p.ts <= s.to && !ownLimitModel(p.model) && ++n >= PAID_PROOF_MIN) return true;
    return false;
  });
}

/** How a request was found to be on credits: the API's replies said so, or a window read 100% and it still went through. */
export type CreditsHow = "headers" | "inferred";

/** One run of requests past the limit: one window's period, or one stretch the API's replies alone mark. */
export interface CreditsEpisode {
  /** The window that ran out, when a reading says which. */
  window?: "five_hour" | "seven_day";
  /** When it ran out: the first reading at 100%, else the first reply that said credits were in use. */
  ranOutAt: number;
  /** When that window resets (absent when only the API's replies mark the episode). */
  resetsAt?: number;
  /** Still past the limit at the report's time. */
  current: boolean;
  /** The first and last request on credits. */
  first: number;
  last: number;
  requests: number;
  /** At API list prices: an estimate of what the credits paid. */
  usd: number;
  /** Of `requests`: marked by the API's replies, and inferred from a window at 100%. */
  fromHeaders: number;
  inferred: number;
  /** Inferred while extra usage reads off now (paidSpans): models with a limit of their own left out, said as probable. */
  offNow?: true;
}

export interface CreditsSummary {
  episodes: CreditsEpisode[];
  requests: number;
  usd: number;
  fromHeaders: number;
  inferred: number;
  /** Extra usage reads off now, yet requests kept going through past a 100% reading (paidSpans): probably on then. */
  offNow?: true;
}

export interface CreditsInputs {
  readings: LimitReading[];
  overage: OverageReading[];
  /** `~/.claude.json`'s word; `enabled: false` infers only where requests kept going through past the 100% reading (paidSpans). */
  extraUsage?: ExtraUsage;
  now: number;
}

/** The newest credits reading with an in-use word at or just after `ts`, if it still speaks for `ts`. */
function headerAt(overage: OverageReading[], ts: number): OverageReading | undefined {
  let lo = 0, hi = overage.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (overage[mid].ts <= ts + HEADER_LAG_MS) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  for (let i = at; i >= 0; i--) {
    const o = overage[i];
    if (ts - o.ts > HEADER_STALE_MS) return undefined;
    if (o.inUse !== undefined) return o;
  }
  return undefined;
}

/**
 * Sort requests (anything with a time and dollars: limits' usage points,
 * spend's items) into runs past the limit. A request counts when the
 * credits reading that speaks for it says in use, or, with no such
 * reading, when it falls in a spent window that counts as paid (paidSpans:
 * any, unless extra usage reads off now).
 */
export function creditsOf(points: Array<{ ts: number; usd: number; model?: string }>, inp: CreditsInputs): CreditsSummary {
  const overage = [...inp.overage].sort((a, b) => a.ts - b.ts);
  const spans = spentSpans(inp.readings);
  const offNow = inp.extraUsage?.enabled === false;
  const paid = paidSpans(spans, inp.extraUsage, points.filter((p) => p.ts <= inp.now));
  const spanIn = (list: SpentSpan[], ts: number): SpentSpan | undefined => {
    let best: SpentSpan | undefined;
    for (const s of list) if (ts > s.from && ts <= s.to && (!best || s.to > best.to)) best = s;
    return best;
  };
  const spanAt = (ts: number) => spanIn(spans, ts);
  const episodes: CreditsEpisode[] = [];
  let key: string | undefined;
  for (const p of [...points].sort((a, b) => a.ts - b.ts)) {
    if (p.ts > inp.now) continue;
    const h = headerAt(overage, p.ts);
    let how: CreditsHow | undefined;
    let span: SpentSpan | undefined;
    if (h) {
      if (!h.inUse) continue;
      how = "headers";
      span = spanAt(p.ts);
    } else if (!(offNow && ownLimitModel(p.model))) {
      span = spanIn(paid, p.ts);
      if (span) how = "inferred";
    }
    if (!how) continue;
    const k = span ? `${span.window}:${span.from}` : "headers";
    let e = episodes[episodes.length - 1];
    if (!e || k !== key || (!span && p.ts - e.last > EPISODE_GAP_MS)) {
      // An episode the API's replies alone mark ran out at the first reply that said so in this run.
      const firstInUse = !span && h ? overage.filter((o) => o.inUse && o.ts <= p.ts + HEADER_LAG_MS && p.ts - o.ts <= EPISODE_GAP_MS).reduce((m, o) => Math.min(m, o.ts), h.ts) : p.ts;
      e = {
        ...(span ? { window: span.window } : {}),
        ranOutAt: span ? span.from : firstInUse,
        ...(span?.resetsAt !== undefined ? { resetsAt: span.resetsAt } : {}),
        current: false, first: p.ts, last: p.ts, requests: 0, usd: 0, fromHeaders: 0, inferred: 0,
        ...(offNow && span ? { offNow: true as const } : {}),
      };
      episodes.push(e);
      key = k;
    }
    e.last = p.ts;
    e.requests++;
    e.usd += p.usd;
    if (how === "headers") e.fromHeaders++;
    else e.inferred++;
  }
  // Still past it: the window has not reset, or the newest credits reading says in use and still stands.
  const newest = [...overage].reverse().find((o) => o.inUse !== undefined);
  for (const e of episodes) {
    const span = e.window ? spans.find((s) => s.window === e.window && s.from === e.ranOutAt) : undefined;
    e.current = span ? inp.now < span.to && (span.resetsAt !== undefined || inp.now - e.last <= HEADER_STALE_MS) : Boolean(newest?.inUse && inp.now - newest.ts <= HEADER_STALE_MS && newest.ts >= e.first - HEADER_LAG_MS);
  }
  const inferred = episodes.reduce((n, e) => n + e.inferred, 0);
  return {
    episodes,
    requests: episodes.reduce((n, e) => n + e.requests, 0),
    usd: episodes.reduce((n, e) => n + e.usd, 0),
    fromHeaders: episodes.reduce((n, e) => n + e.fromHeaders, 0),
    inferred,
    ...(offNow && inferred > 0 ? { offNow: true as const } : {}),
  };
}

export interface CreditsOptions {
  now?: number;
  logPath?: string;
  /** Claude Code transcripts to read (tests); default every one in the period. */
  claudePaths?: string[];
  /** `~/.claude.json`'s word (tests); default read from the home below. */
  extraUsage?: ExtraUsage | null;
  home?: string;
}

/** The ledger's readings for a period starting at `since`, a week earlier too (a weekly window spent before it still counts in it). */
export function creditsInputs(since: number, opts: CreditsOptions = {}): CreditsInputs {
  const now = opts.now ?? Date.now();
  const path = opts.logPath ?? limitsLogPath();
  const from = since - 7 * DAY;
  const readings = readClaudeReadings(from, path);
  const overage = readOverageReadings(from, path);
  const extraUsage = opts.extraUsage === null ? undefined : opts.extraUsage ?? (spentSpans(readings).length ? readExtraUsage(opts.home) : undefined);
  return { readings, overage, ...(extraUsage ? { extraUsage } : {}), now };
}

/**
 * Nothing in the ledger could put a request past the limit: no spent window,
 * no reply that said credits were in use. Extra usage reading off now does
 * not settle it: whether requests went through past the 100% reading does
 * (paidSpans).
 */
export function nothingPast(inp: CreditsInputs): boolean {
  return !inp.overage.some((o) => o.inUse) && !spentSpans(inp.readings).length;
}

/**
 * The last `days` days of Claude Code past the plan's limit, for `limits`:
 * the ledger, and the transcripts only when the ledger says something was.
 * Undefined when nothing was.
 */
export function creditsReport(days = 30, opts: CreditsOptions = {}): (CreditsSummary & { extraUsage?: ExtraUsage }) | undefined {
  const now = opts.now ?? Date.now();
  return creditsSince(now - days * DAY, { ...opts, now });
}

/** The same from `since` to now (`budget`'s day or week). Undefined when nothing was past the limit. */
export function creditsSince(since: number, opts: CreditsOptions = {}): (CreditsSummary & { extraUsage?: ExtraUsage }) | undefined {
  const now = opts.now ?? Date.now();
  const inp = creditsInputs(since, { ...opts, now });
  if (nothingPast(inp)) return undefined;
  const starts = [...spentSpans(inp.readings).map((s) => s.from), ...inp.overage.filter((o) => o.inUse).map((o) => o.ts - HEADER_STALE_MS)];
  const usage = claudeUsage(Math.max(since, Math.min(...starts)), now, opts.claudePaths).filter((p) => p.ts >= since);
  const s = creditsOf(usage, inp);
  return s.requests ? { ...s, ...(inp.extraUsage ? { extraUsage: inp.extraUsage } : {}) } : undefined;
}

// ---------------------------------------------------------------------------
// Inferred from Claude Code's cache: one model cut to 5 minutes (J1)
// ---------------------------------------------------------------------------

/**
 * The first Claude Code whose cache lifetime is known to say "usage
 * credits". 2.1.331 and 2.1.332 (read from their binaries) choose, for a
 * subscriber's main conversation: a setting first (FORCE_PROMPT_CACHING_5M,
 * CLAUDE_CODE_PROMPT_CACHE_TTL, `promptCacheTtl`, ENABLE_PROMPT_CACHING_1H;
 * CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL=5m cuts 1 hour to 5 minutes), then
 * 5 minutes while on usage credits (`isUsingOverage`, or an extra-usage
 * status under a server flag), else 1 hour. 2.1.311 also cut some models to
 * 5 minutes by a server flag (`live_5m_cache`), and 2.1.293 to 2.1.321
 * wrote 5-minute stretches no ledger can explain, so earlier versions are
 * not read.
 */
export const CACHE_CREDITS_FROM = "2.1.331";
/** Inside a stretch, up to this many 1-hour writes in a row and then a 5-minute one do not end it (a session that had not yet met the switch). */
const STRAY_1H = 2;
/** An hour with no 5-minute write of the model ends a stretch. */
const STRETCH_GAP_MS = HOUR;
/** Fewer 5-minute writes than this are not a stretch. */
const MIN_FIVE = 5;
/** Another model is steady with at least this many 1-hour writes in the stretch, and this share of its writes at 1 hour. */
const MIN_STEADY = 2;
const STEADY_SHARE = 0.9;
/** Rows this long before the period are read for the 1-hour writes a stretch starts from. */
const CACHE_CONTEXT_MS = 12 * HOUR;

/** One main-thread request, as the cache inference reads it. */
export interface CacheRow {
  ts: number;
  model?: string;
  /** Its cache write: any 1-hour tokens, 5-minute tokens only, or none. */
  ttl?: "1h" | "5m";
  /** Its transcript: one session. */
  session: string;
  /** The Claude Code that sent it. */
  version?: string;
  /** At list price, as `spend` prices it. */
  usd: number;
}

/** A stretch in which one model's cache went to 5 minutes while another model's stayed at 1 hour. */
export interface CacheStretch {
  model: string;
  /** Its first and last 5-minute write. */
  from: number;
  to: number;
  /** The model's main-thread requests from `from` to `to` in the period, and their dollars at list prices: an estimate of what usage credits paid. */
  requests: number;
  usd: number;
  /** Of `requests`: those that wrote the cache at 5 minutes. */
  fiveMinute: number;
  /** The model that kept writing 1 hour meanwhile. */
  steady: string;
}

const versionParts = (v: string): number[] => v.split(/[-+]/)[0].split(".").map((x) => Number(x) || 0);

/** `v` is `min` or later (a missing version is not). */
export function versionAtLeast(v: string | undefined, min: string): boolean {
  if (!v) return false;
  const a = versionParts(v), b = versionParts(min);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

/**
 * The stretches past a limit that Claude Code's own cache shows. Pure: `rows`
 * are main-thread requests only (no subagent, no sidechain), from folders
 * where no setting fixes the cache's lifetime, on a subscription. The rule:
 *
 *  - only rows from Claude Code CACHE_CREDITS_FROM or later count;
 *  - a stretch is one model's run of 5-minute writes, across sessions; a
 *    1-hour write of that model ends it unless at most STRAY_1H of them are
 *    followed by a 5-minute one, and so does an hour with none;
 *  - it needs MIN_FIVE 5-minute writes, a session in it whose previous write
 *    on that model was 1 hour (the switch, seen inside one session: never a
 *    session that wrote 5 minutes from its start, as an API key does), and
 *    another model that kept writing 1 hour meanwhile (MIN_STEADY writes,
 *    STEADY_SHARE of them): a cut every model shared (a server-side default,
 *    the weekly limit the % readings already cover) is not counted;
 *  - its requests are all that model's main-thread requests from its first
 *    to its last 5-minute write within [since, until], less those `counted`
 *    (the ledger's readings already speak for them).
 */
export function cacheStretchesOf(rows: CacheRow[], opts: { since?: number; until?: number; counted?: (ts: number) => boolean } = {}): CacheStretch[] {
  const since = opts.since ?? -Infinity, until = opts.until ?? Infinity;
  const rs = rows.filter((r) => r.model && versionAtLeast(r.version, CACHE_CREDITS_FROM)).sort((a, b) => a.ts - b.ts);
  const models = [...new Set(rs.map((r) => r.model!))];
  const out: CacheStretch[] = [];
  for (const model of models) {
    const own = rs.filter((r) => r.model === model);
    const writes = own.filter((r) => r.ttl);
    let i = 0;
    while (i < writes.length) {
      if (writes[i].ttl !== "5m") { i++; continue; }
      let last = i, k = i + 1;
      while (k < writes.length && writes[k].ts - writes[last].ts <= STRETCH_GAP_MS) {
        if (writes[k].ttl === "5m") { last = k; k++; continue; }
        let n = k;
        while (n < writes.length && writes[n].ttl === "1h" && n - k < STRAY_1H) n++;
        if (n < writes.length && writes[n].ttl === "5m" && writes[n].ts - writes[last].ts <= STRETCH_GAP_MS) { k = n; continue; }
        break;
      }
      const fives = writes.slice(i, last + 1).filter((r) => r.ttl === "5m");
      i = last + 1;
      if (fives.length < MIN_FIVE) continue;
      const from = fives[0].ts, to = fives[fives.length - 1].ts;
      if (to < since || from > until) continue;
      // Some session's write on this model just before its first 5-minute one was 1 hour.
      const switched = [...new Set(fives.map((r) => r.session))].some((s) => {
        let j = writes.indexOf(fives.find((r) => r.session === s)!) - 1;
        while (j >= 0 && writes[j].session !== s) j--;
        return j >= 0 && writes[j].ttl === "1h";
      });
      if (!switched) continue;
      const steady = models.filter((m) => m !== model).map((m) => {
        const w = rs.filter((r) => r.model === m && r.ttl && r.ts >= from && r.ts <= to);
        return { m, oneHour: w.filter((r) => r.ttl === "1h").length, n: w.length };
      }).filter((x) => x.oneHour >= MIN_STEADY && x.oneHour >= STEADY_SHARE * x.n).sort((a, b) => b.oneHour - a.oneHour)[0];
      if (!steady) continue;
      const inside = own.filter((r) => r.ts >= from && r.ts <= to && r.ts >= since && r.ts <= until && !opts.counted?.(r.ts));
      if (!inside.length) continue;
      out.push({ model, from, to, requests: inside.length, usd: inside.reduce((n, r) => n + r.usd, 0), fiveMinute: inside.filter((r) => r.ttl === "5m").length, steady: steady.m });
    }
  }
  return out.sort((a, b) => a.from - b.from);
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** One main transcript's requests, main thread only, each with its cache write and Claude Code's version, priced as `spend` prices them. */
function mainCacheRows(file: string, since: number, until: number, runRows: Set<string>): CacheRow[] {
  const points = claudeFileUsage(file, since, until, runRows);
  const ttl = new Map<string, "1h" | "5m">();
  for (const e of rowsOf(file, USAGE_ROWS) as Array<Record<string, any>>) {
    const m = e?.message;
    if (e?.type !== "assistant" || typeof m?.id !== "string" || ttl.has(m.id) || !m.usage?.cache_creation) continue;
    const cc = m.usage.cache_creation;
    if (num(cc.ephemeral_1h_input_tokens) > 0) ttl.set(m.id, "1h");
    else if (num(cc.ephemeral_5m_input_tokens) > 0) ttl.set(m.id, "5m");
  }
  let hosts: Array<{ ts: number; v?: string }> = [];
  try { hosts = rowsOf(file, HOST_ROWS); } catch { /* no version: the rows are not read */ }
  const out: CacheRow[] = [];
  let h = 0;
  for (const p of points.sort((a, b) => a.ts - b.ts)) {
    if (p.sidechain) continue;
    while (h + 1 < hosts.length && hosts[h + 1].ts <= p.ts) h++;
    const w = p.id ? ttl.get(p.id) : undefined;
    out.push({ ts: p.ts, ...(p.model ? { model: p.model } : {}), ...(w ? { ttl: w } : {}), session: file, ...(hosts[h]?.v ? { version: hosts[h].v } : {}), usd: p.usd });
  }
  return out;
}

/** Signed in to a Claude subscription: `oauthAccount` in `~/.claude.json`. */
export function signedInToClaude(home?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const j = JSON.parse(readFileSync(claudeJsonPath(home, env), "utf8"));
    return Boolean(j?.oauthAccount && typeof j.oauthAccount === "object");
  } catch {
    return false;
  }
}

/** The folder a transcript ran in: the first `cwd` in its head. */
function transcriptCwd(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(buf.toString("utf8", 0, n));
    return m ? JSON.parse(m[1]) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const truthy = (v: string): boolean => v !== "0" && v.toLowerCase() !== "false";

/**
 * Why Claude Code's cache lifetime in `cwd` says nothing about usage
 * credits, as the settings and environment stand now: a setting or variable
 * fixes it, or requests there bill an API key or a cloud provider (no
 * subscription). Undefined when nothing does. Never names a key's value.
 */
export function cacheTtlFixed(cwd: string | undefined, home?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const sources = settingsSources({ ...(home ? { home } : {}), cwd: cwd ?? home ?? process.cwd(), env });
  const ttl = effectiveTtl("main", sources, env);
  if (ttl.value !== undefined) return ttl.where;
  const clamp = effectiveEnv("CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL", sources, env);
  if (clamp?.value === "5m") return clamp.where;
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) if (effectiveEnv(name, sources, env)) return `${name} is set`;
  for (const name of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
    const e = effectiveEnv(name, sources, env);
    if (e && truthy(e.value)) return `${name} is set`;
  }
  const helper = sources.find((s) => s.settings.apiKeyHelper);
  return helper ? `apiKeyHelper in ${helper.path}` : undefined;
}

export interface CacheCreditsOptions {
  now?: number;
  /** Main Claude Code transcripts to read (tests); default every one in the period. */
  claudePaths?: string[];
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** `~/.claude.json`'s word on extra usage (tests); null: not read. Off: nothing is inferred. */
  extraUsage?: ExtraUsage | null;
  /** Signed in to a subscription (tests); default `oauthAccount` in `~/.claude.json`. */
  subscribed?: boolean;
  /** The ledger's readings (creditsInputs): a request they speak for is theirs, not counted again. */
  inputs?: CreditsInputs;
}

/** A request the ledger already speaks for: a credits reading stands for it, or it falls in a window at 100% (with extra usage not off). */
function ledgerSpeaksFor(inp: CreditsInputs): (ts: number) => boolean {
  const overage = [...inp.overage].sort((a, b) => a.ts - b.ts);
  const spans = inp.extraUsage?.enabled === false ? [] : spentSpans(inp.readings);
  return (ts) => headerAt(overage, ts) !== undefined || spans.some((s) => ts > s.from && ts <= s.to);
}

/**
 * The cache's stretches past a limit from `since` to now, on this machine:
 * nothing unless signed in to a subscription with extra usage not off. The
 * main transcripts of the period (and CACHE_CONTEXT_MS before, for the
 * 1-hour writes a stretch starts from); a transcript whose folder fixes the
 * cache's lifetime or bills an API key (cacheTtlFixed) is left out. Never
 * throws: a report's own figures must not be lost to it.
 */
export function cacheCredits(since: number, opts: CacheCreditsOptions = {}): CacheStretch[] {
  try {
    const now = opts.now ?? Date.now();
    const env = opts.env ?? process.env;
    const extra = opts.extraUsage === null ? undefined : opts.extraUsage ?? readExtraUsage(opts.home, env);
    if (extra?.enabled === false) return [];
    if (!(opts.subscribed ?? signedInToClaude(opts.home, env))) return [];
    const from = since - CACHE_CONTEXT_MS;
    const files = claudeUsageFiles(from, opts.claudePaths).filter((f) => !f.subagent).map((f) => f.file);
    prescan([{ paths: files, extractors: [USAGE_ROWS, HOST_ROWS] }]);
    const runRows = new Set<string>();
    const byFile = new Map<string, CacheRow[]>();
    for (const f of files) {
      try {
        byFile.set(f, mainCacheRows(f, from, now, runRows));
      } catch {
        /* an unreadable transcript is skipped */
      }
    }
    const counted = opts.inputs ? ledgerSpeaksFor(opts.inputs) : undefined;
    const find = () => cacheStretchesOf([...byFile.values()].flat(), { since, until: now, ...(counted ? { counted } : {}) });
    let found = find();
    if (!found.length) return found;
    // Only the transcripts near a stretch are checked against their folder's settings; any left out, the stretches are found again.
    const fixed = new Map<string, boolean>();
    let dropped = false;
    for (const [f, rows] of byFile) {
      if (!rows.some((r) => found.some((s) => r.ts >= s.from - CACHE_CONTEXT_MS && r.ts <= s.to))) continue;
      const cwd = transcriptCwd(f) ?? "";
      if (!fixed.has(cwd)) fixed.set(cwd, cacheTtlFixed(cwd || undefined, opts.home, env) !== undefined);
      if (fixed.get(cwd)) { byFile.delete(f); dropped = true; }
    }
    if (dropped) found = find();
    return found;
  } catch {
    return [];
  }
}

/** "Nov 27 09:59-13:22", or "Nov 27 23:10-Nov 28 01:20": local time. */
function spanText(from: number, to: number): string {
  const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const t = (ms: number) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  return day(from) === day(to) ? `${day(from)} ${t(from)}-${t(to)}` : `${day(from)} ${t(from)}-${day(to)} ${t(to)}`;
}

/**
 * One stretch in plain words: "Nov 27 09:59-13:22: Fable 5.2 ran past its
 * limit (Claude Code cut its cache to 5 minutes, which it does only on usage
 * credits): 365 requests, about $93 at API list prices (an estimate)."
 */
export function cacheStretchLine(s: CacheStretch): string {
  const n = `${s.requests.toLocaleString("en-US")} ${s.requests === 1 ? "request" : "requests"}`;
  return `${spanText(s.from, s.to)}: ${modelLabel(s.model)} ran past its limit (Claude Code cut its cache to 5 minutes, which it does only on usage credits): ${n}, about ${dollars(s.usd)} ${AT_LIST_PRICES}.`;
}

// ---------------------------------------------------------------------------
// The hours on usage credits, for the cache reports (L1)
// ---------------------------------------------------------------------------

/**
 * When this machine's Claude Code was on usage credits, as the limits ledger
 * says: a credits reading that says in use (or not) speaks for its moment;
 * else a window at 100% with extra usage not off (creditsOf's rule). The
 * 2.1.334 binary (`m1e`) picks the main conversation's cache lifetime as:
 * FORCE_PROMPT_CACHING_5M, then CLAUDE_CODE_PROMPT_CACHE_TTL, then the
 * `promptCacheTtl` setting, then ENABLE_PROMPT_CACHING_1H; with none of them
 * set, 5 minutes while on usage credits (`isUsingOverage`, or an extra-usage
 * status under a server flag) and 1 hour otherwise on a subscription. So in
 * these hours the cache is 5 minutes unless a setting says otherwise, and
 * `promptCacheTtl: "1h"` keeps it an hour there too.
 */
export interface CreditHours {
  /** The stretches on credits, merged, oldest first, within [since, now]. */
  spans: Array<{ from: number; to: number }>;
  /** Hours on credits in all. */
  hours: number;
  /** Whether a request at `ts` was on credits. */
  at: (ts: number) => boolean;
}

/**
 * Pure: CreditHours from the ledger's inputs, for [since, inp.now]. Undefined
 * when no moment in it was on credits. `points`: this machine's requests, which
 * say whether a spent window was paid when extra usage reads off now (paidSpans).
 */
export function creditHoursOf(inp: CreditsInputs, since: number, points?: Array<{ ts: number; model?: string }>): CreditHours | undefined {
  const overage = [...inp.overage].sort((a, b) => a.ts - b.ts);
  const spent = paidSpans(spentSpans(inp.readings), inp.extraUsage, points);
  const at = (ts: number): boolean => {
    const h = headerAt(overage, ts);
    if (h) return h.inUse === true;
    return spent.some((s) => ts > s.from && ts <= s.to);
  };
  // The stretches: the spent windows, and each in-use reading for as long as it stands.
  const raw = [
    ...spent.map((s) => ({ from: s.from, to: s.to })),
    ...overage.filter((o) => o.inUse).map((o) => ({ from: o.ts - HEADER_LAG_MS, to: o.ts + HEADER_STALE_MS })),
  ].map((s) => ({ from: Math.max(s.from, since), to: Math.min(s.to, inp.now) })).filter((s) => s.to > s.from).sort((a, b) => a.from - b.from);
  const spans: CreditHours["spans"] = [];
  for (const s of raw) {
    const last = spans[spans.length - 1];
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else spans.push({ ...s });
  }
  if (!spans.length) return undefined;
  return { spans, hours: spans.reduce((n, s) => n + (s.to - s.from), 0) / HOUR, at };
}

/** CreditHours from this machine's ledger for the `days` before now (or [since, now]). Never throws. */
export function creditHours(since: number, opts: CreditsOptions = {}): CreditHours | undefined {
  try {
    const now = opts.now ?? Date.now();
    const inp = creditsInputs(since, { ...opts, now });
    if (nothingPast(inp)) return undefined;
    // Extra usage reads off now: the requests in the spent windows say whether it was on then (read only in that case).
    const spans = inp.extraUsage?.enabled === false ? spentSpans(inp.readings) : [];
    const points = spans.length ? claudeUsage(Math.min(...spans.map((s) => s.from)), now, opts.claudePaths) : undefined;
    return creditHoursOf(inp, since, points);
  } catch {
    return undefined;
  }
}

/** "Dec 1 11:15 to Dec 5 00:30": the first and last moment on credits, local time. */
export function creditHoursText(c: CreditHours): string {
  const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const t = (ms: number) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const from = c.spans[0].from, to = c.spans[c.spans.length - 1].to;
  return day(from) === day(to) ? `${day(from)} ${t(from)} to ${t(to)}` : `${day(from)} ${t(from)} to ${day(to)} ${t(to)}`;
}

// ---------------------------------------------------------------------------
// Before it happens: what running out early would cost (H2)
// ---------------------------------------------------------------------------

/**
 * The weekly limit at the recent pace runs out before it resets, and extra
 * usage is on: Claude Code would keep working on usage credits from then
 * until the reset. About how much, at the last 24 hours' dollars an hour on
 * this machine (list prices, an estimate).
 */
export interface CreditsAhead {
  /** When the weekly limit runs out at the recent pace, and when it resets, ms. */
  runsOutAt: number;
  resetsAt: number;
  /** Hours from the run-out (or now, if later) to the reset. */
  hours: number;
  /** Claude Code's list-price dollars an hour over the last 24 hours, on this machine, subagents included. */
  usdPerHour: number;
  /** hours times usdPerHour. */
  usd: number;
  /** The model most of those dollars went to, and its share, when it is most of them. */
  model?: string;
  modelShare?: number;
  /** The window's average pace (% an hour), and whether the limit lasts to the reset at it. */
  averagePerHour?: number;
  averageLasts?: boolean;
  /**
   * With both paces checked on past weeks (limits.ts paceCheck): the one the
   * run-out uses, and the dollars at each of the two, low and high (0 for
   * one that lasts to the reset).
   */
  pace?: "recent" | "average";
  usdLow?: number;
  usdHigh?: number;
}

/** The look-back the dollars an hour are read over: the same day `limits`' recent pace is. */
const AHEAD_LOOKBACK_MS = DAY;

/** Extra usage on, and nothing in `~/.claude.json` saying credits are not paying now. */
export function extraUsageOn(x: ExtraUsage | undefined): boolean {
  if (x?.enabled !== true) return false;
  return !(typeof x.disabledReason === "string" && x.disabledReason !== "fetch_error" && x.disabledReason !== "unknown");
}

/**
 * The weekly window's run-out and what the hours past it would cost. Pure:
 * `usage` is the last 24 hours' requests. Undefined unless extra usage is on
 * and the weekly window, read recently, runs out before its reset at the
 * recent pace, with dollars to price the hours at.
 */
export function creditsAhead(status: WindowStatus | undefined, extra: ExtraUsage | undefined, usage: Array<Pick<UsagePoint, "ts" | "usd" | "model">>, now: number): CreditsAhead | undefined {
  if (!status || status.app !== "claude" || status.window !== "seven_day" || status.resetSince || status.stale) return undefined;
  if (status.runsOutAt === undefined || !status.beforeReset || status.resetsAt === undefined || !extraUsageOn(extra)) return undefined;
  const from = now - AHEAD_LOOKBACK_MS;
  const recent = usage.filter((p) => p.ts > from && p.ts <= now);
  const total = recent.reduce((a, p) => a + p.usd, 0);
  if (!(total > 0)) return undefined;
  const usdPerHour = total / (AHEAD_LOOKBACK_MS / HOUR);
  const hours = Math.max(0, status.resetsAt - Math.max(status.runsOutAt, now)) / HOUR;
  if (!(hours > 0)) return undefined;
  const byModel = new Map<string, number>();
  for (const p of recent) if (p.model) byModel.set(p.model, (byModel.get(p.model) ?? 0) + p.usd);
  const [top] = [...byModel].sort((a, b) => b[1] - a[1]);
  const out: CreditsAhead = { runsOutAt: status.runsOutAt, resetsAt: status.resetsAt, hours, usdPerHour, usd: hours * usdPerHour };
  if (top && top[1] / total >= 0.5) {
    out.model = top[0];
    out.modelShare = top[1] / total;
  }
  if (status.averagePerHour !== undefined && status.averagePerHour > 0) {
    out.averagePerHour = status.averagePerHour;
    out.averageLasts = status.at + ((100 - status.pct) / status.averagePerHour) * HOUR >= status.resetsAt;
  }
  if (status.paceCheck) {
    // The run-out is at the pace that missed less (limits.ts withPace); the range is the two paces' dollars.
    const resetsAt = status.resetsAt;
    const at = (perHour: number | undefined) => (perHour !== undefined && perHour > 0 ? status.at + ((100 - status.pct) / perHour) * HOUR : undefined);
    const usd = (runsOut: number | undefined) => (runsOut === undefined ? 0 : (Math.max(0, resetsAt - Math.max(runsOut, now)) / HOUR) * usdPerHour);
    const both = [usd(at(status.recentPerHour)), usd(at(status.averagePerHour))];
    out.pace = status.paceCheck.pace;
    out.usdLow = Math.min(...both);
    out.usdHigh = Math.max(...both);
  }
  return out;
}

export interface CreditsAheadOptions {
  now?: number;
  logPath?: string;
  /** Claude Code transcripts to read (tests); default every one touched in the last day. */
  claudePaths?: string[];
  /** `~/.claude.json`'s word (tests); default read from the home below. */
  extraUsage?: ExtraUsage | null;
  home?: string;
  /** The weekly window's status when the caller has it (`limits`); default read from the ledger. */
  status?: WindowStatus;
}

/**
 * creditsAhead from this machine: `~/.claude.json` first, then the ledger's
 * weekly window, and the transcripts of the last day only when both say it
 * applies. Never throws: a command's own figures must not be lost to it.
 */
export function creditsAheadNow(opts: CreditsAheadOptions = {}): CreditsAhead | undefined {
  try {
    const now = opts.now ?? Date.now();
    const extra = opts.extraUsage === null ? undefined : opts.extraUsage ?? readExtraUsage(opts.home);
    if (!extraUsageOn(extra)) return undefined;
    // 30 days: the pace check replays the last closed weekly windows (limits.ts claudeWeeklyStatus), as `limits` does.
    const status = opts.status ?? claudeWeeklyStatus(readClaudeReadings(now - 30 * DAY, opts.logPath ?? limitsLogPath()), now);
    if (!status?.beforeReset || status.runsOutAt === undefined || status.stale) return undefined;
    return creditsAhead(status, extra, claudeUsage(now - AHEAD_LOOKBACK_MS, now, opts.claudePaths), now);
  } catch {
    return undefined;
  }
}

/**
 * One line: "Extra usage is on: at this pace your weekly limit runs out on
 * Thu, Nov 26 at 18:19, 46 hours before it resets, and Claude Code would
 * keep working on usage credits until then: about $1,234 at API list prices
 * (an estimate), at your last 24 hours' $26.80 an hour, mostly Fable 5.2.
 * At this week's average pace (0.55% an hour) it lasts until the reset."
 */
export function creditsAheadLine(a: CreditsAhead, now: number): string {
  const hours = a.hours >= 10 ? Math.round(a.hours) : Math.round(a.hours * 10) / 10;
  const mostly = a.model ? `, mostly ${modelLabel(a.model)}` : "";
  if (a.pace && a.usdLow !== undefined && a.usdHigh !== undefined) {
    // The pace that missed less on past weeks, and the range between the two.
    return `Extra usage is on: at ${paceName(a.pace)} (the one that missed less on your past weeks) your weekly limit runs out ${whenText(a.runsOutAt, now)}, ${hours} hour${hours === 1 ? "" : "s"} before it resets, and Claude Code would keep working on usage credits until then: about ${dollars(a.usd)} ${AT_LIST_PRICES}, ${dollars(a.usdLow)} to ${dollars(a.usdHigh)} between the two paces, at your last 24 hours' ${dollars(a.usdPerHour)} an hour${mostly}.`;
  }
  const avg = a.averagePerHour === undefined ? ""
    : a.averageLasts ? ` At this week's average pace (${pace(a.averagePerHour)}% an hour) it lasts until the reset.`
    : ` At this week's average pace (${pace(a.averagePerHour)}% an hour) it runs out before the reset too.`;
  return `Extra usage is on: at this pace your weekly limit runs out ${whenText(a.runsOutAt, now)}, ${hours} hour${hours === 1 ? "" : "s"} before it resets, and Claude Code would keep working on usage credits until then: about ${dollars(a.usd)} ${AT_LIST_PRICES}, at your last 24 hours' ${dollars(a.usdPerHour)} an hour${mostly}.${avg}`;
}

const pace = (v: number): string => (v >= 10 ? Math.round(v).toString() : v >= 1 ? v.toFixed(1) : v.toFixed(2));

// ---------------------------------------------------------------------------
// On usage credits now: what the rest of the window costs (K3)
// ---------------------------------------------------------------------------

/**
 * A Claude window reads 100% and has not reset, with extra usage on: every
 * request until the reset is paid from usage credits. About how much more,
 * at two paces this machine's own dollars give: the last 24 hours' and this
 * window's average since it began (the dollar side of the two paces J3
 * checks on past weeks). List prices, an estimate.
 */
export interface CreditsNow {
  window: "seven_day" | "five_hour";
  resetsAt: number;
  /** Hours from now to the reset. */
  hours: number;
  /** Claude Code's list-price dollars an hour on this machine, subagents included: over the last 24 hours, and since the window began. */
  recentUsdPerHour: number;
  averageUsdPerHour: number;
  /** The dollars to the reset at the lower and the higher of the two paces. */
  usdLow: number;
  usdHigh: number;
  /** The weekly window's checked pace (limits.ts paceCheck), when there is one: the one that missed less on past weeks. */
  pace?: "recent" | "average";
  /** The dollars at that pace. */
  usd?: number;
  /**
   * The last 24 hours ran under half the window's average: a lull, not used
   * as the low end (K3's Dec 2 range read one and ran 30-55% low). The
   * range is then the window's average alone (L3).
   */
  lull?: boolean;
}

const WINDOW_MS: Record<CreditsNow["window"], number> = { seven_day: 7 * DAY, five_hour: 5 * HOUR };
/** A last-24-hours pace under this share of the window's average is a lull, not an end of the range (L3). */
const LULL_SHARE = 0.5;

/** The window that is used up now, if one is: the weekly first (it holds longer), else the 5-hour one. */
export function spentWindow(statuses: Array<WindowStatus | undefined>, now: number): WindowStatus | undefined {
  const spent = (w: string) => statuses.find((s) => s && s.app === "claude" && s.window === w && !s.resetSince && s.pct >= 100 && s.resetsAt !== undefined && s.resetsAt > now);
  return spent("seven_day") ?? spent("five_hour");
}

/**
 * Pure: `status` is a Claude window at 100% (spentWindow), `usage` this
 * machine's requests since the window began (and the last 24 hours).
 * Undefined unless extra usage is on, the window is used up and has not
 * reset, and there are dollars to set a pace.
 */
export function creditsNow(status: WindowStatus | undefined, extra: ExtraUsage | undefined, usage: Array<Pick<UsagePoint, "ts" | "usd">>, now: number): CreditsNow | undefined {
  if (!status || status.app !== "claude" || (status.window !== "seven_day" && status.window !== "five_hour")) return undefined;
  if (status.resetSince || status.pct < 100 || status.resetsAt === undefined || status.resetsAt <= now || !extraUsageOn(extra)) return undefined;
  const window = status.window;
  const start = status.resetsAt - WINDOW_MS[window];
  const sum = (from: number) => usage.reduce((a, p) => (p.ts > from && p.ts <= now ? a + p.usd : a), 0);
  const recentUsdPerHour = sum(now - AHEAD_LOOKBACK_MS) / (AHEAD_LOOKBACK_MS / HOUR);
  const sinceStart = (now - start) / HOUR;
  const averageUsdPerHour = sinceStart >= 10 / 60 ? sum(start) / sinceStart : 0;
  if (!(recentUsdPerHour > 0) && !(averageUsdPerHour > 0)) return undefined;
  const hours = (status.resetsAt - now) / HOUR;
  // A last 24 hours under half the window's average is a lull: the next pace up (the average) is the low end too.
  const lull = averageUsdPerHour > 0 && recentUsdPerHour < averageUsdPerHour * LULL_SHARE;
  const [lo, hi] = lull ? [averageUsdPerHour, averageUsdPerHour] : [recentUsdPerHour, averageUsdPerHour].sort((a, b) => a - b);
  const out: CreditsNow = { window, resetsAt: status.resetsAt, hours, recentUsdPerHour, averageUsdPerHour, usdLow: lo * hours, usdHigh: hi * hours };
  if (lull) out.lull = true;
  if (status.paceCheck) {
    out.pace = status.paceCheck.pace;
    out.usd = (out.pace === "average" || lull ? averageUsdPerHour : recentUsdPerHour) * hours;
  }
  return out;
}

export interface CreditsNowOptions {
  now?: number;
  logPath?: string;
  /** Claude Code transcripts to read (tests); default every one touched since the window began. */
  claudePaths?: string[];
  /** `~/.claude.json`'s word (tests); default read from the home below. */
  extraUsage?: ExtraUsage | null;
  home?: string;
  /** The Claude windows' statuses when the caller has them (`limits`); default read from the ledger. */
  statuses?: WindowStatus[];
}

/**
 * creditsNow from this machine: `~/.claude.json` first, then the ledger's
 * windows, and the transcripts since the window began only when both say it
 * applies. Never throws: a command's own figures must not be lost to it.
 */
export function creditsNowFor(opts: CreditsNowOptions = {}): CreditsNow | undefined {
  try {
    const now = opts.now ?? Date.now();
    const extra = opts.extraUsage === null ? undefined : opts.extraUsage ?? readExtraUsage(opts.home);
    if (!extraUsageOn(extra)) return undefined;
    let statuses = opts.statuses;
    if (!statuses) {
      // 30 days: the weekly's pace check replays its last closed windows, as `limits` does.
      const readings = readClaudeReadings(now - 30 * DAY, opts.logPath ?? limitsLogPath());
      const five = windowStatus(cleanReadings(readings.filter((r) => r.window === "five_hour")), now);
      statuses = [claudeWeeklyStatus(readings, now), five].filter((s): s is WindowStatus => !!s);
    }
    const s = spentWindow(statuses, now);
    if (!s?.resetsAt) return undefined;
    const from = Math.min(s.resetsAt - WINDOW_MS[s.window as CreditsNow["window"]], now - AHEAD_LOOKBACK_MS);
    return creditsNow(s, extra, claudeUsage(from, now, opts.claudePaths), now);
  } catch {
    return undefined;
  }
}

/** "3 days 2 hours", "40 hours", "2.5 hours", "35 minutes". */
function timeLeft(hours: number): string {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} minutes`;
  if (hours < 10) return `${Math.round(hours * 10) / 10} hours`;
  if (hours < 48) return `${Math.round(hours)} hours`;
  const d = Math.floor(hours / 24), h = Math.round(hours - d * 24);
  return h ? `${d} days ${h} hour${h === 1 ? "" : "s"}` : `${d} days`;
}

/**
 * One line, for `limits` (with the way to cap it) and `budget` (without:
 * a budget is set). "Extra usage is on, so the 3 days 2 hours to the reset
 * run on usage credits, about $160 to $800 more at your pace: $800 at this
 * window's average $245 a day (the pace that missed less on your past
 * weeks), $160 at the last 24 hours' $48 a day; at API list prices, an
 * estimate. To cap it: context-doctor budget <dollars>/day --block."
 */
export function creditsNowLine(c: CreditsNow, opts: { capHint?: boolean } = {}): string {
  const weekly = c.window === "seven_day";
  const rate = (perHour: number) => (weekly ? `${dollars(perHour * 24)} a day` : `${dollars(perHour)} an hour`);
  const paceText = (which: "recent" | "average") => {
    const perHour = which === "recent" ? c.recentUsdPerHour : c.averageUsdPerHour;
    const text = `${which === "recent" ? "the last 24 hours'" : "this window's average"} ${rate(perHour)}`;
    return c.pace === which ? `${text} (the pace that missed less on your past weeks)` : text;
  };
  const at = (which: "recent" | "average") => `${dollars((which === "recent" ? c.recentUsdPerHour : c.averageUsdPerHour) * c.hours)} at ${paceText(which)}`;
  // The checked pace first; else low to high.
  const order: Array<"recent" | "average"> = c.pace ? [c.pace, c.pace === "average" ? "recent" : "average"] : c.recentUsdPerHour <= c.averageUsdPerHour ? ["recent", "average"] : ["average", "recent"];
  const same = dollars(c.usdLow) === dollars(c.usdHigh);
  // A lull: the average alone, and why the last 24 hours are not an end of the range (L3).
  const figure = c.lull
    ? `about ${dollars(c.usdHigh)} more at ${c.pace === "average" ? paceText("average") : `this window's average ${rate(c.averageUsdPerHour)}`}; not at the last 24 hours' ${rate(c.recentUsdPerHour)}: a lull, under half the average`
    : same ? `about ${dollars(c.usdHigh)} more at ${paceText(c.pace ?? "recent")}` : `about ${dollars(c.usdLow)} to ${dollars(c.usdHigh)} more at your pace: ${order.map(at).join(", ")}`;
  const cap = opts.capHint ? " To cap it: context-doctor budget <dollars>/day --block." : "";
  return `Extra usage is on, so the ${timeLeft(c.hours)} to the reset run on usage credits, ${figure}; at API list prices, an estimate.${cap}`;
}

/**
 * Past a limit with extra usage on, read cheaply (the ledger and
 * `~/.claude.json`, no transcripts): which window, for `fix`'s header.
 */
export function onCreditsNow(opts: { now?: number; logPath?: string; extraUsage?: ExtraUsage | null; home?: string } = {}): CreditsNow["window"] | undefined {
  try {
    const now = opts.now ?? Date.now();
    const extra = opts.extraUsage === null ? undefined : opts.extraUsage ?? readExtraUsage(opts.home);
    if (!extraUsageOn(extra)) return undefined;
    const readings = readClaudeReadings(now - 8 * DAY, opts.logPath ?? limitsLogPath());
    const statuses = (["seven_day", "five_hour"] as const).map((w) => windowStatus(cleanReadings(readings.filter((r) => r.window === w)), now));
    return spentWindow(statuses, now)?.window as CreditsNow["window"] | undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The forecast, graded at the reset (L3)
// ---------------------------------------------------------------------------

/**
 * K3's range ran 30-55% low on its first week and nothing said so. Each
 * creditsNow forecast `limits` or `budget` prints is recorded (a small
 * ledger beside the limits log, at most one per window period an hour);
 * after that window resets, `limits` says what the first one of it said and
 * what the dollars after it came to, at list prices.
 */
export interface ForecastRecord {
  /** When it was made. */
  at: number;
  window: CreditsNow["window"];
  /** The reset it was made for: with `window`, the window period it belongs to. */
  resetsAt: number;
  hours: number;
  low: number;
  high: number;
  lull?: boolean;
}

/** Beside the limits log: ~/.claude/.context-doctor-forecasts.jsonl, or context-doctor's own state folder. */
export function forecastsPath(): string {
  return join(dirname(limitsLogPath()), ".context-doctor-forecasts.jsonl");
}

/** One record per window period this often at most: `limits` run every few minutes adds nothing. */
const FORECAST_EVERY_MS = HOUR;
/** Past this size the oldest records go; this many are kept. */
const FORECASTS_ROTATE_AT = 64 * 1024;
const FORECASTS_KEEP = 200;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Every forecast recorded, oldest first; a line that does not parse is skipped. */
export function readForecasts(path = forecastsPath()): ForecastRecord[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: ForecastRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      if ((o.w !== "seven_day" && o.w !== "five_hour") || !finite(o.at) || !finite(o.reset) || !finite(o.hours) || !finite(o.low) || !finite(o.high)) continue;
      out.push({ at: o.at, window: o.w, resetsAt: o.reset, hours: o.hours, low: o.low, high: o.high, ...(o.lull === true ? { lull: true } : {}) });
    } catch {
      /* a torn line */
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * Record a forecast: called by `limits` and `budget` when they print one.
 * Nothing when one for the same window period was recorded in the last
 * hour, or when the state folder is not there. Never throws; true when written.
 */
export function recordForecast(c: CreditsNow, now = Date.now(), path = forecastsPath()): boolean {
  try {
    if (!existsSync(dirname(path))) return false;
    const recent = readForecasts(path).some((f) => f.window === c.window && Math.abs(f.resetsAt - c.resetsAt) <= SAME_RESET_MS && f.at <= now && now - f.at < FORECAST_EVERY_MS);
    if (recent) return false;
    if (existsSync(path) && statSync(path).size > FORECASTS_ROTATE_AT) {
      const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim());
      writeFileSync(path, lines.slice(-FORECASTS_KEEP).join("\n") + "\n");
    }
    const r2 = (v: number) => Math.round(v * 100) / 100;
    appendFileSync(path, JSON.stringify({ at: now, w: c.window, reset: c.resetsAt, hours: r2(c.hours), low: r2(c.usdLow), high: r2(c.usdHigh), ...(c.lull ? { lull: true } : {}) }) + "\n");
    return true;
  } catch {
    return false;
  }
}

/** A forecast and what the dollars from it to its reset came to (list prices, this machine's Claude Code, subagents included). */
export interface ForecastGrade {
  forecast: ForecastRecord;
  usd: number;
  requests: number;
}

/**
 * The forecasts to grade at `now`: for each window, the newest period that
 * has reset (graded until one window length after its reset), and its first
 * forecast: the one made furthest ahead.
 */
export function forecastsDue(list: ForecastRecord[], now: number): ForecastRecord[] {
  const out: ForecastRecord[] = [];
  for (const w of ["seven_day", "five_hour"] as const) {
    const closed = list.filter((f) => f.window === w && f.resetsAt <= now && now - f.resetsAt < WINDOW_MS[w] && f.at < f.resetsAt);
    if (!closed.length) continue;
    const newest = Math.max(...closed.map((f) => f.resetsAt));
    out.push(closed.filter((f) => Math.abs(f.resetsAt - newest) <= SAME_RESET_MS).sort((a, b) => a.at - b.at)[0]);
  }
  return out;
}

/** Pure: the dollars from the forecast to its reset. */
export function gradeForecast(f: ForecastRecord, usage: Array<Pick<UsagePoint, "ts" | "usd">>): ForecastGrade {
  let usd = 0, requests = 0;
  for (const p of usage) if (p.ts > f.at && p.ts <= f.resetsAt) { usd += p.usd; requests++; }
  return { forecast: f, usd, requests };
}

/** The grades due now, from the recorded forecasts and the transcripts over their span. Never throws. */
export function forecastGradesFor(opts: { now?: number; path?: string; claudePaths?: string[] } = {}): ForecastGrade[] {
  try {
    const now = opts.now ?? Date.now();
    const due = forecastsDue(readForecasts(opts.path ?? forecastsPath()), now);
    if (!due.length) return [];
    const usage = claudeUsage(Math.min(...due.map((f) => f.at)), Math.max(...due.map((f) => f.resetsAt)), opts.claudePaths);
    return due.map((f) => gradeForecast(f, usage));
  } catch {
    return [];
  }
}

/**
 * One line: "Forecast on Dec 2: $519-$1,085 on usage credits for the 78
 * hours to the weekly reset; it came to $1,510 (at list, an estimate),
 * above the range (1.4x its top)."
 */
export function forecastGradeLine(g: ForecastGrade, now: number): string {
  const f = g.forecast;
  const weekly = f.window === "seven_day";
  const when = weekly ? `on ${new Date(f.at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : whenText(f.at, now);
  const single = dollars(f.low) === dollars(f.high);
  const range = single ? `about ${dollars(f.high)}` : `${dollars(f.low)}-${dollars(f.high)}`;
  const r = f.high > 0 ? g.usd / f.high : Infinity;
  const verdict = single
    ? Math.abs(r - 1) <= 0.1 ? "close to it" : r > 1 ? `${Number.isFinite(r) ? `${r.toFixed(1)}x` : "above"} it` : "below it"
    : g.usd > f.high ? `above the range${Number.isFinite(r) ? ` (${r.toFixed(1)}x its top)` : ""}` : g.usd < f.low ? "below the range" : "within the range";
  return `Forecast ${when}: ${range} on usage credits for the ${timeLeft(f.hours)} to the ${weekly ? "weekly" : "5-hour"} reset; it came to ${dollars(g.usd)} (at list, an estimate), ${verdict}.`;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** "$41.20", "$4.02", "$130". */
const dollars = (v: number): string => (v >= 100 ? `$${Math.round(v).toLocaleString("en-US")}` : v > 0 && v < 0.005 ? "<$0.01" : `$${v.toFixed(2)}`);

/** "at 14:05" within the day, else "on Tue, Nov 17 at 14:05": local time. */
export function whenText(ms: number, now: number): string {
  const d = new Date(ms);
  const t = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return Math.abs(ms - now) < 20 * HOUR ? `at ${t}` : `on ${d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} at ${t}`;
}

const WINDOW_NAME: Record<string, string> = { seven_day: "weekly limit", five_hour: "5-hour limit" };

/** The dollars, in the words every report uses: list prices, an estimate. */
export const AT_LIST_PRICES = "at API list prices (an estimate)";

/**
 * One episode in plain words: "Your weekly limit ran out on Tue, Nov 17 at
 * 14:05; 37 requests after that were paid from usage credits, about $41.20
 * at API list prices (an estimate)." Inferred ones say so.
 */
export function episodeLine(e: CreditsEpisode, now: number): string {
  const head = e.window ? `Your ${WINDOW_NAME[e.window]} ran out ${whenText(e.ranOutAt, now)}` : `Past your plan's limit from ${whenText(e.ranOutAt, now).replace(/^(at|on) /, "")}`;
  const n = `${e.requests.toLocaleString("en-US")} ${e.requests === 1 ? "request" : "requests"}`;
  const after = e.window ? " after that" : "";
  const paid = !e.inferred
    ? `${n}${after} ${e.requests === 1 ? "was" : "were"} paid from usage credits`
    : e.offNow && !e.fromHeaders
      ? `${n}${after} (Fable left out: it has a limit of its own) still went through, so probably on usage credits (inferred; extra usage reads off now)`
    : !e.fromHeaders
      ? `${n}${after} still went through, so most likely on usage credits (inferred)`
      : `${n}${after} ${e.requests === 1 ? "was" : "were"} paid from usage credits (${e.fromHeaders.toLocaleString("en-US")} as the API's replies said, ${e.inferred.toLocaleString("en-US")} inferred)`;
  const still = e.current ? (e.resetsAt !== undefined ? ` Still past it; it resets ${whenText(e.resetsAt, now)}.` : " Still past it.") : "";
  return `${head}; ${paid}, about ${dollars(e.usd)} ${AT_LIST_PRICES}.${still}`;
}

/** Lines for `limits`: one per episode, newest last, and what "inferred" and the dollars mean when it applies. */
export function creditsLines(r: CreditsSummary, now: number): string[] {
  if (!r.requests) return [];
  const out = r.episodes.map((e) => episodeLine(e, now));
  if (r.inferred) out.push("Inferred: Claude Code's readings stop at 100% and say nothing about credits; a request that still went through past it was most likely paid from them (the proxy, `context-doctor autopilot on`, reads the API's own word).");
  if (r.offNow) out.push("Extra usage reads off now. With it off Claude Code stops at a used-up limit, so requests that kept going through past it probably went on usage credits while it was still on; Fable's are left out, as it has a weekly allowance of its own they may have run on.");
  out.push("Whether usage credits bill at exactly API list prices is not confirmed: the dollars are an estimate; your Claude account's usage page has the bill.");
  return out;
}

const REASON_WORDS: Record<string, string> = {
  out_of_credits: "out of credits",
  overage_not_provisioned: "not set up for this account",
  org_level_disabled: "turned off for the organization",
  org_level_disabled_until: "the spend cap is reached until it resets",
  seat_tier_level_disabled: "off for this seat type",
  member_level_disabled: "turned off for your seat",
  seat_tier_zero_credit_limit: "a credit limit of zero for this seat type",
  group_zero_credit_limit: "a credit limit of zero for your group",
  member_zero_credit_limit: "a credit limit of zero for your seat",
  org_service_level_disabled: "off for the organization's service",
  no_limits_configured: "no credit limit configured",
};

/**
 * `doctor`'s line on extra usage, from `~/.claude.json`: on, on but held
 * back (and why), or off. Undefined when the file says nothing (an API key,
 * never signed in).
 */
export function extraUsageText(x: ExtraUsage | undefined): { on: boolean; text: string } | undefined {
  if (!x || x.enabled === undefined) return undefined;
  if (!x.enabled) return { on: false, text: "off: when a plan limit runs out, Claude Code stops until it resets; nothing is paid from usage credits" };
  const held = typeof x.disabledReason === "string" && x.disabledReason !== "fetch_error" && x.disabledReason !== "unknown"
    ? `, but the last reply said credits are not paying now (${REASON_WORDS[x.disabledReason] ?? x.disabledReason.replace(/_/g, " ")})`
    : "";
  return { on: true, text: `on${held}: when a plan limit runs out, Claude Code keeps working and the requests are paid from usage credits, real money. \`context-doctor limits\` and \`spend\` say how much` };
}
