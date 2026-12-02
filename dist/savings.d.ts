/**
 * `context-doctor savings`: what autopilot would have saved on YOUR recent
 * Claude Code sessions, measured, not modelled.
 *
 * Each session is replayed request by request, twice: as it was sent, and as
 * autopilot (autoclear.ts, the shipped class) would have sent it. Both arms
 * are priced the way the prompt cache bills (reads at the model's cache-read
 * rate, writes at the session's own 5-minute/1-hour TTL mix, a cold cache
 * after an idle gap longer than the request's own TTL). The difference
 * between the arms is the saving. The baseline shown to the user is not an
 * estimate: it is the input the sessions were actually billed for, read from
 * the usage every transcript records, each request at its own model's price.
 */
import { type AutoClearOptions } from "./autoclear.js";
import { type IdleSplit } from "./coldresume.js";
import { type Extractor } from "./scan.js";
export interface SessionSavings {
    path: string;
    project: string;
    model?: string;
    requests: number;
    /**
     * Cache-weighted input actually billed (usage in the transcript), in
     * base-input-token units: reads at 0.1x, writes at 1.25x (5-minute TTL)
     * or 2x (1-hour TTL) as each request recorded them.
     */
    billedWeighted: number;
    billedUsd: number;
    /** Replay difference, in the same units. */
    savedWeighted: number;
    savedUsd: number;
    /** Raw input tokens autopilot would not have sent. */
    savedTokens: number;
    savedPct: number;
    /** Claude Code surface that ran the session ("cli", "claude-vscode", "claude-desktop", ...). */
    entrypoint?: string;
    /** Can a settings-file ANTHROPIC_BASE_URL route this surface through autopilot? */
    autopilotReachable: boolean;
    /** Returns to this session after the cache expired, and what /compact then would have saved. */
    coldResumes: number;
    coldResumeNetUsd: number;
    /** Of them, the ones Claude Code's own idle compaction would have taken (coldresume.ts idleCompactionCase). */
    coldResumeIdle?: IdleSplit;
}
/**
 * The desktop app runs Claude Code "host-orchestrated": it sets
 * ANTHROPIC_BASE_URL itself and drops the same key from settings files, so
 * the autopilot proxy cannot sit in front of it (checked in Claude Code
 * 2.1.284). Terminal and IDE sessions read settings normally.
 */
export declare function autopilotReaches(entrypoint?: string): boolean;
export interface SavingsReport {
    days: number;
    /** Sessions with 10+ requests in the period: the ones replayed and counted. */
    sessions: SessionSavings[];
    /** Claude Code transcripts written in the period, replayed or not (the progress line's total). */
    transcripts: number;
    billedUsd: number;
    savedUsd: number;
    savedTokens: number;
    billedTokens: number;
    savedPct: number;
    worse: number;
    /** Autopilot's share in sessions it can actually reach. */
    reachableUsd: number;
    /** The tokens it would not have sent in those same sessions (`savedTokens` is every session's). Absent in a report saved before K6. */
    reachableTokens?: number;
    unreachableSessions: number;
    coldResumes: number;
    coldResumeNetUsd: number;
    /** Of them, the ones Claude Code's own idle compaction would have taken: its part, and (before 2.1.332) the part it takes after an update. */
    coldResumeIdle: IdleSplit;
}
/** What an arm needs from a clearer: autopilot's AutoClearer, or the simulated server-side rule (serverclear.ts). */
export interface ReplayClearer {
    apply(body: Record<string, unknown>, now: number): {
        firstChanged: number;
    };
}
/** What `estimateSavings` reads from each transcript, with or without autopilot's replay (for `prescan`). */
export declare const savingsRows: (replay?: boolean) => Extractor<any>;
/**
 * Replay one Claude Code transcript. Undefined when it holds too few requests
 * to mean anything. `runRows` is shared by every transcript of one report: a
 * forked session starts as a copy of its parent's history, which replays
 * here (it shapes the context) but was billed once, under the parent.
 * `coldRows` does the same for the cold-resume count, which reads the
 * transcript again after the replay has added its rows to `runRows`.
 */
export declare function replaySession(path: string, options?: AutoClearOptions, since?: number, runRows?: Set<string>, coldRows?: Set<string>, makeClearer?: (model?: string) => ReplayClearer, replay?: boolean, limit?: (ts: number) => number | undefined): SessionSavings | undefined;
export declare function estimateSavings(days?: number, options?: AutoClearOptions, paths?: string[], onProgress?: (done: number, total: number) => void, replay?: boolean): SavingsReport;
/** Optional third lever, computed by compactwindow.ts and passed in by the CLI. */
export interface CompactWindowLine {
    window: number;
    savedUsd: number;
    compactionsPerWeek: number;
    nowPerWeek: number;
    isCurrent: boolean;
    /**
     * Claude Code's own lower window, seen here with no window set (ROADMAP
     * K1): `savedUsd` above is then only the sessions on other models, and
     * this one's saving is Claude Code's, shown as already applied, not ranked.
     */
    claudeDefault?: {
        window: number;
        text: string;
        savedUsd: number;
    };
}
export declare function renderSavings(r: SavingsReport, autopilotOn?: boolean, cw?: CompactWindowLine, missLines?: string[], limitLines?: string[], lensLines?: string[], keepWarm?: {
    hours: number;
    netUsd: number;
    pingUsd: number;
}, sample?: boolean): string;
/**
 * The demonstration report: the real replay over the synthetic history from
 * sample.ts, said to be a sample in its first and last lines. Shown only by
 * `savings --sample`; without it, no history stays an honest empty report
 * that offers the flag.
 */
export declare function renderSampleSavings(r: SavingsReport): string;
/**
 * `savings --share`: a few lines people can paste or screenshot. Totals only:
 * no project names, paths or session ids, so sharing it leaks nothing.
 */
export declare function renderShare(r: SavingsReport): string;
