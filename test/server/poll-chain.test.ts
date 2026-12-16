import { PollChain } from '../../server/src/poll-chain.util';

/**
 * The chain the tracker, Jira and GitLab pollers share (#822). Each poller's suite drives its own WHEN and HOW LONG; this one pins the five pieces the three
 * used to hand-copy — the single pending link, the joined sweep, the link consumed on entry, the logged-and-recovered throw and the hard stop — so a change
 * to one of them is seen once, here, rather than as three pollers drifting apart (the Jira chain lacked the throw's catch until #712, the GitHub one until
 * this file).
 */

type Held = { promise: Promise<void>; release: () => void; fail: (e: Error) => void };

function held(): Held {
  let release!: () => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { promise, release, fail };
}

let warn: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  warn.mockRestore();
});

describe('PollChain', () => {
  it('joins a sweep in flight rather than starting a second', async () => {
    const sweepOut = held();
    const sweep = jest.fn(() => sweepOut.promise);
    const chain = new PollChain('t', { sweep, recover: jest.fn(), rearm: jest.fn() });
    const first = chain.tick();
    const second = chain.tick();
    expect(second).toBe(first);
    expect(chain.running).toBe(first);
    expect(sweep).toHaveBeenCalledTimes(1);
    sweepOut.release();
    await first;
    expect(chain.running).toBeNull();
  });

  it('keeps at most one link pending, and that link sweeps once its delay has passed', async () => {
    const sweep = jest.fn(async () => undefined);
    const chain = new PollChain('t', { sweep, recover: jest.fn(), rearm: jest.fn() });
    chain.arm(1_000);
    chain.arm(10);
    expect(chain.armed).toBe(true);
    await jest.advanceTimersByTimeAsync(999);
    expect(sweep).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(chain.armed).toBe(false);
  });

  it('consumes the pending link when a sweep starts, so an early sweep leaves no old timer to sweep again', async () => {
    const sweep = jest.fn(async () => undefined);
    const chain = new PollChain('t', { sweep, recover: jest.fn(), rearm: jest.fn() });
    chain.arm(1_000);
    const run = chain.tick();
    expect(chain.armed).toBe(false);
    await run;
    await jest.advanceTimersByTimeAsync(5_000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('logs a thrown sweep as "<name> sweep failed:", resolves, and lets recover make the next link', async () => {
    let calls = 0;
    const chain: PollChain = new PollChain('tracker', {
      sweep: async () => {
        calls += 1;
        if (calls === 1) throw new Error('boom');
      },
      recover: () => chain.arm(500),
      rearm: jest.fn()
    });
    await expect(chain.tick()).resolves.toBeUndefined();
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(['tracker sweep failed: boom']);
    expect(chain.armed).toBe(true);
    await jest.advanceTimersByTimeAsync(500);
    expect(calls).toBe(2);
  });

  it('awaits an async recover before the sweep settles, so a joiner resumes to a chain that is already armed', async () => {
    const read = held();
    const chain: PollChain = new PollChain('gitlab', {
      sweep: () => Promise.reject(new Error('bug')),
      recover: async () => {
        await read.promise;
        chain.arm(60_000);
      },
      rearm: jest.fn()
    });
    const run = chain.tick();
    let settled = false;
    void run.then(() => {
      settled = true;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(chain.running).toBe(run);
    read.release();
    await run;
    expect(chain.armed).toBe(true);
  });

  it('logs a recover that throws too, and still resolves', async () => {
    const chain = new PollChain('jira', {
      sweep: () => Promise.reject(new Error('first')),
      recover: () => {
        throw new Error('second');
      },
      rearm: jest.fn()
    });
    await expect(chain.tick()).resolves.toBeUndefined();
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(['jira sweep failed: first', 'jira sweep failed: second']);
    expect(chain.running).toBeNull();
  });

  describe('an arm signal that lands mid-sweep (noteArm)', () => {
    /** A chain whose sweep waits on `gate` and then makes a successor only when `successor` says so — the "settings read before the save" case. */
    function midSweep(successor: () => boolean) {
      const gate = held();
      const rearm = jest.fn();
      const chain: PollChain = new PollChain('t', {
        sweep: async () => {
          await gate.promise;
          if (successor()) chain.arm(100);
        },
        recover: jest.fn(),
        rearm: () => rearm(chain.running)
      });
      return { chain, gate, rearm };
    }

    it('re-arms once, after the sweep is clear, when the marked sweep left no link', async () => {
      const { chain, gate, rearm } = midSweep(() => false);
      const run = chain.tick();
      chain.noteArm();
      chain.noteArm();
      void chain.tick();
      gate.release();
      await run;
      expect(rearm.mock.calls).toEqual([[null]]);
    });

    it('asks nothing when the marked sweep made its own successor', async () => {
      const { chain, gate, rearm } = midSweep(() => true);
      const run = chain.tick();
      chain.noteArm();
      gate.release();
      await run;
      expect(rearm).not.toHaveBeenCalled();
      expect(chain.armed).toBe(true);
    });

    it('asks nothing for a signal that found no sweep in flight, nor for an unmarked sweep', async () => {
      const { chain, gate, rearm } = midSweep(() => false);
      chain.noteArm();
      const run = chain.tick();
      gate.release();
      await run;
      expect(rearm).not.toHaveBeenCalled();
    });

    it('asks nothing once stopped, and a later sweep starts unmarked', async () => {
      const first = midSweep(() => false);
      const run = first.chain.tick();
      first.chain.noteArm();
      first.chain.stop();
      first.gate.release();
      await run;
      expect(first.rearm).not.toHaveBeenCalled();

      const second = midSweep(() => false);
      const a = second.chain.tick();
      second.chain.noteArm();
      second.gate.release();
      await a;
      expect(second.rearm).toHaveBeenCalledTimes(1);
      const b = second.chain.tick();
      await b;
      expect(second.rearm).toHaveBeenCalledTimes(1);
    });
  });

  it('disarm drops the pending link but not the sweep in flight, which still makes its successor', async () => {
    const sweepOut = held();
    const chain: PollChain = new PollChain('t', {
      sweep: async () => {
        await sweepOut.promise;
        chain.arm(100);
      },
      recover: jest.fn(),
      rearm: jest.fn()
    });
    chain.arm(100);
    chain.disarm();
    expect(chain.armed).toBe(false);
    const run = chain.tick();
    chain.disarm();
    sweepOut.release();
    await run;
    expect(chain.armed).toBe(true);
  });

  it('stop drops the link and refuses every later arm, the one a sweep in flight makes at its end included', async () => {
    const sweepOut = held();
    const sweep = jest.fn(async () => {
      await sweepOut.promise;
      chain.arm(100);
    });
    const chain: PollChain = new PollChain('t', { sweep, recover: jest.fn(), rearm: jest.fn() });
    const run = chain.tick();
    chain.arm(100);
    chain.stop();
    expect(chain.stopped).toBe(true);
    expect(chain.armed).toBe(false);
    sweepOut.release();
    await run;
    chain.arm(100);
    expect(chain.armed).toBe(false);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('unrefs its timer, so a pending link never keeps the process alive', () => {
    jest.useRealTimers();
    const chain = new PollChain('t', { sweep: async () => undefined, recover: jest.fn(), rearm: jest.fn() });
    chain.arm(60_000);
    const timer = (chain as unknown as { timer: NodeJS.Timeout }).timer;
    expect(timer.hasRef()).toBe(false);
    chain.stop();
  });
});
