import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { UsageHoldService } from '../../server/src/agents/dashboards/usage-hold.service';
import type { DashboardStatusService } from '../../server/src/agents/dashboard-status.service';
import type { DashboardsService, Machine } from '../../server/src/agents/dashboards/dashboards.service';
import type { UsageService } from '../../server/src/agents/dashboards/usage.service';
import type { HomeAccountsService } from '../../server/src/agents/dashboards/home-accounts.service';
import { combineHolds, meterHold, readHoldFile, readHoldFiles, usageHoldFile } from '../../server/src/orchestrator/usage-hold.util';
import { WatchdogStateService } from '../../server/src/orchestrator/watchdog-state.service';
import { ACCOUNT_A, ACCOUNT_B } from '../helpers/accounts';
import type { MachineHealth, MachineUsage, UsageHold } from '../../shared/types';

/**
 * #628 — the usage hold's server half: the pure derivation (`usage-hold.util.ts`), the service the watchdog reads it through, and the meter cache the runs
 * route reads. Fixed 2027-01-15 instants throughout: every function here takes `nowMs`, so nothing reads the real clock.
 */

const at = (iso: string): number => Date.parse(iso);
const NOW = at('2027-01-15T07:00:00Z');

function usage(over: { five?: Partial<MachineUsage['fiveHour']>; week?: Partial<MachineUsage['week']> } = {}): MachineUsage {
  return {
    fiveHour: { pct: 30, resetsAt: '2027-01-15T08:00:00Z', ...over.five },
    week: { pct: 40, resetsAt: '2027-01-18T00:00:00Z', ...over.week },
    projection: 'safe',
    exhaustAt: null,
    fetchedAt: new Date(NOW).toISOString()
  };
}

const FILE_HOLD = {
  until: '2027-01-15T08:00:00.000Z',
  resetKnown: true,
  detectedAt: '2027-01-15T06:58:00.000Z',
  rateLimitType: 'five_hour',
  message: "You've hit your session limit",
  source: { project: '/p/one', runId: 'run-20270115-060000', itemId: 'task-9', transcript: '/l/task-9.jsonl' }
};

let dir: string;
const env = { ...process.env };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bm-hold-'));
  process.env.BM_ORCH_HOME = join(dir, 'orch');
});
afterEach(() => {
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

function writeHold(body: unknown, accountId: string | null = null): void {
  mkdirSync(process.env.BM_ORCH_HOME as string, { recursive: true });
  writeFileSync(usageHoldFile(accountId), typeof body === 'string' ? body : JSON.stringify(body));
}

describe('meterHold', () => {
  it('holds a full five-hour window until its reset, naming no run', () => {
    expect(meterHold(usage({ five: { pct: 100 } }), NOW, NOW)).toEqual({
      until: '2027-01-15T08:00:00.000Z',
      resetKnown: true,
      source: 'meter',
      window: 'five_hour',
      message: null,
      project: null,
      runId: null,
      itemId: null
    });
  });

  it('with both windows full, holds until the later reset — the week', () => {
    const hold = meterHold(usage({ five: { pct: 100 }, week: { pct: 100 } }), NOW, NOW);
    expect(hold?.until).toBe('2027-01-18T00:00:00.000Z');
    expect(hold?.window).toBe('seven_day');
  });

  it('is no hold below 100 % and with no reading', () => {
    expect(meterHold(usage({ five: { pct: 99.9 } }), NOW, NOW)).toBeNull();
    expect(meterHold(null, NOW, NOW)).toBeNull();
  });

  it('holds a full window with no reset for USAGE_FRESH_MS from the reading, as a guess', () => {
    const hold = meterHold(usage({ five: { pct: 100, resetsAt: null } }), NOW, NOW + 60_000);
    expect(hold?.until).toBe('2027-01-15T07:10:00.000Z');
    expect(hold?.resetKnown).toBe(false);
  });

  it('is no hold once the reset has passed', () => {
    expect(meterHold(usage({ five: { pct: 100 } }), NOW, at('2027-01-15T08:00:01Z'))).toBeNull();
  });
});

describe('readHoldFile', () => {
  it('reads a future hold as a transcript hold, its window and ids from the file', () => {
    writeHold(FILE_HOLD);
    expect(readHoldFile(usageHoldFile(), NOW)).toEqual({
      until: '2027-01-15T08:00:00.000Z',
      resetKnown: true,
      source: 'transcript',
      window: 'five_hour',
      message: "You've hit your session limit",
      project: '/p/one',
      runId: 'run-20270115-060000',
      itemId: 'task-9'
    });
  });

  it('reads an unknown rateLimitType as no window', () => {
    writeHold({ ...FILE_HOLD, rateLimitType: 'other' });
    expect(readHoldFile(usageHoldFile(), NOW)?.window).toBeNull();
  });

  it('is no hold when past, missing, corrupt or wrongly shaped', () => {
    expect(readHoldFile(usageHoldFile(), NOW)).toBeNull();
    writeHold({ ...FILE_HOLD, until: '2027-01-15T06:00:00.000Z' });
    expect(readHoldFile(usageHoldFile(), NOW)).toBeNull();
    for (const text of ['{', '[]', '{"until":"nope","source":{}}', JSON.stringify({ until: FILE_HOLD.until })]) {
      writeHold(text);
      expect(readHoldFile(usageHoldFile(), NOW)).toBeNull();
    }
  });
});

describe('readHoldFiles', () => {
  const until = (hour: string) => ({ ...FILE_HOLD, until: `2027-01-15T${hour}:00:00.000Z` });
  const read = (accountId: string | null) => readHoldFiles(accountId, NOW)?.until ?? null;

  it("an account's own file holds that account and no other", () => {
    writeHold(until('09'), ACCOUNT_A);
    expect(read(ACCOUNT_A)).toBe('2027-01-15T09:00:00.000Z');
    expect(read(ACCOUNT_B)).toBeNull();
  });

  it('the shared file holds every account, and the later of the two wins either way round', () => {
    writeHold(until('09'));
    expect([read(ACCOUNT_A), read(ACCOUNT_B)]).toEqual(['2027-01-15T09:00:00.000Z', '2027-01-15T09:00:00.000Z']);
    writeHold(until('10'), ACCOUNT_A);
    expect(read(ACCOUNT_A)).toBe('2027-01-15T10:00:00.000Z');
    writeHold(until('11'));
    expect(read(ACCOUNT_A)).toBe('2027-01-15T11:00:00.000Z');
  });

  it('with no account to ask for, every file counts', () => {
    writeHold(until('09'), ACCOUNT_A);
    writeHold(until('10'), ACCOUNT_B);
    expect(read(null)).toBe('2027-01-15T10:00:00.000Z');
  });

  it('a temp file, a name that is no account and a missing directory are no hold', () => {
    expect(read(null)).toBeNull();
    writeHold(until('07'));
    const orch = process.env.BM_ORCH_HOME as string;
    for (const name of ['.usage-hold.json.12.ab.tmp', 'usage-hold-.json', 'usage-hold-..x.json', 'usage-hold-a b.json', `usage-hold-${ACCOUNT_A}.json.bak`]) {
      writeFileSync(join(orch, name), JSON.stringify(until('09')));
    }
    expect(read(null)).toBeNull();
  });
});

describe('combineHolds', () => {
  const hold = (until: string, source: UsageHold['source']): UsageHold => ({
    until,
    resetKnown: true,
    source,
    window: null,
    message: null,
    project: null,
    runId: null,
    itemId: null
  });

  it('keeps the later until', () => {
    const file = hold('2027-01-15T08:00:00.000Z', 'transcript');
    const meter = hold('2027-01-15T09:00:00.000Z', 'meter');
    expect(combineHolds(file, meter)).toBe(meter);
    expect(combineHolds(meter, file)).toBe(meter);
  });

  it('takes the one that exists, and null from nothing', () => {
    const file = hold('2027-01-15T08:00:00.000Z', 'transcript');
    expect(combineHolds(file, null)).toBe(file);
    expect(combineHolds(null, file)).toBe(file);
    expect(combineHolds(null, null)).toBeNull();
  });
});

describe('UsageHoldService.current', () => {
  const HOME = (enabled: boolean): Machine => ({
    id: 'home',
    label: 'Home',
    home: true,
    host: null,
    account: null,
    accountId: null,
    models: [],
    efforts: [],
    off: false,
    cfg: { enabled, url: 'http://127.0.0.1:1', token: '' },
    bmUrl: null
  });
  const HEALTHY: MachineHealth = { enabled: true, reachable: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' };

  function service(opts: { enabled?: boolean; health?: MachineHealth; read?: jest.Mock }) {
    const read = opts.read ?? jest.fn().mockResolvedValue({ usage: usage({ five: { pct: 100 } }), ageMs: 30_000 });
    const healthOf = jest.fn().mockResolvedValue(opts.health ?? HEALTHY);
    const dashboards = { machine: () => HOME(opts.enabled ?? true) } as unknown as DashboardsService;
    const status = { healthOf } as unknown as DashboardStatusService;
    const usageService = { read } as unknown as UsageService;
    return { svc: new UsageHoldService(dashboards, status, usageService, {} as HomeAccountsService), read, healthOf };
  }

  it('combines the file and a full meter, and returns the meter half with its fetch time', async () => {
    writeHold(FILE_HOLD);
    const { svc } = service({});
    const got = await svc.current(NOW, null);
    expect(got.meter.fetchedAtMs).toBe(NOW - 30_000);
    expect(got.meter.hold?.source).toBe('meter');
    // Both say 08:00; a tie keeps the file's, which carries the run and item.
    expect(got.hold?.source).toBe('transcript');
  });

  it("reads one account's file and meter, never another's", async () => {
    writeHold({ ...FILE_HOLD, until: '2027-01-15T10:00:00.000Z' }, ACCOUNT_A);
    const { svc, read } = service({ read: jest.fn().mockResolvedValue({ usage: usage(), ageMs: 0 }) });
    expect((await svc.current(NOW, ACCOUNT_A)).hold?.until).toBe('2027-01-15T10:00:00.000Z');
    expect((await svc.current(NOW, ACCOUNT_B)).hold).toBeNull();
    expect(read.mock.calls.map((c) => c[2])).toEqual([ACCOUNT_A, ACCOUNT_B]);
  });

  it("can read the default's meter the default's way while counting only the default's files", async () => {
    writeHold(FILE_HOLD, ACCOUNT_B);
    const { svc, read } = service({ read: jest.fn().mockResolvedValue({ usage: usage(), ageMs: 0 }) });
    expect((await svc.current(NOW, ACCOUNT_A, null)).hold).toBeNull();
    expect(read.mock.calls.map((c) => c[2])).toEqual([null]);
  });

  it("on a dashboard with no account list the default's meter answers for a picked account", async () => {
    const answers = [
      { usage: null, ageMs: null, listAbsent: true },
      { usage: usage({ five: { pct: 100 } }), ageMs: 0 }
    ];
    const { svc } = service({ read: jest.fn().mockImplementation(() => Promise.resolve(answers.shift())) });
    expect((await svc.current(NOW, ACCOUNT_A)).hold?.source).toBe('meter');
  });

  it('with BM_AGENTS off reads no meter and asks no dashboard', async () => {
    writeHold(FILE_HOLD);
    const { svc, read, healthOf } = service({ enabled: false });
    const got = await svc.current(NOW, null);
    expect(read).not.toHaveBeenCalled();
    expect(healthOf).not.toHaveBeenCalled();
    expect(got.meter).toEqual({ hold: null, fetchedAtMs: null });
    expect(got.hold?.source).toBe('transcript');
  });

  it('with home unreachable reads no usage', async () => {
    const { svc, read } = service({ health: { ...HEALTHY, reachable: false } });
    expect((await svc.current(NOW, null)).hold).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('with the dashboards store refused or down still reads the home meter (homeAloneWhileDown), so a full window still holds', async () => {
    const read = jest.fn().mockResolvedValue({ usage: usage({ five: { pct: 100 } }), ageMs: 30_000 });
    const healthOf = jest.fn().mockResolvedValue(HEALTHY);
    // What the real service does: the default posture throws the store's 503; only `homeAloneWhileDown` answers home from the environment alone.
    const machine = jest.fn((_id: unknown, _env: unknown, opts?: { homeAloneWhileDown?: boolean }) => {
      if (!opts?.homeAloneWhileDown) return Promise.reject(new Error('database unavailable'));
      return Promise.resolve(HOME(true));
    });
    const svc = new UsageHoldService({ machine } as unknown as DashboardsService, { healthOf } as unknown as DashboardStatusService, { read } as unknown as UsageService, {} as HomeAccountsService);
    const got = await svc.current(NOW, null);
    expect(read).toHaveBeenCalledTimes(1);
    expect(got.meter.hold?.source).toBe('meter');
    expect(got.hold?.source).toBe('meter');
    expect((await svc.homeFiveHour(NOW))?.fiveHour.pct).toBe(100);
  });

  it('a rejecting or empty usage read leaves the file hold alone, and never throws', async () => {
    writeHold(FILE_HOLD);
    for (const read of [jest.fn().mockRejectedValue(new Error('boom')), jest.fn().mockResolvedValue({ usage: null, ageMs: null })]) {
      const got = await service({ read }).svc.current(NOW, null);
      expect(got.hold?.source).toBe('transcript');
      expect(got.meter.hold).toBeNull();
    }
  });
});

describe('UsageHoldService.homeFiveHour', () => {
  const HOME = (enabled: boolean): Machine => ({
    id: 'home',
    label: 'Home',
    home: true,
    host: null,
    account: null,
    accountId: null,
    models: [],
    efforts: [],
    off: false,
    cfg: { enabled, url: 'http://127.0.0.1:1', token: '' },
    bmUrl: null
  });
  const HEALTHY: MachineHealth = { enabled: true, reachable: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' };
  const FETCHED = new Date(NOW - 45_000).toISOString();
  const RESETS = new Date(NOW + 3_600_000).toISOString();

  function service(opts: { enabled?: boolean; health?: MachineHealth; read?: jest.Mock }) {
    const read =
      opts.read ??
      jest.fn().mockResolvedValue({ usage: { ...usage({ five: { pct: 87.4, resetsAt: RESETS } }), fetchedAt: FETCHED }, ageMs: 30_000 });
    const healthOf = jest.fn().mockResolvedValue(opts.health ?? HEALTHY);
    const dashboards = { machine: () => HOME(opts.enabled ?? true) } as unknown as DashboardsService;
    const status = { healthOf } as unknown as DashboardStatusService;
    const usageService = { read } as unknown as UsageService;
    return { svc: new UsageHoldService(dashboards, status, usageService, {} as HomeAccountsService), read, healthOf };
  }
  const readOf = (resetsAt: string | null) =>
    jest.fn().mockResolvedValue({ usage: { ...usage({ five: { pct: 50, resetsAt } }), fetchedAt: FETCHED }, ageMs: 1_000 });

  it("answers the five-hour window with the reading's own fetchedAt, not one derived from ageMs", async () => {
    expect(await service({}).svc.homeFiveHour(NOW)).toEqual({ fiveHour: { pct: 87.4, resetsAt: RESETS }, fetchedAt: FETCHED });
  });

  it('a resetsAt in the past, or exactly now, is no reading', async () => {
    expect(await service({ read: readOf(new Date(NOW - 1_000).toISOString()) }).svc.homeFiveHour(NOW)).toBeNull();
    expect(await service({ read: readOf(new Date(NOW).toISOString()) }).svc.homeFiveHour(NOW)).toBeNull();
  });

  it('a null resetsAt passes through as a reading', async () => {
    expect(await service({ read: readOf(null) }).svc.homeFiveHour(NOW)).toEqual({ fiveHour: { pct: 50, resetsAt: null }, fetchedAt: FETCHED });
  });

  it('home switched off is null and asks no dashboard; an unreachable home never reads usage', async () => {
    const off = service({ enabled: false });
    expect(await off.svc.homeFiveHour(NOW)).toBeNull();
    expect(off.healthOf).not.toHaveBeenCalled();
    const down = service({ health: { ...HEALTHY, reachable: false } });
    expect(await down.svc.homeFiveHour(NOW)).toBeNull();
    expect(down.read).not.toHaveBeenCalled();
  });

  it("reads the account it is given, and the dashboard's default when it is given none, never the pick", async () => {
    const { svc, read } = service({});
    await svc.homeFiveHour(NOW);
    await svc.homeFiveHour(NOW, 'acc-1');
    expect(read.mock.calls.map((c) => c[2])).toEqual([null, 'acc-1']);
  });

  it('falls back to the default only when the dashboard has no account list', async () => {
    const answers = [
      { usage: null, ageMs: null, listAbsent: true },
      { usage: { ...usage({ five: { pct: 50, resetsAt: null } }), fetchedAt: FETCHED }, ageMs: 0 }
    ];
    const old = service({ read: jest.fn().mockImplementation(() => Promise.resolve(answers.shift())) });
    expect((await old.svc.homeFiveHour(NOW, 'acc-1'))?.fiveHour.pct).toBe(50);
    expect(old.read.mock.calls.map((c) => c[2])).toEqual(['acc-1', null]);
    expect(old.healthOf).toHaveBeenCalledTimes(1);

    const unlisted = service({ read: jest.fn().mockResolvedValue({ usage: null, ageMs: 0 }) });
    expect(await unlisted.svc.homeFiveHour(NOW, 'acc-1')).toBeNull();
    expect(unlisted.read).toHaveBeenCalledTimes(1);
  });

  it('a stale answer is null, and a throwing read is null', async () => {
    expect(await service({ read: jest.fn().mockResolvedValue({ usage: null, ageMs: 700_000 }) }).svc.homeFiveHour(NOW)).toBeNull();
    expect(await service({ read: jest.fn().mockRejectedValue(new Error('boom')) }).svc.homeFiveHour(NOW)).toBeNull();
  });
});
