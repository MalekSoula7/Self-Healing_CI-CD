// A submission must be exactly what the model's recorded edits make of the healed commit (SPEC
// §5.4, P5.8 M1): anything else on the runner (code under test, a setup step, a command that
// rewrites files) never reaches a pull request. The edits are the calls the server stored before
// the runner saw them. The runner says which succeeded, so it can leave one out, never add one.
// The healer can't delete files, so a deletion is never the model's.
import { toolCallSchema, type Submission, type ToolCall } from "@pipeheal/shared/protocol";
import { z } from "zod";

export type RecordedEdit = Extract<ToolCall, { tool: "apply_edit" | "write_file" }>;

const resultSchema = z.object({ callId: z.string(), ok: z.boolean() });

interface Event {
  type: string;
  payload: unknown;
}

/** The edits that succeeded, in the order the runner carried them out. */
export function recordedEdits(events: readonly Event[]): RecordedEdit[] {
  const succeeded = new Set<string>();
  for (const { type, payload } of events) {
    if (type !== "TOOL_RESULT") continue;
    const result = resultSchema.safeParse(payload);
    if (result.success && result.data.ok) succeeded.add(result.data.callId);
  }
  const edits: RecordedEdit[] = [];
  for (const { type, payload } of events) {
    if (type !== "TOOL_CALL") continue;
    const call = toolCallSchema.safeParse(payload);
    if (!call.success || !succeeded.has(call.data.callId)) continue;
    if (call.data.tool === "apply_edit" || call.data.tool === "write_file") edits.push(call.data);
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
  for (const edit of edits) {
    if (edit.tool === "write_file") {
      rebuilt.set(edit.path, edit.content);
      continue;
    }
    const text = rebuilt.get(edit.path) ?? base(edit.path);
    const next = text === null ? null : applied(text, edit.oldStr, edit.newStr);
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
