/**
 * The request helpers every outbound client and poller shares (#643): `GithubClient`, `JiraClient` and `GitlabClient` read headers and name transport
 * failures through the first two, and the pollers bound their sweep routes through the third.
 *
 * One module because the copies drifted. Each client kept its own byte-identical helpers, and the fixes for them — the negative `retry-after` clamp, undici's
 * `cause` in a transport message, the 20 s bound on a sweep route (#586) — were applied per copy, so the GitHub copies nobody opened kept the old behaviour.
 * A fourth hand copy would reproduce that; one import cannot.
 *
 * #705 finished the job for the request deadline and the unread body: `startDeadline` + `raceDeadline` are the one setTimeout/AbortController race the five
 * outbound clients used to hand-copy (GitHub, Jira, GitLab, the remote board and the dashboards' usage reader), and `releaseBody` is the one way a response
 * whose body nobody will read gives its socket back. Each caller keeps its own error message and name, passed in as `makeError`, because tests and
 * `dashboardError` read them.
 *
 * Pure: no Nest, and no `fetch` of its own. It is a helper the outbound-calling modules (`agents/`, `tracker/`, `jira/`, `gitlab/`) import, not a fifth one.
 */

/**
 * A header as a non-negative finite number, or `null` — an absent, blank, non-numeric, non-finite or negative header all read the same, because all of
 * them mean "this response did not say". Never negative: a `retry-after: -5` would otherwise put the 429 window in the past, and the next tick would hammer
 * the API it was told to leave alone.
 */
export function numberHeader(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * A rejected call's message, with its `cause` appended when it has one. undici rejects every network failure as a bare `TypeError('fetch failed')` and puts
 * the reason — `getaddrinfo ENOTFOUND <host>`, `connect ECONNREFUSED <addr>` — in `cause`, which is the one thing that tells a mistyped site from an outage.
 * Safe to show: the cause is the socket's or the resolver's error, built before any header is written, so it can hold a host but never the credentials.
 */
export function transportMessage(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause: unknown = e.cause;
  if (!(cause instanceof Error)) return e.message;
  const code = (cause as { code?: unknown }).code;
  const reason = cause.message !== '' ? cause.message : typeof code === 'string' ? code : '';
  return reason === '' ? e.message : `${e.message}: ${reason}`;
}

/**
 * Wait for `p`, at most `ms`; answers whether it settled in time. Either settlement counts as finished, so a rejected sweep never rejects the route waiting
 * on it — and past the bound the route answers anyway while the work finishes behind it. The bound's timer is unref'd, so it never holds the process open,
 * and cleared either way, so a sweep that answers in time leaves nothing pending.
 */
export async function boundedWait(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([p.then(() => true as const, () => true as const), bound]);
  } finally {
    clearTimeout(timer);
  }
}

/** A request's deadline, made once and raced as many times as the request has awaits (`startDeadline`). */
export interface Deadline {
  /** Aborts when the bound passes; hand it to `fetch` so a real request releases its socket. */
  readonly signal: AbortSignal;
  /** Rejects with the caller's `makeError()` when the bound passes, never otherwise. Race it through `raceDeadline`. */
  readonly expired: Promise<never>;
  /** Clears the timer; safe to call more than once. Call it in the `finally` that wraps every exit of the request. */
  clear(): void;
}

/**
 * A deadline of `ms` for one outbound request: at the bound the signal aborts FIRST and `expired` then rejects with `makeError()` — the order every hand copy
 * used, so a body read that notices the abort and the race that notices the rejection agree on what happened.
 *
 * Why both, and not just `AbortSignal.timeout`: the deadline is a promise the request is RACED against, so a `fetch` (or a body) that never looks at its signal
 * still ends at the bound; aborting the signal as well is what lets a real `fetch` release its socket. And why a value rather than a wrapper around one call:
 * GitHub's client races ONE deadline twice — the headers, then the body — and reads `signal.aborted` afterwards to tell a mid-body timeout (a transport
 * failure) from any other body failure, so the deadline has to outlive a single race.
 *
 * The timer is NOT unref'd, unlike `boundedWait`'s: a request in flight should keep its deadline, and every hand copy left it ref'd. `expired` never surfaces
 * as an unhandled rejection when nothing races it — a no-op catch hangs off an internal handle, and the original promise is the one returned, so a race on
 * it still sees the rejection.
 */
export function startDeadline(ms: number, makeError: () => Error): Deadline {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(makeError());
    }, ms);
  });
  expired.catch(() => undefined);
  return {
    signal: controller.signal,
    expired,
    clear: () => clearTimeout(timer)
  };
}

/**
 * `p` raced against the deadline: `p`'s value when it settles first, `d`'s error when the bound passes first. A no-op catch goes on `p` first, because when
 * the deadline wins `p` may still reject later (the abort), and that rejection has no reader and must not surface as an unhandled one.
 */
export function raceDeadline<T>(p: Promise<T>, d: Deadline): Promise<T> {
  p.catch(() => undefined);
  return Promise.race([p, d.expired]);
}

/**
 * Give a response's socket back without reading its body (#643): an unread body holds its socket until the collector gets to it. A cancel that fails is
 * swallowed, because every caller is about to return or throw an answer of its own, and the cancel's error must never replace it.
 */
export async function releaseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Nothing to do: the body is being dropped either way.
  }
}
