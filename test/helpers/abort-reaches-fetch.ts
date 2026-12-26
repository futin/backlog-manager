/** A `fetch` that never answers until its `signal` aborts — what a request does on a dropped link. */
export function hungFetch(): jest.Mock<Promise<Response>, [string, RequestInit?]> {
  return jest.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })
  );
}

/**
 * Asserts that aborting the signal a caller hands to `read` aborts the request `read` sent to `url`.
 *
 * Not an identity check on the signal, which is what these cases used to be: a GET goes out under `sendGet`'s own signal, which follows the caller's and
 * carries a deadline beside it (#915). And never `toHaveBeenCalledWith(url, { signal })`: jest compares two live signals as equal whoever made them, so that
 * assertion passes for a fetcher that dropped the caller's.
 */
export async function expectAbortReachesFetch(read: (signal: AbortSignal) => Promise<unknown>, url: string): Promise<void> {
  const realFetch = global.fetch;
  const fn = hungFetch();
  global.fetch = fn as unknown as typeof fetch;
  try {
    const own = new AbortController();
    const sent = read(own.signal);
    expect(fn).toHaveBeenCalledTimes(1);
    const [askedUrl, init] = fn.mock.calls[0];
    expect(askedUrl).toBe(url);
    expect(init?.signal?.aborted).toBe(false);
    const reason = new Error('the caller gave up');
    own.abort(reason);
    await expect(sent).rejects.toBe(reason);
    expect(init?.signal?.aborted).toBe(true);
  } finally {
    global.fetch = realFetch;
  }
}
