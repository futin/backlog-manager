/**
 * `AgentsService.stop()`'s queue-sweep budget and the race that enforces it, kept out of `agents.service.ts` because that file exports nothing but the
 * class and its two request types (`test/guards/server-layering.test.ts`).
 */

/**
 * #708 — the wall-clock budget for the WHOLE of `stop()`'s queue sweep, every never-claimed item together.
 *
 * The sweep is sequential and each removal is bounded only by the GitHub client's own per-call deadline (`GITHUB_TIMEOUT_MS`, 10 s), so without this the
 * Stop request — and the `--abort` spawn that actually ends the run, which waits behind it — took (never-claimed items) × (per-call latency): 20 items in a
 * GitHub slowdown held the POST for up to 200 s. The sweep is not load-bearing for correctness (the spawned `--abort` repeats it over
 * `unclaimedQueueItems`, and anything not cleared here is already a warning in `unqueueFailed`), so the request should never wait long on it.
 *
 * Why 5 s: below `GITHUB_TIMEOUT_MS`, so one hung call cannot by itself hold the Stop for its full per-call deadline, and long enough for about ten
 * removals on a healthy API. Exported so a test pins that relationship — from this file, not `agents.service.ts`, whose exports
 * `test/guards/server-layering.test.ts` holds to the class and its two request types.
 */
export const UNQUEUE_BUDGET_MS = 5_000;

/**
 * One removal of the queue sweep raced against what is left of its budget: `'ok'` for a confirmed removal, `'refused'` for a refusal or a throw (the same
 * answer, as before #708), `'timeout'` when the budget ran out first. The timer is cleared whichever side settles first, so none outlives the request; the
 * losing call is left running, not cancelled — `unqueue`'s docblock says why that is safe.
 */
export async function withinBudget(call: Promise<{ ok: boolean }>, ms: number): Promise<'ok' | 'refused' | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  const settled = call.then(
    (outcome) => (outcome.ok ? ('ok' as const) : ('refused' as const)),
    () => 'refused' as const
  );
  try {
    return await Promise.race([settled, expiry]);
  } finally {
    clearTimeout(timer);
  }
}
