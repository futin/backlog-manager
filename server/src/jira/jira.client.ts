import type { AdfDoc } from './adf';
import { numberHeader, raceDeadline, startDeadline, transportMessage } from '../outbound.util';

/**
 * A thin client over `fetch` for the dozen endpoints of Jira Cloud's REST API this app reads and — since Jira phase 3 — the two it writes, `PUT issue/{key}/assignee`
 * and `POST issue/{key}/transitions` (spec §3, §6 and §8), plus the mention reply's `POST issue/{key}/comment` (Jira › Mentions). Its own file, no Nest
 * decorators
 * and no injected dependencies beyond `fetch`, so a test can construct one over `FakeJira.fetch` and drive every branch without standing a module up — the
 * branches that are hard to reach are the failure ones (a 429 window, a 401 mid-sweep, a deadline), and those are exactly the ones a live Jira can never
 * schedule. It is the shape of `tracker/github.client.ts`: nothing here throws on an HTTP status, and every failure is a value the caller branches on.
 *
 * Four rules this file holds and its callers therefore do not have to:
 *
 * 1. **Every call goes through the API gateway** — `https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3/…` (P14) — because that is the one address a
 *    scoped API token (the kind Atlassian now issues by default) can reach; a classic token works there too, so the server never has to know which it holds
 *    to make a read. The two exceptions are `tenantInfo` and `myselfAtSite`, below, and both are asked on purpose.
 * 2. **`tenant_info` is unauthenticated.** `GET https://<site>/_edge/tenant_info` answers `{ cloudId }` to anyone who can name the site, which is exactly
 *    what lets the server turn a hostname into the gateway path without a credential in that first request. It is not a validation of the site — the
 *    operator's own configuration names it, and `myselfAtSite` later sends credentials to it by design. It carries no `authorization` header at all.
 * 3. **The token sits in one header and nowhere else.** `authorization: Basic base64(email:token)` is built in one place (`headers`), never logged, never in
 *    a URL, never in an error message — a `message` here is Jira's own sentence, the transport error's or this file's, none of which can contain it. The
 *    call log a test reads (`FakeJira.calls`) is how the suite proves it (§10).
 * 4. **Calls are counted here**, at the one place every request passes, so the board chip's CALLS meter (§6) cannot disagree with what was actually sent:
 *    `tenantInfo` and the boot probe count like any other, and `takeCalls()` returns and resets so the poller can report a per-tick figure.
 *
 * Every call carries a `JIRA_TIMEOUT_MS` deadline — a `setTimeout` plus an `AbortController`, not `AbortSignal.timeout`. The signal form fires off a real
 * timer jest's fake timers never advance, and its message is `aborted due to timeout`; owning the timer makes the deadline testable and the message ours
 * (`timed out after 10000 ms`). It is also raced against the call rather than relying on the signal alone, so a `fetch` that ignores its signal still ends.
 */

/** The one gateway host (rule 1). Not configurable on purpose: "where can this call go" is answered by reading this file. */
const GATEWAY_HOST = 'https://api.atlassian.com';

/** The bound on every call, and the one `runGit` already uses: a Jira that does not answer in ten seconds is `unreachable`, not a hung poll. */
export const JIRA_TIMEOUT_MS = 10_000;

/** What every call needs but `tenantInfo`. `cloudId` is the gateway path segment, from `tenantInfo`; `site` is only used by the one site-URL probe. */
export interface JiraAuth {
  site: string;
  email: string;
  token: string;
  cloudId: string;
}

/**
 * One response, normalised. `data` is `null` for an empty body (a 204, or a 200 with none), for any non-2xx, and for a WRITE's 2xx whose body is not JSON. A
 * READ's 2xx whose non-empty body is not JSON is `status: 0` (#865): it did not succeed, and read as a success it emptied a board and told the mention reply
 * its comment never landed.
 */
export interface JiraResponse<T> {
  /** HTTP status, or `0` for a transport failure, a timeout, or a read answered 2xx with a non-empty body that is not JSON. */
  status: number;
  data: T | null;
  /** Jira's own sentence for a failure (`errorMessages`, then `errors`), `Jira answered <status>` when it sent none; for `0` the transport error's
   *  text, or this client's own sentence for an unreadable read; `null` on a success. */
  message: string | null;
  /** `Retry-After` in seconds, when the response carried one. */
  retryAfter: number | null;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The gateway's REST root for one cloud id (rule 1). */
export function gatewayBase(cloudId: string): string {
  return `${GATEWAY_HOST}/ex/jira/${cloudId}/rest/api/3`;
}

/** The site's own REST root — used only by `myselfAtSite`, the boot probe that tells a classic token from a scoped one. */
export function siteBase(site: string): string {
  return `https://${site}/rest/api/3`;
}

/**
 * A value the SERVER puts into JQL, as a double-quoted string with `\` and `"` backslash-escaped (§10). `key = ${jqlString(key)}` is the only way this codebase
 * interpolates into a query. The escaping is also what makes `"` and `\` searchable at all rather than a 400. Keys are checked with `isJiraKey` as well, but
 * the quoting does not rely on it: a walk's keys come out of Jira's own response, and the roots search is free text, where an unquoted `x" OR project = SECRET`
 * would be a query nobody wrote, run with this server's credentials.
 *
 * A person's own JQL (a saved query, the board sheet's check line) is passed verbatim and never goes through here: a filter that silently differs from the one
 * typed is worse than one Jira rejects out loud.
 */
export function jqlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export class JiraClient {
  private callCount = 0;

  /** `fetch` by default; a fake in tests, injected through the constructor so two suites can never share one. */
  constructor(private readonly fetchImpl: FetchLike = fetch) {}

  /** Calls made since the last `takeCalls`, `tenantInfo` included (rule 4). */
  get calls(): number {
    return this.callCount;
  }

  /** The count, and zero — what the poller reads once per tick. */
  takeCalls(): number {
    const n = this.callCount;
    this.callCount = 0;
    return n;
  }

  /** `{ cloudId }` for a site, with no credential sent (rule 2). */
  async tenantInfo(site: string): Promise<JiraResponse<{ cloudId: string }>> {
    return this.request('GET', `https://${site}/_edge/tenant_info`, null);
  }

  /** The server's `deploymentType` — `Cloud` is the only thing this app supports (P13). */
  async serverInfo(auth: JiraAuth): Promise<JiraResponse<{ deploymentType?: string }>> {
    return this.request('GET', `${gatewayBase(auth.cloudId)}/serverInfo`, auth);
  }

  /** The identity the credentials resolve to, through the gateway. */
  async myself(auth: JiraAuth): Promise<JiraResponse<{ accountId: string; displayName: string }>> {
    return this.request('GET', `${gatewayBase(auth.cloudId)}/myself`, auth);
  }

  /** The same question asked of the SITE's own URL: a classic token answers 200 there and a scoped one 401, which is how `tokenKind` is decided (P14). */
  async myselfAtSite(auth: JiraAuth): Promise<JiraResponse<{ accountId: string; displayName: string }>> {
    return this.request('GET', `${siteBase(auth.site)}/myself`, auth);
  }

  /** Every field on the site, for the sprint field's discovery (P4). */
  async fields(auth: JiraAuth): Promise<JiraResponse<{ id: string; name: string; schema?: { custom?: string } }[]>> {
    return this.request('GET', `${gatewayBase(auth.cloudId)}/field`, auth);
  }

  /**
   * One page of the enhanced JQL search. `nextPageToken` is sent only when there is one — the first page has none, and a body that carried `undefined`
   * would be a different request to a fake that compares bodies.
   */
  async search(
    auth: JiraAuth,
    body: { jql: string; fields: string[]; maxResults: number; nextPageToken?: string }
  ): Promise<JiraResponse<{ issues: unknown[]; isLast: boolean; nextPageToken?: string }>> {
    const payload: Record<string, unknown> = { jql: body.jql, fields: body.fields, maxResults: body.maxResults };
    if (body.nextPageToken !== undefined) payload.nextPageToken = body.nextPageToken;
    return this.request('POST', `${gatewayBase(auth.cloudId)}/search/jql`, auth, payload);
  }

  /** One issue with the subset of fields asked for. */
  async issue(auth: JiraAuth, key: string, fields: string[]): Promise<JiraResponse<{ id: string; key: string; fields: Record<string, unknown> }>> {
    return this.request('GET', `${gatewayBase(auth.cloudId)}/issue/${encodeURIComponent(key)}?fields=${encodeURIComponent(fields.join(','))}`, auth);
  }

  /**
   * An issue's newest comments: `orderBy=-created` puts the newest first, so `maxResults` is "the last N" and `total` says how many there are in all — the
   * mentions check reads it when the inline page a search carries (the newest 20) cannot be trusted to hold the answer.
   */
  async comments(auth: JiraAuth, key: string, maxResults: number): Promise<JiraResponse<{ comments: unknown[]; total: number }>> {
    return this.request('GET', `${gatewayBase(auth.cloudId)}/issue/${encodeURIComponent(key)}/comment?orderBy=-created&maxResults=${maxResults}`, auth);
  }

  /** The transitions an issue offers right now — a read, and the list `transition` below is checked against by its caller (Jira phase 3, spec §8). */
  async transitions(auth: JiraAuth, key: string): Promise<JiraResponse<{ transitions: unknown[] }>> {
    return this.request('GET', `${gatewayBase(auth.cloudId)}/issue/${encodeURIComponent(key)}/transitions`, auth);
  }

  /**
   * An issue's current status and the transitions it offers, in ONE call: `GET issue/{key}?fields=status&expand=transitions`, which carries the same list
   * `transitions` above reads as a top-level `transitions` beside `fields`. The board's drag reads it on every lift, so it is one round trip rather than the
   * issue detail's three; the status rides along because a transition list is relative to the status the issue has NOW, which a polled card may trail.
   */
  async statusAndTransitions(
    auth: JiraAuth,
    key: string
  ): Promise<JiraResponse<{ key: string; fields: Record<string, unknown>; transitions?: unknown[] }>> {
    return this.request('GET', `${gatewayBase(auth.cloudId)}/issue/${encodeURIComponent(key)}?fields=status&expand=transitions`, auth);
  }

  /**
   * Assigns an issue (Jira phase 3, spec §8): `PUT issue/{key}/assignee` with `{ accountId }`, a 204 with no body on success. This is a WRITE — the first
   * two this client makes, with `transition` — and the caller owns the one rule it cannot enforce from here: never pass an `accountId` that is not known.
   * Jira reads `{ accountId: null }` as UNASSIGN, so a caller that handed this a missing identity would silently clear the assignee instead of setting it.
   */
  async assign(auth: JiraAuth, key: string, accountId: string): Promise<JiraResponse<null>> {
    return this.request('PUT', `${gatewayBase(auth.cloudId)}/issue/${encodeURIComponent(key)}/assignee`, auth, { accountId }, 'write');
  }

  /**
   * Moves an issue through one of the transitions it offers (Jira phase 3, spec §8): `POST issue/{key}/transitions` with `{ transition: { id } }`, a 204 with
   * no body on success. Whether `transitionId` is offered right now is the caller's check, made against a fresh `transitions` read — Jira would refuse a
   * stale id with a 400 anyway, but the caller says so in its own words and without spending the write.
   */
  async transition(auth: JiraAuth, key: string, transitionId: string): Promise<JiraResponse<null>> {
    const url = `${gatewayBase(auth.cloudId)}/issue/${encodeURIComponent(key)}/transitions`;
    return this.request('POST', url, auth, { transition: { id: transitionId } }, 'write');
  }

  /**
   * Adds a comment (Jira › Mentions, Post reply): `POST issue/{key}/comment` with `{ body }`, an ADF document, answered 201 with the new comment's `id` and
   * `created`. The third write this client makes and the only one that ADDS text to Jira; its one caller is `JiraPollerService.postReply`, reached only from
   * the person's Post reply click (`POST /api/jira/mentions/reply`) — no session, schedule or retry. The token needs `write:comment:jira` for it, a scope
   * the reads and the other two writes never asked for, which is why the route names it on a 401/403.
   *
   * `parentId` threads the comment under that one, as Jira's own "Reply" on a comment does. The v3 reference documents no such field, but Jira Cloud takes
   * it on this POST and echoes it on every read (probed 2026-12-03: 201, and the comment came back with `parentId`), as a NUMBER — so a numeric id is sent
   * as one, and anything else is left off and the comment posts unthreaded. The caller owns the fallback should Jira ever refuse the field.
   */
  async addComment(auth: JiraAuth, key: string, body: AdfDoc, parentId?: string): Promise<JiraResponse<{ id: string; created: string }>> {
    const parent = parentId !== undefined && /^[1-9]\d*$/.test(parentId) ? Number(parentId) : undefined;
    const payload = parent !== undefined && Number.isSafeInteger(parent) ? { body, parentId: parent } : { body };
    return this.request('POST', `${gatewayBase(auth.cloudId)}/issue/${encodeURIComponent(key)}/comment`, auth, payload, 'write');
  }

  /**
   * A project's workflow statuses, grouped by issue type — `[{ name: <type>, statuses: [{ name, statusCategory: { key } }] }]`. The Status filter's catalogue
   * (`JiraPollerService.boardStatuses`): the one source of a status no loaded ticket sits in.
   */
  async projectStatuses(auth: JiraAuth, project: string): Promise<JiraResponse<unknown[]>> {
    return this.request('GET', `${gatewayBase(auth.cloudId)}/project/${encodeURIComponent(project)}/statuses`, auth);
  }

  /** One page of projects, fifty at a time from `startAt` — never by the `nextPage` URL Jira returns, so Basic auth is never sent to an address a response body
   *  chose. */
  async projects(auth: JiraAuth, startAt: number): Promise<JiraResponse<{ values: { key: string; name: string }[]; isLast: boolean }>> {
    return this.request('GET', `${gatewayBase(auth.cloudId)}/project/search?startAt=${startAt}&maxResults=50`, auth);
  }

  /** Validates a person's JQL without running it: `strict` is what makes an unknown field an error rather than a silent empty result. */
  async parseJql(auth: JiraAuth, jql: string): Promise<JiraResponse<{ queries: { errors?: string[] }[] }>> {
    return this.request('POST', `${gatewayBase(auth.cloudId)}/jql/parse?validation=strict`, auth, { queries: [jql] });
  }

  /** How many issues a JQL would match — an estimate, which is all a "showing 200 of N" line needs. */
  async approximateCount(auth: JiraAuth, jql: string): Promise<JiraResponse<{ count: number }>> {
    return this.request('POST', `${gatewayBase(auth.cloudId)}/search/approximate-count`, auth, { jql });
  }

  /**
   * The one place a request is made: counts it, builds its headers (rule 3), puts a deadline on it, and turns whatever happened into a `JiraResponse`.
   * `auth: null` is `tenantInfo`'s — no `authorization` header at all.
   *
   * `kind` decides only what a 2xx whose non-empty body is not JSON means (#865). It is said by the caller rather than read off the method, because `search`,
   * the count and the JQL check are reads sent as POSTs. A `write` keeps its status — it landed, and `0` would invite a second one. A body that breaks off
   * is the transport failure below for both kinds, so a write can still answer `0` after landing.
   */
  private async request<T>(method: string, url: string, auth: JiraAuth | null, body?: unknown, kind: 'read' | 'write' = 'read'): Promise<JiraResponse<T>> {
    this.callCount += 1;
    const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'backlog-manager' };
    if (auth !== null) headers.authorization = `Basic ${Buffer.from(`${auth.email}:${auth.token}`).toString('base64')}`;
    if (body !== undefined) headers['content-type'] = 'application/json';

    // The deadline race is `startDeadline`'s (outbound.util.ts, #705), message and all.
    const deadline = startDeadline(JIRA_TIMEOUT_MS, () => new Error(`timed out after ${JIRA_TIMEOUT_MS} ms`));
    const call = (async (): Promise<{ status: number; text: string; retryAfter: number | null }> => {
      const res = await this.fetchImpl(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: deadline.signal });
      return { status: res.status, text: await res.text(), retryAfter: numberHeader(res.headers.get('retry-after')) };
    })();

    let got: { status: number; text: string; retryAfter: number | null };
    try {
      got = await raceDeadline(call, deadline);
    } catch (e) {
      // A transport failure or a timeout is a state, not an exception: the poller records `unreachable` with this message and tries again next tick.
      return { status: 0, data: null, message: transportMessage(e), retryAfter: null };
    } finally {
      deadline.clear();
    }

    let parsed: unknown = null;
    let parseable = true;
    if (got.text !== '') {
      try {
        parsed = JSON.parse(got.text);
      } catch {
        parseable = false;
      }
    }
    if (got.status >= 200 && got.status < 300) {
      if (!parseable && kind === 'read') {
        return { status: 0, data: null, message: `Jira answered ${got.status} with a body that could not be read`, retryAfter: null };
      }
      return { status: got.status, data: parseable ? (parsed as T | null) : null, message: null, retryAfter: got.retryAfter };
    }
    return { status: got.status, data: null, message: errorMessage(got.status, parseable ? parsed : null), retryAfter: got.retryAfter };
  }
}

/**
 * Jira's own sentence for a failure: `errorMessages` first, then `errors` as `field: text`, joined by `; `, then a top-level `message` (the gateway's own
 * shape). A body with none of them (an HTML gateway page, an empty 502, both arrays empty) is `Jira answered <status>` — so a message is never empty and
 * never raw HTML.
 */
function errorMessage(status: number, parsed: unknown): string {
  const body = (parsed ?? {}) as { errorMessages?: unknown; errors?: unknown; message?: unknown };
  const parts: string[] = [];
  if (Array.isArray(body.errorMessages)) for (const m of body.errorMessages) if (typeof m === 'string' && m !== '') parts.push(m);
  if (typeof body.errors === 'object' && body.errors !== null) {
    for (const [field, text] of Object.entries(body.errors)) if (typeof text === 'string' && text !== '') parts.push(`${field}: ${text}`);
  }
  // The gateway answers its own 401 and 403 as `{ code, message }` rather than Jira's shape; it is the only sentence those carry.
  if (parts.length === 0 && typeof body.message === 'string' && body.message !== '') parts.push(body.message);
  return parts.length > 0 ? parts.join('; ') : `Jira answered ${status}`;
}
