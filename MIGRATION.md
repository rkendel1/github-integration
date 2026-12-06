# Migrating from @appport/github 1.x to 2.0.0

2.0.0 turns the package from a standalone stack into an AppPort provider (`appport.provider/2`). The host now does
what 1.x did itself. Nothing from 1.x's public API remains, and no deprecated shim is kept.

## What moved to the host

| 1.x (in this package) | 2.0.0 |
|---|---|
| Its own FeltDB (`GitHubConnection`, `GitHubInstallation`, `GitHubRepository`, `GitHubOperation`, `GitHubEvidence`, `GitHubWebhookEvent` collections, `feltdb.flow`) | **Removed.** Connections live in the host's custody (FeltKit connections). Call records are the host's single external-call record, written by `effect.begin()` before each change. Webhook deliveries are kept by AppPort Services inbound |
| Its own `@authboundry/core` client (`createAuthBoundry`, a boolean `authorize(capability)` per call) | **Removed.** The host authorizes every call: `authorization` for application callers, and `authority` decided by AuthBoundry for a person's connection |
| `upsertConnection` / `getConnection`, `credentialReference`, `authMechanism: public / personal_access_token / oauth_token / github_app` | **Removed.** Declared as `connections.strategies` (`apiKey` PAT, `oauth2` OAuth app). The host runs connect, OAuth and storage. Public (credential-free) access is not offered; see below |
| `resolveGitHubToken` and the `GITHUB_TOKEN` environment fallback | **Removed.** The token never enters the package: every request goes through `context.connection.fetch`, and the host attaches the credential |
| `resolveWebhookSecret` and the `GITHUB_WEBHOOK_SECRET` fallback; `webhooks.handle(connectionId, rawBody, headers)` with its own dedupe store | **Replaced** by `webhooks.verify(raw, headers, secrets, now)` (several secrets, for rotation) and `normalize`. The host stores secrets, dedupes on `X-GitHub-Delivery` and keeps deliveries |
| `githubAppPortManifest` (generic `record<string>` schemas for every capability), `appBoundryContract`, `ui()` / `AppPort/ui/1` manifest, `parseGitHubCapabilityDeclaration` (`use github` DSL), `src/server.ts` | **Removed.** The provider definition is the manifest: real schemas, effects, idempotency and verification. The host renders the connections UI from `display` and `connections` |
| Octokit (`@octokit/rest`) | **Removed.** A small client over `connection.fetch`. A `ProviderHttpResponse` guarantees only `status`, `ok`, `headers.get`, `text` and `json`, while Octokit iterates headers and reads the body stream |
| Dependencies: `@appport/sdk` 1.1.22, `@appport/services` 0.4.6, `@appport/appboundry`, `@authboundry/core`, `@feltdb/core` 0.11.9, `@octokit/rest` | **Peers only:** `@appport/core ^1.14.0`, `@appport/schema ^1.2.2` |

## Calling operations

1.x had methods on an integration object. 2.0.0 has capabilities, called through the host:

```ts
// 1.x
await github.pullRequests.merge({ connectionId, owner, repository, pullNumber, method: 'squash' }, { applicationId });
// 2.0.0: the host selects the connection (the application's, or the acting person's)
await ctx.integrations.invoke('github.pulls.merge', { owner, repository, pullNumber, method: 'squash' });
```

| 1.x method (operation name) | 2.0.0 capability |
|---|---|
| `organizations.list` / `.get` (`github.organization.read`) | `github.organizations.list` / `.get` |
| `repositories.list` / `.get` / `.source` (`github.repository.read`) | `github.repositories.list` / `.get` / `.source` |
| `branches.list` / `.get` (`github.branch.read`), `.create` (`github.branch.create`) | `github.branches.list` / `.get` / `.create` |
| `commits.list` / `.get` (`github.commit.read`) | `github.commits.list` / `.get` |
| `issues.list` / `.get` / `.create` / `.update` / `.comment` | `github.issues.list` / `.get` / `.create` / `.update` / `.comment` |
| `pullRequests.list` / `.get` / `.create` / `.update` / `.comment` / `.review` / `.merge` | `github.pulls.list` / `.get` / `.create` / `.update` / `.comment` / `.review` / `.merge` |
| (none) | probes: `github.issues.find`, `github.issues.comments.find`, `github.pulls.find`, `github.pulls.reviews.find` |

Names changed because AppPort capability names allow only `[a-z0-9]` segments (no `_`), so `pull_request` became
`pulls` (GitHub's own path), and because one name now means one input and output schema. 1.x's `*.read` name covered
several shapes.

**Inputs** are as in 1.x, without `connectionId`. **Outputs** keep 1.x's field names, with these exceptions:

- `state` is `open` or `closed`;
- comments gain `url`;
- **list operations answer `{ items, next? }`** (1.x answered an array of GitHub's first page). Pass `next` back as
  `cursor` for the next page, and use `limit` (1 to 100) for the page size.

## Errors

`GitHubCapabilityError` (`INVALID_INPUT`, `REPOSITORY_NOT_FOUND`, `REF_NOT_FOUND`, `AUTHENTICATION_UNAVAILABLE`,
`PROVIDER_FAILURE`), `AuthenticationRequiredError`, `AuthorizationRequiredError` and `InvalidWebhookPayloadError` are
replaced by AppPort errors:

| 1.x | 2.0.0 |
|---|---|
| `INVALID_INPUT` | `INVALID_INPUT` (schema validation, or a Git ref name check before any request) |
| `REPOSITORY_NOT_FOUND` / `REF_NOT_FOUND` | `NOT_FOUND` with `details.providerError.providerCode` `repository_not_found` / `ref_not_found` |
| `AUTHENTICATION_UNAVAILABLE` | `UNAUTHORIZED` (401) or `FORBIDDEN` (403) |
| `PROVIDER_FAILURE` | `INTERNAL_ERROR`, `CONFLICT`, `RATE_LIMITED` (with `retryAfterMs`), or `EFFECT_OUTCOME_UNKNOWN` for a change whose outcome is unknown |
| `AuthorizationRequiredError` | the host's `FORBIDDEN`, before anything is sent |
| `InvalidWebhookPayloadError` | a `WebhookRefusal` (`missing_header`, `bad_signature`, `malformed`) |

## Behavior deliberately changed

- **Unsupported webhook events.** A validly signed event of another type is delivered as `github.unsupported` (with its
  name), instead of being rejected. A refusal now means the delivery cannot be trusted, and nothing else.
- **Rejected webhook deliveries.** These are no longer stored with `status: rejected`. The host's inbound intake records
  refusals.
- **Public, credential-free connections.** These are not offered (1.x's `authMechanism: 'public'`). Every call goes
  through a connection with a credential. Unauthenticated access would need a "none" strategy in the contract.
- **Repository records.** 1.x cached repositories per connection in FeltDB. 2.0.0 caches nothing.
- **Bodies with markers.** When a `marker` is given, the issue, comment or review body ends with a hidden
  `<!-- appport:marker … -->` comment, so an unknown outcome can be verified.

## Not in 2.0.0 (follow-ups)

- **GitHub App connections.** A `custom` strategy that mints installation tokens from the app's private key
  (`rawCredential: true`). It is not declared until it is implemented and tested end to end. That needs a host-side
  connect flow for app installations, and a convention for the non-secret installation id alongside the key.
- **Registering webhooks at GitHub** (`POST /repos/{owner}/{repo}/hooks`) during connection setup (plan DEC-4).
