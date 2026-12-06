import test from 'node:test';
import assert from 'node:assert/strict';
import { providerConformance } from '@appport/testing/providers';
import { githubProvider } from '../src/index.js';
import { conformanceOptions } from '../src/testing/index.js';

test('conforms to appport.provider/2 (RFC 0001 §14 checks 1-5)', async () => {
  const report = await providerConformance(githubProvider, conformanceOptions());
  assert.deepEqual(report.failures, []);
  assert.deepEqual(report.ran, ['schemas', 'declarations', 'effect-order', 'raw-credential', 'webhooks']);
  // GitHub signs the body only: the stale-timestamp case does not apply, and says why.
  assert.deepEqual(report.skipped.map((skip) => skip.subject), ['stale timestamp']);
});
