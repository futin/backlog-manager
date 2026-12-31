import type { MergeMethod } from '../../../shared/types';
import { numberHeader, raceDeadline, startDeadline, transportMessage, type Deadline } from '../outbound.util';

/**
 * A thin client over `fetch` for the two dozen lines of GitHub's REST API this
 * app uses (task-45, spec §5.1). Its own file, no Nest decorators and no
 * injected dependencies, so a test can construct one with a fake `fetch` and
 * drive every branch without standing a module up — which matters because the
 * branches that are hard to reach are the failure ones (rate limits, secondary
 * limits, a 304), and those are exactly the ones a live-network test can never
 * schedule.
 *
 * Four rules this file holds and its callers therefore do not have to:
 *
 * 1. **One constant host.** `API` below is the only host any request here can
 *    reach; nothing in a request shape names a host, and `repo` is validated
 *    (`isRepo`) before it is interpolated into a path. The one URL that is not
 *    built here is a next page's, out of a response header, so `page` checks
 *    its host (`refuseForeignPage`) before the token goes with it. Spec §11: the server
 *    now holds a credential, so "where can this call go" has to be answerable
 *    by reading one file. Since the PRs page, one GraphQL endpoint too
 *    (`graphql()`), on the same host; its repo travels as a variable, checked by
 *    `pulls.query.ts` with the same `isRepo` before it is split.
 * 2. **Every response's rate-limit headers are recorded**, including a `304`'s
 *    and a failure's. A `304` costs no budget, but it still REPORTS the
 *    budget, and the Sources card's "4,812 of 5,000 left" would otherwise
 *    freeze at whatever the last changed poll happened to see.
 * 3. **Nothing here throws on an HTTP status.** Every response comes back as a
 *    value the caller branches on, because every one of them is a state the
 *    board renders (`forbidden`, `not-found`, `rate-limited`) rather than an
 *    exception a request handler should turn into a 500. A transport failure —
 *    DNS, a dropped socket, a deadline (rule 4) — is the one exception and it
 *    is caught here too, surfacing as `status: 0` with the message in `error`.
 *    So does a GET whose 2xx body cannot be read (`unreadable`, #865): it did not succeed, and no caller has to notice that for itself.
 *    A GraphQL query is a POST and keeps its status, with `data: null` and `error` set, which its callers check — a GraphQL read added later must too,
 *    since its status alone reads as a success.
 * 4. **Every call carries a deadline** (#584) — `GITHUB_TIMEOUT_MS`, a
 *    `setTimeout` plus an `AbortController` raced against the call and its
 *    body read, the Jira and GitLab clients' shape and for their reason: not
 *    `AbortSignal.timeout`, whose timer fake timers never advance and whose
 *    message is its own. Without it a stalled request waited out undici's
 *    300 s defaults, and the poller's sweep, a board Sync and every write
 *    queued behind it on that issue's chain waited with it.
 */

/** The one host this client can reach. Not configurable on purpose (spec §11). */
export const API = 'https://api.github.com';

/** The bound on every call, the same ten seconds `runGit`, `JiraClient` and `GitlabClient` use: a GitHub that does not answer in that time is a transport
 *  failure, `status: 0`, which the poller already records as `access: 'error'` and retries next tick. */
export const GITHUB_TIMEOUT_MS = 10_000;

/** `owner/name`, each side GitHub's own allowed character set. Validated
 *  before interpolation, never after: a repo string reaches this process from
 *  a marker file someone committed, which is not a trusted input just because
 *  it is not a request body. Neither side may be `.` or `..` (#887): a URL
 *  parser resolves those, so `../user` would leave `/repos/` with the token
 *  attached. A name that merely holds dots (`.github`, `c..d`) is a real one. */
const REPO = /^(?!\.{1,2}\/)[A-Za-z0-9._-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

export function isRepo(value: unknown): value is string {
  return typeof value === 'string' && REPO.test(value);
}

/** What the client saw in the last response's rate-limit headers. `null` for
 *  every field until the first response, and after one that carried none. */
export interface RateLimit {
  limit: number | null;
  remaining: number | null;
  /** Unix seconds, as GitHub sends it. */
  reset: number | null;
}

/**
 * One response, normalised. `data` is `null` for a `304` (there is no body)
 * and for any status the caller is expected to branch on rather than read.
 */
export interface GithubResponse<T> {
  /** HTTP status, or `0` for a transport failure — and for a GET answered 2xx with a body that could not be read (`unreadable`). */
  status: number;
  data: T | null;
  etag: string | null;
  /** The `Link` header's `rel="next"` URL, or `null` — how this API paginates. */
  next: string | null;
  /** `Retry-After` in seconds, when the response carried one. */
  retryAfter: number | null;
  /** A secondary (abuse) rate limit rather than the hourly one; spec §5.1
   *  gives it its own 60-second backoff, so it needs its own bit. */
  secondary: boolean;
  /** Why the call failed: for `status: 0` the transport error's message, or this client's own sentence for a refused call or an unreadable GET; for a non-2xx
   *  GitHub's own, else `HTTP <status>`. Also set beside a 2xx a write or a GraphQL query kept over an unreadable body, and to GraphQL's joined `errors`. */
  error: string | null;
  rate: RateLimit;
  /** A typed GraphQL `RATE_LIMITED` (`graphql()` only; absent everywhere else). GitHub sends it when a query would cost MORE points than are left, so
   *  `remaining` can still be above zero — and `failureVerdict` reads this bit, not `remaining`, as the limit it is. */
  rateLimited?: boolean;
  /** `GITHUB_TIMEOUT_MS` ran out before the answer was in (always with `status: 0`; absent everywhere else). Told apart from the other transport failures
   *  because it costs the caller the whole deadline: the PR cache stops sending requests of the same kind after one (#876). */
  timedOut?: boolean;
  /** A 200's `errors` array, as GitHub sent it (`graphql()` only; absent everywhere else, and absent on a GraphQL answer without errors). Beside `error`,
   *  which is their messages joined, because GraphQL errors are PER FIELD: one on a field deep in `data` leaves the rest of the answer whole, and only the
   *  raw `path`s let a caller decide whether what GitHub did deliver is still the answer it asked for. */
  errors?: GraphqlError[];
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Rows per page of the three lists the poller reads, GitHub's maximum. The poller reads it too: a first page this full may have had rows after it (#876). */
export const LIST_PAGE_SIZE = 100;

/** Which of GitHub's two primary rate-limit pools a request draws on. REST's hourly 5,000 and GraphQL's hourly 5,000 POINTS are separate budgets, each
 *  reported in its own responses' `x-ratelimit-*` headers — so a response's headers are recorded into the pool the request spent from, never the other. */
type Pool = 'rest' | 'graphql';

/** One GraphQL error as GitHub sends it in a 200's `errors` array. `type` is present on the errors this file maps to a status; a schema or syntax error
 *  carries none. `path` is the field the error is about, from the query's root (`['repository', 'pullRequests', 'nodes', 3, …]`), present on every error
 *  raised while resolving a field — which is how a caller tells a refusal of ONE field from a refusal of the whole answer (`pulls.query.ts`). */
export interface GraphqlError {
  type?: string;
  message?: string;
  path?: (string | number)[];
}

/**
 * The typed GraphQL errors that ARE an HTTP status in all but name. GraphQL answers 200 for them, which `failureVerdict` (the poller's one failure rule)
 * would read as success — so the client restates each as the status its REST twin answers, and the same rule then sleeps, forbids or 404s exactly as it
 * does for REST. Every other typed error (`UNPROCESSABLE`, a mutation refused on its merits) keeps the 200 with `error` set, and the caller reads
 * `error !== null` as the failure it is.
 */
const GRAPHQL_STATUS: Record<string, number> = { RATE_LIMITED: 429, FORBIDDEN: 403, NOT_FOUND: 404 };

export class GithubClient {
  /** The last REST rate-limit headers seen, from ANY REST response — see rule 2 above. A GraphQL answer never moves it (`graphqlRate`). */
  private lastRate: RateLimit = { limit: null, remaining: null, reset: null };

  /** The same bookkeeping for the GraphQL pool. Separate because the pools are separate: a PR read that spent GraphQL's budget to zero must not make the
   *  Sources card report REST as exhausted, nor a REST answer hide that GraphQL is. */
  private lastGraphqlRate: RateLimit = { limit: null, remaining: null, reset: null };

  /** What THIS process sent, per route and repo, inside each pool's current and previous rate window — `callStats()`. In memory only: it answers "who
   *  spent the budget this hour", and an hour is shorter than any reason to persist it. */
  private readonly windows: Record<Pool, { current: Window | null; previous: Window | null; warned: boolean }> = {
    rest: { current: null, previous: null, warned: false },
    graphql: { current: null, previous: null, warned: false }
  };

  /** `fetch` by default; a fake in tests. Injected through the constructor
   *  rather than monkey-patched globally so two suites can never share one. */
  constructor(private readonly fetchImpl: FetchLike = fetch) {}

  get rate(): RateLimit {
    return { ...this.lastRate };
  }

  get graphqlRate(): RateLimit {
    return { ...this.lastGraphqlRate };
  }

  /**
   * The per-caller tally, `GET /api/github/calls` (2026-12-10). The hourly budget belongs to the token's OWNER and every `gh` on the machine draws on it, so
   * the Sources card's "0 of 5,000 left" says the budget is gone but not who spent it — and one hour it went in four minutes with no way to tell. Each pool
   * keeps the window GitHub's `x-ratelimit-reset` names (a new reset rotates it to `previous`, so the culprit survives the reset by one hour), and in it one
   * row per route template and repo, busiest first. `total` beside `limit - remaining` is the answer: near equal, this server spent it; far apart, someone
   * else did. A transport failure is not counted (nothing reached GitHub); a 304 is, in `notModified` too, because it costs nothing.
   */
  callStats(): Record<Pool, { current: CallWindow | null; previous: CallWindow | null }> {
    const view = (w: Window | null): CallWindow | null =>
      w === null
        ? null
        : {
            reset: w.reset,
            limit: w.limit,
            remaining: w.remaining,
            total: w.total,
            tallies: [...w.tallies.values()].sort((a, b) => b.calls - a.calls || a.route.localeCompare(b.route)).map((t) => ({ ...t }))
          };
    return {
      rest: { current: view(this.windows.rest.current), previous: view(this.windows.rest.previous) },
      graphql: { current: view(this.windows.graphql.current), previous: view(this.windows.graphql.previous) }
    };
  }

  /**
   * One GraphQL request (the PRs page, spec "PR list freshness"): one query per repo where REST would be N+1 per PR, and the only API that has a PR's
   * review decision. Repo-agnostic on purpose — the query builders in `pulls.query.ts` take the repo and refuse a malformed one with `isRepo` before
   * splitting it, and the repo travels as a VARIABLE, never interpolated into the query text, so this file's one-host rule needs no second guard here.
   *
   * Keeps this file's four rules. The host is `API`; the response's headers are recorded into the GraphQL pool (`graphqlRate`) and handed back as THIS
   * answer's `rate`, so `failureVerdict` reads GraphQL's own remaining/reset; nothing throws. A non-200 (a secondary limit's 403, a 502) is normalised by
   * `request()` exactly as REST's is, so `retryAfter` and `secondary` arrive as values. A 200 whose body carries `errors` sets `error` to their messages
   * joined, restates the first typed error `GRAPHQL_STATUS` knows as that status, and keeps `data` AS GITHUB DELIVERED IT — `null` when the whole answer
   * was refused, whole but for `null` at the refused field when one field was — with the raw `errors` beside it. GraphQL refuses per field: a fine-grained
   * token — none can be granted `Checks` — reads every PR of a private repo and is refused only its `statusCheckRollup`, and blanking `data` on that
   * turned one unreadable field into a repo the PRs page hid (2026-11-02). The CALLER decides whether a partial answer is still an answer —
   * `pulls.query.ts`'s two reads do, for that one field and no other — and every other caller reads `error !== null` as the failure it is and never looks
   * at `data`. A 200 with neither `errors` nor `data` comes back as `status: 200, error: null, data: null` — a success with nothing in it, which every
   * caller null-checks.
   */
  async graphql<T>(query: string, variables: Record<string, unknown>, opts: { token: string }): Promise<GithubResponse<T>> {
    const res = await this.request<{ data?: T | null; errors?: GraphqlError[] }>('POST', `${API}/graphql`, {
      token: opts.token,
      body: { query, variables },
      pool: 'graphql'
    });
    if (res.status !== 200 || res.data === null) return { ...res, data: null };
    const errors = Array.isArray(res.data.errors) ? res.data.errors : [];
    if (errors.length === 0) return { ...res, data: res.data.data ?? null };
    const message = errors.map((e) => (typeof e?.message === 'string' ? e.message : 'GraphQL error')).join('; ');
    const typed = errors.find((e) => typeof e?.type === 'string' && GRAPHQL_STATUS[e.type] !== undefined);
    const status = typed === undefined ? 200 : GRAPHQL_STATUS[typed.type as string];
    // REST tells a secondary limit apart by its sentence (`request()`); GraphQL sends that same sentence under `RATE_LIMITED`, so it is read the same way.
    const secondary = typed?.type === 'RATE_LIMITED' && /secondary rate limit/i.test(message);
    const data = res.data.data ?? null;
    return { ...res, status, data, errors, error: message, secondary, ...(typed?.type === 'RATE_LIMITED' ? { rateLimited: true } : {}) };
  }

  /**
   * The authenticated user, for the Sources card's GitHub row. `null` data
   * on any non-200, which the card renders as the access state it already has
   * — a login it cannot fetch is not a second kind of failure.
   */
  async viewer(token: string): Promise<GithubResponse<{ login: string }>> {
    return this.request<{ login: string }>('GET', `${API}/user`, { token });
  }

  /**
   * One page of issues, newest-last. `state=all` because a closed issue is a
   * `done` or `terminal` item rather than a gone one; `sort=updated` with
   * `direction=asc` so the last row of the last page carries the newest
   * `updated_at` — which is the high-water mark the next poll sends as
   * `since`. `per_page=100` is GitHub's maximum and the reason a poll of a
   * normal backlog is one request.
   */
  async issues(repo: string, opts: { token: string; since?: string | null; etag?: string | null }): Promise<GithubResponse<GithubIssue[]>> {
    const bad = refuseRepo<GithubIssue[]>(repo, this.rate);
    if (bad !== null) return bad;
    const query = `state=all&per_page=${LIST_PAGE_SIZE}&sort=updated&direction=asc${opts.since ? `&since=${encodeURIComponent(opts.since)}` : ''}`;
    return this.list<GithubIssue[]>(`${API}/repos/${repo}/issues?${query}`, opts);
  }

  /**
   * One page of the repo's OPEN issues, for the poller's presence check (#1028): what is missing from the whole list may have left the repo, which the
   * incremental read above can never say. Oldest first by creation, so an issue filed while the pages are being read lands on the last one instead of pushing
   * a row across a page boundary. No ETag: the check runs at most once an hour, and a `304` on page 1 says nothing about the pages after it.
   */
  async openIssues(repo: string, opts: { token: string }): Promise<GithubResponse<GithubIssue[]>> {
    const bad = refuseRepo<GithubIssue[]>(repo, this.rate);
    if (bad !== null) return bad;
    return this.list<GithubIssue[]>(`${API}/repos/${repo}/issues?state=open&per_page=${LIST_PAGE_SIZE}&sort=created&direction=asc`, opts);
  }

  /**
   * One page of the repo's issue comments — every comment in the repo, not one
   * issue's, which is what makes watching claims cheap on the board's read path
   * (task-46): one request covers every issue, and an EDIT moves `updated_at`
   * too, so a claim comment that is rewritten in place still comes back.
   *
   * Nothing read the result in phase 2. The call was made anyway, deliberately
   * (spec §5.1) — the alternative would have been changing the polling loop's
   * shape, its rate-limit budget and its tests all at once, in the phase that
   * also introduced the protocol they feed. That bet paid: task-46 added
   * `TrackerPollerService.comments()` over this cache and moved nothing here.
   *
   * The PROTOCOL does not read this. It reads `issueComments` below, per issue
   * and fresh, because a claim posted a second ago has to be visible to the
   * session deciding who won and no cache can promise that.
   */
  async comments(repo: string, opts: { token: string; since?: string | null; etag?: string | null }): Promise<GithubResponse<GithubComment[]>> {
    const bad = refuseRepo<GithubComment[]>(repo, this.rate);
    if (bad !== null) return bad;
    const query = `per_page=${LIST_PAGE_SIZE}&sort=updated&direction=asc${opts.since ? `&since=${encodeURIComponent(opts.since)}` : ''}`;
    return this.list<GithubComment[]>(`${API}/repos/${repo}/issues/comments?${query}`, opts);
  }

  /** The repo's existing labels, for the bootstrap's "create only what is
   *  missing" (spec §5.2). */
  async labels(repo: string, opts: { token: string }): Promise<GithubResponse<{ name: string }[]>> {
    const bad = refuseRepo<{ name: string }[]>(repo, this.rate);
    if (bad !== null) return bad;
    return this.list<{ name: string }[]>(`${API}/repos/${repo}/labels?per_page=100`, opts);
  }

  /**
   * Every branch under `execute/` (#995), as git refs. One request however many items the poller asks about, and a conditional one: the answer carries an
   * ETag. `matching-refs` matches by PREFIX, so the trailing slash is load-bearing — without it `execute-foo` comes back too — and a deeper name
   * (`execute/12/x`) still does; the caller reads the names it knows and ignores the rest.
   */
  async executeRefs(repo: string, opts: { token: string; etag?: string | null }): Promise<GithubResponse<GithubRef[]>> {
    const bad = refuseRepo<GithubRef[]>(repo, this.rate);
    if (bad !== null) return bad;
    return this.list<GithubRef[]>(`${API}/repos/${repo}/git/matching-refs/heads/execute/`, opts);
  }

  /** Phase 2's ONE write to GitHub. A 422 means the label already exists —
   *  another machine's poller won the race — which is a success for a
   *  bootstrap whose whole contract is idempotence, and the poller treats it
   *  as one. */
  async createLabel(repo: string, label: { name: string; color: string; description: string }, opts: { token: string }): Promise<GithubResponse<unknown>> {
    const bad = refuseRepo<unknown>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<unknown>('POST', `${API}/repos/${repo}/labels`, { ...opts, body: label });
  }

  /** The next page of a paginated read, by the URL GitHub's own `Link` header
   *  gave — never a page number this client computed. Following the server's
   *  cursor is what keeps pagination correct while rows are being updated
   *  underneath it. Its host is still checked: a URL that is not on `API` is a
   *  failed read, never the end of the list, since a caller that stopped there
   *  would decide on part of it. */
  async page<T extends unknown[]>(url: string, opts: { token: string }): Promise<GithubResponse<T>> {
    const bad = refuseForeignPage<T>(url, this.rate);
    if (bad !== null) return bad;
    return this.list<T>(url, opts);
  }

  /* ---------------------------------------------------------------------
   * The write half (task-46, spec §6.2).
   *
   * Nine methods, each one request, each keeping this file's four rules: the
   * one constant host, the rate headers recorded from every response, and
   * nothing thrown on a status. That last rule is what the writer seam above
   * this file depends on — every refusal it reports (`not-found`, `conflict`,
   * `rate-limited`) is a status this client handed back as a value.
   *
   * `repo` is checked by `isRepo` before it is interpolated, in EVERY one of
   * them, and since #887 in the reads above too: their callers validate first,
   * but the check belongs in the one place it can never be forgotten. A repo that fails it answers `status: 0` and makes no
   * request at all — a value, exactly like a transport failure, rather than a
   * throw that would be the one exception to rule 3.
   * ------------------------------------------------------------------- */

  /** A new issue. 201 with the created issue; the `labels` array is what
   *  carries the section (`type:*`), a refactor's `kind:*` and `runner-fix`. */
  async createIssue(repo: string, fields: { title: string; body: string; labels: string[] }, opts: { token: string }): Promise<GithubResponse<GithubIssue>> {
    const bad = refuseRepo<GithubIssue>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<GithubIssue>('POST', `${API}/repos/${repo}/issues`, { ...opts, body: fields });
  }

  /**
   * A partial update of one issue. Every field this app ever patches, in one
   * method rather than five: `state`/`state_reason` close it, `body` is
   * groom's rewrite, `assignees` is the claim protocol's, `labels` is a
   * wholesale replacement nothing currently uses (the label verbs below are
   * the additive ones). A caller sends only the keys it means.
   */
  async updateIssue(
    repo: string,
    number: number,
    patch: { state?: string; state_reason?: string | null; body?: string; assignees?: string[]; labels?: string[] },
    opts: { token: string }
  ): Promise<GithubResponse<GithubIssue>> {
    const bad = refuseRepo<GithubIssue>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<GithubIssue>('PATCH', `${API}/repos/${repo}/issues/${number}`, { ...opts, body: patch });
  }

  /** The repo itself, for the one name GitHub knows it by now (#1028): a renamed repo still answers under the marker's old name, by a redirect `fetch` follows,
   *  so `full_name` is what tells its own issues from ones transferred away. */
  async repository(repo: string, opts: { token: string }): Promise<GithubResponse<{ full_name?: string }>> {
    const bad = refuseRepo<{ full_name?: string }>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<{ full_name?: string }>('GET', `${API}/repos/${repo}`, opts);
  }

  /** One issue, fresh off the network rather than out of the poller's cache —
   *  the `body` route's whole reason for existing. Optimistic concurrency needs
   *  the issue's `updated_at` AS IT IS NOW, and the cache is up to one poll
   *  interval old, so a cached read would compare against a stamp that may
   *  already have moved. */
  async issue(repo: string, number: number, opts: { token: string }): Promise<GithubResponse<GithubIssue>> {
    const bad = refuseRepo<GithubIssue>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<GithubIssue>('GET', `${API}/repos/${repo}/issues/${number}`, opts);
  }

  /** One pull request, for the one field the issues endpoint leaves off a PR row: its BASE. The poller asks it once per merged PR that references an issue
   *  still labelled `in-review` (#411), to tell a merge into the default branch — the work landed, the review is over — from one into a feature branch. */
  async pull(repo: string, number: number, opts: { token: string }): Promise<GithubResponse<GithubPull>> {
    const bad = refuseRepo<GithubPull>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<GithubPull>('GET', `${API}/repos/${repo}/pulls/${number}`, opts);
  }

  /**
   * The workflow runs on one commit — `GET /actions/runs?head_sha=`, newest first, one page of 100 — and one run's jobs on its latest attempt —
   * `/actions/runs/<id>/jobs?filter=latest` — and the commit's combined status (`/commits/<sha>/status`). The PR cache reads them only for a row whose
   * `statusCheckRollup` GitHub refused (`checksFromActions`, `pulls.service.ts`): no fine-grained PAT can be granted `Checks`, while `Actions: Read-only` and
   * `Commit statuses: Read-only` can, and these three need nothing else. `sha` arrives off GitHub's own answer, and is checked to be 40 lowercase hex before
   * it is interpolated anyway, as `repo` is — a value that fails answers `status: 0` and makes no request.
   *
   * `workflowRuns` and `commitStatus` take the optional `etag` `issueComments` takes (#709): the PR cache re-reads a refused head every TTL, and sends the
   * ETag of its last answer so a head nothing has happened to answers `304`, which GitHub does not count against the primary REST budget. `runJobs` takes
   * none — the cache reuses a completed run's jobs outright instead of asking (`readActions`, `pulls.service.ts`).
   */
  async workflowRuns(repo: string, sha: string, opts: { token: string; etag?: string | null }): Promise<GithubResponse<GithubWorkflowRuns>> {
    const bad = refuseRepo<GithubWorkflowRuns>(repo, this.rate) ?? refuseSha<GithubWorkflowRuns>(sha, this.rate);
    if (bad !== null) return bad;
    return this.request<GithubWorkflowRuns>('GET', `${API}/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`, opts);
  }

  async runJobs(repo: string, runId: number, opts: { token: string }): Promise<GithubResponse<GithubRunJobs>> {
    const bad = refuseRepo<GithubRunJobs>(repo, this.rate);
    if (bad !== null) return bad;
    if (!Number.isSafeInteger(runId) || runId < 1) return refusal<GithubRunJobs>(`not a workflow run id: ${runId}`, this.rate);
    return this.request<GithubRunJobs>('GET', `${API}/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100`, opts);
  }

  async commitStatus(repo: string, sha: string, opts: { token: string; etag?: string | null }): Promise<GithubResponse<GithubCombinedStatus>> {
    const bad = refuseRepo<GithubCombinedStatus>(repo, this.rate) ?? refuseSha<GithubCombinedStatus>(sha, this.rate);
    if (bad !== null) return bad;
    return this.request<GithubCombinedStatus>('GET', `${API}/repos/${repo}/commits/${sha}/status?per_page=100`, opts);
  }

  /** One account's permission on the repository (#595) — `GET /repos/{repo}/collaborators/{login}/permission`, whose `permission` is `admin`, `write`,
   *  `read` or `none` (GitHub folds `maintain` into `write` and `triage` into `read` there). The trust rule's evidence for a `MEMBER`/`COLLABORATOR`,
   *  whose association alone does not say they may write; `permissionVerdict` (`poller.service.ts`) maps the answer, a `404` meaning not a collaborator.
   *  `login` is URL-encoded because it arrives off a comment, not from this code. */
  async collaboratorPermission(repo: string, login: string, opts: { token: string }): Promise<GithubResponse<{ permission?: string }>> {
    const bad = refuseRepo<{ permission?: string }>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<{ permission?: string }>('GET', `${API}/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, opts);
  }

  /** One page of ONE issue's comments — the claim protocol's read. Paginated
   *  the way `issues` is: this returns a page and its `next` link, and the
   *  caller follows the cursor with `page()`. A per-issue read rather than the
   *  repository-wide one the poller makes, because the protocol has to see the
   *  comments posted in the last second, which no cache can promise.
   *
   *  Also the poller's per-issue reconcile (bug-55), which is why it takes the
   *  optional `etag` its two repo-wide siblings take: the poller re-checks every
   *  claimed issue on every tick, and a conditional read makes a quiet one a
   *  `304`. The protocol never passes one — it must see a fresh list. */
  async issueComments(repo: string, number: number, opts: { token: string; etag?: string | null }): Promise<GithubResponse<GithubComment[]>> {
    const bad = refuseRepo<GithubComment[]>(repo, this.rate);
    if (bad !== null) return bad;
    return this.list<GithubComment[]>(`${API}/repos/${repo}/issues/${number}/comments?per_page=${LIST_PAGE_SIZE}`, opts);
  }

  /** A new comment on an issue. 201 with the created comment — whose `id` is
   *  the claim protocol's ordering key, which is why the response body matters
   *  here and not only the status. */
  async createComment(repo: string, number: number, body: string, opts: { token: string }): Promise<GithubResponse<GithubComment>> {
    const bad = refuseRepo<GithubComment>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<GithubComment>('POST', `${API}/repos/${repo}/issues/${number}/comments`, { ...opts, body: { body } });
  }

  /** Rewrite one comment in place. The comment endpoint is repo-scoped and
   *  takes a COMMENT id, not an issue number — `/issues/comments/{id}`, which
   *  reads like a typo and is not. Editing rather than re-posting is what keeps
   *  one claim comment per session per issue, so an issue's timeline stays
   *  readable by a person. */
  async updateComment(repo: string, commentId: number, body: string, opts: { token: string }): Promise<GithubResponse<GithubComment>> {
    const bad = refuseRepo<GithubComment>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<GithubComment>('PATCH', `${API}/repos/${repo}/issues/comments/${commentId}`, { ...opts, body: { body } });
  }

  /** Remove one comment. 204, no body. The ONE thing the protocol ever deletes,
   *  and only ever a comment this same call chain posted seconds earlier — a
   *  claim that LOST the race, or one whose call failed before it knew and whose
   *  release GitHub did not take (#866). A claim that merely went stale is released, never
   *  deleted (spec §6.3 step 5). */
  async deleteComment(repo: string, commentId: number, opts: { token: string }): Promise<GithubResponse<unknown>> {
    const bad = refuseRepo<unknown>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<unknown>('DELETE', `${API}/repos/${repo}/issues/comments/${commentId}`, opts);
  }

  /** Add labels to an issue, leaving the ones already there alone — additive,
   *  unlike `updateIssue`'s `labels`, which replaces. The protocol wants the
   *  additive one: it sets `in-progress` on an issue whose `type:*` and `kind:*`
   *  labels are structure it must not touch. */
  async addLabels(repo: string, number: number, names: string[], opts: { token: string }): Promise<GithubResponse<unknown>> {
    const bad = refuseRepo<unknown>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<unknown>('POST', `${API}/repos/${repo}/issues/${number}/labels`, { ...opts, body: { labels: names } });
  }

  /**
   * Remove one label from an issue.
   *
   * A 404 here means the label was not on the issue, which is a SUCCESS for
   * every caller this has — each one's contract is "the label is not there",
   * and it is not there. The status is handed back honestly (404) rather than
   * rewritten to 200; the judgement belongs to the writer, which is where it is
   * made and tested. Two sessions releasing the same claim, or a release of a
   * claim whose `in-progress` a person already removed by hand, both land here.
   *
   * The name is URL-encoded: label names legitimately contain `:` and spaces,
   * and this one goes in a path segment.
   */
  async removeLabel(repo: string, number: number, name: string, opts: { token: string }): Promise<GithubResponse<unknown>> {
    const bad = refuseRepo<unknown>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request<unknown>('DELETE', `${API}/repos/${repo}/issues/${number}/labels/${encodeURIComponent(name)}`, opts);
  }

  /**
   * Merge one pull request — the PRs page's merge (Plan B). `sha` is the head the page read: GitHub answers `409` when the head has moved since, so a merge
   * can never land a commit nobody looked at. `405` is GitHub's "not mergeable" (protection, required checks, already merged) and comes back as the value it
   * is; the caller re-reads the PR to tell an already-merged one from a refusal. The method is GitHub's own word (`squash` / `merge` / `rebase`).
   */
  async mergePull(
    repo: string,
    number: number,
    body: { merge_method: MergeMethod; sha: string },
    opts: { token: string }
  ): Promise<GithubResponse<{ sha: string; merged: boolean; message: string }>> {
    const bad = refuseRepo<{ sha: string; merged: boolean; message: string }>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request('PUT', `${API}/repos/${repo}/pulls/${number}/merge`, { ...opts, body });
  }

  /**
   * GitHub's update-branch — merge the base into the head on GitHub's side, never a rebase and never local git. `202` means GitHub accepted it and will do
   * it asynchronously; `expected_head_sha` makes a head that moved since the read a `422` instead of an update of a branch nobody looked at.
   */
  async updatePullBranch(repo: string, number: number, expectedHeadSha: string, opts: { token: string }): Promise<GithubResponse<{ message: string }>> {
    const bad = refuseRepo<{ message: string }>(repo, this.rate);
    if (bad !== null) return bad;
    return this.request('PUT', `${API}/repos/${repo}/pulls/${number}/update-branch`, { ...opts, body: { expected_head_sha: expectedHeadSha } });
  }

  /**
   * A read whose answer is a list: `request`, plus the one thing only a list read can check — a 2xx whose JSON is not an array is as unreadable as one that
   * does not parse (#865). An empty array is a success: "no rows" is an answer, and the only one that may empty a cache.
   */
  private async list<T extends unknown[]>(url: string, opts: { token: string; etag?: string | null }): Promise<GithubResponse<T>> {
    const res = await this.request<T>('GET', url, opts);
    return res.status >= 200 && res.status < 300 && !Array.isArray(res.data) ? unreadable<T>(res.status, res.rate) : res;
  }

  private async request<T>(
    method: string,
    url: string,
    opts: { token: string; etag?: string | null; body?: unknown; pool?: Pool }
  ): Promise<GithubResponse<T>> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${opts.token}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'backlog-manager'
    };
    // The conditional request. A matching ETag answers `304` with no body and
    // costs nothing against the hourly limit, which is what makes a 15-second
    // poll affordable at all (spec §5.1's budget).
    if (opts.etag) headers['if-none-match'] = opts.etag;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';

    // Rule 4. One deadline both awaits below are raced against — the headers
    // and the body together — cleared in the `finally` however the call ends.
    // The race itself is `startDeadline`'s (outbound.util.ts, #705), message
    // and all; why it is a value rather than a wrapper is GitHub's shape.
    const deadline = startDeadline(GITHUB_TIMEOUT_MS, () => new Error(`timed out after ${GITHUB_TIMEOUT_MS} ms`));
    try {
      const init = { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), signal: deadline.signal };
      return await this.exchange<T>(url, init, opts.pool ?? 'rest', deadline);
    } finally {
      deadline.clear();
    }
  }

  /** The request itself, under `request`'s deadline: `fetch`, the rate headers, the body. Split out only so the deadline's `finally` wraps every exit. */
  private async exchange<T>(url: string, init: RequestInit & { signal: AbortSignal }, pool: Pool, deadline: Deadline): Promise<GithubResponse<T>> {
    const rate = (): RateLimit => (pool === 'graphql' ? this.graphqlRate : this.rate);
    // A transport failure is a state, not an exception: the poller records
    // `access: 'error'` with this message and tries again on the next tick,
    // exactly as it would for a 500. Nothing above this needs a try/catch.
    // The message is `transportMessage`'s, the Jira and GitLab clients' own
    // (#643): undici's bare `fetch failed` with its `cause` appended, so the
    // card says `getaddrinfo ENOTFOUND api.github.com` rather than nothing.
    const transport = (e: unknown): GithubResponse<T> => ({
      status: 0,
      data: null,
      etag: null,
      next: null,
      retryAfter: null,
      secondary: false,
      error: transportMessage(e),
      rate: rate(),
      ...(init.signal.aborted ? { timedOut: true } : {})
    });

    let res: Response;
    try {
      res = await raceDeadline(this.fetchImpl(url, init), deadline);
    } catch (e) {
      return transport(e);
    }

    // Recorded BEFORE any status branch, so a 304, a 403 and a 200 all keep
    // the card's numbers moving (rule 2).
    this.record(res.headers, pool);
    this.tally(init.method ?? 'GET', url, pool, res.status);

    const retryAfter = numberHeader(res.headers.get('retry-after'));
    const etag = res.headers.get('etag');
    const next = nextLink(res.headers.get('link'));

    if (res.status === 304) {
      return { status: 304, data: null, etag, next, retryAfter, secondary: false, error: null, rate: rate() };
    }

    // A read answered 2xx is only as good as its body. A write is not: a POST or a PATCH that answered 2xx has landed whatever its body looks like, and
    // `status: 0` would invite a second one — so a write keeps its status with `data: null`, and its callers check for that. GraphQL is a
    // POST, so its queries keep theirs too.
    const read = res.ok && (init.method ?? 'GET') === 'GET';

    let data: T | null = null;
    let secondary = false;
    let error: string | null = null;
    // A body is read for every other status, including the failures: GitHub's
    // error bodies carry the sentence the Sources card shows, and the
    // secondary-limit bit can only be read from the message.
    let text: string;
    try {
      text = await raceDeadline(res.text(), deadline);
    } catch (e) {
      // Out of time mid-body is the request not completing, so it reads as
      // the transport failure a stalled `fetch` is, whatever the method. A
      // body that breaks off for any other reason fails a 2xx READ the same
      // way (`unreadable`); a write, and any non-2xx, keeps its status.
      if (init.signal.aborted) return transport(e);
      if (read) return unreadable<T>(res.status, rate());
      return { status: res.status, data: null, etag, next, retryAfter, secondary: false, error: e instanceof Error ? e.message : String(e), rate: rate() };
    }
    try {
      const parsed = text === '' ? null : (JSON.parse(text) as unknown);
      if (res.ok) {
        data = parsed as T;
      } else {
        const message = typeof (parsed as { message?: unknown })?.message === 'string' ? (parsed as { message: string }).message : `HTTP ${res.status}`;
        error = message;
        secondary = /secondary rate limit/i.test(message);
      }
    } catch (e) {
      if (read) return unreadable<T>(res.status, rate());
      error = e instanceof Error ? e.message : String(e);
    }

    return { status: res.status, data, etag, next, retryAfter, secondary, error, rate: rate() };
  }

  private record(headers: Headers, pool: Pool): void {
    const last = pool === 'graphql' ? this.lastGraphqlRate : this.lastRate;
    const limit = numberHeader(headers.get('x-ratelimit-limit'));
    const remaining = numberHeader(headers.get('x-ratelimit-remaining'));
    const reset = numberHeader(headers.get('x-ratelimit-reset'));
    // Field by field rather than wholesale: a response that carries only some
    // of the three must not blank the others, since the card reads all three
    // together and a half-updated reading is worse than a slightly old one.
    const next: RateLimit = {
      limit: limit ?? last.limit,
      remaining: remaining ?? last.remaining,
      reset: reset ?? last.reset
    };
    if (pool === 'graphql') this.lastGraphqlRate = next;
    else this.lastRate = next;
  }

  /** One answered request into its pool's window (`callStats`). Reads the rate `record` just stored, so it must run after it. */
  private tally(method: string, url: string, pool: Pool, status: number): void {
    const rate = pool === 'graphql' ? this.lastGraphqlRate : this.lastRate;
    const slot = this.windows[pool];
    // A new window only when the reset moves FORWARD by more than `WINDOW_JITTER_S`: GitHub's `x-ratelimit-reset` wobbles by a second between answers
    // inside one window (…664, …665, …664 on 2026-12-10), and rotating on any difference threw the tally away on every wobble.
    const fresh = rate.reset !== null && (slot.current?.reset ?? null) !== null && rate.reset > (slot.current!.reset as number) + WINDOW_JITTER_S;
    if (slot.current === null || fresh) {
      if (slot.current !== null) slot.previous = slot.current;
      slot.current = { reset: rate.reset, limit: rate.limit, remaining: rate.remaining, total: 0, tallies: new Map() };
      slot.warned = false;
    }
    const w = slot.current;
    // A window opened by an answer without rate headers (a 502 from GitHub's edge right after a boot) takes the first reset a later answer brings (#1028).
    // Left `null`, `fresh` above has nothing to measure a move against, so the window never turned and `warned` was spent for the life of the process.
    w.reset ??= rate.reset;
    w.limit = rate.limit;
    w.remaining = rate.remaining;
    w.total += 1;
    const { route, repo } = routeOf(method, url);
    const key = `${route} ${repo ?? ''}`;
    const row = w.tallies.get(key) ?? { route, repo, calls: 0, notModified: 0 };
    row.calls += 1;
    if (status === 304) row.notModified += 1;
    w.tallies.set(key, row);
    // Once per window, the moment the budget is gone: the log is the record that outlives the process, and the top rows are what the next hour's
    // investigation needs. GraphQL's own exhaustion is a `RATE_LIMITED` the poller already reports; REST's is the one that went unexplained.
    if (pool === 'rest' && !slot.warned && rate.remaining === 0) {
      slot.warned = true;
      const top = this.callStats()
        .rest.current!.tallies.slice(0, 10)
        .map((t) => `${t.route} ${t.repo ?? '-'} ${t.calls}`)
        .join('; ');
      console.warn(`GitHub REST budget exhausted (limit ${rate.limit ?? '?'}): this server sent ${w.total} this window. Top: ${top}`);
    }
  }
}

/** How far GitHub's `x-ratelimit-reset` may drift inside one window, in seconds, before `tally` reads it as a new window. Windows are an hour apart. */
export const WINDOW_JITTER_S = 60;

/** A pool's rate window as `tally` keeps it; `CallWindow` is its read-only view. */
interface Window {
  reset: number | null;
  limit: number | null;
  remaining: number | null;
  total: number;
  tallies: Map<string, CallTally>;
}

/** One route template on one repo (`repo: null` for a route that names none, `/user` and `/graphql`). */
export interface CallTally {
  route: string;
  repo: string | null;
  calls: number;
  notModified: number;
}

export interface CallWindow {
  /** GitHub's `x-ratelimit-reset` for this window, Unix seconds. */
  reset: number | null;
  limit: number | null;
  /** The last answer's remaining: `limit - remaining` is what the whole token spent, `total` what this server did. */
  remaining: number | null;
  total: number;
  tallies: CallTally[];
}

/**
 * A request URL as a route template and the repo it names: `GET /repos/:repo/issues/:n/comments` on `futin/x`. Numbers are `:n`, a 40-hex commit is `:sha`
 * and a label name is `:name`, so a route is one row however many issues it touched; the query string is dropped. Exported for its test.
 */
export function routeOf(method: string, url: string): { route: string; repo: string | null } {
  const path = url.startsWith(API) ? url.slice(API.length) : url;
  const parts = path.split('?')[0].split('/').filter((p) => p !== '');
  let repo: string | null = null;
  if (parts[0] === 'repos' && parts.length >= 3) {
    repo = `${parts[1]}/${parts[2]}`;
    parts.splice(1, 2, ':repo');
  }
  const template = parts.map((p, i) => {
    if (p === ':repo') return p;
    if (i > 0 && parts[i - 1] === 'labels' && parts[i - 2] !== ':repo') return ':name';
    if (/^\d+$/.test(p)) return ':n';
    if (/^[0-9a-f]{40}$/.test(p)) return ':sha';
    return p;
  });
  return { route: `${method.toUpperCase()} /${template.join('/')}`, repo };
}

/**
 * Every method's repo guard — and `pulls.query.ts`'s, which splits the repo into GraphQL variables only after it passes (exported for that one
 * caller): `null` when the repo is fine, and otherwise
 * the response a caller gets INSTEAD of a request being made.
 *
 * `status: 0` rather than a throw, because rule 3 at the top of this file has
 * no exceptions: every outcome a caller has to branch on is a value, and a
 * transport failure already uses this exact shape. The message names the field
 * so a writer's `upstream` refusal reads as something an operator can fix (a
 * typo in a committed `backlog/source.json`) rather than as a network blip.
 */
export function refuseRepo<T>(repo: string, rate: RateLimit): GithubResponse<T> | null {
  if (isRepo(repo)) return null;
  return refusal<T>(`not an owner/name repository: ${JSON.stringify(repo)}`, rate);
}

/** `refuseRepo`'s sibling for a commit sha: `null` for 40 lowercase hex, else the same no-request refusal. */
function refuseSha<T>(sha: string, rate: RateLimit): GithubResponse<T> | null {
  return typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha) ? null : refusal<T>(`not a commit sha: ${JSON.stringify(sha)}`, rate);
}

/** `refuseRepo`'s sibling for the one URL this file does not build, a next page's: `null` when it is on `API`, else the same no-request refusal. The parsed
 *  origin is compared, never a string prefix, which `https://api.github.com.example.com` and `https://api.github.com@example.com` would both pass. */
function refuseForeignPage<T>(url: string, rate: RateLimit): GithubResponse<T> | null {
  if (URL.canParse(url) && new URL(url).origin === API) return null;
  return refusal<T>(`the next page is not on ${API}, so it was not read`, rate);
}

/** A call refused before any request, and an answer that was no answer (`unreadable`): `status: 0`, the transport failure's shape, the reason as `error`. */
function refusal<T>(error: string, rate: RateLimit): GithubResponse<T> {
  return { status: 0, data: null, etag: null, next: null, retryAfter: null, secondary: false, error, rate };
}

/**
 * A GET answered 2xx with a body that broke off or did not parse (#865): the transport failure a timeout is, because the read did not succeed. `etag: null`
 * is the half that matters most — an ETag kept from an answer nobody could read earns a `304` over the cache that answer never filled.
 */
function unreadable<T>(status: number, rate: RateLimit): GithubResponse<T> {
  return refusal<T>(`GitHub answered ${status} with a body that could not be read`, rate);
}

/** `<https://api.github.com/...>; rel="next", <...>; rel="last"` → the next
 *  URL, or `null` on the last page. */
function nextLink(link: string | null): string | null {
  if (link === null) return null;
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part.trim());
    if (m) return m[1];
  }
  return null;
}

/**
 * The fields of an issue this app reads, and nothing else. A narrow shape
 * rather than a generated client: every field here is one the mapping table in
 * spec §5.3 names, so a reader of `map-issue.ts` can see the whole input
 * without leaving these two files.
 *
 * `pull_request` is present exactly when the row is a PR, which the issues
 * endpoint returns alongside real issues. The mapper reads only whether it is
 * there; the poller's PR index (#411) also reads `merged_at`, the one fact the
 * issues endpoint carries about a merge — the base it merged into is not on
 * the row, and is `pull()`'s to answer.
 */
export interface GithubIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  /** The API URL of the repo the issue is in, which is how the presence check (#1028) sees a transfer: GitHub redirects the old number to the new repo and
   *  `fetch` follows, so the read answers `200` with another repo's issue. Optional because only a hand-built issue carries none. */
  repository_url?: string;
  state: string;
  state_reason?: string | null;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  labels: ({ name: string } | string)[];
  assignees?: { login: string }[] | null;
  pull_request?: { url?: string; merged_at?: string | null } | null;
  /** The issue's AUTHOR — the login `mapIssue` hands the trust rule (#595), since a `MEMBER`/`COLLABORATOR` author is trusted only once their permission
   *  was read as write. GitHub returns it on every issue; `null` for a deleted account. */
  user?: { login: string } | null;
  /** The issue AUTHOR's relationship to the repository, as GitHub states it on every issue it returns — `GithubComment.author_association`'s vocabulary.
   *  `mapIssue` reads it (#341): only the author and accounts with write access can edit an issue body, so an author `trustedAssociation` does not trust —
   *  outside `OWNER`, or a `MEMBER`/`COLLABORATOR` without a write permission read (#595) — is the one case whose body nobody trusted wrote. Optional,
   *  and absent read as "not stated", for the comment field's reason: only a hand-built issue carries none. */
  author_association?: string;
}

/** One page of a commit's workflow runs, newest first — only the fields `actionsChecks` (`pulls.query.ts`) reads. `total_count` is every run on the commit,
 *  so a count above the page's length says the page is not the whole answer. `run_attempt` is what tells a re-run's jobs from the first attempt's under the
 *  same run id; GitHub sends it on every run, and it is optional only because this type is a reading — a run without one never has its jobs reused (#709). */
export interface GithubWorkflowRuns {
  total_count: number;
  workflow_runs: { id: number; workflow_id: number; event: string; status: string | null; conclusion: string | null; run_attempt?: number }[];
}

/** One page of a run's jobs on its latest attempt; `total_count` as above. A job is what the Checks API calls a check run. */
export interface GithubRunJobs {
  total_count: number;
  jobs: { id: number; name: string; status: string; conclusion: string | null }[];
}

/** A commit's combined status: GitHub keeps the newest status per context, and `total_count` counts the contexts. */
export interface GithubCombinedStatus {
  state: string;
  total_count: number;
  statuses: { context: string; state: string }[];
}

/** One git ref as `matching-refs` answers it (#995) — the full name, `refs/heads/…`, is all the poller reads. */
export interface GithubRef {
  ref: string;
}

/** The pull-request fields the review lift reads (#411): where it merged, and what the repo's default branch is — both on `base`, so one GET answers both. */
export interface GithubPull {
  number: number;
  base?: { ref?: string; repo?: { default_branch?: string } | null } | null;
}

/**
 * The comment fields the claim protocol reads (task-46). Written by the poller
 * since phase 2 — see `comments()` above for why the call was made a phase
 * before anything read it.
 *
 * `id` carries more weight than the rest and is worth naming: it is the
 * protocol's ORDERING key. GitHub assigns comment ids monotonically, so the
 * lowest live claim's id is the one posted first, and that is what lets two
 * machines pick the same winner with no lock between them (see
 * `server/src/tracker/claim.ts`).
 */
export interface GithubComment {
  id: number;
  issue_url: string;
  body: string | null;
  /** Where a person opens this comment. Carried so a refusal can point at the
   *  claim that won, and so `comment`'s 201 can answer with a URL. */
  html_url: string;
  user?: { login: string } | null;
  /** The author's relationship to the repository, as GitHub states it on every comment it returns — `OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`,
   *  `NONE` and a few more. `readMarked` reads it for every `bm:` marker (#266, #914): on a public repo anybody may comment, and only the first three can be
   *  a session of ours — the last two only when their repository permission was read as write (#595), since neither association implies it.
   *  Optional because a comment this code builds by hand carries none, and absent is read as "not stated", never as an outsider. */
  author_association?: string;
  created_at: string;
  updated_at: string;
}
