import { boundedWait, numberHeader, transportMessage } from '../../server/src/outbound.util';

/**
 * The request helpers the three outbound clients share (#643). Each client and poller used to keep its own copy, and a fix applied per copy left the copies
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
