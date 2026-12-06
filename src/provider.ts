/**
 * `@appport/github`: GitHub as an AppPort provider (contract `appport.provider/2`, RFC 0001).
 *
 * The host owns connections, credential custody, OAuth, authorization, call records and webhook intake; this package
 * declares how a GitHub account is connected, what it can do (typed capabilities), and how GitHub's webhooks are
 * verified and normalized. It keeps no state, reads no environment variable and never sees a token: every request
 * goes through `context.connection.fetch`, which the host performs with the credential attached.
 */
import { defineProvider, PROVIDER_CONTRACT_V2, type ApiKeyStrategy, type OAuth2Strategy } from '@appport/core';
import { capabilities } from './operations.js';
import { webhooks } from './webhooks.js';

export const GITHUB_PROVIDER_VERSION = '2.0.0';

/** A personal access token (classic `ghp_` or fine-grained `github_pat_`), sent as `Authorization: Bearer`. */
export const personalAccessToken: ApiKeyStrategy = Object.freeze({
  kind: 'apiKey',
  label: 'GitHub personal access token',
  header: 'authorization',
  scheme: 'Bearer',
  prefix: /^(?:ghp_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})$/,
});

/**
 * A GitHub OAuth app, run by the host. GitHub supports PKCE for OAuth apps with `S256` only (`plain` is refused), and
 * still requires the client secret at the token endpoint, posted as a form parameter (`client_secret_post`). GitHub's
 * token endpoint answers form-encoded unless the request sends `Accept: application/json`. GitHub has no RFC 7009
 * revocation endpoint (revocation is `DELETE /applications/{client_id}/grant` with the client credentials), so no
 * `revokeUrl` is declared. Tokens do not expire unless the app opts into expiring user tokens (then with a refresh token).
 */
export const oauthApp: OAuth2Strategy = Object.freeze({
  kind: 'oauth2',
  label: 'GitHub OAuth app',
  authorizeUrl: 'https://github.com/login/oauth/authorize',
  tokenUrl: 'https://github.com/login/oauth/access_token',
  scopes: Object.freeze(['repo', 'read:org']),
  pkce: true,
  clientAuthentication: 'client_secret_post',
});

export const githubProvider = defineProvider<undefined, Record<string, never>>({
  id: 'github',
  version: GITHUB_PROVIDER_VERSION,
  contract: PROVIDER_CONTRACT_V2,
  description: 'GitHub repositories, branches, commits, issues and pull requests, and GitHub webhooks.',
  display: { name: 'GitHub', icon: 'github.svg', docs: 'https://docs.github.com/en/rest', category: 'developer-tools' },
  connections: { owners: ['application', 'person'], strategies: [personalAccessToken, oauthApp] },
  capabilities,
  webhooks,
  async start() {
    return { runtime: {}, health: () => ({ state: 'ready' as const }) };
  },
});
