/**
 * Cold resume: coming back to a large session after the prompt cache expired.
 *
 * Claude Code caches the conversation for an hour on a subscription (five
 * minutes on the API). Come back later and the next message re-sends the
 * whole context at the cache-WRITE rate (2x input for the 1-hour cache,
 * 1.25x for 5 minutes), and every message after it re-reads it (the model's
 * cache-read rate, 2.5-10% of input). On a 500k-token session that is the
 * most expensive moment of the day, and the one moment `/compact` is
 * cheapest to accept: the cache is being rebuilt anyway.
 *
 * Measured on the author's 133 days of Claude Code history: 401 returns to a
 * session over 150k tokens after more than 65 idle minutes (median context
 * 517k). Compacting right after the first reply, counting the compaction
 * request itself and only the messages up to the next such return, would have
 * saved $4,053 at list price, about $914 a month; it paid off in 296 of 401
 * cases, and the worst single loss was $2.30 (sessions left after a few more
 * messages). So this advises, with the numbers, and the user decides. (That
 * replay priced reads at 0.1x and writes at 1.25x of the session's first
 * model. At each model's own read rate, Opus 5.5 at 5% and Fable 5.1 at
 * 2.5%, the re-reads compaction avoids cost far less: the author's last 7
 * days went from $332 to $139.)
 *
 * It works where the proxy cannot: the desktop app's Code tab runs Claude Code
 * host-orchestrated and drops a settings-file ANTHROPIC_BASE_URL, but it runs
 * the every-prompt hook, which is where this is called from.
 */
import { type Extractor } from "./scan.js";
/**
 * Claude Code's own idle compaction (2.1.290+, account-gated by a server
 * flag; the `idleCompaction` setting can only turn it off). Read from the
 * 2.1.295 and 2.1.299 binaries: while a session sits idle on the 1-hour
 * cache, it compacts at 90% of the cache's lifetime (~54 minutes), while the
 * cache is still warm, when the context holds at least
 * CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS (floor 100k; default 200,000). It
 * skips 5-minute caches ("not_one_hour"), smaller sessions ("small"), a cache
 * that already lapsed (a machine asleep) and sessions near a usage limit.
 * The compact boundary it writes says trigger "auto", the same as a full
 * window, and is followed by an informational row with this text; the
 * headless host's variant (CLAUDE_CODE_SLEEP_COMPACT) queues a hidden
 * `/compact` instead. Either way a compaction ends the idle period, so the
 * cold-resume offer below stays silent after it, and keeps covering what
 * idle compaction skips: 5-minute caches, sessions of 150k-200k tokens, and
 * returns after the machine slept through the compaction moment.
 */
export declare const IDLE_COMPACT_NOTICE = "Compacted while idle";
/**
 * The same, as the Desktop app's Code tab and VS Code do it (2.1.314+): the
 * summary is written while the person is away and swapped in at their next
 * message once the cache has expired, so the boundary (`precomputed: true`)
 * and this notice come at the return, not at ~54 minutes. On the author's
 * machine 40 of these in 30 days (2.1.309 to 2.1.331), all in the Desktop
 * app, which this file counted as none until 2026-11-28.
 */
export declare const IDLE_COMPACT_AWAY_NOTICE = "Compacted using a summary written while you were away";
/**
 * The third (ROADMAP L5, read from the 2.1.334 binary): the same swap of a
 * summary written ahead, when Claude Code installs it because the prompt
 * cache expired rather than after an idle stretch (its `installedOnCacheExpiry`
 * is not "idle"). Claude Code's own compaction all the same: the return is
 * not offered `/compact`.
 */
export declare const IDLE_COMPACT_EXPIRED_NOTICE = "Compacted because the prompt cache expired, using a summary written earlier";
/** Claude Code's idle-compaction minimum when CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS is unset (2.1.299, unchanged in 2.1.332). */
export declare const IDLE_COMPACT_MIN_TOKENS = 200000;
/** Its floor for CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS (2.1.332: `Math.max(1e5, ...)`). */
export declare const IDLE_COMPACT_FLOOR_TOKENS = 100000;
/** The row Claude Code writes after an idle compaction's boundary (any of the three kinds). */
export declare function isIdleCompactNotice(e: any): boolean;
/**
 * Claude Code 2.1.332 compacts an idle session near a usage limit too, up
 * to a point. Through 2.1.331 it skipped any session whose limit status was
 * not "allowed" ("near_limit"), so a warning on either window stopped it;
 * from 2.1.332 it skips only a status that is rejected, or a warning at 70%
 * or more of the window that raised it (`utilization < 0.7`, no surpassed
 * threshold). Read from the two binaries. Everything else is unchanged: the
 * 1-hour cache only, the 200k default (100k floor), at 90% of the cache's
 * lifetime while it is still warm, `"idleCompaction": false` in settings to
 * turn it off (and, for the Desktop app's away summary,
 * `precomputeCompactionEnabled`), and a server flag per account.
 */
export declare const IDLE_COMPACT_UNDER_LIMIT_SINCE = "2.1.332";
/** The share of a limit window (%) at which 2.1.332 still skips idle compaction. */
export declare const IDLE_COMPACT_LIMIT_PCT = 70;
/** Claude Code arms idle compaction for this share of the cache's lifetime after the last request (2.1.332's 0.9: ~54 minutes). */
export declare const IDLE_COMPACT_AT = 0.9;
/** A limit reading as the ledger keeps it (limits.ts LimitReading): only what this needs. */
export interface LimitPoint {
    ts: number;
    window: string;
    pct: number;
    resetsAt?: number;
    windowMs?: number;
}
/**
 * How full the fuller of Claude's two limit windows was at `ts`, from the
 * limits ledger: each window's latest reading at or before it, while that
 * reading's window had not reset. Undefined when the ledger says nothing for
 * that moment (no reading, or every one stale): the limit condition is then
 * not applied.
 */
export declare function limitAt(readings: LimitPoint[]): (ts: number) => number | undefined;
/**
 * Whether Claude Code's own idle compaction would have compacted a session
 * left idle after request `prev` (ended at `prev.at`): its cache was the
 * 1-hour one, its context at least the minimum, and neither limit window was
 * at 70% or more then (when the ledger says). "claude": it ran on 2.1.332 or
 * later, so Claude Code compacts it itself (when idle compaction is on for
 * the account and the machine stays awake: an upper bound); "older": an
 * earlier Claude Code, which would once updated. Undefined: it would not,
 * or the transcript does not say which Claude Code ran it.
 */
export declare function idleCompactionCase(prev: {
    at: number;
    total: number;
    ttl: number;
    version?: string;
}, limit?: (ts: number) => number | undefined, minTokens?: number): "claude" | "older" | undefined;
/** Cold returns split by who would compact them (idleCompactionCase): their net /compact saving and count. */
export interface IdleSplit {
    claudeUsd: number;
    claude: number;
    olderUsd: number;
    older: number;
    /** The newest Claude Code these returns ran on, when it is IDLE_COMPACT_UNDER_LIMIT_SINCE or later (absent otherwise): the person already runs it, so no update is ahead. */
    newest?: string;
}
export declare const emptyIdleSplit: () => IdleSplit;
/** Add one cold return's net saving to the split; `version`, the Claude Code it ran on, keeps the newest at 2.1.332+. */
export declare function addToSplit(s: IdleSplit, idle: "claude" | "older" | undefined, netUsd: number, version?: string): void;
/** The newer of two Claude Code versions, counting only IDLE_COMPACT_UNDER_LIMIT_SINCE or later (L1). */
export declare function newerSince(a: string | undefined, b: string | undefined): string | undefined;
/**
 * The cold returns' /compact saving in two parts, in words: what Claude
 * Code's own idle compaction does (2.1.332+), and what is yours to do. So
 * the advice is not counted twice once Claude Code compacts those itself.
 */
export declare function idleSplitText(totalUsd: number, returns: number, s: IdleSplit, minTokens?: number): string[];
/**
 * What the request replays (`cache-ttl`, `compact-window`, the cold returns
 * of `savings`, `overhead`'s session starts) take from a Claude Code
 * transcript, as rows of the same shape, cut to what they read: assistant
 * rows (id, model, usage, time, uuid, thread), compaction boundaries, idle
 * compaction notices (either kind, as one), the Claude Code version of each
 * reply and notice, and the first user message with text (its length and
 * whether it reads as code: what the token estimate needs of it). A later row of a
 * reply already kept, in the same thread and with usage, is left out: every
 * reader meets it as a repeat of that reply and skips it.
 */
export declare const REQUEST_ROWS: Extractor<{
    ids: Record<string, number>;
    user: boolean;
}>;
/** The context at which Claude Code's idle compaction acts, as it reads the environment. */
export declare function idleCompactMinTokens(env?: NodeJS.ProcessEnv): number;
/**
 * The context at which Claude Code is certain to compact before sending:
 * its auto-compact window, which is the model's, or smaller when
 * CLAUDE_CODE_AUTO_COMPACT_WINDOW or the `autoCompactWindow` setting says
 * so. Not a share of it: on the author's history, cold returns at 95-99% of
 * a 1M window went on for 2 to 51 requests before Claude Code compacted, so
 * an offer there still paid; the one that compacted on the spot came at 96%.
 * The note to the model covers that case instead.
 *
 * With no window set, `sessionWindow` is the one Claude Code has put this
 * session on, when its transcript shows it (`ColdResume.claudeWindow`):
 * Claude Code 2.1.334's own lower window (ROADMAP K1, K6). Not the model's
 * list alone: 2.1.334 keeps a session that was already long when the lower
 * window came in at its full window (on the author's machine, Dec 2 04:56
 * UTC, a session at 860k on Opus 5.5 came back cold and was sent whole at
 * 869k, 40 minutes after another session had compacted at 368k), so taking
 * 400k for every 1M session would have silenced that offer.
 *
 * Undefined when auto-compaction is off or the window is unknown.
 */
export declare function autoCompactsAt(model: string | undefined, home?: string, env?: NodeJS.ProcessEnv, sessionWindow?: number): number | undefined;
/** The Claude Code version whose own "auto" window is near 400k on most current 1M models (CHANGELOG, 2026-12-01). */
export declare const DEFAULT_WINDOW_SINCE = "2.1.334";
/** That window. */
export declare const CLAUDE_DEFAULT_WINDOW = 400000;
/**
 * A mid-work auto compaction in this band, on a 1M model, is at a window near
 * 400k, not 1M (the author's: 368k on 2.1.334; every earlier one ~965k).
 */
export declare const NEAR_DEFAULT: readonly [300000, 450000];
/**
 * A transcript row that shows Claude Code compacting at its own lower window
 * (K1's test, per row): an automatic compaction on 2.1.334+, not written
 * ahead while the person was away (`precomputed`), that read a context near
 * 400k. Its window then, else undefined.
 */
export declare function lowerWindowCompaction(e: any): number | undefined;
/** Just past Claude Code's one-hour cache, as Claude Code's own idle clearing uses. */
export declare const COLD_IDLE_MS: number;
/** Margin past a cache's lifetime before a return counts as cold. */
export declare const COLD_MARGIN_MS: number;
/**
 * How long the cache entry a reply left behind lives: one hour when the reply
 * wrote the 1-hour cache, five minutes when it wrote only the 5-minute one,
 * and otherwise whatever the last write before it used (a read refreshes an
 * entry at its own lifetime). Claude Code's main thread wrote the 1-hour cache
 * until 2.1.295, which often writes the 5-minute one (in the author's last 3
 * days, 1,307 main-thread replies wrote only 5-minute entries): a gate fixed
 * at 65 minutes missed every return between 10 and 65 minutes to those
 * sessions, cold as they were. Undefined when nothing says.
 */
export declare function writtenTtlMs(u: any): number | undefined;
/** Below this, a rebuilt cache is cheap and compaction is not worth the interruption. */
export declare const COLD_MIN_TOKENS = 150000;
/** What a compacted session restarts from: system prompt and tools plus the summary. */
export declare const AFTER_COMPACT_TOKENS = 45000;
export interface ColdResume {
    idleMs: number;
    /** Context size at the last request, from the API's own usage. */
    tokens: number;
    model?: string;
    /** Timestamp of the last assistant reply: identifies this idle period. */
    lastReplyAt: number;
    /** This message's cost to rebuild the cache, at list price and the session's write TTL mix. */
    resumeUsd?: number;
    /** Each later message's cost to re-read the context, at list price. */
    perMessageUsd?: number;
    /** `resumeUsd` is Claude Code's own estimate (SessionStart), which honours a managed modelPricing. */
    claudeCodePriced?: boolean;
    /** How long the cache the last reply left behind lives, as the gate counted it. */
    ttlMs?: number;
    /**
     * The window Claude Code has put this session on, when the transcript's
     * tail shows it compacting there before the last reply (Claude Code
     * 2.1.334's lower window: lowerWindowCompaction); absent otherwise.
     */
    claudeWindow?: number;
}
/**
 * What Claude Code's SessionStart hook says on a resume (2.1.29x):
 * `seconds_since_last_response`, `context_tokens`,
 * `prompt_cache_likely_expired` (idle past the TTL the transcript wrote at)
 * and `estimated_cache_write_usd` (re-caching context_tokens at that TTL, at
 * the managed modelPricing when set, otherwise list price). The hook keeps
 * it with the session's state, and the first prompt after the resume uses
 * it: Claude Code's verdict and price over the transcript's inference.
 */
export interface ResumeVerdict {
    /** When the resumed transcript's last reply was written (now - seconds_since_last_response). */
    replyAt: number;
    /** When the session started (the verdict's moment). */
    at: number;
    expired: boolean;
    usd?: number;
}
export declare function resumeVerdict(input: any, now?: number): ResumeVerdict | undefined;
/**
 * Apply Claude Code's resume verdict to what the transcript showed. It
 * describes this idle period when its reply time matches (seconds are
 * rounded); a "still warm" verdict holds only for the cache's shortest life
 * after it was given. Undefined: no offer.
 */
export declare function withResumeVerdict(c: ColdResume | undefined, v: ResumeVerdict | undefined, now?: number): ColdResume | undefined;
/**
 * Is the prompt being submitted now a return to a large, cache-cold session?
 * Reads only the transcript's tail. Undefined when not (or when unreadable).
 */
export declare function detectColdResume(path: string, now?: number, idleMs?: number, minTokens?: number): ColdResume | undefined;
/**
 * What this session pays to write a token to the cache, relative to input:
 * the 5-minute/1-hour mix of the main-thread writes in the transcript's
 * tail (subagents write 5 minutes and are not this context). The tail, not
 * the whole file, because it is the TTL the harness writes at now: on the
 * author's machine Claude Code 2.1.295 (desktop app) moved main-thread
 * writes from 1 hour to 5 minutes, and 7 of the 12 largest recent sessions
 * switched mid-file. 1.25x when the tail records no split or no writes.
 * Reads only the tail, so the every-prompt hook can afford it.
 */
export declare function sessionWriteMultiplier(path: string): number;
/**
 * The one line shown to the USER in the app (hook `systemMessage`). In the
 * first week the offer lived only inside the model's reply and was acted on
 * 1 time in 33; a notice of its own is harder to miss.
 */
export declare function renderColdResumeNotice(c: ColdResume): string;
/** The note the hook hands the model: the numbers, and one sentence to say. */
export declare function renderColdResume(c: ColdResume): string;
export interface ColdResumeEvent {
    at: number;
    tokens: number;
    /** Messages until the session ended, was compacted, or went cold again. */
    messagesAfter: number;
    /** Net USD compaction after the first reply would have saved (negative: cost). */
    netUsd: number;
    /** Whether Claude Code's own idle compaction would have taken it (idleCompactionCase). */
    idle?: "claude" | "older";
    /** The Claude Code the session ran on before the pause. */
    version?: string;
}
/**
 * Replay a transcript's billed usage and price what compacting at each cold
 * resume would have saved. Each resume only counts the messages up to the
 * next one (no double counting), and the compaction request is a cost.
 *
 * Each request at its own model's prices: a session that moved from a $4 to
 * a $10 model was priced at the first throughout, and one that opened with
 * a "<synthetic>" row not at all. A re-write that never happened (a cold
 * read of what compaction would have removed, the fresh context after it)
 * at the session's own 5-minute/1-hour write mix, not 1.25x. `runRows` is
 * shared by every transcript of one report (see replyCounter): a forked
 * session's copy of its parent's history shapes the timeline, but a resume
 * in it was counted under the transcript that met it first.
 */
export declare function coldResumeEvents(path: string, idleMs?: number, minTokens?: number, runRows?: Set<string>, limit?: (ts: number) => number | undefined): ColdResumeEvent[];
/**
 * How often the cold-resume offer was acted on: offers (ledger events) whose
 * session has a compaction within an hour after. `sessionPaths` maps the
 * ledger's 12-char session id to its transcript. Only lines that mention a
 * compact boundary are parsed, so even very large transcripts scan quickly.
 */
export declare function coldResumeFollowThrough(offers: {
    ts: number;
    sid?: string;
}[], sessionPaths: Map<string, string>): {
    offers: number;
    compacted: number;
};
/**
 * For `doctor`: in main transcripts written since `since`, the idle periods
 * Claude Code 2.1.332+ would have compacted (idleCompactionCase "claude",
 * idle past 90% of the hour, and no compaction before the next request), and
 * the idle compactions it recorded on 2.1.332+ (either notice). Periods with
 * none recorded mean idle compaction did not run: off for the account, or
 * turned off in settings.
 */
export declare function idleCompactionSeen(paths: string[], since: number, limit?: (ts: number) => number | undefined, minTokens?: number): {
    missed: number;
    compacted: number;
};
