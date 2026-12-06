/** The sandbox guard, tested offline in the default suite (R3): it refuses however the sandbox suite is invoked. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SANDBOX_PLACEHOLDER, SandboxRefusal, sandboxConnection, sandboxSelected } from './sandbox/guard.js';

const env = { APPPORT_GITHUB_SANDBOX_OWNER: 'appport-sandbox-ci' };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function fakeGitHub(login: string) {
  const seen: Array<{ url: string; method: string; authorization?: string }> = [];
  const fetch = async (url: string, init: { method: string; headers: Record<string, string> }) => {
    seen.push({ url, method: init.method, authorization: init.headers.authorization });
    return new URL(url).pathname === '/user' ? answer(200, { login }) : answer(200, {});
  };
  return { seen, fetch };
}

test('the default suite never selects the sandbox; selection is explicit', () => {
  assert.equal(sandboxSelected({}), false);
  assert.equal(sandboxSelected({ APPPORT_PROVIDER_SANDBOX: 'stripe' }), false);
  assert.equal(sandboxSelected({ APPPORT_PROVIDER_SANDBOX: 'github' }), true);
});

test('a real token in the process is refused before any request, without the selection flag', () => {
  const token = ['ghp', 'A'.repeat(36)].join('_');
  const pat = ['github_pat', 'B'.repeat(40)].join('_');
  for (const credential of [token, pat, 'some-other-value']) {
    assert.throws(() => sandboxConnection({ env, credential, fetch: fakeGitHub('appport-sandbox-ci').fetch }), SandboxRefusal);
  }
  assert.throws(() => sandboxConnection({ env, credential: token }), /real GitHub token is in this process/);
});

test('a credential whose account is not a sandbox account is refused at the first request', async () => {
  for (const [login, owner] of [['acme-prod', 'appport-sandbox-ci'], ['appport-sandbox-other', 'appport-sandbox-ci']] as const) {
    const github = fakeGitHub(login);
    const connection = sandboxConnection({ env: { APPPORT_GITHUB_SANDBOX_OWNER: owner }, fetch: github.fetch });
    await assert.rejects(connection.fetch({ url: 'https://api.github.com/repos/appport-sandbox-ci/appport-sandbox' }), SandboxRefusal);
    assert.deepEqual(github.seen.map((s) => new URL(s.url).pathname), ['/user'], 'only the account check was sent');
  }
});

test('an owner or repository not named as a sandbox is refused', () => {
  assert.throws(() => sandboxConnection({ env: {} }), /APPPORT_GITHUB_SANDBOX_OWNER/);
  assert.throws(() => sandboxConnection({ env: { APPPORT_GITHUB_SANDBOX_OWNER: 'rkendel1' } }), /sandbox account/);
  assert.throws(() => sandboxConnection({ env: { ...env, APPPORT_GITHUB_SANDBOX_REPOSITORY: 'github-integration' } }), /sandbox repository/);
});

test('with the sandbox account: only the placeholder is sent, and writes outside the sandbox repository are refused', async () => {
  const github = fakeGitHub('appport-sandbox-ci');
  const connection = sandboxConnection({ env, fetch: github.fetch });
  await connection.fetch({ url: 'https://api.github.com/repos/appport-sandbox-ci/appport-sandbox/issues', method: 'POST', body: '{}' });
  await connection.fetch({ url: 'https://api.github.com/repos/rkendel1/github-integration' });
  await assert.rejects(connection.fetch({ url: 'https://api.github.com/repos/rkendel1/github-integration/issues', method: 'POST', body: '{}' }), /outside the sandbox repository/);
  await assert.rejects(connection.fetch({ url: 'https://evil.example/repos/appport-sandbox-ci/appport-sandbox/issues', method: 'POST' }), /api.github.com only/);
  await assert.rejects(connection.secret(), SandboxRefusal);
  assert.equal(connection.account(), 'appport-sandbox-ci');
  assert.ok(github.seen.every((s) => s.authorization === `Bearer ${SANDBOX_PLACEHOLDER}`));
  assert.equal(github.seen.filter((s) => new URL(s.url).pathname === '/user').length, 1);
});
