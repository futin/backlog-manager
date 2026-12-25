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
 * `timeoutMS` is the limit for ONE whole operation, server selection and the driver's own retry inside it. Without it, a Mongo that is connected and answers
 * nothing (a paused container, a full disk, a half-open socket) held every read for about 40 seconds before the 503: neither option above starts to count while
 * a socket is open. Measured on driver 6.20.0 through a proxy that stops forwarding: 42.5 s with no limit, 33.0 s with `socketTimeoutMS: 3000`, 3.0 s with
 * `timeoutMS: 3000`. `socketTimeoutMS` is not enough because it bounds one wait on one socket: the driver then retries the read on a new connection, and the
 * handshake and the server selection behind that retry have waits of their own. It ends as `MongoOperationTimeoutError`, which `isDriverUnavailable` maps to
 * the 503. A write that ran out of time may still have landed, as after any lost connection.
 *
 * Two things follow for code that writes. Work that may honestly take longer carries its own limit (`MIGRATION_TIMEOUT_MS`). And inside `connection.transaction`
 * a `bulkWrite` or an `insertMany` is refused before it is sent: the driver copies this option into each of them and then refuses an operation that has a limit
 * of its own within a transaction that has one. A transaction writes one document per call.
 */
export const MONGO_CONNECT_OPTIONS: ConnectOptions = {
  bufferCommands: false,
  autoIndex: false,
  serverSelectionTimeoutMS: 2000,
  timeoutMS: 5000
};

/**
 * The limit of `MigrationService`'s own long work, in place of the connection's five seconds: creating a collection, building an index, the import transaction
 * as a whole, and each bulk write of a resend. A healthy Mongo can need longer than five seconds for any of them, and nobody waits on them behind a request.
 * Handed over call by call, because a limit set on the connection is the only one an operation takes on its own.
 */
export const MIGRATION_TIMEOUT_MS = 60_000;
