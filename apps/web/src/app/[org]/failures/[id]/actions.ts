"use server";

// Approving or declining a validated fix before anything is pushed (D23, SPEC §15 H1). The role
// and the state are checked again in packages/db, which also binds the approval to the digest of
// the change the page showed: a fix that changed since is refused, never pushed.
import { ConflictError } from "@pipeheal/db";
import { redirect } from "next/navigation";
import { ZodError } from "zod";
import { requireOrgMember } from "@/lib/auth/session";
import { stringField } from "@/lib/form";
import { enqueuePublish } from "@/lib/queue";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Where to go after a decision: the attempt's failure, or the list when the form named none. */
function failurePage(org: string, failureId: string): string {
  return ID.test(failureId) ? `/${org}/failures/${failureId}` : `/${org}/failures`;
}

/** Runs a decision: the attempt's failure ID, or null when the attempt had moved on. */
async function decide(run: () => Promise<{ failureId: string }>): Promise<string | null> {
  try {
    return (await run()).failureId;
  } catch (error) {
    if (error instanceof ConflictError || error instanceof ZodError) return null;
    throw error;
  }
}

export async function approveFix(formData: FormData): Promise<void> {
  const org = stringField(formData, "org");
  const attemptId = stringField(formData, "attemptId");
  const scope = await requireOrgMember(org, "ADMIN");
  const failureId = await decide(() =>
    scope.failures.approveAttempt(attemptId, stringField(formData, "digest")),
  );
  if (failureId === null) {
    redirect(`${failurePage(org, stringField(formData, "failureId"))}?approval=stale`);
  }
  await enqueuePublish({ orgId: scope.org.id, attemptId });
  redirect(`/${org}/failures/${failureId}`);
}

export async function declineFix(formData: FormData): Promise<void> {
  const org = stringField(formData, "org");
  const attemptId = stringField(formData, "attemptId");
  const scope = await requireOrgMember(org, "ADMIN");
  const failureId = await decide(() => scope.failures.declineAttempt(attemptId));
  if (failureId === null) {
    redirect(`${failurePage(org, stringField(formData, "failureId"))}?approval=stale`);
  }
  redirect(`/${org}/failures/${failureId}`);
}
