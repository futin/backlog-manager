import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GITHUB_TIMEOUT_MS, GithubClient } from '../../server/src/tracker/github.client';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { ACTIONS_CONCURRENCY, ACTIONS_RETRY_MS, PR_TTL_MS, PullRequestsService } from '../../server/src/tracker/pulls.service';
import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { fakeSyncStore, type FakeSyncStore } from '../helpers/tracker-sync';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { CHECKS_REFUSED, FAKE_REPO, FakeGithub } from '../helpers/github';
import { makeProject } from '../helpers/store';
import type { RegistryService } from '../../server/src/registry/registry.service';
import { PR_UPDATING_MS, type PrRepoView, type PullRequestRow } from '../../shared/types';
import type { FakePr } from '../helpers/github';

/**
 * `PullRequestsService` (Plan B, task 3) — the PRs page's per-repo, on-demand cache. It has no timer: a read happens only inside `list()` (and, from task 4,
 * a write), an entry younger than `PR_TTL_MS` is served without a request, and a failure keeps the last answer and its age.
 *
 * Fixtures discriminate: three registered projects — `futin/x` twice (two checkouts of one repo) and `futin/y` — with PRs #7 and #9 on `futin/x` and #12 on
 * `futin/y`, each with its own title, head, SHA, author and `updatedAt` (the fake derives all of them from repo and number). A view that merged two repos,
 * or listed `futin/x` once per checkout, cannot pass.
 *
 * The clock is `Date.now` under a spy, as in `tracker-failure-verdict.test.ts`, because the poller's `secondaryUntil` reads it; `list(now)` is passed the
 * same value so the two agree.
 */

const NOW = 1_700_000_000_000;
const dirs: string[] = [];
let clock = NOW;
const savedToken = process.env[GITHUB_TOKEN_ENV];

beforeEach(() => {
  process.env[GITHUB_TOKEN_ENV] = 'tok';
  clock = NOW;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});

afterEach(() => {
  jest.restoreAllMocks();
  if (savedToken === undefined) delete process.env[GITHUB_TOKEN_ENV];
  else process.env[GITHUB_TOKEN_ENV] = savedToken;
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function githubProject(repo: string): string {
  const root = makeProject('prs-cache', [], JSON.stringify({ kind: 'github', repo }));
  dirs.push(root);
  return root;
}

/** A registry over these paths, answering both the poller's `load()` and the routes' `read()`. */
function registryOf(...paths: string[]): RegistryService {
  const value = { projects: paths.map((path, i) => ({ name: `p${i}`, path, createdAt: '2026-08-26T00:00:00.000Z' })) };
  return { load: () => value, read: () => ({ source: 'file', value }) } as unknown as RegistryService;
}

interface Rig {
  gh: FakeGithub;
  store: FakeSyncStore;
  poller: TrackerPollerService;
  prs: PullRequestsService;
  paths: { x1: string; x2: string; y: string };
}

/** `futin/x` registered twice and `futin/y` once; #7 then #9 on `futin/x` (so #9 is the newer), #12 on `futin/y`. One client, as the module provides. */
function rig(): Rig {
  const gh = new FakeGithub();
  gh.addPr(FAKE_REPO, { number: 7 });
  gh.addPr(FAKE_REPO, { number: 9 });
  gh.addPr('futin/y', { number: 12 });
  const paths = { x1: githubProject(FAKE_REPO), x2: githubProject(FAKE_REPO), y: githubProject('futin/y') };
  const registry = registryOf(paths.x1, paths.x2, paths.y);
  const store = fakeSyncStore();
  const client = new GithubClient(gh.fetch);
  const poller = new TrackerPollerService(registry, client, store.repo);
  return { gh, store, poller, prs: new PullRequestsService(registry, client, poller), paths };
}

function view(repos: PrRepoView[], repo: string): PrRepoView {
  const found = repos.find((r) => r.repo === repo);
  if (found === undefined) throw new Error(`no view for ${repo}`);
  return found;
}

const numbers = (v: PrRepoView): number[] => v.prs.map((p) => p.number);
const lists = (gh: FakeGithub, repo?: string): number => gh.graphqlCalls('PullRequests', repo).length;
const C = 'c'.repeat(40);

/** The fake's own PR, so a case can read the head SHA it was given or move it the way GitHub's asynchronous update-branch does. */
function fakePr(gh: FakeGithub, repo: string, number: number): FakePr {
  const found = gh.pulls.get(repo)?.find((p) => p.number === number);
  if (found === undefined) throw new Error(`no fake PR ${repo}#${number}`);
  return found;
}

/** Let every request a call has started reach the fake. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('PullRequestsService.list', () => {
  it('lists each repo once', async () => {
    const { gh, prs } = rig();
    const out = await prs.list(NOW);

    expect(out.token).toBe(true);
    expect(out.repos.map((r) => r.repo)).toEqual([FAKE_REPO, 'futin/y']);
    const x = view(out.repos, FAKE_REPO);
    expect(numbers(x)).toEqual([9, 7]);
    expect(x.prs.map((p) => p.title)).toEqual(['futin/x change 9', 'futin/x change 7']);
    expect(x).toMatchObject({ access: 'ok', detail: null, syncOff: null, total: 2, truncated: false, polledAt: new Date(NOW).toISOString() });
    const y = view(out.repos, 'futin/y');
    expect(numbers(y)).toEqual([12]);
    expect(y.prs[0].head).toBe('feature/y-12');
    expect(y.prs[0].headSha).not.toBe(x.prs[0].headSha);
    expect(lists(gh)).toBe(2);
    expect(lists(gh, FAKE_REPO)).toBe(1);
    expect(lists(gh, 'futin/y')).toBe(1);
  });

  it('serves fresh entries without a request, and re-reads at the TTL', async () => {
    const { gh, prs } = rig();
    expect(PR_TTL_MS).toBe(60_000);
    await prs.list(NOW);

    clock = NOW + 59_000;
    const served = await prs.list(clock);
    expect(lists(gh)).toBe(2);
    expect(view(served.repos, FAKE_REPO).polledAt).toBe(new Date(NOW).toISOString());

    clock = NOW + 60_000;
    const reread = await prs.list(clock);
    expect(lists(gh, FAKE_REPO)).toBe(2);
    expect(lists(gh, 'futin/y')).toBe(2);
    expect(view(reread.repos, FAKE_REPO).polledAt).toBe(new Date(NOW + 60_000).toISOString());
  });

  it('shares one in-flight query per repo between concurrent reads', async () => {
    const { gh, prs } = rig();
    const release = gh.holdAnswers();
    const pending = [prs.list(NOW), prs.list(NOW), prs.list(NOW)];
    // Let every call reach the fake before anything answers.
    await new Promise((resolve) => setImmediate(resolve));
    expect(lists(gh)).toBe(2);
    release();
    const answers = await Promise.all(pending);

    expect(lists(gh)).toBe(2);
    for (const out of answers) {
      expect(numbers(view(out.repos, FAKE_REPO))).toEqual([9, 7]);
      expect(numbers(view(out.repos, 'futin/y'))).toEqual([12]);
    }
  });

  it('makes no read without a request — the service owns no timer', () => {
    jest.useFakeTimers();
    try {
      const { gh } = rig();
      jest.advanceTimersByTime(10 * 60_000);
      expect(gh.graphqlCalls()).toHaveLength(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('answers token: false with no repos and no request when there is no token', async () => {
    delete process.env[GITHUB_TOKEN_ENV];
    const { gh, prs } = rig();
    expect(await prs.list(NOW)).toEqual({ token: false, repos: [] });
    expect(gh.calls).toHaveLength(0);
  });

  it('keeps the last answer and its age when a read fails', async () => {
    const { gh, prs } = rig();
    await prs.list(NOW);

    gh.failNext = { fragment: '/graphql', status: 502, message: 'Bad gateway', repo: FAKE_REPO };
    clock = NOW + 60_000;
    const out = await prs.list(clock);

    const x = view(out.repos, FAKE_REPO);
    expect(numbers(x)).toEqual([9, 7]);
    expect(x.polledAt).toBe(new Date(NOW).toISOString());
    expect(x.access).toBe('error');
    expect(x.detail).toBe('Bad gateway');
    const y = view(out.repos, 'futin/y');
    expect(y).toMatchObject({ access: 'ok', polledAt: new Date(NOW + 60_000).toISOString() });
    expect(numbers(y)).toEqual([12]);
  });

  it('a failed read counts against the TTL too, so a failing repo is not re-read on every GET', async () => {
    const { gh, prs } = rig();
    gh.failNext = { fragment: '/graphql', status: 502, message: 'Bad gateway', repo: FAKE_REPO };
    const first = await prs.list(NOW);
    expect(view(first.repos, FAKE_REPO)).toMatchObject({ access: 'error', polledAt: null });

    clock = NOW + 30_000;
    await prs.list(clock);
    expect(lists(gh, FAKE_REPO)).toBe(1);
    expect(lists(gh, 'futin/y')).toBe(1);

    clock = NOW + 60_000;
    const retried = await prs.list(clock);
    expect(lists(gh, FAKE_REPO)).toBe(2);
    expect(view(retried.repos, FAKE_REPO)).toMatchObject({ access: 'ok', polledAt: new Date(NOW + 60_000).toISOString() });
  });

  it('a rate limit sleeps that one repo until its reset', async () => {
    const { gh, prs } = rig();
    const reset = NOW / 1000 + 900;
    gh.failNext = {
      fragment: '/graphql',
      repo: FAKE_REPO,
      graphqlError: { type: 'RATE_LIMITED', message: 'API rate limit exceeded' },
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }
    };
    const first = await prs.list(NOW);
    const x = view(first.repos, FAKE_REPO);
    expect(x.access).toBe('rate-limited');
    expect(x.detail).toBe(`rate limit reached — resets ${new Date(reset * 1000).toISOString()}`);
    expect(x.prs).toEqual([]);
    expect(x.polledAt).toBeNull();

    clock = NOW + 120_000;
    const later = await prs.list(clock);
    expect(lists(gh, FAKE_REPO)).toBe(1);
    expect(lists(gh, 'futin/y')).toBe(2);
    expect(view(later.repos, FAKE_REPO)).toMatchObject({ access: 'rate-limited', detail: x.detail });

    // Past the reset the repo is read again.
    clock = reset * 1000 + 1;
    const woken = await prs.list(clock);
    expect(lists(gh, FAKE_REPO)).toBe(2);
    expect(view(woken.repos, FAKE_REPO)).toMatchObject({ access: 'ok', detail: null });
    expect(numbers(view(woken.repos, FAKE_REPO))).toEqual([9, 7]);
  });

  it("a secondary limit on a PR read sleeps the poller's repo too", async () => {
    const { gh, poller, prs } = rig();
    gh.failNext = { fragment: '/graphql', status: 403, message: 'You have exceeded a secondary rate limit', repo: FAKE_REPO };
    const out = await prs.list(NOW);
    expect(view(out.repos, FAKE_REPO).access).toBe('rate-limited');
    expect(poller.secondaryUntil(FAKE_REPO)).toBe(NOW + 60_000);
    expect(poller.secondaryUntil('futin/y')).toBeNull();

    clock = NOW + 30_000;
    await poller.tick();
    expect(gh.matching(`/repos/${FAKE_REPO}/`)).toHaveLength(0);
    expect(gh.matching('/repos/futin/y/issues?')).toHaveLength(1);
    poller.disarm();

    // And the PR cache itself makes no request for the repo inside the backoff.
    clock = NOW + 59_000;
    await prs.list(clock);
    expect(lists(gh, FAKE_REPO)).toBe(1);
  });

  it("a secondary limit the poller met sleeps the PR cache's repo, with the sleep as detail", async () => {
    const { gh, poller, prs } = rig();
    poller.noteSecondary(FAKE_REPO, NOW + 60_000);
    const out = await prs.list(NOW);

    expect(lists(gh, FAKE_REPO)).toBe(0);
    expect(lists(gh, 'futin/y')).toBe(1);
    const x = view(out.repos, FAKE_REPO);
    expect(x).toMatchObject({ access: 'rate-limited', prs: [], total: 0, truncated: false, polledAt: null });
    expect(x.detail).toContain(new Date(NOW + 60_000).toISOString());
  });

  it('carries sync off as a field, not a filter', async () => {
    const { prs, store } = rig();
    store.set('futin/y', 'off');
    const out = await prs.list(NOW);

    const y = view(out.repos, 'futin/y');
    expect(y.syncOff).toBe('sync is off for futin/y — turn it on in GitHub › Settings');
    expect(numbers(y)).toEqual([12]);
    expect(view(out.repos, FAKE_REPO).syncOff).toBeNull();
  });

  it('reads the sync setting once per list, however many repos are registered', async () => {
    const { prs, store } = rig();
    const readAll = jest.spyOn(store.repo, 'readAll');
    const first = await prs.list(NOW);
    expect(first.repos.map((r) => r.repo)).toEqual([FAKE_REPO, 'futin/y']);
    expect(readAll).toHaveBeenCalledTimes(1);

    // Inside the TTL: no GitHub read, and still exactly one more setting read rather than one per repo.
    clock = NOW + 1_000;
    await prs.list(clock);
    expect(readAll).toHaveBeenCalledTimes(2);
  });

  it('a forced refresh of every repo reads the sync setting once too', async () => {
    const { gh, prs, store } = rig();
    const readAll = jest.spyOn(store.repo, 'readAll');
    const out = await prs.forceRefresh(null, NOW);
    expect(out.repos).toHaveLength(2);
    expect(lists(gh)).toBe(2);
    expect(readAll).toHaveBeenCalledTimes(1);
  });

  it('reports a repo switched off while its GitHub read was still out', async () => {
    const { gh, prs, store } = rig();
    const release = gh.holdAnswers();
    const pending = prs.list(NOW);
    await settle();
    expect(lists(gh)).toBe(2);
    store.set('futin/y', 'off');
    release();

    const out = await pending;
    expect(view(out.repos, 'futin/y').syncOff).toBe('sync is off for futin/y — turn it on in GitHub › Settings');
    expect(view(out.repos, FAKE_REPO).syncOff).toBeNull();
  });

  it('a down store refuses the list, with the GitHub reads already made and cached', async () => {
    const { gh, prs, store } = rig();
    store.down();
    await expect(prs.list(NOW)).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(lists(gh, FAKE_REPO)).toBe(1);
    expect(lists(gh, 'futin/y')).toBe(1);

    store.up();
    clock = NOW + 1_000;
    const out = await prs.list(clock);
    expect(lists(gh)).toBe(2);
    expect(numbers(view(out.repos, FAKE_REPO))).toEqual([9, 7]);
    expect(numbers(view(out.repos, 'futin/y'))).toEqual([12]);
  });

  it('never reads the sync setting when no GitHub project is registered, so a down store cannot refuse the empty list', async () => {
    const files = makeProject('prs-cache-files', []);
    dirs.push(files);
    const registry = registryOf(files);
    const store = fakeSyncStore();
    const client = new GithubClient(new FakeGithub().fetch);
    const prs = new PullRequestsService(registry, client, new TrackerPollerService(registry, client, store.repo));
    store.down();
    const readAll = jest.spyOn(store.repo, 'readAll');
    expect(await prs.list(NOW)).toEqual({ token: true, repos: [] });
    expect(readAll).not.toHaveBeenCalled();
  });

  it('says when GitHub had more open PRs than one page', async () => {
    const { gh, prs } = rig();
    for (let n = 100; n < 239; n++) gh.addPr('futin/y', { number: n });
    const out = await prs.list(NOW);

    const y = view(out.repos, 'futin/y');
    expect(y.total).toBe(140);
    expect(y.prs).toHaveLength(100);
    expect(y.truncated).toBe(true);
    expect(view(out.repos, FAKE_REPO)).toMatchObject({ total: 2, truncated: false });
  });

  it("offers only the repo's allowed merge methods, in MERGE_METHODS order", async () => {
    const { gh, prs } = rig();
    gh.setRepoSettings(FAKE_REPO, { squashMergeAllowed: false, autoMergeAllowed: false });
    const out = await prs.list(NOW);

    expect(view(out.repos, FAKE_REPO)).toMatchObject({ methods: ['merge', 'rebase'], autoMergeAllowed: false });
    expect(view(out.repos, 'futin/y')).toMatchObject({ methods: ['squash', 'merge', 'rebase'], autoMergeAllowed: true });
  });

  it('a token that may not read checks keeps the repo readable: access ok, every row with checks unknown, the refusal as checksDetail', async () => {
    // The lookout case (2026-11-02): a fine-grained PAT without `Checks`/`Commit statuses` on a private repo. The list is whole but for the rollups,
    // and a repo that is readable must not be reported `forbidden` — that hid it from the PRs page and listed it under "Not readable".
    const { gh, prs } = rig();
    gh.refuseChecks = true;
    const { repos } = await prs.list(NOW);
    const x = view(repos, FAKE_REPO);
    expect(x.access).toBe('ok');
    expect(x.detail).toBeNull();
    expect(numbers(x)).toEqual([9, 7]);
    expect(x.prs.map((p) => p.checks)).toEqual(['unknown', 'unknown']);
    expect(x.checksDetail).toBe(CHECKS_REFUSED);
    expect(x.polledAt).toBe(new Date(NOW).toISOString());
    expect(view(repos, 'futin/y').checksDetail).toBe(CHECKS_REFUSED);
  });

  it('checksDetail is null while every check reads, and clears again once the token can read them', async () => {
    const { gh, prs } = rig();
    expect(view((await prs.list(NOW)).repos, FAKE_REPO).checksDetail).toBeNull();
    gh.refuseChecks = true;
    clock = NOW + PR_TTL_MS;
    expect(view((await prs.list(clock)).repos, FAKE_REPO).checksDetail).toBe(CHECKS_REFUSED);
    gh.refuseChecks = false;
    clock = NOW + 2 * PR_TTL_MS;
    expect(view((await prs.list(clock)).repos, FAKE_REPO).checksDetail).toBeNull();
  });
});

describe('PullRequestsService.splice', () => {
  it('replaces, adds and removes one cached row, leaving the other repo alone', async () => {
    const { gh, prs } = rig();
    const before = await prs.list(NOW);
    const x = view(before.repos, FAKE_REPO);
    const y = view(before.repos, 'futin/y');

    const seven = x.prs.find((p) => p.number === 7) as PullRequestRow;
    prs.splice(FAKE_REPO, { ...seven, title: 'renamed seven' }, 7);
    const twenty: PullRequestRow = { ...seven, number: 20, title: 'futin/x change 20', head: 'feature/x-20', updatedAt: '2026-10-02T09:00:00.000Z' };
    prs.splice(FAKE_REPO, twenty, 20);
    prs.splice(FAKE_REPO, null, 9);

    // Served from the cache (inside the TTL): the splices are what the page sees, with no further request.
    clock = NOW + 1_000;
    const after = await prs.list(clock);
    expect(lists(gh)).toBe(2);
    const x2 = view(after.repos, FAKE_REPO);
    expect(numbers(x2)).toEqual([20, 7]);
    expect(x2.prs.find((p) => p.number === 7)?.title).toBe('renamed seven');
    expect(x2).toMatchObject({ total: 2, truncated: false, polledAt: new Date(NOW).toISOString() });
    expect(view(after.repos, 'futin/y')).toEqual(y);
  });

  it('keeps `total` true on a list truncated at 100: a removal counts down, a row GitHub already counted never counts up', async () => {
    const { gh, prs } = rig();
    for (let n = 100; n < 239; n++) gh.addPr('futin/y', { number: n });
    const before = view((await prs.list(NOW)).repos, 'futin/y');
    expect(before).toMatchObject({ total: 140, truncated: true });
    expect(before.prs).toHaveLength(100);
    const shown = new Set(numbers(before));
    // Open on GitHub and counted in its `totalCount`, but past the one page the cache holds.
    const beyond = gh.pulls.get('futin/y')!.find((p) => !shown.has(p.number))!;

    prs.splice('futin/y', null, before.prs[0].number);
    prs.splice('futin/y', { ...before.prs[1], title: 'renamed' }, before.prs[1].number);
    prs.splice('futin/y', { ...before.prs[1], number: beyond.number, title: `futin/y change ${beyond.number}` }, beyond.number);

    const after = view((await prs.list(NOW + 1_000)).repos, 'futin/y');
    expect(after.prs).toHaveLength(100);
    expect(after).toMatchObject({ total: 139, truncated: true });
    expect(lists(gh, 'futin/y')).toBe(1);
  });

  it('a removal of a PR the cache does not hold changes nothing', async () => {
    const { prs } = rig();
    await prs.list(NOW);
    prs.splice(FAKE_REPO, null, 404);
    const out = await prs.list(NOW + 1_000);
    expect(view(out.repos, FAKE_REPO)).toMatchObject({ total: 2 });
    expect(numbers(view(out.repos, FAKE_REPO))).toEqual([9, 7]);
  });
});

describe('PullRequestsService freshness around writes', () => {
  it("an update-branch makes the repo due again at PR_UPDATING_MS, so the page's one re-read after `updating…` reaches GitHub", async () => {
    const { gh, prs } = rig();
    expect(PR_UPDATING_MS).toBe(30_000);
    await prs.list(NOW);
    const seven = fakePr(gh, FAKE_REPO, 7);

    clock = NOW + 5_000;
    const updated = await prs.updateBranch({ repo: FAKE_REPO, number: 7, headSha: seven.headRefOid });
    expect(updated).toMatchObject({ ok: true, status: 202 });
    // The write's own re-read spliced the head GitHub reported then; GitHub's asynchronous merge lands afterwards and moves it again.
    const spliced = seven.headRefOid;
    seven.headRefOid = C;

    // Inside the update's window the entry is still served as it is: no list query, the spliced head.
    clock = NOW + 20_000;
    const early = view((await prs.list(clock)).repos, FAKE_REPO);
    expect(lists(gh, FAKE_REPO)).toBe(1);
    expect(early.prs.find((p) => p.number === 7)?.headSha).toBe(spliced);

    // At the update's mark — 35 s after the list read, well inside the 60 s TTL — the repo is read again and shows the head GitHub moved to.
    clock = NOW + 5_000 + PR_UPDATING_MS;
    const due = view((await prs.list(clock)).repos, FAKE_REPO);
    expect(lists(gh, FAKE_REPO)).toBe(2);
    expect(lists(gh, 'futin/y')).toBe(1);
    expect(due.prs.find((p) => p.number === 7)?.headSha).toBe(C);
    expect(due.polledAt).toBe(new Date(clock).toISOString());
  });

  it('two update-branch writes on one repo keep both due times, so a GET at each mark reads GitHub (#876)', async () => {
    const { gh, prs } = rig();
    await prs.list(NOW);
    const seven = fakePr(gh, FAKE_REPO, 7);
    const nine = fakePr(gh, FAKE_REPO, 9);
    expect(await prs.updateBranch({ repo: FAKE_REPO, number: 7, headSha: seven.headRefOid })).toMatchObject({ ok: true, status: 202 });
    clock = NOW + 20_000;
    expect(await prs.updateBranch({ repo: FAKE_REPO, number: 9, headSha: nine.headRefOid })).toMatchObject({ ok: true, status: 202 });

    clock = NOW + 30_000;
    await prs.list(clock);
    expect(lists(gh, FAKE_REPO)).toBe(2);
    // GitHub finishes #9's update after that read; only a read at #9's own mark can see it.
    nine.headRefOid = C;
    clock = NOW + 50_000;
    const out = view((await prs.list(clock)).repos, FAKE_REPO);
    expect(lists(gh, FAKE_REPO)).toBe(3);
    expect(out.prs.find((p) => p.number === 9)?.headSha).toBe(C);

    // Both marks are answered: nothing is due until the TTL.
    clock = NOW + 51_000;
    await prs.list(clock);
    expect(lists(gh, FAKE_REPO)).toBe(3);
  });

  it("a due read that is discarded for a splice leaves the repo due, so the update's head still reaches the page on the next GET", async () => {
    const { gh, prs } = rig();
    await prs.list(NOW);
    const seven = fakePr(gh, FAKE_REPO, 7);
    const nine = fakePr(gh, FAKE_REPO, 9);

    clock = NOW + 5_000;
    expect(await prs.updateBranch({ repo: FAKE_REPO, number: 7, headSha: seven.headRefOid })).toMatchObject({ ok: true, status: 202 });
    seven.headRefOid = C;

    // The due read goes out, and a merge of ANOTHER PR splices the repo while it is held: the read lands and is dropped.
    clock = NOW + 5_000 + PR_UPDATING_MS;
    const release = gh.holdAnswers('PullRequests');
    const reading = prs.list(clock);
    await settle();
    expect(lists(gh, FAKE_REPO)).toBe(2);
    expect(await prs.merge({ repo: FAKE_REPO, number: 9, method: 'squash', headSha: nine.headRefOid })).toMatchObject({ ok: true, status: 200 });
    release();
    await reading;

    // Still due: the next GET reads again, inside the TTL, and shows the head GitHub moved #7 to.
    clock += 1_000;
    const next = view((await prs.list(clock)).repos, FAKE_REPO);
    expect(lists(gh, FAKE_REPO)).toBe(3);
    expect(next.prs.find((p) => p.number === 7)?.headSha).toBe(C);
    expect(numbers(next)).toEqual([7]);
  });

  it('a list read in flight does not put back a PR a merge spliced out while it was out', async () => {
    const { gh, prs } = rig();
    await prs.list(NOW);
    const seven = fakePr(gh, FAKE_REPO, 7);

    clock = NOW + 60_000;
    // The list query is answered as GitHub stood when it arrived — #7 still open — and delivered only on release.
    const release = gh.holdAnswers('PullRequests');
    const reading = prs.list(clock);
    await settle();
    expect(lists(gh, FAKE_REPO)).toBe(2);

    const merged = await prs.merge({ repo: FAKE_REPO, number: 7, method: 'squash', headSha: seven.headRefOid });
    expect(merged).toMatchObject({ ok: true, status: 200 });
    release();
    const landed = view((await reading).repos, FAKE_REPO);
    expect(numbers(landed)).toEqual([9]);

    // The discarded read still counted as an attempt: the next GET is served, not re-read, and still has no #7.
    clock = NOW + 61_000;
    const later = view((await prs.list(clock)).repos, FAKE_REPO);
    expect(numbers(later)).toEqual([9]);
    expect(lists(gh, FAKE_REPO)).toBe(2);
    // The other repo's read, which no write touched, is stored as usual.
    expect(lists(gh, 'futin/y')).toBe(2);
  });

  it("a repo's first list read, still out when a merge lands, does not put the merged PR on the page (#398)", async () => {
    const { gh, prs } = rig();
    const seven = fakePr(gh, FAKE_REPO, 7);

    // Cold: no entry exists yet. The first list query answers with #7 still open and is delivered only on release.
    const release = gh.holdAnswers('PullRequests');
    const reading = prs.list(NOW);
    await settle();
    expect(lists(gh, FAKE_REPO)).toBe(1);

    const merged = await prs.merge({ repo: FAKE_REPO, number: 7, method: 'squash', headSha: seven.headRefOid });
    expect(merged).toMatchObject({ ok: true, status: 200 });
    release();
    // The read predates the merge, so its rows are dropped: the repo shows nothing read yet rather than a list with the merged #7 in it.
    const landed = view((await reading).repos, FAKE_REPO);
    expect(landed).toMatchObject({ polledAt: null, prs: [] });

    // The next read after the TTL is stored as usual, and GitHub no longer lists #7.
    const later = view((await prs.list(NOW + PR_TTL_MS)).repos, FAKE_REPO);
    expect(numbers(later)).toEqual([9]);
    expect(later.polledAt).toBe(new Date(NOW + PR_TTL_MS).toISOString());
  });

  it("a write's GraphQL rate limit met while a list read is out survives that read's success", async () => {
    const { gh, prs } = rig();
    await prs.list(NOW);

    clock = NOW + 60_000;
    const release = gh.holdAnswers('PullRequests');
    const reading = prs.list(clock);
    await settle();

    const reset = Math.floor(clock / 1000) + 600;
    gh.failNext = {
      fragment: '/graphql',
      repo: FAKE_REPO,
      operation: 'PullRequest',
      graphqlError: { type: 'RATE_LIMITED', message: 'API rate limit exceeded' },
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }
    };
    const refused = await prs.autoMerge({ repo: FAKE_REPO, number: 7, enable: true, method: 'squash' });
    expect(refused).toMatchObject({ ok: false, status: 429 });
    release();
    const landed = view((await reading).repos, FAKE_REPO);
    expect(landed).toMatchObject({ access: 'rate-limited', detail: (refused as { error: string }).error });

    // Past the TTL, still before the write's reset: no list query and no GraphQL write go out.
    clock = NOW + 125_000;
    const sent = gh.graphqlCalls(undefined, FAKE_REPO).length;
    expect(await prs.autoMerge({ repo: FAKE_REPO, number: 7, enable: false })).toMatchObject({ ok: false, status: 429 });
    await prs.list(clock);
    expect(gh.graphqlCalls(undefined, FAKE_REPO)).toHaveLength(sent);
  });

  it('a REST limit a merge meets sleeps the REST writes only: the GraphQL list read and auto-merge still go out', async () => {
    const { gh, prs } = rig();
    await prs.list(NOW);
    const seven = fakePr(gh, FAKE_REPO, 7);

    clock = NOW + 60_000;
    gh.failNext = { fragment: '/pulls/7/merge', status: 429, message: 'API rate limit exceeded', headers: { 'retry-after': '600' } };
    expect(await prs.merge({ repo: FAKE_REPO, number: 7, method: 'squash', headSha: seven.headRefOid })).toMatchObject({ ok: false, status: 429 });

    const listed = view((await prs.list(clock)).repos, FAKE_REPO);
    expect(lists(gh, FAKE_REPO)).toBe(2);
    expect(listed).toMatchObject({ access: 'ok', detail: null });
    expect(numbers(listed)).toEqual([9, 7]);

    const updates = gh.matching('/pulls/7/update-branch').length;
    expect(await prs.updateBranch({ repo: FAKE_REPO, number: 7, headSha: seven.headRefOid })).toMatchObject({ ok: false, status: 429 });
    expect(gh.matching('/pulls/7/update-branch')).toHaveLength(updates);
    expect(await prs.autoMerge({ repo: FAKE_REPO, number: 7, enable: true, method: 'squash' })).toMatchObject({ ok: true });
  });

  it('a GraphQL limit the list read meets leaves the REST writes awake', async () => {
    const { gh, prs } = rig();
    gh.failNext = { fragment: '/graphql', repo: FAKE_REPO, graphqlError: { type: 'RATE_LIMITED', message: 'API rate limit exceeded' } };
    expect(view((await prs.list(NOW)).repos, FAKE_REPO).access).toBe('rate-limited');

    const seven = fakePr(gh, FAKE_REPO, 7);
    const answer = await prs.updateBranch({ repo: FAKE_REPO, number: 7, headSha: seven.headRefOid });
    expect(answer).toMatchObject({ ok: true, status: 202 });
    expect(gh.matching('/pulls/7/update-branch', 'PUT')).toHaveLength(1);
  });

  it("the poller's REST sleep refuses a REST write with no request, and leaves the GraphQL list read alone", async () => {
    const { gh, poller, prs } = rig();
    const reset = NOW / 1000 + 900;
    gh.failNext = { fragment: `/repos/${FAKE_REPO}/issues`, status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } };
    await poller.tick();
    poller.disarm();

    const seven = fakePr(gh, FAKE_REPO, 7);
    const before = gh.matching('/pulls/7/merge').length;
    const refused = await prs.merge({ repo: FAKE_REPO, number: 7, method: 'squash', headSha: seven.headRefOid });
    expect(refused).toEqual({ ok: false, status: 429, error: `rate limit reached — resets ${new Date(reset * 1000).toISOString()}` });
    expect(gh.matching('/pulls/7/merge')).toHaveLength(before);

    const listed = view((await prs.list(NOW)).repos, FAKE_REPO);
    expect(lists(gh, FAKE_REPO)).toBe(1);
    expect(listed).toMatchObject({ access: 'ok', detail: null });
  });

  it('a typed GraphQL RATE_LIMITED is a limit even with points left, slept on until the pool resets', async () => {
    const { gh, prs } = rig();
    const reset = NOW / 1000 + 900;
    gh.failNext = {
      fragment: '/graphql',
      repo: FAKE_REPO,
      graphqlError: { type: 'RATE_LIMITED', message: 'This query would cost more points than are left' },
      headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset': String(reset) }
    };
    const first = view((await prs.list(NOW)).repos, FAKE_REPO);
    expect(first).toMatchObject({ access: 'rate-limited', detail: `rate limit reached — resets ${new Date(reset * 1000).toISOString()}` });

    clock = NOW + 120_000;
    await prs.list(clock);
    expect(lists(gh, FAKE_REPO)).toBe(1);
    expect(lists(gh, 'futin/y')).toBe(2);
  });

  it("a write's re-read under refused checks still splices the row, with its checks unknown", async () => {
    const { gh, prs } = rig();
    await prs.list(NOW);
    gh.refuseChecks = true;
    const armed = await prs.autoMerge({ repo: FAKE_REPO, number: 7, enable: true, method: 'squash' });
    expect(armed).toMatchObject({ ok: true });
    const x = view((await prs.list(NOW)).repos, FAKE_REPO);
    const seven = x.prs.find((p) => p.number === 7);
    expect(seven?.autoMerge?.method).toBe('squash');
    expect(seven?.checks).toBe('unknown');
    expect(x.access).toBe('ok');
    expect(lists(gh, FAKE_REPO)).toBe(1);
  });

  it('a write reads the clock when its turn comes, so the limit its predecessor met is judged from then', async () => {
    const { gh, prs } = rig();
    await prs.list(NOW);
    const seven = fakePr(gh, FAKE_REPO, 7);
    const head = seven.headRefOid;

    // An auto-merge holds #7's chain (its first read is held); a merge queues behind it at NOW.
    const release = gh.holdAnswers();
    const holding = prs.autoMerge({ repo: FAKE_REPO, number: 7, enable: true, method: 'squash' });
    const first = prs.merge({ repo: FAKE_REPO, number: 7, method: 'squash', headSha: head });
    await settle();

    // The queue waits 100 s; a second merge is asked for then, behind the first.
    clock = NOW + 100_000;
    const second = prs.merge({ repo: FAKE_REPO, number: 7, method: 'squash', headSha: head });
    gh.failNext = { fragment: '/pulls/7/merge', status: 403, message: 'You have exceeded a secondary rate limit' };
    release();

    expect(await holding).toMatchObject({ ok: true });
    // The first merge's secondary limit is a 60 s backoff from when its turn came (NOW + 100 s), not from when it was queued — so the second, at
    // NOW + 100 s, is refused as asleep and sends nothing.
    expect(await first).toMatchObject({ ok: false, status: 429 });
    expect(await second).toMatchObject({ ok: false, status: 429 });
    expect(gh.matching('/pulls/7/merge', 'PUT')).toHaveLength(1);
  });
});

describe('PullRequestsService — checks from Actions when the rollup is refused', () => {
  // No fine-grained PAT can be granted `Checks` (GitHub lists the Checks API among those tokens' gaps), so a private repo's `statusCheckRollup` is refused
  // to every one of them (lookout, 2026-12-04). `Actions: Read-only` and `Commit statuses: Read-only` CAN be granted, and the head's workflow runs, their
  // jobs and its combined status are what the rollup would have counted for a repo whose CI is GitHub Actions.
  function refusedRig(): Rig {
    const r = rig();
    r.gh.refuseChecks = true;
    r.gh.grantActions = true;
    return r;
  }
  const seven = (out: { repos: PrRepoView[] }) => view(out.repos, FAKE_REPO).prs.find((p) => p.number === 7);

  it("reads a refused row's checks from its head's workflow jobs, and clears checksDetail when every refused row was answered", async () => {
    const { gh, prs } = refusedRig();
    gh.addWorkflowRun(FAKE_REPO, fakePr(gh, FAKE_REPO, 7).headRefOid, { jobs: [{ name: 'pr-title' }, { name: 'checks' }, { name: 'skills' }] });
    const out = await prs.list(NOW);
    expect(seven(out)).toMatchObject({ checks: 'success', checkCounts: { total: 3, failing: 0, running: 0 } });
    expect(view(out.repos, FAKE_REPO).checksDetail).toBeNull();
  });

  it('counts only the newest run of each workflow and event, so a passing rerun replaces the failed run before it', async () => {
    const { gh, prs } = refusedRig();
    const sha = fakePr(gh, FAKE_REPO, 7).headRefOid;
    gh.addWorkflowRun(FAKE_REPO, sha, { conclusion: 'failure', jobs: [{ name: 'test', conclusion: 'failure' }] });
    gh.addWorkflowRun(FAKE_REPO, sha, { jobs: [{ name: 'test' }] });
    // A second workflow, and the same workflow on another event, are checks of their own.
    gh.addWorkflowRun(FAKE_REPO, sha, { workflow_id: 2, jobs: [{ name: 'lint' }] });
    gh.addWorkflowRun(FAKE_REPO, sha, { event: 'push', jobs: [{ name: 'test' }] });
    expect(seven(await prs.list(NOW))).toMatchObject({ checks: 'success', checkCounts: { total: 3, failing: 0, running: 0 } });
  });

  it('a job not yet completed reads pending, and a failing one reads failure over it', async () => {
    const { gh, prs } = refusedRig();
    const sha = fakePr(gh, FAKE_REPO, 7).headRefOid;
    gh.addWorkflowRun(FAKE_REPO, sha, { status: 'in_progress', conclusion: null, jobs: [{ name: 'a' }, { name: 'b', status: 'in_progress', conclusion: null }] });
    expect(seven(await prs.list(NOW))).toMatchObject({ checks: 'pending', checkCounts: { total: 2, failing: 0, running: 1 } });
    gh.addWorkflowRun(FAKE_REPO, sha, { workflow_id: 2, conclusion: 'failure', jobs: [{ name: 'c', conclusion: 'timed_out' }] });
    clock = NOW + PR_TTL_MS;
    expect(seven(await prs.list(clock))).toMatchObject({ checks: 'failure', checkCounts: { total: 3, failing: 1, running: 1 } });
  });

  it('a run with no jobs yet counts as one check of its own, running until it completes', async () => {
    const { gh, prs } = refusedRig();
    gh.addWorkflowRun(FAKE_REPO, fakePr(gh, FAKE_REPO, 7).headRefOid, { status: 'queued', conclusion: null });
    expect(seven(await prs.list(NOW))).toMatchObject({ checks: 'pending', checkCounts: { total: 1, failing: 0, running: 1 } });
  });

  it("counts the head's commit status contexts beside its jobs", async () => {
    const { gh, prs } = refusedRig();
    const sha = fakePr(gh, FAKE_REPO, 7).headRefOid;
    gh.addWorkflowRun(FAKE_REPO, sha, { jobs: [{ name: 'test' }] });
    gh.setCommitStatuses(FAKE_REPO, sha, [
      { context: 'deploy/preview', state: 'error' },
      { context: 'ci/legacy', state: 'success' }
    ]);
    expect(seven(await prs.list(NOW))).toMatchObject({ checks: 'failure', checkCounts: { total: 3, failing: 1, running: 0 } });
  });

  it('a head with no runs and no statuses stays unknown — another app may have checks this token cannot see — but checksDetail clears', async () => {
    const { prs } = refusedRig();
    const out = await prs.list(NOW);
    expect(seven(out)).toMatchObject({ checks: 'unknown', checkCounts: null });
    expect(view(out.repos, FAKE_REPO).checksDetail).toBeNull();
  });

  it('a token refused Actions too keeps every refused row unknown and the rollup refusal as checksDetail', async () => {
    const { gh, prs } = refusedRig();
    gh.grantActions = false;
    gh.addWorkflowRun(FAKE_REPO, fakePr(gh, FAKE_REPO, 7).headRefOid, { jobs: [{ name: 'test' }] });
    const out = await prs.list(NOW);
    expect(seven(out)?.checks).toBe('unknown');
    expect(view(out.repos, FAKE_REPO).checksDetail).toBe(CHECKS_REFUSED);
  });

  it('a readable rollup sends no Actions or status request at all', async () => {
    const { gh, prs } = rig();
    await prs.list(NOW);
    expect(gh.matching('/actions/runs')).toHaveLength(0);
    expect(gh.matching('/status')).toHaveLength(0);
  });

  it('a REST limit met by the fallback sleeps the rest pool: the next read sends no Actions request until it ends, and its rows stay unknown', async () => {
    const { gh, prs } = refusedRig();
    gh.addWorkflowRun(FAKE_REPO, fakePr(gh, FAKE_REPO, 7).headRefOid, { jobs: [{ name: 'test' }] });
    const reset = Math.floor(NOW / 1000) + 3600;
    gh.failNext = { fragment: '/actions/runs', repo: FAKE_REPO, status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, message: 'API rate limit exceeded' };
    const first = await prs.list(NOW);
    expect(seven(first)?.checks).toBe('unknown');
    expect(view(first.repos, FAKE_REPO).access).toBe('ok');
    // Sleeps are per repo, as every PR-cache sleep is: futin/y's fallback still goes out, and only futin/x's is held.
    const sent = gh.matching('/repos/futin/x/actions/runs').length;
    expect(sent).toBe(1);
    clock = NOW + PR_TTL_MS;
    expect(seven(await prs.list(clock))?.checks).toBe('unknown');
    expect(gh.matching('/repos/futin/x/actions/runs')).toHaveLength(sent);
  });

  // The list answers only once every refused row is filled, so one row at a time made the first read past the TTL wait one round trip per open PR.
  it('reads the first refused row alone, then the rest up to ACTIONS_CONCURRENCY at a time', async () => {
    const { gh, prs } = refusedRig();
    for (const n of [20, 21, 22, 23, 24, 25]) gh.addPr(FAKE_REPO, { number: n });
    const numbersIn = [7, 9, 20, 21, 22, 23, 24, 25];
    for (const n of numbersIn) gh.addWorkflowRun(FAKE_REPO, fakePr(gh, FAKE_REPO, n).headRefOid, { jobs: [{ name: `job-${n}` }] });
    const original = GithubClient.prototype.workflowRuns;
    let inFlight = 0;
    const peaks: number[] = [];
    jest.spyOn(GithubClient.prototype, 'workflowRuns').mockImplementation(async function (this: GithubClient, ...args) {
      if (args[0] !== FAKE_REPO) return original.apply(this, args); // futin/y's own fallback runs beside it, in its own read
      inFlight += 1;
      peaks.push(inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      try {
        return await original.apply(this, args);
      } finally {
        inFlight -= 1;
      }
    });
    const out = view((await prs.list(NOW)).repos, FAKE_REPO);
    expect(peaks).toHaveLength(numbersIn.length);
    expect(peaks[0]).toBe(1); // the probe row went out alone
    expect(Math.max(...peaks)).toBe(ACTIONS_CONCURRENCY);
    expect(out.prs.filter((p) => numbersIn.includes(p.number)).every((p) => p.checks === 'success')).toBe(true);
    expect(out.checksDetail).toBeNull();
  });

  it("a write's re-read and the one-PR read fill a refused row's checks the same way", async () => {
    const { gh, prs } = refusedRig();
    gh.addWorkflowRun(FAKE_REPO, fakePr(gh, FAKE_REPO, 7).headRefOid, { jobs: [{ name: 'test' }] });
    await prs.list(NOW);
    const armed = await prs.autoMerge({ repo: FAKE_REPO, number: 7, enable: true, method: 'squash' });
    expect(armed).toMatchObject({ ok: true, result: { pr: { checks: 'success' } } });
    const one = await prs.readOne(FAKE_REPO, 7);
    expect(one).toMatchObject({ ok: true, pr: { row: { checks: 'success', checkCounts: { total: 1, failing: 0, running: 0 } } } });
  });

  it('a disarm of a PR with nothing armed keeps the check counts, in the answer and in the cache (#876)', async () => {
    const { gh, prs } = refusedRig();
    gh.addWorkflowRun(FAKE_REPO, fakePr(gh, FAKE_REPO, 7).headRefOid, { jobs: [{ name: 'test' }] });
    const counts = { checks: 'success', checkCounts: { total: 1, failing: 0, running: 0 } };
    expect(seven(await prs.list(NOW))).toMatchObject(counts);
    expect(await prs.autoMerge({ repo: FAKE_REPO, number: 7, enable: false })).toMatchObject({ ok: true, result: { outcome: 'noop', pr: counts } });
    expect(seven(await prs.list(NOW))).toMatchObject(counts);
    expect(lists(gh, FAKE_REPO)).toBe(1);
  });

  // #876: a refusal for a missing permission is the same for every row, and a stalled REST must not hold the list back past the client's 60 s.
  describe('what stops the fallback', () => {
    /** `refusedRig` with 25 open PRs on futin/x: #7, #9 and #20 to #42. */
    function manyRig(): Rig {
      const r = refusedRig();
      for (let n = 20; n < 43; n++) r.gh.addPr(FAKE_REPO, { number: n });
      return r;
    }
    const restCalls = (calls: { url: string }[]): number => calls.filter((c) => /\/repos\/futin\/x\/(actions|commits)\//.test(c.url)).length;

    it('25 refused rows and a 403 on the first: 2 requests, then none until ACTIONS_RETRY_MS has passed, and the refusal stays on the view', async () => {
      const { gh, prs } = manyRig();
      gh.grantActions = false;
      expect(ACTIONS_RETRY_MS).toBe(5 * 60_000);
      expect(view((await prs.list(NOW)).repos, FAKE_REPO).prs).toHaveLength(25);
      expect(restCalls(gh.calls)).toBe(2);

      clock = NOW + ACTIONS_RETRY_MS - 1;
      const held = view((await prs.list(clock)).repos, FAKE_REPO);
      expect(lists(gh, FAKE_REPO)).toBe(2);
      expect(restCalls(gh.calls)).toBe(2);
      expect(held).toMatchObject({ access: 'ok', checksDetail: CHECKS_REFUSED });
      expect(held.prs.every((p) => p.checks === 'unknown')).toBe(true);

      clock = NOW + ACTIONS_RETRY_MS + PR_TTL_MS;
      await prs.list(clock);
      expect(restCalls(gh.calls)).toBe(4);
    });

    it('a forced refresh ends the hold-off, so a permission granted meanwhile shows at once', async () => {
      const { gh, prs } = manyRig();
      gh.grantActions = false;
      gh.addWorkflowRun(FAKE_REPO, fakePr(gh, FAKE_REPO, 7).headRefOid, { jobs: [{ name: 'test' }] });
      await prs.list(NOW);
      gh.grantActions = true;
      clock = NOW + 1_000;
      const out = await prs.forceRefresh(FAKE_REPO, clock);
      expect(seven(out)).toMatchObject({ checks: 'success' });
      expect(view(out.repos, FAKE_REPO).checksDetail).toBeNull();
    });

    /** `manyRig` over a clock and timers the case advances, with futin/x's Actions and status reads answered by `rest`; ms until the list answered. */
    async function timed(rest: () => Promise<Response>): Promise<{ took: number; sent: number; out: PrRepoView }> {
      jest.useFakeTimers({ now: NOW });
      try {
        const { gh, poller, paths } = manyRig();
        let sent = 0;
        const stalling = ((url: string, init?: RequestInit) => {
          if (!/\/(actions|commits)\//.test(url)) return gh.fetch(url, init);
          sent += 1;
          return rest();
        }) as unknown as typeof fetch;
        const prs = new PullRequestsService(registryOf(paths.x1), new GithubClient(stalling), poller);
        let out: PrRepoView | null = null;
        void prs.list().then((o) => (out = view(o.repos, FAKE_REPO)));
        let took = 0;
        for (; out === null && took < 200_000; took += 1_000) await jest.advanceTimersByTimeAsync(1_000);
        if (out === null) throw new Error('the list never answered');
        return { took, sent, out };
      } finally {
        jest.useRealTimers();
      }
    }

    it('25 refused rows and requests that never answer: one timed-out row stops the fallback, and the list is stored', async () => {
      const { took, sent, out } = await timed(() => new Promise<Response>(() => undefined));
      expect(took).toBeLessThanOrEqual(GITHUB_TIMEOUT_MS + 1_000);
      expect(sent).toBe(2);
      expect(out.prs).toHaveLength(25);
      expect(out.polledAt).not.toBeNull();
      expect(out.checksDetail).toBe(CHECKS_REFUSED);
    });

    it('25 refused rows and slow answers that never time out: no row starts after 20 s, and the list answers inside the client’s 60 s', async () => {
      const body = JSON.stringify({ state: 'success', total_count: 0, workflow_runs: [], statuses: [] });
      const { took, sent, out } = await timed(() => new Promise((resolve) => setTimeout(() => resolve(new Response(body, { status: 200 })), 9_000)));
      // The probe row at 0 s, four rows at 9 s, four at 18 s; the next ones would start at 27 s.
      expect(sent).toBe(9 * 2);
      expect(took).toBeLessThan(60_000);
      expect(out.prs).toHaveLength(25);
      // Rows were left unread, so the refusal stays named.
      expect(out.checksDetail).toBe(CHECKS_REFUSED);
    });
  });

  // #709: the fallback remembers each refused head's last answer. The runs and status reads go out with that answer's ETags, a `304` reuses it, and a
  // completed run's jobs are reused for the same attempt — so a settled head costs two `304`s a minute instead of 2 + N full requests.
  describe('the per-head memo', () => {
    const runsOf = (gh: FakeGithub, sha: string) => gh.matching(`/repos/${FAKE_REPO}/actions/runs?head_sha=${sha}`);
    const statusOf = (gh: FakeGithub, sha: string) => gh.matching(`/repos/${FAKE_REPO}/commits/${sha}/status`);
    const jobsOf = (gh: FakeGithub, id: number) => gh.matching(`/repos/${FAKE_REPO}/actions/runs/${id}/jobs`);
    /** The HTTP status each call of `method` on the client answered, in order — how a case tells a `304` from a `200` the fake sent with the same body. */
    async function answered(spy: jest.SpyInstance, sha: string): Promise<number[]> {
      const out: number[] = [];
      for (const [i, args] of spy.mock.calls.entries()) {
        if (args[0] !== FAKE_REPO || args[1] !== sha) continue;
        out.push(((await spy.mock.results[i].value) as { status: number }).status);
      }
      return out;
    }

    it('an unchanged settled head answers 304 to both conditional reads, sends no jobs request, and keeps its checks', async () => {
      const runsSpy = jest.spyOn(GithubClient.prototype, 'workflowRuns');
      const statusSpy = jest.spyOn(GithubClient.prototype, 'commitStatus');
      const { gh, prs } = refusedRig();
      const sha = fakePr(gh, FAKE_REPO, 7).headRefOid;
      const run = gh.addWorkflowRun(FAKE_REPO, sha, { jobs: [{ name: 'test' }, { name: 'lint' }] });
      gh.setCommitStatuses(FAKE_REPO, sha, [{ context: 'ci/legacy', state: 'success' }]);
      const first = seven(await prs.list(NOW));
      expect(first).toMatchObject({ checks: 'success', checkCounts: { total: 3, failing: 0, running: 0 } });
      clock = NOW + PR_TTL_MS;
      const second = seven(await prs.list(clock));
      expect(runsOf(gh, sha).map((c) => c.ifNoneMatch)).toEqual([undefined, expect.stringMatching(/^".+"$/)]);
      expect(statusOf(gh, sha).map((c) => c.ifNoneMatch)).toEqual([undefined, expect.stringMatching(/^".+"$/)]);
      expect(await answered(runsSpy, sha)).toEqual([200, 304]);
      expect(await answered(statusSpy, sha)).toEqual([200, 304]);
      expect(jobsOf(gh, run.id)).toHaveLength(1);
      expect(second).toEqual(first);
    });

    it('a run still in progress has its jobs re-read on every read, so the row moves from pending to success', async () => {
      const { gh, prs } = refusedRig();
      const sha = fakePr(gh, FAKE_REPO, 7).headRefOid;
      const run = gh.addWorkflowRun(FAKE_REPO, sha, { status: 'in_progress', conclusion: null, jobs: [{ name: 'test', status: 'in_progress', conclusion: null }] });
      expect(seven(await prs.list(NOW))).toMatchObject({ checks: 'pending', checkCounts: { total: 1, failing: 0, running: 1 } });
      // Only the job finishes: the run's own fields are unchanged, so its read answers `304` and only the jobs read can see the change.
      run.jobs[0].status = 'completed';
      run.jobs[0].conclusion = 'success';
      clock = NOW + PR_TTL_MS;
      expect(seven(await prs.list(clock))).toMatchObject({ checks: 'success', checkCounts: { total: 1, failing: 0, running: 0 } });
      expect(jobsOf(gh, run.id)).toHaveLength(2);
    });

    it("a re-run under the same run id is a new attempt: its jobs are re-read and the row reads the new attempt's verdict", async () => {
      const { gh, prs } = refusedRig();
      const sha = fakePr(gh, FAKE_REPO, 7).headRefOid;
      const run = gh.addWorkflowRun(FAKE_REPO, sha, { jobs: [{ name: 'test' }] });
      expect(seven(await prs.list(NOW))).toMatchObject({ checks: 'success' });
      // Completed both times, so only `run_attempt` tells the memoised jobs from the ones GitHub now holds.
      run.run_attempt = 2;
      run.conclusion = 'failure';
      run.jobs[0].conclusion = 'failure';
      clock = NOW + PR_TTL_MS;
      expect(seven(await prs.list(clock))).toMatchObject({ checks: 'failure', checkCounts: { total: 1, failing: 1, running: 0 } });
      expect(jobsOf(gh, run.id)).toHaveLength(2);
    });

    it('a new head sha on the same PR is read in full, with no if-none-match', async () => {
      const { gh, prs } = refusedRig();
      const pr = fakePr(gh, FAKE_REPO, 7);
      gh.addWorkflowRun(FAKE_REPO, pr.headRefOid, { jobs: [{ name: 'test' }] });
      await prs.list(NOW);
      pr.headRefOid = C;
      const run = gh.addWorkflowRun(FAKE_REPO, C, { conclusion: 'failure', jobs: [{ name: 'test', conclusion: 'failure' }] });
      clock = NOW + PR_TTL_MS;
      expect(seven(await prs.list(clock))).toMatchObject({ checks: 'failure' });
      expect(runsOf(gh, C).map((c) => c.ifNoneMatch)).toEqual([undefined]);
      expect(statusOf(gh, C).map((c) => c.ifNoneMatch)).toEqual([undefined]);
      expect(jobsOf(gh, run.id)).toHaveLength(1);
    });

    it("a head gone from the list loses its memo: when the same sha comes back, its reads carry no if-none-match", async () => {
      const { gh, prs } = refusedRig();
      const pr = fakePr(gh, FAKE_REPO, 7);
      gh.addWorkflowRun(FAKE_REPO, pr.headRefOid, { jobs: [{ name: 'test' }] });
      await prs.list(NOW);
      pr.state = 'CLOSED';
      clock = NOW + PR_TTL_MS;
      expect(seven(await prs.list(clock))).toBeUndefined();
      pr.state = 'OPEN';
      clock = NOW + 2 * PR_TTL_MS;
      expect(seven(await prs.list(clock))).toMatchObject({ checks: 'success' });
      expect(runsOf(gh, pr.headRefOid).map((c) => c.ifNoneMatch)).toEqual([undefined, undefined]);
      expect(statusOf(gh, pr.headRefOid).map((c) => c.ifNoneMatch)).toEqual([undefined, undefined]);
    });

    it('a REST limit met by the fallback leaves the memo: the read after the limit ends sends the old ETags and gets 304', async () => {
      const runsSpy = jest.spyOn(GithubClient.prototype, 'workflowRuns');
      const { gh, prs } = refusedRig();
      const sha = fakePr(gh, FAKE_REPO, 7).headRefOid;
      const run = gh.addWorkflowRun(FAKE_REPO, sha, { jobs: [{ name: 'test' }] });
      expect(seven(await prs.list(NOW))).toMatchObject({ checks: 'success' });
      clock = NOW + PR_TTL_MS;
      const reset = Math.floor(clock / 1000) + 600;
      gh.failNext = { fragment: `head_sha=${sha}`, status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, message: 'API rate limit exceeded' };
      expect(seven(await prs.list(clock))?.checks).toBe('unknown');
      clock = reset * 1000 + 1;
      expect(seven(await prs.list(clock))).toMatchObject({ checks: 'success', checkCounts: { total: 1, failing: 0, running: 0 } });
      const tags = runsOf(gh, sha).map((c) => c.ifNoneMatch);
      expect(tags).toHaveLength(3);
      expect(tags[0]).toBeUndefined();
      expect(tags[2]).toBe(tags[1]);
      expect(tags[2]).toEqual(expect.stringMatching(/^".+"$/));
      expect((await answered(runsSpy, sha)).at(-1)).toBe(304);
      expect(jobsOf(gh, run.id)).toHaveLength(1);
    });
  });
});
