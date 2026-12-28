import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fakeSyncStore } from '../helpers/tracker-sync';
import type { FakeSyncStore } from '../helpers/tracker-sync';
import { GITHUB_TIMEOUT_MS, GithubClient } from '../../server/src/tracker/github.client';
import { IDENTITY_RETRY_MS, LABELS_RETRY_MS, SECONDARY_BACKOFF_MS, SINCE_OVERLAP_MS, TrackerPollerService, keepsBody } from '../../server/src/tracker/poller.service';
import { POINTS_LABELS, TRACKER_LABELS } from '../../server/src/tracker/labels';
import { claimsFor, renderClaim } from '../../server/src/tracker/claim';
import { CLAIM_MARKER, TICK_OUTCOME_MARKER } from '../../shared/types';
import { ATTENTION_LINE, ATTENTION_PREFIX } from '../../server/src/tracker/attention';
import { GITHUB_TOKEN_ENV } from '../../server/src/tracker/token.util';
import { makeProject } from '../helpers/store';
import { ISSUES_READ, REPO_COMMENTS_READ, listServer } from '../helpers/github-lists';
import type { ListServer } from '../helpers/github-lists';
import type { RegistryService } from '../../server/src/registry/registry.service';

/**
 * The poller against a fake `fetch` (task-45, spec §12.2). Every branch this
 * suite drives is one a live-network test could never schedule — a `304`, a
 * `403` at the hourly limit, a secondary limit, a second page — which is
 * exactly why `GithubClient` takes its `fetch` through the constructor and
 * carries no Nest decorators.
 *
 * Real temp directories for the projects, the same choice
 * `test/items/source-resolve.test.ts` makes: the "armed only while something is
 * connected" rule is resolved through `resolveSource` reading a real marker
 * file, and a stubbed `fs` would assert the stub's idea of that.
 */

const dirs: string[] = [];

function githubProject(repo = 'futin/x'): string {
  const root = makeProject('tracker', [], JSON.stringify({ kind: 'github', repo }));
  dirs.push(root);
  return root;
}

function filesProject(): string {
  const root = makeProject('files', []);
  dirs.push(root);
  return root;
}

function registryOf(...paths: string[]): RegistryService {
  return {
    load: () => ({ projects: paths.map((path, i) => ({ name: `p${i}`, path, createdAt: '2026-08-26T00:00:00.000Z' })) })
  } as unknown as RegistryService;
}

/** One recorded call plus the canned answer for it. */
interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

interface Canned {
  status: number;
  body?: unknown;
  /** The body's text, sent as it is — for one that is not JSON. */
  raw?: string;
  /** The headers land and the body breaks off: `text()` rejects, as undici's does on a socket that closes mid-body. */
  breaksOff?: boolean;
  headers?: Record<string, string>;
}

/**
 * A fake `fetch` built from a rule table. Each rule's key is a SUBSTRING of the
 * URL — so a case names the endpoint it cares about (`/issues?`, `/labels`)
 * and stays readable — optionally prefixed with a method (`POST /labels`),
 * which matters because listing labels and creating one are the same URL and
 * differ only by verb. The first matching rule wins, so a case can put a
 * specific rule ahead of a general one, and the answer may be a function of
 * how many times that rule has matched.
 */
function fakeFetch(rules: [string, Canned | ((call: number) => Canned)][]): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const counts = new Map<string, number>();
  const impl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined
    });
    const method = init?.method ?? 'GET';
    for (const [rule, answer] of rules) {
      const verb = /^(GET|POST|PATCH|DELETE) /.exec(rule);
      const needle = verb === null ? rule : rule.slice(verb[0].length);
      if (verb !== null && verb[1] !== method) continue;
      if (!url.includes(needle)) continue;
      const n = (counts.get(rule) ?? 0) + 1;
      counts.set(rule, n);
      const canned = typeof answer === 'function' ? answer(n) : answer;
      const headers = new Headers(canned.headers ?? {});
      if (canned.status === 304) return new Response(null, { status: 304, headers });
      if (canned.breaksOff) return { status: canned.status, ok: true, headers, text: () => Promise.reject(new TypeError('terminated')) } as unknown as Response;
      return new Response(canned.raw ?? JSON.stringify(canned.body ?? {}), { status: canned.status, headers });
    }
    // The default answer is an EMPTY LIST, not `{}`: every endpoint this
    // client calls returns an array, and a case that does not mention one
    // (the comments read, most often) should get a well-formed empty answer
    // rather than a shape no GitHub endpoint produces.
    return new Response('[]', { status: 200 });
  };
  return { fetch: impl as unknown as typeof fetch, calls };
}

function poller(registry: RegistryService, rules: [string, Canned | ((call: number) => Canned)][]): { poller: TrackerPollerService; calls: Call[] } {
  const { fetch, calls } = fakeFetch(rules);
  return { poller: new TrackerPollerService(registry, new GithubClient(fetch), fakeSyncStore().repo), calls };
}

const issue = (number: number, updated: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  number,
  title: `issue ${number}`,
  body: 'x',
  html_url: `https://github.com/futin/x/issues/${number}`,
  state: 'open',
  state_reason: null,
  created_at: '2026-09-01T00:00:00Z',
  updated_at: updated,
  labels: [{ name: 'type:bug' }],
  assignees: [],
  ...over
});

/** Every label already present, so the bootstrap creates none — the default
 *  for cases that are not about the bootstrap. */
const LABELS_PRESENT: Canned = { status: 200, body: TRACKER_LABELS.map((l) => ({ name: l.name })) };

const ORIGINAL_TOKEN = process.env[GITHUB_TOKEN_ENV];

beforeEach(() => {
  process.env[GITHUB_TOKEN_ENV] = 'tok';
});

afterEach(() => {
  if (ORIGINAL_TOKEN === undefined) delete process.env[GITHUB_TOKEN_ENV];
  else process.env[GITHUB_TOKEN_ENV] = ORIGINAL_TOKEN;
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('armed, idle, off', () => {
  it('arms when a project resolves to github and a token is present', async () => {
    const { poller: p } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.arm();
    await p.tick();
    expect(p.armed).toBe(true);
    p.disarm();
  });

  it('does not arm without a token', async () => {
    delete process.env[GITHUB_TOKEN_ENV];
    const { poller: p, calls } = poller(registryOf(githubProject()), []);
    await p.arm();
    await p.tick();
    expect(p.armed).toBe(false);
    // Not one request: "off" means this loop does nothing at all, the same
    // claim the watchdog's own off state makes.
    expect(calls).toHaveLength(0);
  });

  it('does not arm when no project resolves to github', async () => {
    const { poller: p, calls } = poller(registryOf(filesProject()), []);
    await p.arm();
    await p.tick();
    expect(p.armed).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('does not arm when both are missing', async () => {
    delete process.env[GITHUB_TOKEN_ENV];
    const { poller: p } = poller(registryOf(filesProject()), []);
    await p.arm();
    await p.tick();
    expect(p.armed).toBe(false);
  });
});

describe('syncing', () => {
  it('sends no since on the first sync and consumes every page', async () => {
    const page2 = 'https://api.github.com/repositories/1/issues?page=2';
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['page=2', { status: 200, body: [issue(2, '2026-09-02T00:00:00Z')] }],
      ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')], headers: { link: `<${page2}>; rel="next"` } }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();

    const first = calls.find((c) => c.url.includes('/issues?state=all'));
    expect(first?.url).not.toContain('since=');
    // Both pages consumed, not just the first: a poller that stopped at page
    // one would silently show a truncated backlog on any repo with more than
    // a hundred issues.
    expect(calls.some((c) => c.url === page2)).toBe(true);
    expect(p.issues('futin/x').map((i) => i.number)).toEqual([1, 2]);
    p.disarm();
  });

  // #332: one line per repo per process, at the end of its FIRST successful sync, so an empty cache after a restart can be told apart from one that filled
  // and was emptied later. Nothing on any later sync — at 15 s per repo that would be the whole log.
  it('logs one cold-sync line per repo with the count, and nothing on later syncs', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const page2 = 'https://api.github.com/repositories/1/issues?page=2';
      const { poller: p, calls } = poller(registryOf(githubProject()), [
        ['page=2', { status: 200, body: [issue(2, '2026-09-02T00:00:00Z')] }],
        ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')], headers: { link: `<${page2}>; rel="next"` } }],
        ['/labels', LABELS_PRESENT]
      ]);
      await p.tick();
      const cold = log.mock.calls.map((c) => String(c[0])).filter((line) => line.includes('cold sync'));
      expect(cold).toEqual(['tracker futin/x: cold sync 200 — 2 issues cached, 2 page(s)']);

      const before = calls.filter((c) => c.url.includes('/issues?state=all')).length;
      await p.tick();
      // The second tick did sync — otherwise "no second line" would prove nothing.
      expect(calls.filter((c) => c.url.includes('/issues?state=all')).length).toBeGreaterThan(before);
      expect(log.mock.calls.filter((c) => String(c[0]).includes('cold sync'))).toHaveLength(1);
      p.disarm();
    } finally {
      log.mockRestore();
    }
  });

  it('upserts on an inclusive since rather than duplicating', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')] }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    expect(p.issues('futin/x')).toHaveLength(1);

    // The second tick sends the high-water mark, moved back by the overlap,
    // and GitHub answers with the same issue, because `since` is inclusive.
    // The cache is keyed by issue number, so the count does not grow.
    await p.tick();
    expect(p.issues('futin/x')).toHaveLength(1);
    const second = calls.filter((c) => c.url.includes('/issues?state=all'))[1];
    expect(second.url).toContain(`since=${encodeURIComponent('2026-08-31T23:55:00.000Z')}`);
    p.disarm();
  });

  /**
   * The brickwright#28 incident (2026-09-29). GitHub's listing is eventually consistent, so one response can carry an issue edited at 10:00:48 and still miss
   * one created at 10:00:30. With `since` equal to the mark, every later read asks from 10:00:48 and the missing issue is never returned again. Asking
   * from five minutes behind the mark is what lets the late row land.
   */
  it('asks from behind the mark, so an issue a lagging response missed still lands', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      [
        '/issues?',
        (n): Canned =>
          n === 1
            ? { status: 200, body: [issue(27, '2026-09-29T14:50:24Z'), issue(22, '2026-09-29T14:50:48Z')] }
            : { status: 200, body: [issue(28, '2026-09-29T14:50:30Z'), issue(22, '2026-09-29T14:50:48Z')] }
      ],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    await p.tick();

    const second = calls.filter((c) => c.url.includes('/issues?state=all'))[1];
    expect(second.url).toContain(`since=${encodeURIComponent('2026-09-29T14:45:48.000Z')}`);
    expect(p.issues('futin/x').map((i) => i.number)).toEqual([22, 27, 28]);
    p.disarm();
  });

  /**
   * #852: the mark says "everything up to here has been read from the list", and one written issue proves nothing about the others. So a write moves no mark:
   * the next read asks from behind the last issue the LIST returned, and gets the written one back with whatever else changed.
   */
  it('asks from behind the last listed issue after an absorbed write, because a write moves no mark', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [issue(1, '2026-09-29T14:00:00Z')] }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    p.absorbIssue('futin/x', issue(2, '2026-09-29T14:50:48Z') as never);
    await p.tick();

    const second = calls.filter((c) => c.url.includes('/issues?state=all'))[1];
    expect(second.url).toContain(`since=${encodeURIComponent('2026-09-29T13:55:00.000Z')}`);
    p.disarm();
  });

  it('shows an absorbed write at once, before any tick', () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), []);
    p.absorbIssue('futin/x', issue(3, '2026-09-29T14:50:48Z') as never);
    expect(p.issues('futin/x').map((i) => i.number)).toEqual([3]);
    expect(calls).toHaveLength(0);
  });

  /** #852, the reported case: a session's `start` or `new` on a repo the cold sweep had not reached yet cut that repo's first read to the last few minutes.
   *  The fake answers a `since` read with the written issue alone, as GitHub would, so the missing backlog shows in the cache and not only in the URL. */
  it('sends no since on the first sync after a write, so the whole backlog still loads', async () => {
    const written = issue(3, '2026-09-29T14:50:48Z');
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['since=', { status: 200, body: [written] }],
      ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z'), issue(2, '2026-09-02T00:00:00Z'), written] }],
      ['/labels', LABELS_PRESENT]
    ]);
    p.absorbIssue('futin/x', written as never);
    await p.tick();

    const first = calls.find((c) => c.url.includes('/issues?state=all'));
    expect(first?.url).not.toContain('since=');
    expect(p.issues('futin/x').map((i) => i.number)).toEqual([1, 2, 3]);
    p.disarm();
  });

  /** The same hole with a mark already set: the list is read oldest first, so a cold read that failed part-way leaves a mark that is right for the retry, and
   *  a write in between must not push it past the pages nobody has read. This is why the rule is "a write never moves it" and not "not while cold". */
  it('retries a cold read that failed part-way from where it stopped, whatever was written in between', async () => {
    const page2 = 'https://api.github.com/repositories/1/issues?page=2';
    const written = issue(3, '2026-09-29T14:50:48Z');
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['page=2', { status: 500, body: {} }],
      // The retry's correct `since`: five minutes behind issue 1, the last row of the page that did arrive.
      [`since=${encodeURIComponent('2026-08-31T23:55:00.000Z')}`, { status: 200, body: [issue(1, '2026-09-01T00:00:00Z'), issue(2, '2026-09-02T00:00:00Z'), written] }],
      ['since=', { status: 200, body: [written] }],
      ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')], headers: { link: `<${page2}>; rel="next"` } }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    expect((await p.summary('futin/x')).polledAt).toBeNull();
    p.absorbIssue('futin/x', written as never);
    await p.tick();

    const reads = calls.filter((c) => c.url.includes('/issues?state=all'));
    expect(reads).toHaveLength(2);
    expect(reads[1].url).toContain(`since=${encodeURIComponent('2026-08-31T23:55:00.000Z')}`);
    expect(p.issues('futin/x').map((i) => i.number)).toEqual([1, 2, 3]);
    p.disarm();
  });

  /** The pull-request index is filled by the same read, so the same write cut it short too. An open PR absorbed beside the issue write moves no mark either;
   *  PR 2, older than both, is known only if the first tick read the whole list. */
  it('still learns the older pull requests on the first tick after a write and an open pull request were absorbed', async () => {
    const written = issue(3, '2026-09-29T14:50:48Z');
    const openPull = issue(4, '2026-09-29T14:51:00Z', { body: 'Closes #3', pull_request: { url: 'u', merged_at: null } });
    const olderPull = issue(2, '2026-09-02T00:00:00Z', { body: 'Closes #1', pull_request: { url: 'u', merged_at: null } });
    const { poller: p } = poller(registryOf(githubProject()), [
      ['since=', { status: 200, body: [written, openPull] }],
      ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z'), olderPull, written, openPull] }],
      ['/labels', LABELS_PRESENT]
    ]);
    p.absorbIssue('futin/x', written as never);
    p.absorbIssue('futin/x', openPull as never);
    await p.tick();

    // `reviewPullOpen` answers `true` for an unsynced repo, so the sync has to have finished for the two answers below to come from the index.
    expect((await p.summary('futin/x')).polledAt).not.toBeNull();
    expect(p.reviewPullOpen('futin/x', 1)).toBe(true);
    expect(p.reviewPullOpen('futin/x', 3)).toBe(true);
    p.disarm();
  });

  /** Bug #234: the per-stamp body record `patchBody` reads. GitHub's stamp has one-second resolution, so two bodies under one stamp is two edits
   *  inside a second — ambiguous, and never an answer. */
  it('forgets a stamp seen with two different bodies', () => {
    const { poller: p } = poller(registryOf(githubProject()), []);
    p.absorbIssue('futin/x', issue(1, '2026-09-29T14:00:00Z', { body: 'first' }) as never);
    expect(p.bodyHashAt('futin/x', 1, '2026-09-29T14:00:00Z')).toBe(createHash('sha256').update('first').digest('hex'));
    p.absorbIssue('futin/x', issue(1, '2026-09-29T14:00:00Z', { body: 'second' }) as never);
    expect(p.bodyHashAt('futin/x', 1, '2026-09-29T14:00:00Z')).toBeUndefined();
    // Poisoned for good: the first body coming back under that stamp does not un-poison it.
    p.absorbIssue('futin/x', issue(1, '2026-09-29T14:00:00Z', { body: 'first' }) as never);
    expect(p.bodyHashAt('futin/x', 1, '2026-09-29T14:00:00Z')).toBeUndefined();
  });

  it('keeps the 32 most recent stamps per issue and evicts the oldest', () => {
    const { poller: p } = poller(registryOf(githubProject()), []);
    const stamps = Array.from({ length: 33 }, (_, i) => `2026-09-29T14:00:${String(i).padStart(2, '0')}Z`);
    for (const stamp of stamps) p.absorbIssue('futin/x', issue(1, stamp) as never);
    expect(p.bodyHashAt('futin/x', 1, stamps[0])).toBeUndefined();
    expect(p.bodyHashAt('futin/x', 1, stamps[1])).toBeDefined();
    expect(p.bodyHashAt('futin/x', 1, stamps[32])).toBe(createHash('sha256').update('x').digest('hex'));
    expect(p.bodyHashAt('futin/x', 2, stamps[32])).toBeUndefined();
    expect(p.bodyHashAt('futin/y', 1, stamps[32])).toBeUndefined();
  });

  /** The URL is a function of the mark alone — never of the clock — so a quiet repo re-sends the same URL and its ETag still earns a `304`. */
  it('re-sends the same since and the ETag while the mark holds still', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', (n): Canned => (n === 1 ? { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')], headers: { etag: 'W/"abc"' } } : { status: 304 })],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    await p.tick();
    await p.tick();

    const reads = calls.filter((c) => c.url.includes('/issues?state=all'));
    expect(reads[1].url).toBe(reads[2].url);
    expect(reads[2].headers['if-none-match']).toBe('W/"abc"');
    p.disarm();
  });

  it('leaves the cache untouched and moves polledAt on a 304', async () => {
    const { poller: p } = poller(registryOf(githubProject()), [
      ['/issues?', (n): Canned => (n === 1 ? { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')], headers: { etag: 'W/"abc"' } } : { status: 304 })],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    const after = (await p.summary('futin/x'));
    expect(after.polledAt).not.toBeNull();

    // Two milliseconds, so the two stamps cannot land in the same one: the
    // assertion below is STRICTLY newer, which is what tells "the 304 branch
    // stamped it" apart from "the 304 branch left it alone", and an equality
    // that happened to hold because both ticks ran inside one millisecond would
    // report the second as the first.
    await new Promise((resolve) => setTimeout(resolve, 2));

    await p.tick();
    // The cache is untouched — nothing changed, so there is nothing to absorb —
    // and `polledAt` MOVES, because the age the board renders means "since we
    // last successfully checked" and a 304 is a successful check. Task-45
    // shipped the opposite reading against spec §12.2 and recorded the
    // disagreement; task-46 settled it in the spec's favour.
    expect(p.issues('futin/x')).toHaveLength(1);
    expect((await p.summary('futin/x')).access).toBe('ok');
    const moved = (await p.summary('futin/x')).polledAt;
    expect(moved).not.toBeNull();
    // Strictly newer, not merely different: a stamp that moved BACKWARDS would
    // satisfy an inequality and would be a clock bug rather than a poll.
    expect(Date.parse(moved as string)).toBeGreaterThan(Date.parse(after.polledAt as string));
    p.disarm();
  });

  it('sends If-None-Match once it has an ETag', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [], headers: { etag: 'W/"abc"' } }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    await p.tick();
    const second = calls.filter((c) => c.url.includes('/issues?state=all'))[1];
    expect(second.headers['if-none-match']).toBe('W/"abc"');
    p.disarm();
  });

  it('drops pull requests out of the cache', async () => {
    const { poller: p } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z'), issue(2, '2026-09-02T00:00:00Z', { pull_request: { url: 'u' } })] }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    expect(p.issues('futin/x').map((i) => i.number)).toEqual([1]);
    p.disarm();
  });

  it('asks for the repo comments on every tick, including one whose issues read was a 304', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues/comments', { status: 200, body: [] }],
      // Changed on the first tick, unchanged on the second — so the second
      // tick's comments call is the one a "only when the issues read changed"
      // implementation would skip.
      ['/issues?', (n): Canned => (n === 1 ? { status: 200, body: [], headers: { etag: 'W/"abc"' } } : { status: 304 })],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    await p.tick();
    // Asserted explicitly BECAUSE nothing reads the result in this phase: a
    // call with no reader is exactly the kind of thing a later edit drops as
    // dead, and phase 3's claim watching depends on it already being paid for.
    expect(calls.filter((c) => c.url.includes('/issues/comments')).length).toBe(2);
    p.disarm();
  });
});

describe('a GitHub that never answers (#584)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('ends the tick within the client deadline and records the sweep as failed, not hanging on undici\'s 300 s', async () => {
    jest.useFakeTimers();
    // Labels answer, so the bootstrap is not what is under test; every other request — the issues read first among them — never settles.
    const impl = (url: string): Promise<Response> =>
      url.includes('/labels') ? Promise.resolve(new Response(JSON.stringify(LABELS_PRESENT.body), { status: 200 })) : new Promise<Response>(() => undefined);
    const p = new TrackerPollerService(registryOf(githubProject()), new GithubClient(impl as unknown as typeof fetch), fakeSyncStore().repo);
    let settled = false;
    const tick = p.tick().then(() => {
      settled = true;
    });
    // A handful of deadlines, not 300 s: the tick makes a few calls in sequence and each one is bounded on its own.
    for (let i = 0; i < 5 && !settled; i++) await jest.advanceTimersByTimeAsync(GITHUB_TIMEOUT_MS);
    expect(settled).toBe(true);
    await tick;
    const summary = (await p.summary('futin/x'));
    expect(summary.access).toBe('error');
    expect(summary.detail).toBe(`timed out after ${GITHUB_TIMEOUT_MS} ms`);
    p.disarm();
  });
});

/**
 * #822: the tracker chain had no catch — a throw inside a sweep (a bug: nothing in `syncRepo` throws by design) rejected `tick()`, escaped the timer's
 * `void this.tick()` as an unhandled rejection and skipped `schedule()`, so polling stopped until the next board read re-armed it. The shared `PollChain`
 * logs it and makes the next link.
 */
describe('a sweep that throws (#822)', () => {
  it('logs tracker sweep failed:, does not reject, and leaves the chain armed', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { poller: p } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      ['/labels', LABELS_PRESENT]
    ]);
    jest.spyOn(p as unknown as { syncRepo: () => Promise<void> }, 'syncRepo').mockRejectedValueOnce(new Error('boom'));
    try {
      await expect(p.tick()).resolves.toBeUndefined();
      expect(warn.mock.calls.map((c) => String(c[0]))).toContain('tracker sweep failed: boom');
      expect(p.armed).toBe(true);
    } finally {
      p.disarm();
      warn.mockRestore();
    }
  });
});

describe('rate limits', () => {
  it('records rate-limited with the reset time and makes no further request until it', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    const summary = (await p.summary('futin/x'));
    expect(summary.access).toBe('rate-limited');
    expect(summary.detail).toContain(new Date(reset * 1000).toISOString());

    const before = calls.length;
    await p.tick();
    // Not one request while asleep — not even a conditional one. A 304 is free
    // against the budget but a 403 is not, and asking again before the reset
    // is how an app earns a secondary limit on top of the one it has.
    expect(calls.length).toBe(before);
    p.disarm();
  });

  it('backs off a minute on a secondary limit', async () => {
    const { poller: p } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 403, body: { message: 'You have exceeded a secondary rate limit' } }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    const summary = (await p.summary('futin/x'));
    expect(summary.access).toBe('rate-limited');
    expect(summary.detail).toContain(String(SECONDARY_BACKOFF_MS / 1000));
    p.disarm();
  });

  it('separates a forbidden repo from a missing one', async () => {
    const forbidden = poller(registryOf(githubProject()), [['/issues?', { status: 403, body: { message: 'Resource not accessible' } }]]);
    await forbidden.poller.tick();
    expect((await forbidden.poller.summary('futin/x')).access).toBe('forbidden');
    forbidden.poller.disarm();

    const missing = poller(registryOf(githubProject()), [['/issues?', { status: 404, body: { message: 'Not Found' } }]]);
    await missing.poller.tick();
    expect((await missing.poller.summary('futin/x')).access).toBe('not-found');
    missing.poller.disarm();
  });

  it('reads no-token whatever the last sync said', async () => {
    const { poller: p } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    expect((await p.summary('futin/x')).access).toBe('ok');
    delete process.env[GITHUB_TOKEN_ENV];
    // The credential is read per call, so removing it is visible at once —
    // a stale `ok` would be a lie the Sources card renders.
    expect((await p.summary('futin/x')).access).toBe('no-token');
    p.disarm();
  });
});

describe('the label bootstrap', () => {
  it('creates exactly the missing labels, once', async () => {
    const present = TRACKER_LABELS.slice(0, 5).map((l) => ({ name: l.name }));
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      ['POST /labels', { status: 201 }],
      ['GET /labels', { status: 200, body: present }]
    ]);
    await p.tick();

    const created = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/labels'));
    expect(created).toHaveLength(TRACKER_LABELS.length - present.length);

    const before = created.length;
    await p.tick();
    // Idempotent across ticks: the second sync creates nothing, which is the
    // half of "created idempotently" a single-tick test cannot see.
    expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/labels'))).toHaveLength(before);
    p.disarm();
  });

  /* A repo bootstrapped before orchestrator:queued, in-review and plan-review
     existed carries the other eight; its next sync must create exactly the
     ones it lacks (the six points labels too), and by name — a count alone would pass with the wrong
     labels created. */
  it('creates exactly orchestrator:queued, in-review, plan-review and the points labels for a repo that has the earlier eight', async () => {
    const eight = TRACKER_LABELS.filter((l) => l.name !== 'orchestrator:queued' && l.name !== 'in-review' && l.name !== 'plan-review' && !POINTS_LABELS.includes(l.name)).map((l) => ({ name: l.name }));
    expect(eight).toHaveLength(8);
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      ['POST /labels', { status: 201 }],
      ['GET /labels', { status: 200, body: eight }]
    ]);
    await p.tick();

    const created = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/labels'));
    expect(created.map((c) => (JSON.parse(c.body ?? '{}') as { name?: string }).name)).toEqual(['orchestrator:queued', 'in-review', 'plan-review', ...POINTS_LABELS]);
    p.disarm();
  });

  /* A repo bootstrapped when `in-review` and `plan-review` did not exist yet carries the other nine; its next sync creates exactly the ones it lacks, and
     by name. */
  it('creates exactly in-review, plan-review and the points labels for a repo that has the earlier nine', async () => {
    const nine = TRACKER_LABELS.filter((l) => l.name !== 'in-review' && l.name !== 'plan-review' && !POINTS_LABELS.includes(l.name)).map((l) => ({ name: l.name }));
    expect(nine).toHaveLength(9);
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      ['POST /labels', { status: 201 }],
      ['GET /labels', { status: 200, body: nine }]
    ]);
    await p.tick();

    const created = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/labels'));
    expect(created.map((c) => (JSON.parse(c.body ?? '{}') as { name?: string }).name)).toEqual(['in-review', 'plan-review', ...POINTS_LABELS]);
    p.disarm();
  });

  /* A repo bootstrapped when `plan-review` did not exist yet carries the other ten; its next sync creates exactly the ones it lacks, and by name. */
  it('creates exactly plan-review and the points labels for a repo that has the earlier ten', async () => {
    const ten = TRACKER_LABELS.filter((l) => l.name !== 'plan-review' && !POINTS_LABELS.includes(l.name)).map((l) => ({ name: l.name }));
    expect(ten).toHaveLength(10);
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      ['POST /labels', { status: 201 }],
      ['GET /labels', { status: 200, body: ten }]
    ]);
    await p.tick();

    const created = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/labels'));
    expect(created.map((c) => (JSON.parse(c.body ?? '{}') as { name?: string }).name)).toEqual(['plan-review', ...POINTS_LABELS]);
    p.disarm();
  });

  /* A repo bootstrapped before story points existed carries the other eleven; its next sync creates exactly the six it lacks, and by name. */
  it('creates exactly the six points labels for a repo that has the earlier eleven', async () => {
    const eleven = TRACKER_LABELS.filter((l) => !l.name.startsWith('points:')).map((l) => ({ name: l.name }));
    expect(eleven).toHaveLength(11);
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      ['POST /labels', { status: 201 }],
      ['GET /labels', { status: 200, body: eleven }]
    ]);
    await p.tick();

    const created = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/labels'));
    expect(created.map((c) => (JSON.parse(c.body ?? '{}') as { name?: string }).name)).toEqual(['points:1', 'points:2', 'points:3', 'points:5', 'points:8', 'points:13']);
    p.disarm();
  });

  it('creates none when the repo already has all seventeen', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    p.disarm();
  });

  it('treats an existing label case-insensitively', async () => {
    const shouty = TRACKER_LABELS.map((l) => ({ name: l.name.toUpperCase() }));
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      ['/labels', { status: 200, body: shouty }]
    ]);
    await p.tick();
    // GitHub label names preserve case but collide without it, so creating
    // `type:bug` beside `TYPE:BUG` is a 422 on every tick forever.
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    p.disarm();
  });

  it('survives a labels body that is not a list, and keeps ticking', async () => {
    const { poller: p } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [] }],
      // A 200 carrying valid JSON that is not the array the endpoint
      // documents. A `TypeError` here would end the whole sweep (and, before
      // #822's `PollChain`, the poll loop) rather than costing one read. The
      // client answers `status: 0` for it (`GithubClient.list`, #865), so the
      // label read is skipped and the repo stays `ok`.
      ['GET /labels', { status: 200, body: { message: 'not a list' } }]
    ]);
    await expect(p.tick()).resolves.toBeUndefined();
    expect((await p.summary('futin/x')).access).toBe('ok');
    p.disarm();
  });

  /**
   * #867: a readable repo whose token may not write refused every create on every 15 s sync — one list and up to eleven creates each time, a large share of the
   * hourly budget. A refusal now ends the attempt and holds the next one off for `LABELS_RETRY_MS`.
   */
  describe('a refusal is held off (#867)', () => {
    const FORBIDDEN: Canned = { status: 403, body: { message: 'Resource not accessible by personal access token' }, headers: { 'x-ratelimit-remaining': '4000' } };
    const T0 = Date.parse('2026-12-01T00:00:00Z');
    let now: jest.SpyInstance<number, []>;

    beforeEach(() => {
      now = jest.spyOn(Date, 'now').mockReturnValue(T0);
    });

    afterEach(() => {
      now.mockRestore();
    });

    const lists = (calls: Call[]): number => calls.filter((c) => c.method === 'GET' && c.url.includes('/labels')).length;
    const creates = (calls: Call[]): number => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/labels')).length;

    it('stops at the first refused create, does not repeat it on the next sync, and asks once more after LABELS_RETRY_MS', async () => {
      const { poller: p, calls } = poller(registryOf(githubProject()), [
        ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')] }],
        ['POST /labels', FORBIDDEN],
        ['GET /labels', { status: 200, body: [] }]
      ]);
      await p.tick();
      expect([lists(calls), creates(calls)]).toEqual([1, 1]);
      // The repo is readable, and the board shows its items rather than an error about a label.
      const summary = await p.summary('futin/x');
      expect([summary.access, summary.detail]).toEqual(['ok', null]);
      expect(p.issues('futin/x').map((i) => i.number)).toEqual([1]);

      for (let at = 15_000; at < LABELS_RETRY_MS; at += 15_000) {
        now.mockReturnValue(T0 + at);
        await p.tick();
      }
      expect([lists(calls), creates(calls)]).toEqual([1, 1]);

      now.mockReturnValue(T0 + LABELS_RETRY_MS);
      await p.tick();
      expect([lists(calls), creates(calls)]).toEqual([2, 2]);
      p.disarm();
    });

    it('holds off a refused label list too, and creates nothing', async () => {
      const { poller: p, calls } = poller(registryOf(githubProject()), [
        ['/issues?', { status: 200, body: [] }],
        ['/labels', FORBIDDEN]
      ]);
      await p.tick();
      now.mockReturnValue(T0 + LABELS_RETRY_MS - 1);
      await p.tick();
      expect([lists(calls), creates(calls)]).toEqual([1, 0]);
      expect((await p.summary('futin/x')).access).toBe('ok');
      now.mockReturnValue(T0 + LABELS_RETRY_MS);
      await p.tick();
      expect([lists(calls), creates(calls)]).toEqual([2, 0]);
      p.disarm();
    });

    it.each([
      ['a create', 'POST /labels', 1],
      ['the list', 'GET /labels', 0]
    ])('puts the repo to sleep when %s meets the hourly limit, and sends no further create', async (_what, rule, sent) => {
      const reset = T0 / 1000 + 600;
      const { poller: p, calls } = poller(registryOf(githubProject()), [
        ['/issues?', { status: 200, body: [] }],
        [rule, { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }],
        ['GET /labels', { status: 200, body: [] }]
      ]);
      await p.tick();
      expect(creates(calls)).toBe(sent);
      const summary = await p.summary('futin/x');
      expect(summary.access).toBe('rate-limited');
      expect(summary.detail).toContain(new Date(reset * 1000).toISOString());

      const reads = (): number => calls.filter((c) => c.url.includes('/repos/')).length;
      const before = reads();
      now.mockReturnValue(T0 + 599_000);
      await p.tick();
      expect(reads()).toBe(before);

      // The sleep is the only wait a limit asks for: the first sync after the reset reaches the labels again.
      now.mockReturnValue(T0 + 600_000);
      await p.tick();
      expect(lists(calls)).toBe(2);
      p.disarm();
    });

    it('goes on past a 422, which means the label is there, and does not ask again', async () => {
      const { poller: p, calls } = poller(registryOf(githubProject()), [
        ['/issues?', { status: 200, body: [] }],
        ['POST /labels', (n): Canned => (n === 1 ? { status: 422, body: { message: 'Validation Failed' } } : { status: 201 })],
        ['GET /labels', { status: 200, body: [] }]
      ]);
      await p.tick();
      expect(creates(calls)).toBe(TRACKER_LABELS.length);
      now.mockReturnValue(T0 + LABELS_RETRY_MS);
      await p.tick();
      expect([lists(calls), creates(calls)]).toEqual([1, TRACKER_LABELS.length]);
      p.disarm();
    });

    it('stops asking for good once the creates succeed after a hold-off', async () => {
      const { poller: p, calls } = poller(registryOf(githubProject()), [
        ['/issues?', { status: 200, body: [] }],
        ['POST /labels', (n): Canned => (n === 1 ? { status: 500, body: { message: 'boom' } } : { status: 201 })],
        ['GET /labels', { status: 200, body: [] }]
      ]);
      await p.tick();
      expect(creates(calls)).toBe(1);
      for (const at of [1, 2, 3]) {
        now.mockReturnValue(T0 + at * LABELS_RETRY_MS);
        await p.tick();
      }
      expect([lists(calls), creates(calls)]).toEqual([2, 1 + TRACKER_LABELS.length]);
      p.disarm();
    });

    /**
     * The guard for the next extra request, whatever its name: everything but the two list reads is refused for an hour of 15 s syncs. The fixture makes every
     * extra request the poller has: a MEMBER to resolve, a merged PR whose base an `in-review` issue waits on, that issue's `execute/` branch, missing labels,
     * and the viewer. The cap is 60 viewer reads (`IDENTITY_RETRY_MS`) plus 12 each (one per five minutes) of the permission read, the PR read, the branch
     * read, the label list and the label create.
     * One request asked on every sync is 240 by itself, so it cannot fit.
     */
    const HOURLY_CAP = 60 + 5 * 12;

    it.each<[string, [string, Canned][]]>([
      ['the two list reads', []],
      ['the two list reads and the label list, so the creates are reached', [['GET /labels', { status: 200, body: [] }]]]
    ])('spends at most the capped number of extra requests in one hour on a repo that refuses everything but %s', async (_what, allowed) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const merged = '2026-10-25T09:00:00Z';
        const rows = [
          issue(1, '2026-09-01T00:00:00Z', { labels: [{ name: 'type:bug' }, { name: 'in-review' }], author_association: 'MEMBER', user: { login: 'alice' } }),
          issue(2, '2026-09-01T00:00:00Z', { body: 'Refs #1', state: 'closed', closed_at: merged, pull_request: { merged_at: merged } })
        ];
        const { poller: p, calls } = poller(registryOf(githubProject()), [
          ['/issues?', { status: 200, body: rows }],
          ['/issues/comments?', { status: 200, body: [] }],
          ...allowed,
          ['', FORBIDDEN]
        ]);
        for (let at = 0; at < 60 * 60_000; at += 15_000) {
          now.mockReturnValue(T0 + at);
          await p.tick();
        }
        p.disarm();
        const isListRead = (c: Call): boolean => c.url.includes('/issues?') || c.url.includes('/issues/comments?');
        // Every sync ran to its extra requests, and the fixture reaches each of them; without this a quiet hour would prove nothing.
        expect(calls.filter(isListRead)).toHaveLength(480);
        const extra = calls.filter((c) => !isListRead(c));
        for (const part of ['/permission', '/pulls/2', '/git/matching-refs/', '/labels', '/user']) expect(extra.some((c) => c.url.includes(part))).toBe(true);
        expect(creates(calls) > 0).toBe(allowed.length > 0);
        expect(extra.length).toBeLessThanOrEqual(HOURLY_CAP);
        expect((await p.summary('futin/x')).access).toBe('ok');
      } finally {
        warn.mockRestore();
      }
    });
  });
});

describe('the viewer login (#270)', () => {
  // `GET /user`, matched on the full path so no `/repos/…` URL can hit it.
  const USER = 'api.github.com/user';
  const userCalls = (calls: Call[]): number => calls.filter((c) => c.url.endsWith('/user')).length;

  it('a failed GET /user is not cached: the next claim asks again, and a success is then cached', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      [USER, (n) => (n === 1 ? { status: 502, body: { message: 'bad gateway' } } : { status: 200, body: { login: 'futin' } })]
    ]);
    expect(await p.viewerLogin('tok')).toBeNull();
    expect(await p.viewerLogin('tok')).toBe('futin');
    expect(await p.viewerLogin('tok')).toBe('futin');
    expect(userCalls(calls)).toBe(2);
  });

  it('a sweep whose GET /user failed does not poison the claim path', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      [USER, (n) => (n === 1 ? { status: 500 } : { status: 200, body: { login: 'futin' } })],
      ['/issues?', { status: 200, body: [] }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    expect(p.platform().login).toBeNull();
    expect(await p.viewerLogin('tok')).toBe('futin');
    expect(p.platform().login).toBe('futin');
    expect(userCalls(calls)).toBe(2);
    p.disarm();
  });

  it('the sweep retries a failed GET /user only once IDENTITY_RETRY_MS has passed, then stops asking', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      [USER, (n) => (n === 1 ? { status: 401, body: { message: 'Bad credentials' } } : { status: 200, body: { login: 'futin' } })],
      ['/issues?', { status: 200, body: [] }],
      ['/labels', LABELS_PRESENT]
    ]);
    const t0 = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      await p.tick();
      await p.tick();
      expect(userCalls(calls)).toBe(1);
      expect(p.platform().login).toBeNull();
      now.mockReturnValue(t0 + IDENTITY_RETRY_MS);
      await p.tick();
      expect(userCalls(calls)).toBe(2);
      expect(p.platform().login).toBe('futin');
      now.mockReturnValue(t0 + 10 * IDENTITY_RETRY_MS);
      await p.tick();
      expect(userCalls(calls)).toBe(2);
    } finally {
      now.mockRestore();
      p.disarm();
    }
  });
});

/**
 * #712 cause 1: the cold read keeps every comment the repo ever had, and only the claim and attention markers are ever read out of a body — so every other
 * body is blanked as it is cached. The row stays: its id drives the per-issue reconcile and its author feeds `writerLogins`.
 */
describe('comment bodies in the cache (#712)', () => {
  const comment = (id: number, body: string): Record<string, unknown> => ({
    id,
    body,
    user: { login: 'futin' },
    author_association: 'OWNER',
    issue_url: 'https://api.github.com/repos/futin/x/issues/1',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  });
  const claimBody = (): string =>
    renderClaim({
      v: 1,
      session: 'mac-1',
      phase: 'execute',
      at: '2026-12-01T10:00:00.000Z',
      heartbeat: new Date().toISOString(),
      counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 }
    });

  it('blanks a plain comment’s body and keeps a claim’s, so the claim still maps the item’s started', async () => {
    const both = (): Canned => ({ status: 200, body: [comment(10, 'a plain conversation comment'), comment(11, claimBody())] });
    const { poller: p } = poller(registryOf(githubProject()), [
      ['/issues/1/comments', both],
      ['/issues/comments', both],
      ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')] }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    const cached = new Map([...p.comments('futin/x')].map((c) => [c.id, c]));
    expect([...cached.keys()].sort()).toEqual([10, 11]);
    expect(cached.get(10)?.body).toBe('');
    expect(cached.get(10)?.user?.login).toBe('futin');
    expect(cached.get(11)?.body).toContain(CLAIM_MARKER);
    const claims = claimsFor(1, p.comments('futin/x'), p.writerLookup('futin/x'));
    expect(claims.map((c) => c.record.at)).toEqual(['2026-12-01T10:00:00.000Z']);
    p.disarm();
  });

  it('keeps a body exactly when a parser here could read it, and the attention prefix is where parseAttention’s line starts', () => {
    // `keepsBody` tests a plain prefix; `parseAttention` a regex. Were the regex to change its start, attention bodies would be blanked unseen.
    expect(ATTENTION_LINE.source.startsWith(`^${ATTENTION_PREFIX}`)).toBe(true);
    expect(keepsBody('<!-- bm:attention kind=parked run=run-20261201-100000 -->\nparked')).toBe(true);
    expect(keepsBody(`${CLAIM_MARKER}\n{}`)).toBe(true);
    // #835 — a tick's published failure is the third body a parser here reads (`parseTickOutcome`); blanked, every machine would re-run that failure.
    expect(keepsBody(`${TICK_OUTCOME_MARKER}\n{}`)).toBe(true);
    expect(keepsBody('LGTM, merging')).toBe(false);
    expect(keepsBody(null)).toBe(false);
    expect(keepsBody(undefined)).toBe(false);
  });

  it('keeps an attention comment’s body', async () => {
    const attention = '<!-- bm:attention kind=parked run=run-20261201-100000 -->\n@futin parked';
    const { poller: p } = poller(registryOf(githubProject()), [
      ['/issues/comments', { status: 200, body: [comment(12, attention)] }],
      ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')] }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    expect([...p.comments('futin/x')].map((c) => c.body)).toEqual([attention]);
    p.disarm();
  });
});

/**
 * #712 cause 4: a press naming a repo used to answer `done` without syncing it whenever a timer sweep was in flight or had ended under `SWEEP_FLOOR_MS` ago
 * — and that sweep chose its repos by `due`, so a `5m` repo inside its interval was never in it. A named press now joins only a sweep that holds its repo,
 * and floors on that repo's own `lastSyncAt`.
 */
describe('a press naming a repo the sweep skipped (#712)', () => {
  const A = 'futin/a';
  const B = 'futin/b';
  const realNow = Date.now.bind(Date);
  let skew = 0;
  let store: FakeSyncStore;
  let held: Promise<void> | null = null;

  beforeEach(() => {
    skew = 0;
    held = null;
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    store = fakeSyncStore({ [A]: '15s', [B]: '5m' });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Two repos over the shared fake; while `held` is set, A's issues read waits on it — the timer sweep this describe presses into. */
  function two(): { p: TrackerPollerService; issuesOf: (repo: string) => number } {
    const { fetch: inner, calls } = fakeFetch([
      ['/issues?', { status: 200, body: [] }],
      ['/labels', LABELS_PRESENT]
    ]);
    const gated = (async (url: string, init?: RequestInit) => {
      if (held !== null && url.includes(`/repos/${A}/issues?`)) await held;
      return inner(url, init);
    }) as unknown as typeof fetch;
    const p = new TrackerPollerService(registryOf(githubProject(A), githubProject(B)), new GithubClient(gated), store.repo);
    return { p, issuesOf: (repo) => calls.filter((c) => c.url.includes(`/repos/${repo}/issues?`)).length };
  }

  it('pressed while a timer sweep of only A is in flight, answers done only after B was requested, and B’s polledAt moved', async () => {
    const { p, issuesOf } = two();
    await p.tick();
    expect(issuesOf(B)).toBe(1);
    skew += 10_000;
    const stamp = (p as unknown as { stateOf(r: string): { polledAt: string | null } }).stateOf(B);
    stamp.polledAt = '2000-01-01T00:00:00.000Z';

    let release!: () => void;
    held = new Promise<void>((r) => (release = r));
    const timer = p.tick();
    let answered = false;
    const press = p.sweepNow(B).then((r) => {
      answered = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(answered).toBe(false);
    expect(issuesOf(B)).toBe(1);
    release();
    expect(await press).toEqual({ kind: 'done' });
    await timer;
    expect(issuesOf(B)).toBe(2);
    expect((await p.summary(B)).polledAt).not.toBe('2000-01-01T00:00:00.000Z');
    p.disarm();
  });

  it('pressed 2 s after a sweep that did not include B requests B; pressed 2 s after B itself synced, it makes no request', async () => {
    const { p, issuesOf } = two();
    await p.tick();
    skew += 10_000;
    await p.tick();
    expect(issuesOf(A)).toBe(2);
    expect(issuesOf(B)).toBe(1);

    skew += 2_000;
    expect(await p.sweepNow(B)).toEqual({ kind: 'done' });
    expect(issuesOf(B)).toBe(2);

    skew += 2_000;
    expect(await p.sweepNow(B)).toEqual({ kind: 'done' });
    expect(issuesOf(B)).toBe(2);
    p.disarm();
  });

  it('pressed for an `off` repo while a sweep of A is in flight, joins it and never requests the off repo', async () => {
    const { p, issuesOf } = two();
    await p.tick();
    expect(issuesOf(B)).toBe(1);
    // Off after its cold attempt: `sweepTargets` drops it, so a press must not force it in through the in-flight branch either.
    store.set(B, 'off');
    skew += 10_000;

    let release!: () => void;
    held = new Promise<void>((r) => (release = r));
    const timer = p.tick();
    const press = p.sweepNow(B);
    release();
    expect(await press).toEqual({ kind: 'done' });
    await timer;
    await p.tick();
    expect(issuesOf(B)).toBe(1);
    p.disarm();
  });
});

/**
 * A `200` whose body cannot be read (#865). Its ETag used to be stored as a good answer's, so the next tick sent it, got a `304`, and the cache stayed empty
 * or stale while the board read as healthy.
 */
describe('a 200 whose body cannot be read', () => {
  const ETAG = { etag: 'W/"bad"' };
  const UNREADABLE: [string, Canned][] = [
    ['breaks off mid-body', { status: 200, breaksOff: true, headers: ETAG }],
    ['is not JSON', { status: 200, raw: '<html>proxy</html>', headers: ETAG }],
    ['is a JSON object in place of the list', { status: 200, body: { message: 'hello' }, headers: ETAG }]
  ];
  const DETAIL = 'GitHub answered 200 with a body that could not be read';
  const issueReads = (calls: Call[]): Call[] => calls.filter((c) => c.url.includes('/issues?state=all'));
  const commentReads = (calls: Call[]): Call[] => calls.filter((c) => c.url.includes('/issues/comments?'));
  const claimComment = (updated: string): Record<string, unknown> => ({
    id: 900,
    issue_url: 'https://api.github.com/repos/futin/x/issues/1',
    html_url: 'https://github.com/futin/x/issues/1#issuecomment-900',
    created_at: updated,
    updated_at: updated,
    user: { login: 'futin' },
    author_association: 'OWNER',
    body: renderClaim({
      v: 1,
      session: 's-1',
      phase: 'execute',
      at: updated,
      heartbeat: updated,
      counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 }
    })
  });

  it.each(UNREADABLE)('issues: a cold sync whose 200 %s stores no ETag, reads as an error, and the next sync fills the board', async (_name, bad) => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', (n): Canned => (n === 1 ? bad : { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')], headers: { etag: 'W/"good"' } })],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    expect(await p.summary('futin/x')).toMatchObject({ access: 'error', detail: DETAIL, polledAt: null });

    await p.tick();
    expect(issueReads(calls)[1].headers['if-none-match']).toBeUndefined();
    expect(p.issues('futin/x').map((i) => i.number)).toEqual([1]);
    expect((await p.summary('futin/x')).access).toBe('ok');
    p.disarm();
  });

  it.each(UNREADABLE)('comments: a read whose 200 %s keeps the cached claims and is asked again with the ETag of the last good read', async (_name, bad) => {
    const first = claimComment('2026-09-01T00:00:00Z');
    const moved = claimComment('2026-09-01T00:10:00Z');
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      [
        '/issues/comments?',
        (n): Canned => (n === 1 ? { status: 200, body: [first], headers: { etag: 'W/"c1"' } } : n === 2 ? bad : { status: 200, body: [moved], headers: { etag: 'W/"c3"' } })
      ],
      // The per-issue reconcile reads the claim once and answers `304` after that, so only the repo-wide stream can move it.
      ['/issues/1/comments', (n): Canned => (n === 1 ? { status: 200, body: [first], headers: { etag: 'W/"i1"' } } : { status: 304 })],
      ['/issues?', { status: 200, body: [issue(1, '2026-09-01T00:00:00Z')] }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    await p.tick();
    expect([...p.comments('futin/x')].map((c) => [c.id, c.updated_at])).toEqual([[900, '2026-09-01T00:00:00Z']]);
    expect(await p.summary('futin/x')).toMatchObject({ access: 'error', detail: DETAIL });

    await p.tick();
    expect(commentReads(calls)).toHaveLength(3);
    expect(commentReads(calls)[2].headers['if-none-match']).toBe('W/"c1"');
    expect([...p.comments('futin/x')].map((c) => c.updated_at)).toEqual(['2026-09-01T00:10:00Z']);
    expect((await p.summary('futin/x')).access).toBe('ok');
    p.disarm();
  });

  /** One rule for both streams: the ETag is stored once the last page is in, so a sync that ends part-way leaves the one from before it. */
  it.each([
    ['issues', '/issues?', issueReads, [issue(1, '2026-09-01T00:00:00Z')]],
    ['comments', '/issues/comments?', commentReads, []]
  ] as const)('%s: page 1 lands and page 2 fails, and the stored ETag is the one from before that sync', async (_name, rule, reads, rows) => {
    const page2 = 'https://api.github.com/repositories/1/rows?page=2';
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['page=2', { status: 200, raw: 'not json' }],
      [
        rule,
        (n): Canned =>
          n === 2
            ? { status: 200, body: rows, headers: { etag: 'W/"partial"', link: `<${page2}>; rel="next"` } }
            : { status: 200, body: rows, headers: { etag: 'W/"whole"' } }
      ],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    await p.tick();
    expect((await p.summary('futin/x')).access).toBe('error');
    await p.tick();
    expect(reads(calls)[2].headers['if-none-match']).toBe('W/"whole"');
    p.disarm();
  });

  it.each([
    ['issues', '/issues?', issueReads, [issue(1, '2026-09-01T00:00:00Z')]],
    ['comments', '/issues/comments?', commentReads, []]
  ] as const)('%s: both pages land, and no ETag is kept, because page 1’s says nothing about page 2 (#876)', async (_name, rule, reads, rows) => {
    const page2 = 'https://api.github.com/repositories/1/rows?page=2';
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['page=2', { status: 200, body: [], headers: { etag: 'W/"page-2"' } }],
      [rule, { status: 200, body: rows, headers: { etag: 'W/"page-1"', link: `<${page2}>; rel="next"` } }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    await p.tick();
    expect(calls.some((c) => c.url === page2)).toBe(true);
    expect(reads(calls)[1].headers['if-none-match']).toBeUndefined();
    p.disarm();
  });

  it('an empty list is a success: it stamps polledAt and keeps its ETag', async () => {
    const { poller: p, calls } = poller(registryOf(githubProject()), [
      ['/issues?', { status: 200, body: [], headers: { etag: 'W/"empty"' } }],
      ['/labels', LABELS_PRESENT]
    ]);
    await p.tick();
    const summary = await p.summary('futin/x');
    expect(summary.access).toBe('ok');
    expect(summary.polledAt).not.toBeNull();
    await p.tick();
    expect(issueReads(calls)[1].headers['if-none-match']).toBe('W/"empty"');
    p.disarm();
  });
});

/**
 * #876. A page's ETag speaks for that page alone, so it may stand for the list only when the list IS that one page and has room left on it. And a read is a
 * picture of GitHub from when it was sent: a write of this server that landed after that moment is newer than the read's answer, however late it arrives.
 */
describe('long lists and late answers (#876)', () => {
  const stamp = (minute: number): string => new Date(Date.UTC(2026, 8, 1, 0, minute)).toISOString().replace('.000Z', 'Z');
  const pull = (number: number, updated: string, over: Record<string, unknown> = {}): Record<string, unknown> =>
    issue(number, updated, { pull_request: { url: 'u', merged_at: null }, ...over });
  const comment = (id: number, updated: string, body: string): Record<string, unknown> => ({
    id,
    issue_url: 'https://api.github.com/repos/futin/x/issues/1',
    html_url: `https://github.com/futin/x/issues/1#issuecomment-${id}`,
    created_at: '2026-09-01T00:00:00Z',
    updated_at: updated,
    user: { login: 'futin' },
    author_association: 'OWNER',
    body
  });
  const reads = (gh: ListServer, match: RegExp): ListServer['calls'] => gh.calls.filter((c) => match.test(c.url));
  function over(gh: ListServer): TrackerPollerService {
    return new TrackerPollerService(registryOf(githubProject()), new GithubClient(gh.fetch), fakeSyncStore().repo);
  }
  const states = (p: TrackerPollerService): [number, string][] => p.issues('futin/x').map((i) => [i.number, i.state]);

  it('100 pull request rows on page 1 and a new issue on page 2: the next sync shows the issue, although page 1 would answer 304', async () => {
    const gh = listServer();
    gh.issues = Array.from({ length: 100 }, (_, i) => pull(i + 1, stamp(i))) as never;
    const p = over(gh);
    await p.tick();
    expect(p.issues('futin/x')).toEqual([]);

    gh.issues.push(issue(500, stamp(200)) as never);
    await p.tick();
    expect(states(p)).toEqual([[500, 'open']]);
    p.disarm();
  });

  it('exactly 100 rows and no next page: no ETag is sent at the next sync', async () => {
    const gh = listServer();
    // One stamp for all, so the mark's overlap keeps the whole list in the second read as well.
    gh.issues = Array.from({ length: 100 }, (_, i) => issue(i + 1, stamp(0))) as never;
    const p = over(gh);
    await p.tick();
    await p.tick();
    expect(reads(gh, ISSUES_READ).map((c) => c.ifNoneMatch)).toEqual([undefined, undefined]);
    p.disarm();
  });

  it('one short page sends its ETag at the next sync, and the 304 moves polledAt', async () => {
    const gh = listServer();
    gh.issues = Array.from({ length: 99 }, (_, i) => issue(i + 1, stamp(0))) as never;
    const p = over(gh);
    await p.tick();
    // The mark moved, so the second URL differs from the first; the ETag still matches because the rows do.
    const before = (await p.summary('futin/x')).polledAt as string;
    await new Promise((resolve) => setTimeout(resolve, 2));
    await p.tick();
    expect(reads(gh, ISSUES_READ)[1].ifNoneMatch).toEqual(expect.any(String));
    expect(Date.parse((await p.summary('futin/x')).polledAt as string)).toBeGreaterThan(Date.parse(before));
    p.disarm();
  });

  it('pull request rows move the mark, so a repo with many of them returns to one short page', async () => {
    const gh = listServer();
    gh.issues = [issue(1, stamp(0)), ...Array.from({ length: 120 }, (_, i) => pull(i + 2, stamp(i + 1)))] as never;
    const p = over(gh);
    await p.tick();
    await p.tick();
    const [, , second] = reads(gh, ISSUES_READ);
    expect(second.url).toContain(`since=${encodeURIComponent('2026-09-01T01:55:00.000Z')}`);
    expect(reads(gh, ISSUES_READ)).toHaveLength(3);
    p.disarm();
  });

  it.each([
    ['issues, all under one stamp', ISSUES_READ, 'issues', (i: number) => issue(i + 1, stamp(0))],
    ['pull requests, seconds apart', ISSUES_READ, 'issues', (i: number) => pull(i + 1, `2026-08-31T23:5${7 + Math.floor(i / 60)}:${String(i % 60).padStart(2, '0')}Z`)],
    ['comments, all under one stamp', REPO_COMMENTS_READ, 'repoComments', (i: number) => comment(i + 1, stamp(0), 'hi')]
  ] as const)('150 %s, then nothing: read in full for SINCE_OVERLAP_MS, then one empty page and free 304s', async (_name, match, list, row) => {
    const gh = listServer();
    gh[list] = Array.from({ length: 150 }, (_, i) => row(i)) as never;
    const p = over(gh);
    const t0 = Date.now();
    const clock = jest.spyOn(Date, 'now');
    const tickAt = async (ms: number): Promise<ListServer['calls']> => {
      clock.mockReturnValue(t0 + ms);
      const from = gh.calls.length;
      await p.tick();
      return gh.calls.slice(from).filter((c) => match.test(c.url));
    };
    const since = (call: { url: string }): string => new URL(call.url).searchParams.get('since') as string;
    const mark = Math.max(...gh[list].map((r) => Date.parse(r.updated_at)));
    try {
      expect(await tickAt(0)).toHaveLength(2);
      // Lag may still hide a row, so the overlap stays, and the read that proves it has passed is itself a full one.
      for (const ms of [15_000, SINCE_OVERLAP_MS - 1, SINCE_OVERLAP_MS]) {
        const full = await tickAt(ms);
        expect(full).toHaveLength(2);
        expect(Date.parse(since(full[0]))).toBe(mark - SINCE_OVERLAP_MS);
      }
      const short = await tickAt(SINCE_OVERLAP_MS + 15_000);
      expect(short.map((c) => [Date.parse(since(c)), c.ifNoneMatch])).toEqual([[mark + 1000, undefined]]);
      const quiet = await tickAt(SINCE_OVERLAP_MS + 30_000);
      expect(quiet.map((c) => [Date.parse(since(c)), typeof c.ifNoneMatch])).toEqual([[mark + 1000, 'string']]);

      // The next change is seen, and its own mark is asked from with the overlap again.
      const next = mark + SINCE_OVERLAP_MS + 60_000;
      gh[list].push({ ...row(500), updated_at: new Date(next).toISOString().replace('.000Z', 'Z') } as never);
      await tickAt(SINCE_OVERLAP_MS + 45_000);
      const after = await tickAt(SINCE_OVERLAP_MS + 60_000);
      expect(after.map((c) => Date.parse(since(c)))).toEqual([next - SINCE_OVERLAP_MS]);
    } finally {
      clock.mockRestore();
      p.disarm();
    }
  });

  it('a row that lags behind the mark of a long list is still found while the overlap is kept', async () => {
    const gh = listServer();
    gh.issues = Array.from({ length: 150 }, (_, i) => issue(i + 1, stamp(10))) as never;
    const p = over(gh);
    const t0 = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      await p.tick();
      gh.issues.push(issue(500, stamp(9)) as never);
      clock.mockReturnValue(t0 + SINCE_OVERLAP_MS);
      await p.tick();
      expect(states(p)).toContainEqual([500, 'open']);
    } finally {
      clock.mockRestore();
      p.disarm();
    }
  });

  it.each([
    ['a newer stamp', stamp(9)],
    ['the same stamp', stamp(5)]
  ])('an issues response sent before a move and landing after it leaves the issue closed: %s', async (_name, written) => {
    const gh = listServer();
    gh.issues = [issue(31, stamp(5))] as never;
    const p = over(gh);
    const { reached, release } = gh.hold(ISSUES_READ);
    const tick = p.tick();
    await reached;
    p.absorbIssue('futin/x', issue(31, written, { state: 'closed' }) as never);
    release();
    await tick;
    expect(states(p)).toEqual([[31, 'closed']]);
    p.disarm();
  });

  it('a response newer than the write replaces it, and so does one sent after the write under the same stamp', async () => {
    const gh = listServer();
    gh.issues = [issue(31, stamp(9), { state: 'closed' })] as never;
    const p = over(gh);
    const { reached, release } = gh.hold(ISSUES_READ);
    const tick = p.tick();
    await reached;
    p.absorbIssue('futin/x', issue(31, stamp(5)) as never);
    release();
    await tick;
    expect(states(p)).toEqual([[31, 'closed']]);

    p.absorbIssue('futin/x', issue(31, stamp(9), { title: 'written' }) as never);
    await p.tick();
    // The list is unchanged, so its ETag would answer 304; a changed row under the write's own stamp is what is asked about here.
    gh.issues = [issue(31, stamp(9), { title: 'read later' })] as never;
    await p.tick();
    expect(p.issues('futin/x').map((i) => i.title)).toEqual(['read later']);
    p.disarm();
  });

  it('an older copy of a pull request does not reopen one the index holds as merged', async () => {
    const gh = listServer();
    gh.issues = [issue(1, stamp(0)), pull(2, stamp(5), { body: 'Closes #1' })] as never;
    const p = over(gh);
    const { reached, release } = gh.hold(ISSUES_READ);
    const tick = p.tick();
    await reached;
    p.absorbIssue('futin/x', pull(2, stamp(9), { body: 'Closes #1', state: 'closed', closed_at: stamp(9), pull_request: { url: 'u', merged_at: stamp(9) } }) as never);
    release();
    await tick;
    expect(p.reviewPullOpen('futin/x', 1)).toBe(false);
    p.disarm();
  });

  it('a comment edited or deleted while the repo-wide read was out keeps the edit and stays deleted', async () => {
    const gh = listServer();
    gh.repoComments = [comment(900, stamp(5), `${CLAIM_MARKER} old`), comment(901, stamp(5), `${CLAIM_MARKER} doomed`)] as never;
    const p = over(gh);
    const { reached, release } = gh.hold(REPO_COMMENTS_READ);
    const tick = p.tick();
    await reached;
    p.absorbComment('futin/x', comment(900, stamp(5), `${CLAIM_MARKER} edited`) as never);
    p.absorbComment('futin/x', comment(901, stamp(5), `${CLAIM_MARKER} doomed`) as never);
    p.forgetComment('futin/x', 901);
    release();
    await tick;
    expect([...p.comments('futin/x')].map((c) => [c.id, c.body])).toEqual([[900, `${CLAIM_MARKER} edited`]]);
    p.disarm();
  });
});
