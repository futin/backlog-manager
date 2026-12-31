import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { item, makeProject, makeRegistry } from '../helpers/store';

const GROOMED_BUG = item('bug-2', 'a known bug', '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfix it\n');

let projectPath: string;

/**
 * The whole point of these cases is that NOTHING leaves this process, so the
 * stub records rather than answers usefully: an assertion of `[]` against this
 * array is the real subject, and a case that somehow got past the guard still
 * meets a plausible dashboard, so it fails on the fetch log rather than on a
 * rejected promise that could be mistaken for the guard working.
 */
function recordFetches(): string[] {
  const sent: string[] = [];
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    sent.push(url);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve(
          url.endsWith('/api/configs')
            ? { projects: [{ dirName: '-abs-alpha', name: 'alpha', path: projectPath, lastActiveMs: 1 }] }
            : url.endsWith('/api/spawn')
              ? { sessionId: 'sess-1' }
              : { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits' }
        )
    } as Response);
  }) as jest.Mock;
  return sent;
}

/**
 * Every route in this app was a read-only GET before dispatch existed, so
 * "loopback is the access control" covered it. It does not cover a POST that
 * spawns a Claude Code session: the developer's own browser sits inside the
 * loopback boundary, and Nest registers `express.urlencoded` on every app — so
 * a hidden cross-origin form, which needs no CORS preflight, would otherwise
 * reach /api/agents/dispatch and start a session carrying an attacker-written
 * prompt. See server/src/origin.guard.ts.
 */
describe('the agents POST guard', () => {
  let app: INestApplication;
  const env = { ...process.env };
  const realFetch = global.fetch;

  beforeEach(async () => {
    projectPath = makeProject('alpha', [{ leaf: 'bugs/open', filename: 'bug-2-a-known-bug.md', content: GROOMED_BUG }]);
    process.env.BM_AGENTS = 'on';
    process.env.BM_AGENTS_URL = 'http://dash.test:4173';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(makeRegistry([{ name: 'alpha', path: projectPath }]))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
    await readyStore(app, 'dashboards');
  });

  afterEach(async () => {
    await app.close();
    process.env = { ...env };
    global.fetch = realFetch;
  });

  const bugPath = (): string => join(projectPath, 'backlog', 'bugs/open', 'bug-2-a-known-bug.md');
  const body = (): Record<string, unknown> => ({
    itemPath: bugPath(),
    action: 'execute',
    prompt: 'Use the backlog-manager:backlog-execute skill on bug-2.',
    permissionMode: 'acceptEdits',
    remoteControl: true
  });
  // orchestrate's and resume's bodies have no itemPath/action at all — both
  // name a project, not an item (server/src/agents/agents.service.ts,
  // AgentOrchestrateRequest, and resume()'s own `{ project }` body) —
  // watchdog/config's body is a WatchdogConfig patch, not an item or a
  // project at all (AgentsController.watchdogConfig) — so the loop below
  // needs a route-aware body rather than body() itself, which stays exactly
  // as every pre-existing plan/dispatch call site here already uses it.
  //
  // task-46: the seven `/api/items/*` write routes joined the list, so the loop
  // is keyed by a FULL PATH rather than by a name under one prefix — the
  // guarded set now spans two controllers, and a list that could only express
  // one of them would be a list that stopped being the place the set lives.
  // Their bodies all name a `project` and an `id`; none of them is ever reached
  // here, because the guard refuses every case in this loop before a handler
  // runs.
  const bodyFor = (route: string): Record<string, unknown> => {
    // Every field any of the twelve needs, in one object: the routes validate
    // the BODY before they ask which project this is, so a body missing a field
    // would be refused for the wrong reason and the case below would pass on a
    // 400 that says nothing about the project gate.
    if (route.startsWith('/api/items/')) {
      return {
        project: projectPath,
        id: '#1',
        title: 't',
        section: 'bugs',
        body: 'x',
        status: 'done',
        phase: 'groom',
        session: 'A',
        commentId: 100,
        reason: 'stopped',
        ifUpdatedAt: '2026-09-18T10:00:00Z',
        queued: true,
        inReview: true,
        planReview: true,
        points: 5
      };
    }
    // The five `/api/dashboards` POSTs (multi-dashboard task 2) take bodies their controller would accept, so a 403 here is the guard's alone.
    if (route === '/api/dashboards/entries') {
      return { entry: { name: 'Pro', url: 'http://pro.test:4173', bmUrl: 'http://pro.test:4322', host: 'pro-mac' } };
    }
    if (route === '/api/dashboards/entries/delete') return { name: 'Pro' };
    if (route === '/api/dashboards/entries/enabled') return { name: 'Pro', enabled: false };
    if (route === '/api/dashboards/home') return { label: 'Max' };
    if (route === '/api/dashboards/settings') return { threshold: 70 };
    // The three PR writes (Plan B, task 4) take bodies their controller would accept, so a 403 here is the guard's alone; `futin/x` is registered nowhere
    // here, which only matters to a request the guard let through.
    if (route.startsWith('/api/prs/')) return { repo: 'futin/x', number: 7, method: 'squash', headSha: 'a'.repeat(40), enable: true };
    const verb = route.slice('/api/agents/'.length);
    // dispatch-jira (Jira phase 5) names a ticket and a repo, not an item: a body its controller would accept, so a 403 here is the guard's alone.
    if (verb === 'dispatch-jira') {
      return { key: 'PAY-1', repo: projectPath, action: 'execute', assign: false, transitionId: null, permissionMode: 'plan', remoteControl: false };
    }
    // dispatch-pr-resolve names a PR, not an item: a body its controller would accept, so a 403 here is the guard's alone.
    if (verb === 'dispatch-pr-resolve') return { repo: 'futin/x', number: 7 };
    // dispatch-resolve-parked names a run.
    if (verb === 'dispatch-resolve-parked') return { project: projectPath, runId: 'run-20261223-134153' };
    // dispatch-groom names a project and its items.
    if (verb === 'dispatch-groom') return { project: projectPath, ids: ['bug-1'], permissionMode: 'plan', remoteControl: false };
    // groom-stop, groom-dismiss and groom-finish name a group.
    if (verb === 'groom-stop' || verb === 'groom-dismiss' || verb === 'groom-finish') return { groupId: 'x' };
    // jira-stop, jira-link and jira-unlink name a ticket and one of its sessions.
    if (verb === 'jira-stop' || verb === 'jira-open-desktop' || verb === 'jira-link' || verb === 'jira-unlink') return { key: 'PAY-1', sessionId: 'sess-1' };
    return verb === 'orchestrate' || verb === 'resume' || verb === 'pause' || verb === 'stop' ? { project: projectPath } : verb === 'watchdog/config' ? { enabled: true } : body();
  };

  // This array, not a count in CLAUDE.md's prose, is where the guarded set actually lives. Every POST but `hub/`'s (which declares no action) carries
  // `SameOriginPostGuard`; a guarded one not listed here is pinned in its own route suite, so a new one goes into one or the other — the agents routes (`pause`
  // is task-17's, `stop` is bug-39's), the seven item-write routes task-46 added, `queue`, the eighth (the orchestrator:queued spec, §2), `abort`, the ninth
  // (#225) — the one item write that lives in `agents/`, because it calls the dashboard — `review`, the tenth (the execute pr-mode spec, decision 9),
  // `plan-review`, the eleventh (backlog-tick), `points`, the twelfth (story points), and `unhold`, the thirteenth (clearing a run's hold) — and the five
  // `/api/dashboards` settings POSTs (multi-dashboard task 2), which change which machine a launch may be sent to and so are as guarded as the launch itself.
  // `dispatch-jira` is Jira phase 5's Start, the second session-starting POST; `jira-stop` is its Stop, `jira-open-desktop` its desktop hand-over, and
  // `jira-link` / `jira-unlink` make and drop a link by hand. The four `/api/prs` POSTs are guarded per route beside their unguarded `GET /api/prs`: three
  // (Plan B, task 4) write to GitHub — merge, auto-merge, update-branch — and `/api/prs/refresh` (the PRs track redesign) only reads, but a cross-origin page
  // could still spend the token's rate limit on it, so it is guarded like the writes.
  const GUARDED = [
    '/api/agents/plan',
    '/api/agents/dispatch',
    '/api/agents/orchestrate',
    '/api/agents/resume',
    '/api/agents/watchdog/config',
    '/api/agents/pause',
    '/api/agents/stop',
    '/api/agents/dispatch-jira',
    '/api/agents/dispatch-pr-resolve',
    '/api/agents/dispatch-resolve-parked',
    '/api/agents/dispatch-groom',
    '/api/agents/groom-stop',
    '/api/agents/groom-dismiss',
    '/api/agents/groom-finish',
    '/api/agents/jira-stop',
    '/api/agents/jira-open-desktop',
    '/api/agents/jira-link',
    '/api/agents/jira-unlink',
    '/api/items/create',
    '/api/items/state',
    '/api/items/claim',
    '/api/items/release',
    '/api/items/heartbeat',
    '/api/items/body',
    '/api/items/comment',
    '/api/items/queue',
    '/api/items/abort',
    '/api/items/review',
    '/api/items/plan-review',
    '/api/items/points',
    '/api/items/unhold',
    '/api/dashboards/entries',
    '/api/dashboards/entries/delete',
    '/api/dashboards/entries/enabled',
    '/api/dashboards/home',
    '/api/dashboards/settings',
    '/api/prs/merge',
    '/api/prs/auto-merge',
    '/api/prs/update-branch',
    '/api/prs/refresh'
  ];

  for (const route of GUARDED) {
    /* The exact shape of a cross-origin form auto-submit: the one content type
       that needs no preflight, carrying a body Nest's unconditional urlencoded
       parser is happy to parse. */
    it('403s a urlencoded POST to ' + route + ' without any outbound call', async () => {
      const sent = recordFetches();
      const res = await request(app.getHttpServer())
        .post(route)
        .type('form')
        .send({ itemPath: bugPath(), action: 'execute', prompt: 'do something else entirely' })
        .expect(403);
      expect(res.body.error).toMatch(/application\/json/);
      expect(sent).toEqual([]);
    });

    it('403s a cross-origin JSON POST to ' + route + ' without any outbound call', async () => {
      const sent = recordFetches();
      const res = await request(app.getHttpServer())
        .post(route)
        .set('origin', 'http://evil.example')
        .send(bodyFor(route))
        .expect(403);
      expect(res.body.error).toMatch(/cross-origin/);
      expect(sent).toEqual([]);
    });

    /* A sandboxed iframe, a data: document and a redirected form all send this
       one. No same-origin request ever does, which is why the origin half of
       the guard exists at all: the content-type check alone lets it through. */
    it('403s an Origin: null POST to ' + route, async () => {
      const sent = recordFetches();
      await request(app.getHttpServer())
        .post(route)
        .set('origin', 'null')
        .send(bodyFor(route))
        .expect(403);
      expect(sent).toEqual([]);
    });
  }

  /* The CLI's exact shape: a JSON POST with no `Origin` at all, which the guard
     allows on purpose (see `origin.guard.ts`). Asserted for each of the ten
     write routes rather than only for `plan`, because `backlog.mjs` in API mode
     is that caller for all ten and a guard tightened to require an origin
     would break every skill while adding nothing a browser cannot forge.

     Each gets past the GUARD and is then refused by the route's own project
     gate — `alpha` is a files project — which is a 400, never a 403. The
     assertion is on that distinction: 403 would mean the guard fired. */
  for (const route of GUARDED.filter((r) => r.startsWith('/api/items/'))) {
    it('lets a JSON POST with no origin at all reach ' + route + ' — the CLI is that caller', async () => {
      const sent = recordFetches();
      const res = await request(app.getHttpServer()).post(route).send(bodyFor(route)).expect(400);
      expect(res.body.error).toMatch(/files/);
      expect(sent).toEqual([]);
    });
  }

  it('still spawns for a same-origin JSON POST', async () => {
    const sent = recordFetches();
    // Host and Origin set together, and to the same thing: the guard compares
    // one against the other, so a hardcoded origin alone would only ever
    // exercise the mismatch branch.
    const res = await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .set('host', 'localhost:4322')
      .set('origin', 'http://localhost:4322')
      .send(body())
      .expect(201);
    expect(res.body).toEqual({ sessionId: 'sess-1' });
    expect(sent.some((u) => u.endsWith('/api/spawn'))).toBe(true);
  });

  /* The dev path, which is the one most likely to be broken by a careless
     origin check: vite.settings.ts sets no changeOrigin, so a request proxied
     through :5177 arrives with BOTH headers naming the Vite port. */
  it('still spawns through the Vite proxy, where Host is the client port', async () => {
    const sent = recordFetches();
    await request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .set('host', 'localhost:5177')
      .set('origin', 'http://localhost:5177')
      .send(body())
      .expect(201);
    expect(sent.some((u) => u.endsWith('/api/spawn'))).toBe(true);
  });

  it('still plans for a JSON POST with no origin header at all — curl, and every other suite here', async () => {
    recordFetches();
    const res = await request(app.getHttpServer()).post('/api/agents/plan').send({ itemPath: bugPath() }).expect(201);
    expect(res.body.action).toBe('execute');
  });

  /* A charset parameter is ordinary — some clients always send one — and must
     not read as a different media type. */
  it('accepts application/json with a charset parameter', async () => {
    recordFetches();
    await request(app.getHttpServer())
      .post('/api/agents/plan')
      .set('content-type', 'application/json; charset=utf-8')
      .send(JSON.stringify({ itemPath: bugPath() }))
      .expect(201);
  });

  /* The read-only route is deliberately outside the guard: every other GET in
     this app is open by the same posture, and a status probe starts nothing. */
  it('leaves GET /api/agents/status open', async () => {
    recordFetches();
    await request(app.getHttpServer()).get('/api/agents/status').set('origin', 'http://evil.example').expect(200);
  });
});
