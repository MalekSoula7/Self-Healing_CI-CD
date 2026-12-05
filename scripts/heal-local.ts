// `pnpm heal:local --repo examples/demo-node --scenario <name> [--keep]` (P4.6, SPEC §12): heals
// a broken copy of a demo repository end to end on this machine (`runLocalHeal`: the demo broken
// with a SPEC §14 scenario, a real attempt and session in the local database, heal-action in a
// hardened Linux container against the local gateway). `pnpm dev` must be running, with
// OLLAMA_URL set. Then it prints the attempt's timeline.
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEV_DATABASE_URL, createDb, forSystem } from "../packages/db/src/index";
import { findScenario } from "./lib/break-scenarios";
import { DEMO_SETUPS, timelineLine } from "./lib/heal-local";
import { isDevDatabase, runLocalHeal } from "./lib/local-run";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXAMPLES = join(ROOT, "examples");
const USAGE =
  "Usage: pnpm heal:local --repo examples/demo-node --scenario node/<name> [--gateway <url>] [--keep]";

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      repo: { type: "string" },
      scenario: { type: "string" },
      // The gateway as the container sees the host (`pnpm dev` serves it on :4000).
      gateway: { type: "string", default: "http://host.docker.internal:4000" },
      keep: { type: "boolean", default: false },
    },
  });
  const scenario = values.scenario === undefined ? undefined : findScenario(values.scenario);
  const repo = values.repo === undefined ? undefined : resolve(values.repo);
  // One of the demos: never this repository or any other directory (P4.6 review L5).
  if (repo === undefined || scenario === undefined || dirname(repo) !== EXAMPLES) {
    process.stderr.write(`${USAGE}\n(--repo must be one of ${relative(ROOT, EXAMPLES)}/)\n`);
    return 1;
  }
  if (DEMO_SETUPS[scenario.demo] === undefined) {
    process.stderr.write(`local mode runs the node demo only for now (${scenario.id})\n`);
    return 1;
  }
  const databaseUrl = process.env.DATABASE_URL ?? DEV_DATABASE_URL;
  if (process.env.NODE_ENV === "production" || !isDevDatabase(databaseUrl)) {
    process.stderr.write("Refusing: local mode only uses the local development database.\n");
    return 1;
  }

  const db = createDb(databaseUrl);
  try {
    const run = await runLocalHeal({
      db,
      root: ROOT,
      demoDir: repo,
      scenario,
      gateway: values.gateway,
      keep: values.keep,
      containerOutput: "inherit",
      log: out,
    });
    out("");
    out("timeline:");
    const system = await forSystem(db, run.orgId, "local-mode");
    for (const event of await system.attempts.history(run.attemptId)) out(timelineLine(event));
    const attempt = await system.attempts.brief(run.attemptId);
    out(`attempt ${run.attemptId} ended ${attempt?.status ?? "?"}`);
    if (values.keep) out(`kept the checkout at ${run.workDir}`);
    return run.containerStatus ?? 1;
  } finally {
    await db.$disconnect();
  }
}

process.exitCode = await main();
