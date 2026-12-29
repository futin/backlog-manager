import { HOME_MACHINE } from './dashboards';
import type { BacklogItem, DashboardsView, GroomFinishResult, GroomGroup, GroomItemState, GroomRefusal } from '../../../shared/types';

/**
 * What the board says about the groom groups (.claude/DESIGN.md §8.3): the line's words, and the few readings its buttons, the cards and the release question
 * take off a group. The server decides every state; nothing here re-derives one.
 */

/** How many of the group's items are in `state`. */
export function countIn(group: GroomGroup, state: GroomItemState): number {
  return group.items.filter((i) => i.state === state).length;
}

/** The groups that still hold their queued items. An ended one holds nothing, so its items are free to launch at once. */
export function liveGroups(groups: readonly GroomGroup[]): GroomGroup[] {
  return groups.filter((g) => g.phase !== 'ended');
}

/**
 * The line's text: how many items, then where they are, a part that is 0 left out. A group nobody can vouch for says why at the end while it lasts,
 * and when it ended with nothing ever claimed or finished the line says only that, because the counts would claim more than the server knows.
 */
export function groupLine(group: GroomGroup): string {
  const total = group.items.length;
  if (group.note === 'no-sign') return `Groom of ${total} · no sign of a session`;
  const left = countIn(group, 'left');
  const parts: [number, string][] = [
    [countIn(group, 'done'), 'done'],
    [countIn(group, 'in-progress'), 'in progress'],
    [countIn(group, 'queued'), 'queued'],
    [left, left === 1 ? 'left, it needs your answer' : 'left, they need your answer']
  ];
  return [
    `${group.phase === 'ended' ? 'Groomed' : 'Grooming'} ${total}`,
    ...parts.filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`),
    ...(group.note === 'may-have-started' ? ['may have started'] : []),
    ...(group.note === 'machine-gone' ? [`${group.machine} is no longer configured`] : [])
  ].join(' · ');
}

/**
 * The dashboard a group's session opens on, or null for no link. This machine's sessions, a second account's included, open where Settings points this device;
 * a remote's open on that remote's own address, never on the first (#849). A machine that is not configured any more has no known address, and a link to the
 * wrong dashboard would open on a session it has never heard of.
 */
export function groupLinkBase(group: Pick<GroomGroup, 'machine'>, dashboards: DashboardsView | null, homeLinkBase: string): string | null {
  if (group.machine === HOME_MACHINE) return homeLinkBase;
  const entry = dashboards?.dashboards.find((d) => d.name === group.machine);
  if (entry === undefined) return null;
  return entry.local ? homeLinkBase : entry.url;
}

/**
 * How many other items lose their turn when the session on this item is ended: the ones still queued in the running group that session is working. 0 when no
 * group's session holds the item, so an ordinary groom's release says nothing about it.
 */
export function queuedBehind(groups: readonly GroomGroup[], item: Pick<BacklogItem, 'projectPath' | 'holder'>): number {
  const session = item.holder?.session;
  const group = groups.find((g) => g.phase === 'running' && g.project === item.projectPath && g.sessionId !== null && g.sessionId === session);
  return group === undefined ? 0 : countIn(group, 'queued');
}

/** The question before a stop, in what it costs. `files` is a project whose items are files: the server may not write one, so a stamp stays. */
export function stopQuestion(group: GroomGroup, files: boolean): string {
  const queued = countIn(group, 'queued');
  const rest = queued === 0 ? '' : ` The ${queued} ${queued === 1 ? 'item' : 'items'} it has not reached can be groomed again.`;
  const held = files
    ? ' An item it has started keeps its started: stamp, which blocks it until you run backlog.mjs stop <id> --abandon.'
    : ' The claim it holds is released.';
  return `Stop this session? It ends mid-work.${held}${rest}`;
}

const reasons = (dropped: readonly GroomRefusal[]): string => dropped.map((d) => `${d.id}, ${d.reason}`).join('; ');

/** What a pressed Answer and finish has to say beside starting a session, or null when it took every item. */
export function finishNote(result: GroomFinishResult): string | null {
  if (result.sessionId === null) return `Nothing started: ${result.dropped.length === 0 ? 'no item is left to groom' : reasons(result.dropped)}`;
  return result.dropped.length === 0 ? null : `Left out: ${reasons(result.dropped)}`;
}
