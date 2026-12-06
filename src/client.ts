/**
 * GitHub REST over the host's connection. Every request goes through `context.connection.fetch`: the host attaches the
 * credential (a personal access token or an OAuth token as `Authorization: Bearer`), so the token never enters this
 * package. Nothing here reads the environment, keeps state between calls or stores a response.
 */
import { ProviderError, type ProviderConnection, type ProviderHttpResponse } from '@appport/core';

export const GITHUB_API = 'https://api.github.com';
/** The REST API version this package is written against (`X-GitHub-Api-Version`). */
export const GITHUB_API_VERSION = '2022-11-28';
export const USER_AGENT = 'appport-github/2.0.0';

/** What GitHub's secondary rate limits ask for when they send no `retry-after`: wait at least a minute. */
const SECONDARY_RATE_LIMIT_DEFAULT_MS = 60_000;
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface GitHubRequest {
  readonly method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** Already-encoded path, from `path` below. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  readonly signal?: AbortSignal;
}

export interface GitHubAnswer<T> {
  readonly status: number;
  readonly data: T;
  readonly headers: ProviderHttpResponse['headers'];
}

/** A path with every segment percent-encoded: `path`/repos/${owner}/${repo}``. */
export function path(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  return strings.reduce((out, part, index) => out + part + (index < values.length ? encodeURIComponent(String(values[index])) : ''), '');
}

/** Removes anything token-shaped from text that may reach a caller (GitHub does not echo tokens; this is a backstop). */
export function redact(text: string): string {
  return text
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[redacted]')
    .replace(/\bbearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted]');
}

function number(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * How long GitHub asks a client to wait, from its headers: `retry-after` (seconds) first, then `x-ratelimit-reset`
 * (epoch seconds) when the primary limit is exhausted. Undefined when it says neither.
 */
export function retryAfterMs(headers: ProviderHttpResponse['headers'], now: number): number | undefined {
  const retryAfter = number(headers.get('retry-after'));
  if (retryAfter !== undefined && retryAfter >= 0) return Math.round(retryAfter * 1000);
  const reset = number(headers.get('x-ratelimit-reset'));
  if (reset !== undefined && headers.get('x-ratelimit-remaining') === '0') return Math.max(0, Math.round(reset * 1000 - now));
  return undefined;
}

interface GitHubErrorBody {
  message?: unknown;
  documentation_url?: unknown;
  errors?: Array<{ code?: unknown; field?: unknown; message?: unknown }>;
}

/**
 * The `ProviderError` for a GitHub error response (RFC 0001 §9). `safe` is whether the request changes nothing (GET):
 * then every failure is `outcome: "failed"`. For a change, a 4xx is GitHub refusing it (`failed`), while a 5xx may
 * have been applied (`unknown`). GitHub honors no idempotency key, so a change is never marked retryable unless GitHub
 * refused it before acting (a rate limit).
 */
export function githubError(status: number, headers: ProviderHttpResponse['headers'], body: GitHubErrorBody | undefined, safe: boolean, now = Date.now()): ProviderError {
  const message = redact(typeof body?.message === 'string' ? body.message.slice(0, 300) : `HTTP ${status}`);
  const firstCode = typeof body?.errors?.[0]?.code === 'string' ? (body.errors[0].code as string) : undefined;
  const wait = retryAfterMs(headers, now);
  const exhausted = headers.get('x-ratelimit-remaining') === '0';
  const secondary = /secondary rate limit|abuse/i.test(message);
  if (status === 429 || ((status === 403 || status === 429) && (exhausted || wait !== undefined || secondary))) {
    return new ProviderError(`GitHub rate limit: ${message}`, {
      code: 'RATE_LIMITED',
      status,
      providerCode: exhausted ? 'primary_rate_limit' : 'secondary_rate_limit',
      retryable: true,
      outcome: 'failed',
      retryAfterMs: wait ?? (exhausted ? undefined : SECONDARY_RATE_LIMIT_DEFAULT_MS),
    });
  }
  const failed = (code: string, providerCode?: string) => new ProviderError(`GitHub ${status}: ${message}`, { code, status, retryable: false, outcome: 'failed', ...(providerCode ? { providerCode } : {}) });
  if (status === 401) return failed('UNAUTHORIZED', 'bad_credentials');
  if (status === 403) return failed('FORBIDDEN', 'forbidden');
  if (status === 404) return failed('NOT_FOUND', 'not_found');
  if (status === 405 || status === 409) return failed('CONFLICT', status === 405 ? 'not_allowed' : 'conflict');
  if (status === 400 || status === 422) return failed('INVALID_INPUT', firstCode ?? 'validation_failed');
  if (status >= 500) {
    return new ProviderError(`GitHub ${status}: ${message}`, {
      code: 'INTERNAL_ERROR',
      status,
      providerCode: 'server_error',
      retryable: safe,
      outcome: safe ? 'failed' : 'unknown',
      ...(wait !== undefined ? { retryAfterMs: wait } : {}),
    });
  }
  return failed('INTERNAL_ERROR', `http_${status}`);
}

async function readJson(response: ProviderHttpResponse): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Sends one request through the connection and answers GitHub's parsed JSON, or throws a `ProviderError`. */
export async function github<T>(connection: ProviderConnection | undefined, request: GitHubRequest): Promise<GitHubAnswer<T>> {
  if (!connection) throw new ProviderError('No GitHub connection was given for this call.', { code: 'INTERNAL_ERROR', retryable: false, outcome: 'failed' });
  const method = request.method ?? 'GET';
  const safe = SAFE.has(method);
  const url = new URL(request.path, GITHUB_API);
  for (const [name, value] of Object.entries(request.query ?? {})) if (value !== undefined) url.searchParams.set(name, String(value));
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': GITHUB_API_VERSION,
    'user-agent': USER_AGENT,
  };
  if (request.body !== undefined) headers['content-type'] = 'application/json';
  let response: ProviderHttpResponse;
  try {
    response = await connection.fetch({ url: url.toString(), method, headers, ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}), ...(request.signal ? { signal: request.signal } : {}) });
  } catch (error) {
    const cancelled = request.signal?.aborted === true;
    throw new ProviderError(`GitHub request did not complete: ${redact(error instanceof Error ? error.message : String(error)).slice(0, 200)}`, {
      code: cancelled ? 'CANCELLED' : 'INTERNAL_ERROR',
      providerCode: cancelled ? 'cancelled' : 'network_error',
      retryable: safe && !cancelled,
      outcome: safe ? 'failed' : 'unknown',
      cause: error,
    });
  }
  const data = await readJson(response);
  if (!response.ok) throw githubError(response.status, response.headers, data as GitHubErrorBody | undefined, safe);
  if (data === undefined && response.status !== 204) {
    throw new ProviderError(`GitHub answered ${response.status} without a JSON body.`, { code: 'INTERNAL_ERROR', status: response.status, providerCode: 'unreadable_response', retryable: safe, outcome: safe ? 'failed' : 'unknown' });
  }
  return { status: response.status, data: data as T, headers: response.headers };
}

// ---------------------------------------------------------------------------------------------------------------
// Pagination: GitHub's `Link: <...>; rel="next"` → the provider-neutral opaque cursor.

/** The URL GitHub's `Link` header gives as `rel="next"`, if any. */
export function nextLink(link: string | null): URL | undefined {
  if (!link) return undefined;
  for (const part of link.split(',')) {
    const match = /<([^>]+)>\s*;\s*(.*)/.exec(part.trim());
    const rel = match ? /rel="?([^";]*)"?/.exec(match[2]!) : null;
    if (match && rel && rel[1]!.trim().split(/\s+/).includes('next')) {
      try {
        return new URL(match[1]!);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

const QUERY_NAME = /^[a-z_]{1,40}$/;

/**
 * The cursor for the next page: the next link's query parameters (only), bound to the capability that issued it.
 * Never a URL: the path and host always come from this package, whatever a caller sends back.
 */
export function encodeCursor(capability: string, next: URL): string {
  const query = [...next.searchParams.entries()].filter(([name]) => QUERY_NAME.test(name));
  return Buffer.from(JSON.stringify({ c: capability, q: query }), 'utf8').toString('base64url');
}

/** The query parameters a cursor carries, or a refusal for a cursor this capability did not issue. */
export function decodeCursor(capability: string, cursor: string): Record<string, string> {
  const refuse = () => new ProviderError(`The cursor was not issued by ${capability}: pass a previous page's next unchanged.`, { code: 'INVALID_INPUT', providerCode: 'invalid_cursor', retryable: false, outcome: 'failed' });
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw refuse();
  }
  const value = decoded as { c?: unknown; q?: unknown };
  if (!value || value.c !== capability || !Array.isArray(value.q)) throw refuse();
  const query: Record<string, string> = {};
  for (const entry of value.q) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string' || !QUERY_NAME.test(entry[0]) || entry[1].length > 512) throw refuse();
    query[entry[0]] = entry[1];
  }
  return query;
}

/**
 * One page of a GitHub list endpoint in the provider-neutral shape. Without a cursor, `query` (the filters) and
 * `limit` make the first request; with one, the cursor's parameters (GitHub's own next link) replace them.
 */
export async function listPage<Raw, Item>(
  connection: ProviderConnection | undefined,
  capability: string,
  endpoint: string,
  input: { cursor?: string; limit?: number },
  query: Readonly<Record<string, string | number | undefined>>,
  map: (raw: Raw) => Item,
  signal?: AbortSignal,
): Promise<{ items: Item[]; next?: string }> {
  const parameters = input.cursor !== undefined ? decodeCursor(capability, input.cursor) : { ...query, ...(input.limit !== undefined ? { per_page: input.limit } : {}) };
  const answer = await github<Raw[]>(connection, { path: endpoint, query: parameters, ...(signal ? { signal } : {}) });
  if (!Array.isArray(answer.data)) throw new ProviderError(`GitHub answered ${endpoint} with something other than a list.`, { code: 'INTERNAL_ERROR', providerCode: 'unexpected_response', retryable: false, outcome: 'failed' });
  const next = nextLink(answer.headers.get('link'));
  return { items: answer.data.map(map), ...(next ? { next: encodeCursor(capability, next) } : {}) };
}
