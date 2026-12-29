/**
 * The board's smallest fetch helpers, in one leaf module: how a refusal's `{ error }` sentence is read, how a GET and a JSON write go out, and the deadlines
 * a GET (#758, #915) and a write (#804, #1026) carry to the end of their bodies. No other client file calls `fetch` (`test/guards/one-home.test.ts`), so no
 * request can go out without one.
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
 * One request, read to the end: what `sendGet` and `sendJson` share, and the only `fetch` in the client. Resolves to what `read` returns for the `Response`,
 * and rejects with whatever `read` throws — so each caller keeps its own reader (`unwrap`, `failureOf`, a status branch), its error sentences and its thrown
 * types — or with `no answer in <n> s` once `limitMs` has passed.
 *
 * - **The deadline covers the body too**: the clock stops when `read` settles. A link that drops halfway through an answer is the same hang as one that drops
 *   before it. That is why this takes the reader instead of handing back a `Response`, and why no function here returns one (`test/guards/one-home.test.ts`):
 *   the writes used to, and a body that never finished kept its control locked until a reload (#1026).
 * - **A caller's `signal` is added to the deadline and never replaces it.** The signals callers bring mostly mean "nobody needs this any more"
 *   (`useFetched`), which says nothing about how long to wait; and a poll's own deadline is never longer than the one here, so the two never disagree.
 * - **The outcome is raced against the abort**, not only passed to `fetch`. Most readers turn a body that does not parse into `null` or refuse it, and an
 *   aborted body is one: without the race a dropped link would read as `malformed response`.
 *
 * An abort frees the browser's connection. It does not tell the server to stop, whose own work on the request runs to its end.
 */
async function send<T>(url: string, init: RequestInit, limitMs: number, read: (res: Response) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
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
  const timer = setTimeout(() => giveUp(timeoutError(limitMs)), limitMs);
  const onAbort = (): void => giveUp(signal?.reason);
  signal?.addEventListener('abort', onAbort);
  try {
    const answer = async (): Promise<T> => read(await fetch(url, { ...init, signal: controller.signal }));
    return await Promise.race([ended, answer()]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * A GET: the one place the board sends one (#915). `send` above is its contract.
 *
 * Every read ends, with an answer or with an error `POLL_FETCH_TIMEOUT_MS` after it went out. 24 of the 41 GETs used to have no deadline, so on a dropped
 * link each left its surface loading until a reload, holding one of the browser's ~6 connections to the origin.
 */
export async function sendGet<T>(url: string, read: (res: Response) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  return send(url, {}, POLL_FETCH_TIMEOUT_MS, read, signal);
}

/**
 * A JSON POST: the one place the board builds a POST's init (#658). `send` above is its contract. The server's `SameOriginPostGuard` refuses any other content
 * type with a 403, so every write the board makes goes out through here — 21 sites once built this init by hand, one typo from a 403.
 *
 * Every write ends within `WRITE_FETCH_TIMEOUT_MS` (#804), its answer's body included (#1026), and it is set here so no caller can forget it: the in-flight
 * guards the board's controls hold (`useAction`, `useSweep`, `useJiraBoardSweeps`) are cleared only when the request settles, so a POST that never answers
 * would lock its control until a reload.
 */
export async function sendJson<T>(url: string, body: unknown, read: (res: Response) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  return send(url, init, WRITE_FETCH_TIMEOUT_MS, read, signal);
}

/**
 * `sendJson` with the body read for you, for a caller with no reader of its own.
 *
 * Resolves `{ ok, status, body }` whatever the status — `body` is `null` when the answer is not JSON — so the caller decides what a refusal means; it
 * rejects only when no whole answer came (the network or `sendJson`'s deadline, not the server).
 */
export async function postJson(url: string, body: unknown): Promise<{ ok: boolean; status: number; body: unknown }> {
  return sendJson(url, body, async (res) => ({ ok: res.ok, status: res.status, body: await res.json().catch(() => null) }));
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
 * How long a write may go unanswered before the board gives up on it (#804): the deadline `sendJson` puts on every POST, up to the end of
 * its answer's body.
 *
 * Why longer than a poll's. One write may do several bounded server steps in a single request — a spawn (10 s), a Jira or GitHub sweep making several
 * outbound calls of 10 s each — and a deadline that fires on a live write turns a slow success into a false failure. A stuck control freed two minutes
 * late costs little by comparison.
 *
 * The abort does NOT undo the write. The server may have applied it, or may still: the control is released, the error reads `no answer in 120 s`, and the
 * next poll shows what actually happened. Nothing is retried, because a second POST could do the thing twice.
 */
export const WRITE_FETCH_TIMEOUT_MS = 120_000;

/**
 * What a control says when its write got no answer: the deadline above, or a dropped connection. It promises neither outcome, because nobody here knows it
 * (#884, #1024); the caller reads again to find out.
 */
export const UNANSWERED_WRITE = 'the server did not answer — the change may or may not be saved';

/**
 * What a control says when its write came back as a failure with no sentence of the API's in it: a proxy's bare 500 while the API restarts, or a body cut off on
 * the way. The status is known and the outcome is not, so it promises neither, as above.
 */
export function doubtfulWrite(status: number): string {
  return `request failed (${status}) — the change may or may not be saved`;
}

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
