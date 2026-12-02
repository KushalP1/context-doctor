/**
 * `context-doctor doctor` — self-check for a local installation.
 *
 * Verifies every integration point end to end and prints one ✓/✗/– line per
 * check, so "it doesn't work" becomes a single pasteable diagnosis. Exits 1
 * when any check fails (✗), so a script can tell; an app that is absent, or
 * that nothing was installed into, is a note (–), not a failure.
 */
interface Check {
    label: string;
    status: "ok" | "warn" | "fail" | "skip";
    detail: string;
}
/**
 * Installed copies of the Agent Skill against the SKILL.md this version
 * ships. Install copies the file once and nothing updates it, so after an
 * upgrade the model kept reading the old instructions under a ✓. A copy
 * that differs is out of date or was edited by hand; either way install
 * replaces it with the current one. Line ends are not a difference.
 */
export declare function skillCheck(label: string, files: string[], okDetail?: string): Check;
/**
 * The prompt cache lifetime (`cache-ttl`), only when one is set: the value,
 * an environment variable that overrides it, and a Claude Code too old to
 * read it (it ignores the key; nothing else in the file is affected).
 */
export declare function cacheTtlCheck(home?: string, env?: NodeJS.ProcessEnv): Check | undefined;
/**
 * Models Claude Code (subagents included) and Codex ran in the last `days`
 * that the price table has no row for: priced by a family fallback (an
 * estimate) or not at all, in spend, savings, fix and the budget alike.
 * Read through spend's own readers, so the transcript cache they keep makes
 * a second doctor cheap. Undefined when nothing ran in the period; ids that
 * are never billed (`<synthetic>`) are not named.
 */
/**
 * Our price of Claude Code's sessions against its own figure (ccost.ts):
 * the sessions of the last `days` that recorded one (`cost-state`), each
 * from its start to its last record. Undefined when none did.
 */
export declare function claudeCodeCostCheck(days?: number, now?: number): Check | undefined;
/**
 * Claude Code's own idle compaction, where it should have run and did not
 * (ROADMAP J4). From 2.1.332 it compacts an idle session under 70% of the
 * limits too; when sessions on 2.1.332+ sat idle in the case it covers (a
 * 1-hour cache, the minimum context, limits under 70%) and none of them was
 * compacted while idle, it is off: for the account (a server flag; nothing
 * on disk says), or by `"idleCompaction": false` (or, for the Desktop app's
 * away summary, `"precomputeCompactionEnabled": false`) in settings.
 * Undefined otherwise, including once one idle compaction is on record.
 */
export declare function idleCompactionCheck(days?: number, now?: number, opts?: {
    home?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}): Check | undefined;
export declare function unpricedModelsCheck(days?: number, now?: number, home?: string): Check | undefined;
/**
 * Claude Code's own auto-compact window (ROADMAP K1): from 2.1.334 it
 * compacts near 400k on most 1M models by itself. Said once this machine
 * shows it (an auto compaction near 400k, not written ahead and not while
 * idle, with no window set), or when `autoCompactWindow` is "auto". A fact,
 * not a fault; undefined when a window is set or nothing shows it.
 */
export declare function autoCompactWindowCheck(days?: number, now?: number, opts?: {
    home?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    paths?: string[];
}): Check | undefined;
/**
 * The Desktop app's answer to its own auto-compact offer (appwindow.ts),
 * only when one is on file: what it offered and what you chose. A fact, not
 * a fault.
 */
export declare function appWindowCheck(home?: string): Check | undefined;
/**
 * Extra usage (usage credits past a plan's limit), as Claude Code cached it
 * in `~/.claude.json`: on or off, and when on but held back, why. A fact,
 * not a fault: "ok" either way. Undefined when the file says nothing.
 */
export declare function extraUsageCheck(home?: string): Check | undefined;
/**
 * The MCP servers the newest Desktop session handed context-doctor's mod
 * (apptools.ts): counted, the ones sent whole named (a connector by the name
 * the person gave it), and what desktop-tools-defer would do with them. A
 * fact, not a fault: only when one is on file.
 */
export declare function appToolsCheck(path?: string, now?: number, home?: string): Check | undefined;
/**
 * Devin (Cognition): the Devin CLI, and Devin Desktop (formerly Windsurf).
 * Checked against docs.devin.ai (2026-10-20): the CLI runs hooks from
 * ~/.claude/settings.json in Claude Code's format while its
 * `read_config_from.claude` is on (the default), with session_id and
 * prompt_id but no transcript_path in the input; the desktop app's Cascade
 * hooks (~/.codeium/windsurf/hooks.json) pass a transcript only to
 * post_cascade_response_with_transcript. So in Devin our hook runs (CLI) or
 * does not (Desktop) and has no transcript to measure either way: say that,
 * rather than nothing or a false "ok".
 */
export declare function devinCheck(home?: string): Check;
/**
 * How long the handshake may take: 15 s, or CONTEXT_DOCTOR_MCP_HANDSHAKE_MS.
 * 5 s failed on a loaded machine (Node starting the server is most of it); a
 * server that crashes is reported as soon as it exits, so only one that
 * hangs alive waits this long.
 */
export declare function handshakeTimeoutMs(env?: NodeJS.ProcessEnv): number;
/** Spawn our own MCP server and run the initialize handshake over stdio. */
export declare function checkMcpHandshake(mcpPath?: string, timeoutMs?: number): Promise<Check>;
export declare function runDoctor(): Promise<void>;
/**
 * The Cursor version here: the newest one that ran the hook (its input
 * carries cursor_version, on every platform), else the macOS app bundle.
 */
export declare function cursorVersion(): string | undefined;
export {};
