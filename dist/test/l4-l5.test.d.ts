/**
 * L4: count deferred tools, not servers. Claude Code keeps most of a server's
 * tools behind tool search one by one and sends a few whole (the author's
 * Dec 4 Desktop session: claude-artifacts 7 of 41, Claude Docs 3 of 8), and
 * the mod called a server deferred only when every tool was. The mod now
 * records per server the tools kept behind tool search and the ones it moved;
 * `doctor` names the tools sent whole by count, most first; a line from an
 * older plugin is filled in from the session's own transcript; and the
 * desktop-tools-defer lever prices only the tools still sent whole.
 *
 * L5: Claude Code 2.1.334's third idle-compaction notice, "Compacted because
 * the prompt cache expired, using a summary written earlier", is Claude
 * Code's own compaction: counted as one, and the return is not offered
 * `/compact`.
 */
export {};
