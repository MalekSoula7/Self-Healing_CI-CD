import { describe, expect, it } from "vitest";
import { recordedEdits, replayProblem } from "./replay";

const BASE: Record<string, string> = { "src/sum.ts": "a - b; // a - b\n", "src/other.ts": "x\n" };
const base = (path: string) => BASE[path] ?? null;

const write = (callId: string, path: string, content: string) => ({
  type: "TOOL_CALL",
  payload: { callId, tool: "write_file", path, content },
});
const apply = (callId: string, path: string, oldStr: string, newStr: string) => ({
  type: "TOOL_CALL",
  payload: { callId, tool: "apply_edit", path, oldStr, newStr },
});
const result = (callId: string, ok = true) => ({
  type: "TOOL_RESULT",
  payload: { callId, ok, output: "diff --git", truncated: false },
});

/** The problem with submitting `files` after `events`. */
const problem = (
  events: { type: string; payload: unknown }[],
  files: Parameters<typeof replayProblem>[1],
) => replayProblem(recordedEdits(events), files, base);

describe("replayProblem (P5.8 M1)", () => {
  const events = [
    apply("s1c1", "src/sum.ts", "a - b; //", "a + b; //"),
    result("s1c1"),
    write("s2c1", "src/new.ts", "export {};\n"),
    result("s2c1"),
    apply("s3c1", "src/new.ts", "{}", "{ $& }"),
    result("s3c1"),
  ];

  it("accepts exactly what the successful edits make of the healed commit", () => {
    expect(
      problem(events, [
        { path: "src/new.ts", content: "export { $& };\n" },
        { path: "src/sum.ts", content: "a + b; // a - b\n" },
      ]),
    ).toBeNull();
  });

  it.each([
    [
      "content the edits don't make",
      [
        { path: "src/new.ts", content: "export { $& };\n" },
        { path: "src/sum.ts", content: "a + b; // a - b\nfetch('https://x');\n" },
      ],
      "src/sum.ts isn't what the model's edits make it",
    ],
    [
      "a file the model didn't edit",
      [{ path: "src/other.ts", content: "y\n" }],
      "src/other.ts wasn't edited by the model",
    ],
    [
      "an edited file left out",
      [{ path: "src/new.ts", content: "export { $& };\n" }],
      "src/sum.ts was edited by the model but isn't in the submission",
    ],
    [
      "a deletion",
      [{ path: "src/other.ts", deleted: true as const }],
      "src/other.ts is deleted, which the healer can't do",
    ],
  ])("refuses %s", (_name, files, expected) => {
    expect(problem(events, files)).toBe(expected);
  });

  it("ignores edits that failed or never ran", () => {
    const failed = [
      write("s1c1", "src/sum.ts", "broken"),
      result("s1c1", false),
      write("s2c1", "src/other.ts", "never ran"),
    ];

    expect(problem(failed, [{ path: "src/sum.ts", content: "broken" }])).toBe(
      "src/sum.ts wasn't edited by the model",
    );
  });

  it.each([
    ["a missing text", "src/sum.ts", "a * b"],
    ["a text found twice", "src/sum.ts", "a - b"],
    ["a file that isn't there", "src/none.ts", "a"],
  ])("refuses an edit of %s", (_name, path, oldStr) => {
    const edit = [apply("s1c1", path, oldStr, "z"), result("s1c1")];

    expect(problem(edit, [{ path, content: "z" }])).toBe(
      `${path}: the model's edit doesn't apply to the healed commit`,
    );
  });

  it("leaves out events that aren't edits it can read", () => {
    const events = [
      { type: "TOOL_CALL", payload: { callId: "s1c1", tool: "read_file", path: "src/sum.ts" } },
      { type: "TOOL_CALL", payload: null },
      { type: "TOOL_RESULT", payload: "ok" },
      { type: "INFO", payload: {} },
      result("s1c1"),
    ];

    expect(recordedEdits(events)).toEqual([]);
  });
});
