import { RUN_STALE_MS } from '../../../shared/types';
import type { ClaimFinished, RemoteRun, RunAttention, RunQueueItem, RunVerification } from '../../../shared/types';
import { parseAttention } from '../tracker/attention';
import { claimsByIssue, isQueueTotal } from '../tracker/claim';
import type { ParsedClaim } from '../tracker/claim';
import { isString, ms, readClaimState, stageAtOf, stageOf } from '../tracker/claim-state';
import type { GithubComment } from '../tracker/github.client';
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
 * The derivation
 * ========================================================================= */

export interface DeriveRemoteRunsInput {
  /** `owner/name`. */
  repo: string;
  /** THIS machine's registry paths for the repo, in registry order and never empty — never anything a claim says. The first is each run's `project`. */
  projects: readonly string[];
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

/** A queue item from an issue's newest claim in the group, defaulted the way
 *  `makeQueueItem` defaults a fresh one. */
/**
 * A remote item's verification with every `tail` but the LAST entry's emptied — every entry, its order, `cmd` and `ok` kept (#761). Tails were 504 KB of a
 * 1.09 MB runs payload, sent every 5 s per open tab, and only the last entry's tail is ever drawn: the client renders a remote run through `remoteAsLive`
 * then `rowsFromLive` (`client/src/lib/run-detail.ts`), which reads the tail of the last entry alone; `remoteAsArchive` strips every tail; `run-stats.ts`
 * reads `ok`. A current driver publishes no output at all (#1030, `claimStateOf` in `orchestrate.mjs`), so this trims only what an older one, or a claim
 * comment from before that, still carries. The type stays `RunVerification` (`tail: string`), so `''` rather than an absent key. Local runs are untouched:
 * their queue is the run file's,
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
  // Freshness is asked of a `running` run only, as `OrchestratorService.runs()` asks it (#878): a finished one's last heartbeat can be a minute old, and a
  // reader that trusts the flag would count its frozen items as active.
  return resumed ? { status: 'running', fresh } : { status: finished.status, fresh: false };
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
  const { repo, projects, issueTitle, localRunIds, nowMs, writers } = input;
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
      project: projects[0],
      projects: [...projects],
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
