/**
 * Quiet-turn suppression helper (inspired by Orca's NO_REPLY protocol):
 * A scheduled/background monitoring turn whose entire final answer is `NO_REPLY`
 * (optionally wrapped in Markdown emphasis/code ticks or closing punctuation)
 * counts as a silent no-op and can be auto-settled without notifying the user.
 */

export const QUIET_TURN_MARKER = "NO_REPLY";

/**
 * Matches standalone NO_REPLY lines wrapped only in optional Markdown emphasis/backticks
 * and optional trivial closing punctuation (`.`, `!`, `。`, `！`).
 * Rejects any trailing words, Chinese clauses without spaces, identifiers (`NO_REPLY_TOKEN`),
 * colons/hyphens (`NO_REPLY:disk-full`, `NO_REPLY-FAILED`), and fenced code blocks.
 */
const MARKER_LINE = `[\`*_]*${QUIET_TURN_MARKER}[.!。！]*[\`*_]*`;
const ONLY_QUIET_MARKER_LINES = new RegExp(
  `^\\s*${MARKER_LINE}(?:[^\\S\\n]*\\r?\\n\\s*${MARKER_LINE})*\\s*$`,
  "u",
);

const FENCED_CODE_BLOCK = /^\s*(`{3,}|~{3,})/m;

/**
 * Returns true only when the full assistant message is a standalone quiet marker
 * (and not a fenced code block or explanatory prose).
 */
export function isQuietTurnResult(message: string): boolean {
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return false;
  if (FENCED_CODE_BLOCK.test(trimmed)) return false;
  return ONLY_QUIET_MARKER_LINES.test(trimmed);
}
