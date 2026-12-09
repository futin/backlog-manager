import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';

import { MONGO_CONNECT_OPTIONS, mongoUrl } from './mongo-url.util';

const RETRY_MS = 2000;

/**
 * Whether the database is reachable right now, and the background reconnect that makes "boots with Mongo down" a state rather than a crash.
 *
 * The driver keeps reconnecting by itself once a connection has been up; what it never does is retry a connection whose FIRST attempt failed — Mongoose
 * leaves that one disconnected for good. A server started before Mongo (compose gives `server` only `service_started`, never `service_healthy`) would
 * therefore answer 503 forever. So an initial failure schedules `openUri` again every two seconds until it lands, and the timer dies with the module.
 */
@Injectable()
export class DbStateService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Database');
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly config: ConfigService
  ) {
    // Mongoose emits `error` on the connection and, with no listener, an EventEmitter throws it. Logged, not rethrown: an unreachable database is a state.
    this.connection.on('error', (err: unknown) => this.log.warn(`connection error: ${err instanceof Error ? err.message : String(err)}`));
  }

  connected(): boolean {
    return this.connection.readyState === 1;
  }

  onApplicationBootstrap(): void {
    // `lazyConnection` means Nest did not wait for the first attempt; this is where its failure is noticed.
    this.connection.asPromise().catch(() => this.scheduleRetry());
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      if (this.stopped || this.connected()) return;
      this.connection
        .openUri(mongoUrl({ BM_MONGO_URL: this.config.get<string>('BM_MONGO_URL') }), MONGO_CONNECT_OPTIONS)
        .catch(() => this.scheduleRetry());
    }, RETRY_MS);
    this.timer.unref();
  }
}
