/**
 * Usage credits Claude Code's own cache shows (ROADMAP J1): one model's
 * main-thread cache writes going from 1 hour to 5 minutes while another
 * model's stay at 1 hour, counted as a stretch past that model's limit; a
 * 5 minutes forced by a setting, an environment variable or an API key, a
 * cut every model shared, an older Claude Code and subagent rows never
 * count. And the Fable limit's own headers (`7d_oi`) read into the ledger
 * and shown by `limits`. Every file in a throwaway home.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { cacheCredits, cacheStretchesOf, cacheStretchLine, cacheTtlFixed, versionAtLeast, type CacheRow } from "../credits.js";
import { FABLE_WINDOW, rateLimitsFromHeaders, readClaudeReadings, recordLimits } from "../limits.js";
import { spendReport } from "../spend.js";
import { startProxy } from "../proxy.js";
import { requestCost } from "../pricing.js";
import { sandboxEnv } from "./sandbox.js";

const cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T0 = Date.parse("2026-11-27T04:00:00Z");
const FABLE = "claude-fable-5-2", OPUS = "claude-opus-5-5";

/** Rows of one session, one every `step` minutes from `at`, each with the cache write named ("1h", "5m", "-" for none). */
function rows(session: string, model: string, at: number, ttls: string, opts: { step?: number; version?: string; usd?: number } = {}): CacheRow[] {
  return ttls.split(" ").map((t, i) => ({ ts: at + i * (opts.step ?? 2) * MIN, model, session, version: opts.version ?? "2.1.332", usd: opts.usd ?? 0.25, ...(t === "-" ? {} : { ttl: t as "1h" | "5m" }) }));
}

const steadyOpus = (from = T0, n = 30, version = "2.1.332") => rows("opus", OPUS, from, Array(n).fill("1h").join(" "), { step: 3, version });

test("1 hour, then 5 minutes, then 1 hour on one model while another stays at 1 hour: one stretch, every request of that model in it", () => {
  // Fable: three 1-hour writes, eight 5-minute ones (a request with no write among them), then 1 hour again.
  const fable = rows("a", FABLE, T0, "1h 1h 1h 5m 5m 5m - 5m 5m 5m 5m 5m 1h 1h");
  const got = cacheStretchesOf([...fable, ...steadyOpus()]);
  assert.equal(got.length, 1);
  const s = got[0];
  assert.deepEqual([s.model, s.from - T0, s.to - T0, s.requests, s.fiveMinute, s.steady], [FABLE, 6 * MIN, 22 * MIN, 9, 8, OPUS]);
  assert.ok(Math.abs(s.usd - 9 * 0.25) < 1e-9);
  // One stray 1-hour write (a session that had not met the switch yet) does not split it; three in a row do.
  const stray = cacheStretchesOf([...rows("a", FABLE, T0, "1h 5m 5m 5m 1h 5m 5m 5m"), ...steadyOpus()]);
  assert.deepEqual(stray.map((x) => x.fiveMinute), [6]);
  const split = cacheStretchesOf([...rows("a", FABLE, T0, "1h 5m 5m 5m 5m 5m 1h 1h 1h 5m 5m 5m 5m 5m"), ...steadyOpus()]);
  assert.deepEqual(split.map((x) => x.fiveMinute), [5, 5], "two stretches: the second starts from 1 hour in the same session again");
  // An hour with no 5-minute write ends a stretch.
  const gap = cacheStretchesOf([...rows("a", FABLE, T0, "1h 5m 5m 5m 5m 5m"), ...rows("a", FABLE, T0 + 2 * HOUR, "5m 5m 5m 5m 5m"), ...steadyOpus(T0, 60)]);
  assert.equal(gap.length, 1, "the later run's session wrote 5 minutes last, not 1 hour: no switch seen");
  // A session that joins during the stretch, writing 5 minutes from its start, counts in it.
  const joined = cacheStretchesOf([...rows("a", FABLE, T0, "1h 5m 5m 5m 5m 5m 5m"), ...rows("b", FABLE, T0 + 5 * MIN, "5m 5m 5m"), ...steadyOpus()]);
  assert.deepEqual(joined.map((x) => x.requests), [9]);
});

test("not counted: a cut every model shared, no switch inside a session, too few, an older Claude Code, the ledger's own requests", () => {
  const fable = rows("a", FABLE, T0, "1h 1h 5m 5m 5m 5m 5m 5m 1h");
  assert.equal(cacheStretchesOf(fable).length, 0, "no other model to stay at 1 hour");
  const opusCut = rows("opus", OPUS, T0, "1h 5m 5m 5m 5m 5m 5m 5m 5m", { step: 2 });
  assert.equal(cacheStretchesOf([...fable, ...opusCut]).length, 0, "both models cut: a server-side default or the weekly limit, not one model's own");
  // A session writing 5 minutes from its first request (an API key does that): no switch.
  assert.equal(cacheStretchesOf([...rows("k", FABLE, T0, "5m 5m 5m 5m 5m 5m 5m"), ...steadyOpus()]).length, 0);
  assert.equal(cacheStretchesOf([...rows("a", FABLE, T0, "1h 5m 5m 5m 5m"), ...steadyOpus()]).length, 0, "four 5-minute writes are too few");
  // 2.1.311 cut some models to 5 minutes by a server flag: nothing before 2.1.331 is read.
  assert.equal(cacheStretchesOf([...rows("a", FABLE, T0, "1h 5m 5m 5m 5m 5m 5m 1h", { version: "2.1.311" }), ...steadyOpus(T0, 30, "2.1.311")]).length, 0);
  assert.equal(cacheStretchesOf([...rows("a", FABLE, T0, "1h 5m 5m 5m 5m 5m 5m 1h", { version: "2.1.331" }), ...steadyOpus(T0, 30, "2.1.331")]).length, 1);
  // Requests a credits reading or a window at 100% already speaks for are theirs.
  const all = [...rows("a", FABLE, T0, "1h 5m 5m 5m 5m 5m 5m 1h"), ...steadyOpus()];
  assert.deepEqual(cacheStretchesOf(all, { counted: (ts) => ts < T0 + 8 * MIN }).map((x) => x.requests), [3]);
  assert.equal(cacheStretchesOf(all, { counted: () => true }).length, 0);
  // Only the period's requests are counted.
  assert.deepEqual(cacheStretchesOf(all, { since: T0 + 9 * MIN }).map((x) => x.requests), [2]);
  assert.equal(cacheStretchesOf(all, { until: T0 + MIN }).length, 0);
  assert.ok(versionAtLeast("2.1.331", "2.1.331") && versionAtLeast("2.1.400-beta.1", "2.1.331") && versionAtLeast("2.2.0", "2.1.331"));
  assert.ok(!versionAtLeast("2.1.330", "2.1.331") && !versionAtLeast("2.0.999", "2.1.331") && !versionAtLeast(undefined, "2.1.331"));
});

test("the line: when, which model, why, how many requests, about how much at list prices", () => {
  const [s] = cacheStretchesOf([...rows("a", FABLE, T0, "1h 5m 5m 5m 5m 5m 1h"), ...steadyOpus()]);
  assert.match(cacheStretchLine(s), /^[A-Z][a-z]{2} \d{1,2} \d\d:\d\d-(?:[A-Z][a-z]{2} \d{1,2} )?\d\d:\d\d: Fable 5\.2 ran past its limit \(Claude Code cut its cache to 5 minutes, which it does only on usage credits\): 5 requests, about \$1\.25 at API list prices \(an estimate\)\.$/);
});

const USAGE = { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 2000, output_tokens: 100 };

/** A main transcript (or, with `parent`, a subagent's) of replies at `times`, each writing the cache at the TTL given. */
function transcript(home: string, name: string, model: string, times: number[], ttls: string[], opts: { parent?: string; sidechainAt?: number[]; version?: string } = {}): string {
  const cwd = join(home, "work", "proj");
  const proj = join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const dir = opts.parent ? join(proj, opts.parent, "subagents") : proj;
  mkdirSync(dir, { recursive: true });
  const out: string[] = [];
  times.forEach((ts, i) => {
    const base = { cwd, sessionId: opts.parent ?? name, version: opts.version ?? "2.1.332", entrypoint: "claude-desktop", ...(opts.parent || opts.sidechainAt?.includes(i) ? { isSidechain: true } : {}) };
    const t = ttls[i];
    const cc = t === "-" ? { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } : t === "1h" ? { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 2000 } : { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 0 };
    const usage = t === "-" ? { ...USAGE, cache_creation_input_tokens: 0, cache_creation: cc } : { ...USAGE, cache_creation: cc };
    out.push(JSON.stringify({ ...base, type: "user", uuid: `${name}u${i}`, timestamp: new Date(ts - 1000).toISOString(), message: { role: "user", content: `q ${i}` } }));
    out.push(JSON.stringify({ ...base, type: "assistant", uuid: `${name}a${i}`, timestamp: new Date(ts).toISOString(), message: { id: `msg_${name}_${i}`, model, role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "a" }], usage } }));
  });
  const file = join(dir, `${opts.parent ? `agent-${name}` : name}.jsonl`);
  writeFileSync(file, out.join("\n") + "\n");
  const last = times[times.length - 1] / 1000;
  utimesSync(file, last, last);
  return file;
}

/** A home with a Fable session cut to 5 minutes for 10 replies, an Opus session at 1 hour throughout, and a Fable subagent at 5 minutes. */
function machine(opts: { oauth?: boolean; extra?: boolean } = {}): { home: string; files: string[]; start: number; expectUsd: number } {
  const home = mkdtempSync(join(tmpdir(), "cd-cache-credits-"));
  mkdirSync(join(home, ".claude"), { recursive: true });
  const start = Math.floor((Date.now() - DAY) / MIN) * MIN;
  const at = (n: number, step: number, from = start) => Array.from({ length: n }, (_, i) => from + i * step * MIN);
  // Fable: 3 at 1 hour, then 10 at 5 minutes (the 6th an inline subagent's: never counted), then 3 at 1 hour.
  const ttls = ["1h", "1h", "1h", ...Array(10).fill("5m"), "1h", "1h", "1h"];
  const fable = transcript(home, "fable", FABLE, at(16, 2), ttls, { sidechainAt: [8] });
  const opus = transcript(home, "opus", OPUS, at(12, 3), Array(12).fill("1h"));
  transcript(home, "sub", FABLE, at(8, 2, start + 6 * MIN), Array(8).fill("5m"), { parent: "fable" });
  if (opts.oauth !== false) writeFileSync(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "x", hasExtraUsageEnabled: opts.extra ?? true }, cachedExtraUsageDisabledReason: null }));
  const each = requestCost(FABLE, { ...USAGE, cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 0 } }, start)!.totalUsd;
  return { home, files: [fable, opus], start, expectUsd: 9 * each };
}

const quiet = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ CONTEXT_DOCTOR_NO_MANAGED_SETTINGS: "1", ...extra });
/** What would fix the cache's lifetime or bill a key, from a developer's own shell: never in these runs. */
const FIXING = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "FORCE_PROMPT_CACHING_5M", "CLAUDE_CODE_PROMPT_CACHE_TTL", "CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL", "ENABLE_PROMPT_CACHING_1H"];
const cliEnv = (home: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...sandboxEnv(home), CONTEXT_DOCTOR_CACHE_DIR: join(home, "cache"), CONTEXT_DOCTOR_NO_MANAGED_SETTINGS: "1" };
  for (const k of FIXING) delete env[k];
  return env;
};

test("from transcripts: the main thread's requests counted and priced, subagents never; nothing on a forced 5 minutes, an API key, no subscription or extra usage off", () => {
  const m = machine();
  const got = cacheCredits(m.start - HOUR, { home: m.home, claudePaths: m.files, env: quiet(), now: m.start + DAY / 2 });
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.deepEqual([got[0].model, got[0].requests, got[0].fiveMinute, got[0].steady, got[0].from - m.start, got[0].to - m.start], [FABLE, 9, 9, OPUS, 6 * MIN, 24 * MIN]);
  assert.ok(Math.abs(got[0].usd - m.expectUsd) < 1e-9, `${got[0].usd} against ${m.expectUsd}`);
  // A setting or an environment variable fixes the lifetime: 5 minutes says nothing then.
  for (const env of [quiet({ FORCE_PROMPT_CACHING_5M: "1" }), quiet({ CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" }), quiet({ CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL: "5m" }), quiet({ ANTHROPIC_API_KEY: "sk-test" }), quiet({ CLAUDE_CODE_USE_BEDROCK: "1" })]) {
    assert.deepEqual(cacheCredits(m.start - HOUR, { home: m.home, claudePaths: m.files, env, now: m.start + DAY / 2 }), [], JSON.stringify(Object.keys(env)));
  }
  assert.equal(cacheTtlFixed(undefined, m.home, quiet({ ANTHROPIC_API_KEY: "sk-secret" })), "ANTHROPIC_API_KEY is set", "the key's value is never named");
  // The project's own settings: promptCacheTtl, or an apiKeyHelper.
  for (const s of [{ promptCacheTtl: "5m" }, { env: { FORCE_PROMPT_CACHING_5M: "1" } }, { apiKeyHelper: "echo k" }]) {
    const p = machine();
    mkdirSync(join(p.home, "work", "proj", ".claude"), { recursive: true });
    writeFileSync(join(p.home, "work", "proj", ".claude", "settings.json"), JSON.stringify(s));
    assert.deepEqual(cacheCredits(p.start - HOUR, { home: p.home, claudePaths: p.files, env: quiet(), now: p.start + DAY / 2 }), [], JSON.stringify(s));
  }
  const user = machine();
  writeFileSync(join(user.home, ".claude", "settings.json"), JSON.stringify({ promptCacheTtl: "1h" }));
  assert.deepEqual(cacheCredits(user.start - HOUR, { home: user.home, claudePaths: user.files, env: quiet(), now: user.start + DAY / 2 }), [], "a user-level promptCacheTtl");
  const noSub = machine({ oauth: false });
  assert.deepEqual(cacheCredits(noSub.start - HOUR, { home: noSub.home, claudePaths: noSub.files, env: quiet(), now: noSub.start + DAY / 2 }), []);
  const off = machine({ extra: false });
  assert.deepEqual(cacheCredits(off.start - HOUR, { home: off.home, claudePaths: off.files, env: quiet(), now: off.start + DAY / 2 }), []);
});

test("limits and spend say it, in one line each, and --json carries it", () => {
  const m = machine();
  const env = cliEnv(m.home);
  const line = /[A-Z][a-z]{2} \d{1,2} \d\d:\d\d-(?:[A-Z][a-z]{2} \d{1,2} )?\d\d:\d\d: Fable 5\.2 ran past its limit \(Claude Code cut its cache to 5 minutes, which it does only on usage credits\): 9 requests, about \$\d+\.\d\d at API list prices \(an estimate\)\./;
  const l = spawnSync(process.execPath, [cliPath, "limits"], { env, encoding: "utf8" });
  assert.equal(l.status, 0, l.stderr);
  assert.match(l.stdout, /Past your plan's limit: usage credits/);
  assert.match(l.stdout, line);
  const lj = JSON.parse(spawnSync(process.execPath, [cliPath, "limits", "--json"], { env, encoding: "utf8" }).stdout);
  assert.deepEqual(lj.cacheCredits.map((c: { model: string; requests: number }) => [c.model, c.requests]), [[FABLE, 9]]);
  const s = spawnSync(process.execPath, [cliPath, "spend"], { env, encoding: "utf8" });
  assert.equal(s.status, 0, s.stderr);
  assert.match(s.stdout.replace(/\n  /g, " "), line, "wrapped within 80 columns");
  const rowsOut = s.stdout.split("\n");
  const at = rowsOut.findIndex((row) => /ran past its/.test(row));
  for (let i = at; i < rowsOut.length && (i === at || rowsOut[i].startsWith("  ")); i++) assert.ok(rowsOut[i].length <= 80, `over 80 columns: ${rowsOut[i]}`);
  const saved = Object.fromEntries(FIXING.map((k) => [k, process.env[k]]));
  for (const k of FIXING) delete process.env[k];
  let r: ReturnType<typeof spendReport> | undefined;
  try {
    r = spendReport(7, { home: m.home, claudePaths: m.files, limitsLogPath: join(m.home, "none.jsonl"), progress: false });
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  }
  assert.equal(r?.cacheCredits?.[0].requests, 9);
  assert.ok(Math.abs(r!.cacheCredits![0].usd - m.expectUsd) < 1e-9);
  // Extra usage off: neither says a word.
  const off = machine({ extra: false });
  const e2 = cliEnv(off.home);
  assert.ok(!/ran past its limit/.test(spawnSync(process.execPath, [cliPath, "limits"], { env: e2, encoding: "utf8" }).stdout));
  assert.ok(!/ran past its limit/.test(spawnSync(process.execPath, [cliPath, "spend"], { env: e2, encoding: "utf8" }).stdout));
});

test("the Fable limit: 7d_oi read from the headers, kept in the ledger as its own window, apart from the plan's two, and shown by limits", () => {
  const reset = Math.round((Date.now() + 3 * DAY) / 1000);
  const h = (m: Record<string, string>) => (n: string) => m[n];
  assert.deepEqual(rateLimitsFromHeaders(h({
    "anthropic-ratelimit-unified-7d-utilization": "0.64",
    "anthropic-ratelimit-unified-7d_oi-utilization": "1.0",
    "anthropic-ratelimit-unified-7d_oi-reset": String(reset),
  })), { seven_day: { used_percentage: 64 }, [FABLE_WINDOW]: { used_percentage: 100, resets_at: reset } });
  assert.deepEqual(rateLimitsFromHeaders(h({ "anthropic-ratelimit-unified-7d_oi-utilization": "0.25" })), { [FABLE_WINDOW]: { used_percentage: 25 } });
  const home = mkdtempSync(join(tmpdir(), "cd-fable-window-"));
  mkdirSync(join(home, ".claude"), { recursive: true });
  const log = join(home, ".claude", ".context-doctor-limits.jsonl");
  const now = Date.now();
  assert.equal(recordLimits(rateLimitsFromHeaders(h({ "anthropic-ratelimit-unified-7d-utilization": "0.6", "anthropic-ratelimit-unified-7d-reset": String(reset), "anthropic-ratelimit-unified-7d_oi-utilization": "0.9", "anthropic-ratelimit-unified-7d_oi-reset": String(reset) })), now - 2 * HOUR, log, "proxy"), 2);
  recordLimits({ seven_day: { used_percentage: 62, resets_at: reset }, [FABLE_WINDOW]: { used_percentage: 96, resets_at: reset } }, now - HOUR, log, "proxy");
  assert.deepEqual(readClaudeReadings(0, log).map((r) => r.window), ["seven_day", "seven_day"], "the plan's windows alone, by default");
  assert.deepEqual(readClaudeReadings(0, log, [FABLE_WINDOW]).map((r) => [r.window, r.pct]), [[FABLE_WINDOW, 90], [FABLE_WINDOW, 96]]);
  assert.ok(readFileSync(log, "utf8").includes(`"w":"${FABLE_WINDOW}"`));
  const env = { ...sandboxEnv(home), CONTEXT_DOCTOR_CACHE_DIR: join(home, "cache") };
  const l = spawnSync(process.execPath, [cliPath, "limits"], { env, encoding: "utf8" });
  assert.equal(l.status, 0, l.stderr);
  assert.match(l.stdout, /Claude weekly: 62% used[\s\S]*Claude Fable limit \(weekly\): 96% used, read/);
  const j = JSON.parse(spawnSync(process.execPath, [cliPath, "limits", "--json"], { env, encoding: "utf8" }).stdout);
  assert.deepEqual(j.windows.map((w: { window: string }) => w.window), ["seven_day", FABLE_WINDOW]);
});

test("the proxy records the Fable limit from a reply that carries only its headers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cd-fable-proxy-"));
  const log = join(dir, "limits.jsonl");
  const reset = Math.round((Date.now() + 3 * DAY) / 1000);
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.setHeader("anthropic-ratelimit-unified-7d_oi-utilization", "0.42");
      res.setHeader("anthropic-ratelimit-unified-7d_oi-reset", String(reset));
      res.end('{"usage":{"input_tokens":1,"output_tokens":1}}');
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const proxy = startProxy({ port: 0, anthropicUpstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, limitsLogPath: log });
  await new Promise<void>((r) => proxy.once("listening", () => r()));
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: (proxy.address() as AddressInfo).port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end(JSON.stringify({ model: FABLE, messages: [{ role: "user", content: "hi" }] }));
    });
    assert.equal(status, 200);
    for (let i = 0; i < 50 && readClaudeReadings(0, log, [FABLE_WINDOW]).length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(readClaudeReadings(0, log, [FABLE_WINDOW]).map((r) => [r.window, r.pct, r.resetsAt, r.source]), [[FABLE_WINDOW, 42, reset * 1000, "proxy"]]);
  } finally {
    proxy.close();
    upstream.close();
  }
});
