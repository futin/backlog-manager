import type { OrchestratorRun } from '../../shared/types';

/**
 * The ways a run file can be short of a field a reader dereferences (#885), and what the server answers for each. One list, because three suites ask the same
 * question at three doors — the archive and its detail, the live runs route, and the Runs page drawn from the answer — and a shape only one of them knew about
 * is how `stageAt` was missed after `verification` had been repaired (#349).
 *
 * `damage` takes a healthy run and returns what is on disk; `repaired` states the answer as an edit of the same healthy run, so a case says what changes and
 * nothing else may.
 */
export interface DamagedRun {
  name: string;
  damage: (run: OrchestratorRun) => unknown;
  repaired: (run: OrchestratorRun) => OrchestratorRun;
}

/** `record` without `key` — the shape of a file written before the field existed. */
export function without(record: object, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...record };
  delete copy[key];
  return copy;
}

const onFirstItem = (run: OrchestratorRun, edit: (item: OrchestratorRun['queue'][number]) => unknown): unknown => ({
  ...run,
  queue: run.queue.map((item, i) => (i === 0 ? edit(item) : item))
});

const repairFirstItem = (run: OrchestratorRun, over: Partial<OrchestratorRun['queue'][number]>): OrchestratorRun => ({
  ...run,
  queue: run.queue.map((item, i) => (i === 0 ? { ...item, ...over } : item))
});

const ATTENTION = { id: 'bug-1', kind: 'parked', detail: 'merge conflict' } as const;

export const DAMAGED_RUNS: DamagedRun[] = [
  { name: 'an item with no stageAt', damage: (r) => onFirstItem(r, (i) => without(i, 'stageAt')), repaired: (r) => repairFirstItem(r, { stageAt: {} }) },
  {
    name: 'an item whose stageAt is a text',
    damage: (r) => onFirstItem(r, (i) => ({ ...i, stageAt: '2026-08-31T08:40:03Z' })),
    repaired: (r) => repairFirstItem(r, { stageAt: {} })
  },
  {
    name: 'an item whose stageAt holds an unknown stage and a stamp that is not text',
    damage: (r) => onFirstItem(r, (i) => ({ ...i, stageAt: { pending: '2026-08-31T08:40:03Z', teleporting: '2026-08-31T08:41:00Z', merged: 7 } })),
    repaired: (r) => repairFirstItem(r, { stageAt: { pending: '2026-08-31T08:40:03Z' } })
  },
  { name: 'an item with no id', damage: (r) => onFirstItem(r, (i) => without(i, 'id')), repaired: (r) => ({ ...r, queue: r.queue.slice(1) }) },
  { name: 'an item with no stage', damage: (r) => onFirstItem(r, (i) => without(i, 'stage')), repaired: (r) => ({ ...r, queue: r.queue.slice(1) }) },
  { name: 'an item with no title', damage: (r) => onFirstItem(r, (i) => without(i, 'title')), repaired: (r) => repairFirstItem(r, { title: r.queue[0].id }) },
  { name: 'an item with no questions', damage: (r) => onFirstItem(r, (i) => without(i, 'questions')), repaired: (r) => repairFirstItem(r, { questions: [] }) },
  { name: 'an item with no fixLoops', damage: (r) => onFirstItem(r, (i) => without(i, 'fixLoops')), repaired: (r) => repairFirstItem(r, { fixLoops: 0 }) },
  { name: 'a run with no attention', damage: (r) => without(r, 'attention'), repaired: (r) => ({ ...r, attention: [] }) },
  {
    name: 'a run whose attention holds malformed entries',
    damage: (r) => ({ ...r, attention: [null, 'parked', { id: 'bug-1', kind: 'parked' }, ATTENTION] }),
    repaired: (r) => ({ ...r, attention: [ATTENTION] })
  }
];
