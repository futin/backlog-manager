import { Injectable } from '@nestjs/common';

import { readAgentsConfig } from '../agents/config.util';
import { combineHolds } from './combine-holds.util';
import { watchdogEnvOff } from './watchdog-config.util';
import { isCrashed, USAGE_FRESH_MS, watchdogExhausted, watchdogFailing } from '../../../shared/agent';
import { WATCHDOG_EVENT_CAP } from '../../../shared/types';
import type {
  OrchestratorRun,
  OrchestratorRunsPayload,
  RunWatchdog,
  UsageHold,
  WatchdogConfig,
  WatchdogEvent,
  WatchdogPhase,
  WatchdogStatus
} from '../../../shared/types';

/**
 * watchdog-state.service.ts — the sweeper's in-memory memory, read by the
 * endpoints this file's neighbours already serve.
 *
 * This lives in `orchestrator/`, not `agents/` where the sweeper itself will
 * (design §2, Task 3), and that placement is about dependency direction, not
 * about which module "owns" watchdog behaviour. `OrchestratorService.runs()`
 * has to annotate every crashed run's payload entry from whatever this
 * service knows about it — that read has to happen inside `orchestrator/`,
 * because `runs()` is what builds the payload in the first place. `agents/`
 * already imports `orchestrator/` (`AgentsModule` pulls in `OrchestratorModule`
 * for `AgentsService.resume()`'s own use of `runs()`), never the other way
 * around, so a sweeper living in `agents/` can depend on a state service
 * living in `orchestrator/` with no cycle — the reverse placement would force
 * one. Concretely: the sweeper (Task 3) WRITES into this service (`upsert`,
 * `push`, `setPhase`) every time it ticks; `OrchestratorService.runs()` and
 * `OrchestratorController.runs()` READ it (`annotate`, `observe`) on every
 * poll the board already makes. This service itself never spawns anything —
 * no `AgentsService` reference, no HTTP call, no child process — it only
 * holds data and answers questions about it, which is what makes it safe for
 * the *reader* side of the app to depend on directly instead of waiting on
 * the sweeper to exist (this task ships with no sweeper at all yet; `runs()`
 * annotates from a service nothing has written to, which is exactly the
 * "undefined for every run" case its own tests pin).
 *
 * State here is deliberately volatile (design §9): attempts, phase and the
 * event log all live only in this process's memory, never on disk, never in
 * a run's own `run.json` (that file stays `orchestrate.mjs`'s alone to
 * write — CLAUDE.md's single-writer invariant, unchanged by this feature).
 * A server restart forgets every attempt a crashed run has already received,
 * so the worst case after a restart is up to `maxAttempts` MORE spawns
 * against that run, not an unbounded pile-up — an acceptable trade against
 * the alternative of teaching yet another file how to survive concurrent
 * writers.
 */

/**
 * One crashed run's watchdog bookkeeping — everything the sweeper needs to
 * remember between ticks that the run file itself neither has nor should
 * have (design's own non-goal: no durable "auto-resumed" trail on the run).
 * The `…Logged` guards and `awaitingRecovery` are per-entry flags
 * rather than the sweeper re-deriving "have I already said this" from the
 * event log on
 * every tick: the log is a ring buffer that drops its oldest entries
 * (`WATCHDOG_EVENT_CAP`), so it cannot answer "did I already log this" once
 * enough OTHER events have pushed the relevant line out — only a flag that
 * lives as long as the entry itself can answer that reliably. An entry
 * outlives a crash, though, so each flag has to be reset where its own
 * condition ends (#878): `awaitingRecovery`, `heldLogged` and
 * `heldResumePending` when the run is fresh again, `disabledLogged` when
 * spawning reads enabled, `exhaustedLogged` and `stalledLogged` once the
 * run is no longer standing down, and `stoppedLogged` never.
 *
 * **There is deliberately no `exhausted` field here, and `exhaustedLogged`
 * is not a rename of one — it is a strictly smaller thing.** "Is this run
 * exhausted" is `watchdogExhausted(attempts, maxAttempts)` (shared/agent.ts),
 * derived at every read from a config the sweeper re-reads on every tick;
 * "have I already logged that it is" is this flag, which only a per-entry
 * boolean can answer. Storing the verdict itself is what let a raised
 * `maxAttempts` restart the sweeper while the payload still reported
 * `exhausted: true` — the Critical this fix wave closes. The flag is cleared
 * again by the sweeper the moment the derivation reads false (a raised cap),
 * so it stays a once-per-CONDITION guard rather than a once-per-run one that
 * would silence the second, genuinely new exhaustion. Exported so
 * the sweeper (`agents/watchdog.service.ts`, Task 3) can name this shape
 * when it reads back what `entry()`/`upsert()` hand it, without this file
 * needing to round-trip through `shared/types.ts` for something no client
 * or cross-process boundary ever sees — unlike `RunWatchdog` below, nothing
 * about this shape crosses the wire.
 */
export interface WatchdogEntry {
  runId: string;
  project: string;
  attempts: number;
  lastSpawnAt: string | null;
  /**
   * bug-19 — the resume LOCK, and deliberately not a second grace clock.
   *
   * `lastSpawnAt` above is written by the sweeper and by `noteBoardResume`
   * and read by `visit()` alone: a backoff, asked once per tick, that a board
   * click writes and never reads. This field is the opposite shape — written
   * and read by `AgentsService.resume()` itself, synchronously, on the one
   * path both origins share — and it answers a different question: not "how
   * long since anyone last tried" but "is a resume session believed to be
   * alive in this run right now". Two questions, two fields; folding them
   * into one would make every board click reset the sweeper's backoff and
   * every sweeper backoff refuse a person's click.
   *
   * Held for `RUN_STALE_MS` — this app's one freshness number, reused rather
   * than joined by a second — because a resumed session that has not
   * heartbeated in fifteen minutes is dead by the app's own definition, and a
   * second resume is then the right answer. Cleared again when the spawn it
   * was taken for started nothing: that must not silence the board's only
   * resume control for a quarter of an hour because the dashboard was briefly
   * down. Kept when nobody can say whether it did (#877, `AgentsService.resume()`).
   */
  resumeSpawnAt: string | null;
  /**
   * bug-35 — resumes REFUSED in a row since the last one that actually
   * started a session, and the second counter in this file measured against
   * the single `maxAttempts` cap.
   *
   * Two counters rather than one because a refused spawn and a spent attempt
   * are different events with different consequences, and the field above is
   * only ever moved by the second: `attempts` counts sessions this sweeper
   * STARTED, each of which is a live claim on the run and a real cost, so a
   * spawn the dashboard refused must not consume one — that is not a
   * bookkeeping nicety, it is why a person who raises "Give up after" after
   * one genuine attempt and one outage gets the attempt they asked for.
   *
   * The consequence of keeping only that counter is what this field exists to
   * fix: a refusal that can never succeed (remote answers switched off, a
   * revoked token, a project the dashboard no longer lists) moved NOTHING,
   * so `watchdogExhausted` stayed false forever and the sweeper re-asked
   * every grace window for as long as the run stayed crashed — 17 identical
   * `failed` lines over 5h20m in the field, a third of the event ring, while
   * the run it was trying to save sat unresumed.
   *
   * Reset to 0 by anything that proves the refusals are over — a spawn that
   * started a session, the run heartbeating again, a person's own resume —
   * so a transient outage never leaves a ceiling behind for the next crash.
   */
  consecutiveFailures: number;
  lastSessionId: string | null;
  lastError: string | null;
  /**
   * Set by a spawn of the sweeper's that started a session, counted or not, and cleared by the first sweep that finds the run fresh, which logs `recovered`:
   * one line per resume that worked, never one per run (#878). A board resume does not set it — that line answers for the sweeper's own spawns.
   */
  awaitingRecovery: boolean;
  exhaustedLogged: boolean;
  /**
   * bug-35's once-per-condition guard, the same shape `exhaustedLogged` has
   * and cleared in the same place for the same reason: raising the cap makes
   * a stalled run a subject again, and its NEXT run of refusals is a new
   * fact the strip has to be able to say.
   */
  stalledLogged: boolean;
  /** The once-per-condition guard for the `disabled` line, cleared by any sweep that reads spawning as enabled, whether the run is crashed, fresh or paused (#878). */
  disabledLogged: boolean;
  /**
   * bug-39 — the once-per-condition guard for the `stopped` line, exactly the shape `disabledLogged` above has. It is NOT a record that a stop was ever
   * requested: `stopRequested` is derived per request from the control file, and this flag only answers "have I already said so in the log". Never cleared,
   * unlike `exhaustedLogged`: a stop has no withdrawal on the board since bug-53, and the one way its file can still go, a hand delete (`cancel` is refused
   * over a stop, #1027), leaves the next thing the sweeper does with this entry a spawn, which logs a line of its own, so there is no second, genuinely new
   * stop of the same run for a cleared flag to re-announce.
   */
  stoppedLogged: boolean;
  /**
   * #628 — the once-per-condition guard for the `held` line, cleared on the first visit that finds no hold or finds the run fresh, so a second
   * outage on the same run says so again. A guard, not a record: whether the machine is held is `UsageHoldService.current`'s answer, read once per sweep.
   */
  heldLogged: boolean;
  /**
   * #628 — set while the run is held and cleared by the next spawn that starts a session: that spawn is the resume the limit made necessary, and it moves
   * neither `attempts` nor the cap. Cleared as well by a board resume and by the run being fresh again (#878): the resume the hold waited
   * for has then happened. A refused spawn leaves it set, so the first one that succeeds is still the uncounted one.
   */
  heldResumePending: boolean;
}

/** One account's meter half of the usage hold, with the time it was fetched (`null`: no reading). */
export interface MeterHold {
  hold: UsageHold | null;
  fetchedAtMs: number | null;
}

/** A hold a sweep kept a crashed run back for, and whose it was — `null` for a run whose account could not be told. */
export interface HeldRun {
  accountId: string | null;
  hold: UsageHold;
}

@Injectable()
export class WatchdogStateService {
  /**
   * The sweeper's own phase (design §1) — `'idle'` at construction because a
   * server that has just booted has not yet taken its first `runs()` read
   * (Task 3's `onApplicationBootstrap` scan), so it does not yet know
   * whether anything is running, and "armed" would be a claim this service
   * cannot back up before that first read completes. `'off'` is something
   * only the sweeper itself can determine (it is the one place that reads
   * `watchdogEnvOff`/`BM_AGENTS` to decide whether it may ever arm at all)
   * and set via `setPhase` — this constructor makes no claim either way.
   */
  phase: WatchdogPhase = 'idle';
  reason: string | undefined;
  nextTickAt: string | null = null;

  /** Keyed by `runId`, exactly as `runs()` and `prune()` both key their own
   *  work — a project can have at most one `running` run at a time (`orchestrate.mjs
   *  init` refuses a second), but keying by `runId` rather than `project`
   *  costs nothing and survives a project starting a fresh run under a new
   *  `runId` without this service needing to notice the old key is stale
   *  itself; `prune()` (called every tick against the current `runs()` read)
   *  is what actually retires it. */
  private readonly entries = new Map<string, WatchdogEntry>();

  /** Newest event at index 0 — `push` unshifts and then trims from the end,
   *  so the oldest entries are the ones a long-running server eventually
   *  drops, never the newest ones a viewer just wrote to disk. */
  private readonly ringBuffer: WatchdogEvent[] = [];

  /** Registered once, by the sweeper's own constructor (Task 3) — this
   *  service never constructs a `WatchdogService` itself (that would be the
   *  cycle the class comment above says this placement avoids), so arming
   *  is a callback handed in rather than a direct method call. Absent for
   *  the entire lifetime of THIS task, since nothing yet calls `setArmer` —
   *  `observe()` has to stay a safe no-op under that exact condition, which
   *  is its own pinned test case rather than an oversight. */
  private armer: (() => void) | undefined;

  /** The meter half of the usage hold as the sweep last read it (#628), per Claude account — memory only, like everything here. See `setMeterHold`. */
  private readonly meters = new Map<string | null, MeterHold>();
  /** The dashboard's default account as a sweep last read it, for a board that has picked none. */
  private defaultRead: { id: string | null; atMs: number } | undefined;
  /** The holds the last sweep kept crashed runs back for. */
  private heldRuns: HeldRun[] = [];

  setPhase(phase: WatchdogPhase, reason?: string, nextTickAt: string | null = null): void {
    this.phase = phase;
    this.reason = reason;
    this.nextTickAt = nextTickAt;
  }

  entry(runId: string): WatchdogEntry | undefined {
    return this.entries.get(runId);
  }

  /** Returns the SAME object on every call for a given `runId` once it
   *  exists — the sweeper mutates the fields of what this returns in place
   *  (`e.attempts += 1`, etc.) rather than calling a setter per field, so an
   *  `upsert` that returned a fresh copy each time would silently discard
   *  every earlier tick's writes. */
  upsert(runId: string, project: string): WatchdogEntry {
    let entry = this.entries.get(runId);
    if (!entry) {
      entry = {
        runId,
        project,
        attempts: 0,
        lastSpawnAt: null,
        resumeSpawnAt: null,
        consecutiveFailures: 0,
        lastSessionId: null,
        lastError: null,
        awaitingRecovery: false,
        exhaustedLogged: false,
        disabledLogged: false,
        stoppedLogged: false,
        stalledLogged: false,
        heldLogged: false,
        heldResumePending: false
      };
      this.entries.set(runId, entry);
    }
    return entry;
  }

  /**
   * Drops every entry whose `runId` is not in `keep` — the sweeper's own
   * per-tick call with the set of `runId`s whose runs still exist and can
   * still be resumed, which is what actually retires a run's bookkeeping once
   * `orchestrate.mjs` moves it to `done`/`aborted`/`failed` or archives it out
   * from under a fresh `init`. Nothing here decides retirement policy; it only
   * performs whatever the caller already decided.
   *
   * That the caller decides is load-bearing rather than incidental (bug-19,
   * review round 1): an entry now carries `resumeSpawnAt`, which is NOT the
   * sweeper's bookkeeping — it is `AgentsService.resume()`'s lock — so
   * deleting an entry silently drops a lock that is still inside its window.
   * A `paused` run is the case that made that visible: it is never `running`,
   * so a `keep` set built from running runs alone let any tick (armed by some
   * other project entirely) wipe the lock mid-window and the next Resume click
   * spawn a second session into a run already being resumed. See
   * `WatchdogService.sweep()` for the set it now builds.
   */
  prune(keep: ReadonlySet<string>): void {
    for (const runId of this.entries.keys()) {
      if (!keep.has(runId)) this.entries.delete(runId);
    }
  }

  /** Ring buffer, capped at `WATCHDOG_EVENT_CAP`. `at` defaults to `new
   *  Date()` rather than being computed by every caller, so a test can pin
   *  an exact timestamp without every production call site needing to
   *  thread one through — the same optional-trailing-clock-parameter shape
   *  `backlog.mjs`'s own timestamp-writing functions use for the identical
   *  reason. */
  push(event: Omit<WatchdogEvent, 'at'>, at: Date = new Date()): void {
    this.ringBuffer.unshift({ ...event, at: at.toISOString() });
    if (this.ringBuffer.length > WATCHDOG_EVENT_CAP) this.ringBuffer.length = WATCHDOG_EVENT_CAP;
  }

  /** A copy, not the live array — callers (the `/api/agents/watchdog` route,
   *  and `status()` below) must not be able to mutate this service's own
   *  history by mutating what they were handed. */
  events(): WatchdogEvent[] {
    return [...this.ringBuffer];
  }

  /**
   * Whether the sweeper (once it exists) is allowed to actually SPAWN a
   * resume — as opposed to merely watching and reporting. Three
   * independent gates, all read fresh on every call rather than cached:
   * the operator's kill switch (`watchdogEnvOff`, `BM_WATCHDOG=off`), the
   * outbound-calling feature flag everything in `agents/` already answers
   * to (`readAgentsConfig().enabled`, `BM_AGENTS`), and the user's own
   * Settings toggle (`WatchdogConfigRepository.read().enabled`, design §5). Any one of
   * the three being false means "do not spawn," which is why this is a
   * plain `&&` chain rather than three separately-reported reasons — the
   * one caller that needs to explain WHY (the Settings row, `status()`'s
   * `WatchdogStatus.reason`) reports the sweeper's own phase separately, not
   * this boolean broken down field by field.
   *
   * **This is the ONE implementation of "may the watchdog spawn", and the
   * sweeper's own per-run gate calls it rather than re-deciding the third
   * term for itself.** It used to answer only for the wire
   * (`RunWatchdog.enabled`), while `visit()` step 2 tested `config.enabled`
   * directly under an env check `sweep()` had made separately — two
   * expressions, in two files reviewed as two different tasks, that merely
   * happened to agree. `RunWatchdog.enabled` is half of `watchdogStoodDown`
   * (shared/agent.ts), the predicate the board renders its Resume control on,
   * so the day those two drifted the board would offer a hand resume against
   * a sweeper that was still spawning — exactly the hazard the derived
   * `exhausted` closes on the other half. This is `isAgentAction`'s argument
   * (`shared/agent.ts`) applied to a second vocabulary: a hand-written copy of a
   * decision is the copy that goes stale.
   *
   * `config` is a required parameter — the read is asynchronous now (Mongo), so this
   * method cannot make it — and every caller passes what it read. The sweeper
   * reads the config once per tick and hands the same object to every run it
   * visits; the runs route reads it once per request and `annotate()` derives
   * `maxAttempts`, `exhausted` and this flag from that one read. Neither can
   * report two halves of one answer from two different reads of a store the
   * Settings route can rewrite between them.
   */
  spawningEnabled(config: WatchdogConfig): boolean {
    return !watchdogEnvOff() && readAgentsConfig().enabled && config.enabled;
  }

  /**
   * The one method `OrchestratorService.runs()` calls per run, and the
   * whole reason this service lives beside it rather than in `agents/`.
   * `undefined` in every case but one — a crashed run, `status === 'running'
   * && !fresh`, exactly `RunWatchdog`'s own doc comment in shared/types.ts —
   * because that is the only state in which a watchdog record MEANS
   * anything:
   *
   * - A `done`/`aborted`/`failed` run has nothing left to watch — the
   *   sweeper will `prune()` its entry (if any) on its very next tick, and
   *   attaching a stale watchdog record to a finished run's payload entry
   *   would tell a viewer "this is still being resumed" about a run that
   *   is not.
   * - A fresh, healthy `running` run was never a watchdog SUBJECT in the
   *   first place — it may be armed-against in the sense that the sweeper
   *   is watching it tick by tick (design §1's "armed" covers fresh runs
   *   too), but nothing has happened to it worth reporting, and a
   *   `RunWatchdog` with every field zeroed would be indistinguishable from
   *   a genuinely crashed-but-untouched run (case below) to any caller that
   *   didn't also re-derive freshness itself — exactly the "make every
   *   caller branch on a default that means nothing" trap `OrchestratorRunsPayload`'s
   *   own comment on this field's optionality already names.
   *
   * For the one case that does return a value, `entry(run.runId)` may
   * itself be `undefined` — a run can go stale before the sweeper's very
   * first tick ever reaches it, or before any task in this repo ships a
   * sweeper at all, which is exactly this task's own situation — so every
   * field the entry would have supplied falls back to its own zero value
   * rather than the whole method returning `undefined` for that case too:
   * a crashed run the sweeper has never touched still needs to read as
   * "watchdog: waiting for next check," not "no watchdog exists," which is
   * a different, wrong claim about a run that unambiguously qualifies.
   */
  annotate(run: OrchestratorRun & { fresh: boolean }, config: WatchdogConfig | null): RunWatchdog | undefined {
    if (!isCrashed(run)) return undefined;
    // `null` is the caller's read of the settings failing (Mongo down, the import not ready): with no config there is no `maxAttempts` to derive `exhausted`
    // from and no honest `enabled`, so the run carries no watchdog strip at all rather than one built from guessed defaults. The runs route still answers 200.
    if (config === null) return undefined;
    const entry = this.entry(run.runId);
    // ONE config (read once per request by the caller), and ONE reading of `attempts`, for all three
    // fields derived from them. `exhausted` is computed here rather than read
    // off the entry — the entry has no such field, on purpose (see
    // `WatchdogEntry`'s own comment) — so the boolean this record carries and
    // the two numbers beside it can never describe different moments: a
    // `POST /api/agents/watchdog/config` landing between two reads used to be
    // enough to publish `exhausted: true` next to `attempts: 1, maxAttempts:
    // 3`, a sentence the board renders verbatim and a person then acts on.
    const attempts = entry?.attempts ?? 0;
    // bug-35's pair reads the same single config and the same single reading
    // of its own counter, for the identical reason: `failing` is the sentence
    // the strip renders beside `failures`, so publishing them from two reads
    // would let the board say "resume refused 2× — resume by hand" against a
    // cap the operator had just raised to 4.
    const failures = entry?.consecutiveFailures ?? 0;
    return {
      enabled: this.spawningEnabled(config),
      attempts,
      maxAttempts: config.maxAttempts,
      lastSpawnAt: entry?.lastSpawnAt ?? null,
      lastSessionId: entry?.lastSessionId ?? null,
      lastError: entry?.lastError ?? null,
      exhausted: watchdogExhausted(attempts, config.maxAttempts),
      failures,
      failing: watchdogFailing(failures, config.maxAttempts)
    };
  }

  /** Registered once by the sweeper's own bootstrap (Task 3); nothing else
   *  ever calls this. A plain setter rather than a constructor argument
   *  because the dependency runs the other way — the sweeper depends on
   *  THIS service (to arm through it), so this service cannot also depend
   *  on the sweeper to receive the callback at construction time without
   *  reintroducing the very cycle the class comment above explains this
   *  placement avoids. */
  setArmer(fn: () => void): void {
    this.armer = fn;
  }

  /**
   * The one side effect `OrchestratorController.runs()` performs after
   * building its payload (never inside `OrchestratorService.runs()` itself,
   * which stays a pure read — see that method's own comment). If any run in
   * the payload is `status === 'running'` — fresh or crashed alike, exactly
   * design §1's "armed" — and a sweeper has registered an armer via
   * `setArmer`, that armer runs. This is how a board that has simply been
   * open and polling this endpoint the whole time can arm a sweeper that
   * bootstrapped AFTER that run started: without this call, the sweeper
   * would only ever learn a run exists from its own bootstrap scan or from
   * a spawn IT made — never from a run someone else's terminal started and
   * the board merely happens to be watching.
   *
   * A safe no-op with no armer registered — this task ships no sweeper, so
   * every call this task's own tests make to `observe()` exercises exactly
   * that no-op path, which is deliberately its own pinned case rather than
   * incidental: the day Task 3 lands and calls `setArmer`, this method's
   * behaviour must not need to change to accommodate it.
   */
  observe(payload: OrchestratorRunsPayload): void {
    if (!this.armer) return;
    if (payload.runs.some((run) => run.status === 'running')) this.armer();
  }

  /**
   * Stores the meter half of the usage hold the sweep just read through `UsageHoldService` (#628), so the runs route can show it without asking a dashboard:
   * that route is polled every 5 s by every open board, and `AgentsModule` imports this module, so it could not inject the service that reads the meter anyway.
   * The cost, accepted: with no run `running` the sweep does not run, nothing refreshes this, and the board shows the hold file's answer alone — which is
   * exactly when nothing automatic is waiting on the meter. Kept per account, `null` for a default whose id could not be read; an older reading of an account
   * this sweep did not ask about stays until it is stale, because it is still true.
   */
  setMeterHold(accountId: string | null, meter: MeterHold): void {
    this.meters.set(accountId, meter);
  }

  /**
   * One account's stored meter hold while its reading is within `USAGE_FRESH_MS`, else `null` — a stale reading is no evidence of a full window. `null` asks for
   * no account in particular and gets the latest of all of them.
   */
  meterHold(accountId: string | null, nowMs: number): UsageHold | null {
    const readings = accountId === null ? [...this.meters.values()] : [this.meters.get(accountId)];
    return readings
      .map((m) => (m === undefined || m.fetchedAtMs === null || nowMs - m.fetchedAtMs > USAGE_FRESH_MS ? null : m.hold))
      .reduce(combineHolds, null);
  }

  /** The default the dashboard's account list named, `null` when it named none. A list that could not be read stores nothing: the last answer keeps ageing. */
  setDefaultAccount(id: string | null, atMs: number): void {
    this.defaultRead = { id, atMs };
  }

  /** That default for `USAGE_FRESH_MS`, else `null`: it can be changed on the dashboard at any time, and past that the reader must count every hold. */
  defaultAccount(nowMs: number): string | null {
    if (this.defaultRead === undefined || nowMs - this.defaultRead.atMs > USAGE_FRESH_MS) return null;
    return this.defaultRead.id;
  }

  setHeldRuns(runs: HeldRun[]): void {
    this.heldRuns = [...runs];
  }

  /**
   * The latest hold the last sweep kept a crashed run back for on an account OTHER than `accountId`. The pill's own account may be free while a run started on
   * another one waits, and without this the board would show a crashed run nobody resumes and no reason. The same account's hold is left out: the caller reads
   * that one live, and a person who has just deleted its file must not see it for another sweep.
   */
  heldElsewhere(accountId: string | null, nowMs: number): UsageHold | null {
    return this.heldRuns
      .filter((run) => run.accountId !== accountId && Date.parse(run.hold.until) > nowMs)
      .map((run): UsageHold | null => run.hold)
      .reduce(combineHolds, null);
  }

  /**
   * Assembles `GET /api/agents/watchdog`'s whole response (design §4.2) from
   * this service's own phase/reason/nextTickAt/events plus two values only
   * the caller can supply: `config` (the controller's own fresh
   * `WatchdogConfigRepository.read()` — this service does not re-read it here so
   * a caller building a response from a config it deliberately just patched
   * via `POST /api/agents/watchdog/config` sees THAT value reflected, not a
   * second independent read that could theoretically race it) and
   * `watching` (the live `runId`s currently `running`, which only the
   * caller's own fresh `runs()` read can supply — this service has no
   * standing view of which runs currently exist, only bookkeeping about the
   * ones it has been told about).
   */
  status(config: WatchdogConfig, watching: string[]): WatchdogStatus {
    return {
      phase: this.phase,
      reason: this.reason,
      nextTickAt: this.nextTickAt,
      config,
      watching,
      events: this.events()
    };
  }
}
