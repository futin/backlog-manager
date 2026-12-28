import { clampWatchdogConfig } from '../../server/src/orchestrator/watchdog-config.util';
import { WatchdogStateService } from '../../server/src/orchestrator/watchdog-state.service';
import { DEFAULT_WATCHDOG_CONFIG } from '../../shared/types';
import { ACCOUNT_A, ACCOUNT_B } from '../helpers/accounts';
import type { OrchestratorRun, OrchestratorRunsPayload, UsageHold } from '../../shared/types';

/**
 * A minimal, fully-typed `OrchestratorRun` plus the two fields `runs()`
 * annotates every entry with (`fresh`, `pastRuns`) — the same shape every
 * element of `OrchestratorRunsPayload.runs` carries. `annotate()` only
 * needs the narrower `OrchestratorRun & { fresh: boolean }`, and `observe()`
 * needs the full payload-element shape; building one object that satisfies
 * both (rather than two near-duplicate helpers) is what this widens for.
 * Defaults describe a fresh, healthy, empty-queue run — every test overrides
 * only the fields its own case cares about.
 */
function fakeRun(
  overrides: Partial<OrchestratorRun & { fresh: boolean; pastRuns: number; pauseRequested: boolean; stopRequested: boolean }> = {}
): OrchestratorRun & { fresh: boolean; pastRuns: number; pauseRequested: boolean; stopRequested: boolean } {
  return {
    runId: 'run-1',
    project: '/p',
    status: 'running',
    startedAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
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
    ...overrides
  };
}

describe('WatchdogStateService', () => {
  const env = { ...process.env };

  beforeEach(() => {
    // BM_AGENTS/BM_WATCHDOG start absent every case, regardless of what the
    // shell running this suite happens to export — each case that cares
    // sets exactly what it needs, explicitly, rather than inheriting
    // whatever a previous case (or the developer's own shell) left behind.
    delete process.env.BM_AGENTS;
    delete process.env.BM_WATCHDOG;
  });

  afterEach(() => {
    process.env = { ...env };
  });

  it('starts idle, with no events and no scheduled tick', () => {
    const service = new WatchdogStateService();
    expect(service.phase).toBe('idle');
    expect(service.events()).toEqual([]);
    expect(service.nextTickAt).toBeNull();
  });

  it('keeps only the newest WATCHDOG_EVENT_CAP (50) events, newest first', () => {
    const service = new WatchdogStateService();
    for (let i = 1; i <= 55; i++) {
      service.push({ project: null, runId: null, kind: 'armed', detail: `event ${i}` });
    }

    const events = service.events();
    expect(events).toHaveLength(50);
    // Newest first: the 55th push is at index 0.
    expect(events[0].detail).toBe('event 55');
    // The first five pushed are the ones the cap dropped.
    const details = events.map((event) => event.detail);
    expect(details).not.toContain('event 1');
    expect(details).not.toContain('event 5');
    expect(details).toContain('event 6');
  });

  it('upsert creates a zeroed entry once, then returns the SAME object on repeat calls', () => {
    const service = new WatchdogStateService();
    const first = service.upsert('r1', '/p');
    const second = service.upsert('r1', '/p');

    expect(second).toBe(first);
    expect(first).toEqual({
      runId: 'r1',
      project: '/p',
      attempts: 0,
      lastSpawnAt: null,
      // bug-19: the resume lock starts unheld, like every other clock on a
      // fresh entry — an entry that came into existence holding one would
      // refuse the very resume that created it.
      resumeSpawnAt: null,
      // bug-35: the refusal counter, which a fresh entry has none of — and
      // which is a SECOND counter rather than a reading of `attempts` above,
      // because a refused spawn starts no session and so may never consume
      // one of the attempts a person budgeted.
      consecutiveFailures: 0,
      lastSessionId: null,
      lastError: null,
      awaitingRecovery: false,
      exhaustedLogged: false,
      disabledLogged: false,
      // bug-39: the `stopped` line's once-per-condition guard, unset like
      // every other log flag on a fresh entry.
      stoppedLogged: false,
      // bug-35's own guard, beside it and for the same reason.
      stalledLogged: false,
      heldLogged: false,
      heldResumePending: false
    });
  });

  it('prune drops every entry whose runId is not in the keep set', () => {
    const service = new WatchdogStateService();
    service.upsert('r1', '/p1');
    service.upsert('r2', '/p2');

    service.prune(new Set(['r2']));

    expect(service.entry('r1')).toBeUndefined();
    expect(service.entry('r2')).toBeDefined();
  });

  it('annotate returns undefined for a fresh running run', () => {
    const service = new WatchdogStateService();
    expect(service.annotate(fakeRun({ status: 'running', fresh: true }), DEFAULT_WATCHDOG_CONFIG)).toBeUndefined();
  });

  it('annotate returns undefined for a done run, even with a stale updatedAt', () => {
    const service = new WatchdogStateService();
    expect(service.annotate(fakeRun({ status: 'done', fresh: false }), DEFAULT_WATCHDOG_CONFIG)).toBeUndefined();
  });

  it('annotates a crashed run with no state entry using zeroed defaults, watchdog enabled', () => {
    process.env.BM_AGENTS = 'on';
    // No BM_WATCHDOG set, no settings file written — spawningEnabled() must
    // read true from BM_AGENTS=on plus both watchdog defaults (env not off,
    // file-absent config defaults to enabled: true).
    const service = new WatchdogStateService();

    const result = service.annotate(fakeRun({ status: 'running', fresh: false }), DEFAULT_WATCHDOG_CONFIG);

    expect(result).toEqual({
      enabled: true,
      attempts: 0,
      maxAttempts: 2,
      lastSpawnAt: null,
      lastSessionId: null,
      lastError: null,
      exhausted: false,
      // bug-35: a crashed run nobody has been refused a resume for yet — the
      // pair reads zero and false for exactly the same reason `attempts` and
      // `exhausted` do above.
      failures: 0,
      failing: false
    });
  });

  it('annotates a crashed run with nothing when the config could not be read (null)', () => {
    process.env.BM_AGENTS = 'on';
    const service = new WatchdogStateService();
    expect(service.annotate(fakeRun({ status: 'running', fresh: false }), null)).toBeUndefined();
  });

  it('reads enabled: false when BM_AGENTS is unset', () => {
    // Same crashed run as the previous case, but BM_AGENTS is left absent
    // (beforeEach's own default) — spawningEnabled() must read false purely
    // from the missing agents flag, with the watchdog's own config and env
    // switch both left at their permissive defaults.
    const service = new WatchdogStateService();
    const result = service.annotate(fakeRun({ status: 'running', fresh: false }), DEFAULT_WATCHDOG_CONFIG);
    expect(result?.enabled).toBe(false);
  });

  it('reads enabled: false when BM_WATCHDOG=off overrides an enabled BM_AGENTS', () => {
    process.env.BM_AGENTS = 'on';
    process.env.BM_WATCHDOG = 'off';
    const service = new WatchdogStateService();
    const result = service.annotate(fakeRun({ status: 'running', fresh: false }), DEFAULT_WATCHDOG_CONFIG);
    expect(result?.enabled).toBe(false);
  });

  it('reads enabled and maxAttempts from the watchdog settings file', () => {
    process.env.BM_AGENTS = 'on';
    const config = clampWatchdogConfig({ enabled: false, maxAttempts: 4 });

    const service = new WatchdogStateService();
    const result = service.annotate(fakeRun({ status: 'running', fresh: false }), config);

    expect(result?.enabled).toBe(false);
    expect(result?.maxAttempts).toBe(4);
  });

  it("annotate reflects an existing entry's attempts and lastSessionId, and derives exhausted from them", () => {
    process.env.BM_AGENTS = 'on';
    const service = new WatchdogStateService();
    const entry = service.upsert('run-1', '/p');
    // Two attempts against the default cap of 2. Nothing sets `exhausted`
    // here because no such field exists to set: the entry records what
    // happened (`attempts`), and the verdict is derived from it against
    // whatever the config says at the moment of the read.
    entry.attempts = 2;
    entry.lastSessionId = 'sess-1';

    const result = service.annotate(fakeRun({ runId: 'run-1', status: 'running', fresh: false }), DEFAULT_WATCHDOG_CONFIG);

    expect(result?.attempts).toBe(2);
    expect(result?.lastSessionId).toBe('sess-1');
    expect(result?.exhausted).toBe(true);
  });

  // The Critical, at the layer that publishes the field: the SAME entry, the
  // same two attempts, read against a cap a person has since raised. A stored
  // flag would still read `true` here — and the board renders its Resume
  // control on this exact boolean, while the sweeper is off spawning again
  // because it re-derives the same comparison every tick.
  it('annotate reports exhausted: false once maxAttempts is raised past the attempts spent', () => {
    process.env.BM_AGENTS = 'on';
    const config = clampWatchdogConfig({ maxAttempts: 3 });

    const service = new WatchdogStateService();
    service.upsert('run-1', '/p').attempts = 2;

    const result = service.annotate(fakeRun({ runId: 'run-1', status: 'running', fresh: false }), config);

    expect(result?.exhausted).toBe(false);
    // The two numbers the sentence is built from ride the same record, out of
    // the same single config read, so a reader can always check it.
    expect(result?.attempts).toBe(2);
    expect(result?.maxAttempts).toBe(3);
  });

  // bug-35, at the same layer and in the same shape: the refusal counter is
  // published beside its own derived verdict, and the verdict is derived from
  // the config read at annotate time rather than stored on the entry. The
  // board draws a Resume control on this boolean too — `watchdogStoodDown`
  // takes `failing` as a third required input — so a stored one would
  // reproduce the Critical the case above pins, for the other counter.
  it("annotate reflects an entry's refusals and derives failing from them against the current cap", () => {
    process.env.BM_AGENTS = 'on';
    const service = new WatchdogStateService();
    const entry = service.upsert('run-1', '/p');
    // Two refusals against the default cap of 2, and NO attempt spent —
    // which is the whole state: every one of those spawns was refused, so
    // none of them started a session.
    entry.consecutiveFailures = 2;

    const result = service.annotate(fakeRun({ runId: 'run-1', status: 'running', fresh: false }), DEFAULT_WATCHDOG_CONFIG);

    expect(result?.failures).toBe(2);
    expect(result?.failing).toBe(true);
    // The counter the cap used to be read from, still zero — the two are
    // published side by side precisely so a reader can tell these apart.
    expect(result?.attempts).toBe(0);
    expect(result?.exhausted).toBe(false);
  });

  it('annotate reports failing: false once maxAttempts is raised past the refusals counted', () => {
    process.env.BM_AGENTS = 'on';
    const config = clampWatchdogConfig({ maxAttempts: 3 });

    const service = new WatchdogStateService();
    service.upsert('run-1', '/p').consecutiveFailures = 2;

    const result = service.annotate(fakeRun({ runId: 'run-1', status: 'running', fresh: false }), config);

    expect(result?.failing).toBe(false);
    expect(result?.failures).toBe(2);
    expect(result?.maxAttempts).toBe(3);
  });

  it('observe does not throw when no armer has been registered', () => {
    const service = new WatchdogStateService();
    const payload: OrchestratorRunsPayload = { runs: [fakeRun({ status: 'running', fresh: false })], starting: [], remote: [], remoteStarting: [], usageHold: null };
    expect(() => service.observe(payload)).not.toThrow();
  });

  it('does not call the armer when no run in the payload is running', () => {
    const service = new WatchdogStateService();
    const spy = jest.fn();
    service.setArmer(spy);

    service.observe({ runs: [fakeRun({ status: 'done', fresh: false })], starting: [], remote: [], remoteStarting: [], usageHold: null });

    expect(spy).not.toHaveBeenCalled();
  });

  it('calls the armer once when a run in the payload is fresh and running', () => {
    const service = new WatchdogStateService();
    const spy = jest.fn();
    service.setArmer(spy);

    service.observe({ runs: [fakeRun({ status: 'running', fresh: true })], starting: [], remote: [], remoteStarting: [], usageHold: null });

    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('calls the armer once when a run in the payload is crashed — crashed is still running', () => {
    const service = new WatchdogStateService();
    const spy = jest.fn();
    service.setArmer(spy);

    service.observe({ runs: [fakeRun({ status: 'running', fresh: false })], starting: [], remote: [], remoteStarting: [], usageHold: null });

    expect(spy).toHaveBeenCalledTimes(1);
  });
});

// What the runs route's pill is drawn from: the sweep's readings, kept per Claude account because two accounts of one machine have two limits.
describe('WatchdogStateService usage readings', () => {
  const hold = (hour: number): UsageHold => ({
    until: `2027-01-15T${String(hour).padStart(2, '0')}:00:00.000Z`,
    resetKnown: true,
    source: 'meter',
    window: 'five_hour',
    message: null,
    project: null,
    runId: null,
    itemId: null
  });
  const NOW = Date.parse('2027-01-15T07:00:00Z');
  const FRESH = 600_000;

  it('serves a stored meter up to USAGE_FRESH_MS old, then nothing', () => {
    const state = new WatchdogStateService();
    const H = hold(8);
    expect(state.meterHold(ACCOUNT_A, NOW)).toBeNull();
    state.setMeterHold(ACCOUNT_A, { hold: H, fetchedAtMs: NOW });
    expect(state.meterHold(ACCOUNT_A, NOW + FRESH)).toBe(H);
    expect(state.meterHold(ACCOUNT_A, NOW + FRESH + 1)).toBeNull();
  });

  it("keeps each account's meter apart, and answers the latest of the fresh ones for no account in particular", () => {
    const state = new WatchdogStateService();
    state.setMeterHold(ACCOUNT_A, { hold: hold(9), fetchedAtMs: NOW });
    state.setMeterHold(ACCOUNT_B, { hold: null, fetchedAtMs: NOW });
    state.setMeterHold(null, { hold: hold(10), fetchedAtMs: NOW - FRESH - 1 });
    expect(state.meterHold(ACCOUNT_B, NOW)).toBeNull();
    expect(state.meterHold(null, NOW)).toEqual(hold(9));
  });

  it("knows the dashboard's default for ten minutes", () => {
    const state = new WatchdogStateService();
    expect(state.defaultAccount(NOW)).toBeNull();
    state.setDefaultAccount(ACCOUNT_A, NOW);
    expect(state.defaultAccount(NOW + FRESH)).toBe(ACCOUNT_A);
    expect(state.defaultAccount(NOW + FRESH + 1)).toBeNull();
    state.setDefaultAccount(null, NOW);
    expect(state.defaultAccount(NOW)).toBeNull();
  });

  it("answers the latest hold a run of ANOTHER account was kept back for, never the asked account's own and never a past one", () => {
    const state = new WatchdogStateService();
    expect(state.heldElsewhere(ACCOUNT_B, NOW)).toBeNull();
    state.setHeldRuns([
      { accountId: ACCOUNT_A, hold: hold(8) },
      { accountId: null, hold: hold(9) },
      { accountId: ACCOUNT_B, hold: hold(10) }
    ]);
    expect(state.heldElsewhere(ACCOUNT_B, NOW)).toEqual(hold(9));
    expect(state.heldElsewhere(ACCOUNT_B, Date.parse('2027-01-15T09:00:00Z'))).toBeNull();
    state.setHeldRuns([]);
    expect(state.heldElsewhere(ACCOUNT_B, NOW)).toBeNull();
  });
});
