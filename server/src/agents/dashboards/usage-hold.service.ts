import { Injectable } from '@nestjs/common';

import type { UsageHold } from '../../../../shared/types';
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

  private async readMeter(nowMs: number): Promise<MeterReading> {
    const none: MeterReading = { hold: null, fetchedAtMs: null };
    try {
      const home = this.dashboards.machine(undefined);
      if (home === null || !home.cfg.enabled) return none;
      const health = await this.status.healthOf(home.cfg, HOME_BUDGET.healthMs);
      if (!health.enabled || !health.reachable) return none;
      const read = await this.usage.read(home, nowMs);
      const fetchedAtMs = read.ageMs === null ? null : nowMs - read.ageMs;
      return { hold: meterHold(read.usage, fetchedAtMs, nowMs), fetchedAtMs };
    } catch {
      return none;
    }
  }
}
