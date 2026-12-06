/**
 * GitHub webhooks (RFC 0001 §8): verification of `X-Hub-Signature-256` with every currently valid secret, and
 * normalization to provider-neutral `github.<event>` types. Durable intake (dedupe on `github:<delivery id>`, retries,
 * poison handling) is the host's: AppPort Services inbound. This package keeps no delivery store.
 *
 * GitHub's signature is an HMAC-SHA256 of the body only: it covers no timestamp, so there is nothing to refuse as stale
 * and replay protection is the host's dedupe on the delivery id (`X-GitHub-Delivery`).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { JsonValue, NormalizedProviderEvent, ProviderWebhookEvent, ProviderWebhooks, WebhookRefusal, WebhookRefusalReason } from '@appport/core';
import { s } from '@appport/schema';

export const SIGNATURE_HEADER = 'x-hub-signature-256';
export const DELIVERY_HEADER = 'x-github-delivery';
export const EVENT_HEADER = 'x-github-event';

const refuse = (reason: WebhookRefusalReason, message: string): WebhookRefusal => ({ refused: true, reason, message });

/** The `X-Hub-Signature-256` value GitHub sends for a body signed with `secret`. */
export function signatureFor(raw: Uint8Array | string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

export function verifyGitHubWebhook(raw: Uint8Array, headers: Readonly<Record<string, string>>, secrets: readonly string[], now: Date): ProviderWebhookEvent | WebhookRefusal {
  const signature = headers[SIGNATURE_HEADER];
  if (!signature) return refuse('missing_header', `${SIGNATURE_HEADER} is missing`);
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signature.trim());
  if (!match) return refuse('malformed', `${SIGNATURE_HEADER} is not sha256=<hex digest>`);
  const given = Buffer.from(match[1]!, 'hex');
  const usable = secrets.filter((secret) => typeof secret === 'string' && secret.length > 0);
  if (!usable.length) return refuse('bad_signature', 'no webhook secret is configured');
  // Compare against every secret (no early exit), so timing does not reveal which one matched.
  let matched = false;
  for (const secret of usable) {
    const expected = createHmac('sha256', secret).update(raw).digest();
    if (timingSafeEqual(expected, given)) matched = true;
  }
  if (!matched) return refuse('bad_signature', 'the signature matches no configured secret');
  const delivery = headers[DELIVERY_HEADER];
  const event = headers[EVENT_HEADER];
  if (!delivery) return refuse('missing_header', `${DELIVERY_HEADER} is missing`);
  if (!event) return refuse('missing_header', `${EVENT_HEADER} is missing`);
  if (!/^[A-Za-z0-9-]{1,100}$/.test(delivery) || !/^[a-z_]{1,64}$/.test(event)) return refuse('malformed', 'the delivery id or event name is not GitHub-shaped');
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    return refuse('malformed', 'the body is not JSON');
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return refuse('malformed', 'the body is not a JSON object');
  // GitHub sends no delivery timestamp; the event is dated when it was verified.
  return { id: delivery, type: event, occurredAt: now.toISOString(), payload: payload as JsonValue };
}

// ---------------------------------------------------------------------------------------------------------------
// Normalized events.

const repository = s.optional(s.string());
const sender = s.optional(s.string());
const action = s.optional(s.string());

export const githubEvents = {
  push: s.object({ ref: s.string(), before: s.string(), after: s.string(), commits: s.integer({ minimum: 0 }), repository, sender }),
  pull_request: s.object({ action: s.string(), number: s.integer(), title: s.string(), state: s.string(), merged: s.boolean(), repository, sender }),
  issues: s.object({ action: s.string(), number: s.integer(), title: s.string(), state: s.string(), repository, sender }),
  issue_comment: s.object({ action: s.string(), issueNumber: s.integer(), commentId: s.integer(), pullRequest: s.boolean(), repository, sender }),
  installation: s.object({ action: s.string(), installationId: s.integer(), account: s.optional(s.string()) }),
  installation_repositories: s.object({ action: s.string(), installationId: s.integer(), added: s.array(s.string()), removed: s.array(s.string()) }),
  ping: s.object({ hookId: s.optional(s.integer()), zen: s.optional(s.string()) }),
  /** A validly signed event of a type this version does not normalize; its name, for the host to log or ignore. */
  unsupported: s.object({ event: s.string(), action }),
} as const;

export type GitHubEventName = keyof typeof githubEvents;

type Raw = Record<string, any>;
const str = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);
const int = (value: unknown): number => (Number.isInteger(value) ? (value as number) : 0);
const optionalStr = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const names = (value: unknown): string[] => (Array.isArray(value) ? value.map((item) => (item && typeof item === 'object' ? str((item as Raw).full_name) : '')).filter(Boolean) : []);

function strip<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

/** `github.<event>` with data in the declared shape. Reads only the fields it declares, defensively. */
export function normalizeGitHubWebhook(event: ProviderWebhookEvent): NormalizedProviderEvent {
  const p = (event.payload ?? {}) as Raw;
  const common = { repository: optionalStr(p.repository?.full_name), sender: optionalStr(p.sender?.login) };
  let name: GitHubEventName;
  let data: Record<string, unknown>;
  switch (event.type) {
    case 'push':
      name = 'push';
      data = { ref: str(p.ref), before: str(p.before), after: str(p.after), commits: Array.isArray(p.commits) ? p.commits.length : 0, ...common };
      break;
    case 'pull_request':
      name = 'pull_request';
      data = { action: str(p.action), number: int(p.pull_request?.number ?? p.number), title: str(p.pull_request?.title), state: str(p.pull_request?.state), merged: p.pull_request?.merged === true, ...common };
      break;
    case 'issues':
      name = 'issues';
      data = { action: str(p.action), number: int(p.issue?.number), title: str(p.issue?.title), state: str(p.issue?.state), ...common };
      break;
    case 'issue_comment':
      name = 'issue_comment';
      data = { action: str(p.action), issueNumber: int(p.issue?.number), commentId: int(p.comment?.id), pullRequest: Boolean(p.issue?.pull_request), ...common };
      break;
    case 'installation':
      name = 'installation';
      data = { action: str(p.action), installationId: int(p.installation?.id), account: optionalStr(p.installation?.account?.login) };
      break;
    case 'installation_repositories':
      name = 'installation_repositories';
      data = { action: str(p.action), installationId: int(p.installation?.id), added: names(p.repositories_added), removed: names(p.repositories_removed) };
      break;
    case 'ping':
      name = 'ping';
      data = { hookId: Number.isInteger(p.hook_id) ? p.hook_id : undefined, zen: optionalStr(p.zen) };
      break;
    default:
      name = 'unsupported';
      data = { event: event.type, action: optionalStr(p.action) };
  }
  return { type: `github.${name}`, data: strip(data) as JsonValue };
}

export const webhooks: ProviderWebhooks = {
  verify: verifyGitHubWebhook,
  normalize: normalizeGitHubWebhook,
  events: githubEvents,
};
