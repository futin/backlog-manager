import { realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ItemsService } from '../../server/src/items/items.service';
import { __resetScanMemo, __scanReadCount } from '../../server/src/items/scan.util';
import { FilesSource } from '../../server/src/items/sources/files.source';
import type { SourceMarker } from '../../server/src/items/sources/resolve.util';
import type { ItemSource, SourceSummary } from '../../server/src/items/sources/source';
import type { RegistryService } from '../../server/src/registry/registry.service';
import { isRepo } from '../../server/src/tracker/github.client';
import { item, makeProject } from '../helpers/store';
import type { Registry } from '../../shared/types';

/**
 * The adapter map `ItemsService` builds in its constructor (task-43). Two
 * adapters claiming one kind is a boot-time failure with the kind named, never
 * a silent last-wins: whichever adapter lost would answer nothing, and the
 * board would render one source's items while the other's simply never
 * appeared — a wrong board that never says it is wrong. A Nest provider throws
 * at startup, so the failure is a stack trace at boot rather than a mystery at
 * request time.
 */

/** Enough of RegistryService for a constructor that never reads it here. */
const registry = { load: () => ({ projects: [] }) } as unknown as RegistryService;

/** A second adapter claiming `files` — the duplicate this suite exists to
 *  refuse. `github` is a real kind since task-45, so the duplicate is spelled
 *  `files` deliberately: the rule is one adapter per kind, and the case has to
 *  collide with an adapter the module actually registers. */
class DuplicateFilesSource implements ItemSource {
  readonly kind = 'files' as const;
  async list(): Promise<{ items: []; errors: [] }> {
    return { items: [], errors: [] };
  }
  async body(): Promise<null> {
    return null;
  }
  async summary(): Promise<SourceSummary> {
    return { repo: null, polledAt: null, access: null, detail: null, interval: null };
  }
  /* task-46: the seam grew `find`, so a stub adapter has to answer it too.
     Deliberately not a spy — this suite is about the module refusing two
     adapters of one kind at BOOT, which happens before anything is called. */
  async find(): Promise<null> {
    return null;
  }
  canHonour(): boolean {
    return true;
  }
}

describe('ItemsService construction', () => {
  it('refuses two adapters of one kind, naming the kind', () => {
    expect(() => new ItemsService(registry, [new FilesSource(), new DuplicateFilesSource()])).toThrow(/files/);
  });

  it('accepts one adapter per kind', () => {
    expect(() => new ItemsService(registry, [new FilesSource()])).not.toThrow();
  });
});

/** An adapter that only has to carry a kind and say whether it can honour a marker; `sourceOf` calls nothing else. */
class StubSource implements ItemSource {
  constructor(
    readonly kind: 'files' | 'github',
    private readonly honours: boolean = true
  ) {}
  async list(): Promise<{ items: []; errors: [] }> {
    return { items: [], errors: [] };
  }
  async body(): Promise<null> {
    return null;
  }
  async summary(): Promise<SourceSummary> {
    return { repo: null, polledAt: null, access: null, detail: null, interval: null };
  }
  async find(): Promise<null> {
    return null;
  }
  canHonour(): boolean {
    return this.honours;
  }
}

/**
 * `sourceOf` (PR-mode Task 2): the one public answer to "what is this project's source", so a caller outside `ItemsService` never builds a second
 * `known` set. Real marker files on disk, because the resolution table is about what a marker says.
 */
describe('ItemsService.sourceOf', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  function serviceWith(marker: string | undefined, trackerHonours = true): { service: ItemsService; path: string } {
    const path = makeProject('src', [], marker);
    dirs.push(path);
    const reg = { load: () => ({ projects: [{ name: 'p', path, createdAt: '2026-01-01' }] }) } as unknown as RegistryService;
    return { service: new ItemsService(reg, [new StubSource('files'), new StubSource('github', trackerHonours)]), path };
  }

  it("answers 'github' for a tracker marker, 'files' for no marker, and 'unsupported' for a kind no adapter serves", () => {
    const tracker = serviceWith(JSON.stringify({ kind: 'github', repo: 'o/r' }));
    expect(tracker.service.sourceOf(tracker.path)).toBe('github');
    const files = serviceWith(undefined);
    expect(files.service.sourceOf(files.path)).toBe('files');
    const odd = serviceWith(JSON.stringify({ kind: 'gitlab' }));
    expect(odd.service.sourceOf(odd.path)).toBe('unsupported');
  });

  it("answers 'unsupported' for a tracker marker its adapter refuses, and 'github' for one it accepts (#400)", () => {
    const marker = JSON.stringify({ kind: 'github', repo: 'o/r' });
    const refused = serviceWith(marker, false);
    expect(refused.service.sourceOf(refused.path)).toBe('unsupported');
    const accepted = serviceWith(marker, true);
    expect(accepted.service.sourceOf(accepted.path)).toBe('github');
  });

  it('answers null for a project the registry does not hold', () => {
    const { service } = serviceWith(undefined);
    expect(service.sourceOf('/not/registered')).toBeNull();
  });
});

/**
 * `FilesSource.find` (#747): it used to scan every registered project to look one item up, so a dispatch read every item file on the machine. Now only the
 * projects whose `backlog/` holds the ref are scanned; the read counter is what proves the other project's files were never touched.
 */
describe('FilesSource.find', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  beforeEach(() => __resetScanMemo());

  function two(): { a: string; b: string; registry: { projects: { name: string; path: string; createdAt: string }[] } } {
    const a = makeProject('find-a', [
      { leaf: 'bugs/open', filename: 'bug-1.md', content: item('bug-1', 'A one', 'x') },
      { leaf: 'tasks/open', filename: 'task-1.md', content: item('task-1', 'A two', 'x') },
      { leaf: 'ideas/open', filename: 'idea-1.md', content: item('idea-1', 'A three', 'x') }
    ]);
    const b = makeProject('find-b', [
      { leaf: 'bugs/open', filename: 'bug-1.md', content: item('bug-1', 'B one', 'x') },
      { leaf: 'tasks/open', filename: 'task-2.md', content: item('task-2', 'B two', 'x') }
    ]);
    dirs.push(a, b);
    return {
      a,
      b,
      registry: {
        projects: [
          { name: 'a', path: a, createdAt: '2026-01-01' },
          { name: 'b', path: b, createdAt: '2026-01-01' }
        ]
      }
    };
  }

  it("finds an item in B without reading any of A's files", async () => {
    const { b, registry } = two();
    const found = await new FilesSource().find(join(b, 'backlog/tasks/open/task-2.md'), registry);
    expect(found?.title).toBe('B two');
    expect(found?.project).toBe('b');
    // B holds two items and A three: two reads is B alone.
    expect(__scanReadCount()).toBe(2);
  });

  it('resolves a ref spelled through the temp root symlink (/var → /private/var on macOS) the same way', async () => {
    const { a, registry } = two();
    const ref = join(realpathSync(a), 'backlog/bugs/open/bug-1.md');
    expect((await new FilesSource().find(ref, registry))?.title).toBe('A one');
  });

  it('answers null for an unknown file inside a store and for a path outside every store', async () => {
    const { a, registry } = two();
    expect(await new FilesSource().find(join(a, 'backlog/bugs/open/bug-404.md'), registry)).toBeNull();
    expect(await new FilesSource().find(join(a, 'README.md'), registry)).toBeNull();
  });
});

/**
 * #1118: which projects HAVE item files is `ItemsService`'s decision, and every read of one goes through it. A project whose marker this build cannot honour
 * may still carry a store full of stale files, and before this they were served by path (`body`, `find`) and proved an orchestrate request's ids. This is
 * the table a new reader, or a new kind of bad marker, joins: every marker through every path, each over a project that holds a real, groomed bug.
 */
describe('ItemsService — item files are read only where the source is files', () => {
  /** The tracker adapter's own rule for a marker, without its poller and client: a repo is what it needs, and `not a repo` is not one (#400). */
  class TrackerStub extends StubSource {
    readonly handed: Registry[] = [];
    constructor() {
      super('github');
    }
    override canHonour(marker: SourceMarker | null = null): boolean {
      return isRepo(marker?.repo);
    }
    override async find(_ref?: string, registry?: Registry): Promise<null> {
      if (registry !== undefined) this.handed.push(registry);
      return null;
    }
  }

  const BUG = item('bug-1', 'a groomed bug', '## Cause\n\nknown\n\n## Fix\n\ndo it\n');
  const UNSUPPORTED: [string, string][] = [
    ['a kind no adapter serves', '{"kind":"gitlab"}'],
    ['a marker that is not JSON', '{ not json'],
    ['a github marker with no valid repo', '{"kind":"github","repo":"not a repo"}']
  ];

  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  beforeEach(() => __resetScanMemo());

  function project(marker?: string): { path: string; bug: string } {
    const path = makeProject('gate', [{ leaf: 'bugs/open', filename: 'bug-1.md', content: BUG }], marker);
    dirs.push(path);
    return { path, bug: join(path, 'backlog/bugs/open/bug-1.md') };
  }

  function serviceOver(paths: string[], tracker = new TrackerStub()): ItemsService {
    const reg = { load: () => ({ projects: paths.map((path, i) => ({ name: `p${i}`, path, createdAt: '2026-01-01' })) }) } as unknown as RegistryService;
    return new ItemsService(reg, [new FilesSource(), tracker]);
  }

  it.each(UNSUPPORTED)('body answers null for a stale file under %s', async (_name, marker) => {
    const { path, bug } = project(marker);
    expect(await serviceOver([path]).body(bug)).toBeNull();
  });

  it.each(UNSUPPORTED)('find answers null for a stale file under %s', async (_name, marker) => {
    const { path, bug } = project(marker);
    expect(await serviceOver([path]).find(bug)).toBeNull();
  });

  it.each(UNSUPPORTED)('itemsOf answers no items for a project with %s', async (_name, marker) => {
    const { path } = project(marker);
    expect(await serviceOver([path]).itemsOf(path)).toEqual([]);
  });

  it('body and find answer null for an old item file under a healthy github marker', async () => {
    const { path, bug } = project('{"kind":"github","repo":"o/r"}');
    const service = serviceOver([path]);
    expect(await service.body(bug)).toBeNull();
    expect(await service.find(bug)).toBeNull();
  });

  it.each([
    ['no marker', undefined],
    ['an explicit files marker', '{"kind":"files"}']
  ])('body, find and itemsOf serve the file with %s, beside a project that is unsupported', async (_name, marker) => {
    const bad = project('{"kind":"gitlab"}');
    const { path, bug } = project(marker);
    const service = serviceOver([bad.path, path]);
    expect(await service.body(bug)).toContain('do it');
    expect((await service.find(bug))?.title).toBe('a groomed bug');
    expect((await service.itemsOf(path)).map((i) => i.id)).toEqual(['bug-1']);
  });

  it("itemsOf reads only its own project's files", async () => {
    const a = project();
    const b = project();
    expect(await serviceOver([a.path, b.path]).itemsOf(b.path)).toHaveLength(1);
    // One bug in each store: one read is B alone.
    expect(__scanReadCount()).toBe(1);
  });

  it('itemsOf answers no items for a path that is not registered, though a store is there', async () => {
    const { path } = project();
    expect(await serviceOver([]).itemsOf(path)).toEqual([]);
  });

  it('hands the tracker adapter the whole registry: the narrowing is about files alone', async () => {
    const tracker = new TrackerStub();
    const files = project();
    const github = project('{"kind":"github","repo":"o/r"}');
    await serviceOver([files.path, github.path], tracker).find('gh:o/r#1');
    expect(tracker.handed.map((r) => r.projects.map((p) => p.path))).toEqual([[files.path, github.path]]);
  });

  it.each(UNSUPPORTED)('unsupportedReason names the marker for %s', (_name, marker) => {
    const { path } = project(marker);
    const reason = serviceOver([path]).unsupportedReason(path);
    expect(reason?.startsWith(path)).toBe(true);
    expect(reason).toContain('source.json');
  });

  it('unsupportedReason spells a bad repo the way the index reports it', () => {
    const { path } = project('{"kind":"github","repo":"not a repo"}');
    expect(serviceOver([path]).unsupportedReason(path)).toBe(`${path}: backlog/source.json names no valid "repo" (expected "owner/name")`);
  });

  it('unsupportedReason is null for a files project, a github one, a project with no backlog/ and an unregistered path', () => {
    const files = project();
    const github = project('{"kind":"github","repo":"o/r"}');
    const service = serviceOver([files.path, github.path, '/nowhere/ghost']);
    for (const path of [files.path, github.path, '/nowhere/ghost', '/not/registered']) expect(service.unsupportedReason(path)).toBeNull();
  });
});
