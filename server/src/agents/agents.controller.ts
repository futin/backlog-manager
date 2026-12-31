import { Body, Controller, Get, HttpCode, HttpException, Param, Post, Query, UseGuards } from '@nestjs/common';

import { AgentsService, type AgentOrchestrateRequest } from './agents.service';
import { OrchestrateArgsService } from './orchestrate-args.service';
import { SameOriginPostGuard } from '../origin.guard';
import { WatchdogService } from './watchdog.service';
import { STOP_IS_FINAL } from '../orchestrator/pause-control.util';
import { StartingRunsService } from '../orchestrator/starting-runs.service';
import { RemoteStartingService } from '../orchestrator/remote-starting.service';
import { readAgentsConfig } from './config.util';
import { dashboardSessionDetail } from './dashboard-sessions.util';
import { spawnOutcomeUnknown } from './spawn-outcome.util';
import { isSessionId } from '../jira/session-id.util';
import { isAgentAction } from '../../../shared/agent';
import type {
  AgentBranchesPayload,
  AgentDispatchRequest,
  AgentDispatchResult,
  AgentPlan,
  AgentPlanRequest,
  AgentsStatus,
  ItemDispatchResult,
  MergeCheckResult,
  PauseResult,
  RunPauseRequest,
  RunResumeRequest,
  RunStopRequest,
  StopResult,
  SubagentDetail,
  Unchecked,
  WatchdogConfig,
  WatchdogStatus
} from '../../../shared/types';

/**
 * Under /api like every other controller — test/guards/vite-proxy.test.ts asserts it
 * from Nest's own route metadata, because a route outside /api would not 404
 * in dev, it would be answered by Vite's SPA fallback with index.html.
 */
@Controller('api/agents')
export class AgentsController {
  constructor(
    private readonly agents: AgentsService,
    private readonly watchdog: WatchdogService,
    private readonly starting: StartingRunsService,
    /** Multi-dashboard task 6 — a remote orchestrate's "starting on <machine>" mark, the remote counterpart of `starting` above. */
    private readonly remoteStarting: RemoteStartingService,
    /** #388 — the Orchestrate sheet's two reads, `mergeCheck` and `branches`, which moved out of `AgentsService` with the request resolvers. */
    private readonly orchestrateArgs: OrchestrateArgsService
  ) {}

  /**
   * Read-only and always 200, even when the dashboard is down: "is this wired
   * up" is exactly the question a failing request cannot answer. The reason
   * rides in `error`.
   */
  @Get('status')
  status(): Promise<AgentsStatus> {
    return this.agents.status();
  }

  /**
   * POST, not GET, because the item's absolute path is the argument: a path in
   * a query string ends up in access logs and in the browser's history, and
   * this one names a file on a developer's disk.
   *
   * Guarded for the same reason `dispatch` is: it reads an arbitrary
   * registered item and reaches out to the dashboard, so a cross-origin page
   * must not be able to drive it either. See `origin.guard.ts`.
   */
  @UseGuards(SameOriginPostGuard)
  @Post('plan')
  plan(@Body() body: Unchecked<AgentPlanRequest> | undefined): Promise<AgentPlan> {
    const itemPath = typeof body?.itemPath === 'string' ? body.itemPath.trim() : '';
    if (itemPath === '') throw new HttpException({ error: 'itemPath is required' }, 400);
    return this.agents.plan(itemPath);
  }

  /**
   * The one endpoint in this app that starts something. Validation lives in the
   * service, not here, because it needs the item file — the controller only
   * proves the body has the right shape.
   *
   * The guard is the exception: it answers "may this caller post at all", which
   * needs the raw request rather than the item, and it is the whole reason a
   * hidden form on an unrelated page cannot spawn a session. See
   * `origin.guard.ts`.
   */
  @UseGuards(SameOriginPostGuard)
  @Post('dispatch')
  dispatch(@Body() body: Partial<AgentDispatchRequest> | undefined): Promise<ItemDispatchResult> {
    const itemPath = typeof body?.itemPath === 'string' ? body.itemPath.trim() : '';
    if (itemPath === '') throw new HttpException({ error: 'itemPath is required' }, 400);
    // `isAgentAction` (shared/agent.ts), not a hand-written comparison chain:
    // this check is a restatement of the `AgentAction` vocabulary, and the
    // hand-written version was the copy that would have gone stale the moment
    // a third action landed. Still only a SHAPE check — which of the three
    // this item may actually have is the service's business, decided by
    // re-deriving from the file and 409ing on disagreement.
    if (!isAgentAction(body?.action)) {
      throw new HttpException({ error: 'action must be groom, execute or capture' }, 400);
    }
    return this.agents.dispatch({
      itemPath,
      action: body.action,
      prompt: typeof body.prompt === 'string' ? body.prompt : '',
      // Unvalidated on purpose: clampMode is the place a junk mode becomes
      // 'plan', and it is applied server-side after the ceiling is known.
      permissionMode: body.permissionMode as AgentDispatchRequest['permissionMode'],
      // Unvalidated here for the same reason, and forwarded even when absent:
      // `pickFrom` in the service is the one place a name off the list — or a
      // non-string, which this Partial type cannot actually rule out — becomes
      // undefined, and undefined is what makes the flag disappear.
      model: body.model,
      effort: body.effort,
      // Unvalidated here too, as `model` is: `AgentsService.dispatch` is the one place a `finish` outside the vocabulary, a `base` without `pr` (or `pr`
      // without one), or a `base` that is no local branch becomes a 400 — it has the item's action and project in hand, which this shape check does not.
      // `autoMerge` and `fix` ride the same way: the service's rule 4 refuses a non-boolean, rules 6–7 refuse them beside a finish other than `pr`.
      finish: body.finish,
      base: body.base,
      autoMerge: body.autoMerge,
      fix: body.fix,
      // `lowRiskAutoMerge` rides unvalidated like `autoMerge`: the service's non-boolean check, then its execute-only and finish-`pr`-only checks (7c).
      lowRiskAutoMerge: body.lowRiskAutoMerge,
      // Unvalidated here as well: which machines exist is the settings file's answer, read per request by the service (`unknown machine "<x>"`). Absent is
      // home, and the client omits it for home, so a home launch reaches the service exactly as it did before multi-dashboard.
      machine: body.machine,
      remoteControl: body.remoteControl === true,
      // Unvalidated here too: the service refuses a value outside the two surfaces, a desktop pick on anything but an execute or a groom, on a remote
      // machine, or while home's dashboard offers no desktop app — it holds the action and the machine, which this shape check does not.
      surface: body.surface,
      // The Reviewer picker, unvalidated here: the service refuses it on anything but an execute whose derived finish is `pr` (a remote execute's is), then
      // runs it through `parseReviewConfig`. It holds the action and the machine, which this shape check does not.
      review: body.review
    });
  }

  /**
   * The board's "drain the whole queue" control: one project, no item, and
   * no caller-supplied prompt at all — see AgentsService's ORCHESTRATE_PROMPT
   * for why that field is never read off `body` in the first place, which is
   * the whole mechanism by which it gets dropped rather than forwarded.
   *
   * Guarded for the same reason `dispatch` is: this starts something (a
   * whole run of headless sessions across a project's backlog), so a
   * cross-origin page must not be able to drive it either. See
   * `origin.guard.ts`.
   *
   * RULING R3 / orchestrator-watchdog design §2.1's third arming trigger: a
   * successful spawn here starts (or restarts) a run this server may never
   * have read a `run.json` for before — the sweeper's other two triggers
   * (the bootstrap scan, and every `GET /api/orchestrator/runs` whose
   * payload already contains a `running` run) both depend on something
   * having already NOTICED the run exists, and on this exact request
   * nothing has yet: the board's own runs poll is up to 5s away. `arm()` is
   * called here, in the controller, rather than inside
   * `AgentsService.orchestrate()` — `WatchdogService` already injects
   * `AgentsService` (to call `resume()`, design §3), so the reverse edge
   * would be a dependency cycle Nest cannot construct. It is deliberately
   * NOT awaited beyond this synchronous call and no `tick()` is kicked
   * alongside it (contrast `watchdogConfig` below, RULING R2): `arm()`
   * either starts the chain or confirms one already exists, and a run that
   * was just (re)started is fresh, not crashed, so there is no urgency for
   * the sweeper to look at it sooner than its own next scheduled tick —
   * unlike RULING R2's case, where the run is ALREADY crashed and every
   * tick that passes without acting on it is a tick a person is left
   * waiting.
   *
   * task-14 adds a THIRD spawn-success side effect here, `mark(project)`,
   * for the same layering reason RULING R3 gives for `arm()`: this is where
   * a successful spawn's side effects live, and putting the third one in
   * `AgentsService` instead would split one pattern across two layers. It
   * records that a session is on its way for a project whose `run.json`
   * does not exist yet, which is the whole 1–5 minutes the board currently
   * spends looking like the click did nothing (StartingRunsService's own
   * class comment has the full gap).
   *
   * Multi-dashboard task 6 — a REMOTE orchestrate (`machine` names a remote) takes neither home side effect and one of its own. No `arm()`: the run's
   * file lives on that machine, which this sweeper never reads, so arming it here would only start a chain with nothing to watch. No `mark()`: a local
   * starting entry is home's lock and a row on home's Runs page, and a remote run never retires one (bug-57), so it would block home's own drain for its full
   * age-out window. Instead `remoteStarting.markProject` — "starting on <machine>" until the remote's first claim lands — for the same layering reason
   * `mark()` lives here. Both branches act on the machine the service judged and returned, never on a second resolution of `body.machine`.
   *
   * #877 — a spawn whose outcome is unknown (`SpawnOutcomeUnknown`: a timeout, a dropped connection, an answer with no session id) takes the same side effects
   * as one that succeeded, and is then passed on as the 502 it is. Its driver may well be up, and a project left unmarked invites the second one; a mark for a
   * session that never was retires itself after `RUN_STALE_MS`, exactly as the mark of a session that died before `init` does.
   */
  @UseGuards(SameOriginPostGuard)
  @Post('orchestrate')
  async orchestrate(@Body() body: Partial<AgentOrchestrateRequest> | undefined): Promise<AgentDispatchResult> {
    const project = typeof body?.project === 'string' ? body.project.trim() : '';
    if (project === '') throw new HttpException({ error: 'project is required' }, 400);
    const launch = this.agents.orchestrate({
      project,
      // Unvalidated here, as dispatch leaves it: `DashboardsService.machine` (in the service) is the one place a name becomes a machine or a 400.
      machine: body?.machine,
      // Unvalidated here for the same reason dispatch leaves these alone:
      // pickFrom (in the service) is the one place a name off the list — or
      // a non-string, which this Partial type cannot actually rule out —
      // becomes undefined, and undefined is what makes the flag disappear.
      // `?.`, not `.`, on all three: unlike `action` in dispatch, nothing
      // here narrows `body` itself past the `project` check above.
      model: body?.model,
      effort: body?.effort,
      // Unvalidated on purpose: clampMode is the place a junk or absent mode
      // becomes the ladder's floor, applied server-side once the ceiling is
      // known.
      permissionMode: body?.permissionMode,
      // Unvalidated here too, for the same reason as every field above:
      // `resolveMergeMode` (in the service) is the one place a value is
      // judged, and a shape check in this controller would be a second,
      // weaker copy of it — the service alone can tell "absent" (defaults
      // to 'merge') apart from "present and wrong" (a 400), which is the
      // one distinction that makes this field's validation differ from
      // every neighbour's drop-on-unknown rule. See that method's own
      // comment for why the distinction matters here specifically: merging
      // to `main` is the irreversible direction, so a caller bug must not
      // be able to select it by having an unrecognised value silently
      // resolve to the default.
      mergeMode: body?.mergeMode,
      // Same posture as `mergeMode` above, for the same reason and with the
      // same one distinction the service alone can draw: absent defaults (to
      // 'park'), present-and-wrong is a 400. See `resolveQuestionMode` for
      // why a clamp is the wrong answer here — the value ends up written
      // verbatim into `run.json` and read out of the archive later, so a
      // typo quietly resolving to the default would put a claim there that
      // nobody made.
      questionMode: body?.questionMode,
      // The same posture once more: absent is the default of 2, present and off the 1-to-6 scale is a 400, and `resolveFixLoopLimit` alone tells them apart.
      fixLoopLimit: body?.fixLoopLimit,
      // Same posture again, and this one has the sharpest reason of them all
      // to be judged in the service rather than here: `resolveBase` needs the
      // PROJECT to judge the value at all — a base is proved against the
      // branches that exist in that one repository, not against a compiled-in
      // vocabulary — and this controller has a path string, not a registry
      // entry. A shape check here would be the weak half of that rule wearing
      // its name. Absent (and `'main'`, which appends nothing either way)
      // defaults; present-and-unknown is a 400.
      base: body?.base,
      // Also unvalidated here, and the most important one to leave alone:
      // `resolveIds` (in the service) is the single place this becomes a
      // list of strings, because it is the only place that can also check
      // each entry against the project's own files. A shape check here would
      // be a second, weaker copy of half that rule. Rebuilt field by field
      // like every other key so that a new field reaches the service only
      // when it is added here too — the same discipline dispatch's own
      // rebuild keeps.
      ids: body?.ids,
      // The Reviewer picker, unvalidated here like every field above: `parseReviewOverride` in the service is the one place it becomes a `ReviewConfig` (a
      // 400 naming the bad member otherwise), and what reaches the prompt is `reviewFlags` of that, never this value.
      review: body?.review
    });
    // Awaited apart from the call only so the `catch` below covers the launch and nothing of the field-by-field rebuild above it.
    try {
      const { result, machine } = await launch;
      this.markStarting(project, machine);
      return result;
    } catch (e) {
      // A refusal and a connection never made started nothing, and must leave no ghost card: only the unknown outcome marks. The service puts the machine it
      // judged on that error; without one there is no launch to mark.
      if (spawnOutcomeUnknown(e) && e.launchedOn !== null) this.markStarting(project, e.launchedOn);
      throw e;
    }
  }

  /**
   * What a started orchestrator session, or one that may have started, leaves behind (`orchestrate`'s doc comment has each effect's reasons). Always AFTER
   * the spawn has settled, never before: a dashboard that is down or answers a refusal must leave no ghost card.
   *
   * `project` is the controller's own validated value — the same trimmed string handed to the service, and the same absolute registry path
   * `OrchestratorRun.project` carries — which is what keeps the eviction match in StartingRunsService a plain string compare with no second identity to
   * keep in step.
   */
  private markStarting(project: string, machine: { id: string; label: string; host: string | null; home: boolean }): void {
    if (!machine.home) {
      this.remoteStarting.markProject(project, machine);
      return;
    }
    // See `orchestrate`'s own doc comment (RULING R3) for why this call lives here rather than inside AgentsService, and why it is fire-and-forget with no
    // accompanying tick(). Order relative to `mark` is immaterial, unlike `noteBoardResume`'s deliberately-before-`arm()` placement in `resume` below: the
    // sweeper never reads starting entries at all.
    this.watchdog.arm();
    this.starting.mark(project);
  }

  /**
   * The strip's manual "Resume" button, and the sweeper's own recovery call
   * (a later task) once it exists — both funnel through
   * `AgentsService.resume()`, which is where the two are actually told
   * apart (`origin: 'board'` here, `origin: 'watchdog'` there; see that
   * method's own doc comment). This route only ever sends `'board'`: it is
   * reached by a click, and there is no way for an HTTP caller to claim to
   * be the sweeper instead.
   *
   * One field, rebuilt like every other route here: `project` is trimmed
   * and required, and nothing else in the body is ever read — the same
   * posture `orchestrate` takes toward a caller-supplied `prompt` (there,
   * a field exists and is dropped by never being read; here, there is no
   * field for a caller-supplied prompt to occupy in the first place, since
   * `AgentsService.RESUME_PROMPT` is a compile-time constant). See that
   * constant's own comment for why this is a narrower surface than
   * `orchestrate`'s, not merely an equally-guarded one.
   *
   * Guarded for the same reason `dispatch`/`orchestrate` are: this starts a
   * headless session, so a cross-origin page must not be able to drive it
   * either. See `origin.guard.ts`.
   *
   * RULING R3 — the identical reasoning `orchestrate()` above carries in
   * full: a successful resume here is the sweeper's third arming trigger
   * (design §2.1), wired here rather than in `AgentsService` to avoid the
   * `AgentsService` ⇄ `WatchdogService` cycle that injecting `WatchdogService`
   * into the service would create, fire-and-forget with no accompanying
   * `tick()` because the run this just resumed is fresh again, not crashed.
   *
   * No starting mark, unlike `orchestrate`: a resumed run already has a run file, so the board lists it and was never blank.
   */
  @UseGuards(SameOriginPostGuard)
  @Post('resume')
  async resume(@Body() body: Unchecked<RunResumeRequest> | undefined): Promise<AgentDispatchResult> {
    const project = typeof body?.project === 'string' ? body.project.trim() : '';
    if (project === '') throw new HttpException({ error: 'project is required' }, 400);
    const result = await this.agents.resume(project, 'board');
    // Recorded BEFORE `arm()`, and that order is load-bearing rather than
    // tidy: `arm()` can start a chain whose first tick runs synchronously as
    // far as its own grace check, so a stamp written after it would be
    // written after the very tick it exists to hold off. A board resume is a
    // spawn attempt under design §1's own definition of grace ("the interval
    // after ANY spawn attempt or failure"), and until this call existed the
    // tick `arm()` kicked found the same still-crashed run with no entry at
    // all and spawned a second `--resume` into it. It stamps the clock and
    // leaves an Activity line; it deliberately does not count against the
    // cap — see `noteBoardResume`'s own comment for why those are different
    // questions.
    this.watchdog.noteBoardResume(project, result.sessionId);
    this.watchdog.arm();
    return result;
  }

  /**
   * `POST /api/agents/pause` (task-17) — ask this project's run to stop at
   * its next item boundary, or withdraw that request with `cancel: true`.
   *
   * Two fields, rebuilt by name like every other route here. `project` is
   * trimmed and required, exactly as `resume` above does it.
   *
   * `cancel === true` is the ONLY form honoured, and the strictness is the
   * point: a string `'true'` is not a cancel. Every other body field in this
   * controller either selects nothing dangerous or is validated against a
   * closed vocabulary, but this one selects the direction that throws work
   * away — a person asked for a pause, and a loosely-coerced value would
   * silently undo it. Unset, `'false'`, `0`, `'yes'` all mean "pause", which
   * is the direction that can be reversed by asking again.
   *
   * `@HttpCode(200)`, not Nest's POST default of 201: nothing is created
   * here in the sense a 201 promises. The request either records a fact
   * about an existing run or removes one, and the body says which
   * (`{ pauseRequested }`) — the same shape `watchdog/config` uses for the
   * same reason.
   *
   * Guarded like every other POST in this controller. It is the one that
   * starts no session at all, but it CHANGES what a running session will do,
   * which a cross-origin page must not be able to reach either.
   *
   * Nothing is armed or marked afterwards: no session was spawned, so there
   * is no spawn for `WatchdogService` to know about, and the run this
   * touches is still `running` — the watchdog was already watching it if it
   * needed to be.
   */
  @UseGuards(SameOriginPostGuard)
  @Post('pause')
  @HttpCode(200)
  pause(@Body() body: Unchecked<RunPauseRequest> | undefined): PauseResult {
    const project = typeof body?.project === 'string' ? body.project.trim() : '';
    if (project === '') throw new HttpException({ error: 'project is required' }, 400);
    return this.agents.pause(project, body?.cancel === true);
  }

  /**
   * `POST /api/agents/stop` (bug-39) — record that a person ended this
   * project's run, and try to end it.
   *
   * The sibling of `pause` above, field for field and guard for guard:
   * `project` trimmed and required, `@HttpCode(200)` because nothing is
   * created in the sense a 201 promises, and independent of `BM_AGENTS`
   * because recording the fact must work on a machine whose launcher is off.
   * Its run gate is wider than pause's, though: a `paused` run is stoppable
   * too (#305) — see `AgentsService.stop()`.
   *
   * **Except that a stop has no `cancel` (bug-53).** `cancel: true` is a 409,
   * refused here before the run is even looked up, because "a stop cannot be
   * withdrawn" is true of every run: by the time a withdrawal could arrive,
   * the request that recorded the stop has already awaited the `--abort`
   * spawn, so deleting the control file would restore no child, no worktree,
   * no branch and no run. Refused rather than ignored, because an old client
   * still sends it from a `Cancel stop` chip, and a route that dropped the
   * flag would read that click as a second stop — a second `--abort` spawn
   * into a run already ending. Strict `=== true` as before, so a string
   * `'true'` is still a stop: it never was a withdrawal. Uncoded, because
   * `RUN_IN_PROGRESS_CODE` reads as a silent success to both of its readers
   * and this is a refusal a person has to read.
   *
   * Where it is NOT pause's sibling: this route may spawn a session, so
   * unlike pause it is not "the one that starts nothing". Nothing is armed
   * or marked afterwards even so — `noteBoardResume` and `arm()` are both
   * about a RESUME, and this spawn is the opposite instruction. The sweeper
   * needs no nudge to notice a stop either: it reads `stopRequested` off the
   * same payload it already reads, on whatever tick comes next.
   */
  @UseGuards(SameOriginPostGuard)
  @Post('stop')
  @HttpCode(200)
  async stop(@Body() body: Unchecked<RunStopRequest> | undefined): Promise<StopResult> {
    const project = typeof body?.project === 'string' ? body.project.trim() : '';
    if (project === '') throw new HttpException({ error: 'project is required' }, 400);
    if (body?.cancel === true) {
      throw new HttpException({ error: `${STOP_IS_FINAL}; start a new run for the work that is left` }, 409);
    }
    return this.agents.stop(project);
  }

  /**
   * `GET /api/agents/watchdog` (orchestrator-watchdog design §4.2) — the
   * sweeper's whole state in one call: phase/reason, `nextTickAt`, the
   * effective (post-clamp) config, which runIds it is currently watching,
   * and its own event history. Read-only and UNGUARDED, exactly like
   * `status` above and for the identical reason: it starts nothing and
   * reads only in-memory state plus the stored settings document
   * (`WatchdogService.status()` reads the stored config
   * fresh on every call, so a Settings save is visible immediately rather
   * than at the next tick). The Settings group's State row, its four config
   * controls, and its Activity feed all redraw from this one response
   * rather than needing four.
   */
  @Get('watchdog')
  watchdogStatus(): Promise<WatchdogStatus> {
    return this.watchdog.status();
  }

  /**
   * `POST /api/agents/watchdog/config` (design §5.3) — the Settings group's
   * one write path onto the `watchdog` settings document. This handler parses the
   * request and nothing else: the save itself — write the document, arm, kick an
   * unawaited tick, read the status back — is `WatchdogService.configure`
   * (#388), which says why each step is there. It used to be sequenced here,
   * a controller doing the watchdog's own domain work; the guard in
   * `test/guards/server-layering.test.ts` keeps it from coming back. `@HttpCode(200)`
   * overrides Nest's POST default of 201: this route redraws an existing
   * setting rather than creating a resource, the same distinction a PUT would
   * carry if this app used one.
   *
   * The body is `Partial<WatchdogConfig>`, but arrives as `unknown` — a
   * caller cannot be trusted to have sent the right shape merely because
   * the type annotation says so. A body that is not a plain, non-null,
   * non-array object is refused outright with 400 `{ error: 'bad body' }`
   * rather than silently coerced into "no fields": `writeWatchdogConfig`'s
   * own `patch` parameter already tolerates a non-object by treating it as
   * `{}` (so a hand-rolled call from a future caller degrades safely), but
   * accepting that leniency HERE, at the one HTTP entry point a browser can
   * reach, would mean a malformed request (a bug in a future client, or a
   * probe) silently succeeds with no config change and no error — the
   * caller would have no way to learn its request never took effect. See
   * this route's own test suite (`test/watchdog/watchdog-routes.test.ts`) for why an
   * HTTP-level test cannot actually observe this branch for a bare string
   * or `null` body: Express's own strict-mode JSON parser rejects those
   * before Nest's routing ever sees them, with a different error shape —
   * this guard is still pinned directly at the controller-method level.
   *
   * Once past that guard, the four known fields are rebuilt field by field
   * — `{ enabled, tickMs, graceMs, maxAttempts }` — the same "rebuild,
   * never spread" discipline `dispatch`/`orchestrate` already follow above.
   * An UNKNOWN key (`{ unknownKey: 1 }`) is DROPPED, not rejected, matching
   * exactly how an unrecognised `model`/`effort` is handled elsewhere in
   * this controller: a client sending a field this server does not yet
   * understand (an older client talking to a newer server's removed field,
   * or a newer client talking to an older server that has not learned a
   * field yet) must not have its WHOLE request refused over one field
   * neither side needs to agree on. Each of the four fields is copied onto
   * the patch object ONLY when the incoming value is not `undefined` —
   * "undefined stays out", not "included as an explicit `undefined`
   * property" — because `writeWatchdogConfig`'s own merge logic tests
   * presence with `'field' in patch`, not `patch.field !== undefined`: an
   * object literal with an explicit `{ enabled: undefined }` key would read
   * as "the caller specified enabled" to that check, and get merged in as
   * `undefined`, which `clampWatchdogConfig` would then treat as "wrong
   * type, use the DEFAULT" — silently resetting a field the caller never
   * mentioned back to its default, rather than leaving the file's current
   * value alone. Every other field's own type is left unvalidated here on
   * purpose — the same posture `orchestrate`'s `model`/`effort`/`mergeMode`
   * fields already take toward this controller — because clamping is
   * `writeWatchdogConfig`'s job alone (Task 1's own tests already cover
   * every clamp case), and re-clamping here would be a second copy of that
   * logic with its own chance to drift from `WATCHDOG_LIMITS`.
   *
   * A save while Mongo is down is a 503 `{ error: 'database unavailable' }`, and one over a `watchdog.json` the first-boot import refused answers the import
   * copy (503, #641's rule moved to the import); a save that lost its compare-and-set twice is a 409. Each throws before `configure` arms or ticks.
   */
  // Guarded because a save changes this server's own spawn cadence and can itself kick an immediate spawn (`WatchdogService.configure`):
  // a cross-origin page must drive neither.
  @UseGuards(SameOriginPostGuard)
  @Post('watchdog/config')
  @HttpCode(200)
  watchdogConfig(@Body() body: unknown): Promise<WatchdogStatus> {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new HttpException({ error: 'bad body' }, 400);
    }
    const b = body as Unchecked<WatchdogConfig>;
    const patch: Partial<WatchdogConfig> = {};
    if (b.enabled !== undefined) patch.enabled = b.enabled as WatchdogConfig['enabled'];
    if (b.tickMs !== undefined) patch.tickMs = b.tickMs as WatchdogConfig['tickMs'];
    if (b.graceMs !== undefined) patch.graceMs = b.graceMs as WatchdogConfig['graceMs'];
    if (b.maxAttempts !== undefined) patch.maxAttempts = b.maxAttempts as WatchdogConfig['maxAttempts'];
    return this.watchdog.configure(patch);
  }

  /**
   * GET, not POST-with-a-path like `plan`'s `itemPath`. `plan`'s argument is
   * an arbitrary absolute file path the client has no other reason to put
   * anywhere visible, so POST keeps it out of access logs and browser
   * history (see that handler's own comment). This one's `project` is
   * always a path the client already pulled out of the registry via
   * `/api/projects` to build the board in the first place — putting it in a
   * query string discloses nothing an access log couldn't already read off
   * that earlier response, the same reasoning
   * `OrchestratorController.archivedRun`'s own `project` query param gives
   * for itself. A GET is also the more honest verb for what this call
   * actually is: read-only, side-effect-free, and safe to fire every time
   * the sheet's merge-mode toggle is flipped, which is exactly the cadence
   * Task 8's sheet needs it at.
   *
   * No guard, unlike `plan`/`dispatch`/`orchestrate`: `SameOriginPostGuard`
   * answers "may this caller POST at all" for routes that start something
   * or read an arbitrary file — this route does neither. It reads exactly
   * one registered project's own settings and starts nothing, so there is
   * nothing here for a cross-origin page to abuse beyond what `/api/projects`
   * already discloses to any same-origin reader anyway.
   */
  @Get('merge-check')
  mergeCheck(@Query('project') project: string | undefined): MergeCheckResult {
    const trimmed = typeof project === 'string' ? project.trim() : '';
    if (trimmed === '') throw new HttpException({ error: 'project is required' }, 400);
    return this.orchestrateArgs.mergeCheck(trimmed);
  }

  /**
   * This project's local branch names, for the Orchestrate sheet's base
   * picker (task-44). Read fresh per request and cached nowhere, the same
   * cadence `uncommitted` and `merge-check` keep.
   *
   * A blank `project` is a 400 and an unregistered one a 404 — told apart
   * deliberately, unlike `resolveIds`' single message for its four failures,
   * because these two are the caller's own two distinguishable mistakes and
   * the sheet does different things about them.
   *
   * No guard, for the reason `merge-check` above states in full: it starts
   * nothing and reads no caller-supplied path. It reads one registered
   * project's own branch list, which discloses no more to a same-origin
   * reader than `/api/projects` already does.
   */
  @Get('branches')
  branches(@Query('project') project: string | undefined): Promise<AgentBranchesPayload> {
    const trimmed = typeof project === 'string' ? project.trim() : '';
    if (trimmed === '') throw new HttpException({ error: 'project is required' }, 400);
    return this.orchestrateArgs.branches(trimmed);
  }

  /**
   * One session's subagents, for the board's `Subagents` disclosure on a Runs item row and a Jira session card (#611, spec
   * docs/superpowers/specs/2026-11-24-subagent-visibility-design.md, "Server route"). A proxy of home's dashboard `GET /api/sessions/:id`: this server cannot
   * read `~/.claude` (compose never mounts it) and the dashboard already owns transcript parsing, so a second parser here would drift from the first.
   *
   * The order is the spec's and every step answers before the next is attempted: the id is checked with `isSessionId` — first character alphanumeric, so
   * `.` and `..` can never become a path segment in the dashboard URL — else 400 `not a session id`; agents off is 409 `agents are off`, before any fetch;
   * then the read, whose 404 is ours too and whose every other failure is a 502 from `dashboardSessionDetail`. No guard: a GET that starts nothing, and it
   * discloses only what the dashboard would show for an id the caller already holds. No cache — see `dashboardSessionDetail`.
   */
  @Get('sessions/:id/subagents')
  async subagents(@Param('id') id: string): Promise<SubagentDetail> {
    if (!isSessionId(id)) throw new HttpException({ error: 'not a session id' }, 400);
    const cfg = readAgentsConfig();
    if (!cfg.enabled) throw new HttpException({ error: 'agents are off' }, 409);
    const detail = await dashboardSessionDetail(cfg, id);
    if (detail === null) throw new HttpException({ error: 'the dashboard has no transcript for this session' }, 404);
    return detail;
  }
}
