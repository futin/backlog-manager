/**
 * The board's smallest fetch helpers, in one leaf module: how a refusal's `{ error }` sentence is read, how a GET and a JSON write go out, and the deadlines
 * a GET (#758, #915) and a write (#804) carry. No other client file calls `fetch` (`test/guards/one-home.test.ts`), so no request can go out without one.
 *
 * Both used to live where they were first needed — `errorOf` and `postJson` were exported from `components/jira/JiraBoardSheet.tsx` and imported by three
 * sibling components, while `failureOf` (lib/jira-api.ts) and `unwrap` (lib/agents.ts) each read the same `{ error }` field by hand, three readers with two
 * different rules for an empty sentence (#376). They live here now, and every reader of a refusal's sentence goes through `errorOf`.
 *
 * Imports nothing — not from `components/`, `hooks/` or another `lib/` file — so any of them can import it without growing an edge.
 */

/**
 * The `error` sentence of a refused write or read, or `fallback` when the body carries none (a proxy's HTML 502, an empty body, a non-object).
 *
 * The sentence must be a NON-EMPTY string. That is the one rule the merge changed: `failureOf` already refused `''`, while the component's copy and
 * `unwrap` accepted it — and an empty sentence renders an empty alert, which tells a person less than the status fallback does.
 */
export function errorOf(body: unknown, fallback: string): string {
  if (typeof body !== 'object' || body === null) return fallback;
  const error = (body as { error?: unknown }).error;
  return typeof error === 'string' && error !== '' ? error : fallback;
}

/**
 * A GET, read to the end: the one place the board sends one (#915). Resolves to what `read` returns for the `Response`, and rejects with whatever `read`
 * throws — so each fetcher keeps its own reader (`unwrap`, `failureOf`, a status branch), its error sentences and its thrown types.
 *
 * Every read ends, with an answer or with an error `POLL_FETCH_TIMEOUT_MS` after it went out. 24 of the 41 GETs used to have no deadline, so on a dropped
 * link each left its surface loading until a reload, holding one of the browser's ~6 connections to the origin.
 *
 * - **The deadline covers the body too**, unlike `sendJson`'s: the clock stops when `read` settles. A link that drops halfway through an answer is the same
 *   hang. That is why this takes the reader instead of handing back a `Response`.
 * - **A caller's `signal` is added to the deadline and never replaces it**, also unlike `sendJson`. The signals callers bring mostly mean "nobody needs this
 *   any more" (`useFetched`), which says nothing about how long to wait; and a poll's own deadline is this same number, so the two never disagree.
 * - **The outcome is raced against the abort**, not only passed to `fetch`. Most readers turn a body that does not parse into `null`, and an aborted body is
 *   one: without the race a dropped link would read as `malformed response`.
 *
 * An abort frees the browser's connection. It does not tell the server to stop, whose own work on the request runs to its end.
 */
export async function sendGet<T>(url: string, read: (res: Response) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw signal.reason;
  const controller = new AbortController();
  let giveUp!: (reason: unknown) => void;
  const ended = new Promise<never>((_, reject) => {
    // Rejected before the abort, so the race settles on this reason and not on whatever the aborted request or its reader makes of it.
    giveUp = (reason) => {
      reject(reason);
      controller.abort(reason);
    };
  });
  const timer = setTimeout(() => giveUp(timeoutError(POLL_FETCH_TIMEOUT_MS)), POLL_FETCH_TIMEOUT_MS);
  const onAbort = (): void => giveUp(signal?.reason);
  signal?.addEventListener('abort', onAbort);
  try {
    const answer = async (): Promise<T> => read(await fetch(url, { signal: controller.signal }));
    return await Promise.race([ended, answer()]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * A JSON POST, as the raw `Response`: the one place the board builds a POST's init (#658). The server's `SameOriginPostGuard` refuses any other content
 * type with a 403, so every write the board makes goes out through here — 21 sites once built this init by hand, one typo from a 403.
 *
 * It reads nothing: the caller's own reader takes the `Response` (`unwrap`, `failureOf`, `ticksFrom`, a status branch), so its error sentences, status
 * handling and thrown types stay its own. Rejects only when `fetch` itself rejects (the network or the deadline below, not the server).
 *
 * Every write carries a deadline, `WRITE_FETCH_TIMEOUT_MS` (#804), set here so no caller can forget it: the in-flight guards the board's controls hold
 * (`useAction`, `useSweep`, `useJiraBoardSweeps`) are cleared only when the request settles, so a POST that never answers would lock its control until a
 * reload. It covers the request up to the response headers and is cleared the moment `fetch` settles; the caller's later body read is not bounded by it.
 * A caller already under a deadline — the PR press, which rides a poll's flight — passes its `signal`, which is then the only one: no second timer.
 */
export async function sendJson(url: string, body: unknown, opts: { signal?: AbortSignal } = {}): Promise<Response> {
  const limit = opts.signal === undefined ? deadline(WRITE_FETCH_TIMEOUT_MS) : null;
  try {
    return await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: opts.signal ?? limit?.signal
    });
  } finally {
    limit?.clear();
  }
}

/**
 * `sendJson` with the body read for you, for a caller with no reader of its own.
 *
 * Resolves `{ ok, status, body }` whatever the status — `body` is `null` when the answer is not JSON — so the caller decides what a refusal means; it
 * rejects only when `fetch` itself rejects (the network or `sendJson`'s deadline, not the server).
 */
export async function postJson(url: string, body: unknown): Promise<{ ok: boolean; status: number; body: unknown }> {
  const res = await sendJson(url, body);
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
}

/**
 * How long a GET may go unanswered before the board gives up on it (#758): the deadline `lib/coalesced-poll.ts` puts on every flight, the one `useJira`,
 * `useTrackers` and `useJiraMentions` put on their own reads, and the one `sendGet` puts on every single request (#915).
 *
 * Why there is a deadline at all. Every board poll is a timer chain re-armed only when the previous request SETTLES (#277), so a request that never settles
 * — a Tailnet phone whose connection dropped silently, a half-open socket, a proxy holding the response — is a chain that never re-arms: the board stops
 * refreshing for good, and every focus or explicit refresh queues behind the hung flight. The deadline aborts the request (releasing one of the browser's
 * ~6 connections to the origin, which several hung polls would otherwise starve) and settles the poll through its existing failure branch, which re-arms.
 *
 * Why 60 s. It must sit well above a slow-but-alive answer — the server bounds its git reads at 10 s, and the 2026-10-15 stall saw `/api/health` take 23 s
 * — because a deadline that fires on a live answer turns a slow board into an erroring one. A hung poll recovering a minute late costs little by comparison.
 */
export const POLL_FETCH_TIMEOUT_MS = 60_000;

/**
 * How long a write may go unanswered before the board gives up on it (#804): the deadline `sendJson` puts on every POST that brings no signal of its own.
 *
 * Why longer than a poll's. One write may do several bounded server steps in a single request — a spawn (10 s), a Jira or GitHub sweep making several
 * outbound calls of 10 s each — and a deadline that fires on a live write turns a slow success into a false failure. A stuck control freed two minutes
 * late costs little by comparison.
 *
 * The abort does NOT undo the write. The server may have applied it, or may still: the control is released, the error reads `no answer in 120 s`, and the
 * next poll shows what actually happened. Nothing is retried, because a second POST could do the thing twice.
 */
export const WRITE_FETCH_TIMEOUT_MS = 120_000;

/** The error a deadline aborts with: named `TimeoutError`, as `AbortSignal.timeout`'s is, so a reader can tell it from any other failure. */
export function timeoutError(ms: number): Error {
  const message = `no answer in ${Math.round(ms / 1000)} s`;
  if (typeof DOMException === 'function') return new DOMException(message, 'TimeoutError');
  const e = new Error(message);
  e.name = 'TimeoutError';
  return e;
}

/** An abort signal that fires `ms` from now, and the `clear` that cancels it — call it as soon as the request settles. */
export interface Deadline {
  signal: AbortSignal;
  clear: () => void;
}

/**
 * A deadline of `ms` for one request: pass `signal` to `fetch`, call `clear` when it settles. Built on `setTimeout` rather than `AbortSignal.timeout` so
 * jest's fake timers drive it — the suites that pin the hung-poll recovery advance fake time, which `AbortSignal.timeout`'s internal clock ignores.
 */
export function deadline(ms: number): Deadline {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(timeoutError(ms)), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}
