import { elapsedSince, formatCreated } from './item-age';
import type { JiraBoard, JiraIssue, JiraParentRef, JiraStatusCategory } from '../../../shared/types';

/**
 * jira.ts — what the client says about Jira (Jira phase 2, spec §6). The one home of every derivation the Jira board, its modal, Setup and the rail chip
 * print, like `lib/tracker.ts` is for GitHub: five surfaces describing one board five ways on one screen is what this file exists to prevent.
 *
 * Nothing here reads a clock of its own. `now` is a REQUIRED parameter wherever an age is printed, with no `Date.now()` default — `tracker.ts`'s rule and
 * its reason: a default is how the next call site reads its own clock without noticing, and then one surface ages two readings against two instants.
 * Every poll or check age goes through `pollAge`, so a Jira poll reads `12 s` and `4m` exactly as a GitHub one does (a card's age is `elapsedSince`'s own
 * reading), and a board not swept yet reads `not polled yet` wherever an age would be — never `NaN`, never `0 s`, which is the opposite claim.
 *
 * Since #696 "this file" is a family: this module keeps the constants, the columns and the card, and every other job lives in a flat `lib/jira-<job>.ts`
 * beside it — `jira-lanes` (the parent walk, lanes and folds), `jira-copy` (sentences), `jira-boards` (meters and picks), `jira-filters`, `jira-moves`,
 * `jira-actions` (the Run chip and the launch sheet's action), `jira-branch-choice` and `jira-api`, the one module that calls the network. The rules above
 * hold for all of them. Callers import each name from its own home; nothing here re-exports.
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
export const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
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

/**
 * An off-board parent's `↗` (parent-lanes spec §3.2): `https://<site>/browse/<KEY>`, composed as `stubIssue` composes a stub's url — or `null` while the
 * status has not said the site, which draws no link rather than a relative one.
 */
export function browseUrl(site: string, key: string): string | null {
  return site === '' ? null : `https://${site}/browse/${key}`;
}
