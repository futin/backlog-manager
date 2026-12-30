import { Body, Controller, HttpException, Post, UseGuards } from '@nestjs/common';

import { ItemsService } from './items.service';
import { SameOriginPostGuard } from '../origin.guard';
import { isQueueTotal } from '../tracker/claim';
import { readStopped } from '../tracker/claim-state';
import { isNextList } from '../tracker/groom-queue';
import { KIND_NAMES } from '../tracker/labels';
import { ANY_MARKER_LINE, hasMarkerLine } from '../tracker/marker.util';
import { isMergeMode, isQuestionMode } from '../../../shared/agent';
import { CLAIM_FINISHED_STATUSES, CLAIM_MARKER, MERGE_MODES, POINTS, QUESTION_MODES, isPoints } from '../../../shared/types';
import type { CreatedItem } from './sources/source';
import { answer } from './write-answer.util';
import { optional, required, text, writable } from './write-gate.util';
import type {
  ClaimCounters,
  ClaimFinished,
  ClaimFinishedStatus,
  ClaimResult,
  ClaimRun,
  ItemBodyResult,
  ItemPlanReviewRequest,
  ItemPlanReviewResult,
  ItemPointsRequest,
  ItemPointsResult,
  ItemReviewRequest,
  ItemReviewResult,
  ItemUnholdRequest,
  ItemUnholdResult,
  Section,
  Unchecked
} from '../../../shared/types';

/**
 * items-write.controller.ts — twelve of a tracker project's thirteen item write routes: task-46's seven (spec §6.2), the eighth, `queue` (the orchestrator:queued
 * spec's §2), the tenth, `review` (the execute pr-mode spec's decision 9), the eleventh, `plan-review` (backlog-tick), the twelfth, `points`, and the
 * thirteenth, `unhold`.
 * The ninth item write, `POST /api/items/abort` (#225), is NOT here: it calls the dashboard, so it lives in
 * `agents/items-abort.controller.ts` and gates and maps through the same `writable`, `required` (`write-gate.util.ts`) and `answer`
 * (`write-answer.util.ts`) these routes use.
 *
 * ## What this file is, and what it deliberately is not
 *
 * Twelve thin pass-throughs. Every route does the same four things in the same
 * order and nothing else: rebuild the body field by field, ask
 * `ItemsService.writerFor` whether this project can be written to at all, call
 * one `ItemWriter` method, and turn its `WriteRefusal` into a status. No route
 * here talks to GitHub, holds a token, or knows what a claim is — all three
 * live behind the writer seam, which is what keeps "where can this process
 * write" answerable by reading `github.source.ts` alone.
 *
 * **The token never leaves the server.** It is read per call inside the
 * adapter (`token.util.ts`) and no response shape here carries it; a project
 * with no token gets a 503 naming the ENVIRONMENT VARIABLE, which is the thing
 * an operator can act on, and never the value.
 *
 * ## Why these are guarded like the agents POSTs
 *
 * `@UseGuards(SameOriginPostGuard)` on every one of them, imported from the
 * server root (`server/src/origin.guard.ts`), where the guard has lived since
 * #593 because every module with a POST uses it. These routes CREATE AND CLOSE ISSUES in
 * somebody's repository with a credential the browser never sees, which is a
 * strictly larger consequence than the dispatch route the guard was written
 * for: a hidden cross-origin form auto-submit needs no CORS preflight, and
 * without the guard any page in the developer's browser could file issues, edit
 * bodies and close items. `test/agents/agents-origin-guard.test.ts`'s route list is
 * where the guarded set lives, and it grew by every one of these.
 *
 * A JSON POST with NO `Origin` at all still passes, deliberately and by the
 * guard's existing rule — because the CLI is exactly that caller.
 * `backlog.mjs` in API mode is a Node process, not a browser, and requiring an
 * origin would break every skill while adding nothing a browser cannot already
 * forge.
 *
 * ## The refusal order, and why it is fixed
 *
 * Malformed body (400) · unregistered project (404) · files project (400) ·
 * unsupported marker (400) · no token (503) · sync off (409, #17 — checked by
 * the adapter as the first step of the item's write chain, so before any
 * outbound call) · issue not found (404) · rate limited (429) · anything else
 * from GitHub (502).
 *
 * The first four are answered here, before the adapter is reached, so none of
 * them can make a network call — which is the property `test/tracker-write.
 * test.ts` asserts directly: a `files` project, an unregistered path, an
 * unsupported marker and a missing token all answer with `fetch` untouched.
 * The last four are the adapter's verdict, mapped one-to-one; no route invents
 * a status of its own.
 */
@Controller('api/items')
@UseGuards(SameOriginPostGuard)
export class ItemsWriteController {
  constructor(private readonly items: ItemsService) {}

  /**
   * A new item. `section` becomes the `type:*` label — the label IS the
   * section, so this is what decides which column it lands in on every machine.
   */
  @Post('create')
  async create(@Body() body: Record<string, unknown> | undefined): Promise<CreatedItem> {
    const raw = body ?? {};
    const project = required(raw.project, 'project');
    const section = text(raw.section);
    if (!CREATABLE_SECTIONS.includes(section as Section)) {
      throw new HttpException({ error: `section must be one of ${CREATABLE_SECTIONS.join(', ')}` }, 400);
    }
    const title = required(raw.title, 'title');
    // The body is taken VERBATIM — not trimmed, not defaulted to a template.
    // It is the item's text, composed by the skill, and a server that trimmed
    // it would silently change bytes a groom is about to diff against.
    const itemBody = typeof raw.body === 'string' ? raw.body : '';
    const kind = raw.kind === undefined ? undefined : text(raw.kind);
    if (kind !== undefined && !KIND_NAMES.includes(kind)) {
      // A 400 rather than a dropped field: a caller that asked for a label this
      // build does not know has made a mistake worth hearing about, and GitHub
      // would otherwise CREATE the label silently on first use — a mystery grey
      // label instead of a refusal.
      throw new HttpException({ error: `kind must be one of ${KIND_NAMES.join(', ')}` }, 400);
    }
    // A 400 for `kind`'s reason: `points:4` would be a label no reader of ours takes for a score.
    const points = raw.points;
    if (points !== undefined && !isPoints(points)) {
      throw new HttpException({ error: `points must be one of ${POINTS.join(', ')}` }, 400);
    }
    const from = raw.from === undefined ? undefined : text(raw.from);

    const lookup = this.items.writerFor(project);
    const w = writable(lookup);
    return answer(
      await w.writer.create(w.project, w.marker, {
        project,
        section: section as Section,
        title,
        body: itemBody,
        kind,
        // Strictly `=== true`, the same parse rule `remoteControl` follows on
        // the dispatch route: anything else means off.
        runnerFix: raw.runnerFix === true,
        // `=== true` for the same reason, and the label rides this create call — see `GithubSource.create`.
        planReview: raw.planReview === true,
        points,
        from
      })
    );
  }

  /**
   * `move <id> done|out-of-scope`, with the Outcome as the closing comment — and `open`, which gives a finished issue back when the run that closed it opened
   * no pull request (#1022). `orchestrate.mjs reopen-merged` is the one caller of `open`; `backlog.mjs move` does not offer it.
   */
  @Post('state')
  async state(@Body() body: Record<string, unknown> | undefined): Promise<{ id: string; status: string; url: string }> {
    const raw = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    const status = text(raw.status);
    if (status !== 'done' && status !== 'out-of-scope' && status !== 'open') {
      throw new HttpException({ error: 'status must be done, out-of-scope or open' }, 400);
    }
    const outcome = typeof raw.outcome === 'string' ? raw.outcome : '';
    // Posted as it stands, under this server's own (trusted) account: an Outcome that OPENED with a marker would be read back as that record (#914).
    if (hasMarkerLine(outcome, ANY_MARKER_LINE)) {
      throw new HttpException({ error: 'outcome must not start with a bm: comment marker — put a sentence before it' }, 400);
    }

    const w = writable(this.items.writerFor(project));
    return answer(await w.writer.state(w.project, w.marker, { project, id, status, outcome }));
  }

  /** Take the issue. The protocol's entry point — see `tracker/claim.ts`. */
  @Post('claim')
  async claim(@Body() body: Record<string, unknown> | undefined): Promise<ClaimResult> {
    const raw = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    const phase = text(raw.phase);
    if (phase !== 'groom' && phase !== 'execute') {
      throw new HttpException({ error: 'phase must be groom or execute' }, 400);
    }
    const session = required(raw.session, 'session');
    const host = optional(raw.host, 'host');
    const run = claimRunOf(raw.run);
    const next = nextOf(raw.next, id, phase);

    const w = writable(this.items.writerFor(project));
    return answer(await w.writer.claim(w.project, w.marker, { project, id, phase, session, host, run, next }));
  }

  /** Give it back, billing the counters the CALLER computed — the CLI is the
   *  biller, here as in `stopItem`. `runId` (bug-42) is the optional assertion
   *  "this is my run's claim", which is how an abort session that is not the
   *  holder releases a live claim — see `runIdOf` and `GithubSource.release`.
   *  `host` (bug-48) is its human sibling, "this is my MACHINE's claim", which
   *  is how `backlog.mjs abort` clears a fresh claim left by a session killed
   *  mid-item — validated by the same `optional` the `claim` route's `host`
   *  uses, since it is the same field answering a question about the same
   *  record. `stopped` is the one field here that is never a 400: a reason this
   *  cannot read is left out, because a reason must never keep a claim held. */
  @Post('release')
  async release(@Body() body: Record<string, unknown> | undefined): Promise<ClaimResult> {
    const raw = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    const commentId = commentIdOf(raw.commentId);
    const session = required(raw.session, 'session');
    const reason = required(raw.reason, 'reason');
    const counters = countersOf(raw.counters);
    const runId = runIdOf(raw.runId);
    const host = optional(raw.host, 'host');
    const stopped = readStopped(raw.stopped) ?? undefined;

    const w = writable(this.items.writerFor(project));
    return answer(await w.writer.release(w.project, w.marker, { project, id, commentId, session, reason, counters, runId, host, stopped }));
  }

  /** Say the session is still alive; carry the driver's opaque `state` when
   *  given, and `finish`'s `finished` stamp — the one field this route also
   *  accepts on a RELEASED claim (see `GithubSource.heartbeat`). `session` is
   *  required and `runId` optional for the same reasons they are on `release`:
   *  a heartbeat names its author, and a resumed driver proves itself by its
   *  run (bug-45). */
  @Post('heartbeat')
  async heartbeat(@Body() body: Record<string, unknown> | undefined): Promise<ClaimResult> {
    const raw = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    const commentId = commentIdOf(raw.commentId);
    const session = required(raw.session, 'session');
    const runId = runIdOf(raw.runId);
    const finished = claimFinishedOf(raw.finished);

    const w = writable(this.items.writerFor(project));
    // `state` is the ONE field on these thirteen routes taken outright. It is the
    // `ClaimState` task-47's driver publishes, round-tripped into a comment this
    // app wrote and back out again, and both its readers go through
    // `readClaimState`, which drops what is not well formed. Task-48's remote-run
    // assembly only DRAWS it. `tracker/hold.ts` decides on ONE field, `stage`: a
    // wrong one here can put a hold on the issue or hide one, never start
    // anything, and only the claim's own holder or run can send it. `run`, one route over, is the opposite case and is validated
    // field by field for exactly that reason — and so is `finished`, which a
    // derived run's status is decided from.
    return answer(await w.writer.heartbeat(w.project, w.marker, { project, id, commentId, session, runId, state: raw.state, finished }));
  }

  /** Groom's route — the ONE route that rewrites an item's body (§6.4), behind
   *  an `ifUpdatedAt` check against a fresh read. */
  @Post('body')
  async body(@Body() body: Record<string, unknown> | undefined): Promise<ItemBodyResult> {
    const raw = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    const itemBody = typeof raw.body === 'string' ? raw.body : '';
    const ifUpdatedAt = required(raw.ifUpdatedAt, 'ifUpdatedAt');
    // Three states, and `undefined` is one of them — see `ItemBodyRequest.
    // runnerFix`. A non-boolean is a 400 rather than a coerced value for the
    // reason `kind` is: a caller that sent `'yes'` meant something, and
    // dropping it would leave the marker silently unset on an item a groom
    // just decided repairs the runner.
    if (raw.runnerFix !== undefined && typeof raw.runnerFix !== 'boolean') {
      throw new HttpException({ error: 'runnerFix must be a boolean' }, 400);
    }
    const runnerFix = raw.runnerFix as boolean | undefined;
    // `planReview` is `runnerFix`'s twin in every respect, the 400 included: a tick's groom that sent `'yes'` meant to mark a plan for review, and dropping
    // it would leave an unattended plan looking approved to every gate.
    if (raw.planReview !== undefined && typeof raw.planReview !== 'boolean') {
      throw new HttpException({ error: 'planReview must be a boolean' }, 400);
    }
    const planReview = raw.planReview as boolean | undefined;
    // #341: the caller's own session, so a groom holding the item's claim pins the body it wrote. `optional`, like `host`: absent is a value (no pin is
    // attempted), a blank is a mistake worth a 400.
    const session = optional(raw.session, 'session');

    const w = writable(this.items.writerFor(project));
    return answer(await w.writer.patchBody(w.project, w.marker, { project, id, body: itemBody, ifUpdatedAt, runnerFix, planReview, session }));
  }

  /** Append a comment. Execute's failure path: the Outcome is recorded and the
   *  item does not move. */
  @Post('comment')
  async comment(@Body() body: Record<string, unknown> | undefined): Promise<{ commentId: number; url: string }> {
    const raw = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    const itemBody = typeof raw.body === 'string' ? raw.body : '';
    if (itemBody.trim() === '') throw new HttpException({ error: 'body is required' }, 400);
    // The claim marker ALONE (#914): a claim has its own route, which runs the protocol. Tick outcomes and attention entries are posted through this one.
    if (hasMarkerLine(itemBody, CLAIM_MARKER)) {
      throw new HttpException({ error: 'body must not start with the claim marker — a claim is taken through /api/items/claim' }, 400);
    }

    const w = writable(this.items.writerFor(project));
    return answer(await w.writer.comment(w.project, w.marker, { project, id, body: itemBody }));
  }

  /**
   * The eighth route (the orchestrator:queued spec, §2): add or remove the
   * advisory `orchestrator:queued` label. The driver's only way to GitHub for
   * it — the headless session never sees the token.
   *
   * `queued` must be a literal boolean, and a non-boolean is a 400 rather than
   * a coerced value for the reason `body`'s `runnerFix` is: a caller that sent
   * `'yes'` meant something, and coercing `'false'` to truthy would add the
   * label a sweep was trying to take off.
   */
  @Post('queue')
  async queue(@Body() body: Record<string, unknown> | undefined): Promise<{ id: string; queued: boolean }> {
    const raw = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    if (typeof raw.queued !== 'boolean') throw new HttpException({ error: 'queued must be a boolean' }, 400);
    const queued = raw.queued;

    const w = writable(this.items.writerFor(project));
    return answer(await w.writer.queue(w.project, w.marker, { project, id, queued }));
  }

  /**
   * The tenth route (the execute pr-mode spec, decision 9): add or remove the `in-review` label that guards an item while its PR is open. Execute in `pr`
   * mode adds it after a successful push; a person removes it (`backlog.mjs review <id> off`) when the PR closes unmerged.
   *
   * `inReview` must be a literal boolean, a 400 otherwise, for `queue`'s reason: coercing `'false'` to truthy would add the guard somebody was trying to
   * lift, and a stuck guard hides a ready item from every gate.
   */
  @Post('review')
  async review(@Body() body: Unchecked<ItemReviewRequest> | undefined): Promise<ItemReviewResult> {
    const raw: Unchecked<ItemReviewRequest> = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    if (typeof raw.inReview !== 'boolean') throw new HttpException({ error: 'inReview must be a boolean' }, 400);
    const inReview = raw.inReview;

    const w = writable(this.items.writerFor(project));
    return answer(await w.writer.review(w.project, w.marker, { project, id, inReview }));
  }

  /**
   * The eleventh route (backlog-tick): add or remove the `plan-review` label that marks a plan written unattended and not yet approved. A tick's groom adds
   * it (`backlog.mjs plan-review <id> on`); a person approving the plan removes it. `review`'s twin.
   *
   * `planReview` must be a literal boolean, a 400 otherwise, for `review`'s reason: coercing `'false'` to truthy would add the hold somebody was trying to
   * lift, and coercing `'true'` the other way would leave an unreviewed plan looking approved.
   *
   * `ifBodyHash` (#884) is optional and a non-empty string or a 400: a blank one dropped as absent would skip the very check its caller asked for.
   */
  @Post('plan-review')
  async planReview(@Body() body: Unchecked<ItemPlanReviewRequest> | undefined): Promise<ItemPlanReviewResult> {
    const raw: Unchecked<ItemPlanReviewRequest> = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    if (typeof raw.planReview !== 'boolean') throw new HttpException({ error: 'planReview must be a boolean' }, 400);
    const planReview = raw.planReview;
    const ifBodyHash = optional(raw.ifBodyHash, 'ifBodyHash');

    const w = writable(this.items.writerFor(project));
    return answer(await w.writer.planReview(w.project, w.marker, { project, id, planReview, ifBodyHash }));
  }

  /**
   * The twelfth route (story points): set an item's score, or clear it with a literal `null`. `backlog.mjs points` is its one caller.
   *
   * Nothing but the six numbers and `null` passes, and an ABSENT `points` is a 400 like any other wrong value: clearing is a decision, and a caller that lost
   * the field on the way must not make it. `'5'` is refused too, for the reason the booleans above are — a coerced value is a guess about what was meant.
   */
  @Post('points')
  async points(@Body() body: Unchecked<ItemPointsRequest> | undefined): Promise<ItemPointsResult> {
    const raw: Unchecked<ItemPointsRequest> = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    const points = raw.points;
    if (points !== null && !isPoints(points)) {
      throw new HttpException({ error: `points must be one of ${POINTS.join(', ')}, or null` }, 400);
    }

    const w = writable(this.items.writerFor(project));
    return answer(await w.writer.points(w.project, w.marker, { project, id, points }));
  }

  /**
   * The thirteenth route: a person ends the hold a run's stop put on an item. The board's Clear and `backlog.mjs unhold` are its callers, and both send the
   * comment id of the hold they showed. `session` is the terminal's; the board has none and leaves it out, so a blank one is a mistake and a 400.
   */
  @Post('unhold')
  async unhold(@Body() body: Unchecked<ItemUnholdRequest> | undefined): Promise<ItemUnholdResult> {
    const raw: Unchecked<ItemUnholdRequest> = body ?? {};
    const project = required(raw.project, 'project');
    const id = required(raw.id, 'id');
    const commentId = commentIdOf(raw.commentId);
    const session = optional(raw.session, 'session');

    const w = writable(this.items.writerFor(project));
    return answer(await w.writer.unhold(w.project, w.marker, { project, id, commentId, session }));
  }
}

/** The five sections `create` accepts — every one of them, `out-of-scope`
 *  included, which is the tracker spelling of filing something already decided
 *  against. */
const CREATABLE_SECTIONS: readonly Section[] = ['bugs', 'ideas', 'tasks', 'refactors', 'out-of-scope'];

/** A comment id: a positive integer, and nothing else. It is interpolated into
 *  a URL path, so a float or a string that happens to parse would reach GitHub
 *  as a path nobody meant. */
function commentIdOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new HttpException({ error: 'commentId must be a positive integer' }, 400);
  }
  return value;
}

/**
 * The four counters, or `undefined` when the caller sent none — a release with
 * nothing to bill (`--abandon`) sends no `counters` key at all, and that is a
 * value rather than four zeros: zeros would OVERWRITE the totals the claim was
 * seeded with, silently erasing every earlier session's work on the item.
 *
 * All four required together and each a non-negative integer, checked rather
 * than clamped: these numbers are written verbatim into a comment that is the
 * only record of them, and a clamp would quietly bank a wrong total where a 400
 * sends the caller back to fix the arithmetic.
 */
/**
 * `ItemClaimRequest.run`, or `undefined` when the caller sent none (task-47).
 *
 * Validated field by field, and it is the only nested object on these twelve
 * routes that is — `heartbeat`'s `state` is taken outright one route over, and
 * the difference between them is the whole rule: **the server BRANCHES on this
 * one.** `runId` decides whether a contesting claim is a takeover or a race
 * (`GithubSource.claim`), so a value of the wrong type here does not merely
 * travel through and come back out again — it silently matches no run,
 * contests its own run's claim, and the resumed driver loses the item it
 * already held. `state` is round-tripped verbatim: its one deciding reader,
 * `tracker/hold.ts`, takes only `stage` from it, and checks it on the way out.
 *
 * Each refusal NAMES the field, `run.mergeMode` rather than `run`, because the
 * caller is a CLI composing this object out of a run file: "something in `run`
 * is wrong" sends it re-reading every field, and one name sends it to the line.
 *
 * `mergeMode` and `questionMode` are checked against the two guards that
 * already exist rather than against literals — the same "one copy of the
 * vocabulary" rule `MERGE_MODES` exists for, and the same two guards
 * `AgentsService` runs on the orchestrate route.
 */
function claimRunOf(value: unknown): ClaimRun | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpException({ error: 'run must be an object' }, 400);
  }
  const raw = value as Record<string, unknown>;
  for (const key of ['runId', 'startedAt', 'base'] as const) {
    if (typeof raw[key] !== 'string' || (raw[key] as string).trim() === '') {
      throw new HttpException({ error: `run.${key} must be a non-empty string` }, 400);
    }
  }
  if (!isMergeMode(raw.mergeMode)) {
    throw new HttpException({ error: `run.mergeMode must be one of ${MERGE_MODES.join(', ')}` }, 400);
  }
  if (!isQuestionMode(raw.questionMode)) {
    throw new HttpException({ error: `run.questionMode must be one of ${QUESTION_MODES.join(', ')}` }, 400);
  }
  // `null` is a VALUE here (an uncapped run), not an absent field — the same
  // distinction `OrchestratorRun.maxItems` carries — so it is accepted
  // explicitly rather than falling through the integer check.
  if (raw.maxItems !== null && (typeof raw.maxItems !== 'number' || !Number.isInteger(raw.maxItems) || raw.maxItems < 0)) {
    throw new HttpException({ error: 'run.maxItems must be a non-negative integer or null' }, 400);
  }
  // Absent is legal and stays absent: a driver older than the field sends none, and writing a stand-in would publish a total nobody counted. `null` is not a
  // value here, unlike `maxItems` above, and neither is zero — the claim being made is itself one item of the queue.
  if (raw.queueTotal !== undefined && !isQueueTotal(raw.queueTotal)) {
    throw new HttpException({ error: 'run.queueTotal must be a positive integer' }, 400);
  }
  return {
    runId: (raw.runId as string).trim(),
    startedAt: (raw.startedAt as string).trim(),
    mergeMode: raw.mergeMode,
    questionMode: raw.questionMode,
    maxItems: raw.maxItems as number | null,
    base: (raw.base as string).trim(),
    ...(raw.queueTotal === undefined ? {} : { queueTotal: raw.queueTotal })
  };
}

/**
 * `ItemClaimRequest.next`, or `undefined` when the caller sent none.
 *
 * Refused rather than repaired, because every other machine's board reads this list and a groom that published a wrong one would hold the wrong items there,
 * with nothing on this machine to show it. An empty list is refused too: a session with nothing left to come leaves the key out, so there is one way to say
 * so. Only a groom works down a list — an execute session has one item, and a run publishes its own queue as a label.
 *
 * The claimed number is the digits `id` ends with, because `#41`, `41` and the full URN all name one issue. An id that names none has no number to compare
 * and is the adapter's 404. There is no maximum length: the prompt that names a group's items is already capped.
 */
function nextOf(value: unknown, id: string, phase: 'groom' | 'execute'): number[] | undefined {
  if (value === undefined) return undefined;
  if (phase !== 'groom') throw new HttpException({ error: 'next is only for a groom claim' }, 400);
  if (!isNextList(value)) throw new HttpException({ error: 'next must be a non-empty list of different issue numbers' }, 400);
  const claimed = /\d+$/.exec(id);
  if (claimed !== null && value.includes(Number(claimed[0]))) {
    throw new HttpException({ error: `next must not name #${Number(claimed[0])}, the issue being claimed` }, 400);
  }
  return value;
}

/**
 * `ItemHeartbeatRequest.finished`, or `undefined` when the caller sent none
 * (task-48).
 *
 * Validated field by field, the `run` rule rather than the `state` one, because
 * something decides on it: a derived remote run's `status` IS this value. A
 * `status` outside the four, or an `at` that does not parse, would otherwise be
 * banked into a comment where it reads as a run that finished with no known
 * outcome at no known time. The refusal happens before the adapter is reached,
 * so nothing is edited.
 */
function claimFinishedOf(value: unknown): ClaimFinished | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpException({ error: 'finished must be an object' }, 400);
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.at !== 'string' || Number.isNaN(Date.parse(raw.at))) {
    throw new HttpException({ error: 'finished.at must be an ISO 8601 timestamp' }, 400);
  }
  if (!CLAIM_FINISHED_STATUSES.includes(raw.status as ClaimFinishedStatus)) {
    throw new HttpException({ error: `finished.status must be one of ${CLAIM_FINISHED_STATUSES.join(', ')}` }, 400);
  }
  return { at: raw.at, status: raw.status as ClaimFinishedStatus };
}

/**
 * `ItemReleaseRequest.runId`, or `undefined` when the caller sent none
 * (bug-42) — the run asserting it owns the claim it is releasing.
 *
 * A 400 rather than a dropped field, for exactly the reason `claimRunOf`'s
 * comment gives about `run`: this is a field the SERVER BRANCHES on, and a
 * silently dropped one turns an authorised release into a refusal nobody can
 * explain — the abort session would be told the claim is held by a session
 * that no longer exists, with nothing anywhere naming the value that was
 * thrown away.
 *
 * Trimmed like every other string on these routes, and an empty one is the
 * same mistake as a missing one rather than a value: the adapter's same-run
 * test requires a non-empty string, so accepting `''` here would only move
 * the silent no-match one layer down.
 */
function runIdOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed === '') throw new HttpException({ error: 'runId must be a non-empty string' }, 400);
  return trimmed;
}

function countersOf(value: unknown): ClaimCounters | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpException({ error: 'counters must be an object with four non-negative integers' }, 400);
  }
  const raw = value as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const key of ['groomElapsed', 'executeElapsed', 'groomTokens', 'executeTokens']) {
    const n = raw[key];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
      throw new HttpException({ error: `counters.${key} must be a non-negative integer` }, 400);
    }
    out[key] = n;
  }
  return out as unknown as ClaimCounters;
}
