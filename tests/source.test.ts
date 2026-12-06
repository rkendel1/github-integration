/** Ported from 1.x `source-resolution.test.ts` and `compute-boundary.test.ts`: the repository-source behavior is kept. */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { GitRepositorySource } from '../src/index.js';
import { host, sent } from './helpers.js';

test('repository source normalizes owner, repository, ref, commit and source for generic Git consumers (default branch)', async () => {
  const github = await host();
  const source = await github.ok<GitRepositorySource>('github.repositories.source', { owner: 'acme', repository: 'repo' });
  assert.deepEqual(source, { source: 'git', url: 'https://github.com/acme/repo.git', owner: 'acme', repository: 'repo', ref: 'main', commit: github.simulator.branch('acme', 'repo', 'main') });
  const trunk = await github.ok<GitRepositorySource>('github.repositories.source', { owner: 'globex', repository: 'tools' });
  assert.equal(trunk.ref, 'trunk');
});

test('a requested ref is preserved and resolves deterministically to an immutable commit', async () => {
  const github = await host();
  const main = github.simulator.branch('acme', 'repo', 'main')!;
  await github.ok('github.branches.create', { owner: 'acme', repository: 'repo', branch: 'release/v1', fromSha: main });
  const first = await github.ok<GitRepositorySource>('github.repositories.source', { owner: 'acme', repository: 'repo', ref: 'release/v1' });
  const second = await github.ok<GitRepositorySource>('github.repositories.source', { owner: 'acme', repository: 'repo', ref: 'release/v1' });
  assert.equal(first.ref, 'release/v1');
  assert.equal(first.commit, main);
  assert.deepEqual(second, first);
  assert.equal('provider' in first, false);
  assert.equal('credentialReference' in first, false);
  assert.deepEqual(sent(github.connection, 1), ['GET /repos/acme/repo', 'GET /repos/acme/repo/commits/release%2Fv1', 'GET /repos/acme/repo', 'GET /repos/acme/repo/commits/release%2Fv1']);
});

test('an invalid repository or ref fails before any request to GitHub', async () => {
  const github = await host();
  for (const input of [
    { owner: 'bad owner', repository: 'repo' },
    { owner: 'acme', repository: 'repo/../x' },
    { owner: 'acme', repository: 'repo', ref: '../secret' },
    { owner: 'acme', repository: 'repo', ref: 'a..b' },
    { owner: 'acme', repository: 'repo', ref: 'x.lock' },
  ]) {
    assert.equal((await github.fails('github.repositories.source', input)).code, 'INVALID_INPUT', JSON.stringify(input));
  }
  assert.equal(github.connection.requests.length, 0);
});

test('an authentication failure is UNAUTHORIZED, and never a partial source', async () => {
  const github = await host({ credential: 'ghp_WRONG0000000000000000000000000000000000' });
  const error = await github.fails('github.repositories.source', { owner: 'acme', repository: 'repo' });
  assert.equal(error.code, 'UNAUTHORIZED');
  assert.doesNotMatch(JSON.stringify(error), /ghp_|bearer/i);
});

test('the source shape satisfies a provider-neutral Git source boundary (Compute) without coupling to GitHub', async () => {
  const github = await host();
  const { source, url, owner, repository, ref, commit, ...rest } = await github.ok<GitRepositorySource>('github.repositories.source', { owner: 'acme', repository: 'repo' });
  assert.deepEqual(rest, {});
  assert.deepEqual(Object.keys({ source, url, owner, repository, ref, commit }), ['source', 'url', 'owner', 'repository', 'ref', 'commit']);
});
