// Test inventories parsed by the server from the runner's JUnit reports (SPEC §8.6, P5.1a).
import { testInventoryRecordSchema } from "@pipeheal/db";
import { compareInventories } from "@pipeheal/policy";
import { describe, expect, it } from "vitest";
import { inventoryOf, inventoryRecord } from "./inventory";

const report = (cases: string) => ({
  path: "reports/junit.xml",
  xml: `<?xml version="1.0"?><testsuites><testsuite name="s">${cases}</testsuite></testsuites>`,
});

describe("inventoryRecord", () => {
  it("merges every report's tests into one stored inventory", () => {
    const record = inventoryRecord([
      report('<testcase classname="sum" name="adds"/>'),
      report('<testcase classname="sum" name="subtracts"><failure message="x"/></testcase>'),
    ]);

    expect(record).toEqual({
      available: true,
      tests: [
        ["sum::adds", ["passed"]],
        ["sum::subtracts", ["failed"]],
      ],
    });
    expect(testInventoryRecordSchema.safeParse(record).success).toBe(true);
  });

  it("says why there is no inventory: no report, or one it couldn't read whole", () => {
    expect(inventoryRecord([])).toEqual({ available: false, reason: "no JUnit report was found" });
    expect(
      inventoryRecord([report('<testcase name="a"/>'), { path: "r.xml", xml: "<!DOCTYPE x>" }]),
    ).toEqual({ available: false, reason: "a JUnit report couldn't be read" });
  });
});

describe("inventoryRecord's cap", () => {
  it("has no inventory past the stored cap, though each report fits", () => {
    const three = report('<testcase name="a"/><testcase name="b"/><testcase name="c"/>');

    expect(inventoryRecord([three, three], 5)).toEqual({
      available: false,
      reason: "the reports hold too many tests",
    });
    expect(inventoryRecord([three], 5)).toMatchObject({ available: true });
  });
});

describe("inventoryOf", () => {
  it("gives back an inventory the behavioral check can compare", () => {
    const baseline = inventoryOf(
      inventoryRecord([report('<testcase name="a"><failure/></testcase><testcase name="b"/>')]),
    );
    const after = inventoryOf(inventoryRecord([report('<testcase name="a"/>')]));
    if (baseline === null || after === null) throw new Error("test setup: no inventory");

    expect(compareInventories(baseline, after).map((violation) => violation.ruleId)).toEqual([
      "behavior.missingTests",
      "behavior.testCount",
    ]);
    expect(inventoryOf({ available: false, reason: "x" })).toBeNull();
  });
});

describe("inventoryRecord and secrets (P5.8 L6)", () => {
  it("redacts a secret in a test's name, the same way every time", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const cases = report(`<testcase classname="auth" name="accepts ${token}"/>`);

    const record = inventoryRecord([cases]);

    expect(JSON.stringify(record)).not.toContain(token);
    expect(inventoryRecord([cases])).toEqual(record);
  });
});

describe("inventoryRecord and names that redact alike (P5.8 L6)", () => {
  it("keeps them as different tests, each with its own outcome", () => {
    const cases = report(
      `<testcase classname="login" name="password: empty"/>` +
        `<testcase classname="login" name="password: missing"><skipped/></testcase>`,
    );

    const record = inventoryRecord([cases]);

    if (!record.available) throw new Error("test setup: no inventory");
    expect(record.tests.map(([, outcomes]) => outcomes)).toEqual([["passed"], ["skipped"]]);
    expect(new Set(record.tests.map(([id]) => id)).size).toBe(2);
    expect(JSON.stringify(record)).not.toContain("missing");
  });
});
