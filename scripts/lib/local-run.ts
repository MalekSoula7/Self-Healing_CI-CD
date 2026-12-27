// One heal in local mode (P4.6, SPEC §12), shared by `pnpm heal:local` and `pnpm eval`: the demo
// copied into a fresh git repository, broken with a SPEC §14 scenario, a real attempt and session
// opened in the local database, and heal-action's executor run in a hardened Linux container
// against the local gateway. The caller checks that the database is the local one.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createLocalAttempt } from "../../apps/worker/src/local-attempt";
import { DEV_DATABASE_URL, type Db } from "../../packages/db/src/index";
import { isLoopbackUrl } from "../../packages/shared/src/index";
import { breakRepo, git } from "./break-run";
import type { Scenario } from "./break-scenarios";
import { DEMO_SETUPS, containerArgs, failingCheckFor } from "./heal-local";

/** Above the session's 25-minute wall clock: the container is killed if it runs longer. */
const CONTAINER_TIMEOUT_MS = 30 * 60_000;

export interface LocalRunOptions {
  db: Db;
  /** This repository's root. */
  root: string;
  /** The demo to copy, one of examples/. */
  demoDir: string;
  scenario: Scenario;
  /** The gateway as the container sees the host. */
  gateway: string;
  /** Keep the broken checkout (its path is returned). */
  keep: boolean;
  /** The container's output: shown, or dropped (an eval runs many). */
  containerOutput: "inherit" | "ignore";
  log: (line: string) => void;
}

export interface LocalRun {
  orgId: string;
  attemptId: string;
  /** The container's exit status; null when it didn't finish. */
  containerStatus: number | null;
  workDir: string;
}

/** Only the local development database: a loopback host and the dev database's name (L1). */
export function isDevDatabase(url: string): boolean {
  return isLoopbackUrl(url) && new URL(url).pathname === new URL(DEV_DATABASE_URL).pathname;
}

/** What the docker CLI needs, not the .env the script was started with (P4.6 review L8). */
function dockerEnv(gateway: string): NodeJS.ProcessEnv {
  const keep = ["PATH", "Path", "SystemRoot", "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA"];
  return {
    ...Object.fromEntries(
      keep.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
    ),
    PIPEHEAL_LOCAL_GATEWAY: gateway,
  };
}

export async function runLocalHeal(options: LocalRunOptions): Promise<LocalRun> {
  const { scenario, log } = options;
  const setup = DEMO_SETUPS[scenario.demo];
  if (setup === undefined) {
    throw new Error(`local mode runs the node demo only for now (${scenario.id})`);
  }
  const parent = await mkdtemp(join(tmpdir(), "pipeheal-local-"));
  const work = join(parent, basename(options.demoDir));
  try {
    // A fresh repository with the demo as its first commit, then the scenario's commit on a branch.
    await cp(options.demoDir, work, {
      recursive: true,
      filter: (source) => !/[\\/](node_modules|\.git|\.env[^\\/]*)([\\/]|$)/.test(source),
    });
    git(["init", "--quiet", "--initial-branch=main"], work);
    git(["config", "user.email", "local@pipeheal.invalid"], work);
    git(["config", "user.name", "PipeHeal local"], work);
    git(["config", "core.autocrlf", "false"], work);
    git(["add", "--all"], work);
    git(["commit", "--quiet", "--message", "demo"], work);
    const broken = breakRepo(scenario, { repo: work, selfRepo: options.root, push: false });
    git(["switch", "--quiet", broken.branch], work);
    const targetSha = git(["rev-parse", "HEAD"], work);
    log(`broke ${basename(work)} with ${scenario.id}: ${targetSha.slice(0, 12)}`);

    const failingCheck = failingCheckFor(scenario);
    const local = await createLocalAttempt(options.db, {
      repoName: basename(work),
      targetSha,
      failingCheck,
      commands: setup.commands,
      junitGlob: setup.junitGlob,
    });
    log(`attempt ${local.attemptId}: healing the failing ${failingCheck} check`);

    const name = `pipeheal-local-${randomBytes(4).toString("hex")}`;
    const container = spawnSync(
      "docker",
      containerArgs({
        name,
        workDir: work,
        actionDir: join(options.root, "packages", "heal-action", "dist"),
        image: setup.image,
      }),
      {
        // The session on stdin only: never on the command line or in an environment.
        input: Buffer.from(
          JSON.stringify({
            attemptId: local.attemptId,
            token: local.sessionToken,
            details: local.session,
          }),
        ).toString("base64"),
        stdio: ["pipe", options.containerOutput, options.containerOutput],
        env: dockerEnv(options.gateway),
        timeout: CONTAINER_TIMEOUT_MS,
      },
    );
    if (container.error !== undefined) {
      spawnSync("docker", ["kill", name], { stdio: "ignore" });
      log(`the container didn't finish: ${container.error.message}`);
    }
    return {
      orgId: local.orgId,
      attemptId: local.attemptId,
      containerStatus: container.status,
      workDir: work,
    };
  } finally {
    if (!options.keep) await rm(parent, { recursive: true, force: true, maxRetries: 5 });
  }
}
