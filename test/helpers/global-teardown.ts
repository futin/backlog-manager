import { stopTestMongo } from './global-setup';
import { releaseTmpRoot } from './tmp-root';

/**
 * Removes the run's temp root `global-setup.ts` claimed, and with it every fixture directory any suite created (#243 — see `tmp-root.ts`). Reads the root
 * back from `BM_JEST_TMP_ROOT` rather than `TMPDIR`, because a suite may legitimately repoint `TMPDIR` and this must still remove the directory setup made.
 *
 * Mongo stops FIRST. The memory replica set was created after `TMPDIR` pointed at the root, so its `dbPath` is `<root>/mongo-mem-*`, and a live `mongod`
 * keeps writing there (FTDC's `metrics.interim` about once a second, journal and checkpoint files): removing the root under it races those writes, and a file
 * created after `rmSync` listed its directory fails the `rmdir` with ENOTEMPTY — a red run after every suite passed, with the stop below never reached and
 * `mongod` left running. `stop()` copes with a missing `dbPath`, but nothing copes with the other order. `finally`, so a failed stop still removes the root.
 */
export default async function globalTeardown(): Promise<void> {
  const root = process.env.BM_JEST_TMP_ROOT;
  try {
    await stopTestMongo();
  } finally {
    if (root) releaseTmpRoot(root);
  }
}
