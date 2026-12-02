import { Module } from '@nestjs/common';

import { createBacklogHub } from './hub-widgets';
import { HubController } from './hub.controller';
import { BACKLOG_HUB } from './hub.tokens';
import { ItemsModule } from '../items/items.module';
import { ItemsService } from '../items/items.service';
import { OrchestratorModule } from '../orchestrator/orchestrator.module';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { PullRequestsService } from '../tracker/pulls.service';
import { TrackerModule } from '../tracker/tracker.module';

/**
 * The Lookout hub widgets (#249). Read-only: it imports the three modules whose reads it needs, and calls no write on them.
 *
 * `OrchestratorService.runs()`, the PURE read — never `OrchestratorController.runs()`, which also observes the payload into the watchdog (arming it) and
 * sweeps starting entries. A hub polling every 15 s must not become another arming path: going through the controller would make Lookout's poll a hidden
 * observer of the watchdog and the starting-run records, on a machine whose board nobody has open.
 *
 * `PullRequestsService.list()` for the `prs` tile — the same call as `GET /api/prs`, and NOT a pure read: it re-reads from GitHub every repo older than
 * `PR_TTL_MS`. Accepted, unlike the watchdog case above, because that read is the cache's own on-demand path with its own TTL, not a side effect on
 * another subsystem; a cache peek instead would leave the tile empty whenever no board tab is open (hub-widgets.ts header).
 */
@Module({
  imports: [ItemsModule, OrchestratorModule, TrackerModule],
  controllers: [HubController],
  providers: [
    {
      provide: BACKLOG_HUB,
      useFactory: (items: ItemsService, orchestrator: OrchestratorService, prs: PullRequestsService) =>
        createBacklogHub({ projects: () => items.projects(), runs: () => orchestrator.runs(), prs: () => prs.list() }),
      inject: [ItemsService, OrchestratorService, PullRequestsService]
    }
  ]
})
export class HubModule {}
