import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Connection } from 'mongoose';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { MigrationService } from '../../server/src/database/migration.service';
import { SettingsRepository } from '../../server/src/settings/settings.repository';
import { GitlabClient } from '../../server/src/gitlab/gitlab.client';
import { GitlabPollerService } from '../../server/src/gitlab/poller.service';
import { listenLoopback } from '../helpers/app';
import { FakeGitlab } from '../helpers/gitlab';
import { seedStore, testMongoUrl, withMongoDown } from '../helpers/mongo';

/** `GET /api/gitlab`, `POST /api/gitlab/sweep` and `POST /api/gitlab/sync` over the real `AppModule`, the GitLab client on an in-memory `FakeGitlab`. */

const SITE = 'www.gitlab.example.com';
const TOKEN = 'glpat-SECRET-123';
const REMOTE_PAT = 'glpat-abc';
const env = { ...process.env };
const dirs: string[] = [];
let dbN = 0;
let app: INestApplication;
/** This case's `gitlab-sync.json`, under its own temp root and not yet created — never the developer's real one. */
let syncFile: string;

async function settle(): Promise<void> {
  for (let i = 0; i < 25; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function build(opts: { configured: boolean; fake?: FakeGitlab; remote?: boolean; syncContent?: string }): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'bm-gitlab-routes-'));
  dirs.push(root);
  process.env.BM_WATCHDOG = 'off';
  process.env.BM_ORCH_HOME = join(root, 'orchestrator');
  process.env.BM_GITLAB_SITE = opts.configured ? SITE : '';
  process.env.BM_GITLAB_TOKEN = opts.configured ? TOKEN : '';
  syncFile = join(root, 'settings', 'gitlab-sync.json');
  process.env.BM_GITLAB_SYNC_FILE = syncFile;
  if (opts.syncContent !== undefined) {
    mkdirSync(join(root, 'settings'), { recursive: true });
    writeFileSync(syncFile, opts.syncContent);
  }
  if (opts.remote) {
    const repo = join(root, 'repo');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', `https://oauth2:${REMOTE_PAT}@${SITE}/ns/repo.git`]);
    process.env.BM_JIRA_FILE = join(root, 'jira.json');
    writeFileSync(process.env.BM_JIRA_FILE, JSON.stringify({ boards: [], repos: { TIMIFY: [repo] } }));
  }
  // A database of its own per case: the import records a store once per database, and a case that boots with a file fixture needs that import to run.
  const url = new URL(testMongoUrl());
  url.pathname = `${url.pathname}-g${dbN++}`;
  process.env.BM_MONGO_URL = url.toString();
  let builder = Test.createTestingModule({ imports: [AppModule] });
  if (opts.fake) builder = builder.overrideProvider(GitlabClient).useValue(new GitlabClient(opts.fake.fetch));
  app = (await builder.compile()).createNestApplication();
  await app.init();
  await listenLoopback(app);
  // Connected, then one import pass: a good or absent file leaves the store ready, a bad one leaves it refusing.
  await app.get<Connection>(getConnectionToken()).asPromise();
  await app.get(MigrationService).run();
  await settle();
}

const stored = () => app.get(SettingsRepository).get('gitlab-sync');

const sweep = () => request(app.getHttpServer()).post('/api/gitlab/sweep').set('content-type', 'application/json').send('{}');
const get = () => request(app.getHttpServer()).get('/api/gitlab');
const sync = (body: unknown) => request(app.getHttpServer()).post('/api/gitlab/sync').set('content-type', 'application/json').send(JSON.stringify(body));

afterEach(async () => {
  await app.close();
  process.env = { ...env };
});
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('/api/gitlab', () => {
  it('unconfigured: GET says so, an empty list; the sweep is 409', async () => {
    await build({ configured: false });
    const res = await get().expect(200);
    expect(res.body.status.state).toBe('unconfigured');
    expect(res.body.mrs).toEqual([]);
    expect((await sweep().expect(409)).body).toEqual({ message: 'GitLab is not being polled' });
  });

  it('a cross-origin sweep is refused by the guard', async () => {
    await build({ configured: false });
    await sweep().set('origin', 'http://evil.test').expect(403);
  });

  it.each([
    ['identity 200', 200],
    ['identity 401', 401]
  ])('never puts the token or a remote\'s userinfo in the body (%s)', async (_name, status) => {
    const fake = new FakeGitlab();
    if (status !== 200) fake.script.set('/api/v4/user', { status, body: { message: '401 Unauthorized' } });
    await build({ configured: true, fake, remote: true });
    await sweep();
    await settle();
    const res = await get().expect(200);
    if (status === 200) expect(res.body.jiraProjects.TIMIFY[0].path).toBe('ns/repo');
    for (const secret of [TOKEN, REMOTE_PAT, 'oauth2']) expect(res.text).not.toContain(secret);
  });

  it('armed and healthy: the sweep is 200 { ok: true }', async () => {
    await build({ configured: true, fake: new FakeGitlab(), remote: true });
    expect((await sweep().expect(200)).body).toEqual({ ok: true });
  });

  it('inside a 429 window the sweep is 429 with an ISO retryAt', async () => {
    const fake = new FakeGitlab();
    fake.script.set('/api/v4/user', { status: 429, headers: { 'retry-after': '30' } });
    await build({ configured: true, fake, remote: true });
    const res = await sweep().expect(429);
    expect(res.body.message).toBe('rate limited');
    expect(new Date(res.body.retryAt).toISOString()).toBe(res.body.retryAt);
  });
});

describe('POST /api/gitlab/sync', () => {
  const ERROR = 'interval must be one of 15s, 1m, 5m, off';

  it('writes the interval, answers the value read back, and GET then reports it', async () => {
    await build({ configured: true, fake: new FakeGitlab(), remote: true });
    expect((await sync({ interval: '5m' }).expect(200)).body).toEqual({ interval: '5m' });
    expect((await stored())?.value).toEqual({ interval: '5m' });
    expect((await get().expect(200)).body.status.interval).toBe('5m');
  });

  it('a seeded 5m reads as 5m, and every other key of the document survives a write', async () => {
    await build({ configured: true, fake: new FakeGitlab(), remote: true });
    await seedStore(app, 'gitlab-sync', { interval: '5m', note: 'keep' });
    expect((await get().expect(200)).body.status.interval).toBe('5m');
    await sync({ interval: 'off' }).expect(200);
    expect((await stored())?.value).toEqual({ interval: 'off', note: 'keep' });
  });

  it.each([
    ['an unknown interval', { interval: '2m' }],
    ['no interval', {}],
    ['an array body', ['5m']]
  ])('%s is a 400 and writes nothing', async (_name, body) => {
    await build({ configured: true, fake: new FakeGitlab(), remote: true });
    expect((await sync(body).expect(400)).body).toEqual({ error: ERROR });
    expect(await stored()).toBeNull();
  });

  it('a bad gitlab-sync.json refuses with the import copy, writes nothing and leaves the file in place', async () => {
    await build({ configured: true, fake: new FakeGitlab(), remote: true, syncContent: '{not json' });
    const res = await sync({ interval: '5m' }).expect(503);
    expect(res.body.error).toBe(`${syncFile} cannot be imported: does not parse as JSON — fix the file and restart; nothing was written`);
    expect(readFileSync(syncFile, 'utf8')).toBe('{not json');
    // The poller meanwhile keeps its default cadence and GET still answers.
    expect((await get().expect(200)).body.status.interval).toBe('1m');
  });

  it('a cross-origin post is refused by the guard and writes nothing', async () => {
    await build({ configured: false });
    await sync({ interval: '5m' }).set('origin', 'http://evil.test').expect(403);
    expect(await stored()).toBeNull();
  });

  it('unconfigured GitLab still takes the write, and GET reports it', async () => {
    await build({ configured: false });
    expect((await sync({ interval: 'off' }).expect(200)).body).toEqual({ interval: 'off' });
    expect((await stored())?.value).toEqual({ interval: 'off' });
    expect((await get().expect(200)).body.status.interval).toBe('off');
  });

  it('reschedules the poller once after a 200, and never after a 400 or a 503', async () => {
    await build({ configured: true, fake: new FakeGitlab(), remote: true });
    const reschedule = jest.spyOn(app.get(GitlabPollerService), 'reschedule');
    await sync({ interval: '2m' }).expect(400);
    expect(reschedule).not.toHaveBeenCalled();
    await sync({ interval: '15s' }).expect(200);
    expect(reschedule).toHaveBeenCalledTimes(1);
    await withMongoDown(app, async () => {
      expect((await sync({ interval: '5m' }).expect(503)).body).toEqual({ error: 'database unavailable' });
    });
    expect(reschedule).toHaveBeenCalledTimes(1);
  });

  it('Mongo down: GET still answers 200 with the default interval, and the stored one returns with Mongo', async () => {
    await build({ configured: true, fake: new FakeGitlab(), remote: true });
    await seedStore(app, 'gitlab-sync', { interval: '5m' });
    await withMongoDown(app, async () => {
      const res = await get().expect(200);
      expect(res.body.status.interval).toBe('1m');
      await sync({ interval: '15s' }).expect(503);
    });
    expect((await get().expect(200)).body.status.interval).toBe('5m');
  });
});
