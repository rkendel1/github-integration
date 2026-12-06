/**
 * The GitHub capabilities: `github.<group>.<operation>`, each with real input and output schemas, its effect, its
 * idempotency, the authority a host decides for a person, and how an unknown outcome is verified.
 *
 * Idempotency: GitHub's REST API honors no idempotency key, so every consequential capability declares
 * `{ required: false }` (published as `unsupported`) and a host never re-sends one whose outcome is unknown. Instead,
 * each declares a state verification (a read-only probe a host runs with the same connection) or an explicit
 * `unverifiable` reason. Creations that cannot be found by their own input take an optional client-chosen `marker`,
 * written into the body as a hidden HTML comment and found again by the probe; without a marker the probe cannot be
 * planned and a person settles the call.
 */
import { ProviderError, providerCapability, type ProviderCallContext, type ProviderCapability } from '@appport/core';
import { s, type Infer } from '@appport/schema';
import { github, listPage, path } from './client.js';
import {
  branch,
  comment,
  commit,
  found,
  isValidRefName,
  issue,
  issueState,
  listState,
  login,
  marker,
  mergeResult,
  organization,
  page,
  pageInput,
  positiveInteger,
  pullRequest,
  refName,
  repository,
  repositoryInput,
  repositoryName,
  repositorySource,
  review,
  sha,
  type GitHubBranch,
  type GitHubComment,
  type GitHubCommit,
  type GitHubFound,
  type GitHubIssue,
  type GitHubOrganization,
  type GitHubPullRequest,
  type GitHubRepository,
} from './schemas.js';

type Context = ProviderCallContext<unknown>;
type Raw = Record<string, any>;

// ---------------------------------------------------------------------------------------------------------------
// Permissions (`authorization`, and `authority` for a person's connection).

export const GITHUB_PERMISSIONS = {
  organizationsRead: 'github.organizations.read',
  repositoriesRead: 'github.repositories.read',
  branchesWrite: 'github.branches.write',
  issuesRead: 'github.issues.read',
  issuesWrite: 'github.issues.write',
  pullRequestsRead: 'github.pulls.read',
  pullRequestsWrite: 'github.pulls.write',
  pullRequestsReview: 'github.pulls.review',
  pullRequestsMerge: 'github.pulls.merge',
} as const;

// ---------------------------------------------------------------------------------------------------------------
// Markers.

const MARKER_PREFIX = '<!-- appport:marker ';
/** The hidden comment that carries a marker in a body. */
export function markerComment(value: string): string {
  return `${MARKER_PREFIX}${value} -->`;
}
/** The body with the marker appended (or the marker alone when there is no body). */
export function withMarker(body: string | undefined, value: string | undefined): string | undefined {
  if (value === undefined) return body;
  return body ? `${body}\n\n${markerComment(value)}` : markerComment(value);
}
function hasMarker(body: unknown, value: string): boolean {
  return typeof body === 'string' && body.includes(markerComment(value));
}

// ---------------------------------------------------------------------------------------------------------------
// Mapping GitHub's JSON to the declared outputs.

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const state = (value: unknown): 'open' | 'closed' => (value === 'closed' ? 'closed' : 'open');

export const mapOrganization = (data: Raw): GitHubOrganization => ({ login: data.login, id: data.id, nodeId: str(data.node_id), url: str(data.html_url) });
export const mapRepository = (data: Raw): GitHubRepository => ({
  id: data.id,
  nodeId: str(data.node_id),
  owner: data.owner?.login,
  name: data.name,
  fullName: data.full_name,
  private: Boolean(data.private),
  archived: Boolean(data.archived),
  defaultBranch: str(data.default_branch),
  url: str(data.html_url),
});
export const mapBranch = (data: Raw): GitHubBranch => ({ name: data.name, sha: data.commit?.sha ?? '', protected: Boolean(data.protected) });
export const mapCommit = (data: Raw): GitHubCommit => ({
  sha: data.sha,
  message: data.commit?.message ?? '',
  author: str(data.commit?.author?.name),
  committedAt: str(data.commit?.author?.date),
  url: str(data.html_url),
});
export const mapIssue = (data: Raw): GitHubIssue => ({ number: data.number, title: data.title, state: state(data.state), body: str(data.body), url: str(data.html_url) });
export const mapPullRequest = (data: Raw): GitHubPullRequest => ({
  number: data.number,
  title: data.title,
  state: state(data.state),
  body: str(data.body),
  merged: typeof data.merged === 'boolean' ? data.merged : undefined,
  url: str(data.html_url),
});
export const mapComment = (data: Raw): GitHubComment => ({ id: data.id, body: data.body ?? '', url: str(data.html_url) });

// ---------------------------------------------------------------------------------------------------------------
// Helpers.

function invalid(message: string, providerCode = 'invalid_input'): ProviderError {
  return new ProviderError(message, { code: 'INVALID_INPUT', providerCode, retryable: false, outcome: 'failed' });
}

function checkRef(name: string, value: string | undefined): void {
  if (value !== undefined && !isValidRefName(value)) throw invalid(`${name} is not a valid Git ref name.`, 'invalid_ref');
}

/** Scans a list endpoint page by page (up to `maxPages`) for an item; refuses to answer "not found" from a partial scan. */
async function scan(context: Context, endpoint: string, query: Record<string, string | number>, maxPages: number, match: (item: Raw) => boolean): Promise<Raw | undefined> {
  let cursor: string | undefined;
  for (let pages = 0; pages < maxPages; pages += 1) {
    const result = await listPage<Raw, Raw>(context.connection, 'scan', endpoint, cursor === undefined ? {} : { cursor }, query, (raw) => raw, context.signal);
    const hit = result.items.find(match);
    if (hit) return hit;
    if (!result.next) return undefined;
    cursor = result.next;
  }
  // Neither found nor proven absent: a probe must not answer "not found" from a partial scan.
  throw new ProviderError(`Searched ${maxPages} pages of ${endpoint} without reaching the end.`, { code: 'github.SCAN_INCOMPLETE', providerCode: 'scan_incomplete', retryable: false, outcome: 'failed' });
}

const read = (permission: string) => ({ effect: 'observation' as const, authorization: [permission], authority: permission });
const write = (permission: string) => ({ effect: 'consequential' as const, authorization: [permission], authority: permission, idempotency: { required: false } });
/** A state verification: run `probe` with these inputs (`$input` references into the call's own input) and expect `found: true`. */
const foundBy = (id: string, probe: string, input: Record<string, { $input: string }>, at = '/found', equals: unknown = true) => ({
  integration: { verify: [{ id, kind: 'state' as const, via: { capability: probe, version: 1, input }, expect: [{ at, equals: equals as never }] }] },
});
const ref = (pointer: string) => ({ $input: pointer });
const repoRef = { owner: ref('/owner'), repository: ref('/repository') };

// ---------------------------------------------------------------------------------------------------------------
// Inputs.

const listOrganizationsInput = s.object({ ...pageInput });
const getOrganizationInput = s.object({ organization: login });
const listRepositoriesInput = s.object({ organization: s.optional(login), ...pageInput });
const getRepositoryInput = s.object({ ...repositoryInput });
const repositorySourceInput = s.object({ ...repositoryInput, ref: s.optional(refName) });
const listBranchesInput = s.object({ ...repositoryInput, ...pageInput });
const getBranchInput = s.object({ ...repositoryInput, branch: refName });
const createBranchInput = s.object({ ...repositoryInput, branch: refName, fromSha: sha });
const listCommitsInput = s.object({ ...repositoryInput, branch: s.optional(refName), ...pageInput });
const getCommitInput = s.object({ ...repositoryInput, sha: refName });
const listIssuesInput = s.object({ ...repositoryInput, state: s.optional(listState), ...pageInput });
const getIssueInput = s.object({ ...repositoryInput, issueNumber: positiveInteger });
const createIssueInput = s.object({ ...repositoryInput, title: s.string({ minLength: 1, maxLength: 256 }), body: s.optional(s.string({ maxLength: 65_000 })), marker: s.optional(marker) });
const updateIssueInput = s.object({ ...repositoryInput, issueNumber: positiveInteger, title: s.optional(s.string({ minLength: 1, maxLength: 256 })), body: s.optional(s.string({ maxLength: 65_536 })), state: s.optional(issueState) });
const commentIssueInput = s.object({ ...repositoryInput, issueNumber: positiveInteger, body: s.string({ minLength: 1, maxLength: 65_000 }), marker: s.optional(marker) });
const findIssueInput = s.object({ ...repositoryInput, marker });
const findCommentInput = s.object({ ...repositoryInput, issueNumber: positiveInteger, marker });
const listPullRequestsInput = s.object({ ...repositoryInput, state: s.optional(listState), ...pageInput });
const getPullRequestInput = s.object({ ...repositoryInput, pullNumber: positiveInteger });
const createPullRequestInput = s.object({ ...repositoryInput, title: s.string({ minLength: 1, maxLength: 256 }), body: s.optional(s.string({ maxLength: 65_536 })), head: s.string({ minLength: 1, maxLength: 300 }), base: refName });
const updatePullRequestInput = s.object({ ...repositoryInput, pullNumber: positiveInteger, title: s.optional(s.string({ minLength: 1, maxLength: 256 })), body: s.optional(s.string({ maxLength: 65_536 })), state: s.optional(issueState) });
const commentPullRequestInput = s.object({ ...repositoryInput, pullNumber: positiveInteger, body: s.string({ minLength: 1, maxLength: 65_000 }), marker: s.optional(marker) });
const reviewPullRequestInput = s.object({ ...repositoryInput, pullNumber: positiveInteger, body: s.optional(s.string({ maxLength: 65_000 })), event: s.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']), marker: s.optional(marker) });
const mergePullRequestInput = s.object({ ...repositoryInput, pullNumber: positiveInteger, method: s.optional(s.enum(['merge', 'squash', 'rebase'])) });
const findPullRequestInput = s.object({ ...repositoryInput, head: s.string({ minLength: 1, maxLength: 300 }), base: refName });
const findReviewInput = s.object({ ...repositoryInput, pullNumber: positiveInteger, marker });

/** `head` as GitHub's `head` filter wants it: `owner:branch` (a bare branch is in the repository's own owner). */
function qualifiedHead(owner: string, head: string): string {
  return head.includes(':') ? head : `${owner}:${head}`;
}

const repo = (input: { owner: string; repository: string }) => path`/repos/${input.owner}/${input.repository}`;

// ---------------------------------------------------------------------------------------------------------------
// The capabilities.

export const capabilities: ProviderCapability<unknown>[] = [
  // Organizations.
  providerCapability<unknown, Infer<typeof listOrganizationsInput>, Infer<ReturnType<typeof page<typeof organization>>>>({
    name: 'github.organizations.list',
    version: 1,
    description: 'List the organizations the connected account belongs to.',
    ...read(GITHUB_PERMISSIONS.organizationsRead),
    pagination: 'cursor',
    input: listOrganizationsInput,
    output: page(organization),
    handler: (input, context) => listPage(context.connection, 'github.organizations.list', '/user/orgs', input, {}, mapOrganization, context.signal),
  }),
  providerCapability<unknown, Infer<typeof getOrganizationInput>, GitHubOrganization>({
    name: 'github.organizations.get',
    version: 1,
    description: 'Read one organization.',
    ...read(GITHUB_PERMISSIONS.organizationsRead),
    input: getOrganizationInput,
    output: organization,
    handler: async (input, context) => mapOrganization((await github<Raw>(context.connection, { path: path`/orgs/${input.organization}`, signal: context.signal })).data),
  }),

  // Repositories.
  providerCapability<unknown, Infer<typeof listRepositoriesInput>, { items: GitHubRepository[]; next?: string }>({
    name: 'github.repositories.list',
    version: 1,
    description: "List an organization's repositories, or the connected account's when no organization is given.",
    ...read(GITHUB_PERMISSIONS.repositoriesRead),
    pagination: 'cursor',
    input: listRepositoriesInput,
    output: page(repository),
    handler: (input, context) => listPage(context.connection, 'github.repositories.list', input.organization ? path`/orgs/${input.organization}/repos` : '/user/repos', input, {}, mapRepository, context.signal),
  }),
  providerCapability<unknown, Infer<typeof getRepositoryInput>, GitHubRepository>({
    name: 'github.repositories.get',
    version: 1,
    description: 'Read one repository.',
    ...read(GITHUB_PERMISSIONS.repositoriesRead),
    input: getRepositoryInput,
    output: repository,
    handler: async (input, context) => mapRepository((await github<Raw>(context.connection, { path: repo(input), signal: context.signal })).data),
  }),
  providerCapability<unknown, Infer<typeof repositorySourceInput>, Infer<typeof repositorySource>>({
    name: 'github.repositories.source',
    version: 1,
    description: 'Resolve a repository and ref (default: the default branch) to an immutable Git source: clone URL and commit.',
    ...read(GITHUB_PERMISSIONS.repositoriesRead),
    input: repositorySourceInput,
    output: repositorySource,
    async handler(input, context) {
      checkRef('ref', input.ref);
      const notFound = (error: unknown, providerCode: string, message: string) =>
        error instanceof ProviderError && (error.status === 404 || error.status === 422)
          ? new ProviderError(message, { code: 'NOT_FOUND', status: error.status, providerCode, retryable: false, outcome: 'failed' })
          : error;
      let found: GitHubRepository;
      try {
        found = mapRepository((await github<Raw>(context.connection, { path: repo(input), signal: context.signal })).data);
      } catch (error) {
        throw notFound(error, 'repository_not_found', `Repository ${input.owner}/${input.repository} was not found.`);
      }
      const ref = input.ref ?? found.defaultBranch;
      if (!ref) throw new ProviderError(`Repository ${input.owner}/${input.repository} has no default branch.`, { code: 'NOT_FOUND', providerCode: 'ref_not_found', retryable: false, outcome: 'failed' });
      let resolved: GitHubCommit;
      try {
        resolved = mapCommit((await github<Raw>(context.connection, { path: path`/repos/${input.owner}/${input.repository}/commits/${ref}`, signal: context.signal })).data);
      } catch (error) {
        throw notFound(error, 'ref_not_found', `Ref ${ref} was not found in ${input.owner}/${input.repository}.`);
      }
      return {
        source: 'git' as const,
        url: `https://github.com/${encodeURIComponent(found.owner)}/${encodeURIComponent(found.name)}.git`,
        owner: found.owner,
        repository: found.name,
        ref,
        commit: resolved.sha,
      };
    },
  }),

  // Branches.
  providerCapability<unknown, Infer<typeof listBranchesInput>, { items: GitHubBranch[]; next?: string }>({
    name: 'github.branches.list',
    version: 1,
    description: "List a repository's branches.",
    ...read(GITHUB_PERMISSIONS.repositoriesRead),
    pagination: 'cursor',
    input: listBranchesInput,
    output: page(branch),
    handler: (input, context) => listPage(context.connection, 'github.branches.list', path`/repos/${input.owner}/${input.repository}/branches`, input, {}, mapBranch, context.signal),
  }),
  providerCapability<unknown, Infer<typeof getBranchInput>, GitHubBranch>({
    name: 'github.branches.get',
    version: 1,
    description: 'Read one branch and the commit it points at.',
    ...read(GITHUB_PERMISSIONS.repositoriesRead),
    input: getBranchInput,
    output: branch,
    async handler(input, context) {
      checkRef('branch', input.branch);
      return mapBranch((await github<Raw>(context.connection, { path: path`/repos/${input.owner}/${input.repository}/branches/${input.branch}`, signal: context.signal })).data);
    },
  }),
  providerCapability<unknown, Infer<typeof createBranchInput>, GitHubBranch>({
    name: 'github.branches.create',
    version: 1,
    description: 'Create a branch at a commit.',
    ...write(GITHUB_PERMISSIONS.branchesWrite),
    // The branch, read back, points at the commit it was created at. (A later push moves it; then a person settles.)
    ...foundBy('branch-at-commit', 'github.branches.get', { ...repoRef, branch: ref('/branch') }, '/sha', ref('/fromSha')),
    input: createBranchInput,
    output: branch,
    async handler(input, context) {
      checkRef('branch', input.branch);
      await context.effect.begin();
      const created = await github<Raw>(context.connection, { method: 'POST', path: path`/repos/${input.owner}/${input.repository}/git/refs`, body: { ref: `refs/heads/${input.branch}`, sha: input.fromSha }, signal: context.signal });
      return { name: input.branch, sha: str(created.data?.object?.sha) ?? input.fromSha, protected: false };
    },
  }),

  // Commits.
  providerCapability<unknown, Infer<typeof listCommitsInput>, { items: GitHubCommit[]; next?: string }>({
    name: 'github.commits.list',
    version: 1,
    description: 'List commits, newest first, from a branch (default: the default branch).',
    ...read(GITHUB_PERMISSIONS.repositoriesRead),
    pagination: 'cursor',
    input: listCommitsInput,
    output: page(commit),
    async handler(input, context) {
      checkRef('branch', input.branch);
      return listPage(context.connection, 'github.commits.list', path`/repos/${input.owner}/${input.repository}/commits`, input, { sha: input.branch }, mapCommit, context.signal);
    },
  }),
  providerCapability<unknown, Infer<typeof getCommitInput>, GitHubCommit>({
    name: 'github.commits.get',
    version: 1,
    description: 'Read one commit by SHA or ref.',
    ...read(GITHUB_PERMISSIONS.repositoriesRead),
    input: getCommitInput,
    output: commit,
    async handler(input, context) {
      checkRef('sha', input.sha);
      return mapCommit((await github<Raw>(context.connection, { path: path`/repos/${input.owner}/${input.repository}/commits/${input.sha}`, signal: context.signal })).data);
    },
  }),

  // Issues.
  providerCapability<unknown, Infer<typeof listIssuesInput>, { items: GitHubIssue[]; next?: string }>({
    name: 'github.issues.list',
    version: 1,
    description: "List a repository's issues (GitHub includes pull requests in this list).",
    ...read(GITHUB_PERMISSIONS.issuesRead),
    pagination: 'cursor',
    input: listIssuesInput,
    output: page(issue),
    handler: (input, context) => listPage(context.connection, 'github.issues.list', path`/repos/${input.owner}/${input.repository}/issues`, input, { state: input.state }, mapIssue, context.signal),
  }),
  providerCapability<unknown, Infer<typeof getIssueInput>, GitHubIssue>({
    name: 'github.issues.get',
    version: 1,
    description: 'Read one issue.',
    ...read(GITHUB_PERMISSIONS.issuesRead),
    input: getIssueInput,
    output: issue,
    handler: async (input, context) => mapIssue((await github<Raw>(context.connection, { path: path`/repos/${input.owner}/${input.repository}/issues/${input.issueNumber}`, signal: context.signal })).data),
  }),
  providerCapability<unknown, Infer<typeof findIssueInput>, GitHubFound>({
    name: 'github.issues.find',
    version: 1,
    description: 'Find the issue (or pull request) whose body carries a marker, among the 300 most recently created. Verification probe for github.issues.create.',
    ...read(GITHUB_PERMISSIONS.issuesRead),
    input: findIssueInput,
    output: found,
    async handler(input, context) {
      const hit = await scan(context, path`/repos/${input.owner}/${input.repository}/issues`, { state: 'all', sort: 'created', direction: 'desc', per_page: 100 }, 3, (item) => hasMarker(item.body, input.marker));
      return hit ? { found: true, number: hit.number, url: str(hit.html_url) } : { found: false };
    },
  }),
  providerCapability<unknown, Infer<typeof createIssueInput>, GitHubIssue>({
    name: 'github.issues.create',
    version: 1,
    description: 'Open an issue. Give a marker to make an unknown outcome verifiable.',
    ...write(GITHUB_PERMISSIONS.issuesWrite),
    ...foundBy('issue-by-marker', 'github.issues.find', { ...repoRef, marker: ref('/marker') }),
    input: createIssueInput,
    output: issue,
    async handler(input, context) {
      await context.effect.begin();
      const created = await github<Raw>(context.connection, { method: 'POST', path: path`/repos/${input.owner}/${input.repository}/issues`, body: { title: input.title, body: withMarker(input.body, input.marker) }, signal: context.signal });
      return mapIssue(created.data);
    },
  }),
  providerCapability<unknown, Infer<typeof updateIssueInput>, GitHubIssue>({
    name: 'github.issues.update',
    version: 1,
    description: "Change an issue's title, body or state.",
    ...write(GITHUB_PERMISSIONS.issuesWrite),
    unverifiable:
      'An update sets optional fields, and a declarative state probe cannot compare fields the caller did not send. Read the issue with github.issues.get and compare; sending the same update again changes nothing further.',
    input: updateIssueInput,
    output: issue,
    async handler(input, context) {
      await context.effect.begin();
      const updated = await github<Raw>(context.connection, { method: 'PATCH', path: path`/repos/${input.owner}/${input.repository}/issues/${input.issueNumber}`, body: { title: input.title, body: input.body, state: input.state }, signal: context.signal });
      return mapIssue(updated.data);
    },
  }),
  providerCapability<unknown, Infer<typeof commentIssueInput>, GitHubComment>({
    name: 'github.issues.comment',
    version: 1,
    description: 'Comment on an issue. Give a marker to make an unknown outcome verifiable.',
    ...write(GITHUB_PERMISSIONS.issuesWrite),
    ...foundBy('comment-by-marker', 'github.issues.comments.find', { ...repoRef, issueNumber: ref('/issueNumber'), marker: ref('/marker') }),
    input: commentIssueInput,
    output: comment,
    async handler(input, context) {
      await context.effect.begin();
      const created = await github<Raw>(context.connection, { method: 'POST', path: path`/repos/${input.owner}/${input.repository}/issues/${input.issueNumber}/comments`, body: { body: withMarker(input.body, input.marker) }, signal: context.signal });
      return mapComment(created.data);
    },
  }),
  providerCapability<unknown, Infer<typeof findCommentInput>, GitHubFound>({
    name: 'github.issues.comments.find',
    version: 1,
    description: 'Find the comment on an issue or pull request whose body carries a marker. Verification probe for github.issues.comment and github.pulls.comment.',
    ...read(GITHUB_PERMISSIONS.issuesRead),
    input: findCommentInput,
    output: found,
    async handler(input, context) {
      const hit = await scan(context, path`/repos/${input.owner}/${input.repository}/issues/${input.issueNumber}/comments`, { per_page: 100 }, 10, (item) => hasMarker(item.body, input.marker));
      return hit ? { found: true, id: hit.id, url: str(hit.html_url) } : { found: false };
    },
  }),

  // Pull requests.
  providerCapability<unknown, Infer<typeof listPullRequestsInput>, { items: GitHubPullRequest[]; next?: string }>({
    name: 'github.pulls.list',
    version: 1,
    description: "List a repository's pull requests.",
    ...read(GITHUB_PERMISSIONS.pullRequestsRead),
    pagination: 'cursor',
    input: listPullRequestsInput,
    output: page(pullRequest),
    handler: (input, context) => listPage(context.connection, 'github.pulls.list', path`/repos/${input.owner}/${input.repository}/pulls`, input, { state: input.state }, mapPullRequest, context.signal),
  }),
  providerCapability<unknown, Infer<typeof getPullRequestInput>, GitHubPullRequest>({
    name: 'github.pulls.get',
    version: 1,
    description: 'Read one pull request, including whether it is merged.',
    ...read(GITHUB_PERMISSIONS.pullRequestsRead),
    input: getPullRequestInput,
    output: pullRequest,
    handler: async (input, context) => mapPullRequest((await github<Raw>(context.connection, { path: path`/repos/${input.owner}/${input.repository}/pulls/${input.pullNumber}`, signal: context.signal })).data),
  }),
  providerCapability<unknown, Infer<typeof findPullRequestInput>, GitHubFound>({
    name: 'github.pulls.find',
    version: 1,
    description: 'Find the open pull request from head into base (GitHub allows one). Verification probe for github.pulls.create.',
    ...read(GITHUB_PERMISSIONS.pullRequestsRead),
    input: findPullRequestInput,
    output: found,
    async handler(input, context) {
      const answer = await github<Raw[]>(context.connection, { path: path`/repos/${input.owner}/${input.repository}/pulls`, query: { state: 'open', head: qualifiedHead(input.owner, input.head), base: input.base, per_page: 1 }, signal: context.signal });
      const hit = Array.isArray(answer.data) ? answer.data[0] : undefined;
      return hit ? { found: true, number: hit.number, url: str(hit.html_url) } : { found: false };
    },
  }),
  providerCapability<unknown, Infer<typeof createPullRequestInput>, GitHubPullRequest>({
    name: 'github.pulls.create',
    version: 1,
    description: 'Open a pull request from head into base.',
    ...write(GITHUB_PERMISSIONS.pullRequestsWrite),
    // GitHub allows one open pull request per head and base, so finding it establishes the creation.
    ...foundBy('pull-request-by-head-base', 'github.pulls.find', { ...repoRef, head: ref('/head'), base: ref('/base') }),
    input: createPullRequestInput,
    output: pullRequest,
    async handler(input, context) {
      checkRef('base', input.base);
      await context.effect.begin();
      const created = await github<Raw>(context.connection, { method: 'POST', path: path`/repos/${input.owner}/${input.repository}/pulls`, body: { title: input.title, body: input.body, head: input.head, base: input.base }, signal: context.signal });
      return mapPullRequest(created.data);
    },
  }),
  providerCapability<unknown, Infer<typeof updatePullRequestInput>, GitHubPullRequest>({
    name: 'github.pulls.update',
    version: 1,
    description: "Change a pull request's title, body or state.",
    ...write(GITHUB_PERMISSIONS.pullRequestsWrite),
    unverifiable:
      'An update sets optional fields, and a declarative state probe cannot compare fields the caller did not send. Read the pull request with github.pulls.get and compare; sending the same update again changes nothing further.',
    input: updatePullRequestInput,
    output: pullRequest,
    async handler(input, context) {
      await context.effect.begin();
      const updated = await github<Raw>(context.connection, { method: 'PATCH', path: path`/repos/${input.owner}/${input.repository}/pulls/${input.pullNumber}`, body: { title: input.title, body: input.body, state: input.state }, signal: context.signal });
      return mapPullRequest(updated.data);
    },
  }),
  providerCapability<unknown, Infer<typeof commentPullRequestInput>, GitHubComment>({
    name: 'github.pulls.comment',
    version: 1,
    description: 'Comment on a pull request (its conversation). Give a marker to make an unknown outcome verifiable.',
    ...write(GITHUB_PERMISSIONS.pullRequestsWrite),
    ...foundBy('comment-by-marker', 'github.issues.comments.find', { ...repoRef, issueNumber: ref('/pullNumber'), marker: ref('/marker') }),
    input: commentPullRequestInput,
    output: comment,
    async handler(input, context) {
      await context.effect.begin();
      const created = await github<Raw>(context.connection, { method: 'POST', path: path`/repos/${input.owner}/${input.repository}/issues/${input.pullNumber}/comments`, body: { body: withMarker(input.body, input.marker) }, signal: context.signal });
      return mapComment(created.data);
    },
  }),
  providerCapability<unknown, Infer<typeof findReviewInput>, GitHubFound>({
    name: 'github.pulls.reviews.find',
    version: 1,
    description: 'Find the review on a pull request whose body carries a marker. Verification probe for github.pulls.review.',
    ...read(GITHUB_PERMISSIONS.pullRequestsRead),
    input: findReviewInput,
    output: found,
    async handler(input, context) {
      const hit = await scan(context, path`/repos/${input.owner}/${input.repository}/pulls/${input.pullNumber}/reviews`, { per_page: 100 }, 10, (item) => hasMarker(item.body, input.marker));
      return hit ? { found: true, id: hit.id, url: str(hit.html_url) } : { found: false };
    },
  }),
  providerCapability<unknown, Infer<typeof reviewPullRequestInput>, Infer<typeof review>>({
    name: 'github.pulls.review',
    version: 1,
    description: 'Submit a review: approve, request changes or comment. Give a marker to make an unknown outcome verifiable.',
    ...write(GITHUB_PERMISSIONS.pullRequestsReview),
    ...foundBy('review-by-marker', 'github.pulls.reviews.find', { ...repoRef, pullNumber: ref('/pullNumber'), marker: ref('/marker') }),
    input: reviewPullRequestInput,
    output: review,
    async handler(input, context) {
      await context.effect.begin();
      const created = await github<Raw>(context.connection, { method: 'POST', path: path`/repos/${input.owner}/${input.repository}/pulls/${input.pullNumber}/reviews`, body: { body: withMarker(input.body, input.marker), event: input.event }, signal: context.signal });
      return { id: created.data.id, state: str(created.data.state) ?? input.event };
    },
  }),
  providerCapability<unknown, Infer<typeof mergePullRequestInput>, Infer<typeof mergeResult>>({
    name: 'github.pulls.merge',
    version: 1,
    description: 'Merge a pull request.',
    ...write(GITHUB_PERMISSIONS.pullRequestsMerge),
    // A merge cannot be undone in place, so `merged: true` read back establishes it.
    ...foundBy('pull-request-merged', 'github.pulls.get', { ...repoRef, pullNumber: ref('/pullNumber') }, '/merged', true),
    input: mergePullRequestInput,
    output: mergeResult,
    async handler(input, context) {
      await context.effect.begin();
      const merged = await github<Raw>(context.connection, { method: 'PUT', path: path`/repos/${input.owner}/${input.repository}/pulls/${input.pullNumber}/merge`, body: input.method ? { merge_method: input.method } : {}, signal: context.signal });
      return { merged: Boolean(merged.data?.merged), sha: str(merged.data?.sha) };
    },
  }),
];

/** Every capability name, in declaration order. */
export const capabilityNames = capabilities.map((capability) => capability.options.name);
