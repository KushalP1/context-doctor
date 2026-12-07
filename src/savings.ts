/**
 * `context-doctor savings`: what autopilot would have saved on YOUR recent
 * Claude Code sessions, measured, not modelled.
 *
 * Each session is replayed request by request, twice: as it was sent, and as
 * autopilot (autoclear.ts, the shipped class) would have sent it. Both arms
 * are priced the way the prompt cache bills (reads at the model's cache-read
 * rate, writes at the session's own 5-minute/1-hour TTL mix, a cold cache
 * after an idle gap longer than the request's own TTL). The difference
 * between the arms is the saving. The baseline shown to the user is not an
 * estimate: it is the input the sessions were actually billed for, read from
 * the usage every transcript records, each request at its own model's price.
 */

import { basename, dirname } from "node:path";
import { AutoClearer, type AutoClearOptions } from "./autoclear.js";
import { addToSplit, coldResumeEvents, emptyIdleSplit, idleSplitText, limitAt, newerSince, type IdleSplit } from "./coldresume.js";
import { readClaudeReadings } from "./limits.js";
import { listSessions, replyCounter, isClaudeSession } from "./session.js";
import { rowsOf, type Extractor } from "./scan.js";
import { billedCost, CACHE_WRITE_1H, CACHE_WRITE_5M, cacheWriteSplit, rateCard, ratesAt, requestCost, writeMultiplier, type ModelPricing } from "./pricing.js";
import { priceBasis } from "./orgrates.js";
import { estimateTokens, formatTokens, realModel } from "./tokens.js";
import { withInvocation } from "./invocation.js";
import { sessionsLabel } from "./compactwindow.js";
import { projectFromDir } from "./spend.js";

/** System prompt and tool schemas: sent on every request, identical in both arms. */
const FIXED_TOKENS = 54_000;
const CLAUDE_CODE_TTL_MS = 3_600_000;

export interface SessionSavings {
  path: string;
  project: string;
  model?: string;
  requests: number;
  /**
   * Cache-weighted input actually billed (usage in the transcript), in
   * base-input-token units: reads at 0.1x, writes at 1.25x (5-minute TTL)
   * or 2x (1-hour TTL) as each request recorded them.
   */
  billedWeighted: number;
  billedUsd: number;
  /** Replay difference, in the same units. */
  savedWeighted: number;
  savedUsd: number;
  /** Raw input tokens autopilot would not have sent. */
  savedTokens: number;
  savedPct: number;
  /** Claude Code surface that ran the session ("cli", "claude-vscode", "claude-desktop", ...). */
  entrypoint?: string;
  /** Can a settings-file ANTHROPIC_BASE_URL route this surface through autopilot? */
  autopilotReachable: boolean;
  /** Returns to this session after the cache expired, and what /compact then would have saved. */
  coldResumes: number;
  coldResumeNetUsd: number;
  /** Of them, the ones Claude Code's own idle compaction would have taken (coldresume.ts idleCompactionCase). */
  coldResumeIdle?: IdleSplit;
}

/**
 * The desktop app runs Claude Code "host-orchestrated": it sets
 * ANTHROPIC_BASE_URL itself and drops the same key from settings files, so
 * the autopilot proxy cannot sit in front of it (checked in Claude Code
 * 2.1.284). Terminal and IDE sessions read settings normally.
 */
export function autopilotReaches(entrypoint?: string): boolean {
  return !(entrypoint ?? "").startsWith("claude-desktop");
}

export interface SavingsReport {
  days: number;
  /** Sessions with 10+ requests in the period: the ones replayed and counted. */
  sessions: SessionSavings[];
  /** Claude Code transcripts written in the period, replayed or not (the progress line's total). */
  transcripts: number;
  billedUsd: number;
  savedUsd: number;
  savedTokens: number;
  billedTokens: number;
  savedPct: number;
  worse: number;
  /** Autopilot's share in sessions it can actually reach. */
  reachableUsd: number;
  /** The tokens it would not have sent in those same sessions (`savedTokens` is every session's). Absent in a report saved before K6. */
  reachableTokens?: number;
  unreachableSessions: number;
  coldResumes: number;
  coldResumeNetUsd: number;
  /** Of them, the ones Claude Code's own idle compaction would have taken: its part, and (before 2.1.332) the part it takes after an update. */
  coldResumeIdle: IdleSplit;
}

type Msg = { role: string; content: Array<Record<string, unknown>> };

/** Without a price on file the arms still need relative weights: Claude's usual 10% read rate. */
const UNPRICED: ModelPricing = { inputPerM: 1, outputPerM: 5, cacheReadPerM: 0.1 };

/** What an arm needs from a clearer: autopilot's AutoClearer, or the simulated server-side rule (serverclear.ts). */
export interface ReplayClearer { apply(body: Record<string, unknown>, now: number): { firstChanged: number } }

/**
 * One arm of the replay: the history as sent, each request's prompt split
 * into what the cache would serve and what is written. `settleReplay` prices
 * them at each request's own model, writes at the session's TTL mix, known
 * once the whole transcript has been read. Plain data, so a replay can be
 * kept and resumed when its transcript grows (`saveArm`): an arm without a
 * clearer never looks back past its last message, so it keeps only that one
 * (`drop` counts the rest) and each message's size.
 */
interface Arm { model?: string; clear: ReplayClearer | null; msgs: Msg[]; drop: number; tok: number[]; total: number; prevLen: number }

const newArm = (model: string | undefined, clear: ReplayClearer | null): Arm => ({ ...(model !== undefined ? { model } : {}), clear, msgs: [], drop: 0, tok: [], total: 0, prevLen: 0 });
const sizeOf = (a: Arm, m: Msg) => estimateTokens(JSON.stringify(m), a.model);

function armPush(a: Arm, m: Msg): void {
  a.msgs.push(structuredClone(m));
  const k = sizeOf(a, m);
  a.tok.push(k);
  a.total += k;
  if (!a.clear && a.msgs.length > 1) { a.drop += a.msgs.length - 1; a.msgs = a.msgs.slice(-1); }
}

function armExtend(a: Arm, blocks: Array<Record<string, unknown>>): void {
  const i = a.msgs.length - 1;
  a.msgs[i].content.push(...structuredClone(blocks));
  const t = a.drop + i;
  a.total -= a.tok[t]; a.tok[t] = sizeOf(a, a.msgs[i]); a.total += a.tok[t];
}

/** One request: what the cache would have served (read), what is written, and the whole prompt. */
function armRequest(a: Arm, now: number, cold: boolean): ArmRequest {
  let first = -1;
  if (a.clear) {
    const body = { model: a.model, messages: a.msgs, system: [{ type: "text", text: "", cache_control: { type: "ephemeral", ttl: "1h" } }] };
    first = a.clear.apply(body as unknown as Record<string, unknown>, now).firstChanged;
  }
  const n = a.drop + a.msgs.length;
  if (first >= 0) for (let i = first; i < n; i++) { a.total -= a.tok[i]; a.tok[i] = sizeOf(a, a.msgs[i - a.drop]); a.total += a.tok[i]; }
  const k = cold ? 0 : Math.min(a.prevLen, first >= 0 ? first : a.prevLen);
  let read = 0;
  for (let i = 0; i < k; i++) read += a.tok[i];
  a.prevLen = n;
  return { read, write: a.total - read, total: a.total };
}

/** An arm as JSON (its clearer as AutoClearer.snapshot), and back. */
const saveArm = (a: Arm | null) => (a ? { ...a, clear: a.clear ? (a.clear as AutoClearer).snapshot() : null } : null);
const loadArm = (v: any, options: AutoClearOptions): Arm | null => (v ? { ...v, clear: v.clear ? AutoClearer.fromSnapshot(v.clear, options) : null } : null);

type ReplayRow =
  | { k: "r"; now: number; uuid?: string; pm?: string; bw: number; usd: number; raw: number; cold: boolean; b?: number[]; a?: number[]; f?: 1; g?: 1 }
  | { k: "s"; uuid?: string }
  | { k: "c" }
  | { k: "end"; model?: string; entrypoint?: string; w5: number; w1: number };

/** One arm's request, as the arm left it: tokens read from the cache, written, and the total sent. */
type ArmRequest = { read: number; write: number; total: number };

/**
 * The replay as an extractor. Resumable: its state (both arms, the clearer,
 * the counters) is plain data, kept beside the records for a transcript that
 * is still being written, so a run after Claude Code appended replays only
 * the new lines. Another clearer (`makeClearer`) is replayed afresh each time.
 */
function replayExtractor(id: string, options: AutoClearOptions, makeClearer: ((model?: string) => ReplayClearer) | undefined, replay: boolean): Extractor<any> {
  const clearer = (model?: string): ReplayClearer => (makeClearer ? makeClearer(model) : new AutoClearer(options));
  // Without the replay (autopilot already on: `fix` needs only the bill and
  // the cold returns) there are no arms, which is most of the time saved.
  const armOf = (m: string | undefined, c: ReplayClearer | null): Arm | null => (replay ? newArm(m, c) : null);
  type State = { model?: string; entrypoint?: string; lastId?: unknown; lastTs: number | null; writes5m: number; writes1h: number; ids: Set<string>; base: Arm | null; auto: Arm | null };
  const ex: Extractor<State> = {
    id,
    init: () => ({ lastTs: null, writes5m: 0, writes1h: 0, ids: new Set(), base: armOf(undefined, null), auto: armOf(undefined, replay ? clearer() : null) }),
    line(_raw, row, out, st) {
      let e: any;
      try { e = row(); } catch { return; }
      if (!e || e.isSidechain) return;
      if (!st.entrypoint && typeof e.entrypoint === "string") st.entrypoint = e.entrypoint;
      if (e.type === "system" && e.subtype === "compact_boundary") {
        // Compaction replaces the history in both arms alike: start fresh.
        out.push({ k: "c" });
        st.base = armOf(st.model, null);
        st.auto = armOf(st.model, replay ? clearer(st.model) : null);
        return;
      }
      if (e.type === "assistant" && e.message) {
        const m = e.message;
        // "<synthetic>" placeholders are not a model: a session that opened
        // with one was priced at nothing.
        st.model = st.model ?? realModel(m.model);
        const blocks = (Array.isArray(m.content) ? m.content : []).filter((b: any) => b?.type !== "thinking" && b?.type !== "redacted_thinking");
        if (m.id !== st.lastId) {
          st.lastId = m.id;
          const u = m.usage ?? {};
          const read = u.cache_read_input_tokens ?? 0, write = u.cache_creation_input_tokens ?? 0, fresh = u.input_tokens ?? 0;
          // A reply met earlier in this transcript is a repeat (replyCounter, within one file).
          let repeat = false;
          if (typeof m.id === "string") { repeat = st.ids.has(m.id); st.ids.add(m.id); }
          const uuid = typeof e.uuid === "string" ? e.uuid : undefined;
          if (!repeat && read + write + fresh > 0) {
            const now = Date.parse(e.timestamp) || 0;
            // Each request at its own model: a session that switched from a
            // $4 to a $10 model was priced at the first one throughout.
            const pm = realModel(m.model) ?? st.model;
            const ttl = cacheWriteSplit(u);
            st.writes5m += ttl.fiveMinute;
            st.writes1h += ttl.oneHour;
            const cold = st.lastTs === null || now - st.lastTs > CLAUDE_CODE_TTL_MS;
            const r: ReplayRow = {
              k: "r", now, cold,
              bw: fresh + read * 0.1 + ttl.fiveMinute * CACHE_WRITE_5M + ttl.oneHour * CACHE_WRITE_1H,
              // No time of its own (now is 0 then): priced as of now, as requestCost prices one.
              // With the iterations its usage leaves out (billedCost): an advisor's call, a declined attempt.
              usd: billedCost(pm, u, now || undefined)?.promptUsd ?? 0,
              raw: fresh + read + write,
            };
            // Only what is set: a record read back from the cache must equal this one.
            if (uuid !== undefined) r.uuid = uuid;
            if (pm !== undefined) r.pm = pm;
            // What bills the arms' requests as this one was (fast mode, US-only).
            if (u.speed === "fast") r.f = 1;
            if (u.inference_geo === "us") r.g = 1;
            if (st.base && st.auto) {
              const b = armRequest(st.base, now, cold), a = armRequest(st.auto, now, cold);
              Object.assign(r, { b: [b.read, b.write, b.total], a: [a.read, a.write, a.total] });
            }
            out.push(r);
            st.lastTs = now;
          } else if (!repeat) {
            out.push(uuid === undefined ? { k: "s" } : { k: "s", uuid });
          }
          if (st.base && st.auto) {
            armPush(st.base, { role: "assistant", content: blocks });
            armPush(st.auto, { role: "assistant", content: blocks });
          }
        } else if (st.base && st.auto) {
          armExtend(st.base, blocks);
          armExtend(st.auto, blocks);
        }
      } else if (e.type === "user" && e.message) {
        const c = e.message.content;
        const msg: Msg = { role: "user", content: Array.isArray(c) ? c : [{ type: "text", text: String(c ?? "") }] };
        if (st.base && st.auto) {
          armPush(st.base, msg);
          armPush(st.auto, msg);
        }
      }
    },
    end(out, st) {
      out.push({ k: "end", ...(st.model !== undefined ? { model: st.model } : {}), ...(st.entrypoint !== undefined ? { entrypoint: st.entrypoint } : {}), w5: st.writes5m, w1: st.writes1h });
    },
  };
  if (makeClearer) return { ...ex, resumable: false };
  return {
    ...ex,
    save: (st) => ({ ...st, ids: [...st.ids], base: saveArm(st.base), auto: saveArm(st.auto) }),
    load: (v: any) => ({ ...v, ids: new Set(v.ids), base: loadArm(v.base, options), auto: loadArm(v.auto, options) }),
  };
}

const REPLAY = replayExtractor("replay.5", {}, undefined, true);
const BILL = replayExtractor("bill.5", {}, undefined, false);
/** What `estimateSavings` reads from each transcript, with or without autopilot's replay (for `prescan`). */
export const savingsRows = (replay = true): Extractor<any> => (replay ? REPLAY : BILL);

/**
 * Replay one Claude Code transcript. Undefined when it holds too few requests
 * to mean anything. `runRows` is shared by every transcript of one report: a
 * forked session starts as a copy of its parent's history, which replays
 * here (it shapes the context) but was billed once, under the parent.
 * `coldRows` does the same for the cold-resume count, which reads the
 * transcript again after the replay has added its rows to `runRows`.
 */
export function replaySession(path: string, options: AutoClearOptions = {}, since = 0, runRows?: Set<string>, coldRows?: Set<string>, makeClearer?: (model?: string) => ReplayClearer, replay = true, limit?: (ts: number) => number | undefined): SessionSavings | undefined {
  // The default replay is kept between runs; another clearer or options are replayed afresh.
  const custom = makeClearer !== undefined || Object.keys(options).length > 0;
  const ex = custom ? replayExtractor(`replay.custom`, options, makeClearer ?? ((): ReplayClearer => new AutoClearer(options)), replay) : replay ? REPLAY : BILL;
  return settleReplay(path, custom ? rowsOf<ReplayRow>(path, ex, { keep: false }) : rowsOf<ReplayRow>(path, ex), since, runRows, coldRows, replay, limit);
}

/** The report's figures for one transcript from its replay records: the period and the forks applied. */
function settleReplay(path: string, rows: ReplayRow[], since: number, runRows: Set<string> | undefined, coldRows: Set<string> | undefined, replay: boolean, limit?: (ts: number) => number | undefined): SessionSavings | undefined {
  // A reply first met in an earlier transcript (a fork's copy) is a copy here.
  const sighting = (uuid: string | undefined): "new" | "copy" => {
    if (!runRows || uuid === undefined) return "new";
    if (runRows.has(uuid)) return "copy";
    runRows.add(uuid);
    return "new";
  };
  const fresh = () => ({ readUsd: 0, writeAtInput: 0, raw: 0 });
  let base = fresh(), auto = fresh();
  let baseUsd = 0, autoUsd = 0, baseRaw = 0, autoRaw = 0;
  let billed = 0, billedUsd = 0, billedRaw = 0, requests = 0;
  let end: Extract<ReplayRow, { k: "end" }> | undefined;
  // Arms are closed out at each compaction and at the end, priced at the
  // session's write mix (known by the end, so the closed arms wait for it).
  const closed: Array<ReturnType<typeof fresh>> = [];
  const flush = () => { closed.push(base, auto); baseRaw += base.raw; autoRaw += auto.raw; };
  const charge = (acc: ReturnType<typeof fresh>, r: number[] | undefined, cold: boolean, price: ModelPricing) => {
    if (!replay || !r) return;
    const [read, write, total] = r;
    acc.readUsd += ((cold ? 0 : FIXED_TOKENS) + read) * price.cacheReadPerM;
    acc.writeAtInput += ((cold ? FIXED_TOKENS : 0) + write) * price.inputPerM;
    acc.raw += FIXED_TOKENS + total;
  };
  for (const r of rows) {
    if (r.k === "s") sighting(r.uuid);
    else if (r.k === "c") { flush(); base = fresh(); auto = fresh(); }
    else if (r.k === "end") end = r;
    else {
      // History before the window, or already billed under the session it
      // was forked from, still shapes the replay's state; only the rest is
      // billed and counted.
      const seen = sighting(r.uuid);
      const inWindow = r.now >= since && seen === "new";
      if (!inWindow) continue;
      billed += r.bw;
      billedUsd += r.usd;
      billedRaw += r.raw;
      requests++;
      // Each arm's request at its own tier (Haiku 5.5's 100k): as billed for the
      // session as it ran, less what autopilot cleared for the other.
      const card = rateCard(r.pm, { ...(r.f ? { speed: "fast" } : {}), ...(r.g ? { inference_geo: "us" } : {}) }, r.now || undefined);
      const cleared = r.b && r.a ? Math.max(0, r.b[2] - r.a[2]) : 0;
      charge(base, r.b, r.cold, card ? ratesAt(card, r.raw) : UNPRICED);
      charge(auto, r.a, r.cold, card ? ratesAt(card, r.raw - cleared) : UNPRICED);
    }
  }
  flush();
  if (requests < 10 || billed <= 0) return undefined;

  // The replay decides the SHARE saved (both arms priced the same way); that
  // share is applied to what was actually billed, so the dollars and tokens
  // shown are fractions of the user's real usage, not of an estimate. The
  // arms write at this session's own TTL mix: the replay charges writes that
  // never happened (a cold re-read after clearing), and Claude Code would
  // have written those at the TTL it wrote everything else at.
  const mix = writeMultiplier(end?.w5 ?? 0, end?.w1 ?? 0);
  const usd = (a: ReturnType<typeof fresh>) => (a.readUsd + a.writeAtInput * mix) / 1e6;
  for (let i = 0; i < closed.length; i += 2) { baseUsd += usd(closed[i]); autoUsd += usd(closed[i + 1]); }
  const cold = coldResumeEvents(path, undefined, undefined, coldRows, limit).filter((c) => c.at >= since);
  const idle = emptyIdleSplit();
  for (const c of cold) addToSplit(idle, c.idle, c.netUsd, c.version);
  const pct = baseUsd > 0 ? (baseUsd - autoUsd) / baseUsd : 0;
  const rawPct = baseRaw > 0 ? (baseRaw - autoRaw) / baseRaw : 0;
  const dir = basename(dirname(path));
  const entrypoint = end?.entrypoint;
  return {
    path,
    project: projectFromDir(dir),
    model: end?.model,
    requests,
    billedWeighted: billed,
    billedUsd,
    savedWeighted: pct * billed,
    savedUsd: pct * billedUsd,
    savedTokens: rawPct * billedRaw,
    savedPct: pct,
    entrypoint,
    autopilotReachable: autopilotReaches(entrypoint),
    coldResumes: cold.length,
    coldResumeNetUsd: cold.reduce((n, c) => n + c.netUsd, 0),
    ...(idle.claude || idle.older || idle.newest ? { coldResumeIdle: idle } : {}),
  };
}

export function estimateSavings(days = 30, options: AutoClearOptions = {}, paths?: string[], onProgress?: (done: number, total: number) => void, replay = true): SavingsReport {
  const since = Date.now() - days * 86_400_000;
  const targets = paths ?? listSessions(10_000).filter((s) => isClaudeSession(s) && s.modifiedAt.getTime() >= since).map((s) => s.path);
  const sessions: SessionSavings[] = [];
  const runRows = new Set<string>(), coldRows = new Set<string>();
  // The limits ledger, for Claude Code's own idle compaction (it skips a session at 70% of a limit): a week before the period too.
  let limit: ((ts: number) => number | undefined) | undefined;
  try { limit = limitAt(readClaudeReadings(since - 8 * 86_400_000)); } catch { /* no ledger: the condition is not applied */ }
  for (const [i, p] of targets.entries()) {
    onProgress?.(i, targets.length);
    try {
      const s = replaySession(p, options, since, runRows, coldRows, undefined, replay, limit);
      if (s) sessions.push(s);
    } catch {
      /* one unreadable transcript must not sink the report */
    }
  }
  const sum = (k: keyof SessionSavings) => sessions.reduce((n, s) => n + (s[k] as number), 0);
  const billedUsd = sum("billedUsd"), savedUsd = sum("savedUsd");
  const billedW = sum("billedWeighted");
  // The share printed beside a dollar figure is a share of dollars. With each
  // request priced at its own model, token-weighted and dollar shares differ
  // (author's 133 days: 11.4% of weighted tokens, 12.7% of dollars); tokens
  // only when nothing could be priced.
  const savedPct = billedUsd > 0 ? savedUsd / billedUsd : billedW > 0 ? sum("savedWeighted") / billedW : 0;
  onProgress?.(targets.length, targets.length);
  return {
    days,
    sessions: sessions.sort((a, b) => b.savedUsd - a.savedUsd),
    transcripts: targets.length,
    billedUsd,
    savedUsd,
    savedTokens: sum("savedTokens"),
    billedTokens: sessions.reduce((n, s) => n + s.billedWeighted, 0),
    savedPct,
    worse: sessions.filter((s) => s.savedPct < -1e-9).length,
    reachableUsd: sessions.filter((s) => s.autopilotReachable).reduce((n, s) => n + s.savedUsd, 0),
    reachableTokens: sessions.filter((s) => s.autopilotReachable).reduce((n, s) => n + s.savedTokens, 0),
    unreachableSessions: sessions.filter((s) => !s.autopilotReachable).length,
    coldResumes: sum("coldResumes"),
    coldResumeNetUsd: sum("coldResumeNetUsd"),
    coldResumeIdle: sessions.reduce((t, s) => {
      const x = s.coldResumeIdle;
      const newest = newerSince(t.newest, x?.newest);
      return x ? { claudeUsd: t.claudeUsd + x.claudeUsd, claude: t.claude + x.claude, olderUsd: t.olderUsd + x.olderUsd, older: t.older + x.older, ...(newest ? { newest } : {}) } : t;
    }, emptyIdleSplit()),
  };
}

/** `text` in lines of at most `width` characters after `indent`. */
function wrap(text: string, width: number, indent: string): string[] {
  const out: string[] = [];
  let line = "";
  for (const w of text.split(" ")) {
    if (line && line.length + 1 + w.length > width) { out.push(indent + line); line = w; }
    else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(indent + line);
  return out;
}

const tokens = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : formatTokens(n));
const usd = (n: number) => (n >= 100 ? `$${Math.round(n).toLocaleString("en-US")}` : `$${n.toFixed(2)}`);

/** Optional third lever, computed by compactwindow.ts and passed in by the CLI. */
export interface CompactWindowLine {
  window: number;
  savedUsd: number;
  compactionsPerWeek: number;
  nowPerWeek: number;
  isCurrent: boolean;
  /**
   * Claude Code's own lower window, seen here with no window set (ROADMAP
   * K1): `savedUsd` above is then only the sessions on other models, and
   * this one's saving is Claude Code's, shown as already applied, not ranked.
   */
  claudeDefault?: { window: number; text: string; savedUsd: number };
}

export function renderSavings(r: SavingsReport, autopilotOn = false, cw?: CompactWindowLine, missLines?: string[], limitLines?: string[], lensLines?: string[], keepWarm?: { hours: number; netUsd: number; pingUsd: number }, sample = false): string {
  const lines: string[] = [];
  if (r.sessions.length === 0) {
    lines.push(`No Claude Code sessions with 10+ requests in the last ${r.days} days to replay: nothing of yours was measured.`);
    lines.push("See the same report on generated example sessions: `context-doctor savings --sample`.");
    lines.push("Use Claude Code for a while, then run this again: `context-doctor savings`.");
    return withInvocation(lines.join("\n"));
  }
  const n = r.sessions.length;
  const allDesktop = r.unreachableSessions === n;
  const pct = (x: number) => (r.billedUsd > 0 ? ` (${Math.round((x / r.billedUsd) * 100)}%)` : "");
  // Kept within 80 columns: this is most people's first screen of the tool.
  lines.push(sample ? "SAMPLE: what context-doctor finds in Claude Code sessions" : "What context-doctor finds in your Claude Code sessions");
  // The same count, said the same way, as compact-window's.
  lines.push(sample
    ? `Generated example sessions (no real history here), ${priceBasis()}`
    : `Last ${r.days} days, ${sessionsLabel(n, r.transcripts ?? n)}, ${priceBasis()}`);
  lines.push("─".repeat(60));
  lines.push(`Input in your main conversations  ${usd(r.billedUsd).padStart(9)}   from your transcripts' usage`);
  // spend's total is larger: it adds output and the subagents. Said here, so the two do not look like they disagree.
  lines.push("   Not in it: output and subagents (context-doctor spend has the whole bill).");
  lines.push("");
  lines.push(`1. Compact when you come back     ${usd(Math.max(0, r.coldResumeNetUsd)).padStart(9)}${pct(Math.max(0, r.coldResumeNetUsd))}`);
  lines.push(`   ${r.coldResumes} return${r.coldResumes === 1 ? "" : "s"} to a session over 150k tokens after the prompt cache`);
  lines.push("   expired. Running /compact then, net of the compaction itself, would");
  lines.push("   have saved this. The every-prompt hook points these moments out, in");
  lines.push("   every Claude Code surface, the desktop app included.");
  // Its part and yours, so the advice is not counted twice once Claude Code compacts those itself.
  if (r.coldResumes > 0) for (const t of idleSplitText(Math.max(0, r.coldResumeNetUsd), r.coldResumes, r.coldResumeIdle ?? emptyIdleSplit())) lines.push(...wrap(t, 66, "   "));
  if (keepWarm && keepWarm.netUsd >= 1) {
    // Not a third column to add up: it replaces the re-write compaction cannot avoid.
    lines.push(`   Or keep the cache warm while away, up to ${keepWarm.hours} h: ${usd(keepWarm.netUsd)} net of`);
    lines.push(`   ${usd(keepWarm.pingUsd)} in pings (/context-doctor-keep-warm; each gap: cache-misses).`);
  }
  lines.push("");
  if (allDesktop) {
    lines.push(`2. Autopilot                      ${"n/a".padStart(9)}`);
    lines.push(`   All ${n} sessions ran in the desktop app, which sets its own API`);
    lines.push("   address, so the autopilot proxy cannot sit in front of them. In a");
    lines.push(`   terminal or an IDE they would have saved ${usd(r.savedUsd)} (${(r.savedPct * 100).toFixed(1)}%).`);
  } else {
    // The dollars and the tokens cover the same sessions: the ones autopilot reaches. The rest are said apart.
    const reach = n - r.unreachableSessions;
    const reachTokens = r.reachableTokens ?? r.savedTokens;
    lines.push(`2. Autopilot                      ${usd(r.reachableUsd).padStart(9)}${pct(r.reachableUsd)}`);
    lines.push("   Stale tool output cleared only when the cache is cold, so it never");
    if (r.unreachableSessions === 0) lines.push(`   costs more (${r.worse} session${r.worse === 1 ? "" : "s"} made more expensive); ${tokens(reachTokens)} tokens not sent.`);
    else {
      lines.push(`   costs more (${r.worse} session${r.worse === 1 ? "" : "s"} made more expensive).`);
      const away = Math.max(0, r.savedUsd - r.reachableUsd), awayTokens = Math.max(0, r.savedTokens - reachTokens);
      const others = r.unreachableSessions === 1 ? "The other one" : `The other ${r.unreachableSessions}`;
      const there = awayTokens > 0 ? `: there it would have been ${tokens(awayTokens)} tokens not sent, ${usd(away)}, not counted above.` : ", with nothing to clear there either.";
      lines.push(...wrap(`It reaches terminal and IDE sessions only (${reach} of these ${n}): there, ${reachTokens > 0 ? `${tokens(reachTokens)} tokens not sent, the ${usd(r.reachableUsd)} above` : "nothing to clear"}. ${others} ran in the desktop app, which autopilot cannot reach${there}`, 66, "   "));
    }
    if (!autopilotOn) lines.push("   Turn it on:  context-doctor autopilot on");
  }
  if (cw?.claudeDefault && cw.savedUsd < 1) {
    // Claude Code does this now: not a lever of ours, so no figure in the ranking.
    const cd = cw.claudeDefault;
    lines.push("");
    lines.push(`${`3. Compact earlier (${Math.round(cd.window / 1000)}k window)`.padEnd(34)}${"applied".padStart(9)}   by Claude Code`);
    lines.push(...wrap(`${cd.text}. On these sessions it would have saved about ${usd(cd.savedUsd)}${pct(cd.savedUsd)}: Claude Code's saving, not context-doctor's, so not counted here. Nothing to set. Compare sizes: context-doctor compact-window`, 66, "   "));
  } else if (cw) {
    lines.push("");
    lines.push(`${`3. Compact earlier (${Math.round(cw.window / 1000)}k window)`.padEnd(34)}${usd(Math.max(0, cw.savedUsd)).padStart(9)}${pct(Math.max(0, cw.savedUsd))}`);
    if (cw.claudeDefault) lines.push(...wrap(`${cw.claudeDefault.text}; that part (about ${usd(cw.claudeDefault.savedUsd)}) is Claude Code's saving and not in this figure, which is only the sessions on other models.`, 66, "   "));
    lines.push(`   Claude Code's own auto-compact window${cw.isCurrent ? ", as you have it set" : ""}: automatic in every surface,`);
    lines.push(`   ${cw.compactionsPerWeek.toFixed(1)} compactions a week instead of ${cw.nowPerWeek.toFixed(1)}. Each keeps a summary, not the`);
    lines.push("   full history. Compare sizes: context-doctor compact-window");
    // Claude Code already compacts near this window on its models: setting it reaches only the others (audit 2026-12-08).
    if (!cw.isCurrent && cw.claudeDefault && cw.claudeDefault.window === cw.window) lines.push(...wrap(`For the other models too: context-doctor compact-window ${Math.round(cw.window / 1000)}k (no change where Claude Code already compacts there)`, 66, "   "));
    else if (!cw.isCurrent) lines.push(`   Set it with: context-doctor compact-window ${Math.round(cw.window / 1000)}k`);
  }
  if (limitLines?.length) {
    // Only when a fit on the user's own limit readings is good enough (limits.ts).
    lines.push("");
    lines.push(...limitLines);
  }
  if (lensLines?.length) {
    // Shown, not claimed: whether shorter output keeps quality is for `ab`.
    lines.push("");
    lines.push(...lensLines);
  }
  if (missLines?.length) {
    // Not a lever of ours: money the cache lost on its own, said once, with where to look.
    lines.push("");
    lines.push(...missLines);
  }
  lines.push("");
  if (sample) {
    lines.push("Replayed request by request through the shipped code, on sessions");
    lines.push("generated for this demonstration. Nothing was measured on this machine.");
  } else {
    lines.push("Replayed request by request through the shipped code and priced as the");
    lines.push("prompt cache bills. On a subscription the same tokens come out of your");
    lines.push("usage limit instead. Share yours: context-doctor savings --share");
    lines.push("Run it again after a week of use: the report re-measures on what");
    lines.push("changed, and `fix` shows what each applied fix has saved since.");
  }
  // Hints as the user can type them: `npx context-doctor …` after an npx run.
  return withInvocation(lines.join("\n"));
}

/**
 * The demonstration report: the real replay over the synthetic history from
 * sample.ts, said to be a sample in its first and last lines. Shown only by
 * `savings --sample`; without it, no history stays an honest empty report
 * that offers the flag.
 */
export function renderSampleSavings(r: SavingsReport): string {
  const body = renderSavings(r, false, undefined, undefined, undefined, undefined, undefined, true);
  if (r.sessions.length === 0) return body;
  return body + "\n\n" + withInvocation(
    "This is a demonstration on generated data, not your usage. Once this\n" +
    "machine has real Claude Code sessions, `context-doctor savings` replays\n" +
    "them the same way. See this sample again: `context-doctor savings --sample`."
  );
}

/**
 * `savings --share`: a few lines people can paste or screenshot. Totals only:
 * no project names, paths or session ids, so sharing it leaks nothing.
 */
export function renderShare(r: SavingsReport): string {
  if (r.sessions.length === 0) return "context-doctor found no Claude Code sessions to measure yet.";
  const lines = [
    `My Claude Code input, last ${r.days} days: ${usd(r.billedUsd)} ${priceBasis(false)} (${r.sessions.length} sessions).`,
  ];
  if (r.coldResumeNetUsd > 0) {
    lines.push(`Running /compact when I came back to a big session after the cache expired would have saved ${usd(r.coldResumeNetUsd)} (${Math.round((r.coldResumeNetUsd / r.billedUsd) * 100)}%, ${r.coldResumes} times).`);
  }
  if (r.reachableUsd > 0) {
    lines.push(`Clearing stale tool output only when the cache is cold would have cut another ${usd(r.reachableUsd)}, with no session made more expensive.`);
  }
  lines.push("Measured from my own transcripts with context-doctor: npx context-doctor savings");
  return lines.join("\n");
}
