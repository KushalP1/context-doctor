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
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
function configDirEnv(home, env) {
    if (home !== undefined && home !== homedir())
        return undefined;
    const v = env.CLAUDE_CONFIG_DIR?.trim();
    return v ? resolve(v) : undefined;
}
/** `~/.claude`, or CLAUDE_CONFIG_DIR. */
export function claudeDir(home, env = process.env) {
    return configDirEnv(home, env) ?? join(home ?? homedir(), ".claude");
}
/** `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json`. */
export function claudeJsonPath(home, env = process.env) {
    return join(configDirEnv(home, env) ?? home ?? homedir(), ".claude.json");
}
/**
 * Is Claude Code on this machine? Its `~/.claude.json`, or a `~/.claude`
 * that is not only context-doctor's own files. A folder of ours alone is
 * not Claude Code: the budget, the ledger and the Codex and Gemini CLI hooks
 * keep their files there, so on a machine with only Codex `budget 50/day`
 * made `install` wire a Claude Code that is not there.
 */
export function claudeCodePresent(home, env = process.env) {
    if (existsSync(claudeJsonPath(home, env)))
        return true;
    try {
        const entries = readdirSync(claudeDir(home, env));
        return entries.length === 0 || entries.some((f) => !f.startsWith(".context-doctor"));
    }
    catch {
        return false;
    }
}
export function readExtraUsage(home, env = process.env) {
    try {
        const j = JSON.parse(readFileSync(claudeJsonPath(home, env), "utf8"));
        if (!j || typeof j !== "object")
            return undefined;
        const out = {};
        const en = j.oauthAccount?.hasExtraUsageEnabled;
        if (typeof en === "boolean")
            out.enabled = en;
        const r = j.cachedExtraUsageDisabledReason;
        if (r === null || (typeof r === "string" && /^[a-z_]{1,60}$/.test(r)))
            out.disabledReason = r;
        return Object.keys(out).length ? out : undefined;
    }
    catch {
        return undefined;
    }
}
export function readCacheKeepalive(home, env = process.env) {
    try {
        const j = JSON.parse(readFileSync(claudeJsonPath(home, env), "utf8"));
        const f = j?.cachedGrowthBookFeatures;
        if (!f || typeof f !== "object" || !("tengu_sequential_cloud" in f))
            return undefined;
        const v = f.tengu_sequential_cloud;
        const n = (x, lo, hi, d) => (typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi ? x : d);
        if (!v || typeof v !== "object" || Array.isArray(v))
            return { on: false, activityMinutes: 60, touchSeconds: 30 };
        return { on: v.enabled !== false, activityMinutes: n(v.activityWindowMinutes, 1, 1440, 60), touchSeconds: n(v.touchIntervalSeconds, 10, 120, 30) };
    }
    catch {
        return undefined;
    }
}
/** A path for messages: the home folder as `~`. */
export function tilde(p) {
    const h = homedir();
    return p.startsWith(h) ? "~" + p.slice(h.length) : p;
}
