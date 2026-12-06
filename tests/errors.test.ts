import test from 'node:test';
import assert from 'node:assert/strict';
import { isProviderError } from '@appport/core';
import { githubError, retryAfterMs } from '../src/client.js';
import { host } from './helpers.js';

const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name.toLowerCase()] ?? null });
const NOW = Date.parse('2026-12-06T12:00:00Z');

test('rate limits: primary (x-ratelimit-remaining: 0) waits until x-ratelimit-reset', () => {
  const error = githubError(403, headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 90) }), { message: 'API rate limit exceeded for user ID 1.' }, true, NOW);
  assert.ok(isProviderError(error));
  assert.deepEqual([error.code, error.status, error.providerCode, error.retryable, error.outcome, error.retryAfterMs], ['RATE_LIMITED', 403, 'primary_rate_limit', true, 'failed', 90_000]);
  assert.equal(githubError(429, headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 5) }), undefined, true, NOW).retryAfterMs, 5000);
});

test('rate limits: secondary uses retry-after, or one minute when GitHub sends none', () => {
  const withHeader = githubError(429, headers({ 'retry-after': '30' }), { message: 'You have exceeded a secondary rate limit.' }, false, NOW);
  assert.deepEqual([withHeader.code, withHeader.providerCode, withHeader.retryable, withHeader.outcome, withHeader.retryAfterMs], ['RATE_LIMITED', 'secondary_rate_limit', true, 'failed', 30_000]);
  const bare = githubError(403, headers({}), { message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }, false, NOW);
  assert.deepEqual([bare.code, bare.retryAfterMs], ['RATE_LIMITED', 60_000]);
  assert.equal(retryAfterMs(headers({ 'retry-after': '2' }), NOW), 2000);
  assert.equal(retryAfterMs(headers({ 'x-ratelimit-reset': '1' }), NOW), undefined, 'a reset time alone is not a rate limit');
});

test('other errors map to AppPort codes; a change that may have been applied is unknown, never retryable', () => {
  const map = (status: number, safe = true, body?: object) => {
    const error = githubError(status, headers({}), body as never, safe, NOW);
    return [error.code, error.retryable, error.outcome];
  };
  assert.deepEqual(map(401), ['UNAUTHORIZED', false, 'failed']);
  assert.deepEqual(map(403, true, { message: 'Resource not accessible by integration' }), ['FORBIDDEN', false, 'failed']);
  assert.deepEqual(map(404), ['NOT_FOUND', false, 'failed']);
  assert.deepEqual(map(405, false), ['CONFLICT', false, 'failed']);
  assert.deepEqual(map(409, false), ['CONFLICT', false, 'failed']);
  assert.deepEqual(map(422, false, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] }), ['INVALID_INPUT', false, 'failed']);
  assert.equal(githubError(422, headers({}), { errors: [{ code: 'already_exists' }] }, false, NOW).providerCode, 'already_exists');
  assert.deepEqual(map(502, true), ['INTERNAL_ERROR', true, 'failed']);
  assert.deepEqual(map(502, false), ['INTERNAL_ERROR', false, 'unknown']);
  assert.deepEqual(map(418), ['INTERNAL_ERROR', false, 'failed']);
});

test('through a host: a rate-limited read fails before anything starts, with retryAfterMs for the host to schedule', async () => {
  const github = await host();
  github.simulator.fail({ status: 403, method: 'GET', headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 60) }, message: 'API rate limit exceeded' });
  const error = await github.fails('github.repositories.get', { owner: 'acme', repository: 'repo' });
  assert.equal(error.code, 'RATE_LIMITED');
  assert.equal(error.retryable, true);
  const after = error.details?.providerError?.retryAfterMs;
  assert.ok(typeof after === 'number' && after > 50_000 && after <= 61_000, `retryAfterMs ${after}`);
  assert.equal(github.recorder.calls.size, 0);
});

test('through a host: a rate-limited change is a known failure (GitHub refused it before acting)', async () => {
  const github = await host();
  github.simulator.fail({ status: 429, method: 'POST', headers: { 'retry-after': '12' }, message: 'You have exceeded a secondary rate limit' });
  const error = await github.fails('github.issues.create', { owner: 'acme', repository: 'repo', title: 'x' });
  assert.equal(error.code, 'RATE_LIMITED');
  assert.equal(error.details?.providerError?.retryAfterMs, 12_000);
  const [call] = [...github.recorder.calls.values()];
  assert.equal(call?.outcome, 'failed');
  assert.equal(github.simulator.issue('acme', 'repo', 3), undefined);
});

test('through a host: a 5xx or a dropped connection after a change was sent is EFFECT_OUTCOME_UNKNOWN, recorded, not retryable', async () => {
  for (const failure of [{ status: 502, method: 'POST', afterApplying: true }, { status: 0, method: 'POST', network: true }]) {
    const github = await host();
    github.simulator.fail(failure);
    const error = await github.fails('github.issues.create', { owner: 'acme', repository: 'repo', title: 'maybe', marker: 'maybe-created' });
    assert.equal(error.code, 'CONFLICT');
    assert.equal(error.details?.reason, 'EFFECT_OUTCOME_UNKNOWN');
    assert.equal(error.details?.providerError?.retryable, false);
    const [call] = [...github.recorder.calls.values()];
    assert.equal(call?.outcome, 'unknown');
    assert.equal(call?.id, error.details?.callId);
  }
});

test('through a host: a 5xx on a read is a retryable failure, and a dropped connection on a read too', async () => {
  const github = await host();
  github.simulator.fail({ status: 503, method: 'GET' }, { status: 0, method: 'GET', network: true });
  for (let i = 0; i < 2; i += 1) {
    const error = await github.fails('github.issues.get', { owner: 'acme', repository: 'repo', issueNumber: 1 });
    assert.equal(error.code, 'INTERNAL_ERROR');
    assert.equal(error.retryable, true);
  }
});

test('repository source: not-found repository and ref are distinct NOT_FOUND failures', async () => {
  const github = await host();
  const repo = await github.fails('github.repositories.source', { owner: 'acme', repository: 'missing' });
  assert.deepEqual([repo.code, repo.details?.providerError?.providerCode], ['NOT_FOUND', 'repository_not_found']);
  const ref = await github.fails('github.repositories.source', { owner: 'acme', repository: 'repo', ref: 'missing-ref' });
  assert.deepEqual([ref.code, ref.details?.providerError?.providerCode], ['NOT_FOUND', 'ref_not_found']);
});
