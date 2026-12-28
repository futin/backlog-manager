import { MongooseError, mongo } from 'mongoose';

// The driver's classes come through `mongoose.mongo`: `mongodb` is not a direct dependency (one version sits in the tree, shared with the tests' in-memory
// Mongo, whose wider range could bring in a second), so this is the copy Mongoose itself throws, which is the one `instanceof` has to agree with.
const {
  MongoBulkWriteError,
  MongoDriverError,
  MongoNetworkError,
  MongoNetworkTimeoutError,
  MongoNotConnectedError,
  MongoServerError,
  MongoServerSelectionError,
  MongoTopologyClosedError
} = mongo;

/**
 * The server's own "not now" codes: a node shutting down, or a replica set changing primary, refuses the operation it was handed. The driver retries a read
 * or write once and usually ends in server selection, but the one that surfaces is still "no usable connection" — a 503 the next request may not see, never a
 * 500 that reads as a bug. Codes, not `codeName`s: the code is the server's stable contract.
 */
const STATE_CHANGE_CODES: ReadonlySet<number> = new Set([
  11600, // InterruptedAtShutdown
  91, // ShutdownInProgress
  10107, // NotWritablePrimary
  189, // PrimarySteppedDown
  13435, // NotPrimaryNoSecondaryOk
  11602, // InterruptedDueToReplStateChange
  13436 // NotPrimaryOrSecondary
]);

/**
 * "Mongo cannot be reached" — one error type, one status (503), one body (`{ error: 'database unavailable' }`, see `database-unavailable.filter.ts`). A route
 * handler or service never builds the 503 itself: it lets this propagate. Deliberately NOT given a status field — a 409 (settings conflict) is a different
 * condition with its own copy, and a second status here is how the two get confused.
 */
export class DatabaseUnavailableError extends Error {
  constructor(message = 'database unavailable') {
    super(message);
    this.name = 'DatabaseUnavailableError';
  }
}

/**
 * True for the failures that mean "no usable connection" rather than "the query was wrong". The driver's own classes cover a server that stopped answering
 * mid-flight, `STATE_CHANGE_CODES` one that answered "not now"; the `MongooseError` message check covers the one that matters most here — an operation
 * attempted while `readyState !== 1` under `bufferCommands: false`, which Mongoose rejects before the driver is ever asked ("Cannot call `x.find()` before
 * initial connection is complete if `bufferCommands = false`"). Matched on the message because Mongoose gives that case no class of its own.
 *
 * Connected and no answer (`MONGO_CONNECT_OPTIONS`) surfaces as one of two: `MongoNetworkTimeoutError`, the socket's limit, or `MongoWaitQueueTimeoutError`, the
 * retry behind it that got no connection. The driver does not export the second class, so it is matched by the `name` it sets. A bulk write needs one look
 * inside: the driver throws a `MongoBulkWriteError` whatever ended the batch, with the real error in `errorResponse`.
 */
export function isDriverUnavailable(err: unknown): boolean {
  if (
    err instanceof MongoServerSelectionError ||
    err instanceof MongoNetworkError ||
    err instanceof MongoNetworkTimeoutError ||
    err instanceof MongoNotConnectedError ||
    err instanceof MongoTopologyClosedError
  ) {
    return true;
  }
  if (err instanceof MongoDriverError && err.name === 'MongoWaitQueueTimeoutError') return true;
  if (err instanceof MongoBulkWriteError && err.errorResponse instanceof Error && isDriverUnavailable(err.errorResponse)) return true;
  if (err instanceof MongoServerError && typeof err.code === 'number' && STATE_CHANGE_CODES.has(err.code)) return true;
  return err instanceof MongooseError && /before initial connection is complete|bufferCommands|connection was force closed|Topology is closed/i.test(err.message);
}

/** Runs one database operation; a driver-unavailable failure becomes `DatabaseUnavailableError`, anything else (a bug, a validation error) passes unchanged. */
export async function asUnavailable<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (err instanceof DatabaseUnavailableError) throw err;
    if (isDriverUnavailable(err)) throw new DatabaseUnavailableError();
    throw err;
  }
}
