import { permissionAuthorizer } from '@appport/authorization';
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore, type ConnectionOwner } from '@appport/core';
import { createRequest, newRequestId } from '@appport/protocol';
import { githubProvider, GITHUB_PERMISSIONS } from '../src/index.js';
import { createGitHubSimulator, simulatorConnection, type GitHubSimulator } from '../src/testing/index.js';

export const ALL_PERMISSIONS = Object.values(GITHUB_PERMISSIONS);

export interface CallError {
  code: string;
  message: string;
  details?: { reason?: string; callId?: string; providerError?: { retryable?: boolean; retryAfterMs?: number; status?: number; outcome?: string; providerCode?: string }; [key: string]: unknown };
  retryable?: boolean;
}

/** An in-memory host running the GitHub provider against the simulator, as FeltKit would run it in-process. */
export async function host(options: { strategy?: 'apiKey' | 'oauth2'; owner?: ConnectionOwner; simulator?: GitHubSimulator; credential?: string } = {}) {
  const simulator = options.simulator ?? createGitHubSimulator();
  const connection = simulatorConnection(simulator, { ...(options.strategy ? { strategy: options.strategy } : {}), ...(options.owner ? { owner: options.owner } : {}), ...(options.credential ? { credential: options.credential } : {}) });
  const recorder = new MemoryExternalCallRecorder();
  const logs: string[] = [];
  const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
  const instance = await githubProvider.start({ name: 'github', config: undefined, credential: async () => null, log, signal: new AbortController().signal });
  const application = createApplication({
    application: { id: 'com.example.github-host', name: 'GitHub host', version: '1.0.0' },
    capabilities: instantiateProvider(githubProvider, instance, { name: 'github', recorder, connection: () => connection }),
    authorizer: permissionAuthorizer(),
    idempotency: new MemoryIdempotencyStore(),
  });
  async function call(name: string, input: unknown, opts: { permissions?: string[]; idempotencyKey?: string } = {}) {
    return application.handleRequest(
      { ...createRequest({ requestId: newRequestId(), capability: { name, version: 1 }, input: input as never }), ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}) },
      { session: { id: 'ses_test', applicationId: 'com.example.github-host', createdAt: new Date().toISOString(), principal: { id: 'ada', type: 'user' }, permissions: opts.permissions ?? ALL_PERMISSIONS } },
    );
  }
  /** The output of a call that must succeed. */
  async function ok<T = any>(name: string, input: unknown): Promise<T> {
    const response = await call(name, input);
    if (!response.ok) throw new Error(`${name} failed: ${JSON.stringify((response as { error?: unknown }).error)}`);
    return response.output as T;
  }
  /** The error of a call that must fail. */
  async function fails(name: string, input: unknown, opts: { permissions?: string[] } = {}): Promise<CallError> {
    const response = await call(name, input, opts);
    if (response.ok) throw new Error(`${name} succeeded; expected a failure`);
    return (response as unknown as { error: CallError }).error;
  }
  return { simulator, connection, recorder, application, call, ok, fails, logs };
}

/** The (method, path?query) of every request the connection sent since `from`. */
export function sent(connection: { requests: Array<{ method?: string; url: string }> }, from = 0): string[] {
  return connection.requests.slice(from).map((request) => {
    const url = new URL(request.url);
    return `${request.method ?? 'GET'} ${url.pathname}${url.search}`;
  });
}
