import { needsYou } from '../../../shared/jira-sessions';
import { JIRA_BUILTIN_LABELS, isJiraBuiltin, jiraActionParam, type JiraIssue, type JiraLiveSession, type JiraParentRef, type JiraSessionsPayload, type JiraSkillGroup } from '../../../shared/types';
import type { JiraLanes } from './jira-lanes';
import { projectLabel } from './project-label';
import { deckGroup, deckOrder, type DeckGroup } from './jira-deck';
import { elapsedSince } from './item-age';
import { runLabel, sessionDuration, type SessionLink } from './jira-sessions';
import { MONTHS, withinZonedWeek, zonedDayClock, zonedParts } from './time-zone';

/**
 * jira-list.ts — what the Sessions page's session table draws: one row per session, live above ended, filtered and counted (Jira sessions spec §7.2, C7; DESIGN.md
 * §8.9.1). Pure apart from `rowOpens`, which reads DOM nodes, and the one home of these derivations — `JiraSessionList` draws what `buildListRows` and `applyListFilters` return, so no component holds a
 * copy of "which sessions are in scope", "which ended rows the window hides" or "which row comes first".
 *
 * **A row is a session, not a ticket.** The identity is the pair, `${key}:${sessionId}` — the deck's — because one session can be linked to several tickets
 * (`/jira link` twice, a branch carrying two keys) and two rows must not share a React key. That is also why a ticket two boards both hold gives ONE row with
 * All tickets on: rows come from the links, never from a board, so no board can contribute a second copy. A Starting row is the exception to "from the links":
 * a reservation has no link until the dashboard answers (`GET /api/jira/sessions` never carries one), so it is built from the status's `live[key]` entry,
 * exactly as the deck and Detail do, and its id is `starting:<KEY>`.
 *
 * **Scope is the board's keys, or every link.** By default a row belongs to the List when its ticket is on the picked board's LOADED list (any issue the board
 * holds, whatever its depth in the lanes); All tickets widens that to every link, and a ticket the board does not hold is drawn from the link's
 * `snapshot` (`stubIssue`), the ticket as it stood when the link was made — the one reason the store keeps it. **One more key is in scope by default: the
 * parent of a sub-task the board holds** (`via`). `Run on` (#499) starts a session on a sub-task's parent story — the team assigns the sub-task but the story
 * owns the branch — and links it to the PARENT's key; that story is usually on no board, so without this the person's own running session vanished from a
 * page scoped to their board. The condition is the toggle's own, `type.subtask` with a parent, so a story's epic does not pull the epic's sessions in. The
 * row stays the parent's (its key, its snapshot, Detail opens the parent) and carries the sub-task's key only as the `via` mark, kept with All tickets on too.
 *
 * **The window is for the Ended group, and only the Ended group** (§7.2): a live session is never hidden by age, however long ago it started — a session that
 * has been running for ten days is the one a person most needs to see — and an ended row is judged on `endedAt` alone, never on when it started, so a session
 * that ran for a week and finished an hour ago is "an hour ago". An ended row whose `endedAt` does not parse is judged on `since` instead, and one where
 * neither parses is never windowed out and sorts after every dated row (#587): reading it as epoch 0 hid it from every bounded window, and the Board's own
 * rule (`isStale`) is that an unparseable stamp reads as fresh, never as gone.
 */

export type ListChip = 'all' | 'needs-you' | 'working' | 'ended';
export const LIST_CHIPS: readonly ListChip[] = ['all', 'needs-you', 'working', 'ended'];

export type ListWindow = '24h' | '7d' | '30d' | 'all';
const HOUR_MS = 3_600_000;
/** Declaration order is the select's order. `ms` is how far back an ended session's `endedAt` may be; `null` is no limit. */
export const LIST_WINDOWS: readonly { value: ListWindow; label: string; ms: number | null }[] = [
  { value: '24h', label: '24 h', ms: 24 * HOUR_MS },
  { value: '7d', label: '7 d', ms: 7 * 24 * HOUR_MS },
  { value: '30d', label: '30 d', ms: 30 * 24 * HOUR_MS },
  { value: 'all', label: 'All', ms: null }
];
export const DEFAULT_LIST_WINDOW: ListWindow = '7d';

/** The List's own filters — the ones the rail badge (C4) and a reload must be able to set from outside the page, so they live in `hooks/useJiraListFilters`. */
export interface ListFilters {
  chip: ListChip;
  /** A repo's basename (what the column shows), or `null` for any. */
  repo: string | null;
  /** A `runKey`, or `null` for any. */
  run: string | null;
  window: ListWindow;
  allTickets: boolean;
}

export const DEFAULT_LIST_FILTERS: ListFilters = { chip: 'all', repo: null, run: null, window: DEFAULT_LIST_WINDOW, allTickets: false };

/** One row of the List. */
export interface ListRow {
  /** `${key}:${sessionId}`, or `starting:${key}` for a reservation. */
  id: string;
  key: string;
  state: SessionLink['state'];
  group: DeckGroup;
  /** In the Ended group: the link carries an `endedAt`, or the server derived `ended`. */
  ended: boolean;
  /** The ticket as the board holds it, or `stubIssue`'s reading of the link's snapshot when the board does not. */
  issue: JiraIssue;
  /** Whether the ticket is on the picked board's loaded list — a stub's Detail has no fold to hand its Children tree. */
  onBoard: boolean;
  /**
   * For a ticket NOT on the board: the first sub-task on the board whose parent it is (board order), which is what put the row in scope with All tickets
   * off. `null` on the board, and for an off-board ticket no board sub-task points up at.
   */
  via: string | null;
  link: SessionLink | null;
  starting: JiraLiveSession | null;
  repo: string;
  branch: string | null;
  startedAt: string;
  endedAt: string | null;
  /** When this server first saw the session in this state; a reservation's is its `startedAt`. */
  since: string;
}

/**
 * What `snapshot.type` (a bare name) says about a type's glyph: Jira's own sub-task and epic names. The snapshot kept no level or flag, so this is a reading
 * of a name — a team's custom "Initiative" draws the plain task square — and the glyph is the only thing it feeds; nothing acts on a stub's type.
 */
function stubType(name: string): JiraIssue['type'] {
  const subtask = /^sub-?task$/i.test(name);
  return { name, level: subtask ? -1 : /^epic$/i.test(name) ? 1 : 0, subtask };
}

/**
 * A ticket the board does not hold, drawn from its link's snapshot (§5): the summary and type it had when the link was made. Detail needs only `key` from the
 * issue it is handed — it fetches the ticket fresh — so the rest is the least that satisfies the type: the project from the key's prefix, the status unknown
 * (an empty name, the `new` category), and no assignee. `site` makes the Jira URL when the shell knows it.
 */
export function stubIssue(key: string, snapshot: { summary: string; type: string; parentKey: string | null }, site: string): JiraIssue {
  const project = key.replace(/-\d+$/, '');
  return {
    key,
    id: '',
    url: site === '' ? '' : `https://${site}/browse/${key}`,
    summary: snapshot.summary,
    project: { key: project, name: project },
    type: stubType(snapshot.type),
    status: { name: '', category: 'new' },
    priority: null,
    assignee: null,
    reporter: null,
    parent: snapshot.parentKey === null ? null : { key: snapshot.parentKey, summary: '', type: null, status: null },
    subtasks: 0,
    labels: [],
    sprint: null,
    created: '',
    updated: '',
    resolved: null
  };
}

/**
 * An off-board lane's parent as an issue, for its Agents-deck card (`.claude/DESIGN.md` §8.9.1): Timify
 * names a sub-task's branch — and so its session link — after the PARENT, which no loaded list holds; the board draws it only as the lane head a card
 * names. It is `stubIssue`'s shape, built from the lane's stub rather than a link snapshot, so the stub's own type and status objects stand in for the
 * snapshot's bare name — no glyph is re-read from a name when the board already holds the real one. Nothing is invented: a null type reads as `stubType('')`
 * (the plain square, as a Sessions-page stub of unknown type draws), a null status as `stubIssue`'s unknown one, and an empty summary shows the key, as the
 * lane header does. `parent` is null because nothing on this board says what is above an off-board lane — it is a root. Detail, which a title click opens,
 * needs only the key and fetches the ticket fresh, so the deck never reads the off-board parent itself.
 */
export function offBoardIssue(ref: JiraParentRef, site: string): JiraIssue {
  const base = stubIssue(ref.key, { summary: ref.summary === '' ? ref.key : ref.summary, type: '', parentKey: null }, site);
  return { ...base, type: ref.type ?? base.type, status: ref.status ?? base.status };
}

/**
 * Every off-board lane head as an issue, in lane order — the extra keys `boardAgents` counts for the deck. Off lanes are always roots (`laneBoard`), so the
 * top level is the whole walk. A lane whose stub is null contributes no key: an off lane exists because a card names it, so this never fires today, but a key
 * with nothing to draw would be a card with nothing on it.
 */
export function offBoardLaneIssues(lanes: JiraLanes, site: string): JiraIssue[] {
  const out: JiraIssue[] = [];
  for (const lane of lanes.lanes) {
    if (lane.kind === 'off' && lane.stub !== null) out.push(offBoardIssue(lane.stub, site));
  }
  return out;
}

/**
 * Parent key → the first sub-task on the board under it, in board order. Only `type.subtask` issues count — `Run on`'s own condition (`JiraRunMenu`) — so a
 * story's epic is never a parent here; a parent the board itself holds never reaches the lookup, since an on-board key is in scope on its own.
 */
function subtaskParents(board: ReadonlyMap<string, JiraIssue>): Map<string, string> {
  const out = new Map<string, string>();
  for (const i of board.values()) {
    if (i.type.subtask && i.parent !== null && !out.has(i.parent.key)) out.set(i.parent.key, i.key);
  }
  return out;
}

/**
 * Every session the List could draw, before any filter: the links with an id (ended ones too), then the status's Starting reservations. `board` is the loaded
 * list keyed by ticket (every issue, folded or not); `allTickets` widens the scope past the board and the board's sub-tasks' parents. Deduped by row id, so a payload that somehow repeats a pair draws it once.
 *
 * A live link that needs the reader (`needsYou`) is in scope whatever the board: the rail's badge counts exactly those across every ticket
 * (`needsYouCount`), so a board-only List drew a `1` on the rail over a page with nothing to answer — a reply draft on a mentioned ticket that is on no
 * board was the case that surfaced it. Only that set widens; a working or ended session off the board still waits for All tickets.
 */
export function buildListRows(
  payload: JiraSessionsPayload | null,
  live: Readonly<Record<string, JiraLiveSession>>,
  board: ReadonlyMap<string, JiraIssue>,
  allTickets: boolean,
  site: string
): ListRow[] {
  const seen = new Set<string>();
  const rows: ListRow[] = [];
  const viaOf = subtaskParents(board);
  for (const link of payload?.links ?? []) {
    if (link.sessionId === null) continue;
    const onBoard = board.has(link.key);
    const via = onBoard ? null : (viaOf.get(link.key) ?? null);
    const waitsOnYou = link.endedAt === null && needsYou(link.state);
    if (!onBoard && via === null && !allTickets && !waitsOnYou) continue;
    const id = `${link.key}:${link.sessionId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id,
      key: link.key,
      state: link.state,
      group: deckGroup(link.state),
      ended: link.endedAt !== null || link.state === 'ended',
      issue: board.get(link.key) ?? stubIssue(link.key, link.snapshot, site),
      onBoard,
      via,
      link,
      starting: null,
      repo: link.repo,
      branch: link.branch,
      startedAt: link.startedAt,
      endedAt: link.endedAt,
      since: link.stateSince
    });
  }
  for (const [key, session] of Object.entries(live)) {
    if (!session.starting) continue;
    const onBoard = board.has(key);
    const via = onBoard ? null : (viaOf.get(key) ?? null);
    if (!onBoard && via === null && !allTickets) continue;
    const id = `starting:${key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id,
      key,
      state: 'starting',
      group: 'other',
      ended: false,
      // A reservation off the board has no snapshot; the session's own name is the only words the status has for it.
      issue: board.get(key) ?? stubIssue(key, { summary: session.name, type: 'Task', parentKey: null }, site),
      onBoard,
      via,
      link: null,
      starting: session,
      repo: session.repo,
      branch: null,
      startedAt: session.startedAt,
      endedAt: null,
      since: session.startedAt
    });
  }
  return rows;
}

/**
 * What a link's Run filter groups by: the action for a Run ▾ link (`execute`, `context`, `skill:<id>`), and `branch` / `manual` for a detected or hand-made one,
 * which have no action — their `name` is the session's own title, which would be one filter option per session. `null` for a reservation: the status does not
 * carry its action, so it matches no Run pick and shows only under "any".
 */
export function runKey(row: Pick<ListRow, 'link'>): string | null {
  const link = row.link;
  if (link === null) return null;
  if (link.action === null) return link.how;
  return jiraActionParam(link.action);
}

/**
 * Each Run key's representative link: the link of the row with that key whose `startedAt` is newest — ties, and stamps that do not parse, to the first in
 * input order. A skill option is named from it, so a skill renamed between two Runs reads by its most recent spawn-time name, the one a reader most likely
 * remembers (#739). Built once per `applyListFilters` call.
 */
function representativeLinks(rows: readonly ListRow[]): Map<string, SessionLink> {
  const best = new Map<string, { link: SessionLink; at: number }>();
  for (const row of rows) {
    const key = runKey(row);
    if (key === null || row.link === null) continue;
    const parsed = Date.parse(row.startedAt);
    const at = Number.isNaN(parsed) ? -Infinity : parsed;
    const held = best.get(key);
    if (held === undefined || at > held.at) best.set(key, { link: row.link, at });
  }
  return new Map([...best].map(([key, { link }]) => [key, link]));
}

/**
 * A Run filter option's words. `branch`, `manual` and the built-ins keep their own: a built-in stays `JIRA_BUILTIN_LABELS[key]` even when its representative
 * link is a trigger-only review, because the `review` key groups both kinds and must not be named for one of them. A `skill:` option is `runLabel` on its
 * representative link (#739) — the words its rows read — so a deleted skill's option says `deleted skill` (it said the bare `s_…` id) and a renamed one says
 * the spawn-time name its rows carry, not today's Settings.
 */
function runOptionLabel(key: string, link: SessionLink | undefined, skills: readonly { id: string; name: string; group: JiraSkillGroup }[] | null): string {
  if (key === 'branch') return 'Found by branch';
  if (key === 'manual') return 'Linked by hand';
  if (isJiraBuiltin(key)) return JIRA_BUILTIN_LABELS[key];
  // Every key `applyListFilters` offers came from a row with a link, so `link` is always found; the bare key is a fallback no caller reaches.
  return link === undefined ? key : runLabel(link, skills);
}

/**
 * The ended group's window and order key: the first of the end and the state's own stamp that PARSES, or `null` when neither does. The fallback is by
 * parse, not by presence (#587): `endedAt ?? since` fell through only on `null`, so a garbage `endedAt` never tried `since`, and the old reader took
 * the garbage as epoch 0 — older than every bounded window, so the row silently left 24 h, 7 d and 30 d and showed only under `All`.
 */
const endedAtOf = (r: ListRow): number | null => {
  for (const stamp of [r.endedAt, r.since]) {
    const t = stamp === null ? NaN : Date.parse(stamp);
    if (!Number.isNaN(t)) return t;
  }
  return null;
};

/** Ended order: dated rows newest first, every undated row after them, ties by id. */
const endedOrder = (a: ListRow, b: ListRow): number => {
  const ta = endedAtOf(a);
  const tb = endedAtOf(b);
  const byTime = ta === tb ? 0 : ta === null ? 1 : tb === null ? -1 : tb - ta;
  return byTime || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
};

export interface ListView {
  live: ListRow[];
  ended: ListRow[];
  /** Counts after scope, repo, run, window and search but BEFORE the chip, so each chip says how many it would show and the pressed one does not shrink them. */
  counts: Record<ListChip, number>;
  /** The repo and run picks the in-scope rows offer — a pick the scope no longer offers reads as "any" (`filters` below is that reading). */
  repos: string[];
  runs: { value: string; label: string }[];
  filters: ListFilters;
}

/**
 * Filter, count and order the rows. `now` is the caller's clock (this file reads none). Search is a case-insensitive substring over key, summary, repo (the
 * path and its basename) and branch. The order is the deck's for Live (`deckOrder`: state priority, then newest start) and `endedAt` newest first for Ended.
 */
export function applyListFilters(
  rows: readonly ListRow[],
  want: ListFilters,
  search: string,
  skills: readonly { id: string; name: string; group: JiraSkillGroup }[] | null,
  now: number
): ListView {
  const repos = [...new Set(rows.map((r) => projectLabel(r.repo)))].sort((a, b) => a.localeCompare(b));
  const runValues = [...new Set(rows.map(runKey).filter((k): k is string => k !== null))];
  const linkOf = representativeLinks(rows);
  const runs = runValues.map((value) => ({ value, label: runOptionLabel(value, linkOf.get(value), skills) })).sort((a, b) => a.label.localeCompare(b.label));
  const filters: ListFilters = {
    ...want,
    repo: want.repo !== null && repos.includes(want.repo) ? want.repo : null,
    run: want.run !== null && runValues.includes(want.run) ? want.run : null
  };

  const needle = search.trim().toLowerCase();
  const span = LIST_WINDOWS.find((w) => w.value === filters.window)?.ms ?? null;
  const kept = rows.filter((r) => {
    if (filters.repo !== null && projectLabel(r.repo) !== filters.repo) return false;
    if (filters.run !== null && runKey(r) !== filters.run) return false;
    if (r.ended && span !== null) {
      // An undated ended row is kept in every window: an unparseable stamp reads as fresh, never as hidden — the Board's `isStale` rule.
      const end = endedAtOf(r);
      if (end !== null && now - end > span) return false;
    }
    if (needle === '') return true;
    return [r.key, r.issue.summary, r.repo, projectLabel(r.repo), r.branch ?? ''].some((f) => f.toLowerCase().includes(needle));
  });

  const isNeeds = (r: ListRow): boolean => !r.ended && needsYou(r.state);
  const isWorking = (r: ListRow): boolean => !r.ended && r.state === 'working';
  const counts: Record<ListChip, number> = {
    all: kept.length,
    'needs-you': kept.filter(isNeeds).length,
    working: kept.filter(isWorking).length,
    ended: kept.filter((r) => r.ended).length
  };
  const shown = kept.filter(
    (r) => filters.chip === 'all' || (filters.chip === 'needs-you' ? isNeeds(r) : filters.chip === 'working' ? isWorking(r) : r.ended)
  );
  return {
    live: shown.filter((r) => !r.ended).sort(deckOrder),
    ended: shown.filter((r) => r.ended).sort(endedOrder),
    counts,
    repos,
    runs,
    filters
  };
}

/**
 * The Sessions page's empty title (spec §4.3): the board it is scoped to and the window ended rows are cut by, so the line says WHICH nothing it found. With
 * `All tickets` on the scope is every linked ticket, not a board, and the lead says so. `all` has no window phrase.
 */
export function sessionsEmptyTitle(board: string, window: ListWindow, allTickets: boolean): string {
  const lead = allTickets ? 'No linked sessions' : `No sessions on ${board}`;
  const span = window === '24h' ? ' in the last 24 hours' : window === '7d' ? ' in the last 7 days' : window === '30d' ? ' in the last 30 days' : '';
  return lead + span;
}

/**
 * What the Sessions page says while no sessions answer is held (#1025): `loading…`, or the reason once a read has failed. Never the empty title, which claims
 * that nothing is linked. `null` once an answer is held, whatever a later read did.
 */
export function sessionsUnreadLine(payload: JiraSessionsPayload | null, error: string | null): string | null {
  if (payload !== null) return null;
  return error === null ? 'loading…' : `Jira sessions cannot be read — ${error}`;
}

/** Every element inside a row that owns its own click: the Open chips are links, `Run ▾` a button, and its `Popover` panel a `role="dialog"` in the cell. */
const ROW_OWN_CONTROLS = 'a, button, input, select, textarea, label, [role="dialog"]';

/**
 * Whether a click on a List row is the row's — opening Detail — rather than a control's. A target inside one of `ROW_OWN_CONTROLS` is that control's (the
 * summary button included: it opens Detail through its own `onClick`, so the row must not open it a second time); a target outside the row is a React
 * synthetic event bubbling from somewhere the DOM does not nest; and a click that leaves a text selection behind was someone copying a branch name.
 */
export function rowOpens(row: Element, target: EventTarget | null, selection: string): boolean {
  if (!(target instanceof Element) || !row.contains(target)) return false;
  if (target.closest(ROW_OWN_CONTROLS) !== null) return false;
  return selection === '';
}

/**
 * The Started column: the clock (`14:02`, the one the whole app prints, in the shared zone) for a session that began today, `Mon 14:02` within the last six
 * days, and `12 oct` beyond (`time-zone`'s lowercase months, so a date reads the same on every machine) — a clock alone would say nothing about which day an
 * ended row belongs to, and a date alone would hide the hour of a live one. `—` for an unparseable stamp.
 */
export function startedLabel(iso: string, now: number, zone: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  // Today and the last six days are `zonedDayClock`'s split (#822), and where they end is `withinZonedWeek`'s, shared with `zonedDatedClock` (#883). This
  // column alone drops the clock beyond it: a session that old is read for its day. A stamp on a LATER zoned day (clock skew) names its weekday.
  if (withinZonedWeek(t, now, zone)) return zonedDayClock(t, now, zone);
  const p = zonedParts(t, zone);
  return `${p.day} ${MONTHS[p.month - 1]}`;
}

/**
 * The For column: how long the session ran (ended — `sessionDuration`) or has been running (live — `elapsedSince`'s ladder, a duration's `<1m` for its
 * `now`). A reservation has been "running" since it was reserved, which is the honest reading of a Starting row.
 */
export function forLabel(row: Pick<ListRow, 'link' | 'startedAt' | 'ended'>, now: number): string {
  const span = row.ended && row.link !== null ? sessionDuration(row.link) : elapsedSince(row.startedAt, now);
  return span === null ? '—' : span === 'now' ? '<1m' : span;
}

/**
 * The rail badge's number (C4): sessions that want a person, across EVERY linked ticket — not the picked board's, so a ticket on no board still counts — once
 * per `${key}:${sessionId}`, the List's row identity, because that is what the badge's click lands on. A reservation (`sessionId` null) is a Run that has no
 * session yet and cannot be waiting on anyone; an ended link never counts whatever its stored state says, as `applyListFilters`' Needs-you chip excludes it.
 *
 * `null` when the payload says the dashboard did not answer: every live link then reads `lost`, which is not "nobody needs you" but "nobody can say", so the
 * caller keeps the last number it had (`hooks/useJiraNeedsYou`) rather than painting a false zero.
 */
export function needsYouCount(payload: JiraSessionsPayload | null): number | null {
  if (payload === null || !payload.reachable) return null;
  const seen = new Set<string>();
  for (const link of payload.links) {
    if (link.sessionId === null || link.endedAt !== null || !needsYou(link.state)) continue;
    seen.add(link.sessionId);
  }
  return seen.size;
}
