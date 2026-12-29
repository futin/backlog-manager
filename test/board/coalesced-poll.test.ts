import { createCoalescedPoll } from '../../client/src/lib/coalesced-poll';
import { POLL_FETCH_TIMEOUT_MS } from '../../client/src/lib/http';

/**
 * `createCoalescedPoll` (#277) — the scheduling core of the board's three interval pollers and `useAgents`' refresh, tested on its own with fake timers and
 * tasks the test settles by hand. The hooks' own behaviour (one request pair, focus, unmount, arming conditions) is `test/board/poll-coalescing.test.tsx`; this
 * suite is the part that does not need React: which calls start a task, which fold into the follow-up, and when the timer may exist.
 */

interface Task {
  calls: number;
  /** Settle the Nth task started (0-based). */
  resolve: (n: number, value: string) => void;
  reject: (n: number) => void;
  fn: () => Promise<string>;
}

/** A task whose every run hangs until the test settles it. */
function controlledTask(): Task {
  const settlers: { resolve: (v: string) => void; reject: (e: Error) => void }[] = [];
  const t: Task = {
    calls: 0,
    resolve: (n, value) => settlers[n].resolve(value),
    reject: (n) => settlers[n].reject(new Error('boom')),
    fn: () => {
      t.calls += 1;
      return new Promise<string>((resolve, reject) => settlers.push({ resolve, reject }));
    }
  };
  return t;
}

/** Lets every already-queued promise reaction run, with no fake time passing. */
async function settle(): Promise<void> {
  await jest.advanceTimersByTimeAsync(0);
}

describe('createCoalescedPoll', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('starts the task on an idle trigger and hands back its own promise', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();

    const answer = poll.trigger();
    expect(t.calls).toBe(1);
    t.resolve(0, 'a');
    await expect(answer).resolves.toBe('a');
  });

  it('starts nothing for triggers during a flight, and runs exactly one follow-up when it settles', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();

    const first = poll.trigger();
    const second = poll.trigger();
    const third = poll.trigger();
    expect(t.calls).toBe(1);
    // Every caller that asked during the flight shares the one follow-up.
    expect(third).toBe(second);

    t.resolve(0, 'old');
    await expect(first).resolves.toBe('old');
    await settle();
    expect(t.calls).toBe(2);

    t.resolve(1, 'new');
    await expect(second).resolves.toBe('new');
    await settle();
    expect(t.calls).toBe(2);
  });

  it('lets a trigger that lands in the gap between the settle and the follow-up join that follow-up', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();

    poll.trigger();
    const queued = poll.trigger();
    t.resolve(0, 'a');
    // Same microtask turn as the settle: the follow-up has not started yet.
    const late = poll.trigger();
    expect(late).toBe(queued);
    await settle();
    expect(t.calls).toBe(2);
  });

  it('arms the timer when the answer settles, not before, and re-arms from the follow-up rather than the request it queued behind', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();
    poll.schedule(true, 1_000);

    poll.trigger();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(t.calls).toBe(1);

    poll.trigger();
    t.resolve(0, 'a');
    await settle();
    // The follow-up is out; the timer must not exist yet, whatever time passes.
    expect(t.calls).toBe(2);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(t.calls).toBe(2);

    t.resolve(1, 'b');
    await settle();
    await jest.advanceTimersByTimeAsync(999);
    expect(t.calls).toBe(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.calls).toBe(3);
  });

  it('does not tick while a tick is still unanswered, however long it takes', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();
    poll.schedule(true, 1_000);

    poll.trigger();
    t.resolve(0, 'a');
    await settle();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(t.calls).toBe(2);

    await jest.advanceTimersByTimeAsync(30_000);
    expect(t.calls).toBe(2);
  });

  it('arms from a schedule() that arrives while idle, and waits for the settle when one arrives mid-flight', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();

    poll.trigger();
    poll.schedule(true, 1_000);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(t.calls).toBe(1);

    t.resolve(0, 'a');
    await settle();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(t.calls).toBe(2);

    // Idle again after the tick settles; disarm, re-arm, and the timer starts over from that call.
    t.resolve(1, 'b');
    await settle();
    poll.schedule(false, 1_000);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(t.calls).toBe(2);
    poll.schedule(true, 1_000);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(t.calls).toBe(3);
  });

  it('disarming clears the pending timer, and a flight in progress finishes without re-arming', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();
    poll.schedule(true, 1_000);

    poll.trigger();
    t.resolve(0, 'a');
    await settle();
    // The timer is pending now.
    poll.schedule(false, 1_000);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(t.calls).toBe(1);

    poll.schedule(true, 1_000);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(t.calls).toBe(2);
    poll.schedule(false, 1_000);
    t.resolve(1, 'b');
    await settle();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(t.calls).toBe(2);
  });

  it('stop() clears the timer and drops the queued follow-up, and its callers still get the flight’s answer', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();
    poll.schedule(true, 1_000);

    poll.trigger();
    const queued = poll.trigger();
    poll.stop();
    t.resolve(0, 'a');
    await expect(queued).resolves.toBe('a');
    await jest.advanceTimersByTimeAsync(60_000);
    expect(t.calls).toBe(1);
  });

  it('survives stop() → start() on the same instance (StrictMode’s dev remount)', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();
    poll.schedule(true, 1_000);
    poll.stop();
    poll.start();

    poll.trigger();
    t.resolve(0, 'a');
    await settle();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(t.calls).toBe(2);
  });

  it('a rejected task settles the flight like an answer: the timer re-arms and the next trigger starts a new request', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();
    poll.schedule(true, 1_000);

    const failed = poll.trigger();
    t.reject(0);
    await expect(failed).rejects.toThrow('boom');
    await jest.advanceTimersByTimeAsync(1_000);
    expect(t.calls).toBe(2);

    t.resolve(1, 'ok');
    await settle();
    const again = poll.trigger();
    expect(t.calls).toBe(3);
    t.resolve(2, 'fine');
    await expect(again).resolves.toBe('fine');
  });

  it('a task that throws synchronously is a rejected flight, not a wedged poller', async () => {
    let calls = 0;
    const poll = createCoalescedPoll<string>(() => {
      calls += 1;
      if (calls === 1) throw new Error('sync');
      return Promise.resolve('ok');
    });
    poll.start();

    await expect(poll.trigger()).rejects.toThrow('sync');
    await expect(poll.trigger()).resolves.toBe('ok');
  });

  it('never arms with a non-positive interval', async () => {
    const t = controlledTask();
    const poll = createCoalescedPoll(t.fn);
    poll.start();
    poll.schedule(true, 0);

    poll.trigger();
    t.resolve(0, 'a');
    await settle();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(t.calls).toBe(1);
  });

  describe('a hidden page parks the timer', () => {
    /** A poller with one settled answer behind it and its timer armed at 1 s, plus the switch the test flips for "the page is hidden". */
    async function armedPoll(): Promise<{ t: Task; poll: ReturnType<typeof createCoalescedPoll<string>>; page: { hidden: boolean } }> {
      const t = controlledTask();
      const page = { hidden: false };
      const poll = createCoalescedPoll(t.fn, { hidden: () => page.hidden });
      poll.start();
      poll.schedule(true, 1_000);
      poll.trigger();
      t.resolve(0, 'a');
      await settle();
      return { t, poll, page };
    }

    it('starts nothing when the timer fires while hidden, and never re-arms on its own', async () => {
      const { t, page } = await armedPoll();
      page.hidden = true;

      await jest.advanceTimersByTimeAsync(1_000);
      expect(t.calls).toBe(1);
      // Visible again, but nothing woke it: a parked poller does not tick by itself.
      page.hidden = false;
      await jest.advanceTimersByTimeAsync(60_000);
      expect(t.calls).toBe(1);
    });

    it('wake() runs the skipped tick at once, and the chain re-arms from that answer', async () => {
      const { t, poll, page } = await armedPoll();
      page.hidden = true;
      await jest.advanceTimersByTimeAsync(1_000);

      page.hidden = false;
      poll.wake();
      expect(t.calls).toBe(2);
      t.resolve(1, 'b');
      await settle();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(t.calls).toBe(3);
    });

    it('wake() with nothing skipped is a no-op', async () => {
      const { t, poll } = await armedPoll();
      poll.wake();
      expect(t.calls).toBe(1);
      // And the timer it found pending is untouched.
      await jest.advanceTimersByTimeAsync(1_000);
      expect(t.calls).toBe(2);
    });

    it('an explicit trigger while parked runs and clears the park, so a later wake() starts nothing more', async () => {
      const { t, poll, page } = await armedPoll();
      page.hidden = true;
      await jest.advanceTimersByTimeAsync(1_000);

      // A focus or a click is someone asking right now — hidden or not, it runs.
      poll.trigger();
      expect(t.calls).toBe(2);
      t.resolve(1, 'b');
      await settle();

      page.hidden = false;
      poll.wake();
      expect(t.calls).toBe(2);
    });

    // #1026: coming back to a tab fires `visibilitychange` and window `focus` for one return, and both used to ask.
    describe('focus() and wake() are one return to the tab', () => {
      async function parkedPoll(): ReturnType<typeof armedPoll> {
        const h = await armedPoll();
        h.page.hidden = true;
        await jest.advanceTimersByTimeAsync(1_000);
        h.page.hidden = false;
        return h;
      }

      it('wake() then focus() is one read, and focus() resolves with its answer', async () => {
        const { t, poll } = await parkedPoll();
        poll.wake();
        const joined = poll.focus();
        expect(t.calls).toBe(2);
        t.resolve(1, 'b');
        await expect(joined).resolves.toBe('b');
        await settle();
        expect(t.calls).toBe(2);
        await jest.advanceTimersByTimeAsync(1_000);
        expect(t.calls).toBe(3);
      });

      it('focus() then wake() is one read', async () => {
        const { t, poll } = await parkedPoll();
        void poll.focus();
        poll.wake();
        expect(t.calls).toBe(2);
        t.resolve(1, 'b');
        await settle();
        expect(t.calls).toBe(2);
      });

      it('an explicit trigger() behind wake()’s read still gets its follow-up', async () => {
        const { t, poll } = await parkedPoll();
        poll.wake();
        void poll.trigger();
        expect(t.calls).toBe(2);
        t.resolve(1, 'b');
        await settle();
        expect(t.calls).toBe(3);
      });

      // A later return is not the return that read was asked for: the read may hang on a link that has come back since.
      it.each([
        ['a second focus()', (poll: { focus: () => unknown }) => void poll.focus(), () => {}],
        ['a return after one that fired no focus', () => {}, (poll: { wake: () => void }) => poll.wake()]
      ])('%s with wake()’s read still out gets a follow-up', async (_label, first, second) => {
        const { t, poll } = await parkedPoll();
        poll.wake();
        first(poll);
        second(poll);
        const asked = poll.focus();
        expect(t.calls).toBe(2);
        t.resolve(1, 'b');
        await settle();
        expect(t.calls).toBe(3);
        t.resolve(2, 'c');
        await expect(asked).resolves.toBe('c');
      });

      it('focus() behind the follow-up of wake()’s read asks again: that read is not the return’s', async () => {
        const { t, poll } = await parkedPoll();
        poll.wake();
        void poll.trigger();
        t.resolve(1, 'b');
        await settle();
        expect(t.calls).toBe(3);
        void poll.focus();
        t.resolve(2, 'c');
        await settle();
        expect(t.calls).toBe(4);
      });

      it('focus() behind a timer’s read gets a follow-up: that read went out before the return', async () => {
        const { t, poll } = await armedPoll();
        await jest.advanceTimersByTimeAsync(1_000);
        expect(t.calls).toBe(2);
        void poll.focus();
        expect(t.calls).toBe(2);
        t.resolve(1, 'b');
        await settle();
        expect(t.calls).toBe(3);
      });

      it.each([
        ['answered', (t: Task) => t.resolve(1, 'b')],
        ['failed', (t: Task) => t.reject(1)]
      ])('focus() after wake()’s read has %s starts a new one', async (_label, end) => {
        const { t, poll } = await parkedPoll();
        poll.wake();
        end(t);
        await settle();
        void poll.focus();
        expect(t.calls).toBe(3);
      });
    });

    it('disarming or stopping drops the owed tick', async () => {
      const { t, poll, page } = await armedPoll();
      page.hidden = true;
      await jest.advanceTimersByTimeAsync(1_000);

      poll.schedule(false, 1_000);
      page.hidden = false;
      poll.wake();
      expect(t.calls).toBe(1);

      const second = await armedPoll();
      second.page.hidden = true;
      await jest.advanceTimersByTimeAsync(1_000);
      second.poll.stop();
      second.page.hidden = false;
      second.poll.wake();
      expect(second.t.calls).toBe(1);
    });
  });

  describe('supersede() (#1024)', () => {
    /** A task like `controlledTask`'s that also keeps the `isCurrent` each run was handed. */
    function watched() {
      const t = controlledTask();
      const current: (() => boolean)[] = [];
      const poll = createCoalescedPoll((_signal, isCurrent) => {
        current.push(isCurrent);
        return t.fn();
      });
      poll.start();
      return { t, current, poll };
    }

    it('a superseded flight reads as not current, and still re-arms the timer when it ends', async () => {
      const { t, current, poll } = watched();
      poll.schedule(true, 1_000);
      void poll.trigger();
      expect(current[0]()).toBe(true);
      poll.supersede();
      expect(current[0]()).toBe(false);

      t.resolve(0, 'old');
      await jest.advanceTimersByTimeAsync(999);
      expect(t.calls).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(t.calls).toBe(2);
      expect(current[1]()).toBe(true);
    });

    it('a follow-up queued behind the superseded flight stays current', async () => {
      const { t, current, poll } = watched();
      void poll.trigger();
      const next = poll.trigger();
      poll.supersede();
      t.resolve(0, 'old');
      await settle();
      expect(current.map((c) => c())).toEqual([false, true]);
      t.resolve(1, 'new');
      await expect(next).resolves.toBe('new');
    });

    it('with nothing in flight it retires nothing that comes later', () => {
      const { current, poll } = watched();
      poll.supersede();
      void poll.trigger();
      expect(current[0]()).toBe(true);
    });
  });

  describe('the deadline (#758)', () => {
    /** A task that never settles on its own, records the signal each run was handed, and — like `fetch` — rejects with the abort's reason. */
    function hungTask(honoursSignal: boolean) {
      const signals: AbortSignal[] = [];
      const fn = (signal: AbortSignal): Promise<string> => {
        signals.push(signal);
        return new Promise<string>((_, reject) => {
          if (honoursSignal) signal.addEventListener('abort', () => reject(signal.reason));
        });
      };
      return { signals, fn };
    }

    it('aborts a task that never settles at timeoutMs, rejects its trigger with a TimeoutError, and asks again one interval later', async () => {
      const t = hungTask(true);
      const poll = createCoalescedPoll(t.fn, { timeoutMs: 5_000 });
      poll.start();
      poll.schedule(true, 1_000);
      const answer = poll.trigger();
      const outcome = answer.catch((e: unknown) => e);

      await jest.advanceTimersByTimeAsync(4_999);
      expect(t.signals[0].aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(t.signals[0].aborted).toBe(true);
      expect(await outcome).toMatchObject({ name: 'TimeoutError', message: 'no answer in 5 s' });

      expect(t.signals).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(999);
      expect(t.signals).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(t.signals).toHaveLength(2);
      expect(t.signals[1].aborted).toBe(false);
    });

    it('ends the flight for a task that ignores its signal too — the race, not the task, re-arms the chain', async () => {
      const t = hungTask(false);
      const poll = createCoalescedPoll(t.fn, { timeoutMs: 5_000 });
      poll.start();
      poll.schedule(true, 1_000);
      void poll.trigger();

      await jest.advanceTimersByTimeAsync(5_000 + 999);
      expect(t.signals).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(t.signals).toHaveLength(2);
    });

    it('runs a trigger made during the hung flight as the follow-up right after the deadline, and only once', async () => {
      const t = hungTask(true);
      const poll = createCoalescedPoll(t.fn, { timeoutMs: 5_000 });
      poll.start();
      void poll.trigger().catch(() => {});
      await jest.advanceTimersByTimeAsync(2_000);
      void poll.trigger().catch(() => {});
      void poll.trigger().catch(() => {});
      expect(t.signals).toHaveLength(1);

      await jest.advanceTimersByTimeAsync(3_000);
      expect(t.signals).toHaveLength(2);
      // Unarmed, so nothing else may start — however long the follow-up itself takes short of its own deadline.
      await jest.advanceTimersByTimeAsync(4_999);
      expect(t.signals).toHaveLength(2);
    });

    // The first run is given up on at its deadline, yet its promise is still out; answering later, it must not end the flight that has since replaced it.
    it.each<[string, (t: Task) => void]>([
      ['resolves', (t) => t.resolve(0, 'late')],
      ['rejects', (t) => t.reject(0)]
    ])('ignores a task that %s after its deadline: the newer flight stays the only one until it settles', async (_how, settleLate) => {
      const t = controlledTask();
      const poll = createCoalescedPoll(t.fn, { timeoutMs: 5_000 });
      poll.start();
      // The caller holds the task's own promise, so the late rejection is the caller's to catch.
      void poll.trigger().catch(() => {});
      await jest.advanceTimersByTimeAsync(5_000);
      void poll.trigger();
      expect(t.calls).toBe(2);

      settleLate(t);
      await settle();
      void poll.trigger();
      expect(t.calls).toBe(2);
      // Queued behind the second flight, not dropped: it starts the moment that one settles.
      t.resolve(1, 'b');
      await settle();
      expect(t.calls).toBe(3);
    });

    it('clears the deadline when the task settles first: its signal never aborts and only the re-arm timer is left', async () => {
      const t = controlledTask();
      const seen: AbortSignal[] = [];
      const poll = createCoalescedPoll(
        (signal) => {
          seen.push(signal);
          return t.fn();
        },
        { timeoutMs: 5_000 }
      );
      poll.start();
      poll.schedule(true, 1_000);
      const answer = poll.trigger();
      expect(jest.getTimerCount()).toBe(1);
      t.resolve(0, 'a');
      await expect(answer).resolves.toBe('a');
      await settle();
      expect(jest.getTimerCount()).toBe(1);
      await jest.advanceTimersByTimeAsync(10_000);
      expect(seen[0].aborted).toBe(false);
    });

    it('defaults to POLL_FETCH_TIMEOUT_MS, and timeoutMs 0 puts no deadline on a flight', async () => {
      const def = hungTask(true);
      const withDefault = createCoalescedPoll(def.fn);
      withDefault.start();
      void withDefault.trigger().catch(() => {});
      await jest.advanceTimersByTimeAsync(POLL_FETCH_TIMEOUT_MS - 1);
      expect(def.signals[0].aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(def.signals[0].aborted).toBe(true);

      const none = hungTask(true);
      const without = createCoalescedPoll(none.fn, { timeoutMs: 0 });
      without.start();
      without.schedule(true, 1_000);
      void without.trigger();
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(10 * POLL_FETCH_TIMEOUT_MS);
      expect(none.signals).toHaveLength(1);
      expect(none.signals[0].aborted).toBe(false);
    });
  });
});
