import { RUN_STALE_MS } from '../../../shared/types';
import type { ClaimRecord, QueuedGroom } from '../../../shared/types';
import { CLAIM_HEARTBEAT_SKEW_MS, newestClaim, type ParsedClaim } from './claim';

/**
 * groom-queue.ts — which issues a groom somewhere still means to come to, read off the claims this server already caches. Pure like `claim.ts` and for the
 * same reason: the claims and the clock are handed in, so every row of the lifetime rule is a test case rather than a live sequence.
 *
 * ## Why the list is read off a claim
 *
 * A groom of several items is one session working down a list, and only the machine that started it knew the list. The claim is the one thing that session
 * already writes where every machine reads, and it brings an owner and an age: a session that crashes stops beating, and its list runs out with it. No label to
 * clean up, no second record that can disagree with the claim, and no extra request. The session writes it rather than the launch, because it skips items and
 * leaves unclear ones, so a list fixed at the launch would be wrong by the second item.
 *
 * ## What it is not
 *
 * Exclusion. Nothing here says who holds an issue, `backlog.mjs start` never asks, and a session that claims a listed item simply wins it.
 */

/**
 * The releases that keep a list alive. A session releases one item before it claims the next, so between two items its newest claim is a released one, and a
 * list that ended there would flicker free at every step. Any other reason means that the session was torn down (`aborted`), was found dead (`stale`) or gave
 * the item to somebody else, and nobody is coming to the rest.
 */
const BETWEEN_ITEMS: ReadonlySet<string> = new Set(['stopped', 'abandoned']);

/** Is this a list `ClaimRecord.next` may hold: at least one issue number, each a positive integer, none twice. The claim route refuses anything else and the
 *  derivation ignores it, so one predicate says both what may be written and what is believed. */
export function isNextList(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every((n) => Number.isInteger(n) && n > 0) && new Set(value).size === value.length;
}

/**
 * The moment a claim's list stops counting, or `null` when it does not count at all.
 *
 * A heartbeat from the future needs no check here, because `parseClaim` already clamped it to the comment's own stamp. Nothing clamps a release stamp, so a
 * hand-edited one could hold items for as long as it liked: past the same skew allowance it is refused.
 */
function countsUntil(record: ClaimRecord, nowMs: number): number | null {
  const released = record.released;
  if (released !== undefined && !BETWEEN_ITEMS.has(released.reason)) return null;
  const from = Date.parse(released === undefined ? record.heartbeat : released.at);
  if (Number.isNaN(from)) return null;
  if (released !== undefined && from > nowMs + CLAIM_HEARTBEAT_SKEW_MS) return null;
  return from + RUN_STALE_MS;
}

/**
 * Every issue waiting in a groom at `nowMs`, by number, from `claimsByIssue`'s answer. `dispatched` is not this function's to know: `GithubSource` adds it.
 *
 * **One list per session: the one on its newest groom claim**, whichever issue that claim is on. The comment id orders them, as it orders everything else in
 * the protocol. So each claim replaces the list before it, and an item the session skipped is free again as soon as it claims a later one, with nobody
 * editing the older comment. `newestClaim` skips a `lost` claim, which never got its item and must not wipe the list of the one before it.
 */
export function groomQueueByIssue(claims: ReadonlyMap<number, readonly ParsedClaim[]>, nowMs: number): Map<number, QueuedGroom> {
  const bySession = new Map<string, ParsedClaim[]>();
  const issueOf = new Map<ParsedClaim, number>();
  for (const [issue, bucket] of claims) {
    for (const claim of bucket) {
      if (claim.record.phase !== 'groom') continue;
      issueOf.set(claim, issue);
      const own = bySession.get(claim.record.session);
      if (own === undefined) bySession.set(claim.record.session, [claim]);
      else own.push(claim);
    }
  }

  const out = new Map<number, QueuedGroom>();
  const limits = new Map<number, number>();
  for (const [session, own] of bySession) {
    const newest = newestClaim(own);
    if (newest === null) continue;
    const { host, next } = newest.record;
    const until = countsUntil(newest.record, nowMs);
    if (!isNextList(next) || until === null || nowMs >= until) continue;
    for (const issue of next) {
      if (issue === issueOf.get(newest)) continue;
      // Two sessions listing one issue is two people's plans overlapping, not a contest: the one that counts longest is the one worth naming.
      if (until <= (limits.get(issue) ?? -Infinity)) continue;
      limits.set(issue, until);
      out.set(issue, { session, ...(host === undefined ? {} : { host }) });
    }
  }
  return out;
}
