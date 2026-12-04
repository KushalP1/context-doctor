/**
 * `context-doctor cache-misses`: requests that re-wrote the prompt cache while
 * it should still have been warm.
 *
 * Claude Code caches the conversation as it goes; the next request within the
 * cache's lifetime reads that prefix at the cache-read rate (5-10% of input)
 * and writes only what is new. When a request instead writes most of the
 * context again, at 1.25x input (2x at the 1-hour TTL), the cache missed.
 * Some misses are expected (a model switch: each model has its own cache;
 * a compaction: a new history), the rest are invisible from the client.
 *
 * Definition, request by request over each main-chain transcript:
 *  - two consecutive requests (sidechains and synthetic replies skipped),
 *    with no compaction (compact_boundary) between them;
 *  - the gap under the cache lifetime of both: 1 hour when the request wrote
 *    to the 1-hour cache (usage.cache_creation.ephemeral_1h_input_tokens > 0),
 *    else 5 minutes;
 *  - the previous request's context over 20k tokens (smaller ones are noise);
 *  - a miss when the request's cache_creation_input_tokens exceed 60% of the
 *    previous request's whole context (input + cache read + cache write).
 *
 * Priced above what the same tokens would have cost as cache reads: the
 * re-written part (up to the previous context) at the write rate minus the
 * read rate. Measured on the author's last 30 days (Oct 2026): 390 misses in
 * 29,287 requests, ~$1,925 above cache-read price, 28% of all cache-write
 * spend; 382 of them with nothing in the transcript to explain them.
 *
 * Next to them, the re-writes that came just too late: a request less than
 * 25% past the cache's lifetime (under 75 minutes after a 1-hour entry,
 * under 6:15 after a 5-minute one) that wrote the context again. A person
 * back from a break, or a loop whose interval sits on the TTL: an agent that
 * woke every 61-62 minutes paid $248 of $285 in cache writes over 89
 * wake-ups (anthropics/claude-code#104736). Three or more in a row in one
 * session, at the same interval (within 90 s or 2%), are named as a loop,
 * with the interval that keeps the cache warm.
 *
 * Each miss takes Claude Code's own cause where it named one (ROADMAP K4):
 * the status line logs `prompt_cache.last_miss_cause` (2.1.260+) and the
 * plugin's mod `promptCache.lastMissCauses` (2.1.333+) to the miss log
 * (missledger.ts); a miss in the same session within a few minutes of a
 * logged one is that miss. The rest keep the cause read from the transcript,
 * and the report says which is which.
 */
import { type Extractor } from "./scan.js";
import { type DiagnosedMisses, type Rewrite, type StatedMiss } from "./missledger.js";
import { type CacheKeepalive } from "./claudedir.js";
import { type ColdReturnReport, type CreditReturns } from "./coldreturns.js";
import { type CreditHours } from "./credits.js";
export type MissCause = "model switch" | "context edited" | "after an API error" | "over 20 new blocks" | "nothing visible";
export interface CacheMiss {
    path: string;
    /** ISO time of the request that missed. */
    at: string;
    model: string;
    previousModel: string;
    /** The previous request's whole context: what should have been read from cache. */
    contextTokens: number;
    writeTokens: number;
    /** Cache read on the miss as a share of the previous context (the part that still matched). */
    readShare: number;
    gapSeconds: number;
    cause: MissCause;
    /** Claude Code's own causes for this miss, from the miss log, when it named them (`cause` is then the transcript's guess, unused). */
    stated?: string[];
    /** Above the cache-read price; undefined when the model has no known price. */
    extraUsd?: number;
}
/** A request that re-wrote the cache less than 25% past its lifetime. */
export interface LateRewrite {
    path: string;
    at: string;
    model: string;
    /** The lifetime of the entry it missed (the previous request's), seconds. */
    ttlSeconds: number;
    gapSeconds: number;
    contextTokens: number;
    writeTokens: number;
    /** Above the cache-read price; undefined when the model has no known price. */
    extraUsd?: number;
    /** Its number among the transcript's cold starts: consecutive ones had no other cold start between. */
    cold?: number;
}
export interface MissStats {
    /** Requests that could have read a warm cache (the definition above). */
    eligible: number;
    misses: number;
    rate: number;
    extraUsd: number;
}
export interface CacheMissReport {
    days: number;
    transcripts: number;
    /** Every main-chain request with usage in the period. */
    requests: number;
    eligible: number;
    misses: number;
    missWriteTokens: number;
    /** Misses priced above cache-read price (priced models only). */
    extraUsd: number;
    /** All cache writes in the period, priced: the share the misses take of it. */
    cacheWriteUsd: number;
    /** Misses on models with no known price (not in extraUsd). */
    unpricedMisses: number;
    byModel: Array<{
        model: string;
    } & MissStats>;
    bySize: Array<{
        bucket: string;
    } & MissStats>;
    /** The transcript's cause of each miss Claude Code did not name a cause for (all of them when the miss log has none). */
    causes: Record<MissCause, number>;
    /** The misses Claude Code named a cause for (status line or mod), by those causes; absent when none matched. */
    stated?: Array<{
        causes: string[];
        label: string;
        misses: number;
        extraUsd: number;
    }>;
    /** Claude Code's own keepalive for this account (claudedir.ts), when its flag is cached. */
    keepalive?: CacheKeepalive;
    /** Advice the data supports (model versions with fewer misses, context size), possibly none. */
    recommendations: string[];
    /** The costliest misses. */
    largest: CacheMiss[];
    /** The same requests by the Claude Code version that sent them (oldest first). */
    byVersion: VersionStats[];
    /** Step changes from one version to the next that the numbers support. */
    regressions: Regression[];
    /**
     * Claude Code's own diagnosis of each miss in the period, as the status line
     * logged it (2.1.260+). Its definition of a miss is Claude Code's, wider
     * than the one above (it counts a cold cache after a pause too).
     */
    diagnosed: DiagnosedMisses;
    /** Re-writes less than 25% past the cache lifetime, and the sessions with a loop on it. */
    late: {
        rewrites: number;
        tokens: number;
        extraUsd: number;
        loops: Array<{
            path: string;
            rewrites: number;
            medianGapSeconds: number;
            ttlSeconds: number;
            extraUsd: number;
        }>;
        largest: LateRewrite[];
    };
    /** Returns after the cache expired, replayed as billed, compacted and kept warm (coldreturns.ts). */
    coldReturns: ColdReturnReport;
    /** Requests the cache never saw (#111948); only when there are any. */
    uncached?: UncachedReport;
    /** The hours on usage credits (L1), when the limits ledger shows any in the period: left out of the 1-hour share's version comparison. */
    credits?: CreditHoursReport;
}
/**
 * The main conversation on usage credits (L1). There Claude Code 2.1.331+
 * writes a 5-minute cache unless a setting says otherwise (credits.ts
 * CreditHours), so a fall in the 1-hour share then is credits, not the
 * version; the version comparison ("Changes after an upgrade") leaves these
 * hours out, and they are named here instead.
 */
export interface CreditHoursReport {
    /** "Dec 1 11:15 to Dec 5 00:30", local time, and the hours on credits in all. */
    when: string;
    hours: number;
    /** Main-chain requests then, and the 1-hour share of their cache writes; the share outside those hours. */
    requests: number;
    oneHourShare?: number;
    otherOneHourShare?: number;
    /** The cold returns then (coldreturns.ts), when any. */
    returns?: CreditReturns;
}
/** One Claude Code version's requests (the `version` every transcript line carries). */
export interface VersionStats {
    version: string;
    /** Main-chain requests, and the transcripts they came from. */
    requests: number;
    sessions: number;
    /** First requests of new sessions: the fixed overhead (system prompt, tools, memory), median. */
    firstRequests: number;
    firstMedian?: number;
    /** Cache-write tokens per request, mean. */
    writesPerRequest: number;
    /** Share of cache writes at the 1-hour TTL (Claude Code's main thread writes almost all at 1 h). */
    oneHourShare?: number;
    /** Warm requests and misses, by the definition above. */
    eligible: number;
    misses: number;
    missRate: number;
    /** The same per model (a version's rate mostly follows the models it ran). */
    byModel: Array<{
        model: string;
        eligible: number;
        misses: number;
    }>;
    /** The 1-hour share per model and surface. */
    ttlBy: Array<{
        key: string;
        requests: number;
        oneHourShare?: number;
    }>;
    /** First and last time the version was seen. */
    from: string;
    to: string;
}
export interface Regression {
    metric: "1-hour cache share" | "first request" | "miss rate";
    from: string;
    to: string;
    before: number;
    after: number;
    /** In words, with the numbers. */
    text: string;
}
export declare const MISS_ROWS: Extractor<{
    lastId?: string;
    user: boolean;
}>;
/**
 * The requests in one transcript that wrote most of the context again, by the
 * miss definition above but at any gap (Claude Code's own count includes a
 * cache gone cold after a pause): the previous main-chain request over 20k
 * tokens, no compaction or context edit between (Claude Code calls those
 * expected rebuilds), and over 60% of that context written. For the mod's
 * miss log (recordModMiss), which knows the cause but not the time.
 */
export declare function rewritesInTranscript(path: string): Rewrite[];
/**
 * Give each miss Claude Code's causes where the miss log has a line for it:
 * the same session (the transcript's file name), the nearest logged time
 * within the window above, each line used once. Returns how many matched.
 */
export declare function attachStated(misses: CacheMiss[], stated: StatedMiss[]): number;
/** Claude Code's causes in words: "tool definitions changed + model changed". */
export declare function statedLabel(causes: string[]): string;
/** Misses in one transcript; `since` drops requests before it. */
/** What `onRequest` is told about each main-chain request in the period. */
export interface RequestInfo {
    at: number;
    /** The Claude Code version on the transcript line, when recorded. */
    version?: string;
    write: number;
    oneHour: number;
    fiveMinute: number;
    /** The session's first request, minus its first user message: the fixed overhead. Only on that request. */
    first?: number;
    model?: string;
    /** The Claude Code surface (cli, claude-vscode, claude-desktop...): it can choose the cache TTL too. */
    entrypoint?: string;
}
export declare function missesInTranscript(path: string, since?: number, add?: (eligible: {
    model: string;
    contextTokens: number;
    version?: string;
}, miss?: CacheMiss) => void, onRequest?: (writeUsd: number, info: RequestInfo) => void, 
/** Shared by every transcript of one report: a fork's copied rows (same uuids) have no first request of their own. */
runRows?: Set<string>, onLate?: (late: LateRewrite) => void): void;
/**
 * Requests the prompt cache never saw (anthropics/claude-code#111948): on
 * Claude Code 2.1.329 a cache breakpoint can land on a `role:"system"`
 * message inside `messages[]`, which writes nothing, so every turn bills the
 * whole prompt as new input (~$80 a long session reported). They write and
 * read (almost) nothing, so the misses above, re-writes, never count them.
 *
 * One counts when all of these hold:
 *  - a Claude model, and a transcript that used the cache elsewhere (a
 *    session that never wrote or read it had caching off, or a provider
 *    that does not cache: uncached by choice, not by fault);
 *  - it wrote nothing to the cache, sent over 20k tokens as new input, and
 *    that input was over half the prompt (a tiny context, or a cache read
 *    with a few new turns after it, is normal);
 *  - not a session's first request, nor the first after a compaction, a
 *    model switch or an hour's pause: a working cache would have had to
 *    write those anyway.
 * Priced as what a working cache would have read instead: the input, up to
 * the previous request's prompt, at the input rate minus the cache-read
 * rate. What it would have written (the new turns) is left out, so the
 * figure is a floor.
 */
export interface UncachedRequest {
    path: string;
    at: string;
    /** The Claude Code version on the transcript line, when recorded. */
    version?: string;
    model: string;
    /** Billed as new input. */
    inputTokens: number;
    /** The whole prompt: input, cache read and cache write. */
    promptTokens: number;
    /** Above what a working cache would have charged; undefined when the model has no known price. */
    extraUsd?: number;
}
export interface UncachedReport {
    days: number;
    requests: number;
    sessions: number;
    inputTokens: number;
    extraUsd: number;
    /** On models with no known price (not in extraUsd). */
    unpriced: number;
    /** Per Claude Code version, costliest first ("unknown" when the line carried none). */
    byVersion: Array<{
        version: string;
        requests: number;
        sessions: number;
        inputTokens: number;
        extraUsd: number;
        models: string[];
        from: string;
        to: string;
    }>;
    largest: UncachedRequest[];
}
/** Requests in one transcript the cache never saw; `since` drops earlier ones. `seen`: uuids of rows already read (a fork's copied rows count once). */
export declare function uncachedInTranscript(path: string, since?: number, seen?: Set<string>): UncachedRequest[];
/** The requests the cache never saw in the last `days`, by Claude Code version. */
export declare function uncachedRequests(days?: number, paths?: string[], now?: number): UncachedReport;
/** The section in `cache-misses`, or nothing when there are none. */
export declare function renderUncached(u: UncachedReport | undefined): string[];
/** `doctor`'s line when the last `days` hold any; undefined otherwise. */
export declare function uncachedCheck(days?: number, paths?: string[]): {
    label: string;
    status: "warn";
    detail: string;
} | undefined;
export declare function cacheMisses(days?: number, paths?: string[], onProgress?: (done: number, total: number) => void, missLog?: string, credits?: CreditHours | null): CacheMissReport;
/** The late re-writes section, or nothing when there are none. */
export declare function renderLate(l: CacheMissReport["late"]): string[];
interface VersionAcc {
    requests: number;
    sessions: Set<string>;
    firsts: number[];
    writes: number;
    oneHour: number;
    fiveMinute: number;
    eligible: number;
    misses: number;
    /** Warm requests and misses per model: miss rates differ by model far more than by version. */
    byModel: Map<string, {
        eligible: number;
        misses: number;
    }>;
    /** Cache writes by TTL per model and surface: either can change the TTL as much as the version. */
    ttlBy: Map<string, {
        requests: number;
        oneHour: number;
        fiveMinute: number;
    }>;
    from: number;
    to: number;
}
/**
 * Per version, oldest first, and the step changes between consecutive
 * versions with enough data (thin versions are skipped over, so a change
 * is credited to the first well-measured version after it):
 *  - the 1-hour share of cache writes moving by 30+ points (the TTL
 *    regressions users report after upgrades: 1 h to 5 min);
 *  - the median first request (fixed overhead) moving by 15% and 3k tokens;
 *  - one model's miss rate doubling (or halving), beyond chance at 99%,
 *    5+ misses, 100+ warm requests on each version.
 * Cache writes per request are shown, not flagged (they follow the work).
 */
export declare function versionReport(versions: Map<string, VersionAcc>): {
    byVersion: VersionStats[];
    regressions: Regression[];
};
/** Worth a line in `savings`: enough misses, and enough money, to act on. */
export declare function cacheMissesSignificant(r: CacheMissReport): boolean;
/** The one line `savings` adds when the misses are significant. */
export declare function cacheMissesLine(r: CacheMissReport): string[];
/** Claude Code's own diagnosis, or how to start recording it. */
export declare function renderDiagnosed(d: DiagnosedMisses): string[];
export declare function renderCacheMisses(r: CacheMissReport, limitLines?: string[]): string;
/**
 * The hours on usage credits, in plain words (L1): "On usage credits (Dec 1
 * 11:15 to Dec 5 00:30, 85 hours) Claude Code writes a 5-minute cache
 * unless promptCacheTtl says otherwise: 15% of cache writes were 1 hour
 * then, 89% the rest of the time. 124 returns within the hour re-wrote $200
 * above cache-read price; a 1-hour cache would have read them. These hours
 * are left out of "Changes after an upgrade". Priced as a setting:
 * context-doctor fix (cache-ttl)."
 */
export declare function renderCreditHours(c: CreditHoursReport | undefined): string[];
/** Under the cold returns: Claude Code renews the cache itself on this account, so keep-warm stands down there. */
export declare function keepaliveNote(k: CacheKeepalive | undefined): string[];
export {};
