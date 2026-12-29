/**
 * One request at a time, one follow-up at most, and a timer that is only ever armed by an answer (#277). The scheduling half of every board poller that
 * used to be a `setInterval`; `hooks/useCoalescedFetch.ts` is the React shell around it, and `hooks/useTrackers.ts` — which aims its own timer at the
 * server's clock and is the shape this was lifted from — deliberately is not built on it: it, `useJira` and `useJiraMentions` are built on
 * `lib/newest-read-poll.ts` (#822), which lets reads overlap and lets only the newest write.
 *
 * Why a timer chain instead of an interval. A `setInterval` ticks on the wall clock whether or not the last request has come back. While the server was
 * stalled (2026-10-15: a slow bind-mount froze the event loop, `/api/health` took 23 s) that stacked a fresh request on every tick, so the moment the
 * server recovered it had a queue of identical questions to answer, each one a git spawn. Here the next tick is armed when the current request SETTLES,
 * `intervalMs` later — a slow answer slows the poll instead of piling onto it, and at most one timer is ever pending.
 *
 * Why a follow-up instead of a drop. A mount, a window focus or an explicit refresh that lands while a request is in flight must not start a second one —
 * but it must not be swallowed either, because the request already in the air was issued BEFORE whatever the trigger is about (the resume click's spawn,
 * the tab you just came back to) and may answer the old state. So the trigger marks the poller dirty, and when the in-flight request settles exactly ONE
 * follow-up runs at once, however many triggers arrived meanwhile. Every caller that asked during the flight is handed that same follow-up promise, which
 * resolves with an answer that was requested after it asked.
 *
 * The timer re-arms from the LAST request of a chain — the follow-up if there is one — never from the one it queued behind, so a focus storm cannot make
 * the poll tick sooner than `intervalMs` after the answer the screen is actually showing.
 *
 * Why a hidden tab parks the timer. A tab nobody can see has no screen to keep current, and a board left open in a background tab all afternoon would
 * otherwise keep every armed poll ticking — a tracker board's 15 s re-read, a live run's poll — each one a request the server answers for nobody. So when
 * the timer fires while `hidden()` says the page is hidden, it starts nothing and the poller is PARKED: no request and no re-arm, because there is no answer
 * to re-arm from. `wake()` — the shell calls it on `visibilitychange` back to visible — runs the skipped tick at once, so the screen a person returns to
 * is asked about after they returned, and the chain re-arms from that answer as usual. Only the TIMER parks: a mount, a focus or an explicit trigger is
 * someone asking right now and always runs, and any request that starts clears the park, its own settle re-arming the chain. `hidden` is injected rather
 * than read from `document` so this module stays pure of the DOM and its suite runs without one; the default is "never hidden".
 *
 * Why `focus()` is not `trigger()` (#1026). One return to a tab fires two events, `visibilitychange` and window `focus`. When a tick was parked, the first
 * starts the owed read through `wake()`, and a `trigger()` for the second would queue a whole follow-up behind it, though that read was already asked for
 * after the person came back. So ONE `focus()` joins a read `wake()` started, and it is `trigger()` in every other state: a timer's read in the air went out
 * before the return and may answer the old state. The join is spent by the focus that takes it and forgotten by the next `wake()`, because a later return is
 * not the one that read was asked for: the read may be hung on a link that has come back since. An explicit trigger never joins — the Resume click's spawn
 * happened after the wake. The opposite order needs no rule, because the request a focus starts clears the park and leaves `wake()` nothing to do.
 *
 * Why every flight has a deadline (#758). Because the chain re-arms only when a request settles, a request that NEVER settles — a dropped Tailnet link, a
 * half-open socket, a proxy holding the response — would stop the poll for good, and every trigger after it would queue behind the hung flight forever. So
 * each flight gets `deadline(timeoutMs)` from `lib/http.ts` (default `POLL_FETCH_TIMEOUT_MS`): the task is handed its `signal`, and the flight is a race
 * between the task's promise and the deadline. The abort is what releases the connection for a task that hands the signal to its fetcher (its own failure
 * branch then runs, as for any failed read); the race is what guarantees the flight ends even for a task that ignores it. Either way the existing settle
 * path runs, so the timer re-arms and a queued follow-up runs — no new scheduling rule. The race gates the SCHEDULING only: a trigger's caller still gets the
 * task's own promise, so no hook's contract about what its trigger resolves to changes. `stop()` does not abort: a flight in the air still finishes into
 * its owner's guard, as before.
 *
 * Why `supersede()` (#1024). A write's answer is newer than any read that was asked before it, but a read still in the air knows nothing of that and used to
 * write its older value over the saved one. So a hook that also writes calls `supersede()` as it installs the answer, and the task asks `isCurrent()` before it
 * sets state. The flight is not aborted: the abort would land in the task's `catch` and draw an error over a save that worked. It ends as usual, so the timer
 * re-arms, and a follow-up queued behind it is untouched, because that one is asked after the write.
 *
 * Pure of React on purpose: it is tested directly (`test/board/coalesced-poll.test.ts`) with fake timers and a promise the test resolves by hand.
 */
import { deadline, POLL_FETCH_TIMEOUT_MS, timeoutError } from './http';

export interface CoalescedPoll<T> {
  /**
   * Ask now. Idle → starts the task and returns its promise. A request already in flight (or a follow-up already queued) → starts nothing and returns the
   * follow-up's promise, which runs once the flight settles. Never starts two tasks at once.
   */
  trigger: () => Promise<T>;
  /** Set whether the timer chain runs, and how long after each settle it fires. Disarming clears the pending timer at once; an in-flight task finishes. */
  schedule: (armed: boolean, intervalMs: number) => void;
  /** Mounted: timers and follow-ups are allowed. Re-callable — React's dev StrictMode runs start → stop → start on the same instance. */
  start: () => void;
  /** Unmounted: clears the timer and drops the queued follow-up. A task already in flight is left alone; its owner guards the state it would set. */
  stop: () => void;
  /**
   * The page is visible again: if a timer tick was skipped while it was hidden (see the header), run it now. Anything else — nothing skipped, a request
   * already started since, the poll disarmed or unmounted — asks nothing, so calling it on every `visibilitychange` costs nothing. Call it on every one: it
   * also ends the last return's join.
   */
  wake: () => void;
  /**
   * The window got focus: `trigger()`, except that the first focus after a `wake()` that started a read, while that read is in flight, starts and queues
   * nothing and returns that read's promise — the same return to the tab asked for both (see the header).
   */
  focus: () => Promise<T>;
  /** A write's answer has replaced the data: every read started so far reports `isCurrent() === false` from now on, the queued follow-up not (header). */
  supersede: () => void;
}

export interface CoalescedPollOptions {
  /** Whether the page is hidden right now, asked when the timer fires. Absent: never hidden, the behaviour before the park existed. */
  hidden?: () => boolean;
  /** How long one flight may go unanswered before it is aborted and settles as a failure (see the header). Absent: `POLL_FETCH_TIMEOUT_MS`; `0`: none. */
  timeoutMs?: number;
}

/** One read. `isCurrent` is false once a `supersede()` has retired it, and a task whose owner also writes must set no state then. */
export type PollTask<T> = (signal: AbortSignal, isCurrent: () => boolean) => Promise<T>;

export function createCoalescedPoll<T>(task: PollTask<T>, opts: CoalescedPollOptions = {}): CoalescedPoll<T> {
  const hidden = opts.hidden ?? ((): boolean => false);
  const timeoutMs = opts.timeoutMs ?? POLL_FETCH_TIMEOUT_MS;
  let active = false;
  let armed = false;
  let intervalMs = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // A timer tick that fired while the page was hidden and so started nothing; `wake` owes it. Cleared by any request starting, by disarming and by stop.
  let parked = false;
  // The task currently running, and the one follow-up queued behind it. `pending` stays set across the microtask gap between the flight settling and the
  // follow-up starting, so a trigger landing in that gap joins the follow-up instead of starting a third request.
  let flight: Promise<T> | null = null;
  let pending: Promise<T> | null = null;
  // The promise of the flight the latest `wake` started, for one `focus` to take. Cleared by that focus, by the next `wake`, and when the flight settles or
  // another one starts.
  let woken: Promise<T> | null = null;
  // Reads are numbered as they start; `supersede` retires every number handed out so far — a read its deadline already ended included, as it may still answer.
  let started = 0;
  let retired = 0;

  const clearTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  // Idle means nothing running and nothing queued — the only state a timer may be pending in.
  const idle = (): boolean => flight === null && pending === null;

  const arm = (): void => {
    clearTimer();
    if (!active || !armed || intervalMs <= 0) return;
    timer = setTimeout(() => {
      timer = null;
      // Re-checked at fire time: the condition that armed this may have flipped between the settle that set the timer and now.
      if (!active || !armed) return;
      // Nobody can see the answer: owe the tick to `wake` instead of asking (see the header). No re-arm — nothing settled.
      if (hidden()) {
        parked = true;
        return;
      }
      trigger().catch(() => {});
    }, intervalMs);
  };

  const begin = (): Promise<T> => {
    clearTimer();
    parked = false;
    woken = null;
    // `timeoutMs` 0 is no deadline: the task still gets a signal, one that never aborts.
    const limit = timeoutMs > 0 ? deadline(timeoutMs) : null;
    const signal = limit?.signal ?? new AbortController().signal;
    const n = ++started;
    let p: Promise<T>;
    try {
      p = task(signal, () => n > retired);
    } catch (e) {
      p = Promise.reject(e);
    }
    // Ends this flight exactly once, whichever of the task and its deadline settles first; a late second settle must not clear a newer flight.
    let over = false;
    const settled = (): void => {
      if (over) return;
      over = true;
      limit?.clear();
      flight = null;
      woken = null;
      if (pending === null) arm();
    };
    // Registered before anything else can chain on `p`, so it runs first when `p` settles: the flight is over before a follow-up (or a caller) sees it.
    p.then(settled, settled);
    // What the scheduling waits on: the task, or its deadline when that fires first — so a task that ignores `signal` still ends the flight (see the
    // header). Only the scheduling: the caller is handed the task's OWN promise, so the settle a caller sees is always the task's — a hook whose task
    // swallows its own failures (`useGitlab`'s never-rejecting `refresh`, `useAgents`' resolving `reload`) keeps that contract, and a mount or focus
    // trigger that discards its promise never meets an unhandled timeout rejection. A task that hands `signal` to its fetcher settles itself on the abort.
    let gate: Promise<T> = p;
    if (limit !== null) {
      const expired = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason instanceof Error ? signal.reason : timeoutError(timeoutMs)), { once: true });
      });
      gate = Promise.race([p, expired]);
      gate.then(settled, settled);
    }
    flight = gate;
    return p;
  };

  const trigger = (): Promise<T> => {
    if (idle()) return begin();
    if (pending === null) {
      const behind = flight as Promise<T>;
      const next = (): Promise<T> => {
        pending = null;
        // Unmounted while queued: the follow-up is dropped, and its callers get the answer of the flight they queued behind rather than hanging.
        return active ? begin() : behind;
      };
      pending = behind.then(next, next);
    }
    return pending;
  };

  return {
    trigger,
    schedule(nextArmed, nextIntervalMs) {
      armed = nextArmed;
      intervalMs = nextIntervalMs;
      if (!armed) {
        clearTimer();
        parked = false;
      } else if (idle() && !parked) arm();
    },
    start() {
      active = true;
      if (idle() && !parked) arm();
    },
    stop() {
      active = false;
      clearTimer();
      parked = false;
    },
    wake() {
      woken = null;
      if (!parked) return;
      parked = false;
      if (!active || !armed || !idle()) return;
      woken = begin();
      woken.catch(() => {});
    },
    focus() {
      const joined = woken;
      woken = null;
      return joined ?? trigger();
    },
    supersede() {
      retired = started;
    }
  };
}
