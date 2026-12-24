/**
 * @jest-environment jsdom
 */
import { act, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import RunsView from '../../client/src/components/runs/RunsView';
import { WatchdogMonitor } from '../../client/src/components/runs/WatchdogMonitor';
import { WatchdogGroup } from '../../client/src/components/settings/WatchdogGroup';
import { OrchestratorRunsProvider } from '../../client/src/hooks/OrchestratorRunsContext';
import { setRunsMode } from '../../client/src/hooks/useRunsMode';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import { WATCHDOG_IDLE_POLL_MS, WATCHDOG_POLL_MS } from '../../client/src/hooks/useWatchdog';
import { DEFAULT_WATCHDOG_CONFIG } from '../../shared/types';
import type { OrchestratorRunsPayload, WatchdogStatus } from '../../shared/types';

/**
 * #851: the Watchdog page's own poll keeps the runs payload it annotates current. `useOrchestratorRuns` has no timer while nothing is live, so on an idle
 * machine a run started from a terminal reached this page on a focus event only — and `GET /api/orchestrator/runs` is also what arms the sweeper for such a
 * run (test/orchestrator/orchestrator-arms-sweeper.test.ts), so the missing read left it unarmed too.
 *
 * The cases about WHAT arrives mount the real `RunsView` inside the real `OrchestratorRunsProvider` with only `fetch` stubbed, because the wiring between the
 * two polls is the thing that was missing. No case fires a focus event. The cases about when a read is NOT asked for mount the monitor alone and count
 * `onRunsStale`: with a live run in the payload `useOrchestratorRuns` polls by itself, and a count of requests could not tell its reads from this page's.
 */

const NOW = Date.parse('2026-12-24T12:00:00.000Z');

type LiveRun = OrchestratorRunsPayload['runs'][number];

function watchdogStatus(over: Partial<WatchdogStatus> = {}): WatchdogStatus {
  return { phase: 'idle', nextTickAt: null, config: DEFAULT_WATCHDOG_CONFIG, watching: [], events: [], ...over };
}

function armed(...watching: string[]): WatchdogStatus {
  return watchdogStatus({ phase: 'armed', nextTickAt: new Date(NOW + 3_600_000).toISOString(), watching });
}

function liveRun(over: Partial<LiveRun> = {}): LiveRun {
  return {
    runId: 'run-1',
    project: '/abs/alpha',
    status: 'running',
    startedAt: new Date(NOW - 600_000).toISOString(),
    updatedAt: new Date(NOW - 4_000).toISOString(),
    maxItems: null,
    mergeMode: 'merge',
    mergeModeEffective: 'merge',
    mergeModeNote: null,
    prTarget: null,
    prUrl: null,
    base: 'main',
    questionMode: 'park',
    queue: [],
    attention: [],
    fresh: true,
    pastRuns: 0,
    pauseRequested: false,
    stopRequested: false,
    ...over
  };
}

/** What the two routes answer right now. A case changes it mid-flight, the way a terminal does. */
let served: { watchdog: WatchdogStatus; runs: LiveRun[] };
let reads: { watchdog: number; runs: number };

const realFetch = global.fetch;

/** Parsed afresh per answer, as a real response is: a stub handing back one object would make React skip the render an unchanged status still causes. */
function json(body: unknown): Promise<Response> {
  const text = JSON.stringify(body);
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(JSON.parse(text)) } as unknown as Response);
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  localStorage.clear();
  served = { watchdog: watchdogStatus(), runs: [] };
  reads = { watchdog: 0, runs: 0 };
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/agents/watchdog')) {
      reads.watchdog += 1;
      return json(served.watchdog);
    }
    if (url.endsWith('/api/orchestrator/runs')) {
      reads.runs += 1;
      return json({ runs: served.runs, starting: [], remote: [], remoteStarting: [], usageHold: null } satisfies OrchestratorRunsPayload);
    }
    // Everything else the Runs section reads on mount (archive, agents status, dashboards, project sources) stays unanswered: none of it reaches this page.
    return new Promise<Response>(() => undefined);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  jest.useRealTimers();
  global.fetch = realFetch;
});

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

/** `n` poll periods, one `act` each: React renders when an `act` ends, so several polls inside one would land as a single status. The zero-length step after
 *  each lets the runs read the landed status asked for land too. */
async function polls(n: number, ms: number): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    await advance(ms);
    await advance(0);
  }
}

async function openWatchdogPage(): Promise<void> {
  setRunsMode('watchdog');
  render(
    <OrchestratorRunsProvider>
      <RunsView />
    </OrchestratorRunsProvider>
  );
  await advance(0);
}

describe('Runs › Watchdog keeps the runs payload current (#851)', () => {
  it('shows a run that starts while the page is open and idle, within one idle poll and with no focus event', async () => {
    await openWatchdogPage();
    expect(screen.getByTestId('watchdog-rows-empty')).toHaveTextContent('no running run');

    served.runs = [liveRun()];
    await polls(1, WATCHDOG_IDLE_POLL_MS);

    expect(screen.getByTestId('watchdog-row')).toHaveTextContent('run-1');
  });

  it('reads the runs again when the sweeper turns armed on an id the payload lacks, and the placeholder becomes the row', async () => {
    // Idle on mount with nothing running; then another client's read armed the sweeper, and this page's next status names a run it has never seen.
    await openWatchdogPage();
    served.watchdog = armed('run-1');
    await polls(1, WATCHDOG_IDLE_POLL_MS);
    expect(screen.getByTestId('watchdog-row-missing')).toHaveTextContent('run-1 — not in the runs payload');

    served.runs = [liveRun()];
    await polls(1, WATCHDOG_POLL_MS);

    expect(screen.queryByTestId('watchdog-row-missing')).not.toBeInTheDocument();
    expect(screen.getByTestId('watchdog-row')).toHaveTextContent('run-1');
  });

  it('sends one runs read per watchdog read, never more, while a watched id never appears in the payload', async () => {
    served.watchdog = armed('run-9');
    await openWatchdogPage();

    const before = { ...reads };
    await polls(4, WATCHDOG_POLL_MS);

    expect(reads.watchdog - before.watchdog).toBe(4);
    expect(reads.runs - before.runs).toBe(4);
  });

  it('refreshes the runs while the sweeper is off', async () => {
    served.watchdog = watchdogStatus({ phase: 'off', reason: 'BM_WATCHDOG off' });
    await openWatchdogPage();

    const before = { ...reads };
    await polls(2, WATCHDOG_IDLE_POLL_MS);

    expect(reads.watchdog - before.watchdog).toBe(2);
    expect(reads.runs - before.runs).toBe(2);
  });

  it("sends no runs read from Settings' watchdog card", async () => {
    render(
      <SettingsProvider>
        <OrchestratorRunsProvider>
          <WatchdogGroup onOpenWatchdog={() => undefined} />
        </OrchestratorRunsProvider>
      </SettingsProvider>
    );
    await advance(0);
    // The provider's own mount read, and nothing after it.
    expect(reads).toEqual({ watchdog: 1, runs: 1 });
    await polls(3, WATCHDOG_IDLE_POLL_MS);
    expect(reads).toEqual({ watchdog: 1, runs: 1 });
  });
});

describe('WatchdogMonitor calls onRunsStale only for a payload that may be out of date (#851)', () => {
  function monitor(runs: LiveRun[], onRunsStale: () => void) {
    return (
      <WatchdogMonitor
        runs={runs}
        onRunsStale={onRunsStale}
        onSelectRun={jest.fn()}
        gateFor={() => ({ canResume: true, blockedReason: null })}
        resuming={new Set<string>()}
        onChanged={jest.fn()}
      />
    );
  }

  it('asks for nothing extra on an armed status whose ids are all known', async () => {
    served.watchdog = armed('run-1');
    const onRunsStale = jest.fn();
    render(monitor([liveRun()], onRunsStale));
    await advance(0);
    await polls(3, WATCHDOG_POLL_MS);

    expect(reads.watchdog).toBe(4);
    expect(onRunsStale).not.toHaveBeenCalled();
  });

  it('asks again for a watched run the payload still lists as paused — resumed from a terminal, it keeps its run id', async () => {
    served.watchdog = armed('run-1');
    const onRunsStale = jest.fn();
    render(monitor([liveRun({ status: 'paused', fresh: false })], onRunsStale));
    await advance(0);

    expect(screen.getByTestId('watchdog-row-missing')).toBeInTheDocument();
    expect(onRunsStale).toHaveBeenCalledTimes(1);
  });

  it('is asked by a landed status alone: a new runs payload never starts another read', async () => {
    served.watchdog = armed('run-9');
    const onRunsStale = jest.fn();
    const { rerender } = render(monitor([], onRunsStale));
    await advance(0);
    expect(onRunsStale).toHaveBeenCalledTimes(1);

    rerender(monitor([], onRunsStale));
    rerender(monitor([liveRun()], onRunsStale));
    await advance(0);
    expect(onRunsStale).toHaveBeenCalledTimes(1);
  });
});
