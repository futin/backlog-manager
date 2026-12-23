import { Controller, Get, HttpException, Query } from '@nestjs/common';

import { OrchestratorService } from './orchestrator.service';
import { RemoteRunsService } from './remote-runs.service';
import { RemoteStartingService } from './remote-starting.service';
import { StartingRunsService } from './starting-runs.service';
import { combineHolds, readHoldFiles } from './usage-hold.util';
import { WatchdogConfigRepository } from './watchdog-config.repository';
import { WatchdogStateService } from './watchdog-state.service';
import { DatabaseUnavailableError } from '../database/database-unavailable.error';
import { pickedAccountId } from '../settings/home-account.util';
import { SettingsRepository } from '../settings/settings.repository';
import type { OrchestratorArchivePayload, OrchestratorRun, OrchestratorRunsPayload, WatchdogConfig } from '../../../shared/types';

/**
 * Feature-prefixed like AgentsController (`api/agents`), not flat like
 * ItemsController's bare `api` — see ItemsController's own comment for why
 * /api is non-negotiable at all: dev-mode Vite proxies exactly one prefix,
 * and test/guards/vite-proxy.test.ts asserts no controller ever leaves it.
 */
@Controller('api/orchestrator')
export class OrchestratorController {
  /** Set once a non-database config-read failure was logged, cleared by the next good (or plainly unavailable) read — one line per outage, not per poll. */
  private configReadFailureLogged = false;

  constructor(
    private readonly orchestrator: OrchestratorService,
    private readonly watchdogState: WatchdogStateService,
    private readonly starting: StartingRunsService,
    private readonly remoteRuns: RemoteRunsService,
    private readonly remoteStarting: RemoteStartingService,
    private readonly watchdogConfig: WatchdogConfigRepository,
    private readonly settings: SettingsRepository
  ) {}

  @Get('runs')
  async runs(): Promise<OrchestratorRunsPayload> {
    // The watchdog's settings, read ONCE for the whole payload (`annotate` derives `enabled`, `maxAttempts` and `exhausted` from this one reading). While
    // Mongo or the import is not ready the read is `null` and no run carries a `watchdog` strip — this route stays a 200, because it is the board's heartbeat
    // and the run files it reads are not in Mongo.
    let config: WatchdogConfig | null = null;
    // Started beside that read, not after it: an outage costs this route one wait, not two.
    const pillAccount = this.pillAccount();
    try {
      config = await this.watchdogConfig.read();
    } catch (e) {
      // ANY failure leaves the strip off, never a 500: the strip is decoration and this is the heartbeat route (a MongoServerError such as 13 Unauthorized or
      // 11601 Interrupted maps to no DatabaseUnavailableError and would otherwise 500 every 5 s poll). Logged once per outage, the `syncIntervals` shape.
      if (!(e instanceof DatabaseUnavailableError)) {
        if (!this.configReadFailureLogged) console.warn(`watchdog config could not be read, runs carry no watchdog strip: ${e instanceof Error ? e.message : String(e)}`);
        this.configReadFailureLogged = true;
      } else this.configReadFailureLogged = false;
    }
    if (config !== null) this.configReadFailureLogged = false;
    const payload = this.orchestrator.runs(config);
    // The one side effect on this otherwise read-only route —
    // OrchestratorService.runs() itself stays pure (see its own comment) —
    // deliberately placed here, AFTER the payload is fully built, rather
    // than inside the service method that builds it. This is how a board
    // that has simply had this endpoint open and polling the whole time
    // (mount, focus, its 5s live-run poll) can arm a sweeper that
    // bootstraps AFTER a run already started: without this call, the
    // sweeper would only ever learn a run exists from its own bootstrap
    // scan or from a spawn it made itself, never from one a terminal
    // session started while nobody's board had asked yet. In-memory only
    // (WatchdogStateService holds nothing on disk), and a safe no-op until
    // Task 3's sweeper ever calls setArmer() — this task ships with no
    // sweeper, so every call this endpoint makes today takes that no-op
    // path.
    this.watchdogState.observe(payload);
    // task-14's own half of that same split, in the same position and for
    // the identical reason: the PURE `list()` builds `payload.starting`, and
    // `sweep()` below is the mutation that actually deletes what that filter
    // hid. The response is decided by a pure function and the prune is
    // visibly a separate concern.
    //
    // Nothing about the response depends on the sweep — `list()` re-applies
    // every eviction rule on every call, so a map nobody ever swept leaks at
    // most one entry per project. AgentsService's own direct `runs()` calls
    // (the RUN_IN_PROGRESS lock, `resume()`) need no sweep of their own for
    // any rule — every one is answered by a run FILE they read themselves.
    //
    // Other machines' runs (task-48), set HERE and never inside `runs()`: the
    // service is the run-state directory's reader and fills `remote: []`, so
    // its direct callers — the RUN_IN_PROGRESS lock and `resume()` — never see
    // another machine's run. That is what keeps two machines draining one
    // tracker project from blocking each other (spec §7.4).
    //
    // The starting pair reads `runs` alone, never `remote` (bug-57, withdrawing
    // bug-51): a board spawn can only land on this machine, as a local run
    // file, so no other machine's run is ever the landing a mark waits for —
    // counting one evicted the placeholder of a live spawn whenever another
    // machine happened to start inside its boot. One `now` for both halves,
    // so they decide at the same instant. The watchdog reads `runs` alone too:
    // a remote run has nothing for it to do.
    const now = Date.now();
    payload.starting = this.starting.list(payload.runs, now);
    this.starting.sweep(payload.runs, now);
    payload.remote = await this.remoteRuns.list(now);
    // Multi-dashboard task 6 — the remote launches still on their way, beside `remote` and never in `starting`, for the reason the comment above keeps
    // the starting pair off `remote`: this pair and that one are deliberately blind to each other. `starting` stays local-only (bug-57: no remote run
    // ever retires a local placeholder), and a remote entry retires only on its OWN machine's landing — the claim or the run carrying that machine's
    // `host` — read off the same `remote` list this response carries and the same tracker cache it was derived from. This read IS the sweep (the
    // service deletes what it retires as it lists), so it runs on every runs read; the launch-time blocks apply only the age rule and need none.
    payload.remoteStarting = this.remoteStarting.list({
      nowMs: now,
      claimsOn: (project, itemId) => this.remoteRuns.claimsOn(project, itemId),
      remoteRuns: payload.remote
    });
    // #628 — the usage hold of the account new sessions go to, set here for the reason `remote` is: `OrchestratorService.runs()` fills `null`, so the
    // orchestrate lock and `resume()` never read one. The files are read per request, like the run files; the meter half is the one the watchdog's sweep last
    // stored, used only while fresh — this route never asks a dashboard anything, because every open board polls it every 5 s. When that account is free, a
    // crashed run the last sweep kept back for ANOTHER account is still worth its hold on screen.
    const account = await pillAccount;
    const own = combineHolds(readHoldFiles(account, now), this.watchdogState.meterHold(account, now));
    payload.usageHold = own ?? this.watchdogState.heldElsewhere(account, now);
    return payload;
  }

  /**
   * The Claude account the hold above is asked for: the picked one, else the dashboard's default as the sweep last read it. `null` — no recent reading of the
   * default, or settings that cannot be read — makes every hold count. Never throws: the hold decorates the board's heartbeat route. Read through the settings
   * store itself, since nothing here may import the dashboards' own repository from `agents/`.
   */
  private async pillAccount(): Promise<string | null> {
    try {
      return pickedAccountId((await this.settings.get('dashboards'))?.value) ?? this.watchdogState.defaultAccount(Date.now());
    } catch {
      return null;
    }
  }

  @Get('archive')
  archive(): Promise<OrchestratorArchivePayload> {
    return this.orchestrator.archive();
  }

  /**
   * One run file, verbatim (tails included), for the archive view's detail
   * pane (Task 2). `project`/`runId` ride as query params — the same
   * transport GET /api/items/body uses for its own path param, and for the
   * same reason: this is a GET, so there is no body to carry them in.
   * `project` already rides unmodified in every /archive response entry
   * (`OrchestratorRun.project`), so exposing it again in this query string
   * discloses nothing that endpoint doesn't already hand the client.
   *
   * A missing/empty param short-circuits to `null` before the service is
   * even called, rather than letting `undefined` reach `archivedRun` and
   * fail some guard there — RUN_ID_RE would reject `undefined` coerced to a
   * string anyway, but a param that was never supplied at all is exactly as
   * "not found" as one that was supplied and didn't match, so it collapses
   * to the same null → 404 here rather than growing a second failure path.
   */
  @Get('archive/run')
  archivedRun(@Query('project') project: string | undefined, @Query('runId') runId: string | undefined): OrchestratorRun {
    const run = project && runId ? this.orchestrator.archivedRun(project, runId) : null;
    if (run === null) throw new HttpException({ error: 'not found' }, 404);
    return run;
  }
}
