import { RUN_STALE_MS } from '../../../shared/types';
import type {
  ClaimFinished,
  ClaimRecord,
  ClaimState,
  RemoteRun,
  RunAttention,
  RunQueueItem,
  RunSessionUsage,
  RunStage,
  RunVerification
} from '../../../shared/types';
import { claimsByIssue, isQueueTotal } from '../tracker/claim';
import type { ParsedClaim } from '../tracker/claim';
import type { GithubComment } from '../tracker/github.client';
import { readMarked } from '../tracker/marker.util';
import type { WriterLookup } from '../tracker/trust.util';

/**
 * remote-runs.util.ts — a run another machine drove, assembled from the claim
 * comments one tracker repository carries (task-48, spec §7.3).
 *
 * Pure, the way `tracker/claim.ts` is: no Nest, no client, and no clock of its
 * own — `nowMs` is handed in. `RemoteRunsService` is the Nest half, and all it
 * does is feed this the poller's cached comments per connected repo.
 *
 * ## Why a run can be rebuilt from its claims at all
 *
 * Every claim a run takes carries the same `run` object (`ClaimRun`, the run
 * facts, redundantly on purpose) and — through every `heartbeat` — the
 * item's `state`. Group the repo's claims by `run.runId` and the group IS the
 * run, as far as another machine can know it: one queue item per issue, the
 * run's modes off any member, and `finished` on whichever claim `finish`
 * stamped. Nothing here asks a file, because the file is on the other machine.
 *
 * What it cannot rebuild is the part of the queue the run has not claimed yet:
 * no claim, no comment, nothing to read. It can say how MANY there are — every
 * claim publishes the queue's length (`ClaimRun.queueTotal`) — but not which.
 * The Runs page says so rather than pretending the queue is complete.
 */

/* =========================================================================
 * The tolerant read of `ClaimRecord.state`
 * ========================================================================= */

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

/* =========================================================================
 * Attention comments
 * ========================================================================= */

/**
 * The start of `ATTENTION_LINE`, as a plain string: what the tracker poller keeps a cached comment's body for (`keepsBody`, #712), so an attention entry's
 * text survives the cache dropping every other conversation comment's. A test pins `ATTENTION_LINE` to begin with it.
 */
export const ATTENTION_PREFIX = '<!-- bm:attention';

/**
 * The attention marker, line 1 of an attention comment:
 * `<!-- bm:attention kind=<kind> run=<runId> -->`.
 *
 * Written by `orchestrate.mjs attention` (its `ATTENTION_MARKER`), which cannot
 * import this file — a plugin skill's `tools/` stands alone — so the two agree
 * through a SOURCE-READING guard (`test/runs/remote-runs.test.ts`, G-1), the way
 * `labels.ts` and `connect`'s issue forms do, and never through an import.
 *
 * Strict on purpose: the kinds are `RunAttention['kind']`'s three and nothing
 * else, and the run id is `init`'s `run-YYYYMMDD-HHMMSS` shape. A comment that
 * merely mentions the marker, or carries a kind this build does not know, is an
 * ordinary comment — the same "not a claim" posture `parseClaim` takes.
 */
export const ATTENTION_LINE = /^<!-- bm:attention kind=(needs-answers|parked|fix-exhausted) run=(run-\d{8}-\d{6}) -->$/;

export interface ParsedAttention {
  kind: RunAttention['kind'];
  runId: string;
  detail: string;
}

/**
 * One comment → the attention entry in it, or `null`.
 *
 * The marker must be LINE 1 — a quote of it further down a conversation
 * comment is not an attention entry. That check and the author's are both
 * `readMarked`'s, shared with the two JSON records (#914). The detail is
 * everything after it with the leading `@login ` mention removed: the mention exists to make a phone
 * buzz, and the Runs page already knows who it is talking to.
 *
 * Its author must pass `trustedAssociation`, the rule `parseClaim` applies (#266) — over the author's login and `writers` since #595, so a read-only org member
 * is as outside as a stranger: `attention` posts through a token of ours, so a marker in an outsider's
 * comment is an imitation — on a public tracker repo anyone can comment, and without this one forged line would hang a "needs answers" banner with text of
 * the outsider's choosing on a real remote run.
 */
export function parseAttention(comment: Pick<GithubComment, 'body' | 'author_association' | 'user'>, writers: WriterLookup): ParsedAttention | null {
  const marked = readMarked(comment, writers, ATTENTION_LINE);
  if (marked === null) return null;
  const { match, rest } = marked;
  const detail = rest.trim().replace(/^@[A-Za-z0-9-]+\s*/, '');
  return { kind: match[1] as RunAttention['kind'], runId: match[2], detail };
}

/* =========================================================================
 * The derivation
 * ========================================================================= */

export interface DeriveRemoteRunsInput {
  /** `owner/name`. */
  repo: string;
  /** THIS machine's registry path for the repo — never anything a claim says. */
  project: string;
  /** The repo's cached comments, every issue at once. */
  comments: Iterable<GithubComment>;
  /** The cached issue's title, or `null` when the issue is not cached. */
  issueTitle: (issueNumber: number) => string | null;
  /** Every run id this machine holds a run file for — current or archived. */
  localRunIds: ReadonlySet<string>;
  nowMs: number;
  /** The poller's permission verdicts for the repo (#595) — `TrackerPollerService.writerLookup`. Claims and attention comments by a `MEMBER` or
   *  `COLLABORATOR` count only where it answers `true`. */
  writers: WriterLookup;
}

const ISSUE_TAIL = /\/issues\/(\d+)$/;

/** The ms value of an ISO stamp, or `null` when it does not parse. */
function ms(stamp: unknown): number | null {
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
function stageOf(record: ClaimRecord, state: ClaimState): RunStage {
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
function stageAtOf(record: ClaimRecord, state: ClaimState): Partial<Record<RunStage, string>> {
  const stageAt = { ...(state.stageAt ?? {}) };
  const released = record.released;
  if (released !== undefined && isRunStage(released.reason) && !(released.reason in stageAt) && ms(released.at) !== null) {
    stageAt[released.reason] = released.at;
  }
  return stageAt;
}

/** A queue item from an issue's newest claim in the group, defaulted the way
 *  `makeQueueItem` defaults a fresh one. */
/**
 * A remote item's verification with every `tail` but the LAST entry's emptied — every entry, its order, `cmd` and `ok` kept (#761). Tails were 504 KB of a
 * 1.09 MB runs payload, sent every 5 s per open tab, and only the last entry's tail is ever drawn: the client renders a remote run through `remoteAsLive`
 * then `rowsFromLive` (`client/src/lib/run-detail.ts`), which reads the tail of the last entry alone; `remoteAsArchive` strips every tail; `run-stats.ts`
 * reads `ok`. The type stays `RunVerification` (`tail: string`), so `''` rather than an absent key. Local runs are untouched: their queue is the run file's,
 * which other code reads through `OrchestratorService.runs()`.
 */
function lastTailOnly(entries: readonly RunVerification[]): RunVerification[] {
  return entries.map((entry, i) => (i === entries.length - 1 ? entry : { cmd: entry.cmd, ok: entry.ok, tail: '' }));
}

function queueItemOf(issueNumber: number, claim: ParsedClaim, title: string | null): RunQueueItem {
  const state = readClaimState(claim.record.state);
  const item: RunQueueItem = {
    // The inside-a-run spelling: a bare issue number, never `#31` or a URN.
    id: String(issueNumber),
    title: title ?? `#${issueNumber}`,
    stage: stageOf(claim.record, state),
    sessionId: state.sessionId ?? null,
    worktree: state.worktree ?? null,
    branch: state.branch ?? null,
    // Not published (`ClaimState` does not carry it), so unknown here.
    permissionMode: null,
    // Always `null` for a remote run, and not for want of a field to publish
    // it in: a pid is meaningful only on the machine whose kernel minted it,
    // so carrying another machine's across would be a number this one could
    // signal by accident. The one reader (`cmdAbort`) never sees a remote
    // run at all — it reads this machine's own run file.
    pid: null,
    fixLoops: state.fixLoops ?? 0,
    stageAt: stageAtOf(claim.record, state),
    verification: lastTailOnly(state.verification ?? []),
    questions: [],
    note: state.note ?? null,
    assumptions: state.assumptions ?? [],
    claim: { commentId: claim.commentId }
  };
  if (state.usage !== undefined) item.usage = state.usage;
  return item;
}

/**
 * The run's status and freshness from its claims (the item's Decision 5):
 *
 *   * `F` is the newest `finished` stamp in the group, by `finished.at`.
 *   * If `F` exists and no OTHER claim's `heartbeat` is later than `F.at`, the
 *     run is `F.status` (see the loop below for why F's own claim is excluded).
 *   * Otherwise it is `running`, fresh while the newest heartbeat is younger
 *     than `RUN_STALE_MS`.
 *
 * Deliberately NOT spec §7.3's "else the last-touched claim's outcome": that
 * would report a crashed run — every heartbeat stale, never finished — as
 * having finished, and "a crashed run renders as crashed, never as nothing"
 * holds for a remote run too. `running && !fresh` is what the Runs page already
 * draws as crashed. The "heartbeat later than `F.at`" clause is a run that was
 * paused and then resumed: its re-claims heartbeat after the `paused` stamp.
 */
function statusOf(claims: readonly ParsedClaim[], nowMs: number): { status: RemoteRun['status']; fresh: boolean } {
  let finished: ClaimFinished | null = null;
  let finishedAt = -Infinity;
  let finishedOn = -1;
  let newestBeat = -Infinity;
  for (const { commentId, record } of claims) {
    const beat = ms(record.heartbeat);
    if (beat !== null && beat > newestBeat) newestBeat = beat;
    const f = record.finished;
    const at = f === undefined ? null : ms(f.at);
    if (f !== undefined && at !== null && at > finishedAt) {
      finished = f;
      finishedAt = at;
      finishedOn = commentId;
    }
  }
  const fresh = newestBeat !== -Infinity && nowMs - newestBeat < RUN_STALE_MS;
  if (finished === null) return { status: 'running', fresh };

  // "A heartbeat later than F" is asked of every claim EXCEPT the one carrying
  // F. `finish` stamps through the heartbeat route, and on a claim that is
  // still unreleased (a `needs-answers` item keeps its claim) that request
  // also moves the heartbeat — to the SERVER's clock, milliseconds after the
  // `at` the CLI chose. Counting it would read every such run as resumed the
  // instant it finished. Nothing is lost by the exclusion: a resumed run
  // re-claims its held items, and a re-claim is a takeover that posts a NEW
  // comment (`GithubSource.claim`), so a resume always heartbeats elsewhere.
  let resumed = false;
  for (const { commentId, record } of claims) {
    if (commentId === finishedOn) continue;
    const beat = ms(record.heartbeat);
    if (beat !== null && beat > finishedAt) resumed = true;
  }
  return resumed ? { status: 'running', fresh } : { status: finished.status, fresh };
}

/**
 * Every run one repository's claim comments describe, minus the ones this
 * machine holds a run file for.
 *
 * A run whose `runId` is in `localRunIds` is DROPPED, never merged: the local
 * journal is the richer record and the one this machine's controls act on, and
 * overlaying claim state onto it field by field would make "which one is
 * right" a per-field question. Claims without a `run` (a hand `start`) belong
 * to no run and are ignored.
 */
export function deriveRemoteRuns(input: DeriveRemoteRunsInput): RemoteRun[] {
  const { repo, project, issueTitle, localRunIds, nowMs, writers } = input;
  const comments = [...input.comments];

  // runId → issue number → that issue's claims in this run.
  const groups = new Map<string, Map<number, ParsedClaim[]>>();
  for (const [issueNumber, claims] of claimsByIssue(comments, writers)) {
    for (const claim of claims) {
      const runId = claim.record.run?.runId;
      if (!isString(runId) || localRunIds.has(runId)) continue;
      let byIssue = groups.get(runId);
      if (byIssue === undefined) groups.set(runId, (byIssue = new Map()));
      const bucket = byIssue.get(issueNumber);
      if (bucket === undefined) byIssue.set(issueNumber, [claim]);
      else bucket.push(claim);
    }
  }
  if (groups.size === 0) return [];

  // Attention comments, keyed by run.
  const attention = new Map<string, Array<{ at: string; commentId: number; entry: RunAttention }>>();
  for (const comment of comments) {
    const parsed = parseAttention(comment, writers);
    if (parsed === null || !groups.has(parsed.runId)) continue;
    const tail = isString(comment.issue_url) ? ISSUE_TAIL.exec(comment.issue_url) : null;
    if (tail === null) continue;
    const list = attention.get(parsed.runId) ?? [];
    list.push({ at: comment.created_at, commentId: comment.id, entry: { id: tail[1], kind: parsed.kind, detail: parsed.detail } });
    attention.set(parsed.runId, list);
  }

  const out: RemoteRun[] = [];
  for (const [runId, byIssue] of groups) {
    const all: ParsedClaim[] = [];
    const newest: Array<{ issueNumber: number; claim: ParsedClaim }> = [];
    for (const [issueNumber, claims] of byIssue) {
      all.push(...claims);
      // `claimsByIssue` sorts each bucket ascending by comment id, and the
      // bucket here keeps that order: the last one is the newest.
      newest.push({ issueNumber, claim: claims[claims.length - 1] });
    }
    // The queue in the order the run took its items: by claim `at`, ties (and
    // unparseable stamps) broken by comment id so the order is total.
    newest.sort((a, b) => (ms(a.claim.record.at) ?? 0) - (ms(b.claim.record.at) ?? 0) || a.claim.commentId - b.claim.commentId);

    // The run facts off the newest claim in the group — every claim carries all
    // of them, so any would do, and the newest is the one least likely to predate
    // a mode change (`mergeMode` is the EFFECTIVE mode, which can degrade).
    const lead = all.reduce((a, b) => (b.commentId > a.commentId ? b : a));
    const run = lead.record.run!;
    // The machine the run is on (multi-dashboard task 6), off the newest claim that NAMES one rather than off `lead`: a claim written by a build from
    // before `ClaimRecord.host` carries none, and a run whose driver was upgraded mid-run must not read as hostless because its newest claim is old-style.
    // Newest, not first, because a run's claims are all its driver's, and the newest is the one least likely to predate a `BM_MACHINE_NAME` change.
    // An empty string is no host: `hostIdentity` never writes one, so it can only be a hand edit, and it names no machine.
    let host: string | null = null;
    let hostOn = -1;
    for (const { commentId, record } of all) {
      if (isString(record.host) && record.host !== '' && commentId > hostOn) {
        host = record.host;
        hostOn = commentId;
      }
    }

    // The whole queue's length, off the newest claim that PUBLISHES one, for the reason `host` above is read that way: a driver replaced mid-run by an older
    // build writes none. Raised to the claims seen, so a hand-edited number can never draw `3 of 2`.
    let queueTotal: number | null = null;
    let queueTotalOn = -1;
    for (const { commentId, record } of all) {
      const total: unknown = record.run?.queueTotal;
      if (isQueueTotal(total) && commentId > queueTotalOn) {
        queueTotal = Math.max(total, newest.length);
        queueTotalOn = commentId;
      }
    }

    let updated = -Infinity;
    let updatedAt = run.startedAt;
    // A `stale` release is NOT this run's stamp: `GithubSource.claim` writes it
    // when ANOTHER session retires a claim it judged dead, and a person's
    // release route writes it for the same judgement. Counting it made a run
    // that died 19s after its claim read, a day later, as last heard from the
    // minute some other driver reaped it — "last heartbeat" and elapsed both
    // stretched to the reaper's clock (2026-10-17, run-20261016-163408).
    for (const { record } of all) {
      const released = record.released?.reason === 'stale' ? undefined : record.released?.at;
      for (const stamp of [record.heartbeat, released, record.finished?.at]) {
        const t = ms(stamp);
        if (t !== null && t > updated) {
          updated = t;
          updatedAt = stamp as string;
        }
      }
    }

    const { status, fresh } = statusOf(all, nowMs);
    const notes = (attention.get(runId) ?? []).sort((a, b) => a.commentId - b.commentId).map((a) => a.entry);

    out.push({
      runId,
      project,
      status,
      startedAt: run.startedAt,
      updatedAt,
      maxItems: run.maxItems ?? null,
      base: run.base,
      mergeMode: run.mergeMode,
      mergeModeEffective: run.mergeMode,
      mergeModeNote: null,
      // A claim carries no PR fields (it has no room for them, and a remote run is read-only), so both are `null` here even for a `pr` run — the board
      // learns the run is a PR run from `mergeMode`, and the link, which only the driving machine's run file holds, does not travel.
      prTarget: null,
      prUrl: null,
      questionMode: run.questionMode,
      driver: null,
      queue: newest.map(({ issueNumber, claim }) => queueItemOf(issueNumber, claim, issueTitle(issueNumber))),
      attention: notes,
      fresh,
      remote: true,
      repo,
      host,
      queueTotal
    });
  }
  // Newest run first, the order every other run list on the page uses.
  return out.sort((a, b) => (ms(b.startedAt) ?? 0) - (ms(a.startedAt) ?? 0));
}
