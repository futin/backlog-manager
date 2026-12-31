/**
 * Reads that may overlap, of which only the NEWEST may write, and one timer aimed by each answer (#231, #822). The scheduling half of `useTrackers`,
 * `useJira` and `useJiraMentions` — the three hooks that chase a server cache's own clock rather than a fixed interval — lifted out of the three hand
 * copies they each carried (a timer ref, a sequence counter, a clear, an arm and the #758 deadline). `hooks/useNewestReadPoll.ts` is the React shell.
 *
 * Why this is not `lib/coalesced-poll.ts`. That module prevents overlap: a trigger that lands mid-flight folds into one follow-up. These three hooks allow it
 * instead, because what matters is that the screen shows the answer to the LATEST question — a focus refetch, the timer's read and a save's reload can all be
 * out together and settle in any order. An overlap costs `useJira` and `useJiraMentions` a cache read; for `useTrackers` it costs one git call per files
 * project (`tracker.controller.ts`). So every `reload` takes a sequence number, and a read that settles after a newer one started does nothing at all: no
 * answer, no failure, no timer. That counter is the only supersession rule; a superseded read is never aborted.
 *
 * Why the caller computes the delay. Each hook aims its timer at a different clock — the GitHub sweep, the soonest Jira board, the mentions cache — so the
 * delay is the hook's: `onAnswer` hands back how long to wait before asking again, `onFailure` the retry floor, and `null` from either means no timer at
 * all (nothing on the server is moving). Exactly one timer is ever pending: every `reload` and every arm clears the last one first.
 *
 * Why every read has a deadline (#758). The timer is armed only when a read settles, so a read that never did — a dropped Tailnet link, a half-open socket —
 * would stop the poll for good. Each read gets `deadline(timeoutMs)` from `lib/http.ts` (default `POLL_FETCH_TIMEOUT_MS`): the task is handed its signal,
 * and the read is raced against it, so a task that ignores the signal still ends. A read past its deadline lands in `onFailure` like any other failed read
 * and re-arms there. The deadline is cleared once the task settles — after the body, if the task reads the body, since a body that never finishes is the
 * same hang.
 *
 * Why a hidden tab parks the timer — `coalesced-poll.ts`'s rule, for its reason: a tab nobody can see has no screen to keep current. A TIMER that fires
 * while `hidden()` says so starts nothing and parks; `wake()` (the shell calls it on `visibilitychange` back to visible) runs the owed read at once. A
 * `reload` is someone asking right now and always runs, and clears the park. `hidden` is injected so this module stays pure of the DOM.
 *
 * Why `focus()` is not `reload()` (#1026) — `coalesced-poll.ts`'s rule, for its reason: one return to a tab fires `visibilitychange` and window `focus`, so
 * after a parked tick `wake()` and a `reload()` both asked, and the first answer was thrown away. ONE `focus()` joins the read `wake()` started, while that
 * is still the newest one, and it is `reload()` in every other state. The focus that joins spends the join and the next `wake()` forgets it, so a later
 * return asks afresh instead of waiting out a read that hung on a link since restored.
 *
 * `start`/`stop` bound the poll's life — mount and unmount, or `useJiraMentions`' `enabled` edge. While stopped `reload` is a no-op, the timer is cleared,
 * and `stop` retires every read in flight: a late answer neither writes nor re-arms. `supersede(delay)` is for an answer that arrived some other way — a
 * write whose response carries the payload: it retires the reads in flight, so an older GET cannot land over it, and re-aims the timer from that answer.
 *
 * Why `reload` returns a promise (#884). A save whose control must stay shut until the screen shows the new value has to know when that value landed. The
 * promise resolves once a read AT LEAST AS NEW as the one it started has written, answer or failure: a superseded read writes nothing, so its caller waits for
 * the read that replaced it. `stop` and `supersede` resolve it too, since nothing it waited for is coming. It never rejects; a failure is `onFailure`'s to say.
 *
 * Pure of React on purpose: it is tested directly (`test/board/newest-read-poll.test.ts`) with fake timers and tasks the test settles by hand.
 */
import { deadline, POLL_FETCH_TIMEOUT_MS, timeoutError } from './http';

export interface NewestReadPoll {
  /** Ask now: clear the timer and the park, retire every read in flight, and start a new one. A no-op while stopped. Resolves, never rejects, once the
   *  newest read has written its outcome — see "Why `reload` returns a promise" in the header. */
  reload: () => Promise<void>;
  /** Mounted (or enabled): `reload` and timers are allowed. Starts no read itself — the shell asks once, right after. */
  start: () => void;
  /** Unmounted (or disabled): clears the timer and the park, and retires every read in flight. */
  stop: () => void;
  /** The page is visible again: if a timer fired while it was hidden, ask now. Anything else asks nothing, so calling it on every `visibilitychange` is
   *  free. Call it on every one: it also ends the last return's join. */
  wake: () => void;
  /** The window got focus: `reload()`, except that the first focus after a `wake()` that started a read, while that read is the newest and still out, starts
   *  nothing and returns that read's promise — the same return to the tab asked for both (see the header). */
  focus: () => Promise<void>;
  /** An answer that did not come from a read (a write's response) has replaced the data: retire every read in flight and arm `delayMs` (`null`: none). */
  supersede: (delayMs: number | null) => void;
}

export interface NewestReadPollOptions<T> {
  /** The newest read answered. Write the state, and return how long to wait before asking again — `null` for no timer. A throw lands in `onFailure`. */
  onAnswer: (data: T) => number | null;
  /** The newest read failed (or passed its deadline), with what it rejected with. Write the error state, and return the retry delay — `null`: no timer. */
  onFailure: (error: unknown) => number | null;
  /** Whether the page is hidden right now, asked when the timer fires. Absent: never hidden. */
  hidden?: () => boolean;
  /** How long one read may go unanswered before it is aborted and settles as a failure. Absent: `POLL_FETCH_TIMEOUT_MS`; `0`: none. */
  timeoutMs?: number;
}

export function createNewestReadPoll<T>(task: (signal: AbortSignal) => Promise<T>, opts: NewestReadPollOptions<T>): NewestReadPoll {
  const hidden = opts.hidden ?? ((): boolean => false);
  const timeoutMs = opts.timeoutMs ?? POLL_FETCH_TIMEOUT_MS;
  let active = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // A timer that fired while the page was hidden and so asked nothing; `wake` owes it. Cleared by any reload, by supersede and by stop.
  let parked = false;
  // The newest read's sequence number. Bumped by every reload, by supersede and by stop — each of which retires the reads before it.
  let latest = 0;
  // Every `reload` caller still waiting for an outcome. All of them go at once: only the newest read ever writes, so whatever writes answers every caller.
  let waiting: (() => void)[] = [];
  // The promise of the read the latest `wake` started, while that read is the newest and still out, for one `focus` to take. The next `wake` drops it.
  let woken: Promise<void> | null = null;

  const settled = (): void => {
    woken = null;
    const done = waiting;
    waiting = [];
    for (const resolve of done) resolve();
  };

  const clearTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const arm = (ms: number | null): void => {
    clearTimer();
    if (ms === null || !active) return;
    timer = setTimeout(() => {
      timer = null;
      if (!active) return;
      // Nobody can see the answer: owe the read to `wake` instead of asking (see the header).
      if (hidden()) {
        parked = true;
        return;
      }
      void reload();
    }, ms);
  };

  const reload = (): Promise<void> => {
    if (!active) return Promise.resolve();
    clearTimer();
    parked = false;
    woken = null;
    const seq = ++latest;
    const outcome = new Promise<void>((resolve) => waiting.push(resolve));
    const current = (): boolean => active && seq === latest;
    // `timeoutMs` 0 is no deadline: the task still gets a signal, one that never aborts.
    const limit = timeoutMs > 0 ? deadline(timeoutMs) : null;
    const signal = limit?.signal ?? new AbortController().signal;
    let p: Promise<T>;
    try {
      p = task(signal);
    } catch (e) {
      p = Promise.reject(e);
    }
    // Raced against the deadline, so a task that ignores `signal` still ends this read (see the header).
    let gate: Promise<T> = p;
    if (limit !== null) {
      const expired = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason instanceof Error ? signal.reason : timeoutError(timeoutMs)), { once: true });
      });
      gate = Promise.race([p, expired]);
    }
    gate
      .then((data) => {
        limit?.clear();
        if (!current()) return;
        arm(opts.onAnswer(data));
        settled();
      })
      .catch((e: unknown) => {
        limit?.clear();
        if (!current()) return;
        arm(opts.onFailure(e));
        settled();
      });
    return outcome;
  };

  return {
    reload,
    start() {
      active = true;
    },
    stop() {
      active = false;
      clearTimer();
      parked = false;
      latest += 1;
      settled();
    },
    wake() {
      woken = null;
      if (!parked) return;
      parked = false;
      woken = reload();
    },
    focus() {
      const joined = woken;
      woken = null;
      return joined ?? reload();
    },
    supersede(delayMs) {
      latest += 1;
      parked = false;
      arm(delayMs);
      settled();
    }
  };
}
