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
import { type ProgressOptions, type ProgressSummaryEstimate } from "./progresssummaries.js";
import { type Modifiers } from "./pricing.js";
import { type SessionGap } from "./ccost.js";
import { type CacheStretch } from "./credits.js";
import type { ExtraUsage } from "./claudedir.js";
/**
 * What spend's dollars are: each request as it was billed (its tier, fast mode,
 * US-only, web searches) at list rates, or at the organization's rates.
 * "At list prices" was true before those were priced; it no longer is.
 */
export declare const spendBasis: () => string;
import { type Extractor } from "./scan.js";
export type Tool = "claude" | "codex" | "gemini" | "cursor" | "copilot" | "opencode" | "cline";
export declare const TOOLS: Tool[];
export declare const TOOL_NAME: Record<Tool, string>;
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
export declare function projectFromDir(dir: string): string;
/** A project's name as `savings` shows it: the folder's path with "-" for separators, less the home folder. */
export declare function projectName(folder: string): string;
/** Whether a request's modifiers added anything (kept on an item only then). */
export declare const anyModifier: (m: Modifiers | undefined) => m is Modifiers;
/**
 * Claude Code's requests between `since` and `until`, main threads and
 * subagents, over `tops` (default: every transcript written since `since`).
 */
export declare function claudeSpend(since: number, until?: number, tops?: string[], onProgress?: (done: number, total: number) => void, place?: boolean): SpendItem[];
/**
 * What `spend` takes from a Codex rollout: its folder, its own id and the
 * thread that spawned it (the first session_meta), each model change, and
 * every token_count event's last request and running total.
 */
export declare const CODEX_SPEND_ROWS: Extractor<{
    m?: 1;
}>;
/** The requests of one Codex rollout since `since`. Throws when it cannot be read. */
export declare function codexFileSpend(file: string, since: number, until?: number): SpendItem[];
/** Codex rollouts written since `since`: the live ones and the archived. */
export declare function codexFiles(since: number, home?: string): string[];
/** A Codex rollout's own thread id and the thread that spawned it, when one did (spawnedBy). Throws when it cannot be read. */
export declare function codexRolloutMeta(file: string): {
    id?: string;
    parent?: string;
};
/**
 * Every Codex request in the window, once: a forked rollout's copy of its
 * parent's (codexEventKey) counts at the earliest time met. A spawned
 * agent's requests are its session's (the thread at the top of its
 * parents, when its rollout is among the window's), marked `subagent`: they
 * bill to the same work, as a Claude Code subagent's do.
 */
export declare function codexSpend(since: number, until?: number, home?: string): SpendItem[];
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
export declare function codexSpawnedRollouts(parent: string, now?: number, home?: string, known?: SpawnHeads): string[];
/**
 * What `spend` takes from a Gemini CLI chat (JSONL): each `gemini` message's
 * id, time, model and token counts. A message without a time of its own
 * takes the last time met before it.
 */
export declare const GEMINI_SPEND_ROWS: Extractor<{
    ts: string;
}>;
/** The billed messages of one Gemini CLI chat since `since`. Throws when it cannot be read. */
export declare function geminiFileSpend(file: string, since: number, until?: number): SpendItem[];
export declare function geminiFiles(since: number, home?: string): string[];
export declare function geminiSpend(since: number, until?: number, home?: string): SpendItem[];
export declare function cursorSpend(since: number, until?: number): SpendItem[];
/**
 * Copilot CLI's model calls (copilotusage.ts), each priced at its model's
 * list price where the table has one, else counted. What Copilot bills is
 * its AI credits and premium requests, kept beside the price, not in it.
 */
export declare function copilotSpend(since: number, until?: number, home?: string): SpendItem[];
/** OpenCode's model calls (opencode.ts), each at its model's list price. Throws SqliteUnavailableError when its database cannot be read here. */
export declare function opencodeSpend(since: number, until?: number, home?: string): SpendItem[];
/** Cline's requests (cline.ts), each at its model's list price; one with no model is counted, not priced. */
export declare function clineSpend(since: number, until?: number, home?: string): SpendItem[];
export interface ToolSpend {
    tool: Tool;
    name: string;
    usd: number;
    requests: number;
    tokens: {
        input: number;
        read: number;
        write: number;
        output: number;
    };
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
    estimated?: {
        requests: number;
        usd: number;
        models: string[];
    };
}
export interface SpendRow {
    usd: number;
    requests: number;
    byTool: Partial<Record<Tool, number>>;
}
export interface SpendReport {
    days: number;
    since: number;
    until: number;
    usd: number;
    requests: number;
    tools: ToolSpend[];
    projects: Array<SpendRow & {
        project: string;
    }>;
    /** By repository (`--by repo` or `--by branch`): a folder's git repository, else the project. Absent otherwise. */
    repos?: Array<SpendRow & {
        repo: string;
    }>;
    /** By repository and branch (`--by branch`); a request whose tool records no branch has none. Absent otherwise. */
    branches?: Array<SpendRow & {
        repo: string;
        branch?: string;
    }>;
    models: Array<SpendRow & {
        model: string;
    }>;
    /** Every local day of the window, oldest first. */
    daily: Array<SpendRow & {
        day: string;
    }>;
    /** The bill by what it paid for; web searches (Claude's, per use) only when there were any. */
    parts: {
        inputUsd: number;
        writeUsd: number;
        readUsd: number;
        outputUsd: number;
        webSearchUsd?: number;
    };
    /** What billing modifiers added to the list prices, inside `usd` (fast mode, US-only, long-prompt tiers, web searches); absent when nothing. */
    modifiers?: Modifiers;
    /** Models whose price in the table changed on a day before some of their requests: those are priced at what the page said would follow, an estimate. */
    priceChanged?: Array<{
        model: string;
        on: string;
        requests: number;
        usd: number;
    }>;
    /** Claude Code's compactions, each one's own request estimated (no row records its usage): inside `usd`; absent when none. */
    compactions?: {
        requests: number;
        usd: number;
    };
    /** Claude Code subagent replies whose rows never settled their output (2.1.284-2.1.299): the output estimated from their content, inside `usd`; absent when none. */
    unsettled?: {
        replies: number;
        tokens: number;
        usd: number;
    };
    /** Claude Code: iterations billed beyond their request's top-level usage (the advisor's calls, attempts a fallback replaced), by type: inside `usd`; absent when none. */
    iterations?: Record<string, {
        calls: number;
        usd: number;
        models: string[];
    }>;
    /**
     * Claude Code's own figure (its `cost-state` records) beside ours, per
     * session wholly in the window that has one (ccost.ts); absent when none.
     */
    claudeCode?: {
        ccUsd: number;
        ourUsd: number;
        sessions: SessionGap[];
    };
    /**
     * Claude Code's subagent progress summaries, estimated (no transcript records them): NOT in `usd`.
     * `notesUsd` as short notes (served since November 2026), `forkUsd` as the whole context (before).
     * `smallCalls`: of `calls`, those on Claude Code 2.1.328+, notes on the small fast model in both figures (absent when none).
     * `routes`: the 2.1.328+ ones not on the Anthropic API, by form and why (absent when none): their figures are in both.
     * `set`: CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES is set there, since when unknown: not estimated.
     * Absent when no subagent got any.
     */
    progressSummaries?: {
        agents: number;
        calls: number;
        smallCalls?: number;
        routes?: ProgressSummaryEstimate["routes"];
        notesUsd: number;
        forkUsd: number;
    } | {
        set: string;
    };
    sessions: Array<{
        tool: Tool;
        project: string;
        session: string;
        model?: string;
        usd: number;
        requests: number;
        first: number;
        last: number;
    }>;
    /**
     * Claude Code past the plan's limit, paid from usage credits (credits.ts):
     * its dollars and requests (`fromHeaders` as the API's replies said,
     * `inferred` from a window at 100%), `claudeUsd` all of Claude Code's,
     * `since` when the first such limit ran out. Inside `usd`; absent when none.
     */
    credits?: {
        usd: number;
        requests: number;
        claudeUsd: number;
        fromHeaders: number;
        inferred: number;
        since: number;
        offNow?: true;
    };
    /**
     * Stretches in which Claude Code cut one model's cache to 5 minutes while
     * another kept 1 hour: that model's own limit ran out and usage credits
     * paid (credits.ts cacheStretchesOf, inferred). Main-thread requests only,
     * none the ledger already counts in `credits`; inside `usd`. Absent when none.
     */
    cacheCredits?: CacheStretch[];
    /** A tool that could not be read (Cursor without SQLite), and why. */
    skipped: Array<{
        tool: Tool;
        reason: string;
    }>;
}
/** The local calendar day of `ts`, "YYYY-MM-DD". */
export declare function localDay(ts: number): string;
/** Add up priced requests into the report. */
export declare function summarizeSpend(items: SpendItem[], days: number, since: number, until: number, skipped?: SpendReport["skipped"]): SpendReport;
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
    progress?: false | (Pick<ProgressOptions, "forkGateOff" | "offSince" | "route"> & {
        set?: string;
    });
    /** The limits ledger to read for requests past the plan's limit (tests); default ~/.claude's. */
    limitsLogPath?: string;
    /** `~/.claude.json`'s extra-usage word (tests); null: none. Default read from `home`. */
    extraUsage?: ExtraUsage | null;
}
/**
 * The longest window: ten years, older than any history these tools keep.
 * Unbounded, `--days 10000000` listed every empty day of it (51 s, and
 * --json died on a string too long), and 1e9 days fell off the calendar.
 */
export declare const MAX_SPEND_DAYS = 3650;
/**
 * One Claude Code session's comparison with Claude Code's own figure (ccost.ts):
 * its transcript and its subagents', to its last `cost-state`; when it
 * continues another session of its folder (ccost.ts continuedSessions), from
 * where that one's record ends, its total left out. Undefined when it has
 * none, or cannot be read.
 */
export declare function claudeCodeSession(top: string): SessionGap | undefined;
/**
 * A session's requests priced past the day their model's price ended or
 * changed, said as `spend` says it: which price, and the one used instead.
 * Undefined when none (or the transcript cannot be read).
 */
export declare function sessionPriceEnded(top: string): string | undefined;
/** Every request of the last `days` days, every tool on this machine, and what could not be read. */
export declare function collectSpend(days?: number, opts?: SpendOptions): {
    items: SpendItem[];
    days: number;
    since: number;
    until: number;
    skipped: SpendReport["skipped"];
};
/** The last `days` days, every tool on this machine. A tool with nothing on disk is just absent. */
export declare function spendReport(days?: number, opts?: SpendOptions): SpendReport;
export declare const usd: (n: number) => string;
/**
 * `s` in at most `n` characters, cut in the middle: a folder's distinguishing
 * part is usually its end ("…-20261201-022003-repo"), so both ends show. A
 * cut lands on a "-" where one is near, so neither end starts mid-word.
 */
export declare function clipMiddle(s: string, n: number): string;
/** A project row as `spend` lists it: one folder, or many folded into one (`folders`). */
export interface ProjectLine extends SpendRow {
    name: string;
    folders?: number;
}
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
export declare function foldProjects(rows: Array<SpendRow & {
    project: string;
}>): ProjectLine[];
/** "fast mode +$4.10, US-only +$0.93, web searches $0.12 (12), long-prompt tier +$0.40": what each billing modifier added, the ones that added anything. */
export declare function modifiersText(m: Modifiers): string;
/**
 * Claude Code's dollars split at the plan's limit: what ran past it on usage
 * credits, and the rest, inside the plan.
 */
export declare function creditsSplitLines(c: NonNullable<SpendReport["credits"]>, now: number): string[];
/** The full report, kept within 80 columns. `top`: rows per list. Grouped by repository or branch instead of project when the report has them (`--by`). */
export declare function renderSpend(r: SpendReport, top?: number): string;
/**
 * `spend --share`: totals only. No project names, paths or session ids, so
 * sharing it leaks nothing.
 */
export declare function renderSpendShare(r: SpendReport): string;
