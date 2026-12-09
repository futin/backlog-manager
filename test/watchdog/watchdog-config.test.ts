import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Connection } from 'mongoose';

import { DatabaseModule } from '../../server/src/database/database.module';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { MigrationService } from '../../server/src/database/migration.service';
import { WatchdogConfigRepository } from '../../server/src/orchestrator/watchdog-config.repository';
import { clampWatchdogConfig, watchdogFile, watchdogEnvOff } from '../../server/src/orchestrator/watchdog-config.util';
import { SettingsModule } from '../../server/src/settings/settings.module';
import { DEFAULT_WATCHDOG_CONFIG } from '../../shared/types';
import { resetStore, seedStore, withMongoDown } from '../helpers/mongo';

// --- clampWatchdogConfig — pure, no filesystem involved --------------------
//
// Every case here is either "not a usable value at all" (wrong type, not
// finite, non-integer where an integer is required) or "a usable value
// outside its range". The two degrade differently on purpose (spec §5.2):
// the first kind has no reading at all and falls all the way back to
// DEFAULT_WATCHDOG_CONFIG's own field, the second is a real request that is
// merely too eager or too timid and lands on the nearest bound instead —
// the opposite of client/src/lib/settings.ts's own `staleDays`, which falls
// back to its default rather than its floor because 0 would silently empty
// three Board columns. None of tickMs/graceMs/maxAttempts have that
// problem: every value in range is a safe setting, so the floor and
// ceiling are themselves worth landing on.

describe('clampWatchdogConfig', () => {
  it('defaults every field when the raw value is not a usable object at all', () => {
    expect(clampWatchdogConfig(undefined)).toEqual(DEFAULT_WATCHDOG_CONFIG);
    expect(clampWatchdogConfig(42)).toEqual(DEFAULT_WATCHDOG_CONFIG);
    expect(clampWatchdogConfig('x')).toEqual(DEFAULT_WATCHDOG_CONFIG);
    expect(clampWatchdogConfig(null)).toEqual(DEFAULT_WATCHDOG_CONFIG);
  });

  it('clamps tickMs below its floor up to the floor, leaving the other three fields at default', () => {
    expect(clampWatchdogConfig({ tickMs: 1 })).toEqual({
      ...DEFAULT_WATCHDOG_CONFIG,
      tickMs: 30_000
    });
  });

  it('clamps tickMs above its ceiling down to the ceiling', () => {
    expect(clampWatchdogConfig({ tickMs: 10_000_000 }).tickMs).toBe(600_000);
  });

  it('clamps graceMs to its floor and its ceiling', () => {
    expect(clampWatchdogConfig({ graceMs: 1 }).graceMs).toBe(300_000);
    expect(clampWatchdogConfig({ graceMs: 99_999_999 }).graceMs).toBe(3_600_000);
  });

  it('clamps maxAttempts to its floor and ceiling, but DEFAULTS a non-integer rather than rounding or clamping it', () => {
    // An attempt count is a count: 2.7 is not "a bit more than 2 attempts",
    // it is not a value this field can represent at all, so it gets the
    // same treatment as a value of the wrong type entirely — unlike 0 and 9
    // below, which are perfectly good integers that are merely out of range
    // and therefore land on the nearest bound instead.
    expect(clampWatchdogConfig({ maxAttempts: 0 }).maxAttempts).toBe(1);
    expect(clampWatchdogConfig({ maxAttempts: 9 }).maxAttempts).toBe(5);
    expect(clampWatchdogConfig({ maxAttempts: 2.7 }).maxAttempts).toBe(2);
  });

  it('defaults tickMs when it is not a finite number at all', () => {
    expect(clampWatchdogConfig({ tickMs: 'soon' }).tickMs).toBe(60_000);
    expect(clampWatchdogConfig({ tickMs: NaN }).tickMs).toBe(60_000);
    expect(clampWatchdogConfig({ tickMs: Infinity }).tickMs).toBe(60_000);
  });

  it('reads enabled as false only for the literal boolean false', () => {
    expect(clampWatchdogConfig({ enabled: false }).enabled).toBe(false);
    expect(clampWatchdogConfig({ enabled: 'no' }).enabled).toBe(true);
    expect(clampWatchdogConfig({ enabled: 0 }).enabled).toBe(true);
    expect(clampWatchdogConfig({}).enabled).toBe(true);
  });
});

// --- WatchdogConfigRepository — the stored settings ---------------------------------------------------------------------------------------------
//
// Over the real `DatabaseModule` + `SettingsModule` on the run's test Mongo, the shape `test/settings/settings-repository.test.ts` uses. A fresh store per case
// (`resetStore`) so no case sees another's save.

describe('WatchdogConfigRepository', () => {
  let app: INestApplication;
  let repo: WatchdogConfigRepository;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule, SettingsModule],
      providers: [WatchdogConfigRepository]
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await app.get<Connection>(getConnectionToken()).asPromise();
    await app.get(MigrationService).run();
    repo = app.get(WatchdogConfigRepository);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetStore(app, 'watchdog');
  });

  it('reads the defaults when nothing is stored — a fresh install needs nothing', async () => {
    expect(await repo.read()).toEqual(DEFAULT_WATCHDOG_CONFIG);
    // A copy, never the shared constant: a caller that edits what it read must not change every later default (and the `tickMs` the sweep re-arms on).
    const first = await repo.read();
    expect(first).not.toBe(DEFAULT_WATCHDOG_CONFIG);
    first.tickMs = 1;
    expect(DEFAULT_WATCHDOG_CONFIG.tickMs).toBe(60_000);
  });

  it('clamps a partial seeded document, defaulting the rest and dropping unknown keys', async () => {
    await seedStore(app, 'watchdog', { graceMs: 900_000, junk: 1 });

    const cfg = await repo.read();
    expect(cfg).toEqual({ ...DEFAULT_WATCHDOG_CONFIG, graceMs: 900_000 });
    expect('junk' in cfg).toBe(false);
  });

  it('writes a fully clamped document when none existed', async () => {
    const result = await repo.write({ graceMs: 1 });
    const expected = { enabled: true, tickMs: 60_000, graceMs: 300_000, maxAttempts: 2 };

    expect(result).toEqual(expected);
    expect(await repo.read()).toEqual(expected);
  });

  it('merges a patch over the stored document rather than replacing it', async () => {
    await seedStore(app, 'watchdog', { tickMs: 120_000 });

    await repo.write({ enabled: false });

    expect(await repo.read()).toEqual({ ...DEFAULT_WATCHDOG_CONFIG, tickMs: 120_000, enabled: false });
  });

  it('treats a non-object patch as empty and an unknown key as nothing', async () => {
    await seedStore(app, 'watchdog', { tickMs: 120_000 });

    expect(await repo.write(null)).toEqual({ ...DEFAULT_WATCHDOG_CONFIG, tickMs: 120_000 });
    expect(await repo.write({ junk: 1 })).toEqual({ ...DEFAULT_WATCHDOG_CONFIG, tickMs: 120_000 });
  });

  it('throws DatabaseUnavailableError on both methods while Mongo is down', async () => {
    await withMongoDown(app, async () => {
      await expect(repo.read()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      await expect(repo.write({ enabled: false })).rejects.toBeInstanceOf(DatabaseUnavailableError);
    });
  });
});

// --- watchdogFile / watchdogEnvOff — pure env readers -----------------------

describe('watchdogFile', () => {
  it('defaults under ~/.backlog-manager/settings, overridable by BM_WATCHDOG_FILE', () => {
    expect(watchdogFile({})).toMatch(/\.backlog-manager\/settings\/watchdog\.json$/);
    expect(watchdogFile({ BM_WATCHDOG_FILE: '/x/y.json' })).toBe('/x/y.json');
  });
});

describe('watchdogEnvOff', () => {
  it('reads BM_WATCHDOG=off trimmed and case-insensitively, and defaults to false', () => {
    expect(watchdogEnvOff({ BM_WATCHDOG: 'off' })).toBe(true);
    expect(watchdogEnvOff({ BM_WATCHDOG: ' OFF ' })).toBe(true);
    expect(watchdogEnvOff({ BM_WATCHDOG: 'on' })).toBe(false);
    expect(watchdogEnvOff({})).toBe(false);
  });
});
