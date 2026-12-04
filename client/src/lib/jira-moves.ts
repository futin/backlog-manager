import type { JiraIssue, JiraTransition } from '../../../shared/types';
import { JIRA_COLUMNS, type JiraColumnSlug } from './jira';

/**
 * jira-moves.ts — a ticket's transitions as the board and the sheets offer them: the `Move to…` options, the three drop zones a drag lands in, and
 * the optimistic moves a card shows until the next poll agrees.
 *
 * Split out of `lib/jira.ts` (#696), whose file header holds the rules every `lib/jira*.ts` module keeps — above all, nothing reads a clock of
 * its own: `now` is a required parameter wherever an age is printed.
 */

/**
 * The `Move to…` options, each named by the STATUS it lands in — the word Jira's own status picker and columns show. A transition's own name is workflow
 * plumbing (`In Review (2)`, `In testing`), and printing both read `In Review (2) → In Review`. Only when two offered transitions land in one status do
 * those two fall back to their own names, because two options reading the same word would be a pick the reader cannot tell apart. Hoisted from the modal
 * when the launch sheet became its second reader: two sheets naming one transition two ways is the drift the `lib/jira*.ts` modules exist to prevent.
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
