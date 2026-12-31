import { HttpException, Injectable } from '@nestjs/common';
import type { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';

import { AgentsService } from './agents.service';
import { readDriverAccount, type DriverAccount } from './dashboard-sessions.util';
import { message, readAgentsConfig } from './config.util';
import { spawnOutcomeUnknown } from './spawn-outcome.util';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { WatchdogConfigRepository } from '../orchestrator/watchdog-config.repository';
import { watchdogEnvOff } from '../orchestrator/watchdog-config.util';
import { DatabaseUnavailableError } from '../database/database-unavailable.error';
import { WatchdogStateService } from '../orchestrator/watchdog-state.service';
import { SweepHolds } from './dashboards/sweep-holds';
import { UsageHoldService } from './dashboards/usage-hold.service';
import type { WatchdogEntry } from '../orchestrator/watchdog-state.service';
import { watchdogExhausted, watchdogFailing, watchdogStoodDown } from '../../../shared/agent';
import { DEFAULT_WATCHDOG_CONFIG, RESUME_LOCKED_CODE, RUN_IN_PROGRESS_CODE } from '../../../shared/types';
import type { OrchestratorRunsPayload, WatchdogConfig, WatchdogStatus } from '../../../shared/types';

/**
 * watchdog.service.ts — the sweeper.
 *
 * On 2026-09-03, `run-20260903-112622` (backlog-manager, four bugs) stopped
 * heartbeating at 14:58 and nobody knew for four hours. Every existing piece
 * had worked: staleness was detected on time, `reconcile` read the disk
 * correctly, and a hand-typed `--resume` finished the last item in 35
 * minutes. The only missing part was a TRIGGER. This file is that trigger,
 * and nothing more — it decides WHEN a `--resume` is spawned; it does not
 * change what `--resume` does, and it never touches a run file.
 *
 * ## What it may and may not touch
 *
 * This service writes NOTHING to disk. Not `run.json`, not anything under
 * `orchHome()`, not the item files. `orchestrate.mjs` is the run file's one
 * writer (CLAUDE.md) and a watchdog that stamped "auto-resumed" onto a run
 * would be a second one; the resumed session itself is what updates the run,
 * exactly as it would have if a human had typed the trigger. Everything this
 * service remembers lives in `WatchdogStateService`, in memory.
 *
 * ## Armed, idle, off — and why there is no standing interval
 *
 * Three phases (design §1). *Off*: `BM_WATCHDOG=off` (the operator's kill
 * switch) or `BM_AGENTS` off (nothing on this server can spawn at all, so
 * there is nothing to watch FOR) — no timer ever exists and no tick ever
 * runs. *Idle*: no run file anywhere says `running` — no timer exists.
 * *Armed*: at least one does, fresh or crashed alike, and exactly one
 * `setTimeout` is pending.
 *
 * A standing `setInterval` was the obvious implementation and is deliberately
 * not what this is. The user's requirement was explicit: an idle watchdog
 * must cost nothing and must be OBSERVABLY idle. A standing interval fails
 * both halves — it reads every project's run directory once a minute forever
 * on a machine where nothing has run for a month, and the Settings State row
 * could then only ever say "on", never "there is nothing to watch". A chain
 * that exists only while there is something to lose track of makes "idle"
 * a real, checkable state (`armed === false`, `phase === 'idle'`) rather
 * than a claim.
 *
 * ## Why a setTimeout chain rather than setInterval
 *
 * The next tick is scheduled AFTER the current tick's awaits complete, so two
 * ticks can never overlap BY CONSTRUCTION — there is no moment at which two
 * timers exist. `setInterval` gives the opposite guarantee: it fires on a
 * wall clock regardless of whether the previous callback has finished, and a
 * tick that is waiting on a slow dashboard would be re-entered by the next
 * one, with two `resume()` calls racing for the same crashed run and the
 * grace check reading a `lastSpawnAt` neither had written yet. The in-flight
 * guard in `tick()` is a second, independent belt for the same failure: a
 * caller that is not the timer (the bootstrap hook, `arm()`, a test, a future
 * route) cannot start an overlapping tick either. The timer is `unref()`'d so
 * a pending tick never keeps the process alive on its own.
 *
 * ## Why grace applies to failures as well as successes
 *
 * One rule covers both outcomes of a spawn ATTEMPT: any attempt starts the
 * grace clock; only a SUCCESS counts against the cap. The two halves exist
 * for two different failures. Grace-on-failure: a dashboard that is down —
 * unreachable, out of launch slots, its project list gone stale — would
 * otherwise be re-asked on every single tick, once a minute, for as long as
 * it stays down, which is a retry storm dressed up as monitoring. Cap-on-
 * success-only: those same failures must not BURN the cap either, or a
 * dashboard down for a day would leave every crashed run marked `exhausted`
 * without a single resume ever having been attempted, and the one thing this
 * feature exists to do would silently never happen. `attempts` therefore
 * means "resume sessions actually started", which is also the only reading
 * under which the strip's "attempt 1/2" is a sentence a person can act on.
 *
 * ## Why the state is in-memory
 *
 * Attempts, phase and the event log are lost on restart, on purpose (design
 * §9). The alternative is a writable record beside `run.json`, and the whole
 * run-file design exists to have exactly one writer in that directory. The
 * cost is bounded and stated: a restart forgets the cap, so a crashed run can
 * receive up to `maxAttempts` MORE spawns after one. That is a bounded
 * over-eagerness; a second writer in the orchestrator's own directory would
 * be a permanent structural exception.
 *
 * ## What was declined
 *
 * Stopping a crash at its source (a plugin `Stop` hook refusing to end an orchestrator session's turn while its run is `running`, or a skill rule banning
 * `run_in_background` there) is declined for now: the sweeper covers the OUTCOME of a crash, not its cause. So the 2026-09-03 incident can recur; it now costs
 * about `RUN_STALE_MS` plus one `tickMs` of dead time and one resume session's context, instead of waiting for a person to notice.
 */
@Injectable()
export class WatchdogService implements OnApplicationBootstrap, OnApplicationShutdown {
  /** The one pending timer, or null. `armed` is derived from this rather
   *  than tracked separately: two sources of truth for "is a tick coming"
   *  is exactly how a disarmed sweeper ends up still reporting armed. */
  private timer: NodeJS.Timeout | null = null;

  /** The promise of the tick currently running, or null. Returned verbatim
   *  to a second caller — see `tick()`. */
  private inFlight: Promise<void> | null = null;

  /** A Settings save landed while a sweep was running, so that sweep's settings are old. Read and cleared once, when it ends — see `tick()`. */
  private outOfDate = false;

  /**
   * Set once, by `onApplicationShutdown`, and never cleared. A tick that was
   * already in flight when the process began shutting down must not schedule
   * its successor: `disarm()` clears the pending timer, but it cannot reach
   * into a tick that is mid-`await` and is about to create a new one. Without
   * this flag a shutdown during a slow dashboard call would leave a live
   * timer behind after `app.close()` resolved — which in a test run means a
   * sweeper ticking against a temp directory that has already been deleted,
   * and in production means a handle keeping a dying process warm.
   */
  private stopped = false;
  /** The settings-read failure last logged (`'database unavailable'` or a non-database error's message), or null once a read succeeds: a minute-by-minute
   *  sweep says each distinct failure once, the way the GitLab poller's `logOnce` does, and a fault that changes its message is news again. */
  private settingsFailureLogged: string | null = null;

  /** The runIds the last tick saw `running`, for `status().watching`. Kept
   *  here rather than in `WatchdogStateService` because it is not state ABOUT
   *  anything — it is a snapshot of the last read, and the state service's
   *  own entries are deliberately keyed by runId for exactly the runs this
   *  list holds. */
  private watching: string[] = [];

  constructor(
    private readonly agents: AgentsService,
    private readonly orchestrator: OrchestratorService,
    private readonly state: WatchdogStateService,
    private readonly usageHold: UsageHoldService,
    private readonly config: WatchdogConfigRepository
  ) {}

  /** A tick is scheduled. False while off, while idle, and — briefly —
   *  inside a tick, which has already cleared its own timer and not yet
   *  made the next one. */
  get armed(): boolean {
    return this.timer !== null;
  }

  /**
   * Registers the armer BEFORE arming, so the very first
   * `GET /api/orchestrator/runs` the board makes can arm this sweeper even
   * if the bootstrap scan below found nothing (a run started from a terminal
   * after this process booted is exactly that case — design §2.1's stated
   * gap is only the narrower one where the board is never opened at all).
   */
  onApplicationBootstrap(): void {
    this.state.setArmer(() => this.arm());
    // Armed once the `watchdog` store has settled, not at once: `MigrationService.run()` is kicked at this same bootstrap and sets `ready` only after its own
    // awaits, so a synchronous first sweep always failed its settings read — a false "database unavailable" line on every healthy boot, and the first real
    // sweep a whole `tickMs` later. Not awaited by the boot (a database that is down must not hold it), and a store that never settles (a refused import) leaves
    // the chain unarmed, which is the truth; a runs-route `observe()` before then still arms through the armer, and says so honestly. `whenReady` rejects only
    // for an unregistered store — arm anyway, a sweep that cannot read its settings spawns nothing.
    void this.config
      .whenReady()
      .catch(() => undefined)
      .then(() => {
        if (!this.stopped) this.arm();
      });
  }

  onApplicationShutdown(): void {
    this.stopped = true;
    this.disarm();
  }

  /**
   * Start the chain, or confirm it is already running. Idempotent in both
   * directions — a no-op while already armed, a no-op while off — because
   * every caller of it is a "something might be running now" signal rather
   * than a command: the bootstrap scan, every runs-payload `observe()`, and
   * (design §5.3) a Settings save. None of them knows or should know whether
   * a chain already exists.
   *
   * While OFF this still sets the phase and reason. "No-op" here means no
   * timer and no tick — not "says nothing": the Settings State row and the
   * strip's watchdog clause both read `phase`/`reason`, and an operator who
   * has set `BM_WATCHDOG=off` needs the UI to say so rather than leave the
   * phase reading whatever it happened to be before. The two are different
   * claims and both are true.
   */
  arm(): void {
    const off = this.offReason();
    if (off !== null) {
      this.clearTimer();
      this.state.setPhase('off', off, null);
      return;
    }
    // A pending timer OR a tick mid-flight both mean the chain is alive: a
    // tick clears its own timer on entry, so checking the timer alone would
    // let a concurrent `arm()` start a second chain in that window.
    if (this.timer !== null || this.inFlight !== null) return;

    this.state.setPhase('armed');
    this.state.push({ project: null, runId: null, kind: 'armed', detail: 'watching for crashed runs' });
    void this.tick();
  }

  /** Clear the timer and report idle. Public because the tick itself calls
   *  it when it finds nothing running, and shutdown calls it too. */
  disarm(): void {
    this.clearTimer();
    this.state.setPhase('idle');
  }

  /**
   * One sweep (design §2.2). Returns the IN-FLIGHT promise when one exists,
   * rather than starting a second sweep or refusing — a caller that awaits
   * `tick()` is asking "has a sweep including right now finished", and the
   * sweep already running is the honest answer to that. Refusing (returning
   * an immediately-resolved promise) would be a lie: the caller would
   * continue before the spawn it triggered had happened.
   *
   * The one thing that answer cannot cover is a Settings save: the running
   * sweep read its settings before it. `configure()` marks such a sweep out
   * of date, and one more starts the moment it ends rather than a `tickMs`
   * later. One mark, so any number of saves during a sweep is one extra
   * sweep, which reads whatever was saved last and clears the timer the old
   * one left.
   */
  tick(): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    const running = this.sweep()
      .catch((e: unknown) => {
        // The second belt behind the settings read's own catch (I1): every caller is `void this.tick()`, so a throw from anywhere else in the sweep (the
        // runs read, the usage hold, a visit) would be an unhandled rejection and a dead chain. Same posture as the Jira poller's outer catch (#712): log it
        // and keep the chain alive on the default cadence, unless a timer is already pending — the sweep may have thrown after arming its next link.
        console.warn(`watchdog sweep failed: ${(e as Error)?.message ?? String(e)}`);
        if (this.timer === null) this.armDefault();
      })
      .finally(() => {
        this.inFlight = null;
        if (!this.outOfDate) return;
        this.outOfDate = false;
        if (!this.stopped) void this.tick();
      });
    this.inFlight = running;
    return running;
  }

  /** The whole `GET /api/agents/watchdog` payload (design §4.2). `config` is
   *  read fresh here rather than remembered from the last tick, so a Settings
   *  save is visible immediately instead of at the next tick. */
  async status(): Promise<WatchdogStatus> {
    return this.state.status(await this.config.read(), [...this.watching]);
  }

  /**
   * A Settings save (`POST /api/agents/watchdog/config`, design §5.3): write
   * the patch, arm, kick an unawaited tick, and answer the status that flows
   * from it. The controller parses the body and hands the patch here; the
   * sequence is this service's because every step of it is the watchdog's own
   * domain — it sat in `AgentsController.watchdogConfig` until #388.
   *
   * `WatchdogConfigRepository.write` (`orchestrator/watchdog-config.repository.ts`)
   * owns the stored settings exclusively: this method never touches the
   * store directly, and never re-implements the clamp — `write`
   * already merges the patch over the file's CURRENT contents, clamps every
   * field to `WATCHDOG_LIMITS`, and writes atomically.
   *
   * `arm()` is called after every save, REGARDLESS of which field changed
   * or what it changed to — including a save that flips `enabled` from
   * `true` to `false`. This is deliberate, not merely harmless: `arm()`
   * only ever WATCHES more eagerly (it starts a chain if none exists; it is
   * a no-op if one already does), so calling it after a save that turns
   * watching OFF costs nothing and calling it after a save that turns
   * watching ON is the one case that actually matters. That case is exactly
   * why this line exists at all: the design's own worked example is an
   * operator toggling `enabled` from false to true while a run is ALREADY
   * sitting crashed. `arm()` alone is not enough to make that toggle act
   * immediately — its own doc comment states plainly that it is a no-op
   * while a timer already exists, which is precisely the state a watchdog
   * that has been watching a crashed-but-disabled run is already in. Without
   * an explicit kick, that flip would sit inert until the ALREADY-SCHEDULED
   * next tick fires — up to a full `tickMs` (a minute, by default) after a
   * person who just turned the feature on would reasonably expect it to
   * have acted. So `arm()` runs first (to start a chain from cold — the
   * fresh-install, nothing-has-ever-run case), and a bare `tick()` runs
   * right after it, UNAWAITED: `tick()`'s own in-flight guard (it returns
   * the ALREADY-RUNNING sweep's promise rather than starting a second one)
   * is what makes firing it unconditionally, even when `arm()` just started
   * an identical one itself, safe rather than a double-sweep. It is not
   * awaited here because a save's job is to persist the setting and report
   * the state that flows from it — `status()` below already reflects the
   * ARMED phase synchronously, since `arm()`'s own phase transition happens
   * before this line runs, and reads fresh CONFIG from disk on that call
   * regardless of whether the kicked tick has finished — making the caller
   * wait for a live resume spawn (which can take seconds, and depends on a
   * THIRD process, the dashboard) would turn a settings save into a request
   * with the latency profile of a dispatch, for no benefit the response body
   * would show anyway.
   *
   * A sweep already running when the save lands is marked out of date first,
   * since the kick then only returns that sweep's own promise (`tick()`).
   */
  async configure(patch: Partial<WatchdogConfig>): Promise<WatchdogStatus> {
    await this.config.write(patch);
    if (this.inFlight !== null) this.outOfDate = true;
    this.arm();
    void this.tick();
    return this.status();
  }

  /**
   * Why the sweeper may not run at all, or `null`. The env kill switch is
   * checked FIRST and reported on its own: with both switches thrown, the
   * one an operator can undo by editing `.env` is the more actionable
   * answer, and it is also the one that means "this process was told to do
   * nothing" rather than "this feature has no way to act".
   *
   * `WatchdogConfig.enabled` is deliberately NOT here. That is the user's
   * Settings toggle, and a disabled watchdog still arms, ticks and reports
   * the crashed run it WOULD have resumed (design §1) — it only withholds
   * the spawn. Folding it in here would turn the strip's honest "off —
   * resume by hand" clause back into a guess, because nothing would be
   * watching to produce it.
   */
  private offReason(): string | null {
    if (watchdogEnvOff()) return 'BM_WATCHDOG off';
    if (!readAgentsConfig().enabled) return 'BM_AGENTS off';
    return null;
  }

  /** Schedules the next tick on the default cadence — the only one a sweep that could not read the settings can know. Nothing after shutdown. */
  private armDefault(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), DEFAULT_WATCHDOG_CONFIG.tickMs);
    this.timer.unref();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** The stored settings, or `null` when they could not be read, which every caller answers by spawning nothing. Logged once per outage. */
  private async readSettings(): Promise<WatchdogConfig | null> {
    try {
      const config = await this.config.read();
      this.settingsFailureLogged = null;
      return config;
    } catch (e) {
      const failure = e instanceof DatabaseUnavailableError ? 'database unavailable' : ((e as Error)?.message ?? String(e));
      if (this.settingsFailureLogged !== failure) {
        this.settingsFailureLogged = failure;
        console.warn(
          e instanceof DatabaseUnavailableError
            ? 'watchdog: settings unavailable (database unavailable) — no spawns this sweep'
            : `watchdog: settings unreadable (${failure}) — no spawns this sweep`
        );
      }
      return null;
    }
  }

  /**
   * The sweep body. Every read it makes — the config, the runs payload — is
   * fresh, the same no-cache posture `OrchestratorService.runs()` and
   * the config read both already take on their own stores: a running
   * orchestrator re-stamps its run file continuously, and the whole question
   * this method answers is whether that has stopped.
   */
  private async sweep(): Promise<void> {
    const off = this.offReason();
    if (off !== null) {
      // Checked here as well as in `arm()` because the two can be reached
      // independently — the chain's own timer calls this directly, and an
      // operator can throw either switch between two ticks. Nothing below
      // this line may run under an off switch, including the `runs()` read:
      // "off" means this process does nothing watchdog-shaped at all.
      this.clearTimer();
      this.state.setPhase('off', off, null);
      this.state.setHeldRuns([]);
      return;
    }

    // The pending timer, if any, is consumed by this tick. Cleared before any
    // await so `armed` cannot read true for a chain whose next link this tick
    // has not yet created.
    this.clearTimer();

    // The settings are in Mongo: while it (or the import) is unavailable this sweep cannot know whether spawning is enabled or what the grace and the cap
    // are, so it spawns NOTHING — an unreadable setting must never read as "enabled, defaults". The timer is kept (on the default cadence, the only one it
    // can know) so the first sweep after Mongo answers acts; the line is logged once per outage and re-armed by the next successful read.
    //
    // ANY failure takes that branch, not only `DatabaseUnavailableError` — the ruling the GitLab (R11), tracker (R5b-1) and Jira (#712) pollers already
    // follow. A `MongoServerError` the driver does not map to "unavailable" (`InterruptedAtShutdown` while the container restarts) or a Mongoose cast error on
    // a hand-edited document used to be rethrown here, AFTER `clearTimer()` above: the chain was gone, and every caller is `void this.tick()`, so the
    // rejection escaped as an unhandled one, which Node 22 turns into a process exit. A non-database failure is logged with its message, since it is the
    // one a person must act on; a database outage keeps its familiar line.
    const config = await this.readSettings();
    if (config === null) {
      this.armDefault();
      return;
    }
    const payload: OrchestratorRunsPayload = this.orchestrator.runs(config);
    const running = payload.runs.filter((run) => run.status === 'running');
    this.watching = running.map((run) => run.runId);

    // Retire the bookkeeping of every run that is over — finished normally,
    // aborted, or archived out from under a fresh `init`.
    //
    // `paused` runs are kept even though this sweeper never watches one
    // (bug-19, review round 1). An entry is not only the sweeper's own
    // bookkeeping any more: it carries `resumeSpawnAt`, the resume lock
    // `AgentsService.resume()` takes for BOTH origins, whose lifetime is
    // RUN_STALE_MS from the stamp rather than "while this sweeper is
    // interested". Pruning on `running` alone deleted that lock for a paused
    // run on the next tick — one armed by any other project's run, since the
    // sweep is global — and the next Resume click then spawned a second
    // session into a run somebody was already resuming. A paused run is not
    // over: it is the one non-`running` status that can still be resumed,
    // which is exactly the condition the lock exists for. Every genuinely
    // finished status still prunes immediately, so a resumed run that reached
    // `done` drops its entry on the very next tick as it always has.
    const keep = payload.runs.filter((run) => run.status === 'running' || run.status === 'paused').map((run) => run.runId);
    this.state.prune(new Set(keep));

    // #878 — the `disabled` line's condition ends when spawning reads enabled, whatever the run is doing at that moment. So the flag is cleared here, for every
    // entry that is kept, and not in `visit()`: that returns early for a fresh or a stopped run and never sees a paused one, and a switch-on during any of those
    // would leave the next switch-off silent.
    const spawning = this.state.spawningEnabled(config);
    if (spawning) {
      for (const runId of keep) {
        const entry = this.state.entry(runId);
        if (entry) entry.disabledLogged = false;
      }
    }

    if (running.length === 0) {
      // The `idle` event marks the TRANSITION, not the condition: a sweeper
      // that is already idle and is ticked again (a stray `tick()`, a
      // Settings save while nothing runs) has nothing new to report, and a
      // line per tick would fill the 50-entry ring buffer with identical
      // text and push every real event out of it. This is the same
      // once-per-condition discipline `exhausted` and `disabled` keep below,
      // and the phase is read BEFORE `disarm()` because `disarm()` is what
      // makes it `'idle'`.
      const wasIdle = this.state.phase === 'idle';
      this.disarm();
      this.state.setHeldRuns([]);
      if (!wasIdle) {
        this.state.push({ project: null, runId: null, kind: 'idle', detail: 'no running run — standing down' });
      }
      return;
    }

    // #628 — the Claude usage holds, each account's read ONCE per sweep rather than once per run: a limit is one account's, so every crashed run on it is
    // held or none is, and a per-run read would multiply the dashboard calls for one answer. Read only while spawning is enabled — with the Settings toggle
    // off this sweep spawns nothing whatever a hold says, so the read would be a dashboard call bought for no decision, and the `disabled` line is the one a
    // person needs. What is read is handed to the state service, which is how the runs route serves it without making a dashboard call of its own
    // (`orchestrator/` cannot inject this `agents/` service).
    const holds = spawning ? await SweepHolds.start(this.usageHold, this.state, Date.now()) : null;
    if (holds === null) this.state.setHeldRuns([]);

    for (const run of running) {
      // Sequential, not `Promise.all`: each iteration can spawn a session,
      // and the dashboard's launch slots are a shared resource this app does
      // not own. Two projects crashing in the same minute is a real shape
      // (a machine woke from sleep), and firing both spawns at once is how
      // one of them comes back "too many launches in flight" and burns a
      // grace window for no reason.
      await this.visit(run, config, holds);
    }
    holds?.finish();

    if (this.stopped) return;
    const next = Date.now() + config.tickMs;
    this.timer = setTimeout(() => void this.tick(), config.tickMs);
    // Never keep the process alive for a tick. A watchdog is not a reason for
    // a server to refuse to exit.
    this.timer.unref();
    this.state.setPhase('armed', undefined, new Date(next).toISOString());
  }

  /**
   * Design §2.2's five steps for one `running` run, in order — steps 2 and 3
   * written as the single `watchdogStoodDown` branch they always described
   * (see it there), the rest one step each. The ordering is load-bearing and
   * is the spec's, not a convenience: `exhausted` is
   * decided BEFORE grace, so a run that has used its last attempt reads
   * `exhausted` on the very next tick rather than waiting out a grace window
   * first — the strip's Resume button renders on `exhausted`, and making a
   * person wait ten minutes to be told nobody is coming is the opposite of
   * what this feature is for.
   */
  private async visit(
    run: OrchestratorRunsPayload['runs'][number],
    config: WatchdogConfig,
    holds: SweepHolds | null
  ): Promise<void> {
    // 1. Fresh — the run is alive. The only thing worth saying is that a run
    //    this sweeper had already spawned against has come back, which is
    //    also the moment it stops trying: `awaitingRecovery` is what makes
    //    this "the resume worked" rather than "a healthy run stayed healthy".
    if (run.fresh) {
      const entry = this.state.entry(run.runId);
      if (entry) {
        // bug-35 — a live run is proof that whatever the refusals were about
        // is no longer this run's problem, so the ceiling goes with them.
        // Cleared on the BRANCH, not inside the `recovered` guard below:
        // that guard needs a spawn that started a session, and a run of
        // refusals starts none at all, so the one state this field exists for would be
        // exactly the one state that never cleared it — the run would go
        // healthy, crash again an hour later and stand down on its first
        // tick, against a count of failures from before it recovered.
        entry.consecutiveFailures = 0;
        // #878 — everything else that belongs to the crash that is over goes the same way, whoever ended it: the run may have come back through a terminal,
        // which passes none of the places further down that reset these. A `heldResumePending` left behind made the next, unrelated crash's resume free of the
        // cap, and a `heldLogged` left behind kept that crash's own hold silent.
        entry.lastError = null;
        entry.heldResumePending = false;
        entry.heldLogged = false;
        // Once per spawn that worked, a second crash's included, and the uncounted resume after a usage hold too, which moves no `attempts`.
        if (entry.awaitingRecovery) {
          entry.awaitingRecovery = false;
          this.push(run, 'recovered', 'run fresh again — standing down');
        }
      }
      return;
    }

    // From here down the run is CRASHED: `status === 'running' && !fresh`,
    // exactly the freshness `runs()` already computed against RUN_STALE_MS.
    // No second threshold is derived here, on purpose — the strip, the
    // resume route and this sweeper must never disagree about which runs are
    // dead (CLAUDE.md's "one freshness number"). Nor is the driver's process looked for, as `keepalive` does (#951): from a container this server cannot trust
    // the host's process table or registry, and `fresh` has more readers than this sweeper (the board's `crashed` pill, `init`, `claim`, another machine's Runs
    // page), so the answer has to be in the stamp. A long step stays fresh because the driver stamps it: `watch` through a session and a verification,
    // `keepalive` through a review.
    const entry = this.state.upsert(run.runId, run.project);

    // 1b. bug-39 — a person asked for this run to END, and nothing resumes a
    //     stopped run.
    //
    //     Placed AFTER the `fresh` branch and BEFORE the stand-down branch,
    //     and both halves of that position are load-bearing. After `fresh`,
    //     because a stopped run that is still heartbeating is a run whose
    //     driver has not noticed yet — it will, within one `watch` tick — and
    //     the `recovered` line that branch may write is still the honest
    //     reading of what this sweeper saw. Before the stand-down branch,
    //     because this is a stronger refusal than either of those two: `off`
    //     and `exhausted` both mean "not right now, and a person may hand-
    //     resume", while a stop means "not at all, by that person's own
    //     request", and reporting the weaker reason for it would invite
    //     exactly the click it is here to prevent.
    //
    //     `run.stopRequested` is READ, never re-derived. The field is one
    //     boolean the server computed once (`OrchestratorService.runs()`),
    //     and `RunControls` reads the same one to suppress every Resume it
    //     draws — see that field's own comment for why this deliberately is
    //     not a third input to `watchdogStoodDown`, which the board renders
    //     a Resume on the TRUE of.
    if (run.stopRequested) {
      if (!entry.stoppedLogged) {
        entry.stoppedLogged = true;
        this.push(run, 'stopped', 'a stop was requested — not resuming');
      }
      return;
    }

    // 2 & 3. The stand-down states — two in design §2.2, three since bug-35:
    //    the watchdog is off (the user's Settings toggle, or either env
    //    switch), the attempt cap is spent, or the refusals have reached that
    //    same number without a single session having started. Watching
    //    continues in all three and the crashed run is still reported; only
    //    the spawn is withheld.
    //
    //    Both values come from ONE implementation each, shared with the
    //    board rather than restated here. `spawningEnabled(config)`
    //    (WatchdogStateService) is the same call that fills the wire's
    //    `RunWatchdog.enabled`; `watchdogExhausted` (shared/agent.ts) is the
    //    same derivation `annotate()` fills `RunWatchdog.exhausted` with,
    //    from the config THIS tick read — the flag it replaces was written
    //    once and never cleared, so raising `maxAttempts` in Settings
    //    restarted this sweeper while the board went on rendering its Resume
    //    control, and a click plus this tick could then both spawn
    //    `--resume` into one `run.json`.
    //
    //    And the branch itself is `watchdogStoodDown`, the predicate
    //    the client renders that control on. Written this way — one call,
    //    not two `if`s that happen to cover the same pair — because "the
    //    board offers a hand resume exactly when this sweeper will not spawn
    //    one" is the whole safety argument, and it survives only as long as
    //    both sides read the same sentence. `test/watchdog/watchdog-coupling.test.tsx`
    //    and this suite's own table case drive the two halves from one table
    //    of states so a change to either goes red.
    //
    //    bug-35 added the THIRD member of that pair, and it is measured
    //    against the same `config.maxAttempts` the second one is: the number
    //    on the Settings field reads "Give up after", and a person who sets
    //    it to 3 has said how many times this sweeper may ask — not how many
    //    of those asks the dashboard has to accept for the number to mean
    //    anything. One cap, two counters (see `WatchdogEntry` for why the
    //    counters cannot be one), and so one re-entry: raising the field
    //    revives a stalled run exactly as it revives an exhausted one.
    if (this.standDown(run, entry, config)) return;

    // Past both, so this run is NOT exhausted as of this tick's config read —
    // which a run that was exhausted a minute ago can now be, and only by one
    // route: a person raised "Give up after" in Settings, the very action the
    // strip's "exhausted after N — resume by hand" sentence invites. The
    // once-only guard is cleared to match, so that if this run goes on to
    // spend the larger cap too, it says so again instead of exhausting in
    // silence. The guard tracks the condition; it is not a record that the
    // run was ever exhausted at all.
    entry.exhaustedLogged = false;
    // bug-35's guard is cleared in the same breath and by the same argument:
    // past the branch above means this run is not standing down as of this
    // tick's config read, which for a stalled run means the cap was raised,
    // and a run that goes on to be refused the larger number of times too
    // has to be able to say so a second time.
    entry.stalledLogged = false;

    // 3b. #628 — the usage limit of the Claude account this run will resume on is hit. A resume now would start a session that is cut off on its first turn: it
    //     would cost an attempt against the cap, and after `maxAttempts` of them the run would stand down as exhausted over a limit that resets on its own clock. So nothing
    //     spawns, nothing is counted, and one `held` line says why; the resume comes on the first sweep after `until`, and that one is not counted either.
    //
    //     Placed AFTER the stand-down branch, so a run that is off, exhausted or stalled still reports that — each of those asks a person to act, and the
    //     hold does not change the answer. Placed BEFORE grace, because while held no spawn happens, so grace has nothing to protect.
    //
    //     Whose limit is asked of the run's own driver session, and the answer is handed on to `resume()`, which needs the same one: one row read per
    //     crashed run. (Agents off never gets here: it is one of `offReason()`'s switches. `holds` is null only while spawning is disabled, which 3 answered.)
    const driver = await readDriverAccount(readAgentsConfig(), run.driver?.sessionId ?? null);
    if (holds !== null && (await holds.holdFor(driver)) !== null) {
      entry.heldResumePending = true;
      if (!entry.heldLogged) {
        entry.heldLogged = true;
        this.push(run, 'held', 'held for the Claude usage limit — resuming after the reset');
      }
      return;
    }
    entry.heldLogged = false;

    // 4. Grace. Measured from the last spawn ATTEMPT, success or failure
    //    alike — see the class comment for why the two share one clock.
    if (entry.lastSpawnAt !== null && Date.now() - Date.parse(entry.lastSpawnAt) < config.graceMs) {
      return;
    }

    // 5. Spawn. `resume()` is the same method `POST /api/agents/resume`
    //    calls, sharing its gate rather than re-deciding any of it — the one
    //    difference a caller can make is the `origin`, which reaches the
    //    dashboard only as the session's NAME, so the session list can say
    //    who asked.
    //
    //    The switch and the cap are read once more first. This sweep read them before it waited on the dashboard for a hold and a driver row, seconds at
    //    least, and a person who switched the watchdog off meanwhile was already told it is off. Settings that cannot be read now spawn nothing, like the read
    //    at the top. Only those two: grace was judged a moment ago, and a new `graceMs` or `tickMs` is the next sweep's, which that save has already asked for.
    const current = await this.readSettings();
    if (current === null || this.standDown(run, entry, current)) return;
    await this.spawn(run, entry, current.maxAttempts, driver);
  }

  /**
   * Whether this sweeper stands down for a crashed run under `config` — the branch steps 2 and 3 of `visit()` describe — logging which of the three it is, once
   * per condition. One method because `visit()` asks twice, at the top and again right before the spawn, and the two must not come to differ.
   */
  private standDown(run: OrchestratorRunsPayload['runs'][number], entry: WatchdogEntry, config: WatchdogConfig): boolean {
    const enabled = this.state.spawningEnabled(config);
    const exhausted = watchdogExhausted(entry.attempts, config.maxAttempts);
    const failing = watchdogFailing(entry.consecutiveFailures, config.maxAttempts);
    if (watchdogStoodDown({ enabled, exhausted, failing })) {
      // WHICH of the three it is decides only which line gets logged, never
      // whether this returns. `off` is reported ahead of `exhausted` when
      // both hold, preserving the order the two separate steps had: an
      // operator who has just switched the sweeper off is owed the fact they
      // can act on. (`watchdogClause` ranks them the other way round for the
      // strip's one-line SUMMARY, which is a different question — what is
      // the most permanent fact about this run — and both orderings are
      // deliberate.)
      //
      // Each line is logged once per CONDITION, not once per tick: the log
      // is a ring buffer, so it cannot answer "did I already say this" once
      // fifty other events have pushed the line out, and only a flag living
      // as long as the entry can.
      if (!enabled) {
        if (!entry.disabledLogged) {
          entry.disabledLogged = true;
          this.push(run, 'disabled', 'watchdog off — resume by hand');
        }
      } else if (exhausted) {
        if (!entry.exhaustedLogged) {
          entry.exhaustedLogged = true;
          this.push(run, 'exhausted', `exhausted after ${entry.attempts} attempts — resume by hand`);
        }
      } else if (!entry.stalledLogged) {
        // bug-35's rung, ranked LAST of the three for the same reason `off`
        // is ranked first: it is the weakest claim of the three, and the
        // other two are each a fact a person can act on directly. It is a
        // rung of its own rather than a reuse of `exhausted` because the
        // sentence differs where it matters — "exhausted after 0 attempts"
        // is what `exhausted`'s line would say here, which is both true and
        // useless, and says nothing about the refusal that is the actual
        // reason nobody is coming. The last error is carried into the line
        // because it is the only thing in the ring buffer that will still be
        // there in an hour: the `failed` events this run of refusals wrote
        // are exactly what the next fifty events push out.
        entry.stalledLogged = true;
        this.push(run, 'stalled', `resume refused ${entry.consecutiveFailures}× in a row — resume by hand (last: ${entry.lastError})`);
      }
      return true;
    }
    return false;
  }

  /**
   * Record a resume a PERSON started from the board (`POST /api/agents/resume`,
   * `origin: 'board'`), so this sweeper's own accounting knows it happened.
   *
   * ## Why this exists at all
   *
   * A board resume and a watchdog resume spawn the same session through the
   * same method; the only thing that used to tell them apart afterwards was
   * that one of them left no trace here. That had two consequences, and the
   * first was reachable in one click: `AgentsController.resume` calls `arm()`
   * straight after a successful spawn, and `arm()` can drive a tick
   * SYNCHRONOUSLY — which found the same still-crashed run (a resumed session
   * takes ~90s to reach its first `heartbeat`), no entry, `lastSpawnAt ===
   * null`, and so fell through grace and spawned a SECOND `--resume` against
   * it. `test/watchdog/watchdog-routes.test.ts` documented that second spawn in its
   * own comment as an accepted human-versus-watchdog window. It is not
   * accepted any more: design §1 defines grace as "the interval after ANY
   * spawn attempt or failure during which the run is left alone", and a board
   * resume is a spawn attempt by that definition — the same definition under
   * which a REFUSED watchdog spawn already stamps the clock. The second
   * consequence was quieter: the Settings Activity list is the answer to
   * "where do I see that it ran", and it silently omitted every resume a
   * person started.
   *
   * ## Grace yes, cap no
   *
   * `lastSpawnAt` is stamped; `attempts` is deliberately NOT incremented, and
   * the event says so in as many words. The two answer different questions.
   * Grace asks "is a resume session probably already on its way into this
   * run" — a board resume unambiguously is one, which is the whole reason
   * this method exists. The cap asks "how many times has the WATCHDOG tried
   * on its own before giving up and asking a human", and a human resume is
   * the ANSWER to that question rather than an instance of it. Design §1's
   * "Attempt — a resume spawn that returned a session id" is written inside
   * §2.2's per-tick loop, about the sweeper's own spawns; reading it to
   * include this one costs two things it never meant to spend. `attempts`
   * feeds the strip's own "attempt 1/2" and "exhausted after N" sentences,
   * which would then count spawns the watchdog never made; and — the real
   * damage — the Resume control renders precisely when the watchdog has stood
   * down (`watchdogStoodDown`), so counting hand resumes lets a person, by
   * using the only control the board offers them, walk a run's cap up to
   * `maxAttempts` and permanently retire the automation on a run it may never
   * have tried at all.
   *
   * `lastError` is cleared for the same reason a successful watchdog spawn
   * clears it: it records the last spawn's outcome, and the last spawn
   * succeeded. That cannot change the strip's clause in any state this is
   * reachable from — both `exhausted` and `!enabled`, the two states the
   * Resume control renders in, already outrank `lastError` in
   * `watchdogClause`.
   *
   * ## Where it is called from, and why not from `AgentsService`
   *
   * `AgentsController.resume`, immediately after the spawn returns and
   * BEFORE its `arm()` — that order is required, not stylistic, since
   * `arm()`'s tick reads the grace stamp synchronously. Controller-level for
   * the identical reason `arm()` itself is (RULING R3, CLAUDE.md): this
   * service injects `AgentsService`, so `AgentsService` cannot inject this
   * one back without a cycle Nest cannot construct.
   *
   * Finding the run costs one fresh `runs()` read rather than a runId
   * threaded through `resume()`'s return type: `AgentDispatchResult` is the
   * shape `dispatch`/`orchestrate` share, and widening it for one caller's
   * bookkeeping would put watchdog concerns in a type three routes answer
   * with. A run that has vanished between the spawn and this call (finished,
   * archived, aborted) records nothing and says nothing — there is then no
   * entry any tick could act on, so there is nothing for grace to protect.
   */
  noteBoardResume(project: string, sessionId: string): void {
    const run = this.orchestrator.runs().runs.find((r) => r.project === project && r.status === 'running');
    if (run === undefined) return;

    const entry = this.state.upsert(run.runId, run.project);
    entry.lastSpawnAt = new Date().toISOString();
    entry.lastSessionId = sessionId;
    entry.lastError = null;
    // bug-35 — a person has just done the thing the stand-down asked them to
    // do, so the refusal count that produced the ask is spent. Without this
    // the run stands down again the instant the hand-resumed session fails to
    // heartbeat in time, and the operator is asked to resume a second time
    // for the same reason they already acted on. It is the cap's own
    // "grace yes, cap no" split read the right way round: this is not an
    // attempt the sweeper made, but it IS evidence the run of refusals is
    // over, which is the only thing this counter measures.
    entry.consecutiveFailures = 0;
    // #878 — this resume is the one a usage hold was waiting for, so the next spawn of the sweeper's own is an ordinary, counted one.
    entry.heldResumePending = false;
    this.push(run, 'spawned', `resumed by hand from the board → session ${sessionId} (not counted against the cap)`);
  }

  private async spawn(run: OrchestratorRunsPayload['runs'][number], entry: WatchdogEntry, maxAttempts: number, driver: DriverAccount): Promise<void> {
    // Stamped before the call, not after: an attempt that never returns —
    // a hung dashboard, a process killed mid-flight — has still consumed a
    // launch slot, and the next tick must back off from it exactly as it
    // would from one that answered.
    entry.lastSpawnAt = new Date().toISOString();
    try {
      const { sessionId } = await this.agents.resume(run.project, 'watchdog', driver);
      // #628 — the resume a usage limit made necessary is not an attempt: the run did not crash for a reason the cap is there to give up on.
      const uncounted = entry.heldResumePending;
      entry.heldResumePending = false;
      if (!uncounted) entry.attempts += 1;
      // bug-35 — the refusals are over: whatever was answering 409 is
      // answering with a session id now, so the ceiling resets and the next
      // refusal to arrive is the first of a new run of them rather than the
      // fourth of an old one. Zeroed rather than decremented, because the
      // field counts refusals *in a row* and this one broke the row.
      entry.consecutiveFailures = 0;
      entry.lastSessionId = sessionId;
      entry.lastError = null;
      entry.awaitingRecovery = true;
      this.push(
        run,
        'spawned',
        uncounted
          ? `resumed after the usage limit — not counted → session ${sessionId}`
          : `spawned resume ${entry.attempts}/${maxAttempts} → session ${sessionId}`
      );
    } catch (e) {
      // #268 — the resume lock's refusal is "not yet", not a failure. The lock
      // is RUN_STALE_MS (15 min) and grace is 5–10 min, so the retry after a
      // resume that died before its first heartbeat lands inside the lock that
      // resume's own spawn took. Counting it stood a run down as "stalled"
      // after ONE real attempt at graceMs 300000. Nothing moves and nothing is
      // logged: `lastSpawnAt` is already re-stamped above, so the next try is
      // one grace window on — at the five-minute floor the third such window
      // is the one past the lock. Raising the `graceMs` floor to `RUN_STALE_MS` instead was rejected: it would move the ten-minute default, and a resume that
      // died early would wait 15 minutes where 5 is enough.
      //
      // #878 — nor is `RUN_IN_PROGRESS_CODE`: the run began heartbeating between this sweep's one `runs()` read and this spawn, so there was nothing left to
      // resume. The next sweep takes the `fresh` branch and settles the entry there.
      const code = resumeErrorCode(e);
      if (code === RESUME_LOCKED_CODE || code === RUN_IN_PROGRESS_CODE) return;
      // Catches EVERYTHING, deliberately. This runs inside a timer callback
      // with no caller to reject to: an escaping rejection would be an
      // unhandled promise rejection that takes the whole chain down with it,
      // and the sweeper would then stop watching precisely because something
      // went wrong — the failure mode it exists to prevent, one level up.
      // `attempts` is untouched: a refused spawn started no session, and one whose outcome is unknown (#877) is counted as a refusal, because the counter that
      // stands a run down must not be moved by a session nobody can name. The line says which: `no session started` would send its reader away from the very
      // session the error tells them to look for.
      //
      // bug-35 — but it is not untracked either, and the event says which of
      // the two counters moved. "(not counted)" on its own was true and
      // read, to every operator who saw it, as "this costs nothing and will
      // be retried" — which was exactly right for the outage it was written
      // for and exactly wrong for a refusal that can never clear. The line
      // now carries both numbers, so a reader watching the feed can see the
      // ceiling coming rather than only being told about it once.
      entry.consecutiveFailures += 1;
      entry.lastError = resumeErrorMessage(e);
      this.push(
        run,
        'failed',
        `resume failed: ${entry.lastError} (${entry.consecutiveFailures}/${maxAttempts} in a row; ` +
          `${spawnOutcomeUnknown(e) ? 'counted as a refusal' : 'no session started'}, so the attempt cap is untouched)`
      );
    }
  }

  private push(
    run: OrchestratorRunsPayload['runs'][number],
    kind: 'spawned' | 'failed' | 'exhausted' | 'recovered' | 'disabled' | 'stopped' | 'stalled' | 'held',
    detail: string
  ): void {
    this.state.push({ project: run.project, runId: run.runId, kind, detail });
  }
}

/**
 * The sentence to record for a refused resume.
 *
 * `AgentsService.resume()` reports every refusal as an `HttpException` whose
 * body is `{ error: '…' }` — the gate's own wording for a project the
 * dashboard cannot see, the dashboard's own verbatim rejection for a busy
 * one. That string is the entire value of a `failed` event: it is what tells
 * a reader whether to restart the dashboard, wait, or resume by hand.
 * `HttpException.message` is NOT that string — Nest derives it from the
 * response object only when the object has a `message` key, and these have
 * an `error` key, so it degrades to the literal `'Http Exception'`.
 *
 * The `getResponse` probe is duck-typed rather than `instanceof
 * HttpException` for the reason `readOneRun` (orchestrator.service.ts) reads
 * `.code` instead of using `instanceof` on fs errors: jest's node test
 * environment can put a realm boundary between where an object was
 * constructed and where it is being tested, and `instanceof` silently
 * evaluates false across one. A missing message here would not fail loudly —
 * it would quietly replace the one useful line in the event feed with
 * "Http Exception", which is exactly the kind of degradation nobody notices
 * until they need the feed.
 */
/** The `code` on a refusal `resume()` threw, or `undefined` — the same response-body probe `resumeErrorMessage` makes, for the two codes the
 *  sweeper reads as no failure (#268, #878). */
function resumeErrorCode(e: unknown): unknown {
  const probe = e as { getResponse?: () => unknown } | null;
  const body = typeof probe?.getResponse === 'function' ? probe.getResponse() : undefined;
  return body !== null && typeof body === 'object' ? (body as { code?: unknown }).code : undefined;
}

function resumeErrorMessage(e: unknown): string {
  const probe = e as { getResponse?: () => unknown } | null;
  const body = typeof probe?.getResponse === 'function' ? probe.getResponse() : undefined;
  if (body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') {
    return (body as { error: string }).error;
  }
  // Kept as a fallback for the exception shapes `resume()` does not throw
  // itself — anything raised below it that is not an HttpException at all.
  if (e instanceof HttpException) return e.message;
  return message(e);
}
