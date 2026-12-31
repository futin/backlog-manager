import type { JiraIssue, JiraParentRef } from '../../../shared/types';
import { columnOf, compareKeys, sortForBoard } from './jira';

/**
 * jira-lanes.ts — the parent walk, the lanes it builds and the views, cells and folds the board draws them through. One module because the three
 * reference each other.
 *
 * Split out of `lib/jira.ts` (#696), whose file header holds the rules every `lib/jira*.ts` module keeps — above all, nothing reads a clock of
 * its own: `now` is a required parameter wherever an age is printed.
 */

// ── The parent walk ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The on-board parent → direct-children index the parent walk builds (parent-lanes spec §1.5), read by the issue modal's tree for whichever issue it shows
 * and by Detail's `childSessions`. `ReadonlyMap` where the spec writes `Map`: no reader may write it, and the type says so.
 */
export type JiraChildrenIndex = ReadonlyMap<string, readonly JiraIssue[]>;

/** Append `i` to `m`'s list at `k`, creating it — the sparse-map shape every index in this section has. */
const pushTo = (m: Map<string, JiraIssue[]>, k: string, i: JiraIssue): void => {
  const list = m.get(k);
  if (list === undefined) m.set(k, [i]);
  else list.push(i);
};

const sortedLists = (m: Map<string, JiraIssue[]>): Map<string, JiraIssue[]> => new Map([...m].map(([k, v]) => [k, sortForBoard(v)]));

/**
 * The ONE walk of the parent chain in the client, which `laneBoard` reads (parent-lanes spec §1.4, §1.5) — the lanes, the band count, the filters, the deck
 * and the modal tree all read its result, and none of them follows `parent.key` upward on its own, because two walks are two answers to "is this issue in
 * a cycle" the first time they disagree about an edge case.
 *
 * `topOf` maps every key to its topmost on-board ancestor: X itself when X has no parent, when its parent is not in this list (off the board: dropped by the
 * 14-day Done window, cut by the 500 cap, or never fetched — "on the board" means the loaded list, exactly), or when the walk up from X comes back to X;
 * otherwise `topOf(parent(X))`. Jira has no cycles, but this list is our own cache, and a malformed one must not hang the page: a cycle's members are each
 * their own top, and anything hanging off a cycle reaches the first cycle member its walk meets. Memoised per key, so the whole list costs one pass.
 *
 * `parentOf` is the parent link the walk KEEPS for every key: the issue's own `parent` — on the board or off it — except for a cycle member, whose link is
 * dropped (`null`, the same as no parent at all), so every reader that names a parent names one the lanes actually drew it under. `childrenOf` holds only
 * the kept edges whose parent is on the board, so it is acyclic by construction and the modal's tree recurses it with no guard of its own beyond the "each
 * key once" set it keeps for reparents. The input is the poller's cache copy and is never mutated.
 *
 * A key is a cycle member exactly when its parent is on the board and the walk still made it its own top: an issue with an on-board parent is otherwise
 * never its own top, because the walk only stops at a node with no on-board parent or at a loop.
 */
function walkParents(issues: readonly JiraIssue[]): {
  topOf: ReadonlyMap<string, string>;
  parentOf: ReadonlyMap<string, JiraParentRef | null>;
  childrenOf: JiraChildrenIndex;
} {
  const onBoard = new Map(issues.map((i) => [i.key, i] as const));
  const topOf = new Map<string, string>();

  for (const start of issues) {
    if (topOf.has(start.key)) continue;
    // Walk up recording the path, until a node whose top is already known, a node with no on-board parent (that node is the top), or a parent already
    // on this path (a cycle: the path from that parent's position to the end).
    const path: string[] = [];
    const at = new Map<string, number>();
    let x = start;
    let top: string;
    for (;;) {
      const known = topOf.get(x.key);
      if (known !== undefined) {
        top = known;
        break;
      }
      at.set(x.key, path.length);
      path.push(x.key);
      const parent = x.parent === null ? undefined : onBoard.get(x.parent.key);
      if (parent === undefined) {
        top = x.key;
        break;
      }
      const loop = at.get(parent.key);
      if (loop !== undefined) {
        for (const k of path.slice(loop)) topOf.set(k, k);
        top = path[loop];
        path.length = loop;
        break;
      }
      x = parent;
    }
    for (const k of path) topOf.set(k, top);
  }

  const parentOf = new Map<string, JiraParentRef | null>();
  const childrenOf = new Map<string, JiraIssue[]>();
  for (const i of issues) {
    const p = i.parent;
    const cycle = p !== null && onBoard.has(p.key) && (topOf.get(i.key) ?? i.key) === i.key;
    parentOf.set(i.key, cycle ? null : p);
    // An issue that is not its own top has an on-board parent by definition (a missing or off-board one would have made it its own top), and is no cycle
    // member.
    if (p !== null && (topOf.get(i.key) ?? i.key) !== i.key) pushTo(childrenOf, p.key, i);
  }
  return { topOf, parentOf, childrenOf: sortedLists(childrenOf) };
}

/** How far along the issues under a card are, by column — `columnOf`'s three buckets, so the bar can never disagree with the columns. */
export interface JiraProgress {
  done: number;
  doing: number;
  todo: number;
}

export function foldProgress(issues: readonly JiraIssue[]): JiraProgress {
  const p: JiraProgress = { done: 0, doing: 0, todo: 0 };
  for (const i of issues) p[columnOf(i)] += 1;
  return p;
}

/** One row of the issue modal's Children tree: the issue, and how deep it sits (0 for a direct child). */
export interface JiraTreeRow {
  issue: JiraIssue;
  depth: number;
}

/**
 * The issue modal's Children tree (grouped-board spec §6). Direct children are the detail read's `children`, fresh, in the order it gave them; under each,
 * its descendants from the board's `childrenOf` snapshot, depth-first in the index's own order — so the tree costs no Jira call beyond the one the modal
 * already makes. `childrenOf: null` (a modal opened with no board behind it) draws the direct children only.
 *
 * Each key is drawn once. The skip set starts as the modal's own key plus EVERY direct child's: seeding the direct children first is what lets an issue
 * reparented since the last poll land as the direct child the fresh read says it is, even when the stale branch that still holds it is drawn earlier;
 * seeding the modal's own key stops a stale snapshot drawing the open issue inside its own tree. A skipped key takes its whole branch with it. An issue the
 * card counted that the tree no longer reaches is simply absent — the tree is the fresher of the two. `progress` counts the rows as drawn.
 */
export function modalTree(
  selfKey: string,
  children: readonly JiraIssue[],
  childrenOf: JiraChildrenIndex | null
): { rows: JiraTreeRow[]; progress: JiraProgress } {
  const skip = new Set([selfKey, ...children.map((c) => c.key)]);
  const rows: JiraTreeRow[] = [];
  const descend = (key: string, depth: number): void => {
    for (const c of childrenOf?.get(key) ?? []) {
      if (skip.has(c.key)) continue;
      skip.add(c.key);
      rows.push({ issue: c, depth });
      descend(c.key, depth + 1);
    }
  };
  for (const c of children) {
    rows.push({ issue: c, depth: 0 });
    descend(c.key, 1);
  }
  return { rows, progress: foldProgress(rows.map((r) => r.issue)) };
}

// ── The lanes ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The `No parent` lane's key. Never a Jira key: a key always holds a `-`, so it cannot collide with a parent's. */
export const NO_PARENT_LANE = 'none';

/**
 * One lane of the Board (parent-lanes spec §1). `kind` is where its header comes from: `board`, an on-board header issue (`header`); `off`, a parent that
 * is not in the loaded list, drawn from the `stub` the freshest card under it carries; `none`, the one lane of parentless cards. `cards` are the lane's own,
 * in `sortForBoard` order; `lanes` the lanes nested in it (§1.3), in §3.5 order. `depth` is uncapped — the draw caps the indent, not the model.
 * `subtree` (§1.3) is every on-board issue under the header — its cards, its nested lanes' headers and their subtrees, in `sortForBoard` order — and is
 * what `settled` (§3.5) reads, so an In Progress story under an off-board epic keeps the epic's lane open.
 */
export interface JiraLane {
  key: string;
  kind: 'board' | 'off' | 'none';
  header: JiraIssue | null;
  stub: JiraParentRef | null;
  cards: readonly JiraIssue[];
  lanes: readonly JiraLane[];
  depth: number;
  subtree: readonly JiraIssue[];
  settled: boolean;
}

/**
 * The lane model: the root lanes in drawing order, the walk's `childrenOf` index for the same input (§1.5 — Detail's tree, `modalTree` and
 * `childSessions` read it), and every on-board key's KEPT parent (§1.4), which the crumb, the `↳` chip and the deck read instead of the raw field.
 */
export interface JiraLanes {
  lanes: readonly JiraLane[];
  childrenOf: JiraChildrenIndex;
  parentOf: ReadonlyMap<string, JiraParentRef | null>;
}

/**
 * The loaded list as lanes (parent-lanes spec §1, §3.5). Pure: no clock, no session — a live run never moves a lane (§3.5). The parent links read are the
 * ones `walkParents` keeps, so a cycle costs an oddly placed issue and never a hang or a missing card, and every key is drawn exactly once: a header issue
 * (the kept parent of something on the board — exactly `childrenOf`'s keys) heads its own lane and is a card nowhere, and every other issue is a card in
 * its kept parent's lane, or in `No parent`.
 *
 * An off-board parent gets a lane only when a CARD names it (§1.2): one whose only on-board children are headers would be a header nobody can act on over
 * nothing, so those headers stay root lanes and name their parent through `parentOf`. A header nests under its kept parent's lane whenever that lane
 * exists (§1.3); an off-board lane is always a root, since nothing on the board says what is above it. The kept edges are acyclic, so the recursion ends.
 */
export function laneBoard(issues: readonly JiraIssue[]): JiraLanes {
  const { parentOf, childrenOf } = walkParents(issues);
  const onBoard = new Map(issues.map((i) => [i.key, i] as const));
  const kept = (i: JiraIssue): JiraParentRef | null => parentOf.get(i.key) ?? null;

  const cardsOf = new Map<string, JiraIssue[]>();
  const offBoard = new Set<string>();
  for (const i of issues) {
    if (childrenOf.has(i.key)) continue;
    const p = kept(i);
    if (p !== null && !onBoard.has(p.key)) offBoard.add(p.key);
    pushTo(cardsOf, p === null ? NO_PARENT_LANE : p.key, i);
  }

  const nestedIn = new Map<string, JiraIssue[]>();
  const roots: string[] = [];
  for (const key of childrenOf.keys()) {
    const header = onBoard.get(key);
    if (header === undefined) continue; // childrenOf's keys are on-board parents; this only satisfies the type
    const p = kept(header);
    if (p !== null && (childrenOf.has(p.key) || offBoard.has(p.key))) pushTo(nestedIn, p.key, header);
    else roots.push(key);
  }
  roots.push(...offBoard);
  if (cardsOf.has(NO_PARENT_LANE)) roots.push(NO_PARENT_LANE);

  const isDone = (i: JiraIssue): boolean => columnOf(i) === 'done';
  const build = (key: string, depth: number): JiraLane => {
    const kind: JiraLane['kind'] = key === NO_PARENT_LANE ? 'none' : onBoard.has(key) ? 'board' : 'off';
    const header = kind === 'board' ? (onBoard.get(key) ?? null) : null;
    const cards = sortForBoard(cardsOf.get(key) ?? []);
    const lanes = sortLanes((nestedIn.get(key) ?? []).map((h) => build(h.key, depth + 1)));
    // Every off-board lane exists because a card names it, so `cards[0]` — the freshest, by `sortForBoard` — is there to read the stub from.
    const stub = kind === 'off' && cards.length > 0 ? kept(cards[0]) : null;
    const subtree = sortForBoard([...cards, ...lanes.flatMap((l) => (l.header === null ? l.subtree : [l.header, ...l.subtree]))]);
    const counted = header === null ? subtree : [header, ...subtree];
    return {
      key,
      kind,
      header,
      stub,
      cards,
      lanes,
      depth,
      subtree,
      settled: counted.every(isDone)
    };
  };

  return { lanes: sortLanes(roots.map((k) => build(k, 0))), childrenOf, parentOf };
}

/**
 * §3.5's order, for root lanes and for siblings nested in one lane alike: open before settled; within a group the `No parent` lane last, then the lane key
 * by the comparator a card tie uses. Returns a new array.
 *
 * No recency term (2026-12-03). Lanes used to rank by the newest `updated` across header and subtree, so moving any card — a sub-task to In Progress — re-stamped
 * its lane and lifted it to the top of the page: the person scrolled far down to act on a lane lost it the moment they acted. The key never changes under an
 * edit, so a lane moves only when its whole subtree settles or reopens. Cards inside a cell keep `sortForBoard`'s newest-first order: a moved card lands at
 * the top of its new cell, which is where the eye goes after the move.
 */
const sortLanes = (lanes: readonly JiraLane[]): JiraLane[] =>
  [...lanes].sort(
    (a, b) => Number(a.settled) - Number(b.settled) || Number(a.kind === 'none') - Number(b.kind === 'none') || compareKeys(a.key, b.key)
  );

// ── Lane views, cells and folds ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * One lane as drawn under the filters (parent-lanes spec §6.2). Matching is per issue and nothing rolls up: `cards` are the lane's own cards that match,
 * `count` and `progress` are read off the matching issues of the lane's `subtree` — nested headers included, this lane's own header not, since the header is
 * what the lane is about and not something under it — so the number and the bar beside it always agree. `headerMatches` is false for an off-board and a
 * `No parent` lane, which have no header issue.
 */
export interface JiraLaneView {
  lane: JiraLane;
  headerMatches: boolean;
  cards: readonly JiraIssue[];
  lanes: readonly JiraLaneView[];
  count: number;
  progress: JiraProgress;
}

/**
 * The lanes a filter leaves (§6.2): a lane is drawn when any issue in its subtree matches or its own on-board header does. A nested header sits in its
 * parent lane's subtree, so a drawn nested lane always has its ancestors drawn above it. Pure, never mutates a lane, and keeps the lanes' own order.
 */
export function laneViews(board: JiraLanes, matches: (issue: JiraIssue) => boolean): JiraLaneView[] {
  const view = (lane: JiraLane): JiraLaneView | null => {
    const headerMatches = lane.header !== null && matches(lane.header);
    const hits = lane.subtree.filter(matches);
    if (hits.length === 0 && !headerMatches) return null;
    return {
      lane,
      headerMatches,
      cards: lane.cards.filter(matches),
      lanes: lane.lanes.map(view).filter((v): v is JiraLaneView => v !== null),
      count: hits.length,
      progress: foldProgress(hits)
    };
  };
  return board.lanes.map(view).filter((v): v is JiraLaneView => v !== null);
}

/** Lanes with a parent behind them — every kind but `No parent`, at every depth, unfiltered (the `M parents` count, §3.1). */
export function laneParents(board: JiraLanes): number {
  const walk = (lanes: readonly JiraLane[]): number => lanes.reduce((n, l) => n + (l.kind === 'none' ? 0 : 1) + walk(l.lanes), 0);
  return walk(board.lanes);
}

/**
 * The same count over the lanes a filter leaves (`laneViews`): every drawn lane but `No parent`, at every depth — the Board band's `M parents`, so the band
 * counts the parents the page is drawing under its filters. With nothing filtered it equals `laneParents`, since every lane with an issue is drawn.
 */
export function viewParents(views: readonly JiraLaneView[]): number {
  return views.reduce((n, v) => n + (v.lane.kind === 'none' ? 0 : 1) + viewParents(v.lanes), 0);
}

/** A cell shows this many cards before its `+ N more` chip (§3.3); one constant where the shelves had three. */
export const LANE_CELL_LIMIT = 5;

/** How many nesting steps the draw indents; the model's `depth` is uncapped (§1.3). */
export const LANE_INDENT_CAP = 3;

/**
 * A cell's cut (§3.3): the first `LANE_CELL_LIMIT` cards, plus any card past them with a live session — the cut may hide finished and waiting work, never
 * running work, and exempting a card reorders nothing. `open` shows all. `hidden` is the cards actually left out, so no chip when it is 0.
 */
export function laneCell(cards: readonly JiraIssue[], isLive: (key: string) => boolean, open: boolean): { shown: JiraIssue[]; hidden: number } {
  if (open) return { shown: [...cards], hidden: 0 };
  const shown = cards.filter((c, i) => i < LANE_CELL_LIMIT || isLive(c.key));
  return { shown, hidden: cards.length - shown.length };
}

/** The per-browser key holding every board's lane folds — ONE key, since `usePersistedState` reads storage once on mount (§3.6). */
export const JIRA_LANE_FOLDS_KEY = 'backlog-manager.jira-lane-folds';

export type LaneFold = 'open' | 'closed';
/** Lane key → the person's override; a lane absent here follows its default (`!settled`). */
export type LaneOverrides = Readonly<Record<string, LaneFold>>;
/** Board id → that board's overrides. */
export type JiraLaneFolds = Readonly<Record<string, LaneOverrides>>;

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * A stored value as lane folds. Takes `unknown` like `clampJiraPanelFilters`: anything but an object of board entries reads as none, a bad board entry
 * drops alone and a bad lane value drops alone. Both levels are keyed by ids a person or Jira chose, so the maps are prototype-less: a board named
 * `__proto__` or `constructor` is then an ordinary own entry that survives a JSON round trip, and `Object.prototype` is never written.
 */
export function clampLaneFolds(v: unknown): JiraLaneFolds {
  const out: Record<string, LaneOverrides> = Object.create(null);
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [id, entry] of Object.entries(v)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const lanes: Record<string, LaneFold> = Object.create(null);
    for (const [key, fold] of Object.entries(entry)) if (fold === 'open' || fold === 'closed') lanes[key] = fold;
    out[id] = lanes;
  }
  return out;
}

/** One board's overrides — an own-property read, so `constructor` or `toString` is never mistaken for a stored board. `{}` when absent. */
export function laneOverrides(folds: JiraLaneFolds, boardId: string): LaneOverrides {
  return hasOwn(folds, boardId) ? folds[boardId] : {};
}

/**
 * Whether a lane is open: the person's override when it has one, else the default — open lanes start open, settled lanes folded (§3.6), so finished work
 * costs one line.
 */
export function laneOpen(lane: JiraLane, overrides: LaneOverrides): boolean {
  return hasOwn(overrides, lane.key) ? overrides[lane.key] === 'open' : !lane.settled;
}

/**
 * The folds with one lane toggled. The board's entry is pruned against every lane key in `board` at any depth — the caller hands the UNFILTERED lanes of a
 * loaded list, since a filtered view or a list still loading would wipe overrides for lanes that are merely not shown (§3.6). A toggle is stored even when
 * it equals the default: the lane was touched. Other boards and the input are left alone.
 */
export function setLaneFold(folds: JiraLaneFolds, boardId: string, board: JiraLanes, laneKey: string, open: boolean): JiraLaneFolds {
  const live = new Set<string>();
  const collect = (lanes: readonly JiraLane[]): void => {
    for (const l of lanes) {
      live.add(l.key);
      collect(l.lanes);
    }
  };
  collect(board.lanes);
  const prior = laneOverrides(folds, boardId);
  const next: Record<string, LaneFold> = Object.create(null);
  for (const k of Object.keys(prior)) if (live.has(k)) next[k] = prior[k];
  next[laneKey] = open ? 'open' : 'closed';
  const out: Record<string, LaneOverrides> = Object.create(null);
  for (const id of Object.keys(folds)) out[id] = folds[id];
  out[boardId] = next;
  return out;
}
