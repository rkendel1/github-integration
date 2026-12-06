/**
 * `@appport/github/testing`: test-only helpers. Never import this from production code.
 *
 * - `createGitHubSimulator`: a deterministic in-memory GitHub REST API (paths, errors, `Link` pagination, rate limits).
 * - `simulatorConnection`: a recording connection to it, as a host would give a handler.
 * - `signedWebhook`: the headers GitHub sends with a delivery, signed with a secret.
 * - `conformanceOptions`: sample inputs and webhook fixtures for `providerConformance` (`@appport/testing/providers`).
 */
export { createGitHubSimulator, simulatorConnection, signedWebhook, SIMULATOR_TOKEN } from './simulator.js';
export type { GitHubSimulator, SimulatedFailure } from './simulator.js';
export { conformanceOptions, conformanceSamples } from './fixtures.js';
