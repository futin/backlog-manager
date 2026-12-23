import { Injectable } from '@nestjs/common';

import type { HomeUsageReading, MachineUsage, UsageHold } from '../../../../shared/types';
import { combineHolds, meterHold, readHoldFiles } from '../../orchestrator/usage-hold.util';
import { DashboardStatusService, HOME_BUDGET } from '../dashboard-status.service';
import type { AccountList } from './account-list.util';
import { DashboardsService } from './dashboards.service';
import { HomeAccountsService } from './home-accounts.service';
import { UsageService } from './usage.service';

/** The meter half of a hold, with the time the reading it came from was fetched — `null` when there was no reading. */
export interface MeterReading {
  hold: UsageHold | null;
  fetchedAtMs: number | null;
}

/**
 * One Claude account's usage hold as the watchdog acts on it (#628): its hold files combined with the HOME dashboard's meter for it, read through
 * `UsageService` and its 60 s cache. `SweepHolds` decides which accounts a sweep asks about. Here, in `agents/`, because the meter is a dashboard call and `agents/` is the module that makes those; the combine rule itself is the pure
 * `usage-hold.util.ts`. Home only: the runs a sweep resumes are this machine's.
 *
 * The meter is read only when the home dashboard is switched on (`BM_AGENTS`) and its health answers `enabled && reachable` — the order `MachinesService`
 * reads in, so a dashboard that is down costs one health budget and never a second, usage, timeout. `current` never throws: every failure is "no meter", and
 * the files' hold, if any, is still the answer.
 */
@Injectable()
export class UsageHoldService {
  constructor(
    private readonly dashboards: DashboardsService,
    private readonly status: DashboardStatusService,
    private readonly usage: UsageService,
    private readonly homeAccounts: HomeAccountsService
  ) {}

  /**
   * `accountId` `null` is "no account in particular": every hold file, and the default's meter. `meterOf` differs from it for one caller, the dashboard's default
   * whose id is known: its files are that id's, while its meter is still read by the two routes that answer for the default (`null`).
   */
  async current(
    nowMs: number,
    accountId: string | null,
    meterOf: string | null = accountId
  ): Promise<{ hold: UsageHold | null; meter: MeterReading }> {
    const meter = await this.readMeter(nowMs, meterOf);
    return { hold: combineHolds(readHoldFiles(accountId, nowMs), meter.hold), meter };
  }

  /** The picked account's id, `null` when nothing is picked, `unreadable` when the settings cannot say — which must never pass for "nothing picked". */
  async pick(): Promise<string | null | 'unreadable'> {
    try {
      return (await this.dashboards.machine(undefined))?.accountId ?? null;
    } catch {
      return 'unreadable';
    }
  }

  /** The home dashboard's account list; never throws, and asks nothing with `BM_AGENTS` off. */
  accounts(): Promise<AccountList> {
    return this.homeAccounts.read();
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
    const read = await this.readHome(nowMs, accountId);
    const usage = read?.usage ?? null;
    if (usage === null) return null;
    const { pct, resetsAt } = usage.fiveHour;
    if (resetsAt !== null && Date.parse(resetsAt) <= nowMs) return null;
    return { fiveHour: { pct, resetsAt }, fetchedAt: usage.fetchedAt };
  }

  /**
   * Home's health, then its usage — the one read `readMeter` and `homeFiveHour` share. `null` when home is off, down, or the read threw. A dashboard with no
   * account list has one account, so for any id its default's reading is the answer.
   */
  private async readHome(nowMs: number, accountId: string | null): Promise<{ usage: MachineUsage | null; ageMs: number | null } | null> {
    try {
      // `homeAloneWhileDown`: home's `cfg` (URL, token, enabled) comes from the environment alone, so a refused or not-yet-imported `dashboards` store must not
      // switch the usage meter off — the watchdog would then resume a crashed run into a full five-hour window. The posture Stop and release already use.
      const home = await this.dashboards.machine(undefined, process.env, { homeAloneWhileDown: true });
      if (home === null || !home.cfg.enabled) return null;
      const health = await this.status.healthOf(home.cfg, HOME_BUDGET.healthMs);
      if (!health.enabled || !health.reachable) return null;
      const read = await this.usage.read(home, nowMs, accountId);
      return read.listAbsent ? await this.usage.read(home, nowMs, null) : read;
    } catch {
      return null;
    }
  }

  private async readMeter(nowMs: number, accountId: string | null): Promise<MeterReading> {
    const read = await this.readHome(nowMs, accountId);
    if (read === null) return { hold: null, fetchedAtMs: null };
    try {
      const fetchedAtMs = read.ageMs === null ? null : nowMs - read.ageMs;
      return { hold: meterHold(read.usage, fetchedAtMs, nowMs), fetchedAtMs };
    } catch {
      return { hold: null, fetchedAtMs: null };
    }
  }
}
