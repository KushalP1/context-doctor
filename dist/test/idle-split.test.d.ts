/**
 * J4: Claude Code's own idle compaction, counted before we advise. Claude
 * Code 2.1.332 compacts an idle session under 70% of the limits too, so the
 * cold returns it would take (a 1-hour cache, 200k+ tokens, limits under
 * 70%, 2.1.332+) are said apart from the user's own, in `savings`, `fix` and
 * `cache-misses`; `doctor` says when 2.1.332+ sessions sat idle in that case
 * and none was compacted while idle. A hand-split fixture, and the doctor
 * line on and off.
 */
export {};
