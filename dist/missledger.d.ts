/**
 * Claude Code's own diagnosis of each prompt-cache miss, kept by the status line.
 *
 * Since 2.1.251 Claude Code passes the status line a `prompt_cache` object,
 * and since 2.1.260 it says why the last miss happened (`last_miss_cause`):
 * it compares the request with the one before, on the client, where it can see
 * the system prompt, the tool definitions, the betas and the TTL, none of
 * which reach the transcript. `cache-misses` reads transcripts, so most of its
 * misses are "nothing visible"; this log is what explains them.
 *
 * The status line appends one line per new miss (a `last_miss_at` this
 * session has not logged yet) to ~/.claude/.context-doctor-misses.jsonl:
 * when, the session, the causes, and the session's running miss count and
 * re-cached tokens, from which a report takes each miss's share, and the
 * session's misses per cause so far (`miss_causes`), which splits two misses
 * seen between two status line runs by their own causes. Misses are rare (a
 * few a day), so the file stays small; it is byte-capped anyway.
 *
 * Where the status line never runs (the Desktop app, VS Code), the plugin's
 * mod writes the same lines from Claude Code 2.1.333's `promptCache`
 * (`recordModMiss`, marked `src: "mod"`): it has the newest miss's causes but
 * no miss count or time, so a new miss is a re-write the transcript shows
 * since the last line (rewritesInTranscript). A session the status line also
 * logged (the terminal) is counted from the status line's lines alone.
 * Never throws: the status line must stay silent.
 */
/** Beside the limits log: ~/.claude/.context-doctor-misses.jsonl. */
export declare function missLogPath(): string;
/**
 * Claude Code's cause names (2.1.308's closed set, `PROMPT_CACHE_MISS_CAUSES`)
 * with what each means and what to do about it. A name not here is shown as it
 * is, with no advice: Claude Code may add causes.
 */
export declare const MISS_CAUSES: Record<string, {
    label: string;
    fix?: string;
}>;
/**
 * Append the session's newest miss when it is not in the log yet. `pc` is
 * Claude Code's `prompt_cache`. Each status line refresh re-sends the same
 * `last_miss_at` until the next miss, and parallel sessions write the same
 * file, so the identity is (session, last_miss_at), checked against the
 * log's tail. Returns 1 when a line was written.
 */
export declare function recordMiss(pc: unknown, sessionId: unknown, model: unknown, now?: number, path?: string): number;
/** A request the transcript shows writing most of the context again (rewritesInTranscript). */
export interface Rewrite {
    /** The request's time, ms. */
    at: number;
    /** Tokens it wrote to the cache. */
    write: number;
}
/**
 * The mod's line for the session's newest miss, from Claude Code's
 * `promptCache` (2.1.333+: `lastMissCauses`, `ttl`) and the transcript's
 * re-writes. A miss is new when the transcript shows a re-write after the
 * session's last mod line; when there are several, the newest takes Claude
 * Code's causes and the others count as not seen (as two misses between two
 * status line runs do). With no line yet for the session only the newest
 * re-write counts: the earlier ones may predate the causes Claude Code holds.
 * Nothing when Claude Code named no miss yet, or the status line logs this
 * session. Returns 1 when a line was written.
 */
export declare function recordModMiss(pc: unknown, sessionId: unknown, model: unknown, rewrites: Rewrite[], now?: number, path?: string): number;
/** One miss Claude Code named the cause of, as the log holds it. */
export interface StatedMiss {
    /** Claude Code's session id. */
    s: string;
    /** When, ms (the status line's `last_miss_at`, or the mod's re-write). */
    at: number;
    causes: string[];
    /** "mod" when the mod wrote it. */
    src?: string;
}
/** The misses since `since` whose cause Claude Code named, for `cache-misses` to match with the transcript's. */
export declare function statedMisses(since?: number, path?: string): StatedMiss[];
export interface DiagnosedCause {
    cause: string;
    label: string;
    fix?: string;
    misses: number;
    /** Tokens these misses re-wrote (a miss with two causes counts for both). */
    tokens: number;
    /** Above cache-read price, on the models with a known price. */
    extraUsd: number;
}
export interface DiagnosedMisses {
    misses: number;
    sessions: number;
    tokens: number;
    extraUsd: number;
    /** The oldest line read, ms. */
    from?: number;
    byCause: DiagnosedCause[];
}
/**
 * The log since `since`, grouped by cause. A miss's tokens are the growth of
 * its session's running total since the session's previous line (the first
 * line of a session counts its whole total: the log may start mid-session).
 */
export declare function diagnosedMisses(since?: number, path?: string): DiagnosedMisses;
