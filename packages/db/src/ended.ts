// What becomes of a failure when an attempt on it ends without a commit. On its own so that every
// helper that ends an attempt (retries, reconciliation, supersession, runner sessions) can use it.
import type { Prisma } from "./generated/prisma/client";
import type { FailureStatus } from "./generated/prisma/enums";

/**
 * The status of a failure whose attempt ended without a commit. For a retry the pull request is
 * open: it goes to a person, unless the earlier fix has passed CI meanwhile.
 */
export async function endedFailureStatus(
  tx: Prisma.TransactionClient,
  attempt: { orgId: string; retryOfId: string | null },
  otherwise: FailureStatus,
): Promise<FailureStatus> {
  if (attempt.retryOfId === null) return otherwise;
  const previous = await tx.healAttempt.findFirst({
    where: { id: attempt.retryOfId, orgId: attempt.orgId },
    select: { status: true },
  });
  return previous?.status === "VERIFIED" ? "VERIFIED" : "NEEDS_HUMAN";
}
