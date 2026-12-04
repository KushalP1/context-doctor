/**
 * What the context-doctor mod shows and runs, as plain functions.
 *
 * The mod (register.ts) runs inside Claude Code's mods runtime, which has no
 * Node: no fs, no child_process, no imports of the rest of context-doctor.
 * So everything it decides is here, with no imports at all, and the measuring
 * and the writing are done by the CLI it runs (`context-doctor mod measure`,
 * `fix --apply`, `fix undo`), the same code as in a terminal. The node test
 * suite exercises these functions directly.
 */

/** What `context-doctor mod measure` prints after a turn: the band's inputs. */
export interface BandData {
  /** When it was measured, ms. */
  at: number;
  /** context-doctor's price of the session so far, subagents included. */
  usd?: number;
  /** Claude Code's own cost of the session so far (`session.measure`'s `cost.usd`). */
  ccUsd?: number;
  /** The main conversation's context at its last reply, and its model. */
  tokens?: number;
  model?: string;
  /** When that reply was written, ms, and how long the cache it left lives. */
  lastReplyAt?: number;
  ttlMs?: number;
  /**
   * Claude Code's own word on when the cache goes cold, ms (`promptCache.expiresAt`,
   * 2.1.333+): used instead of `lastReplyAt + ttlMs` when there. `ttlMs` is then
   * Claude Code's `ttl` too. Absent on older versions: the transcript's guess.
   */
  expiresAt?: number;
  /**
   * Claude Code renews this account's 1-hour cache by itself (claudedir.ts,
   * readCacheKeepalive): for `minutes` after the last activity. Keep-warm stands
   * down while it does. Absent when the flag is off or not cached.
   */
  keepalive?: { minutes: number };
  /** Past the cache's lifetime by this much, a return counts as cold (coldresume.ts). */
  coldMarginMs?: number;
  /** What the next message pays to write the context again once the cache is cold. */
  rewriteUsd?: number;
  /** What each later message pays to re-read it, and what it would after a compaction. */
  perMessageUsd?: number;
  afterCompactPerMessageUsd?: number;
  /** The context Claude Code compacts at by itself: no offer at or past it. */
  autoCompactAt?: number;
  /** Below this context, a cold return is cheap: no offer. */
  coldMinTokens: number;
  /** Session price thresholds in force (CONTEXT_DOCTOR_SESSION_PRICE), ascending. */
  thresholds: number[];
}

export type Surface = "terminal" | "desktop" | "vscode" | "mobile" | string;

/** One band, or none. `key` names what Hide hides, so the next state shows again. */
export type Band =
  | { kind: "none" }
  | { kind: "warm" | "expired" | "price"; key: string; text: string }
  | { kind: "cold"; key: string; text: string; compact: string };

const MIN = 60_000;

/** The session price thresholds when the CLI cannot say them (no Node): the defaults, the environment's own, or none. */
export const DEFAULT_THRESHOLDS = [25, 100, 500];

/** CONTEXT_DOCTOR_SESSION_PRICE and CONTEXT_DOCTOR_NO_SESSION_PRICE read as sessionprice.ts reads them. */
export function thresholdsFrom(raw: string | undefined, off: string | undefined): number[] {
  if (off === "1") return [];
  const text = raw?.trim();
  if (!text) return DEFAULT_THRESHOLDS;
  const set = text.split(/[\s,]+/).map((v) => Number(v.replace(/^\$/, ""))).filter((v) => Number.isFinite(v) && v > 0);
  return set.length ? [...new Set(set)].sort((a, b) => a - b) : DEFAULT_THRESHOLDS;
}

/** "$0.42", "$3.10", "$112", "$1,240". */
export function money(n: number): string {
  if (!Number.isFinite(n)) return "$0.00";
  if (n >= 100) return `$${Math.round(n).toLocaleString("en-US")}`;
  if (n >= 0.01 || n === 0) return `$${n.toFixed(2)}`;
  return "<$0.01";
}

/** "820", "45k", "520k", "1.2M". */
export function tokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

/** "3 min", "1h 20m", "2 days". */
export function duration(ms: number): string {
  const m = Math.max(1, Math.round(ms / MIN));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.round(m / 1440)} days`;
}

/** The highest session price threshold `usd` has passed, or undefined. */
export function passedThreshold(usd: number | undefined, thresholds: number[]): number | undefined {
  if (usd === undefined || !Number.isFinite(usd)) return undefined;
  const passed = thresholds.filter((t) => usd >= t);
  return passed[passed.length - 1];
}

/** The session's price as the band says it, with Claude Code's own figure beside ours when both are known. */
export function priceText(d: Pick<BandData, "usd" | "ccUsd">): string | undefined {
  if (d.usd !== undefined && d.ccUsd !== undefined) return `session ${money(d.usd)} (Claude Code: ${money(d.ccUsd)})`;
  if (d.usd !== undefined) return `session ${money(d.usd)}`;
  if (d.ccUsd !== undefined) return `session ${money(d.ccUsd)} (Claude Code's figure)`;
  return undefined;
}

/**
 * When the cache goes cold: Claude Code's own `expiresAt` when it said one
 * (2.1.333+), else the transcript's last reply plus the lifetime it wrote.
 * Undefined when neither is known.
 */
export function cacheExpiry(d: Pick<BandData, "expiresAt" | "lastReplyAt" | "ttlMs"> | undefined): number | undefined {
  if (!d) return undefined;
  if (typeof d.expiresAt === "number" && Number.isFinite(d.expiresAt)) return d.expiresAt;
  return d.lastReplyAt !== undefined && d.ttlMs !== undefined ? d.lastReplyAt + d.ttlMs : undefined;
}

export interface BandOptions {
  /** Keys the person hid this session. */
  hidden?: ReadonlySet<string>;
  /** CONTEXT_DOCTOR_MOD_BAND=cold: show the cold-return offer (Compact first). */
  cold?: boolean;
  /** CONTEXT_DOCTOR_MOD_BAND=always: the cold return, and the cache clock and the price at all times. */
  always?: boolean;
}

/** "~$0.04", or "under $0.01" where `money` would say "<$0.01". */
function about(n: number): string {
  return n < 0.01 ? "under $0.01" : `~${money(n)}`;
}

/**
 * The band above the prompt at `now`. Off by default: on a big session it came
 * up after nearly every reply, and the every-prompt hook already has Claude
 * offer to compact on a cold return. `cold` shows that return (back at a big
 * session after its cache expired) with Compact first; `always` adds the cache
 * clock, the expired notice and the session price. Nothing on mobile.
 */
export function band(d: BandData | undefined, now: number, surface: Surface, opts: BandOptions = {}): Band {
  if (!d || surface === "mobile" || !(opts.cold || opts.always)) return { kind: "none" };
  const hidden = opts.hidden ?? new Set<string>();
  const show = (b: Exclude<Band, { kind: "none" }>): Band => (hidden.has(b.key) ? { kind: "none" } : b);
  // The terminal's status line already shows the clock and the price.
  const extra = opts.always === true && surface !== "terminal";
  const price = priceText(d);
  const big = d.tokens !== undefined && d.tokens >= d.coldMinTokens;
  const known = d.tokens !== undefined && d.lastReplyAt !== undefined && d.ttlMs !== undefined;
  if (known) {
    const expiresAt = cacheExpiry(d)!;
    const coldAt = expiresAt + (d.coldMarginMs ?? 0);
    const cost = d.rewriteUsd !== undefined ? ` (~${money(d.rewriteUsd)})` : "";
    // The return the cold-resume offer is about: past the cache's life by the margin, big enough, and not about to be compacted by Claude Code anyway.
    if (now >= coldAt && big && d.tokens! < (d.autoCompactAt ?? Infinity)) {
      const after = d.perMessageUsd !== undefined && d.afterCompactPerMessageUsd !== undefined
        ? `each message after that costs ${about(d.afterCompactPerMessageUsd)} instead of ${about(d.perMessageUsd)}`
        : `each message after that re-reads far fewer than ${tokens(d.tokens!)} tokens`;
      return show({
        kind: "cold",
        key: `cold:${d.lastReplyAt}`,
        text: `context-doctor: you were away ${duration(now - d.lastReplyAt!)}, so the cache expired. Your next message re-sends this ${tokens(d.tokens!)}-token chat at full price${cost}.`,
        compact: `Compact first to shrink it: ${after}.`,
      });
    }
    if (!extra) return { kind: "none" };
    const tail = price ? ` · ${price}` : "";
    const rewrite = `${tokens(d.tokens!)} tokens${cost}`;
    if (now >= expiresAt) {
      return show({ kind: "expired", key: `expired:${d.lastReplyAt}`, text: `context-doctor: the cache expired, so your next message re-writes ${rewrite}${tail}` });
    }
    return show({ kind: "warm", key: `warm:${d.lastReplyAt}`, text: `context-doctor: cache warm for ${duration(expiresAt - now)}, then your next message re-writes ${rewrite}${tail}` });
  }
  if (!extra || !price) return { kind: "none" };
  const t = passedThreshold(d.usd ?? d.ccUsd, d.thresholds);
  return show({ kind: "price", key: `price:${t ?? 0}`, text: `context-doctor: ${price}` });
}

// -- The fix pane ----------------------------------------------------------------

/** A lever as `context-doctor fix --json` prints it (the fields the pane reads). */
export interface PlanFix {
  id: string;
  title: string;
  savedUsd?: number;
  savedShare?: number;
  shareOf?: string;
  basis?: string;
  quality?: string;
  change?: string;
  state: "available" | "applied" | "not-here";
  note?: string;
  overriddenBy?: string[];
  tooOld?: string;
}

export interface PlanJson {
  days: number;
  billedUsd: number;
  fixes: PlanFix[];
  since?: Array<{ id: string; at: number; savedUsd?: number; detail?: string }>;
  recordProblem?: string;
}

/** One row of the pane: what it says, and which buttons it has. */
export interface PaneRow {
  id: string;
  head: string;
  lines: string[];
  /** The subagents' model: a model change, said on the row and on its button. */
  modelChange: boolean;
  apply?: string;
  undo?: string;
}

/** The lever that changes which model runs: never applied by `--apply all`, and marked as such here. */
export const MODEL_CHANGE = "subagent-model";

/** Parse `fix --json`'s output; undefined when it is not a plan. */
export function parsePlan(stdout: string): PlanJson | undefined {
  try {
    const j = JSON.parse(stdout);
    if (!j || typeof j !== "object" || !Array.isArray(j.fixes)) return undefined;
    return j as PlanJson;
  } catch {
    return undefined;
  }
}

/**
 * The pane's rows: every lever the plan names, available ones first (the
 * plan's own order), each with Apply when it is available and Undo when
 * `fix` applied it (it is in the record, which is what `fix undo` reverts).
 */
export function paneRows(plan: PlanJson): PaneRow[] {
  const applied = new Set((plan.since ?? []).map((s) => s.id));
  const rows: PaneRow[] = [];
  for (const f of plan.fixes) {
    const modelChange = f.id === MODEL_CHANGE;
    const saved = f.savedUsd !== undefined ? `${money(f.savedUsd)}${f.savedShare !== undefined ? ` (${Math.round(f.savedShare * 100)}%${f.shareOf ? ` ${f.shareOf}` : ""})` : ""}` : "not priced";
    const lines: string[] = [];
    if (f.state === "available") {
      if (modelChange) lines.push("Model change: subagents run on another model. Its quality cost is not measured here.");
      if (f.quality) lines.push(`quality: ${f.quality}`);
      if (f.change) lines.push(`changes: ${f.change}`);
      if (f.overriddenBy?.length) lines.push(`would not take effect: ${f.overriddenBy.join("; ")}`);
      if (f.tooOld) lines.push(f.tooOld);
    } else if (f.note) {
      lines.push(f.note);
    }
    const s = plan.since?.find((x) => x.id === f.id);
    if (s?.savedUsd !== undefined) lines.push(`${s.savedUsd >= 0 ? "saved" : "cost"} ${money(Math.abs(s.savedUsd))} since it was applied`);
    rows.push({
      id: f.id,
      head: f.state === "available" ? `${f.title} · ${saved} in ${plan.days} days` : `${f.title}${f.state === "applied" ? " · applied" : " · not here"}`,
      lines,
      modelChange,
      ...(f.state === "available" ? { apply: modelChange ? "Apply (model change)" : "Apply" } : {}),
      ...(applied.has(f.id) ? { undo: "Undo" } : {}),
    });
  }
  // A fix applied by `fix` that the plan no longer lists (its setting changed since): still undoable.
  for (const s of plan.since ?? []) {
    if (rows.some((r) => r.id === s.id)) continue;
    rows.push({ id: s.id, head: `${s.id} · applied`, lines: s.detail ? [s.detail] : [], modelChange: s.id === MODEL_CHANGE, undo: "Undo" });
  }
  return rows;
}

/**
 * The rows after presses made since the plan was measured: an applied lever
 * offers Undo, an undone one nothing until the plan is measured again (its
 * figures are the old plan's). Measuring takes a while, so a press does not
 * re-measure by itself; the pane offers Refresh.
 */
export function withPresses(rows: PaneRow[], presses: ReadonlyMap<string, "applied" | "undone">): PaneRow[] {
  return rows.map((r) => {
    const p = presses.get(r.id);
    if (p === "applied") return { ...r, head: r.head.replace(/ · [^·]* in \d+ days$/, "") + " · applied just now", apply: undefined, undo: "Undo" };
    if (p === "undone") return { ...r, head: r.head.replace(/ · applied$/, "") + " · undone just now", lines: ["Refresh to measure it again."], apply: undefined, undo: undefined };
    return r;
  });
}

/** A lever id the CLI accepts: letters, digits and hyphens (never an option, never a path). */
export function isFixId(id: string): boolean {
  return /^[a-z][a-z0-9-]{0,40}$/.test(id);
}

/** The command a button runs: the CLI's own, so the files it writes are the CLI's. */
export function fixArgv(node: string, cli: string, op: "plan" | "apply" | "undo", id?: string): string[] {
  if (op === "plan") return [node, cli, "fix", "--json"];
  if (!id || !isFixId(id)) throw new Error(`not a fix id: ${id}`);
  // `--json` only changes what is printed (the lines of what it did, without the plan): the same applyFix writes the same files.
  return op === "apply" ? [node, cli, "fix", "--apply", id, "--json"] : [node, cli, "fix", "undo", id];
}

/** What `fix --apply <id> --json` did, from its `applied` list; the text form's lines otherwise. */
export function applyOutcome(stdout: string, stderr: string, exitCode: number): { ok: boolean; lines: string[] } {
  try {
    const j = JSON.parse(stdout);
    const a = Array.isArray(j?.applied) ? j.applied : [];
    if (a.length) {
      const lines = a.flatMap((x: { lines?: unknown }) => (Array.isArray(x?.lines) ? x.lines.filter((l: unknown): l is string => typeof l === "string") : [])).map((l: string) => l.trim()).filter(Boolean);
      return { ok: exitCode === 0 && a.every((x: { ok?: unknown }) => x?.ok === true), lines: lines.slice(0, 8) };
    }
  } catch { /* not JSON: read it as text */ }
  return outcome(stdout, stderr, exitCode);
}

/** The CLI's lines, without the plan it prints first: what the press did. */
export function outcome(stdout: string, stderr: string, exitCode: number): { ok: boolean; lines: string[] } {
  const text = stdout.replace(/\r\n/g, "\n");
  // `fix --apply` prints the plan, a blank line, then what it did; `fix undo` only what it did.
  const marks = text.split("\n").filter((l) => /^\s*(✓|✗|–|⚠|New |Nothing |[a-z-]+: )/.test(l));
  const lines = (marks.length ? marks : text.split("\n").filter((l) => l.trim()).slice(-3)).map((l) => l.trim());
  const err = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  return { ok: exitCode === 0, lines: [...lines, ...(exitCode === 0 ? [] : err.slice(-3))].slice(0, 8) };
}

// -- Keeping the cache warm while away -------------------------------------------------

/**
 * `/context-doctor-keep-warm <hours> [$cap]`: while the person is away, a
 * cache read of the session's whole context every 55 minutes (4.5 on a
 * 5-minute cache), through Claude Code's `$.model.fork`: the main thread's
 * last request again with one short message after it, the reply kept out of
 * the transcript, so the return reads the context instead of writing it
 * again. Only on that command (the yes), capped in hours and dollars, never
 * armed by itself or again after it stops.
 *
 * On the author's 30 days (2026-11-15) a 2-hour cap would have sent 918
 * pings ($87) and kept 56 of 183 cold returns warm ($275 of re-writes): $188
 * net. `cache-misses` prices it on your own history.
 *
 * It stands down when Claude Code keeps the cache warm by itself (its own
 * keepalive, `BandData.keepalive`, on a 1-hour cache): it refuses to start,
 * and one already running stops, saying why.
 */
export const KEEP_WARM_COMMAND = "context-doctor-keep-warm";
export const KEEP_WARM_MAX_HOURS = 8;
export const KEEP_WARM_DEFAULT_CAP_USD = 2;
export const KEEP_WARM_MAX_CAP_USD = 20;
/** A ping every this long keeps a 1-hour cache warm, and a 5-minute one (coldreturns.ts prices the same). */
export const PING_EVERY_1H_MS = 55 * MIN;
export const PING_EVERY_5M_MS = 270_000;
/** The band's clock ticks this often: a ping goes out within one tick before its time, never after it. */
export const KEEP_WARM_TICK_MS = 30_000;
/** Asks for haste in the prompt, not with `effort`: a level other than the session's could write the whole context again. */
export const PING_PROMPT = "context-doctor keep-warm: an automated cache refresh while the person is away, not a request. Reply with the single word ok, straight away, with no tools and without thinking it over.";

export type KeepWarmRequest = { kind: "off" } | { kind: "status" } | { kind: "arm"; hours: number; capUsd: number } | { kind: "error"; text: string };

/** The command's arguments: `2h`, `90m`, `2h $5`, `off`. None is a question, not a yes. */
export function parseKeepWarm(args: string | undefined): KeepWarmRequest {
  const words = (args ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { kind: "status" };
  if (words.length === 1 && /^(off|stop)$/.test(words[0])) return { kind: "off" };
  let hours: number | undefined, capUsd: number | undefined;
  for (const w of words) {
    const h = /^(\d+(?:\.\d+)?)h$/.exec(w), m = /^(\d+)(?:m|min)$/.exec(w), usd = /^\$(\d+(?:\.\d+)?)$/.exec(w);
    if (h && hours === undefined) hours = Number(h[1]);
    else if (m && hours === undefined) hours = Number(m[1]) / 60;
    else if (usd && capUsd === undefined) capUsd = Number(usd[1]);
    else return { kind: "error", text: `"${w}" is not a duration (2h, 90m) or a dollar limit ($5).` };
  }
  if (hours === undefined) return { kind: "error", text: `Say for how long: 2h, 90m (at most ${KEEP_WARM_MAX_HOURS}h).` };
  if (!(hours > 0) || hours > KEEP_WARM_MAX_HOURS) return { kind: "error", text: `At most ${KEEP_WARM_MAX_HOURS}h: past that, a cold return costs less than the pings.` };
  capUsd ??= KEEP_WARM_DEFAULT_CAP_USD;
  if (!(capUsd > 0) || capUsd > KEEP_WARM_MAX_CAP_USD) return { kind: "error", text: `A dollar limit from $0.01 to $${KEEP_WARM_MAX_CAP_USD}.` };
  return { kind: "arm", hours, capUsd };
}

/** One yes: its limits, what it has spent, and why it stopped. */
export interface KeepWarm {
  armedAt: number;
  until: number;
  capUsd: number;
  spentUsd: number;
  pings: number;
  lastPingAt?: number;
  stopped?: string;
}

/**
 * CONTEXT_DOCTOR_KEEP_WARM_PING_MS: a ping every this many ms (1 s to 5 min)
 * and the clock ticking at least that often, for the canary alone, which
 * cannot wait 55 minutes to see a ping reach its mock API. Unset, the real
 * intervals.
 */
export function keepWarmTestEvery(raw: string | undefined): number | undefined {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 1000 && n <= 300_000 ? Math.round(n) : undefined;
}

export const pingEvery = (ttlMs: number): number => (ttlMs >= 60 * MIN ? PING_EVERY_1H_MS : PING_EVERY_5M_MS);
const everyText = (ttlMs: number): string => (pingEvery(ttlMs) >= 60 * MIN - 5 * MIN ? "55 minutes" : "4.5 minutes");

/** What a ping should cost: one read of the context (the band's per-message figure), and a little more for the prompt and reply. */
export function pingEstimateUsd(d: BandData): number | undefined {
  return d.perMessageUsd !== undefined ? d.perMessageUsd * 1.05 : undefined;
}

/**
 * Claude Code keeps this cache warm by itself: its keepalive is on for the
 * account and the session writes the 1-hour cache (it never runs on a
 * 5-minute one: an API key, usage credits).
 */
export function claudeKeepsWarm(d: BandData | undefined): boolean {
  return !!d?.keepalive && (d.ttlMs ?? 0) >= 60 * MIN;
}

/** Keep-warm standing down, in plain words. */
export function standDownText(d: BandData): string {
  const m = d.keepalive?.minutes ?? 60;
  return `Claude Code keeps this session's cache warm by itself: its own keepalive is on for your account and renews the cache for ${duration(m * MIN)} after your last message, then the cache lasts its hour (${duration(m * MIN + 60 * MIN)} in all). context-doctor's pings would only add cost, so keep-warm stands down.`;
}

/** Why keeping warm cannot start now, or undefined when it can. */
export function keepWarmRefusal(d: BandData | undefined, now: number): string | undefined {
  if (!d || d.tokens === undefined || d.lastReplyAt === undefined || d.ttlMs === undefined) return "nothing measured in this session yet: send a message first, then run it as you leave.";
  if (claudeKeepsWarm(d)) return standDownText(d);
  if (now >= cacheExpiry(d)!) return `the cache already expired (idle ${duration(now - d.lastReplyAt)}): a ping now would write the whole context again. Run it before you step away.`;
  if (pingEstimateUsd(d) === undefined) return "this session's model has no known price, so the dollar limit could not be kept.";
  return undefined;
}

export type KeepWarmStep = { do: "wait" } | { do: "ping" } | { do: "stop"; why: string };

/**
 * What the timer does at `now`: wait, ping, or stop for good. A ping is due
 * a tick before its interval is up after the last request or ping, so it
 * lands inside the cache's life; a cache that lapsed anyway (Claude Code
 * closed, the machine asleep) is not pinged, since that ping would write the
 * whole context.
 */
export function keepWarmStep(kw: KeepWarm | undefined, d: BandData | undefined, now: number, everyMs?: number): KeepWarmStep {
  if (!kw || kw.stopped) return { do: "wait" };
  if (now >= kw.until) return { do: "stop", why: `its ${duration(kw.until - kw.armedAt)} are up` };
  if (!d || d.lastReplyAt === undefined || d.ttlMs === undefined) return { do: "wait" };
  if (claudeKeepsWarm(d)) return { do: "stop", why: "Claude Code now keeps the cache warm by itself (its own keepalive is on)" };
  // The cache's end: Claude Code's word or the last reply's, or a later ping's.
  const expires = Math.max(cacheExpiry(d)!, (kw.lastPingAt ?? 0) + d.ttlMs);
  const last = expires - d.ttlMs;
  if (now >= expires) return { do: "stop", why: "the cache expired before a ping could go out (Claude Code closed, or the machine asleep)" };
  if (now - last < (everyMs ?? pingEvery(d.ttlMs) - KEEP_WARM_TICK_MS)) return { do: "wait" };
  const est = pingEstimateUsd(d) ?? Infinity;
  if (kw.spentUsd + est > kw.capUsd) return { do: "stop", why: `the next ping (~${money(est)}) would pass its ${money(kw.capUsd)} limit` };
  return { do: "ping" };
}

/** A ping's usage as `$.model.fork` reports it. */
export interface PingUsage { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }

/**
 * What a ping read and cost. Warm: it read the context and wrote little
 * (the fork's own tail is never cached). Priced from the band's figures: a
 * read at the per-message rate, a write at the session's re-write rate,
 * uncached input at that over the TTL's multiple (2x for 1 hour, 1.25x for
 * 5 minutes), output at 5x input (every current Claude model). An estimate.
 */
export function pingOutcome(u: PingUsage, d: BandData): { warm: boolean; usd: number } {
  const t = d.tokens && d.tokens > 0 ? d.tokens : 1;
  const read = (d.perMessageUsd ?? 0) / t, write = (d.rewriteUsd ?? 0) / t;
  const input = write / ((d.ttlMs ?? 0) >= 60 * MIN ? 2 : 1.25);
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0);
  const usd = n(u.cache_read_input_tokens) * read + n(u.cache_creation_input_tokens) * write + n(u.input_tokens) * input + n(u.output_tokens) * input * 5;
  return { warm: n(u.cache_read_input_tokens) > 0 && n(u.cache_creation_input_tokens) < 0.1 * n(u.cache_read_input_tokens), usd };
}

/** The band while keeping warm: for how long more, what it has spent, against its limit. */
export function keepWarmText(kw: KeepWarm, now: number): string {
  return `context-doctor: keeping the cache warm for ${duration(Math.max(0, kw.until - now))} more: ${kw.pings} ping${kw.pings === 1 ? "" : "s"}, ~${money(kw.spentUsd)} of ${money(kw.capUsd)}`;
}

/** What the command says when it arms. */
export function keepWarmArmedText(kw: KeepWarm, d: BandData): string {
  const est = pingEstimateUsd(d);
  return [
    `Keeping this session's prompt cache warm for up to ${duration(kw.until - kw.armedAt)} or ${money(kw.capUsd)}, whichever comes first:`,
    `a cache read of the ~${tokens(d.tokens ?? 0)}-token context every ${everyText(d.ttlMs ?? 60 * MIN)} while you are away${est !== undefined ? ` (~${money(est)} each at list price)` : ""},`,
    "so your next message reads the context instead of writing it again. The pings bill to your plan or key (on a subscription they use your limit).",
    `It stops at either limit, at /clear, or with /${KEEP_WARM_COMMAND} off, and never starts again by itself.`,
  ].join(" ");
}

/** The command with no arguments: the price of a yes, or how the one in force stands. Arms nothing. */
export function keepWarmStatusText(kw: KeepWarm | undefined, d: BandData | undefined, now: number): string {
  if (kw && !kw.stopped) return `${keepWarmText(kw, now).replace(/^context-doctor: /, "")}. /${KEEP_WARM_COMMAND} off stops it.`;
  const last = kw?.stopped ? `Last time it stopped: ${kw.stopped} (${kw.pings} ping${kw.pings === 1 ? "" : "s"}, ~${money(kw.spentUsd)}). ` : "";
  if (d && claudeKeepsWarm(d)) return `${last}${standDownText(d)}`;
  const est = d ? pingEstimateUsd(d) : undefined;
  const each = d?.tokens !== undefined && est !== undefined ? `Here a ping reads ~${tokens(d.tokens)} tokens, ~${money(est)} at list price, every ${everyText(d.ttlMs ?? 60 * MIN)} while you are away. ` : "";
  return `${last}${each}To keep the cache warm while you step away: /${KEEP_WARM_COMMAND} 2h (at most ${KEEP_WARM_MAX_HOURS}h), with a dollar limit such as $5 (default ${money(KEEP_WARM_DEFAULT_CAP_USD)}). context-doctor cache-misses shows what it would have saved on your history.`;
}

// -- The usage pane ----------------------------------------------------------------
//
// What the Desktop app's usage view showed before it was removed (claude-code
// #102264, #102094's context ring) and the per-subagent status 2.1.323 took out
// (#109446): drawn from Claude Code's own context and limit figures, which
// `session.measure` hands the mod, and from `context-doctor mod usage`'s JSON
// (usagepane.ts) for what only the history holds. Everything here is a plain
// function of that state: drawing does no work of its own.

/** `mod usage`'s answer (usagepane.ts prints exactly this shape). */
export interface ModelUse { model: string; usd: number; tokens: number; requests: number }
export interface PeriodUse { key: "today" | "7d" | "30d"; label: string; usd: number; tokens: number; requests: number; models: ModelUse[] }
export interface HistoryUse {
  at: number;
  periods: PeriodUse[];
  unpriced?: number;
  /** `limits`' per-reset figures (F4): dollars per 1% of each window, of the current one or else the last with a figure. */
  limitFits?: Partial<Record<string, { usdPerPct: number; relSe?: number; current: boolean; resetsAt: number }>>;
  /** The latest move in that figure: before and after, after / before, when; `cause` "mix" when the model mix explains it (`model`: the one that grew), "both" when the limit moved beyond the mix. */
  limitMove?: { window: string; at: number; before: number; after: number; factor: number; cause?: "limit" | "mix" | "both" | "unclear"; model?: string };
  /** Weekly readings and no 5-hour ones: a plan without that window (Ultra). */
  noFiveHour?: boolean;
}
export interface LimitWindow { window: string; label: string; pct: number; at: number; resetsAt?: number; resetSince: boolean; perHour?: number; runsOutAt?: number; beforeReset?: boolean; usdPerPct?: number; relSe?: number; fitFromEarlier?: boolean; stale?: boolean }
export interface AgentUse { id: string; model?: string; contextTokens?: number; window?: number; usd?: number; requests?: number }
export interface UsagePaneData { at: number; history?: HistoryUse; historyFrom?: "cache" | "measured"; historyMs?: number; limits: LimitWindow[]; agents: AgentUse[] }

/** What Claude Code said last (`session.measure`, or `$.session.usage()` when the pane opened). */
export interface LiveUsage {
  at: number;
  context?: { tokens?: number; window: number; percent?: number };
  rateLimits?: RateLimitLike[];
  model?: string;
}
export interface RateLimitLike { kind: string; percentUsed: number; resetsAt?: string }

/** A subagent as `$.agent.list()` names it (the fields the pane reads). */
export interface AgentLike { id: string; type?: string; description?: string; status?: string; name?: string }

/** The agent statuses that count as running: started and not settled. */
export const RUNNING = new Set(["pending", "running", "waiting"]);

/** "claude-opus-5-5" → "Opus 5.5", "claude-haiku-4-5-20251001" → "Haiku 4.5"; anything else as it is. */
export function shortModel(id: string | undefined): string {
  if (!id) return "unknown model";
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] !== undefined ? `.${m[3]}` : ""}${m[4] ? " (1M)" : ""}`;
}

/** A bar of `width` cells, filled to `pct`: "██████░░░░". */
export function bar(pct: number, width = 16): string {
  const w = Math.max(4, Math.min(40, Math.round(width)));
  const p = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  const full = Math.round((p / 100) * w);
  return "█".repeat(full) + "░".repeat(w - full);
}

/** "41%", "0.4%", "100%". */
export function pctText(pct: number): string {
  if (!Number.isFinite(pct)) return "?%";
  return pct > 0 && pct < 1 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

/** The context ring, for the surfaces that draw `Svg`: a circle filled to `pct`, the percent in its middle. */
export function ringSvg(pct: number, size = 64): string {
  const p = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  const r = 26, c = 2 * Math.PI * r;
  const dash = ((p / 100) * c).toFixed(2);
  // Near the window's end Claude Code compacts soon: amber past 80%, red past 95%.
  const color = p >= 95 ? "#d64545" : p >= 80 ? "#d99a1e" : "#4a7bd0";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">`
    + `<circle cx="32" cy="32" r="${r}" fill="none" stroke="#8884" stroke-width="7"/>`
    + `<circle cx="32" cy="32" r="${r}" fill="none" stroke="${color}" stroke-width="7" stroke-linecap="round" stroke-dasharray="${dash} ${c.toFixed(2)}" transform="rotate(-90 32 32)"/>`
    + `<text x="32" y="37" text-anchor="middle" font-family="system-ui, sans-serif" font-size="15" fill="currentColor">${pctText(p)}</text>`
    + `</svg>`;
}

export interface UsageView {
  /** The context ring: its percent and its words. */
  context: { pct?: number; text: string };
  /** How long the prompt cache stays warm, and the next message's price now and after (cacheLine). */
  cache?: string;
  limits: Array<{ key: string; label: string; pct: number; text: string; sub?: string }>;
  limitsNote?: string;
  /** One line per period: "Today $42.10 · 3.1M tokens". */
  periods: Array<{ key: string; text: string }>;
  /** The chosen period, by model. */
  period?: { key: string; label: string; rows: Array<{ model: string; text: string }> };
  historyNote?: string;
  agents: Array<{ key: string; head: string; text: string }>;
  agentsNote?: string;
  /** For a minimized pane (the Desktop app's widget): one line. */
  glance: string;
  footer: string;
}

export interface UsageViewInput {
  data?: UsagePaneData;
  live?: LiveUsage;
  /** `$.agent.list()`'s rows; undefined when this Claude Code has no such call. */
  agents?: AgentLike[];
  /** Which period the by-model rows are for. */
  period?: PeriodUse["key"];
  loading?: boolean;
  error?: string;
  now: number;
  /** `mod measure`'s figures after the last turn (the cache clock, the re-write's price), and keep-warm's last ping. */
  band?: BandData;
  lastPingAt?: number;
}

/**
 * The usage pane's cache line (ROADMAP H5): how long the prompt cache stays
 * warm and what the next message costs if sent now against after it
 * expires. The clock is the transcript's last reply (`lastReplyAt`), or
 * keep-warm's last ping when later, plus the lifetime that reply wrote
 * (`ttlMs`: an hour when its `usage.cache_creation.ephemeral_1h_input_tokens`
 * is above 0, else 5 minutes; coldresume.ts). From Claude Code 2.1.333 its
 * own `promptCache.expiresAt` and `ttl` replace that guess (cacheExpiry), a
 * later ping still counting. The prices are `mod measure`'s
 * (a cache read of the context now, a write of it after), scaled to Claude
 * Code's own context figure when it has one. Shown only in the pane, which
 * the person opens: never the band.
 */
export function cacheLine(d: BandData | undefined, live: LiveUsage | undefined, now: number, lastPingAt?: number): string | undefined {
  if (!d || d.lastReplyAt === undefined || d.ttlMs === undefined || d.tokens === undefined || !(d.tokens > 0)) return undefined;
  const ctx = live?.context?.tokens;
  const t = ctx !== undefined && Number.isFinite(ctx) && ctx > 0 ? ctx : d.tokens;
  const scale = t / d.tokens;
  const nowUsd = d.perMessageUsd !== undefined ? d.perMessageUsd * scale : undefined;
  const coldUsd = d.rewriteUsd !== undefined ? d.rewriteUsd * scale : undefined;
  const expiresAt = Math.max(cacheExpiry(d)!, (lastPingAt ?? 0) + d.ttlMs);
  if (now < expiresAt) {
    const left = duration(expiresAt - now);
    return nowUsd !== undefined && coldUsd !== undefined
      ? `Cache warm for ${left}. Your next message: ${about(nowUsd)} now, ${about(coldUsd)} after it expires.`
      : `Cache warm for ${left}. After that, your next message re-sends the ${tokens(t)}-token chat at full price.`;
  }
  return `Cache expired ${duration(now - expiresAt)} ago. Your next message re-sends the ${tokens(t)}-token chat at full price${coldUsd !== undefined ? `: ${about(coldUsd)}` : ""}.`;
}

/** The limit windows to show: the ledger's, each overlaid by Claude Code's own newer reading; a window only Claude Code has, from it alone. */
export function mergeLimits(ledger: LimitWindow[], live: LiveUsage | undefined): LimitWindow[] {
  const out = ledger.map((w) => ({ ...w }));
  for (const r of live?.rateLimits ?? []) {
    if ((r.kind !== "five_hour" && r.kind !== "seven_day") || typeof r.percentUsed !== "number" || !Number.isFinite(r.percentUsed)) continue;
    const reset = typeof r.resetsAt === "string" ? Date.parse(r.resetsAt) : NaN;
    const w = out.find((x) => x.window === r.kind);
    if (w) {
      if (live!.at >= w.at) {
        w.pct = r.percentUsed;
        w.at = live!.at;
        if (Number.isFinite(reset)) w.resetsAt = reset;
        w.resetSince = false;
        w.stale = false;
      }
    } else {
      out.push({ window: r.kind, label: r.kind === "five_hour" ? "5-hour" : "Weekly", pct: r.percentUsed, at: live!.at, resetSince: false, ...(Number.isFinite(reset) ? { resetsAt: reset } : {}) });
    }
  }
  return out.sort((a, b) => (a.window === "five_hour" ? 0 : 1) - (b.window === "five_hour" ? 0 : 1));
}

const per = (n: number) => (n >= 10 ? Math.round(n).toString() : n.toFixed(1));

/** Everything the usage pane says, as words; register.ts lays it out. */
export function usageView(v: UsageViewInput): UsageView {
  const { data, live, now } = v;
  // The context ring: Claude Code's own figure.
  const ctx = live?.context;
  const pct = ctx?.tokens !== undefined && ctx.window > 0 ? (ctx.percent ?? (ctx.tokens / ctx.window) * 100) : undefined;
  const context = pct !== undefined
    ? { pct, text: `${tokens(ctx!.tokens!)} of ${tokens(ctx!.window)} tokens (${pctText(pct)})${live?.model ? ` · ${shortModel(live.model)}` : ""}` }
    : { text: "Measured after the session's first reply." };

  const limits = mergeLimits(data?.limits ?? [], live).map((w) => {
    if (w.resetSince) return { key: w.window, label: w.label, pct: 0, text: `reset since the last reading (${pctText(w.pct)} then)` };
    const parts: string[] = [];
    if (w.resetsAt !== undefined && w.resetsAt > now) parts.push(`resets in ${duration(w.resetsAt - now)}`);
    if (w.stale) parts.push(`read ${duration(now - w.at)} ago, no pace from it`);
    else if (w.perHour !== undefined && w.perHour > 0) {
      const outIn = w.runsOutAt !== undefined && w.runsOutAt > now ? `, runs out in ${duration(w.runsOutAt - now)}${w.beforeReset ? " (before the reset)" : ""}` : "";
      parts.push(`+${per(w.perHour)}% an hour lately${outIn}`);
    }
    const subs: string[] = [];
    if (w.usdPerPct !== undefined) subs.push(`≈ ${money(w.usdPerPct)} of list-price use per 1%${w.relSe !== undefined ? ` (±${Math.round(w.relSe * 100)}%)` : ""}, ${w.fitFromEarlier ? "in the last window with enough readings" : "this window"}`);
    const mv = data?.history?.limitMove;
    if (mv && mv.window === w.window && mv.at <= now) {
      const why = mv.cause === "mix" ? `: your model mix (more ${shortModel(mv.model)}), not the limit` : mv.cause === "both" ? `, partly your model mix (more ${shortModel(mv.model)})` : "";
      subs.push(`1% moved from ${money(mv.before)} to ${money(mv.after)} ${duration(now - mv.at)} ago (${mv.factor < 1 ? `${per(1 / mv.factor)}x less use per 1%` : `${per(mv.factor)}x more use per 1%`}${why})`);
    }
    return { key: w.window, label: w.label, pct: w.pct, text: `${pctText(w.pct)}${parts.length ? ` · ${parts.join(" · ")}` : ""}`, ...(subs.length ? { sub: subs.join("; ") } : {}) };
  });
  // A plan with no 5-hour window (Ultra): `limits` says so from the ledger (F4); with no history yet, the windows Claude Code reported say it.
  const noFive = data?.history?.noFiveHour ?? (limits.length > 0 && !limits.some((l) => l.key === "five_hour"));
  const limitsNote = limits.length
    ? noFive && !limits.some((l) => l.key === "five_hour") ? "No 5-hour window on this plan (Ultra has none): the weekly limit only." : undefined
    : data || live ? "No limit readings yet: Claude Code reports the windows on a Pro, Max or Ultra sign-in, after the first reply." : undefined;

  const hist = data?.history;
  const periods = (hist?.periods ?? []).map((p) => ({ key: p.key, text: `${p.label} ${money(p.usd)} · ${tokens(p.tokens)} tokens` }));
  const chosen = hist?.periods.find((p) => p.key === (v.period ?? "today")) ?? hist?.periods[0];
  const period = chosen
    ? {
        key: chosen.key,
        label: chosen.label,
        rows: chosen.models.length
          ? chosen.models.map((m) => ({ model: /^\d+ other models?$/.test(m.model) ? m.model : shortModel(m.model), text: `${money(m.usd)} · ${tokens(m.tokens)} tokens · ${m.requests.toLocaleString("en-US")} request${m.requests === 1 ? "" : "s"}` }))
          : [{ model: "", text: "Nothing in Claude Code in this period." }],
      }
    : undefined;
  const historyNote = hist?.unpriced ? `${hist.unpriced} request${hist.unpriced === 1 ? "" : "s"} on a model with no list price, counted at $0.` : undefined;

  const running = v.agents?.filter((a) => !a.status || RUNNING.has(a.status));
  const byId = new Map((data?.agents ?? []).map((a) => [a.id, a] as const));
  const agents = (running ?? []).map((a) => {
    const u = byId.get(a.id);
    const bits: string[] = [];
    if (u?.model) bits.push(shortModel(u.model));
    if (u?.contextTokens !== undefined) bits.push(`context ${tokens(u.contextTokens)}${u.window ? ` of ${tokens(u.window)}` : ""}`);
    if (u?.usd !== undefined) bits.push(`${money(u.usd)} so far`);
    if (!u) bits.push("measuring…");
    else if (!bits.length) bits.push("no request yet");
    const what = (a.description ?? a.name ?? "").trim();
    return { key: a.id, head: `${a.type ?? "agent"}${what ? `: ${what.length > 60 ? what.slice(0, 59) + "…" : what}` : ""}${a.status && a.status !== "running" ? ` (${a.status})` : ""}`, text: bits.join(" · ") };
  });
  const agentsNote = v.agents === undefined ? "This Claude Code does not list subagents to mods." : agents.length ? undefined : "No subagents running.";

  const today = hist?.periods.find((p) => p.key === "today");
  const week = limits.find((l) => l.key === "seven_day");
  const glance = [pct !== undefined ? `context ${pctText(pct)}` : "", today ? `today ${money(today.usd)}` : "", week ? `weekly ${pctText(week.pct)}` : "", agents.length ? `${agents.length} subagent${agents.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ") || "context-doctor usage";

  const footer = v.error
    ? v.error
    : v.loading && !hist
      ? "Measuring your last 30 days…"
      : hist
        ? `Dollars at list price, as context-doctor spend prices them; measured ${now - hist.at < MIN ? "just now" : `${duration(now - hist.at)} ago`}${v.loading ? ", measuring again…" : ""}.`
        : "";
  const cache = cacheLine(v.band, live, now, v.lastPingAt);
  return { context, ...(cache ? { cache } : {}), limits, ...(limitsNote ? { limitsNote } : {}), periods, ...(period ? { period } : {}), ...(historyNote ? { historyNote } : {}), agents, ...(agentsNote ? { agentsNote } : {}), glance, footer };
}

/** The pane as lines of text: the command's answer where no surface draws the pane (`claude -p`, a headless host). */
export function usageText(view: UsageView): string {
  const lines = [`context-doctor usage: ${view.glance}`, `Context: ${view.context.text}`, ...(view.cache ? [view.cache] : [])];
  for (const l of view.limits) lines.push(`${l.label} limit: ${l.text}${l.sub ? ` (${l.sub})` : ""}`);
  if (view.limitsNote) lines.push(view.limitsNote);
  if (view.periods.length) lines.push(`Claude Code: ${view.periods.map((p) => p.text).join(" · ")}`);
  for (const r of view.period?.rows ?? []) lines.push(`  ${view.period!.label}, ${r.model ? `${r.model}: ` : ""}${r.text}`);
  for (const a of view.agents) lines.push(`Subagent ${a.head}: ${a.text}`);
  if (view.agentsNote) lines.push(view.agentsNote);
  if (view.footer) lines.push(view.footer);
  return lines.join("\n");
}

/** How often the pane asks `mod usage` again: the history (cached by the CLI for as long) and the subagents while any runs. */
export const USAGE_HISTORY_EVERY_MS = 5 * MIN;
export const USAGE_AGENTS_EVERY_MS = 30_000;

/**
 * Whether the pane asks `mod usage` now, and for what. Never while closed or
 * while a run is in flight; the history at most every 5 minutes; the
 * subagents and the limits every 30 s while a subagent runs or after a turn
 * moved them. Nothing on a draw: drawing only reads.
 */
export function usageDue(s: { open: boolean; loading: boolean; lastAt?: number; historyAt?: number; measuredAt?: number; agentsRunning: number }, now: number): false | { history: boolean } {
  if (!s.open || s.loading) return false;
  if (s.lastAt === undefined || s.historyAt === undefined || now - s.historyAt >= USAGE_HISTORY_EVERY_MS) return { history: true };
  if (now - s.lastAt < USAGE_AGENTS_EVERY_MS) return false;
  if (s.agentsRunning > 0 || (s.measuredAt !== undefined && s.measuredAt > s.lastAt)) return { history: false };
  return false;
}

/** The command the pane runs: the CLI's own. */
export function usageArgv(node: string, cli: string): string[] {
  return [node, cli, "mod", "usage"];
}

/** Parse `mod usage`'s output; undefined when it is not one. */
export function parseUsage(stdout: string): UsagePaneData | undefined {
  try {
    const j = JSON.parse(stdout);
    if (!j || typeof j !== "object" || typeof j.at !== "number" || !Array.isArray(j.limits) || !Array.isArray(j.agents)) return undefined;
    return j as UsagePaneData;
  } catch {
    return undefined;
  }
}

// -- The Desktop app's own MCP tools behind tool search (fix's desktop-tools-defer) ------

/**
 * The variable `fix --apply desktop-tools-defer` writes to ~/.claude/settings.json's
 * `env`: the MCP servers whose tools the mod answers `isDeferred: true` for at
 * `tool.describe`. Unset (the default, and after `fix undo`), the mod moves nothing.
 * register.ts spells the name again as a literal: Claude Code reads the
 * variables a module reads off its source.
 */
export const DEFER_APP_TOOLS_ENV = "CONTEXT_DOCTOR_DEFER_MCP";

/**
 * The Desktop app's own servers `fix` offers to defer: in-process (`sdk`)
 * servers no MCP setting reaches, whose tools go whole into every Desktop
 * session and subagent start. On the author's 30 days (ROADMAP, Research
 * 2026-11-20) they cost $88.63 of starts, and most sessions never called them.
 */
export const APP_TOOL_SERVERS: readonly string[] = ["Claude_Browser", "ccd_session", "visualize", "terminal"];

/** Kept in front whatever the variable says: the app's turn tool, called in most sessions (31 of 61 on the author's). */
export const KEEP_APP_SERVERS: readonly string[] = ["ccd_turn"];

/** The servers the variable names (comma or space separated), less the ones always kept, each once. */
export function deferredServers(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const n of (raw ?? "").split(/[\s,]+/)) {
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(n) || KEEP_APP_SERVERS.includes(n) || out.includes(n)) continue;
    out.push(n);
  }
  return out;
}

/** What `tool.describe` hands a hook (Claude Code 2.1.326+'s declarations: ToolDescribeInput, ToolMcpServer). */
export interface DescribeInput {
  tool: string;
  description: string;
  isDeferred?: true;
  mcpServer?: { type: string; origin?: string; connectorId?: string };
}

/**
 * Whether the mod moves this tool behind ToolSearch: an MCP tool
 * (`mcp__<server>__<tool>`) of a server the variable names, that the engine
 * would send whole. Never on an engine without `mcpServer` on the input
 * (older than 2.1.326, which cannot place a tool from a hook either), never
 * a tool already behind ToolSearch (its second, loaded description among
 * them), never one of the servers always kept.
 */
export function shouldDefer(e: DescribeInput, servers: readonly string[]): boolean {
  if (!e || typeof e.tool !== "string" || !e.mcpServer || typeof e.mcpServer !== "object" || e.isDeferred === true) return false;
  return servers.some((n) => !KEEP_APP_SERVERS.includes(n) && e.tool.startsWith(`mcp__${n}__`));
}

// -- Which servers the engine hands the mod (H3: the tools ledger) -----------------------

/** `mcp__<server>__<tool>`'s server, or undefined for any other name. */
export function mcpServerOf(tool: string): string | undefined {
  const m = /^mcp__(.+?)__./.exec(typeof tool === "string" ? tool : "");
  return m && /^[A-Za-z0-9_.-]{1,80}$/.test(m[1]) ? m[1] : undefined;
}

/** One server's tools as `tool.describe` showed them this session: each tool once, at its first description. */
export interface SeenServer { type: string; tools: Set<string>; deferred: number; moved: number }

/**
 * What `mod measure` keeps per server (apptools.ts reads the same shape).
 * `deferred` and `moved` count tools (ROADMAP L4): Claude Code keeps most of
 * a server's tools behind tool search one by one and sends a few whole (on
 * the author's Dec 4 Desktop session claude-artifacts 7 of 41), so the two
 * flags alone, true only when every tool is, called that server "sent whole".
 */
export interface SeenServerLine { server: string; type: string; tools: number; deferred: number; moved: number; deferredByHost: boolean; movedByUs: boolean }

/**
 * Note one description: its server, its transport, whether the engine
 * already had it behind tool search and whether the mod moved it. Only an
 * MCP tool with `mcpServer` (2.1.326+) counts; a tool seen again (its
 * loaded description, after tool search found it) is not counted twice.
 */
export function noteDescribe(seen: Map<string, SeenServer>, e: DescribeInput, moved: boolean): void {
  if (!e || !e.mcpServer || typeof e.mcpServer !== "object") return;
  const server = mcpServerOf(e.tool);
  if (!server) return;
  const type = typeof e.mcpServer.type === "string" && /^[a-z-]{1,20}$/.test(e.mcpServer.type) ? e.mcpServer.type : "unknown";
  let s = seen.get(server);
  if (!s) {
    // A runaway list (hundreds of servers) is not worth keeping whole.
    if (seen.size >= 60) return;
    s = { type, tools: new Set(), deferred: 0, moved: 0 };
    seen.set(server, s);
  }
  if (s.tools.has(e.tool)) return;
  s.tools.add(e.tool);
  if (e.isDeferred === true) s.deferred++;
  if (moved) s.moved++;
}

/** The servers as `mod measure` takes them, sorted by name: what changes the ledger line. */
export function seenServers(seen: Map<string, SeenServer>): SeenServerLine[] {
  return [...seen.entries()]
    .map(([server, s]) => ({ server, type: s.type, tools: s.tools.size, deferred: s.deferred, moved: s.moved, deferredByHost: s.tools.size > 0 && s.deferred === s.tools.size, movedByUs: s.moved > 0 }))
    .sort((a, b) => (a.server < b.server ? -1 : a.server > b.server ? 1 : 0));
}
