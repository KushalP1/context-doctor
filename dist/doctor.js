/**
 * `context-doctor doctor` — self-check for a local installation.
 *
 * Verifies every integration point end to end and prints one ✓/✗/– line per
 * check, so "it doesn't work" becomes a single pasteable diagnosis. Exits 1
 * when any check fails (✗), so a script can tell; an app that is absent, or
 * that nothing was installed into, is a note (–), not a failure.
 */
import { autopilotPaths, DEFAULT_AUTOPILOT_PORT, health, installedVersion, portOccupant, proxyUrl, recentSurfaces } from "./autopilot.js";
import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ledgerPath, readLedger, statePath } from "./ledger.js";
import { costCheck } from "./modmeasure.js";
import { ago, isGlobalInstall, MOD_SINCE, modActivity, modReadiness, PLUGIN_KEY, pluginStage, pluginVersionDrift, readPluginMarker } from "./claudeplugin.js";
import { loadConfig } from "./config.js";
import { codexRouting } from "./codexroute.js";
import { CURSOR_HOOK_EVENTS } from "./install.js";
import { CACHE_TTL_SINCE, currentTtl, ttlUnsupported } from "./cachettl.js";
import { allowsComments, binOnPath, claudeCodeInstallsFromEnv, claudeInstalledCopies, codexMcpEntry, copilotPresent, geminiCliPresent, geminiSettingsPath, isEmptyStub, isOurPluginKey, launcherNamesMissingPackage, shippedSkillPath } from "./install.js";
import { parseSettingsText } from "./settingsedit.js";
import { antigravityMcpConfigPath, antigravityPresent, antigravitySkillDirs } from "./antigravity.js";
import { COPILOT_HOOK_EVENT, copilotHookFilePath, copilotLegacyConfigPath, copilotMcpConfigPath, copilotSettingsPath, isOurCopilotEntry, vsCodeUserDirs } from "./copilot.js";
import { describeDesktopUsage, desktopUsage } from "./desktopusage.js";
import { withInvocation } from "./invocation.js";
import { describeInstalls, modelSwitchReadiness, PRE_MODEL_SWITCH_SINCE } from "./modelswitch.js";
import { describeCosts, subagentCostsPath } from "./fanout.js";
import { claudeCodePresent, claudeDir, claudeJsonPath, readExtraUsage } from "./claudedir.js";
import { extraUsageText } from "./credits.js";
import { appAnswerText, readAppWindows } from "./appwindow.js";
import { claudeDefaultInputs, claudeDefaultText, compactWindowAuto, currentCompactWindow, detectClaudeDefault, windowsSeenIn } from "./compactwindow.js";
import { codexDir } from "./codexdir.js";
import { periodSpend, readBudget } from "./budget.js";
import { sessionPriceThresholds } from "./sessionprice.js";
import { claudeSpend, codexSpend } from "./spend.js";
import { claudeUsageFiles, readClaudeReadings } from "./limits.js";
import { IDLE_COMPACT_AT, IDLE_COMPACT_LIMIT_PCT, IDLE_COMPACT_UNDER_LIMIT_SINCE, idleCompactionSeen, idleCompactMinTokens, limitAt } from "./coldresume.js";
import { effectiveEnv, settingsSources } from "./effective.js";
import { compareSessions, comparisonCheck } from "./ccost.js";
import { hasKnownPrice, isUnbilledModel, priceChangedText } from "./pricing.js";
import { managedSourcesLine, orgRatesLine } from "./orgrates.js";
import { uncachedCheck } from "./cachemisses.js";
import { appConnectorNames, appToolsCheckText, recentToolLines, withTranscriptCounts } from "./apptools.js";
import { PROXY_VERSION } from "./proxy.js";
function claudeDesktopConfigPath() {
    switch (platform()) {
        case "darwin": return join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json");
        case "win32": return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
        default: return join(homedir(), ".config", "Claude", "claude_desktop_config.json");
    }
}
/**
 * The verdict on a pre-0.31.2 launcher, `npx -y context-doctor-mcp`. No npm
 * package has that name; npx only falls back to a command of that name on
 * PATH. With a global install that keeps it working (until that install
 * goes); without one npm answers 404 and the app shows no tools, no error.
 */
function missingPackageCheck(label) {
    return binOnPath("context-doctor-mcp")
        ? { label, status: "warn", detail: "MCP entry runs `npx context-doctor-mcp`, which starts only through your global install (no npm package has that name) — re-run: context-doctor install" }
        : { label, status: "fail", detail: "MCP entry runs `npx context-doctor-mcp`, a package that does not exist on npm, so the server never starts — re-run: context-doctor install" };
}
/**
 * Antigravity (app, IDE, CLI): the MCP server in its mcp_config.json, not
 * switched off there, and the skill. Its hooks are not installed: the
 * transcript they point at has no documented format (see antigravity.ts).
 */
function antigravityChecks() {
    if (!antigravityPresent())
        return [{ label: "Antigravity", status: "skip", detail: "not detected" }];
    const path = antigravityMcpConfigPath();
    const mcp = existsSync(path) ? checkMcpEntry("Antigravity MCP", path) : { label: "Antigravity MCP", status: "skip", detail: NOT_INSTALLED };
    let disabled = false;
    try {
        disabled = readConfig(path)?.mcpServers?.["context-doctor"]?.disabled === true;
    }
    catch {
        /* checkMcpEntry reported it */
    }
    const out = [disabled ? { label: "Antigravity MCP", status: "warn", detail: `"disabled": true for context-doctor in ${tilde(path)}: Antigravity does not start it` } : mcp];
    if (mcp.status === "ok") {
        const skills = antigravitySkillDirs().filter((d) => existsSync(join(d, "SKILL.md")));
        out.push(skills.length > 0
            ? skillCheck("Antigravity skill", skills.map((d) => join(d, "SKILL.md")), `in ${skills.map(tilde).join(", ")}; no hooks (Antigravity's transcript format is undocumented)`)
            : { label: "Antigravity skill", status: "warn", detail: "not installed — re-run: context-doctor install" });
    }
    return out;
}
/** The "not installed" note shared by every app whose config has nothing in it. */
const NOT_INSTALLED = "not installed (no config, or an empty one)";
/**
 * Read a JSON config for a check: undefined when it is absent or an empty
 * stub (`{}`, `{"mcpServers":{}}`, `{"hooks":{}}`), which configure nothing
 * and are what install leaves behind once our entries are removed. Both
 * mean "not installed" for every app alike. Throws on invalid JSON.
 */
function readConfig(path, extraKeys = []) {
    if (!existsSync(path))
        return undefined;
    const text = readFileSync(path, "utf8");
    if (text.trim() === "")
        return undefined; // Antigravity creates its MCP file empty
    const config = parseSettingsText(text, allowsComments(path));
    return isEmptyStub(config, extraKeys) ? undefined : config;
}
/**
 * Installed copies of the Agent Skill against the SKILL.md this version
 * ships. Install copies the file once and nothing updates it, so after an
 * upgrade the model kept reading the old instructions under a ✓. A copy
 * that differs is out of date or was edited by hand; either way install
 * replaces it with the current one. Line ends are not a difference.
 */
export function skillCheck(label, files, okDetail = files.map(tilde).join(", ")) {
    let shipped;
    try {
        shipped = readFileSync(shippedSkillPath(), "utf8").replace(/\r\n/g, "\n");
    }
    catch {
        /* no shipped copy to compare with (a bare build) */
    }
    const differs = files.filter((f) => {
        try {
            return shipped !== undefined && readFileSync(f, "utf8").replace(/\r\n/g, "\n") !== shipped;
        }
        catch {
            return false;
        }
    });
    if (differs.length > 0) {
        return { label, status: "warn", detail: `${differs.map(tilde).join(", ")} differs from the skill this version ships (out of date, or edited by hand) — re-run \`context-doctor install\` to replace it with the current one` };
    }
    return { label, status: "ok", detail: okDetail };
}
function checkMcpEntry(appName, configPath, plugin = false) {
    const viaPlugin = { label: appName, status: "ok", detail: "MCP server provided by the context-doctor plugin" };
    try {
        const config = readConfig(configPath);
        if (!config) {
            return plugin ? viaPlugin : { label: appName, status: "skip", detail: existsSync(configPath) ? NOT_INSTALLED : "app not detected (config file absent)" };
        }
        const entry = config.mcpServers?.["context-doctor"];
        if (!entry && plugin)
            return viaPlugin;
        if (!entry)
            return { label: appName, status: "fail", detail: `no context-doctor entry in ${configPath} — run: context-doctor install` };
        if (launcherNamesMissingPackage(entry))
            return missingPackageCheck(appName);
        // Absolute-path entries must point at a file that still exists. Launcher
        // forms (npx, and Windows' cmd /c npx) resolve at spawn time, not now.
        const launcher = entry.command === "npx" || entry.command === "cmd";
        const target = launcher ? null : entry.args?.[0];
        if (target && !existsSync(target)) {
            return { label: appName, status: "fail", detail: `MCP entry points at missing file ${target} — re-run: context-doctor install` };
        }
        // Configs written before 0.12 pinned the exact node binary, which a Node
        // upgrade removes; the app then silently loses the tools.
        const cmd = String(entry.command ?? "");
        if (cmd.includes("/") && !existsSync(cmd)) {
            return {
                label: appName,
                status: "fail",
                detail: `MCP command ${cmd} no longer exists (a Node upgrade moves version-pinned paths) — re-run: context-doctor install`,
            };
        }
        return { label: appName, status: "ok", detail: `MCP wired (${launcher ? "npx, tracks npm releases" : "local build"})` };
    }
    catch (e) {
        return { label: appName, status: "fail", detail: `${configPath} is not valid JSON (${e.message})` };
    }
}
/**
 * For a hook command, the path that must exist for it to run — or null when it
 * resolves through PATH (`node`, `npx`) and there is nothing to check here.
 *
 * Forms written by install: `node "<cli.js>" hook`, `"<binary>" hook`,
 * `npx -y context-doctor hook`.
 */
function hookBinaryMissing(command) {
    const quoted = [...command.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const first = command.trim().split(/\s+/)[0]?.replace(/^"|"$/g, "") ?? "";
    const candidates = quoted.length > 0 ? quoted : /[\\/]/.test(first) ? [first] : [];
    for (const path of candidates) {
        if (!existsSync(path))
            return path;
    }
    return null;
}
/**
 * Claude Code's settings files, lowest precedence first: user, project,
 * local. A later file's value for a key wins, as in Claude Code itself.
 */
/**
 * A hooks event's entries, whatever the file holds there. A config written
 * by hand can hold an object, a string or a null where a list belongs; the
 * app ignores it, and doctor must not stop at it (it printed "settings.json
 * unreadable (entries.map is not a function)").
 */
function hookEntries(v) {
    return Array.isArray(v) ? v.filter(isObject) : [];
}
/** The first command of a Claude Code-shaped hook entry ({ hooks: [{ command }] }), or "". */
function firstCommand(e) {
    const h = Array.isArray(e.hooks) ? e.hooks[0] : undefined;
    return isObject(h) && typeof h.command === "string" ? h.command : "";
}
function isObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}
function claudeSettingsLayers() {
    const paths = [
        join(claudeDir(), "settings.json"),
        join(process.cwd(), ".claude", "settings.json"),
        join(process.cwd(), ".claude", "settings.local.json"),
    ];
    return [...new Set(paths)].flatMap((p) => {
        try {
            const v = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined;
            // A file holding null, an array or a number is no settings at all (Claude Code ignores it).
            return isObject(v) ? [v] : [];
        }
        catch {
            return []; // an unreadable user settings.json is reported by the hook check
        }
    });
}
/**
 * Is the context-doctor plugin enabled? Plugins are switched on with
 * enabledPlugins: {"<plugin>@<marketplace>": true}; ours is named
 * context-doctor in whichever marketplace it came from. A plugin brings its
 * own MCP server and hooks, so neither ~/.claude.json nor settings.json's
 * hooks mention us, and those checks failed on a working plugin install.
 */
function pluginEnabled(layers) {
    const state = new Map();
    for (const s of layers) {
        for (const [key, on] of Object.entries(isObject(s.enabledPlugins) ? s.enabledPlugins : {})) {
            if (isOurPluginKey(key))
                state.set(key, on === true);
        }
    }
    return [...state.values()].some(Boolean);
}
/** A mod reading older than this is no longer "recording". */
const MOD_FRESH_MS = 24 * 3600_000;
/**
 * Which way Claude Code gets context-doctor (claudeplugin.ts): the plugin,
 * and how far Claude Code has got with it, or install's own wiring and why;
 * then whether the mod is recording, from when it last wrote its ledgers.
 */
function claudeRouteChecks(layers, plugin, now = Date.now()) {
    const readiness = modReadiness(claudeCodeInstallsFromEnv());
    const userOff = layers.some((s) => isObject(s.enabledPlugins) && s.enabledPlugins[PLUGIN_KEY] === false);
    if (!plugin) {
        const why = userOff
            ? "the context-doctor plugin is turned off in your settings"
            : readiness.ok
                ? `every Claude Code here runs mods (${describeInstalls(readiness.installs)}): run context-doctor install to move to the plugin and its mod`
                : readiness.old.length > 0
                    ? `${describeInstalls(readiness.old)} predates mods (${MOD_SINCE}), and every Claude Code here reads the same settings`
                    : `no Claude Code version found to check (the plugin's mod needs ${MOD_SINCE} or later)`;
        const mod = { label: "Mod", status: readiness.ok && !userOff ? "warn" : "skip", detail: `not running: ${why}` };
        // Nothing of ours in Claude Code at all is the hook check's failure, above.
        return claudeInstalledCopies().length > 0 ? [{ label: "Claude Code route", status: "ok", detail: "install's own MCP server, skill and hooks, not the plugin" }, mod] : [mod];
    }
    const by = readPluginMarker() ? "enabled by install" : "enabled in your settings";
    const st = pluginStage();
    const route = st.stage === "installed"
        ? { label: "Claude Code route", status: "ok", detail: `the context-doctor plugin (${by}), downloaded${st.version ? ` (${st.version})` : ""}: its MCP server, skills, hooks and mod` }
        : {
            label: "Claude Code route",
            status: "warn",
            detail: `the context-doctor plugin (${by}), ${st.stage === "registered" ? "its marketplace fetched but the plugin not downloaded yet" : "not fetched yet"}: Claude Code does that in the background at its next start and loads it from the session after (or at once: /reload-plugins)`,
        };
    // The plugin a release behind this CLI, or a global command behind the plugin (I4): from the files on disk, no network.
    const self = fileURLToPath(import.meta.url);
    const drift = st.stage === "installed" ? pluginVersionDrift(st.version, installedVersion(self) ?? PROXY_VERSION, isGlobalInstall(self)) : undefined;
    const version = drift ? [{ label: "Plugin version", status: "warn", detail: drift }] : [];
    let mod;
    const act = modActivity();
    const limits = act.limits ? `; limits ledger written ${ago(act.limits, now)}` : "; no limit reading yet (Claude Code hands them over on Pro, Max and Ultra plans)";
    if (process.env.CONTEXT_DOCTOR_NO_MOD === "1") {
        mod = { label: "Mod", status: "skip", detail: "off: CONTEXT_DOCTOR_NO_MOD=1" };
    }
    else if (act.cost && now - act.cost < MOD_FRESH_MS) {
        // Where the mod writes it (modmeasure.ts costLogPath): beside our state, ~/.claude only by default.
        mod = { label: "Mod", status: "ok", detail: `recording: last measured ${ago(act.cost, now)} (${tilde(join(dirname(statePath()), ".context-doctor-session-cost.jsonl"))})${limits}` };
    }
    else if (act.cost) {
        mod = { label: "Mod", status: "warn", detail: `last measured ${ago(act.cost, now)}: no session that loaded the plugin since, or the mod stopped${limits}` };
    }
    else {
        const old = readiness.old.length > 0 ? `; ${describeInstalls(readiness.old)} predates mods and never will` : "";
        mod = { label: "Mod", status: "warn", detail: `has not measured yet: it records after each turn of a session that loaded the plugin (Claude Code ${MOD_SINCE}+ in the Desktop app, 2.1.287+ in a terminal)${old}` };
    }
    return [route, ...version, mod];
}
/** "headroom (pid 4242)", or "another program". */
function occupantName(o) {
    return `${o.name ?? "another program"}${o.pid ? ` (pid ${o.pid})` : ""}`;
}
/**
 * The subagent price (PreToolUse on the Agent tool, fanout.ts): registered
 * with a matcher that names the tool by both its names, and what the medians
 * it quotes come from.
 */
function fanoutCheck(settings, plugin) {
    const label = "Subagent price";
    const ours = hookEntries(settings.hooks?.PreToolUse).find((e) => /context-doctor|cli\.js"?\s+hook/.test(firstCommand(e)));
    let costs;
    try {
        costs = JSON.parse(readFileSync(subagentCostsPath(), "utf8"));
    }
    catch { /* not measured yet */ }
    const basis = costs?.all ? `; quotes your medians (${describeCosts(costs)})` : "; quotes your medians once you have run a few subagents";
    if (ours && !/\bAgent\b/.test(ours.matcher ?? ""))
        return { label, status: "warn", detail: `PreToolUse entry without the Agent matcher (${JSON.stringify(ours.matcher ?? "")}): it runs before every tool; re-run context-doctor install` };
    if (ours)
        return { label, status: "ok", detail: `PreToolUse on the Agent tool: before a subagent starts, its price at your median and the Sonnet option; never blocks${basis}` };
    if (plugin)
        return { label, status: "ok", detail: `PreToolUse: provided by the context-doctor plugin${basis}` };
    return { label, status: "warn", detail: "not registered: subagents start with no price shown; run context-doctor install" };
}
/**
 * The model-switch warning (PreModelSwitch). Its entry in settings.json is a
 * failure next to a Claude Code older than the event: that version skips the
 * whole file, every other setting and hook with it.
 */
function modelSwitchCheck(settings, plugin) {
    const label = "Model-switch warning";
    const ours = hookEntries(settings.hooks?.PreModelSwitch).some((e) => /context-doctor|cli\.js"?\s+hook/.test(firstCommand(e)));
    const readiness = modelSwitchReadiness(claudeCodeInstallsFromEnv());
    if (Array.isArray(settings.hooks?.PreModelSwitch) && readiness.old.length > 0) {
        return {
            label,
            status: "fail",
            detail: `~/.claude/settings.json has a PreModelSwitch hook${ours ? "" : " (not ours)"}, and ${describeInstalls(readiness.old)} predates that event (${PRE_MODEL_SWITCH_SINCE}): it skips the whole file, every setting and hook in it. Update that Claude Code, or ${ours ? "run context-doctor install (it takes ours out)" : "remove the entry"}`,
        };
    }
    if (ours)
        return { label, status: "ok", detail: "PreModelSwitch: before a model switch, the price of re-writing the context into the new model's cache" };
    if (plugin) {
        return readiness.old.length > 0
            ? { label, status: "skip", detail: `the plugin carries it, but ${describeInstalls(readiness.old)} predates PreModelSwitch (${PRE_MODEL_SWITCH_SINCE}) and drops it` }
            : { label, status: "ok", detail: "PreModelSwitch: provided by the context-doctor plugin" };
    }
    if (readiness.old.length > 0)
        return { label, status: "skip", detail: `not installed: ${describeInstalls(readiness.old)} predates PreModelSwitch (${PRE_MODEL_SWITCH_SINCE}); update it, then run context-doctor install` };
    if (!readiness.ok)
        return { label, status: "skip", detail: `not installed: no Claude Code version found to check (needs ${PRE_MODEL_SWITCH_SINCE})` };
    return { label, status: "warn", detail: "not registered: model switches re-write the whole context into the new model's cache unannounced; run context-doctor install" };
}
/**
 * The prompt cache lifetime (`cache-ttl`), only when one is set: the value,
 * an environment variable that overrides it, and a Claude Code too old to
 * read it (it ignores the key; nothing else in the file is affected).
 */
export function cacheTtlCheck(home = homedir(), env = process.env) {
    const cur = currentTtl(home, env);
    if (!cur.main && !cur.subagents)
        return undefined;
    const label = "Prompt cache lifetime";
    const set = [cur.main && `main conversation ${cur.main}`, cur.subagents && `subagents ${cur.subagents}`].filter(Boolean).join(", ");
    if (cur.overrides.length)
        return { label, status: "warn", detail: `${set} in ~/.claude/settings.json, but ${cur.overrides.join(", ")} overrides it` };
    const old = ttlUnsupported(claudeCodeInstallsFromEnv());
    if (old.length)
        return { label, status: "warn", detail: `${set}; ${describeInstalls(old)} predates the setting (${CACHE_TTL_SINCE}) and ignores it` };
    return { label, status: "ok", detail: `${set} (context-doctor cache-ttl; off removes it)` };
}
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
export function claudeCodeCostCheck(days = 30, now = Date.now()) {
    const since = now - days * 86_400_000;
    const items = claudeSpend(since, now);
    const tops = [...new Set(claudeUsageFiles(since).filter((f) => !f.subagent).map((f) => f.top))];
    return comparisonCheck(compareSessions(tops, items, since, now), days);
}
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
export function idleCompactionCheck(days = 30, now = Date.now(), opts = {}) {
    const since = now - days * 86_400_000;
    const env = opts.env ?? process.env;
    const sources = settingsSources({ home: opts.home, cwd: opts.cwd, env });
    const min = effectiveEnv("CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS", sources, env);
    const minTokens = idleCompactMinTokens(min ? { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: min.value } : {});
    const paths = [...new Set(claudeUsageFiles(since).filter((f) => !f.subagent).map((f) => f.top))];
    let limit;
    try {
        limit = limitAt(readClaudeReadings(since - 8 * 86_400_000));
    }
    catch { /* no ledger: the limit condition is not applied */ }
    const seen = idleCompactionSeen(paths, since, limit, minTokens);
    if (seen.missed === 0 || seen.compacted > 0)
        return undefined;
    const off = sources.find((x) => x.settings.idleCompaction === false);
    const away = sources.find((x) => x.settings.precomputeCompactionEnabled === false);
    const why = off
        ? `"idleCompaction": false in ${tilde(off.path)} turns it off`
        : away
            ? `"precomputeCompactionEnabled": false in ${tilde(away.path)} turns off the Desktop app's and VS Code's kind`
            : "Claude Code turns it on account by account, and it looks off for yours (nothing on this machine turns it off)";
    const n = seen.missed;
    return {
        label: "Idle compaction",
        status: "warn",
        detail: `did not run: ${n} time${n === 1 ? "" : "s"} a session on Claude Code ${IDLE_COMPACT_UNDER_LIMIT_SINCE}+ sat idle over ${Math.round(IDLE_COMPACT_AT * 60)} minutes on a 1-hour cache with ${Math.round(minTokens / 1000)}k+ tokens and limits under ${IDLE_COMPACT_LIMIT_PCT}%, and none was compacted while idle in the last ${days} days. ${why}. Each such return writes the whole context again: context-doctor cache-misses prices them`,
    };
}
export function unpricedModelsCheck(days = 30, now = Date.now(), home = homedir()) {
    const label = "Model prices";
    const since = now - days * 86_400_000;
    const seen = new Map();
    // A price in the table that changed on a day before some requests (pricing.ts's end dates).
    const changed = new Map();
    const add = (items) => {
        for (const i of items)
            if (i.model) {
                seen.set(i.model, (seen.get(i.model) ?? 0) + 1);
                if (i.changedOn)
                    changed.set(i.model, [i.model, i.changedOn]);
            }
    };
    try {
        add(claudeSpend(since, now));
    }
    catch { /* unreadable: the rest still counts */ }
    try {
        add(codexSpend(since, now, home));
    }
    catch { /* unreadable: the rest still counts */ }
    if (seen.size === 0)
        return undefined;
    const unknown = [...seen].filter(([m]) => !hasKnownPrice(m) && !isUnbilledModel(m)).sort((a, b) => b[1] - a[1]);
    if (!unknown.length && changed.size)
        return { label, status: "warn", detail: `${priceChangedText([...changed.values()])}: those requests are estimated. npm install -g context-doctor@latest` };
    if (!unknown.length)
        return { label, status: "ok", detail: `every model used in the last ${days} days has a list price on file` };
    const named = unknown.slice(0, 5).map(([m, n]) => `${m} (${n.toLocaleString("en-US")} request${n === 1 ? "" : "s"})`).join(", ") + (unknown.length > 5 ? ` and ${unknown.length - 5} more` : "");
    return {
        label,
        status: "warn",
        detail: `no list price on file for ${named} in the last ${days} days: their dollars (spend, savings, fix, budget) are estimated from the model family or missing. A newer context-doctor may know them: npm install -g context-doctor@latest`,
    };
}
/**
 * Claude Code's own auto-compact window (ROADMAP K1): from 2.1.334 it
 * compacts near 400k on most 1M models by itself. Said once this machine
 * shows it (an auto compaction near 400k, not written ahead and not while
 * idle, with no window set), or when `autoCompactWindow` is "auto". A fact,
 * not a fault; undefined when a window is set or nothing shows it.
 */
export function autoCompactWindowCheck(days = 30, now = Date.now(), opts = {}) {
    const env = opts.env ?? process.env;
    const cwd = opts.cwd ?? process.cwd();
    if (currentCompactWindow(opts.home, env, cwd) !== undefined)
        return undefined;
    const auto = compactWindowAuto(opts.home, env, cwd);
    const since = now - days * 86_400_000;
    const paths = opts.paths ?? [...new Set(claudeUsageFiles(since).filter((f) => !f.subagent).map((f) => f.top))];
    const { seen, used } = windowsSeenIn(paths, since);
    const cd = detectClaudeDefault(seen, { ...claudeDefaultInputs({ home: opts.home, cwd, env }), used });
    if (cd)
        return { label: "Auto-compact window", status: "ok", detail: `${claudeDefaultText(cd, auto)}. Nothing to set` };
    return auto ? { label: "Auto-compact window", status: "ok", detail: `"auto" in ${auto}: Claude Code's own default` } : undefined;
}
/**
 * The Desktop app's answer to its own auto-compact offer (appwindow.ts),
 * only when one is on file: what it offered and what you chose. A fact, not
 * a fault.
 */
export function appWindowCheck(home) {
    let text;
    try {
        text = appAnswerText(readAppWindows({ home }));
    }
    catch {
        return undefined;
    }
    return text ? { label: "Desktop compact offer", status: "ok", detail: text } : undefined;
}
/**
 * Extra usage (usage credits past a plan's limit), as Claude Code cached it
 * in `~/.claude.json`: on or off, and when on but held back, why. A fact,
 * not a fault: "ok" either way. Undefined when the file says nothing.
 */
export function extraUsageCheck(home) {
    const t = extraUsageText(readExtraUsage(home));
    return t ? { label: "Extra usage", status: "ok", detail: t.text } : undefined;
}
/**
 * The MCP servers the newest Desktop session handed context-doctor's mod
 * (apptools.ts): counted, the ones sent whole named (a connector by the name
 * the person gave it), and what desktop-tools-defer would do with them. A
 * fact, not a fault: only when one is on file.
 */
export function appToolsCheck(path, now = Date.now(), home) {
    // A plugin up to 0.55.0 kept no per-tool counts: the newest session's own transcript gives them (L4).
    const lines = withTranscriptCounts(recentToolLines(30, now, path), join(claudeDir(home), "projects"));
    // The connectors' own names, read only when a server is named by a bare connector id.
    const ids = lines.some((l) => l.servers.some((s) => /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(s.server)));
    const text = appToolsCheckText(lines, ids ? appConnectorNames(home) : undefined);
    return text ? { label: "Desktop app tools", status: "ok", detail: text } : undefined;
}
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
export function devinCheck(home = homedir()) {
    const label = "Devin";
    const app = [join("/Applications", "Devin.app"), join(home, "Applications", "Devin.app"), join(home, "Library", "Application Support", "Devin"), join(home, ".devin")].find((p) => existsSync(p));
    const cliConfig = join(home, ".config", "devin", "config.json");
    const cli = binOnPath("devin") || existsSync(join(home, ".local", "bin", "devin")) || existsSync(cliConfig);
    if (!app && !cli)
        return { label, status: "skip", detail: "not detected (Devin CLI or Devin Desktop)" };
    const parts = [];
    if (cli) {
        let readsClaude = true;
        try {
            const config = JSON.parse(readFileSync(cliConfig, "utf8"));
            if (config?.read_config_from?.claude === false)
                readsClaude = false;
        }
        catch {
            /* no config: the default, which reads ~/.claude */
        }
        parts.push(readsClaude
            ? "Devin CLI runs the hooks in ~/.claude/settings.json (read_config_from.claude, on by default), so the every-prompt hook runs there too, but Devin gives hooks no transcript path, so it stays silent"
            : "Devin CLI found with read_config_from.claude off: it runs none of the hooks in ~/.claude/settings.json");
    }
    if (app)
        parts.push(`Devin Desktop found (${app.replace(home, "~")}): its Cascade hooks pass a transcript to one event only, after a response, too late to steer it`);
    return { label, status: "skip", detail: `${parts.join("; ")}. Not supported yet; the MCP tools work in any MCP client` };
}
/** "~/..." for a path under the home directory. */
function tilde(p) {
    const home = homedir();
    return p.startsWith(home) ? "~" + p.slice(home.length) : p;
}
/**
 * The Copilot session-start hook: registered, its command resolves, hooks
 * not switched off, and when it last ran (from the ledger, when there is one).
 * What it does not do is said too: no size checks, since Copilot passes a
 * transcript only to hooks that cannot add context.
 */
function copilotHookCheck(mcp, missingHook) {
    const label = "Copilot hook";
    const path = copilotHookFilePath();
    let config;
    try {
        config = readConfig(path, ["version"]);
    }
    catch (e) {
        return { label, status: "fail", detail: `${tilde(path)} is not valid JSON (${e.message}); Copilot skips it` };
    }
    if (config !== undefined && (typeof config !== "object" || Array.isArray(config)))
        return { label, status: "fail", detail: `${tilde(path)} is not a JSON object; Copilot skips it — delete it and re-run: context-doctor install` };
    const entry = (Array.isArray(config?.hooks?.[COPILOT_HOOK_EVENT]) ? config.hooks[COPILOT_HOOK_EVENT] : []).find(isOurCopilotEntry);
    if (!entry)
        return missingHook(label, mcp);
    // The runtime loads no hooks at all from a file whose version is not 1.
    if (config?.version !== 1)
        return { label, status: "fail", detail: `${tilde(path)} says "version": ${JSON.stringify(config?.version)}, and Copilot loads hooks only from version 1 files: set it to 1` };
    const missing = hookBinaryMissing(String(entry.command ?? ""));
    if (missing)
        return { label, status: "fail", detail: `registered, but ${missing} no longer exists — re-run: context-doctor install` };
    // disableAllHooks in the hook file, settings.json, or the older config.json.
    const off = [path, copilotSettingsPath(), copilotLegacyConfigPath()].find((p) => {
        if (p === path)
            return config?.disableAllHooks === true;
        try {
            return JSON.parse(readFileSync(p, "utf8"))?.disableAllHooks === true;
        }
        catch {
            return false; // absent or unreadable: hooks stay on
        }
    });
    if (off)
        return { label, status: "fail", detail: `registered, but disableAllHooks is true in ${tilde(off)}, so Copilot runs no hooks` };
    // The rules name the MCP tools: without the server they point at nothing.
    if (mcp.status !== "ok")
        return { label, status: "warn", detail: `sessionStart in ${tilde(path)} adds the standing rules, which name context-doctor's MCP tools, but the MCP server is not wired (above): re-run context-doctor install` };
    const last = readLedger().filter((e) => e.ev === "session_rules" && e.app === "copilot").pop();
    const ran = last ? ` Last ran ${new Date(last.ts).toISOString().slice(0, 16).replace("T", " ")}.` : "";
    return {
        label,
        status: "ok",
        detail: `sessionStart in ${tilde(path)}: each new or resumed Copilot session gets the standing context rules.${ran} No size checks there: Copilot gives a transcript only to hooks that cannot add context`,
    };
}
/**
 * VS Code forwards the servers in its own user mcp.json into Copilot
 * sessions, beside ~/.copilot/mcp-config.json. One that also starts
 * context-doctor, under any name, can load the tools twice. VS Code's file
 * may hold comments, so it is searched as text when it does not parse.
 */
function vsCodeDuplicateCheck() {
    for (const dir of vsCodeUserDirs()) {
        const path = join(dir, "mcp.json");
        let raw;
        try {
            raw = readFileSync(path, "utf8");
        }
        catch {
            continue;
        }
        if (!raw.includes("context-doctor"))
            continue;
        let names = [];
        try {
            const servers = JSON.parse(raw)?.servers ?? {};
            names = Object.entries(servers).filter(([, v]) => JSON.stringify(v).includes("context-doctor")).map(([k]) => k);
        }
        catch { /* JSONC: the text search above is the evidence */ }
        return {
            label: "Copilot MCP",
            status: "warn",
            detail: `VS Code's ${tilde(path)} also starts context-doctor${names.length ? ` (as ${names.map((n) => `"${n}"`).join(", ")})` : ""}; VS Code forwards it into Copilot sessions beside ${tilde(copilotMcpConfigPath())}, so the tools can load twice: remove one`,
        };
    }
    return undefined;
}
/** Claude Code's disableAllHooks: when true, no hook of anyone's runs. */
function hooksDisabled(layers) {
    return layers.reduce((off, s) => (typeof s.disableAllHooks === "boolean" ? s.disableAllHooks : off), false);
}
/**
 * How long the handshake may take: 15 s, or CONTEXT_DOCTOR_MCP_HANDSHAKE_MS.
 * 5 s failed on a loaded machine (Node starting the server is most of it); a
 * server that crashes is reported as soon as it exits, so only one that
 * hangs alive waits this long.
 */
export function handshakeTimeoutMs(env = process.env) {
    const v = Number(env.CONTEXT_DOCTOR_MCP_HANDSHAKE_MS);
    return Number.isFinite(v) && v > 0 ? v : 15_000;
}
/** Spawn our own MCP server and run the initialize handshake over stdio. */
export function checkMcpHandshake(mcpPath = join(dirname(fileURLToPath(import.meta.url)), "mcp.js"), timeoutMs = handshakeTimeoutMs()) {
    const label = "MCP server handshake";
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [mcpPath], { stdio: ["pipe", "pipe", "ignore"] });
        const timer = setTimeout(() => {
            child.kill();
            resolve({ label, status: "fail", detail: `no initialize response within ${Math.round(timeoutMs / 100) / 10}s` });
        }, timeoutMs);
        // A server that dies before answering is a failure now, not after the timeout (after its output, so a last reply still counts).
        child.on("close", (code, signal) => {
            clearTimeout(timer);
            resolve({ label, status: "fail", detail: `the server exited (${signal ?? `code ${code}`}) before answering initialize` });
        });
        let out = "";
        child.stdout.on("data", (d) => {
            out += d.toString();
            if (out.includes("\n")) {
                clearTimeout(timer);
                child.kill();
                try {
                    const reply = JSON.parse(out.split("\n")[0]);
                    const version = reply.result?.serverInfo?.version;
                    const hasInstructions = typeof reply.result?.instructions === "string" && reply.result.instructions.length > 0;
                    resolve(version && hasInstructions
                        ? { label, status: "ok", detail: `v${version} responds; standing instructions present` }
                        : { label, status: "fail", detail: "handshake reply missing serverInfo/instructions" });
                }
                catch {
                    resolve({ label, status: "fail", detail: "unparseable handshake reply" });
                }
            }
        });
        child.on("error", (e) => {
            clearTimeout(timer);
            resolve({ label, status: "fail", detail: e.message });
        });
        child.stdin.on("error", () => { });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "doctor", version: "1" } } }) + "\n");
    });
}
export async function runDoctor() {
    const checks = [];
    checks.push(checkMcpEntry("Claude Desktop", claudeDesktopConfigPath()));
    // Desktop chat has no hook or transcript; its own logs are the only evidence the tools are used.
    const desktop = desktopUsage();
    if (desktop)
        checks.push({ label: "Desktop chat tool use", status: "ok", detail: describeDesktopUsage(desktop, recentSurfaces(7).get("claude-desktop") ?? 0) });
    const layers = claudeSettingsLayers();
    const plugin = pluginEnabled(layers);
    const claudeMcp = checkMcpEntry("Claude Code", claudeJsonPath(), plugin);
    const cursorMcp = checkMcpEntry("Cursor", join(homedir(), ".cursor", "mcp.json"));
    checks.push(claudeMcp, cursorMcp);
    // A missing hook is an issue only for an app that is there to hook: when
    // the app's own MCP check says it is absent or holds nothing of ours, the
    // hook is "not installed" too, not a failure.
    const missingHook = (label, app) => app.status === "skip"
        ? { label, status: "skip", detail: "not installed (nor is the MCP server, above)" }
        : { label, status: "fail", detail: "not registered — run: context-doctor install" };
    // Hook registration. ~/.claude without a settings.json is Claude Code with
    // no hook registered, not Claude Code absent.
    const settingsPath = join(claudeDir(), "settings.json");
    if (existsSync(settingsPath) || claudeCodePresent()) {
        try {
            const settings = readConfig(settingsPath) ?? {};
            const ours = hookEntries(settings.hooks?.UserPromptSubmit).map(firstCommand).find((c) => /context-doctor|cli\.js"?\s+hook/.test(c));
            if (hooksDisabled(layers)) {
                // Registered or not, nothing runs: say that first, it is the fix.
                checks.push({
                    label: "Every-prompt hook",
                    status: "fail",
                    detail: `${ours || plugin ? "registered" : "not registered"}, and disableAllHooks is true in Claude Code's settings, so Claude Code runs no hooks at all; remove that setting${ours || plugin ? "" : ", then run: context-doctor install"}`,
                });
            }
            else if (!ours && plugin) {
                checks.push({ label: "Every-prompt hook", status: "ok", detail: "provided by the context-doctor plugin" });
                checks.push({ label: "Compaction hook", status: "ok", detail: "PreCompact: provided by the context-doctor plugin" });
                checks.push(fanoutCheck(settings, plugin));
            }
            else if (!ours) {
                checks.push(missingHook("Every-prompt hook", claudeMcp));
            }
            else {
                // "Registered" is not "working": a hook whose binary has been deleted
                // (an npx cache sweep, a Node upgrade) fails silently on every prompt,
                // and this check used to report it as fine.
                const missing = hookBinaryMissing(ours);
                checks.push(missing
                    ? { label: "Every-prompt hook", status: "fail", detail: `registered, but ${missing} no longer exists — re-run: context-doctor install` }
                    : { label: "Every-prompt hook", status: "ok", detail: "registered in ~/.claude/settings.json; command resolves" });
                const preOurs = plugin || hookEntries(settings.hooks?.PreCompact).some((e) => /context-doctor|cli\.js"?\s+hook/.test(firstCommand(e)));
                checks.push(preOurs
                    ? { label: "Compaction hook", status: "ok", detail: "PreCompact: each compaction's summary keeps the session's files, open tasks, your instructions and failing commands" }
                    : { label: "Compaction hook", status: "warn", detail: "not registered: compactions use generic instructions; run context-doctor install" });
                checks.push(fanoutCheck(settings, plugin));
            }
            checks.push(modelSwitchCheck(settings, plugin));
            const ttl = cacheTtlCheck();
            if (ttl)
                checks.push(ttl);
        }
        catch (e) {
            checks.push({ label: "Every-prompt hook", status: "fail", detail: `settings.json unreadable (${e.message})` });
        }
    }
    else {
        checks.push({ label: "Every-prompt hook", status: "skip", detail: "Claude Code not detected" });
    }
    // Plugin AND install: Claude Code then starts our MCP server twice (its
    // instructions and tools load twice) and runs the hook twice.
    const copies = plugin ? claudeInstalledCopies() : [];
    if (copies.length > 0) {
        checks.push({
            label: "Plugin + install",
            status: "warn",
            detail: `the context-doctor plugin is enabled and \`install\` also wired Claude Code (${copies.join(", ")}), so its instructions and tools load twice. ` +
                "Run `context-doctor install`: it takes its own copies out while the plugin is on. Or disable the plugin",
        });
    }
    if (claudeCodePresent())
        checks.push(...claudeRouteChecks(layers, plugin));
    // Whether past a plan limit Claude Code keeps going on usage credits (real money): said, never judged.
    const xu = extraUsageCheck();
    if (xu)
        checks.push(xu);
    // What the Desktop app offered for auto-compact and what you answered, only when an answer is on file.
    const aw = appWindowCheck();
    if (aw)
        checks.push(aw);
    // Claude Code's own auto-compact window (2.1.334+ lowers it near 400k), once this machine shows it (K1).
    try {
        const cw = autoCompactWindowCheck();
        if (cw)
            checks.push(cw);
    }
    catch {
        /* an unreadable transcript is no finding */
    }
    // Which servers the Desktop app hands context-doctor's mod, and whether desktop-tools-defer reaches them.
    const at = appToolsCheck();
    if (at)
        checks.push(at);
    // Codex (OpenAI): MCP table in config.toml, hook in hooks.json, skill.
    const codexHome = codexDir();
    if (existsSync(codexHome)) {
        const toml = existsSync(join(codexHome, "config.toml")) ? readFileSync(join(codexHome, "config.toml"), "utf8") : "";
        // Parsed rather than searched for one exact header: a quoted key or a
        // trailing comment is the same table to Codex.
        const codexEntry = codexMcpEntry(toml);
        // An absent or empty config.toml is "not installed", as for every other app.
        const codexMcp = !codexEntry
            ? toml.trim() === ""
                ? { label: "Codex MCP", status: "skip", detail: NOT_INSTALLED }
                : { label: "Codex MCP", status: "fail", detail: "Codex detected but not wired — run: context-doctor install" }
            : launcherNamesMissingPackage(codexEntry)
                ? missingPackageCheck("Codex MCP")
                : { label: "Codex MCP", status: "ok", detail: `wired in ${tilde(join(codexHome, "config.toml"))}` };
        checks.push(codexMcp);
        const codexSkill = join(codexHome, "skills", "context-doctor", "SKILL.md");
        if (existsSync(codexSkill))
            checks.push(skillCheck("Codex skill", [codexSkill]));
        try {
            const hooksPath = join(codexHome, "hooks.json");
            const hooks = readConfig(hooksPath) ?? {};
            const ours = hookEntries(hooks.hooks?.UserPromptSubmit).map(firstCommand).find((c) => /context-doctor|cli\.js"?\s+hook/.test(c));
            if (!ours) {
                checks.push(missingHook("Codex hook", codexMcp));
            }
            else {
                const missing = hookBinaryMissing(ours);
                checks.push(missing
                    ? { label: "Codex hook", status: "fail", detail: `registered, but ${missing} no longer exists — re-run: context-doctor install` }
                    : { label: "Codex hook", status: "ok", detail: `registered in ${tilde(join(codexHome, "hooks.json"))} (Codex must trust it once: /hooks)` });
            }
        }
        catch (e) {
            checks.push({ label: "Codex hook", status: "fail", detail: `${tilde(join(codexHome, "hooks.json"))} unreadable (${e.message})` });
        }
        // Autopilot reaches Codex through openai_base_url (OPENAI_BASE_URL no
        // longer routes it), and only on an API key.
        const route = codexRouting(homedir());
        const local = route.baseUrl && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/v1\/?$/.test(route.baseUrl);
        if (local && route.auth !== "apikey") {
            checks.push({ label: "Codex autopilot", status: "warn", detail: `openai_base_url points at ${route.baseUrl} while Codex signs in ${route.auth === "chatgpt" ? "with ChatGPT" : "without an API key"}: autopilot routes Codex only on an API key (the proxy relays ChatGPT traffic unedited meanwhile); remove the line from ${tilde(join(codexHome, "config.toml"))}` });
        }
        else if (local) {
            checks.push({ label: "Codex autopilot", status: "ok", detail: `Codex (API key) sends its requests through ${route.baseUrl}` });
        }
        else if (process.env.OPENAI_BASE_URL && route.auth === "apikey") {
            checks.push({ label: "Codex autopilot", status: "warn", detail: `OPENAI_BASE_URL is set, but Codex no longer reads it: \`context-doctor autopilot on\` sets openai_base_url in ${tilde(join(codexHome, "config.toml"))}` });
        }
    }
    else {
        checks.push({ label: "Codex", status: "skip", detail: "not detected (ChatGPT's Codex agent, IDE extension or CLI)" });
    }
    // Gemini CLI: MCP server and the BeforeAgent hook, both in ~/.gemini/settings.json.
    if (geminiCliPresent()) {
        try {
            const path = geminiSettingsPath();
            const read = readConfig(path);
            const settings = read ?? {};
            const geminiEntry = settings.mcpServers?.["context-doctor"];
            const geminiMcp = !geminiEntry
                ? read === undefined
                    ? { label: "Gemini CLI MCP", status: "skip", detail: NOT_INSTALLED }
                    : { label: "Gemini CLI MCP", status: "fail", detail: "Gemini CLI detected but not wired — run: context-doctor install" }
                : launcherNamesMissingPackage(geminiEntry)
                    ? missingPackageCheck("Gemini CLI MCP")
                    : { label: "Gemini CLI MCP", status: "ok", detail: "wired in ~/.gemini/settings.json" };
            checks.push(geminiMcp);
            const ours = hookEntries(settings.hooks?.BeforeAgent).map(firstCommand).find((c) => /context-doctor|cli\.js"?\s+hook/.test(c));
            const missing = ours ? hookBinaryMissing(ours) : undefined;
            checks.push(!ours
                ? missingHook("Gemini CLI hook", geminiMcp)
                : missing
                    ? { label: "Gemini CLI hook", status: "fail", detail: `registered, but ${missing} no longer exists — re-run: context-doctor install` }
                    : settings.hooksConfig?.enabled === false
                        ? { label: "Gemini CLI hook", status: "fail", detail: "registered, but hooksConfig.enabled is false in ~/.gemini/settings.json" }
                        : { label: "Gemini CLI hook", status: "ok", detail: "BeforeAgent hook in ~/.gemini/settings.json" });
        }
        catch (e) {
            checks.push({ label: "Gemini CLI", status: "fail", detail: `~/.gemini/settings.json unreadable (${e.message})` });
        }
    }
    else {
        checks.push({ label: "Gemini CLI", status: "skip", detail: "not detected" });
    }
    checks.push(...antigravityChecks());
    checks.push(devinCheck());
    // GitHub Copilot (CLI, app, VS Code): MCP in ~/.copilot/mcp-config.json,
    // the sessionStart hook in a hook file of our own.
    if (copilotPresent()) {
        const mcpPath = copilotMcpConfigPath();
        let copilotMcp;
        try {
            copilotMcp = readConfig(mcpPath) === undefined
                ? { label: "Copilot MCP", status: "skip", detail: NOT_INSTALLED }
                : checkMcpEntry("Copilot MCP", mcpPath);
        }
        catch (e) {
            copilotMcp = { label: "Copilot MCP", status: "fail", detail: `${tilde(mcpPath)} is not valid JSON (${e.message})` };
        }
        if (copilotMcp.status === "ok")
            copilotMcp.detail += ` in ${tilde(mcpPath)} (Copilot CLI, the Copilot app and VS Code's Copilot sessions)`;
        checks.push(copilotMcp);
        const duplicate = copilotMcp.status === "ok" ? vsCodeDuplicateCheck() : undefined;
        if (duplicate)
            checks.push(duplicate);
        checks.push(copilotHookCheck(copilotMcp, missingHook));
    }
    else {
        checks.push({ label: "GitHub Copilot", status: "skip", detail: "not detected (Copilot CLI, the GitHub Copilot app, or VS Code)" });
    }
    // Cursor: its agent gets the guidance through native hooks (the Claude
    // Code hook it also runs cannot add context there). Whether the text then
    // reaches the model depends on the Cursor version, and Cursor logs only
    // that the hook ran, so this says what is known rather than "✓".
    if (existsSync(join(homedir(), ".cursor"))) {
        const hooksPath = join(homedir(), ".cursor", "hooks.json");
        try {
            const hooks = readConfig(hooksPath, ["version"]) ?? {};
            const oursIn = (event) => hookEntries(hooks.hooks?.[event]).map((e) => (typeof e.command === "string" ? e.command : "")).find((c) => /(cli\.js|context-doctor(\.cmd|\.exe|\.bat)?)"?\s+hook\s*$/.test(c));
            const ours = oursIn("postToolUse");
            const missing = ours ? hookBinaryMissing(ours) : undefined;
            const fallbacks = CURSOR_HOOK_EVENTS.filter((e) => !oursIn(e));
            if (!ours)
                checks.push(missingHook("Cursor hook", cursorMcp));
            else if (missing)
                checks.push({ label: "Cursor hook", status: "fail", detail: `registered, but ${missing} no longer exists — re-run: context-doctor install` });
            else {
                const v = cursorVersion();
                const delivered = v ? versionAtLeast(v, 3, 17) : undefined;
                const where = `registered in ~/.cursor/hooks.json for ${CURSOR_HOOK_EVENTS.filter((e) => oursIn(e)).join(", ")}`;
                checks.push(delivered === false
                    ? { label: "Cursor hook", status: "warn", detail: `${where}, but Cursor ${v} drops hook additional_context before the model (confirmed by Cursor staff, March 2026; reported through 3.10): update Cursor to 3.17 or later; until then the MCP tools are the way in` }
                    : fallbacks.length
                        ? { label: "Cursor hook", status: "warn", detail: `${where}; re-run context-doctor install to add ${fallbacks.join(" and ")} (the fallbacks Cursor 3.17+ delivers)` }
                        : { label: "Cursor hook", status: "ok", detail: `${where}. ${v ? `Cursor ${v}` : "Cursor 3.17 and later"} attaches their additional_context to the tool result; Cursor does not log what the model saw: in a long chat, ask its agent what context-doctor said` });
            }
        }
        catch (e) {
            checks.push({ label: "Cursor hook", status: "fail", detail: `~/.cursor/hooks.json unreadable (${e.message})` });
        }
    }
    // Status line (opt-in, so absence is a note, not a failure)
    if (existsSync(settingsPath)) {
        try {
            const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
            const cmd = settings.statusLine?.command;
            if (cmd && /context-doctor|cli\.js"?\s+statusline/.test(cmd)) {
                const missing = hookBinaryMissing(cmd);
                checks.push(missing
                    ? { label: "Status line", status: "fail", detail: `configured, but ${missing} no longer exists — re-run: context-doctor install --statusline` }
                    : hooksDisabled(layers)
                        ? { label: "Status line", status: "fail", detail: "configured, but disableAllHooks also turns off custom status lines" }
                        : { label: "Status line", status: "ok", detail: "live context in Claude Code's status bar" });
            }
            else {
                checks.push({ label: "Status line", status: "skip", detail: cmd ? "you have your own statusLine (left alone)" : "not enabled (optional: context-doctor install --statusline)" });
            }
        }
        catch {
            /* settings.json unreadable is already reported by the hook check */
        }
    }
    // Our price against Claude Code's own cost: its cost-state records in the transcripts, else what the plugin's mod measured.
    try {
        const c = claudeCodeCostCheck() ?? costCheck();
        if (c)
            checks.push(c);
    }
    catch {
        /* an unreadable transcript or ledger is no finding */
    }
    // Skill
    const skillPath = join(claudeDir(), "skills", "context-doctor", "SKILL.md");
    checks.push(existsSync(skillPath)
        ? skillCheck("Agent Skill", [skillPath])
        : plugin
            // The plugin carries the skill, and install skips it while the plugin is on: "run install" sent people round in a circle.
            ? { label: "Agent Skill", status: "ok", detail: "provided by the context-doctor plugin" }
            : { label: "Agent Skill", status: "skip", detail: "not installed (run context-doctor install on a Claude Code machine)" });
    // Ledger writable. Tested without writing an entry: recordLedger swallows
    // errors (so this could never fail), and the entry it wrote counted as a
    // hook check in every report.
    // Nor by creating its directory: doctor making ~/.claude on a machine
    // without Claude Code made the next install and doctor see Claude Code.
    try {
        const lp = ledgerPath();
        let dir = dirname(lp);
        while (!existsSync(dir) && dirname(dir) !== dir)
            dir = dirname(dir);
        accessSync(existsSync(lp) ? lp : dir, fsConstants.W_OK);
        checks.push({ label: "Ledger", status: "ok", detail: `writable at ${lp}` });
    }
    catch {
        checks.push({ label: "Ledger", status: "fail", detail: `cannot write ${ledgerPath()}` });
    }
    // Project config: a setting that is silently ignored looks exactly like the
    // feature being broken, so name it here rather than leaving it to be guessed.
    const loaded = loadConfig(process.cwd());
    if (loaded.path && loaded.error) {
        // A file with a typo used to read as "no .contextdoctorrc": the budget the
        // user wrote is silently not in force, which is the case worth naming.
        checks.push({ label: "Project config", status: "fail", detail: `${loaded.path} cannot be read (${loaded.error}): every setting in it is ignored until it parses as a JSON object` });
    }
    else if (loaded.path) {
        const warnings = loaded.warnings ?? [];
        checks.push(warnings.length === 0
            ? { label: "Project config", status: "ok", detail: `${loaded.path} — all settings understood` }
            : { label: "Project config", status: "fail", detail: `${warnings.length} setting(s) will be ignored:\n` + warnings.map((w) => `    ${w}`).join("\n") });
    }
    else {
        checks.push({ label: "Project config", status: "skip", detail: "no .contextdoctorrc (optional; create one with: context-doctor init <preset>)" });
    }
    // The spend budget: set or not, where the period stands, and whether a hook is there to apply it.
    {
        const b = readBudget();
        if (!b)
            checks.push({ label: "Spend budget", status: "skip", detail: "none set (optional: context-doctor budget 50/day)" });
        else {
            let spent = "";
            try {
                const s = periodSpend(b.period);
                spent = `; ${b.period === "day" ? "today" : "this week"} $${s.usd.toFixed(2)} (${Math.round((s.usd / b.usd) * 100)}%)`;
            }
            catch { /* the ledger could not be read: the budget alone */ }
            const hooked = checks.some((c) => ["Every-prompt hook", "Codex hook", "Gemini CLI hook"].includes(c.label) && c.status === "ok");
            // As `budget` writes it: $50, $1,000, $12.50 (it printed $12.5 and $1000).
            const usd = Number.isInteger(b.usd) ? `$${b.usd.toLocaleString("en-US")}` : `$${b.usd.toFixed(2)}`;
            checks.push(hooked
                ? { label: "Spend budget", status: "ok", detail: `${usd} a ${b.period}${b.block ? ", prompts over it held" : ", warns at 50/80/100%"}${spent}` }
                : { label: "Spend budget", status: "warn", detail: `${usd} a ${b.period}${spent}, but no every-prompt hook is registered to apply it: run context-doctor install` });
        }
    }
    // The session price: where the every-prompt hook speaks, and how to change or stop it.
    {
        const at = sessionPriceThresholds();
        const hooked = checks.some((c) => ["Every-prompt hook", "Codex hook", "Gemini CLI hook"].includes(c.label) && c.status === "ok");
        if (!at.length)
            checks.push({ label: "Session price", status: "skip", detail: "off (CONTEXT_DOCTOR_NO_SESSION_PRICE=1)" });
        else if (hooked)
            checks.push({ label: "Session price", status: "ok", detail: `said once when a session passes ${at.map((t) => `$${t.toLocaleString("en-US")}`).join(", ").replace(/, ([^,]+)$/, " and $1")} (CONTEXT_DOCTOR_SESSION_PRICE to change; CONTEXT_DOCTOR_NO_SESSION_PRICE=1 for off)` });
    }
    // Claude Code's own idle compaction, where 2.1.332+ should have compacted and did not (J4).
    try {
        const c = idleCompactionCheck();
        if (c)
            checks.push(c);
    }
    catch {
        /* an unreadable transcript or ledger is no finding */
    }
    // Requests the prompt cache never saw (anthropics/claude-code#111948), named by Claude Code version.
    try {
        const c = uncachedCheck();
        if (c)
            checks.push(c);
    }
    catch {
        /* an unreadable transcript is no finding */
    }
    // Models in the last 30 days with no list price of their own: their dollars everywhere are a guess or missing.
    {
        const c = unpricedModelsCheck();
        if (c)
            checks.push(c);
    }
    // Contracted rates in managed settings: every report prices Claude at them, as Claude Code does.
    {
        const org = orgRatesLine();
        if (org)
            checks.push({ label: "Prices", status: "ok", detail: org });
        // Server-managed settings or an MDM profile come before the files in Claude Code, and alone: rates context-doctor cannot see.
        const ahead = managedSourcesLine();
        if (ahead)
            checks.push({ label: "Prices", status: "warn", detail: ahead });
    }
    checks.push(await checkMcpHandshake());
    // Autopilot: optional, so "off" is a skip, not a failure. When it is on, a
    // dead proxy or a settings file pointing elsewhere is a real problem.
    {
        const paths = autopilotPaths();
        // A truncated file used to throw at JSON.parse here, before a single line
        // of the report was printed: one damaged file hid every other check.
        let cfg;
        let damage = "";
        if (existsSync(paths.config)) {
            try {
                const parsed = JSON.parse(readFileSync(paths.config, "utf8"));
                if (typeof parsed?.port === "number")
                    cfg = parsed;
                else
                    damage = "no port in it";
            }
            catch (e) {
                damage = e.message;
            }
        }
        if (!existsSync(paths.config)) {
            checks.push({ label: "Autopilot", status: "skip", detail: "off (context-doctor autopilot on: clears stale tool output in every new Claude Code session)" });
            // Another local proxy on autopilot's port: `autopilot on` would not start there.
            const other = await portOccupant(DEFAULT_AUTOPILOT_PORT);
            if (other.listening && !other.ours) {
                checks.push({
                    label: "Autopilot port",
                    status: "warn",
                    detail: other.bindable
                        ? `${occupantName(other)} listens on port ${DEFAULT_AUTOPILOT_PORT} on another address: \`autopilot on\` would start beside it on 127.0.0.1 and take the traffic sent to 127.0.0.1 (Claude Code's), while apps that use localhost:${DEFAULT_AUTOPILOT_PORT} may reach ${occupantName(other)}; to keep them apart: context-doctor autopilot on --port 8788`
                        : `${occupantName(other)} already listens on ${proxyUrl(DEFAULT_AUTOPILOT_PORT)}: \`autopilot on\` could not start there; use another port (context-doctor autopilot on --port 8788)`,
                });
            }
            else if (other.onIpv6Loopback) {
                checks.push({ label: "Autopilot port", status: "warn", detail: `${other.onIpv6Loopback} listens on [::1]:${DEFAULT_AUTOPILOT_PORT}: apps that use localhost:${DEFAULT_AUTOPILOT_PORT} may reach it instead of autopilot, which uses 127.0.0.1` });
            }
        }
        else if (!cfg) {
            let routedTo;
            try {
                routedTo = JSON.parse(readFileSync(paths.settings, "utf8"))?.env?.ANTHROPIC_BASE_URL;
            }
            catch { /* reported by the hook check */ }
            checks.push({
                label: "Autopilot",
                status: "fail",
                detail: `${paths.config} is damaged (${damage}). Run: context-doctor autopilot off` +
                    (routedTo ? `, then remove env.ANTHROPIC_BASE_URL (${routedTo}) from ~/.claude/settings.json if it is the proxy` : "") +
                    "; autopilot on starts it again cleanly",
            });
        }
        else {
            const installed = typeof cfg.cli === "string" ? installedVersion(cfg.cli) : undefined;
            const h = await health(cfg.port);
            let routed = false;
            try {
                routed = JSON.parse(readFileSync(paths.settings, "utf8"))?.env?.ANTHROPIC_BASE_URL === proxyUrl(cfg.port);
            }
            catch { /* reported below */ }
            const paused = existsSync(paths.pauseFile);
            // Routed in settings is not the same as reached: the desktop app ignores it.
            let seen = -1;
            try {
                const st = (await fetch(`${proxyUrl(cfg.port)}/stats`, { signal: AbortSignal.timeout(800) }).then((r) => r.json()));
                seen = st.autopilot?.requests ?? -1;
            }
            catch { /* stats are best effort */ }
            const surfaces = recentSurfaces(7);
            const known = [...surfaces.keys()].filter((ep) => ep !== "unknown");
            const desktopOnly = known.length > 0 && known.every((ep) => ep.startsWith("claude-desktop"));
            checks.push(h.ok && h.autopilot && routed && seen === 0 && desktopOnly
                ? { label: "Autopilot", status: "warn", detail: "running, but it has seen 0 requests: your recent Claude Code sessions all ran in the desktop app, which ignores settings.json's API address. Autopilot only reaches terminal and IDE sessions; for desktop ones, see `context-doctor compact-window`" }
                : h.ok && h.autopilot && routed && h.version && installed && h.version !== installed
                    ? { label: "Autopilot", status: "warn", detail: `proxy is running v${h.version} but v${installed} is installed; the next Claude Code prompt restarts it, or run: context-doctor autopilot on` }
                    : h.ok && h.autopilot && routed
                        ? { label: "Autopilot", status: "ok", detail: `proxy up on ${proxyUrl(cfg.port)}, Claude Code routed through it${seen >= 0 ? ` (${seen} requests since start)` : ""}${paused ? " (PAUSED: passthrough)" : ""}` }
                        : { label: "Autopilot", status: "fail", detail: !h.ok ? `proxy not answering on ${proxyUrl(cfg.port)}: the next Claude Code prompt restarts it; or run: context-doctor autopilot on` : "settings.json no longer routes Claude Code to the proxy: run context-doctor autopilot on" });
            // Not ours, yet listening on our port: with Claude Code routed there,
            // its requests go through that program, and the proxy cannot restart.
            const other = await portOccupant(cfg.port);
            if (!h.ok && other.listening && !other.ours) {
                checks.push({
                    label: "Autopilot port",
                    status: "fail",
                    detail: `${occupantName(other)} answers on ${proxyUrl(cfg.port)} instead of the proxy${routed ? ", and Claude Code's requests go to it" : ""}${other.bindable ? " (the proxy can start beside it on 127.0.0.1: the next Claude Code prompt restarts it)" : ""}: stop it, or move autopilot (context-doctor autopilot off, then autopilot on --port 8788)`,
                });
            }
            else if (other.onIpv6Loopback) {
                checks.push({ label: "Autopilot port", status: "warn", detail: `${other.onIpv6Loopback} listens on [::1]:${cfg.port}: Claude Code reaches autopilot at 127.0.0.1, but apps that use localhost:${cfg.port} may reach ${other.onIpv6Loopback} instead` });
            }
        }
    }
    const mark = { ok: "✓", warn: "!", fail: "✗", skip: "–" };
    console.log("CONTEXT DOCTOR — self-check");
    console.log("═".repeat(56));
    // Fix hints name `context-doctor <command>`; after an npx run, `npx context-doctor <command>`.
    for (const c of checks) {
        console.log(withInvocation(`${mark[c.status]} ${c.label.padEnd(22)} ${c.detail}`));
    }
    const fails = checks.filter((c) => c.status === "fail");
    const warns = checks.filter((c) => c.status === "warn");
    if (fails.length > 0)
        process.exitCode = 1;
    // "All good" must mean something is actually protected. A clean bill on an
    // empty machine is not that: say what is missing instead of reassuring.
    // Presence is what each section above already decides: the app's config or
    // home folder, its binary. (The app rows cannot be re-read for this — the
    // Claude Code row watches ~/.claude.json while the app lives in ~/.claude.)
    const home = homedir();
    const appsDetected = existsSync(claudeDesktopConfigPath()) ||
        claudeCodePresent() ||
        existsSync(join(claudeDir(), "settings.json")) ||
        existsSync(join(home, ".cursor")) ||
        existsSync(codexDir()) ||
        geminiCliPresent() ||
        antigravityPresent() ||
        copilotPresent() ||
        devinCheck(home).status !== "skip";
    // An ok that means a workflow is protected, not internal plumbing (the
    // ledger, the MCP handshake with itself, optional config files existing).
    const INTERNAL_OK = new Set(["Ledger", "MCP server handshake", "Project config", "Spend budget", "Desktop chat tool use", "Extra usage", "Desktop app tools", "Desktop compact offer", "Auto-compact window", "Autopilot port"]);
    const protecting = checks.filter((c) => c.status === "ok" && !INTERNAL_OK.has(c.label));
    console.log("");
    console.log(fails.length > 0
        ? `${fails.length} issue(s) found — fixes suggested above.`
        : protecting.length === 0
            ? !appsDetected
                ? withInvocation("Installed and healthy, but no supported AI app was found on this machine: nothing is being measured or protected yet. On a machine with Claude Code, Cursor, Codex or Gemini CLI, `context-doctor install` wires it (`context-doctor uninstall` removes it).")
                : withInvocation("Installed and healthy, but nothing is wired up yet: context-doctor is not actively protecting any workflow. `context-doctor install` wires the apps on this machine (`context-doctor uninstall` removes it).")
            : warns.length > 0
                ? `No problems; ${warns.length} note(s) marked ! above.`
                : "All good.");
}
/** "3.18.25" >= major.minor. */
function versionAtLeast(v, major, minor) {
    const m = /^(\d+)\.(\d+)/.exec(v);
    if (!m)
        return true;
    return Number(m[1]) > major || (Number(m[1]) === major && Number(m[2]) >= minor);
}
/**
 * The Cursor version here: the newest one that ran the hook (its input
 * carries cursor_version, on every platform), else the macOS app bundle.
 */
export function cursorVersion() {
    const fromLedger = readLedger().reverse().find((e) => typeof e.cv === "string")?.cv;
    if (fromLedger)
        return fromLedger;
    for (const plist of ["/Applications/Cursor.app/Contents/Info.plist", join(homedir(), "Applications", "Cursor.app", "Contents", "Info.plist")]) {
        try {
            const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(readFileSync(plist, "utf8"));
            if (m)
                return m[1];
        }
        catch { /* not there */ }
    }
    return undefined;
}
