import { createLimiter } from '../../client/src/lib/limiter';

/*
  `createLimiter` (#1141): the board sheet's JQL checks go out through one, so a board with six stored queries cannot open six Jira calls at once. Plain
  promises and no clock: a task is held open by hand, and `turn` lets every settle already queued run.
*/

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A task that records its name as it starts and stays out until `end` (or `fail`) is called for it. */
function bench() {
  const started: string[] = [];
  const ends = new Map<string, { resolve: (v: string) => void; reject: (e: Error) => void }>();
  const task = (name: string) => (): Promise<string> => {
    started.push(name);
    return new Promise<string>((resolve, reject) => ends.set(name, { resolve, reject }));
  };
  return {
    started,
    task,
    end: async (name: string): Promise<void> => {
      ends.get(name)?.resolve(name);
      await turn();
    },
    fail: async (name: string): Promise<void> => {
      ends.get(name)?.reject(new Error(`${name} failed`));
      await turn();
    }
  };
}

const never = (): AbortSignal => new AbortController().signal;

describe('createLimiter', () => {
  it('runs at most two of five at once, starts the rest in the order they came, and hands each its own answer', async () => {
    const b = bench();
    const limiter = createLimiter(2);
    const answers = ['a', 'b', 'c', 'd', 'e'].map((n) => limiter.run(b.task(n), { signal: never() }));
    expect(b.started).toEqual(['a', 'b']);

    await b.end('b');
    expect(b.started).toEqual(['a', 'b', 'c']);
    await b.end('a');
    expect(b.started).toEqual(['a', 'b', 'c', 'd']);
    await b.end('c');
    await b.end('d');
    await b.end('e');
    expect(b.started).toEqual(['a', 'b', 'c', 'd', 'e']);
    await expect(Promise.all(answers)).resolves.toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('drops a waiting task whose signal aborts: it never runs, its promise rejects, and the one behind it takes the place', async () => {
    const b = bench();
    const limiter = createLimiter(1);
    const gone = new AbortController();
    void limiter.run(b.task('a'), { signal: never() });
    const dropped = limiter.run(b.task('b'), { signal: gone.signal });
    void limiter.run(b.task('c'), { signal: never() });

    gone.abort();
    await expect(dropped).rejects.toMatchObject({ name: 'AbortError' });
    await b.end('a');
    expect(b.started).toEqual(['a', 'c']);
  });

  it('never runs a task whose signal had already aborted, and spends no place on it', async () => {
    const b = bench();
    const limiter = createLimiter(1);
    await expect(limiter.run(b.task('a'), { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    void limiter.run(b.task('b'), { signal: never() });
    expect(b.started).toEqual(['b']);
  });

  it('keeps the place of a RUNNING task whose signal aborts until that task has settled', async () => {
    const b = bench();
    const limiter = createLimiter(1);
    const gone = new AbortController();
    void limiter.run(b.task('a'), { signal: gone.signal });
    void limiter.run(b.task('b'), { signal: never() });
    gone.abort();
    await turn();
    expect(b.started).toEqual(['a']);
    await b.end('a');
    expect(b.started).toEqual(['a', 'b']);
  });

  it('a task put ahead runs next, before every task that was waiting, and does not jump over the limit', async () => {
    const b = bench();
    const limiter = createLimiter(1);
    void limiter.run(b.task('a'), { signal: never() });
    void limiter.run(b.task('b'), { signal: never() });
    void limiter.run(b.task('c'), { signal: never() });
    void limiter.run(b.task('edited'), { signal: never(), ahead: true });
    expect(b.started).toEqual(['a']);
    await b.end('a');
    expect(b.started).toEqual(['a', 'edited']);
    await b.end('edited');
    expect(b.started).toEqual(['a', 'edited', 'b']);
  });

  it('a task that rejects, or throws before it returns a promise, frees its place', async () => {
    const b = bench();
    const limiter = createLimiter(1);
    const failed = limiter.run(b.task('a'), { signal: never() });
    const threw = limiter.run(
      () => {
        throw new Error('thrown');
      },
      { signal: never() }
    );
    void limiter.run(b.task('c'), { signal: never() });
    const outcomes = Promise.allSettled([failed, threw]);
    await b.fail('a');
    expect((await outcomes).map((o) => (o.status === 'rejected' ? (o.reason as Error).message : 'resolved'))).toEqual(['a failed', 'thrown']);
    await turn();
    expect(b.started).toEqual(['a', 'c']);
  });
});
