/**
 * `context-doctor compact-window`: compact earlier, automatically, in every
 * Claude Code surface, including the desktop app.
 *
 * Claude Code auto-compacts near the model's window. With a 1M-token window
 * that is ~970k (measured: 31 compactions on the author's machine, median
 * preTokens 970,119), so long sessions spend most of their life re-reading
 * 400k-900k tokens on every message. Claude Code has a native setting for
 * this, `autoCompactWindow` in ~/.claude/settings.json ("Auto-compact window
 * size"): it compacts as if the window were that size. It is a settings key,
 * not an environment variable, so the desktop app (which filters settings env
 * it sets itself) honours it, and no proxy or hook is involved.
 *
 * The trade-off is real: more compactions, each replacing history with a
 * summary. So this measures both sides on the user's own history and changes
 * nothing until asked. The replay uses the usage every transcript records;
 * its baseline came within 9% of the billed figure on the author's history.
 * Like `savings`, the replay decides each session's SHARE saved, and that
 * share is applied to what the session was billed (its recorded usage at
 * list price): "as now" is the same billed figure `savings` shows, over the
 * same sessions (10+ requests in the window), so the two never disagree.
 *
 * Claude Code 2.1.334 sets its own "auto" window near 400k on most current
 * 1M models (CHANGELOG: "Changed auto-compact's per-model auto setting to
 * near 400K on most current 1M models", rolling out). Where the person's
 * own history shows it doing so (an auto compaction, not written ahead and
 * not while idle, near 400k on 2.1.334+, with no window set), the window in
 * effect is that one: sessions on those models are measured against it, and
 * what it saves is Claude Code's, not a lever of ours (ROADMAP K1).
 */
import { CLAUDE_DEFAULT_WINDOW, DEFAULT_WINDOW_SINCE } from "./coldresume.js";
export declare const MIN_WINDOW = 100000;
export declare const MAX_WINDOW = 1000000;
/** The Claude Code version whose own "auto" window is near 400k on most current 1M models, and that window (kept in coldresume.ts, which the hook loads). */
export { CLAUDE_DEFAULT_WINDOW, DEFAULT_WINDOW_SINCE };
/**
 * One auto compaction at the window: not written ahead while the person was
 * away (`precomputed: true`, 200k-650k in ~50 ms, another path), not an idle
 * compaction, and not after an idle gap. `preTokens` is the context it read.
 */
export interface WindowSeen {
    /** The model of the request before it. */
    model: string;
    /** The Claude Code version that wrote it. */
    version?: string;
    at: number;
    preTokens: number;
}
/** The window in effect for a model on a version, inferred from where it compacted. */
export interface WindowInEffect {
    model: string;
    version?: string;
    /** Compactions it is read from. */
    compactions: number;
    /** Their median context. */
    preTokens: number;
    /** The window that compacts there, to the nearest 50k. */
    window: number;
}
/** Claude Code's own lower window, as seen on this machine. */
export interface ClaudeDefault {
    window: number;
    /** The first compaction near it: when, at what context, on which model and version. */
    firstAt: number;
    preTokens: number;
    model: string;
    version: string;
    /** The models it applies to (settings keys): those seen compacting near it, and those Claude Code's own record lists at it. */
    models: string[];
    /** Of them, the ones only Claude Code's record lists (none seen compacting near it yet). */
    listedOnly: string[];
}
/** What a report says about Claude Code's own window once measured on the sessions. */
export type ClaudeDefaultMeasured = ClaudeDefault & {
    /** Sessions measured against it. */
    sessions: number;
    /** What it saves on them against how they were billed: Claude Code's saving, not context-doctor's. */
    savedUsd: number;
    /** All sessions' input with it in effect (the rest as billed). */
    inEffectUsd: number;
    /** Compactions there would be over the period with it. */
    compactions: number;
};
export interface WindowEstimate {
    window: number;
    /** Input billed as the sessions ran ("as now"): recorded usage at list price, as `savings` reports it. */
    baselineUsd: number;
    /** The replay's own model of the same baseline, from which each session's share saved is taken. */
    replayBaselineUsd: number;
    withWindowUsd: number;
    savedUsd: number;
    savedPct: number;
    /** Compactions there would be over the period with this window. */
    compactions: number;
}
export interface CompactWindowReport {
    days: number;
    /** Sessions with 10+ requests in the period: the ones replayed (the same rule as `savings`). */
    sessions: number;
    /** Claude Code transcripts written in the period, replayed or not. */
    transcripts: number;
    /** Compactions that actually happened over the period (Claude Code's own, or /compact). */
    actualCompactions: number;
    /** Of those, Claude Code's idle compactions (a quiet session compacted before its cache expired). */
    idleCompactions?: number;
    estimates: WindowEstimate[];
    /** Re-read tokens charged to each simulated compaction (0 when not measured). */
    rereadTokens?: number;
    /**
     * Sessions not replayed at the windows because most of their requests ran
     * on a model whose window the Desktop app asked about (appwindow.ts): in
     * "as now", saving nothing. Absent when none.
     */
    leftAlone?: {
        sessions: number;
        models: string[];
    };
    /** The window in effect per model and Claude Code version, from the period's auto compactions at the window (with `claudeDefault`). */
    windowsSeen?: WindowInEffect[];
    /**
     * Claude Code's own lower window, when the history shows it and no window
     * is set: sessions mostly on its models are measured against it (each
     * estimate's `savedUsd` is against the window in effect, not 1M). Absent
     * otherwise, and the report is as before.
     */
    claudeDefault?: ClaudeDefaultMeasured;
}
/** The auto compactions at the window in these transcripts since `since` (a fork's copy counted once). */
export declare function windowsSeenIn(paths: string[], since: number): {
    seen: WindowSeen[];
    used: string[];
};
/** The window that compacts at `preTokens`, to the nearest 50k. */
export declare function windowAt(preTokens: number): number;
/** The window in effect per model and Claude Code version, from compactions at the window. */
export declare function windowsInEffect(seen: WindowSeen[]): WindowInEffect[];
/**
 * Claude Code's own lower window, when this machine shows it: an auto
 * compaction at the window near 400k on a 1M model on 2.1.334+, for a model
 * no setting gives a window. Its models are those seen there, plus, once one
 * is seen (the rollout reached this account), the ones Claude Code's own
 * record lists at that window (`listed`, appwindow.ts), less any whose
 * latest compaction on 2.1.334+ was still near the full window. Older
 * versions, and compactions near 1M, change nothing.
 */
export declare function detectClaudeDefault(seen: WindowSeen[], opts?: {
    windowSet?: (model: string) => boolean;
    listed?: Array<{
        model: string;
        window: number;
    }>;
    used?: string[];
}): ClaudeDefault | undefined;
export declare function estimateCompactWindows(windows: number[], days?: number, paths?: string[], rereadTokens?: number, onProgress?: (done: number, total: number) => void, opts?: {
    /** Models whose window the Desktop app asked about: a session mostly on one is left as it ran. */
    leaveModels?: string[];
    /** Whether a setting gives this model a window (a number): Claude Code's own window does not apply to it. */
    windowSet?: (model: string) => boolean;
    /** The windows Claude Code's own record lists per model (appwindow.ts `listed`). */
    listed?: Array<{
        model: string;
        window: number;
    }>;
}): CompactWindowReport;
/** "37 sessions with 10+ requests (of 85 transcripts)": what the replayed reports count, said the same way. */
export declare function sessionsLabel(sessions: number, transcripts: number): string;
export declare function settingsPath(home?: string): string;
/**
 * The auto-compact window Claude Code will use, when it is a number: managed,
 * project and user settings merged, CLAUDE_CODE_AUTO_COMPACT_WINDOW first
 * (CLAUDE_CONFIG_DIR honoured). Undefined when none is set or it is "auto".
 */
export declare function currentCompactWindow(home?: string, env?: NodeJS.ProcessEnv, cwd?: string): number | undefined;
/**
 * Where `autoCompactWindow: "auto"` is the setting in effect (Claude Code's
 * own default, which 2.1.334 lowers near 400k on most 1M models), else
 * undefined.
 */
export declare function compactWindowAuto(home?: string, env?: NodeJS.ProcessEnv, cwd?: string): string | undefined;
/**
 * What the replay needs to tell Claude Code's own window: which models a
 * setting gives a window (a number, per model or for all; "auto" is Claude
 * Code's default, not a window), and the windows Claude Code's own record
 * lists. Read-only.
 */
export declare function claudeDefaultInputs(opts?: {
    home?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}): {
    windowSet: (model: string) => boolean;
    listed: Array<{
        model: string;
        window: number;
    }>;
};
/** What keeps a user-level autoCompactWindow from taking effect: environment, project or managed settings, per-model windows. */
export declare function compactWindowBlockers(home?: string, env?: NodeJS.ProcessEnv, cwd?: string): string[];
/** What setCompactWindow did, so the CLI can say exactly that. */
export interface SetWindowResult {
    /** False when the setting already was what was asked (or, for off, was never set). */
    changed: boolean;
    /** settings.json did not exist and was created. */
    created: boolean;
    /** The copy of the previous settings.json, when there was one to copy. */
    backup?: string;
    /** The value before, as written (undefined: not set). */
    previous?: unknown;
}
/**
 * Set (or with undefined, remove) autoCompactWindow in the user's
 * settings.json, editing only that key. Nothing is written when nothing
 * changes: `off` with no window set used to create a settings.json of `{}`.
 * A .backup is kept when there was a file.
 */
export declare function setCompactWindow(window: number | undefined, home?: string): SetWindowResult;
/** "400k" / "400000" / "0.4m" -> 400000. Undefined when unparseable. */
export declare function parseWindow(raw: string): number | undefined;
/**
 * What Claude Code does now, in one plain sentence: "Claude Code compacts
 * near 400k by itself now: it compacted at 368k on Opus 5.5 on 2026-12-02
 * (Claude Code 2.1.334, no window set)", and the models only its own record
 * lists. `auto`: where "auto" is set, else none is.
 */
export declare function claudeDefaultText(cd: ClaudeDefault, auto?: string): string;
/** "Opus 5.5 near 1M on 2.1.331 (4), near 400k on 2.1.334 (1)": where Claude Code compacted mid-work, per model and version. */
export declare function windowsSeenText(seen: WindowInEffect[]): string;
/**
 * `auto`: where `autoCompactWindow: "auto"` is set (Claude Code's own
 * default), when it is.
 */
export declare function renderCompactWindows(r: CompactWindowReport, current?: number, limitLines?: (estimates: WindowEstimate[]) => string[], appLines?: string[], serverSet?: boolean, auto?: string): string;
