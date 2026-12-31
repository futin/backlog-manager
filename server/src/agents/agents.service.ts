import { HttpException, Injectable } from '@nestjs/common';

import { DatabaseUnavailableError } from '../database/database-unavailable.error';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { ItemsService } from '../items/items.service';
import { TrackerPollerService } from '../tracker/poller.service';
import { DispatchRecordsService } from '../items/dispatch-records.service';
import { proveBaseBranch } from '../items/base-branch.util';
import { authHeaders, dashboardError, readAgentsConfig, type AgentsConfig } from './config.util';
import { GroomGroupsStore, type StoredGroom } from './groom-groups.store';
import { GroomProgressService } from './groom-progress.service';
import { groupPrompt, groupSessionName, orderByPaths, type GroomGroupKind } from './groom-prompt.util';
import { itemClaimBlock, readDriverAccount, type DriverAccount } from './dashboard-sessions.util';
import { desktopSpawnError } from './desktop.util';
import { executeHeldBlock } from './execute-held.util';
import { UNQUEUE_BUDGET_MS, withinBudget } from './unqueue-budget.util';
import { machineChoiceBlock, remoteDefaultModel } from './machine-choice.util';
import { DashboardStatusService } from './dashboard-status.service';
import { HOME_ID } from './dashboards/dashboards-file.util';
import { DashboardsService, type Machine } from './dashboards/dashboards.service';
import { HomeAccountsService } from './dashboards/home-accounts.service';
import { filesBackedReason, OffersService, REMOTE_BUDGET } from './dashboards/offers.service';
import { OrchestrateArgsService } from './orchestrate-args.service';
import { neverConnected, SpawnOutcomeUnknown, spawnOutcomeUnknown } from './spawn-outcome.util';
import {
  clampMode,
  deriveAction,
  isCrashed,
  dispatchBlock,
  FINISH_FLAG,
  groomElsewhereReason,
  groomQueuedReason,
  isExecuteFinish,
  parseReviewConfig,
  REVIEW_FLAG,
  reviewFlags,
  itemLadderBlock,
  modesUpTo,
  pickFrom,
  projectDispatchGate,
  runClaimBlock,
  runIsOf,
  EFFORTS,
  MODELS,
  DEFAULT_MODEL
} from '../../../shared/agent';
import { appendFinishClause, composePrompt, orchestrateSessionName, resumeSessionName, sessionName, stopSessionName } from './prompt.util';
import {
  ControlFileUnreadableError,
  EffectiveStopError,
  STOP_IS_FINAL,
  clearPauseRequest,
  controlHome,
  pauseRequestEffective,
  readPauseRequest,
  stopRequestEffective,
  writePauseRequest
} from '../orchestrator/pause-control.util';
import { WatchdogStateService } from '../orchestrator/watchdog-state.service';
import { RemoteStartingService, orchestrateScope } from '../orchestrator/remote-starting.service';
import { StartingRunsService } from '../orchestrator/starting-runs.service';
import { RemoteRunsService } from '../orchestrator/remote-runs.service';
import { FIX_LOOP_LIMIT_DEFAULT, JIRA_PROMPT_MAX, RESUME_LOCKED_CODE, RUN_IN_PROGRESS_CODE, RUN_STALE_MS } from '../../../shared/types';
import type { AgentAction } from '../../../shared/agent';
import type { SyncInterval } from '../../../shared/types';
import type {
  AgentDispatchRequest,
  AgentDispatchResult,
  AgentPlan,
  AgentsStatus,
  BacklogItem,
  GroomDispatchRequest,
  GroomFinishResult,
  GroomRefusal,
  ItemDispatchResult,
  LaunchSurface,
  OrchestratorRun,
  PauseResult,
  PermissionMode,
  ReviewConfig,
  StartOrchestrateRequest,
  StopResult
} from '../../../shared/types';

/**
 * agents.service.ts — the item and orchestrate launch: `POST /api/spawn` against a claude-agents-dashboard, through `launch()` and `spawn()` below.
 *
 * `agents/` is one of the server's four outbound-calling modules — `agents/`, `tracker/`, `jira/` and `gitlab/` (CLAUDE.md) — and everything `agents/`
 * calls is a claude-agents-dashboard, save the one read of another machine's backlog-manager below. This file is not its only caller. The others, by file:
 *
 *   - `dashboard-status.service.ts` — the health and configs reads (`GET /api/health`, `GET /api/configs`), see the next paragraph;
 *   - `dashboard-sessions.util.ts` — the dashboard's session rows;
 *   - `session-stop.util.ts` — stopping one session;
 *   - `dashboards/usage.service.ts` — a machine's usage meters;
 *   - `dashboards/remote-board.util.ts` — `GET <bmUrl>/api/projects` on another machine's backlog-manager (the `bmUrl` its dashboards entry names), the
 *     one call here whose far end is not a dashboard;
 *   - `jira-dispatch.service.ts` — `openDesktop`, a SECOND `POST /api/spawn` caller, for the desktop hand-over (`{ resume, surface: 'desktop' }`). Its status
 *     mapping differs from `launch()`'s on purpose: `launch()` passes a 4xx through and collapses every other status to 502, while `openDesktop` relays
 *     every status unchanged, because its button shows the dashboard's own sentence beside a Desktop label (its docstring gives the reasons).
 *
 * Multi-dashboard task 4 moved the first two reads, and the cache behind the second, into `dashboard-status.service.ts` so that one copy of them can
 * read any machine's dashboard; this class still makes every one of those calls for home, through that service.
 */

/** The spawn call forks a process on the other side; the health probe's 4s is
 *  the wrong budget for it, and a constant named for the health probe governing
 *  the launch would be a misnomer besides. */
const SPAWN_TIMEOUT_MS = 10_000;
/**
 * A prompt longer than this is not a prompt any more. This is a sanity bound on
 * a runaway paste, not a mirror of the peer's limit.
 *
 * The peer's limit is `PROMPT_CAP = 4000` in
 * ../claude-agents-dashboard/server/lib/spawn.ts — not its 64KB body cap — and
 * it does not truncate: over the cap it answers 400 with
 * "prompt must be at most 4000 characters". Deliberately NOT hardcoded here at
 * 4000: that number is not published on its `/api/health`, so copying it would
 * only relocate the staleness into this file, where a bump on their side turns
 * into a rejection on ours for a prompt they would have accepted. Their 400 is
 * already relayed verbatim (see `dispatch`), and it names the real number,
 * which is a better message than anything this constant could produce.
 */
const PROMPT_MAX = 8_000;

/**
 * The base of every prompt `orchestrate()` will ever send — never accepted
 * from the request body. What a caller can influence is exactly six things,
 * enumerated here and composed in `orchestrate()` and nowhere else:
 *
 *   1. **`ids`** — a list `resolveIds` has already proved name open bugs or
 *      tasks in the project being orchestrated (see that method for both
 *      checks and for why shape alone would not be enough).
 *   2. **` --merge-mode branch`** or **` --merge-mode pr`** — appended when
 *      `resolveMergeMode` (Task 4) resolved the request's `mergeMode` to
 *      `'branch'` or `'pr'`; `pr` only ever survives that method for a
 *      tracker project.
 *   3. **` --question-mode decide`** — appended when `resolveQuestionMode`
 *      (task-19) resolved `questionMode` to `'decide'`.
 *   4. **` --fix-loops <n>`** — appended when `resolveFixLoopLimit` resolved
 *      `fixLoopLimit` to anything other than the default of 2.
 *   5. **` --base <ref>`** — appended when `resolveBase` (task-44) resolved
 *      `base` to anything other than `'main'`.
 *   6. **the `--review-*` flags** — appended last, after `--base`, when the
 *      request carried a `review` that `parseReviewConfig` accepted; they are
 *      `reviewFlags` of the VALIDATED config, never the caller's text.
 *
 * Each is appended only off its own guard and each default appends nothing,
 * so a request written before any of these fields existed composes the
 * byte-identical prompt it always did. All six are things `orchestrate.mjs`
 * takes and SKILL.md documents on the trigger, so composing them here is
 * speaking the skill's own invocation surface rather than inventing a
 * channel.
 *
 * **They are not all the same kind of safe, and the difference is worth
 * stating rather than averaging over.** Members 2 and 3 are the tightest: the
 * text each can append is one of a few compile-time constants (`branch` or
 * `pr` for the merge mode, `decide` for the question mode) selected
 * by a guard, so no caller-supplied character reaches the prompt through
 * either channel at all. The fix-loop limit (4) is as tight by another road: it
 * is no literal, but a number the server checked against 1 to 6 and printed
 * itself, so again no character of the caller's is in it. An id (1) is looser — caller text that passed a
 * shape check and was then proved against a closed vocabulary, this project's
 * own open items. A base (5) is looser still in form and is the reason this
 * comment can no longer say "no caller text reaches the prompt": it appends
 * the caller's own string. What makes it acceptable is that it, too, is
 * proved against a closed vocabulary before composition — the branches that
 * exist in this one project — plus a ref-name check that runs first precisely
 * so the value cannot be read as an option. An earlier version of this
 * comment claimed every appended flag was a compile-time literal; that was
 * true of two of the three flags and is now true of two of five, and a
 * comment that lists some of the influences is worse than one that lists
 * none. The review flags (6) sit with 2, 3 and 4, not with 5: every token is
 * either a fixed flag name or a member `parseReviewConfig` checked against a
 * closed list (model, effort, mode) or an integer range (`smallMaxLines`, `maxGroups`), so
 * a caller picks among values but never supplies a character.
 *
 * `dispatch`'s prompt varies by design: the action the item needs (groom vs.
 * execute) is derived from the item file, but WHAT to say about it is a
 * client-editable default the launch sheet composes (composePrompt,
 * prompt.util.ts) and the reader may reword before sending. Orchestrate has
 * no per-request PROSE to make room for: it always means "hand this project's
 * whole groomed queue to the backlog-orchestrate skill and let
 * orchestrate.mjs run it". A `prompt` field, were it honoured, would still be
 * the one way an attacker-controlled request could make an unattended,
 * headless session do anything at all (see origin.guard.ts's own reasoning
 * for why that is exactly the threat these POST routes exist to prevent). A
 * `prompt` in the body is therefore dropped the same way dispatch drops any
 * field outside AgentDispatchRequest: by never being read. The asymmetry that
 * makes all six members above acceptable where a `prompt` would not be is
 * the same one in every case: a prompt is free text and there is no check
 * that could make it safe, while each of these is checked against something
 * the server can enumerate for itself.
 *
 * The leading slash is deliberate and differs from prompt.util.ts's own
 * choice for groom/execute (natural language, not a slash command — see that
 * file's comment on why). backlog-orchestrate's own SKILL.md declares
 * `trigger: /backlog-orchestrate` as its literal invocation phrase, so this
 * constant is that skill's documented trigger, verbatim.
 */
const ORCHESTRATE_PROMPT = '/backlog-orchestrate';

/**
 * The base of every prompt `resume()` will ever send — and, unlike
 * `ORCHESTRATE_PROMPT` just above, the WHOLE of it: `POST /api/agents/resume`
 * has no `ids`, no `mergeMode`, not even a `prompt` field for a caller to
 * occupy in the request body (see `AgentsController.resume` — the body is
 * rebuilt down to one field, `project`, and nothing else is ever read off
 * it). There is therefore nothing here for a caller to influence at all,
 * which is a NARROWER surface than orchestrate's already-narrow one:
 * orchestrate at least has to validate two fields before composing a string
 * from them, resume has nothing to validate because nothing rides along.
 * `orchestrate.mjs`'s SKILL.md documents `--resume` as a flag its own
 * trigger accepts for recovering an interrupted run (see
 * skills/backlog-orchestrate/references/recovery.md), so this constant is
 * that flag appended to the same literal trigger `ORCHESTRATE_PROMPT` holds
 * — not a second, independent string this file invented.
 */
const RESUME_PROMPT = '/backlog-orchestrate --resume';

/**
 * `POST /api/agents/stop`'s whole spawn (bug-39) — `RESUME_PROMPT`'s exact
 * sibling, and a documented flag of this skill's own trigger (SKILL.md's
 * invocation line: `--resume` takes over an interrupted run, `--abort` ends
 * one), never a string this file invented. Nothing a caller sends reaches
 * it: the request body is rebuilt down to `project` and `cancel`, exactly as
 * resume's is.
 *
 * **The spawn is unconditional, not "only for a stale run", and that is the
 * force stop itself.** If the real driver is still alive, the abort session's
 * `takeOverRun` write evicts it: the driver's very next command hits
 * `assertDriver`, exits `7`, and stops immediately writing nothing more.
 * That is the lease working exactly as designed rather than being worked
 * around — which is why this route needs no pid for the driver and no kill
 * channel to one.
 */
const STOP_PROMPT = '/backlog-orchestrate --abort';

/**
 * The sentences the dashboard refuses a launch with because of the `account` it named (its `server/lib/launch-account.ts`, all 409). A closed list and not "any
 * 409 on a body that carried an account": the dashboard's other 409s are about the host, and an account's name in front of one would blame the wrong thing. A
 * sentence it adds later is relayed without a name, which is still true.
 */
const ACCOUNT_REFUSALS = new Set([
  'unknown account',
  'account is not signed in',
  'account folder holds another account',
  'account does not share its sessions',
  'launches cannot be recorded'
]);

/**
 * Body of `POST /api/agents/orchestrate`, already reduced to exactly the fields that survive the controller's field-by-field rebuild — see
 * AgentsController.orchestrate(). The WIDENED twin of the client's `StartOrchestrateRequest` (shared/types.ts, where every field is documented): the same
 * keys, with the six a body this service cannot trust could hold anything in widened to what it actually might hold. Every other field — `project`,
 * `model`, `effort`, `base`, `machine` — is the shared field itself, so the two cannot drift apart on a field neither side narrows; and
 * `OrchestrateRequestKeysMatch` below fails the typecheck the moment the key sets differ, in either direction.
 */
export interface AgentOrchestrateRequest extends Omit<StartOrchestrateRequest, OrchestrateWidenedKey> {
  /** `string`, not `PermissionMode`: arrives straight off a request body this service cannot trust, and `clampMode` is where it becomes the union. */
  permissionMode?: string;
  /**
   * `string | undefined`, not `MergeMode | undefined`: this arrives straight off a request body this service cannot trust, the same reason `ids` below is
   * `unknown` rather than `string[]`. `resolveMergeMode` is the only place this field is read and the only place it is allowed to become a `MergeMode` — see
   * that method for the validation rule, which deliberately differs from every neighbouring field.
   */
  mergeMode?: string;
  /**
   * `string | undefined` for exactly the reason `mergeMode` above is. `resolveQuestionMode` is the only place it is read and the only place it is allowed to
   * become a `QuestionMode` — and, like its neighbour and unlike `model`/`effort`, an unrecognised value there is a 400 rather than a drop.
   */
  questionMode?: string;
  /**
   * `unknown` rather than `number`: a JSON body can hold anything here, and `resolveFixLoopLimit` is the one place this is read and the one place it becomes a
   * number. Present but not a whole number on the scale is a 400, like its two neighbours above.
   */
  fixLoopLimit?: unknown;
  /**
   * `unknown` rather than `string[]`: this arrives straight off a request body, and the narrowing is the point — see `resolveIds`, which is the only place
   * this value is read and the only place it is allowed to become a string. An explicitly EMPTY array is not the same as an absent one and is refused rather
   * than folded into "everything"; that is the same distinction `parseIdsArg` keeps in orchestrate.mjs, for the same reason, one layer down.
   */
  ids?: unknown;
  /**
   * `unknown` rather than `ReviewConfig`, for the reason `ids` is: it arrives straight off a request body, and `parseReviewOverride` — `parseReviewConfig`
   * behind a 400 — is the only place it becomes a `ReviewConfig`. Present but invalid (`null` included) is a 400 naming the member, never a drop.
   */
  review?: unknown;
}

/** The six fields `AgentOrchestrateRequest` widens. Everything else it takes from `StartOrchestrateRequest` as is. */
type OrchestrateWidenedKey = 'permissionMode' | 'mergeMode' | 'questionMode' | 'fixLoopLimit' | 'ids' | 'review';

/**
 * Compile-time only, and required rather than optional: `Omit` alone does not couple the two key sets, because omitting a key the shared type no longer has
 * is silent — rename `mergeMode` in shared/types.ts and the widened `mergeMode` here would live on as a field no client sends. So both directions are checked:
 * a key `AgentOrchestrateRequest` has that `StartOrchestrateRequest` lacks, and the reverse. Either one makes `SameKeys` `false`, and `Assert<false>` fails
 * `pnpm run typecheck`. A type alias emits no JavaScript, so a running orchestrator sees an identical build.
 */
type SameKeys<A, B> = [Exclude<keyof A, keyof B>, Exclude<keyof B, keyof A>] extends [never, never] ? true : false;
type Assert<T extends true> = T;
export type OrchestrateRequestKeysMatch = Assert<SameKeys<AgentOrchestrateRequest, StartOrchestrateRequest>>;

/**
 * A launch body's `review`, validated: absent is `undefined` (append nothing), anything `parseReviewConfig` accepts is its normalised config, and anything
 * else — `null`, a partial object, a model off the list — is a 400 naming the first bad member, never a drop. Refused rather than dropped for the reason
 * `mergeMode` is: a run reviewed by the saved reviewer while the person picked another is worse than being told the pick was malformed. Shared by dispatch
 * and orchestrate so the two routes cannot word the refusal differently.
 */
function parseReviewOverride(raw: unknown): ReviewConfig | undefined {
  if (raw === undefined) return undefined;
  const parsed = parseReviewConfig(raw);
  if (!parsed.ok) throw new HttpException({ error: `review: ${parsed.member} is not a valid reviewer setting` }, 400);
  return parsed.config;
}

/** `spawnInProject`'s options — every one-session launch's. `launchInProject` adds the `surface` item dispatch and the Jira Run send. */
interface LaunchOpts {
  prompt: string;
  name: string;
  permissionMode: string;
  maxPermission: PermissionMode | null;
  model?: unknown;
  effort?: unknown;
  remoteControl: boolean;
  /**
   * The dashboard's Close when done (`SpawnRequest.oneShot`): the child ends with its last turn instead of holding in the Stop hook's reply window. Put on
   * the body only when true, so every launch that does not ask is byte-identical to one from before the field existed — and an older dashboard that does not
   * know the key never sees it. Two launches set it, each derived on the server and never read from the request: the Jira reply draft (`JiraDispatchService`)
   * and a groom group (`launchGroom`), whose session has nobody to answer it. A group's finishing session does not: its person is there.
   */
  oneShot?: boolean;
  machine?: Machine;
  remotePath?: string;
}

/**
 * One remote orchestrate between its locks and its spawn's answer. `scope` is the project's repo (`orchestrateScope`), so every registered checkout of it is
 * one drain (#1028). `machine` is the name the launch resolved and `since` the `renameMark` it took first, so the lock check can ask what that machine is
 * called now (#1027). Never made for a `home: true` machine: Home and each local entry reserve the project itself (`StartingRunsService.reserve`), since they
 * are one checkout and one `orchestrate.mjs init`.
 */
interface RemoteOrchestrateSpawning {
  scope: string;
  machine: string;
  since: number;
}

/** The 409 of a run somebody asked to end, said by `resume()` and again by `spawnResume` right before the spawn goes out. */
function stoppedRun(runId: string): HttpException {
  return new HttpException(
    { error: `run ${runId} has a stop request on file — nothing resumes a stopped run. Let it end, and start a new run for the work that is left.` },
    409
  );
}

const count = (n: number): string => `${n} ${n === 1 ? 'item' : 'items'}`;

/** The 409 of a group that was not started, with every item that kept it from starting. */
const refusedGroup = (refused: GroomRefusal[], of: number): HttpException =>
  new HttpException({ error: `${refused.length} of ${count(of)} cannot be groomed, so nothing was started`, refused }, 409);

/** `itemSpawning`'s key: the project path and the item's id within it. */
function itemSpawningKey(item: BacklogItem): string {
  return `${item.projectPath}\u0000${item.id}`;
}

/**
 * One item's launch, from the last awaiting check of `dispatch()` to its spawn's answer. `keptAt` is `null` while that spawn is in flight; a home spawn whose
 * outcome is unknown sets it, and the entry then stands for `RUN_STALE_MS` or until the item shows that the session arrived (`launchLanded`).
 */
interface ItemSpawning {
  /** What the launch was for. An item whose next step is no longer this one has been worked since. */
  action: AgentAction;
  /** The newest claim comment the item carried when the launch began, as far as the cache knew. */
  floor: number;
  /** When the launch began: epoch ms, floored to the second, since a claim's own stamp may carry no more than that. */
  takenAt: number;
  keptAt: number | null;
}

/**
 * A launch that has to have started a headless session. Every launch but an item dispatch or a Jira Run sends no `surface`, and the dashboard answers such a
 * body with an id, so a desktop answer here is a dashboard breaking its contract: a 2xx that names no session, and so the same unknown outcome a missing id is.
 */
function headless(result: ItemDispatchResult): AgentDispatchResult {
  if (result.surface === 'desktop') throw new SpawnOutcomeUnknown('spawn returned no session id');
  return result;
}

@Injectable()
export class AgentsService {
  /**
   * The queue sweep's budget (`UNQUEUE_BUDGET_MS`). Mutable so a suite can shrink it to tens of milliseconds — the same seam `GithubSource.settleMs` is —
   * because a case about the budget running out would otherwise wait out five real seconds, or fake a clock the HTTP stack under supertest also runs on.
   */
  unqueueBudgetMs = UNQUEUE_BUDGET_MS;

  /**
   * REMOTE orchestrates between their locks and their spawn's answer (#719), matched on (machine, repo), the key
   * `remoteStarting.projectBlock` uses, so each remote's reservations are as independent as their starting records. Home's half, which every local entry
   * shares (they all run on this machine, so one reservation each would let clicks on two cards start two runs of one project), lives in
   * `StartingRunsService` (#877), beside the starting entries it hands over to, because `POST /api/trackers/sync` has to read it and `orchestrator/` cannot
   * import this module. Memory only, like `starting`: a restart mid-spawn loses nothing worth keeping, since the request that
   * held it dies with the process. See `orchestrate()` for why the add and the check never straddle an `await`.
   */
  private readonly remoteOrchestrateSpawning = new Set<RemoteOrchestrateSpawning>();

  /**
   * Item launches between `dispatch()`'s last awaiting check and their spawn's answer, keyed by `itemSpawningKey` (#877). Every check above the spawn reads a
   * record somebody else writes — a claim, a run, a remote's starting entry — and none of them exists until the spawned session is up, so two clicks that both
   * cleared the ladder used to start two sessions on one item. Memory only, for the reason above. See `ItemSpawning` for when an entry outlives its request.
   */
  private readonly itemSpawning = new Map<string, ItemSpawning>();

  /**
   * FILES projects with a groom group between its last awaiting check and its spawn's answer. Such a project takes one group at a time (its items sit in one
   * working tree), and two groups on different items share no entry of `itemSpawning` that would tell them apart.
   */
  private readonly groomSpawning = new Set<string>();

  constructor(
    private readonly orchestrator: OrchestratorService,
    /**
     * bug-19 — the resume lock's home, and the reason this is
     * `WatchdogStateService` rather than `WatchdogService`: the sweeper
     * injects THIS service to call `resume()`, so injecting it back would be
     * the cycle Nest cannot construct (the same one `arm()` and
     * `noteBoardResume` live in the controller to avoid). The state holder
     * has no such edge — it is a plain in-memory record, provided and
     * exported by `OrchestratorModule`, which `AgentsModule` already imports.
     */
    private readonly watchdogState: WatchdogStateService,
    /**
     * task-46 — the dispatch lift. `findItem` used to be a private copy of the
     * files adapter's allowlist-and-scan living in this file, which is why
     * `plan` and `dispatch` could only ever see an item on disk. It is now a
     * one-line delegate to `ItemsService.find`, which dispatches on the ref's
     * shape over the same adapters `/api/items` reads through — so a URN
     * resolves to exactly the `BacklogItem` the board drew its button from.
     *
     * The edge runs agents → items and never back: `ItemsModule` knows nothing
     * about dispatch, so there is no cycle for Nest to refuse.
     */
    private readonly items: ItemsService,
    /**
     * #388 — "is this orchestrate request legal": the `ids`, base, merge-mode and question-mode resolvers `spawnOrchestrate` runs in its refusal order,
     * and the two reads behind the Orchestrate sheet (`branches`, `mergeCheck`), which the controller calls directly. They need only the registry and
     * the item adapters, which is why `RegistryService` is no longer injected here. Injects nothing from this module, so no cycle.
     */
    private readonly orchestrateArgs: OrchestrateArgsService,
    /** #225 — written by `dispatch` alone; see `DispatchRecordsService` for why it lives in `ItemsModule`. */
    private readonly dispatches: DispatchRecordsService,
    /**
     * #17 — for `syncOffBlock` alone: dispatch, orchestrate and resume refuse a project whose repo's sync is `off`, because every one of them starts a
     * session that writes through the item routes, and those refuse too. `TrackerModule` imports only `RegistryModule`, so the edge opens no cycle.
     */
    private readonly poller: TrackerPollerService,
    /**
     * Multi-dashboard task 4 — the health probe and the path→dirName map, moved out of this class so the offers can read ANY machine's dashboard through
     * the same code without injecting this service (task 5 makes this service inject the offers, and the reverse edge would be a cycle Nest cannot
     * construct). Every call here still goes through it with home's config, so home's reads, budgets and cache behave exactly as before the move.
     */
    private readonly dashboardStatus: DashboardStatusService,
    /**
     * Multi-dashboard task 5 — which machines a launch may go to (`machine(id)`), whether the picked one is offered for the project right now, and the
     * project's path on it. Neither service injects this one (both read dashboards through `DashboardStatusService`), so the edge opens no cycle.
     */
    private readonly dashboards: DashboardsService,
    private readonly offers: OffersService,
    /**
     * "Starting on <machine>" between a remote launch and its first claim — provided and exported by `OrchestratorModule`, which this module already
     * imports, so the runs controller there lists the same singleton this marks.
     */
    private readonly remoteStarting: RemoteStartingService,
    /**
     * Multi-dashboard task 6 — the remote runs the tracker cache derives, for the one refusal no other record can give: a drain of this repo already
     * live on the machine a remote orchestrate is aimed at. `OrchestratorService.runs()` answers `remote: []` by design (remote runs ride beside `runs`,
     * never in it), so this reads the derivation itself. Exported by `OrchestratorModule`; it injects nothing from this module, so no cycle.
     */
    private readonly remoteRuns: RemoteRunsService,
    /** The dashboard's account list, for one thing: the name of the account a refused launch was on when it is not the picked one (`accountName`). */
    private readonly homeAccounts: HomeAccountsService,
    /**
     * Home's orchestrate reservation alone (`reserve`, `unreserve`, `isReserved`), read by the orchestrate locks and by an item dispatch (`homeRunBlock`). The
     * starting ENTRY is the controller's to mark, never this service's.
     */
    private readonly starting: StartingRunsService,
    /** The groom groups this server started: `launchGroom` adds one, and every item launch asks whether a live one still has its item queued. */
    private readonly groomGroups: GroomGroupsStore,
    /** Asked before a launch reads the store, so that a group whose session is over refuses nothing. */
    private readonly groomProgress: GroomProgressService
  ) {}

  /**
   * The Claude account picked for Home's launches (Settings › Edit Home), `null` when they run on the dashboard's own default. Every home launch asks here, or
   * reads the `Machine` it already resolved. An unavailable store is its 503: a launch that cannot learn the pick would spend whatever the default is. Two
   * callers pass `homeAloneWhileDown` and then get no account: a stopped run's abort launch, which has to work with the database down, and `accountName`, which
   * only words a refusal.
   */
  private async pickedAccount(opts: { homeAloneWhileDown?: boolean } = {}): Promise<{ id: string; name: string | null } | null> {
    const home = await this.dashboards.machine(undefined, process.env, opts);
    return home === null || home.accountId === null ? null : { id: home.accountId, name: home.account };
  }

  /**
   * What to call an account in a refusal: the stored name when it is the picked one, else the dashboard's own list, else `null`. Read only once a launch HAS been
   * refused, so it degrades instead of throwing — a second failure here must not hide the sentence the first one gave.
   */
  private async accountName(id: string): Promise<string | null> {
    const picked = await this.pickedAccount({ homeAloneWhileDown: true });
    if (picked?.id === id && picked.name !== null) return picked.name;
    const list = await this.homeAccounts.read();
    return list.kind === 'ok' ? (list.entries.find((e) => e.id === id)?.name ?? null) : null;
  }

  /** Home's dashboard, as Settings and every launch gate read it. The body is `DashboardStatusService.statusOf`, which can read any machine's. */
  async status(): Promise<AgentsStatus> {
    return this.dashboardStatus.statusOf(readAgentsConfig());
  }


  /**
   * Everything the launch sheet needs. `blocked` is filled rather than thrown
   * because the item IS dispatchable — the environment is what is not, and a
   * sheet that can explain that is more use than a failed request. The two
   * genuine 4xx cases (no such item, no next step) are the ones where there is
   * nothing to show a sheet about.
   */
  async plan(itemPath: string): Promise<AgentPlan> {
    const item = await this.findItem(itemPath);
    if (item === null) throw new HttpException({ error: 'not found' }, 404);
    const action = deriveAction(item);
    if (action === null) {
      throw new HttpException({ error: 'nothing to dispatch for this item' }, 404);
    }

    const status = await this.status();
    await this.groomProgress.refreshOpen(item.projectPath);
    // One read, both halves. `OrchestratorService.runs()` has always returned
    // `{ runs, starting }` from a single call, and destructuring it here
    // rather than reaching for `.runs` inline is the whole of the server-side
    // change bug-21 needed: no new wiring, no new injection, no second read.
    const { runs, starting } = this.orchestrator.runs();
    // A card that cannot learn whether sync is off must not offer a launch the dispatch route would refuse — and must not turn the whole sheet into an error
    // either: the item is blocked with the outage's own words, per item, and the sheet still opens.
    let syncOff: string | null;
    try {
      syncOff = await this.poller.syncOffBlock(item.projectPath);
    } catch (err) {
      if (!(err instanceof DatabaseUnavailableError)) throw err;
      syncOff = 'database unavailable';
    }
    const executeHeld = await executeHeldBlock(item, action);
    const queuedElsewhere = await this.queuedElsewhere(item);
    return {
      action,
      prompt: composePrompt(item, action),
      project: item.project,
      allowedModes: modesUpTo(status.spawnMaxPermission),
      // auto, not the ceiling: a dispatched session runs unattended, and often
      // with nobody at the terminal the permission prompt would appear on. A
      // lower rung does not stop there: a refused call returns `is_error`, the
      // session works around it and still exits 0 with `subtype: "success"`
      // (measured on CLI 2.1.250), and only `permission_denials` in the
      // transcript records it. `bypassPermissions`, the rung
      // above, is still refused as a default: asking for the most a host allows
      // is how a convenience becomes an incident. The select is right there if
      // more is wanted, and the ceiling clamps this down on hosts that cap
      // lower, so a stricter dashboard is never widened from here.
      defaultMode: clampMode('auto', status.spawnMaxPermission),
      // Two blocks, one field, in the order the reader has to fix them: the
      // dashboard ladder first (nothing about a run matters if dispatch is off
      // or the project is invisible), then the run claim. `runClaimBlock` does
      // its own project/id/freshness matching against the run payload — see
      // its doc comment for why that lookup lives in one place rather than
      // being re-derived on each side.
      //
      // bug-21: BOTH halves of the one `runs()` call, not `.runs` alone. A
      // run is invisible to the run file for the 1–5 minutes before `init`
      // writes it, and this is the field the launch sheet renders its refusal
      // from — a sheet that offers a launch button for an item the dispatch
      // route below is about to 409 is the half-fixed state.
      // #17: a project whose sync is off is the third, after the run claim — the sheet must not offer what `dispatch` below would refuse.
      // The per-item ladder sits between the dashboard ladder and the run claim, the client's order: `itemLadderBlock` holds its rungs' order and the reason
      // for it, and `dispatch` below refuses with the same sentences. The execute-held rung's read is the `await` above this return, per request and never
      // mapped onto the item.
      blocked:
        dispatchBlock(item, status) ??
        itemLadderBlock(item, executeHeld) ??
        runClaimBlock(item, runs, starting) ??
        syncOff ??
        groomQueuedReason(this.groomGroups.live(), item) ??
        queuedElsewhere ??
        undefined,
      // Home's dashboard alone is asked (`status()`), and only an execute or a groom may open in the desktop app — a capture, like every launch that is not
      // an item dispatch, stays headless. Absent unless that dashboard says `desktopAvailable`, so a dashboard from before desktop launches draws no control.
      ...((action === 'execute' || action === 'groom') && status.desktopAvailable === true
        ? { launchSurface: status.launchSurfaceDefault ?? 'dashboard' }
        : {})
    };
  }

  /**
   * Start the session. Every check that matters re-runs here, because `plan`
   * ran against a different request and the sheet has been open for however
   * long the reader took: the item may have been groomed, archived, or
   * rewritten in between, and the answer must come from the file as it is now.
   */
  async dispatch(req: AgentDispatchRequest): Promise<ItemDispatchResult> {
    const prompt = typeof req.prompt === 'string' ? req.prompt.trim() : '';
    if (prompt === '') throw new HttpException({ error: 'prompt is required' }, 400);
    if (prompt.length > PROMPT_MAX) {
      throw new HttpException({ error: 'prompt is too long' }, 400);
    }

    // Multi-dashboard task 5 — the machine, resolved ahead of every other rule because the finish below depends on it. Absent (the client omits it for home)
    // and `home` in any case are this machine, which is the whole of the home-only promise: such a body walks exactly the path it walked before, gate for
    // gate, to a byte-identical spawn. Anything that names no machine is a 400 — `resolveMachine`, shared with orchestrate, says why.
    // `since` goes with it: this call waits on a spawn before it records the machine's name, and a rename in between must not leave the old one (#1027).
    const since = this.remoteStarting.renameMark();
    const m = await this.resolveMachine(req.machine);

    // Work sent to a remote machine always comes back as a PR (spec, Goals): a remote execute's finish IS `pr`, whatever the body says — and a body that
    // names another finish is refused rather than overridden, because the sheet locks the picker to PR for a remote, so a body that disagrees came from
    // somewhere that would be surprised by a push. A remote GROOM is the opposite case and is refused by rule 3 below: it has no finish at all (it stays
    // an in-place groom on the remote, whose claim and plan the board already follows), so a body naming one came from a sheet that does not know that.
    if (!m.home && req.action === 'execute' && req.finish !== undefined && req.finish !== 'pr') {
      throw new HttpException({ error: `finish must be pr on ${m.label}` }, 400);
    }

    // The finish — the sheet's picker for an execute OR a groom, validated here and appended as `finishClause` below. `req.finish`, `req.base`,
    // `req.autoMerge` and `req.fix` are typed, but the controller forwards them unvalidated (as `model` is, and `pickFrom` checks that), so every rule below
    // runs on what the wire actually carried. A body from before these fields sends none of them and is `in-place`: no 400, which is what keeps an open tab
    // working across the deploy.
    //
    // All the SHAPE rules run before the item lookup — they need only the body — and the one that needs git (the base proof) runs after every 409, so a
    // reader told "this item's next step is groom" is not first told their branch is wrong.
    //   1. a finish outside the vocabulary; 2. a finish on anything but an execute or a groom; 3. a finish on a groom sent to another machine;
    //   4. `autoMerge`, `fix` or `lowRiskAutoMerge` that is not a boolean; then, on the DERIVED finish, 5. a base without `pr` and `pr` without a base;
    //   6. `autoMerge: true` or `fix: true` beside a finish other than `pr` (a `false` is an untouched toggle and is accepted anywhere); 7. `fix: true`
    //   without `autoMerge: true`; 7c. `lowRiskAutoMerge: true` on anything but an execute, then beside a finish other than `pr` (the action rule first, so a
    //   groom hears "only to execute" rather than a finish rule it could not satisfy either; `false` is accepted anywhere, as the other toggles are).
    if (req.finish !== undefined && !isExecuteFinish(req.finish)) {
      throw new HttpException({ error: 'finish must be in-place or pr' }, 400);
    }
    if (req.finish !== undefined && req.action !== 'execute' && req.action !== 'groom') {
      throw new HttpException({ error: 'finish applies only to execute or groom' }, 400);
    }
    if (!m.home && req.action === 'groom' && req.finish !== undefined) {
      throw new HttpException({ error: `a groom on ${m.label} has no finish` }, 400);
    }
    if (req.autoMerge !== undefined && typeof req.autoMerge !== 'boolean') {
      throw new HttpException({ error: 'autoMerge must be a boolean' }, 400);
    }
    if (req.fix !== undefined && typeof req.fix !== 'boolean') {
      throw new HttpException({ error: 'fix must be a boolean' }, 400);
    }
    if (req.lowRiskAutoMerge !== undefined && typeof req.lowRiskAutoMerge !== 'boolean') {
      throw new HttpException({ error: 'lowRiskAutoMerge must be a boolean' }, 400);
    }
    // The base rules run on the DERIVED finish, so a remote execute with no `finish` is held to `pr`'s own rule — a base is required — rather than to a
    // second copy of it.
    const finish = !m.home && req.action === 'execute' ? 'pr' : (req.finish ?? 'in-place');
    if (req.base !== undefined && finish !== 'pr') {
      throw new HttpException({ error: 'base applies only to finish pr' }, 400);
    }
    if (finish === 'pr' && req.base === undefined) {
      throw new HttpException({ error: 'base is required with finish pr' }, 400);
    }
    // Rule 6 comes before rule 7 on purpose: a lone `fix: true` with no finish derives `in-place`, and the reader should hear "this applies only to a PR"
    // before "fix needs auto-merge" — the second would send them to tick a box that a PR finish would then have to be chosen for anyway.
    if ((req.autoMerge === true || req.fix === true) && finish !== 'pr') {
      throw new HttpException({ error: 'autoMerge and fix apply only to finish pr' }, 400);
    }
    if (req.fix === true && req.autoMerge !== true) {
      throw new HttpException({ error: 'fix requires autoMerge' }, 400);
    }
    //   7c. `lowRiskAutoMerge: true` — an execute-only opt-in (a groom has no low-risk path), and only under a PR finish, where there is a PR to arm. Checked
    //      beside `autoMerge`/`fix`, not against them: with `autoMerge: true` the explicit flag wins in `finishClause`, so the pair is accepted.
    if (req.lowRiskAutoMerge === true && req.action !== 'execute') {
      throw new HttpException({ error: 'lowRiskAutoMerge applies only to execute' }, 400);
    }
    if (req.lowRiskAutoMerge === true && finish !== 'pr') {
      throw new HttpException({ error: 'lowRiskAutoMerge applies only to finish pr' }, 400);
    }
    //   7a. A `review` (the sheet's Reviewer picker) on anything but an execute whose DERIVED finish is `pr` — a remote execute derives `pr` without sending
    //      `finish`, so it qualifies. Only that path runs `backlog-reviewer` and reads the flags: an in-place execute has no review step the skill's flags
    //      reach, and a groom has no reviewer at all (`finishClause`'s "reviews" is execute-only for the same reason). Then 7b, the config itself, through
    //      `parseReviewConfig` — after 7a, so a groom carrying a malformed config hears that it carries one at all, not which member is wrong.
    if (req.review !== undefined && (req.action !== 'execute' || finish !== 'pr')) {
      throw new HttpException({ error: 'the reviewer override applies only to an execute that finishes with a PR' }, 400);
    }
    const review = parseReviewOverride(req.review);
    // The surface — the sheet's Dashboard | Desktop control, drawn only from `AgentPlan.launchSurface`. Shape rules, so they run here with the others. Refused
    // rather than dropped, the dashboard's own reasoning for its `bad surface`: a headless launch the person believed was opening in the desktop app is
    // worse than a 400. Desktop is an item launch on THIS machine only: `desktopAvailable` describes the Mac that answered, and a remote dashboard from
    // before desktop launches would ignore the field and start a headless session while the sheet said Desktop.
    if (req.surface !== undefined && req.surface !== 'dashboard' && req.surface !== 'desktop') {
      throw new HttpException({ error: 'surface must be dashboard or desktop' }, 400);
    }
    if (req.surface === 'desktop' && req.action !== 'execute' && req.action !== 'groom') {
      throw new HttpException({ error: 'only an execute or a groom can open in the desktop app' }, 400);
    }
    if (req.surface === 'desktop' && !m.home) {
      throw new HttpException({ error: `the desktop app opens only on this machine, not on ${m.label}` }, 400);
    }
    //   8. An execute or groom body carrying a `--finish`, `--base`, `--auto-merge`, `--fix` or `--low-risk-auto-merge` token. The pickers
    //      and checkboxes are the only channel for any of them: the clause appended below is built from validated values alone, so a typed
    //      `--finish pr` under an In place pick would reach the skill beside `COMMIT_RULE` (which carries no token) and push, a typed
    //      `--base develop` beside the clause's own `--base main` would leave the session
    //      two bases, and a typed `--auto-merge` under a plain PR pick would arm a merge nobody chose. The skill reads the token as the signal wherever it
    //      appears in the trigger, and the board's own clause spells it inside backticks, so a body that quotes, backticks or parenthesises the token
    //      (`--finish pr`, "--finish pr", (--base x)) steers the session as surely as a bare one. The pattern therefore asks only that no word character or
    //      hyphen sits on either side of the token — `[\w-]` — rather than requiring whitespace: `--finished`, `--base-ref` and a `base64` blob are longer
    //      words and are left alone, while `--base=develop` (`=` is neither) is refused. A capture body is free text no flag parser reads, and is not
    //      refused.
    if ((req.action === 'execute' || req.action === 'groom') && FINISH_FLAG.test(prompt)) {
      throw new HttpException(
        {
          error:
            "the finish mode, base, auto-merge and fix are set by the sheet's pickers — remove --finish, --base, --auto-merge, --fix and --low-risk-auto-merge from the prompt"
        },
        400
      );
    }
    //   9. Rule 8's twin for the reviewer: an execute or groom body carrying a `--review-<letter>` token. The picker is the only channel — the clause carries
    //      `reviewFlags` of a validated config — and the skill reads a `--review-*` flag wherever it sits in the trigger, so a typed `--review-model opus`
    //      would override the pick (or the saved setting, with no pick at all). `REVIEW_FLAG` leaves `--reviewed` and `--preview-x` alone, and the title is
    //      defused by `defuseFinishFlags` so the board's own prompt never trips this. A capture body is not refused, as in rule 8.
    if ((req.action === 'execute' || req.action === 'groom') && REVIEW_FLAG.test(prompt)) {
      throw new HttpException({ error: "the reviewer is set by the sheet's Reviewer picker — remove --review- flags from the prompt" }, 400);
    }

    const item = await this.findItem(req.itemPath);
    if (item === null) throw new HttpException({ error: 'not found' }, 404);
    const action = deriveAction(item);
    if (action === null) {
      // 409, not plan()'s 404 for this same condition: plan is asked "is
      // there a plan to show" and there is none, while dispatch is asked to
      // act and the file's own state refuses. Deliberate asymmetry — do not
      // "align" these two without re-reading why they differ.
      throw new HttpException({ error: 'nothing to dispatch for this item' }, 409);
    }
    // The whole reason this call is proxied rather than relayed: the client
    // said what it wanted, the file says what is legal, and the file wins.
    // Asking to execute a bug whose Fix still reads "unknown" is refused here,
    // which is the groomed invariant enforced on the only side that can read
    // the file.
    if (req.action !== action) {
      throw new HttpException({ error: `this item's next step is ${action}, not ${req.action}` }, 409);
    }

    // A remote's two 400s (`remoteChoiceChecks`, shared with orchestrate), here because both need the item: its source and the machine's model/effort
    // lists. Home keeps its `pickFrom` drop untouched.
    if (!m.home) this.remoteChoiceChecks(m, item.source === 'github', item.projectPath, req.model, req.effort);

    // A remote is judged once, NOW (`remoteLaunchPath`, shared with orchestrate): an uncoded 409 when it is not offered, else the project's path on that
    // machine and the status it was judged from. That judgement already ran the gate (`projectDispatchGate`) against THAT machine's status and THAT
    // machine's path, so there is nothing left for `dispatchBlock` to ask of it — whose `item.projectPath` is this machine's path anyway, which a remote
    // dashboard's project list never holds. The status is kept for its ceiling, which clamps the spawn below, so a stricter remote is never widened by home's.
    const remote = m.home ? null : await this.remoteLaunchPath(item.projectPath, m);
    const status = remote === null ? await this.status() : remote.status;
    const blocked = remote === null ? dispatchBlock(item, status) : null;
    if (blocked !== null) {
      // 502 only when the feature is on and we genuinely failed to reach the
      // dashboard — the one case with an upstream to blame. BM_AGENTS off is
      // a local configuration state, not a gateway failure: nothing was ever
      // contacted, so there is no gateway to be bad. That case and "answered
      // and said no" both get 409 — a state the reader can go and change.
      throw new HttpException({ error: blocked }, status.enabled && !status.reachable ? 502 : 409);
    }
    // Right after the gate, from the same read: home's dashboard has stopped offering the desktop app since the sheet's plan was read (the app was removed,
    // or the dashboard rolled back). Uncoded 409, a state the reader changes by picking Dashboard — the dashboard's own 501 would say the same, later.
    if (req.surface === 'desktop' && status.desktopAvailable !== true) {
      throw new HttpException({ error: "the desktop app is not available on this machine's dashboard — launch on Dashboard instead" }, 409);
    }

    // Everything that can hold THIS item, asked again at click time (`itemLaunchBlock`, which holds the order and each rung's reason). Every one is an uncoded 409.
    await this.groomProgress.refreshOpen(item.projectPath);
    const held = await this.itemLaunchBlock(item, action);
    if (held !== null) throw new HttpException({ error: held }, 409);

    // Asked a second time, at the last point before this launch takes its own reservation: the reads above await, and an orchestrate that reserved the project
    // meanwhile would otherwise get an item of its queue launched beside it. No `await` from here to `reserveItem`.
    const claimedSince = this.homeRunBlock(item, action);
    if (claimedSince !== null) throw new HttpException({ error: claimedSince }, 409);

    // #877 — the item's own reservation, taken with no `await` between the check inside `reserveItem` and its `set`, so of two launches that both cleared
    // everything above exactly one spawns. Every machine and both surfaces, because the item is what must not be worked twice. A capture neither takes nor
    // reads it: it files a NEW item and works on nothing this one's launch could collide with.
    const reserved = action === 'capture' ? null : this.reserveItem(item, action);
    try {
      // Proved last of the checks, and always asked of git — `main` included (`proveBaseBranch`, which says why `resolveBase`'s `'main'` carve-out is wrong
      // here). `item.projectPath` is the registry's own path for the project, resolved from the item, never from the body — and it is THIS machine's clone
      // for a remote launch too (the plan's "Base proof" decision): the server never fetches, and the PR the remote opens targets the shared repo's branch.
      const base = finish === 'pr' ? await proveBaseBranch(req.base, item.projectPath) : '';

      const spawned = await this.launchInProject(item.projectPath, {
        // An execute's or groom's body is the sheet's text as sent and the clause follows it, built from `finish`, the proved `base` and the two validated
        // booleans alone — see composePrompt's note on why the clause is not in the editable body. A groom body from a tab that predates the move still ends
        // in `COMMIT_RULE`, so one trailing copy is stripped first: the in-place clause puts the same bytes back, and a PR finish does not end up with a
        // "do not push" the clause then contradicts. An execute is NOT stripped — its existing "doubled, harmless" case stays. Capture keeps its
        // `COMMIT_RULE` inside the text and goes out unchanged.
        prompt: appendFinishClause(prompt, action, finish, base, { autoMerge: req.autoMerge, fix: req.fix, lowRiskAutoMerge: req.lowRiskAutoMerge, review }),
        name: sessionName(item, action),
        permissionMode: req.permissionMode,
        maxPermission: status.spawnMaxPermission,
        model: req.model,
        effort: req.effort,
        remoteControl: req.remoteControl,
        machine: m,
        remotePath: remote?.path,
        surface: req.surface
      });
      // A desktop launch ends here. It has no session id — the app mints its own — so there is nothing to remember: abort and the holder claim key on the id
      // a dispatch record stores, and the session is the app's to stop. And it is home-only (above), so there is no remote starting entry to mark.
      if (spawned.surface === 'desktop') return spawned;
      // #225 — remembered, because this id is the one the spawned session claims its issue under (`claude -p --session-id`), and without it nothing on
      // the board can later tell "the board started the session holding this claim" from "somebody at a terminal did". Only after a spawn that came
      // back with an id: a refused spawn started nothing to remember.
      // `machine` is which dashboard holds the session — `home` for this machine's, a local entry included (its session runs on Home's dashboard, and a
      // record naming it would make Stop 409 "no longer configured" once the entry is deleted) — so Stop & release can be sent where the session actually
      // runs.
      const machine = m.home ? HOME_ID : this.remoteStarting.nameSince(m.id, since);
      this.dispatches.record(spawned.sessionId, { projectPath: item.projectPath, itemPath: item.path, action, machine, at: Date.now() });
      // Marked only after the spawn came back with an id, as `StartingRunsService` is: a refused spawn started nothing to wait for. Remote only — a home
      // session is this machine's, and its claim is visible to the gates above the moment it lands. Never for a capture (final-review I2): it files a NEW
      // item and never claims this one, so nothing could retire the entry but age, and the card would read "Starting on" for the full RUN_STALE_MS. The
      // floor is the newest claim already on the issue, so only a claim this launch's session writes retires the entry (see `RemoteStartingService`).
      if (!m.home && reserved !== null) {
        const floor = this.remoteRuns.claimFloor(item.projectPath, item.id);
        this.remoteStarting.markItem(item.projectPath, item.id, { id: machine, host: m.host }, floor, reserved.takenAt);
      }
      return spawned;
    } catch (e) {
      // A spawn that may have started a session keeps the item taken, in the record its machine's launches already use: a remote's starting entry, exactly as
      // on success, which the board draws; home's own reservation, which `reserveItem` lets go of. The floor is the one from before the spawn — a session that
      // did start can have claimed while this call was timing out, and that claim is what must be able to retire the entry.
      if (reserved !== null && spawnOutcomeUnknown(e)) {
        if (m.home) reserved.keptAt = Date.now();
        else {
          const target = { id: this.remoteStarting.nameSince(m.id, since), host: m.host };
          this.remoteStarting.markItem(item.projectPath, item.id, target, reserved.floor, reserved.takenAt);
        }
      }
      throw e;
    } finally {
      // After `markItem` on either path, so a remote launch is covered without a gap.
      if (reserved !== null && reserved.keptAt === null) this.itemSpawning.delete(itemSpawningKey(item));
    }
  }

  /**
   * Start one session that grooms all of `req.ids`. The rules are `dispatch()`'s, asked of every item: the request names items and never an action, an item
   * whose next step is not a groom refuses, and each refusal is the sentence a launch of that item alone would have given. One refused item refuses the group,
   * and all of them are named at once, so the person fixes the pick in one go rather than one press per item.
   */
  async launchGroom(req: GroomDispatchRequest): Promise<AgentDispatchResult> {
    const { sessionId, dropped } = await this.startGroom(req, 'group');
    // Not reached: a group either starts whole or throws. It is the type that allows it, and a launch that started nothing must never answer as one that did.
    if (sessionId === null) throw refusedGroup(dropped, req.ids.length);
    return { sessionId };
  }

  /**
   * Start the session that finishes what a group left. An item that cannot be groomed any more is dropped with its reason instead of refusing the rest: nobody
   * picked these one by one, so there is no pick to fix. With every item dropped nothing starts, and that is an answer, not an error.
   */
  async finishGroom(req: GroomDispatchRequest): Promise<GroomFinishResult> {
    return this.startGroom(req, 'finish');
  }

  /**
   * Both launches. `kind` is the caller's, never the body's. A `group` is one-shot and nobody answers it; a `finish` is the session a person opened to answer
   * the questions a group left, so it stays open and always has remote control.
   */
  private async startGroom(req: GroomDispatchRequest, kind: GroomGroupKind): Promise<GroomFinishResult> {
    const { project, ids } = req;
    const m = await this.resolveMachine(req.machine);

    const source = this.items.sourceOf(project);
    if (source === null) throw new HttpException({ error: `${project} is not a registered project` }, 400);
    // Before any check of an item: a group whose session is over must not refuse one.
    await this.groomProgress.refreshOpen(project);
    const known = new Map((await this.items.index()).items.filter((i) => i.projectPath === project).map((i) => [i.id, i]));
    const dropped: GroomRefusal[] = [];
    /** The items without a reason. The others refuse a group, and are dropped from a finish. */
    const keep = (from: BacklogItem[], reasons: (string | null)[]): BacklogItem[] => {
      const refused = from.flatMap(({ id }, i) => (reasons[i] === null ? [] : [{ id, reason: reasons[i] as string }]));
      if (refused.length > 0 && kind === 'group') throw refusedGroup(refused, from.length);
      dropped.push(...refused);
      return from.filter((_, i) => reasons[i] === null);
    };
    let items = ids.flatMap((id) => {
      const item = known.get(id);
      if (item !== undefined) return [item];
      const reason = `${id} is not an item of ${project}`;
      if (kind === 'group') throw new HttpException({ error: reason }, 400);
      dropped.push({ id, reason });
      return [];
    });
    if (items.length === 0) return { sessionId: null, dropped };

    if (!m.home) this.remoteChoiceChecks(m, source === 'github', project, req.model, req.effort);
    const remote = m.home ? null : await this.remoteLaunchPath(project, m);
    const status = remote === null ? await this.status() : remote.status;
    // Any of the items stands for the project here: the gate reads its path and nothing else of it.
    const blocked = remote === null ? dispatchBlock(items[0], status) : null;
    if (blocked !== null) throw new HttpException({ error: blocked }, status.enabled && !status.reachable ? 502 : 409);

    const filesGroup = source === 'files';
    this.refuseSecondFilesGroup(project, filesGroup);

    items = keep(items, await Promise.all(items.map((item) => this.groomRefusal(item))));

    // A body that cannot be read costs that item its place beside its neighbours and nothing else: the session reads every item itself.
    const bodies = new Map(await Promise.all(items.map(async (item) => [item.id, await this.items.body(item.path).catch(() => null)] as const)));

    // From here to the last `takeItem` nothing awaits, which is what lets exactly one of two overlapping groups through, with none of the loser's items taken.
    this.refuseSecondFilesGroup(project, filesGroup);
    items = keep(
      items,
      // The run block a second time, as `dispatch()` asks it: an orchestrate may have reserved the project during the reads above.
      items.map((item) => this.homeRunBlock(item, 'groom') ?? this.startingBlock(item, 'groom'))
    );
    if (items.length === 0) return { sessionId: null, dropped };
    const order = orderByPaths(items.map(({ id }) => ({ id, body: bodies.get(id) ?? '' })));
    const ordered = order.map((id) => known.get(id) as BacklogItem);
    const prompt = groupPrompt(order, kind);
    if (prompt.length > JIRA_PROMPT_MAX) throw new HttpException({ error: 'prompt too long' }, 400);
    for (const item of items) this.takeItem(item, 'groom');
    if (filesGroup) this.groomSpawning.add(project);

    const dashboard = m.home ? HOME_ID : m.id;
    // Added in the tick the spawn answers and before the reservations go, so at no moment does neither of them hold the items.
    const remember = (phase: StoredGroom['phase'], sessionId: string | null): void => {
      this.groomGroups.add({
        project,
        kind,
        phase,
        sessionId,
        machine: m.id,
        dashboard,
        permissionMode: req.permissionMode,
        model: req.model,
        effort: req.effort,
        remoteControl: req.remoteControl,
        items: ordered.map(({ id, title }) => ({ id, title }))
      });
    };
    try {
      const spawned = await this.spawnInProject(project, {
        prompt,
        name: groupSessionName(order),
        permissionMode: req.permissionMode,
        maxPermission: status.spawnMaxPermission,
        model: req.model,
        effort: req.effort,
        remoteControl: kind === 'finish' || req.remoteControl,
        oneShot: kind === 'group',
        machine: m,
        remotePath: remote?.path
      });
      remember('running', spawned.sessionId);
      // One record for the session, as `dispatch()` writes. Its path is the first item's because a record has one; what reads it asks for the machine, and
      // whether the board started this session at all, which is true of every item it goes on to claim.
      this.dispatches.record(spawned.sessionId, { projectPath: project, itemPath: ordered[0].path, action: 'groom', machine: dashboard, at: Date.now() });
      return { sessionId: spawned.sessionId, dropped };
    } catch (e) {
      // A session may have started, so the items stay taken, by a group with no session to link. A refusal started nothing, and leaves nothing.
      if (spawnOutcomeUnknown(e)) remember('unsure', null);
      throw e;
    } finally {
      for (const item of items) this.itemSpawning.delete(itemSpawningKey(item));
      this.groomSpawning.delete(project);
    }
  }

  /** Why `item` cannot join a group, or `null`, in the words and the order of `dispatch()`: its next step, then `itemLaunchBlock`, then the reservation. */
  private async groomRefusal(item: BacklogItem): Promise<string | null> {
    const action = deriveAction(item);
    if (action === null) return 'nothing to dispatch for this item';
    if (action !== 'groom') return `this item's next step is ${action}, not groom`;
    return (await this.itemLaunchBlock(item, action)) ?? this.startingBlock(item, action);
  }

  /** A files project takes one group at a time: every session there writes the same working tree. A tracker project's groups meet only at their items. */
  private refuseSecondFilesGroup(project: string, files: boolean): void {
    if (!files) return;
    if (this.groomSpawning.has(project)) throw new HttpException({ error: 'a groom is already starting in this project' }, 409);
    const live = this.groomGroups.live().find((g) => g.project === project);
    if (live !== undefined) throw new HttpException({ error: `a groom of ${count(live.items.length)} is still running in this project` }, 409);
  }

  /**
   * Why `item` cannot be launched right now, or `null`: every check that is about one item rather than about the request, in the one order a reader is told
   * them. `dispatch()` asks it for its item and a groom group for each of its own, so a card and a group sheet refuse in the same words. A store that cannot be
   * read throws its 503 through here, as it always did: these reads gate a spawn, so they fail closed.
   */
  private async itemLaunchBlock(item: BacklogItem, action: AgentAction): Promise<string | null> {
    // The per-item ladder, re-checked for the reason the run claim below is: the sheet's plan was read once, and the item may have changed since. Execute in
    // `pr` mode may have labelled the issue, an execute started by hand or by a tick may have cut its branch, an outsider may have edited the body, which
    // un-pins it, and a tick may have written a plan and marked the item. `itemLadderBlock` holds the order.
    //
    // Uncoded 409, the run-claim refusal's status — a fact about this item a person can go and resolve, with no upstream to blame: in-review by merging or
    // closing the PR, or `backlog.mjs review <id> off`; execute-held by merging the PR or deleting the branch and worktree; a hold by clearing it; unvetted by grooming the item,
    // whose `body` write pins it; plan-review by removing the label (or the `plan-review:` line) once they have read the plan.
    //
    // The git read runs ahead of the in-review test, and that costs nothing: `executeHeldBlock` returns at once unless the item is a files item, and only a
    // tracker item carries `inReview` (`mapIssue`), so no in-review item ever reaches the read.
    const itemBlock = itemLadderBlock(item, await executeHeldBlock(item, action));
    if (itemBlock !== null) return itemBlock;

    // The run-claim block, re-checked here rather than trusted from `plan()`.
    // This is the layer that actually holds: LaunchSheet fetches its plan once
    // on mount, so a sheet left open while a run claims the item still shows an
    // enabled launch button, and only this call sees the run as it is at click
    // time. Same reasoning as the orchestrate lock's own re-check below —
    // "every other path capable of triggering a write re-checks it".
    //
    // 409 and no `code`: `RUN_IN_PROGRESS_CODE` (one of the app's two 409
    // codes, beside #268's `RESUME_LOCKED_CODE`) means "a run for this
    // project is alive right now" (see its doc comment
    // in shared/types.ts for the incident that rule exists to prevent a repeat
    // of, and for why no site here counts where it appears). This refusal is a
    // different fact — a run has CLAIMED this item — and nothing needs to tell
    // it apart from dispatch's other 409s programmatically. Deliberately
    // not 502 either — an orchestrator run is local state, with no upstream to
    // blame for it.
    //
    // bug-21: both halves of the one call, for the reason `plan` above gives
    // — this is the layer that actually stops a double execution, so it is
    // the one gate of the four that must not be blind for the window before
    // `init` writes the run file.
    const claimed = this.homeRunBlock(item, action);
    if (claimed !== null) return claimed;

    // #17 — after the run-claim check (a reader told a run holds the item learns more than "sync is off"), before anything spawns. Uncoded 409, the
    // sentence `syncOffBlock`'s: the session this would start writes through the item routes, and every one of them refuses while the repo is off.
    const syncOff = await this.poller.syncOffBlock(item.projectPath);
    if (syncOff !== null) return syncOff;

    // #227 — the item-claim block, re-checked here for a tracker item the way `runClaimBlock` is above, and for the same reason: the sheet's plan was
    // read once, and the claim moves under it. The client's `progressBlock` is the offer; this is the refusal that holds. A files item is not re-checked
    // — its `started:` stamp has no heartbeat to age and no holder to name, and the file's own claim is `start`'s to refuse (see the tracker-dispatch
    // suite's note on why plan() still offers).
    const holder = item.source === 'github' ? item.holder : undefined;
    if (holder !== undefined) {
      const refusal = await itemClaimBlock(item.id, holder, this.dispatches.get(holder.session) !== null);
      if (refusal !== null) return refusal;
    }

    // After the claim, which names a session and so says more: a groom group will come to this item. Asked again, synchronously, when it is reserved.
    const queued = groomQueuedReason(this.groomGroups.live(), item);
    if (queued !== null) return queued;

    // The same fact about a groom this server did not start, read off that session's claim. Not asked again at the reservation: a claim changes with the
    // poller's sweep, not with a spawn of ours that answers in between.
    const elsewhere = await this.queuedElsewhere(item);
    if (elsewhere !== null) return elsewhere;

    // A remote launch of this item that has not claimed it yet — on ANY machine, home included. Until that session's first claim lands nothing on the
    // tracker says the item is taken, so every claim check above waves a second launch through onto the same issue; this is the one record that it is
    // not free. Uncoded 409, the claim refusals' status. In a home-only setup nothing ever marks it, so home's path is unchanged.
    // `claimsOn` lets the block see a landing the board's runs read has not swept yet — a remote groom that claimed and released since (final-review I2).
    const startingOn = this.remoteStarting.itemBlock(item.projectPath, item.id, Date.now(), (p, id) => this.remoteRuns.claimsOn(p, id));
    return startingOn === null ? null : `${item.id} is already starting on ${startingOn.machine}`;
  }

  /**
   * `groomElsewhereReason` with the machine named. Only the name comes from Settings, never the refusal, so an unreadable store costs the name alone
   * (`homeAloneWhileDown`), and it is not read at all for an item nobody has queued. Two dashboards can share a host; the claim cannot tell them apart, so the
   * first one's label stands for the machine.
   */
  private async queuedElsewhere(item: BacklogItem): Promise<string | null> {
    const queued = item.queuedGroom;
    if (queued === undefined || queued.dispatched === true) return null;
    const [machine] = await this.dashboards.byHost(queued.host, process.env, { homeAloneWhileDown: true });
    return groomElsewhereReason(item, machine?.label ?? null);
  }

  /** Takes `item`'s launch reservation or refuses with `startingBlock`'s 409. Synchronous from the read to the `set`, which is what makes it a lock. */
  private reserveItem(item: BacklogItem, action: AgentAction): ItemSpawning {
    const blocked = this.startingBlock(item, action);
    if (blocked !== null) throw new HttpException({ error: blocked }, 409);
    return this.takeItem(item, action);
  }

  /**
   * Why another launch from this server has `item` already, or `null`: `<id> is already starting`, or a groom group that has it queued. Synchronous, so that a
   * caller which takes the item with no `await` in between has a lock. An entry kept past an unknown outcome stops counting here, lazily: past `RUN_STALE_MS`,
   * this app's one measure of "that session is not coming", or once the item shows that the session did come.
   *
   * The queued half was asked once already, by `itemLaunchBlock`. It is asked again because a group's reservations end the moment its spawn answers, and a
   * launch that read the groups before that answer and gets here after it would find neither.
   */
  private startingBlock(item: BacklogItem, action: AgentAction): string | null {
    const held = this.itemSpawning.get(itemSpawningKey(item));
    if (held !== undefined) {
      const over = held.keptAt !== null && (Date.now() - held.keptAt >= RUN_STALE_MS || this.launchLanded(item, action, held));
      if (!over) return `${item.id} is already starting`;
    }
    return groomQueuedReason(this.groomGroups.live(), item);
  }

  private takeItem(item: BacklogItem, action: AgentAction): ItemSpawning {
    const taken: ItemSpawning = {
      action,
      floor: this.remoteRuns.claimFloor(item.projectPath, item.id),
      takenAt: Math.floor(Date.now() / 1000) * 1000,
      keptAt: null
    };
    this.itemSpawning.set(itemSpawningKey(item), taken);
    return taken;
  }

  /**
   * Whether the item shows that the session of a launch nobody could vouch for did start, after which the ordinary checks answer for it. Two signs, because the
   * two sources leave different ones. Either: the item's next step is no longer the one launched, which is all a files item can show (it has no claims), and
   * what a groom that landed looks like. A tracker item: a claim newer than the launch, by comment id AND by the instant it was made. The id alone is not
   * enough: the floor comes from the poller's cache, which has no comments yet right after a boot, and an old claim arriving later would then read as new.
   */
  private launchLanded(item: BacklogItem, action: AgentAction, held: ItemSpawning): boolean {
    if (action !== held.action) return true;
    return this.remoteRuns.claimsOn(item.projectPath, item.id).some((c) => c.commentId > held.floor && Date.parse(c.at) >= held.takenAt);
  }

  /**
   * The tail every one-session launch shares: the project path → the dashboard's dirName, the permission mode clamped to the ceiling, model and effort
   * picked off the mirrored lists, and the spawn itself. Extracted from `dispatch()` unchanged (Jira phase 5) so `POST /api/agents/dispatch-jira` launches
   * through exactly the same rules — `agents-dispatch.test.ts`, untouched, is the proof the extraction moved nothing. Every check that decides WHETHER to
   * launch stays with the caller; this only decides HOW.
   *
   * `maxPermission` is the caller's `status().spawnMaxPermission`, passed in rather than re-read: each caller has just read the status for its own gate,
   * and a second read here would be a second `/api/health` call per launch, and a ceiling that could differ from the one the gate was judged against.
   *
   * Multi-dashboard task 5: `machine` + `remotePath` send the launch to a REMOTE dashboard — its `cfg` (url and token), its dirName for the project's path
   * on THAT machine, and its own model/effort lists. Absent, or home, is today's path line for line: home's config read the way it always was, this
   * project's own path, `pickFrom` over the mirrored lists — which is what keeps a home spawn byte-identical (Review Focus 1). The body's keys are built in
   * one literal for both, in the same order, so the two can never drift into differently shaped requests. The caller has already 400'd a remote model or
   * effort outside the machine's lists, so `pickFrom` against those lists only ever keeps a pick or fills the default here.
   */
  async spawnInProject(projectPath: string, opts: LaunchOpts): Promise<AgentDispatchResult> {
    return headless(await this.launchInProject(projectPath, opts));
  }

  /**
   * `spawnInProject` with a `surface`: item dispatch's call and the Jira Run's, the two launches that may open in the desktop app and so the two callers
   * that must handle an answer with no session id. `surface` is put on the spawn body exactly as it came — absent stays absent, so a launch from a sheet that drew no control
   * is byte-identical to one from before it existed. On `desktop` the dashboard ignores name, model, effort, permission mode and remote control; they are
   * still sent, because the dashboard is the one that decides what a desktop launch reads, and an old client's fields must not break it.
   */
  async launchInProject(projectPath: string, opts: LaunchOpts & { surface?: LaunchSurface }): Promise<ItemDispatchResult> {
    const remote = opts.machine !== undefined && !opts.machine.home ? opts.machine : null;
    const cfg = remote === null ? readAgentsConfig() : remote.cfg;
    const map = remote === null ? await this.dashboardStatus.projectMap(cfg) : await this.dashboardStatus.projectMap(cfg, REMOTE_BUDGET.managementMs);
    // A remote with no path is refused below like an unseen one — never sent this machine's path, which names nothing on that disk.
    const path = remote === null ? projectPath : opts.remotePath;
    const dirName = path === undefined ? undefined : map.get(path);
    if (dirName === undefined) {
      // The caller's gate already covers this from the same map, so reaching
      // here means the cache expired between the two reads. Refuse rather than
      // guess a dirName from the path — deriving one would route around the
      // dashboard's membership check, which is the one thing it asks of us.
      throw new HttpException({ error: 'the dashboard cannot see this project' }, 409);
    }
    // Home's only: a remote runs on whatever its own dashboard defaults to, and this machine's account ids mean nothing there.
    const account = remote !== null ? null : opts.machine !== undefined ? opts.machine.accountId : ((await this.pickedAccount())?.id ?? null);

    return this.launch(cfg, {
      project: dirName,
      prompt: opts.prompt,
      name: opts.name,
      permissionMode: clampMode(opts.permissionMode, opts.maxPermission),
      // Undefined for "default" and for any name this build does not know,
      // and `JSON.stringify` drops an undefined value outright — so the key
      // never reaches the dashboard and its argv carries no `--model` /
      // `--effort`. Validated here rather than trusted because the sheet is
      // not the only possible caller; the dashboard would drop a bad value
      // too, but that is its check, not ours.
      model: remote === null ? (pickFrom(opts.model, MODELS) ?? DEFAULT_MODEL) : (pickFrom(opts.model, remote.models) ?? remoteDefaultModel(remote)),
      effort: pickFrom(opts.effort, remote === null ? EFFORTS : remote.efforts),
      // Strictly `=== true`, matching the dashboard's own parse rule for this
      // field: anything else means off.
      remoteControl: opts.remoteControl === true,
      ...(opts.oneShot === true ? { oneShot: true } : {}),
      ...(opts.surface === undefined ? {} : { surface: opts.surface }),
      ...(account === null ? {} : { account })
    });
  }

  /**
   * The board's whole-project cousin of dispatch: same shape, guarded the
   * same way, one extra gate, and no item at all — this acts on a project's
   * whole groomed queue rather than one file, so there is nothing here to
   * call findItem/deriveAction on. See ORCHESTRATE_PROMPT for why the prompt
   * is a constant rather than a request field.
   *
   * Multi-dashboard task 6 — `req.machine` aims the drain at a remote machine. Returns the resolved machine beside the result because the run's
   * spawn-success side effects live in the controller (`watchdog.arm()`, `starting.mark()` for home; `remoteStarting.markProject` for a remote — see that
   * route's comment for why there), and the controller must act on the machine THIS call judged, not on a second resolution of the body that a settings
   * edit in between could answer differently.
   */
  async orchestrate(req: AgentOrchestrateRequest): Promise<{ result: AgentDispatchResult; machine: Machine }> {
    // The machine first, through dispatch's own `resolveMachine` (multi-dashboard task 5) and for the same reason: every rule below depends on it. Absent and `home` in any
    // case are this machine, and from here on a home body walks exactly the path it walked before this field existed, to a byte-identical spawn — the
    // `m.home` branches below are the whole of the difference, and each one's home arm is the line that stood there before.
    // `since` is dispatch's, for the same rename (#1027): the reservation, the locks and the mark all go by the machine's name.
    const since = this.remoteStarting.renameMark();
    const m = await this.resolveMachine(req.machine);

    // A remote drain always ends in a PR (spec, Goals) — the remote's merge would land on a clone this machine never sees, and a branch would leave work
    // nobody here is shown. An absent or empty `mergeMode` IS `pr` there; any other value is refused rather than overridden, because the Orchestrate
    // sheet locks its picker to PR for a remote, so a body that disagrees came from somewhere that expects a merge or a branch and would be surprised.
    if (!m.home && req.mergeMode !== undefined && req.mergeMode !== '' && req.mergeMode !== 'pr') {
      throw new HttpException({ error: `merge mode must be pr on ${m.label}` }, 400);
    }

    // A remote's two 400s and its offer, in dispatch's order and through dispatch's own helpers, so the sheet and the card refuse in the same words.
    let remote: { path: string; status: AgentsStatus } | null = null;
    if (!m.home) {
      this.remoteChoiceChecks(m, this.items.sourceOf(req.project) === 'github', req.project, req.model, req.effort);
      remote = await this.remoteLaunchPath(req.project, m);
    }
    // The project's path as the machine this launch goes to knows it.
    const target = remote === null ? req.project : remote.path;

    // Home's status as before; a remote's is the one `remoteLaunchPath` just judged it by, never read a second time. A remote that reached this line passed
    // every rung below already, so from here to the locks the ladder only ever refuses home.
    const status = remote === null ? await this.status() : remote.status;
    if (!status.enabled) {
      // 404, not dispatch's 409-with-a-reason. dispatch's off case still has
      // a sheet open for one specific item, and plan()/dispatchBlock exist
      // precisely to give that sheet a "blocked" string worth rendering
      // ("dispatch is off — set BM_AGENTS=on"). Orchestrate has no sheet: the
      // board's control for it is either rendered or it is not, the same
      // `hidden` posture dispatchGate takes for every environment-level
      // block (see the "An environment-level block hides the dispatch
      // control" invariant) — so the honest HTTP answer for "this feature is
      // not on" is the same one an unregistered item's path gets from
      // dispatch/plan: as far as this caller is concerned, the route is not
      // here.
      throw new HttpException({ error: 'not found' }, 404);
    }

    // The other four dispatchGate conditions — the three remaining
    // environment-level blockers (dashboard unreachable, no CLAUDE_BIN,
    // remote answers off) plus project visibility — now share ONE
    // implementation with dispatchGate itself: `projectDispatchGate`
    // (shared/agent.ts), which dispatchGate delegates to for an item's own
    // project path and which this method now calls directly with
    // `req.project` in place of an item it does not have. Hoisted in Task
    // 13's fix round 1 after a review found this method's project-visibility
    // line (below, before the hoist) and the board's own toolbar gate had
    // each hand-duplicated the exact same reason string dispatchGate
    // produces — three copies of one rule, the identical drift class
    // `environmentBlock`'s own doc comment already tells the story of one
    // level down (an earlier version of THIS method reimplemented only the
    // project-visibility line and silently dropped the other four — see
    // that comment for the full incident). `status.enabled` is already
    // known true at this point (the block above returns otherwise), so
    // `projectDispatchGate`'s own first check (via environmentBlock) can
    // never produce `hidden` for THAT specific reason here — only its other
    // three environment reasons, or `disabled` for project visibility, can.
    //
    // A remote is asked about the project's path ON that machine: `req.project` is this machine's path, which a remote dashboard's project list never holds.
    const gate = projectDispatchGate(status, target);
    if (gate.control === 'hidden') {
      // Same split dispatch() makes for the identical situation via
      // dispatchBlock: 502 only when there is a genuine upstream to blame
      // (unreachable — we never got as far as asking the dashboard
      // anything); every other environment block is a state the reader can
      // go and change on the dashboard's own side, so 409.
      throw new HttpException({ error: gate.reason }, !status.reachable ? 502 : 409);
    }
    if (gate.control === 'disabled') {
      // Still `projectDispatchGate`'s raw string compare against `status.projectPaths`, and no dirName derived from the path to get round the dashboard's own
      // membership check: its doc comment says why. `gate.reason` is that function's own wording, identical to what this line built by hand before the hoist.
      throw new HttpException({ error: gate.reason }, 409);
    }

    /* task-46's `orchestrating a tracker project arrives in phase 4` refusal
       stood here, and task-47 is phase 4a: it is gone, and so is the client's
       half of it (`projectIsFiles`). What replaced it is not a looser gate but
       a different one, and it lives in `resolveIds` below — which now proves
       an id against `ItemsService` for a tracker project where it scans files
       for a files one, and normalises every accepted id to BARE DIGITS before
       the prompt is composed. Nothing named `#` reaches the prompt. */

    // The lock. orchestrate.mjs's own `init` already refuses to start a
    // second run for a project that has a fresh run.json (its on-disk lock,
    // enforced before this endpoint is ever reached from a terminal
    // invocation) — this is that same rule enforced a second time, on the
    // one path that does not go through orchestrate.mjs's own guard at all:
    // a click on the board goes straight from here to POST /api/spawn, so
    // without this check nothing on this side of the dashboard would stop
    // two runs from racing each other into existence for the same project.
    // Belt and suspenders, the same reasoning as the registry file's
    // single-writer rule — the check that truly matters lives with the
    // writer (orchestrate.mjs, there; backlog.mjs, there), and every OTHER
    // path capable of triggering a write re-checks it rather than trusting
    // that every caller will always go through that writer.
    //
    // bug-21 widened this from `.runs` to both halves of the one call. The
    // check above is blind for the 1–5 minutes before `init` writes anything
    // — while THIS SAME PROCESS holds the record proving a run is on its way
    // — so a second click returned 200 and spawned a second session; both
    // booted, and whichever reached `init` second exited `4` (lock held) and
    // died, having burned a session and told its user "never retry, go to
    // `--resume`" for a run that never crashed.
    //
    // Multi-dashboard task 6 — home only. Both of these records are THIS machine's: a local run.json and a local starting entry say nothing about a
    // remote's clone, so a local run does not block a remote drain, and the remote's own pair (`remoteOrchestrateLocks`) does not block a local one.
    //
    // Both store reads (the sync gate and the remote runs' intervals) are taken BEFORE the locks, because #719's reservation below needs NO `await` between the
    // lock check and its `add`. The gate's failure is held and thrown at its old place, after the locks, so a 409 from a lock still outranks the 503.
    let syncOff: string | null = null;
    let syncOffError: unknown;
    try {
      syncOff = await this.poller.syncOffBlock(req.project);
    } catch (err) {
      syncOffError = err;
    }
    const remoteIntervals = m.home ? null : await this.remoteRuns.syncIntervals();
    if (m.home) this.homeOrchestrateLocks(req.project);
    else this.remoteOrchestrateLocks(req.project, m, since, remoteIntervals ?? new Map());

    // #17 — after both run-in-progress locks, before the spawn. A drain on a repo whose sync is off would park at its first claim.
    if (syncOffError !== undefined) throw syncOffError;
    if (syncOff !== null) throw new HttpException({ error: syncOff }, 409);

    // #719 — the reservation, taken with no `await` between the lock check above and this `add`, so of two POSTs that both cleared the locks exactly one
    // gets here first and the other's check sees it. Both locks are synchronous reads of records the CONTROLLER writes (`starting.mark` /
    // `remoteStarting.markProject`), and it writes them only after this method settles — after the project map, `resolveIds`, `resolveBase` and the spawn
    // itself, hundreds of milliseconds to seconds in which nothing said a run was coming and a second click spawned a second driver. Released in `finally`
    // on EVERY exit: a refusal or a spawn that started nothing must not leave the project blocked until a restart. Releasing on success is safe because the
    // controller's mark is synchronous code in the microtask continuation of its `await` on this method — nothing that waits on I/O or a timer, which is
    // where a new request's lock check starts, can run between this `finally` and that mark — so the reservation hands straight over to the starting entry.
    // An unknown outcome hands over the same way (#877): it is thrown with the machine on it, and the controller marks before passing it on.
    // `resumeSpawnAt`, pr-resolve's reservation and `itemSpawning` are the same shape.
    const reservation: RemoteOrchestrateSpawning = { scope: orchestrateScope(req.project), machine: m.id, since };
    if (m.home) this.starting.reserve(req.project);
    else this.remoteOrchestrateSpawning.add(reservation);
    // The machine's name for the controller's mark, asked once the spawn has settled.
    const nameNow = (): string => (m.home ? m.id : this.remoteStarting.nameSince(m.id, since));
    try {
      // The sync setting once more, now that the reservation stands (#877). `POST /api/trackers/sync` refuses `off` while a home reservation exists and looks
      // both before and after its write, so whichever of the two came first, one of them sees the other: an `off` that landed before the reservation is read
      // here, and one that lands after it meets the reservation. Without this read an `off` between the gate above and the `reserve` was seen by neither.
      const offNow = await this.poller.syncOffBlock(req.project);
      if (offNow !== null) throw new HttpException({ error: offNow }, 409);

      // Home's config and map exactly as before; a remote's from its own settings entry, read under the management budget, and looked up by the path the
      // offer resolved on that machine.
      const cfg = m.home ? readAgentsConfig() : m.cfg;
      const map = m.home ? await this.dashboardStatus.projectMap(cfg) : await this.dashboardStatus.projectMap(cfg, REMOTE_BUDGET.managementMs);
      const dirName = map.get(target);
      if (dirName === undefined) {
        // Same race dispatch()'s identical line guards against: the membership
        // check above and this lookup read the same cache, and only a TTL
        // expiry between the two reads reaches here. Refuse rather than derive
        // a dirName from the path, for the reason named above.
        throw new HttpException({ error: 'the dashboard cannot see this project' }, 409);
      }
      const result = await this.spawnOrchestrate(req, m, status, cfg, dirName);
      return { result, machine: { ...m, id: nameNow() } };
    } catch (e) {
      // The controller owns the mark and must act on the machine THIS call judged, the reason a success returns `machine` — so a failure that may have
      // started a run carries it too, as the four fields a mark needs and never the config beside them.
      if (spawnOutcomeUnknown(e)) throw new SpawnOutcomeUnknown(e.reason, { id: nameNow(), label: m.label, host: m.host, home: m.home });
      throw e;
    } finally {
      if (m.home) this.starting.unreserve(req.project);
      else this.remoteOrchestrateSpawning.delete(reservation);
    }
  }

  /**
   * Whether an orchestrator run holds this project on this machine: the live run's id, `starting` from the launch's reservation until its run file exists, or
   * `null`. One question for every launch that must not work beside a run; each says it in its own sentence.
   */
  homeRunLock(project: string): { runId: string } | 'starting' | null {
    const { runs, starting } = this.orchestrator.runs();
    const activeRun = runs.find((r) => r.project === project && r.fresh);
    if (activeRun) return { runId: activeRun.runId };
    // An orchestrate of this project still between these locks and its spawn's answer (#719) is a starting entry not yet written — the same refusal.
    return starting.some((s) => s.project === project) || this.starting.isReserved(project) ? 'starting' : null;
  }

  /**
   * Why an orchestrator run on this machine keeps `item` from being launched now, or `null`: `runClaimBlock`, plus the window it cannot see. An orchestrate
   * reserves its project before its spawn goes out and becomes a `starting` entry only once the spawn has answered, up to ten seconds later. Said in
   * `runClaimBlock`'s own sentence, because it is the same fact one step earlier. A capture is exempt from the reservation, as it is from `reserveItem`: it
   * files a NEW item and works on nothing the run could hold.
   */
  private homeRunBlock(item: BacklogItem, action: AgentAction): string | null {
    const { runs, starting } = this.orchestrator.runs();
    const claimed = runClaimBlock(item, runs, starting);
    if (claimed !== null || action === 'capture') return claimed;
    return this.starting.isReserved(item.projectPath) ? 'an orchestrator run is starting for this project' : null;
  }

  /** `orchestrate`'s home locks — the two bug-21 left, the crashed run and the damaged run file — extracted so the remote's pair can sit beside them under one `m.home` branch. */
  private homeOrchestrateLocks(project: string): void {
    const activeRun = this.homeRunLock(project);
    if (activeRun !== null && activeRun !== 'starting') {
      throw new HttpException(
        {
          error: `a run is already in progress for this project (${activeRun.runId})`,
          // Fix round 2: this endpoint throws several distinct 409s sharing
          // one HTTP status, so a client cannot tell which one happened from
          // the status code alone — and must never guess from this `error`
          // string's prose either (RUN_IN_PROGRESS_CODE's own doc comment,
          // shared/types.ts, has the full incident that rule exists to
          // prevent a repeat of). `code` is that stable, machine-readable
          // answer.
          //
          // Deliberately no tally of those reasons here, and no list of
          // which refusals carry the code. This line used to carry both, and
          // bug-21 falsified both at a stroke by adding a lock below and
          // giving it this SAME code. A hand-maintained count of a list that
          // lives elsewhere goes stale, as the list of origin-guarded
          // routes once did inside a single
          // branch — so the count is gone rather than incremented, and the
          // one place that describes where this code appears is the
          // constant's own doc comment.
          //
          // What IS load-bearing here, and what a reader has to be able to
          // trust: the code marks "a run for this project is alive right
          // now", which is what this `activeRun` lock and the starting lock
          // immediately below — the same lock one window earlier — each
          // mean. Every other throw in this method means something else and
          // is deliberately left uncoded; nothing about those needs
          // distinguishing by machine, and OrchestrateSheet's own retry path
          // (client/src/hooks/useOrchestrateDraft.ts) is exactly
          // right for them as-is.
          code: RUN_IN_PROGRESS_CODE
        },
        409
      );
    }

    /* The same lock, one window earlier (bug-21). Beside the `activeRun`
       throw and therefore still BEFORE `resolveIds`, for the reason that
       ordering comment gives: a stale tab whose selection has since been
       archived must be told a run is in progress, not that `task-3` is not
       open.

       The SAME `code`, deliberately, not a second one. It is the same lock
       the case above enforces, and `OrchestrateSheet` branches on that code
       to `refresh()` + `onClose()` — exactly the right behaviour here, since
       the sheet closes and hands the screen to the Runs page, which is
       already counting the starting entry. `RUN_IN_PROGRESS_CODE` stays this route's only coded
       409 — this is a second OCCASION for it, not a second code — and the
       comment on the throw above says so from its side too, since a reader
       who lands there first must not be told a second coded 409 on this
       route is a mistake.

       No `runId` to name, which is the one way this refusal reads
       differently from the one above: a starting entry has a project and a
       requestedAt and nothing else — there is no runId until `init` mints
       one. That is also why the block it produces everywhere else is
       project-wide rather than per-item (see `runClaimBlock`). */
    if (activeRun === 'starting') {
      throw new HttpException({ error: 'a run is already starting for this project', code: RUN_IN_PROGRESS_CODE }, 409);
    }

    // A crashed run: `running` on file with an old heartbeat, which `homeRunLock` reads as no run on purpose (its other callers ask "is one working now").
    // `orchestrate.mjs init` refuses ANY `running` run file with exit 4, so a session spawned here could only boot, read its skill and stop, while the board
    // said a run was starting. Uncoded: `RUN_IN_PROGRESS_CODE` means "alive right now" and makes the sheet close itself, and this sentence has to be read.
    const crashed = this.orchestrator.runs().runs.find((r) => r.project === project && isCrashed(r));
    if (crashed !== undefined && crashed.stopRequested) {
      // Stopped, and no abort session ended it. Runs draws neither Resume nor Stop for it (`RunControls`) and `resume()` refuses it, so what is left is the
      // command the stop itself answers with when it could not spawn that session.
      throw new HttpException(
        {
          error:
            `run ${crashed.runId} of this project was stopped but has not ended (last heartbeat ${crashed.updatedAt}) — ` +
            `run \`${STOP_PROMPT}\` at the project root to end it first`
        },
        409
      );
    }
    if (crashed !== undefined) {
      throw new HttpException(
        { error: `run ${crashed.runId} of this project looks crashed (last heartbeat ${crashed.updatedAt}) — resume or stop it on Runs first` },
        409
      );
    }

    // A run file `runs()` skipped, so neither check above saw it, and that `init` refuses all the same. There is no run on the board to resume or stop, so the
    // sentence names the file.
    const damaged = this.orchestrator.damagedRunFile(project);
    if (damaged !== null) {
      throw new HttpException({ error: `the run file of this project is damaged (${damaged}) — resolve or remove it by hand first` }, 409);
    }
  }

  /**
   * A launch body's `machine`, resolved — dispatch's and orchestrate's one copy (multi-dashboard tasks 5–6), so the card and the sheet refuse in the same
   * words. Absent and `home` in any case are this machine; a remote is found by its name in the stored settings as read for THIS request. Anything else — a
   * name edited away since the sheet opened, or a non-string the controller forwarded unvalidated — is a 400, never a quiet fallback to home, which would
   * run the work on a machine the reader did not pick.
   */
  private async resolveMachine(raw: unknown): Promise<Machine> {
    // Gated: with the machine list unavailable (Mongo down, or its file refused) a launch is a 503 BEFORE any outbound call, home included.
    const m = raw === undefined || typeof raw === 'string' ? await this.dashboards.machine(raw) : null;
    if (m === null) throw new HttpException({ error: `unknown machine "${String(raw)}"` }, 400);
    // Off in Settings: a sheet drawn before the switch moved can still name it. A 409, the machine being known, and before any outbound call.
    if (m.off) throw new HttpException({ error: `${m.label} is turned off in Settings › Dashboards` }, 409);
    return m;
  }

  /**
   * A remote launch's two 400s, shared by dispatch and orchestrate. A files project cannot run remotely at all (the remote session writes its items
   * through the remote's own backlog-manager, which only a tracker project has); a model or effort outside the machine's list is a 400 where home's
   * `pickFrom` drops, because the remote dashboard would drop an unknown name just as silently and the session would then run on that account's default
   * with no error anywhere (spec, "Models and efforts are per machine"). `tracker` is the caller's own reading of the source — the item's for dispatch,
   * the project's for orchestrate — because each has a different thing in hand. Never called for home.
   */
  private remoteChoiceChecks(m: Machine, tracker: boolean, projectPath: string, model: unknown, effort: unknown): void {
    if (!tracker) throw new HttpException({ error: filesBackedReason(m.label, projectPath) }, 400);
    const choice = machineChoiceBlock(m, model, effort);
    if (choice !== null) throw new HttpException({ error: choice }, 400);
  }

  /**
   * The project's path on remote `m` and the status it was judged by, or the uncoded 409 `<label> is not offered for <project>: <reason>` — dispatch's and
   * orchestrate's one copy. Offered NOW, not when the picker drew: the offers are minutes old by the time Start is clicked, and a remote that has since gone
   * down, lost the repo or had its sync turned off is refused with the same reason the picker would now show. 409, a state a reader can go and change.
   *
   * `OffersService.judge`, which asks this one machine once (#877). It used to ask for the whole offers answer, the path and the status in three rounds: every
   * other machine's reads and every usage read were spent on an answer nobody here looks at, and a hung third machine held the launch for its timeout.
   */
  private async remoteLaunchPath(projectPath: string, m: Machine): Promise<{ path: string; status: AgentsStatus }> {
    const judged = await this.offers.judge(projectPath, m);
    if ('reason' in judged) throw new HttpException({ error: `${m.label} is not offered for ${projectPath}: ${judged.reason}` }, 409);
    return judged;
  }

  /**
   * A remote orchestrate's two locks — the same pair home has, one window apart, read from the records that describe THAT machine. Both uncoded:
   * `RUN_IN_PROGRESS_CODE` tells OrchestrateSheet to close and hand the screen to the Runs page, which lists home's runs, so a remote refusal
   * carrying it would close the sheet onto a page that shows nothing.
   *
   * 1. Starting on that machine — keyed (repo, machine), so a drain starting on Pro blocks a second one to Pro and nothing else. Until the remote's
   *    first claim lands no other record says a run is coming, which is the bug-21 gap one machine over.
   * 2. Live on that machine — a remote run of this project's repo, whichever registered checkout is asking (`runIsOf`, #1028), whose host is the machine's own.
   *    `status === 'running'`, fresh or not: `orchestrate.mjs init` on that machine refuses any `running` run file of the checkout it starts in, crashed
   *    included, so a spawn there would only boot a session that dies at `init`. A run on another host, or one whose claims carry no host, is not this
   *    machine's and does not block.
   *
   * What it cannot see: a run is known here by its cached claims alone, so one holding none is not in `listFrom`, and `init` guards one checkout, not the repo.
   * With two clones over there, a launch into the second can then start beside a run of the first. Accepted: both work one queue, and the claims keep them on
   * different items, exactly as for two machines draining one repo.
   */
  private remoteOrchestrateLocks(project: string, m: Machine, since: number, intervals: ReadonlyMap<string, SyncInterval>): void {
    // The reservation (#719) is `markProject` not yet written, matched per machine as it is — so it blocks a second launch to THIS machine and nothing else.
    // Both sides by the name of now (#1027): a rename may have landed since either launch read the machine list.
    const name = this.remoteStarting.nameSince(m.id, since);
    const scope = orchestrateScope(project);
    const spawning = [...this.remoteOrchestrateSpawning].some((s) => s.scope === scope && this.remoteStarting.nameSince(s.machine, s.since) === name);
    if (spawning || this.remoteStarting.projectBlock(project, name, Date.now()) !== null) {
      throw new HttpException({ error: `${project} is already starting on ${m.label}` }, 409);
    }
    const live = this.remoteRuns.listFrom(intervals).find((r) => runIsOf(r, project) && r.host === m.host && r.status === 'running');
    if (live !== undefined) throw new HttpException({ error: `a run of ${live.repo} is live on ${m.label}` }, 409);
  }

  /** `orchestrate`'s tail: what the run should contain, then the spawn. Split off with the locks above, its body otherwise as it stood. */
  private async spawnOrchestrate(req: AgentOrchestrateRequest, m: Machine, status: AgentsStatus, cfg: AgentsConfig, dirName: string): Promise<AgentDispatchResult> {
    // Last, deliberately: every gate above answers a question about whether
    // this project can be orchestrated at all, and this one answers what the
    // run should contain. Ordering matters for the two locks above — they are
    // the refusals this endpoint CODES, and OrchestrateSheet branches on that
    // code to close itself and hand the screen to the Runs page. A stale
    // board tab whose selection has since
    // been archived must still be told "a run is already in progress", not
    // "task-3 is not open"; validating ids first would answer the second and
    // leave the sheet sitting on a project that is already mid-run. The same
    // reasoning is why `resolveMergeMode` is called here too, after the
    // lock, rather than up with the other gates — a malformed `mergeMode`
    // is a problem with what the run should contain, not whether it may
    // start at all, and case 8 of the design's server-validation table
    // (task-4-brief.md) pins the lock winning over it, same as it wins over
    // an ids problem.
    //
    // First of them, and after the locks for the same reason: with a marker
    // this build cannot honour (#1118), a sentence about the ids or the merge
    // mode would name the wrong thing to fix.
    this.orchestrateArgs.refuseUnsupportedSource(req.project);
    const ids = await this.orchestrateArgs.resolveIds(req.project, req.ids);
    // A remote's is always `pr` — the 400 at the top of `orchestrate` already refused any other value — so it appends `--merge-mode pr`.
    const mergeMode = m.home ? this.orchestrateArgs.resolveMergeMode(req.mergeMode, req.project) : 'pr';
    // Beside resolveMergeMode, after the lock, for the identical reason the
    // comment directly above gives: a malformed `questionMode` is a problem
    // with what the run should contain, not with whether it may start, so
    // the coded RUN_IN_PROGRESS_CODE 409 must still win over it.
    const questionMode = this.orchestrateArgs.resolveQuestionMode(req.questionMode);
    // Same place, same reason: a malformed limit is about what the run should contain, so the coded 409 wins over its 400.
    const fixLoopLimit = this.orchestrateArgs.resolveFixLoopLimit(req.fixLoopLimit);
    // Beside the other resolvers and after the lock, for the identical
    // reason the comments above give: a base naming no branch is a problem
    // with what the run should contain, not with whether it may start, so the
    // coded RUN_IN_PROGRESS_CODE 409 must still win over it.
    const base = await this.orchestrateArgs.resolveBase(req.base, req.project);
    // Last of the resolvers, after the lock for the same reason: a malformed reviewer is a problem with what the run should contain. Absent appends nothing.
    const review = parseReviewOverride(req.review);

    return this.spawn(cfg, {
      project: dirName,
      // The composition, and the whole of what a caller can influence: a
      // bare constant for a full-queue, merge-mode, main-based run, that same
      // constant followed by ids that have each been proved to name an open
      // bug or task in THIS project, and then up to five flag groups (the first of them one of two merge-mode literals, the last the review flags), each
      // appended only off its own guard and each default appending nothing.
      // Nothing a caller sends is ever concatenated in unchecked — see
      // resolveIds, resolveMergeMode, resolveFixLoopLimit, resolveBase, and ORCHESTRATE_PROMPT's
      // own comment for why a `prompt` field remains unreadable rather than
      // merely validated.
      //
      // Ids first, every flag after: `orchestrate.mjs`'s own argv parsing
      // reads bare tokens as ids and each `--flag` as taking an argument, so
      // a flag ahead of the ids would swallow the first id as its value.
      prompt: [
        ORCHESTRATE_PROMPT,
        ...(ids === undefined ? [] : ids),
        // Two guarded literals, never one interpolation: `mergeMode` is the
        // `MergeMode` union here, but a template over it would be the one
        // place a future member (or a widened type) could reach the prompt
        // unreviewed. `merge` appends nothing — the default.
        ...(mergeMode === 'branch' ? ['--merge-mode', 'branch'] : []),
        ...(mergeMode === 'pr' ? ['--merge-mode', 'pr'] : []),
        // `park` appends nothing at all — which is
        // what keeps every prompt this endpoint composed before task-19 a
        // byte-exact PREFIX of what it composes now. The silent value is
        // inverted from merge mode's (`merge` there, `park` here) because
        // both follow the same rule: whichever value is the default appends
        // nothing. As with `--merge-mode`, the appended text is two
        // compile-time literals selected by a guard, so no caller-supplied
        // character reaches the prompt through this channel either.
        ...(questionMode === 'decide' ? ['--question-mode', 'decide'] : []),
        // The default appends nothing, and that is load-bearing beyond byte-identity: a skill installed before this flag existed reads a bare number as an
        // issue number, so only a launch that raised or lowered the limit may carry one. The number is the server's own print of a value it checked.
        ...(fixLoopLimit === FIX_LOOP_LIMIT_DEFAULT ? [] : ['--fix-loops', String(fixLoopLimit)]),
        // After the modes, and the ONE place caller-supplied text reaches
        // this prompt. `resolveBase` has already proved it is a legal ref
        // name AND an existing local branch in this project, which is why it
        // can be appended at all; `'main'` appends nothing, so a request
        // written before this field existed composes the byte-identical
        // prompt it composed then. See resolveBase's doc comment for why
        // proving is the rule here where its two neighbours merely clamp.
        ...(base === 'main' ? [] : ['--base', base]),
        // After `--base`, and the second caller-derived value in this prompt: the person picked it, but what is appended is `reviewFlags` of the config
        // `parseReviewOverride` accepted — fixed flag names and closed-list or integer values — never the body's own text. Absent appends nothing, so a
        // request without a pick composes the byte-identical prompt it did before.
        ...(review === undefined ? [] : reviewFlags(review))
      ].join(' '),
      // Unlike dispatch, which names a session after the one item it is
      // working (sessionName, prompt.util.ts), there is no item here to
      // build that name from — orchestrateSessionName below is that
      // function's counterpart for a whole project. Without a name at all,
      // every orchestrate run's dashboard row reads exactly like a session
      // started by hand at a terminal, which is a real usability problem
      // for a feature whose entire purpose is watching a run that is
      // actually happening.
      name: orchestrateSessionName(req.project),
      // Defaulted here, before clampMode, rather than inside it: an ABSENT
      // field and an UNRECOGNISED one deserve opposite answers, and clampMode
      // cannot tell them apart once both have become the same string. Its
      // floor-on-unknown rule is right and stays as it is — a mode nobody
      // recognises cannot be placed on the ladder — but "the caller expressed
      // no preference" is not a nonsensical request, and flooring it to `plan`
      // starts a run that cannot write a file, create a worktree, commit or
      // merge, answers 201, and then reports nothing about why nothing
      // happened. Only `undefined` and `''` count as absent — `''` because
      // that is what a "no pick" select submits everywhere else in this app
      // (see pickFrom). Anything else, including the non-string the
      // controller's Partial type cannot rule out, is a caller asking for
      // something this build does not recognise, so it goes to clampMode
      // untouched and floors there exactly as it does today.
      //
      // `auto` and not the ceiling — the same trade plan() spells out for a
      // dispatched session (see its `defaultMode`): a lower rung refuses calls
      // that the session then works around while still reporting success, and
      // asking for the most a host allows is how a convenience becomes an incident.
      // The ceiling still clamps this down on a stricter dashboard, so this
      // can never widen what a host permits.
      permissionMode: clampMode(req.permissionMode === undefined || req.permissionMode === '' ? 'auto' : req.permissionMode, status.spawnMaxPermission),
      // A remote picks off its own lists, already proved by `machineChoiceBlock`, and defaults the way `spawnInProject` does for a remote dispatch.
      model: m.home ? (pickFrom(req.model, MODELS) ?? DEFAULT_MODEL) : (pickFrom(req.model, m.models) ?? remoteDefaultModel(m)),
      effort: pickFrom(req.effort, m.home ? EFFORTS : m.efforts),
      // `null` for a remote always, so the key is home's only and absent when nothing is picked.
      ...(m.accountId === null ? {} : { account: m.accountId })
      // No `remoteControl`. That flag is what gives a spawned session's
      // AskUserQuestion a channel to a human's phone when it hits a
      // preflight question it cannot resolve alone — see
      // skills/backlog-orchestrate/SKILL.md, "With questions: ask,
      // best-effort". Left off on purpose for a board-started run: without
      // a channel, the orchestrator takes that same section's "no channel"
      // path for any question it cannot answer itself — records the
      // question, stages that item `needs-answers`, and moves on to the
      // next one rather than blocking — which is exactly what surfaces on
      // the board's run view for a human to resolve on their own time. A
      // UI-started run is designed to skip questions and surface them on
      // the board, not answer them remotely.
    });
  }

  /**
   * Resume a crashed run through the exact same spawn path `orchestrate()`
   * uses — `POST /api/agents/resume`'s whole implementation, and the
   * sweeper's own recovery action (design §2.2 step 5, a later task) once it
   * exists. Two callers, `origin: 'board'` and `origin: 'watchdog'`, sharing
   * one method rather than each composing its own spawn call — see
   * `resumeSessionName` below for the one place that distinction actually
   * shows up (the dashboard row's name).
   *
   * Mirrors `orchestrate()` step for step and SHARES its gate code rather
   * than re-deriving it — `status()` for the environment kill switch,
   * `projectDispatchGate` for everything else the environment or the
   * project's own visibility can refuse. This is not a style preference: an
   * earlier version of `orchestrate()` reimplemented one line of
   * `projectDispatchGate`'s five-line ladder by hand and silently dropped
   * the other four (see `environmentBlock`'s own doc comment, shared/agent.ts,
   * for the full incident — an unreachable dashboard read as "cannot see
   * this project", and a dashboard with no `CLAUDE_BIN` or remote answers
   * off let a spawn through that should have been refused first). Writing a
   * second, resume-flavoured copy of that ladder here would be the same
   * mistake with a different name attached to it — so this method calls the
   * shared function and repeats none of its strings.
   *
   * The one place this method is DELIBERATELY STRICTER than `orchestrate()`,
   * and in the opposite direction: `orchestrate()`'s own activeRun lock
   * refuses to start a new run while an existing one is FRESH, because two
   * runs racing for the same project is the failure that check exists to
   * prevent. `resume()` exists for the opposite premise — a run has gone
   * SILENT — so it refuses unless the run it finds is STALE. A future
   * reader tempted to "align" these two checks so they read the same way
   * would be erasing the actual distinction between the two endpoints: one
   * guards against starting a run that already exists, the other exists
   * only because one has stopped heartbeating.
   *
   * `driver` is the account the run's driver session is on, when the caller has read it already (the sweeper has, to judge the hold); absent or `failed`, the
   * resume reads it itself. See `resumeAccount`.
   */
  async resume(project: string, origin: 'watchdog' | 'board', driver?: DriverAccount): Promise<AgentDispatchResult> {
    const status = await this.status();
    if (!status.enabled) {
      // Same 404 orchestrate() answers for the same condition, and the same
      // reason: the board's own control for this feature is either rendered
      // or it is not (see the "environment-level block hides the dispatch
      // control" invariant), so "this feature is not on" is the honest
      // answer for a route that, as far as this caller is concerned, is not
      // here at all.
      throw new HttpException({ error: 'not found' }, 404);
    }

    // The remaining four environmentBlock reasons, plus project visibility —
    // see this method's own doc comment above for why this is a call, not a
    // hand-written copy of projectDispatchGate's ladder.
    const gate = projectDispatchGate(status, project);
    if (gate.control === 'hidden') {
      // Same split orchestrate() makes for the identical situation: 502 only
      // when there is a genuine upstream to blame (unreachable), every
      // other environment block is a state the reader can go and fix on the
      // dashboard's own side, so 409.
      throw new HttpException({ error: gate.reason }, !status.reachable ? 502 : 409);
    }
    if (gate.control === 'disabled') {
      throw new HttpException({ error: gate.reason }, 409);
    }

    // The run this project actually has, if any — read fresh, the same
    // "never cache a run file" posture OrchestratorService.runs() itself
    // takes, since a run this stale might be resumed by the very call this
    // method is about to make.
    const run = this.orchestrator.runs().runs.find((r) => r.project === project);
    if (run === undefined || (run.status !== 'running' && run.status !== 'paused')) {
      // Both "no run has ever existed for this project" and "the last run
      // already finished (done/aborted/failed)" collapse to the identical
      // uncoded 409: neither has anything a resume spawn could act on, and
      // telling them apart would tell the caller nothing it could do
      // differently — reopen the board, there is nothing here to recover.
      //
      // task-17 widened this to admit `paused`, the one status a run can
      // still leave. A paused run is the FIRST resumable shape that is not a
      // recovery: nothing went wrong, a person stopped it. The fresh-run
      // refusal below deliberately does not apply to it — a paused run is
      // never fresh (its heartbeat stopped when it finished), so it falls
      // through to the spawn without a second condition being needed.
      throw new HttpException({ error: 'no crashed or paused run to resume for this project' }, 409);
    }
    // bug-39 — a stop and a resume are opposite instructions about one run,
    // and the stop is the one a person made most recently by construction:
    // the control file has to post-date the run's own start for the field to
    // read `true` at all. Refused here as well as suppressed in the board's
    // controls, because the sweeper is not the only caller — a stale tab, a
    // hand-rolled request, or the Watchdog page in another window can all
    // still reach this method with the control gone from their own render.
    //
    // UNCODED, and not `RUN_IN_PROGRESS_CODE` for the same reason the resume
    // lock below is not: that code means "a run is alive right now", which
    // both callers treat as a silent success. This one needs a person to read it
    // — a stopped run is over, and its work is a new run's — so it must not
    // be swallowed.
    if (run.stopRequested) {
      throw stoppedRun(run.runId);
    }
    if (run.fresh) {
      // `run.fresh` is the one and only freshness number this app computes
      // (OrchestratorService.runs(), against RUN_STALE_MS) — not a second
      // threshold minted here, so this check can never drift from what the
      // strip itself is already showing as "still going."
      //
      // RUN_IN_PROGRESS_CODE is reused here rather than minting a resume-
      // specific code, on purpose: this 409 states the same fact every other
      // sender of that code states — "a run is alive for this project, right
      // now" — just reached from a different direction (this caller tried to
      // RESUME one; `orchestrate()`'s two locks refuse callers trying to
      // START one). Two codes for one fact is precisely the drift
      // RUN_IN_PROGRESS_CODE's own doc comment (shared/types.ts) exists to
      // rule out, and every caller already treats the code identically —
      // "the run recovered on its own, nothing to do here" — so there is
      // nothing for a second code to distinguish even if one existed.
      throw new HttpException(
        {
          error: `run ${run.runId} is alive (last heartbeat ${run.updatedAt}) — nothing to resume`,
          code: RUN_IN_PROGRESS_CODE
        },
        409
      );
    }

    // #17 (plan amendment 2) — `POST /api/trackers/sync` refuses `off` under a paused or running run, but a hand-edited settings file can still turn the
    // repo off, and a resumed driver's first act is to re-claim through the item routes, which refuse. Refused here, after the alive check and before the
    // resume lock below, so a refused resume consumes no lock and spawns nothing — the watchdog reads it as a refusal like any other.
    const syncOff = await this.poller.syncOffBlock(project);
    if (syncOff !== null) throw new HttpException({ error: syncOff }, 409);

    // bug-19 — the resume LOCK, and the one refusal in this method that is
    // taken rather than merely decided.
    //
    // Everything above this line is a check: `run.fresh` refuses a run that
    // is still alive, and nothing refused a SECOND resume of a crashed one.
    // That is not a hole a further check could close, because the fact being
    // checked does not change fast enough: a resumed session takes ~90s to
    // reach its first `heartbeat`, so for that whole window every arriving
    // call re-reads the identical stale run file and every one spawns. Three
    // sessions inside ten seconds is what it looked like on
    // run-20260905-113818, and they were harmless only because a spend limit
    // killed all three ~600ms in.
    //
    // The lock cannot see a resume this app never asked for (the dashboard's own session-resume): the driver lease in `orchestrate.mjs` leaves one driver of
    // those.
    //
    // Three properties, none of them optional:
    //
    // **Synchronous.** The check and the stamp sit in one run of the event
    // loop, before the next `await` below — a lock taken after an await is
    // not a lock, it is a check every concurrent caller passes. That is
    // precisely what `noteBoardResume` (called from the controller, after
    // `await this.agents.resume(...)` returns) could never fix from where it
    // stands, and why the fix lives here rather than beside it.
    //
    // **On the shared path.** Both origins funnel through this method — the
    // board's click and the sweeper's own `spawn()` — so the sweeper obeys
    // the same lock a person does without a second expression of it
    // anywhere. What the sweeper does with the refusal is its own business
    // (no `failed` line, neither counter moved, grace re-stamped — #268): a
    // refused spawn started no session, and this refusal says one is already
    // on its way, so it is "not yet" rather than a failure.
    //
    // **`RUN_STALE_MS`, not a new number.** The question is "is a resume
    // session believed to be alive in this run", and this app computes
    // liveness exactly once. A resumed session that has not heartbeated in
    // fifteen minutes is dead by the app's own definition, and a second
    // resume is then the right answer.
    //
    // Not `RUN_IN_PROGRESS_CODE`, unlike the `run.fresh` refusal just above:
    // that code means "a run is alive for this project, right now", which is
    // false here — the run is crashed (or paused) and a resume is on its way
    // to it. Both of this endpoint's callers treat that code as a silent
    // success ("the run recovered under this very click"), which is exactly
    // the wrong reaction to being told to wait. It carries its own code,
    // `RESUME_LOCKED_CODE` (#268), because the watchdog has to tell "wait"
    // apart from "refused": its grace is shorter than this lock, so its own
    // retry lands here, and counting that as a refusal stood runs down after
    // one real attempt. The board reads no code here and shows the sentence.
    const entry = this.watchdogState.upsert(run.runId, run.project);
    const now = Date.now();
    // `entry.project === run.project` as well as the stamp: entries are keyed
    // by `runId` alone, and a runId is a timestamp to the second
    // (`run-YYYYMMDD-HHMMSS`), so two projects whose runs started in the same
    // second share one entry. That collision has always mis-attributed the
    // sweeper's bookkeeping; without this clause it would newly refuse a
    // perfectly legitimate resume of the OTHER project for up to RUN_STALE_MS,
    // which is a collision upgraded from a wrong number into a wrong answer.
    if (entry.project === run.project && entry.resumeSpawnAt !== null && now - Date.parse(entry.resumeSpawnAt) < RUN_STALE_MS) {
      const ageSec = Math.round((now - Date.parse(entry.resumeSpawnAt)) / 1000);
      throw new HttpException(
        {
          error:
            `a resume for run ${run.runId} was already started ${ageSec}s ago — a resumed session takes about ` +
            'ninety seconds to reach its first heartbeat, so this run will keep reading crashed for a while yet. ' +
            'Two --resume sessions on one run.json both stage-write and both end in a merge to main.',
          code: RESUME_LOCKED_CODE
        },
        409
      );
    }
    const stamp = new Date(now).toISOString();
    entry.resumeSpawnAt = stamp;

    try {
      return await this.spawnResume(readAgentsConfig(), project, run, origin, status, driver);
    } catch (e) {
      // Cleared, not kept, when the spawn started no session: holding the lock
      // through a dashboard that was briefly down would silence the board's
      // only resume control for a full RUN_STALE_MS. Kept when nobody can say
      // (#877): a call that timed out may well have started the driver, and a
      // second one beside it is the double merge this lock exists for. Only OUR
      // stamp is cleared — a later caller that took the lock in the meantime
      // (possible once this method has awaited) owns a live session this one
      // knows nothing about.
      if (entry.resumeSpawnAt === stamp && !spawnOutcomeUnknown(e)) entry.resumeSpawnAt = null;
      throw e;
    }
  }

  /**
   * The second half of `resume()` — everything from the dashboard lookup to
   * the spawn, split out for one reason only: it is the whole of what the
   * resume lock above wraps in a `try`, and inlining it would put a
   * forty-line `try` block around code whose own error handling is already
   * three deep.
   */
  private async spawnResume(
    cfg: AgentsConfig,
    project: string,
    run: Pick<OrchestratorRun, 'runId' | 'status' | 'driver' | 'startedAt' | 'unpausedAt'>,
    origin: 'watchdog' | 'board',
    status: AgentsStatus,
    driver?: DriverAccount
  ): Promise<AgentDispatchResult> {
    const dirName = (await this.dashboardStatus.projectMap(cfg)).get(project);
    if (dirName === undefined) {
      // The same TTL-race guard orchestrate() and dispatch() both carry:
      // projectDispatchGate's visibility check and this lookup read the same
      // cache, and only a TTL expiry between the two reads reaches here.
      // Refuse rather than derive a dirName from the path — see the "cannot
      // be dispatched to" invariant this exists to uphold a second time.
      throw new HttpException({ error: 'the dashboard cannot see this project' }, 409);
    }
    const account = await this.resumeAccount(cfg, run, driver);

    // The control file as it stands right before the spawn goes out (#877), for two reasons. The stop check at the top of `resume()` ran several dashboard
    // calls ago, and a Stop written since is somebody asking for this run to END: refused here in the same words. And the request read here is the only one
    // the clean-up below may remove. No `await` sits between this read and the request leaving.
    const request = readPauseRequest(project);
    if (stopRequestEffective(request, run)) throw stoppedRun(run.runId);

    const result = await this.spawn(cfg, {
      project: dirName,
      // The whole of what a caller — board or sweeper alike — can ever make
      // this session do. See RESUME_PROMPT's own comment for why there is
      // nothing here to validate: unlike orchestrate's ids/mergeMode, no
      // field of the request body ever reaches this string.
      prompt: RESUME_PROMPT,
      name: resumeSessionName(project, origin),
      // 'auto', clamped to the ceiling — the identical trade orchestrate()
      // and plan() both document for an unattended session (see plan()'s
      // `defaultMode`): a lower rung refuses calls that the session then works
      // around while still reporting success, and asking for the most a host
      // allows is how a convenience becomes an incident. No effort/remoteControl: a resume is not a new
      // choice about how to run the queue, it is the SAME run picking up where
      // its own heartbeat stopped, so there is no new preference to express
      // here — and the request body's `model` is still never read.
      permissionMode: clampMode('auto', status.spawnMaxPermission),
      // But the model is NOT omitted (#640). Omitting it does not mean "the
      // same model as before": the dashboard's argv then carries no
      // `--model`, so the resumed driver ran on the host CLI's own default —
      // the silent downgrade DEFAULT_MODEL exists to prevent. The run file
      // records no model, so there is no earlier choice to repeat, and
      // DEFAULT_MODEL — what a board-started run with no pick ran on — is the
      // closest truthful value. A resume is home-only (readAgentsConfig()), so
      // the home rule is the one that applies.
      model: DEFAULT_MODEL,
      ...(account === null ? {} : { account })
    });

    // task-17. Two conditions, and the STATUS one is the load-bearing half:
    //
    // **Only for a `paused` run.** A crashed run's request has never been
    // seen by anything — the run died before reaching a dispatch gate, and
    // the watchdog that resumes it does not read this file at all (design
    // §4.4). The resumed session is what honours it, at its first gate, by
    // exiting `6`. Clearing it here for a crashed run would delete a request
    // that is still fully effective and that nobody has acted on, and the
    // resumed session would then drain the whole queue against an explicit
    // pause somebody asked for — the exact outcome this feature exists to
    // prevent, reached through the automation that is on by default. §4.3's
    // own "tidiness, not correctness" argument holds ONLY for the paused
    // case, because that is the only one where an `unpause` is coming to
    // retire the request anyway: a crashed run's resumed session takes
    // `recovery.md`'s `running` path, which heartbeats and never unpauses,
    // so nothing else would ever retire it.
    //
    // **After the spawn, never before it.** A spawn that threw leaves the
    // request in place, which is what keeps the board drawing the run as
    // paused for a resume that never started.
    //
    // For the paused case it is genuinely tidiness: `unpause` retires the
    // request by moving `unpausedAt` past its `requestedAt`, on both sides
    // of the predicate. Clearing it here only stops `status` and the board
    // reporting a pause that is already being undone, in the minute or two
    // before that session gets there. Swallowed, therefore: a failure to
    // delete a file must not turn a successful resume into an error the
    // caller sees, when the thing that matters has already happened.
    //
    // **Only the request read before the spawn** (#877). One file holds both
    // kinds, and the spawn takes up to ten seconds: a Stop written meanwhile
    // overwrote the pause, and an unconditional delete threw that Stop away,
    // so the run somebody had just ended went on draining.
    if (run.status === 'paused' && request !== null) {
      try {
        clearPauseRequest(project, run, controlHome(), request);
      } catch {
        /* see above — the unpause is the real retirement */
      }
    }
    return result;
  }

  /**
   * `POST /api/agents/pause` (task-17) — record that the board wants this
   * project's run to stop at its next item boundary, or withdraw that
   * request.
   *
   * The one POST in this file that never calls the dashboard, and the one
   * that is deliberately INDEPENDENT of `BM_AGENTS`. Both follow from what a
   * pause actually is: a fact written to this machine's own disk about a run
   * that is already going. There is no session to spawn, so there is nothing
   * `BM_AGENTS` could be gating — and gating it anyway would mean a run
   * started while agents were on could never be stopped after somebody
   * turned them off, which is the exact moment a person is most likely to
   * want to stop it.
   *
   * It lives here rather than under `/api/orchestrator/` for the reason
   * `watchdog/config` does: that controller is documented as a READ-ONLY
   * view of the run-state directory, and this route writes. `agents/` is
   * where the guarded, state-changing routes live, and `SameOriginPostGuard`
   * is already wired across all of them — a write reachable by a
   * cross-origin form post is exactly what that guard exists to prevent.
   *
   * Synchronous by nature: nothing here awaits a third process.
   *
   * The returned `pauseRequested` is RE-DERIVED from what landed on disk
   * rather than echoed back from the request — a confirmation, not an
   * acknowledgement. It is the same predicate the runs payload uses, so a
   * request the predicate would refuse for any reason answers `false` here
   * rather than claiming a pause the run will never see.
   *
   * **A stop is final, in both directions here.** Over a stop this run must
   * act on, a pause and a cancel are both a 409 and the file stays as it is:
   * the request that wrote the stop has already spawned the abort session,
   * and a pause pressed in another tab must not make an ended run read as
   * running. The rule itself is the two writers' (`EffectiveStopError`), so
   * a stop an older run left behind blocks nothing. A control file that is
   * there and cannot be read may hold a stop, so it is a 503 and stays too.
   */
  pause(project: string, cancel: boolean): PauseResult {
    // Read fresh, the same never-cache-a-run-file posture `resume()` above
    // takes: the runId this request gets pinned to has to be the run that is
    // actually going right now, not one this process saw a minute ago.
    const run = this.orchestrator.runs().runs.find((r) => r.project === project);
    if (run === undefined || run.status !== 'running') {
      // `running` only, fresh or stale alike — pausing a run whose heartbeat
      // has stopped is exactly what a person watching a crashed-looking strip
      // wants, and that run may still be minutes into a `claude -p` child.
      // Every other status is refused with one uncoded message, for the same
      // reason `resume()` collapses its own two cases: nothing the caller
      // could do differently distinguishes them. A run that is already
      // `paused` is refused here too — there is nothing left to ask it.
      throw new HttpException({ error: 'no running run to pause for this project' }, 409);
    }

    try {
      if (cancel) clearPauseRequest(project, run);
      else writePauseRequest(project, run);
    } catch (e) {
      if (e instanceof EffectiveStopError) throw new HttpException({ error: STOP_IS_FINAL }, 409);
      if (e instanceof ControlFileUnreadableError) throw new HttpException({ error: e.message }, 503);
      throw e;
    }
    return { pauseRequested: pauseRequestEffective(readPauseRequest(project), run) };
  }

  /**
   * `POST /api/agents/stop` (bug-39) — record that a person ENDED this run,
   * and then try to end it.
   *
   * **Two outcomes, and only the first is guaranteed.** Writing the control
   * file is the fact; spawning `--abort` is an attempt at the consequence. A
   * gate refusal or a spawn failure is therefore NOT an error status here:
   * the request is already on disk, the sweeper is already standing down on
   * it, and `abort` will already take the lease on the strength of it — so
   * the honest answer is a 200 saying what did and did not happen, plus the
   * one command a person can run instead. Returning a 5xx would tell a
   * caller the stop did not land when the half that matters did.
   *
   * It is `pause()`'s sibling in every other respect but one — the gate admits
   * a `running` run, fresh or stale alike (a stale one is the case this whole
   * bug is about), AND a `paused` one (#305), which pause has nothing to ask
   * of. Same independence from `BM_AGENTS`: recording the
   * fact must work on a machine whose launcher is off, and the spawn half
   * simply does not happen there. What it does NOT share is the `cancel`
   * direction (bug-53): a stop has already happened by the time this method
   * returns, so there is nothing to withdraw, and the controller refuses
   * `cancel: true` before this method is reached.
   *
   * **Why this is not `pause` with a flag.** A pause is read at two dispatch
   * gates and deliberately cannot strand half-finished work; a stop refuses
   * every transition and is allowed to abandon a worktree, because a person
   * decided the run should end rather than finish its item. Widening pause
   * would make every pause do the second thing. Two keys, one file.
   */
  async stop(project: string): Promise<StopResult> {
    // Read fresh, the same posture `pause()` takes and for the same reason:
    // the runId this request is pinned to has to be the run going right now.
    const run = this.orchestrator.runs().runs.find((r) => r.project === project);
    if (run === undefined || (run.status !== 'running' && run.status !== 'paused')) {
      // `running`, fresh or stale alike — a stale `running` run is exactly the
      // shape bug-39 was filed about (a killed driver leaves one for fifteen
      // minutes), so `fresh` is deliberately not part of the gate.
      //
      // `paused` too (#305). Its driver has exited, but the run has not
      // ended: it still holds claims, `orchestrator:queued` labels on the
      // entries it never reached, and any parked worktrees — exactly what an
      // abort clears. Refusing it left two exits, Resume-then-Stop (a driver
      // session spent only to tear the run down) or a hand-typed `--abort`.
      // The stop written here is also the fence against the paused run's own
      // Resume: `resume()` refuses on it below, `RunControls` drops Resume on
      // `stopRequested`, and `orchestrate.mjs unpause` refuses it too — the
      // one that matters, because an unpause stamps `unpausedAt` past the
      // stop's `requestedAt` and would silently cancel it.
      //
      // Every other status is refused with one uncoded message: a run that is
      // `done`, `aborted` or `failed` has already ended.
      throw new HttpException({ error: 'no running or paused run to stop for this project' }, 409);
    }

    writePauseRequest(project, run, new Date(), controlHome(), 'stop');
    // RE-DERIVED from what landed on disk, never echoed back from the
    // request — the confirmation-not-acknowledgement rule `pause()` follows.
    const stopRequested = stopRequestEffective(readPauseRequest(project), run);

    // AFTER the stop is on file, so a sweep that fails — or throws past its own
    // guard — can never cost the stop itself; BEFORE the abort spawns, so the
    // label stops advertising the plan within this request rather than when
    // that session gets round to its own sweep.
    const unqueueFailed = await this.unqueue(project, run);

    const { abortSession, abortRefused } = await this.spawnAbort(project);
    return { stopRequested, abortSession, abortRefused, ...(unqueueFailed.length > 0 ? { unqueueFailed } : {}) };
  }

  /**
   * The stop's server-side queue sweep (the orchestrator:queued spec, §3.1):
   * take `orchestrator:queued` off every queue item the run never claimed, and
   * answer the ids whose removal was refused.
   *
   * **Why the server does it, and not only the driver.** A dead driver reads
   * nothing at all, and a live one sweeps only once it reaches its own
   * `--abort`, so until then the queue would stay labelled. The server holds
   * the token and the run file's queue, so it can answer "the plan is off"
   * within one request. The spawned `--abort` repeats the sweep, which is what
   * makes a partial failure here a warning rather than a fault.
   *
   * **Never-claimed is `claim === undefined`.** An item with a claim has had
   * its label swapped for `in-progress` by the claim itself (§3.3), and one
   * that is being worked right now is not this sweep's to write to. The swap
   * does not check its own removal (`GithubSource.claim`), so a claimed item
   * can still carry the label, and this sweep neither clears nor lists it.
   *
   * **Through the item writer, never `GithubClient`.** The per-item lock and
   * the refusal mapping live in the source, and a second route to GitHub from
   * this module would be a second copy of both. A `files` project has no writer
   * and no label, so it returns before anything is asked. A tracker project that
   * is no longer registered, or whose marker cannot be used, has no writer
   * either, and its labels stay where they are without being listed (#883).
   *
   * Sequential, not parallel: every removal lands on its own item's chain
   * anyway, and one request at a time is the kinder shape against a rate limit
   * this sweep may be the thing that hits.
   *
   * **Held to one budget for the whole sweep (#708), `unqueueBudgetMs`.** The
   * abort spawns only after this returns, and each removal is bounded only by
   * the client's 10 s per-call deadline, so an unbounded loop made the delay
   * before the run actually ends grow with queue length times GitHub latency.
   * Three answers put an id on the list, and all three mean the same thing —
   * "not confirmed here, the abort's sweep will try again": a refusal, a thrown
   * error, and a removal not confirmed within the budget. On the third the
   * sweep ends: that id and every never-claimed entry after it are listed
   * without being asked, and so is any entry whose turn comes after the
   * deadline has passed. The abandoned call is NOT cancelled — it keeps running
   * on its own item's write chain and may still land after this returns. That
   * is safe because a removal is idempotent (a 404 is success) and the
   * `--abort` session repeats the sweep over `unclaimedQueueItems`; the
   * listing only means this request could not confirm it.
   */
  private async unqueue(project: string, run: OrchestratorRun): Promise<string[]> {
    const lookup = this.items.writerFor(project);
    if (lookup.kind !== 'writer') return [];

    const deadline = Date.now() + this.unqueueBudgetMs;
    const pending = run.queue.filter((entry) => entry.claim === undefined).map((entry) => entry.id);
    const failed: string[] = [];
    for (let i = 0; i < pending.length; i += 1) {
      const id = pending[i];
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        failed.push(...pending.slice(i));
        break;
      }
      const answer = await withinBudget(lookup.writer.queue(lookup.project, lookup.marker, { project, id, queued: false }), remaining);
      if (answer === 'timeout') {
        failed.push(...pending.slice(i));
        break;
      }
      if (answer !== 'ok') failed.push(id);
    }
    return failed;
  }

  /**
   * The account a resume goes out on: the one the run's driver session is on, whatever is picked now — a new pick is for new sessions, and moving a run
   * mid-drain would spend a second account's limit on work the first one started. Only a run whose driver cannot be placed takes the pick (Home's, never
   * another local entry's: the run file does not say which card launched it), and only that case reads the store, so a placed run resumes with the database
   * down. A placed run's account is named even when nothing is picked, because the dashboard's default may have changed while the run was paused. A row that
   * cannot be READ is a refusal, not a fallback: the driver may well be on another account, and the next attempt can ask again. Thrown inside
   * `resume()`'s try, so the lock is free for that attempt.
   */
  private async resumeAccount(cfg: AgentsConfig, run: Pick<OrchestratorRun, 'driver'>, known?: DriverAccount): Promise<string | null> {
    const driver = known === undefined || known.kind === 'failed' ? await readDriverAccount(cfg, run.driver?.sessionId ?? null) : known;
    if (driver.kind === 'account') return driver.id;
    if (driver.kind === 'failed') throw driver.error;
    return (await this.pickedAccount())?.id ?? null;
  }

  /**
   * The spawn half of `stop()` — split out because every failure in it is a
   * VALUE this route returns rather than an exception it propagates, and a
   * method whose whole body is one `try` reads worse than one that is.
   *
   * The gate is `resume()`'s, called rather than re-derived, for the reason
   * `resume()`'s own doc comment gives at length: an earlier hand-written
   * copy of `projectDispatchGate`'s ladder dropped four of its five rungs.
   * The difference is only in what a refusal DOES — there, a status; here, a
   * sentence in the body.
   */
  private async spawnAbort(project: string): Promise<{ abortSession: string | null; abortRefused: string | null }> {
    try {
      const status = await this.status();
      if (!status.enabled) {
        // Not an error, and not silence either: a machine with agents off can
        // still record a stop, and the person who asked deserves to be told
        // that the run will not be ended for them here.
        return { abortSession: null, abortRefused: 'agents are off on this machine — run `/backlog-orchestrate --abort` at the project root to end the run' };
      }
      const gate = projectDispatchGate(status, project);
      if (gate.control !== 'enabled') {
        return { abortSession: null, abortRefused: `${gate.reason} — run \`/backlog-orchestrate --abort\` at the project root to end the run` };
      }

      const cfg = readAgentsConfig();
      const dirName = (await this.dashboardStatus.projectMap(cfg)).get(project);
      if (dirName === undefined) {
        // The same TTL-race guard every other spawn path carries — never
        // derive a dirName from the path to route around it.
        return { abortSession: null, abortRefused: 'the dashboard cannot see this project — run `/backlog-orchestrate --abort` at the project root to end the run' };
      }

      // The one launch that goes out without the pick when the store is down: a run asked to end must end, and an abort is a few minutes on the default.
      const account = await this.pickedAccount({ homeAloneWhileDown: true });
      const result = await this.spawn(cfg, {
        project: dirName,
        prompt: STOP_PROMPT,
        name: stopSessionName(project),
        // 'auto', clamped — the trade plan()'s `defaultMode` spells out. An
        // abort removes worktrees and branches, and a lower rung refuses calls
        // the session works around while still reporting success.
        permissionMode: clampMode('auto', status.spawnMaxPermission),
        // Never omitted (#640): no `--model` means the host CLI's default — see DEFAULT_MODEL's comment in shared/agent.ts.
        model: DEFAULT_MODEL,
        ...(account === null ? {} : { account: account.id })
      });
      return { abortSession: result.sessionId, abortRefused: null };
    } catch (e) {
      // Every throw from the three awaits above lands here — an unreachable
      // dashboard, a refused spawn, a malformed answer. The control file is
      // already written, so this is information about the second outcome and
      // never a reason to fail the first.
      const message = e instanceof HttpException ? String((e.getResponse() as { error?: unknown }).error ?? e.message) : e instanceof Error ? e.message : String(e);
      return { abortSession: null, abortRefused: `${message} — run \`/backlog-orchestrate --abort\` at the project root to end the run` };
    }
  }

  /**
   * POST /api/spawn against the dashboard for an item or orchestrate launch, and the one place this app decides what that answer means — shared by
   * dispatch() and orchestrate(). Each composes a different body for a different reason (one item vs. one project's whole queue), but once that body is
   * built, the request itself and what a 2xx/4xx/5xx answer or a malformed one means are identical, so item and orchestrate launches must not multiply
   * into two slightly different tellings of the same call. `openDesktop` (`jira-dispatch.service.ts`) is the deliberate second telling: a desktop
   * hand-over, not a launch, which relays every status unchanged for the reasons its own docstring gives.
   */
  private async spawn(cfg: AgentsConfig, spawnBody: Record<string, unknown>): Promise<AgentDispatchResult> {
    return headless(await this.launch(cfg, spawnBody));
  }

  /**
   * `spawn` with the dashboard's whole answer: a headless launch's id, or `{ surface: 'desktop' }` for a body that asked for the desktop app and was
   * answered that way. Only `launchInProject` calls it directly; every other launch goes through `spawn`, whose `headless` turns a desktop answer it never
   * asked for into the unknown outcome a missing id is.
   *
   * It is also the one place that says whether a FAILED spawn may have started a session (#877), because every caller holds a reservation it must either drop
   * or keep on that answer. A non-2xx and a connection never made started nothing and throw a plain `HttpException`; everything else — a timeout, a connection
   * that dropped, a 2xx with no id — throws `SpawnOutcomeUnknown`. Both are the 502 they always were (a 4xx keeps its status).
   */
  private async launch(cfg: AgentsConfig, spawnBody: Record<string, unknown>): Promise<ItemDispatchResult> {
    const desktop = spawnBody.surface === 'desktop';
    // Only the call itself is inside the try — deliberately not the `json()`
    // read or the two `throw`s below it. Those already map their own failure
    // to a status this app chose, and pulling them in here would re-map their
    // `HttpException`s into a second, wronger one.
    //
    // Uncaught, this is bug-26: a connection reset or the 10s timeout escapes
    // spawn(), all three of its callers and a controller with no try/catch at
    // all, and — with no exception filter registered anywhere in server/src —
    // Nest answers a bare `{ statusCode: 500, message: 'Internal server
    // error' }`. That body carries no `error` key, so the client's `unwrap`
    // degrades it to `request failed (500)`: the one dashboard failure on this
    // route the reader was told nothing about, while every other one relays a
    // 502 naming the cause.
    let res: Response;
    try {
      res = await fetch(`${cfg.url}/api/spawn`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders(cfg) },
        body: JSON.stringify(spawnBody),
        signal: AbortSignal.timeout(SPAWN_TIMEOUT_MS)
      });
    } catch (e) {
      // 502 for the reason the `!res.ok` branch below already gives: nothing
      // came back, so this is an upstream fault this app cannot vouch for.
      const reason = dashboardError(e, 'the dashboard spawn call', SPAWN_TIMEOUT_MS);
      throw neverConnected(e) ? new HttpException({ error: reason }, 502) : new SpawnOutcomeUnknown(reason);
    }

    const body = (await res.json().catch(() => null)) as { sessionId?: unknown; surface?: unknown; error?: unknown } | null;
    if (!res.ok) {
      // Verbatim. The dashboard's rejections are short and specific ("too many
      // launches in flight", "unknown project: …"); paraphrasing them would
      // only lose the one detail the reader needs.
      const relayed = typeof body?.error === 'string' ? body.error : `spawn answered ${res.status}`;
      // A desktop launch's refusals are the one exception to "verbatim": the dashboard's are codes for its own form (`open failed`), and here would read
      // as the board's failure — `desktopSpawnError` says why, and relays anything it does not name unchanged.
      let error = desktop ? desktopSpawnError(res.status, relayed) : relayed;
      // The second exception: a launch refused for the account it named says WHICH account, since the person may have picked it weeks ago and the sentence alone
      // points at nothing. Never retried without the account — running on another login would spend a limit nobody chose, without a word.
      if (typeof spawnBody.account === 'string' && res.status === 409 && ACCOUNT_REFUSALS.has(relayed)) {
        const name = await this.accountName(spawnBody.account);
        if (name !== null) error = `${name}: ${relayed}`;
      }
      // The message is verbatim; the status is only within the ordinary 400-499 client-error range, which passes through unchanged. That includes a
      // dashboard 401, which means THIS server's BM_AGENTS_TOKEN is wrong, not that the browser's own request failed to authenticate — it is relayed as a
      // 401 with the dashboard's sentence all the same. Anything outside that range (a 500, a proxy's own 502/503) is an upstream fault this app cannot
      // vouch for, so it collapses to 502 instead of leaking an arbitrary code.
      const httpStatus = res.status >= 400 && res.status < 500 ? res.status : 502;
      throw new HttpException({ error }, httpStatus);
    }
    // Only a body that asked for the desktop app may come back without an id. A dashboard from before desktop launches ignores `surface` and answers a
    // bare `{ sessionId }` — a headless session really did start, so it is reported as one (and recorded by dispatch), not dressed up as a desktop launch.
    if (desktop && body?.surface === 'desktop' && typeof body.sessionId !== 'string') return { surface: 'desktop' };
    if (typeof body?.sessionId !== 'string') {
      throw new SpawnOutcomeUnknown('spawn returned no session id');
    }
    return { sessionId: body.sessionId };
  }

  /**
   * The one item at this path, or null. The allowlist runs first and is the
   * same one GET /api/items/body uses — a path outside every registered
   * backlog/ is not an item here either.
   */
  /**
   * One item by the ref a request named — a filesystem path or, since task-46,
   * a `gh:<owner>/<repo>#<n>` URN.
   *
   * A delegate and nothing else. The lookup itself belongs to the item sources:
   * "resolve against the allowlist, then scan every project" is a statement
   * about ITEM FILES, and this module holding a private copy of it was exactly
   * why a tracker item had no dispatch. Now the REF'S SHAPE picks the adapter,
   * in `ItemsService.find`, which is the same one decision `/api/items/body`
   * already made — one home, two callers.
   */
  private async findItem(requestPath: string): Promise<BacklogItem | null> {
    return this.items.find(requestPath);
  }
}
