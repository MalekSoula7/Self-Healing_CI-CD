// The healer's model turn (P4.4): what it asks HEAL_MODEL, and what it makes of each answer. The
// Ollama client is faked with responses in Ollama's own shape; tests never call a real model.
import type { HealBrief, TimelineEvent } from "@pipeheal/agent-core";
import type { AgentEvent } from "@pipeheal/db";
import { effectivePolicy } from "@pipeheal/policy";
import { createLogger } from "@pipeheal/shared/logger";
import { describe, expect, it } from "vitest";
import {
  HEAL_CALL_TIMEOUT_MS,
  HEAL_CONTEXT_TOKENS,
  checkEdits,
  healTurnRunner,
  type HealInputs,
} from "./heal-runner";
import type { OllamaChatRequest, OllamaChatResponse, OllamaClient } from "./ollama";

const logger = createLogger({ level: "silent", service: "test" });
const policy = effectivePolicy({}).policy;
const BRIEF: HealBrief = {
  repo: { fullName: "acme/shop", defaultBranch: "main", language: "TypeScript" },
  commands: { test: ["pnpm", "test"] },
  failingCheck: "test",
  failure: { category: "test", summary: "total wrong", headBranch: "main" },
  jobs: [{ name: "test", failedStep: "Test", summary: null, errorWindow: "FAIL cart" }],
  recentChanges: null,
};
const STARTED = new Date("2026-11-27T10:00:00Z");
const NOW = new Date("2026-11-27T10:05:00Z");

function answer(message: Partial<OllamaChatResponse["message"]>, tokens = 50): OllamaChatResponse {
  return {
    model: "qwen3:14b",
    message: { role: "assistant", content: "", ...message },
    done: true,
    done_reason: "stop",
    prompt_eval_count: tokens * 10,
    eval_count: tokens,
  };
}

const call = (name: string, args: Record<string, unknown>) => ({
  function: { name, arguments: args },
});

function setup(
  answers: OllamaChatResponse[],
  inputs: HealInputs | null = {
    brief: BRIEF,
    policy,
    trustedPolicy: policy,
    startedAt: STARTED,
  },
) {
  const requests: OllamaChatRequest[] = [];
  const client: OllamaClient = {
    chat: (request) => {
      // A copy: the runner extends its conversation after a nudge.
      requests.push({ ...request, messages: [...request.messages] });
      const next = answers.shift();
      return next === undefined ? Promise.reject(new Error("no answer")) : Promise.resolve(next);
    },
    hasModel: () => Promise.resolve(true),
  };
  const runner = healTurnRunner({
    client,
    model: "qwen3:14b",
    load: () => Promise.resolve(inputs),
    logger,
    now: () => NOW,
  });
  const next = (history: AgentEvent[] = [], stepSeq = 1) =>
    runner.next({ orgId: "o", attemptId: "a", stepSeq, history });
  return { requests, next };
}

let seq = 0;
function stored(type: TimelineEvent["type"], stepSeq: number, payload: object): AgentEvent {
  seq += 1;
  return {
    id: `e${String(seq)}`,
    orgId: "o",
    attemptId: "a",
    seq,
    stepSeq,
    type,
    payload,
    createdAt: NOW,
  };
}

const START = stored("INFO", 1, {
  kind: "start",
  reproduced: true,
  check: { name: "test", exitCode: 1, output: "1 failed" },
  fileTree: ["src/cart.ts"],
  reports: [],
});

/** An edit that applied, then the failing check (`test`) passing: a fix the model checked. */
const EDITED = [
  stored("TOOL_CALL", 1, {
    callId: "s1c1-aaaaaaaa",
    tool: "apply_edit",
    path: "src/cart.ts",
    oldStr: "a",
    newStr: "b",
  }),
  stored("TOOL_RESULT", 2, { callId: "s1c1-aaaaaaaa", ok: true, output: "diff --git" }),
];
const PASSED = (stepSeq: number, ok = true) => [
  stored("TOOL_CALL", stepSeq, {
    callId: `s${String(stepSeq)}c1-bbbbbbbb`,
    tool: "run_check",
    name: "test",
  }),
  stored("TOOL_RESULT", stepSeq + 1, {
    callId: `s${String(stepSeq)}c1-bbbbbbbb`,
    ok,
    output: ok ? "10 passed" : "1 failed",
  }),
];
const CHECKED = [START, ...EDITED, ...PASSED(2)];

const DIFF = (path: string) =>
  [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    "@@ -0,0 +1,1 @@",
    "+on: push",
    "",
  ].join("\n");

describe("healTurnRunner", () => {
  it("asks HEAL_MODEL with the tools and the 16k context, and returns its calls", async () => {
    const { requests, next } = setup([
      answer({
        content: "The total sums counts.",
        tool_calls: [call("read_file", { path: "src/cart.ts" })],
      }),
    ]);

    const result = await next([START]);

    expect(result).toMatchObject({
      toolCalls: [{ tool: "read_file", path: "src/cart.ts" }],
      model: {
        model: "qwen3:14b",
        promptVersion: "heal-v2",
        inputTokens: 500,
        outputTokens: 50,
        text: "The total sums counts.",
      },
      policyChecks: [],
    });
    const [request] = requests;
    expect(request?.options).toMatchObject({ num_ctx: HEAL_CONTEXT_TOKENS });
    expect(request?.think).toBe(true);
    // 20 minutes of the 25-minute wall clock are left: the heal call's own limit applies.
    expect(request?.timeoutMs).toBe(HEAL_CALL_TIMEOUT_MS);
    expect(request?.tools?.length).toBe(8);
    expect(request?.messages[0]?.content).toContain("[INV-GITHUB-DIR]");
    expect(request?.messages[1]?.content).toContain("<ci_log");
  });

  it("ends the loop on submit_fix and give_up", async () => {
    const submit = setup([
      answer({
        tool_calls: [
          call("submit_fix", {
            root_cause: "summed counts",
            changes: "sum prices",
            verification: "tests pass",
            confidence: "high",
          }),
        ],
      }),
    ]);
    const giveUp = setup([
      answer({
        tool_calls: [
          call("give_up", {
            diagnosis: "needs a secret",
            category: "config",
            suggested_next_step: "add it",
          }),
        ],
      }),
    ]);

    // A fix the failing check passed on after the last edit (P5.7).
    expect(await submit.next(CHECKED)).toMatchObject({
      done: "submit",
      reason:
        "Root cause: summed counts\nChanges: sum prices\nVerification: tests pass\nConfidence: high",
    });
    expect(await giveUp.next([START])).toMatchObject({
      done: "gave_up",
      reason: "needs a secret\nCategory: config\nNext step: add it",
    });
  });

  describe("a fix submitted before the failing check passed on it (P5.7)", () => {
    const submitFix = call("submit_fix", {
      root_cause: "renamed",
      changes: "updated the import",
      verification: "typecheck passes",
      confidence: "high",
    });
    it.each([
      ["no edit applied", [START]],
      ["no check after the edit", [START, ...EDITED]],
      ["a check that failed", [START, ...EDITED, ...PASSED(2, false)]],
      ["an edit after the passing check", [START, ...PASSED(1), ...EDITED]],
    ])("is held back with %s: the turn runs the check instead", async (_name, history) => {
      const { requests, next } = setup([answer({ tool_calls: [submitFix] })]);

      expect(await next(history)).toEqual({
        toolCalls: [{ tool: "run_check", name: "test" }],
        deferred: { kind: "submit_deferred", checks: ["test"] },
        model: expect.objectContaining({ outputTokens: 50 }) as unknown,
        policyChecks: [],
      });
      // One model call: no retry within the turn.
      expect(requests).toHaveLength(1);
    });

    describe("capped when the model submits, after 3 held back (review L1)", () => {
      const deferral = (stepSeq: number) =>
        stored("INFO", stepSeq, { kind: "submit_deferred", checks: ["test"] });
      const deferrals = [deferral(3), deferral(5), deferral(7)];

      it("stops at a fourth unchecked submit", async () => {
        const { next } = setup([answer({ tool_calls: [submitFix] })]);

        expect(await next([START, ...deferrals, ...EDITED])).toMatchObject({
          done: "stopped",
          reason: "the model kept submitting fixes whose checks hadn't passed",
        });
      });

      it("still holds back the third one, so its checks reach the model", async () => {
        const { next } = setup([answer({ tool_calls: [submitFix] })]);

        expect(await next([START, deferral(3), deferral(5), ...EDITED])).toMatchObject({
          deferred: { checks: ["test"] },
        });
      });

      it("accepts a submit whose checks passed after the third one", async () => {
        const { next } = setup([answer({ tool_calls: [submitFix] })]);

        expect(await next([START, ...deferrals, ...EDITED, ...PASSED(8)])).toMatchObject({
          done: "submit",
        });
      });
    });

    describe("for a failure other than the tests, the tests must pass too", () => {
      const typecheckBrief: HealInputs = {
        brief: {
          ...BRIEF,
          failingCheck: "typecheck",
          commands: { typecheck: ["pnpm", "typecheck"], test: ["pnpm", "test"] },
        },
        policy,
        trustedPolicy: policy,
        startedAt: STARTED,
      };
      const ran = (stepSeq: number, name: string, ok: boolean) => [
        stored("TOOL_CALL", stepSeq, {
          callId: `s${String(stepSeq)}c1-cccccccc`,
          tool: "run_check",
          name,
        }),
        stored("TOOL_RESULT", stepSeq + 1, {
          callId: `s${String(stepSeq)}c1-cccccccc`,
          ok,
          output: ok ? "ok" : "failed",
        }),
      ];

      it("runs only the checks that haven't passed since the last edit", async () => {
        const { next } = setup([answer({ tool_calls: [submitFix] })], typecheckBrief);

        expect(
          await next([START, ...EDITED, ...ran(2, "typecheck", true), ...ran(3, "test", false)]),
        ).toMatchObject({
          toolCalls: [{ tool: "run_check", name: "test" }],
          deferred: { checks: ["test"] },
        });
        expect(
          await setup([answer({ tool_calls: [submitFix] })], typecheckBrief).next([
            START,
            ...EDITED,
          ]),
        ).toMatchObject({
          toolCalls: [
            { tool: "run_check", name: "typecheck" },
            { tool: "run_check", name: "test" },
          ],
          deferred: { checks: ["typecheck", "test"] },
        });
      });

      it("is accepted once both passed after the last edit", async () => {
        const { next } = setup([answer({ tool_calls: [submitFix] })], typecheckBrief);

        expect(
          await next([START, ...EDITED, ...ran(2, "test", true), ...ran(3, "typecheck", true)]),
        ).toMatchObject({ done: "submit" });
      });
    });

    it("is accepted when the repository has no command for the failing check", async () => {
      const { next } = setup([answer({ tool_calls: [submitFix] })], {
        brief: { ...BRIEF, commands: {} },
        policy,
        trustedPolicy: policy,
        startedAt: STARTED,
      });

      expect(await next([START, ...EDITED])).toMatchObject({ done: "submit" });
    });
  });

  it("nudges once when the model answers without a tool, counting both calls", async () => {
    const { requests, next } = setup([
      answer({ content: "Let me think." }, 10),
      answer({ tool_calls: [call("list_files", { path: "." })] }, 20),
    ]);

    const result = await next([START]);

    expect(result).toMatchObject({
      toolCalls: [{ tool: "list_files", path: "." }],
      model: { inputTokens: 300, outputTokens: 30 },
    });
    expect(requests[1]?.messages.at(-1)?.content).toMatch(/calling exactly one of the tools/);
  });

  it("tells the model it ran out of room, and keeps thinking on (P5.7)", async () => {
    const cutOff = { ...answer({ content: "" }, 4_096), done_reason: "length" };
    const { requests, next } = setup([
      cutOff,
      answer({ tool_calls: [call("read_file", { path: "src/cart.ts" })] }, 40),
    ]);

    const result = await next([START]);

    expect(result).toMatchObject({
      toolCalls: [{ tool: "read_file", path: "src/cart.ts" }],
      model: { outputTokens: 4_136 },
    });
    expect(requests[0]?.think).toBe(true);
    // Without thinking, qwen3 claimed a finished fix at once (P5.7 probe).
    expect(requests[1]?.think).toBe(true);
    expect(requests[1]?.messages.at(-1)?.content).toMatch(/ran out of room/);
    expect(requests[1]?.messages.at(-1)?.content).toMatch(/reasoning short/);
    expect(requests[1]?.messages.at(-1)?.content).toMatch(/calling exactly one of the tools/);
  });

  it("replays at most 1,000 characters of an answer without a call", async () => {
    const { requests, next } = setup([
      { ...answer({ content: "x".repeat(20_000) }, 4_096), done_reason: "length" },
      answer({ tool_calls: [call("list_files", { path: "." })] }),
    ]);

    await next([START]);

    expect(requests[1]?.messages.at(-2)).toEqual({ role: "assistant", content: "x".repeat(1_000) });
  });

  it("keeps thinking on for a nudge when the answer wasn't cut off", async () => {
    const { requests, next } = setup([
      answer({ content: "Let me think." }),
      answer({ tool_calls: [call("list_files", { path: "." })] }),
    ]);

    await next([START]);

    expect(requests[1]?.think).toBe(true);
  });

  it("tells the model why its call was refused, then takes the corrected one", async () => {
    const { requests, next } = setup([
      answer({ tool_calls: [call("read_file", { path: "src/cart.ts", lines: "1-5" })] }),
      answer({ tool_calls: [call("read_file", { path: "src/cart.ts" })] }),
    ]);

    expect(await next([START])).toMatchObject({
      toolCalls: [{ tool: "read_file", path: "src/cart.ts" }],
    });
    expect(requests[1]?.messages.at(-1)?.content).toContain("read_file: lines");
  });

  it("runs the rest of an answer, and refuses only its forbidden edit (P5.7)", async () => {
    const testEdit = call("apply_edit", { path: "test/cart.test.ts", old_str: "a", new_str: "b" });
    const sourceEdit = call("apply_edit", { path: "src/cart.ts", old_str: "a", new_str: "b" });
    const { requests, next } = setup([
      answer({ tool_calls: [call("read_file", { path: "src/cart.ts" }), testEdit, sourceEdit] }),
    ]);

    const result = await next([START]);

    // One model call: no rethink inside the turn.
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({
      toolCalls: [
        { tool: "read_file", path: "src/cart.ts" },
        { tool: "apply_edit", path: "src/cart.ts" },
      ],
      refused: [
        {
          kind: "refused",
          tool: "apply_edit",
          path: "test/cart.test.ts",
          ruleId: "tests.mode",
          message: expect.stringContaining("test file") as string,
        },
      ],
    });
  });

  it("asks again within the turn when every edit of the answer is forbidden", async () => {
    const testEdit = call("apply_edit", { path: "test/cart.test.ts", old_str: "a", new_str: "b" });
    const { requests, next } = setup([
      answer({ tool_calls: [testEdit] }),
      answer({
        tool_calls: [call("apply_edit", { path: "src/cart.ts", old_str: "a", new_str: "b" })],
      }),
    ]);

    expect(await next([START])).toMatchObject({
      toolCalls: [{ tool: "apply_edit", path: "src/cart.ts" }],
    });
    const nudge = requests[1]?.messages.at(-1)?.content ?? "";
    expect(nudge).toContain("[tests.mode] test/cart.test.ts is a test file");
    expect(nudge).toContain("Nothing was run");
    expect(nudge).toContain("Test files can't change: make the source code satisfy the tests");
  });

  it("stops when the model keeps editing a path the policy forbids", async () => {
    const testEdit = call("write_file", { path: "test/cart.test.ts", content: "x" });
    const { next } = setup([
      answer({ tool_calls: [testEdit] }),
      answer({ tool_calls: [testEdit] }),
    ]);

    expect(await next([START])).toMatchObject({
      done: "stopped",
      reason: "the model kept editing paths the policy forbids",
    });
  });

  it("stops when the model still calls no tool, or calls one that doesn't exist", async () => {
    const silent = setup([answer({ content: "hmm" }), answer({ content: "still" })]);
    const wrong = setup([
      answer({ tool_calls: [call("shell", { command: "ls" })] }),
      answer({ tool_calls: [call("shell", { command: "ls" })] }),
    ]);

    expect(await silent.next([START])).toMatchObject({
      done: "stopped",
      reason: "the model didn't call a tool",
    });
    expect(await wrong.next([START])).toMatchObject({ done: "stopped" });
  });

  it("stops rather than send a conversation that doesn't fit the context", async () => {
    const huge = "z".repeat(200_000);
    const { requests, next } = setup([]);
    const write = stored("TOOL_CALL", 1, {
      callId: "c1",
      tool: "write_file",
      path: "a.ts",
      content: "x",
    });
    // Many results: once every output is a note and every argument is cut, it still won't fit.
    const results = Array.from({ length: 900 }, (_, i) =>
      stored("TOOL_RESULT", 2, { callId: `c${String(i)}`, ok: true, output: huge.slice(0, 10) }),
    );

    expect(await next([START, write, ...results], 2)).toMatchObject({
      done: "stopped",
      reason: "the conversation no longer fits the context",
    });
    expect(requests).toEqual([]);
  });

  it("gives a heal call no more time than the attempt's wall clock has left", async () => {
    // Started 24 minutes before NOW: 1 minute of the 25-minute wall clock is left.
    const late = new Date(NOW.getTime() - 24 * 60_000);
    const { requests, next } = setup(
      [answer({ tool_calls: [call("list_files", { path: "." })] })],
      { brief: BRIEF, policy, trustedPolicy: policy, startedAt: late },
    );

    await next([START]);

    expect(requests[0]?.timeoutMs).toBe(60_000);
  });

  it("keeps the first call's tokens when the nudged call fails", async () => {
    const { next } = setup([answer({ content: "thinking" }, 10)]);

    expect(await next([START])).toMatchObject({
      done: "stopped",
      reason: "the model call failed",
      model: { inputTokens: 100, outputTokens: 10 },
    });
  });

  it("throws when the first call fails, for the turns queue to record", async () => {
    const { next } = setup([]);

    await expect(next([START])).rejects.toThrow("no answer");
  });

  it("stops without a model call when the attempt is gone or a cap is reached", async () => {
    const gone = setup([], null);
    const capped = setup([]);
    const spent = stored("MODEL_CALL", 1, {
      model: "qwen3:14b",
      promptVersion: "heal-v1",
      inputTokens: policy.limits.maxModelTokensPerAttempt,
      outputTokens: 1,
      durationMs: 1,
    });

    expect(await gone.next([START])).toEqual({
      done: "stopped",
      reason: "the attempt's context is gone",
    });
    expect(await capped.next([START, spent])).toMatchObject({
      done: "stopped",
      reason: "model token cap reached",
    });
    expect(capped.requests).toEqual([]);
  });

  it("checks this step's edits, tells the model, and stops at the third breach of a rule", async () => {
    const edit = (stepSeq: number, callId: string) => [
      stored("TOOL_CALL", stepSeq - 1, {
        callId,
        tool: "write_file",
        path: ".github/workflows/x.yml",
        content: "on: push\n",
      }),
      stored("TOOL_RESULT", stepSeq, {
        callId,
        ok: true,
        output: DIFF(".github/workflows/x.yml"),
      }),
    ];
    // Earlier breaches of the same rule, on other paths: each one new.
    const breach = (stepSeq: number, callId: string) =>
      stored("POLICY_CHECK", stepSeq, {
        callId,
        violations: [
          { ruleId: "INV-GITHUB-DIR", message: "m", path: `.github/${String(stepSeq)}.yml` },
        ],
      });
    const once = setup([answer({ tool_calls: [call("list_files", { path: "." })] })]);
    const thrice = setup([]);

    const first = await once.next([START, ...edit(2, "c1")], 2);
    const third = await thrice.next(
      [
        START,
        ...edit(2, "c1"),
        breach(2, "c1"),
        ...edit(3, "c2"),
        breach(3, "c2"),
        ...edit(4, "c3"),
      ],
      4,
    );

    expect(first).toMatchObject({
      toolCalls: [{ tool: "list_files" }],
      policyChecks: [{ callId: "c1", violations: [{ ruleId: "INV-GITHUB-DIR" }] }],
    });
    expect(once.requests[0]?.messages.at(-1)?.content).toContain("<policy_feedback>");
    expect(third).toMatchObject({
      done: "stopped",
      reason: "the same rule was violated 3 times: INV-GITHUB-DIR",
      policyChecks: [{ callId: "c3" }],
    });
    expect(thrice.requests).toEqual([]);
  });
});

describe("checkEdits", () => {
  it("checks only this step's successful edit results with readable diffs", () => {
    const event = (
      type: TimelineEvent["type"],
      stepSeq: number,
      payload: unknown,
    ): TimelineEvent => ({ type, stepSeq, payload });
    const history: TimelineEvent[] = [
      event("TOOL_CALL", 1, {
        callId: "e1",
        tool: "apply_edit",
        path: "a.ts",
        oldStr: "a",
        newStr: "b",
      }),
      event("TOOL_CALL", 1, { callId: "r1", tool: "read_file", path: "a.ts" }),
      event("TOOL_CALL", 1, { callId: "e2", tool: "write_file", path: "b.ts", content: "" }),
      event("TOOL_CALL", 1, { callId: "e3", tool: "write_file", path: "c.ts", content: "" }),
      event("TOOL_RESULT", 2, { callId: "e1", ok: true, output: DIFF("src/new.ts") }),
      event("TOOL_RESULT", 2, { callId: "r1", ok: true, output: DIFF(".github/x") }),
      event("TOOL_RESULT", 2, { callId: "e2", ok: false, output: DIFF(".github/x") }),
      event("TOOL_RESULT", 2, { callId: "e3", ok: true, output: "diff --git a/x\n@@ nonsense" }),
      event("TOOL_RESULT", 1, { callId: "e1", ok: true, output: DIFF(".github/x") }),
      event("TOOL_RESULT", 2, "junk"),
    ];

    expect(checkEdits(history, 2, policy)).toEqual([{ callId: "e1", violations: [] }]);
  });
});
