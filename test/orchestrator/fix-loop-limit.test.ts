import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { gitRepoWithBranches, item, makeProject, makeRegistry, writeRunFile } from '../helpers/store';
import rawFixture from '../fixtures/orchestrator-run.json';
import { RUN_IN_PROGRESS_CODE } from '../../shared/types';
import type { OrchestratorRun } from '../../shared/types';

// The fixture is plain JSON, so TS would otherwise widen its string fields to `string` instead of the literal unions — question-mode.test.ts does the same.
const fixture = rawFixture as OrchestratorRun;

interface Sent {
  url: string;
  init?: RequestInit;
}

let projectPath: string;

/** question-mode.test.ts's own stub, duplicated rather than imported: every e2e suite in this repo owns its fixtures and stubs. The three URLs it answers
 *  (/api/health, /api/configs, /api/spawn) are every call `AgentsService.orchestrate` can make. */
function stubDashboard(): Sent[] {
  const sent: Sent[] = [];
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, init });
    const body = url.endsWith('/api/spawn')
      ? { sessionId: 'sess-1' }
      : url.endsWith('/api/configs')
        ? { projects: [{ dirName: '-abs-alpha', name: 'alpha', path: projectPath, lastActiveMs: 1 }] }
        : { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits' };
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
  }) as jest.Mock;
  return sent;
}

/**
 * `POST /api/agents/orchestrate`'s `fixLoopLimit`: how many fix loops an item of the run gets. A sibling of question-mode.test.ts, whose field took the same
 * route first.
 *
 * Prompts are asserted as WHOLE strings, because the default must append nothing: a skill that predates the flag would read its number as an issue number, so
 * a stray `--fix-loops 2` on a default launch is the failure this suite exists to catch.
 */
describe('POST /api/agents/orchestrate — fixLoopLimit', () => {
  let app: INestApplication;
  let tmpRoot: string;
  let orchHome: string;
  const env = { ...process.env };
  const realFetch = global.fetch;

  beforeEach(async () => {
    projectPath = makeProject('alpha', [
      { leaf: 'bugs/open', filename: 'bug-1-a-bug.md', content: item('bug-1', 'a bug', '## Cause\n\nknown\n\n## Fix\n\ndo it\n') },
      { leaf: 'bugs/open', filename: 'bug-2-a-bug.md', content: item('bug-2', 'another bug', '## Cause\n\nknown\n\n## Fix\n\ndo it\n') }
    ]);
    // A real repo with one branch beside `main`: the ordering case below sends a `base`, and `resolveBase` proves one against the branches git reports.
    gitRepoWithBranches(projectPath, ['feature/x']);

    // A fresh, empty BM_ORCH_HOME per test — never the developer's real ~/.backlog-manager/orchestrator/.
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-fix-loop-limit-'));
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

  const post = (body: Record<string, unknown>) =>
    request(app.getHttpServer())
      .post('/api/agents/orchestrate')
      .send({ project: projectPath, ...body });

  /** The prompt the dashboard was asked to start, or undefined if nothing was spawned at all. */
  function spawnedPrompt(sent: Sent[]): string | undefined {
    const spawn = sent.find((s) => s.url.endsWith('/api/spawn'));
    return spawn && (JSON.parse(String(spawn.init?.body)).prompt as string);
  }

  // --- Absent and the default append nothing; every other number appends itself --------------------------------------------------------------------------

  it.each([
    ['nothing at all', {}, '/backlog-orchestrate'],
    ['the default, stated', { fixLoopLimit: 2 }, '/backlog-orchestrate'],
    ['a raised limit', { fixLoopLimit: 4 }, '/backlog-orchestrate --fix-loops 4'],
    ['the lowest limit', { fixLoopLimit: 1 }, '/backlog-orchestrate --fix-loops 1']
  ])('%s composes the exact prompt', async (_name, body, prompt) => {
    const sent = stubDashboard();
    await post(body).expect(201);
    expect(spawnedPrompt(sent)).toBe(prompt);
  });

  // --- Ordering: ids first, then the flags, each in its own fixed place ----------------------------------------------------------------------------------

  const EVERY_MODE = { ids: ['bug-1'], mergeMode: 'branch', questionMode: 'decide', fixLoopLimit: 6 };

  it('sits after the question-mode flag', async () => {
    const sent = stubDashboard();
    await post(EVERY_MODE).expect(201);
    expect(spawnedPrompt(sent)).toBe('/backlog-orchestrate bug-1 --merge-mode branch --question-mode decide --fix-loops 6');
  });

  it('sits before --base and the review flags', async () => {
    const sent = stubDashboard();
    const review = {
      mode: 'same',
      same: { model: 'opus', effort: 'max' },
      big: { model: null, effort: null },
      small: { model: 'sonnet', effort: null },
      smallMaxLines: 300
    };
    await post({ ...EVERY_MODE, base: 'feature/x', review }).expect(201);
    expect(spawnedPrompt(sent)).toBe(
      '/backlog-orchestrate bug-1 --merge-mode branch --question-mode decide --fix-loops 6 --base feature/x --review-mode same --review-model opus --review-effort max'
    );
  });

  // --- Present and invalid is a 400, never a clamp and never a drop --------------------------------------------------------------------------------------
  //
  // `''` is on this list although `questionMode: ''` reads as absent: no caller ever sent an empty string for a number, so there is no old request to honour.
  // `null` is what `JSON.stringify` makes of `NaN`, so a client bug arrives looking like this one.

  it.each([[0], [7], [2.5], ['4'], [''], [null], [true], [[4]]])('fixLoopLimit: %j is refused by value and spawns nothing', async (bad) => {
    const sent = stubDashboard();
    await post({ fixLoopLimit: bad }).expect(400, { error: `fixLoopLimit must be a whole number from 1 to 6 — ${JSON.stringify(bad)} is not one` });
    expect(sent.some((s) => s.url.endsWith('/api/spawn'))).toBe(false);
  });

  // The run locks are the refusals this endpoint CODES, and the Orchestrate sheet closes itself on that code, so a request with both problems answers the 409.
  it('lets a fresh run in progress win over an invalid fixLoopLimit', async () => {
    const sent = stubDashboard();
    writeRunFile(orchHome, projectPath, { ...fixture, project: projectPath, updatedAt: new Date().toISOString() });
    const res = await post({ fixLoopLimit: 9 }).expect(409);
    expect(res.body.code).toBe(RUN_IN_PROGRESS_CODE);
    expect(res.body.error).toContain(fixture.runId);
    expect(sent.some((s) => s.url.endsWith('/api/spawn'))).toBe(false);
  });
});
