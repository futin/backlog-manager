import { boundedWait, numberHeader, raceDeadline, releaseBody, startDeadline, transportMessage } from '../../server/src/outbound.util';

/**
 * The request helpers the outbound clients share (#643, #705). Each client and poller used to keep its own copy, and a fix applied per copy left the copies
 * nobody opened on the old behaviour — the GitHub client's `numberHeader` never got the negative clamp, its transport path never got the `cause`. One module
 * now, so these cases are the contract all three read.
 */

afterEach(() => {
  jest.useRealTimers();
});

describe('numberHeader', () => {
  it.each([
    [null, null],
    ['', null],
    ['  ', null],
    ['abc', null],
    ['Infinity', null],
    ['-5', null],
    ['0', 0],
    ['30', 30],
    ['1.5', 1.5]
  ])('%p → %p', (value, expected) => {
    expect(numberHeader(value)).toBe(expected);
  });
});

describe('transportMessage', () => {
  it("appends undici's cause message: a mistyped host reads as one, not as a bare fetch failure", () => {
    const e = new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND x.test'), { code: 'ENOTFOUND' }) });
    expect(transportMessage(e)).toBe('fetch failed: getaddrinfo ENOTFOUND x.test');
  });

  it('falls back to the cause code when its message is empty', () => {
    const e = new TypeError('fetch failed', { cause: Object.assign(new Error(''), { code: 'ECONNREFUSED' }) });
    expect(transportMessage(e)).toBe('fetch failed: ECONNREFUSED');
  });

  it('is the message alone with no cause', () => {
    expect(transportMessage(new TypeError('fetch failed'))).toBe('fetch failed');
  });

  it('stringifies a non-Error', () => {
    expect(transportMessage('boom')).toBe('boom');
  });
});

describe('boundedWait', () => {
  it('is true for a promise that resolves in time, and leaves no timer behind', async () => {
    jest.useFakeTimers();
    await expect(boundedWait(Promise.resolve(1), 1_000)).resolves.toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('is true for a promise that rejects in time — it never rejects itself', async () => {
    jest.useFakeTimers();
    await expect(boundedWait(Promise.reject(new Error('sweep failed')), 1_000)).resolves.toBe(true);
  });

  it('is false once the bound passes for a promise that never settles, and not before', async () => {
    jest.useFakeTimers();
    let answer: boolean | null = null;
    const pending = boundedWait(new Promise<void>(() => undefined), 1_000).then((r) => (answer = r));
    await jest.advanceTimersByTimeAsync(999);
    expect(answer).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    await pending;
    expect(answer).toBe(false);
  });
});

/**
 * #705: the setTimeout/AbortController deadline the five outbound clients used to hand-copy, and the body release beside it. Each client passes its own
 * `makeError`, so these cases pin the race and its bookkeeping; the clients' own suites pin each message.
 */
describe('startDeadline', () => {
  /** Unhandled rejections seen while `run` executes, plus a macrotask turn after it so a late one is caught too. */
  async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
    const seen: unknown[] = [];
    const listener = (reason: unknown): void => {
      seen.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      await run();
      jest.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', listener);
    }
    return seen;
  }

  it('aborts its signal and rejects `expired` with makeError() at the bound, and not before', async () => {
    jest.useFakeTimers();
    const d = startDeadline(1_000, () => new Error('x'));
    let settled: unknown = 'pending';
    d.expired.catch((e: unknown) => (settled = e));
    await jest.advanceTimersByTimeAsync(999);
    expect(d.signal.aborted).toBe(false);
    expect(settled).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);
    expect(d.signal.aborted).toBe(true);
    expect(settled).toBeInstanceOf(Error);
    expect((settled as Error).message).toBe('x');
  });

  it('clear() before the bound leaves the signal alone, never settles, leaves no timer, and is safe to call twice', async () => {
    jest.useFakeTimers();
    const d = startDeadline(1_000, () => new Error('x'));
    let settled = false;
    d.expired.catch(() => (settled = true));
    d.clear();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(d.signal.aborted).toBe(false);
    expect(settled).toBe(false);
    expect(() => d.clear()).not.toThrow();
  });

  it('raises no unhandled rejection when it fires with nobody racing it', async () => {
    const seen = await unhandledDuring(async () => {
      jest.useFakeTimers();
      startDeadline(1_000, () => new Error('nobody listens'));
      await jest.advanceTimersByTimeAsync(1_000);
    });
    expect(seen).toEqual([]);
  });
});

describe('raceDeadline', () => {
  it("resolves with the promise's value when it settles first", async () => {
    jest.useFakeTimers();
    const d = startDeadline(1_000, () => new Error('late'));
    await expect(raceDeadline(Promise.resolve('ok'), d)).resolves.toBe('ok');
    d.clear();
  });

  it("rejects with makeError()'s error when the bound passes first, and the loser's later rejection raises nothing unhandled", async () => {
    const seen: unknown[] = [];
    const listener = (reason: unknown): void => {
      seen.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      jest.useFakeTimers();
      const d = startDeadline(1_000, () => new Error('timed out after 1000 ms'));
      let rejectLoser: (e: Error) => void = () => undefined;
      const loser = new Promise<string>((_, reject) => (rejectLoser = reject));
      const raced = raceDeadline(loser, d);
      const outcome = raced.catch((e: unknown) => e);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(((await outcome) as Error).message).toBe('timed out after 1000 ms');
      // The simulated abort: the request rejects after the deadline already won.
      rejectLoser(new Error('aborted'));
      d.clear();
      jest.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(seen).toEqual([]);
  });

  it("races one deadline twice — GitHub's headers-then-body shape — and both races reject with the same error", async () => {
    jest.useFakeTimers();
    const d = startDeadline(1_000, () => new Error('bound'));
    const first = raceDeadline(new Promise<never>(() => undefined), d).catch((e: unknown) => e);
    const second = raceDeadline(new Promise<never>(() => undefined), d).catch((e: unknown) => e);
    await jest.advanceTimersByTimeAsync(1_000);
    const [a, b] = await Promise.all([first, second]);
    expect((a as Error).message).toBe('bound');
    expect(b).toBe(a);
  });
});

describe('releaseBody', () => {
  it('cancels a body that is there', async () => {
    const cancel = jest.fn(() => Promise.resolve());
    await releaseBody({ body: { cancel } } as unknown as Response);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('resolves for a response with no body', async () => {
    await expect(releaseBody({ body: null } as unknown as Response)).resolves.toBeUndefined();
  });

  it("resolves when the cancel itself rejects — the caller's own answer must never be replaced by it", async () => {
    const cancel = jest.fn(() => Promise.reject(new Error('cancel failed')));
    await expect(releaseBody({ body: { cancel } } as unknown as Response)).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
