/**
 * Credential safety, tested (owner requirement R3): the token never reaches provider code, and cannot appear in
 * operation inputs or outputs, error messages, logs or call records (evidence). The packed tarball is scanned in
 * `package.test.ts`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryProviderConnection, type ProviderConnection, type ProviderHttpRequest } from '@appport/core';
import { toSchema } from '@appport/schema';
import { githubProvider, oauthApp, personalAccessToken } from '../src/index.js';
import { githubError, redact } from '../src/client.js';
import { conformanceSamples, createGitHubSimulator } from '../src/testing/index.js';
import { host } from './helpers.js';

// Built at run time, so no token-shaped literal sits in any file.
const TOKEN = ['ghp', 'Zq7RkT2mVw9XyB4nC6dE8fG1hJ3kL5pQ0sUa'].join('_');
const OAUTH_TOKEN = ['gho', 'Hn4Jm8Kp2Lq6Rs0Tu3Vw7Xy1Za5Bc9De2Fg'].join('_');
const TOKEN_SHAPED = /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/;
const dist = path.dirname(fileURLToPath(import.meta.url));

/** A host-side connection that records what the provider handed to fetch (before the host attaches the credential). */
function spyingConnection(inner: MemoryProviderConnection): ProviderConnection & { fromProvider: ProviderHttpRequest[]; secretCalls: number } {
  const fromProvider: ProviderHttpRequest[] = [];
  const spy = {
    id: inner.id,
    owner: inner.owner,
    strategy: inner.strategy,
    fromProvider,
    secretCalls: 0,
    fetch(request: ProviderHttpRequest) {
      fromProvider.push(structuredClone({ ...request, signal: undefined }));
      return inner.fetch(request);
    },
    async secret() {
      spy.secretCalls += 1;
      return inner.secret();
    },
  };
  return spy;
}

test('neither strategy declares rawCredential: core refuses connection.secret() for both', () => {
  for (const strategy of githubProvider.connections!.strategies) assert.equal((strategy as { rawCredential?: true }).rawCredential, undefined);
  assert.deepEqual(githubProvider.connections!.strategies, [personalAccessToken, oauthApp]);
});

for (const [strategy, credential] of [['apiKey', TOKEN], ['oauth2', OAUTH_TOKEN]] as const) {
  test(`${strategy}: every capability runs without the provider seeing the token; the host attaches it`, async () => {
    const simulator = createGitHubSimulator({ token: credential });
    const inner = new MemoryProviderConnection({ id: `c-${strategy}`, strategy: strategy === 'apiKey' ? personalAccessToken : oauthApp, credential, respond: (r) => simulator.respond(r) });
    const connection = spyingConnection(inner);
    const github = await host({ simulator });
    // Re-instantiate with the spying connection.
    const { createApplication, instantiateProvider, MemoryExternalCallRecorder } = await import('@appport/core');
    const { permissionAuthorizer } = await import('@appport/authorization');
    const { createRequest, newRequestId } = await import('@appport/protocol');
    const recorder = new MemoryExternalCallRecorder();
    const instance = await githubProvider.start({ name: 'github', config: undefined, credential: async () => null, log: console, signal: new AbortController().signal });
    const app = createApplication({ application: { id: 'com.example.spy', name: 'Spy', version: '1.0.0' }, capabilities: instantiateProvider(githubProvider, instance, { name: 'github', recorder, connection: () => connection }), authorizer: permissionAuthorizer() });

    const printed: string[] = [];
    const original = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
    for (const level of Object.keys(original) as Array<keyof typeof original>) console[level] = (...args: unknown[]) => void printed.push(args.map(String).join(' '));
    const answers: unknown[] = [];
    try {
      const main = simulator.branch('acme', 'repo', 'main')!;
      for (const [name, sample] of Object.entries(conformanceSamples)) {
        const input = name === 'github.branches.create' ? { ...(sample as object), fromSha: main } : sample;
        const response = await app.handleRequest(createRequest({ requestId: newRequestId(), capability: { name, version: 1 }, input: input as never }), {
          session: { id: 's', applicationId: 'com.example.spy', createdAt: new Date().toISOString(), principal: { id: 'ada', type: 'user' }, permissions: Object.values((await import('../src/index.js')).GITHUB_PERMISSIONS) },
        });
        assert.ok(response.ok, `${name}: ${JSON.stringify(response)}`);
        answers.push(response);
      }
      // Failures carry no token either: bad credentials, a server error after a change, a dropped connection.
      simulator.fail({ status: 401, message: `Bad credentials for ${credential}` }, { status: 502, method: 'POST', afterApplying: true, message: `upstream said Authorization: Bearer ${credential}` });
      answers.push(await app.handleRequest(createRequest({ requestId: newRequestId(), capability: { name: 'github.repositories.get', version: 1 }, input: { owner: 'acme', repository: 'repo' } }), { session: { id: 's', applicationId: 'com.example.spy', createdAt: new Date().toISOString(), principal: { id: 'ada', type: 'user' }, permissions: ['github.repositories.read'] } }));
      answers.push(await app.handleRequest(createRequest({ requestId: newRequestId(), capability: { name: 'github.issues.create', version: 1 }, input: { owner: 'acme', repository: 'repo', title: 't' } }), { session: { id: 's', applicationId: 'com.example.spy', createdAt: new Date().toISOString(), principal: { id: 'ada', type: 'user' }, permissions: ['github.issues.write'] } }));
    } finally {
      Object.assign(console, original);
    }
    void github;

    assert.equal(connection.secretCalls, 0, 'connection.secret() was never called');
    assert.equal(inner.secretReads, 0);
    for (const request of connection.fromProvider) {
      assert.equal(Object.keys(request.headers ?? {}).some((h) => h.toLowerCase() === 'authorization'), false, 'the provider sets no Authorization header');
      assert.doesNotMatch(JSON.stringify(request), TOKEN_SHAPED);
    }
    // The host attached it, on every request.
    assert.ok(inner.requests.every((r) => r.headers?.authorization === `Bearer ${credential}`));
    const haystack = JSON.stringify({ answers, records: [...recorder.calls.values()], printed });
    assert.equal(haystack.includes(credential), false, 'token in an output, error, log or call record');
    assert.doesNotMatch(haystack, TOKEN_SHAPED);
  });
}

test('no input schema asks for a credential, and no output schema can carry one by name', () => {
  const credentialish = /token|secret|password|credential|authorization|private_?key|api_?key/i;
  for (const capability of githubProvider.capabilities) {
    for (const side of ['input', 'output'] as const) {
      const json = JSON.stringify(toSchema(capability.options[side] as never).toJSONSchema());
      const names = [...json.matchAll(/"([A-Za-z_]+)":\{/g)].map((m) => m[1]!);
      assert.deepEqual(names.filter((name) => credentialish.test(name)), [], `${capability.options.name} ${side}`);
    }
  }
});

test('error messages are redacted: token-shaped text from GitHub or the network never reaches the caller', () => {
  const headers = { get: () => null };
  const error = githubError(500, headers, { message: `failed for ${TOKEN} with Authorization: Bearer ${OAUTH_TOKEN}` }, true);
  assert.doesNotMatch(error.message, TOKEN_SHAPED);
  assert.equal(error.message.includes(TOKEN) || error.message.includes(OAUTH_TOKEN), false);
  assert.equal(redact(`-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----`), '[redacted]');
  assert.equal(redact(['github_pat', '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz'].join('_')), '[redacted]');
});

test('provider code reads no environment variable and keeps no credential: no process.env, no GITHUB_TOKEN anywhere in src', async () => {
  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  await walk(path.join(dist, '..', 'src'));
  assert.ok(files.length >= 8);
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    assert.doesNotMatch(text, /process\.env|GITHUB_TOKEN|GITHUB_WEBHOOK_SECRET|\.secret\(\)/, file);
  }
});
