import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import type { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';

import { ATTENTION_PREFIX } from './attention';
import { claimsByIssue } from './claim';
import { GithubClient, LIST_PAGE_SIZE, isRepo, type GithubComment, type GithubIssue, type GithubRef, type GithubResponse } from './github.client';
import { IN_REVIEW_LABEL, TRACKER_LABELS, TRACKER_LABEL_NAMES } from './labels';
import { intervalFor } from './sync-config.util';
import { TrackerSyncRepository } from './tracker-sync.repository';
import { DatabaseUnavailableError } from '../database/database-unavailable.error';
import { githubToken } from './token.util';
import { writerLogins, type WriterLookup } from './trust.util';
import { TRACKER_SOURCE_KINDS, resolveSource } from '../items/sources/resolve.util';
import { RegistryService } from '../registry/registry.service';
import type { SourceSummary } from '../items/sources/source';
import { claimHeartbeatLive } from '../../../shared/agent';
import { CLAIM_MARKER, GITHUB_SWEEP_WAIT_MS, TICK_OUTCOME_MARKER, SYNC_INTERVALS, TRACKER_POLL_MS, type SyncInterval } from '../../../shared/types';
import { boundedWait } from '../outbound.util';
import { PollChain } from '../poll-chain.util';

/**
 * poller.service.ts — the tracker's read loop (task-45, spec §5.1).
 *
 * This is the SECOND outbound-calling module in this server; `agents/` was the
 * first and was the only one until this file landed. CLAUDE.md's Layout
 * section said so and was corrected in the same commit — a layout line that
 * quietly stops being true is worse than none, because it is the line someone
 * greps to find out where the network calls are.
 *
 * ## Armed, idle, off — the watchdog's shape, for the same reasons
 *
 * A `setTimeout` chain, never a `setInterval`, and the reasoning in
 * `agents/watchdog.service.ts`'s header applies here verbatim and is not
 * repeated: the next tick is scheduled AFTER the current tick's awaits
 * complete, so two ticks can never overlap by construction, and a tick waiting
 * on a slow api.github.com can never be re-entered by its own successor with
 * two syncs racing for one repo's cache. The in-flight guard is the second,
 * independent belt for a caller that is not the timer.
 *
 * The chain itself — the one pending link, the joined sweep, the link consumed on a sweep's entry, the re-arm owed to an `arm()` that landed mid-sweep, `unref`, the hard stop on shutdown, and a thrown sweep
 * logged as `tracker sweep failed:` and rescheduled rather than ending the loop — is `PollChain` (`server/src/poll-chain.util.ts`), one home for this
 * poller, the Jira one and the GitLab one since #822. What stays here is when to be armed and how long each link waits.
 *
 * *Armed*: at least one registered project resolves to `github` AND a token is
 * present. *Off/idle*: neither, or either missing — the chain disarms on the
 * tick that finds it. A standing interval against a registry where nobody has
 * connected anything is precisely the cost the watchdog's rule exists to
 * refuse, and this loop would make HTTP requests rather than directory reads.
 *
 * ## Each repo on its own interval (#17)
 *
 * The tick stays `TRACKER_POLL_MS`, but a sweep no longer syncs every connected repo: it syncs the ones that are DUE under their interval in
 * the `trackerSync` collection (`tracker-sync.repository.ts`, read fresh per tick). Every interval is a whole number of ticks, so the tick is the
 * resolution and no repo needs a timer of its own. An `off` repo gets exactly one attempt per process — the cold-boot sync that fills an empty cache —
 * because without it a restart would leave that repo's board columns empty forever beside `connecting…`, a worse lie than a stale age. "Connected" in the
 * armed rule above therefore narrows to "connected and on, or still owed that one attempt": a machine whose every repo is `off` disarms after the cold syncs,
 * and `POST /api/trackers/sync` calls `arm()` after it writes so turning one back on restarts the chain.
 *
 * ## The cache, and why this one is allowed to exist
 *
 * **In memory, per repo, lost on restart, rebuilt by the first sync.** This is
 * one of the five caches in the server whose AGE IS A RENDERED VALUE (CLAUDE.md names them): `polledAt` travels
 * in `ProjectSummary` and the board draws it (spec §5.5). It exists because
 * GitHub's hourly rate limit makes a per-request fetch impossible — one board
 * render would be one request per project — and its age being visible on the
 * board is what keeps it honest.
 *
 * The registry's "re-read per request, never cache" rule is UNTOUCHED, and so
 * is `resolveSource`'s. This poller re-reads both on every tick; what it keeps
 * is the ISSUES, which are the one thing here that lives behind a network call
 * with a budget.
 */

/** One poll every fifteen seconds (spec §5.1). Its one home is `shared/types.ts` since #657, so the client can derive its cycle from it; re-exported here
 *  so every importer of the poller's tick keeps its import. */
export { TRACKER_POLL_MS };

/** Two "Sync now" presses closer than this share one sweep's answer: the second spends no call (spec §5; the Jira poller exports its own, same value). */
export const SWEEP_FLOOR_MS = 5_000;

/**
 * What `sweepNow` answers; the route maps `not-armed` to a 409, `unknown` to a 404 and `wait` to a 429 carrying `retryAt`. Jira's has no `unknown`: its
 * route is site-wide.
 */
export type SweepNowResult = { kind: 'done' } | { kind: 'not-armed' } | { kind: 'unknown' } | { kind: 'wait'; retryAt: number };

/** A secondary (abuse) limit is not the hourly one and does not carry a reset:
 *  GitHub's own guidance is to wait at least a minute (spec §5.1). */
export const SECONDARY_BACKOFF_MS = 60_000;

/** The sentence a secondary limit leaves on a repo — one home, because the poller's own verdict and a sleep the PR cache hands over (`noteSecondary`) must
 *  read alike on the board. */
const SECONDARY_DETAIL = `secondary rate limit — backing off ${SECONDARY_BACKOFF_MS / 1000} s`;

/**
 * How long the SWEEP waits before asking `GET /user` again after a read that did not answer a login (#270). A failure is never cached — that was the
 * bug: one blip stored `login: null` for the process lifetime and no won claim ever set an assignee again — but the sweep runs every tick, and against a
 * token GitHub refuses or a rate limit, re-asking every 15 s would spend the hourly budget on a question whose answer is a courtesy. `viewerLogin` (the
 * claim's path) ignores this and always retries: claims are rare, and the claim is the thing that needs the answer.
 */
export const IDENTITY_RETRY_MS = 60_000;

/**
 * How young a cached comment has to be for the per-issue reconcile to keep it
 * when GitHub's list of that issue's comments does not show it (bug-55).
 *
 * GitHub's comment listing is eventually consistent — it is why the claim
 * protocol lists twice and unions the two — so a claim this process
 * `absorbComment`-ed a second ago can legitimately be absent from a list made
 * now, and dropping it would draw an item as free while a session holds it.
 * Not the protocol's one-second `settleMs`: that is how long one machine waits
 * between two of ITS OWN reads, whereas this compares a GitHub-stamped
 * `created_at` against THIS machine's clock, so it has to absorb clock skew as
 * well as replication lag. Ten seconds is under one poll interval, so a
 * genuinely deleted young comment is kept for at most one extra tick.
 */
export const RECONCILE_GRACE_MS = 10_000;

/**
 * How often one repo's open issues are listed whole, to find the ones that are gone (#1028). The incremental reads never mention a deleted or transferred
 * issue again, so an open one nobody had claimed stayed on the board as work until a restart. An hour costs a repo of up to a hundred open issues 24 requests
 * a day, and `Sync now` asks at once, so a person who just deleted one does not wait for it.
 */
export const PRESENCE_CHECK_MS = 60 * 60_000;

/** How many missing issues one presence check reads by number, the rest waiting for the next. A list that came back short for a reason nobody foresaw then
 *  costs twenty requests an hour and not one per issue. */
export const PRESENCE_READS_MAX = 20;

/**
 * How far BEHIND its high-water mark each incremental read asks from.
 *
 * GitHub's issue and comment listings are eventually consistent (the same fact `RECONCILE_GRACE_MS` rests on), so one response can carry an issue edited
 * at 10:00:48 while still missing one created at 10:00:30. The mark then moves to 10:00:48, every later `since` excludes the missing issue, and — because
 * no later response mentions an untouched issue again — it stays missing until the process restarts. That happened on 2026-09-29: brickwright#28, created
 * on another machine seconds before a close on #22, never reached this cache while #27 and #29 around it did. A write's own response cannot
 * do the same: `absorbIssue` moves no mark (#852).
 *
 * Asking from `mark - overlap` re-reads the last few minutes on every tick, which costs nothing the cache notices: it upserts by number (and comments by
 * id), and the URL stays the same while the mark does, so a quiet repo whose last few minutes fit one page still answers `304` to the ETag. Five minutes is
 * far past any replication lag seen, and the mark itself is still the newest stamp the list returned — only the REQUEST moves back.
 *
 * A hundred rows or more inside the overlap have no ETag to send (`wholeListEtag`), so they are read in full, and billed, at every sync — but only until the
 * mark has been held this long, when `heldMark` drops the overlap for that mark (#876).
 */
export const SINCE_OVERLAP_MS = 5 * 60_000;

/**
 * How long a permission verdict is believed before `resolveWriters` asks again (#595).
 *
 * The trust rule asks GitHub whether a `MEMBER`/`COLLABORATOR` may write before it trusts their claim, attention or issue body, and that answer changes
 * about as often as an org's membership does. An hour keeps a steady-state poll at zero permission requests while bounding how long a revoked write grant
 * stays trusted — up to an hour plus one poll, which is short enough for what the hole was (Minor). `writer` keeps answering the old verdict past this
 * until the re-check lands, so a slow GitHub never flips a trusted claimant to untrusted for a tick.
 */
export const WRITER_TTL_MS = 60 * 60_000;

/**
 * How long a FAILED permission read holds off the next ask for that login, or — after a `403` that is not a limit — for the whole repo (#595 review).
 *
 * A failure caches no verdict, so without this a repo whose permission reads keep failing (a token without push access or scope answers `403` on every
 * login; a broken GitHub answers `5xx`) would re-ask every unresolved login on every 15-second sync: 240 requests an hour per login, so about twenty member
 * logins spend the whole 5000/h REST budget and the repo then sleeps on a limit with the board frozen. Five minutes caps that at 12 an hour per login (one
 * per repo on a `403`), while the login stays unresolved — untrusted, and refusing `allClaims` — exactly as before; only the asking slows down.
 */
export const WRITER_RETRY_MS = 5 * 60_000;

/**
 * How long a refused label request — the list or a create — holds off the next one for that repo (#867).
 *
 * A read-only token or an archived repo answers `403` to every create, and each 15-second sync used to repeat the list and up to eleven creates: up to 2,880
 * requests an hour of the token's 5000, so two such repos could put every repo to sleep. Five minutes and one create per attempt cap it at 24 an hour, and a
 * person who gives the token its permission sees the labels within that time, or at once after a restart.
 */
export const LABELS_RETRY_MS = WRITER_RETRY_MS;

/** How long a failed read of one merged PR's base holds off the next ask about THAT PR (#867), a `404` included. The other PRs are still asked (#421). */
export const PULL_BASE_RETRY_MS = WRITER_RETRY_MS;

/** How long a failed read of the `execute/<n>` branches (#995) holds off the next one for that repo: the same rule (#867), for the read that came after it. */
export const EXECUTE_REFS_RETRY_MS = WRITER_RETRY_MS;

/**
 * Whether a request refused at `refusedAt` is still held off: the one home of the rule that a request the poller makes beside its two list reads is not
 * repeated every 15 seconds while it is being refused (#595, #867). `null` or `undefined` — never refused — is not held off. The viewer read keeps its own
 * pace (`IDENTITY_RETRY_MS`), because it is per token rather than per repo. Exported for the PR cache's `ACTIONS_RETRY_MS`, the same rule (#876).
 */
export function heldOff(refusedAt: number | null | undefined, holdMs: number, now: number): boolean {
  return refusedAt !== null && refusedAt !== undefined && now - refusedAt < holdMs;
}

/**
 * One permission answer → a verdict, or `null` for "no verdict" (#595). `admin` and `write` are write (GitHub folds `maintain` into `write` in this field;
 * it is accepted too in case it ever surfaces); `read`, `none` and any other stated permission are not; a `404` is "not a collaborator", also not. Every
 * other answer — a 5xx, a timeout, a 403, a limit — says nothing about the account, so nothing is cached and the login stays unresolved, which the trust
 * rule reads as untrusted (fail closed).
 */
export function permissionVerdict(res: GithubResponse<{ permission?: string }>): boolean | null {
  if (res.status === 404) return false;
  if (res.status !== 200) return null;
  const permission = res.data?.permission;
  if (typeof permission !== 'string') return null;
  return permission === 'admin' || permission === 'write' || permission === 'maintain';
}

/** How long one stream has stood at one mark, and whether everything up to it is known to be read — see `heldMark`. */
interface HeldMark {
  mark: string;
  /** This machine's clock when a finished read first left the stream at `mark`. */
  heldSince: number;
  settled: boolean;
}

/**
 * What one stream knows about its mark after a read that reached the list's last page (#876). `askedAt` is this machine's clock when the read was sent, `whole`
 * whether the list was one an ETag can speak for (`wholeListEtag`).
 *
 * The mark SETTLES when a list too long for an ETag is read in full `SINCE_OVERLAP_MS` or more after the mark was first held: any row the listing was still
 * missing has shown up by then, so the overlap has done its work. Without this, 150 issues relabelled at once were two billed requests per tick for as long as
 * nothing else changed. A list an ETag covers never settles: its re-read is a free `304`, and there is nothing to save.
 *
 * Both times are this machine's own, never GitHub's stamp against our clock: a clock a few minutes ahead would otherwise drop the overlap while a row was
 * still lagging, and that row would stay missing until a restart. A mark that moves starts over, with the overlap back.
 */
function heldMark(prior: HeldMark | null, mark: string | null, askedAt: number, whole: boolean): HeldMark | null {
  if (mark === null) return null;
  if (prior === null || prior.mark !== mark) return { mark, heldSince: Date.now(), settled: false };
  if (prior.settled || whole || askedAt - prior.heldSince < SINCE_OVERLAP_MS) return prior;
  return { ...prior, settled: true };
}

/**
 * The `since` one incremental read sends for a stored mark: `null` (a first, full read) stays `null`, a mark that has settled (`heldMark`) is asked from one
 * second past itself, anything else is moved back by the overlap. One second is the resolution of GitHub's stamps and `since` is inclusive, so that is the
 * first moment a change can carry that has not been read; asking from the mark itself would bring back every row that shares its stamp, which after a bulk
 * edit can be the whole list. A mark that does not parse is sent as-is rather than dropped, so a surprise from GitHub degrades to the old behaviour instead
 * of to a full re-read per tick.
 */
export function sinceFor(mark: string | null, held: HeldMark | null = null): string | null {
  if (mark === null) return null;
  const at = Date.parse(mark);
  if (Number.isNaN(at)) return mark;
  const settled = held !== null && held.settled && held.mark === mark;
  return new Date(settled ? at + 1000 : at - SINCE_OVERLAP_MS).toISOString();
}

/**
 * Whether a comment's body is worth holding in the cache (#712): a claim (`CLAIM_MARKER`, read by `parseClaim`), an attention entry (`ATTENTION_PREFIX`, the
 * start of the line `parseAttention` matches) or a published tick outcome (`TICK_OUTCOME_MARKER`, read by `parseTickOutcome` — #835). Those are the only three
 * readers of a cached comment's body — the claim protocol, the Runs page's remote runs and every machine's `tick.mjs decide`, which reads the outcome off the
 * item row — and every other comment on a busy tracker repo is a conversation nobody here reads, kept whole for the life of the process. Blanking a tick
 * outcome's body would silently put an item another machine already failed back on this machine's queue, which is the very defect the record exists to prevent.
 *
 * A plain `includes` ON PURPOSE, and the one marker test outside `marker.util.ts` (#914): this decides what the cache KEEPS, never what a comment MEANS. The
 * parsers want the marker on line 1 and a trusted author; this wants neither, because it may keep too many bodies and must never keep too few — a body kept
 * that need not be costs a few KB, while a body dropped that a parser wanted would silently unclaim an item or hide a parked run.
 */
export function keepsBody(body: string | null | undefined): boolean {
  const text = body ?? '';
  return text.includes(CLAIM_MARKER) || text.includes(ATTENTION_PREFIX) || text.includes(TICK_OUTCOME_MARKER);
}

/** The copy of a listed comment the cache holds: the comment itself when `keepsBody`, else the same comment with `body: ''`. Every other field stays —
 *  `issue_url`, `created_at` and the id are what the per-issue reconcile and `commentsHwm` run on, and the login is what `writerLogins` reads. */
function cachedComment(comment: GithubComment): GithubComment {
  return keepsBody(comment.body) ? comment : { ...comment, body: '' };
}

/**
 * The ETag a later sync may send for this list, given the list's FIRST page: that page's own when it was the whole list and had room left on it, else `null`
 * (#876). An ETag speaks for the page it came with, and a `304` to it is read as "the whole list is as it was" — which page 1 cannot say about a page 2, nor a
 * full page 1 about the page that starts with the next row. A longer list is therefore read in full at the next sync. For the two repo-wide lists that ends:
 * the mark moves past what was read, and when a hundred rows or more changed so close together that the overlap still brings them all back, `heldMark` drops
 * the overlap once the mark has stood for `SINCE_OVERLAP_MS`. The one place an ETag is taken off a list answer (`test/guards/poller-cache-writes.test.ts`).
 */
function wholeListEtag(first: GithubResponse<unknown[]>): string | null {
  return first.next === null && Array.isArray(first.data) && first.data.length < LIST_PAGE_SIZE ? first.etag : null;
}

/**
 * Put one row GitHub answered into a cache, unless the cache already holds something newer (#876). `sentAt` is when the request was sent and `writes` when a
 * write of this server last touched each key (both `TrackerPollerService.moment` numbers): an answer is GitHub's state from when it was asked, so one that was
 * in flight across a write carries the state from before it, and storing it put a closed issue back on the board as open until the next sync.
 *
 * The copy with the newer `updated_at` stays. GitHub's stamps have one-second resolution, so two copies with EQUAL stamps are ordered by when they were asked
 * for: the cached one stays when a write put it there after this request was sent. A key such a write REMOVED (`forgetComment`) is not put back whatever the
 * stamp, because the answer cannot know about the removal. A write goes through here as well, with the present moment, so nothing is ever "since" it.
 *
 * The one place a row enters `issues`, `comments` or `pulls` (`test/guards/poller-cache-writes.test.ts`).
 */
function upsertNewer<T>(
  cache: Map<number, T>,
  key: number,
  incoming: T,
  stampOf: (row: T) => unknown,
  sentAt: number,
  writes?: ReadonlyMap<number, number>
): void {
  const writtenSince = (writes?.get(key) ?? 0) > sentAt;
  const cached = cache.get(key);
  if (cached === undefined) {
    if (!writtenSince) cache.set(key, incoming);
    return;
  }
  const held = stampOf(cached);
  const got = stampOf(incoming);
  const comparable = typeof held === 'string' && typeof got === 'string';
  if (comparable && held > got) return;
  if (writtenSince && !(comparable && got > held)) return;
  cache.set(key, incoming);
}

/** How many stamps `RepoState.bodyStamps` keeps per issue (bug #234). A groom's read-to-write window spans its own claim writes plus whatever else touches
 *  the issue meanwhile — a handful of stamps, not dozens — so 32 is generous, and still a few KB for a busy repo. */
const BODY_STAMPS_PER_ISSUE = 32;

/**
 * The issue numbers a PR body names after a reference keyword (#411): `close`/`closes`/`closed`, `fix`/`fixes`/`fixed`, `resolve`/`resolves`/`resolved` —
 * GitHub's own closing keywords — plus `ref`/`refs`, which execute's `pr` mode writes for a PR into anything but the default branch, and which closes
 * nothing. Case-insensitive, an optional colon, then `#<n>`.
 *
 * A BARE `#n` is not a reference and is deliberately not read: a PR that mentions an issue in passing ("follow-up to #266") says nothing about whether that
 * issue's review is over, and #365 mentioned #266 while #266 was still waiting on a person. `\b` on both sides of the keyword keeps `prefixes #266` out, and
 * the greedy digit run means `#310` is 310 — never 31. Same-repo references only: `owner/name#n` names another repo's issue, which no cache here holds.
 */
export function pullRefs(body: string | null | undefined): number[] {
  if (typeof body !== 'string') return [];
  const out: number[] = [];
  for (const match of body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\b:?\s+#(\d+)\b/gi)) {
    const n = Number(match[1]);
    if (Number.isSafeInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/** The issue number a ref names when it is exactly `refs/heads/execute/<number>` (#995), else `null`: a files id's branch (`execute/task-3`) and a deeper name
 *  (`execute/12/x`) match GitHub's prefix and are nobody's here. Guarded, as `ensureLabels` guards its rows: a throw here ends the whole sweep. */
function executeRefNumber(row: GithubRef | null | undefined): number | null {
  const match = typeof row?.ref === 'string' ? /^refs\/heads\/execute\/([1-9]\d*)$/.exec(row.ref) : null;
  return match === null ? null : Number(match[1]);
}

/** Whether an issue carries a label, either shape GitHub sends — `mapIssue`'s `labelNames` reading, kept local because that file imports this one. */
function hasLabel(issue: GithubIssue, name: string): boolean {
  return (issue.labels ?? []).some((label) => (typeof label === 'string' ? label : label?.name) === name);
}

/** One PR as the issues endpoint describes it, kept for the review lift (#411) and nothing else — see `RepoState.pulls`. */
interface PullEntry {
  open: boolean;
  /** `pull_request.merged_at` — `null` for an open PR and for one closed without merging. */
  mergedAt: string | null;
  /** The row's `closed_at` (falling back to `mergedAt`) — `null` while open. Orders the referencing PRs so the LATEST one closed decides (`decidingPull`). */
  closedAt: string | null;
  /** The row's `updated_at`, so an older copy never replaces a newer one (`upsertNewer`). */
  updatedAt: string;
  /** `pullRefs(body)`: the issues this PR says it is for. */
  refs: readonly number[];
}

/**
 * The referencing PR whose outcome decides an issue's review lift (#411): `'open'` when any PR referencing it is still open, `null` when none references it,
 * otherwise the most recently closed one (ties to the higher PR number). The LATEST, never any: groom's `pr`-mode plan PR says `Refs #<n>` and merges into
 * the default branch before execute ever runs, so "any merged PR" would read an execute PR later closed unmerged — or merged into a feature base — as
 * lifted, and the item would be executed a second time.
 */
function decidingPull(pulls: ReadonlyMap<number, PullEntry>, issue: number): 'open' | [number, PullEntry] | null {
  let latest: [number, PullEntry] | null = null;
  for (const [pr, pull] of pulls) {
    if (!pull.refs.includes(issue)) continue;
    if (pull.open) return 'open';
    const at = pull.closedAt ?? '';
    const best = latest?.[1].closedAt ?? '';
    if (latest === null || at > best || (at === best && pr > latest[0])) latest = [pr, pull];
  }
  return latest;
}

/** sha256 of an issue body, `null` read as the empty body — the same reading `patchBody` compares against. Exported so the writer and the reader
 *  cannot hash two different ways. */
export function bodyHash(body: string | null | undefined): string {
  return createHash('sha256').update(body ?? '').digest('hex');
}

/** Record one absorbed issue's body under its stamp, poisoning a stamp already seen with a different body and evicting the oldest stamp past the bound. */
function recordBodyStamp(state: RepoState, issue: GithubIssue): void {
  if (typeof issue.updated_at !== 'string') return;
  let stamps = state.bodyStamps.get(issue.number);
  if (stamps === undefined) {
    stamps = new Map();
    state.bodyStamps.set(issue.number, stamps);
  }
  const hash = bodyHash(issue.body);
  if (stamps.has(issue.updated_at)) {
    // `since` is inclusive, so the same copy comes back on the next poll: a match is the normal case and changes nothing, insertion order included.
    if (stamps.get(issue.updated_at) !== hash) stamps.set(issue.updated_at, null);
    return;
  }
  stamps.set(issue.updated_at, hash);
  if (stamps.size > BODY_STAMPS_PER_ISSUE) stamps.delete(stamps.keys().next().value as string);
}

/** The connection state of one repo, as `ProjectSummary.access` spells it. */
export type Access = NonNullable<SourceSummary['access']>;

/** What a failed response means for one repo: the connection state the board shows, the sentence beside it, and — when it is a limit — when to try again. */
export interface FailureVerdict {
  access: Access;
  detail: string | null;
  /** Epoch ms before which no request may be made, or `null` when the failure is not a limit. */
  sleepUntil: number | null;
  /** A secondary (abuse) limit rather than the hourly one — the kind the PR cache shares with this poller. */
  secondary: boolean;
}

/**
 * Turn a failed response into a verdict, or `null` for a 2xx/304. One pure function for the whole mapping, because every request this poller and the PR
 * cache make can fail the same six ways and six copies of the branch is how one of them ends up reading `error` for a rate limit. `now` is passed in so a
 * case can pin it.
 */
export function failureVerdict(res: GithubResponse<unknown>, now: number): FailureVerdict | null {
  if ((res.status >= 200 && res.status < 300) || res.status === 304) return null;

  if (res.secondary) {
    return { access: 'rate-limited', detail: SECONDARY_DETAIL, sleepUntil: now + SECONDARY_BACKOFF_MS, secondary: true };
  }

  // The hourly limit, which GitHub signals as a 403 or a 429 with
  // `x-ratelimit-remaining: 0`, or with a `Retry-After`. Both are honoured:
  // `remaining` alone would miss a 429 that carries only the header, and
  // `retry-after` alone would miss the far more common 403. A typed GraphQL
  // `RATE_LIMITED` is a limit whatever `remaining` says: GitHub refuses a query
  // that would cost more points than are left, with points still left, and
  // reading that as `error` would retry it every TTL into the same refusal.
  const limited =
    (res.status === 403 || res.status === 429) && (res.rate.remaining === 0 || res.retryAfter !== null || res.rateLimited === true);
  if (limited) {
    const resetMs = res.retryAfter !== null ? now + res.retryAfter * 1000 : res.rate.reset !== null ? res.rate.reset * 1000 : now + SECONDARY_BACKOFF_MS;
    // The reset TIME, not a duration: the card is read minutes after the
    // fact as often as seconds after it, and "resets 14:32" stays true while
    // "in 47 s" goes stale the moment it is drawn.
    return { access: 'rate-limited', detail: `rate limit reached — resets ${new Date(resetMs).toISOString()}`, sleepUntil: resetMs, secondary: false };
  }

  // 401 sits with 403 deliberately: both mean "this credential cannot do
  // this", which is one thing to fix (the token) rather than two.
  if (res.status === 401 || res.status === 403) return { access: 'forbidden', detail: res.error, sleepUntil: null, secondary: false };
  // GitHub answers 404 for a repo that does not exist AND for one the
  // token cannot see — deliberately, so a private repo's existence is not
  // disclosed. This app cannot tell them apart either, and says so in one
  // state rather than guessing.
  if (res.status === 404) return { access: 'not-found', detail: res.error, sleepUntil: null, secondary: false };
  return { access: 'error', detail: res.error ?? `HTTP ${res.status}`, sleepUntil: null, secondary: false };
}

/** Everything this process knows about one connected repo. Per repo rather
 *  than per project on purpose: two registered projects can be two checkouts
 *  of one repo, and polling it twice would spend twice the budget to learn the
 *  same thing. */
interface RepoState {
  /** Issues by number — the cache proper. A `Map` so `since`'s inclusive
   *  re-send is an upsert rather than a duplicate (spec §5.1). */
  issues: Map<number, GithubIssue>;
  /**
   * Per issue, the sha256 of the body this cache saw under each `updated_at` it absorbed — or `null` for a stamp seen with two different bodies (bug #234).
   *
   * `issues` holds only the newest copy, so the moment a poll moves an issue past the stamp a caller read, the body that stamp named is gone — and
   * `patchBody`'s "only the stamp moved, not the body" reading had nothing left to compare. At a 15 s poll that was nearly every groom: its own `start` and
   * `heartbeat` bump the stamp, the next poll absorbs the bump, and the groom's `body` refused on its own bookkeeping. This record keeps the answer to "which
   * body did the stamp you hold name" after any number of polls.
   *
   * A hash, not the body: the question is only ever equality, and an issue body can be large. Bounded to `BODY_STAMPS_PER_ISSUE` stamps per issue, oldest
   * evicted first by insertion order; only an issue that actually changes adds entries, so a quiet repo costs one entry per issue.
   *
   * `null` is the poisoned mark. GitHub's `updated_at` has one-second resolution, so two edits inside one second can share a stamp with different bodies,
   * and then the stamp names neither. It stays poisoned — a later absorb of either body does not clear it — because "which one did the caller read" is
   * exactly what the stamp can no longer say.
   */
  bodyStamps: Map<number, Map<string, string | null>>;
  /** Comments by id. Written since phase 2; read since task-46 by `comments()`
   *  below, which is what the claim protocol maps an item's `started`/`phase`
   *  and counters from.
   *
   *  Filled by the repository-wide `since` read, which can ADD and EDIT but
   *  never delete: a deleted comment is simply not mentioned by any later
   *  response. Deletions reach this map three ways — `forgetComment`, for a
   *  claim THIS process posted and deleted itself (a race loser's, or one whose
   *  second list and release both failed, #866); the per-issue reconcile in
   *  `syncRepo`, for every other machine's (bug-55); and `forgetIssue`, for
   *  every comment on an issue that is itself gone (#1028). */
  comments: Map<number, GithubComment>;
  /**
   * When a write of this server last touched each issue and each comment — a `TrackerPollerService.moment` number, a deleted comment's removal included. What
   * tells `upsertNewer` that an answer was asked for before the write the cache already holds (#876). Emptied once a sync has absorbed its last list answer:
   * syncs of a repo run one after another, so no answer older than that is still to come, and the maps never outgrow one sync's writes.
   */
  issueWrites: Map<number, number>;
  commentWrites: Map<number, number>;
  /** The newest `updated_at` the repo-wide LIST read of issues has returned, pull request rows included (#876: they come back in this list, and a hundred of them newer than the newest issue would otherwise make every tick read the same full page again), sent (through `sinceFor`) as the next ISSUES poll's `since`. `null` before the first
   *  sync, which is what makes that sync a full one. It means "everything up to here has been read from the list", which only that read can prove, so only
   *  `absorbIssues` moves it: a write that moved it cold made the first sync skip almost the whole backlog until the next restart (#852). A list read that
   *  failed part-way leaves it at the last row it returned, which is right as it is — the list is oldest first, so the retry goes on from there. */
  hwm: string | null;
  /**
   * The same thing for COMMENTS, and a separate field rather than a reuse of
   * `hwm` — which is the bug task-46's review caught (Critical).
   *
   * `syncRepo` reads issues first, and `absorbIssues` moves `hwm` to the newest
   * issue's `updated_at` BEFORE the comments request is made. Sending that as
   * the comments `since` asks for "every comment at or after the single most
   * recently touched issue's timestamp", which on a fresh process silently
   * excludes every claim comment older than that — and no later response ever
   * mentions an unedited comment again, so the gap never closes. Two readers
   * added by task-46 rest on this cache (`claimsByIssue` for the board's
   * `started`/`phase`, and `readClaim` for `backlog.mjs stop`), so the item
   * looked FREE after any restart while a session held it.
   *
   * The two streams have independent clocks and now have independent marks:
   * this one moves only from what the comments responses themselves return.
   */
  commentsHwm: string | null;
  /** How long each stream has stood at its mark, which is what lets a long list drop the overlap (`heldMark`, #876). Set only by a read that reached the
   *  list's last page; `null` before the first. */
  issuesHeld: HeldMark | null;
  commentsHeld: HeldMark | null;
  /**
   * This process has read the repo's comments to the end at least once. `polledAt` cannot say it: the issues read stamps that before the comments request goes
   * out, so after a restart whose comments read fails, a repo looks polled while no claim, and so no hold, has been seen. Never set back: a later failure
   * leaves the cache as old as `polledAt` says, which is a stale answer and not a missing one.
   */
  commentsRead: boolean;
  issuesEtag: string | null;
  commentsEtag: string | null;
  /**
   * The per-issue reconcile's memory (bug-55): for each issue it re-checked on
   * the last tick, the ETag of that issue's comment list (`null` for a list of
   * more than one page, `wholeListEtag`) and the ids the list held. The ids are what make a `304` usable rather than merely cheap — it
   * means "the list is still exactly THIS", so the reconcile runs against the
   * remembered list instead of being skipped, and a comment the cache gained
   * from elsewhere since (a grace-kept one, or one the repo-wide read caught
   * between its creation and its deletion) is still judged against it.
   *
   * Pruned every tick to the issues being re-checked, so an issue whose last
   * unreleased claim is gone costs neither a request nor an entry.
   */
  issueChecks: Map<number, { etag: string | null; ids: ReadonlySet<number> }>;
  /** Epoch ms of the last time the repo's open issues were listed whole, or an attempt at it was made: a presence check (#1028), or a full issues read, which
   *  answers the same question. `null` before the first, which makes the check due. */
  presenceCheckedAt: number | null;
  polledAt: string | null;
  access: Access;
  detail: string | null;
  /** The label bootstrap has run to completion once. */
  labelsEnsured: boolean;
  /** When a label request — the list or a create — was last refused by anything but a limit, so `ensureLabels` holds off for `LABELS_RETRY_MS` (#867). `null`
   *  until one is; a limit leaves it alone, because the repo's sleep is that wait. */
  labelsRefusedAt: number | null;
  /** Epoch ms before which this repo gets no requests at all — a rate limit's
   *  reset, or a secondary limit's backoff. */
  sleepUntil: number | null;
  /**
   * Epoch ms before which this repo gets no requests because of a SECONDARY limit — set by this poller's own failure and by `noteSecondary`, which is how
   * the PR cache (which shares the repo's secondary budget but not its REST one) puts this poller to sleep too. Apart from `sleepUntil` so that a sleep
   * noted from outside can never shorten, or be wiped by, the hourly limit's own reset; the sweep reads the later of the two.
   */
  secondaryUntil: number | null;
  /**
   * Epoch ms at which the last sync that made a request FINISHED — success, failure and `304` alike (#17). What the interval due-check measures from, so
   * a failing repo is not retried faster than its interval; and what marks an `off` repo's one cold attempt as spent, so a cold sync that fails is not
   * retried every tick either. A sync that returned at the asleep check made no request and stamps NOTHING: a `5m` repo woken from a rate limit is retried
   * on the first tick after `sleepUntil`, not five minutes after that.
   */
  lastSyncAt: number | null;
  /**
   * The PRs the issues endpoint returned, by number — a slim index, never a second copy of the rows (#411). The issues read has always carried every PR in
   * the repo and `absorbIssues` dropped them; this keeps three facts from each so the `in-review` label can be lifted by derivation once the work it guards
   * has landed. Upserted like `issues`, so `since`'s inclusive re-send moves an entry from open to merged; a PR row moves `hwm` as an
   * issue row does (#876): the list is oldest first, so a mark moved by a row never passes one that was not read, and a repo whose newest hundred rows are PRs
   * would otherwise ask for all of them again at every sync.
   */
  pulls: Map<number, PullEntry>;
  /**
   * Per MERGED PR number: did it merge into the repo's default branch? Learned by one `GET /pulls/<n>` per PR, for the life of the process — a merged PR's
   * base can no longer change, so the answer is never re-asked. Absent means "not known yet", which `reviewLifted` reads as not lifted.
   */
  pullBases: Map<number, boolean>;
  /** Per merged PR number, when the read of its base last FAILED, so `learnReviewBases` holds that PR off for `PULL_BASE_RETRY_MS` (#867); cleared by an answer. */
  pullBaseFailedAt: Map<number, number>;
  /**
   * The issue numbers whose `execute/<n>` branch was on origin at the last read (#995), and that read's ETag — `null` when the answer took more than one page.
   * The whole field is `null` for "not read", which `executeOnOrigin` passes on. Replaced whole or dropped, never merged: a branch deleted on origin has to
   * leave the set. `asked` is the issues that read was made for, the only ones an absence from `numbers` says anything about. Every successful read stores a
   * new object, a `304` included, which is how `sweep` tells a sync that read origin from one that stopped before it.
   */
  executeRefs: { etag: string | null; numbers: ReadonlySet<number>; asked: ReadonlySet<number> } | null;
  /** When the read of those branches last FAILED, so `learnExecuteRefs` holds off for `EXECUTE_REFS_RETRY_MS`; `null` once one is answered. */
  executeRefsFailedAt: number | null;
  /**
   * Per login, the last permission verdict read for it and when (#595) — what `writer` answers and what the trust rule reads for a `MEMBER` or
   * `COLLABORATOR`. Filled by `resolveWriters` only, re-asked after `WRITER_TTL_MS`. Lost on restart like the rest of this state: the first sync resolves
   * every login it needs again, and until it has, those accounts are untrusted.
   */
  writers: Map<string, { write: boolean; checkedAt: number }>;
  /** A `403` on a permission read has been warned about once for this repo — the token lacks the scope, and saying so per call would be the whole log. */
  writersWarned: boolean;
  /** When each login's last permission read FAILED (no verdict), so `resolveWriters` holds off for `WRITER_RETRY_MS`; cleared by a verdict. */
  writerFailedAt: Map<string, number>;
  /** When a non-limit `403` last refused a permission read on this repo — the token cannot read permissions for ANY login, so every ask waits
   *  `WRITER_RETRY_MS` from here, not just that login's. `null` until one does. */
  writersDeniedAt: number | null;
}

/** Every cached comment on one issue, by `claimsFor`'s membership rule — the `issue_url` SUFFIX, so #31 never matches #310. A copy: both readers delete as
 *  they go. */
function commentsOn(state: RepoState, number: number): GithubComment[] {
  const suffix = `/issues/${number}`;
  return [...state.comments.values()].filter((c) => typeof c.issue_url === 'string' && c.issue_url.endsWith(suffix));
}

/** Created within `RECONCILE_GRACE_MS` of a request sent at `askedAtMs`, so its absence from that answer proves nothing. A missing or unparseable stamp is
 *  `NaN`, and `NaN` is never young. */
function isYoung(createdAt: string | undefined, askedAtMs: number): boolean {
  return Date.parse(createdAt ?? '') > askedAtMs - RECONCILE_GRACE_MS;
}

/** The `owner/name` an issue row says it is in, lowercased because GitHub's names are case-insensitive, or `null` when it states none. */
function repoNamed(issue: GithubIssue): string | null {
  const url: unknown = issue.repository_url;
  return typeof url === 'string' ? (/\/repos\/([^/]+\/[^/]+)$/.exec(url)?.[1]?.toLowerCase() ?? null) : null;
}

@Injectable()
export class TrackerPollerService implements OnApplicationBootstrap, OnApplicationShutdown {
  /**
   * The timer, the in-flight sweep, the mid-sweep re-arm and the hard stop (`server/src/poll-chain.util.ts`, #822). A sweep that throws — a bug, nothing in it throws by design —
   * is logged `tracker sweep failed:` and rescheduled at `TRACKER_POLL_MS`; before #822 it was an unhandled rejection with no successor, and the chain
   * stayed down until the next board read re-armed it.
   */
  private readonly chain = new PollChain('tracker', {
    sweep: async () => {
      try {
        await this.sweep();
      } finally {
        this.sweepRun = null;
        this.lastSweepEndAt = Date.now();
      }
    },
    recover: () => this.schedule(),
    // An `arm()` that found this sweep in flight returned early (`noteArm`). If the sweep then ended with no successor — its final settings read was issued
    // before the write that made `arm()` say "on" — nothing would restart the chain until the next board read, so the chain asks again once it is finished.
    rearm: () => void this.arm()
  });
  /** When the last sweep finished, for `SWEEP_FLOOR_MS`. `null` until one has. */
  private lastSweepEndAt: number | null = null;
  /** Repos a "Sync now" asked to have synced whether or not they are due. Taken (and emptied) by the next sweep before its first await. */
  private readonly forceNow = new Set<string>();
  /**
   * Repos whose next sync owes a presence check because a "Sync now" was pressed (#1028), whatever `PRESENCE_CHECK_MS` says. Kept apart from `forceNow`, which
   * the next sweep empties at its top: a press that joined a running sweep, or met the floor, starts no sweep of its own, and one whose sync failed before the
   * check was not answered either. An entry stays until a check of that repo was attempted.
   */
  private readonly presenceAsked = new Set<string>();
  /**
   * The repos the sweep now running will still sync: every repo it judged due (or was pressed for) at its top, each dropped the moment its own sync
   * settles, and emptied when the sweep ends however it ends. Read by `syncing`, so a popover read mid-sweep can say `syncing…` on a repo the sweep has not
   * reached yet instead of `not polled yet`. A sweep reads its repos one after another and a cold one costs seconds each (the 2026-12-04 restart took 2¾
   * minutes over nine repos), and a press joining that sweep answers after `GITHUB_SWEEP_WAIT_MS` — so without this the popover drew a half-done sweep as if
   * the press had skipped the rest.
   */
  private readonly owed = new Set<string>();
  /**
   * The repos the sweep now running syncs, or `null` while none runs (#712). `owed` cannot answer "will the running sweep sync this repo?": it shrinks as
   * each repo settles, so a repo the sweep already synced reads the same as one it skipped as not due. A press NAMING a repo reads this to decide whether
   * joining the running sweep answers it — joining one that never touches the repo used to answer `done` after the sweep with the repo unread, and the
   * floor behind it kept answering `done` for five seconds more. Set before the sweep's first await to the repos forced at its top (so a second press
   * for the same repo in the same tick joins rather than queueing a second sweep), widened to every repo the sweep runs once due-ness is judged, and
   * cleared with `inFlight`.
   */
  private sweepRun: ReadonlySet<string> | null = null;

  private readonly repos = new Map<string, RepoState>();

  /** The last `moment` handed out. */
  private lastMoment = 0;

  /**
   * The next number of a count that orders this server's list requests and its writes — what `upsertNewer` compares (#876). A count and not a clock reading:
   * a request and a write in one millisecond must still have an order, and a wall clock stepped back must not make a write look older than the read before it.
   */
  private moment(): number {
    return ++this.lastMoment;
  }

  /**
   * The authenticated login, for the Sources card's GitHub row, and the
   * token it was read with. Fetched at most ONCE per token per process, inside
   * a sweep that already holds the credential — not per card render, which
   * would spend a request of the hourly budget every time someone opened
   * Settings. Keeping the token beside it is what makes "the token changed"
   * detectable without storing a second copy of the answer: the pair is
   * replaced together or not at all.
   *
   * Only an ANSWER is stored — a 2xx carrying a string `login` (#270). A
   * failed read leaves the field as it was, so the next need asks again;
   * caching the failure meant one blip at boot cost every claim for the rest
   * of the process its assignee. `identityFailedAt` is the sweep's pacing for
   * those retries, and nothing reads it as an answer.
   *
   * The token in this field never leaves the process, exactly like the one in
   * the environment: `platform()` below returns the LOGIN and a boolean, never
   * the value (spec §11).
   */
  private identity: { token: string; login: string } | null = null;
  private identityFailedAt: { token: string; at: number } | null = null;

  constructor(
    private readonly registry: RegistryService,
    private readonly client: GithubClient,
    private readonly syncStore: TrackerSyncRepository
  ) {}

  /** Set after a non-database failure of `intervals()` was logged, cleared by the next good read — so a persistent fault logs once, not every tick. */
  private intervalsFailureLogged = false;

  /**
   * Every repo's stored interval, for the call sites that DEGRADE: any failure of the read — Mongo down, the import not ready, or a bug — answers the empty map,
   * so `intervalFor` reads every repo as `15s` and the sweep keeps its schedule (a throw here would end the chain). A database outage is the expected case and
   * silent; anything else is logged once. The gate (`syncOffBlocks`) reads the repository itself and lets the outage through as a 503.
   *
   * Public for `TrackerController`, which reads the map once per request and asks `summaryFrom` per row: each call here is a read of the whole collection.
   */
  async intervals(): Promise<Map<string, SyncInterval>> {
    try {
      const map = await this.syncStore.readAll();
      this.intervalsFailureLogged = false;
      return map;
    } catch (err) {
      if (!(err instanceof DatabaseUnavailableError) && !this.intervalsFailureLogged) {
        this.intervalsFailureLogged = true;
        console.warn(`tracker sync intervals could not be read, every repo syncs at 15s: ${err instanceof Error ? err.message : String(err)}`);
      }
      return new Map();
    }
  }

  /** A tick is scheduled. False while idle and — briefly — inside a tick,
   *  which has already cleared its own timer and not yet made the next one.
   *  Derived from the timer rather than tracked separately, for the reason
   *  the watchdog gives: two sources of truth for "is a tick coming" is how a
   *  disarmed loop ends up still reporting armed. */
  get armed(): boolean {
    return this.chain.armed;
  }

  onApplicationBootstrap(): void {
    void this.arm();
  }

  onApplicationShutdown(): void {
    this.chain.stop();
  }

  /**
   * Start the chain, or confirm it is already running. Idempotent in both
   * directions, like the watchdog's: every caller is a "something might be
   * connected now" signal rather than a command — the bootstrap hook, and the
   * GitHub adapter's `begin`, which a board read reaches exactly when a project
   * resolved to `github` and so is the cheapest honest trigger there is. A
   * repo connected after this process booted is polled from the first board
   * read that touches it, with no restart.
   *
   * Answers the interval map it read — empty when it read none, on a stopped chain — so the request that armed the poller can fill every row from that one
   * read instead of asking for the collection again per project (#934).
   */
  async arm(): Promise<ReadonlyMap<string, SyncInterval>> {
    if (this.chain.stopped) return new Map();
    const intervals = await this.intervals();
    // Everything after the read is synchronous, so two concurrent arms cannot both pass the timer check below and start two chains.
    if (this.chain.stopped) return intervals;
    if (!this.shouldPoll(intervals)) {
      this.chain.disarm();
      return intervals;
    }
    // A pending timer OR a tick mid-flight both mean the chain is alive: a
    // tick clears its own timer on entry, so checking the timer alone would
    // let a concurrent `arm()` start a second chain in that window.
    this.chain.noteArm();
    if (this.chain.armed || this.chain.running !== null) return intervals;
    void this.tick();
    return intervals;
  }

  disarm(): void {
    this.chain.disarm();
  }

  /**
   * One sweep. Returns the IN-FLIGHT promise when one exists rather than
   * starting a second — a caller awaiting `tick()` is asking "has a sweep
   * including right now finished", and the sweep already running is the
   * honest answer.
   */
  tick(): Promise<void> {
    return this.chain.tick();
  }

  /**
   * `POST /api/github/sweep`, the popover head's `Sync now` (or one repo's, with `repo`). Everything is decided synchronously before the first await, so two
   * presses in one tick see the same `inFlight` and join it. Order: nothing armed and nothing running → `not-armed`; `repo` not a connected GitHub project →
   * `unknown`; `repo` asleep → `wait` with the LATER of its hourly and secondary ends, no call (without `repo`, an asleep repo is simply skipped, as a timed
   * sweep skips it); a sweep running → join it — but for a named repo only when that sweep syncs it (`sweepRun`), else mark the repo forced and sweep again
   * once the running one settles (#712); one finished under `SWEEP_FLOOR_MS` ago → `done`, no call — for a named repo, its own last sync under the floor
   * (`lastSyncAt`), since the last sweep may have skipped it; else mark the `sweepTargets` to be synced regardless of `due` and sweep once. `sweep()`
   * stamps `lastSyncAt` as it always does, so a pressed repo's interval restarts from the press. The join and the fresh sweep are both bounded by
   * `GITHUB_SWEEP_WAIT_MS`: past it the press answers `done` anyway and the sweep finishes behind it — still stamping `lastSweepEndAt`, clearing `forceNow` and
   * recording `access`/`detail` — so a stalled GitHub holds one press for that long and no longer, where it used to hold the request for every connected repo
   * times the client's deadline (#643, the Jira and GitLab routes' #586 bound). A named press that waits out a running sweep and then its own spends one budget
   * across both, never one each (#712). Every press that gets past the refusals also asks each of its repos for one presence check (`presenceAsked`, #1028),
   * a joined or floored one included: that check is then made by the next sync that reaches it.
   */
  async sweepNow(repo?: string): Promise<SweepNowResult> {
    // Read first, so everything from here to the `await`s below stays synchronous and two presses still see the same `inFlight`.
    const intervals = await this.intervals();
    const now = Date.now();
    if (this.chain.stopped || (!this.chain.armed && this.chain.running === null)) return { kind: 'not-armed' };
    if (repo !== undefined) {
      if (!this.connectedRepos().includes(repo)) return { kind: 'unknown' };
      const until = this.sleepEnd(repo, now);
      if (until !== null) return { kind: 'wait', retryAt: until };
    }
    const targets = this.targetsIn(intervals, repo);
    for (const target of targets) this.presenceAsked.add(target);
    const running = this.chain.running;
    if (running !== null) {
      if (repo === undefined || this.sweepRun?.has(repo) === true) {
        await boundedWait(running, GITHUB_SWEEP_WAIT_MS);
        return { kind: 'done' };
      }
      // An `off` repo is not polled (`sweepTargets` drops it), and forcing it here would sync it behind the off switch: join, as before #712.
      if (targets.length === 0) {
        await boundedWait(running, GITHUB_SWEEP_WAIT_MS);
        return { kind: 'done' };
      }
      // The running sweep will not sync the named repo (#712). Marked before the first await, so the sweep that follows forces it — and so does whichever
      // sweep takes `forceNow` first, should the timer's next link beat this press to it. One budget for both waits, not one each: `boundedWait` swallows
      // the running sweep's rejection, and the press still answers `done` at `GITHUB_SWEEP_WAIT_MS` with the follow-up finishing behind it.
      this.forceNow.add(repo);
      // Re-checked after the wait: a shutdown while this press waited must not start one more sweep's worth of GitHub requests behind it.
      const follow = (): Promise<void> | undefined => (this.chain.stopped ? undefined : this.tick());
      const after = running.then(follow, follow);
      await boundedWait(after, GITHUB_SWEEP_WAIT_MS);
      return { kind: 'done' };
    }
    if (repo !== undefined) {
      // A named press is floored on its OWN repo's last sync (#712): the last sweep may have skipped it as not due, and `lastSweepEndAt` would then answer
      // `done` for a repo nothing read. `lastSyncAt` is stamped by every sync but an asleep one, which never reaches here (`wait` above).
      const last = this.repos.get(repo)?.lastSyncAt ?? null;
      if (last !== null && now - last < SWEEP_FLOOR_MS) return { kind: 'done' };
    } else if (this.lastSweepEndAt !== null && now - this.lastSweepEndAt < SWEEP_FLOOR_MS) return { kind: 'done' };
    if (targets.length === 0) return { kind: 'done' };
    for (const target of targets) this.forceNow.add(target);
    await boundedWait(this.tick(), GITHUB_SWEEP_WAIT_MS);
    return { kind: 'done' };
  }

  /**
   * The repos a "Sync now" sweeps: the named one or every connected one, minus any whose sync is `off` (it is not polled and refuses every write path) and
   * any asleep under a limit. The route reads it again after the sweep to name the repos whose PR cache should be re-read.
   */
  async sweepTargets(repo?: string): Promise<string[]> {
    return this.targetsIn(await this.intervals(), repo);
  }

  private targetsIn(intervals: ReadonlyMap<string, SyncInterval>, repo?: string): string[] {
    const now = Date.now();
    return this.connectedRepos().filter((r) => (repo === undefined || r === repo) && intervalFor(intervals, r) !== 'off' && this.sleepEnd(r, now) === null);
  }

  /** Whether the sweep now running still owes `repo` a sync — queued behind another repo, or being read right now. See `owed`. */
  syncing(repo: string): boolean {
    return this.owed.has(repo);
  }

  /** The later of a repo's hourly and secondary sleep ends when either is still ahead of `now`, else `null`. */
  private sleepEnd(repo: string, now: number): number | null {
    const state = this.repos.get(repo);
    if (state === undefined) return null;
    const until = Math.max(state.sleepUntil ?? 0, state.secondaryUntil ?? 0);
    return until > now ? until : null;
  }

  /**
   * What the Sources card draws in its GitHub row (spec §5.6): whether a
   * token is configured, who it authenticates as, and how much of the hourly
   * budget is left. **Never the token itself** — this is the payload the
   * browser receives, and the credential is process-only.
   *
   * Every field but `token` may be `null` before the first sweep: nothing here
   * is worth a request of its own on a machine where nobody has connected
   * anything.
   */
  platform(): { token: boolean; login: string | null; rate: { limit: number | null; remaining: number | null; reset: number | null } } {
    const token = githubToken();
    return {
      token: token !== null,
      login: this.identity !== null && this.identity.token === token ? this.identity.login : null,
      rate: this.client.rate
    };
  }

  /**
   * The authenticated login, fetching it once if this process has not got one
   * for this token yet (task-46) — what the claim protocol assigns an issue to.
   *
   * Reuses the SAME `identity` field the sweep fills, deliberately: the login
   * is "who does this token authenticate as", a question with one answer per
   * token per process, and a second cache of it would be a second thing to
   * invalidate when `BM_GITHUB_TOKEN` changes. A claim made before the first
   * sweep (a fresh process, someone's first `start`) pays one request for it;
   * every claim after that pays none.
   *
   * `null` when the credential cannot be read back. The protocol treats that as
   * "no assignee to set" and carries on: the claim comment is the claim, and
   * the assignee is a courtesy to a person looking at the issue in the web UI.
   * That `null` is NOT remembered (#270): the next claim asks again, ignoring
   * the sweep's `IDENTITY_RETRY_MS` pacing, because a claim is rare and is the
   * one reader that needs the answer.
   */
  async viewerLogin(token: string): Promise<string | null> {
    if (this.identity !== null && this.identity.token === token) return this.identity.login;
    return this.readIdentity(token);
  }

  /** One `GET /user`: stores the login on a 2xx that carries one, and on anything else records only WHEN it failed — see `identity`. */
  private async readIdentity(token: string): Promise<string | null> {
    const viewer = await this.client.viewer(token);
    const login = viewer.data?.login;
    if (viewer.status >= 200 && viewer.status < 300 && typeof login === 'string' && login.length > 0) {
      this.identity = { token, login };
      this.identityFailedAt = null;
      return login;
    }
    this.identityFailedAt = { token, at: Date.now() };
    return null;
  }

  /** Every cached issue of one repo, in ascending issue number so the board's
   *  order is a property of the data rather than of the order GitHub answered
   *  in. Empty for a repo that has never synced — which renders as a project
   *  with no items and a `polledAt` of `null` saying why. */
  issues(repo: string): GithubIssue[] {
    const state = this.repos.get(repo);
    if (state === undefined) return [];
    return [...state.issues.values()].sort((a, b) => a.number - b.number);
  }

  /**
   * Has the review the `in-review` label guards already ended (#411)? True only when no PR referencing the issue (`pullRefs`) is still open and the most
   * recently closed one (`decidingPull`) merged into the repo's DEFAULT branch. Everything else is `false`: no referencing PR, a latest PR closed unmerged
   * (the person's `review <n> off` stays the exit there, as decision 9 says) — even with an older merged one, such as groom's plan PR, behind it — a latest
   * merge into a feature branch, and a base not learned yet.
   *
   * Read by `mapIssue` through `GithubSource`, which is the whole point: the label is lifted by DERIVATION, never by a write — the server writes tracker items
   * only through the thirteen guarded routes, and a merge seen by the poller is not one of them. Every gate that reads `inReview` inherits the answer.
   */
  reviewLifted(repo: string, number: number): boolean {
    const state = this.repos.get(repo);
    if (state === undefined) return false;
    const deciding = decidingPull(state.pulls, number);
    if (deciding === null || deciding === 'open') return false;
    const [pr, pull] = deciding;
    return pull.mergedAt !== null && state.pullBases.get(pr) === true;
  }

  /**
   * Whether a PR that references this issue is OPEN right now — `decidingPull`'s first answer, off the same index `reviewLifted` reads, so the two never
   * disagree about which PRs reference an issue. `mapIssue` reads it to tell `in-review` with a PR open (`IN_REVIEW_REASON`) from `in-review` with none
   * (`inReviewNoPr`). `true` until this process has finished one sync of the repo: the conservative answer keeps today's sentence and offers no Lift, rather
   * than inviting a person to lift a guard on the strength of an index that does not exist yet. "Finished" is `polledAt`, not the state's existence —
   * `syncRepo` creates the state on its first line and a cold read absorbs page by page, so an issue on page 1 is cached while its open PR on page 2 is
   * not yet indexed, and a cold pagination that fails part-way leaves it so until the next sync succeeds (final review, 2026-11-24).
   *
   * It lags as the index does: a PR opened after the last sync reads as not open until the next one. `pr-mode.md` §8 opens the PR before it adds the label,
   * so a normal execute's label and PR arrive in the same sync; the window is a PR opened by hand later, and a Lift inside it still needs a confirm.
   */
  reviewPullOpen(repo: string, number: number): boolean {
    const state = this.repos.get(repo);
    if (state === undefined || state.polledAt === null) return true;
    return decidingPull(state.pulls, number) === 'open';
  }

  /**
   * The number of the pull request open for this issue, off the same index as `reviewPullOpen`; the newest when several are. `null` for none, and also before
   * the first finished sync, where that method answers `true`: this one names a pull request, and there is none to name.
   */
  openPull(repo: string, number: number): number | null {
    const state = this.repos.get(repo);
    if (state === undefined || state.polledAt === null) return null;
    let newest: number | null = null;
    for (const [pr, pull] of state.pulls) if (pull.open && pull.refs.includes(number) && pr > (newest ?? 0)) newest = pr;
    return newest;
  }

  /**
   * Whether this pull request itself is open, whatever its body references: a run's own pull request names no item, so `openPull` never answers it. `false` for a
   * number the index does not hold, and before the first finished sync.
   */
  pullOpen(repo: string, pr: number): boolean {
    const state = this.repos.get(repo);
    return state !== undefined && state.polledAt !== null && state.pulls.get(pr)?.open === true;
  }

  /** When this process last finished a sync of the repo, in epoch ms, or `null`: how old `openPull` and `issue` are, for a reader that has a newer word. */
  syncedAt(repo: string): number | null {
    const at = this.repos.get(repo)?.polledAt ?? null;
    return at === null ? null : Date.parse(at);
  }

  /**
   * Whether this process has read the repo's comments to the end at least once (`RepoState.commentsRead`). `false` for a repo it has not synced. Until it is
   * `true`, an item with no claim and no hold on it is one nobody has looked at, which the mapper's callers have to say.
   */
  commentsRead(repo: string): boolean {
    return this.repos.get(repo)?.commentsRead === true;
  }

  /**
   * Whether the branch `execute/<number>` is on origin (#995), as of the last sync — or `null` when that was not read: a repo never synced, a read that
   * failed, a repo with nothing flagged, which asks nothing (`learnExecuteRefs`), or an issue flagged since the read, whose push may be newer than it.
   * `null` is never `false`: the sentence `inReviewBlock` builds then leaves the branch out rather than saying it is missing.
   */
  executeOnOrigin(repo: string, number: number): boolean | null {
    const refs = this.repos.get(repo)?.executeRefs ?? null;
    if (refs === null) return null;
    if (refs.numbers.has(number)) return true;
    return refs.asked.has(number) ? false : null;
  }

  /** One cached issue, or `undefined` — the body route's whole lookup. */
  issue(repo: string, number: number): GithubIssue | undefined {
    return this.repos.get(repo)?.issues.get(number);
  }

  /**
   * Every cached comment of one repo (task-46) — the claim protocol's read on
   * the BOARD path, where a per-issue fetch is out of the question: one board
   * render touches every issue of every connected project, and the hourly rate
   * limit would be gone in a minute. `claimsFor` filters this repository-wide
   * bag down to one issue's claims.
   *
   * This is what phase 2's otherwise-unread `comments()` call was for, and it
   * is why that call was made a phase before it had a reader: the polling
   * loop's shape, its budget and its tests were settled without the claim
   * protocol also being new in the same commit.
   *
   * The PROTOCOL itself does not read this — it reads the network, fresh,
   * because a claim posted a second ago has to be visible to the session
   * deciding who won. This accessor is for rendering, where up-to-one-poll-old
   * is the price `polledAt` already advertises.
   */
  comments(repo: string): Iterable<GithubComment> {
    const state = this.repos.get(repo);
    return state === undefined ? [] : state.comments.values();
  }

  /**
   * Did the last permission read say `login` may write to `repo` (#595)? `undefined` when no read has answered yet — which the trust rule reads as untrusted.
   * Synchronous on purpose: every reader of the trust rule runs inside a render or a parse, and the request belongs to `resolveWriters`. A verdict past
   * `WRITER_TTL_MS` is still answered until the re-check replaces it.
   */
  writer(repo: string, login: string): boolean | undefined {
    return this.repos.get(repo)?.writers.get(login)?.write;
  }

  /** `writer` bound to one repo — the `WriterLookup` every caller of the trust rule passes. */
  writerLookup(repo: string): WriterLookup {
    return (login) => this.writer(repo, login);
  }

  /**
   * Ask GitHub, once per login per `WRITER_TTL_MS`, whether each of `logins` may write to `repo` (#595), and cache the verdict `writer` answers.
   *
   * Only logins with no fresh verdict cost a request, asked one at a time. A limit (`failureVerdict`'s non-null `sleepUntil`) goes through `handleFailure`
   * and stops the rest — `reconcileClaimedIssues`' rule: a limit is a fact about the whole repo's budget — and the answer is `false`, so the sync spends
   * nothing more. Every other failure caches no verdict (`permissionVerdict`) — the login stays unresolved, so untrusted — and holds off that login's next
   * ask for `WRITER_RETRY_MS`; a `403` that is not a limit means the token cannot read permissions for anyone, so it stops the rest of this call and holds
   * off every ask on the repo for the same time, warned once per repo. Asleep, it asks nothing and answers `false`.
   *
   * `fresh` skips both hold-offs (#595 review, F4) and nothing else: a fresh verdict is still not re-asked, a limit still stops it, and a failure is still
   * recorded so the POLL keeps backing off. The hold-offs exist to cap what the 15-second sweep spends on a login that keeps failing; `allClaims` is a
   * user-driven read of one issue's claimants, and inheriting the sweep's hold-off there turned one failed read — a restart's first sync timing out on the
   * operator's own login — into five minutes of every start, stop and pin on every issue that login ever claimed refusing, with no retry able to help.
   */
  async resolveWriters(repo: string, logins: Iterable<string>, token: string, opts: { fresh?: boolean } = {}): Promise<boolean> {
    const state = this.stateOf(repo);
    if (this.asleep(state)) return false;
    if (opts.fresh !== true && heldOff(state.writersDeniedAt, WRITER_RETRY_MS, Date.now())) return true;
    for (const login of logins) {
      const known = state.writers.get(login);
      if (known !== undefined && Date.now() - known.checkedAt < WRITER_TTL_MS) continue;
      if (opts.fresh !== true && heldOff(state.writerFailedAt.get(login), WRITER_RETRY_MS, Date.now())) continue;
      const res = await this.client.collaboratorPermission(repo, login, { token });
      const failure = failureVerdict(res, Date.now());
      if (failure !== null && failure.sleepUntil !== null) {
        this.handleFailure(state, res);
        return false;
      }
      const verdict = permissionVerdict(res);
      if (verdict !== null) {
        state.writers.set(login, { write: verdict, checkedAt: Date.now() });
        state.writerFailedAt.delete(login);
        continue;
      }
      state.writerFailedAt.set(login, Date.now());
      if (res.status === 403) {
        state.writersDeniedAt = Date.now();
        if (!state.writersWarned) {
          state.writersWarned = true;
          console.warn(`tracker ${repo}: cannot read collaborator permissions (${res.error ?? 'HTTP 403'}) — MEMBER/COLLABORATOR claims stay untrusted`);
        }
        break;
      }
    }
    return true;
  }

  /**
   * Take one issue straight off a write's response into the cache (task-46,
   * §6.2's "absorption").
   *
   * Without this a capture would not appear on the board until the next poll —
   * up to fifteen seconds of a person watching an issue they just filed not
   * exist. With it, the very next `GET /api/items` lists it.
   *
   * Shares `storeIssues` with the list read rather than restating it: pull
   * requests are dropped (the one write that could ever hand one back is none
   * of them, and the rule costs a line).
   *
   * The high-water mark is deliberately NOT moved, on a cold repo or a warm one (#852). The mark says the LIST has been read up to there, and one written
   * issue proves nothing about the others. The next read asks from the old mark, returns this issue with whatever else changed, and the upsert absorbs it.
   *
   * The moment is remembered, so a list answer that was already in flight when this write landed does not put the older copy back (`upsertNewer`, #876).
   *
   * `polledAt` is deliberately NOT moved: nothing was polled. The board's age
   * line answers "when did we last read this repo", and a write is not a read —
   * moving it would report a freshness the other 99 issues in the cache do not
   * have.
   */
  absorbIssue(repo: string, issue: GithubIssue): void {
    const state = this.stateOf(repo);
    const at = this.moment();
    this.storeIssues(state, [issue], at);
    state.issueWrites.set(issue.number, at);
  }

  /**
   * The sha256 of the body this cache saw under `stamp` for one issue (bug #234), or `undefined` when it never saw that stamp, has evicted it, or saw it
   * with two different bodies. `patchBody` is the one reader: it lets a body write through when the stamp the caller holds names the body GitHub still
   * has, however many polls ago the cache moved past that stamp.
   *
   * Exact stamp only, never "the newest stamp at or before": a newer copy may already hold another session's body, and matching against it would approve
   * the overwrite the check exists to prevent.
   */
  bodyHashAt(repo: string, number: number, stamp: string): string | undefined {
    return this.repos.get(repo)?.bodyStamps.get(number)?.get(stamp) ?? undefined;
  }

  /** The comment half of the same absorption: a claim this process just posted
   *  or edited is in the cache before the request that made it returns, so the
   *  next board read maps the item as claimed. Keyed by comment id, so an edit
   *  replaces rather than duplicates — the same upsert `syncRepo` does, and
   *  remembered as `absorbIssue` remembers its write. */
  absorbComment(repo: string, comment: GithubComment): void {
    const state = this.stateOf(repo);
    const at = this.moment();
    this.storeComment(state, comment, at);
    state.commentWrites.set(comment.id, at);
  }

  /**
   * Drop one comment from the cache — the deletion half, for the ONE thing the
   * protocol deletes: a claim its own `claim` call retires, seconds after posting it.
   *
   * The poller's repository-wide comment read is conditional and incremental
   * (`since` plus an ETag), so a comment that no longer exists is never
   * mentioned again by any later response. The per-issue reconcile in
   * `syncRepo` catches that within a tick for ANY deletion — including a claim
   * deleted by another machine's server, which never reaches this method
   * (bug-55) — so this is no longer the only thing standing between a deleted
   * claim and a permanent ghost. It stays as the zero-latency path for the
   * deletion this process made itself: the next board read is right at once,
   * not after the next poll. The removal is remembered like a write, so a list
   * sent before it does not bring the comment back (#876).
   */
  forgetComment(repo: string, commentId: number): void {
    const state = this.repos.get(repo);
    if (state === undefined) return;
    state.comments.delete(commentId);
    state.commentWrites.set(commentId, this.moment());
  }

  /**
   * Drop everything this cache holds about one issue that is gone — deleted, transferred, or out of the token's sight (#1028): its row, its body stamps, its
   * comments, its reconcile memory and the write times of all of them. The one home of "what a gone issue leaves behind", so a per-issue record added to
   * `RepoState` has one place to be added to. `executeRefs` names issue numbers too, but it is replaced whole by the same sync a few steps later.
   *
   * Comments go by `claimsFor`'s membership rule, the `issue_url` SUFFIX, claim or not. No write time is kept for them, unlike `forgetComment`'s: both callers
   * are inside the repo's sync, after its last list answer was absorbed, so nothing older is still to come.
   */
  private forgetIssue(state: RepoState, number: number): void {
    state.issues.delete(number);
    state.bodyStamps.delete(number);
    state.issueWrites.delete(number);
    state.issueChecks.delete(number);
    for (const comment of commentsOn(state, number)) {
      state.comments.delete(comment.id);
      state.commentWrites.delete(comment.id);
    }
  }

  /**
   * The connection fields for one repo (spec §5.4), and since #17 its effective sync interval, read per call through `intervals()` from the `trackerSync` collection (`15s` while the store is down). `access` reads
   * `no-token` whenever there is no token, whatever the last sync said: the
   * credential is read per call (see `token.util.ts`), so removing it from the
   * environment and restarting is immediately visible, and a stale `ok` from
   * before it was removed would be a lie the card renders.
   */
  async summary(repo: string): Promise<SourceSummary> {
    // Degrades: with the store down the card shows the default, never an error — the items list and the Sources card are reads, and the writes gate on their own.
    return this.summaryFrom(repo, await this.intervals());
  }

  /** `summary` over an interval map the caller already holds — one read, many rows (#934). The map is one request's own and is never kept past it, so a saved
   *  interval shows on the next read. */
  summaryFrom(repo: string, intervals: ReadonlyMap<string, SyncInterval>): SourceSummary {
    const interval = intervalFor(intervals, repo);
    const state = this.repos.get(repo);
    if (githubToken() === null) {
      return { repo, polledAt: state?.polledAt ?? null, access: 'no-token', detail: null, interval };
    }
    // A repo with a token and no state yet has not failed at anything — it has
    // simply not been polled, which `polledAt: null` already says. `ok` here
    // is "nothing is wrong", not "we have read it".
    if (state === undefined) return { repo, polledAt: null, access: 'ok', detail: null, interval };
    return { repo, polledAt: state.polledAt, access: state.access, detail: state.detail, interval };
  }

  /**
   * The refusal for a project whose repo's sync is `off` (#17, spec §8), or `null` — a files, unsupported or store-less project, or a repo at any other
   * interval. The ONE home of that sentence on the server: every refusal of an `off` repo calls this or `syncOffBlocks` and none composes the words (the client's
   * `syncOffReason` pins the same literal from its side). Resolved the way `connectedRepos` resolves a project, per call, so a marker
   * committed or removed a second ago answers correctly.
   *
   * Why `off` refuses writes at all: the cache is frozen, so a write would be judged against a picture of the issue that may be hours old — a claim race
   * decided against a comment list nobody has re-read — and the board would not show the write's own result until sync came back on.
   */
  async syncOffBlock(projectPath: string): Promise<string | null> {
    return (await this.syncOffBlocks([projectPath])).get(projectPath) ?? null;
  }

  /**
   * `syncOffBlock` for many projects at once, keyed by the path given, from ONE read of the `trackerSync` collection however many there are — the PR list asks
   * about every registered repo on a 60 s poll, and one read per repo fetched the same whole collection each time (#826). No read at all when no path resolves
   * to a tracker with a valid repo, so a files-only caller answers whatever the store's state.
   */
  async syncOffBlocks(projectPaths: string[]): Promise<Map<string, string | null>> {
    const blocks = new Map<string, string | null>();
    const repos = new Map<string, string>();
    for (const path of projectPaths) {
      blocks.set(path, null);
      const resolved = resolveSource(path, TRACKER_SOURCE_KINDS);
      if (resolved.kind === 'tracker' && isRepo(resolved.marker.repo)) repos.set(path, resolved.marker.repo);
    }
    if (repos.size === 0) return blocks;
    // The GATE, not a degrade: with the store down (or its file refused) the answer is unknown, and "not off" would let a write through that `off` would refuse.
    // `DatabaseUnavailableError` propagates to the global filter's 503; a files project never reaches the read.
    const intervals = await this.syncStore.readAll();
    for (const [path, repo] of repos) {
      if (intervalFor(intervals, repo) === 'off') blocks.set(path, `sync is off for ${repo} — turn it on in GitHub › Settings`);
    }
    return blocks;
  }

  /** The repos the registry currently resolves to `github`, de-duplicated.
   *  Re-read per call, never remembered: both the registry and each project's
   *  marker are per-request reads everywhere else in this server, and a poller
   *  holding the only stale copy of them would poll a repo nobody is connected
   *  to any more. */
  connectedRepos(): string[] {
    const seen = new Set<string>();
    for (const project of this.registry.load().projects) {
      const resolved = resolveSource(project.path, TRACKER_SOURCE_KINDS);
      if (resolved.kind !== 'tracker') continue;
      const repo = resolved.marker.repo;
      if (isRepo(repo)) seen.add(repo);
    }
    return [...seen];
  }

  /**
   * Whether `arm()` should start a chain at all — a cheap early-out, not the
   * rule. The RULE is enforced in `sweep()`, which reads both halves fresh at
   * the top of EVERY tick and returns without scheduling a successor when
   * either is missing; that is what disarms a chain when the token is removed
   * or the last connected project is unregistered, and it is the check
   * `test/tracker/tracker-poll.test.ts`'s four arming cases drive. (Within one tick
   * the pair is read once, before the awaits, and deliberately not re-read
   * afterwards: a token removed mid-tick costs at most the requests of the
   * tick already in flight, and the next tick — which cannot start before
   * this one finishes — sees it.) This early-out only saves kicking off a
   * tick that would immediately discover it has nothing to do.
   *
   * Since #17 "connected" means connected AND on, or still owed its one cold attempt (`live` below) — so every repo `off` after its cold sync reads false
   * here, and `sweep` makes the same judgement before it schedules a successor.
   */
  private shouldPoll(intervals: ReadonlyMap<string, SyncInterval>): boolean {
    return githubToken() !== null && this.connectedRepos().some((repo) => this.live(repo, intervalFor(intervals, repo)));
  }

  /** Whether a repo at `interval` will ever be due again: any interval but `off`, or `off` with its cold attempt still unspent. */
  private live(repo: string, interval: SyncInterval): boolean {
    if (interval !== 'off') return true;
    const state = this.repos.get(repo);
    return state === undefined || (state.polledAt === null && state.lastSyncAt === null);
  }

  /**
   * Whether this tick should sync `repo`. Never synced (or never attempted) is due at every interval — the cold-boot sync — and an `off` repo is due for
   * that alone. Otherwise one full interval since the last attempt FINISHED, so a repo moved to a faster interval is due at once if its last sync is already
   * older than the new one, and a repo moved to a slower one simply waits longer.
   *
   * An interval no longer than the base tick — `15s` — is due on EVERY tick, with no clock comparison at all. That is today's behaviour byte for byte, and
   * it is not a shortcut: a scheduled tick starts `TRACKER_POLL_MS` after the previous sweep FINISHED, so the comparison could only ever say yes there, and
   * the only ticks that come sooner — `arm()` restarting a dead chain, a caller awaiting `tick()` — are exactly the ones where skipping the repo that the
   * chain exists for would be a surprise.
   */
  private due(repo: string, interval: SyncInterval, now: number): boolean {
    const ms = SYNC_INTERVALS[interval];
    if (ms === null) return this.live(repo, interval);
    if (ms <= TRACKER_POLL_MS) return true;
    const last = this.repos.get(repo)?.lastSyncAt ?? null;
    return last === null || now - last >= ms;
  }

  /** The next link, `TRACKER_POLL_MS` out; the chain refuses it after shutdown and while one is already pending. */
  private schedule(): void {
    this.chain.arm(TRACKER_POLL_MS);
  }

  private async sweep(): Promise<void> {
    const token = githubToken();
    const repos = this.connectedRepos();
    // Disarmed the tick that finds either half missing (spec §5.1): no token,
    // nothing connected, or both. Nothing below may run without a token — this
    // is the loop's whole "off" state.
    if (token === null || repos.length === 0) {
      // A press that armed this tick marked repos to force; this exit consumes none of them, and left behind they would force the next armed sweep.
      this.forceNow.clear();
      return;
    }
    // Taken before any await, so a press that lands while this sweep is out never reaches THIS sweep's set: it joins the sweep when `sweepRun` holds its
    // repo, and otherwise (a named press for a repo outside `sweepRun`, #712) adds to `forceNow` mid-sweep for the NEXT sweep to take. So nothing here may
    // clear `forceNow` after this point — that would drop the press the follow-up sweep exists to honour.
    const forced = new Set(this.forceNow);
    this.forceNow.clear();
    this.sweepRun = forced;

    // Once per token per process — see `identity` above. A failed read is not
    // stored (#270), but nor is it retried every tick: the sweep waits
    // `IDENTITY_RETRY_MS` after one before asking again for the same token,
    // since the access states the card shows beside the login already report a
    // credential that cannot be used. A changed token asks at once.
    if (this.identity === null || this.identity.token !== token) {
      const failed = this.identityFailedAt;
      if (failed === null || failed.token !== token || Date.now() - failed.at >= IDENTITY_RETRY_MS) await this.readIdentity(token);
    }

    // Due-ness is judged once, up front, against the settings as they read at the top of the tick; a setting changed mid-tick is honoured from the NEXT
    // tick, and a sync already in flight for a repo just switched off finishes normally rather than being abandoned half-absorbed (Review Focus 2).
    const intervals = await this.intervals();
    const now = Date.now();
    const run = repos.filter((repo) => forced.has(repo) || this.due(repo, intervalFor(intervals, repo), now));
    this.sweepRun = new Set(run);
    for (const repo of run) this.owed.add(repo);
    try {
      for (const repo of run) {
        const state = this.stateOf(repo);
        // The asleep early return in `syncRepo` makes no request, so it must not count as an attempt — see `lastSyncAt`.
        const asleep = this.asleep(state);
        const refsBefore = state.executeRefs;
        try {
          await this.syncRepo(repo, token);
        } finally {
          if (!asleep) state.lastSyncAt = Date.now();
          // Still the object from before: this sync ended ahead of `learnExecuteRefs`, by any of its early returns or a throw, so origin was not read and the
          // old answer could say "not on origin" of a branch pushed since — for as long as the earlier read keeps failing. Here, not at each return, so a
          // return added later cannot forget it. An asleep repo made no request and keeps what its last sync read, as every other cache does.
          if (!asleep && state.executeRefs === refsBefore) state.executeRefs = null;
          this.owed.delete(repo);
        }
      }
    } finally {
      // A sync that threw ends the sweep; the repos after it are no longer owed by anything, and must not read `syncing…` until the next one.
      this.owed.clear();
    }

    // No successor when nothing will ever be due again — every repo `off` and its cold attempt spent. That is the disarm; `arm()` restarts the chain the
    // moment a repo is turned back on. The settings are re-read here, after the awaits, so a repo switched off during this tick disarms on this tick.
    const after = await this.intervals();
    if (!this.connectedRepos().some((repo) => this.live(repo, intervalFor(after, repo)))) return;
    this.schedule();
  }

  private stateOf(repo: string): RepoState {
    let state = this.repos.get(repo);
    if (state === undefined) {
      state = {
        issues: new Map(),
        bodyStamps: new Map(),
        comments: new Map(),
        issueWrites: new Map(),
        commentWrites: new Map(),
        hwm: null,
        commentsHwm: null,
        issuesHeld: null,
        commentsHeld: null,
        commentsRead: false,
        issuesEtag: null,
        commentsEtag: null,
        issueChecks: new Map(),
        presenceCheckedAt: null,
        polledAt: null,
        access: 'ok',
        detail: null,
        labelsEnsured: false,
        labelsRefusedAt: null,
        sleepUntil: null,
        secondaryUntil: null,
        lastSyncAt: null,
        pulls: new Map(),
        pullBases: new Map(),
        pullBaseFailedAt: new Map(),
        executeRefs: null,
        executeRefsFailedAt: null,
        writers: new Map(),
        writersWarned: false,
        writerFailedAt: new Map(),
        writersDeniedAt: null
      };
      this.repos.set(repo, state);
    }
    return state;
  }

  private async syncRepo(repo: string, token: string): Promise<void> {
    const state = this.stateOf(repo);

    // Asleep under a rate limit: no request at all, not even a conditional
    // one. A `304` is free against the budget but a 403 is not, and asking
    // again before the reset is how an app earns a secondary limit on top of
    // the one it already has.
    if (this.asleep(state)) return;
    state.sleepUntil = null;
    state.secondaryUntil = null;

    // Cold: this process has never read the repo successfully. Taken before the request, because the branches below are what stamp `polledAt`.
    const cold = state.polledAt === null;
    let pages = 0;

    // Unbounded on purpose, cold or not (#712): the Done column and the claim counters are read from what this returns, so a cold read capped at N pages
    // would show a short Done column and seed a new claim's counters from the wrong prior claim. The memory #712 weighed is in the comment bodies instead,
    // which `cachedComment` drops for every comment no reader here parses.
    // Its cost, measured (#761): after the 2026-12-09 restart, 9 repos cold-synced one after another, the last at about +3 min. A repo still waiting reads
    // `syncing…`, not an empty board, because `sweep()` puts every repo of the run in `owed` first. Declined: cold-syncing repos concurrently (GitHub's REST
    // guidance is one token's requests in series, and a secondary limit sleeps every repo) and a page cap (it breaks the Done column and the claim-counter
    // seeding #712 protects). The one way out left is a cache that survives a restart — a separate project, with no backlog item filed for it here.
    let sentAt = this.moment();
    let askedAt = Date.now();
    const whole = state.hwm === null;
    const first = await this.client.issues(repo, { token, since: sinceFor(state.hwm, state.issuesHeld), etag: state.issuesEtag });
    if (this.handleFailure(state, first)) return;

    if (first.status === 304) {
      // Nothing changed, so the CACHE stays exactly as it was — and `polledAt`
      // moves anyway, because the age the board renders means "since we last
      // successfully checked", not "how old these items are". A conditional
      // request that came back `304` IS a successful check: it proves the repo
      // is reachable, the token works, and nothing has changed since. Freezing
      // the age on a repo nobody is editing would make a healthy connection
      // look progressively more broken, which is the opposite of what the
      // rendered age exists to tell an operator.
      //
      // Task-45 shipped the other reading — its authoritative test case said
      // the cache AND `polledAt` both stay put, disagreeing with spec §12.2 —
      // and recorded the disagreement for this phase to settle rather than
      // rediscover. Settled here, 2026-09-18, in the spec's favour (task-46).
      state.polledAt = new Date().toISOString();
      state.access = 'ok';
      state.detail = null;
    } else if (first.status === 200) {
      let page = first;
      // Only the first page's ETag could be worth keeping, since a later
      // page's names a URL nobody asks for twice — and it is kept only when
      // that page was the whole list (`wholeListEtag`, #876). Stored after the LAST page is absorbed (#865):
      // a sync that fails part-way returns above it, so the ETag stays the one
      // from the last sync whose every row this cache holds.
      for (;;) {
        this.absorbIssues(state, page.data ?? [], sentAt);
        pages++;
        if (page.next === null) break;
        sentAt = this.moment();
        const nextPage = await this.client.page<GithubIssue[]>(page.next, { token });
        if (this.handleFailure(state, nextPage)) return;
        if (nextPage.status !== 200) break;
        page = nextPage;
      }
      state.issuesEtag = wholeListEtag(first);
      if (page.next === null) state.issuesHeld = heldMark(state.issuesHeld, state.hwm, askedAt, state.issuesEtag !== null);
      // A read with no `since` that reached its last page has just listed every open issue, so it is a presence check already made (#1028).
      if (whole && page.next === null) this.presenceAttempted(repo, state);
      state.polledAt = new Date().toISOString();
      state.access = 'ok';
      state.detail = null;
    }

    // One line per repo per process, at the end of its first successful issues read (#332). On 2026-10-22 the 5m repos read `polledAt` set and zero issues
    // for minutes after a restart, and the code shows no path that stamps without absorbing — the process's logs went with its container, so nothing could
    // say which half failed. This line does: a count of 0 here is "the read came back empty"; a real count here and an empty board later is "it filled and
    // something emptied it". Only the cold sync logs — at a 15 s interval per repo, logging every sync would be the whole log. A cold sync that failed
    // logs nothing and stays cold, so the next one to succeed is the one that logs.
    if (cold && state.polledAt !== null) {
      console.log(`tracker ${repo}: cold sync ${first.status} — ${state.issues.size} issues cached, ${pages} page(s)`);
    }

    // Made on EVERY tick that got past the issues read, including a 304 one
    // (spec §5.1). It had no reader at all in phase 2, deliberately: skipping
    // it while it had none would have moved the polling loop's shape, its
    // budget and its tests into the phase that also introduced the claim
    // protocol they feed. Since task-46 `comments()` reads this cache, and the
    // loop itself did not have to change.
    // `commentsHwm`, never `hwm` — see that field for the incident. And
    // PAGINATED to the end, exactly as the issues loop above is: a repo with
    // more than a hundred comments newer than the mark would otherwise land
    // only its first page, and the claim the CLI needs is as likely to be on
    // the second as on the first.
    sentAt = this.moment();
    askedAt = Date.now();
    const comments = await this.client.comments(repo, { token, since: sinceFor(state.commentsHwm, state.commentsHeld), etag: state.commentsEtag });
    if (this.handleFailure(state, comments)) return;
    if (comments.status === 200) {
      let page = comments;
      for (;;) {
        this.absorbComments(state, page.data ?? [], sentAt);
        if (page.next === null) {
          state.commentsRead = true;
          break;
        }
        sentAt = this.moment();
        const nextPage = await this.client.page<GithubComment[]>(page.next, { token });
        if (this.handleFailure(state, nextPage)) return;
        if (nextPage.status !== 200) break;
        page = nextPage;
      }
      // After the last page, and only for a one-page list, as the issues ETag is.
      state.commentsEtag = wholeListEtag(comments);
      if (page.next === null) state.commentsHeld = heldMark(state.commentsHeld, state.commentsHwm, askedAt, state.commentsEtag !== null);
    }

    // The permission verdicts the trust rule needs (#595), before the reconcile, which picks the issues to re-read from the claims that parse — and a
    // MEMBER's claim does not parse until their verdict is in. `false` means a limit, already recorded as `access`.
    if (!(await this.resolveWriters(repo, writerLogins([...state.issues.values(), ...state.comments.values()]), token))) return;

    // Only once BOTH repo-wide reads succeeded (a failure returned above), so
    // the reconcile judges a cache that is as current as the repo-wide stream
    // can make it. It returns `false` when it hit a failure, which has already
    // been recorded as this repo's `access` — and a rate-limited repo must not
    // go on to spend requests on labels either.
    if (!(await this.reconcileClaimedIssues(repo, token, state))) return;

    // After the reconcile, so an issue it forgot is not asked about twice, and before the write times are emptied: a row this reads is upserted against them.
    if (!(await this.checkPresence(repo, token, state))) return;

    // Every list answer of this sync is in, so no copy older than a remembered write can still arrive — see `RepoState.issueWrites`.
    state.issueWrites.clear();
    state.commentWrites.clear();

    // After the reconcile, for the same reason: `false` here means a limit, recorded as `access`, and a limited repo must not spend requests on labels either.
    // Any other failed PR read is that PR's alone (#421), so the labels below are still reached.
    if (!(await this.learnReviewBases(repo, token, state))) return;

    // After the bases, which decide whether a review is lifted and so whether anything needs this read. `false` is a limit here too.
    if (!(await this.learnExecuteRefs(repo, token, state))) return;

    // The bootstrap, after the first sync that proved the repo is readable
    // (spec §5.2). The poller's one write to GitHub.
    if (!state.labelsEnsured) await this.ensureLabels(repo, token, state);
  }

  /**
   * Re-read the comments of every issue the cache holds an UNRELEASED claim on,
   * and let that fresh list be the truth for that issue (bug-55) — except a
   * closed issue whose claims have all lapsed (**Cost**, below).
   *
   * The repo-wide read above can never see a deletion — `since` returns what
   * was created or edited, and a deleted comment is neither — so a claim that
   * lost the race and was deleted by ANOTHER machine's server sat in this cache
   * for good: a phantom remote run, an `executing` card, and the answer
   * `readClaim` gave. Fixed here, in the one bag all three read, rather than in
   * each reader. A reader-side "ignore a claim with a lower live rival" was
   * weighed and rejected: once the winner releases, the ghost is the lowest
   * unreleased claim and is drawn as the holder again — and the cache itself
   * would still be wrong. A periodic full resync was rejected too: a ghost would
   * live a whole resync period, at a cost that scales with the repo's comment
   * count rather than with what is held.
   *
   * **Cost.** Only issues with an unreleased claim are asked about, so a repo
   * with nothing running costs zero extra requests, and each re-check is
   * conditional on the last one's ETag, so a quiet held issue is a `304` —
   * which GitHub does not count against the hourly budget. An issue with a
   * hundred comments or more has no ETag to send (`wholeListEtag`, #876) and is
   * read in full each tick while it is held: page 1 answering `304` said
   * nothing about the newest comments, which are on the last page, and the
   * remembered ids then deleted them from the cache. The spec's
   * two-requests-per-tick arithmetic (`TRACKER_POLL_MS`) is therefore unchanged
   * for everything but the budget-free `304`s and the tick after a claim moves.
   *
   * An issue cached as CLOSED whose unreleased claims have ALL lapsed (`claimHeartbeatLive`) is not asked about (#1049). Nobody releases such a claim — its
   * session is gone, and the server does not write one off on its own — so the issue used to cost a request per sync for good. "Closed" alone would be too
   * early: a session may close its issue before it releases, and a race loser deleted in that window would stay cached as a fresh remote run, the very ghost
   * this method exists for. A number missing from `issues` counts as open. The claim stays cached, a release still arrives as an edit through the repo-wide
   * read, and leaving the list drops the issue's `issueChecks` entry, so a reopened one is read in full. Accepted: a claim deleted elsewhere after its issue
   * closed AND its heartbeat lapsed stays until a restart, which takes a server that slept through that whole window, since a loser is deleted in seconds.
   *
   * **Absent means deleted — except when young.** A cached comment on the issue
   * that the list does not carry is dropped, unless its `created_at` is within
   * `RECONCILE_GRACE_MS` of the moment the request was sent: GitHub's listing
   * is eventually consistent, and a claim this process absorbed a second ago
   * may not be in a list made now.
   *
   * **Upsert without the mark.** Every listed comment goes through the cache's
   * one upsert, as `absorbComments`' do, so a claim released or deleted here
   * while this read was out stays that way (#876); but `commentsHwm` is NOT moved: it belongs
   * to the repo-wide stream alone, and the task-46 incident that field's doc
   * describes is exactly what a mark shared between two streams re-opens.
   *
   * Returns `false` on the first failed response — already recorded by
   * `handleFailure` — leaving that issue's cached comments untouched and asking
   * about no further issue this tick: a rate limit must not be hammered by the
   * remaining issues. A `404` or a `410` is NOT a failure here: the issue is
   * out of the token's sight or deleted (GitHub answers `410` for a deleted
   * one), so its comments are gone too, and `forgetIssue` drops it whole.
   * (Every other `404` in this file means the REPO is unreadable, which the
   * repo-wide reads that just succeeded rule out.) Read as the repo's failure,
   * the `410` kept a repo on `error` for good, with the labels and every later
   * claimed issue never reached again (#1028). An issue filed or claimed within
   * `RECONCILE_GRACE_MS` is left alone and asked about again next tick, for the
   * same replication lag as below.
   *
   * **Unread is not empty (#866).** A page whose `data` is not an array says nothing about which comments exist, so it ends the read like a page that did not
   * answer `200`: the issue is skipped this tick, nothing is deleted, and `issueChecks` keeps the last good read's ETag and ids, so the next tick asks again.
   * Counted as empty it deleted a live claim, and the board showed an item a session was working on as free. The client answers `status: 0` for such a page
   * already (#865); the check stands here too because this is where the delete is.
   */
  private async reconcileClaimedIssues(repo: string, token: string, state: RepoState): Promise<boolean> {
    const claimed: number[] = [];
    const nowMs = Date.now();
    for (const [number, claims] of claimsByIssue(state.comments.values(), this.writerLookup(repo))) {
      const closed = state.issues.get(number)?.state === 'closed';
      if (claims.some((c) => c.record.released === undefined && (!closed || claimHeartbeatLive(c.record.heartbeat, nowMs)))) claimed.push(number);
    }
    claimed.sort((a, b) => a - b);
    for (const number of state.issueChecks.keys()) {
      if (!claimed.includes(number)) state.issueChecks.delete(number);
    }

    for (const number of claimed) {
      const prior = state.issueChecks.get(number);
      const askedAtMs = Date.now();
      let sentAt = this.moment();
      const first = await this.client.issueComments(repo, number, { token, etag: prior?.etag ?? null });

      // Each comment with the moment its own page was asked for.
      const listed: { comment: GithubComment; sentAt: number }[] = [];
      let check: { etag: string | null; ids: ReadonlySet<number> };
      if (first.status === 304) {
        // An ETag is only ever sent from a remembered check, so `prior` is
        // there; the guard is for the type, and skips rather than guesses.
        if (prior === undefined) continue;
        check = prior;
      } else if (first.status === 404 || first.status === 410) {
        const row = state.issues.get(number);
        const young = isYoung(row?.created_at, askedAtMs) || commentsOn(state, number).some((c) => isYoung(c.created_at, askedAtMs));
        if (!young) this.forgetIssue(state, number);
        continue;
      } else {
        if (this.handleFailure(state, first)) return false;
        if (first.status !== 200) continue;
        // Paginated to the END before anything is deleted: a partial list
        // would read every comment on the unread pages as deleted.
        let page = first;
        let complete = true;
        for (;;) {
          // Unread, not empty (#866): what this page would have listed is unknown, so nothing may be deleted for being absent from it.
          if (!Array.isArray(page.data)) {
            complete = false;
            break;
          }
          for (const comment of page.data) if (typeof comment?.id === 'number') listed.push({ comment, sentAt });
          if (page.next === null) break;
          sentAt = this.moment();
          const nextPage = await this.client.page<GithubComment[]>(page.next, { token });
          if (this.handleFailure(state, nextPage)) return false;
          if (nextPage.status !== 200) {
            complete = false;
            break;
          }
          page = nextPage;
        }
        if (!complete) continue;
        check = { etag: wholeListEtag(first), ids: new Set(listed.map((l) => l.comment.id)) };
      }

      // Over every cached comment on the issue, claim or not: a deleted attention comment is as gone as a deleted claim.
      for (const comment of commentsOn(state, number)) {
        if (check.ids.has(comment.id) || isYoung(comment.created_at, askedAtMs)) continue;
        state.comments.delete(comment.id);
      }
      for (const row of listed) this.storeComment(state, row.comment, row.sentAt);
      state.issueChecks.set(number, check);
    }
    return true;
  }

  /** A presence check of `repo` was made or tried: the hour starts over, and a press that asked for one has been answered. */
  private presenceAttempted(repo: string, state: RepoState): void {
    state.presenceCheckedAt = Date.now();
    this.presenceAsked.delete(repo);
  }

  /**
   * Find the cached OPEN issues that have left the repo, and forget them (#1028).
   *
   * The incremental read returns what changed, and a deleted or transferred issue is never mentioned by it again. The reconcile above notices only an issue
   * somebody has claimed, so an unclaimed one stayed on the board as open work, was offered to every tick and run, and answered an error to whoever took it.
   * Once every `PRESENCE_CHECK_MS`, and once for each `Sync now`, the open issues are listed to the last page and every cached open one missing from that list
   * is read by number. **The list only raises the question; the single read answers it**: `404` and `410` mean gone, and so does a `200` naming another repo,
   * which is where GitHub redirects a transferred issue. A `200` from this repo is stored like any other row — closed since, or a list that lagged. Any other
   * answer changes nothing, and that issue is missing again at the next check.
   *
   * **Another name than the marker's is not yet another repo:** a renamed repo answers under its new name for every issue. The list's rows say what the repo is
   * called now, and when none does — the list came back empty — the repo itself is asked, once per check. A name it could not learn forgets nothing.
   *
   * **Unread is not empty (#866).** A page that did not answer `200`, or whose `data` is not an array, ends the check with nothing asked and nothing forgotten.
   * An issue younger than `RECONCILE_GRACE_MS` is not asked about, because GitHub's listing lags. At most `PRESENCE_READS_MAX` are read per check, lowest
   * number first; the forgotten ones leave the cache, so the next check starts at the rest.
   *
   * An attempt counts, whatever came of it: retrying a failed list every tick would spend the budget #867 protects. A repo with no open issue cached costs
   * nothing. As in `learnReviewBases`, only a limit goes through `handleFailure` and returns `false`; any other failure is this check's alone, since the
   * repo-wide reads that just succeeded prove the repo is readable.
   *
   * A deleted CLOSED issue is not looked for: it stays in Done until a restart. Finding it would take a full read of every issue the repo ever had.
   */
  private async checkPresence(repo: string, token: string, state: RepoState): Promise<boolean> {
    const last = state.presenceCheckedAt;
    if (!this.presenceAsked.has(repo) && last !== null && Date.now() - last < PRESENCE_CHECK_MS) return true;
    if (![...state.issues.values()].some((i) => i.state === 'open')) return true;
    this.presenceAttempted(repo, state);

    const askedAtMs = Date.now();
    const present = new Set<number>();
    // The names this repo answers under: the marker's, and the one GitHub uses now, which differs once the repo was renamed. The list's own rows state that
    // one; a list with no row to state it leaves it unknown, and it is asked for below the first time a single read names a repo not in here.
    const names = new Set<string>([repo.toLowerCase()]);
    let nameKnown = false;
    let nameAsked = false;
    let page = await this.client.openIssues(repo, { token });
    for (;;) {
      if (this.limited(state, page)) return false;
      if (page.status !== 200 || !Array.isArray(page.data)) return true;
      for (const row of page.data) {
        if (typeof row?.number !== 'number') continue;
        present.add(row.number);
        const name = repoNamed(row);
        if (name === null) continue;
        names.add(name);
        nameKnown = true;
      }
      if (page.next === null) break;
      page = await this.client.page<GithubIssue[]>(page.next, { token });
    }

    const missing = [...state.issues.values()]
      .filter((i) => i.state === 'open' && !present.has(i.number) && !isYoung(i.created_at, askedAtMs))
      .map((i) => i.number)
      .sort((a, b) => a - b)
      .slice(0, PRESENCE_READS_MAX);
    for (const number of missing) {
      // Closed by a write of this server while the reads before it were out: it is accounted for.
      const cached = state.issues.get(number);
      if (cached?.state !== 'open') continue;
      const sentAt = this.moment();
      const res = await this.client.issue(repo, number, { token });
      if (this.limited(state, res)) return false;
      if (res.status === 404 || res.status === 410) {
        this.forgetIssue(state, number);
        continue;
      }
      if (res.status !== 200 || typeof res.data?.number !== 'number') continue;
      // A row that names no repo is this one's: only a stated other name is evidence of a transfer.
      const name = repoNamed(res.data);
      if (name !== null && !names.has(name)) {
        if (!nameKnown && !nameAsked) {
          nameAsked = true;
          const own = await this.client.repository(repo, { token });
          if (this.limited(state, own)) return false;
          const current: unknown = own.status === 200 ? own.data?.full_name : undefined;
          if (typeof current === 'string') {
            names.add(current.toLowerCase());
            nameKnown = true;
          }
        }
        // Another name proves nothing while this repo's own is unknown: after a rename every issue answers with one.
        if (!nameKnown) continue;
        if (!names.has(name)) {
          this.forgetIssue(state, number);
          continue;
        }
      }
      if (res.data.number === number) this.storeIssues(state, [res.data], sentAt);
    }
    return true;
  }

  /** Record a limit in `res` as the repo's, and say whether there was one. Every other failure is left to the caller, with `access` as it was. */
  private limited(state: RepoState, res: GithubResponse<unknown>): boolean {
    const verdict = failureVerdict(res, Date.now());
    if (verdict === null || verdict.sleepUntil === null) return false;
    return this.handleFailure(state, res);
  }

  /**
   * Learn the base of the one PR that could lift an `in-review` label (#411): for each cached issue carrying the label, ask `GET /pulls/<n>` of its
   * `decidingPull` when that PR merged and this process does not know its base yet. An issue without the label costs nothing, an issue with an open
   * referencing PR or a latest PR closed unmerged costs nothing (it cannot be lifted whatever the bases say), a CLOSED issue costs nothing (no gate reads the
   * flag on one), and a PR is asked about once — so a quiet repo spends zero requests here.
   *
   * Only a limit (`failureVerdict`'s non-null `sleepUntil`, hourly or secondary) goes through `handleFailure` and returns `false`, asking about no further PR
   * this tick: it is a fact about the whole repo's budget, and a limited repo must not spend more requests. Every other failed answer — a `404`, a 5xx, a
   * transport failure, a 401 or 403 that is not a limit — is a fact about one PR (#421, #441): the repo-wide reads that just succeeded prove the REPO is
   * readable, so `access` and `detail` stay as they read, and the next PR is still asked about, since stopping would starve every later issue's base behind
   * one PR that keeps failing. The base stays unknown, the label stays read, and that PR is asked about again after `PULL_BASE_RETRY_MS` (#867), a `404`
   * included: until then a sync skips it and goes on to the others. A token really revoked is recorded by the next sync's issues read.
   */
  private async learnReviewBases(repo: string, token: string, state: RepoState): Promise<boolean> {
    for (const issue of [...state.issues.values()].sort((a, b) => a.number - b.number)) {
      if (!hasLabel(issue, IN_REVIEW_LABEL)) continue;
      // Open issues only (2026-12-10). The label is lifted by derivation and never removed, so every merged item keeps it forever, and with the answers
      // held in memory each restart re-asked them all: 401 of a cold boot's 473 REST calls. No gate reads `inReview` on a closed item (`inReviewBlock`
      // and Lift are open-only), so it reads the label as it stands; a reopened issue is asked on the sync that sees it open.
      if (issue.state !== 'open') continue;
      const deciding = decidingPull(state.pulls, issue.number);
      if (deciding === null || deciding === 'open') continue;
      const [number, pull] = deciding;
      if (pull.mergedAt === null || state.pullBases.has(number)) continue;
      if (heldOff(state.pullBaseFailedAt.get(number), PULL_BASE_RETRY_MS, Date.now())) continue;
      const res = await this.client.pull(repo, number, { token });
      const verdict = failureVerdict(res, Date.now());
      if (verdict !== null && verdict.sleepUntil !== null) {
        this.handleFailure(state, res);
        return false;
      }
      const base = res.data?.base;
      const ref = base?.ref;
      const fallback = base?.repo?.default_branch;
      if (res.status !== 200 || typeof ref !== 'string' || typeof fallback !== 'string') {
        state.pullBaseFailedAt.set(number, Date.now());
        continue;
      }
      state.pullBases.set(number, ref === fallback);
      state.pullBaseFailedAt.delete(number);
    }
    return true;
  }

  /**
   * Learn which `execute/<n>` branches are on origin (#995), so an `in-review` item no open PR references can say whether its work was pushed.
   *
   * Asked only while some open issue is in exactly that state, once per sync however many are, and conditionally — a `304` costs no budget. When nothing
   * needs it the last answer is dropped as well as the request: kept, it would be served to an item flagged later, from before that item's push.
   *
   * Open issues only, a rejected one (closed `not_planned`, label still on) included in "closed": the answer's one reader is `inReviewBlock`'s sentence, and
   * that rung is null on anything not open. Asking for them would cost a request per sync for good, since nothing takes the label off a closed issue.
   *
   * Every failure drops the answer too, because keeping it would go on saying "not on origin" after a push. A limit is then recorded and returns `false`, as
   * in `learnReviewBases`; any other failure is this read's alone, so `access` and `detail` stay as the repo-wide reads left them, the sentence falls back to
   * the machine, and the read is asked again after `EXECUTE_REFS_RETRY_MS` — which is also how a token that may not read Contents behaves, and without the
   * hold-off that token would spend 240 refused requests an hour (#867). A page that is not a list is a failure, never an empty one.
   */
  private async learnExecuteRefs(repo: string, token: string, state: RepoState): Promise<boolean> {
    const asked = new Set<number>();
    for (const i of state.issues.values()) {
      if (i.state === 'open' && hasLabel(i, IN_REVIEW_LABEL) && !this.reviewLifted(repo, i.number) && !this.reviewPullOpen(repo, i.number)) asked.add(i.number);
    }
    const known = state.executeRefs;
    if (asked.size === 0) {
      state.executeRefs = null;
      return true;
    }

    // The failure that started the hold-off dropped the answer, so what is held off reads as "not known".
    if (heldOff(state.executeRefsFailedAt, EXECUTE_REFS_RETRY_MS, Date.now())) return true;

    const first = await this.client.executeRefs(repo, { token, etag: known?.etag });
    if (first.status === 304 && known !== null) {
      // The same branches, read again now: so the answer covers every issue flagged by now, not only those of the read it repeats.
      state.executeRefs = { ...known, asked };
      return true;
    }

    const numbers = new Set<number>();
    let page = first;
    for (;;) {
      const verdict = failureVerdict(page, Date.now());
      if (page.status !== 200 || !Array.isArray(page.data)) {
        state.executeRefs = null;
        if (verdict === null || verdict.sleepUntil === null) {
          state.executeRefsFailedAt = Date.now();
          return true;
        }
        this.handleFailure(state, page);
        return false;
      }
      for (const row of page.data) {
        const number = executeRefNumber(row);
        if (number !== null) numbers.add(number);
      }
      if (page.next === null) break;
      page = await this.client.page<GithubRef[]>(page.next, { token });
    }
    // A `304` on page 1 says nothing about page 2, so only a one-page answer is worth asking about conditionally.
    state.executeRefs = { etag: page === first ? first.etag : null, numbers, asked };
    state.executeRefsFailedAt = null;
    return true;
  }

  /** Store one page of the repo-wide list read, asked for at `sentAt`, and move the high-water mark to its newest row, issue or pull request (#876).
   *  `syncRepo`'s alone: the mark is a claim about the list, so a write's response goes through `storeIssues` instead (#852). */
  private absorbIssues(state: RepoState, issues: GithubIssue[], sentAt: number): void {
    this.storeIssues(state, issues, sentAt);
    // See the comments read for why this is a guard and not a `?? []`.
    if (!Array.isArray(issues)) return;
    for (const issue of issues) {
      if (typeof issue.updated_at === 'string' && (state.hwm === null || issue.updated_at > state.hwm)) {
        state.hwm = issue.updated_at;
      }
    }
  }

  /** Upsert by issue number, dropping pull requests into the index, and move no mark. `since` is INCLUSIVE, so the newest issue comes back on the next
   *  poll too — which is exactly why this is an upsert into a Map keyed by number and never an append. Which copy stays is `upsertNewer`'s to say. */
  private storeIssues(state: RepoState, issues: GithubIssue[], sentAt: number): void {
    // See the comments read for why this is a guard and not a `?? []`.
    if (!Array.isArray(issues)) return;
    for (const issue of issues) {
      // The issues endpoint returns PRs as well. Dropped here as well as in
      // the mapper: here so the cache does not grow a copy of every PR in the
      // repo, there so no other reader of the cache has to remember.
      if (issue.pull_request !== undefined && issue.pull_request !== null) {
        // Not an item — but the review lift's evidence (#411), so five facts are kept in the PR index before the row is dropped.
        if (typeof issue.number === 'number') {
          const open = issue.state === 'open';
          const mergedAt = typeof issue.pull_request.merged_at === 'string' ? issue.pull_request.merged_at : null;
          const closedAt = open ? null : typeof issue.closed_at === 'string' ? issue.closed_at : mergedAt;
          const entry: PullEntry = { open, mergedAt, closedAt, updatedAt: issue.updated_at, refs: pullRefs(issue.body) };
          // No write times: this server never writes a PR through the issues API, so the stamps alone decide.
          upsertNewer(state.pulls, issue.number, entry, (p) => p.updatedAt, sentAt);
        }
        continue;
      }
      upsertNewer(state.issues, issue.number, issue, (i) => i.updated_at, sentAt, state.issueWrites);
      // Recorded for a copy the cache did not take as well: it is still a body GitHub had under that stamp, which is all this record says.
      recordBodyStamp(state, issue);
    }
  }

  /**
   * Upsert by comment id and move the COMMENTS high-water mark — `absorbIssues`
   * one stream over, and separate for the reason `commentsHwm` gives.
   *
   * `Array.isArray` rather than a bare `?? []`, here as there: the client
   * answers `status: 0` for a 200 that is not a list (#865), so none should
   * arrive — but one that did would otherwise throw inside a `for…of`, and a throw here ends the
   * whole sweep — every repo after this one unsynced, the board told nothing
   * but a log line (`PollChain` keeps the loop alive since #822; before it a
   * throw killed the loop outright). Every other failure in this file is a value
   * the board renders; this one must be too.
   */
  private absorbComments(state: RepoState, comments: GithubComment[], sentAt: number): void {
    if (!Array.isArray(comments)) return;
    for (const comment of comments) {
      this.storeComment(state, comment, sentAt);
      if (typeof comment.updated_at === 'string' && (state.commentsHwm === null || comment.updated_at > state.commentsHwm)) {
        state.commentsHwm = comment.updated_at;
      }
    }
  }

  /** Upsert one comment by id, trimmed to what the cache holds, and move no mark — the comments' `storeIssues`. */
  private storeComment(state: RepoState, comment: GithubComment, sentAt: number): void {
    upsertNewer(state.comments, comment.id, cachedComment(comment), (c) => c.updated_at, sentAt, state.commentWrites);
  }

  /** True while either sleep — the hourly limit's reset or a secondary limit's backoff — is still ahead. */
  private asleep(state: RepoState): boolean {
    const now = Date.now();
    return (state.sleepUntil !== null && now < state.sleepUntil) || (state.secondaryUntil !== null && now < state.secondaryUntil);
  }

  /** The one place a secondary sleep is written. Never shortens one already set: two callers noting a limit a few seconds apart must leave the later end. */
  private sleepSecondary(state: RepoState, untilMs: number): void {
    if (state.secondaryUntil === null || untilMs > state.secondaryUntil) state.secondaryUntil = untilMs;
  }

  /**
   * Put a repo to sleep under a secondary limit somebody else met (the PR cache's GraphQL or write calls): the sweep makes no request for it before
   * `untilMs`. Creates the repo's state when this poller has not met it yet, so the sleep is not lost to ordering. Never shortens an existing sleep.
   * Sets `access`/`detail` as this poller's own secondary verdict does: the sweep skips the repo from now on, and a tracker row still reading `ok` while
   * nothing is being read would say only through its ageing `polledAt` what the row should say outright. The next successful sync clears it as usual.
   */
  noteSecondary(repo: string, untilMs: number): void {
    const state = this.stateOf(repo);
    this.sleepSecondary(state, untilMs);
    // An hourly limit this poller met itself and that outlasts the backoff stays the sentence: it is the one that says when reads resume.
    if (state.sleepUntil !== null && state.sleepUntil >= untilMs && state.access === 'rate-limited') return;
    state.access = 'rate-limited';
    state.detail = SECONDARY_DETAIL;
  }

  /** Epoch ms until which a secondary limit keeps `repo` quiet, or `null` when none is ahead — what the PR cache reads before its own request. */
  secondaryUntil(repo: string): number | null {
    const until = this.repos.get(repo)?.secondaryUntil ?? null;
    return until !== null && Date.now() < until ? until : null;
  }

  /**
   * This poller's own sleep on `repo` — the REST pool it spends, hourly or secondary — with the sentence it left on the repo, or `null` when none is ahead.
   * What the PR cache's REST writes read before their request (#395): they spend the same REST pool, so a limit this poller met is theirs too. The PR list
   * read does not read it, because GraphQL's primary budget is a separate pool; a secondary one reaches it through `secondaryUntil`.
   */
  restSleep(repo: string): { until: number; detail: string | null } | null {
    const state = this.repos.get(repo);
    if (state === undefined || state.sleepUntil === null || Date.now() >= state.sleepUntil) return null;
    return { until: state.sleepUntil, detail: state.detail };
  }

  /**
   * Turn a failed response into this repo's `access`/`detail`, and say whether
   * the caller should stop. `failureVerdict` holds the whole mapping; this applies it to one repo's state.
   */
  private handleFailure(state: RepoState, res: GithubResponse<unknown>): boolean {
    const verdict = failureVerdict(res, Date.now());
    if (verdict === null) return false;
    state.access = verdict.access;
    state.detail = verdict.detail;
    if (verdict.sleepUntil !== null) state.sleepUntil = verdict.sleepUntil;
    // The secondary path every caller shares: the PR cache reaches `sleepSecondary` through `noteSecondary`, this poller through here.
    if (verdict.secondary && verdict.sleepUntil !== null) this.sleepSecondary(state, verdict.sleepUntil);
    return true;
  }

  /**
   * Create whichever of the seventeen labels (`TRACKER_LABELS`, `labels.ts`) the repo is missing, once
   * per repo per process. Idempotent twice over: only the missing ones are
   * created, and a 422 from a create — another machine's poller won the race —
   * counts as success, because the label exists either way and that is the
   * whole claim being made.
   *
   * A failure here does NOT set `access`: the repo is readable (a sync just
   * proved it) and the board should render its items rather than an error
   * about a label. The first refusal ends the attempt, because the other labels
   * would meet the same one, and no label request is made for `LABELS_RETRY_MS`
   * after it (#867). The one exception is a limit, from the list or a create: that
   * is a fact about the whole repo's budget, so it goes through `handleFailure`
   * and the repo sleeps as after any other request.
   */
  private async ensureLabels(repo: string, token: string, state: RepoState): Promise<void> {
    if (heldOff(state.labelsRefusedAt, LABELS_RETRY_MS, Date.now())) return;
    const listed = await this.client.labels(repo, { token });
    // `Array.isArray`, not `!== null`, for the reason the issues and comments
    // reads above give: a throw here ends the whole sweep rather than costing
    // one read (and, before `PollChain`'s catch in #822, ended the loop).
    // The client already answers `status: 0` for a 200 whose body is not JSON,
    // or is JSON but not an array (`GithubClient.list`, #865), so this is a
    // second guard — cheaper to keep than to reason about.
    if (listed.status !== 200 || !Array.isArray(listed.data)) {
      this.refuseLabels(state, listed);
      return;
    }

    // Case-insensitively: GitHub label names preserve case but collide without
    // it, so a repo carrying `Type:Bug` HAS `type:bug` and creating it again
    // would be a 422 on every tick forever.
    // Filtered to the elements that actually carry a string `name`, not just
    // to "the container is an array": `[1]` or `[{}]` would throw on
    // `undefined.toLowerCase()` one line down, which is the same
    // throw-ends-the-sweep hazard the guard above exists for, one level in. An element this drops is a label this process cannot
    // name, so it cannot be compared against the seventeen either way.
    const present = new Set(
      listed.data.filter((l): l is { name: string } => typeof (l as { name?: unknown })?.name === 'string').map((l) => l.name.toLowerCase())
    );
    const missing = TRACKER_LABELS.filter((l) => !present.has(l.name.toLowerCase()));

    for (const label of missing) {
      const created = await this.client.createLabel(repo, label, { token });
      // 201 created, 422 already there (the race). Anything else leaves the
      // flag down for a later sync, and the labels after it unasked.
      if (created.status !== 201 && created.status !== 422) {
        this.refuseLabels(state, created);
        return;
      }
    }
    state.labelsEnsured = true;
  }

  /** What a refused label request does to the repo (#867): a limit sleeps it, anything else starts the `LABELS_RETRY_MS` hold-off and leaves `access` alone. */
  private refuseLabels(state: RepoState, res: GithubResponse<unknown>): void {
    const now = Date.now();
    const verdict = failureVerdict(res, now);
    if (verdict !== null && verdict.sleepUntil !== null) this.handleFailure(state, res);
    else state.labelsRefusedAt = now;
  }
}

/** Re-exported so tests and the module can name the client type without
 *  reaching past this file into the transport. */
export { GithubClient };
export { TRACKER_LABEL_NAMES };
