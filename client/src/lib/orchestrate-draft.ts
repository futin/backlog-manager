import { deriveAction, holdBlock, type AgentAction } from '../../../shared/agent';
import type {
  BacklogItem,
  MergeMode,
  PermissionMode,
  Points,
  ProjectSummary,
  QuestionMode,
  ReviewConfig,
  StartOrchestrateRequest,
  UncommittedItems
} from '../../../shared/types';
import { modelEffortFlags, reviewOverride } from './agents';
import { progressBlock } from './item-progress';

/**
 * orchestrate-draft.ts — the Orchestrate sheet's derivations, pure (#306). Every value here used to be computed inline in `OrchestrateSheet`'s render body;
 * they moved out whole, comments with them, so each can be unit-tested without jsdom (`test/orchestrator/orchestrate-draft.test.ts`) — the board's "every derivation has
 * one home in `lib/`" rule. `hooks/useOrchestrateDraft.ts` holds the state these read and calls them every render; nothing here is memoised, and nothing
 * here may be, for the reason each derivation's own comment gives: the inputs are props BoardView re-polls, and a stored answer is a stale one.
 */

/** One previewed row: the item and the action its card's dispatch button would take. */
export interface QueueRow {
  item: BacklogItem;
  action: AgentAction;
}

/**
 * The queue preview — deliberately client-side and deliberately only an
 * approximation, per brief context point 6: there is no server endpoint
 * that runs the orchestrator's real gate against a whole project (adding
 * one would mean either shelling out to orchestrate.mjs on every sheet
 * open, or reimplementing its gate a second time in TypeScript — both
 * rejected), and the tool's own gate remains the only authority. That gate
 * (gateItem/gateTask/gateBug in orchestrate.mjs) inspects PROSE inside a
 * `## Plan`/`## Fix` section — a lone "TBD" earns `needs-answers` rather
 * than `ungroomed`, for instance — which is content this `BacklogItem`
 * shape never carries at all; the only signal the board already has is
 * exactly the one `deriveAction` (shared/agent.ts) already turns into
 * every card's own dispatch button — the same `groomed` flag DispatchButton
 * reads. So this preview reuses that identical derivation rather than
 * inventing a second, looser notion of "ready", and the note rendered
 * alongside it says outright that the real run may disagree once it
 * actually re-gates each item.
 *
 * The section filter is NOT part of that approximation, and is why
 * `deriveAction` alone is not the whole predicate here. `deriveAction`
 * answers "what would this card's dispatch button do", and for an idea or a
 * refactor the honest answer is `'groom'` (shared/agent.ts) — but an
 * orchestrate run's queue is bugs and tasks and nothing else, by
 * construction: `GATE_SECTIONS = { bugs, tasks }` in orchestrate.mjs, which
 * mirrors backlog-execute's own "never touches ideas, refactors or
 * out-of-scope". So a preview built on `deriveAction` alone listed rows the
 * run can never look at — a project with a dozen ideas showed a dozen of
 * them — and the sheet's disclaimer does not cover that: it promises the
 * run may re-gate an item to a different VERDICT, not that whole sections
 * are out of scope. This is the last screen before a multi-hour unattended
 * operation, so it lists what the run will actually consider and nothing
 * else.
 *
 * An ungroomed bug or task is left out for the same reason: a run does nothing with one but report it, and the sheet's Groom side, one click away, is where it
 * is listed and worked (`groomRows`, lib/groom-draft.ts). It is not counted as hidden either, since it is not missing, only on the other side. The request
 * does not change: an untouched sheet still sends no ids, so an item groomed before its turn joins the run.
 */
export function orchestrateQueue(items: BacklogItem[]): QueueRow[] {
  return items
    .filter((item) => item.status === 'open' && (item.section === 'bugs' || item.section === 'tasks'))
    .map((item) => ({ item, action: deriveAction(item) }))
    .filter((row): row is QueueRow => row.action === 'execute');
}

export interface ProgressSplit {
  /** The rows the sheet offers. */
  free: QueueRow[];
  inProgress: QueueRow[];
}

/**
 * The groomed rows, split by whether a session is already grooming (again) or executing the item.
 *
 * The rule is the card's own (`progressBlock`), so the sheet cannot offer an item whose card refuses to start it. A row in progress is left out rather than
 * greyed out, because this is a list made for picking, and it is counted (`hiddenText`) so a shorter list explains itself. The run asks the same question
 * again through its own copy of the rule (`progressBlock` in orchestrate.mjs): an untouched sheet sends no ids, so without that check the item would come
 * straight back in.
 */
export function splitInProgress(rows: QueueRow[], now: number): ProgressSplit {
  const held = (row: QueueRow): boolean => progressBlock(row.item, now) !== null;
  return { free: rows.filter((row) => !held(row)), inProgress: rows.filter(held) };
}

export interface HoldSplit {
  /** The rows a run can take. */
  queue: QueueRow[];
  /** The rows a run stopped for a person, and refuses until somebody clears the hold. */
  held: QueueRow[];
}

/**
 * The rows nobody is working on, split by whether an earlier run stopped the item for a person.
 *
 * The rule is the card's own (`holdBlock`), as `splitInProgress`'s is. Unlike a row in progress, a held one stays on screen, because it waits for the reader
 * and leaving it out would say nothing about why. It is only not part of `queue`, so no count, total or limit has to know about it.
 */
export function splitHeld(rows: QueueRow[]): HoldSplit {
  const held = (row: QueueRow): boolean => holdBlock(row.item) !== null;
  return { queue: rows.filter((row) => !held(row)), held: rows.filter(held) };
}

/** One item's points in words: the row's accessible name and the summary's total. `undefined` is an item nobody scored, which is never 0. */
export function pointsText(points: number | undefined): string {
  return points === undefined ? 'not scored' : points === 1 ? '1 point' : `${points} points`;
}

/**
 * Whether an item fits a points limit, the limit itself included; `null` is "any" and lets everything through.
 *
 * An item nobody scored fits no limit, `13` included: whoever set one asked for items of at most N points, and nothing says this is one. One home because the
 * Orchestrate sheet (`splitByPoints`) and the Board's `Max points` filter ask the same question, and must not come to answer it differently.
 */
export function withinPoints(item: BacklogItem, max: Points | null): boolean {
  return max === null || (item.points !== undefined && item.points <= max);
}

export interface PointsSplit {
  /** The rows the sheet shows, and the only ones the run can get. */
  visible: QueueRow[];
  above: number;
  unscored: number;
}

/**
 * The queue under a `max points` limit, by `withinPoints`; `null` is "any" and hides nothing.
 *
 * A row nobody scored is hidden by every limit. The two reasons a row is hidden are counted apart because they call for different
 * acts — raise the limit, or score the item.
 *
 * The score filtered on is the working copy's (`BacklogItem.points`), while a run records the one committed on its base, so an uncommitted score filters here
 * and is not the one the run writes.
 */
export function splitByPoints(queue: QueueRow[], max: Points | null): PointsSplit {
  if (max === null) return { visible: queue, above: 0, unscored: 0 };
  const visible = queue.filter(({ item }) => withinPoints(item, max));
  const unscored = queue.filter(({ item }) => item.points === undefined).length;
  return { visible, above: queue.length - visible.length - unscored, unscored };
}

/**
 * What follows "2 of 3 selected": the ticked rows' total, left out when none of them is scored. Under "any" the ticked rows without a score are counted
 * too, since the total is then smaller than the run; under a limit no such row can be ticked and visible, so there is nothing to say.
 */
export function pointsSummary(ticked: QueueRow[], max: Points | null): string {
  const scores = ticked.flatMap(({ item }) => (item.points === undefined ? [] : [item.points as number]));
  const unscored = ticked.length - scores.length;
  const total = scores.length > 0 ? ` · ${pointsText(scores.reduce((sum, n) => sum + n, 0))}` : '';
  return `${total}${max === null && unscored > 0 ? ` · ${unscored} not scored` : ''}`;
}

/**
 * The line that says rows are hidden, and why; `null` when none is. A zero part is left out. Items in progress come first and need no limit to be hidden;
 * `above` and `unscored` are counted over the rows that are left, so no row is counted twice.
 */
export function hiddenText(inProgress: number, above: number, unscored: number, max: Points | null): string | null {
  const parts = [
    ...(inProgress > 0 ? [`${inProgress} in progress`] : []),
    ...(above > 0 ? [`${above} above ${max}`] : []),
    ...(unscored > 0 ? [`${unscored} not scored`] : [])
  ];
  return parts.length === 0 ? null : `${inProgress + above + unscored} hidden: ${parts.join(', ')}`;
}

/** The refusal when there is nothing groomed at all. The Items step draws whichever sentence an empty list has as its empty state. */
export const NOTHING_GROOMED = 'nothing groomed and open in this project';

/** The refusal when the queue is empty only because sessions hold everything in it. */
export const ALL_IN_PROGRESS = 'every groomed bug and task here is already being worked on.';

/** The refusal when every item a run could take is on hold. The Items step draws it under the held rows, which each say the same of themselves. */
export const ALL_ON_HOLD = 'every item in this queue is on hold. Clear a hold first.';

/**
 * Why this selection cannot start, or `null` when it can.
 *
 * An EMPTY QUEUE is always a refusal, and speaks before the limit does, since raising the limit would show nothing. It was once let through under "any", on
 * the ground that the preview is not the run's own gate; but a run started over an empty list spends a session to report that there was nothing to do, and an
 * item the list is behind on arrives with the next poll. The sentence is the reason it is empty: items on hold first, because a hold is the one of these the
 * reader can lift, then items in progress, then nothing groomed. Ungroomed items are in none of these counts, so the first two never speak about them.
 *
 * Under a limit a queue that is merely all hidden is one too: the request always carries ids then (`buildStartRequest`), the server refuses an empty list,
 * and leaving the list out instead would drain everything, above the limit included.
 */
export function selectionRefusal(
  queueLength: number,
  visibleLength: number,
  tickedLength: number,
  max: Points | null,
  inProgress: number,
  held: number
): string | null {
  if (queueLength === 0) return held > 0 ? ALL_ON_HOLD : inProgress > 0 ? ALL_IN_PROGRESS : NOTHING_GROOMED;
  if (max !== null) {
    if (visibleLength === 0) return `nothing in this queue is scored ${max} or below. Raise the limit, or pick any.`;
    return tickedLength === 0 ? 'pick at least one item.' : null;
  }
  return tickedLength === 0 ? 'pick at least one item, or select all to drain the queue.' : null;
}

export interface Selection {
  selectedIds: string[];
  narrowed: boolean;
  isSelected: (id: string) => boolean;
}

/**
 * The selection, resolved against the queue as it stands right now — the VISIBLE queue, so under a points limit a hidden row is neither selected nor what
 * makes the selection narrowed, whatever its tick says.
 *
 * Everything below is derived rather than stored, which is what keeps
 * `selected` from drifting out of step with `queue`: an id that has left
 * the queue since it was ticked simply stops appearing here, so a stale
 * id can never reach the request.
 *
 * `narrowed` is the strict-subset test the whole request shape turns on,
 * and it is deliberately a comparison against the queue rather than a
 * "has the user touched anything" flag. Select-none followed by
 * select-all lands back on the full queue, and must therefore land back
 * on the full-queue REQUEST — a touched-flag would send an explicit list
 * there and quietly reintroduce the snapshot problem `selected`'s own
 * comment (hooks/useOrchestrateDraft.ts) describes.
 *
 * `narrowed` is no longer the whole request condition, though — `buildStartRequest`
 * below sends `ids` for `narrowed || order !== null || limited` (§7.3). A hand order
 * forces an explicit list even when nothing is deselected, which
 * reintroduces exactly the snapshot this test was built to avoid: an item
 * groomed between opening the sheet and pressing Start will not be in the
 * run. That is unavoidable rather than an oversight — choosing an order IS
 * choosing a membership, since there is no way to say "these three, in
 * this sequence, plus anything else that shows up" — so the cost is paid
 * deliberately and step 2 states it on screen rather than leaving it to be
 * discovered afterwards. The reset control is what gives it back.
 *
 * `leftOutIds` are the rows no run can take now: in progress, or on hold. They are never selected, but an unticked one still narrows: once it leaves the
 * queue every row that remains may be ticked, and without this the request would drop its `ids`, become the whole queue, and run the unticked item if it
 * were released, or its hold cleared, before its turn.
 */
export function resolveSelection(queueIds: string[], selected: Set<string> | null, leftOutIds: string[]): Selection {
  const isSelected = (id: string): boolean => selected === null || selected.has(id);
  const selectedIds = queueIds.filter(isSelected);
  const narrowed = selectedIds.length < queueIds.length || !leftOutIds.every(isSelected);
  return { selectedIds, narrowed, isSelected };
}

/**
 * The selection in the order it will actually run, resolved against the
 * live selection on every render — the same discipline `selectedIds`
 * itself uses one derivation up, and for the same reason: `order` is a
 * list of ids somebody arranged at some past moment, and a stored
 * RESOLVED list would let an id that has since left the queue reach the
 * request.
 *
 * The two halves are the whole reconciliation rule (§7.2). Ids still
 * selected keep their arranged position; ids that were not in `order` at
 * all — freshly groomed while the sheet sat open, or unticked and ticked
 * again — append at the end, which is the only position that cannot claim
 * a preference nobody expressed. An id that vanishes just fails the
 * filter.
 */
export function arrangeOrder(order: string[] | null, selectedIds: string[]): string[] {
  return order === null ? selectedIds : [...order.filter((id) => selectedIds.includes(id)), ...selectedIds.filter((id) => !order.includes(id))];
}

/** `arranged` with the row at `index` moved by `delta` — a new list, the input untouched. The hook's `move` writes the result back as `order`. */
export function moveRow(arranged: string[], index: number, delta: number): string[] {
  const next = [...arranged];
  const [row] = next.splice(index, 1);
  next.splice(index + delta, 0, row);
  return next;
}

/** `setSelected`'s updater for one row's checkbox. */
export function toggleSelected(prev: Set<string> | null, queueIds: string[], id: string): Set<string> {
  // `prev ?? queueIds` is where "the whole queue" becomes an explicit set:
  // the first tick has to start from everything, because that is what the
  // sheet has been showing since it opened.
  const next = new Set(prev ?? queueIds);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/**
 * `setSelected`'s updater for `deselect uncommitted`.
 *
 * `prev ?? queueIds` is `toggle`'s own first step, for its own reason: "the
 * whole queue" has to become an explicit set before anything can be removed
 * from it, because that is what the sheet has been showing since it opened.
 */
export function withoutIds(prev: Set<string> | null, queueIds: string[], ids: string[]): Set<string> {
  const next = new Set(prev ?? queueIds);
  for (const id of ids) next.delete(id);
  return next;
}

/**
 * `setSelected`'s updater for `select all`: the visible rows join the ticked set, and a hidden row keeps the tick it had.
 *
 * It collapses to `null` once the whole queue is ticked, because `null` is the only value that means "the whole queue" to the request (`selected`'s own
 * comment, hooks/useOrchestrateDraft.ts) — so with nothing hidden this always answers `null`, which is all `select all` ever did before the limit existed.
 */
export function selectVisible(prev: Set<string> | null, queueIds: string[], visibleIds: string[]): Set<string> | null {
  if (prev === null) return null;
  const next = new Set([...prev, ...visibleIds]);
  return queueIds.every((id) => next.has(id)) ? null : next;
}

export type Fate = 'absent' | 'stale';

export interface UncommittedFates {
  uncommittedIds: string[];
  absentCount: number;
  staleCount: number;
  fateOf: (path: string) => Fate | null;
}

/**
 * The rows whose file on disk is not the file a board-started run will read
 * (task-32) — never "the rows it cannot see", since a row present at `main`
 * and edited since is one the run finds, gates and executes, just not from
 * these bytes. What follows from that is the note's business, and it splits
 * it; this derivation only decides membership.
 *
 * `known` gates the whole derivation rather than being a decorative field:
 * `{ paths: [], absent: [], known: false }` means the server could not make the read at
 * all — no git, the project is not the repo toplevel, no `main` ref — and an
 * absent answer must never render as "nothing is uncommitted", since the
 * chip below is a statement of fact about someone's repository. An empty set
 * is therefore the answer to both "nothing to flag" and "no idea", which is
 * exactly right: neither one flags anything.
 *
 * Matched on `item.path`, never on an id parsed out of a filename. The
 * server's `id` comes from frontmatter while its path comes from the
 * directory walk, so deriving one from the other would be a SECOND identity
 * rule for the two sides to drift apart on — and the server already builds
 * these strings with the same construction `scanProject` uses for
 * `BacklogItem.path`, so a plain `Set.has` compares equal with no realpath
 * on either side.
 *
 * Ids, not paths, come out the far end: the selection, the order and the
 * request all speak in ids (see `selected` in hooks/useOrchestrateDraft.ts), and `deselectUncommitted`
 * there has to hand `setSelected` the same currency `toggle` does.
 *
 * Each flagged row's FATE (#235) comes from the server's `absent`, gated on
 * `known` the same way: `absent` when its path is in both sets — `main` does
 * not hold it, so the run skips it — and `stale` when it is flagged and not
 * absent — `main` holds older bytes, which the run gates and executes. An
 * `absent` entry that is not also in `paths` is ignored, because membership
 * stays decided by `paths` alone. The two counts are taken over the same
 * queued rows `uncommittedIds` is, so they always sum to its length.
 */
export function uncommittedFates(queue: QueueRow[], uncommitted: UncommittedItems | null): UncommittedFates {
  const uncommittedPaths = new Set(uncommitted?.known === true ? uncommitted.paths : []);
  const absentPaths = new Set(uncommitted?.known === true ? uncommitted.absent : []);
  const fateOf = (path: string): Fate | null => (uncommittedPaths.has(path) ? (absentPaths.has(path) ? 'absent' : 'stale') : null);
  const uncommittedIds = queue.filter(({ item }) => uncommittedPaths.has(item.path)).map(({ item }) => item.id);
  const absentCount = queue.filter(({ item }) => fateOf(item.path) === 'absent').length;
  const staleCount = uncommittedIds.length - absentCount;
  return { uncommittedIds, absentCount, staleCount, fateOf };
}

/**
 * The base picker's options. `['main']` until the fetch lands, and `['main']`
 * forever if it never does — `fetched` is the branches read's `useFetched` answer (hooks/useOrchestrateDraft.ts), and anything but `ok` is that case.
 *
 * `'main'` is unioned in rather than assumed present, because a repository
 * whose trunk is named something else has no `main` branch at all — the
 * picker still has to offer the value the run will default to, and the
 * server still refuses it if it does not exist, which is the honest answer.
 */
export function branchOptions(fetched: { status: string; value: string[] | null }): string[] {
  return fetched.status === 'ok' ? (fetched.value!.includes('main') ? fetched.value! : ['main', ...fetched.value!]) : ['main'];
}

/**
 * `pr` opens a pull request through the tracker, so only a project whose source is `github` can run it; the server refuses it for any other with a 400,
 * and this is the same rule one step earlier, as a picker that does not list it (spec §5). Settings cannot do the same, being pre-project — which is why a
 * stored `pr` default has to be survivable here: it is read through `mergeMode` (this function's answer), not `pickedMergeMode`, and falls back to `merge`,
 * the posture an out-of-range stored value already gets (`clampSettings`). Derived in render rather than written back into state, so a project list that
 * refreshes under an open sheet cannot leave a `pr` pick standing on a source that no longer offers it.
 */
export function prOffered(source: ProjectSummary['source']): boolean {
  return source === 'github';
}

/**
 * The merge mode a launch actually sends, derived from the person's pick and never written back over it.
 *
 * A remote machine takes PR only (the server's 400 `merge mode must be pr on <label>`), so the mode is DERIVED from the pick the way the source rule above
 * derives it: the person's own choice stays in `pickedMergeMode` and comes back untouched on a switch to home (Review Focus 5).
 */
export function effectiveMergeMode(picked: MergeMode, source: ProjectSummary['source'], prOnly: boolean): MergeMode {
  return prOnly ? 'pr' : picked === 'pr' && !prOffered(source) ? 'merge' : picked;
}

export interface StartInputs {
  project: string;
  model: string;
  effort: string;
  mergeMode: MergeMode;
  /** `RunOnState.request` — `{ machine }` for any pick but Home (a remote, or a second entry of this machine), `{}` on Home. */
  machine: { machine?: string };
  /** `RunOnState.remote`: another machine, never a second entry of this one, whose runs read this machine's settings. */
  remote: boolean;
  questionMode: QuestionMode;
  fixLoopLimit: number;
  base: string;
  narrowed: boolean;
  /** Whether a `max points` limit is set. */
  limited: boolean;
  order: string[] | null;
  arranged: string[];
  mode: PermissionMode;
  /** The saved reviewer config the sheet's pick was seeded from (`useReviewPick`), `null` until the read lands or when it failed. */
  reviewSeed: ReviewConfig | null;
  /** The sheet's Reviewer pick; sent as `review` when it differs from `reviewSeed`, and always to another machine (`reviewOverride`). */
  review: ReviewConfig | null;
}

/** The body `start` (hooks/useOrchestrateDraft.ts) posts to `POST /api/agents/orchestrate`. */
export function buildStartRequest(input: StartInputs): StartOrchestrateRequest {
  const { project, model, effort, mergeMode, machine, remote, questionMode, fixLoopLimit, base, narrowed, limited, order, arranged, mode, reviewSeed, review } = input;
  return {
    project,
    // Absent-not-empty, the convention every launch sheet shares — see `modelEffortFlags`.
    ...modelEffortFlags(model, effort),
    // Unlike model/effort above and ids below, this is NEVER wrapped in a
    // conditional spread — see `mergeMode`'s own state comment (hooks/useOrchestrateDraft.ts). It is the
    // sheet's explicit answer to "what should this run do", sent even
    // when it equals the untouched Settings default, because inferring it
    // server-side from an absent field would put that one decision in two
    // places (design §2.2).
    mergeMode,
    // Only a remote pick names its machine; home sends no key at all, so a home-only board's body is byte-identical to what it was before the picker
    // existed (Review Focus 1).
    ...machine,
    // Unconditional for exactly `mergeMode`'s reason, restated in this
    // field's terms: absent means `park` server-side, so an omitted field
    // would resolve to the same value the untouched sheet is showing — but
    // that value is written verbatim into `run.json` and read out of the
    // archive months later, and "the runner was told to park" is a
    // different claim from "nobody said". The sheet always knows which of
    // the two it is, so it always says.
    questionMode,
    // Unconditional for `questionMode`'s reason: the figure ends up in `run.json`, where "the run was told 2" and "nobody said" are different facts.
    fixLoopLimit,
    // Unconditional for the same reason as its three neighbours above, with
    // one extra consequence of its own: which branch a run wrote to is not
    // recoverable from anything afterwards, so a launch that stayed silent
    // about it would leave the archive unable to answer where that work
    // landed. `'main'` is sent explicitly and the server appends no flag
    // for it, so the prompt is byte-identical to a pre-task-44 one.
    base,
    // Reviewer coverage task 11: the reviewer override — never `review: null`, which the server answers with a 400 (ruling R11). Absent for an untouched pick
    // on Home alone, where the run's review reads the same review.json the pick was seeded from; another machine reads its own, so there it is always sent.
    ...reviewOverride(reviewSeed, review, remote),
    // The same absent-not-empty convention, for the field it matters most
    // on: `ids` rides along ONLY for a strict subset. A full list would be
    // a different instruction from no list at all (see `selected` in hooks/useOrchestrateDraft.ts and
    // `narrowed` above), and an EMPTY list is refused outright by the
    // server — `parseIdsArg` in orchestrate.mjs keeps "no flag" and "an
    // explicit empty selection" apart precisely so that `--ids ''` cannot
    // silently mean "everything", and `selectionRefusal` above is what stops
    // this sheet from ever posing that question.
    //
    // `|| order !== null` is task-20's one wire-visible change, and
    // `narrowed`'s own comment above carries the reasoning: an order is a
    // membership decision, so a run that was arranged sends its list even
    // when nothing was deselected. `arranged` rather than `selectedIds`
    // because the two are the same list in a different sequence, and the
    // sequence is the point — `resolveIds` and `buildGatedQueue` both run
    // `--ids` in the order given, which is why this step needed no server,
    // tool or wire change at all.
    //
    // `|| limited`: a points limit sends its list even when every row passes it. Left out, the request would be the whole queue, and an item groomed a
    // minute later could join the run above the limit the person set.
    ...(narrowed || order !== null || limited ? { ids: arranged } : {}),
    permissionMode: mode
  };
}
