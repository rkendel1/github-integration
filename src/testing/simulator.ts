/**
 * A deterministic, in-memory simulator of the part of GitHub's REST API that `@appport/github` uses: the same paths,
 * methods, status codes, error bodies, `Link` pagination and rate-limit headers as api.github.com, without a network or
 * a real token. Test-only: import it from `@appport/github/testing`, never from production code.
 *
 *   const github = createGitHubSimulator();
 *   const connection = simulatorConnection(github);              // a recording MemoryProviderConnection
 *   ... instantiateProvider(githubProvider, instance, { connection: () => connection, ... })
 */
import { createHash } from 'node:crypto';
import { MemoryProviderConnection, type ConnectionOwner, type ConnectionStrategy, type ProviderHttpRequest } from '@appport/core';
import { oauthApp, personalAccessToken } from '../provider.js';
import { signatureFor } from '../webhooks.js';

/** The credential the simulator accepts by default. Deliberately not token-shaped, so packed files scan clean. */
export const SIMULATOR_TOKEN = 'appport-github-simulator-credential';
const API = 'https://api.github.com';

interface SimCommit { sha: string; message: string; author: string; date: string }
interface SimComment { id: number; body: string }
interface SimReview { id: number; body: string; state: string }
interface SimIssue {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  createdAt: number;
  comments: SimComment[];
  pull?: { head: string; base: string; merged: boolean; reviews: SimReview[] };
}
interface SimRepository {
  id: number;
  owner: string;
  name: string;
  private: boolean;
  archived: boolean;
  defaultBranch: string;
  branches: Map<string, string>;
  protectedBranches: Set<string>;
  commits: SimCommit[];
  issues: SimIssue[];
}

export interface SimulatedFailure {
  readonly status: number;
  readonly method?: string;
  /** A substring of the path. */
  readonly path?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly message?: string;
  /** Throw from fetch instead of answering (a dropped connection). */
  readonly network?: boolean;
  /** For a change: apply it, then fail (the outcome is really unknown to the caller). */
  readonly afterApplying?: boolean;
}

export interface GitHubSimulator {
  /** Answers one request as api.github.com would. */
  respond(request: ProviderHttpRequest): Promise<Response>;
  /** Every request the simulator saw, in order. */
  readonly requests: ProviderHttpRequest[];
  readonly token: string;
  /** Queue failures, answered by the next matching requests in order. */
  fail(...failures: SimulatedFailure[]): void;
  addRepository(owner: string, name: string, options?: { private?: boolean; defaultBranch?: string }): void;
  addIssues(owner: string, name: string, count: number): void;
  addCommits(owner: string, name: string, count: number): void;
  addComments(owner: string, name: string, issue: number, count: number): void;
  /** Read-only view of an issue or pull request, for assertions. */
  issue(owner: string, name: string, number: number): Readonly<SimIssue> | undefined;
  branch(owner: string, name: string, branch: string): string | undefined;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', ...headers } });
const error = (status: number, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => json({ message, documentation_url: 'https://docs.github.com/rest', status: String(status), ...extra }, status, headers);
const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');

export function createGitHubSimulator(options: { token?: string; seed?: boolean } = {}): GitHubSimulator {
  const token = options.token ?? SIMULATOR_TOKEN;
  const requests: ProviderHttpRequest[] = [];
  const failures: SimulatedFailure[] = [];
  const repositories = new Map<string, SimRepository>();
  const orgs = [
    { login: 'acme', id: 100 },
    { login: 'globex', id: 101 },
  ];
  let ids = 1000;
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const key = (owner: string, name: string) => `${owner}/${name}`.toLowerCase();

  function addRepository(owner: string, name: string, opts: { private?: boolean; defaultBranch?: string } = {}) {
    const defaultBranch = opts.defaultBranch ?? 'main';
    const first: SimCommit = { sha: sha1(`${owner}/${name}:initial`), message: 'initial', author: 'Ada', date: '2026-01-01T00:00:00Z' };
    repositories.set(key(owner, name), {
      id: (ids += 1),
      owner,
      name,
      private: opts.private ?? false,
      archived: false,
      defaultBranch,
      branches: new Map([[defaultBranch, first.sha]]),
      protectedBranches: new Set([defaultBranch]),
      commits: [first],
      issues: [],
    });
  }
  const nextNumber = (repo: SimRepository) => repo.issues.length + 1;
  function addIssues(owner: string, name: string, count: number) {
    const repo = repositories.get(key(owner, name))!;
    for (let i = 0; i < count; i += 1) repo.issues.push({ number: nextNumber(repo), title: `Issue ${nextNumber(repo)}`, body: null, state: 'open', createdAt: (clock += 1000), comments: [] });
  }
  function addCommits(owner: string, name: string, count: number) {
    const repo = repositories.get(key(owner, name))!;
    for (let i = 0; i < count; i += 1) {
      const commit = { sha: sha1(`${owner}/${name}:${repo.commits.length}`), message: `commit ${repo.commits.length}`, author: 'Ada', date: new Date((clock += 1000)).toISOString() };
      repo.commits.unshift(commit);
      repo.branches.set(repo.defaultBranch, commit.sha);
    }
  }
  function addComments(owner: string, name: string, number: number, count: number) {
    const issue = repositories.get(key(owner, name))!.issues.find((candidate) => candidate.number === number)!;
    for (let i = 0; i < count; i += 1) issue.comments.push({ id: (ids += 1), body: `comment ${issue.comments.length + 1}` });
  }

  if (options.seed !== false) {
    addRepository('acme', 'repo');
    addRepository('acme', 'private-repo', { private: true });
    addRepository('globex', 'tools', { defaultBranch: 'trunk' });
    const repo = repositories.get(key('acme', 'repo'))!;
    repo.issues.push({ number: 1, title: 'bug', body: 'it broke', state: 'open', createdAt: (clock += 1000), comments: [] });
    repo.branches.set('feature', repo.commits[0]!.sha);
    repo.issues.push({ number: 2, title: 'pr', body: null, state: 'open', createdAt: (clock += 1000), comments: [], pull: { head: 'feature', base: 'main', merged: false, reviews: [] } });
  }

  // ---- JSON shapes, as GitHub sends them (only the fields this package reads, plus a few it must ignore).
  const user = (login: string) => ({ login, id: 1, type: 'User' });
  const repoJson = (r: SimRepository) => ({ id: r.id, node_id: `R_${r.id}`, name: r.name, full_name: `${r.owner}/${r.name}`, owner: user(r.owner), private: r.private, archived: r.archived, default_branch: r.defaultBranch, html_url: `https://github.com/${r.owner}/${r.name}`, permissions: { admin: false } });
  const commitJson = (r: SimRepository, c: SimCommit) => ({ sha: c.sha, node_id: `C_${c.sha.slice(0, 8)}`, commit: { message: c.message, author: { name: c.author, email: 'ada@example.com', date: c.date } }, html_url: `https://github.com/${r.owner}/${r.name}/commit/${c.sha}` });
  const issueJson = (r: SimRepository, i: SimIssue) => ({
    id: i.number + 50_000,
    number: i.number,
    title: i.title,
    body: i.body,
    state: i.state,
    user: user('ada'),
    html_url: `https://github.com/${r.owner}/${r.name}/${i.pull ? 'pull' : 'issues'}/${i.number}`,
    ...(i.pull ? { pull_request: { url: `${API}/repos/${r.owner}/${r.name}/pulls/${i.number}` } } : {}),
  });
  const pullJson = (r: SimRepository, i: SimIssue) => ({ ...issueJson(r, i), merged: i.pull!.merged, merged_at: i.pull!.merged ? '2026-01-02T00:00:00Z' : null, head: { ref: i.pull!.head, label: `${r.owner}:${i.pull!.head}` }, base: { ref: i.pull!.base } });
  const commentJson = (r: SimRepository, i: SimIssue, c: SimComment) => ({ id: c.id, body: c.body, user: user('ada'), html_url: `https://github.com/${r.owner}/${r.name}/issues/${i.number}#issuecomment-${c.id}` });

  /** One page of `items`, with GitHub's `Link` header. */
  function paged(url: URL, items: unknown[]) {
    const perPage = Math.min(100, Math.max(1, Number(url.searchParams.get('per_page') ?? 30) || 30));
    const pageNumber = Math.max(1, Number(url.searchParams.get('page') ?? 1) || 1);
    const last = Math.max(1, Math.ceil(items.length / perPage));
    const link = (n: number, rel: string) => {
      const target = new URL(url.toString());
      target.searchParams.set('page', String(n));
      target.searchParams.set('per_page', String(perPage));
      return `<${target.toString()}>; rel="${rel}"`;
    };
    const links = [...(pageNumber < last ? [link(pageNumber + 1, 'next'), link(last, 'last')] : []), ...(pageNumber > 1 ? [link(1, 'first'), link(pageNumber - 1, 'prev')] : [])];
    return json(items.slice((pageNumber - 1) * perPage, pageNumber * perPage), 200, links.length ? { link: links.join(', ') } : {});
  }

  async function body(request: ProviderHttpRequest): Promise<Record<string, any>> {
    if (request.body === undefined) return {};
    const text = typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body);
    return JSON.parse(text);
  }

  function route(method: string, url: URL, input: Record<string, any>): Response {
    const p = url.pathname.split('/').map(decodeURIComponent);
    const q = url.searchParams;
    if (method === 'GET' && url.pathname === '/user/orgs') return paged(url, orgs.map((o) => ({ login: o.login, id: o.id, node_id: `O_${o.id}`, url: `${API}/orgs/${o.login}` })));
    if (method === 'GET' && url.pathname === '/user/repos') return paged(url, [...repositories.values()].map(repoJson));
    if (p[1] === 'orgs' && p.length === 3 && method === 'GET') {
      const org = orgs.find((o) => o.login.toLowerCase() === p[2]!.toLowerCase());
      return org ? json({ login: org.login, id: org.id, node_id: `O_${org.id}`, html_url: `https://github.com/${org.login}` }) : error(404, 'Not Found');
    }
    if (p[1] === 'orgs' && p[3] === 'repos' && p.length === 4 && method === 'GET') {
      if (!orgs.some((o) => o.login === p[2])) return error(404, 'Not Found');
      return paged(url, [...repositories.values()].filter((r) => r.owner === p[2]).map(repoJson));
    }
    if (p[1] !== 'repos' || p.length < 4) return error(404, 'Not Found');
    const repo = repositories.get(key(p[2]!, p[3]!));
    if (!repo) return error(404, 'Not Found');
    const rest = p.slice(4);
    if (!rest.length && method === 'GET') return json(repoJson(repo));
    if (rest[0] === 'branches' && method === 'GET') {
      if (rest.length === 1) return paged(url, [...repo.branches].map(([name, s]) => ({ name, commit: { sha: s, url: '' }, protected: repo.protectedBranches.has(name) })));
      const name = rest.slice(1).join('/');
      const s = repo.branches.get(name);
      return s ? json({ name, commit: commitJson(repo, repo.commits.find((c) => c.sha === s) ?? { sha: s, message: '', author: '', date: '' }), protected: repo.protectedBranches.has(name) }) : error(404, 'Branch not found');
    }
    if (rest[0] === 'git' && rest[1] === 'refs' && rest.length === 2 && method === 'POST') {
      const ref = String(input.ref ?? '');
      if (!ref.startsWith('refs/heads/') || typeof input.sha !== 'string') return error(422, 'Invalid request.');
      const name = ref.slice('refs/heads/'.length);
      if (repo.branches.has(name)) return error(422, 'Reference already exists', { errors: [{ code: 'already_exists' }] });
      if (!repo.commits.some((c) => c.sha === input.sha)) return error(422, 'Object does not exist');
      repo.branches.set(name, input.sha);
      return json({ ref, node_id: 'REF_1', object: { sha: input.sha, type: 'commit' } }, 201);
    }
    if (rest[0] === 'commits' && method === 'GET') {
      if (rest.length === 1) {
        const from = q.get('sha') ?? repo.defaultBranch;
        const head = repo.branches.get(from) ?? from;
        const start = repo.commits.findIndex((c) => c.sha === head);
        if (start === -1) return error(404, 'Not Found');
        return paged(url, repo.commits.slice(start).map((c) => commitJson(repo, c)));
      }
      const ref = rest.slice(1).join('/');
      const s = repo.branches.get(ref) ?? ref;
      const found = repo.commits.find((c) => c.sha === s || (s.length >= 7 && c.sha.startsWith(s)));
      return found ? json(commitJson(repo, found)) : error(422, `No commit found for SHA: ${ref}`);
    }
    const byNumber = (n: string | undefined) => repo.issues.find((i) => String(i.number) === n);
    if (rest[0] === 'issues') {
      if (rest.length === 1 && method === 'GET') {
        const wanted = q.get('state') ?? 'open';
        let list = repo.issues.filter((i) => wanted === 'all' || i.state === wanted);
        list = q.get('sort') === 'created' && q.get('direction') === 'desc' ? [...list].sort((a, b) => b.createdAt - a.createdAt) : list;
        return paged(url, list.map((i) => issueJson(repo, i)));
      }
      if (rest.length === 1 && method === 'POST') {
        if (typeof input.title !== 'string' || !input.title) return error(422, 'Validation Failed', { errors: [{ resource: 'Issue', field: 'title', code: 'missing_field' }] });
        const created: SimIssue = { number: nextNumber(repo), title: input.title, body: input.body ?? null, state: 'open', createdAt: (clock += 1000), comments: [] };
        repo.issues.push(created);
        return json(issueJson(repo, created), 201);
      }
      const issue = byNumber(rest[1]);
      if (!issue) return error(404, 'Not Found');
      if (rest.length === 2 && method === 'GET') return json(issueJson(repo, issue));
      if (rest.length === 2 && method === 'PATCH') {
        if (input.title !== undefined) issue.title = input.title;
        if (input.body !== undefined) issue.body = input.body;
        if (input.state !== undefined) issue.state = input.state;
        return json(issueJson(repo, issue));
      }
      if (rest[2] === 'comments' && rest.length === 3) {
        if (method === 'GET') return paged(url, issue.comments.map((c) => commentJson(repo, issue, c)));
        if (method === 'POST') {
          if (typeof input.body !== 'string' || !input.body) return error(422, 'Validation Failed', { errors: [{ field: 'body', code: 'missing_field' }] });
          const created = { id: (ids += 1), body: input.body };
          issue.comments.push(created);
          return json(commentJson(repo, issue, created), 201);
        }
      }
      return error(404, 'Not Found');
    }
    if (rest[0] === 'pulls') {
      const pulls = repo.issues.filter((i) => i.pull);
      if (rest.length === 1 && method === 'GET') {
        const wanted = q.get('state') ?? 'open';
        const head = q.get('head');
        const base = q.get('base');
        const list = pulls.filter((i) => (wanted === 'all' || i.state === wanted) && (!head || `${repo.owner}:${i.pull!.head}` === head) && (!base || i.pull!.base === base));
        return paged(url, list.map((i) => pullJson(repo, i)));
      }
      if (rest.length === 1 && method === 'POST') {
        if (!repo.branches.has(String(input.head)) || !repo.branches.has(String(input.base))) return error(422, 'Validation Failed', { errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }] });
        if (pulls.some((i) => i.state === 'open' && i.pull!.head === input.head && i.pull!.base === input.base)) {
          return error(422, 'Validation Failed', { errors: [{ resource: 'PullRequest', code: 'custom', message: `A pull request already exists for ${repo.owner}:${input.head}.` }] });
        }
        const created: SimIssue = { number: nextNumber(repo), title: input.title, body: input.body ?? null, state: 'open', createdAt: (clock += 1000), comments: [], pull: { head: input.head, base: input.base, merged: false, reviews: [] } };
        repo.issues.push(created);
        return json(pullJson(repo, created), 201);
      }
      const pull = byNumber(rest[1]);
      if (!pull?.pull) return error(404, 'Not Found');
      if (rest.length === 2 && method === 'GET') return json(pullJson(repo, pull));
      if (rest.length === 2 && method === 'PATCH') {
        if (input.title !== undefined) pull.title = input.title;
        if (input.body !== undefined) pull.body = input.body;
        if (input.state !== undefined) pull.state = input.state;
        return json(pullJson(repo, pull));
      }
      if (rest[2] === 'merge' && rest.length === 3 && method === 'PUT') {
        if (pull.pull.merged || pull.state !== 'open') return error(405, 'Pull Request is not mergeable');
        pull.pull.merged = true;
        pull.state = 'closed';
        const merge = { sha: sha1(`merge:${pull.number}`), message: `Merge #${pull.number} (${input.merge_method ?? 'merge'})`, author: 'Ada', date: new Date((clock += 1000)).toISOString() };
        repo.commits.unshift(merge);
        repo.branches.set(pull.pull.base, merge.sha);
        return json({ sha: merge.sha, merged: true, message: 'Pull Request successfully merged' });
      }
      if (rest[2] === 'reviews' && rest.length === 3) {
        if (method === 'GET') return paged(url, pull.pull.reviews.map((r) => ({ id: r.id, body: r.body, state: r.state, user: user('ada') })));
        if (method === 'POST') {
          if ((input.event === 'REQUEST_CHANGES' || input.event === 'COMMENT') && !input.body) return error(422, 'Unprocessable Entity', { errors: ['Body is required'] });
          const state = input.event === 'APPROVE' ? 'APPROVED' : input.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED';
          const created = { id: (ids += 1), body: input.body ?? '', state };
          pull.pull.reviews.push(created);
          return json({ ...created, user: user('ada') });
        }
      }
    }
    return error(404, 'Not Found');
  }

  return {
    requests,
    token,
    fail: (...more) => void failures.push(...more),
    addRepository,
    addIssues,
    addCommits,
    addComments,
    issue: (owner, name, number) => repositories.get(key(owner, name))?.issues.find((i) => i.number === number),
    branch: (owner, name, branch) => repositories.get(key(owner, name))?.branches.get(branch),
    async respond(request) {
      requests.push(request);
      const method = (request.method ?? 'GET').toUpperCase();
      const url = new URL(request.url);
      if (url.origin !== API) throw new TypeError(`The simulator serves ${API} only; asked for ${url.origin}`);
      const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const index = failures.findIndex((f) => (!f.method || f.method === method) && (!f.path || url.pathname.includes(f.path)));
      const failure = index === -1 ? undefined : failures.splice(index, 1)[0];
      if (failure && !failure.afterApplying) {
        if (failure.network) throw new TypeError('fetch failed: socket hang up');
        return error(failure.status, failure.message ?? 'Simulated failure', {}, { ...(failure.headers ?? {}) });
      }
      if (headers.authorization !== `Bearer ${token}`) return error(401, 'Bad credentials');
      if (!headers['user-agent']) return error(403, 'Request forbidden by administrative rules. Please make sure your request has a User-Agent header');
      const answer = route(method, url, await body(request));
      if (failure) {
        if (failure.network) throw new TypeError('fetch failed: socket hang up');
        return error(failure.status, failure.message ?? 'Simulated failure', {}, { ...(failure.headers ?? {}) });
      }
      return answer;
    },
  };
}

/**
 * A recording connection to the simulator, as a host would give it (`MemoryProviderConnection` from `@appport/core`):
 * it attaches the credential to each request itself, and refuses `secret()` because neither strategy declares
 * `rawCredential`. `requests` holds every request as sent; `secretReads` must stay 0.
 */
export function simulatorConnection(simulator: GitHubSimulator, options: { strategy?: 'apiKey' | 'oauth2'; owner?: ConnectionOwner; id?: string; credential?: string } = {}): MemoryProviderConnection {
  const strategy: ConnectionStrategy = options.strategy === 'oauth2' ? oauthApp : personalAccessToken;
  return new MemoryProviderConnection({ id: options.id ?? `github-${options.strategy ?? 'apiKey'}`, owner: options.owner ?? 'application', strategy, credential: options.credential ?? simulator.token, respond: (request) => simulator.respond(request) });
}

/** The headers GitHub sends with a webhook delivery of `event`, signed with `secret`. */
export function signedWebhook(raw: Uint8Array | string, secret: string, options: { event?: string; delivery?: string } = {}): Record<string, string> {
  return {
    'x-hub-signature-256': signatureFor(raw, secret),
    'x-github-event': options.event ?? 'issues',
    'x-github-delivery': options.delivery ?? '72d3162e-cc78-11e3-81ab-4c9367dc0958',
    'content-type': 'application/json',
    'user-agent': 'GitHub-Hookshot/simulator',
  };
}
