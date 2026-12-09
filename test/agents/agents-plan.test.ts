import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { gitRepoWithBranches, item, makeProject, makeRegistry, writeRunFile } from '../helpers/store';
import rawFixture from '../fixtures/orchestrator-run.json';
import type { OrchestratorRun, RunStage } from '../../shared/types';
import { COMMIT_RULE } from '../../shared/agent';

// Plain JSON, so TS widens its string fields to `string` rather than the
// literal unions (`RunStage`) the run-claim case below turns on.
const runFixture = rawFixture as OrchestratorRun;

const GROOMED_BUG = item('bug-2', 'a known bug', '## Symptom\n\nit breaks\n\n## Cause\n\na typo\n\n## Fix\n\nfix the typo\n');
const RAW_BUG = item('bug-1', 'a fresh bug', '## Symptom\n\nit breaks\n\n## Cause\n\nunknown\n\n## Fix\n\nunknown\n');
const IDEA = item('idea-1', 'an idea', '## Sketch\n\nsomething\n');
const OOS = item('oos-1', 'declined', '## Why not\n\nno\n');
/* A done item is what "no next step at all" means now that a rejection has
   one. Its own fixture rather than a reused one: the case below has to act on
   an item whose `status` is `done` specifically, and every other file in this
   store is open or terminal. */
const DONE_BUG = item('bug-9', 'a fixed bug', '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfixed\n');

let projectPath: string;

function stubDashboard(over: Record<string, unknown> = {}) {
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve(
          url.endsWith('/api/configs')
            ? { projects: [{ dirName: '-abs-alpha', name: 'alpha', path: projectPath, lastActiveMs: 1 }] }
            : // `/api/spawn` answered too, for bug-21's starting-run case alone:
              // a starting entry has exactly one writer, `POST
              // /api/agents/orchestrate` after its own spawn resolves, so this
              // suite cannot produce one without letting that spawn succeed.
              // Every other case here never reaches this branch.
              url.endsWith('/api/spawn')
              ? { sessionId: 'sess-1' }
              : { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits', ...over }
        )
    } as Response);
  }) as jest.Mock;
}

describe('POST /api/agents/plan', () => {
  let app: INestApplication;
  let tmpRoot: string;
  let orchHome: string;
  const env = { ...process.env };
  // See the same constant in test/agents/agents-dispatch.test.ts: a mock left on
  // global.fetch is inherited by whatever runs next in this worker, where a
  // case that forgot to stub passes on leftovers instead of failing loudly.
  const realFetch = global.fetch;

  beforeEach(async () => {
    projectPath = makeProject('alpha', [
      { leaf: 'bugs/open', filename: 'bug-1-a-fresh-bug.md', content: RAW_BUG },
      { leaf: 'bugs/open', filename: 'bug-2-a-known-bug.md', content: GROOMED_BUG },
      { leaf: 'ideas/open', filename: 'idea-1-an-idea.md', content: IDEA },
      { leaf: 'bugs/done', filename: 'bug-9-a-fixed-bug.md', content: DONE_BUG },
      { leaf: 'out-of-scope', filename: 'oos-1-declined.md', content: OOS }
    ]);

    // A fresh, empty BM_ORCH_HOME per case. plan() now consults the
    // orchestrator's run files, and without this the suite reads the
    // developer's real ~/.backlog-manager/orchestrator/ and answers on
    // whatever run happens to be live on their machine — see the same guard,
    // stated at length, in test/orchestrator/orchestrator-start.test.ts.
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-plan-'));
    orchHome = join(tmpRoot, 'orchestrator');
    process.env.BM_ORCH_HOME = orchHome;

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
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  /* Written through `writeRunFile` (test/helpers/store.ts), the one copy of orchestrate.mjs's runFilePath() layout. */
  function writeRun(id: string, stage: RunStage): void {
    const run: OrchestratorRun = {
      ...runFixture,
      project: projectPath,
      updatedAt: new Date().toISOString(),
      queue: [{ ...runFixture.queue[0], id, stage }]
    };
    writeRunFile(orchHome, run.project, run);
  }

  const post = (body: unknown) =>
    request(app.getHttpServer())
      .post('/api/agents/plan')
      .send(body as object);

  const itemPath = (leaf: string, name: string) => join(projectPath, 'backlog', leaf, name);

  it('plans a groom for an ungroomed bug, offering only modes up to the ceiling', async () => {
    stubDashboard();
    const res = await post({ itemPath: itemPath('bugs/open', 'bug-1-a-fresh-bug.md') }).expect(201);
    expect(res.body.action).toBe('groom');
    expect(res.body.project).toBe('alpha');
    expect(res.body.prompt).toContain('backlog-manager:backlog-groom');
    // Groom's closing clause is the sheet's finish pick, appended by dispatch — it is not in the editable plan text any more.
    expect(res.body.prompt).not.toContain(COMMIT_RULE);
    expect(res.body.allowedModes).toEqual(['plan', 'acceptEdits']);
    // The composed default is `auto`, so this is the clamp: a host that caps at
    // acceptEdits gets acceptEdits, and the sheet never offers a rung the
    // dashboard would refuse anyway.
    expect(res.body.defaultMode).toBe('acceptEdits');
    expect(res.body.blocked).toBeUndefined();
  });

  // `auto`, not the ceiling. The rung matters: a dispatched session runs
  // unattended — often with nobody at the terminal the prompt would appear on —
  // so a mode that stops on every tool call is a session that silently does
  // nothing. `bypassPermissions`, the rung above, is a different bargain and
  // stays a per-launch choice.
  it('defaults to auto when the ceiling allows it', async () => {
    stubDashboard({ spawnMaxPermission: 'bypassPermissions' });
    const res = await post({ itemPath: itemPath('bugs/open', 'bug-1-a-fresh-bug.md') }).expect(201);
    expect(res.body.allowedModes).toEqual(['plan', 'acceptEdits', 'auto', 'bypassPermissions']);
    expect(res.body.defaultMode).toBe('auto');
  });

  it('plans an execute for a groomed bug', async () => {
    stubDashboard();
    const res = await post({ itemPath: itemPath('bugs/open', 'bug-2-a-known-bug.md') }).expect(201);
    expect(res.body.action).toBe('execute');
    expect(res.body.prompt).toContain('backlog-manager:backlog-execute');
    // The finish clause is the sheet's pick, appended by dispatch — the editable body ends on the instruction, so an edit cannot contradict the picker.
    expect(res.body.prompt.endsWith('Report what you changed.')).toBe(true);
    expect(res.body.prompt).not.toContain(COMMIT_RULE);
    expect(res.body.prompt).not.toContain('--finish');
  });

  it("plans a capture for an out-of-scope item — Archive's promotion path", async () => {
    stubDashboard();
    const res = await post({ itemPath: itemPath('out-of-scope', 'oos-1-declined.md') }).expect(201);
    expect(res.body.action).toBe('capture');
    expect(res.body.prompt).toContain('backlog-manager:backlog-capture');
    expect(res.body.prompt).toContain('from: oos-1');
  });

  it('404s an item with no next step — a DONE one, not a rejected one', async () => {
    // The distinction the third action introduced: history genuinely has no
    // next step, where a rejection does. This case used to be the
    // out-of-scope file, one line above.
    stubDashboard();
    await post({ itemPath: itemPath('bugs/done', 'bug-9-a-fixed-bug.md') }).expect(404, { error: 'nothing to dispatch for this item' });
  });

  it('404s a path outside every registered backlog', async () => {
    stubDashboard();
    await post({ itemPath: '/etc/passwd' }).expect(404, { error: 'not found' });
  });

  it('400s a missing itemPath', async () => {
    stubDashboard();
    await post({}).expect(400, { error: 'itemPath is required' });
  });

  it('still plans, with a reason, when the dashboard cannot see the project', async () => {
    global.fetch = jest.fn((input: RequestInfo | URL) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            String(input).endsWith('/api/configs')
              ? { projects: [{ dirName: '-x', name: 'x', path: '/somewhere/else', lastActiveMs: 1 }] }
              : { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'auto' }
          )
      } as Response)
    ) as jest.Mock;
    const res = await post({ itemPath: itemPath('ideas/open', 'idea-1-an-idea.md') }).expect(201);
    expect(res.body.action).toBe('groom');
    expect(res.body.blocked).toContain(projectPath);
  });

  it('plans with plan-only modes when the dashboard is unreachable', async () => {
    global.fetch = jest.fn(() => Promise.reject(new Error('ECONNREFUSED'))) as jest.Mock;
    const res = await post({ itemPath: itemPath('ideas/open', 'idea-1-an-idea.md') }).expect(201);
    expect(res.body.allowedModes).toEqual(['plan']);
    expect(res.body.blocked).toContain('unreachable');
  });

  /* `blocked` is filled, not thrown, for the same reason every other block on
     this route is: the sheet that asked can explain the state, where a failed
     request just fails. A sheet opened after a run claimed the item shows the
     reason instead of a launch button — and the dispatch route re-checks it
     anyway for the sheet that was already open (see test/agents-dispatch). */
  it('reports a run claim as the reason the launch is blocked', async () => {
    stubDashboard();
    writeRun('bug-2', 'verifying');
    const res = await post({ itemPath: itemPath('bugs/open', 'bug-2-a-known-bug.md') }).expect(201);
    expect(res.body.blocked).toContain('verifying');
  });

  /* bug-21 — `plan` is what the launch sheet renders its refusal from, so a
     starting run has to reach it too or the sheet offers a launch button the
     dispatch route is about to 409. Marked by the orchestrate POST, which is
     the only writer of a starting entry. */
  it('reports a starting run as the reason the launch is blocked', async () => {
    stubDashboard();
    await request(app.getHttpServer()).post('/api/agents/orchestrate').send({ project: projectPath }).expect(201);

    const res = await post({ itemPath: itemPath('bugs/open', 'bug-2-a-known-bug.md') }).expect(201);
    expect(res.body.blocked).toBe('an orchestrator run is starting for this project');
  });

  /* The negative half, on the same route: a run that has finished with the
     item leaves the sheet exactly as it was. Without this, a `blocked` that
     was accidentally set for every item in any run file at all would still
     pass the case above. */
  it('leaves the launch unblocked for an item the run has merged', async () => {
    stubDashboard();
    writeRun('bug-2', 'merged');
    const res = await post({ itemPath: itemPath('bugs/open', 'bug-2-a-known-bug.md') }).expect(201);
    expect(res.body.blocked).toBeUndefined();
  });

  /* #427: `backlog-tick` and a `--finish pr` execute leave `execute/<id>` and `.worktrees/execute-<id>` behind while the PR is open, and a files item has no
     label to say so. Real repositories, because what is under test is the git read itself. */
  describe('a files item an execute branch or tree already holds', () => {
    const HELD = 'an execute branch or worktree already holds this item';

    it('is blocked by refs/heads/execute/<id>', async () => {
      stubDashboard();
      gitRepoWithBranches(projectPath, ['execute/bug-2']);
      const res = await post({ itemPath: itemPath('bugs/open', 'bug-2-a-known-bug.md') }).expect(201);
      expect(res.body.action).toBe('execute');
      expect(res.body.blocked).toBe(HELD);
    });

    it('is blocked by .worktrees/execute-<id> alone', async () => {
      stubDashboard();
      gitRepoWithBranches(projectPath, []);
      mkdirSync(join(projectPath, '.worktrees', 'execute-bug-2'), { recursive: true });
      const res = await post({ itemPath: itemPath('bugs/open', 'bug-2-a-known-bug.md') }).expect(201);
      expect(res.body.blocked).toBe(HELD);
    });

    it('matches the id exactly: execute/bug-22 does not hold bug-2', async () => {
      stubDashboard();
      gitRepoWithBranches(projectPath, ['execute/bug-22']);
      mkdirSync(join(projectPath, '.worktrees', 'execute-bug-22'), { recursive: true });
      const res = await post({ itemPath: itemPath('bugs/open', 'bug-2-a-known-bug.md') }).expect(201);
      expect(res.body.blocked).toBeUndefined();
    });

    it('does not block a groom: a second groom is not a second execution', async () => {
      stubDashboard();
      gitRepoWithBranches(projectPath, ['execute/bug-1']);
      const res = await post({ itemPath: itemPath('bugs/open', 'bug-1-a-fresh-bug.md') }).expect(201);
      expect(res.body.action).toBe('groom');
      expect(res.body.blocked).toBeUndefined();
    });

    it('does not block, and does not throw, on a project directory that is not a repository', async () => {
      stubDashboard();
      const res = await post({ itemPath: itemPath('bugs/open', 'bug-2-a-known-bug.md') }).expect(201);
      expect(res.body.action).toBe('execute');
      expect(res.body.blocked).toBeUndefined();
    });
  });
});
