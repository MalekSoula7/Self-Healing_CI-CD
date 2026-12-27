// What a person approves before anything is pushed (D23, SPEC §15 H1): the change as the server
// rebuilt it from GitHub's originals, never the diff the runner reported. It is shown whole or the
// fix isn't pushed: a cut diff could hide what matters.
//
// Rendered line by line, so that nothing in one line can hide another (P5.8 re-check M1, M2):
// - added lines are shown exactly as they will be committed. One that looks like a secret (it
//   would have to be redacted) or holds an invisible or direction-changing character (it would
//   read differently from what runs) refuses the fix;
// - every other line (file headers, context, removed lines) is redacted on its own, and its
//   invisible characters are shown as escapes.
import { redactLog, renderChange } from "@pipeheal/agent-core";
import { MAX_REVIEW_DIFF_CHARS } from "@pipeheal/db";
import type { Change } from "@pipeheal/policy";

export type ReviewDiff = { ok: true; text: string } | { ok: false; reason: string };

const TOO_LARGE = { ok: false, reason: "the fix is too large to show whole for approval" } as const;
const SECRET = {
  ok: false,
  reason: "the fix adds text that looks like a secret, so it can't be shown for approval",
} as const;
const HIDDEN = {
  ok: false,
  reason: "the fix adds invisible or direction-changing characters, so it can't be shown as it is",
} as const;

/**
 * Code points that render as nothing, break a line, or reorder text, by Unicode category: format
 * characters (bidi marks and isolates, zero-width characters, soft hyphen, the BOM, interlinear
 * annotation, musical formatting, tags), controls, and line and paragraph separators. Then the
 * characters that look blank though they are letters or marks, some of them valid in identifiers
 * (the "invisible backdoor": U+3164 HANGUL FILLER): Hangul fillers, the combining grapheme joiner,
 * the braille blank and variation selectors (P5.8 re-check M2).
 */
const INVISIBLE_CATEGORY = /^[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]$/u;
const BLANK_LOOKING = new Set([0x034f, 0x115f, 0x1160, 0x2800, 0x3164, 0xffa0]);

function isHidden(char: string): boolean {
  if (char === "\t") return false;
  if (INVISIBLE_CATEGORY.test(char)) return true;
  const code = char.codePointAt(0) ?? 0;
  return (
    BLANK_LOOKING.has(code) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xe0100 && code <= 0xe01ef)
  );
}

function hasHidden(text: string): boolean {
  for (const char of text) {
    if (isHidden(char)) return true;
  }
  return false;
}

/** Hidden code points as visible escapes, e.g. ⟦U+202E⟧. */
function escaped(text: string): string {
  let out = "";
  for (const char of text) {
    const code = (char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
    out += isHidden(char) ? `⟦U+${code}⟧` : char;
  }
  return out;
}

/** A file's own line ending isn't part of what the reviewer reads (a CRLF file stays CRLF). */
function withoutCr(text: string): string {
  return text.endsWith("\r") ? text.slice(0, -1) : text;
}

/** A line the fix doesn't add: redacted on its own, its hidden characters escaped. */
function shown(line: string): string {
  return escaped(redactLog(withoutCr(line)).text);
}

function looksSecret(text: string): boolean {
  return Object.keys(redactLog(text).redactions).length > 0;
}

function side(change: Change, which: "old" | "new"): string {
  const kind = which === "old" ? change.oldKind : change.newKind;
  if (kind === "absent") return "/dev/null";
  return which === "old" ? `a/${change.oldPath ?? change.path}` : `b/${change.path}`;
}

/** One change's lines, or why the fix can't be shown. */
function renderLines(change: Change): string[] | ReviewDiff {
  if (change.isBinary || change.hunks.length === 0) {
    // No line content: a binary, symlink, submodule or mode change, which the policy refuses.
    return renderChange(change).split("\n").filter(Boolean).map(shown);
  }
  const lines: string[] = [];
  if (change.oldPath !== null) {
    lines.push(shown(`rename from ${change.oldPath}`), shown(`rename to ${change.path}`));
  }
  if (change.modeChanged) lines.push(shown(`File mode changed: ${change.path}`));
  lines.push(shown(`--- ${side(change, "old")}`), shown(`+++ ${side(change, "new")}`));
  for (const hunk of change.hunks) {
    lines.push(
      `@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`,
    );
    for (const line of hunk.lines) {
      if (line.type !== "add") {
        lines.push(`${line.type === "del" ? "-" : " "}${shown(line.text)}`);
        continue;
      }
      const text = withoutCr(line.text);
      if (hasHidden(text)) return HIDDEN;
      if (looksSecret(text)) return SECRET;
      lines.push(`+${text}`);
    }
  }
  return lines;
}

export function reviewDiff(changes: readonly Change[]): ReviewDiff {
  if (changes.length === 0) return { ok: false, reason: "the fix changes nothing" };
  // Patterns that span lines (a private key's armor) are looked for across all added lines too.
  const added = changes
    .flatMap((change) => change.hunks.flatMap((hunk) => hunk.lines))
    .filter((line) => line.type === "add")
    .map((line) => line.text)
    .join("\n");
  if (added.length > MAX_REVIEW_DIFF_CHARS) return TOO_LARGE;
  if (looksSecret(added)) return SECRET;
  let text = "";
  for (const change of changes) {
    const lines = renderLines(change);
    if (!Array.isArray(lines)) return lines;
    text += `${lines.join("\n")}\n`;
    if (text.length > MAX_REVIEW_DIFF_CHARS) return TOO_LARGE;
  }
  return { ok: true, text };
}
