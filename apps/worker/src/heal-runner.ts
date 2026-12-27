// The healer's model turn (SPEC §7, P4.4) on the self-hosted HEAL_MODEL (D11) with a 16k context
// (D17). Each turn: check the edits the runner just reported against the policy, stop when a cap
// is reached, otherwise rebuild the conversation from the timeline and ask the model for its next
// tool calls. Everything the model returns is read by agent-core and validated again by the turns
// queue; the policy engine, not the prompt, is what enforces the rules.
import {
  HEAL_PROMPT_VERSION,
  HEAL_TOOLS,
  MAX_DEFERRALS,
  buildHealMessages,
  buildHealSystemPrompt,
  editViolations,
  healRuleLines,
  readToolCalls,
  oneLineUntrusted,
  TESTS_HINT,
  refusedEdits,
  type RefusedEdit,
  renderRecentChanges,
  stopReason,
  type HealBrief,
  type TimelineEvent,
} from "@pipeheal/agent-core";
import { forSystem, recentChangesRecordSchema, retryFeedbackSchema, type Db } from "@pipeheal/db";
import { effectivePolicy, type EffectivePolicy } from "@pipeheal/policy";
import type { Logger } from "@pipeheal/shared/logger";
import {
  LIMITS,
  attemptCommandsSchema,
  deferredSubmitSchema,
  refusedCallSchema,
  toolCallSchema,
  toolResultSchema,
  type RefusedCall,
  type ToolCall,
} from "@pipeheal/shared/protocol";
import type { OllamaChatResponse, OllamaClient, OllamaMessage } from "./ollama";
import type { ModelCallSummary, PolicyCheck, TurnResult, TurnRunner } from "./queues/turns";

/** HEAL_MODEL's context window (D17), and the room kept for its answer and thinking. */
export const HEAL_CONTEXT_TOKENS = 16_384;
export const HEAL_ANSWER_TOKENS = 4_096;
/**
 * One heal call's time limit: a full answer (about 150 s at the 3060's ~27 tokens/s) plus reading
 * a long prompt fits, where the client's 180 s default didn't always (P5.7 eval). Never more than
 * what is left of the attempt's wall clock (SPEC §15, P4.4 review L5).
 */
export const HEAL_CALL_TIMEOUT_MS = 300_000;
const EDIT_TOOLS = new Set(["apply_edit", "write_file"]);
const NUDGE =
  "Answer by calling exactly one of the tools: a next step, submit_fix when the fix is verified, or give_up with a diagnosis.";
/** How much of an answer without a usable call is replayed to the model with its nudge. */
const REPLAYED_ANSWER_CHARS = 1_000;
/**
 * After an answer cut off at HEAL_ANSWER_TOKENS while thinking. The retry keeps thinking on:
 * without it qwen3 answered submit_fix at once, claiming checks it never ran (P5.7 probe).
 */
const CUT_OFF_NUDGE = `You ran out of room before answering. Keep your reasoning short this time. ${NUDGE}`;

/** Edits refused before they ran: the model's own paths, one line each, as untrusted text. */
function refusalNudge(refused: readonly RefusedEdit[]): string {
  const lines = refused.map((entry) => `[${entry.ruleId}] ${oneLineUntrusted(entry.message, 300)}`);
  return [
    "PipeHeal refused these edits before they ran. Nothing was run from that answer, so there is nothing to undo:",
    ...lines,
    ...(refused.some((entry) => entry.ruleId === "tests.mode") ? [TESTS_HINT] : []),
    `Fix the failure without them: change the source code the failing check tests. ${NUDGE}`,
  ].join(String.fromCharCode(10));
}

export interface HealInputs {
  brief: HealBrief;
  policy: EffectivePolicy;
  /** The policy without the repository's `.pipeheal.yml`: what the system prompt may quote. */
  trustedPolicy: EffectivePolicy;
  /** When the session opened: the attempt's wall clock starts there. */
  startedAt: Date;
}

export interface HealRunnerDeps {
  client: OllamaClient;
  model: string;
  /** The attempt's brief and effective policy, or null when the attempt is gone. */
  load: (orgId: string, attemptId: string) => Promise<HealInputs | null>;
  logger: Logger;
  now?: () => Date;
}

/** The checks of this step's edit results: the runner returns each edit's cumulative diff. */
export function checkEdits(
  history: readonly TimelineEvent[],
  stepSeq: number,
  policy: EffectivePolicy,
): PolicyCheck[] {
  const editCalls = new Set<string>();
  for (const event of history) {
    if (event.type !== "TOOL_CALL") continue;
    const call = toolCallSchema.safeParse(event.payload);
    if (call.success && EDIT_TOOLS.has(call.data.tool)) editCalls.add(call.data.callId);
  }
  const checks: PolicyCheck[] = [];
  for (const event of history) {
    if (event.type !== "TOOL_RESULT" || event.stepSeq !== stepSeq) continue;
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null) continue;
    const { callId, ok, output } = payload as Record<string, unknown>;
    if (typeof callId !== "string" || ok !== true || typeof output !== "string") continue;
    if (!editCalls.has(callId)) continue;
    const check = editViolations(output, policy);
    // An unreadable diff gets no feedback: the check is guidance, the submission is rechecked.
    if (check.ok) checks.push({ callId, violations: check.violations.slice(0, 50) });
  }
  return checks;
}

/** One field of the model's final answer, within its share of the stored reason. */
const field = (text: string) => (text.length <= 1_200 ? text : `${text.slice(0, 1_197)}...`);

/** Submits already held back for their checks in this attempt. */
function deferralsIn(timeline: readonly TimelineEvent[]): number {
  return timeline.filter(
    (event) => event.type === "INFO" && deferredSubmitSchema.safeParse(event.payload).success,
  ).length;
}

/**
 * The checks a fix must pass after the last edit before a submit counts: the failing one, and the
 * tests too when they are configured (P5.7: a fix passed typecheck and broke the tests the model
 * may not change). Only checks the repository has a command for.
 */
export function requiredChecks(brief: Pick<HealBrief, "commands" | "failingCheck">): string[] {
  return [...new Set([brief.failingCheck, "test"])].filter(
    (check) => brief.commands[check] !== undefined,
  );
}

/**
 * Whether `check` passed in a run after the model's last edit that applied, with at least one
 * edit applied. The runner reports both: guidance for the loop, never proof of a fix.
 */
export function checkedSinceLastEdit(timeline: readonly TimelineEvent[], check: string): boolean {
  const calls = new Map<string, ToolCall>();
  let edited = false;
  let passed = false;
  for (const event of timeline) {
    if (event.type === "TOOL_CALL") {
      const call = toolCallSchema.safeParse(event.payload);
      if (call.success) calls.set(call.data.callId, call.data);
    } else if (event.type === "TOOL_RESULT") {
      const result = toolResultSchema.safeParse(event.payload);
      const call = result.success ? calls.get(result.data.callId) : undefined;
      if (!result.success || call === undefined) continue;
      if (EDIT_TOOLS.has(call.tool) && result.data.ok) {
        edited = true;
        passed = false;
      } else if (call.tool === "run_check" && call.name === check) {
        passed = result.data.ok;
      }
    }
  }
  return edited && passed;
}

/** An answer's calls, split into those that run and the edits the policy refused by path. */
export function splitRefused(
  calls: readonly Record<string, unknown>[],
  refused: readonly RefusedEdit[],
): { kept: Record<string, unknown>[]; dropped: RefusedCall[] } {
  const byPath = new Map(refused.map((edit) => [edit.path, edit]));
  const kept: Record<string, unknown>[] = [];
  const dropped: RefusedCall[] = [];
  for (const call of calls) {
    const { tool, path } = call;
    const edit =
      (tool === "apply_edit" || tool === "write_file") && typeof path === "string"
        ? byPath.get(path)
        : undefined;
    if (edit === undefined || (tool !== "apply_edit" && tool !== "write_file")) {
      kept.push(call);
    } else {
      dropped.push({
        kind: "refused",
        tool,
        path: edit.path,
        ruleId: edit.ruleId,
        message: edit.message.slice(0, 1_000),
      });
    }
  }
  return { kept, dropped };
}

function summary(responses: OllamaChatResponse[], model: string, durationMs: number) {
  const last = responses.at(-1);
  const text = last?.message.content.trim() ?? "";
  const summary: ModelCallSummary = {
    model,
    promptVersion: HEAL_PROMPT_VERSION,
    inputTokens: responses.reduce((sum, r) => sum + (r.prompt_eval_count ?? 0), 0),
    outputTokens: responses.reduce((sum, r) => sum + (r.eval_count ?? 0), 0),
    durationMs,
    ...(text === "" ? {} : { text: text.slice(0, LIMITS.textChars) }),
  };
  return summary;
}

export function healTurnRunner(deps: HealRunnerDeps): TurnRunner {
  const now = deps.now ?? (() => new Date());
  return {
    async next({ orgId, attemptId, stepSeq, history }) {
      const inputs = await deps.load(orgId, attemptId);
      if (inputs === null) return { done: "stopped", reason: "the attempt's context is gone" };
      const { brief, policy, startedAt } = inputs;
      const timeline: TimelineEvent[] = history.map((event) => ({
        type: event.type,
        stepSeq: event.stepSeq,
        payload: event.payload,
      }));
      const policyChecks = checkEdits(timeline, stepSeq, policy);
      const withChecks: TimelineEvent[] = [
        ...timeline,
        ...policyChecks.map((check) => ({
          type: "POLICY_CHECK" as const,
          stepSeq,
          payload: check,
        })),
      ];
      const stop = stopReason({
        history: withChecks,
        limits: {
          maxModelTokens: policy.limits.maxModelTokensPerAttempt,
          maxWallClockMinutes: policy.limits.maxWallClockMinutes,
        },
        startedAt,
        now: now(),
      });
      if (stop !== null) return { done: "stopped", reason: stop, policyChecks };

      const rules = healRuleLines(policy, inputs.trustedPolicy);
      const { messages, overBudget } = buildHealMessages({
        systemPrompt: buildHealSystemPrompt(rules),
        brief,
        history: withChecks,
        tokenBudget: HEAL_CONTEXT_TOKENS - HEAL_ANSWER_TOKENS,
        repoRules: rules.repoFile,
      });
      // Ollama would cut an oversized prompt silently, wrappers and all (review H3).
      if (overBudget) {
        return {
          done: "stopped",
          reason: "the conversation no longer fits the context",
          policyChecks,
        };
      }
      const conversation: OllamaMessage[] = messages;
      const responses: OllamaChatResponse[] = [];
      const started = Date.now();
      // One nudge when the model answers without a usable call, then the loop stops. An answer
      // cut off at the cap was spent thinking (P5.7: qwen3 thought for all 4,096 tokens): the
      // nudge then says so. Thinking stays on (see CUT_OFF_NUDGE).
      // At least a second: a turn only starts while the wall clock has time left (stopReason).
      const callTimeout = () => {
        const left =
          startedAt.getTime() + policy.limits.maxWallClockMinutes * 60_000 - now().getTime();
        return Math.max(1_000, Math.min(HEAL_CALL_TIMEOUT_MS, left));
      };
      for (let attempt = 1; attempt <= 2; attempt++) {
        let response: OllamaChatResponse;
        try {
          response = await deps.client.chat({
            model: deps.model,
            messages: conversation,
            tools: HEAL_TOOLS,
            think: true,
            options: {
              num_ctx: HEAL_CONTEXT_TOKENS,
              num_predict: HEAL_ANSWER_TOKENS,
              temperature: 0.2,
            },
            timeoutMs: callTimeout(),
          });
        } catch (error) {
          // The first call's tokens still count against the cap (review L4).
          if (responses.length === 0) throw error;
          return {
            done: "stopped",
            reason: "the model call failed",
            model: summary(responses, deps.model, Date.now() - started),
            policyChecks,
          };
        }
        responses.push(response);
        const read = readToolCalls(response.message.tool_calls, response.message.content);
        const model = summary(responses, deps.model, Date.now() - started);
        // Counts only: the conversation stays out of the logs.
        deps.logger.info(
          {
            attemptId,
            stepSeq,
            attempt,
            kind: read.kind,
            doneReason: response.done_reason ?? null,
            inputTokens: response.prompt_eval_count ?? 0,
            outputTokens: response.eval_count ?? 0,
          },
          "heal model answered",
        );
        const refused = read.kind === "calls" ? refusedEdits(read.calls, policy) : [];
        // A fix is submitted only once the failing check passed after the last edit (P5.7: the
        // model claimed checks it never ran). The server validates the fix whatever this says.
        const required = requiredChecks(brief);
        const unchecked =
          read.kind === "submit" &&
          required.some((check) => !checkedSinceLastEdit(timeline, check));
        const result = ((): TurnResult | null => {
          switch (read.kind) {
            case "calls": {
              if (refused.length === 0) return { toolCalls: read.calls, model, policyChecks };
              // Only the forbidden edits are refused; the rest of the answer runs, and the model
              // reads the refusal with its results next turn (P5.7: re-asking for the whole
              // answer made it rethink past the answer cap).
              const { kept, dropped } = splitRefused(read.calls, refused);
              // A refusal that can't be stored (a malformed path such as "./src/a.ts") would
              // stop the attempt: the whole answer is asked again instead (review M1).
              const storable = dropped.every((call) => refusedCallSchema.safeParse(call).success);
              if (kept.length === 0 || !storable) return null;
              return { toolCalls: kept, refused: dropped, model, policyChecks };
            }
            case "submit": {
              if (unchecked) {
                // The checks run instead, and the model reads their results next turn: a fix
                // isn't lost because the model skipped them (P5.7 eval: 2 of 24 runs). Capped
                // here, so a deferral's checks always come back to the model (review L1).
                if (deferralsIn(timeline) >= MAX_DEFERRALS) {
                  return {
                    done: "stopped",
                    reason: "the model kept submitting fixes whose checks hadn't passed",
                    model,
                    policyChecks,
                  };
                }
                const pending = required.filter((check) => !checkedSinceLastEdit(timeline, check));
                // Always valid: pending checks are named from the brief's own commands.
                const deferred = deferredSubmitSchema.safeParse({
                  kind: "submit_deferred",
                  checks: pending,
                });
                if (!deferred.success) {
                  return {
                    done: "stopped",
                    reason: "the submit's checks couldn't be run",
                    model,
                    policyChecks,
                  };
                }
                return {
                  toolCalls: pending.map((name) => ({ tool: "run_check", name })),
                  deferred: deferred.data,
                  model,
                  policyChecks,
                };
              }
              return {
                done: "submit",
                // Each field keeps its share of the 4,000-character reason (review L2).
                reason: [
                  `Root cause: ${field(read.fix.rootCause)}`,
                  `Changes: ${field(read.fix.changes)}`,
                  `Verification: ${field(read.fix.verification)}`,
                  `Confidence: ${read.fix.confidence}`,
                ].join("\n"),
                // Structured too, for the PR body (P5.2); bounded like the reason's fields.
                fix: {
                  rootCause: field(read.fix.rootCause),
                  changes: field(read.fix.changes),
                  verification: field(read.fix.verification),
                  confidence: read.fix.confidence,
                },
                model,
                policyChecks,
              };
            }
            case "give_up":
              return {
                done: "gave_up",
                reason: `${field(read.diagnosis)}\nCategory: ${read.category}\nNext step: ${field(read.suggestedNextStep)}`,
                model,
                policyChecks,
              };
            default:
              return null;
          }
        })();
        if (result !== null) return result;
        if (attempt === 2) {
          const reason =
            refused.length > 0
              ? "the model kept editing paths the policy forbids"
              : "the model didn't call a tool";
          return { done: "stopped", reason, model, policyChecks };
        }
        const cutOff = response.done_reason === "length" && read.kind === "none";
        conversation.push(
          // Cut: the budget kept room for one answer, not for replaying a long one too, and
          // Ollama would drop the start of an over-long prompt silently (re-check L2).
          { role: "assistant", content: response.message.content.slice(0, REPLAYED_ANSWER_CHARS) },
          {
            role: "user",
            content:
              refused.length > 0
                ? refusalNudge(refused)
                : read.kind === "invalid"
                  ? `PipeHeal refused that call (${read.reason}). ${NUDGE}`
                  : cutOff
                    ? CUT_OFF_NUDGE
                    : NUDGE,
          },
        );
      }
      return { done: "stopped", reason: "the model didn't call a tool", policyChecks };
    },
  };
}

/** What a turn needs from the database: the brief (SPEC §7.1) and the effective policy. */
export async function loadHealInputs(
  db: Db,
  orgId: string,
  attemptId: string,
): Promise<HealInputs | null> {
  const system = await forSystem(db, orgId, "heal");
  const attempt = await system.attempts.brief(attemptId);
  // Only a running attempt: one that ended (failed, contested, superseded) gets no more of the
  // model, whatever is still queued for it (P5.8 L4).
  if (attempt?.status !== "RUNNING" || attempt.sessionOpenedAt === null) return null;
  const { failure } = attempt;
  const { repo } = failure;
  const commands = attemptCommandsSchema.safeParse(repo.commands);
  const recent = recentChangesRecordSchema.safeParse(failure.recentChanges);
  const layers = await system.policies.layers(repo.id);
  const policy = effectivePolicy(layers).policy;
  const dashboard = { ...layers };
  delete dashboard.repoFile;
  // A retry works from what CI said about the earlier fix, not from the original logs.
  const feedback =
    attempt.retryOfId === null ? null : retryFeedbackSchema.safeParse(attempt.feedback);
  return {
    startedAt: attempt.sessionOpenedAt,
    policy,
    trustedPolicy: effectivePolicy(dashboard).policy,
    brief: {
      repo: { fullName: repo.fullName, defaultBranch: repo.defaultBranch, language: repo.language },
      commands: commands.success ? commands.data : {},
      failingCheck: attempt.failingCheck,
      failure: {
        category: failure.category,
        summary: failure.summary,
        headBranch: failure.headBranch,
      },
      jobs:
        feedback === null
          ? failure.runs.flatMap((run) => run.jobs)
          : feedback.success
            ? feedback.data
            : [],
      ...(feedback === null ? {} : { previousFix: true }),
      recentChanges:
        recent.success && recent.data.base !== null
          ? renderRecentChanges(recent.data.changes)
          : null,
    },
  };
}
