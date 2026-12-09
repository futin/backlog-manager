import { Controller, Get } from '@nestjs/common';

import { DbStateService } from '../database/db-state.service';

// Fixed once per process, at module load. tick.mjs stores this stamp in its lock and compares it BY IDENTITY at `record` time to prove the server
// restarted under a tick — identity rather than "newer than the lock's start", because the container's clock and the host's drift.
const BOOTED_AT = new Date().toISOString();

@Controller('api/health')
export class HealthController {
  constructor(private readonly db: DbStateService) {}

  /** Always 200: `ok` means the process is up. `db` is the separate fact — Mongo being down is a state the board shows, not a reason for the probe to fail. */
  @Get()
  check(): { ok: true; bootedAt: string; db: 'connected' | 'unavailable' } {
    return { ok: true, bootedAt: BOOTED_AT, db: this.db.connected() ? 'connected' : 'unavailable' };
  }
}
