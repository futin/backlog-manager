import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Connection } from 'mongoose';
import request from 'supertest';

import { JiraLiveReconciler } from '../../server/src/agents/jira-live.service';
import { AppModule } from '../../server/src/app.module';
import { MigrationService } from '../../server/src/database/migration.service';
import type { MigrationDoc } from '../../server/src/database/migration.schemas';
import { MIGRATION_MODEL } from '../../server/src/database/migration.schemas';
import { JIRA_LINK_MODEL, JIRA_LINK_PAIR_MODEL } from '../../server/src/jira/jira-links.schemas';
import type { JiraLinkPairDoc } from '../../server/src/jira/jira-links.schemas';
import { JiraLinksRepository } from '../../server/src/jira/links.repository';
import { JiraLiveService } from '../../server/src/jira/live.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import type { JiraLink } from '../../shared/types';
import { listenLoopback } from '../helpers/app';
import { readyStore, testMongoUrl, withMongoDown } from '../helpers/mongo';
import { makeRegistry } from '../helpers/store';

/**
 * The link store on Mongo (Task 7b): `jiraLinks` and `jiraLinkPairs`, loaded once at the import's step 5 and written through after every change. Memory stays the
 * truth, so what these cases assert on Mongo is what a RESTART would load: the retention rules applied to an imported file, the pair caps in `seq` order, a down
 * Mongo that costs nothing but `saveError`, and a boot with no Mongo at all that refuses what needs the store until it loads — without a restart.
 */

const UNREACHABLE = 'mongodb://127.0.0.1:1/x?directConnection=true';
const DAY = 24 * 60 * 60 * 1000;
const iso = (agoMs: number): string => new Date(Date.now() - agoMs).toISOString();
const savedUrl = process.env.BM_MONGO_URL;
const savedAgents = process.env.BM_AGENTS;
let dbN = 0;
const apps: INestApplication[] = [];

const rawLink = (key: string, sessionId: string, startedAgo: number, ended: boolean): Record<string, unknown> => ({
  key,
  sessionId,
  how: 'branch',
  action: null,
  name: sessionId,
  repo: '/work/pay',
  branch: null,
  surface: null,
  model: null,
  effort: null,
  snapshot: { summary: 's', type: 'Bug', parentKey: null },
  startedAt: iso(startedAgo),
  endedAt: ended ? iso(startedAgo - 1000) : null,
  endReason: ended ? 'idle' : null
});
const file = (links: unknown[], suppressed: unknown[] = [], neverLink: unknown[] = []) => ({ version: 1, links, suppressed, neverLink });

function freshUrl(): string {
  const url = new URL(testMongoUrl());
  url.pathname = `/${url.pathname.slice(1)}-l${dbN++}`;
  return url.toString();
}

async function build(url?: string, fileText?: string): Promise<{ app: INestApplication; live: JiraLiveService; conn: Connection; good: string }> {
  const good = freshUrl();
  if (fileText !== undefined) {
    mkdirSync(dirname(process.env.BM_JIRA_LINKS_FILE as string), { recursive: true });
    writeFileSync(process.env.BM_JIRA_LINKS_FILE as string, fileText);
  }
  process.env.BM_MONGO_URL = url ?? good;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(REGISTRY_FILE).useValue(makeRegistry([])).compile();
  const app = moduleRef.createNestApplication();
  apps.push(app);
  await app.init();
  await listenLoopback(app);
  return { app, live: app.get(JiraLiveService), conn: app.get<Connection>(getConnectionToken()), good };
}

/** What a restart loads: every document, each kind in `seq` order. */
async function reloadFromMongo(app: INestApplication): Promise<void> {
  const repo = app.get(JiraLinksRepository);
  const loaded = await repo.loadAll();
  expect(loaded.suppressed).toHaveLength(1000);
  expect(loaded.suppressed.map((p) => p.seq)).toEqual([...loaded.suppressed.map((p) => p.seq)].sort((a, b) => a - b));
  expect(loaded.neverLink).toHaveLength(5);
}

const links = (conn: Connection) => conn.model(JIRA_LINK_MODEL).find().lean();
const pairs = (conn: Connection, kind: string) => conn.model<JiraLinkPairDoc>(JIRA_LINK_PAIR_MODEL).find({ kind }).sort({ seq: 1 }).lean();
const addBranch = (live: JiraLiveService, key: string, sessionId: string) =>
  live.addLink({
    key,
    sessionId,
    how: 'branch',
    action: null,
    name: sessionId,
    repo: '/work/pay',
    branch: null,
    surface: null,
    model: null,
    effort: null,
    snapshot: { summary: 's', type: 'Bug', parentKey: null },
    startedAt: new Date().toISOString()
  } as Omit<JiraLink, 'endedAt' | 'endReason' | 'quietSince' | 'reattachedAt' | 'skillAtSpawn'>);

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(apps.splice(0).map((a) => a.close()));
  process.env.BM_MONGO_URL = savedUrl;
  if (savedAgents === undefined) delete process.env.BM_AGENTS;
  else process.env.BM_AGENTS = savedAgents;
});

describe('link store import and retention', () => {
  it('keeps a key`s live link and its 20 newest ended ones, and writes exactly those to Mongo', async () => {
    const { app, live, conn } = await build();
    const abc = [rawLink('ABC-1', 'live', 3_600_000, false), ...Array.from({ length: 25 }, (_v, i) => rawLink('ABC-1', `e${i}`, (30 - i) * 60_000 + DAY, true))];
    const xyz = [0, 1, 2].map((i) => rawLink('XYZ-2', `x${i}`, (i + 2) * DAY, true));
    await readyStore(app, 'jira-links', file([...abc, ...xyz]));
    await live.settled();
    const kept = live.links().filter((l) => l.key === 'ABC-1');
    expect(kept).toHaveLength(21);
    expect(kept.some((l) => l.sessionId === 'live')).toBe(true);
    expect(live.links().filter((l) => l.key === 'XYZ-2')).toHaveLength(3);
    const docs = await links(conn);
    expect(docs).toHaveLength(24);
    expect(docs.filter((d) => d.key === 'ABC-1')).toHaveLength(21);
  });

  it('keeps a key whole while it has a live link, even when its newest ended link is 91 days old', async () => {
    const { app, live, conn } = await build();
    await readyStore(app, 'jira-links', file([rawLink('OLD-1', 'live', 3_600_000, false), rawLink('OLD-1', 'e1', 91 * DAY, true)]));
    await live.settled();
    expect(live.links().filter((l) => l.key === 'OLD-1')).toHaveLength(2);
    expect(await links(conn)).toHaveLength(2);
  });

  it('drops a key with nothing live and a newest ended link 91 days old, from memory AND Mongo', async () => {
    const { app, live, conn } = await build();
    await readyStore(app, 'jira-links', file([rawLink('OLD-2', 'e1', 91 * DAY, true), rawLink('NEW-1', 'e1', DAY, true)]));
    await live.settled();
    expect(live.links().map((l) => l.key)).toEqual(['NEW-1']);
    expect((await links(conn)).map((d) => d.key)).toEqual(['NEW-1']);
  });

  it('caps suppressed at 1,000, oldest by seq out, and never touches the 5 neverLink pairs; a reload returns each kind in seq order', async () => {
    const { app, live, conn } = await build();
    const sup = Array.from({ length: 1001 }, (_v, i) => ({ key: 'PAY-1', sessionId: `s${i}` }));
    const never = Array.from({ length: 5 }, (_v, i) => ({ key: 'PAY-2', sessionId: `n${i}` }));
    await readyStore(app, 'jira-links', file([], sup, never));
    await live.settled();
    const s = await pairs(conn, 'suppressed');
    expect(s).toHaveLength(1000);
    expect(s[0].sessionId).toBe('s1');
    expect(s.some((p) => p.sessionId === 's0')).toBe(false);
    expect((await pairs(conn, 'neverLink')).map((p) => p.sessionId)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
    // A reload (what a restart does) comes back in seq order, from Mongo alone.
    await reloadFromMongo(app);
  });

  it('records a bad file as bad and starts empty and ready', async () => {
    const { app, live, conn } = await build(undefined, '{ not json');
    await app.get(MigrationService).whenReady('jira-links');
    expect(live.ready()).toBe(true);
    expect(live.links()).toEqual([]);
    const row = await conn.model<MigrationDoc>(MIGRATION_MODEL).findById('jira-links').lean();
    expect(row?.status).toBe('bad');
  });
});

describe('write-through failure', () => {
  it('answers added with Mongo down, holds the driver message in saveError, and writes the link once Mongo answers', async () => {
    const { app, live, conn } = await build();
    await readyStore(app, 'jira-links');
    await withMongoDown(app, async () => {
      expect(addBranch(live, 'PAY-1', 'b1')).toBe('added');
      await live.settled();
      expect(live.saveError()?.message).toEqual(expect.any(String));
      const res = await request(app.getHttpServer()).get('/api/jira/sessions').expect(200);
      expect(res.body.saveError.message).toEqual(expect.any(String));
    });
    await live.settled();
    expect((await links(conn)).map((d) => d.sessionId)).toEqual(['b1']);
    expect(live.saveError()).toBeNull();
  }, 20_000);
});

describe('boot with Mongo down', () => {
  it('refuses what needs the store with 503 until Mongo loads it, then serves without a restart', async () => {
    process.env.BM_AGENTS = 'on';
    const { app, live, good } = await build(UNREACHABLE);
    const body = { key: 'PAY-1', repo: '/work/pay', action: 'execute', assign: false, transitionId: null, mode: 'new', branch: 'pay-1-x', base: 'develop' };
    const post = (route: string, b: unknown) => request(app.getHttpServer()).post(`/api/agents/${route}`).set('content-type', 'application/json').send(JSON.stringify(b));
    expect(live.ready()).toBe(false);
    for (const [route, b] of [
      ['dispatch-jira', body],
      ['jira-link', { key: 'PAY-1', sessionId: 'sess-1' }],
      ['jira-unlink', { key: 'PAY-1', sessionId: 'sess-1' }]
    ] as const) {
      const res = await post(route, b);
      expect([route, res.status, res.body]).toEqual([route, 503, { error: 'database unavailable' }]);
    }
    expect((await request(app.getHttpServer()).get('/api/jira/sessions')).status).toBe(503);
    const status = await request(app.getHttpServer()).get('/api/jira').expect(200);
    expect(status.body.live).toEqual({});
    const fetched = jest.spyOn(global, 'fetch');
    await app.get(JiraLiveReconciler).tick();
    expect(fetched).not.toHaveBeenCalled();

    process.env.BM_MONGO_URL = good; // DbStateService's background reopen picks this up
    await Promise.race([app.get(MigrationService).whenReady('jira-links'), new Promise((_r, rej) => setTimeout(() => rej(new Error('never ready')), 10_000))]);
    expect(live.ready()).toBe(true);
    expect((await request(app.getHttpServer()).get('/api/jira/sessions')).status).toBe(200);
    expect((await post('jira-unlink', { key: 'PAY-1', sessionId: 'sess-1' })).status).not.toBe(503);
  }, 30_000);
});
