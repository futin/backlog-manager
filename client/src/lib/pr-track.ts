import { autoMergeBlock, canOverrideChecks, checkTally, mergeBlock, updateBlock } from './prs';
import type { MergeMethod, PrRepoView, PullRequestRow } from '../../../shared/types';

/**
 * The four cells of a PR row's pipeline track (GitHub › PRs, spec `docs/superpowers/specs/2026-12-02-prs-track-redesign-design.md` §4.1): Checks, Review, Base and
 * Merge, each a tone and a short word, derived once so Inbox and Cards cannot read one PR two ways. First match wins inside every cell, in the order written —
 * the order IS the logic (a draft with failing checks says `draft` in Review and `draft` in Merge, never `blocked`), so a reorder is a behaviour change.
 *
 * This module sits between `prs.ts` and `pr-layouts.ts` in the PR libs' one import direction (`prs` ← `pr-track` ← `pr-layouts` ← `pr-merge-flow`): it may read
 * `prs.ts` and nothing to its right, which is why the unnamed-block test lives here as `githubBlocked` and `pr-layouts.ts`' `levelFacts` calls it.
 */

export type TrackTone = 'ok' | 'warn' | 'bad' | 'run' | 'go' | 'na';

/** The cells, in the order a row draws them. */
export const TRACK_CELLS = ['checks', 'review', 'base', 'merge'] as const;
export type TrackCell = (typeof TRACK_CELLS)[number];

export const TRACK_LABEL: Record<TrackCell, string> = { checks: 'Checks', review: 'Review', base: 'Base', merge: 'Merge' };

export interface TrackValue {
  tone: TrackTone;
  word: string;
}

/**
 * GitHub's own `blocked` / `unstable` word on a PR whose checks are not still running — the part of the unnamed-block rule that depends on nothing but the PR.
 * `levelFacts` adds its own "no other fact named it" guard on top; `trackCells` gets the same effect from the Merge cell's first-match order. Running checks are a
 * NAME for a blocked state, which is why `pending` is excluded here rather than left to the caller.
 */
export function githubBlocked(pr: PullRequestRow): boolean {
  return (pr.mergeState === 'blocked' || pr.mergeState === 'unstable') && pr.checks !== 'pending';
}

function checksCell(pr: PullRequestRow): TrackValue {
  const tally = checkTally(pr);
  switch (pr.checks) {
    case 'success':
      return { tone: 'ok', word: tally ? `${tally.count} passed` : 'passed' };
    case 'failure':
      return { tone: 'bad', word: tally ? `${tally.count} failing` : 'failing' };
    case 'pending':
      // The tally counts the FINISHED checks while any run (`2 of 3 done`), so the number climbs; with no tally the bare word still says why it waits.
      return { tone: 'run', word: tally ? `${tally.count} done` : 'running' };
    case 'unknown':
      return { tone: 'na', word: 'unknown' };
    default:
      return { tone: 'na', word: 'no checks' };
  }
}

function reviewCell(pr: PullRequestRow): TrackValue {
  // `draft` first: `review` itself is never `draft`, so a draft's decision would otherwise read as if it counted.
  if (pr.draft) return { tone: 'na', word: 'draft' };
  if (pr.review === 'approved') return { tone: 'ok', word: 'approved' };
  if (pr.review === 'changes-requested') return { tone: 'bad', word: 'changes' };
  if (pr.review === 'review-required') return { tone: 'warn', word: 'required' };
  return { tone: 'na', word: 'not required' };
}

function baseCell(pr: PullRequestRow, updating: boolean): TrackValue {
  if (updating) return { tone: 'run', word: 'updating…' };
  if (pr.mergeable === 'conflicting') return { tone: 'bad', word: 'conflicts' };
  if (pr.mergeable === 'unknown') return { tone: 'run', word: 'computing' };
  if (pr.mergeState === 'behind') return { tone: 'warn', word: `behind ${pr.base}` };
  return { tone: 'ok', word: 'up to date' };
}

/**
 * Merge says what stands between the PR and a merge, or `ready`. `sync off` is tested before `autoMerge` armed because a sync-off repo refuses even a disarm;
 * `merging…` before both because the write is in flight whatever the repo says. Review required comes before the unnamed block, so a review-required PR GitHub
 * reports `unstable` reads `needs review` — the block has a name. Failing checks split in two: `can override` when GitHub would merge the PR as it stands
 * (`canOverrideChecks`), a `warn` because it waits on a person's choice, and `blocked` when GitHub would refuse it too.
 */
function mergeCell(pr: PullRequestRow, repo: PrRepoView, merging: boolean): TrackValue {
  if (merging) return { tone: 'run', word: 'merging…' };
  if (repo.syncOff !== null) return { tone: 'na', word: 'sync off' };
  if (pr.autoMerge !== null) return { tone: 'run', word: `auto · ${pr.autoMerge.method}` };
  if (pr.draft) return { tone: 'na', word: 'draft' };
  if (canOverrideChecks(pr, repo)) return { tone: 'warn', word: 'can override' };
  if (pr.checks === 'failure' || pr.mergeable === 'conflicting') return { tone: 'na', word: 'blocked' };
  if (repo.methods.length === 0) return { tone: 'na', word: 'no method' };
  if (pr.review === 'changes-requested') return { tone: 'na', word: 'after changes' };
  if (pr.mergeState === 'behind') return { tone: 'na', word: 'update first' };
  if (pr.checks === 'pending') return { tone: 'na', word: 'after checks' };
  if (pr.mergeable === 'unknown') return { tone: 'na', word: 'waiting' };
  if (pr.review === 'review-required') return { tone: 'na', word: 'needs review' };
  if (githubBlocked(pr)) return { tone: 'warn', word: pr.mergeState };
  return { tone: 'go', word: 'ready' };
}

/** The four cells of one PR. `merging` is a merge write in flight for this row; `updating` is the presence of its update mark. */
export function trackCells(pr: PullRequestRow, repo: PrRepoView, state: { merging: boolean; updating: boolean }): Record<TrackCell, TrackValue> {
  return { checks: checksCell(pr), review: reviewCell(pr), base: baseCell(pr, state.updating), merge: mergeCell(pr, repo, state.merging) };
}

/**
 * What the row's main button does (spec §4.2, main-half table), one derivation for Inbox and Cards. The kinds are the table's rows in the order written — first
 * match wins, and the order IS the logic: `Update` sits before every block because updating is often the fix for a failing PR, and `Blocked` sits after `Resolve`
 * so a conflict the page can clear is never shown as a dead end. `busy` marks the three in-flight labels, which are disabled and dimmed; `block` is the reason
 * the half is dashed and `aria-disabled` (`null` when it is live). `ink` is the filled skin, drawn only when the Merge cell says `ready`.
 */
export type NextMoveKind = 'merging' | 'resolving' | 'updating' | 'disarm' | 'update' | 'resolve' | 'blocked' | 'arm' | 'merge';

export interface NextMove {
  kind: NextMoveKind;
  label: string;
  block: string | null;
  busy: boolean;
  ink: boolean;
}

/** The row's own state the page holds: a merge write in flight, a live resolve session, the update mark, and the resolve gate (`pr-resolve.ts`' answer). */
export interface NextMoveState {
  merging: boolean;
  resolveLive: boolean;
  updating: boolean;
  resolveGate: 'hidden' | 'shown';
  resolveBlock: string | null;
}

export function nextMove(pr: PullRequestRow, repo: PrRepoView, state: NextMoveState): NextMove {
  const move = (kind: NextMoveKind, label: string, block: string | null = null, busy = false, ink = false): NextMove => ({ kind, label, block, busy, ink });
  if (state.merging) return move('merging', 'Merging…', null, true);
  if (state.resolveLive) return move('resolving', 'Resolving…', null, true);
  if (state.updating) return move('updating', 'Updating…', null, true);
  // The name stays `Auto-merge on` when only `sync off` blocks the disarm: the half is dashed, the name is still the PR's true state.
  if (pr.autoMerge !== null) return move('disarm', 'Auto-merge on', autoMergeBlock(pr, repo));
  if (pr.mergeState === 'behind' && updateBlock(pr, repo, state.updating) === null) return move('update', 'Update');
  if (pr.mergeable === 'conflicting' && state.resolveGate === 'shown' && state.resolveBlock === null) return move('resolve', 'Resolve');
  const blocked = mergeBlock(pr, repo);
  if (blocked !== null) return move('blocked', 'Blocked', blocked);
  if (pr.checks === 'pending' && autoMergeBlock(pr, repo) === null) return move('arm', 'Auto-merge');
  return move('merge', 'Merge', null, false, trackCells(pr, repo, { merging: false, updating: false }).merge.tone === 'go');
}

/**
 * One row of the chevron menu. `line` is the sub-line when the row is live; `block` replaces it when the row is disabled. `ticked` marks the row the main half
 * repeats. `override` marks a live merge row that goes past failing checks: the view paints it as the dangerous act it is and never opens the menu on it.
 */
export interface MergeMenuRow {
  id: 'merge' | `merge:${MergeMethod}` | 'auto-merge' | 'update' | 'resolve';
  label: string;
  line: string;
  block: string | null;
  ticked: boolean;
  override: boolean;
  method?: MergeMethod;
}

const METHOD_LABEL: Record<MergeMethod, string> = { squash: 'Squash and merge', merge: 'Create a merge commit', rebase: 'Rebase and merge' };

/**
 * The chevron menu (spec §4.2): a row per allowed merge method (the repo's `methods` arrive in `MERGE_METHODS` order, the first being `defaultMethod`'s), then
 * auto-merge, Update branch and — only when the resolve gate is shown — Resolve conflicts. The tick marks the single row that does what the main half does, and
 * only while that row is not blocked: a `Blocked` or busy main half ticks nothing.
 *
 * On a red PR GitHub would still merge (`canOverrideChecks`) the merge rows open while the main half stays `Blocked`: each is named `… anyway`, its line says
 * what fails before it says what happens, and none is called the default, because no press anywhere else does the same thing.
 */
export function mergeMenuRows(pr: PullRequestRow, repo: PrRepoView, move: NextMove, state: NextMoveState): MergeMenuRow[] {
  const override = canOverrideChecks(pr, repo);
  const tally = checkTally(pr);
  const failing = tally ? `${tally.count} ${tally.noun} failing` : 'checks failing';
  const now = `${override ? `${failing} · ` : ''}merges into ${pr.base} now`;
  const named = (label: string): string => (override ? `${label} anyway` : label);
  const mergeReason = override ? null : mergeBlock(pr, repo);
  const rows: MergeMenuRow[] = [];
  if (repo.methods.length === 0) {
    rows.push({ id: 'merge', label: 'Merge', line: 'no merge method allowed', block: mergeReason, ticked: false, override: false });
  } else if (repo.methods.length === 1) {
    rows.push({ id: 'merge', label: named('Merge'), line: now, block: mergeReason, ticked: move.kind === 'merge', override, method: repo.methods[0] });
  } else {
    repo.methods.forEach((method, i) =>
      rows.push({
        id: `merge:${method}`,
        label: named(METHOD_LABEL[method]),
        line: i === 0 && !override ? `${now} · default` : now,
        block: mergeReason,
        ticked: i === 0 && move.kind === 'merge',
        override,
        method
      })
    );
  }
  const armed = pr.autoMerge !== null;
  const armReason = autoMergeBlock(pr, repo);
  rows.push({
    id: 'auto-merge',
    label: armed ? 'Disable auto-merge' : 'Enable auto-merge',
    // The lines are today's menu copy (`PrActions.tsx`, mock F-Kept), kept verbatim.
    line: armed ? 'GitHub stops waiting to merge' : 'GitHub merges when checks pass',
    block: armReason,
    ticked: armReason === null && (move.kind === 'arm' || move.kind === 'disarm'),
    override: false
  });
  const updateReason = updateBlock(pr, repo, state.updating);
  rows.push({ id: 'update', label: 'Update branch', line: `merge ${pr.base} into ${pr.head}`, block: updateReason, ticked: updateReason === null && move.kind === 'update', override: false });
  if (state.resolveGate === 'shown') {
    rows.push({ id: 'resolve', label: 'Resolve conflicts', line: `merge ${pr.base} in with a headless session`, block: state.resolveBlock, ticked: state.resolveBlock === null && move.kind === 'resolve', override: false });
  }
  return rows;
}
