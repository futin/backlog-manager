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

function harness(opts: { upsert?: (items: Doc[]) => Promise<void>; remove?: (keys: string[]) => Promise<void> } = {}) {
  const upserts: Doc[][] = [];
  const removes: string[][] = [];
  const wt = new WriteThrough<Doc>({
    key: (d) => d.id,
    upsert: async (items) => {
      upserts.push(items);
      await opts.upsert?.(items);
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
});
