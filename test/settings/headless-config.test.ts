import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { DEFAULT_HEADLESS_PLUGINS, HEADLESS_PLUGINS_MAX, parseHeadlessConfig } from '../../shared/agent';
import { AppModule } from '../../server/src/app.module';
import { addHeadlessPlugin, HEADLESS_LOCKED_PLUGIN } from '../../client/src/lib/headless-plugins';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { listenLoopback } from '../helpers/app';
import { makeRegistry } from '../helpers/store';

/**
 * #625 — the plugin allowlist an orchestrator run's per-item sessions are launched with: `parseHeadlessConfig` (whose twin `orchestrate.mjs` reads the file
 * with) and `GET`/`POST /api/settings/headless`, headless.json's one writer.
 */
describe('parseHeadlessConfig', () => {
  it('round-trips a valid body, duplicates dropped in first-seen order', () => {
    expect(parseHeadlessConfig({ enabled: false, plugins: ['caveman', 'superpowers', 'caveman', 'x@y'] })).toEqual({
      ok: true,
      config: { enabled: false, plugins: ['caveman', 'superpowers', 'x@y'] }
    });
    expect(parseHeadlessConfig({ enabled: true, plugins: [] })).toEqual({ ok: true, config: { enabled: true, plugins: [] } });
  });

  it.each<[string, unknown, string]>([
    ['a string enabled', { enabled: 'true', plugins: [] }, 'enabled'],
    ['a string plugins', { enabled: true, plugins: 'x' }, 'plugins'],
    ['33 names', { enabled: true, plugins: Array.from({ length: HEADLESS_PLUGINS_MAX + 1 }, (_, i) => `p${i}`) }, 'plugins'],
    // The cap counts entries before duplicates are dropped, so 33 copies of one name are refused too.
    ['33 duplicates', { enabled: true, plugins: Array.from({ length: HEADLESS_PLUGINS_MAX + 1 }, () => 'p') }, 'plugins'],
    ['a spaced name', { enabled: true, plugins: ['ok', 'a b'] }, 'plugins[1]'],
    ['a bare marketplace', { enabled: true, plugins: ['@x'] }, 'plugins[0]'],
    ['a flag-shaped name with a path', { enabled: true, plugins: ['../x'] }, 'plugins[0]'],
    ['a non-string entry', { enabled: true, plugins: [1] }, 'plugins[0]'],
    ['an extra key', { enabled: true, plugins: [], more: 1 }, 'headless'],
    ['a missing key', { enabled: true }, 'headless'],
    ['an array', [], 'headless'],
    ['null', null, 'headless']
  ])('refuses %s, naming the member', (_label, value, member) => {
    expect(parseHeadlessConfig(value)).toEqual({ ok: false, member });
  });
});

describe('addHeadlessPlugin — the Settings card\'s add rule (client/src/lib/headless-plugins.ts)', () => {
  const full = Array.from({ length: HEADLESS_PLUGINS_MAX }, (_, i) => `p${i}`);
  it('refuses a new name once the list holds HEADLESS_PLUGINS_MAX, the cap the server enforces', () => {
    expect(addHeadlessPlugin(full, 'one-more')).toEqual({ ok: false, error: `At most ${HEADLESS_PLUGINS_MAX} plugins.` });
    expect(addHeadlessPlugin(full.slice(1), 'one-more')).toEqual({ ok: true, plugins: [...full.slice(1), 'one-more'] });
  });
  it('treats a name already on the list as a no-op, not an error — even on a full list, and trimmed first', () => {
    expect(addHeadlessPlugin(['caveman', 'superpowers'], '  caveman ')).toEqual({ ok: true, plugins: ['caveman', 'superpowers'] });
    expect(addHeadlessPlugin(full, 'p3')).toEqual({ ok: true, plugins: full });
  });
  it('treats the locked plugin as a no-op whether or not the list names it — it is never stored twice, and never trips the cap', () => {
    expect(addHeadlessPlugin(['caveman'], HEADLESS_LOCKED_PLUGIN)).toEqual({ ok: true, plugins: ['caveman'] });
    expect(addHeadlessPlugin(full, HEADLESS_LOCKED_PLUGIN)).toEqual({ ok: true, plugins: full });
  });
  it('hands back a copy, never the caller\'s array', () => {
    const list = ['caveman'];
    const r = addHeadlessPlugin(list, 'caveman');
    expect(r.ok && r.plugins).not.toBe(list);
  });
});

describe('/api/settings/headless', () => {
  let app: INestApplication;
  let dir: string;
  let file: string;
  const saved = process.env.BM_HEADLESS_FILE;
  const defaults = { enabled: true, plugins: [...DEFAULT_HEADLESS_PLUGINS] };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(REGISTRY_FILE)
      .useValue(makeRegistry([]))
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
  });
  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bm-headless-route-'));
    file = join(dir, 'headless.json');
    process.env.BM_HEADLESS_FILE = file;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.BM_HEADLESS_FILE;
    else process.env.BM_HEADLESS_FILE = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  const get = () => request(app.getHttpServer()).get('/api/settings/headless');
  const post = (body: unknown) =>
    request(app.getHttpServer()).post('/api/settings/headless').set('content-type', 'application/json').send(JSON.stringify(body));
  const valid = { enabled: true, plugins: ['backlog-manager', 'caveman'] };

  it('answers the defaults with no file', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ config: defaults, source: 'default', error: null });
  });

  // `file` is the BM_HEADLESS_FILE override here, so the answer names the file in force and not the documented default (#884).
  it('answers the defaults marked unreadable over a garbage file, naming that file and the reason', async () => {
    writeFileSync(file, '{nope');
    const { body } = await get();
    expect(body).toEqual({ config: defaults, source: 'unreadable', error: expect.any(String) });
    expect(body.error.startsWith(`${file}: not valid JSON (`)).toBe(true);
  });

  it('names the member of a file that is JSON and not a config, and the reason a file cannot be opened', async () => {
    writeFileSync(file, '{"enabled":true,"plugins":"hand edited"}');
    expect((await get()).body.error).toBe(`${file}: invalid headless config: plugins`);
    rmSync(file);
    mkdirSync(file);
    const { body } = await get();
    expect(body.source).toBe('unreadable');
    expect(body.error).toMatch(/: cannot be read \(EISDIR/);
  });

  it('stores a valid config and answers it, duplicates dropped', async () => {
    const res = await post({ enabled: true, plugins: ['backlog-manager', 'caveman', 'caveman'] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(valid);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(valid);
    expect((await get()).body).toEqual({ config: valid, source: 'file', error: null });
  });

  it('refuses an invalid body with a 400 naming the member, and leaves the file byte-identical', async () => {
    await post(valid);
    const before = readFileSync(file, 'utf8');
    const res = await post({ enabled: true, plugins: ['a b'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('plugins[0]');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('refuses a foreign origin and writes nothing', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/settings/headless')
      .set('content-type', 'application/json')
      .set('origin', 'http://evil.example')
      .send(JSON.stringify(valid));
    expect(res.status).toBe(403);
    expect(() => readFileSync(file, 'utf8')).toThrow();
  });

  it('refuses with a 409 naming the file over an unreadable one, and leaves it byte-identical', async () => {
    writeFileSync(file, '{"enabled":true,"plugins":"hand edited"}');
    const res = await post(valid);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain(file);
    expect(readFileSync(file, 'utf8')).toBe('{"enabled":true,"plugins":"hand edited"}');
  });
});
