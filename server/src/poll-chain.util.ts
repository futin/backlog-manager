/**
 * The `setTimeout` chain the three outbound pollers — `tracker/poller.service.ts`, `jira/poller.service.ts` and `gitlab/poller.service.ts` — run on, in one
 * home (#822). Each of them hand-copied the same five pieces from the tracker poller, and the copies had already drifted once: the Jira chain lacked the GitLab
 * chain's catch until #712, so a throw inside a sweep skipped the line that makes the next link and the poller stopped until restart, and the GitHub chain still
 * lacked it when this file was written. The pieces:
 *
 * - **A chain, never an interval.** The next link (`arm(delayMs)`) is made by the sweep itself, after its awaits, so a slow upstream stretches the gap
 *   rather than stacking sweeps. At most one link is pending: `arm` while one is pending is a no-op, so two "schedule the next one" calls cannot make two.
 * - **One sweep in flight, joined.** `tick()` hands back the running sweep instead of starting a second — a caller awaiting it is asking "has a sweep including
 *   right now finished", and the sweep already running is the honest answer — and starting one consumes the pending link, so a press that sweeps early does
 *   not leave the old timer to sweep again behind it.
 * - **A thrown sweep logs and reschedules.** Nothing in any sweep throws by design (every failure is a value), so a throw is a bug; it is logged as
 *   `<name> sweep failed: <message>` and the owner's `recover` makes the next link, so one bad sweep costs one sweep and never the chain. `tick()`'s promise
 *   therefore never rejects, which is also what keeps the timer's `void this.tick()` from escaping as an unhandled rejection.
 * - **`unref` on the timer.** A pending poll never keeps the process alive on its own — the watchdog's treatment, and the reason a test that forgets to shut
 *   a module down still exits.
 * - **A hard stop.** `stop()` is the application-shutdown hook's: it drops the pending link and refuses every later `arm`, so a sweep still in flight at
 *   shutdown ends without a successor. `disarm()` drops the pending link only — a sweep in flight still schedules its successor when it ends.
 *
 * What is NOT here is each poller's own: WHEN the chain should be alive (the tracker's "a repo is connected and a token is present", Jira's `owed()`,
 * GitLab's mapped projects), the delay each link waits (fixed for the tracker and Jira, the stored interval and a 429 window for GitLab), GitLab's `parked`
 * state under an `off` interval, and what `armed` means to each one's routes — the tracker's and Jira's read this chain's `armed` (a link is pending), GitLab's
 * also counts a sweep in flight and the parked state. Those differ on purpose and stay in the services.
 */
export class PollChain {
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private halted = false;

  /**
   * `name` prefixes the failure line (`tracker`, `jira`, `gitlab`). `sweep` is one sweep's work and makes its own successor through `arm` when it ends.
   * `recover` runs after a sweep that THREW and makes the successor that sweep never reached; it is awaited before the sweep counts as settled, so a
   * successor whose delay needs a read (GitLab's interval) is in place by the time a joiner resumes. `settled` runs once a sweep this chain started has
   * ended and `inFlight` is clear — the hook for a follow-up the owner owes a signal that arrived mid-sweep.
   */
  constructor(
    private readonly name: string,
    private readonly hooks: { sweep: () => Promise<void>; recover: () => void | Promise<void>; settled?: () => void }
  ) {}

  /** A link is pending. False while idle and — briefly — inside a sweep, which consumed its own link on entry and has not made the next one yet. */
  get armed(): boolean {
    return this.timer !== null;
  }

  /** The sweep in flight, or `null`. */
  get running(): Promise<void> | null {
    return this.inFlight;
  }

  /** `stop()` has run: the application is shutting down and no link will be made again. */
  get stopped(): boolean {
    return this.halted;
  }

  /** One sweep, or the one already running. Never rejects: a throw is logged and recovered here (header). */
  tick(): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    // Consumed on entry, before any await, so `armed` cannot read true for a chain whose next link this sweep has not made yet.
    this.disarm();
    const running = (async (): Promise<void> => {
      try {
        await this.hooks.sweep();
      } catch (e) {
        console.warn(`${this.name} sweep failed: ${e instanceof Error ? e.message : String(e)}`);
        try {
          await this.hooks.recover();
        } catch (again) {
          // A recover that throws would leave the chain dead just the same; say so rather than escape as an unhandled rejection.
          console.warn(`${this.name} sweep failed: ${again instanceof Error ? again.message : String(again)}`);
        }
      } finally {
        this.inFlight = null;
        this.hooks.settled?.();
      }
    })();
    this.inFlight = running;
    return running;
  }

  /** Make the next link, `delayMs` from now — unless stopped or one is already pending. */
  arm(delayMs: number): void {
    if (this.halted || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delayMs);
    this.timer.unref?.();
  }

  /** Drop the pending link. Not a hard stop: a sweep in flight still makes its successor when it ends. */
  disarm(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  /** The hard stop (header): drop the pending link and refuse every later `arm`. */
  stop(): void {
    this.halted = true;
    this.disarm();
  }
}
