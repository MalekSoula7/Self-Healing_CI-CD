// Test inventories from the runner's JUnit reports (SPEC §8.6): the server parses the raw reports
// itself (packages/policy's parseJunit, which refuses anything it can't read whole) and stores the
// inventory, never the XML. At step 1 it is the attempt's baseline; with the submission, the
// inventory after the fix (P5.1).
import { redactLog } from "@pipeheal/agent-core";
import type { TestInventoryRecord } from "@pipeheal/db";
import {
  MAX_TESTS,
  mergeInventories,
  parseJunit,
  testCount,
  type TestInventory,
} from "@pipeheal/policy";

/** The stored cap on a test's ID (testInventoryRecordSchema's). */
const MAX_STORED_ID = 1_100;

/**
 * Test names are customer content: redacted before storage, the same way for the baseline and the
 * run after the fix, so they still compare (P5.8 L6). Names that become equal pool their outcomes.
 */
function redactedTests(inventory: TestInventory) {
  type Outcomes = Extract<TestInventoryRecord, { available: true }>["tests"][number][1];
  const tests = new Map<string, Outcomes>();
  for (const [id, outcomes] of inventory.tests) {
    const safe = redactLog(id).text.slice(0, MAX_STORED_ID);
    tests.set(safe, [...(tests.get(safe) ?? []), ...outcomes]);
  }
  return [...tests];
}

/** The reports' tests merged into one inventory, or why there is none. */
export function inventoryRecord(
  reports: readonly { path: string; xml: string }[],
  /** The stored cap (testInventoryRecordSchema's); tests pass a small one. */
  maxTests: number = MAX_TESTS,
): TestInventoryRecord {
  if (reports.length === 0) return { available: false, reason: "no JUnit report was found" };
  const inventories: TestInventory[] = [];
  for (const report of reports) {
    const read = parseJunit(report.xml);
    // The parser's message stays out: it is about untrusted XML, and the reason is shown.
    if (!read.ok) return { available: false, reason: "a JUnit report couldn't be read" };
    inventories.push(read.inventory);
  }
  const merged = mergeInventories(inventories);
  // Each report is capped, not their sum: past the stored cap, there is no inventory (P5.1
  // review L4), rather than an upload the database refuses forever.
  if (testCount(merged) > maxTests) {
    return { available: false, reason: "the reports hold too many tests" };
  }
  return { available: true, tests: redactedTests(merged) };
}

/** A stored inventory, back in packages/policy's shape; null when there was none. */
export function inventoryOf(record: TestInventoryRecord): TestInventory | null {
  return record.available ? { tests: new Map(record.tests) } : null;
}
