import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { GitlabClient, type RawMr } from '../../server/src/gitlab/gitlab.client';
import { GitlabPollerService } from '../../server/src/gitlab/poller.service';
import { GITLAB_SWEEP_WAIT_MS, SYNC_INTERVALS, type GitlabPayload, type SyncInterval } from '../../shared/types';
import { FakeGitlab, rawDiscussion, rawMr, rawNote } from '../helpers/gitlab';

const SITE = 'www.gitlab.timify.io';
const TOKEN = 'glpat-secret-token';
/** The PAT a remote on this machine can carry in its userinfo (Review Focus 1); it must never reach a payload. */
const REMOTE_PAT = 'glpat-abc';
const MS = 'development/backend/microservice';
const PROXY = 'development/dev-api-graphql-proxy';
const T0 = Date.parse('2026-11-12T10:00:00.000Z');
/** The default interval's period (`DEFAULT_GITLAB_INTERVAL`, `1m`): what the harness's interval reads unless a case sets another. */
const POLL_MS = SYNC_INTERVALS['1m'];

const ORIGINS: Record<string, string> = {
  '/repos/microservice': `git@${SITE}:${MS}.git`,
  '/repos/proxy': `https://oauth2:${REMOTE_PAT}@${SITE}/${PROXY}.git`,
  '/repos/gh': 'git@github.com:acme/widgets.git'
};

const listPath = (project: string): string => `/api/v4/projects/${encodeURIComponent(project)}/merge_requests`;
const detailPath = (project: string, iid: number): string => `${listPath(project)}/${iid}`;

/** A Response body is read through streams, which take event-loop turns, not just microtasks: an un-awaited identity read needs a few to land. */
async function settle(): Promise<void> {
  for (let i = 0; i < 25; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

interface Harness {
  svc: GitlabPollerService;
  fake: FakeGitlab;
  clock: { now: number };
  listeners: (() => void)[];
  setRepos(r: Record<string, string[]>): void;
  setEnv(e: NodeJS.ProcessEnv): void;
  /** The value behind the poller's `interval` dep — read at every use, so setting it is a write to `gitlab-sync.json` as the poller sees it. */
  setInterval(i: SyncInterval): void;
  userCalls(): number;
  paths(): string[];
}

const made: GitlabPollerService[] = [];

function setup(
  opts: { repos?: Record<string, string[]>; env?: NodeJS.ProcessEnv; client?: GitlabClient; fake?: FakeGitlab; interval?: SyncInterval } = {}
): Harness {
  const fake = opts.fake ?? new FakeGitlab();
  const clock = { now: T0 };
  const listeners: (() => void)[] = [];
  let repos = opts.repos ?? { TIMIFY: ['/repos/microservice'] };
  let env: NodeJS.ProcessEnv = opts.env ?? { BM_GITLAB_SITE: SITE, BM_GITLAB_TOKEN: TOKEN };
  let interval: SyncInterval = opts.interval ?? '1m';
  const svc = new GitlabPollerService(
    opts.client ?? new GitlabClient(fake.fetch),
    { onReposChanged: (l: () => void) => void listeners.push(l) },
    {
      repos: () => repos,
      readOrigin: async (p) => ORIGINS[p] ?? null,
      env: () => env,
      now: () => clock.now,
      interval: () => interval
    }
  );
  made.push(svc);
  return {
    svc,
    fake,
    clock,
    listeners,
    setRepos: (r) => (repos = r),
    setEnv: (e) => (env = e),
    setInterval: (i) => (interval = i),
    userCalls: () => fake.calls.filter((c) => new URL(c.url).pathname === '/api/v4/user').length,
    paths: () => fake.calls.map((c) => new URL(c.url).pathname)
  };
}

afterEach(async () => {
  for (const svc of made.splice(0)) {
    // Every case, whatever it drove: neither the server's token nor a remote's PAT reaches the payload.
    const json = JSON.stringify(await svc.payload());
    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain(REMOTE_PAT);
    svc.onApplicationShutdown();
  }
  jest.useRealTimers();
});

/** Bootstrap and wait for the immediate sweep it starts. */
async function boot(h: Harness): Promise<GitlabPayload> {
  h.svc.onApplicationBootstrap();
  await h.svc.tick();
  return (await h.svc.payload());
}

describe('GitlabPollerService — configuration and arming', () => {
  it('unconfigured: the status says so and nothing is asked of GitLab', async () => {
    const h = setup({ env: {} });
    expect((await h.svc.payload()).status).toMatchObject({ state: 'unconfigured', site: null, malformedSite: false, armed: false, user: null, mappedRepos: 0 });
    h.svc.arm();
    h.svc.onApplicationBootstrap();
    await settle();
    expect(h.fake.calls).toHaveLength(0);
    expect(h.svc.armed).toBe(false);
  });

  it('a malformed site is unconfigured with malformedSite set', async () => {
    const h = setup({ env: { BM_GITLAB_SITE: 'https://www.gitlab.timify.io', BM_GITLAB_TOKEN: TOKEN } });
    expect((await h.svc.payload()).status).toMatchObject({ state: 'unconfigured', site: null, malformedSite: true });
  });

  it('armed reads true while the first sweep is still waiting on GitLab', async () => {
    const h = setup();
    h.fake.script.set(listPath(MS), { delay: 50 });
    h.svc.onApplicationBootstrap();
    await settle();
    expect(h.paths()).toContain(listPath(MS));
    expect(h.svc.armed).toBe(true);
    expect((await h.svc.payload()).status.armed).toBe(true);
    await h.svc.tick();
  });

  it('a healthy first sweep is connected, with the user, one mapped repo and its project view', async () => {
    const h = setup();
    const p = await boot(h);
    expect(p.status).toMatchObject({
      state: 'connected',
      site: SITE,
      user: { username: 'ada', name: 'Ada Lovelace' },
      mappedRepos: 1,
      armed: true,
      httpStatus: null,
      reason: null,
      retryAt: null,
      problems: []
    });
    expect(p.jiraProjects.TIMIFY[0]).toEqual({ path: MS, repo: 'microservice', polledAt: new Date(T0).toISOString(), capped: false, failed: false, repos: ['/repos/microservice'] });
  });

  it('bootstrap with a healthy identity and a mapped repo makes exactly one /user call through the first sweep', async () => {
    const h = setup();
    await boot(h);
    expect(h.userCalls()).toBe(1);
  });

  it('no repo on the site: idle, disarmed, the found hosts named; a repos save that maps one arms it', async () => {
    const h = setup({ repos: { TIMIFY: ['/repos/gh'] } });
    const p = await boot(h);
    expect(p.status).toMatchObject({ state: 'idle', armed: false, mappedRepos: 0, foundHosts: ['github.com'] });
    expect(h.paths().some((x) => x.includes('/merge_requests'))).toBe(false);

    h.setRepos({ TIMIFY: ['/repos/microservice'] });
    for (const l of h.listeners) l();
    await h.svc.tick();
    expect(h.paths()).toContain(listPath(MS));
    expect((await h.svc.payload()).status).toMatchObject({ state: 'connected', armed: true, mappedRepos: 1 });
  });

  it('an origin that cannot be read is a per-repo problem', async () => {
    const h = setup({ repos: { TIMIFY: ['/repos/microservice', '/repos/missing'] } });
    const p = await boot(h);
    expect(p.status.problems).toEqual([{ kind: 'origin', repo: 'missing' }]);
    expect(p.status.state).toBe('connected');
  });
});

describe('GitlabPollerService — what a sweep reads', () => {
  function seedFixture(fake: FakeGitlab): void {
    fake.seed(MS, 'opened', [
      rawMr(412, { source_branch: 'timify-123-export', head_pipeline: { status: 'success' } }),
      rawMr(419, { title: 'TIMIFY-150 | split', draft: true, head_pipeline: { status: 'failed' } }),
      rawMr(500, { source_branch: 'chore/deps', head_pipeline: { status: 'success' } })
    ]);
    fake.seed(MS, 'merged', [rawMr(398, { state: 'merged', source_branch: 'fix/timify-118', merged_at: '2026-11-05T10:00:00.000Z' })]);
    fake.seed(MS, 'closed', [rawMr(390, { state: 'closed', source_branch: 'timify-117' })]);
  }

  it('keeps keyed MRs only, reads a pipeline for open ones only', async () => {
    const h = setup();
    seedFixture(h.fake);
    const p = await boot(h);
    expect(p.mrs.map((m) => m.iid)).toEqual([412, 419, 398, 390]);
    const by = new Map(p.mrs.map((m) => [m.iid, m]));
    expect(by.get(412)).toMatchObject({ keys: ['TIMIFY-123'], pipeline: 'success', state: 'opened', draft: false, project: MS, sourceBranch: 'timify-123-export' });
    expect(by.get(419)).toMatchObject({ keys: ['TIMIFY-150'], pipeline: 'failed', state: 'opened', draft: true, title: 'TIMIFY-150 | split' });
    expect(by.get(398)).toMatchObject({ keys: ['TIMIFY-118'], pipeline: null, state: 'merged', mergedAt: '2026-11-05T10:00:00.000Z' });
    expect(by.get(390)).toMatchObject({ keys: ['TIMIFY-117'], pipeline: null, state: 'closed', mergedAt: null });
    expect(by.has(500)).toBe(false);

    const details = h.paths()
      .map((x) => /\/merge_requests\/(\d+)$/.exec(x)?.[1])
      .filter((x): x is string => x !== undefined)
      .map(Number);
    expect(details).toEqual([412, 419]);
  });

  // #588: a pipeline Ignore is keyed on the MR's head commit, which the MR list carries as `sha`. A row without one maps to `null`, never a crash or a guess.
  it("maps a raw MR's sha to headSha, and a row without one to null", async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [
      rawMr(412, { source_branch: 'timify-123-export', sha: 'aaa111', head_pipeline: { status: 'failed' } }),
      rawMr(419, { source_branch: 'timify-150-split', head_pipeline: { status: 'success' } })
    ]);
    const p = await boot(h);
    const by = new Map(p.mrs.map((m) => [m.iid, m]));
    expect(by.get(412)?.headSha).toBe('aaa111');
    expect(by.get(419)?.headSha).toBeNull();
  });

  it('asks merged and closed lists for the last 30 days only', async () => {
    const h = setup();
    await boot(h);
    const lists = h.fake.calls.map((c) => new URL(c.url)).filter((u) => u.pathname === listPath(MS));
    const since = new Date(T0 - 30 * 24 * 60 * 60 * 1000).toISOString();
    expect(lists.map((u) => [u.searchParams.get('state'), u.searchParams.get('updated_after')])).toEqual([
      ['opened', null],
      ['merged', since],
      ['closed', since]
    ]);
  });

  it('a pipeline survives a failed detail read; a new MR whose detail fails reads none; 0/5xx turns the state unreachable, 404 does not', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [rawMr(412, { source_branch: 'timify-123-export', head_pipeline: { status: 'success' } })]);
    await boot(h);
    expect((await h.svc.payload()).mrs[0].pipeline).toBe('success');

    h.fake.seed(MS, 'opened', [
      rawMr(412, { source_branch: 'timify-123-export', head_pipeline: { status: 'success' } }),
      rawMr(413, { source_branch: 'timify-124-new', head_pipeline: { status: 'success' } })
    ]);
    h.fake.script.set(detailPath(MS, 412), { status: 500 });
    h.fake.script.set(detailPath(MS, 413), { status: 500 });
    h.clock.now = T0 + POLL_MS;
    await h.svc.tick();
    let p = (await h.svc.payload());
    expect(p.mrs.find((m) => m.iid === 412)?.pipeline).toBe('success');
    expect(p.mrs.find((m) => m.iid === 413)?.pipeline).toBe('none');
    expect(p.jiraProjects.TIMIFY[0]).toMatchObject({ failed: false, polledAt: new Date(T0 + POLL_MS).toISOString() });
    expect(p.status).toMatchObject({ state: 'unreachable', httpStatus: 500 });

    h.fake.script.set(detailPath(MS, 412), { status: 404 });
    h.fake.script.set(detailPath(MS, 413), { status: 404 });
    await h.svc.tick();
    p = (await h.svc.payload());
    expect(p.status.state).toBe('connected');
    expect(p.mrs.find((m) => m.iid === 412)?.pipeline).toBe('success');
    expect(p.mrs.find((m) => m.iid === 413)?.pipeline).toBe('none');
  });

  it('two Jira keys over two projects: each key sees only its projects, each MR only its project keys', async () => {
    const h = setup({ repos: { TIMIFY: ['/repos/microservice', '/repos/proxy'], PAY: ['/repos/microservice'] } });
    h.fake.seed(PROXY, 'opened', [rawMr(7, { source_branch: 'pay-7' })]);
    h.fake.seed(MS, 'opened', [rawMr(8, { source_branch: 'pay-8-fix' })]);
    const p = await boot(h);
    expect(p.jiraProjects.PAY.map((v) => v.path)).toEqual([MS]);
    expect(p.jiraProjects.TIMIFY.map((v) => v.path)).toEqual([MS, PROXY]);
    expect(p.jiraProjects.TIMIFY[1].repo).toBe('proxy');
    expect(p.mrs).toHaveLength(1);
    expect(p.mrs[0]).toMatchObject({ iid: 8, project: MS, keys: ['PAY-8'] });
    expect(p.status.mappedRepos).toBe(2);
  });

  it('caps a project at five pages: capped, a problem naming the rows shown, and no finished list asked', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', Array.from({ length: 600 }, (_, i) => rawMr(1000 + i)));
    const p = await boot(h);
    const lists = h.fake.calls.map((c) => new URL(c.url)).filter((u) => u.pathname === listPath(MS));
    expect(lists.map((u) => `${u.searchParams.get('state')}:${u.searchParams.get('page')}`)).toEqual([
      'opened:1',
      'opened:2',
      'opened:3',
      'opened:4',
      'opened:5'
    ]);
    expect(p.jiraProjects.TIMIFY[0].capped).toBe(true);
    expect(p.status.problems).toEqual([{ kind: 'capped', path: MS, shown: 500 }]);
    expect(p.status.state).toBe('connected');
  });

  it('a project whose list answers 404 is failed with a cannot-read problem, and the state stays connected', async () => {
    const h = setup({ repos: { TIMIFY: ['/repos/microservice', '/repos/proxy'] } });
    h.fake.script.set(listPath(PROXY), { status: 404, body: { message: '404 Project Not Found' } });
    const p = await boot(h);
    const views = new Map(p.jiraProjects.TIMIFY.map((v) => [v.path, v]));
    expect(views.get(MS)?.failed).toBe(false);
    expect(views.get(PROXY)).toMatchObject({ failed: true, polledAt: null });
    expect(p.status.problems).toEqual([{ kind: 'cannot-read', path: PROXY, status: 404 }]);
    expect(p.status.state).toBe('connected');
  });

  it('failure keeps the last good answer: status 0, then a refused redirect, then a healthy sweep', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [rawMr(412, { source_branch: 'timify-123-export', head_pipeline: { status: 'running' } })]);
    await boot(h);
    const polledAt = new Date(T0).toISOString();

    h.fake.script.set(listPath(MS), { throws: new TypeError('fetch failed') });
    h.clock.now = T0 + POLL_MS;
    await h.svc.tick();
    let p = (await h.svc.payload());
    expect(p.mrs.map((m) => m.iid)).toEqual([412]);
    expect(p.mrs[0].pipeline).toBe('running');
    expect(p.jiraProjects.TIMIFY[0]).toMatchObject({ failed: true, polledAt });
    expect(p.status).toMatchObject({ state: 'unreachable', reason: 'fetch failed', user: { username: 'ada' } });
    expect(p.status.problems).toEqual([]);

    h.fake.script.set(listPath(MS), { status: 302, headers: { location: 'https://gitlab.timify.io/elsewhere' } });
    await h.svc.tick();
    p = (await h.svc.payload());
    expect(p.status).toMatchObject({ state: 'unreachable', reason: 'redirect refused (302)' });
    expect(p.mrs.map((m) => m.iid)).toEqual([412]);
    expect(h.fake.calls.every((c) => new URL(c.url).host === SITE)).toBe(true);

    h.fake.script.delete(listPath(MS));
    h.clock.now = T0 + 3 * POLL_MS;
    await h.svc.tick();
    p = (await h.svc.payload());
    expect(p.status).toMatchObject({ state: 'connected', reason: null });
    expect(p.jiraProjects.TIMIFY[0]).toMatchObject({ failed: false, polledAt: new Date(T0 + 3 * POLL_MS).toISOString() });
  });
});

describe('GitlabPollerService — identity', () => {
  async function identityAnswering(status: number, body?: unknown): Promise<GitlabPayload['status']> {
    const h = setup({ repos: {} });
    h.fake.script.set('/api/v4/user', { status, body });
    expect((await h.svc.payload()).status.state).toBe('checking');
    await settle();
    return (await h.svc.payload()).status;
  }

  it('401 and 403 are rejected, with the status and GitLab’s message', async () => {
    expect(await identityAnswering(401, { message: '401 Unauthorized' })).toMatchObject({
      state: 'rejected',
      httpStatus: 401,
      reason: '401 Unauthorized',
      user: null
    });
    expect(await identityAnswering(403, { error: 'insufficient_scope' })).toMatchObject({ state: 'rejected', httpStatus: 403, reason: 'insufficient_scope' });
  });

  it('a token refused from boot leaves every mapped project never read and failed, so a ticket reads “could not be read”, not “not read yet”', async () => {
    const h = setup();
    h.fake.script.set('/api/v4/user', { status: 401, body: { message: '401 Unauthorized' } });
    const p = await boot(h);
    expect(p.status.state).toBe('rejected');
    expect(h.paths().filter((x) => x.startsWith(listPath(MS)))).toEqual([]);
    expect(p.jiraProjects.TIMIFY[0]).toEqual({ path: MS, repo: 'microservice', polledAt: null, capped: false, failed: true, repos: ['/repos/microservice'] });
  });

  it('a refused 302 and a 503 are unreachable', async () => {
    expect(await identityAnswering(302)).toMatchObject({ state: 'unreachable', reason: 'redirect refused (302)', httpStatus: null });
    expect(await identityAnswering(503)).toMatchObject({ state: 'unreachable', httpStatus: 503 });
  });

  it('an unreachable identity outranks healthy MR reads', async () => {
    const h = setup();
    h.fake.script.set('/api/v4/user', { status: 503 });
    h.fake.seed(MS, 'opened', [rawMr(412, { source_branch: 'timify-123-export' })]);
    const p = await boot(h);
    expect(p.status).toMatchObject({ state: 'unreachable', user: null });
    expect(p.mrs.map((m) => m.iid)).toEqual([412]);
  });

  it('payload() retries an unreachable identity at most once a minute, from the last read’s start', async () => {
    const h = setup();
    h.fake.script.set('/api/v4/user', { status: 503 });
    await boot(h);
    expect((await h.svc.payload()).status.state).toBe('unreachable');
    expect(h.userCalls()).toBe(1);

    h.fake.script.delete('/api/v4/user');
    h.clock.now = T0 + 30_000;
    (await h.svc.payload());
    await settle();
    expect(h.userCalls()).toBe(1);
    expect((await h.svc.payload()).status.state).toBe('unreachable');

    h.clock.now = T0 + 60_000;
    (await h.svc.payload());
    await settle();
    expect(h.userCalls()).toBe(2);
    expect((await h.svc.payload()).status).toMatchObject({ state: 'connected', user: { username: 'ada' } });
  });

  it('a sweep retries an unreachable identity once the minute is up', async () => {
    const h = setup();
    h.fake.script.set('/api/v4/user', { status: 503 });
    await boot(h);
    h.fake.script.delete('/api/v4/user');
    h.clock.now = T0 + 60_000;
    await h.svc.tick();
    expect(h.userCalls()).toBe(2);
    expect((await h.svc.payload()).status.state).toBe('connected');
  });

  it('the repo-less variant of the sweep retry ends idle', async () => {
    const h = setup({ repos: {} });
    h.fake.script.set('/api/v4/user', { status: 503 });
    await boot(h);
    expect((await h.svc.payload()).status.state).toBe('unreachable');
    h.fake.script.delete('/api/v4/user');
    h.clock.now = T0 + 60_000;
    await h.svc.tick();
    expect(h.userCalls()).toBe(2);
    expect((await h.svc.payload()).status).toMatchObject({ state: 'idle', armed: false });
  });

  it('a 401 on a project list re-reads the identity within that sweep', async () => {
    const h = setup();
    await boot(h);
    expect((await h.svc.payload()).status.state).toBe('connected');

    h.fake.script.set(listPath(MS), { status: 401, body: { message: '401 Unauthorized' } });
    h.fake.script.set('/api/v4/user', { status: 401, body: { message: '401 Unauthorized' } });
    await h.svc.tick();
    expect(h.userCalls()).toBe(2);
    expect((await h.svc.payload()).status).toMatchObject({ state: 'rejected', httpStatus: 401, user: null });
  });

  it('a changed token reads checking and is asked for again', async () => {
    const h = setup({ repos: {} });
    (await h.svc.payload());
    await settle();
    expect((await h.svc.payload()).status.state).toBe('idle');
    expect(h.userCalls()).toBe(1);

    h.setEnv({ BM_GITLAB_SITE: SITE, BM_GITLAB_TOKEN: 'glpat-another-token' });
    expect((await h.svc.payload()).status.state).toBe('checking');
    expect(h.userCalls()).toBe(2);
    const last = h.fake.calls[h.fake.calls.length - 1];
    expect(new Headers(last.init?.headers).get('PRIVATE-TOKEN')).toBe('glpat-another-token');
    await settle();
    expect(JSON.stringify((await h.svc.payload()))).not.toContain('glpat-another-token');
  });
});

describe('GitlabPollerService — rate limit and sweepNow', () => {
  it('a 429 opens the window: retryAt on the status, sweepNow waits, and the window expires where read', async () => {
    const h = setup();
    h.fake.script.set(listPath(MS), { status: 429, headers: { 'retry-after': '30' } });
    const p = await boot(h);
    expect(p.status.retryAt).toBe(new Date(T0 + 30_000).toISOString());
    expect(p.status.state).toBe('connected');
    expect(await h.svc.sweepNow()).toEqual({ kind: 'wait', retryAt: T0 + 30_000 });

    h.clock.now = T0 + 30_001;
    expect((await h.svc.payload()).status.retryAt).toBeNull();
  });

  it('one sweep in flight: two sweepNow() calls and a tick() share it', async () => {
    const h = setup();
    h.fake.script.set(listPath(MS), { delay: 50 });
    h.svc.onApplicationBootstrap();
    const all = Promise.all([h.svc.sweepNow(), h.svc.sweepNow(), h.svc.tick()]);
    const [a, b] = await all;
    expect(a).toEqual({ kind: 'done' });
    expect(b).toEqual({ kind: 'done' });
    const firstPages = h.fake.calls
      .map((c) => new URL(c.url))
      .filter((u) => u.pathname === listPath(MS) && u.searchParams.get('state') === 'opened' && u.searchParams.get('page') === '1');
    expect(firstPages).toHaveLength(1);
  });

  it('sweepNow() with nothing mapped answers not-armed, even straight after arm()', async () => {
    const h = setup({ repos: {} });
    h.svc.arm();
    expect(await h.svc.sweepNow()).toEqual({ kind: 'not-armed' });
    expect(await h.svc.sweepNow()).toEqual({ kind: 'not-armed' });
  });

  it('sweepNow() joins the re-arm sweep an arm() that landed mid-sweep started, rather than answering not-armed', async () => {
    const h = setup({ repos: {} });
    h.fake.script.set('/api/v4/user', { delay: 50 });
    h.svc.arm(); // sweep 1 starts, derives an empty mapping, then waits on the identity read
    h.setRepos({ TIMIFY: ['/repos/microservice'] });
    h.svc.arm(); // lands mid-sweep: sweep 1 will disarm, then re-arm itself
    expect(await h.svc.sweepNow()).toEqual({ kind: 'done' });
    expect(h.svc.armed).toBe(true);
  });

  it('sweepNow() on an armed poller sweeps again', async () => {
    const h = setup();
    await boot(h);
    const before = h.paths().filter((x) => x === listPath(MS)).length;
    expect(await h.svc.sweepNow()).toEqual({ kind: 'done' });
    expect(h.paths().filter((x) => x === listPath(MS)).length).toBeGreaterThan(before);
  });

  it('sweepNow() answers done after GITLAB_SWEEP_WAIT_MS when GitLab never answers', async () => {
    jest.useFakeTimers({ doNotFake: ['Date', 'setImmediate', 'nextTick', 'queueMicrotask'] });
    // A client that never settles at all — not even at the client's own deadline — so the only thing that can end the wait is the sweep route's bound.
    const never = (): Promise<never> => new Promise<never>(() => undefined);
    const client = { currentUser: never, listMergeRequests: never, mergeRequest: never } as unknown as GitlabClient;
    const h = setup({ client });
    h.svc.arm();
    let answer: unknown = null;
    void h.svc.sweepNow().then((r) => (answer = r));
    await jest.advanceTimersByTimeAsync(GITLAB_SWEEP_WAIT_MS - 1);
    expect(answer).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    expect(answer).toEqual({ kind: 'done' });
  });
});

/**
 * Spec §4.2/§4.3 — the sweep reads each open MR's discussions into `GitlabMr.review`. Discussions are scripted on the fake per (project, iid); the facts the fold
 * produces are `foldReview`'s own tests' business, so these cases pin WHEN a read happens, what a failure keeps, and what the project views and dispatch's
 * two reads answer.
 */
describe('GitlabPollerService — the review read', () => {
  const discPath = (project: string, iid: number): string => `${detailPath(project, iid)}/discussions`;
  const discCalls = (h: Harness, iid?: number): string[] =>
    h.fake.calls.map((c) => new URL(c.url)).filter((u) => u.pathname.endsWith('/discussions') && (iid === undefined || u.pathname.includes(`/${iid}/`))).map((u) => u.pathname + u.search);
  const mrOf = async (h: Harness, iid: number) => (await h.svc.payload()).mrs.find((m) => m.iid === iid);
  const BOT = 'coderabbitai';
  const ago = (min: number): string => new Date(T0 - min * 60_000).toISOString();

  /** A finding the bot opened and nobody resolved: one `open` thread, `major`. */
  const finding = (id: string) =>
    rawDiscussion(id, [rawNote(Number(id.replace(/\D/g, '')) || 1, BOT, '**🟠 Major**\nfix it', { resolvable: true, resolved: false })]);
  /** A person's note, filler for page-count cases. */
  const filler = (n: number) => Array.from({ length: n }, (_, i) => rawDiscussion(`f${i}`, [rawNote(1000 + i, 'ada', `note ${i}`)]));
  /** A round that landed with every finding resolved: reads `clean` while nothing happens after. */
  const cleanRound = () => [
    rawDiscussion('t1', [
      rawNote(1, 'ada', '@coderabbitai review', { created_at: ago(60), updated_at: ago(60), resolvable: true, resolved: true }),
      rawNote(2, BOT, 'on it', { created_at: ago(59), updated_at: ago(50) })
    ])
  ];
  const openMr = (iid = 412) => rawMr(iid, { source_branch: `timify-${iid}-x` });

  it('reads discussions for each open MR on the first sweep, none for merged or closed, which carry review null', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr(412), openMr(413)]);
    h.fake.seed(MS, 'merged', [rawMr(398, { state: 'merged', source_branch: 'timify-118' })]);
    h.fake.seed(MS, 'closed', [rawMr(390, { state: 'closed', source_branch: 'timify-117' })]);
    h.fake.discussions.set(`${MS}!412`, [finding('d1')]);
    await boot(h);
    expect(discCalls(h, 412)).toHaveLength(1);
    expect(discCalls(h, 413)).toHaveLength(1);
    expect(discCalls(h, 398)).toHaveLength(0);
    expect(discCalls(h, 390)).toHaveLength(0);
    expect(discCalls(h)[0]).toContain('per_page=100&page=1');
    expect((await mrOf(h, 412))?.review).toMatchObject({ open: 1, worst: 'major', failed: false, capped: false, readAt: new Date(T0).toISOString() });
    expect((await mrOf(h, 413))?.review).toMatchObject({ open: 0, landedAt: null });
    expect((await mrOf(h, 398))?.review).toBeNull();
    expect((await mrOf(h, 390))?.review).toBeNull();
  });

  it('a clean MR with an unchanged updated_at is not read again a minute later', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr()]);
    h.fake.discussions.set(`${MS}!412`, cleanRound());
    await boot(h);
    expect(h.svc.findMr(MS, 412)?.review).toMatchObject({ open: 0, landedAt: expect.any(String) });
    h.clock.now = T0 + 60_000;
    await h.svc.tick();
    expect(discCalls(h)).toHaveLength(1);
  });

  it('a changed updated_at reads again', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr()]);
    await boot(h);
    h.fake.seed(MS, 'opened', [rawMr(412, { source_branch: 'timify-412-x', updated_at: '2026-11-12T10:00:30.000Z' })]);
    h.clock.now = T0 + 60_000;
    await h.svc.tick();
    expect(discCalls(h)).toHaveLength(2);
  });

  it.each([
    [11, 2],
    [9, 1]
  ])('an open MR whose facts are %i min old and whose updated_at did not change is read %i time(s) in all (rule 2)', async (minutes, reads) => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr()]);
    h.fake.discussions.set(`${MS}!412`, [finding('d1')]);
    await boot(h);
    h.clock.now = T0 + minutes * 60_000;
    await h.svc.tick();
    expect(discCalls(h)).toHaveLength(reads);
  });

  it('250 discussions are three requests and not capped; three full pages are three requests and capped', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr(412), openMr(413)]);
    h.fake.discussions.set(`${MS}!412`, filler(250));
    h.fake.discussions.set(`${MS}!413`, filler(301));
    await boot(h);
    expect(discCalls(h, 412).map((x) => x.split('&page=')[1])).toEqual(['1', '2', '3']);
    expect(discCalls(h, 413).map((x) => x.split('&page=')[1])).toEqual(['1', '2', '3']);
    expect((await mrOf(h, 412))?.review?.capped).toBe(false);
    expect((await mrOf(h, 413))?.review?.capped).toBe(true);
  });

  it('a page that comes back short ends the read: 40 discussions is one request', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr()]);
    h.fake.discussions.set(`${MS}!412`, filler(40));
    await boot(h);
    expect(discCalls(h)).toHaveLength(1);
  });

  it('page 2 answering 500 keeps the previous facts, failed, with the previous readAt — never a fold of page 1 alone; the state turns unreachable', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr()]);
    h.fake.discussions.set(`${MS}!412`, [finding('d1')]);
    await boot(h);
    const good = (await mrOf(h, 412))?.review;
    expect(good).toMatchObject({ open: 1, failed: false });

    // Page 1 is full and its fold would DIFFER (three open findings, not one); page 2 is the one that fails.
    h.fake.discussions.set(`${MS}!412`, [finding('n1'), finding('n2'), finding('n3'), ...filler(97), finding('d9')]);
    h.fake.script.set(`${discPath(MS, 412)}?page=2`, { status: 500 });
    h.clock.now = T0 + 11 * 60_000;
    await h.svc.tick();
    expect(discCalls(h, 412).map((x) => x.split('&page=')[1])).toEqual(['1', '1', '2']);
    expect((await mrOf(h, 412))?.review).toEqual({ ...good, failed: true });
    expect((await h.svc.payload()).status.state).toBe('unreachable');
  });

  it.each([403, 500])('the first-ever read failing on page 2 (%i) leaves review null, not a fold of page 1', async (status) => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr()]);
    h.fake.discussions.set(`${MS}!412`, [finding('n1'), ...filler(99), finding('n2')]);
    h.fake.script.set(`${discPath(MS, 412)}?page=2`, { status });
    await boot(h);
    expect(discCalls(h, 412).map((x) => x.split('&page=')[1])).toEqual(['1', '2']);
    expect((await mrOf(h, 412))?.review).toBeNull();
  });

  it('a failed read leaves the MR due: the next sweep asks again even though updated_at never changed', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr()]);
    h.fake.script.set(discPath(MS, 412), { status: 404 });
    await boot(h);
    expect((await mrOf(h, 412))?.review).toBeNull();
    h.fake.script.delete(discPath(MS, 412));
    h.clock.now = T0 + 60_000;
    await h.svc.tick();
    expect(discCalls(h)).toHaveLength(2);
    expect((await mrOf(h, 412))?.review).toMatchObject({ failed: false });
  });

  it('a failed read stays due after its trigger passes the stuck line: re-read even though updated_at never changed and the state is no longer reviewing', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr()]);
    // A trigger 5 minutes old with no landing: `reviewing` at the first read.
    h.fake.discussions.set(`${MS}!412`, [
      rawDiscussion('t1', [rawNote(1, 'ada', '@coderabbitai review', { created_at: ago(5), updated_at: ago(5), resolvable: true, resolved: true })])
    ]);
    await boot(h);
    expect(h.svc.findMr(MS, 412)?.review).toMatchObject({ failed: false });
    h.fake.script.set(discPath(MS, 412), { status: 500 });
    h.clock.now = T0 + 11 * 60_000;
    await h.svc.tick();
    expect((await mrOf(h, 412))?.review).toMatchObject({ failed: true });
    const before = discCalls(h, 412).length;
    // 45 minutes after the trigger: past the 30-minute stuck line, so the state is `none` and the old rules would call it not due.
    h.fake.script.delete(discPath(MS, 412));
    h.clock.now = T0 + 40 * 60_000;
    await h.svc.tick();
    expect(discCalls(h, 412)).toHaveLength(before + 1);
    expect((await mrOf(h, 412))?.review).toMatchObject({ failed: false });
  });

  it('page 1 answering 429 opens the window and stops the sweep; unread MRs keep their last good review, not failed', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr(412), openMr(413)]);
    h.fake.discussions.set(`${MS}!412`, [finding('d1')]);
    h.fake.discussions.set(`${MS}!413`, [finding('d2'), finding('d3')]);
    await boot(h);
    const last413 = (await mrOf(h, 413))?.review;
    expect(last413).toMatchObject({ open: 2 });

    h.fake.seed(MS, 'opened', [
      rawMr(412, { source_branch: 'timify-412-x', updated_at: '2026-11-12T10:00:30.000Z', head_pipeline: { status: 'failed' } }),
      rawMr(413, { source_branch: 'timify-413-x', updated_at: '2026-11-12T10:00:30.000Z', head_pipeline: { status: 'failed' } })
    ]);
    h.fake.script.set(discPath(MS, 412), { status: 429, headers: { 'retry-after': '30' } });
    h.clock.now = T0 + 60_000;
    await h.svc.tick();
    expect((await h.svc.payload()).status.retryAt).toBe(new Date(T0 + 60_000 + 30_000).toISOString());
    expect(discCalls(h, 413)).toHaveLength(1);
    expect(h.paths().filter((x) => x === detailPath(MS, 413))).toHaveLength(1);
    expect((await mrOf(h, 413))?.review).toEqual(last413);
    expect((await mrOf(h, 413))?.review?.failed).toBe(false);
  });

  it('a 401 on a discussions page re-reads the identity, as the detail read does', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr()]);
    await boot(h);
    expect(h.userCalls()).toBe(1);
    h.fake.seed(MS, 'opened', [rawMr(412, { source_branch: 'timify-412-x', updated_at: '2026-11-12T10:00:30.000Z' })]);
    h.fake.script.set(discPath(MS, 412), { status: 401 });
    h.clock.now = T0 + 60_000;
    await h.svc.tick();
    expect(h.userCalls()).toBe(2);
  });

  it('a stopped sweep skips the review read of every later MR, and a stop in the detail read skips that MR\'s own', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr(412), openMr(413)]);
    h.fake.script.set(detailPath(MS, 412), { status: 429 });
    await boot(h);
    expect(discCalls(h)).toHaveLength(0);
    expect((await mrOf(h, 412))?.review).toBeNull();
  });

  it('merged MRs, when they leave the open list, drop their review', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [openMr()]);
    h.fake.discussions.set(`${MS}!412`, [finding('d1')]);
    await boot(h);
    h.fake.seed(MS, 'opened', []);
    h.fake.seed(MS, 'merged', [rawMr(412, { state: 'merged', source_branch: 'timify-412-x' })]);
    h.clock.now = T0 + 60_000;
    await h.svc.tick();
    expect((await mrOf(h, 412))?.review).toBeNull();
  });

  it('the bot is BM_GITLAB_REVIEW_BOT, trimmed; blank means coderabbitai', async () => {
    const h = setup({ env: { BM_GITLAB_SITE: SITE, BM_GITLAB_TOKEN: TOKEN, BM_GITLAB_REVIEW_BOT: ' reviewbot ' } });
    h.fake.seed(MS, 'opened', [openMr()]);
    h.fake.discussions.set(`${MS}!412`, [rawDiscussion('d1', [rawNote(1, 'reviewbot', '**Minor**\nx', { resolvable: true, resolved: false })]), finding('d2')]);
    await boot(h);
    expect((await mrOf(h, 412))?.review).toMatchObject({ open: 1, worst: 'minor' });
  });
});

/** Spec §5.2 "Review candidates": the project views' `repos`, and dispatch's two cache-only reads. */
describe('GitlabPollerService — the changed-file count', () => {
  const mrOf = async (h: Harness, iid: number) => (await h.svc.payload()).mrs.find((m) => m.iid === iid);
  const open = (iid: number, count: string) => rawMr(iid, { source_branch: `timify-${iid}-x`, changes_count: count });

  it('an open MR with a 200 detail read carries its count; a failed read, then a stopped sweep, keep it', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [open(412, '23')]);
    await boot(h);
    expect((await mrOf(h, 412))?.changes).toEqual({ files: 23, capped: false });

    h.fake.script.set(detailPath(MS, 412), { status: 500 });
    h.clock.now = T0 + POLL_MS;
    await h.svc.tick();
    expect((await mrOf(h, 412))?.changes).toEqual({ files: 23, capped: false });

    // A 429 on the detail read is the stop; the next sweep's MR is skipped outright by it.
    h.fake.seed(MS, 'opened', [open(412, '23'), open(413, '4')]);
    h.fake.script.set(detailPath(MS, 412), { status: 429 });
    h.clock.now = T0 + 2 * POLL_MS;
    await h.svc.tick();
    expect((await mrOf(h, 412))?.changes).toEqual({ files: 23, capped: false });
    expect((await mrOf(h, 413))?.changes).toBeNull();
  });

  it('a stop before the MR is reached keeps its last good count', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [open(412, '23'), open(413, '4')]);
    await boot(h);
    h.fake.script.set(detailPath(MS, 412), { status: 429 });
    h.clock.now = T0 + POLL_MS;
    await h.svc.tick();
    expect((await mrOf(h, 413))?.changes).toEqual({ files: 4, capped: false });
  });

  it('an open MR never read successfully is null', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [open(412, '23')]);
    h.fake.script.set(detailPath(MS, 412), { status: 500 });
    await boot(h);
    expect((await mrOf(h, 412))?.changes).toBeNull();
  });

  it('merged and closed MRs are null even with a raw count on the list row', async () => {
    const h = setup();
    h.fake.seed(MS, 'merged', [rawMr(398, { state: 'merged', source_branch: 'fix/timify-118', changes_count: '9' })]);
    h.fake.seed(MS, 'closed', [rawMr(390, { state: 'closed', source_branch: 'timify-117', changes_count: '8' })]);
    await boot(h);
    expect((await mrOf(h, 398))?.changes).toBeNull();
    expect((await mrOf(h, 390))?.changes).toBeNull();
  });

  it('two open MRs keep their own counts', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [open(412, '23'), open(413, '4')]);
    await boot(h);
    expect((await mrOf(h, 412))?.changes).toEqual({ files: 23, capped: false });
    expect((await mrOf(h, 413))?.changes).toEqual({ files: 4, capped: false });
  });
});

describe('GitlabPollerService — repos per Jira project, findMr and reposFor', () => {
  const GRP = 'grp/proj';
  const mapped = async () => {
    const origins: Record<string, string> = {
      '/a/one': `git@${SITE}:${GRP}.git`,
      '/a/two': `git@${SITE}:${GRP}.git`,
      '/a/three': `git@${SITE}:grp/other.git`,
      '/b/four': `git@${SITE}:${GRP}.git`
    };
    return origins;
  };

  async function harness(): Promise<Harness> {
    const origins = await mapped();
    const fake = new FakeGitlab();
    const h = setup({ repos: { PAY: ['/a/one', '/a/two', '/a/three'], OPS: ['/b/four'] }, fake });
    // `setup` reads origins from its fixed table; point the service at this test's instead.
    (h.svc as unknown as { readOrigin: (p: string) => Promise<string | null> }).readOrigin = async (p) => origins[p] ?? null;
    fake.seed(GRP, 'opened', [rawMr(15958, { source_branch: 'pay-7-x' })]);
    return h;
  }

  it("each Jira project's view lists only its own paths for the project", async () => {
    const h = await harness();
    const p = await boot(h);
    expect(p.jiraProjects.PAY.find((v) => v.path === GRP)?.repos).toEqual(['/a/one', '/a/two']);
    expect(p.jiraProjects.PAY.find((v) => v.path === 'grp/other')?.repos).toEqual(['/a/three']);
    expect(p.jiraProjects.OPS.find((v) => v.path === GRP)?.repos).toEqual(['/b/four']);
  });

  it('reposFor answers the same lists, and [] for an unmapped pair', async () => {
    const h = await harness();
    await boot(h);
    expect(h.svc.reposFor('PAY', GRP)).toEqual(['/a/one', '/a/two']);
    expect(h.svc.reposFor('OPS', GRP)).toEqual(['/b/four']);
    expect(h.svc.reposFor('PAY', 'grp/none')).toEqual([]);
    expect(h.svc.reposFor('XYZ', GRP)).toEqual([]);
  });

  it('findMr is the cached MR, exact on project and iid, and makes no request', async () => {
    const h = await harness();
    await boot(h);
    const calls = h.fake.calls.length;
    expect(h.svc.findMr(GRP, 15958)).toMatchObject({ iid: 15958, project: GRP, state: 'opened' });
    expect(h.svc.findMr('GRP/proj', 15958)).toBeNull();
    expect(h.svc.findMr(GRP, 1)).toBeNull();
    h.svc.reposFor('PAY', GRP);
    expect(h.fake.calls).toHaveLength(calls);
  });
});

/**
 * #527 — the sweep's cadence is this machine's `gitlab-sync.json` interval, read at every `schedule()`. Fake timers read a pending timer's delay (Date and
 * the event-loop turns a Response body needs stay real, as in the sweep-wait case above); the poller's own clock is the harness's. A sweep is counted by the
 * one request every sweep makes first: the opened list's page 1.
 */
describe('GitlabPollerService — the sweep interval', () => {
  const sweeps = (h: Harness): number =>
    h.fake.calls
      .map((c) => new URL(c.url))
      .filter((u) => u.pathname === listPath(MS) && u.searchParams.get('state') === 'opened' && u.searchParams.get('page') === '1').length;

  async function advance(ms: number): Promise<void> {
    await jest.advanceTimersByTimeAsync(ms);
    await settle();
  }

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['Date', 'setImmediate', 'nextTick', 'queueMicrotask'] });
  });

  it('5m: after the first sweep the next one runs at +300 000 ms, not at +299 999', async () => {
    const h = setup({ interval: '5m' });
    await boot(h);
    expect(sweeps(h)).toBe(1);
    await advance(299_999);
    expect(sweeps(h)).toBe(1);
    await advance(1);
    expect(sweeps(h)).toBe(2);
  });

  it('15s: the next sweep runs at +15 000 ms', async () => {
    const h = setup({ interval: '15s' });
    await boot(h);
    await advance(14_999);
    expect(sweeps(h)).toBe(1);
    await advance(1);
    expect(sweeps(h)).toBe(2);
  });

  it('off: one bootstrap sweep, then no timer — yet armed, and the status says off', async () => {
    const h = setup({ interval: 'off' });
    const p = await boot(h);
    await settle();
    expect(sweeps(h)).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
    expect(h.svc.armed).toBe(true);
    expect(p.status.interval).toBe('off');
    expect(p.status.armed).toBe(true);
  });

  it('off, armed: sweepNow() sweeps once more and the poller stays parked', async () => {
    const h = setup({ interval: 'off' });
    await boot(h);
    expect(await h.svc.sweepNow()).toEqual({ kind: 'done' });
    expect(sweeps(h)).toBe(2);
    expect(h.svc.armed).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('off, armed: a repos save runs exactly one more sweep, then parks again', async () => {
    const h = setup({ interval: 'off' });
    await boot(h);
    for (const l of h.listeners) l();
    await settle();
    expect(sweeps(h)).toBe(2);
    expect(jest.getTimerCount()).toBe(0);
    expect(h.svc.armed).toBe(true);
    await advance(600_000);
    expect(sweeps(h)).toBe(2);
  });

  it('off: a sweep that maps zero projects disarms, and sweepNow() then answers not-armed', async () => {
    const h = setup({ interval: 'off' });
    await boot(h);
    h.setRepos({ TIMIFY: ['/repos/gh'] });
    for (const l of h.listeners) l();
    await settle();
    expect(h.svc.armed).toBe(false);
    expect(await h.svc.sweepNow()).toEqual({ kind: 'not-armed' });
  });

  it('reschedule() from a pending 5m timer to 15s: the sweep runs 15 s after the call', async () => {
    const h = setup({ interval: '5m' });
    await boot(h);
    await advance(100_000);
    h.setInterval('15s');
    await h.svc.reschedule();
    await advance(14_999);
    expect(sweeps(h)).toBe(1);
    await advance(1);
    expect(sweeps(h)).toBe(2);
  });

  it('reschedule() from a pending 1m timer to off: the timer is cancelled, the poller parked, no sweep in ten minutes', async () => {
    const h = setup({ interval: '1m' });
    await boot(h);
    h.setInterval('off');
    await h.svc.reschedule();
    expect(jest.getTimerCount()).toBe(0);
    expect(h.svc.armed).toBe(true);
    await advance(600_000);
    expect(sweeps(h)).toBe(1);
  });

  it('reschedule() while parked, to 1m: a sweep a minute later, not at once', async () => {
    const h = setup({ interval: 'off' });
    await boot(h);
    h.setInterval('1m');
    await h.svc.reschedule();
    await settle();
    expect(sweeps(h)).toBe(1);
    await advance(59_999);
    expect(sweeps(h)).toBe(1);
    await advance(1);
    expect(sweeps(h)).toBe(2);
  });

  it('reschedule() on an unarmed (unconfigured) poller: no timer and no request', async () => {
    const h = setup({ env: {} });
    h.svc.onApplicationBootstrap();
    await h.svc.reschedule();
    await settle();
    expect(jest.getTimerCount()).toBe(0);
    expect(h.fake.calls).toHaveLength(0);
  });

  it('inside a 429 window ending 90 s ahead, a 15s interval waits the window out', async () => {
    const h = setup({ interval: '15s' });
    h.fake.script.set(listPath(MS), { status: 429, headers: { 'retry-after': '90' } });
    await boot(h);
    h.fake.script.delete(listPath(MS));
    // The poller reads the harness's clock, not the faked timers. The clock is moved past the window FIRST, so a timer armed at the bare 15 s would fire
    // into an expired window and ask GitLab (sweeps 2 at +15 s) — while a sweep fired inside the window asks nothing, which is why keeping the clock in
    // step with the timers could not tell the two apart. Only the 90 s timer `max(ms, retryAt - now)` arms leaves the count at 1 until +90 s.
    h.clock.now = T0 + 90_000;
    await advance(15_000);
    expect(sweeps(h)).toBe(1);
    await advance(74_999);
    expect(sweeps(h)).toBe(1);
    await advance(1);
    expect(sweeps(h)).toBe(2);
  });

  it('unconfigured: the status carries the interval too — the default, or the harness value', async () => {
    expect((await setup({ env: {} }).svc.payload()).status.interval).toBe('1m');
    expect((await setup({ env: {}, interval: '5m' }).svc.payload()).status.interval).toBe('5m');
  });

  it('off: a repos save that lands mid-sweep gets exactly one more sweep after it, then parks', async () => {
    const h = setup({ interval: 'off' });
    await boot(h);
    h.fake.script.set(listPath(MS), { delay: 50 });
    const pending = h.svc.sweepNow();
    await settle();
    expect(sweeps(h)).toBe(2);
    for (const l of h.listeners) l();
    // The delay answers every list read of a sweep (opened, merged, closed), so each sweep takes several 50 ms steps; parked, nothing else is pending.
    for (let i = 0; i < 20; i++) await advance(50);
    expect(await pending).toEqual({ kind: 'done' });
    expect(sweeps(h)).toBe(3);
    expect(jest.getTimerCount()).toBe(0);
    expect(h.svc.armed).toBe(true);
  });
});

/** The opened list's page 1 — the one request every sweep of `MS` makes first — counted; the interval describe's definition. */
const sweepsOf = (h: Harness): number =>
  h.fake.calls
    .map((c) => new URL(c.url))
    .filter((u) => u.pathname === listPath(MS) && u.searchParams.get('state') === 'opened' && u.searchParams.get('page') === '1').length;

async function advanceBy(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
  await settle();
}

/** A poller on `h`'s fake and clock whose repos read is `read`, with every other dep the harness's; `ready` is the boot's wait when given. */
function pollerWith(
  h: Harness,
  read: () => Promise<Record<string, string[]>>,
  extra: { ready?: () => Promise<void>; interval?: () => Promise<SyncInterval> } = {}
): GitlabPollerService {
  const svc = new GitlabPollerService(
    new GitlabClient(h.fake.fetch),
    { onReposChanged: () => undefined },
    {
      repos: read,
      readOrigin: async (p) => ORIGINS[p] ?? null,
      env: () => ({ BM_GITLAB_SITE: SITE, BM_GITLAB_TOKEN: TOKEN }),
      now: () => h.clock.now,
      interval: extra.interval ?? (() => Promise.resolve('1m')),
      ...(extra.ready === undefined ? {} : { ready: extra.ready })
    }
  );
  made.push(svc);
  return svc;
}

describe('GitlabPollerService — the interval store is down', () => {
  it('a DatabaseUnavailableError from the interval read is the default 1m in the payload', async () => {
    const down = jest.fn(async (): Promise<SyncInterval> => {
      throw new DatabaseUnavailableError();
    });
    const svc = new GitlabPollerService(
      new GitlabClient(new FakeGitlab().fetch),
      { onReposChanged: () => undefined },
      { env: () => ({}), interval: down }
    );
    expect((await svc.payload()).status.interval).toBe('1m');
    expect(down).toHaveBeenCalled();
  });

  it('…and for the schedule: an armed poller whose interval read throws sweeps again at +60 000 ms, not at +59 999, and says nothing', async () => {
    jest.useFakeTimers({ doNotFake: ['Date', 'setImmediate', 'nextTick', 'queueMicrotask'] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = setup();
    const svc = pollerWith(h, async () => ({ TIMIFY: ['/repos/microservice'] }), {
      interval: async () => {
        throw new DatabaseUnavailableError();
      }
    });
    svc.arm();
    await svc.tick();
    await settle();
    expect(sweepsOf(h)).toBe(1);
    await advanceBy(59_999);
    expect(sweepsOf(h)).toBe(1);
    await advanceBy(1);
    expect(sweepsOf(h)).toBe(2);
    // A down store is routine: the default stands in without a line in the log.
    expect(warn.mock.calls.filter((c) => String(c[0]).startsWith('gitlab interval read failed'))).toHaveLength(0);
    warn.mockRestore();
  });

  it('any other failure of the interval read is the default too, and is logged once', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const svc = new GitlabPollerService(
      new GitlabClient(new FakeGitlab().fetch),
      { onReposChanged: () => undefined },
      { env: () => ({}), interval: async () => Promise.reject(new Error('bug')) }
    );
    expect((await svc.payload()).status.interval).toBe('1m');
    expect((await svc.payload()).status.interval).toBe('1m');
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('bug'))).toHaveLength(1);
    warn.mockRestore();
  });
});

describe('GitlabPollerService — the repos store is down or broken', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['Date', 'setImmediate', 'nextTick', 'queueMicrotask'] });
  });

  /**
   * Two sweeps against a failing repos read, a minute apart, then one against a healthy one a minute after that. Answers how many `gitlab repos read failed`
   * lines the two failures logged: the DB case must be silent and any other failure is news once (`logOnce`), not once per minute.
   */
  async function stopped(failure: Error): Promise<number> {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = setup({ interval: '1m' });
    let broken = true;
    const read = jest.fn(async () => {
      if (broken) throw failure;
      return { TIMIFY: ['/repos/microservice'] };
    });
    const svc = pollerWith(h, read);
    // arm(), not the bootstrap hook: the boot fires its own identity read (spec 5.2), which is not a sweep.
    svc.arm();
    await svc.tick();
    await settle();
    // No outbound call at all: the identity GET is behind the repos read.
    expect(h.fake.calls.length).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
    // The chain survived and retries at the GitLab interval — exactly a minute, never a hot loop against a down store.
    await advanceBy(59_999);
    expect(read).toHaveBeenCalledTimes(1);
    await advanceBy(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(h.fake.calls.length).toBe(0);
    // The store answers again: the next sweep, a minute after the last skip, asks GitLab.
    broken = false;
    await advanceBy(59_999);
    expect(sweepsOf(h)).toBe(0);
    await advanceBy(1);
    expect(sweepsOf(h)).toBe(1);
    const logged = warn.mock.calls.filter((c) => String(c[0]).startsWith('gitlab repos read failed')).length;
    warn.mockRestore();
    return logged;
  }

  it('a DatabaseUnavailableError from the repos read skips the sweep with no outbound call, retries at 1m, and logs nothing', async () => {
    expect(await stopped(new DatabaseUnavailableError())).toBe(0);
  });

  it('a non-DB error from the repos read skips the sweep the same way, the chain survives (R11), and it is logged once', async () => {
    expect(await stopped(new Error('boom'))).toBe(1);
  });

  /** A repos store that is not ready until `open()` — `JiraConfigRepository` before the import settles — and the `ready` wait that resolves with it. */
  function bootWindow(): { read: jest.Mock; ready: () => Promise<void>; open: () => void } {
    let isReady = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const read = jest.fn(async () => {
      if (!isReady) throw new DatabaseUnavailableError();
      return { TIMIFY: ['/repos/microservice'] };
    });
    return {
      read,
      ready: () => gate,
      open: () => {
        isReady = true;
        release();
      }
    };
  }

  it('boot before the repos store is ready: nothing armed or read until it is, then one sweep at once — not a full interval later', async () => {
    const h = setup();
    const w = bootWindow();
    const svc = pollerWith(h, w.read, { ready: w.ready });
    svc.onApplicationBootstrap();
    await settle();
    // Unarmed while the repos cannot be read: nothing mapped to poll, and no sweep that is bound to skip.
    expect(w.read).not.toHaveBeenCalled();
    expect(svc.armed).toBe(false);
    expect(sweepsOf(h)).toBe(0);
    w.open();
    await settle();
    expect(sweepsOf(h)).toBe(1);
    expect((await svc.payload()).status).toMatchObject({ state: 'connected', mappedRepos: 1 });
    // And the cadence then counts from that sweep.
    await advanceBy(59_999);
    expect(sweepsOf(h)).toBe(1);
    await advanceBy(1);
    expect(sweepsOf(h)).toBe(2);
  });

  it('a Sync now in the boot window skips; once the store is ready its full-interval timer is dropped and the sweep runs at once', async () => {
    const h = setup();
    const w = bootWindow();
    const svc = pollerWith(h, w.read, { ready: w.ready });
    svc.onApplicationBootstrap();
    // `POST /api/gitlab/sweep` calls `arm()` then `sweepNow()`: the sweep skips on the unreadable repos and schedules the next one a minute out.
    svc.arm();
    await svc.sweepNow();
    expect(w.read).toHaveBeenCalledTimes(1);
    expect(sweepsOf(h)).toBe(0);
    w.open();
    await settle();
    expect(sweepsOf(h)).toBe(1);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('a store already ready at boot is swept once, not twice', async () => {
    const h = setup();
    const svc = pollerWith(h, async () => ({ TIMIFY: ['/repos/microservice'] }), { ready: () => Promise.resolve() });
    svc.onApplicationBootstrap();
    await settle();
    await advanceBy(59_999);
    expect(sweepsOf(h)).toBe(1);
  });
});

describe('GitlabPollerService — a 200 that is not JSON (#865)', () => {
  it('a merge-request list that cannot be read keeps the project’s MRs and polledAt, and records failed', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [rawMr(412, { source_branch: 'feature/TIMIFY-1-x' })]);
    const before = (await boot(h)).jiraProjects.TIMIFY[0];
    expect(before).toMatchObject({ failed: false });
    expect((await h.svc.payload()).mrs.map((m) => m.iid)).toEqual([412]);

    h.clock.now = T0 + POLL_MS;
    h.fake.script.set(listPath(MS), { status: 200, raw: '<html>sign in</html>' });
    await h.svc.tick();
    const after = await h.svc.payload();
    expect(after.jiraProjects.TIMIFY[0]).toMatchObject({ failed: true, polledAt: before.polledAt });
    expect(after.mrs.map((m) => m.iid)).toEqual([412]);
  });
});

/** The client lets an empty body and any JSON through as a success; the poller knows an MR's detail is an object and a discussions page an array (#865). */
describe('GitlabPollerService — a 200 that does not carry what the read must (#865)', () => {
  const REASON = 'GitLab answered 200 with a body that could not be read';
  const discPath = (iid: number): string => `${detailPath(MS, iid)}/discussions`;
  const pagesAsked = (h: Harness): (string | null)[] =>
    h.fake.calls.map((c) => new URL(c.url)).filter((u) => u.pathname === discPath(412)).map((u) => u.searchParams.get('page'));
  const mr = (partial: Partial<RawMr> = {}): RawMr =>
    rawMr(412, { source_branch: 'timify-412-x', head_pipeline: { status: 'failed' }, changes_count: '23', ...partial });
  const finding = (id: number) => rawDiscussion(`d${id}`, [rawNote(id, 'coderabbitai', '**🟠 Major**\nfix it', { resolvable: true, resolved: false })]);
  const fullPage = () => Array.from({ length: 100 }, (_, i) => finding(i + 1));

  describe.each([
    ['an empty body', ''],
    ['a JSON null', 'null'],
    ['a JSON array', '[]']
  ])('a detail read answering %s', (_name, raw) => {
    it('keeps the last good pipeline and count, and the sweep reads unanswered until one succeeds', async () => {
      const h = setup();
      h.fake.seed(MS, 'opened', [mr()]);
      await boot(h);
      expect(h.svc.findMr(MS, 412)).toMatchObject({ pipeline: 'failed', changes: { files: 23, capped: false } });

      h.fake.script.set(detailPath(MS, 412), { status: 200, raw });
      h.clock.now = T0 + POLL_MS;
      await h.svc.tick();
      expect(h.svc.findMr(MS, 412)).toMatchObject({ pipeline: 'failed', changes: { files: 23, capped: false } });
      const p = await h.svc.payload();
      expect(p.status).toMatchObject({ state: 'unreachable', httpStatus: null, reason: REASON });
      // The lists were read: the project itself did not fail.
      expect(p.jiraProjects.TIMIFY[0]).toMatchObject({ failed: false, polledAt: new Date(T0 + POLL_MS).toISOString() });

      h.fake.script.delete(detailPath(MS, 412));
      h.clock.now = T0 + 2 * POLL_MS;
      await h.svc.tick();
      expect((await h.svc.payload()).status.state).toBe('connected');
    });

    it('with nothing read before leaves pipeline none and changes null, and the sweep reads unanswered', async () => {
      const h = setup();
      h.fake.seed(MS, 'opened', [mr()]);
      h.fake.script.set(detailPath(MS, 412), { status: 200, raw });
      const p = await boot(h);
      expect(p.mrs[0]).toMatchObject({ pipeline: 'none', changes: null });
      expect(p.status).toMatchObject({ state: 'unreachable', httpStatus: null, reason: REASON });
    });
  });

  it('a detail read that does carry an MR is the answer: no pipeline is none and an unusable count is null, over the previous ones', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [mr()]);
    await boot(h);
    h.fake.seed(MS, 'opened', [mr({ head_pipeline: null, changes_count: null })]);
    h.clock.now = T0 + POLL_MS;
    await h.svc.tick();
    expect(h.svc.findMr(MS, 412)).toMatchObject({ pipeline: 'none', changes: null });
    expect((await h.svc.payload()).status.state).toBe('connected');
  });

  describe.each([
    ['an empty body', ''],
    ['a JSON object', '{"message":"hello"}']
  ])('a discussions page answering %s', (_name, raw) => {
    it('keeps the previous facts, flagged failed, and is asked again next sweep though updated_at never moved', async () => {
      const h = setup();
      h.fake.seed(MS, 'opened', [mr()]);
      h.fake.discussions.set(`${MS}!412`, [finding(1)]);
      await boot(h);
      const good = h.svc.findMr(MS, 412)?.review;
      expect(good).toMatchObject({ open: 1, failed: false });

      h.fake.script.set(discPath(412), { status: 200, raw });
      h.clock.now = T0 + 11 * 60_000;
      await h.svc.tick();
      expect(h.svc.findMr(MS, 412)?.review).toEqual({ ...good, failed: true });
      expect((await h.svc.payload()).status).toMatchObject({ state: 'unreachable', httpStatus: null, reason: REASON });

      h.fake.script.delete(discPath(412));
      h.clock.now += POLL_MS;
      await h.svc.tick();
      expect(pagesAsked(h)).toHaveLength(3);
      expect(h.svc.findMr(MS, 412)?.review).toMatchObject({ open: 1, failed: false, readAt: new Date(h.clock.now).toISOString() });
    });

    it('with nothing read before leaves review null, and is asked again next sweep', async () => {
      const h = setup();
      h.fake.seed(MS, 'opened', [mr()]);
      h.fake.discussions.set(`${MS}!412`, [finding(1)]);
      h.fake.script.set(discPath(412), { status: 200, raw });
      const p = await boot(h);
      expect(p.mrs[0].review).toBeNull();
      expect(p.status).toMatchObject({ state: 'unreachable', reason: REASON });

      h.fake.script.delete(discPath(412));
      h.clock.now = T0 + POLL_MS;
      await h.svc.tick();
      expect(h.svc.findMr(MS, 412)?.review).toMatchObject({ open: 1, failed: false });
    });

    it('as page 2 after a full page 1 fails the whole read: the previous facts, or null with none, never a fold of page 1', async () => {
      const h = setup();
      h.fake.seed(MS, 'opened', [mr()]);
      h.fake.discussions.set(`${MS}!412`, fullPage());
      h.fake.script.set(`${discPath(412)}?page=2`, { status: 200, raw });
      await boot(h);
      expect(pagesAsked(h)).toEqual(['1', '2']);
      expect(h.svc.findMr(MS, 412)?.review).toBeNull();

      h.fake.discussions.set(`${MS}!412`, [finding(1)]);
      h.clock.now = T0 + POLL_MS;
      await h.svc.tick();
      const good = h.svc.findMr(MS, 412)?.review;
      expect(good).toMatchObject({ open: 1, failed: false });

      h.fake.discussions.set(`${MS}!412`, fullPage());
      h.clock.now += 11 * 60_000;
      await h.svc.tick();
      expect(pagesAsked(h)).toEqual(['1', '2', '1', '1', '2']);
      expect(h.svc.findMr(MS, 412)?.review).toEqual({ ...good, failed: true });
    });
  });

  it('an empty array is an answer: no discussions, not failed', async () => {
    const h = setup();
    h.fake.seed(MS, 'opened', [mr()]);
    h.fake.script.set(discPath(412), { status: 200, raw: '[]' });
    const p = await boot(h);
    expect(p.mrs[0].review).toMatchObject({ open: 0, failed: false });
    expect(p.status.state).toBe('connected');
  });
});
