import { DELIVERY_FILTER_LABELS, type DeliveryFilter } from './delivery';
import type { JiraIssue, JiraIssueStatus, JiraStatusCategory } from '../../../shared/types';

/**
 * jira-filters.ts — the Board page's filters: what they hold, how a stored set is clamped, the options and chips the panel draws, and the
 * match a card has to pass.
 *
 * Split out of `lib/jira.ts` (#696), whose file header holds the rules every `lib/jira*.ts` module keeps — above all, nothing reads a clock of
 * its own: `now` is a required parameter wherever an age is printed.
 */

// ── The Board page's filters ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What the Board page's five filters and its search hold (spec §6.2). The five panel filters are persisted per browser (`JIRA_FILTERS_KEY`), the search is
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
