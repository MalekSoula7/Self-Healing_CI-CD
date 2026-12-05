// What the failure page shows of an attempt (SPEC §11, P5.6). Stored events hold model output and
// customer code: each is re-checked, bounded and shown as text.
import { describe, expect, it } from "vitest";
import {
  attemptDiff,
  pullRequestLink,
  timelineSteps,
  tokenTotals,
  type StoredEvent,
} from "./timeline";

const event = (stepSeq: number, type: StoredEvent["type"], payload: unknown): StoredEvent => ({
  stepSeq,
  type,
  payload,
});
const model = (stepSeq: number, input: number, output: number) =>
  event(stepSeq, "MODEL_CALL", {
    model: "qwen3:14b",
    promptVersion: "heal-v2",
    inputTokens: input,
    outputTokens: output,
    durationMs: 1_000,
    text: "I will read the file.",
  });
const DIFF = "diff --git a/src/a.ts b/src/a.ts\n-a\n+b\n";
const EVENTS: StoredEvent[] = [
  event(1, "INFO", {
    kind: "start",
    reproduced: true,
    check: { name: "typecheck", exitCode: 2, output: "error TS2305" },
  }),
  model(1, 100, 20),
  event(1, "TOOL_CALL", { callId: "c1", tool: "apply_edit", path: "src/a.ts" }),
  event(2, "TOOL_RESULT", { callId: "c1", ok: true, output: DIFF, truncated: false }),
  event(2, "POLICY_CHECK", {
    callId: "c1",
    violations: [{ ruleId: "tests.mode", path: "test/a.test.ts", message: "a test file" }],
  }),
  model(2, 200, 30),
  event(2, "TOOL_CALL", { callId: "c2", tool: "run_check", name: "typecheck" }),
  event(3, "TOOL_RESULT", { callId: "c2", ok: false, output: "exit code 2", truncated: false }),
  event(3, "INFO", { kind: "submission", files: 1, deleted: 0 }),
];

describe("timelineSteps", () => {
  it("groups each step's model turn, tool calls, their results and policy checks", () => {
    const [first, second, third] = timelineSteps(EVENTS);

    expect(first).toMatchObject({
      stepSeq: 1,
      notes: ["The failing typecheck check was reproduced."],
      model: [{ inputTokens: 100, outputTokens: 20, text: "I will read the file." }],
      calls: [
        {
          tool: "apply_edit",
          target: "src/a.ts",
          ok: true,
          violations: [{ ruleId: "tests.mode", path: "test/a.test.ts" }],
        },
      ],
    });
    expect(second?.calls).toMatchObject([
      { tool: "run_check", target: "typecheck", ok: false, output: "exit code 2" },
    ]);
    expect(third).toMatchObject({ notes: ["The fix was submitted: 1 file."], calls: [] });
  });

  it("notes a submit held back for its checks (P5.7)", () => {
    const [step] = timelineSteps([
      event(1, "INFO", { kind: "submit_deferred", checks: ["typecheck", "test"] }),
    ]);

    expect(step?.notes).toEqual([
      "The model submitted before typecheck and test passed on its last edit, so PipeHeal ran them first.",
    ]);
  });

  it("notes an edit refused before it ran (P5.7)", () => {
    const [step] = timelineSteps([
      event(1, "INFO", {
        kind: "refused",
        tool: "apply_edit",
        path: "test/cart.test.ts",
        ruleId: "tests.mode",
        message: "test/cart.test.ts is a test file",
      }),
    ]);

    expect(step?.notes).toEqual([
      "PipeHeal refused an edit to test/cart.test.ts before it ran (tests.mode); the rest of the step ran.",
    ]);
  });

  it("skips payloads that aren't what the worker stores", () => {
    const steps = timelineSteps([
      event(1, "MODEL_CALL", "<script>alert(1)</script>"),
      event(1, "TOOL_CALL", { tool: 7 }),
      event(1, "INFO", { kind: "something new" }),
    ]);

    expect(steps).toEqual([{ stepSeq: 1, notes: [], model: [], calls: [] }]);
  });

  it("cuts long tool output and model text", () => {
    const [step] = timelineSteps([
      event(1, "MODEL_CALL", {
        model: "m",
        promptVersion: "p",
        inputTokens: 1,
        outputTokens: 1,
        durationMs: 1,
        text: "x".repeat(50_000),
      }),
      event(1, "TOOL_CALL", { callId: "c1", tool: "read_file", path: "a" }),
      event(2, "TOOL_RESULT", { callId: "c1", ok: true, output: "y".repeat(50_000) }),
    ]);

    expect(step?.model[0]?.text?.length).toBeLessThan(5_000);
    expect(step?.calls[0]?.output?.length).toBeLessThan(5_000);
  });
});

describe("attemptDiff", () => {
  it("is the diff the last successful edit returned", () => {
    expect(attemptDiff(EVENTS)).toBe(DIFF);
  });

  it("is null without an edit, and ignores other tools' output", () => {
    expect(
      attemptDiff([
        event(1, "TOOL_CALL", { callId: "c1", tool: "read_file", path: "a" }),
        event(2, "TOOL_RESULT", { callId: "c1", ok: true, output: DIFF }),
      ]),
    ).toBeNull();
  });
});

describe("tokenTotals", () => {
  it("adds the model turns' tokens and time", () => {
    expect(tokenTotals(EVENTS)).toEqual({ input: 300, output: 50, modelMs: 2_000 });
  });
});

describe("pullRequestLink", () => {
  it("links only to GitHub", () => {
    expect(pullRequestLink("https://github.com/acme/app/pull/7")).toBe(
      "https://github.com/acme/app/pull/7",
    );
    for (const url of [
      "javascript:alert(1)",
      "https://github.com.evil.example/x",
      "http://github.com/acme/app/pull/7",
      null,
    ]) {
      expect(pullRequestLink(url)).toBeNull();
    }
  });
});
