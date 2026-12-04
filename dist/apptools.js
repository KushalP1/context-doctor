/**
 * Which MCP servers Claude Code hands context-doctor's mod, and how
 * (ROADMAP H3): the evidence `fix`'s desktop-tools-defer and `doctor` read
 * before anyone applies the lever.
 *
 * The mod's `tool.describe` hook (Claude Code 2.1.326+) sees each tool once
 * per session with its server's transport (`mcpServer.type`) and whether the
 * engine already lists it behind tool search (`isDeferred`). It keeps that in
 * memory, per server, and hands it to `context-doctor mod measure` after the
 * turn (the CLI it already runs), which appends one line per session here,
 * changes only: a second measure of the same session with the same servers
 * writes nothing. The mod draws nothing and moves nothing for this; with
 * CONTEXT_DOCTOR_DEFER_MCP unset it only watches.
 *
 * `~/.claude/.context-doctor-tools.jsonl` (beside the session-cost ledger),
 * capped as that one is: past 128 KB it keeps its newest 96 KB (a line is
 * ~400 bytes: months of sessions). Off: CONTEXT_DOCTOR_NO_COST_LOG=1, as the
 * session-cost ledger.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { statePath } from "./ledger.js";
import { claudeDir } from "./claudedir.js";
import { rowsOf } from "./scan.js";
import { APP_TOOL_SERVERS, mcpServerOf } from "./mod/logic.js";
/**
 * A server's tools sent whole in that session. `known` is false when the
 * line has no counts (an older plugin, no transcript) and the server was not
 * all behind tool search: then every tool is counted, an upper bound.
 */
export function wholeTools(s) {
    if (typeof s.deferred === "number")
        return { whole: Math.max(0, s.tools - s.deferred - (s.moved ?? 0)), known: true };
    return s.deferredByHost || s.movedByUs ? { whole: 0, known: true } : { whole: s.tools, known: false };
}
/** The release whose plugin first writes this ledger (H3): an older plugin never will, so `fix` says why it waits. */
export const TOOLS_LEDGER_SINCE = "0.51.0";
export function toolsLogPath() {
    return join(dirname(statePath()), ".context-doctor-tools.jsonl");
}
const ROTATE_AT = 128 * 1024;
const KEEP_BYTES = 96 * 1024;
const MAX_SERVERS = 60;
const NAME = /^[A-Za-z0-9_.-]{1,80}$/;
const TYPE = /^[a-z-]{1,20}$/;
const countOf = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(10_000, Math.round(v)) : undefined);
/** The servers as the mod sent them, cleaned: valid names and types only, each once, sorted by name. */
export function cleanServers(list) {
    if (!Array.isArray(list))
        return [];
    const out = new Map();
    for (const s of list) {
        if (!s || typeof s !== "object")
            continue;
        const { server, type, tools, deferred, moved, deferredByHost, movedByUs } = s;
        if (typeof server !== "string" || !NAME.test(server) || typeof type !== "string" || !TYPE.test(type) || out.has(server))
            continue;
        const n = typeof tools === "number" && Number.isFinite(tools) && tools >= 0 ? Math.min(10_000, Math.round(tools)) : 0;
        // The counts only when both are there and add up; else the line reads as an older plugin's.
        const d = countOf(deferred), m = countOf(moved);
        const counts = d !== undefined && m !== undefined && d + m <= n ? { deferred: d, moved: m } : {};
        out.set(server, { server, type, tools: n, ...counts, deferredByHost: deferredByHost === true, movedByUs: movedByUs === true });
        if (out.size >= MAX_SERVERS)
            break;
    }
    return [...out.values()].sort((a, b) => (a.server < b.server ? -1 : a.server > b.server ? 1 : 0));
}
function parseLine(line) {
    let e;
    try {
        e = JSON.parse(line);
    }
    catch {
        return undefined;
    }
    if (!e || typeof e !== "object" || typeof e.ts !== "number" || !Number.isFinite(e.ts) || typeof e.sid !== "string")
        return undefined;
    const servers = cleanServers(e.servers);
    if (!servers.length)
        return undefined;
    return { ts: e.ts, sid: e.sid, ...(typeof e.surface === "string" && TYPE.test(e.surface) ? { surface: e.surface } : {}), servers };
}
function tail(path, bytes) {
    const size = statSync(path).size;
    const n = Math.min(size, bytes);
    const fd = openSync(path, "r");
    try {
        const buf = Buffer.alloc(n);
        readSync(fd, buf, 0, n, size - n);
        return buf.toString("utf8");
    }
    finally {
        closeSync(fd);
    }
}
/**
 * Append a session's servers, unless its last line says the same (the mod
 * sends them again only when they changed, and a second window of the same
 * session may send them too). Never throws. True when a line was written.
 */
export function recordToolServers(line, path = toolsLogPath()) {
    if (!/^[\w.-]{1,100}$/.test(line.sid))
        return false;
    const servers = cleanServers(line.servers);
    if (!servers.length)
        return false;
    const out = { ts: line.ts, sid: line.sid, ...(line.surface && TYPE.test(line.surface) ? { surface: line.surface } : {}), servers };
    try {
        if (existsSync(path)) {
            let last;
            for (const l of tail(path, 32 * 1024).split("\n")) {
                const p = parseLine(l);
                if (p && p.sid === out.sid)
                    last = p;
            }
            if (last && JSON.stringify(last.servers) === JSON.stringify(out.servers))
                return false;
        }
        mkdirSync(dirname(path), { recursive: true });
        if (existsSync(path) && statSync(path).size > ROTATE_AT) {
            const text = tail(path, KEEP_BYTES);
            writeFileSync(path, text.slice(text.indexOf("\n") + 1));
        }
        appendFileSync(path, JSON.stringify(out) + "\n");
        return true;
    }
    catch {
        return false;
    }
}
/** Every line since `since`, each session's last only (a session's servers grow as they connect). */
export function readToolLines(since = 0, path = toolsLogPath()) {
    let text;
    try {
        text = readFileSync(path, "utf8");
    }
    catch {
        return [];
    }
    const bySid = new Map();
    for (const l of text.split("\n")) {
        const p = parseLine(l);
        if (p && p.ts >= since)
            bySid.set(p.sid, p);
    }
    return [...bySid.values()].sort((a, b) => a.ts - b.ts);
}
/** A Desktop session: the surface says so, or (no surface given) the app's own servers are in it. */
export function isDesktopLine(l) {
    return l.surface === "desktop" || (l.surface === undefined && l.servers.some((s) => APP_TOOL_SERVERS.includes(s.server)));
}
/** The newest Desktop session the mod recorded, or undefined. */
export function newestDesktop(lines) {
    return [...lines].reverse().find(isDesktopLine);
}
const day = (ts) => new Date(ts).toISOString().slice(0, 10);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** "5 of ccd_session's 7 tools" (counted), or "ccd_session's 7 tools" (a line without counts). */
const wholeText = (s, first) => {
    const w = wholeTools(s);
    const unit = first ? ` tool${s.tools === 1 ? "" : "s"}` : "";
    return w.known ? `${w.whole} of ${s.server}'s ${s.tools}${unit}` : `${s.server}'s ${s.tools}${unit}`;
};
const list = (names) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
export function appToolsVerdict(lines, servers) {
    const d = newestDesktop(lines);
    if (!d)
        return undefined;
    const reach = [], hostDefers = [], unseen = [];
    for (const name of servers) {
        const s = d.servers.find((x) => x.server === name);
        if (!s)
            unseen.push(name);
        else if (s.deferredByHost || (typeof s.deferred === "number" && s.deferred >= s.tools))
            hostDefers.push(s);
        else
            reach.push(s);
    }
    return { at: d.ts, reach, hostDefers, unseen };
}
/** The verdict's sentences, for fix's lines. */
export function verdictLines(v) {
    const out = [];
    const when = `your Desktop session of ${day(v.at)}`;
    if (v.reach.length)
        out.push(`Seen in ${when}: Claude Code sends ${list(v.reach.map((s, i) => wholeText(s, i === 0)))} whole${v.reach.every((s) => s.type === "sdk") ? " (in-process sdk servers)" : ""}, and tells context-doctor's mod which server each tool is from, so this setting reaches ${v.reach.length === 1 ? "it" : "them"}.`);
    if (v.hostDefers.length)
        out.push(`Claude Code already keeps ${list(v.hostDefers.map((s) => s.server))} behind tool search (${when}): nothing to move there.`);
    if (v.unseen.length)
        out.push(`Claude Code did not show context-doctor's mod ${list(v.unseen)}'s tools in ${when}, so the setting would not reach ${v.unseen.length === 1 ? "it" : "them"} there.`);
    return out;
}
/** Sessions in which the mod moved a server's tools behind tool search, and the first of them. */
export function movedSessions(lines) {
    const moved = lines.filter((l) => l.servers.some((s) => s.movedByUs));
    const servers = [...new Set(moved.flatMap((l) => l.servers.filter((s) => s.movedByUs).map((s) => s.server)))].sort();
    return { sessions: moved.length, ...(moved.length ? { since: moved[0].ts } : {}), servers };
}
/** Servers with tools sent whole named in doctor's line; past this many, the biggest are named and the rest counted. */
const NAMED_WHOLE = 6;
/** A connector's id as Claude Code names its server: a UUID (the Desktop app's claude.ai connectors). */
const CONNECTOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * `doctor`'s line: how many tools the newest Desktop session handed the mod,
 * how many of them Claude Code already keeps behind tool search, and the
 * servers whose tools are sent whole, each as "7 of 41", most tools sent
 * whole first, with what desktop-tools-defer would do with them. Claude Code
 * defers tool by tool (ROADMAP L4): a server it keeps mostly behind tool
 * search (claude-artifacts, 7 of 41 whole on the author's Dec 4 session) was
 * named first as "41 tools sent whole". `names`: a connector's id to the name
 * the person gave it (appConnectorNames); an id with none reads as
 * "connector <first 8>". On a line without counts (a plugin up to 0.55.0,
 * no transcript to fill them in) a server not all behind tool search is
 * counted whole, "up to". A fact, not a fault. Undefined when the mod
 * recorded no Desktop session.
 */
export function appToolsCheckText(lines, names = new Map()) {
    const d = newestDesktop(lines);
    if (!d)
        return undefined;
    const name = (server) => names.get(server) ?? (CONNECTOR_ID.test(server) ? `connector ${server.slice(0, 8)}` : server);
    const tools = d.servers.reduce((n, s) => n + s.tools, 0);
    const movedOf = (s) => (typeof s.moved === "number" ? s.moved : s.movedByUs ? s.tools : 0);
    const moved = d.servers.reduce((n, s) => n + movedOf(s), 0);
    const sent = d.servers.map((s) => ({ s, ...wholeTools(s) })).filter((x) => x.whole > 0).sort((a, b) => b.whole - a.whole || b.s.tools - a.s.tools || a.s.server.localeCompare(b.s.server));
    const whole = sent.reduce((n, x) => n + x.whole, 0);
    const deferred = tools - whole - moved;
    const upTo = sent.some((x) => !x.known) ? "up to " : "";
    // "claude-artifacts 7 of 41"; without counts, "claude-artifacts up to 41".
    const shown = sent.slice(0, NAMED_WHOLE).map((x, i) => `${name(x.s.server)} ${x.known ? `${x.whole} of ` : "up to "}${x.s.tools}${i === 0 ? ` tool${x.s.tools === 1 ? "" : "s"}` : ""}`);
    if (sent.length > NAMED_WHOLE)
        shown.push(`${sent.length - NAMED_WHOLE} more server${sent.length - NAMED_WHOLE === 1 ? "" : "s"}`);
    const counts = [
        deferred > 0 ? `${deferred} behind tool search already` : "",
        moved ? `${moved} moved behind tool search by context-doctor` : "",
        whole ? `${upTo}${whole} sent whole: ${shown.join(", ")}` : "",
    ].filter(Boolean).join(", ");
    const app = sent.filter((x) => APP_TOOL_SERVERS.includes(x.s.server));
    const appWhole = app.reduce((n, x) => n + x.whole, 0);
    const movedIn = movedSessions(lines);
    const tail = movedIn.sessions
        ? `. Moved behind tool search in ${plural(movedIn.sessions, "session")} since ${day(movedIn.since)}`
        : app.length
            ? `. context-doctor fix --apply desktop-tools-defer would move ${app.some((x) => !x.known) ? "up to " : ""}${appWhole} of them, from ${list(app.map((x) => x.s.server))} (it reaches them)`
            : "";
    return `your Desktop session of ${day(d.ts)} handed context-doctor's mod ${plural(tools, "tool")} from ${plural(d.servers.length, "MCP server")}: ${counts}${tail}`;
}
/**
 * The names the person's claude.ai connectors carry, by the id Claude Code
 * names their server with: from the Desktop app's own session records
 * (`claude-code-sessions/<account>/<org>/local_*.json`, each with
 * `remoteMcpServersConfig: [{ uuid, name, url, tools }]`), the newest few
 * only. Read-only; empty where there is no Desktop app or nothing to read.
 */
export function appConnectorNames(home = homedir(), roots = appSessionRoots(home)) {
    const out = new Map();
    const files = [];
    for (const root of roots) {
        try {
            for (const account of readdirSync(root)) {
                let orgs;
                try {
                    orgs = readdirSync(join(root, account));
                }
                catch {
                    continue;
                }
                for (const org of orgs) {
                    let names;
                    try {
                        names = readdirSync(join(root, account, org));
                    }
                    catch {
                        continue;
                    }
                    for (const f of names) {
                        if (!/^local_.*\.json$/.test(f))
                            continue;
                        const path = join(root, account, org, f);
                        try {
                            files.push({ path, at: statSync(path).mtimeMs });
                        }
                        catch { /* gone */ }
                    }
                }
            }
        }
        catch { /* no such folder */ }
    }
    for (const f of files.sort((a, b) => b.at - a.at).slice(0, 3)) {
        let j;
        try {
            j = JSON.parse(readFileSync(f.path, "utf8"));
        }
        catch {
            continue;
        }
        for (const c of Array.isArray(j?.remoteMcpServersConfig) ? j.remoteMcpServersConfig : []) {
            if (c && typeof c.uuid === "string" && typeof c.name === "string" && c.name.trim() && !out.has(c.uuid))
                out.set(c.uuid, c.name.trim().slice(0, 60));
        }
    }
    return out;
}
/** Where the Desktop app keeps its Claude Code sessions' records: macOS, then Windows. */
function appSessionRoots(home) {
    return [
        join(home, "Library", "Application Support", "Claude", "claude-code-sessions"),
        join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "Claude", "claude-code-sessions"),
    ];
}
/** The ledger's lines of the last `days`, never throwing. */
export function recentToolLines(days = 30, now = Date.now(), path = toolsLogPath()) {
    try {
        return readToolLines(now - days * 86_400_000, path);
    }
    catch {
        return [];
    }
}
/**
 * What a transcript says of its deferred tools (ROADMAP L4): Claude Code's
 * `deferred_tools_delta` attachments name the tools it announces as behind
 * tool search (`addedNames`), the ones gone (`removedNames`) and, on 2.1.334,
 * the few of the added whose definitions it sends whole anyway
 * (`surfacedNames`: claude-artifacts' 7 of 41 on the author's Dec 4 session).
 * One record per attachment, names only.
 */
export const DEFERRED_ROWS = {
    id: "deferred.1",
    init: () => ({}),
    line(raw, row, out) {
        if (!raw.includes('"deferred_tools_delta"'))
            return;
        let e;
        try {
            e = row();
        }
        catch {
            return;
        }
        const a = e?.type === "attachment" ? e.attachment : undefined;
        if (a?.type !== "deferred_tools_delta")
            return;
        const names = (v) => (Array.isArray(v) ? v.filter((n) => typeof n === "string" && n.startsWith("mcp__")).map((n) => n.slice(0, 200)) : []);
        out.push({ a: names(a.addedNames), r: names(a.removedNames), s: names(a.surfacedNames) });
    },
};
/** Per MCP server, the tools a transcript ends with behind tool search (surfaced ones not counted); undefined with no attachment to read. */
export function transcriptDeferred(path) {
    let rows;
    try {
        rows = rowsOf(path, DEFERRED_ROWS);
    }
    catch {
        return undefined;
    }
    if (!rows.length)
        return undefined;
    const deferred = new Set(), surfaced = new Set();
    for (const x of rows) {
        for (const n of x.a)
            deferred.add(n);
        for (const n of x.s)
            surfaced.add(n);
        for (const n of x.r) {
            deferred.delete(n);
            surfaced.delete(n);
        }
    }
    const out = new Map();
    for (const n of deferred) {
        if (surfaced.has(n))
            continue;
        const server = mcpServerOf(n);
        if (server)
            out.set(server, (out.get(server) ?? 0) + 1);
    }
    return out;
}
/**
 * The newest Desktop line with each server's deferred tools counted, where a
 * plugin up to 0.55.0 wrote only the flags: from that session's own
 * transcript (`<projects>/<folder>/<sid>.jsonl`), read only. A server the mod
 * saw all behind tool search stays so, one it saw not all so keeps at least
 * one tool whole. Lines with counts, and sessions with no transcript here,
 * are left as they are.
 */
export function withTranscriptCounts(lines, projects = join(claudeDir(), "projects")) {
    const d = newestDesktop(lines);
    if (!d || d.servers.every((s) => typeof s.deferred === "number"))
        return lines;
    let path;
    try {
        for (const folder of readdirSync(projects)) {
            const p = join(projects, folder, `${d.sid}.jsonl`);
            if (existsSync(p)) {
                path = p;
                break;
            }
        }
    }
    catch {
        return lines;
    }
    const counts = path ? transcriptDeferred(path) : undefined;
    if (!counts)
        return lines;
    const filled = {
        ...d,
        servers: d.servers.map((s) => {
            if (typeof s.deferred === "number" || s.movedByUs)
                return s;
            const n = s.deferredByHost ? s.tools : Math.min(counts.get(s.server) ?? 0, Math.max(0, s.tools - 1));
            return { ...s, deferred: n, moved: 0 };
        }),
    };
    return lines.map((l) => (l === d ? filled : l));
}
