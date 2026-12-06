/**
 * Opt-in real-GitHub suite (PROVIDER-TEST-CREDENTIALS.md). Skipped unless APPPORT_PROVIDER_SANDBOX=github, and run
 * only in the "AppPort provider sandbox" environment, whose proxy injects the sandbox credential for api.github.com:
 *
 *   APPPORT_PROVIDER_SANDBOX=github APPPORT_GITHUB_SANDBOX_OWNER=appport-sandbox-<name> npm run test:sandbox
 *
 * Every request goes through `sandboxConnection` (guard.ts), which refuses a real token in the process, a credential
 * that does not belong to the sandbox account, and any write outside the sandbox repository, whether or not the
 * selection flag is set. Objects it creates carry the run id as their marker and are closed at the end. It writes an
 * evidence file to docs/evidence/providers/github/.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { permissionAuthorizer } from '@appport/authorization';
import { createApplication, instantiateProvider, MemoryExternalCallRecorder } from '@appport/core';
import { createRequest, newRequestId } from '@appport/protocol';
import { githubProvider, GITHUB_PERMISSIONS } from '../../src/index.js';
import { sandboxConnection, sandboxSelected, sandboxTarget } from './guard.js';

const selected = sandboxSelected();
const runId = `appport-sandbox-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
const created: string[] = [];

test('GitHub sandbox: read, create with a marker, verify by probe, comment, close', { skip: selected ? false : 'set APPPORT_PROVIDER_SANDBOX=github in the sandbox environment' }, async (t) => {
  const target = sandboxTarget();
  const connection = sandboxConnection();
  const instance = await githubProvider.start({ name: 'github', config: undefined, credential: async () => null, log: console, signal: new AbortController().signal });
  const app = createApplication({ application: { id: 'dev.appport.github-sandbox', name: 'GitHub sandbox', version: '1.0.0' }, capabilities: instantiateProvider(githubProvider, instance, { name: 'github', recorder: new MemoryExternalCallRecorder(), connection: () => connection }), authorizer: permissionAuthorizer() });
  const call = async (name: string, input: unknown) => {
    const response = await app.handleRequest(createRequest({ requestId: newRequestId(), capability: { name, version: 1 }, input: input as never }), { session: { id: 's', applicationId: 'dev.appport.github-sandbox', createdAt: new Date().toISOString(), principal: { id: 'sandbox', type: 'service' }, permissions: Object.values(GITHUB_PERMISSIONS) } });
    results.push({ name, ok: response.ok, ...(response.ok ? {} : { detail: JSON.stringify((response as { error?: { code?: string } }).error?.code) }) });
    assert.ok(response.ok, `${name}: ${JSON.stringify(response)}`);
    return response.output as any;
  };
  const repo = { owner: target.owner, repository: target.repository };
  await t.test('repository and source', async () => {
    const r = await call('github.repositories.get', repo);
    const source = await call('github.repositories.source', repo);
    assert.equal(source.ref, r.defaultBranch);
  });
  await t.test('issue round trip', async () => {
    const issue = await call('github.issues.create', { ...repo, title: `AppPort sandbox ${runId}`, body: 'Created by the @appport/github sandbox suite.', marker: runId });
    created.push(`issue #${issue.number}`);
    assert.deepEqual(await call('github.issues.find', { ...repo, marker: runId }), { found: true, number: issue.number, url: issue.url });
    const comment = await call('github.issues.comment', { ...repo, issueNumber: issue.number, body: 'sandbox comment', marker: `${runId}-c` });
    assert.equal((await call('github.issues.comments.find', { ...repo, issueNumber: issue.number, marker: `${runId}-c` })).id, comment.id);
    assert.equal((await call('github.issues.update', { ...repo, issueNumber: issue.number, state: 'closed' })).state, 'closed');
  });
});

test.after(async () => {
  if (!selected || !results.length) return;
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'evidence', 'providers', 'github');
  await mkdir(dir, { recursive: true });
  const lines = [
    `# GitHub sandbox run ${runId}`,
    '',
    `- Provider: github ${githubProvider.version}, contract ${githubProvider.contract}`,
    `- Account: ${sandboxTarget().owner} (non-secret login); repository ${sandboxTarget().repository}`,
    `- Objects created (closed at the end): ${created.join(', ') || 'none'}`,
    '- Webhook delivery from GitHub: Not verified (no deployed endpoint).',
    '',
    '| Call | Result |',
    '|---|---|',
    ...results.map((r) => `| ${r.name} | ${r.ok ? 'ok' : `failed ${r.detail ?? ''}`} |`),
  ];
  await writeFile(path.join(dir, `${new Date().toISOString().slice(0, 10)}-${runId}.md`), lines.join('\n') + '\n');
});
