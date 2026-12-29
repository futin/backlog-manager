import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../../server/src/database/database.module';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { ItemsModule } from '../../server/src/items/items.module';
import { DispatchRecordsService } from '../../server/src/items/dispatch-records.service';
import { ItemsService } from '../../server/src/items/items.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { uncommittedItemPaths } from '../../server/src/items/uncommitted.util';
import { GithubClient, type GithubComment } from '../../server/src/tracker/github.client';
import { TrackerPollerService } from '../../server/src/tracker/poller.service';
import { renderClaim } from '../../server/src/tracker/claim';
import { TRACKER_LABELS } from '../../server/src/tracker/labels';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { listenLoopback } from '../helpers/app';
import { readyStore } from '../helpers/mongo';
import { item, makeProject, makeRegistry } from '../helpers/store';
import { BODY_HASH_HEADER, TICK_OUTCOME_MARKER } from '../../shared/types';
import type { ClaimRecord, ItemsIndex, ProjectSummary, QueuedGroom, TrackersPayload } from '../../shared/types';

/**
 * The seam end to end with BOTH adapters registered (task-45): one files
 * project and one GitHub project in one registry, answered by one
 * `/api/items`. This is the suite that proves phase 1's claim — the service
 * dispatches over the adapters and its control flow did not change to accept
 * the second one.
 *
 * The network is faked at `GithubClient`, which is the module's one outbound
 * seam, and the poller is ticked explicitly rather than waited for: `arm()` is
 * deliberately fire-and-forget (see its comment), so a suite that asserted
 * against whatever the first render happened to catch would be a race with a
 * 15-second timer.
 */

const TOKEN = process.env[GITHUB_TOKEN_ENV];
const dirs: string[] = [];

const ISSUES = [
  {
    number: 31,
    title: 'the board lies',
    body: '## Symptom\n\nx\n\n## Cause\n\nc\n\n## Fix\n\nf\n',
    html_url: 'https://github.com/futin/x/issues/31',
    state: 'open',
    state_reason: null,
    created_at: '2026-09-01T10:00:00Z',
    updated_at: '2026-09-02T10:00:00Z',
    labels: [{ name: 'type:bug' }],
    assignees: [{ login: 'futin' }]
  },
  {
    number: 32,
    title: 'already shipped',
    body: '## Goal\n\ng\n\n## Plan\n\n1. do it\n',
    html_url: 'https://github.com/futin/x/issues/32',
    state: 'closed',
    state_reason: 'completed',
    created_at: '2026-09-01T11:00:00Z',
    updated_at: '2026-09-03T10:00:00Z',
    labels: [{ name: 'type:task' }],
    assignees: []
  },
  // A pull request, which the issues endpoint returns alongside real issues.
  {
    number: 33,
    title: 'a PR',
    body: '',
    html_url: 'https://github.com/futin/x/pull/33',
    state: 'open',
    state_reason: null,
    created_at: '2026-09-01T12:00:00Z',
    updated_at: '2026-09-04T10:00:00Z',
    labels: [],
    assignees: [],
    pull_request: { url: 'https://api.github.com/repos/futin/x/pulls/33' }
  }
];

/** Answers the endpoints a sync touches, and nothing else — plus, when given, the repo's comments, repo-wide and per issue. */
function fakeFetch(issues: unknown[] = ISSUES, comments: unknown[] = []): typeof fetch {
  const impl = async (url: string): Promise<Response> => {
    if (url.includes('/issues?state=all')) return new Response(JSON.stringify(issues), { status: 200 });
    if (url.includes('/issues/comments?')) return new Response(JSON.stringify(comments), { status: 200 });
    // The poller re-reads every claimed issue's own comments and forgets a claim missing from that list, so it has to answer the same rows as the repo-wide one.
    const one = /\/issues\/(\d+)\/comments/.exec(url);
    if (one !== null) {
      const own = (comments as { issue_url?: string }[]).filter((c) => c.issue_url?.endsWith(`/issues/${one[1]}`));
      return new Response(JSON.stringify(own), { status: 200 });
    }
    if (url.endsWith('/labels?per_page=100')) return new Response(JSON.stringify(TRACKER_LABELS.map((l) => ({ name: l.name }))), { status: 200 });
    if (url.endsWith('/user')) return new Response(JSON.stringify({ login: 'futin' }), { status: 200 });
    return new Response('[]', { status: 200 });
  };
  return impl as unknown as typeof fetch;
}

async function build(registryFile: string, fetchImpl: typeof fetch = fakeFetch()): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule, ItemsModule] })
    .overrideProvider(REGISTRY_FILE)
    .useValue(registryFile)
    .overrideProvider(GithubClient)
    .useValue(new GithubClient(fetchImpl))
    .compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  await listenLoopback(app);
  await readyStore(app, 'tracker-sync');
  return app;
}

function project(name: string, marker?: string, items: Parameters<typeof makeProject>[1] = []): string {
  const root = makeProject(name, items, marker);
  dirs.push(root);
  return root;
}

/**
 * Make a fixture a real git repository, on `main`, with everything committed.
 *
 * Needed by exactly one case and load-bearing for it: `uncommittedItemPaths`
 * answers `known: false` for a directory that is not a repo, so a tracker
 * project in a bare temp directory would report `known: false` whether or not
 * the tracker branch existed at all — the case would pass with the feature
 * reverted, which is the one thing a test may not do. With a real repo behind
 * it, `known: false` can only come from the branch under test.
 */
function gitInit(root: string): void {
  const ident = ['-c', 'user.email=test@example.com', '-c', 'user.name=Test'];
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  writeFileSync(join(root, 'README.md'), '# fixture\n');
  execFileSync('git', [...ident, 'add', '-A'], { cwd: root });
  execFileSync('git', [...ident, 'commit', '-q', '-m', 'fixture'], { cwd: root });
}

const GITHUB_MARKER = JSON.stringify({ kind: 'github', repo: 'futin/x' });

/**
 * The token every case in this file runs with, and a deliberately unmistakable
 * one: the guard below asserts the value appears in no payload, so a SHORT
 * sentinel like `tok` would go red the day any response legitimately carried
 * the substring — a `detail` echoing GitHub's own "Bad credentials", say. It
 * cannot produce a false green either way; this only removes the false red.
 */
const TOKEN_SENTINEL = 'ghp_task45SentinelValueNoPayloadMayCarry';

beforeEach(() => {
  process.env[GITHUB_TOKEN_ENV] = TOKEN_SENTINEL;
});

afterEach(() => {
  if (TOKEN === undefined) delete process.env[GITHUB_TOKEN_ENV];
  else process.env[GITHUB_TOKEN_ENV] = TOKEN;
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('both adapters in one payload', () => {
  let app: INestApplication;
  let files: string;
  let tracker: string;
  let registryFile: string;

  beforeEach(async () => {
    files = project('files', undefined, [
      { leaf: 'bugs/open', filename: 'bug-1-it-breaks.md', content: item('bug-1', 'it breaks', '## Symptom\n\nx\n\n## Cause\n\nc\n\n## Fix\n\nf\n') }
    ]);
    tracker = project('tracker', GITHUB_MARKER);
    gitInit(tracker);
    registryFile = makeRegistry([{ name: 'files', path: files }, { name: 'tracker', path: tracker }]);
    app = await build(registryFile);
    await app.get(TrackerPollerService).tick();
  });

  afterEach(async () => {
    app.get(TrackerPollerService).disarm();
    await app.close();
  });

  it('returns both projects’ items in one payload, distinguished by source', async () => {
    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    const index = res.body as ItemsIndex;
    expect(index.items.map((i) => `${i.source}:${i.id}`).sort()).toEqual(['files:bug-1', 'github:#31', 'github:#32']);
    // The PR is absent entirely — not an untyped idea, not an error.
    expect(index.errors).toEqual([]);
  });

  /* `queued` is a tracker label's reading (task-52). A files item has no
     label to read it off, so it carries no key at all — `'queued' in item`,
     not `toBeUndefined`, because a present-but-undefined key would fail the
     byte-identical payload the `true | absent` rule exists for. */
  it('never puts a tickOutcome key on an item with no published tick record (#835)', async () => {
    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    for (const it of (res.body as ItemsIndex).items) expect('tickOutcome' in it).toBe(false);
  });

  it('never puts a queued key on a files item', async () => {
    const res = await request(app.getHttpServer()).get('/api/items').expect(200);
    const bug = (res.body as ItemsIndex).items.find((i) => i.source === 'files');
    expect(bug).toBeDefined();
    expect('queued' in (bug ?? {})).toBe(false);
  });

  it('counts a tracker project over the cache, excluding done exactly as today', async () => {
    const res = await request(app.getHttpServer()).get('/api/projects').expect(200);
    const summary = (res.body as ProjectSummary[]).find((p) => p.name === 'tracker');
    // #31 is an open bug; #32 is closed-completed, so `done`, so uncounted.
    expect(summary?.counts).toEqual({ bugs: 1, ideas: 0, tasks: 0, refactors: 0, 'out-of-scope': 0 });
    expect(summary?.source).toBe('github');
  });

  it('gives a files project four nulls and the tracker project its connection state', async () => {
    const res = await request(app.getHttpServer()).get('/api/projects').expect(200);
    const summaries = res.body as ProjectSummary[];
    const filesSummary = summaries.find((p) => p.name === 'files');
    expect(filesSummary).toMatchObject({ source: 'files', repo: null, polledAt: null, access: null, detail: null });

    const trackerSummary = summaries.find((p) => p.name === 'tracker');
    expect(trackerSummary?.repo).toBe('futin/x');
    expect(trackerSummary?.access).toBe('ok');
    expect(typeof trackerSummary?.polledAt).toBe('string');
    expect(trackerSummary?.missing).toBe(false);
  });

  it('serves a tracker body by URN and a files body by path, from one route', async () => {
    const urn = await request(app.getHttpServer()).get('/api/items/body').query({ path: 'gh:futin/x#31' }).expect(200);
    expect(urn.text).toContain('## Cause');

    const index = (await request(app.getHttpServer()).get('/api/items').expect(200)).body as ItemsIndex;
    const filePath = index.items.find((i) => i.source === 'files')?.path as string;
    const fromDisk = await request(app.getHttpServer()).get('/api/items/body').query({ path: filePath }).expect(200);
    expect(fromDisk.text).toContain('## Symptom');
  });

  // #884: the hash an approval sends back (`ItemPlanReviewRequest.ifBodyHash`) — of exactly the text served.
  it('names the body it served by its sha256 in a header', async () => {
    const res = await request(app.getHttpServer()).get('/api/items/body').query({ path: 'gh:futin/x#31' }).expect(200);
    expect(res.headers[BODY_HASH_HEADER]).toBe(createHash('sha256').update(res.text).digest('hex'));
  });

  it('404s a URN whose repo nobody is connected to, without touching the files allowlist', async () => {
    await request(app.getHttpServer()).get('/api/items/body').query({ path: 'gh:someone/else#1' }).expect(404);
  });

  it('404s a cached repo the registry no longer connects — the gate is the registry, not the cache', async () => {
    // The issue IS in the poller's cache (the beforeEach ticked), and is
    // readable while the project is registered.
    await request(app.getHttpServer()).get('/api/items/body').query({ path: 'gh:futin/x#31' }).expect(200);

    // Disconnect the project by rewriting the registry the server re-reads per
    // request — the same event as someone running `unregister`. The cache is
    // untouched, so only the registry gate can produce the 404 below, which is
    // what makes this case pin the gate rather than "the cache happens to be
    // empty".
    writeFileSync(registryFile, JSON.stringify({ projects: [{ name: 'files', path: files, createdAt: '2026-08-26T00:00:00.000Z' }] }));
    await request(app.getHttpServer()).get('/api/items/body').query({ path: 'gh:futin/x#31' }).expect(404);
  });

  it('answers known: false for a tracker project’s uncommitted read', async () => {
    // The fixture is a real repo on `main` with a clean tree, so the FILES
    // answer here would be `{ paths: [], absent: [], known: true }` — see `gitInit`.
    const filesAnswer = await uncommittedItemPaths(tracker);
    expect(filesAnswer.known).toBe(true);

    const res = await request(app.getHttpServer()).get('/api/items/uncommitted').query({ project: tracker }).expect(200);
    // The question has no meaning for a project with no item files, and the
    // sheet's existing `known` gate keeps the chip off. Nothing derived reads
    // this, and it remains a sibling endpoint rather than a `BacklogItem`
    // field.
    expect(res.body).toEqual({ paths: [], absent: [], known: false });
  });

  it('never puts the token in a payload', async () => {
    // Asserted over every route this module serves, because "the token is
    // process-only" is a claim about the whole surface rather than about one
    // handler (spec §11).
    for (const path of ['/api/items', '/api/projects', '/api/trackers']) {
      const res = await request(app.getHttpServer()).get(path).expect(200);
      expect(JSON.stringify(res.body)).not.toContain(TOKEN_SENTINEL);
    }
  });
});

describe('a tracker project with no token', () => {
  let app: INestApplication;

  beforeEach(async () => {
    delete process.env[GITHUB_TOKEN_ENV];
    const tracker = project('tracker-no-token', GITHUB_MARKER);
    app = await build(makeRegistry([{ name: 'tracker', path: tracker }]));
  });

  afterEach(async () => {
    app.get(TrackerPollerService).disarm();
    await app.close();
  });

  it('reads access no-token and is explicitly not missing', async () => {
    const res = await request(app.getHttpServer()).get('/api/projects').expect(200);
    const summary = (res.body as ProjectSummary[])[0];
    expect(summary.access).toBe('no-token');
    // The sentence §5.4 spends a line on: `missing` keeps its one meaning —
    // no `backlog/` at all — and a connected project with an unreadable
    // credential still has its store.
    expect(summary.missing).toBe(false);
    expect(summary.polledAt).toBeNull();
    expect(summary.source).toBe('github');
  });
});

describe('GET /api/trackers', () => {
  let app: INestApplication;
  let files: string;

  beforeEach(async () => {
    files = project('files-origin');
    const tracker = project('tracker-card', GITHUB_MARKER);
    app = await build(makeRegistry([{ name: 'files', path: files }, { name: 'tracker', path: tracker }]));
    await app.get(TrackerPollerService).tick();
  });

  afterEach(async () => {
    app.get(TrackerPollerService).disarm();
    await app.close();
  });

  it('reports the platform without the token, and one row per registered project', async () => {
    const res = await request(app.getHttpServer()).get('/api/trackers').expect(200);
    const payload = res.body as TrackersPayload;
    expect(payload.platforms).toEqual([{ kind: 'github', hasToken: true, login: 'futin', limit: null, remaining: null, reset: null }]);

    const rows = payload.projects;
    expect(rows.map((r) => r.name).sort()).toEqual(['files', 'tracker']);
    const tracked = rows.find((r) => r.name === 'tracker');
    expect(tracked).toMatchObject({ source: 'github', repo: 'futin/x', access: 'ok', connect: null });
    // The files project's temp directory is not a git repo, so there is no
    // origin and nothing to suggest — `null`, never a guessed command.
    expect(rows.find((r) => r.name === 'files')).toMatchObject({ source: 'files', repo: null, connect: null });
  });
  it('answers 503 naming registry.json when the registry cannot be read (#349)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken = join(mkdtempSync(join(tmpdir(), 'bm-brokenreg-')), 'registry.json');
    writeFileSync(broken, '{"projects": [');
    const brokenApp = await build(broken);
    try {
      const res = await request(brokenApp.getHttpServer()).get('/api/trackers').expect(503);
      expect((res.body as { error: string }).error).toContain('registry.json');
    } finally {
      brokenApp.get(TrackerPollerService).disarm();
      await brokenApp.close();
      warn.mockRestore();
    }
  });
});

/*
 * #400: the two routes used to disagree about this marker — `/api/trackers` said `unsupported`, `/api/projects` said `github` — so the Sources card filed the
 * project under Files while the rail filed it under GitHub. The real `GithubSource`, because whether a marker can be honoured is that adapter's own answer.
 */
describe('a github marker with no valid repo', () => {
  let app: INestApplication;
  let badRepo: string;
  let noRepo: string;
  let valid: string;

  beforeEach(async () => {
    badRepo = project('bad-repo', JSON.stringify({ kind: 'github', repo: 'not a repo' }));
    noRepo = project('no-repo', JSON.stringify({ kind: 'github' }));
    valid = project('valid-repo', GITHUB_MARKER);
    app = await build(makeRegistry([{ name: 'bad', path: badRepo }, { name: 'none', path: noRepo }, { name: 'valid', path: valid }]));
    await app.get(TrackerPollerService).tick();
  });

  afterEach(async () => {
    app.get(TrackerPollerService).disarm();
    await app.close();
  });

  it('/api/projects and /api/trackers give the same answer, per path', async () => {
    const projects = (await request(app.getHttpServer()).get('/api/projects').expect(200)).body as ProjectSummary[];
    const trackers = ((await request(app.getHttpServer()).get('/api/trackers').expect(200)).body as TrackersPayload).projects;
    for (const [path, source] of [[badRepo, 'unsupported'], [noRepo, 'unsupported'], [valid, 'github']] as const) {
      expect(projects.find((p) => p.path === path)?.source).toBe(source);
      expect(trackers.find((p) => p.path === path)?.source).toBe(source);
    }
  });

  it('a broken row has zero counts, is not missing, and has no connection', async () => {
    const projects = (await request(app.getHttpServer()).get('/api/projects').expect(200)).body as ProjectSummary[];
    for (const path of [badRepo, noRepo]) {
      expect(projects.find((p) => p.path === path)).toMatchObject({
        missing: false,
        counts: { bugs: 0, ideas: 0, tasks: 0, refactors: 0, 'out-of-scope': 0 },
        repo: null,
        polledAt: null,
        access: null,
        detail: null,
        interval: null
      });
    }
  });

  it('/api/items holds exactly one error per broken project, and no item from either', async () => {
    const index = (await request(app.getHttpServer()).get('/api/items').expect(200)).body as ItemsIndex;
    for (const path of [badRepo, noRepo]) {
      expect(index.errors.filter((e) => e.startsWith(path))).toEqual([`${path}: backlog/source.json names no valid "repo" (expected "owner/name")`]);
      expect(index.items.filter((i) => i.projectPath === path)).toEqual([]);
    }
  });
});

// #835 — the seam from the cached comment to the row: a tick failure another machine published on #31 must survive the poller's body-blanking cache
// (`keepsBody`) and reach `GithubSource.list`'s `mapIssue`, or `tick.mjs decide` on this machine never sees it.
describe('a published tick outcome reaches the row', () => {
  it('maps the newest tick-outcome comment onto its issue', async () => {
    const tracker = project('tracker-tick', GITHUB_MARKER);
    gitInit(tracker);
    const record = { v: 1, outcome: 'failed', kind: 'execute', hash: 'c'.repeat(64), reason: 'tests red', host: 'a@mac', at: '2026-12-18T10:00:00.000Z' };
    const comment = {
      id: 900,
      issue_url: 'https://api.github.com/repos/futin/x/issues/31',
      body: `${TICK_OUTCOME_MARKER}\n\n\`\`\`json\n${JSON.stringify(record)}\n\`\`\`\n\ntick on a@mac recorded execute failed\n`,
      html_url: 'https://github.com/futin/x/issues/31#issuecomment-900',
      user: { login: 'futin' },
      created_at: '2026-12-18T10:00:00Z',
      updated_at: '2026-12-18T10:00:00Z'
    };
    const app = await build(makeRegistry([{ name: 'tracker-tick', path: tracker }]), fakeFetch(ISSUES, [comment]));
    try {
      await app.get(TrackerPollerService).tick();
      const res = await request(app.getHttpServer()).get('/api/items').expect(200);
      const row = (res.body as ItemsIndex).items.find((i) => i.id === '#31');
      expect(row?.tickOutcome).toEqual({ outcome: 'failed', kind: 'execute', hash: 'c'.repeat(64), at: record.at, host: 'a@mac' });
      expect('tickOutcome' in ((res.body as ItemsIndex).items.find((i) => i.id === '#32') ?? {})).toBe(false);
    } finally {
      app.get(TrackerPollerService).disarm();
      await app.close();
    }
  });
});

// The hold is derived from comments the poller already keeps. `list` and `find` map an issue through two separate calls, and a dispatch looks its item up
// through `find`: were that one to miss the claim or the attention comment, the board would draw a held item and a dispatch would still start it.
describe('an item a run stopped for a person', () => {
  it('carries the same hold through list and find, and costs no request', async () => {
    const tracker = project('tracker-hold', GITHUB_MARKER);
    gitInit(tracker);
    const runId = 'run-20261220-090000';
    const row = (id: number, body: string) => ({
      id,
      issue_url: 'https://api.github.com/repos/futin/x/issues/31',
      body,
      html_url: `https://github.com/futin/x/issues/31#issuecomment-${id}`,
      user: { login: 'futin' },
      created_at: '2026-12-20T09:05:00Z',
      updated_at: '2026-12-20T09:05:00Z'
    });
    const parked = renderClaim({
      v: 1,
      session: 's-1',
      host: 'me@box',
      phase: 'execute',
      at: '2026-12-20T08:00:00.000Z',
      heartbeat: '2026-12-20T09:00:00.000Z',
      counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
      run: { runId, startedAt: '2026-12-20T08:00:00.000Z', mergeMode: 'merge', questionMode: 'park', maxItems: null, base: 'main' },
      state: { stage: 'fixing', branch: 'orchestrate/31' },
      released: { at: '2026-12-20T09:05:00.000Z', reason: 'parked', by: 's-1' }
    });
    const comments = [row(900, parked), row(901, `<!-- bm:attention kind=parked run=${runId} -->\n\n@futin the worktree is dirty`)];
    let requests = 0;
    const inner = fakeFetch(ISSUES, comments);
    const counting = ((...args: Parameters<typeof fetch>) => {
      requests += 1;
      return inner(...args);
    }) as typeof fetch;
    const app = await build(makeRegistry([{ name: 'tracker-hold', path: tracker }]), counting);
    try {
      // The pending timer stays: the board read below arms the poller, which starts a sweep of its own when nothing is pending, and that sweep's requests
      // would be counted here.
      await app.get(TrackerPollerService).tick();
      const before = requests;
      const res = await request(app.getHttpServer()).get('/api/items').expect(200);
      const listed = (res.body as ItemsIndex).items.find((i) => i.id === '#31');
      expect(listed?.hold).toEqual({
        kind: 'parked',
        at: '2026-12-20T09:05:00.000Z',
        commentId: 900,
        run: runId,
        host: 'me@box',
        branch: 'orchestrate/31',
        reason: 'the worktree is dirty'
      });
      expect((await app.get(ItemsService).find('gh:futin/x#31'))?.hold).toEqual(listed?.hold);
      expect(requests).toBe(before);
    } finally {
      app.get(TrackerPollerService).disarm();
      await app.close();
    }
  });
});

// The queue a groom publishes on its claim, put on the items it lists. `list` draws the board and `find` decides a launch, so every case asks both.
describe('an item waiting in a groom', () => {
  const MINUTE = 60_000;
  const GROOMED = '## Symptom\n\nx\n\n## Cause\n\nc\n\n## Fix\n\nf\n';
  const UNGROOMED = '## Symptom\n\nx\n';
  let app: INestApplication | null = null;

  afterEach(async () => {
    app?.get(TrackerPollerService).disarm();
    await app?.close();
    app = null;
  });

  const issue = (number: number, over: Record<string, unknown> = {}) => ({
    ...ISSUES[0],
    number,
    title: `item ${number}`,
    body: UNGROOMED,
    html_url: `https://github.com/futin/x/issues/${number}`,
    ...over
  });

  const QUEUE_ISSUES = [
    issue(41),
    issue(42),
    issue(43, { body: GROOMED }),
    issue(44, { state: 'closed', state_reason: 'completed' }),
    issue(45, { labels: [{ name: 'type:idea' }] }),
    issue(46),
    issue(47)
  ];

  const claimComment = (id: number, onIssue: number, over: Partial<ClaimRecord>, beatAgo = MINUTE): GithubComment => {
    const beat = new Date(Date.now() - beatAgo).toISOString();
    return {
      id,
      issue_url: `https://api.github.com/repos/futin/x/issues/${onIssue}`,
      html_url: `https://github.com/futin/x/issues/${onIssue}#issuecomment-${id}`,
      user: { login: 'futin' },
      created_at: beat,
      updated_at: beat,
      body: renderClaim({
        v: 1,
        session: 's-a',
        host: 'u@pro',
        phase: 'groom',
        at: beat,
        heartbeat: beat,
        counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
        ...over
      })
    };
  };

  const listing = (beatAgo?: number) => [
    claimComment(900, 41, { next: [42, 43, 44, 45] }, beatAgo),
    claimComment(901, 47, { session: 's-b', next: [46] }, beatAgo)
  ];

  async function start(comments: unknown[], fetchImpl = fakeFetch(QUEUE_ISSUES, comments)): Promise<INestApplication> {
    const tracker = project('tracker-queue', GITHUB_MARKER);
    gitInit(tracker);
    app = await build(makeRegistry([{ name: 'tracker-queue', path: tracker }]), fetchImpl);
    await app.get(TrackerPollerService).tick();
    return app;
  }

  /** `queuedGroom` by issue number, only for the rows that carry the key at all, after proving that `find` says the same about every row. */
  async function queuedRows(running: INestApplication): Promise<Record<string, QueuedGroom | undefined>> {
    const res = await request(running.getHttpServer()).get('/api/items').expect(200);
    const out: Record<string, QueuedGroom | undefined> = {};
    const { items } = res.body as ItemsIndex;
    expect(items).toHaveLength(QUEUE_ISSUES.length);
    for (const row of items) {
      const found = await running.get(ItemsService).find(`gh:futin/x${row.id}`);
      expect([row.id, found !== null && 'queuedGroom' in found, found?.queuedGroom]).toEqual([row.id, 'queuedGroom' in row, row.queuedGroom]);
      if ('queuedGroom' in row) out[row.id] = row.queuedGroom;
    }
    return out;
  }

  it('marks the open, ungroomed ones it lists, and no other', async () => {
    expect(await queuedRows(await start(listing()))).toEqual({
      '#42': { session: 's-a', host: 'u@pro' },
      '#45': { session: 's-a', host: 'u@pro' },
      '#46': { session: 's-b', host: 'u@pro' }
    });
  });

  it('says dispatched on the items of a session this server started, and only on those', async () => {
    const running = await start(listing());
    running.get(DispatchRecordsService).record('s-a', { projectPath: '/p', itemPath: 'gh:futin/x#41', action: 'groom', machine: 'home', at: Date.now() });
    expect(await queuedRows(running)).toEqual({
      '#42': { session: 's-a', host: 'u@pro', dispatched: true },
      '#45': { session: 's-a', host: 'u@pro', dispatched: true },
      '#46': { session: 's-b', host: 'u@pro' }
    });
  });

  it('keeps the mark on an item a stale claim of another session still holds', async () => {
    const stale = claimComment(800, 42, { session: 's-dead' }, 60 * MINUTE);
    expect((await queuedRows(await start([stale, ...listing()])))['#42']).toEqual({ session: 's-a', host: 'u@pro' });
  });

  it('drops every mark sixteen minutes after the heartbeat', async () => {
    expect(await queuedRows(await start(listing(16 * MINUTE)))).toEqual({});
  });

  // The cache can hold a comment before the first full read: a claim this server posted is absorbed into it. One comment is no answer about a session's
  // NEWEST claim, so nothing is read off it until the listing has been read to its end once.
  it("marks nothing before the repo's comments were read once", async () => {
    const inner = fakeFetch(QUEUE_ISSUES);
    const failing = (async (...args: Parameters<typeof fetch>) =>
      String(args[0]).includes('/issues/comments?') ? new Response('{}', { status: 500 }) : inner(...args)) as typeof fetch;
    const running = await start([], failing);
    running.get(TrackerPollerService).absorbComment('futin/x', listing()[0]);
    expect(await queuedRows(running)).toEqual({});
  });
});
