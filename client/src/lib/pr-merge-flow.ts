// Pure state for the PRs view's merge flow (spec §4.3, §4.6): the record a landed merge leaves behind, the "Merged into main" line, the per-repo receipts and
// the decision to fold the held rows away. No React here — Task 8b wires the page to it. Import direction is binding: `prs.ts` <- `pr-track.ts` <-
// `pr-layouts.ts` <- this file; nothing to its left imports it (`test/guards/lib-import-cycles.test.ts`).
import type { MergeMethod, PrRepoView, PullRequestRow } from '../../../shared/types';
import { ageText, DEPARTED_KEEP, type PrGroup } from './pr-layouts';

/**
 * One merge that has landed (or was found already merged). The `snapshot` is the repo and row as they were BEFORE the merge, so a held row keeps drawing
 * from it after the poll drops the PR, and `group` is the group it sat in then — a held row keeps its group (spec §4.6) rather than being re-classified.
 * `method` is null for `already-merged`, where nobody here chose one.
 */
export interface MergeRecord {
  key: string;
  repo: string;
  number: number;
  title: string;
  base: string;
  method: MergeMethod | null;
  group: PrGroup;
  landedAt: number;
  snapshot: { repo: PrRepoView; pr: PullRequestRow };
}

/** A landed row stays on screen at least this long, so the eye can see it land before the list closes up. */
export const FOLD_MIN_HOLD_MS = 1500;

/** The longest the page waits for a merge's answer before it stops showing the row as merging. */
export const MERGE_ANSWER_CAP_MS = 30_000;

/** The newest readable landing among the held rows, or -Infinity when none has one: a non-finite stamp is skipped, so it can never hold the fold forever. */
export function lastLanding(held: readonly MergeRecord[]): number {
  return held.reduce((m, r) => (Number.isFinite(r.landedAt) ? Math.max(m, r.landedAt) : m), Number.NEGATIVE_INFINITY);
}

/**
 * Fold only when nothing is mid-merge, no held row's own write is still in flight, AND the newest landing has been on screen for the minimum hold; one fold
 * closes every held row together. `inFlight` is the page's: a merge's key stays there through its sweep and the page's re-read after it, and until that
 * re-read lands the page's payload is the one from before the merge, which still lists the PR — folding then would draw the merged PR as an open row again
 * beside its own receipt. The server spliced the PR out when the merge answered, so the re-read is what drops it, not GitHub catching up.
 */
export function shouldFold(merging: ReadonlySet<string>, inFlight: ReadonlySet<string>, held: readonly MergeRecord[], now: number): boolean {
  if (merging.size > 0) return false;
  if (held.some((r) => inFlight.has(r.key))) return false;
  return now - lastLanding(held) >= FOLD_MIN_HOLD_MS;
}

/** `Merged into main · squash · 2m ago`; the method and the age each drop out when unknown. */
export function mergedLine(record: MergeRecord, now: number): string {
  const parts = [`Merged into ${record.base}`];
  if (record.method) parts.push(record.method);
  // `toISOString` throws on an invalid date, so an unreadable stamp is screened out before `ageText` sees it.
  const age = Number.isFinite(record.landedAt) ? ageText(new Date(record.landedAt).toISOString(), now) : null;
  if (age !== null) parts.push(age);
  return parts.join(' · ');
}

/** Cards: each repo's newest `keep` receipts, oldest first within the repo (newest last). */
export function receiptsByRepo(records: readonly MergeRecord[], keep = DEPARTED_KEEP): Map<string, MergeRecord[]> {
  const byRepo = new Map<string, MergeRecord[]>();
  for (const r of [...records].sort((a, b) => a.landedAt - b.landedAt)) {
    const list = byRepo.get(r.repo);
    if (list) list.push(r);
    else byRepo.set(r.repo, [r]);
  }
  for (const [repo, list] of byRepo) byRepo.set(repo, keep > 0 ? list.slice(-keep) : []);
  return byRepo;
}

/**
 * The repos that hold a held row or a receipt — content a card must be drawn for even with no open PR left (spec §4.5, edge 23). A set of full names rather
 * than the records, because its readers (`cardRepos`, `emptyRepoNote`) live in `pr-layouts.ts`, which may not import this file.
 */
export function recordRepos(held: Iterable<MergeRecord>, receipts: Iterable<MergeRecord>): Set<string> {
  const repos = new Set<string>();
  for (const r of held) repos.add(r.repo);
  for (const r of receipts) repos.add(r.repo);
  return repos;
}

/**
 * The records that belong to a shown repo. The page hands the layouts only the shown repos (`splitReach`), so a record whose repo has since gone no-access is
 * drawn by no layout: Cards has no card for it, and the List must not draw it either, or the two layouts disagree about one merge.
 */
export function shownRecords<R extends MergeRecord>(records: Iterable<R>, repos: readonly PrRepoView[]): R[] {
  const names = new Set(repos.map((r) => r.repo));
  return [...records].filter((r) => names.has(r.repo));
}

/**
 * Every held merge whose PR its shown repo no longer lists (spec §4.3 step 3): a merged PR leaves the open list on the very re-read the merge asked for, and
 * the row must not vanish under the person who pressed Merge before the fold, so each layout draws these from their snapshots. A held PR the payload still
 * lists is already a row, which `PrRow` draws merged from its record; a held record on a repo that is not shown is neither.
 */
export function unlistedHeld(held: Iterable<MergeRecord>, repos: readonly PrRepoView[]): MergeRecord[] {
  const listed = new Map(repos.map((r) => [r.repo, new Set(r.prs.map((pr) => pr.number))]));
  return [...held].filter((r) => listed.get(r.repo)?.has(r.number) === false);
}

/** List: one block — each repo cut on its own, then flattened and ordered by `landedAt` across repos, newest last. */
export function receiptsBlock(records: readonly MergeRecord[], keep = DEPARTED_KEEP): MergeRecord[] {
  return [...receiptsByRepo(records, keep).values()].flat().sort((a, b) => a.landedAt - b.landedAt);
}
