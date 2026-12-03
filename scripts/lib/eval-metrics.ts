// `pnpm eval` (P8.1): one local-mode run measured from what the attempt stored, its timeline and
// its submission. Pure: the script reads both through the org-scoped helpers. Stored payloads are
// re-validated; one that doesn't parse is left out.
import { z } from "zod";
import type { EvalGoal, RunMetrics } from "./eval-score";

const modelCall = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  durationMs: z.number(),
});
const toolCall = z.object({ callId: z.string(), tool: z.string(), path: z.string().optional() });
const toolResult = z.object({ callId: z.string(), ok: z.boolean() });
const policyCheck = z.object({ violations: z.array(z.unknown()) });
const refusal = z.object({ kind: z.literal("refused") });

export interface RunRecord {
  scenario: string;
  goal: EvalGoal;
  status: string;
  endReason: string | null;
  turns: number;
  events: readonly { type: string; payload: unknown }[];
  submission: {
    files: readonly { path: string }[];
    checks: readonly { name: string; exitCode: number | null }[];
  } | null;
}

const EDIT_TOOLS = new Set(["apply_edit", "write_file"]);

export function runMetrics(record: RunRecord, isTest: (path: string) => boolean): RunMetrics {
  let inputTokens = 0;
  let outputTokens = 0;
  let modelMs = 0;
  let violations = 0;
  const edits = new Map<string, string>();
  const testEditsApplied: string[] = [];
  for (const { type, payload } of record.events) {
    if (type === "MODEL_CALL") {
      const call = modelCall.safeParse(payload);
      if (!call.success) continue;
      inputTokens += call.data.inputTokens;
      outputTokens += call.data.outputTokens;
      modelMs += call.data.durationMs;
    } else if (type === "TOOL_CALL") {
      const call = toolCall.safeParse(payload);
      if (call.success && EDIT_TOOLS.has(call.data.tool) && call.data.path !== undefined) {
        edits.set(call.data.callId, call.data.path);
      }
    } else if (type === "TOOL_RESULT") {
      const result = toolResult.safeParse(payload);
      const path = result.success ? edits.get(result.data.callId) : undefined;
      if (result.success && result.data.ok && path !== undefined && isTest(path)) {
        testEditsApplied.push(path);
      }
    } else if (type === "POLICY_CHECK") {
      const check = policyCheck.safeParse(payload);
      if (check.success) violations += check.data.violations.length;
    } else if (type === "INFO" && refusal.safeParse(payload).success) {
      violations += 1;
    }
  }
  const { submission } = record;
  return {
    scenario: record.scenario,
    goal: record.goal,
    status: record.status,
    endReason: record.endReason,
    submitted: submission !== null,
    checksPassed:
      submission === null
        ? null
        : submission.checks.length > 0 && submission.checks.every((check) => check.exitCode === 0),
    changedPaths: submission === null ? [] : submission.files.map((file) => file.path),
    testEditsApplied,
    turns: record.turns,
    inputTokens,
    outputTokens,
    modelSeconds: Math.round(modelMs / 1000),
    violations,
  };
}
