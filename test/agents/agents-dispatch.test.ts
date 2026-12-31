import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { ACCOUNT_A, ACCOUNT_B, overlayDashboard, PICKED_B } from '../helpers/accounts';
import { listenLoopback } from '../helpers/app';
import { readyStore, withMongoDown } from '../helpers/mongo';
import { gitRepoWithBranches, item, makeProject, makeRegistry, writeRunFile } from '../helpers/store';
import { waitUntil } from '../helpers/wait-until';
import rawFixture from '../fixtures/orchestrator-run.json';
import homeSpawnFixture from '../fixtures/dispatch-home-spawn.json';
import { DispatchRecordsService } from '../../server/src/items/dispatch-records.service';
import { StartingRunsService } from '../../server/src/orchestrator/starting-runs.service';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import type { BacklogItem, OrchestratorRun, ReviewConfig, RunStage } from '../../shared/types';
import { COMMIT_RULE, DEFAULT_MODEL, DEFAULT_REVIEW_CONFIG, REVIEW_FLAG, finishClause } from '../../shared/agent';
import { composePrompt } from '../../server/src/agents/prompt.util';

// Same cast every suite reading this fixture makes: it is plain JSON, so TS
// widens its string fields to `string` rather than the literal unions
// (`RunStage` above all) the run-claim cases below turn on.
const runFixture = rawFixture as OrchestratorRun;

const GROOMED_BUG = item('bug-2', 'a known bug', '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfix it\n');
const RAW_BUG = item('bug-1', 'a fresh bug', '## Symptom\n\nx\n\n## Cause\n\nunknown\n\n## Fix\n\nunknown\n');
const OOS = item('oos-1', 'declined', '## Why not\n\nno\n');
/* "No next step at all" is a DONE item now that a rejection has one (capture).
   Its own fixture because nothing else in this store is `status: done`. */
const DONE_BUG = item('bug-9', 'a fixed bug', '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfixed\n');

let projectPath: string;

interface Sent {
  url: string;
  init?: RequestInit;
}

/* The two shapes a rejected `fetch` actually arrives as, measured on Node 22
   while grooming bug-26 — a connection failure is a `TypeError` whose own
   message is the useless literal `fetch failed`, with the detail only in
   `.cause`; the `AbortSignal.timeout` path is a `DOMException` that names no
   budget. Duplicated into each of the three spawn suites, exactly as the
   stubs they feed already are. */
const CONN_REFUSED = Object.assign(new TypeError('fetch failed'), {
  cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:4173' }
});
const SPAWN_TIMED_OUT = new DOMException('The operation was aborted due to timeout', 'TimeoutError');

/**
 * Records every outbound call and answers the three the service makes.
 *
 * `reject` is the one mode this stub could not express before bug-26: the
 * spawn fetch *rejecting* while health and /api/configs still resolve.
 * Every 502 case in this suite before it rejected `/api/health` too, which
 * `dispatchBlock` answers long before `spawn()` is ever reached — so the
 * one path where a rejection escapes `spawn()` itself had no case at all,
 * which is exactly how the unmapped 500 shipped.
 */
function stubDashboard(spawn: { ok?: boolean; status?: number; body?: unknown; reject?: unknown } = {}) {
  const sent: Sent[] = [];
  const ok = spawn.ok ?? true;
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, init });
    if (url.endsWith('/api/spawn')) {
      if ('reject' in spawn) return Promise.reject(spawn.reject);
      return Promise.resolve({
        ok,
        status: spawn.status ?? (ok ? 200 : 429),
        json: () => Promise.resolve(spawn.body ?? { sessionId: 'sess-1' })
      } as Response);
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve(
          url.endsWith('/api/configs')
            ? { projects: [{ dirName: '-abs-alpha', name: 'alpha', path: projectPath, lastActiveMs: 1 }] }
            : { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits' }
        )
    } as Response);
  }) as jest.Mock;
  return sent;
}

describe('POST /api/agents/dispatch', () => {
  let app: INestApplication;
  let tmpRoot: string;
  let orchHome: string;
  const env = { ...process.env };
  // Captured once so every case — including the ones that replace
  // global.fetch outright rather than calling stubDashboard() — hands the
  // real implementation back afterwards. Without this, a ninth case that
  // forgets to stub inherits whatever the previous case's mock left behind
  // instead of failing loudly on a real network call.
  const realFetch = global.fetch;

  beforeEach(async () => {
    projectPath = makeProject('alpha', [
      { leaf: 'bugs/open', filename: 'bug-1-a-fresh-bug.md', content: RAW_BUG },
      { leaf: 'bugs/open', filename: 'bug-2-a-known-bug.md', content: GROOMED_BUG },
      { leaf: 'bugs/done', filename: 'bug-9-a-fixed-bug.md', content: DONE_BUG },
      { leaf: 'out-of-scope', filename: 'oos-1-declined.md', content: OOS }
    ]);

    // A fresh, empty BM_ORCH_HOME per case — the same guard
    // orchestrator-start.test.ts states at length: dispatch() now consults
    // the orchestrator's run files, and without this the suite would read
    // the developer's real ~/.backlog-manager/orchestrator/ and pass or fail
    // on whatever run happens to be live on their machine. Deliberately not
    // created (only its parent is): a project with no run yet has no
    // directory at all, and that must read as "no run", not fail.
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-dispatch-'));
    orchHome = join(tmpRoot, 'orchestrator');
    process.env.BM_ORCH_HOME = orchHome;

    process.env.BM_AGENTS = 'on';
    process.env.BM_AGENTS_URL = 'http://dash.test:4173';
    process.env.BM_AGENTS_TOKEN = 's3cret';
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
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  /* Written through `writeRunFile` (test/helpers/store.ts), the one copy of orchestrate.mjs's runFilePath() layout. `bug-2` is the id every dispatch
     case below acts on, so the queue holds exactly that one entry at whatever stage the case is about. */
  function writeRun(stage: RunStage, over: Partial<OrchestratorRun> = {}): void {
    const run: OrchestratorRun = {
      ...runFixture,
      project: projectPath,
      updatedAt: new Date().toISOString(),
      queue: [{ ...runFixture.queue[0], id: 'bug-2', stage }],
      ...over
    };
    writeRunFile(orchHome, run.project, run);
  }

  const bugPath = (name: string) => join(projectPath, 'backlog', 'bugs/open', name);
  const post = (body: unknown) =>
    request(app.getHttpServer())
      .post('/api/agents/dispatch')
      .send(body as object);

  const good = {
    itemPath: '',
    action: 'execute' as const,
    prompt: 'Use the backlog-manager:backlog-execute skill on bug-2.',
    permissionMode: 'acceptEdits' as const,
    remoteControl: true
  };

  it('spawns with the dashboard dirName, the bearer token, and a labelled name', async () => {
    const sent = stubDashboard();
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(201);
    expect(res.body).toEqual({ sessionId: 'sess-1' });

    const spawn = sent.find((s) => s.url.endsWith('/api/spawn'));
    expect(spawn).toBeDefined();
    expect((spawn?.init?.headers as Record<string, string>).authorization).toBe('Bearer s3cret');
    const body = JSON.parse(String(spawn?.init?.body));
    expect(body.project).toBe('-abs-alpha');
    expect(body.name).toBe('execute bug-2 a known bug');
    expect(body.permissionMode).toBe('acceptEdits');
    expect(body.remoteControl).toBe(true);
    // The client's prompt, byte for byte, then the finish clause — not a `toContain` on some phrase both the sent prompt and a server-recomposed one
    // would satisfy. Editing the prompt in the launch sheet is the whole point of the sheet, and only an equality assertion can tell "forwards what was
    // sent" from "recomposes and silently discards the edit". With no `finish` the clause is the in-place `COMMIT_RULE`, the old client's default.
    expect(body.prompt).toBe(good.prompt + ' ' + COMMIT_RULE);
    // A path must never be sent — dirName membership is the dashboard's own
    // contract and this is the assertion that keeps us inside it.
    expect(JSON.stringify(body)).not.toContain(projectPath);
  });

  /**
   * Multi-dashboard Review Focus 1 — the home-only setup (no `dashboards.json`, no `machine` field) must send the dashboard the spawn body it sent before the
   * feature, BYTE for byte. `fixtures/dispatch-home-spawn.json` was captured from a run of the unchanged code (the commit before task 5), so these compare
   * against what the old code actually put on the wire rather than against a re-statement of it a refactor could drift along with. `machine: 'home'` is
   * the same launch spelled out, and must be the same bytes too. The settings file is pointed at a path that does not exist, so the developer's own
   * `~/.backlog-manager/settings/dashboards.json` cannot leak into the case.
   */
  describe('home dispatch is byte-identical to before multi-dashboard', () => {
    const recorded = homeSpawnFixture as { default: string; picked: string };
    const cases = [
      ['default', {}],
      ['picked', { model: 'sonnet', effort: 'high' }]
    ] as const;

    beforeEach(() => {
      process.env.BM_DASHBOARDS_FILE = join(tmpRoot, 'settings', 'dashboards.json');
    });

    for (const [key, extra] of cases) {
      for (const machine of [undefined, 'home']) {
        it(`${key} pick, machine ${machine ?? 'absent'}: the exact recorded /api/spawn body, to home's dashboard, recorded as machine home`, async () => {
          const sent = stubDashboard();
          const body = { ...good, itemPath: bugPath('bug-2-a-known-bug.md'), ...extra, ...(machine === undefined ? {} : { machine }) };
          await post(body).expect(201, { sessionId: 'sess-1' });
          const spawns = sent.filter((s) => s.url.endsWith('/api/spawn'));
          expect(spawns.map((s) => s.url)).toEqual(['http://dash.test:4173/api/spawn']);
          expect((spawns[0].init?.headers as Record<string, string>).authorization).toBe('Bearer s3cret');
          expect(spawns[0].init?.body).toBe(recorded[key]);
          expect(app.get(DispatchRecordsService).get('sess-1')?.machine).toBe('home');
        });
      }
    }
  });

  it('refuses to execute an ungroomed bug and names the step it does have', async () => {
    stubDashboard();
    const res = await post({ ...good, itemPath: bugPath('bug-1-a-fresh-bug.md') }).expect(409);
    expect(res.body.error).toContain('groom');
  });

  it('clamps a mode above the ceiling instead of forwarding it', async () => {
    const sent = stubDashboard();
    await post({
      ...good,
      itemPath: bugPath('bug-2-a-known-bug.md'),
      permissionMode: 'bypassPermissions'
    }).expect(201);
    const body = JSON.parse(String(sent.find((s) => s.url.endsWith('/api/spawn'))?.init?.body));
    expect(body.permissionMode).toBe('acceptEdits');
  });

  it('404s an unregistered path without spawning', async () => {
    const sent = stubDashboard();
    await post({ ...good, itemPath: '/etc/passwd' }).expect(404, { error: 'not found' });
    expect(sent.some((s) => s.url.endsWith('/api/spawn'))).toBe(false);
  });

  it('404s an item file of a project whose source marker is unsupported, without spawning (#1118)', async () => {
    const sent = stubDashboard();
    writeFileSync(join(projectPath, 'backlog', 'source.json'), '{"kind":"gitlab"}');
    await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(404);
    expect(sent.some((s) => s.url.endsWith('/api/spawn'))).toBe(false);
  });

  it('400s an empty prompt', async () => {
    stubDashboard();
    await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md'), prompt: '   ' }).expect(400, { error: 'prompt is required' });
  });

  it('passes the dashboard error through verbatim', async () => {
    stubDashboard({ ok: false, status: 429, body: { error: 'too many launches in flight' } });
    await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(429, { error: 'too many launches in flight' });
  });

  // A dashboard 401 means THIS server's BM_AGENTS_TOKEN is wrong. launch() passes it through like any other 4xx (agents.service.ts), and only a status
  // outside 400-499 collapses to 502 — both halves pinned, so a change to either mapping is a deliberate one.
  it('passes a dashboard 401 through as 401 with its sentence', async () => {
    stubDashboard({ ok: false, status: 401, body: { error: 'unauthorized' } });
    await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(401, { error: 'unauthorized' });
  });

  it('collapses a dashboard 500 to 502, keeping its sentence', async () => {
    stubDashboard({ ok: false, status: 500, body: { error: 'boom' } });
    await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(502, { error: 'boom' });
  });

  it('refuses when the dashboard has remote answers off, without spawning', async () => {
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
              : { ok: true, remoteAnswer: false, spawnAvailable: true, spawnMaxPermission: 'auto' }
          )
      } as Response);
    }) as jest.Mock;
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(409);
    expect(res.body.error).toMatch(/remote answers/);
    expect(sent.some((u) => u.endsWith('/api/spawn'))).toBe(false);
  });

  it('502s when the dashboard is unreachable', async () => {
    global.fetch = jest.fn(() => Promise.reject(new Error('ECONNREFUSED'))) as jest.Mock;
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(502);
    expect(res.body.error).toContain('unreachable');
  });

  /* The case above rejects EVERY fetch, so `dispatchBlock` refuses on the
     health probe and `spawn()` is never entered. These two let health and
     /api/configs through and fail only the spawn call itself — the path
     that answered a bare `{ statusCode: 500, message: 'Internal server
     error' }` before bug-26, which the client degrades to
     `request failed (500)`. `statusCode` being absent is what actually pins
     "not the Nest default shape": a status assertion alone would pass just
     as well against a filter that only relabelled the number. */
  it('502s with the connection detail when the spawn fetch is refused', async () => {
    stubDashboard({ reject: CONN_REFUSED });
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(502);
    expect(res.body.error).toContain('ECONNREFUSED');
    expect(res.body.statusCode).toBeUndefined();
  });

  it('502s naming the timeout budget when the spawn fetch times out', async () => {
    stubDashboard({ reject: SPAWN_TIMED_OUT });
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(502);
    expect(res.body.error).toContain('10000');
    expect(res.body.error).toMatch(/timed out/);
    // The DOMException's own wording names neither the call nor its budget,
    // so relaying it verbatim would be the same silence in a 502 costume.
    expect(res.body.error).not.toContain('The operation was aborted');
    expect(res.body.statusCode).toBeUndefined();
  });

  it('400s a prompt over the cap', async () => {
    stubDashboard();
    const res = await post({
      ...good,
      itemPath: bugPath('bug-2-a-known-bug.md'),
      prompt: 'x'.repeat(9_000)
    }).expect(400, { error: 'prompt is too long' });
    expect(res.body.error).toBe('prompt is too long');
  });

  it('treats a stringy "true" as off, not on, for remoteControl', async () => {
    const sent = stubDashboard();
    await post({
      ...good,
      itemPath: bugPath('bug-2-a-known-bug.md'),
      remoteControl: 'true'
    }).expect(201);
    const body = JSON.parse(String(sent.find((s) => s.url.endsWith('/api/spawn'))?.init?.body));
    expect(body.remoteControl).toBe(false);
  });

  it('409s "dispatch is off" without spawning, when BM_AGENTS is off', async () => {
    const sent = stubDashboard();
    process.env.BM_AGENTS = 'off';
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(409);
    expect(res.body.error).toContain('dispatch is off');
    expect(sent.some((s) => s.url.endsWith('/api/spawn'))).toBe(false);
  });

  it('409s an item with no next step at all — a DONE one', async () => {
    // Not the out-of-scope file this case used to name: a rejection has a next
    // step now (capture), and only history has none.
    stubDashboard();
    const res = await post({
      ...good,
      itemPath: join(projectPath, 'backlog', 'bugs/done', 'bug-9-a-fixed-bug.md')
    }).expect(409);
    expect(res.body.error).toBe('nothing to dispatch for this item');
  });

  /* The one end-to-end proof that `scan.util.ts` reads `plan-review:` from a files item's frontmatter and the dispatch re-check refuses it. Written into the
     store at case time: the scan is per request, so no fixture has to carry the line for every other case. */
  it('409s a files item whose frontmatter says plan-review: true, and spawns nothing', async () => {
    const sent = stubDashboard();
    writeFileSync(
      bugPath('bug-3-plan-awaits.md'),
      item('bug-3', 'plan awaits', '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfix it\n', 'plan-review: true\n')
    );
    const res = await post({ ...good, itemPath: bugPath('bug-3-plan-awaits.md') }).expect(409);
    expect(res.body).toEqual({ error: 'this plan awaits review' });
    expect(sent.some((s) => s.url.endsWith('/api/spawn'))).toBe(false);
  });

  /* #427: the re-check that actually stops a second execution of a files item — `plan` above only draws the refusal. Uncoded, like its neighbours. */
  it('409s a files item an execute/<id> branch holds, with no code, and spawns nothing', async () => {
    const sent = stubDashboard();
    gitRepoWithBranches(projectPath, ['execute/bug-2']);
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(409);
    expect(res.body).toEqual({ error: 'an execute branch or worktree already holds this item' });
    expect(sent.some((s) => s.url.endsWith('/api/spawn'))).toBe(false);
  });

  it('409s a files item only a .worktrees/execute-<id> directory holds, and spawns nothing', async () => {
    const sent = stubDashboard();
    gitRepoWithBranches(projectPath, []);
    mkdirSync(join(projectPath, '.worktrees', 'execute-bug-2'), { recursive: true });
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(409);
    expect(res.body).toEqual({ error: 'an execute branch or worktree already holds this item' });
    expect(sent.some((s) => s.url.endsWith('/api/spawn'))).toBe(false);
  });

  it("spawns a capture for an out-of-scope item — the rejection's way back", async () => {
    const sent = stubDashboard();
    await post({
      ...good,
      itemPath: join(projectPath, 'backlog', 'out-of-scope', 'oos-1-declined.md'),
      action: 'capture',
      prompt: 'Use the backlog-manager:backlog-capture skill on oos-1, citing from: oos-1.'
    }).expect(201);

    const spawn = sent.find((s) => s.url.endsWith('/api/spawn'));
    expect(spawn).toBeDefined();
    expect(JSON.parse(String(spawn?.init?.body)).prompt).toContain('backlog-manager:backlog-capture');
  });

  /* #877 — two launches of one item. Everything `dispatch()` checks is a record somebody writes later — a run, a claim, a remote's starting entry — so two
     clicks that both cleared the checks both spawned. Every spawn is parked here until the case answers it, so the second click lands inside the first one's
     window rather than wherever the event loop put it. */
  describe('two launches at once (#877)', () => {
    function holdSpawns() {
      const sent = stubDashboard();
      const answering = global.fetch;
      const answers: ((ok: boolean) => void)[] = [];
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await answering(input, init);
        if (!String(input).endsWith('/api/spawn')) return response;
        const ok = await new Promise<boolean>((resolve) => answers.push(resolve));
        return ok ? response : ({ ok: false, status: 429, json: () => Promise.resolve({ error: 'too many launches in flight' }) } as Response);
      }) as jest.Mock;
      return { answers, spawns: () => sent.filter((s) => s.url.endsWith('/api/spawn')).length };
    }
    const executeBug2 = () => post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') });
    const groomBug1 = () => post({ ...good, itemPath: bugPath('bug-1-a-fresh-bug.md'), action: 'groom', prompt: 'Groom bug-1.' });
    const captureOos1 = () =>
      post({ ...good, itemPath: join(projectPath, 'backlog', 'out-of-scope', 'oos-1-declined.md'), action: 'capture', prompt: 'Capture from oos-1.' });

    it('two simultaneous dispatches of one item: one spawn, and the other a 409', async () => {
      const dash = holdSpawns();
      const both = [executeBug2(), executeBug2()].map((r) => r.then((res) => res));
      // The refused one answers while the other's spawn is still parked, so this settles without anybody answering the dashboard.
      const refused = await Promise.race(both);
      expect({ status: refused.status, body: refused.body }).toEqual({ status: 409, body: { error: 'bug-2 is already starting' } });
      await waitUntil(() => dash.answers.length === 1);
      dash.answers[0](true);
      expect((await Promise.all(both)).map((r) => r.status).sort()).toEqual([201, 409]);
      expect(dash.spawns()).toBe(1);
    });

    it('two different items: two spawns', async () => {
      const dash = holdSpawns();
      const both = [executeBug2(), groomBug1()].map((r) => r.then((res) => res));
      await waitUntil(() => dash.answers.length === 2);
      dash.answers.forEach((answer) => answer(true));
      expect((await Promise.all(both)).map((r) => r.status)).toEqual([201, 201]);
    });

    it('a dispatch the dashboard refused can be sent again at once', async () => {
      const dash = holdSpawns();
      const first = executeBug2().then((res) => res);
      await waitUntil(() => dash.answers.length === 1);
      dash.answers[0](false);
      expect((await first).status).toBe(429);

      const second = executeBug2().then((res) => res);
      await waitUntil(() => dash.answers.length === 2);
      dash.answers[1](true);
      expect((await second).status).toBe(201);
    });

    // The action is derived, so one item cannot be groomed and captured at the same moment through the API: what stands in for "a launch of this item is in
    // flight" is another capture, which a reservation taken for captures would refuse just the same.
    it('a capture neither takes nor meets the reservation: a second one during the first goes out', async () => {
      const dash = holdSpawns();
      const both = [captureOos1(), captureOos1()].map((r) => r.then((res) => res));
      await waitUntil(() => dash.answers.length === 2);
      dash.answers.forEach((answer) => answer(true));
      expect((await Promise.all(both)).map((r) => r.status)).toEqual([201, 201]);
    });

    it('a capture is not refused while a groom of the same item is starting', async () => {
      const dash = holdSpawns();
      const groom = groomBug1().then((res) => res);
      await waitUntil(() => dash.answers.length === 1);
      // Rejected while the groom's session boots: the id moves to out-of-scope, and its next step is now a capture.
      mkdirSync(join(projectPath, 'backlog', 'out-of-scope'), { recursive: true });
      renameSync(bugPath('bug-1-a-fresh-bug.md'), join(projectPath, 'backlog', 'out-of-scope', 'bug-1-a-fresh-bug.md'));
      const capture = post({
        ...good,
        itemPath: join(projectPath, 'backlog', 'out-of-scope', 'bug-1-a-fresh-bug.md'),
        action: 'capture',
        prompt: 'Capture from bug-1.'
      }).then((res) => res);
      await waitUntil(() => dash.answers.length === 2);
      dash.answers.forEach((answer) => answer(true));
      expect((await Promise.all([groom, capture])).map((r) => r.status)).toEqual([201, 201]);
    });

    /* A files item carries no claim, so nothing but age could end a reservation kept past an unknown outcome — and the groom that did start would leave its
       own item refused for a quarter of an hour. What the file says IS the sign: once the groom has written the cause and the fix, the next step is an
       execute, which the launch being waited for could never have been. */
    it('a groom whose spawn timed out holds the item until the file shows the groom landed', async () => {
      stubDashboard({ reject: SPAWN_TIMED_OUT });
      await groomBug1().expect(502);
      stubDashboard();
      expect((await groomBug1().expect(409)).body).toEqual({ error: 'bug-1 is already starting' });
      writeFileSync(
        bugPath('bug-1-a-fresh-bug.md'),
        item('bug-1', 'a fresh bug', '## Symptom\n\nx\n\n## Cause\n\nan off-by-one\n\n## Fix\n\ncount from zero\n')
      );
      await post({ ...good, itemPath: bugPath('bug-1-a-fresh-bug.md'), prompt: 'Execute bug-1.' }).expect(201);
    });
  });

  it("refuses a groom request when the item's actual next step is capture", async () => {
    // The derive-never-accept rule, exercised on the new action: the client
    // said groom, the file says the item is rejected, and the file wins.
    stubDashboard();
    const res = await post({
      ...good,
      itemPath: join(projectPath, 'backlog', 'out-of-scope', 'oos-1-declined.md'),
      action: 'groom'
    }).expect(409);
    expect(res.body.error).toContain('capture');
  });

  it('400s an action outside the vocabulary, naming all three', async () => {
    stubDashboard();
    const res = await post({
      ...good,
      itemPath: bugPath('bug-2-a-known-bug.md'),
      action: 'archive'
    }).expect(400);
    expect(res.body.error).toBe('action must be groom, execute or capture');
  });

  it("refuses a groom request when the item's actual next step is execute", async () => {
    stubDashboard();
    const res = await post({
      ...good,
      itemPath: bugPath('bug-2-a-known-bug.md'),
      action: 'groom'
    }).expect(409);
    expect(res.body.error).toContain('execute');
  });
  it('forwards a picked model and effort to the dashboard', async () => {
    const sent = stubDashboard();
    await post({
      ...good,
      itemPath: bugPath('bug-2-a-known-bug.md'),
      model: 'sonnet',
      effort: 'high'
    }).expect(201);
    const body = JSON.parse(String(sent.find((s) => s.url.endsWith('/api/spawn'))?.init?.body));
    expect(body.model).toBe('sonnet');
    expect(body.effort).toBe('high');
  });

  /* Absent, not null and not '': the dashboard only omits `--model`/`--effort`
     from its argv when the field is missing or unrecognised, and a key present
     with a falsy value is the shape most likely to be "fixed" later into
     something it forwards. Asserting on the serialised body — the bytes that
     actually leave — rather than on the parsed object, because
     `{ model: undefined }` parses to a missing key too and would hide a
     regression that started sending `"model": null`. */
  it('sends the default model and no effort key when the sheet left both on default', async () => {
    const sent = stubDashboard();
    await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(201);
    const raw = String(sent.find((s) => s.url.endsWith('/api/spawn'))?.init?.body);
    expect(JSON.parse(raw).model).toBe(DEFAULT_MODEL);
    expect(raw).not.toContain('effort');
  });

  /* Fail soft, matching the dashboard's own rule for these two fields: a name
     this build has never heard of costs the flag, not the launch — and the
     model then falls to DEFAULT_MODEL rather than to whatever the host CLI
     defaults to. */
  it('drops an unrecognised model or effort instead of refusing the launch', async () => {
    const sent = stubDashboard();
    await post({
      ...good,
      itemPath: bugPath('bug-2-a-known-bug.md'),
      model: 'gpt',
      effort: 'ludicrous'
    }).expect(201);
    const body = JSON.parse(String(sent.find((s) => s.url.endsWith('/api/spawn'))?.init?.body));
    expect(body.model).toBe(DEFAULT_MODEL);
    expect(body.effort).toBeUndefined();
  });

  /*
   * The run-claim block, and the layer that actually holds: the launch sheet
   * fetches its plan once on mount, so a sheet left open while a run claims
   * the item still shows an enabled launch button, and only the server sees
   * the run as it is at click time. Same reasoning as the orchestrate lock's
   * own re-check.
   */
  it('refuses to dispatch an item a fresh run is working, naming the stage', async () => {
    const sent = stubDashboard();
    writeRun('reviewing');
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(409);
    expect(res.body.error).toContain('reviewing');
    // Nothing was spawned — the refusal is not merely reported after the fact.
    expect(sent.some((c) => c.url.endsWith('/api/spawn'))).toBe(false);
  });

  /* `RUN_IN_PROGRESS_CODE` means "a run for this project is alive right now"
     (see its own doc comment for the incident that rule exists to prevent).
     This refusal is a different fact — a run has CLAIMED this item — and
     nothing needs to tell it apart from dispatch's other 409s
     programmatically, so it carries no code. Asserted, because a `code` added
     here later is exactly the drift that comment forbids. */
  it('sends no machine-readable code on the run-claim refusal', async () => {
    stubDashboard();
    writeRun('reviewing');
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(409);
    expect(res.body.code).toBeUndefined();
  });

  /* The run is FINISHED with this item, and a human picking it up by hand is
     the intended next move — the whole reason the block reads a stage list
     rather than "is this id in a queue". */
  it('dispatches an item the run has already merged', async () => {
    stubDashboard();
    writeRun('merged');
    await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(201);
  });

  /* Staleness, the other half of that filter. `updatedAt` is pushed well past
     RUN_STALE_MS rather than merely old-ish, so this case cannot start passing
     for the wrong reason if that threshold is ever raised. */
  it('dispatches an item held only by a stale run', async () => {
    stubDashboard();
    writeRun('reviewing', { updatedAt: '2020-01-01T00:00:00.000Z' });
    await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(201);
  });

  /* bug-21 — the starting window, the same block one window earlier. There is
     no run file at all here: the entry that refuses this dispatch is
     `StartingRunsService`'s in-memory record of the orchestrate POST above,
     which is the ONLY way to create one (nothing writes it to disk, by
     design). `POST /api/agents/dispatch` is the layer that actually stops a
     double execution, so it is the one that matters most of the four gates
     this fix feeds — a client-side hide alone leaves the API's own promise
     unkept for any caller that is not this board. */
  it('refuses to dispatch an item whose project has a run starting, with no run file at all', async () => {
    const sent = stubDashboard();
    await request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: projectPath }).expect(201);

    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(409);
    expect(res.body.error).toBe('an orchestrator run is starting for this project');
    // Uncoded, like every other dispatch 409: RUN_IN_PROGRESS_CODE means "a
    // run for this project is alive right now", and a run CLAIMING this item
    // is a different fact that nothing needs to tell apart by machine.
    expect(res.body.code).toBeUndefined();
    // One spawn — the orchestrate one. The dispatch was refused before its
    // own, which is the difference between a block and an after-the-fact
    // report.
    expect(sent.filter((c) => c.url.endsWith('/api/spawn'))).toHaveLength(1);
  });

  /* Ruling 1 in e2e form: the block is project-wide, so it covers even an
     item no launch selected — which is the whole point, since the server
     cannot know what the run will queue until `buildGatedQueue` decides
     inside the spawned session minutes later. */
  it('refuses a second item in the same starting project', async () => {
    stubDashboard();
    await request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: projectPath }).expect(201);

    const res = await post({
      ...good,
      action: 'groom',
      itemPath: bugPath('bug-1-a-fresh-bug.md'),
      prompt: 'Use the backlog-manager:backlog-groom skill on bug-1.'
    }).expect(409);
    expect(res.body.error).toBe('an orchestrator run is starting for this project');
  });

  /* The window before that one. An orchestrate takes its reservation before its spawn goes out and becomes a `starting` entry only once the spawn has answered,
     up to ten seconds later: a card launched in between read nothing at all and was worked twice. The reservation is taken here by hand, because what is under
     test is a dispatch that meets one, not how an orchestrate takes it. */
  describe('a project an orchestrate has reserved', () => {
    const starting = () => app.get(StartingRunsService, { strict: false });
    const spawns = (sent: Sent[]) => sent.filter((c) => c.url.endsWith('/api/spawn')).length;

    it('409s with the starting sentence while the project is reserved and not yet marked, and spawns nothing', async () => {
      const sent = stubDashboard();
      starting().reserve(projectPath);

      const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(409);

      expect(res.body).toEqual({ error: 'an orchestrator run is starting for this project' });
      expect(spawns(sent)).toBe(0);
      starting().unreserve(projectPath);
      await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(201);
    });

    it.each([
      ['the reservation', () => starting().reserve(projectPath), 'an orchestrator run is starting for this project'],
      ['a run file claiming the item', () => writeRun('dispatched'), 'an orchestrator run is working this item (dispatched)']
    ])('409s when %s lands while the sync setting is being read, after the first look found nothing', async (_label, land, sentence) => {
      const sent = stubDashboard();
      const poller = app.get(TrackerPollerService, { strict: false });
      const read = jest.spyOn(poller, 'syncOffBlock').mockImplementation(async () => {
        land();
        return null;
      });

      const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(409);

      expect(read).toHaveBeenCalled();
      expect(res.body).toEqual({ error: sentence });
      expect(spawns(sent)).toBe(0);
    });

    it('still spawns a capture: it files a new item and works on nothing the run could hold', async () => {
      const sent = stubDashboard();
      starting().reserve(projectPath);
      await post({
        ...good,
        itemPath: join(projectPath, 'backlog', 'out-of-scope', 'oos-1-declined.md'),
        action: 'capture',
        prompt: 'Capture from oos-1.'
      }).expect(201);
      expect(spawns(sent)).toBe(1);
    });

    it("is not blocked by another project's reservation", async () => {
      const sent = stubDashboard();
      starting().reserve(`${projectPath}-other`);
      await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(201);
      expect(spawns(sent)).toBe(1);
    });
  });

  /* Precedence. `dispatchBlock` runs first, so an item that is BOTH claimed by
     a run and in a project the dashboard cannot see reports the dashboard —
     the more fundamental block, and the one the reader has to fix first. */
  it('reports the dashboard block, not the run claim, when both apply', async () => {
    global.fetch = jest.fn((input: RequestInfo | URL) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            String(input).endsWith('/api/configs')
              ? { projects: [] }
              : { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits' }
          )
      } as Response)
    ) as jest.Mock;
    writeRun('reviewing');
    const res = await post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md') }).expect(409);
    expect(res.body.error).toContain('does not list');
    expect(res.body.error).not.toContain('reviewing');
  });

  /* ---- the execute finish: `finish`/`base` fields, the --finish/--base token refusal, and the appended clause ----
     The suite's project is a plain directory, so every `finish: 'pr'` case first turns it into a repo with one commit (trunk `main` unless named). */
  describe('finish and base', () => {
    function makeRepo(trunk = 'main', extraBranches: string[] = []): void {
      execFileSync('git', ['-C', projectPath, 'init', '-q', '-b', trunk]);
      execFileSync('git', ['-C', projectPath, 'add', '-A']);
      execFileSync('git', ['-C', projectPath, '-c', 'user.email=t@e.st', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'fixture']);
      for (const b of extraBranches) execFileSync('git', ['-C', projectPath, 'branch', b]);
    }
    const spawned = (sent: Sent[]) => sent.find((s) => s.url.endsWith('/api/spawn'));
    const spawnedPrompt = (sent: Sent[]) => JSON.parse(String(spawned(sent)?.init?.body)).prompt as string;
    const exec = (over: Record<string, unknown> = {}) => post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md'), ...over });
    /** The token refusal, byte for byte (the plan's Global Constraints). */
    const TOKEN_REFUSAL =
      "the finish mode, base, auto-merge and fix are set by the sheet's pickers — remove --finish, --base, --auto-merge, --fix and --low-risk-auto-merge from the prompt";
    const GROOM_PROMPT = 'Use the backlog-manager:backlog-groom skill on bug-1.';
    /** A groom twin of `exec`: bug-1 is the ungroomed bug, so its derived action is groom. */
    const groom = (over: Record<string, unknown> = {}) =>
      post({ ...good, action: 'groom', itemPath: bugPath('bug-1-a-fresh-bug.md'), prompt: GROOM_PROMPT, ...over });

    it('no finish: the spawned prompt ends with COMMIT_RULE', async () => {
      const sent = stubDashboard();
      await exec().expect(201);
      expect(spawnedPrompt(sent)).toBe(good.prompt + ' ' + COMMIT_RULE);
    });

    it("an old client's body that already ends with COMMIT_RULE gets it appended again — doubled, harmless, never a 400", async () => {
      const sent = stubDashboard();
      await exec({ prompt: good.prompt + ' ' + COMMIT_RULE }).expect(201);
      expect(spawnedPrompt(sent)).toBe(good.prompt + ' ' + COMMIT_RULE + ' ' + COMMIT_RULE);
    });

    it('finish in-place: ends with COMMIT_RULE and carries no --finish', async () => {
      const sent = stubDashboard();
      await exec({ finish: 'in-place' }).expect(201);
      const p = spawnedPrompt(sent);
      expect(p.endsWith(COMMIT_RULE)).toBe(true);
      expect(p).not.toContain('--finish');
    });

    it('finish pr, base main in a repo whose main exists: ends with finishClause(pr, main)', async () => {
      makeRepo('main');
      const sent = stubDashboard();
      await exec({ finish: 'pr', base: 'main' }).expect(201);
      expect(spawnedPrompt(sent)).toBe(good.prompt + ' ' + finishClause('execute', 'pr', 'main'));
    });

    it('finish pr, base develop with a real local develop: ends with finishClause(pr, develop)', async () => {
      makeRepo('main', ['develop']);
      const sent = stubDashboard();
      await exec({ finish: 'pr', base: 'develop' }).expect(201);
      expect(spawnedPrompt(sent)).toBe(good.prompt + ' ' + finishClause('execute', 'pr', 'develop'));
    });

    it('400s a finish outside the vocabulary (rule 1)', async () => {
      const sent = stubDashboard();
      await exec({ finish: 'merge' }).expect(400, { error: 'finish must be in-place or pr' });
      expect(spawned(sent)).toBeUndefined();
    });

    it('groom finish pr + base main: the prompt ends with finishClause(groom, pr, main) and carries no COMMIT_RULE', async () => {
      makeRepo('main');
      const sent = stubDashboard();
      await groom({ finish: 'pr', base: 'main' }).expect(201);
      expect(spawnedPrompt(sent)).toBe(GROOM_PROMPT + ' ' + finishClause('groom', 'pr', 'main'));
      expect(spawnedPrompt(sent)).not.toContain(COMMIT_RULE);
    });

    it("in-place groom: the spawned prompt equals today's composePrompt bytes, with and without an explicit finish", async () => {
      const sent = stubDashboard();
      const untouched = GROOM_PROMPT + ' ' + COMMIT_RULE;
      await groom().expect(201);
      await groom({ finish: 'in-place' }).expect(201);
      const prompts = sent.filter((s) => s.url.endsWith('/api/spawn')).map((s) => JSON.parse(String(s.init?.body)).prompt);
      expect(prompts).toEqual([untouched, untouched]);
    });

    it('old-tab groom body ending in COMMIT_RULE: exactly one clause, whichever finish', async () => {
      makeRepo('main');
      const sent = stubDashboard();
      const body = GROOM_PROMPT + ' ' + COMMIT_RULE;
      await groom({ prompt: body }).expect(201);
      expect(spawnedPrompt(sent).split(COMMIT_RULE)).toHaveLength(2);
      const sent2 = stubDashboard();
      await groom({ prompt: body, finish: 'pr', base: 'main' }).expect(201);
      const p = spawnedPrompt(sent2);
      expect(p).not.toContain(COMMIT_RULE);
      expect(p.endsWith(finishClause('groom', 'pr', 'main'))).toBe(true);
    });

    it('groom pr with autoMerge and fix ends with the groom flag sentence', async () => {
      makeRepo('main');
      const sent = stubDashboard();
      await groom({ finish: 'pr', base: 'main', autoMerge: true, fix: true }).expect(201);
      expect(spawnedPrompt(sent)).toBe(GROOM_PROMPT + ' ' + finishClause('groom', 'pr', 'main', { autoMerge: true, fix: true }));
      expect(spawnedPrompt(sent)).toContain('--auto-merge --fix');
    });

    it('execute pr with autoMerge ends with the execute auto-merge sentence', async () => {
      makeRepo('main');
      const sent = stubDashboard();
      await exec({ finish: 'pr', base: 'main', autoMerge: true }).expect(201);
      expect(spawnedPrompt(sent)).toBe(good.prompt + ' ' + finishClause('execute', 'pr', 'main', { autoMerge: true }));
    });

    it('execute pr with lowRiskAutoMerge ends with the low-risk sentence; with autoMerge and fix too, today\'s auto-merge-and-fix sentence; absent, the plain pr one', async () => {
      makeRepo('main');
      const sent = stubDashboard();
      await exec({ finish: 'pr', base: 'main', lowRiskAutoMerge: true }).expect(201);
      expect(spawnedPrompt(sent)).toBe(good.prompt + ' ' + finishClause('execute', 'pr', 'main', { lowRiskAutoMerge: true }));
      expect(spawnedPrompt(sent)).toContain('--low-risk-auto-merge');
      const sent2 = stubDashboard();
      await exec({ finish: 'pr', base: 'main', lowRiskAutoMerge: true, autoMerge: true, fix: true }).expect(201);
      expect(spawnedPrompt(sent2)).toBe(good.prompt + ' ' + finishClause('execute', 'pr', 'main', { autoMerge: true, fix: true }));
      expect(spawnedPrompt(sent2)).not.toContain('--low-risk-auto-merge');
      const sent3 = stubDashboard();
      await exec({ finish: 'pr', base: 'main' }).expect(201);
      expect(spawnedPrompt(sent3)).toBe(good.prompt + ' ' + finishClause('execute', 'pr', 'main'));
    });

    it('400s a non-boolean lowRiskAutoMerge, then true on a groom (only to execute), then true beside a non-pr finish (only to finish pr)', async () => {
      makeRepo('main');
      const sent = stubDashboard();
      await exec({ lowRiskAutoMerge: 'yes' }).expect(400, { error: 'lowRiskAutoMerge must be a boolean' });
      await groom({ finish: 'pr', base: 'main', lowRiskAutoMerge: true }).expect(400, { error: 'lowRiskAutoMerge applies only to execute' });
      await groom({ lowRiskAutoMerge: true }).expect(400, { error: 'lowRiskAutoMerge applies only to execute' });
      await exec({ finish: 'in-place', lowRiskAutoMerge: true }).expect(400, { error: 'lowRiskAutoMerge applies only to finish pr' });
      await exec({ lowRiskAutoMerge: true }).expect(400, { error: 'lowRiskAutoMerge applies only to finish pr' });
      expect(spawned(sent)).toBeUndefined();
    });

    it('accepts lowRiskAutoMerge false on a groom and under in-place: an untouched toggle', async () => {
      const sent = stubDashboard();
      await groom({ lowRiskAutoMerge: false }).expect(201);
      expect(spawnedPrompt(sent)).toBe(GROOM_PROMPT + ' ' + COMMIT_RULE);
      const sent2 = stubDashboard();
      await exec({ finish: 'in-place', lowRiskAutoMerge: false }).expect(201);
      expect(spawnedPrompt(sent2)).toBe(good.prompt + ' ' + COMMIT_RULE);
    });

    it('400s a typed --low-risk-auto-merge in an execute prompt with the five-flag refusal', async () => {
      const sent = stubDashboard();
      await exec({ prompt: 'Use the skill on bug-2 with --low-risk-auto-merge.' }).expect(400, { error: TOKEN_REFUSAL });
      expect(spawned(sent)).toBeUndefined();
    });

    it('400s a finish on a capture item (rule 2)', async () => {
      const sent = stubDashboard();
      await post({
        ...good,
        action: 'capture',
        itemPath: join(projectPath, 'backlog', 'out-of-scope', 'oos-1-declined.md'),
        prompt: 'Use the backlog-manager:backlog-capture skill on oos-1.',
        finish: 'pr',
        base: 'main'
      }).expect(400, { error: 'finish applies only to execute or groom' });
      expect(spawned(sent)).toBeUndefined();
    });

    it('400s autoMerge or fix beside a finish other than pr (rule 6), fix before rule 7, and a lone fix beside pr (rule 7)', async () => {
      makeRepo('main');
      const sent = stubDashboard();
      const only = { error: 'autoMerge and fix apply only to finish pr' };
      await exec({ finish: 'in-place', autoMerge: true }).expect(400, only);
      await exec({ fix: true }).expect(400, only);
      await groom({ autoMerge: true }).expect(400, only);
      await exec({ finish: 'pr', base: 'main', fix: true }).expect(400, { error: 'fix requires autoMerge' });
      expect(spawned(sent)).toBeUndefined();
    });

    it('400s a non-boolean autoMerge or fix (rule 4)', async () => {
      const sent = stubDashboard();
      await exec({ autoMerge: 'yes' }).expect(400, { error: 'autoMerge must be a boolean' });
      await exec({ fix: 1 }).expect(400, { error: 'fix must be a boolean' });
      expect(spawned(sent)).toBeUndefined();
    });

    it('accepts autoMerge false and fix false under in-place: an untouched toggle', async () => {
      const sent = stubDashboard();
      await exec({ finish: 'in-place', autoMerge: false, fix: false }).expect(201);
      expect(spawnedPrompt(sent)).toBe(good.prompt + ' ' + COMMIT_RULE);
    });

    it('400s a base beside finish in-place, and beside no finish (rule 5)', async () => {
      const sent = stubDashboard();
      await exec({ finish: 'in-place', base: 'main' }).expect(400, { error: 'base applies only to finish pr' });
      await exec({ base: 'main' }).expect(400, { error: 'base applies only to finish pr' });
      expect(spawned(sent)).toBeUndefined();
    });

    it('400s finish pr with no base (rule 5)', async () => {
      const sent = stubDashboard();
      await exec({ finish: 'pr' }).expect(400, { error: 'base is required with finish pr' });
      expect(spawned(sent)).toBeUndefined();
    });

    it.each([
      ['a trailing --finish pr', 'Use the skill on bug-2. --finish pr'],
      ['a leading --base=develop', '--base=develop Use the skill on bug-2.'],
      ['--finish alone', '--finish'],
      ['--base in the middle', 'Use the skill --base develop on bug-2.'],
      ['a backticked token', 'Use the skill on bug-2, then `--finish pr`.'],
      ['a double-quoted token', 'Use the skill on bug-2 with "--finish pr".'],
      ['a parenthesised token', 'Use the skill on bug-2 (--base develop).']
    ])('400s an execute body with %s (rule 8), whatever the pick', async (_name, prompt) => {
      const sent = stubDashboard();
      await exec({ prompt }).expect(400, { error: TOKEN_REFUSAL });
      await exec({ prompt, finish: 'in-place' }).expect(400, { error: TOKEN_REFUSAL });
      expect(spawned(sent)).toBeUndefined();
    });

    it('does not refuse words that merely contain the tokens: --finished, --base-ref, base64', async () => {
      const sent = stubDashboard();
      await exec({ prompt: 'Use the skill on bug-2; the --finished flag, a --base-ref name and a base64 blob stay.' }).expect(201);
      expect(spawned(sent)).toBeDefined();
    });

    it.each([
      ['--auto-merge', 'Use the skill on bug-2 with --auto-merge.'],
      ['--fix', 'Use the skill on bug-2, then `--fix`.']
    ])('400s an execute body typing %s', async (_name, prompt) => {
      const sent = stubDashboard();
      await exec({ prompt }).expect(400, { error: TOKEN_REFUSAL });
      expect(spawned(sent)).toBeUndefined();
    });

    it.each([
      ['--finish', 'Use the skill on bug-1; --finish pr.'],
      ['--auto-merge', 'Use the skill on bug-1 (--auto-merge).'],
      ['--base', 'Use the skill on bug-1. Mention --base x.']
    ])('400s a groom body typing %s', async (_name, prompt) => {
      const sent = stubDashboard();
      await groom({ prompt }).expect(400, { error: TOKEN_REFUSAL });
      expect(spawned(sent)).toBeUndefined();
    });

    it('a capture body is not checked: a typed --fix is a 201 and goes out unchanged', async () => {
      const sent = stubDashboard();
      const prompt = 'Use the backlog-manager:backlog-capture skill on oos-1, mentioning --fix.';
      await post({ ...good, action: 'capture', itemPath: join(projectPath, 'backlog', 'out-of-scope', 'oos-1-declined.md'), prompt }).expect(201);
      expect(spawnedPrompt(sent)).toBe(prompt);
    });

    it('the untouched groom plan for an item titled "Add --fix and --auto-merge flags" dispatches 201', async () => {
      const file = 'bug-4-flagged.md';
      writeFileSync(
        join(projectPath, 'backlog', 'bugs/open', file),
        item('bug-4', 'Add --fix and --auto-merge flags', '## Symptom\n\nx\n\n## Cause\n\nunknown\n\n## Fix\n\nunknown\n')
      );
      const prompt = composePrompt({ id: 'bug-4', title: 'Add --fix and --auto-merge flags', section: 'bugs', groomed: false } as BacklogItem, 'groom');
      const sent = stubDashboard();
      await groom({ itemPath: bugPath(file), prompt }).expect(201);
      expect(spawnedPrompt(sent).match(/--fix|--auto-merge/g)).toBeNull();
    });

    /* A title spelling `--base x` must not break the board's own untouched default: composePrompt defuses the token inside the quoted title, so rule 8 sees
       only a typed one. The spawned prompt then carries exactly one `--base`, the clause's. */
    describe('an item whose title spells --base', () => {
      const titled = () => {
        const file = 'bug-3-flagged.md';
        const body = '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfix it\n';
        writeFileSync(join(projectPath, 'backlog', 'bugs/open', file), item('bug-3', 'On a --base run the branch -d refuses', body));
        const itemPath = bugPath(file);
        const prompt = composePrompt(
          { id: 'bug-3', title: 'On a --base run the branch -d refuses', section: 'bugs', groomed: true } as BacklogItem,
          'execute'
        );
        return { itemPath, prompt };
      };

      it('finish pr: 201, and the spawned prompt contains exactly one --base (the clause\'s)', async () => {
        makeRepo('main');
        const { itemPath, prompt } = titled();
        const sent = stubDashboard();
        await exec({ itemPath, prompt, finish: 'pr', base: 'main' }).expect(201);
        const p = spawnedPrompt(sent);
        expect(p.match(/--base/g)).toHaveLength(1);
        expect(p.endsWith(finishClause('execute', 'pr', 'main'))).toBe(true);
      });

      it('finish in-place: 201', async () => {
        const { itemPath, prompt } = titled();
        stubDashboard();
        await exec({ itemPath, prompt, finish: 'in-place' }).expect(201);
      });
    });

    it('proves main too: a master-trunk repo gets a 400, not a PR into a branch that is not there', async () => {
      makeRepo('master');
      const sent = stubDashboard();
      await exec({ finish: 'pr', base: 'main' }).expect(400, { error: 'base must be an existing local branch — "main" is not a branch in this project' });
      expect(spawned(sent)).toBeUndefined();
    });

    it('400s a base that is no local branch', async () => {
      makeRepo('main');
      const sent = stubDashboard();
      await exec({ finish: 'pr', base: 'nope' }).expect(400, { error: 'base must be an existing local branch — "nope" is not a branch in this project' });
      expect(spawned(sent)).toBeUndefined();
    });
  });
  /* ---- the reviewer override (`review`): validated by the server, turned into `--review-*` flags it appends itself ----
     Orchestrate appends them to the composed trigger after every other flag; an execute carries them inside its PR finish clause's backticks. Every case goes
     through the HTTP route, so the controller's field-by-field rebuild is part of what is tested: a `review` it failed to forward would reach the service as
     absent and every flag assertion here would fail. */
  describe('reviewer override', () => {
    function makeRepo(extraBranches: string[] = []): void {
      execFileSync('git', ['-C', projectPath, 'init', '-q', '-b', 'main']);
      execFileSync('git', ['-C', projectPath, 'add', '-A']);
      execFileSync('git', ['-C', projectPath, '-c', 'user.email=t@e.st', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'fixture']);
      for (const b of extraBranches) execFileSync('git', ['-C', projectPath, 'branch', b]);
    }
    const spawned = (sent: Sent[]) => sent.find((s) => s.url.endsWith('/api/spawn'));
    const spawnedPrompt = (sent: Sent[]) => JSON.parse(String(spawned(sent)?.init?.body)).prompt as string;
    const exec = (over: Record<string, unknown> = {}) => post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md'), ...over });
    const orchestrate = (over: Record<string, unknown> = {}) =>
      request(app.getHttpServer())
        .post('/api/agents/orchestrate')
        .send({ project: projectPath, ...over });

    const SAME: ReviewConfig = { ...DEFAULT_REVIEW_CONFIG, mode: 'same', same: { model: 'fable', effort: 'high' } };
    const SAME_FLAGS = '--review-mode same --review-model fable --review-effort high';
    const SPLIT_FLAGS =
      '--review-mode split --review-big-model default --review-big-effort default --review-small-model sonnet --review-small-effort default ' +
      '--review-small-max-lines 300';
    const ONLY_PR = { error: 'the reviewer override applies only to an execute that finishes with a PR' };
    const REVIEW_REFUSAL = { error: "the reviewer is set by the sheet's Reviewer picker — remove --review- flags from the prompt" };

    describe('orchestrate', () => {
      it('appends the flags after --base: the prompt ends "--base develop <the review flags>"', async () => {
        makeRepo(['develop']);
        const sent = stubDashboard();
        await orchestrate({ base: 'develop', review: SAME }).expect(201);
        expect(spawnedPrompt(sent)).toBe(`/backlog-orchestrate --base develop ${SAME_FLAGS}`);
      });

      it('with ids and mergeMode branch the order is ids, --merge-mode branch, --base, then the review flags', async () => {
        makeRepo(['develop']);
        const sent = stubDashboard();
        await orchestrate({ ids: ['bug-2'], mergeMode: 'branch', base: 'develop', review: DEFAULT_REVIEW_CONFIG }).expect(201);
        expect(spawnedPrompt(sent)).toBe(`/backlog-orchestrate bug-2 --merge-mode branch --base develop ${SPLIT_FLAGS}`);
      });

      it('without review the prompt is byte-identical to the one composed before the override existed', async () => {
        makeRepo(['develop']);
        const sent = stubDashboard();
        await orchestrate({ base: 'develop' }).expect(201);
        expect(spawnedPrompt(sent)).toBe('/backlog-orchestrate --base develop');
      });

      it('400s an invalid review naming the member, and spawns nothing', async () => {
        const sent = stubDashboard();
        await orchestrate({ review: { ...DEFAULT_REVIEW_CONFIG, smallMaxLines: 0 } }).expect(400, {
          error: 'review: smallMaxLines is not a valid reviewer setting'
        });
        expect(spawned(sent)).toBeUndefined();
      });
    });

    describe('execute', () => {
      it('pr with autoMerge, fix and review: the flags sit inside the one pair of backticks, after --auto-merge --fix (forwarded by the controller)', async () => {
        makeRepo();
        const sent = stubDashboard();
        await exec({ finish: 'pr', base: 'main', autoMerge: true, fix: true, review: DEFAULT_REVIEW_CONFIG }).expect(201);
        const p = spawnedPrompt(sent);
        expect(p).toBe(good.prompt + ' ' + finishClause('execute', 'pr', 'main', { autoMerge: true, fix: true, review: DEFAULT_REVIEW_CONFIG }));
        expect(p).toContain('`--finish pr --base main --auto-merge --fix ' + SPLIT_FLAGS + '`');
        expect(p.match(/`/g)).toHaveLength(2);
      });

      it('400s review beside an in-place finish, and beside no finish', async () => {
        const sent = stubDashboard();
        await exec({ finish: 'in-place', review: SAME }).expect(400, ONLY_PR);
        await exec({ review: SAME }).expect(400, ONLY_PR);
        expect(spawned(sent)).toBeUndefined();
      });

      it.each([
        ['a string smallMaxLines', { ...DEFAULT_REVIEW_CONFIG, smallMaxLines: '300' }, 'smallMaxLines'],
        ['a small model off the list', { ...DEFAULT_REVIEW_CONFIG, small: { model: 'gpt', effort: null } }, 'small.model']
      ])('400s %s under finish pr, naming the member, and spawns nothing', async (_name, review, member) => {
        makeRepo();
        const sent = stubDashboard();
        await exec({ finish: 'pr', base: 'main', review }).expect(400, { error: `review: ${member} is not a valid reviewer setting` });
        expect(spawned(sent)).toBeUndefined();
      });

      it('400s an execute prompt that types a --review- flag, whatever the pick', async () => {
        makeRepo();
        const sent = stubDashboard();
        await exec({ prompt: 'Use the skill on bug-2 with --review-model opus.' }).expect(400, REVIEW_REFUSAL);
        await exec({ prompt: 'Use the skill on bug-2 (`--review-mode same`).', finish: 'pr', base: 'main' }).expect(400, REVIEW_REFUSAL);
        expect(spawned(sent)).toBeUndefined();
      });

      it('does not refuse --reviewed or --preview-x: no letter after --review-, or a longer word', async () => {
        const sent = stubDashboard();
        await exec({ prompt: 'Use the skill on bug-2; the --reviewed note and a --preview-x name stay.' }).expect(201);
        expect(spawned(sent)).toBeDefined();
      });

      it('an item titled "try --review-mode same": the untouched execute prompt is a 201 and carries the defused token, never --review-mode', async () => {
        const file = 'bug-5-review-titled.md';
        const title = 'try --review-mode same';
        writeFileSync(join(projectPath, 'backlog', 'bugs/open', file), item('bug-5', title, '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfix it\n'));
        const prompt = composePrompt({ id: 'bug-5', title, section: 'bugs', groomed: true } as BacklogItem, 'execute');
        const sent = stubDashboard();
        await exec({ itemPath: bugPath(file), prompt }).expect(201);
        const p = spawnedPrompt(sent);
        expect(p).toContain('try ‑‑review-mode same');
        expect(p).not.toContain('--review-mode');
        expect(REVIEW_FLAG.test(p)).toBe(false);
      });
    });

    it('400s review on a groom, even one finishing with a PR, and spawns nothing', async () => {
      makeRepo();
      const sent = stubDashboard();
      const groomBody = { ...good, action: 'groom', itemPath: bugPath('bug-1-a-fresh-bug.md'), prompt: 'Use the backlog-manager:backlog-groom skill on bug-1.' };
      await post({ ...groomBody, finish: 'pr', base: 'main', review: SAME }).expect(400, ONLY_PR);
      await post({ ...groomBody, review: SAME }).expect(400, ONLY_PR);
      expect(spawned(sent)).toBeUndefined();
    });

    it('400s a groom prompt that types a --review- flag', async () => {
      const sent = stubDashboard();
      await post({
        ...good,
        action: 'groom',
        itemPath: bugPath('bug-1-a-fresh-bug.md'),
        prompt: 'Use the backlog-manager:backlog-groom skill on bug-1 --review-effort max.'
      }).expect(400, REVIEW_REFUSAL);
      expect(spawned(sent)).toBeUndefined();
    });
  });

  describe('the picked Home account', () => {
    const launch = (over: Record<string, unknown> = {}) => post({ ...good, itemPath: bugPath('bug-2-a-known-bug.md'), ...over });
    const spawnBodies = (sent: Sent[]) => sent.filter((s) => s.url.endsWith('/api/spawn')).map((s) => JSON.parse(String(s.init?.body)) as Record<string, unknown>);

    it('sends no account key when nothing is picked', async () => {
      const sent = stubDashboard();
      await launch().expect(201);
      expect(spawnBodies(sent)).toHaveLength(1);
      expect(spawnBodies(sent)[0]).not.toHaveProperty('account');
    });

    it('carries the picked account, by its id and never its name', async () => {
      await readyStore(app, 'dashboards', PICKED_B);
      const sent = stubDashboard();
      await launch().expect(201, { sessionId: 'sess-1' });
      expect(spawnBodies(sent)).toEqual([expect.objectContaining({ account: ACCOUNT_B })]);
      expect(JSON.stringify(spawnBodies(sent))).not.toContain('Studio Secondary');
    });

    it('carries it on a launch into the desktop app too', async () => {
      await readyStore(app, 'dashboards', PICKED_B);
      const sent = stubDashboard({ body: { surface: 'desktop' } });
      overlayDashboard({ '/api/health': { body: { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits', desktopAvailable: true } } });
      await launch({ surface: 'desktop' }).expect(201, { surface: 'desktop' });
      expect(spawnBodies(sent)).toEqual([expect.objectContaining({ account: ACCOUNT_B, surface: 'desktop' })]);
    });

    it.each([
      'unknown account',
      'account is not signed in',
      'account folder holds another account',
      'account does not share its sessions',
      'launches cannot be recorded'
    ])('names the account when the dashboard refuses it with "%s", and never launches without it', async (error) => {
      await readyStore(app, 'dashboards', PICKED_B);
      const sent = stubDashboard({ ok: false, status: 409, body: { error } });
      await launch().expect(409, { error: `Studio Secondary: ${error}` });
      expect(spawnBodies(sent)).toHaveLength(1);
    });

    it('relays any other refusal verbatim', async () => {
      await readyStore(app, 'dashboards', PICKED_B);
      const sent = stubDashboard({ ok: false, status: 409, body: { error: 'too many launches in flight' } });
      await launch().expect(409, { error: 'too many launches in flight' });
      expect(spawnBodies(sent)).toHaveLength(1);
    });

    it('relays an account sentence verbatim for a launch that named no account', async () => {
      stubDashboard({ ok: false, status: 409, body: { error: 'account is not signed in' } });
      await launch().expect(409, { error: 'account is not signed in' });
    });

    // A second entry ON THIS MACHINE (its url is Home's): a home launch in every respect — Home's dashboard, Home's token, Home's finish modes and the
    // desktop app — with the entry's own account. Its dispatch record names `home`, so Stop finds the session wherever the entry has gone since.
    describe('on a second entry of this machine', () => {
      const LOCAL = { name: 'S', url: 'http://dash.test:4173', accountId: ACCOUNT_B, account: 'Studio Secondary' };
      const seeded = (s: Record<string, unknown> = LOCAL) => readyStore(app, 'dashboards', { home: { account: 'Studio Main', accountId: ACCOUNT_A }, dashboards: [s] });

      it("spawns on Home's dashboard with the entry's account and records the session under home", async () => {
        await seeded();
        const sent = stubDashboard();
        await launch({ machine: 'S' }).expect(201, { sessionId: 'sess-1' });
        const spawns = sent.filter((s) => s.url.endsWith('/api/spawn'));
        expect(spawns.map((s) => s.url)).toEqual(['http://dash.test:4173/api/spawn']);
        expect(spawnBodies(sent)).toEqual([expect.objectContaining({ account: ACCOUNT_B })]);
        expect(app.get(DispatchRecordsService).get('sess-1')?.machine).toBe('home');
      });

      it("takes Home's finish in-place, which a remote refuses", async () => {
        await seeded();
        const sent = stubDashboard();
        await launch({ machine: 'S', finish: 'in-place' }).expect(201);
        expect(spawnBodies(sent)).toEqual([expect.objectContaining({ account: ACCOUNT_B })]);
      });

      it('launches into the desktop app with its account', async () => {
        await seeded();
        const sent = stubDashboard({ body: { surface: 'desktop' } });
        overlayDashboard({ '/api/health': { body: { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits', desktopAvailable: true } } });
        await launch({ machine: 'S', surface: 'desktop' }).expect(201, { surface: 'desktop' });
        expect(spawnBodies(sent)).toEqual([expect.objectContaining({ account: ACCOUNT_B, surface: 'desktop' })]);
      });

      it("a launch with no machine still runs on Home's own pick", async () => {
        await seeded();
        const sent = stubDashboard();
        await launch().expect(201);
        expect(spawnBodies(sent)).toEqual([expect.objectContaining({ account: ACCOUNT_A })]);
      });

      it('sends no account key when nothing is picked on the entry, whatever Home picked', async () => {
        await seeded({ name: 'S', url: 'http://dash.test:4173' });
        const sent = stubDashboard();
        await launch({ machine: 'S' }).expect(201);
        expect(spawnBodies(sent)[0]).not.toHaveProperty('account');
      });
    });

    it('503s with no spawn while Mongo is down, because the pick cannot be read', async () => {
      const sent = stubDashboard();
      const res = await withMongoDown(app, () => launch());
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'database unavailable' });
      expect(spawnBodies(sent)).toEqual([]);
    });
  });
});
