/**
 * ROADMAP K6, four lines that confused, and a K1 follow-up, each pinned as
 * golden text:
 *  (a) `spend` folds one-off run folders into one project row, and cuts a
 *      long name in the middle so its distinguishing end shows;
 *  (b) `savings`' autopilot item says its tokens and its dollars over the
 *      same sessions, and the unreachable ones apart;
 *  (c) `doctor`'s Desktop tools line counts the servers and names only the
 *      ones sent whole, a connector by its own name;
 *  (d) `limits` keeps one clock on screen, the local one, said once;
 *  (e) the every-prompt hook takes Claude Code's own 400k window only for a
 *      session Claude Code has put on it.
 * Local time here is India's (+5:30, no daylight saving), so the clock
 * lines are the same on every machine.
 */
process.env.TZ = "Asia/Kolkata";

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { clipMiddle, foldProjects, renderSpend, summarizeSpend, type SpendItem } from "../spend.js";
import { renderSavings, type SavingsReport } from "../savings.js";
import { appConnectorNames, appToolsCheckText, type ToolsLine } from "../apptools.js";
import { appToolsCheck } from "../doctor.js";
import { exchangeLine, renderLimits, renderLimitsReport, silentLine, zoneName, type Exchange, type LimitsReport } from "../limits.js";
import { autoCompactsAt, detectColdResume } from "../coldresume.js";
import { sandboxEnv } from "./sandbox.js";

const cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
const DAY = 86_400_000, HOUR = 3_600_000;
const NOW = Date.parse("2026-12-02T05:00:00Z");

// ---------------------------------------------------------------------------
// (a) spend
// ---------------------------------------------------------------------------

const item = (project: string, usd: number, i: number): SpendItem => ({
  tool: "claude", ts: NOW - DAY + i * 1000, project, session: `s-${project}`, input: 0, read: 0, write: 0, output: 0,
  usd, inputUsd: 0, writeUsd: 0, readUsd: usd, outputUsd: 0, priced: true,
});

/** The author's week, in small: two projects, 171 one-off `claude -p` run folders, six repos under one parent, one long name. */
function week(): SpendItem[] {
  const items: SpendItem[] = [item("tech", 1305, 0), item("tech-murmur", 16.49, 1)];
  const tasks = ["aicore-resume", "approval-chain", "durable-runs", "thread-tags-flicker", "gmail-tagging-goes-quiet", "reminder-local-times"];
  for (let i = 0; i < 171; i++) {
    const name = `tech-codebase-catalog-dataroom-work-tasks-agent-runs-cb0${String(i % 45).padStart(2, "0")}-${tasks[i % tasks.length]}-hard--${i % 3 ? "opus" : "haiku"}--20261201-${String(100000 + i * 37).slice(-6)}-repo`;
    items.push(item(name, i === 0 ? 11.49 : 2.14, 10 + i));
  }
  for (const r of ["api", "web", "mobile", "admin", "docs", "infra"]) items.push(item(`src-github-com-acme-${r}`, 1.5, 300));
  items.push(item("work-clients-acme-internal-tools-billing-service-v2", 3.25, 400));
  return items;
}

test("(a) spend: 171 run folders are one row with their count, repos under one parent stay apart, a long name is cut in the middle", () => {
  const r = summarizeSpend(week(), 7, NOW - 7 * DAY, NOW);
  const text = renderSpend(r);
  const block = text.slice(text.indexOf("By project"), text.indexOf("\n\nBy model"));
  assert.equal(block, [
    "By project",
    "  tech                                  $1,305   76%",
    "  tech-codebase…tasks-agent-runs-*        $375   22%  171 folders",
    "  tech-murmur                           $16.49    1%",
    "  work-clients…billing-service-v2        $3.25    0%",
    "  src-github-com-acme-api                $1.50    0%",
    "  src-github-com-acme-web                $1.50    0%",
    "  src-github-com-acme-mobile             $1.50    0%",
    "  src-github-com-acme-admin              $1.50    0%",
    "  … and 2 more",
  ].join("\n"));
  // Before K6 the same week read four identical cut-off rows and "… and 167 more".
  assert.ok(!/dataroom-wo…/.test(text));
  // --json keeps every folder as it was.
  assert.equal(r.projects.length, 2 + 171 + 6 + 1);
});

test("(a) the fold's rules: generated names past a long shared prefix, five or more, a folder named as the prefix kept", () => {
  const row = (project: string, usd = 1) => ({ project, usd, requests: 1, byTool: { claude: usd } });
  const runs = ["a1b2c3d4", "e5f6a7b8", "c9d0e1f2", "a3b4c5d6", "e7f8a9b0"].map((id) => row(`private-var-folders-xy-T-strategy-run-${id}`));
  const folded = foldProjects([...runs, row("private-var-folders-xy-T-strategy-run", 4)]);
  assert.deepEqual(folded.map((p) => [p.name, p.folders, p.usd]), [["private-var-folders-xy-T-strategy-run-*", 5, 5], ["private-var-folders-xy-T-strategy-run", undefined, 4]]);
  // Four are not a batch; nor is a short prefix ("tech-") however many share it.
  assert.equal(foldProjects(runs.slice(0, 4)).filter((p) => p.folders).length, 0);
  assert.equal(foldProjects(["a1", "b2", "c3", "d4", "e5"].map((x) => row(`tech-x${x}-20261201`))).filter((p) => p.folders).length, 0);
  assert.equal(clipMiddle("short", 34), "short");
  assert.equal(clipMiddle("tech-codebase-catalog-dataroom-work-tasks-agent-runs-cb044-thread-tags-flicker-hard--opus--20261201-022003-repo", 34), "tech-codebase…20261201-022003-repo");
});

// ---------------------------------------------------------------------------
// (b) savings
// ---------------------------------------------------------------------------

function savingsReport(reach: number, away: number): SavingsReport {
  const s = (reachable: boolean, i: number) => ({ path: `/s${i}.jsonl`, project: "p", requests: 20, billedWeighted: 1, billedUsd: 10, savedWeighted: 0, savedUsd: reachable ? 0 : 235 / away, savedTokens: reachable ? 0 : 384_600_000 / away, savedPct: 0, autopilotReachable: reachable, coldResumes: 0, coldResumeNetUsd: 0 });
  const sessions = [...Array.from({ length: reach }, (_, i) => s(true, i)), ...Array.from({ length: away }, (_, i) => s(false, reach + i))];
  return {
    days: 30, sessions, transcripts: sessions.length, billedUsd: 2504, savedUsd: 235, savedTokens: 384_600_000, billedTokens: 1, savedPct: 235 / 2504,
    worse: 0, reachableUsd: 0, reachableTokens: 0, unreachableSessions: away, coldResumes: 0, coldResumeNetUsd: 0, coldResumeIdle: { claudeUsd: 0, claude: 0, olderUsd: 0, older: 0 },
  };
}

test("(b) savings: the autopilot item's tokens cover the sessions its dollars cover; the desktop ones are said apart", () => {
  const text = renderSavings(savingsReport(1, 221), true);
  const block = text.slice(text.indexOf("2. Autopilot"), text.indexOf("\n\n", text.indexOf("2. Autopilot")));
  assert.equal(block, [
    "2. Autopilot                          $0.00 (0%)",
    "   Stale tool output cleared only when the cache is cold, so it never",
    "   costs more (0 sessions made more expensive).",
    "   It reaches terminal and IDE sessions only (1 of these 222): there,",
    "   nothing to clear. The other 221 ran in the desktop app, which",
    "   autopilot cannot reach: there it would have been 384.6M tokens not",
    "   sent, $235, not counted above.",
  ].join("\n"));
  // Before K6: "costs more (0 sessions made more expensive); 384.6M tokens not sent." beside $0.00.
  assert.ok(!/; 384\.6M tokens not sent\./.test(text));
  // Every session reachable: the one line, tokens and dollars over the same sessions.
  const all = { ...savingsReport(3, 0), reachableUsd: 12.5, reachableTokens: 2_200_000, savedUsd: 12.5, savedTokens: 2_200_000 };
  assert.match(renderSavings(all, true), /\n {3}costs more \(0 sessions made more expensive\); 2\.2M tokens not sent\.\n/);
});

// ---------------------------------------------------------------------------
// (c) doctor
// ---------------------------------------------------------------------------

/** The author's Desktop session of Dec 2, as the mod recorded it: 26 servers, seven by connector id. */
const AUTHOR_SERVERS: Array<[string, string, number, boolean]> = [
  ["1a59c906-04da-521d-bda7-7f71b9f9e01c", "sdk", 8, false], ["29882e05-23cb-5f75-9c2d-95ba70d8644d", "sdk", 11, true], ["319d3517-64fd-474d-9757-3d5702a56704", "sdk", 15, true],
  ["35e401a7-8a6f-4fb6-9e76-6e192f72c98f", "sdk", 31, true], ["763c959a-a4db-4f5d-b471-a5dd404e752e", "sdk", 2, true], ["7a9fad4d-da65-586f-98d6-b143a5d6d9f8", "sdk", 5, true],
  ["9e5e28ca-9292-4519-96fc-66727af5374e", "sdk", 30, true], ["Claude_Browser", "sdk", 19, false], ["ccd_connectors", "sdk", 3, true], ["ccd_directory", "sdk", 2, true],
  ["ccd_host", "sdk", 6, true], ["ccd_pr", "sdk", 5, true], ["ccd_session", "sdk", 7, false], ["ccd_session_mgmt", "sdk", 20, true], ["ccd_settings", "sdk", 2, true],
  ["ccd_sidebar", "sdk", 13, true], ["ccd_view", "sdk", 4, true], ["ccd_window", "sdk", 4, true], ["claude-in-chrome", "sdk", 20, true], ["context-doctor", "sdk", 6, true],
  ["easel", "http", 1, true], ["mcp-registry", "sdk", 3, true], ["plugin_context-doctor_context-doctor", "stdio", 6, true], ["scheduled-tasks", "sdk", 6, true],
  ["terminal", "sdk", 5, false], ["visualize", "sdk", 2, false],
];
const authorLine: ToolsLine = { ts: Date.parse("2026-12-02T03:33:19Z"), sid: "e1ac47f4", servers: AUTHOR_SERVERS.map(([server, type, tools, deferredByHost]) => ({ server, type, tools, deferredByHost, movedByUs: false })) };
// A plugin up to 0.55.0 kept only the flags: a server not all behind tool search reads "up to" its tools (L4 counts them).
const GOLDEN_TOOLS = "your Desktop session of 2026-12-02 handed context-doctor's mod 236 tools from 26 MCP servers: 195 behind tool search already, up to 41 sent whole: Claude_Browser up to 19 tools, Claude Docs up to 8, ccd_session up to 7, terminal up to 5, visualize up to 2. context-doctor fix --apply desktop-tools-defer would move up to 33 of them, from Claude_Browser, ccd_session, terminal and visualize (it reaches them)";

test("(c) doctor: the Desktop tools line counts the servers and names the five sent whole, a connector by its own name", () => {
  const names = new Map([["1a59c906-04da-521d-bda7-7f71b9f9e01c", "Claude Docs"], ["9e5e28ca-9292-4519-96fc-66727af5374e", "Slack"]]);
  const text = appToolsCheckText([authorLine], names)!;
  assert.equal(text, GOLDEN_TOOLS);
  assert.ok(text.length < 450, `${text.length} characters; it was ~1,800`);
  // A connector whose name is not on file reads by its id's first part, not the whole id.
  assert.match(appToolsCheckText([authorLine])!, /up to 41 sent whole: Claude_Browser up to 19 tools, connector 1a59c906 up to 8, /);
  // Past six sent whole, the biggest are named and the rest counted.
  const many: ToolsLine = { ...authorLine, servers: authorLine.servers.map((s) => ({ ...s, deferredByHost: false })) };
  assert.match(appToolsCheckText([many], names)!, /: up to 236 sent whole: [^.]*, 20 more servers\. /);
});

test("(c) the connectors' names come from the Desktop app's own session records, newest first; doctor reads them only for an id", () => {
  const home = mkdtempSync(join(tmpdir(), "cd-k6-names-"));
  try {
    const root = join(home, "Library", "Application Support", "Claude", "claude-code-sessions");
    const dir = join(root, "acct", "org");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "local_old.json"), JSON.stringify({ remoteMcpServersConfig: [{ uuid: "1a59c906-04da-521d-bda7-7f71b9f9e01c", name: "Old name", url: "https://example.invalid/mcp", tools: [] }] }));
    writeFileSync(join(dir, "local_new.json"), JSON.stringify({ remoteMcpServersConfig: [{ uuid: "1a59c906-04da-521d-bda7-7f71b9f9e01c", name: "Claude Docs", url: "https://example.invalid/mcp", tools: [] }, { uuid: 7 }] }));
    const old = Date.now() / 1000 - 3600;
    for (const [f, t] of [["local_old.json", old], ["local_new.json", old + 60]] as const) utimesSync(join(dir, f), t, t);
    assert.deepEqual([...appConnectorNames(home, [root])], [["1a59c906-04da-521d-bda7-7f71b9f9e01c", "Claude Docs"]]);
    assert.equal(appConnectorNames(home, [join(home, "none")]).size, 0);
    // doctor end to end: the ledger line and the app's record.
    const ledger = join(home, "tools.jsonl");
    writeFileSync(ledger, JSON.stringify({ ...authorLine, ts: Date.now() - HOUR, surface: "desktop" }) + "\n");
    const check = appToolsCheck(ledger, Date.now(), home)!;
    assert.equal(check.detail.replace(/session of \d{4}-\d\d-\d\d/, "session of 2026-12-02"), GOLDEN_TOOLS);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (d) limits
// ---------------------------------------------------------------------------

test("(d) limits: one clock on screen, local and said once; the pasted --report stays in UTC", () => {
  assert.equal(zoneName(NOW), "GMT+5:30");
  const silent = { at: Date.parse("2026-11-27T07:38:00Z"), pct: 73, resetsAt: Date.parse("2026-11-28T11:00:00Z"), fiveLast: 0, fiveRise: 149, current: false, estimate: 97, err: 1 };
  assert.equal(silentLine(silent, NOW), "No weekly reading after Nov 27 13:08 (73%); the 5-hour meter rose 149 points after it: about 97% (±1) by the reset, from the 5-hour exchange; an estimate.");
  assert.equal(silentLine(silent, NOW, false, true), "No weekly reading after Nov 27 07:38 UTC (73%); the 5-hour meter rose 149 points after it: about 97% (±1) by the reset, from the 5-hour exchange; an estimate.");
  const win = (start: string, end: string, current: boolean) => ({
    window: "seven_day", label: "Claude weekly", app: "claude" as const, start: Date.parse(start), resetsAt: Date.parse(end), current, readings: 10, firstReading: 0, lastReading: 0,
    pctUsed: current ? 100 : 73, pctMatched: 70, pctElsewhere: 0, stretches: 5, requests: 100, usd: 700, tokens: 1, usdPerPct: current ? 12.66 : 9.6, tokensPerPct: 1, relSe: 0.11,
    byEntrypoint: [], byModel: [], versions: [], ...(current ? {} : { silent }),
  });
  const r: LimitsReport = {
    days: 30, now: NOW, claudeLog: "x", claudeReadings: 20, codexReadings: 0, windows: [], fits: [], exchange: [], claudeWindows: ["seven_day"], claudeSources: { mod: 20 },
    resets: [win("2026-11-21T11:00:00Z", "2026-11-28T11:00:00Z", false), win("2026-11-28T11:00:00Z", "2026-12-05T11:00:00Z", true)],
    changes: [{ window: "seven_day", label: "Claude weekly", kind: "within", at: Date.parse("2026-11-30T10:55:00Z"), usdPerPctBefore: 7.79, usdPerPctAfter: 17.34, factor: 2.23, sigma: 4, versionsBefore: ["2.1.331"], versionsAfter: ["2.1.334"] }],
  } as unknown as LimitsReport;
  const text = renderLimits(r);
  assert.equal(text.split("\n")[0], "USAGE LIMITS (times are local, GMT+5:30)");
  assert.equal(text.slice(text.indexOf("Each weekly"), text.indexOf("`context-doctor limits --report`")), [
    "Each weekly (or longer) window, reset to reset: API-equivalent use per 1%",
    "─".repeat(60),
    "Claude weekly, 2026-11-21 to 2026-11-28: 73% used; $9.60 per 1% ±11%, 1 tokens per 1%",
    "  No weekly reading after Nov 27 13:08 (73%); the 5-hour meter rose 149 points after it: about 97% (±1) by the reset, from the 5-hour exchange; an estimate.",
    "Claude weekly, 2026-11-28 to 2026-12-05 (now): 100% used; $12.66 per 1% ±11%, 1 tokens per 1%",
    "",
    "What 1% buys moved:",
    "  Claude weekly, within the window, around 2026-11-30 16:25: 1% went from $7.79 to $17.34 of API-equivalent use (2.2x more use per 1%: the limit drains slower); Claude Code 2.1.331 before, 2.1.334 after.",
    "",
  ].join("\n"));
  assert.ok(!/UTC/.test(text), "no UTC on screen");
  // The block pasted into a bug report is read by others: UTC, as before.
  const report = renderLimitsReport(r);
  assert.match(report, /around 2026-11-30 10:55 UTC: 1% went/);
  assert.match(report, /No weekly reading after Nov 27 07:38 UTC \(73%\)/);
});

test("(d) the 5-hour exchange keeps the report's clock: local on screen, UTC in the pasted --report (audit 2026-12-08)", () => {
  // Measured last at 00:30 IST on Dec 8, which is still Dec 7 in UTC; first from Nov 17 01:30 IST (Nov 16 UTC).
  const e = {
    app: "claude", label: "Claude", short: "five_hour", long: "seven_day", windows: 40, fivePct: 2000, weekPct: 320, pct: 16, err: 0.3,
    since: Date.parse("2026-11-16T20:00:00Z"), lastMeasured: Date.parse("2026-12-07T19:00:00Z"), compared: 3, weeks: [], moves: [],
  };
  const weekly = { window: "seven_day", label: "Claude weekly", app: "claude", pct: 40, at: NOW - 60_000, resetsAt: NOW + 3 * 86_400_000, resetSince: false, readings: 20 };
  const r = { days: 30, now: NOW, claudeLog: "x", claudeReadings: 20, codexReadings: 0, windows: [weekly], fits: [], exchange: [e], resets: [], changes: [], claudeWindows: ["seven_day", "five_hour"], claudeSources: { mod: 20 } } as unknown as LimitsReport;
  assert.match(exchangeLine(e as Exchange), /about 6 a week; last measured Dec 8 \(no move from Nov 17 to then\)\.$/);
  assert.match(renderLimitsReport(r), /about 6 a week; last measured Dec 7 \(no move from Nov 16 to then\)\./);
});

// ---------------------------------------------------------------------------
// (e) the hook's cold-return offer and Claude Code's own 400k window
// ---------------------------------------------------------------------------

const T0 = Date.parse("2026-12-02T03:00:00Z");
const reply = (at: number, prompt: number, i: number, version = "2.1.334") => ({
  type: "assistant", timestamp: new Date(at).toISOString(), version,
  message: { id: `m${i}`, model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, cache_read_input_tokens: prompt - 5, cache_creation_input_tokens: 0, output_tokens: 10 } },
});
const ask = (at: number, version = "2.1.334", text = "next") => ({ type: "user", timestamp: new Date(at).toISOString(), version, message: { role: "user", content: text } });
/** An automatic compaction as 2.1.334 writes one at its own lower window (the author's: 368k, Dec 2 04:15 UTC). */
const lowerCompaction = (at: number, preTokens = 367_870, version = "2.1.334", extra: Record<string, unknown> = {}) => ({ type: "system", subtype: "compact_boundary", timestamp: new Date(at).toISOString(), version, content: "Conversation compacted", compactMetadata: { trigger: "auto", preTokens, ...extra } });

function transcript(rows: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "cd-k6-cold-"));
  const p = join(dir, "s.jsonl");
  // Padded: the hook skips a transcript too small to hold a large context without reading it.
  writeFileSync(p, [ask(T0 - 1000, "2.1.334", "x".repeat(300_000)), ...rows].map((l) => JSON.stringify(l)).join("\n"));
  return p;
}

function runHook(home: string, input: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cliPath, "hook"], { env: { ...sandboxEnv(home), CONTEXT_DOCTOR_HOOK_STATE: join(home, "state.json") } }, (err, out) => (err ? reject(err) : resolve(out)));
    child.stdin!.end(JSON.stringify(input));
  });
}

test("(e) a session Claude Code put on its 400k window: it compacts there; one it kept at 1M (long when 2.1.334 came) still gets the offer", async () => {
  const home = mkdtempSync(join(tmpdir(), "cd-k6-hook-"));
  // On its lower window: compacted at 368k on 2.1.334, then back near 400k and away past the cache.
  const lower = transcript([reply(T0, 360_000, 0), lowerCompaction(T0 + 60_000), ask(T0 + 61_000), reply(T0 + 2 * 60_000, 410_000, 1)]);
  const c = detectColdResume(lower, T0 + 3 * HOUR)!;
  assert.equal(c.claudeWindow, 400_000);
  assert.equal(autoCompactsAt(c.model, home, {}, c.claudeWindow), 400_000);
  assert.equal((await runHook(home, { session_id: "lower", transcript_path: lower, hook_event_name: "UserPromptSubmit" })).trim(), "", "Claude Code compacts this prompt itself: no offer");
  // The same session with that compaction on 2.1.333 (its window was 1M then): the offer, as before K6.
  const older = transcript([reply(T0, 360_000, 0), lowerCompaction(T0 + 60_000, 367_870, "2.1.333"), ask(T0 + 61_000), reply(T0 + 2 * 60_000, 410_000, 1)]);
  assert.match(await runHook(home, { session_id: "older", transcript_path: older, hook_event_name: "UserPromptSubmit" }), /longer than the prompt cache lasts/);
  // The author's 1ada46f2: 860k on Opus 5.5, back cold on 2.1.334, sent whole at 869k: the offer stands.
  const kept = transcript([reply(T0, 860_000, 0, "2.1.331"), ask(T0 + 2 * HOUR)]);
  const k = detectColdResume(kept, T0 + 3 * HOUR)!;
  assert.equal(k.claudeWindow, undefined);
  assert.equal(autoCompactsAt(k.model, home, {}, k.claudeWindow), 1_000_000);
  assert.match(await runHook(home, { session_id: "kept", transcript_path: kept, hook_event_name: "UserPromptSubmit" }), /longer than the prompt cache lasts/);
  // Not the lower window: a compaction written ahead (precomputed), one near 1M, one on 2.1.333, a manual one.
  for (const row of [lowerCompaction(T0 + 60_000, 367_870, "2.1.334", { precomputed: true }), lowerCompaction(T0 + 60_000, 965_000), lowerCompaction(T0 + 60_000, 367_870, "2.1.333"), { ...lowerCompaction(T0 + 60_000), compactMetadata: { trigger: "manual", preTokens: 367_870 } }]) {
    const p = transcript([reply(T0, 360_000, 0), row, ask(T0 + 61_000), reply(T0 + 2 * 60_000, 410_000, 1)]);
    assert.equal(detectColdResume(p, T0 + 3 * HOUR)!.claudeWindow, undefined, JSON.stringify(row));
  }
  // A window set wins over Claude Code's own, as before.
  assert.equal(autoCompactsAt("claude-opus-5-5", home, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" }, 400_000), 300_000);
  rmSync(home, { recursive: true, force: true });
});
