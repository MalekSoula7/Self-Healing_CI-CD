// Needs Postgres: `docker compose up -d`. Verification's database side (P5.3a): finding the attempt
// a CI run belongs to by PipeHeal's commit, and recording CI's verdict.
import { randomInt, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { installations } from "./installations";
import { forSystem } from "./scope";
import { createTestDb } from "./testing";

const db = createTestDb();
const githubId = () => BigInt(randomInt(1, 2 ** 47));
const sha = () => randomUUID().replaceAll("-", "").padEnd(40, "0");

/** An org with a repository and an attempt whose pull request is open on `commitSha`. */
async function opened() {
  const login = `Y${randomUUID().replaceAll("-", "").slice(0, 20)}`;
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
  const { failure } = await system.failures.recordFailedRun(repo.id, {
    headSha: sha(),
    headBranch: "main",
    runId: githubId(),
    runAttempt: 1,
    workflowId: 11n,
    workflowName: "CI",
    workflowPath: ".github/workflows/ci.yml",
    conclusion: "failure",
    htmlUrl: null,
    jobs: [{ githubJobId: githubId(), name: "check", failedStep: "Test", htmlUrl: null }],
  });
  const attempt = await system.attempts.create({
    failureId: failure.id,
    targetSha: failure.headSha,
    failingCheck: "test",
  });
  const commitSha = sha();
  const branch = `pipeheal/${failure.id.slice(-10)}-1`;
  await db.healAttempt.update({
    where: { id: attempt.id },
    data: { status: "VALIDATED", approvedAt: new Date(), approvedById: "approver" },
  });
  await system.attempts.claimPublish(attempt.id, branch);
  await system.attempts.recordCommit(attempt.id, commitSha);
  await system.attempts.recordPullRequest(attempt.id, {
    number: 7,
    url: `https://github.com/${login}/app/pull/7`,
    draft: false,
  });
  const failureStatus = async () => (await system.failures.get(failure.id))?.status;
  const stored = () => db.healAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
  return { org, system, repo, other, failure, attempt, commitSha, branch, failureStatus, stored };
}

describe("attempts.forCommit", () => {
  it("finds the attempt by PipeHeal's commit, with what verifying needs", async () => {
    const { org, system, repo, attempt, commitSha, branch } = await opened();

    await expect(system.attempts.forCommit(repo.id, commitSha)).resolves.toMatchObject({
      id: attempt.id,
      status: "PR_OPENED",
      branch,
      commitSha,
      prNumber: 7,
      org: { installationId: org.installationId, status: "ACTIVE" },
      failure: { runs: [{ workflowId: 11n, conclusion: "failure" }] },
    });
  });

  it("finds nothing for another commit, another repository or a malformed value", async () => {
    const { system, repo, other, commitSha } = await opened();

    await expect(system.attempts.forCommit(repo.id, sha())).resolves.toBeNull();
    await expect(system.attempts.forCommit(other.id, commitSha)).resolves.toBeNull();
    await expect(system.attempts.forCommit(repo.id, "pipeheal/x-1")).resolves.toBeNull();
    await expect(system.attempts.forCommit("nope", commitSha)).resolves.toBeNull();
  });

  it("ignores an attempt without an open pull request", async () => {
    const { system, repo, attempt, commitSha } = await opened();
    await db.healAttempt.update({ where: { id: attempt.id }, data: { status: "PUBLISHING" } });

    await expect(system.attempts.forCommit(repo.id, commitSha)).resolves.toBeNull();
  });
});

describe("attempts.recordVerification", () => {
  it("records when the pull request was opened", async () => {
    const { stored } = await opened();

    expect((await stored()).prOpenedAt).toBeInstanceOf(Date);
  });

  it.each([
    ["verified", "VERIFIED", "VERIFIED"],
    ["failed", "CI_FAILED", "NEEDS_HUMAN"],
    ["unverified", "UNVERIFIED", "UNVERIFIED"],
  ] as const)(
    "%s: the attempt becomes %s and its failure %s",
    async (result, status, failureStatus) => {
      const fixture = await opened();

      await expect(
        fixture.system.attempts.recordVerification(fixture.attempt.id, { result, reason: "why" }),
      ).resolves.toMatchObject({ changed: true });

      expect(await fixture.stored()).toMatchObject({ status, endReason: "why" });
      expect((await fixture.stored()).finishedAt).not.toBeNull();
      await expect(fixture.failureStatus()).resolves.toBe(failureStatus);
    },
  );

  it("changes nothing the second time, so a comment is only posted once", async () => {
    const { system, attempt } = await opened();
    await system.attempts.recordVerification(attempt.id, { result: "failed" });

    await expect(
      system.attempts.recordVerification(attempt.id, { result: "failed" }),
    ).resolves.toMatchObject({ changed: false });
  });

  it("names only the first failure, even after a passing re-run", async () => {
    const { system, attempt } = await opened();
    const record = (result: "verified" | "failed", seen: number) =>
      system.attempts.recordVerification(attempt.id, { result, seen });

    await expect(record("failed", 1)).resolves.toEqual({ changed: true, firstFailure: true });
    await record("verified", 2);
    await expect(record("failed", 3)).resolves.toEqual({ changed: true, firstFailure: false });
  });

  it("refuses an answer from older evidence than it already has", async () => {
    const { system, attempt, failureStatus } = await opened();
    const record = (result: "verified" | "failed", seen: number) =>
      system.attempts.recordVerification(attempt.id, { result, seen });
    await record("verified", 2);

    // A slow job that listed the runs before the re-run passed.
    await expect(record("failed", 1)).resolves.toMatchObject({ changed: false });
    await expect(failureStatus()).resolves.toBe("VERIFIED");
    // The same verdict from newer evidence raises the mark.
    await record("verified", 4);
    await expect(record("failed", 3)).resolves.toMatchObject({ changed: false });
    await expect(record("failed", 5)).resolves.toMatchObject({ changed: true });
  });

  it("lets CI that reports late replace an earlier answer", async () => {
    const { system, attempt, failureStatus } = await opened();
    await system.attempts.recordVerification(attempt.id, { result: "unverified" });

    await system.attempts.recordVerification(attempt.id, { result: "failed" });
    await expect(failureStatus()).resolves.toBe("NEEDS_HUMAN");
    await system.attempts.recordVerification(attempt.id, { result: "verified" });
    await expect(failureStatus()).resolves.toBe("VERIFIED");
  });

  it("never downgrades CI's verdict to unverified", async () => {
    const { system, attempt, failureStatus } = await opened();
    await system.attempts.recordVerification(attempt.id, { result: "verified" });

    await expect(
      system.attempts.recordVerification(attempt.id, { result: "unverified" }),
    ).resolves.toMatchObject({ changed: false });
    await expect(failureStatus()).resolves.toBe("VERIFIED");
  });

  it("leaves the failure to its newest attempt", async () => {
    const { system, failure, attempt, failureStatus } = await opened();
    await system.attempts.create({
      failureId: failure.id,
      targetSha: failure.headSha,
      failingCheck: "test",
    });

    await expect(
      system.attempts.recordVerification(attempt.id, { result: "verified" }),
    ).resolves.toMatchObject({ changed: true });
    await expect(failureStatus()).resolves.toBe("PR_OPENED");
  });

  it("changes nothing for an attempt without a pull request, and refuses unknown results", async () => {
    const { system, attempt } = await opened();
    await db.healAttempt.update({ where: { id: attempt.id }, data: { status: "RUNNING" } });

    await expect(
      system.attempts.recordVerification(attempt.id, { result: "verified" }),
    ).resolves.toMatchObject({ changed: false });
    await expect(
      system.attempts.recordVerification(attempt.id, { result: "merged" as "verified" }),
    ).rejects.toThrow();
  });
});

describe("attempts.recordOutcome", () => {
  const record = (
    f: Awaited<ReturnType<typeof opened>>,
    outcome: "merged" | "closed" | "open",
    overrides: { number?: number; branch?: string; repoId?: string } = {},
  ) =>
    f.system.attempts.recordOutcome(overrides.repoId ?? f.repo.id, {
      number: overrides.number ?? 7,
      branch: overrides.branch ?? f.branch,
      outcome,
    });

  it.each([
    ["merged", "MERGED"],
    ["closed", "CLOSED"],
  ] as const)("records a %s pull request once", async (outcome, stored) => {
    const f = await opened();

    await expect(record(f, outcome)).resolves.toBe(1);
    await expect(record(f, outcome)).resolves.toBe(0);

    expect(await f.stored()).toMatchObject({ outcome: stored });
    expect((await f.stored()).closedAt).toBeInstanceOf(Date);
  });

  it("clears a closed outcome when the pull request is reopened", async () => {
    const f = await opened();
    await record(f, "closed");

    await expect(record(f, "open")).resolves.toBe(1);

    expect(await f.stored()).toMatchObject({ outcome: null, closedAt: null });
  });

  it("never changes a merged outcome", async () => {
    const f = await opened();
    await record(f, "merged");

    await expect(record(f, "closed")).resolves.toBe(0);
    await expect(record(f, "open")).resolves.toBe(0);

    expect(await f.stored()).toMatchObject({ outcome: "MERGED" });
  });

  it("marks every attempt on the pull request (a retry shares it)", async () => {
    const f = await opened();
    const second = await f.system.attempts.create({
      failureId: f.failure.id,
      targetSha: f.commitSha,
      failingCheck: "test",
    });
    await db.healAttempt.update({
      where: { id: second.id },
      data: { prNumber: 7, branch: f.branch, status: "PR_OPENED" },
    });

    await expect(record(f, "merged")).resolves.toBe(2);
  });

  it("matches the repository, the number and the branch", async () => {
    const f = await opened();

    await expect(record(f, "merged", { number: 8 })).resolves.toBe(0);
    await expect(record(f, "merged", { branch: "pipeheal/other-1" })).resolves.toBe(0);
    await expect(record(f, "merged", { repoId: f.other.id })).resolves.toBe(0);
    await expect(record(f, "merged", { branch: "main" })).rejects.toThrow();
  });
});

describe("attempts.recordOutcome: order of reads", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 30, 12, minute));
  const record = (
    f: Awaited<ReturnType<typeof opened>>,
    outcome: "closed" | "open",
    minute: number,
  ) =>
    f.system.attempts.recordOutcome(f.repo.id, {
      number: 7,
      branch: f.branch,
      outcome,
      updatedAt: at(minute),
      closedAt: outcome === "closed" ? at(minute) : null,
    });

  it("takes GitHub closing time, and ignores an older read that arrives late", async () => {
    const f = await opened();
    await record(f, "closed", 10);
    expect((await f.stored()).closedAt).toEqual(at(10));

    await expect(record(f, "open", 5)).resolves.toBe(0);
    expect(await f.stored()).toMatchObject({ outcome: "CLOSED" });

    await expect(record(f, "open", 20)).resolves.toBe(1);
    await expect(record(f, "closed", 15)).resolves.toBe(0);
    expect(await f.stored()).toMatchObject({ outcome: null });
  });

  it("writes once when the same state is recorded twice at once", async () => {
    const f = await opened();

    const results = await Promise.all([record(f, "closed", 10), record(f, "closed", 10)]);

    expect(results.sort()).toEqual([0, 1]);
  });
});
