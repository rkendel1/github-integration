import type { ProviderHttpRequest } from '@appport/core';
import { signatureFor } from '../webhooks.js';
import { createGitHubSimulator } from './simulator.js';

/** One valid input per capability, all satisfiable by a freshly seeded simulator. */
export const conformanceSamples: Readonly<Record<string, unknown>> = Object.freeze({
  'github.organizations.list': {},
  'github.organizations.get': { organization: 'acme' },
  'github.repositories.list': { organization: 'acme' },
  'github.repositories.get': { owner: 'acme', repository: 'repo' },
  'github.repositories.source': { owner: 'acme', repository: 'repo' },
  'github.branches.list': { owner: 'acme', repository: 'repo' },
  'github.branches.get': { owner: 'acme', repository: 'repo', branch: 'main' },
  'github.branches.create': { owner: 'acme', repository: 'repo', branch: 'conformance', fromSha: 'SEED' },
  'github.commits.list': { owner: 'acme', repository: 'repo' },
  'github.commits.get': { owner: 'acme', repository: 'repo', sha: 'main' },
  'github.issues.list': { owner: 'acme', repository: 'repo', state: 'all' },
  'github.issues.get': { owner: 'acme', repository: 'repo', issueNumber: 1 },
  'github.issues.find': { owner: 'acme', repository: 'repo', marker: 'conformance-marker' },
  'github.issues.create': { owner: 'acme', repository: 'repo', title: 'conformance', marker: 'conformance-marker' },
  'github.issues.update': { owner: 'acme', repository: 'repo', issueNumber: 1, state: 'closed' },
  'github.issues.comment': { owner: 'acme', repository: 'repo', issueNumber: 1, body: 'conformance', marker: 'conformance-comment' },
  'github.issues.comments.find': { owner: 'acme', repository: 'repo', issueNumber: 1, marker: 'conformance-comment' },
  'github.pulls.list': { owner: 'acme', repository: 'repo' },
  'github.pulls.get': { owner: 'acme', repository: 'repo', pullNumber: 2 },
  'github.pulls.find': { owner: 'acme', repository: 'repo', head: 'feature', base: 'main' },
  'github.pulls.create': { owner: 'acme', repository: 'repo', title: 'conformance', head: 'conformance', base: 'main' },
  'github.pulls.update': { owner: 'acme', repository: 'repo', pullNumber: 2, title: 'renamed' },
  'github.pulls.comment': { owner: 'acme', repository: 'repo', pullNumber: 2, body: 'conformance' },
  'github.pulls.review': { owner: 'acme', repository: 'repo', pullNumber: 2, event: 'APPROVE' },
  'github.pulls.reviews.find': { owner: 'acme', repository: 'repo', pullNumber: 2, marker: 'conformance-review' },
  'github.pulls.merge': { owner: 'acme', repository: 'repo', pullNumber: 2, method: 'squash' },
});

const delivery = JSON.stringify({ action: 'opened', issue: { number: 7, title: 'Webhook', state: 'open' }, repository: { full_name: 'acme/repo' }, sender: { login: 'ada' } });

/**
 * Everything `providerConformance(githubProvider, options)` needs. Each call runs against a fresh simulator (conformance
 * runs every sample once per strategy, and some samples change state); the simulator accepts whichever credential the
 * recording connection sends, since conformance's connection attaches none.
 */
export function conformanceOptions() {
  let simulator = createGitHubSimulator();
  // Deterministic: every fresh simulator seeds the same commits.
  const seedSha = () => simulator.branch('acme', 'repo', 'main')!;
  const samples = Object.fromEntries(Object.entries(conformanceSamples).map(([name, input]) => [name, name === 'github.branches.create' ? { ...(input as object), fromSha: seedSha() } : input]));
  let current = '';
  return {
    samples,
    respond(request: ProviderHttpRequest, strategy: string) {
      // A fresh world per strategy; the recording connection attaches no credential, so the simulator's is added here.
      if (strategy !== current) {
        simulator = createGitHubSimulator();
        current = strategy;
      }
      return simulator.respond({ ...request, headers: { ...(request.headers ?? {}), authorization: `Bearer ${simulator.token}` } });
    },
    webhooks: {
      payload: delivery,
      sign: (raw: Uint8Array, secret: string) => ({ 'X-Hub-Signature-256': signatureFor(raw, secret), 'X-GitHub-Event': 'issues', 'X-GitHub-Delivery': 'd0b1c2d3-0000-4000-8000-000000000001' }),
      secrets: { current: 'whsec-github-current', previous: 'whsec-github-previous' },
      signatureHeader: 'X-Hub-Signature-256',
      toleranceMs: null,
    },
  };
}
