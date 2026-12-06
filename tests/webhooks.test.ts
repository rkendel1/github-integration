import test from 'node:test';
import assert from 'node:assert/strict';
import { isWebhookRefusal, type ProviderWebhookEvent } from '@appport/core';
import { toSchema } from '@appport/schema';
import { githubEvents, githubProvider } from '../src/index.js';
import { signedWebhook } from '../src/testing/index.js';

const webhooks = githubProvider.webhooks!;
const NOW = new Date('2026-12-06T12:00:00Z');
const SECRETS = ['current-secret', 'previous-secret'];
const enc = (text: string) => new TextEncoder().encode(text);
const issueBody = JSON.stringify({ action: 'opened', issue: { number: 7, title: 'Hello', state: 'open' }, repository: { full_name: 'acme/repo' }, sender: { login: 'ada' } });
const verify = (body: string, headers: Record<string, string>, secrets = SECRETS) => webhooks.verify(enc(body), headers, secrets, NOW);

test('a delivery signed with the current secret verifies to the delivery id, the event, and the parsed payload', async () => {
  const event = await verify(issueBody, signedWebhook(issueBody, 'current-secret', { delivery: 'delivery-1' }));
  assert.ok(!isWebhookRefusal(event));
  assert.deepEqual(event, { id: 'delivery-1', type: 'issues', occurredAt: NOW.toISOString(), payload: JSON.parse(issueBody) });
});

test('rotation: a delivery signed with the previous secret is accepted; one signed with neither is refused', async () => {
  assert.ok(!isWebhookRefusal(await verify(issueBody, signedWebhook(issueBody, 'previous-secret'))));
  const refused = await verify(issueBody, signedWebhook(issueBody, 'current-secret'), ['rotated-away']);
  assert.ok(isWebhookRefusal(refused));
  assert.equal(refused.reason, 'bad_signature');
  const none = await verify(issueBody, signedWebhook(issueBody, 'current-secret'), []);
  assert.ok(isWebhookRefusal(none) && none.reason === 'bad_signature');
});

test('bad: a wrong signature, a tampered body, a malformed header', async () => {
  const headers = signedWebhook(issueBody, 'current-secret');
  const tampered = await verify(issueBody.replace('Hello', 'Hellp'), headers);
  assert.ok(isWebhookRefusal(tampered) && tampered.reason === 'bad_signature');
  const wrong = await verify(issueBody, signedWebhook(issueBody, 'attacker'));
  assert.ok(isWebhookRefusal(wrong) && wrong.reason === 'bad_signature');
  for (const signature of ['sha1=abc', 'sha256=bad', `sha256=${'0'.repeat(63)}`, '']) {
    const answer = await verify(issueBody, { ...headers, 'x-hub-signature-256': signature });
    assert.ok(isWebhookRefusal(answer), signature);
    assert.equal(answer.reason, signature ? 'malformed' : 'missing_header');
  }
});

test('missing: the signature, the delivery id or the event name', async () => {
  for (const header of ['x-hub-signature-256', 'x-github-delivery', 'x-github-event']) {
    const headers = signedWebhook(issueBody, 'current-secret');
    delete headers[header];
    const answer = await verify(issueBody, headers);
    assert.ok(isWebhookRefusal(answer) && answer.reason === 'missing_header', header);
    assert.match(answer.message, new RegExp(header));
  }
});

test('a validly signed body that is not a JSON object is malformed', async () => {
  for (const body of ['[]', 'not json', '"string"']) {
    const answer = await verify(body, signedWebhook(body, 'current-secret'));
    assert.ok(isWebhookRefusal(answer) && answer.reason === 'malformed', body);
  }
});

test('the package keeps no delivery store: the same delivery verifies again, to the same id (the host dedupes on it)', async () => {
  const headers = signedWebhook(issueBody, 'current-secret', { delivery: 'same' });
  const first = (await verify(issueBody, headers)) as ProviderWebhookEvent;
  const second = (await verify(issueBody, headers)) as ProviderWebhookEvent;
  assert.equal(first.id, 'same');
  assert.deepEqual(second, first);
});

const samples: Record<string, unknown> = {
  push: { ref: 'refs/heads/main', before: 'a', after: 'b', commits: [{}, {}], repository: { full_name: 'acme/repo' }, sender: { login: 'ada' } },
  pull_request: { action: 'closed', number: 3, pull_request: { number: 3, title: 'T', state: 'closed', merged: true }, repository: { full_name: 'acme/repo' } },
  issues: JSON.parse(issueBody),
  issue_comment: { action: 'created', issue: { number: 2, pull_request: { url: 'x' } }, comment: { id: 99 }, repository: { full_name: 'acme/repo' } },
  installation: { action: 'created', installation: { id: 5, account: { login: 'acme' } } },
  installation_repositories: { action: 'added', installation: { id: 5 }, repositories_added: [{ full_name: 'acme/new' }], repositories_removed: [] },
  ping: { zen: 'Keep it logically awesome.', hook_id: 12 },
  workflow_run: { action: 'completed' },
};

test('normalize: each event becomes github.<event> with data matching its declared schema', async () => {
  const expected: Record<string, unknown> = {
    push: { ref: 'refs/heads/main', before: 'a', after: 'b', commits: 2, repository: 'acme/repo', sender: 'ada' },
    pull_request: { action: 'closed', number: 3, title: 'T', state: 'closed', merged: true, repository: 'acme/repo' },
    issues: { action: 'opened', number: 7, title: 'Hello', state: 'open', repository: 'acme/repo', sender: 'ada' },
    issue_comment: { action: 'created', issueNumber: 2, commentId: 99, pullRequest: true, repository: 'acme/repo' },
    installation: { action: 'created', installationId: 5, account: 'acme' },
    installation_repositories: { action: 'added', installationId: 5, added: ['acme/new'], removed: [] },
    ping: { hookId: 12, zen: 'Keep it logically awesome.' },
    workflow_run: { event: 'workflow_run', action: 'completed' },
  };
  for (const [event, payload] of Object.entries(samples)) {
    const body = JSON.stringify(payload);
    const verified = (await verify(body, signedWebhook(body, 'current-secret', { event }))) as ProviderWebhookEvent;
    const normalized = webhooks.normalize!(verified);
    const name = event in githubEvents ? event : 'unsupported';
    assert.equal(normalized.type, `github.${name}`);
    assert.deepEqual(normalized.data, expected[event], event);
    const validation = toSchema(githubEvents[name as keyof typeof githubEvents] as never).validate(normalized.data);
    assert.ok(validation.ok, `${event}: ${JSON.stringify(validation)}`);
  }
});

test('normalize reads untrusted payloads defensively: wrong types never throw and still match the schema', () => {
  for (const type of Object.keys(samples)) {
    const normalized = webhooks.normalize!({ id: 'x', type, occurredAt: NOW.toISOString(), payload: { action: 7, issue: 'nope', pull_request: [], repository: { full_name: 3 }, commits: 'many' } });
    const name = normalized.type.slice('github.'.length) as keyof typeof githubEvents;
    assert.ok(toSchema(githubEvents[name] as never).validate(normalized.data).ok, type);
  }
});
