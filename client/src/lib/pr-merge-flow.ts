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

/** Fold only when nothing is mid-merge AND the newest landing has been on screen for the minimum hold; one fold closes every held row together. */
export function shouldFold(merging: ReadonlySet<string>, held: readonly MergeRecord[], now: number): boolean {
  if (merging.size > 0) return false;
  const last = held.reduce((m, r) => Math.max(m, r.landedAt), Number.NEGATIVE_INFINITY);
  return now - last >= FOLD_MIN_HOLD_MS;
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

/** List: one block — each repo cut on its own, then flattened and ordered by `landedAt` across repos, newest last. */
export function receiptsBlock(records: readonly MergeRecord[], keep = DEPARTED_KEEP): MergeRecord[] {
  return [...receiptsByRepo(records, keep).values()].flat().sort((a, b) => a.landedAt - b.landedAt);
}
