/**
 * Past the plan's limit: which Claude Code requests were paid from usage
 * credits ("extra usage"), and about how much.
 *
 * With extra usage on, Claude Code keeps working when a weekly or 5-hour
 * limit runs out and the requests are paid from credits: real money that
 * the limits' % no longer shows. Three sources say when:
 *
 *  - The proxy records the API's `anthropic-ratelimit-unified-overage-*`
 *    headers into the limits ledger (limits.ts recordOverage). A request
 *    made while the newest of those readings (at most 16 minutes old) said
 *    `in-use: true` was paid from credits; `false` says it was not.
 *  - The plugin's mod and the status line hand over only the windows' %,
 *    nothing about credits. A request that still went through (it has
 *    usage in its transcript) after a window read 100% and before that
 *    window reset is past the limit, and with extra usage on most likely
 *    paid from credits: counted as inferred, and said to be. With extra
 *    usage off (`~/.claude.json`, claudedir.ts readExtraUsage) nothing is
 *    inferred.
 *  - Claude Code's own cache (cacheStretchesOf, below): from 2.1.331 on a
 *    subscription it writes the main conversation's cache for 1 hour, and
 *    for 5 minutes only while it is on usage credits (or a setting says
 *    so). One model's main-thread writes going from 1 hour to 5 minutes
 *    while another model's stay at 1 hour is that model's own limit (the
 *    Fable limit) running out: counted as inferred, said to be.
 *
 * Dollars are each request at API list prices, as `spend` prices it.
 * Whether usage credits are billed at exactly those prices is not verified
 * here, so every figure is said to be an estimate. Read only by commands
 * the user runs (`limits`, `spend`, `doctor`, `budget`), and by the
 * budget's hook at a threshold it already speaks at: nothing is drawn or sent.
 */
import { type ExtraUsage } from "./claudedir.js";
import { type LimitReading, type OverageReading, type UsagePoint, type WindowStatus } from "./limits.js";
/** A window that read 100%: from that reading until it reset. */
export interface SpentSpan {
    window: "five_hour" | "seven_day";
    /** The first reading at 100% or more. */
    from: number;
    /** Its reset, else the next reading of a new period, else its last reading at 100% plus the keepalive. */
    to: number;
    resetsAt?: number;
}
/**
 * The stretches in which a Claude window stood at 100% or more: from its
 * first such reading to the window's reset. Within a period the % never
 * falls, so once a window reads 100% it is spent until it resets.
 */
export declare function spentSpans(readings: LimitReading[]): SpentSpan[];
/**
 * `~/.claude.json`'s extra usage is the account now, not then: an
 * organization can turn it off after a week on credits (the author's, Dec 8
 * 2026: `org_level_disabled` after Dec 1-5 on credits, and every report
 * dropped that week). With it off Claude Code stops at a used-up limit, so
 * requests that still went through this long after a window's first 100%
 * reading probably went on credits then. Inside it a request may only have
 * been in flight.
 */
export declare const PAID_PROOF_MS: number;
/** And at least this many of them, on models the plan's meter stops (not a handful: the last ones before the block, retries). */
export declare const PAID_PROOF_MIN = 20;
/**
 * Models with a weekly allowance of their own (Claude Code's
 * `seven_day_overage_included`, the "Fable limit": FABLE_WINDOW in
 * limits.ts). Past the plan's 100% they may run on that allowance, not on
 * credits: on the author's Dec 6, 1,675 Fable 5.2 requests went through two
 * 5-hour windows at 100%, beside 75 Opus 5.5 ones. With extra usage reading
 * off now they prove nothing and are not counted.
 */
export declare const OWN_LIMIT_MODEL: RegExp;
export declare const ownLimitModel: (model: string | undefined) => boolean;
/**
 * The spent windows that count as on credits: every one, unless extra usage
 * reads off now; then only those in which at least PAID_PROOF_MIN requests on
 * models the meter stops (not ownLimitModel) kept going through past
 * PAID_PROOF_MS.
 */
export declare function paidSpans(spans: SpentSpan[], extra: ExtraUsage | undefined, points?: Array<{
    ts: number;
    model?: string;
}>): SpentSpan[];
/** How a request was found to be on credits: the API's replies said so, or a window read 100% and it still went through. */
export type CreditsHow = "headers" | "inferred";
/** One run of requests past the limit: one window's period, or one stretch the API's replies alone mark. */
export interface CreditsEpisode {
    /** The window that ran out, when a reading says which. */
    window?: "five_hour" | "seven_day";
    /** When it ran out: the first reading at 100%, else the first reply that said credits were in use. */
    ranOutAt: number;
    /** When that window resets (absent when only the API's replies mark the episode). */
    resetsAt?: number;
    /** Still past the limit at the report's time. */
    current: boolean;
    /** The first and last request on credits. */
    first: number;
    last: number;
    requests: number;
    /** At API list prices: an estimate of what the credits paid. */
    usd: number;
    /** Of `requests`: marked by the API's replies, and inferred from a window at 100%. */
    fromHeaders: number;
    inferred: number;
    /** Inferred while extra usage reads off now (paidSpans): models with a limit of their own left out, said as probable. */
    offNow?: true;
}
export interface CreditsSummary {
    episodes: CreditsEpisode[];
    requests: number;
    usd: number;
    fromHeaders: number;
    inferred: number;
    /** Extra usage reads off now, yet requests kept going through past a 100% reading (paidSpans): probably on then. */
    offNow?: true;
}
export interface CreditsInputs {
    readings: LimitReading[];
    overage: OverageReading[];
    /** `~/.claude.json`'s word; `enabled: false` infers only where requests kept going through past the 100% reading (paidSpans). */
    extraUsage?: ExtraUsage;
    now: number;
}
/**
 * Sort requests (anything with a time and dollars: limits' usage points,
 * spend's items) into runs past the limit. A request counts when the
 * credits reading that speaks for it says in use, or, with no such
 * reading, when it falls in a spent window that counts as paid (paidSpans:
 * any, unless extra usage reads off now).
 */
export declare function creditsOf(points: Array<{
    ts: number;
    usd: number;
    model?: string;
}>, inp: CreditsInputs): CreditsSummary;
export interface CreditsOptions {
    now?: number;
    logPath?: string;
    /** Claude Code transcripts to read (tests); default every one in the period. */
    claudePaths?: string[];
    /** `~/.claude.json`'s word (tests); default read from the home below. */
    extraUsage?: ExtraUsage | null;
    home?: string;
}
/** The ledger's readings for a period starting at `since`, a week earlier too (a weekly window spent before it still counts in it). */
export declare function creditsInputs(since: number, opts?: CreditsOptions): CreditsInputs;
/**
 * Nothing in the ledger could put a request past the limit: no spent window,
 * no reply that said credits were in use. Extra usage reading off now does
 * not settle it: whether requests went through past the 100% reading does
 * (paidSpans).
 */
export declare function nothingPast(inp: CreditsInputs): boolean;
/**
 * The last `days` days of Claude Code past the plan's limit, for `limits`:
 * the ledger, and the transcripts only when the ledger says something was.
 * Undefined when nothing was.
 */
export declare function creditsReport(days?: number, opts?: CreditsOptions): (CreditsSummary & {
    extraUsage?: ExtraUsage;
}) | undefined;
/** The same from `since` to now (`budget`'s day or week). Undefined when nothing was past the limit. */
export declare function creditsSince(since: number, opts?: CreditsOptions): (CreditsSummary & {
    extraUsage?: ExtraUsage;
}) | undefined;
/**
 * The first Claude Code whose cache lifetime is known to say "usage
 * credits". 2.1.331 and 2.1.332 (read from their binaries) choose, for a
 * subscriber's main conversation: a setting first (FORCE_PROMPT_CACHING_5M,
 * CLAUDE_CODE_PROMPT_CACHE_TTL, `promptCacheTtl`, ENABLE_PROMPT_CACHING_1H;
 * CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL=5m cuts 1 hour to 5 minutes), then
 * 5 minutes while on usage credits (`isUsingOverage`, or an extra-usage
 * status under a server flag), else 1 hour. 2.1.311 also cut some models to
 * 5 minutes by a server flag (`live_5m_cache`), and 2.1.293 to 2.1.321
 * wrote 5-minute stretches no ledger can explain, so earlier versions are
 * not read.
 */
export declare const CACHE_CREDITS_FROM = "2.1.331";
/** One main-thread request, as the cache inference reads it. */
export interface CacheRow {
    ts: number;
    model?: string;
    /** Its cache write: any 1-hour tokens, 5-minute tokens only, or none. */
    ttl?: "1h" | "5m";
    /** Its transcript: one session. */
    session: string;
    /** The Claude Code that sent it. */
    version?: string;
    /** At list price, as `spend` prices it. */
    usd: number;
}
/** A stretch in which one model's cache went to 5 minutes while another model's stayed at 1 hour. */
export interface CacheStretch {
    model: string;
    /** Its first and last 5-minute write. */
    from: number;
    to: number;
    /** The model's main-thread requests from `from` to `to` in the period, and their dollars at list prices: an estimate of what usage credits paid. */
    requests: number;
    usd: number;
    /** Of `requests`: those that wrote the cache at 5 minutes. */
    fiveMinute: number;
    /** The model that kept writing 1 hour meanwhile. */
    steady: string;
}
/** `v` is `min` or later (a missing version is not). */
export declare function versionAtLeast(v: string | undefined, min: string): boolean;
/**
 * The stretches past a limit that Claude Code's own cache shows. Pure: `rows`
 * are main-thread requests only (no subagent, no sidechain), from folders
 * where no setting fixes the cache's lifetime, on a subscription. The rule:
 *
 *  - only rows from Claude Code CACHE_CREDITS_FROM or later count;
 *  - a stretch is one model's run of 5-minute writes, across sessions; a
 *    1-hour write of that model ends it unless at most STRAY_1H of them are
 *    followed by a 5-minute one, and so does an hour with none;
 *  - it needs MIN_FIVE 5-minute writes, a session in it whose previous write
 *    on that model was 1 hour (the switch, seen inside one session: never a
 *    session that wrote 5 minutes from its start, as an API key does), and
 *    another model that kept writing 1 hour meanwhile (MIN_STEADY writes,
 *    STEADY_SHARE of them): a cut every model shared (a server-side default,
 *    the weekly limit the % readings already cover) is not counted;
 *  - its requests are all that model's main-thread requests from its first
 *    to its last 5-minute write within [since, until], less those `counted`
 *    (the ledger's readings already speak for them).
 */
export declare function cacheStretchesOf(rows: CacheRow[], opts?: {
    since?: number;
    until?: number;
    counted?: (ts: number) => boolean;
}): CacheStretch[];
/** Signed in to a Claude subscription: `oauthAccount` in `~/.claude.json`. */
export declare function signedInToClaude(home?: string, env?: NodeJS.ProcessEnv): boolean;
/**
 * Why Claude Code's cache lifetime in `cwd` says nothing about usage
 * credits, as the settings and environment stand now: a setting or variable
 * fixes it, or requests there bill an API key or a cloud provider (no
 * subscription). Undefined when nothing does. Never names a key's value.
 */
export declare function cacheTtlFixed(cwd: string | undefined, home?: string, env?: NodeJS.ProcessEnv): string | undefined;
export interface CacheCreditsOptions {
    now?: number;
    /** Main Claude Code transcripts to read (tests); default every one in the period. */
    claudePaths?: string[];
    home?: string;
    env?: NodeJS.ProcessEnv;
    /** `~/.claude.json`'s word on extra usage (tests); null: not read. Off: nothing is inferred. */
    extraUsage?: ExtraUsage | null;
    /** Signed in to a subscription (tests); default `oauthAccount` in `~/.claude.json`. */
    subscribed?: boolean;
    /** The ledger's readings (creditsInputs): a request they speak for is theirs, not counted again. */
    inputs?: CreditsInputs;
}
/**
 * The cache's stretches past a limit from `since` to now, on this machine:
 * nothing unless signed in to a subscription with extra usage not off. The
 * main transcripts of the period (and CACHE_CONTEXT_MS before, for the
 * 1-hour writes a stretch starts from); a transcript whose folder fixes the
 * cache's lifetime or bills an API key (cacheTtlFixed) is left out. Never
 * throws: a report's own figures must not be lost to it.
 */
export declare function cacheCredits(since: number, opts?: CacheCreditsOptions): CacheStretch[];
/**
 * One stretch in plain words: "Nov 27 09:59-13:22: Fable 5.2 ran past its
 * limit (Claude Code cut its cache to 5 minutes, which it does only on usage
 * credits): 365 requests, about $93 at API list prices (an estimate)."
 */
export declare function cacheStretchLine(s: CacheStretch): string;
/**
 * When this machine's Claude Code was on usage credits, as the limits ledger
 * says: a credits reading that says in use (or not) speaks for its moment;
 * else a window at 100% with extra usage not off (creditsOf's rule). The
 * 2.1.334 binary (`m1e`) picks the main conversation's cache lifetime as:
 * FORCE_PROMPT_CACHING_5M, then CLAUDE_CODE_PROMPT_CACHE_TTL, then the
 * `promptCacheTtl` setting, then ENABLE_PROMPT_CACHING_1H; with none of them
 * set, 5 minutes while on usage credits (`isUsingOverage`, or an extra-usage
 * status under a server flag) and 1 hour otherwise on a subscription. So in
 * these hours the cache is 5 minutes unless a setting says otherwise, and
 * `promptCacheTtl: "1h"` keeps it an hour there too.
 */
export interface CreditHours {
    /** The stretches on credits, merged, oldest first, within [since, now]. */
    spans: Array<{
        from: number;
        to: number;
    }>;
    /** Hours on credits in all. */
    hours: number;
    /** Whether a request at `ts` was on credits. */
    at: (ts: number) => boolean;
}
/**
 * Pure: CreditHours from the ledger's inputs, for [since, inp.now]. Undefined
 * when no moment in it was on credits. `points`: this machine's requests, which
 * say whether a spent window was paid when extra usage reads off now (paidSpans).
 */
export declare function creditHoursOf(inp: CreditsInputs, since: number, points?: Array<{
    ts: number;
    model?: string;
}>): CreditHours | undefined;
/** CreditHours from this machine's ledger for the `days` before now (or [since, now]). Never throws. */
export declare function creditHours(since: number, opts?: CreditsOptions): CreditHours | undefined;
/** "Dec 1 11:15 to Dec 5 00:30": the first and last moment on credits, local time. */
export declare function creditHoursText(c: CreditHours): string;
/**
 * The weekly limit at the recent pace runs out before it resets, and extra
 * usage is on: Claude Code would keep working on usage credits from then
 * until the reset. About how much, at the last 24 hours' dollars an hour on
 * this machine (list prices, an estimate).
 */
export interface CreditsAhead {
    /** When the weekly limit runs out at the recent pace, and when it resets, ms. */
    runsOutAt: number;
    resetsAt: number;
    /** Hours from the run-out (or now, if later) to the reset. */
    hours: number;
    /** Claude Code's list-price dollars an hour over the last 24 hours, on this machine, subagents included. */
    usdPerHour: number;
    /** hours times usdPerHour. */
    usd: number;
    /** The model most of those dollars went to, and its share, when it is most of them. */
    model?: string;
    modelShare?: number;
    /** The window's average pace (% an hour), and whether the limit lasts to the reset at it. */
    averagePerHour?: number;
    averageLasts?: boolean;
    /**
     * With both paces checked on past weeks (limits.ts paceCheck): the one the
     * run-out uses, and the dollars at each of the two, low and high (0 for
     * one that lasts to the reset).
     */
    pace?: "recent" | "average";
    usdLow?: number;
    usdHigh?: number;
}
/** Extra usage on, and nothing in `~/.claude.json` saying credits are not paying now. */
export declare function extraUsageOn(x: ExtraUsage | undefined): boolean;
/**
 * The weekly window's run-out and what the hours past it would cost. Pure:
 * `usage` is the last 24 hours' requests. Undefined unless extra usage is on
 * and the weekly window, read recently, runs out before its reset at the
 * recent pace, with dollars to price the hours at.
 */
export declare function creditsAhead(status: WindowStatus | undefined, extra: ExtraUsage | undefined, usage: Array<Pick<UsagePoint, "ts" | "usd" | "model">>, now: number): CreditsAhead | undefined;
export interface CreditsAheadOptions {
    now?: number;
    logPath?: string;
    /** Claude Code transcripts to read (tests); default every one touched in the last day. */
    claudePaths?: string[];
    /** `~/.claude.json`'s word (tests); default read from the home below. */
    extraUsage?: ExtraUsage | null;
    home?: string;
    /** The weekly window's status when the caller has it (`limits`); default read from the ledger. */
    status?: WindowStatus;
}
/**
 * creditsAhead from this machine: `~/.claude.json` first, then the ledger's
 * weekly window, and the transcripts of the last day only when both say it
 * applies. Never throws: a command's own figures must not be lost to it.
 */
export declare function creditsAheadNow(opts?: CreditsAheadOptions): CreditsAhead | undefined;
/**
 * One line: "Extra usage is on: at this pace your weekly limit runs out on
 * Thu, Nov 26 at 18:19, 46 hours before it resets, and Claude Code would
 * keep working on usage credits until then: about $1,234 at API list prices
 * (an estimate), at your last 24 hours' $26.80 an hour, mostly Fable 5.2.
 * At this week's average pace (0.55% an hour) it lasts until the reset."
 */
export declare function creditsAheadLine(a: CreditsAhead, now: number): string;
/**
 * A Claude window reads 100% and has not reset, with extra usage on: every
 * request until the reset is paid from usage credits. About how much more,
 * at two paces this machine's own dollars give: the last 24 hours' and this
 * window's average since it began (the dollar side of the two paces J3
 * checks on past weeks). List prices, an estimate.
 */
export interface CreditsNow {
    window: "seven_day" | "five_hour";
    resetsAt: number;
    /** Hours from now to the reset. */
    hours: number;
    /** Claude Code's list-price dollars an hour on this machine, subagents included: over the last 24 hours, and since the window began. */
    recentUsdPerHour: number;
    averageUsdPerHour: number;
    /** The dollars to the reset at the lower and the higher of the two paces. */
    usdLow: number;
    usdHigh: number;
    /** The weekly window's checked pace (limits.ts paceCheck), when there is one: the one that missed less on past weeks. */
    pace?: "recent" | "average";
    /** The dollars at that pace. */
    usd?: number;
    /**
     * The last 24 hours ran under half the window's average: a lull, not used
     * as the low end (K3's Dec 2 range read one and ran 30-55% low). The
     * range is then the window's average alone (L3).
     */
    lull?: boolean;
}
/** The window that is used up now, if one is: the weekly first (it holds longer), else the 5-hour one. */
export declare function spentWindow(statuses: Array<WindowStatus | undefined>, now: number): WindowStatus | undefined;
/**
 * Pure: `status` is a Claude window at 100% (spentWindow), `usage` this
 * machine's requests since the window began (and the last 24 hours).
 * Undefined unless extra usage is on, the window is used up and has not
 * reset, and there are dollars to set a pace.
 */
export declare function creditsNow(status: WindowStatus | undefined, extra: ExtraUsage | undefined, usage: Array<Pick<UsagePoint, "ts" | "usd">>, now: number): CreditsNow | undefined;
export interface CreditsNowOptions {
    now?: number;
    logPath?: string;
    /** Claude Code transcripts to read (tests); default every one touched since the window began. */
    claudePaths?: string[];
    /** `~/.claude.json`'s word (tests); default read from the home below. */
    extraUsage?: ExtraUsage | null;
    home?: string;
    /** The Claude windows' statuses when the caller has them (`limits`); default read from the ledger. */
    statuses?: WindowStatus[];
}
/**
 * creditsNow from this machine: `~/.claude.json` first, then the ledger's
 * windows, and the transcripts since the window began only when both say it
 * applies. Never throws: a command's own figures must not be lost to it.
 */
export declare function creditsNowFor(opts?: CreditsNowOptions): CreditsNow | undefined;
/**
 * One line, for `limits` (with the way to cap it) and `budget` (without:
 * a budget is set). "Extra usage is on, so the 3 days 2 hours to the reset
 * run on usage credits, about $160 to $800 more at your pace: $800 at this
 * window's average $245 a day (the pace that missed less on your past
 * weeks), $160 at the last 24 hours' $48 a day; at API list prices, an
 * estimate. To cap it: context-doctor budget <dollars>/day --block."
 */
export declare function creditsNowLine(c: CreditsNow, opts?: {
    capHint?: boolean;
}): string;
/**
 * Past a limit with extra usage on, read cheaply (the ledger and
 * `~/.claude.json`, no transcripts): which window, for `fix`'s header.
 */
export declare function onCreditsNow(opts?: {
    now?: number;
    logPath?: string;
    extraUsage?: ExtraUsage | null;
    home?: string;
}): CreditsNow["window"] | undefined;
/**
 * K3's range ran 30-55% low on its first week and nothing said so. Each
 * creditsNow forecast `limits` or `budget` prints is recorded (a small
 * ledger beside the limits log, at most one per window period an hour);
 * after that window resets, `limits` says what the first one of it said and
 * what the dollars after it came to, at list prices.
 */
export interface ForecastRecord {
    /** When it was made. */
    at: number;
    window: CreditsNow["window"];
    /** The reset it was made for: with `window`, the window period it belongs to. */
    resetsAt: number;
    hours: number;
    low: number;
    high: number;
    lull?: boolean;
}
/** Beside the limits log: ~/.claude/.context-doctor-forecasts.jsonl, or context-doctor's own state folder. */
export declare function forecastsPath(): string;
/** Every forecast recorded, oldest first; a line that does not parse is skipped. */
export declare function readForecasts(path?: string): ForecastRecord[];
/**
 * Record a forecast: called by `limits` and `budget` when they print one.
 * Nothing when one for the same window period was recorded in the last
 * hour, or when the state folder is not there. Never throws; true when written.
 */
export declare function recordForecast(c: CreditsNow, now?: number, path?: string): boolean;
/** A forecast and what the dollars from it to its reset came to (list prices, this machine's Claude Code, subagents included). */
export interface ForecastGrade {
    forecast: ForecastRecord;
    usd: number;
    requests: number;
}
/**
 * The forecasts to grade at `now`: for each window, the newest period that
 * has reset (graded until one window length after its reset), and its first
 * forecast: the one made furthest ahead.
 */
export declare function forecastsDue(list: ForecastRecord[], now: number): ForecastRecord[];
/** Pure: the dollars from the forecast to its reset. */
export declare function gradeForecast(f: ForecastRecord, usage: Array<Pick<UsagePoint, "ts" | "usd">>): ForecastGrade;
/** The grades due now, from the recorded forecasts and the transcripts over their span. Never throws. */
export declare function forecastGradesFor(opts?: {
    now?: number;
    path?: string;
    claudePaths?: string[];
}): ForecastGrade[];
/**
 * One line: "Forecast on Dec 2: $519-$1,085 on usage credits for the 78
 * hours to the weekly reset; it came to $1,510 (at list, an estimate),
 * above the range (1.4x its top)."
 */
export declare function forecastGradeLine(g: ForecastGrade, now: number): string;
/** "at 14:05" within the day, else "on Tue, Nov 17 at 14:05": local time. */
export declare function whenText(ms: number, now: number): string;
/** The dollars, in the words every report uses: list prices, an estimate. */
export declare const AT_LIST_PRICES = "at API list prices (an estimate)";
/**
 * One episode in plain words: "Your weekly limit ran out on Tue, Nov 17 at
 * 14:05; 37 requests after that were paid from usage credits, about $41.20
 * at API list prices (an estimate)." Inferred ones say so.
 */
export declare function episodeLine(e: CreditsEpisode, now: number): string;
/** Lines for `limits`: one per episode, newest last, and what "inferred" and the dollars mean when it applies. */
export declare function creditsLines(r: CreditsSummary, now: number): string[];
/**
 * `doctor`'s line on extra usage, from `~/.claude.json`: on, on but held
 * back (and why), or off. Undefined when the file says nothing (an API key,
 * never signed in).
 */
export declare function extraUsageText(x: ExtraUsage | undefined): {
    on: boolean;
    text: string;
} | undefined;
