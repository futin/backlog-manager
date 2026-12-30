import { rmSync } from 'node:fs';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../../server/src/database/database.module';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { ItemsModule } from '../../server/src/items/items.module';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GithubClient } from '../../server/src/tracker/github.client';
import { TrackerPollerService, bodyHash } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { parseClaim, renderClaim } from '../../server/src/tracker/claim';
import { TrackerSyncRepository } from '../../server/src/tracker/tracker-sync.repository';
import { FakeGithub } from '../helpers/github';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { makeProject, makeRegistry } from '../helpers/store';
import { BODY_HASH_HEADER, CLAIM_MARKER, CLAIM_STALE_MS, TICK_OUTCOME_MARKER } from '../../shared/types';
import type { ClaimRecord, ClaimRun, ItemsIndex } from '../../shared/types';

/**
 * The eight write routes and the claim protocol, end to end (task-46,
 * spec §6.2 and §6.3; `queue` is the orchestrator:queued spec's §2). The ninth,
 * `abort`, calls the dashboard and has its own suite, `test/tracker/tracker-abort.test.ts`;
 * the tenth, `review` (the execute pr-mode spec, decision 9), is covered below beside `queue`, and so are the eleventh, `plan-review`, the
 * twelfth, `points`, and the thirteenth, `unhold`.
 *
 * The network is an in-memory GitHub behind a REAL `GithubClient`
 * (`test/helpers/github.ts` — see its header for why a whole little server
 * rather than a stub per case).
 *
 * ## The settle window is zero here
 *
 * `GithubSource.settleMs` is set to `0` in `build`. The cases are about which
 * comments are in the UNION, and a real one-second wait in each of them would
 * add a minute to the suite to test nothing it is about.
 */

const REPO = 'futin/x';
const TOKEN = 'ghp_task46SentinelValueNoPayloadMayCarry';
const GITHUB_MARKER = JSON.stringify({ kind: 'github', repo: REPO });

const dirs: string[] = [];

let app: INestApplication;
let gh: FakeGithub;
let filesPath: string;
let trackerPath: string;
let registryFile: string;
const env = { ...process.env };

function project(name: string, marker?: string): string {
  const root = makeProject(name, [], marker);
  dirs.push(root);
  return root;
}

/**
 * One files project and one GitHub project in one registry, so every case can
 * assert both halves of its rule — the write lands on `gamma`, and `alpha` is
 * refused — in the same app.
 */
async function build(): Promise<void> {
  gh = new FakeGithub();
  filesPath = project('alpha');
  trackerPath = project('gamma', GITHUB_MARKER);
  registryFile = makeRegistry([
    { name: 'alpha', path: filesPath },
    { name: 'gamma', path: trackerPath }
  ]);

  const moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule, ItemsModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(registryFile)
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'tracker-sync');
  app.get(GithubSource).settleMs = 0;
  // The poller arms itself at bootstrap (a github project is registered and a
  // token is present), so a case that asserted `gh.calls` was empty would be
  // asserting against whatever that background sweep happened to have made. One
  // awaited tick, disarmed, and the log cleared — from here every recorded call
  // belongs to the case.
  await sync();
}

/** Seed the poller's cache the way a real sweep would, then forget the calls
 *  it made — every case counts the requests its OWN write produced. */
async function sync(): Promise<void> {
  const poller = app.get(TrackerPollerService);
  await poller.tick();
  poller.disarm();
  gh.calls.length = 0;
}

function post(route: string, body: Record<string, unknown>): request.Test {
  return request(app.getHttpServer()).post(`/api/items/${route}`).send(body);
}

/** The claim inside one comment of the fake, parsed back out — what every
 *  protocol case asserts against. */
function claimIn(id: number): ClaimRecord | null {
  const comment = gh.comments.get(id);
  return comment === undefined ? null : parseClaim(comment as never, () => undefined);
}

/** The registry entry the routes resolve for `gamma` — what the two
 *  adapter-level cases below pass in place of going through HTTP. */
function registryEntry(): { name: string; path: string; createdAt: string } {
  return { name: 'gamma', path: trackerPath, createdAt: '2026-08-26T00:00:00.000Z' };
}

function record(over: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    v: 1,
    session: 'A',
    phase: 'groom',
    at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat: new Date().toISOString(),
    counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
    ...over
  };
}

beforeEach(async () => {
  process.env[GITHUB_TOKEN_ENV] = TOKEN;
  await build();
});

afterEach(async () => {
  await app.close();
  process.env = { ...env };
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/* =========================================================================
 * The project gate — the four refusals answered before any adapter is reached.
 * ========================================================================= */

describe('the project gate', () => {
  it('refuses a files project with a 400 naming files, and makes no request', async () => {
    const res = await post('create', { project: filesPath, section: 'bugs', title: 't', body: 'b' }).expect(400);
    expect(res.body.error).toMatch(/files/);
    expect(gh.calls).toEqual([]);
  });

  it('answers 404 for a path nobody registered, and makes no request', async () => {
    await post('create', { project: '/nowhere', section: 'bugs', title: 't', body: 'b' }).expect(404);
    expect(gh.calls).toEqual([]);
  });

  it('answers 400 carrying resolveSource-s own reason for an unsupported marker, and makes no request', async () => {
    const gitlab = project('delta', JSON.stringify({ kind: 'gitlab', repo: 'a/b' }));
    const file = makeRegistry([{ name: 'delta', path: gitlab }]);
    await app.close();
    const moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule, ItemsModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(file)
      .overrideProvider(GithubClient)
      .useValue(new GithubClient(gh.fetch))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
    await readyStore(app, 'tracker-sync');

    const res = await post('create', { project: gitlab, section: 'bugs', title: 't', body: 'b' }).expect(400);
    expect(res.body.error).toMatch(/unsupported source kind "gitlab"/);
    expect(gh.calls).toEqual([]);
  });

  /* 503 and not 401: a missing credential is a fact about THIS machine that the
     person reading the message can fix, and sending an empty Authorization
     header would earn a 401 that reads like a revoked token. */
  it('answers 503 naming BM_GITHUB_TOKEN when there is no token, and makes no request', async () => {
    process.env[GITHUB_TOKEN_ENV] = '';
    const res = await post('create', { project: trackerPath, section: 'bugs', title: 't', body: 'b' }).expect(503);
    expect(res.body.error).toContain('BM_GITHUB_TOKEN');
    expect(gh.calls).toEqual([]);
  });

  it('refuses a malformed body before it looks at the project at all', async () => {
    await post('create', { project: trackerPath, section: 'nonsense', title: 't', body: 'b' }).expect(400);
    await post('claim', { project: trackerPath, id: '#31', phase: 'sideways', session: 'A' }).expect(400);
    await post('release', { project: trackerPath, id: '#31', commentId: 1.5, session: 'A', reason: 'x' }).expect(400);
    expect(gh.calls).toEqual([]);
  });

  /* Another repo's URN is refused, and this is the load-bearing one: the route
     already knows which repo it is writing to, so a URN naming a different one
     is a caller asking this project's credential to write somewhere else. */
  it('refuses a URN naming another repo', async () => {
    await sync();
    await post('comment', { project: trackerPath, id: 'gh:other/y#31', body: 'hello' }).expect(404);
    expect(gh.matching('/comments', 'POST')).toEqual([]);
  });
});

/* =========================================================================
 * create / state / body / comment
 * ========================================================================= */

describe('create', () => {
  it('labels a bug type:bug and answers every handle', async () => {
    await sync();
    const res = await post('create', { project: trackerPath, section: 'bugs', title: 't', body: 'b' }).expect(201);
    expect(res.body).toEqual({ id: '#77', urn: 'gh:futin/x#77', url: 'https://github.com/futin/x/issues/77', number: 77 });

    const posts = gh.matching('/issues', 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ title: 't', body: 'b', labels: ['type:bug'] });
  });

  /* Absorption: the created issue is in the cache before the request returns,
     so the very next board read shows it. Without this a person watching the
     board would not see an issue they just filed for up to a poll interval. */
  it('shows the new item on the next /api/items with no poll tick', async () => {
    await sync();
    await post('create', { project: trackerPath, section: 'bugs', title: 'brand new', body: 'b' }).expect(201);

    /* The token is removed before the read, and that is what makes this case
       prove anything: `list` arms the poller on every call, so with a token in
       place a background sweep could fetch the issue and the assertion would
       pass with absorption reverted. With no token `shouldPoll` is false, no
       request is possible at all, and the only way `#77` can be in the payload
       is the cache the write itself filled. */
    gh.calls.length = 0;
    process.env[GITHUB_TOKEN_ENV] = '';

    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    expect((res.body as ItemsIndex).items.map((i) => i.id)).toContain('#77');
    expect(gh.calls).toEqual([]);
  });

  it('adds a kind label for a refactor', async () => {
    await sync();
    await post('create', { project: trackerPath, section: 'refactors', title: 't', body: 'b', kind: 'debt' }).expect(201);
    expect(gh.matching('/issues', 'POST')[0].body).toMatchObject({ labels: ['type:refactor', 'kind:debt'] });
  });

  /* A 400 rather than a dropped field, and no request: GitHub CREATES an
     unknown label silently on first use, so a dropped `kind: 'big'` would show
     up as a mystery grey label instead of a refusal. */
  it('refuses a kind this build does not know, without asking GitHub', async () => {
    await sync();
    await post('create', { project: trackerPath, section: 'refactors', title: 't', body: 'b', kind: 'big' }).expect(400);
    expect(gh.matching('/issues', 'POST')).toEqual([]);
  });

  it('adds the runner-fix label only for a literal true', async () => {
    await sync();
    await post('create', { project: trackerPath, section: 'tasks', title: 't', body: 'b', runnerFix: true }).expect(201);
    expect(gh.matching('/issues', 'POST')[0].body).toMatchObject({ labels: ['type:task', 'runner-fix'] });

    gh.calls.length = 0;
    await post('create', { project: trackerPath, section: 'tasks', title: 't', body: 'b', runnerFix: 'yes' }).expect(201);
    expect(gh.matching('/issues', 'POST')[0].body).toMatchObject({ labels: ['type:task'] });
  });

  /* The label rides the create call itself — one request, so an issue is never born unlabelled and then, on a failed second call, left looking approved
     to every gate (backlog-tick: a plan awaiting review must never be briefly ready). */
  it('creates the issue already labelled plan-review for planReview: true, in the create call and not a second request', async () => {
    await sync();
    await post('create', { project: trackerPath, section: 'tasks', title: 't', body: 'b', planReview: true }).expect(201);
    expect(gh.matching('/issues', 'POST')).toHaveLength(1);
    expect(gh.matching('/issues', 'POST')[0].body).toMatchObject({ labels: ['type:task', 'plan-review'] });
    expect(gh.matching('/labels', 'POST')).toEqual([]);

    gh.calls.length = 0;
    await post('create', { project: trackerPath, section: 'tasks', title: 't', body: 'b', planReview: 'yes' }).expect(201);
    expect(gh.matching('/issues', 'POST')[0].body).toMatchObject({ labels: ['type:task'] });
  });

  it('prepends the from line to the body', async () => {
    await sync();
    await post('create', { project: trackerPath, section: 'tasks', title: 't', body: '## Goal\n\ng\n', from: '#12' }).expect(201);
    expect(gh.matching('/issues', 'POST')[0].body?.body).toBe('_From #12._\n\n## Goal\n\ng\n');
  });

  /* The tracker spelling of `oos-N`: no type label at all, and a close with
     `not_planned` in the same call, which is what makes it map to out-of-scope. */
  it('creates an out-of-scope item untyped and closed not_planned', async () => {
    await sync();
    await post('create', { project: trackerPath, section: 'out-of-scope', title: 'no thanks', body: 'b' }).expect(201);

    expect(gh.matching('/issues', 'POST')[0].body).toMatchObject({ labels: [] });
    const patch = gh.matching('/issues/77', 'PATCH');
    expect(patch).toHaveLength(1);
    expect(patch[0].body).toEqual({ state: 'closed', state_reason: 'not_planned' });

    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    const created = (res.body as ItemsIndex).items.find((i) => i.id === '#77');
    expect(created?.section).toBe('out-of-scope');
    expect(created?.status).toBe('terminal');
  });

  /* #348 — the close after the create failed, and the issue is left open and untyped (deleting it to tidy up is the worse outcome, see `create`). The
     refusal names it and says how to finish it: a refusal that named only the HTTP failure sent the operator back to `new out-of-scope`, which filed a
     duplicate — the hand path has no idempotency key. The kind stays the original one, so the status and the CLI's exit code do not move. */
  it('names the filed-but-open issue and its recovery when the out-of-scope close fails', async () => {
    await sync();
    gh.failNext = { fragment: '/issues/77', status: 500, method: 'PATCH' };
    const res = await post('create', { project: trackerPath, section: 'out-of-scope', title: 'no thanks', body: 'b' }).expect(502);
    expect(res.body.status).toBe(500);
    expect(res.body.error).toContain('#77');
    expect(res.body.error).toContain('move #77 out-of-scope');
    expect(gh.issues.get(77)?.state).toBe('open');
  });
});

describe('state', () => {
  it('posts the outcome comment before it closes the issue', async () => {
    gh.issue();
    await sync();
    await post('state', { project: trackerPath, id: '#31', status: 'done', outcome: 'it worked' }).expect(201);

    const order = gh.calls.filter((c) => c.method === 'POST' || c.method === 'PATCH');
    expect(order[0].url).toContain('/issues/31/comments');
    expect(order[0].body).toEqual({ body: 'it worked' });
    expect(order[1].method).toBe('PATCH');
    expect(order[1].body).toEqual({ state: 'closed', state_reason: 'completed' });
  });

  /* #914: the outcome is free text posted under the server's own trusted account, and unlike `comment` this route carries no record of ours at all — so ANY
     marker on line 1 is refused, one this build does not know included, before anything is posted or closed. */
  it.each([CLAIM_MARKER, TICK_OUTCOME_MARKER, '<!-- bm:attention kind=parked run=run-20261220-110000 -->', '<!-- bm:later x=1 -->'])(
    'answers 400 for an outcome with %s on line 1, and leaves the issue open',
    async (marker) => {
      gh.issue();
      await sync();
      const res = await post('state', { project: trackerPath, id: '#31', status: 'done', outcome: `${marker}\n\nit worked` }).expect(400);
      expect(res.body.error).toContain('bm: comment marker');
      expect(gh.calls).toEqual([]);
      expect(gh.issues.get(31)?.state).toBe('open');
    }
  );

  it('posts an outcome that mentions a marker in a later line, and closes the issue', async () => {
    gh.issue();
    await sync();
    const outcome = `it worked\n${CLAIM_MARKER}\n`;
    await post('state', { project: trackerPath, id: '#31', status: 'done', outcome }).expect(201);
    expect(gh.comments.get(100)?.body).toBe(outcome);
    expect(gh.issues.get(31)?.state).toBe('closed');
  });

  it('closes an out-of-scope move as not_planned', async () => {
    gh.issue();
    await sync();
    await post('state', { project: trackerPath, id: '#31', status: 'out-of-scope' }).expect(201);
    expect(gh.matching('/issues/31', 'PATCH')[0].body).toEqual({ state: 'closed', state_reason: 'not_planned' });
  });

  /* The Outcome comment is the record of the work; an issue closed without it would read as finished with nothing saying how. So a failed comment
     write is the whole answer, and the close never happens. */
  it('refuses through the refusal table and closes nothing when the outcome comment fails', async () => {
    gh.issue();
    await sync();
    gh.failNext = { fragment: '/issues/31/comments', status: 500, method: 'POST' };
    const res = await post('state', { project: trackerPath, id: '#31', status: 'done', outcome: 'it worked' }).expect(502);
    expect(res.body.status).toBe(500);
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
    expect(gh.issues.get(31)?.state).toBe('open');
  });

  it('posts no comment for an empty outcome', async () => {
    gh.issue();
    await sync();
    await post('state', { project: trackerPath, id: '#31', status: 'done', outcome: '   ' }).expect(201);
    expect(gh.matching('/comments', 'POST')).toEqual([]);
  });

  /* `release` clears `in-progress` and nothing else does — a `state` that
     tidied it away would hide the honest reading that something still holds
     the item. */
  it('leaves the in-progress label alone', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-progress' }] });
    await sync();
    await post('state', { project: trackerPath, id: '#31', status: 'done' }).expect(201);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('in-progress');
    expect(gh.matching('/labels', 'DELETE')).toEqual([]);
  });

  /* #348 — `state` mirrors `moveItem` in backlog.mjs where a replay would do harm: over `not_planned` it refuses, since a `done` there turned a terminal
     rejection into `completed`. `done` over a done issue is the one place it does NOT mirror `moveItem`'s `already done`: an orchestrator merge carries
     `Fixes #<n>`, GitHub closes the issue on the push, and only then does `stage <n> merged` call this route with the Outcome — a refusal there exits 9
     and parks an item that merged. So it succeeds, posts the Outcome (once), and leaves the close GitHub made alone. */
  it('takes done on an issue already closed completed as done: posts the outcome, does not re-close', async () => {
    gh.issue({ state: 'closed', state_reason: 'completed' });
    await sync();
    await post('state', { project: trackerPath, id: '#31', status: 'done', outcome: 'merged by the run' }).expect(201);
    expect(gh.matching('/comments', 'POST')).toHaveLength(1);
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
    expect(gh.issues.get(31)?.state_reason).toBe('completed');
    // And a replay of it writes nothing at all.
    await post('state', { project: trackerPath, id: '#31', status: 'done', outcome: 'merged by the run' }).expect(201);
    expect(gh.matching('/comments', 'POST')).toHaveLength(1);
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
  });

  it('refuses either status on an issue already closed not_planned, and leaves the reason alone', async () => {
    gh.issue({ state: 'closed', state_reason: 'not_planned' });
    await sync();
    for (const status of ['done', 'out-of-scope']) {
      const res = await post('state', { project: trackerPath, id: '#31', status, outcome: 'again' }).expect(409);
      expect(res.body.error).toBe('#31 is already out-of-scope — rejection is terminal');
    }
    expect(gh.matching('/comments', 'POST')).toEqual([]);
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
    expect(gh.issues.get(31)?.state_reason).toBe('not_planned');
  });

  /* The one transition out of a closed state the files tool allows: done → out-of-scope. */
  it('rejects an issue already closed completed, with one outcome comment', async () => {
    gh.issue({ state: 'closed', state_reason: 'completed' });
    await sync();
    await post('state', { project: trackerPath, id: '#31', status: 'out-of-scope', outcome: 'not after all' }).expect(201);
    expect(gh.issues.get(31)?.state_reason).toBe('not_planned');
    expect(gh.matching('/comments', 'POST')).toHaveLength(1);
  });

  /* The partial failure the closed-guard alone cannot catch: the comment landed, the close did not, so the issue is still OPEN. The retry — or `import`'s
     resume repair — must find the comment already there and post nothing, then close. */
  it('posts the outcome once across a retry after the close failed', async () => {
    gh.issue();
    await sync();
    gh.failNext = { fragment: '/issues/31', status: 403, method: 'PATCH', headers: { 'x-ratelimit-remaining': '0' } };
    await post('state', { project: trackerPath, id: '#31', status: 'done', outcome: 'it worked' }).expect(429);
    expect(gh.issues.get(31)?.state).toBe('open');

    await post('state', { project: trackerPath, id: '#31', status: 'done', outcome: 'it worked' }).expect(201);
    expect(gh.issues.get(31)?.state).toBe('closed');
    expect([...gh.comments.values()].filter((c) => c.body === 'it worked')).toHaveLength(1);
  });

  /* The guard reads the issue FRESH: the poller's copy can say open for a whole sync interval after another machine closed it. */
  it('refuses on a fresh read even while the cached copy still says open', async () => {
    gh.issue();
    await sync();
    gh.issues.set(31, { ...gh.issues.get(31)!, state: 'closed', state_reason: 'not_planned' });
    await post('state', { project: trackerPath, id: '#31', status: 'done' }).expect(409);
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
    expect(gh.issues.get(31)?.state_reason).toBe('not_planned');
  });

  /* #1022 — `open`, the one way back out of `done`. A PR-mode run closes each issue at the merge into its run branch, so a run that ends with no pull request
     leaves issues closed whose work is on no branch anybody merges; `orchestrate.mjs reopen-merged` is the caller. */
  describe('open: reopening a finished issue', () => {
    it('reopens a closed issue: one comment, then one PATCH, and /api/items lists it as open with no poll tick', async () => {
      gh.issue({ state: 'closed', state_reason: 'completed' });
      await sync();
      const res = await post('state', { project: trackerPath, id: '#31', status: 'open', outcome: 'no PR was opened' }).expect(201);
      expect(res.body).toMatchObject({ id: '#31', status: 'open' });

      const order = gh.calls.filter((c) => c.method === 'POST' || c.method === 'PATCH');
      expect(order.map((c) => c.method)).toEqual(['POST', 'PATCH']);
      expect(order[0].body).toEqual({ body: 'no PR was opened' });
      expect(order[1].body).toEqual({ state: 'open' });

      // Token removed for the reason `create`'s own absorption case gives.
      process.env[GITHUB_TOKEN_ENV] = '';
      const index = await request(app.getHttpServer()).get('/api/items').expect(200);
      expect((index.body as ItemsIndex).items.find((i) => i.id === '#31')?.status).toBe('open');
    });

    it('reopening twice posts no second comment and sends no second PATCH', async () => {
      gh.issue({ state: 'closed', state_reason: 'completed' });
      await sync();
      const body = { project: trackerPath, id: '#31', status: 'open', outcome: 'no PR was opened' };
      await post('state', body).expect(201);
      await post('state', body).expect(201);
      expect(gh.matching('/comments', 'POST')).toHaveLength(1);
      expect(gh.matching('/issues/31', 'PATCH')).toHaveLength(1);
    });

    it('writes nothing at all to an issue that is already open', async () => {
      gh.issue();
      await sync();
      await post('state', { project: trackerPath, id: '#31', status: 'open', outcome: 'no PR was opened' }).expect(201);
      expect(gh.matching('/comments', 'POST')).toEqual([]);
      expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
    });

    /* The comment landed and the PATCH did not: the issue is still closed, so the retry reaches the comment step again. */
    it('posts the reopen comment once across a retry after the PATCH failed', async () => {
      gh.issue({ state: 'closed', state_reason: 'completed' });
      await sync();
      const body = { project: trackerPath, id: '#31', status: 'open', outcome: 'no PR was opened' };
      gh.failNext = { fragment: '/issues/31', status: 403, method: 'PATCH', headers: { 'x-ratelimit-remaining': '0' } };
      await post('state', body).expect(429);
      expect(gh.issues.get(31)?.state).toBe('closed');
      await post('state', body).expect(201);
      expect(gh.issues.get(31)?.state).toBe('open');
      expect(gh.matching('/comments', 'POST')).toHaveLength(1);
    });

    it('refuses to reopen an issue closed as not planned with a 409, and writes nothing', async () => {
      gh.issue({ state: 'closed', state_reason: 'not_planned' });
      await sync();
      const res = await post('state', { project: trackerPath, id: '#31', status: 'open', outcome: 'no PR was opened' }).expect(409);
      expect(res.body.error).toBe('#31 is already out-of-scope — rejection is terminal');
      expect(gh.matching('/comments', 'POST')).toEqual([]);
      expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
    });

    it('answers 400 for an unknown status, naming the three it takes, and reaches GitHub not at all', async () => {
      gh.issue();
      await sync();
      const res = await post('state', { project: trackerPath, id: '#31', status: 'reopened' }).expect(400);
      expect(res.body.error).toBe('status must be done, out-of-scope or open');
      expect(gh.calls).toEqual([]);
    });
  });

  it('shows the item as closed on the next read with no poll tick', async () => {
    gh.issue();
    await sync();
    await post('state', { project: trackerPath, id: '#31', status: 'done' }).expect(201);

    // Token removed for the reason `create`'s own absorption case gives.
    gh.calls.length = 0;
    process.env[GITHUB_TOKEN_ENV] = '';

    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    expect((res.body as ItemsIndex).items.find((i) => i.id === '#31')?.status).toBe('done');
    expect(gh.calls).toEqual([]);
  });
});

describe('body', () => {
  it('reads the issue fresh, then patches when the stamp matches', async () => {
    const issue = gh.issue();
    await sync();
    const res = await post('body', { project: trackerPath, id: '#31', body: 'new text', ifUpdatedAt: issue.updated_at }).expect(201);

    const gets = gh.matching('/issues/31', 'GET');
    expect(gets).toHaveLength(1);
    const patches = gh.matching('/issues/31', 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ body: 'new text' });
    expect(res.body.updatedAt).toBe(gh.issues.get(31)?.updated_at);
  });

  /* The overwrite this check exists to prevent: somebody else rewrote the body
     between the caller's read and its write. 409 carrying the CURRENT stamp, so
     the caller can re-read and re-apply without a round trip to learn it. */
  it('refuses with a 409 and the current stamp when the issue moved, and patches nothing', async () => {
    gh.issue();
    await sync();
    const res = await post('body', { project: trackerPath, id: '#31', body: 'new text', ifUpdatedAt: '2001-01-01T00:00:00Z' }).expect(409);
    expect(res.body.updatedAt).toBe('2026-09-02T10:00:00Z');
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
  });

  /* Bug #220. The stamp a caller holds is the one `show --json` printed — the
     cached issue's, which is what `GET /api/items` answers as `updated`. The
     claim protocol's own writes (the `in-progress` label on `start`, the
     claim-comment edit on `heartbeat`) move GitHub's `updated_at` without the
     cache hearing about it, so a stamp comparison alone read our own
     bookkeeping as somebody else's edit.

     Read straight from the poller's cache — the value `mapIssue` hands out as
     `updated`, byte for byte — rather than through `GET /api/items`. That
     route arms the poller, and in this suite `sync()` leaves it with no timer
     pending, so `arm()` starts a sweep at once and absorbs GitHub's newer
     stamp behind the case's back. The served app always has a timer pending,
     so a `show --json` there never sweeps. */
  function cachedStamp(): string {
    const stamp = app.get(TrackerPollerService).issue(REPO, 31)?.updated_at;
    if (typeof stamp !== 'string') throw new Error('#31 has no cached stamp');
    return stamp;
  }

  it('patches after a start, on the stamp show --json hands out, though the label add moved updated_at', async () => {
    gh.issue();
    await sync();
    await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(201);
    const stamp = cachedStamp();
    // The premise: GitHub's stamp has moved on past the one the caller holds.
    expect(gh.issues.get(31)?.updated_at).not.toBe(stamp);
    gh.calls.length = 0;

    await post('body', { project: trackerPath, id: '#31', body: 'new text', ifUpdatedAt: stamp }).expect(201);
    const patches = gh.matching('/issues/31', 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ body: 'new text' });
  });

  it('patches after a start and a heartbeat, on the stamp read between them', async () => {
    gh.issue();
    await sync();
    const claimed = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(201);
    const stamp = cachedStamp();
    await post('heartbeat', { project: trackerPath, id: '#31', commentId: claimed.body.commentId, session: 'A' }).expect(201);
    gh.calls.length = 0;

    await post('body', { project: trackerPath, id: '#31', body: 'new text', ifUpdatedAt: stamp }).expect(201);
    expect(gh.matching('/issues/31', 'PATCH')).toHaveLength(1);
    expect(gh.issues.get(31)?.body).toBe('new text');
  });

  /* The overwrite the check exists for, through the new path: the stamp still
     names the cached copy, but somebody else's groom rewrote the body since. */
  it('refuses when the body itself changed since the cached read, even though the caller holds the cached stamp', async () => {
    gh.issue();
    await sync();
    const stamp = cachedStamp();
    const theirs = gh.issues.get(31)!;
    gh.issues.set(31, { ...theirs, body: 'another machine groomed this', updated_at: '2026-09-02T11:00:00Z' });
    gh.calls.length = 0;

    const res = await post('body', { project: trackerPath, id: '#31', body: 'new text', ifUpdatedAt: stamp }).expect(409);
    expect(res.body.updatedAt).toBe('2026-09-02T11:00:00Z');
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
  });

  /* Bug #234, and the reason #220's conservative side above no longer holds: a poll between `show` and `body` used to overwrite the only copy the
     caller's stamp named, and at a 15 s poll that was nearly every groom. The poller now records which body it saw under each stamp, so the stamp still
     names a body after the cache has moved on — and a label change is not a body change. */
  it('patches after a poll moved the cache past the caller-s stamp, when only labels changed', async () => {
    gh.issue();
    await sync();
    const stamp = cachedStamp();
    const issue = gh.issues.get(31)!;
    gh.issues.set(31, { ...issue, labels: [...issue.labels, { name: 'in-progress' }], updated_at: '2026-09-02T11:00:00Z' });
    await sync();
    // The premise: the cache no longer holds the copy the caller's stamp named.
    expect(cachedStamp()).toBe('2026-09-02T11:00:00Z');

    await post('body', { project: trackerPath, id: '#31', body: 'new text', ifUpdatedAt: stamp }).expect(201);
    const patches = gh.matching('/issues/31', 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ body: 'new text' });
  });

  /* The #234 repro: a groom's own heartbeat bumps the stamp late, a poll absorbs the bump, and the groom's `body` on the stamp it read must still land. */
  it('patches after a claim, a heartbeat, its late stamp bump and a poll, on the stamp read after the claim', async () => {
    gh.issue();
    await sync();
    const claimed = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(201);
    const stamp = cachedStamp();
    await post('heartbeat', { project: trackerPath, id: '#31', commentId: claimed.body.commentId, session: 'A' }).expect(201);
    const issue = gh.issues.get(31)!;
    /* The late bump is relative to the stamp the heartbeat left, never a literal: the fake stamps a claim and a heartbeat with `Date.now()`, so a fixed
       date goes stale the day the wall clock passes it, the poll's `since` then filters the issue out, and the cache never moves. */
    const late = new Date(Date.parse(issue.updated_at) + 60_000).toISOString();
    gh.issues.set(31, { ...issue, updated_at: late });
    await sync();
    expect(cachedStamp()).toBe(late);

    await post('body', { project: trackerPath, id: '#31', body: 'new text', ifUpdatedAt: stamp }).expect(201);
    expect(gh.matching('/issues/31', 'PATCH')).toHaveLength(1);
    expect(gh.issues.get(31)?.body).toBe('new text');
  });

  /* The overwrite the check exists for, with a poll in between: the per-stamp record names the OLD body, which is not the one GitHub holds now. */
  it('refuses when the body itself changed and a poll has absorbed the change', async () => {
    gh.issue();
    await sync();
    const stamp = cachedStamp();
    const theirs = gh.issues.get(31)!;
    gh.issues.set(31, { ...theirs, body: 'another machine groomed this', updated_at: '2026-09-02T11:00:00Z' });
    await sync();

    const res = await post('body', { project: trackerPath, id: '#31', body: 'new text', ifUpdatedAt: stamp }).expect(409);
    expect(res.body.updatedAt).toBe('2026-09-02T11:00:00Z');
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
  });

  /* A later label-only change must not launder an earlier body change: the record is read at the CALLER'S stamp, never at the newest one. */
  it('refuses when a poll saw a body change and a later poll a label change', async () => {
    gh.issue();
    await sync();
    const stamp = cachedStamp();
    const theirs = gh.issues.get(31)!;
    gh.issues.set(31, { ...theirs, body: 'another machine groomed this', updated_at: '2026-09-02T11:00:00Z' });
    await sync();
    const edited = gh.issues.get(31)!;
    gh.issues.set(31, { ...edited, labels: [...edited.labels, { name: 'in-progress' }], updated_at: '2026-09-02T12:00:00Z' });
    await sync();

    const res = await post('body', { project: trackerPath, id: '#31', body: 'new text', ifUpdatedAt: stamp }).expect(409);
    expect(res.body.updatedAt).toBe('2026-09-02T12:00:00Z');
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
  });
});

describe('comment', () => {
  it('appends a comment and answers its id and url', async () => {
    gh.issue();
    await sync();
    const res = await post('comment', { project: trackerPath, id: '#31', body: 'a note' }).expect(201);
    expect(res.body.commentId).toBe(100);
    expect(res.body.url).toContain('#issuecomment-100');
    expect(gh.comments.get(100)?.body).toBe('a note');
  });

  it('answers 404 for an issue that does not exist, and posts no comment', async () => {
    await sync();
    await post('comment', { project: trackerPath, id: '#31', body: 'a note' }).expect(404);
    expect(gh.matching('/comments', 'POST')).toEqual([]);
  });

  it('answers 502 carrying the upstream status when the comment write is not a 201, and absorbs nothing', async () => {
    gh.issue();
    await sync();
    gh.failNext = { fragment: '/issues/31/comments', status: 502 };
    const res = await post('comment', { project: trackerPath, id: '#31', body: 'a note' }).expect(502);
    expect(res.body).toEqual({ error: 'failed on purpose', status: 502 });
    expect(gh.comments.size).toBe(0);
  });

  /* #914: the server posts this text under its own trusted account, so a claim on line 1 would BE a claim — one that never ran the protocol. */
  it.each([
    ['LF', renderClaim(record())],
    ['CRLF', renderClaim(record()).replace(/\n/g, '\r\n')]
  ])('answers 400 for a text with the claim marker on line 1 (%s), and sends nothing to GitHub', async (_label, body) => {
    gh.issue();
    await sync();
    const res = await post('comment', { project: trackerPath, id: '#31', body }).expect(400);
    expect(res.body.error).toContain('claim marker');
    expect(gh.calls).toEqual([]);
    expect(gh.comments.size).toBe(0);
  });

  it.each([
    ['a tick outcome', `${TICK_OUTCOME_MARKER}\n\n\`\`\`json\n{}\n\`\`\`\n`],
    ['an attention entry', '<!-- bm:attention kind=parked run=run-20261220-110000 -->\n\n@futin parked'],
    ['a text that mentions the claim marker further down', `a note\n${CLAIM_MARKER}\n`]
  ])('posts %s as it stands', async (_label, body) => {
    gh.issue();
    await sync();
    await post('comment', { project: trackerPath, id: '#31', body }).expect(201);
    expect(gh.comments.get(100)?.body).toBe(body);
  });

  /* A secondary limit carries no reset header and no zero `remaining` — only GitHub's sentence says what it is — so without the `secondary` branch of
     `refusalFor` it would fall through to `upstream` and answer a 502, which a caller reads as "GitHub is broken" rather than "wait a minute". */
  it('answers 429 for a secondary rate limit on the write, with no reset time', async () => {
    gh.issue();
    await sync();
    gh.failNext = { fragment: '/issues/31/comments', status: 429, message: 'You have exceeded a secondary rate limit' };
    const res = await post('comment', { project: trackerPath, id: '#31', body: 'a note' }).expect(429);
    expect(res.body).toEqual({ error: 'secondary rate limit — try again in a minute', resetAt: null });
  });
});

/* =========================================================================
 * queue — the eighth write route (the orchestrator:queued spec, §2)
 * ========================================================================= */

describe('queue', () => {
  it('adds orchestrator:queued for queued: true, and answers the id and the flag', async () => {
    gh.issue();
    await sync();
    const res = await post('queue', { project: trackerPath, id: '#31', queued: true }).expect(201);
    expect(res.body).toEqual({ id: '#31', queued: true });

    const adds = gh.matching('/issues/31/labels', 'POST');
    expect(adds).toHaveLength(1);
    expect(adds[0].body).toEqual({ labels: ['orchestrator:queued'] });
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('orchestrator:queued');
  });

  it('removes the label for queued: false', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'orchestrator:queued' }] });
    await sync();
    const res = await post('queue', { project: trackerPath, id: '#31', queued: false }).expect(201);
    expect(res.body).toEqual({ id: '#31', queued: false });

    expect(gh.matching('/issues/31/labels/orchestrator%3Aqueued', 'DELETE')).toHaveLength(1);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toEqual(['type:bug']);
  });

  /* Every caller of `false` is a sweep, and a sweep's contract is "the label is
     not there" — which a 404 from the removal says it is not. Asserting the
     DELETE was made is what stops a route that skipped the call from passing. */
  it('answers success when the removal 404s because the label was never there', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }] });
    await sync();
    const res = await post('queue', { project: trackerPath, id: '#31', queued: false }).expect(201);
    expect(res.body).toEqual({ id: '#31', queued: false });
    expect(gh.matching('/labels/orchestrator%3Aqueued', 'DELETE')).toHaveLength(1);
  });

  it('does not refuse a closed issue — removing a stale label from one is a cleanup', async () => {
    gh.issue({ state: 'closed', state_reason: 'completed', labels: [{ name: 'type:bug' }, { name: 'orchestrator:queued' }] });
    await sync();
    await post('queue', { project: trackerPath, id: '#31', queued: false }).expect(201);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toEqual(['type:bug']);
  });

  it('maps any other failure through the refusal table — an add on a missing issue is a 404', async () => {
    await sync();
    await post('queue', { project: trackerPath, id: '#31', queued: true }).expect(404);
  });

  it('400s a queued that is not a boolean, and a missing id, reaching GitHub not at all', async () => {
    gh.issue();
    await sync();
    const bad = await post('queue', { project: trackerPath, id: '#31', queued: 'yes' }).expect(400);
    expect(bad.body.error).toMatch(/queued/);
    await post('queue', { project: trackerPath, id: '#31' }).expect(400);
    const noId = await post('queue', { project: trackerPath, queued: true }).expect(400);
    expect(noId.body.error).toMatch(/id/);
    expect(gh.calls).toEqual([]);
  });

  it('refuses a files project the way the other seven do, and makes no request', async () => {
    const res = await post('queue', { project: filesPath, id: '#31', queued: true }).expect(400);
    expect(res.body.error).toMatch(/files/);
    expect(gh.calls).toEqual([]);
  });

  /* Driven at the adapter for the reason the claim-serialisation cases below
     spell out: two supertest calls never overlap here. The queue add is fired
     first, so on the item's chain it runs first and the claim's swap then takes
     it off — the end state a run's `init` followed by its first claim produces. */
  it('serialises a concurrent queue and claim on one item — both resolve, and the claim wins the label', async () => {
    gh.issue();
    await sync();
    const source = app.get(GithubSource);
    const project = registryEntry();
    const marker = { kind: 'github', repo: REPO };

    const [queued, claimed] = await Promise.all([
      source.queue(project, marker, { project: trackerPath, id: '#31', queued: true }),
      source.claim(project, marker, { project: trackerPath, id: '#31', phase: 'execute', session: 'A' })
    ]);
    expect(queued.ok).toBe(true);
    expect(claimed.ok).toBe(true);

    // The queue add lands before the claim's first request: not interleaved.
    const queueAdd = gh.calls.findIndex((c) => c.method === 'POST' && c.url.endsWith('/issues/31/labels') && JSON.stringify(c.body).includes('orchestrator:queued'));
    const claimPost = gh.calls.findIndex((c) => c.method === 'POST' && c.url.includes('/issues/31/comments'));
    expect(queueAdd).toBeGreaterThanOrEqual(0);
    expect(queueAdd).toBeLessThan(claimPost);

    const names = gh.issues.get(31)?.labels.map((l) => l.name);
    expect(names).toContain('in-progress');
    expect(names).not.toContain('orchestrator:queued');
  });
});

/* Used by `review` and `plan-review`. The read the tick's step 3 makes straight after a groom (I2 of the final review): `show --json` serves `planReview` off the poller's cache, so a label
   the cache has not heard about reads as an unmarked plan and the tick records a good groom `failed`. The token is removed before the read for the reason
   `create`'s absorption case gives — with no token no sweep can run, so the only way the label is in the payload is the cache the write itself filled. */
async function servedWithoutAPoll(): Promise<ItemsIndex['items'][number] | undefined> {
  gh.calls.length = 0;
  process.env[GITHUB_TOKEN_ENV] = '';
  const res = await request(app.getHttpServer()).get('/api/items').expect(200);
  expect(gh.calls).toEqual([]);
  return (res.body as ItemsIndex).items.find((i) => i.id === '#31');
}

/* =========================================================================
 * review — the tenth write route (the execute pr-mode spec, decision 9)
 * ========================================================================= */

describe('review', () => {
  it('adds in-review for inReview: true, and answers the id and the flag', async () => {
    gh.issue();
    await sync();
    const res = await post('review', { project: trackerPath, id: '#31', inReview: true }).expect(201);
    expect(res.body).toEqual({ id: '#31', inReview: true });

    const adds = gh.matching('/issues/31/labels', 'POST');
    expect(adds).toHaveLength(1);
    expect(adds[0].body).toEqual({ labels: ['in-review'] });
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('in-review');
  });

  it('removes the label for inReview: false', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-review' }] });
    await sync();
    const res = await post('review', { project: trackerPath, id: '#31', inReview: false }).expect(201);
    expect(res.body).toEqual({ id: '#31', inReview: false });

    expect(gh.matching('/issues/31/labels/in-review', 'DELETE')).toHaveLength(1);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toEqual(['type:bug']);
  });

  /* `review <id> off` is the person's hand-removal after a PR closed unmerged;
     a label already gone is the state they asked for. */
  it('answers success when the removal 404s because the label was never there', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }] });
    await sync();
    const res = await post('review', { project: trackerPath, id: '#31', inReview: false }).expect(201);
    expect(res.body).toEqual({ id: '#31', inReview: false });
    expect(gh.matching('/labels/in-review', 'DELETE')).toHaveLength(1);
  });

  it('maps any other failure through the refusal table — an add on a missing issue is a 404', async () => {
    await sync();
    await post('review', { project: trackerPath, id: '#31', inReview: true }).expect(404);
  });

  it('400s an inReview that is not a boolean, and a missing id, reaching GitHub not at all', async () => {
    gh.issue();
    await sync();
    const bad = await post('review', { project: trackerPath, id: '#31', inReview: 'yes' }).expect(400);
    expect(bad.body).toEqual({ error: 'inReview must be a boolean' });
    await post('review', { project: trackerPath, id: '#31' }).expect(400);
    const noId = await post('review', { project: trackerPath, inReview: true }).expect(400);
    expect(noId.body.error).toMatch(/id/);
    expect(gh.calls).toEqual([]);
  });

  it('refuses a files project the way the other routes do, and makes no request', async () => {
    const res = await post('review', { project: filesPath, id: '#31', inReview: true }).expect(400);
    expect(res.body.error).toMatch(/files/);
    expect(gh.calls).toEqual([]);
  });

  /* Driven at the adapter, as the queue case is: two supertest calls never
     overlap here. Both writes share the item's chain, so the add (fired first)
     lands before the removal and the end state is "off" — never a mix. */
  it('serialises a concurrent add and remove on one item, in the order they were fired', async () => {
    gh.issue();
    await sync();
    const source = app.get(GithubSource);
    const project = registryEntry();
    const marker = { kind: 'github', repo: REPO };

    const [on, off] = await Promise.all([
      source.review(project, marker, { project: trackerPath, id: '#31', inReview: true }),
      source.review(project, marker, { project: trackerPath, id: '#31', inReview: false })
    ]);
    expect(on.ok).toBe(true);
    expect(off.ok).toBe(true);

    const add = gh.calls.findIndex((c) => c.method === 'POST' && c.url.endsWith('/issues/31/labels'));
    const del = gh.calls.findIndex((c) => c.method === 'DELETE' && c.url.includes('/issues/31/labels/in-review'));
    expect(add).toBeGreaterThanOrEqual(0);
    expect(add).toBeLessThan(del);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).not.toContain('in-review');
  });

  /* A removal absorbs the re-read issue like `planReview` (the in-review-without-PR spec): a person who lifts a stale guard from the board sees the item
     executable on the very next read, not one sync later. Every case reads through `servedWithoutAPoll`, so no sweep can be what filled the cache. */
  it('shows a removal on the next /api/items, with no poll tick', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-review' }] });
    await sync();
    await post('review', { project: trackerPath, id: '#31', inReview: false }).expect(201);
    expect((await servedWithoutAPoll())?.inReview).toBeUndefined();
  });

  it('absorbs on the removal 404 too: a label already gone on GitHub but still cached', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-review' }] });
    await sync();
    const cached = gh.issues.get(31);
    if (cached === undefined) throw new Error('fixture issue missing');
    cached.labels = cached.labels.filter((l) => l.name !== 'in-review');
    await post('review', { project: trackerPath, id: '#31', inReview: false }).expect(201);
    expect((await servedWithoutAPoll())?.inReview).toBeUndefined();
  });

  /* An add must NOT absorb: `absorbIssue` takes the issue alone, so the label would arrive before the next sync indexes the PR that pr-mode just opened,
     and every normal pr-mode execute would read "no open PR" with a Lift for one sync interval. */
  it('does not absorb an add: the label and the PR arrive in the same sync', async () => {
    gh.issue();
    await sync();
    await post('review', { project: trackerPath, id: '#31', inReview: true }).expect(201);
    expect((await servedWithoutAPoll())?.inReview).toBeUndefined();
  });

  it('answers success when the re-read after a removal fails', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-review' }] });
    await sync();
    gh.failNext = { fragment: '/issues/31', status: 500, method: 'GET' };
    const res = await post('review', { project: trackerPath, id: '#31', inReview: false }).expect(201);
    expect(res.body).toEqual({ id: '#31', inReview: false });
    expect(gh.matching('/issues/31', 'GET').length).toBeGreaterThan(0);
  });
});

/* =========================================================================
 * plan-review — the eleventh write route (backlog-tick): `review`'s twin for the `plan-review` label
 * ========================================================================= */

describe('plan-review', () => {
  it('adds the plan-review label for planReview: true, and answers the id and the flag', async () => {
    gh.issue();
    await sync();
    const res = await post('plan-review', { project: trackerPath, id: '#31', planReview: true }).expect(201);
    expect(res.body).toEqual({ id: '#31', planReview: true });

    const adds = gh.matching('/issues/31/labels', 'POST');
    expect(adds).toHaveLength(1);
    expect(adds[0].body).toEqual({ labels: ['plan-review'] });
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('plan-review');
  });

  it('removes the label for planReview: false, and a removal that 404s is still a success', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'plan-review' }] });
    await sync();
    const res = await post('plan-review', { project: trackerPath, id: '#31', planReview: false }).expect(201);
    expect(res.body).toEqual({ id: '#31', planReview: false });
    expect(gh.matching('/issues/31/labels/plan-review', 'DELETE')).toHaveLength(1);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toEqual(['type:bug']);

    gh.calls.length = 0;
    const again = await post('plan-review', { project: trackerPath, id: '#31', planReview: false }).expect(201);
    expect(again.body).toEqual({ id: '#31', planReview: false });
    expect(gh.matching('/labels/plan-review', 'DELETE')).toHaveLength(1);
  });

  it('refuses a non-boolean planReview, and a missing id, reaching GitHub not at all', async () => {
    gh.issue();
    await sync();
    const bad = await post('plan-review', { project: trackerPath, id: '#31', planReview: 'true' }).expect(400);
    expect(bad.body).toEqual({ error: 'planReview must be a boolean' });
    await post('plan-review', { project: trackerPath, id: '#31' }).expect(400);
    const noId = await post('plan-review', { project: trackerPath, planReview: true }).expect(400);
    expect(noId.body.error).toMatch(/id/);
    expect(gh.calls).toEqual([]);
  });

  // #884: an approval says WHICH text was read, so one given over an older plan does not lift the hold on a newer one.
  describe('ifBodyHash', () => {
    const held = { labels: [{ name: 'type:bug' }, { name: 'plan-review' }], body: 'the new plan' };

    it('is a 409 when the issue no longer has the body that was read, and the label stays', async () => {
      gh.issue(held);
      await sync();
      const res = await post('plan-review', { project: trackerPath, id: '#31', planReview: false, ifBodyHash: bodyHash('the old plan') }).expect(409);
      expect(res.body.error).toBe('#31 changed since you read it');
      expect(gh.matching('/labels/plan-review', 'DELETE')).toHaveLength(0);
      expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('plan-review');
    });

    it('judges a FRESH read, not the cache: an edit made since the last poll is refused too', async () => {
      gh.issue({ ...held, body: 'the old plan' });
      await sync();
      gh.issues.get(31)!.body = 'the new plan';
      await post('plan-review', { project: trackerPath, id: '#31', planReview: false, ifBodyHash: bodyHash('the old plan') }).expect(409);
      // The refusal's own read is in the cache, so the modal's next body read is the text the person has to look at — no poll in between.
      const res = await request(app.getHttpServer()).get('/api/items/body').query({ path: 'gh:futin/x#31' }).expect(200);
      expect(res.text).toBe('the new plan');
      expect(res.headers[BODY_HASH_HEADER]).toBe(bodyHash('the new plan'));
    });

    it('refuses when the fresh read fails, with the label untouched: a check that could not be made is not one that passed', async () => {
      gh.issue(held);
      await sync();
      gh.failNext = { fragment: '/issues/31', status: 500, method: 'GET' };
      const res = await post('plan-review', { project: trackerPath, id: '#31', planReview: false, ifBodyHash: bodyHash('the new plan') });
      expect(res.status).toBe(502);
      expect(gh.matching('/labels/plan-review', 'DELETE')).toHaveLength(0);
      expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('plan-review');
    });

    it('removes the label when the hash is of the body the issue has', async () => {
      gh.issue(held);
      await sync();
      await post('plan-review', { project: trackerPath, id: '#31', planReview: false, ifBodyHash: bodyHash('the new plan') }).expect(201);
      expect(gh.issues.get(31)?.labels.map((l) => l.name)).toEqual(['type:bug']);
    });

    it('400s a blank or non-string hash, reaching GitHub not at all — never read as "no hash given"', async () => {
      gh.issue(held);
      await sync();
      for (const ifBodyHash of ['', 7]) {
        const res = await post('plan-review', { project: trackerPath, id: '#31', planReview: false, ifBodyHash }).expect(400);
        expect(res.body.error).toMatch(/ifBodyHash/);
      }
      expect(gh.calls).toEqual([]);
    });
  });

  it('is refused for a files project the way review is, and makes no request', async () => {
    const res = await post('plan-review', { project: filesPath, id: '#31', planReview: true }).expect(400);
    expect(res.body.error).toMatch(/files/);
    expect(gh.calls).toEqual([]);
  });

  it('serves planReview: true on the next /api/items straight after a body write that set it, with no poll tick', async () => {
    const issue = gh.issue();
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'the plan', ifUpdatedAt: issue.updated_at, planReview: true }).expect(201);
    expect(gh.matching('/issues/31', 'PATCH')[0].body).toEqual({ body: 'the plan' });
    expect((await servedWithoutAPoll())?.planReview).toBe(true);
  });

  it('serves no planReview on the next /api/items straight after a body write that cleared it, with no poll tick', async () => {
    const issue = gh.issue({ labels: [{ name: 'type:bug' }, { name: 'plan-review' }] });
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'the plan', ifUpdatedAt: issue.updated_at, planReview: false }).expect(201);
    expect((await servedWithoutAPoll())?.planReview).toBeUndefined();
  });

  /* A plan that looks approved must not ship. The label is added BEFORE the body patch, so a failed add is refused with nothing written: the issue keeps its
     old body, and no groomed-but-unmarked plan is left behind for the next tick to execute. */
  it('refuses a body write whose plan-review add fails, and patches nothing', async () => {
    const issue = gh.issue();
    await sync();
    gh.failNext = { fragment: '/issues/31/labels', status: 502 };
    const res = await post('body', { project: trackerPath, id: '#31', body: 'the plan', ifUpdatedAt: issue.updated_at, planReview: true }).expect(502);
    expect(res.body.error).toMatch(/plan-review/);
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
    expect(gh.issues.get(31)?.body).not.toBe('the plan');
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).not.toContain('plan-review');
  });

  /* The order the refusal above depends on, and the absorption that follows from it: the add lands first, so the PATCH's own response already carries the
     label and is what the cache absorbs — no re-read after the patch. */
  it('adds the plan-review label before the body patch, absorbs the patch, and reads the issue nowhere after it', async () => {
    const issue = gh.issue();
    await sync();
    gh.calls.length = 0;
    await post('body', { project: trackerPath, id: '#31', body: 'the plan', ifUpdatedAt: issue.updated_at, planReview: true }).expect(201);
    const order = gh.calls.map((c) => `${c.method} ${new URL(c.url).pathname.replace(/^.*\/issues/, '/issues')}`);
    expect(order).toEqual(['GET /issues/31', 'POST /issues/31/labels', 'PATCH /issues/31']);
    expect((await servedWithoutAPoll())?.planReview).toBe(true);
  });

  it('adds no plan-review label when the body write loses the ifUpdatedAt race', async () => {
    gh.issue();
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'the plan', ifUpdatedAt: '2000-01-01T00:00:00Z', planReview: true }).expect(409);
    expect(gh.matching('/issues/31/labels', 'POST')).toEqual([]);
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
  });

  it('the plan-review route shows its label change on the next /api/items, with no poll tick', async () => {
    gh.issue();
    await sync();
    await post('plan-review', { project: trackerPath, id: '#31', planReview: true }).expect(201);
    expect((await servedWithoutAPoll())?.planReview).toBe(true);

    process.env[GITHUB_TOKEN_ENV] = TOKEN;
    await post('plan-review', { project: trackerPath, id: '#31', planReview: false }).expect(201);
    expect((await servedWithoutAPoll())?.planReview).toBeUndefined();
  });

  it('serialises a concurrent add and remove on one item, in the order they were fired', async () => {
    gh.issue();
    await sync();
    const source = app.get(GithubSource);
    const project = registryEntry();
    const marker = { kind: 'github', repo: REPO };

    const [on, off] = await Promise.all([
      source.planReview(project, marker, { project: trackerPath, id: '#31', planReview: true }),
      source.planReview(project, marker, { project: trackerPath, id: '#31', planReview: false })
    ]);
    expect(on.ok).toBe(true);
    expect(off.ok).toBe(true);

    const add = gh.calls.findIndex((c) => c.method === 'POST' && c.url.endsWith('/issues/31/labels'));
    const del = gh.calls.findIndex((c) => c.method === 'DELETE' && c.url.includes('/issues/31/labels/plan-review'));
    expect(add).toBeGreaterThanOrEqual(0);
    expect(add).toBeLessThan(del);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).not.toContain('plan-review');
  });
});

/* =========================================================================
 * points — the twelfth write route (story points): one of six labels, never two for long
 * ========================================================================= */

describe('points', () => {
  const labelled = (...names: string[]): { labels: { name: string }[] } => ({ labels: names.map((name) => ({ name })) });
  const names = (): string[] | undefined => gh.issues.get(31)?.labels.map((l) => l.name);
  /** Every call that changed something, in order, as `add points:5` / `remove points:3` — reads are asserted apart. */
  const writes = (): string[] =>
    gh.calls
      .filter((c) => c.method !== 'GET')
      .map((c) =>
        c.method === 'POST' && c.url.endsWith('/issues/31/labels')
          ? `add ${((c.body as { labels: string[] }).labels ?? []).join('+')}`
          : c.method === 'DELETE' && c.url.includes('/issues/31/labels/')
            ? `remove ${decodeURIComponent(c.url.split('/labels/')[1])}`
            : `${c.method} ${c.url}`
      );

  it('refuses a value off the scale, a string, a boolean and no value at all, reaching GitHub not at all', async () => {
    gh.issue(labelled('type:task'));
    await sync();
    for (const points of [4, 0, '5', true, undefined]) {
      const res = await post('points', { project: trackerPath, id: '#31', points }).expect(400);
      expect(res.body).toEqual({ error: 'points must be one of 1, 2, 3, 5, 8, 13, or null' });
    }
    expect((await post('points', { project: trackerPath, points: 5 }).expect(400)).body.error).toMatch(/id/);
    expect((await post('points', { id: '#31', points: 5 }).expect(400)).body.error).toMatch(/project/);
    expect(gh.calls).toEqual([]);
  });

  it.each<{ on: string[]; points: number | null; calls: string[] }>([
    { on: ['type:task'], points: 5, calls: ['add points:5'] },
    { on: ['type:task', 'points:3'], points: 5, calls: ['add points:5', 'remove points:3'] },
    { on: ['type:task', 'points:5'], points: 5, calls: [] },
    { on: ['type:task', 'points:5', 'points:8'], points: 5, calls: ['remove points:8'] },
    { on: ['type:task', 'points:3', 'points:8', 'points:4'], points: null, calls: ['remove points:3', 'remove points:8'] },
    { on: ['type:task'], points: null, calls: [] }
  ])('$on asked for $points sends $calls after one fresh read', async ({ on, points, calls }) => {
    gh.issue(labelled(...on));
    await sync();
    const res = await post('points', { project: trackerPath, id: '#31', points }).expect(201);
    expect(res.body).toEqual({ id: '#31', points });
    expect(writes()).toEqual(calls);
    // One read decides, before anything is written; the second is the re-read, and only after a change.
    expect(gh.calls[0].method).toBe('GET');
    expect(gh.matching('/issues/31', 'GET')).toHaveLength(calls.length === 0 ? 1 : 2);
    expect(names()?.filter((n) => n.startsWith('points:') && n !== 'points:4')).toEqual(points === null ? [] : [`points:${points}`]);
  });

  describe('only bugs and tasks', () => {
    const REFUSED: [string, Parameters<FakeGithub['issue']>[0]][] = [
      ['an idea', labelled('type:idea')],
      ['a refactor', labelled('type:refactor')],
      ['an unlabelled issue', labelled()],
      ['a rejected bug', { ...labelled('type:bug'), state: 'closed', state_reason: 'not_planned' }]
    ];

    it.each(REFUSED)('refuses a number for %s with no label call', async (_what, over) => {
      gh.issue(over);
      await sync();
      const res = await post('points', { project: trackerPath, id: '#31', points: 5 }).expect(409);
      expect(res.body.error).toBe('#31 is not a bug or a task');
      expect(writes()).toEqual([]);
    });

    it.each(REFUSED)('clears a stray score from %s', async (_what, over) => {
      gh.issue({ ...over, labels: [...(over?.labels ?? []), { name: 'points:5' }] });
      await sync();
      await post('points', { project: trackerPath, id: '#31', points: null }).expect(201);
      expect(writes()).toEqual(['remove points:5']);
    });

    it('judges the fresh read, not the cache, both ways', async () => {
      gh.issue(labelled('type:task'));
      await sync();
      gh.issues.get(31)!.labels = [{ name: 'type:idea' }];
      await post('points', { project: trackerPath, id: '#31', points: 5 }).expect(409);

      gh.issues.get(31)!.labels = [{ name: 'type:task' }];
      await post('points', { project: trackerPath, id: '#31', points: 5 }).expect(201);
    });

    it('scores a finished bug', async () => {
      gh.issue({ ...labelled('type:bug'), state: 'closed', state_reason: 'completed' });
      await sync();
      await post('points', { project: trackerPath, id: '#31', points: 8 }).expect(201);
      expect(names()).toEqual(['type:bug', 'points:8']);
    });
  });

  it('never sends the whole label set, and never the body', async () => {
    gh.issue(labelled('type:task', 'ui', 'in-progress', 'points:3'));
    await sync();
    await post('points', { project: trackerPath, id: '#31', points: 5 }).expect(201);
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
    expect(gh.matching('/issues/31/labels', 'POST').map((c) => c.body)).toEqual([{ labels: ['points:5'] }]);
    expect(names()).toEqual(['type:task', 'ui', 'in-progress', 'points:5']);
  });

  it('answers success when a removal 404s: somebody took the label off first', async () => {
    gh.issue(labelled('type:task', 'points:3'));
    await sync();
    gh.failNext = { fragment: '/issues/31/labels/', status: 404, method: 'DELETE' };
    const res = await post('points', { project: trackerPath, id: '#31', points: 5 }).expect(201);
    expect(res.body).toEqual({ id: '#31', points: 5 });
  });

  it('refuses when the fresh read fails, with no label call', async () => {
    gh.issue(labelled('type:task'));
    await sync();
    gh.failNext = { fragment: '/issues/31', status: 500, method: 'GET' };
    await post('points', { project: trackerPath, id: '#31', points: 5 }).expect(502);
    expect(writes()).toEqual([]);
  });

  it('refuses when the add fails, and removes nothing: the old score stands', async () => {
    gh.issue(labelled('type:task', 'points:3'));
    await sync();
    gh.failNext = { fragment: '/issues/31/labels', status: 500, method: 'POST' };
    await post('points', { project: trackerPath, id: '#31', points: 5 }).expect(502);
    expect(writes()).toEqual(['add points:5']);
    expect(names()).toEqual(['type:task', 'points:3']);
  });

  /* The half-landed write. The order (add, then remove) is what makes this the worst case: two scores, which the mapper reads as the higher one and
     complains about — never an item that lost its score. */
  it('a removal that fails after the add leaves both labels, says so in the cache, and the same request repairs it', async () => {
    gh.issue(labelled('type:task', 'points:3'));
    await sync();
    gh.failNext = { fragment: '/issues/31/labels/', status: 500, method: 'DELETE' };
    await post('points', { project: trackerPath, id: '#31', points: 8 }).expect(502);

    process.env[GITHUB_TOKEN_ENV] = '';
    const index = (await request(app.getHttpServer()).get('/api/items').expect(200)).body as ItemsIndex;
    expect(index.items.find((i) => i.id === '#31')?.points).toBe(8);
    expect(index.errors).toContain(`gh:${REPO}#31: 2 points labels (points:3, points:8) — using points:8`);

    process.env[GITHUB_TOKEN_ENV] = TOKEN;
    gh.calls.length = 0;
    await post('points', { project: trackerPath, id: '#31', points: 8 }).expect(201);
    expect(writes()).toEqual(['remove points:3']);
    expect(names()).toEqual(['type:task', 'points:8']);
  });

  it('serves the new score on the next /api/items, with no poll tick', async () => {
    gh.issue(labelled('type:task'));
    await sync();
    await post('points', { project: trackerPath, id: '#31', points: 5 }).expect(201);
    expect((await servedWithoutAPoll())?.points).toBe(5);
  });

  it('answers success when the re-read after a landed write fails', async () => {
    gh.issue(labelled('type:task'));
    await sync();
    // The first GET is the read that decides, so only a failure armed once the add is under way can hit the re-read.
    const client = app.get(GithubClient);
    const add = client.addLabels.bind(client);
    const spy = jest.spyOn(client, 'addLabels').mockImplementation(async (...args) => {
      const res = await add(...args);
      gh.failNext = { fragment: '/issues/31', status: 500, method: 'GET' };
      return res;
    });
    const res = await post('points', { project: trackerPath, id: '#31', points: 5 }).expect(201);
    expect(res.body).toEqual({ id: '#31', points: 5 });
    expect(gh.failNext).toBeNull();
    spy.mockRestore();
  });

  it('refuses a URN naming another repo, and a files project, and makes no request', async () => {
    await post('points', { project: trackerPath, id: 'gh:other/y#31', points: 5 }).expect(404);
    expect((await post('points', { project: filesPath, id: '#31', points: 5 }).expect(400)).body.error).toMatch(/files/);
    expect(gh.calls).toEqual([]);
  });

  it('two writes on one item never interleave their calls', async () => {
    gh.issue(labelled('type:task', 'points:3'));
    await sync();
    const source = app.get(GithubSource);
    const marker = { kind: 'github', repo: REPO };
    const [five, eight] = await Promise.all([
      source.points(registryEntry(), marker, { project: trackerPath, id: '#31', points: 5 }),
      source.points(registryEntry(), marker, { project: trackerPath, id: '#31', points: 8 })
    ]);
    expect([five.ok, eight.ok]).toEqual([true, true]);
    expect(writes()).toEqual(['add points:5', 'remove points:3', 'add points:8', 'remove points:5']);
    expect(names()).toEqual(['type:task', 'points:8']);
  });

  /* `create` takes the score for `import` alone: it rides in the create call's own labels, so a scored item is never born unscored. */
  it('create carries points in its own labels, and refuses a value off the scale with no request', async () => {
    await post('create', { project: trackerPath, section: 'tasks', title: 't', body: 'b', points: 5 }).expect(201);
    expect((gh.matching('/issues', 'POST')[0].body as { labels: string[] }).labels).toEqual(['type:task', 'points:5']);

    gh.calls.length = 0;
    const res = await post('create', { project: trackerPath, section: 'tasks', title: 't', body: 'b', points: 4 }).expect(400);
    expect(res.body.error).toBe('points must be one of 1, 2, 3, 5, 8, 13');
    expect(gh.calls).toEqual([]);

    await post('create', { project: trackerPath, section: 'tasks', title: 't', body: 'b' }).expect(201);
    expect((gh.matching('/issues', 'POST')[0].body as { labels: string[] }).labels).toEqual(['type:task']);
  });
});

/* =========================================================================
 * The protocol
 * ========================================================================= */

describe('claim', () => {
  it('takes an uncontested issue, sets the assignee and the label, and seeds zero counters', async () => {
    gh.issue();
    await sync();
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(201);

    expect(res.body.record.session).toBe('A');
    expect(res.body.record.counters).toEqual({ groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 });

    expect(gh.matching('/issues/31/comments', 'POST')).toHaveLength(1);
    expect(gh.matching('/issues/31/comments', 'GET')).toHaveLength(2);
    expect(gh.matching('/issues/31', 'PATCH')[0].body).toEqual({ assignees: ['futin'] });
    expect(gh.matching('/issues/31/labels', 'POST')[0].body).toEqual({ labels: ['in-progress'] });
  });

  /* The claim swap (the orchestrator:queued spec, §3.3): the claim is the
     moment an item stops being planned and starts being worked, and every
     claimant goes through this one method. */
  it('takes orchestrator:queued off as it puts in-progress on, on a won claim', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'orchestrator:queued' }] });
    await sync();
    await post('claim', { project: trackerPath, id: '#31', phase: 'execute', session: 'A' }).expect(201);

    expect(gh.matching('/issues/31/labels/orchestrator%3Aqueued', 'DELETE')).toHaveLength(1);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toEqual(['type:bug', 'in-progress']);
  });

  it('leaves orchestrator:queued alone on a lost claim — the winner-s claim already took it off', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'orchestrator:queued' }] });
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();
    await post('claim', { project: trackerPath, id: '#31', phase: 'execute', session: 'B' }).expect(409);

    expect(gh.matching('/labels/orchestrator%3Aqueued', 'DELETE')).toEqual([]);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('orchestrator:queued');
  });

  it('maps the claimed item as in progress, with in-progress consumed from tags', async () => {
    gh.issue();
    await sync();
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(201);

    const index = (await request(app.getHttpServer()).get('/api/items').expect(200)).body as ItemsIndex;
    const item = index.items.find((i) => i.id === '#31');
    expect(item?.started).toBe(res.body.record.at);
    expect(item?.phase).toBe('groom');
    expect(item?.tags).toEqual([]);
  });

  /* Lowest LIVE comment id wins — posted first. The loser deletes its own
     comment: this protocol only ever deletes one the same call posted. (The
     other such delete, #866, is in `tracker-claim.test.ts`.) */
  it('loses to an older live claim, deletes its own comment and names the holder', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(409);
    expect(res.body.holder.session).toBe('A');
    expect(res.body.holder.commentId).toBe(100);
    expect(typeof res.body.holder.ageMs).toBe('number');
    expect(res.body.holder.ageMs).toBeGreaterThanOrEqual(0);

    expect(gh.matching('/issues/comments/101', 'DELETE')).toHaveLength(1);
    expect(gh.comments.has(101)).toBe(false);
    // A's claim is untouched — not edited, not released — and B set no assignee
    // and no label, because a loser touches nothing but its own comment.
    expect(claimIn(100)).toMatchObject({ session: 'A' });
    expect(claimIn(100)?.released).toBeUndefined();
    expect(gh.matching('/issues/comments/100', 'PATCH')).toEqual([]);
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
    expect(gh.matching('/labels', 'POST')).toEqual([]);
  });

  /** The comment ids the poller's cache holds for this repo — what every board read and the cached claim read are drawn from. */
  const cachedIds = (): number[] => [...app.get(TrackerPollerService).comments(REPO)].map((c) => c.id);

  /* `GithubClient` never throws, so a DELETE that failed looks like any other answer. The comment is still on GitHub, live and unreleased: once the winner
     releases it is the lowest live claim and every later claimant loses to a session that already gave up (#807). */
  it('releases its own comment when the delete fails, so it cannot outlive the race as a live claim', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    gh.failNext = { fragment: '/issues/comments/101', method: 'DELETE', status: 502 };
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(409);
    expect(res.body.holder).toMatchObject({ session: 'A', commentId: 100 });

    expect(gh.matching('/issues/comments/101', 'PATCH')).toHaveLength(1);
    expect(claimIn(101)?.released).toMatchObject({ reason: 'lost', by: 'B' });
    // The cache says what GitHub says: still there, and released.
    const cached = [...app.get(TrackerPollerService).comments(REPO)].find((c) => c.id === 101);
    expect(parseClaim(cached as never, () => undefined)?.released?.reason).toBe('lost');
    // A's claim is untouched.
    expect(claimIn(100)?.released).toBeUndefined();
    expect(gh.matching('/issues/comments/100', 'PATCH')).toEqual([]);
  });

  it('keeps its comment cached when the delete AND the release fail, because GitHub still holds it live', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    // `failNext` fails one call; the PATCH is armed as the failed DELETE answers.
    const client = app.get(GithubClient);
    const realDelete = client.deleteComment.bind(client);
    jest.spyOn(client, 'deleteComment').mockImplementationOnce(async (...args) => {
      gh.failNext = { fragment: '/issues/comments/101', method: 'DELETE', status: 502 };
      const answer = await realDelete(...args);
      gh.failNext = { fragment: '/issues/comments/101', method: 'PATCH', status: 502 };
      return answer;
    });
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(409);
    expect(res.body.holder).toMatchObject({ session: 'A', commentId: 100 });

    expect(gh.matching('/issues/comments/101', 'PATCH')).toHaveLength(1);
    expect(claimIn(101)?.released).toBeUndefined();
    expect(cachedIds()).toContain(101);
    const claim = await request(app.getHttpServer()).get('/api/items/claim').query({ project: trackerPath, id: '#31' }).expect(200);
    expect(claim.body.commentId).toBe(100);
  });

  it('treats a 404 from the delete as deleted: no release, and the cache forgets it', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    gh.failNext = { fragment: '/issues/comments/101', method: 'DELETE', status: 404 };
    await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(409);

    expect(gh.matching('/issues/comments/101', 'PATCH')).toEqual([]);
    expect(cachedIds()).not.toContain(101);
  });

  it('does not block a later claimant once the winner releases, and that claimant inherits the winner-s counters', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();
    gh.failNext = { fragment: '/issues/comments/101', method: 'DELETE', status: 502 };
    await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(409);

    const counters = { groomElapsed: 500, executeElapsed: 0, groomTokens: 9000, executeTokens: 0 };
    await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'A', reason: 'stopped', counters }).expect(201);

    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'execute', session: 'C' }).expect(201);
    expect(claimIn(res.body.commentId)).toMatchObject({ session: 'C', counters });
  });

  /* The UNION decides, never the second list alone: GitHub's listing is
     eventually consistent, so the winner's comment can be missing from one of
     the two reads. Here it is missing from the FIRST. */
  it('still loses when the winner-s comment is missing from the first list', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    gh.hideFromFirstList = new Set([100]);
    await sync();

    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(409);
    expect(res.body.holder.session).toBe('A');
  });

  /* A dead claim is RELEASED, never deleted (spec §6.3 step 5): it is a
     permanent record of work somebody did, with the counters to prove it. */
  it('retires a stale claim by releasing it, never by deleting it', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', heartbeat: new Date(Date.now() - CLAIM_STALE_MS - 1).toISOString() }), 31, 100);
    await sync();

    await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(201);

    const retired = claimIn(100);
    expect(retired?.released?.reason).toBe('stale');
    expect(retired?.released?.by).toBe('B');
    expect(gh.matching('/issues/comments/100', 'DELETE')).toEqual([]);
  });

  /* The same session claiming twice is a LOSS, not a no-op: the second comment
     is deleted and the first one still holds the issue. */
  it('refuses the same session-s second claim and leaves the first one alone', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(409);
    expect(res.body.holder.session).toBe('A');
    expect(res.body.holder.commentId).toBe(100);
    expect(gh.comments.has(101)).toBe(false);
  });

  it('refuses a closed issue before writing anything', async () => {
    gh.issue({ state: 'closed', state_reason: 'completed' });
    await sync();
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(409);
    expect(res.body.error).toMatch(/done/);
    expect(gh.matching('/comments', 'POST')).toEqual([]);
  });

  /* One comment is a whole history: a new claim carries forward the counters of
     the newest prior one, so an item's accumulated totals survive every
     start/stop cycle without being summed across comments. */
  it('seeds its counters from the newest prior claim', async () => {
    gh.issue();
    gh.claim(
      record({
        session: 'A',
        counters: { groomElapsed: 120, executeElapsed: 7, groomTokens: 4000, executeTokens: 1 },
        released: { at: new Date().toISOString(), reason: 'stopped', by: 'A' }
      }),
      31,
      100
    );
    await sync();

    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'execute', session: 'B' }).expect(201);
    expect(res.body.record.counters).toEqual({ groomElapsed: 120, executeElapsed: 7, groomTokens: 4000, executeTokens: 1 });
  });

  /**
   * In-process serialisation (spec §6.2), driven at the ADAPTER rather than
   * through HTTP — and the difference is the whole reason these two cases
   * exist.
   *
   * Two supertest requests fired without awaiting do NOT overlap here: each one
   * is a socket read, and with the settle window at zero the first handler runs
   * to completion in microtasks before the second request's bytes are even
   * parsed. So a pair of HTTP calls would pass identically with the chain
   * ripped out, which is the one thing a test may not do. Calling the adapter
   * twice without awaiting is what actually produces two overlapping
   * `await`-chains, and therefore what the chain has to hold apart.
   */
  function writerArgs(): [ReturnType<typeof registryEntry>, { kind: string; repo: string }] {
    return [registryEntry(), { kind: 'github', repo: REPO }];
  }

  it('serialises two concurrent claims on one item — one wins, one is refused', async () => {
    gh.issue();
    await sync();
    const source = app.get(GithubSource);
    const [project, marker] = writerArgs();

    const [first, second] = await Promise.all([
      source.claim(project, marker, { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }),
      source.claim(project, marker, { project: trackerPath, id: '#31', phase: 'groom', session: 'B' })
    ]);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);

    // The second claim's POST comes after the first one's LAST write — the
    // label add, which is the final call the winning path makes.
    const commentPosts = gh.calls.map((c, i) => ({ ...c, i })).filter((c) => c.method === 'POST' && c.url.includes('/issues/31/comments'));
    const firstLabelAdd = gh.calls.findIndex((c) => c.method === 'POST' && c.url.endsWith('/issues/31/labels'));
    expect(commentPosts).toHaveLength(2);
    expect(firstLabelAdd).toBeGreaterThanOrEqual(0);
    expect(commentPosts[1].i).toBeGreaterThan(firstLabelAdd);
  });

  it('lets writes to two different items interleave', async () => {
    // Each write reads the sync map first; from memory, both chains start in the same microtask round, which is the overlap this case measures.
    jest.spyOn(app.get(TrackerSyncRepository), 'readAll').mockResolvedValue(new Map());
    gh.issue({ number: 31 });
    gh.issue({ number: 32 });
    await sync();
    const source = app.get(GithubSource);
    const [project, marker] = writerArgs();

    await Promise.all([
      source.claim(project, marker, { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }),
      source.claim(project, marker, { project: trackerPath, id: '#32', phase: 'groom', session: 'B' })
    ]);

    // #32's FIRST request lands before #31's LAST one: the chains are per item,
    // so two items' writes overlap and a board-wide operation is not as slow as
    // the sum of its parts.
    const firstFor32 = gh.calls.findIndex((c) => c.url.includes('/issues/32'));
    let lastFor31 = -1;
    gh.calls.forEach((c, i) => {
      if (c.url.includes('/issues/31')) lastFor31 = i;
    });
    expect(firstFor32).toBeGreaterThanOrEqual(0);
    expect(firstFor32).toBeLessThan(lastFor31);
  });
});

describe('release', () => {
  it('records the release, writes the counters verbatim and removes in-progress', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-progress' }], assignees: [{ login: 'futin' }] });
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    const counters = { groomElapsed: 100, executeElapsed: 0, groomTokens: 5000, executeTokens: 0 };
    const res = await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'A', reason: 'stopped', counters }).expect(201);

    expect(res.body.record.released).toMatchObject({ reason: 'stopped', by: 'A' });
    expect(claimIn(100)?.counters).toEqual(counters);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).not.toContain('in-progress');
    // The assignee records who last worked the issue, and stays true after they
    // stop — clearing it would throw away the one field a person scanning the
    // repo's issue list can see.
    expect(gh.issues.get(31)?.assignees).toEqual([{ login: 'futin' }]);
  });

  /**
   * The one release that DOES unassign (bug-49's sibling). A session torn down
   * mid-item passes through no terminal stage, so the assignee it was given by
   * winning the claim records nothing that happened — the work did not finish,
   * and the issue goes on reading as owned by somebody who is gone. An abort is
   * the one reason that says exactly this, which is why the rule keys on it
   * rather than on every release: after `stopped`, `merged` or `imported`, the
   * assignee is a true record of who did the work and stays.
   */
  it('an aborted release clears the assignee the claim set, unlike every other reason', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-progress' }], assignees: [{ login: 'futin' }] });
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'A', reason: 'aborted' }).expect(201);

    expect(gh.issues.get(31)?.assignees).toEqual([]);
    // The claim comment is still the record of who held it — unassigning takes
    // nothing away that the timeline does not keep.
    expect(claimIn(100)?.released?.reason).toBe('aborted');
  });

  /*
   * #227: the board's release of a stale claim is `reason: 'stale'`, and nothing re-assigns the issue after it — so it unassigns for the `aborted`
   * reasoning. The other half is the first case above: `stopped` still leaves the assignee standing.
   */
  it('a stale release clears the assignee too', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-progress' }], assignees: [{ login: 'futin' }] });
    gh.claim(record({ session: 'A', heartbeat: new Date(Date.now() - 60 * 60_000).toISOString() }), 31, 100);
    await sync();

    await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'board', reason: 'stale' }).expect(201);

    expect(gh.issues.get(31)?.assignees).toEqual([]);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'stale', by: 'board' });
  });

  /**
   * The 404 the item's Test cases name by hand: "`removeLabel`'s 404 answers
   * `status: 404` (the poller/writer treats it as success — assert THAT in the
   * writer suite, not here)". `test/tracker/tracker-client-write.test.ts` pins the
   * client half; this is the writer half, and it was missing until the review
   * caught it.
   *
   * The issue here carries NO `in-progress` label, which is an ordinary state:
   * two sessions releasing the same dead claim, or a person who removed it by
   * hand. Today the release succeeds only because `github.source.ts` ignores the
   * result — so this case is what stops a plausible-looking
   * `if (removed.status !== 200) return refusal` from being added there, which
   * would break every release of an already-clean claim with nothing going red.
   */
  it('succeeds when in-progress is already gone, on a 404 from the label removal', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }] });
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    const res = await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'A', reason: 'stopped' }).expect(201);
    expect(res.body.record.released).toMatchObject({ reason: 'stopped', by: 'A' });
    expect(claimIn(100)?.released?.reason).toBe('stopped');

    // The attempt WAS made and GitHub WAS the one to say no — a release that
    // skipped the call entirely would pass an outcome-only assertion too.
    const removals = gh.matching('/labels/in-progress', 'DELETE');
    expect(removals).toHaveLength(1);
  });

  it('keeps the seeded counters when the caller sends none', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', counters: { groomElapsed: 9, executeElapsed: 8, groomTokens: 7, executeTokens: 6 } }), 31, 100);
    await sync();

    await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'A', reason: 'abandoned' }).expect(201);
    expect(claimIn(100)?.counters).toEqual({ groomElapsed: 9, executeElapsed: 8, groomTokens: 7, executeTokens: 6 });
  });

  it('clears started and phase on the mapped item, keeping the counters', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', counters: { groomElapsed: 9, executeElapsed: 0, groomTokens: 0, executeTokens: 0 } }), 31, 100);
    await sync();
    await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'A', reason: 'stopped' }).expect(201);

    const index = (await request(app.getHttpServer()).get('/api/items').expect(200)).body as ItemsIndex;
    const item = index.items.find((i) => i.id === '#31');
    expect(item?.started).toBe('');
    expect(item?.phase).toBe('');
    expect(item?.groomElapsed).toBe(9);
  });

  it('refuses another session-s LIVE claim and patches nothing', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    const res = await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'B', reason: 'stopped' }).expect(409);
    expect(res.body.holder.session).toBe('A');
    expect(gh.matching('/issues/comments/100', 'PATCH')).toEqual([]);
  });

  /* A dead claim is not somebody's property — it is litter. Requiring the
     original session to come back and clear it would wedge an issue on the
     crash of a process that is never coming back. */
  it('lets anyone release a DEAD claim, recording who did it', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', heartbeat: new Date(Date.now() - CLAIM_STALE_MS - 1).toISOString() }), 31, 100);
    await sync();

    await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'B', reason: 'stopped' }).expect(201);
    expect(claimIn(100)?.released?.by).toBe('B');
  });

  it('answers 404 for a comment that is not a claim on this issue', async () => {
    gh.issue();
    await sync();
    await post('release', { project: trackerPath, id: '#31', commentId: 999, session: 'A', reason: 'stopped' }).expect(404);
  });

  /* -------------------------------------------------------------------------
   * bug-42 — the run clause: **the holder always, the RUN that owns the claim, ANYONE once the claim is dead** (bug-48 later made it a quadruple).
   *
   * `claim` has known the same-run takeover since task-47 §7.6 and `release` never learned it, so a `/backlog-orchestrate --abort` spawned by
   * `POST /api/agents/stop` — a session that took the run's driver lease and is therefore the run, but is NOT the claim's holder — was refused every
   * release it sent. With the driver dead (the case a force stop exists for) nothing ever released the claim: it went stale and stayed unreleased, and
   * the mapper fills `started` off any unreleased claim, so the item's dispatch control stayed disabled on every machine until a person edited the
   * comment by hand.
   *
   * The case above this comment ('refuses another session-s LIVE claim and patches nothing') is deliberately left unedited as the regression pin for a
   * caller that sends no `runId` at all — `backlog.mjs stop` is that caller, and it gains no authority here.
   * ------------------------------------------------------------------------- */

  it('lets the RUN that owns the claim release another session-s LIVE claim', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-progress' }] });
    gh.claim(record({ session: 'A', run: RUN }), 31, 100);
    await sync();

    const res = await post('release', {
      project: trackerPath,
      id: '#31',
      commentId: 100,
      session: 'B',
      runId: RUN.runId,
      reason: 'aborted'
    }).expect(201);

    // `by` is the RELEASING session, not the holder — the honest record of who actually did it, and the reason the fix does not impersonate the driver.
    expect(res.body.record.released).toMatchObject({ reason: 'aborted', by: 'B' });
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'B' });
    // The rest of the route is unchanged: the label still comes off. Asserted on the CALL, because an outcome-only assertion passes for a route that
    // skipped the request entirely.
    expect(gh.matching('/labels/in-progress', 'DELETE')).toHaveLength(1);
  });

  /* The clause that keeps it a narrow authority rather than an open door: another machine's run has no more standing here than any other stranger. */
  it('refuses a release asserting a DIFFERENT runId, and patches nothing', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', run: RUN }), 31, 100);
    await sync();

    const res = await post('release', {
      project: trackerPath,
      id: '#31',
      commentId: 100,
      session: 'B',
      runId: 'run-20260919-999999',
      reason: 'aborted'
    }).expect(409);

    expect(res.body.holder.session).toBe('A');
    expect(gh.matching('/issues/comments/100', 'PATCH')).toEqual([]);
  });

  /* The `undefined === undefined` trap, and the reason the predicate carries a `typeof` and a `length` guard rather than the tempting
     `existing.run?.runId !== req.runId`: written that way, a hand claim with no `run` and a request with no `runId` compare equal, the refusal
     disappears, and any session on the machine could rip a live `backlog.mjs start` out from under the person holding it. `claim`'s own same-run filter
     guards the same shape the same way, and the two should read alike. */
  it('is never same-run with a live HAND claim, which carries no run at all', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    const res = await post('release', {
      project: trackerPath,
      id: '#31',
      commentId: 100,
      session: 'B',
      runId: RUN.runId,
      reason: 'aborted'
    }).expect(409);

    expect(res.body.holder.session).toBe('A');
    expect(claimIn(100)?.released).toBeUndefined();
  });

  /* A 400 rather than a dropped field, for the reason `claimRunOf` gives about `run`: the SERVER branches on this one, and a silently dropped value
     turns an authorised release into a refusal nobody can explain. */
  it('400s a runId that is not a non-empty string, and reaches GitHub not at all', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', run: RUN }), 31, 100);
    await sync();

    const bad = await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'B', runId: 7, reason: 'aborted' }).expect(400);
    expect(bad.body.error).toContain('runId');
    await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'B', runId: '   ', reason: 'aborted' }).expect(400);

    // Answered before the adapter is reached at all.
    expect(gh.calls).toEqual([]);
  });

  /* "Anyone once the claim is dead" outranks the new clause and is reached first, through `isLive` — so a stale claim carrying a foreign `runId` still
     releases to anybody. Ordering, not a new rule. */
  it('lets anyone release a DEAD claim even while asserting a foreign runId', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', heartbeat: new Date(Date.now() - CLAIM_STALE_MS - 1).toISOString(), run: RUN }), 31, 100);
    await sync();

    await post('release', {
      project: trackerPath,
      id: '#31',
      commentId: 100,
      session: 'B',
      runId: 'run-20260919-999999',
      reason: 'stopped'
    }).expect(201);
    expect(claimIn(100)?.released?.by).toBe('B');
  });

  /* -------------------------------------------------------------------------
   * bug-48 — the FOURTH clause: **the holder always, the RUN that owns the claim, the HOST that holds the claim once it can show the session is gone,
   * ANYONE once the claim is dead.**
   *
   * A hand-run session killed mid-item passes through no terminal stage, so it releases nothing — and every clause of the old triple then answers about
   * somebody who no longer exists: the holder is gone, a hand claim carries no `run` by construction, and `isLive` is true because `heartbeat` was
   * re-stamped seconds before the kill. The item read as in progress on every machine for a full fifteen minutes with no command anywhere to clear it.
   *
   * The server's half of the clause is `sameHost` ALONE. It cannot see the caller's filesystem or process table, so the proof that the holding session is
   * actually gone lives in `backlog.mjs abort`, where the transcripts and the clock are — exactly as billing does, and for the same reason. That is a
   * MISTAKE boundary rather than a security one: `stop` already lets a caller send any `session` it likes, and the holder's id is printed in the refusal.
   * ------------------------------------------------------------------------- */

  it('lets the HOST that holds the claim release another session-s LIVE claim', async () => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-progress' }] });
    gh.claim(record({ session: 'sess-gone', host: 'futin@linux-box' }), 31, 100);
    await sync();

    const res = await post('release', {
      project: trackerPath,
      id: '#31',
      commentId: 100,
      session: 'sess-aborting',
      host: 'futin@linux-box',
      reason: 'aborted'
    }).expect(201);

    // `by` is the ABORTING session, never the holder — the same honest record bug-42's clause writes, for the same reason.
    expect(res.body.record.released).toMatchObject({ reason: 'aborted', by: 'sess-aborting' });
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'sess-aborting' });
    // Nothing else in `release` moves: the label still comes off, asserted on the CALL rather than the outcome.
    expect(gh.matching('/labels/in-progress', 'DELETE')).toHaveLength(1);
  });

  /* The clause that keeps it a repair rather than an open door: a machine that is not the one the claim was made on cannot know anything about the
     holder, which is bug-46's whole finding read from the other side. */
  it('refuses a release asserting a DIFFERENT host, and patches nothing', async () => {
    gh.issue();
    gh.claim(record({ session: 'sess-gone', host: 'futin@linux-box' }), 31, 100);
    await sync();

    const res = await post('release', {
      project: trackerPath,
      id: '#31',
      commentId: 100,
      session: 'sess-aborting',
      host: 'futin@other-box',
      reason: 'aborted'
    }).expect(409);

    expect(res.body.holder.session).toBe('sess-gone');
    expect(res.body.holder.host).toBe('futin@linux-box');
    expect(gh.matching('/issues/comments/100', 'PATCH')).toEqual([]);
  });

  /* The `undefined === undefined` trap again, one field over, and guarded the same way `sameRun` is: written as the tempting
     `existing.host !== req.host`, a request with no `host` against a claim written before that field existed compares equal and the refusal disappears
     for every pre-bug-46 claim on the tracker. **A claim with no `host` is never same-host with anything** — absence means "the machine was not
     recorded", never "this one", which is the sentence `ClaimRecord.host` already carries. */
  it('is never same-host with a claim that recorded no host at all', async () => {
    gh.issue();
    gh.claim(record({ session: 'sess-gone' }), 31, 100);
    await sync();

    const res = await post('release', {
      project: trackerPath,
      id: '#31',
      commentId: 100,
      session: 'sess-aborting',
      host: 'futin@linux-box',
      reason: 'aborted'
    }).expect(409);

    expect(res.body.holder.session).toBe('sess-gone');
    expect(claimIn(100)?.released).toBeUndefined();
  });

  /* A 400 rather than a dropped field, the rule `runId` already follows on this route and `host` follows on `claim`: the SERVER branches on it, and a
     silently dropped value turns an authorised abort into a refusal naming a session that no longer exists. */
  it('400s a host that is not a non-empty string, and reaches GitHub not at all', async () => {
    gh.issue();
    gh.claim(record({ session: 'sess-gone', host: 'futin@linux-box' }), 31, 100);
    await sync();

    const bad = await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'B', host: 7, reason: 'aborted' }).expect(400);
    expect(bad.body.error).toContain('host');
    await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'B', host: '   ', reason: 'aborted' }).expect(400);

    // Answered before the adapter is reached at all.
    expect(gh.calls).toEqual([]);
  });

  /* `abort` sends no `counters` key at all — `--abandon`'s rule, for `--abandon`'s reason: the stretch between the last heartbeat and the kill is not
     work anybody did, and zeros would erase what every earlier session accumulated. */
  it('keeps the claim-s original counters when a host-authorised abort sends none', async () => {
    gh.issue();
    const counters = { groomElapsed: 9, executeElapsed: 8, groomTokens: 7, executeTokens: 6 };
    gh.claim(record({ session: 'sess-gone', host: 'futin@linux-box', counters }), 31, 100);
    await sync();

    await post('release', {
      project: trackerPath,
      id: '#31',
      commentId: 100,
      session: 'sess-aborting',
      host: 'futin@linux-box',
      reason: 'aborted'
    }).expect(201);

    expect(claimIn(100)?.counters).toEqual(counters);
    expect(claimIn(100)?.released).toMatchObject({ reason: 'aborted', by: 'sess-aborting' });
  });
});

describe('heartbeat', () => {
  it('moves the heartbeat forward', async () => {
    gh.issue();
    const seeded = record({ session: 'A', heartbeat: new Date(Date.now() - 60_000).toISOString() });
    gh.claim(seeded, 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'A' }).expect(201);
    expect(Date.parse(claimIn(100)!.heartbeat)).toBeGreaterThan(Date.parse(seeded.heartbeat));
  });

  it('carries phase 4-s opaque state verbatim when one is sent', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    const state = { stage: 'merging', queue: [1, 2, 3] };
    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'A', state }).expect(201);
    expect(claimIn(100)?.state).toEqual(state);
  });

  it('refuses a released claim and patches nothing', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', released: { at: new Date().toISOString(), reason: 'stopped', by: 'A' } }), 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'A' }).expect(409);
    expect(gh.matching('/issues/comments/100', 'PATCH')).toEqual([]);
  });
});

/* `finished` (task-48): `orchestrate.mjs finish` stamps the run's outcome on its
 * last-touched claim through this same route, and that claim is normally
 * released already — so the one exception to "a released claim refuses a
 * heartbeat" is pinned from both sides. */
describe('heartbeat.finished', () => {
  const FINISHED = { at: '2026-09-19T12:00:00.000Z', status: 'done' };

  it('H-1: stamps finished on a released claim and moves nothing else', async () => {
    gh.issue();
    const released = { at: '2026-09-19T11:59:00.000Z', reason: 'merged', by: 'A' };
    const seeded = record({ session: 'A', heartbeat: '2026-09-19T11:58:00.000Z', state: { stage: 'merged' }, released });
    gh.claim(seeded, 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'A', finished: FINISHED }).expect(201);
    const after = claimIn(100)!;
    expect(after.finished).toEqual(FINISHED);
    expect(after.heartbeat).toBe(seeded.heartbeat);
    expect(after.state).toEqual({ stage: 'merged' });
    expect(after.released).toEqual(released);
  });

  it('H-2: a released claim with no finished is still the existing 409', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', released: { at: new Date().toISOString(), reason: 'stopped', by: 'A' } }), 31, 100);
    await sync();

    const res = await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'A' }).expect(409);
    expect(res.body.error).toBe('claim 100 on #31 is released — nothing to heartbeat');
  });

  it('H-3: finished on a live claim sets it and moves the heartbeat', async () => {
    gh.issue();
    const seeded = record({ session: 'A', heartbeat: new Date(Date.now() - 60_000).toISOString() });
    gh.claim(seeded, 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'A', finished: { ...FINISHED, status: 'paused' } }).expect(201);
    const after = claimIn(100)!;
    expect(after.finished).toEqual({ ...FINISHED, status: 'paused' });
    expect(Date.parse(after.heartbeat)).toBeGreaterThan(Date.parse(seeded.heartbeat));
    expect(after.released).toBeUndefined();
  });

  it.each([
    ['a status outside the four', { at: FINISHED.at, status: 'bogus' }],
    ['an at that does not parse', { at: 'yesterday', status: 'done' }],
    ['a non-object', 'done']
  ])('H-4: refuses %s with a 400 and edits nothing', async (_label, finished) => {
    gh.issue();
    gh.claim(record({ session: 'A', released: { at: new Date().toISOString(), reason: 'merged', by: 'A' } }), 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'A', finished }).expect(400);
    expect(gh.matching('/issues/comments/100', 'PATCH')).toEqual([]);
    expect(claimIn(100)?.finished).toBeUndefined();
  });
});

/* =========================================================================
 * bug-45 — heartbeat authenticates its caller
 *
 * `heartbeat` was the one write route that authenticated nobody: any session
 * could keep any claim fresh. Two harms, and the second is the one that cost a
 * day. A rival's heartbeats hold the holder's claim live forever, so the
 * fifteen-minute staleness repair never fires for the issue that needs it
 * most; and a session that runs `heartbeat` as an "is this claim mine?" oracle
 * gets a 201 back and concludes it holds an issue another machine is executing
 * — which is what happened on guide-manager#5, both machines grooming the same
 * issue with one of them having already lost the race and deleted its comment.
 *
 * The rule is `release`'s quadruple minus its last TWO clauses: the HOLDER
 * always, and the RUN that owns the claim (task-47 §7.6 — a resumed driver has
 * a NEW session id and the same `runId`, and must keep heartbeating its own
 * items). Deliberately NOT "anyone once the claim is dead", and NOT bug-48's
 * "the host that can show the session is gone": both are about ENDING a claim,
 * and a stranger reviving a dead one is precisely the harm here. Retiring one
 * is `claim`'s business, which the protocol already answers by the lowest live
 * comment id.
 * ========================================================================= */

describe('heartbeat ownership (bug-45)', () => {
  it('HO-1: refuses a session that is not the holder, names the holder, and patches nothing', async () => {
    gh.issue();
    const seeded = record({ session: 'A', heartbeat: new Date(Date.now() - 60_000).toISOString() });
    gh.claim(seeded, 31, 100);
    await sync();

    const res = await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'B' }).expect(409);
    expect(res.body.holder.session).toBe('A');
    expect(claimIn(100)!.heartbeat).toBe(seeded.heartbeat);
    expect(gh.matching('/issues/comments/100', 'PATCH')).toEqual([]);
  });

  it('HO-2: the holder moves its own heartbeat forward', async () => {
    gh.issue();
    const seeded = record({ session: 'A', heartbeat: new Date(Date.now() - 60_000).toISOString() });
    gh.claim(seeded, 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'A' }).expect(201);
    expect(Date.parse(claimIn(100)!.heartbeat)).toBeGreaterThan(Date.parse(seeded.heartbeat));
  });

  it('HO-3: another session of the SAME run takes over — a resumed driver keeps heartbeating its own items', async () => {
    gh.issue();
    const seeded = record({ session: 'A', run: RUN, heartbeat: new Date(Date.now() - 60_000).toISOString() });
    gh.claim(seeded, 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'B', runId: RUN.runId }).expect(201);
    expect(Date.parse(claimIn(100)!.heartbeat)).toBeGreaterThan(Date.parse(seeded.heartbeat));
  });

  it('HO-4: a DIFFERENT run is not a takeover', async () => {
    gh.issue();
    const seeded = record({ session: 'A', run: RUN, heartbeat: new Date(Date.now() - 60_000).toISOString() });
    gh.claim(seeded, 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'B', runId: 'run-20260101-000000' }).expect(409);
    expect(claimIn(100)!.heartbeat).toBe(seeded.heartbeat);
  });

  it('HO-5: a claim with no run at all is never same-run with anything', async () => {
    gh.issue();
    const seeded = record({ session: 'A', heartbeat: new Date(Date.now() - 60_000).toISOString() });
    gh.claim(seeded, 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'B', runId: RUN.runId }).expect(409);
    expect(claimIn(100)!.heartbeat).toBe(seeded.heartbeat);
  });

  it('HO-6: a stranger is refused on a STALE claim too, because reviving it is the harm', async () => {
    gh.issue();
    const seeded = record({ session: 'A', heartbeat: new Date(Date.now() - CLAIM_STALE_MS - 60_000).toISOString() });
    gh.claim(seeded, 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'B' }).expect(409);
    expect(claimIn(100)!.heartbeat).toBe(seeded.heartbeat);
  });

  it('HO-7: a stranger cannot stamp finished on another session\'s claim', async () => {
    gh.issue();
    const released = { at: '2026-09-19T11:59:00.000Z', reason: 'merged', by: 'A' };
    gh.claim(record({ session: 'A', released }), 31, 100);
    await sync();

    await post('heartbeat', {
      project: trackerPath,
      id: '#31',
      commentId: 100,
      session: 'B',
      finished: { at: '2026-09-19T12:00:00.000Z', status: 'done' }
    }).expect(409);
    expect(claimIn(100)?.finished).toBeUndefined();
  });

  it('HO-8: a request with no session is a 400 and patches nothing', async () => {
    gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100 }).expect(400);
    expect(gh.matching('/issues/comments/100', 'PATCH')).toEqual([]);
  });
});


/* =========================================================================
 * The credential
 * ========================================================================= */

describe('the token', () => {
  /* The read side's own `never puts the token in a payload` case, extended to
     the write routes (spec §11): the credential is process-only, and a route
     that echoed a request header or a client error could leak it. */
  it('appears in no response of a create or a claim', async () => {
    gh.issue();
    await sync();
    const created = await post('create', { project: trackerPath, section: 'bugs', title: 't', body: 'b' }).expect(201);
    const claimed = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(201);
    expect(JSON.stringify(created.body)).not.toContain(TOKEN);
    expect(JSON.stringify(claimed.body)).not.toContain(TOKEN);
  });
});

/* =========================================================================
 * task-47 — `claim.run`, the same-run takeover, and `body.runnerFix`
 *
 * The takeover is the one place the SERVER branches on a field a caller sent,
 * and the whole reason `ClaimRun` is a declared shape rather than the opaque
 * blob task-46 reserved. What it solves is a resumed driver losing every one
 * of its own items to a session that no longer exists: the crashed session's
 * claims are still LIVE (it was heartbeating minutes ago) and still hold the
 * lowest comment ids, so under the plain protocol the resume waits fifteen
 * minutes per item for them to go stale.
 *
 * Three cases draw the line, and they only make sense together: the same run
 * takes over (C-3), a DIFFERENT run does not (C-4), and a hand claim with no
 * `run` at all is never same-run with anything (C-5).
 * ========================================================================= */

const RUN: ClaimRun = {
  runId: 'run-20260919-120000',
  startedAt: '2026-09-19T12:00:00.000Z',
  mergeMode: 'merge',
  questionMode: 'park',
  maxItems: null,
  base: 'main'
};

describe('claim.run', () => {
  it('writes the run into the claim comment verbatim, and adds no queueTotal an older driver did not send', async () => {
    gh.issue();
    await sync();
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'execute', session: 'A', run: RUN }).expect(201);

    // The COMMENT is the claim, so the assertion is against what landed on
    // GitHub rather than against the response alone — a reader on another
    // machine has only the comment.
    expect(claimIn(res.body.commentId)?.run).toEqual(RUN);
  });

  it('writes the queue total into the claim comment when the driver sends one', async () => {
    gh.issue();
    await sync();
    const run = { ...RUN, queueTotal: 10 };
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'execute', session: 'A', run }).expect(201);
    expect(claimIn(res.body.commentId)?.run).toEqual(run);
  });

  it.each([0, -1, 2.5, '10', null])('400s a queue total of %p and names the field', async (queueTotal) => {
    gh.issue();
    await sync();
    const bad = await post('claim', { project: trackerPath, id: '#31', phase: 'execute', session: 'A', run: { ...RUN, queueTotal } }).expect(400);
    expect(bad.body.error).toContain('run.queueTotal');
    expect(gh.matching('/issues/31/comments', 'POST')).toEqual([]);
  });

  /* Field by field, and each refusal names the field. The caller is a CLI
     composing this object out of a run file: "something in `run` is wrong"
     sends it re-reading every field, and one name sends it to the line. */
  it('400s a malformed run and names the field', async () => {
    gh.issue();
    await sync();
    const bad = await post('claim', { project: trackerPath, id: '#31', phase: 'execute', session: 'A', run: { runId: 5 } }).expect(400);
    expect(bad.body.error).toContain('run.runId');

    const worse = await post('claim', {
      project: trackerPath,
      id: '#31',
      phase: 'execute',
      session: 'A',
      run: { ...RUN, mergeMode: 'yolo' }
    }).expect(400);
    expect(worse.body.error).toContain('run.mergeMode');

    // Nothing was posted on either: a 400 is answered before the adapter is
    // reached at all.
    expect(gh.matching('/issues/31/comments', 'POST')).toEqual([]);
  });

  it('takes over its own run-s live claim, releasing it as resumed and carrying its counters forward', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', run: RUN, counters: { groomElapsed: 0, executeElapsed: 90, groomTokens: 0, executeTokens: 4200 } }), 31, 100);
    await sync();

    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'execute', session: 'B', run: RUN }).expect(201);

    // B won despite holding the HIGHER comment id, which is the takeover: A
    // was dropped from the live set before `winner` ran.
    expect(res.body.commentId).toBe(101);
    // A is RELEASED, never deleted — it is the permanent record of the work
    // that session did, and it carries the counters to prove it.
    expect(gh.comments.has(100)).toBe(true);
    expect(claimIn(100)?.released).toEqual(expect.objectContaining({ reason: 'resumed', by: 'B' }));
    // Seeded from the newest prior claim as always, so the totals survive the
    // takeover.
    expect(res.body.record.counters).toEqual({ groomElapsed: 0, executeElapsed: 90, groomTokens: 0, executeTokens: 4200 });
  });

  it('is refused by a live claim from a DIFFERENT run, and leaves it untouched', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', run: RUN }), 31, 100);
    await sync();

    const res = await post('claim', {
      project: trackerPath,
      id: '#31',
      phase: 'execute',
      session: 'B',
      run: { ...RUN, runId: 'run-20260919-999999' }
    }).expect(409);

    expect(res.body.holder.session).toBe('A');
    expect(claimIn(100)?.released).toBeUndefined();
    // The loser deletes its OWN comment: this protocol only ever deletes one
    // the same call posted, never another session's.
    expect(gh.comments.has(101)).toBe(false);
  });

  it('is refused by a live HAND claim, which carries no run and is never same-run with anything', async () => {
    gh.issue();
    // No `run` key: `backlog.mjs start` at a terminal. A run has no standing
    // to evict somebody working the item by hand.
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();

    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'execute', session: 'B', run: RUN }).expect(409);
    expect(res.body.holder.session).toBe('A');
    expect(claimIn(100)?.released).toBeUndefined();
  });

  /* The negative that keeps every phase-3 caller safe: `backlog.mjs start`
     sends no `run` key, and must behave exactly as it did before this field
     existed. */
  it('writes no run key at all when the caller sent none', async () => {
    gh.issue();
    await sync();
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(201);
    expect('run' in (claimIn(res.body.commentId) ?? {})).toBe(false);
  });
});

/* ==========================================================================
 * bug-46 — the claim says WHERE its holder is
 *
 * A session id names a transcript under `~/.claude/projects` on exactly one
 * machine, so it is the one identifier a reader on another machine cannot
 * resolve. The check they can actually run answers "no" for every foreign
 * claim, live or dead — and that "no" gets read as proof the holder is dead.
 * `host` is what makes "made elsewhere" a readable answer.
 * ========================================================================= */

describe('claim.host', () => {
  it('writes the host into the claim comment when the caller sent one', async () => {
    gh.issue();
    await sync();
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A', host: 'futin@mac' }).expect(201);

    // The COMMENT is the claim — a reader on another machine has only that.
    expect(claimIn(res.body.commentId)?.host).toBe('futin@mac');
    expect(gh.comments.get(res.body.commentId)?.body).toContain('session A on futin@mac holds this issue');
  });

  /* The negative every pre-bug-46 caller rests on: no key at all, not an empty
     string and not `unknown`. Absent means "the machine was not recorded", and
     a reader must not be able to mistake it for "local". */
  it('writes no host key at all when the caller sent none', async () => {
    gh.issue();
    await sync();
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(201);
    expect('host' in (claimIn(res.body.commentId) ?? {})).toBe(false);
  });

  it('names the holder-s host in the claim refusal', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', host: 'futin@linux-box' }), 31, 100);
    await sync();

    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'B', host: 'futin@mac' }).expect(409);
    expect(res.body.holder.session).toBe('A');
    expect(res.body.holder.host).toBe('futin@linux-box');
  });

  it('names the holder-s host in the release refusal', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', host: 'futin@linux-box' }), 31, 100);
    await sync();

    const res = await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'B', reason: 'stopped' }).expect(409);
    expect(res.body.holder.host).toBe('futin@linux-box');
  });

  it('names the holder-s host in the heartbeat refusal', async () => {
    gh.issue();
    gh.claim(record({ session: 'A', host: 'futin@linux-box' }), 31, 100);
    await sync();

    const res = await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'B' }).expect(409);
    expect(res.body.holder.host).toBe('futin@linux-box');
  });

  /* The shape rule `session` already follows: present means a non-empty
     string. A caller that sent a number or a blank has made a mistake worth
     hearing about, rather than one that silently publishes nothing. */
  it('400s a host that is not a non-empty string, and reaches GitHub not at all', async () => {
    gh.issue();
    await sync();

    const blank = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A', host: '   ' }).expect(400);
    expect(blank.body.error).toContain('host');

    const wrongType = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A', host: 7 }).expect(400);
    expect(wrongType.body.error).toContain('host');

    expect(gh.matching('/issues/31/comments', 'POST')).toEqual([]);
  });
});

/* =========================================================================
 * claim.next — the items a groom has not come to yet, published on its claim
 * ========================================================================= */

describe('claim.next', () => {
  it('writes the list into the claim, and names no listed issue outside the JSON', async () => {
    gh.issue({ number: 41 });
    await sync();
    const res = await post('claim', { project: trackerPath, id: '#41', phase: 'groom', session: 'A', next: [42, 43] }).expect(201);

    expect(claimIn(res.body.commentId)?.next).toEqual([42, 43]);
    // GitHub turns `#42` in a comment's text into a "mentioned" event on that issue, one per listed item and per claim.
    const outside = String(gh.comments.get(res.body.commentId)?.body).replace(/```json[\s\S]*?```/, '');
    expect(outside).toContain('holds this issue');
    expect(outside).not.toMatch(/#4[23]/);
  });

  it('writes no next key at all when the caller sent none', async () => {
    gh.issue();
    await sync();
    const res = await post('claim', { project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(201);
    expect('next' in (claimIn(res.body.commentId) ?? {})).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ['an empty list', { next: [] }],
    ['a zero', { next: [0] }],
    ['a string number', { next: ['42'] }],
    ['a duplicate', { next: [42, 42] }],
    ['a bare string', { next: '42' }],
    ['null', { next: null }],
    ['the claimed issue', { next: [41, 42] }],
    ['the claimed issue, named by its URN', { id: `gh:${REPO}#41`, next: [41, 42] }],
    ['an execute claim', { phase: 'execute', next: [42] }]
  ])('400s %s, naming the field, and reaches GitHub not at all', async (_name, over) => {
    gh.issue({ number: 41 });
    await sync();
    const res = await post('claim', { project: trackerPath, id: '#41', phase: 'groom', session: 'A', ...over }).expect(400);
    expect(res.body.error).toMatch(/^next /);
    expect(gh.calls).toEqual([]);
  });

  it('keeps the list through a heartbeat, a pin and a release', async () => {
    const issue = gh.issue();
    gh.claim(record({ session: 'A', next: [42, 43] }), 31, 100);
    await sync();

    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'A' }).expect(201);
    expect(claimIn(100)?.next).toEqual([42, 43]);

    await post('body', { project: trackerPath, id: '#31', body: 'groomed text', ifUpdatedAt: issue.updated_at, session: 'A' }).expect(201);
    expect(claimIn(100)?.pin).toBe(bodyHash('groomed text'));
    expect(claimIn(100)?.next).toEqual([42, 43]);

    await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'A', reason: 'stopped' }).expect(201);
    expect(claimIn(100)?.released?.reason).toBe('stopped');
    expect(claimIn(100)?.next).toEqual([42, 43]);
  });
});

describe('body.runnerFix', () => {
  it('adds the label with the patch, and adding it twice is still one label', async () => {
    const issue = gh.issue();
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'v1', ifUpdatedAt: issue.updated_at, runnerFix: true }).expect(201);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('runner-fix');

    await post('body', { project: trackerPath, id: '#31', body: 'v2', ifUpdatedAt: gh.issues.get(31)!.updated_at, runnerFix: true }).expect(201);
    expect(gh.issues.get(31)?.labels.filter((l) => l.name === 'runner-fix')).toHaveLength(1);
  });

  /* The DELETE is attempted and its 404 swallowed, the same reasoning
     `release` documents for `in-progress`: the contract is "the label is not
     there", and it is not there. Asserted on the CALL rather than only on the
     outcome — an outcome-only assertion passes just as well for a route that
     skipped the request entirely. */
  it('removes the label when asked, and a 404 from the removal is a success', async () => {
    const issue = gh.issue();
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'v1', ifUpdatedAt: issue.updated_at, runnerFix: false }).expect(201);

    expect(gh.matching('/issues/31/labels/runner-fix', 'DELETE')).toHaveLength(1);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).not.toContain('runner-fix');
  });

  /* Three states, and the third is the important one: a body patch that said
     nothing about the marker must leave it exactly as it is, or every re-groom
     silently clears a decision somebody made deliberately. */
  it('leaves the label alone when the key is absent', async () => {
    const issue = gh.issue({ labels: [{ name: 'type:task' }, { name: 'runner-fix' }] });
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'v1', ifUpdatedAt: issue.updated_at }).expect(201);

    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('runner-fix');
    expect(gh.matching('/issues/31/labels/runner-fix', 'DELETE')).toEqual([]);
    expect(gh.matching('/issues/31/labels', 'POST')).toEqual([]);
  });

  it('400s a runnerFix that is not a boolean, and patches nothing', async () => {
    const issue = gh.issue();
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'v1', ifUpdatedAt: issue.updated_at, runnerFix: 'yes' }).expect(400);
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
  });
});

describe('body.planReview', () => {
  it('adds the plan-review label in the same write as the body patch', async () => {
    const issue = gh.issue();
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'v1', ifUpdatedAt: issue.updated_at, planReview: true }).expect(201);
    expect(gh.matching('/issues/31', 'PATCH')).toHaveLength(1);
    expect(gh.matching('/issues/31/labels', 'POST')[0].body).toEqual({ labels: ['plan-review'] });
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('plan-review');
  });

  it('removes the label when asked, attempting the DELETE', async () => {
    const issue = gh.issue({ labels: [{ name: 'type:task' }, { name: 'plan-review' }] });
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'v1', ifUpdatedAt: issue.updated_at, planReview: false }).expect(201);
    expect(gh.matching('/issues/31/labels/plan-review', 'DELETE')).toHaveLength(1);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).not.toContain('plan-review');
  });

  it('leaves the label alone when the key is absent', async () => {
    const issue = gh.issue({ labels: [{ name: 'type:task' }, { name: 'plan-review' }] });
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'v1', ifUpdatedAt: issue.updated_at }).expect(201);
    expect(gh.issues.get(31)?.labels.map((l) => l.name)).toContain('plan-review');
    expect(gh.matching('/issues/31/labels/plan-review', 'DELETE')).toEqual([]);
    expect(gh.matching('/issues/31/labels', 'POST')).toEqual([]);
  });

  it('400s a planReview that is not a boolean, and patches nothing', async () => {
    const issue = gh.issue();
    await sync();
    const res = await post('body', { project: trackerPath, id: '#31', body: 'v1', ifUpdatedAt: issue.updated_at, planReview: 'yes' }).expect(400);
    expect(res.body).toEqual({ error: 'planReview must be a boolean' });
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
  });
});

/* The pin (#341): a groom's `body` write, made by a session holding the item's live claim, records the hash of the body GitHub answered in that claim —
 * the one trusted record of which body a groom approved, which `mapIssue` compares to clear `unvetted` on an outsider's issue. */
describe('body.session — the pin', () => {
  it('pins the hash of the body GitHub answered into the live claim the calling session holds', async () => {
    const issue = gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();
    const res = await post('body', { project: trackerPath, id: '#31', body: 'groomed text', ifUpdatedAt: issue.updated_at, session: 'A' }).expect(201);
    expect(claimIn(100)?.pin).toBe(bodyHash(gh.issues.get(31)?.body));
    expect(claimIn(100)?.pin).toBe(bodyHash('groomed text'));
    expect('pinWarning' in res.body).toBe(false);
  });

  it('writes the body and edits no claim when no session is sent', async () => {
    const issue = gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();
    await post('body', { project: trackerPath, id: '#31', body: 'groomed text', ifUpdatedAt: issue.updated_at }).expect(201);
    expect(gh.issues.get(31)?.body).toBe('groomed text');
    expect(gh.matching('/issues/comments/100', 'PATCH')).toEqual([]);
    expect(claimIn(100)?.pin).toBeUndefined();
  });

  it('writes the body and pins nothing when the session holds no live claim — another session’s, or its own released one', async () => {
    const issue = gh.issue();
    gh.claim(record({ session: 'B' }), 31, 100);
    gh.claim(record({ session: 'A', released: { at: new Date().toISOString(), reason: 'stopped', by: 'A' } }), 31, 101);
    await sync();
    const res = await post('body', { project: trackerPath, id: '#31', body: 'groomed text', ifUpdatedAt: issue.updated_at, session: 'A' }).expect(201);
    expect(gh.issues.get(31)?.body).toBe('groomed text');
    expect(gh.matching('/issues/comments/', 'PATCH')).toEqual([]);
    expect('pinWarning' in res.body).toBe(false);
  });

  it('answers 201 with a pinWarning when the claim edit fails after the PATCH landed', async () => {
    const issue = gh.issue();
    gh.claim(record({ session: 'A' }), 31, 100);
    await sync();
    gh.failNext = { fragment: '/issues/comments/100', status: 500 };
    const res = await post('body', { project: trackerPath, id: '#31', body: 'groomed text', ifUpdatedAt: issue.updated_at, session: 'A' }).expect(201);
    expect(gh.issues.get(31)?.body).toBe('groomed text');
    expect(res.body.pinWarning).toMatch(/^#31's body was written but not pinned/);
    expect(claimIn(100)?.pin).toBeUndefined();
  });

  it('400s a blank session, and patches nothing', async () => {
    const issue = gh.issue();
    await sync();
    const res = await post('body', { project: trackerPath, id: '#31', body: 'v1', ifUpdatedAt: issue.updated_at, session: ' ' }).expect(400);
    expect(res.body).toEqual({ error: 'session must be a non-empty string' });
    expect(gh.matching('/issues/31', 'PATCH')).toEqual([]);
  });

  it('keeps the pin through a later heartbeat and release', async () => {
    const pin = bodyHash('groomed text');
    gh.issue();
    gh.claim(record({ session: 'A', pin }), 31, 100);
    await sync();
    await post('heartbeat', { project: trackerPath, id: '#31', commentId: 100, session: 'A' }).expect(201);
    expect(claimIn(100)?.pin).toBe(pin);
    await post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'A', reason: 'stopped' }).expect(201);
    expect(claimIn(100)?.released?.reason).toBe('stopped');
    expect(claimIn(100)?.pin).toBe(pin);
  });
});

describe('release with the reason a hand session stopped', () => {
  const release = (over: Record<string, unknown> = {}): request.Test =>
    post('release', { project: trackerPath, id: '#31', commentId: 100, session: 'A', reason: 'stopped', ...over });
  const seed = async (over: Partial<ClaimRecord> = {}): Promise<void> => {
    gh.issue({ labels: [{ name: 'type:bug' }, { name: 'in-progress' }] });
    gh.claim(record({ session: 'A', ...over }), 31, 100);
    await sync();
  };

  it('stores it on the claim in the same edit as the release', async () => {
    await seed();
    await release({ stopped: { why: '  waits for #437  ', branch: 'execute/31', uncommitted: true } }).expect(201);

    expect(claimIn(100)).toMatchObject({ released: { reason: 'stopped' }, stopped: { why: 'waits for #437', branch: 'execute/31', uncommitted: true } });
    expect(gh.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('cuts a reason longer than the maximum', async () => {
    await seed();
    await release({ stopped: { why: 'x'.repeat(1001) } }).expect(201);
    expect(claimIn(100)?.stopped).toEqual({ why: `${'x'.repeat(999)}…` });
  });

  it.each([
    ['markup that would close a marker or a fence', 'a --> b\n```\n<script>alert(1)</script>'],
    ['100 kB', 'x'.repeat(100_000)]
  ])('releases and keeps a readable claim for a reason holding %s', async (_name, why) => {
    await seed();
    await release({ stopped: { why } }).expect(201);
    expect(claimIn(100)?.released?.reason).toBe('stopped');
    expect(claimIn(100)?.stopped?.why).toBe(why.length > 1000 ? `${why.slice(0, 999)}…` : why);
  });

  it.each([
    ['an empty object', {}],
    ['a why that is a number', { why: 5 }],
    ['whitespace only', { why: '   ' }],
    ['a string', 'x'],
    ['a number', 5],
    ['an array', ['x']],
    ['null', null]
  ])('releases without a reason, and without a 400, for %s', async (_name, stopped) => {
    await seed();
    await release({ stopped }).expect(201);
    expect(claimIn(100)?.released?.reason).toBe('stopped');
    expect(claimIn(100)).not.toHaveProperty('stopped');
  });

  it('writes the same bytes as before for a release that sends no reason', async () => {
    await seed();
    const before = claimIn(100)!;
    await release().expect(201);
    const at = claimIn(100)!.released!.at;
    expect(gh.comments.get(100)!.body).toBe(renderClaim({ ...before, released: { at, reason: 'stopped', by: 'A' } }));
  });

  it('never writes the key on a run-s claim', async () => {
    await seed({ run: { runId: 'run-1', startedAt: new Date().toISOString(), mergeMode: 'merge', questionMode: 'park', maxItems: null, base: 'main' } });
    await release({ stopped: { why: 'x' } }).expect(201);
    expect(claimIn(100)?.released?.reason).toBe('stopped');
    expect(claimIn(100)).not.toHaveProperty('stopped');
  });
});

/* =========================================================================
 * unhold — the thirteenth write route: a person ends the hold a run's stop put on an item, by one stamp on the claim comment that caused it
 * ========================================================================= */

describe('unhold', () => {
  const STOPPED = new Date(Date.now() - 3_600_000).toISOString();
  const run = (runId: string): ClaimRun => ({
    runId,
    startedAt: STOPPED,
    mergeMode: 'merge',
    questionMode: 'park',
    maxItems: null,
    base: 'main'
  });
  const parked = (runId: string, over: Partial<ClaimRecord> = {}): ClaimRecord =>
    record({ session: `s-${runId}`, phase: 'execute', run: run(runId), state: { stage: 'parked' }, released: { at: STOPPED, reason: 'parked', by: `s-${runId}` }, ...over });
  /** A second, unrelated claim either side of the one that decides, so a write aimed by position rather than by id lands somewhere a case can see. */
  const groomed = record({ session: 'G', released: { at: STOPPED, reason: 'stopped', by: 'G' } });
  const seed = async (over: Partial<ClaimRecord> = {}): Promise<void> => {
    gh.issue();
    gh.claim(groomed, 31, 99);
    gh.claim(parked('run-1', over), 31, 100);
    gh.claim(groomed, 31, 101);
    await sync();
  };
  const unhold = (over: Record<string, unknown> = {}): request.Test => post('unhold', { project: trackerPath, id: '#31', commentId: 100, ...over });
  const writes = (): string[] => gh.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.url.split('/repos/futin/x')[1]}`);

  it('stamps the deciding claim and touches nothing else', async () => {
    await seed();
    const before = claimIn(100)!;
    const asked = Date.now();
    const res = await unhold().expect(201);

    expect(res.body).toEqual({ id: '#31' });
    expect(writes()).toEqual(['PATCH /issues/comments/100']);
    const after = claimIn(100)!;
    expect(after).toEqual({ ...before, cleared: { at: expect.any(String), by: 'board' } });
    expect(Date.parse(after.cleared!.at)).toBeGreaterThanOrEqual(asked);
    expect(Date.parse(after.cleared!.at)).toBeLessThanOrEqual(Date.now());
    expect(claimIn(99)).toEqual(groomed);
    expect(claimIn(101)).toEqual(groomed);
  });

  it('lifts the hold on the next /api/items, with no poll tick', async () => {
    await seed();
    const held = (await request(app.getHttpServer()).get('/api/items').expect(200)).body as ItemsIndex;
    expect(held.items.find((i) => i.id === '#31')?.hold).toMatchObject({ kind: 'parked', commentId: 100 });

    await unhold().expect(201);
    const item = await servedWithoutAPoll();
    expect(item?.id).toBe('#31');
    expect(item).not.toHaveProperty('hold');
  });

  it('carries a stop reason through the clearing, untouched', async () => {
    const stopped = { why: 'waits for #437', branch: 'execute/31' };
    await seed({ stopped });
    await unhold().expect(201);
    expect(claimIn(100)).toMatchObject({ stopped, cleared: { by: 'board' } });
  });

  it('names the session that asked, when one did', async () => {
    await seed();
    await unhold({ session: 's-7' }).expect(201);
    expect(claimIn(100)?.cleared?.by).toBe('s-7');
  });

  it('answers a repeat as done and writes nothing, so the first stamp stands', async () => {
    await seed();
    await unhold({ session: 's-7' }).expect(201);
    gh.calls.length = 0;
    expect((await unhold({ session: 's-8' }).expect(201)).body).toEqual({ id: '#31' });
    expect(writes()).toEqual([]);
    expect(claimIn(100)?.cleared?.by).toBe('s-7');
  });

  it('refuses a stop that is no longer the newest one', async () => {
    await seed();
    gh.claim(parked('run-2'), 31, 200);
    const res = await unhold().expect(409);
    expect(res.body).toEqual({ error: '#31 was stopped again since — reload and read the new reason' });
    expect(writes()).toEqual([]);
  });

  it('refuses a closed issue, and an item nothing holds', async () => {
    await seed();
    gh.issue({ state: 'closed', state_reason: 'completed' });
    expect((await unhold().expect(409)).body).toEqual({ error: '#31 is not on hold' });

    gh.issue({ number: 32 });
    expect((await unhold({ id: '#32' }).expect(409)).body).toEqual({ error: '#32 is not on hold' });
    expect(writes()).toEqual([]);
  });

  it.each([
    ['live', 0],
    ['stale', 2 * CLAIM_STALE_MS]
  ])('refuses while a newer run holds the item with a %s claim, and names the holder', async (_, age) => {
    await seed();
    const heartbeat = new Date(Date.now() - age).toISOString();
    gh.claim(record({ ...parked('run-2'), released: undefined, session: 'H', host: 'me@box', phase: 'execute', heartbeat }), 31, 300);
    const res = await unhold().expect(409);
    expect(res.body).toEqual({
      error: '#31 is held by session H',
      holder: { session: 'H', host: 'me@box', heartbeat, ageMs: expect.any(Number), commentId: 300 }
    });
    expect(res.body.holder.ageMs).toBeGreaterThanOrEqual(age);
    expect(writes()).toEqual([]);
  });

  /* The person clearing it may be the one working it, and a session that took the item to look at it has decided nothing. */
  it('clears beside a session started by hand, and leaves that claim alone', async () => {
    await seed();
    const byHand = record({ session: 'H', host: 'me@box', phase: 'execute', heartbeat: new Date().toISOString() });
    gh.claim(byHand, 31, 300);
    await unhold().expect(201);
    expect(claimIn(100)?.cleared?.by).toBe('board');
    expect(claimIn(300)).toEqual(byHand);
  });

  it('refuses a commentId that is not one and a blank session, with no request', async () => {
    await seed();
    for (const commentId of [undefined, 0, '7', 1.5]) {
      expect((await unhold({ commentId }).expect(400)).body).toEqual({ error: 'commentId must be a positive integer' });
    }
    for (const session of ['', '  ', 7, null]) {
      expect((await unhold({ session }).expect(400)).body).toEqual({ error: 'session must be a non-empty string' });
    }
    expect(gh.calls).toEqual([]);
  });

  it('refuses an issue that does not exist, another repo-s URN and a files project', async () => {
    await unhold({ id: '#404' }).expect(404);
    gh.calls.length = 0;
    await unhold({ id: 'gh:other/y#31' }).expect(404);
    expect((await unhold({ project: filesPath }).expect(400)).body.error).toMatch(/files/);
    expect(gh.calls).toEqual([]);
  });

  it('reports a write GitHub refused, and leaves the hold on', async () => {
    await seed();
    gh.failNext = { fragment: '/issues/comments/100', status: 500, method: 'PATCH' };
    await unhold().expect(502);
    expect(claimIn(100)?.cleared).toBeUndefined();
    expect((await servedWithoutAPoll())?.hold).toMatchObject({ commentId: 100 });
  });

  /* `finish` stamps the run's last-touched claim, which can be the one a person cleared while the run was still draining. */
  it('keeps the stamp when the run finishes afterwards', async () => {
    await seed();
    await unhold({ session: 's-7' }).expect(201);
    const cleared = JSON.stringify(claimIn(100)!.cleared);
    await post('heartbeat', {
      project: trackerPath,
      id: '#31',
      commentId: 100,
      session: 's-run-1',
      finished: { at: new Date().toISOString(), status: 'done' }
    }).expect(201);
    expect(claimIn(100)?.finished?.status).toBe('done');
    expect(JSON.stringify(claimIn(100)!.cleared)).toBe(cleared);
  });
});
