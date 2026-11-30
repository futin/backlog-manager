/**
 * The request helpers every outbound client and poller shares (#643): `GithubClient`, `JiraClient` and `GitlabClient` read headers and name transport
 * failures through the first two, and the pollers bound their sweep routes through the third.
 *
 * One module because the copies drifted. Each client kept its own byte-identical helpers, and the fixes for them — the negative `retry-after` clamp, undici's
 * `cause` in a transport message, the 20 s bound on a sweep route (#586) — were applied per copy, so the GitHub copies nobody opened kept the old behaviour.
 * A fourth hand copy would reproduce that; one import cannot.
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
