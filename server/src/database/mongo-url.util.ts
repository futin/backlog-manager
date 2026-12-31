import type { ConnectOptions } from 'mongoose';

/**
 * The one connection variable. The host default points at the compose `mongo` service's PUBLISHED port (`127.0.0.1:27018`, loopback only); inside compose the
 * `server` service sets it by topology to `mongo:27017` — same database name and replica-set parameters. `replicaSet=rs0` is what makes transactions and the
 * settings writer's compare-and-swap legal, and `directConnection=true` lets the host dial the published port without resolving the member's in-network name
 * (`mongo:27017`), which only compose's DNS knows.
 */
export const DEFAULT_MONGO_URL = 'mongodb://127.0.0.1:27018/backlog-manager?replicaSet=rs0&directConnection=true';

export const MONGO_URL_ENV = 'BM_MONGO_URL';

/** An unset OR blank variable is absent — a `.env` line left empty must not turn into a connection string of `''`. */
export function mongoUrl(env: NodeJS.ProcessEnv = process.env): string {
  const value = env[MONGO_URL_ENV]?.trim();
  return value ? value : DEFAULT_MONGO_URL;
}

/**
 * `bufferCommands: false` is what makes "Mongo is down" answerable: with the default buffering, a query issued while disconnected waits ten seconds for a
 * connection that is not coming and then fails, so every route would hang instead of answering 503. `serverSelectionTimeoutMS` bounds the same wait on the
 * driver side. `autoIndex: false` because Mongoose's own boot-time index build runs once, fails on a Mongo-down boot (nothing buffers) and never retries; `MigrationService`
 * builds every store's indexes itself, on bootstrap and on each `connected` event. Shared by the module and by `test/helpers/mongo.ts`'s reopen, so a test connection is configured exactly like the real one.
 *
 * The other three bound an operation on a Mongo that is connected and answers nothing (a paused container, a full disk, a half-open socket), which neither
 * option above does: they stop counting once a socket is open. The driver has no limit for a whole operation (its `timeoutMS` does nothing since 7.8), so the
 * five seconds are a sum. `socketTimeoutMS` ends the wait for an answer; the driver then retries once on a new connection, and that retry is cut off either by
 * the wait for a pooled connection (`waitQueueTimeoutMS`) or by the handshake (`connectTimeoutMS`, 30 s by default). Measured on driver 7.9.1 through a proxy
 * that stops forwarding: 42.5 s without the three, 5.0 s with them, for a read, a write and a bulk write, and for 150 reads at once. One slow operation on a
 * server that still accepts connections gets both attempts in full, so six seconds. Both ends are errors `isDriverUnavailable` maps to the 503. A write that
 * ran out of time may still have landed, as after any lost connection.
 *
 * `connectTimeoutMS` also bounds the driver's heartbeat, so a Mongo that stalls for longer than that is marked down sooner than with the default 30 seconds, and
 * comes back by itself.
 *
 * Two things follow for code that writes. Work that may honestly take longer carries its own limit (`MIGRATION_TIMEOUT_MS`, through `withOperationLimit`). And
 * a transaction goes through `boundedTransaction`, because the driver repeats one that timed out for two minutes.
 */
export const MONGO_CONNECT_OPTIONS: ConnectOptions = {
  bufferCommands: false,
  autoIndex: false,
  serverSelectionTimeoutMS: 2000,
  connectTimeoutMS: 2000,
  socketTimeoutMS: 3000,
  waitQueueTimeoutMS: 2000
};

/** How long `boundedTransaction` keeps retrying for a request that waits on it. */
export const REQUEST_TRANSACTION_LIMIT_MS = 5_000;

/**
 * The limit of `MigrationService`'s own long work, in place of the connection's: building an index, each bulk write of a resend, and how long the import
 * transaction may be retried. A healthy Mongo can need longer than a request may wait for any of them, and nobody waits on them behind one. Creating a collection
 * is not on the list: the driver takes no limit for that command alone, so it has the connection's, and a pass that failed on it is retried.
 */
export const MIGRATION_TIMEOUT_MS = 60_000;

/**
 * `options` with a longer wait for the answer than the connection's `socketTimeoutMS`, for this one operation; without `ms` they come back as they were. The
 * driver reads `socketTimeoutMS` from an operation's options before the connection's, but its types do not list it, hence the cast in this one place.
 * `test/server/migration.test.ts` and the two Jira store suites prove it arrives. Only for a `bulkWrite` and an index build: `createCollection` sends an option
 * it does not know to the server, which refuses the command.
 */
export function withOperationLimit<T extends object>(options: T, ms: number | undefined): T {
  return ms === undefined ? options : ({ ...options, socketTimeoutMS: ms } as T);
}
