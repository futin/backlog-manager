import { Module } from '@nestjs/common';

import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';
import { DashboardStatusService } from './dashboard-status.service';
import { DashboardsController } from './dashboards/dashboards.controller';
import { DashboardsRepository } from './dashboards/dashboards.repository';
import { DashboardsService } from './dashboards/dashboards.service';
import { HomeAccountsService } from './dashboards/home-accounts.service';
import { MachinesService } from './dashboards/machines.service';
import { OffersService } from './dashboards/offers.service';
import { GroomGroupsController } from './groom-groups.controller';
import { GroomGroupsService } from './groom-groups.service';
import { GroomGroupsStore } from './groom-groups.store';
import { GroomProgressService } from './groom-progress.service';
import { PrResolveController } from './pr-resolve.controller';
import { PrResolveService } from './pr-resolve.service';
import { ResolveParkedController } from './resolve-parked.controller';
import { ResolveParkedService } from './resolve-parked.service';
import { OrchestrateArgsService } from './orchestrate-args.service';
import { UsageHoldService } from './dashboards/usage-hold.service';
import { UsageService } from './dashboards/usage.service';
import { ItemsAbortController } from './items-abort.controller';
import { ItemsAbortService } from './items-abort.service';
import { JiraAgentsController } from './jira-agents.controller';
import { JiraDispatchService } from './jira-dispatch.service';
import { JiraLiveReconciler } from './jira-live.service';
import { WatchdogService } from './watchdog.service';
import { RegistryModule } from '../registry/registry.module';
import { ItemsModule } from '../items/items.module';
import { OrchestratorModule } from '../orchestrator/orchestrator.module';
import { TrackerModule } from '../tracker/tracker.module';
import { JiraModule } from '../jira/jira.module';
import { GitlabModule } from '../gitlab/gitlab.module';
import { SettingsModule } from '../settings/settings.module';

/**
 * `agents/` is the dashboard-calling module — one of the four outbound-calling modules in this server, each owning one remote: `agents/` the Claude
 * dashboards (spawn, stop, health, usage, a remote board), `tracker/` GitHub, `jira/` Jira and `gitlab/` GitLab. A route lives in this module when it calls a
 * dashboard, whatever its URL prefix: `/api/items/abort` and `/api/dashboards/*` are here for that reason, and the prefix never decides the module. The rest of
 * this comment is the edges that rule produces.
 *
 * `SameOriginPostGuard`, the CSRF check on every POST here, is not this module's: it sits at the server root (`server/src/origin.guard.ts`), is used by every
 * module with a POST, and is listed in no `providers:` — Nest registers each class a controller names in `@UseGuards` as an injectable of that controller's
 * own module (#593).
 *
 * ItemsModule arrived in task-46, with the dispatch lift. `AgentsService` used
 * to find an item through the allowlist and the scanner as plain function
 * calls — a private second copy of the files adapter, which is precisely why a
 * tracker item had no dispatch — and now delegates to `ItemsService.find`,
 * which dispatches on the ref's shape over the registered adapters. The edge
 * runs agents → items and never back: nothing in `ItemsModule` knows dispatch
 * exists, so there is no cycle for Nest to refuse.
 *
 * `ItemsAbortController` and its service are here since #225 although the route is `/api/items/abort`: the abort calls a dashboard, and `items/` is not an
 * outbound-calling module — moving the route there would make it a fifth. It reaches the item write seam through `ItemsService` and `DispatchRecordsService`, both exported by
 * `ItemsModule` — the same agents → items edge.
 *
 * OrchestratorModule is imported for the same reason RegistryModule is:
 * AgentsService.orchestrate() (POST /api/agents/orchestrate) injects its
 * OrchestratorService to read whether a fresh run already exists for a
 * project before it will ask the dashboard to spawn another one — see that
 * method's own comment for why this lock is re-checked here rather than
 * trusted to orchestrate.mjs alone. OrchestratorModule exports the service
 * for exactly this — a second consumer beyond its own controller.
 *
 * WatchdogService is listed as a provider so Nest INSTANTIATES it and calls
 * its `onApplicationBootstrap` hook, which is what arms the sweeper —
 * deleting this line would not break a single import, it would silently
 * turn the watchdog off, which is the one reason it is worth saying so here.
 * That reason predates `AgentsController` injecting it too (Task 5's two
 * routes, `GET /api/agents/watchdog` and `POST /api/agents/watchdog/config`,
 * plus the `arm()` calls after a successful `orchestrate`/`resume` spawn):
 * even a module with no controller depending on it at all would still need
 * this line, because a provider nothing constructs is a provider Nest never
 * builds. Everything past bootstrap is the sweeper's own `setTimeout` chain
 * and the armer callback it registers on WatchdogStateService (which lives
 * in OrchestratorModule, already imported above, and is where the runs
 * payload reads the sweeper's state back out).
 *
 * JiraModule arrived with Jira phase 5's `POST /api/agents/dispatch-jira` (`JiraAgentsController` → `JiraDispatchService`): the route reads an issue and
 * writes assign and transition through `JiraPollerService`, and reserves the key in `JiraLiveService`, both exported by that module for exactly this. It is
 * here and not in `jira/` because it calls a dashboard, which is what this module is for. The edge runs agents → jira and never back —
 * `jira.module.ts` says why — so there is no cycle for Nest to refuse. `JiraLiveReconciler` is a provider for the same reason as `WatchdogService`: it is the
 * 60 s timer that clears a live-map entry whose session ended, armed by a confirmed dispatch and `OnApplicationShutdown`-cleared, so it has to be built by Nest
 * to have its shutdown hook called; `POST /api/agents/jira-stop` is `JiraDispatchService.stop`, beside the dispatch it undoes.
 *
 * `DashboardsController` / `DashboardsService` (multi-dashboard task 2) are here for the same reason `ItemsAbortController` is: the machine list they own is what
 * every launch resolves a dashboard through, and the calling-out code that will consume it lives in this module. The service reads the `dashboards` settings document
 * (`DashboardsRepository`, imported from `SettingsModule` for the shared collection) and the environment. `UsageService` (task 3) is the one place a dashboard's usage is read, cached 60 s per dashboard; it is a provider here so
 * the offers (task 4) inject it, and it is the first outbound caller in `dashboards/`.
 *
 * `DashboardStatusService` (task 4) is any dashboard's health probe and project map, moved out of `AgentsService` so that `OffersService` — which reads
 * every machine's, and which task 5 makes `AgentsService` inject — can have them without injecting `AgentsService` back: that edge would be a cycle Nest
 * cannot construct. Both inject it; `OffersService` never injects `AgentsService`, and nothing under `dashboards/` imports `agents.service.ts`.
 *
 * `MachinesService` (Settings › Dashboards page, task 3) is `GET /api/dashboards/machines`: each machine's health (`DashboardStatusService.healthOf`, health only)
 * and, for a reachable one, its usage (`UsageService`). Nothing injects it back, so it adds no edge to the graph above.
 *
 * `HomeAccountsService` is the read of the home dashboard's Claude accounts. `DashboardsService` injects it to check a picked account, which makes it that
 * service's one outbound call; it takes home's address from the environment and injects nothing, so the edge cannot close into a cycle.
 *
 * `UsageHoldService` (#628) is the watchdog's read of the machine's Claude usage hold: the hold file through the pure `orchestrator/usage-hold.util.ts`, and the
 * home dashboard's meter through `DashboardStatusService` and `UsageService`. Here because the meter is a dashboard call; the runs route never injects it —
 * `AgentsModule` imports `OrchestratorModule`, so that edge would be a cycle — and reads instead the meter half the sweep stored in `WatchdogStateService`.
 *
 * `GitlabModule` arrived with the CodeRabbit review action (spec §6): `JiraDispatchService` reads `GitlabPollerService`'s cache (`findMr`, `reposFor`) to
 * check the MR a review names and derive its half, and makes no GitLab call of its own. The edge runs agents → gitlab and never back, like agents → jira;
 * `GitlabModule` imports `JiraModule` (for `JiraLiveService.onReposChanged`), which imports neither, so there is no cycle and no `forwardRef`.
 *
 * `PrResolveController` / `PrResolveService` (PR conflict resolve) are the board's Resolve conflicts action: `POST /api/agents/dispatch-pr-resolve` reads one PR
 * through `PullRequestsService` (the agents → tracker edge `TrackerModule`'s import above already makes) and spawns the skill session through
 * `AgentsService`; `GET /api/agents/pr-resolve` is the live map plus the skill's outcome files. The state lives here and not in `TrackerModule` because
 * `GET /api/prs` cannot read it without the edge running tracker → agents, a cycle Nest cannot construct; the client joins the two reads instead,
 * and that second request is the accepted cost of keeping the module graph acyclic.
 *
 * `ResolveParkedController` / `ResolveParkedService` (#251) are the board's Resolve parked action, the same pair of routes for an ended run's parked items: the
 * runs come from `OrchestratorService`, what became of an item from the tracker poller's cache, and the session is spawned through `AgentsService`.
 *
 * `GroomGroupsController` / `GroomGroupsService` / `GroomGroupsStore` are one session that grooms many items. The launch itself is `AgentsService.launchGroom`,
 * because it reserves items in the same map a single dispatch does. The store is a class of its own, injecting nothing, so that `AgentsService` can ask it
 * which items a group still has queued while `GroomGroupsService` injects `AgentsService`: one class for both would be a cycle Nest cannot construct.
 * `GroomProgressService` keeps the store true, and is apart for the same reason: a launch and the board's read both need it.
 */
@Module({
  // `TrackerModule` for the poller's `syncOffBlock` (#17) — no cycle: it imports only `RegistryModule`.
  imports: [RegistryModule, ItemsModule, OrchestratorModule, TrackerModule, JiraModule, GitlabModule, SettingsModule],
  controllers: [AgentsController, DashboardsController, GroomGroupsController, ItemsAbortController, JiraAgentsController, PrResolveController, ResolveParkedController],
  providers: [
    AgentsService,
    DashboardStatusService,
    DashboardsRepository,
    DashboardsService,
    GroomGroupsService,
    GroomGroupsStore,
    GroomProgressService,
    HomeAccountsService,
    ItemsAbortService,
    JiraDispatchService,
    JiraLiveReconciler,
    MachinesService,
    OffersService,
    OrchestrateArgsService,
    PrResolveService,
    ResolveParkedService,
    UsageHoldService,
    UsageService,
    WatchdogService
  ]
})
export class AgentsModule {}
