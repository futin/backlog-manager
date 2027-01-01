import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { PrMergeService } from '../../server/src/pr-merge/pr-merge.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { gitRepoWithBranches, makeProject, makeRegistry } from '../helpers/store';
import { PR_MERGE_CONFIG_KEYS, PR_MERGE_DEFAULTS } from '../../shared/types';
import type { PrMergeLogPayload, PrMergePayload, PrMergeReposPayload } from '../../shared/types';

/**
 * `GET /api/pr-merge`, `/log`, `/repos` and `POST /api/pr-merge/config` end to end through a real `AppModule`, over a throwaway settings file, home and
 * registry. The state and log are `pr-merge.mjs`'s: these cases write them as the script does and only read what the server makes of them.
 */

const T = (n: number): string => `2027-01-01T10:${String(n).padStart(2, '0')}:00.000Z`;
const entry = (seq: number, outcome: string, over: Record<string, unknown> = {}) => ({
  seq,
  at: T(seq % 60),
  outcome,
  repo: 'acme/web',
  number: seq,
  title: `feat: ${seq}`,
  reason: '',
  ...over
});
const need = (number: number) => ({
  repo: 'acme/web',
  number,
  title: `feat: ${number}`,
  url: `https://github.com/acme/web/pull/${number}`,
  reason: 'changes requested',
  sha: 'abc',
  since: T(number),
  pushed: true,
  refused: false
});

const tracker = (repo: string) => JSON.stringify({ kind: 'github', repo });

describe('the PR merge routes', () => {
  let app: INestApplication | undefined;
  let tmpRoot: string;
  let home: string;
  let file: string;
  let registryFile: string;
  let projects: { name: string; path: string }[];
  const made: string[] = [];
  const env = { ...process.env };

  async function server() {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(REGISTRY_FILE).useValue(registryFile).compile();
    const created = moduleRef.createNestApplication();
    await created.init();
    await listenLoopback(created);
    app = created;
    return created.getHttpServer();
  }

  function project(name: string, marker?: string, origin?: string): { name: string; path: string } {
    const path = makeProject(name, [], marker);
    made.push(path);
    if (origin !== undefined) {
      gitRepoWithBranches(path, []);
      execFileSync('git', ['-C', path, 'remote', 'add', 'origin', origin], { stdio: 'ignore' });
    }
    return { name, path };
  }

  /** A tracker project on acme/web, one on a repo no other project names, a files project on acme/api, one with no origin, and a second on acme/web. */
  function register(): void {
    projects = [
      project('web', tracker('acme/web')),
      project('solo', tracker('acme/solo')),
      project('api', undefined, 'git@github.com:acme/api.git'),
      project('local'),
      project('web2', undefined, 'https://github.com/acme/web.git')
    ];
    registryFile = makeRegistry(projects);
  }

  function write(path: string, body: unknown): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body, null, 2));
  }
  const writeSettings = (body: unknown) => write(file, body);
  const writeState = (body: unknown) => write(join(home, 'state.json'), body);
  const line = (e: unknown): string => (typeof e === 'string' ? e : JSON.stringify(e));
  const writeLog = (entries: unknown[]) => write(join(home, 'log.jsonl'), entries.map(line).join('\n') + '\n');
  const stored = () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

  const status = async (s: unknown, query = '') => (await request(s as never).get(`/api/pr-merge${query}`).expect(200)).body as PrMergePayload;
  const log = async (s: unknown) => (await request(s as never).get('/api/pr-merge/log').expect(200)).body as PrMergeLogPayload;
  const post = (s: unknown, body: object) => request(s as never).post('/api/pr-merge/config').send(body);

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'bm-pr-merge-routes-'));
    home = join(tmpRoot, 'pr-merge');
    file = join(tmpRoot, 'settings', 'pr-merge.json');
    process.env.BM_PR_MERGE_HOME = home;
    process.env.BM_PR_MERGE_FILE = file;
    projects = [];
    registryFile = makeRegistry(projects);
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    process.env = { ...env };
    for (const dir of [tmpRoot, ...made.splice(0)]) rmSync(dir, { recursive: true, force: true });
  });

  describe('GET /api/pr-merge', () => {
    it('with no files answers the defaults, nulls and zeros, and writes nothing', async () => {
      const s = await server();
      expect(await status(s, '?since=5')).toEqual({
        config: { ...PR_MERGE_DEFAULTS, source: 'default' },
        lastRun: null,
        scheduled: null,
        newest: null,
        unseen: { total: 0, needsPerson: 0 },
        error: null
      });
      expect(await log(s)).toEqual({ entries: [], needs: [], lastRun: null, error: null });
      expect(existsSync(file)).toBe(false);
      expect(existsSync(home)).toBe(false);
    });

    it('counts the entries newer than since, at, below and above the newest', async () => {
      writeLog([entry(10, 'merged'), entry(11, 'updated'), entry(12, 'needs you')]);
      const s = await server();
      expect(await status(s, '?since=12')).toMatchObject({ newest: 12, unseen: { total: 0, needsPerson: 0 } });
      expect(await status(s, '?since=11')).toMatchObject({ newest: 12, unseen: { total: 1, needsPerson: 1 } });
      expect(await status(s, '?since=13')).toMatchObject({ newest: 12, unseen: { total: 0, needsPerson: 0 } });
      expect((await status(s, '?since=0')).unseen).toEqual({ total: 3, needsPerson: 1 });
    });

    it.each(['', '?since=', '?since=abc', '?since=-1', '?since=1.5', '?since=1&since=2'])('reads %p as no count', async (query) => {
      writeLog([entry(10, 'merged'), entry(11, 'needs you')]);
      expect(await status(await server(), query)).toMatchObject({ newest: 11, unseen: { total: 0, needsPerson: 0 } });
    });

    it('splits the unseen: a repo not read asks for a person', async () => {
      writeLog([entry(1, 'needs you'), entry(2, 'merged'), entry(3, 'not read', { number: null })]);
      expect((await status(await server(), '?since=1')).unseen).toEqual({ total: 2, needsPerson: 1 });
    });

    it('answers scheduled and lastRun as stored', async () => {
      const lastRun = { at: T(40), repos: 2 };
      const scheduled = { at: T(20), everyMinutes: 20 };
      writeState({ lastRun, scheduled, seq: 3, needs: [], readFailures: { settings: { count: 0, pushed: false } }, unsettled: [] });
      const s = await server();
      expect(await status(s)).toMatchObject({ lastRun, scheduled, error: null });
      expect((await log(s)).lastRun).toEqual(lastRun);
    });

    it('reads the settings file as stored', async () => {
      const config = { enabled: true, repos: ['acme/web'], mergeUnstarted: true, quietMinutes: 60, limit: 5, stuckHours: 12 };
      writeSettings(config);
      expect((await status(await server())).config).toEqual({ ...config, source: 'file' });
    });

    it('answers an unreadable settings file with the defaults and the reason, the file named', async () => {
      writeSettings('{"enabled": true');
      const { config, error } = await status(await server());
      expect(config).toMatchObject({ ...PR_MERGE_DEFAULTS, source: 'unreadable' });
      expect(config.error).toContain(`${file}: `);
      expect(error).toBeNull();
    });
  });

  describe('a damaged state or log', () => {
    const lastRun = { at: T(40), repos: 2 };
    const never = { lastRun: null, scheduled: null, newest: null, unseen: { total: 0, needsPerson: 0 } };

    it.each([
      ['not JSON', '{ nope'],
      ['not an object', '[]'],
      ['empty', '']
    ])('a state.json that is %s answers as never run, with the reason, and is left alone', async (_name, body) => {
      writeState(body);
      writeLog([entry(10, 'needs you')]);
      const s = await server();
      const payload = await status(s, '?since=1');
      expect(payload).toMatchObject(never);
      expect(payload.error).toContain(join(home, 'state.json'));
      const full = await log(s);
      expect(full).toMatchObject({ entries: [], needs: [], lastRun: null });
      expect(full.error).toBe(payload.error);
      expect(readFileSync(join(home, 'state.json'), 'utf8')).toBe(body);
    });

    it('a log that cannot be read answers as never run, with the reason', async () => {
      writeState({ lastRun, needs: [need(1)] });
      mkdirSync(join(home, 'log.jsonl'), { recursive: true });
      const s = await server();
      const payload = await status(s, '?since=1');
      expect(payload).toMatchObject(never);
      expect(payload.error).toContain(join(home, 'log.jsonl'));
      expect((await log(s)).needs).toEqual([]);
    });

    it('skips a log line that does not parse or is no entry, with no error', async () => {
      writeLog([
        entry(1, 'merged'),
        '{ half a li',
        'null',
        '[1]',
        { ...entry(2, 'merged'), seq: '2' },
        entry(3, 'exploded'),
        entry(4, 'merged', { at: 'soon' }),
        entry(5, 'updated', { title: 7, reason: null, number: 'x' })
      ]);
      const body = await log(await server());
      expect(body.error).toBeNull();
      expect(body.entries.map((e) => e.seq)).toEqual([5, 1]);
      expect(body.entries[0]).toEqual({ seq: 5, at: T(5), outcome: 'updated', repo: 'acme/web', number: null, title: '', reason: '' });
    });

    it('drops the parts of a state that are damaged and keeps the rest', async () => {
      writeState({ lastRun: { at: 'never', repos: 1 }, scheduled: { at: T(20), everyMinutes: 20 }, needs: [null, { repo: 'acme/web' }, need(2)] });
      const s = await server();
      expect(await status(s)).toMatchObject({ lastRun: null, scheduled: { at: T(20), everyMinutes: 20 }, error: null });
      expect((await log(s)).needs.map((n) => n.number)).toEqual([2]);
    });
  });

  describe('GET /api/pr-merge/log', () => {
    it('answers the entries newest first and the needs, without the script’s own fields', async () => {
      writeLog([entry(1, 'merged'), entry(2, 'needs you', { reason: 'changes requested' })]);
      writeState({ lastRun: { at: T(40), repos: 1 }, needs: [need(2)] });
      const body = await log(await server());
      expect(body.entries).toEqual([entry(2, 'needs you', { reason: 'changes requested' }), entry(1, 'merged')]);
      expect(body.needs).toEqual([{ repo: 'acme/web', number: 2, title: 'feat: 2', reason: 'changes requested', since: T(2) }]);
    });
  });

  describe('GET /api/pr-merge/repos', () => {
    it('lists the GitHub repos of the registered projects, sorted, each once', async () => {
      register();
      const res = await request(await server()).get('/api/pr-merge/repos').expect(200);
      expect(res.body as PrMergeReposPayload).toEqual({ repos: ['acme/api', 'acme/solo', 'acme/web'] });
    });

    it('lists one repo spelled two ways once, as the first project spells it', async () => {
      projects = [project('web', tracker('Acme/Web')), project('web2', undefined, 'https://github.com/acme/web.git')];
      registryFile = makeRegistry(projects);
      const res = await request(await server()).get('/api/pr-merge/repos').expect(200);
      expect((res.body as PrMergeReposPayload).repos).toEqual(['Acme/Web']);
    });

    it('answers 503 when the registry cannot be read', async () => {
      writeFileSync(registryFile, '{ nope');
      await request(await server()).get('/api/pr-merge/repos').expect(503);
    });
  });

  describe('POST /api/pr-merge/config', () => {
    // Every value differs from its default, and every value a case sets differs from this file's: a write built on the defaults loses something.
    const FULL = { enabled: true, repos: ['acme/web'], mergeUnstarted: true, quietMinutes: 60, limit: 5, stuckHours: 12 };

    it.each([
      ['enabled', false],
      ['repos', ['acme/api', 'acme/web']],
      ['mergeUnstarted', false],
      ['quietMinutes', 15],
      ['quietMinutes', 120],
      ['limit', 1],
      ['limit', 10],
      ['stuckHours', 6],
      ['stuckHours', 48]
    ])('sets %s to %p alone and keeps the rest', async (key, value) => {
      register();
      writeSettings(FULL);
      const res = await post(await server(), { [key]: value }).expect(200);
      expect(stored()).toEqual({ ...FULL, [key]: value });
      expect((res.body as PrMergePayload).config).toEqual({ ...FULL, [key]: value, source: 'file' });
    });

    it('sets two keys together over a file, and keeps the others', async () => {
      writeSettings(FULL);
      await post(await server(), { enabled: false, limit: 7 }).expect(200);
      expect(stored()).toEqual({ ...FULL, enabled: false, limit: 7 });
    });

    it('sets two keys together, ignores an unknown one, and writes a first file from the defaults', async () => {
      const s = await server();
      await post(s, { enabled: true, limit: 7, colour: 'red' }).expect(200);
      expect(stored()).toEqual({ ...PR_MERGE_DEFAULTS, enabled: true, limit: 7 });
      expect(Object.keys(stored()).sort()).toEqual([...PR_MERGE_CONFIG_KEYS].sort());
    });

    it.each([
      ['enabled', 'true'],
      ['mergeUnstarted', 1],
      ['quietMinutes', 45],
      ['quietMinutes', '30'],
      ['limit', 0],
      ['limit', 11],
      ['limit', 2.5],
      ['stuckHours', 7],
      ['stuckHours', null],
      ['repos', 'acme/web'],
      ['repos', [7]],
      ['repos', ['acme']],
      ['repos', ['acme/..']],
      ['repos', ['acme/web', 'acme/web/x']],
      ['repos', ['acme/unknown']]
    ])('refuses %s = %p with a 400 naming it, and writes nothing', async (key, value) => {
      register();
      const res = await post(await server(), { enabled: true, [key]: value }).expect(400);
      expect(res.body.error).toContain(key);
      expect(existsSync(file)).toBe(false);
    });

    it('keeps an unregistered repo already on the list, beside a registered one, and stores each once', async () => {
      register();
      writeSettings({ repos: ['acme/gone'] });
      const s = await server();
      await post(s, { repos: ['acme/gone', 'acme/api', 'acme/api'] }).expect(200);
      expect(stored().repos).toEqual(['acme/gone', 'acme/api']);
      // Taken off, it is no longer on the list, so it cannot come back.
      await post(s, { repos: ['acme/api'] }).expect(200);
      await post(s, { repos: ['acme/gone'] }).expect(400);
    });

    // A second clone can register a repo under another spelling than the one stored. GitHub ignores case, so it is one repo and one run over it.
    it('keeps one entry, as stored, for a repo posted under a second spelling', async () => {
      projects = [project('web2', undefined, 'https://github.com/Acme/Web.git')];
      registryFile = makeRegistry(projects);
      writeSettings({ repos: ['acme/web'] });
      const s = await server();
      await post(s, { repos: ['acme/web', 'Acme/Web'] }).expect(200);
      expect(stored().repos).toEqual(['acme/web']);
      await post(s, { repos: ['Acme/Web'] }).expect(200);
      expect(stored().repos).toEqual(['acme/web']);
    });

    it('takes a repo already listed as listed under any spelling, without reading the registry', async () => {
      writeSettings({ repos: ['acme/web'] });
      writeFileSync(registryFile, '{ nope');
      await post(await server(), { repos: ['ACME/WEB'] }).expect(200);
      expect(stored().repos).toEqual(['acme/web']);
    });

    it('adds a registered repo posted under another spelling, once, as first posted', async () => {
      register();
      await post(await server(), { repos: ['ACME/api', 'acme/API'] }).expect(200);
      expect(stored().repos).toEqual(['ACME/api']);
    });

    it('lets a repo be taken off while the registry cannot be read, and refuses to add one', async () => {
      writeSettings({ repos: ['acme/web'] });
      writeFileSync(registryFile, '{ nope');
      const s = await server();
      await post(s, { repos: [] }).expect(200);
      await post(s, { repos: ['acme/api'] }).expect(503);
      expect(stored().repos).toEqual([]);
    });

    // The registry read is awaited, so a second POST can land in the middle of the first: what counts as added is judged against the list as it then is.
    it('refuses an unregistered repo that another POST took off while the registry was being read', async () => {
      register();
      writeSettings({ repos: ['acme/gone'] });
      const s = await server();
      let release!: (repos: string[]) => void;
      let reached!: () => void;
      const reading = new Promise<void>((resolve) => (reached = resolve));
      const spy = jest.spyOn(PrMergeService.prototype, 'repos').mockImplementation(() => {
        reached();
        return new Promise<string[]>((resolve) => (release = resolve));
      });
      try {
        // A supertest request starts only when it is awaited or `then` is called on it.
        const first = post(s, { repos: ['acme/gone', 'acme/api'] }).then((res) => res);
        await reading;
        await post(s, { repos: [] }).expect(200);
        release(['acme/api']);
        const res = await first;
        expect(res.status).toBe(400);
        expect(res.body.error).toContain('acme/gone');
        expect(stored().repos).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });

    it('accepts a repo whose Sync is off', async () => {
      register();
      const s = await server();
      await readyStore(app!, 'tracker-sync');
      await request(s).post('/api/trackers/sync').send({ repo: 'acme/web', interval: 'off' }).expect(200);
      await post(s, { repos: ['acme/web'] }).expect(200);
    });

    it.each([{}, { colour: 'red' }])('answers %p with 400 nothing to set', async (body) => {
      const res = await post(await server(), body).expect(400);
      expect(res.body).toEqual({ error: 'nothing to set' });
      expect(existsSync(file)).toBe(false);
    });

    it('refuses a body that is no object', async () => {
      await post(await server(), ['enabled']).expect(400);
    });

    it.each(['{"enabled": true', '', '[]'])('answers a file that reads %p with a 409 and leaves its bytes', async (body) => {
      register();
      writeSettings(body);
      const s = await server();
      const res = await post(s, { enabled: true }).expect(409);
      expect(res.body.error).toContain(file);
      await post(s, { repos: ['acme/web'] }).expect(409);
      expect(readFileSync(file, 'utf8')).toBe(body);
    });

    it('is refused by the guard when cross-origin or not JSON', async () => {
      const s = await server();
      await request(s).post('/api/pr-merge/config').set('origin', 'http://evil.example').send({ enabled: true }).expect(403);
      await request(s).post('/api/pr-merge/config').type('form').send({ enabled: 'true' }).expect(403);
      expect(existsSync(file)).toBe(false);
    });
  });
});
