// Needs Postgres: `docker compose up -d`. The dispatcher's database side (P4.8, D18): claiming a
// triaged failure under its caps, settling one at its diagnosis, and failing a dispatch.
import { randomInt, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { installations } from "./installations";
import { forSystem } from "./scope";
import { createTestDb } from "./testing";

const db = createTestDb();
const githubId = () => BigInt(randomInt(1, 2 ** 47));
const sha = () => randomUUID().replaceAll("-", "").padEnd(40, "0");

/** An org with two repositories; `fail()` records (and triages) a new failure in one. */
async function tenant() {
  const login = `D${randomUUID().replaceAll("-", "").slice(0, 20)}`;
  const org = await installations(db, "test").upsert({
    githubAccountId: githubId(),
    login,
    accountType: "ORG",
    installationId: githubId(),
  });
  const system = await forSystem(db, org.id, "test");
  const [repo, other] = await system.repositories.syncInstalled([
    { githubRepoId: githubId(), fullName: `${login}/app`, defaultBranch: "main" },
    { githubRepoId: githubId(), fullName: `${login}/lib`, defaultBranch: "main" },
  ]);
  if (repo === undefined || other === undefined) throw new Error("test setup: no repository");
  await system.repositories.setEnabled(repo.id, true);
  await system.repositories.setEnabled(other.id, true);

  async function fail(repoId: string = repo?.id ?? "", triage = true) {
    const runId = githubId();
    const { failure } = await system.failures.recordFailedRun(repoId, {
      headSha: sha(),
      headBranch: "main",
      runId,
      runAttempt: 1,
      workflowId: 11n,
      workflowName: "CI",
      workflowPath: ".github/workflows/ci.yml",
      conclusion: "failure",
      htmlUrl: null,
      jobs: [{ githubJobId: githubId(), name: "check", failedStep: "Test", htmlUrl: null }],
    });
    if (triage) {
      await system.failures.recordTriage(failure.id, {
        category: "test",
        confidence: 0.9,
        summary: "A test failed.",
      });
    }
    return failure;
  }

  const claim = (failureId: string, caps: { perFailure?: number; perDay?: number } = {}) =>
    system.attempts.claimDispatch({
      failureId,
      failingCheck: "test",
      maxAttemptsPerFailure: caps.perFailure ?? 2,
      maxAttemptsPerDay: caps.perDay ?? 20,
    });

  return { system, repo, other, fail, claim };
}

describe("attempts.claimDispatch", () => {
  it("creates attempt 1 on the failure's head commit, and the failure is HEALING", async () => {
    const { system, fail, claim } = await tenant();
    const failure = await fail();

    const result = await claim(failure.id);

    expect(result).toMatchObject({
      outcome: "created",
      attempt: {
        attemptNo: 1,
        status: "DISPATCHED",
        targetSha: failure.headSha,
        failingCheck: "test",
      },
    });
    expect((await system.failures.get(failure.id))?.status).toBe("HEALING");
  });

  it("only claims a TRIAGED failure", async () => {
    const { fail, claim } = await tenant();
    const detected = await fail(undefined, false);
    const healing = await fail();
    await claim(healing.id);

    await expect(claim(detected.id)).resolves.toEqual({ outcome: "not_ready", status: "DETECTED" });
    await expect(claim(healing.id)).resolves.toEqual({ outcome: "not_ready", status: "HEALING" });
  });

  it("waits while the repository has an attempt in flight; other repositories go on", async () => {
    const { other, fail, claim } = await tenant();
    await claim((await fail()).id);

    await expect(claim((await fail()).id)).resolves.toEqual({ outcome: "busy" });
    await expect(claim((await fail(other.id)).id)).resolves.toMatchObject({ outcome: "created" });
  });

  it("doesn't claim for a disabled repository or while a re-run of ours is pending", async () => {
    const { system, repo, fail, claim } = await tenant();
    const pending = await fail();
    const run = (await system.failures.get(pending.id))?.runs[0];
    if (run === undefined) throw new Error("test setup: no run");
    await system.failures.claimRerun(run.id);

    await expect(claim(pending.id)).resolves.toMatchObject({ outcome: "not_ready" });
    const later = await fail();
    await system.repositories.setEnabled(repo.id, false);
    await expect(claim(later.id)).resolves.toMatchObject({ outcome: "not_ready" });
  });

  it("doesn't count a dispatch past its timeout, or an expired session, as in flight", async () => {
    const { fail, claim } = await tenant();
    const stuck = await claim((await fail()).id);
    if (stuck.outcome !== "created") throw new Error("test setup: no attempt");
    await db.healAttempt.update({
      where: { id: stuck.attempt.id },
      data: { dispatchedAt: new Date(Date.now() - 16 * 60_000) },
    });
    const expired = await claim((await fail()).id);
    if (expired.outcome !== "created") throw new Error("test setup: not claimed");
    await db.healAttempt.update({
      where: { id: expired.attempt.id },
      data: {
        status: "RUNNING",
        sessionOpenedAt: new Date(Date.now() - 50 * 60_000),
        sessionExpiresAt: new Date(Date.now() - 60_000),
      },
    });

    await expect(claim((await fail()).id)).resolves.toMatchObject({ outcome: "created" });
  });

  it("holds the repository while a fix is validated or published, for a bounded time", async () => {
    const { fail, claim } = await tenant();
    const first = await claim((await fail()).id);
    if (first.outcome !== "created") throw new Error("test setup: no attempt");
    await db.healAttempt.update({
      where: { id: first.attempt.id },
      data: { status: "VALIDATING" },
    });

    await expect(claim((await fail()).id)).resolves.toEqual({ outcome: "busy" });
    await db.$executeRaw`UPDATE "HealAttempt" SET "updatedAt" = now() - interval '3 hours' WHERE id = ${first.attempt.id}::uuid`;
    await expect(claim((await fail()).id)).resolves.toMatchObject({ outcome: "created" });
  });

  it("stops at the failure's attempt cap", async () => {
    const { system, fail, claim } = await tenant();
    const failure = await fail();
    const first = await claim(failure.id);
    if (first.outcome !== "created") throw new Error("test setup: no attempt");
    await system.attempts.failDispatch(first.attempt.id, { reason: "x", failureStatus: "FAILED" });
    // As if the failure were triaged again for a retry: only TRIAGED can be claimed.
    await db.pipelineFailure.update({ where: { id: failure.id }, data: { status: "TRIAGED" } });

    await expect(claim(failure.id, { perFailure: 1 })).resolves.toEqual({
      outcome: "capped",
      reason: "the failure's attempt cap is reached",
    });
  });

  it("stops at the organization's daily cap, across repositories", async () => {
    const { other, fail, claim } = await tenant();
    await claim((await fail()).id, { perDay: 1 });

    await expect(claim((await fail(other.id)).id, { perDay: 1 })).resolves.toEqual({
      outcome: "capped",
      reason: "the organization's daily attempt cap is reached",
    });
  });

  it("lets only one of two racing claims on a repository win", async () => {
    const { fail, claim } = await tenant();
    const one = await fail();
    const two = await fail();

    const results = await Promise.allSettled([claim(one.id), claim(two.id)]);
    const created = results.filter(
      (result) => result.status === "fulfilled" && result.value.outcome === "created",
    );

    // The loser is "busy", or its serializable transaction failed (its job retries).
    expect(created).toHaveLength(1);
  });

  it("refuses caps out of range", async () => {
    const { system, fail } = await tenant();
    const failure = await fail();

    await expect(
      system.attempts.claimDispatch({
        failureId: failure.id,
        failingCheck: "test",
        maxAttemptsPerFailure: 0,
        maxAttemptsPerDay: 20,
      }),
    ).rejects.toThrow();
  });
});

describe("attempts.failDispatch", () => {
  it("fails a dispatched attempt and sends the failure to setup", async () => {
    const { system, fail, claim } = await tenant();
    const failure = await fail();
    const result = await claim(failure.id);
    if (result.outcome !== "created") throw new Error("test setup: no attempt");

    const failed = await system.attempts.failDispatch(result.attempt.id, {
      reason: "the healer workflow is missing",
      failureStatus: "NEEDS_SETUP",
    });

    expect(failed).toMatchObject({ status: "FAILED", endReason: "the healer workflow is missing" });
    expect(failed.finishedAt).not.toBeNull();
    expect(await system.failures.get(failure.id)).toMatchObject({
      status: "NEEDS_SETUP",
      skipReason: "the healer workflow is missing",
    });
  });

  it("leaves an attempt alone once a runner has its session", async () => {
    const { system, fail, claim } = await tenant();
    const result = await claim((await fail()).id);
    if (result.outcome !== "created") throw new Error("test setup: no attempt");
    await db.healAttempt.update({
      where: { id: result.attempt.id },
      data: { status: "RUNNING", sessionOpenedAt: new Date() },
    });

    await expect(
      system.attempts.failDispatch(result.attempt.id, { reason: "x", failureStatus: "FAILED" }),
    ).resolves.toMatchObject({ status: "RUNNING" });
  });
});

describe("failures.settle", () => {
  it("settles a triaged failure with its reason, and nothing else", async () => {
    const { system, fail, claim } = await tenant();
    const triaged = await fail();
    const healing = await fail();
    await claim(healing.id);

    await expect(
      system.failures.settle(triaged.id, { status: "SKIPPED", reason: "branch out of scope" }),
    ).resolves.toMatchObject({ status: "SKIPPED", skipReason: "branch out of scope" });
    await expect(
      system.failures.settle(healing.id, { status: "SKIPPED", reason: "x" }),
    ).resolves.toMatchObject({ status: "HEALING", skipReason: null });
  });
});

describe("attempts.claimDispatch superseding older heals (P5.5)", () => {
  const REASON = "superseded by a newer failure on the branch";
  const claimOnly = (t: Awaited<ReturnType<typeof tenant>>, failureId: string, perDay = 20) =>
    t.system.attempts.claimDispatch({
      failureId,
      failingCheck: "test",
      maxAttemptsPerFailure: 2,
      maxAttemptsPerDay: perDay,
      supersede: true,
    });
  /** The claim, then what the dispatcher does once the healer run started. */
  const claimNewer = async (
    t: Awaited<ReturnType<typeof tenant>>,
    failureId: string,
    perDay = 20,
  ) => {
    const result = await claimOnly(t, failureId, perDay);
    if (result.outcome === "created") {
      const runId = BigInt(Math.trunc(Math.random() * 2 ** 47) + 1);
      await t.system.attempts.recordDispatch(result.attempt.id, runId, { supersede: true });
    }
    return result;
  };

  /** An older failure with an attempt in `status`, then a newer triaged one on the branch. */
  async function olderThenNewer(status: "RUNNING" | "VALIDATED" | "PUBLISHING" | "PR_OPENED") {
    const t = await tenant();
    const older = await t.fail();
    const first = await t.claim(older.id);
    if (first.outcome !== "created") throw new Error("test setup: not claimed");
    await db.healAttempt.update({
      where: { id: first.attempt.id },
      data: {
        status,
        // A VALIDATED fix is only published once approved (D23).
        approvedAt: new Date(),
        approvedById: "approver",
        sessionOpenedAt: new Date(),
        sessionExpiresAt: new Date(Date.now() + 60_000),
        sessionTokenHash: sha() + sha().slice(0, 24),
      },
    });
    const newer = await t.fail();
    const supersede = (perDay?: number) => claimNewer(t, newer.id, perDay);
    const state = async () => ({
      attempt: await db.healAttempt.findUniqueOrThrow({ where: { id: first.attempt.id } }),
      failure: await db.pipelineFailure.findUniqueOrThrow({ where: { id: older.id } }),
    });
    return { ...t, older, newer, supersede, state };
  }

  it.each(["RUNNING", "VALIDATED"] as const)(
    "ends a %s heal of an older failure and revokes its session",
    async (status) => {
      const f = await olderThenNewer(status);

      await expect(f.supersede()).resolves.toMatchObject({ outcome: "created" });

      const { attempt, failure } = await f.state();
      expect(attempt).toMatchObject({
        status: "FAILED",
        endReason: REASON,
        sessionTokenHash: null,
      });
      expect(failure).toMatchObject({ status: "SKIPPED", skipReason: REASON });
    },
  );

  it("settles older failures not healed yet", async () => {
    const t = await tenant();
    const detected = await t.fail(undefined, false);
    const triaged = await t.fail();
    const newer = await t.fail();

    await claimNewer(t, newer.id);

    for (const id of [detected.id, triaged.id]) {
      expect(await t.system.failures.get(id)).toMatchObject({
        status: "SKIPPED",
        skipReason: REASON,
      });
    }
  });

  it("waits for a publish in progress rather than cut it off", async () => {
    const f = await olderThenNewer("PUBLISHING");

    await expect(f.supersede()).resolves.toEqual({ outcome: "busy" });
    expect((await f.state()).attempt.status).toBe("PUBLISHING");
  });

  it("leaves an open pull request to its reviewer", async () => {
    const f = await olderThenNewer("PR_OPENED");
    await db.pipelineFailure.update({ where: { id: f.older.id }, data: { status: "PR_OPENED" } });

    await expect(f.supersede()).resolves.toMatchObject({ outcome: "created" });

    expect(await f.state()).toMatchObject({
      attempt: { status: "PR_OPENED" },
      failure: { status: "PR_OPENED" },
    });
  });

  it("ends nothing when the new heal can't start", async () => {
    const f = await olderThenNewer("RUNNING");

    await expect(f.supersede(1)).resolves.toMatchObject({ outcome: "capped" });
    expect((await f.state()).attempt.status).toBe("RUNNING");
  });

  it("leaves newer failures, other branches and other repositories alone", async () => {
    const t = await tenant();
    const branch = await t.fail();
    await db.pipelineFailure.update({
      where: { id: branch.id },
      data: { headBranch: "release" },
    });
    const elsewhere = await t.fail(t.other.id);
    const mine = await t.fail();
    const later = await t.fail();

    await claimNewer(t, mine.id);

    for (const id of [later.id, elsewhere.id, branch.id]) {
      expect((await t.system.failures.get(id))?.status).toBe("TRIAGED");
    }
  });

  it("ends nothing at the claim, and nothing at all if the dispatch fails", async () => {
    const f = await olderThenNewer("RUNNING");
    const result = await claimOnly(f, f.newer.id);
    if (result.outcome !== "created") throw new Error("test setup: not claimed");
    expect((await f.state()).attempt.status).toBe("RUNNING");

    await f.system.attempts.failDispatch(result.attempt.id, {
      reason: "x",
      failureStatus: "FAILED",
    });

    expect((await f.state()).attempt.status).toBe("RUNNING");
  });

  it("holds an older publish back while the newer heal is pending", async () => {
    const f = await olderThenNewer("VALIDATED");
    const olderId = (await f.state()).attempt.id;
    const result = await claimOnly(f, f.newer.id);
    if (result.outcome !== "created") throw new Error("test setup: not claimed");

    await expect(f.system.attempts.claimPublish(olderId, "pipeheal/old-1")).resolves.toBe(false);
    await f.system.attempts.failDispatch(result.attempt.id, {
      reason: "x",
      failureStatus: "FAILED",
    });
    await expect(f.system.attempts.claimPublish(olderId, "pipeheal/old-1")).resolves.toBe(true);
  });

  it("never lets the newer claim and the older publish both win a race (P5.8)", async () => {
    for (let round = 0; round < 10; round += 1) {
      const f = await olderThenNewer("VALIDATED");
      const olderId = (await f.state()).attempt.id;

      const [claimed, published] = await Promise.all([
        claimOnly(f, f.newer.id),
        f.system.attempts.claimPublish(olderId, `pipeheal/race-${String(round)}`),
      ]);

      expect(claimed.outcome === "created" && published).toBe(false);
    }
  });

  it("hands a superseded retry's failure to a person: its pull request is open", async () => {
    const t = await tenant();
    const older = await t.fail();
    const first = await t.claim(older.id);
    if (first.outcome !== "created") throw new Error("test setup: not claimed");
    await db.healAttempt.update({
      where: { id: first.attempt.id },
      data: { retryOfId: first.attempt.id },
    });
    const newer = await t.fail();

    await claimNewer(t, newer.id);

    expect((await t.system.failures.get(older.id))?.status).toBe("NEEDS_HUMAN");
  });
});
