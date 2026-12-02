/**
 * On usage credits now (ROADMAP K3): a Claude window that reads 100% with
 * extra usage on puts every request until its reset on usage credits.
 * `limits` and `budget` say about how much more, as a range between the
 * last 24 hours' dollars and the window's average since it began (the
 * checked pace named when there is one), and `limits` how to cap it; the
 * pace line says the meter is at 100% instead of a % an hour; `fix`'s
 * header says the levers save real dollars now. Nothing with extra usage
 * off or under 100%; nothing in the hook.
 */
export {};
