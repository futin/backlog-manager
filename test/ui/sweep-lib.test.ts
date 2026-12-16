import { postSweep } from '../../client/src/lib/sweep';

// #778: the four sweep routes answer their 409 and 429 as `SweepRefusal` — `{ error }`, like every other refusal — so `postSweep` reads the sentence through
// `errorOf` alone. These pin the reader: a body still carrying the old `{ message }` would fall to the status fallback.
describe('postSweep', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });
  const answer = (status: number, json: () => Promise<unknown>): void => {
    global.fetch = jest.fn().mockResolvedValue({ ok: status < 300, status, json }) as unknown as typeof fetch;
  };

  it('reads a 409’s `error` sentence, with no wait end', async () => {
    answer(409, () => Promise.resolve({ error: 'GitHub is not being polled' }));
    await expect(postSweep('github')).resolves.toEqual({ ok: false, status: 409, message: 'GitHub is not being polled', retryAt: null });
  });

  it('reads a 429’s `error` sentence and its `retryAt`', async () => {
    answer(429, () => Promise.resolve({ error: 'rate limited', retryAt: '2026-09-18T12:05:00Z' }));
    await expect(postSweep('jira')).resolves.toEqual({ ok: false, status: 429, message: 'rate limited', retryAt: '2026-09-18T12:05:00Z' });
  });

  it('falls back to the status when the body carries no sentence', async () => {
    answer(500, () => Promise.reject(new Error('not json')));
    await expect(postSweep('gitlab')).resolves.toEqual({ ok: false, status: 500, message: 'sweep failed (500)', retryAt: null });
  });

  it('no longer reads the old `{ message }` body', async () => {
    answer(409, () => Promise.resolve({ message: 'GitHub is not being polled' }));
    await expect(postSweep('github')).resolves.toMatchObject({ message: 'sweep failed (409)' });
  });

  // The API down or the connection reset: no answer at all, so there is no status to name. Resolved, never rejected — every caller awaits it with no catch.
  it.each(['github', 'jira', 'gitlab'] as const)('folds a rejected %s fetch into the status-0 `API unreachable` outcome', async (service) => {
    global.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch')) as unknown as typeof fetch;
    await expect(postSweep(service)).resolves.toEqual({ ok: false, status: 0, message: 'API unreachable', retryAt: null });
  });
});
