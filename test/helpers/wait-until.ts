/**
 * Turn the event loop until `cond` holds — for a request a case started without awaiting it, until it has reached the point the case needs (#753).
 *
 * Bounded by REAL time, never by a count of turns. A turn count holds only while the path being waited on stays synchronous between its awaits; once a Mongo
 * round trip sits in front of it (#749 put one in front of most routes), a loaded CI runner outlasts any fixed count and the case goes red with nothing wrong —
 * CI runs 48379464694 and 48383374132 did exactly that after green local runs. `test/guards/turn-bounded-wait.test.ts` keeps a new turn-counted wait out.
 *
 * The first `turns` waits are `setImmediate`, so an idle machine settles as fast as the old loops did. After them each wait is a 5 ms sleep, until `ms` of
 * real time has passed; then it throws, naming the bound, so a red reads as "never happened" rather than as whatever assertion came next.
 *
 * Both clocks are captured when this module loads, which is before any case can install fake timers (imports are hoisted above every `beforeEach`), so a suite
 * that fakes `setTimeout` and `performance` still gets real sleeps and a real deadline. The sleep count is a second, independent bound: every sleep lasts at
 * least 5 ms of real time, so `ms / 5` of them is never less than `ms` — a suite that fakes `performance` some other way still stops.
 */
const realSetTimeout = setTimeout;
const realNow = performance.now.bind(performance);

const SLEEP_MS = 5;

export async function waitUntil(cond: () => boolean, { ms = 10_000, turns = 500 }: { ms?: number; turns?: number } = {}): Promise<void> {
  const deadline = realNow() + ms;
  const maxSleeps = Math.ceil(ms / SLEEP_MS);
  for (let turn = 0, sleeps = 0; !cond(); turn += 1) {
    if (turn < turns) {
      await new Promise((resolve) => setImmediate(resolve));
      continue;
    }
    if (sleeps >= maxSleeps || realNow() >= deadline) throw new Error(`waitUntil: condition never held within ${ms} ms`);
    sleeps += 1;
    await new Promise((resolve) => realSetTimeout(resolve, SLEEP_MS));
  }
}
