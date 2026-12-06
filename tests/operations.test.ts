import test from 'node:test';
import assert from 'node:assert/strict';
import { capabilityNames } from '../src/index.js';
import { host, sent } from './helpers.js';

test('the provider declares exactly these 26 capabilities', () => {
  assert.deepEqual(capabilityNames, [
    'github.organizations.list',
    'github.organizations.get',
    'github.repositories.list',
    'github.repositories.get',
    'github.repositories.source',
    'github.branches.list',
    'github.branches.get',
    'github.branches.create',
    'github.commits.list',
    'github.commits.get',
    'github.issues.list',
    'github.issues.get',
    'github.issues.find',
    'github.issues.create',
    'github.issues.update',
    'github.issues.comment',
    'github.issues.comments.find',
    'github.pulls.list',
    'github.pulls.get',
    'github.pulls.find',
    'github.pulls.create',
    'github.pulls.update',
    'github.pulls.comment',
    'github.pulls.reviews.find',
    'github.pulls.review',
    'github.pulls.merge',
  ]);
});

test('organizations: list and get', async () => {
  const github = await host();
  const page = await github.ok('github.organizations.list', {});
  assert.deepEqual(page.items.map((o: { login: string }) => o.login), ['acme', 'globex']);
  assert.equal(page.next, undefined);
  assert.deepEqual(await github.ok('github.organizations.get', { organization: 'acme' }), { login: 'acme', id: 100, nodeId: 'O_100', url: 'https://github.com/acme' });
  assert.deepEqual(sent(github.connection), ['GET /user/orgs', 'GET /orgs/acme']);
  assert.equal((await github.fails('github.organizations.get', { organization: 'nobody' })).code, 'NOT_FOUND');
});

test('repositories: list (an organization or the account), get', async () => {
  const github = await host();
  const acme = await github.ok('github.repositories.list', { organization: 'acme' });
  assert.deepEqual(acme.items.map((r: { fullName: string }) => r.fullName), ['acme/repo', 'acme/private-repo']);
  const mine = await github.ok('github.repositories.list', {});
  assert.equal(mine.items.length, 3);
  const repo = await github.ok('github.repositories.get', { owner: 'acme', repository: 'private-repo' });
  assert.deepEqual(repo, { id: repo.id, nodeId: `R_${repo.id}`, owner: 'acme', name: 'private-repo', fullName: 'acme/private-repo', private: true, archived: false, defaultBranch: 'main', url: 'https://github.com/acme/private-repo' });
  assert.deepEqual(sent(github.connection), ['GET /orgs/acme/repos', 'GET /user/repos', 'GET /repos/acme/private-repo']);
});

test('branches: list, get, create (begin() before the POST)', async () => {
  const github = await host();
  const main = github.simulator.branch('acme', 'repo', 'main')!;
  const branches = await github.ok('github.branches.list', { owner: 'acme', repository: 'repo' });
  assert.deepEqual(branches.items, [{ name: 'main', sha: main, protected: true }, { name: 'feature', sha: main, protected: false }]);
  assert.deepEqual(await github.ok('github.branches.get', { owner: 'acme', repository: 'repo', branch: 'main' }), { name: 'main', sha: main, protected: true });
  assert.deepEqual(await github.ok('github.branches.create', { owner: 'acme', repository: 'repo', branch: 'release/v1', fromSha: main }), { name: 'release/v1', sha: main, protected: false });
  assert.equal(github.simulator.branch('acme', 'repo', 'release/v1'), main);
  assert.deepEqual(await github.ok('github.branches.get', { owner: 'acme', repository: 'repo', branch: 'release/v1' }), { name: 'release/v1', sha: main, protected: false });
  assert.deepEqual(sent(github.connection), ['GET /repos/acme/repo/branches', 'GET /repos/acme/repo/branches/main', 'POST /repos/acme/repo/git/refs', 'GET /repos/acme/repo/branches/release%2Fv1']);
  const [call] = [...github.recorder.calls.values()];
  assert.equal(call?.capability, 'github.branches.create');
  assert.equal(call?.outcome, 'succeeded');
  // GitHub refuses an existing ref: a known failure, nothing created.
  const again = await github.fails('github.branches.create', { owner: 'acme', repository: 'repo', branch: 'release/v1', fromSha: main });
  assert.equal(again.code, 'INVALID_INPUT');
  assert.equal(again.details?.providerError?.outcome ?? 'failed', 'failed');
  assert.equal((await github.fails('github.branches.create', { owner: 'acme', repository: 'repo', branch: 'bad..name', fromSha: main })).code, 'INVALID_INPUT');
});

test('commits: list from a branch, get by ref or sha', async () => {
  const github = await host();
  github.simulator.addCommits('acme', 'repo', 2);
  const list = await github.ok('github.commits.list', { owner: 'acme', repository: 'repo', branch: 'main' });
  assert.deepEqual(list.items.map((c: { message: string }) => c.message), ['commit 2', 'commit 1', 'initial']);
  const head = await github.ok('github.commits.get', { owner: 'acme', repository: 'repo', sha: 'main' });
  assert.equal(head.sha, list.items[0].sha);
  assert.equal(head.author, 'Ada');
  assert.deepEqual(await github.ok('github.commits.get', { owner: 'acme', repository: 'repo', sha: head.sha }), head);
  assert.deepEqual(sent(github.connection, 0)[0], 'GET /repos/acme/repo/commits?sha=main');
});

test('issues: list, get, create with a marker, update, comment, and the probes find them', async () => {
  const github = await host();
  const list = await github.ok('github.issues.list', { owner: 'acme', repository: 'repo', state: 'all' });
  assert.deepEqual(list.items.map((i: { number: number }) => i.number), [1, 2]);
  assert.deepEqual(await github.ok('github.issues.get', { owner: 'acme', repository: 'repo', issueNumber: 1 }), { number: 1, title: 'bug', state: 'open', body: 'it broke', url: 'https://github.com/acme/repo/issues/1' });

  const created = await github.ok('github.issues.create', { owner: 'acme', repository: 'repo', title: 'hello', body: 'text', marker: 'run-1:issue' });
  assert.equal(created.number, 3);
  assert.equal(created.body, 'text\n\n<!-- appport:marker run-1:issue -->');
  assert.deepEqual(await github.ok('github.issues.find', { owner: 'acme', repository: 'repo', marker: 'run-1:issue' }), { found: true, number: 3, url: 'https://github.com/acme/repo/issues/3' });
  assert.deepEqual(await github.ok('github.issues.find', { owner: 'acme', repository: 'repo', marker: 'never-written' }), { found: false });
  // Without a marker the body is exactly what the caller sent.
  assert.equal((await github.ok('github.issues.create', { owner: 'acme', repository: 'repo', title: 'plain', body: 'as is' })).body, 'as is');

  const updated = await github.ok('github.issues.update', { owner: 'acme', repository: 'repo', issueNumber: 3, state: 'closed', title: 'renamed' });
  assert.deepEqual([updated.state, updated.title, updated.body], ['closed', 'renamed', 'text\n\n<!-- appport:marker run-1:issue -->']);

  const comment = await github.ok('github.issues.comment', { owner: 'acme', repository: 'repo', issueNumber: 3, body: 'thanks', marker: 'run-1:comment' });
  assert.equal(comment.body, 'thanks\n\n<!-- appport:marker run-1:comment -->');
  assert.deepEqual(await github.ok('github.issues.comments.find', { owner: 'acme', repository: 'repo', issueNumber: 3, marker: 'run-1:comment' }), { found: true, id: comment.id, url: comment.url });
  assert.equal((await github.fails('github.issues.create', { owner: 'acme', repository: 'repo', title: 'x', marker: 'bad -->' })).code, 'INVALID_INPUT');
  assert.deepEqual(
    [...github.recorder.calls.values()].map((c) => [c.capability, c.outcome]),
    [['github.issues.create', 'succeeded'], ['github.issues.create', 'succeeded'], ['github.issues.update', 'succeeded'], ['github.issues.comment', 'succeeded']],
  );
});

test('the comment probe scans every page and refuses to answer "not found" from a partial scan', async () => {
  const github = await host();
  github.simulator.addComments('acme', 'repo', 1, 250);
  await github.ok('github.issues.comment', { owner: 'acme', repository: 'repo', issueNumber: 1, body: 'late', marker: 'late-marker' });
  const found = await github.ok('github.issues.comments.find', { owner: 'acme', repository: 'repo', issueNumber: 1, marker: 'late-marker' });
  assert.equal(found.found, true);
  github.simulator.addComments('acme', 'repo', 1, 800);
  const error = await github.fails('github.issues.comments.find', { owner: 'acme', repository: 'repo', issueNumber: 1, marker: 'absent-marker' });
  assert.equal(error.code, 'github.SCAN_INCOMPLETE');
});

test('pull requests: list, get, find, create, update, comment, review with a marker, merge', async () => {
  const github = await host();
  const main = github.simulator.branch('acme', 'repo', 'main')!;
  await github.ok('github.branches.create', { owner: 'acme', repository: 'repo', branch: 'topic', fromSha: main });
  assert.deepEqual((await github.ok('github.pulls.list', { owner: 'acme', repository: 'repo' })).items.map((p: { number: number }) => p.number), [2]);
  assert.deepEqual(await github.ok('github.pulls.get', { owner: 'acme', repository: 'repo', pullNumber: 2 }), { number: 2, title: 'pr', state: 'open', merged: false, url: 'https://github.com/acme/repo/pull/2' });
  assert.deepEqual(await github.ok('github.pulls.find', { owner: 'acme', repository: 'repo', head: 'topic', base: 'main' }), { found: false });

  const pr = await github.ok('github.pulls.create', { owner: 'acme', repository: 'repo', title: 'Topic', body: 'why', head: 'topic', base: 'main' });
  assert.deepEqual([pr.number, pr.state, pr.merged], [3, 'open', false]);
  assert.deepEqual(await github.ok('github.pulls.find', { owner: 'acme', repository: 'repo', head: 'acme:topic', base: 'main' }), { found: true, number: 3, url: pr.url });
  // GitHub allows one open pull request per head and base.
  assert.equal((await github.fails('github.pulls.create', { owner: 'acme', repository: 'repo', title: 'again', head: 'topic', base: 'main' })).code, 'INVALID_INPUT');

  assert.equal((await github.ok('github.pulls.update', { owner: 'acme', repository: 'repo', pullNumber: 3, title: 'Topic, renamed' })).title, 'Topic, renamed');
  const comment = await github.ok('github.pulls.comment', { owner: 'acme', repository: 'repo', pullNumber: 3, body: 'looks good', marker: 'run-2:comment' });
  assert.deepEqual(await github.ok('github.issues.comments.find', { owner: 'acme', repository: 'repo', issueNumber: 3, marker: 'run-2:comment' }), { found: true, id: comment.id, url: comment.url });

  const review = await github.ok('github.pulls.review', { owner: 'acme', repository: 'repo', pullNumber: 3, event: 'APPROVE', marker: 'run-2:review' });
  assert.equal(review.state, 'APPROVED');
  assert.deepEqual(await github.ok('github.pulls.reviews.find', { owner: 'acme', repository: 'repo', pullNumber: 3, marker: 'run-2:review' }), { found: true, id: review.id });

  const merged = await github.ok('github.pulls.merge', { owner: 'acme', repository: 'repo', pullNumber: 3, method: 'squash' });
  assert.equal(merged.merged, true);
  assert.equal(github.simulator.branch('acme', 'repo', 'main'), merged.sha);
  assert.equal((await github.ok('github.pulls.get', { owner: 'acme', repository: 'repo', pullNumber: 3 })).merged, true);
  // Merging again: GitHub answers 405, a known failure.
  const again = await github.fails('github.pulls.merge', { owner: 'acme', repository: 'repo', pullNumber: 3 });
  assert.equal(again.code, 'CONFLICT');
  assert.equal(sent(github.connection).filter((line) => line.startsWith('PUT')).length, 2);
});

test('a consequential call is authorized by its own permission, and refused without it before any request', async () => {
  const github = await host();
  const error = await github.fails('github.pulls.merge', { owner: 'acme', repository: 'repo', pullNumber: 2 }, { permissions: ['github.pulls.read', 'github.pulls.write'] });
  assert.equal(error.code, 'FORBIDDEN');
  assert.equal(github.connection.requests.length, 0);
  assert.equal(github.recorder.calls.size, 0);
});
