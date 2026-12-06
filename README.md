# @appport/github

GitHub as an AppPort provider: contract `appport.provider/2` (RFC 0001, rkendel1/appport-services
`docs/rfcs/0001-provider-service-contract.md`). Version 2.0.0 is a breaking rewrite of 1.x; see [MIGRATION.md](MIGRATION.md).

The host (FeltKit today) owns connections, credential custody, OAuth, authorization decisions, call records and
webhook intake. This package only declares:

- **how a GitHub account is connected**: a personal access token or a GitHub OAuth app;
- **what GitHub can do**: 26 typed capabilities, `github.<group>.<operation>`;
- **how GitHub webhooks are verified and normalized**.

It keeps no state, reads no environment variable and never sees a token. Every request goes through
`context.connection.fetch`, and the host attaches the credential to it.

## Install and use

```sh
npm install @appport/github @appport/core @appport/schema
```

```ts
// A FeltKit application declares the provider; the host loads it, connects accounts and authorizes every call.
feltkit({ providers: { github: { module: '@appport/github' } } });

// Any consumer (application code, /appport, MCP, EVE) calls capabilities by name through the host's registry:
await ctx.integrations.invoke('github.issues.create', { owner: 'acme', repository: 'app', title: 'Bug', marker: 'bug:1234' });
```

The default export is the provider definition (`githubProvider`). Consumers depend on capability names and schemas,
never on this package's internals. The public surface is exactly `githubProvider` (default), `GITHUB_PROVIDER_VERSION`,
`personalAccessToken`, `oauthApp`, `capabilityNames`, `GITHUB_PERMISSIONS`, `githubEvents` and the output types. A test
enforces this.

## Connections

| Strategy | Declaration | Notes |
|---|---|---|
| `apiKey` | Personal access token (classic `ghp_` or fine-grained `github_pat_`), `Authorization: Bearer` | The host stores it; the provider never reads it |
| `oauth2` | `https://github.com/login/oauth/authorize`, `https://github.com/login/oauth/access_token`, scopes `repo read:org`, `pkce: true`, `client_secret_post` | GitHub supports PKCE for OAuth apps with `S256` only (`plain` is refused). The client secret is still required at the token endpoint. The token endpoint answers form-encoded unless the request sends `Accept: application/json`. GitHub has no RFC 7009 revocation endpoint, so no `revokeUrl` is declared |

Owners: `application` and `person`. A GitHub App strategy (installation tokens minted from the app's private key) is
**not declared** in 2.0.0. It is a planned follow-up; see MIGRATION.md.

## Capabilities

Every list operation follows the core cursor convention: input `{ ...filters, cursor?, limit? }` (`limit` is GitHub's
`per_page`, 1 to 100), and output `{ items, next? }`. GitHub's `Link` header becomes the opaque `next`. A cursor holds
only GitHub's query parameters, never a URL, and only the capability that issued it accepts it back.

| Capability | Effect | Permission (`authorization` and `authority`) | Verification of an unknown outcome |
|---|---|---|---|
| `github.organizations.list` / `.get` | observation | `github.organizations.read` | |
| `github.repositories.list` / `.get` / `.source` | observation | `github.repositories.read` | |
| `github.branches.list` / `.get`, `github.commits.list` / `.get` | observation | `github.repositories.read` | |
| `github.branches.create` | consequential | `github.branches.write` | `github.branches.get`: `sha` equals `fromSha` |
| `github.issues.list` / `.get` | observation | `github.issues.read` | |
| `github.issues.find`, `github.issues.comments.find` | observation (probes) | `github.issues.read` | |
| `github.issues.create` | consequential | `github.issues.write` | `github.issues.find` by `marker` |
| `github.issues.update` | consequential | `github.issues.write` | unverifiable (stated reason) |
| `github.issues.comment` | consequential | `github.issues.write` | `github.issues.comments.find` by `marker` |
| `github.pulls.list` / `.get`, `github.pulls.find`, `github.pulls.reviews.find` | observation | `github.pulls.read` | |
| `github.pulls.create` | consequential | `github.pulls.write` | `github.pulls.find` by head and base (one open PR per pair) |
| `github.pulls.update` | consequential | `github.pulls.write` | unverifiable (stated reason) |
| `github.pulls.comment` | consequential | `github.pulls.write` | `github.issues.comments.find` by `marker` |
| `github.pulls.review` | consequential | `github.pulls.review` | `github.pulls.reviews.find` by `marker` |
| `github.pulls.merge` | consequential | `github.pulls.merge` | `github.pulls.get`: `merged` is true |

**Idempotency.** GitHub's REST API honors no idempotency key. Every consequential capability declares
`idempotency: { required: false }` (published as `unsupported`). A host therefore never re-sends a call whose outcome is
unknown. It settles the call by running the declared state verification, a read-only probe with the same connection.

**Markers.** A creation that its own input cannot identify takes an optional `marker`. The marker is a client-chosen
string, 8 to 128 characters of `[A-Za-z0-9._:-]`. It is written into the body as `<!-- appport:marker <marker> -->`,
and the probe finds it there. Without a marker, the probe cannot be planned and a person settles the call. A probe
that cannot finish its scan answers `github.SCAN_INCOMPLETE`, never "not found".

## Errors and rate limits

Errors are `ProviderError`s from `@appport/core`:

- **Rate limits.** `403` or `429` with `x-ratelimit-remaining: 0`, a `retry-after`, or GitHub's secondary-rate-limit
  message becomes `RATE_LIMITED`, `retryable: true`, `outcome: failed`. `retryAfterMs` comes from `retry-after`, else
  from `x-ratelimit-reset`, else 60 s for a secondary limit (GitHub's guidance). The host schedules the retry.
- **Client errors.** `401` → `UNAUTHORIZED`, `403` → `FORBIDDEN`, `404` → `NOT_FOUND`, `405`/`409` → `CONFLICT`,
  `400`/`422` → `INVALID_INPUT` (`providerCode` is GitHub's first error code, e.g. `already_exists`).
- **Server and network errors.** A `5xx` or a dropped connection on a read is `INTERNAL_ERROR`, retryable. On a change it
  is `outcome: unknown`, which the host answers as `EFFECT_OUTCOME_UNKNOWN`; it is never retryable.
- **Messages.** These are GitHub's own `message`, truncated, with anything token-shaped redacted.

## Webhooks

`webhooks.verify(raw, headers, secrets, now)` checks `X-Hub-Signature-256`, an HMAC-SHA256 of the body. It tries every
currently valid secret, so a secret can be rotated without downtime, and compares in constant time. It needs
`X-GitHub-Delivery` (the event id the host dedupes on) and `X-GitHub-Event`, and the body must be a JSON object.

Refusals are `missing_header`, `bad_signature` or `malformed`. GitHub's signature covers no timestamp, so there is no
`stale_timestamp` refusal: replay protection is the host's dedupe on the delivery id (AppPort Services inbound). The
package keeps no delivery store.

`normalize` maps events to `github.push`, `github.pull_request`, `github.issues`, `github.issue_comment`,
`github.installation`, `github.installation_repositories` and `github.ping`, and every other event to
`github.unsupported`. The data shapes are declared in `githubEvents`.

## Testing

`@appport/github/testing` exports a deterministic GitHub REST simulator (`createGitHubSimulator`) and a recording
connection to it (`simulatorConnection`). It also exports `signedWebhook` and `conformanceOptions()` for
`providerConformance` from `@appport/testing/providers`.

```sh
npm install && npm test      # Node >= 22; no network beyond the npm registry, no credentials
```

The opt-in sandbox suite (`npm run test:sandbox`) runs only with `APPPORT_PROVIDER_SANDBOX=github` in the sandbox
environment, which injects the credential at the network boundary (see `tests/sandbox/guard.ts`). It refuses a real
token in the process, an account that is not a dedicated `appport-sandbox…` account, and any write outside the sandbox
repository, however it is invoked.

### Unpublished platform packages (temporary)

Until `@appport/core` 1.14.0, `@appport/testing` 1.7.0 and `@appport/server` 1.5.1 are published, the dev dependencies
take them from `vendor/appport/*.tgz`, pinned by `package-lock.json` integrity hashes. `overrides` keeps a single copy
of core. This is the only mechanism, and [vendor/appport/README.md](vendor/appport/README.md) says how to replace it.
Runtime consumers are unaffected: the published package has only the `@appport/core` and `@appport/schema` peers.
