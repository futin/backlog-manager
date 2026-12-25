import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { WriteThrough } from '../../server/src/database/write-through';

interface Doc {
  id: string;
  v: number;
  nested?: { a: number; b: number };
}

/** A promise the test settles by hand, to hold a flush in flight. */
function deferred(): { promise: Promise<void>; resolve(): void; reject(e: Error): void } {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(opts: { upsert?: (items: Doc[], timeoutMS?: number) => Promise<void>; remove?: (keys: string[]) => Promise<void> } = {}) {
  const upserts: Doc[][] = [];
  const removes: string[][] = [];
  const wt = new WriteThrough<Doc>({
    key: (d) => d.id,
    upsert: async (items, timeoutMS) => {
      upserts.push(items);
      await opts.upsert?.(items, timeoutMS);
    },
    remove: async (keys) => {
      removes.push(keys);
      await opts.remove?.(keys);
    },
  });
  return { wt, upserts, removes };
}

describe('WriteThrough', () => {
  it('upserts every item of a first sync', async () => {
    const { wt, upserts, removes } = harness();
    wt.sync([{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
    await wt.flush();
    expect(upserts).toEqual([[{ id: 'a', v: 1 }, { id: 'b', v: 1 }]]);
    expect(removes).toEqual([]);
    expect(wt.dirtyCount()).toBe(0);
  });

  it('upserts a changed item and removes a gone key, and sends nothing for an unchanged one', async () => {
    const { wt, upserts, removes } = harness();
    wt.sync([{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
    await wt.flush();
    wt.sync([{ id: 'a', v: 2 }]);
    await wt.flush();
    expect(upserts[1]).toEqual([{ id: 'a', v: 2 }]);
    expect(removes).toEqual([['b']]);
    wt.sync([{ id: 'a', v: 2 }]);
    await wt.flush();
    expect(upserts).toHaveLength(2);
    expect(removes).toHaveLength(1);
  });

  it('does not see a key-order difference as a change', async () => {
    const { wt, upserts } = harness();
    wt.sync([{ id: 'a', v: 1, nested: { a: 1, b: 2 } }]);
    await wt.flush();
    wt.sync([{ nested: { b: 2, a: 1 }, v: 1, id: 'a' }]);
    await wt.flush();
    expect(upserts).toHaveLength(1);
  });

  it('keeps a failed batch dirty, records lastError, and never throws from sync', async () => {
    const { wt } = harness({ upsert: () => Promise.reject(new Error('mongo down')) });
    expect(() => wt.sync([{ id: 'a', v: 1 }])).not.toThrow();
    await expect(wt.flush()).rejects.toThrow('mongo down');
    expect(wt.dirtyCount()).toBe(1);
    const err = wt.lastError();
    expect(err?.message).toBe('mongo down');
    expect(new Date(err!.at).toISOString()).toBe(err!.at);
  });

  it('recovers on the next sync: sends the pending item and clears lastError', async () => {
    let down = true;
    const { wt, upserts } = harness({ upsert: () => (down ? Promise.reject(new Error('mongo down')) : Promise.resolve()) });
    wt.sync([{ id: 'a', v: 1 }]);
    await expect(wt.flush()).rejects.toThrow();
    down = false;
    wt.sync([{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
    await wt.flush();
    expect(upserts[upserts.length - 1]).toEqual([{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
    expect(wt.dirtyCount()).toBe(0);
    expect(wt.lastError()).toBeNull();
  });

  it('sends upserts before removes, and a failed remove leaves no new document missing', async () => {
    const calls: string[] = [];
    let failRemove = true;
    const { wt } = harness({
      upsert: async () => void calls.push('upsert'),
      remove: async () => {
        calls.push('remove');
        if (failRemove) throw new Error('remove failed');
      },
    });
    wt.sync([{ id: 'a', v: 1 }]);
    await wt.flush();
    calls.length = 0;
    wt.sync([{ id: 'b', v: 1 }]);
    await expect(wt.flush()).rejects.toThrow('remove failed');
    expect(calls).toEqual(['upsert', 'remove']);
    failRemove = false;
    await wt.flush();
    expect(wt.dirtyCount()).toBe(0);
  });

  it('a removed key resurfacing after a failed remove is upserted again, since Mongo may have applied the remove', async () => {
    let failRemove = true;
    const store = new Map<string, Doc>();
    const { wt } = harness({
      upsert: async () => undefined,
      remove: async (keys) => {
        if (failRemove) {
          for (const k of keys) store.delete(k);
          throw new Error('timeout after apply');
        }
      },
    });
    const a = { id: 'a', v: 1 };
    wt.sync([a]);
    await wt.flush();
    wt.sync([]);
    await expect(wt.flush()).rejects.toThrow();
    failRemove = false;
    wt.sync([a]);
    expect(wt.dirtyCount()).toBe(1);
  });

  it('removes a key Mongo applied although its upsert reported failure, once memory drops it', async () => {
    const store = new Map<string, Doc>();
    let fail = true;
    const { wt } = harness({
      upsert: async (items) => {
        for (const d of items) store.set(d.id, d);
        if (fail) throw new Error('timeout after apply');
      },
      remove: async (keys) => {
        for (const k of keys) store.delete(k);
      },
    });
    wt.sync([{ id: 'a', v: 1 }]);
    await expect(wt.flush()).rejects.toThrow();
    expect([...store.keys()]).toEqual(['a']);
    fail = false;
    wt.sync([]);
    await wt.flush();
    expect([...store.keys()]).toEqual([]);
    expect(wt.dirtyCount()).toBe(0);
    expect(wt.lastError()).toBeNull();
  });

  it('sends the latest state once more after two syncs during one in-flight flush, never interleaved', async () => {
    const gate = deferred();
    let inFlight = 0;
    let maxInFlight = 0;
    let first = true;
    const { wt, upserts } = harness({
      upsert: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (first) {
          first = false;
          await gate.promise;
        }
        inFlight--;
      },
    });
    wt.sync([{ id: 'a', v: 1 }]);
    await Promise.resolve();
    expect(upserts).toHaveLength(1);
    wt.sync([{ id: 'a', v: 2 }]);
    wt.sync([{ id: 'a', v: 3 }, { id: 'b', v: 1 }]);
    expect(upserts).toHaveLength(1);
    gate.resolve();
    await wt.flush();
    expect(upserts).toEqual([[{ id: 'a', v: 1 }], [{ id: 'a', v: 3 }, { id: 'b', v: 1 }]]);
    expect(maxInFlight).toBe(1);
    expect(wt.dirtyCount()).toBe(0);
  });

  describe('retry timer', () => {
    beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
    afterEach(() => jest.useRealTimers());

    it('retries after 5 s without a sync, and clears lastError on success', async () => {
      let down = true;
      const { wt, upserts } = harness({ upsert: () => (down ? Promise.reject(new Error('down')) : Promise.resolve()) });
      wt.sync([{ id: 'a', v: 1 }]);
      await expect(wt.flush()).rejects.toThrow();
      expect(upserts).toHaveLength(1);
      down = false;
      await jest.advanceTimersByTimeAsync(4_999);
      expect(upserts).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(upserts).toHaveLength(2);
      expect(wt.dirtyCount()).toBe(0);
      expect(wt.lastError()).toBeNull();
    });

    it('arms one unref()d timer, however many failures and syncs', async () => {
      const unref = jest.fn();
      const realSetTimeout = global.setTimeout;
      const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
        const t = realSetTimeout(fn, ms);
        const real = t.unref.bind(t);
        t.unref = (() => {
          unref();
          return real();
        }) as typeof t.unref;
        return t;
      }) as unknown as typeof setTimeout);
      try {
        const { wt } = harness({ upsert: () => Promise.reject(new Error('down')) });
        wt.sync([{ id: 'a', v: 1 }]);
        await expect(wt.flush()).rejects.toThrow();
        expect(unref).toHaveBeenCalledTimes(1);
        // Each failing sync re-arms at most one timer: the retry the sync replaces is cancelled first.
        wt.sync([{ id: 'a', v: 2 }]);
        await expect(wt.flush()).rejects.toThrow();
        wt.sync([{ id: 'a', v: 3 }]);
        await expect(wt.flush()).rejects.toThrow();
        expect(jest.getTimerCount()).toBe(1);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('dispose', () => {
    beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
    afterEach(() => jest.useRealTimers());

    it('clears the pending retry timer, so nothing calls the store after it', async () => {
      const { wt, upserts } = harness({ upsert: () => Promise.reject(new Error('down')) });
      wt.sync([{ id: 'a', v: 1 }]);
      await expect(wt.flush()).rejects.toThrow();
      expect(jest.getTimerCount()).toBe(1);
      wt.dispose();
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(20_000);
      expect(upserts).toHaveLength(1);
    });

    it('makes later syncs send nothing, and a flush then refuses rather than report the unsent item as written', async () => {
      const { wt, upserts } = harness();
      wt.dispose();
      expect(() => wt.sync([{ id: 'a', v: 1 }])).not.toThrow();
      await expect(wt.flush()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      expect(upserts).toEqual([]);
    });

    it('a flush after dispose resolves only while nothing is dirty', async () => {
      const { wt, upserts } = harness();
      wt.sync([{ id: 'a', v: 1 }]);
      await wt.flush();
      wt.dispose();
      await wt.flush();
      // The reply path's shape: a mark set in memory after teardown, then flushed before acting on it. Resolving here would let the caller act on a write
      // that never happened.
      wt.sync([{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
      await expect(wt.flush()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      expect(upserts).toEqual([[{ id: 'a', v: 1 }]]);
    });

    it('a flush after dispose refuses while a failed write is still owed', async () => {
      const { wt } = harness({ upsert: () => Promise.reject(new Error('down')) });
      wt.sync([{ id: 'a', v: 1 }]);
      await expect(wt.flush()).rejects.toThrow('down');
      wt.dispose();
      await expect(wt.flush()).rejects.toBeInstanceOf(DatabaseUnavailableError);
    });

    it('a flight in progress at dispose sends nothing more: a sync recorded after dispose stays unsent, and flush refuses', async () => {
      const gate = deferred();
      const { wt, upserts } = harness({ upsert: () => gate.promise });
      wt.sync([{ id: 'a', v: 1 }]);
      await Promise.resolve();
      wt.dispose();
      wt.sync([{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
      gate.resolve();
      // The running flight must not re-diff and send `b` on a connection the owner is closing.
      await expect(wt.flush()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      expect(upserts).toEqual([[{ id: 'a', v: 1 }]]);
      expect(wt.dirtyCount()).toBe(1);
    });

    it('lets a flight already in progress finish, without re-arming a timer when it fails', async () => {
      const gate = deferred();
      const { wt } = harness({ upsert: () => gate.promise });
      wt.sync([{ id: 'a', v: 1 }]);
      await Promise.resolve();
      wt.dispose();
      gate.reject(new Error('closed'));
      await expect(wt.flush()).rejects.toThrow('closed');
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  it('sync never throws when an item cannot be keyed or serialised; it records lastError, sends nothing, and flush refuses until a good sync', async () => {
    const upserts: unknown[][] = [];
    const wt = new WriteThrough<{ id: string; n?: unknown }>({
      key: (d) => d.id,
      upsert: async (items) => void upserts.push(items),
      remove: async () => undefined,
    });
    const circular: { id: string; n?: unknown } = { id: 'c' };
    circular.n = circular;
    expect(() => wt.sync([{ id: 'a' }, circular])).not.toThrow();
    expect(wt.lastError()?.message).toBeTruthy(); // a cyclic item overflows the replacer; any recorded message will do
    expect(() => wt.sync([{ id: 'b', n: BigInt(1) }])).not.toThrow();
    expect(wt.lastError()?.message).toMatch(/bigint/i);
    // The caller's change was never recorded: a flush before acting (the mention reply's) must not be told it landed, and the clean drain the flush runs
    // must not erase the only evidence.
    await expect(wt.flush()).rejects.toThrow(/bigint/i);
    expect(wt.lastError()?.message).toMatch(/bigint/i);
    expect(upserts).toEqual([]);
    // A later good state replaces the unrecorded one: it is sent, and clears the error.
    wt.sync([{ id: 'a' }]);
    await wt.flush();
    expect(upserts).toEqual([[{ id: 'a' }]]);
    expect(wt.lastError()).toBeNull();
  });

  it('prime records what Mongo already holds, so a first sync of the same items sends nothing and a dropped one is removed', async () => {
    const { wt, upserts, removes } = harness();
    wt.prime([{ id: 'a', v: 1 }, { id: 'b', v: 1 }]);
    expect(wt.dirtyCount()).toBe(0);
    wt.sync([{ id: 'a', v: 1 }]);
    await wt.flush();
    expect(upserts).toEqual([]);
    expect(removes).toEqual([['b']]);
  });
});

describe('WriteThrough sync right after a drain that found nothing', () => {
  // A drain with nothing dirty returns without awaiting, but its flight is cleared a few microtasks later: a sync in the same tick used to see "a flight is running",
  // trust it to re-diff, and be lost — the flight had already made its last diff. Found by the link store's unlink, which syncs an empty pair list and then a pair.
  it('sends a change made in the same tick as a sync that had nothing to send', async () => {
    const { wt, upserts } = harness();
    wt.sync([]);
    wt.sync([{ id: 'a', v: 1 }]);
    await wt.flush();
    expect(upserts).toEqual([[{ id: 'a', v: 1 }]]);
  });
});

describe('WriteThrough overlapping flights', () => {
  // A flight clears `flight` in its own `finally`, a few microtasks after its last diff. A sync landing in that gap starts a SECOND flight, and the first one's
  // `finally` then used to null the second out: `flush` saw no flight and resolved while an item was still dirty. How many microtasks the gap sits after the
  // first batch settles depends on the wrappers around the store call, so the sync is tried at every distance from 0 to 12 and each must come out clean.
  it.each(Array.from({ length: 13 }, (_v, k) => k))('flush waits for the second flight when a sync lands %i microtasks after the first batch settles', async (k) => {
    const gate = deferred();
    let n = 0;
    const { wt, upserts } = harness({
      upsert: async () => {
        n += 1;
        if (n === 1) await gate.promise;
        else await new Promise((r) => setTimeout(r, 20));
      }
    });
    wt.sync([{ id: 'a', v: 1 }]);
    gate.resolve();
    let hop = Promise.resolve();
    for (let i = 0; i < k; i += 1) hop = hop.then(() => undefined);
    void hop.then(() => wt.sync([{ id: 'a', v: 2 }]));
    // Let every microtask run (the first flight's `finally` among them) but not the second batch's 20 ms: `flush` must then find a flight to wait for.
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
    await wt.flush();
    expect(wt.dirtyCount()).toBe(0);
    expect(upserts.at(-1)).toEqual([{ id: 'a', v: 2 }]);
  });
});

describe('WriteThrough.resend (#879)', () => {
  it('sends the whole state again with its own limit, and only its batches carry it', async () => {
    const limits: Array<number | undefined> = [];
    const { wt, upserts } = harness({ upsert: async (_items, timeoutMS) => void limits.push(timeoutMS) });
    const state = [{ id: 'a', v: 1 }, { id: 'b', v: 1 }];
    wt.sync(state);
    await wt.flush();
    await wt.resend(state, 60_000);
    wt.sync([{ id: 'a', v: 2 }, { id: 'b', v: 1 }]);
    await wt.flush();
    expect(upserts).toEqual([state, state, [{ id: 'a', v: 2 }]]);
    expect(limits).toEqual([undefined, 60_000, undefined]);
  });

  it('rejects when the batch fails, keeps every item dirty, and the next live write is back on the ordinary limit', async () => {
    const limits: Array<number | undefined> = [];
    let fail = true;
    const { wt } = harness({
      upsert: async (_items, timeoutMS) => {
        limits.push(timeoutMS);
        if (fail) throw new Error('boom');
      }
    });
    await expect(wt.resend([{ id: 'a', v: 1 }], 60_000)).rejects.toThrow('boom');
    expect(wt.dirtyCount()).toBe(1);
    fail = false;
    await wt.flush();
    expect(limits).toEqual([60_000, undefined]);
    expect(wt.dirtyCount()).toBe(0);
    wt.dispose();
  });

  // Mongo can hold a document memory has dropped even after the loss: it was written to the new, empty volume before the resend, and its remove failed.
  it.each([
    ['nothing is left in memory', []],
    ['other items are left in memory', [{ id: 'b', v: 1 }]]
  ])('sends a remove still owed when %s', async (_what, left: Doc[]) => {
    let fail = true;
    const { wt, upserts, removes } = harness({
      remove: async () => {
        if (fail) throw new Error('boom');
      }
    });
    wt.sync([{ id: 'a', v: 1 }, ...left]);
    await wt.flush();
    wt.sync(left);
    await expect(wt.flush()).rejects.toThrow('boom');
    // The first resend meets the same failure, so it must reject (the repair records nothing) and still owe the remove to the second.
    await expect(wt.resend(left, 60_000)).rejects.toThrow('boom');
    expect(wt.dirtyCount()).toBe(1);
    fail = false;
    await wt.resend(left, 60_000);
    expect(removes).toEqual([['a'], ['a'], ['a']]);
    expect(upserts.slice(1)).toEqual(left.length > 0 ? [left, left] : []);
    expect(wt.dirtyCount()).toBe(0);
  });

  it('sends nothing when memory is empty and no remove is owed', async () => {
    const { wt, upserts, removes } = harness();
    wt.sync([{ id: 'a', v: 1 }]);
    await wt.flush();
    wt.sync([]);
    await wt.flush();
    await wt.resend([], 60_000);
    expect(upserts).toHaveLength(1);
    expect(removes).toEqual([['a']]);
  });

  it('a live change synced while the resend is in flight goes out on the ordinary limit', async () => {
    const limits: Array<number | undefined> = [];
    const gate = deferred();
    const { wt, upserts } = harness({
      upsert: async (_items, timeoutMS) => {
        limits.push(timeoutMS);
        if (limits.length === 1) await gate.promise;
      }
    });
    const done = wt.resend([{ id: 'a', v: 1 }], 60_000);
    wt.sync([{ id: 'a', v: 2 }]);
    gate.resolve();
    await done;
    expect(upserts).toEqual([[{ id: 'a', v: 1 }], [{ id: 'a', v: 2 }]]);
    expect(limits).toEqual([60_000, undefined]);
  });

  it('a resend that begins during a live flight still gives its own batch the longer limit', async () => {
    const limits: Array<number | undefined> = [];
    const gate = deferred();
    const { wt, upserts } = harness({
      upsert: async (_items, timeoutMS) => {
        limits.push(timeoutMS);
        if (limits.length === 1) await gate.promise;
      }
    });
    wt.sync([{ id: 'a', v: 1 }]);
    const done = wt.resend([{ id: 'a', v: 1 }, { id: 'b', v: 1 }], 60_000);
    gate.resolve();
    await done;
    expect(upserts).toEqual([[{ id: 'a', v: 1 }], [{ id: 'b', v: 1 }]]);
    expect(limits).toEqual([undefined, 60_000]);
  });
});
