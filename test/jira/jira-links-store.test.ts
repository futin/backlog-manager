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
import type { JiraLinkPairDoc, JiraPairKind } from '../../server/src/jira/jira-links.schemas';
import { JiraLinksRepository } from '../../server/src/jira/links.repository';
import { JiraLiveService } from '../../server/src/jira/live.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import type { JiraLink } from '../../shared/types';
import { listenLoopback } from '../helpers/app';
import { readyStore, testMongoUrl, withMongoDown } from '../helpers/mongo';
import { mongoProxy, setGeneralLimit } from '../helpers/mongo-proxy';
import { makeRegistry } from '../helpers/store';

/**
 * The link store on Mongo (Task 7b): `jiraLinks` and `jiraLinkPairs`, loaded once at the import's step 5 and written through after every change. Memory stays the
 * truth, so what these cases assert on Mongo is what a RESTART would load: the retention rules applied to an imported file, the pair caps in `seq` order, a down
 * Mongo that costs nothing but `saveError`, and a boot with no Mongo at all that refuses what needs the store until it loads — without a restart.
 */

const UNREACHABLE = 'mongodb://127.0.0.1:1/x?directConnection=true';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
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

const links = (conn: Connection) => conn.model<JiraLink>(JIRA_LINK_MODEL).find().lean();
const pairs = (conn: Connection, kind: JiraPairKind) => conn.model<JiraLinkPairDoc>(JIRA_LINK_PAIR_MODEL).find({ kind }).sort({ seq: 1 }).lean();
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
    // Which 20: the newest. e0–e4 ended earliest (`(30 - i)` minutes before the others), so they are the five retention drops — from memory and from Mongo.
    const oldest = ['e0', 'e1', 'e2', 'e3', 'e4'];
    expect(kept.filter((l) => oldest.includes(l.sessionId ?? ''))).toEqual([]);
    expect(docs.filter((d) => oldest.includes(d.sessionId as string))).toEqual([]);
    expect(kept.filter((l) => l.sessionId?.startsWith('e'))).toHaveLength(20);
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
    // Jira is unconfigured here (test/helpers/env.ts): the payload stays the unconfigured one, its `configUnreadable` null, whatever the stores say.
    const status = await request(app.getHttpServer()).get('/api/jira').expect(200);
    expect(status.body).toMatchObject({ configured: false, configUnreadable: null, live: {} });
    // Make the tick WANT to act (something live, the agents on): only the not-loaded gate then stands between it and the dashboard fetch and the `end` verdicts.
    jest.spyOn(live, 'hasLive').mockReturnValue(true);
    const fetched = jest.spyOn(global, 'fetch');
    const unreachable = jest.spyOn(live, 'markUnreachable');
    await app.get(JiraLiveReconciler).tick();
    expect(fetched).not.toHaveBeenCalled();
    expect(unreachable).not.toHaveBeenCalled();
    jest.mocked(live.hasLive).mockRestore();

    process.env.BM_MONGO_URL = good; // DbStateService's background reopen picks this up
    await Promise.race([app.get(MigrationService).whenReady('jira-links'), new Promise((_r, rej) => setTimeout(() => rej(new Error('never ready')), 10_000))]);
    expect(live.ready()).toBe(true);
    expect((await request(app.getHttpServer()).get('/api/jira/sessions')).status).toBe(200);
    expect((await post('jira-unlink', { key: 'PAY-1', sessionId: 'sess-1' })).status).not.toBe(503);
  }, 30_000);
});

describe('round trip through real Mongo', () => {
  it('reloads every field of a live and an ended link and one pair of each kind, equal to what was written', async () => {
    const first = await build();
    await readyStore(first.app, 'jira-links');
    const full: JiraLink = {
      key: 'PAY-7',
      sessionId: 'sess-full',
      how: 'run',
      action: 'review',
      name: 'Review PAY-7',
      repo: '/work/pay',
      branch: 'pay-7-fix',
      surface: 'dashboard',
      model: 'opus',
      effort: 'high',
      snapshot: { summary: 'Fix the thing', type: 'Bug', parentKey: 'PAY-1' },
      startedAt: iso(HOUR),
      endedAt: null,
      endReason: null,
      quietSince: iso(HOUR / 4),
      reattachedAt: iso(HOUR / 2),
      skillAtSpawn: { name: 'Deep review', group: 'review' },
      triggerOnly: true
    };
    const { triggerOnly: _t, ...rest } = full;
    const ended: JiraLink = { ...rest, key: 'PAY-8', sessionId: 'sess-ended', startedAt: iso(3 * HOUR), endedAt: iso(2 * HOUR), endReason: 'idle', quietSince: null, reattachedAt: null };
    // A `run` link is written by confirm(), whose reservation dance is not what is under test; push the entries and persist() so the bytes go the way every
    // change goes: retain, then WriteThrough, then the repository's bulkWrite.
    const inner = first.live as unknown as { entries: JiraLink[]; persist(): void };
    inner.entries.push(full, ended);
    addBranch(first.live, 'PAY-9', 'sess-sup');
    first.live.unlink('PAY-9', 'sess-sup');
    first.live.markNeverLink('PAY-6', 'sess-never');
    inner.persist();
    await first.live.settled();
    expect(first.live.saveError()).toBeNull();

    const second = await build(first.good);
    await second.app.get(MigrationService).whenReady('jira-links');
    expect(second.live.ready()).toBe(true);
    const byId = (a: JiraLink, b: JiraLink): number => a.sessionId!.localeCompare(b.sessionId!);
    expect([...second.live.links()].sort(byId)).toEqual([ended, full].sort(byId));
    const loaded = await second.app.get(JiraLinksRepository).loadAll();
    expect(loaded.suppressed).toEqual([{ key: 'PAY-9', sessionId: 'sess-sup', seq: expect.any(Number) }]);
    expect(loaded.neverLink).toEqual([{ key: 'PAY-6', sessionId: 'sess-never', seq: expect.any(Number) }]);
    expect(second.live.isSuppressed('PAY-9', 'sess-sup')).toBe(true);
    expect(second.live.isNeverLink('PAY-6', 'sess-never')).toBe(true);
  }, 30_000);
});

describe('after a lost volume (bug #757)', () => {
  it('resync sends every link and pair memory holds back to Mongo once its documents are gone under a running app', async () => {
    const { app, live, conn } = await build();
    await readyStore(app, 'jira-links');
    addBranch(live, 'PAY-1', 'sess-a');
    addBranch(live, 'PAY-2', 'sess-b');
    addBranch(live, 'PAY-9', 'sess-sup');
    live.unlink('PAY-9', 'sess-sup');
    live.markNeverLink('PAY-6', 'sess-never');
    await live.settled();
    const before = await app.get(JiraLinksRepository).loadAll();
    expect(before.links).toHaveLength(2);

    await conn.model(JIRA_LINK_MODEL).deleteMany({});
    await conn.model(JIRA_LINK_PAIR_MODEL).deleteMany({});
    expect((await app.get(JiraLinksRepository).loadAll()).links).toEqual([]);

    await live.resync();
    const after = await app.get(JiraLinksRepository).loadAll();
    const byId = (l: JiraLink) => `${l.key}/${l.sessionId}`;
    expect(after.links.map(byId).sort()).toEqual(before.links.map(byId).sort());
    expect(after.suppressed).toEqual(before.suppressed);
    expect(after.neverLink).toEqual(before.neverLink);
  });

  it('a resend that fails rejects, so the repair records nothing', async () => {
    const { app, live } = await build();
    await readyStore(app, 'jira-links');
    addBranch(live, 'PAY-1', 'sess-a');
    await live.settled();
    jest.spyOn(app.get(JiraLinksRepository), 'upsertLinks').mockRejectedValue(new Error('boom'));
    await expect(live.resync()).rejects.toThrow('boom');
  });

  it('a link or a pair written after the loss and then dropped, whose remove failed, is gone from Mongo after the resend (#879)', async () => {
    const { app, live, conn } = await build();
    await readyStore(app, 'jira-links');
    const repo = app.get(JiraLinksRepository);
    const inner = live as unknown as { neverLink: unknown[]; persist(): void };
    addBranch(live, 'PAY-1', 'sess-a');
    live.markNeverLink('PAY-6', 'sess-never');
    await live.settled();
    expect(await links(conn)).toHaveLength(1);
    expect(await pairs(conn, 'neverLink')).toHaveLength(1);

    const failed = [
      jest.spyOn(repo, 'removeLinks').mockRejectedValueOnce(new Error('boom')),
      jest.spyOn(repo, 'removePairs').mockRejectedValueOnce(new Error('boom'))
    ];
    live.unlink('PAY-1', 'sess-a');
    inner.neverLink.splice(0);
    inner.persist();
    await live.settled();
    for (const f of failed) expect(f).toHaveBeenCalled();

    await live.resync();
    expect(await links(conn)).toEqual([]);
    expect(await pairs(conn, 'neverLink')).toEqual([]);
  });

  // The limit goes through five calls before the driver sees it, so this asks the driver: a write slower than the general limit lands only if it arrived.
  it('a resend slower than the general limit lands with the limit it is given, and a live write keeps the general one (#879)', async () => {
    const proxy = await mongoProxy(freshUrl());
    const restoreLimit = setGeneralLimit(1_000);
    try {
      const { app, live, conn } = await build(proxy.url);
      await readyStore(app, 'jira-links');
      addBranch(live, 'PAY-1', 'sess-a');
      addBranch(live, 'PAY-9', 'sess-sup');
      live.unlink('PAY-9', 'sess-sup');
      live.markNeverLink('PAY-6', 'sess-never');
      await live.settled();
      expect(live.saveError()).toBeNull();
      await conn.model(JIRA_LINK_MODEL).deleteMany({});
      await conn.model(JIRA_LINK_PAIR_MODEL).deleteMany({});

      proxy.slow('update', 1_500);
      await live.resync(20_000);
      expect((await links(conn)).map((l) => l.key)).toEqual(['PAY-1']);
      expect(await pairs(conn, 'suppressed')).toHaveLength(1);
      expect(await pairs(conn, 'neverLink')).toHaveLength(1);

      addBranch(live, 'PAY-2', 'sess-b');
      await live.settled();
      expect(live.saveError()).not.toBeNull();
    } finally {
      restoreLimit();
      await Promise.all(apps.splice(0).map((a) => a.close()));
      await proxy.close();
    }
  }, 30_000);
});
