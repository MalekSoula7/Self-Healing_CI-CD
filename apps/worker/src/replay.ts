// A submission must be exactly what the model's recorded edits make of the healed commit (SPEC
// §5.4, P5.8 M1): anything else on the runner (code under test, a setup step, a command that
// rewrites files) never reaches a pull request. The edits are the calls the server stored before
// the runner saw them. The runner says which failed; the server checks that each could have, so
// the runner can neither add an edit nor quietly leave out one the model made, such as a revert.
// The healer can't delete files, so a deletion is never the model's.
import { LIMITS, toolCallSchema, type Submission, type ToolCall } from "@pipeheal/shared/protocol";
import { z } from "zod";

export type RecordedEdit = Extract<ToolCall, { tool: "apply_edit" | "write_file" }> & {
  /** What the runner reported. */
  ok: boolean;
};

const resultSchema = z.object({ callId: z.string(), ok: z.boolean() });

interface Event {
  type: string;
  payload: unknown;
}

/** The edits the runner answered, in the order it carried them out. */
export function recordedEdits(events: readonly Event[]): RecordedEdit[] {
  const answers = new Map<string, boolean>();
  for (const { type, payload } of events) {
    if (type !== "TOOL_RESULT") continue;
    const result = resultSchema.safeParse(payload);
    if (result.success) answers.set(result.data.callId, result.data.ok);
  }
  const edits: RecordedEdit[] = [];
  for (const { type, payload } of events) {
    if (type !== "TOOL_CALL") continue;
    const call = toolCallSchema.safeParse(payload);
    if (!call.success) continue;
    const ok = answers.get(call.data.callId);
    if (ok === undefined) continue;
    if (call.data.tool === "apply_edit" || call.data.tool === "write_file") {
      edits.push({ ...call.data, ok });
    }
  }
  return edits;
}

/** heal-action's apply_edit: `oldStr` exactly once, replaced as plain text. Null otherwise. */
function applied(text: string, oldStr: string, newStr: string): string | null {
  const first = text.indexOf(oldStr);
  if (first === -1 || text.includes(oldStr, first + 1)) return null;
  return text.slice(0, first) + newStr + text.slice(first + oldStr.length);
}

/**
 * Why `files` isn't what `edits` make of the healed commit, or null when it is: the same paths,
 * each with the same content. `base` is a path's text at that commit, null when it has none.
 */
export function replayProblem(
  edits: readonly RecordedEdit[],
  files: Submission["files"],
  base: (path: string) => string | null,
): string | null {
  const rebuilt = new Map<string, string>();
  const submitted = new Set(files.map((file) => file.path));
  // The last successful whole-file write of each path: what came before it can't matter.
  const rewritten = new Map<string, number>();
  edits.forEach((edit, index) => {
    if (edit.ok && edit.tool === "write_file") rewritten.set(edit.path, index);
  });
  for (const [index, edit] of edits.entries()) {
    const text = rebuilt.get(edit.path) ?? base(edit.path);
    const next =
      edit.tool === "write_file"
        ? edit.content
        : text === null
          ? null
          : applied(text, edit.oldStr, edit.newStr);
    if (!edit.ok) {
      if ((rewritten.get(edit.path) ?? -1) > index) continue;
      // The runner's own limits: it refuses to read or to leave a file larger than this.
      const tooLarge =
        (edit.tool === "apply_edit" &&
          text !== null &&
          Buffer.byteLength(text) > LIMITS.fileBytes) ||
        (next !== null && next.length > LIMITS.fileBytes);
      if (next !== null && !tooLarge && submitted.has(edit.path)) {
        return `${edit.path}: an edit reported as failed would have applied`;
      }
      continue;
    }
    if (next === null) return `${edit.path}: the model's edit doesn't apply to the healed commit`;
    rebuilt.set(edit.path, next);
  }
  for (const file of files) {
    if ("deleted" in file) return `${file.path} is deleted, which the healer can't do`;
    const expected = rebuilt.get(file.path);
    if (expected === undefined) return `${file.path} wasn't edited by the model`;
    if (expected !== file.content) return `${file.path} isn't what the model's edits make it`;
    rebuilt.delete(file.path);
  }
  const [missing] = rebuilt.keys();
  return missing === undefined
    ? null
    : `${missing} was edited by the model but isn't in the submission`;
}
