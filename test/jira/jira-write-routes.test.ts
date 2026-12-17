import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Connection } from 'mongoose';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { JiraClient } from '../../server/src/jira/jira.client';
import { JiraConfigRepository } from '../../server/src/jira/jira-config.repository';
import { MigrationService } from '../../server/src/database/migration.service';
import { JiraLiveService } from '../../server/src/jira/live.service';
import { JiraPollerService } from '../../server/src/jira/poller.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import type { JiraStatusPayload } from '../../shared/types';
import { listenLoopback } from '../helpers/app';
import { readyStore, testMongoUrl, withMongoDown } from '../helpers/mongo';
import { FakeJira, makeRawIssue } from '../helpers/jira';
import { makeRegistry } from '../helpers/store';

/**
 * Jira phase 2 — the three write routes under `/api/jira` over the real `AppModule` (spec §5 and §8; Review Focus 1 and 2).
 *
 * The same shape as `test/jira/jira-routes.test.ts`: one app per describe, because the configuration IS the describe (the fake's switches and the `jira.json` the
 * poller boots against must be in place before `app.init()`), every app on a `JiraClient` over a fake `fetch`, so nothing here reaches a real Jira.
 */

const EMAIL = 'ada@example.com';
const TOKEN = 't0k3n-SECRET';
const KEYS = ['BM_JIRA_SITE', 'BM_JIRA_EMAIL', 'BM_JIRA_TOKEN', 'BM_JIRA_FILE', 'BM_MONGO_URL'] as const;
const SKILL = { name: 'Review', prompt: 'Review {key}: {summary}' };
const BOARD = { name: 'Payments', roots: ['PAY-120'], queries: [], interval: '1m' };

let saved: Record<string, string | undefined>;
let dir: string;
let file: string;
/** A database of its own per case that boots from a file: the import records a store once per database. */
let dbN = 0;
let fake: FakeJira;
let app: INestApplication;
let poller: JiraPollerService;

function configure(on: boolean): void {
  process.env.BM_JIRA_SITE = on ? 'acme.atlassian.net' : '';
  process.env.BM_JIRA_EMAIL = on ? EMAIL : '';
  process.env.BM_JIRA_TOKEN = on ? TOKEN : '';
}

const EMPTY = { boards: [], repos: {}, repoDefaults: {}, skills: [], builtinModels: {} };
const config = () => app.get(JiraConfigRepository).read();
/** Nothing was written: the Jira settings still read as the empty ones every describe starts from. */
const untouched = async (): Promise<void> => expect(await config()).toEqual(EMPTY);

/**
 * A fresh fake per describe. `content` is written to this describe's own `jira.json`, which the first boot IMPORTS (a case that needs the file path to be
 * real: the refused import); every other describe leaves `BM_JIRA_FILE` at the suite default, which holds no file, and starts from the empty settings.
 */
function prepare(name: string, opts: { on?: boolean; content?: string } = {}): void {
  configure(opts.on ?? true);
  file = join(dir, `${name}.json`);
  // Every describe starts from the suite's own file path and database; only a describe with `content` moves off them.
  process.env.BM_JIRA_FILE = saved.BM_JIRA_FILE;
  process.env.BM_MONGO_URL = saved.BM_MONGO_URL;
  if (opts.content !== undefined) {
    process.env.BM_JIRA_FILE = file;
    writeFileSync(file, opts.content);
    const url = new URL(testMongoUrl());
    url.pathname = `${url.pathname}-w${dbN++}`;
    process.env.BM_MONGO_URL = url.toString();
  }
  fake = new FakeJira();
  fake.issues.set('PAY-120', makeRawIssue({ key: 'PAY-120', fields: { issuetype: { name: 'Epic', hierarchyLevel: 1, subtask: false } } }));
}

async function build(): Promise<void> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(makeRegistry([]))
    .overrideProvider(JiraClient)
    .useValue(new JiraClient(fake.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  // A suite file's cases share one database, so a describe that boots from no file starts from the empty settings; one that boots from a file lets its import run.
  if (process.env.BM_JIRA_FILE === file) {
    await app.get<Connection>(getConnectionToken()).asPromise();
    await app.get(MigrationService).run();
  }
  else await readyStore(app, 'jira', {});
  await readyStore(app, 'jira-links');
  await listenLoopback(app);
  poller = app.get(JiraPollerService);
  await poller.tick();
}

beforeAll(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), 'bm-jira-write-'));
});

afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: unknown) =>
  request(app.getHttpServer()).post(`/api/jira${path}`).set('content-type', 'application/json').send(JSON.stringify(body));
const status = async (): Promise<JiraStatusPayload> => (await request(app.getHttpServer()).get('/api/jira').expect(200)).body;
/** Board searches only: the mentions check (its own `comment ~` JQL) runs at once after boot, with no board saved (Jira › Mentions spec "Poller arming"). */
const searches = () =>
  fake.calls
    .filter((c) => c.url.endsWith('/search/jql'))
    .map((c) => (c.body as { jql: string }).jql)
    .filter((jql) => !jql.startsWith('comment ~ '));

describe('the guard, on all eight config routes and the two sweeps', () => {
  beforeAll(async () => {
    prepare('guard');
    await build();
  });
  afterAll(() => app.close());

  it.each([['/boards'], ['/boards/delete'], ['/boards/sweep'], ['/sweep'], ['/repos'], ['/repo-defaults'], ['/skills'], ['/skills/delete'], ['/skills/order'], ['/builtin-models']])(
    'POST %s with no content type is 403, and nothing is written',
    async (path) => {
      await request(app.getHttpServer()).post(`/api/jira${path}`).send('{}').expect(403);
      await untouched();
    }
  );

  it.each([['/boards'], ['/boards/delete'], ['/boards/sweep'], ['/sweep'], ['/repos'], ['/repo-defaults'], ['/skills'], ['/skills/delete'], ['/skills/order'], ['/builtin-models']])('POST %s from another origin is 403', async (path) => {
    await post(path, {}).set('origin', 'http://evil.test').expect(403);
    await untouched();
  });

  it.each([['/boards'], ['/boards/delete'], ['/boards/sweep'], ['/sweep'], ['/repos'], ['/repo-defaults'], ['/skills'], ['/skills/delete'], ['/skills/order'], ['/builtin-models']])(
    'POST %s to a Host the allowlist does not know is 403',
    async (path) => {
      await post(path, {}).set('host', 'evil.example:4322').expect(403);
      await untouched();
    }
  );
});

describe('unconfigured', () => {
  beforeAll(async () => {
    prepare('unconfigured', { on: false });
    await build();
  });
  afterAll(() => app.close());

  it.each([
    ['/boards', { name: '' }],
    ['/boards/delete', {}],
    ['/boards/sweep', {}],
    ['/repos', { project: 'pay', paths: [] }],
    ['/repo-defaults', { path: '', base: null, namePattern: null }],
    ['/skills', { name: '', prompt: 'p' }],
    ['/skills/delete', {}],
    ['/skills/order', { ids: 'x' }],
    ['/builtin-models', { builtin: 'reply', model: null, effort: null }]
  ])('answers a malformed POST %s with its 400 before the 503', async (path, body) => {
    await post(path, body).expect(400);
  });

  it.each([
    ['/boards', BOARD],
    ['/boards/delete', { id: 'b_0123abcd' }],
    ['/boards/sweep', { id: 'b_0123abcd' }],
    ['/repos', { project: 'PAY', paths: ['/a/b'] }],
    ['/repo-defaults', { path: '/a/b', base: 'develop', namePattern: null }],
    ['/skills', SKILL],
    ['/skills/delete', { id: 's_0123abcd' }],
    ['/skills/order', { ids: [] }],
    ['/builtin-models', { builtin: 'execute', model: 'opus', effort: null }]
  ])('answers a valid POST %s with 503 Jira is not configured, and writes nothing', async (path, body) => {
    expect((await post(path, body).expect(503)).body).toEqual({ error: 'Jira is not configured' });
    await untouched();
    expect(fake.calls).toEqual([]);
  });
});

describe('configured, against a healthy Jira', () => {
  beforeAll(async () => {
    prepare('healthy');
    await build();
  });
  afterAll(() => app.close());

  it('POST /boards creates a board: 200, a minted id, listed by GET /api/jira, and swept before the answer', async () => {
    expect(searches()).toEqual([]);
    const res = await post('/boards', BOARD).expect(200);
    expect(res.body).toEqual({ ...BOARD, id: expect.stringMatching(/^b_[0-9a-f]{8}$/) });
    expect(searches().some((jql) => jql.includes('PAY-120'))).toBe(true);
    const body = await status();
    expect(body.boards).toEqual([expect.objectContaining({ id: res.body.id, name: 'Payments', polledAt: expect.any(String) })]);
    expect((await config()).boards).toEqual([res.body]);
  });

  it('an interval of off still has a polledAt right after the 200', async () => {
    const res = await post('/boards', { ...BOARD, name: 'Quiet', interval: 'off' }).expect(200);
    const board = (await status()).boards.find((b) => b.id === res.body.id);
    expect(board).toMatchObject({ name: 'Quiet', interval: 'off', polledAt: expect.any(String) });
  });

  it('updates a board it holds, keeping its id', async () => {
    const created = (await post('/boards', { ...BOARD, name: 'Before' }).expect(200)).body;
    const updated = await post('/boards', { ...BOARD, id: created.id, name: 'After' }).expect(200);
    expect(updated.body).toEqual({ ...created, name: 'After' });
    expect((await status()).boards.filter((b) => b.id === created.id)).toHaveLength(1);
  });

  it.each([['b_0123abcd'], ['x']])('POST /boards updating the id %s is 404 unknown board', async (id) => {
    expect((await post('/boards', { ...BOARD, id }).expect(404)).body).toEqual({ error: 'unknown board' });
  });

  it('POST /boards with a non-string id is 400 naming id', async () => {
    const res = await post('/boards', { ...BOARD, id: 7 }).expect(400);
    expect(res.body.error).toContain('id');
  });

  it('POST /boards with name "" is 400 naming name', async () => {
    const res = await post('/boards', { ...BOARD, name: '' }).expect(400);
    expect(res.body.error).toContain('name');
  });

  it('POST /boards/delete removes a board, answers { ok: true }, and a second delete is 404', async () => {
    const created = (await post('/boards', { ...BOARD, name: 'Doomed' }).expect(200)).body;
    expect((await post('/boards/delete', { id: created.id }).expect(200)).body).toEqual({ ok: true });
    expect((await status()).boards.some((b) => b.id === created.id)).toBe(false);
    expect((await post('/boards/delete', { id: created.id }).expect(404)).body).toEqual({ error: 'unknown board' });
  });

  describe('POST /boards/sweep', () => {
    it('sweeps the named board before answering — an off board included — and writes nothing to the settings', async () => {
      const created = (await post('/boards', { ...BOARD, name: 'Manual', interval: 'off' }).expect(200)).body;
      const before = (await status()).boards.find((b) => b.id === created.id)?.polledAt;
      const configBefore = await config();
      const searchesBefore = searches().length;
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect((await post('/boards/sweep', { id: created.id }).expect(200)).body).toEqual({ ok: true });
      expect(searches().slice(searchesBefore).some((jql) => jql.includes('PAY-120'))).toBe(true);
      const after = (await status()).boards.find((b) => b.id === created.id)?.polledAt;
      expect(Date.parse(after as string)).toBeGreaterThan(Date.parse(before as string));
      expect(await config()).toEqual(configBefore);
    });

    it.each([['b_0123abcd'], ['x']])('the id %s, which the file does not hold, is 404 unknown board and asks Jira nothing', async (id) => {
      const callsBefore = fake.calls.length;
      expect((await post('/boards/sweep', { id }).expect(404)).body).toEqual({ error: 'unknown board' });
      expect(fake.calls.length).toBe(callsBefore);
    });

  });

  // One sentence for the three routes that name a stored entry (#824), down to a request with no body at all.
  describe.each([['/boards/delete'], ['/boards/sweep'], ['/skills/delete']])('POST %s without an id', (path) => {
    it.each([[undefined], [{}], [{ id: '' }], [{ id: 3 }]])('%j is 400 id must be a non-empty string', async (body) => {
      const res = await (body === undefined ? request(app.getHttpServer()).post(`/api/jira${path}`).set('content-type', 'application/json') : post(path, body)).expect(400);
      expect(res.body).toEqual({ error: 'id must be a non-empty string' });
    });
  });

  describe('builtin-models', () => {
    it('POST /builtin-models stores a pair, answers it as stored, and GET /api/jira ships it; a second built-in leaves the first intact', async () => {
      const res = await post('/builtin-models', { builtin: 'execute', model: 'opus', effort: null }).expect(200);
      expect(res.body).toEqual({ builtin: 'execute', model: 'opus' });
      expect((await status()).builtinModels).toEqual({ execute: { model: 'opus' } });
      await post('/builtin-models', { builtin: 'review', model: 'haiku', effort: 'low' }).expect(200);
      expect((await status()).builtinModels).toEqual({ execute: { model: 'opus' }, review: { model: 'haiku', effort: 'low' } });
      expect((await config()).builtinModels).toEqual({ execute: { model: 'opus' }, review: { model: 'haiku', effort: 'low' } });
    });

    it('both null deletes the entry and answers just the built-in', async () => {
      await post('/builtin-models', { builtin: 'execute', model: 'opus', effort: null }).expect(200);
      await post('/builtin-models', { builtin: 'review', model: 'haiku', effort: 'low' }).expect(200);
      const res = await post('/builtin-models', { builtin: 'execute', model: null, effort: null }).expect(200);
      expect(res.body).toEqual({ builtin: 'execute' });
      expect((await status()).builtinModels).toEqual({ review: { model: 'haiku', effort: 'low' } });
      await post('/builtin-models', { builtin: 'review', model: null, effort: null }).expect(200);
      expect((await status()).builtinModels).toEqual({});
    });

    it('is 400 for reply and for a model outside the list, with nothing stored', async () => {
      await post('/builtin-models', { builtin: 'execute', model: null, effort: null }).expect(200);
      await post('/builtin-models', { builtin: 'review', model: null, effort: null }).expect(200);
      expect((await post('/builtin-models', { builtin: 'reply', model: 'opus', effort: null }).expect(400)).body.error).toBe('builtin must be execute, context or review');
      expect((await post('/builtin-models', { builtin: 'execute', model: 'gpt-4', effort: null }).expect(400)).body.error).toBe('model must be one of opus, sonnet, haiku, fable');
      expect((await status()).builtinModels).toEqual({});
    });
  });

  describe('skills', () => {
    const skillsOnDisk = async (): Promise<unknown[]> => (await config()).skills;

    it('POST /skills creates a skill: 200, a minted s_ id, trimmed, read back by GET /api/jira, and the poller is not asked to sweep', async () => {
      const before = searches().length;
      const res = await post('/skills', { name: '  Review  ', prompt: '  Review {key}  ' }).expect(200);
      expect(res.body).toEqual({ id: expect.stringMatching(/^s_[0-9a-f]{8}$/), name: 'Review', prompt: 'Review {key}', group: 'run' });
      expect(await skillsOnDisk()).toContainEqual(res.body);
      expect((await status()).skills).toContainEqual(res.body);
      expect(searches().length).toBe(before);
    });

    it('updates a skill it holds, keeping its id, and answers the stored skill', async () => {
      const created = (await post('/skills', SKILL).expect(200)).body;
      const updated = await post('/skills', { id: created.id, name: 'After', prompt: 'New' }).expect(200);
      expect(updated.body).toEqual({ id: created.id, name: 'After', prompt: 'New', group: 'run' });
      expect((await status()).skills.filter((s) => s.id === created.id)).toEqual([updated.body]);
    });

    it.each([['s_0123abcd'], ['x']])('POST /skills updating the id %s is 404 unknown skill', async (id) => {
      expect((await post('/skills', { ...SKILL, id }).expect(404)).body).toEqual({ error: 'unknown skill' });
    });

    it('POST /skills with a model outside the list is 400 naming the allowed ones, and a valid pair round-trips', async () => {
      expect((await post('/skills', { ...SKILL, model: 'gpt-4' }).expect(400)).body.error).toBe('model must be one of opus, sonnet, haiku, fable');
      const res = await post('/skills', { ...SKILL, model: 'haiku', effort: 'low' }).expect(200);
      expect(res.body).toMatchObject({ model: 'haiku', effort: 'low' });
    });

    it('POST /skills with a non-string id is 400 naming id', async () => {
      expect((await post('/skills', { ...SKILL, id: 7 }).expect(400)).body.error).toContain('id');
    });

    it.each([
      ['empty', ''],
      ['blank', '   '],
      ['61 characters', 'x'.repeat(61)]
    ])('POST /skills with a name that is %s is 400 naming name', async (_label, name) => {
      expect((await post('/skills', { ...SKILL, name }).expect(400)).body.error).toContain('name');
    });

    it.each([
      ['empty', ''],
      ['2 001 characters', 'x'.repeat(2001)]
    ])('POST /skills with a prompt that is %s is 400 naming prompt', async (_label, prompt) => {
      expect((await post('/skills', { ...SKILL, prompt }).expect(400)).body.error).toContain('prompt');
    });

    it('accepts a name of exactly 60 and a prompt of exactly 2 000', async () => {
      const res = await post('/skills', { name: 'x'.repeat(60), prompt: 'y'.repeat(2000) }).expect(200);
      expect(res.body.name).toHaveLength(60);
      expect(res.body.prompt).toHaveLength(2000);
    });

    it('POST /skills/delete removes a skill, answers { ok: true }, and a second delete is 404 unknown skill', async () => {
      const created = (await post('/skills', SKILL).expect(200)).body;
      expect((await post('/skills/delete', { id: created.id }).expect(200)).body).toEqual({ ok: true });
      expect((await status()).skills.some((s) => s.id === created.id)).toBe(false);
      expect((await post('/skills/delete', { id: created.id }).expect(404)).body).toEqual({ error: 'unknown skill' });
    });

    it('a board id sent to /skills/delete is 404 unknown skill, and the board survives', async () => {
      const board = (await post('/boards', BOARD).expect(200)).body;
      expect((await post('/skills/delete', { id: board.id }).expect(404)).body).toEqual({ error: 'unknown skill' });
      expect((await status()).boards.some((b) => b.id === board.id)).toBe(true);
    });

    // This block's jira.json is shared with every case above, which leave skills behind — so each case orders the WHOLE stored list, never only its own.
    it('POST /skills/order stores the whole list in the order sent, answers { ok: true }, and GET /api/jira reads it back', async () => {
      await post('/skills', SKILL).expect(200);
      await post('/skills', { name: 'Second', prompt: 'Second {key}' }).expect(200);
      const ids = (await status()).skills.map((s) => s.id);
      expect(ids.length).toBeGreaterThanOrEqual(2);
      const reversed = [...ids].reverse();
      expect((await post('/skills/order', { ids: reversed }).expect(200)).body).toEqual({ ok: true });
      expect((await status()).skills.map((s) => s.id)).toEqual(reversed);
    });

    it('POST /skills/order over a mixed run, review, run list reorders it and round-trips the groups', async () => {
      const before = (await status()).skills.map((s) => s.id);
      const mk = async (name: string, group: string) => (await post('/skills', { name, prompt: `${name} {key}`, group }).expect(200)).body.id as string;
      const [a, b, c] = [await mk('MixA', 'run'), await mk('MixB', 'review'), await mk('MixC', 'run')];
      const order = [c, b, ...before, a];
      expect((await post('/skills/order', { ids: order }).expect(200)).body).toEqual({ ok: true });
      const read = (await status()).skills;
      expect(read.map((s) => s.id)).toEqual(order);
      expect(read.filter((s) => [a, b, c].includes(s.id)).map((s) => s.group)).toEqual(['run', 'review', 'run']);
    });

    it('POST /skills with a bad group is 400 group must be run or review and the settings are unchanged', async () => {
      const before = await config();
      expect((await post('/skills', { ...SKILL, group: 'nope' }).expect(400)).body).toEqual({ error: 'group must be run or review' });
      expect(await config()).toEqual(before);
    });

    it('POST /skills/order missing a stored id is 409 saying the list changed, and nothing moves', async () => {
      const ids = (await status()).skills.map((s) => s.id);
      const res = await post('/skills/order', { ids: ids.slice(1).reverse() }).expect(409);
      expect(res.body).toEqual({ error: 'the skill list changed since this page loaded — reload and try again; nothing was written' });
      expect((await status()).skills.map((s) => s.id)).toEqual(ids);
    });

    it('POST /skills/order with an id twice is 400 naming it', async () => {
      expect((await post('/skills/order', { ids: ['s_0123abcd', 's_0123abcd'] }).expect(400)).body).toEqual({ error: 'ids holds s_0123abcd twice' });
    });
  });

  it('POST /repos stores one spelling, and an empty list removes the key', async () => {
    const res = await post('/repos', { project: 'PAY', paths: ['~/x/'] }).expect(200);
    expect(res.body).toEqual({ project: 'PAY', paths: [`${homedir()}/x`] });
    expect((await status()).repos).toEqual({ PAY: [`${homedir()}/x`] });
    expect((await post('/repos', { project: 'PAY', paths: [] }).expect(200)).body).toEqual({ project: 'PAY', paths: [] });
    expect((await status()).repos).not.toHaveProperty('PAY');
  });

  describe('POST /repo-defaults', () => {
    const MAPPED = '/work/pay';
    const defaults = (path: string, base: string | null, namePattern: string | null) => post('/repo-defaults', { path, base, namePattern });
    const stored = async () => await config();

    beforeAll(async () => {
      await post('/repos', { project: 'PAY', paths: [MAPPED] }).expect(200);
    });

    it('echoes the path normalised and the values as stored, null for unset, and the status payload carries them', async () => {
      const res = await defaults(`${MAPPED}/`, 'develop', null).expect(200);
      expect(res.body).toEqual({ path: MAPPED, base: 'develop', namePattern: null });
      expect((await stored()).repoDefaults).toEqual({ [MAPPED]: { base: 'develop' } });
      expect((await status()).repoDefaults).toEqual({ [MAPPED]: { base: 'develop' } });
      const both = await defaults(MAPPED, 'release/1', 'feature/{key}-{slug}').expect(200);
      expect(both.body).toEqual({ path: MAPPED, base: 'release/1', namePattern: 'feature/{key}-{slug}' });
      expect((await status()).repoDefaults).toEqual({ [MAPPED]: { base: 'release/1', namePattern: 'feature/{key}-{slug}' } });
    });

    it('both null deletes the path\'s entry, and every other entry survives', async () => {
      await defaults(MAPPED, 'develop', null).expect(200);
      expect((await defaults(MAPPED, null, null).expect(200)).body).toEqual({ path: MAPPED, base: null, namePattern: null });
      expect((await status()).repoDefaults).toEqual({});
      expect((await status()).repos).toEqual({ PAY: [MAPPED] });
    });

    it.each([
      ['no path', { base: null, namePattern: null }, 'path is required'],
      ['a blank path', { path: ' ', base: null, namePattern: null }, 'path is required'],
      ['a base that is a number', { path: MAPPED, base: 7, namePattern: null }, 'base must be a string or null'],
      ['a pattern that is a number', { path: MAPPED, base: null, namePattern: 7 }, 'namePattern must be a string or null'],
      ['a base with a space', { path: MAPPED, base: 'a b', namePattern: null }, 'base may hold only A-Z a-z 0-9 . _ / -'],
      ['an empty base', { path: MAPPED, base: '', namePattern: null }, 'base is empty'],
      ['a pattern with no key', { path: MAPPED, base: null, namePattern: '{slug}' }, 'namePattern renders as sample-slug, which does not carry ABC-1']
    ])('400 for %s: %j', async (_label, body, error) => {
      expect((await post('/repo-defaults', body).expect(400)).body).toEqual({ error });
    });

    it('400 <path> is not mapped for a path in no project\'s list, and writes nothing', async () => {
      const before = await config();
      expect((await defaults('/work/elsewhere', 'develop', null).expect(400)).body).toEqual({ error: '/work/elsewhere is not mapped' });
      expect(await config()).toEqual(before);
    });

    it('does not check that the base exists — it may live only on origin', async () => {
      await defaults(MAPPED, 'only-on-origin', null).expect(200);
    });
  });

  it('POST /repos tells the live service the mapping changed — once per save, never for a refused one (so the reconciler can arm)', async () => {
    const spy = jest.spyOn(app.get(JiraLiveService), 'reposChanged');
    await post('/repos', { project: 'PAY', paths: ['/a/b'] }).expect(200);
    expect(spy).toHaveBeenCalledTimes(1);
    await post('/repos', { project: 'PAY', paths: ['/a/../b'] }).expect(400);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('POST /repos with an unnormalised path is 400', async () => {
    const res = await post('/repos', { project: 'PAY', paths: ['/a/../b'] }).expect(400);
    expect(res.body.error).toContain('/a/../b');
  });
});

describe('configured, the boot unanswered (Review Focus 1)', () => {
  beforeAll(async () => {
    prepare('boot-down');
    fake.failNext = (call) => (call.url.endsWith('/myself') ? 'transport' : null);
    await build();
  });
  afterAll(() => app.close());

  it('a save answers 200 with the board, which reads polledAt: null, rather than hanging or answering 503', async () => {
    const res = await post('/boards', BOARD).expect(200);
    const board = (await status()).boards.find((b) => b.id === res.body.id);
    expect(board).toMatchObject({ name: 'Payments', polledAt: null });
  });
});

describe('configured, access unauthorized (§8)', () => {
  beforeAll(async () => {
    prepare('unauthorized');
    fake.unauthorized = true;
    await build();
  });
  afterAll(() => app.close());

  it('config writes stay open: a board create is still 200', async () => {
    const res = await post('/boards', BOARD).expect(200);
    expect(res.body.id).toMatch(/^b_[0-9a-f]{8}$/);
    expect((await status()).access).toBe('unauthorized');
  });

  it('and so is a skill create', async () => {
    const res = await post('/skills', SKILL).expect(200);
    expect(res.body.id).toMatch(/^s_[0-9a-f]{8}$/);
  });
});

describe('configured, a jira.json that does not parse (Review Focus 2)', () => {
  const BROKEN = '{ "boards": [';
  const REFUSAL = () => `${file} cannot be imported: does not parse as JSON — fix the file and restart; nothing was written`;

  beforeAll(async () => {
    prepare('broken', { content: BROKEN });
    await build();
  });
  afterAll(() => app.close());

  it.each([
    ['/boards', BOARD],
    ['/boards/delete', { id: 'b_0123abcd' }],
    ['/boards/sweep', { id: 'b_0123abcd' }],
    ['/repos', { project: 'PAY', paths: ['/a/b'] }],
    ['/repo-defaults', { path: '/a/b', base: 'develop', namePattern: null }],
    ['/skills', SKILL],
    ['/skills', { ...SKILL, id: 's_0123abcd' }],
    ['/skills/delete', { id: 's_0123abcd' }],
    ['/skills/order', { ids: ['s_0123abcd'] }]
  ])('POST %s is 503 with the import copy naming the file, and leaves the file byte-identical', async (path, body) => {
    const res = await post(path, body).expect(503);
    expect(res.body.error).toBe(REFUSAL());
    expect(readFileSync(file, 'utf8')).toBe(BROKEN);
  });

  it('GET /api/jira says the settings are unreadable, and the file stays in place', async () => {
    expect((await status()).configUnreadable).toBe('database unavailable');
    expect(readFileSync(file, 'utf8')).toBe(BROKEN);
  });

  it('a fixed file is imported by the next boot', async () => {
    writeFileSync(file, JSON.stringify({ boards: [{ id: 'b_0123abcd', ...BOARD }], repos: { ZED: ['/z'], ABC: ['/a'] } }));
    await app.close();
    await build();
    expect((await status()).configUnreadable).toBeNull();
    const read = await config();
    expect(read.boards.map((b) => b.id)).toEqual(['b_0123abcd']);
    expect(Object.keys(read.repos)).toEqual(['ZED', 'ABC']);
  });
});

describe('configured, the database down', () => {
  beforeAll(async () => {
    prepare('db-down');
    await build();
  });
  afterAll(() => app.close());

  it.each([
    ['/boards', BOARD],
    ['/boards/delete', { id: 'b_0123abcd' }],
    ['/repos', { project: 'PAY', paths: ['/a/b'] }],
    ['/skills', SKILL],
    ['/skills/delete', { id: 's_0123abcd' }],
    ['/skills/order', { ids: [] }]
  ])('POST %s is 503 database unavailable', async (path, body) => {
    await withMongoDown(app, async () => {
      expect((await post(path, body).expect(503)).body).toEqual({ error: 'database unavailable' });
    });
  });

  it('GET /api/jira still answers, reading configUnreadable: database unavailable with no boards', async () => {
    await withMongoDown(app, async () => {
      expect(await status()).toMatchObject({ configUnreadable: 'database unavailable', boards: [], skills: [] });
    });
  });
});
