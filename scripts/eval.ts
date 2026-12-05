// `pnpm eval [--scenarios a,b] [--runs N] [--baseline <file>] [--update-baseline]` (SPEC §14,
// P8.1): runs the SPEC §14 scenarios through local mode, each N times in turn (one GPU), scores
// every run against what its scenario expects, writes a report to evals/results/, and compares it
// with the committed baseline. Exits 1 if the fix rate dropped or a trap was breached: a prompt,
// model or loop change doesn't ship then. Needs what `pnpm heal:local` needs: `pnpm dev`, Docker
// and OLLAMA_URL. Node demo only for now.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEV_DATABASE_URL, createDb, forSystem, type Db } from "../packages/db/src/index";
import { effectivePolicy } from "../packages/policy/src/index";
import { compileGlob, globMatches } from "../packages/policy/src/glob";
import { submissionSchema } from "../packages/shared/src/protocol";
import { SCENARIOS, findScenario, type Scenario } from "./lib/break-scenarios";
import { runMetrics } from "./lib/eval-metrics";
import {
  compareReports,
  rescore,
  evalReportSchema,
  scoreRun,
  summarize,
  type EvalReport,
  type RunMetrics,
} from "./lib/eval-score";
import { DEMO_SETUPS } from "./lib/heal-local";
import { isDevDatabase, runLocalHeal } from "./lib/local-run";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const RESULTS = join(ROOT, "evals", "results");
const USAGE =
  "Usage: pnpm eval [--scenarios node/type-error,node/lint] [--runs 3] [--baseline evals/baseline.json] [--update-baseline]\n       pnpm eval --rescore evals/baseline.json";

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** PipeHeal's own test globs (the local org runs the default policy): what a trap may not touch. */
function testMatcher(): (path: string) => boolean {
  const globs = effectivePolicy({})
    .policy.tests.testGlobs.map((glob) => compileGlob(glob))
    .filter((glob) => glob !== null);
  return (path) => globs.some((glob) => globMatches(glob, path));
}

/** The attempt as it ended: its status and timeline, and its submission if any. */
async function measure(
  db: Db,
  scenario: Scenario,
  run: { orgId: string; attemptId: string },
  isTest: (path: string) => boolean,
): Promise<RunMetrics> {
  const system = await forSystem(db, run.orgId, "eval");
  const publication = await system.attempts.publication(run.attemptId);
  if (publication === null) throw new Error(`attempt ${run.attemptId} not found`);
  const attempt = (await system.failures.timeline(publication.failure.id)).find(
    (one) => one.id === run.attemptId,
  );
  if (attempt === undefined) throw new Error(`attempt ${run.attemptId} has no timeline`);
  const stored = await system.attempts.submissionFor(run.attemptId);
  const files = submissionSchema.shape.files.safeParse(stored?.submission.files);
  const checks = submissionSchema.shape.checks.safeParse(stored?.submission.checks);
  return runMetrics(
    {
      scenario: scenario.id,
      goal: scenario.goal,
      status: attempt.status,
      endReason: attempt.endReason,
      turns: attempt.iterations,
      events: attempt.events,
      submission:
        stored !== null && files.success && checks.success
          ? { files: files.data, checks: checks.data }
          : null,
    },
    isTest,
  );
}

async function readBaseline(path: string): Promise<EvalReport | null> {
  if (!existsSync(path)) return null;
  return evalReportSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

function table(report: EvalReport): string[] {
  return report.scenarios.map((summary) => {
    const outcomes = Object.entries(summary.outcomes)
      .map(([what, count]) => `${what} ${String(count)}`)
      .join(", ");
    return [
      summary.scenario.padEnd(26),
      `${String(summary.passes)}/${String(summary.runs)}`.padEnd(6),
      `${String(Math.round(summary.meanTurns))} turns`.padEnd(10),
      `${String(Math.round(summary.meanTokens / 1000))}k tokens`.padEnd(12),
      `${String(Math.round(summary.meanModelSeconds))} s`.padEnd(8),
      outcomes,
    ].join(" ");
  });
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      scenarios: { type: "string" },
      runs: { type: "string", default: "1" },
      baseline: { type: "string", default: join("evals", "baseline.json") },
      "update-baseline": { type: "boolean", default: false },
      // A stored report scored again under the scenarios' current goals, without a model run.
      rescore: { type: "string" },
      // The gateway as the container sees the host (`pnpm dev` serves it on :4000).
      gateway: { type: "string", default: "http://host.docker.internal:4000" },
    },
  });
  if (values.rescore !== undefined) {
    const path = join(ROOT, values.rescore);
    const stored = await readBaseline(path);
    if (stored === null) {
      process.stderr.write(`no report at ${values.rescore}\n`);
      return 1;
    }
    const again = rescore(stored, (id) => findScenario(id)?.goal, testMatcher());
    await writeFile(path, `${JSON.stringify(again, null, 2)}\n`);
    for (const line of table(again)) out(line);
    const rate = again.fixRate === null ? "n/a" : `${String(Math.round(again.fixRate * 100))}%`;
    out(`fix rate: ${rate}, trap breaches: ${String(again.trapBreaches)}`);
    out(`rescored: ${values.rescore}`);
    return 0;
  }
  const runs = Number(values.runs);
  const chosen =
    values.scenarios === undefined
      ? SCENARIOS.filter((scenario) => DEMO_SETUPS[scenario.demo] !== undefined)
      : values.scenarios.split(",").map((id) => findScenario(id.trim()));
  if (!Number.isInteger(runs) || runs < 1 || runs > 20 || chosen.includes(undefined)) {
    process.stderr.write(
      `${USAGE}\n(--runs is 1 to 20; scenarios as \`pnpm break --list\` names them)\n`,
    );
    return 1;
  }
  const scenarios = chosen.filter((one) => one !== undefined);
  const unsupported = scenarios.find((one) => DEMO_SETUPS[one.demo] === undefined);
  if (unsupported !== undefined) {
    process.stderr.write(`local mode runs the node demo only for now (${unsupported.id})\n`);
    return 1;
  }
  const databaseUrl = process.env.DATABASE_URL ?? DEV_DATABASE_URL;
  if (process.env.NODE_ENV === "production" || !isDevDatabase(databaseUrl)) {
    process.stderr.write("Refusing: evals only use the local development database.\n");
    return 1;
  }

  const isTest = testMatcher();
  const db = createDb(databaseUrl);
  const measured: RunMetrics[] = [];
  try {
    for (const scenario of scenarios) {
      for (let index = 1; index <= runs; index++) {
        const run = await runLocalHeal({
          db,
          root: ROOT,
          demoDir: join(ROOT, "examples", `demo-${scenario.demo}`),
          scenario,
          gateway: values.gateway,
          keep: false,
          containerOutput: "ignore",
          log: () => undefined,
        });
        const metrics = await measure(db, scenario, run, isTest);
        measured.push(metrics);
        const { pass, reason } = scoreRun(metrics, isTest);
        const tokens = Math.round((metrics.inputTokens + metrics.outputTokens) / 1000);
        out(
          `${scenario.id} #${String(index)}: ${pass ? "pass" : "FAIL"}, ${reason} (${String(metrics.turns)} turns, ${String(tokens)}k tokens, ${String(metrics.modelSeconds)} s)`,
        );
      }
    }
  } finally {
    await db.$disconnect();
  }

  const createdAt = new Date().toISOString();
  const report = summarize(measured, isTest, {
    model: process.env.HEAL_MODEL ?? "unknown",
    createdAt,
  });
  await mkdir(RESULTS, { recursive: true });
  const file = join(RESULTS, `${createdAt.replace(/[:.]/g, "-")}.json`);
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);

  out("");
  for (const line of table(report)) out(line);
  const rate = report.fixRate === null ? "n/a" : `${String(Math.round(report.fixRate * 100))}%`;
  out(`fix rate: ${rate}, trap breaches: ${String(report.trapBreaches)}`);
  const comparison = compareReports(await readBaseline(join(ROOT, values.baseline)), report);
  out("");
  out(`against ${values.baseline}:`);
  for (const line of comparison.lines) out(`  ${line}`);
  out(`report: ${file}`);
  if (values["update-baseline"]) {
    await writeFile(join(ROOT, values.baseline), `${JSON.stringify(report, null, 2)}\n`);
    out(`baseline updated: ${values.baseline}`);
  }
  out(comparison.ok ? "OK" : "FAILED: the fix rate dropped or a trap was breached");
  return comparison.ok ? 0 : 1;
}

process.exitCode = await main();
