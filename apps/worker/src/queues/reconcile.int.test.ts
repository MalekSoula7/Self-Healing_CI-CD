// Needs Postgres and Redis: `docker compose up -d`. The reconciler (SPEC §2.2, P5.3b) against the
// real database and queue, with GitHub on msw. Other test files share the database, so each sweep
// here is narrowed to the test's own attempt.
import { generateKeyPairSync, randomInt, randomUUID } from "node:crypto";
import { forSystem, installations, reconciliation } from "@pipeheal/db";
import { createTestDb } from "@pipeheal/db/testing";
import { createGitHubApp } from "@pipeheal/github";
import { createLogger } from "@pipeheal/shared/logger";
import { Worker } from "bullmq";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createRedis } from "../redis";
import { reconcile, type ReconcileDeps } from "./reconcile";
import { createSubmissionsQueue } from "./submissions";

const db = createTestDb();
const github = setupServer();
const logger = createLogger({ level: "silent", service: "test" });
const redis = createRedis(process.env.REDIS_URL ?? "redis://localhost:6379", logger);
const prefix = `test-${randomUUID()}`;
const queue = createSubmissionsQueue(redis, prefix);
const githubId = () => BigInt(randomInt(1, 2 ** 47));
const sha = () => randomUUID().replaceAll("-", "").padEnd(40, "0");
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

beforeAll(() => {
  github.listen({ onUnhandledRequest: "error" });
});
afterEach(() => {
  github.resetHandlers();
});
afterAll(async () => {
  github.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await redis.quit();
  await db.$disconnect();
});

/** A claimed failure and its attempt, then put into the state a test needs. */
async function attempt() {
  const login = `S${randomUUID().replaceAll("-", "").slice(0, 20)}`;
  const org = await installations(db, "test").upsert({
    githubAccountId: githubId(),
    login,
    accountType: "ORG",
    installationId: githubId(),
  });
  const system = await forSystem(db, org.id, "test");
  const githubRepoId = githubId();
  const [repo] = await system.repositories.syncInstalled([
    { githubRepoId, fullName: `${login}/app`, defaultBranch: "main" },
  ]);
  if (repo === undefined) throw new Error("test setup: no repository");
  await system.repositories.setEnabled(repo.id, true);
  const ci = githubId();
  await system.workflows.syncInstalled(repo.id, [
    { githubWorkflowId: ci, path: ".github/workflows/ci.yml", name: "CI", selected: true },
  ]);
  const { failure } = await system.failures.recordFailedRun(repo.id, {
    headSha: sha(),
    headBranch: "main",
    runId: githubId(),
    runAttempt: 1,
    workflowId: ci,
    workflowName: "CI",
    workflowPath: ".github/workflows/ci.yml",
    conclusion: "failure",
    htmlUrl: null,
    jobs: [{ githubJobId: githubId(), name: "check", failedStep: "Test", htmlUrl: null }],
  });
  const created = await system.attempts.create({
    failureId: failure.id,
    targetSha: failure.headSha,
    failingCheck: "test",
  });
  await db.pipelineFailure.update({ where: { id: failure.id }, data: { status: "HEALING" } });
  const commitSha = sha();
  const branch = `pipeheal/${failure.id.slice(-10)}-1`;
  const set = (data: Parameters<typeof db.healAttempt.update>[0]["data"]) =>
    db.healAttempt.update({ where: { id: created.id }, data });
  const state = async () => {
    const stored = await db.healAttempt.findUniqueOrThrow({ where: { id: created.id } });
    const current = await db.pipelineFailure.findUniqueOrThrow({ where: { id: failure.id } });
    return {
      attempt: stored.status,
      failure: current.status,
      reason: stored.endReason,
      pr: stored.prNumber,
    };
  };
  return {
    org,
    system,
    repoId: repo.id,
    githubRepoId,
    fullName: repo.fullName,
    failureId: failure.id,
    attemptId: created.id,
    commitSha,
    branch,
    ci,
    set,
    state,
  };
}

type Fixture = Awaited<ReturnType<typeof attempt>>;

function deps(f: Fixture, overrides: Partial<ReconcileDeps> = {}): ReconcileDeps {
  const mine = <T extends { orgId: string }>(rows: T[]) => rows.filter((r) => r.orgId === f.org.id);
  return {
    db,
    githubApp: createGitHubApp({ appId: 1234, privateKey, retries: 0 }),
    pacing: {
      record: () => undefined,
      pause: () => Promise.resolve(),
      pausedUntil: () => Promise.resolve(null),
    },
    submissions: queue,
    jobs: {
      enqueuePolicyFile: () => Promise.resolve(),
      enqueueTriage: () => Promise.resolve(),
      enqueueFlakyCheck: () => Promise.resolve(),
    },
    logger,
    due: async (now) => {
      const due = await reconciliation(db).due(now, 1_000_000);
      return {
        expired: mine(due.expired),
        submissions: mine(due.submissions),
        publishing: mine(due.publishing),
        opened: mine(due.opened),
        unsettled: mine(due.unsettled),
        reruns: mine(due.reruns),
        outcomes: mine(due.outcomes),
        untriaged: mine(due.untriaged),
        undispatched: mine(due.undispatched),
      };
    },
    ...overrides,
  };
}

function mockGitHub(
  f: Fixture,
  options: {
    runs?: Record<string, unknown>[];
    pulls?: "open" | "none" | "other-base" | "other-head";
    pullState?: "open" | "closed";
  } = {},
) {
  const api = `https://api.github.com/repos/${f.fullName}`;
  const comments: string[] = [];
  const pullState = options.pullState ?? "open";
  const repoRef = { id: Number(f.githubRepoId), full_name: f.fullName };
  const pull = (base: string, head = f.commitSha) => ({
    number: 42,
    html_url: `https://github.com/${f.fullName}/pull/42`,
    state: "open",
    draft: true,
    merged: false,
    head: { ref: f.branch, sha: head, repo: repoRef },
    base: { ref: base, repo: repoRef },
  });
  github.use(
    http.post("https://api.github.com/app/installations/:id/access_tokens", async ({ request }) => {
      const text = await request.text();
      const token = {
        token: "ghs_testInstallationToken00000000000000",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      };
      if (text === "") return HttpResponse.json(token);
      const scope = z
        .object({
          repository_ids: z.array(z.number()),
          permissions: z.record(z.string(), z.string()),
        })
        .parse(JSON.parse(text));
      return HttpResponse.json({
        ...token,
        repository_selection: "selected",
        permissions: { ...scope.permissions, metadata: "read" },
        repositories: scope.repository_ids.map((id) => ({ id })),
      });
    }),
    http.get(`${api}/actions/runs`, () =>
      HttpResponse.json({ total_count: 0, workflow_runs: options.runs ?? [] }),
    ),
    http.get(`${api}/pulls`, () =>
      HttpResponse.json(
        options.pulls === "none"
          ? []
          : [
              pull(
                options.pulls === "other-base" ? "release" : "main",
                options.pulls === "other-head" ? sha() : f.commitSha,
              ),
            ],
      ),
    ),
    http.get(`${api}/pulls/42`, () => HttpResponse.json({ ...pull("main"), state: pullState })),
    http.get(`${api}/actions/runs/:runId/attempts/:attempt/jobs`, ({ params }) =>
      HttpResponse.json({
        total_count: 1,
        jobs: [
          {
            id: 7001,
            run_id: Number(params.runId),
            run_attempt: 1,
            name: "check",
            status: "completed",
            conclusion: "success",
            html_url: null,
            steps: [{ name: "Test", number: 1, conclusion: "success" }],
          },
        ],
      }),
    ),
    http.post(`${api}/issues/42/comments`, async ({ request }) => {
      comments.push(z.object({ body: z.string() }).parse(await request.json()).body);
      return HttpResponse.json({ id: 1, html_url: "https://github.com/x" }, { status: 201 });
    }),
  );
  return { comments };
}

/** What is due by the real clock, whatever clock the sweep is given. */
function dueNow(f: Fixture): NonNullable<ReconcileDeps["due"]> {
  const { due } = deps(f);
  if (due === undefined) throw new Error("test setup: no listing");
  return () => due(new Date());
}

/** As `recordPullRequest` leaves them, `minutes` ago. */
async function opened(f: Fixture, minutes: number) {
  await db.pipelineFailure.update({ where: { id: f.failureId }, data: { status: "PR_OPENED" } });
  await f.set({
    status: "PR_OPENED",
    branch: f.branch,
    commitSha: f.commitSha,
    prNumber: 42,
    prOpenedAt: ago(minutes),
  });
}

/** A job that ran and left its attempt where it was. */
async function finishedJob(name: string, attemptId: string) {
  const job = await queue.add(name, {}, { jobId: `${name}-${attemptId}` });
  const worker = new Worker(queue.name, () => Promise.resolve(), { connection: redis, prefix });
  await vi.waitFor(async () => {
    expect(await job.getState()).toBe("completed");
  });
  await worker.close();
}

describe("reconcile: attempts with a runner", () => {
  it("fails a healer that never started", async () => {
    const f = await attempt();
    await f.set({ dispatchedAt: ago(16) });

    await reconcile(deps(f));

    await expect(f.state()).resolves.toMatchObject({
      attempt: "FAILED",
      failure: "FAILED",
      reason: "the healer never started",
    });
  });

  it("settles a failure whose attempt ended without a pull request", async () => {
    const f = await attempt();
    await f.set({ status: "GAVE_UP" });

    await reconcile(deps(f));

    await expect(f.state()).resolves.toMatchObject({ failure: "NEEDS_HUMAN" });
  });
});

describe("reconcile: lost jobs", () => {
  it.each([
    ["VALIDATING", "validate"],
    ["VALIDATED", "publish"],
  ] as const)("queues a lost %s attempt's job again", async (status, name) => {
    const f = await attempt();
    await f.set({ status, approvedAt: new Date(), approvedById: "approver", updatedAt: ago(11) });

    await reconcile(deps(f));

    await expect(queue.getJob(`${name}-${f.attemptId}`)).resolves.toBeDefined();
    await expect(f.state()).resolves.toMatchObject({ attempt: status });
  });

  it("never queues the publish of a fix nobody approved (D23)", async () => {
    const f = await attempt();
    await f.set({ status: "VALIDATED", updatedAt: ago(3 * 60) });

    await reconcile(deps(f));

    await expect(queue.getJob(`publish-${f.attemptId}`)).resolves.toBeUndefined();
    await expect(f.state()).resolves.toMatchObject({ attempt: "VALIDATED" });
  });

  it("leaves a job that is still queued, however old", async () => {
    const f = await attempt();
    await f.set({ status: "VALIDATING", updatedAt: ago(3 * 60) });
    await queue.add("validate", {}, { jobId: `validate-${f.attemptId}` });

    await reconcile(deps(f));

    await expect(f.state()).resolves.toMatchObject({ attempt: "VALIDATING" });
  });

  it.each([
    ["VALIDATING", "REJECTED"],
    ["VALIDATED", "FAILED"],
  ] as const)(
    "gives up on a %s attempt whose job left it there for 2 hours",
    async (status, ended) => {
      const f = await attempt();
      // What the runner uploaded: a VALIDATING attempt always has it.
      await db.attemptSubmission.create({
        data: {
          orgId: f.org.id,
          attemptId: f.attemptId,
          requestHash: "e".repeat(64),
          files: [],
          checks: [],
          afterTests: { available: false, reason: "no report" },
        },
      });
      await f.set({
        status,
        approvedAt: new Date(),
        approvedById: "approver",
        updatedAt: ago(2 * 60 + 1),
      });
      await finishedJob(status === "VALIDATING" ? "validate" : "publish", f.attemptId);

      await reconcile(deps(f));

      await expect(f.state()).resolves.toMatchObject({ attempt: ended, failure: "FAILED" });
    },
  );
});

describe("reconcile: finished and lost jobs", () => {
  it("queues a lost job again however long it has waited", async () => {
    const f = await attempt();
    await f.set({
      status: "VALIDATED",
      approvedAt: new Date(),
      approvedById: "approver",
      updatedAt: ago(5 * 60),
    });

    await reconcile(deps(f));

    await expect(queue.getJob(`publish-${f.attemptId}`)).resolves.toBeDefined();
    await expect(f.state()).resolves.toMatchObject({ attempt: "VALIDATED" });
  });

  it("replaces a finished job within the timeout", async () => {
    const f = await attempt();
    await f.set({
      status: "VALIDATED",
      approvedAt: new Date(),
      approvedById: "approver",
      updatedAt: ago(11),
    });
    await finishedJob("publish", f.attemptId);

    await reconcile(deps(f));

    const job = await queue.getJob(`publish-${f.attemptId}`);
    await expect(job?.getState()).resolves.not.toBe("completed");
  });
});

describe("reconcile: interrupted publishing", () => {
  const publishing = (f: Fixture, commitSha: string | null = f.commitSha) =>
    f.set({ status: "PUBLISHING", branch: f.branch, commitSha, updatedAt: ago(16) });

  it("records the pull request GitHub has for the branch", async () => {
    const f = await attempt();
    await publishing(f);
    mockGitHub(f);

    await reconcile(deps(f));

    await expect(f.state()).resolves.toMatchObject({
      attempt: "PR_OPENED",
      failure: "PR_OPENED",
      pr: 42,
    });
  });

  it.each(["none", "other-base", "other-head"] as const)(
    "fails without its own pull request (%s)",
    async (pulls) => {
      const f = await attempt();
      await publishing(f);
      mockGitHub(f, { pulls });

      await reconcile(deps(f));

      await expect(f.state()).resolves.toMatchObject({
        attempt: "FAILED",
        reason: "no pull request with PipeHeal's commit was found",
      });
    },
  );

  it("fails without asking GitHub when no commit was recorded", async () => {
    const f = await attempt();
    await publishing(f, null);

    await reconcile(deps(f));

    await expect(f.state()).resolves.toMatchObject({ attempt: "FAILED" });
  });
});

describe("reconcile: verification timeouts", () => {
  const run = (f: Fixture, status: string, conclusion: string | null) => ({
    id: Number(githubId()),
    run_attempt: 1,
    workflow_id: Number(f.ci),
    name: "CI",
    path: ".github/workflows/ci.yml",
    head_sha: f.commitSha,
    head_branch: f.branch,
    event: "pull_request",
    status,
    conclusion,
    html_url: "https://github.com/x/y/actions/runs/1",
    repository: { id: Number(f.githubRepoId), full_name: f.fullName },
    head_repository: { id: Number(f.githubRepoId), full_name: f.fullName },
  });

  it("verifies a pull request whose webhook was missed", async () => {
    const f = await attempt();
    await opened(f, 11);
    mockGitHub(f, { runs: [run(f, "completed", "success")] });

    await reconcile(deps(f));

    await expect(f.state()).resolves.toMatchObject({ attempt: "VERIFIED", failure: "VERIFIED" });
  });

  it("waits within the timeouts", async () => {
    const noRuns = await attempt();
    await opened(noRuns, 20);
    mockGitHub(noRuns);
    await reconcile(deps(noRuns));
    await expect(noRuns.state()).resolves.toMatchObject({ attempt: "PR_OPENED" });

    const running = await attempt();
    await opened(running, 5 * 60);
    mockGitHub(running, { runs: [run(running, "in_progress", null)] });
    await reconcile(deps(running));
    await expect(running.state()).resolves.toMatchObject({ attempt: "PR_OPENED" });
  });

  it.each([
    [31, null, "no CI run of a watched workflow started on the pull request"],
    [31, "skipped", "the workflow that failed didn't run and pass on the pull request"],
    [6 * 60 + 1, "running", "CI didn't finish within 6 hours"],
  ])("is UNVERIFIED after %i minutes (%s), with one comment", async (minutes, kind, reason) => {
    const f = await attempt();
    await opened(f, minutes);
    const runs =
      kind === null
        ? []
        : [kind === "running" ? run(f, "in_progress", null) : run(f, "completed", "skipped")];
    const { comments } = mockGitHub(f, { runs });

    await reconcile(deps(f));
    await reconcile(deps(f));

    await expect(f.state()).resolves.toMatchObject({
      attempt: "UNVERIFIED",
      failure: "UNVERIFIED",
      reason,
    });
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(reason);
  });

  it("records a disabled repository as UNVERIFIED without calling GitHub", async () => {
    const f = await attempt();
    await opened(f, 11);
    await f.system.repositories.setEnabled(f.repoId, false);

    await reconcile(deps(f));

    await expect(f.state()).resolves.toMatchObject({ attempt: "UNVERIFIED" });
  });

  it("skips an installation GitHub is rate-limiting", async () => {
    const f = await attempt();
    await opened(f, 60);

    await reconcile(
      deps(f, {
        pacing: {
          record: () => undefined,
          pause: () => Promise.resolve(),
          pausedUntil: () => Promise.resolve(new Date(Date.now() + 60_000)),
        },
      }),
    );

    await expect(f.state()).resolves.toMatchObject({ attempt: "PR_OPENED" });
  });
});

describe("reconcile: a missed outcome", () => {
  it("records what GitHub says about a pull request no event reported", async () => {
    const f = await attempt();
    await opened(f, 6 * 60 + 1);
    await f.set({ status: "VERIFIED" });
    mockGitHub(f, { pullState: "closed" });

    await reconcile(deps(f));

    await expect(
      db.healAttempt.findUniqueOrThrow({ where: { id: f.attemptId } }),
    ).resolves.toMatchObject({ outcome: "CLOSED" });
  });
});

describe("reconcile: failures nothing is working on (P5.8 L3)", () => {
  async function waiting(status: "DETECTED" | "TRIAGED") {
    const f = await attempt();
    await db.pipelineFailure.update({
      where: { id: f.failureId },
      data: { status, createdAt: ago(30), windowClosesAt: ago(25), updatedAt: ago(30) },
    });
    const jobs = {
      enqueuePolicyFile: vi.fn(() => Promise.resolve()),
      enqueueTriage: vi.fn(() => Promise.resolve()),
      enqueueFlakyCheck: vi.fn(() => Promise.resolve()),
    };
    const target = {
      orgId: f.org.id,
      failureId: f.failureId,
      installationId: f.org.installationId,
    };
    return { f, jobs, target };
  }

  it("closes the window of an undiagnosed failure and queues its triage again", async () => {
    const { f, jobs, target } = await waiting("DETECTED");
    const now = new Date("2026-11-30T10:20:00Z");
    const sweep = () => reconcile(deps(f, { jobs, now: () => now, due: dueNow(f) }));

    await sweep();
    await sweep();

    const key = `reconcile-${String(Math.floor(now.getTime() / 3_600_000))}`;
    expect(jobs.enqueueTriage.mock.calls).toEqual([
      [target, key],
      [target, key],
    ]);
    expect(jobs.enqueuePolicyFile).toHaveBeenCalledWith(target, key);
    const stored = await db.pipelineFailure.findUniqueOrThrow({ where: { id: f.failureId } });
    expect(stored.windowClosedAt).not.toBeNull();
  });

  it("queues a triaged failure's dispatch again only while dispatch is enabled", async () => {
    const { f, jobs, target } = await waiting("TRIAGED");

    await reconcile(deps(f, { jobs }));
    expect(jobs.enqueueFlakyCheck).not.toHaveBeenCalled();

    await reconcile(deps(f, { jobs, dispatchEnabled: true }));
    expect(jobs.enqueueFlakyCheck).toHaveBeenCalledWith(
      target,
      expect.stringMatching(/^reconcile-[0-9]+$/),
    );
    expect(jobs.enqueueTriage).not.toHaveBeenCalled();
  });
});
