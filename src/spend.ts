/**
 * `context-doctor spend`: one bill across every AI coding tool on this
 * machine, each request as billed at list rates.
 *
 * Each tool keeps its own record of what it sent, and none adds them up:
 *
 *  - Claude Code: every reply's `usage` in its transcripts, the main
 *    conversation, each subagent's (`<session>/subagents/agent-*.jsonl`)
 *    and each workflow agent's (`<session>/subagents/workflows/<run>/`),
 *    read as `limits` reads them (claudeFileUsage): each reply once, its
 *    output settled on its last row, a fork's copy of its parent counted once.
 *  - Codex: the `token_count` events of its rollouts (~/.codex/sessions and
 *    archived_sessions), a request each time the running total moves, as
 *    `limits` counts them; the model from `turn_context`, the folder from
 *    `session_meta`.
 *  - Gemini CLI: each `gemini` message's `tokens` in ~/.gemini/tmp/<project>/chats,
 *    the last copy of a message written twice. A message later rewound was
 *    still billed, so it is counted.
 *  - Cursor: the `tokenCount` on its agent replies (cursorUsage). It records
 *    no cache split, so every input token is priced uncached: an estimate,
 *    and an upper bound. Replies on Auto ("default") have no list price and
 *    are counted, not priced.
 *
 * Priced at pricing.ts's list prices with what each request recorded that
 * changes its bill (requestCost: fast mode, US-only inference, a long
 * prompt's tier, web searches, a price past its end date), as every report
 * here is; the report says what the modifiers added.
 * Claude Code, Codex and Gemini CLI are read through the shared scan
 * (scan.ts), so a second run reads only what was appended since; Cursor's
 * replies are kept per chat until the chat changes.
 *
 * Not in the total: Claude Code's subagent progress summaries, side requests
 * no transcript records (progresssummaries.ts). They are estimated per
 * background subagent and shown beside the total as a range, the two ways
 * Anthropic may serve them (short notes, or the whole context); a subagent
 * on Claude Code 2.1.328+ once, as notes on the small fast model.
 *
 * `savings` bills a narrower slice of the same Claude Code requests: the main
 * conversation's input (cache writes and reads included, output not), in
 * sessions with 10+ requests. `spend` counts every request, its output and
 * subagents too; on the requests both count, the dollars are the same.
 */

import { basename, dirname, join } from "node:path";
import { codexDir } from "./codexdir.js";
import { homedir } from "node:os";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { claudeFileUsage, claudeUsageFiles, codexEventKey, codexSessionsRoot, rolloutFiles, USAGE_ROWS } from "./limits.js";
import { estimateProgressSummaries, formWords, PROGRESS_ROWS, PROGRESS_SUMMARIES_ENV, SMALL_FAST_MODEL_NAME as SMALL_NAME, SMALL_NOTES_SINCE, type ProgressOptions, type ProgressSummaryEstimate } from "./progresssummaries.js";
import { listGeminiChats, readGeminiMessages } from "./gemini.js";
import { cursorClaudeId, cursorUsage, SqliteUnavailableError } from "./cursor.js";
import { copilotCalls } from "./copilotusage.js";
import { CLAUDE_PLACE_ROWS, placeAt, repoName } from "./spendplace.js";
import { opencodeCalls } from "./opencode.js";
import { clineCalls } from "./cline.js";
import { addModifiers, isUnbilledModel, NO_MODIFIERS, openAIUsage, priceChangedText, priceEndWord, requestCost, type Modifiers, type RecordedUsage } from "./pricing.js";
import { managedSourcesLine, orgRates, orgRatesLine, priceBasis } from "./orgrates.js";
import { compareSessions, continuationPeers, renderComparison, type SessionGap } from "./ccost.js";
import { AT_LIST_PRICES, cacheCredits, cacheStretchLine, creditsInputs, creditsOf, nothingPast, whenText, type CacheStretch } from "./credits.js";
import type { ExtraUsage } from "./claudedir.js";

/**
 * What spend's dollars are: each request as it was billed (its tier, fast mode,
 * US-only, web searches) at list rates, or at the organization's rates.
 * "At list prices" was true before those were priced; it no longer is.
 */
export const spendBasis = (): string => (orgRates() ? priceBasis() : "as billed at list rates");
import { pick, prescan, rowsOf, type Extractor } from "./scan.js";
import { formatTokens } from "./tokens.js";
import { withInvocation } from "./invocation.js";

const DAY = 86_400_000;

export type Tool = "claude" | "codex" | "gemini" | "cursor" | "copilot" | "opencode" | "cline";
export const TOOLS: Tool[] = ["claude", "codex", "gemini", "cursor", "copilot", "opencode", "cline"];
export const TOOL_NAME: Record<Tool, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", cursor: "Cursor", copilot: "Copilot CLI", opencode: "OpenCode", cline: "Cline" };

/** One request (a Cursor reply), priced. */
export interface SpendItem {
  tool: Tool;
  ts: number;
  project: string;
  /** The session it belongs to: its transcript's name, or Cursor's chat id. */
  session: string;
  model?: string;
  input: number;
  read: number;
  write: number;
  output: number;
  /** At list price; 0 when the model has no price on file (`priced` false). */
  usd: number;
  inputUsd: number;
  writeUsd: number;
  readUsd: number;
  outputUsd: number;
  priced: boolean;
  /** Priced by its family's row, not one of its own (a new release, an id the table does not list), or past `changedOn`: an estimate. */
  estimated?: boolean;
  /** Its model's price in the table changed on this day ("YYYY-MM-DD"), before the request: priced at what the page said would follow, an estimate. */
  changedOn?: string;
  /** What fast mode, US-only, a long prompt's tier and web searches added to its list price, inside `usd`; absent when nothing. */
  modifiers?: Modifiers;
  /** Run by a subagent: Claude Code's (the Agent tool's), or an agent a Codex thread spawned (its `session` is then the thread's). */
  subagent?: boolean;
  /** Claude Code: run by a workflow agent: its run, "<session>/<run>". */
  workflow?: string;
  /** Claude Code: the reply's row uuid, which a fork's copy shares. Codex: the event's codexEventKey, which a forked rollout's copy shares. */
  key?: string;
  /** Claude Code: a compaction's own request, which no row records usage for: estimated from the context it read and its summary (compactcost.ts). */
  compaction?: boolean;
  /** Claude Code: output tokens estimated from the reply's content, inside `output` and `usd`, where its rows never settled it (sidecost.ts). */
  unsettled?: number;
  /** Copilot CLI: the AI credits it used (one is $0.01), as Copilot recorded them; not in `usd`. */
  credits?: number;
  /** Copilot CLI: the premium requests it counted (its multiplier); not in `usd`. */
  premium?: number;
  /** The folder it ran in, and its git root and branch where the tool recorded them (spendplace.ts). Read for `--by repo` and `--by branch` only; never exported. */
  cwd?: string;
  root?: string;
  branch?: string;
  /** Its repository's name (spendplace.ts repoName), set when the report groups by repository or branch. */
  repo?: string;
  /**
   * Claude Code: an iteration of a request that its top-level usage leaves
   * out, billed on top at its own model (pricing.ts extraIterations): its
   * type, "advisor_message" (the advisor tool's call) or the attempt a
   * fallback replaced ("message"). Not a request of its own: not in the counts.
   */
  iteration?: string;
}

/**
 * A project folder's name (its path with "-" for separators, as Claude Code
 * names its projects/ folders) less the home folder: "-Users-<you>-" on
 * macOS, "-home-<you>-" (or "-root-") on Linux, "C--Users-<you>-" on Windows.
 * Only macOS's was stripped, so on Linux and Windows every project read
 * "home-kp-app" or "C--Users-kp-app".
 */
export function projectFromDir(dir: string): string {
  return dir.replace(/^(?:[A-Za-z]-)?-(?:Users|home)-[^-]+-/, "").replace(/^-root-/, "").replace(/^-/, "") || dir;
}

/** A project's name as `savings` shows it: the folder's path with "-" for separators, less the home folder. */
export function projectName(folder: string): string {
  return projectFromDir(folder.replace(/[^A-Za-z0-9]/g, "-"));
}

/** A Claude Code transcript's project: its folder under projects/, named as `savings` names it. */
function claudeProject(top: string): string {
  return projectFromDir(basename(dirname(top)));
}

/** Whether a request's modifiers added anything (kept on an item only then). */
export const anyModifier = (m: Modifiers | undefined): m is Modifiers => Boolean(m && (m.fastUsd || m.geoUsd || m.longUsd || m.webSearchUsd || m.webSearches));

/** An estimate's labels, and what the modifiers added, onto an item. */
function label(item: SpendItem, c: { estimated?: boolean; changedOn?: string; modifiers?: Modifiers }): SpendItem {
  if (c.estimated) item.estimated = true;
  if (c.changedOn) item.changedOn = c.changedOn;
  if (anyModifier(c.modifiers)) item.modifiers = c.modifiers;
  return item;
}

/** `a` less `b`, part by part. */
function minus(a: Modifiers, b: Readonly<Modifiers>): Modifiers {
  a.fastUsd -= b.fastUsd; a.geoUsd -= b.geoUsd; a.longUsd -= b.longUsd; a.webSearchUsd -= b.webSearchUsd; a.webSearches -= b.webSearches;
  return a;
}

/** `priceAs`: the id to price it by, when the model's own name is not one the table knows (Cursor's names for Claude). */
function priced(base: Omit<SpendItem, "usd" | "inputUsd" | "writeUsd" | "readUsd" | "outputUsd" | "priced">, u: RecordedUsage, priceAs = base.model): SpendItem {
  const c = requestCost(priceAs, u, base.ts);
  if (!c) return { ...base, usd: 0, inputUsd: 0, writeUsd: 0, readUsd: 0, outputUsd: 0, priced: false };
  return label({ ...base, usd: c.totalUsd, inputUsd: c.inputUsd, writeUsd: c.writeUsd, readUsd: c.readUsd, outputUsd: c.outputUsd, priced: true }, c);
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

/**
 * Claude Code's requests between `since` and `until`, main threads and
 * subagents, over `tops` (default: every transcript written since `since`).
 */
export function claudeSpend(since: number, until = Infinity, tops?: string[], onProgress?: (done: number, total: number) => void, place = false): SpendItem[] {
  const out: SpendItem[] = [];
  const runRows = new Set<string>();
  const files = claudeUsageFiles(since, tops);
  for (const [i, f] of files.entries()) {
    onProgress?.(i, files.length);
    let reqs;
    try {
      reqs = claudeFileUsage(f.file, since, until, runRows);
    } catch {
      continue; // one unreadable transcript must not sink the report
    }
    const project = claudeProject(f.top);
    const session = basename(f.top, ".jsonl");
    // Where each request ran (`--by repo`, `--by branch`): the transcript's folder and branch at the time.
    let places: Array<{ ts: string; c?: string; b?: string }> = [];
    if (place) try { places = rowsOf(f.file, CLAUDE_PLACE_ROWS); } catch { /* none */ }
    for (const r of reqs) {
      const price = r.rates;
      // The iterations its top-level usage leaves out are items of their own, each on its own model: the request's item is the rest.
      const extra = r.extra ?? [];
      const own = { usd: r.usd - extra.reduce((n, x) => n + x.usd, 0), promptUsd: r.promptUsd - extra.reduce((n, x) => n + x.promptUsd, 0), webSearchUsd: r.modifiers.webSearchUsd - extra.reduce((n, x) => n + x.modifiers.webSearchUsd, 0) };
      // claudeFileUsage priced it (requestCost: writes by TTL, its modifiers); the split is what the drivers show.
      const inputUsd = price ? (r.input * price.inputPerM) / 1e6 : 0;
      const readUsd = price ? (r.read * price.cacheReadPerM) / 1e6 : 0;
      const item: SpendItem = {
        tool: "claude", ts: r.ts, project, session, input: r.input, read: r.read, write: r.write, output: r.output,
        usd: own.usd, inputUsd, readUsd, writeUsd: Math.max(0, own.promptUsd - inputUsd - readUsd), outputUsd: Math.max(0, own.usd - own.promptUsd - own.webSearchUsd), priced: Boolean(price),
      };
      label(item, { estimated: r.estimated, changedOn: r.changedOn, modifiers: extra.reduce((m, x) => minus(m, x.modifiers), { ...r.modifiers }) });
      if (r.compaction) item.compaction = true;
      if (r.unsettled) item.unsettled = r.unsettled;
      if (r.model) item.model = r.model;
      if (f.run) item.workflow = `${session}/${f.run}`;
      else if (f.subagent || r.sidechain) item.subagent = true;
      if (r.uuid) item.key = r.uuid;
      if (places.length) {
        const at = placeAt(places, r.ts);
        if (at.cwd) item.cwd = at.cwd;
        if (at.branch) item.branch = at.branch;
      }
      out.push(item);
      for (const [j, x] of extra.entries()) {
        const xi: SpendItem = {
          tool: "claude", ts: r.ts, project, session, input: x.input, read: x.read, write: x.write, output: x.output,
          usd: x.usd, inputUsd: 0, readUsd: 0, writeUsd: 0, outputUsd: 0, priced: x.priced, iteration: x.type,
        };
        const c = x.priced ? requestCost(x.model, { input_tokens: x.input, cache_read_input_tokens: x.read, cache_creation_input_tokens: x.write, output_tokens: x.output }, r.ts) : undefined;
        if (c) { xi.inputUsd = c.inputUsd; xi.readUsd = c.readUsd; xi.outputUsd = c.outputUsd; xi.writeUsd = Math.max(0, x.promptUsd - c.inputUsd - c.readUsd); }
        label(xi, x);
        if (x.model) xi.model = x.model;
        if (item.workflow) xi.workflow = item.workflow;
        else if (item.subagent) xi.subagent = true;
        if (item.cwd) xi.cwd = item.cwd;
        if (item.branch) xi.branch = item.branch;
        if (r.uuid) xi.key = `${r.uuid}#${j + 1}`;
        out.push(xi);
      }
    }
  }
  onProgress?.(files.length, files.length);
  return out;
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

/**
 * A spawned Codex agent's rollout names the thread that spawned it in its
 * own (first) session_meta: `parent_thread_id`, also under
 * `source.subagent.thread_spawn` (Codex Desktop 0.146, seen on the author's
 * machine; a forked one starts with a copy of its parent's history, its
 * session_meta rows included, which name no parent of theirs). A thread the
 * user forked names only `forked_from_id`: a session of its own.
 */
function spawnedBy(p: Record<string, any>): string | undefined {
  const parent = p.parent_thread_id ?? p.source?.subagent?.thread_spawn?.parent_thread_id;
  return typeof parent === "string" && parent ? parent : undefined;
}

/**
 * What `spend` takes from a Codex rollout: its folder, its own id and the
 * thread that spawned it (the first session_meta), each model change, and
 * every token_count event's last request and running total.
 */
export const CODEX_SPEND_ROWS: Extractor<{ m?: 1 }> = {
  id: "codex-spend.4",
  init: () => ({}),
  line(line, row, out, st) {
    if (!line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"session_meta"')) return;
    let e: Record<string, any>;
    try { e = row(); } catch { return; }
    const p = e?.payload;
    if (!p || typeof p !== "object") return;
    if (e.type === "session_meta" && !st.m) {
      st.m = 1;
      const parent = spawnedBy(p);
      if (typeof p.id === "string") out.push({ k: "meta", id: p.id, ...(parent ? { parent } : {}) });
      if (typeof p.git?.branch === "string" && p.git.branch) out.push({ k: "branch", branch: p.git.branch });
    }
    if (e.type === "session_meta" || e.type === "turn_context") {
      if (typeof p.cwd === "string") out.push({ k: "cwd", cwd: p.cwd });
      if (e.type === "turn_context" && typeof p.model === "string") out.push({ k: "model", model: p.model });
      return;
    }
    if (e.type !== "event_msg" || p.type !== "token_count") return;
    const last = p.info?.last_token_usage;
    if (!last || typeof last !== "object") return;
    const total = p.info?.total_token_usage?.total_tokens;
    out.push({ k: "t", ts: String(e.timestamp ?? ""), total: typeof total === "number" ? total : 0, key: codexEventKey(p.info?.total_token_usage, last), u: pick(last, ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "input_tokens_details", "prompt_tokens", "prompt_tokens_details", "completion_tokens"]) });
  },
};

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** The requests of one Codex rollout since `since`. Throws when it cannot be read. */
export function codexFileSpend(file: string, since: number, until = Infinity): SpendItem[] {
  const out: SpendItem[] = [];
  let model: string | undefined, cwd: string | undefined, branch: string | undefined;
  let total = -1;
  for (const r of rowsOf<any>(file, CODEX_SPEND_ROWS)) {
    if (r.k === "meta") continue;
    if (r.k === "branch") { branch = branch ?? r.branch; continue; }
    if (r.k === "cwd") { cwd = cwd ?? r.cwd; continue; }
    if (r.k === "model") { model = r.model; continue; }
    // A token_count event repeats the last request when only the limits were refreshed.
    const runTotal = num(r.total);
    if (num(r.u?.input_tokens) === 0 || (runTotal !== 0 && runTotal === total)) continue;
    total = runTotal;
    const ts = Date.parse(r.ts);
    if (!Number.isFinite(ts) || ts < since || ts > until || isUnbilledModel(model)) continue;
    const u = openAIUsage(r.u);
    out.push(priced({ tool: "codex", ts, project: cwd ? projectName(cwd) : "codex", session: basename(file, ".jsonl"), ...(model ? { model } : {}), input: num(u.input_tokens), read: num(u.cache_read_input_tokens), write: num(u.cache_creation_input_tokens), output: num(u.output_tokens), ...(r.key ? { key: r.key } : {}), ...(cwd ? { cwd } : {}), ...(branch ? { branch } : {}) }, u));
  }
  return out;
}

/** Codex rollouts written since `since`: the live ones and the archived. */
export function codexFiles(since: number, home = homedir()): string[] {
  const roots = [codexSessionsRoot(home), join(codexDir(home), "archived_sessions")];
  return roots.filter((r) => existsSync(r)).flatMap((r) => rolloutFiles(r, since));
}

/** A Codex rollout's own thread id and the thread that spawned it, when one did (spawnedBy). Throws when it cannot be read. */
export function codexRolloutMeta(file: string): { id?: string; parent?: string } {
  const m = rowsOf<any>(file, CODEX_SPEND_ROWS).find((r) => r?.k === "meta");
  return m ? { id: m.id, ...(m.parent ? { parent: m.parent } : {}) } : {};
}

/**
 * Every Codex request in the window, once: a forked rollout's copy of its
 * parent's (codexEventKey) counts at the earliest time met. A spawned
 * agent's requests are its session's (the thread at the top of its
 * parents, when its rollout is among the window's), marked `subagent`: they
 * bill to the same work, as a Claude Code subagent's do.
 */
export function codexSpend(since: number, until = Infinity, home = homedir()): SpendItem[] {
  const all: SpendItem[] = [];
  const files = new Map<string, { file: string; parent?: string }>();
  const byFile: Array<[string, SpendItem[]]> = [];
  for (const f of codexFiles(since, home)) {
    try {
      const items = codexFileSpend(f, since, until);
      const meta = codexRolloutMeta(f);
      if (meta.id && !files.has(meta.id)) files.set(meta.id, { file: f, ...(meta.parent ? { parent: meta.parent } : {}) });
      byFile.push([f, items]);
    } catch { /* unreadable: skipped */ }
  }
  // Each spawned rollout's top known parent: its session.
  const sessionOf = new Map<string, string>();
  for (const { file, parent } of files.values()) {
    let top: string | undefined;
    for (let p = parent, hops = 0; p && files.has(p) && hops < 32; p = files.get(p)!.parent, hops++) top = p;
    if (top) sessionOf.set(file, basename(files.get(top)!.file, ".jsonl"));
  }
  for (const [f, items] of byFile) {
    const session = sessionOf.get(f);
    for (const it of items) all.push(session ? { ...it, session, subagent: true } : it);
  }
  const seen = new Set<string>();
  return all.sort((a, b) => a.ts - b.ts).filter((it) => !it.key || (!seen.has(it.key) && Boolean(seen.add(it.key))));
}

/** Rollout names end in the thread's id: rollout-<time>-<id>.jsonl. */
const rolloutId = (file: string) => /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(basename(file))?.[1];

/** The first line's start of a rollout (its own session_meta), as much as `bytes` holds. */
function rolloutHead(file: string, bytes = 16 * 1024): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    const text = buf.subarray(0, n).toString("utf8");
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(0, nl) : text;
  } finally {
    closeSync(fd);
  }
}

/** The thread a rollout's head says spawned it (spawnedBy), read from its first line without parsing the rest. */
function headParent(file: string): { id?: string; parent?: string } {
  const head = rolloutHead(file);
  try {
    const p = JSON.parse(head)?.payload ?? {};
    return { id: typeof p.id === "string" ? p.id : undefined, parent: spawnedBy(p) };
  } catch {
    // The line goes on past what was read (its instructions): its first fields are enough.
    return { id: /"id":"([^"]+)"/.exec(head)?.[1], parent: /"parent_thread_id":"([^"]+)"/.exec(head)?.[1] };
  }
}

/** What rollouts' first lines named, by file name: [its thread id, the thread that spawned it]. */
export interface SpawnHeads {
  heads: Record<string, [id: string, parent?: string]>;
  /** Set when `heads` gained or lost a rollout, so the caller saves it. */
  changed?: boolean;
}

/**
 * The rollouts of the agents a Codex thread spawned (and theirs), for the
 * session price: those written since the thread began in its own folder,
 * the day folders from then to `now` (by local and UTC date) and the
 * archive. Only each candidate's first line is read, and with `known` only
 * once: a rollout's first line (its own session_meta) never changes, so
 * what it named is kept there by file name, and a prompt reads only the
 * rollouts written since the last (`known.changed` says when to save it).
 */
export function codexSpawnedRollouts(parent: string, now = Date.now(), home = homedir(), known?: SpawnHeads): string[] {
  const id = rolloutId(parent);
  if (!id) return [];
  let born: number;
  try { born = statSync(parent).birthtimeMs || statSync(parent).mtimeMs; } catch { return []; }
  const m = /rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(basename(parent));
  if (m) born = Math.min(born, new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime());
  const root = codexSessionsRoot(home);
  const dirs = new Set<string>([dirname(parent), join(codexDir(home), "archived_sessions")]);
  // A long session's days, a day either side; bounded, so a bad clock is not a walk of years.
  for (let t = Math.max(born, now - 90 * DAY) - DAY; t <= now + DAY; t += 3_600_000) {
    const d = new Date(t);
    for (const [y, mo, dd] of [[d.getFullYear(), d.getMonth() + 1, d.getDate()], [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]]) dirs.add(join(root, String(y), String(mo).padStart(2, "0"), String(dd).padStart(2, "0")));
  }
  const heads = new Map<string, { id?: string; parent?: string }>();
  const kept: SpawnHeads["heads"] = {};
  for (const dir of dirs) {
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const f = join(dir, n);
      if (!n.startsWith("rollout-") || !n.endsWith(".jsonl") || f === parent || heads.has(f)) continue;
      const k = known?.heads[n];
      if (Array.isArray(k) && typeof k[0] === "string") {
        heads.set(f, { id: k[0], ...(typeof k[1] === "string" ? { parent: k[1] } : {}) });
        kept[n] = k;
        continue;
      }
      try {
        if (statSync(f).mtimeMs < born) continue;
        const h = headParent(f);
        heads.set(f, h);
        // Kept only once its id is there: a rollout caught before its first line was written is read again.
        if (known && h.id) { kept[n] = h.parent ? [h.id, h.parent] : [h.id]; known.changed = true; }
      } catch { /* vanished */ }
    }
  }
  if (known) {
    // A rollout gone from every folder looked in is forgotten.
    if (Object.keys(known.heads).some((n) => !(n in kept))) known.changed = true;
    known.heads = kept;
  }
  // Children, then theirs.
  const mine = new Set([id]);
  const out: string[] = [];
  for (let grew = true; grew;) {
    grew = false;
    for (const [f, h] of heads) {
      if (!h.parent || !mine.has(h.parent) || !h.id || mine.has(h.id)) continue;
      mine.add(h.id);
      out.push(f);
      grew = true;
    }
  }
  return out.sort((a, b) => basename(a).localeCompare(basename(b)));
}

// ---------------------------------------------------------------------------
// Gemini CLI
// ---------------------------------------------------------------------------

/**
 * What `spend` takes from a Gemini CLI chat (JSONL): each `gemini` message's
 * id, time, model and token counts. A message without a time of its own
 * takes the last time met before it.
 */
export const GEMINI_SPEND_ROWS: Extractor<{ ts: string }> = {
  id: "gemini-spend.1",
  init: () => ({ ts: "" }),
  line(line, row, out, st) {
    if (!line.includes('"tokens"') && !line.includes('"timestamp"') && !line.includes('"startTime"')) return;
    let r: Record<string, any>;
    try { r = row(); } catch { return; }
    if (!r || typeof r !== "object") return;
    const at = typeof r.timestamp === "string" ? r.timestamp : typeof r.startTime === "string" ? r.startTime : "";
    if (at) st.ts = at;
    if (r.type !== "gemini" || !r.tokens || typeof r.tokens !== "object") return;
    const rec: Record<string, unknown> = { ts: st.ts, t: pick(r.tokens, ["input", "output", "cached", "thoughts"]) };
    if (typeof r.id === "string") rec.id = r.id;
    if (typeof r.model === "string") rec.model = r.model;
    out.push(rec);
  },
};

/** Gemini's counts as recorded usage: `input` includes the cached part; thoughts bill as output. */
function geminiUsage(t: Record<string, unknown>): RecordedUsage {
  const input = num(t.input), cached = Math.min(input, num(t.cached));
  return { input_tokens: input - cached, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: num(t.output) + num(t.thoughts) };
}

/** The billed messages of one Gemini CLI chat since `since`. Throws when it cannot be read. */
export function geminiFileSpend(file: string, since: number, until = Infinity): SpendItem[] {
  // A message written again (its tokens arrive after its text) replaces the earlier copy.
  const byId = new Map<string, { ts: string; t: Record<string, unknown>; model?: string }>();
  let anon = 0;
  if (file.endsWith(".jsonl")) {
    for (const r of rowsOf<any>(file, GEMINI_SPEND_ROWS)) byId.set(r.id ?? `anon-${anon++}`, r);
  } else {
    // Older Gemini CLI: one JSON document, small, read whole.
    let last = "";
    for (const m of readGeminiMessages(file)) {
      if (typeof m?.timestamp === "string") last = m.timestamp;
      if (m?.type === "gemini" && m.tokens && typeof m.tokens === "object") byId.set(typeof m.id === "string" ? m.id : `anon-${anon++}`, { ts: last, t: m.tokens, model: typeof m.model === "string" ? m.model : undefined });
    }
  }
  const project = basename(dirname(dirname(file)));
  const out: SpendItem[] = [];
  let model: string | undefined, mtime: number | undefined;
  for (const r of byId.values()) {
    model = r.model ?? model;
    // No time anywhere before it: the chat's last write.
    const ts = Date.parse(r.ts) || (mtime ??= statSync(file).mtimeMs);
    if (ts < since || ts > until || isUnbilledModel(model)) continue;
    const u = geminiUsage(r.t);
    if (num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.output_tokens) === 0) continue;
    out.push(priced({ tool: "gemini", ts, project: /^[0-9a-f]{40,}$/.test(project) ? project.slice(0, 8) : project, session: basename(file).replace(/\.jsonl?$/, ""), ...(model ? { model } : {}), input: num(u.input_tokens), read: num(u.cache_read_input_tokens), write: 0, output: num(u.output_tokens) }, u));
  }
  return out;
}

export function geminiFiles(since: number, home = homedir()): string[] {
  return listGeminiChats(home).filter((s) => s.modifiedAt.getTime() >= since).map((s) => s.path);
}

export function geminiSpend(since: number, until = Infinity, home = homedir()): SpendItem[] {
  const out: SpendItem[] = [];
  for (const f of geminiFiles(since, home)) {
    try { out.push(...geminiFileSpend(f, since, until)); } catch { /* unreadable: skipped */ }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

export function cursorSpend(since: number, until = Infinity): SpendItem[] {
  const out: SpendItem[] = [];
  for (const r of cursorUsage(since)) {
    if (r.ts > until || isUnbilledModel(r.model)) continue;
    // No cache split: every input token at the uncached rate. Cursor's own
    // names for Claude ("claude-4.6-opus-high-thinking") are priced as the
    // Claude id they stand for, shown as Cursor wrote them.
    out.push(priced({ tool: "cursor", ts: r.ts, project: r.folder ? projectName(r.folder) : "(no folder)", session: r.composerId, ...(r.model ? { model: r.model } : {}), input: r.input, read: 0, write: 0, output: r.output, ...(r.folder ? { cwd: r.folder } : {}) }, { input_tokens: r.input, output_tokens: r.output }, cursorClaudeId(r.model) ?? r.model));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Copilot CLI
// ---------------------------------------------------------------------------

/**
 * Copilot CLI's model calls (copilotusage.ts), each priced at its model's
 * list price where the table has one, else counted. What Copilot bills is
 * its AI credits and premium requests, kept beside the price, not in it.
 */
export function copilotSpend(since: number, until = Infinity, home = homedir()): SpendItem[] {
  return copilotCalls(since, until, home).filter((c) => !isUnbilledModel(c.model)).map((c) => {
    const it = priced({ tool: "copilot", ts: c.ts, project: c.cwd ?? c.gitRoot ? projectName((c.cwd ?? c.gitRoot)!) : "copilot", session: c.session, model: c.model, input: c.input, read: c.read, write: c.write, output: c.output }, { input_tokens: c.input, cache_read_input_tokens: c.read, cache_creation_input_tokens: c.write, output_tokens: c.output });
    if (c.credits !== undefined) it.credits = c.credits;
    if (c.premium !== undefined) it.premium = c.premium;
    if (c.cwd) it.cwd = c.cwd;
    if (c.gitRoot) it.root = c.gitRoot;
    if (c.branch) it.branch = c.branch;
    return it;
  });
}

// ---------------------------------------------------------------------------
// OpenCode and Cline
// ---------------------------------------------------------------------------

/** A call's tokens as recorded usage: input uncached, cache reads and writes apart. */
const asUsage = (c: { input: number; read: number; write: number; output: number }): RecordedUsage => ({ input_tokens: c.input, cache_read_input_tokens: c.read, cache_creation_input_tokens: c.write, output_tokens: c.output });

/** OpenCode's model calls (opencode.ts), each at its model's list price. Throws SqliteUnavailableError when its database cannot be read here. */
export function opencodeSpend(since: number, until = Infinity, home = homedir()): SpendItem[] {
  const { calls, sqlite } = opencodeCalls(since, until, home);
  // A compaction is a measured request here (its own tokens), not Claude Code's estimate: no `compaction` mark.
  const items = calls.filter((c) => !isUnbilledModel(c.model)).map((c) => priced({ tool: "opencode", ts: c.ts, project: c.cwd ? projectName(c.cwd) : "opencode", session: c.session, ...(c.model ? { model: c.model } : {}), input: c.input, read: c.read, write: c.write, output: c.output, key: c.id, ...(c.cwd ? { cwd: c.cwd } : {}), ...(c.root ? { root: c.root } : {}) }, asUsage(c)));
  if (!sqlite) throw Object.assign(new SqliteUnavailableError("reading OpenCode's opencode.db needs SQLite: Node 22.13+ or the sqlite3 command"), { items });
  return items;
}

/** Cline's requests (cline.ts), each at its model's list price; one with no model is counted, not priced. */
export function clineSpend(since: number, until = Infinity, home = homedir()): SpendItem[] {
  return clineCalls(since, until, home).filter((c) => !isUnbilledModel(c.model)).map((c) => priced({ tool: "cline", ts: c.ts, project: c.cwd ? projectName(c.cwd) : "cline", session: c.session, ...(c.model ? { model: c.model } : {}), input: c.input, read: c.read, write: c.write, output: c.output, ...(c.cwd ? { cwd: c.cwd } : {}) }, asUsage(c)));
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export interface ToolSpend {
  tool: Tool;
  name: string;
  usd: number;
  requests: number;
  tokens: { input: number; read: number; write: number; output: number };
  /** What its subagents cost, inside `usd`: Claude Code's (the Agent tool's), Codex's spawned agents. */
  subagentUsd?: number;
  /** Claude Code: what its workflow agents cost, inside `usd`, and in how many workflow runs. */
  workflowUsd?: number;
  workflowRuns?: number;
  /** Cursor: priced without a cache split, an upper bound. */
  estimate?: boolean;
  /** Copilot CLI: the AI credits and premium requests it recorded, beside `usd` (which is the tokens at list price). */
  credits?: number;
  premium?: number;
  /** Requests whose model has no list price, counted but not in `usd`. */
  unpriced: number;
  unpricedTokens: number;
  unpricedModels: string[];
  /** Requests on a model the table prices only by its family (SpendItem.estimated): in `usd`, an estimate. */
  estimated?: { requests: number; usd: number; models: string[] };
}

export interface SpendRow { usd: number; requests: number; byTool: Partial<Record<Tool, number>> }

export interface SpendReport {
  days: number;
  since: number;
  until: number;
  usd: number;
  requests: number;
  tools: ToolSpend[];
  projects: Array<SpendRow & { project: string }>;
  /** By repository (`--by repo` or `--by branch`): a folder's git repository, else the project. Absent otherwise. */
  repos?: Array<SpendRow & { repo: string }>;
  /** By repository and branch (`--by branch`); a request whose tool records no branch has none. Absent otherwise. */
  branches?: Array<SpendRow & { repo: string; branch?: string }>;
  models: Array<SpendRow & { model: string }>;
  /** Every local day of the window, oldest first. */
  daily: Array<SpendRow & { day: string }>;
  /** The bill by what it paid for; web searches (Claude's, per use) only when there were any. */
  parts: { inputUsd: number; writeUsd: number; readUsd: number; outputUsd: number; webSearchUsd?: number };
  /** What billing modifiers added to the list prices, inside `usd` (fast mode, US-only, long-prompt tiers, web searches); absent when nothing. */
  modifiers?: Modifiers;
  /** Models whose price in the table changed on a day before some of their requests: those are priced at what the page said would follow, an estimate. */
  priceChanged?: Array<{ model: string; on: string; requests: number; usd: number }>;
  /** Claude Code's compactions, each one's own request estimated (no row records its usage): inside `usd`; absent when none. */
  compactions?: { requests: number; usd: number };
  /** Claude Code subagent replies whose rows never settled their output (2.1.284-2.1.299): the output estimated from their content, inside `usd`; absent when none. */
  unsettled?: { replies: number; tokens: number; usd: number };
  /** Claude Code: iterations billed beyond their request's top-level usage (the advisor's calls, attempts a fallback replaced), by type: inside `usd`; absent when none. */
  iterations?: Record<string, { calls: number; usd: number; models: string[] }>;
  /**
   * Claude Code's own figure (its `cost-state` records) beside ours, per
   * session wholly in the window that has one (ccost.ts); absent when none.
   */
  claudeCode?: { ccUsd: number; ourUsd: number; sessions: SessionGap[] };
  /**
   * Claude Code's subagent progress summaries, estimated (no transcript records them): NOT in `usd`.
   * `notesUsd` as short notes (served since November 2026), `forkUsd` as the whole context (before).
   * `smallCalls`: of `calls`, those on Claude Code 2.1.328+, notes on the small fast model in both figures (absent when none).
   * `routes`: the 2.1.328+ ones not on the Anthropic API, by form and why (absent when none): their figures are in both.
   * `set`: CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES is set there, since when unknown: not estimated.
   * Absent when no subagent got any.
   */
  progressSummaries?: { agents: number; calls: number; smallCalls?: number; routes?: ProgressSummaryEstimate["routes"]; notesUsd: number; forkUsd: number } | { set: string };
  sessions: Array<{ tool: Tool; project: string; session: string; model?: string; usd: number; requests: number; first: number; last: number }>;
  /**
   * Claude Code past the plan's limit, paid from usage credits (credits.ts):
   * its dollars and requests (`fromHeaders` as the API's replies said,
   * `inferred` from a window at 100%), `claudeUsd` all of Claude Code's,
   * `since` when the first such limit ran out. Inside `usd`; absent when none.
   */
  credits?: { usd: number; requests: number; claudeUsd: number; fromHeaders: number; inferred: number; since: number; offNow?: true };
  /**
   * Stretches in which Claude Code cut one model's cache to 5 minutes while
   * another kept 1 hour: that model's own limit ran out and usage credits
   * paid (credits.ts cacheStretchesOf, inferred). Main-thread requests only,
   * none the ledger already counts in `credits`; inside `usd`. Absent when none.
   */
  cacheCredits?: CacheStretch[];
  /** A tool that could not be read (Cursor without SQLite), and why. */
  skipped: Array<{ tool: Tool; reason: string }>;
}

/** The local calendar day of `ts`, "YYYY-MM-DD". */
export function localDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function add(map: Map<string, SpendRow>, key: string, it: SpendItem): void {
  const r = map.get(key) ?? map.set(key, { usd: 0, requests: 0, byTool: {} }).get(key)!;
  r.usd += it.usd;
  if (!it.iteration) r.requests++;
  r.byTool[it.tool] = (r.byTool[it.tool] ?? 0) + it.usd;
}

/** "1 run", "12 runs": workflow runs. */
const runsText = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "run" : "runs"}`;

/** Add up priced requests into the report. */
export function summarizeSpend(items: SpendItem[], days: number, since: number, until: number, skipped: SpendReport["skipped"] = []): SpendReport {
  const tools = new Map<Tool, ToolSpend>();
  const projects = new Map<string, SpendRow>(), models = new Map<string, SpendRow>(), daily = new Map<string, SpendRow>();
  const repos = new Map<string, SpendRow>(), branches = new Map<string, SpendRow>();
  let byPlace = false, byBranch = false;
  const sessions = new Map<string, SpendReport["sessions"][number]>();
  const sessionModels = new Map<string, Map<string, number>>();
  const parts: SpendReport["parts"] = { inputUsd: 0, writeUsd: 0, readUsd: 0, outputUsd: 0 };
  const runs = new Set<string>();
  const mods: Modifiers = { ...NO_MODIFIERS };
  const changed = new Map<string, NonNullable<SpendReport["priceChanged"]>[number]>();
  const compactions = { requests: 0, usd: 0 };
  const unsettled = { replies: 0, tokens: 0, usd: 0 };
  const iterations: NonNullable<SpendReport["iterations"]> = {};
  for (const it of items) {
    if (it.compaction) { compactions.requests++; compactions.usd += it.usd; }
    if (it.unsettled) { unsettled.replies++; unsettled.tokens += it.unsettled; unsettled.usd += it.output > 0 ? (it.outputUsd * it.unsettled) / it.output : 0; }
    if (it.iteration) {
      const x = (iterations[it.iteration] ??= { calls: 0, usd: 0, models: [] });
      x.calls++;
      x.usd += it.usd;
      if (it.model && !x.models.includes(it.model)) x.models.push(it.model);
    }
    if (it.modifiers) addModifiers(mods, it.modifiers);
    if (it.changedOn) {
      const k = `${it.model}\u0000${it.changedOn}`;
      const c = changed.get(k) ?? changed.set(k, { model: it.model ?? "unknown", on: it.changedOn, requests: 0, usd: 0 }).get(k)!;
      c.requests++;
      c.usd += it.usd;
    }
    const t = tools.get(it.tool) ?? tools.set(it.tool, { tool: it.tool, name: TOOL_NAME[it.tool], usd: 0, requests: 0, tokens: { input: 0, read: 0, write: 0, output: 0 }, unpriced: 0, unpricedTokens: 0, unpricedModels: [], ...(it.tool === "cursor" ? { estimate: true } : {}), ...(it.tool === "claude" ? { subagentUsd: 0 } : {}) }).get(it.tool)!;
    t.usd += it.usd;
    if (!it.iteration) t.requests++;
    t.tokens.input += it.input; t.tokens.read += it.read; t.tokens.write += it.write; t.tokens.output += it.output;
    if (it.subagent) t.subagentUsd = (t.subagentUsd ?? 0) + it.usd;
    if (it.credits !== undefined) t.credits = (t.credits ?? 0) + it.credits;
    if (it.premium !== undefined) t.premium = (t.premium ?? 0) + it.premium;
    if (it.workflow) {
      t.workflowUsd = (t.workflowUsd ?? 0) + it.usd;
      runs.add(it.workflow);
      t.workflowRuns = runs.size;
    }
    if (!it.priced) {
      t.unpriced++;
      t.unpricedTokens += it.input + it.read + it.write + it.output;
      const m = it.model ?? "unknown";
      if (!t.unpricedModels.includes(m)) t.unpricedModels.push(m);
    } else if (it.estimated && !it.changedOn) {
      const e = (t.estimated ??= { requests: 0, usd: 0, models: [] });
      e.requests++;
      e.usd += it.usd;
      const m = it.model ?? "unknown";
      if (!e.models.includes(m)) e.models.push(m);
    }
    add(projects, it.project, it);
    if (it.repo !== undefined) {
      byPlace = true;
      if (it.branch) byBranch = true;
      add(repos, it.repo, it);
      add(branches, `${it.repo}\u0000${it.branch ?? ""}`, it);
    }
    add(models, it.model ?? "unknown", it);
    add(daily, localDay(it.ts), it);
    parts.inputUsd += it.inputUsd; parts.writeUsd += it.writeUsd; parts.readUsd += it.readUsd; parts.outputUsd += it.outputUsd;
    const sk = `${it.tool}\u0000${it.session}`;
    const s = sessions.get(sk) ?? sessions.set(sk, { tool: it.tool, project: it.project, session: it.session, usd: 0, requests: 0, first: it.ts, last: it.ts }).get(sk)!;
    s.usd += it.usd;
    if (!it.iteration) s.requests++;
    s.first = Math.min(s.first, it.ts);
    s.last = Math.max(s.last, it.ts);
    if (it.model) {
      const ms = sessionModels.get(sk) ?? sessionModels.set(sk, new Map()).get(sk)!;
      ms.set(it.model, (ms.get(it.model) ?? 0) + it.usd);
    }
  }
  // Each session's model: the one it spent most on.
  for (const [sk, ms] of sessionModels) sessions.get(sk)!.model = [...ms].sort((a, b) => b[1] - a[1])[0][0];
  const byUsd = <T extends { usd: number; requests: number }>(a: T, b: T) => b.usd - a.usd || b.requests - a.requests;
  // Every day of the window, the empty ones too: a day off reads as a day off.
  const days_: SpendReport["daily"] = [];
  const s0 = new Date(since);
  for (const d = new Date(s0.getFullYear(), s0.getMonth(), s0.getDate()); d.getTime() <= until; d.setDate(d.getDate() + 1)) {
    const day = localDay(d.getTime());
    days_.push({ day, ...(daily.get(day) ?? { usd: 0, requests: 0, byTool: {} }) });
  }
  if (mods.webSearchUsd > 0) parts.webSearchUsd = mods.webSearchUsd;
  return {
    days, since, until,
    usd: items.reduce((n, it) => n + it.usd, 0),
    requests: items.filter((it) => !it.iteration).length,
    tools: TOOLS.filter((t) => tools.has(t)).map((t) => tools.get(t)!).sort(byUsd),
    projects: [...projects].map(([project, r]) => ({ project, ...r })).sort(byUsd),
    ...(byPlace ? {
      repos: [...repos].map(([repo, r]) => ({ repo, ...r })).sort(byUsd),
      ...(byBranch ? { branches: [...branches].map(([k, r]) => { const [repo, branch] = k.split("\u0000"); return { repo, ...(branch ? { branch } : {}), ...r }; }).sort(byUsd) } : {}),
    } : {}),
    models: [...models].map(([model, r]) => ({ model, ...r })).sort(byUsd),
    daily: days_,
    parts,
    ...(anyModifier(mods) ? { modifiers: mods } : {}),
    ...(changed.size ? { priceChanged: [...changed.values()].sort((a, b) => b.usd - a.usd) } : {}),
    ...(compactions.requests ? { compactions } : {}),
    ...(unsettled.replies ? { unsettled } : {}),
    ...(Object.keys(iterations).length ? { iterations } : {}),
    sessions: [...sessions.values()].sort(byUsd),
    skipped,
  };
}

export interface SpendOptions {
  home?: string;
  /** Group by repository, or by repository and branch, besides project: reads where each request ran (spendplace.ts). */
  by?: "project" | "repo" | "branch";
  /** Claude Code transcripts to read instead of every one written in the window (tests). */
  claudePaths?: string[];
  onProgress?: (done: number, total: number) => void;
  now?: number;
  /**
   * The progress summaries' estimate: the fork gate, when the variable turned them off
   * (fix's record), or where it is set with no record (then not estimated); false: none.
   */
  progress?: false | (Pick<ProgressOptions, "forkGateOff" | "offSince" | "route"> & { set?: string });
  /** The limits ledger to read for requests past the plan's limit (tests); default ~/.claude's. */
  limitsLogPath?: string;
  /** `~/.claude.json`'s extra-usage word (tests); null: none. Default read from `home`. */
  extraUsage?: ExtraUsage | null;
}

/** The subagent progress summaries Claude Code wrote in the window, for the report. */
function claudeProgressSummaries(since: number, until: number, tops: string[] | undefined, o: Exclude<SpendOptions["progress"], false>): SpendReport["progressSummaries"] {
  if (o?.set && o.offSince === undefined) return { set: o.set };
  const files = claudeUsageFiles(since, tops).filter((f) => f.subagent && !f.run).map((f) => f.file);
  const e = estimateProgressSummaries(files, { since, until, forkGateOff: o?.forkGateOff, offSince: o?.offSince, route: o?.route });
  return e.calls ? { agents: e.summarized, calls: e.calls, ...(e.smallCalls ? { smallCalls: e.smallCalls } : {}), ...(e.routes?.length ? { routes: e.routes } : {}), notesUsd: e.notesUsd, forkUsd: e.forkUsd } : undefined;
}

/**
 * The longest window: ten years, older than any history these tools keep.
 * Unbounded, `--days 10000000` listed every empty day of it (51 s, and
 * --json died on a string too long), and 1e9 days fell off the calendar.
 */
export const MAX_SPEND_DAYS = 3650;

/**
 * One Claude Code session's comparison with Claude Code's own figure (ccost.ts):
 * its transcript and its subagents', to its last `cost-state`; when it
 * continues another session of its folder (ccost.ts continuedSessions), from
 * where that one's record ends, its total left out. Undefined when it has
 * none, or cannot be read.
 */
export function claudeCodeSession(top: string): SessionGap | undefined {
  try {
    const session = basename(top, ".jsonl");
    return compareSessions([top, ...continuationPeers(top)], claudeSpend(0, Infinity, [top])).find((g) => g.session === session);
  } catch {
    return undefined;
  }
}

/**
 * A session's requests priced past the day their model's price ended or
 * changed, said as `spend` says it: which price, and the one used instead.
 * Undefined when none (or the transcript cannot be read).
 */
export function sessionPriceEnded(top: string): string | undefined {
  try {
    const items = claudeSpend(0, Infinity, [top]).filter((it) => it.changedOn);
    if (!items.length) return undefined;
    const n = items.length;
    return `${n.toLocaleString("en-US")} ${n === 1 ? "request" : "requests"} (${usd(items.reduce((s, it) => s + it.usd, 0))}) priced past the day ${n === 1 ? "its" : "their"} model's price ended or changed: ${priceChangedText(items.map((it) => [it.model ?? "unknown", it.changedOn!]))}.`;
  } catch {
    return undefined;
  }
}

/** Every request of the last `days` days, every tool on this machine, and what could not be read. */
export function collectSpend(days = 30, opts: SpendOptions = {}): { items: SpendItem[]; days: number; since: number; until: number; skipped: SpendReport["skipped"] } {
  days = Math.min(days, MAX_SPEND_DAYS);
  const until = opts.now ?? Date.now();
  const since = until - days * DAY;
  const home = opts.home ?? homedir();
  const place = opts.by === "repo" || opts.by === "branch";
  // A subagent's transcript read once for its usage and its timeline (the progress summaries).
  if (opts.progress !== false) prescan([{ paths: claudeUsageFiles(since, opts.claudePaths).filter((f) => f.subagent && !f.run).map((f) => f.file), extractors: [USAGE_ROWS, PROGRESS_ROWS] }]);
  // Grouped by where it ran: each transcript read once for its usage and its places.
  if (place) prescan([{ paths: claudeUsageFiles(since, opts.claudePaths).map((f) => f.file), extractors: [USAGE_ROWS, CLAUDE_PLACE_ROWS] }]);
  const items: SpendItem[] = [...claudeSpend(since, until, opts.claudePaths, opts.onProgress, place), ...codexSpend(since, until, home), ...geminiSpend(since, until, home), ...copilotSpend(since, until, home)];
  const skipped: SpendReport["skipped"] = [];
  try {
    items.push(...cursorSpend(since, until));
  } catch (e) {
    if (e instanceof SqliteUnavailableError) skipped.push({ tool: "cursor", reason: "reading Cursor's history needs SQLite: Node 22.13+ or the sqlite3 command" });
  }
  try {
    items.push(...opencodeSpend(since, until, home));
  } catch (e) {
    // Its JSON files still count; its database needs SQLite.
    items.push(...((e as { items?: SpendItem[] }).items ?? []));
    if (e instanceof SqliteUnavailableError) skipped.push({ tool: "opencode", reason: "reading OpenCode's opencode.db needs SQLite: Node 22.13+ or the sqlite3 command" });
  }
  items.push(...clineSpend(since, until, home));
  // A request's repository: its git root's or folder's (spendplace.ts), else its project as named here.
  if (place) for (const it of items) {
    it.repo = it.root || it.cwd ? repoName((it.root ?? it.cwd)!, home) : it.project;
    if (opts.by === "repo") delete it.branch;
  }
  return { items, days, since, until, skipped };
}

/** The last `days` days, every tool on this machine. A tool with nothing on disk is just absent. */
export function spendReport(days = 30, opts: SpendOptions = {}): SpendReport {
  const { items, since, until, skipped, days: d } = collectSpend(days, opts);
  days = d;
  const report = summarizeSpend(items, days, since, until, skipped);
  // Claude Code's own figure beside ours, on the sessions wholly in the window that recorded one.
  const tops = [...new Set(claudeUsageFiles(since, opts.claudePaths).filter((f) => !f.subagent).map((f) => f.top))];
  const gaps = compareSessions(tops, items, since, until);
  if (gaps.length) report.claudeCode = { ccUsd: gaps.reduce((n, g) => n + g.ccUsd, 0), ourUsd: gaps.reduce((n, g) => n + g.ourUsd, 0), sessions: gaps };
  // Claude Code past the plan's limit: only when the limits ledger says a limit ran out or credits were in use.
  const inp = creditsInputs(since, { now: until, logPath: opts.limitsLogPath, extraUsage: opts.extraUsage, home: opts.home });
  if (!nothingPast(inp)) {
    const claude = items.filter((it) => it.tool === "claude" && it.ts >= since && it.ts <= until);
    const c = creditsOf(claude, inp);
    if (c.requests) report.credits = { usd: c.usd, requests: c.requests, claudeUsd: claude.reduce((n, it) => n + it.usd, 0), fromHeaders: c.fromHeaders, inferred: c.inferred, since: c.episodes[0].ranOutAt, ...(c.offNow ? { offNow: true as const } : {}) };
  }
  // A model whose cache Claude Code cut to 5 minutes while another kept 1 hour: past its own limit (J1).
  const stretches = cacheCredits(since, { now: until, inputs: inp, ...(opts.claudePaths ? { claudePaths: opts.claudePaths } : {}), ...(opts.home ? { home: opts.home } : {}), ...(opts.extraUsage !== undefined ? { extraUsage: opts.extraUsage } : {}) });
  if (stretches.length) report.cacheCredits = stretches;
  const progress = opts.progress === false ? undefined : claudeProgressSummaries(since, until, opts.claudePaths, opts.progress);
  return progress ? { ...report, progressSummaries: progress } : report;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** What an iteration type is, in the report's words. */
const ITERATION_NAME: Record<string, [string, string]> = { advisor_message: ["advisor call", "advisor calls"], message: ["attempt a fallback model replaced", "attempts a fallback model replaced"], fallback_message: ["fallback attempt replaced again", "fallback attempts replaced again"], compaction: ["server-side compaction", "server-side compactions"] };

/** The summaries' low and high figures are one (every form known). */
const oneFigure = (ps: { notesUsd: number; forkUsd: number }) => ps.forkUsd - ps.notesUsd < 0.005;

/** `text` in lines of at most 80 characters: the first indented by `first`, the rest by `rest`. */
function wrapLines(text: string, first: string, rest: string): string[] {
  const out: string[] = [];
  let line = first;
  for (const w of text.split(" ")) {
    if (line.trim() && (line + " " + w).length > 80) {
      out.push(line);
      line = rest + w;
    } else line = line.trim() ? `${line} ${w}` : line + w;
  }
  if (line.trim()) out.push(line);
  return out;
}

export const usd = (n: number) => (n >= 100 ? `$${Math.round(n).toLocaleString("en-US")}` : n > 0 && n < 0.005 ? "<$0.01" : `$${n.toFixed(2)}`);
const share = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDay = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(8, 10)}`;
/**
 * `s` in at most `n` characters, cut in the middle: a folder's distinguishing
 * part is usually its end ("…-20261201-022003-repo"), so both ends show. A
 * cut lands on a "-" where one is near, so neither end starts mid-word.
 */
export function clipMiddle(s: string, n: number): string {
  if (s.length <= n) return s;
  if (n < 8) return s.slice(0, n - 1) + "…";
  const keep = n - 1;
  let head = s.slice(0, Math.ceil(keep * 0.4));
  const h = head.lastIndexOf("-");
  if (h >= head.length / 2) head = head.slice(0, h);
  let tail = s.slice(s.length - (keep - head.length));
  const t = tail.indexOf("-");
  if (t >= 0 && t < tail.length / 3) tail = tail.slice(t + 1);
  return `${head}…${tail}`;
}
const clip = clipMiddle;

/** A project row as `spend` lists it: one folder, or many folded into one (`folders`). */
export interface ProjectLine extends SpendRow { name: string; folders?: number }

/** Folders folded into one row: at least this many, under a shared name at least this long. */
const FOLD_MIN = 5;
const FOLD_PREFIX = 16;

/**
 * A folder's name past the shared part looks generated, as one-off run and
 * temporary folders are: a run of 3+ digits (a date, a time, a number) or a
 * token mixing letters and digits ("03t3yhdj", "cd94bb08").
 */
const generated = (rest: string) => /\d{3,}/.test(rest) || rest.split("-").some((t) => t.length >= 6 && /\d/.test(t) && /[a-z]/i.test(t));

/**
 * The project rows with one-off folders folded together. A batch of `claude
 * -p` runs or a test harness makes a folder per run
 * ("tech-…-agent-runs-cb001-…-20261130-231339-repo"), each one a project
 * row: on the author's week, 171 of them listed as four identical cut-off
 * names and "… and 167 more", $377 between them. Rows whose names share a
 * prefix of FOLD_PREFIX+ characters (at a "-"), FOLD_MIN+ of them, splitting
 * three or more ways right after it, and most of them generated past it
 * fold into one row, "<prefix>*" with how many folders. A folder named
 * exactly the prefix is a project of its own and stays. Folders of ordinary
 * names (repos under one parent) do not fold: their names are not generated.
 */
export function foldProjects(rows: Array<SpendRow & { project: string }>): ProjectLine[] {
  type Node = { names: number[]; kids: Map<string, Node>; ends: number[] };
  const root: Node = { names: [], kids: new Map(), ends: [] };
  rows.forEach((r, i) => {
    let n = root;
    for (const t of r.project.split("-")) {
      n = n.kids.get(t) ?? n.kids.set(t, { names: [], kids: new Map(), ends: [] }).get(t)!;
      n.names.push(i);
    }
    n.ends.push(i);
  });
  const folded = new Map<number, string>();
  const visit = (n: Node, prefix: string) => {
    if (n !== root) {
      const below = n.names.filter((i) => !n.ends.includes(i));
      const p = `${prefix}-`;
      if (p.length >= FOLD_PREFIX && below.length >= FOLD_MIN && n.kids.size >= 3 && below.filter((i) => generated(rows[i].project.slice(p.length))).length * 3 >= below.length * 2) {
        for (const i of below) folded.set(i, p);
        return;
      }
    }
    for (const [t, k] of n.kids) visit(k, n === root ? t : `${prefix}-${t}`);
  };
  visit(root, "");
  const out: ProjectLine[] = [];
  const groups = new Map<string, ProjectLine>();
  rows.forEach((r, i) => {
    const p = folded.get(i);
    if (p === undefined) { out.push({ name: r.project, usd: r.usd, requests: r.requests, byTool: { ...r.byTool } }); return; }
    const g = groups.get(p) ?? groups.set(p, { name: `${p}*`, usd: 0, requests: 0, byTool: {}, folders: 0 }).get(p)!;
    g.usd += r.usd;
    g.requests += r.requests;
    g.folders! += 1;
    for (const [t, v] of Object.entries(r.byTool) as Array<[Tool, number]>) g.byTool[t] = (g.byTool[t] ?? 0) + v;
  });
  return [...out, ...groups.values()].sort((a, b) => b.usd - a.usd || b.requests - a.requests);
}

/** "fast mode +$4.10, US-only +$0.93, web searches $0.12 (12), long-prompt tier +$0.40": what each billing modifier added, the ones that added anything. */
export function modifiersText(m: Modifiers): string {
  return [
    m.fastUsd > 0 ? `fast mode +${usd(m.fastUsd)}` : "",
    m.geoUsd > 0 ? `US-only +${usd(m.geoUsd)}` : "",
    m.webSearches > 0 ? `web searches ${usd(m.webSearchUsd)} (${m.webSearches.toLocaleString("en-US")})` : "",
    m.longUsd > 0 ? `long-prompt tier +${usd(m.longUsd)}` : "",
  ].filter(Boolean).join(", ");
}

/** AI credits or premium requests: whole above 100, else to two places. */
const creditsText = (n: number) => (n >= 100 ? Math.round(n).toLocaleString("en-US") : String(Math.round(n * 100) / 100));

/**
 * Claude Code's dollars split at the plan's limit: what ran past it on usage
 * credits, and the rest, inside the plan.
 */
export function creditsSplitLines(c: NonNullable<SpendReport["credits"]>, now: number): string[] {
  const n = `${c.requests.toLocaleString("en-US")} ${c.requests === 1 ? "request" : "requests"}`;
  const how = !c.inferred ? "paid from usage credits"
    // Extra usage reads off now (credits.ts paidSpans): an inference, Fable left out.
    : c.offNow && !c.fromHeaders ? "probably on usage credits (inferred)"
    : !c.fromHeaders ? "likely paid from usage credits (inferred from 100% readings)" : `paid from usage credits (${c.inferred.toLocaleString("en-US")} inferred from 100% readings)`;
  return [
    "",
    `Past your plan's limit since ${whenText(c.since, now).replace(/^(at|on) /, "")}: ${usd(c.usd)} of Claude Code's ${usd(c.claudeUsd)},`,
    `  ${n}, ${how},`,
    `  ${orgRates() ? "at your rates above (an estimate)" : AT_LIST_PRICES}. The other ${usd(Math.max(0, c.claudeUsd - c.usd))} was inside the plan.`,
    ...(c.offNow ? ["  Extra usage reads off now, so this is an inference; Fable is left out (its", "  own weekly allowance may have paid)."] : []),
    "  `context-doctor limits` says when each limit ran out.",
  ];
}

/** The full report, kept within 80 columns. `top`: rows per list. Grouped by repository or branch instead of project when the report has them (`--by`). */
export function renderSpend(r: SpendReport, top = 8): string {
  const lines: string[] = [];
  if (r.requests === 0) {
    lines.push(`No usage in the last ${r.days} days from ${TOOLS.map((t) => TOOL_NAME[t]).join(", ").replace(/, ([^,]+)$/, " or $1")} on this machine.`);
    for (const s of r.skipped) lines.push(`${TOOL_NAME[s.tool]} not read: ${s.reason}.`);
    return lines.join("\n");
  }
  lines.push("What your AI coding cost, across every tool here");
  lines.push(`Last ${r.days === 1 ? "day" : `${r.days} days`}, ${spendBasis()}`);
  const org = orgRatesLine();
  if (org) lines.push(org);
  const ahead = managedSourcesLine();
  if (ahead) lines.push(ahead);
  lines.push("─".repeat(60));
  for (const t of r.tools) {
    const unit = t.tool === "cursor" ? "replies" : "requests";
    const notes = [t.estimate ? "estimate, no cache split" : t.subagentUsd ? `subagents ${usd(t.subagentUsd)}` : "", t.credits !== undefined ? `${creditsText(t.credits)} AI credits` : "", t.workflowUsd ? `workflows ${usd(t.workflowUsd)} (${runsText(t.workflowRuns ?? 0)})` : "", t.unpriced ? `${t.unpriced.toLocaleString("en-US")} not priced` : ""].filter(Boolean);
    const note = notes.length ? `  ${notes.join(", ")}` : "";
    lines.push(`${t.name.padEnd(14)}${`${t.estimate ? "~" : ""}${usd(t.usd)}`.padStart(11)}  ${`${t.requests.toLocaleString("en-US")} ${unit}`.padEnd(16)}${note}`);
  }
  if (r.tools.length > 1) lines.push(`${"Total".padEnd(14)}${usd(r.usd).padStart(11)}`);
  if (r.credits) lines.push(...creditsSplitLines(r.credits, r.until));
  if (r.cacheCredits?.length) {
    lines.push("");
    for (const c of r.cacheCredits) lines.push(...wrapLines(cacheStretchLine(c), "", "  "));
  }

  const list = (title: string, rows: Array<{ name: string; usd: number; tail?: string }>, more: number) => {
    lines.push("", title);
    for (const x of rows) lines.push(`  ${clip(x.name, 34).padEnd(34)}${usd(x.usd).padStart(10)}  ${share(x.usd, r.usd).padStart(4)}${x.tail ? `  ${x.tail}` : ""}`);
    if (more > 0) lines.push(`  … and ${more} more`);
  };
  const toolsOf = (byTool: Partial<Record<Tool, number>>) => (r.tools.length > 1 ? TOOLS.filter((t) => (byTool[t] ?? 0) > 0).map((t) => TOOL_NAME[t]).join(", ") : undefined);
  if (r.branches) list("By branch", r.branches.slice(0, top).map((b) => ({ name: `${b.repo} ${b.branch ?? "(no branch)"}`, usd: b.usd, tail: toolsOf(b.byTool) })), r.branches.length - top);
  else if (r.repos) list("By repository", r.repos.slice(0, top).map((p) => ({ name: p.repo, usd: p.usd, tail: toolsOf(p.byTool) })), r.repos.length - top);
  else {
    // One-off run folders fold into one row each batch, its folder count beside it.
    const projects = foldProjects(r.projects);
    list("By project", projects.slice(0, top).map((p) => ({ name: p.name, usd: p.usd, tail: [p.folders ? `${p.folders.toLocaleString("en-US")} folders` : "", toolsOf(p.byTool) ?? ""].filter(Boolean).join("; ") || undefined })), projects.length - top);
  }
  // A model with no list price reads "not priced", not a $0.00 that looks free.
  const unpricedModels = new Set(r.tools.flatMap((t) => t.unpricedModels));
  // One priced by its family's row reads as the estimate it is.
  const estimatedModels = new Set(r.tools.flatMap((t) => t.estimated?.models ?? []));
  // One priced past the day its price changed, likewise.
  const changedOn = new Map((r.priceChanged ?? []).map((c) => [c.model, c.on]));
  list("By model", r.models.slice(0, top).map((m) => ({ name: m.model, usd: m.usd, ...(m.usd === 0 && unpricedModels.has(m.model) ? { tail: `not priced, ${m.requests.toLocaleString("en-US")} ${m.requests === 1 ? "request" : "requests"}` } : estimatedModels.has(m.model) ? { tail: "estimate: its family's price" } : changedOn.has(m.model) ? { tail: `estimate: price ${priceEndWord(m.model)} ${changedOn.get(m.model)}` } : {}) })), r.models.length - top);

  // The last two weeks of the window, a bar each, scaled to the busiest.
  const recent = r.daily.slice(-14);
  const peak = Math.max(...recent.map((d) => d.usd), 0);
  lines.push("", `By day${r.daily.length > recent.length ? " (last 14; all in --json)" : ""}`);
  for (const d of recent) lines.push(`  ${shortDay(d.day)}  ${usd(d.usd).padStart(9)}  ${peak > 0 ? "▮".repeat(Math.round((d.usd / peak) * 30)) : ""}`);

  lines.push("", "Where it goes");
  const parts: Array<[string, number]> = [["cache writes", r.parts.writeUsd], ["cache reads", r.parts.readUsd], ["output", r.parts.outputUsd], ["uncached input", r.parts.inputUsd], ["web searches", r.parts.webSearchUsd ?? 0]];
  const partText = parts.filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${usd(v)} (${share(v, r.usd)})`);
  for (let i = 0; i < partText.length; i += 2) lines.push(`  ${partText.slice(i, i + 2).join(", ")}`);
  // What the requests' own billing added to the list rates, already in the parts above.
  if (r.modifiers) lines.push(`  Of it, billed above list rates: ${modifiersText(r.modifiers)}`);
  // A compaction's own request is in no row's usage: estimated from the context it read and the summary it wrote.
  if (r.compactions) lines.push(`  Of it, ${r.compactions.requests.toLocaleString("en-US")} Claude Code ${r.compactions.requests === 1 ? "compaction's own request" : "compactions' own requests"} ${usd(r.compactions.usd)}, an estimate (no row records their usage)`);
  if (r.unsettled) lines.push(`  Of it, ${usd(r.unsettled.usd)} output of ${r.unsettled.replies.toLocaleString("en-US")} subagent ${r.unsettled.replies === 1 ? "reply" : "replies"} whose rows Claude Code never settled (2.1.284-2.1.299), an estimate from ${r.unsettled.replies === 1 ? "its" : "their"} content`);
  // Calls inside a request that its usage totals leave out: the advisor's, an attempt a fallback replaced.
  for (const [type, x] of Object.entries(r.iterations ?? {})) lines.push(`  Of it, ${x.calls.toLocaleString("en-US")} ${ITERATION_NAME[type]?.[x.calls === 1 ? 0 : 1] ?? `"${type}" iterations`} ${usd(x.usd)} (${x.models.slice(0, 2).join(", ")}), beyond their requests' usage totals`);
  const claude = r.tools.find((t) => t.tool === "claude");
  if (claude?.subagentUsd) lines.push(`  Claude Code subagents ${usd(claude.subagentUsd)} (${share(claude.subagentUsd, r.usd)}): context-doctor subagents says which paid off`);
  // Side requests no transcript records: a range, outside the total.
  const ps = r.progressSummaries;
  if (ps && "calls" in ps) {
    lines.push(`  Not in it: ~${ps.calls.toLocaleString("en-US")} subagent progress summaries (${ps.agents} background ${ps.agents === 1 ? "agent" : "agents"}), an estimate:`);
    if (ps.smallCalls === ps.calls) lines.push(`  ${usd(ps.notesUsd)}, short notes on ${SMALL_NAME} (Claude Code ${SMALL_NOTES_SINCE}+); in no transcript`);
    else if (ps.routes?.length) {
      // 2.1.328+ off the Anthropic API: each form with its count and why, wrapped.
      lines.push(`  ${oneFigure(ps) ? usd(ps.forkUsd) : `${usd(ps.notesUsd)} to ${usd(ps.forkUsd)}`}; no transcript records them. How each was sent:`);
      if (ps.smallCalls) lines.push(`  - ${ps.smallCalls.toLocaleString("en-US")}: ${formWords("haiku")} (Claude Code ${SMALL_NOTES_SINCE}+)`);
      for (const g of ps.routes) lines.push(...wrapLines(`- ${g.calls.toLocaleString("en-US")}: ${formWords(g.form)}${g.form === "range" ? `, ${usd(g.lowUsd)} to ${usd(g.highUsd)}: context-doctor cannot tell which` : `, ${usd(g.highUsd)}`}. Why: ${g.why}.`, "  ", "    "));
      const old = ps.calls - (ps.smallCalls ?? 0) - ps.routes.reduce((n, g) => n + g.calls, 0);
      if (old > 0) lines.push(`  - ${old.toLocaleString("en-US")}: before Claude Code ${SMALL_NOTES_SINCE}, notes (low) or the whole context`);
    } else {
      lines.push(`  ${usd(ps.notesUsd)} as notes, ${usd(ps.forkUsd)} at the whole context; no transcript records them`);
      if (ps.smallCalls) lines.push(`  (${ps.smallCalls.toLocaleString("en-US")} of them on Claude Code ${SMALL_NOTES_SINCE}+: notes on ${SMALL_NAME} either way)`);
    }
  } else if (ps) lines.push(`  Subagent progress summaries: not estimated, ${PROGRESS_SUMMARIES_ENV} is set in ${ps.set}`);
  if (claude?.workflowUsd) lines.push(`  Claude Code workflow agents ${usd(claude.workflowUsd)} (${share(claude.workflowUsd, r.usd)}), in ${runsText(claude.workflowRuns ?? 0)}`);
  lines.push("  Biggest sessions:");
  for (const s of r.sessions.slice(0, Math.min(top, 5))) {
    const when = shortDay(localDay(s.last));
    lines.push(`  ${usd(s.usd).padStart(9)}  ${clip(s.project, 26).padEnd(26)} ${clip(s.model ?? "", 18).padEnd(18)} ${when}${r.tools.length > 1 ? `  ${TOOL_NAME[s.tool]}` : ""}`);
  }

  const notes: string[] = [];
  for (const t of r.tools) {
    if (t.unpriced === 0) continue;
    const auto = t.tool === "cursor" && t.unpricedModels.every((m) => m === "default" || m === "auto");
    notes.push(`${t.unpriced.toLocaleString("en-US")} ${t.name} ${t.tool === "cursor" ? "replies" : "requests"} (${formatTokens(t.unpricedTokens)} tokens) not priced:`);
    notes.push(`  ${auto ? "on Auto, which Cursor bills from your plan with no list price" : `no list price for ${t.unpricedModels.slice(0, 3).join(", ")}`}.`);
  }
  for (const t of r.tools) {
    if (!t.estimated) continue;
    const n = t.estimated.requests;
    notes.push(`${n.toLocaleString("en-US")} ${t.name} ${t.tool === "cursor" ? (n === 1 ? "reply" : "replies") : n === 1 ? "request" : "requests"} (${usd(t.estimated.usd)}) priced as ${n === 1 ? "its" : "their"} model's family, an estimate:`);
    notes.push(`  no list price of its own for ${t.estimated.models.slice(0, 3).join(", ")}${t.estimated.models.length > 3 ? " and others" : ""}.`);
  }
  if (r.priceChanged) {
    const n = r.priceChanged.reduce((s, c) => s + c.requests, 0);
    notes.push(`${n.toLocaleString("en-US")} ${n === 1 ? "request" : "requests"} (${usd(r.priceChanged.reduce((s, c) => s + c.usd, 0))}) priced past the day ${n === 1 ? "its" : "their"} model's price changed, an estimate:`);
    notes.push(`  ${priceChangedText(r.priceChanged.map((c) => [c.model, c.on]))}.`);
  }
  if (r.tools.some((t) => t.estimate)) notes.push("Cursor records no cache split: its input is priced uncached, an upper bound.");
  const copilot = r.tools.find((t) => t.tool === "copilot");
  if (copilot) {
    // What Copilot itself counts, beside the tokens at list price: its plan bills credits, not tokens.
    const counted = [copilot.credits !== undefined ? `${creditsText(copilot.credits)} AI credits (${usd(copilot.credits / 100)} at $0.01)` : "", copilot.premium !== undefined ? `${creditsText(copilot.premium)} premium requests` : ""].filter(Boolean);
    notes.push(`Copilot CLI: its tokens at list price${counted.length ? `; Copilot counted ${counted.join(" and ")}` : ""}.`);
  }
  for (const s of r.skipped) notes.push(`${TOOL_NAME[s.tool]} not read: ${s.reason}.`);
  if (notes.length) lines.push("", ...notes);
  if (r.claudeCode) lines.push("", ...renderComparison(r.claudeCode.sessions));
  lines.push("", "As an API key is billed; on a subscription the same tokens come out");
  lines.push("of your plan's limits instead. Share yours: context-doctor spend --share");
  return withInvocation(lines.map((l) => l.trimEnd()).join("\n"));
}

/**
 * `spend --share`: totals only. No project names, paths or session ids, so
 * sharing it leaks nothing.
 */
export function renderSpendShare(r: SpendReport): string {
  if (r.requests === 0) return "context-doctor found no AI coding usage to measure yet.";
  const tools = r.tools.map((t) => `${t.name} ${t.estimate ? "~" : ""}${usd(t.usd)}${t.estimate ? " (estimate)" : ""}`).join(", ");
  const lines = [`My AI coding, last ${r.days === 1 ? "day" : `${r.days} days`}, ${spendBasis()}: ${usd(r.usd)}${r.tools.length > 1 ? ` (${tools})` : ` in ${r.tools[0].name}`}.`];
  const claude = r.tools.find((t) => t.tool === "claude");
  if (claude?.subagentUsd) lines.push(`Claude Code subagents: ${usd(claude.subagentUsd)} of it.`);
  if (claude?.workflowUsd) lines.push(`Claude Code workflow agents: ${usd(claude.workflowUsd)} of it, in ${runsText(claude.workflowRuns ?? 0)}.`);
  // Requests on a model with no list price are not in the total: said, so the total is not read as all of it.
  const unpriced = r.tools.reduce((n, t) => n + t.unpriced, 0);
  if (unpriced) lines.push(`Not in it: ${unpriced.toLocaleString("en-US")} ${unpriced === 1 ? "request" : "requests"} (${formatTokens(r.tools.reduce((n, t) => n + t.unpricedTokens, 0))} tokens) on models with no list price.`);
  const estimated = r.tools.reduce((n, t) => n + (t.estimated?.usd ?? 0), 0);
  if (r.tools.some((t) => t.estimated)) lines.push(`Of it, ${usd(estimated)} is on models priced as their family, an estimate.`);
  if (r.priceChanged) lines.push(`Of it, ${usd(r.priceChanged.reduce((s, c) => s + c.usd, 0))} is on models priced past the day their price changed, an estimate.`);
  if (r.modifiers) lines.push(`Billed above list rates: ${modifiersText(r.modifiers)}.`);
  const ps = r.progressSummaries;
  if (ps && "calls" in ps) lines.push(`Not in it: Claude Code's subagent progress summaries, which no transcript records: ${ps.smallCalls === ps.calls || oneFigure(ps) ? usd(ps.notesUsd) : `${usd(ps.notesUsd)}-${usd(ps.forkUsd)}`}, an estimate.`);
  const parts: Array<[string, number]> = [["cache writes", r.parts.writeUsd], ["cache reads", r.parts.readUsd], ["output", r.parts.outputUsd], ["uncached input", r.parts.inputUsd], ["web searches", r.parts.webSearchUsd ?? 0]];
  const [bigPart, bigUsd] = parts.sort((a, b) => b[1] - a[1])[0];
  const busiest = [...r.daily].sort((a, b) => b.usd - a.usd)[0];
  if (r.models[0] && r.usd > 0) lines.push(`Top model ${r.models[0].model} (${share(r.models[0].usd, r.usd)}); the biggest part is ${bigPart} (${share(bigUsd, r.usd)}); busiest day ${usd(busiest.usd)}.`);
  lines.push("Measured locally from my own history with context-doctor: npx context-doctor spend");
  return lines.join("\n");
}
