/** overhead's starts: each session's and subagent's first request, per entrypoint and subagent type, priced across the period; and fix's mcp-defer and desktop-tools-defer levers. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deferrableApp, deferrableConfigured, entrypointName, measureStarts, mcpServerOf, renderStarts, sessionHosts } from "../starts.js";
import { applyFix, fixOverrides, overlaps, parseFixIds, planFixes, readFixRecords, renderFixPlan, undoFixes } from "../fix.js";
import { tokensForLength } from "../tokens.js";
process.env.CONTEXT_DOCTOR_CACHE_DIR = mkdtempSync(join(tmpdir(), "cd-starts-cache-"));
const near = (a, b, what = "") => assert.ok(Math.abs(a - b) < 1e-9, `${what} ${a} vs ${b}`);
const OPUS = "claude-opus-5-5"; // $4 in, $0.20 cache read; writes 1.25x (5 minutes), 2x (1 hour)
const t0 = Date.now() - 2 * 86_400_000;
const iso = (at) => new Date(at).toISOString();
let n = 0;
function reply(at, u, extra = {}) {
    const id = `msg_st${n++}`;
    const w1 = u.write1h ?? 0, w5 = u.write5m ?? 0;
    return JSON.stringify({
        type: "assistant", uuid: `u-${id}`, timestamp: iso(at), ...extra,
        message: { id, model: OPUS, content: [{ type: "text", text: "ok" }], usage: { input_tokens: u.input ?? 0, cache_read_input_tokens: u.read ?? 0, cache_creation_input_tokens: w1 + w5, output_tokens: 20, cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1 } } },
    });
}
const user = (text, extra = {}) => JSON.stringify({ type: "user", uuid: `q${n++}`, timestamp: iso(t0), message: { role: "user", content: text }, ...extra });
const tool = (name, chars, deferred = false) => ({ name, description: "d".repeat(chars), input_schema: { type: "object" }, ...(deferred ? { defer_loading: true } : {}) });
const shape = (tools, extra = {}) => JSON.stringify({ type: "api-request-shape", timestamp: iso(t0), shape: { system: [{ type: "text", text: "s".repeat(1000) }], tools }, ...extra });
const tokensOf = (t) => tokensForLength(JSON.stringify(t).length, false, "claude-opus-5");
const BASH = tool("Bash", 3000);
const BROWSER = tool("mcp__Claude_Browser__navigate", 8000);
const MINE = tool("mcp__mine__do", 4000);
const LATER = tool("mcp__later__x", 5000, true);
const FETCH = tool("WebFetch", 2000); // announced as deferred: not sent whole
function fixture() {
    const home = mkdtempSync(join(tmpdir(), "cd-starts-"));
    const proj = join(home, ".claude", "projects", "-work-app");
    mkdirSync(proj, { recursive: true });
    const cwd = join(home, "work", "app");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ numStartups: 3, mcpServers: { mine: { command: "mine-server", alwaysLoad: true } }, projects: { [resolve(cwd)]: { mcpServers: { proj: { command: "proj-server" } } } } }, null, 2));
    const write = (name, rows) => {
        const p = join(proj, name);
        writeFileSync(p, rows.join("\n") + "\n");
        return p;
    };
    // The Desktop app: a 70k start (the API's count, less "hi"), written at 1 hour, then read.
    const desktop = write("desk.jsonl", [
        JSON.stringify({ type: "attachment", entrypoint: "claude-desktop", timestamp: iso(t0), attachment: { type: "deferred_tools_delta", addedNames: ["WebFetch"] } }),
        user("hi", { entrypoint: "claude-desktop" }),
        JSON.stringify({ type: "api-request", querySource: "sdk", timestamp: iso(t0) }),
        shape([BASH, BROWSER, MINE, LATER, FETCH]),
        reply(t0, { input: 1, write1h: 70_000 }),
        reply(t0 + 60_000, { input: 1, read: 70_500, write1h: 100 }),
    ]);
    // The terminal: a 13k start.
    const terminal = write("term.jsonl", [user("hi", { entrypoint: "cli" }), reply(t0, { input: 1, write1h: 13_000 })]);
    // claude -p: an SDK entrypoint of its own.
    const sdk = write("sdk.jsonl", [user("hi", { entrypoint: "sdk-cli" }), reply(t0, { input: 1, write1h: 20_000 })]);
    // The Desktop session's subagents: one typed by its meta file, one by its first request's query source.
    const subs = join(proj, "desk", "subagents");
    mkdirSync(subs, { recursive: true });
    writeFileSync(join(subs, "agent-a1.meta.json"), JSON.stringify({ agentType: "general-purpose" }));
    writeFileSync(join(subs, "agent-a1.jsonl"), [
        user("do the task", { isSidechain: true, entrypoint: "claude-desktop" }),
        JSON.stringify({ type: "api-request", querySource: "agent:builtin:general-purpose", timestamp: iso(t0), isSidechain: true }),
        shape([BASH, BROWSER, MINE], { isSidechain: true }),
        reply(t0, { input: 4, write5m: 52_000 }, { isSidechain: true }),
        reply(t0 + 10_000, { input: 1, read: 52_000, write5m: 500 }, { isSidechain: true }),
    ].join("\n") + "\n");
    writeFileSync(join(subs, "agent-a2.jsonl"), [
        user("look around", { isSidechain: true }),
        JSON.stringify({ type: "api-request", querySource: "agent:builtin:Explore", timestamp: iso(t0), isSidechain: true }),
        reply(t0, { input: 4, write5m: 30_000 }, { isSidechain: true }),
    ].join("\n") + "\n");
    return { home, cwd, paths: [desktop, terminal, sdk] };
}
test("names: entrypoints as people call them, MCP servers from tool names", () => {
    assert.equal(entrypointName("claude-desktop"), "Desktop app");
    assert.equal(entrypointName("cli"), "terminal");
    assert.equal(entrypointName("sdk-cli"), "claude -p / SDK");
    assert.equal(mcpServerOf("mcp__Claude_Browser__navigate"), "Claude_Browser");
    assert.equal(mcpServerOf("mcp__1a59c906-04da__batch"), "1a59c906-04da");
    assert.equal(mcpServerOf("Bash"), undefined);
});
test("starts: per entrypoint and subagent type, the API's count less the first message, priced on every step that re-read it", () => {
    const { home, cwd, paths } = fixture();
    const r = measureStarts({ days: 30, paths, home, cwd });
    const group = (kind, key) => r.groups.find((g) => g.kind === kind && (kind === "session" ? g.entrypoint === key : g.agentType === key));
    const desk = group("session", "claude-desktop");
    assert.equal(desk.starts, 1);
    assert.equal(desk.median, 70_000);
    assert.equal(desk.requests, 2);
    // Written at 1 hour ($8/M), then read ($0.20/M): only the start's 70k, not what followed it.
    near(desk.usd, (70_000 * 8 + 70_000 * 0.2) / 1e6, "desktop");
    // Sent whole: Bash, the browser and mine; the deferred tool and the one announced as deferred are not.
    assert.equal(desk.wholeTools, 3);
    assert.equal(desk.wholeTokens, tokensOf(BASH) + tokensOf(BROWSER) + tokensOf(MINE));
    assert.equal(desk.mcpTokens, tokensOf(BROWSER) + tokensOf(MINE));
    near(desk.deferrableUsd, desk.usd * (tokensOf(BROWSER) + tokensOf(MINE)) / 70_000, "deferrable");
    assert.deepEqual(desk.servers.map((s) => [s.name, s.configured]), [["Claude_Browser", undefined], ["mine", "user"]]);
    assert.equal(group("session", "cli").median, 13_000);
    assert.equal(group("session", "sdk-cli").median, 20_000);
    const gp = group("subagent", "general-purpose");
    assert.equal(gp.entrypoint, "claude-desktop");
    assert.equal(gp.median, 52_000);
    // The subagent's brief is not part of its start; its writes are at 5 minutes ($5/M).
    near(gp.usd, (52_000 * 5 + 52_000 * 0.2) / 1e6, "subagent");
    const explore = group("subagent", "Explore");
    assert.equal(explore.median, 30_000, "typed by its query source, its parent's entrypoint");
    assert.equal(explore.entrypoint, "claude-desktop");
    assert.equal(explore.shaped, 0);
    // Desktop against terminal: the start above a terminal-sized one, at the Desktop requests' own rates.
    assert.deepEqual([r.gap.desktop, r.gap.terminal, r.gap.tokens], [70_000, 13_000, 57_000]);
    near(r.gap.usd, desk.usd * 57_000 / 70_000, "gap");
    const text = renderStarts(r).join("\n");
    assert.match(text, /Desktop app sessions\s+1\s+median\s+~70k/);
    assert.match(text, /terminal sessions/);
    assert.match(text, /general-purpose \(subagent\)/);
    assert.match(text, /Desktop app vs terminal: a Desktop session starts ~57k tokens larger/);
    assert.match(text, /Claude_Browser .*provided by the app or a connector/);
    assert.match(text, /mine .*~\/\.claude\.json: `alwaysLoad: false` defers it/);
    assert.match(text, /No setting defers the server the app provides/);
    assert.match(text, /fix --apply mcp-defer/);
    const conf = deferrableConfigured(r);
    assert.deepEqual(conf.map((c) => [c.name, c.scope]), [["mine", "user"]]);
    assert.ok(conf[0].usd > 0);
});
test("starts: no terminal session, no gap, and the report says so; a fork's copied first request is not a start", () => {
    const { home, cwd, paths } = fixture();
    const fork = join(home, ".claude", "projects", "-work-app", "fork.jsonl");
    // A fork begins with its parent's rows, uuids and reply ids included.
    writeFileSync(fork, readFileSync(paths[0], "utf8"));
    const r = measureStarts({ days: 30, paths: [paths[0], fork], home, cwd });
    assert.equal(r.gap, undefined);
    assert.equal(r.groups.find((g) => g.kind === "session").starts, 1);
    assert.match(renderStarts(r).join("\n"), /No terminal sessions in the period to compare/);
});
test("mcp-defer: offered for your own servers only, never by --apply all; apply and undo key by key in a throwaway HOME", async () => {
    const { home, cwd } = fixture();
    const inputs = { days: 30, billedUsd: 100, mcpDefer: { days: 30, servers: [{ name: "mine", scope: "user", tokens: 1_500, usd: 2 }, { name: "proj", scope: "project", tokens: 800, usd: 1 }, { name: "shared", scope: ".mcp.json", tokens: 900, usd: 1 }] } };
    const fixes = planFixes(inputs);
    const f = fixes.find((x) => x.id === "mcp-defer");
    assert.equal(f.state, "available");
    near(f.savedUsd, 3, "the repository's .mcp.json is not written");
    assert.ok(!f.qualityFree);
    assert.match(f.quality, /one more step/);
    assert.deepEqual(parseFixIds("all", fixes).ids.includes("mcp-defer"), false);
    assert.deepEqual(parseFixIds("mcp-defer", fixes).ids, ["mcp-defer"]);
    const file = join(home, ".claude.json");
    const r = await applyFix(f, { home, cwd }, { mcpDefer: inputs.mcpDefer });
    assert.ok(r.ok, r.lines.join("\n"));
    let cfg = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(cfg.mcpServers.mine.alwaysLoad, false);
    assert.equal(cfg.projects[resolve(cwd)].mcpServers.proj.alwaysLoad, false);
    assert.ok(r.lines.some((l) => /shared: in \.mcp\.json/.test(l)));
    assert.equal(readFixRecords(home).find((x) => x.id === "mcp-defer").entries.length, 2);
    // Claude Code rewrites the file meanwhile: undo puts back each key, not the file.
    cfg.numStartups = 4;
    writeFileSync(file, JSON.stringify(cfg, null, 2));
    const lines = await undoFixes(["mcp-defer"], { home, cwd });
    cfg = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(cfg.mcpServers.mine.alwaysLoad, true, lines.join("\n"));
    assert.equal("alwaysLoad" in cfg.projects[resolve(cwd)].mcpServers.proj, false);
    assert.equal(cfg.numStartups, 4);
    assert.equal(readFixRecords(home).length, 0);
});
test("mcp-defer: a second apply keeps the first value; undo leaves a key the user changed since", async () => {
    const { home, cwd } = fixture();
    const inputs = { days: 30, billedUsd: 100, mcpDefer: { days: 30, servers: [{ name: "mine", scope: "user", tokens: 1_500, usd: 2 }] } };
    const f = planFixes(inputs).find((x) => x.id === "mcp-defer");
    assert.ok((await applyFix(f, { home, cwd }, { mcpDefer: inputs.mcpDefer })).ok);
    const again = await applyFix(f, { home, cwd }, { mcpDefer: inputs.mcpDefer });
    assert.ok(again.lines.some((l) => /already deferred/.test(l)));
    assert.equal(readFixRecords(home)[0].entries[0].previous, true);
    const file = join(home, ".claude.json");
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    cfg.mcpServers.mine.alwaysLoad = "yes";
    writeFileSync(file, JSON.stringify(cfg, null, 2));
    const lines = await undoFixes(["mcp-defer"], { home, cwd });
    assert.ok(lines.some((l) => /changed since fix set it/.test(l)), lines.join("\n"));
    assert.equal(JSON.parse(readFileSync(file, "utf8")).mcpServers.mine.alwaysLoad, "yes");
});
test("desktop-tools-defer: the app's own servers, priced on the starts that never called them; overhead names the lever", () => {
    const { home, cwd, paths } = fixture();
    // The general-purpose subagent calls the browser; the Desktop session never does.
    const sub = join(home, ".claude", "projects", "-work-app", "desk", "subagents", "agent-a1.jsonl");
    writeFileSync(sub, readFileSync(sub, "utf8") + JSON.stringify({ type: "assistant", uuid: "call-1", isSidechain: true, timestamp: iso(t0 + 20_000), message: { id: "msg_call1", model: OPUS, content: [{ type: "tool_use", id: "t1", name: "mcp__Claude_Browser__navigate", input: {} }] } }) + "\n");
    const r = measureStarts({ days: 30, paths, home, cwd });
    const desk = r.groups.find((g) => g.kind === "session" && g.entrypoint === "claude-desktop");
    const app = deferrableApp(r);
    assert.deepEqual(app.map((s) => [s.name, s.starts, s.calledStarts]), [["Claude_Browser", 2, 1]], "mine is in the user's config: mcp-defer's, not this one's");
    near(app[0].unusedUsd, desk.usd * tokensOf(BROWSER) / 70_000, "only the Desktop session's start, which never called it");
    assert.ok(app[0].usd > app[0].unusedUsd, "overhead's figure counts the subagent's start too");
    assert.match(renderStarts(r).join("\n"), /fix --apply desktop-tools-defer` has context-doctor's mod keep Claude_Browser behind tool search in new sessions/);
    // Applied already: said as applied, not offered again (older starts in the window still count the tools).
    const done = renderStarts(r, new Set(["desktop-tools-defer"])).join("\n");
    assert.match(done, /Applied \(`fix --apply desktop-tools-defer`\): context-doctor's mod keeps Claude_Browser behind tool search/);
    assert.doesNotMatch(done, /`context-doctor fix --apply desktop-tools-defer` has/);
});
test("desktop-tools-defer: offered by name only, priced in plain words, ccd_turn and much-called servers kept; apply and undo in a throwaway HOME", async () => {
    const home = mkdtempSync(join(tmpdir(), "cd-dtd-"));
    mkdirSync(join(home, ".claude"));
    const settings = join(home, ".claude", "settings.json");
    writeFileSync(settings, '{\n  "env": {\n    "OTHER": "1"\n  }\n}\n');
    const before = readFileSync(settings, "utf8");
    const s = (name, starts, calledStarts, unusedUsd) => ({ name, tools: 5, tokens: 5_000, starts, calledStarts, usd: unusedUsd * 1.3, unusedUsd });
    const inputs = { days: 30, billedUsd: 500, desktopTools: { days: 30, servers: [s("Claude_Browser", 100, 36, 40), s("ccd_session", 100, 12, 15), s("visualize", 100, 2, 9), s("terminal", 100, 70, 2)] } };
    const fixes = planFixes(inputs);
    const f = fixes.find((x) => x.id === "desktop-tools-defer");
    assert.equal(f.state, "available");
    near(f.savedUsd, 64, "terminal, called in most starts, is kept");
    assert.equal(f.value, "Claude_Browser,ccd_session,visualize");
    assert.match(f.basis, /Claude_Browser 5 tools \(~5k tokens\), called in 36 of 100 starts/);
    assert.match(f.basis, /never called them \(\$83\.20 counting the ones that did/);
    assert.match(f.quality, /Kept in front: ccd_turn, terminal/);
    assert.match(f.quality, /new sessions only/);
    assert.match(f.change, /env\.CONTEXT_DOCTOR_DEFER_MCP = "Claude_Browser,ccd_session,visualize", read by context-doctor's mod/);
    assert.ok(!f.qualityFree);
    assert.equal(parseFixIds("all", fixes).ids.includes("desktop-tools-defer"), false, "never by --apply all");
    assert.deepEqual(parseFixIds("desktop-tools-defer", fixes).ids, ["desktop-tools-defer"]);
    // Below a dollar, or nothing measured: not offered.
    assert.equal(planFixes({ ...inputs, desktopTools: { days: 30, servers: [s("visualize", 10, 0, 0.5)] } }).some((x) => x.id === "desktop-tools-defer"), false);
    assert.equal(planFixes({ days: 30, billedUsd: 500 }).some((x) => x.id === "desktop-tools-defer"), false);
    const r = await applyFix(f, { home, env: {} });
    assert.ok(r.ok, r.lines.join("\n"));
    assert.equal(JSON.parse(readFileSync(settings, "utf8")).env.CONTEXT_DOCTOR_DEFER_MCP, "Claude_Browser,ccd_session,visualize");
    assert.equal(JSON.parse(readFileSync(settings, "utf8")).env.OTHER, "1");
    assert.deepEqual(readFixRecords(home).map((x) => x.id), ["desktop-tools-defer"]);
    // Applied, the plan says so and offers nothing.
    const applied = planFixes({ ...inputs, desktopToolsSet: { value: "Claude_Browser,ccd_session,visualize", where: "~/.claude/settings.json env" } }).find((x) => x.id === "desktop-tools-defer");
    assert.equal(applied.state, "applied");
    assert.match(applied.note, /keeps Claude_Browser, ccd_session, visualize behind tool search/);
    const lines = await undoFixes(["desktop-tools-defer"], { home });
    assert.ok(lines.some((l) => /removed/.test(l)), lines.join("\n"));
    assert.equal(readFileSync(settings, "utf8"), before, "byte for byte as before");
    assert.equal(readFixRecords(home).length, 0);
    // A value the user wrote is theirs: refused, nothing changed.
    writeFileSync(settings, '{ "env": { "CONTEXT_DOCTOR_DEFER_MCP": "visualize" } }');
    const mine = readFileSync(settings, "utf8");
    const refused = await applyFix(f, { home, env: {} });
    assert.equal(refused.ok, false);
    assert.match(refused.lines.join("\n"), /a value you set: left as it is/);
    assert.equal(readFileSync(settings, "utf8"), mine);
});
test("audit: desktop-tools-defer saves part of the same start dollars as the cache lifetimes and the subagents' model, so the plan says not to add them up", () => {
    const s = (name) => ({ name, tools: 5, tokens: 5_000, starts: 100, calledStarts: 2, usd: 52, unusedUsd: 40 });
    const fixes = planFixes({ days: 30, billedUsd: 500, desktopTools: { days: 30, servers: [s("Claude_Browser")] } });
    const dt = fixes.find((x) => x.id === "desktop-tools-defer");
    const other = (id) => ({ ...dt, id, savedUsd: 10 });
    for (const id of ["cache-ttl", "cache-ttl-subagents", "subagent-model"]) {
        assert.equal(overlaps([dt, other(id)]).length, 1, id);
    }
    assert.match(renderFixPlan(30, 500, [dt, other("subagent-model")], []), /Do not add them up/);
});
test("audit: desktop-tools-defer's 'counting the ones that did' is never below its own figure (both counted start by start)", () => {
    // overhead's per-server share spreads a group's dollars by tokens: here it gives the browser $2, while its
    // definitions cost $5 in the expensive starts that never called it and $1 in the ones that did.
    const f = planFixes({ days: 30, billedUsd: 500, desktopTools: { days: 30, servers: [{ name: "Claude_Browser", tools: 19, tokens: 7_900, starts: 10, calledStarts: 2, usd: 2, unusedUsd: 5, calledUsd: 1 }] } }).find((x) => x.id === "desktop-tools-defer");
    near(f.savedUsd, 5);
    assert.match(f.basis, /never called them \(\$6\.00 counting the ones that did; those would/);
    // measureStarts gives both parts.
    const { home, cwd, paths } = fixture();
    const sub = join(home, ".claude", "projects", "-work-app", "desk", "subagents", "agent-a1.jsonl");
    writeFileSync(sub, readFileSync(sub, "utf8") + JSON.stringify({ type: "assistant", uuid: "call-2", isSidechain: true, timestamp: iso(t0 + 20_000), message: { id: "msg_call2", model: OPUS, content: [{ type: "tool_use", id: "t2", name: "mcp__Claude_Browser__navigate", input: {} }] } }) + "\n");
    const [b] = deferrableApp(measureStarts({ days: 30, paths, home, cwd }));
    assert.ok(b.calledUsd > 0 && b.unusedUsd > 0, JSON.stringify(b));
});
test("audit: with tool search off there is nothing to load a deferred tool: desktop-tools-defer says it would not take effect", () => {
    const home = mkdtempSync(join(tmpdir(), "cd-dtd-ts-"));
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), '{"env": {"ENABLE_TOOL_SEARCH": "false"}}');
    const over = fixOverrides("desktop-tools-defer", { home, cwd: home, env: { CONTEXT_DOCTOR_NO_MANAGED_SETTINGS: "1" } });
    assert.equal(over.length, 1, over.join("; "));
    assert.match(over[0], /ENABLE_TOOL_SEARCH=false in .*settings\.json env \(tool search is off\)/);
    // On (the default, or a true value): nothing in the way.
    writeFileSync(join(home, ".claude", "settings.json"), '{"env": {"ENABLE_TOOL_SEARCH": "true"}}');
    assert.deepEqual(fixOverrides("desktop-tools-defer", { home, cwd: home, env: { CONTEXT_DOCTOR_NO_MANAGED_SETTINGS: "1" } }), []);
});
test("I1: a version warning names only the Claude Code that runs the sessions: the Desktop lever ignores an old CLI; other levers keep it, saying when no session ran there", () => {
    // The author's machine: the Desktop app bundles 2.1.330, Homebrew's CLI is 2.1.311, every session ran in the app.
    const installs = [{ path: "/opt/homebrew/bin/claude", version: "2.1.311", source: "cli" }, { path: "app", version: "2.1.330", source: "desktop app" }];
    const desktopOnly = [{ entrypoint: "claude-desktop", version: "2.1.330", sessions: 40 }];
    const s = { name: "Claude_Browser", tools: 19, tokens: 8_000, starts: 100, calledStarts: 5, usd: 52, unusedUsd: 40, calledUsd: 3 };
    const mine = { servers: [{ name: "mine", scope: "user", tokens: 4_000, usd: 12 }], days: 30 };
    const base = { days: 30, billedUsd: 500, desktopTools: { days: 30, servers: [s] }, mcpDefer: mine, claudeCodeInstalls: installs };
    const owner = planFixes({ ...base, sessionHosts: desktopOnly });
    assert.equal(owner.find((x) => x.id === "desktop-tools-defer").tooOld, undefined, "the app's 2.1.330 is what reads it");
    assert.doesNotMatch(renderFixPlan(30, 500, owner, []), /2\.1\.311 \(\/opt\/homebrew\/bin\/claude\) predates/);
    // Terminal sessions on Homebrew's 2.1.311 change nothing for a lever only the app reads.
    assert.equal(planFixes({ ...base, sessionHosts: [...desktopOnly, { entrypoint: "cli", version: "2.1.311", sessions: 3 }] }).find((x) => x.id === "desktop-tools-defer").tooOld, undefined);
    // The Desktop app's own Claude Code too old: still named.
    const oldApp = planFixes({ ...base, claudeCodeInstalls: [installs[0], { ...installs[1], version: "2.1.320" }], sessionHosts: desktopOnly });
    assert.equal(oldApp.find((x) => x.id === "desktop-tools-defer").tooOld, "Claude Code 2.1.320 (desktop app) predates this setting (Claude Code 2.1.326+) and ignores it: update it for it to take effect there");
    // A lever every Claude Code reads (mcp-defer, 2.1.287+), with an older CLI: named, and said when no session ran there.
    const cliOld = [{ path: "/opt/homebrew/bin/claude", version: "2.1.250", source: "cli" }, installs[1]];
    const md = (hosts, list = cliOld) => planFixes({ ...base, claudeCodeInstalls: list, sessionHosts: hosts }).find((x) => x.id === "mcp-defer").tooOld;
    assert.equal(md(desktopOnly), "Claude Code 2.1.250 (/opt/homebrew/bin/claude) predates this setting (Claude Code 2.1.287+) and ignores it, but no session ran there in the last 30 days: update it before you use it again");
    // Terminal sessions on that CLI: worded as before.
    assert.equal(md([...desktopOnly, { entrypoint: "cli", version: "2.1.250", sessions: 3 }]), "Claude Code 2.1.250 (/opt/homebrew/bin/claude) predates this setting (Claude Code 2.1.287+) and ignores it: update it for it to take effect there");
    // A terminal session on an older version is the same binary before an update; a newer one is some other Claude Code.
    assert.doesNotMatch(md([{ entrypoint: "cli", version: "2.1.240", sessions: 1 }]), /no session ran/);
    assert.match(md([{ entrypoint: "claude-vscode", version: "2.1.300", sessions: 1 }]), /no session ran there/);
    // Two old CLIs, one used: the used one as before, the other after it.
    const two = [cliOld[0], { path: "/usr/local/bin/claude", version: "2.1.240", source: "cli" }];
    assert.equal(md([{ entrypoint: "cli", version: "2.1.250", sessions: 2 }], two), "Claude Code 2.1.250 (/opt/homebrew/bin/claude) predates this setting (Claude Code 2.1.287+) and ignores it: update it for it to take effect there; Claude Code 2.1.240 (/usr/local/bin/claude) is older too, but no session ran there in the last 30 days");
    // No sessions on record: worded as before.
    assert.match(md(undefined), /and ignores it: update it for it to take effect there$/);
});
test("I3: compactions followed by a call to a server sent whole, each server once per compaction, priced by hand; fix takes them off desktop-tools-defer", () => {
    const home = mkdtempSync(join(tmpdir(), "cd-reload-"));
    const proj = join(home, ".claude", "projects", "-p");
    mkdirSync(proj, { recursive: true });
    const SESSION = tool("mcp__ccd_session__start_session", 2000);
    const boundary = (at, uuid) => JSON.stringify({ type: "system", subtype: "compact_boundary", uuid, timestamp: iso(at), compactMetadata: { trigger: "auto", preTokens: 150_000 } });
    const call = (at, id, names, u) => JSON.stringify({
        type: "assistant", uuid: `u-${id}`, timestamp: iso(at),
        message: { id, model: OPUS, content: names.map((name, i) => ({ type: "tool_use", id: `${id}-${i}`, name, input: {} })), usage: { input_tokens: 0, cache_read_input_tokens: u.read, cache_creation_input_tokens: u.write1h ?? 0, output_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: u.write1h ?? 0 } } },
    });
    const min = (m) => t0 + m * 60_000;
    const desk = join(proj, "desk.jsonl");
    writeFileSync(desk, [
        user("hi", { entrypoint: "claude-desktop" }),
        shape([BASH, BROWSER, SESSION]),
        reply(t0, { input: 1, write1h: 70_000 }),
        // Compaction 1: the browser twice (one load), and a server no start sent whole (not counted).
        boundary(min(1), "cb-1"),
        call(min(2), "msg_r1", ["mcp__Claude_Browser__navigate"], { read: 100_000 }),
        call(min(3), "msg_r2", ["mcp__Claude_Browser__navigate", "mcp__other__x"], { read: 101_000 }),
        // Compaction 2: the browser and ccd_session in one reply, written at 1 hour (two loads).
        boundary(min(4), "cb-2"),
        call(min(5), "msg_r3", ["mcp__Claude_Browser__navigate", "mcp__ccd_session__start_session"], { read: 50_000, write1h: 1_000 }),
        // Compaction 3: nothing called after it.
        boundary(min(6), "cb-3"),
        reply(min(7), { input: 1, read: 30_000 }),
    ].join("\n") + "\n");
    // Before the period: not counted. A fork's copy of compaction 1 and the call after it: counted once, where first seen.
    const old = join(proj, "old.jsonl");
    writeFileSync(old, [boundary(Date.now() - 40 * 86_400_000, "cb-old"), call(Date.now() - 40 * 86_400_000 + 60_000, "msg_old", ["mcp__Claude_Browser__navigate"], { read: 90_000 })].join("\n") + "\n");
    const fork = join(proj, "fork.jsonl");
    writeFileSync(fork, [boundary(min(1), "cb-1"), call(min(2), "msg_r1", ["mcp__Claude_Browser__navigate"], { read: 100_000 })].join("\n") + "\n");
    assert.equal(measureStarts({ days: 30, paths: [desk], home, cwd: home }).compactions, undefined, "overhead does not ask");
    const r = measureStarts({ days: 30, paths: [desk, old, fork], home, cwd: home, compactions: true });
    // By hand: Opus 5.5 reads at $0.20/M, writes at $5/M (5 minutes) or $8/M (1 hour); one tool's definition per load.
    const dB = Math.round(tokensOf(BROWSER)), dS = Math.round(tokensOf(SESSION));
    const load1 = (100_000 * 0.2 + dB * 5) / 1e6;
    const load2 = (51_000 * 0.2 + dB * 8) / 1e6;
    const load3 = (51_000 * 0.2 + dS * 8) / 1e6;
    assert.equal(r.compactions.total, 3);
    assert.deepEqual(r.compactions.after.map((c) => c.map((x) => x.server)), [["Claude_Browser"], ["Claude_Browser", "ccd_session"]]);
    near(r.compactions.after[0][0].usd, load1, "load 1");
    near(r.compactions.after[1][0].usd, load2, "load 2");
    near(r.compactions.after[1][1].usd, load3, "load 3");
    // fix: each load of a server the lever moves comes off its figure.
    const s = (name, starts, calledStarts, unusedUsd) => ({ name, tools: 1, tokens: 2_000, starts, calledStarts, usd: unusedUsd, unusedUsd, calledUsd: 1 });
    const inputs = { days: 30, billedUsd: 500, desktopTools: { days: 30, servers: [s("Claude_Browser", 100, 10, 40), s("ccd_session", 100, 10, 15)], compactions: r.compactions } };
    const f = planFixes(inputs).find((x) => x.id === "desktop-tools-defer");
    assert.deepEqual({ ...f.reloadsAfterCompaction, usd: 0 }, { reloads: 3, compactions: 2, ofCompactions: 3, usd: 0 });
    near(f.reloadsAfterCompaction.usd, load1 + load2 + load3, "reload cost");
    near(f.savedUsd, 55 - (load1 + load2 + load3), "net figure");
    assert.match(f.basis, /Less \$0\.\d\d for loading them again after compactions: a compaction puts loaded tools back behind tool search, and 2 of the 3 compactions in those days were followed by a call to one of them \(3 loads, a server once per compaction/);
    assert.match(f.quality, /again after each compaction \(Claude Code issue #111915/);
    // ccd_session called in most starts stays in front: only the browser's loads come off.
    const kept = planFixes({ ...inputs, desktopTools: { ...inputs.desktopTools, servers: [s("Claude_Browser", 100, 10, 40), s("ccd_session", 100, 80, 15)] } }).find((x) => x.id === "desktop-tools-defer");
    assert.deepEqual({ ...kept.reloadsAfterCompaction, usd: 0 }, { reloads: 2, compactions: 2, ofCompactions: 3, usd: 0 });
    near(kept.savedUsd, 40 - (load1 + load2));
    // No compactions measured: as before, no field and no line.
    const none = planFixes({ ...inputs, desktopTools: { ...inputs.desktopTools, compactions: undefined } }).find((x) => x.id === "desktop-tools-defer");
    assert.equal(none.reloadsAfterCompaction, undefined);
    near(none.savedUsd, 55);
});
test("I1: sessionHosts reads each session's entrypoint and version while it was in the period", () => {
    const home = mkdtempSync(join(tmpdir(), "cd-hosts-"));
    const proj = join(home, ".claude", "projects", "-p");
    mkdirSync(proj, { recursive: true });
    const old = Date.now() - 40 * 86_400_000;
    const row = (at, ep, v) => JSON.stringify({ type: "user", uuid: `h${n++}`, timestamp: iso(at), entrypoint: ep, version: v, message: { role: "user", content: "hi" } });
    const a = join(proj, "a.jsonl"), b = join(proj, "b.jsonl"), c = join(proj, "c.jsonl");
    writeFileSync(a, [row(t0, "claude-desktop", "2.1.330"), row(t0 + 1000, "claude-desktop", "2.1.330")].join("\n") + "\n");
    // Resumed in the period after updates: a version superseded before the period is not counted; the one in effect as it began is.
    writeFileSync(b, [row(old, "claude-desktop", "2.1.300"), row(old + 1000, "claude-desktop", "2.1.310"), row(t0, "claude-desktop", "2.1.330")].join("\n") + "\n");
    writeFileSync(c, [row(t0, "cli", "2.1.311")].join("\n") + "\n");
    assert.deepEqual(sessionHosts([a, b, c], Date.now() - 30 * 86_400_000), [{ entrypoint: "claude-desktop", version: "2.1.330", sessions: 2 }, { entrypoint: "claude-desktop", version: "2.1.310", sessions: 1 }, { entrypoint: "cli", version: "2.1.311", sessions: 1 }]);
});
