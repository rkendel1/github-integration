/**
 * The only way the GitHub sandbox suite reaches GitHub (docs/integrations/PROVIDER-TEST-CREDENTIALS.md). Every check
 * runs here, in the connection, so it holds however the suite is started (with or without the
 * `APPPORT_PROVIDER_SANDBOX=github` selection flag, or by importing this module directly):
 *
 * 1. No real token in this process. The process sends `SANDBOX_PLACEHOLDER`; the sandbox environment's network proxy
 *    replaces it with the sandbox credential on requests to api.github.com. Any other value, and anything token-shaped,
 *    is refused before a request is made.
 * 2. The credential must be marked sandbox. GitHub tokens carry no test/live mark, so the mark is the account: before
 *    any other request the guard asks GitHub who the token belongs to (`GET /user`), and refuses unless the login is a
 *    dedicated sandbox account (`appport-sandbox…`) and equals the configured `APPPORT_GITHUB_SANDBOX_OWNER`.
 * 3. Writes stay in the sandbox repository: only `https://api.github.com`, and a change only under
 *    `/repos/<sandbox owner>/<sandbox repository>/`, whose name must also start with `appport-sandbox`.
 */
import { personalAccessToken } from '../../src/index.js';
import type { ProviderConnection, ProviderHttpRequest, ProviderHttpResponse } from '@appport/core';

export const SANDBOX_PLACEHOLDER = 'appport-sandbox-placeholder';
export const SANDBOX_NAME = /^appport-sandbox(?:-[a-z0-9]+)*$/;
const TOKEN_SHAPED = /gh[pousr]_|github_pat_|^[0-9a-f]{40}$/;

export class SandboxRefusal extends Error {
  constructor(message: string) {
    super(`GitHub sandbox suite refused: ${message}`);
    this.name = 'SandboxRefusal';
  }
}

export function sandboxSelected(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.APPPORT_PROVIDER_SANDBOX === 'github';
}

export interface SandboxTarget {
  readonly owner: string;
  readonly repository: string;
}

/** The sandbox account and repository from the environment (non-secret names), checked. */
export function sandboxTarget(env: Readonly<Record<string, string | undefined>> = process.env): SandboxTarget {
  const owner = env.APPPORT_GITHUB_SANDBOX_OWNER;
  const repository = env.APPPORT_GITHUB_SANDBOX_REPOSITORY ?? 'appport-sandbox';
  if (!owner || !SANDBOX_NAME.test(owner)) throw new SandboxRefusal('APPPORT_GITHUB_SANDBOX_OWNER must name a dedicated sandbox account (appport-sandbox…).');
  if (!SANDBOX_NAME.test(repository)) throw new SandboxRefusal('APPPORT_GITHUB_SANDBOX_REPOSITORY must name a sandbox repository (appport-sandbox…).');
  return { owner, repository };
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal }) => Promise<ProviderHttpResponse>;

/**
 * A connection for the sandbox suite. `credential` exists only so the refusal can be tested: the suite never passes
 * one. `fetch` defaults to the global fetch (through the environment's proxy).
 */
export function sandboxConnection(options: { env?: Readonly<Record<string, string | undefined>>; credential?: string; fetch?: Fetch } = {}): ProviderConnection & { readonly account: () => string | undefined } {
  const credential = options.credential ?? SANDBOX_PLACEHOLDER;
  if (credential !== SANDBOX_PLACEHOLDER) {
    throw new SandboxRefusal(TOKEN_SHAPED.test(credential) ? 'a real GitHub token is in this process; sandbox credentials are injected by the network proxy only.' : 'only the sandbox placeholder may be sent; the proxy supplies the credential.');
  }
  const target = sandboxTarget(options.env);
  const send: Fetch = options.fetch ?? ((url, init) => fetch(url, init as RequestInit));
  let checked: Promise<string> | undefined;
  let login: string | undefined;
  const raw = (request: ProviderHttpRequest) =>
    send(request.url, { method: request.method ?? 'GET', headers: { ...(request.headers ?? {}), authorization: `Bearer ${credential}` }, ...(request.body !== undefined ? { body: request.body } : {}), ...(request.signal ? { signal: request.signal } : {}) });
  const checkAccount = () =>
    (checked ??= (async () => {
      const response = await raw({ url: 'https://api.github.com/user', headers: { accept: 'application/vnd.github+json', 'user-agent': 'appport-github-sandbox' } });
      if (!response.ok) throw new SandboxRefusal(`GET /user answered ${response.status}; the sandbox credential is missing or invalid.`);
      const user = (await response.json()) as { login?: unknown };
      const name = typeof user.login === 'string' ? user.login : '';
      if (!SANDBOX_NAME.test(name)) throw new SandboxRefusal(`the credential belongs to "${name}", which is not a sandbox account.`);
      if (name.toLowerCase() !== target.owner.toLowerCase()) throw new SandboxRefusal(`the credential belongs to "${name}", not the configured sandbox owner "${target.owner}".`);
      return (login = name);
    })());
  return {
    id: 'github-sandbox',
    owner: 'application',
    strategy: 'apiKey',
    account: () => login,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.origin !== 'https://api.github.com') throw new SandboxRefusal(`requests go to api.github.com only, not ${url.origin}.`);
      const method = (request.method ?? 'GET').toUpperCase();
      const prefix = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}/`.toLowerCase();
      if (method !== 'GET' && !(url.pathname.toLowerCase() + '/').startsWith(prefix)) throw new SandboxRefusal(`${method} ${url.pathname} is outside the sandbox repository.`);
      await checkAccount();
      return raw(request);
    },
    async secret() {
      throw new SandboxRefusal(`strategy ${personalAccessToken.kind} has no raw credential.`);
    },
  };
}
