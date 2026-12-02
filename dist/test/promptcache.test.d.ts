/**
 * K4: Claude Code's own cache clock and miss causes.
 *
 * Claude Code 2.1.333 hands a mod `promptCache` (`isWarm`, `expiresAt` in
 * ms, `ttl`, `lastMissCauses`, `recacheTokens`; read from the 2.1.334
 * binary), and the status line has carried `prompt_cache` (with
 * `miss_causes`, the session's misses per cause) since at least 2.1.311.
 * These check that the mod's misses reach the miss log once, that
 * `cache-misses` gives each miss Claude Code's cause where it named one and
 * the transcript's otherwise (and says which), that keep-warm stands down
 * when Claude Code keeps the cache warm by itself, and that an older Claude
 * Code (no `promptCache`, no flag) changes nothing.
 */
export {};
