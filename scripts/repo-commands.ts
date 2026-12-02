// `pnpm repo:commands --org <slug> --repo <owner/name> --demo node` (P5.7): sets a sandbox
// repository's check commands to a demo's, so the dispatcher can heal it. Until onboarding
// detects commands (P6.2), nothing else sets them for a real repository. Development database
// only; the change goes through the org-scoped helper and is audited.
import { parseArgs } from "node:util";
import { DEV_DATABASE_URL, createDb, forSystem, installations } from "../packages/db/src/index";
import { isLoopbackUrl } from "../packages/shared/src/index";
import { demoCommands, pickRepository } from "./lib/repo-commands";

const USAGE = "Usage: pnpm repo:commands --org <slug> --repo <owner/name> --demo node";

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      org: { type: "string" },
      repo: { type: "string" },
      demo: { type: "string", default: "node" },
    },
  });
  const setup = demoCommands(values.demo);
  if (values.org === undefined || values.repo === undefined || setup === null) {
    out(USAGE);
    return 2;
  }
  const url = process.env.DATABASE_URL ?? DEV_DATABASE_URL;
  if (!isLoopbackUrl(url) || new URL(url).pathname !== new URL(DEV_DATABASE_URL).pathname) {
    out("Refusing: repo:commands only changes the local development database.");
    return 2;
  }
  const db = createDb(url);
  try {
    const org = await installations(db, "repo-commands").findBySlug(values.org);
    if (org === null) {
      out(`No organization "${values.org}". Install the App on it first.`);
      return 1;
    }
    const system = await forSystem(db, org.id, "repo-commands");
    const repo = pickRepository(await system.repositories.list(), values.repo);
    if (repo === null) {
      out(`${org.login} has no installed repository "${values.repo}".`);
      return 1;
    }
    await system.repositories.setCommands(repo.id, setup);
    out(
      `${repo.fullName}: commands set to the ${values.demo} demo's (enabled: ${String(repo.enabled)}).`,
    );
    return 0;
  } finally {
    await db.$disconnect();
  }
}

process.exitCode = await main();
