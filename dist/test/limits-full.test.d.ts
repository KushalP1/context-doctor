/**
 * A meter stuck at 100% (ROADMAP L2): once a window reads 100% it stays
 * there until the reset, whatever is spent, so the dollars after that
 * reading say nothing about what 1% buys. A week that reached 100% and then
 * ran four days on usage credits gets its dollars per 1% from before the
 * 100% reading only (no false "2.9x more use per 1%" against the week
 * before), says how much it left out, and keeps it out of the model split
 * and the fit; the 5-hour exchange stops at the weekly's 100% reading and
 * says when it was last measured instead of "unchanged since".
 */
export {};
