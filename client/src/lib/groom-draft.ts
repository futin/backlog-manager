import { deriveAction, itemLadderBlock } from '../../../shared/agent';
import type { BacklogItem, OrchestratorRunsPayload, Section } from '../../../shared/types';
import { progressBlock } from './item-progress';

/**
 * groom-draft.ts — the derivations behind the Groom side of the Orchestrate sheet, pure, as `orchestrate-draft.ts` is for the Execute side.
 * `hooks/useGroomDraft.ts` holds the one thing that is state, the ticked ids, and calls these every render: the items are polled, so a stored answer is a
 * stale one.
 *
 * The ticks are ids a person (or the opening selection) named, never "the whole section": an item filed while the sheet is open joins the list and nothing
 * else, because grooming it was never asked for. What is sent is `selectedIds`, the ticks that are still listed and still free, so an item somebody picked up
 * meanwhile drops out instead of having the server refuse the whole group.
 */

/** One listed item, and why it cannot be groomed right now, or `null`. */
export interface GroomRow {
  item: BacklogItem;
  block: string | null;
}

/** The section boxes, in the order they are drawn, which is the order of the rows under them too. Ideas open unticked: they most often need the user. */
const GROOM_SECTIONS: { section: Section; label: string; opensTicked: boolean }[] = [
  { section: 'bugs', label: 'Bugs', opensTicked: true },
  { section: 'refactors', label: 'Refactors', opensTicked: true },
  { section: 'ideas', label: 'Ideas', opensTicked: false },
  { section: 'tasks', label: 'Tasks', opensTicked: true }
];

/** Above this many items one session's later plans get thinner, so the sheet says so. It never refuses: the person decides. */
const GROOM_WARN_ABOVE = 8;
export const GROOM_WARNING = `More than ${GROOM_WARN_ABOVE} items in one session: later plans tend to get thinner.`;

export function groomWarning(count: number): string | null {
  return count > GROOM_WARN_ABOVE ? GROOM_WARNING : null;
}

/**
 * Every open item whose next step is a groom, by the same `deriveAction` its card's button and the server read. A blocked one stays, with its reason: an item
 * missing from a list this long reads as a bug, and "somebody is on it" is the answer to it.
 *
 * An archived one does not stay: it is on the Archive page, not the Board this sheet opens over, and it would open ticked, so one press would spend a session on
 * the items nobody has touched in weeks. Its own card in Archive still grooms it. `isArchived` is `leavesBoard` (lib/item-stale.ts) as the Board asks it, handed
 * in and required, so the list and the Board cannot come to disagree about which items are left.
 */
export function groomRows(
  items: readonly BacklogItem[],
  blockFor: (item: BacklogItem) => string | null,
  isArchived: (item: BacklogItem) => boolean
): GroomRow[] {
  const open = items.filter((item) => item.status === 'open' && deriveAction(item) === 'groom' && !isArchived(item));
  return GROOM_SECTIONS.flatMap(({ section }) => open.filter((item) => item.section === section).map((item) => ({ item, block: blockFor(item) })));
}

const idsOf = (rows: readonly GroomRow[]): string[] => rows.map(({ item: { id } }) => id);
const freeRows = (rows: readonly GroomRow[]): GroomRow[] => rows.filter((row) => row.block === null);
const inSection = (rows: readonly GroomRow[], section: Section): GroomRow[] => rows.filter((row) => row.item.section === section);

export function openingSelection(rows: readonly GroomRow[]): string[] {
  const ticked = new Set(GROOM_SECTIONS.filter((s) => s.opensTicked).map((s) => s.section));
  return idsOf(freeRows(rows).filter((row) => ticked.has(row.item.section)));
}

/** What Start sends and the count counts: the ticked ids that are still listed and free, in the order the rows are drawn. */
export function selectedIds(rows: readonly GroomRow[], ticked: readonly string[]): string[] {
  const held = new Set(ticked);
  return idsOf(freeRows(rows)).filter((id) => held.has(id));
}

/** How many of the listed items can be ticked at all: the `M` of `N of M selected`. */
export function eligibleCount(rows: readonly GroomRow[]): number {
  return freeRows(rows).length;
}

export interface SectionTick {
  section: Section;
  label: string;
  /** Its eligible items; a blocked one is not among them. */
  total: number;
  /** Every one of them is selected. A partly selected section reads as not ticked, so a press on it always completes the section. */
  ticked: boolean;
  /** Nothing eligible, so there is nothing for the box to do. */
  disabled: boolean;
}

export function sectionTicks(rows: readonly GroomRow[], ticked: readonly string[]): SectionTick[] {
  return GROOM_SECTIONS.map(({ section, label }) => {
    const mine = inSection(rows, section);
    const total = eligibleCount(mine);
    return { section, label, total, ticked: total > 0 && selectedIds(mine, ticked).length === total, disabled: total === 0 };
  });
}

export function toggleRow(ticked: readonly string[], id: string): string[] {
  return ticked.includes(id) ? ticked.filter((other) => other !== id) : [...ticked, id];
}

/**
 * Selects every eligible item of the section, or clears the section when all of them are selected already. Clearing takes the blocked ones' ticks too, or an
 * item that was ticked, then blocked, then freed would come back into a section the person had cleared.
 */
export function toggleSection(rows: readonly GroomRow[], ticked: readonly string[], section: Section): string[] {
  const mine = inSection(rows, section);
  const wasTicked = sectionTicks(rows, ticked).some((s) => s.section === section && s.ticked);
  const all = new Set(idsOf(mine));
  const others = ticked.filter((id) => !all.has(id));
  return wasTicked ? others : [...others, ...idsOf(freeRows(mine))];
}

/**
 * Why one item cannot join a group, or `null`: what its card's own button would say, in `DispatchButton`'s order — somebody on it, the item ladder, then the two
 * facts the card is handed (`runBlock`, the run and sync-off block of `itemRunBlock`; `startingOn`, a launch of it sent to another machine).
 */
export function groomItemBlock(item: BacklogItem, now: number, { runBlock, startingOn }: { runBlock: string | null; startingOn: string | null }): string | null {
  return progressBlock(item, now) ?? itemLadderBlock(item, null) ?? runBlock ?? startingOn;
}

/**
 * Why the Execute side cannot start a run for this project, or `null`: one is live, or one is starting. A run that went silent is neither: the
 * press goes to the server, which answers it with a sentence saying to resume or stop that run on Runs first (#1027).
 */
export function executeBlock(project: string, runs: OrchestratorRunsPayload['runs'], starting: OrchestratorRunsPayload['starting']): string | null {
  if (runs.some((run) => run.fresh && run.project === project)) return 'an orchestrator run is live for this project';
  return starting.some((s) => s.project === project) ? 'an orchestrator run is starting for this project' : null;
}
