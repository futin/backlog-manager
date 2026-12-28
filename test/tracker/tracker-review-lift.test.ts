import { rmSync } from 'node:fs';

import { GithubSource } from '../../server/src/items/sources/github.source';
import type { DispatchRecordsService } from '../../server/src/items/dispatch-records.service';
import { fakeSyncStore } from '../helpers/tracker-sync';
import { GithubClient, type GithubIssue } from '../../server/src/tracker/github.client';
import { renderClaim } from '../../server/src/tracker/claim';
import { EXECUTE_REFS_RETRY_MS, LABELS_RETRY_MS, PULL_BASE_RETRY_MS, pullRefs, TrackerPollerService } from '../../server/src/tracker/poller.service';
import { TRACKER_LABELS } from '../../server/src/tracker/labels';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { deriveAction, inReviewBlock } from '../../shared/agent';
import { makeProject } from '../helpers/store';
import type { RegistryService } from '../../server/src/registry/registry.service';

/**
 * #411 — the `in-review` label is lifted by derivation once the work it guards has landed on the default branch.
 *
 * The label is put on by execute's `pr` mode after a push, and nothing took it off when the PR merged with `Refs #<n>` rather than `Closes #<n>` (#266 after
 * PR #362): the issue stayed open, every gate read `inReview`, and the card said "a PR is open for this item" with no PR open. The fix reads the PRs the
 * issues endpoint already returns, so these cases drive the poller through a fake `fetch` exactly as `tracker-poll.test.ts` does, and read the answer through
 * `reviewLifted` and, end to end, through `GithubSource.list` and the one gate every surface shares.
 */

const dirs: string[] = [];

function githubProject(repo = 'futin/x'): string {
  const root = makeProject('tracker', [], JSON.stringify({ kind: 'github', repo }));
  dirs.push(root);
  return root;
}

function registryOf(...paths: string[]): RegistryService {
  return {
    load: () => ({ projects: paths.map((path, i) => ({ name: `p${i}`, path, createdAt: '2026-08-26T00:00:00.000Z' })) })
  } as unknown as RegistryService;
}

interface Call {
  url: string;
  method: string;
  ifNoneMatch: string | null;
}

interface Canned {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** `tracker-poll.test.ts`'s rule table, slimmed to what these cases send: a URL substring, the first match wins, the answer may depend on the call count. */
function fakeFetch(rules: [string, Canned | ((call: number) => Canned)][]): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const counts = new Map<string, number>();
  const impl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, method: init?.method ?? 'GET', ifNoneMatch: new Headers(init?.headers).get('if-none-match') });
    for (const [rule, answer] of rules) {
      if (!url.includes(rule)) continue;
      const n = (counts.get(rule) ?? 0) + 1;
      counts.set(rule, n);
      const canned = typeof answer === 'function' ? answer(n) : answer;
      const headers = new Headers(canned.headers ?? {});
      if (canned.status === 304) return new Response(null, { status: 304, headers });
      return new Response(JSON.stringify(canned.body ?? {}), { status: canned.status, headers });
    }
    return new Response('[]', { status: 200 });
  };
  return { fetch: impl as unknown as typeof fetch, calls };
}

function poller(rules: [string, Canned | ((call: number) => Canned)][], project = githubProject()): { poller: TrackerPollerService; client: GithubClient; calls: Call[] } {
  const { fetch, calls } = fakeFetch([...rules, ['/labels', LABELS_PRESENT]]);
  const client = new GithubClient(fetch);
  return { poller: new TrackerPollerService(registryOf(project), client, fakeSyncStore().repo), client, calls };
}

const LABELS_PRESENT: Canned = { status: 200, body: TRACKER_LABELS.map((l) => ({ name: l.name })) };

const REVIEWED = [{ name: 'type:bug' }, { name: 'in-review' }];

const issue = (number: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  number,
  title: `issue ${number}`,
  body: 'x',
  html_url: `https://github.com/futin/x/issues/${number}`,
  state: 'open',
  state_reason: null,
  created_at: '2026-09-01T00:00:00Z',
  updated_at: '2026-10-20T00:00:00Z',
  labels: REVIEWED,
  assignees: [],
  ...over
});

/** A PR as the ISSUES endpoint returns it: an issue-shaped row whose `pull_request` carries `merged_at`, and no base. `closed_at` defaults to the merge
 *  time — a closed-unmerged row passes its own when a case needs the order. */
const pr = (
  number: number,
  body: string,
  merged: string | null,
  state = merged === null ? 'open' : 'closed',
  closedAt: string | null = state === 'closed' ? merged : null
): Record<string, unknown> => ({
  ...issue(number, { body, state, labels: [], updated_at: '2026-10-25T00:00:00Z', closed_at: closedAt }),
  pull_request: { url: `https://api.github.com/repos/futin/x/pulls/${number}`, merged_at: merged }
});

/** The pulls endpoint's answer — the one place the base ref and the repo's default branch both are. */
const pull = (number: number, base: string, defaultBranch = 'main'): Canned => ({
  status: 200,
  body: { number, base: { ref: base, repo: { default_branch: defaultBranch } } }
});

const MERGED = '2026-10-25T09:00:00Z';
const pullCalls = (calls: Call[]): Call[] => calls.filter((c) => c.url.includes('/pulls/'));
const labelCalls = (calls: Call[]): Call[] => calls.filter((c) => c.url.includes('/labels'));

/** Move the clock forward by `ms` from the real now; `afterEach` puts it back. */
const realNow = Date.now;
const later = (ms: number): void => {
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ms);
};

const ORIGINAL_TOKEN = process.env[GITHUB_TOKEN_ENV];

beforeEach(() => {
  process.env[GITHUB_TOKEN_ENV] = 'tok';
});

afterEach(() => {
  jest.restoreAllMocks();
  if (ORIGINAL_TOKEN === undefined) delete process.env[GITHUB_TOKEN_ENV];
  else process.env[GITHUB_TOKEN_ENV] = ORIGINAL_TOKEN;
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('pullRefs — the issue numbers a PR body names after a keyword', () => {
  it.each([
    ['Refs #266', [266]],
    ['refs #266', [266]],
    ['Ref #266', [266]],
    ['Closes #266', [266]],
    ['close #266', [266]],
    ['closed #266', [266]],
    ['Fixes #266', [266]],
    ['fix #266', [266]],
    ['FIXED #266', [266]],
    ['Resolves #266', [266]],
    ['resolve #266', [266]],
    ['resolved #266', [266]],
    ['Closes: #266', [266]],
    ['Work for this.\n\nRefs #266.', [266]],
    ['Closes #1\nRefs #2', [1, 2]]
  ])('%j → %j', (body, expected) => {
    expect(pullRefs(body)).toEqual(expected);
  });

  // A bare mention is not a reference: #365 mentions #266 and must not lift it.
  it.each([
    ['see #266'],
    ['follow-up to #266'],
    ['prefixes #266'],
    ['Refs 266'],
    ['']
  ])('%j → nothing', (body) => {
    expect(pullRefs(body)).toEqual([]);
  });

  it('reads #310 as 310, never as 31', () => {
    expect(pullRefs('Closes #310')).toEqual([310]);
  });

  it('answers nothing for a null body', () => {
    expect(pullRefs(null)).toEqual([]);
  });

  // `owner/name#n` names another repo's issue, which no cache here holds (#428).
  it.each([
    ['Closes other/repo#12', []],
    ['Refs other/repo#12', []],
    ['Closes other/repo#13 and closes #12', [12]],
    ['Closes other/repo#12 and closes #12', [12]]
  ])('reads same-repo references only: %j → %j', (body, expected) => {
    expect(pullRefs(body)).toEqual(expected);
  });
});

describe('the PR index', () => {
  it('keeps PRs out of issues()', async () => {
    const { poller: p } = poller([
      ['/pulls/362', pull(362, 'main')],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.issues('futin/x').map((i) => i.number)).toEqual([266]);
    p.disarm();
  });

  it('updates a PR re-delivered by the inclusive since: open → merged lifts on the second tick', async () => {
    const { poller: p } = poller([
      ['/pulls/362', pull(362, 'main')],
      ['/issues?', (n) => ({ status: 200, body: n === 1 ? [issue(266), pr(362, 'Refs #266', null)] : [pr(362, 'Refs #266', MERGED)] })]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(true);
    p.disarm();
  });
});

describe('reviewLifted', () => {
  it('is true when one referencing PR merged into the default branch and none is open', async () => {
    const { poller: p } = poller([
      ['/pulls/362', pull(362, 'main')],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(true);
    p.disarm();
  });

  it('asks nothing for a CLOSED issue still labelled in-review: no gate reads the flag on a done item, and the label is never removed (2026-12-10)', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', pull(362, 'main')],
      ['/issues?', { status: 200, body: [issue(266, { state: 'closed', closed_at: MERGED }), pr(362, 'Closes #266', MERGED)] }]
    ]);
    await p.tick();
    expect(pullCalls(calls)).toHaveLength(0);
    p.disarm();
  });

  it('asks again once a closed issue is reopened', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', pull(362, 'main')],
      [
        '/issues?',
        (n) => ({
          status: 200,
          body: [
            issue(266, n === 1 ? { state: 'closed', closed_at: MERGED } : { updated_at: '2026-10-26T00:00:00Z' }),
            pr(362, 'Closes #266', MERGED)
          ]
        })
      ]
    ]);
    await p.tick();
    expect(pullCalls(calls)).toHaveLength(0);
    await p.tick();
    expect(pullCalls(calls)).toHaveLength(1);
    expect(p.reviewLifted('futin/x', 266)).toBe(true);
    p.disarm();
  });

  it('is false when the merge went into a non-default base', async () => {
    const { poller: p } = poller([
      ['/pulls/362', pull(362, 'feature/x')],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    p.disarm();
  });

  it('is false while another referencing PR is still open', async () => {
    const { poller: p } = poller([
      ['/pulls/362', pull(362, 'main')],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED), pr(370, 'Refs #266', null)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    p.disarm();
  });

  it('is false when the only referencing PR closed unmerged — the hand step stays', async () => {
    const { poller: p, calls } = poller([['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', null, 'closed')] }]]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect(pullCalls(calls)).toHaveLength(0);
    p.disarm();
  });

  // groom's `pr`-mode plan PR says `Refs #<n>` and merges into main BEFORE execute runs: the latest closed PR decides, never any merged one.
  it('is false when the latest referencing PR closed unmerged, even with an older one merged into main', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/350', pull(350, 'main')],
      ['/issues?', { status: 200, body: [issue(266), pr(350, 'Refs #266', '2026-10-20T09:00:00Z'), pr(362, 'Refs #266', null, 'closed', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect(pullCalls(calls)).toHaveLength(0);
    p.disarm();
  });

  it('is false when the latest referencing PR merged into a feature base, even with an older one merged into main', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/350', pull(350, 'main')],
      ['/pulls/362', pull(362, 'feature/x')],
      ['/issues?', { status: 200, body: [issue(266), pr(350, 'Refs #266', '2026-10-20T09:00:00Z'), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect(pullCalls(calls)).toHaveLength(1);
    p.disarm();
  });

  it('is true when the latest referencing PR merged into main after an earlier one closed unmerged', async () => {
    const { poller: p } = poller([
      ['/pulls/362', pull(362, 'main')],
      ['/issues?', { status: 200, body: [issue(266), pr(355, 'Refs #266', null, 'closed', '2026-10-20T09:00:00Z'), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(true);
    p.disarm();
  });

  // Same closed_at, so the PR number alone decides. Each case runs in both row orders, so a tie left to the Map's insertion order fails one of them (#428).
  const TIED = '2026-10-01T00:00:00Z';

  it.each([
    ['#5 then #9', [5, 9]],
    ['#9 then #5', [9, 5]]
  ])('a tie on closed_at goes to the higher PR number: #9 merged into main lifts (%s)', async (_order, numbers) => {
    const rows = { 5: pr(5, 'Refs #266', null, 'closed', TIED), 9: pr(9, 'Refs #266', TIED) } as Record<number, unknown>;
    const { poller: p } = poller([
      ['/pulls/9', pull(9, 'main')],
      ['/issues?', { status: 200, body: [issue(266), ...numbers.map((n) => rows[n])] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(true);
    p.disarm();
  });

  it.each([
    ['#5 then #9', [5, 9]],
    ['#9 then #5', [9, 5]]
  ])('a tie on closed_at goes to the higher PR number: #9 closed unmerged does not lift (%s)', async (_order, numbers) => {
    const rows = { 5: pr(5, 'Refs #266', TIED), 9: pr(9, 'Refs #266', null, 'closed', TIED) } as Record<number, unknown>;
    const { poller: p, calls } = poller([
      ['/pulls/5', pull(5, 'main')],
      ['/issues?', { status: 200, body: [issue(266), ...numbers.map((n) => rows[n])] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect(pullCalls(calls)).toHaveLength(0);
    p.disarm();
  });

  it('is false when the merged PR references the same number in another repo', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', pull(362, 'main')],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Closes other/repo#266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect(pullCalls(calls)).toHaveLength(0);
    p.disarm();
  });

  it('is false with no referencing PR at all, and for a bare mention', async () => {
    const { poller: p, calls } = poller([['/issues?', { status: 200, body: [issue(266), pr(365, 'see #266', MERGED)] }]]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect(p.reviewLifted('futin/x', 999)).toBe(false);
    expect(pullCalls(calls)).toHaveLength(0);
    p.disarm();
  });

  it('is false for a repo that never synced', () => {
    const { poller: p } = poller([]);
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
  });

  it('stays false while the base lookup fails, and asks again once PULL_BASE_RETRY_MS has passed', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', (n) => (n === 1 ? { status: 500, body: { message: 'boom' } } : pull(362, 'main'))],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    // One PR's answer says nothing about the repo the issues and comments reads just proved readable (#421).
    expect((await p.summary('futin/x')).access).toBe('ok');
    expect((await p.summary('futin/x')).detail).toBeNull();
    later(PULL_BASE_RETRY_MS);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(true);
    expect(pullCalls(calls)).toHaveLength(2);
    p.disarm();
  });

  it('stays false under a rate limit, asks about no further PR and spends nothing on labels, and the repo sleeps as any limited read does', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', { status: 403, body: { message: 'rate limited' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9999999999' } }],
      ['/pulls/363', pull(363, 'main')],
      ['/issues?', { status: 200, body: [issue(266), issue(267), pr(362, 'Refs #266', MERGED), pr(363, 'Refs #267', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect((await p.summary('futin/x')).access).toBe('rate-limited');
    expect(pullCalls(calls)).toHaveLength(1);
    expect(labelCalls(calls)).toHaveLength(0);
    p.disarm();
  });

  it('stops at a secondary limit the way it stops at the hourly one', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', { status: 403, body: { message: 'You have exceeded a secondary rate limit.' }, headers: { 'x-ratelimit-remaining': '4000' } }],
      ['/pulls/363', pull(363, 'main')],
      ['/issues?', { status: 200, body: [issue(266), issue(267), pr(362, 'Refs #266', MERGED), pr(363, 'Refs #267', MERGED)] }]
    ]);
    await p.tick();
    expect((await p.summary('futin/x')).access).toBe('rate-limited');
    expect(pullCalls(calls)).toHaveLength(1);
    expect(labelCalls(calls)).toHaveLength(0);
    p.disarm();
  });

  // The early return was the whole mechanism: a first sync stayed without labels for as long as one PR kept failing (#421).
  it('still reaches the label bootstrap when one PR answers 502', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', { status: 502, body: { message: 'Bad Gateway' } }],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    const afterFirst = labelCalls(calls).length;
    expect(afterFirst).toBeGreaterThan(0);
    // No further `/labels` call on the next tick proves `labelsEnsured` went up, and not only that the request was made.
    await p.tick();
    expect(labelCalls(calls)).toHaveLength(afterFirst);
    p.disarm();
  });

  it('does not let one failing PR starve a later issue', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', { status: 500, body: { message: 'boom' } }],
      ['/pulls/363', pull(363, 'main')],
      ['/issues?', { status: 200, body: [issue(266), issue(267), pr(362, 'Refs #266', MERGED), pr(363, 'Refs #267', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect(p.reviewLifted('futin/x', 267)).toBe(true);
    expect((await p.summary('futin/x')).access).toBe('ok');
    expect(pullCalls(calls).map((c) => c.url.split('/pulls/')[1])).toEqual(['362', '363']);
    p.disarm();
  });

  it('reads a transport failure on one PR as base unknown, and asks again once PULL_BASE_RETRY_MS has passed', async () => {
    const { poller: p, calls } = poller([
      [
        '/pulls/362',
        (n) => {
          if (n === 1) throw new TypeError('fetch failed');
          return pull(362, 'main');
        }
      ],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect((await p.summary('futin/x')).access).toBe('ok');
    later(PULL_BASE_RETRY_MS);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(true);
    expect(pullCalls(calls)).toHaveLength(2);
    p.disarm();
  });

  // Not a limit: budget left, no `Retry-After`, a sentence that is not the secondary limit's. The same token just read the issues and comments.
  it('reads a 403 that is not a limit as base unknown, never as a forbidden repo', async () => {
    const { poller: p } = poller([
      ['/pulls/362', { status: 403, body: { message: 'Resource not accessible by integration' }, headers: { 'x-ratelimit-remaining': '4000' } }],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect((await p.summary('futin/x')).access).toBe('ok');
    p.disarm();
  });

  it('reads a vanished PR (404) as base unknown without marking the repo unreadable', async () => {
    const { poller: p } = poller([
      ['/pulls/362', { status: 404, body: { message: 'Not Found' } }],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    expect((await p.summary('futin/x')).access).toBe('ok');
    p.disarm();
  });

  // A `404` is an answer that will not change by itself, and it was asked again on every 15 s sync (#867). The hold-off is per PR: the one beside it is asked.
  it('asks about a PR that answers 404 once per PULL_BASE_RETRY_MS, and still asks about the PR beside it', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', { status: 404, body: { message: 'Not Found' } }],
      ['/pulls/363', pull(363, 'main')],
      [
        '/issues?',
        (n) => ({ status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED), ...(n === 1 ? [] : [issue(267), pr(363, 'Refs #267', MERGED)])] })
      ]
    ]);
    const asked = (): (string | undefined)[] => pullCalls(calls).map((c) => c.url.split('/pulls/')[1]);
    await p.tick();
    expect(asked()).toEqual(['362']);
    later(PULL_BASE_RETRY_MS - 60_000);
    await p.tick();
    expect(asked()).toEqual(['362', '363']);
    expect(p.reviewLifted('futin/x', 267)).toBe(true);
    later(PULL_BASE_RETRY_MS);
    await p.tick();
    expect(asked()).toEqual(['362', '363', '362']);
    p.disarm();
  });

  it('fetches a merged PR’s base at most once across ticks', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', pull(362, 'feature/x')],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    await p.tick();
    await p.tick();
    expect(pullCalls(calls)).toHaveLength(1);
    p.disarm();
  });

  it('makes no pull request for an issue without the in-review label', async () => {
    const { poller: p, calls } = poller([
      ['/pulls/362', pull(362, 'main')],
      ['/issues?', { status: 200, body: [issue(266, { labels: [{ name: 'type:bug' }] }), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(pullCalls(calls)).toHaveLength(0);
    p.disarm();
  });
});

/* What the parked-items view asks (#251): WHICH pull request is open for an issue, and how old that answer is. The age is the last sync that finished, because a
   pull request a session opened since is not in this index yet. */
describe('openPull, pullOpen and syncedAt', () => {
  it('names the open PR that references the issue, and the newest when there are two', async () => {
    const { poller: p } = poller([
      ['/issues?', { status: 200, body: [issue(266), issue(267), pr(370, 'Refs #266', null), pr(374, 'Closes #266', null), pr(371, 'Refs #266', null)] }]
    ]);
    await p.tick();
    expect([p.openPull('futin/x', 266), p.openPull('futin/x', 267)]).toEqual([374, null]);
    p.disarm();
  });

  it('answers null for a PR that closed unmerged and for one that merged', async () => {
    const { poller: p } = poller([
      ['/issues?', { status: 200, body: [issue(266), issue(267), pr(362, 'Refs #266', null, 'closed', MERGED), pr(363, 'Refs #267', MERGED)] }]
    ]);
    await p.tick();
    expect([p.openPull('futin/x', 266), p.openPull('futin/x', 267)]).toEqual([null, null]);
    p.disarm();
  });

  it('pullOpen asks about the pull request itself, whatever it references', async () => {
    const { poller: p } = poller([
      ['/issues?', { status: 200, body: [issue(266), pr(370, 'a run, no reference', null), pr(362, 'Refs #266', null, 'closed', MERGED), pr(363, 'Refs #266', MERGED)] }]
    ]);
    expect(p.pullOpen('futin/x', 370)).toBe(false);
    await p.tick();
    expect([370, 362, 363, 266, 999].map((n) => p.pullOpen('futin/x', n))).toEqual([true, false, false, false, false]);
    expect(p.pullOpen('other/repo', 370)).toBe(false);
    p.disarm();
  });

  it('answers null before the first sync, unlike reviewPullOpen, and for a repo it does not poll', () => {
    const { poller: p } = poller([]);
    expect([p.openPull('futin/x', 266), p.syncedAt('futin/x')]).toEqual([null, null]);
    expect([p.openPull('other/repo', 266), p.syncedAt('other/repo')]).toEqual([null, null]);
  });

  it('syncedAt is when the last sync finished, and a sync that failed does not move it', async () => {
    let down = false;
    const { poller: p } = poller([['/issues?', () => (down ? { status: 500, body: { message: 'boom' } } : { status: 200, body: [issue(266)] })]]);
    const aMoment = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
    const before = Date.now();
    await p.tick();
    const first = p.syncedAt('futin/x') as number;
    expect(first >= before && first <= Date.now()).toBe(true);
    await aMoment();
    down = true;
    await p.tick();
    expect(p.syncedAt('futin/x')).toBe(first);
    down = false;
    await p.tick();
    expect(p.syncedAt('futin/x') as number).toBeGreaterThan(first);
    p.disarm();
  });
});

/* The question behind the second in-review sentence: is a PR that references this issue OPEN right now? `decidingPull`'s first answer, read off the same index
   `reviewLifted` reads, so the two can never disagree about which PRs reference an issue. An unsynced repo answers `true` — the conservative reading, which
   keeps today's sentence and offers no Lift. */
describe('reviewPullOpen', () => {
  it('is true while a referencing PR is open', async () => {
    const { poller: p } = poller([['/issues?', { status: 200, body: [issue(266), pr(370, 'Refs #266', null)] }]]);
    await p.tick();
    expect(p.reviewPullOpen('futin/x', 266)).toBe(true);
    p.disarm();
  });

  it('is false with no referencing PR at all', async () => {
    const { poller: p } = poller([['/issues?', { status: 200, body: [issue(266)] }]]);
    await p.tick();
    expect(p.reviewPullOpen('futin/x', 266)).toBe(false);
    p.disarm();
  });

  it('is false when the only referencing PR closed unmerged', async () => {
    const { poller: p } = poller([['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', null, 'closed', MERGED)] }]]);
    await p.tick();
    expect(p.reviewPullOpen('futin/x', 266)).toBe(false);
    p.disarm();
  });

  it('is false when the latest referencing PR merged into a feature base', async () => {
    const { poller: p } = poller([
      ['/pulls/362', pull(362, 'feature/x')],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewPullOpen('futin/x', 266)).toBe(false);
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    p.disarm();
  });

  it('is false when the referencing PR merged but its base is not learned yet', async () => {
    const { poller: p } = poller([
      ['/pulls/362', { status: 500, body: { message: 'boom' } }],
      ['/issues?', { status: 200, body: [issue(266), pr(362, 'Refs #266', MERGED)] }]
    ]);
    await p.tick();
    expect(p.reviewPullOpen('futin/x', 266)).toBe(false);
    expect(p.reviewLifted('futin/x', 266)).toBe(false);
    p.disarm();
  });

  it('is false for an open PR that references the same number in another repo', async () => {
    const { poller: p } = poller([['/issues?', { status: 200, body: [issue(266), pr(362, 'Closes other/repo#266', null)] }]]);
    await p.tick();
    expect(p.reviewPullOpen('futin/x', 266)).toBe(false);
    p.disarm();
  });

  it('answers per issue: an open PR for 266 says nothing about 267', async () => {
    const { poller: p } = poller([['/issues?', { status: 200, body: [issue(266), issue(267), pr(370, 'Refs #266', null)] }]]);
    await p.tick();
    expect(p.reviewPullOpen('futin/x', 266)).toBe(true);
    expect(p.reviewPullOpen('futin/x', 267)).toBe(false);
    p.disarm();
  });

  it('is true for a repo that never synced', () => {
    const { poller: p } = poller([]);
    expect(p.reviewPullOpen('futin/x', 266)).toBe(true);
  });

  /* Final review, 2026-11-24: the repo's state exists from the first line of `syncRepo`, and a cold read absorbs page by page — so a cold pagination that
     fails after page 1 leaves the issue cached with its open PR (on page 2) never indexed. Until the first successful sync stamps `polledAt`, the index is
     partial and the answer stays the conservative `true`; once it is stamped, the index is whole and the answer is the index's. */
  it('stays true while the cold pagination has not finished — the issue on page 1, its PR never read', async () => {
    const NEXT = '<https://api.github.com/repos/futin/x/issues?page=2>; rel="next"';
    const { poller: p } = poller([
      ['/issues?', (n) => (n === 1 ? { status: 200, body: [issue(266)], headers: { link: NEXT } } : { status: 500, body: { message: 'boom' } })]
    ]);
    await p.tick();
    expect(p.issue('futin/x', 266)).toBeDefined();
    expect(p.reviewPullOpen('futin/x', 266)).toBe(true);
    p.disarm();
  });

  it('answers from the index once a cold pagination completes — page 2 brings no referencing PR', async () => {
    const NEXT = '<https://api.github.com/repos/futin/x/issues?page=2>; rel="next"';
    const { poller: p } = poller([['/issues?', (n) => (n === 1 ? { status: 200, body: [issue(266)], headers: { link: NEXT } } : { status: 200, body: [issue(267)] })]]);
    await p.tick();
    expect(p.issue('futin/x', 267)).toBeDefined();
    expect(p.reviewPullOpen('futin/x', 266)).toBe(false);
    p.disarm();
  });
});

describe('executeOnOrigin', () => {
  const REPO = 'futin/x';
  const REFS = '/git/matching-refs/';
  const refCalls = (calls: Call[]): Call[] => calls.filter((c) => c.url.includes(REFS));
  const refs = (...names: string[]): Record<string, unknown>[] =>
    names.map((name) => ({ ref: `refs/heads/${name}`, object: { sha: 'a'.repeat(40), type: 'commit' } }));
  const issues = (...rows: Record<string, unknown>[]): [string, Canned] => ['/issues?', { status: 200, body: rows }];
  const LIMIT: Canned = { status: 403, body: { message: 'rate limited' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9999999999' } };
  const NEXT = '<https://api.github.com/repos/futin/x/git/matching-refs/heads/execute/?page=2>; rel="next"';

  it('reads only refs that are exactly execute/<digits>', async () => {
    const { poller: p } = poller([
      [REFS, { status: 200, body: refs('execute/266', 'execute/2660', 'execute/task-3', 'execute/267/x') }],
      issues(issue(266), issue(267), issue(3))
    ]);
    await p.tick();
    expect(p.executeOnOrigin(REPO, 266)).toBe(true);
    expect(p.executeOnOrigin(REPO, 267)).toBe(false);
    expect(p.executeOnOrigin(REPO, 3)).toBe(false);
    p.disarm();
  });

  it('reads an empty list as "not on origin", and a repo never synced as unknown', async () => {
    const { poller: p } = poller([[REFS, { status: 200, body: [] }], issues(issue(266))]);
    expect(p.executeOnOrigin(REPO, 266)).toBeNull();
    await p.tick();
    expect(p.executeOnOrigin(REPO, 266)).toBe(false);
    p.disarm();
  });

  it.each([
    ['its PR is open', [issue(266), pr(370, 'Refs #266', null)]],
    ['it is closed', [issue(266, { state: 'closed' })]],
    ['its review is lifted', [issue(266), pr(362, 'Refs #266', MERGED)]],
    ['no issue has the label', [issue(266, { labels: [{ name: 'type:bug' }] })]]
  ])('asks nothing when %s', async (_name, rows) => {
    const { poller: p, calls } = poller([['/pulls/362', pull(362, 'main')], issues(...rows)]);
    await p.tick();
    expect(p.issue(REPO, 266)).toBeDefined();
    expect(refCalls(calls)).toEqual([]);
    expect(p.executeOnOrigin(REPO, 266)).toBeNull();
    p.disarm();
  });

  it('asks once per sync however many issues are flagged', async () => {
    const { poller: p, calls } = poller([[REFS, { status: 200, body: refs('execute/266') }], issues(issue(266), issue(267))]);
    await p.tick();
    expect(refCalls(calls)).toHaveLength(1);
    await p.tick();
    expect(refCalls(calls)).toHaveLength(2);
    p.disarm();
  });

  it('sends the last ETag, and keeps the answer on a 304', async () => {
    const { poller: p, calls } = poller([
      [REFS, (n) => (n === 1 ? { status: 200, body: refs('execute/266'), headers: { etag: '"r1"' } } : { status: 304 })],
      issues(issue(266), issue(267))
    ]);
    await p.tick();
    await p.tick();
    expect(refCalls(calls).map((c) => c.ifNoneMatch)).toEqual([null, '"r1"']);
    expect(p.executeOnOrigin(REPO, 266)).toBe(true);
    expect(p.executeOnOrigin(REPO, 267)).toBe(false);
    p.disarm();
  });

  // A `304` on page 1 says nothing about page 2, so a paged answer keeps no ETag.
  it('follows the pages, and sends no ETag after an answer of more than one', async () => {
    const { poller: p, calls } = poller([
      ['page=2', { status: 200, body: refs('execute/267') }],
      [REFS, { status: 200, body: refs('execute/266'), headers: { etag: '"r1"', link: NEXT } }],
      issues(issue(266), issue(267))
    ]);
    await p.tick();
    expect(p.executeOnOrigin(REPO, 267)).toBe(true);
    await p.tick();
    expect(refCalls(calls).map((c) => c.ifNoneMatch)).toEqual([null, null, null, null]);
    p.disarm();
  });

  it.each([
    ['a 500', { status: 500, body: { message: 'boom' } }],
    ['a 200 that is not a list', { status: 200, body: { message: 'odd' } }],
    ['a 200 whose second page fails', { status: 200, body: [], headers: { link: NEXT } }]
  ] as [string, Canned][])('goes back to unknown on %s, with access and the label bootstrap untouched', async (_name, bad) => {
    let failing = false;
    const project = githubProject();
    const { fetch, calls } = fakeFetch([
      ['page=2', { status: 500, body: { message: 'boom' } }],
      [REFS, () => (failing ? bad : { status: 200, body: refs('execute/266'), headers: { etag: '"r1"' } })],
      // The bootstrap is still owed on the failing sync: the first `/labels` read fails.
      ['/labels', (n) => (n === 1 ? { status: 500, body: {} } : LABELS_PRESENT)],
      issues(issue(266))
    ]);
    const p = new TrackerPollerService(registryOf(project), new GithubClient(fetch), fakeSyncStore().repo);
    await p.tick();
    expect(p.executeOnOrigin(REPO, 266)).toBe(true);
    const before = labelCalls(calls).length;

    // Past the label hold-off (#867), so the owed bootstrap is asked for again on the very sync whose branch read fails.
    let at = Date.now() + LABELS_RETRY_MS;
    const now = jest.spyOn(Date, 'now').mockImplementation(() => at);
    failing = true;
    await p.tick();
    expect(p.executeOnOrigin(REPO, 266)).toBeNull();
    expect((await p.summary(REPO)).access).toBe('ok');
    expect((await p.summary(REPO)).detail).toBeNull();
    expect(labelCalls(calls).length).toBeGreaterThan(before);

    // Held off like every other refused request (#867): unknown and not asked, until the hold-off ends.
    failing = false;
    const asked = refCalls(calls).length;
    at += EXECUTE_REFS_RETRY_MS - 1;
    await p.tick();
    expect(refCalls(calls)).toHaveLength(asked);
    expect(p.executeOnOrigin(REPO, 266)).toBeNull();

    // Then asked again, unconditionally: the ETag went with the answer it named.
    at += 1;
    await p.tick();
    expect(p.executeOnOrigin(REPO, 266)).toBe(true);
    expect(refCalls(calls).at(-1)?.ifNoneMatch).toBeNull();
    p.disarm();
    now.mockRestore();
  });

  it.each([
    ['page 1', [[REFS, LIMIT]]],
    ['page 2', [['page=2', LIMIT], [REFS, { status: 200, body: [], headers: { link: NEXT } }]]]
  ] as [string, [string, Canned][]][])('records a limit on %s, answers unknown and spends nothing on labels', async (_name, rules) => {
    const { poller: p, calls } = poller([...rules, issues(issue(266))]);
    await p.tick();
    expect((await p.summary(REPO)).access).toBe('rate-limited');
    expect(p.executeOnOrigin(REPO, 266)).toBeNull();
    expect(labelCalls(calls)).toHaveLength(0);
    p.disarm();
  });

  it('forgets a good answer when a later read is limited: a failed read never says "not on origin"', async () => {
    const { poller: p } = poller([[REFS, (n) => (n === 1 ? { status: 200, body: [] } : LIMIT)], issues(issue(266))]);
    await p.tick();
    expect(p.executeOnOrigin(REPO, 266)).toBe(false);
    await p.tick();
    expect(p.executeOnOrigin(REPO, 266)).toBeNull();
    p.disarm();
  });

  it('forgets the answer once nothing needs it, so an item flagged later never reads an old one', async () => {
    const closed = pr(370, 'Refs #266', null, 'closed', '2026-10-26T00:00:00Z');
    const seen: (boolean | null)[] = [];
    const { poller: p } = poller([
      [REFS, (n) => (n === 1 ? { status: 200, body: refs('execute/266') } : { status: 500, body: {} })],
      ['/issues?', (n) => ({ status: 200, body: n === 1 ? [issue(266)] : n === 2 ? [pr(370, 'Refs #266', null)] : [closed] })]
    ]);
    for (let i = 0; i < 3; i++) {
      await p.tick();
      seen.push(p.executeOnOrigin(REPO, 266));
    }
    expect(p.reviewPullOpen(REPO, 266)).toBe(false);
    expect(seen).toEqual([true, null, null]);
    p.disarm();
  });

  /* The set answers only for the issues it was read for. #267 is flagged by a write absorbed between two syncs, so its push may be newer than the read: absent
     from the set says nothing about it, until a read made while it was flagged does — a `304` counts as one. */
  it('answers unknown for an issue flagged after the read, and false once a read covers it, a 304 included', async () => {
    const { poller: p } = poller([
      [REFS, (n) => (n === 1 ? { status: 200, body: [], headers: { etag: '"r1"' } } : { status: 304 })],
      ['/issues?', (n) => ({ status: 200, body: n === 1 ? [issue(266), issue(267, { labels: [] })] : [issue(267)] })]
    ]);
    await p.tick();
    p.absorbIssue(REPO, issue(267) as unknown as GithubIssue);
    expect(p.reviewPullOpen(REPO, 267)).toBe(false);
    expect(p.executeOnOrigin(REPO, 266)).toBe(false);
    expect(p.executeOnOrigin(REPO, 267)).toBeNull();
    await p.tick();
    expect(p.executeOnOrigin(REPO, 267)).toBe(false);
    p.disarm();
  });

  /* A sync that ends before the refs read has not read origin, whatever ended it: the older set would go on saying "not on origin" of a branch pushed since,
     for as long as the earlier read keeps failing. #267 is flagged by the failing sync itself; #266 was in the old set's question. */
  const claimOn = (number: number): Record<string, unknown> => {
    const at = '2026-10-19T00:00:00Z';
    const counters = { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 };
    const body = renderClaim({ v: 1, session: 'A', host: 'linux', phase: 'execute', at, heartbeat: at, counters });
    const issue_url = `https://api.github.com/repos/futin/x/issues/${number}`;
    return { id: 10, issue_url, body, html_url: '', user: { login: 'futin' }, created_at: at, updated_at: at };
  };
  it.each([
    ['the repo-wide comments read fails', [['/issues/comments?', (n) => (n === 1 ? { status: 200, body: [] } : { status: 500, body: {} })]]],
    [
      'one claimed issue’s comments read fails',
      [
        ['/issues/comments?', { status: 200, body: [claimOn(31)] }],
        ['/issues/31/comments', (n) => (n === 1 ? { status: 200, body: [claimOn(31)] } : { status: 500, body: {} })]
      ]
    ],
    ['the base read is limited', [['/pulls/362', LIMIT]]]
  ] as [string, [string, Canned | ((call: number) => Canned)][]][])('answers unknown, never "not on origin", when %s before the refs read', async (_name, rules) => {
    const { poller: p, calls } = poller([
      ...rules,
      [REFS, { status: 200, body: [] }],
      ['/issues?', (n) => ({ status: 200, body: n === 1 ? [issue(266)] : [issue(266), issue(267), issue(40), pr(362, 'Refs #40', MERGED)] })]
    ]);
    await p.tick();
    expect(p.executeOnOrigin(REPO, 266)).toBe(false);
    await p.tick();
    expect(refCalls(calls)).toHaveLength(1);
    expect(p.reviewPullOpen(REPO, 267)).toBe(false);
    expect(p.executeOnOrigin(REPO, 267)).toBeNull();
    expect(p.executeOnOrigin(REPO, 266)).toBeNull();
    p.disarm();
  });

  /* Both callers of `mapIssue`: `list` draws the card, `find` answers `plan` and `dispatch`. One that forgets the poller's answer says a different thing. */
  it('reaches the item the same way through GithubSource.list and GithubSource.find', async () => {
    const root = githubProject();
    const at = '2026-10-19T00:00:00Z';
    const claim = renderClaim({
      v: 1,
      session: 'A',
      host: 'aj_macbook',
      phase: 'execute',
      at,
      heartbeat: at,
      counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
      released: { at, reason: 'stopped', by: 'A' }
    });
    const issue_url = 'https://api.github.com/repos/futin/x/issues/266';
    const comment = { id: 10, issue_url, body: claim, html_url: '', user: { login: 'futin' }, created_at: at, updated_at: at };
    const { poller: p, client } = poller([[REFS, { status: 200, body: [] }], ['/issues/comments?', { status: 200, body: [comment] }], issues(issue(266))], root);
    await p.tick();
    const project = { name: 'p0', path: root, createdAt: '2026-08-26T00:00:00.000Z' };
    const source = new GithubSource(p, client, { get: () => null } as unknown as DispatchRecordsService);
    const listed = (await source.list(project, { kind: 'github', repo: REPO })).items.find((i) => i.id === '#266');
    const found = await source.find('gh:futin/x#266', { projects: [project] } as unknown as Parameters<GithubSource['find']>[1]);
    p.disarm();
    expect(listed?.reviewWork).toEqual({ host: 'aj_macbook', onOrigin: false });
    expect(found?.reviewWork).toEqual({ host: 'aj_macbook', onOrigin: false });
  });
});

describe('end to end — the #266 shape through GithubSource.list', () => {
  /* An issue rejected while still labelled (#995): the poller asks nothing about a closed issue, and the rung it would answer for does not speak on one, so
     the Archive card's capture is offered rather than blocked behind a sentence with a fact missing and no Lift to clear it. */
  it('does not block the capture of a rejected issue still labelled in-review, and reads no refs for it', async () => {
    const root = githubProject();
    const { poller: p, client, calls } = poller([['/issues?', { status: 200, body: [issue(266, { state: 'closed', state_reason: 'not_planned' })] }]], root);
    await p.tick();
    const source = new GithubSource(p, client, { get: () => null } as unknown as DispatchRecordsService);
    const { items } = await source.list({ name: 'p0', path: root, createdAt: '2026-08-26T00:00:00.000Z' }, { kind: 'github', repo: 'futin/x' });
    p.disarm();

    const rejected = items.find((i) => i.id === '#266');
    expect(rejected?.section).toBe('out-of-scope');
    expect(deriveAction(rejected!)).toBe('capture');
    expect(inReviewBlock(rejected!)).toBeNull();
    expect(calls.filter((c) => c.url.includes('/git/matching-refs/'))).toEqual([]);
  });

  it('drops inReview once a Refs PR merged into the default branch, so no gate refuses', async () => {
    const root = githubProject();
    const { poller: p, client } = poller(
      [
        ['/pulls/362', pull(362, 'main')],
        ['/issues?', { status: 200, body: [issue(266), issue(31), pr(362, 'Partial fix.\n\nRefs #266', MERGED)] }]
      ],
      root
    );
    await p.tick();
    const source = new GithubSource(p, client, { get: () => null } as unknown as DispatchRecordsService);
    const { items } = await source.list({ name: 'p0', path: root, createdAt: '2026-08-26T00:00:00.000Z' }, { kind: 'github', repo: 'futin/x' });
    p.disarm();

    const lifted = items.find((i) => i.id === '#266');
    const kept = items.find((i) => i.id === '#31');
    expect(lifted).toBeDefined();
    expect('inReview' in (lifted ?? {})).toBe(false);
    expect(inReviewBlock(lifted!)).toBeNull();
    // The control: the same label with no merged PR behind it still blocks.
    expect(kept?.inReview).toBe(true);
    expect(inReviewBlock(kept!)).not.toBeNull();
  });

  /* The other half of the derivation: an in-review issue that no open PR references lists with `inReviewNoPr`, one whose PR is open lists without it. This is
     the case that fails if a `GithubSource` caller forgets to pass the poller's answer — `mapIssue`'s default is "a PR is open". */
  it('flags an in-review issue that no open PR references, and not one whose PR is open', async () => {
    const root = githubProject();
    const { poller: p, client } = poller([['/issues?', { status: 200, body: [issue(214), issue(31), pr(370, 'Fixes #31', null)] }]], root);
    await p.tick();
    const source = new GithubSource(p, client, { get: () => null } as unknown as DispatchRecordsService);
    const { items } = await source.list({ name: 'p0', path: root, createdAt: '2026-08-26T00:00:00.000Z' }, { kind: 'github', repo: 'futin/x' });
    p.disarm();

    const stale = items.find((i) => i.id === '#214');
    const open = items.find((i) => i.id === '#31');
    expect(stale?.inReview).toBe(true);
    expect(stale?.inReviewNoPr).toBe(true);
    expect(open?.inReview).toBe(true);
    expect('inReviewNoPr' in (open ?? {})).toBe(false);
  });
});
