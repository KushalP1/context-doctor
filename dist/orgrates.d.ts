/**
 * An organization's contracted rates: Claude Code's `modelPricing` setting,
 * which it reads from managed (policy) settings only and applies to every
 * spend figure it reports (/cost, the status line, `total_cost_usd`).
 * Where it is set, context-doctor prices Claude requests at the same rates,
 * so its dollars match Claude Code's and the organization's bill.
 *
 * Read from the 2.1.321 binary and the settings reference
 * (code.claude.com/docs/en/settings-reference#modelpricing, read 2026-11-10):
 *  - `multiplier`: a number greater than 0 and at most 10, applied to every
 *    cost Claude Code computes, a row's included. Anything else is ignored.
 *  - `overrides`: model id to a row of rates, USD per million tokens, each 0
 *    to 10000. Read again from the 2.1.334 binary (2026-12-02): `input`,
 *    `output` and `cacheRead` required; `cacheWrite5m` and `cacheWrite1h`
 *    price 5-minute and 1-hour writes, and the older `cacheWrite` is the
 *    price for whichever of those two is not set ("set cacheWrite5m and
 *    cacheWrite1h, or cacheWrite as the price for whichever of them is not
 *    set"). A row that leaves a write lifetime without a price, or any rate
 *    out of range, is ignored: Claude Code skips it. An optional
 *    `longPrompt` (`abovePromptTokens`, a positive whole number, and all
 *    five rates: input, output, cacheRead, cacheWrite5m, cacheWrite1h; no
 *    `cacheWrite` fallback there) prices a request whose prompt (input,
 *    cache reads and cache writes) is over `abovePromptTokens`, the whole
 *    request at those rates; a malformed one fails the row. A row is
 *    otherwise charged as written: no fast-mode or US-only surcharge. Web
 *    searches keep their list fee. Rows written for older versions (all
 *    four of input, output, cacheRead, cacheWrite) price as before.
 *    A Claude Code gateway's `pricing.overrides` (`cache_write_5m`,
 *    `cache_write_1h`, `cache_write`, `long_prompt`) reach Claude Code as
 *    rows of this shape: `cacheWrite` at the 5-minute rate, plus
 *    `cacheWrite5m` / `cacheWrite1h` when the two differ, and `longPrompt`.
 *  - A key that spells a Claude model (`claude-sonnet-4-6`, its Bedrock or
 *    Vertex id) covers every dated and provider spelling of that model; any
 *    other key (a gateway alias) only its exact id, which wins over a
 *    model's row.
 *  - Managed sources only: user, project and local settings never set it.
 *    Here, the managed settings files (effective.ts managedSettingsPaths:
 *    managed-settings.json, then managed-settings.d/*.json in alphabetical
 *    order, nested blocks merged key by key). MDM profiles and
 *    server-managed settings are not read.
 */
import type { ModelPricing } from "./pricing.js";
/** A contracted row: its rates, and its own long-prompt tier when it sets one. */
export interface OrgRow extends ModelPricing {
    /** `longPrompt`: these rates for a prompt over `over` tokens (`abovePromptTokens`). */
    long?: {
        over: number;
        rates: ModelPricing;
    };
}
export interface OrgRates {
    /** Scales every Claude cost, a row's included (1 when unset). */
    multiplier: number;
    /** Rows by their exact key, lowercased. */
    exact: Map<string, OrgRow>;
    /** Rows keyed by a Claude model, by that model's canonical id. */
    models: Map<string, OrgRow>;
    /** The files that set it. */
    sources: string[];
    /** Fingerprint of the rates in force: cached dollars priced under other rates are stale. */
    key: string;
}
/**
 * One Claude model, however a provider spells it: "claude-sonnet-4-6" for
 * claude-sonnet-4-6-20260101, claude-sonnet-4-6[1m],
 * us.anthropic.claude-sonnet-4-6-v1:0 and claude-sonnet-4-6@20260101.
 * Undefined for an id that is not a Claude model's.
 */
export declare function canonicalClaude(id: string): string | undefined;
/** `modelPricing` from merged managed settings, as Claude Code keeps it; undefined when it changes nothing. */
export declare function parseOrgRates(value: unknown, sources?: string[]): OrgRates | undefined;
/** The merged `modelPricing` of the managed settings files, and which files set it. */
export declare function readOrgRates(env?: NodeJS.ProcessEnv): OrgRates | undefined;
/** The merged `modelPricing` of `paths`, in order (the base file, then the drop-ins). */
export declare function readOrgRatesFrom(paths: string[]): OrgRates | undefined;
/**
 * The organization's rates in force, read once per process (and again when
 * the variables that move the managed files change). The hook's cost: a
 * stat of the managed folder and its drop-in folder, once.
 */
export declare function orgRates(env?: NodeJS.ProcessEnv): OrgRates | undefined;
/**
 * `fn` with the organization's rates read once: every request a report
 * prices asks for them (rateCard), and reading the two variables that move
 * them is most of that (285 ms of a 1.5 s `subagents` on the author's
 * machine, about 150k requests). Nothing in a report's run changes them.
 */
export declare function withOrgRatesHeld<T>(fn: () => T): T;
/** Forget what orgRates read (tests that rewrite a managed file in place). */
export declare function resetOrgRates(): void;
/** The row that prices `model`: its exact key first, then its Claude model's. */
export declare function orgRowFor(rates: OrgRates, model: string): OrgRow | undefined;
/** Whether the organization's rates reach `model`: a row of its own, or a Claude model under the multiplier. */
export declare function orgApplies(rates: OrgRates | undefined, model: string | undefined): boolean;
/**
 * How a report's dollars were priced, for its heading: "at list prices", or
 * "at your organization's rates" where managed settings set `modelPricing`
 * (Claude models at those rates, any other provider's at list).
 */
export declare function priceBasis(plural?: boolean, env?: NodeJS.ProcessEnv): string;
/**
 * The line a report adds where the organization's rates are in force:
 * which files set them and what they are. Undefined at list prices.
 */
export declare function orgRatesLine(env?: NodeJS.ProcessEnv): string | undefined;
/**
 * The managed sources Claude Code reads before the managed settings files,
 * found on this machine. Read from the 2.1.321 binary: the policy origin is
 * server-managed settings when present, else an MDM profile (a macOS
 * managed-preferences plist, the Windows HKLM policy key), else the files,
 * and by default only the first source found counts ("first-wins"): with
 * either of the others present, Claude Code prices at their modelPricing,
 * or at list, never at the files'. context-doctor reads neither's rates (the
 * server-managed copy, `remote-settings.json` in Claude Code's folder, is an
 * undocumented, signed cache); this only says that one is there, and leaves
 * out a copy that parses and never names modelPricing while the files set
 * none either (both price at list then). The
 * Windows key is not looked up (it needs reg.exe).
 */
export declare function managedSourcesAhead(env?: NodeJS.ProcessEnv, home?: string, prefs?: string): string[];
/**
 * The line a report adds when Claude Code may take its rates from a source
 * context-doctor does not read: undefined when none is on this machine.
 */
export declare function managedSourcesLine(env?: NodeJS.ProcessEnv, home?: string, prefs?: string): string | undefined;
