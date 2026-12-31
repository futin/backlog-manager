import { GithubClient, isRepo, routeOf } from '../../server/src/tracker/github.client';

/**
 * The per-caller request tally (2026-12-10): the hourly REST budget is the token owner's, shared with every `gh` on the machine, and it was spent in four
 * minutes with nothing to say who spent it. The client now counts what IT sent, per route and repo, inside the rate window GitHub reports, so the next
 * burst either shows up here or is proven to be someone else's.
 */

const TOKEN = 'ghp_fake';
const SHA = 'a'.repeat(40);

function fake(opts: { status?: number; remaining?: number; reset?: number; body?: unknown } = {}): typeof fetch {
  return (async () =>
    new Response(opts.status === 304 ? null : JSON.stringify(opts.body ?? []), {
      status: opts.status ?? 200,
      headers: {
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': String(opts.remaining ?? 4000),
        'x-ratelimit-reset': String(opts.reset ?? 1_000)
      }
    })) as unknown as typeof fetch;
}

describe('routeOf', () => {
  it.each([
    ['GET', 'https://api.github.com/repos/futin/x/issues?state=all&per_page=100', 'GET /repos/:repo/issues', 'futin/x'],
    ['GET', 'https://api.github.com/repos/futin/x/issues/comments?since=z', 'GET /repos/:repo/issues/comments', 'futin/x'],
    ['PATCH', 'https://api.github.com/repos/futin/x/issues/comments/991', 'PATCH /repos/:repo/issues/comments/:n', 'futin/x'],
    ['GET', `https://api.github.com/repos/futin/x/commits/${SHA}/status?per_page=100`, 'GET /repos/:repo/commits/:sha/status', 'futin/x'],
    ['DELETE', 'https://api.github.com/repos/futin/x/issues/7/labels/plan-review', 'DELETE /repos/:repo/issues/:n/labels/:name', 'futin/x'],
    ['GET', 'https://api.github.com/repos/futin/x/git/matching-refs/heads/execute/', 'GET /repos/:repo/git/matching-refs/heads/execute', 'futin/x'],
    ['GET', 'https://api.github.com/user', 'GET /user', null],
    ['POST', 'https://api.github.com/graphql', 'POST /graphql', null]
  ])('%s %s → %s on %s', (method, url, route, repo) => {
    expect(routeOf(method, url)).toEqual({ route, repo });
  });
});

/** #887: the shared marker table (`test/guards/source-marker-twin.test.ts`) in the server's own predicate, and the request it exists to stop. */
const REFUSED = ['../user', '../..', 'a/..', './a', 'a/.'];

describe('a repo whose owner or name is only dots', () => {
  it.each(REFUSED)('isRepo refuses %s', (repo) => {
    expect(isRepo(repo)).toBe(false);
  });

  it.each(['x/.github', 'a.b/c..d', 'a/...'])('isRepo accepts %s, which only holds dots', (repo) => {
    expect(isRepo(repo)).toBe(true);
  });

  it.each(REFUSED)('sends no request for %s, on any call that lists or labels', async (repo) => {
    const impl = jest.fn(fake());
    const client = new GithubClient(impl as unknown as typeof fetch);
    const answers = [
      await client.issues(repo, { token: TOKEN }),
      await client.openIssues(repo, { token: TOKEN }),
      await client.repository(repo, { token: TOKEN }),
      await client.comments(repo, { token: TOKEN }),
      await client.labels(repo, { token: TOKEN }),
      await client.executeRefs(repo, { token: TOKEN }),
      await client.createLabel(repo, { name: 'n', color: 'c', description: 'd' }, { token: TOKEN })
    ];
    expect(impl).not.toHaveBeenCalled();
    for (const answer of answers) expect(answer).toMatchObject({ status: 0, data: null, error: expect.stringContaining('not an owner/name repository') });
  });
});

/** `page` is the one call handed a whole URL, and the URL is a response header's: the host is checked before the token goes with it. */
describe('a next page', () => {
  const NEXT = 'https://api.github.com/repositories/1/issues?page=2';

  it('is read with the token when it is on the API host', async () => {
    const impl = jest.fn(fake({ body: [{ number: 1 }] }));
    const answer = await new GithubClient(impl as unknown as typeof fetch).page(NEXT, { token: TOKEN });
    expect(answer).toMatchObject({ status: 200, data: [{ number: 1 }] });
    expect(impl).toHaveBeenCalledTimes(1);
    expect(impl).toHaveBeenCalledWith(NEXT, expect.objectContaining({ headers: expect.objectContaining({ authorization: `Bearer ${TOKEN}` }) }));
  });

  it.each([
    ['another host', 'https://example.com/repos/futin/x/issues?page=2'],
    ['a host that only starts like the API', 'https://api.github.com.example.com/repos/futin/x/issues?page=2'],
    ['the API host as a user name', 'https://api.github.com@example.com/repos/futin/x/issues?page=2'],
    ['the API host without TLS', 'http://api.github.com/repos/futin/x/issues?page=2'],
    ['the API host on another port', 'https://api.github.com:8443/repos/futin/x/issues?page=2'],
    ['a path with no host', '/repos/futin/x/issues?page=2']
  ])('is refused without a request when it names %s', async (_name, url) => {
    const impl = jest.fn(fake());
    const answer = await new GithubClient(impl as unknown as typeof fetch).page(url, { token: TOKEN });
    expect(impl).not.toHaveBeenCalled();
    // A failed read, never an empty last page: a caller that took it for the end of the list would decide on part of it.
    expect(answer).toMatchObject({ status: 0, data: null, next: null, error: expect.stringContaining('not on https://api.github.com') });
  });
});

describe('executeRefs', () => {
  // The trailing slash is the filter: without it GitHub also matches `execute-foo`.
  it('asks for heads/execute/, slash included', async () => {
    const urls: string[] = [];
    const inner = fake();
    const client = new GithubClient(((url: string, init?: RequestInit) => (urls.push(url), inner(url, init))) as unknown as typeof fetch);
    await client.executeRefs('futin/x', { token: TOKEN });
    expect(urls).toEqual(['https://api.github.com/repos/futin/x/git/matching-refs/heads/execute/']);
  });
});

describe('callStats', () => {
  it('starts empty in both pools', () => {
    const stats = new GithubClient(fake()).callStats();
    expect(stats.rest).toEqual({ current: null, previous: null });
    expect(stats.graphql).toEqual({ current: null, previous: null });
  });

  it('counts each route per repo, sorted busiest first, with 304s apart because they cost nothing', async () => {
    const client = new GithubClient(fake());
    const free = new GithubClient(fake({ status: 304 }));
    await client.issues('futin/x', { token: TOKEN });
    await client.issues('futin/x', { token: TOKEN });
    await client.labels('futin/y', { token: TOKEN });
    const current = client.callStats().rest.current;
    expect(current).toEqual({
      reset: 1_000,
      limit: 5000,
      remaining: 4000,
      total: 3,
      tallies: [
        { route: 'GET /repos/:repo/issues', repo: 'futin/x', calls: 2, notModified: 0 },
        { route: 'GET /repos/:repo/labels', repo: 'futin/y', calls: 1, notModified: 0 }
      ]
    });
    await free.issues('futin/x', { token: TOKEN, etag: 'W/"e"' });
    expect(free.callStats().rest.current?.tallies).toEqual([{ route: 'GET /repos/:repo/issues', repo: 'futin/x', calls: 1, notModified: 1 }]);
  });

  it('keeps GraphQL in its own pool', async () => {
    const client = new GithubClient(fake({ body: { data: {} } }));
    await client.graphql('query{viewer{login}}', {}, { token: TOKEN });
    expect(client.callStats().rest.current).toBeNull();
    expect(client.callStats().graphql.current?.tallies).toEqual([{ route: 'POST /graphql', repo: null, calls: 1, notModified: 0 }]);
  });

  it('rotates to a new window when GitHub reports a new reset, keeping the last one as previous', async () => {
    let reset = 1_000;
    const impl = (async () =>
      new Response('[]', { status: 200, headers: { 'x-ratelimit-remaining': '10', 'x-ratelimit-reset': String(reset) } })) as unknown as typeof fetch;
    const client = new GithubClient(impl);
    await client.issues('futin/x', { token: TOKEN });
    reset = 4_600;
    await client.labels('futin/x', { token: TOKEN });
    const { current, previous } = client.callStats().rest;
    expect(previous?.reset).toBe(1_000);
    expect(previous?.total).toBe(1);
    expect(current?.reset).toBe(4_600);
    expect(current?.tallies).toEqual([{ route: 'GET /repos/:repo/labels', repo: 'futin/x', calls: 1, notModified: 0 }]);
  });

  /* #1028 — a 502 from GitHub's edge carries no rate headers, and when it was the first answer after a boot its window kept `reset: null` for good. Every later
     reset was then measured against nothing, so the window never turned: one tally for the process's whole life, and the warning below spent once. */
  describe('when the first answer has no reset header', () => {
    /** One client whose answers are served in order: `null` is a 502 without a rate header, the rest a 403 or 200 with the reset and remaining given. */
    function answering(answers: ({ reset: number; remaining: number } | null)[]): GithubClient {
      const queue = [...answers];
      return new GithubClient((async () => {
        const next = queue.shift()!;
        if (next === null) return new Response('bad gateway', { status: 502 });
        return new Response('[]', {
          status: 200,
          headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(next.remaining), 'x-ratelimit-reset': String(next.reset) }
        });
      }) as unknown as typeof fetch);
    }
    const T = 1_000;

    it('takes the reset of the next answer that brings one, in the same window', async () => {
      const client = answering([null, { reset: T, remaining: 4_000 }]);
      await client.issues('futin/x', { token: TOKEN });
      expect(client.callStats().rest.current).toMatchObject({ reset: null, total: 1 });
      await client.issues('futin/x', { token: TOKEN });
      const { current, previous } = client.callStats().rest;
      expect(previous).toBeNull();
      expect(current).toMatchObject({ reset: T, total: 2 });
    });

    it('then turns when the reset moves on, as any window does', async () => {
      const client = answering([null, { reset: T, remaining: 4_000 }, { reset: T + 3_600, remaining: 4_999 }]);
      for (let i = 0; i < 3; i++) await client.issues('futin/x', { token: TOKEN });
      const { current, previous } = client.callStats().rest;
      expect(previous).toMatchObject({ reset: T, total: 2 });
      expect(current).toMatchObject({ reset: T + 3_600, total: 1 });
    });

    it('warns of an exhausted budget once in each window', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const spent = { reset: T, remaining: 0 };
        const spentAgain = { reset: T + 3_600, remaining: 0 };
        const client = answering([null, spent, spent, spentAgain, spentAgain]);
        const seen: number[] = [];
        for (let i = 0; i < 5; i++) {
          await client.issues('futin/x', { token: TOKEN });
          seen.push(warn.mock.calls.filter((c) => String(c[0]).includes('GitHub REST budget exhausted')).length);
        }
        expect(seen).toEqual([0, 1, 1, 2, 2]);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('keeps one window while the reset wobbles by a second, as GitHub does', async () => {
    const resets = [1_000, 1_001, 1_000, 1_001];
    const impl = (async () =>
      new Response('[]', { status: 200, headers: { 'x-ratelimit-remaining': '10', 'x-ratelimit-reset': String(resets.shift()) } })) as unknown as typeof fetch;
    const client = new GithubClient(impl);
    for (let i = 0; i < 4; i++) await client.issues('futin/x', { token: TOKEN });
    const { current, previous } = client.callStats().rest;
    expect(previous).toBeNull();
    expect(current?.total).toBe(4);
  });

  it('counts nothing for a transport failure: no request reached GitHub', async () => {
    const client = new GithubClient((async () => {
      throw new Error('boom');
    }) as unknown as typeof fetch);
    await client.issues('futin/x', { token: TOKEN });
    expect(client.callStats().rest.current).toBeNull();
  });

  it('warns once per window, naming the top callers, when the REST budget runs out', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const client = new GithubClient(fake({ status: 403, remaining: 0, body: { message: 'API rate limit exceeded' } }));
      await client.issues('futin/x', { token: TOKEN });
      await client.issues('futin/x', { token: TOKEN });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('GitHub REST budget exhausted');
      expect(warn.mock.calls[0][0]).toContain('GET /repos/:repo/issues futin/x 1');
    } finally {
      warn.mockRestore();
    }
  });
});
