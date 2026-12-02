/**
 * Claude Code's own cost beside ours.
 *
 * Every Claude Code transcript carries `cost-state` rows: Claude Code's
 * running total for the session (`totalCostUSD`, what /cost shows), and per
 * model the tokens and dollars it counted (`modelUsage`). It writes one at
 * points through a session and restores it on resume (one `startTime` per
 * session, the total never falls: all 567 rows of the author's 79 sessions
 * that have one). It counts every request its process made for the session,
 * subagents included, and also what no transcript row records: a
 * compaction's own request (which context-doctor estimates, compactcost.ts),
 * the small requests it makes on its own (titles and the like, on a Haiku),
 * web searches at their fee, and from Claude Code 2.1.325 other mods' own
 * model calls. A session Claude Code carried into a new one hands the new
 * one its start and its total (continuedSessions): the new session is
 * compared from where the old one's record ends, the old total left out.
 *
 * So it is the check ROADMAP K2 waited on the mod for, read from what is
 * already on disk: per session, its last `cost-state` against our price of
 * the same requests (the session's transcript and its subagents', from the
 * session's start to the last reply before that row). The gap is taken
 * apart, per model, with Claude Code's own token counts:
 *  - models it counted that no transcript row has (its side requests);
 *  - on the models both count, its tokens beyond ours, at our prices
 *    (requests the transcripts keep no usage for: compactions past our
 *    estimate of them, retries);
 *  - what is left is price: its dollars against ours for its own tokens
 *    (its price table, fast mode, a long prompt's tier, contracted rates).
 * The mod's ledger (modmeasure.ts) stays for what it measures live; this is
 * the comparison `spend`, `session` and `doctor` show.
 */

import { readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { requestCost, type RecordedUsage } from "./pricing.js";
import { realModel } from "./tokens.js";
import { rowsOf, type Extractor } from "./scan.js";
import { USAGE_ROWS } from "./limits.js";
import type { SpendItem } from "./spend.js";
import { subagentFiles } from "./subagents.js";
import { SUGGESTION_PROMPT_TOKENS, suggestionCost } from "./sidecost.js";

/** What one model's line of a `cost-state` holds, as numbers. */
export interface CcModel {
  usd: number;
  input: number;
  output: number;
  read: number;
  write: number;
  /** The writes by lifetime (`cacheCreationEphemeral1hInputTokens`, `...5m...`): both 0 where Claude Code did not split them (before ~2.1.317). */
  write1h: number;
  write5m: number;
  searches: number;
}

/** A `cost-state` row as the usage scan keeps it (scan.ts: numbers and model names only). */
export interface CostStateRecord {
  type: "cost-state";
  usd: number;
  /** The session's start (ms), restored with the total on resume. */
  start?: number;
  models: Record<string, CcModel>;
  /** Claude Code said some model's cost was unknown to it (`hasUnknownModelCost`). */
  unknown?: true;
  /** The Claude Code version of the replies before it. */
  version?: string;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** A `cost-state` row, kept as numbers; undefined when it is not one. */
export function costStateRecord(e: any, version?: string): CostStateRecord | undefined {
  if (e?.type !== "cost-state" || typeof e.totalCostUSD !== "number" || !Number.isFinite(e.totalCostUSD)) return undefined;
  const models: Record<string, CcModel> = {};
  const mu = e.modelUsage && typeof e.modelUsage === "object" && !Array.isArray(e.modelUsage) ? e.modelUsage : {};
  for (const [m, v] of Object.entries(mu).slice(0, 40)) {
    if (!v || typeof v !== "object") continue;
    const u = v as Record<string, unknown>;
    models[m.slice(0, 100)] = {
      usd: num(u.costUSD), input: num(u.inputTokens), output: num(u.outputTokens), read: num(u.cacheReadInputTokens), write: num(u.cacheCreationInputTokens),
      write1h: num(u.cacheCreationEphemeral1hInputTokens), write5m: num(u.cacheCreationEphemeral5mInputTokens), searches: num(u.webSearchRequests),
    };
  }
  return {
    type: "cost-state", usd: Math.max(0, e.totalCostUSD), ...(num(e.startTime) ? { start: e.startTime } : {}), models,
    ...(e.hasUnknownModelCost === true ? { unknown: true as const } : {}), ...(version ? { version } : {}),
  };
}

/**
 * A request Claude Code sent, the model declined (a refusal), and Claude
 * Code sent again on another model (`model_refusal_fallback`): billed, and
 * no row records its usage. Kept by the usage scan as its model and time.
 */
export function refusalRecord(e: any): { type: "refusal"; model: string; timestamp?: string } | undefined {
  if (e?.type !== "system" || e.subtype !== "model_refusal_fallback" || typeof e.originalModel !== "string") return undefined;
  return { type: "refusal", model: e.originalModel.slice(0, 100), ...(typeof e.timestamp === "string" ? { timestamp: e.timestamp } : {}) };
}

/** A transcript's last `cost-state`, the time of the last reply before it (what it covers), its first `cost-state` (`firstCs`), and the declined requests before the last, by model. */
export function lastCostState(rows: unknown[]): { cs: CostStateRecord; to: number; first?: number; firstCs: CostStateRecord; declined: Record<string, number> } | undefined {
  let cs: CostStateRecord | undefined, firstCs: CostStateRecord | undefined, to = NaN, last = NaN, first: number | undefined;
  let declined: Record<string, number> = {}, pending: Record<string, number> = {};
  for (const r of rows as Array<Record<string, any>>) {
    if (r?.type === "cost-state") {
      cs = r as CostStateRecord;
      firstCs ??= cs;
      to = last;
      for (const [m, n] of Object.entries(pending)) declined[m] = (declined[m] ?? 0) + n;
      pending = {};
      continue;
    }
    if (r?.type === "refusal") { pending[r.model] = (pending[r.model] ?? 0) + 1; continue; }
    if (r?.type !== "assistant") continue;
    const ts = Date.parse(String(r.timestamp ?? ""));
    if (!Number.isFinite(ts)) continue;
    last = ts;
    if (first === undefined) first = ts;
  }
  return cs && firstCs && Number.isFinite(to) ? { cs, to, ...(first !== undefined ? { first } : {}), firstCs, declined } : undefined;
}

/**
 * Which session continues which (ROADMAP K2). When Claude Code carries a
 * conversation into a new session (on the author's machine, the Desktop
 * app: the new transcript starts with a copy of the old one's rows since
 * its last compaction, the same row ids), it restores the old session's
 * cost-state with it: the same `startTime`, and a first total that starts
 * from the old session's last. Compared on its own, the new session's
 * figure then holds the old one's whole cost a second time (on the author's
 * machine $219 of a $322 session, most of `doctor`'s -12% gap in 0.55.0).
 * Of the sessions given, by name: the one each continues. A session
 * continues another with the same start when that one's record ends first,
 * its last total is at most this one's first total (the largest such, so in
 * a chain the latest link), and this one has no reply of its own (`ownBefore`:
 * not a copy of that one's) before that one's record ends. That last test
 * keeps out sessions run side by side: on the author's machine agent runs
 * started together share a `startTime` to the millisecond, each with its own
 * total (its own requests, priced as ours to the cent), and the smaller
 * total is below the larger by chance.
 */
export function continuedSessions(
  recs: Array<{ session: string; start?: number; first: number; last: number; to: number }>,
  ownBefore: (later: string, earlier: string, at: number) => boolean = () => false,
): Map<string, string> {
  const byStart = new Map<number, typeof recs>();
  for (const r of recs) if (r.start !== undefined) (byStart.get(r.start) ?? byStart.set(r.start, []).get(r.start)!).push(r);
  const out = new Map<string, string>();
  for (const group of byStart.values()) {
    if (group.length < 2) continue;
    for (const r of group) {
      let best: (typeof recs)[number] | undefined;
      for (const e of group) {
        if (e === r || e.to >= r.to || e.last > r.first + 1e-9) continue;
        if (best && (e.last < best.last || (e.last === best.last && e.to <= best.to))) continue;
        if (ownBefore(r.session, e.session, e.to)) continue;
        best = e;
      }
      if (best) out.set(r.session, best.session);
    }
  }
  return out;
}

/** Whether `later`'s rows have a reply at or before `at` that is not one of `earlier`'s (by row id or the reply's message id). */
export function ownReplyBefore(later: unknown[], earlier: unknown[], at: number): boolean {
  let ids: Set<string> | undefined;
  for (const r of later as Array<Record<string, any>>) {
    if (r?.type !== "assistant") continue;
    const ts = Date.parse(String(r.timestamp ?? ""));
    if (!(ts <= at)) continue;
    if (!ids) {
      ids = new Set<string>();
      for (const e of earlier as Array<Record<string, any>>) {
        if (e?.type !== "assistant") continue;
        if (typeof e.uuid === "string") ids.add(e.uuid);
        if (typeof e.message?.id === "string") ids.add(e.message.id);
      }
    }
    if (!(typeof r.uuid === "string" && ids.has(r.uuid)) && !(typeof r.message?.id === "string" && ids.has(r.message.id))) return true;
  }
  return false;
}

/** A cost-state less the one it carried over (continuedSessions): its total and each model's line, never below zero. */
export function lessCarried(cs: CostStateRecord, carried: CostStateRecord): CostStateRecord {
  const models: Record<string, CcModel> = {};
  for (const [m, v] of Object.entries(cs.models)) {
    const c = carried.models[m];
    const line: CcModel = c
      ? {
        usd: Math.max(0, v.usd - c.usd), input: Math.max(0, v.input - c.input), output: Math.max(0, v.output - c.output), read: Math.max(0, v.read - c.read), write: Math.max(0, v.write - c.write),
        write1h: Math.max(0, v.write1h - c.write1h), write5m: Math.max(0, v.write5m - c.write5m), searches: Math.max(0, v.searches - c.searches),
      }
      : v;
    if (line.usd > 0 || line.input + line.output + line.read + line.write > 0) models[m] = line;
  }
  return { ...cs, usd: Math.max(0, cs.usd - carried.usd), models };
}

/** A transcript's titles, as the scan keeps them: each change of the one the user set (`custom-title`) or Claude Code wrote (`ai-title`). */
export const TITLE_ROWS: Extractor<{ last?: string }> = {
  id: "title.1",
  init: () => ({}),
  line(line, row, out, st) {
    if (!line.includes('"custom-title"') && !line.includes('"ai-title"')) return;
    let e: Record<string, any>;
    try { e = row(); } catch { return; }
    const t = e?.type === "custom-title" ? e.customTitle : e?.type === "ai-title" ? e.aiTitle : undefined;
    if (typeof t !== "string" || !t.trim()) return;
    const key = `${e.type}\n${t.trim().slice(0, 120)}`;
    if (st.last === key) return; // Claude Code writes the same title again on every turn
    st.last = key;
    out.push({ type: e.type, title: t.trim().slice(0, 120) });
  },
};

/** A transcript's title as Claude Code shows it: the last one the user set, else the last it wrote itself; undefined when none. */
export function sessionTitle(path: string): string | undefined {
  let rows: Array<{ type: string; title: string }>;
  try { rows = rowsOf(path, TITLE_ROWS); } catch { return undefined; }
  return rows.filter((r) => r.type === "custom-title").pop()?.title ?? rows.filter((r) => r.type === "ai-title").pop()?.title;
}

/** One model's two figures in a comparison. */
export interface ModelGap {
  model: string;
  /** Claude Code's dollars and tokens. */
  ccUsd: number;
  cc: { input: number; output: number; read: number; write: number; searches: number };
  /** Ours, on the same requests. */
  ourUsd: number;
  ours: { input: number; output: number; read: number; write: number; requests: number };
  /** Claude Code's tokens at our prices (atOurPrices): an estimate. */
  ccAtOurUsd: number;
  /** Requests on it that it declined and Claude Code sent again on another model (refusalRecord). */
  declined?: number;
}

/** One session: Claude Code's figure and ours, and where the gap comes from. */
export interface SessionGap {
  session: string;
  project?: string;
  /** What both cover: from the session's start to the last reply before Claude Code's last record. */
  from: number;
  to: number;
  ccUsd: number;
  ourUsd: number;
  /** Of ours: the compactions' own requests, which we estimate (no row records their usage). */
  compactionUsd: number;
  compactions: number;
  /**
   * The main-thread turns that ended where Claude Code may send a prompt
   * suggestion (sidecost.ts), and what one after each would cost: not in
   * ours, since whether it was sent is in no file (gapText takes the count
   * from Claude Code's own input tokens).
   */
  turnEnds?: { n: number; usd: number };
  /** Of ours: subagent replies whose rows never settled their output, estimated from their content (sidecost.ts). */
  unsettledUsd?: number;
  unsettled?: number;
  /** Requests that hung and Claude Code sent again (stalledRetries): billed when the API had begun them, and in no row. */
  stalled?: number;
  version?: string;
  unknown?: true;
  /**
   * The session it continues (continuedSessions): Claude Code's figure here
   * started from that one's total, which is taken out of `ccUsd` (and of
   * each model's line), and the span starts where that one's record ends.
   */
  continued?: { session: string; title?: string; usd: number };
  models: ModelGap[];
}

/** The gap taken apart: each part is Claude Code's figure less ours, so they add up to ccUsd - ourUsd. */
export interface GapParts {
  /** Models no transcript row has, of requests the model declined and Claude Code sent again elsewhere. */
  declinedUsd: number;
  declined: number;
  declinedModels: string[];
  /** Other models no transcript row has: Claude Code's own side requests (its web searches among them). */
  sideUsd: number;
  sideModels: string[];
  sideSearches: number;
  /** On the models both count: its tokens less ours, priced at ours. */
  tokensUsd: number;
  /** Its dollars against ours on its own tokens: price. */
  priceUsd: number;
}

/** The parts of the gap of one or more sessions (see GapParts). */
export function gapParts(sessions: SessionGap[]): GapParts {
  const p: GapParts = { declinedUsd: 0, declined: 0, declinedModels: [], sideUsd: 0, sideModels: [], sideSearches: 0, tokensUsd: 0, priceUsd: 0 };
  const add = (list: string[], m: string) => { if (!list.includes(m)) list.push(m); };
  for (const s of sessions) {
    for (const m of s.models) {
      if (m.ours.requests === 0 && m.declined) {
        p.declinedUsd += m.ccUsd; p.declined += m.declined; add(p.declinedModels, m.model);
      } else if (m.ours.requests === 0) {
        p.sideUsd += m.ccUsd; p.sideSearches += m.cc.searches;
        if (m.ccUsd > 0) add(p.sideModels, m.model);
      } else {
        p.tokensUsd += m.ccAtOurUsd - m.ourUsd;
        p.priceUsd += m.ccUsd - m.ccAtOurUsd;
      }
    }
    // What its total holds beyond its models' lines (none seen): kept so the parts add up.
    p.priceUsd += s.ccUsd - s.models.reduce((n, m) => n + m.ccUsd, 0);
  }
  return p;
}

/**
 * A model line of Claude Code's priced at ours, as one request at `at`. The
 * tokens are a whole session's, not one prompt, so a long-prompt tier would
 * be misapplied: what it added is taken out. Writes Claude Code did not
 * split by lifetime (all of them before about 2.1.317, and in a session
 * resumed across that version the ones from before it: one of the author's
 * has 3.8M of 10.5M split) are priced at `writePerToken`, what ours cost
 * per token on the same model in the same session (each by its own
 * lifetime), else as 1-hour writes, Claude Code's main thread's.
 */
function atOurPrices(model: string, m: CcModel, at: number, writePerToken?: number): number {
  const w1h = Math.min(m.write, m.write1h), w5m = Math.min(m.write - w1h, m.write5m);
  const rest = m.write - w1h - w5m;
  const asOneHour = writePerToken === undefined ? rest : 0;
  const u: RecordedUsage = {
    input_tokens: m.input, output_tokens: m.output, cache_read_input_tokens: m.read, cache_creation_input_tokens: w1h + w5m + asOneHour,
    cache_creation: { ephemeral_1h_input_tokens: w1h + asOneHour, ephemeral_5m_input_tokens: w5m },
    server_tool_use: { web_search_requests: m.searches },
  };
  const c = requestCost(realModel(model), u, at);
  if (!c) return 0;
  return c.totalUsd - c.modifiers.longUsd + (writePerToken === undefined ? 0 : rest * writePerToken);
}

/** The turns of a main transcript's rows that ended where Claude Code may send a prompt suggestion, within [`from`, `to`], and their price (sidecost.ts). */
export function turnEnds(rows: unknown[], from: number, to: number): { n: number; usd: number } {
  let n = 0, usd = 0;
  for (const r of rows as Array<Record<string, any>>) {
    const ts = Date.parse(String(r?.timestamp ?? ""));
    if (!(ts >= from && ts <= to)) continue;
    const c = suggestionCost(r);
    if (c) { n++; usd += c.cost.totalUsd; }
  }
  return { n, usd };
}

/** A connection error that means the request never reached the API (not billed). */
const UNSENT = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)$/;
/** A request no reply answers, sent again unchanged this long after or later: it hung. */
export const HUNG_MS = 60_000;

/**
 * Requests that hung: Claude Code sent one (an `api-request` row, 2.1.308+),
 * no reply answers it, and Claude Code sent it again unchanged (a row whose
 * `base` is it, with no new messages) a minute or more later, with no error
 * between saying it never left the machine. On the author's machine they
 * come in runs while the network is down or the machine sleeps (a subagent
 * sent the same 380k-token prompt every ~16 minutes through a night), and
 * the two stretches between Claude Code's cost-state records that hold most
 * of them hold most of the gap: Claude Code bills a request the API had
 * begun, and no row records its usage. Which ones the API had begun is in
 * no file, so they are counted, not priced. Within [`from`, `to`].
 */
export function stalledRetries(files: string[], from: number, to: number): number {
  let n = 0;
  for (const f of files) {
    let rows: Array<Record<string, any>>;
    try { rows = rowsOf(f, USAGE_ROWS); } catch { continue; }
    const answered = new Set<string>();
    for (const r of rows) if (r?.type === "assistant" && typeof r.requestRef === "string") answered.add(r.requestRef);
    let pending: { id: string; at: number; unsent: boolean } | undefined;
    for (const r of rows) {
      if (r?.type === "system" && r.subtype === "api_error") { if (pending && UNSENT.test(String(r.code ?? ""))) pending.unsent = true; continue; }
      if (r?.type !== "api-request") continue;
      const at = Date.parse(String(r.timestamp ?? ""));
      if (pending && r.base === pending.id && r.t === 0 && !pending.unsent && at - pending.at >= HUNG_MS && pending.at >= from && pending.at <= to) n++;
      pending = typeof r.id === "string" && !answered.has(r.id) && Number.isFinite(at) ? { id: r.id, at, unsent: false } : undefined;
    }
  }
  return n;
}

/**
 * The comparison for the sessions among `tops` whose Claude Code record and
 * our requests both fall inside [`since`, `until`]: `items` are spend's
 * Claude Code items (each request once, its session the transcript's name).
 * A session whose last record starts after its first reply (a record that
 * restarted on resume) is compared from where the record starts. A session
 * that continues another of `tops` (continuedSessions) is compared from
 * where that one's record ends, with that one's total taken out of its
 * figure; the requests its transcript repeats from that one (copies, which
 * spend counts once, in whichever transcript it read first) count for that
 * one.
 */
export function compareSessions(tops: string[], items: SpendItem[], since = -Infinity, until = Infinity): SessionGap[] {
  const bySession = new Map<string, SpendItem[]>();
  for (const it of items) if (it.tool === "claude") (bySession.get(it.session) ?? bySession.set(it.session, []).get(it.session)!).push(it);
  const recs: Array<{ top: string; session: string; rec: NonNullable<ReturnType<typeof lastCostState>> }> = [];
  for (const top of tops) {
    let rec;
    try { rec = lastCostState(rowsOf(top, USAGE_ROWS)); } catch { continue; }
    if (rec) recs.push({ top, session: basename(top, ".jsonl"), rec });
  }
  const bySessionRec = new Map(recs.map((r) => [r.session, r]));
  const continues = continuedSessions(
    recs.map((r) => ({ session: r.session, start: r.rec.cs.start, first: r.rec.firstCs.usd, last: r.rec.cs.usd, to: r.rec.to })),
    (later, earlier, at) => {
      try { return ownReplyBefore(rowsOf(bySessionRec.get(later)!.top, USAGE_ROWS), rowsOf(bySessionRec.get(earlier)!.top, USAGE_ROWS), at); } catch { return true; }
    },
  );
  const out: SessionGap[] = [];
  for (const { top, session, rec } of recs) {
    const prev = continues.has(session) ? bySessionRec.get(continues.get(session)!) : undefined;
    // From its start, which Claude Code sets a second or so before the first reply; a record that
    // restarted later (a resume that did not restore it) covers only from its own start; a session
    // that continues another, from just after that one's record ends.
    const start = prev ? prev.rec.to + 1
      : rec.cs.start !== undefined && rec.first !== undefined && rec.cs.start > rec.first + 60_000 ? rec.cs.start : Math.min(rec.cs.start ?? Infinity, rec.first ?? rec.to);
    if (start < since || rec.to > until) continue;
    const lo = prev ? start : start - 1000;
    const mine = (bySession.get(session) ?? []).filter((it) => it.ts >= lo && it.ts <= rec.to);
    // The copies of this session's requests that a session continuing it holds, where spend counted them there.
    for (const [later, from] of continues) if (from === session) mine.push(...(bySession.get(later) ?? []).filter((it) => it.ts >= lo && it.ts <= rec.to));
    let cs = rec.cs, declined = rec.declined;
    if (prev) {
      cs = lessCarried(rec.cs, prev.rec.cs);
      declined = Object.fromEntries(Object.entries(rec.declined).map(([m, n]) => [m, n - (prev.rec.declined[m] ?? 0)]).filter(([, n]) => (n as number) > 0));
    }
    const g = sessionGap(session, cs, mine, start, rec.to, declined);
    if (prev) {
      const title = sessionTitle(prev.top);
      g.continued = { session: prev.session, ...(title ? { title } : {}), usd: prev.rec.cs.usd };
    }
    const stalled = stalledRetries([top, ...subagentFiles(top).map((f) => f.file)], lo, rec.to);
    if (stalled) g.stalled = stalled;
    const ends = turnEnds(rowsOf(top, USAGE_ROWS), lo, rec.to);
    if (ends.n) g.turnEnds = ends;
    out.push(g);
  }
  return out.sort((a, b) => b.ccUsd - a.ccUsd);
}

/**
 * The transcripts beside `top` (the same project folder) that may hold a
 * session it continues (continuedSessions): written to since its record's
 * start, and, where the file system keeps a creation time, created no later
 * than `top` (the earlier session began first). `session` passes them to
 * compareSessions with `top`, so one session's comparison says what it
 * continued too. None when `top`'s record has no start.
 */
export function continuationPeers(top: string): string[] {
  let rec;
  try { rec = lastCostState(rowsOf(top, USAGE_ROWS)); } catch { return []; }
  const start = rec?.cs.start;
  if (start === undefined) return [];
  const dir = dirname(top);
  let names: string[], born: number;
  try { names = readdirSync(dir); born = statSync(top).birthtimeMs; } catch { return []; }
  const out: string[] = [];
  for (const n of names) {
    if (!n.endsWith(".jsonl")) continue;
    const p = join(dir, n);
    if (p === top) continue;
    try {
      const st = statSync(p);
      if (!st.isFile() || st.mtimeMs < start) continue;
      if (born > 0 && st.birthtimeMs > born) continue;
    } catch { continue; }
    out.push(p);
  }
  return out;
}

/** One session's figures, from Claude Code's record and our items over the same span. */
export function sessionGap(session: string, cs: CostStateRecord, mine: SpendItem[], from: number, to: number, declined: Record<string, number> = {}): SessionGap {
  const models = new Map<string, ModelGap>();
  const line = (model: string) => models.get(model) ?? models.set(model, { model, ccUsd: 0, cc: { input: 0, output: 0, read: 0, write: 0, searches: 0 }, ourUsd: 0, ours: { input: 0, output: 0, read: 0, write: 0, requests: 0 }, ccAtOurUsd: 0 }).get(model)!;
  let compactionUsd = 0, compactions = 0, unsettledUsd = 0, unsettled = 0;
  const writeUsd = new Map<string, number>();
  for (const it of mine) {
    const g = line(it.model ?? "unknown");
    g.ourUsd += it.usd;
    g.ours.input += it.input; g.ours.output += it.output; g.ours.read += it.read; g.ours.write += it.write; g.ours.requests++;
    writeUsd.set(g.model, (writeUsd.get(g.model) ?? 0) + it.writeUsd);
    if (it.compaction) { compactionUsd += it.usd; compactions++; }
    if (it.unsettled && it.output > 0) { unsettledUsd += (it.outputUsd * it.unsettled) / it.output; unsettled++; }
  }
  for (const [model, m] of Object.entries(cs.models)) {
    const g = line(realModel(model) ?? model);
    g.ccUsd += m.usd;
    g.cc.input += m.input; g.cc.output += m.output; g.cc.read += m.read; g.cc.write += m.write; g.cc.searches += m.searches;
    g.ccAtOurUsd += atOurPrices(model, m, to, g.ours.write > 0 ? writeUsd.get(g.model)! / g.ours.write : undefined);
  }
  for (const [model, n] of Object.entries(declined)) {
    const g = models.get(realModel(model) ?? model);
    if (g) g.declined = (g.declined ?? 0) + n;
  }
  return {
    session, ...(mine[0]?.project ? { project: mine[0].project } : {}), from, to, ccUsd: cs.usd, ourUsd: mine.reduce((n, it) => n + it.usd, 0), compactionUsd, compactions,
    ...(unsettled ? { unsettledUsd, unsettled } : {}),
    ...(cs.version ? { version: cs.version } : {}), ...(cs.unknown ? { unknown: true as const } : {}),
    models: [...models.values()].sort((a, b) => b.ccUsd - a.ccUsd),
  };
}

/** The version that counts other mods' model calls in Claude Code's cost (CHANGELOG 2.1.325). */
export const MODS_COUNTED_FROM = "2.1.325";

/** a >= b, as dotted versions. */
export function versionAtLeast(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0), y = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return true;
}

const usd = (n: number) => (Math.abs(n) >= 100 ? `$${Math.round(n).toLocaleString("en-US")}` : `$${n.toFixed(2)}`);
const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
const more = (n: number) => `${usd(Math.abs(n))} ${n >= 0 ? "more" : "less"}`;
const list = (ms: string[]) => `${ms.slice(0, 2).join(", ")}${ms.length > 2 ? " and others" : ""}`;

/** Within this of Claude Code's figure is a match (ROADMAP K2, F1). */
export const CC_GAP_TARGET = 0.02;
/** Below this, Claude Code's figure for a session is too small for a percentage to mean anything. */
const MIN_COMPARE_USD = 0.5;

/**
 * Claude Code's prompt suggestions in the sessions compared: as many as its
 * input beyond ours on the session's models has room for (each adds its
 * ~506-token instruction), priced as the turn ends they may follow are on
 * average (sidecost.ts). An estimate: `doctor` names it as part of the gap,
 * `fix` prices turning them off with it. `turnEnds` is every turn end one
 * could have followed; `sessions` those that sent any.
 */
export function suggestionsInGap(sessions: SessionGap[]): { n: number; usd: number; turnEnds: number; sessions: number } {
  let n = 0, usd = 0, turnEnds = 0, withAny = 0;
  for (const s of sessions) {
    const ends = s.turnEnds;
    if (!ends?.n) continue;
    const room = Math.round(s.models.filter((m) => m.ours.requests > 0).reduce((t, m) => t + Math.max(0, m.cc.input - m.ours.input), 0) / SUGGESTION_PROMPT_TOKENS);
    const k = Math.min(ends.n, room);
    turnEnds += ends.n;
    if (k <= 0) continue;
    n += k; usd += (ends.usd * k) / ends.n; withAny++;
  }
  return { n, usd, turnEnds, sessions: withAny };
}

/** The sessions that continued another (continuedSessions), in words: what Claude Code carried into them, left out. Undefined when none. */
export function continuedText(sessions: SessionGap[]): string | undefined {
  const cont = sessions.filter((s) => s.continued);
  if (!cont.length) return undefined;
  const name = (c: NonNullable<SessionGap["continued"]>) => (c.title ? `"${c.title}" (${c.session.slice(0, 8)})` : c.session.slice(0, 8));
  const carried = cont.reduce((n, s) => n + s.continued!.usd, 0);
  return cont.length === 1
    ? `Session ${cont[0].session.slice(0, 8)} continued from ${name(cont[0].continued!)}: Claude Code's figure for it started at that session's ${usd(carried)}, left out here so it is not counted twice`
    : `${cont.length} sessions continued from others (${list(cont.map((s) => name(s.continued!)))}): Claude Code's figures for them started at those sessions' totals, ${usd(carried)} in all, left out here so they are not counted twice`;
}

/** What the gap is made of, in words, largest part first: what Claude Code's figure holds more (or less) than ours, and why. */
export function gapText(sessions: SessionGap[]): string[] {
  const p = gapParts(sessions);
  const comp = sessions.reduce((n, s) => n + s.compactionUsd, 0), nComp = sessions.reduce((n, s) => n + s.compactions, 0);
  const parts: Array<[number, string]> = [];
  if (Math.abs(p.declinedUsd) >= 0.005) parts.push([p.declinedUsd, `Claude Code counts ${more(p.declinedUsd)} on ${list(p.declinedModels)}, requests it declined (${p.declined} refusal${p.declined === 1 ? "" : "s"} recorded) and Claude Code sent again on another model: no row records their usage`]);
  if (Math.abs(p.sideUsd) >= 0.005) parts.push([p.sideUsd, `Claude Code counts ${more(p.sideUsd)} on ${list(p.sideModels)}, its own side requests${p.sideSearches ? ` (${p.sideSearches} web search${p.sideSearches === 1 ? "" : "es"} among them)` : ""}: no transcript row records them`]);
  // Ours holds the compactions' own requests as estimates (no row records their usage): what its tokens say of them.
  const { n: nSug, usd: sug } = suggestionsInGap(sessions);
  const nUns = sessions.reduce((n, s) => n + (s.unsettled ?? 0), 0), uns = sessions.reduce((n, s) => n + (s.unsettledUsd ?? 0), 0);
  const stalled = sessions.reduce((n, s) => n + (s.stalled ?? 0), 0);
  const ests = [
    nComp ? `${nComp} compaction${nComp === 1 ? "'s" : "s'"} own request${nComp === 1 ? "" : "s"} (${usd(comp)})` : "",
    nUns ? `the output of ${nUns.toLocaleString("en-US")} subagent repl${nUns === 1 ? "y" : "ies"} whose rows never settled it (${usd(uns)})` : "",
  ].filter(Boolean);
  const compText = ests.length ? `${ests.length > 1 ? `${ests.slice(0, -1).join(", ")} and ${ests[ests.length - 1]}` : ests[0]}, which we estimate` : "";
  // Plain words first, the method in brackets: the owner read the old run-on sentence as noise.
  const sugText = nSug ? `; about ${nSug.toLocaleString("en-US")} of them prompt suggestions (the next message Claude Code offers after a turn; counted by the ${SUGGESTION_PROMPT_TOKENS} input tokens each adds), about ${usd(sug)}` : "";
  const hung = stalled ? `; ${stalled.toLocaleString("en-US")} request${stalled === 1 ? "" : "s"} hung and ${stalled === 1 ? "was" : "were"} sent again (most while the network was down): Claude Code bills one if the API had begun it, and no file says which` : "";
  if (Math.abs(p.tokensUsd) >= 0.005) {
    parts.push([p.tokensUsd, p.tokensUsd > 0
      ? `Claude Code counts ${more(p.tokensUsd)} for requests no transcript records${compText ? ` (beyond our ${compText})` : ""}${sugText}${hung}`
      : `Claude Code counts ${more(p.tokensUsd)} in tokens on the same models, at our prices: ${compText ? `our ${compText}, are above what it counted` : "requests we count that it does not"}`]);
  }
  if (Math.abs(p.priceUsd) >= 0.005) parts.push([p.priceUsd, `Its prices come to ${more(p.priceUsd)} than ours on its own tokens (its price table, fast mode, a long prompt's tier, contracted rates)`]);
  const lines = parts.sort((a, b) => Math.abs(b[0]) - Math.abs(a[0])).map(([, t]) => t);
  const cont = continuedText(sessions);
  if (cont) lines.push(cont);
  if (sessions.some((s) => versionAtLeast(s.version, MODS_COUNTED_FROM))) lines.push(`From Claude Code ${MODS_COUNTED_FROM} its figure also counts other mods' own model calls, in the parts above`);
  if (sessions.some((s) => s.unknown)) lines.push("Claude Code said it had no price for some model: its figure leaves that model out");
  return lines;
}

/** `spend`'s lines: Claude Code's figure beside ours on the sessions both cover; none when no session has a record in the window. */
export function renderComparison(sessions: SessionGap[]): string[] {
  if (!sessions.length) return [];
  const cc = sessions.reduce((n, s) => n + s.ccUsd, 0), ours = sessions.reduce((n, s) => n + s.ourUsd, 0);
  const n = sessions.length;
  const worth = sessions.filter((s) => s.ccUsd >= MIN_COMPARE_USD);
  const within = worth.filter((s) => Math.abs(s.ourUsd - s.ccUsd) <= CC_GAP_TARGET * s.ccUsd).length;
  const lines = [
    `Claude Code's own figure (its cost-state), ${n} session${n === 1 ? "" : "s"} wholly in the window: ${usd(cc)}; ours ${usd(ours)}${cc > 0 ? ` (${pct((ours - cc) / cc)})` : ""}`,
    ...(worth.length ? [`  ${within} of the ${worth.length} over ${usd(MIN_COMPARE_USD)} within ${CC_GAP_TARGET * 100}% of it (context-doctor session <file> shows one)`] : []),
  ];
  for (const t of gapText(sessions)) lines.push(`  ${t}`);
  return lines;
}

/** `session`'s lines for one session; none when its transcript has no record. */
export function renderSessionComparison(s: SessionGap | undefined): string[] {
  if (!s) return [];
  const lines = [`Claude Code's own figure for this session: ${usd(s.ccUsd)}; ours ${usd(s.ourUsd)}${s.ccUsd > 0 ? ` (${pct((s.ourUsd - s.ccUsd) / s.ccUsd)})` : ""}, to ${new Date(s.to).toISOString().slice(0, 16).replace("T", " ")} UTC (its last record)`];
  for (const t of gapText([s])) lines.push(`  ${t}`);
  return lines;
}

/** `doctor`'s check: how close our price is to Claude Code's own, session by session. Undefined when no session has a record worth comparing. */
export function comparisonCheck(sessions: SessionGap[], days: number): { label: string; status: "ok" | "warn"; detail: string } | undefined {
  const worth = sessions.filter((s) => s.ccUsd >= MIN_COMPARE_USD);
  if (!worth.length) return undefined;
  const label = "Our price vs Claude Code's own";
  const cc = worth.reduce((n, s) => n + s.ccUsd, 0), ours = worth.reduce((n, s) => n + s.ourUsd, 0);
  const gap = (ours - cc) / cc;
  const within = worth.filter((s) => Math.abs((s.ourUsd - s.ccUsd) / s.ccUsd) <= CC_GAP_TARGET).length;
  const cont = continuedText(worth);
  const head = `${usd(ours)} against Claude Code's ${usd(cc)} (${pct(gap)}) on ${worth.length} session${worth.length === 1 ? "" : "s"} of the last ${days} days (its cost-state records); ${within} within ${CC_GAP_TARGET * 100}%${cont ? `. ${cont}` : ""}`;
  if (Math.abs(gap) <= CC_GAP_TARGET) return { label, status: "ok", detail: head };
  // The biggest part only, and where the rest is: every part on one doctor line was a paragraph nobody could act on.
  const parts = gapText(worth).filter((t) => t !== cont);
  const rest = parts.length > 1 ? ` context-doctor spend lists the other ${parts.length - 1} part${parts.length === 2 ? "" : "s"}.` : "";
  return { label, status: "warn", detail: `${head}. Most of the gap: ${parts[0] ?? "not taken apart"}.${rest}` };
}

