import { combineHolds, readHoldFiles } from '../../orchestrator/usage-hold.util';
import type { HeldRun, WatchdogStateService } from '../../orchestrator/watchdog-state.service';
import type { UsageHold } from '../../../../shared/types';
import type { DriverAccount } from '../dashboard-sessions.util';
import type { AccountList } from './account-list.util';
import type { UsageHoldService } from './usage-hold.service';

/**
 * One watchdog sweep's usage holds. A limit is one Claude ACCOUNT's, so a crashed run is judged by the account it will resume on, and each account is read once
 * per sweep however many runs are on it: the memo below is the sweep's, and dies with it. What it reads is also what the runs route's pill is drawn from, so
 * every reading goes to `WatchdogStateService` on the way — that route is polled by every open board and may ask no dashboard itself.
 */
export class SweepHolds {
  private readonly read = new Map<string | null, Promise<UsageHold | null>>();
  private readonly held: HeldRun[] = [];
  private list: Promise<AccountList> | undefined;
  /** The account a run whose driver names none will resume on: the pick, else the dashboard's default. `null` when it could not be told. */
  private fallback: string | null = null;

  private constructor(
    private readonly usage: UsageHoldService,
    private readonly state: WatchdogStateService,
    private readonly nowMs: number
  ) {}

  /**
   * Finds the account new launches go to and reads its holds, crashed runs or not: it is the pill's account, and a full window is worth showing before anything
   * has crashed on it. The default's id is looked up only when nothing is picked, and its meter is still read the way it was before accounts had ids. A pick that
   * cannot be read is no pick to go by, and no default either, because the resume of such a run would not go to the default: every hold counts instead.
   */
  static async start(usage: UsageHoldService, state: WatchdogStateService, nowMs: number): Promise<SweepHolds> {
    const holds = new SweepHolds(usage, state, nowMs);
    const pick = await usage.pick();
    if (pick === 'unreadable') return holds;
    holds.fallback = pick;
    if (pick === null) {
      const list = await holds.accounts();
      if (list.kind === 'ok') {
        holds.fallback = list.defaultId;
        state.setDefaultAccount(list.defaultId, nowMs);
      }
    }
    await holds.of(holds.fallback, pick);
    return holds;
  }

  /** The hold on a crashed run whose driver answered `driver`, remembered as applied so the pill can explain a run held for an account that is not the pill's. */
  async holdFor(driver: DriverAccount): Promise<UsageHold | null> {
    const accountId = driver.kind === 'account' ? driver.id : driver.kind === 'none' ? this.fallback : null;
    const hold = driver.kind === 'failed' ? await this.every() : await this.of(accountId);
    if (hold !== null) this.held.push({ accountId, hold });
    return hold;
  }

  /** Hands the pill what this sweep held, replacing the last sweep's: a run that is no longer held must not keep a hold on screen. */
  finish(): void {
    this.state.setHeldRuns(this.held);
  }

  /** One account's hold, read once. `null` is "no account in particular": every hold file, and the default's meter. */
  private of(accountId: string | null, meterOf: string | null = accountId): Promise<UsageHold | null> {
    let reading = this.read.get(accountId);
    if (reading === undefined) {
      reading = this.usage.current(this.nowMs, accountId, meterOf).then(({ hold, meter }) => {
        this.state.setMeterHold(accountId, meter);
        return hold;
      });
      this.read.set(accountId, reading);
    }
    return reading;
  }

  /** Every hold there is, for a run whose account could not be read: it may be on any of them, and one refused resume is dearer than one sweep's wait. */
  private async every(): Promise<UsageHold | null> {
    const list = await this.accounts();
    if (list.kind !== 'ok') return this.of(null);
    let hold = readHoldFiles(null, this.nowMs);
    for (const { id } of list.entries) hold = combineHolds(hold, await this.of(id));
    return hold;
  }

  private accounts(): Promise<AccountList> {
    return (this.list ??= this.usage.accounts());
  }
}
