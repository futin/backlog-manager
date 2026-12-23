import { Injectable } from '@nestjs/common';

import type { HomeAccounts } from '../../../../shared/types';
import { readAgentsConfig } from '../config.util';
import { fetchAccountList, type AccountList } from './account-list.util';

/**
 * The Claude accounts the HOME dashboard knows, for the Home sheet's select, for the check a save makes, and for the name a refused launch is told by. Home only:
 * the pick is a launch on this machine, and a remote's accounts are its own board's business.
 *
 * It takes the dashboard's address from the environment (`readAgentsConfig`) and depends on nothing else, so `DashboardsService` can inject it — asking that
 * service for home's `cfg` instead would be a cycle. Nothing is cached: the callers are a sheet opening, a save, and a refusal, none of them a poll.
 */
@Injectable()
export class HomeAccountsService {
  /** Never throws; see `AccountList` for the reasons a list is missing. */
  read(): Promise<AccountList> {
    return fetchAccountList(readAgentsConfig());
  }

  /** The wire form: `accounts: null` for every reason there is no list, because the sheet draws the same text field for all of them. */
  async list(): Promise<HomeAccounts> {
    const list = await this.read();
    if (list.kind !== 'ok') return { accounts: null, defaultId: null };
    return {
      accounts: list.entries.map((e) => ({
        id: e.id,
        name: e.name,
        plan: e.plan,
        signedIn: e.signedIn,
        fiveHourPct: utilizationOf(e.usage, 'fiveHour'),
        weekPct: utilizationOf(e.usage, 'sevenDay')
      })),
      defaultId: list.defaultId
    };
  }
}

/** One window's percent used, clamped as `UsageService`'s own reader clamps it; `null` when the dashboard has no figure for it. */
function utilizationOf(usage: unknown, window: 'fiveHour' | 'sevenDay'): number | null {
  const v = ((usage as Record<string, unknown> | null)?.[window] as { utilization?: unknown } | null | undefined)?.utilization;
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : null;
}
