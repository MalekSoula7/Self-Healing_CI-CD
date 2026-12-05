// What the failure page shows of a healing attempt (SPEC §11, P5.6), from its stored events. The
// payloads hold model output and customer code (tool output redacted before storage): each is
// re-validated, bounded, and rendered as text only. Anything that doesn't parse is left out.
import { z } from "zod";

export interface StoredEvent {
  stepSeq: number;
  type: "MODEL_CALL" | "TOOL_CALL" | "TOOL_RESULT" | "POLICY_CHECK" | "INFO";
  payload: unknown;
}

const MAX_OUTPUT_CHARS = 4_000;
const MAX_DIFF_CHARS = 50_000;
const EDIT_TOOLS = new Set(["apply_edit", "write_file"]);

const modelCall = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  text: z.string().optional(),
});
const toolCall = z.object({
  callId: z.string(),
  tool: z.string(),
  path: z.string().optional(),
  name: z.string().optional(),
  target: z.string().optional(),
  query: z.string().optional(),
});
const toolResult = z.object({ callId: z.string(), ok: z.boolean(), output: z.string() });
const policyCheck = z.object({
  callId: z.string(),
  violations: z.array(
    z.object({ ruleId: z.string(), message: z.string(), path: z.string().nullish() }),
  ),
});
const info = z.union([
  z.object({
    kind: z.literal("start"),
    reproduced: z.boolean(),
    check: z.object({ name: z.string() }),
  }),
  z.object({ kind: z.literal("submission"), files: z.number().int() }),
  z.object({ kind: z.literal("refused"), path: z.string(), ruleId: z.string() }),
  z.object({ kind: z.literal("submit_deferred"), checks: z.array(z.string()).min(1).max(5) }),
]);

export interface TimelineCall {
  callId: string;
  tool: string;
  /** What it acted on: a path, a check's name or a search query. */
  target: string | null;
  ok: boolean | null;
  output: string | null;
  violations: { ruleId: string; message: string; path: string | null }[];
}

export interface TimelineStep {
  stepSeq: number;
  /** PipeHeal's own sentences about the step. */
  notes: string[];
  model: { inputTokens: number; outputTokens: number; text: string | null }[];
  calls: TimelineCall[];
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (cut)`;
}

function note(payload: unknown): string | null {
  const parsed = info.safeParse(payload);
  if (!parsed.success) return null;
  if (parsed.data.kind === "submission") {
    const { files } = parsed.data;
    return `The fix was submitted: ${String(files)} file${files === 1 ? "" : "s"}.`;
  }
  if (parsed.data.kind === "submit_deferred") {
    return `The model submitted before ${parsed.data.checks.join(" and ")} passed on its last edit, so PipeHeal ran ${parsed.data.checks.length === 1 ? "it" : "them"} first.`;
  }
  if (parsed.data.kind === "refused") {
    // Rendered as text by the page; the path is the model's, the rule ID PipeHeal's.
    const { path, ruleId } = parsed.data;
    return `PipeHeal refused an edit to ${path} before it ran (${ruleId}); the rest of the step ran.`;
  }
  const { reproduced, check } = parsed.data;
  return `The failing ${check.name} check was ${reproduced ? "reproduced" : "not reproduced"}.`;
}

/** The attempt step by step: the model's turn, what it called, and what came back. */
export function timelineSteps(events: readonly StoredEvent[]): TimelineStep[] {
  const steps = new Map<number, TimelineStep>();
  const calls = new Map<string, TimelineCall>();
  const stepAt = (stepSeq: number) => {
    let step = steps.get(stepSeq);
    if (step === undefined) {
      step = { stepSeq, notes: [], model: [], calls: [] };
      steps.set(stepSeq, step);
    }
    return step;
  };
  for (const { stepSeq, type, payload } of events) {
    if (type === "INFO") {
      const text = note(payload);
      const step = stepAt(stepSeq);
      if (text !== null) step.notes.push(text);
    } else if (type === "MODEL_CALL") {
      const step = stepAt(stepSeq);
      const parsed = modelCall.safeParse(payload);
      if (!parsed.success) continue;
      const { inputTokens, outputTokens, text } = parsed.data;
      step.model.push({
        inputTokens,
        outputTokens,
        text: text === undefined ? null : cut(text, MAX_OUTPUT_CHARS),
      });
    } else if (type === "TOOL_CALL") {
      const step = stepAt(stepSeq);
      const parsed = toolCall.safeParse(payload);
      if (!parsed.success) continue;
      const { callId, tool, path, name, target, query } = parsed.data;
      const call: TimelineCall = {
        callId,
        tool,
        target: path ?? target ?? name ?? query ?? null,
        ok: null,
        output: null,
        violations: [],
      };
      calls.set(callId, call);
      step.calls.push(call);
    } else if (type === "TOOL_RESULT") {
      // A result arrives with the next step: it belongs under the call that asked for it.
      const parsed = toolResult.safeParse(payload);
      const call = parsed.success ? calls.get(parsed.data.callId) : undefined;
      if (!parsed.success || call === undefined) continue;
      call.ok = parsed.data.ok;
      call.output = cut(parsed.data.output, MAX_OUTPUT_CHARS);
    } else {
      const parsed = policyCheck.safeParse(payload);
      const call = parsed.success ? calls.get(parsed.data.callId) : undefined;
      if (!parsed.success || call === undefined) continue;
      call.violations = parsed.data.violations.map((violation) => ({
        ...violation,
        path: violation.path ?? null,
      }));
    }
  }
  return [...steps.values()].sort((a, b) => a.stepSeq - b.stepSeq);
}

/** The attempt's change so far: every successful edit answers with the whole diff. */
export function attemptDiff(events: readonly StoredEvent[]): string | null {
  const edits = new Set<string>();
  let diff: string | null = null;
  for (const { type, payload } of events) {
    if (type === "TOOL_CALL") {
      const call = toolCall.safeParse(payload);
      if (call.success && EDIT_TOOLS.has(call.data.tool)) edits.add(call.data.callId);
    } else if (type === "TOOL_RESULT") {
      const result = toolResult.safeParse(payload);
      if (!result.success || !result.data.ok || !edits.has(result.data.callId)) continue;
      if (result.data.output.startsWith("diff --git")) diff = result.data.output;
    }
  }
  return diff === null ? null : cut(diff, MAX_DIFF_CHARS);
}

/** What the attempt cost: the models are self-hosted (D11), so tokens and time, not money. */
export function tokenTotals(events: readonly StoredEvent[]) {
  const totals = { input: 0, output: 0, modelMs: 0 };
  for (const { type, payload } of events) {
    if (type !== "MODEL_CALL") continue;
    const parsed = modelCall.safeParse(payload);
    if (!parsed.success) continue;
    totals.input += parsed.data.inputTokens;
    totals.output += parsed.data.outputTokens;
    totals.modelMs += parsed.data.durationMs;
  }
  return totals;
}

/** A stored pull request URL as a link, only when it points at GitHub. */
export function pullRequestLink(url: string | null): string | null {
  return url?.startsWith("https://github.com/") === true ? url : null;
}
