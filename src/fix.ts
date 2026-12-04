/**
 * `context-doctor fix`: the findings as one plan, applied with consent,
 * undone in one step, and re-measured afterwards.
 *
 * Every lever below already existed as its own command, and on the author's
 * own machine none of the big ones was applied (the compact window unset,
 * $1,423 a month of input it would have saved; the cold-resume offer
 * followed 1 time in 33): a user had to read several reports and type the
 * right command for each. `fix` measures them all on the user's history,
 * ranks them by dollars, says what each changes and what it costs in
 * quality, and applies a fix only on a yes (or an explicit `--apply`).
 *
 * Every fix is one setting Claude Code (or autopilot) reads, written with a
 * backup and recorded in ~/.claude/.context-doctor-fixes.json with its
 * previous value; `fix undo` puts back exactly that. Later runs say what each
 * applied fix saved since, measured on the sessions after it:
 *  - the cache lifetime: the requests since, priced as billed against the
 *    lifetime they had before (the 1-hour share measured when it was set);
 *    the same content either way, so the replay is exact up to prices;
 *  - the compact window: each compaction since that came before the old
 *    window, priced as the context it removed from every later request until
 *    the session would have reached the old window, less the compaction's
 *    own request and summary (an estimate: what the summary dropped is not
 *    priced);
 *  - autopilot: what the proxy recorded saving since (its own ledger);
 *  - the subagents' model: the requests it moved, priced at the model they
 *    ran on before against as billed (the same token counts: an estimate);
 *  - long Bash output: the results moved to a file that the cap before left
 *    inline, priced at the requests that re-read them no more (an estimate:
 *    a file the model opens again is not counted);
 *  - subagent progress summaries: the summaries Claude Code would have
 *    written for the background subagents since (2.1.318+, which read the
 *    variable), estimated as `spend` estimates them (progresssummaries.ts);
 *  - prompt suggestions: the turn ends since that one could have followed,
 *    priced as each would have cost (sidecost.ts), at the share of turn ends
 *    that sent one in the period before (an estimate).
 *
 * The subagents' model is the one lever with a quality cost `fix` cannot
 * measure from history: its quality line quotes the newest `ab --via
 * claude-code` comparison when there is one (abstore.ts), and says so when
 * there is none. It is applied only when named (never by `--apply all`),
 * and never over a value the user set.
 */

import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { forEachLine, listSessions, isClaudeSession } from "./session.js";
import { rateCard, ratesAt } from "./pricing.js";
import { priceBasis } from "./orgrates.js";
import { contextWindowFor, realModel } from "./tokens.js";
import { adviseTtl, CACHE_TTL_SINCE, creditsTtlSaving, estimateCacheTtl, subagentTranscripts, type CacheTtlReport, type CurrentTtl, type TtlKind } from "./cachettl.js";
import { compareVersions, describeInstalls, type ClaudeCodeInstall } from "./modelswitch.js";
import type { SessionHost } from "./starts.js";
import { ABSENT, getPath, parseSettingsText, readSettings, removeFile, sameJson, setJsonPath, SettingsError, settingsLockPath, withLock, withSettingsLock, writeAtomic } from "./settingsedit.js";
import { compactWindowOverrides, effectiveEnv, processEnvWhere, settingsSources, shellSet, ttlOverrides, underClaudeCode } from "./effective.js";
import { claudeJsonPath, tilde } from "./claudedir.js";
import { applyPrune, undoPrune, type ProjectPlan } from "./prune.js";
import { applyMcpDefer, MCP_DEFER_SINCE, undoMcpDefer, type DeferEntry } from "./mcpdefer.js";
import { DEFER_APP_TOOLS_ENV, deferredServers, KEEP_APP_SERVERS } from "./mod/logic.js";
import { appToolsVerdict, movedSessions, TOOLS_LEDGER_SINCE, verdictLines, wholeTools, type ToolsLine } from "./apptools.js";
import { pluginPredates } from "./claudeplugin.js";
import { fallbackStateDir, readLedger } from "./ledger.js";
import { claudeDir } from "./claudedir.js";
import { comparisonLine, type AbStoredResult } from "./abstore.js";
import { movedFromNames, renderSubagentTypes, subagentModelSavedSince, SUBAGENT_CANDIDATE, SUBAGENT_CANDIDATE_NAME, SUBAGENT_MODEL_ENV, type SubagentModelReplay } from "./subagentmodel.js";
import { BASH_OUTPUT_DEFAULT, BASH_OUTPUT_KEY, BASH_OUTPUT_SINCE, breakEven, renderToolOutputCaps, toolOutputSavedSince, type ToolOutputReplay } from "./tooloutput.js";
import { disablesSummaries, estimateProgressSummaries, formWords, hostName, PROGRESS_SUMMARIES_ENV, PROGRESS_SUMMARIES_OFF, PROGRESS_SUMMARIES_SINCE, SMALL_FAST_MODEL_NAME, SMALL_NOTES_SINCE, summaryRoute, type ProgressSummaryEstimate, type SummaryRoute } from "./progresssummaries.js";
import { claudeSpend } from "./spend.js";
import { claudeUsageFiles, USAGE_ROWS } from "./limits.js";
import { compareSessions, suggestionsInGap, turnEnds } from "./ccost.js";
import { SUGGESTION_PROMPT_TOKENS } from "./sidecost.js";
import { rowsOf } from "./scan.js";
import { idleSplitText, type IdleSplit } from "./coldresume.js";
import { CODEX_COMPACT_KEY, CODEX_COMPACT_LIMIT, codexCompactOverrides, codexCompactSavedSince, codexConfigPath, renderCodexLimits, setTopLevelInt, topLevelValue, type CodexCompactReport } from "./codexcompact.js";

export type FixId = "compact-window" | "cache-ttl" | "cache-ttl-subagents" | "autopilot" | "tool-search" | "prune" | "subagent-model" | "tool-output" | "codex-compact" | "progress-summaries" | "mcp-defer" | "desktop-tools-defer" | "prompt-suggestions";

export interface Fix {
  id: FixId;
  title: string;
  /** Saved over the measured period, when it can be priced. */
  savedUsd?: number;
  savedShare?: number;
  /** What the share is of, when it is not the input the plan's first line names ("of subagents"). */
  shareOf?: string;
  /** How the figure was measured. */
  basis: string;
  /** What it costs in quality, plainly. */
  quality: string;
  /**
   * The quality line is "none": the model sees the same content, or the same
   * content moved where it can still open it, and runs on the same model. A
   * bare `context-doctor` offers these together under one question (firstfix.ts).
   */
  qualityFree?: boolean;
  /** What it writes, where. */
  change: string;
  state: "available" | "applied" | "not-here";
  /** Why not here, or what is already applied. */
  note?: string;
  /** The value it writes. */
  value?: number | string | boolean;
  /** What would keep it from taking effect (environment, project or managed settings, per-model values). */
  overriddenBy?: string[];
  /** Installed Claude Code versions older than the setting: they ignore it (named, not blocked). */
  tooOld?: string;
  /** More lines under it in the plan (the subagents' model: per agent type). */
  detail?: string[];
  /**
   * desktop-tools-defer: the tool loads compactions would have cost with the
   * servers behind tool search (#111915: loaded tools are deferred again after
   * a compaction). `reloads` counts each server once per compaction, over
   * `compactions` of the period's `ofCompactions`; `usd` is already taken off
   * `savedUsd`.
   */
  reloadsAfterCompaction?: { reloads: number; compactions: number; ofCompactions: number; usd: number; unpriced?: number };
  /**
   * cache-ttl: the part of `savedUsd` from the hours on usage credits (L1),
   * where Claude Code writes a 5-minute cache unless the setting says
   * otherwise; net of the 1-hour write premium.
   */
  creditHours?: { savedUsd: number; requests: number; keptWarm: number; when: string };
}

/** The measurements a plan is made from (so the plan itself is testable without a machine's history). */
export interface FixInputs {
  days: number;
  /** Input billed over the period, the sessions `savings` counts. */
  billedUsd: number;
  compactWindow?: {
    window: number; savedUsd: number; savedShare: number; compactionsPerWeek: number; nowPerWeek: number; current?: number;
    /**
     * The Desktop app's own window offer and the server's windows (appwindow.ts), when any is on file:
     * what to say under the lever, the models answered (by name), and the sessions on them left as they ran.
     */
    app?: { lines: string[]; answered: string[]; leftSessions: number };
    /**
     * Claude Code's own lower window, seen on this machine with no window set
     * (compactwindow.ts `claudeDefault`): `text` says so in one sentence,
     * `savedUsd` is what it would have saved over the period (Claude Code's
     * saving, never counted as a lever). `savedUsd` above is then only the
     * sessions on other models, measured against the window in effect.
     */
    claudeDefault?: { window: number; text: string; savedUsd: number };
  };
  ttl?: CacheTtlReport;
  currentTtl?: CurrentTtl;
  /** The hours on usage credits in the period (credits.ts creditHours), and the window used up now with extra usage on, if one is (onCreditsNow). */
  creditHours?: { when: string; hours: number; now?: "seven_day" | "five_hour" };
  autopilot?: { on: boolean; reachableUsd: number; reachableShare: number; unreachableSessions: number; sessions: number };
  /** ENABLE_TOOL_SEARCH in Claude Code's settings env, when it switches tool search off. */
  toolSearchOff?: string;
  /** MCP servers configured for Claude Code (user and this project), for the tool-search fix. */
  mcpServers?: number;
  /** This folder's project, when `overhead prune` finds unused servers or skills in it. */
  prune?: ProjectPlan;
  /** Per fix, what would keep the value fix writes from taking effect. */
  overrides?: Partial<Record<FixId, string[]>>;
  /** The record of applied fixes could not be read. */
  recordProblem?: string;
  /** Every subagent request replayed at Sonnet 5.5 (subagentmodel.ts). */
  subagentModel?: SubagentModelReplay;
  /** The newest kept `ab --via claude-code` comparison of the candidate with another model (abstore.ts): the subagent-model line quotes it. */
  abComparison?: AbStoredResult;
  /** CLAUDE_CODE_SUBAGENT_MODEL as the user set it (their settings.json env, or the environment fix runs in): never overwritten. */
  subagentModelSet?: { value: string; where: string };
  /**
   * The /compact offer at cold returns: advice, not a setting; `hooked` when the every-prompt hook (or the plugin) is there to make it.
   * `idle`: the returns Claude Code's own idle compaction would have taken (coldresume.ts), said apart so they are not counted twice.
   */
  coldResume?: { netUsd: number; returns: number; hooked: boolean; idle?: IdleSplit };
  /** Keeping the cache warm while away, at the cap that nets most on this history (coldreturns.ts): a per-session command of the plugin's mod, not a setting. */
  keepWarm?: { hours: number; netUsd: number; pingUsd: number; keptWarm: number; returns: number };
  /** Every Bash and MCP result replayed at lower caps (tooloutput.ts). */
  toolOutput?: ToolOutputReplay;
  /** bashOutputMaxChars in the user's settings.json, or BASH_MAX_OUTPUT_LENGTH as the user set it (the setting would replace it): never overwritten. */
  toolOutputSet?: { name: string; value: string | number; where: string };
  /** Codex's rollouts replayed at earlier auto-compact limits (codexcompact.ts). */
  codexCompact?: CodexCompactReport;
  /** The Claude Code installs found here (CLI and desktop app), to name the ones a setting is too new for. */
  claudeCodeInstalls?: ClaudeCodeInstall[];
  /**
   * The entrypoints and versions the period's sessions ran on (starts.ts
   * sessionHosts): an install too old for a setting that ran none of them is
   * still named, with "no session ran there".
   */
  sessionHosts?: SessionHost[];
  /** model_auto_compact_token_limit at the top of the user's config.toml, as written: never overwritten. */
  codexCompactSet?: { raw: string; where: string };
  /** The subagents' progress summaries Claude Code wrote, estimated (progresssummaries.ts). */
  progressSummaries?: ProgressSummaryEstimate;
  /** CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES where it is set (progressSummariesState): never overwritten. */
  progressSummariesSet?: { value: string; where: string };
  /**
   * MCP servers in the user's own config whose tool definitions went whole
   * into session and subagent starts (starts.ts), each with its share of what
   * re-reading them cost over the period.
   */
  mcpDefer?: { servers: Array<{ name: string; scope: string; tokens: number; usd: number }>; days: number };
  /**
   * The Desktop app's own MCP servers whose tools went whole into starts
   * (starts.ts deferrableApp): per server, its starts, the ones whose session
   * or subagent called it, its share of the starts' cost as `overhead` lists
   * it, the part from starts that never called it, and (counted the same way)
   * the part from starts that did.
   */
  desktopTools?: {
    servers: Array<{ name: string; tools: number; tokens: number; starts: number; calledStarts: number; usd: number; unusedUsd: number; calledUsd?: number }>;
    days: number;
    /** The period's compactions and, per compaction, each server called after it with what loading it again would cost (starts.ts; #111915). */
    compactions?: { total: number; after: Array<Array<{ server: string; usd: number; unpriced?: true }>> };
  };
  /** CONTEXT_DOCTOR_DEFER_MCP where the user (or fix) set it: applied, never overwritten. */
  desktopToolsSet?: { value: string; where: string };
  /**
   * The MCP servers context-doctor's mod saw Claude Code hand over, one line
   * per session (apptools.ts): whether the lever reaches the app's servers
   * here, and after applying, the sessions it moved them in.
   */
  appToolsSeen?: ToolsLine[];
  /**
   * The context-doctor plugin Claude Code downloaded (installed_plugins.json),
   * when it is enabled: a lever waiting on a ledger that plugin is too old to
   * write says so, not "run fix again after one" (I4).
   */
  pluginVersion?: string;
  /** Claude Code's prompt suggestions over the period, counted from its cost-state (measurePromptSuggestions). */
  promptSuggestions?: PromptSuggestionEstimate;
  /** promptSuggestionEnabled in the user's settings.json, or CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION off (promptSuggestionsState): never overwritten. */
  promptSuggestionsSet?: { value: string; where: string; off: boolean };
}

/**
 * Prompt suggestions: after a main-thread turn ends, Claude Code asks the
 * session's model for the grey "what you might type next" line, a request
 * that re-reads the whole conversation from the cache (sidecost.ts). No
 * transcript row records one; Claude Code's own cost record (`cost-state`)
 * counts each, so the count is what its input beyond ours has room for, at
 * ~506 input tokens apiece (ccost.ts suggestionsInGap): an estimate, and only
 * on sessions that wrote such a record.
 *
 * Read from the 2.1.332 binary (the same in 2.1.311 and 2.1.331, the oldest
 * and newest others here): `promptSuggestionEnabled: false` in settings.json
 * turns them off ("When false, prompt suggestions are disabled. When absent
 * or true, prompt suggestions are enabled"; /config's "Prompt suggestions"
 * row writes the same key), in a terminal and in the Desktop app and SDK
 * hosts alike. CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, read as true or false,
 * wins over the setting either way. The changelog has the /config toggle from
 * 2.0.71 and names the settings key from 2.1.325; when the key itself came is
 * not said, so no version is named as too old for it.
 */
export interface PromptSuggestionEstimate {
  /** Suggestions counted, and their price. */
  n: number;
  usd: number;
  /** Turn ends one could have followed, in the sessions compared. */
  turnEnds: number;
  /** Sessions that sent any, and sessions with a cost record compared. */
  sessions: number;
  compared: number;
}

export const PROMPT_SUGGESTION_KEY = "promptSuggestionEnabled";
export const PROMPT_SUGGESTION_ENV = "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION";

/** An environment value as Claude Code's tri-state parse reads it: on, off, or neither. */
function triBool(v: unknown): boolean | undefined {
  const t = String(v ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(t)) return true;
  if (["0", "false", "no", "off"].includes(t)) return false;
  return undefined;
}

/** Prompt suggestions over the last `days`, from Claude Code's cost-state against our price of the same sessions (as `doctor` compares them). */
export function measurePromptSuggestions(days: number, now = Date.now()): PromptSuggestionEstimate {
  const since = now - days * 86_400_000;
  const items = claudeSpend(since, now);
  const tops = [...new Set(claudeUsageFiles(since).filter((f) => !f.subagent).map((f) => f.top))];
  const sessions = compareSessions(tops, items, since, now);
  const g = suggestionsInGap(sessions);
  return { n: g.n, usd: g.usd, turnEnds: g.turnEnds, sessions: g.sessions, compared: sessions.length };
}

/**
 * Whether prompt suggestions are already settled by someone: the variable
 * read as false anywhere Claude Code reads it (off: applied), or the setting
 * in the user's settings.json (false: applied; true: theirs, left alone). A
 * project's or managed value, or the variable read as true, is an override
 * (fixOverrides), not the user's choice here.
 */
export function promptSuggestionsState(deps: { home?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {}): { set?: { value: string; where: string; off: boolean } } {
  const env = deps.env ?? process.env;
  const sources = settingsSources({ home: deps.home, cwd: deps.cwd, env });
  const ev = effectiveEnv(PROMPT_SUGGESTION_ENV, sources, env);
  if (ev && triBool(ev.value) === false) return { set: { value: ev.value, where: ev.where, off: true } };
  const user = sources.find((s) => s.name === "user");
  const v = user?.settings?.[PROMPT_SUGGESTION_KEY];
  if (v !== undefined && v !== null) return { set: { value: JSON.stringify(v), where: `${PROMPT_SUGGESTION_KEY} ${JSON.stringify(v)} in ${tilde(user!.path)}`, off: v === false } };
  return {};
}

/** Turn ends since `at` in the main transcripts (`paths`, else those written since), priced as a suggestion after each, at `share` of them (the share that sent one before). */
export function promptSuggestionsSavedSince(at: number, share: number, paths?: string[]): { turnEnds: number; usd: number } {
  const targets = paths ?? listSessions(10_000).filter((s) => isClaudeSession(s) && s.modifiedAt.getTime() >= at).map((s) => s.path);
  let n = 0, usd = 0;
  for (const p of targets) {
    try {
      const e = turnEnds(rowsOf(p, USAGE_ROWS), at, Infinity);
      n += e.n; usd += e.usd;
    } catch { /* unreadable */ }
  }
  return { turnEnds: n, usd: usd * share };
}

/**
 * desktop-tools-defer before the mod has recorded a Desktop session: why,
 * and what to do. A plugin older than the tools ledger never records one,
 * so waiting for a session would not help: the reason is the plugin's
 * version.
 */
function notYetConfirmed(pluginVersion: string | undefined): string {
  const why = pluginPredates(pluginVersion, TOOLS_LEDGER_SINCE);
  return why
    ? `Not yet confirmed on this machine: ${why}; then run fix again after a new Desktop session.`
    : `Not yet confirmed on this machine: context-doctor's mod notes which servers the Desktop app hands it after the first reply of a new Desktop session (Claude Code ${DESKTOP_TOOLS_DEFER_SINCE}+, with the plugin); run fix again after one.`;
}

/** The Claude Code version whose `tool.describe` names a tool's MCP server and lets a mod answer `isDeferred`. */
export const DESKTOP_TOOLS_DEFER_SINCE = "2.1.326";

/**
 * The Claude Code version that first reads each setting a fix writes, from
 * its changelog (2.1.243 added promptCacheTtl and subagentPromptCacheTtl,
 * 2.1.261 bashOutputMaxChars). CLAUDE_CODE_SUBAGENT_MODEL and
 * ENABLE_TOOL_SEARCH are read by 2.1.62 already (the oldest binary checked;
 * the subagent variable ahead of agent definitions there). autoCompactWindow
 * is not in 2.1.62 and the changelog does not say when it came: not named.
 */
const SINCE: Partial<Record<FixId, string>> = { "mcp-defer": MCP_DEFER_SINCE, "desktop-tools-defer": DESKTOP_TOOLS_DEFER_SINCE, "cache-ttl": CACHE_TTL_SINCE, "cache-ttl-subagents": CACHE_TTL_SINCE, "tool-output": BASH_OUTPUT_SINCE, "progress-summaries": PROGRESS_SUMMARIES_SINCE };

/** Levers that act only in the Desktop app: an old CLI elsewhere on the machine never reads them. */
const DESKTOP_ONLY = new Set<FixId>(["desktop-tools-defer"]);

/**
 * Whether any of the period's sessions could have run on this install: the
 * app's own when a Desktop session ran; a CLI's when a session outside the
 * app ran its version or an older one (the same binary before an update).
 * Unknown (no sessions recorded) counts as ran.
 */
function ranThere(c: ClaudeCodeInstall, hosts: SessionHost[] | undefined): boolean {
  if (!hosts?.length) return true;
  if (c.source === "desktop app") return hosts.some((h) => h.entrypoint === "claude-desktop");
  return hosts.some((h) => h.entrypoint !== "claude-desktop" && (h.version === undefined || compareVersions(h.version, c.version) <= 0));
}

/**
 * "Claude Code 2.1.311 (…) predates this setting …: update it for it to take
 * effect there", and, for an install none of the period's sessions ran on,
 * that none did. Kept rather than dropped: the setting sits in the
 * settings.json every Claude Code here reads, so a session started there
 * tomorrow would still ignore it; it just did not cost the figure above.
 */
function tooOldLine(old: ClaudeCodeInstall[], since: string, hosts: SessionHost[] | undefined, days: number): string {
  const one = (n: number, a: string, b: string) => (n === 1 ? a : b);
  const ran = old.filter((c) => ranThere(c, hosts));
  const idle = old.filter((c) => !ranThere(c, hosts));
  const none = `no session ran there in the last ${days} days`;
  if (!ran.length) return `${describeInstalls(idle)} ${one(idle.length, "predates", "predate")} this setting (Claude Code ${since}+) and ${one(idle.length, "ignores", "ignore")} it, but ${none}: update ${one(idle.length, "it", "them")} before you use ${one(idle.length, "it", "them")} again`;
  const line = `${describeInstalls(ran)} ${one(ran.length, "predates", "predate")} this setting (Claude Code ${since}+) and ${one(ran.length, "ignores", "ignore")} it: update ${one(ran.length, "it", "them")} for it to take effect there`;
  return idle.length ? `${line}; ${describeInstalls(idle)} ${one(idle.length, "is", "are")} older too, but ${none}` : line;
}

/** Below this a priced fix is not worth a setting. */
const MIN_USD = 1;

/**
 * Under the cache-ttl lever (L1): its part from the hours on usage credits,
 * and, when a limit is used up now with extra usage on, what that means
 * until the reset. Read from the 2.1.334 binary: the setting comes before
 * the usage-credits rule, so "1h" holds on credits too.
 */
function creditDetail(c: NonNullable<Fix["creditHours"]>, now?: "seven_day" | "five_hour"): string[] {
  const out = [`${money(c.savedUsd)} of it in the hours on usage credits (${c.when}, ${c.requests.toLocaleString("en-US")} requests), net of the 1-hour write premium${c.keptWarm ? `: ${c.keptWarm} return${c.keptWarm === 1 ? "" : "s"} kept warm` : ""}. On credits Claude Code writes a 5-minute cache unless this setting says otherwise.`];
  if (now) out.push(`You are on usage credits now (your ${now === "seven_day" ? "weekly" : "5-hour"} limit is used up): until it resets, each pause over 5 minutes writes the whole context again unless this is set.`);
  return out;
}

export const money = (n: number): string => (n >= 100 ? `$${Math.round(n).toLocaleString("en-US")}` : `$${n.toFixed(2)}`);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const k = (n: number) => `${Math.round(n / 1000)}k`;
/** " (48%)", or " (37% of subagents)" for a share of something else. */
export const share = (f: Fix) => (f.savedShare !== undefined ? ` (${pct(f.savedShare)}${f.shareOf ? ` ${f.shareOf}` : ""})` : "");

export function planFixes(i: FixInputs): Fix[] {
  const fixes: Fix[] = [];
  const where = tilde(join(claudeDir(), "settings.json"));
  const cw = i.compactWindow;
  if (cw) {
    const applied = cw.current !== undefined;
    // Claude Code compacts near 400k by itself now (2.1.334+, ROADMAP K1): its saving, said as already applied, never ranked.
    const cd = applied ? undefined : cw.claudeDefault;
    const byClaude = cd ? `${cd.text}. On your last ${i.days} days that is about ${money(cd.savedUsd)}: Claude Code's saving, not context-doctor's, so not counted here` : undefined;
    if (cd && cw.savedUsd < MIN_USD) {
      fixes.push({
        id: "compact-window",
        title: `Compact earlier: auto-compact window ${k(cd.window)}`,
        basis: "Claude Code's own default",
        quality: "each compaction replaces the history with a summary (the compaction hook tells it what to keep)",
        change: "",
        state: "applied",
        note: byClaude,
      });
    } else if (applied || cw.savedUsd >= MIN_USD) {
      fixes.push({
        id: "compact-window",
        title: `Compact earlier: auto-compact window ${k(applied ? cw.current! : cw.window)}`,
        savedUsd: applied ? undefined : cw.savedUsd,
        savedShare: applied ? undefined : cw.savedShare,
        basis: `your sessions replayed request by request at a ${k(cw.window)} window: ${cw.compactionsPerWeek.toFixed(1)} compactions a week instead of ${cw.nowPerWeek.toFixed(1)}`,
        quality: "each compaction replaces the history with a summary (the compaction hook tells it what to keep): detail for money",
        change: `${where}: autoCompactWindow = ${cw.window}`,
        state: applied ? "applied" : "available",
        note: applied ? `autoCompactWindow is ${cw.current}` : undefined,
        value: cw.window,
        ...(cw.app && !applied ? { detail: [...cw.app.lines, ...(cw.app.answered.length ? [`Applying writes one window for every model; whether it or the app's choice wins for ${cw.app.answered.join(", ")} is not recorded here.`] : [])] } : {}),
      });
      // The rest of the sessions, on models Claude Code does not lower yet: its own part said beside it.
      if (byClaude) { const f = fixes[fixes.length - 1]; f.detail = [...(f.detail ?? []), `${byClaude}. The figure above is only the sessions on other models.`]; }
    } else if (cw.app && cw.app.leftSessions > 0) {
      // Under a dollar once the sessions on the app's answered models are left alone: say why, offer nothing.
      fixes.push({ id: "compact-window", title: "Compact earlier", basis: "", quality: "", change: "", state: "not-here", note: `you answered the Desktop app's own window offer for ${cw.app.answered.join(", ")}, so ${cw.app.leftSessions === 1 ? "its session is" : `its ${cw.app.leftSessions} sessions are`} left alone; the rest would save under $1` });
    }
  }
  for (const kind of ["main", "subagents"] as const) {
    const r = i.ttl?.[kind];
    if (!r) continue;
    const set = i.currentTtl?.[kind];
    const a = adviseTtl(r);
    const id: FixId = kind === "main" ? "cache-ttl" : "cache-ttl-subagents";
    const key = kind === "main" ? "promptCacheTtl" : "subagentPromptCacheTtl";
    const who = kind === "main" ? "main conversation" : "subagents";
    if (a && a.ttl !== set) {
      // The hours on usage credits, said apart (L1): there Claude Code writes 5 minutes unless this setting says otherwise.
      const ch = kind === "main" && a.ttl === "1h" ? creditsTtlSaving(r) : undefined;
      const credit = ch && i.creditHours && ch.usd >= MIN_USD ? { savedUsd: Math.min(ch.usd, a.savedUsd), requests: ch.requests, keptWarm: ch.keptWarm, when: i.creditHours.when } : undefined;
      fixes.push({
        id,
        title: `Cache lifetime, ${who}: ${a.ttl === "1h" ? "1 hour" : "5 minutes"}`,
        savedUsd: a.savedUsd,
        savedShare: a.savedShare,
        basis: `the same ${r.requests.toLocaleString("en-US")} requests priced at each lifetime (${pct(r.oneHourShare)} of writes at 1 hour as billed${a.ttl === "1h" && r.keptWarmAt1h ? `; ${r.keptWarmAt1h} cold re-writes kept warm` : ""})`,
        quality: "none: the same content is sent; only the price of keeping it cached changes",
        qualityFree: true,
        change: `${where}: ${key} = "${a.ttl}" (Claude Code 2.1.243+)`,
        state: "available",
        value: a.ttl,
        ...(credit ? { creditHours: credit, detail: creditDetail(credit, i.creditHours?.now) } : {}),
      });
    } else if (set) {
      fixes.push({ id, title: `Cache lifetime, ${who}: ${set}`, basis: "set", quality: "none", change: `${key} = "${set}"`, state: "applied", note: `${key} is "${set}"`, value: set });
    }
  }
  const ap = i.autopilot;
  if (ap) {
    if (ap.on) {
      const nowhere = ap.sessions > 0 && ap.unreachableSessions === ap.sessions;
      fixes.push({ id: "autopilot", title: "Autopilot: clear stale tool output when the cache is cold", basis: "on", quality: "none measured: it clears only output the model has read, only when the cache is cold", change: "autopilot on", state: "applied", note: nowhere ? "on, but all your sessions ran in the desktop app, which it cannot reach" : "autopilot is on" });
    } else if (ap.reachableUsd >= MIN_USD) {
      fixes.push({
        id: "autopilot",
        title: "Autopilot: clear stale tool output when the cache is cold",
        savedUsd: ap.reachableUsd,
        savedShare: ap.reachableShare,
        basis: `your terminal and IDE sessions replayed through the shipped autopilot code${ap.unreachableSessions ? ` (${ap.unreachableSessions} desktop-app sessions it cannot reach left out)` : ""}`,
        quality: "clears only tool output the model has already read, only when the cache is cold, so a request never costs more; recall finds anything cleared",
        change: `a local proxy service on 127.0.0.1:8787; ${where} env.ANTHROPIC_BASE_URL`,
        state: "available",
      });
    } else if (ap.unreachableSessions > 0 && ap.unreachableSessions === ap.sessions) {
      fixes.push({ id: "autopilot", title: "Autopilot", basis: "", quality: "", change: "", state: "not-here", note: "all your sessions ran in the desktop app, which sets its own API address" });
    }
  }
  if (i.toolSearchOff !== undefined && (i.mcpServers ?? 0) > 0) {
    fixes.push({
      id: "tool-search",
      title: "MCP tool search back on",
      basis: `ENABLE_TOOL_SEARCH=${i.toolSearchOff} loads every tool definition of your ${i.mcpServers} MCP server${i.mcpServers === 1 ? "" : "s"} into every request; with search on Claude Code loads one when it is needed (Anthropic: ~77k tokens to ~8.7k on a large set, tool choice more accurate, not less)`,
      quality: "none expected: Anthropic measured better tool choice with search on (Opus 4.5: 79.5% to 88.1%)",
      qualityFree: true,
      change: `${where}: env.ENABLE_TOOL_SEARCH = "auto"`,
      state: "available",
      value: "auto",
    });
  }
  if (i.prune && !i.prune.thin && i.prune.unused.length > 0) {
    const names = i.prune.unused.map((u) => u.name);
    fixes.push({
      id: "prune",
      title: `Switch off ${names.length} unused MCP server${names.length === 1 ? "" : "s"} or skill${names.length === 1 ? "" : "s"} in this project`,
      basis: `none used in ${i.prune.sessions} sessions of this project in ${i.days} days: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""}`,
      quality: "none while they stay unused; undo brings them back",
      qualityFree: true,
      change: join(i.prune.cwd, ".claude", "settings.local.json"),
      state: "available",
    });
  }
  const sm = i.subagentModel;
  const set = i.subagentModelSet;
  if (set) {
    // Blank reads as unset in Claude Code: subagents inherit, as with "inherit".
    const inherit = /^(inherit|default|)$/i.test(set.value.trim());
    const less = sm && sm.savedUsd >= MIN_USD ? ` (${SUBAGENT_CANDIDATE_NAME} would have cost ${money(sm.savedUsd)} less)` : "";
    fixes.push({ id: "subagent-model", title: "Subagent model", basis: "set", quality: "", change: `env.${SUBAGENT_MODEL_ENV}`, state: inherit ? "not-here" : "applied", note: `${SUBAGENT_MODEL_ENV}=${set.value.trim() ? set.value : JSON.stringify(set.value)} in ${set.where}${inherit ? `: left as you set it${less}` : ""}`, value: set.value });
  } else if (sm && sm.savedUsd >= MIN_USD) {
    const moved = sm.byType.filter((t) => t.moves);
    const reqs = moved.reduce((s, t) => s + t.requests, 0);
    fixes.push({
      id: "subagent-model",
      title: `Subagents on ${SUBAGENT_CANDIDATE_NAME}${movedFromNames(sm.movedFrom) ? `, not ${movedFromNames(sm.movedFrom)}` : ""}`,
      savedUsd: sm.savedUsd,
      savedShare: sm.billedUsd > 0 ? sm.savedUsd / sm.billedUsd : undefined,
      // The subagents' own bill, not the main conversations' input the plan's first line names.
      shareOf: "of subagents",
      basis: `${reqs.toLocaleString("en-US")} subagent requests priced at ${SUBAGENT_CANDIDATE_NAME} with the token counts they had (${money(sm.billedUsd)} billed for all ${sm.agents} subagents); an estimate: another model tokenizes and works differently`,
      quality: `this changes the model your subagents run on (${moved.map((t) => t.type).join(", ")}); ${i.abComparison ? `measured by context-doctor ab ${comparisonLine(i.abComparison)} (${i.abComparison.tasks} small coding tasks, ${i.abComparison.repeat} run${i.abComparison.repeat === 1 ? "" : "s"} each; your subagents' own work may differ)` : `the quality cost is not measured here: context-doctor ab can measure it (its tasks with --model ${SUBAGENT_CANDIDATE} and without)`}`,
      change: `${where}: env.${SUBAGENT_MODEL_ENV} = "${SUBAGENT_CANDIDATE}"`,
      state: "available",
      value: SUBAGENT_CANDIDATE,
      detail: renderSubagentTypes(sm),
    });
  }
  const to = i.toolOutput;
  const toSet = i.toolOutputSet;
  const best = to?.bash.find((b) => b.cap === to.recommended);
  if (toSet) {
    // A cap at or under the default is one: applied. A larger one, or the read-back variable, is a choice to see more: left alone.
    const capped = toSet.name === BASH_OUTPUT_KEY && Number(toSet.value) <= BASH_OUTPUT_DEFAULT;
    const less = best && best.savedUsd >= MIN_USD ? ` (a cap of ${k(best.cap)} characters would have cost ${money(best.savedUsd)} less)` : "";
    fixes.push({ id: "tool-output", title: "Long Bash output", basis: "set", quality: "", change: BASH_OUTPUT_KEY, state: capped ? "applied" : "not-here", note: `${toSet.name}=${toSet.value} in ${toSet.where}${capped ? "" : `: left as you set it${less}`}`, value: toSet.value });
  } else if (to && best && best.savedUsd >= MIN_USD && to.billedUsd > 0 && best.savedUsd / to.billedUsd >= 0.02) {
    const each = best.moved ? best.openUsd / best.moved : 0;
    fixes.push({
      id: "tool-output",
      title: `Long Bash output to a file past ${k(best.cap)} characters`,
      savedUsd: best.savedUsd,
      savedShare: best.savedUsd / to.billedUsd,
      // Main conversations and subagents alike: the cap applies to both.
      // Its own base, named: the header's input leaves subagents out, this one counts them.
      shareOf: `of ${money(to.billedUsd)} input, subagents included`,
      basis: `${best.moved.toLocaleString("en-US")} of ${best.results.toLocaleString("en-US")} Bash results were longer; the tokens past a 2,000-character preview priced at each later request that re-read them until a compaction (cache reads, one write); an estimate: a file the model opens again costs about ${money(each)} a time and is not counted, and the saving covers it opening up to ${pct(breakEven(best))} of them`,
      quality: "long output goes to a file the model can still open; it sees the first 2,000 characters and the path, as it already does past 30,000",
      // Nothing is lost, only moved (in `--apply all` for the same reason).
      qualityFree: true,
      change: `${where}: ${BASH_OUTPUT_KEY} = ${best.cap} (Claude Code 2.1.261+)`,
      state: "available",
      value: best.cap,
      detail: renderToolOutputCaps(to),
    });
  }
  const cx = i.codexCompact;
  const cxOffer = cx?.estimates.find((e) => e.limit === CODEX_COMPACT_LIMIT);
  if (i.codexCompactSet) {
    fixes.push({ id: "codex-compact", title: "Codex: auto-compact limit", basis: "set", quality: "", change: CODEX_COMPACT_KEY, state: "applied", note: `${CODEX_COMPACT_KEY} = ${i.codexCompactSet.raw} in ${i.codexCompactSet.where}`, value: i.codexCompactSet.raw });
  } else if (cx && cxOffer && cxOffer.savedUsd >= MIN_USD && cxOffer.savedShare >= 0.02) {
    const weeks = cx.days / 7;
    fixes.push({
      id: "codex-compact",
      title: `Codex: compact earlier, at ${k(CODEX_COMPACT_LIMIT)} tokens`,
      savedUsd: cxOffer.savedUsd,
      savedShare: cxOffer.savedShare,
      shareOf: "of Codex input",
      basis: `your ${cx.requests.toLocaleString("en-US")} Codex requests replayed at a ${k(CODEX_COMPACT_LIMIT)} limit: ${(cxOffer.compactions / weeks).toFixed(1)} compactions a week instead of ${(cx.actualCompactions / weeks).toFixed(1)}, each paying a request and a ${k(5_000)}-token summary (an estimate: Codex does not record its compactions' own usage)${cx.scope === "body_after_prefix" ? "; the limit counted as your model_auto_compact_token_limit_scope = \"body_after_prefix\" counts it: what a session added after the first request since its start or last compaction" : ""}`,
      quality: "each compaction replaces the history with a summary: detail for money",
      change: `${tilde(codexConfigPath())}: ${CODEX_COMPACT_KEY} = ${CODEX_COMPACT_LIMIT}`,
      state: "available",
      value: CODEX_COMPACT_LIMIT,
      detail: renderCodexLimits(cx, CODEX_COMPACT_LIMIT),
    });
  }
  const ps = i.progressSummaries;
  const psSet = i.progressSummariesSet;
  if (psSet) {
    const off = disablesSummaries(psSet.value);
    const worth = ps ? psValue(ps) : 0;
    const less = !off && ps && worth >= MIN_USD ? ` (turning them off would have saved about ${money(worth)})` : "";
    fixes.push({ id: "progress-summaries", title: "Subagent progress summaries", basis: "set", quality: "", change: `env.${PROGRESS_SUMMARIES_ENV}`, state: off ? "applied" : "not-here", note: `${PROGRESS_SUMMARIES_ENV}=${psSet.value} in ${psSet.where}${off ? "" : `: left as you set it${less}`}`, value: psSet.value });
  } else if (ps && ps.summarized > 0 && psValue(ps) >= MIN_USD) {
    const billed = i.subagentModel?.billedUsd ?? 0;
    const value = psValue(ps);
    fixes.push({
      id: "progress-summaries",
      title: "Subagent progress summaries off",
      savedUsd: value,
      savedShare: billed > 0 ? value / billed : undefined,
      shareOf: "of subagents",
      basis: `${ps.calls.toLocaleString("en-US")} summaries for ${ps.summarized} background subagent${ps.summarized === 1 ? "" : "s"}, one each 30 s while one ran and its transcript changed; no transcript records them, so an estimate: ${psBasis(ps)}`,
      quality: "none to the work: a summary never enters the subagent's context; you lose the 3-5 word progress line on a running subagent's task row",
      qualityFree: true,
      change: `${where}: env.${PROGRESS_SUMMARIES_ENV} = "${PROGRESS_SUMMARIES_OFF}" (Claude Code ${PROGRESS_SUMMARIES_SINCE}+)`,
      state: "available",
      value: PROGRESS_SUMMARIES_OFF,
    });
  } else if (ps && ps.summarized === 0 && (ps.none.host ?? 0) > 0) {
    const n = ps.none.host!;
    fixes.push({ id: "progress-summaries", title: "Subagent progress summaries", basis: "", quality: "", change: "", state: "not-here", note: `your ${n} background subagent${n === 1 ? "" : "s"} ran in ${ps.hosts.map(hostName).join(" and ")}, where Claude Code writes no progress summaries: nothing to turn off` });
  }
  const sg = i.promptSuggestions;
  const sgSet = i.promptSuggestionsSet;
  if (sgSet) {
    const worth = !sgSet.off && sg && sg.usd >= MIN_USD ? ` (they cost about ${money(sg.usd)} in ${i.days} days, an estimate)` : "";
    fixes.push({ id: "prompt-suggestions", title: "Prompt suggestions", basis: "set", quality: "", change: PROMPT_SUGGESTION_KEY, state: sgSet.off ? "applied" : "not-here", note: sgSet.off ? `off: ${sgSet.where}` : `${sgSet.where}: left as you set it${worth}`, value: false });
  } else if (sg && sg.n > 0 && sg.usd >= MIN_USD) {
    fixes.push({
      id: "prompt-suggestions",
      title: "Prompt suggestions off",
      savedUsd: sg.usd,
      basis: `about ${sg.n.toLocaleString("en-US")} suggestions in ${sg.sessions} session${sg.sessions === 1 ? "" : "s"}: after a turn, Claude Code sends the conversation again, read from the cache, to write the grey next message. No transcript records them, so an estimate: counted from Claude Code's own cost record by the ${SUGGESTION_PROMPT_TOKENS} input tokens each adds, priced as the turns they followed; only the ${sg.compared} session${sg.compared === 1 ? "" : "s"} with such a record are counted`,
      quality: "the grey suggested next message goes away; nothing else changes",
      qualityFree: true,
      change: `${where}: ${PROMPT_SUGGESTION_KEY} = false`,
      state: "available",
      value: false,
    });
  }
  const md = i.mcpDefer?.servers.filter((s) => s.scope === "user" || s.scope === "project") ?? [];
  if (md.length) {
    const usd = md.reduce((t, s) => t + s.usd, 0);
    fixes.push({
      id: "mcp-defer",
      title: `Keep ${md.length === 1 ? `the MCP server ${md[0].name}` : `${md.length} MCP servers`} behind tool search`,
      ...(usd > 0 ? { savedUsd: usd } : {}),
      basis: `${md.map((s) => `${s.name} (~${k(s.tokens)} tokens)`).join(", ")} went whole into every session and subagent start that loaded ${md.length === 1 ? "it" : "them"}, re-read at each step: what that cost in ${i.mcpDefer!.days} days, at most (the tool names stay)`,
      quality: "Claude loads one of their tools through tool search when it needs it: one more step the first time in a conversation. Not measured here: applied only when named",
      change: `${tilde(claudeJsonPath())}: "alwaysLoad": false on ${md.map((s) => s.name).join(", ")}`,
      state: "available",
      value: "false",
    });
  }
  const dt = i.desktopTools;
  if (i.desktopToolsSet) {
    const named = deferredServers(i.desktopToolsSet.value);
    // What the mod recorded since: the sessions it moved them in, or that none has yet.
    const moved = movedSessions(i.appToolsSeen ?? []);
    const seen = moved.sessions ? `; moved behind tool search in ${moved.sessions} session${moved.sessions === 1 ? "" : "s"} since ${new Date(moved.since!).toISOString().slice(0, 10)}` : named.length && i.appToolsSeen?.length ? "; no session moved them yet (it takes a new Desktop session)" : "";
    fixes.push({ id: "desktop-tools-defer", title: "The Desktop app's own tools behind tool search", basis: "set", quality: "", change: `env.${DEFER_APP_TOOLS_ENV}`, state: named.length ? "applied" : "not-here", note: named.length ? `context-doctor's mod keeps ${named.join(", ")} behind tool search (${i.desktopToolsSet.where})${seen}` : `${i.desktopToolsSet.where} names no server: left as you set it`, value: i.desktopToolsSet.value });
  } else if (dt) {
    // A server called in at least half the starts it went into would cost a tool-search step in most of them: kept in front.
    const candidates = dt.servers.filter((s) => !KEEP_APP_SERVERS.includes(s.name) && s.calledStarts * 2 < s.starts && s.unusedUsd > 0).sort((a, b) => b.unusedUsd - a.unusedUsd);
    // What the mod saw in the newest Desktop session: only the servers that arrive whole, with their server named, are offered.
    const verdict = i.appToolsSeen ? appToolsVerdict(i.appToolsSeen, candidates.map((s) => s.name)) : undefined;
    // Tool by tool (L4): the starts priced each server's tools sent whole; where the newest Desktop session
    // sends fewer of them whole than the starts did, its part is scaled down to those.
    const pick = (verdict ? candidates.filter((s) => verdict.reach.some((r) => r.server === s.name)) : candidates).map((s) => {
      const seen = verdict?.reach.find((r) => r.server === s.name);
      const w = seen ? wholeTools(seen) : undefined;
      if (!w?.known || w.whole >= s.tools || s.tools <= 0) return s;
      const f = w.whole / s.tools;
      return { ...s, tools: w.whole, tokens: Math.round(s.tokens * f), usd: s.usd * f, unusedUsd: s.unusedUsd * f, ...(s.calledUsd !== undefined ? { calledUsd: s.calledUsd * f } : {}) };
    });
    const kept = dt.servers.filter((s) => !pick.some((p) => p.name === s.name)).map((s) => s.name);
    const gross = pick.reduce((t, s) => t + s.unusedUsd, 0);
    // #111915: after a compaction, a tool loaded through tool search is deferred again, so the first call to each
    // moved server after a compaction loads it once more. Each such load is taken off the figure.
    const names = new Set(pick.map((s) => s.name));
    const hit = (dt.compactions?.after ?? []).map((c) => c.filter((r) => names.has(r.server))).filter((c) => c.length);
    const reloadUsd = hit.reduce((t, c) => t + c.reduce((x, r) => x + r.usd, 0), 0);
    const reloads = hit.reduce((t, c) => t + c.length, 0);
    const unpricedReloads = hit.reduce((t, c) => t + c.filter((r) => r.unpriced).length, 0);
    const usd = gross - reloadUsd;
    const after = reloads
      ? `. Less ${money(reloadUsd)}${unpricedReloads ? ` (${unpricedReloads} on a model with no price, not counted)` : ""} for loading them again after compactions: a compaction puts loaded tools back behind tool search, and ${hit.length} of the ${dt.compactions!.total} compactions in those days were followed by a call to one of them (${reloads} load${reloads === 1 ? "" : "s"}, a server once per compaction, each priced as one more request at the context then plus the tool's definition)`
      : "";
    if (verdict && candidates.length && !pick.length) {
      // Withdrawn before anyone applies it, with the reason the mod saw.
      fixes.push({ id: "desktop-tools-defer", title: "The Desktop app's own tools behind tool search", basis: "", quality: "", change: "", state: "not-here", note: `not offered: ${verdictLines(verdict).join(" ")}` });
    } else if (pick.length && usd >= MIN_USD) {
      // Counted as the headline is, start by start: overhead's per-server share is spread by tokens and can come out below it.
      const exact = pick.every((s) => s.calledUsd !== undefined);
      const all = pick.reduce((t, s) => t + (exact ? s.unusedUsd + s.calledUsd! : s.usd), 0);
      const value = pick.map((s) => s.name).join(",");
      fixes.push({
        id: "desktop-tools-defer",
        title: `Keep the Desktop app's own tools behind tool search (${pick.map((s) => s.name).join(", ")})`,
        savedUsd: usd,
        basis: `the Desktop app sends these tools' definitions whole into every session and subagent start, and each step re-reads them: ${pick.map((s) => `${s.name} ${s.tools} tool${s.tools === 1 ? "" : "s"} (~${s.tokens < 1000 ? s.tokens : k(s.tokens)} tokens), called in ${s.calledStarts} of ${s.starts} starts`).join("; ")}. The figure is what that cost in the ${i.desktopTools!.days} days' starts that never called them (${money(all)} counting the ones that did${exact ? "" : ", as overhead lists it"}; those would load a tool through tool search instead)${after}`,
        ...(dt.compactions ? { reloadsAfterCompaction: { reloads, compactions: hit.length, ofCompactions: dt.compactions.total, usd: reloadUsd, ...(unpricedReloads ? { unpriced: unpricedReloads } : {}) } } : {}),
        quality: `Claude loads one of these tools through tool search the first time a conversation needs it, and again after each compaction (Claude Code issue #111915, reported on 2.1.321 to 2.1.331: a compaction puts loaded tools back behind tool search; those loads are taken off the figure): one more step each time. Kept in front: ${[...KEEP_APP_SERVERS, ...kept.filter((n) => !KEEP_APP_SERVERS.includes(n))].join(", ")} (called in most sessions). It takes effect in new sessions only, so no running conversation's cache is written again. Not measured here: applied only when named`,
        change: `${where}: env.${DEFER_APP_TOOLS_ENV} = "${value}", read by context-doctor's mod (its plugin, Claude Code ${DESKTOP_TOOLS_DEFER_SINCE}+)`,
        state: "available",
        value,
        // Confirmed (or narrowed) by what the mod saw in the newest Desktop session; with none on record, said so.
        detail: verdict
          ? verdictLines(verdict)
          : [notYetConfirmed(i.pluginVersion)],
      });
    }
  }
  for (const f of fixes) {
    const o = i.overrides?.[f.id];
    if (o?.length && f.state === "available") f.overriddenBy = o;
    const since = SINCE[f.id];
    // A lever that acts only in the Desktop app is read only by the Claude Code the app bundles.
    const installs = (i.claudeCodeInstalls ?? []).filter((c) => !DESKTOP_ONLY.has(f.id) || c.source === "desktop app");
    const old = since && f.state === "available" ? installs.filter((c) => compareVersions(c.version, since) < 0) : [];
    if (old.length) f.tooOld = tooOldLine(old, since!, i.sessionHosts, i.days);
  }
  const rank = (f: Fix) => (f.state === "available" ? 0 : f.state === "applied" ? 2 : 3) + (f.savedUsd === undefined ? 1 : 0);
  return fixes.sort((a, b) => rank(a) - rank(b) || (b.savedUsd ?? 0) - (a.savedUsd ?? 0));
}

// -- The record of what fix applied -------------------------------------------------

export interface FixRecord {
  id: FixId;
  /** When it was first applied (ms). */
  at: number;
  /** The value it wrote. */
  value?: unknown;
  /** The setting's value before context-doctor first changed it, as written (any JSON). */
  previous?: unknown;
  /** Whether the setting existed before (`previous` may itself be null). */
  hadPrevious?: boolean;
  /** The settings file and key path it wrote. */
  file?: string;
  key?: string[];
  /** The whole file before its first change (null: there was no file), and as fix left it: undo puts `before` back when the file is still exactly `after`. */
  before?: string | null;
  after?: string;
  /** For cache-ttl: the share of writes at 1 hour before the change, the baseline "since" compares against. */
  oneHourShareBefore?: number;
  /** For prune: the project folder. */
  cwd?: string;
  /** For mcp-defer: each alwaysLoad key it set in ~/.claude.json, and what was there before. */
  entries?: DeferEntry[];
  /** For prompt-suggestions: the share of turn ends that sent a suggestion in the period before, the baseline "since" prices at. */
  suggestedShare?: number;
  /** For subagent-model: the models the moved types' subagents ran on before the change, each one's share of their tokens (Sonnet-or-cheaper ones included): the baseline "since" compares against. */
  modelsBefore?: Record<string, number>;
}

const RECORD_FILE = ".context-doctor-fixes.json";

/**
 * ~/.claude/.context-doctor-fixes.json, as always. On a machine with no
 * ~/.claude (Codex only), the state folder the ledger falls back to: `fix`
 * must not make a ~/.claude there. Once records are in that folder they stay
 * there, so a Claude Code installed later does not strand them.
 */
export function fixRecordPath(home?: string): string {
  const claude = claudeDir(home);
  const own = join(claude, RECORD_FILE);
  const fallback = join(home === undefined || home === homedir() ? fallbackStateDir() : join(home, ".local", "state", "context-doctor"), RECORD_FILE);
  if (existsSync(own)) return own;
  if (existsSync(fallback)) return fallback;
  return existsSync(claude) ? own : fallback;
}

/** The lock beside the records: in ~/.claude, the one of the user's settings.json, which cache-ttl, compact-window and autopilot take too. */
function lockPath(home?: string): string {
  return settingsLockPath(fixRecordPath(home));
}

/**
 * The records, strictly: an absent file is none; a file that is not ours to
 * read (corrupt, the wrong shape) is refused, never treated as empty and
 * overwritten: it lists what `fix undo` would put back.
 */
export function loadFixRecords(home?: string): FixRecord[] {
  const p = fixRecordPath(home);
  if (!existsSync(p)) return [];
  let v: any;
  try {
    v = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new SettingsError(`${tilde(p)} is not valid JSON (${(e as Error).message}): it lists what fix undo puts back, so nothing was changed. Repair it, or remove it to forget those fixes.`);
  }
  if (!v || typeof v !== "object" || !Array.isArray(v.fixes)) throw new SettingsError(`${tilde(p)} is not a list of fixes: nothing was changed. Repair it, or remove it to forget those fixes.`);
  return v.fixes.filter((f: any) => f && typeof f.id === "string" && typeof f.at === "number");
}

/** The records for reporting: a damaged file reads as none (the plan says so). */
export function readFixRecords(home?: string): FixRecord[] {
  try {
    return loadFixRecords(home);
  } catch {
    return [];
  }
}

function writeFixRecords(list: FixRecord[], home?: string): void {
  const p = fixRecordPath(home);
  mkdirSync(dirname(p), { recursive: true });
  writeAtomic(p, JSON.stringify({ version: 2, fixes: list }, null, 2) + "\n");
}

export interface FixDeps {
  home?: string;
  now?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Autopilot's own commands (injected in tests: they start and stop a service). */
  autopilotOn?: () => Promise<{ ok: boolean; lines: string[] }>;
  autopilotOff?: () => Promise<string[]>;
}

/** The settings key each settings fix writes. */
const KEY_PATH: Partial<Record<FixId, string[]>> = {
  "compact-window": ["autoCompactWindow"],
  "cache-ttl": ["promptCacheTtl"],
  "cache-ttl-subagents": ["subagentPromptCacheTtl"],
  "tool-search": ["env", "ENABLE_TOOL_SEARCH"],
  "subagent-model": ["env", SUBAGENT_MODEL_ENV],
  "tool-output": [BASH_OUTPUT_KEY],
  "progress-summaries": ["env", PROGRESS_SUMMARIES_ENV],
  "desktop-tools-defer": ["env", DEFER_APP_TOOLS_ENV],
  "prompt-suggestions": [PROMPT_SUGGESTION_KEY],
};

/** Fixes that never overwrite a value already there: the user set it. */
const YOURS = new Set<FixId>(["subagent-model", "tool-output", "progress-summaries", "desktop-tools-defer", "prompt-suggestions"]);

/** The environment variable a settings fix writes, when the shell's own value is the user's too. */
const SHELL_ENV: Partial<Record<FixId, string>> = { "subagent-model": SUBAGENT_MODEL_ENV, "progress-summaries": PROGRESS_SUMMARIES_ENV, "desktop-tools-defer": DEFER_APP_TOOLS_ENV };

/** Fixes with a quality cost not measured here: applied only when named, never by `--apply all`. */
const NAMED_ONLY = new Set<FixId>(["subagent-model", "mcp-defer", "desktop-tools-defer"]);

/** What would keep this fix's value from taking effect, as Claude Code merges settings. */
export function fixOverrides(id: FixId, deps: { home?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {}): string[] {
  // Codex reads its own config.toml: a profile's value, or a project's file.
  if (id === "codex-compact") return codexCompactOverrides(deps.home, deps.cwd);
  const env = deps.env ?? process.env;
  const sources = settingsSources({ home: deps.home, cwd: deps.cwd, env });
  if (id === "compact-window") return compactWindowOverrides(sources, env);
  if (id === "cache-ttl") return ttlOverrides("main", sources, env);
  if (id === "cache-ttl-subagents") return ttlOverrides("subagents", sources, env);
  if (id === "tool-search") {
    const out: string[] = [];
    for (const s of sources) if (s.name !== "user" && s.settings.env?.ENABLE_TOOL_SEARCH !== undefined) out.push(`ENABLE_TOOL_SEARCH=${s.settings.env.ENABLE_TOOL_SEARCH} in ${tilde(s.path)} env`);
    return out;
  }
  if (id === "subagent-model") {
    // Claude Code applies each settings file's env over the process's, the user's first: a project or managed value wins.
    const out: string[] = [];
    for (const s of sources) if (s.name !== "user" && s.settings.env?.[SUBAGENT_MODEL_ENV] !== undefined) out.push(`${SUBAGENT_MODEL_ENV}=${s.settings.env[SUBAGENT_MODEL_ENV]} in ${tilde(s.path)} env`);
    return out;
  }
  if (id === "progress-summaries") {
    // A project's, local or managed env is applied over the user's: a value there that does not turn them off wins.
    return sources.filter((s) => s.name !== "user" && s.settings.env?.[PROGRESS_SUMMARIES_ENV] !== undefined && s.settings.env[PROGRESS_SUMMARIES_ENV] !== null && !disablesSummaries(s.settings.env[PROGRESS_SUMMARIES_ENV])).map((s) => `${PROGRESS_SUMMARIES_ENV}=${s.settings.env[PROGRESS_SUMMARIES_ENV]} in ${tilde(s.path)} env`);
  }
  if (id === "desktop-tools-defer") {
    // A project's, local or managed env is applied over the user's; CONTEXT_DOCTOR_NO_MOD=1 turns the mod off.
    const out = sources.filter((s) => s.name !== "user" && s.settings.env?.[DEFER_APP_TOOLS_ENV] !== undefined && s.settings.env[DEFER_APP_TOOLS_ENV] !== null).map((s) => `${DEFER_APP_TOOLS_ENV}=${s.settings.env[DEFER_APP_TOOLS_ENV]} in ${tilde(s.path)} env`);
    const off = effectiveEnv("CONTEXT_DOCTOR_NO_MOD", sources, env);
    if (off?.value === "1") out.push(`${off.where} (context-doctor's mod is off)`);
    // A deferred tool is loaded through tool search: with it off, deferring cannot work as the lever says.
    const ts = effectiveEnv("ENABLE_TOOL_SEARCH", sources, env);
    if (ts && /^(false|0|no|off)$/i.test(ts.value.trim())) out.push(`${ts.where} (tool search is off)`);
    return out;
  }
  if (id === "prompt-suggestions") {
    // The variable, read as true, wins over the setting; a project's, local or managed key is merged over the user's.
    const out: string[] = [];
    const ev = effectiveEnv(PROMPT_SUGGESTION_ENV, sources, env);
    if (ev && triBool(ev.value) === true) out.push(ev.where);
    for (const s of sources) if (s.name !== "user" && s.settings[PROMPT_SUGGESTION_KEY] !== undefined && s.settings[PROMPT_SUGGESTION_KEY] !== null && s.settings[PROMPT_SUGGESTION_KEY] !== false) out.push(`${PROMPT_SUGGESTION_KEY} ${JSON.stringify(s.settings[PROMPT_SUGGESTION_KEY])} in ${tilde(s.path)}`);
    return out;
  }
  if (id === "tool-output") {
    // Merged settings: a project's or managed value wins over the user's (BASH_MAX_OUTPUT_LENGTH does not: the setting replaces it).
    return sources.filter((s) => s.name !== "user" && s.settings[BASH_OUTPUT_KEY] !== undefined).map((s) => `${BASH_OUTPUT_KEY} ${JSON.stringify(s.settings[BASH_OUTPUT_KEY])} in ${tilde(s.path)}`);
  }
  return [];
}

/** What turning the summaries off saves: the notes before 2.1.328, the form's figure from it, a range's high end. */
function psValue(ps: ProgressSummaryEstimate): number {
  return ps.routes?.length && ps.valueUsd !== undefined ? ps.valueUsd : ps.notesUsd;
}

/** How the summaries were priced, in words: each 2.1.328+ form with its count and why, then the older ones. */
function psBasis(ps: ProgressSummaryEstimate): string {
  if (!ps.routes?.length) return ps.smallCalls === ps.calls ? `~1,850 tokens of notes each, written by ${SMALL_FAST_MODEL_NAME} (Claude Code ${SMALL_NOTES_SINCE}+)` : `~1,850 tokens of notes each (what Anthropic serves since November 2026)${ps.smallCalls ? `, by ${SMALL_FAST_MODEL_NAME} for the ${ps.smallCalls.toLocaleString("en-US")} on Claude Code ${SMALL_NOTES_SINCE}+` : ""}, ${money(ps.forkUsd)} if each sent the whole context, as before`;
  const parts: string[] = [];
  if (ps.smallCalls) parts.push(`${ps.smallCalls.toLocaleString("en-US")} as ${formWords("haiku")}`);
  for (const g of ps.routes) parts.push(`${g.calls.toLocaleString("en-US")} as ${formWords(g.form)}, ${g.form === "range" ? `counted at the high end (${money(g.lowUsd)} at the low end: context-doctor cannot tell which)` : money(g.highUsd)}, because ${g.why}`);
  const old = ps.calls - ps.smallCalls - ps.routes.reduce((n, g) => n + g.calls, 0);
  if (old > 0) parts.push(`${old.toLocaleString("en-US")} before Claude Code ${SMALL_NOTES_SINCE} as ~1,850 tokens of notes each, more if they sent the whole context`);
  return parts.join("; ");
}

/** Set one key of the user's settings.json, under the lock, and record it (the first record's previous value is kept). */
function applySetting(fix: Fix, home: string | undefined, at: number, extra: Partial<FixRecord>): string[] {
  const key = KEY_PATH[fix.id]!;
  const file = join(claudeDir(home), "settings.json");
  mkdirSync(dirname(file), { recursive: true });
  // The records' lock, and settings.json's own: the same file unless the records live in the state folder (a machine that had only Codex at first).
  return withLock(lockPath(home), () => withSettingsLock(file, () => {
    const records = loadFixRecords(home);
    const cur = readSettings(file);
    const now = getPath(cur.data, key);
    if (key.length > 1) {
      const parent = getPath(cur.data, key.slice(0, -1));
      if (parent !== undefined && (parent === null || typeof parent !== "object" || Array.isArray(parent))) throw new SettingsError(`"${key[0]}" in ${tilde(file)} is not an object; fix it first. Nothing was changed.`);
    }
    if (sameJson(now, fix.value)) return [`${key.join(".")} is already ${JSON.stringify(fix.value)} in ${tilde(file)}: nothing to change.`];
    const old = records.find((r) => r.id === fix.id);
    if (YOURS.has(fix.id) && now !== undefined && !old) throw new SettingsError(`${key.join(".")} is ${JSON.stringify(now)} in ${tilde(file)}, a value you set: left as it is. Nothing was changed.`);
    const after = setJsonPath(cur.text, key, fix.value);
    writeAtomic(file, after);
    const before = cur.text ?? null;
    const rec: FixRecord = {
      ...extra,
      id: fix.id,
      at: old?.at ?? at,
      value: fix.value,
      file,
      key,
      // A second apply keeps the state from before context-doctor's first change.
      previous: old ? old.previous : now,
      hadPrevious: old ? old.hadPrevious : now !== undefined,
      before: old ? (old.after === before ? old.before : undefined) : before,
      after,
      oneHourShareBefore: old?.oneHourShareBefore ?? extra.oneHourShareBefore,
      modelsBefore: old?.modelsBefore ?? extra.modelsBefore,
      ...((old?.suggestedShare ?? extra.suggestedShare) !== undefined ? { suggestedShare: old?.suggestedShare ?? extra.suggestedShare } : {}),
    };
    writeFixRecords([...records.filter((r) => r.id !== fix.id), rec], home);
    return [`✓ ${fix.change}`];
  }));
}

/**
 * Set Codex's limit at the top of config.toml, under the records' lock and
 * config.toml's own, and record it. A value already there is the user's:
 * refused. The file's other bytes are left as they were.
 */
function applyCodexCompact(fix: Fix, home: string | undefined, at: number): string[] {
  const file = codexConfigPath(home);
  const recordDir = dirname(fixRecordPath(home));
  const made = !existsSync(recordDir);
  mkdirSync(recordDir, { recursive: true });
  try {
    return withLock(lockPath(home), () => withSettingsLock(file, () => {
      const records = loadFixRecords(home);
      let text: string | undefined;
      try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      const now = text === undefined ? undefined : topLevelValue(text);
      const old = records.find((r) => r.id === fix.id);
      if (now?.value === fix.value) return [`${CODEX_COMPACT_KEY} is already ${fix.value} in ${tilde(file)}: nothing to change.`];
      if (now && !old) throw new SettingsError(`${CODEX_COMPACT_KEY} is ${now.raw} in ${tilde(file)}, a value you set: left as it is. Nothing was changed.`);
      const after = setTopLevelInt(text, CODEX_COMPACT_KEY, Number(fix.value));
      writeAtomic(file, after);
      const before = text ?? null;
      const rec: FixRecord = {
        id: fix.id, at: old?.at ?? at, value: fix.value, file, key: [CODEX_COMPACT_KEY],
        previous: old ? old.previous : now?.raw,
        hadPrevious: old ? old.hadPrevious : now !== undefined,
        before: old ? (old.after === before ? old.before : undefined) : before,
        after,
      };
      writeFixRecords([...records.filter((r) => r.id !== fix.id), rec], home);
      return [`✓ ${fix.change}`];
    }));
  } catch (e) {
    // A folder made for the record of a change that did not happen goes again.
    if (made) try { rmdirSync(recordDir); } catch { /* it holds something */ }
    throw e;
  }
}

/** Undo Codex's limit: the whole file back when nothing touched it since, else the key, if it still holds fix's value. */
function undoCodexCompact(r: FixRecord, home: string | undefined): string {
  const file = r.file ?? codexConfigPath(home);
  return withSettingsLock(file, () => {
    let text: string | undefined;
    try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (r.after !== undefined && r.before !== undefined && text === r.after) {
      if (r.before === null) removeFile(file);
      else writeAtomic(file, r.before);
      return `✓ ${CODEX_COMPACT_KEY} ${r.hadPrevious ? `back to ${r.previous}` : "removed"}${r.before === null ? ` (and the ${tilde(file)} fix created)` : ""}`;
    }
    const now = text === undefined ? undefined : topLevelValue(text);
    if (now?.value !== r.value) return `– ${CODEX_COMPACT_KEY} was changed since fix set it (now ${now ? now.raw : "not set"}): left as it is`;
    const prev = r.hadPrevious ? Number(String(r.previous).replace(/_/g, "")) : undefined;
    writeAtomic(file, setTopLevelInt(text, CODEX_COMPACT_KEY, prev !== undefined && Number.isFinite(prev) ? prev : undefined));
    return `✓ ${CODEX_COMPACT_KEY} ${r.hadPrevious ? `back to ${r.previous}` : "removed"}`;
  });
}

/** Apply one fix; record it unless it changed nothing. Refusals (a damaged settings file, a damaged record) change nothing. */
export async function applyFix(fix: Fix, deps: FixDeps = {}, context: { oneHourShare?: number; prune?: ProjectPlan; modelsBefore?: Record<string, number>; mcpDefer?: FixInputs["mcpDefer"]; suggestedShare?: number } = {}): Promise<{ ok: boolean; lines: string[] }> {
  const home = deps.home;
  const at = deps.now ?? Date.now();
  if (fix.state !== "available") return { ok: false, lines: [`${fix.title}: ${fix.note ?? "nothing to apply here"}`] };
  try {
    if (KEY_PATH[fix.id]) {
      // The environment Claude Code starts in is the user's too: a value there is theirs (settings.json would override it).
      // Not a value Claude Code copied from a settings file into the session this runs in, nor fix's own left from before an undo.
      const env = deps.env ?? process.env;
      const name = SHELL_ENV[fix.id];
      const shell = name && shellSet(name, settingsSources({ home: deps.home, cwd: deps.cwd, env }), env, String(fix.value)) ? env[name]! : undefined;
      if (name && shell) return { ok: false, lines: [`✗ ${fix.id}: ${processEnvWhere(name, shell, env)}, a value you set: left as it is. Nothing was changed.`] };
      const lines = applySetting(fix, home, at, { oneHourShareBefore: context.oneHourShare, modelsBefore: context.modelsBefore, ...(context.suggestedShare !== undefined ? { suggestedShare: context.suggestedShare } : {}) });
      const over = fixOverrides(fix.id, deps);
      if (over.length) lines.push(`  ⚠ written, but it will not take effect while ${over.join("; ")} ${over.length === 1 ? "overrides" : "override"} it.`);
      return { ok: over.length === 0, lines };
    }
    if (fix.id === "codex-compact") {
      const lines = applyCodexCompact(fix, home, at);
      const over = fixOverrides(fix.id, deps);
      if (over.length) lines.push(`  ⚠ written, but it will not take effect while ${over.join("; ")} ${over.length === 1 ? "sets" : "set"} it too.`);
      return { ok: over.length === 0, lines };
    }
    if (fix.id === "autopilot") {
      if (!deps.autopilotOn) return { ok: false, lines: ["autopilot: run context-doctor autopilot on"] };
      loadFixRecords(home); // refuse before starting anything if the record is damaged
      const r = await deps.autopilotOn();
      if (r.ok) withLock(lockPath(home), () => writeFixRecords([...loadFixRecords(home).filter((x) => x.id !== "autopilot"), { id: "autopilot", at }], home));
      return r;
    }
    if (fix.id === "mcp-defer") {
      const servers = context.mcpDefer?.servers ?? [];
      if (!servers.length) return { ok: false, lines: ["mcp-defer: no MCP server of yours went whole into a start"] };
      return withLock(lockPath(home), () => {
        const records = loadFixRecords(home);
        const r = applyMcpDefer(servers, { home, cwd: deps.cwd });
        if (r.entries.length) {
          const old = records.find((x) => x.id === "mcp-defer");
          // A second apply keeps the first one's entries (their earlier values) and adds the new keys.
          const same = (a: DeferEntry, b: DeferEntry) => a.key.join("/") === b.key.join("/");
          const entries = [...(old?.entries ?? []).filter((e) => !r.entries.some((n) => same(n, e))), ...r.entries.map((n) => old?.entries?.find((e) => same(e, n)) ?? n)];
          writeFixRecords([...records.filter((x) => x.id !== "mcp-defer"), { id: "mcp-defer", at: old?.at ?? at, file: r.file, entries }], home);
        }
        return { ok: true, lines: r.lines };
      });
    }
    if (fix.id === "prune") {
      if (!context.prune) return { ok: false, lines: ["prune: no plan for this folder"] };
      const plan = context.prune;
      return withLock(lockPath(home), () => {
        const records = loadFixRecords(home);
        const r = applyPrune(plan);
        writeFixRecords([...records.filter((x) => x.id !== "prune"), { id: "prune", at, cwd: plan.cwd }], home);
        return { ok: true, lines: [`✓ switched off in ${r.file}: ${plan.unused.map((u) => u.name).join(", ")}`] };
      });
    }
  } catch (e) {
    if (e instanceof SettingsError) return { ok: false, lines: [`✗ ${fix.id}: ${e.message}`] };
    throw e;
  }
  return { ok: false, lines: [`${fix.id}: not a fix`] };
}

/** Undo one settings record; the line says what happened. Throws SettingsError on a damaged settings file. */
function undoSetting(r: FixRecord, home: string | undefined): string {
  const key = r.key ?? KEY_PATH[r.id]!;
  const file = r.file ?? join(claudeDir(home), "settings.json");
  return withSettingsLock(file, () => undoSettingLocked(r, key, file));
}

function undoSettingLocked(r: FixRecord, key: string[], file: string): string {
  const name = key.join(".");
  const cur = readSettings(file);
  const text = cur.text ?? null;
  // Nothing touched the file since fix wrote it: put back the file it found, byte for byte.
  if (r.after !== undefined && r.before !== undefined && text === r.after) {
    if (r.before === null) removeFile(file);
    else writeAtomic(file, r.before);
    return `✓ ${name} ${r.hadPrevious ? `back to ${JSON.stringify(r.previous)}` : "removed"}${r.before === null ? ` (and the ${tilde(file)} fix created)` : ""}`;
  }
  const now = getPath(cur.data, key);
  if (!sameJson(now, r.value)) {
    return `– ${name} was changed since fix set it (now ${now === undefined ? "not set" : JSON.stringify(now)}): left as it is`;
  }
  let next = setJsonPath(cur.text, key, r.hadPrevious ? r.previous : ABSENT);
  // The object fix created to hold the key (`env`), now empty, goes too.
  if (!r.hadPrevious && key.length > 1 && r.before !== undefined) {
    const parent = key.slice(0, -1);
    let had = true;
    try { had = r.before !== null && getPath(parseSettingsText(r.before), parent) !== undefined; } catch { /* unreadable: keep it */ }
    const left = getPath(parseSettingsText(next), parent);
    if (!had && left && typeof left === "object" && Object.keys(left).length === 0) next = setJsonPath(next, parent, ABSENT);
  }
  // A file fix created and that is now an empty object goes again.
  if (r.before === null && !r.hadPrevious) {
    try {
      const left = JSON.parse(next.replace(/^\uFEFF/, "") || "{}");
      if (left && typeof left === "object" && !Array.isArray(left) && Object.keys(left).length === 0) {
        removeFile(file);
        return `✓ ${name} removed (and the ${tilde(file)} fix created)`;
      }
    } catch {
      /* keep it */
    }
  }
  writeAtomic(file, next);
  return `✓ ${name} ${r.hadPrevious ? `back to ${JSON.stringify(r.previous)}` : "removed"}`;
}

/** Undo what fix applied: every fix, or the ones named. Returns what it did, line by line. */
export async function undoFixes(ids: FixId[] | undefined, deps: FixDeps = {}): Promise<string[]> {
  const home = deps.home;
  let records: FixRecord[];
  try {
    records = loadFixRecords(home);
  } catch (e) {
    if (e instanceof SettingsError) return [`✗ ${e.message}`];
    throw e;
  }
  const chosen = records.filter((r) => !ids || ids.includes(r.id));
  if (chosen.length === 0) return [ids ? `Nothing applied by context-doctor fix under ${ids.join(", ")}.` : "Nothing applied by context-doctor fix to undo."];
  const lines: string[] = [];
  // Newest first, so each file's whole-file restore finds the text it left.
  // Records are kept in the order they were (last) applied: newest first here.
  for (const r of [...chosen].reverse()) {
    let done = true;
    try {
      if (KEY_PATH[r.id]) {
        lines.push(withLock(lockPath(home), () => undoSetting(r, home)));
      } else if (r.id === "codex-compact") {
        lines.push(withLock(lockPath(home), () => undoCodexCompact(r, home)));
      } else if (r.id === "autopilot") {
        if (deps.autopilotOff) lines.push(...(await deps.autopilotOff()));
        else { lines.push("autopilot: run context-doctor autopilot off"); done = false; }
      } else if (r.id === "mcp-defer") {
        lines.push(...withLock(lockPath(home), () => undoMcpDefer(r.file ?? claudeJsonPath(home), r.entries ?? [])));
      } else if (r.id === "prune") {
        const u = r.cwd ? undoPrune(r.cwd) : undefined;
        lines.push(u ? `✓ switched back on in ${u.file}: ${u.removed.join(", ") || "nothing left to remove"}` : "✓ prune: nothing left to undo");
      }
    } catch (e) {
      done = false;
      lines.push(`✗ ${r.id}: ${(e as Error).message}`);
    }
    if (done) {
      try {
        withLock(lockPath(home), () => writeFixRecords(loadFixRecords(home).filter((x) => x.id !== r.id), home));
      } catch (e) {
        lines.push(`✗ ${r.id}: ${(e as Error).message}`);
      }
    }
  }
  // An empty record file goes too.
  try {
    if (loadFixRecords(home).length === 0) removeFile(fixRecordPath(home));
  } catch {
    /* damaged: left for the user */
  }
  return lines;
}

// -- What each applied fix saved since ------------------------------------------------

/**
 * Where CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES is set, as Claude Code
 * sees it: the highest settings file whose env names it (managed, local,
 * project, user: each applied over the one before and over the shell), else
 * the shell's own value. A project's or managed value that keeps them is not
 * the user's (fixOverrides names it); the user's own one is never
 * overwritten. `offSince`: when fix turned them off (its record).
 * `forkGateOff`: CLAUDE_CODE_FORK_SUBAGENT off, which in a terminal session
 * also keeps ordinary background subagents from getting summaries.
 */
export function progressSummariesState(deps: { home?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {}): { set?: { value: string; where: string }; offSince?: number; forkGateOff: boolean; route: SummaryRoute } {
  const env = deps.env ?? process.env;
  const sources = settingsSources({ home: deps.home, cwd: deps.cwd, env });
  const fork = effectiveEnv("CLAUDE_CODE_FORK_SUBAGENT", sources, env);
  const forkGateOff = !!fork && ["0", "false", "no", "off"].includes(fork.value.trim().toLowerCase());
  // How 2.1.328+ wrote them where the transcript does not say: the provider, model overrides and API address set now.
  const route = summaryRoute({ home: deps.home, env, sources });
  const rec = readFixRecords(deps.home).find((r) => r.id === "progress-summaries");
  const off = (value: string, where: string) => ({ set: { value, where }, ...(disablesSummaries(value) && rec ? { offSince: rec.at } : {}), forkGateOff, route });
  for (const s of sources) {
    const v = s.settings.env?.[PROGRESS_SUMMARIES_ENV];
    if (v === undefined || v === null || String(v).trim() === "") continue;
    if (disablesSummaries(v) || s.name === "user") return off(String(v), `${tilde(s.path)} env`);
    return { forkGateOff, route };
  }
  // The shell's value, unless it is fix's own copied into a session started before an undo.
  if (shellSet(PROGRESS_SUMMARIES_ENV, sources, env, PROGRESS_SUMMARIES_OFF)) return off(env[PROGRESS_SUMMARIES_ENV]!, underClaudeCode(env) ? "this Claude Code session's environment" : "the environment");
  return { forkGateOff, route };
}

/** The summaries fix's variable stopped since `at`: the background subagents on Claude Code 2.1.318+ since, estimated as if it were not set. */
export function progressSummariesSavedSince(at: number, subagentPaths?: string[], forkGateOff = false, route?: SummaryRoute): ProgressSummaryEstimate {
  return estimateProgressSummaries(subagentPaths ?? subagentTranscripts(at), { since: at, minVersion: PROGRESS_SUMMARIES_SINCE, forkGateOff, route });
}

export interface SinceResult {
  id: FixId;
  at: number;
  /** Saved since it was applied; undefined when not priced. */
  savedUsd?: number;
  detail: string;
}

/**
 * Compactions since `since` that came before the old window, priced: every
 * later request in that session re-read less context, until the session
 * would have reached the old window and compacted anyway; less each
 * compaction's own request and a 20k-token summary at the output rate.
 */
export function compactWindowSavingsSince(since: number, previousWindow: number | undefined, paths?: string[]): { usd: number; compactions: number } {
  const targets = paths ?? listSessions(10_000).filter((s) => isClaudeSession(s) && s.modifiedAt.getTime() >= since).map((s) => s.path);
  let usd = 0, compactions = 0;
  for (const p of targets) {
    let episode: { pre: number; post?: number; trigger: number; open: boolean } | undefined;
    let pendingPre: number | undefined;
    let lastId: string | undefined;
    try {
      forEachLine(p, (line) => {
        if (!line.includes('"usage"') && !line.includes("compact_boundary")) return;
        let e: any;
        try { e = JSON.parse(line); } catch { return; }
        if (!e || e.isSidechain) return;
        const at = Date.parse(String(e.timestamp ?? ""));
        if (e.type === "system" && e.subtype === "compact_boundary") {
          episode = undefined;
          const md = e.compactMetadata ?? {};
          if (md.trigger === "auto" && typeof md.preTokens === "number" && Number.isFinite(at) && at >= since) pendingPre = md.preTokens;
          return;
        }
        const msg = e.message;
        if (e.type !== "assistant" || !msg?.usage) return;
        if (typeof msg.id === "string" && msg.id === lastId) return;
        lastId = typeof msg.id === "string" ? msg.id : undefined;
        const model = realModel(msg.model);
        const u = msg.usage;
        // As the replays price (requestCost's rates): each prompt at its own tier, so the request a
        // compaction avoided and the one it made can bill at different rates (Haiku 5.5 over 100k).
        const card = rateCard(model, u, Number.isFinite(at) ? at : undefined);
        const total = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        if (pendingPre !== undefined) {
          const oldTrigger = 0.97 * (previousWindow ?? contextWindowFor(model) ?? 200_000);
          // Only a compaction the old window would not have made yet.
          if (pendingPre < 0.9 * oldTrigger && card) {
            episode = { pre: pendingPre, post: total, trigger: oldTrigger, open: true };
            compactions++;
            const p = ratesAt(card, pendingPre);
            usd -= (pendingPre * p.cacheReadPerM + 20_000 * p.outputPerM) / 1e6;
          }
          pendingPre = undefined;
          return;
        }
        if (episode?.open && card && episode.post !== undefined) {
          const cf = episode.pre + Math.max(0, total - episode.post);
          if (cf >= episode.trigger) episode.open = false;
          else usd += (cf * ratesAt(card, cf).cacheReadPerM - total * ratesAt(card, total).cacheReadPerM) / 1e6;
        }
      });
    } catch {
      /* unreadable */
    }
  }
  return { usd, compactions };
}

export function savedSince(records: FixRecord[], opts: { paths?: string[]; subagentPaths?: string[]; codexPaths?: string[]; ledger?: ReturnType<typeof readLedger>; progressRoute?: SummaryRoute } = {}): SinceResult[] {
  const out: SinceResult[] = [];
  for (const r of records) {
    if (r.id === "cache-ttl" || r.id === "cache-ttl-subagents") {
      const kind: TtlKind = r.id === "cache-ttl" ? "main" : "subagents";
      const rep = estimateCacheTtl(0, { since: r.at, minRequests: 1, paths: opts.paths, subagentPaths: opts.subagentPaths })[kind];
      if (!(rep.billedUsd > 0)) { out.push({ id: r.id, at: r.at, detail: "no requests since" }); continue; }
      const share = r.previous === "1h" ? 1 : r.previous === "5m" ? 0 : r.oneHourShareBefore ?? (kind === "main" ? 1 : 0);
      const before = share * rep.at1hUsd + (1 - share) * rep.at5mUsd;
      out.push({ id: r.id, at: r.at, savedUsd: before - rep.billedUsd, detail: `estimated: ${rep.requests.toLocaleString("en-US")} requests, priced as billed against the lifetime before (${pct(share)} at 1 hour), a cold re-write told by over 60% of the context written again` });
    } else if (r.id === "compact-window") {
      const c = compactWindowSavingsSince(r.at, typeof r.previous === "number" ? r.previous : undefined, opts.paths);
      out.push({ id: r.id, at: r.at, savedUsd: c.compactions ? c.usd : undefined, detail: c.compactions ? `${c.compactions} earlier compaction${c.compactions === 1 ? "" : "s"}, the context each removed from later requests (estimated; what the summary dropped is not priced)` : "no earlier compaction yet" });
    } else if (r.id === "subagent-model") {
      const s = subagentModelSavedSince(r.at, r.modelsBefore, opts.subagentPaths);
      out.push({ id: r.id, at: r.at, savedUsd: s.requests ? s.usd : undefined, detail: s.requests ? `estimated: ${s.requests.toLocaleString("en-US")} subagent requests, priced at the model they ran on before (${movedFromNames(r.modelsBefore ?? {})}) against as billed, the same token counts` : r.modelsBefore ? "no subagent requests it moves yet" : "applied; not priced" });
    } else if (r.id === "codex-compact") {
      const c = codexCompactSavedSince(r.at, typeof r.previous === "string" && Number.isFinite(Number(r.previous.replace(/_/g, ""))) ? Number(r.previous.replace(/_/g, "")) : undefined, opts.codexPaths);
      out.push({ id: r.id, at: r.at, savedUsd: c.compactions ? c.usd : undefined, detail: c.compactions ? `${c.compactions} earlier Codex compaction${c.compactions === 1 ? "" : "s"}, the context each removed from later requests (estimated; what the summary dropped is not priced)` : "no earlier Codex compaction yet" });
    } else if (r.id === "tool-output") {
      const paths = opts.paths || opts.subagentPaths ? [...(opts.paths ?? []), ...(opts.subagentPaths ?? [])] : undefined;
      const s = toolOutputSavedSince(r.at, typeof r.previous === "number" ? r.previous : BASH_OUTPUT_DEFAULT, paths);
      out.push({ id: r.id, at: r.at, savedUsd: s.moved ? s.savedUsd : undefined, detail: s.moved ? `estimated: ${s.moved.toLocaleString("en-US")} Bash results moved to a file that were inline before, priced at the requests that would have re-read them; files the model opened again not counted` : "no Bash output over the cap since" });
    } else if (r.id === "progress-summaries") {
      const s = progressSummariesSavedSince(r.at, opts.subagentPaths, false, opts.progressRoute);
      out.push({ id: r.id, at: r.at, savedUsd: s.summarized ? psValue(s) : undefined, detail: s.summarized ? `estimated: ${s.calls.toLocaleString("en-US")} summaries it stopped for ${s.summarized} background subagent${s.summarized === 1 ? "" : "s"} on Claude Code ${PROGRESS_SUMMARIES_SINCE}+, ${s.routes?.length ? psBasis(s) : `as notes${s.smallCalls === s.calls ? ` by ${SMALL_FAST_MODEL_NAME} (${SMALL_NOTES_SINCE}+)` : ` (${money(s.forkUsd)} at the whole context)`}`}` : "no background subagent in a terminal session since" });
    } else if (r.id === "prompt-suggestions") {
      const s = r.suggestedShare !== undefined ? promptSuggestionsSavedSince(r.at, r.suggestedShare, opts.paths) : undefined;
      out.push({ id: r.id, at: r.at, savedUsd: s?.turnEnds ? s.usd : undefined, detail: !s ? "applied; not priced" : s.turnEnds ? `estimated: ${s.turnEnds.toLocaleString("en-US")} turn ends since, ${pct(r.suggestedShare!)} of which sent a suggestion before, each priced as it would have cost` : "no turn ended since" });
    } else if (r.id === "autopilot") {
      const ledger = opts.ledger ?? readLedger();
      const ev = ledger.filter((e) => e.ev === "proxy" && e.ts >= r.at);
      const usd = ev.reduce((s, e) => s + (e.usd ?? 0), 0);
      out.push({ id: r.id, at: r.at, savedUsd: ev.length ? usd : undefined, detail: ev.length ? "recorded by the proxy" : "nothing recorded by the proxy yet" });
    } else {
      out.push({ id: r.id, at: r.at, detail: "applied; not priced" });
    }
  }
  return out;
}

// -- Rendering ---------------------------------------------------------------------------

const LABEL: Record<FixId, string> = {
  "compact-window": "Compact earlier",
  "cache-ttl": "Cache lifetime, main conversation",
  "cache-ttl-subagents": "Cache lifetime, subagents",
  autopilot: "Autopilot",
  "tool-search": "MCP tool search",
  prune: "Unused MCP servers and skills",
  "subagent-model": "Subagent model",
  "tool-output": "Long Bash output",
  "codex-compact": "Codex auto-compact limit",
  "progress-summaries": "Subagent progress summaries",
  "mcp-defer": "MCP servers sent whole",
  "desktop-tools-defer": "The Desktop app's own tools",
  "prompt-suggestions": "Prompt suggestions",
};

/**
 * Priced levers that save part of the same dollars, and why: each is
 * replayed alone on the history as billed, so applying both saves less than
 * the two figures added. Codex's limit shares nothing with Claude Code's.
 */
const OVERLAPS: Array<[FixId, FixId, string]> = [
  ["compact-window", "cache-ttl", "compacting earlier and the main conversation's cache lifetime both change what is written to the cache"],
  ["compact-window", "tool-output", "an earlier compaction drops long Bash output sooner, so there is less left to move to a file"],
  ["compact-window", "autopilot", "compacting earlier and autopilot both take old tool output out of the context"],
  ["tool-output", "autopilot", "output moved to a file is no longer there for autopilot to clear"],
  ["tool-output", "cache-ttl", "the main conversation's cache lifetime changes how often long output is written to the cache again"],
  ["tool-output", "cache-ttl-subagents", "the subagents' cache lifetime changes how often their long output is written to the cache again"],
  ["tool-output", "subagent-model", "long output in subagents is priced at the subagents' model, which subagent-model changes"],
  ["subagent-model", "cache-ttl-subagents", "the subagents' cache is priced at their model's rates, which subagent-model changes"],
  ["progress-summaries", "subagent-model", "the progress summaries run on the subagents' model, which subagent-model changes"],
  ["desktop-tools-defer", "cache-ttl", "the main conversation's cache lifetime changes what re-reading the app's tool definitions costs"],
  ["desktop-tools-defer", "cache-ttl-subagents", "the subagents' cache lifetime changes what re-reading the app's tool definitions costs in their starts"],
  ["desktop-tools-defer", "subagent-model", "the app's tool definitions in subagent starts are priced at the subagents' model, which subagent-model changes"],
  ["mcp-defer", "cache-ttl", "the main conversation's cache lifetime changes what re-reading your servers' tool definitions costs"],
  ["mcp-defer", "cache-ttl-subagents", "the subagents' cache lifetime changes what re-reading your servers' tool definitions costs in their starts"],
  ["mcp-defer", "subagent-model", "your servers' tool definitions in subagent starts are priced at the subagents' model, which subagent-model changes"],
  ["prompt-suggestions", "compact-window", "each suggestion re-reads the conversation, which compacting earlier keeps smaller"],
  ["prompt-suggestions", "tool-output", "each suggestion re-reads the conversation, long Bash output included until it goes to a file"],
  ["prompt-suggestions", "autopilot", "each suggestion re-reads the conversation, the tool output autopilot clears included"],
  ["prompt-suggestions", "desktop-tools-defer", "each suggestion re-reads the app's tool definitions too"],
];

/** The overlap lines for the priced fixes in a plan, "a and b: why;" each. */
export function overlaps(fixes: Fix[]): string[] {
  const priced = new Set(fixes.filter((f) => f.savedUsd !== undefined).map((f) => f.id));
  return OVERLAPS.filter(([a, b]) => priced.has(a) && priced.has(b)).map(([a, b, why]) => `${a} and ${b}: ${why}.`);
}

export function renderFixPlan(days: number, billedUsd: number, fixes: Fix[], since: SinceResult[], command = (s: string) => `context-doctor ${s}`, coldResume?: FixInputs["coldResume"], recordProblem?: string, codexBilledUsd = 0, keepWarm?: FixInputs["keepWarm"], onCredits?: "seven_day" | "five_hour"): string {
  const out: string[] = [];
  if (recordProblem) out.push(`⚠ ${recordProblem}`);
  out.push("context-doctor fix: what to change, ranked by what it saves you");
  // Codex's input named beside Claude Code's when there is some; alone on a machine with only Codex.
  if (codexBilledUsd > 0 && billedUsd > 0) out.push(`Last ${days} days of your sessions: Claude Code ${money(billedUsd)} of input, Codex ${money(codexBilledUsd)}, ${priceBasis()}`);
  else if (codexBilledUsd > 0) out.push(`Last ${days} days of your Codex sessions, ${money(codexBilledUsd)} of input ${priceBasis()}`);
  else out.push(`Last ${days} days of your Claude Code sessions, ${money(billedUsd)} of input in the main conversations (subagents not counted) ${priceBasis()}`);
  // Past a limit with extra usage on (credits.ts onCreditsNow): until it resets every request is paid for.
  if (onCredits) out.push(`Your ${onCredits === "seven_day" ? "weekly" : "5-hour"} limit is used up and extra usage is on, so until it resets every request is paid from usage credits: these levers save real dollars now.`);
  out.push("─".repeat(66));
  const avail = fixes.filter((f) => f.state === "available");
  // No input billed: there is no history to measure, which is not "all applied".
  if (avail.length === 0) out.push(...(billedUsd + codexBilledUsd > 0 ? ["Nothing left to fix here: every lever that pays on your history is applied."] : noHistory(days, command)));
  avail.forEach((f, n) => {
    const usd = f.savedUsd !== undefined ? `${money(f.savedUsd)}${share(f)}` : "not priced";
    const head = `${n + 1}. ${f.title}`;
    out.push(head.length < 52 ? head.padEnd(52) + usd.padStart(14) : `${head}   ${usd}`);
    out.push(`   measured: ${f.basis}`);
    out.push(`   quality:  ${f.quality}`);
    out.push(`   changes:  ${f.change}   [${f.id}]`);
    for (const d of f.detail ?? []) out.push(`     ${d}`);
    if (f.overriddenBy?.length) out.push(`   ⚠ would not take effect: ${f.overriddenBy.join("; ")}`);
    if (f.tooOld) out.push(`   ⚠ ${f.tooOld}`);
  });
  const pairs = overlaps(avail);
  if (pairs.length) {
    out.push("   Each figure is measured alone. Do not add them up: the levers overlap, so together they save less:");
    for (const p of pairs) out.push(`     ${p}`);
  }
  const applied = fixes.filter((f) => f.state === "applied");
  if (applied.length) {
    out.push("");
    out.push("Already applied");
    for (const f of applied) {
      const s = since.find((x) => x.id === f.id);
      const when = s ? ` since ${new Date(s.at).toISOString().slice(0, 10)}` : "";
      const saved = s?.savedUsd !== undefined ? `: ${s.savedUsd >= 0 ? "saved" : "cost"} ${money(Math.abs(s.savedUsd))}${when} (${s.detail})` : s ? `${when}: ${s.detail}` : "";
      out.push(`  ✓ ${LABEL[f.id]}: ${f.note ?? f.title}${saved}`);
    }
  }
  // Fixes applied by `fix` whose setting has since changed are still reported.
  for (const s of since.filter((x) => !applied.some((f) => f.id === x.id))) {
    out.push(`  ✓ ${LABEL[s.id]} (applied ${new Date(s.at).toISOString().slice(0, 10)})${s.savedUsd !== undefined ? `: ${s.savedUsd >= 0 ? "saved" : "cost"} ${money(Math.abs(s.savedUsd))} since (${s.detail})` : `: ${s.detail}`}`);
  }
  const elsewhere = fixes.filter((f) => f.state === "not-here");
  for (const f of elsewhere) out.push(`  - ${LABEL[f.id]}: ${f.note}`);
  const compactAdvice = coldResume !== undefined && coldResume.netUsd >= MIN_USD;
  const warmAdvice = keepWarm !== undefined && keepWarm.netUsd >= MIN_USD;
  if (compactAdvice || warmAdvice) {
    out.push("");
    out.push("Advice you act on");
  }
  if (compactAdvice) {
    out.push(`  /compact when you come back to a big session after the cache expired: ${money(coldResume.netUsd)} over ${coldResume.returns} returns.`);
    if (coldResume.idle) for (const t of idleSplitText(coldResume.netUsd, coldResume.returns, coldResume.idle)) out.push(`  ${t}`);
    out.push(coldResume.hooked
      ? "  The every-prompt hook offers it at those moments; say yes when it does."
      : `  Nothing points those moments out yet: ${command("install")} (or the Claude Code plugin) adds the hook that does.`);
  }
  if (warmAdvice) {
    out.push(`  Keep the cache warm while you step away, up to ${keepWarm.hours} h: ${money(keepWarm.netUsd)} net of ${money(keepWarm.pingUsd)} in pings (${keepWarm.keptWarm} of ${keepWarm.returns} cold returns kept warm).`);
    out.push(`  /context-doctor-keep-warm ${keepWarm.hours}h in Claude Code with the plugin, each time you leave; on a subscription the pings use your limit too. By gap: ${command("cache-misses")}`);
  }
  out.push("");
  if (avail.length) {
    out.push(`Apply: ${command("fix")} in a terminal asks about each one; or ${command(`fix --apply ${avail.map((f) => f.id).join(",")}`)}`);
  }
  out.push(`Undo everything fix applied: ${command("fix undo")}. Dollars ${priceBasis(false)}; on a subscription the same tokens come out of your usage limit.`);
  return out.join("\n");
}

/** What `fix` says on a machine with no Claude Code sessions in the period: savings' wording, and what to do. */
function noHistory(days: number, command: (s: string) => string): string[] {
  return [`No Claude Code sessions in the last ${days} days to measure yet, so no fix can be priced.`, `Use Claude Code for a while, then run this again: ${command("fix")}.`];
}

export function renderFixShare(days: number, billedUsd: number, fixes: Fix[], codexBilledUsd = 0): string {
  const avail = fixes.filter((f) => f.state === "available" && f.savedUsd !== undefined);
  // As the plan's first line: Codex's input beside Claude Code's, or alone on a machine with only Codex.
  const of = codexBilledUsd > 0 && billedUsd > 0
    ? `Claude Code and Codex (${money(billedUsd)} and ${money(codexBilledUsd)} of input at list price)`
    : codexBilledUsd > 0 ? `Codex (${money(codexBilledUsd)} of input at list price)` : `Claude Code (${money(billedUsd)} of input at list price)`;
  const lines = [`context-doctor fix on my last ${days} days of ${of}:`];
  for (const f of avail) lines.push(`- ${LABEL[f.id]}: ${money(f.savedUsd!)}${share(f)}`);
  if (avail.length === 0) lines.push(billedUsd + codexBilledUsd > 0 ? "- nothing left to fix" : "- no Claude Code sessions to measure yet");
  if (overlaps(avail).length) lines.push("Each measured alone; they overlap, so do not add them up.");
  lines.push("Measured on my own sessions, locally: npx context-doctor fix");
  return lines.join("\n");
}

export function parseFixIds(raw: string, fixes: Fix[]): { ids: FixId[]; unknown: string[] } {
  const names = raw.split(",").map((s) => s.trim()).filter(Boolean);
  // "all" is every fix but those with an unmeasured quality cost, which apply only when named too.
  if (names.includes("all")) return { ids: [...new Set([...fixes.filter((f) => f.state === "available" && !NAMED_ONLY.has(f.id)).map((f) => f.id), ...names.filter((n): n is FixId => NAMED_ONLY.has(n as FixId))])], unknown: [] };
  const known = new Set<string>(Object.keys(LABEL));
  return { ids: names.filter((n) => known.has(n)) as FixId[], unknown: names.filter((n) => !known.has(n)) };
}

