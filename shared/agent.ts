import {
  ATTENTION_RUN_STAGES,
  CLAIM_STALE_MS,
  EXECUTE_FINISHES,
  FIX_LOOP_LIMIT_MAX,
  FIX_LOOP_LIMIT_MIN,
  MERGE_MODES,
  QUESTION_MODES,
  RUN_CLAIMED_STAGES
} from './types';
import type {
  AgentsStatus,
  BacklogItem,
  ExecuteFinish,
  FinishAction,
  FinishFlags,
  GroomItemState,
  HeadlessConfig,
  MachineHealth,
  MergeMode,
  OrchestratorRun,
  OrchestratorRunsPayload,
  PermissionMode,
  QuestionMode,
  ReviewConfig,
  ReviewEffort,
  ReviewModel,
  RunQueueItem,
  RunStage,
  SubagentDetail,
  SubagentJob,
  SubagentState
} from './types';

/**
 * agent.ts — what a card's button does, decided once for both sides.
 *
 * The server is the authority (it re-scans the file and refuses a request whose
 * action disagrees), but the board needs the same answer to label and enable a
 * button without a round trip per card. Two implementations would drift, so
 * this module lives in shared/ and both import it — the same arrangement
 * shared/types.ts already has, and shared/theme.css before it.
 */

/** What a click dispatches. Derived from the item; never chosen by the caller. */
export type AgentAction = 'groom' | 'execute' | 'capture';

/**
 * Every member of `AgentAction`, as a value — what a request body's `action`
 * is checked against.
 *
 * Exported so the controller (`agents.controller.ts`) can validate a body
 * without restating the union by hand, which is the one thing this module
 * exists to prevent: a hand-written `!== 'groom' && !== 'execute'` chain is a
 * second copy of the vocabulary, and it is exactly the copy that got missed
 * when a third action was added. `test/agents/agents-shared.test.ts` pins it against
 * the type.
 */
export const AGENT_ACTIONS: readonly AgentAction[] = ['groom', 'execute', 'capture'];

/** Is this unvalidated value one of the three actions? The type guard the
 *  controller narrows a request body's `action` with. */
export function isAgentAction(value: unknown): value is AgentAction {
  return typeof value === 'string' && (AGENT_ACTIONS as readonly string[]).includes(value);
}

/**
 * Is this unvalidated value one of the `MergeMode`s? Lives beside
 * `isAgentAction` for the identical reason: `AgentsService.orchestrate`
 * (§2.3 of the design) has to answer "absent → 'merge', valid → itself,
 * anything else → reject", and a hand-written `!== 'merge' && !== 'branch'`
 * chain is a second copy of `MERGE_MODES` — the copy that goes stale the day
 * a mode is added (`pr` was the third, and it went through here untouched). Deliberately not exported from `shared/types.ts`
 * alongside `MergeMode`/`MERGE_MODES` themselves: this file is where every
 * other request-body guard already lives, and a reader checking a body field
 * against its vocabulary should have exactly one module to look in.
 */
export function isMergeMode(value: unknown): value is MergeMode {
  return typeof value === 'string' && (MERGE_MODES as readonly string[]).includes(value);
}

/**
 * Is this unvalidated value one of the `ExecuteFinish`es? Beside `isMergeMode` for the same reason: the dispatch route, the trigger-flag parser and Settings'
 * clamp each need "absent → in-place, valid → itself, anything else → reject or clamp", and a hand-written `=== 'pr'` is a second copy of `EXECUTE_FINISHES`.
 */
export function isExecuteFinish(value: unknown): value is ExecuteFinish {
  return typeof value === 'string' && (EXECUTE_FINISHES as readonly string[]).includes(value);
}

/**
 * The one shape a recorded pull request URL may have: `https://github.com/<owner>/<repo>/pull/<n>` and nothing after the number. Anchored at both ends and
 * pinned to `https://` and the literal host, because the value is rendered as an `href` on the Runs detail sheet (spec P5) and the run file it comes from
 * is hand-editable — a lookalike host (`github.com.evil.io`), a `javascript:` URL, or a sibling path (`/issues/1`, `/pull/1/files`) must not reach a link.
 */
export const PR_URL_PATTERN = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

/**
 * Is this unvalidated value a pull request URL `PR_URL_PATTERN` accepts? A guard rather than a bare `PR_URL_PATTERN.test` because its callers hold an
 * `unknown` (a parsed run file) and the `typeof` check is half the answer; it lives beside `isMergeMode` because `sanitizeMergeFields` asks both questions of the
 * same parsed file in the same breath.
 */
export function isPrUrl(value: unknown): value is string {
  return typeof value === 'string' && PR_URL_PATTERN.test(value);
}

/**
 * Is this unvalidated value one of the two `QuestionMode`s? Sits beside
 * `isMergeMode` because it answers the identical question for the identical
 * caller — `AgentsService.orchestrate` judging a request body field — and a
 * hand-written `!== 'decide' && !== 'park'` chain would be a second copy of
 * `QUESTION_MODES`, which is the copy that goes stale.
 *
 * It carries more weight than its neighbour, though, and that is worth
 * knowing before anyone loosens it. `mergeMode` rejects an unrecognised value
 * and so does this one, but this value is written verbatim into `run.json`
 * and read back out of the archive months later, so the failure mode of a
 * too-permissive guard here is not a rejected request — it is a run file
 * claiming a mode nobody asked for.
 */
export function isQuestionMode(value: unknown): value is QuestionMode {
  return typeof value === 'string' && (QUESTION_MODES as readonly string[]).includes(value);
}

/**
 * Is this unvalidated value a fix-loop limit: a whole number on the scale `shared/types.ts` declares? One check for both sides of the route — a launch request's
 * field, where a no is a 400, and a run file's, where a no reads as the default. `Number.isInteger` answers `false` for every non-number, so `'4'` is refused
 * here rather than converted: the value ends up in a prompt and in `run.json`, and a caller that sent text has a bug worth hearing about.
 */
export function isFixLoopLimit(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= FIX_LOOP_LIMIT_MIN && (value as number) <= FIX_LOOP_LIMIT_MAX;
}

/**
 * The next step this item actually has, or null when it has none.
 *
 * **The section check runs first, and the ordering is the rule.** An
 * out-of-scope item is `terminal`, so the `status !== 'open'` line below would
 * swallow it — which is precisely what it used to do, back when that one line
 * covered both archives at once. It no longer does, and the two archives no
 * longer share a branch, because they are not the same kind of ending: a
 * `done/` item is history and genuinely has no next step, while a rejection
 * does. Reviving a rejection is `capture` — a NEW item citing the original with
 * `from: <id>`, never a move out of `out-of-scope/`, which `moveItem` refuses
 * and this does not lift. The old shared branch read as one rule and was two,
 * and the second one was wrong.
 *
 * Ideas go to groom unconditionally (grooming is what promotes them; `groomed`
 * is null for them by construction). Bugs and tasks turn on the groomed
 * derivation alone, which is exactly the condition backlog-execute refuses to
 * work without: a bug whose Fix still reads "unknown" gets groomed first.
 *
 * Refactors reach the same answer as ideas without a branch of their own, and
 * that is deliberate rather than an oversight: `groomed` is null for them too
 * (see deriveGroomed), so `groomed === true` is false and the return is
 * 'groom'. Adding `|| section === 'refactors'` to the line above would read as
 * a rule and encode none — the null derivation is the rule, and every future
 * section that has no groomed state inherits it for free. Note this is NOT the
 * same shape as composePrompt in server/src/agents/prompt.util.ts, which does
 * name refactors explicitly: there the fall-through led somewhere wrong (the
 * task fallback), so the branch had to be widened.
 */
export function deriveAction(item: BacklogItem): AgentAction | null {
  // Nothing about the item's SOURCE is asked here, and that is the whole of
  // what task-46 changed (the dispatch lift).
  //
  // Task-45 opened this function with `if (item.source !== 'files') return
  // null`, because a spawned session would have run the file-writing skills
  // against a project with no item files. Phase 3 is what made that false: the
  // skills detect a tracker project from its own committed marker and write
  // through the API instead, the claim protocol gives a tracker item a `started`
  // for `progressBlock` to read, and `ItemsService.find` resolves a URN to the
  // same `BacklogItem` a files path resolves to. A tracker item now has exactly
  // the next steps a files item has, derived from exactly the same three facts
  // below.
  //
  // The orchestrator followed one phase later (task-47, phase 4a) and this
  // function is untouched by that too: `projectIsFiles` and
  // `AgentsService.orchestrate`'s own refusal are both gone, and what replaced
  // them is `resolveIds` learning the tracker vocabulary. So the historical
  // note worth keeping is only this — a rule about a PROJECT never belonged on
  // a function that is handed an ITEM, which is why task-46 stated it twice
  // rather than restoring the line that had done both jobs at once.
  if (item.section === 'out-of-scope') return 'capture';
  if (item.status !== 'open') return null;
  if (item.section === 'ideas') return 'groom';
  return item.groomed === true ? 'execute' : 'groom';
}

/**
 * The word on every control, keyed by action rather than chosen by a ternary.
 *
 * A record, not `action === 'execute' ? … : 'groom'`, and the difference is
 * the compiler: every label happens to equal its own action string today, so
 * the record buys exactly one thing — a fourth action cannot be added without
 * someone deciding what it says. The ternary silently labelled everything that
 * was not `execute` as `groom`, which is how a third action would have shipped
 * reading as the wrong word.
 */
const ACTION_LABEL: Record<AgentAction, string> = {
  groom: 'groom',
  execute: 'execute',
  capture: 'capture'
};

/**
 * The button's word: one of the three actions, and nothing else.
 *
 * An idea used to read `groom → task`, on the reasoning that grooming *moves*
 * it out of the column you clicked in and the label should warn about that.
 * Dropped: the destination is the groom skill's business, not the button's, and
 * spelling it out on one of four columns made the control look like two
 * different actions when it is one. What grooming does to the file differs by
 * section already — a bug is groomed in place and stays a bug, an idea is
 * promoted — and the label was the only place claiming otherwise.
 *
 * `item` is still in the signature: the caller passes the item it is labelling
 * either way, and a label that varies by section is a change away rather than
 * a signature change away at every call site.
 */
export function actionLabel(_item: BacklogItem, action: AgentAction): string {
  return ACTION_LABEL[action];
}

/** Lowest to highest. Order is the whole meaning — do not sort this. */
export const PERMISSION_LADDER: readonly PermissionMode[] = ['plan', 'acceptEdits', 'auto', 'bypassPermissions'];

/**
 * The `--model` names the dashboard's spawn accepts, mirroring its
 * `server/lib/spawn.ts` MODELS verbatim. Duplicated rather than fetched: the
 * dashboard publishes neither list on its `/api/health`, and adding a
 * round trip per sheet open to learn four strings that change once a year is
 * the wrong trade. PERMISSION_LADDER above is duplicated on the same terms.
 *
 * Order is display order, not a ladder — nothing here is clamped, so unlike
 * PERMISSION_LADDER this array may be reordered freely.
 */
export const MODELS: readonly string[] = ['opus', 'sonnet', 'haiku', 'fable'];

/**
 * The model a spawn gets when the caller names none. A bare `claude -p` takes the host CLI's own default, which was Sonnet on this machine — so "no
 * choice" silently meant a cheaper model than the one the board's runs are meant to use. Applied by `AgentsService` at every home spawn site — dispatch/launch
 * and orchestrate when the request names no valid model, resume and abort always (#640); the skill's dispatch
 * lines and the reviewer agent carry the same value literally, since neither can import from here; test/agents/default-model.test.ts holds them to it.
 */
export const DEFAULT_MODEL = 'opus';

/** Mirrors the dashboard's EFFORTS. Lowest to highest, for the reader's sake
 *  only — see MODELS on why neither list is clamped against. */
export const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * A value from `list`, or undefined for anything else — including the empty
 * string the "default" option submits.
 *
 * Undefined is the whole point: the caller spreads the result into the spawn
 * body, `JSON.stringify` drops an undefined value, and the dashboard omits the
 * flag from its argv when the field is missing. So "no pick" and "a name this
 * build has never heard of" both land on the CLI's own default rather than on
 * a guess.
 *
 * Dropped, not rejected. Unlike `clampMode` there is no ladder to clamp along,
 * and unlike `action` there is nothing in the item file to check against — a
 * model name is neither more nor less privileged than another. Rejecting would
 * only make this app the thing that breaks the day the dashboard learns a
 * fifth model, which is exactly the drift these duplicated lists invite.
 */
export function pickFrom(want: unknown, list: readonly string[]): string | undefined {
  return typeof want === 'string' && list.includes(want) ? want : undefined;
}

/**
 * The modes a launch may actually ask for. A null ceiling means we never read
 * one (the dashboard was unreachable), and the safe reading of "unknown
 * ceiling" is the floor, not the top.
 */
export function modesUpTo(ceiling: PermissionMode | null): PermissionMode[] {
  if (ceiling === null) return ['plan'];
  const i = PERMISSION_LADDER.indexOf(ceiling);
  // An unrecognised ceiling string is a dashboard newer than this client:
  // treat it as the floor rather than guessing where it sits on the ladder.
  return i === -1 ? ['plan'] : PERMISSION_LADDER.slice(0, i + 1);
}

/**
 * Clamp a requested mode to the ceiling. Takes a `string`, not a
 * `PermissionMode`, because its whole job is to be the place an unvalidated
 * value from a request body becomes a valid one.
 *
 * A naive search of the truncated `allowed` array alone cannot distinguish
 * "mode we do not recognise" from "mode we recognise but the ceiling forbids".
 * Both yield -1 with indexOf, but they need different answers: junk goes to
 * the floor, while a legitimate-but-too-high request belongs at the ceiling.
 * Consult the full PERMISSION_LADDER to tell them apart.
 */
export function clampMode(want: string, ceiling: PermissionMode | null): PermissionMode {
  const allowed = modesUpTo(ceiling);

  if (allowed.includes(want as PermissionMode)) {
    return want as PermissionMode;
  }

  const fullIndex = PERMISSION_LADDER.indexOf(want as PermissionMode);

  if (fullIndex === -1) {
    return allowed[0];
  }

  return allowed[allowed.length - 1];
}

/**
 * What the board should do with this item's dispatch control, and why.
 *
 * The three cases are not three severities of the same thing — they are two
 * genuinely different kinds of "no", and the UI owes them different answers:
 *
 *  - `hidden` — an ENVIRONMENT-level block: dispatch is off, the dashboard is
 *    unreachable, it has no `CLAUDE_BIN`, its remote answers are off. None of
 *    those is about this card, none is fixable from the board, and all four
 *    are true of every card at once. A disabled control on all forty of them
 *    is noise the reader cannot act on, so the control is not rendered at all.
 *    This is also what makes the promise the spec and `.env.example` both
 *    make — with `BM_AGENTS` off the board "renders exactly as it does today"
 *    and "shows no dispatch buttons" — literally true.
 *  - `disabled` — a PER-ITEM block: the dashboard cannot see this item's
 *    project. That one IS about this card, it is usually fixable (open a
 *    session there, or raise the dashboard's `LOOKBACK_HOURS`), and it names a
 *    path, so a control that states the reason is worth more than silence. It
 *    is precisely the behaviour chosen when the lookback limit was accepted
 *    rather than worked around. "Usually", because a caller reading a status
 *    it fetched some time ago cannot tell a project the dashboard genuinely
 *    cannot see from one whose absence is only news to its own stale copy of
 *    the list — which is why the wording below states the absence as fact and
 *    the lookback as a likelihood, and why the board now re-asks on a click
 *    instead of swallowing it (bug-13).
 *  - `enabled` — nothing is in the way.
 *
 * Ordered most-fundamental first so the reason names the thing to fix rather
 * than a symptom of it: with BM_AGENTS off there is nothing to say about
 * reachability.
 */
export type DispatchGate = { control: 'enabled' } | { control: 'hidden'; reason: string } | { control: 'disabled'; reason: string };

/** A usage figure older than this reads as no usage, its age still shown. Lives here so the server's cache and a client that draws the age agree on one number. */
export const USAGE_FRESH_MS = 10 * 60_000;

/**
 * The one reading of "a launch could go there now", as a dot tone for `ui/Dot` — every surface that draws a machine's health draws it from this, so two dots
 * for one machine can never disagree. It replaced `dispatchDotTier` and `dispatchHealthy` (client/src/components/settings/DispatchStatus.tsx), whose
 * three-colour dot was blind to `spawnAvailable`: a dashboard with no `CLAUDE_BIN` drew green while every launch to it was a 404.
 *
 * Four rungs, checked in `environmentBlock`'s order so the first one that fails is also the first thing worth fixing:
 *  - `null` (a quiet dot): no answer yet, or dispatch is off. Neither names a fixable dashboard setting, and off wins over everything below it.
 *  - `'crashed'`: dispatch is on but the dashboard did not answer.
 *  - `'paused'`: it answered but cannot take a launch — no `CLAUDE_BIN`, or remote answers off.
 *  - `'live'`: all four are true.
 */
export function dispatchDotTone(h: Pick<MachineHealth, 'enabled' | 'reachable' | 'remoteAnswer' | 'spawnAvailable'> | null): 'live' | 'paused' | 'crashed' | null {
  if (h === null || !h.enabled) return null;
  if (!h.reachable) return 'crashed';
  if (!(h.spawnAvailable && h.remoteAnswer)) return 'paused';
  return 'live';
}

/**
 * The four ENVIRONMENT-level dispatch blockers — dispatchGate's `hidden`
 * ladder, with its one item-specific line (project visibility) left out.
 * None of these four ever reads an item: BM_AGENTS off, the dashboard
 * unreachable, no `CLAUDE_BIN`, remote answers off are all true of every
 * card/project at once or none of them, which is exactly dispatchGate's own
 * definition of `hidden` above.
 *
 * Extracted into its own function so a caller with no `BacklogItem` at all
 * can run these same four checks without either widening dispatchGate's
 * signature (its fifth line is genuinely item-shaped — `item.projectPath` —
 * so a plain `projectPath: string` parameter would only fit four of its five
 * lines) or re-deriving them by hand. The second path is not hypothetical:
 * an earlier version of `AgentsService.orchestrate()`
 * (server/src/agents/agents.service.ts) did exactly that — reimplemented
 * only the project-visibility line and silently dropped these four — so an
 * unreachable dashboard produced a flatly wrong "cannot see this project"
 * refusal, and a dashboard with no `CLAUDE_BIN` or remote answers off let an
 * actual spawn request through that this ladder would have refused before
 * any outbound call. `projectDispatchGate` below is this function's one
 * caller now (`dispatchGate` and `orchestrate()` both go through it in
 * turn), so there is exactly one place these four conditions and their
 * wording live.
 */
export function environmentBlock(status: AgentsStatus): string | null {
  if (!status.enabled) {
    return 'dispatch is off — set BM_AGENTS=on for the API';
  }
  if (!status.reachable) {
    return `dashboard unreachable${status.error ? `: ${status.error}` : ''}`;
  }
  if (!status.spawnAvailable) {
    return 'the dashboard has no CLAUDE_BIN configured';
  }
  if (!status.remoteAnswer) {
    return 'remote answers are off in the dashboard';
  }
  return null;
}

/**
 * The per-PROJECT half of `dispatchGate` — the same environment ladder plus
 * the one project-visibility check, keyed on a project path directly rather
 * than a whole `BacklogItem`. `dispatchGate` below is one caller (it merely
 * supplies `item.projectPath`); `AgentsService.orchestrate()`
 * (server/src/agents/agents.service.ts) and the board's own toolbar
 * Orchestrate button (`client/src/components/board/BoardView.tsx`) are the
 * other two — a project-scoped control, unlike a per-item one, never has a
 * `BacklogItem` to hand `dispatchGate` in the first place.
 *
 * Hoisted here in Task 13's fix round 1 after a review found THREE
 * independent copies of this exact reason string: `dispatchGate` below,
 * `orchestrate()`'s own inline check, and BoardView's toolbar gate. All
 * three agreed verbatim at the time, but that is exactly the drift class
 * `environmentBlock` above was hoisted to prevent one level down — its own
 * doc comment tells that story (`orchestrate()` once reimplemented only ONE
 * of dispatchGate's five lines and silently dropped the other four). Three
 * copies of the fifth line is the same failure shape one level up: one
 * implementation, three callers, one reason string, so a wording change can
 * never land in one copy and not the other two.
 *
 * The block itself is accepted, not worked around. The dashboard's `POST /api/spawn` takes a `dirName` it resolves against the projects active inside its
 * `LOOKBACK_HOURS`, so a quiet repo has no key to send, and teaching that app to take an absolute path would widen the widest write surface it has. So never
 * derive a `dirName` from a path. The compare is a raw string compare and not a realpath one, because the board runs this in a browser, which has no
 * filesystem to resolve a symlink with, and the two sides must not answer differently. The price: a registered project whose path reaches its git root
 * through a symlink can stay disabled with a live session in it, if the dashboard's recorded path and the registry's do not match byte for byte.
 */
export function projectDispatchGate(status: AgentsStatus, projectPath: string): DispatchGate {
  const blocked = environmentBlock(status);
  if (blocked !== null) {
    return { control: 'hidden', reason: blocked };
  }
  if (!status.projectPaths.includes(projectPath)) {
    return {
      control: 'disabled',
      /*
       * bug-13: the first clause is what the caller KNOWS — this path is not
       * in the `projectPaths` list it is holding — and the second is only the
       * usual explanation for that. The wording used to assert the lookback
       * as fact, which turned a status a browser tab had held for a while
       * into confidently wrong advice: it sent people to open a session in a
       * repo that already had one, for a project the dashboard could see
       * perfectly well. Every reader of this string is one step removed from
       * the dashboard's own answer (a cached project map here, a tab's copy
       * of it there), so none of them can promote the likelihood to a fact.
       */
      reason: `the dashboard does not list ${projectPath} — most likely no Claude session there inside its LOOKBACK_HOURS`
    };
  }
  return { control: 'enabled' };
}

/**
 * May this browser offer a Resume control for a run in `projectPath`, and if
 * it renders one disabled, why (task-17).
 *
 * The ENVIRONMENT half only — `projectDispatchGate` re-expressed in the
 * vocabulary the two Resume surfaces consume. It is a hoist, not a new rule:
 * these exact three lines lived inline in `BoardView.tsx` where the crashed
 * strip's Resume button was the only caller, and the Runs view's detail pane
 * needs the identical answer for a `paused` run. Two hand-written copies of a
 * gate that merely AGREE is the failure `watchdogStoodDown`'s own doc comment
 * records — a whole branch shipped with two expressions and two prose
 * sentences that agreed, and widening one of them left every test green.
 *
 * The mapping it performs, and why it is not just `DispatchGate`:
 * `hidden` → no control at all (`canResume: false`), because the environment
 * ladder means the dashboard cannot spawn anything for anyone, and a disabled
 * button explaining that on a run strip would be noise. `disabled` → the
 * control still renders, greyed, with the reason — that is the
 * project-visibility block alone, the one answer that can be silently stale
 * (bug-13), so it must stay visible for the reader to act on.
 *
 * The WATCHDOG half is deliberately not folded in. `watchdogStoodDown`
 * answers "will the automation resume this run instead of the human", which
 * is the crashed strip's question and only its own: a paused run was never a
 * watchdog subject (the sweeper walks `running` runs), so the paused
 * surfaces ask this gate and nothing else. Folding the two together would
 * make a paused run's Resume button depend on a watchdog state that has
 * nothing to say about it.
 */
export function resumeGate(status: AgentsStatus | null, projectPath: string): { canResume: boolean; blockedReason: string | null } {
  // A status that has not landed yet is an unknown, not a block: render
  // nothing rather than a disabled control whose reason we cannot state.
  if (status === null) return { canResume: false, blockedReason: null };
  const gate = projectDispatchGate(status, projectPath);
  return {
    canResume: gate.control !== 'hidden',
    blockedReason: gate.control === 'disabled' ? gate.reason : null
  };
}

/** `item.projectPath` is the one item-shaped input `projectDispatchGate`
 *  needs; every other line of the gate is already project-scoped. Signature
 *  and behaviour unchanged by the Task 13 fix round 1 hoist above — every
 *  existing caller and test keeps reading exactly the same answer for
 *  exactly the same inputs. */
export function dispatchGate(item: BacklogItem, status: AgentsStatus): DispatchGate {
  return projectDispatchGate(status, item.projectPath);
}

/**
 * Why this item cannot be dispatched right now, or null when it can.
 *
 * The same decision as `dispatchGate`, flattened for the two callers that only
 * ever refuse — the launch sheet's re-check and the server's own — because
 * hidden-versus-disabled is a rendering question and neither of them renders
 * anything. Derived from `dispatchGate` rather than repeating the ladder, so
 * one ordering and one set of wordings serves the board, the sheet and the API.
 */
export function dispatchBlock(item: BacklogItem, status: AgentsStatus): string | null {
  const gate = dispatchGate(item, status);
  return gate.control === 'enabled' ? null : gate.reason;
}

/**
 * Why an orchestrator run forbids dispatching this item right now, or null when none does. The fourth kind of dispatch block, and the only one reading
 * something other than an item file and a dashboard status — a run works each item in its own worktree, so the copy of that item on `main` looks untouched and
 * the claim exists only in the run payload. The project, id and freshness lookup is done here rather than in each caller, because those few lines are exactly
 * what a second copy gets subtly wrong.
 *
 * It filters on `fresh`, not on `status === 'running'`. A crashed run may still hold a worktree, but recovering it is `--resume`'s and `--abort`'s job, and
 * cards dead until someone runs one of those are a worse failure than the double dispatch this prevents. The rule is per question: a claim about one item is
 * freshness-gated, a count of what the runs are doing is not (the Runs page still draws a crashed run).
 *
 * `starting` is required, with no `[]` default, so that the compile error at each call site makes the next caller decide (bug-21: every caller was blind to
 * it in the same way). Its block is project-wide on purpose: a `StartingRun` names no items, and even the launch's `ids` would not help, since what the run
 * queues is decided minutes later inside the spawned session. A wrong allow costs a second execution; a wrong block costs a wait until the run file lands.
 *
 * `runs` is the payload shape `GET /api/orchestrator/runs` answers with, which is what both callers already hold: the board from `useOrchestratorRuns`, the
 * server from `OrchestratorService.runs()`. `starting` is the second half of that same payload, which is why this takes two lists rather than one.
 *
 * Per-item first, coarse second, in the order below. Once `StartingRunsService`'s third eviction rule lands the two are mutually exclusive — a project whose
 * run file reads `running` has no placeholder — but if they ever are not, the wording naming the stage is the one that tells a reader where to look.
 */
export function runClaimBlock(item: BacklogItem, runs: OrchestratorRunsPayload['runs'], starting: OrchestratorRunsPayload['starting']): string | null {
  const claimed = runEntryAt(item, runs, RUN_CLAIMED_STAGES);
  if (claimed !== null) return `an orchestrator run is working this item (${claimed.stage})`;
  // The same absolute-registry-path compare `runEntryAt` documents — never a
  // display name, never anything derived from `item.path`. Ids are only
  // sequential within one project's store, so two checkouts can both hold
  // `bug-1` and only the path tells them apart.
  return starting.some((s) => s.project === item.projectPath) ? 'an orchestrator run is starting for this project' : null;
}

/**
 * Why this item cannot be launched because a groom group started from THIS board has not reached it yet, or null. Between the group's start and the session's
 * first claim nothing on GitHub names its items, and on a files project nothing ever does, so without this a second launch would work one twice. A groom
 * started anywhere else is `groomElsewhereReason`'s.
 *
 * The board's launches alone ask it, and it is no claim: no label is written and `backlog.mjs start` does not read it, so a session typed at a terminal wins
 * the item as it always did, and the group's session skips it.
 *
 * The caller passes LIVE groups only: a group whose session is gone holds nothing, and what it did not reach can be launched at once. Only `queued` counts. An
 * item in progress is refused by its own claim or stamp, one that is done has another next step, and one that was left is free. By project path and id, the
 * compare `runClaimBlock` makes and for its reason: ids are unique within one project only.
 */
export function groomQueuedReason(
  groups: readonly { project: string; items: readonly { id: string; state: GroomItemState }[] }[],
  item: Pick<BacklogItem, 'projectPath' | 'id'>
): string | null {
  const group = groups.find((g) => g.project === item.projectPath && g.items.some((i) => i.id === item.id && i.state === 'queued'));
  return group === undefined ? null : `${item.id} is queued in a groom of ${group.items.length} ${group.items.length === 1 ? 'item' : 'items'}`;
}

/**
 * Why this item cannot be launched because a groom this server did NOT start will come to it, or null: `groomQueuedReason`'s other half. That one reads the
 * groups this server keeps in memory; this one reads the list a grooming session publishes on its claim, so it answers for another machine and for a groom
 * typed into a terminal, on a tracker project alone.
 *
 * An entry with `dispatched` is this server's own session, and `groomQueuedReason` is the whole answer for it: once that group is over, what it left is free at
 * once, while the claim's list goes on naming it until the heartbeat goes stale.
 *
 * `machine` is the label Settings gives the claim's host, or null when Settings lists no such host or the claim names none. The caller looks it up.
 */
export function groomElsewhereReason(item: Pick<BacklogItem, 'id' | 'queuedGroom'>, machine: string | null): string | null {
  if (item.queuedGroom === undefined || item.queuedGroom.dispatched === true) return null;
  return machine === null ? `${item.id} is queued in another session's groom` : `${item.id} is queued in a groom on ${machine}`;
}

/**
 * The in-review guard's sentence while a PR that references the issue is open (spec decision 9). The board and the server say the PRECISE one of two: this,
 * or `IN_REVIEW_NO_PR_REASON` below when the mapper found no open PR. The skills' copies keep this one for both cases — `orchestrate.mjs`'s gate reason and
 * execute's own refusal read only the label and cannot tell the two apart, and a plugin skill's `tools/` is a standalone copy of what was pushed that cannot
 * import this file — so a change here is a change in those hand-kept copies too.
 */
export const IN_REVIEW_REASON = 'a PR is open for this item';

/**
 * The in-review guard's sentence while NO open PR references the issue (`BacklogItem.inReviewNoPr`, ixray #214): nothing referenced it, the latest one
 * closed unmerged or merged into a non-default base. The label then guards work no PR carries — unpushed on some machine, or lost — and saying a PR is open
 * sent a person looking for one that did not exist. Board and server only; the skills keep `IN_REVIEW_REASON` (above).
 *
 * The first part of the sentence, and the whole of it when nothing more is known: `inReviewBlock` ends it with where the work was last seen (#995).
 */
export const IN_REVIEW_NO_PR_REASON = 'in review, but no open PR references this item';

/**
 * Why this item cannot be dispatched because a PR for it is open, or null. A tracker issue carries `inReview` while its `in-review` label is on: execute in
 * `pr` mode adds the label after its §8 push (never an earlier one, `references/pr-mode.md`), in `in-place` mode before releasing. The issue then sits open
 * and UNCLAIMED until `Closes #<n>` reaches the default branch, with the PR's merge or with the push of the in-place work, and shuts it. A `Refs #<n>` merge
 * closes nothing, so the mapper drops the flag itself once such a PR has landed on the default branch (#411) — this rung never sees a stale label. Without this
 * rung that open, unclaimed issue reads ready to every gate, and a click would start a second execution of work already waiting on a reviewer.
 *
 * Null on anything not open: a closed issue is never executed, but nothing takes its label off, and a rejected one still derives `capture`, which files a NEW
 * item and repeats no work. Blocking that left the Archive card's capture disabled with no way out, since Lift is drawn on an open item only. It is also why
 * the poller reads neither PR bases nor `execute/*` branches for a closed issue: no sentence here would use the answer.
 *
 * Per-item, beside `runClaimBlock`, and the first rung of `itemLadderBlock`, which holds the order and is how the client and the server read this.
 * `dispatchGate`/`dispatchBlock` stay project-level and never learn about it. A files item never carries the
 * flag — its nearest guard is a new tree's execute branch or directory, `EXECUTE_HELD_REASON` below — so this reads the flag alone and does not re-check the source.
 */
export function inReviewBlock(item: BacklogItem): string | null {
  if (item.inReview !== true || item.status !== 'open') return null;
  if (item.inReviewNoPr !== true) return IN_REVIEW_REASON;
  const where = reviewWhere(item);
  return where === null ? IN_REVIEW_NO_PR_REASON : `${IN_REVIEW_NO_PR_REASON} — ${where}`;
}

/**
 * Where the work a no-PR review guards was last seen (`BacklogItem.reviewWork`, #995), or null when neither fact is known — an older server's item included.
 *
 * It states what was read and never says "unpushed" or "finished": an in-place execute may have left its work uncommitted or on another branch, and a PR
 * closed unmerged may have had its branch deleted. No server can see another machine's git, so "not on origin, last executed on X" is all there is to say.
 * An unread origin (`onOrigin: null`) says nothing about the branch at all, because "not on origin" would be a guess.
 */
function reviewWhere(item: BacklogItem): string | null {
  const { host = null, onOrigin = null } = item.reviewWork ?? {};
  const branch = executeBranchName(item.id.replace(/^#/, ''));
  if (onOrigin === true) return `its branch ${branch} is on origin`;
  if (onOrigin === false) return `${branch} is not on origin, ${host === null ? 'and no machine is recorded for it' : `last executed on ${host}`}`;
  return host === null ? null : `last executed on ${host}`;
}

/**
 * The branch a `--finish pr` execute in a new tree leaves behind for item `id`: `execute/<id>`, the id kept as given. Its tree is `executeTreeName`
 * (`server/src/items/held.util.ts`, server-only because it joins with `node:path`). Here, not beside it, since #739: the board's Lift review sentence
 * (`client/src/lib/review-lift.ts`) spells the same branch, and a client copy is exactly the twin this file exists to prevent. The server's ONE spelling too —
 * `localHold` and `executeHeldBlock` (`server/src/agents/execute-held.util.ts`) both build their probes from it, through `held.util.ts`'s re-export, so the
 * server readers cannot drift apart (#657: they were two hand-written copies).
 *
 * TWIN, held by `test/guards/execute-held-twin.test.ts` because a skill's `tools/` imports nothing from `server/` or `shared/`: `executeBranchName`/
 * `executeTreeName` in `skills/backlog-orchestrate/tools/orchestrate.mjs` (read by `executeHeld`) and in `skills/backlog-tick/tools/tick-lib.mjs` (read by
 * `tick.mjs`'s `executeTaken`). A change to the names is a change to all three files. The one difference is the tick's: it strips a leading `#`, because it
 * also asks of a tracker item (`#12` → `execute/12`, the bare number execute's pr-mode names its branch with), while the server readers and the orchestrator
 * ask only of a files id — and `localHold`'s caller passes a bare issue number — so no `#` ever reaches them, and they keep the id as given. The client
 * strips the `#` itself before calling, for the tick's reason.
 */
export function executeBranchName(id: string): string {
  return `execute/${id}`;
}

/**
 * The execute-held guard's one sentence (#427): a files item's `--finish pr` execute in a new tree leaves `execute/<id>` or `.worktrees/execute-<id>` behind,
 * and the item stays in `open/` on the base until the PR merges. An execute that reused a linked worktree leaves neither name and is not caught. NOT `IN_REVIEW_REASON`: this says what is known, a branch or a tree, and nothing here asked whether a PR
 * is open — the branch may be a leftover, which a person deletes. Read by the server's `plan`/`dispatch` ladder (`executeHeldBlock`, because it reads git and
 * `shared/` cannot) and the orchestrator's gate, whose hand-kept copy in `orchestrate.mjs` is pinned to this constant by a jest twin test.
 */
export const EXECUTE_HELD_REASON = 'an execute branch or worktree already holds this item';

/**
 * The hold's one sentence, ONE string everywhere like its neighbours: the board's Run button, the server's plan/dispatch ladder, the Orchestrate sheet's row,
 * the orchestrator's gate reason and execute's refusal. `orchestrate.mjs` carries a hand-kept copy and execute's SKILL.md quotes it, both pinned to this
 * constant by jest twin tests, so a change here is a change in both.
 */
export const HOLD_REASON = 'a run stopped this item for a person — clear the hold first';

/**
 * `reason` while the item carries a mark that gates an execute AND is groomed, else null: the one home of "a mark speaks for a groomed item only", read by
 * every rung of `itemLadderBlock` but in-review. The next step of an ungroomed item is a groom, which is how each of these marks is answered or made moot, so
 * a rung that refused it would refuse its own way out (#1124: the unvetted sentence asked for the groom it blocked). `=== true`, so an idea, a refactor and a
 * rejected item (`groomed: null`) are never refused either. Every execute is still refused, since `deriveAction` answers `execute` for a groomed item alone.
 */
function groomedBlock(item: Pick<BacklogItem, 'groomed'>, marked: boolean, reason: string): string | null {
  return marked && item.groomed === true ? reason : null;
}

/**
 * Why this item cannot be executed because an orchestrator run stopped it for a person and nobody has cleared that, or null. Without this rung the item reads
 * ready again the moment the run ends, and the next run stops at the same worktree or the same question.
 *
 * It speaks only for a GROOMED item. The next step of an ungroomed one is a groom, which is a way to answer what the run stopped on, so a hold must not stand
 * in its way. A `Pick` rather than a whole item, because the Orchestrate sheet asks it of rows too.
 */
export function holdBlock(item: Pick<BacklogItem, 'hold' | 'groomed'>): string | null {
  return groomedBlock(item, item.hold !== undefined, HOLD_REASON);
}

/**
 * Said while a hold cannot be ruled out, ONE string everywhere like the ones around it: the board's Run button, the server's plan/dispatch ladder, the
 * orchestrator's gate reason, `backlog.mjs unhold` and execute's refusal. `orchestrate.mjs` and `backlog.mjs` carry hand-kept copies and execute's SKILL.md
 * quotes it, all three pinned to this constant by a jest twin test, so a change here is a change in each.
 */
export const COMMENTS_UNREAD_REASON = 'the comments on this issue have not been read yet — try again in a moment';

/**
 * Why this item cannot be executed because the server cannot tell the issue's claims yet — it has not read the comments since it started, or does not know
 * whether a claimant may write here — or null. A hold is read off a claim comment, so until then "no hold" is a guess, and guessing wrong starts work a run
 * stopped for a person. It speaks for a groomed item alone, by `holdBlock`'s rule: a groom is never refused by a hold, so it is not refused by the lack of one
 * either.
 */
export function commentsUnreadBlock(item: Pick<BacklogItem, 'commentsUnread' | 'groomed'>): string | null {
  return groomedBlock(item, item.commentsUnread === true, COMMENTS_UNREAD_REASON);
}

/**
 * The unvetted guard's one sentence (#341), ONE string everywhere like the ones around it: the board's Run button, the server's plan/dispatch ladder, the
 * orchestrator's gate reason, backlog-tick's skip and execute's refusal. `orchestrate.mjs` carries a hand-kept copy pinned to this constant by a jest twin
 * test, and execute's SKILL.md quotes it, so a change here is a change in both.
 */
export const UNVETTED_REASON = 'filed from outside the repo — groom it to vet the plan';

/**
 * Why this item cannot be executed because it is a tracker bug or task filed from outside the repository whose body no trusted groom has pinned, or null.
 * `mapIssue` derives `unvetted` from the issue author's `author_association` and the pin a groom's `body` write leaves in its claim; without this rung an
 * outsider who fills in `## Plan` would have it executed on this machine, and an edit after the groom would be executed unread.
 *
 * It speaks for a groomed item alone, by `groomedBlock`'s rule: the groom it asks for is what writes the pin. The flag itself stays on an ungroomed item,
 * because who vouched for a body is a fact about the body.
 *
 * Per-item, a rung of `itemLadderBlock`, which holds the order and says why this one reads before plan-review. Never re-checks the source; a files item never
 * carries the flag.
 */
export function unvettedBlock(item: BacklogItem): string | null {
  return groomedBlock(item, item.unvetted === true, UNVETTED_REASON);
}

/**
 * The plan-review guard's one sentence, and — like `UNVETTED_REASON` — ONE string everywhere: the board's Run button, the server's plan/dispatch ladder, the
 * orchestrator's gate reason and backlog-tick's own skip reason. `orchestrate.mjs` carries a hand-kept copy (a plugin skill's `tools/` is a standalone copy
 * of what was pushed and cannot import this file), pinned to this constant by a jest twin test, so a change here is a change in that copy too.
 */
export const PLAN_REVIEW_REASON = 'this plan awaits review';

/**
 * Why this item cannot be executed because its plan was written unattended and no person has approved it yet, or null. A tracker issue carries
 * `planReview` while its `plan-review` label is on, a files item while its frontmatter has a `plan-review:` line (read by presence, as `runner-fix:` is): the
 * tick's groom adds the mark in the one write that wrote the plan, and a person removes it to approve the plan for execution. Without this rung a groomed
 * item with an unreviewed plan reads ready to every gate, and a click would execute a plan nobody has read.
 *
 * It speaks for a groomed item alone, by `groomedBlock`'s rule: a marked item with no plan (its body was edited, or the mark was set by hand) has nothing to
 * review, and is groomed next.
 *
 * Per-item, the last rung of `itemLadderBlock`, which holds the order. Like `inReviewBlock`, this never re-checks the source: the board reads the files mark
 * from the working tree, so a line deleted but not yet committed still disables Run, the conservative direction.
 */
export function planReviewBlock(item: BacklogItem): string | null {
  return groomedBlock(item, item.planReview === true, PLAN_REVIEW_REASON);
}

/**
 * The per-item ladder: the first of the six blocks this item carries, or null. The one home of their order (#468) — the client's `DispatchButton` and the
 * server's `plan` and `dispatch` re-check all read this, so a new rung is added here and reaches all three in the right position, where it used to be written
 * out by hand in each and only comments kept them in step.
 *
 * - **In-review first:** a PR is the strongest fact. The plan was already approved and executed, so an item carrying anything else as well says the PR.
 * - **Execute-held next:** it is in-review's files half — this work has been done on a branch already.
 * - **The hold next:** it is a decision about work a run already began, and vetting or approving the plan would not make it.
 * - **Unread comments with it:** they mean the hold is not known, so the reader hears that before a mark on the plan.
 * - **Unvetted before plan-review:** approving a plan does not vet it, so an item carrying both must say the reason the approval would not clear.
 *
 * In-review is the one rung that refuses a groom too, because a groom would rewrite the plan of finished work while it waits on its PR. The last four go
 * through `groomedBlock`, and the caller reads execute-held for an execute alone. `test/agents/agents-shared.test.ts` reads the rungs out of this function
 * and holds a new one to that.
 *
 * The rungs outside it each need something the item alone does not carry: `dispatchBlock`/`dispatchGate` the status, `progressBlock` a clock (and it is the
 * client's alone), `runClaimBlock` the run payload, `syncOffBlock` the poller. The ladder as a whole reads after the project-level blocks and before the run
 * claim, on both sides: its facts are on the item this board renders, while a run claim is the volatile fact about another worktree.
 *
 * `executeHeld` is the held reason as a VALUE, required and with no default, the idiom `runClaimBlock`'s `starting` uses: a default would let a server caller
 * drop the rung by omission. It is a value because the rung reads git and `shared/` cannot reach `runGit` — `executeHeldBlock`
 * (`server/src/agents/execute-held.util.ts`) stays there, per request and memoised nowhere, never mapped onto the item. `DispatchButton` passes `null`, since
 * its payload carries no such read and the button must not learn it.
 */
export function itemLadderBlock(item: BacklogItem, executeHeld: string | null): string | null {
  return inReviewBlock(item) ?? executeHeld ?? holdBlock(item) ?? commentsUnreadBlock(item) ?? unvettedBlock(item) ?? planReviewBlock(item);
}

/**
 * The queue entry a FRESH run in this item's project holds this item at, when
 * that stage is one of `stages` — or null.
 *
 * The three lines this hoists out of `runClaimBlock` (the freshness filter,
 * the project match, the id match) are the ones its own doc comment above
 * calls "exactly the part a second copy gets subtly wrong", and bug-11 needed
 * a second caller asking the same lookup with a wider stage list. Hoisting
 * rather than writing that second scan is the whole of the rule
 * `environmentBlock` already records having learned the hard way in this very
 * file. The stage list is the ONLY thing the two callers differ by, and it is
 * therefore the only thing this takes as a parameter.
 *
 * Private on purpose: what callers outside this module need is a named
 * question — "may I dispatch this" or "is a run holding this" — not a scan
 * they parameterise themselves, which would be the vocabulary leaking back out
 * one level.
 */
function runEntryAt(item: BacklogItem, runs: OrchestratorRunsPayload['runs'], stages: readonly RunStage[]): RunQueueItem | null {
  for (const run of runs) {
    // The registry's absolute path on both sides — `OrchestratorRun.project`
    // and `BacklogItem.projectPath` are documented as the same string. Never
    // the display name: two checkouts of one repo share a name and never a
    // path, and only the path is what the run itself reports.
    if (!run.fresh || run.project !== item.projectPath) continue;
    const found = run.queue.find((q) => queueItemIs(q.id, item) && stages.includes(q.stage));
    if (found !== undefined) return found;
  }
  return null;
}

/**
 * Does this run-queue entry name this item?
 *
 * One function, and it exists because a tracker run's queue does NOT hold the
 * item's id (task-47). Inside a run a tracker item is its BARE issue number —
 * `31`, never `#31` — because the id travels through `orchestrate.mjs`'s argv
 * and into SKILL.md's fenced shell commands, where `#` opens a comment and
 * swallows the rest of the line. `BacklogItem.id` for the same issue is `#31`,
 * because that is what a person types and what the board draws. The two
 * spellings are both right for their own side, and this is the one place they
 * are reconciled.
 *
 * Identity first, and it is not a shortcut for the tracker case either: `#31`
 * === `#31` holds whatever the source is, so a caller that already has the
 * board's spelling in a queue never depends on the second clause.
 *
 * `source === 'github'` gates the second clause rather than "does the id start
 * with `#`", and that gate is the whole safety of this function. A files store
 * can never mint `#31` — `backlog.mjs`'s ids are `<prefix>-<n>` — but the
 * question being asked is which STORE the queue entry belongs to, and letting
 * a bare `31` match any item whose id happens to be `#31` would be a match
 * made on a coincidence of spelling rather than on the item's actual source.
 * That is the same reasoning `runEntryAt`'s project-path compare already
 * follows one line up: ids are only meaningful inside one store.
 *
 * Deliberately NOT the reverse translation (`item.id` → a queue id). Nothing
 * needs it: every caller holds a queue entry and an item and is asking whether
 * they are the same thing, and a function that MADE a queue id would be a
 * second place deciding what a tracker item is called inside a run — which is
 * `orchestrate.mjs`'s decision, made where the queue is built.
 */
export function queueItemIs(queueId: string, item: BacklogItem): boolean {
  if (queueId === item.id) return true;
  return item.source === 'github' && `#${queueId}` === item.id;
}

/**
 * Every stage a run still HOLDS the item at: the eight it is actively working
 * it through, plus the two it has stopped at waiting for a person. The
 * complement is the five true exits — `merged`, `branched`, `failed`,
 * `skipped`, `ungroomed` — after which nobody is on the item at all.
 * `branched` sits with `merged` rather than off on its own: it is the other
 * success exit `MergeMode` adds (shared/types.ts), and a branch-mode run has
 * let go of the item exactly as completely as a merge-mode run has.
 *
 * Composed from the two exported partitions rather than written out, which is
 * the one place in this pair of lists that composing is right: both halves are
 * hand-written next to `RunStage` itself (see their comments), so this union
 * cannot silently gain or lose a member without one of them changing, and
 * `test/agents/agents-shared.test.ts` asserts the three-way partition against a
 * `Record<RunStage, true>` literal in any case.
 */
export const RUN_HELD_STAGES: readonly RunStage[] = [...RUN_CLAIMED_STAGES, ...ATTENTION_RUN_STAGES];

/**
 * The two stages a run's `not run` readings stand for: an item it let go of with nothing to show for it. Usually nobody worked it — `ungroomed` is the
 * preflight gate's refusal, `skipped` another holder's claim — but the stage alone does not prove that: the driver also stages `ungroomed --plan-stale` after
 * an execute session found the plan out of date, and `skipped` for an item given up on after its session failed. Those read `not run` too, on every surface, so
 * a caller that must know whether a session ran reads the item's `sessionId`, never this. The one list, for both sides: the hub tile's progress count, the
 * Runs detail's receded rows and the row time that is left blank all ask `isNotRun`.
 * `STAGE_TONE`'s `muted` tone (client/src/lib/run-stage.ts) is how the same two are drawn, and a test holds the two to each other.
 */
export const NOT_RUN_STAGES: readonly RunStage[] = ['ungroomed', 'skipped'];

/** Whether this stage is one the board reads as `not run` (`NOT_RUN_STAGES`, which says what that does and does not mean). */
export function isNotRun(stage: RunStage): boolean {
  return NOT_RUN_STAGES.includes(stage);
}

/**
 * Is a fresh orchestrator run holding this item — working it, or stopped on it
 * waiting for a person?
 *
 * The second question over the same payload `runClaimBlock` reads, and the two
 * differ by exactly two stages, which is the point rather than an accident.
 * `runClaimBlock` answers "may a human dispatch this", and a `parked` or
 * `needs-answers` item may be dispatched by hand — that is what parking is
 * FOR. This answers "is this live work", and a run blocked on a question is
 * the most live thing on the board: somebody is being asked something. Fold
 * the two together and one of those two behaviours has to be given up.
 *
 * Exists because staleness cannot see a run any other way (bug-11). `isStale`
 * (client/src/lib/item-stale.ts) exempts an item someone is working from its
 * date arithmetic, but it read that fact from the item file's `started:` —
 * and an orchestrator run stamps only its own worktree's copy, so the copy
 * both surfaces render stays silent for the whole run. A long-untouched bug a
 * run had just picked up therefore left the Board for Archive: the one card
 * the run strip and the column rank exist to point at was the one card not on
 * the board. Same principle `runClaimBlock`'s comment states above — the fact
 * lives in exactly one place, the run payload, and every surface that needs it
 * has to be handed it explicitly.
 *
 * It takes no `starting` list: the caller asks whether a run holds THIS item, which a starting entry naming no items cannot answer, and that window is
 * minutes against a staleness threshold in days.
 *
 * `fresh`, for the reason `runClaimBlock` gives: a run that has
 * stopped heartbeating is not working anything, and recovering it is
 * `--resume`/`--abort`'s job. An item held by a crashed run goes back to being
 * as stale as its file says it is, which is the honest answer.
 */
export function runHoldsItem(item: BacklogItem, runs: OrchestratorRunsPayload['runs']): boolean {
  return runEntryAt(item, runs, RUN_HELD_STAGES) !== null;
}

/**
 * Every registered path a run is under: a remote run's `projects`, and just `project` for this machine's own, whose run file lives in one checkout's
 * directory. `projects` is optional so one reader can take both kinds, and so a remote run from an older server, which sends none, still reads as the
 * checkout it names.
 */
export function runProjects(run: { project: string; projects?: readonly string[] }): readonly string[] {
  return run.projects ?? [run.project];
}

/**
 * Whether `run` is `project`'s — the one comparison for any list a REMOTE run can be in (#1028). A repo registered twice here has one remote run and two
 * paths, and `run.project` is only the first of them, so an `===` against it answers "not mine" for the second checkout. `test/guards/remote-run-project.test.ts`
 * fails on a new one.
 */
export function runIsOf(run: { project: string; projects?: readonly string[] }, project: string): boolean {
  return runProjects(run).includes(project);
}

/**
 * The shape of a backlog item id: a section prefix and a number, nothing else.
 *
 * Deliberately the same regex `backlog.mjs`'s own `ID_SHAPE` enforces
 * (`skills/backlog/tools/backlog.mjs`), restated here rather than imported:
 * the skills are a published plugin with git as their publishing boundary
 * (see CLAUDE.md), so the server and client cannot import from them at all,
 * and the two copies are kept honest by the prefixes being a closed set that
 * has changed exactly once (`refactors: 'ref'`) in this repo's life.
 *
 * `[a-z]+` rather than a literal alternation of the five known prefixes on
 * purpose: this predicate answers "could this string be an id", and the
 * authoritative answer to "is this an id that exists" is the membership scan
 * in `AgentsService.orchestrate`, which is the only check that can be right.
 * Naming the prefixes here would add a second place to edit when a section is
 * added, and buy nothing the scan does not already refuse.
 */
const ITEM_ID_SHAPE = /^[a-z]+-\d+$/;

/**
 * A tracker item's id, in the two spellings a tracker project uses (task-46):
 * the short `#31` a person types, and the `gh:<owner>/<repo>#31` URN that IS
 * `BacklogItem.path` for a GitHub row. Both are anchored, both end in digits,
 * and the repo half is GitHub's own character set, neither side `.` or `..`
 * (#887: they climb out of `/repos/` in a URL path) — the same class
 * `parseUrn` (`server/src/tracker/map-issue.ts`) and `isRepo`
 * (`server/src/tracker/github.client.ts`) enforce, restated here for the same
 * reason `ITEM_ID_SHAPE` restates `backlog.mjs`'s: shared/ cannot import from
 * either side.
 *
 * `#` is the one metacharacter these admit, and it reaches no shell anywhere
 * in this build — see the predicate's own comment below.
 */
const TRACKER_ID_SHAPE = /^#\d+$/;
const TRACKER_URN_SHAPE = /^gh:(?!\.{1,2}\/)[A-Za-z0-9._-]+\/(?!\.{1,2}#)[A-Za-z0-9._-]+#\d+$/;

/**
 * Longer than any id this store can mint and short enough that nothing
 * absurd reaches the directory scan behind it. Not a security boundary — the
 * anchoring above already rules out every dangerous character — just a cap on
 * how much nonsense a caller can make the server walk over.
 *
 * Raised from 64 with the URN shape (task-46), and the number moved rather
 * than a second cap added: GitHub allows a 39-character owner and a
 * 100-character name, so `gh:<owner>/<name>#<n>` can legitimately run to ~154
 * characters and a 64-cap would answer `false` for a real issue's real URN.
 * One number keeps the two nonsense cases this cap exists for — a 500-character
 * blob, a `task-` followed by 500 digits — refused exactly as before.
 */
const ITEM_ID_MAX = 200;

/**
 * Is this value syntactically an item id?
 *
 * The cheap first gate on `POST /api/agents/orchestrate`'s `ids` list, and the
 * reason that route can compose a prompt out of caller-supplied strings at all
 * without weakening the "the orchestrate spawn prompt is a server-side
 * constant" invariant: what survives this predicate is a bare identifier —
 * no whitespace, no path separator, no newline to split the one-line prompt
 * with — and what survives the membership check after it is the id of a real
 * open item in the project being orchestrated. Free text never gets near the
 * prompt either way.
 *
 * ## What survives this predicate, restated for the two tracker shapes (task-46)
 *
 * `#31` and `gh:futin/x#31` add exactly ONE character to that set: `#`. Every
 * other property holds unchanged — no whitespace, no path separator outside the
 * single slash inside a repo name, no newline, no quote, no `;`, no `$`, no
 * backtick.
 *
 * `#` is a shell metacharacter (a comment introducer), so it is worth saying
 * plainly why admitting it is safe HERE rather than trusting that it happens to
 * be: nothing this predicate guards reaches a shell. The dispatch prompt is
 * prose handed to a spawned session over JSON (`composePrompt`); and the
 * orchestrate prompt — the one composition that concatenates caller text at all
 * — **never carries a `#` because every accepted id is normalised to bare
 * digits before it is composed** (`AgentsService.resolveTrackerIds`, task-47).
 *
 * That normalisation REPLACED the refusal this paragraph used to rest on. Until
 * phase 4a the guarantee was that a tracker project could not be orchestrated
 * at all, so no `#`-bearing id could reach the prompt; phase 4a lifted the
 * refusal and put the normalisation in its place, which is the stronger of the
 * two — nothing is refused for carrying a `#`, it simply never survives to the
 * prompt. `orchestrate.mjs` reads its argv as tokens and SKILL.md substitutes
 * those tokens into fenced shell commands, so anything that weakened the
 * normalisation would need proving safe against THAT reader, not against this
 * one.
 *
 * Takes `unknown` for the same reason `pickFrom` does: the server is
 * narrowing a body it cannot trust, so the type guard is the point rather
 * than an afterthought at the call site.
 */
export function isItemId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > ITEM_ID_MAX) return false;
  return ITEM_ID_SHAPE.test(value) || TRACKER_ID_SHAPE.test(value) || TRACKER_URN_SHAPE.test(value);
}

/**
 * `RunWatchdog.exhausted`, derived — the ONE implementation of "has this run
 * used up the cap", read by the sweeper's own stand-down
 * (`watchdog.service.ts`'s `visit()`) and by the record the board is handed
 * (`WatchdogStateService.annotate()`), so the two can never disagree.
 *
 * It is a function rather than a stored boolean because of a Critical the
 * whole-branch review caught: `exhausted` used to be a flag the sweeper set
 * `true` once and never cleared, while the condition it stood for —
 * `attempts >= maxAttempts` — was re-derived from a config file that is read
 * FRESH on every tick. Raising "Give up after" in Settings (the exact action
 * the strip's own "exhausted after N — resume by hand" sentence invites)
 * therefore restarted the sweeper while the payload kept reporting
 * `exhausted: true`, so the board kept rendering its Resume control against a
 * run the sweeper had started spawning into again — two concurrent
 * `--resume` sessions against one `run.json`, whose single-writer guarantee
 * assumes one process. The bug class is broader than that one bug: a stored
 * flag whose inputs are re-read every tick is a second copy of the answer,
 * and it is the copy that goes stale. This repo already answers that with
 * derivation everywhere it matters — "Groomed is derived … never stored",
 * "Board-versus-Archive is derived … never stored" (`CLAUDE.md`, `.claude/rules/board.md`) — and this is
 * the same rule applied to the same shape of mistake.
 *
 * Both numbers ride the same `RunWatchdog` record and are read from the same
 * config read at each call site, so a reader can always check the sentence
 * against the two numbers printed beside it.
 */
export function watchdogExhausted(attempts: number, maxAttempts: number): boolean {
  return attempts >= maxAttempts;
}

/**
 * The same question over the OTHER counter (bug-35): has this run been refused
 * so many times in a row that the sweeper should stop asking and let a person
 * act?
 *
 * `attempts` above counts resume spawns that returned a session id, which is
 * the right thing to cap while a failure is TRANSIENT — a dashboard that was
 * briefly restarting should not spend a cap slot, because the next tick may
 * well succeed. It is the wrong thing to cap on when the refusal is terminal
 * until a human acts (remote answers switched off, a misconfigured
 * `BM_AGENTS`, the dashboard down): not one of those refusals starts a
 * session, so `attempts` never moves, `watchdogExhausted` never becomes true,
 * and the sweeper re-asks every grace window for as long as the run stays
 * crashed. Observed on one run for 5h20m and 17 identical `failed` lines —
 * a third of the event ring, which is where the evidence of every other run
 * lived.
 *
 * `consecutiveFailures` is therefore counted separately and measured against
 * the SAME `maxAttempts`, deliberately not a second setting: "Give up after
 * N" is already the number a person sets for exactly this question, and the
 * re-entry path is the one they already know — raising it lets a stood-down
 * run be tried again, through the same code an exhausted one re-enters by.
 * (`CLAIM_STALE_MS` aliases `RUN_STALE_MS` for the same reason.)
 *
 * `>=` rather than `===`, and a one-liner beside its sibling above, for that
 * sibling's own reason: a person reading the board must be able to check the
 * sentence against the two numbers printed beside it.
 */
export function watchdogFailing(consecutiveFailures: number, maxAttempts: number): boolean {
  return consecutiveFailures >= maxAttempts;
}

/**
 * Has the watchdog stood down for this run — i.e. will its next tick decline
 * to spawn a resume of its own?
 *
 * **This is the coupling the whole feature's safety rests on, and it is why
 * this predicate is a shared function rather than two `||`s in two files.**
 * The board's crashed strip renders its Resume control on exactly this
 * condition (the client's own Resume control), and the sweeper returns from `visit()` without
 * spawning on exactly this condition (`watchdog.service.ts`). Those two
 * statements have to describe the same set of states, because nothing else
 * prevents a person's click and the sweeper's next tick from both spawning
 * `--resume` into the same run: `AgentsService.resume()` refuses a *fresh*
 * run, not a second resume of a crashed one, and grace is measured from the
 * last spawn rather than enforced as a lock. Two concurrent `--resume`
 * sessions reconcile, stage-write and merge against one `run.json` whose
 * single-writer guarantee assumes one process, and both end in a merge to
 * `main`.
 *
 * Design §6.1 states the rule for the board ("a Resume button renders on the
 * crashed strip only when `watchdog.exhausted` or `!watchdog.enabled`") and
 * §2.2 states it for the sweeper (steps 2 and 3 — off, and cap spent), and
 * for the length of one branch those were two prose sentences and two
 * hand-written expressions that merely happened to agree. The whole-branch
 * review confirmed the obvious consequence: widening the board's half to
 * "whenever the board allows it" left all 1102 tests green. One function,
 * read by both, plus the coupling suite that drives both sides from one table
 * of states, is what makes that mutation loud instead of silent.
 *
 * `exhausted` is the DERIVED value above, never a stored flag — see it for
 * the other half of the same Critical.
 *
 * `failing` (bug-35) is the third condition and is a REQUIRED property with no
 * default, the rule `runClaimBlock` follows for `starting`. A default would let
 * a future caller silently opt out of a stand-down condition and put the board
 * back to offering Resume while the sweeper still spawns — the one state this
 * predicate exists to make unreachable — and it would do it by omission, which
 * is the failure mode no reviewer catches. Widening it instead breaks every
 * call site that has not been considered, which is the intent.
 *
 * A usage-limit hold is deliberately not an input: the sweeper defers its spawn under one rather than standing down, so a hold by itself never brings a Resume
 * up. Nor is a stop request: `true` here is what makes the board offer Resume, so a stop passed through this would light the button on exactly the runs a
 * person just stopped. The sweeper and `RunControls` both drop out on `stopRequested` without asking.
 */
export function watchdogStoodDown(w: { enabled: boolean; exhausted: boolean; failing: boolean }): boolean {
  return w.exhausted || w.failing || !w.enabled;
}

/**
 * Is this run crashed: its run file still says `running` while its heartbeat has gone quiet (`fresh` false). The one home of the rule both sides read — the
 * board's Runs page, Watchdog page and run controls (through the re-export in `client/src/lib/run-watchdog.ts`), the hub's run tile
 * (`server/src/hub/hub-widgets.ts`) and the watchdog's own `annotate()` (`server/src/orchestrator/watchdog-state.service.ts`) — so none of them re-derives
 * `status === 'running' && !fresh` by hand and drifts apart the day one forgets the `!fresh` half; `test/guards/one-home.test.ts` fails on a hand copy.
 *
 * A run that finished — however long ago, whatever `status` it finished with — is never crashed: going stale is the ordinary end of every run that ever ran.
 * A `paused` run is never crashed either: a pause is a person's decision, and its heartbeat stopping is what a pause looks like. Only `running` with no
 * heartbeat is the fault the crashed reading exists to stop hiding (`run-20260903-112622`, whose frozen `running` run file the board rendered as nothing for
 * four hours).
 */
export function isCrashed(run: { status: OrchestratorRun['status']; fresh: boolean }): boolean {
  return run.status === 'running' && !run.fresh;
}

/**
 * Moved here from agents/prompt.util.ts so jira/prompt.util.ts can share it: `server/src/jira/` imports no `agents/` service or prompt code (the module
 * dependency runs agents → jira and never back), and a second copy of a prompt-safety rule is the copy
 * that drifts.
 *
 * For one-line text that goes into a prompt: an item title (frontmatter is a `key: value` line, so a newline cannot legally be in one) or a Jira summary.
 * Collapsed anyway: this string is piped to a child process as a prompt, and a hand-edited file is exactly the input that would otherwise turn one
 * instruction into two.
 */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The `--finish` / `--base` / `--auto-merge` / `--fix` / `--low-risk-auto-merge` token, as one pattern. `AgentsService.dispatch` refuses an
 * execute or groom body containing it (rule 8: the sheet's pickers and checkboxes are the only channel for any of them), and `composePrompt`
 * defuses it inside an item title with `defuseFinishFlags` — two uses of one pattern, so what the refusal would match and what the defuser
 * rewrites cannot drift. A word character or hyphen on either side means a longer word (`--finished`, `--base-ref`, `--fix-up`, `--auto-merged`,
 * `base64`), which is not a flag. Non-global on purpose: `.test` on a global regex carries
 * `lastIndex` between calls.
 */
export const FINISH_FLAG = /(?<![\w-])--(finish|base|auto-merge|fix|low-risk-auto-merge)(?![\w-])/;

/**
 * An item title is free text, and this repo's own history has titles that spell `--base` (`On a --base run the orchestrator's branch -d refuses…`). Left as
 * is, the board's own untouched execute or groom prompt would trip rule 8 on its quoted title and 400 the default dispatch. The `--` of each flag
 * token (all five `FINISH_FLAG` names, `--auto-merge`, `--fix` and `--low-risk-auto-merge` included) becomes two U+2011 NON-BREAKING HYPHENs: a
 * person reads the same title, while neither rule 8 nor the skill's flag parser sees a flag. Only the title goes through this — a token a person
 * TYPES into the body is still refused.
 *
 * A `REVIEW_FLAG` token (`--review-mode`, `--review-small-max-lines`, …) gets the same swap: the reviewer override is refused in a typed body beside the five
 * finish flags, so a title spelling one would otherwise 400 the board's own untouched prompt — and, unrefused, would reach the skill's parser as a
 * reviewer the person never picked. The swap keeps everything after the `--`, so the visible words are unchanged.
 */
export function defuseFinishFlags(text: string): string {
  return text
    .replace(new RegExp(FINISH_FLAG.source, 'g'), (_m, flag: string) => `\u2011\u2011${flag}`)
    .replace(new RegExp(REVIEW_FLAG.source, 'g'), (m: string) => `\u2011\u2011${m.slice(2)}`);
}

/**
 * The last sentence of every item-dispatch prompt, whatever the action — and of the Jira `execute` built-in's (Jira phase 5). One copy, here, because
 * `server/src/jira/` imports no `agents/` service or prompt code; a second wording would be the one that loses the narrow-staging clause.
 *
 * Every action writes something — groom rewrites an item file, capture creates
 * one, execute writes the fix itself — and before this line all of it was left
 * loose in the working tree, so a dispatch's output existed only until someone
 * noticed it. Asking for the commit is what makes a dispatched session's work
 * survive on its own.
 *
 * The narrow staging IS the rule, not a nicety around it. Unlike
 * `backlog-orchestrate`, which commits inside a per-item worktree built to hold
 * exactly one item's diff, a dispatched session runs in the user's MAIN tree —
 * which may hold whatever else they had in flight. `git add -A` there sweeps
 * that up into a commit nobody asked for, and that exact risk is why
 * `backlog-execute` banned committing outright in the first place. So the
 * blanket ban becomes a scoped instruction, and the scope is the part that must
 * not be trimmed. Pushing stays banned: nothing here is reviewed.
 *
 * Known seam, deliberately one-sided: `skills/backlog-execute/SKILL.md` still
 * says "Never commits, never pushes" for an in-place finish, and CLAUDE.md's
 * invariant reads "`backlog-orchestrate` is the only skill that merges into a
 * base; `backlog-execute` and `backlog-groom` commit and push their own branch only in `pr` mode" — a
 * commit from an in-place dispatch is in neither half.
 * Only this prompt changed — it is the most specific instruction the spawned
 * session receives, and `skills/` is a publishing boundary (an install is a copy
 * of the pushed HEAD, so a skill edit reaches nothing until `pnpm run
 * plugin:sync`). It is also the in-place half of `finishClause` below: an
 * execute's or groom's closing sentence is appended by `AgentsService.dispatch`
 * from the sheet's finish pick, and for `in-place` that sentence is this one; a
 * `pr` pick swaps it for `finishClause`'s pr sentence, since this one ends "Do
 * not push." — the opposite of a pr finish. Capture alone keeps it in its
 * editable text.
 */
export const COMMIT_RULE =
  'When the job is done, commit the work: stage only the files this session ' +
  'changed, never `git add -A` or `git add .` — the tree may hold unrelated ' +
  "uncommitted work of the user's. Do not push.";

/**
 * The closing sentence of an `execute` or `groom` prompt for a chosen finish. Lives here, not in the server, so the launch sheet's preview and the prompt the
 * server sends are one function and cannot drift. `in-place` is `COMMIT_RULE` byte for byte (base and flags ignored, for either action); `pr` names the flags
 * the skill's own pr procedure parses and says the PR goes into `base` and is never merged by the skill. It restates no git step: the skill's pr procedure owns
 * every one (worktree, narrow staging, review, push, PR, the wait), and a copy here would drift from the rule the spawned session reads in full from the skill.
 * This sentence only has to stop `COMMIT_RULE`'s "Do not push." from being the last, most specific word the session hears.
 *
 * Groom's sentence drops "reviews": a groom's diff is one plan in one item file, which the person reviews as the PR, and no `backlog-reviewer` pass runs on it.
 * `autoMerge` adds `--auto-merge` and the arm-then-wait clause; `fix` adds `--fix` and the fix-meanwhile clause, and only beside `autoMerge` — the server 400s
 * a lone `fix`, so this function treating it as absent is a second line of defence, not a contract a caller should lean on. Both flags appear only inside the
 * backticks, where the skill's flag parser reads them; the prose after the colon never spells one. The `fix` clause says conflicts "with ${base}" — the base
 * the PR targets, which is what a conflict is with — so the base is interpolated in all three places.
 *
 * "Arms … then waits" summarises; `skills/backlog-execute/references/auto-merge.md` is the procedure, and the clause defers to it rather than restating its
 * order. "The skill never merges itself" holds because the skill never runs a `gh pr merge` without `--auto`, and arms only once GitHub would gate the merge
 * (`mergeStateStatus` `BLOCKED` or `BEHIND`) or the PR's checks have passed — gh merges an already-mergeable PR at once instead of arming, so on a repository
 * with no branch protection the arming call waits for the checks, and the merge it triggers is still GitHub's, after them.
 *
 * `review` (a reviewer override the server has already run through `parseReviewConfig`) appends its `reviewFlags` last inside the same backticks, after
 * `--base` and after `--auto-merge [--fix]`, so the skill's parser reads them with the rest; the prose never names them. Absent, the clause is byte-identical
 * to what it was before the override existed.
 *
 * `lowRiskAutoMerge` without `autoMerge` is a third sentence: the same arm-and-fix behaviour, but only if the skill's classifier calls the diff low-risk;
 * otherwise the run ends as a plain PR run. Beside `autoMerge` it is ignored — the explicit flag wins, and the clause is today's.
 */
export function finishClause(action: FinishAction, finish: ExecuteFinish, base: string, flags: FinishFlags = {}): string {
  if (finish === 'in-place') return COMMIT_RULE;
  const autoMerge = flags.autoMerge === true;
  const fix = autoMerge && flags.fix === true;
  const reviews = action === 'execute' ? 'reviews, ' : '';
  const reviewText = flags.review ? ` ${reviewFlags(flags.review).join(' ')}` : '';
  if (!autoMerge && flags.lowRiskAutoMerge === true) {
    // The explicit `--auto-merge` wins, so this form is reached only without it. Same backtick rule as the others: the flag is spelled only inside them.
    return (
      `Finish with \`--finish pr --base ${base} --low-risk-auto-merge${reviewText}\`: the skill commits, ${reviews}pushes and opens the PR into ${base}, ` +
      `then arms GitHub auto-merge and fixes failing checks and conflicts with ${base} only if the PR's diff is docs-only, tests-only or a small patch; ` +
      'the skill never merges itself.'
    );
  }
  if (!autoMerge) {
    return `Finish with \`--finish pr --base ${base}${reviewText}\`: the skill commits, ${reviews}pushes and opens the PR into ${base}, and never merges.`;
  }
  const flagText = fix ? ' --auto-merge --fix' : ' --auto-merge';
  const meanwhile = fix ? `, fixing failing checks and conflicts with ${base} meanwhile` : '';
  return (
    `Finish with \`--finish pr --base ${base}${flagText}${reviewText}\`: the skill commits, ${reviews}pushes, opens the PR into ${base} and arms GitHub auto-merge if the ` +
    `repository allows it, then waits for GitHub to merge it${meanwhile}; the skill never merges itself.`
  );
}

/**
 * A remote board's default web port: compose's `BM_WEB_PORT` default, which `pnpm run tailnet` publishes on the same number and over plain http (it registers
 * `--http`, never `--https` — `scripts/tailnet.mjs`). A remote dashboard entry that leaves its board URL blank is stored with the dashboard URL's host on this
 * port, so on a tailnet where both run with their defaults the dashboard URL is the only URL a person types.
 */
export const DEFAULT_BOARD_PORT = 5177;

/**
 * `http://<the dashboard url's hostname>:5177`, or null when `url` is not an http(s) URL. Shared because the server stores it for a blank board URL
 * (`validateEntry`) and the Dashboards card shows it as that field's placeholder — one function, so what the form promises is what the file gets.
 */
export function defaultBoardUrl(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? `http://${u.hostname}:${DEFAULT_BOARD_PORT}` : null;
  } catch {
    return null;
  }
}

/**
 * The two `permissions.allow` rules the Orchestrate sheet's setup hint tells a reader to paste for `projectPath`, and the pair `merge-check.util.ts` is
 * tested against (#269). One per command shape a merge-mode run asks the classifier about: the preflight probe, `git merge --no-ff … HEAD`, runs from the
 * project root with no `-C` (backlog-orchestrate SKILL.md §2), while every real merge is `git -C "<base tree>" merge --no-ff …` (§9) — and Claude Code
 * matches a Bash rule against the command text as written, so `Bash(git merge:*)` never matches the second. `--no-ff` and no further: the tracker merge
 * carries three `-m` flags where the files merge carries `--no-edit`, and one pair has to cover both.
 *
 * The merge rule names the project's own path, quoted as SKILL.md quotes it, because a `*` anywhere before the subcommand — `Bash(git -C * merge --no-ff *)`,
 * the obvious way to cover any base tree — also matches git's `-c` option, and `-c core.fsmonitor=<command>` runs that command with the classifier out of the
 * path. Every `*` here comes after `merge`, where `-c` is a merge option, not git's. The price is that a run whose base is checked out in no tree merges in
 * a `.worktrees/_base-<ref>` tree this rule does not name, so those merges still go to the classifier; a `*` inside that path would reopen the hole.
 * Shared because the server's check and the sheet's snippet must name the same pair — a hint that recommends a rule the check would not credit is #269 again.
 */
export function mergeAllowRules(projectPath: string): string[] {
  return ['Bash(git merge --no-ff *)', `Bash(git -C "${projectPath}" merge --no-ff *)`];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Reviewer config. `skills/backlog-review/tools/review.mjs` carries the twin of REVIEW_MODELS, REVIEW_EFFORTS, DEFAULT_REVIEW_CONFIG and parseReviewConfig
// (a skill's tools import nothing from `shared/`); `skills/backlog-review/tools/review.test.mjs` reads this file as text and fails when the two drift.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

export const REVIEW_MODELS = ['opus', 'sonnet', 'haiku', 'fable'] as const satisfies readonly ReviewModel[];
export const REVIEW_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly ReviewEffort[];
export const REVIEW_SMALL_MAX_LINES_MIN = 1;
export const REVIEW_SMALL_MAX_LINES_MAX = 10000;
export const REVIEW_MAX_GROUPS_MIN = 1;
export const REVIEW_MAX_GROUPS_MAX = 50;

/** Split: big groups on the agent's default, small ones on Sonnet, "small" meaning 300 changed lines or fewer. `same` is stored so a mode switch keeps it. */
export const DEFAULT_REVIEW_CONFIG: ReviewConfig = {
  mode: 'split',
  same: { model: null, effort: null },
  big: { model: null, effort: null },
  small: { model: 'sonnet', effort: null },
  smallMaxLines: 300
};

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasExactKeys = (o: Record<string, unknown>, keys: string[]): boolean => Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));

/**
 * Validates a review.json body or a POSTed config: exactly the five keys, pairs exactly `model` and `effort`, members from the closed lists or `null`, and
 * `smallMaxLines` an integer in range. Strict on purpose — a lenient parser would let the board store what the skill's twin then refuses. `member` names the
 * first failure (`smallMaxLines`, `maxGroups`, `big.model`, `mode`, a pair's own name for a malformed pair, `review` for the object itself).
 *
 * `maxGroups` is the one optional key: a review.json or run file written before the cap existed has none and must keep its models. Absent and `null` both read
 * as no cap, and the config that comes out then has no key at all, so nothing here can write one an older installed skill would refuse.
 */
export function parseReviewConfig(value: unknown): { ok: true; config: ReviewConfig } | { ok: false; member: string } {
  const top = ['mode', 'same', 'big', 'small', 'smallMaxLines'];
  if (!isPlainObject(value)) return { ok: false, member: 'review' };
  const { maxGroups: cap = null, ...five } = value;
  if (!hasExactKeys(five, top)) return { ok: false, member: 'review' };
  if (value.mode !== 'same' && value.mode !== 'split') return { ok: false, member: 'mode' };
  const pairs: Record<string, ReviewConfig['same']> = {};
  for (const name of ['same', 'big', 'small']) {
    const p = value[name];
    if (!isPlainObject(p) || !hasExactKeys(p, ['model', 'effort'])) return { ok: false, member: name };
    if (p.model !== null && !(REVIEW_MODELS as readonly unknown[]).includes(p.model)) return { ok: false, member: `${name}.model` };
    if (p.effort !== null && !(REVIEW_EFFORTS as readonly unknown[]).includes(p.effort)) return { ok: false, member: `${name}.effort` };
    pairs[name] = { model: p.model as ReviewModel | null, effort: p.effort as ReviewEffort | null };
  }
  const n = value.smallMaxLines;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < REVIEW_SMALL_MAX_LINES_MIN || n > REVIEW_SMALL_MAX_LINES_MAX) return { ok: false, member: 'smallMaxLines' };
  const config: ReviewConfig = { mode: value.mode, same: pairs.same, big: pairs.big, small: pairs.small, smallMaxLines: n };
  if (cap === null) return { ok: true, config };
  if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < REVIEW_MAX_GROUPS_MIN || cap > REVIEW_MAX_GROUPS_MAX) return { ok: false, member: 'maxGroups' };
  return { ok: true, config: { ...config, maxGroups: cap } };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Headless plugin allowlist (`~/.backlog-manager/settings/headless.json`). `skills/backlog-orchestrate/tools/orchestrate.mjs` carries the hand twin of
// DEFAULT_HEADLESS_PLUGINS, HEADLESS_PLUGIN_SHAPE, HEADLESS_PLUGINS_MAX, HEADLESS_ALWAYS_KEPT_PLUGIN and parseHeadlessConfig (`HEADLESS_DEFAULT_PLUGINS`, …,
// `HEADLESS_ALWAYS_KEPT`, `parseHeadlessConfigTwin`) — a skill's tools import nothing from `shared/` — and `test/guards/headless-twin.test.ts` imports both
// and fails when they drift. Change both or neither.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** What a per-item session keeps when nobody has set the list: the plugin its own `/backlog-execute` lives in, and the one its skills name. */
export const DEFAULT_HEADLESS_PLUGINS: readonly string[] = ['backlog-manager', 'superpowers'];
/** A bare plugin name or a `name@marketplace` id — shell- and path-inert, so a stored entry can never become a flag or a path. */
export const HEADLESS_PLUGIN_SHAPE = /^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/;
/** Counted before duplicates are dropped, so a body over the cap is refused however many of its entries repeat. */
export const HEADLESS_PLUGINS_MAX = 32;
/**
 * Kept whatever the list says: the session's own `/backlog-execute` lives in this plugin, so trimming it would launch a session that cannot run the one
 * command its prompt starts with. The Settings card draws it locked (`HEADLESS_LOCKED_PLUGIN`, `client/src/lib/headless-plugins.ts`); the tool's hand twin
 * is `HEADLESS_ALWAYS_KEPT` in `orchestrate.mjs`.
 */
export const HEADLESS_ALWAYS_KEPT_PLUGIN = 'backlog-manager';

export const defaultHeadlessConfig = (): HeadlessConfig => ({ enabled: true, plugins: [...DEFAULT_HEADLESS_PLUGINS] });

/**
 * Validates a headless.json body or a POSTed config: exactly `enabled` (a boolean) and `plugins` (at most HEADLESS_PLUGINS_MAX strings of
 * HEADLESS_PLUGIN_SHAPE), duplicates dropped in first-seen order. Strict for the reason `parseReviewConfig` is — a lenient parser would let the board store
 * what the tool's twin then refuses, and a refused file trims nothing. `member` names the first failure: `headless` for the object itself, `enabled`,
 * `plugins`, or `plugins[<i>]` for one bad entry.
 */
export function parseHeadlessConfig(value: unknown): { ok: true; config: HeadlessConfig } | { ok: false; member: string } {
  if (!isPlainObject(value) || !hasExactKeys(value, ['enabled', 'plugins'])) return { ok: false, member: 'headless' };
  if (typeof value.enabled !== 'boolean') return { ok: false, member: 'enabled' };
  const list = value.plugins;
  if (!Array.isArray(list) || list.length > HEADLESS_PLUGINS_MAX) return { ok: false, member: 'plugins' };
  const plugins: string[] = [];
  for (const [i, name] of list.entries()) {
    if (typeof name !== 'string' || !HEADLESS_PLUGIN_SHAPE.test(name)) return { ok: false, member: `plugins[${i}]` };
    if (!plugins.includes(name)) plugins.push(name);
  }
  return { ok: true, config: { enabled: value.enabled, plugins } };
}

/**
 * The `--review-*` flags that hand `c` to a skill, in the spelling `review.mjs config` takes; `default` is how a flag says "unset". A `null` config is `default`.
 * The cap comes last and only when set: no flag is how it says "no cap", and an installed skill older than the flag exits 1 on it.
 */
export function reviewFlags(c: ReviewConfig | null): string[] {
  if (c === null) return ['default'];
  const v = (x: string | null): string => x ?? 'default';
  const cap = c.maxGroups === undefined ? [] : ['--review-max-groups', String(c.maxGroups)];
  if (c.mode === 'same') return ['--review-mode', 'same', '--review-model', v(c.same.model), '--review-effort', v(c.same.effort), ...cap];
  return [
    '--review-mode', 'split',
    '--review-big-model', v(c.big.model), '--review-big-effort', v(c.big.effort),
    '--review-small-model', v(c.small.model), '--review-small-effort', v(c.small.effort),
    '--review-small-max-lines', String(c.smallMaxLines),
    ...cap
  ];
}

const SPECIAL_SPELLINGS: Record<string, string> = { xhigh: 'XHigh' };

/**
 * A Reviewer model or effort word as the board prints it (spec §7): the one home of those words for the Reviewer pickers (`client/src/lib/agents.ts` — the
 * Settings card and both launch sheets) and the Run detail line (`reviewerLabel`), so a word cannot read one way where it is picked and another where the run
 * that used it is shown. A word with a special spelling goes into `SPECIAL_SPELLINGS` above and nowhere else — `test/guards/review-words.test.ts` fails on
 * a second copy; every other word is capitalised.
 */
export function reviewWord(x: string): string {
  return SPECIAL_SPELLINGS[x] ?? x.charAt(0).toUpperCase() + x.slice(1);
}

const pairLabel = (p: ReviewConfig['same']): string =>
  `${p.model === null ? 'Agent default' : reviewWord(p.model)} · ${p.effort === null ? 'Default' : reviewWord(p.effort)}`;

/** One line saying who reviews, for a run row or a PR card. An unset config (a run recorded before the setting existed) is `Reviewer: default`. */
export function reviewerLabel(c: ReviewConfig | null | undefined): string {
  if (!c) return 'Reviewer: default';
  const cap = c.maxGroups === undefined ? '' : `, at most ${c.maxGroups} reviewer${c.maxGroups === 1 ? '' : 's'}`;
  if (c.mode === 'same') return `Reviewer: ${pairLabel(c.same)}${cap}`;
  return `Reviewer: big ${pairLabel(c.big)}, small ${pairLabel(c.small)} up to ${c.smallMaxLines} lines${cap}`;
}

/** A prompt or argument string that carries a review flag. Lookbehind keeps `--reviewed` (no letter after `--review-`) and `--preview-x` out. */
export const REVIEW_FLAG = /(?<![\w-])--review-[a-z]/;

/**
 * Subagent visibility (#611, docs/superpowers/specs/2026-11-24-subagent-visibility-design.md, "Shared types and derivation"). A parent waiting on a subagent
 * writes nothing to its own transcript, so the board cannot tell a healthy wait from a dead one by the parent alone; these derive what the dashboard's
 * per-subagent facts mean. They live here rather than in `client/src/lib/` because the server proxies the facts and a later server-side reader (a
 * notification, say) must not grow a second reading of them.
 *
 * Time since the subagent's transcript was last written, below which it is `working` — and below `SUBAGENT_STUCK_MS`, `quiet`. Fixed, not per type: a
 * test-running subagent can be silent for minutes, and v1 accepts that `quiet` covers it (spec Non-goals).
 */
export const SUBAGENT_QUIET_MS = 5 * 60_000;
/** Silent this long or longer, a running subagent is `stuck`. */
export const SUBAGENT_STUCK_MS = 20 * 60_000;

/** A finished run's end status that means it did not complete: the background notification said failed, killed or stopped. */
function endedBadly(job: SubagentJob): boolean {
  return job.endStatus === 'failed' || job.endStatus === 'killed' || job.endStatus === 'stopped';
}

/**
 * One subagent's state, in the spec's order: a bad `endStatus` is `killed` whatever `status` says (the dashboard closes a "didn't finish" row but an older one
 * may leave it running); `done` is `ended`; a running one with a `blockedReason` is `blocked`; then the since-write thresholds. **No `lastWriteAt` is
 * `working`, never `startedAt` as a stand-in** — today's dashboard sends no `lastWriteAt`, and a long healthy subagent must not read `stuck` just because BM
 * merged first. An unparseable stamp reads the same as an absent one.
 */
export function subagentState(job: SubagentJob, nowMs: number): SubagentState {
  if (endedBadly(job)) return 'killed';
  if (job.status === 'done') return 'ended';
  if (job.blockedReason != null) return 'blocked';
  const wrote = job.lastWriteAt == null ? NaN : Date.parse(job.lastWriteAt);
  if (Number.isNaN(wrote)) return 'working';
  const since = nowMs - wrote;
  if (since < SUBAGENT_QUIET_MS) return 'working';
  if (since < SUBAGENT_STUCK_MS) return 'quiet';
  return 'stuck';
}

/**
 * A running BACKGROUND subagent whose parent process is provably gone: nothing will wake that parent when it stops. Only `parentLive === false` proves it —
 * `null` (the probe failed) and absent (an older dashboard) prove nothing. A foreground subagent is never one: it ran inside the parent's process and died
 * with it, so there is nothing left to wake.
 */
export function isOrphan(job: SubagentJob, detail: SubagentDetail): boolean {
  return !endedBadly(job) && job.status === 'running' && job.background === true && detail.parentLive === false;
}

/**
 * The parent's badge: some running FOREGROUND subagent means the parent's turn is parked on that tool call, so a silent parent is waiting, not stuck —
 * `waiting-blocked` when one of those foreground jobs is itself `blocked` (a blocked background job does not park the parent). A job with no `background` key
 * (an older dashboard) never counts, so an older dashboard draws no badge rather than a false one. A dead parent (`parentLive === false`) is `null`: the
 * dashboard closes a foreground row only on its tool_result, so a killed parent leaves the row `running` forever, and "waiting" on a dead session is false.
 */
export function waitingOnSubagent(detail: SubagentDetail): 'waiting' | 'waiting-blocked' | null {
  if (detail.parentLive === false) return null;
  const fg = detail.agents.filter((a) => a.status === 'running' && !endedBadly(a) && a.background === false);
  if (fg.length === 0) return null;
  return fg.some((a) => a.blockedReason != null) ? 'waiting-blocked' : 'waiting';
}

/**
 * Is a tracker claim whose last heartbeat is `heartbeat` live at `nowMs`: the stamp parses to a finite time and is younger than `CLAIM_STALE_MS` (#657).
 * The ONE implementation of the window's arithmetic, read by the server's `isLive` (`server/src/tracker/claim.ts`, which keeps its own `released` check in
 * front), its dispatch re-check `itemClaimBlock` (`server/src/agents/dashboard-sessions.util.ts`) and the board's `claimReading`
 * (`client/src/lib/tracker.ts`) — three hand copies before, one of them `Number.isNaN` and one `Number.isFinite`. This rejects both NaN and ±Infinity;
 * `Date.parse` never yields an infinity, so neither caller's answer moved. The skill side (`backlog.mjs`, `tick-lib.mjs`) cannot import this and keeps a copy
 * of the WINDOW, pinned equal to `CLAIM_STALE_MS` by `test/guards/claim-window-twin.test.ts`.
 */
export function claimHeartbeatLive(heartbeat: string, nowMs: number): boolean {
  const beat = Date.parse(heartbeat);
  return Number.isFinite(beat) && nowMs - beat < CLAIM_STALE_MS;
}
