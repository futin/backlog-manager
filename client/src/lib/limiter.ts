/**
 * At most `max` tasks at once; the rest wait their turn in the order they came (#1141). Pure: no clock, no React, no `fetch`. `JiraBoardSheet` makes one for its
 * JQL checks, each of which is a Jira call, so a sheet with many stored rows still checks every one of them without opening them all together.
 *
 * - A WAITING task whose `signal` aborts is dropped and never runs: its promise rejects with the signal's reason, as an aborted `fetch` does. A RUNNING one is the
 *   task's own to end, since it holds the signal too, and it keeps its place until it has settled: freeing the place at the abort would let one more request out
 *   while the aborted one may still be in the air.
 * - `ahead` puts a task before every one that waits, an earlier `ahead` included: the newest edit is the answer a person is looking for. It never jumps the limit.
 * - A task that rejects, or throws before it returns a promise, frees its place like one that resolves. The caller gets the task's own outcome.
 */
export interface Limiter {
  run: <T>(task: () => Promise<T>, opts: { signal: AbortSignal; ahead?: boolean }) => Promise<T>;
}

export function createLimiter(max: number): Limiter {
  const waiting: (() => void)[] = [];
  let running = 0;

  const next = (): void => {
    while (running < max) {
      const start = waiting.shift();
      if (start === undefined) return;
      start();
    }
  };

  return {
    run<T>(task: () => Promise<T>, { signal, ahead = false }: { signal: AbortSignal; ahead?: boolean }): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const drop = (): void => {
          const at = waiting.indexOf(start);
          if (at !== -1) waiting.splice(at, 1);
          reject(signal.reason);
        };
        const start = (): void => {
          signal.removeEventListener('abort', drop);
          running += 1;
          // In a `then`, so a task that throws before it returns a promise is a rejection like any other. `new Promise` runs it in this same turn, where
          // `Promise.resolve().then(task)` would start it a microtask late.
          new Promise<T>((settle) => settle(task())).then(resolve, reject).finally(() => {
            running -= 1;
            next();
          });
        };
        signal.addEventListener('abort', drop, { once: true });
        if (ahead) waiting.unshift(start);
        else waiting.push(start);
        next();
      });
    }
  };
}
