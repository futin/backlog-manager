import { API, GithubClient } from '../../server/src/tracker/github.client';
import { failureVerdict } from '../../server/src/tracker/poller.service';
import { PR_LIST_QUERY, readPull, readPullList, setAutoMerge, toRow, type GqlPullRequest, type GqlRollup } from '../../server/src/tracker/pulls.query';
import { CHECKS_REFUSED, FAKE_REPO, FakeGithub } from '../helpers/github';

/**
 * `GithubClient.graphql`, the PR queries in `pulls.query.ts`, and the fake GitHub's PR surface (Plan B, Task 2).
 *
 * The rate cases use a hand fake, because what they assert is which POOL a response's headers land in, and that needs a REST answer and a GraphQL answer
 * carrying different numbers. Everything else goes through `FakeGithub` inside a real client, so the client's normalisation stays under test.
 */

const TOKEN = 'ghp_fake';

/** A `fetch` answering by URL: `status`, a JSON body, and the given headers. */
function byUrl(answers: (url: string) => { status: number; body: unknown; headers?: Record<string, string> }): typeof fetch {
  return (async (url: string) => {
    const a = answers(url);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: a.headers });
  }) as unknown as typeof fetch;
}

describe('GithubClient.graphql', () => {
  it('graphql rate is its own pool', async () => {
    const client = new GithubClient(
      byUrl((url) =>
        url.endsWith('/graphql')
          ? { status: 200, body: { data: { ok: true } }, headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1900000000' } }
          : { status: 200, body: [], headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4000', 'x-ratelimit-reset': '1800000000' } }
      )
    );
    await client.issues('futin/x', { token: TOKEN });
    const res = await client.graphql<{ ok: boolean }>('query Q { ok }', {}, { token: TOKEN });

    expect(client.rate.remaining).toBe(4000);
    expect(client.rate.reset).toBe(1800000000);
    expect(client.graphqlRate.remaining).toBe(0);
    expect(client.graphqlRate.reset).toBe(1900000000);
    // R1: the answer's own `rate` is GraphQL's, so `failureVerdict` reads the pool that answered.
    expect(res.rate.remaining).toBe(0);
    expect(res.data).toEqual({ ok: true });

    // And a REST answer after it leaves GraphQL's reading alone.
    await client.issues('futin/x', { token: TOKEN });
    expect(client.graphqlRate.remaining).toBe(0);
  });

  it('a failed GraphQL answer still records into its own pool only', async () => {
    const client = new GithubClient(
      byUrl((url) =>
        url.endsWith('/graphql')
          ? { status: 502, body: { message: 'Bad Gateway' }, headers: { 'x-ratelimit-remaining': '17' } }
          : { status: 200, body: [], headers: { 'x-ratelimit-remaining': '4000' } }
      )
    );
    await client.issues('futin/x', { token: TOKEN });
    const res = await client.graphql('query Q { x }', {}, { token: TOKEN });
    expect(res.status).toBe(502);
    expect(res.rate.remaining).toBe(17);
    expect(client.rate.remaining).toBe(4000);
    expect(client.graphqlRate.remaining).toBe(17);
  });

  it('POSTs the query and variables to the one host', async () => {
    const gh = new FakeGithub();
    const client = new GithubClient(gh.fetch);
    await client.graphql('query PullRequests { x }', { owner: 'futin', name: 'x' }, { token: TOKEN });
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0].method).toBe('POST');
    expect(gh.calls[0].url).toBe(`${API}/graphql`);
    expect(gh.calls[0].body).toEqual({ query: 'query PullRequests { x }', variables: { owner: 'futin', name: 'x' } });
  });

  describe('errors mapping', () => {
    async function answer(graphqlError: { type: string; message: string }) {
      const gh = new FakeGithub();
      gh.failNext = { fragment: '/graphql', graphqlError };
      const client = new GithubClient(gh.fetch);
      return client.graphql('query PullRequests { x }', { owner: 'futin', name: 'x' }, { token: TOKEN });
    }

    it('RATE_LIMITED is a 429 the failure rule sleeps on', async () => {
      const res = await answer({ type: 'RATE_LIMITED', message: 'API rate limit exceeded for user ID 1.' });
      expect(res.status).toBe(429);
      expect(res.error).toBe('API rate limit exceeded for user ID 1.');
      expect(res.data).toBeNull();
      expect(res.rate.remaining).toBe(0);
      const verdict = failureVerdict(res, Date.now());
      expect(verdict?.access).toBe('rate-limited');
      expect(verdict?.secondary).toBe(false);
    });

    it('a RATE_LIMITED secondary limit is tagged secondary', async () => {
      const res = await answer({ type: 'RATE_LIMITED', message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' });
      expect(res.status).toBe(429);
      expect(res.secondary).toBe(true);
      expect(failureVerdict(res, Date.now())?.secondary).toBe(true);
    });

    it('FORBIDDEN is a 403', async () => {
      const res = await answer({ type: 'FORBIDDEN', message: 'Resource not accessible by integration' });
      expect(res.status).toBe(403);
      expect(res.error).toBe('Resource not accessible by integration');
    });

    it('a FORBIDDEN on one field keeps the data GitHub delivered and exposes the pathed errors beside it', async () => {
      // A fine-grained token without `Checks`/`Commit statuses` on a private repo: the whole list comes back, `statusCheckRollup` `null` on the refused
      // PR, and a typed error pointing at that field. The status is still restated (403) and `error` still set, but `data` is no longer thrown away —
      // the caller, which knows what the query asked for, decides whether the answer is usable without that field.
      const path = ['repository', 'pullRequests', 'nodes', 0, 'commits', 'nodes', 0, 'commit', 'statusCheckRollup'];
      const body = { data: { repository: { pullRequests: { nodes: [{ number: 7 }] } } }, errors: [{ type: 'FORBIDDEN', message: CHECKS_REFUSED, path }] };
      const client = new GithubClient(byUrl(() => ({ status: 200, body })));
      const res = await client.graphql<{ repository: { pullRequests: { nodes: { number: number }[] } } }>('query PullRequests { x }', {}, { token: TOKEN });
      expect(res.status).toBe(403);
      expect(res.error).toBe(CHECKS_REFUSED);
      expect(res.data?.repository.pullRequests.nodes[0].number).toBe(7);
      expect(res.errors).toEqual([{ type: 'FORBIDDEN', message: CHECKS_REFUSED, path }]);
    });

    it('NOT_FOUND is a 404', async () => {
      const res = await answer({ type: 'NOT_FOUND', message: "Could not resolve to a Repository with the name 'futin/q'." });
      expect(res.status).toBe(404);
      expect(res.error).toBe("Could not resolve to a Repository with the name 'futin/q'.");
    });

    it('any other typed error keeps the 200 and sets error', async () => {
      const res = await answer({ type: 'UNPROCESSABLE', message: 'Pull request is in clean status' });
      expect(res.status).toBe(200);
      expect(res.error).toBe('Pull request is in clean status');
      expect(res.data).toBeNull();
    });

    it('joins every message, and the first typed error picks the status', async () => {
      const client = new GithubClient(
        byUrl(() => ({ status: 200, body: { data: null, errors: [{ message: 'first' }, { type: 'NOT_FOUND', message: 'second' }] } }))
      );
      const res = await client.graphql('query Q { x }', {}, { token: TOKEN });
      expect(res.status).toBe(404);
      expect(res.error).toBe('first; second');
    });

    it('a network failure is status 0', async () => {
      const client = new GithubClient((async () => {
        throw new Error('getaddrinfo ENOTFOUND api.github.com');
      }) as unknown as typeof fetch);
      const res = await client.graphql('query Q { x }', {}, { token: TOKEN });
      expect(res.status).toBe(0);
      expect(res.error).toBe('getaddrinfo ENOTFOUND api.github.com');
    });

    it('a 403 with the secondary-limit body is secondary', async () => {
      const gh = new FakeGithub();
      gh.failNext = { fragment: '/graphql', status: 403, message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' };
      const res = await new GithubClient(gh.fetch).graphql('query Q { x }', {}, { token: TOKEN });
      expect(res.status).toBe(403);
      expect(res.secondary).toBe(true);
      expect(failureVerdict(res, Date.now())?.secondary).toBe(true);
    });
  });
});

/**
 * Three nodes with every field distinct, so a mapping that reads one field into another — or one node's into another's row — fails. The four booleans are
 * laid out so no two columns share a pattern and none is constant across the three rows (draft T/F/F, crossRepository F/T/F, maintainerCanModify F/F/T,
 * canUpdateBranch T/T/F): reading any boolean from another, or hard-coding one, breaks at least one row.
 */
const NODE_7: GqlPullRequest = {
  number: 7,
  title: 'feat: seven',
  url: 'https://github.com/futin/x/pull/7',
  isDraft: true,
  headRefName: 'backlog/31',
  headRefOid: 'a'.repeat(40),
  body: null,
  baseRefName: 'main',
  isCrossRepository: false,
  maintainerCanModify: false,
  createdAt: '2026-10-01T08:00:00Z',
  updatedAt: '2026-10-20T10:00:00Z',
  mergeable: 'CONFLICTING',
  mergeStateStatus: 'BEHIND',
  reviewDecision: 'CHANGES_REQUESTED',
  viewerCanUpdateBranch: true,
  author: { login: 'alice' },
  autoMergeRequest: { mergeMethod: 'SQUASH', enabledAt: '2026-10-21T09:00:00Z' },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'ERROR' } } }] }
};

const NODE_12: GqlPullRequest = {
  number: 12,
  title: 'fix: twelve',
  url: 'https://github.com/futin/x/pull/12',
  isDraft: false,
  headRefName: 'contrib/patch',
  headRefOid: 'b'.repeat(40),
  body: null,
  baseRefName: 'develop',
  isCrossRepository: true,
  maintainerCanModify: false,
  createdAt: '2026-10-02T09:10:00Z',
  updatedAt: '2026-10-22T11:30:00Z',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  viewerCanUpdateBranch: true,
  author: { login: 'bob' },
  autoMergeRequest: null,
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'EXPECTED' } } }] }
};

const NODE_19: GqlPullRequest = {
  number: 19,
  title: 'chore: nineteen',
  url: 'https://github.com/futin/x/pull/19',
  isDraft: false,
  headRefName: 'execute/44',
  headRefOid: 'c'.repeat(40),
  body: null,
  baseRefName: 'release',
  isCrossRepository: false,
  maintainerCanModify: true,
  createdAt: '2026-10-03T10:20:00Z',
  updatedAt: '2026-10-25T07:15:00Z',
  mergeable: 'UNKNOWN',
  mergeStateStatus: 'BLOCKED',
  reviewDecision: 'REVIEW_REQUIRED',
  viewerCanUpdateBranch: false,
  author: { login: 'carol' },
  autoMergeRequest: { mergeMethod: 'MERGE', enabledAt: '2026-10-25T07:20:00Z' },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] }
};

describe('toRow', () => {
  it('carries the origin parsed from the body, and never the body', () => {
    const body = 'Why\n\n<!-- backlog-manager:origin session=abc-123 machine=mac -->';
    const row = toRow({ ...NODE_12, body });
    expect(row.origin).toEqual({ session: 'abc-123', machine: 'mac', items: [] });
    expect(row).not.toHaveProperty('body');
    expect(toRow({ ...NODE_12, body: null }).origin).toBeNull();
    expect(toRow({ ...NODE_12, body: 'no stamp' }).origin).toBeNull();
  });

  it('the PR queries select body', async () => {
    expect(PR_LIST_QUERY).toMatch(/\bbody\b/);
    const gh = new FakeGithub();
    gh.addPr(FAKE_REPO, { number: 7 });
    await readPull(new GithubClient(gh.fetch), FAKE_REPO, 7, { token: TOKEN });
    const sent = gh.calls[0].body as { query: string };
    expect(sent.query).toMatch(/\bbody\b/);
  });

  it('maps createdAt from the GraphQL node', () => {
    const row = toRow({ ...NODE_12, createdAt: '2026-11-01T08:00:00Z', updatedAt: '2026-12-01T09:30:00Z' });
    expect(row.createdAt).toBe('2026-11-01T08:00:00Z');
    expect(row.updatedAt).toBe('2026-12-01T09:30:00Z');
    // The selection reads it inside the pull-request node fragment, beside updatedAt.
    expect(PR_LIST_QUERY).toMatch(/createdAt\s+updatedAt/);
  });

  it('maps every field of each node onto its own row', () => {
    expect(toRow(NODE_7)).toEqual({
      number: 7,
      title: 'feat: seven',
      url: 'https://github.com/futin/x/pull/7',
      author: 'alice',
      draft: true,
      head: 'backlog/31',
      headSha: 'a'.repeat(40),
      base: 'main',
      crossRepository: false,
      maintainerCanModify: false,
      createdAt: '2026-10-01T08:00:00Z',
  updatedAt: '2026-10-20T10:00:00Z',
      mergeable: 'conflicting',
      mergeState: 'behind',
      review: 'changes-requested',
      checks: 'failure',
      checkCounts: null,
      autoMerge: { method: 'squash', enabledAt: '2026-10-21T09:00:00Z' },
      canUpdateBranch: true,
      origin: null
    });
    expect(toRow(NODE_12)).toEqual({
      number: 12,
      title: 'fix: twelve',
      url: 'https://github.com/futin/x/pull/12',
      author: 'bob',
      draft: false,
      head: 'contrib/patch',
      headSha: 'b'.repeat(40),
      base: 'develop',
      crossRepository: true,
      maintainerCanModify: false,
      createdAt: '2026-10-02T09:10:00Z',
  updatedAt: '2026-10-22T11:30:00Z',
      mergeable: 'mergeable',
      mergeState: 'clean',
      review: 'approved',
      checks: 'pending',
      checkCounts: null,
      autoMerge: null,
      canUpdateBranch: true,
      origin: null
    });
    expect(toRow(NODE_19)).toEqual({
      number: 19,
      title: 'chore: nineteen',
      url: 'https://github.com/futin/x/pull/19',
      author: 'carol',
      draft: false,
      head: 'execute/44',
      headSha: 'c'.repeat(40),
      base: 'release',
      crossRepository: false,
      maintainerCanModify: true,
      createdAt: '2026-10-03T10:20:00Z',
  updatedAt: '2026-10-25T07:15:00Z',
      mergeable: 'unknown',
      mergeState: 'blocked',
      review: 'review-required',
      checks: 'success',
      checkCounts: null,
      autoMerge: { method: 'merge', enabledAt: '2026-10-25T07:20:00Z' },
      canUpdateBranch: false,
      origin: null
    });
  });

  it('maps the remaining enum values', () => {
    const row = (over: Partial<GqlPullRequest>) => toRow({ ...NODE_12, ...over });
    expect(row({ commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } }).checks).toBe('success');
    expect(row({ commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] } }).checks).toBe('failure');
    expect(row({ commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] } }).checks).toBe('pending');
    expect(row({ mergeable: 'UNKNOWN' }).mergeable).toBe('unknown');
    expect(row({ reviewDecision: 'REVIEW_REQUIRED' }).review).toBe('review-required');
    expect(row({ reviewDecision: null }).review).toBeNull();
    expect(row({ autoMergeRequest: { mergeMethod: 'REBASE', enabledAt: null } }).autoMerge).toEqual({ method: 'rebase', enabledAt: '' });
    expect(row({ autoMergeRequest: { mergeMethod: 'MERGE', enabledAt: '2026-10-23T00:00:00Z' } }).autoMerge?.method).toBe('merge');
  });

  it('no commits or no rollup is checks none', () => {
    expect(toRow({ ...NODE_7, commits: { nodes: [] } }).checks).toBe('none');
    expect(toRow({ ...NODE_7, commits: null }).checks).toBe('none');
    expect(toRow({ ...NODE_7, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }).checks).toBe('none');
  });

  it('a rollup the token may not read is checks unknown, not none', () => {
    // The same `null` on the wire as "no checks" — only the error beside it tells them apart, so the caller says which it was.
    const refused = { ...NODE_7, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } };
    expect(toRow(refused, true).checks).toBe('unknown');
    expect(toRow(refused, false).checks).toBe('none');
  });

  it('counts sum check runs and status contexts by state; every state not failing or running only adds to the total', () => {
    const tallies = (runs: [string, number][], statuses: [string, number][], totalCount: number) => ({
      ...NODE_12,
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                state: 'FAILURE',
                contexts: {
                  totalCount,
                  checkRunCountsByState: runs.map(([state, count]) => ({ state, count })),
                  statusContextCountsByState: statuses.map(([state, count]) => ({ state, count }))
                }
              }
            }
          }
        ]
      }
    });
    const node = tallies(
      [['FAILURE', 1], ['TIMED_OUT', 1], ['CANCELLED', 1], ['IN_PROGRESS', 2], ['QUEUED', 1], ['SUCCESS', 3], ['SKIPPED', 1], ['NEUTRAL', 1], ['SOMETHING_NEW', 1]],
      [['ERROR', 1], ['EXPECTED', 1], ['PENDING', 1], ['SUCCESS', 2]],
      19
    );
    expect(toRow(node).checkCounts).toEqual({ total: 19, failing: 4, running: 5 });
    expect(toRow(tallies([], [], 0)).checkCounts).toEqual({ total: 0, failing: 0, running: 0 });
  });

  describe('superseded runs (audit-manager#92: a cancelled first run beside its green rerun read "4 of 8 failing")', () => {
    type Node = NonNullable<NonNullable<GqlRollup['contexts']>['nodes']>[number];
    const run = (id: number, name: string, conclusion: string | null, opts: { status?: string; app?: number; workflow?: number | null } = {}): Node => ({
      __typename: 'CheckRun',
      databaseId: id,
      name,
      status: opts.status ?? 'COMPLETED',
      conclusion,
      checkSuite: { app: { databaseId: opts.app ?? 15368 }, workflowRun: opts.workflow === null ? null : { workflow: { databaseId: opts.workflow ?? 1 } } }
    });
    const status = (context: string, state: string): Node => ({ __typename: 'StatusContext', context, state });
    const withNodes = (state: string, nodes: Node[], totalCount = nodes.length, tallies: [string, number][] = []) => ({
      ...NODE_12,
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                state,
                contexts: {
                  totalCount,
                  checkRunCountsByState: tallies.map(([s, count]) => ({ state: s, count })),
                  statusContextCountsByState: [],
                  nodes
                }
              }
            }
          }
        ]
      }
    });
    const pr92 = withNodes(
      'FAILURE',
      [
        run(10, 'ci / checks', 'CANCELLED'),
        run(20, 'ci / checks', 'SUCCESS'),
        run(11, 'ci / pr-title', 'CANCELLED'),
        run(21, 'ci / pr-title', 'SUCCESS'),
        run(12, 'ci / skills', 'CANCELLED'),
        run(22, 'ci / skills', 'SUCCESS'),
        run(13, 'tests-sync / check', 'CANCELLED', { workflow: 2 }),
        run(23, 'tests-sync / check', 'SUCCESS', { workflow: 2 })
      ],
      8,
      [['CANCELLED', 4], ['SUCCESS', 4]]
    );

    it('only the newest run of each check counts, so a cancelled run its rerun passed neither fails the PR nor doubles the total', () => {
      const row = toRow(pr92);
      expect(row.checks).toBe('success');
      expect(row.checkCounts).toEqual({ total: 4, failing: 0, running: 0 });
    });

    it('newest is by run id, not by list order', () => {
      const row = toRow(withNodes('FAILURE', [run(30, 'test', 'SUCCESS'), run(31, 'test', 'FAILURE'), run(29, 'test', 'SUCCESS')]));
      expect(row.checks).toBe('failure');
      expect(row.checkCounts).toEqual({ total: 1, failing: 1, running: 0 });
    });

    it('the same check name in two workflows, or from two apps, is two checks', () => {
      const row = toRow(
        withNodes('FAILURE', [run(1, 'test', 'SUCCESS', { workflow: 1 }), run(2, 'test', 'FAILURE', { workflow: 2 }), run(3, 'test', 'SUCCESS', { app: 9, workflow: null })])
      );
      expect(row.checks).toBe('failure');
      expect(row.checkCounts).toEqual({ total: 3, failing: 1, running: 0 });
    });

    it('a rerun still in progress makes the PR pending, whatever the run it replaces concluded', () => {
      const row = toRow(withNodes('FAILURE', [run(1, 'test', 'FAILURE'), run(2, 'test', null, { status: 'IN_PROGRESS' })]));
      expect(row.checks).toBe('pending');
      expect(row.checkCounts).toEqual({ total: 1, failing: 0, running: 1 });
    });

    it('status contexts count as delivered, beside the newest check runs', () => {
      const row = toRow(withNodes('FAILURE', [run(1, 'test', 'CANCELLED'), run(2, 'test', 'SUCCESS'), status('ci/legacy', 'ERROR'), status('deploy', 'SUCCESS')]));
      expect(row.checks).toBe('failure');
      expect(row.checkCounts).toEqual({ total: 3, failing: 1, running: 0 });
    });

    it("GitHub's pending stands when nothing delivered is running — a required check not reported yet is in no list", () => {
      const row = toRow(withNodes('PENDING', [run(1, 'test', 'SUCCESS')]));
      expect(row.checks).toBe('pending');
      expect(row.checkCounts).toEqual({ total: 1, failing: 0, running: 0 });
    });

    it("more checks than the page of nodes, an unknown node, or a refusal beneath the rollup falls back to GitHub's own state and tallies", () => {
      const partial = withNodes('FAILURE', [run(1, 'test', 'SUCCESS')], 101, [['CANCELLED', 1], ['SUCCESS', 100]]);
      expect([toRow(partial).checks, toRow(partial).checkCounts]).toEqual(['failure', { total: 101, failing: 1, running: 0 }]);
      const odd = withNodes('FAILURE', [run(1, 'test', 'SUCCESS'), { __typename: 'SomethingNew' } as Node], 2, [['CANCELLED', 1], ['SUCCESS', 1]]);
      expect([toRow(odd).checks, toRow(odd).checkCounts]).toEqual(['failure', { total: 2, failing: 1, running: 0 }]);
      expect([toRow(pr92, true).checks, toRow(pr92, true).checkCounts]).toEqual(['failure', { total: 8, failing: 4, running: 0 }]);
    });
  });

  it('no rollup, or a rollup without tallies, has no counts', () => {
    expect(toRow({ ...NODE_7, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }).checkCounts).toBeNull();
    expect(toRow({ ...NODE_7, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }, true).checkCounts).toBeNull();
    expect(toRow({ ...NODE_7, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: null } } }] } }).checkCounts).toBeNull();
  });

  it('a deleted author is null', () => {
    expect(toRow({ ...NODE_7, author: null }).author).toBeNull();
  });
});

describe('the PR queries against the fake', () => {
  it('the list query sent for futin/y names futin/y and asks for the newest 100 open PRs', async () => {
    const gh = new FakeGithub();
    const y12 = gh.addPr('futin/y', { number: 12, updatedAt: '2026-10-22T11:00:00Z', author: 'bob' });
    const y15 = gh.addPr('futin/y', { number: 15, updatedAt: '2026-10-24T08:00:00Z', author: 'carol' });
    gh.addPr('futin/y', { number: 14, state: 'MERGED' });
    gh.addPr(FAKE_REPO, { number: 7, author: 'alice' });
    gh.setRepoSettings('futin/y', { mergeCommitAllowed: false, autoMergeAllowed: false });
    const client = new GithubClient(gh.fetch);

    const res = await readPullList(client, 'futin/y', { token: TOKEN });

    expect(gh.calls).toHaveLength(1);
    const sent = gh.calls[0].body as { query: string; variables: Record<string, unknown> };
    expect(sent.query).toBe(PR_LIST_QUERY);
    expect(sent.variables).toEqual({ owner: 'futin', name: 'y' });
    expect(sent.query).toContain('repository(owner: $owner, name: $name)');
    expect(sent.query).toContain('first: 100');
    expect(sent.query).toContain('states: OPEN');
    expect(sent.query).toContain('orderBy: { field: UPDATED_AT, direction: DESC }');
    expect(gh.graphqlCalls('PullRequests', 'futin/y')).toHaveLength(1);

    expect(res.status).toBe(200);
    expect(res.error).toBeNull();
    expect(res.data?.rows.map((r) => [r.number, r.author, r.headSha])).toEqual([
      [15, 'carol', y15.headRefOid],
      [12, 'bob', y12.headRefOid]
    ]);
    expect(res.data?.totalCount).toBe(2);
    expect(res.data).toMatchObject({ squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: true, autoMergeAllowed: false });
  });

  it('totalCount counts past the 100 rows the list returns', async () => {
    const gh = new FakeGithub();
    for (let n = 1; n <= 101; n++) gh.addPr('futin/y', { number: 1000 + n });
    const res = await readPullList(new GithubClient(gh.fetch), 'futin/y', { token: TOKEN });
    expect(res.data?.rows).toHaveLength(100);
    expect(res.data?.totalCount).toBe(101);
    // Newest first: the last seeded PR is the newest, and the first seeded one is the one cut.
    expect(res.data?.rows[0].number).toBe(1101);
    expect(res.data?.rows.some((r) => r.number === 1001)).toBe(false);
  });

  it('refuses a malformed repo without a request', async () => {
    const gh = new FakeGithub();
    const client = new GithubClient(gh.fetch);
    const list = await readPullList(client, 'nope', { token: TOKEN });
    const one = await readPull(client, 'futin/x/../y', 7, { token: TOKEN });
    const zero = await readPull(client, FAKE_REPO, 0, { token: TOKEN });
    expect([list.status, one.status, zero.status]).toEqual([0, 0, 0]);
    expect(list.error).toContain('not an owner/name repository');
    expect(zero.error).toBe('not a pull request number: 0');
    expect(gh.calls).toHaveLength(0);
  });

  it('a repo the token cannot see is a 404', async () => {
    const gh = new FakeGithub();
    const res = await readPullList(new GithubClient(gh.fetch), 'futin/q', { token: TOKEN });
    expect(res.status).toBe(404);
    expect(res.data).toBeNull();
  });

  it('a token that may not read checks still gets the list: refused rows read checks unknown, and the list says why', async () => {
    // A fine-grained PAT without `Checks`/`Commit statuses` on a private repo (lookout, 2026-11-02). GitHub answers the whole list, with
    // `statusCheckRollup` refused per PR; dropping the list for that turned one missing permission into "no access" and hid the repo from the PRs page.
    const gh = new FakeGithub();
    gh.addPr(FAKE_REPO, { number: 7, rollup: 'SUCCESS' });
    gh.addPr(FAKE_REPO, { number: 9, rollup: null });
    gh.refuseChecks = true;
    const res = await readPullList(new GithubClient(gh.fetch), FAKE_REPO, { token: TOKEN });
    expect(res.status).toBe(200);
    expect(res.error).toBeNull();
    // #9 is the newer, so it leads; its `null` rollup is the real answer (no checks), and only #7 — the one the error's path names — is unknown.
    expect(res.data?.rows.map((r) => [r.number, r.checks])).toEqual([
      [9, 'none'],
      [7, 'unknown']
    ]);
    expect(res.data?.checksDetail).toBe(CHECKS_REFUSED);
    expect(res.data?.squashMergeAllowed).toBe(true);
  });

  it('a list whose checks all read carries no checksDetail', async () => {
    const gh = new FakeGithub();
    gh.addPr(FAKE_REPO, { number: 7 });
    const res = await readPullList(new GithubClient(gh.fetch), FAKE_REPO, { token: TOKEN });
    expect(res.data?.checksDetail).toBeNull();
    expect(res.data?.rows[0].checks).toBe('success');
  });

  it('a FORBIDDEN anywhere but statusCheckRollup still fails the read, and so does one beside any other error', async () => {
    const whole = { data: { repository: null }, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration', path: ['repository'] }] };
    const res = await readPullList(new GithubClient(byUrl(() => ({ status: 200, body: whole }))), FAKE_REPO, { token: TOKEN });
    expect(res.status).toBe(403);
    expect(res.data).toBeNull();
    expect(res.error).toBe('Resource not accessible by integration');

    const checks = ['repository', 'pullRequests', 'nodes', 0, 'commits', 'nodes', 0, 'commit', 'statusCheckRollup'];
    const mixed = {
      data: { repository: { pullRequests: { totalCount: 0, nodes: [] } } },
      errors: [{ type: 'FORBIDDEN', message: CHECKS_REFUSED, path: checks }, { type: 'NOT_FOUND', message: 'something else', path: ['repository', 'x'] }]
    };
    const both = await readPullList(new GithubClient(byUrl(() => ({ status: 200, body: mixed }))), FAKE_REPO, { token: TOKEN });
    expect(both.status).toBe(403);
    expect(both.data).toBeNull();
  });

  it('a FORBIDDEN beneath statusCheckRollup keeps the list: the delivered state stands, the row just has no counts', async () => {
    const under = ['repository', 'pullRequests', 'nodes', 0, 'commits', 'nodes', 0, 'commit', 'statusCheckRollup', 'contexts', 'checkRunCountsByState'];
    const node = { ...NODE_12, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: null } } }] } };
    const body = {
      data: {
        repository: {
          squashMergeAllowed: true,
          mergeCommitAllowed: true,
          rebaseMergeAllowed: true,
          autoMergeAllowed: true,
          pullRequests: { totalCount: 1, nodes: [node] }
        }
      },
      errors: [{ type: 'FORBIDDEN', message: CHECKS_REFUSED, path: under }]
    };
    const res = await readPullList(new GithubClient(byUrl(() => ({ status: 200, body }))), FAKE_REPO, { token: TOKEN });
    expect(res.status).toBe(200);
    expect(res.data?.rows.map((r) => [r.number, r.checks, r.checkCounts])).toEqual([[12, 'success', null]]);
    expect(res.data?.checksDetail).toBe(CHECKS_REFUSED);
  });

  it('the single read sees any state and carries the node id beside the row', async () => {
    const gh = new FakeGithub();
    const x7 = gh.addPr(FAKE_REPO, { number: 7, title: 'seven' });
    gh.addPr('futin/y', { number: 7, title: 'other seven' });
    x7.state = 'MERGED';
    const res = await readPull(new GithubClient(gh.fetch), FAKE_REPO, 7, { token: TOKEN });
    expect(res.data?.id).toBe(x7.id);
    expect(res.data?.state).toBe('MERGED');
    expect(res.data?.row.title).toBe('seven');
    expect(res.data?.row).not.toHaveProperty('id');
    expect(gh.graphqlCalls('PullRequest', FAKE_REPO)).toHaveLength(1);

    const missing = await readPull(new GithubClient(gh.fetch), FAKE_REPO, 99, { token: TOKEN });
    expect(missing.status).toBe(404);
  });

  it('the single read under refused checks keeps the PR, marks its checks unknown and says why', async () => {
    const gh = new FakeGithub();
    const x7 = gh.addPr(FAKE_REPO, { number: 7, rollup: 'FAILURE' });
    gh.refuseChecks = true;
    const res = await readPull(new GithubClient(gh.fetch), FAKE_REPO, 7, { token: TOKEN });
    expect(res.status).toBe(200);
    expect(res.error).toBeNull();
    expect(res.data?.id).toBe(x7.id);
    expect(res.data?.row.checks).toBe('unknown');
    expect(res.data?.checksDetail).toBe(CHECKS_REFUSED);
  });

  it('arms and disarms auto-merge by node id, and a repo with it off answers GitHub text', async () => {
    const gh = new FakeGithub();
    const y12 = gh.addPr('futin/y', { number: 12 });
    const x7 = gh.addPr(FAKE_REPO, { number: 7 });
    gh.setRepoSettings(FAKE_REPO, { autoMergeAllowed: false });
    const client = new GithubClient(gh.fetch);

    const on = await setAutoMerge(client, y12.id, { enable: true, method: 'rebase' }, { token: TOKEN });
    expect(on.status).toBe(200);
    expect(on.error).toBeNull();
    expect((gh.calls[0].body as { variables: unknown }).variables).toEqual({ id: y12.id, method: 'REBASE' });
    expect(gh.calls[0].operation).toBe('EnableAutoMerge');
    expect(gh.calls[0].repo).toBe('futin/y');
    expect((await readPull(client, 'futin/y', 12, { token: TOKEN })).data?.row.autoMerge?.method).toBe('rebase');

    const off = await setAutoMerge(client, y12.id, { enable: false }, { token: TOKEN });
    expect(off.error).toBeNull();
    expect(gh.pulls.get('futin/y')?.[0].autoMergeRequest).toBeNull();

    const refused = await setAutoMerge(client, x7.id, { enable: true, method: 'squash' }, { token: TOKEN });
    expect(refused.status).toBe(200);
    expect(refused.error).toBe('Pull request Auto merge is not allowed for this repository');
  });

  it('failNext narrows to one repo on /graphql', async () => {
    const gh = new FakeGithub();
    gh.addPr(FAKE_REPO, { number: 7 });
    gh.addPr('futin/y', { number: 12 });
    gh.failNext = { fragment: '/graphql', status: 502, repo: FAKE_REPO };
    const client = new GithubClient(gh.fetch);
    const y = await readPullList(client, 'futin/y', { token: TOKEN });
    const x = await readPullList(client, FAKE_REPO, { token: TOKEN });
    expect(y.status).toBe(200);
    expect(x.status).toBe(502);
  });
});

describe("the fake's REST PR writes", () => {
  async function put(gh: FakeGithub, path: string, body: unknown): Promise<{ status: number; body: { message?: string } }> {
    const res = await gh.fetch(`${API}${path}`, { method: 'PUT', body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as { message?: string } };
  }

  it('merge: 409 on a moved head, 200 and MERGED on the right one, 405 once merged', async () => {
    const gh = new FakeGithub();
    const pr = gh.addPr(FAKE_REPO, { number: 7 });
    expect((await put(gh, '/repos/futin/x/pulls/7/merge', { merge_method: 'squash', sha: 'f'.repeat(40) })).status).toBe(409);
    expect((await put(gh, '/repos/futin/x/pulls/7/merge', { merge_method: 'squash', sha: pr.headRefOid })).status).toBe(200);
    expect(pr.state).toBe('MERGED');
    const again = await put(gh, '/repos/futin/x/pulls/7/merge', { merge_method: 'squash', sha: pr.headRefOid });
    expect(again.status).toBe(405);
  });

  it('merge: a method the repo disallows is a 405', async () => {
    const gh = new FakeGithub();
    const pr = gh.addPr('futin/y', { number: 12 });
    gh.setRepoSettings('futin/y', { squashMergeAllowed: false });
    expect((await put(gh, '/repos/futin/y/pulls/12/merge', { merge_method: 'squash', sha: pr.headRefOid })).status).toBe(405);
    expect(pr.state).toBe('OPEN');
  });

  it('update-branch: 202 moves the head; a stale expected sha or a locked fork is a 422', async () => {
    const gh = new FakeGithub();
    const pr = gh.addPr('futin/y', { number: 12 });
    const fork = gh.addPr('futin/y', { number: 13, isCrossRepository: true, maintainerCanModify: false });
    const before = pr.headRefOid;
    expect((await put(gh, '/repos/futin/y/pulls/12/update-branch', { expected_head_sha: before })).status).toBe(202);
    expect(pr.headRefOid).not.toBe(before);
    expect(pr.headRefOid).toMatch(/^[0-9a-f]{40}$/);
    expect((await put(gh, '/repos/futin/y/pulls/12/update-branch', { expected_head_sha: before })).status).toBe(422);
    expect((await put(gh, '/repos/futin/y/pulls/13/update-branch', { expected_head_sha: fork.headRefOid })).status).toBe(422);
  });

  it('maxConcurrent counts overlapping writes per PR while answers are held', async () => {
    const gh = new FakeGithub();
    const pr = gh.addPr(FAKE_REPO, { number: 7 });
    gh.addPr('futin/y', { number: 12 });
    const release = gh.holdAnswers();
    const a = put(gh, '/repos/futin/x/pulls/7/merge', { merge_method: 'squash', sha: pr.headRefOid });
    const b = put(gh, '/repos/futin/x/pulls/7/merge', { merge_method: 'squash', sha: pr.headRefOid });
    const c = put(gh, '/repos/futin/y/pulls/12/update-branch', {});
    await Promise.resolve();
    expect(gh.calls).toHaveLength(3);
    release();
    const statuses = (await Promise.all([a, b, c])).map((r) => r.status);
    expect(statuses).toEqual([200, 405, 202]);
    expect(gh.maxConcurrent.get('futin/x#7')).toBe(2);
    expect(gh.maxConcurrent.get('futin/y#12')).toBe(1);
  });
});
