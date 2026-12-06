/**
 * Input and output schemas of every GitHub capability. Outputs are closed objects (no undeclared fields), so a
 * consumer can rely on exactly these shapes; they keep the field names of `@appport/github` 1.x.
 */
import { s, type Infer } from '@appport/schema';

/** A GitHub login: an account or organization name. */
export const login = s.string({ pattern: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/ });
/** A repository name. */
export const repositoryName = s.string({ pattern: /^[A-Za-z0-9._-]{1,100}$/ });
/** A branch, tag or other ref name; checked further by `isValidRefName`. */
export const refName = s.string({ minLength: 1, maxLength: 255 });
export const sha = s.string({ pattern: /^[0-9a-fA-F]{4,64}$/ });
export const positiveInteger = s.integer({ minimum: 1 });
/**
 * A client-chosen marker the provider writes into the body as a hidden HTML comment, so the effect can be found again
 * by a verification probe. Opaque to GitHub; never a secret.
 */
export const marker = s.string({ pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/ });

export const repositoryInput = { owner: login, repository: repositoryName } as const;
export const pageInput = {
  /** A previous page's `next`; absent for the first page. */
  cursor: s.optional(s.string({ minLength: 1, maxLength: 2048 })),
  /** Items per page, GitHub's `per_page` (default 30). */
  limit: s.optional(s.integer({ minimum: 1, maximum: 100 })),
} as const;

export const organization = s.object({ login: s.string(), id: s.integer(), nodeId: s.optional(s.string()), url: s.optional(s.string()) });
export const repository = s.object({
  id: s.integer(),
  nodeId: s.optional(s.string()),
  owner: s.string(),
  name: s.string(),
  fullName: s.string(),
  private: s.boolean(),
  archived: s.boolean(),
  defaultBranch: s.optional(s.string()),
  url: s.optional(s.string()),
});
export const branch = s.object({ name: s.string(), sha: s.string(), protected: s.boolean() });
export const commit = s.object({ sha: s.string(), message: s.string(), author: s.optional(s.string()), committedAt: s.optional(s.string()), url: s.optional(s.string()) });
export const issueState = s.enum(['open', 'closed']);
export const listState = s.enum(['open', 'closed', 'all']);
export const issue = s.object({ number: s.integer(), title: s.string(), state: issueState, body: s.optional(s.string()), url: s.optional(s.string()) });
export const pullRequest = s.object({ number: s.integer(), title: s.string(), state: issueState, body: s.optional(s.string()), merged: s.optional(s.boolean()), url: s.optional(s.string()) });
export const comment = s.object({ id: s.integer(), body: s.string(), url: s.optional(s.string()) });
export const review = s.object({ id: s.integer(), state: s.string() });
export const mergeResult = s.object({ merged: s.boolean(), sha: s.optional(s.string()) });
/** Provider-neutral description of immutable Git repository source (unchanged from 1.x). */
export const repositorySource = s.object({ source: s.literal('git'), url: s.string(), owner: s.string(), repository: s.string(), ref: s.string(), commit: s.string() });
/** What a verification probe found. */
export const found = s.object({ found: s.boolean(), number: s.optional(s.integer()), id: s.optional(s.integer()), url: s.optional(s.string()) });

/** `{ items, next? }`: the provider-neutral page shape (`@appport/core` cursor pagination). */
export function page<S extends Parameters<typeof s.array>[0]>(item: S) {
  return s.object({ items: s.array(item), next: s.optional(s.string()) });
}

export type GitHubOrganization = Infer<typeof organization>;
export type GitHubRepository = Infer<typeof repository>;
export type GitHubBranch = Infer<typeof branch>;
export type GitHubCommit = Infer<typeof commit>;
export type GitHubIssue = Infer<typeof issue>;
export type GitHubPullRequest = Infer<typeof pullRequest>;
export type GitHubComment = Infer<typeof comment>;
export type GitHubReview = Infer<typeof review>;
export type GitHubMergeResult = Infer<typeof mergeResult>;
export type GitRepositorySource = Infer<typeof repositorySource>;
export type GitHubFound = Infer<typeof found>;
export interface GitHubPage<Item> {
  items: Item[];
  next?: string;
}

/** Git's ref-name rules (`git check-ref-format`), as 1.x enforced them before any request. */
export function isValidRefName(ref: string): boolean {
  return !(
    ref.length === 0 || ref.length > 255 || /[\u0000- \u007f]/.test(ref) ||
    [...ref].some((character) => '~^:?*[\\'.includes(character)) ||
    ref.includes('..') || ref.includes('@{') || ref.includes('//') || ref.startsWith('.') || ref.startsWith('/') ||
    ref.endsWith('.') || ref.endsWith('/') || ref.endsWith('.lock') || ref === '@'
  );
}
