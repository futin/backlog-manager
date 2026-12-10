import type { PullRequestsContextValue } from '../../hooks/PullRequestsContext';
import type { MergeRecord } from '../../lib/pr-merge-flow';
import type { PrRunContext } from '../../lib/pr-run';
import type { PrOutcome, UpdateMark } from '../../lib/prs';
import type { DispatchGate } from '../../../../shared/agent';
import type { DashboardsView, MergeMethod, PrRepoView, PrResolveState, PrWriteResult, PullRequestRow } from '../../../../shared/types';

/**
 * What every GitHub › PRs layout is handed by the page (`.claude/DESIGN.md` §8.11; spec `2026-10-29-prs-layouts-design.md`, "What every layout carries"). One
 * type, so the List and Cards cannot drift into asking the page for different things — the page owns the writes, their outcomes, the update marks and the clock,
 * and a layout only places them.
 *
 * `repos` are the SHOWN repos only (`splitReach`): the page never hands a no-access repo down, so no layout re-tests reach. `write` is the page's `write`: the
 * layout keys it by `<repo>#<number>` and hands it the repo and the PR's head SHA, and it resolves once the outcome is recorded and the page has re-read. A
 * merge does not go through it: a row calls `onMerge`, because a merge also needs the merging set, the record a landed merge leaves and the fold, and the
 * page syncs that repo after it (#505).
 */
export interface PrLayoutProps {
  repos: PrRepoView[];
  outcomes: Record<string, PrOutcome>;
  marks: Record<string, UpdateMark>;
  /** The page's clock, for the run warning, the `updating…` mark and the age a row prints. */
  now: number;
  ctx: PrRunContext;
  write: (key: string, repo: string, sha: string, call: () => Promise<PrWriteResult>) => Promise<void>;
  /**
   * The `<repo>#<number>` of every PR with a write still running. The page adds a key before the call and removes it once the re-read after the outcome has
   * settled, so a strip a layout draws LATER (a group the Show filter brings back, a switched layout) is disabled from its first paint — a strip's
   * own busy state dies with the strip.
   */
  inFlight: ReadonlySet<string>;
  /**
   * The `<repo>#<number>` of every PR whose merge POST has not answered yet (spec 2026-12-02-prs-track-redesign-design.md §4.3 step 1): the row draws the
   * spinner tile, `merging…` and `Merging…`. Not `inFlight`, which also holds through the sweep and re-read after the answer — a key leaves this set the
   * moment the answer lands, on a thrown error, or after `MERGE_ANSWER_CAP_MS` at the latest.
   */
  merging: ReadonlySet<string>;
  /**
   * The merges that have landed and not yet folded, by `<repo>#<number>`: each row draws merged in place from its record (`PrRow`'s `held`), and a record whose
   * PR the re-read no longer lists is drawn from its `snapshot` in the slot it had, so the row does not vanish under the person who pressed Merge.
   */
  held: ReadonlyMap<string, MergeRecord>;
  /** The merges that have folded (`shouldFold`), at most `DEPARTED_KEEP` per repo, oldest first: what a layout draws as receipts. */
  receipts: readonly MergeRecord[];
  /**
   * The shell's one press slot (`usePullRequestsContext().pressing`, spec §4.7), handed down as it is: `repo: null` is an unnamed press, which every repo
   * control draws as its own. One slot, not a set — only the last press shows as pressing, and two named presses merge into one unnamed one. A layout reads
   * its controls' spin, disabled and `refreshing…` from this alone and keeps no busy state of its own, so a control drawn mid-press is busy from its first paint.
   */
  pressing: PullRequestsContextValue['pressing'];
  /** Force a read of this repo (`usePullRequestsContext().press`): one coalesced request with the page's poll, never a fetcher of the layout's own. */
  press: PullRequestsContextValue['press'];
  /** Merge this PR now with this method — the page's own call, which runs the write and keeps the merging set, the hold and the fold (spec §4.3). */
  onMerge: (repo: PrRepoView, pr: PullRequestRow, method: MergeMethod) => void;
  /** Every PR's resolve state by `<repo>#<number>` (`resolveIndex`), for the Resolve conflicts row's reason and the status line under the PR. */
  resolves: ReadonlyMap<string, PrResolveState>;
  /**
   * The repo's dispatch gate for a resolve session (`resolveGateFor`): `null` while the agents status is unknown and `hidden` where no session could ever
   * start — both draw no row (an environment-level block hides the control); `disabled` keeps the row with its reason, `enabled` lets it through.
   */
  gateFor: (repo: string) => DispatchGate | null;
  /**
   * The page's `resolve`: starts a resolve session for `<repo>#<number>`, holding the key in `inFlight` until the re-read after it has settled. A refusal lands
   * as an error outcome; a success records none, since the status line says `resolving…` from the re-read on.
   */
  resolve: (key: string, repo: string, number: number) => Promise<void>;
  /**
   * The configured dashboards (`useDashboards().view`), for resolving which dashboard a PR's origin session lives on. `null` while unread or after a failed
   * read, and a row then draws the plain-text id — the PR list is never gated on this.
   */
  dashboards: DashboardsView | null;
}
