import { groomElsewhereReason, groomQueuedReason, runClaimBlock } from '../../../shared/agent';
import type { BacklogItem, ItemsIndex, OrchestratorRunsPayload, ProjectSummary } from '../../../shared/types';
import { itemSyncOff } from './tracker';

/**
 * item-surface.ts — the derivations the two item surfaces, Board (`components/board/BoardView.tsx`) and Archive (`components/archive/ArchiveView.tsx`), both
 * draw from: which copy of an opened item the modal shows, how a stale project pick fails open, the title search, the unreachable-project warnings and the
 * block a card's dispatch control carries. Each one was restated by hand in both views until #702's audit found the pair (#739); they live here now, one
 * home each, per `.claude/rules/board.md`'s "Every derivation has one home in `lib/`" bullet. Pure functions: no hook, no clock, no fetch — `hues` stays a
 * `useMemo` in each view, since a hook is not a derivation, and it already calls the one `buildProjectHues`.
 *
 * The column tables are NOT here: Board's has Tasks where Archive's has Out of scope, on purpose (`leavesBoard` never lets a task leave, and the Board is queue
 * work only), so each view keeps its own and says why.
 */

/**
 * The copy of the item the modal draws: the payload's item with the same `projectPath` and `id` — found during render — and the snapshot a click took only
 * when the payload no longer carries it; `null` while nothing is open. #367 (Board) and #383 (Archive): `open` is the snapshot, so without this re-find a poll
 * or focus refetch that changed the item — approving a plan, say — left the modal offering `Review plan` and `Approve plan` on an item that no longer carries
 * the mark, until it was reopened (ClaimRelease papers over the same staleness with a note, which the dispatch chip above it cannot). Derived, never an
 * effect that calls `setOpen`: an effect paints one stale frame and then a second render.
 */
export function freshOpenItem(all: readonly BacklogItem[], open: BacklogItem | null): BacklogItem | null {
  if (open === null) return null;
  return all.find((i) => i.projectPath === open.projectPath && i.id === open.id) ?? open;
}

/**
 * The project pick a surface actually applies: the stored one while a registered project has that path, else the `all` sentinel the caller passes. Fail-open
 * on a stale stored project (unregistered since): an unmatched filter that emptied the surface would look like the server broke. The answer feeds the pressed
 * chip, the filter count and the count line or band title, so the panel, the button's badge and the columns agree.
 */
export function failOpenProject<A extends string>(registered: readonly Pick<ProjectSummary, 'path'>[], project: string, all: A): string | A {
  return registered.some((p) => p.path === project) ? project : all;
}

/** The search box's needle: trimmed and lower-cased, so `titleMatches` compares like with like. An empty needle matches everything. */
export function titleNeedle(query: string): string {
  return query.trim().toLowerCase();
}

/** Whether an item's title carries `needle` (from `titleNeedle`), case-insensitively; every item matches the empty needle. */
export function titleMatches(item: Pick<BacklogItem, 'title'>, needle: string): boolean {
  return needle === '' || item.title.toLowerCase().includes(needle);
}

/**
 * The surface's warning lines: one `unreachable: <name> — no backlog/ at <path>` per registered project whose path has no `backlog/`, then the index's own
 * errors, in that order. Both surfaces report it: a registered path with no `backlog/` is a fact about the corpus rather than about a surface, and Archive
 * can be the section this app opens on (Settings' `landing`), so a reader who never visits the Board would otherwise never be told.
 */
export function surfaceWarnings(registered: readonly Pick<ProjectSummary, 'name' | 'path' | 'missing'>[], index: Pick<ItemsIndex, 'errors'> | null): string[] {
  const missing = registered.filter((p) => p.missing);
  return [...missing.map((p) => `unreachable: ${p.name} — no backlog/ at ${p.path}`), ...(index?.errors ?? [])];
}

/**
 * Why a card's dispatch control is disabled by something the card cannot read, or `null`: the run block, then a groom group that has not reached the item yet,
 * then another machine's groom that has not, then the sync-off one (#17). Each needs a payload the card does not hold — the run list, the groups, the
 * dashboards, the project list — and all DISABLE, so they ride one prop. The run block first, because a claimed item is the more specific reason and the one
 * whose fix is not a setting. It is the order the server refuses in (`AgentsService.itemLaunchBlock`), sync off apart, which it says before any queue.
 *
 * `queuedIn` is the LIVE groups (`liveGroups`, lib/groom-groups.ts) and required, so a surface that does not read them says so with an empty list.
 * `machineByHost` (`machineLabelByHost` over the dashboards view) is required for the same reason: a surface that reads no dashboards passes `() => null`, and
 * the sentence then names no machine.
 *
 * `starting` is required, never defaulted (bug-21, `.claude/rules/board.md`): a starting entry blocks what a run file blocks, on every surface.
 *
 * On Archive the run block's reachable case is narrow and real: a stale open item a run holds stays on the Board (bug-11), so what remains is an item
 * REJECTED while a run held it, which enters Archive by section rather than by staleness. Dropping the block there would let exactly that card dispatch from
 * Archive while its twin on the Board is blocked.
 */
export function itemRunBlock(
  item: BacklogItem,
  runs: OrchestratorRunsPayload['runs'],
  starting: OrchestratorRunsPayload['starting'],
  queuedIn: Parameters<typeof groomQueuedReason>[0],
  machineByHost: (host: string | undefined) => string | null,
  projects: readonly ProjectSummary[] | null
): string | null {
  return (
    runClaimBlock(item, runs, starting) ??
    groomQueuedReason(queuedIn, item) ??
    groomElsewhereReason(item, machineByHost(item.queuedGroom?.host)) ??
    itemSyncOff(item, projects)
  );
}
