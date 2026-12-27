-- D23 (P5.8 re-check M3): a fix is pushed only once a person approved it. Fixes validated before
-- approvals existed were never approved, so they end here rather than be published by a job
-- queued earlier or by the reconciler. Their failures go to a person. Separate from the migration
-- that added AWAITING_APPROVAL: Postgres can't use a new enum value in the transaction adding it.
UPDATE "PipelineFailure"
SET "status" = 'NEEDS_HUMAN', "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" = 'HEALING'
  AND "id" IN (
    SELECT "failureId" FROM "HealAttempt"
    WHERE "status" = 'VALIDATED' AND ("approvedAt" IS NULL OR "approvedById" IS NULL)
  );

UPDATE "HealAttempt"
SET "status" = 'REJECTED',
    "endReason" = 'validated before approvals existed: it was never approved, so it wasn''t pushed',
    "finishedAt" = CURRENT_TIMESTAMP,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" = 'VALIDATED' AND ("approvedAt" IS NULL OR "approvedById" IS NULL);
