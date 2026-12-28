import type { ClaimRecord, ItemHold, RunAttention } from '../../../shared/types';
import type { AttentionEntry } from './attention';
import { LOST_REASON, pinOf, type ParsedClaim } from './claim';
import { isObject, isString, ms, readClaimState, stageAtOf, stageOf } from './claim-state';

/**
 * hold.ts — whether an item is waiting for a person because an orchestrator run stopped it, worked out from the claim comments the poller already keeps.
 *
 * DERIVED, never stored: the claim a run releases at `parked`, or publishes `needs-answers` on, already says so, and a label beside it would be a second copy
 * that is missing whenever its write failed. Pure, like `claim.ts` — no Nest, no client, no clock — so each rule is a row in a table test.
 *
 * "Newest" is the highest comment id everywhere here, `newestClaim`'s rule, and never a timestamp: a stamp is another machine's clock.
 */

/** A groom that ended this way finished nothing, so the plan does not hold the answers a `needs-answers` stop was waiting for. */
const GROOM_DID_NOT_FINISH: ReadonlySet<string> = new Set([LOST_REASON, 'stale', 'abandoned', 'aborted']);

/** Which attention kinds explain which hold: an item whose fix loops ran out is staged `parked`, but its comment says `fix-exhausted`. */
const REASON_KINDS: Record<ItemHold['kind'], ReadonlySet<RunAttention['kind']>> = {
  parked: new Set<RunAttention['kind']>(['parked', 'fix-exhausted']),
  'needs-answers': new Set<RunAttention['kind']>(['needs-answers'])
};

/**
 * The claim that decides whether the item is held: the newest `execute` claim an orchestrator run made, `lost` ones left out. A hand execute names no run and
 * decides nothing, so one that stops without finishing leaves the hold as it was.
 */
export function decidingClaim(claims: readonly ParsedClaim[]): ParsedClaim | null {
  let newest: ParsedClaim | null = null;
  for (const claim of claims) {
    const { phase, run, released } = claim.record;
    if (phase !== 'execute' || run === undefined || released?.reason === LOST_REASON) continue;
    if (newest === null || claim.commentId > newest.commentId) newest = claim;
  }
  return newest;
}

/** Has a person cleared the stop this claim records? A comment can be edited by hand, so a half-written stamp reads as NOT cleared: the item stays held. */
export function isCleared(record: ClaimRecord): boolean {
  const cleared: unknown = record.cleared;
  return isObject(cleared) && ms(cleared.at) !== null && isString(cleared.by) && cleared.by !== '';
}

/**
 * A groom that rewrote the plan after the stop, so the plan now holds the answers a `needs-answers` stop asked for.
 *
 * The release reason alone does not say so: a groom that ends without a verdict runs the same `stop` as one that wrote a plan, and both read `stopped`. What
 * tells them apart is the pin, which the server writes into a claim only when that claim's own session wrote the issue body. A pin that failed to land leaves
 * the item held, and the cost is one Clear.
 */
function groomedSince(claims: readonly ParsedClaim[], commentId: number): boolean {
  return claims.some(
    ({ commentId: id, record }) =>
      id > commentId &&
      record.phase === 'groom' &&
      record.released !== undefined &&
      !GROOM_DID_NOT_FINISH.has(record.released.reason) &&
      pinOf(record) !== null
  );
}

/** The text of the run's newest attention comment about this stop, or `''`. Entries arrive already trust-checked (`parseAttention`). */
function reasonFor(kind: ItemHold['kind'], runId: string, attention: readonly AttentionEntry[]): string {
  let newest: AttentionEntry | null = null;
  for (const entry of attention) {
    if (entry.runId !== runId || !REASON_KINDS[kind].has(entry.kind)) continue;
    if (newest === null || entry.commentId > newest.commentId) newest = entry;
  }
  return newest?.detail ?? '';
}

/**
 * One OPEN issue's claims and attention comments → its hold, or `null`. The caller answers "is the issue open".
 *
 * A run that is on the item again leaves no hold, because its own unreleased claim is then the deciding one. A session started by hand decides nothing, so the
 * hold stands beside its claim: every gate asks "is somebody on this" first and refuses while that claim is live, and once it goes stale the hold is the only
 * thing left to refuse. Dropping the hold for it would free the item for the next run the moment a hand session died.
 *
 * A stage that cannot be read falls to `preflight` in `stageOf`, which is no hold. A `parked` hold outlives a groom, because the parked worktree is still
 * there.
 */
export function deriveHold(claims: readonly ParsedClaim[], attention: readonly AttentionEntry[]): ItemHold | null {
  const deciding = decidingClaim(claims);
  const record = deciding?.record;
  if (deciding === null || record?.run === undefined || record.released === undefined) return null;

  const state = readClaimState(record.state);
  const kind = stageOf(record, state);
  if (kind !== 'parked' && kind !== 'needs-answers') return null;
  if (isCleared(record)) return null;
  if (kind === 'needs-answers' && groomedSince(claims, deciding.commentId)) return null;

  const reason = reasonFor(kind, record.run.runId, attention);
  return {
    kind,
    at: stageAtOf(record, state)[kind] ?? record.released.at,
    commentId: deciding.commentId,
    run: record.run.runId,
    // Spread rather than assigned, as `mapIssue` does: a fact nobody recorded is an absent key, never an `undefined` one.
    ...(record.host ? { host: record.host } : {}),
    ...(state.branch ? { branch: state.branch } : {}),
    ...(state.worktree ? { worktree: state.worktree } : {}),
    ...(reason !== '' ? { reason } : {})
  };
}

/** What a request to clear the hold recorded on `commentId` comes to — one refusal or answer each, worded by the caller. */
export type ClearVerdict =
  | { kind: 'clear'; claim: ParsedClaim }
  | { kind: 'already' }
  | { kind: 'held'; holder: ParsedClaim }
  | { kind: 'newer' }
  | { kind: 'none' };

/**
 * May the stop on comment `commentId` be cleared? Decided over a FRESH read of the issue's claims, first match wins, and by `deriveHold` itself: a second
 * reading of "is it held" here would sooner or later clear something the board does not show, or refuse what it does.
 *
 * A run on the item comes before the repeat check: while it works there is nothing to clear, and its stop, if it comes, is a new one. A session started by hand
 * refuses nothing here, live or stale: the stop is still the run's, and clearing it writes to the run's comment and not to theirs. No attention comments are
 * passed, because they only word a hold and never decide one.
 */
export function clearVerdict(claims: readonly ParsedClaim[], commentId: number, open: boolean): ClearVerdict {
  if (!open) return { kind: 'none' };
  const deciding = decidingClaim(claims);
  if (deciding !== null && deciding.record.released === undefined) return { kind: 'held', holder: deciding };
  if (deciding !== null && deciding.commentId === commentId && isCleared(deciding.record)) return { kind: 'already' };
  if (deciding === null || deriveHold(claims, []) === null) return { kind: 'none' };
  return deciding.commentId === commentId ? { kind: 'clear', claim: deciding } : { kind: 'newer' };
}
