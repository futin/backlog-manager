import { POLL_FETCH_TIMEOUT_MS } from '../../client/src/lib/http';
import { createNewestReadPoll, type NewestReadPollOptions } from '../../client/src/lib/newest-read-poll';

/**
 * `createNewestReadPoll` (#822) — the scheduling core `useTrackers`, `useJira` and `useJiraMentions` share, tested on its own with fake timers and tasks the
 * test settles by hand. The hooks' own behaviour (their delays, guards and state) stays in their suites; this one is the part that needs no React: which
 * read may answer, when the one timer exists, the deadline, the hidden-tab park and `supersede`.
 */

interface Task {
  calls: number;
  signals: AbortSignal[];
  /** Settle the Nth read started (0-based). */
  resolve: (n: number, value: string) => void;
  reject: (n: number) => void;
  fn: (signal: AbortSignal) => Promise<string>;
}

/** A task whose every read hangs until the test settles it — and that ignores its signal, so only the poll's own race can end it. */
function controlledTask(): Task {
  const settlers: { resolve: (v: string) => void; reject: (e: Error) => void }[] = [];
  const t: Task = {
    calls: 0,
    signals: [],
    resolve: (n, value) => settlers[n].resolve(value),
    reject: (n) => settlers[n].reject(new Error('boom')),
    fn: (signal) => {
      t.calls += 1;
      t.signals.push(signal);
      return new Promise<string>((resolve, reject) => settlers.push({ resolve, reject }));
    }
  };
  return t;
}

/** Let every settled promise's handlers run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

interface Harness {
  task: Task;
  answers: string[];
  failures: unknown[];
  hidden: { value: boolean };
  poll: ReturnType<typeof createNewestReadPoll>;
}

/** A started poll whose answers re-ask after `answerDelay` and whose failures after `failureDelay`; no deadline unless `timeoutMs` says so. */
function harness(over: { answerDelay?: number | null; failureDelay?: number | null; timeoutMs?: number; onAnswer?: (d: string) => number | null } = {}): Harness {
  const task = controlledTask();
  const answers: string[] = [];
  const failures: unknown[] = [];
  const hidden = { value: false };
  const opts: NewestReadPollOptions<string> = {
    onAnswer:
      over.onAnswer ??
      ((d) => {
        answers.push(d);
        return over.answerDelay === undefined ? 1_000 : over.answerDelay;
      }),
    onFailure: (e) => {
      failures.push(e);
      return over.failureDelay === undefined ? 5_000 : over.failureDelay;
    },
    hidden: () => hidden.value,
    timeoutMs: over.timeoutMs ?? 0
  };
  const poll = createNewestReadPoll(task.fn, opts);
  poll.start();
  return { task, answers, failures, hidden, poll };
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('createNewestReadPoll', () => {
  it('starts nothing before start() and after stop(): reload is a no-op while stopped', () => {
    const task = controlledTask();
    const poll = createNewestReadPoll(task.fn, { onAnswer: () => 1_000, onFailure: () => 1_000, timeoutMs: 0 });
    poll.reload();
    expect(task.calls).toBe(0);
    poll.start();
    poll.reload();
    expect(task.calls).toBe(1);
    poll.stop();
    poll.reload();
    expect(task.calls).toBe(1);
  });

  it('hands an answer to onAnswer and arms exactly the delay it returns', async () => {
    const h = harness({ answerDelay: 1_000 });
    h.poll.reload();
    h.task.resolve(0, 'a');
    await flush();
    expect(h.answers).toEqual(['a']);
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(999);
    expect(h.task.calls).toBe(1);
    jest.advanceTimersByTime(1);
    expect(h.task.calls).toBe(2);
  });

  it('arms no timer when onAnswer returns null', async () => {
    const h = harness({ answerDelay: null });
    h.poll.reload();
    h.task.resolve(0, 'a');
    await flush();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(3_600_000);
    expect(h.task.calls).toBe(1);
  });

  it('hands a failure to onFailure with what the read rejected with, and arms its delay', async () => {
    const h = harness({ failureDelay: 5_000 });
    h.poll.reload();
    h.task.reject(0);
    await flush();
    expect(h.answers).toEqual([]);
    expect(h.failures).toHaveLength(1);
    expect((h.failures[0] as Error).message).toBe('boom');
    jest.advanceTimersByTime(4_999);
    expect(h.task.calls).toBe(1);
    jest.advanceTimersByTime(1);
    expect(h.task.calls).toBe(2);
  });

  it('turns a throw inside onAnswer into a failure — a guard the hook runs there reads as a failed read', async () => {
    const failures: unknown[] = [];
    const task = controlledTask();
    const poll = createNewestReadPoll(task.fn, {
      onAnswer: () => {
        throw new Error('malformed');
      },
      onFailure: (e) => {
        failures.push(e);
        return 5_000;
      },
      timeoutMs: 0
    });
    poll.start();
    poll.reload();
    task.resolve(0, 'a');
    await flush();
    expect(failures.map((e) => (e as Error).message)).toEqual(['malformed']);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('lets only the newest read answer when two settle in reverse order — the older neither writes nor re-aims', async () => {
    const h = harness({ answerDelay: 1_000 });
    h.poll.reload();
    h.poll.reload();
    expect(h.task.calls).toBe(2);
    h.task.resolve(1, 'new');
    await flush();
    h.task.resolve(0, 'old');
    await flush();
    expect(h.answers).toEqual(['new']);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('lets a superseded read fail without raising anything over a newer answer', async () => {
    const h = harness();
    h.poll.reload();
    h.poll.reload();
    h.task.resolve(1, 'new');
    await flush();
    h.task.reject(0);
    await flush();
    expect(h.answers).toEqual(['new']);
    expect(h.failures).toEqual([]);
  });

  it('keeps one timer: a reload clears the pending one before asking', async () => {
    const h = harness({ answerDelay: 1_000 });
    h.poll.reload();
    h.task.resolve(0, 'a');
    await flush();
    expect(jest.getTimerCount()).toBe(1);
    h.poll.reload();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(10_000);
    expect(h.task.calls).toBe(2);
  });

  it('ends a read with no answer at its deadline, even from a task that ignores the signal, as a failure', async () => {
    const h = harness({ timeoutMs: POLL_FETCH_TIMEOUT_MS, failureDelay: 5_000 });
    h.poll.reload();
    jest.advanceTimersByTime(POLL_FETCH_TIMEOUT_MS - 1);
    await flush();
    expect(h.failures).toEqual([]);
    jest.advanceTimersByTime(1);
    await flush();
    expect(h.task.signals[0].aborted).toBe(true);
    expect(h.failures).toHaveLength(1);
    // The retry is armed from that failure, as from any other.
    jest.advanceTimersByTime(5_000);
    expect(h.task.calls).toBe(2);
  });

  it('clears the deadline once the read answers, so a late abort cannot fail it', async () => {
    const h = harness({ timeoutMs: POLL_FETCH_TIMEOUT_MS, answerDelay: null });
    h.poll.reload();
    h.task.resolve(0, 'a');
    await flush();
    jest.advanceTimersByTime(POLL_FETCH_TIMEOUT_MS * 2);
    await flush();
    expect(h.task.signals[0].aborted).toBe(false);
    expect(h.failures).toEqual([]);
  });

  describe('a hidden tab', () => {
    it('parks a timer that fires while hidden, and wake() runs the owed read at once', async () => {
      const h = harness({ answerDelay: 1_000 });
      h.poll.reload();
      h.task.resolve(0, 'a');
      await flush();
      h.hidden.value = true;
      jest.advanceTimersByTime(60_000);
      expect(h.task.calls).toBe(1);
      expect(jest.getTimerCount()).toBe(0);
      h.hidden.value = false;
      h.poll.wake();
      expect(h.task.calls).toBe(2);
    });

    it('makes wake() a no-op when nothing was parked', async () => {
      const h = harness({ answerDelay: 1_000 });
      h.poll.reload();
      h.task.resolve(0, 'a');
      await flush();
      h.poll.wake();
      expect(h.task.calls).toBe(1);
      expect(jest.getTimerCount()).toBe(1);
    });

    it('never parks a reload — someone asking now — and that reload clears the park', async () => {
      const h = harness({ answerDelay: 1_000 });
      h.poll.reload();
      h.task.resolve(0, 'a');
      await flush();
      h.hidden.value = true;
      jest.advanceTimersByTime(1_000);
      expect(h.task.calls).toBe(1);
      h.poll.reload();
      expect(h.task.calls).toBe(2);
      h.hidden.value = false;
      h.poll.wake();
      expect(h.task.calls).toBe(2);
    });

    // #1026: coming back to a tab fires `visibilitychange` and window `focus` for one return, and the second read used to throw the first one's answer away.
    describe('focus() and wake() are one return to the tab', () => {
      async function parked(): Promise<Harness> {
        const h = harness({ answerDelay: 1_000 });
        void h.poll.reload();
        h.task.resolve(0, 'a');
        await flush();
        h.hidden.value = true;
        jest.advanceTimersByTime(1_000);
        h.hidden.value = false;
        return h;
      }

      it('wake() then focus() is one read, whose answer lands and settles the focus', async () => {
        const h = await parked();
        h.poll.wake();
        const joined = jest.fn();
        void h.poll.focus().then(joined);
        expect(h.task.calls).toBe(2);
        await flush();
        expect(joined).not.toHaveBeenCalled();
        h.task.resolve(1, 'b');
        await flush();
        expect(h.answers).toEqual(['a', 'b']);
        expect(joined).toHaveBeenCalledTimes(1);
      });

      it('focus() then wake() is one read', async () => {
        const h = await parked();
        void h.poll.focus();
        h.poll.wake();
        expect(h.task.calls).toBe(2);
      });

      it('an explicit reload() behind wake()’s read still asks, and a focus() behind that one does too', async () => {
        const h = await parked();
        h.poll.wake();
        void h.poll.reload();
        expect(h.task.calls).toBe(3);
        void h.poll.focus();
        expect(h.task.calls).toBe(4);
      });

      // A later return is not the return that read was asked for: the read may hang on a link that has come back since.
      it.each([
        ['a second focus()', (h: Harness) => void h.poll.focus(), () => {}],
        ['a return after one that fired no focus', () => {}, (h: Harness) => h.poll.wake()]
      ])('%s with wake()’s read still out asks again, and that answer lands', async (_label, first, second) => {
        const h = await parked();
        h.poll.wake();
        first(h);
        second(h);
        expect(h.task.calls).toBe(2);
        void h.poll.focus();
        expect(h.task.calls).toBe(3);
        h.task.resolve(2, 'c');
        await flush();
        expect(h.answers).toEqual(['a', 'c']);
      });

      it('focus() behind a timer’s read asks: that read went out before the return', async () => {
        const h = harness({ answerDelay: 1_000 });
        void h.poll.reload();
        h.task.resolve(0, 'a');
        await flush();
        jest.advanceTimersByTime(1_000);
        expect(h.task.calls).toBe(2);
        void h.poll.focus();
        expect(h.task.calls).toBe(3);
      });

      it.each([
        ['answered', (h: Harness) => h.task.resolve(1, 'b')],
        ['failed', (h: Harness) => h.task.reject(1)],
        ['been retired by supersede()', (h: Harness) => h.poll.supersede(null)]
      ])('focus() after wake()’s read has %s starts a new one', async (_label, end) => {
        const h = await parked();
        h.poll.wake();
        end(h);
        await flush();
        void h.poll.focus();
        expect(h.task.calls).toBe(3);
      });
    });

    it('owes nothing after stop(): a wake on an unmounted poll asks nothing', async () => {
      const h = harness({ answerDelay: 1_000 });
      h.poll.reload();
      h.task.resolve(0, 'a');
      await flush();
      h.hidden.value = true;
      jest.advanceTimersByTime(1_000);
      h.poll.stop();
      h.hidden.value = false;
      h.poll.wake();
      expect(h.task.calls).toBe(1);
    });
  });

  it('stop() retires the read in flight: its late answer neither writes nor arms', async () => {
    const h = harness({ answerDelay: 1_000 });
    h.poll.reload();
    h.poll.stop();
    h.task.resolve(0, 'late');
    await flush();
    expect(h.answers).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps a read from before stop() retired across a restart — the enabled edge going false then true again', async () => {
    const h = harness({ answerDelay: 1_000 });
    h.poll.reload();
    h.poll.stop();
    h.poll.start();
    h.task.resolve(0, 'from before the stop');
    await flush();
    expect(h.answers).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('supersede() retires the reads in flight and arms from the answer it was given', async () => {
    const h = harness({ answerDelay: 1_000 });
    h.poll.reload();
    h.poll.supersede(2_000);
    h.task.resolve(0, 'older GET');
    await flush();
    expect(h.answers).toEqual([]);
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(1_999);
    expect(h.task.calls).toBe(1);
    jest.advanceTimersByTime(1);
    expect(h.task.calls).toBe(2);
  });

  it('supersede() while stopped retires reads but arms nothing — a write answered after the poll was switched off', async () => {
    const h = harness({ answerDelay: 1_000 });
    h.poll.reload();
    h.poll.stop();
    h.poll.supersede(2_000);
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(10_000);
    expect(h.task.calls).toBe(1);
  });

  // #884: a save waits for the read that shows its value.
  describe('the promise reload() returns', () => {
    function watch(p: Promise<void>): { done: boolean } {
      const seen = { done: false };
      void p.then(() => (seen.done = true));
      return seen;
    }

    it('resolves after the answer is written, and after a failure is', async () => {
      const h = harness();
      const first = watch(h.poll.reload());
      await flush();
      expect(first.done).toBe(false);
      h.task.resolve(0, 'a');
      await flush();
      expect(h.answers).toEqual(['a']);
      expect(first.done).toBe(true);
      const second = watch(h.poll.reload());
      h.task.reject(1);
      await flush();
      expect(h.failures).toHaveLength(1);
      expect(second.done).toBe(true);
    });

    it('waits for the newer read when its own is superseded', async () => {
      const h = harness();
      const first = watch(h.poll.reload());
      const second = watch(h.poll.reload());
      h.task.resolve(0, 'old');
      await flush();
      expect(first.done).toBe(false);
      h.task.resolve(1, 'new');
      await flush();
      expect([first.done, second.done]).toEqual([true, true]);
    });

    it('resolves on stop(), on supersede() and while stopped, so no caller waits for ever', async () => {
      const h = harness();
      const superseded = watch(h.poll.reload());
      h.poll.supersede(null);
      // Before `stop()`, which would resolve it too and hide a `supersede` that did not.
      await flush();
      expect(superseded.done).toBe(true);
      const stopped = watch(h.poll.reload());
      h.poll.stop();
      const idle = watch(h.poll.reload());
      await flush();
      expect([superseded.done, stopped.done, idle.done]).toEqual([true, true, true]);
    });
  });
});
