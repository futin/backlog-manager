import type { ClaimRecord, ClaimState, ClaimStopped, RunQueueItem, RunSessionUsage, RunStage, RunVerification } from '../../../shared/types';

/**
 * claim-state.ts — what a claim comment says about its item's STAGE, read tolerantly.
 *
 * Beside the claim rather than in `orchestrator/`, because two readers need it: `remote-runs.util.ts` draws another machine's run from it, and `tracker/` reads
 * which stage a claim ended at — and nothing in `tracker/` should have to import `orchestrator/` to ask that. Pure: no Nest, no client, no clock.
 */

/**
 * Every `RunStage`, as a `Record` so adding a member to the union is a compile
 * error here until it is classified — the same forcing `agents-shared.test.ts`
 * uses. Kept local because nothing else needs to ask "is this string a stage".
 */
const RUN_STAGE_SET: Record<RunStage, true> = {
  pending: true,
  preflight: true,
  dispatched: true,
  inspecting: true,
  reviewing: true,
  fixing: true,
  verifying: true,
  merging: true,
  merged: true,
  branched: true,
  failed: true,
  skipped: true,
  'needs-answers': true,
  ungroomed: true,
  parked: true
};

function isRunStage(value: unknown): value is RunStage {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(RUN_STAGE_SET, value);
}

export const isString = (v: unknown): v is string => typeof v === 'string';
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** `Number.isFinite`, not `typeof`, so a hand-edited `NaN` or `Infinity` cannot reach `foldUsage`'s sums either. */
const isFiniteOrNull = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v));

/**
 * The shape `orchestrate.mjs verify` writes. `cmd` is rendered as text by the run detail sheet, so an object there is a React crash, not a blank cell.
 * Exported for `orchestrator.service.ts`'s `sanitizeQueue`, which holds a local run file's rows to the same rule (#349) — one predicate, not two copies.
 */
export function isRunVerification(v: unknown): v is RunVerification {
  return isObject(v) && isString(v.cmd) && typeof v.ok === 'boolean' && isString(v.tail);
}

/**
 * The stage stamps `orchestrate.mjs` writes: the known stages whose stamp is text, and `{}` for anything that is not an object. Every duration on the Runs page
 * walks this map with `Object.entries`, which throws on `undefined` and walks a string character by character. Exported for the same second reader and the same
 * reason as `isRunVerification` above (#885).
 */
export function readStageAt(raw: unknown): Partial<Record<RunStage, string>> {
  const stageAt: Partial<Record<RunStage, string>> = {};
  if (!isObject(raw)) return stageAt;
  for (const [key, value] of Object.entries(raw)) {
    if (isRunStage(key) && isString(value)) stageAt[key] = value;
  }
  return stageAt;
}

/** A count of fix loops: the page sums it over a run's items, so one item without it turns the run's total into `NaN`. */
export function isFixLoops(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

// A runtime copy of `RunSessionUsage['kind']`, which the type annotation checks member by member but not for completeness — a kind missing here
// drops every entry of that kind from a remote run, and the compiler stays green (#628 added `limit`).
const USAGE_KINDS: ReadonlySet<unknown> = new Set<RunSessionUsage['kind']>(['execute', 'retry', 'fix', 'limit']);
const USAGE_NUMBERS = ['costUsd', 'turns', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'durationMs'] as const;

/**
 * The shape `orchestrate.mjs usage` writes. Every number field must be PRESENT — a finite number or `null` — because `foldUsage` tells "not measured" from
 * "measured" by `!== null`, so an absent `costUsd` (`undefined`) slipped past that test and turned the whole run's cost into `NaN` (#342). Exported for the
 * same second reader as `isRunVerification` above (#885): a local file's `usage` reaches the same `foldUsage`.
 */
export function isRunSessionUsage(v: unknown): v is RunSessionUsage {
  if (!isObject(v)) return false;
  if (!USAGE_KINDS.has(v.kind)) return false;
  if (v.sessionId !== null && !isString(v.sessionId)) return false;
  if (v.model !== null && !isString(v.model)) return false;
  if (!isString(v.endedAt)) return false;
  if (!USAGE_NUMBERS.every((key) => isFiniteOrNull(v[key]))) return false;
  if (v.loop !== undefined && !(typeof v.loop === 'number' && Number.isInteger(v.loop) && v.loop >= 0)) return false;
  if (v.peakContextTokens !== undefined && !isFiniteOrNull(v.peakContextTokens)) return false;
  return true;
}

/** The pair `orchestrate.mjs assume` writes. The run detail sheet prints both halves as text, for a local run (`sanitizeQueue`, #885) as for a remote one. */
export function isRunAssumption(v: unknown): v is RunQueueItem['assumptions'][number] {
  return isObject(v) && isString(v.question) && isString(v.answer);
}

/**
 * `ClaimRecord.state` → the `ClaimState` fields that have the right shape, and
 * nothing else. Never throws.
 *
 * TOLERANT rather than validated, and that is the contract rather than a
 * shortcut. `state` is a published comment on somebody's issue, written by
 * whatever build of `orchestrate.mjs` the other machine has installed and
 * editable by hand by anyone with write access. A reader that refused the
 * whole claim over one odd field would make a run disappear from every other
 * machine over a detail; this one keeps what it can read and lets the drawn
 * item say less. Array members are checked against their declared shape and a
 * member that fails is dropped alone: the Runs page renders `cmd` as text and
 * folds `costUsd`/`turns` as numbers, and a member that was merely "an object"
 * crashed the one and NaN'd the other (#342). Unknown keys pass through.
 */
export function readClaimState(raw: unknown): ClaimState {
  if (!isObject(raw)) return {};
  const out: ClaimState = {};
  if (isRunStage(raw.stage)) out.stage = raw.stage;
  if (isObject(raw.stageAt)) out.stageAt = readStageAt(raw.stageAt);
  for (const key of ['worktree', 'branch', 'sessionId', 'note'] as const) {
    const value = raw[key];
    if (value === null || isString(value)) out[key] = value;
  }
  if (isFixLoops(raw.fixLoops)) out.fixLoops = raw.fixLoops;
  if (Array.isArray(raw.verification)) out.verification = raw.verification.filter(isRunVerification);
  if (Array.isArray(raw.usage)) out.usage = raw.usage.filter(isRunSessionUsage);
  if (Array.isArray(raw.assumptions)) out.assumptions = raw.assumptions.filter(isRunAssumption);
  return out;
}

/** The longest stop reason kept, in UTF-16 code units. `backlog.mjs` holds its own copy and cuts the same way (`test/guards/stop-why-twin.test.ts`). */
export const STOP_WHY_MAX = 1000;

/**
 * `ClaimRecord.stopped`, or `null` when it holds no reason: the same tolerance as `readClaimState`, for the same reason. A bad `branch` or `uncommitted` is
 * dropped alone, so the reason survives. Both the release route and every reader go through here, so a hand-edited comment reads like a request body.
 */
export function readStopped(raw: unknown): ClaimStopped | null {
  if (!isObject(raw) || !isString(raw.why)) return null;
  const why = raw.why.trim();
  if (why === '') return null;
  const out: ClaimStopped = { why: why.length > STOP_WHY_MAX ? `${why.slice(0, STOP_WHY_MAX - 1)}…` : why };
  if (isString(raw.branch) && raw.branch !== '') out.branch = raw.branch;
  if (raw.uncommitted === true) out.uncommitted = true;
  return out;
}

/** The ms value of an ISO stamp, or `null` when it does not parse. */
export function ms(stamp: unknown): number | null {
  if (!isString(stamp)) return null;
  const t = Date.parse(stamp);
  return Number.isNaN(t) ? null : t;
}

/**
 * The item's stage as another machine can know it.
 *
 * A RELEASED claim whose `reason` is a stage says that stage: the driver
 * releases at a terminal stage WITHOUT a final state heartbeat, passing the
 * stage as the release reason (`stage <n> merged` → `release … merged`), so
 * the claim's `state.stage` is still the stage before it — `merging`, for a
 * merged item. A release for any other reason (`resumed`, `stale`) is not a
 * stage and falls through to `state`. No state at all reads as `preflight`,
 * the stage at which a run claims.
 */
export function stageOf(record: ClaimRecord, state: ClaimState): RunStage {
  if (record.released !== undefined && isRunStage(record.released.reason)) return record.released.reason;
  return state.stage ?? 'preflight';
}

/**
 * The item's `stageAt`, plus the arrival `stageOf` read off a terminal release.
 *
 * The same missing heartbeat `stageOf` works around leaves `state.stageAt` one
 * stage short: it stops at `merging` on an item `stageOf` calls `merged`. Every
 * reader of `stageAt` takes a key's presence as "the item arrived here"
 * (`stepperDots`) and the next key's stamp as the end of the previous stage's
 * span (`itemStageSpans`), so without this a remote merged item drew `merged`
 * hollow and `merging` with no duration while its row said `merged`.
 * `released.at` is when the driver let go at that stage — the closest instant
 * another machine can know. A stamp the state already carries wins: it is the
 * driver's own clock, and a newer build may publish the final heartbeat.
 */
export function stageAtOf(record: ClaimRecord, state: ClaimState): Partial<Record<RunStage, string>> {
  const stageAt = { ...(state.stageAt ?? {}) };
  const released = record.released;
  if (released !== undefined && isRunStage(released.reason) && !(released.reason in stageAt) && ms(released.at) !== null) {
    stageAt[released.reason] = released.at;
  }
  return stageAt;
}
