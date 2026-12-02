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
export {};
