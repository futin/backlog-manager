import type { BacklogItem, ItemHolder } from '../../shared/types';
import { progressBlock } from '../../client/src/lib/item-progress';
import { runMjs } from '../helpers/mjs-twin';

/**
 * Whether a session is already grooming or executing an item is asked twice before an unattended run takes it: by the board, whose Orchestrate sheet leaves
 * such an item out (`splitInProgress`, through `client/src/lib/item-progress.ts`'s `progressBlock`), and by the runner, whose gate turns it `ungroomed`
 * (`orchestrate.mjs`'s `inProgressGate`, #1013). A skill's `tools/` imports nothing from `client/` or `shared/`, so the runner holds a hand COPY.
 * Two copies that disagree are a sheet that hides an item the run then takes, or one that offers an item the run then skips.
 *
 * Every answer is stated by hand, never derived from either side, so a red case names the copy that moved. The two sides take the same fixed `NOW`: the runner's
 * copy takes its clock as an argument for this suite's sake. A red case means the copies disagree — change BOTH, never only the side this suite reads.
 *
 * On every claim row `started` sits on the other side of the 15-minute line from `heartbeat`, so a copy that aged the wrong one of the two is red here.
 */
const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const STALE_MS = 15 * 60 * 1000;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

const RECENT = ago(60_000);
const LONG_AGO = ago(5 * 60 * 60 * 1000);
const RUN = 'run-20261227-080000';

type Facts = Pick<BacklogItem, 'started' | 'phase' | 'source'> & { holder?: ItemHolder };
type Row = { name: string; item: Facts; expected: string | null };

const files = (started: string, phase: BacklogItem['phase']): Facts => ({ source: 'files', started, phase });
const claimed = (started: string, phase: BacklogItem['phase'], holder?: ItemHolder): Facts => ({ source: 'github', started, phase, ...(holder ? { holder } : {}) });
const working = (label: string, started: string): string => `a session is already working this item (${label} since ${started})`;

const ROWS: Row[] = [
  { name: 'nobody has started it', item: files('', ''), expected: null },
  { name: 'a files stamp, grooming', item: files(LONG_AGO, 'groom'), expected: working('grooming', LONG_AGO) },
  { name: 'a files stamp, executing', item: files(LONG_AGO, 'execute'), expected: working('executing', LONG_AGO) },
  { name: 'a files stamp with no phase', item: files(LONG_AGO, ''), expected: working('in progress', LONG_AGO) },
  { name: 'a tracker row with a start and no holder', item: claimed(LONG_AGO, 'execute'), expected: working('executing', LONG_AGO) },
  {
    name: 'a hand claim 1 ms inside the window',
    item: claimed(LONG_AGO, 'groom', { session: 's-live', heartbeat: ago(STALE_MS - 1) }),
    expected: working('grooming', LONG_AGO),
  },
  { name: 'a hand claim exactly at the window', item: claimed(RECENT, 'groom', { session: 's-edge', heartbeat: ago(STALE_MS) }), expected: null },
  { name: 'a hand claim whose heartbeat is not a date', item: claimed(RECENT, 'execute', { session: 's-garbled', heartbeat: 'not a date' }), expected: null },
  {
    name: 'a stale claim a run holds',
    item: claimed(RECENT, 'execute', { session: 's-run', heartbeat: ago(STALE_MS), run: RUN }),
    expected: working('executing', RECENT),
  },
  {
    name: "a stale claim of the board's own session",
    item: claimed(RECENT, 'execute', { session: 's-board', heartbeat: ago(STALE_MS), dispatched: true }),
    expected: "the board's own session s-board holds this item — Stop & release it first",
  },
];

describe('progressBlock is one rule in client/src/lib/item-progress.ts and orchestrate.mjs', () => {
  const runner = runMjs<(string | null)[]>(
    { orchestrate: 'skills/backlog-orchestrate/tools/orchestrate.mjs' },
    'return input.items.map((item) => m.orchestrate.progressBlock(item, input.now));',
    { now: NOW, items: ROWS.map((row) => row.item) }
  );

  it.each(ROWS.map((row, i) => ({ ...row, i })))('$name', ({ item, expected, i }) => {
    const board = progressBlock({ status: 'open', ...item } as BacklogItem, NOW);
    expect({ board, runner: runner[i] }).toEqual({ board: expected, runner: expected });
  });

  // An item file with neither key reaches the runner's copy with both fields absent, which the board's `BacklogItem` cannot express.
  it('the runner reads missing fields as nobody working the item', () => {
    const answers = runMjs<(string | null)[]>(
      { orchestrate: 'skills/backlog-orchestrate/tools/orchestrate.mjs' },
      'return [m.orchestrate.progressBlock({}, input), m.orchestrate.progressBlock({ started: "2026-12-27T08:00:00Z" }, input)];',
      NOW
    );
    expect(answers).toEqual([null, working('in progress', '2026-12-27T08:00:00Z')]);
  });
});
