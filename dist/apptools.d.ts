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
import { type Extractor } from "./scan.js";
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
export declare function wholeTools(s: ToolServerSeen): {
    whole: number;
    known: boolean;
};
/** One session's servers. */
export interface ToolsLine {
    ts: number;
    sid: string;
    /** `session.start`'s surface: desktop, terminal, vscode; absent when the engine gave none. */
    surface?: string;
    servers: ToolServerSeen[];
}
/** The release whose plugin first writes this ledger (H3): an older plugin never will, so `fix` says why it waits. */
export declare const TOOLS_LEDGER_SINCE = "0.51.0";
export declare function toolsLogPath(): string;
/** The servers as the mod sent them, cleaned: valid names and types only, each once, sorted by name. */
export declare function cleanServers(list: unknown): ToolServerSeen[];
/**
 * Append a session's servers, unless its last line says the same (the mod
 * sends them again only when they changed, and a second window of the same
 * session may send them too). Never throws. True when a line was written.
 */
export declare function recordToolServers(line: {
    ts: number;
    sid: string;
    surface?: string;
    servers: unknown;
}, path?: string): boolean;
/** Every line since `since`, each session's last only (a session's servers grow as they connect). */
export declare function readToolLines(since?: number, path?: string): ToolsLine[];
/** A Desktop session: the surface says so, or (no surface given) the app's own servers are in it. */
export declare function isDesktopLine(l: ToolsLine): boolean;
/** The newest Desktop session the mod recorded, or undefined. */
export declare function newestDesktop(lines: ToolsLine[]): ToolsLine | undefined;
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
export declare function appToolsVerdict(lines: ToolsLine[], servers: readonly string[]): AppToolsVerdict | undefined;
/** The verdict's sentences, for fix's lines. */
export declare function verdictLines(v: AppToolsVerdict): string[];
/** Sessions in which the mod moved a server's tools behind tool search, and the first of them. */
export declare function movedSessions(lines: ToolsLine[]): {
    sessions: number;
    since?: number;
    servers: string[];
};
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
export declare function appToolsCheckText(lines: ToolsLine[], names?: ReadonlyMap<string, string>): string | undefined;
/**
 * The names the person's claude.ai connectors carry, by the id Claude Code
 * names their server with: from the Desktop app's own session records
 * (`claude-code-sessions/<account>/<org>/local_*.json`, each with
 * `remoteMcpServersConfig: [{ uuid, name, url, tools }]`), the newest few
 * only. Read-only; empty where there is no Desktop app or nothing to read.
 */
export declare function appConnectorNames(home?: string, roots?: string[]): Map<string, string>;
/** The ledger's lines of the last `days`, never throwing. */
export declare function recentToolLines(days?: number, now?: number, path?: string): ToolsLine[];
/**
 * What a transcript says of its deferred tools (ROADMAP L4): Claude Code's
 * `deferred_tools_delta` attachments name the tools it announces as behind
 * tool search (`addedNames`), the ones gone (`removedNames`) and, on 2.1.334,
 * the few of the added whose definitions it sends whole anyway
 * (`surfacedNames`: claude-artifacts' 7 of 41 on the author's Dec 4 session).
 * One record per attachment, names only.
 */
export declare const DEFERRED_ROWS: Extractor<Record<string, never>>;
/** Per MCP server, the tools a transcript ends with behind tool search (surfaced ones not counted); undefined with no attachment to read. */
export declare function transcriptDeferred(path: string): Map<string, number> | undefined;
/**
 * The newest Desktop line with each server's deferred tools counted, where a
 * plugin up to 0.55.0 wrote only the flags: from that session's own
 * transcript (`<projects>/<folder>/<sid>.jsonl`), read only. A server the mod
 * saw all behind tool search stays so, one it saw not all so keeps at least
 * one tool whole. Lines with counts, and sessions with no transcript here,
 * are left as they are.
 */
export declare function withTranscriptCounts(lines: ToolsLine[], projects?: string): ToolsLine[];
