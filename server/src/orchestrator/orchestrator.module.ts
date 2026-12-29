import { Module } from '@nestjs/common';

import { OrchestratorController } from './orchestrator.controller';
import { OrchestratorService } from './orchestrator.service';
import { RemoteRunsService } from './remote-runs.service';
import { RemoteStartingService } from './remote-starting.service';
import { StartingRunsService } from './starting-runs.service';
import { TrackerSyncController } from './tracker-sync.controller';
import { WatchdogConfigRepository } from './watchdog-config.repository';
import { WatchdogStateService } from './watchdog-state.service';
import { RegistryModule } from '../registry/registry.module';
import { SettingsModule } from '../settings/settings.module';
import { TrackerModule } from '../tracker/tracker.module';

/**
 * `OrchestratorService` still reads no registry — see its own class comment
 * for why: a run's project identity is self-contained in its run.json. The
 * `RegistryModule` import below is `RemoteRunsService`'s (task-48), which maps
 * a tracker repo's claims onto THIS machine's registry paths for that repo,
 * because a claim carries no path at all.
 *
 * `WatchdogStateService` is provided and exported alongside
 * `OrchestratorService`, for the same reason and the same shape as that
 * export: `OrchestratorService.runs()` and `OrchestratorController.runs()`
 * both need the SAME singleton instance (one to annotate from, one to
 * observe into), and the future sweeper (`agents/watchdog.service.ts`, Task
 * 3) needs to reach that identical instance from `AgentsModule` — which
 * already imports `OrchestratorModule` for `OrchestratorService` itself, so
 * exporting this alongside it costs nothing and opens no new dependency
 * direction (watchdog-state.service.ts's own class comment).
 *
 * `StartingRunsService` (task-14) is provided and exported for exactly that
 * same shape, one layer of callers wider: `OrchestratorService.runs()` calls
 * its pure `list()`, `OrchestratorController.runs()` calls its mutating
 * `sweep()`, and `AgentsController.orchestrate()` calls `mark()` after a
 * successful spawn — three call sites in two modules that must all reach the
 * SAME singleton, which is only true because this module exports it and
 * `AgentsModule` already imports this one.
 *
 * `RemoteStartingService` (multi-dashboard task 5) is provided and exported on the same footing: `AgentsService.dispatch` marks and asks it, and the runs
 * controller here lists (and so sweeps) it into the payload — one singleton reached from both modules, which `AgentsModule` importing this one gives for free.
 * `RemoteRunsService` is exported beside it (task 6) for `AgentsService.orchestrate`'s live-remote-run 409: `OrchestratorService.runs()` always answers
 * `remote: []`, so the claim-derived runs are only reachable through this service.
 *
 * `WatchdogConfigRepository` (Mongo, the `watchdog` settings document) is provided and exported here for the sweeper and the status/save routes in `AgentsModule`
 * and read by `OrchestratorController` for the runs payload; `SettingsModule` is imported for the shared collection and imports no feature module, so the edge is one way.
 *
 * `TrackerSyncController` (#17, `POST /api/trackers/sync`) is here rather than in `TrackerModule` because its off-under-a-live-run 409 needs the two
 * services above, and `TrackerModule` providing them would be a module cycle — see the controller's header.
 */
@Module({
  // `TrackerModule` for the poller's cached comments, which `RemoteRunsService`
  // derives other machines' runs from (task-48). No cycle: `TrackerModule`
  // imports only `RegistryModule`.
  imports: [RegistryModule, TrackerModule, SettingsModule],
  controllers: [OrchestratorController, TrackerSyncController],
  providers: [OrchestratorService, RemoteRunsService, RemoteStartingService, StartingRunsService, WatchdogConfigRepository, WatchdogStateService],
  exports: [OrchestratorService, RemoteRunsService, RemoteStartingService, StartingRunsService, WatchdogConfigRepository, WatchdogStateService]
})
export class OrchestratorModule {}
