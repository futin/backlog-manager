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
 */
export const MONGO_CONNECT_OPTIONS: ConnectOptions = { bufferCommands: false, autoIndex: false, serverSelectionTimeoutMS: 2000 };
