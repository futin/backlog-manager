import { elapsedSince, formatCreated } from './item-age';
import { countdownReading, pollAge, pollProgress, type PollReading } from './tracker';
import { DEFAULT_NAME_PATTERN, branchCarriesKey, branchNameProblem, renderBranchPattern, shellQuote, slugOf } from '../../../shared/jira-branch';
import { JIRA_PROMPT_MAX, SYNC_INTERVALS } from '../../../shared/types';
import type {
  JiraAccess,
  JiraAction,
  JiraBoard,
  JiraBoardStatus,
  JiraBranchChoice,
  JiraDispatchRequest,
  JiraIssue,
  JiraLink,
  JiraParentRef,
  JiraProjectRef,
  JiraRefBranch,
  JiraRepoDefaults,
  JiraRepoRefs,
  JiraStatusCategory,
  JiraStatusPayload,
  JiraWorktree,
  JiraWorktreesPayload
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
 * Why the launch sheet's EDITED prompt cannot be sent, or `null` when it can — the dispatch route's own two refusals in its words, so Start is disabled with
 * the sentence the server would answer. Blank is whitespace only (the route trims before it checks); the cap counts UTF-16 units, as the route's `.length` does.
 */
export function editedPromptProblem(text: string): string | null {
  if (text.trim() === '') return 'the prompt is empty';
  if (text.length > JIRA_PROMPT_MAX) return 'prompt too long';
  return null;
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
