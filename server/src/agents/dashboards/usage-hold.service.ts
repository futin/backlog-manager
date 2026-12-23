import { Injectable } from '@nestjs/common';

import type { HomeUsageReading, MachineUsage, UsageHold } from '../../../../shared/types';
import { combineHolds, meterHold, readHoldFile, usageHoldFile } from '../../orchestrator/usage-hold.util';
import { DashboardStatusService, HOME_BUDGET } from '../dashboard-status.service';
import { DashboardsService } from './dashboards.service';
import { UsageService } from './usage.service';

/** The meter half of a hold, with the time the reading it came from was fetched — `null` when there was no reading. */
export interface MeterReading {
  hold: UsageHold | null;
  fetchedAtMs: number | null;
}

/**
 * The machine's usage hold as the watchdog acts on it (#628): the hold file combined with the HOME dashboard's meter, read through `UsageService` and its
 * 60 s cache. Here, in `agents/`, because the meter is a dashboard call and `agents/` is the module that makes those; the combine rule itself is the pure
 * `usage-hold.util.ts`. Home only: the hold is this machine's account, and a remote dashboard's meter is another account's.
 *
 * The meter is read only when the home dashboard is switched on (`BM_AGENTS`) and its health answers `enabled && reachable` — the order `MachinesService`
 * reads in, so a dashboard that is down costs one health budget and never a second, usage, timeout. `current` never throws: every failure is "no meter", and
 * the file's hold, if any, is still the answer.
 */
@Injectable()
export class UsageHoldService {
  constructor(
    private readonly dashboards: DashboardsService,
    private readonly status: DashboardStatusService,
    private readonly usage: UsageService
  ) {}

  async current(nowMs: number): Promise<{ hold: UsageHold | null; meter: MeterReading }> {
    const meter = await this.readMeter(nowMs);
    return { hold: combineHolds(readHoldFile(usageHoldFile(), nowMs), meter.hold), meter };
  }

  /**
   * The home dashboard's five-hour window for the tick's usage cap (`GET /api/dashboards/usage`). The same home read as the meter, so a dashboard that is down
   * costs one health budget and never a usage timeout. `null` for every way there is no trustworthy figure: BM_AGENTS off, unreachable, a stale answer
   * (`UsageService.read` already nulls past `USAGE_FRESH_MS`), a thrown read, and a window whose `resetsAt` is at or before now — that window has rolled over
   * and its percent describes a window that no longer exists, so the cap must not hold the tick on it. A `resetsAt` of `null` passes through as a reading.
   * `fetchedAt` is the reading's own, never derived from `ageMs`, which only judges staleness. Never throws.
   *
   * `accountId` is the account the CALLER runs on (a tick stays on the dashboard's routine account), `null` for the dashboard's default. Never the pick: that
   * is for sessions this board starts. A dashboard with no account list has one account, so its default is the answer; an account that list does not hold, or a
   * list that could not be read, is no reading.
   */
  async homeFiveHour(nowMs: number, accountId: string | null = null): Promise<HomeUsageReading | null> {
    const read = await this.readHome(nowMs, accountId, { defaultWhenListAbsent: true });
    const usage = read?.usage ?? null;
    if (usage === null) return null;
    const { pct, resetsAt } = usage.fiveHour;
    if (resetsAt !== null && Date.parse(resetsAt) <= nowMs) return null;
    return { fiveHour: { pct, resetsAt }, fetchedAt: usage.fetchedAt };
  }

  /** Home's health, then its usage — the one read `readMeter` and `homeFiveHour` share. `null` when home is off, down, or the read threw. */
  private async readHome(
    nowMs: number,
    accountId: string | null,
    opts: { defaultWhenListAbsent?: boolean } = {}
  ): Promise<{ usage: MachineUsage | null; ageMs: number | null } | null> {
    try {
      // `homeAloneWhileDown`: home's `cfg` (URL, token, enabled) comes from the environment alone, so a refused or not-yet-imported `dashboards` store must not
      // switch the usage meter off — the watchdog would then resume a crashed run into a full five-hour window. The posture Stop and release already use.
      const home = await this.dashboards.machine(undefined, process.env, { homeAloneWhileDown: true });
      if (home === null || !home.cfg.enabled) return null;
      const health = await this.status.healthOf(home.cfg, HOME_BUDGET.healthMs);
      if (!health.enabled || !health.reachable) return null;
      const read = await this.usage.read(home, nowMs, accountId);
      return read.listAbsent && opts.defaultWhenListAbsent ? await this.usage.read(home, nowMs, null) : read;
    } catch {
      return null;
    }
  }

  private async readMeter(nowMs: number): Promise<MeterReading> {
    const read = await this.readHome(nowMs, null);
    if (read === null) return { hold: null, fetchedAtMs: null };
    try {
      const fetchedAtMs = read.ageMs === null ? null : nowMs - read.ageMs;
      return { hold: meterHold(read.usage, fetchedAtMs, nowMs), fetchedAtMs };
    } catch {
      return { hold: null, fetchedAtMs: null };
    }
  }
}
