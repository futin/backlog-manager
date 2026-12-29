import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { neverConnected } from '../../server/src/agents/spawn-outcome.util';
import { JiraClient } from '../../server/src/jira/jira.client';
import { JiraPollerService } from '../../server/src/jira/poller.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { PullRequestsService } from '../../server/src/tracker/pulls.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { RUN_STALE_MS, type OrchestratorRun } from '../../shared/types';
import rawRun from '../fixtures/orchestrator-run.json';
import { listenLoopback } from '../helpers/app';
import { FakeJira, makeRawIssue } from '../helpers/jira';
import { readyStore } from '../helpers/mongo';
import { item, makeProject, makeRegistry, writeRunFile } from '../helpers/store';

/**
 * #877's guard — every way a spawn can fail, through every launch that reserves something while it waits for one. Each launch takes its own reservation (an
 * item, a project, a resume lock, a Jira key, a pull request), and each used to drop it on ANY failure, on the reasoning that a spawn that threw started
 * nothing. That is true of a refusal and of a connection that was never made; a call that timed out, dropped, or answered 2xx without an id may have started a
 * session, and dropping the reservation then let the next click start a second one on the same work.
 *
 * So the table states, per failure, the one thing a launch has to agree on: whether a second launch is refused. A new launch belongs in `LAUNCHES`, and a new
 * failure in `FAILURES`; neither can be added without answering for the other.
 */

const PR_REPO = 'acme/web';
const PARKED_RUN = 'run-20261223-134153';
const UNKNOWN = '— a session may have started; look for it in the dashboard before you start another';
const RAW_BUG = item('bug-1', 'a new bug', '## Symptom\n\nx\n\n## Cause\n\nunknown\n\n## Fix\n\nunknown\n');
const GROOMED_BUG = item('bug-2', 'a known bug', '## Symptom\n\nx\n\n## Cause\n\na typo\n\n## Fix\n\nfix it\n');

type Answer = () => Promise<Response>;
const reply =
  (status: number, body: unknown): Answer =>
  () =>
    Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response);
const fetchFailed = (code: string): Answer => () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code } }));

interface Failure {
  name: string;
  spawn: Answer;
  /** The first launch's status, and whether the reservation has to outlive it. */
  status: number;
  unknown: boolean;
}
const FAILURES: Failure[] = [
  { name: 'a refusal (4xx)', spawn: reply(429, { error: 'too many launches in flight' }), status: 429, unknown: false },
  { name: 'a refusal (5xx)', spawn: reply(500, { error: 'boom' }), status: 502, unknown: false },
  { name: 'a connection never made', spawn: fetchFailed('ECONNREFUSED'), status: 502, unknown: false },
  { name: 'a host never found', spawn: fetchFailed('ENOTFOUND'), status: 502, unknown: false },
  {
    name: 'a timeout',
    spawn: () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    status: 502,
    unknown: true
  },
  { name: 'a dropped connection', spawn: fetchFailed('ECONNRESET'), status: 502, unknown: true },
  { name: 'a socket closed mid-answer', spawn: fetchFailed('UND_ERR_SOCKET'), status: 502, unknown: true },
  { name: 'a 2xx without a session id', spawn: reply(200, { ok: true }), status: 502, unknown: true },
  {
    name: 'a 2xx whose body does not parse',
    spawn: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')) } as Response),
    status: 502,
    unknown: true
  }
];

let env: NodeJS.ProcessEnv;
let root: string;
let alpha: string;
let web: string;
let app: INestApplication;
let spawn: Answer;
let spawns: number;
const realFetch = global.fetch;

interface Launch {
  name: string;
  /** Anything the launch needs on disk first. */
  setup?: () => void;
  send: () => request.Test;
  /** The refusal a second launch reads while the reservation stands. */
  refusal: () => string | RegExp;
}

const post = (path: string, body: object): request.Test => request(app.getHttpServer()).post(path).send(body);

const LAUNCHES: Launch[] = [
  {
    name: 'dispatch',
    send: () =>
      post('/api/agents/dispatch', {
        itemPath: join(alpha, 'backlog/bugs/open/bug-2-a-known-bug.md'),
        action: 'execute',
        prompt: 'Use the backlog-execute skill on bug-2.',
        permissionMode: 'acceptEdits'
      }),
    refusal: () => 'bug-2 is already starting'
  },
  {
    name: 'groom group',
    send: () => post('/api/agents/dispatch-groom', { project: alpha, ids: ['bug-1'], permissionMode: 'acceptEdits', remoteControl: false }),
    refusal: () => 'a groom of 1 item is still running in this project'
  },
  {
    name: 'orchestrate',
    send: () => post('/api/agents/orchestrate', { project: alpha }),
    refusal: () => 'a run is already starting for this project'
  },
  {
    name: 'resume',
    // A crashed run: `running` on file with a heartbeat months old.
    setup: () => writeRunFile(process.env.BM_ORCH_HOME as string, alpha, { ...(rawRun as OrchestratorRun), project: alpha, status: 'running' }),
    send: () => post('/api/agents/resume', { project: alpha }),
    refusal: () => /already/
  },
  {
    name: 'Jira',
    send: () =>
      post('/api/agents/dispatch-jira', {
        key: 'PAY-1',
        repo: alpha,
        action: 'context',
        assign: false,
        transitionId: null,
        mode: 'none',
        permissionMode: 'acceptEdits',
        remoteControl: false
      }),
    refusal: () => 'PAY-1 is starting'
  },
  {
    name: 'PR resolve',
    send: () => post('/api/agents/dispatch-pr-resolve', { repo: PR_REPO, number: 7 }),
    refusal: () => `a resolve of ${PR_REPO}#7 is already running`
  },
  {
    name: 'Resolve parked',
    // The one launch that starts from a run on disk: an ended one of `web` with an item still parked. No token here, so the issue is unknown, and counts.
    setup: () => {
      const queue = [{ ...rawRun.queue[0], id: '41', stage: 'parked' }];
      writeRunFile(process.env.BM_ORCH_HOME as string, web, { ...rawRun, runId: PARKED_RUN, project: web, status: 'done', queue, attention: [] });
    },
    send: () => post('/api/agents/dispatch-resolve-parked', { project: web, runId: PARKED_RUN }),
    refusal: () => 'parked items of this project are already being resolved'
  }
];

describe('every launch agrees on what a failed spawn means', () => {
  beforeEach(async () => {
    env = { ...process.env };
    root = mkdtempSync(join(tmpdir(), 'bm-spawn-outcome-'));
    Object.assign(process.env, {
      BM_ORCH_HOME: join(root, 'orchestrator'),
      BM_ORCH_CONTROL_HOME: join(root, 'orchestrator-control'),
      BM_PR_RESOLVE_HOME: join(root, 'pr-resolve'),
      BM_RESOLVE_PARKED_HOME: join(root, 'resolve-parked'),
      BM_WATCHDOG: 'off',
      BM_AGENTS: 'on',
      BM_AGENTS_URL: 'http://dash.test:4173',
      BM_AGENTS_TOKEN: 's3cret',
      BM_JIRA_SITE: 'acme.atlassian.net',
      BM_JIRA_EMAIL: 'ada@example.com',
      BM_JIRA_TOKEN: 't0k3n'
    });
    delete process.env[GITHUB_TOKEN_ENV];
    alpha = makeProject('alpha', [
      { leaf: 'bugs/open', filename: 'bug-1-a-new-bug.md', content: RAW_BUG },
      { leaf: 'bugs/open', filename: 'bug-2-a-known-bug.md', content: GROOMED_BUG }
    ]);
    web = makeProject('web', [], JSON.stringify({ kind: 'github', repo: PR_REPO }));

    spawns = 0;
    global.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/spawn')) {
        spawns += 1;
        return spawn();
      }
      if (url.endsWith('/api/configs')) {
        return reply(200, { projects: [alpha, web].map((path, i) => ({ dirName: `-dir-${i}`, name: `p${i}`, path, lastActiveMs: 1 })) })();
      }
      if (url.endsWith('/api/health')) return reply(200, { ok: true, remoteAnswer: true, spawnAvailable: true, spawnMaxPermission: 'acceptEdits' })();
      return reply(404, { error: 'not found' })();
    }) as jest.Mock;

    const jira = new FakeJira();
    jira.issues.set('PAY-1', makeRawIssue({ key: 'PAY-1' }));
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(
        makeRegistry([
          { name: 'alpha', path: alpha },
          { name: 'web', path: web }
        ])
      )
      .overrideProvider(JiraClient)
      .useValue(new JiraClient(jira.fetch))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
    await readyStore(app, 'dashboards');
    await readyStore(app, 'tracker-sync');
    await readyStore(app, 'jira', { repos: { PAY: [alpha] }, skills: [] });
    await readyStore(app, 'jira-links');
    await readyStore(app, 'jira-mentions');
    await app.get(JiraPollerService).tick();
    const row = { number: 7, headSha: 'a'.repeat(40), crossRepository: false, mergeable: 'conflicting' };
    jest
      .spyOn(app.get(PullRequestsService), 'readOne')
      .mockImplementation((() => Promise.resolve({ ok: true, pr: { id: 'PR_1', state: 'OPEN', row, checksDetail: null } })) as never);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
    process.env = env;
    global.fetch = realFetch;
    rmSync(root, { recursive: true, force: true });
  });

  describe.each(LAUNCHES)('$name', (launch) => {
    beforeEach(() => launch.setup?.());

    it.each(FAILURES.filter((f) => !f.unknown))('$name started nothing: a second launch goes through at once', async (failure) => {
      spawn = failure.spawn;
      const first = await launch.send();
      expect({ status: first.status, unknown: String(first.body.error).includes('may have started') }).toEqual({ status: failure.status, unknown: false });

      spawn = reply(200, { sessionId: 'sess-2' });
      const second = await launch.send();
      expect({ ok: second.ok, spawns }).toEqual({ ok: true, spawns: 2 });
    });

    it.each(FAILURES.filter((f) => f.unknown))('$name may have started one: a second launch is refused until RUN_STALE_MS', async (failure) => {
      spawn = failure.spawn;
      const first = await launch.send();
      expect(first.status).toBe(failure.status);
      expect(first.body.error.endsWith(UNKNOWN)).toBe(true);

      spawn = reply(200, { sessionId: 'sess-2' });
      const second = await launch.send();
      expect({ status: second.status, spawns }).toEqual({ status: 409, spawns: 1 });
      const refusal = launch.refusal();
      if (typeof refusal === 'string') expect(second.body.error).toBe(refusal);
      else expect(second.body.error).toMatch(refusal);

      // Kept, not wedged: past the window the work is free again. Only `Date.now` moves — a fake clock would fire the spawn's own timeout too.
      const later = Date.now() + RUN_STALE_MS + 1_000;
      jest.spyOn(Date, 'now').mockImplementation(() => later);
      const third = await launch.send();
      expect({ ok: third.ok, spawns }).toEqual({ ok: true, spawns: 2 });
    });
  });
});

describe('neverConnected', () => {
  const failed = (cause: unknown): unknown => Object.assign(new TypeError('fetch failed'), { cause });

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])('%s: no connection, so no session', (code) => {
    expect(neverConnected(failed({ code }))).toBe(true);
  });

  it('says no to every failure that could have reached the dashboard, a bare Error included', () => {
    const maybeSent = ['ECONNRESET', 'UND_ERR_SOCKET', 'ETIMEDOUT'].map((code) => failed({ code }));
    for (const e of [...maybeSent, failed(undefined), new Error('ECONNREFUSED'), null, 'x']) {
      expect(neverConnected(e)).toBe(false);
    }
  });
});
