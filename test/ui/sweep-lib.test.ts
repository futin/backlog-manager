import { postSweep, refusalsLine, refusalUntil, type SweepService } from '../../client/src/lib/sweep';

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

// #1142: a card that asks several services says which of them each sentence is about.
describe('refusalsLine', () => {
  const ZONE = 'America/New_York';
  const of = (service: SweepService, status: number, message: string, retryAt: string | null = null) => ({
    service,
    outcome: { ok: false as const, status, message, retryAt }
  });

  it('leads a sentence with its service', () => {
    expect(refusalsLine([of('gitlab', 500, 'sweep failed (500)')], ZONE)).toBe('GitLab: sweep failed (500)');
  });

  it('says equal sentences once, under every name', () => {
    const down = (s: SweepService) => of(s, 0, 'API unreachable');
    expect(refusalsLine([down('github'), down('jira'), down('gitlab')], ZONE)).toBe('GitHub, Jira, GitLab: API unreachable');
    expect(refusalsLine([down('github'), of('jira', 500, 'sweep failed (500)'), down('gitlab')], ZONE)).toBe(
      'GitHub, GitLab: API unreachable · Jira: sweep failed (500)'
    );
  });

  it('gives no second name to a 429 whose sentence has it, and does name one with no clock', () => {
    const wait = of('jira', 429, 'rate limited', '2026-09-18T12:05:00Z');
    expect(refusalsLine([wait, of('gitlab', 502, 'bad gateway')], ZONE)).toBe('Jira asked to wait until 08:05 · GitLab: bad gateway');
    expect(refusalsLine([of('jira', 429, 'rate limited')], ZONE)).toBe('Jira: rate limited');
  });

  it('is empty for no refusal', () => {
    expect(refusalsLine([], ZONE)).toBe('');
  });
});

// #936: a refusal line leaves by itself only when every wait it names is over, so the rule is about the whole line and not about one service.
describe('refusalUntil', () => {
  const refusal = (status: number, retryAt: string | null) => ({ ok: false as const, status, message: 'x', retryAt });
  const EARLY = '2026-09-18T12:05:00Z';
  const LATE = '2026-09-18T12:20:00Z';

  it('is the one 429’s time, and the latest of several', () => {
    expect(refusalUntil([refusal(429, EARLY)])).toBe(EARLY);
    expect(refusalUntil([refusal(429, LATE), refusal(429, EARLY)])).toBe(LATE);
    expect(refusalUntil([refusal(429, EARLY), refusal(429, LATE)])).toBe(LATE);
  });

  it('is null beside any refusal no clock ends, whatever the order', () => {
    expect(refusalUntil([refusal(429, EARLY), refusal(502, null)])).toBeNull();
    expect(refusalUntil([refusal(502, null), refusal(429, EARLY)])).toBeNull();
    expect(refusalUntil([refusal(429, EARLY), refusal(0, null)])).toBeNull();
    expect(refusalUntil([refusal(503, EARLY)])).toBeNull();
  });

  it('is null for a 429 with no readable time, and for no refusal at all', () => {
    expect(refusalUntil([refusal(429, null)])).toBeNull();
    expect(refusalUntil([refusal(429, 'soon')])).toBeNull();
    expect(refusalUntil([])).toBeNull();
  });
});
