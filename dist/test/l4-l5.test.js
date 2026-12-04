/**
 * L4: count deferred tools, not servers. Claude Code keeps most of a server's
 * tools behind tool search one by one and sends a few whole (the author's
 * Dec 4 Desktop session: claude-artifacts 7 of 41, Claude Docs 3 of 8), and
 * the mod called a server deferred only when every tool was. The mod now
 * records per server the tools kept behind tool search and the ones it moved;
 * `doctor` names the tools sent whole by count, most first; a line from an
 * older plugin is filled in from the session's own transcript; and the
 * desktop-tools-defer lever prices only the tools still sent whole.
 *
 * L5: Claude Code 2.1.334's third idle-compaction notice, "Compacted because
 * the prompt cache expired, using a summary written earlier", is Claude
 * Code's own compaction: counted as one, and the return is not offered
 * `/compact`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appToolsCheckText, appToolsVerdict, cleanServers, transcriptDeferred, verdictLines, wholeTools, withTranscriptCounts } from "../apptools.js";
import { noteDescribe, seenServers } from "../mod/logic.js";
import { appToolsCheck } from "../doctor.js";
import { planFixes } from "../fix.js";
import { coldResumeEvents, detectColdResume, idleCompactionSeen, isIdleCompactNotice, IDLE_COMPACT_EXPIRED_NOTICE } from "../coldresume.js";
import { clearScanMemo } from "../scan.js";
import { withSandboxHome } from "./sandbox.js";
const HOUR = 3_600_000;
const iso = (t) => new Date(t).toISOString();
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
async function inHome(fn) {
    const home = mkdtempSync(join(tmpdir(), "cd-l45-"));
    const saved = process.env.CONTEXT_DOCTOR_CACHE_DIR;
    process.env.CONTEXT_DOCTOR_CACHE_DIR = join(home, ".cache-cd");
    clearScanMemo();
    try {
        return await withSandboxHome(home, () => fn(home));
    }
    finally {
        if (saved === undefined)
            delete process.env.CONTEXT_DOCTOR_CACHE_DIR;
        else
            process.env.CONTEXT_DOCTOR_CACHE_DIR = saved;
        clearScanMemo();
        rmSync(home, { recursive: true, force: true });
    }
}
// ---------------------------------------------------------------------------
// L4
// ---------------------------------------------------------------------------
/** The author's Desktop session of Dec 4 (e1ac47f4), per server: transport, tools, and of them behind tool search (its transcript). */
const AUTHOR = [
    ["1a59c906-04da-521d-bda7-7f71b9f9e01c", "sdk", 8, 5], ["29882e05-23cb-5f75-9c2d-95ba70d8644d", "sdk", 11, 11], ["319d3517-64fd-474d-9757-3d5702a56704", "sdk", 15, 15],
    ["35e401a7-8a6f-4fb6-9e76-6e192f72c98f", "sdk", 31, 31], ["763c959a-a4db-4f5d-b471-a5dd404e752e", "sdk", 2, 2], ["7a9fad4d-da65-586f-98d6-b143a5d6d9f8", "sdk", 5, 5],
    ["9e5e28ca-9292-4519-96fc-66727af5374e", "sdk", 30, 30], ["Claude_Browser", "sdk", 19, 0], ["ccd_connectors", "sdk", 3, 3], ["ccd_directory", "sdk", 2, 2],
    ["ccd_host", "sdk", 6, 6], ["ccd_pr", "sdk", 5, 5], ["ccd_session", "sdk", 7, 2], ["ccd_session_mgmt", "sdk", 20, 20], ["ccd_settings", "sdk", 2, 2],
    ["ccd_sidebar", "sdk", 13, 13], ["ccd_view", "sdk", 4, 4], ["ccd_window", "sdk", 4, 4], ["claude-artifacts", "http", 41, 34], ["claude-in-chrome", "sdk", 20, 20],
    ["context-doctor", "sdk", 6, 6], ["easel", "http", 1, 1], ["mcp-registry", "sdk", 3, 3], ["plugin_context-doctor_context-doctor", "stdio", 6, 6],
    ["scheduled-tasks", "sdk", 6, 6], ["terminal", "sdk", 5, 4], ["visualize", "sdk", 2, 0],
];
const TS = Date.parse("2026-12-04T18:39:43Z");
/** As a plugin with L4 records it: counts and flags. */
const counted = { ts: TS, sid: "e1ac47f4", surface: "desktop", servers: AUTHOR.map(([server, type, tools, deferred]) => ({ server, type, tools, deferred, moved: 0, deferredByHost: deferred === tools, movedByUs: false })) };
/** As 0.55.0 recorded it: the flags only. */
const flagsOnly = { ...counted, servers: AUTHOR.map(([server, type, tools, deferred]) => ({ server, type, tools, deferredByHost: deferred === tools, movedByUs: false })) };
const NAMES = new Map([["1a59c906-04da-521d-bda7-7f71b9f9e01c", "Claude Docs"]]);
const GOLDEN = "your Desktop session of 2026-12-04 handed context-doctor's mod 277 tools from 27 MCP servers: 240 behind tool search already, 37 sent whole: Claude_Browser 19 of 19 tools, claude-artifacts 7 of 41, ccd_session 5 of 7, Claude Docs 3 of 8, visualize 2 of 2, terminal 1 of 5. context-doctor fix --apply desktop-tools-defer would move 27 of them, from Claude_Browser, ccd_session, visualize and terminal (it reaches them)";
test("L4 mod: a partly deferred server keeps its counts, tool by tool; the flags stay as they were", () => {
    const seen = new Map();
    const d = (tool, deferred, type = "http") => noteDescribe(seen, { tool, description: "x", mcpServer: { type }, ...(deferred ? { isDeferred: true } : {}) }, false);
    for (let i = 0; i < 41; i++)
        d(`mcp__claude-artifacts__t${i}`, i >= 7);
    // A deferred tool's loaded description, once tool search found it: not a second tool.
    d("mcp__claude-artifacts__t30", false);
    d("mcp__Claude_Browser__navigate", false, "sdk");
    noteDescribe(seen, { tool: "mcp__visualize__show_widget", description: "x", mcpServer: { type: "sdk" } }, true);
    assert.deepEqual(seenServers(seen), [
        { server: "Claude_Browser", type: "sdk", tools: 1, deferred: 0, moved: 0, deferredByHost: false, movedByUs: false },
        { server: "claude-artifacts", type: "http", tools: 41, deferred: 34, moved: 0, deferredByHost: false, movedByUs: false },
        { server: "visualize", type: "sdk", tools: 1, deferred: 0, moved: 1, deferredByHost: false, movedByUs: true },
    ]);
    // The CLI keeps the counts when they add up, and reads a line without them as an older plugin's.
    assert.deepEqual(cleanServers([{ server: "a", type: "sdk", tools: 41, deferred: 34, moved: 0 }])[0], { server: "a", type: "sdk", tools: 41, deferred: 34, moved: 0, deferredByHost: false, movedByUs: false });
    assert.equal(cleanServers([{ server: "a", type: "sdk", tools: 4, deferred: 3, moved: 2 }])[0].deferred, undefined, "more counted than there are");
    assert.equal(cleanServers([{ server: "a", type: "sdk", tools: 4, deferred: 3 }])[0].deferred, undefined, "one count alone");
    assert.deepEqual(wholeTools({ server: "a", type: "sdk", tools: 41, deferred: 34, moved: 0, deferredByHost: false, movedByUs: false }), { whole: 7, known: true });
    assert.deepEqual(wholeTools({ server: "a", type: "sdk", tools: 41, deferredByHost: false, movedByUs: false }), { whole: 41, known: false });
    assert.deepEqual(wholeTools({ server: "a", type: "sdk", tools: 41, deferredByHost: true, movedByUs: false }), { whole: 0, known: true });
});
test("L4 doctor: the author's Desktop session names tools sent whole by count, most first; claude-artifacts no longer leads as 41", () => {
    const text = appToolsCheckText([counted], NAMES);
    assert.equal(text, GOLDEN);
    assert.ok(!/claude-artifacts[^,]*41 tools/.test(text) && !/sent whole: claude-artifacts/.test(text), text);
    assert.ok(text.length < 450, `${text.length} characters`);
    // Before L4 it read: "6 sent whole: claude-artifacts (41 tools), Claude_Browser (19), Claude Docs (8), ccd_session (7), terminal (5), visualize (2)".
    // The flags alone (0.55.0, no transcript): each server not all deferred is an upper bound, said so.
    assert.match(appToolsCheckText([flagsOnly], NAMES), /: 195 behind tool search already, up to 82 sent whole: claude-artifacts up to 41 tools, Claude_Browser up to 19, Claude Docs up to 8, ccd_session up to 7, terminal up to 5, visualize up to 2\. .* would move up to 33 of them,/);
});
test("L4: a flags-only line is filled in from the session's transcript (surfaced tools are sent whole); doctor end to end", async () => {
    await inHome((home) => {
        const projects = join(home, ".claude", "projects");
        mkdirSync(join(projects, "-Users-me-tech"), { recursive: true });
        const names = (server, n, from = 0) => Array.from({ length: n }, (_, i) => `mcp__${server}__t${from + i}`);
        const rows = [];
        // The first announcement: every deferred tool but claude-artifacts', and one more of terminal's that goes again below.
        const first = AUTHOR.filter(([s]) => s !== "claude-artifacts").flatMap(([s, , , deferred]) => names(s, deferred));
        rows.push({ type: "attachment", timestamp: iso(TS - 2 * HOUR), attachment: { type: "deferred_tools_delta", addedNames: [...first, "mcp__terminal__gone", "ToolSearch"], removedNames: [] } });
        // A compaction re-announces them: the same names again.
        rows.push({ type: "system", subtype: "compact_boundary", timestamp: iso(TS - HOUR), compactMetadata: { trigger: "auto", preTokens: 367_870 } });
        rows.push({ type: "attachment", timestamp: iso(TS - HOUR), attachment: { type: "deferred_tools_delta", addedNames: first, removedNames: [] } });
        // claude-artifacts connects: 41 announced, 7 of them surfaced (their definitions sent whole).
        const artifacts = names("claude-artifacts", 41);
        rows.push({ type: "attachment", timestamp: iso(TS), attachment: { type: "deferred_tools_delta", addedNames: artifacts, removedNames: ["mcp__terminal__gone", "ArtifactData"], surfacedNames: artifacts.slice(0, 7) } });
        writeFileSync(join(projects, "-Users-me-tech", "e1ac47f4.jsonl"), jsonl(rows));
        const got = transcriptDeferred(join(projects, "-Users-me-tech", "e1ac47f4.jsonl"));
        assert.equal(got.get("claude-artifacts"), 34);
        assert.equal(got.get("terminal"), 4);
        assert.equal(got.get("Claude_Browser"), undefined);
        const filled = withTranscriptCounts([flagsOnly], projects);
        assert.equal(appToolsCheckText(filled, NAMES), GOLDEN);
        // A line with counts, or a session with no transcript here: left as it is.
        assert.equal(withTranscriptCounts([counted], projects)[0], counted);
        assert.equal(withTranscriptCounts([{ ...flagsOnly, sid: "other" }], projects)[0].servers[0].deferred, undefined);
        // doctor, end to end: the 0.55.0 ledger line and the transcript.
        const ledger = join(home, "tools.jsonl");
        writeFileSync(ledger, JSON.stringify({ ...flagsOnly, ts: Date.now() - HOUR }) + "\n");
        const check = appToolsCheck(ledger, Date.now(), home);
        assert.equal(check.detail.replace(/session of \d{4}-\d\d-\d\d/, "session of 2026-12-04"), GOLDEN.replace("Claude Docs", "connector 1a59c906"));
    });
});
test("L4 fix: desktop-tools-defer prices only the tools still sent whole and names them by count", () => {
    const server = (name, tools, tokens, unusedUsd) => ({ name, tools, tokens, starts: 100, calledStarts: 2, usd: unusedUsd * 1.25, unusedUsd });
    const inputs = {
        days: 30, billedUsd: 500,
        // The starts sent ccd_session's 7 tools whole; the newest Desktop session sends 5 of them.
        desktopTools: { days: 30, servers: [server("Claude_Browser", 19, 8_000, 50), server("ccd_session", 7, 2_800, 21), server("terminal", 1, 462, 4)] },
        appToolsSeen: [counted],
    };
    const f = planFixes(inputs).find((x) => x.id === "desktop-tools-defer");
    assert.equal(f.state, "available");
    assert.ok(Math.abs(f.savedUsd - (50 + (21 * 5) / 7 + 4)) < 1e-9, String(f.savedUsd));
    assert.match(f.basis, /Claude_Browser 19 tools \(~8k tokens\), called in 2 of 100 starts; ccd_session 5 tools \(~2k tokens\), called in 2 of 100 starts; terminal 1 tool \(~462 tokens\)/);
    assert.deepEqual(f.detail, ["Seen in your Desktop session of 2026-12-04: Claude Code sends 19 of Claude_Browser's 19 tools, 5 of ccd_session's 7 and 1 of terminal's 5 whole (in-process sdk servers), and tells context-doctor's mod which server each tool is from, so this setting reaches them."]);
    // Every one of a server's tools behind tool search now: withdrawn for it, as before.
    const allDeferred = { ...counted, servers: counted.servers.map((s) => (s.server === "ccd_session" ? { ...s, deferred: 7, deferredByHost: true } : s)) };
    const g = planFixes({ ...inputs, appToolsSeen: [allDeferred] }).find((x) => x.id === "desktop-tools-defer");
    assert.equal(g.value, "Claude_Browser,terminal");
    assert.ok(Math.abs(g.savedUsd - 54) < 1e-9, String(g.savedUsd));
    // The verdict: a server with some tools whole reaches; one with none is Claude Code's already.
    const v = appToolsVerdict([allDeferred], ["Claude_Browser", "ccd_session", "terminal"]);
    assert.deepEqual([v.reach.map((s) => s.server), v.hostDefers.map((s) => s.server)], [["Claude_Browser", "terminal"], ["ccd_session"]]);
    assert.match(verdictLines(v)[1], /^Claude Code already keeps ccd_session behind tool search/);
});
// ---------------------------------------------------------------------------
// L5
// ---------------------------------------------------------------------------
test("L5: 2.1.334's third idle notice is Claude Code's own compaction: counted, and the return is not offered /compact", async () => {
    assert.equal(IDLE_COMPACT_EXPIRED_NOTICE, "Compacted because the prompt cache expired, using a summary written earlier");
    assert.ok(isIdleCompactNotice({ type: "system", content: `${IDLE_COMPACT_EXPIRED_NOTICE} · turn off with "idleCompaction": false in settings.json` }));
    await inHome((home) => {
        const t0 = Date.now() - 10 * HOUR;
        let n = 0;
        const reply = (at, total, write = 1000) => ({
            type: "assistant", uuid: `a-${++n}`, timestamp: iso(at), version: "2.1.334", entrypoint: "claude-desktop",
            message: { id: `msg_${n}`, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 2, cache_read_input_tokens: total - 2 - write, cache_creation_input_tokens: write, cache_creation: { ephemeral_1h_input_tokens: write, ephemeral_5m_input_tokens: 0 }, output_tokens: 50 } },
        });
        const dir = join(home, ".claude", "projects", "-work-app");
        mkdirSync(dir, { recursive: true });
        const write = (name, rows) => { const p = join(dir, `${name}.jsonl`); writeFileSync(p, jsonl(rows)); return p; };
        const start = [{ type: "user", uuid: "u0", timestamp: iso(t0 - 1000), message: { role: "user", content: "go" } }, reply(t0, 300_000)];
        const notice = { type: "system", subtype: "informational", level: "notice", timestamp: iso(t0 + 2 * HOUR), version: "2.1.334", content: `${IDLE_COMPACT_EXPIRED_NOTICE} · turn off with "idleCompaction": false in settings.json` };
        // The hook, at the return: the notice after the last reply says it was compacted, so no /compact offer.
        const waiting = write("waiting", [...start, notice]);
        assert.equal(detectColdResume(waiting, t0 + 2 * HOUR + 1000), undefined);
        assert.ok(detectColdResume(write("cold", start), t0 + 2 * HOUR + 1000), "without it, the same return is cold");
        // The reports: a precomputed boundary, the notice, the small context after it.
        const boundary = { type: "system", subtype: "compact_boundary", uuid: "b1", timestamp: iso(t0 + 2 * HOUR - 10), version: "2.1.334", compactMetadata: { trigger: "auto", preTokens: 300_000, precomputed: true } };
        const done = write("done", [...start, boundary, notice, reply(t0 + 2 * HOUR + 5000, 30_000, 29_000)]);
        assert.deepEqual(idleCompactionSeen([done], 0), { missed: 0, compacted: 1 }, "counted as Claude Code's idle compaction");
        assert.equal(coldResumeEvents(done).length, 0, "no cold return to offer /compact on");
    });
});
