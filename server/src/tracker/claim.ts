import { claimHeartbeatLive, isMergeMode, isQuestionMode } from '../../../shared/agent';
import { CLAIM_FINISHED_STATUSES, CLAIM_MARKER } from '../../../shared/types';
import type { ClaimFinishedStatus, ClaimRecord } from '../../../shared/types';
import type { GithubComment } from './github.client';
import { hasMarkerLine, openingJson, readMarked } from './marker.util';
import { writerLogins, type WriterLookup } from './trust.util';

/**
 * claim.ts — the readable half of the claim protocol (task-46, spec §6.3).
 *
 * No Nest, no client, no clock of its own: every function here is pure over
 * values it is handed, which is what lets the protocol be tested row by row
 * against fixture comments rather than only through a live sequence of network
 * calls. The WRITING half — post, list, settle, win or delete — lives in
 * `items/sources/github.source.ts`, where the client and the per-item
 * serialisation chain are; this file is what both sides agree a claim IS.
 *
 * ## Why the state is a comment
 *
 * A claim has to be readable by every machine, editable in place, ordered
 * consistently, and visible to a PERSON looking at the issue in GitHub's web
 * UI. A label is not ordered, an assignee cannot be edited to carry counters,
 * and a hidden field does not exist. A comment is all four — which is also why
 * `renderClaim` writes a human sentence under the fenced JSON: someone reading
 * the timeline should see who holds the issue without knowing this protocol
 * exists.
 *
 * ## Why the LOWEST live comment id wins
 *
 * Two sessions on two machines both post a claim, both list the comments, and
 * both compute the same winner without a lock, a lease server or agreeing
 * clocks: GitHub assigns comment ids monotonically, so "lowest" means "posted
 * first" and every reader of the same comment list reaches the same verdict.
 * The loser deletes its own comment (or, when GitHub refuses the delete,
 * releases it as `lost`). A claimant whose second list failed never learns
 * which it was, and does the reverse with its own: releases it as `lost`, or
 * deletes it when GitHub refuses the edit (#866). The winner sets the assignee
 * and the `in-progress` label. Contrast the alternative — highest id, i.e. last writer
 * wins — which is not convergent at all: a third claimant arriving mid-race
 * would change the answer for everyone who had already decided.
 */

/**
 * A claim as it exists on GitHub: the record, plus the id of the comment
 * carrying it.
 *
 * The id is not inside `ClaimRecord` and must not be, for two reasons. It is
 * assigned by GitHub AFTER the body is composed — `renderClaim` runs before the
 * POST that mints the id — so a record carrying its own id would be a field
 * that is wrong at exactly the moment it is written. And the id is the
 * protocol's ORDERING key, which is a fact about the comment rather than about
 * the claim: "newest" and "winner" are both questions about comment ids, and
 * every function below that answers one takes this pair rather than a bare
 * record.
 */
export interface ParsedClaim {
  commentId: number;
  record: ClaimRecord;
}

/**
 * The comment body for a record: the marker, a fenced JSON block, and one
 * human sentence.
 *
 * The order is deliberate. The marker first, because line 1 is the only place
 * `readMarked` accepts it (#914). The JSON second, nothing but a blank line above it,
 * because it is what this app reads. The sentence last, because it is what a
 * PERSON reads — and putting it last means a claim that grows a field later
 * still ends with the line a human scans for.
 */
export function renderClaim(record: ClaimRecord): string {
  /* The host clause is bug-46's, and it is the half of this line a PERSON
     reads: a session id names a transcript on one machine, so a reader on any
     other machine is told who holds the issue in the one vocabulary they
     cannot look up. `<user>@<host>` they can.

     Absent, the sentence is today's byte for byte — no empty clause, no
     `unknown`. Every claim written before this field has no host, and a word
     like `unknown` is one a session can argue with, where nothing said is
     nothing to argue with. */
  const where = record.host === undefined ? '' : ` on ${record.host}`;
  const human =
    record.released === undefined
      ? `session ${record.session}${where} holds this issue (${record.phase}) since ${record.at}`
      : `released ${record.released.reason} at ${record.released.at}`;
  return `${CLAIM_MARKER}\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n\n${human}\n`;
}

/**
 * One comment → the claim inside it, or `null`.
 *
 * Tolerant in exactly the way `mapIssue` is, and for the same reason: these
 * comments come off a repository anyone with write access can edit by hand, so
 * a malformed claim is an ordinary state of the world and not an exception a
 * request handler should turn into a 500. `null` here means "this is not a
 * claim", which is the same answer an ordinary conversation comment gets — and
 * that is what makes a hand-mangled claim comment fall out of the protocol
 * rather than wedge it.
 *
 * Since #266 three more things read as "not a claim", because on a public
 * repository ANYONE can comment, not only those with write access: a comment
 * by an outsider (`trustedAssociation` — since #595 that includes a `MEMBER` or
 * `COLLABORATOR` whose write permission `writers` has not confirmed), a record whose fields do not have the shape
 * their writers give them (`wellFormed`) — and a heartbeat from the future is
 * clamped (`CLAIM_HEARTBEAT_SKEW_MS`) rather than believed.
 *
 * Since #914 a marker anywhere but line 1 is "not a claim" too: a trusted comment can QUOTE a stranger's record. Both checks are `readMarked`'s.
 *
 * A `v` this build does not know reads as `null` too, deliberately. An old
 * build ignoring a future version's claim is a build that will contest an issue
 * it should have left alone — visible, recoverable, and loud. An old build
 * half-reading one would act on fields it does not understand, which is not.
 */
export function parseClaim(comment: GithubComment, writers: WriterLookup): ClaimRecord | null {
  const marked = readMarked(comment, writers, CLAIM_MARKER);
  if (marked === null) return null;
  const json = openingJson(marked.rest);
  if (json === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  if (parsed.v !== 1) return null;
  if (!wellFormed(parsed)) return null;
  const record = parsed as unknown as ClaimRecord;
  const ceiling = heartbeatCeiling(comment);
  if (ceiling !== null && Date.parse(record.heartbeat) > ceiling) record.heartbeat = new Date(ceiling).toISOString();
  return record;
}

/**
 * How far a heartbeat may run ahead of the comment that carries it (#266).
 *
 * A heartbeat is stamped by the server's clock a moment before the edit that publishes it, and the edit moves the comment's `updated_at` on GITHUB's
 * clock — so a real heartbeat is never later than `updated_at` by more than the two clocks disagree. A forged one can name any year it likes, and before
 * this it was live for that long: `claim` refused every session and the board's abort refused to clear it. Clamped rather than refused, so a claim
 * written by a machine whose clock runs fast still reads as a claim; it just goes stale on GitHub's clock instead of its own.
 *
 * Five minutes is the skew allowance — far above an NTP-synced pair of machines, far below the fifteen-minute stale window it bounds.
 */
export const CLAIM_HEARTBEAT_SKEW_MS = 5 * 60_000;

/** `updated_at` plus the skew allowance, or `null` when the comment carries no readable stamp — a hand-built comment, never one off the API. */
function heartbeatCeiling(comment: GithubComment): number | null {
  const updated = typeof comment.updated_at === 'string' ? Date.parse(comment.updated_at) : Number.NaN;
  return Number.isNaN(updated) ? null : updated + CLAIM_HEARTBEAT_SKEW_MS;
}

/**
 * `writerLogins` over the CLAIM comments alone (#595 review): the logins `GithubSource.allClaims` asks about, bypassing the poll's hold-off. Only a claim
 * comment's author can change who holds an issue, so a plain commenter whose read failed is left to the sweep rather than re-asked on every claim operation.
 * The position half of the marker check alone (#914): the author half is the very question this list exists to get answered.
 */
export function claimantLogins(comments: Iterable<GithubComment>): Set<string> {
  const claims: GithubComment[] = [];
  for (const comment of comments) if (hasMarkerLine(comment.body, CLAIM_MARKER)) claims.push(comment);
  return writerLogins(claims);
}

/**
 * The logins whose CLAIM comments on this list cannot be judged yet (#595): a `MEMBER`/`COLLABORATOR` author of a comment with `CLAIM_MARKER` on line 1 whose
 * verdict `writers` does not have. `GithubSource.allClaims` refuses its read while this is non-empty, because the claim protocol cannot fail closed the way
 * every other reader of the trust rule does: dropping a claimant who may in fact write makes their lower-id claim invisible, and two sessions both win.
 * Only claim-shaped comments count — an unresolved commenter who claimed nothing, or who only mentions the marker in a sentence (#914), cannot change who
 * holds the issue, and must not be able to block every claim on it.
 */
export function unresolvedClaimants(comments: Iterable<GithubComment>, writers: WriterLookup): string[] {
  return [...claimantLogins(comments)].filter((login) => writers(login) === undefined);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** What `ClaimRun.queueTotal` may be. One predicate for the write route, which refuses anything else, and the remote-run read, which treats it as absent. */
export function isQueueTotal(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

/**
 * Does the parsed JSON have the shape `ClaimRecord` declares (#266)?
 *
 * The cast below used to be the whole check, and every reader trusted it: `statusOf` read `finished.at` off a `null` and the runs route answered 500 on
 * every poll; the abort route did the same on `run: null`. Checking here, once, is what lets every one of those readers stay as written — a record that
 * fails is "not a claim", the same answer a hand-mangled comment always got.
 *
 * Every field is held to what its one writer produces: the item write routes validate `run` and `finished` with the same vocabularies (`claimRunOf`,
 * `claimFinishedOf` in `items-write.controller.ts`), and the server seeds all four counters. `state` is not checked — it is carried opaque and read
 * tolerantly by `readClaimState` — nor is `run.queueTotal`, which only decorates the Runs page: `deriveRemoteRuns` reads a bad one as absent, where refusing
 * the record here would drop a live claim, and with it the exclusion, over a display number. Unknown keys pass through, which is how an old build reads a
 * newer build's claim.
 */
function wellFormed(raw: Record<string, unknown>): boolean {
  if (!isString(raw.session) || raw.session === '') return false;
  if (raw.phase !== 'groom' && raw.phase !== 'execute') return false;
  if (!isString(raw.at) || !isString(raw.heartbeat)) return false;
  if (raw.host !== undefined && !isString(raw.host)) return false;

  const counters = raw.counters;
  if (!isObject(counters)) return false;
  for (const key of ['groomElapsed', 'executeElapsed', 'groomTokens', 'executeTokens']) if (!isCount(counters[key])) return false;

  const released = raw.released;
  if (released !== undefined && !(isObject(released) && isString(released.at) && isString(released.reason) && isString(released.by))) return false;

  const finished = raw.finished;
  if (finished !== undefined && !(isObject(finished) && isString(finished.at) && CLAIM_FINISHED_STATUSES.includes(finished.status as ClaimFinishedStatus))) {
    return false;
  }

  const run = raw.run;
  if (run !== undefined) {
    if (!isObject(run)) return false;
    if (!isString(run.runId) || run.runId === '' || !isString(run.startedAt) || !isString(run.base)) return false;
    if (!isMergeMode(run.mergeMode) || !isQuestionMode(run.questionMode)) return false;
    if (run.maxItems !== null && !(Number.isInteger(run.maxItems) && (run.maxItems as number) >= 0)) return false;
  }
  return true;
}

/**
 * Every claim on one issue, ascending by comment id.
 *
 * Membership is the comment's `issue_url`, which is the only field the
 * repository-wide comments endpoint gives naming the issue a comment belongs
 * to. Matched by SUFFIX (`/issues/31`) rather than by a substring or a parsed
 * number: `/issues/310` ends with `310`, not with `/issues/31`, so the suffix
 * is what distinguishes them — and a bare `includes('/issues/31')` would match
 * both, silently mixing two issues' claims and handing the protocol a winner
 * from the wrong issue.
 *
 * Takes an `Iterable` because the poller's cache hands out a `Map`'s values and
 * copying it into an array first would be a second allocation per call on the
 * board's hottest read.
 */
export function claimsFor(issueNumber: number, comments: Iterable<GithubComment>, writers: WriterLookup): ParsedClaim[] {
  const suffix = `/issues/${issueNumber}`;
  const out: ParsedClaim[] = [];
  for (const comment of comments) {
    if (typeof comment.issue_url !== 'string' || !comment.issue_url.endsWith(suffix)) continue;
    const record = parseClaim(comment, writers);
    if (record === null) continue;
    out.push({ commentId: comment.id, record });
  }
  return out.sort((a, b) => a.commentId - b.commentId);
}

/** `…/issues/31` at the end of a comment's `issue_url`, captured. The same
 *  suffix rule `claimsFor` applies one issue at a time. */
const ISSUE_TAIL = /\/issues\/(\d+)$/;

/**
 * Every claim in a whole repository, bucketed by issue number, each bucket
 * ascending by comment id — `claimsFor` turned inside out for the board's read
 * path.
 *
 * It exists for one reason, and it is arithmetic rather than taste: `list`
 * maps every issue of a repo on every board render, and asking `claimsFor` per
 * issue would re-parse every comment in the repo once per issue — 200 issues
 * against 500 comments is 100,000 regex executions per render, for an answer
 * that is one pass over the comments.
 *
 * `claimsFor` stays the primitive the PROTOCOL uses, where exactly one issue is
 * in question and building a map of a repo would be the wasteful direction.
 */
export function claimsByIssue(comments: Iterable<GithubComment>, writers: WriterLookup): Map<number, ParsedClaim[]> {
  const out = new Map<number, ParsedClaim[]>();
  for (const comment of comments) {
    if (typeof comment.issue_url !== 'string') continue;
    const tail = ISSUE_TAIL.exec(comment.issue_url);
    if (tail === null) continue;
    const record = parseClaim(comment, writers);
    if (record === null) continue;
    const number = Number(tail[1]);
    const bucket = out.get(number);
    if (bucket === undefined) out.set(number, [{ commentId: comment.id, record }]);
    else bucket.push({ commentId: comment.id, record });
  }
  for (const bucket of out.values()) bucket.sort((a, b) => a.commentId - b.commentId);
  return out;
}

/**
 * The issues that have a claim comment whose author's permission this server has not learned yet, so nobody can say whether that comment is a real claim.
 *
 * `parseClaim` drops such a comment, which is right for the protocol: an unverified writer holds nothing. For a READER it makes "not known yet" look exactly
 * like "nobody", and the hold a run left on the issue goes missing with it. The comments being read is not enough, because the permission lookups run after
 * that read and can fail on their own; `GithubSource.markUnread` asks this so such an issue says "not looked at" instead of "free".
 *
 * Released claims count too, because a parked item's hold is read off a released one. Only `undefined` counts: a verdict of `false` is an answer. It is per
 * issue and never per repo, since a token that may not read permissions leaves its rows here for good, and one such row must not stop the whole queue.
 */
export function issuesWithUnresolvedClaimant(comments: Iterable<GithubComment>, writers: WriterLookup): Set<number> {
  const out = new Set<number>();
  for (const comment of comments) {
    if (typeof comment.issue_url !== 'string') continue;
    const tail = ISSUE_TAIL.exec(comment.issue_url);
    if (tail !== null && unresolvedClaimants([comment], writers).length > 0) out.add(Number(tail[1]));
  }
  return out;
}

/**
 * Is this claim still held?
 *
 * Two conditions, and the ORDER of the fields they read is the whole rule: a
 * released claim is dead whatever its heartbeat says (release is permanent),
 * and an unreleased one is alive only while its HEARTBEAT is fresh — never its
 * `at`. A groom that has run for an hour with heartbeats is alive; one that
 * stopped answering four minutes into a ten-minute window is not.
 *
 * An unparseable heartbeat is NOT live. `Date.parse` answers `NaN`, and every
 * comparison with `NaN` is false, so the arithmetic below already produces the
 * right answer — but it is checked explicitly rather than left to that, because
 * "it happens to fall out of IEEE 754" is not a thing a reader should have to
 * derive in order to trust a liveness check.
 */
export function isLive(record: ClaimRecord, nowMs: number): boolean {
  if (record.released !== undefined) return false;
  return claimHeartbeatLive(record.heartbeat, nowMs);
}

/**
 * `released.reason` on a claim its own `claim` call retired: a race loser's whose
 * DELETE GitHub refused (#807), or one whose second list failed, so the call
 * never learned whether it had won (#866). It keeps a comment nobody holds from
 * blocking the next claimant. The only claim on an issue that records no work at all.
 */
export const LOST_REASON = 'lost';

/** `pinBody`'s value: a sha256 as `bodyHash` writes it, 64 lowercase hex characters. */
const PIN_SHAPE = /^[0-9a-f]{64}$/;

/**
 * The claim's `pin`, or `null` for none and for one of any other shape. A pin says that the session holding this claim wrote the issue's body. `wellFormed`
 * lets a malformed one through, because a bad pin must not cost the holder the claim, so every reader has to ignore it here.
 */
export function pinOf(record: ClaimRecord): string | null {
  const pin: unknown = record.pin;
  return typeof pin === 'string' && PIN_SHAPE.test(pin) ? pin : null;
}

/**
 * The most recently POSTED claim — highest comment id — released or not, or
 * `null` for an issue nobody has ever claimed.
 *
 * "Released or not" is what makes it the mapper's input: a released claim still
 * carries the counters of the work it recorded, and those are the item's
 * accumulated totals whether or not anyone holds it right now. Liveness is a
 * separate question, asked separately (`isLive`).
 *
 * One released claim is skipped: a `LOST_REASON` one. Its counters are a copy of
 * the seed it was posted with, frozen before any work was done,
 * and its id can be higher than the winner's — so read as the newest it would hide
 * everything the winner went on to bill, and seed the next claim without it.
 */
export function newestClaim(claims: readonly ParsedClaim[]): ParsedClaim | null {
  let newest: ParsedClaim | null = null;
  for (const claim of claims) {
    if (claim.record.released?.reason === LOST_REASON) continue;
    if (newest === null || claim.commentId > newest.commentId) newest = claim;
  }
  return newest;
}

/**
 * The most recent claim that EXECUTED the item, or `null` when none did — whose machine did the work an `in-review` label guards (#995).
 *
 * Not `newestClaim`: a groom taken after the execute is newer, and would name the machine that read the issue rather than the one holding the work. Released
 * or not, and whatever the reason: a session killed after it set the label never released its claim, and an `aborted` one may have left work behind. Only a
 * `LOST_REASON` release is skipped, by `newestClaim` itself — a claim that lost the race did none.
 */
export function newestExecuteClaim(claims: readonly ParsedClaim[]): ParsedClaim | null {
  return newestClaim(claims.filter((c) => c.record.phase === 'execute'));
}

/** The claims still held at `nowMs`. */
export function liveClaims(claims: readonly ParsedClaim[], nowMs: number): ParsedClaim[] {
  return claims.filter((c) => isLive(c.record, nowMs));
}

/**
 * Who holds the issue: the LOWEST comment id among live claims — see this
 * file's header for why lowest rather than highest. `null` when nothing is
 * live, which is an unheld issue and the ordinary case.
 */
export function winner(live: readonly ParsedClaim[]): ParsedClaim | null {
  let low: ParsedClaim | null = null;
  for (const claim of live) {
    if (low === null || claim.commentId < low.commentId) low = claim;
  }
  return low;
}

/**
 * The claim the read route answers (bug-58): the HOLDER, resolved by the same
 * rule `claim` resolves it — the lowest live id is the holder — and, only when
 * nothing is live, the newest claim, released or not (`newestClaim`, so never a
 * `lost` one).
 *
 * Holder first because every caller of the route asks "who holds this": `stop`
 * refuses or releases by it, `heartbeat` beats it, `abort` checks its host and
 * `show` prints its session. Inside a race window the loser's comment is both
 * live and NEWER, so answering `newestClaim` there named the loser as the
 * holder until the loser deleted it — and `claim` leaves a comment nobody holds
 * standing for the full stale window when it lost and both the delete and the
 * fallback release failed (#807), or when its second list failed and the release
 * and the delete after it did too (#866).
 *
 * The newest-claim fallback is not a convenience. With nothing live the
 * counters live on the newest claim, and `stop`'s released and stale paths
 * depend on getting exactly that claim back. `newestClaim` itself is unchanged:
 * `claim`'s counter seed and the mapper's counters still want it.
 */
export function currentClaim(claims: readonly ParsedClaim[], nowMs: number): ParsedClaim | null {
  return winner(liveClaims(claims, nowMs)) ?? newestClaim(claims);
}

/**
 * The claim the MAPPER names as the holder (#348): `winner` over the UNRELEASED claims, with no clock. `null` when every claim is released.
 *
 * Not `currentClaim`: the mapper is pure and has no clock, and its rule is "any stamp, fresh or stale" — a stale claim is retired by the protocol at the
 * moment another session contests the issue, never by a board read. Lowest rather than newest for `currentClaim`'s reason (bug-58): in a race window the
 * loser's comment is newer and still unreleased until the loser deletes it, so the newest named the loser. A won claim releases every stale other, so
 * once the protocol completes the lowest unreleased claim IS the winner.
 */
export function heldClaim(claims: readonly ParsedClaim[]): ParsedClaim | null {
  return winner(claims.filter((c) => c.record.released === undefined));
}
