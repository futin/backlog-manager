import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import type { MigrationService } from '../../server/src/database/migration.service';
import type { JiraPairKind } from '../../server/src/jira/jira-links.schemas';
import { JiraLiveService } from '../../server/src/jira/live.service';
import { linkId } from '../../server/src/jira/links.repository';
import type { JiraLinksRepository, LinksMemory, SeqPair } from '../../server/src/jira/links.repository';
import { readLink } from '../../server/src/jira/links.store';
import type { JiraLink } from '../../shared/types';

/**
 * The link store's Mongo, for the suites that construct a `JiraLiveService` by hand — no Nest context, so no connection: two maps behind the repository's
 * five methods and a migration that says every store is ready. The real repository against a real Mongo is covered by `jira-links-store.test.ts`; what these
 * suites ask of the double is only that a write lands where a LATER service can load it, which is what a restart is.
 *
 * `make()` builds a service and fills it from the maps exactly as the import's step 5 does (the service binds its hooks in its constructor), so
 * `await live.settled(); const again = fake.make()` is "restart". `fail()` makes every write throw until `heal()`; `ready(false)` makes the migration say the store
 * has not loaded, with `DatabaseUnavailableError` from `assertReady`.
 */
export interface FakeLinksStore {
  repo: JiraLinksRepository;
  migration: MigrationService;
  /**
   * A service over this store, loaded from what the maps hold now — or, with `{ loaded: false }`, a service whose import has not reached step 5 yet: memory
   * empty and the store not ready until `load()`, which is a restart whose link store loads after the boot.
   */
  make(opts?: { loaded?: boolean }): JiraLiveService;
  /** Step 5 for the last service `make({ loaded: false })` built: fills its memory from the maps, then reports the store ready and wakes `whenReady`. */
  load(): void;
  /** Puts documents straight into the maps, as an import would have — before `make()`. */
  seed(links: unknown[], pairs?: { suppressed?: { key: string; sessionId: string }[]; neverLink?: { key: string; sessionId: string }[] }): void;
  links(): JiraLink[];
  pairs(kind: JiraPairKind): SeqPair[];
  fail(error?: unknown): void;
  heal(): void;
  ready(value: boolean): void;
}

export function fakeLinksStore(): FakeLinksStore {
  const links = new Map<string, JiraLink>();
  const pairs: Record<JiraPairKind, Map<string, SeqPair>> = { suppressed: new Map(), neverLink: new Map() };
  let memory: LinksMemory | undefined;
  let failure: unknown;
  let isReady = true;
  const waiters: (() => void)[] = [];
  const setReady = (value: boolean): void => {
    isReady = value;
    if (value) for (const resolve of waiters.splice(0)) resolve();
  };
  const check = (): void => {
    if (failure !== undefined) throw failure;
  };
  const repo = {
    bind: (m: LinksMemory) => void (memory = m),
    upsertLinks: async (items: JiraLink[]) => {
      check();
      for (const l of items) links.set(linkId(l.key, l.sessionId as string), JSON.parse(JSON.stringify(l)) as JiraLink);
    },
    removeLinks: async (ids: string[]) => {
      check();
      for (const id of ids) links.delete(id);
    },
    upsertPairs: async (kind: JiraPairKind, items: SeqPair[]) => {
      check();
      for (const p of items) pairs[kind].set(linkId(p.key, p.sessionId), { ...p });
    },
    removePairs: async (kind: JiraPairKind, ids: string[]) => {
      check();
      for (const id of ids) pairs[kind].delete(id);
    }
  } as unknown as JiraLinksRepository;
  const migration = {
    isReady: () => isReady,
    assertReady: () => {
      if (!isReady) throw new DatabaseUnavailableError();
    },
    whenReady: () => (isReady ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve)))
  } as unknown as MigrationService;
  const fillFromMaps = (): void => {
    // Through the validator, as the real repository's load is: a document that is not a usable link is skipped, not loaded.
    const loaded = [...links.values()].map((l) => readLink(JSON.parse(JSON.stringify(l)), 'fake')).filter((l): l is JiraLink => l !== null);
    memory?.fill({ links: loaded, suppressed: sorted('suppressed'), neverLink: sorted('neverLink') });
  };
  const sorted = (kind: JiraPairKind): SeqPair[] => [...pairs[kind].values()].sort((a, b) => a.seq - b.seq);
  return {
    repo,
    migration,
    make(opts = {}) {
      const live = new JiraLiveService(repo, migration);
      if (opts.loaded === false) setReady(false);
      else fillFromMaps();
      return live;
    },
    load() {
      fillFromMaps();
      setReady(true);
    },
    seed(raw, p = {}) {
      for (const l of raw as JiraLink[]) links.set(linkId(l.key, l.sessionId as string), l);
      for (const kind of ['suppressed', 'neverLink'] as const) (p[kind] ?? []).forEach((x, seq) => pairs[kind].set(linkId(x.key, x.sessionId), { ...x, seq }));
    },
    links: () => [...links.values()],
    pairs: sorted,
    fail: (error) => void (failure = error ?? new Error('EROFS: read-only file system')),
    heal: () => void (failure = undefined),
    ready: (value) => setReady(value)
  };
}
