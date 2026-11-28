/**
 * Always-on optimization: a local reverse proxy that sits between your app
 * and the Anthropic/OpenAI APIs. Every request's message history is optimized
 * in flight (dedupe, trim stale tool results, strip base64) before being
 * forwarded — no code changes in your app, just a base-URL env var:
 *
 *   ANTHROPIC_BASE_URL=http://127.0.0.1:8787        (Anthropic SDKs)
 *   OPENAI_BASE_URL=http://127.0.0.1:8787/v1        (OpenAI SDKs)
 *
 * API keys pass through untouched in headers — the proxy stores nothing and
 * talks only to the official upstream endpoints (overridable for testing).
 * Streaming responses are piped through unchanged.
 */
import http from "node:http";
import { OptimizeOptions } from "./optimize.js";
export interface ProxyOptions extends OptimizeOptions {
    /** Per-model-prefix overrides; first match wins, global options otherwise. */
    routes?: RouteConfig[];
    port?: number;
    /**
     * Bind address. Defaults to 127.0.0.1 — the proxy relays authenticated
     * traffic and exposes /stats, so it must not listen on the network unless
     * the user explicitly opts in (e.g. --host 0.0.0.0 inside a container).
     */
    host?: string;
    /**
     * When set, every request except /health must arrive under the path prefix
     * `/t/<token>/`, which is stripped before routing. This is what makes the
     * proxy safe to put on a public URL (a tunnel) for apps whose servers call
     * the base URL, such as Cursor with your own OpenAI key: those apps can set a
     * URL but not a header, so the secret rides in the path. Compared with
     * constant time; a wrong or missing prefix gets 401 and no upstream call.
     */
    token?: string;
    /**
     * Host names besides loopback, an IP address and `host` that requests may
     * name in their Host header (comma list; also CONTEXT_DOCTOR_ALLOWED_HOSTS;
     * `*` for any), and origins a browser page may call from besides loopback
     * ones (also CONTEXT_DOCTOR_ALLOWED_ORIGINS). A page that rebinds its own
     * name to 127.0.0.1 is refused, as by the MCP server's --http (httpguard.ts).
     * With a token, Host is not checked: the token is the guard, and a tunnel's
     * name is whatever it is.
     */
    allowedHosts?: string;
    allowedOrigins?: string;
    /**
     * Autopilot: instead of the general strategies, run only the cache-aware
     * stale-tool-output clearing (autoclear.ts), which replays of real sessions
     * showed never costs more than it saves. Anthropic Messages, OpenAI Chat
     * Completions and OpenAI Responses requests; everything else passes through.
     */
    autopilot?: boolean;
    /** Where autopilot remembers cleared tool results across restarts. */
    autopilotStatePath?: string;
    /** While this file exists, autopilot forwards every request unchanged (instant, restart-free off switch). */
    autopilotPauseFile?: string;
    anthropicUpstream?: string;
    openaiUpstream?: string;
    googleUpstream?: string;
    /** Where Codex signed in with ChatGPT is relayed (testing); see the handler. */
    chatgptUpstream?: string;
    /**
     * Add a conversation prompt_cache_key to OpenAI requests that lack one
     * (cachekey.ts). Default: on toward api.openai.com, off toward any other
     * OpenAI-compatible upstream, which may reject the field;
     * CONTEXT_DOCTOR_CACHE_KEY=0 or 1 overrides.
     */
    promptCacheKey?: boolean;
    /**
     * Largest request body accepted, in bytes (default 100 MB). The body is
     * held in memory to be read as JSON; past this a request gets 413 rather
     * than taking the proxy (and every agent behind it) down.
     */
    maxBodyBytes?: number;
    /**
     * Where the plan's rate-limit readings from Anthropic's replies go (the
     * `anthropic-ratelimit-unified-5h-*` / `-7d-*` headers a claude.ai sign-in
     * gets, and `-7d_oi-*`, the Fable limit, where the account has it): the
     * limits ledger `context-doctor limits` reads, by default.
     * CONTEXT_DOCTOR_NO_LIMITS_LOG=1 keeps none.
     */
    limitsLogPath?: string;
}
/** Default request body cap: far above any real request (a 1M-token context is ~4 MB of JSON, images aside). */
export declare const DEFAULT_MAX_BODY_BYTES: number;
/** Reported by /health so `autopilot status` can tell an outdated service from a current one. */
export declare const PROXY_VERSION = "0.53.0";
/**
 * Remove a leading `/t/<token>` from a request path, or return undefined when
 * the prefix is absent or the token differs. The comparison is constant time
 * so the token cannot be guessed a character at a time.
 */
export declare function stripToken(url: string, token: string): string | undefined;
/**
 * Where a request goes. The endpoints we optimize are fixed; EVERY other path
 * is forwarded untouched, because a client routed through the proxy (Claude
 * Code under autopilot, an SDK) also lists models, uploads files, counts
 * tokens. Until 0.24 those got a 404 and broke the feature for that client.
 * Unknown paths go to Anthropic when the request says it is one (Anthropic
 * clients always send anthropic-version, or x-api-key; OAuth calls send
 * anthropic-beta; Anthropic keys and tokens start sk-ant-), else to OpenAI.
 * Under autopilot the default flips: Claude Code is the client it is
 * installed for, and a Bearer-only request from it (its OAuth token) sent to
 * OpenAI would hand an Anthropic credential to another company. There only a
 * request carrying an OpenAI-style key (sk-..., not sk-ant-...) goes to OpenAI.
 * Google's Gemini API (GOOGLE_GEMINI_BASE_URL) is recognised by its key
 * header, its /v1beta paths, or a `model:method` path such as
 * /v1/models/gemini-3-pro:generateContent.
 */
export declare function upstreamFor(url: string, opts: ProxyOptions, headers?: http.IncomingHttpHeaders): string;
export declare function isGeminiRequest(url: string, headers?: http.IncomingHttpHeaders): boolean;
/**
 * A request path as the log may show it. Gemini's REST API takes its key in
 * the query (`?key=AIza…`), and the log is a file on disk (autopilot's
 * service writes it beside settings.json): a key there outlives the request.
 */
export declare function logUrl(url: string): string;
/**
 * What to say when the proxy listens beyond this machine with no token:
 * anyone who can reach the address can relay through it (with their own
 * keys) and read /stats. Inside a container that is the point (`--host
 * 0.0.0.0` with the port published to the host only), so it is said, not
 * refused. Undefined on a loopback address or with a token.
 */
export declare function exposureWarning(host: string, token?: string): string | undefined;
/** The model a Gemini request names in its path (…/models/<model>:generateContent). */
export declare function geminiModelFromUrl(url: string): string | undefined;
export interface ProxyStats {
    startedAt: string;
    requests: number;
    optimizedRequests: number;
    tokensBefore: number;
    tokensAfter: number;
    tokensSaved: number;
    /** USD saved on input tokens, when the request's model has a known price. */
    estUsdSaved: number;
    /** Exact usage reported by upstream responses (both providers, incl. SSE). */
    upstreamInputTokens: number;
    upstreamOutputTokens: number;
    /** Prompt-cache advisories observed on live traffic (unique, capped). */
    advice: string[];
    /** Cache reads/writes reported upstream (Anthropic), so autopilot's effect on the cache is visible. */
    upstreamCacheReadTokens: number;
    upstreamCacheWriteTokens: number;
    /** OpenAI's cached_tokens: the part of upstreamInputTokens its responses say was read from cache. */
    openaiCachedTokens: number;
    /** OpenAI's cache_write_tokens (GPT-5.6+): input billed at the write rate (1.25x for 30 minutes, 2.5x for 12 hours). */
    openaiCacheWriteTokens: number;
    /** OpenAI requests sent with a conversation prompt_cache_key the proxy added (cachekey.ts). */
    cacheKeysAdded: number;
    autopilot?: {
        enabled: boolean;
        paused: boolean;
        requests: number;
        changedRequests: number;
        batches: number;
        coldBatches: number;
        resultsCleared: number;
        /** Tokens removed from requests, summed over requests (what was not sent). */
        tokensRemoved: number;
        lastReason: string;
    };
}
/** Per-model-prefix strategy overrides for the proxy (`--config`). */
export interface RouteConfig {
    /** Applies when the request body's model starts with this prefix. */
    modelPrefix: string;
    strategies?: OptimizeOptions["strategies"];
    keepRecent?: number;
    maxToolResultTokens?: number;
}
/**
 * Which account a request belongs to, as a salted hash of its credential: the
 * proxy remembers per account whether the API refuses edited history, and
 * never keeps the key itself.
 */
export declare function accountKey(headers: http.IncomingHttpHeaders): string;
export declare function startProxy(opts?: ProxyOptions): http.Server;
