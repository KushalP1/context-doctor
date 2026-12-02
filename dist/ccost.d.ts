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
import { type Extractor } from "./scan.js";
import type { SpendItem } from "./spend.js";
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
/** A `cost-state` row, kept as numbers; undefined when it is not one. */
export declare function costStateRecord(e: any, version?: string): CostStateRecord | undefined;
/**
 * A request Claude Code sent, the model declined (a refusal), and Claude
 * Code sent again on another model (`model_refusal_fallback`): billed, and
 * no row records its usage. Kept by the usage scan as its model and time.
 */
export declare function refusalRecord(e: any): {
    type: "refusal";
    model: string;
    timestamp?: string;
} | undefined;
/** A transcript's last `cost-state`, the time of the last reply before it (what it covers), its first `cost-state` (`firstCs`), and the declined requests before the last, by model. */
export declare function lastCostState(rows: unknown[]): {
    cs: CostStateRecord;
    to: number;
    first?: number;
    firstCs: CostStateRecord;
    declined: Record<string, number>;
} | undefined;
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
export declare function continuedSessions(recs: Array<{
    session: string;
    start?: number;
    first: number;
    last: number;
    to: number;
}>, ownBefore?: (later: string, earlier: string, at: number) => boolean): Map<string, string>;
/** Whether `later`'s rows have a reply at or before `at` that is not one of `earlier`'s (by row id or the reply's message id). */
export declare function ownReplyBefore(later: unknown[], earlier: unknown[], at: number): boolean;
/** A cost-state less the one it carried over (continuedSessions): its total and each model's line, never below zero. */
export declare function lessCarried(cs: CostStateRecord, carried: CostStateRecord): CostStateRecord;
/** A transcript's titles, as the scan keeps them: each change of the one the user set (`custom-title`) or Claude Code wrote (`ai-title`). */
export declare const TITLE_ROWS: Extractor<{
    last?: string;
}>;
/** A transcript's title as Claude Code shows it: the last one the user set, else the last it wrote itself; undefined when none. */
export declare function sessionTitle(path: string): string | undefined;
/** One model's two figures in a comparison. */
export interface ModelGap {
    model: string;
    /** Claude Code's dollars and tokens. */
    ccUsd: number;
    cc: {
        input: number;
        output: number;
        read: number;
        write: number;
        searches: number;
    };
    /** Ours, on the same requests. */
    ourUsd: number;
    ours: {
        input: number;
        output: number;
        read: number;
        write: number;
        requests: number;
    };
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
    turnEnds?: {
        n: number;
        usd: number;
    };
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
    continued?: {
        session: string;
        title?: string;
        usd: number;
    };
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
export declare function gapParts(sessions: SessionGap[]): GapParts;
/** The turns of a main transcript's rows that ended where Claude Code may send a prompt suggestion, within [`from`, `to`], and their price (sidecost.ts). */
export declare function turnEnds(rows: unknown[], from: number, to: number): {
    n: number;
    usd: number;
};
/** A request no reply answers, sent again unchanged this long after or later: it hung. */
export declare const HUNG_MS = 60000;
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
export declare function stalledRetries(files: string[], from: number, to: number): number;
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
export declare function compareSessions(tops: string[], items: SpendItem[], since?: number, until?: number): SessionGap[];
/**
 * The transcripts beside `top` (the same project folder) that may hold a
 * session it continues (continuedSessions): written to since its record's
 * start, and, where the file system keeps a creation time, created no later
 * than `top` (the earlier session began first). `session` passes them to
 * compareSessions with `top`, so one session's comparison says what it
 * continued too. None when `top`'s record has no start.
 */
export declare function continuationPeers(top: string): string[];
/** One session's figures, from Claude Code's record and our items over the same span. */
export declare function sessionGap(session: string, cs: CostStateRecord, mine: SpendItem[], from: number, to: number, declined?: Record<string, number>): SessionGap;
/** The version that counts other mods' model calls in Claude Code's cost (CHANGELOG 2.1.325). */
export declare const MODS_COUNTED_FROM = "2.1.325";
/** a >= b, as dotted versions. */
export declare function versionAtLeast(a: string | undefined, b: string): boolean;
/** Within this of Claude Code's figure is a match (ROADMAP K2, F1). */
export declare const CC_GAP_TARGET = 0.02;
/**
 * Claude Code's prompt suggestions in the sessions compared: as many as its
 * input beyond ours on the session's models has room for (each adds its
 * ~506-token instruction), priced as the turn ends they may follow are on
 * average (sidecost.ts). An estimate: `doctor` names it as part of the gap,
 * `fix` prices turning them off with it. `turnEnds` is every turn end one
 * could have followed; `sessions` those that sent any.
 */
export declare function suggestionsInGap(sessions: SessionGap[]): {
    n: number;
    usd: number;
    turnEnds: number;
    sessions: number;
};
/** The sessions that continued another (continuedSessions), in words: what Claude Code carried into them, left out. Undefined when none. */
export declare function continuedText(sessions: SessionGap[]): string | undefined;
/** What the gap is made of, in words, largest part first: what Claude Code's figure holds more (or less) than ours, and why. */
export declare function gapText(sessions: SessionGap[]): string[];
/** `spend`'s lines: Claude Code's figure beside ours on the sessions both cover; none when no session has a record in the window. */
export declare function renderComparison(sessions: SessionGap[]): string[];
/** `session`'s lines for one session; none when its transcript has no record. */
export declare function renderSessionComparison(s: SessionGap | undefined): string[];
/** `doctor`'s check: how close our price is to Claude Code's own, session by session. Undefined when no session has a record worth comparing. */
export declare function comparisonCheck(sessions: SessionGap[], days: number): {
    label: string;
    status: "ok" | "warn";
    detail: string;
} | undefined;
