import { rmSync } from 'node:fs';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../../server/src/database/database.module';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { ItemsModule } from '../../server/src/items/items.module';
import { GithubSource } from '../../server/src/items/sources/github.source';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { GithubClient, type GithubResponse } from '../../server/src/tracker/github.client';
import { TrackerPollerService, WRITER_RETRY_MS, WRITER_TTL_MS, permissionVerdict } from '../../server/src/tracker/poller.service';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { FakeGithub, type FakeComment } from '../helpers/github';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { makeProject, makeRegistry } from '../helpers/store';
import type { ClaimRecord, ItemsIndex } from '../../shared/types';

/**
 * #595 — `MEMBER` and `COLLABORATOR` are trusted only once GitHub says the login can write.
 *
 * `author_association` names a relationship, not a permission: an org member with read access, or an outside collaborator added read-only, carries one
 * and can comment on any public issue. The poller now asks `GET /repos/{repo}/collaborators/{login}/permission` for each such login, caches the verdict
 * per repo for `WRITER_TTL_MS`, and every reader of the trust rule — the claim parser, the mapper's vetting, the remote-runs banner — reads that cache
 * synchronously. These cases pin the request budget (who is asked, how often, and what stops the asking) and the claim protocol's two ends: a writing
 * member's own session can win, and a read-only member's older claim cannot block it.
 *
 * The network is the in-memory GitHub behind a real `GithubClient` (`test/helpers/github.ts`), the same harness `tracker-write.test.ts` uses.
 */

const REPO = 'futin/x';
const TOKEN = 'ghp_issue595SentinelValueNoPayloadMayCarry';
const GITHUB_MARKER = JSON.stringify({ kind: 'github', repo: REPO });

const dirs: string[] = [];
const env = { ...process.env };

let app: INestApplication;
let gh: FakeGithub;
let trackerPath: string;

async function build(): Promise<void> {
  gh = new FakeGithub();
  trackerPath = makeProject('gamma', [], GITHUB_MARKER);
  dirs.push(trackerPath);
  const registryFile = makeRegistry([{ name: 'gamma', path: trackerPath }]);
  const moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule, ItemsModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(registryFile)
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(gh.fetch))
    .compile();
  app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'tracker-sync');
  app.get(GithubSource).settleMs = 0;
  await sync();
}

function poller(): TrackerPollerService {
  return app.get(TrackerPollerService);
}

/** One awaited sweep, disarmed, with the call log cleared before it — every count below is that sweep's alone. */
async function sync(): Promise<void> {
  gh.calls.length = 0;
  await poller().tick();
  poller().disarm();
}

function permissionCalls(): string[] {
  return gh.matching('/permission', 'GET').map((c) => decodeURIComponent(/collaborators\/([^/]+)\/permission/.exec(c.url)?.[1] ?? ''));
}

function record(over: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    v: 1,
    session: 'A',
    phase: 'groom',
    at: new Date(Date.now() - 60_000).toISOString(),
    heartbeat: new Date().toISOString(),
    counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
    ...over
  };
}

/** A claim comment seeded straight into the fake as `login`, with `association`. */
function claimBy(login: string, association: string, id: number, over: Partial<ClaimRecord> = {}): FakeComment {
  const comment = gh.claim(record(over), 31, id);
  comment.user = { login };
  comment.author_association = association;
  return comment;
}

beforeEach(async () => {
  process.env[GITHUB_TOKEN_ENV] = TOKEN;
  await build();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await app.close();
  process.env = { ...env };
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('permissionVerdict (#595)', () => {
  const res = (status: number, data?: unknown): GithubResponse<{ permission?: string }> =>
    ({ status, data, rate: { limit: null, remaining: null, reset: null }, retryAfter: null }) as unknown as GithubResponse<{ permission?: string }>;

  it.each([
    ['admin', true],
    ['maintain', true],
    ['write', true],
    ['triage', false],
    ['read', false],
    ['none', false]
  ])('a 200 naming %s → %s', (permission, expected) => {
    expect(permissionVerdict(res(200, { permission }))).toBe(expected);
  });

  it('a 404 — not a collaborator at all — is a verdict: false', () => {
    expect(permissionVerdict(res(404))).toBe(false);
  });

  it.each([
    ['a 500', 500],
    ['a 403', 403],
    ['a timeout (no status)', 0]
  ])('%s is no verdict', (_label, status) => {
    expect(permissionVerdict(res(status))).toBeNull();
  });

  it('a 200 with no permission string is no verdict', () => {
    expect(permissionVerdict(res(200, {}))).toBeNull();
  });
});

describe('the poller asks, and only as often as it must (#595)', () => {
  it('asks nothing for a repo whose comments are all the OWNER’s or the token’s own', async () => {
    gh.issue({ author_association: 'OWNER', user: { login: 'futin' } });
    claimBy('futin', 'OWNER', 100);
    gh.claim(record({ session: 'B' }), 31, 101);
    await sync();
    expect(permissionCalls()).toEqual([]);
  });

  it('asks once for two comments by the same MEMBER, and caches the answer', async () => {
    gh.issue();
    gh.permissions.set('alice', 'write');
    claimBy('alice', 'MEMBER', 100);
    claimBy('alice', 'MEMBER', 101, { session: 'B' });
    await sync();
    expect(permissionCalls()).toEqual(['alice']);
    expect(poller().writer(REPO, 'alice')).toBe(true);
  });

  it('asks the issue’s own MEMBER author too', async () => {
    gh.issue({ author_association: 'MEMBER', user: { login: 'bob' } });
    gh.permissions.set('bob', 'read');
    await sync();
    expect(permissionCalls()).toEqual(['bob']);
    expect(poller().writer(REPO, 'bob')).toBe(false);
  });

  it('asks nothing again inside WRITER_TTL_MS, and once more after it', async () => {
    gh.issue();
    gh.permissions.set('alice', 'write');
    claimBy('alice', 'MEMBER', 100);
    await sync();
    expect(permissionCalls()).toEqual(['alice']);

    await sync();
    expect(permissionCalls()).toEqual([]);

    const real = Date.now;
    jest.spyOn(Date, 'now').mockImplementation(() => real() + WRITER_TTL_MS + 1);
    gh.permissions.set('alice', 'read');
    await sync();
    expect(permissionCalls()).toEqual(['alice']);
    expect(poller().writer(REPO, 'alice')).toBe(false);
  });

  it('caches a 404 as false — not a collaborator is an answer', async () => {
    gh.issue();
    claimBy('mallory', 'COLLABORATOR', 100);
    await sync();
    expect(permissionCalls()).toEqual(['mallory']);
    expect(poller().writer(REPO, 'mallory')).toBe(false);
    await sync();
    expect(permissionCalls()).toEqual([]);
  });

  it('caches nothing on a 500, holds off that login for WRITER_RETRY_MS, then asks again', async () => {
    gh.issue();
    gh.permissions.set('alice', 'write');
    claimBy('alice', 'MEMBER', 100);
    gh.failNext = { fragment: '/permission', status: 500 };
    await sync();
    expect(permissionCalls()).toEqual(['alice']);
    expect(poller().writer(REPO, 'alice')).toBeUndefined();

    await sync();
    expect(permissionCalls()).toEqual([]);
    expect(poller().writer(REPO, 'alice')).toBeUndefined();

    const real = Date.now;
    jest.spyOn(Date, 'now').mockImplementation(() => real() + WRITER_RETRY_MS + 1);
    await sync();
    expect(permissionCalls()).toEqual(['alice']);
    expect(poller().writer(REPO, 'alice')).toBe(true);
  });

  it('stops at a 403 that is not a limit, and asks nobody on the repo again for WRITER_RETRY_MS', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    gh.issue();
    gh.permissions.set('alice', 'write');
    gh.permissions.set('bob', 'write');
    claimBy('alice', 'MEMBER', 100);
    claimBy('bob', 'MEMBER', 101, { session: 'B' });
    gh.failNext = { fragment: '/permission', status: 403, message: 'Must have push access to view collaborator permission.' };
    await sync();
    expect(permissionCalls()).toHaveLength(1);
    expect(poller().writer(REPO, 'alice')).toBeUndefined();
    expect(poller().writer(REPO, 'bob')).toBeUndefined();
    expect((await poller().summary(REPO))?.access).not.toBe('rate-limited');

    await sync();
    expect(permissionCalls()).toEqual([]);

    const real = Date.now;
    jest.spyOn(Date, 'now').mockImplementation(() => real() + WRITER_RETRY_MS + 1);
    await sync();
    expect(permissionCalls().sort()).toEqual(['alice', 'bob']);
    expect(poller().writer(REPO, 'bob')).toBe(true);
  });

  it('stops asking for the rest of the sync on a rate limit, and resolves nobody', async () => {
    gh.issue();
    gh.permissions.set('alice', 'write');
    gh.permissions.set('bob', 'write');
    claimBy('alice', 'MEMBER', 100);
    claimBy('bob', 'MEMBER', 101, { session: 'B' });
    gh.failNext = {
      fragment: '/permission',
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) }
    };
    await sync();
    expect(permissionCalls()).toHaveLength(1);
    expect(poller().writer(REPO, 'alice')).toBeUndefined();
    expect(poller().writer(REPO, 'bob')).toBeUndefined();
    expect((await poller().summary(REPO))?.access).toBe('rate-limited');
  });

  it('keeps a read-only MEMBER’s claim out of what the board maps, and draws a writing member’s', async () => {
    gh.issue();
    gh.issue({ number: 32 });
    gh.permissions.set('reader', 'read');
    gh.permissions.set('writer', 'write');
    claimBy('reader', 'MEMBER', 100, { phase: 'execute' });
    const written = gh.claim(record({ phase: 'execute' }), 32, 101);
    written.user = { login: 'writer' };
    written.author_association = 'MEMBER';
    await sync();
    const items = ((await request(app.getHttpServer()).get('/api/items').expect(200)).body as ItemsIndex).items;
    expect(items.find((i) => i.id === '#31')?.phase).toBe('');
    expect(items.find((i) => i.id === '#32')?.phase).toBe('execute');
  });
});

describe('GithubSource.claim and a MEMBER’s session (#595)', () => {
  function post(body: Record<string, unknown>): request.Test {
    return request(app.getHttpServer()).post('/api/items/claim').send(body);
  }

  it('lets a MEMBER with write access win its own claim before the poller has ever asked about it', async () => {
    gh.issue();
    await sync();
    expect(poller().writer(REPO, 'alice')).toBeUndefined();

    gh.permissions.set('alice', 'write');
    gh.postAs = { login: 'alice', association: 'MEMBER' };
    const res = await post({ project: trackerPath, id: '#31', phase: 'groom', session: 'A' }).expect(201);
    expect(res.body.record.session).toBe('A');
    expect(permissionCalls()).toContain('alice');
  });

  it('is not blocked by a read-only MEMBER’s older live claim', async () => {
    gh.issue();
    gh.permissions.set('reader', 'read');
    gh.permissions.set('alice', 'write');
    claimBy('reader', 'MEMBER', 100, { session: 'R' });
    await sync();

    gh.postAs = { login: 'alice', association: 'MEMBER' };
    const res = await post({ project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(201);
    expect(res.body.record.session).toBe('B');
    expect(gh.comments.has(100)).toBe(true);
  });

  /* The union always holds this session's own comment, so a case where the claimant wins proves only that a permission read was made. These two pin the
     other end — the rival — which is what a dropped claim would get wrong: two sessions both winning one issue. */
  it('loses to a writing MEMBER’s older live claim the poller has never resolved', async () => {
    gh.issue();
    gh.permissions.set('rival', 'write');
    claimBy('rival', 'MEMBER', 100, { session: 'R' });
    expect(poller().writer(REPO, 'rival')).toBeUndefined();

    const res = await post({ project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(409);
    expect(res.body.holder.session).toBe('R');
    expect(res.body.holder.commentId).toBe(100);
  });

  it('refuses — never wins — while a MEMBER rival’s write access cannot be read', async () => {
    gh.issue();
    gh.permissions.set('rival', 'write');
    claimBy('rival', 'MEMBER', 100, { session: 'R' });
    gh.failNext = { fragment: '/permission', status: 500 };

    const res = await post({ project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(502);
    expect(res.body.error).toContain('rival');
    expect(gh.matching('/comments', 'POST')).toEqual([]);
    expect(poller().writer(REPO, 'rival')).toBeUndefined();
  });

  /* F4 (review 3): the sweep's WRITER_RETRY_MS hold-off must not reach the claim path. A restart whose first sync fails the operator's own login would
     otherwise refuse every start on an issue that login ever claimed — its released groom claim counts — for five minutes, retries included. */
  it('asks again past the sweep’s hold-off after a 500, and wins', async () => {
    gh.issue();
    gh.permissions.set('alice', 'write');
    claimBy('alice', 'MEMBER', 100, { released: { at: new Date().toISOString(), reason: 'stopped', by: 'A' } });
    gh.failNext = { fragment: '/permission', status: 500 };
    await sync();
    expect(poller().writer(REPO, 'alice')).toBeUndefined();

    gh.calls.length = 0;
    gh.postAs = { login: 'alice', association: 'MEMBER' };
    const res = await post({ project: trackerPath, id: '#31', phase: 'execute', session: 'B' }).expect(201);
    expect(res.body.record.session).toBe('B');
    expect(permissionCalls()).toEqual(['alice']);
    expect(poller().writer(REPO, 'alice')).toBe(true);
  });

  it('asks again past the repo-wide hold-off a 403 left, and wins', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    gh.issue();
    gh.permissions.set('alice', 'write');
    claimBy('alice', 'MEMBER', 100, { released: { at: new Date().toISOString(), reason: 'stopped', by: 'A' } });
    gh.failNext = { fragment: '/permission', status: 403, message: 'Must have push access to view collaborator permission.' };
    await sync();
    expect(poller().writer(REPO, 'alice')).toBeUndefined();

    gh.calls.length = 0;
    gh.postAs = { login: 'alice', association: 'MEMBER' };
    await post({ project: trackerPath, id: '#31', phase: 'execute', session: 'B' }).expect(201);
    expect(permissionCalls()).toEqual(['alice']);
  });

  /* M1: only a CLAIM comment's author can change who holds the issue, so a plain MEMBER commenter whose read failed neither refuses the claim nor is
     re-asked by it — the sweep resolves them on its own schedule. */
  it('is neither refused nor made to ask by a plain MEMBER comment whose read failed', async () => {
    gh.issue();
    gh.permissions.set('chatty', 'write');
    claimBy('chatty', 'MEMBER', 100).body = 'looks good to me';
    gh.failNext = { fragment: '/permission', status: 500 };
    await sync();
    expect(poller().writer(REPO, 'chatty')).toBeUndefined();

    gh.calls.length = 0;
    gh.failNext = { fragment: '/permission', status: 500 };
    const res = await post({ project: trackerPath, id: '#31', phase: 'groom', session: 'B' }).expect(201);
    expect(res.body.record.session).toBe('B');
    expect(permissionCalls()).toEqual([]);
  });
});

/* M2: the two other callers of `allClaims` — `editClaim` (heartbeat, release) and `pinBody` — each turn an unresolved MEMBER claimant into a refusal or a
 * warning, never into "no claim" or a silent skip. The rival's read fails on the sync AND on the request, so it is unresolved both times. */
describe('editClaim and pinBody while a MEMBER claimant is unresolved (#595)', () => {
  function post(route: string, body: Record<string, unknown>): request.Test {
    return request(app.getHttpServer()).post(`/api/items/${route}`).send(body);
  }

  async function seedUnresolvedRival(): Promise<{ updated_at: string }> {
    const issue = gh.issue();
    gh.permissions.set('rival', 'write');
    claimBy('rival', 'MEMBER', 100, { session: 'R', released: { at: new Date().toISOString(), reason: 'stopped', by: 'R' } });
    gh.claim(record({ session: 'A' }), 31, 101);
    gh.failNext = { fragment: '/permission', status: 500 };
    await sync();
    expect(poller().writer(REPO, 'rival')).toBeUndefined();
    gh.calls.length = 0;
    gh.failNext = { fragment: '/permission', status: 500 };
    return issue;
  }

  it('a heartbeat answers 502 naming the claimant, not 404 no claim', async () => {
    await seedUnresolvedRival();
    const res = await post('heartbeat', { project: trackerPath, id: '#31', commentId: 101, session: 'A' }).expect(502);
    expect(res.body.error).toContain('rival');
    expect(gh.matching('/issues/comments/101', 'PATCH')).toEqual([]);
  });

  it('a body write lands and answers 201 with a pinWarning, never a silent skip', async () => {
    const issue = await seedUnresolvedRival();
    const res = await post('body', { project: trackerPath, id: '#31', body: 'groomed text', ifUpdatedAt: issue.updated_at, session: 'A' }).expect(201);
    expect(gh.issues.get(31)?.body).toBe('groomed text');
    expect(res.body.pinWarning).toMatch(/^#31's body was written but not pinned/);
    expect(gh.matching('/issues/comments/101', 'PATCH')).toEqual([]);
  });
});
