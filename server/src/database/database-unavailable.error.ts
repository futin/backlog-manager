import { MongooseError, mongo } from 'mongoose';

// The driver's classes come through `mongoose.mongo`: `mongodb` is not a direct dependency (and two versions sit in the tree), so this is the copy Mongoose
// itself throws, which is the one `instanceof` has to agree with.
const { MongoNetworkError, MongoNetworkTimeoutError, MongoNotConnectedError, MongoServerSelectionError, MongoTopologyClosedError } = mongo;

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
 * mid-flight; the `MongooseError` message check covers the one that matters most here — an operation attempted while `readyState !== 1` under
 * `bufferCommands: false`, which Mongoose rejects before the driver is ever asked ("Cannot call `x.find()` before initial connection is complete if
 * `bufferCommands = false`"). Matched on the message because Mongoose gives that case no class of its own.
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
