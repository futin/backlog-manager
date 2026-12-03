import { DELIVERY_FILTER_LABELS, type DeliveryFilter } from './delivery';
import type { Settings } from './settings';
import { errorOf, sendJson } from './http';
import { elapsedSince, formatCreated } from './item-age';
import { countdownReading, pollAge, pollProgress, polledPhrase, type PollReading } from './tracker';
import { serviceTone } from './service-status';
import type { StateTone } from './tones';
import { runBlockPhrase, runYields } from '../../../shared/jira-sessions';
import { DEFAULT_NAME_PATTERN, branchCarriesKey, branchNameProblem, renderBranchPattern, shellQuote, slugOf } from '../../../shared/jira-branch';
import { JIRA_BOARD_CAP, JIRA_PROMPT_MAX, SYNC_INTERVALS, jiraActionParam } from '../../../shared/types';
import type {
  ReviewHalf,
  JiraAccess,
  JiraAction,
  JiraBoard,
  JiraBoardFailure,
  JiraBoardIssuesPayload,
  JiraBoardStatus,
  JiraBoardStatusesPayload,
  JiraBranchChoice,
  JiraDispatchRequest,
  JiraDispatchResult,
  JiraIssue,
  JiraIssueDetail,
  JiraIssueStatus,
  JiraLink,
  JiraLiveSession,
  JiraParentRef,
  JiraProjectRef,
  JiraRefBranch,
  JiraRepoDefaults,
  JiraRepoDefaultsWriteResult,
  JiraRepoRefs,
  JiraSkill,
  ReviewSkillMr,
  JiraStatusCategory,
  JiraSessionsPayload,
  JiraStatusPayload,
  JiraIssueTransitions,
  JiraTransition,
  JiraWorktree,
  JiraWorktreesPayload,
  PermissionMode,
  Unchecked
} from '../../../shared/types';

/**
 * jira.ts — what the client says about Jira (Jira phase 2, spec §6). The one home of every derivation the Jira board, its modal, Setup and the rail chip
 * print, like `lib/tracker.ts` is for GitHub: five surfaces describing one board five ways on one screen is what this file exists to prevent.
 *
 * Nothing here reads a clock of its own. `now` is a REQUIRED parameter wherever an age is printed, with no `Date.now()` default — `tracker.ts`'s rule and
 * its reason: a default is how the next call site reads its own clock without noticing, and then one surface ages two readings against two instants.
 * Every poll or check age goes through `pollAge`, so a Jira poll reads `12 s` and `4m` exactly as a GitHub one does (a card's age is `elapsedSince`'s own
 * reading), and a board not swept yet reads `not polled yet` wherever an age would be — never `NaN`, never `0 s`, which is the opposite claim.
 */

// ── Constants ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What one sweep may spend before the chip's calls meter reads full: Jira Cloud's rate limit is a cost budget it does not publish a number for, so this is
 * the app's own yardstick for "a lot of calls in one tick", not Atlassian's limit. A meter that reads full while every call still succeeds is a warning,
 * and the red state (`JIRA_429_RED_MS`) is the one that says Jira actually refused.
 */
export const JIRA_SWEEP_CALL_CEILING = 100;

/** How long after Jira's last 429 the calls meter stays red — a window, not a latch: a refusal a quarter of an hour ago is history. */
export const JIRA_429_RED_MS = 15 * 60_000;

/** The board count at which the Boards card grows its filter field. Below it the list fits on a screen and a search box is furniture. */
export const JIRA_BOARD_FILTER_FROM = 6;

/**
 * The board sheet's query chips, the ONE home of their copy and JQL. `chip` is the text on the chip (the sheet draws the leading `+`), `label` the
 * label the row it adds is born with, and they differ for exactly one preset: `Unresolved in a project…` reveals a `Select` over `/api/jira/projects` in
 * place, and the row it adds is labelled `Unresolved in <KEY>` with the picked key substituted for the placeholder in `label` and `jql` alike. All of them
 * are bounded — Jira Cloud refuses an unbounded JQL (P2) — and the sheet's check line verifies them like any other row.
 */
export interface JiraQueryPreset {
  chip: string;
  label: string;
  jql: string;
}

export const JIRA_QUERY_PRESETS: readonly JiraQueryPreset[] = [
  { chip: 'Assigned to me', label: 'Assigned to me', jql: 'assignee = currentUser() AND statusCategory != Done' },
  { chip: 'Open in current sprint', label: 'Open in current sprint', jql: 'sprint in openSprints() AND statusCategory != Done' },
  { chip: 'Unresolved in a project…', label: 'Unresolved in <KEY>', jql: 'project = "<KEY>" AND resolution = Unresolved' }
];

/** The fourth chip, `+ Custom JQL`: an empty row for a person to write, labelled `Custom query`. Not a preset — it has no JQL of its own. */
export const JIRA_CUSTOM_QUERY: JiraQueryPreset = { chip: 'Custom JQL', label: 'Custom query', jql: '' };

// ── Columns, order, the card ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type JiraColumnSlug = 'todo' | 'doing' | 'done';

/**
 * The board's three columns, in render order. A column is a Jira STATUS CATEGORY, never a status name: workflows are per project and a name is whatever a
 * team typed, but every status in Jira belongs to one of exactly three categories (`undefined`, "No Category", is mapped to `new` by the server — P5).
 */
export const JIRA_COLUMNS: { slug: JiraColumnSlug; label: string; category: JiraStatusCategory }[] = [
  { slug: 'todo', label: 'To Do', category: 'new' },
  { slug: 'doing', label: 'In Progress', category: 'indeterminate' },
  { slug: 'done', label: 'Done', category: 'done' }
];

export function columnOf(issue: JiraIssue): JiraColumnSlug {
  return JIRA_COLUMNS.find((c) => c.category === issue.status.category)?.slug ?? 'todo';
}

/**
 * What a Jira issue type IS, by the one precedence the card's tile and its glyph both read (`ui/JiraTypeIcon`): a sub-task by Jira's own flag, an epic or
 * anything above it by hierarchy level — both before the NAME, so a sub-task a team named `Bug` is never drawn as one — then `bug` and `story`, the two
 * names every Jira site ships, and every other type the plain task. One home so the tile's tint and the glyph inside it cannot disagree.
 */
export function typeKind(type: JiraIssue['type']): 'subtask' | 'high' | 'bug' | 'story' | 'task' {
  if (type.subtask) return 'subtask';
  if (type.level >= 1) return 'high';
  const name = type.name.toLowerCase();
  return name === 'bug' ? 'bug' : name === 'story' ? 'story' : 'task';
}

/** The card's type tile tone: only a bug and a story are coloured; a sub-task, an epic and every other type take the neutral tile. */
export function typeTone(type: JiraIssue['type']): 'bug' | 'story' | 'neutral' {
  const kind = typeKind(type);
  return kind === 'bug' || kind === 'story' ? kind : 'neutral';
}

/**
 * The card's priority pill tone. Jira's own five names fold to three; any OTHER string (`P1`, `Blocker`, a site's custom scheme) is `other`, drawn grey with no
 * glyph rather than guessed at, and `null` — no priority at all — is `null`, so the caller draws nothing.
 */
export function priorityTone(name: string | null): 'high' | 'med' | 'low' | 'other' | null {
  if (name === null) return null;
  const n = name.toLowerCase();
  return n === 'highest' || n === 'high' ? 'high' : n === 'medium' ? 'med' : n === 'low' || n === 'lowest' ? 'low' : 'other';
}

/** A status category as the column slug it sits in — the tone of the card's status dot, so the dot and the column say the same thing. */
export function statusTone(category: JiraStatusCategory): JiraColumnSlug {
  return JIRA_COLUMNS.find((c) => c.category === category)?.slug ?? 'todo';
}

/**
 * Most recently updated first, ties by key in plain string order (`PAY-10` before `PAY-2` — a stable order a reader can predict is worth more here than
 * a natural one, and it is the order the server's own tie-break uses). An unparseable stamp sorts as the oldest. Returns a new array: the caller's list
 * is the poller's cache copy and is never mutated.
 */
export function sortForBoard(issues: readonly JiraIssue[]): JiraIssue[] {
  return [...issues].sort((a, b) => updatedMs(b) - updatedMs(a) || byKey(a, b));
}

/** An issue's `updated` as epoch ms, an unparseable stamp as 0 (the oldest) — `sortForBoard`'s key. */
const updatedMs = (i: JiraIssue): number => {
  const t = Date.parse(i.updated);
  return Number.isNaN(t) ? 0 : t;
};

/**
 * The board's tie-break: plain string order on the key. Split in two so `laneBoard` orders lanes on the lane's KEY — which for an off-board lane or the
 * `No parent` lane is not an issue's — with the very comparator a card tie uses, rather than a second spelling of it.
 */
const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byKey = (a: JiraIssue, b: JiraIssue): number => compareKeys(a.key, b.key);

/**
 * The age on a card's foot: how long ago a DONE issue was resolved (that is the age that matters to someone reading the Done column), otherwise how long
 * ago it last changed. An issue with no resolution — done by a workflow that never sets one — and one that is not done but still carries a stale `resolved`
 * from a reopen both fall to `updated`. No `resolved` prefix.
 *
 * **An AGE, not a date**, through `elapsedSince` — the board's one age vocabulary (`now`, `4m`, `2h`, `6d`), the one a backlog card's `in progress` marker
 * reads. The spec says a card shows "the age of `updated`" (§6.2) and "a Done card reads its age, not `resolved Oct 11`" (its picked-mocks note), and the
 * picked mocks draw `4 min ago` / `2 days ago`, never `Oct 11`; a date is what the MODAL's `created` fact is for (`issueDatesLine`). `now` is the caller's, so
 * every card on a page is aged against one clock. A stamp that cannot be aged (nothing validates Jira's ISO strings on the way in) is printed as it came
 * rather than as `NaN`.
 */
export function cardAgeStamp(issue: JiraIssue, now: number): string {
  const stamp = issue.status.category === 'done' && issue.resolved !== null ? issue.resolved : issue.updated;
  return elapsedSince(stamp, now) ?? stamp;
}

/**
 * The issue modal's `created · updated` fact, as one value: `created` as a short date (`formatCreated`, with its year suffix decided by `now`) and the
 * relative age of `updated` (`elapsedSince`, the same vocabulary the card's `cardAgeStamp` reads) — the mock's `Oct 2 · 4 min ago`, in the board's own
 * words. Lives here, with the card's age, because both are one reading of one pair of stamps and the spec's one-home rule (§6.1) says a derivation is not
 * restated in a component.
 */
export function issueDatesLine(issue: JiraIssue, now: number, zone: string): string {
  return `${formatCreated(issue.created, now, zone)} · ${elapsedSince(issue.updated, now) ?? issue.updated}`;
}

export type JiraCrumb = { kind: 'root' } | { kind: 'parent'; key: string; summary: string } | { kind: 'mine' } | null;

/**
 * Why an issue is on this board, as the card's one crumb. Precedence is the reading order of "how did this get here": it IS a followed root, else it is
 * under something (the parent is the more specific fact), else it is simply assigned to me — the case a saved `assignee = currentUser()` query produces.
 * `me: null` (identity not known yet) never reads `mine`: an unknown person is nobody's assignee.
 *
 * `parent` is the parent to read, defaulting to the raw field. The Board passes the parent the lane model KEPT (`JiraLanes.parentOf`, parent-lanes spec
 * §1.4): a link `walkParents` dropped to break a cycle is no parent there, so the card falls through to `mine` rather than naming a lane it is not in.
 */
export function crumbOf(
  issue: JiraIssue,
  board: JiraBoard,
  me: { accountId: string } | null,
  parent: JiraParentRef | null = issue.parent
): JiraCrumb {
  if (board.roots.includes(issue.key)) return { kind: 'root' };
  if (parent !== null) return { kind: 'parent', key: parent.key, summary: parent.summary };
  if (me !== null && issue.assignee !== null && issue.assignee.accountId === me.accountId) return { kind: 'mine' };
  return null;
}

/**
 * The crumb's words, which the card renders verbatim — this file is the one home of crumb text (spec §6.1), so the card holds no copy of `root`, the
 * parent line or `Assigned to me`. `null` for no crumb, which draws nothing.
 */
export function crumbText(crumb: JiraCrumb): string | null {
  if (crumb === null) return null;
  if (crumb.kind === 'root') return 'root';
  if (crumb.kind === 'parent') return `↳ ${crumb.key} ${crumb.summary}`;
  return 'Assigned to me';
}

/**
 * The card's person badge: the first letter of the first two words, upper-cased. `Jean-Luc Picard Jr` is `JP` — a hyphenated name is one word. Nothing to
 * read is `?`. The Jira popover's head disc draws the same two letters for `me.name` — `AJ`, as the shell mock does (ui-verify 2026-11-05).
 */
export function initialsOf(name: string): string {
  const letters = name
    .split(/\s+/)
    .filter((w) => w !== '')
    .slice(0, 2)
    .map((w) => Array.from(w)[0].toUpperCase());
  return letters.length === 0 ? '?' : letters.join('');
}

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

/** Whether a lane is open: the person's override when it has one, else the default — open lanes start open, settled lanes folded (§3.6). */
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

// ── Sentences ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** `1 root`, `2 roots`; `queries` is the one plural that is not the noun plus `s`. */
const count = (n: number, noun: 'root' | 'query' | 'issue' | 'parent'): string => `${n} ${n === 1 ? noun : noun === 'query' ? 'queries' : `${noun}s`}`;

/** The same, or `null` for zero, which every sentence below omits rather than print. */
const countOrNull = (n: number, noun: 'root' | 'query' | 'issue'): string | null => (n > 0 ? count(n, noun) : null);

/**
 * A fold's spread as the caption under its bar (grouped-board spec §4): `2 done · 4 in progress · 3 to do`, done first — the order the bar's segments are
 * drawn in — with each zero part omitted. `null` when all three are zero, which draws no caption (and `SpreadBar` no bar).
 */
export function progressLine(p: JiraProgress): string | null {
  const parts = [p.done > 0 ? `${p.done} done` : null, p.doing > 0 ? `${p.doing} in progress` : null, p.todo > 0 ? `${p.todo} to do` : null];
  const said = parts.filter((s): s is string => s !== null);
  return said.length > 0 ? said.join(' · ') : null;
}

/** A lane header's count (parent-lanes spec §3.2): the matching issues of its subtree, `1 issue` / `n issues`. */
export function laneCountText(n: number): string {
  return count(n, 'issue');
}

/**
 * An off-board parent's `↗` (parent-lanes spec §3.2): `https://<site>/browse/<KEY>`, composed as `stubIssue` composes a stub's url — or `null` while the
 * status has not said the site, which draws no link rather than a relative one.
 */
export function browseUrl(site: string, key: string): string | null {
  return site === '' ? null : `https://${site}/browse/${key}`;
}

/**
 * What the last sweep could not read, as one phrase: Jira's own message for the FIRST failure, `+N more` when there are several. `null` when there is
 * nothing to say. The one derivation behind the Band's red sub-line and the Setup row's red failure — Jira's sentence ("Field 'foo' does not exist") is
 * the one a person can act on, and two surfaces must not word one failure two ways.
 */
export function failurePhrase(failures: readonly JiraBoardFailure[]): string | null {
  if (failures.length === 0) return null;
  const more = failures.length - 1;
  return `${failures[0].message}${more > 0 ? ` +${more} more` : ''}`;
}

/**
 * The Board page's sub-line under the band: `acme.atlassian.net · 14 issues from 2 roots and 1 query · polled 12 s ago`. A zero source is omitted rather
 * than printed as `0 roots`, since a query-only board has no roots to count.
 *
 * `failing` is true whenever the last sweep could not read a root or a query, and the text then names Jira's own message for the FIRST failure (`+N more`
 * when there are several) — a partial list must never read as a whole one, and Jira's sentence ("Field 'foo' does not exist") is the one a person can act
 * on. A truncated list ends on the cap, always last, so it is never mistaken for the whole of the board either.
 *
 * `counts` is the loaded list's two numbers (parent-lanes spec §6.1): its issues and its lanes with a parent behind them, `No parent` not counted — on the
 * Board, what its filters keep (`matching`, `viewParents`), on the Sessions page, which filters sessions and not issues, the whole list (`laneParents`).
 * With it, the issue count is the list's own rather than the status
 * poll's `board.count` — a different poller that can disagree with the list for one interval, and a line that says "16 issues · 8 parents" has to count
 * one list — and an `M parents` part follows the sources whenever there is a parent to count (`1 parent` in the singular). `null` means the list has not
 * loaded, and reads today's line from `board.count`, with no parents part. Required, with no default, for `now`'s reason: a default is how the next call
 * site forgets it. The Board and the Sessions page both read it, so the two bands cannot word one count two ways.
 *
 * The band draws the line as pills (mock A, 2026-11-18; DESIGN.md §8.9.1), so the sentence also comes apart: `site`; `facts`, one pill each — the issue
 * count, the parents, each non-zero source, and the cap last; `failure`, the same phrase, drawn as its own red pill so a failed sweep reddens one pill and
 * not the counts beside it; `age` (`12 s ago`, or `null` before the first poll) beside a dot in `tone`; and `polled`, the age's whole phrase, for the
 * dot's title and the screen reader. `text` stays the full sentence, the row's `title`, built from the same parts so the two cannot disagree.
 *
 * `tone` is the shell's Jira chip's (`serviceTone`) over this one board — green on time, amber past twice its own interval, grey before the first poll and
 * for a board whose sync is off — except that a failed sweep is red whatever its age: a fresh poll that could not read a query is not on time.
 */
export function bandSub(
  board: JiraBoardStatus,
  site: string,
  now: number,
  counts: { issues: number; parents: number } | null
): { text: string; failing: boolean; site: string; facts: string[]; failure: string | null; age: string | null; polled: string; tone: StateTone } {
  const sourceList = [countOrNull(board.roots.length, 'root'), countOrNull(board.queries.length, 'query')].filter((s): s is string => s !== null);
  const issues = count(counts === null ? board.count : counts.issues, 'issue');
  const parents = counts !== null && counts.parents > 0 ? count(counts.parents, 'parent') : null;
  const polled = polledPhrase(board.polledAt, now);
  const failure = failurePhrase(board.failures);
  // The server's own cap, read from `shared/` so the band can never name a number the poller no longer keeps.
  const cap = board.truncated ? `first ${JIRA_BOARD_CAP} shown` : null;

  const sentence = [site, `${issues}${sourceList.length > 0 ? ` from ${sourceList.join(' and ')}` : ''}`, parents, polled, failure, cap];
  const facts = [issues, parents, ...sourceList, cap].filter((s): s is string => s !== null);
  const age = pollAge(board.polledAt, now);
  const tone: StateTone =
    failure !== null ? 'red' : serviceTone({ down: false, limited: false, rows: [{ polledAt: board.polledAt, interval: board.interval }] }, now);
  return {
    text: sentence.filter((s): s is string => s !== null).join(' · '),
    failing: failure !== null,
    site,
    facts,
    failure,
    age: age === null ? null : `${age} ago`,
    polled,
    tone
  };
}

/**
 * Setup's one line per board (and its `facts` / `age` halves, which the row draws as pills and a quiet age): `2 roots · 1 query · 14 issues · every 1m · polled 12 s ago`. Zero counts are omitted, and the failure travels beside the text
 * (`failure`, `failurePhrase`'s words) so Setup can draw it red without re-deriving it. An `off` board says `sync off` where the interval would be and `last
 * polled` where `polled` would, because for it the age is not a heartbeat but the date of the last time anyone looked.
 */
export function boardRowLine(
  board: JiraBoardStatus,
  now: number
): { text: string; facts: string[]; age: string | null; failing: boolean; failure: string | null } {
  const off = board.interval === 'off';
  // `facts` are the row's pills (`6 roots`, `every 1m`), `age` the polled phrase beside them — split so the row can draw the first as chips and the second as
  // a quiet word, while `text` (their join) stays the one sentence a screen reader or a test can read whole. `age` is null for a board never swept: the
  // row then says `not polled yet` itself, and `text` keeps that wording.
  const facts = [
    countOrNull(board.roots.length, 'root'),
    countOrNull(board.queries.length, 'query'),
    countOrNull(board.count, 'issue'),
    off ? 'sync off' : `every ${board.interval}`
  ].filter((s): s is string => s !== null);
  const polled = polledPhrase(board.polledAt, now, off);
  const age = pollAge(board.polledAt, now) === null ? null : polled;
  const failure = failurePhrase(board.failures);
  return { text: [...facts, age ?? polled].join(' · '), facts, age, failing: failure !== null, failure };
}

// ── Meters and picks ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The chip popover's calls meter: how much of `JIRA_SWEEP_CALL_CEILING` the last tick spent (capped at full), and whether Jira refused a call inside
 * `JIRA_429_RED_MS`. An unparseable `last429At` is not red; a stamp in the future (a skewed clock) still is, being no older than the window.
 */
export function callsReading(calls: JiraStatusPayload['calls'], now: number): { fraction: number; red: boolean } {
  const at = calls.last429At === null ? NaN : Date.parse(calls.last429At);
  return {
    fraction: Math.min(calls.sweep / JIRA_SWEEP_CALL_CEILING, 1),
    red: !Number.isNaN(at) && now - at < JIRA_429_RED_MS
  };
}

/**
 * The Connection card's last-sweep reading, in the two halves it draws: `lead` — `every 15 s · 12 calls` while the poller is `armed` (a tick is scheduled; the
 * server's base tick is 15 s, `TRACKER_POLL_MS`), `idle · 12 calls` otherwise — and `rate`, the 429 clause: `last 429 4m ago` (through `pollAge`) or
 * `no 429 since start`, with `red` set by `callsReading`'s own window so this card and the chip's meter agree on when Jira "recently refused". An unparseable
 * `last429At` still says a 429 happened, but not when, and is never red.
 */
export function sweepLine(armed: boolean, calls: JiraStatusPayload['calls'], now: number): { lead: string; rate: string; red: boolean } {
  const lead = `${armed ? 'every 15 s' : 'idle'} · ${calls.sweep} ${calls.sweep === 1 ? 'call' : 'calls'}`;
  if (calls.last429At === null) return { lead, rate: 'no 429 since start', red: false };
  const age = pollAge(calls.last429At, now);
  return { lead, rate: age === null ? 'last 429 at an unknown time' : `last 429 ${age} ago`, red: callsReading(calls, now).red };
}

/**
 * One sentence per `access` that is not `ok`, for the Connection card's red line (the server's own `detail` follows it). `ok` is `null`: nothing is wrong,
 * so nothing is drawn. `unconfigured` is here for completeness — the page is never drawn then, the rail hides it.
 */
export function accessPhrase(access: JiraAccess): string | null {
  switch (access) {
    case 'ok':
      return null;
    case 'unconfigured':
      return 'Jira is not configured on this server';
    case 'unsupported':
      return 'this site is not Jira Cloud';
    case 'unauthorized':
      return 'Jira rejected the credentials';
    case 'forbidden':
      return 'Jira refused a call (403)';
    case 'rate-limited':
      return 'Jira is rate-limiting this server (429)';
    case 'unreachable':
      return 'Jira did not answer';
  }
}

/**
 * The syncing board the chip's clock follows: the one whose NEXT poll (`polledAt` plus its interval) comes first. A board that has never polled is due
 * now and so outranks every other; an `off` board has no next poll at all and is never chosen. `null` when nothing syncs, which the chip reads as `sync
 * off`. `_now` is accepted for call-site symmetry with the other readings and deliberately unused: ordering by due instant needs no clock, since the same
 * `now` would shift every candidate equally.
 */
export function soonestBoard(boards: readonly JiraBoardStatus[], _now: number): JiraBoardStatus | null {
  let best: JiraBoardStatus | null = null;
  let bestDue = Infinity;
  for (const b of boards) {
    const ms: unknown = SYNC_INTERVALS[b.interval];
    if (typeof ms !== 'number') continue;
    const polled = b.polledAt === null ? NaN : Date.parse(b.polledAt);
    const due = Number.isNaN(polled) ? -Infinity : polled + ms;
    if (best === null || due < bestDue) {
      best = b;
      bestDue = due;
    }
  }
  return best;
}

/**
 * The Jira chip's POLL reading: `pollProgress` on the soonest syncing board's own interval (`SYNC_INTERVALS`, not the GitHub cycle — Jira has no slack constant to
 * add, and a board is restamped at its interval). An empty bar with no syncing board — `—` when there are no boards at all, `sync off` (amber, the state
 * `TrackerChip` names the same way) when every board is off — and `…` before the soonest one has polled, an empty bar because nothing has been read yet.
 * `overdue` is a full amber bar after two silent intervals, `pollProgress`' own threshold. Those last three rungs are `countdownReading` (lib/tracker.ts).
 */
export function jiraPollReading(boards: readonly JiraBoardStatus[], now: number): PollReading {
  const soonest = soonestBoard(boards, now);
  if (soonest === null) return boards.length === 0 ? { value: '—', fraction: null, tone: 'green' } : { value: 'sync off', fraction: null, tone: 'amber' };
  return boardPollReading(soonest, now, false);
}

/**
 * One board's `next` meter in the chip popover (its row beside the `now` button — the dashboard's sync row, carried over): `syncing…` on a full green bar
 * while that board's `now` is out, `sync off` (amber, empty) for a board with no interval, else the countdown to `polledAt` plus its own interval through
 * `countdownReading` — `…` before its first poll, `overdue` after two silent intervals. The chip's POLL meter is this reading on `soonestBoard`, so the
 * pill and the row it came from cannot count one board two ways. A failing board keeps its countdown: the failure is the row's red sub-line, worded by
 * `failurePhrase`, and a red bar would say the same thing a second time with fewer words.
 */
export function boardPollReading(board: JiraBoardStatus, now: number, syncing: boolean): PollReading {
  if (syncing) return { value: 'syncing…', fraction: 1, tone: 'green' };
  const interval: unknown = SYNC_INTERVALS[board.interval];
  if (typeof interval !== 'number') return { value: 'sync off', fraction: null, tone: 'amber' };
  return countdownReading(pollProgress(board.polledAt, now, interval), '…');
}

const byName = (a: JiraBoardStatus, b: JiraBoardStatus): number => a.name.localeCompare(b.name);

/**
 * The per-browser key holding which board the Board page draws (`usePersistedState`, so the value is JSON). What is stored there is only ever a PREFERENCE:
 * `pickBoard` below resolves it against the live list on every render, so a stale or hand-edited value can never become a request.
 */
export const JIRA_BOARD_KEY = 'backlog-manager.jira-board';

/** The boards by name — the picker's order, and the order `pickBoard`'s fallback takes the first of, so the two cannot disagree about "first". */
export function boardsByName(boards: readonly JiraBoardStatus[]): JiraBoardStatus[] {
  return [...boards].sort(byName);
}

/**
 * Which board the page draws: the one the browser stored when it is still there, else the first by name. The stored value is `unknown` because it is
 * persisted — a deleted board (here or in another browser), garbage, or a number all fall through to the first by name, and the caller never asks the
 * server for a board that is not in the list. `null` only when there are no boards at all.
 */
export function pickBoard(storedId: unknown, boards: readonly JiraBoardStatus[]): JiraBoardStatus | null {
  if (typeof storedId === 'string') {
    const stored = boards.find((b) => b.id === storedId);
    if (stored !== undefined) return stored;
  }
  return boardsByName(boards)[0] ?? null;
}

// ── The Board page's filters ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What the Board page's four filters and its search hold (spec §6.2). The four panel filters are persisted per browser (`JIRA_FILTERS_KEY`), the search is
 * not. The spec first kept all of them per mount, on the fear that a filter surviving a reload hides cards from a reader who forgot setting it; in use the
 * opposite cost won — re-picking the same statuses after every refresh — and the funnel's badge (`Filters, 1 set`) plus `Showing n of m` already say a
 * filter is in force. The search stays per mount: it is typed, in plain sight on the band, and a stale query is the one pick that empties a board silently.
 *
 * `type` and `sprint` are `undefined` for "any"; `sprint: null` is the `no sprint` pick, which is why "any" cannot also be `null`. `assignee` is the three
 * words the panel draws. `statuses` is the one MULTI-select: status names, empty for "any", because the pick a reader wants is a set — `To Do` plus
 * `In Progress`, everything not yet in review — and no single status names it. Names, not categories: the columns already split by category, and a board's
 * `indeterminate` holds `In Progress` and `In Review` alike.
 */
export type JiraAssigneeFilter = 'anyone' | 'me' | 'unassigned';

export interface JiraBoardFilters {
  type: string | undefined;
  assignee: JiraAssigneeFilter;
  sprint: string | null | undefined;
  statuses: readonly string[];
  /**
   * GitLab's quick filter (connection spec §7.4). Not applied by `matchesBoardFilters` — it needs the delivery index, which only the board holds — but it lives
   * here so it is stored with the panel and counted by `boardFilterCount`. Callers hand those two the EFFECTIVE value (`effectiveDeliveryFilter`).
   */
  delivery: DeliveryFilter;
  search: string;
}

export const NO_JIRA_FILTERS: JiraBoardFilters = { type: undefined, assignee: 'anyone', sprint: undefined, statuses: [], delivery: 'all', search: '' };

/** The five panel filters — the part of `JiraBoardFilters` that is stored. */
export type JiraPanelFilters = Omit<JiraBoardFilters, 'search'>;

export const NO_JIRA_PANEL_FILTERS: JiraPanelFilters = { type: undefined, assignee: 'anyone', sprint: undefined, statuses: [], delivery: 'all' };

/**
 * The stored `delivery` values `clampJiraPanelFilters` accepts: the keys of the labels table both Delivery controls draw, so a value the UI offers is a
 * value the clamp keeps. Read from `lib/delivery.ts` since #600 broke the import cycle that once made this a hand-kept literal copy.
 */
const DELIVERY_FILTERS = Object.keys(DELIVERY_FILTER_LABELS) as DeliveryFilter[];

/**
 * The per-browser key holding the panel filters (`usePersistedState`, so the value is JSON). ONE key for every board, not one per board: a pick already
 * rode along a board switch within a mount, and `effectiveBoardFilters` reads a type or sprint pick the next board does not offer as "any". A status pick
 * does carry over and can empty a board that lacks it, but its chip is drawn pressed there (`statusChips`), so the reader sees why and can clear it.
 */
export const JIRA_FILTERS_KEY = 'backlog-manager.jira-filters';

/**
 * A stored value as panel filters. Takes `unknown` for `isJiraPage`'s reason — localStorage hands back whatever was written, by any build or by hand — and
 * reads every field that is not the right shape as its "any", field by field, so one bad field never costs the others. `sprint: null` (the `no sprint`
 * pick) survives because JSON keeps `null`; an `undefined` field was dropped by `JSON.stringify` and reads as "any", which is what it meant.
 */
export function clampJiraPanelFilters(v: unknown): JiraPanelFilters {
  const o: Record<string, unknown> = v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  return {
    type: typeof o.type === 'string' ? o.type : undefined,
    assignee: o.assignee === 'me' || o.assignee === 'unassigned' ? o.assignee : 'anyone',
    sprint: typeof o.sprint === 'string' || o.sprint === null ? o.sprint : undefined,
    statuses: Array.isArray(o.statuses) ? o.statuses.filter((s): s is string => typeof s === 'string') : [],
    delivery: DELIVERY_FILTERS.find((d) => d === o.delivery) ?? 'all'
  };
}

/** Workflow order for the status chips: every `new` status, then `indeterminate`, then `done`, so the row reads left to right the way a ticket moves. */
const CATEGORY_RANK: Record<JiraStatusCategory, number> = { new: 0, indeterminate: 1, done: 2 };

const byText = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });

/**
 * The picks the panel offers, read off the LOADED list rather than off Jira's own catalogue: a type or a sprint no card on this board carries would be a
 * chip that empties the columns. Sorted, with `Sprint 9` before `Sprint 10`. `noSprint` says whether the `no sprint` chip has anything to show.
 *
 * Statuses are the exception twice over. They also take `catalogue` — the board's workflow statuses from `GET /api/jira/statuses` — because a status filter
 * is how a reader waits for a ticket to REACH `In Testing`, so its chip has to be there before any ticket is; an empty board column for a status the
 * workflow has is the honest answer, not a trap. The loaded list still counts (a catalogue read that failed, a project past the server's cap, a status
 * renamed within the hour), and its category wins for a name both carry. And they sort by category first (`CATEGORY_RANK`), then by name, so `To Do` never
 * lands after `Done`. A name two categories share (a misconfigured workflow) takes the first one seen.
 */
export function boardFilterOptions(
  issues: readonly JiraIssue[],
  catalogue: readonly JiraIssueStatus[] = []
): { types: string[]; sprints: string[]; noSprint: boolean; statuses: string[] } {
  const types = new Set<string>();
  const sprints = new Set<string>();
  const statuses = new Map<string, JiraStatusCategory>();
  let noSprint = false;
  for (const i of issues) {
    types.add(i.type.name);
    if (!statuses.has(i.status.name)) statuses.set(i.status.name, i.status.category);
    if (i.sprint === null) noSprint = true;
    else sprints.add(i.sprint);
  }
  for (const st of catalogue) if (!statuses.has(st.name)) statuses.set(st.name, st.category);
  const byWorkflow = (a: string, b: string): number => CATEGORY_RANK[statuses.get(a)!] - CATEGORY_RANK[statuses.get(b)!] || byText(a, b);
  return { types: [...types].sort(byText), sprints: [...sprints].sort(byText), noSprint, statuses: [...statuses.keys()].sort(byWorkflow) };
}

/**
 * The Status chips the panel draws: every status `boardFilterOptions` offers (the loaded list's and the workflow catalogue's), in workflow order, then every
 * PICKED status neither carries, in pick order. A picked status therefore never disappears from the panel — the reader picked `In Testing`, the catalogue
 * read failed and the last ticket moved on, and the chip stays drawn and pressed, so the empty columns are explained by a control in plain sight and one
 * click takes it back out.
 */
export function statusChips(offered: readonly string[], picked: readonly string[]): string[] {
  return [...offered, ...picked.filter((s) => !offered.includes(s))];
}

/**
 * The filters as they actually apply: a type or sprint pick the current list no longer offers reads as "any" rather than as a filter that hides everything —
 * the board was switched, or the sweep moved the last card of that sprint out — and `me` reads as `anyone` while the identity is unknown, since the panel
 * draws no `me` chip then and a filter nobody can see must not be in force. The Board's own `projectValue` is the same fail-open, for the same reason.
 *
 * Statuses are the exception and pass through untouched: the panel always draws a chip for a picked status (`statusChips`), so the pick is never a filter
 * nobody can see, and a reader who picked `In Testing` wants it to stay picked when the last such ticket moves on, not to come back to every status.
 */
export function effectiveBoardFilters(
  filters: JiraBoardFilters,
  options: ReturnType<typeof boardFilterOptions>,
  me: { accountId: string } | null
): JiraBoardFilters {
  const sprintOffered = filters.sprint === null ? options.noSprint : filters.sprint !== undefined && options.sprints.includes(filters.sprint);
  return {
    type: filters.type !== undefined && options.types.includes(filters.type) ? filters.type : undefined,
    assignee: filters.assignee === 'me' && me === null ? 'anyone' : filters.assignee,
    sprint: sprintOffered ? filters.sprint : undefined,
    // Kept as picked, even a status no loaded issue carries: its chip stays drawn (`statusChips`), so it is visible and one click clears it.
    statuses: filters.statuses,
    // Passed through: whether GitLab is shown is not this function's to know (it takes no payload), so the board overrides it with `effectiveDeliveryFilter`.
    delivery: filters.delivery,
    search: filters.search
  };
}

/**
 * How many of the five panel filters are set — the funnel's badge. The search is not one: it is in plain sight on the band, and `Clear all` leaves it. The
 * delivery filter counts when it is not `all`, so the caller passes the EFFECTIVE filters: a stored `failing` while GitLab is not shown must not light a badge
 * for a filter nobody can see (Review Focus 5).
 */
export function boardFilterCount(f: JiraBoardFilters): number {
  return (
    (f.type !== undefined ? 1 : 0) +
    (f.assignee !== 'anyone' ? 1 : 0) +
    (f.sprint !== undefined ? 1 : 0) +
    (f.statuses.length > 0 ? 1 : 0) +
    (f.delivery !== 'all' ? 1 : 0)
  );
}

/**
 * Whether one card survives the (effective) filters and the search. The search is a case-insensitive substring of the KEY or the summary — a reader types
 * `pay-12` as often as a word of the title — trimmed, so a stray space does not empty the board.
 */
export function matchesBoardFilters(issue: JiraIssue, f: JiraBoardFilters, me: { accountId: string } | null): boolean {
  if (f.type !== undefined && issue.type.name !== f.type) return false;
  if (f.sprint !== undefined && issue.sprint !== f.sprint) return false;
  if (f.statuses.length > 0 && !f.statuses.includes(issue.status.name)) return false;
  if (f.assignee === 'unassigned' && issue.assignee !== null) return false;
  if (f.assignee === 'me' && (me === null || issue.assignee?.accountId !== me.accountId)) return false;
  const q = f.search.trim().toLowerCase();
  return q === '' || issue.key.toLowerCase().includes(q) || issue.summary.toLowerCase().includes(q);
}

/** Setup's list order: by name, with boards that are not syncing (`off`) after every board that is. */
export function boardsForSetup(boards: readonly JiraBoardStatus[]): JiraBoardStatus[] {
  const rank = (b: JiraBoardStatus): number => (b.interval === 'off' ? 1 : 0);
  return [...boards].sort((a, b) => rank(a) - rank(b) || byName(a, b));
}

/** The projects Setup still owes a repository: every one the status carries whose key has no `repos` entry. */
export function unmappedProjects(status: Pick<JiraStatusPayload, 'projects' | 'repos'>): JiraProjectRef[] {
  return status.projects.filter((p) => !Object.prototype.hasOwnProperty.call(status.repos, p.key));
}

/**
 * The launch sheet's foot line (spec §4.5): where the session will start, in the words of the branch choice. `null` without a repository — there is nothing to
 * say about nowhere. A `null` choice is the Branch section not being ready (refs still loading, or refused); the line then ends after the basename rather than
 * guessing a mode the person has not been shown. The basename, not the full path, because the foot is one 12 px line and the Repository control above it
 * already carries the path in its title.
 */
export function launchFootLine(repo: string | null, choice: JiraBranchChoice | null): string | null {
  if (repo === null || repo === '') return null;
  const name = repo.replace(/\/+$/, '').split('/').pop() || repo;
  const base = `Starts in ${name}`;
  if (choice === null) return base;
  return choice.mode === 'none' ? `${base} on the checkout itself` : choice.mode === 'new' ? `${base} on a new worktree` : `${base} on ${choice.branch}`;
}

/**
 * A path as the Repositories card shows it: the `$HOME` prefix written `~`. Only at a segment boundary — `/Users/adam/x` is not under `/Users/ada` — and
 * never while `home` is unknown (`null`, or the degenerate `''` / `/`, where every absolute path would "start with" it).
 */
export function displayPath(path: string, home: string | null): string {
  if (home === null) return path;
  const root = home.replace(/\/+$/, '');
  if (root === '') return path;
  if (path === root) return '~';
  return path.startsWith(`${root}/`) ? `~${path.slice(root.length)}` : path;
}

/**
 * The Run chip's three states (spec §6.1, §7), for one issue against the status. Order is the spec's: a project with no mapped path is `no-repo` (dashed, the
 * title names Setup › Repositories) however the rest reads, so a `live` session on a project whose mapping was removed afterwards draws the dashed chip too —
 * the live STRIP beside it, which reads `status.live` alone, still carries the session and its Stop. Otherwise `ready`.
 *
 * **What `live` reads (Jira sessions §7.3; ruling 95; narrowed by the quiet-only Run gate, spec 2026-11-17-jira-quiet-run-gate-design.md, Design → Client).**
 * `live` means "the server would refuse a Run here", and it reads the same two sources ruling 95 unions — the sessions payload and `status.live` — because
 * each is ahead of the other in a window the chip must not offer a Start in. What changed is that a live `run` link no longer holds the key by being live:
 * the server lets a Run start beside live Runs that ALL yield (`runYields`, `shared/jira-sessions.ts` — quiet, and seen in the dashboard's latest good read),
 * so the chip does too. `live` is then any of:
 * - a `starting` reservation in `status.live` — the sessions payload cannot carry one, and the server refuses a second Start beside it;
 * - a confirmed `status.live` entry whose session the payload holds no live `run` link for — a Run the server has just confirmed and the 15 s sessions poll
 *   has not seen, which nobody can yet call quiet;
 * - a live `run` link on the key in the payload that does not yield — working, waiting on a person, not quiet yet, or unseen by the dashboard;
 * - no payload at all (not loaded yet, or a page mounted without the provider) and any `status.live` entry — so a first paint can never offer a Start the
 *   server would refuse.
 * What stays `ready` is a live `branch` or `manual` link (a session somebody started in a terminal, found by its branch), an ended link, and live Runs that
 * all yield. Reading a payload link's own `row` against the payload's own `reachable` is what keeps this the server's answer: the payload is the reconciler's
 * latest read, the same rows `reserve` reads.
 *
 * "Mapped" is the status' own `repos`: at least ONE path for the issue's project. An empty list (a hand-edited `jira.json` the server kept) is unmapped, which
 * `unmappedProjects` above does not say — it asks only whether the key is present, because the Repositories card's warning is about a key nobody has
 * touched, and the chip is about whether Start has a place to run.
 */
export function runChipState(
  issue: JiraIssue,
  status: Pick<JiraStatusPayload, 'repos' | 'live'>,
  sessions: JiraSessionsPayload | null = null
): 'no-repo' | 'live' | 'ready' {
  const paths: unknown = status.repos[issue.project.key];
  if (!Array.isArray(paths) || paths.length === 0) return 'no-repo';
  return runHold(issue.key, status, sessions) === null ? 'ready' : 'live';
}

/**
 * The disabled chip's `title` for a `live` state — `a Run on <KEY> is <why>`, ending in the words the server's 409 (`<KEY> has a Run <why>`) ends with — or
 * `null` when the chip is not `live`. First match wins, in `runChipState`'s order: a reservation is `starting`; a confirmed entry the payload has no live link
 * for, or no payload at all, is `not quiet yet` (nothing current says otherwise); else the phrase of the NEWEST live `run` link on the key that does not
 * yield, which is the one the server's `runBlock` names too.
 */
export function runBlockTitle(
  issue: JiraIssue,
  status: Pick<JiraStatusPayload, 'repos' | 'live'>,
  sessions: JiraSessionsPayload | null
): string | null {
  if (runChipState(issue, status, sessions) !== 'live') return null;
  return `a Run on ${issue.key} is ${runHold(issue.key, status, sessions)}`;
}

/** Why a Run on `key` would be refused, in `runBlockTitle`'s words, or `null` when nothing holds it. The one body behind both exports above. */
function runHold(key: string, status: Pick<JiraStatusPayload, 'live'>, sessions: JiraSessionsPayload | null): string | null {
  const entry = status.live[key];
  if (entry?.starting === true) return 'starting';
  if (sessions === null) return entry === undefined ? null : 'not quiet yet';
  const runs = sessions.links.filter((l) => l.key === key && l.how === 'run' && l.endedAt === null);
  if (entry !== undefined && !runs.some((l) => l.sessionId === entry.sessionId)) return 'not quiet yet';
  const newestFirst = [...runs].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  for (const l of newestFirst) {
    if (!runYields(l, l.row, sessions.reachable)) return runBlockPhrase(l, l.row, sessions.reachable) ?? 'not quiet yet';
  }
  return null;
}

/** The slash command a skill's prompt opens with (`/jira-groom {key}` → `/jira-groom`) — the menu's quiet right-hand hint — or `null` for a prompt that is prose. */
export function skillCommand(prompt: string): string | null {
  const first = prompt.trimStart().split(/\s/, 1)[0];
  return first.startsWith('/') && first.length > 1 ? first : null;
}

/**
 * The stored `jiraDefaultAction` as an action: `execute` and `context` as themselves, an id some skill on this machine holds as `{ skill }`, and anything
 * else — an id a deleted skill left behind, a hand-edited string, the empty list while the status is still loading — as `execute`. Never throws and never
 * rewrites the setting (spec §2): the clamp in `settings.ts` cannot know which ids exist, and this is the one place that can. A review skill is not a
 * default either — it needs an MR a ticket-level Run ▾ cannot name — so an id that now names one reads as `execute`, the same way a deleted skill does.
 */
export function resolveJiraAction(setting: string, skills: readonly JiraSkill[]): JiraAction {
  if (setting === 'execute' || setting === 'context') return setting;
  return skills.some((k) => k.id === setting && k.group === 'run') ? { skill: setting } : 'execute';
}

/**
 * Whether a Start's refusal says a Jira write landed before it failed. The server does assign, then transition, THEN the spawn, and a failure after a landed
 * write ends its own sentence `— the assign stands` (a transition that failed after the assign) or `— the Jira writes stand` (the re-read, the re-composition
 * or the spawn) — `ASSIGN_STANDS` and `WRITES_STAND` in `jira-dispatch.service.ts`. A refusal before any write (400, 409, 503) carries neither, so the sentence
 * is the only signal the client has that the ticket has changed under a sheet that is still showing a refusal.
 */
export function jiraWritesStand(message: string): boolean {
  return /— the (?:assign stands|Jira writes stand)$/.test(message);
}

/** `resolveJiraAction`'s inverse: the string `Settings.jiraDefaultAction` stores for an action — a built-in's own name, or a skill's bare id. */
export function jiraSettingOf(action: JiraAction): string {
  return typeof action === 'string' ? action : action.skill;
}

/**
 * The permission mode the launch sheet's `Permissions` select opens on for an action (spec §7). `setting` is `Settings.jiraDefaultPermission`: a mode wins
 * for every action, `context` included; `''` (per action) gives `plan` for `context`, which opens a session to read and wait, and `acceptEdits` for `execute`
 * and for a skill, which are there to change things. NOT capped by the dashboard's ceiling — that is the sheet's job (`clampMode` over `modesUpTo`), because
 * the ceiling is a fact about the host and this is a pure function of the action and the setting. `setting` is required, so no caller can forget it and
 * quietly drop the reader's default.
 */
export function defaultModeFor(action: JiraAction, setting: '' | PermissionMode): PermissionMode {
  if (setting !== '') return setting;
  // `review` edits code and pushes like `execute`, so it takes the same default (CodeRabbit spec §5.2); only `context` reads and plans. `reply` takes
  // `acceptEdits` too, though its session writes nothing: it must run `jira.mjs` through Bash, which `plan` mode refuses, and read-only is the prompt's
  // own rule (plan ruling R3), as `review` and `execute` rely on theirs.
  return action === 'context' ? 'plan' : 'acceptEdits';
}

/**
 * The shape guard `useJira` reads `GET /api/jira` through (`isTrackersPayload`'s role and reason). It checks what a render MAPS or READS without a
 * null-safe expression — the three collections and `armed`, the field phase 2 added (it proves a phase-2 server, so `home` is read null-safely after
 * it), and the two phase 5 added: `skills` (Settings' Dispatch row maps it, and `resolveJiraAction` reads it) and `live` (`runChipState` indexes it) —
 * because a body missing one throws a `TypeError` inside a render, and React unmounts the page when it does. A wrong-shaped ROW degrades to a
 * row that says less instead.
 *
 * Since Jira mentions it checks the `mentions` summary too, field by field: the pill popover's Mentions row prints `count` and `detail` as React children
 * (an object there throws), and `useJira`'s `nextDelay` and the row parse `polledAt` and `retryAt`. `null` (unconfigured, or the check not armed) passes, and
 * so does an ABSENT slice — a status body from before mentions, which every reader treats as `null` — but a present one of the wrong shape refuses the
 * answer.
 */
export function isJiraStatusPayload(value: unknown): value is JiraStatusPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const isRecord = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
  return (
    typeof p.configured === 'boolean' &&
    typeof p.armed === 'boolean' &&
    Array.isArray(p.boards) &&
    Array.isArray(p.projects) &&
    Array.isArray(p.skills) &&
    isRecord(p.repos) &&
    isRecord(p.live) &&
    isRecord(p.calls) &&
    (p.mentions === undefined || p.mentions === null || isMentionsSummary(p.mentions))
  );
}

/** The status payload's `mentions` slice, every field a reader prints or parses (see `isJiraStatusPayload`). */
function isMentionsSummary(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const m = v as Record<string, unknown>;
  const stringOrNull = (x: unknown): boolean => x === null || typeof x === 'string';
  return (
    stringOrNull(m.polledAt) &&
    (m.count === null || typeof m.count === 'number') &&
    stringOrNull(m.detail) &&
    stringOrNull(m.retryAt) &&
    typeof m.truncated === 'boolean'
  );
}

/**
 * The one reader of `GET /api/jira/boards/:id/issues`, for the Board page's poll (`useJiraBoard`) and the edit sheet's roots (`JiraBoardSheet`). A body with no
 * `issues` array is no answer at all, `null`, and each caller keeps its own meaning for that. A bad ROW is filtered rather than refusing the payload, because one
 * bad row must not blank a board: `key` and `summary` are the two fields both readers use without a null-safe expression. `polledAt` reads `null` unless it is a
 * string, the same "not swept yet" the server sends before the first sweep lands.
 */
export function parseJiraBoardIssues(value: unknown): JiraBoardIssuesPayload | null {
  if (typeof value !== 'object' || value === null) return null;
  const { issues, polledAt } = value as Unchecked<JiraBoardIssuesPayload>;
  if (!Array.isArray(issues)) return null;
  const isRow = (row: unknown): row is JiraIssue => {
    if (typeof row !== 'object' || row === null) return false;
    const { key, summary } = row as Unchecked<JiraIssue>;
    return typeof key === 'string' && typeof summary === 'string';
  };
  // A parent sent before the server carried a type and status (a stale poll, an older server) reads as `null` for each, never `undefined`.
  const object = (v: unknown): v is object => typeof v === 'object' && v !== null;
  const rows = issues.filter(isRow).map((row) => {
    if (!object(row.parent)) return row;
    const { type, status } = row.parent as Unchecked<JiraParentRef>;
    const parent: JiraParentRef = {
      ...row.parent,
      type: object(type) ? (type as JiraParentRef['type']) : null,
      status: object(status) ? (status as JiraParentRef['status']) : null
    };
    return { ...row, parent };
  });
  return { issues: rows, polledAt: typeof polledAt === 'string' ? polledAt : null };
}

// ── The wire (Jira phase 5 — the launch sheet and the modal read one issue the same way) ────────────────────────────────────────────────────────────

/**
 * The sentence a failed read or write carries: the server's `{ error }` when it sent one, else the HTTP status, else whatever the network said. The
 * reading itself is `errorOf` (lib/http.ts), the board's one reader of a refusal's sentence; a body that is not JSON reads as `null` and so falls to the status.
 */
export async function failureOf(res: Response): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  return errorOf(body, `HTTP ${res.status}`);
}

/**
 * The shape guard the detail is read through (`isJiraStatusPayload`'s role and reason): the three fields a render MAPS or READS without a null-safe
 * expression. A body missing one would throw inside a render and React would unmount the whole page under the modal or sheet, so it is a failed read.
 */
export function isIssueDetail(value: unknown): value is JiraIssueDetail {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;
  return typeof d.description === 'string' && Array.isArray(d.children) && Array.isArray(d.boards);
}

/**
 * `GET /api/jira/issue/:key`, fresh. Resolves to the detail, and rejects with `failureOf`'s sentence — or `malformed response` for a 200 whose body is not an
 * issue — so the modal and the launch sheet, which both read the same endpoint for the same transitions, word every failure identically.
 */
export async function fetchJiraDetail(key: string): Promise<JiraIssueDetail> {
  const res = await fetch(`/api/jira/issue/${encodeURIComponent(key)}`);
  if (!res.ok) throw new Error(await failureOf(res));
  // A body that does not parse (a proxy's HTML page answering 200) reads as `null` and so falls to the guard's sentence, never the parser's own (#587).
  const body: unknown = await res.json().catch(() => null);
  if (!isIssueDetail(body)) throw new Error('malformed response');
  return body;
}

/**
 * `GET /api/jira/issue/:key/transitions`, fresh — the board's drag reads it on every lift: the issue's current status and the transitions it offers, one
 * Jira call where `fetchJiraDetail` costs three. Rejects with `failureOf`'s sentence, or `malformed response` for a 200 whose body lacks a status name or a
 * transitions array — the two fields `transitionZones` reads.
 */
export async function fetchJiraTransitions(key: string): Promise<JiraIssueTransitions> {
  const res = await fetch(`/api/jira/issue/${encodeURIComponent(key)}/transitions`);
  if (!res.ok) throw new Error(await failureOf(res));
  const body: unknown = await res.json().catch(() => null);
  if (!isIssueTransitions(body)) throw new Error('malformed response');
  return body;
}

function isIssueTransitions(value: unknown): value is JiraIssueTransitions {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;
  const status = d.status as Record<string, unknown> | null | undefined;
  return typeof status === 'object' && status !== null && typeof status.name === 'string' && Array.isArray(d.transitions);
}

/**
 * The `Move to…` options, each named by the STATUS it lands in — the word Jira's own status picker and columns show. A transition's own name is workflow
 * plumbing (`In Review (2)`, `In testing`), and printing both read `In Review (2) → In Review`. Only when two offered transitions land in one status do
 * those two fall back to their own names, because two options reading the same word would be a pick the reader cannot tell apart. Hoisted from the modal
 * when the launch sheet became its second reader: two sheets naming one transition two ways is the drift `lib/jira.ts` exists to prevent.
 */
export function transitionOptions(transitions: readonly JiraTransition[]): { value: string; label: string }[] {
  const landings = new Map<string, number>();
  for (const t of transitions) landings.set(t.to.name, (landings.get(t.to.name) ?? 0) + 1);
  return transitions.map((t) => ({ value: t.id, label: (landings.get(t.to.name) ?? 0) > 1 ? t.name : t.to.name }));
}

/** The board's three drop zones: the transitions landing in each column's status category, in Jira's own order. */
export type JiraZones = Record<JiraColumnSlug, JiraTransition[]>;

/**
 * Where a card can be dropped, from its issue's current status and the transitions Jira offers it. A transition lands in the column of its `to.category`
 * (the one `JIRA_COLUMNS` table `columnOf` reads, so the board and the drop zones cannot disagree; an unknown category is `todo`, as there). The one
 * transition landing in the status the issue already has is dropped, compared by status NAME only — a category is not a status, and `To Do` → `In Review`
 * (both `new`) is a real move. Two transitions into one status are both kept, in input order: the caller's menu tells them apart by their own names.
 */
export function transitionZones(current: JiraIssue['status'], transitions: readonly JiraTransition[]): JiraZones {
  const zones: JiraZones = { todo: [], doing: [], done: [] };
  for (const t of transitions) {
    if (t.to.name === current.name) continue;
    zones[JIRA_COLUMNS.find((c) => c.category === t.to.category)?.slug ?? 'todo'].push(t);
  }
  return zones;
}

/** Every transition in the zones, in reading order — `todo`, `doing`, `done`, each in Jira's order — the order a keyboard menu lists them. */
export function zoneOrder(zones: JiraZones): JiraTransition[] {
  return JIRA_COLUMNS.flatMap((c) => zones[c.slug]);
}

/** A card moved on the board and not yet confirmed by a poll: the status it lands in, and when the write landed (`null` while it is still in flight). */
export interface JiraMove {
  to: JiraTransition['to'];
  landedAt: number | null;
}

/**
 * How long a landed move holds its card in the new column before the polled status is trusted again. Jira's search index trails a transition by seconds, so
 * a poll right after the write can still return the OLD status and would snap the card back.
 */
export const MOVE_SETTLE_MS = 30_000;

/**
 * The polled issues with each pending move laid over them: a moved issue is a new object whose `status` is the move's `to`. Returns the SAME array when there
 * is nothing to patch, so a memo keyed on the list does not recompute for every poll that carries no move.
 */
export function withMoves(issues: readonly JiraIssue[], moves: ReadonlyMap<string, JiraMove>): readonly JiraIssue[] {
  if (moves.size === 0 || !issues.some((i) => moves.has(i.key))) return issues;
  return issues.map((i) => {
    const move = moves.get(i.key);
    return move === undefined ? i : { ...i, status: move.to };
  });
}

/**
 * POSTs one issue write and resolves when it LANDED: a non-OK answer rejects with `failureOf`'s sentence, a dropped request with the network's own error.
 * The 200's body is not read — `reread: false` is the SERVER's re-read failing after the write stood, and must not turn a landed write into an error.
 * Lifted from the ticket body when the board's drag became its second caller.
 */
export async function postJiraWrite(path: 'assign' | 'transition', body: Record<string, string>): Promise<void> {
  const res = await sendJson(`/api/jira/issue/${path}`, body);
  if (!res.ok) throw new Error(await failureOf(res));
}

/**
 * `GET /api/jira/prompt` — exactly what Copy prompt copies and Start sends, as text. `text/plain` on success, so this reads `.text()`, never `.json()`;
 * a refusal is the usual `{ error }` and rejects with its sentence (`unknown skill s_…`, `prompt too long`, `<branch> exists — switch to Continue`). The query
 * is built by `URLSearchParams`, so the repository's slashes and a skill's colon are escaped exactly once, here.
 *
 * `branch` is the sheet's choice and `mode` always rides (the route 400s without it). The other four go out only with the modes they belong to — `base` with
 * `new`, `target` with `continue` and only when set (the MR's target and the review's base), `openMr` and `review` only when true — because the server
 * refuses a field that does not belong (`base is only for a new branch`) rather than ignoring it, so a client that sent every field blank would be refused
 * for the ones it did not mean.
 */
export async function fetchJiraPrompt(
  key: string,
  action: JiraAction,
  repo: string,
  branch: JiraBranchChoice,
  review?: { half: ReviewHalf; mr: { project: string; iid: number } } | { skillMr: ReviewSkillMr }
): Promise<string> {
  const query = new URLSearchParams({ key, action: jiraActionParam(action), repo, mode: branch.mode });
  // A review names its MR and half on the query (CodeRabbit spec §5.4, §6): the preview only shapes them, the dispatch route is what resolves the MR.
  if (review !== undefined && 'skillMr' in review) {
    // A review SKILL carries the MR's five values and no half (spec §5): the server composes `{mr.*}` from them and re-checks them against its cache.
    query.set('mrProject', review.skillMr.project);
    query.set('mrIid', String(review.skillMr.iid));
    query.set('mrUrl', review.skillMr.url);
    query.set('mrSource', review.skillMr.source);
    query.set('mrTarget', review.skillMr.target);
  } else if (review !== undefined) {
    query.set('mrProject', review.mr.project);
    query.set('mrIid', String(review.mr.iid));
    query.set('half', review.half);
  }
  if (branch.mode !== 'none') {
    query.set('branch', branch.branch);
    if (branch.mode === 'new') query.set('base', branch.base);
    if (branch.openMr) query.set('openMr', 'true');
    if (branch.review) query.set('review', 'true');
    if (branch.mode === 'continue' && branch.target !== null) query.set('target', branch.target);
  }
  const res = await fetch(`/api/jira/prompt?${query.toString()}`);
  if (!res.ok) throw new Error(await failureOf(res));
  return res.text();
}

/**
 * `GET /api/jira/refs` — one mapped repo's branches for the launch sheet's picker. `key` marks the ticket's own branches and is left off the query when `null`
 * (the route treats an EMPTY `key` as invalid, so absent and empty are not interchangeable). An unreadable repo is a 200 with `available: false`, not a
 * rejection; this rejects only on a refusal (`<repo> is not mapped`) or a body that is not refs at all.
 */
export async function fetchJiraRefs(repo: string, key: string | null): Promise<JiraRepoRefs> {
  const query = new URLSearchParams({ repo });
  if (key !== null) query.set('key', key);
  const res = await fetch(`/api/jira/refs?${query.toString()}`);
  if (!res.ok) throw new Error(await failureOf(res));
  const body = (await res.json().catch(() => null)) as Partial<JiraRepoRefs> | null;
  if (typeof body !== 'object' || body === null || typeof body.repo !== 'string' || typeof body.available !== 'boolean') throw new Error('malformed response');
  return body as JiraRepoRefs;
}

/**
 * `GET /api/jira/statuses?board=<id>` — the board's workflow statuses for the Status filter. Rejects with the server's sentence, or `malformed response`
 * without a `statuses` array; an entry that is not a `{ name, category }` is dropped rather than failing the read, since the chips are only a convenience.
 */
export async function fetchJiraBoardStatuses(board: string): Promise<JiraIssueStatus[]> {
  const res = await fetch(`/api/jira/statuses?board=${encodeURIComponent(board)}`);
  if (!res.ok) throw new Error(await failureOf(res));
  const body = (await res.json().catch(() => null)) as Unchecked<JiraBoardStatusesPayload> | null;
  if (typeof body !== 'object' || body === null || !Array.isArray(body.statuses)) throw new Error('malformed response');
  return body.statuses.filter(
    (st): st is JiraIssueStatus =>
      typeof st === 'object' && st !== null && typeof st.name === 'string' && st.name !== '' && ['new', 'indeterminate', 'done'].includes(st.category)
  );
}

/** `GET /api/jira/worktrees` — every working tree of every mapped repo. Rejects with the server's sentence, or `malformed response` without both lists. */
export async function fetchJiraWorktrees(): Promise<JiraWorktreesPayload> {
  const res = await fetch('/api/jira/worktrees');
  if (!res.ok) throw new Error(await failureOf(res));
  const body = (await res.json().catch(() => null)) as Partial<JiraWorktreesPayload> | null;
  if (typeof body !== 'object' || body === null || !Array.isArray(body.worktrees) || !Array.isArray(body.unavailable)) throw new Error('malformed response');
  return body as JiraWorktreesPayload;
}

/**
 * `GET /api/jira/projects` — the Jira projects Setup's `Jira project` pickers offer. Rejects with the sentence the page shows under the empty picker: the
 * server's own `{ error }` when it sent one, else the HTTP status; `malformed response` when the body is not a list at all. A row without a string `key`
 * and `name` is dropped rather than failing the read — `parseJiraBoardIssues`'s rule for a list a person picks from, where one bad row must not blank the
 * picker.
 */
export async function fetchJiraProjects(): Promise<JiraProjectRef[]> {
  let res: Response;
  try {
    res = await fetch('/api/jira/projects');
  } catch {
    throw new Error('the project list could not be read — the server did not answer');
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(errorOf(body, `the project list could not be read (HTTP ${res.status})`));
  if (!Array.isArray(body)) throw new Error('the project list could not be read — malformed response');
  return body.filter((r): r is JiraProjectRef => r !== null && typeof r === 'object' && typeof r.key === 'string' && typeof r.name === 'string');
}

/**
 * `POST /api/jira/repo-defaults`. BOTH keys always go out, `null` for unset: the server treats the body as a full replace of the path's entry, so leaving a key
 * off would not mean "keep it" — and a client that sent only the one it edited would have no way to say the other was already empty. Resolves to the entry as
 * stored (the path normalised); rejects with the server's sentence.
 */
export async function saveRepoDefaults(
  path: string,
  base: string | null,
  namePattern: string | null
): Promise<JiraRepoDefaultsWriteResult> {
  const res = await sendJson('/api/jira/repo-defaults', { path, base, namePattern });
  if (!res.ok) throw new Error(await failureOf(res));
  return (await res.json()) as JiraRepoDefaultsWriteResult;
}

// ── The branch choice (Jira repo/branch, spec §5) ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * How stale the last `git fetch` is, as the picker prints it beside the branch list — the list is only as fresh as that fetch, and the sheet never fetches
 * (the server never writes git). `never fetched` for no stamp or one that does not parse. Floors, never rounds up: `59 min` must not read `1 h`. `now` is
 * required, as everywhere in this file. A stamp ahead of `now` (clock skew between the host and the browser) reads `just now`, never a negative age.
 */
export function fetchAgeLine(fetchedAt: string | null, now: number): string {
  if (fetchedAt === null) return 'never fetched';
  const then = Date.parse(fetchedAt);
  if (Number.isNaN(then)) return 'never fetched';
  const ms = Math.max(0, now - then);
  const lead = 'as of last fetch,';
  if (ms < 60_000) return `${lead} just now`;
  if (ms < 3_600_000) return `${lead} ${Math.floor(ms / 60_000)} min ago`;
  if (ms < 48 * 3_600_000) return `${lead} ${Math.floor(ms / 3_600_000)} h ago`;
  return `${lead} ${Math.floor(ms / 86_400_000)} d ago`;
}

/** The launch sheet's branch picker groups, in the order they are drawn. */
const BRANCH_GROUPS = ['this ticket', 'worktrees', 'local', 'remote'] as const;

/**
 * The launch sheet's branch picker options, grouped and filtered. A big repo lists hundreds of `origin/*` branches, and one alphabetical `other branches`
 * group buried the few a person actually works on — so the groups are the ticket's own branches, then branches another tree holds (`worktrees`: the mapped
 * checkout's own branch is `local`, since Continue refuses it anyway), then the rest of the local branches, then the ones that exist only on `origin`. Inside
 * a group the server's order stands (ticket branches newest first, the rest by name).
 *
 * `filter` is what the person typed in the picker's search field: every whitespace-separated term must be a case-insensitive substring of the name, so
 * `feat 266` finds `feature/timify-26664-bm-contacts-export`. A blank filter keeps every branch. Filtering never changes the choice — the caller keeps the
 * current value visible even when it no longer matches.
 */
export function branchPickerOptions(
  branches: readonly JiraRefBranch[],
  repo: string,
  filter: string
): { value: string; label: string; group: (typeof BRANCH_GROUPS)[number] }[] {
  const terms = filter.toLowerCase().split(/\s+/).filter((t) => t !== '');
  const groupOf = (b: JiraRefBranch): (typeof BRANCH_GROUPS)[number] =>
    b.ticket ? 'this ticket' : b.worktree !== null && b.worktree !== repo ? 'worktrees' : b.local ? 'local' : 'remote';
  const matched = branches.filter((b) => terms.every((t) => b.name.toLowerCase().includes(t)));
  return BRANCH_GROUPS.flatMap((group) =>
    matched.filter((b) => groupOf(b) === group).map((b) => ({ value: b.name, label: b.name, group }))
  );
}

/**
 * What the launch sheet opens with for `action` (spec §5.2). `context` writes no code, so it needs no branch: `none`. Anything else continues on the first
 * `ticket` branch — the server sorts the ticket's own branches first, newest commit first, so "first" is "newest" — and only with none of those starts a `new`
 * one, named from the repo's stored pattern (else `DEFAULT_NAME_PATTERN`) and cut from the repo's default base. Unavailable or unread refs leave the stored
 * base as the one hint there is. `base` is `''` for the modes that do not use it, and for a repo whose default base is unknown — the sheet then asks.
 *
 * A ticket branch the mapped checkout itself holds (`mainBranch`) is skipped for the next one, and with none left the sheet opens on New: `branchRefusal`
 * refuses Continue on that branch, so pre-selecting it would open the sheet on a choice it will not launch (Ruling 15).
 */
export function branchSheetDefaults(
  action: JiraAction,
  refs: JiraRepoRefs | null,
  key: string,
  summary: string,
  defaults: JiraRepoDefaults | undefined
): { mode: 'new' | 'continue' | 'none'; branch: string; base: string } {
  if (action === 'context') return { mode: 'none', branch: '', base: '' };
  const existing = refs !== null && refs.available ? refs.branches.find((b) => b.ticket && b.name !== refs.mainBranch) : undefined;
  if (existing !== undefined) return { mode: 'continue', branch: existing.name, base: '' };
  const branch = renderBranchPattern(defaults?.namePattern ?? DEFAULT_NAME_PATTERN, key, slugOf(summary));
  const base = refs !== null && refs.available ? (refs.defaultBase ?? '') : (defaults?.base ?? '');
  return { mode: 'new', branch, base };
}

/**
 * The sheet's pre-Start checks on the branch field, the same rules the server and `jira.mjs worktree` enforce — said before the click instead of after. `null`
 * is "nothing to say". Order: Table A first (a malformed name makes every later check meaningless), then, for `new`, the key (Table B) and whether the name is
 * already listed — which carries `offerContinue`, so the sheet can offer the switch the server's own 409 words as `switch to Continue` — and, for `continue`,
 * whether the mapped checkout holds it (git refuses a second checkout of one branch, and the session must not run in the person's own tree). `continue` does
 * not need the key: continuing a branch someone else named is the point. Unavailable refs make no state checks — there is nothing to compare against.
 *
 * `base`, when given, is a `new` branch's base and is checked between the name and the key — the order `parseBranchChoice` checks them in, so the sheet says
 * the sentence the server would: `''` is the server's own `base is required for a new branch`, a malformed one `base <problem>` (Ruling 16). It is checked
 * with or without refs, because a typed base in the unavailable form is exactly where a bad one comes from. Omitted, there is no base check at all — a
 * caller judging only the name keeps working.
 */
export function branchRefusal(
  mode: 'new' | 'continue' | 'none',
  branch: string,
  key: string,
  refs: JiraRepoRefs | null,
  base?: string
): { text: string; offerContinue: boolean } | null {
  if (mode === 'none') return null;
  const problem = branchNameProblem(branch);
  if (problem !== null) return { text: `branch ${problem}`, offerContinue: false };
  if (mode === 'new') {
    if (base !== undefined) {
      if (base === '') return { text: 'base is required for a new branch', offerContinue: false };
      const baseProblem = branchNameProblem(base);
      if (baseProblem !== null) return { text: `base ${baseProblem}`, offerContinue: false };
    }
    if (!branchCarriesKey(branch, key)) return { text: `branch must carry ${key}`, offerContinue: false };
    if (refs !== null && refs.available && refs.branches.some((b) => b.name === branch)) return { text: `${branch} exists`, offerContinue: true };
    return null;
  }
  if (refs !== null && refs.available && refs.mainBranch === branch) {
    return { text: `${branch} is checked out in the mapped checkout ${refs.repo}`, offerContinue: false };
  }
  return null;
}

/**
 * What the launch sheet's Branch section holds while the person edits it: every mode's fields at once, so flipping New → Continue → New gives back the name
 * they typed rather than re-rendering the pattern over it. `target` is the branch Continue work lands in as the field shows it — the MR's target and the
 * review's base (#567) — `''` for "the repository's default branch".
 * `branchChoiceOf` is what leaves the sheet; this never does.
 */
export interface BranchDraft {
  mode: 'new' | 'continue' | 'none';
  newBranch: string;
  base: string;
  continueBranch: string;
  openMr: boolean;
  review: boolean;
  target: string;
}

/**
 * The ticket's last launch (#503): the most recent link for `key` by `startedAt`, or `null`. Every `how` counts — a session found by its branch is still the
 * previous session on this ticket — and so does an ended one: the question is "what did the last session on this ticket use", not "what is running", so
 * recency wins over liveness. An unparseable `startedAt` sorts last rather than throwing; on a tie the first in the payload's order stands.
 */
export function lastJiraLink<T extends Pick<JiraLink, 'key' | 'startedAt'>>(links: readonly T[], key: string): T | null {
  const at = (l: T): number => {
    const ms = Date.parse(l.startedAt);
    return Number.isNaN(ms) ? -Infinity : ms;
  };
  let best: T | null = null;
  for (const l of links) if (l.key === key && (best === null || at(l) > at(best))) best = l;
  return best;
}

/**
 * The launch sheet's one quiet line when it took anything from the ticket's last session (#503): `Prefilled from the last session · 2h ago`, the age on
 * `elapsedSince`'s ladder — the one the Jira session cards print `startedAt` with. Its `now` rung reads `just now`, since `now ago` is not a phrase, and an
 * unparseable stamp drops the age rather than printing a wrong one.
 */
export function prefilledLine(startedAt: string, now: number): string {
  const age = elapsedSince(startedAt, now);
  const lead = 'Prefilled from the last session';
  if (age === null) return lead;
  return `${lead} · ${age === 'now' ? 'just now' : `${age} ago`}`;
}

/**
 * Whether the launch sheet's branch draft opens on the last session's branch (#503): never for `context`, which writes no code and opens on No branch; only
 * against refs that were read, since unread refs cannot say the branch still exists; and only for a branch that IS listed and is not the mapped checkout's
 * own, because `branchRefusal` refuses a Continue on that one — the same reason `branchSheetDefaults` skips it (Ruling 15). Anything else falls back to the
 * draft without a preference, so a branch deleted since the session ended costs nothing.
 */
export function preferredBranchApplies(action: JiraAction, refs: JiraRepoRefs | null, preferred: string | null): boolean {
  if (action === 'context' || preferred === null || preferred === '') return false;
  if (refs === null || !refs.available) return false;
  return preferred !== refs.mainBranch && refs.branches.some((b) => b.name === preferred);
}

/**
 * The draft the sheet opens with (spec §5.3):`branchSheetDefaults` decides the mode, and the two modes it did not pick are filled anyway, as they would open
 * if picked — New from the pattern and the default base (the same call with the ticket's branches taken away, so one derivation names both), Continue on the
 * first ticket branch the mapped checkout does not hold, else nothing. The target (the MR's and the review's, #567) opens on the repo's default base — the
 * stored one when refs could not be read — and the Open MR switch always opens off (spec §5.6) while Review before finishing opens ON — a review before the
 * work is called done is the default, and turning it off is the person's explicit choice.
 *
 * `preferred` is the branch the ticket's last session used (#503), passed only when that session ran in the repository this draft is for. When
 * `preferredBranchApplies`, the draft opens on Continue on it — even if that session launched with New, since its branch exists now — and is otherwise
 * exactly the draft without one.
 */
export function branchDraft(
  action: JiraAction,
  refs: JiraRepoRefs | null,
  key: string,
  summary: string,
  defaults: JiraRepoDefaults | undefined,
  preferred: string | null = null
): BranchDraft {
  const picked = branchSheetDefaults(action, refs, key, summary, defaults);
  const bare = refs !== null && refs.available ? { ...refs, branches: [] } : refs;
  const fresh = branchSheetDefaults('execute', bare, key, summary, defaults);
  const ticket = refs !== null && refs.available ? refs.branches.find((b) => b.ticket && b.name !== refs.mainBranch) : undefined;
  // The ticket's last session's branch (#503) overrides only the mode and the Continue field: New and its base keep their own derivation, so flipping to New
  // still shows the pattern name rather than an empty field.
  const prefer = preferredBranchApplies(action, refs, preferred);
  return {
    mode: prefer ? 'continue' : picked.mode,
    newBranch: fresh.branch,
    base: fresh.base,
    continueBranch: prefer && preferred !== null ? preferred : picked.mode === 'continue' ? picked.branch : (ticket?.name ?? ''),
    openMr: false,
    review: true,
    target: refs !== null && refs.available ? (refs.defaultBase ?? '') : (defaults?.base ?? '')
  };
}

/**
 * The choice the draft stands for. `review` is `execute`'s alone too, and only with a branch — `mode: 'none'` carries none, and a skill's prompt has no finish
 * step to review before. `openMr` is `execute`'s alone (a skill's prompt is its template, with no commit rule to amend — spec §5.6), and `target`
 * rides only with Continue and the MR or the review on, because the server refuses it anywhere else; a blank target is `null`, "the repository's default
 * branch". It rides with the review alone because it is the base the review diffs against (#567): without it a Continue branch cut from `develop` would be
 * reviewed against `origin/HEAD`, with `develop`'s own commits in the diff. A CodeRabbit `review` action never reaches here with `review` on — it is not
 * `execute`.
 */
export function branchChoiceOf(draft: BranchDraft, action: JiraAction): JiraBranchChoice {
  const openMr = action === 'execute' && draft.openMr;
  const review = action === 'execute' && draft.review;
  if (draft.mode === 'none') return { mode: 'none' };
  if (draft.mode === 'new') return { mode: 'new', branch: draft.newBranch, base: draft.base, openMr, review };
  return { mode: 'continue', branch: draft.continueBranch, openMr, review, target: (openMr || review) && draft.target !== '' ? draft.target : null };
}

/**
 * The choice as `POST /api/agents/dispatch-jira`'s five flat fields — the same rule `fetchJiraPrompt` follows on its query: each field only with the mode it
 * belongs to, because the server refuses a stray one (`base is only for a new branch`) rather than ignoring it. `openMr` and `review` go out as the booleans they are.
 */
export function branchDispatchFields(choice: JiraBranchChoice): Pick<JiraDispatchRequest, 'mode' | 'branch' | 'base' | 'openMr' | 'review' | 'target'> {
  if (choice.mode === 'none') return { mode: 'none' };
  if (choice.mode === 'new') return { mode: 'new', branch: choice.branch, base: choice.base, openMr: choice.openMr, review: choice.review };
  return { mode: 'continue', branch: choice.branch, openMr: choice.openMr, review: choice.review, ...(choice.target !== null ? { target: choice.target } : {}) };
}

/**
 * The sheet's one refusal for a draft: `branchRefusal` on the mode's own branch (and, for New, its base), then a TYPED target — only the unavailable form
 * has a text field for it, the select offers listed names only — checked like any name (`target <problem>`), since the server would refuse it with that
 * sentence. A blank target is not a problem: it means the repository's default. Continue with nothing chosen says so in the select's own words (`choose…`)
 * rather than as Table A's `branch is empty`.
 */
export function draftRefusal(
  draft: BranchDraft,
  action: JiraAction,
  key: string,
  refs: JiraRepoRefs | null
): { text: string; offerContinue: boolean } | null {
  const choice = branchChoiceOf(draft, action);
  if (choice.mode === 'none') return null;
  if (choice.mode === 'continue' && choice.branch === '') return { text: 'choose a branch to continue', offerContinue: false };
  const refused = branchRefusal(choice.mode, choice.branch, key, refs, choice.mode === 'new' ? choice.base : undefined);
  if (refused !== null) return refused;
  if (choice.mode === 'continue' && choice.target !== null) {
    const problem = branchNameProblem(choice.target);
    if (problem !== null) return { text: `target ${problem}`, offerContinue: false };
  }
  return null;
}

/** The trees a ticket has open: not a repo's own working tree, on a branch that carries the key (`timify-1234` is not `TIMIFY-123`). By repo, then path. */
export function ticketWorktrees(key: string, payload: JiraWorktreesPayload): JiraWorktree[] {
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return payload.worktrees
    .filter((t) => !t.main && t.branch !== null && branchCarriesKey(t.branch, key))
    .sort((a, b) => cmp(a.repo, b.repo) || cmp(a.path, b.path));
}

/**
 * Every tree a mapped path has open beside its own checkout — Setup's per-repo list (M7, final review). Unlike `ticketWorktrees` it reads no key: a
 * Continue on a branch that carries none (`develop`, `hotfix/login`) makes a tree no card can ever claim, and this list is where it is still seen and still
 * removable. A detached tree is listed too, for the same reason. By path. The payload's `repo` is the mapped path as stored, so equality is the match.
 */
export function repoWorktrees(repo: string, payload: JiraWorktreesPayload): JiraWorktree[] {
  return payload.worktrees.filter((t) => !t.main && t.repo === repo).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The live key a tree belongs to, if any — Setup has no single issue to ask about, so it asks every live key whether the tree's branch carries it, in key
 * order. `null` for a detached tree or a key-less branch: the board cannot tie such a tree to a session, which is what `Remove`'s own title already warns.
 */
export function treeLiveKey(tree: JiraWorktree, liveKeys: readonly string[]): string | null {
  if (tree.branch === null) return null;
  const branch = tree.branch;
  return [...liveKeys].sort().find((k) => branchCarriesKey(branch, k)) ?? null;
}

/**
 * Whether a Continue choice names a branch the card will never find its tree by (M7): a non-empty branch that does not carry the issue's key. Not a refusal
 * — the server and the tool accept it — only the launch sheet's one-line hint that the tree is listed under its repository in Setup, and nowhere else.
 */
export function continueOffTicket(choice: JiraBranchChoice, key: string): boolean {
  return choice.mode === 'continue' && choice.branch.trim() !== '' && !branchCarriesKey(choice.branch.trim(), key);
}

/**
 * The command a person pastes to remove a tree: the board never writes git, so Setup and the modal hand over the line instead. Never `--force` — git then
 * refuses a tree with uncommitted work, which is exactly the refusal a person wants to see before throwing that work away. Both paths are quoted: a repo
 * under `/my repos/` or a name with `'` in it must survive the shell.
 */
export function removeCommand(t: JiraWorktree): string {
  return `git -C ${shellQuote(t.repo)} worktree remove ${shellQuote(t.path)}`;
}

/**
 * A refusal from an agents route: the server's sentence as `message`, plus the `half` its 409 named when a review's dispatch finds a session live on the MR's
 * branch (`'trigger'` — the half the sheet should now offer). The sheet reads the field, never the sentence, to switch (spec §5, "409 switch"); every other
 * refusal leaves `half` undefined.
 */
export class AgentsRefusal extends Error {
  constructor(
    message: string,
    readonly half?: ReviewHalf
  ) {
    super(message);
    this.name = 'AgentsRefusal';
  }
}

/** POSTs `body` as JSON to an agents route and resolves to its parsed 200; a refusal rejects with the server's sentence (`failureOf`) as an `AgentsRefusal`. */
async function postAgents<T>(path: string, body: unknown): Promise<T> {
  const res = await sendJson(path, body);
  if (!res.ok) {
    const refusal: unknown = await res.json().catch(() => null);
    const half = typeof refusal === 'object' && refusal !== null && (refusal as { half?: unknown }).half === 'trigger' ? 'trigger' : undefined;
    throw new AgentsRefusal(errorOf(refusal, `HTTP ${res.status}`), half);
  }
  return (await res.json()) as T;
}

/**
 * Why the launch sheet's EDITED prompt cannot be sent, or `null` when it can — the dispatch route's own two refusals in its words, so Start is disabled with
 * the sentence the server would answer. Blank is whitespace only (the route trims before it checks); the cap counts UTF-16 units, as the route's `.length` does.
 */
export function editedPromptProblem(text: string): string | null {
  if (text.trim() === '') return 'the prompt is empty';
  if (text.length > JIRA_PROMPT_MAX) return 'prompt too long';
  return null;
}

/** `POST /api/agents/dispatch-jira` — the launch sheet's Start. Rejects with the server's sentence (a 409 for a key that already has a live session, say). */
export function dispatchJira(req: JiraDispatchRequest): Promise<JiraDispatchResult> {
  return postAgents<JiraDispatchResult>('/api/agents/dispatch-jira', req);
}

/**
 * `POST /api/agents/jira-stop` — Stop one named session: a ticket can hold several live ones, so the body names which. Resolves when the dashboard accepted it;
 * rejects with the server's sentence (a 409 for a session id that is not live on the key, say).
 */
export async function stopJira(key: string, sessionId: string): Promise<void> {
  await postAgents<{ ok: true }>('/api/agents/jira-stop', { key, sessionId });
}

/**
 * `GET /api/jira/sessions` — every link, live and ended. `open` adds `?open=1`, which is the Jira section saying a page is on screen (what quickens the
 * server's reconciler); the rail badge's own read leaves it off. Rejects with `failureOf`'s sentence, or `malformed response` for a body without `links`.
 */
export async function fetchJiraSessions(open: boolean): Promise<JiraSessionsPayload> {
  const res = await fetch(open ? '/api/jira/sessions?open=1' : '/api/jira/sessions');
  if (!res.ok) throw new Error(await failureOf(res));
  const body: unknown = await res.json().catch(() => null);
  if (typeof body !== 'object' || body === null || !Array.isArray((body as { links?: unknown }).links)) throw new Error('malformed response');
  return body as JiraSessionsPayload;
}

/** `POST /api/agents/jira-unlink` — drop one `branch` link (C9). A `run` link is refused with a 409 and the server's sentence. */
export async function unlinkJira(key: string, sessionId: string): Promise<void> {
  await postAgents<{ ok: true }>('/api/agents/jira-unlink', { key, sessionId });
}

/** `POST /api/agents/jira-open-desktop` — the dashboard's own hand-over to the Desktop app, guarded there (C2). Rejects with the server's sentence. */
export async function openDesktopJira(sessionId: string): Promise<void> {
  await postAgents<{ ok: true }>('/api/agents/jira-open-desktop', { sessionId });
}

/**
 * The launch a mention's `Draft a reply` makes, with no sheet (plan ruling R3): the launch sheet's defaults for model, effort and permission, remote control
 * on, and no `surface` (a dashboard launch). `mode`, `assign` and `transitionId` are sent EXPLICITLY, as `'none'`, `false` and `null`: the server refuses a
 * `reply` body that omits them or carries anything else (ruling R2), so a read-only drafting session can never get a worktree, an assign, a transition or an
 * edited prompt — which could carry thread text — from this call.
 */
export function dispatchReply(
  key: string,
  repo: string,
  settings: Pick<Settings, 'dispatchDefaultModel' | 'dispatchDefaultEffort' | 'jiraDefaultPermission'>
): Promise<JiraDispatchResult> {
  const { dispatchDefaultModel: model, dispatchDefaultEffort: effort } = settings;
  return dispatchJira({
    key,
    repo,
    action: 'reply',
    assign: false,
    transitionId: null,
    mode: 'none',
    ...(model === '' ? {} : { model }),
    ...(effort === '' ? {} : { effort }),
    permissionMode: defaultModeFor('reply', settings.jiraDefaultPermission),
    remoteControl: true
  });
}

/**
 * The repos the reply picker offers: the project's own, in `jira.json` order, then every other mapped repo, each once. An unmapped project therefore gets
 * every mapped repo (a ticket's project need not be mapped for a read-only draft), and nothing mapped gives `[]` — the modal then says there is no repo.
 */
export function replyRepos(projectKey: string, repos: Record<string, string[]>): string[] {
  const own = repos[projectKey] ?? [];
  const rest = Object.entries(repos)
    .filter(([k]) => k !== projectKey)
    .flatMap(([, list]) => list);
  return [...new Set([...own, ...rest])];
}
