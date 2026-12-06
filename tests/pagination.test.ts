import test from 'node:test';
import assert from 'node:assert/strict';
import { githubProvider } from '../src/index.js';
import { decodeCursor, encodeCursor, nextLink } from '../src/client.js';
import { host, sent } from './helpers.js';

/** Every item of a paginated capability, following `next` (the core convention; `providerPages` does the same). */
async function all(github: Awaited<ReturnType<typeof host>>, name: string, input: Record<string, unknown>) {
  const items: unknown[] = [];
  const cursors: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await github.ok(name, { ...input, ...(cursor ? { cursor } : {}) });
    items.push(...page.items);
    cursor = page.next;
    if (cursor) cursors.push(cursor);
  } while (cursor);
  return { items, cursors };
}

test('every list capability declares cursor pagination: { cursor?, limit? } in, { items, next? } out', () => {
  const lists = githubProvider.capabilities.filter((c) => c.options.name.endsWith('.list'));
  assert.equal(lists.length, 6);
  for (const capability of lists) assert.equal((capability.options as { pagination?: string }).pagination, 'cursor', capability.options.name);
});

test("GitHub's Link header becomes an opaque next cursor; the last page has none", async () => {
  const github = await host();
  github.simulator.addIssues('acme', 'repo', 73);
  const { items, cursors } = await all(github, 'github.issues.list', { owner: 'acme', repository: 'repo', state: 'all', limit: 30 });
  assert.equal(items.length, 75);
  assert.deepEqual((items as Array<{ number: number }>).map((i) => i.number), Array.from({ length: 75 }, (_, i) => i + 1));
  assert.equal(cursors.length, 2);
  assert.deepEqual(sent(github.connection), [
    'GET /repos/acme/repo/issues?state=all&per_page=30',
    'GET /repos/acme/repo/issues?state=all&per_page=30&page=2',
    'GET /repos/acme/repo/issues?state=all&per_page=30&page=3',
  ]);
  // The cursor carries GitHub's query parameters, never a URL or host.
  for (const cursor of cursors) assert.doesNotMatch(Buffer.from(cursor, 'base64url').toString('utf8'), /https?:|api\.github\.com|\/repos\//);
});

test('commits and branches paginate the same way', async () => {
  const github = await host();
  github.simulator.addCommits('acme', 'repo', 40);
  assert.equal((await all(github, 'github.commits.list', { owner: 'acme', repository: 'repo', limit: 15 })).items.length, 41);
  assert.equal((await all(github, 'github.branches.list', { owner: 'acme', repository: 'repo', limit: 1 })).items.length, 2);
});

test('a cursor is valid only for the capability that issued it, and a tampered one is refused before any request', async () => {
  const github = await host();
  github.simulator.addIssues('acme', 'repo', 40);
  const first = await github.ok('github.issues.list', { owner: 'acme', repository: 'repo', limit: 10 });
  const before = github.connection.requests.length;
  for (const cursor of [first.next, 'not-a-cursor', encodeCursor('github.issues.list', new URL('https://api.github.com/x?page=2')).slice(0, -3)]) {
    const error = await github.fails('github.pulls.list', { owner: 'acme', repository: 'repo', cursor });
    assert.equal(error.code, 'INVALID_INPUT');
    assert.equal(error.details?.providerError?.providerCode, 'invalid_cursor');
  }
  assert.equal(github.connection.requests.length, before);
});

test('Link header parsing and the cursor round trip', () => {
  const link = '<https://api.github.com/repositories/1/issues?page=2&per_page=30>; rel="next", <https://api.github.com/repositories/1/issues?page=5&per_page=30>; rel="last"';
  assert.equal(nextLink(link)?.searchParams.get('page'), '2');
  assert.equal(nextLink('<https://api.github.com/x?page=1>; rel="prev"'), undefined);
  assert.equal(nextLink(null), undefined);
  const cursor = encodeCursor('github.commits.list', new URL('https://api.github.com/repos/a/b/commits?sha=main&per_page=30&page=4&Bad-Name=x'));
  assert.deepEqual(decodeCursor('github.commits.list', cursor), { sha: 'main', per_page: '30', page: '4' });
  assert.throws(() => decodeCursor('github.issues.list', cursor), /not issued by github.issues.list/);
});
