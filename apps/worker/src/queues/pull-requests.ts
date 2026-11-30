// `pull_request` closed or reopened (SPEC §2 step 13, §9.1, P5.4): what became of a pull request
// PipeHeal opened. The webhook only says "look again": the state recorded is the one GitHub has
// now, so a late, repeated or redelivered event is harmless. Only this repository's own
// `pipeheal/*` branches count, never a fork's. Nothing here writes to GitHub.
import { forSystem, installations, type SystemScope } from "@pipeheal/db";
import { isHealBranch, type PullRequest, type PullRequestEvent } from "@pipeheal/github";
import type { Logger } from "@pipeheal/shared/logger";
import type { WebhookProcessorDeps } from "./webhooks";

const ACTIONS: ReadonlySet<string> = new Set(["closed", "reopened"]);

/** Records a pull request as GitHub has it now (also for the reconciler, §2.2). */
export async function recordPullState(system: SystemScope, repoId: string, pull: PullRequest) {
  const outcome = pull.merged ? "merged" : pull.state === "closed" ? "closed" : "open";
  const changed = await system.attempts.recordOutcome(repoId, {
    number: pull.number,
    branch: pull.headRef,
    outcome,
    updatedAt: pull.updatedAt,
    closedAt: pull.closedAt,
  });
  return { outcome, changed };
}

export async function processPullRequestEvent(
  deps: WebhookProcessorDeps,
  event: PullRequestEvent,
  log: Logger,
): Promise<void> {
  const sent = event.pull_request;
  const ignore = (reason: string) => {
    log.info({ pr: sent.number, reason }, "pull_request ignored");
  };
  // Checks that need no database or GitHub call first: most events aren't ours.
  if (!ACTIONS.has(event.action)) {
    ignore(`action ${event.action}`);
    return;
  }
  if (sent.fromFork || !isHealBranch(sent.headRef)) {
    ignore("not PipeHeal's pull request");
    return;
  }
  const org = await installations(deps.db, "webhook").findByInstallationId(event.installation.id);
  if (org?.status !== "ACTIVE") {
    ignore("unknown or inactive installation");
    return;
  }
  const system = await forSystem(deps.db, org.id, "webhook");
  const repo = await system.repositories.findByGithubId(event.repository.id);
  if (repo === null || !repo.enabled || repo.removedFromInstallationAt !== null) {
    ignore("repository not enabled");
    return;
  }
  if (deps.githubApp === null) {
    log.warn("GitHub App isn't configured; skipping pull_request");
    return;
  }
  const client = (await deps.githubApp.installation(event.installation.id)).repo(repo.fullName);
  const current = await client.getPullRequest(sent.number);
  if (current.fromFork || !isHealBranch(current.headRef)) {
    ignore("not PipeHeal's pull request");
    return;
  }
  const { outcome, changed } = await recordPullState(system, repo.id, current);
  if (changed > 0) log.info({ pr: current.number, outcome }, "pull request outcome recorded");
}
