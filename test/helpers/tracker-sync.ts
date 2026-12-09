import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import type { TrackerSyncRepository } from '../../server/src/tracker/tracker-sync.repository';
import type { SyncInterval } from '../../shared/types';

/**
 * A `TrackerSyncRepository` stand-in for the suites that construct a `TrackerPollerService` (or `RemoteRunsService`) by hand, with no Nest context and so no
 * Mongo: the poller only ever calls `readAll`, so the double is a mutable map behind that one method. `down()` makes `readAll` throw the error a down store
 * throws, for the degrade-versus-gate cases; the real repository's behaviour against Mongo is covered where an `AppModule` is built
 * (`tracker-sync-store.test.ts`, `tracker-sync-route.test.ts`).
 */
export interface FakeSyncStore {
  /** Pass this where the constructor wants a `TrackerSyncRepository`. */
  repo: TrackerSyncRepository;
  /** Sets one repo's interval, as `POST /api/trackers/sync` would have. */
  set(repo: string, interval: SyncInterval): void;
  /** `readAll` throws `DatabaseUnavailableError` while true, `error` instead when given. */
  down(error?: unknown): void;
  up(): void;
}

export function fakeSyncStore(initial: Record<string, SyncInterval> = {}): FakeSyncStore {
  const map = new Map<string, SyncInterval>(Object.entries(initial));
  let failure: unknown;
  const repo = {
    readAll: async (): Promise<Map<string, SyncInterval>> => {
      if (failure !== undefined) throw failure;
      return new Map(map);
    },
    write: async (r: string, interval: SyncInterval): Promise<void> => {
      if (failure !== undefined) throw failure;
      map.set(r, interval);
    }
  } as unknown as TrackerSyncRepository;
  return {
    repo,
    set: (r, interval) => void map.set(r, interval),
    down: (error) => void (failure = error ?? new DatabaseUnavailableError()),
    up: () => void (failure = undefined)
  };
}
