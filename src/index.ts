/**
 * The public surface of `@appport/github` 2.x. Consumers depend on the provider definition (install it in a host) and
 * on capability names and schemas, never on internals. `@appport/github/testing` holds the GitHub API simulator.
 */
export { githubProvider as default, githubProvider, GITHUB_PROVIDER_VERSION, oauthApp, personalAccessToken } from './provider.js';
export { capabilityNames, GITHUB_PERMISSIONS } from './operations.js';
export { githubEvents } from './webhooks.js';
export type { GitHubEventName } from './webhooks.js';
export type {
  GitHubBranch,
  GitHubComment,
  GitHubCommit,
  GitHubFound,
  GitHubIssue,
  GitHubMergeResult,
  GitHubOrganization,
  GitHubPage,
  GitHubPullRequest,
  GitHubRepository,
  GitHubReview,
  GitRepositorySource,
} from './schemas.js';
