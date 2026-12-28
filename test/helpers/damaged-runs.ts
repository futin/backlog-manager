import type { OrchestratorRun, RunSessionUsage } from '../../shared/types';

/**
 * The ways a run file can be short of a field a reader dereferences, or hold it malformed (#885), and what the server answers for each. One list, because three
 * suites ask the same question at three doors — the archive and its detail, the live runs route, and the Runs page drawn from the answer — and a shape only one
 * of them knew about is how `stageAt` was missed after `verification` had been repaired (#349).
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

/** The first item answered WITHOUT `key`: for the fields whose absence means something, a malformed value reads as absent and never as empty. */
const dropFromFirstItem = (run: OrchestratorRun, key: string): OrchestratorRun =>
  onFirstItem(run, (item) => without(item, key)) as OrchestratorRun;

const ATTENTION = { id: 'bug-1', kind: 'parked', detail: 'merge conflict' } as const;

const USAGE: RunSessionUsage = {
  kind: 'execute',
  sessionId: 'session-1',
  model: 'claude',
  endedAt: '2026-08-31T09:00:00Z',
  costUsd: 1.5,
  turns: 2,
  inputTokens: 3,
  outputTokens: 4,
  cacheReadTokens: 5,
  cacheCreationTokens: 6,
  durationMs: 7
};
const ASSUMPTION = { question: 'which base?', answer: 'main' };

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
  {
    name: 'an item whose title is not text',
    damage: (r) => onFirstItem(r, (i) => ({ ...i, title: 7 })),
    repaired: (r) => repairFirstItem(r, { title: r.queue[0].id })
  },
  {
    name: 'an item whose questions hold a member that is not text',
    damage: (r) => onFirstItem(r, (i) => ({ ...i, questions: ['why?', 7, { q: 'why?' }] })),
    repaired: (r) => repairFirstItem(r, { questions: ['why?'] })
  },
  {
    name: 'an item whose fixLoops is a word',
    damage: (r) => onFirstItem(r, (i) => ({ ...i, fixLoops: 'two' })),
    repaired: (r) => repairFirstItem(r, { fixLoops: 0 })
  },
  {
    name: 'an item whose usage holds malformed entries',
    damage: (r) => onFirstItem(r, (i) => ({ ...i, usage: [null, {}, 'x', { ...USAGE, costUsd: undefined }, USAGE] })),
    repaired: (r) => repairFirstItem(r, { usage: [USAGE] })
  },
  { name: 'an item whose usage is a text', damage: (r) => onFirstItem(r, (i) => ({ ...i, usage: 'x' })), repaired: (r) => dropFromFirstItem(r, 'usage') },
  { name: 'an item whose usage is null', damage: (r) => onFirstItem(r, (i) => ({ ...i, usage: null })), repaired: (r) => dropFromFirstItem(r, 'usage') },
  {
    name: 'an item whose assumptions hold malformed pairs',
    damage: (r) => onFirstItem(r, (i) => ({ ...i, assumptions: [null, {}, 'x', { question: 'half a pair' }, { question: 'q', answer: {} }, ASSUMPTION] })),
    repaired: (r) => repairFirstItem(r, { assumptions: [ASSUMPTION] })
  },
  {
    name: 'an item whose assumptions is a text',
    damage: (r) => onFirstItem(r, (i) => ({ ...i, assumptions: 'x' })),
    repaired: (r) => dropFromFirstItem(r, 'assumptions')
  },
  {
    name: 'an item whose branch is an object',
    damage: (r) => onFirstItem(r, (i) => ({ ...i, branch: { name: 'backlog/bug-1' } })),
    repaired: (r) => dropFromFirstItem(r, 'branch')
  },
  {
    name: 'an item whose sessionId is an object',
    damage: (r) => onFirstItem(r, (i) => ({ ...i, sessionId: { id: 's' } })),
    repaired: (r) => dropFromFirstItem(r, 'sessionId')
  },
  {
    name: 'a run whose startedAt and unpausedAt will not convert to text',
    damage: (r) => ({ ...r, startedAt: { toString: 1 }, unpausedAt: { toString: 1 } }),
    repaired: (r) => without(r, 'startedAt') as unknown as OrchestratorRun
  },
  { name: 'a run with no attention', damage: (r) => without(r, 'attention'), repaired: (r) => ({ ...r, attention: [] }) },
  {
    name: 'a run whose attention holds malformed entries',
    damage: (r) => ({
      ...r,
      attention: [null, 'parked', without(ATTENTION, 'id'), { ...ATTENTION, id: 7 }, without(ATTENTION, 'kind'), { ...ATTENTION, kind: {} }, ATTENTION]
    }),
    repaired: (r) => ({ ...r, attention: [ATTENTION] })
  },
  // Kept, because the item's own stage may say nothing of it: `abort` files an entry about an item it leaves `dispatched` or `branched`.
  {
    name: 'a run whose attention entries name their item and kind but have no readable detail',
    damage: (r) => ({ ...r, attention: [without(ATTENTION, 'detail'), { ...ATTENTION, detail: { why: 'conflict' } }] }),
    repaired: (r) => ({
      ...r,
      attention: [
        { ...ATTENTION, detail: 'no readable detail in the run file' },
        { ...ATTENTION, detail: 'no readable detail in the run file' }
      ]
    })
  },
  { name: 'a run whose attention is a text', damage: (r) => ({ ...r, attention: 'parked' }), repaired: (r) => ({ ...r, attention: [] }) },
  { name: 'a run whose attention is an object', damage: (r) => ({ ...r, attention: { 0: ATTENTION, length: 1 } }), repaired: (r) => ({ ...r, attention: [] }) }
];
