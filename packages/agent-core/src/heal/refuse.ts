// Edits refused before they run (SPEC §7.2): an edit to a path the policy forbids whatever the
// content (a test file under source_only, a denied path, anything under .github/...) is never sent
// to the runner. The model is told at once, so nothing has to be undone, rather than learning from
// the next turn's feedback, which a small model often doesn't act on (seen with qwen3). The full
// policy still checks every edit and the submission; this only refuses earlier.
import { buildChange, checkChanges, type EffectivePolicy } from "@pipeheal/policy";

/** Rules a path alone decides: no content can make such an edit pass. */
const PATH_RULES = new Set([
  "INV-GITHUB-DIR",
  "INV-PATH",
  "INV-SECRETS",
  "paths.deny",
  "paths.allow",
  "tests.mode",
]);
const EDIT_TOOLS = new Set(["apply_edit", "write_file"]);

export interface RefusedEdit {
  path: string;
  ruleId: string;
  message: string;
}

/** The edits among `calls` (protocol-shaped) that the policy refuses by their path alone. */
export function refusedEdits(
  calls: readonly Record<string, unknown>[],
  policy: EffectivePolicy,
): RefusedEdit[] {
  const refused: RefusedEdit[] = [];
  for (const call of calls) {
    const { tool, path } = call;
    if (typeof tool !== "string" || !EDIT_TOOLS.has(tool) || typeof path !== "string") continue;
    // Any one-line change of an ordinary text file: only the path can break these rules.
    const change = buildChange({
      path,
      old: { kind: "text", content: "a\n", mode: "100644" },
      new: { kind: "text", content: "b\n", mode: "100644" },
    });
    const violation = checkChanges([change], policy).find((v) => PATH_RULES.has(v.ruleId));
    if (violation === undefined) continue;
    refused.push({
      path,
      ruleId: violation.ruleId,
      // A denied path's glob may come from .pipeheal.yml: never quoted (P5.8 L5).
      message:
        violation.ruleId === "paths.deny" ? `${path} matches a denied path.` : violation.message,
    });
  }
  return refused;
}
