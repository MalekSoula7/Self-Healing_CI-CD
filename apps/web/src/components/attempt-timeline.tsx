// One healing attempt on the failure page (SPEC §11, P5.6): what the model did step by step, the
// change, what the server's checks said, the approval before anything is pushed (D23), the pull
// request and what became of it. Everything the model, the repository or CI wrote is rendered as
// text.
import { fixSummarySchema, submissionValidationSchema, type OrgScope } from "@pipeheal/db";
import { approveFix, declineFix } from "@/app/[org]/failures/[id]/actions";
import { Button } from "@/components/ui/button";
import { label, shortSha } from "@/lib/failures";
import {
  attemptDiff,
  pullRequestLink,
  timelineSteps,
  tokenTotals,
  type TimelineCall,
} from "@/lib/timeline";

export type Attempt = Awaited<ReturnType<OrgScope["failures"]["timeline"]>>[number];

const BLOCK = "max-h-96 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap";
const MUTED = "text-sm text-muted-foreground";

/** Where the attempt is shown, and whether the viewer may approve its fix (ADMIN or above). */
export interface ApprovalContext {
  org: string;
  failureId: string;
  canApprove: boolean;
}

export function AttemptTimeline({
  attempt,
  approval,
}: {
  attempt: Attempt;
  approval: ApprovalContext;
}) {
  const steps = timelineSteps(attempt.events);
  const diff = attemptDiff(attempt.events);
  const tokens = tokenTotals(attempt.events);
  const fix = fixSummarySchema.safeParse(attempt.fix);
  const checked = submissionValidationSchema.safeParse(attempt.validation);
  const url = pullRequestLink(attempt.prUrl);

  return (
    <article className="flex flex-col gap-3 rounded-md border p-4">
      <header className="flex flex-col gap-1">
        <h3 className="font-medium">
          Attempt {attempt.attemptNo} · {label(attempt.status)}
          {attempt.retryOfId === null ? "" : " · retry after failed CI"}
        </h3>
        <p className={MUTED}>
          Heals the {attempt.failingCheck} check on <code>{shortSha(attempt.targetSha)}</code> ·{" "}
          {attempt.iterations} model turn{attempt.iterations === 1 ? "" : "s"} ·{" "}
          {tokens.input.toLocaleString("en-US")} tokens in, {tokens.output.toLocaleString("en-US")}{" "}
          out · {Math.round(tokens.modelMs / 1000)} s of model time
        </p>
        {attempt.endReason === null ? null : (
          <p className="text-sm whitespace-pre-wrap">{attempt.endReason}</p>
        )}
        {attempt.approvedAt === null ? null : (
          <p className={MUTED}>Approved for push on {attempt.approvedAt.toISOString()}</p>
        )}
      </header>

      {attempt.status === "AWAITING_APPROVAL" ? (
        <Approval
          attempt={attempt}
          digest={checked.success ? checked.data.digest : null}
          context={approval}
        />
      ) : attempt.reviewDiff === null ? null : (
        <details>
          <summary className="cursor-pointer text-sm font-medium">
            The change, as PipeHeal checked it
          </summary>
          <pre className={BLOCK}>{attempt.reviewDiff}</pre>
        </details>
      )}

      {attempt.prNumber === null ? null : (
        <p className="text-sm">
          {url === null ? (
            <span>Pull request #{attempt.prNumber}</span>
          ) : (
            <a href={url} target="_blank" rel="noreferrer" className="underline">
              Pull request #{attempt.prNumber}
            </a>
          )}
          {attempt.draft === true ? " · draft" : ""}
          {attempt.commitSha === null ? null : (
            <>
              {" "}
              · commit <code>{shortSha(attempt.commitSha)}</code>
            </>
          )}
          {" · "}
          {attempt.outcome === null ? "open" : label(attempt.outcome)}
        </p>
      )}

      {fix.success ? (
        <section className="flex flex-col gap-1 text-sm">
          <h4 className="font-medium">
            The model&apos;s account ({fix.data.confidence} confidence)
          </h4>
          <p className="whitespace-pre-wrap">{fix.data.rootCause}</p>
          <p className="whitespace-pre-wrap">{fix.data.changes}</p>
          <p className="whitespace-pre-wrap">{fix.data.verification}</p>
        </section>
      ) : null}

      {checked.success ? <Checks validation={checked.data} /> : null}

      {/* The runner's own report: untrusted, and never what an approval is about (D23). */}
      {diff === null || attempt.status === "AWAITING_APPROVAL" ? null : (
        <details>
          <summary className="cursor-pointer text-sm font-medium">
            The last edit, as the runner reported it (not what is pushed)
          </summary>
          <pre className={BLOCK}>{diff}</pre>
        </details>
      )}

      {steps.length === 0 ? (
        <p className={MUTED}>The healer hasn&apos;t reported a step yet.</p>
      ) : (
        <details>
          <summary className="cursor-pointer text-sm font-medium">Steps ({steps.length})</summary>
          <ol className="flex flex-col gap-3 pt-2">
            {steps.map((step) => (
              <li key={step.stepSeq} className="flex flex-col gap-1 text-sm">
                <p className="font-medium">Step {step.stepSeq}</p>
                {step.notes.map((note) => (
                  <p key={note}>{note}</p>
                ))}
                {step.model.map((turn, index) => (
                  <div key={index} className="flex flex-col gap-1">
                    <p className={MUTED}>
                      Model turn: {turn.inputTokens} tokens in, {turn.outputTokens} out
                    </p>
                    {turn.text === null ? null : <pre className={BLOCK}>{turn.text}</pre>}
                  </div>
                ))}
                {step.calls.map((call) => (
                  <Call key={call.callId} call={call} />
                ))}
              </li>
            ))}
          </ol>
        </details>
      )}
    </article>
  );
}

/**
 * A validated fix waiting for a person (D23): the change as the server rebuilt it from GitHub's
 * originals, and, for an admin, the decision. The digest binds the approval to this change.
 */
function Approval({
  attempt,
  digest,
  context,
}: {
  attempt: Attempt;
  digest: string | null;
  context: ApprovalContext;
}) {
  const decidable = context.canApprove && digest !== null && attempt.reviewDiff !== null;
  const fields = (
    <>
      <input type="hidden" name="org" value={context.org} />
      <input type="hidden" name="failureId" value={context.failureId} />
      <input type="hidden" name="attemptId" value={attempt.id} />
    </>
  );
  return (
    <section className="flex flex-col gap-2 rounded-md border border-amber-500/50 p-3 text-sm">
      <h4 className="font-medium">Waiting for approval: nothing has been pushed</h4>
      <p>
        Approving commits exactly this change to a <code>pipeheal/*</code> branch and opens a pull
        request. Your CI then runs this code, with whatever secrets those runs get. Approve only a
        change you would push yourself.
        {attempt.retryOfId === null
          ? ""
          : " This is the whole change since the healed commit, the fix already on the pull request included."}
      </p>
      {attempt.reviewDiff === null ? (
        <p className={MUTED}>The change can&apos;t be shown.</p>
      ) : (
        <pre className={BLOCK}>{attempt.reviewDiff}</pre>
      )}
      {decidable ? (
        <div className="flex flex-wrap gap-2">
          <form action={approveFix}>
            {fields}
            <input type="hidden" name="digest" value={digest} />
            <Button type="submit">Approve and push</Button>
          </form>
          <form action={declineFix}>
            {fields}
            <Button type="submit" variant="outline">
              Decline
            </Button>
          </form>
        </div>
      ) : (
        <p className={MUTED}>An admin of this organization can approve or decline it.</p>
      )}
    </section>
  );
}

function Call({ call }: { call: TimelineCall }) {
  const result = call.ok === null ? "no result yet" : call.ok ? "succeeded" : "failed";
  return (
    <div className="flex flex-col gap-1">
      <p>
        <code>
          {call.tool}
          {call.target === null ? "" : ` ${call.target}`}
        </code>{" "}
        · {result}
      </p>
      {call.violations.map((violation, index) => (
        <p key={index} className="text-destructive">
          Rule <code>{violation.ruleId}</code>: {violation.message}
        </p>
      ))}
      {call.output === null || call.output === "" ? null : (
        <details>
          <summary className={`cursor-pointer ${MUTED}`}>Output</summary>
          <pre className={BLOCK}>{call.output}</pre>
        </details>
      )}
    </div>
  );
}

type Validation = ReturnType<typeof submissionValidationSchema.parse>;

function Checks({ validation }: { validation: Validation }) {
  const { behavior } = validation;
  return (
    <section className="flex flex-col gap-1 text-sm">
      <h4 className="font-medium">
        PipeHeal&apos;s checks: {validation.passed ? "passed" : "refused"}
      </h4>
      <ul>
        {validation.reasons.map((reason, index) => (
          <li key={index}>{reason}</li>
        ))}
        {validation.violations.map((violation, index) => (
          <li key={index}>
            Rule <code>{violation.ruleId}</code>
            {violation.path === null ? "" : ` in ${violation.path}`}: {violation.message}
          </li>
        ))}
        {validation.judge.map((verdict, index) => (
          <li key={index}>
            <code>{verdict.ruleId}</code> (AI judge): {verdict.outcome}. {verdict.detail}
          </li>
        ))}
        {validation.checks.map((check, index) => (
          <li key={index}>
            {check.name}: {check.exitCode === 0 ? "passed" : "failed"}
          </li>
        ))}
        <li>
          Test comparison:{" "}
          {behavior.available
            ? "ran"
            : `unavailable${behavior.reason === null ? "" : ` (${behavior.reason})`}`}
        </li>
        {validation.draftReasons.map((reason, index) => (
          <li key={index}>Draft because: {reason}</li>
        ))}
      </ul>
    </section>
  );
}
