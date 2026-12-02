/**
 * Where Claude Code keeps its user configuration.
 *
 * `~/.claude` (settings.json, projects/, skills/) and `~/.claude.json` (MCP
 * servers, per-project state), unless CLAUDE_CONFIG_DIR names another
 * folder: then both live there (read from the 2.1.309 binary: the global
 * file is `join(CLAUDE_CONFIG_DIR || home, ".claude.json")`, the settings
 * folder CLAUDE_CONFIG_DIR itself). A caller that passes its own `home`
 * (tests, a throwaway home) gets that home's folders: the variable describes
 * the real user's setup, not someone else's.
 */
/** `~/.claude`, or CLAUDE_CONFIG_DIR. */
export declare function claudeDir(home?: string, env?: NodeJS.ProcessEnv): string;
/** `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json`. */
export declare function claudeJsonPath(home?: string, env?: NodeJS.ProcessEnv): string;
/**
 * Is Claude Code on this machine? Its `~/.claude.json`, or a `~/.claude`
 * that is not only context-doctor's own files. A folder of ours alone is
 * not Claude Code: the budget, the ledger and the Codex and Gemini CLI hooks
 * keep their files there, so on a machine with only Codex `budget 50/day`
 * made `install` wire a Claude Code that is not there.
 */
export declare function claudeCodePresent(home?: string, env?: NodeJS.ProcessEnv): boolean;
/**
 * Whether the signed-in account pays past its plan's limit from usage
 * credits ("extra usage"), as Claude Code last cached it in `~/.claude.json`:
 * `oauthAccount.hasExtraUsageEnabled` (from the account's profile) and the
 * top-level `cachedExtraUsageDisabledReason` (the last reply's
 * `anthropic-ratelimit-unified-overage-disabled-reason`, null when it had
 * none: read from the 2.1.311 binary). Undefined when the file has neither
 * (an API key, Bedrock, Vertex, never signed in) or cannot be read.
 */
export interface ExtraUsage {
    enabled?: boolean;
    /** Why the last reply said credits are off ("out_of_credits", "org_level_disabled"...); null: it said nothing against them. */
    disabledReason?: string | null;
}
export declare function readExtraUsage(home?: string, env?: NodeJS.ProcessEnv): ExtraUsage | undefined;
/**
 * Claude Code's own prompt-cache keepalive (`cache_touch`, anthropics/claude-code
 * #112940), read from the 2.1.311 and 2.1.334 binaries: while a subscriber's
 * main conversation writes the 1-hour cache, Claude Code renews it with a
 * small `/v1/messages/cache_touch` request every `touchIntervalSeconds` (30 by
 * default) for `activityWindowMinutes` (60) after the last activity, so the
 * cache outlives a pause by that much plus its hour. It is on only when the
 * account's server flag `tengu_sequential_cloud` is an object (Claude Code
 * caches its flags in `~/.claude.json` under `cachedGrowthBookFeatures`; false
 * or absent is off), never on a 5-minute cache (an API key, usage credits),
 * and an organization's policy (`allow_cache_keepalive`, denied under HIPAA)
 * can still refuse it, which this file does not show. Undefined when the
 * flag is not there (an older Claude Code, never signed in).
 */
export interface CacheKeepalive {
    on: boolean;
    /** Minutes after the last activity it keeps renewing (`activityWindowMinutes`). */
    activityMinutes: number;
    touchSeconds: number;
}
export declare function readCacheKeepalive(home?: string, env?: NodeJS.ProcessEnv): CacheKeepalive | undefined;
/** A path for messages: the home folder as `~`. */
export declare function tilde(p: string): string;
