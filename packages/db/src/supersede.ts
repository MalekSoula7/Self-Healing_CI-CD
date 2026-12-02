// One active heal per repository and branch (SPEC §9.1, P5.5): when the branch's newest commit
// fails and is about to be healed, older failures there are moot, because the code moved on. Their
// heals end unless a pull request is open or being opened: that one is a person's to judge.
// Nothing ends before the new heal's runner is dispatched (P5.8 L2): until then the claim only
// stops counting them, and their publish waits. They end in the transaction that records the run.
import { auditTarget, writeAudit, writeAudits, type Actor } from "./audit";
import type { Prisma } from "./generated/prisma/client";
import type { AttemptStatus } from "./generated/prisma/enums";
import { endedFailureStatus } from "./ended";

export const SUPERSEDED_REASON = "superseded by a newer failure on the branch";

/** Attempts with nothing written to GitHub yet. A publish in progress is left to finish. */
export const SUPERSEDABLE: AttemptStatus[] = [
  "DISPATCHED",
  "RUNNING",
  "AWAITING_SUBMISSION",
  "VALIDATING",
  "AWAITING_APPROVAL",
  "VALIDATED",
];

/** The older failures of the same branch: recorded before this one, so never a newer commit's. */
export function olderOnBranch(failure: {
  id: string;
  repoId: string;
  headBranch: string;
  createdAt: Date;
}): Prisma.PipelineFailureWhereInput {
  return {
    id: { not: failure.id },
    repoId: failure.repoId,
    headBranch: failure.headBranch,
    createdAt: { lt: failure.createdAt },
  };
}

/** The newer failures of the same branch: recorded after this one. */
export function newerOnBranch(failure: {
  id: string;
  repoId: string;
  headBranch: string;
  createdAt: Date;
}): Prisma.PipelineFailureWhereInput {
  return { ...olderOnBranch(failure), createdAt: { gt: failure.createdAt } };
}

export async function supersedeOlder(
  tx: Prisma.TransactionClient,
  orgId: string,
  actor: Actor,
  older: Prisma.PipelineFailureWhereInput,
): Promise<void> {
  const attempts = await tx.healAttempt.findMany({
    where: { orgId, status: { in: SUPERSEDABLE }, failure: older },
  });
  for (const attempt of attempts) {
    const { count } = await tx.healAttempt.updateMany({
      // Any of these: it may have moved on to the next one since it was read.
      where: { id: attempt.id, orgId, status: { in: SUPERSEDABLE } },
      data: {
        status: "FAILED",
        endReason: SUPERSEDED_REASON,
        finishedAt: new Date(),
        // The runner's session ends with it.
        sessionTokenHash: null,
      },
    });
    if (count === 0) continue;
    // A superseded retry leaves its open pull request to a person.
    const status = await endedFailureStatus(tx, attempt, "SKIPPED");
    await tx.pipelineFailure.updateMany({
      where: { id: attempt.failureId, orgId, status: "HEALING" },
      data: { status, skipReason: SUPERSEDED_REASON },
    });
    await writeAudit(tx, orgId, actor, {
      action: "attempt.superseded",
      target: auditTarget("attempt", attempt.id),
      metadata: { failureId: attempt.failureId },
    });
  }
  const waiting = await tx.pipelineFailure.findMany({
    where: { ...older, orgId, status: { in: ["DETECTED", "TRIAGED"] } },
    select: { id: true },
  });
  if (waiting.length === 0) return;
  // In two statements however many there are: this runs in the transaction that records the run.
  const ids = waiting.map((failure) => failure.id);
  await tx.pipelineFailure.updateMany({
    where: { id: { in: ids }, orgId, status: { in: ["DETECTED", "TRIAGED"] } },
    data: { status: "SKIPPED", skipReason: SUPERSEDED_REASON },
  });
  await writeAudits(
    tx,
    orgId,
    actor,
    ids.map((id) => ({
      action: "failure.settled",
      target: auditTarget("failure", id),
      metadata: { status: "SKIPPED", reason: SUPERSEDED_REASON },
    })),
  );
}
