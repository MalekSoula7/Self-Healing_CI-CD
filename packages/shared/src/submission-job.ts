// The `submissions` queue's jobs (SPEC §4, P5.1-P5.2): `validate` checks a runner's submission,
// `publish` opens its pull request. The worker queues both; `apps/web` queues `publish` once a
// person approved the fix (D23). Only IDs travel, and job IDs make a repeat a no-op.
import { z } from "zod";

export const SUBMISSIONS_QUEUE = "submissions";

export const submissionJobSchema = z.strictObject({ orgId: z.uuid(), attemptId: z.uuid() });
export type SubmissionJob = z.infer<typeof submissionJobSchema>;

/** The one `publish` job of an attempt. */
export function publishJobId(attemptId: string): string {
  return `publish-${attemptId}`;
}

/** How a `publish` job is retried: a few times, then the reconciler takes over (SPEC §2.2). */
export const PUBLISH_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: 1_000,
  removeOnFail: 1_000,
} as const;
