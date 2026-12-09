import { homedir } from 'node:os';
import { join } from 'node:path';

import { MongoMemoryReplSet } from 'mongodb-memory-server';

import { claimTmpRoot } from './tmp-root';

/** Held on `globalThis` for `global-teardown.ts`, not in a module binding: jest does not promise setup and teardown share a module instance, only a process. */
const HELD = '__bmTestMongo';

export async function stopTestMongo(): Promise<void> {
  const held = globalThis as unknown as Record<string, MongoMemoryReplSet | undefined>;
  await held[HELD]?.stop();
  held[HELD] = undefined;
}


/**
 * What has to happen BEFORE the jest runtime boots: pin the timezone,
 * unconditionally — and, since #243, claim the run's temp root (see the
 * comment at the call below and `tmp-root.ts`).
 *
 * `test/runs/run-range.test.ts`'s DST block needs a known zone, and the obvious
 * `process.env.TZ = ...` inside a `beforeAll` does not work: jest hands each
 * test file a COPY of `process.env` (a plain object), so the assignment lands
 * on the copy and never reaches the setter Node uses to invalidate its
 * timezone cache. Measured, not assumed — the env var read back as
 * `America/New_York` while `Date` kept answering in the host's own zone.
 *
 * `globalSetup` runs in jest's own process before any of that, so the
 * assignment here hits the REAL `process.env` and the cache invalidation it
 * carries; every suite then inherits the pinned zone. That holds under jest's
 * worker pool too: the workers are forked AFTER `globalSetup` returns, and a
 * fork copies the parent's real environment, so each worker boots with this
 * `TZ` (and the `TMPDIR` below) already set. Verified when `--runInBand` was
 * dropped: run-range's DST cases pass with `-w 4`.
 *
 * `America/New_York` because its transition rules are rule-derived and stable
 * across tzdata releases ("second Sunday in March, first Sunday in November"
 * since 2007), so the dates run-range's DST cases assert will not move under a
 * dependency bump.
 *
 * THE ASSIGNMENT OVERRIDES AN INHERITED `TZ`, and that is the whole point
 * rather than an oversight. This started out as `if (process.env.TZ ===
 * undefined)`, on the reasoning that a developer running `TZ=UTC pnpm test`
 * deliberately should get UTC — but run-range's DST cases assert absolute
 * instants derived from New York's offsets (`2026-03-02T05:00:00Z` is Monday
 * local midnight there and nowhere else), so under any other zone they simply
 * fail. A conditional pin therefore did not "let an explicit TZ win"; it let
 * an explicit TZ turn four passing tests red, in a suite that was green in
 * every zone before the block existed. Reproduced: `TZ=UTC npx jest
 * test/runs/run-range.test.ts` — 4 failures.
 *
 * The cost is real and is accepted knowingly: `TZ=<anything> pnpm test` can no
 * longer be used to check that the rest of the suite is zone-agnostic, because
 * this line discards the value. That property is now maintained by reading —
 * every other date-sensitive suite here builds its instants with the local
 * `Date` constructor rather than an ISO string, which is what makes it true —
 * rather than by being executable. Making it executable again would mean
 * running the DST cases in their own process with their own `TZ`, which is a
 * larger mechanism than four assertions are worth. The compensating guarantee
 * is that the zone is now the same on every machine and in CI, so a
 * date-sensitive failure cannot depend on whose laptop ran it.
 */
export default async function globalSetup(): Promise<void> {
  process.env.TZ = 'America/New_York';
  // Second job, same reason it lives here: `TMPDIR` must be set on the real `process.env` for `os.tmpdir()` to see it. Every suite's `mkdtempSync` then
  // lands inside one per-run root that `global-teardown.ts` removes (#243 — `tmp-root.ts` has the incident and the reasoning).
  process.env.BM_JEST_TMP_ROOT = claimTmpRoot();
  // Third job: the one memory replica set every suite file's own database lives on (spec "Testing"). A replica set, not a bare `mongod`, because the code under
  // test uses transactions and the settings writer's compare-and-swap. Started once here and published through the REAL `process.env`, like `TZ` above: forked
  // workers inherit it. The base is split in two because each suite file appends its own database name between them (`test/helpers/env.ts`, `mongo.ts`).
  // The binary is cached under `~/.cache/mongodb-binaries` (what CI caches), not the default `node_modules/.cache`, which a clean install wipes.
  process.env.MONGOMS_DOWNLOAD_DIR ||= join(homedir(), '.cache', 'mongodb-binaries');
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  (globalThis as unknown as Record<string, MongoMemoryReplSet>)[HELD] = replSet;
  const uri = new URL(replSet.getUri());
  process.env.BM_TEST_MONGO_BASE = `mongodb://${uri.host}/`;
  process.env.BM_TEST_MONGO_QUERY = uri.search.replace(/^\?/, '');
  // The developer's real home, captured while it is still real: a suite may repoint `HOME`, and `test/guards/test-mongo.test.ts` needs the original.
  process.env.BM_TEST_REAL_HOME = homedir();
}
