import { checkTally } from './prs';
import type { PrRepoView, PullRequestRow } from '../../../shared/types';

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
      return { tone: 'run', word: tally ? `${tally.count} running` : 'running' };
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
 * reports `unstable` reads `needs review` — the block has a name.
 */
function mergeCell(pr: PullRequestRow, repo: PrRepoView, merging: boolean): TrackValue {
  if (merging) return { tone: 'run', word: 'merging…' };
  if (repo.syncOff !== null) return { tone: 'na', word: 'sync off' };
  if (pr.autoMerge !== null) return { tone: 'run', word: `auto · ${pr.autoMerge.method}` };
  if (pr.draft) return { tone: 'na', word: 'draft' };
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
