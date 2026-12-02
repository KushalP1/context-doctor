/**
 * A session that continues another, and Claude Code's own figure counted
 * once (ROADMAP K2).
 *
 * The shape of the author's pair: Claude Code carried a conversation into a
 * new session, whose transcript starts with a copy of the old one's last
 * rows (the same row and message ids) and whose `cost-state` keeps the old
 * one's `startTime` and starts from its total. Compared on its own, the new
 * session held the old one's whole cost a second time. Beside it: the same
 * pair with a record that started afresh (unchanged), and two sessions run
 * side by side that share a start by chance (not a continuation).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodeSession, claudeSpend, renderSpend, spendReport } from "../spend.js";
import { compareSessions, continuedSessions, gapText, renderSessionComparison, suggestionsInGap } from "../ccost.js";
import { claudeCodeCostCheck } from "../doctor.js";
import { clearScanMemo } from "../scan.js";
import { requestCost } from "../pricing.js";
import { withSandboxHome } from "./sandbox.js";
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);
const NOW = Date.UTC(2026, 10, 12, 12, 0, 0);
const T0 = NOW - 3 * 3_600_000;
const MIN = 60_000;
const A = "a2000000-0000-4000-8000-0000000000aa";
const B = "b2000000-0000-4000-8000-0000000000bb";
const C = "c2000000-0000-4000-8000-0000000000cc";
const iso = (t) => new Date(t).toISOString();
// A's replies: 100k input, 1k output on Opus 5.5 ($4 / $20 per M): $0.42 each, mid-turn.
const EACH = (100_000 * 4 + 1000 * 20) / 1e6;
const USAGE = { input_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1000 };
// B's own: short turns read from the cache, each one a prompt suggestion could follow (sidecost.ts).
const TURN = { input_tokens: 2000, cache_read_input_tokens: 3_000_000, cache_creation_input_tokens: 0, output_tokens: 1000 };
const TURN_USD = requestCost("claude-opus-5-5", TURN, T0).totalUsd;
const reply = (sid, id, at, usage = USAGE, stop = "tool_use") => ({ type: "assistant", uuid: `u-${id}`, sessionId: sid, timestamp: iso(at), version: "2.1.331", entrypoint: "claude-desktop", message: { id: `msg_${id}`, model: "claude-opus-5-5", role: "assistant", stop_reason: stop, content: [{ type: "text", text: "ok" }], usage } });
/** Claude Code's record after `n` of A's replies and `m` of B's own short turns. */
const costState = (sid, start, n, m = 0) => ({
    type: "cost-state", sessionId: sid, totalCostUSD: n * EACH + m * TURN_USD, startTime: start,
    modelUsage: { "claude-opus-5-5": { inputTokens: n * 100_000 + m * 2000, outputTokens: (n + m) * 1000, cacheReadInputTokens: m * 3_000_000, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: n * EACH + m * TURN_USD } },
    hasUnknownModelCost: false,
});
function write(home, sid, rows, mtime) {
    const dir = join(home, ".claude", "projects", "-work-app");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${sid}.jsonl`);
    writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    utimesSync(path, mtime / 1000, mtime / 1000);
    return path;
}
/**
 * Session A: three replies, its record (3 x $0.42). Session B, by `bStart`:
 * a copy of A's last two replies, then two short turns of its own after A's
 * record ended, a record after each (by default A's start, its total
 * carried).
 */
function writePair(home, bStart = T0 - 500) {
    const carried = bStart === T0 - 500 ? 3 : 0;
    const a = write(home, A, [
        { type: "custom-title", customTitle: "Billing rewrite", sessionId: A },
        { type: "user", uuid: "u-a0", sessionId: A, timestamp: iso(T0), message: { role: "user", content: "go" } },
        reply(A, "a1", T0 + MIN), reply(A, "a2", T0 + 2 * MIN), reply(A, "a3", T0 + 3 * MIN),
        costState(A, T0 - 500, 3),
        { type: "custom-title", customTitle: "Billing rewrite", sessionId: A },
    ], T0 + 4 * MIN);
    const b = write(home, B, [
        { ...reply(A, "a2", T0 + 2 * MIN), sessionId: B }, { ...reply(A, "a3", T0 + 3 * MIN), sessionId: B },
        { type: "user", uuid: "u-b0", sessionId: B, timestamp: iso(T0 + 10 * MIN), message: { role: "user", content: "carry on" } },
        reply(B, "b1", T0 + 11 * MIN, TURN, "end_turn"),
        costState(B, bStart, carried, 1),
        reply(B, "b2", T0 + 12 * MIN, TURN, "end_turn"),
        costState(B, bStart, carried, 2),
    ], T0 + 13 * MIN);
    return { a, b };
}
async function inHome(fn) {
    const home = mkdtempSync(join(tmpdir(), "cd-ccont-"));
    const real = Date.now;
    const saved = process.env.CONTEXT_DOCTOR_CACHE_DIR;
    process.env.CONTEXT_DOCTOR_CACHE_DIR = join(home, ".cache-cd");
    Date.now = () => NOW;
    clearScanMemo();
    try {
        return await withSandboxHome(home, () => fn(home));
    }
    finally {
        Date.now = real;
        if (saved === undefined)
            delete process.env.CONTEXT_DOCTOR_CACHE_DIR;
        else
            process.env.CONTEXT_DOCTOR_CACHE_DIR = saved;
        clearScanMemo();
        rmSync(home, { recursive: true, force: true });
    }
}
test("a session that continues another with the same start: the carried total is left out, and said", async () => {
    await inHome((home) => {
        const { a, b } = writePair(home);
        const own = 2 * TURN_USD;
        // Spend counts the copied replies once, in whichever transcript it reads first: both orders give the same comparison.
        for (const order of [[a, b], [b, a]]) {
            const gaps = compareSessions(order, claudeSpend(0, Infinity, order));
            const ga = gaps.find((g) => g.session === A), gb = gaps.find((g) => g.session === B);
            near(ga.ccUsd, 3 * EACH, "A: Claude Code's");
            near(ga.ourUsd, 3 * EACH, "A: ours, the copies counted for it");
            assert.equal(ga.continued, undefined);
            near(gb.ccUsd, own, "B: Claude Code's, A's total left out");
            near(gb.ourUsd, own, "B: ours, its own two turns");
            assert.deepEqual(gb.continued, { session: A, title: "Billing rewrite", usd: 3 * EACH });
            assert.equal(gb.from, T0 + 3 * MIN + 1, "from just after A's record ends");
            assert.equal(gb.models[0].cc.input, 4000, "B: its model line less A's");
            // Prompt suggestions (fix's estimate): B's two turn ends, and no input beyond ours left for one. A's carried input made room for both.
            const s = suggestionsInGap(gaps);
            assert.equal(s.turnEnds, 2);
            assert.equal(s.n, 0);
        }
        const all = compareSessions([a, b], claudeSpend(0, Infinity, [a, b]));
        assert.match(gapText(all).join("\n"), /Session b2000000 continued from "Billing rewrite" \(a2000000\): Claude Code's figure for it started at that session's \$1\.26, left out here so it is not counted twice/);
        // spend and doctor: A's total once.
        const total = 3 * EACH + own, shown = `\\$${total.toFixed(2).replace(".", "\\.")}`;
        const r = spendReport(30, { claudePaths: [a, b], progress: false, now: NOW });
        near(r.claudeCode.ccUsd, total, "spend: Claude Code's");
        near(r.claudeCode.ourUsd, total, "spend: ours");
        assert.match(renderSpend(r), new RegExp(`2 sessions wholly in the window: ${shown}; ours ${shown} \\(\\+0\\.0%\\)[\\s\\S]*continued from "Billing rewrite"`));
        const c = claudeCodeCostCheck(30, NOW);
        assert.equal(c.status, "ok", c.detail);
        assert.match(c.detail, new RegExp(`^${shown} against Claude Code's ${shown} \\(\\+0\\.0%\\) on 2 sessions .*; 2 within 2%\\. Session b2000000 continued from "Billing rewrite" \\(a2000000\\)`));
        // `session` on B alone finds A beside it.
        const lines = renderSessionComparison(claudeCodeSession(b));
        assert.match(lines[0], new RegExp(`Claude Code's own figure for this session: \\$${own.toFixed(2).replace(".", "\\.")}; ours \\$${own.toFixed(2).replace(".", "\\.")} \\(\\+0\\.0%\\)`));
        assert.match(lines.join("\n"), /continued from "Billing rewrite"/);
        // And on A, nothing changes.
        assert.match(renderSessionComparison(claudeCodeSession(a))[0], /\$1\.26; ours \$1\.26/);
    });
});
test("the same pair with a record that started afresh: unchanged, nothing left out", async () => {
    await inHome((home) => {
        const { a, b } = writePair(home, T0 + 10 * MIN);
        const gaps = compareSessions([a, b], claudeSpend(0, Infinity, [a, b]));
        const gb = gaps.find((g) => g.session === B);
        assert.equal(gb.continued, undefined);
        near(gb.ccUsd, 2 * TURN_USD, "B: its own record");
        near(gb.ourUsd, 2 * TURN_USD, "B: from its record's start");
        assert.ok(!gapText(gaps).join("\n").includes("continued from"));
    });
});
test("two sessions run side by side that share a start: neither continues the other", async () => {
    await inHome((home) => {
        const a = write(home, A, [reply(A, "a1", T0 + MIN), reply(A, "a2", T0 + 2 * MIN), costState(A, T0 - 500, 2)], T0 + 3 * MIN);
        // C's own replies run while A's do, and its own total (3 replies) is above A's by chance.
        const c = write(home, C, [reply(C, "c1", T0 + MIN), reply(C, "c2", T0 + 2 * MIN), reply(C, "c3", T0 + 4 * MIN), costState(C, T0 - 500, 3)], T0 + 5 * MIN);
        const gaps = compareSessions([a, c], claudeSpend(0, Infinity, [a, c]));
        assert.ok(gaps.every((g) => !g.continued));
        near(gaps.find((g) => g.session === C).ccUsd, 3 * EACH, "C: its whole total");
        assert.equal(claudeCodeSession(c).continued, undefined);
    });
});
test("continuedSessions: the latest link of a chain, equal totals ordered by when the record ended, other starts apart", () => {
    const m = continuedSessions([
        { session: "x", start: 1, first: 1, last: 5, to: 10 },
        { session: "y", start: 1, first: 5, last: 8, to: 20 },
        { session: "z", start: 1, first: 8, last: 9, to: 30 },
        { session: "w", start: 2, first: 9, last: 9, to: 40 },
        { session: "p", start: 3, first: 4, last: 4, to: 50 },
        { session: "q", start: 3, first: 4, last: 4, to: 60 },
    ]);
    assert.deepEqual(Object.fromEntries(m), { y: "x", z: "y", q: "p" });
    // A reply of its own before the other's record ended: side by side, not continued.
    assert.deepEqual(Object.fromEntries(continuedSessions([{ session: "x", start: 1, first: 1, last: 5, to: 10 }, { session: "y", start: 1, first: 6, last: 8, to: 20 }], (later) => later === "y")), {});
});
