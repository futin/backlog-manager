import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GithubClient } from '../../server/src/tracker/github.client';
import { EXECUTE_REFS_RETRY_MS, TrackerPollerService } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { FakeGithub, FAKE_REPO, type FakeIssue } from '../helpers/github';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { gitRepoWithBranches, item, makeProject, makeRegistry } from '../helpers/store';
import type { ClaimRecord } from '../../shared/types';

/**
 * The dispatch lift (task-46, Step 8) and the orchestrate lift (task-47, phase
 * 4a): `plan`, `dispatch` AND `orchestrate` all reach a tracker project.
 *
 * Task-45 made all three one line — `deriveAction` answered `null` for every
 * tracker item, so there was no dispatch and no orchestrate. Phase 3 split
 * them: a tracker item gained the next steps a files item has, and a tracker
 * PROJECT kept a refusal of its own. Phase 4a removed that refusal too, and
 * what replaced it is `resolveIds` learning the tracker vocabulary — three
 * accepted spellings, one emitted, none of them carrying a `#` into the
 * prompt. This suite drives all of it through the real routes, with a files
 * project in the same registry so every case can show the two answering
 * identically where they should.
 *
 * Two fakes, and they are deliberately separate: `GithubClient` gets the
 * in-memory GitHub (`helpers/github.ts`), and the global `fetch` gets the
 * dashboard — `AgentsService` calls the dashboard through global `fetch`, and
 * one stub answering both would make "which of the two did this call go to" a
 * question the suite could not ask.
 */

const GITHUB_MARKER = JSON.stringify({ kind: 'github', repo: FAKE_REPO });
const TOKEN = 'ghp_task46DispatchSentinel';
const GROOMED_BUG = item('bug-2', 'a known bug', '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfix it\n');

const dirs: string[] = [];
const env = { ...process.env };
const realFetch = global.fetch;

let app: INestApplication;
let gh: FakeGithub;
let filesPath: string;
let trackerPath: string;
/** Every URL the DASHBOARD stub was asked for — a spawn in here is a session
 *  that would have started for real. */
let spawned: string[];
/** What the dashboard answers for one session's row — #227's stale probe is the one dispatch-route caller of it. `{}` is a row with no status. */
let sessionRow: Record<string, unknown>;
/** The body of the dashboard's 2xx to a spawn. One naming no session is an outcome nobody knows (#877). */
let spawnAnswer: Record<string, unknown>;

function project(name: string, marker?: string, items: Parameters<typeof makeProject>[1] = []): string {
  const root = makeProject(name, items, marker);
  dirs.push(root);
  return root;
}

/** The dashboard, on global `fetch`: health, the project map, and `/api/spawn`. */
function stubDashboard(): void {
  spawned = [];
  sessionRow = {};
  spawnAnswer = { sessionId: 'sess-1' };
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    spawned.push(url);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve(
          url.endsWith('/api/sessions/A/row')
            ? sessionRow
            : url.endsWith('/api/configs')
            ? {
                projects: [
                  { dirName: '-abs-alpha', name: 'alpha', path: filesPath, lastActiveMs: 1 },
                  { dirName: '-abs-gamma', name: 'gamma', path: trackerPath, lastActiveMs: 1 }
                ]
              }
            : url.endsWith('/api/spawn')
              ? spawnAnswer
              : { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' }
        )
    } as Response);
  }) as jest.Mock;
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

const bugPath = (): string => join(filesPath, 'backlog', 'bugs/open', 'bug-2-a-known-bug.md');

beforeEach(async () => {
  process.env.BM_AGENTS = 'on';
  process.env.BM_AGENTS_URL = 'http://dash.test:4173';
  process.env[GITHUB_TOKEN_ENV] = TOKEN;

  gh = new FakeGithub();
  gh.issue();
  filesPath = project('alpha', undefined, [{ leaf: 'bugs/open', filename: 'bug-2-a-known-bug.md', content: GROOMED_BUG }]);
  trackerPath = project('gamma', GITHUB_MARKER);
  stubDashboard();

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(
      makeRegistry([
        { name: 'alpha', path: filesPath },
        { name: 'gamma', path: trackerPath }
      ])
    )
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'dashboards');
  app.get(GithubSource).settleMs = 0;

  // Seed the cache the way a real sweep would, then stand the poller down: the
  // read path answers from the cache, and a background tick would make the
  // dashboard stub's call log non-deterministic.
  const poller = app.get(TrackerPollerService);
  await poller.tick();
  poller.disarm();
  spawned = [];
});

afterEach(async () => {
  await app.close();
  process.env = { ...env };
  global.fetch = realFetch;
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('plan', () => {
  it('resolves a tracker item by URN and derives its action', async () => {
    const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(res.body.action).toBe('execute');
    expect(res.body.project).toBe('gamma');
    expect(res.body.prompt).toContain('#31');
    expect(res.body.blocked).toBeUndefined();
  });

  /* The registry gate, on the tracker side of `find`: a URN naming a repo no
     registered project is connected to is a 404 and never reaches the cache —
     the same answer an unallowlisted path gets, and for the same reason. */
  it('answers 404 for a URN naming a repo nobody is connected to', async () => {
    await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: 'gh:other/y#31' }).expect(404);
  });

  it('still resolves a files item by path, exactly as before', async () => {
    const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: bugPath() }).expect(201);
    expect(res.body.action).toBe('execute');
    expect(res.body.project).toBe('alpha');
  });

  /**
   * The per-item in-progress block works for a tracker item for FREE, and this
   * case pins the half the SERVER is responsible for: the plan carries a
   * `started` and a `phase` read off the live claim, which is exactly what
   * `progressBlock` (`client/src/lib/item-progress.ts`) needs.
   *
   * The block is NOT asserted on the PLAN, which still offers the dispatch:
   * `plan.blocked` is `dispatchBlock ?? itemLadderBlock ?? runClaimBlock ?? syncOffBlock`, and
   * `progressBlock` is the client's own second of four per-item blocks. Task-46 built no server
   * refusal for a claimed item at all, to keep tracker and files symmetric;
   * #227 added one to `dispatch` for a TRACKER item alone (the `item claim`
   * describe below), because a tracker claim has a heartbeat the server can
   * age and a holder it can name, and a files stamp has neither.
   * `test/tracker/tracker-board.test.tsx` holds the rendered half.
   */
  it('carries the live claim-s started and phase, which is what the client-s block reads', async () => {
    gh.claim(record({ session: 'A', phase: 'groom' }), 31, 100);
    await app.get(TrackerPollerService).tick();

    const index = (await request(app.getHttpServer()).get('/api/items').expect(200)).body as { items: { id: string; started: string; phase: string }[] };
    const issue = index.items.find((i) => i.id === '#31');
    expect(issue?.started).not.toBe('');
    expect(issue?.phase).toBe('groom');

    // And the plan still offers the dispatch: the claim is the CLIENT's reason
    // to disable the control; the server's refusal is at dispatch time (#227).
    const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(res.body.action).toBe('execute');
  });
});

describe('dispatch', () => {
  it('spawns for a tracker item, naming the session after the issue', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', prompt: 'Use the backlog-execute skill on #31.', permissionMode: 'acceptEdits' })
      .expect(201);

    expect(res.body).toEqual({ sessionId: 'sess-1' });
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(true);
  });

  it('409s when the client disagrees with the derived action', async () => {
    await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'groom', prompt: 'x', permissionMode: 'acceptEdits' })
      .expect(409);
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);
  });

  /* An orchestrator claim IS a server-side refusal — `runClaimBlock` is read
     by `dispatch` itself — and it reaches a tracker item through exactly the
     same code as a files one. There are no runs for a tracker project until
     phase 4, so the project-wide `starting` half is what this can drive today;
     it is asserted because the lift is what first lets a tracker item reach
     that check at all. */
  it('409s when a run is starting for the project, and spawns nothing', async () => {
    await request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: filesPath }).expect(201);
    spawned = [];

    const res = await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: bugPath(), action: 'execute', prompt: 'x', permissionMode: 'acceptEdits' })
      .expect(409);
    expect(res.body.error).toMatch(/orchestrator run/i);
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);
  });
});

/**
 * #427: the execute-held rung reads branches and trees for a FILES item alone. A tracker issue's guard is its `in-review` label, and a person clears that
 * after a closed PR without being asked to delete a branch, so a leftover branch must not block the re-run. Both spellings of the name, so this goes red
 * whichever one a rung that forgot the source would read.
 */
describe('a tracker item with a leftover execute branch', () => {
  it('is not blocked in the plan', async () => {
    gitRepoWithBranches(trackerPath, ['execute/31', 'execute/#31']);
    const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(res.body.action).toBe('execute');
    expect(res.body.blocked).toBeUndefined();
  });
});

/**
 * The in-review guard (spec decision 9): an issue labelled `in-review` is blocked in the plan with a shared sentence and refused by `dispatch` with the same
 * uncoded 409 the run-claim refusal uses. Driven through the real label and the real mapper, because the flag only exists on a tracker item — a files project
 * has no way to carry it. The fake repo holds no PR referencing #31, so the sentence is the no-PR one (ixray #214); the last case adds an OPEN PR that says
 * `Fixes #31`, served through the issues list as the poller reads PRs, and the sentence goes back to naming it.
 */
describe('an item whose PR is in review', () => {
  beforeEach(async () => {
    gh.issues.get(31)!.labels.push({ name: 'in-review' });
    await app.get(TrackerPollerService).tick();
  });

  it('is blocked in the plan with the no-open-PR reason when no PR references it', async () => {
    const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(res.body.action).toBe('execute');
    expect(res.body.blocked).toBe('in review, but no open PR references this item');
  });

  it('409s dispatch with the no-open-PR reason when no PR references it, and spawns nothing', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', prompt: 'x', permissionMode: 'acceptEdits' })
      .expect(409);
    expect(res.body).toEqual({ error: 'in review, but no open PR references this item' });
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);
  });

  /* #995: origin read, and an execute claim naming its machine. `plan` and `dispatch` both map through `GithubSource.find`. */
  it('says in both answers that the branch is not on origin and which machine executed it', async () => {
    const reason = 'in review, but no open PR references this item — execute/31 is not on origin, last executed on linux';
    const now = new Date().toISOString();
    gh.executeRefs = [];
    gh.claim(record({ phase: 'execute', host: 'linux', released: { at: now, reason: 'stopped', by: 'A' } }));
    // The setup's sync was refused this read, which holds the next one off (#867), so this sync runs once that is over.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + EXECUTE_REFS_RETRY_MS);
    await app.get(TrackerPollerService).tick();
    clock.mockRestore();

    const plan = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(plan.body.blocked).toBe(reason);
    const res = await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', prompt: 'x', permissionMode: 'acceptEdits' })
      .expect(409);
    expect(res.body).toEqual({ error: reason });
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);
  });

  it('names the open PR once one that says Fixes #31 is listed', async () => {
    gh.issue({
      number: 370,
      title: 'fix the board',
      body: 'Fixes #31',
      labels: [],
      updated_at: '2026-09-03T10:00:00Z',
      pull_request: { url: `https://api.github.com/repos/${FAKE_REPO}/pulls/370`, merged_at: null }
    } as Partial<FakeIssue>);
    await app.get(TrackerPollerService).tick();

    const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(res.body.blocked).toBe('a PR is open for this item');
  });
});

/**
 * The plan-review guard (backlog-tick): an issue labelled `plan-review` carries a plan written unattended, and the plan answers it as `blocked` with the one
 * shared sentence while `dispatch` refuses it with the same uncoded 409. Driven through the real label and mapper. The in-review rung is checked first, so an
 * issue holding both says the PR reason — pinned here so the ladder's order cannot drift on one side only.
 */
describe('an item whose plan awaits review', () => {
  beforeEach(async () => {
    gh.issues.get(31)!.labels.push({ name: 'plan-review' });
    await app.get(TrackerPollerService).tick();
  });

  it('is blocked in the plan with the plan-review reason', async () => {
    const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(res.body.action).toBe('execute');
    expect(res.body.blocked).toBe('this plan awaits review');
  });

  it('409s dispatch with the plan-review reason, and spawns nothing', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', prompt: 'x', permissionMode: 'acceptEdits' })
      .expect(409);
    expect(res.body).toEqual({ error: 'this plan awaits review' });
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);
  });

  it('says the in-review reason when the issue carries both labels with no open PR — in-review first', async () => {
    gh.issues.get(31)!.labels.push({ name: 'in-review' });
    await app.get(TrackerPollerService).tick();

    const plan = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(plan.body.blocked).toBe('in review, but no open PR references this item');
    const res = await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', prompt: 'x', permissionMode: 'acceptEdits' })
      .expect(409);
    expect(res.body).toEqual({ error: 'in review, but no open PR references this item' });
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);
  });
});

/**
 * An item a run stopped for a person, driven through a real claim comment. `plan` and `dispatch` both look the item up through `find`, so these cases also
 * prove that lookup carries the hold: were it dropped there, the board would show a held item and a dispatch would still start it.
 */
describe('an item a run stopped for a person', () => {
  const SENTENCE = 'a run stopped this item for a person — clear the hold first';

  beforeEach(async () => {
    gh.claim(
      record({
        phase: 'execute',
        run: { runId: 'run-20261220-090000', startedAt: '2026-12-20T09:00:00.000Z', mergeMode: 'merge', questionMode: 'park', maxItems: null, base: 'main' },
        released: { at: '2026-12-20T09:05:00.000Z', reason: 'parked', by: 'A' }
      }),
      31,
      100
    );
    await app.get(TrackerPollerService).tick();
  });

  it('is blocked in the plan with the sentence', async () => {
    const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(res.body).toMatchObject({ action: 'execute', blocked: SENTENCE });
  });

  it('409s dispatch with the sentence, and spawns nothing', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', prompt: 'x', permissionMode: 'acceptEdits' })
      .expect(409);
    expect(res.body).toEqual({ error: SENTENCE });
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);
  });

  it('still dispatches a groom while the item is ungroomed', async () => {
    gh.issues.get(31)!.body = '## Symptom\n\nx\n';
    await app.get(TrackerPollerService).tick();
    await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'groom', prompt: 'x', permissionMode: 'acceptEdits' })
      .expect(201);
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(true);
  });
});

/**
 * The unvetted guard (#341): an issue filed by an outsider whose body no trusted groom has pinned, driven through the real association and mapper. The plan
 * answers `blocked` with the one shared sentence and `dispatch` refuses with the same uncoded 409. Read after in-review and before plan-review, so an issue
 * holding both of the latter two says the unvetted reason.
 */
describe('an item filed from outside the repo', () => {
  beforeEach(async () => {
    gh.issues.get(31)!.author_association = 'NONE';
    await app.get(TrackerPollerService).tick();
  });

  it('is blocked in the plan with the unvetted reason', async () => {
    const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(res.body.action).toBe('execute');
    expect(res.body.blocked).toBe('filed from outside the repo — groom it to vet the plan');
  });

  it('409s dispatch with the unvetted reason, and spawns nothing', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', prompt: 'x', permissionMode: 'acceptEdits' })
      .expect(409);
    expect(res.body).toEqual({ error: 'filed from outside the repo — groom it to vet the plan' });
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);
  });

  it('says the unvetted reason before the plan-review one when the issue carries both', async () => {
    gh.issues.get(31)!.labels.push({ name: 'plan-review' });
    await app.get(TrackerPollerService).tick();
    const plan = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
    expect(plan.body.blocked).toBe('filed from outside the repo — groom it to vet the plan');
    const res = await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', prompt: 'x', permissionMode: 'acceptEdits' })
      .expect(409);
    expect(res.body).toEqual({ error: 'filed from outside the repo — groom it to vet the plan' });
  });

  /* #1124: the groom is the one action that vets the body, so the guard must leave it alone while it still refuses every execute. */
  describe('with no fix yet', () => {
    beforeEach(async () => {
      gh.issues.get(31)!.body = '## Symptom\n\nx\n\n## Cause\n\nunknown\n\n## Fix\n\nunknown\n';
      await app.get(TrackerPollerService).tick();
    });
    const send = (action: 'groom' | 'execute'): request.Test =>
      request(app.getHttpServer())
        .post('/api/agents/dispatch')
        .send({ itemPath: `gh:${FAKE_REPO}#31`, action, prompt: 'x', permissionMode: 'acceptEdits' });

    it('offers the groom in the plan, unblocked', async () => {
      const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: `gh:${FAKE_REPO}#31` }).expect(201);
      expect(res.body.action).toBe('groom');
      expect(res.body.blocked ?? null).toBeNull();
    });

    it('dispatches the groom, once', async () => {
      await send('groom').expect(201);
      expect(spawned.filter((u) => u.endsWith('/api/spawn'))).toHaveLength(1);
    });

    it('409s an execute, and spawns nothing', async () => {
      await send('execute').expect(409);
      expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);
    });
  });
});

/**
 * #227 — the item-claim block, re-checked by `dispatch` for a tracker item the way `runClaimBlock` is. A live claim, a run's claim and a claim held by a
 * session the board itself dispatched all refuse; a STALE hand claim proceeds — the spawned session's `start` retires it — unless this machine can show
 * the holder is still running.
 */
describe('dispatch over an item claim', () => {
  const HOST = 'laptop';
  const STALE = (): string => new Date(Date.now() - 16 * 60_000).toISOString();
  const send = (): request.Test =>
    request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send({ itemPath: `gh:${FAKE_REPO}#31`, action: 'execute', prompt: 'Use the backlog-execute skill on #31.', permissionMode: 'acceptEdits' });
  const spawnedAny = (): boolean => spawned.some((u) => u.endsWith('/api/spawn'));
  async function claim(over: Partial<ClaimRecord>): Promise<void> {
    gh.claim(record(over), 31, 100);
    await app.get(TrackerPollerService).tick();
    app.get(TrackerPollerService).disarm();
    spawned = [];
  }

  beforeEach(() => {
    process.env.BM_MACHINE_NAME = HOST;
  });

  it('spawns over a stale hand claim taken on another machine', async () => {
    await claim({ host: 'another-machine', heartbeat: STALE() });
    await send().expect(201);
    expect(spawnedAny()).toBe(true);
    expect(spawned.some((u) => u.includes('/api/sessions'))).toBe(false);
  });

  it('spawns over a same-host stale claim the dashboard reports idle', async () => {
    sessionRow = { status: 'idle' };
    await claim({ host: HOST, heartbeat: STALE() });
    await send().expect(201);
    expect(spawnedAny()).toBe(true);
  });

  it('409s a same-host stale claim the dashboard reports working, and spawns nothing', async () => {
    sessionRow = { status: 'working' };
    await claim({ host: HOST, heartbeat: STALE() });
    const res = await send().expect(409);
    expect(res.body.error).toBe('session A is working on this machine — its heartbeat is late, not stopped; stop it before taking its claim');
    expect(spawnedAny()).toBe(false);
  });

  it('409s a live hand claim, and spawns nothing', async () => {
    await claim({ host: HOST });
    const res = await send().expect(409);
    expect(res.body.error).toBe('#31 is in progress — session A holds its claim');
    expect(spawnedAny()).toBe(false);
  });

  it('409s a claim a run holds, live or stale', async () => {
    await claim({
      heartbeat: STALE(),
      run: { runId: 'run-9', startedAt: '2026-09-24T10:00:00Z', mergeMode: 'merge', questionMode: 'decide', maxItems: null, base: 'main' }
    });
    const res = await send().expect(409);
    expect(res.body.error).toMatch(/run-9/);
    expect(spawnedAny()).toBe(false);
  });

  it('409s a stale claim held by a session the board dispatched', async () => {
    await send().expect(201);
    await claim({ session: 'sess-1', host: HOST, heartbeat: STALE() });
    const res = await send().expect(409);
    expect(res.body.error).toBe("the board's own session sess-1 holds this item — Stop & release it first");
    expect(spawnedAny()).toBe(false);
  });

  /* #877 — the floor is read from the cache, and the cache can be behind the issue: right after a boot the comments are not in it yet, so an issue that was
     claimed and released last week reads as never claimed. That old claim turning up on the next sweep is not the launch landing. */
  it('a launch nobody can vouch for holds the item past an older claim the cache had not seen, and until a claim of its own', async () => {
    spawnAnswer = { ok: true };
    await send().expect(502);
    spawnAnswer = { sessionId: 'sess-2' };

    const old = new Date(Date.now() - 3_600_000).toISOString();
    await claim({ session: 'last-week', at: old, heartbeat: old, released: { at: old, reason: 'done', by: 'last-week' } });
    expect((await send().expect(409)).body).toEqual({ error: '#31 is already starting' });
    expect(spawnedAny()).toBe(false);

    const now = new Date().toISOString();
    gh.claim(record({ session: 'sess-1', at: now, released: { at: now, reason: 'done', by: 'sess-1' } }), 31, 200);
    await app.get(TrackerPollerService).tick();
    app.get(TrackerPollerService).disarm();
    await send().expect(201);
  });
});

describe('orchestrate', () => {
  /* task-47 (phase 4a) removed task-46's `orchestrating a tracker project
     arrives in phase 4` refusal, and these are what stand in its place. The
     three cases below are O-L1 to O-L3 of the item's Test cases.

     The interesting property is the LAST assertion of the first case: no `#`
     anywhere in the composed prompt. `resolveTrackerIds` accepts all three
     spellings a caller can hold — `#31`, the URN, and the bare number — and
     emits one, because `orchestrate.mjs` reads its argv as tokens and
     SKILL.md substitutes those tokens into fenced shell commands where `#`
     opens a comment. That normalisation is the reason `.claude/rules/dispatch-watchdog.md`'s `isItemId`
     paragraph can still say a `#` never reaches a shell, now that the refusal
     which used to guarantee it is gone. */
  const promptOf = (): string => {
    const call = (global.fetch as jest.Mock).mock.calls.find(([url]) => String(url).endsWith('/api/spawn'));
    return JSON.parse(String((call?.[1] as RequestInit | undefined)?.body ?? '{}')).prompt as string;
  };

  it('starts a run for a tracker project, naming every id by bare number and no # anywhere', async () => {
    // #31 is the default issue (a `type:bug`); two more, one a task, so the
    // three accepted spellings each have a real open item behind them.
    gh.issue({ number: 32, labels: [{ name: 'type:task' }] });
    gh.issue({ number: 33, labels: [{ name: 'type:task' }] });
    await app.get(TrackerPollerService).tick();

    await request(app.getHttpServer())
      .post('/api/agents/orchestrate')
      .send({ project: trackerPath, ids: ['#31', `gh:${FAKE_REPO}#32`, '33'] })
      .expect(201);

    const prompt = promptOf();
    expect(prompt).toContain('/backlog-orchestrate 31 32 33');
    expect(prompt).not.toContain('#');
  });

  /* The two refusals, split the way the files path splits them: 409 when the
     request is well-formed and the PROJECT disagrees with it, 400 when it is
     not an id this project could ever name. */
  it('409s an id that is not an open bug or task, and 400s a malformed one', async () => {
    await request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: trackerPath, ids: ['#99'] }).expect(409);
    await request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: trackerPath, ids: ['#31; rm'] }).expect(400);
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);
  });

  /* Bug #270: the URN's `owner/repo` used to be read past — only the digits after its `#` were kept — so `gh:other/repo#31` started a run on THIS
     project's #31, an issue the caller never named. Refused like the file-id case, a 400 with `backlog.mjs`'s own sentence, because it is not an id this
     project could ever name; and compared case-insensitively, because GitHub treats `Futin/X` and `futin/x` as one repository. */
  it('400s a URN naming another repository, and accepts this one in any case', async () => {
    const foreign = await request(app.getHttpServer())
      .post('/api/agents/orchestrate')
      .send({ project: trackerPath, ids: ['gh:someone-else/elsewhere#31'] })
      .expect(400);
    expect(foreign.body.error).toBe(`gh:someone-else/elsewhere#31 names someone-else/elsewhere, but this project is connected to ${FAKE_REPO}`);
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(false);

    await request(app.getHttpServer())
      .post('/api/agents/orchestrate')
      .send({ project: trackerPath, ids: [`gh:${FAKE_REPO.toUpperCase()}#31`] })
      .expect(201);
    expect(promptOf()).toContain('/backlog-orchestrate 31');
  });

  /* Task 2 of the PR-mode plan: `pr` is accepted exactly where a tracker marker
     resolves to `github`, and the flag lands after any ids and before nothing
     else this request sets. */
  it("spawns a pr-mode run for a tracker project: the prompt ends `--merge-mode pr`", async () => {
    await request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: trackerPath, mergeMode: 'pr' }).expect(201);
    expect(promptOf()).toBe('/backlog-orchestrate --merge-mode pr');
  });

  it('puts the ids ahead of `--merge-mode pr`, because a flag ahead of them would swallow the first id', async () => {
    await request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: trackerPath, ids: ['#31'], mergeMode: 'pr' }).expect(201);
    expect(promptOf()).toBe('/backlog-orchestrate 31 --merge-mode pr');
  });

  it('keeps `--merge-mode pr` ahead of `--question-mode` in the composed prompt', async () => {
    await request(app.getHttpServer())
      .post('/api/agents/orchestrate')
      .send({ project: trackerPath, mergeMode: 'pr', questionMode: 'decide' })
      .expect(201);
    expect(promptOf()).toBe('/backlog-orchestrate --merge-mode pr --question-mode decide');
  });

  it('still starts a run for a files project', async () => {
    await request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: filesPath }).expect(201);
    expect(spawned.some((u) => u.endsWith('/api/spawn'))).toBe(true);
  });
});
