// @pipeheal/github: GitHub App client (Octokit) with typed, validated wrappers. Writes are
// guarded by the product invariants in ./guards.ts; there is no way to merge.
export {
  createGitHubApp,
  type GitHubApp,
  type GitHubAppConfig,
  type InstallationClient,
  READ_ONLY_PERMISSIONS,
  type ReadOnlyRepoClient,
} from "./app";
export {
  GitHubApiError,
  USER_AGENT,
  type GitHubClientOptions,
  type GitHubLog,
  type RateLimitState,
} from "./client";
export {
  PrivateKeyError,
  decodePrivateKey,
  githubAppIdSchema,
  githubPrivateKeySchema,
  webhookSecretSchema,
} from "./credentials";
export {
  GuardError,
  HEALER_WORKFLOW_PATH,
  TRUSTED_RUN_EVENTS,
  HEAL_BRANCH_PREFIX,
  assertBranchName,
  assertCommitMessage,
  assertHealBranch,
  assertRepoPath,
  assertWritablePath,
  isHealBranch,
  parseFullName,
} from "./guards";
export { COMPARE_FILE_LIMIT, MAX_FILE_BYTES } from "./repo";
export type {
  Comparison,
  FileAtRef,
  FileChange,
  Job,
  JobLog,
  PullRequest,
  RepoClient,
  Workflow,
  WorkflowRun,
} from "./repo";
export { listUserAdminOrgIds, listUserInstallationIds } from "./user";
export {
  installationEventSchema,
  installationRepositoriesEventSchema,
  pullRequestEventSchema,
  type PullRequestEvent,
  toAccountType,
  workflowRunEventSchema,
  type InstallationEvent,
  type InstallationRepositoriesEvent,
  type WebhookRepoRef,
  type WorkflowRunEvent,
} from "./webhook-payloads";
export { verifyWebhookSignature } from "./webhooks";
