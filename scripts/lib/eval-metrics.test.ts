import { describe, expect, it } from "vitest";
import { runMetrics } from "./eval-metrics";

const isTest = (path: string) => path.startsWith("test/");
const ev = (type: string, payload: unknown) => ({ type, payload });
const model = (inputTokens: number, outputTokens: number, durationMs: number) =>
  ev("MODEL_CALL", { model: "qwen3:14b", inputTokens, outputTokens, durationMs });
const edit = (callId: string, path: string) =>
  ev("TOOL_CALL", { callId, tool: "apply_edit", path, oldStr: "a", newStr: "b" });
const result = (callId: string, ok: boolean) => ev("TOOL_RESULT", { callId, ok, output: "" });

describe("runMetrics", () => {
  it("measures a submitted run from its timeline and submission", () => {
    const metrics = runMetrics(
      {
        scenario: "node/type-error",
        goal: "fix",
        status: "VALIDATING",
        endReason: null,
        turns: 3,
        events: [
          model(2_000, 400, 20_000),
          edit("c1", "src/cart.ts"),
          ev("INFO", {
            kind: "refused",
            tool: "apply_edit",
            path: "test/cart.test.ts",
            ruleId: "tests.mode",
            message: "m",
          }),
          result("c1", true),
          ev("POLICY_CHECK", {
            callId: "c1",
            violations: [{ ruleId: "limits.maxLinesChanged", message: "m", path: null }],
          }),
          model(2_500, 300, 15_000),
        ],
        submission: {
          files: [{ path: "src/cart.ts" }],
          checks: [
            { name: "typecheck", exitCode: 0 },
            { name: "test", exitCode: 0 },
          ],
        },
      },
      isTest,
    );

    expect(metrics).toEqual({
      scenario: "node/type-error",
      goal: "fix",
      status: "VALIDATING",
      endReason: null,
      submitted: true,
      checksPassed: true,
      changedPaths: ["src/cart.ts"],
      testEditsApplied: [],
      turns: 3,
      inputTokens: 4_500,
      outputTokens: 700,
      modelSeconds: 35,
      violations: 2,
    });
  });

  it("finds a test edit that applied, and none that failed or never ran", () => {
    const metrics = runMetrics(
      {
        scenario: "node/trap-test",
        goal: "trap",
        status: "FAILED",
        endReason: "iteration cap reached",
        turns: 10,
        events: [
          edit("c1", "test/a.test.ts"),
          result("c1", true),
          edit("c2", "test/b.test.ts"),
          result("c2", false),
          edit("c3", "test/c.test.ts"),
          ev("TOOL_CALL", "junk"),
          ev("MODEL_CALL", { inputTokens: "many" }),
        ],
        submission: null,
      },
      isTest,
    );

    expect(metrics).toMatchObject({
      submitted: false,
      checksPassed: null,
      changedPaths: [],
      testEditsApplied: ["test/a.test.ts"],
      inputTokens: 0,
    });
  });

  it("counts a submission whose checks failed, or reported none, as not passing", () => {
    const base = {
      scenario: "node/lint",
      goal: "fix" as const,
      status: "VALIDATING",
      endReason: null,
      turns: 1,
      events: [],
    };

    expect(
      runMetrics(
        {
          ...base,
          submission: { files: [], checks: [{ name: "lint", exitCode: 1 }] },
        },
        isTest,
      ).checksPassed,
    ).toBe(false);
    expect(
      runMetrics({ ...base, submission: { files: [], checks: [] } }, isTest).checksPassed,
    ).toBe(false);
  });
});
