import { elapsedSince } from './item-age';
import { githubBlocked, TRACK_CELLS, trackCells, type TrackCell } from './pr-track';
import { groupRepos, parsePrKey, checkTally, prChips, type PrChip, prKey, mergeBlock, updateBlock, type PrOutcome } from './prs';
import type { DotTone } from '../components/ui/Dot';
import type { GlyphName } from '../components/ui/Glyphs';
import type { PrRepoView, PullRequestRow, PullRequestsPayload } from '../../../shared/types';

/**
 * What the GitHub › PRs layouts (Inbox, Matrix, Cards) say about a pull request, derived once (`.claude/DESIGN.md` §8.11; spec
 * `docs/superpowers/specs/2026-10-29-prs-layouts-design.md`: "Level of a PR", "Problems and the verdict", "Rank", "Layout key"). Pure and clock-free: the level
 * a row sits in, the sentence that says why, the order of the page and the layout a device draws all come from here, so the three layouts cannot triage one PR
 * three ways. `prChips` (`lib/prs.ts`) stays the one reading of a PR's facts for Cards and for a quiet line; nothing here re-describes them.
 *
 * **One fact list drives everything.** `levelFacts` lists the facts that put a PR in Needs you or Worth a look, in the spec's severity order — checks failure,
 * conflicting, changes-requested, then behind, review-required, pending, unknown, and an unnamed block. The level is the first fact's level, the severity its
 * index in its own level's list, and the problem sentences those facts in order. Deriving all three from one list is the point: a level, a rank and a
 * sentence that each re-tested the PR would drift the first time somebody added a fact to one of them.
 *
 * **Why the order is the order.** `draft` is tested before the list, not inside it, because a draft is somebody saying "not ready yet": red checks on it are
 * the author's business, and a triage board that shouted about every draft would bury the PRs that are waiting on a person. Pending checks demote to Quiet
 * when auto-merge is armed because GitHub will merge it on its own — nothing is left for a person to do. And `blocked` / `unstable` is a fact only when
 * nothing else names the reason, because GitHub reports a PR as blocked for exactly the reasons already listed (a missing review, running checks); saying
 * "blocked" beside them would be the same news twice, and for an armed PR waiting on checks it would put a self-merging PR in Worth a look.
 */

/** How urgent a PR is to a person: act now, glance at it, or leave it. */
export type PrLevel = 'needs-you' | 'worth-a-look' | 'quiet';

/** Every level, in the order a page lists them. */
export const LEVELS: readonly PrLevel[] = ['needs-you', 'worth-a-look', 'quiet'];

export const LEVEL_LABEL: Record<PrLevel, string> = {
  'needs-you': 'Needs you',
  'worth-a-look': 'Worth a look',
  quiet: 'Quiet'
};

/**
 * A repo the token cannot read — its last read said `forbidden` or `not-found`. Every layout, the band's `N open in M repos` and the toolbar's hidden count read
 * this one function (spec, "Reach of a repo"). A transient failure (`rate-limited`, `error`) is NOT no-access: the repo is still readable, so it stays shown, beside
 * its last answer and a line saying what went wrong.
 */
export function isNoAccess(repo: PrRepoView): boolean {
  return repo.access === 'forbidden' || repo.access === 'not-found';
}

/** The page's repos split by reach, payload order kept on both sides. A hidden repo returns by itself the next time a read answers `ok`. */
export function splitReach(repos: readonly PrRepoView[]): { shown: PrRepoView[]; hidden: PrRepoView[] } {
  const shown: PrRepoView[] = [];
  const hidden: PrRepoView[] = [];
  for (const repo of repos) (isNoAccess(repo) ? hidden : shown).push(repo);
  return { shown, hidden };
}

type FactKind = 'failure' | 'conflicting' | 'changes-requested' | 'behind' | 'review-required' | 'pending' | 'unknown' | 'blocked';

interface LevelFact {
  kind: FactKind;
  level: 'needs-you' | 'worth-a-look';
  /** The fact's index within its own level's list in the spec — the rank's severity. Lower ranks first. */
  severity: number;
  text: string;
}

/**
 * The facts that put a PR above Quiet, in severity order, IGNORING `draft` — a Matrix cell reports its own fact whatever the row's level (spec, Matrix), and
 * `prLevel` is the one place that lets a draft override. Needs you's three facts come before Worth a look's five, so the first fact is always the one that
 * decides the level.
 *
 * The unnamed block is only added when the list is otherwise empty AND the checks are not pending: running checks are a name for a `blocked` state even when
 * auto-merge being armed means they are not a fact of their own.
 *
 * `checks: 'unknown'` — the token may not read them (`PrRepoView.checksDetail`) — is no fact at all, like `none`: the page knows nothing about those checks
 * and claims nothing, so such a PR is Quiet on its other facts and its row says `checks unknown` (`prChips`). Not `pending`: that would put every PR of the
 * repo in Worth a look for as long as the token lacks the permission, which is a Settings problem, said once on GitHub › Settings' Access card.
 */
function levelFacts(pr: PullRequestRow): LevelFact[] {
  const facts: LevelFact[] = [];
  if (pr.checks === 'failure') facts.push({ kind: 'failure', level: 'needs-you', severity: 0, text: 'Checks are failing.' });
  if (pr.mergeable === 'conflicting') facts.push({ kind: 'conflicting', level: 'needs-you', severity: 1, text: `Conflicts with ${pr.base}.` });
  if (pr.review === 'changes-requested') facts.push({ kind: 'changes-requested', level: 'needs-you', severity: 2, text: 'Changes were requested.' });
  if (pr.mergeState === 'behind') facts.push({ kind: 'behind', level: 'worth-a-look', severity: 0, text: 'Behind its base.' });
  if (pr.review === 'review-required') facts.push({ kind: 'review-required', level: 'worth-a-look', severity: 1, text: 'Waiting for a review.' });
  if (pr.checks === 'pending' && pr.autoMerge === null) facts.push({ kind: 'pending', level: 'worth-a-look', severity: 2, text: 'Checks are still running.' });
  if (pr.mergeable === 'unknown') {
    facts.push({ kind: 'unknown', level: 'worth-a-look', severity: 3, text: 'GitHub is still working out whether it can merge.' });
  }
  if (facts.length === 0 && githubBlocked(pr)) {
    facts.push({ kind: 'blocked', level: 'worth-a-look', severity: 4, text: `GitHub reports it ${pr.mergeState}.` });
  }
  return facts;
}

/** The status tile's tone for a PR's checks (spec §4.8): conflicts, changes requested and behind are carried by the pills, never the tile. */
export function checksTone(checks: PullRequestRow['checks']): 'red' | 'amber' | 'green' | 'neutral' {
  if (checks === 'failure') return 'red';
  if (checks === 'pending') return 'amber';
  if (checks === 'success') return 'green';
  return 'neutral';
}

/** The glyph inside that tile; a PR with no (or unreadable) checks shows the plain pull-request mark. */
export function checksGlyph(checks: PullRequestRow['checks']): GlyphName {
  if (checks === 'failure') return 'cross';
  if (checks === 'pending') return 'clock';
  if (checks === 'success') return 'tick';
  return 'pull-request';
}

/**
 * `prChips` plus the one fact the Inbox verdict line used to carry alone: GitHub's own `blocked` / `unstable` word when nothing else names the reason
 * (`levelFacts`' unnamed block). The verdict line goes with the restyle, so without this chip that fact would vanish from the row.
 */
export function prPills(pr: PullRequestRow): PrChip[] {
  const chips = prChips(pr);
  if (levelFacts(pr).some((f) => f.kind === 'blocked')) chips.push({ label: pr.mergeState, tone: 'warn' });
  return chips;
}

/** Which of the three levels a PR sits in: a draft is Quiet before anything else is read; otherwise the first level-driving fact decides. */
export function prLevel(pr: PullRequestRow): PrLevel {
  if (pr.draft) return 'quiet';
  return levelFacts(pr)[0]?.level ?? 'quiet';
}

/** The rank within a level: the index, in the level's list, of the first fact that put the PR there. `null` for Quiet, which sorts on age alone. */
export function prSeverity(pr: PullRequestRow): number | null {
  if (pr.draft) return null;
  return levelFacts(pr)[0]?.severity ?? null;
}

/** A PR placed on the page: its key (`<repo>#<number>`, the id outcomes and update marks use), where it lives, and the two numbers the order came from. */
export interface RankedPr {
  key: string;
  repo: PrRepoView;
  pr: PullRequestRow;
  level: PrLevel;
  severity: number | null;
}

/**
 * Every PR of the given repos in page order: level, then severity ascending, then newest `updatedAt` first, then key ascending. The key is the last resort so
 * two PRs the data cannot tell apart (same level, severity and second) still land in one order on every render and every machine.
 */
export function rankPrs(repos: readonly PrRepoView[]): RankedPr[] {
  const ranked: RankedPr[] = repos.flatMap((repo) =>
    repo.prs.map((pr) => ({ key: prKey(repo.repo, pr.number), repo, pr, level: prLevel(pr), severity: prSeverity(pr) }))
  );
  return ranked.sort(
    (a, b) =>
      LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) ||
      (a.severity ?? 0) - (b.severity ?? 0) ||
      (Date.parse(b.pr.updatedAt) || 0) - (Date.parse(a.pr.updatedAt) || 0) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

/** How many ranked PRs sit in each level — zero included, so a tile for an empty level still has a number to draw. */
export function levelCounts(ranked: readonly RankedPr[]): Record<PrLevel, number> {
  const counts: Record<PrLevel, number> = { 'needs-you': 0, 'worth-a-look': 0, quiet: 0 };
  for (const r of ranked) counts[r.level] += 1;
  return counts;
}

/**
 * The Inbox's `Needs you` number, which tones the rail's GitHub › PRs count amber (spec §4.9a): the exact pipeline `PullRequestsView` feeds the Inbox —
 * `groupRepos`, then only the
 * repos the token can read (`splitReach(...).shown`), then `rankPrs` and `levelCounts` — so the rail and the tile can never disagree. A repo the token cannot
 * read contributes nothing, as on the page. `null` (nothing has answered, or the shell does not read PRs) is 0.
 */
export function needsYouCount(data: PullRequestsPayload | null): number {
  if (data === null) return 0;
  return levelCounts(rankPrs(splitReach(groupRepos(data.repos)).shown))['needs-you'];
}

/**
 * How many PRs are open, for the PRs band's `N open in M repos` (`PrBandSub`) and the rail's GitHub › PRs count
 * (`docs/superpowers/specs/2026-11-16-rail-pending-counts-design.md`): the sum of `total` over the repos the token can read (`splitReach(...).shown`). It is
 * the one home of that sum, so the band and the pill cannot drift — neither may compute it inline. It sums `total`, not the listed rows, because a truncated
 * repo lists fewer PRs than it has and the band has always said the larger, true number. `null` (nothing has answered, or the shell does not read PRs) is 0.
 */
export function openPrCount(data: PullRequestsPayload | null): number {
  if (data === null) return 0;
  return splitReach(groupRepos(data.repos)).shown.reduce((n, r) => n + r.total, 0);
}

export type PrLayout = 'list' | 'cards';

/** The persisted choice, under the board's `backlog-manager.` prefix like every other per-device setting (`usePersistedState`). */
export const PR_LAYOUT_KEY = 'backlog-manager.prs-layout';

/** A stored value read back as a layout: anything that is not one of the three — a hand edit, an older build's word, a non-string — is the default, Inbox. */
export function parseLayout(v: unknown): PrLayout {
  // A stored `inbox` or `matrix` (the retired layouts) and anything unknown read as the default.
  return v === 'cards' ? v : 'list';
}

/**
 * The switcher's options: all three layouts, at every width. Matrix used to be wide-only — a narrow window drew a stored `matrix` as Inbox and the switcher
 * left it out — but Matrix now scrolls sideways inside its own box when the pane is narrower than its columns (spec, "Width"), and an option that vanished
 * with the window size made the stored choice and the drawn layout two different things. So there is no width rule left to derive: one constant list the
 * `Segmented` takes as is, in the order the toolbar reads, and a stored `matrix` draws Matrix wherever the window is.
 */
export const PR_LAYOUT_OPTIONS: ReadonlyArray<{ value: PrLayout; label: string }> = [
  { value: 'list', label: 'List' },
  { value: 'cards', label: 'Cards' }
];

/** Shown repos whose last read failed for a reason that may pass (`rate-limited`, `error`): still drawn, with what went wrong beside the last answer. */
export function transientFailures(shown: readonly PrRepoView[]): PrRepoView[] {
  return shown.filter((repo) => repo.access !== 'ok');
}

/**
 * How many of the shown repos hold at least one open PR — the `M` in the band's `N open in M repos`. Counted on `total`, as `N` is, so a truncated repo and the
 * count beside it agree; a repo that was read and holds nothing is not "a repo with PRs", which is also what Cards' own `N repos with no open PRs` says.
 */
export function openRepoCount(shown: readonly PrRepoView[]): number {
  return shown.filter((repo) => repo.total > 0).length;
}

/**
 * A repo's name as a row says it: the last `/` segment (`futin/backlog-manager` → `backlog-manager`), because the owner is the same on nearly every repo of a
 * machine and says nothing there. Two shown repos that share the last segment (`acme/ui-kit`, `futin/ui-kit`) would then read as one, so a repo whose segment
 * another shown repo also has keeps its full `owner/name`. `shown` is the full names on the page (a repo listed twice under one name is not a collision with
 * itself). The one home of the rule: Inbox's meta line, Cards' head and Matrix's rows all call this, so they cannot shorten one repo three ways.
 */
export function repoShortName(repo: string, shown: readonly string[]): string {
  const segment = (name: string) => name.slice(name.lastIndexOf('/') + 1);
  const short = segment(repo);
  return shown.some((other) => other !== repo && segment(other) === short) ? repo : short;
}

/** The most recent successful read across the shown repos — the one `polled … ago` the band draws — or `null` when none has read yet. */
export function newestPolledAt(shown: readonly PrRepoView[]): string | null {
  let best: string | null = null;
  for (const repo of shown) {
    if (repo.polledAt !== null && (best === null || (Date.parse(repo.polledAt) || 0) > (Date.parse(best) || 0))) best = repo.polledAt;
  }
  return best;
}

/** How many departed lines a repo keeps: the newest ones. A page left open through a dozen merges would otherwise grow a dozen lines at the repo's foot (#396). */
export const DEPARTED_KEEP = 3;

/**
 * The finished outcomes of PRs a write of this page took off the list (merged), still owed a line: the key's repo is shown, the PR is no longer listed, and the
 * outcome is not `updating…` (an updating PR with no row left has nothing to be updating). Lifted from `RepoSheet` so a page-level layout can say them too.
 * Matched on the key's parsed repo (`parsePrKey`), never a bare prefix, so `a/x` does not claim `a/xy#1`.
 *
 * Only the newest `DEPARTED_KEEP` per repo are returned, in the order they were recorded. "Newest" is the record's own key order: `PullRequestsView` deletes a
 * key when its next write leaves and re-adds it when that write settles, so insertion order is completion order — no timestamp is stored to sort by.
 */
export function departedOutcomes(outcomes: Record<string, PrOutcome>, shown: readonly PrRepoView[]): { key: string; outcome: PrOutcome }[] {
  const listed = new Set(shown.flatMap((repo) => repo.prs.map((pr) => prKey(repo.repo, pr.number))));
  const departed = Object.entries(outcomes).flatMap(([key, outcome]) => {
    const repo = parsePrKey(key)?.repo;
    return outcome.kind !== 'updating' && !listed.has(key) && shown.some((r) => r.repo === repo) && repo !== undefined ? [{ key, outcome, repo }] : [];
  });
  const left = new Map<string, number>();
  const kept: { key: string; outcome: PrOutcome }[] = [];
  for (let i = departed.length - 1; i >= 0; i -= 1) {
    const { key, outcome, repo } = departed[i];
    const n = left.get(repo) ?? 0;
    if (n >= DEPARTED_KEEP) continue;
    left.set(repo, n + 1);
    kept.unshift({ key, outcome });
  }
  return kept;
}

/**
 * The repos Cards draws a sheet for, in the order given (`groupRepos`'): a repo that lists at least one PR, or that has no PR left but still owes a departed
 * outcome line (`departedOutcomes(outcomes, [repo])`, which is asked per repo so the repo match and the `DEPARTED_KEEP` cut stay its own). A repo whose
 * last PR has just merged keeps its card for as long as that outcome lives, so `#12 merged` stays where the row was instead of the whole sheet vanishing under
 * the person who clicked Merge; an empty repo with nothing to say is not drawn, and `emptyRepoNote` counts it instead.
 *
 * It does not look at `access`: a failed repo with rows from an earlier read keeps its card (the last answer is still shown, beside the `Can't read` line),
 * and a failed repo with none is a line, not a sheet — which falls out of "no rows, no departed outcome" without a rule of its own.
 */
export function cardRepos(repos: readonly PrRepoView[], outcomes: Record<string, PrOutcome>): PrRepoView[] {
  return repos.filter((repo) => repo.prs.length > 0 || departedOutcomes(outcomes, [repo]).length > 0);
}

/**
 * Cards' toolbar note, `N repos with no open PRs` (`1 repo with no open PRs`): how many repos were read cleanly, hold nothing and are therefore not drawn.
 * `null` when that count is 0, and `null` when nothing is drawn at all.
 *
 * **The count.** A repo counts when `access` is `ok`, it has been read (`polledAt` is not `null`), it lists no PR and owes no departed outcome — exactly a repo
 * `cardRepos` leaves out whose emptiness is a fact. A repo not read yet is NOT counted: unknown is not empty, and the first poll may still list PRs for it. A
 * failed repo (`rate-limited`, `error`) is not counted either — it may well have PRs this page cannot see, and it has its own `Can't read` line. A sync-off
 * repo that lists none IS counted: it was read, it is empty, and "sync is off" is not a reason to say it has PRs.
 *
 * **The guard.** When no card is drawn and no failed repo is drawn, Cards says `no open pull requests` itself, and that sentence already says what a count of
 * two empty repos would — so the note stays out of its way. The guard is the same two lists Cards' empty state reads, `cardRepos` and `transientFailures`,
 * so the note and the sentence cannot both draw or both stay away. A failed repo beside the empty ok ones changes it: Cards draws the `Can't read` line, not
 * `no open pull requests`, so the count is the only place the empty ones are accounted for.
 */
export function emptyRepoNote(repos: readonly PrRepoView[], outcomes: Record<string, PrOutcome>): string | null {
  if (cardRepos(repos, outcomes).length === 0 && transientFailures(repos).length === 0) return null;
  const empty = repos.filter(
    (repo) => repo.access === 'ok' && repo.polledAt !== null && repo.prs.length === 0 && departedOutcomes(outcomes, [repo]).length === 0
  );
  return empty.length === 0 ? null : `${empty.length} ${empty.length === 1 ? 'repo' : 'repos'} with no open PRs`;
}

/**
 * The key on a row's strip that is the filled one — `update`, `merge` or none. The key SET is `lib/prs.ts`' (`PR_KEYS`, always four); this only picks the one
 * a person most likely wants next, and whether any key is disabled, and why, stays `mergeBlock` / `updateBlock` / `autoMergeBlock`'s, so the strip and its
 * primary cannot disagree about what is refused.
 *
 * `update` when GitHub says the PR is behind and `updateBlock(pr, repo, updating)` lets the click through — nothing else is sensible until the branch has
 * moved. A filled key that is disabled would be the opposite of a primary, so a behind PR whose update is refused has none, and so does one whose update was
 * just asked for: `updating` is the page's mark, and `updateBlock` is the one reader of it (it answers `updating…`), so this does not test the flag a second
 * time — the primary goes with the key it pointed at, and the two cannot disagree about whether `Update` is open. A behind PR that is updating does not fall
 * through to `merge` either, because a behind PR is Worth a look, never Quiet — except a draft, which is Quiet and is stopped by the `!pr.draft` test (a draft
 * that is behind still gets `update`: `updateBlock` does not refuse a draft).
 *
 * Else `merge` for a PR that is Quiet, not a draft, whose checks are not still running and whose `mergeBlock` is null. A Quiet PR with checks pending is one
 * whose auto-merge is armed (an unarmed one is Worth a look), and GitHub will merge it itself — a manual merge is likely refused while required checks run.
 * A PR with anything wrong has no primary: the row's verdict is what the eye should land on, not a bright Merge button.
 */
export function primaryKey(pr: PullRequestRow, repo: PrRepoView, updating: boolean): 'merge' | 'update' | null {
  if (pr.mergeState === 'behind' && updateBlock(pr, repo, updating) === null) return 'update';
  if (prLevel(pr) === 'quiet' && !pr.draft && pr.checks !== 'pending' && mergeBlock(pr, repo) === null) return 'merge';
  return null;
}

/** How a Matrix cell is drawn: healthy, needs you, worth a look, in motion (pending / computing / updating), and not applicable. Colour is for failure only. */
export type CellTone = 'ok' | 'bad' | 'meh' | 'live' | 'na';

export interface MatrixCell {
  text: string;
  tone: CellTone;
}

export const MATRIX_COLUMNS = ['checks', 'review', 'mergeable', 'base', 'autoMerge'] as const;
export type MatrixColumn = (typeof MATRIX_COLUMNS)[number];

export const MATRIX_LABEL: Record<MatrixColumn, string> = {
  checks: 'Checks',
  review: 'Review',
  mergeable: 'Mergeable',
  base: 'Base',
  autoMerge: 'Auto-merge'
};

const NA: MatrixCell = { text: '—', tone: 'na' };

/**
 * A PR's five Matrix cells. Each cell reports ITS OWN fact and ignores `draft` and the row's level (spec, Matrix): a draft with failing checks has a red Checks
 * cell — the dot says Quiet, because the dot is the triage and the cells are the evidence. `updating` is the page's mark (present = updating), which Base shows in
 * place of `behind` because the update has been asked for.
 *
 * Mergeable carries the one fact no other column can: a `blocked` / `unstable` state nothing else names. That is `levelFacts`' own unnamed-block test, so the
 * cell and the level cannot disagree about whether a block has a name.
 */
export function matrixCells(pr: PullRequestRow, updating: boolean): Record<MatrixColumn, MatrixCell> {
  // `2 of 7 failing` when GitHub's tallies back the word (`checkTally`, the chips' own sizing), the bare word otherwise.
  const tally = checkTally(pr);
  const sized = (word: string) => (tally === null ? word : `${tally.count} ${word}`);
  const checks: MatrixCell =
    pr.checks === 'success'
      ? { text: sized('passing'), tone: 'ok' }
      : pr.checks === 'failure'
        ? { text: sized('failing'), tone: 'bad' }
        : pr.checks === 'pending'
          ? { text: sized('running'), tone: 'live' }
          : pr.checks === 'unknown'
            ? // Said in words rather than `—`: the dash means "no checks", and here there may well be some this token cannot read.
              { text: 'unknown', tone: 'na' }
            : NA;
  const review: MatrixCell =
    pr.review === 'approved'
      ? { text: 'approved', tone: 'ok' }
      : pr.review === 'changes-requested'
        ? { text: 'changes', tone: 'bad' }
        : pr.review === 'review-required'
          ? { text: 'required', tone: 'meh' }
          : NA;
  const unnamedBlock = levelFacts(pr).some((f) => f.kind === 'blocked');
  const mergeable: MatrixCell =
    pr.mergeable === 'conflicting'
      ? { text: 'conflicts', tone: 'bad' }
      : pr.mergeable === 'unknown'
        ? { text: 'computing', tone: 'live' }
        : unnamedBlock
          ? { text: pr.mergeState, tone: 'meh' }
          : { text: 'mergeable', tone: 'ok' };
  const base: MatrixCell = updating
    ? { text: 'updating…', tone: 'live' }
    : pr.mergeState === 'behind'
      ? { text: 'behind', tone: 'meh' }
      : { text: 'up to date', tone: 'ok' };
  const autoMerge: MatrixCell = pr.autoMerge === null ? NA : { text: pr.autoMerge.method, tone: 'live' };
  return { checks, review, mergeable, base, autoMerge };
}

/** The List's five groups (spec §4.6), by next move rather than by severity. */
export type PrGroup = 'ready' | 'needs-you' | 'update' | 'in-motion' | 'parked';

/** Drawn order — not the classifier's evaluation order, which `prGroup` documents. */
export const PR_GROUPS: readonly PrGroup[] = ['ready', 'needs-you', 'update', 'in-motion', 'parked'];

export const PR_GROUP_LABEL: Record<PrGroup, string> = {
  ready: 'Ready to merge',
  'needs-you': 'Needs you',
  update: 'Update',
  'in-motion': 'In motion',
  parked: 'Parked'
};

export const PR_GROUP_HINT: Record<PrGroup, string> = {
  ready: 'checks passed, nothing in the way',
  'needs-you': 'failing, conflicting or changes asked for',
  update: 'behind the base — update first',
  'in-motion': 'running, armed or still computing — no click needed',
  parked: 'drafts, sync off, waiting on a review, blocks GitHub does not name'
};

/**
 * The one ordered classifier (spec §4.6, first match wins; the evaluation order is not the drawn order). Rule 1 — a merging or merged-in-place row keeps the
 * group it had — is the caller's, because only the page knows what the group was; this function answers for a row that is free to move. `updating` is the
 * update mark: it puts a not-behind row in motion (rule 5) but never overrides a behind row, which rule 4 already sent to Update.
 */
export function prGroup(pr: PullRequestRow, repo: PrRepoView, state: { updating: boolean }): PrGroup {
  if (pr.draft || repo.syncOff !== null) return 'parked';
  if (pr.checks === 'failure' || pr.mergeable === 'conflicting' || pr.review === 'changes-requested') return 'needs-you';
  // An armed behind PR falls through to In motion, matching its `Auto-merge on` button; `updateBlock` is deliberately not consulted — a fork that refuses edits
  // still belongs under Update, and the why-line says so.
  if (pr.mergeState === 'behind' && pr.autoMerge === null) return 'update';
  if (pr.checks === 'pending' || pr.autoMerge !== null || pr.mergeable === 'unknown' || state.updating) return 'in-motion';
  return trackCells(pr, repo, { merging: false, updating: false }).merge.tone === 'go' ? 'ready' : 'parked';
}

/** Oldest first, ties by number; a missing or unparseable `createdAt` sorts after every dated row. `updatedAt` is never read, so a PR that updates stays put. */
export function byCreated(a: PullRequestRow, b: PullRequestRow): number {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  const undatedA = Number.isNaN(ta);
  const undatedB = Number.isNaN(tb);
  if (undatedA !== undatedB) return undatedA ? 1 : -1;
  return (undatedA ? 0 : ta - tb) || a.number - b.number;
}

/** Repos by full name, so a card or chip keeps its slot while its PRs change. */
export function byRepoName(a: PrRepoView, b: PrRepoView): number {
  return a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0;
}

type TrackCount = { bad: number; warn: number; go: number };

/**
 * The header count pills: per cell, rows with tone `bad` (red), `warn` (amber) and `go` (green). `run` is motion, not a fact, so it is not counted. Cells are read
 * with no update mark and no merge in flight, so a Base count holds steady from an Update click to the re-read.
 */
export function trackCounts(rows: ReadonlyArray<{ pr: PullRequestRow; repo: PrRepoView }>): Record<TrackCell, TrackCount> {
  const counts = Object.fromEntries(TRACK_CELLS.map((c) => [c, { bad: 0, warn: 0, go: 0 }])) as Record<TrackCell, TrackCount>;
  for (const { pr, repo } of rows) {
    const cells = trackCells(pr, repo, { merging: false, updating: false });
    for (const c of TRACK_CELLS) {
      const tone = cells[c].tone;
      if (tone === 'bad' || tone === 'warn' || tone === 'go') counts[c][tone] += 1;
    }
  }
  return counts;
}

/**
 * Per column, how many rows' cells are `bad` or `meh` — the number a Matrix header shows. It counts FACTS, not motion: the cells are read as they stand with no
 * update asked for (`matrixCells(pr, false)`), so a behind PR whose update is in flight still counts under Base and the header holds steady from the click to
 * the re-read that shows the branch moved. The row's own Base cell still says `updating…`; only the header ignores the mark, which is why it takes no
 * per-key callback any more.
 */
export function columnCounts(ranked: readonly RankedPr[]): Record<MatrixColumn, number> {
  const counts: Record<MatrixColumn, number> = { checks: 0, review: 0, mergeable: 0, base: 0, autoMerge: 0 };
  for (const r of ranked) {
    const cells = matrixCells(r.pr, false);
    for (const column of MATRIX_COLUMNS) if (cells[column].tone === 'bad' || cells[column].tone === 'meh') counts[column] += 1;
  }
  return counts;
}

/** A level's `Dot` tone. Quiet is `undefined` on purpose: `Dot` draws no tone as a toneless grey, which is the level's own look. */
export const LEVEL_DOT: Record<PrLevel, DotTone | undefined> = {
  'needs-you': 'crashed',
  'worth-a-look': 'warn',
  quiet: undefined
};

/**
 * `3h ago`, `just now`; `null` when the timestamp cannot be aged, in which case the caller leaves the age out. Inbox's meta line and Matrix's Updated column
 * share it.
 */
export function ageText(updatedAt: string, now: number): string | null {
  const age = elapsedSince(updatedAt, now);
  return age === null ? null : age === 'now' ? 'just now' : `${age} ago`;
}
