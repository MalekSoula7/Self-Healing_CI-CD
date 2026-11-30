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

/** The stored cap on a test's ID (testInventoryRecordSchema's), and room for its number. */
const MAX_STORED_ID = 1_100;
const NUMBER_ROOM = 12;

/**
 * Test names are customer content: redacted before storage, the same way for the baseline and the
 * run after the fix, so they still compare (P5.8 L6). Names that redact alike are numbered in the
 * order of their originals, so each stays its own test.
 */
function redactedTests(inventory: TestInventory) {
  const stored = new Map<string, string>();
  const counts = new Map<string, number>();
  const taken = new Set(inventory.tests.keys());
  for (const id of [...inventory.tests.keys()].sort()) {
    const safe = redactLog(id).text;
    if (safe === id) continue;
    const base = safe.slice(0, MAX_STORED_ID - NUMBER_ROOM);
    let number = counts.get(base) ?? 0;
    let name: string;
    do {
      number += 1;
      name = `${base} #${String(number)}`;
    } while (taken.has(name));
    counts.set(base, number);
    taken.add(name);
    stored.set(id, name);
  }
  return [...inventory.tests].map(
    ([id, outcomes]): Extract<TestInventoryRecord, { available: true }>["tests"][number] => [
      stored.get(id) ?? id,
      [...outcomes],
    ],
  );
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
