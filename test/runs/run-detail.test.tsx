/**
 * @jest-environment jsdom
 */
import { act, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';

import { fetchArchivedRun } from '../../client/src/lib/agents';
import { RunDetail } from '../../client/src/components/runs/RunDetail';
import { formatClock, formatDatedClock, formatSpanCompact } from '../../client/src/lib/run-time';
import type { ArchiveQueueItem, OrchestratorArchiveRun, OrchestratorRun, ResolveParkedRun, RunQueueItem, RunStage, VerificationSummary } from '../../shared/types';

/**
 * The zone every reading below is taken in (#241) — the global `TZ` pin (`test/helpers/global-setup.ts`), so the expected values written before the zone
 * became an argument still hold, and so a component mounted without `TimeZoneProvider` (whose default is the browser's zone) reads the same one.
 */
const ZONE = 'America/New_York';

/** What `RunDetail`'s `live` prop takes since task-17: the run plus the two
 *  annotations the runs endpoint adds, which are exactly what the
 *  `RunControls` in its head decides from. */
type LiveRun = OrchestratorRun & { fresh: boolean; pauseRequested: boolean; stopRequested: boolean };

/** task-17 gave `RunDetail` three more required props for those controls.
 *  Every pre-existing case here is about durations, stage tracks or the tail
 *  fetch and asserts nothing about a control, so they all take a closed gate;
 *  the controls' own table is the describe block at the foot of this file. */
const CONTROL_PROPS = {
  gate: { canResume: false, blockedReason: null },
  resuming: false,
  onChanged: () => {}
} as const;

// RunDetail's one outbound call is fetchArchivedRun (Task 4/2) — mocking at
// the lib/agents module boundary, the same seam runs-view.test.tsx already
// mocks at, keeps this suite exercising RunDetail's own effect/state wiring
// for real and only fakes the network edge.
jest.mock('../../client/src/lib/agents', () => ({
  __esModule: true,
  fetchArchivedRun: jest.fn()
}));

const mockFetchArchivedRun = fetchArchivedRun as jest.Mock;

/**
 * One archive-summarised queue item (verification already stripped of its
 * `tail`) — the exact shape `GET /api/orchestrator/archive` answers with, and
 * therefore the shape `summary.queue` always carries regardless of whether
 * this run is live-backed or not. Defaults are inert (no fix loops, no
 * verification, no stage timestamps) so a fixture only states the fields its
 * own case cares about, matching runs-view.test.tsx's own `item()` helper.
 */
function archiveItem(
  id: string,
  stage: RunStage,
  over: {
    fixLoops?: number;
    stageAt?: Partial<Record<RunStage, string>>;
    verification?: VerificationSummary[];
    questions?: string[];
    branch?: string | null;
    assumptions?: RunQueueItem['assumptions'];
    sessionId?: string | null;
  } = {}
): ArchiveQueueItem {
  return {
    id,
    title: `${id} title`,
    stage,
    sessionId: over.sessionId ?? null,
    worktree: null,
    branch: over.branch ?? null,
    pid: null,
    permissionMode: null,
    fixLoops: over.fixLoops ?? 0,
    stageAt: over.stageAt ?? {},
    verification: over.verification ?? [],
    questions: over.questions ?? [],
    note: null,
    assumptions: over.assumptions ?? []
  };
}

/** The same item, full-shaped (verification entries carry `tail`) — what a
 *  live poll payload or `fetchArchivedRun`'s response actually returns. */
function liveItem(
  id: string,
  stage: RunStage,
  over: {
    fixLoops?: number;
    stageAt?: Partial<Record<RunStage, string>>;
    verification?: RunQueueItem['verification'];
    questions?: string[];
    assumptions?: RunQueueItem['assumptions'];
  } = {}
): RunQueueItem {
  return {
    id,
    title: `${id} title`,
    stage,
    sessionId: null,
    worktree: null,
    branch: null,
    pid: null,
    permissionMode: null,
    fixLoops: over.fixLoops ?? 0,
    stageAt: over.stageAt ?? {},
    verification: over.verification ?? [],
    questions: over.questions ?? [],
    note: null,
    assumptions: over.assumptions ?? []
  };
}

const RUN_ID = 'run-20260901-090000';
const PROJECT = '/abs/proj';

/**
 * The primary fixture reused by every case that does not need its own
 * bespoke shape (cases 1, 2, 3, 5, 6): three items so merged/skipped/
 * attention/fix-loop counts are each individually distinguishable —
 * a-1 merged (1 fix loop, passing verification, `dispatched` stamped two
 * minutes after `pending` and `merged` eight minutes after THAT — so its
 * head time reads a real "8m 00s" instead of the whole pending-to-merged
 * span, and its fix-loop badge has a real dot to sit on), a-2 failed
 * (failing verification, no fix loops), a-3 skipped (nothing recorded at
 * all) — plus one attention entry against a-2. Numbers: merged=1, skipped=1,
 * attention=1, fixLoopsTotal=1 (only a-1's).
 */
function primarySummary(): OrchestratorArchiveRun {
  return {
    runId: RUN_ID,
    project: PROJECT,
    status: 'done',
    startedAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-09-01T09:30:00.000Z',
    maxItems: null,
    mergeMode: 'merge',
    mergeModeEffective: 'merge',
    mergeModeNote: null,
    prTarget: null,
    prUrl: null,
    base: 'main',
    questionMode: 'park',
    current: false,
    attention: [{ id: 'a-2', kind: 'fix-exhausted', detail: 'gave up after 3 fix loops' }],
    queue: [
      archiveItem('a-1', 'merged', {
        fixLoops: 1,
        stageAt: {
          pending: '2026-09-01T09:00:00.000Z',
          dispatched: '2026-09-01T09:02:00.000Z',
          merged: '2026-09-01T09:10:00.000Z'
        },
        verification: [{ cmd: 'pnpm test', ok: true }]
      }),
      archiveItem('a-2', 'failed', {
        verification: [{ cmd: 'pnpm test', ok: false }]
      }),
      archiveItem('a-3', 'skipped')
    ]
  };
}

/** The full-shaped run `fetchArchivedRun`/`live` would answer with for the
 *  primary fixture above — same ids/stages/stamps, verification entries now
 *  carrying their `tail`. */
function primaryFull(overTails: { a1?: string; a2?: string } = {}): LiveRun {
  return {
    fresh: true,
    pauseRequested: false,
    stopRequested: false,
    runId: RUN_ID,
    project: PROJECT,
    status: 'done',
    startedAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-09-01T09:30:00.000Z',
    maxItems: null,
    mergeMode: 'merge',
    mergeModeEffective: 'merge',
    mergeModeNote: null,
    prTarget: null,
    prUrl: null,
    base: 'main',
    questionMode: 'park',
    attention: [{ id: 'a-2', kind: 'fix-exhausted', detail: 'gave up after 3 fix loops' }],
    queue: [
      liveItem('a-1', 'merged', {
        fixLoops: 1,
        stageAt: {
          pending: '2026-09-01T09:00:00.000Z',
          dispatched: '2026-09-01T09:02:00.000Z',
          merged: '2026-09-01T09:10:00.000Z'
        },
        verification: [{ cmd: 'pnpm test', ok: true, tail: overTails.a1 ?? 'PASS a-1' }]
      }),
      liveItem('a-2', 'failed', {
        verification: [{ cmd: 'pnpm test', ok: false, tail: overTails.a2 ?? 'boom output' }]
      }),
      liveItem('a-3', 'skipped')
    ]
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

// Belt-and-braces for the one case below that fakes timers: a throw mid-test
// would otherwise skip its own cleanup and leak fake timers into every test
// that runs after it in this file. Harmless to call when timers are already
// real (Jest no-ops it), so this runs after every test, not just that one.
afterEach(() => {
  jest.useRealTimers();
});

describe('RunDetail', () => {
  it('renders header, chips and item rows from the summary alone', async () => {
    // Never resolves — proves nothing below depends on the fetch landing.
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByText('done')).toBeInTheDocument();
    expect(screen.getByTestId('run-detail-chip-merged')).toHaveTextContent('1');
    expect(screen.getByTestId('run-detail-chip-skipped')).toHaveTextContent('1');
    expect(screen.getByTestId('run-detail-chip-attention')).toHaveTextContent('1');
    expect(screen.getByTestId('run-detail-chip-fixloops')).toHaveTextContent('1');

    const row = screen.getByTestId('run-detail-item-a-1');
    expect(row).toHaveTextContent('merged');
    // itemDurationMs(a-1) = dispatched(09:02) -> merged(09:10) = 8 minutes
    // exactly, excluding the 2 minutes a-1 spent in `pending` beforehand —
    // this is the "known weak assertion" fix: the old "10m" reading here
    // passed only because the deleted stage-bar caption happened to emit
    // the same digits for the old fixture, never actually pinning this
    // number. `RowTime`'s own contract (RunRowTime.tsx) is duration ·
    // finish-clock for a terminal row, so `formatClock` builds the second
    // half instead of a hand-typed HH:MM that could drift from the
    // test environment's timezone.
    expect(screen.getByTestId('run-detail-item-time-a-1')).toHaveTextContent(`8m 00s · ${formatClock('2026-09-01T09:10:00.000Z', ZONE)}`);
  });

  /*
   * task-19: the same per-item record RunDrawer renders, on the pane. Beside
   * the stage track rather than under Attention, because a decided item
   * produces no attention entry at all (design §6) — an assumptions block
   * living there would be invisible for exactly the runs that have any.
   *
   * These read off the SUMMARY, not the fetched full run: `assumptions` rides
   * `ArchiveQueueItem` (`Omit<RunQueueItem, 'verification'> & {…}`), so the
   * listing endpoint already carries it and nothing here should wait on a
   * detail fetch to show it.
   */
  describe('assumptions', () => {
    const PAIRS = [
      { question: 'Which column does a rejected item land in?', answer: 'Out of scope — Archive renders it there.' },
      { question: 'Does the fix need a migration?', answer: 'No; the field is derived, never stored.' }
    ];

    function summaryWith(assumptions: unknown): OrchestratorArchiveRun {
      const base = primarySummary();
      return {
        ...base,
        queue: base.queue.map((q) => (q.id === 'a-1' ? ({ ...q, assumptions } as ArchiveQueueItem) : q))
      };
    }

    it('renders every question and answer on the item that carries them', () => {
      mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
      render(<RunDetail summary={summaryWith(PAIRS)} live={null} {...CONTROL_PROPS} />);

      const row = screen.getByTestId('run-detail-item-a-1');
      for (const pair of PAIRS) {
        expect(row).toHaveTextContent(pair.question);
        expect(row).toHaveTextContent(pair.answer);
      }
    });

    it('renders no section at all for an item with an empty list', () => {
      mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
      render(<RunDetail summary={summaryWith([])} live={null} {...CONTROL_PROPS} />);

      expect(screen.queryByTestId('run-detail-assumptions-a-1')).toBeNull();
    });

    // An archived run written before the field existed. The archive endpoints
    // serve run files verbatim, so this is a real shape the pane receives.
    it('renders no section, and does not throw, when the key is absent entirely', () => {
      mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
      const base = primarySummary();
      const queue = base.queue.map((q) => {
        if (q.id !== 'a-1') return q;
        const { assumptions: _dropped, ...legacy } = q;
        return legacy as ArchiveQueueItem;
      });
      render(<RunDetail summary={{ ...base, queue }} live={null} {...CONTROL_PROPS} />);

      expect(screen.getByTestId('run-detail-item-a-1')).toBeInTheDocument();
      expect(screen.queryByTestId('run-detail-assumptions-a-1')).toBeNull();
    });
  });

  it('fetches tails for an archived run and fills the details body', async () => {
    mockFetchArchivedRun.mockResolvedValue(primaryFull({ a2: 'FETCHED_TAIL' }));

    render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);

    expect(await screen.findByText('FETCHED_TAIL')).toBeInTheDocument();
    expect(mockFetchArchivedRun).toHaveBeenCalledWith(PROJECT, RUN_ID, expect.any(AbortSignal));
  });

  it('failed verification seeds its details open; passing stays closed', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-verify-a-1')).not.toHaveAttribute('open');
    expect(screen.getByTestId('run-detail-verify-a-2')).toHaveAttribute('open');
  });

  /* #350 — JSX drops the line break between the command span and the verdict span, and the summary is a default list-item box with no gap of its own, so
     the two ran together as `pnpm testok`. The space is a real text node, so `textContent` is what a reader sees. */
  it('separates the verification command from its verdict with a space', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-verify-a-1').querySelector('summary')?.textContent).toBe('pnpm test ok');
    expect(screen.getByTestId('run-detail-verify-a-2').querySelector('summary')?.textContent).toBe('pnpm test failed');
  });

  it('live run renders tails without fetching', async () => {
    const full = primaryFull({ a2: 'LIVE_TAIL' });

    render(<RunDetail summary={primarySummary()} live={full} {...CONTROL_PROPS} />);

    expect(await screen.findByText('LIVE_TAIL')).toBeInTheDocument();
    expect(mockFetchArchivedRun).not.toHaveBeenCalled();
  });

  // I1: a whole-branch review found that when a live run finishes, `live`
  // goes `null` on RunDetail's very next render (the server's own `fresh`
  // flag flips) — and the OLD implementation (`runForHeader = live ??
  // summary`) fell straight back to `summary`, the archive snapshot fetched
  // BEFORE the finish. That reproduced a header stuck on "running" with
  // elapsed time still climbing, and item rows frozen at their last-known
  // LIVE stage, even though the very fetch this pane issues for exactly
  // this transition (`live !== null` flipping is one of the effect's own
  // dependencies) would have told it the truth once it landed. This test
  // pins the fix: once `fetchedRun` lands, it must become the authority for
  // the WHOLE row (not just a verification tail), replacing `summary`
  // outright.
  it('adopts the freshly fetched run once a live selection goes stale, instead of freezing on the archived summary', async () => {
    const staleSummary: OrchestratorArchiveRun = {
      runId: RUN_ID,
      project: PROJECT,
      status: 'running', // stale: this archive snapshot predates the finish
      startedAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-09-01T09:15:00.000Z',
      maxItems: null,
      mergeMode: 'merge',
      mergeModeEffective: 'merge',
      mergeModeNote: null,
      prTarget: null,
      prUrl: null,
      base: 'main',
      questionMode: 'park',
      current: true,
      attention: [],
      queue: [
        archiveItem('a-1', 'merged', {
          stageAt: { pending: '2026-09-01T09:00:00.000Z', merged: '2026-09-01T09:10:00.000Z' }
        }),
        archiveItem('a-2', 'reviewing') // stale: a-2 hadn't merged yet as of this snapshot
      ]
    };
    const runningLive: LiveRun = {
      fresh: true,
      pauseRequested: false,
      stopRequested: false,
      runId: RUN_ID,
      project: PROJECT,
      status: 'running',
      startedAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-09-01T09:12:00.000Z',
      maxItems: null,
      mergeMode: 'merge',
      mergeModeEffective: 'merge',
      mergeModeNote: null,
      prTarget: null,
      prUrl: null,
      base: 'main',
      questionMode: 'park',
      attention: [],
      queue: [
        liveItem('a-1', 'merged', {
          stageAt: { pending: '2026-09-01T09:00:00.000Z', merged: '2026-09-01T09:10:00.000Z' }
        }),
        liveItem('a-2', 'reviewing')
      ]
    };
    // What `fetchArchivedRun` returns once the run has actually finished —
    // the truth this pane's own effect goes and fetches the moment `live`
    // disappears.
    const freshFetched: LiveRun = {
      fresh: true,
      pauseRequested: false,
      stopRequested: false,
      runId: RUN_ID,
      project: PROJECT,
      status: 'done',
      startedAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-09-01T09:20:00.000Z',
      maxItems: null,
      mergeMode: 'merge',
      mergeModeEffective: 'merge',
      mergeModeNote: null,
      prTarget: null,
      prUrl: null,
      base: 'main',
      questionMode: 'park',
      attention: [],
      queue: [
        liveItem('a-1', 'merged', {
          stageAt: { pending: '2026-09-01T09:00:00.000Z', merged: '2026-09-01T09:10:00.000Z' }
        }),
        liveItem('a-2', 'merged', {
          stageAt: { pending: '2026-09-01T09:00:00.000Z', merged: '2026-09-01T09:20:00.000Z' }
        })
      ]
    };
    mockFetchArchivedRun.mockResolvedValue(freshFetched);

    const { rerender } = render(<RunDetail summary={staleSummary} live={runningLive} {...CONTROL_PROPS} />);
    expect(screen.getByText('running')).toBeInTheDocument();
    expect(screen.getByTestId('run-detail-item-a-2')).toHaveTextContent('reviewing');
    // No fetch yet — `live` is present, so there is nothing to correct.
    expect(mockFetchArchivedRun).not.toHaveBeenCalled();

    // The run finishes: RunsView's own next render (once the live poll's
    // `fresh` flag flips) passes live={null} for this same selection.
    rerender(<RunDetail summary={staleSummary} live={null} {...CONTROL_PROPS} />);

    // The pane must show what the fresh fetch found, not what the stale
    // `staleSummary` still says.
    await screen.findByText('done');
    expect(screen.queryByText('running')).not.toBeInTheDocument();
    expect(screen.getByTestId('run-detail-item-a-2')).toHaveTextContent('merged');
  });

  it('stale fetch resolution is ignored', async () => {
    const resolvers: Record<string, (run: OrchestratorRun) => void> = {};
    mockFetchArchivedRun.mockImplementation(
      (_project: string, runId: string) =>
        new Promise<OrchestratorRun>((resolve) => {
          resolvers[runId] = resolve;
        })
    );

    const otherSummary: OrchestratorArchiveRun = {
      ...primarySummary(),
      runId: 'run-20260901-100000',
      queue: [archiveItem('b-1', 'failed', { verification: [{ cmd: 'pnpm test', ok: false }] })]
    };

    const { rerender } = render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);
    // Move the selection on before the first run's fetch has resolved —
    // exactly the "selection can change mid-flight" case the brief calls
    // out. The second run's own fetch is left unresolved too; only the
    // FIRST call's belated resolution is exercised below.
    rerender(<RunDetail summary={otherSummary} live={null} {...CONTROL_PROPS} />);

    resolvers[RUN_ID](primaryFull({ a2: 'STALE_TAIL' }));

    // Give the resolved promise's .then a turn to run before asserting its
    // absence — otherwise this assertion could pass merely because nothing
    // has been given a chance to (incorrectly) apply the stale result yet.
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.queryByText('STALE_TAIL')).not.toBeInTheDocument();
  });

  // #915: each row a person clicked past used to leave its read running, one of the browser's few connections apiece.
  it('selecting three archived runs quickly aborts the first two reads and draws the third, with no error', async () => {
    const reads: { runId: string; signal: AbortSignal; land: (run: OrchestratorRun) => void }[] = [];
    mockFetchArchivedRun.mockImplementation(
      (_project: string, runId: string, signal: AbortSignal) =>
        new Promise<OrchestratorRun>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
          reads.push({ runId, signal, land: resolve });
        })
    );
    const [first, second, third] = ['run-20260901-080000', 'run-20260901-083000', RUN_ID].map((runId) => ({ ...primarySummary(), runId }));
    const { rerender } = render(<RunDetail summary={first} live={null} {...CONTROL_PROPS} />);
    rerender(<RunDetail summary={second} live={null} {...CONTROL_PROPS} />);
    rerender(<RunDetail summary={third} live={null} {...CONTROL_PROPS} />);

    expect(reads.map((r) => [r.runId, r.signal.aborted])).toEqual([
      [first.runId, true],
      [second.runId, true],
      [third.runId, false]
    ]);
    await act(async () => reads[2].land(primaryFull({ a2: 'THIRD_TAIL' })));
    expect(screen.getByText('THIRD_TAIL')).toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-error')).not.toBeInTheDocument();
  });

  it('fetch failure shows the inline error and keeps rows', async () => {
    mockFetchArchivedRun.mockRejectedValue(new Error('network down'));

    render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);

    expect(await screen.findByTestId('run-detail-error')).toHaveTextContent("couldn't load verification output");
    expect(screen.getByTestId('run-detail-item-a-1')).toBeInTheDocument();
  });

  // The real-run measurement this whole redesign traces back to
  // (RunRowTime.tsx's own file header): bug-7 read 161 minutes under the
  // old first-stamp-to-last-stamp reading and 25 minutes under
  // `itemDurationMs`, entirely because of the four items queued ahead of it.
  // This fixture is that same shape in miniature — a `preflight` gate stamp
  // between `pending` and `dispatched` so the lead line has both halves to
  // report — with round numbers chosen so every reading lands on a clean
  // digit rather than something this test would have to compute to check.
  it('item time excludes queue wait', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      queue: [
        archiveItem('q-1', 'merged', {
          stageAt: {
            pending: '2026-09-01T09:00:00.000Z',
            preflight: '2026-09-01T11:16:00.000Z',
            dispatched: '2026-09-01T11:17:00.000Z',
            merged: '2026-09-01T11:41:00.000Z'
          }
        })
      ],
      attention: []
    };

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    const time = screen.getByTestId('run-detail-item-time-q-1');
    // 11:41 minus 11:16 (preflight, the earliest non-pending arrival) = 25
    // minutes flat. `preflight` counts as work here — `itemDurationMs`
    // excludes only `pending` — so the start point is NOT `dispatched`
    // (11:17); anchoring on that stamp instead would silently drop
    // preflight's own minute from the reading.
    expect(time).toHaveTextContent(`25m 00s · ${formatClock('2026-09-01T11:41:00.000Z', ZONE)}`);
    // The wrong, queue-wait-inclusive reading (11:41 minus the 09:00
    // `pending` stamp) would print 2h 41m — asserted absent by name, not
    // just "some other number", so a regression back to that arithmetic
    // fails loudly rather than merely failing the line above.
    expect(time).not.toHaveTextContent('2h 41m');

    // queue: 11:16 (preflight, the earliest non-pending arrival) minus
    // 09:00 = 2h 16m. preflight: 11:17 (dispatched) minus 11:16 = 1m 00s.
    expect(screen.getByTestId('run-detail-lead-q-1')).toHaveTextContent('queue 2h 16m · preflight 1m 00s');
  });

  it('lead line is omitted when nothing is known', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      queue: [
        // No stamps at all — never entered the pipeline.
        archiveItem('n-1', 'pending'),
        // A `pending` stamp with nothing after it: still queued, so there
        // is no "started" instant yet for a wait to be measured up to.
        archiveItem('n-2', 'pending', { stageAt: { pending: '2026-09-01T09:00:00.000Z' } }),
        // Queue wait is known (pending -> dispatched); preflight never ran.
        archiveItem('n-3', 'dispatched', {
          stageAt: {
            pending: '2026-09-01T09:00:00.000Z',
            dispatched: '2026-09-01T09:05:00.000Z'
          }
        })
      ],
      attention: []
    };

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.queryByTestId('run-detail-lead-n-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-lead-n-2')).not.toBeInTheDocument();

    const lead = screen.getByTestId('run-detail-lead-n-3');
    expect(lead).toHaveTextContent(`queue ${formatSpanCompact(5 * 60 * 1000)}`);
    expect(lead).not.toHaveTextContent('preflight');
  });

  // run-20261214-114048: four ungroomed items sat above the one dispatched item, each with a grey chip and a `queue 4Xs` lead, and read as items still
  // waiting their turn. A never-worked item now sits below the rest, receded, and says `not run`.
  it('moves never-worked items below the rest, recedes them, and leads them with "not run" instead of a queue wait', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const stamps = { pending: '2026-09-01T09:00:00.000Z', preflight: '2026-09-01T09:00:43.000Z' };
    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      queue: [
        archiveItem('u-1', 'ungroomed', { stageAt: stamps }),
        archiveItem('s-1', 'skipped', { stageAt: stamps }),
        archiveItem('d-1', 'dispatched', { stageAt: { ...stamps, dispatched: '2026-09-01T09:01:00.000Z' } }),
        archiveItem('a-1', 'needs-answers', { stageAt: stamps }),
        archiveItem('u-2', 'ungroomed', { stageAt: stamps })
      ],
      attention: []
    };

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    const ids = within(screen.getByTestId('run-detail-items'))
      .getAllByTestId(/^run-detail-item-[a-z]-\d$/)
      .map((el) => el.getAttribute('data-testid')?.replace('run-detail-item-', ''));
    // Worked items first, then never-worked ones, each half in queue order. `needs-answers` stays with the worked half: it is waiting on a person.
    expect(ids).toEqual(['d-1', 'a-1', 'u-1', 's-1', 'u-2']);

    for (const id of ['u-1', 's-1', 'u-2']) {
      expect(screen.getByTestId(`run-detail-item-${id}`)).toHaveClass('run-drawer-item-not-run');
      expect(screen.getByTestId(`run-detail-lead-${id}`)).toHaveTextContent(/^not run$/);
    }
    expect(screen.getByTestId('run-detail-item-d-1')).not.toHaveClass('run-drawer-item-not-run');
    expect(screen.getByTestId('run-detail-lead-d-1')).toHaveTextContent('queue');
  });

  it('rollup sums machine time across items and excludes queue wait', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      queue: [
        // 20 minutes of `pending` (queue wait — must not reach the rollup),
        // then a 5-minute `dispatched` span.
        archiveItem('r-1', 'merged', {
          stageAt: {
            pending: '2026-09-01T09:00:00.000Z',
            dispatched: '2026-09-01T09:20:00.000Z',
            merged: '2026-09-01T09:25:00.000Z'
          }
        }),
        // A different queue wait (3 minutes), then a 10-minute `dispatched`
        // span — deliberately uneven so the two items' own waits could not
        // coincidentally sum to the `dispatched` total below.
        archiveItem('r-2', 'merged', {
          stageAt: {
            pending: '2026-09-01T10:00:00.000Z',
            dispatched: '2026-09-01T10:03:00.000Z',
            merged: '2026-09-01T10:13:00.000Z'
          }
        })
      ],
      attention: []
    };

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-machine-dispatched')).toHaveTextContent(formatSpanCompact(15 * 60 * 1000));
    // Neither item ever recorded a `preflight` arrival, so the row must
    // read the honest "nothing recorded" dash, not a zero.
    expect(screen.getByTestId('run-detail-machine-preflight')).toHaveTextContent('—');
    // One rollup per run, not one per item — StageBars is called exactly
    // once here regardless of queue length.
    expect(screen.getAllByTestId('run-detail-machine')).toHaveLength(1);
  });

  // This case fakes timers, because it is the one
  // case testing the one-second clock: `useNow` has to both tick while a
  // selection is live-backed and fresh AND install nothing at all once it is
  // archived (a crashed run's minute clock is `RunDetail · crashed marker`'s). `jest.advanceTimersByTimeAsync(0)` (rather than a
  // bare `await Promise.resolve()`) is runs-view.test.tsx's own technique
  // for draining a fetch's microtask under fake timers without letting any
  // fake time actually elapse.
  it('live selection ticks every second and an archived one installs no timer', async () => {
    jest.useFakeTimers();

    // Computed AFTER `useFakeTimers()` so `Date.now()` is the frozen fake
    // clock, not the real one — the render below reads that same frozen
    // instant for its own initial `now`, so the first assertion lands on
    // exactly 600_000ms with nothing to round.
    const fixingAt = new Date(Date.now() - 600_000).toISOString();
    const fixingSummary: OrchestratorArchiveRun = {
      ...primarySummary(),
      queue: [archiveItem('f-1', 'fixing', { stageAt: { fixing: fixingAt } })]
    };
    const fixingLive: LiveRun = {
      fresh: true,
      pauseRequested: false,
      stopRequested: false,
      runId: RUN_ID,
      project: PROJECT,
      status: 'running',
      startedAt: fixingAt,
      updatedAt: fixingAt,
      maxItems: null,
      mergeMode: 'merge',
      mergeModeEffective: 'merge',
      mergeModeNote: null,
      prTarget: null,
      prUrl: null,
      base: 'main',
      questionMode: 'park',
      attention: [],
      queue: [liveItem('f-1', 'fixing', { stageAt: { fixing: fixingAt } })]
    };

    const { unmount } = render(<RunDetail summary={fixingSummary} live={fixingLive} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-track-f-1-fixing-val')).toHaveTextContent('10m 00s');

    act(() => {
      jest.advanceTimersByTime(1_000);
    });

    expect(screen.getByTestId('run-track-f-1-fixing-val')).toHaveTextContent('10m 01s');
    // The run-level rollup ticks off the SAME `now`, off the SAME open
    // span — it must not still read the absent-stage dash.
    expect(screen.getByTestId('run-detail-machine-fixing')).not.toHaveTextContent('—');

    // Unmount before mounting the archived case: proves the FIRST
    // instance's own interval is gone (RunDetail.tsx owns no timer of its
    // own beyond `useNow`'s), so the assertion below is about the SECOND
    // instance, not leftover state from the first.
    unmount();

    mockFetchArchivedRun.mockResolvedValue(primaryFull());
    render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });

    // `live` is `null` for this whole instance's life, so `fetchedRun`
    // landing must not have started a timer anyway — pinning that `useNow`
    // reads the `live` entry, never `source !== null` or similar, which
    // would incorrectly re-enable ticking the moment a fetch resolves.
    expect(jest.getTimerCount()).toBe(0);
  });

  /**
   * bug-15 on the Runs pane, against the shape of the real run it was filed
   * from (`run-20260901-112035`: aborted, bug-2 frozen at `dispatched`, its
   * `preflight` stamp 7m 24s before the run's last heartbeat).
   *
   * The pane is where the contradiction was loudest, because it prints both
   * numbers on one screen: `runWallMs` in the header correctly reported the
   * run's own 7m 35s while the row directly beneath it reported `now −
   * preflight` — ~32 hours when this bug was groomed, and growing on every
   * remount and focus refetch.
   */
  it("freezes an aborted run's in-flight row at the last heartbeat, no longer than the run itself", () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const aborted: OrchestratorArchiveRun = {
      ...primarySummary(),
      status: 'aborted',
      startedAt: '2026-09-01T11:20:35.499Z',
      updatedAt: '2026-09-01T11:28:10.999Z',
      attention: [],
      queue: [
        archiveItem('bug-2', 'dispatched', {
          stageAt: {
            pending: '2026-09-01T11:20:35.499Z',
            preflight: '2026-09-01T11:20:46.414Z',
            dispatched: '2026-09-01T11:21:05.935Z'
          }
        })
      ]
    };

    render(<RunDetail summary={aborted} live={null} {...CONTROL_PROPS} />);

    // 444585ms — and it stays that number however long ago the run died,
    // because nothing in the reading touches the wall clock any more. (The
    // suite runs with a real clock here, days after those stamps; before the
    // fix this assertion could not even have been written as a constant.)
    expect(screen.getByTestId('run-detail-item-time-bug-2')).toHaveTextContent('7m 24s elapsed');

    // The stage it died on wears the stalled dot, not the cyan pulsing
    // `run-track-dot-current` — the app's one "happening right now" signal.
    const node = screen.getByTestId('run-track-bug-2-dispatched');
    expect(node.querySelector('.run-track-dot')).toHaveClass('run-track-dot-stalled');
    expect(node.querySelector('.run-track-dot')).not.toHaveClass('run-track-dot-current');

    // The cross-surface rule, asserted as a comparison rather than as two
    // constants: no item's reading may exceed its own run's wall time. The
    // facts strip prints `formatSpanCompact` (7m), the row `formatSpan` (7m
    // 24s), so this is pinned on the underlying numbers via their own libs in
    // run-time.test.ts and stated here in the two strings a person reads.
    //   task-38 moved the word: the reading is a `wall` fact on a finished run
    // and an `elapsed` one while it is going, which is the same number under
    // whichever of the two is true, rather than "elapsed" on a run that
    // stopped days ago.
    expect(screen.getByTestId('run-detail-time')).toHaveTextContent('7m');
    expect(screen.getByTestId('run-detail-time').parentElement).toHaveTextContent('wall');
  });

  it("reads an item's fix loops against the run's own limit, and leaves the header chip the run's total", () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    const summary = primarySummary();
    summary.fixLoopLimit = 4;
    summary.queue[0].fixLoops = 2;

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-track-a-1-loops').textContent).toBe('2 of 4');
    expect(screen.getByTestId('run-detail-chip-fixloops')).toHaveTextContent('2 fix loops');
  });

  it('fix loops show as a badge, not a line', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-track-a-1-loops')).toHaveTextContent('×1');

    const item = screen.getByTestId('run-detail-item-a-1');
    expect(within(item).queryAllByText(/^\d+ fix loops?$/)).toHaveLength(0);

    expect(screen.queryByTestId('run-detail-stagebar-a-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-caption-a-1')).not.toBeInTheDocument();
  });

  // Task 9 ("surface a run's merge mode and any downgrade"), brief case 2:
  // a run that ASKED for `merge` but is actually running `branch` (design
  // §5.2's mid-queue denial) must show the two-field distinction rather
  // than collapse it into one value — the badge names WHAT is happening
  // now, `mergeModeNote` names WHY it differs from what was asked for, and
  // both have to be visible as their own, separately findable pieces of
  // text for a reader to tell "chose branch mode" apart from "was denied a
  // merge and fell back to it".
  it("shows a downgraded run's mode badge and its note as two distinct, visible facts", () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      mergeMode: 'merge',
      mergeModeEffective: 'branch',
      mergeModeNote: 'classifier denied the merge on g-1',
      base: 'main',
      questionMode: 'park',
      queue: [archiveItem('g-1', 'branched', { branch: 'backlog/g-1' })]
    };

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-mode')).toHaveTextContent('branch mode (downgraded)');
    // The note is the free-text reason, verbatim — not folded into the
    // badge's own short word, and not paraphrased.
    expect(screen.getByTestId('run-detail-mode-note')).toHaveTextContent('classifier denied the merge on g-1');
  });

  // The other half of "not collapsed": a run that was TOLD to run in
  // branch mode from the start (`mergeMode` and `mergeModeEffective`
  // already agree) shows the same badge with no "(downgraded)" suffix, and
  // — because there is nothing to explain — no note banner at all.
  // Asserted on the SAME summary shape as the test above but for the
  // deliberate-choice case, so a future change that always renders the note
  // whenever `mergeModeEffective === 'branch'` (rather than only when it
  // DIFFERS from `mergeMode`) fails exactly here.
  it("shows a deliberately-chosen branch-mode run's badge with no downgrade note", () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      mergeMode: 'branch',
      mergeModeEffective: 'branch',
      mergeModeNote: null,
      base: 'main',
      questionMode: 'park',
      queue: [archiveItem('g-1', 'branched', { branch: 'backlog/g-1' })]
    };

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    const badge = screen.getByTestId('run-detail-mode');
    expect(badge).toHaveTextContent('branch mode');
    expect(badge).not.toHaveTextContent('downgraded');
    expect(screen.queryByTestId('run-detail-mode-note')).not.toBeInTheDocument();
  });

  // --- task-44: the base ------------------------------------------------
  //
  // Which branch a run wrote to is not recoverable from anything else after
  // the fact — the merge commits are on the base, not in any file this app
  // keeps — so a runs history that omitted it would lie by omission.

  // --- pr mode (spec §5): the pill and the link-out ----------------------
  it('draws the PR mode pill for a pr run', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      mergeMode: 'pr',
      mergeModeEffective: 'pr',
      prTarget: 'main',
      base: 'backlog/run-2026-10-15-1'
    };
    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-mode')).toHaveTextContent('PR mode');
    expect(screen.queryByTestId('run-detail-mode-note')).not.toBeInTheDocument();
  });

  it('links a set prUrl as PR #<n>, opened in a new tab without an opener', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const prUrl = 'https://github.com/acme/widgets/pull/275';
    const summary: OrchestratorArchiveRun = { ...primarySummary(), mergeMode: 'pr', mergeModeEffective: 'pr', prTarget: 'main', prUrl };
    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    const link = screen.getByTestId('run-detail-pr-link');
    expect(link).toHaveTextContent('#275');
    expect(link).toHaveAttribute('href', prUrl);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('draws no PR link when prUrl is null', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = { ...primarySummary(), mergeMode: 'pr', mergeModeEffective: 'pr', prTarget: 'main', prUrl: null };
    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.queryByTestId('run-detail-pr-link')).not.toBeInTheDocument();
  });

  // The server's sanitiser already nulls a bad URL, so this payload cannot arrive; the component refuses it anyway because an href is the one place a
  // client-side lapse becomes script execution (the `linkBase` reasoning).
  it('draws no PR link for a prUrl that is not a GitHub pull-request URL', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = { ...primarySummary(), mergeMode: 'pr', mergeModeEffective: 'pr', prUrl: 'javascript:alert(1)' };
    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.queryByTestId('run-detail-pr-link')).not.toBeInTheDocument();
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it('renders the run base', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = { ...primarySummary(), base: 'feature/x' };
    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-base')).toHaveTextContent('feature/x');
  });

  it('renders the base for a main run too, unlike the mode pill', () => {
    // The deliberate asymmetry with `run-detail-mode` directly above, which
    // hides itself for a plain merge-mode run. A mode pill marks a run that
    // DEVIATED, so its absence is itself a reading; a base is where the work
    // went, and a field that appeared only sometimes would read as an anomaly
    // on the runs that had it. Asserted together so a future "tidy-up" that
    // made base behave like mode fails here rather than silently.
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = { ...primarySummary(), base: 'main', mergeMode: 'merge', mergeModeEffective: 'merge', mergeModeNote: null };
    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-base')).toHaveTextContent('main');
    expect(screen.queryByTestId('run-detail-mode')).not.toBeInTheDocument();
  });

  // Brief case 4: the detail pane for a branch-mode run lists the branches
  // still waiting to be merged by hand, each with the literal command a
  // person runs to do it — the one thing a stage chip cannot say on its
  // own. Two branched items, in queue order, so this also pins that the
  // list is not silently limited to one entry.
  it('lists every branched item with its literal git merge --no-ff command', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      mergeMode: 'branch',
      mergeModeEffective: 'branch',
      mergeModeNote: null,
      base: 'main',
      questionMode: 'park',
      queue: [archiveItem('h-1', 'branched', { branch: 'backlog/h-1' }), archiveItem('h-2', 'branched', { branch: 'backlog/h-2' })]
    };

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-branches')).toBeInTheDocument();
    expect(screen.getByTestId('run-detail-branch-h-1')).toHaveTextContent('git merge --no-ff refs/heads/backlog/h-1');
    expect(screen.getByTestId('run-detail-branch-h-2')).toHaveTextContent('git merge --no-ff refs/heads/backlog/h-2');
  });

  // The fallback half of that same feature: a hand-edited or corrupted run
  // file can leave `branch` null on an item that nonetheless reached
  // `branched` (CLAUDE.md's own invariant says this cannot happen from a
  // real orchestrator run, but this pane still has to degrade gracefully
  // rather than print "git merge --no-ff null"). `DetailRow.branch`'s own
  // doc comment names `backlog/<id>` as the rebuilt fallback.
  it('rebuilds the branch name from the id when a branched item carries no branch field', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      mergeMode: 'branch',
      mergeModeEffective: 'branch',
      mergeModeNote: null,
      base: 'main',
      questionMode: 'park',
      queue: [archiveItem('h-3', 'branched', { branch: null })]
    };

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-branch-h-3')).toHaveTextContent('git merge --no-ff refs/heads/backlog/h-3');
  });

  // Brief case 5: a run holding items in BOTH success exits at once (design
  // §5.2's mid-queue denial — some items merged before it, the rest
  // branched after) must count both, hiding neither. The pre-existing
  // `merged` chip only ever counted `stage === 'merged'`; this pins the new
  // `branched` chip beside it so a reader sees both numbers rather than
  // just the merged half.
  it('shows a merged chip and a branched chip together for a run holding both exits, hiding neither', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      mergeMode: 'merge',
      mergeModeEffective: 'branch',
      mergeModeNote: 'classifier denied the merge on k-3',
      base: 'main',
      questionMode: 'park',
      attention: [],
      queue: [
        archiveItem('k-1', 'merged'),
        archiveItem('k-2', 'merged'),
        archiveItem('k-3', 'branched', { branch: 'backlog/k-3' }),
        archiveItem('k-4', 'branched', { branch: 'backlog/k-4' })
      ]
    };

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-chip-merged')).toHaveTextContent('2');
    expect(screen.getByTestId('run-detail-chip-branched')).toHaveTextContent('2');
  });

  // Brief case 3, the regression guard: a plain merge-mode run — the shape
  // `primarySummary()` already builds, and every run ever archived before
  // this feature existed — must render byte-identically to today. None of
  // Task 9's four additions (the mode badge, the downgrade note, the
  // branched chip, the "Branches to merge" list) may appear at all for it.
  it('renders a merge-mode run byte-identically to before this feature: none of the four new elements appear', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));

    const summary = primarySummary();
    expect(summary.mergeMode).toBe('merge');
    expect(summary.mergeModeEffective).toBe('merge');

    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(screen.queryByTestId('run-detail-mode')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-mode-note')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-chip-branched')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-detail-branches')).not.toBeInTheDocument();
  });
});

/* task-17 — the sheet's own half of the shared controls. What this block
   proves is the WIRING (which run object each shape hands down), not the
   table — that lives in test/runs/run-controls.test.tsx, and the crashed row of it
   in test/watchdog/watchdog-coupling.test.tsx.
     task-38 made this head a `SheetHead`, so the selector moved from this
   file's own `.run-detail-head` to the primitive's `.ui-sheet-head`. The cases
   moved with it rather than being deleted: what they assert — that the
   controls are in the HEAD and not loose in the body — is unchanged, and it is
   the only thing keeping "one Resume per run state" anchored to a place. */
describe('RunDetail — the controls in its head', () => {
  const OPEN_GATE = { canResume: true, blockedReason: null };

  function head(): HTMLElement {
    return document.querySelector('.ui-sheet-head') as HTMLElement;
  }

  it('offers Pause for a live fresh run', () => {
    render(
      <RunDetail
        summary={primarySummary()}
        live={{ ...primaryFull(), status: 'running', fresh: true }}
        gate={OPEN_GATE}
        resuming={false}
        onChanged={() => {}}
      />
    );
    expect(within(head()).getByTestId('run-controls-pause')).toBeInTheDocument();
  });

  it('offers Cancel and the note once a pause is pending', () => {
    render(
      <RunDetail
        summary={primarySummary()}
        // `primaryFull`'s own queue is all merged (it is the finished
        // fixture), so a-2 is re-staged here: the note names the item the run
        // will finish before it stops, and there has to BE one for that half
        // of the copy to be under test at all.
        live={{
          ...primaryFull(),
          status: 'running',
          fresh: true,
          pauseRequested: true,
          queue: [liveItem('a-1', 'merged'), liveItem('a-2', 'reviewing')]
        }}
        gate={OPEN_GATE}
        resuming={false}
        onChanged={() => {}}
      />
    );
    expect(within(head()).getByTestId('run-controls-cancel')).toBeInTheDocument();
    expect(within(head()).getByTestId('run-controls-note')).toHaveTextContent('Pausing after a-2');
  });

  // The synthesised-run path: no live entry at all, `paused` read off the
  // archive record. This is the shape the pane exists to cover — a paused run
  // has no live entry once its file is superseded, and it is still the one
  // finished status with something to offer.
  it('offers Resume for a paused summary with no live entry', () => {
    render(<RunDetail summary={{ ...primarySummary(), status: 'paused' }} live={null} gate={OPEN_GATE} resuming={false} onChanged={() => {}} />);
    expect(within(head()).getByTestId('run-controls-resume')).toBeInTheDocument();
  });

  it('shows the resuming placeholder instead of the button while a resume is in flight', () => {
    render(<RunDetail summary={{ ...primarySummary(), status: 'paused' }} live={null} gate={OPEN_GATE} resuming onChanged={() => {}} />);
    expect(within(head()).getByTestId('run-controls-resuming')).toHaveTextContent('Resuming…');
  });

  it('offers nothing for a finished run', () => {
    render(<RunDetail summary={primarySummary()} live={null} gate={OPEN_GATE} resuming={false} onChanged={() => {}} />);
    for (const testid of ['run-controls-pause', 'run-controls-cancel', 'run-controls-resume']) {
      expect(within(head()).queryByTestId(testid)).toBeNull();
    }
  });
});

/**
 * bug-29 — the pane's own half of "the stages below MOVE now; say they are
 * last-reported". `RunsView`'s suite drives the whole surface end to end
 * (the badge on both sites, the two chips, the poll actually advancing a
 * stale run's stage); these two cases pin the one branch that suite cannot
 * reach through the live payload, because the server would never build it.
 */
describe('RunDetail · crashed marker', () => {
  /** `status: 'running'`, heartbeat stale — `isCrashed`'s exact condition. */
  function crashedLive(over: Partial<LiveRun> = {}): LiveRun {
    return { ...primaryFull(), status: 'running', fresh: false, ...over };
  }

  it('names the last heartbeat as a clock time, not a ticking age', () => {
    // A clock stamp rather than "no heartbeat for 46m" on purpose: the Live
    // row carries the age, and every other reading on this pane is frozen at
    // the dead heartbeat. The stamp names its day (#883): a run that died
    // yesterday must not read as one that beat this morning.
    render(<RunDetail summary={primarySummary()} live={crashedLive()} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-crashed')).toHaveTextContent(`last heartbeat ${formatDatedClock('2026-09-01T09:30:00.000Z', Date.now(), ZONE)}`);
    expect(screen.getByTestId('run-detail-crashed')).toHaveTextContent('every stage below is last reported, not current');
  });

  describe('left open past midnight (#883)', () => {
    const MIN = 60_000;
    // 23:55 on Thursday 22 Oct in the pinned New York zone (UTC-4).
    const LATE = Date.parse('2026-10-23T03:55:00.000Z');
    const stamp = (ms: number): string => new Date(ms).toISOString();

    /** A run whose one item is mid-stage, so every duration on the pane has an open span that a moving clock could stretch. */
    function midStage(updatedAt: number, over: Partial<LiveRun> = {}): LiveRun {
      const stageAt = { dispatched: stamp(updatedAt - 20 * MIN), fixing: stamp(updatedAt - 10 * MIN) };
      return crashedLive({ startedAt: stamp(updatedAt - 30 * MIN), updatedAt: stamp(updatedAt), queue: [liveItem('f-1', 'fixing', { stageAt })], ...over });
    }
    const note = (): HTMLElement => screen.getByTestId('run-detail-crashed');
    const durations = (): (string | null)[] =>
      ['run-detail-time', 'run-detail-item-time-f-1', 'run-track-f-1-fixing-val', 'run-detail-machine-fixing'].map((id) => screen.getByTestId(id).textContent);

    beforeEach(() => {
      jest.useFakeTimers({ now: LATE });
    });

    it('names the day of the last heartbeat once midnight passes, with no new payload', () => {
      render(<RunDetail summary={primarySummary()} live={midStage(LATE - 25 * MIN)} {...CONTROL_PROPS} />);
      expect(note()).toHaveTextContent('last heartbeat 23:30 ·');

      act(() => {
        jest.advanceTimersByTime(6 * MIN);
      });

      expect(note()).toHaveTextContent('last heartbeat Thu 23:30 ·');
    });

    it('does the same for a run that crashed while the sheet was open', () => {
      const beat = LATE - 5 * MIN;
      const { rerender } = render(<RunDetail summary={primarySummary()} live={midStage(beat, { fresh: true })} {...CONTROL_PROPS} />);
      rerender(<RunDetail summary={primarySummary()} live={midStage(beat)} {...CONTROL_PROPS} />);
      expect(note()).toHaveTextContent('last heartbeat 23:50 ·');

      act(() => {
        jest.advanceTimersByTime(6 * MIN);
      });

      expect(note()).toHaveTextContent('last heartbeat Thu 23:50 ·');
    });

    // The heartbeat is 5 minutes old by this clock and past the 15-minute line by the server's: a browser that runs behind the API host. Only `fresh`
    // knows the run is dead, so a reading that asked this clock alone would count on until it reached the line, then jump back.
    it.each([
      ['a browser clock in step with the server', 25 * MIN],
      ['a browser clock behind the server’s', 5 * MIN]
    ])('holds every duration at the heartbeat while the clock ticks: %s', (_label, age) => {
      render(<RunDetail summary={primarySummary()} live={midStage(LATE - age)} {...CONTROL_PROPS} />);
      const before = durations();
      expect(before[0]).toBe('30m');
      expect(before[2]).toContain('10m');

      for (let minute = 0; minute < 20; minute += 1) {
        act(() => {
          jest.advanceTimersByTime(MIN);
        });
        expect(durations()).toEqual(before);
      }
    });

    it('ticks once a minute, not once a second', () => {
      const interval = jest.spyOn(global, 'setInterval');
      try {
        render(<RunDetail summary={primarySummary()} live={midStage(LATE - 25 * MIN)} {...CONTROL_PROPS} />);
        expect(interval.mock.calls.map((call) => call[1])).toEqual([MIN]);
      } finally {
        interval.mockRestore();
      }
    });
  });

  it('still carries the qualifier when the heartbeat stamp will not parse', () => {
    // An unreadable `updatedAt` is exactly the run the server already reads as
    // un-fresh, so it arrives here crashed with no stamp to print. The
    // qualifier is the load-bearing half and must not disappear with the
    // stamp — otherwise the head says `crashed` over a queue of stages with
    // nothing anywhere saying they are old.
    render(<RunDetail summary={primarySummary()} live={crashedLive({ updatedAt: 'not-a-date' })} {...CONTROL_PROPS} />);

    const note = screen.getByTestId('run-detail-crashed');
    expect(note).toHaveTextContent('heartbeat stopped');
    expect(note).toHaveTextContent('every stage below is last reported, not current');
  });
});

/* 2026-09-17: the ORDER of the body is a design decision (DESIGN.md §8.4.1), picked with the wide layout — the selected run's own statistics go to the foot,
   and Attention goes last, reversing task-38's move of it to the top. An order is exactly the kind of thing a later hand "tidies" back without a test going
   red, because every block still renders and every other case here reads its block by test id, not by position. So these three read position and nothing
   else: what each block contains is the other describes' business. */
describe('RunDetail · body order (2026-09-17)', () => {
  /** The section labels in document order. The machine-time heading carries its `queue wait excluded` caveat as a second child, so this reads each heading's
   *  FIRST node rather than its whole text — the label is what is being ordered, the caveat is another case's. */
  function headings(): string[] {
    return Array.from(document.querySelectorAll('.run-detail-heading')).map((h) => (h.childNodes[0]?.textContent ?? '').trim());
  }

  function precedes(a: Element, b: Element): boolean {
    return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  }

  it('renders items, then this run’s machine time, then attention last', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);

    expect(headings()).toEqual(['Items', 'Machine time by stage', 'Attention']);
    expect(precedes(screen.getByTestId('run-detail-items'), screen.getByTestId('run-detail-machine'))).toBe(true);
    expect(precedes(screen.getByTestId('run-detail-machine'), screen.getByTestId('run-detail-attention-a-2'))).toBe(true);
  });

  it('puts branches to merge first when the run has any', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      mergeMode: 'branch',
      mergeModeEffective: 'branch',
      mergeModeNote: null,
      base: 'main',
      questionMode: 'park',
      queue: [archiveItem('h-1', 'branched', { branch: 'backlog/h-1' }), archiveItem('h-2', 'branched', { branch: 'backlog/h-2' })]
    };
    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    expect(headings()).toEqual(['Branches to merge', 'Items', 'Machine time by stage', 'Attention']);
  });

  it('puts the parked block between the branch list and the items, and leaves attention last', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    const summary: OrchestratorArchiveRun = {
      ...primarySummary(),
      mergeMode: 'branch',
      mergeModeEffective: 'branch',
      queue: [archiveItem('h-1', 'branched', { branch: 'backlog/h-1' }), archiveItem('h-2', 'parked', { branch: 'backlog/h-2' })]
    };
    const parked: ResolveParkedRun = {
      project: summary.project,
      runId: summary.runId,
      live: null,
      questions: 0,
      items: [
        {
          id: 'h-2',
          title: 'h-2 title',
          reason: 'one finding left',
          hint: 'will look into it',
          issue: 'open',
          pr: null,
          counts: true,
          state: null,
          note: null,
          loop: null,
          loops: null
        }
      ]
    };
    const { rerender } = render(<RunDetail summary={summary} live={null} parked={{ run: parked, onResolve: () => Promise.resolve() }} {...CONTROL_PROPS} />);

    const block = screen.getByTestId('resolve-parked');
    const [branches, items] = ['Branches to merge', 'Items'].map((name) => screen.getByText(name));
    expect(precedes(branches, block)).toBe(true);
    expect(precedes(block, items)).toBe(true);
    // The block is a card with a head of its own, not another section of the sheet: the section labels are what they were.
    expect(headings()).toEqual(['Branches to merge', 'Items', 'Machine time by stage', 'Attention']);

    rerender(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);
    expect(screen.queryByTestId('resolve-parked')).toBeNull();
  });

  it('keeps the empty attention state at the foot', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    render(<RunDetail summary={{ ...primarySummary(), attention: [] }} live={null} {...CONTROL_PROPS} />);

    const empty = screen.getByText('nothing needs a look');
    expect(empty).toHaveClass('drawer-empty');
    expect(precedes(screen.getByTestId('run-detail-machine'), empty)).toBe(true);
  });
});

/*
  Multi-dashboard task 10: a remote run's sheet says which machine it is on, in the facts strip beside started / finished / status. The sentence in the controls'
  slot is untouched — it says where the controls are, this says whose run it is. A local run, and a remote one the caller has no label for, draw no such fact.
*/
describe('RunDetail — the machine a remote run is on', () => {
  it('draws the machine as a fact for a remote run, beside the unchanged controls sentence', () => {
    render(<RunDetail summary={primarySummary()} live={primaryFull()} remote machine="Pro" {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-on-machine')).toHaveTextContent('Pro');
    expect(screen.getByTestId('run-detail-facts')).toContainElement(screen.getByTestId('run-detail-on-machine'));
    expect(screen.getByTestId('run-detail-remote')).toHaveTextContent('controls live on the machine that ran it');
  });

  it('draws no machine fact for a local run, nor for a remote run with no machine', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    const { rerender } = render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);
    expect(screen.queryByTestId('run-detail-on-machine')).toBeNull();

    rerender(<RunDetail summary={primarySummary()} live={primaryFull()} remote machine={null} {...CONTROL_PROPS} />);
    expect(screen.queryByTestId('run-detail-on-machine')).toBeNull();
  });
});

/*
  #1030: a claim comment publishes each verify command and its result but not what it printed, so a red check of a remote run says where the output is instead
  of drawing an empty box. An older driver still publishes the output, and a local run has its own, so both draw it as before.
*/
describe('RunDetail — a red check with no output', () => {
  const tailOf = (id: string) => screen.getByTestId(`run-detail-verify-${id}`).querySelector('.run-drawer-item-verify-tail')?.textContent;

  it('says the output is on the machine that ran it, for a remote run whose last row is red with an empty tail', () => {
    render(<RunDetail summary={primarySummary()} live={primaryFull({ a1: '', a2: '' })} remote machine="Pro" {...CONTROL_PROPS} />);

    expect(tailOf('a-2')).toBe('output is on Pro');
    expect(tailOf('a-1')).toBe('');
  });

  it('says so without a name when the claims recorded no machine', () => {
    render(<RunDetail summary={primarySummary()} live={primaryFull({ a2: '' })} remote machine={null} {...CONTROL_PROPS} />);

    expect(tailOf('a-2')).toBe('output is on the machine that ran it');
  });

  it('draws the output an older driver published, and a local run-s own, as before', () => {
    const { rerender } = render(<RunDetail summary={primarySummary()} live={primaryFull()} remote machine="Pro" {...CONTROL_PROPS} />);
    expect(tailOf('a-2')).toBe('boom output');

    rerender(<RunDetail summary={primarySummary()} live={primaryFull()} {...CONTROL_PROPS} />);
    expect(tailOf('a-2')).toBe('boom output');

    rerender(<RunDetail summary={primarySummary()} live={primaryFull({ a2: '' })} {...CONTROL_PROPS} />);
    expect(tailOf('a-2')).toBe('');
  });
});

/*
  Plan 3 task 6 (spec §4.6): the detail is item-first — the head carries the status pill and the controls, the facts are a glyph-labelled grid, each item reads its
  real stage word as an outcome pill, and a pr-mode run closes on `PR opened · <base> → <target> · #<n>`.
*/
describe('RunDetail — item-first restyle', () => {
  function prSummary(prUrl: string | null): OrchestratorArchiveRun {
    return { ...primarySummary(), mergeMode: 'pr', mergeModeEffective: 'pr', base: 'backlog/run-1', prTarget: 'main', prUrl };
  }

  it('closes a pr-mode run on its outcome line, with the number as the link', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    render(<RunDetail summary={prSummary('https://github.com/acme/widgets/pull/462')} live={null} {...CONTROL_PROPS} />);

    expect(screen.getByTestId('run-detail-pr-outcome')).toHaveTextContent('PR opened · backlog/run-1 → main · #462');
    expect(screen.getByTestId('run-detail-pr-link')).toHaveAttribute('href', 'https://github.com/acme/widgets/pull/462');
  });

  it('draws no outcome line without a prUrl', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    render(<RunDetail summary={prSummary(null)} live={null} {...CONTROL_PROPS} />);

    expect(screen.queryByTestId('run-detail-pr-outcome')).not.toBeInTheDocument();
  });

  it('reads an item stage as an outcome pill in the stage tone', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    const summary: OrchestratorArchiveRun = { ...primarySummary(), queue: [archiveItem('m-1', 'merged'), archiveItem('f-1', 'fixing')] };
    render(<RunDetail summary={summary} live={null} {...CONTROL_PROPS} />);

    const pillOf = (id: string) => screen.getByTestId(`run-detail-item-${id}`).querySelector('.run-drawer-item-head .ui-pill');
    expect(pillOf('m-1')).toHaveTextContent('merged');
    expect(pillOf('m-1')).toHaveClass('ui-pill-done');
    expect(pillOf('f-1')).toHaveTextContent('fixing');
    expect(pillOf('f-1')).toHaveClass('ui-pill-live');
    expect(document.querySelector('.board-card-stage')).toBeNull();
  });

  it('keeps every fact testid on the element that holds its reading', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    render(<RunDetail summary={prSummary(null)} live={null} remote machine="Pro" {...CONTROL_PROPS} />);

    for (const id of ['run-detail-started', 'run-detail-finished', 'run-detail-time', 'run-detail-on-machine', 'run-detail-base', 'run-detail-mode', 'run-detail-questions']) {
      expect(within(screen.getByTestId('run-detail-facts')).getByTestId(id)).toBeInTheDocument();
    }
    expect(screen.getByTestId('run-detail-base')).toHaveTextContent('backlog/run-1');
  });

  it('puts the status pill and its note in the head, outside the facts', () => {
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    render(<RunDetail summary={primarySummary()} live={null} {...CONTROL_PROPS} />);

    const status = document.querySelector('.runs-status');
    expect(status).toHaveTextContent('done');
    expect(screen.getByTestId('run-detail-facts')).not.toContainElement(status as HTMLElement);
  });
});

/*
  #611: each item row with a session id carries a `Subagents` disclosure — on a local run, while the dashboard has agents on. A remote run's session lives
  on another machine's dashboard, so nothing here could answer for it; with agents off the route is a 409, so the button would only open an error. An ended
  item keeps its button: its subagents are the post-mortem. Closed, the disclosure fetches nothing, so these cases stub `fetch` only to see what opening asks.
*/
describe('RunDetail — subagents per item (#611)', () => {
  const realFetch = global.fetch;
  let urls: string[] = [];
  beforeEach(() => {
    urls = [];
    mockFetchArchivedRun.mockImplementation(() => new Promise(() => {}));
    global.fetch = jest.fn((url: string) => {
      urls.push(url);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ agents: [], running: 0, finished: 0 }) } as Response);
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  function withSessions(): OrchestratorArchiveRun {
    return {
      ...primarySummary(),
      queue: [archiveItem('s-1', 'merged', { sessionId: 's-a' }), archiveItem('s-2', 'failed', { sessionId: 's-b' }), archiveItem('s-3', 'skipped')]
    };
  }
  const buttonsIn = (id: string) => within(screen.getByTestId(`run-detail-item-${id}`)).queryAllByRole('button', { name: 'Subagents' });

  it('2. draws one button per item with a session id, and each asks for its own session’s subagents', async () => {
    render(<RunDetail summary={withSessions()} live={null} agentsOn {...CONTROL_PROPS} />);
    expect(screen.getAllByRole('button', { name: 'Subagents' })).toHaveLength(2);
    expect(buttonsIn('s-1')).toHaveLength(1);
    expect(buttonsIn('s-2')).toHaveLength(1);
    expect(buttonsIn('s-3')).toHaveLength(0);
    expect(urls).toEqual([]);

    await act(async () => {
      buttonsIn('s-1')[0].click();
    });
    await act(async () => {
      buttonsIn('s-2')[0].click();
    });
    expect(urls).toEqual(['/api/agents/sessions/s-a/subagents', '/api/agents/sessions/s-b/subagents']);
  });

  it('3. a remote run draws none, and neither does a local one while agents are off', () => {
    const { rerender } = render(<RunDetail summary={withSessions()} live={primaryFull()} remote agentsOn {...CONTROL_PROPS} />);
    expect(screen.queryAllByRole('button', { name: 'Subagents' })).toHaveLength(0);
    rerender(<RunDetail summary={withSessions()} live={null} agentsOn={false} {...CONTROL_PROPS} />);
    expect(screen.queryAllByRole('button', { name: 'Subagents' })).toHaveLength(0);
  });

  it('4. an ended (merged) item keeps its button', () => {
    render(<RunDetail summary={withSessions()} live={null} agentsOn {...CONTROL_PROPS} />);
    expect(screen.getByTestId('run-detail-item-s-1')).toHaveTextContent('merged');
    expect(buttonsIn('s-1')).toHaveLength(1);
  });
});
