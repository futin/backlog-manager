/**
 * The board's smallest fetch helpers, in one leaf module: how a refusal's `{ error }` sentence is read, how a JSON write goes out, and the deadline a
 * polled GET carries (#758).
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
 * A JSON POST, as the raw `Response`: the one place the board builds a POST's init (#658). The server's `SameOriginPostGuard` refuses any other content
 * type with a 403, so every write the board makes goes out through here — 21 sites once built this init by hand, one typo from a 403.
 *
 * It reads nothing: the caller's own reader takes the `Response` (`unwrap`, `failureOf`, `ticksFrom`, a status branch), so its error sentences, status
 * handling and thrown types stay its own. Rejects only when `fetch` itself rejects (the network, not the server).
 */
export function sendJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

/**
 * `sendJson` with the body read for you, for a caller with no reader of its own.
 *
 * Resolves `{ ok, status, body }` whatever the status — `body` is `null` when the answer is not JSON — so the caller decides what a refusal means; it
 * rejects only when `fetch` itself rejects (the network, not the server).
 */
export async function postJson(url: string, body: unknown): Promise<{ ok: boolean; status: number; body: unknown }> {
  const res = await sendJson(url, body);
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
}

/**
 * How long a polled GET may go unanswered before the board gives up on it (#758): the deadline `lib/coalesced-poll.ts` puts on every flight, and the one
 * `useJira`, `useTrackers` and `useJiraMentions` put on their own reads.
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
