import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';

import { MONGO_CONNECT_OPTIONS } from '../../server/src/database/mongo-url.util';

export interface MongoProxy {
  /** The target's connection string, through the proxy: same database, same query. */
  url: string;
  /** Stops forwarding in both directions while every socket stays open: a Mongo that is reachable and answers nothing. Held bytes are sent by `resume`. */
  silence(): void;
  resume(): void;
  /** From now on, holds each request that carries the command `name` for `ms` before forwarding it — "an index build that takes a minute", in little. */
  slow(name: string, ms: number): void;
  /** How many requests `slow(name, …)` has held. Zero means the match found nothing, so a case that passed on it proved nothing. */
  slowed(name: string): number;
  close(): Promise<void>;
}

/**
 * A TCP proxy in front of the run's shared memory Mongo, for ONE suite's own connection. The memory server cannot be paused itself: every jest worker uses it,
 * so a pause would stall every other suite. `withMongoDown` covers a CLOSED connection; this covers the two states it cannot produce, an open connection with
 * nothing behind it and a server that is only slow. A command is found by its BSON key (type byte, name, NUL) in the raw request, which is enough for an
 * uncompressed local connection. The type is a string for a command that names its collection and an int32 for one that does not (`commitTransaction: 1`).
 */
export async function mongoProxy(target: string): Promise<MongoProxy> {
  const to = new URL(target);
  const sockets = new Set<Socket>();
  const held: Array<() => void> = [];
  const delays = new Map<string, number>();
  const counts = new Map<string, number>();
  let silent = false;
  const forward = (s: Socket, chunk: Buffer): void => {
    const send = (): void => void (s.destroyed || s.write(chunk));
    if (silent) held.push(send);
    else send();
  };
  const server = createServer((client) => {
    const upstream = connect(Number(to.port), to.hostname);
    for (const [a, b] of [
      [client, upstream],
      [upstream, client]
    ]) {
      sockets.add(a);
      a.on('error', () => b.destroy());
      a.on('close', () => {
        sockets.delete(a);
        b.destroy();
      });
    }
    client.on('data', (chunk: Buffer) => {
      const text = delays.size > 0 ? chunk.toString('latin1') : '';
      const matched = [...delays].filter(([name]) => text.includes(`\u0002${name}\u0000`) || text.includes(`\u0010${name}\u0000`));
      for (const [name] of matched) counts.set(name, (counts.get(name) ?? 0) + 1);
      const wait = Math.max(0, ...matched.map(([, ms]) => ms));
      if (wait > 0) setTimeout(() => forward(upstream, chunk), wait);
      else forward(upstream, chunk);
    });
    upstream.on('data', (chunk: Buffer) => forward(client, chunk));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = new URL(target);
  url.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Without it the driver asks the replica set for its members and dials the real port itself, straight past the proxy.
  url.searchParams.set('directConnection', 'true');
  return {
    url: url.toString(),
    silence: () => {
      silent = true;
    },
    resume: () => {
      silent = false;
      for (const send of held.splice(0)) send();
    },
    slow: (name, ms) => {
      delays.set(name, ms);
    },
    slowed: (name) => counts.get(name) ?? 0,
    close: async () => {
      const closed = new Promise<void>((r) => server.close(() => r()));
      for (const s of sockets) s.destroy();
      await closed;
    }
  };
}

/**
 * Lowers the general operation limit (one wait for an answer) for the connections opened from now on, and returns the undo. A case that proves "this work
 * outlives the general limit" would otherwise have to run for longer than the real one.
 */
export function setGeneralLimit(ms: number): () => void {
  const saved = MONGO_CONNECT_OPTIONS.socketTimeoutMS;
  MONGO_CONNECT_OPTIONS.socketTimeoutMS = ms;
  return () => {
    MONGO_CONNECT_OPTIONS.socketTimeoutMS = saved;
  };
}
