/**
 * Which MCP servers Claude Code hands context-doctor's mod, and how
 * (ROADMAP H3): the evidence `fix`'s desktop-tools-defer and `doctor` read
 * before anyone applies the lever.
 *
 * The mod's `tool.describe` hook (Claude Code 2.1.326+) sees each tool once
 * per session with its server's transport (`mcpServer.type`) and whether the
 * engine already lists it behind tool search (`isDeferred`). It keeps that in
 * memory, per server, and hands it to `context-doctor mod measure` after the
 * turn (the CLI it already runs), which appends one line per session here,
 * changes only: a second measure of the same session with the same servers
 * writes nothing. The mod draws nothing and moves nothing for this; with
 * CONTEXT_DOCTOR_DEFER_MCP unset it only watches.
 *
 * `~/.claude/.context-doctor-tools.jsonl` (beside the session-cost ledger),
 * capped as that one is: past 128 KB it keeps its newest 96 KB (a line is
 * ~400 bytes: months of sessions). Off: CONTEXT_DOCTOR_NO_COST_LOG=1, as the
 * session-cost ledger.
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { statePath } from "./ledger.js";
import { claudeDir } from "./claudedir.js";
import { rowsOf, type Extractor } from "./scan.js";
import { APP_TOOL_SERVERS, mcpServerOf } from "./mod/logic.js";

/** One server as the mod saw it in a session. */
export interface ToolServerSeen {
  server: string;
  /** `mcpServer.type`: stdio, http, sse, ws, sdk (in-process, the Desktop app's own), sse-ide, ws-ide, claudeai-proxy. */
  type: string;
  /** Its tools the engine described in that session. */
  tools: number;
  /**
   * Of them, the ones the engine already kept behind tool search, and the ones
   * the mod moved there (ROADMAP L4: Claude Code defers tool by tool, and a
   * server is often partly deferred). Absent on lines from plugins up to
   * 0.55.0, which kept only the two flags below; `withTranscriptCounts` fills
   * `deferred` in from the session's transcript where it can.
   */
  deferred?: number;
  moved?: number;
  /** Every one of them came already behind tool search (the engine's own rule). */
  deferredByHost: boolean;
  /** The mod put them behind tool search (CONTEXT_DOCTOR_DEFER_MCP named the server). */
  movedByUs: boolean;
}

/**
 * A server's tools sent whole in that session. `known` is false when the
 * line has no counts (an older plugin, no transcript) and the server was not
 * all behind tool search: then every tool is counted, an upper bound.
 */
export function wholeTools(s: ToolServerSeen): { whole: number; known: boolean } {
  if (typeof s.deferred === "number") return { whole: Math.max(0, s.tools - s.deferred - (s.moved ?? 0)), known: true };
  return s.deferredByHost || s.movedByUs ? { whole: 0, known: true } : { whole: s.tools, known: false };
}

/** One session's servers. */
export interface ToolsLine {
  ts: number;
  sid: string;
  /** `session.start`'s surface: desktop, terminal, vscode; absent when the engine gave none. */
  surface?: string;
  servers: ToolServerSeen[];
}

/** The release whose plugin first writes this ledger (H3): an older plugin never will, so `fix` says why it waits. */
export const TOOLS_LEDGER_SINCE = "0.51.0";

export function toolsLogPath(): string {
  return join(dirname(statePath()), ".context-doctor-tools.jsonl");
}

const ROTATE_AT = 128 * 1024;
const KEEP_BYTES = 96 * 1024;
const MAX_SERVERS = 60;

const NAME = /^[A-Za-z0-9_.-]{1,80}$/;
const TYPE = /^[a-z-]{1,20}$/;

const countOf = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(10_000, Math.round(v)) : undefined);

/** The servers as the mod sent them, cleaned: valid names and types only, each once, sorted by name. */
export function cleanServers(list: unknown): ToolServerSeen[] {
  if (!Array.isArray(list)) return [];
  const out = new Map<string, ToolServerSeen>();
  for (const s of list) {
    if (!s || typeof s !== "object") continue;
    const { server, type, tools, deferred, moved, deferredByHost, movedByUs } = s as Record<string, unknown>;
    if (typeof server !== "string" || !NAME.test(server) || typeof type !== "string" || !TYPE.test(type) || out.has(server)) continue;
    const n = typeof tools === "number" && Number.isFinite(tools) && tools >= 0 ? Math.min(10_000, Math.round(tools)) : 0;
    // The counts only when both are there and add up; else the line reads as an older plugin's.
    const d = countOf(deferred), m = countOf(moved);
    const counts = d !== undefined && m !== undefined && d + m <= n ? { deferred: d, moved: m } : {};
    out.set(server, { server, type, tools: n, ...counts, deferredByHost: deferredByHost === true, movedByUs: movedByUs === true });
    if (out.size >= MAX_SERVERS) break;
  }
  return [...out.values()].sort((a, b) => (a.server < b.server ? -1 : a.server > b.server ? 1 : 0));
}

function parseLine(line: string): ToolsLine | undefined {
  let e: any;
  try { e = JSON.parse(line); } catch { return undefined; }
  if (!e || typeof e !== "object" || typeof e.ts !== "number" || !Number.isFinite(e.ts) || typeof e.sid !== "string") return undefined;
  const servers = cleanServers(e.servers);
  if (!servers.length) return undefined;
  return { ts: e.ts, sid: e.sid, ...(typeof e.surface === "string" && TYPE.test(e.surface) ? { surface: e.surface } : {}), servers };
}

function tail(path: string, bytes: number): string {
  const size = statSync(path).size;
  const n = Math.min(size, bytes);
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, size - n);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Append a session's servers, unless its last line says the same (the mod
 * sends them again only when they changed, and a second window of the same
 * session may send them too). Never throws. True when a line was written.
 */
export function recordToolServers(line: { ts: number; sid: string; surface?: string; servers: unknown }, path = toolsLogPath()): boolean {
  if (!/^[\w.-]{1,100}$/.test(line.sid)) return false;
  const servers = cleanServers(line.servers);
  if (!servers.length) return false;
  const out: ToolsLine = { ts: line.ts, sid: line.sid, ...(line.surface && TYPE.test(line.surface) ? { surface: line.surface } : {}), servers };
  try {
    if (existsSync(path)) {
      let last: ToolsLine | undefined;
      for (const l of tail(path, 32 * 1024).split("\n")) {
        const p = parseLine(l);
        if (p && p.sid === out.sid) last = p;
      }
      if (last && JSON.stringify(last.servers) === JSON.stringify(out.servers)) return false;
    }
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path) && statSync(path).size > ROTATE_AT) {
      const text = tail(path, KEEP_BYTES);
      writeFileSync(path, text.slice(text.indexOf("\n") + 1));
    }
    appendFileSync(path, JSON.stringify(out) + "\n");
    return true;
  } catch {
    return false;
  }
}

/** Every line since `since`, each session's last only (a session's servers grow as they connect). */
export function readToolLines(since = 0, path = toolsLogPath()): ToolsLine[] {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return []; }
  const bySid = new Map<string, ToolsLine>();
  for (const l of text.split("\n")) {
    const p = parseLine(l);
    if (p && p.ts >= since) bySid.set(p.sid, p);
  }
  return [...bySid.values()].sort((a, b) => a.ts - b.ts);
}

/** A Desktop session: the surface says so, or (no surface given) the app's own servers are in it. */
export function isDesktopLine(l: ToolsLine): boolean {
  return l.surface === "desktop" || (l.surface === undefined && l.servers.some((s) => APP_TOOL_SERVERS.includes(s.server)));
}

/** The newest Desktop session the mod recorded, or undefined. */
export function newestDesktop(lines: ToolsLine[]): ToolsLine | undefined {
  return [...lines].reverse().find(isDesktopLine);
}

const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "5 of ccd_session's 7 tools" (counted), or "ccd_session's 7 tools" (a line without counts). */
const wholeText = (s: ToolServerSeen, first: boolean) => {
  const w = wholeTools(s);
  const unit = first ? ` tool${s.tools === 1 ? "" : "s"}` : "";
  return w.known ? `${w.whole} of ${s.server}'s ${s.tools}${unit}` : `${s.server}'s ${s.tools}${unit}`;
};

const list = (names: string[]) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/**
 * What the newest Desktop session says of the servers the lever would name:
 * those with tools sent whole (the setting reaches them), those Claude Code
 * already keeps all behind tool search (nothing to do), those the mod was
 * never shown (the setting would not reach them). Undefined with no Desktop
 * session on record: not yet known.
 */
export interface AppToolsVerdict {
  at: number;
  reach: ToolServerSeen[];
  hostDefers: ToolServerSeen[];
  unseen: string[];
}

export function appToolsVerdict(lines: ToolsLine[], servers: readonly string[]): AppToolsVerdict | undefined {
  const d = newestDesktop(lines);
  if (!d) return undefined;
  const reach: ToolServerSeen[] = [], hostDefers: ToolServerSeen[] = [], unseen: string[] = [];
  for (const name of servers) {
    const s = d.servers.find((x) => x.server === name);
    if (!s) unseen.push(name);
    else if (s.deferredByHost || (typeof s.deferred === "number" && s.deferred >= s.tools)) hostDefers.push(s);
    else reach.push(s);
  }
  return { at: d.ts, reach, hostDefers, unseen };
}

/** The verdict's sentences, for fix's lines. */
export function verdictLines(v: AppToolsVerdict): string[] {
  const out: string[] = [];
  const when = `your Desktop session of ${day(v.at)}`;
  if (v.reach.length) out.push(`Seen in ${when}: Claude Code sends ${list(v.reach.map((s, i) => wholeText(s, i === 0)))} whole${v.reach.every((s) => s.type === "sdk") ? " (in-process sdk servers)" : ""}, and tells context-doctor's mod which server each tool is from, so this setting reaches ${v.reach.length === 1 ? "it" : "them"}.`);
  if (v.hostDefers.length) out.push(`Claude Code already keeps ${list(v.hostDefers.map((s) => s.server))} behind tool search (${when}): nothing to move there.`);
  if (v.unseen.length) out.push(`Claude Code did not show context-doctor's mod ${list(v.unseen)}'s tools in ${when}, so the setting would not reach ${v.unseen.length === 1 ? "it" : "them"} there.`);
  return out;
}

/** Sessions in which the mod moved a server's tools behind tool search, and the first of them. */
export function movedSessions(lines: ToolsLine[]): { sessions: number; since?: number; servers: string[] } {
  const moved = lines.filter((l) => l.servers.some((s) => s.movedByUs));
  const servers = [...new Set(moved.flatMap((l) => l.servers.filter((s) => s.movedByUs).map((s) => s.server)))].sort();
  return { sessions: moved.length, ...(moved.length ? { since: moved[0].ts } : {}), servers };
}

/** Servers with tools sent whole named in doctor's line; past this many, the biggest are named and the rest counted. */
const NAMED_WHOLE = 6;

/** A connector's id as Claude Code names its server: a UUID (the Desktop app's claude.ai connectors). */
const CONNECTOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `doctor`'s line: how many tools the newest Desktop session handed the mod,
 * how many of them Claude Code already keeps behind tool search, and the
 * servers whose tools are sent whole, each as "7 of 41", most tools sent
 * whole first, with what desktop-tools-defer would do with them. Claude Code
 * defers tool by tool (ROADMAP L4): a server it keeps mostly behind tool
 * search (claude-artifacts, 7 of 41 whole on the author's Dec 4 session) was
 * named first as "41 tools sent whole". `names`: a connector's id to the name
 * the person gave it (appConnectorNames); an id with none reads as
 * "connector <first 8>". On a line without counts (a plugin up to 0.55.0,
 * no transcript to fill them in) a server not all behind tool search is
 * counted whole, "up to". A fact, not a fault. Undefined when the mod
 * recorded no Desktop session.
 */
export function appToolsCheckText(lines: ToolsLine[], names: ReadonlyMap<string, string> = new Map()): string | undefined {
  const d = newestDesktop(lines);
  if (!d) return undefined;
  const name = (server: string) => names.get(server) ?? (CONNECTOR_ID.test(server) ? `connector ${server.slice(0, 8)}` : server);
  const tools = d.servers.reduce((n, s) => n + s.tools, 0);
  const movedOf = (s: ToolServerSeen) => (typeof s.moved === "number" ? s.moved : s.movedByUs ? s.tools : 0);
  const moved = d.servers.reduce((n, s) => n + movedOf(s), 0);
  const sent = d.servers.map((s) => ({ s, ...wholeTools(s) })).filter((x) => x.whole > 0).sort((a, b) => b.whole - a.whole || b.s.tools - a.s.tools || a.s.server.localeCompare(b.s.server));
  const whole = sent.reduce((n, x) => n + x.whole, 0);
  const deferred = tools - whole - moved;
  const upTo = sent.some((x) => !x.known) ? "up to " : "";
  // "claude-artifacts 7 of 41"; without counts, "claude-artifacts up to 41".
  const shown = sent.slice(0, NAMED_WHOLE).map((x, i) => `${name(x.s.server)} ${x.known ? `${x.whole} of ` : "up to "}${x.s.tools}${i === 0 ? ` tool${x.s.tools === 1 ? "" : "s"}` : ""}`);
  if (sent.length > NAMED_WHOLE) shown.push(`${sent.length - NAMED_WHOLE} more server${sent.length - NAMED_WHOLE === 1 ? "" : "s"}`);
  const counts = [
    deferred > 0 ? `${deferred} behind tool search already` : "",
    moved ? `${moved} moved behind tool search by context-doctor` : "",
    whole ? `${upTo}${whole} sent whole: ${shown.join(", ")}` : "",
  ].filter(Boolean).join(", ");
  const app = sent.filter((x) => APP_TOOL_SERVERS.includes(x.s.server));
  const appWhole = app.reduce((n, x) => n + x.whole, 0);
  const movedIn = movedSessions(lines);
  const tail = movedIn.sessions
    ? `. Moved behind tool search in ${plural(movedIn.sessions, "session")} since ${day(movedIn.since!)}`
    : app.length
      ? `. context-doctor fix --apply desktop-tools-defer would move ${app.some((x) => !x.known) ? "up to " : ""}${appWhole} of them, from ${list(app.map((x) => x.s.server))} (it reaches them)`
      : "";
  return `your Desktop session of ${day(d.ts)} handed context-doctor's mod ${plural(tools, "tool")} from ${plural(d.servers.length, "MCP server")}: ${counts}${tail}`;
}

/**
 * The names the person's claude.ai connectors carry, by the id Claude Code
 * names their server with: from the Desktop app's own session records
 * (`claude-code-sessions/<account>/<org>/local_*.json`, each with
 * `remoteMcpServersConfig: [{ uuid, name, url, tools }]`), the newest few
 * only. Read-only; empty where there is no Desktop app or nothing to read.
 */
export function appConnectorNames(home = homedir(), roots = appSessionRoots(home)): Map<string, string> {
  const out = new Map<string, string>();
  const files: Array<{ path: string; at: number }> = [];
  for (const root of roots) {
    try {
      for (const account of readdirSync(root)) {
        let orgs: string[];
        try { orgs = readdirSync(join(root, account)); } catch { continue; }
        for (const org of orgs) {
          let names: string[];
          try { names = readdirSync(join(root, account, org)); } catch { continue; }
          for (const f of names) {
            if (!/^local_.*\.json$/.test(f)) continue;
            const path = join(root, account, org, f);
            try { files.push({ path, at: statSync(path).mtimeMs }); } catch { /* gone */ }
          }
        }
      }
    } catch { /* no such folder */ }
  }
  for (const f of files.sort((a, b) => b.at - a.at).slice(0, 3)) {
    let j: any;
    try { j = JSON.parse(readFileSync(f.path, "utf8")); } catch { continue; }
    for (const c of Array.isArray(j?.remoteMcpServersConfig) ? j.remoteMcpServersConfig : []) {
      if (c && typeof c.uuid === "string" && typeof c.name === "string" && c.name.trim() && !out.has(c.uuid)) out.set(c.uuid, c.name.trim().slice(0, 60));
    }
  }
  return out;
}

/** Where the Desktop app keeps its Claude Code sessions' records: macOS, then Windows. */
function appSessionRoots(home: string): string[] {
  return [
    join(home, "Library", "Application Support", "Claude", "claude-code-sessions"),
    join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "Claude", "claude-code-sessions"),
  ];
}

/** The ledger's lines of the last `days`, never throwing. */
export function recentToolLines(days = 30, now = Date.now(), path = toolsLogPath()): ToolsLine[] {
  try { return readToolLines(now - days * 86_400_000, path); } catch { return []; }
}

/**
 * What a transcript says of its deferred tools (ROADMAP L4): Claude Code's
 * `deferred_tools_delta` attachments name the tools it announces as behind
 * tool search (`addedNames`), the ones gone (`removedNames`) and, on 2.1.334,
 * the few of the added whose definitions it sends whole anyway
 * (`surfacedNames`: claude-artifacts' 7 of 41 on the author's Dec 4 session).
 * One record per attachment, names only.
 */
export const DEFERRED_ROWS: Extractor<Record<string, never>> = {
  id: "deferred.1",
  init: () => ({}),
  line(raw, row, out) {
    if (!raw.includes('"deferred_tools_delta"')) return;
    let e: any;
    try { e = row(); } catch { return; }
    const a = e?.type === "attachment" ? e.attachment : undefined;
    if (a?.type !== "deferred_tools_delta") return;
    const names = (v: unknown) => (Array.isArray(v) ? v.filter((n): n is string => typeof n === "string" && n.startsWith("mcp__")).map((n) => n.slice(0, 200)) : []);
    out.push({ a: names(a.addedNames), r: names(a.removedNames), s: names(a.surfacedNames) });
  },
};

/** Per MCP server, the tools a transcript ends with behind tool search (surfaced ones not counted); undefined with no attachment to read. */
export function transcriptDeferred(path: string): Map<string, number> | undefined {
  let rows: Array<{ a: string[]; r: string[]; s: string[] }>;
  try { rows = rowsOf(path, DEFERRED_ROWS); } catch { return undefined; }
  if (!rows.length) return undefined;
  const deferred = new Set<string>(), surfaced = new Set<string>();
  for (const x of rows) {
    for (const n of x.a) deferred.add(n);
    for (const n of x.s) surfaced.add(n);
    for (const n of x.r) { deferred.delete(n); surfaced.delete(n); }
  }
  const out = new Map<string, number>();
  for (const n of deferred) {
    if (surfaced.has(n)) continue;
    const server = mcpServerOf(n);
    if (server) out.set(server, (out.get(server) ?? 0) + 1);
  }
  return out;
}

/**
 * The newest Desktop line with each server's deferred tools counted, where a
 * plugin up to 0.55.0 wrote only the flags: from that session's own
 * transcript (`<projects>/<folder>/<sid>.jsonl`), read only. A server the mod
 * saw all behind tool search stays so, one it saw not all so keeps at least
 * one tool whole. Lines with counts, and sessions with no transcript here,
 * are left as they are.
 */
export function withTranscriptCounts(lines: ToolsLine[], projects = join(claudeDir(), "projects")): ToolsLine[] {
  const d = newestDesktop(lines);
  if (!d || d.servers.every((s) => typeof s.deferred === "number")) return lines;
  let path: string | undefined;
  try {
    for (const folder of readdirSync(projects)) {
      const p = join(projects, folder, `${d.sid}.jsonl`);
      if (existsSync(p)) { path = p; break; }
    }
  } catch { return lines; }
  const counts = path ? transcriptDeferred(path) : undefined;
  if (!counts) return lines;
  const filled: ToolsLine = {
    ...d,
    servers: d.servers.map((s) => {
      if (typeof s.deferred === "number" || s.movedByUs) return s;
      const n = s.deferredByHost ? s.tools : Math.min(counts.get(s.server) ?? 0, Math.max(0, s.tools - 1));
      return { ...s, deferred: n, moved: 0 };
    }),
  };
  return lines.map((l) => (l === d ? filled : l));
}
