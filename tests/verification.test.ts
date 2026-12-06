/**
 * Settling an unknown outcome: every consequential capability declares a state verification (a read-only probe the host
 * runs with the same connection) or an explicit `unverifiable` reason. These tests run each probe after a real unknown
 * outcome (GitHub applied the change, then the answer was lost) and after a change that never reached GitHub.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { lintIntegration } from '@appport/protocol';
import { githubProvider } from '../src/index.js';
import { host } from './helpers.js';

interface StateMethod { id: string; kind: 'state'; via: { capability: string; version: number; input: Record<string, unknown> }; expect: Array<{ at: string; equals?: unknown }> }

const options = (name: string) => githubProvider.capabilities.find((c) => c.options.name === name)!.options as { effect?: string; unverifiable?: string; integration?: { verify?: StateMethod[] } };
const pointer = (value: unknown, at: string) => at.split('/').slice(1).reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], value);
const resolve = (ref: unknown, input: unknown) => (ref && typeof ref === 'object' && '$input' in ref ? pointer(input, (ref as { $input: string }).$input) : ref);

/** What a host's verification does: plan the probe from the call's input, run it, compare (verified / contradicted / unplannable). */
async function verify(github: Awaited<ReturnType<typeof host>>, name: string, input: Record<string, unknown>) {
  const [method] = options(name).integration?.verify ?? [];
  assert.ok(method, `${name} declares a state verification`);
  const probeInput: Record<string, unknown> = {};
  for (const [field, ref] of Object.entries(method.via.input)) {
    const value = resolve(ref, input);
    if (value === undefined) return 'unplannable';
    probeInput[field] = value;
  }
  const output = await github.ok(method.via.capability, probeInput);
  return method.expect.every((e) => JSON.stringify(pointer(output, e.at)) === JSON.stringify(resolve(e.equals, input))) ? 'verified' : 'contradicted';
}

/** Calls `name` with GitHub applying the change and then failing (5xx): the caller sees an unknown outcome. */
async function unknownAfterApplying(github: Awaited<ReturnType<typeof host>>, name: string, input: Record<string, unknown>, method: string) {
  github.simulator.fail({ status: 502, method, afterApplying: true });
  const error = await github.fails(name, input);
  assert.equal(error.details?.reason, 'EFFECT_OUTCOME_UNKNOWN', name);
}

test('every consequential capability declares a state verification or an unverifiable reason; probes are observations', () => {
  const consequential = githubProvider.capabilities.filter((c) => c.options.effect === 'consequential').map((c) => c.options.name);
  assert.equal(consequential.length, 9);
  for (const name of consequential) {
    const o = options(name);
    assert.ok((o.integration?.verify?.length ?? 0) > 0 || o.unverifiable, name);
    for (const method of o.integration?.verify ?? []) assert.equal(options(method.via.capability).effect, 'observation');
  }
  assert.deepEqual(consequential.filter((name) => options(name).unverifiable), ['github.issues.update', 'github.pulls.update']);
});

test('the published manifest lints clean: no errors; the only warnings are the two updates without state verification', async () => {
  const github = await host();
  const issues = lintIntegration(github.application.manifest());
  assert.deepEqual(issues.filter((i) => i.level === 'error'), []);
  assert.deepEqual(issues.filter((i) => i.level === 'warning').map((i) => i.path).sort(), ['capabilities[github.issues.update@1].verify', 'capabilities[github.pulls.update@1].verify']);
});

test('issues.create: applied-then-lost is verified by its marker; never sent is contradicted; without a marker a person settles', async () => {
  const github = await host();
  const input = { owner: 'acme', repository: 'repo', title: 'maybe', marker: 'settle-1' };
  await unknownAfterApplying(github, 'github.issues.create', input, 'POST');
  assert.equal(await verify(github, 'github.issues.create', input), 'verified');

  github.simulator.fail({ status: 0, method: 'POST', network: true });
  const lost = { ...input, marker: 'settle-2' };
  assert.equal((await github.fails('github.issues.create', lost)).details?.reason, 'EFFECT_OUTCOME_UNKNOWN');
  assert.equal(await verify(github, 'github.issues.create', lost), 'contradicted');

  assert.equal(await verify(github, 'github.issues.create', { owner: 'acme', repository: 'repo', title: 'no marker' }), 'unplannable');
});

test('comments and reviews are verified by their markers', async () => {
  const github = await host();
  const issueComment = { owner: 'acme', repository: 'repo', issueNumber: 1, body: 'hi', marker: 'settle-comment' };
  await unknownAfterApplying(github, 'github.issues.comment', issueComment, 'POST');
  assert.equal(await verify(github, 'github.issues.comment', issueComment), 'verified');
  const prComment = { owner: 'acme', repository: 'repo', pullNumber: 2, body: 'hi', marker: 'settle-pr-comment' };
  await unknownAfterApplying(github, 'github.pulls.comment', prComment, 'POST');
  assert.equal(await verify(github, 'github.pulls.comment', prComment), 'verified');
  const review = { owner: 'acme', repository: 'repo', pullNumber: 2, event: 'COMMENT', body: 'notes', marker: 'settle-review' };
  await unknownAfterApplying(github, 'github.pulls.review', review, 'POST');
  assert.equal(await verify(github, 'github.pulls.review', review), 'verified');
  assert.equal(await verify(github, 'github.pulls.review', { ...review, marker: 'other-review' }), 'contradicted');
});

test('branches.create, pulls.create and pulls.merge are verified from their own input', async () => {
  const github = await host();
  const main = github.simulator.branch('acme', 'repo', 'main')!;
  const branch = { owner: 'acme', repository: 'repo', branch: 'settle', fromSha: main };
  await unknownAfterApplying(github, 'github.branches.create', branch, 'POST');
  assert.equal(await verify(github, 'github.branches.create', branch), 'verified');

  const pr = { owner: 'acme', repository: 'repo', title: 'Settle', head: 'settle', base: 'main' };
  assert.equal(await verify(github, 'github.pulls.create', pr), 'contradicted');
  await unknownAfterApplying(github, 'github.pulls.create', pr, 'POST');
  assert.equal(await verify(github, 'github.pulls.create', pr), 'verified');

  const merge = { owner: 'acme', repository: 'repo', pullNumber: 2 };
  assert.equal(await verify(github, 'github.pulls.merge', merge), 'contradicted');
  await unknownAfterApplying(github, 'github.pulls.merge', merge, 'PUT');
  assert.equal(await verify(github, 'github.pulls.merge', merge), 'verified');
});
