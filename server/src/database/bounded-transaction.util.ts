import type { ClientSession, Connection } from 'mongoose';
import { mongo } from 'mongoose';

import { DatabaseUnavailableError } from './database-unavailable.error';

/** The commit may or may not have landed. Sending it again is safe, the server applies a transaction once; `MaxTimeMSExpired` (50) would only expire again. */
function commitUnknown(err: unknown): boolean {
  return err instanceof mongo.MongoError && err.hasErrorLabel('UnknownTransactionCommitResult') && err.code !== 50;
}

/**
 * `connection.transaction`, but no NEW attempt starts once `limitMs` is over. The driver's own `withTransaction` repeats the callback, and the commit, for up
 * to 120 seconds as long as the error is one a retry could cure. An operation that ran into `socketTimeoutMS` carries exactly that label, so against a Mongo that
 * is only slow a request would wait two minutes for its 503. The driver used to take a shorter limit as `timeoutMS`; since 7.8 that option does nothing.
 *
 * The attempt under way is not cut off at the limit: each of its operations has the connection's own limit, so it ends soon after. The commit runs inside the
 * callback, which the driver supports (it sees a committed session and returns), because its own commit loop has no limit a caller can set. Out of time is
 * `DatabaseUnavailableError`, which is also what stops the driver: it retries nothing that is not a `MongoError`. As after any lost connection, a commit that
 * ran out of time may still have landed.
 */
export async function boundedTransaction(connection: Connection, limitMs: number, fn: (session: ClientSession) => Promise<void>): Promise<void> {
  const deadline = performance.now() + limitMs;
  const outOfTime = (): boolean => performance.now() >= deadline;
  let attempts = 0;
  let unconfirmed = false;
  await connection.transaction(async (session) => {
    if (attempts++ > 0 && outOfTime()) throw new DatabaseUnavailableError();
    await fn(session);
    for (;;) {
      try {
        return await session.commitTransaction();
      } catch (err) {
        if (!commitUnknown(err)) throw err;
        // Not thrown from here: the driver answers a foreign error with an abort, which a session that tried to commit refuses, and that refusal would win.
        if (outOfTime()) {
          unconfirmed = true;
          return;
        }
      }
    }
  });
  if (unconfirmed) throw new DatabaseUnavailableError();
}
