import { errorOf, POLL_FETCH_TIMEOUT_MS, postJson, sendGet, sendJson, WRITE_FETCH_TIMEOUT_MS } from '../../client/src/lib/http';

// #376 moved these two out of `components/jira/JiraBoardSheet.tsx` and made `errorOf` the one reader of a refusal's sentence, with one rule change: an
// empty `error` string falls through to the fallback, as `failureOf` already did, instead of rendering an empty alert.
describe('errorOf', () => {
  it('reads a non-empty error sentence', () => {
    expect(errorOf({ error: 'refused' }, 'fallback')).toBe('refused');
  });

  it.each([
    ['an empty error string', { error: '' }],
    ['a non-string error', { error: 3 }],
    ['an object without error', {}],
    ['null', null],
    ['a string body', 'text'],
    ['undefined', undefined]
  ])('falls back on %s', (_label, body) => {
    expect(errorOf(body, 'fallback')).toBe('fallback');
  });
});

describe('postJson', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const answer = (status: number, json: () => Promise<unknown>): jest.Mock =>
    (global.fetch = jest.fn().mockResolvedValue({ ok: status < 300, status, json })) as jest.Mock;

  it('sends a JSON POST: method, content type and the stringified body', async () => {
    const f = answer(200, () => Promise.resolve({}));
    await postJson('/api/x', { a: 1 });
    expect(f).toHaveBeenCalledWith('/api/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
      signal: expect.any(AbortSignal)
    });
  });

  it('resolves a refusal with its parsed body rather than rejecting', async () => {
    answer(400, () => Promise.resolve({ error: 'x' }));
    await expect(postJson('/api/x', {})).resolves.toEqual({ ok: false, status: 400, body: { error: 'x' } });
  });

  it('resolves a non-JSON answer with body null', async () => {
    answer(502, () => Promise.reject(new SyntaxError('Unexpected token <')));
    await expect(postJson('/api/x', {})).resolves.toEqual({ ok: false, status: 502, body: null });
  });
});

// #658: the one place a JSON POST's init is built. Unlike `postJson` it hands back the raw `Response`, for the callers whose own reader (`unwrap`,
// `failureOf`, `ticksFrom`, a status branch) consumes it.
describe('sendJson', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('sends one JSON POST and resolves the Response untouched', async () => {
    const res = { ok: true, status: 200, json: jest.fn() };
    const f = (global.fetch = jest.fn().mockResolvedValue(res)) as jest.Mock;
    await expect(sendJson('/api/x', { a: 1 })).resolves.toBe(res);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledWith('/api/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
      signal: expect.any(AbortSignal)
    });
    expect(res.json).not.toHaveBeenCalled();
  });

  it('rejects when fetch rejects', async () => {
    global.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(sendJson('/api/x', {})).rejects.toThrow('Failed to fetch');
  });

  // #804: a write had no deadline, so one that never answered kept whatever in-flight guard it was sent under locked until a reload.
  describe('the write deadline (#804)', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });
    /** Never answers; rejects when its signal aborts, as a real fetch does. */
    const hung = (): jest.Mock =>
      (global.fetch = jest.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          })
      ) as jest.Mock) as jest.Mock;

    it('rejects a write with no answer in WRITE_FETCH_TIMEOUT_MS, and not a moment sooner', async () => {
      expect(WRITE_FETCH_TIMEOUT_MS).toBe(120_000);
      const f = hung();
      const failed = jest.fn();
      void sendJson('/api/x', {}).catch(failed);
      await jest.advanceTimersByTimeAsync(WRITE_FETCH_TIMEOUT_MS - 1);
      expect(failed).not.toHaveBeenCalled();
      expect(f.mock.calls[0][1].signal.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(f.mock.calls[0][1].signal.aborted).toBe(true);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(failed.mock.calls[0][0]).toMatchObject({ name: 'TimeoutError', message: 'no answer in 120 s' });
    });

    it.each([
      ['answers', () => Promise.resolve({ ok: true })],
      ['rejects', () => Promise.reject(new TypeError('Failed to fetch'))]
    ])('clears its timer when fetch %s', async (_label, settle) => {
      const f = (global.fetch = jest.fn(settle) as jest.Mock) as jest.Mock;
      const before = jest.getTimerCount();
      const sent = sendJson('/api/x', {}).catch(() => undefined);
      expect(jest.getTimerCount()).toBe(before + 1);
      await sent;
      expect(jest.getTimerCount()).toBe(before);
      expect(f.mock.calls[0][1].signal.aborted).toBe(false);
    });

    it('uses a caller’s own signal instead, and sets no deadline of its own', async () => {
      const f = hung();
      const own = new AbortController();
      const before = jest.getTimerCount();
      const sent = sendJson('/api/x', {}, { signal: own.signal });
      expect(f.mock.calls[0][1].signal).toBe(own.signal);
      expect(jest.getTimerCount()).toBe(before);
      own.abort(new Error('the caller gave up'));
      await expect(sent).rejects.toThrow('the caller gave up');
    });
  });
});

// #915: 24 GETs had no deadline at all, so on a dropped link each left its surface loading until a reload. The one function every client GET goes through.
describe('sendGet', () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
  });

  const stub = (answer: () => Promise<unknown>): jest.Mock => (global.fetch = jest.fn(answer) as jest.Mock) as jest.Mock;
  const never = (): Promise<never> => new Promise<never>(() => {});
  const text = (res: Response): Promise<string> => res.text();
  const sentSignal = (f: jest.Mock): AbortSignal => f.mock.calls[0][1].signal;
  /** How one GET ended, readable at any moment: neither list has an entry while it is still out. */
  const watch = (sent: Promise<unknown>): { ok: unknown[]; failed: unknown[] } => {
    const seen = { ok: [] as unknown[], failed: [] as unknown[] };
    sent.then(
      (v) => seen.ok.push(v),
      (e) => seen.failed.push(e)
    );
    return seen;
  };

  it('resolves an answer in time to what the reader returned, and leaves no timer', async () => {
    const res = { ok: true, text: () => Promise.resolve('body') };
    const f = stub(() => Promise.resolve(res));
    const read = jest.fn(text);
    await expect(sendGet('/api/x', read)).resolves.toBe('body');
    expect(f).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledWith('/api/x', { signal: expect.any(AbortSignal) });
    expect(read).toHaveBeenCalledWith(res);
    expect(sentSignal(f).aborted).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    ['fetch rejects', () => Promise.reject(new TypeError('Failed to fetch')), text, 'Failed to fetch'],
    [
      'the reader throws',
      () => Promise.resolve({ ok: false }),
      (): string => {
        throw new Error('the server said no');
      },
      'the server said no'
    ]
  ])('rejects with that error when %s, and leaves no timer', async (_label, answer, read, message) => {
    stub(answer);
    await expect(sendGet('/api/x', read)).rejects.toThrow(message);
    expect(jest.getTimerCount()).toBe(0);
  });

  // The stubs ignore the signal on purpose: a read must end by the deadline whatever the network layer does with the abort.
  it.each([
    ['headers that never arrive', never],
    ['a body that never arrives after its headers', () => Promise.resolve({ ok: true, text: never })]
  ])('rejects after POLL_FETCH_TIMEOUT_MS, and not a moment sooner, on %s', async (_label, answer) => {
    expect(POLL_FETCH_TIMEOUT_MS).toBe(60_000);
    const f = stub(answer);
    const seen = watch(sendGet('/api/x', text));
    await jest.advanceTimersByTimeAsync(POLL_FETCH_TIMEOUT_MS - 1);
    expect(seen).toEqual({ ok: [], failed: [] });
    expect(sentSignal(f).aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(seen.failed).toHaveLength(1);
    expect(seen.failed[0]).toMatchObject({ name: 'TimeoutError', message: 'no answer in 60 s' });
    expect(sentSignal(f).aborted).toBe(true);
  });

  // Most readers turn a body that does not parse into `null`, which would otherwise word a dropped link as a malformed answer.
  it('reports the deadline even when the reader swallows the aborted body', async () => {
    stub(() => Promise.resolve({ ok: true, json: never }));
    const read = (res: Response): Promise<unknown> =>
      Promise.race([res.json(), new Promise((_, reject) => setTimeout(() => reject(new Error('aborted')), POLL_FETCH_TIMEOUT_MS))]).catch(() => null);
    const seen = watch(sendGet('/api/x', read));
    await jest.advanceTimersByTimeAsync(POLL_FETCH_TIMEOUT_MS);
    expect(seen.ok).toEqual([]);
    expect(seen.failed[0]).toMatchObject({ name: 'TimeoutError' });
  });

  it('rejects at once with the caller’s reason when the caller aborts first, and leaves no timer', async () => {
    const f = stub(never);
    const own = new AbortController();
    const seen = watch(sendGet('/api/x', text, own.signal));
    await jest.advanceTimersByTimeAsync(1_000);
    expect(seen.failed).toEqual([]);
    const reason = new Error('nobody is reading this any more');
    own.abort(reason);
    await jest.advanceTimersByTimeAsync(0);
    expect(seen.failed).toEqual([reason]);
    expect(sentSignal(f).aborted).toBe(true);
    expect(sentSignal(f).reason).toBe(reason);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps its own deadline beside a caller’s signal that never fires', async () => {
    const f = stub(never);
    const own = new AbortController();
    const seen = watch(sendGet('/api/x', text, own.signal));
    await jest.advanceTimersByTimeAsync(POLL_FETCH_TIMEOUT_MS);
    expect(seen.failed[0]).toMatchObject({ name: 'TimeoutError', message: 'no answer in 60 s' });
    expect(sentSignal(f).aborted).toBe(true);
    expect(own.signal.aborted).toBe(false);
  });

  it('rejects and sends nothing for a signal that is already aborted', async () => {
    const f = stub(() => Promise.resolve({ ok: true, text: () => Promise.resolve('body') }));
    const own = new AbortController();
    const reason = new Error('gone before it was asked');
    own.abort(reason);
    await expect(sendGet('/api/x', text, own.signal)).rejects.toBe(reason);
    expect(f).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    ['answered', () => Promise.resolve({ ok: true, text: () => Promise.resolve('body') })],
    ['failed', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['timed out', never]
  ])('takes its listener off the caller’s signal once the read has %s', async (_label, answer) => {
    stub(answer);
    const own = new AbortController();
    const added = jest.spyOn(own.signal, 'addEventListener');
    const removed = jest.spyOn(own.signal, 'removeEventListener');
    const seen = watch(sendGet('/api/x', text, own.signal));
    await jest.advanceTimersByTimeAsync(POLL_FETCH_TIMEOUT_MS);
    expect(seen.ok.length + seen.failed.length).toBe(1);
    expect(added).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledWith('abort', added.mock.calls[0][1]);
  });
});
