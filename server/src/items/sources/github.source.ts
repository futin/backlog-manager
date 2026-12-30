import { Injectable } from '@nestjs/common';

import {
  claimantLogins,
  claimsByIssue,
  issuesWithUnresolvedClaimant,
  claimsFor,
  currentClaim,
  isLive,
  liveClaims,
  LOST_REASON,
  newestClaim,
  renderClaim,
  unresolvedClaimants,
  winner,
  type ParsedClaim
} from '../../tracker/claim';
import { clearVerdict } from '../../tracker/hold';
import { attentionByIssue } from '../../tracker/attention';
import { groomQueueByIssue } from '../../tracker/groom-queue';
import { GithubClient, isRepo, type GithubComment, type GithubIssue, type GithubResponse } from '../../tracker/github.client';
import { IN_REVIEW_LABEL, PLAN_REVIEW_LABEL, QUEUED_LABEL, pointsLabel, pointsOnIssue } from '../../tracker/labels';
import { issueNumberFor, issueUrn, labelNames, mapIssue, parseUrn, sectionOf } from '../../tracker/map-issue';
import { TrackerPollerService, bodyHash } from '../../tracker/poller.service';
import { tickOutcomesByIssue } from '../../tracker/tick-outcome';
import { githubToken } from '../../tracker/token.util';
import { DispatchRecordsService } from '../dispatch-records.service';
import { TRACKER_SOURCE_KINDS, resolveSource } from './resolve.util';
import type { SourceMarker } from './resolve.util';
import type { CreatedItem, ItemSource, ItemWriter, SourceContext, SourceSummary, WriteOutcome, WriteRefusal } from './source';
import { deriveAction } from '../../../../shared/agent';
import { CLAIM_STALE_MS } from '../../../../shared/types';
import type {
  BacklogItem,
  ClaimCounters,
  ClaimRecord,
  ClaimResult,
  ItemBodyRequest,
  ItemBodyResult,
  ItemClaimRequest,
  ItemCommentRequest,
  ItemCreateRequest,
  ItemHeartbeatRequest,
  ItemQueueRequest,
  ItemPlanReviewRequest,
  ItemPlanReviewResult,
  ItemPointsRequest,
  ItemPointsResult,
  ItemUnholdRequest,
  ItemUnholdResult,
  ItemReviewRequest,
  ItemReviewResult,
  ItemReleaseRequest,
  ItemStateRequest,
  QueuedGroom,
  Registry,
  RegistryProject,
  Section
} from '../../../../shared/types';

/**
 * The second adapter behind the seam (task-45, spec §5): a project whose items
 * are GitHub issues. It is the test of task-43's claim — this class plus two
 * lines in `items.module.ts` is the whole registration, and `items.service.ts`
 * control flow did not change to accept it.
 *
 * **Its READS make no network calls.** Every answer `list`, `body`, `find` and
 * `summary` give comes out of `TrackerPollerService`'s in-memory cache, which
 * is what makes `list` cheap enough to call on every board render: a
 * per-request fetch would spend the hourly rate limit in a few minutes of
 * someone watching the board. The price is that the items are up to one poll
 * interval old, and the price is PAID openly — `summary` carries `polledAt` and
 * the board renders its age (spec §5.5).
 *
 * ## The write half (task-46, spec §6.2)
 *
 * Since phase 3 this class is also its own `ItemWriter`, and the writes DO call
 * the network — every one of them, always. A write has no cache to answer from:
 * it is the event that makes the cache wrong, which is why each one ends by
 * absorbing its own response (`absorbIssue`, `absorbComment`, `forgetComment`)
 * so the next board read shows what just happened without waiting for a poll.
 *
 * Read and write live in ONE class rather than two because they share the two
 * things that would otherwise have to be duplicated and kept in step: the URN
 * vocabulary, and the registry gate that decides whether this process may touch
 * a repo at all. A separate writer would be a second place to get either wrong.
 *
 * **Nothing here throws.** Every refusal is a `WriteRefusal` value, the same
 * posture `GithubClient` takes one layer down; the controller is the only layer
 * that turns one into an HTTP status.
 */
@Injectable()
export class GithubSource implements ItemSource, ItemWriter {
  readonly kind = 'github' as const;

  constructor(
    private readonly poller: TrackerPollerService,
    private readonly client: GithubClient,
    /** #225 — read by `list` to mark a holder this server dispatched, and by `groomQueue` to mark a queue one of our own sessions published. */
    private readonly dispatches: DispatchRecordsService
  ) {}

  /**
   * This adapter IS its own writer — see the class header for why the two
   * halves share one object. A getter rather than a field so the shape stays a
   * plain `ItemWriter | undefined` on the interface and nothing has to reason
   * about a field initialised to `this`.
   */
  get writer(): ItemWriter {
    return this;
  }

  /**
   * How long to wait between the two comment listings of a claim (spec §6.3).
   *
   * GitHub's comment listing is eventually consistent by a fraction of a
   * second: a claim posted by another machine can be absent from a list made
   * immediately after our own POST and present a moment later. One second is
   * the settle window that makes both racers see both comments, which is what
   * makes "lowest live id wins" produce the same verdict on both machines.
   *
   * Mutable so a suite can set it to `0`: the protocol's cases are about which
   * comments are in the union, and making each of them wait a real second would
   * add a minute to the suite to test nothing it is about.
   */
  settleMs = 1_000;

  /**
   * Writes to one item are serialised in this process (spec §6.2): every write
   * to a URN awaits the previous write to the SAME URN.
   *
   * Two local sessions — a groom and an execute in two terminals — otherwise
   * race each other on the network, and the claim protocol's settle window is
   * exactly the kind of interleaving that turns into two live claims nobody
   * resolves. Across MACHINES the protocol itself is the guard; this map is the
   * cheap in-process half of the same guarantee.
   *
   * Per URN rather than global on purpose: two different items have nothing to
   * say to each other, and a global lock would make a board-wide operation as
   * slow as the sum of its parts.
   */
  private readonly chains = new Map<string, Promise<unknown>>();

  /**
   * Arms the poller once per request and keeps the interval map that arm read, so `list` and `summary` answer every project of the request from it (#934):
   * arming in `list` itself read the whole `trackerSync` collection once per GitHub project. See `arm()`'s own comment for why every caller of it is a signal
   * rather than a command — a repo connected after boot is polled from the first board read that touches it.
   */
  async begin(): Promise<SourceContext> {
    return { intervals: await this.poller.arm() };
  }

  /**
   * Every cached issue of this project's repo, mapped. Reaching this method at
   * all means `resolveSource` answered `tracker` for a `github` marker, which
   * is the cheapest honest signal that something is connected — so the poller
   * is armed on the way here, by `begin` for a board read and by this method
   * for a caller that brought no context.
   *
   * A marker with no usable `repo` is one `errors` entry and no items, the
   * same tolerant shape a malformed item file gets: the marker is on disk in
   * somebody's repo, and a board that 500s because one of five projects has a
   * typo is a worse answer than one that renders the other four.
   */
  async list(project: RegistryProject, marker: SourceMarker | null, context?: SourceContext): Promise<{ items: BacklogItem[]; errors: string[] }> {
    if (context === undefined) await this.poller.arm();

    const repo = marker?.repo;
    if (!isRepo(repo)) {
      return { items: [], errors: [`${project.path}: backlog/source.json names no valid "repo" (expected "owner/name")`] };
    }

    // One pass over the repo's comments for the whole render, rather than one
    // per issue — see `claimsByIssue` for the arithmetic.
    const writers = this.poller.writerLookup(repo);
    const claims = claimsByIssue(this.poller.comments(repo), writers);
    const queue = this.groomQueue(repo, claims);
    // #835 — the same pass's shape for published tick outcomes, so a failure another machine's tick recorded reaches this machine's `decide`.
    const tickOutcomes = tickOutcomesByIssue(this.poller.comments(repo), writers);
    // The same shape once more, for the reason on an item a run stopped.
    const attention = attentionByIssue(this.poller.comments(repo), writers);
    const unresolved = issuesWithUnresolvedClaimant(this.poller.comments(repo), writers);
    const items: BacklogItem[] = [];
    const errors: string[] = [];
    for (const issue of this.poller.issues(repo)) {
      const mapped = mapIssue(
        issue,
        repo,
        project,
        claims.get(issue.number) ?? [],
        writers,
        this.poller.reviewLifted(repo, issue.number),
        this.poller.reviewPullOpen(repo, issue.number),
        tickOutcomes.get(issue.number) ?? null,
        this.poller.executeOnOrigin(repo, issue.number),
        attention.get(issue.number)
      );
      // `null` is a pull request, which the issues endpoint returns alongside
      // real issues and which is not an item at all — dropped silently,
      // because there is nothing wrong with the repo containing PRs.
      if (mapped === null) continue;
      // #225 — the one fact about a holder the mapper cannot know: whether this server spawned the holding session. Checked per render, because the record
      // is pruned and forgotten on a timetable of its own.
      const holder = mapped.item.holder;
      if (holder !== undefined && this.dispatches.get(holder.session) !== null) holder.dispatched = true;
      items.push(this.markUnread(repo, this.markQueued(mapped.item, queue.get(issue.number)), unresolved.has(issue.number)));
      errors.push(...mapped.errors);
    }
    return { items, errors };
  }

  /**
   * One issue's body, by URN, from the cache — no fetch, which is why the item
   * modal can open instantly and why it draws the poll age beside the body
   * (spec §5.5).
   *
   * Gated on the REGISTRY, exactly as the files adapter's allowlist is: a URN
   * naming a repo no registered project is connected to answers `null`, and
   * the route turns that into a 404 without saying why. The gate reads the
   * registry object it was handed rather than asking the poller, so the
   * service keeps its one registry read per request — and so that a repo which
   * is merely IN THE CACHE (connected a minute ago, disconnected since) is not
   * readable through a stale in-memory copy of who is connected.
   */
  async body(ref: string, registry: Registry): Promise<string | null> {
    const issue = this.cachedIssueFor(ref, registry);
    if (issue === null) return null;
    // An issue with an empty body is `''`, not `null`: the item exists and its
    // body is empty, which the modal should render as an empty body rather
    // than as a 404 claiming there is no such item.
    return issue.issue.body ?? '';
  }

  /**
   * One item by URN (task-46) — the dispatch lift's lookup, and the tracker
   * half of `ItemsService.find`.
   *
   * The same three gates `body` above passes, in the same order and for the
   * same reasons — URN shape, registry membership, cache presence — and then
   * the mapper, so what dispatch validates against is the SAME `BacklogItem`
   * the board drew its button from. That identity is the whole point: `plan`
   * and `dispatch` re-derive the action from the item rather than trusting the
   * caller, and re-deriving it from a differently-built object would be a
   * second implementation of "what is this item" in the one place the rule says
   * there must not be one.
   */
  async find(ref: string, registry: Registry): Promise<BacklogItem | null> {
    const found = this.cachedIssueFor(ref, registry);
    if (found === null) return null;
    const project = registry.projects.find((p) => this.repoOf(p) === found.repo);
    if (project === undefined) return null;
    // The whole repo's claims for one item, because the queue this item may be in is published on ANOTHER issue's claim.
    const claims = claimsByIssue(this.poller.comments(found.repo), this.poller.writerLookup(found.repo));
    const mapped = mapIssue(
      found.issue,
      found.repo,
      project,
      claims.get(found.issue.number) ?? [],
      this.poller.writerLookup(found.repo),
      this.poller.reviewLifted(found.repo, found.issue.number),
      this.poller.reviewPullOpen(found.repo, found.issue.number),
      tickOutcomesByIssue(this.poller.comments(found.repo), this.poller.writerLookup(found.repo)).get(found.issue.number) ?? null,
      this.poller.executeOnOrigin(found.repo, found.issue.number),
      attentionByIssue(this.poller.comments(found.repo), this.poller.writerLookup(found.repo)).get(found.issue.number)
    );
    if (mapped === null) return null;
    const unresolved = issuesWithUnresolvedClaimant(this.poller.comments(found.repo), this.poller.writerLookup(found.repo));
    const queued = this.groomQueue(found.repo, claims).get(found.issue.number);
    return this.markUnread(found.repo, this.markQueued(mapped.item, queued), unresolved.has(found.issue.number));
  }

  /**
   * The repo's published groom queue right now, by issue number, each entry marked `dispatched` when this server started its session.
   *
   * This is the one place the list's age is judged, by this server's clock, so every reader of the item asks only whether the field is there. Empty until the
   * repo's comments were read to the end once: which claim is a session's NEWEST cannot be answered from part of them, and a claim this process posted itself
   * is in the cache before that first read.
   */
  private groomQueue(repo: string, claims: ReadonlyMap<number, readonly ParsedClaim[]>): Map<number, QueuedGroom> {
    if (!this.poller.commentsRead(repo)) return new Map();
    const queue = groomQueueByIssue(claims, Date.now());
    for (const entry of queue.values()) if (this.dispatches.get(entry.session) !== null) entry.dispatched = true;
    return queue;
  }

  /**
   * Puts a queue entry on the item it names, when that says something: the item is open and its next step is a groom. A listed item somebody closed or groomed
   * in the meantime is not waiting for anything. Both `list` and `find` come through here, so the card and the launch check read one fact.
   *
   * A claim on the item does not matter. A stale one lets a launch through, and must not do so for an item a session is on its way to.
   */
  private markQueued(item: BacklogItem, queued: QueuedGroom | undefined): BacklogItem {
    if (queued === undefined || item.status !== 'open' || deriveAction(item) !== 'groom') return item;
    return { ...item, queuedGroom: queued };
  }

  /**
   * Says on the item that its claims are not known: the repo's comments were never read, or this issue has a claim by somebody whose permission is not known
   * yet (`issuesWithUnresolvedClaimant`). The mapper cannot say it: it is handed no claims either way, and "none" and "not known" look the same to it. Both of
   * its callers come through here, so the board, the dispatch check and the orchestrator's queue see one answer.
   */
  private markUnread(repo: string, item: BacklogItem, unresolvedClaimant: boolean): BacklogItem {
    if (item.status !== 'open') return item;
    return this.poller.commentsRead(repo) && !unresolvedClaimant ? item : { ...item, commentsUnread: true };
  }

  /** The live connection state (spec §5.4), straight off the poller. A marker
   *  with no usable repo has no connection to describe, so all four fields are
   *  `null` — the same answer a files project gives, because "there is nothing
   *  connected here" is the same fact in both cases. The `errors` entry `list`
   *  produced is where the reason lives. */
  async summary(_project: RegistryProject, marker: SourceMarker | null, context?: SourceContext): Promise<SourceSummary> {
    const repo = marker?.repo;
    if (!isRepo(repo)) return { repo: null, polledAt: null, access: null, detail: null, interval: null };
    return context === undefined ? this.poller.summary(repo) : this.poller.summaryFrom(repo, context.intervals);
  }

  /** A repo is the one thing this adapter needs from a marker. Everything it does starts from `owner/name`, and with no valid one there is no issue to read. */
  canHonour(marker: SourceMarker | null): boolean {
    return isRepo(marker?.repo);
  }

  /* =====================================================================
   * ItemWriter (task-46, spec §6.2)
   * ===================================================================== */

  /**
   * A new issue.
   *
   * `section` becomes the `type:*` label and nothing else does — the label IS
   * the section (spec §5.3), so creating with the right one is what puts the
   * item in the right column on every machine. `out-of-scope` is the exception
   * and is the tracker's spelling of `oos-N`: no type label at all, and a close
   * with `state_reason: 'not_planned'` in a second call straight after the
   * create (see below), because "rejected" is a closed state on a tracker
   * rather than a directory.
   *
   * `from` is prepended to the body as `_From #<n>._`, which is GitHub's own
   * cross-link syntax — it renders as a link and shows up in the cited issue's
   * timeline for free. Nothing derived reads it, exactly as nothing derived
   * read `from:` in frontmatter.
   */
  async create(project: RegistryProject, marker: SourceMarker, req: ItemCreateRequest): Promise<WriteOutcome<CreatedItem>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;
    // `off` refuses before the one outbound call (#17). There is no item chain to wait on — the issue does not exist yet — so the check is simply first.
    const off = await this.syncOff<CreatedItem>(project);
    if (off !== null) return off;

    const labels: string[] = [];
    const typeLabel = TYPE_LABEL_BY_SECTION[req.section];
    if (typeLabel !== undefined) labels.push(typeLabel);
    if (req.kind !== undefined && req.kind !== '') labels.push(`kind:${req.kind}`);
    if (req.runnerFix === true) labels.push('runner-fix');
    // In the create call, not a second request: an issue born unlabelled and then failing its labelling would sit ready to every gate (backlog-tick).
    if (req.planReview === true) labels.push(PLAN_REVIEW_LABEL);
    // In the create call too, for `import`: its idempotency check skips an issue that exists, so a score left for a second request could never be repaired.
    if (req.points !== undefined) labels.push(pointsLabel(req.points));

    const body = req.from === undefined || req.from === '' ? req.body : `_From ${req.from}._\n\n${req.body}`;

    const created = await this.client.createIssue(repo, { title: req.title, body, labels }, { token });
    if (created.status !== 201 || created.data === null) return { ok: false, refusal: refusalFor(created) };
    let issue = created.data;

    // The second call, and only for `out-of-scope`. Two calls rather than one
    // because GitHub's create endpoint takes no `state`: an issue is born open
    // and is closed by a patch. A failure HERE leaves an open untyped issue
    // behind — reported as the refusal it is, rather than cleaned up, because
    // deleting somebody's issue to tidy up a half-finished write is a worse
    // outcome than an issue sitting in the wrong column with a message
    // explaining it. The refusal names that issue and how to finish it (#348): one that named only the HTTP failure sent the operator back to
    // `new out-of-scope`, which filed a duplicate, since the hand path has no idempotency key (`import` has its footer). The KIND is unchanged, so the
    // status and the CLI's exit code are what they were. No title-and-body search for the orphan on a retry — a fuzzy match over somebody's issues — when
    // this message makes the retry unnecessary.
    if (req.section === 'out-of-scope') {
      const closed = await this.client.updateIssue(repo, issue.number, { state: 'closed', state_reason: 'not_planned' }, { token });
      if (closed.status !== 200 || closed.data === null) {
        const refusal = refusalFor(closed);
        const n = issue.number;
        return {
          ok: false,
          refusal: { ...refusal, error: `#${n} was filed but not closed: ${refusal.error} — finish it with backlog.mjs move #${n} out-of-scope; do not re-run new` }
        };
      }
      issue = closed.data;
    }

    this.poller.absorbIssue(repo, issue);
    return { ok: true, value: { id: `#${issue.number}`, urn: issueUrn(repo, issue.number), url: issue.html_url, number: issue.number } };
  }

  /**
   * Close an issue as done or as rejected, or open a finished one again.
   *
   * The `outcome` comment goes FIRST, before the close, so the issue's timeline
   * reads in the order the work happened — a reader scrolling it sees the
   * account and then the close, not a close followed by an explanation that
   * appears to have arrived afterwards.
   *
   * Labels and claims are deliberately untouched. `in-progress` is cleared by
   * `release` and by nothing else: an execute session stops (releasing its
   * claim) and then moves the item, so by the time this runs the label is
   * already gone — and on the path where it is not, the honest reading is that
   * something still holds the item, which is worth seeing rather than tidying
   * away. The `type:*` label stays too, which is what makes a rejected issue's
   * original type recoverable where the file store loses it.
   *
   * Safe to replay (#348). The issue is read FRESH, never from the poller — a close made on another machine can read `open` in the cache for a whole sync
   * interval — and anything over `not_planned` is refused, as `moveItem` in backlog.mjs refuses it: rejection is terminal, and a `done` there would turn
   * it into `completed`. `out-of-scope` over a done issue is the one move out of a closed state, as in the files store. `done` over a done issue is NOT
   * refused, unlike `moveItem`'s `already done`: an orchestrator merge carries `Fixes #<n>`, so GitHub closes the issue on the push, and only then does
   * `stage <n> merged` arrive here with the Outcome — a refusal would exit 9 and park an item that merged. It posts the Outcome and leaves GitHub's close
   * alone (no PATCH). And the outcome is posted only when no comment on the issue already carries it: a close that failed AFTER its comment landed
   * leaves the issue open with the comment on it, which no closed-guard can see, and the retry — or `import`'s resume repair — would otherwise post it
   * twice.
   *
   * `open` (#1022) goes through the same chain in the same order. A PR-mode run closes each issue at the merge into its run branch, so a run that ends with no
   * pull request leaves closed issues whose work no branch will bring to the target; `orchestrate.mjs reopen-merged` sends this for each of them. An issue
   * that is already open gets no comment and no PATCH — a person may have reopened it first, and the comment would then explain a write that never happened —
   * and a rejected one is refused above, for the reason every other status is.
   */
  async state(project: RegistryProject, marker: SourceMarker, req: ItemStateRequest): Promise<WriteOutcome<{ id: string; status: string; url: string }>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(req.id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${req.id} does not name an issue in ${repo}` } };

    return this.writeChain(project, issueUrn(repo, number), async () => {
      const fresh = await this.client.issue(repo, number, { token });
      if (fresh.status !== 200 || fresh.data === null) return { ok: false as const, refusal: refusalFor(fresh) };
      this.poller.absorbIssue(repo, fresh.data);
      const found = fresh.data;

      // `completed` and no reason are both done — the mapper's reading, for the reason it gives (GitHub only began sending reasons in 2022).
      const closedDone =
        found.state === 'closed' && (found.state_reason === null || found.state_reason === undefined || found.state_reason === 'completed');
      if (found.state === 'closed' && !closedDone) {
        return { ok: false as const, refusal: { refused: 'conflict' as const, error: `#${number} is already out-of-scope — rejection is terminal` } };
      }

      if (req.status === 'open' && found.state !== 'closed') return { ok: true as const, value: { id: `#${number}`, status: req.status, url: found.html_url } };

      if (typeof req.outcome === 'string' && req.outcome.trim() !== '') {
        const comments = await this.allComments(repo, number, token);
        if (!comments.ok) return comments;
        const outcome = req.outcome.trim();
        if (!comments.value.some((c) => typeof c.body === 'string' && c.body.trim() === outcome)) {
          const posted = await this.client.createComment(repo, number, req.outcome, { token });
          if (posted.status !== 201 || posted.data === null) return { ok: false as const, refusal: refusalFor(posted) };
          this.poller.absorbComment(repo, posted.data);
        }
      }

      // Already closed the way it was asked to be — GitHub's close-on-push, or a replay of this call. Nothing left to PATCH.
      if (closedDone && req.status === 'done') return { ok: true as const, value: { id: `#${number}`, status: req.status, url: found.html_url } };

      // No `state_reason` on a reopen: GitHub sets its own (`reopened`), and nothing here reads one off an open issue.
      const patch = req.status === 'open' ? { state: 'open' } : { state: 'closed', state_reason: req.status === 'done' ? 'completed' : 'not_planned' };
      const patched = await this.client.updateIssue(repo, number, patch, { token });
      if (patched.status !== 200 || patched.data === null) return { ok: false as const, refusal: refusalFor(patched) };
      this.poller.absorbIssue(repo, patched.data);
      return { ok: true as const, value: { id: `#${number}`, status: req.status, url: patched.data.html_url } };
    });
  }

  /**
   * Take the issue — the claim protocol (spec §6.3), in full.
   *
   * ## The sequence, and why it is in this order
   *
   * 1. **Refuse a closed issue before writing anything.** There is nothing to
   *    start, and a claim comment on a closed issue is litter nobody will
   *    notice to clean up.
   * 2. **List the comments.** Two things come off this list: the counters to
   *    seed (from the newest prior claim not released as `lost`, so ONE
   *    comment is a whole history — see Decision 5 in the item) and the claims already in play.
   * 3. **Post our claim.** Its comment id is our ticket in the race.
   * 4. **Wait `settleMs`, then list again, and take the UNION of both lists.**
   *    GitHub's listing is eventually consistent by a fraction of a second, so
   *    a concurrent claimant can be absent from one list and present in the
   *    other. The union is what decides, never the second list alone — the
   *    tests drive exactly that case.
   * 5. **Lowest live comment id wins.** Ours → set the assignee, add
   *    `in-progress`, and RELEASE (never delete) every other unreleased claim
   *    whose heartbeat has gone stale. Not ours → delete our own comment and
   *    refuse with the holder named. Second list failed → release our own
   *    comment as `lost`, or delete it when the release fails, and answer
   *    that failure — naming the comment when neither landed (#866).
   *
   * The plan for this item wrote step 2 as happening after step 3. It is done
   * before, and the difference is the counters: a seed read from a list made
   * after our own post would have to come from the cache (up to a poll interval
   * stale) or force a second edit of the comment we just wrote. Listing first
   * costs nothing — the request count is identical, two listings either way —
   * and the union still spans both, so the race semantics are untouched.
   */
  async claim(project: RegistryProject, marker: SourceMarker, req: ItemClaimRequest): Promise<WriteOutcome<ClaimResult>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(req.id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${req.id} does not name an issue in ${repo}` } };

    return this.writeChain(project, issueUrn(repo, number), async () => {
      const found = await this.issueNow(repo, number, token);
      if (!found.ok) return found;
      /* This is the one precondition in this file read from the CACHE rather
         than fresh (`issueNow` prefers it), so it can be up to one poll interval
         behind: a claim can slip onto an issue closed seconds ago, or be refused
         on one reopened seconds ago. Left that way on purpose — the alternative
         is a guaranteed extra request on every `start` to narrow a window the
         protocol's own writes do not depend on. Nothing downstream trusts this:
         the claim comment lands either way, `release` does not care about state,
         and a person who closed an issue out from under a session sees the claim
         comment on it. Make it fresh only if a real sequence is found that this
         gets wrong. */
      if (found.value.state === 'closed') {
        return { ok: false as const, refusal: { refused: 'conflict' as const, error: `#${number} is done — nothing to start` } };
      }

      const before = await this.allClaims(repo, number, token);
      if (!before.ok) return before;
      const seed = newestClaim(before.value)?.record.counters ?? ZERO_COUNTERS;

      const at = new Date().toISOString();
      const record: ClaimRecord = { v: 1, session: req.session, phase: req.phase, at, heartbeat: at, counters: { ...seed } };
      // `run` only when the caller sent one, never `run: undefined`: this
      // record is `JSON.stringify`d into a comment body, so an undefined key
      // would vanish there anyway — but it would be PRESENT on the object the
      // response carries, and `'run' in record` is how a reader tells a skill
      // claim from a run's. Keeping the two spellings identical means the
      // comment and the response say the same thing.
      if (req.run !== undefined) record.run = req.run;
      // `host` the same way and for the same reason (bug-46): written only
      // when the caller sent one, so a claim from a build that does not send
      // it carries no `host` key at all — and absent stays readable as "the
      // machine was not recorded" rather than becoming an empty string a
      // reader has to interpret.
      if (req.host !== undefined) record.host = req.host;
      // And `next` the same way: the last item of a groom has nothing waiting behind it, and its claim says so by having no key.
      if (req.next !== undefined) record.next = req.next;
      const posted = await this.client.createComment(repo, number, renderClaim(record), { token });
      if (posted.status !== 201 || posted.data === null) return { ok: false as const, refusal: refusalFor(posted) };
      const mine = posted.data;
      this.poller.absorbComment(repo, mine);

      await sleep(this.settleMs);

      const after = await this.allClaims(repo, number, token);
      /* This call does not know whether it won, and its caller is told it holds nothing — so the comment it posted must not stay live (#866): it would
         be the lowest live claim for up to `CLAIM_STALE_MS`, and every session that asked for the item would lose to one that already gave up. Released as
         `lost` rather than deleted: a rival that listed in between may already have lost to this id, and a released comment is the record of why nobody holds
         the item, where a deleted one leaves nothing to read. It never did any work, which is what `lost` says and why `newestClaim` skips it. When GitHub
         does not take the edit the comment is deleted after all, because a missing record costs less than a live claim nobody holds.

         When it takes neither — a rate limit refuses both — there is nothing left to send, and the comment DOES stay live: the item is blocked until the
         heartbeat ages out. That cannot be closed from here, so the refusal says it: which comment, whose session, until when. Only the sentence grows;
         `refused`, `status` and `resetAt` stay the second read's, which is the failure the caller can act on. */
      if (!after.ok) {
        if (await this.releaseAsLost(repo, mine.id, record, token)) return after;
        if (await this.deleteOwnClaim(repo, mine.id, token)) return after;
        const until = new Date(Date.parse(record.heartbeat) + CLAIM_STALE_MS).toISOString();
        const left =
          `GitHub confirmed neither the release nor the deletion of claim comment ${mine.id}, which this call posted: ` +
          `#${number} can read as held by session ${req.session} until ${until}, unless that session releases it sooner`;
        return { ok: false as const, refusal: { ...after.refusal, error: `${after.refusal.error} — and ${left}` } };
      }

      // The union, keyed by comment id, with our own claim included
      // unconditionally: a listing that has not caught up with our own POST
      // must not make us invisible to ourselves.
      const union = new Map<number, ParsedClaim>();
      for (const claim of [...before.value, ...after.value]) union.set(claim.commentId, claim);
      union.set(mine.id, { commentId: mine.id, record });

      const now = Date.now();
      const all = [...union.values()];
      const live = liveClaims(all, now);

      /* **Same-run takeover** (task-47). A resumed driver re-claims every
         in-flight item before it touches one, and the claim it is contesting
         is ITS OWN RUN'S — posted by the session that crashed, still live
         because it was heartbeating minutes ago, and holding the lowest id.
         Under the plain protocol the resumed session loses to a session that
         no longer exists, and the item is unreachable until the claim goes
         stale fifteen minutes later — once per item, on every resume.

         So a live claim carrying THIS REQUEST'S `runId` is not a contestant:
         it is this run's previous session, which is gone by definition (only
         one driver holds a run's lease at a time — `orchestrate.mjs`'s exit
         `7`, the layer above this one). Dropping it from the live set lets the
         lowest-id rule decide among everything else, which is exactly the
         question that matters: has another RUN taken the item meanwhile?

         Three things this deliberately does not do:

           * It never drops OUR OWN comment (`mine.id`), which carries the same
             `runId` and would otherwise take itself out of the race.
           * It never matches a claim with no `run` — a hand `backlog.mjs
             start` is somebody working the item at a terminal, and a run has
             no standing to evict them.
           * It never DELETES. The dropped claim is released below, with the
             counters it accumulated intact, because it is the permanent record
             of work that session actually did. */
      const sameRun =
        req.run === undefined
          ? []
          : live.filter((c) => c.commentId !== mine.id && typeof c.record.run?.runId === 'string' && c.record.run.runId === req.run?.runId);
      const sameRunIds = new Set(sameRun.map((c) => c.commentId));
      const held = winner(live.filter((c) => !sameRunIds.has(c.commentId)));

      if (held === null || held.commentId !== mine.id) {
        // Lost. Our comment is deleted — the only KIND of comment this protocol
        // ever deletes: one this same call posted seconds ago.
        // The client never throws, so a failed DELETE is a status like any
        // other, and the cache forgets the comment only when it is really gone
        // (a 404 says so too). Anything else leaves a live claim on GitHub, the
        // LOWEST one as soon as the winner releases: every later claimant would
        // lose to a session that already gave up, for up to `CLAIM_STALE_MS`
        // (#807). So it is released instead, as `lost`, which `isLive` reads as
        // dead. If that edit fails too the cache keeps the comment, because
        // GitHub does, and it goes stale on its own. The refusal below is the
        // same in every case: the race is lost whatever became of the comment.
        if (!(await this.deleteOwnClaim(repo, mine.id, token))) await this.releaseAsLost(repo, mine.id, record, token);
        // `held === null` cannot normally happen (our own claim was live a
        // moment ago), but a clock that jumped could make it so; refusing with
        // ourselves named is the honest answer rather than a 500.
        const holder = held ?? { commentId: mine.id, record };
        return {
          ok: false as const,
          refusal: {
            refused: 'conflict' as const,
            error: `#${number} is already in progress (session ${holder.record.session})`,
            holder: {
              session: holder.record.session,
              // bug-46: the refusal is read on a machine that is not the
              // holder's, which is the only case a lock is needed for at all.
              // The session id alone is the one identifier that reader cannot
              // resolve; `host` is the one they can.
              host: holder.record.host,
              heartbeat: holder.record.heartbeat,
              ageMs: ageMsOf(holder.record.heartbeat, now),
              commentId: holder.commentId
            }
          }
        };
      }

      // Won. The assignee is REPLACED rather than appended: it says who holds
      // the issue now, and a list that accumulated every past holder would say
      // nothing. A login this process could not read is simply not set — the
      // claim comment is the claim, and the assignee is a courtesy to a person
      // reading the issue in the web UI.
      const login = await this.poller.viewerLogin(token);
      if (login !== null) {
        const assigned = await this.client.updateIssue(repo, number, { assignees: [login] }, { token });
        if (assigned.status === 200 && assigned.data !== null) this.poller.absorbIssue(repo, assigned.data);
      }
      await this.client.addLabels(repo, number, ['in-progress'], { token });
      // The claim swap (the orchestrator:queued spec, §3.3): the claim is the
      // moment the item stops being planned and starts being worked, and every
      // claimant — a run, a hand `backlog-execute`, another machine — comes
      // through here, so this is the one place the swap cannot be skipped. The
      // result is ignored for the reason `release` gives for `in-progress`: a
      // 404 means the label was not there, which is the contract, and the claim
      // is already won, so failing here would report a won claim as lost. A
      // LOST claim never reaches this line — the winner's claim already did it.
      await this.client.removeLabel(repo, number, QUEUED_LABEL, { token });

      // Every OTHER unreleased claim that has gone stale is RELEASED, never
      // deleted (spec §6.3 step 5). The distinction is the whole reason a claim
      // is a comment: a released claim is a permanent record of work somebody
      // did — with the counters to prove it — and deleting it would erase that
      // to tidy up a flag.
      for (const other of all) {
        if (other.commentId === mine.id) continue;
        if (other.record.released !== undefined) continue;
        if (isLive(other.record, now)) continue;
        const retired: ClaimRecord = { ...other.record, released: { at: new Date().toISOString(), reason: 'stale', by: req.session } };
        const edited = await this.client.updateComment(repo, other.commentId, renderClaim(retired), { token });
        if (edited.status === 200 && edited.data !== null) this.poller.absorbComment(repo, edited.data);
      }

      /* The same-run claims this call stepped over (task-47), released rather
         than left live — a run that has taken the item back must not leave a
         second live claim of its own on the issue, or the NEXT contestant
         reads two live holders and `winner` hands the item to a session that
         is not driving it.

         `reason: 'resumed'`, distinct from `'stale'` directly above, and the
         distinction is the record rather than the mechanism: a stale claim is
         one nobody came back for, and this one is one whose own run came back.
         Both keep their counters, and neither is ever deleted.

         A failed edit is swallowed for the same reason the stale loop's is —
         by this point the claim is WON and reporting a failure would report a
         claim that happened as one that did not. The leftover then goes stale
         on its own within `CLAIM_STALE_MS`, which is the protocol's own repair
         for exactly this shape. */
      for (const other of sameRun) {
        const resumed: ClaimRecord = { ...other.record, released: { at: new Date().toISOString(), reason: 'resumed', by: req.session } };
        const edited = await this.client.updateComment(repo, other.commentId, renderClaim(resumed), { token });
        if (edited.status === 200 && edited.data !== null) this.poller.absorbComment(repo, edited.data);
      }

      return { ok: true as const, value: { commentId: mine.id, record } };
    });
  }

  /**
   * Give the issue back, and bill what the session spent.
   *
   * `counters` are written VERBATIM. The CLI is the biller — it holds the
   * clock the session started on and the transcript the tokens are read from,
   * exactly as `stopItem` does for a files item — and a server that recomputed
   * them would be a second implementation of billing, in the process with the
   * least information about what happened.
   *
   * Who may release: **the holder always, the RUN that owns the claim, the
   * HOST that holds the claim once it can show the session is gone, ANYONE
   * once the claim is dead.** The last clause is the same rule `claim`
   * enforces from the other side — a stale claim is not somebody's property,
   * it is litter, and requiring the original session to come back and clear it
   * would wedge an issue on the crash of a process that is never coming back.
   *
   * The MIDDLE clause is bug-42's, and it is not a new concept: it is
   * task-47 §7.6's same-run takeover, which `claim` has enforced since phase
   * 4a and this route never learned. `POST /api/agents/stop` records a stop
   * and then spawns a FRESH `/backlog-orchestrate --abort` session; that
   * session takes the run's driver lease (`takeOverRun`, before it walks the
   * queue) and then releases every claim the run still holds — as its own
   * session, which under the holder-only rule is a stranger to every one of
   * those claims. So the force stop built for a driver that is dead or hung
   * left exactly the state bug-40 removed: an unreleased claim, the
   * `in-progress` label, and `started`/`phase` on every machine's board. The
   * claim going stale does not repair it — the mapper reads `started` off ANY
   * unreleased claim, fresh or stale.
   *
   * The THIRD clause is bug-48's, and it is the same argument one party over:
   * a hand-run session killed mid-item passes through no terminal stage
   * either, and none of the other three clauses can speak for it. The holder
   * is gone; a hand claim carries no `run` by construction, deliberately, so a
   * run can never evict a person at a terminal; and the claim is LIVE, because
   * `heartbeat` was re-stamped seconds before the kill. So the item read as in
   * progress on every machine for a full `CLAIM_STALE_MS`, with no command
   * anywhere to clear it and nothing to do but edit the comment by hand — the
   * very thing the protocol exists to make unnecessary.
   *
   * What the clause asserts is `ClaimRecord.host`, and **that is all this
   * server can check**: it can see neither the caller's filesystem nor its
   * process table, so the PROOF that the holding session is actually gone
   * lives in `backlog.mjs abort`, which reads Claude Code's session registry
   * and tests the holder's pid before it ever posts here (bug-49). The split is the
   * one billing already follows, for the same reason — the CLI is the side
   * holding the clock and the transcripts. And it is a MISTAKE boundary rather
   * than a security one: `stop` has always sent a caller-supplied `session`
   * that this route compares against the record, and the holder's id is
   * printed in the refusal, so a caller determined to release somebody else's
   * claim could always have done it. The question a clause here can answer is
   * not "can this be forged" but "is the caller in a position to KNOW", and
   * that is a question about which machine it is running on.
   */
  async release(project: RegistryProject, marker: SourceMarker, req: ItemReleaseRequest): Promise<WriteOutcome<ClaimResult>> {
    return this.editClaim(project, marker, req.id, req.commentId, (existing, now, number) => {
      if (existing.released !== undefined) {
        return { refused: 'conflict', error: `claim ${req.commentId} on #${number} is already released` };
      }
      /* The `typeof` and `length` guards are load-bearing, not ceremony.
         Written as the tempting `existing.run?.runId !== req.runId`, a request
         with no `runId` against a HAND claim with no `run` compares
         `undefined !== undefined` → `false`, the refusal disappears, and any
         session on the machine could rip a live `backlog.mjs start` out from
         under the person holding it. `claim`'s own same-run filter guards the
         same shape with `typeof c.record.run?.runId === 'string'`, and the two
         are meant to read alike.

         So a claim with no `run` is never same-run with anything — the same
         sentence `claim` makes about a hand claim, for the same reason: a run
         has no standing to evict somebody working the item at a terminal. */
      const sameRun = typeof req.runId === 'string' && req.runId.length > 0 && existing.run?.runId === req.runId;
      /* bug-48's clause, guarded exactly like `sameRun` directly above and for
         the same reason: written as the tempting `existing.host !== req.host`,
         a request with no `host` against a claim written before that field
         existed compares `undefined !== undefined` → `false`, the refusal
         disappears, and every pre-bug-46 claim on the tracker becomes
         releasable by any caller that sends no `host` at all.

         So a claim with no `host` is never same-host with anything — which is
         `ClaimRecord.host`'s own sentence, that absence means "the machine was
         not recorded" and NEVER "the reader's own". */
      const sameHost = typeof req.host === 'string' && req.host.length > 0 && existing.host === req.host;
      /* #225's clause. Never parsed from a request body — the release route rebuilds its request field by field and has no line for it — so the only
         caller that can set it is `ItemsAbortService`, and only after it has stopped the holder through the dashboard or shown it is not running. */
      const byBoard = req.authority === 'board';
      if (isLive(existing, now) && existing.session !== req.session && !sameRun && !sameHost && !byBoard) {
        return {
          refused: 'conflict',
          error: `#${number} is held by session ${existing.session}`,
          holder: { session: existing.session, host: existing.host, heartbeat: existing.heartbeat, ageMs: ageMsOf(existing.heartbeat, now), commentId: req.commentId }
        };
      }
      return {
        ...existing,
        counters: req.counters === undefined ? existing.counters : req.counters,
        // In the same edit as the release, so no reader sees one without the other. Never on a run's claim: the driver owns that item's stop.
        ...(req.stopped === undefined || existing.run !== undefined ? {} : { stopped: req.stopped }),
        released: { at: new Date(now).toISOString(), reason: req.reason, by: req.session }
      };
    }, async (repo, number, token) => {
      /* The label comes off after the comment is edited, and the RESULT IS
         DELIBERATELY NOT CHECKED — which is a decision rather than an oversight,
         so it is worth the three lines.

         A 404 means the label was not on the issue, and that is a SUCCESS for
         this caller: the contract is "`in-progress` is not there", and it is not
         there. Two sessions releasing the same dead claim, and a person who
         removed the label by hand, both land on it. Nor would any OTHER status
         justify failing: by the time this runs the claim comment is already
         edited and the release has happened, so refusing here would report a
         release that did occur as one that did not — and the caller's retry
         would then hit `claim … is already released`, wedging the item shut.

         `test/tracker/tracker-write.test.ts` pins the 404 half against an issue with no
         `in-progress` label, because "the result is ignored" is exactly the
         shape a green suite cannot protect: adding a plausible-looking
         `if (removed.status !== 200) return refusal` here would break every
         release of an already-clean claim with nothing going red. */
      await this.client.removeLabel(repo, number, 'in-progress', { token });

      /* The assignee is left alone by every reason but TWO: `aborted`
         (bug-49's sibling) and `stale` (#227).

         Ordinarily it records who last worked the issue, which stays true after
         they stop, and clearing it would throw away the one field a person
         scanning the repo's issue list can see. An abort says something else:
         the session was torn down without passing through a terminal stage, so
         the assignee it was handed for WINNING the claim records no work at
         all, while the issue goes on reading as owned by a machine that is
         gone. That is the same false signal the `in-progress` label above is
         removed for, arriving through the other field the claim writes.

         Keyed on the reason rather than on the release, because the reason is
         the only thing that distinguishes "stopped holding it" from "never
         finished": `stopped`, `merged` and `imported` all leave a true record.
         `aborted` is the word `orchestrate.mjs abort` and `backlog.mjs abort`
         both already write, so there is no new vocabulary here to keep in step.

         `stale` is the board's release of a claim whose heartbeat is past the
         window (`ItemsAbortService`, #227) — the same word `claim`'s own retire
         loop above writes, but that loop is not what reaches this line: its
         winner re-assigns the issue anyway. After a board release nothing
         replaces the assignee, so leaving it would name a holder that is gone,
         which is exactly the `aborted` reasoning.

         The result is ignored for the same reason `removeLabel`'s is, and the
         cache is updated when it is not: by this point the claim comment is
         already edited and the release HAS happened, so a failure here must not
         report it as one that did not. */
      if (req.reason === 'aborted' || req.reason === 'stale') {
        const unassigned = await this.client.updateIssue(repo, number, { assignees: [] }, { token });
        if (unassigned.status === 200 && unassigned.data !== null) this.poller.absorbIssue(repo, unassigned.data);
      }
    });
  }

  /**
   * Say the session is still alive. Refuses a released claim — a heartbeat on
   * one would be a session insisting it holds something it gave back, which is
   * a bug in the caller rather than a state to tolerate.
   *
   * With ONE exception (task-48): a request carrying `finished` is accepted on
   * a released claim, and there it sets `finished` and nothing else. `finish`
   * stamps the run's LAST-TOUCHED claim, and by then that item's terminal stage
   * has normally released it — so refusing would make the stamp impossible on
   * exactly the claim it belongs on. It is a fact about the run riding on the
   * comment, not a claim to be alive: `heartbeat` and `state` stay where the
   * release left them (a moved heartbeat would read as the item being worked
   * again) and `released` is never touched, because release is permanent.
   *
   * ## Who may beat (bug-45)
   *
   * `release`'s triple minus its last clause: the HOLDER always, the RUN that
   * owns the claim, and NOT "anyone once the claim is dead". The first two
   * clauses are `release`'s word for word — including the `typeof`/`length`
   * guards, which are load-bearing there for a reason that applies here
   * unchanged: a claim with no `run` must never be same-run with anything.
   *
   * The dropped clause is the whole point. `release` lets anyone retire a dead
   * claim because retiring one is tidying; REVIVING one is the harm this route
   * had — a session heartbeating a rival's claim holds it live forever, so the
   * fifteen-minute staleness repair never fires for the one issue that needs
   * it. Retiring a dead claim stays `claim`'s business, answered by the lowest
   * live comment id.
   *
   * The check runs BEFORE the released branch, `finished` included: a stamp is
   * still a write to somebody else's record. `finish` sends its run's `runId`,
   * so the driver's own claims pass the same-run clause whether or not their
   * terminal stage already released them.
   */
  async heartbeat(project: RegistryProject, marker: SourceMarker, req: ItemHeartbeatRequest): Promise<WriteOutcome<ClaimResult>> {
    return this.editClaim(project, marker, req.id, req.commentId, (existing, now, number) => {
      const sameRun = typeof req.runId === 'string' && req.runId.length > 0 && existing.run?.runId === req.runId;
      if (existing.session !== req.session && !sameRun) {
        return {
          refused: 'conflict',
          error: `claim ${req.commentId} on #${number} belongs to session ${existing.session}`,
          holder: { session: existing.session, host: existing.host, heartbeat: existing.heartbeat, ageMs: ageMsOf(existing.heartbeat, now), commentId: req.commentId }
        };
      }
      if (existing.released !== undefined) {
        if (req.finished !== undefined) return { ...existing, finished: req.finished };
        return { refused: 'conflict', error: `claim ${req.commentId} on #${number} is released — nothing to heartbeat` };
      }
      if (req.finished !== undefined) {
        const beat = { ...existing, heartbeat: new Date(now).toISOString(), finished: req.finished };
        return req.state === undefined ? beat : { ...beat, state: req.state };
      }
      // `state` is the driver's and is written verbatim when given, left exactly
      // as it was when not — an old build heartbeating a record a newer one
      // wrote must not erase it.
      return req.state === undefined
        ? { ...existing, heartbeat: new Date(now).toISOString() }
        : { ...existing, heartbeat: new Date(now).toISOString(), state: req.state };
    });
  }

  /**
   * Rewrite one issue's body — groom's route, and the only route that does
   * (§6.4).
   *
   * Optimistic concurrency, not a lock: one FRESH read, then a patch only if
   * the BODY has not changed since the caller read it. That is the one change
   * that can make this route's write an overwrite; a label, an assignee or a
   * comment moving is irrelevant to it.
   *
   * Two readings of "not changed", either one enough:
   *
   * - the fresh `updated_at` equals the caller's stamp — nothing at all moved;
   * - the body the poller recorded under exactly the caller's stamp equals the
   *   fresh body. The caller's stamp names a copy the cache served (it is what
   *   `show --json` printed), so that body is the body the caller read — and
   *   GitHub still holds it. Whatever moved the stamp was not a body edit.
   *
   * The stamp alone was wrong because the claim protocol's own writes move it
   * (bug #220): `claim` adds `in-progress` (the label endpoint answers with the
   * labels, not the issue, so there is nothing to absorb) and `heartbeat` edits
   * the claim comment, which bumps the parent issue LATE — a read straight
   * after the edit still returns the old stamp — so absorbing a fresher stamp
   * at the write cannot close it. A groom's first `body` after `start` was a
   * guaranteed 409 on its own bookkeeping.
   *
   * The second reading used to compare against the cached copy itself, which
   * only worked while the cache still held the caller's stamp — and a poll
   * between `show` and `body` replaced it. At a 15 s poll that was nearly every
   * groom, refused on its own `start`/`heartbeat` (bug #234). It now reads the
   * poller's bounded per-stamp record (`bodyHashAt`), which remembers the body
   * served under each stamp after the cache moves on, so a poll no longer
   * defeats it. A stamp the record does not hold — the server restarted
   * between `show` and `body`, the stamp was evicted, or it was seen with two
   * bodies — still refuses: one retry, never an overwrite.
   *
   * The record is read BEFORE the fresh issue is absorbed, so the lookup is
   * about what the cache knew when the caller read it. And it is strict
   * equality on the caller's stamp, never "the newest at or before it": a copy
   * newer than the caller's read may already hold another session's body, and
   * matching the fresh body against THAT would approve exactly the overwrite
   * this check exists to prevent.
   *
   * Fresh rather than cached for the first reading because the cache is up to
   * a poll interval old and a stale stamp would compare equal to a body
   * somebody has since rewritten.
   *
   * A refusal is a 409 carrying the CURRENT stamp, so the caller can re-read
   * and re-apply without a second round trip to learn it.
   */
  async patchBody(project: RegistryProject, marker: SourceMarker, req: ItemBodyRequest): Promise<WriteOutcome<ItemBodyResult>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(req.id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${req.id} does not name an issue in ${repo}` } };

    return this.writeChain(project, issueUrn(repo, number), async () => {
      const served = this.poller.bodyHashAt(repo, number, req.ifUpdatedAt);
      const fresh = await this.client.issue(repo, number, { token });
      if (fresh.status !== 200 || fresh.data === null) return { ok: false as const, refusal: refusalFor(fresh) };
      this.poller.absorbIssue(repo, fresh.data);

      const untouched = fresh.data.updated_at === req.ifUpdatedAt || (served !== undefined && served === bodyHash(fresh.data.body));
      if (!untouched) {
        return {
          ok: false as const,
          refusal: { refused: 'conflict' as const, error: `#${number} changed since you read it`, updatedAt: fresh.data.updated_at }
        };
      }

      /* The `plan-review` ADD goes first — after the `ifUpdatedAt` check, before the body patch, the reverse of `runner-fix` below (round 2 of the
         backlog-tick final review). This mark is a hold, not a hint: a body that landed without it is a plan every gate reads as ready to execute, which is
         the one thing an unattended groom must never leave behind. Added first, a failed add is refused with NOTHING written — the issue keeps its old body,
         the groom's `body` exits non-zero, and a retry is a clean retry. A patch that fails after a landed add leaves the hold on the old body, which is the
         safe direction: an item held for review that has nothing new to review, cleared by a person, never a plan executed unread. And because the label is
         on the issue before the PATCH, the PATCH's own response carries it, so absorbing `patched.data` is what puts the mark in the cache that `show --json`
         reads straight after the groom — no re-read. NOT `labels` in the PATCH instead: that replaces the whole set, and would race a claim's `in-progress`
         and the driver's `orchestrator:queued` on the same issue. */
      if (req.planReview === true) {
        const marked = await this.client.addLabels(repo, number, [PLAN_REVIEW_LABEL], { token });
        if (marked.status !== 200) {
          const refusal = refusalFor(marked);
          const error = `#${number}'s plan-review label was not added, so its body was not written: ${refusal.error}`;
          return { ok: false as const, refusal: { ...refusal, error } };
        }
      }

      const patched = await this.client.updateIssue(repo, number, { body: req.body }, { token });
      if (patched.status !== 200 || patched.data === null) return { ok: false as const, refusal: refusalFor(patched) };
      this.poller.absorbIssue(repo, patched.data);

      /* The pin (#341) — straight after the PATCH lands and before either label move, so no later refusal on this route can skip it. The hash is of the
         body GitHub ANSWERED, not the one the caller sent: the mapper hashes the body the cache holds, and the cache holds GitHub's copy, so hashing anything
         else would pin a body nobody will ever read back. Inside this same chain, so no other local write to the item can land between the PATCH and the pin. */
      const pinWarning = req.session === undefined ? undefined : await this.pinBody(repo, number, token, req.session, bodyHash(patched.data.body));

      /* The `runner-fix` marker, moved by the same call (task-47) — after the
         body patch, never before it, so a failed patch leaves the label
         exactly as it was. The reverse order would relabel an issue whose
         text never changed.

         AFTER the concurrency check too, and that is the real reason this
         rides `body` at all: the marker is a groom's judgement about the plan
         it just wrote, and a caller that lost the `ifUpdatedAt` race has not
         written that plan. Its opinion about the label is as stale as its
         body was.

         Neither result is checked, and each for its own reason. A 404 from
         `removeLabel` means the label was not there, which IS this caller's
         contract ("`runner-fix` is not on the issue") — the same reasoning
         `release` spells out at length for `in-progress`. `addLabels` is
         idempotent on GitHub's side, so calling it on an issue that already
         carries the label is a 200 and not an error to absorb. And for both:
         the body is already patched, so failing here would report a patch
         that happened as one that did not, and the caller's retry would hit
         the `ifUpdatedAt` check against the stamp it no longer holds.

         The `updatedAt` answered below is therefore the PATCH's stamp, not the
         label change's, and a label write does move `updated_at` on GitHub.
         Left that way knowingly: it is the stamp of the write this route is
         about, the CLI prints it and nothing re-uses it, and the next groom
         re-reads the issue through `show --json` rather than remembering a
         number from a previous session. Re-reading the issue here to report a
         fresher stamp would be a third request for a value nobody holds on
         to. */
      if (req.runnerFix === true) await this.client.addLabels(repo, number, ['runner-fix'], { token });
      else if (req.runnerFix === false) await this.client.removeLabel(repo, number, 'runner-fix', { token });

      /* The `plan-review` REMOVAL stays after the body patch, like `runner-fix`: removing a hold before the plan that earns its removal has landed would
         leave the old body unheld if the patch then failed. Separate from `runner-fix`'s `if`s, because the two markers are independent and a groom may set
         one and clear the other. CHECKED — a 404 is the contract's "not on the issue" and counts as done, anything else is answered as a refusal that says the
         body landed and the hold was not lifted (the safe failure, but still not reported as done). Then ABSORBED by re-reading the issue, because neither
         label endpoint answers the issue and `patched.data` still carries the label: without the read the cache serves the hold for up to a poll interval.
         A failed re-read is not a refusal (both writes landed); the next poll catches the cache up. The `updatedAt` answered is still the PATCH's, for the
         reason given above. */
      if (req.planReview === false) {
        const unmarked = await this.client.removeLabel(repo, number, PLAN_REVIEW_LABEL, { token });
        if (unmarked.status !== 200 && unmarked.status !== 404) {
          const refusal = refusalFor(unmarked);
          const error = `#${number}'s body was written, but the plan-review label was not removed: ${refusal.error}`;
          return { ok: false as const, refusal: { ...refusal, error } };
        }
        const reread = await this.client.issue(repo, number, { token });
        if (reread.status === 200 && reread.data !== null) this.poller.absorbIssue(repo, reread.data);
      }

      return { ok: true as const, value: { id: `#${number}`, updatedAt: patched.data.updated_at, ...(pinWarning === undefined ? {} : { pinWarning }) } };
    });
  }

  /**
   * Write `pin` into the LIVE claim `session` holds on issue `number` (#341), answering `undefined` when that went well or there was nothing to pin, and a
   * one-line warning when a pin was due and did not land.
   *
   * Only a live claim held by the very session that wrote the body: the pin says "a trusted session wrote this body while it held the item", and a claim
   * somebody else holds — or one already released — cannot vouch for a write it did not make. No such claim is not a failure (a person re-grooming by hand
   * holds none), so it answers `undefined` and the item simply stays unvetted until a groom that holds a claim writes it.
   *
   * A failed claim read or comment edit is not a refusal either: the PATCH has landed, and refusing would report a write that happened as one that did not.
   * Unpinned is the fail-closed direction — the item reads unvetted — so the warning is the whole consequence. The claims are read fresh rather than off the
   * cache for the reason `editClaim` reads them fresh: a claim taken a moment ago may not have been polled yet.
   */
  private async pinBody(repo: string, number: number, token: string, session: string, pin: string): Promise<string | undefined> {
    const claims = await this.allClaims(repo, number, token);
    if (!claims.ok) return `#${number}'s body was written but not pinned (${claims.refusal.error}) — it stays unvetted if an outsider filed it`;
    const held = liveClaims(claims.value, Date.now()).find((c) => c.record.session === session);
    if (held === undefined) return undefined;
    const edited = await this.client.updateComment(repo, held.commentId, renderClaim({ ...held.record, pin }), { token });
    if (edited.status !== 200 || edited.data === null) {
      return `#${number}'s body was written but not pinned (${refusalFor(edited).error}) — it stays unvetted if an outsider filed it`;
    }
    this.poller.absorbComment(repo, edited.data);
    return undefined;
  }

  /** Append a comment and nothing else. */
  async comment(project: RegistryProject, marker: SourceMarker, req: ItemCommentRequest): Promise<WriteOutcome<{ commentId: number; url: string }>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(req.id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${req.id} does not name an issue in ${repo}` } };

    return this.writeChain(project, issueUrn(repo, number), async () => {
      const found = await this.issueNow(repo, number, token);
      if (!found.ok) return found;
      const posted = await this.client.createComment(repo, number, req.body, { token });
      if (posted.status !== 201 || posted.data === null) return { ok: false as const, refusal: refusalFor(posted) };
      this.poller.absorbComment(repo, posted.data);
      return { ok: true as const, value: { commentId: posted.data.id, url: posted.data.html_url } };
    });
  }

  /**
   * Add or remove `orchestrator:queued` — the eighth write route.
   *
   * On the item's chain like every other write, so a run's `init` adding the
   * label and a claim taking it off can never interleave into an issue that
   * reads both queued and in progress.
   *
   * No `issueNow` first, unlike `comment` (and `state`, which reads the issue fresh), and on purpose: this
   * route has no opinion about the issue's state. A closed issue is not
   * refused — a sweep removing a stale label from one is a cleanup worth doing
   * — and an add on an issue that does not exist is answered by GitHub's own
   * 404 through `refusalFor`, so a read first would be a second request to
   * learn what the write already says.
   *
   * A removal's 404 is SUCCESS. Every `queued: false` caller is a sweep, and a
   * sweep's contract is "the label is not there" — the same reasoning `release`
   * spells out for `in-progress`. The cost is that a removal naming an issue
   * that does not exist is also a 404, and also success; that caller wanted
   * the label gone from an issue that has no labels at all, and it is.
   */
  async queue(project: RegistryProject, marker: SourceMarker, req: ItemQueueRequest): Promise<WriteOutcome<{ id: string; queued: boolean }>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(req.id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${req.id} does not name an issue in ${repo}` } };

    return this.writeChain(project, issueUrn(repo, number), async () => {
      const res = req.queued
        ? await this.client.addLabels(repo, number, [QUEUED_LABEL], { token })
        : await this.client.removeLabel(repo, number, QUEUED_LABEL, { token });
      const ok = res.status === 200 || (!req.queued && res.status === 404);
      if (!ok) return { ok: false as const, refusal: refusalFor(res) };
      return { ok: true as const, value: { id: `#${number}`, queued: req.queued } };
    });
  }

  /**
   * Add or remove `in-review` — the tenth write route (the execute pr-mode spec, decision 9). `queue`'s twin, and deliberately the same shape.
   *
   * On the item's chain, so a label write and a claim's swap can never interleave. No `issueNow` first: the route has no opinion about the issue's
   * state, and a closed issue is not refused — a person removing a stale guard from one is a cleanup worth doing. An add on an issue that does not exist
   * is answered by GitHub's own 404 through `refusalFor`.
   *
   * A removal's 404 is SUCCESS, for the reason `queue` gives: the caller's contract is "the label is not there". Here the caller is `backlog.mjs review
   * <id> off`, a person clearing a guard after a PR closed unmerged, or the board's Lift review on an item no open PR references, and a guard already gone
   * is the state they asked for.
   *
   * A landed REMOVAL (the 200, or that 404) is followed by a re-read of the issue into the poller's cache, as `planReview` does, so the board's next read
   * shows the item executable rather than one sync interval later. A failed re-read is not a refusal: the label write landed, and the next sync catches up.
   * An ADD absorbs nothing, on purpose: `absorbIssue` takes the issue alone, so the label would reach the cache before the next sync indexes the PR that
   * pr-mode opened a moment earlier — and `mapIssue` would read every normal pr-mode execute as `inReviewNoPr` with a Lift for one interval. Left to the
   * sync, the label and the PR arrive together.
   */
  async review(project: RegistryProject, marker: SourceMarker, req: ItemReviewRequest): Promise<WriteOutcome<ItemReviewResult>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(req.id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${req.id} does not name an issue in ${repo}` } };

    return this.writeChain(project, issueUrn(repo, number), async () => {
      const res = req.inReview
        ? await this.client.addLabels(repo, number, [IN_REVIEW_LABEL], { token })
        : await this.client.removeLabel(repo, number, IN_REVIEW_LABEL, { token });
      const ok = res.status === 200 || (!req.inReview && res.status === 404);
      if (!ok) return { ok: false as const, refusal: refusalFor(res) };
      if (!req.inReview) {
        const reread = await this.client.issue(repo, number, { token });
        if (reread.status === 200 && reread.data !== null) this.poller.absorbIssue(repo, reread.data);
      }
      return { ok: true as const, value: { id: `#${number}`, inReview: req.inReview } };
    });
  }

  /**
   * Add or remove `plan-review` — the eleventh write route (backlog-tick). `review`'s twin and deliberately the same shape: on the item's chain, no
   * `issueNow` first, a closed issue not refused, and a removal's 404 answered as success because the caller's contract is "the label is not there".
   * Here the removing caller is a person approving a plan, and an approval already given is the state they asked for.
   *
   * Unlike `queue` (and `review`'s add), a landed change is followed by a re-read of the issue into the poller's cache, so the board's Run and `show --json` see the
   * hold (or the approval) at once rather than a poll interval later — the same reason `patchBody` absorbs its own `plan-review` change. A failed
   * re-read is not a refusal: the label write landed, and the next poll catches the cache up.
   *
   * With `ifBodyHash` (#884) the issue is read fresh first, inside this same chain, and a body that is not the one the caller read is a 409 with no label
   * touched — `patchBody`'s refusal and its reason: the board's copy is up to a poll old, and approving it would approve a plan nobody has read. The fresh
   * copy is absorbed either way, so the board's next read shows the text the refusal is about. A failed read refuses too: a check that could not be made
   * is not one that passed.
   */
  async planReview(
    project: RegistryProject,
    marker: SourceMarker,
    req: ItemPlanReviewRequest
  ): Promise<WriteOutcome<ItemPlanReviewResult>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(req.id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${req.id} does not name an issue in ${repo}` } };

    return this.writeChain(project, issueUrn(repo, number), async () => {
      if (req.ifBodyHash !== undefined) {
        const fresh = await this.client.issue(repo, number, { token });
        if (fresh.status !== 200 || fresh.data === null) return { ok: false as const, refusal: refusalFor(fresh) };
        this.poller.absorbIssue(repo, fresh.data);
        if (bodyHash(fresh.data.body) !== req.ifBodyHash) {
          return {
            ok: false as const,
            refusal: { refused: 'conflict' as const, error: `#${number} changed since you read it`, updatedAt: fresh.data.updated_at }
          };
        }
      }
      const res = req.planReview
        ? await this.client.addLabels(repo, number, [PLAN_REVIEW_LABEL], { token })
        : await this.client.removeLabel(repo, number, PLAN_REVIEW_LABEL, { token });
      const ok = res.status === 200 || (!req.planReview && res.status === 404);
      if (!ok) return { ok: false as const, refusal: refusalFor(res) };
      const reread = await this.client.issue(repo, number, { token });
      if (reread.status === 200 && reread.data !== null) this.poller.absorbIssue(repo, reread.data);
      return { ok: true as const, value: { id: `#${number}`, planReview: req.planReview } };
    });
  }

  /**
   * Set or clear the item's story points — the twelfth write route. One label out of six, so unlike its three siblings above this is a REPLACE, made of an add
   * and removals because no request here may send a whole label set: that would race the claim's and the queue's labels.
   *
   * The issue is read fresh first, inside the item's chain. That read decides which labels come off and whether the item may be scored at all; the cache can be
   * a poll old, and a score left beside another one is exactly what this route exists to avoid. It is absorbed whatever the answer, so a refusal and the board
   * agree on why. `sectionOf` is the mapper's own rule, which makes a rejected bug `out-of-scope` here as it is on the board.
   *
   * **The add goes first.** A failure between the two halves then leaves two scores, which the mapper reads as the higher one and reports; the other order
   * would leave none, and a lost score looks exactly like an item nobody scored. The same request repairs it: the add is skipped because the label is there,
   * and the removal is tried again. The re-read runs after any label call that may have landed, the half-landed case included, so the cache says what GitHub
   * has; a re-read that fails is not a refusal, as everywhere here.
   */
  async points(project: RegistryProject, marker: SourceMarker, req: ItemPointsRequest): Promise<WriteOutcome<ItemPointsResult>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(req.id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${req.id} does not name an issue in ${repo}` } };

    return this.writeChain(project, issueUrn(repo, number), async () => {
      const fresh = await this.client.issue(repo, number, { token });
      if (fresh.status !== 200 || fresh.data === null) return { ok: false as const, refusal: refusalFor(fresh) };
      this.poller.absorbIssue(repo, fresh.data);

      const { section } = sectionOf(fresh.data);
      if (req.points !== null && section !== 'bugs' && section !== 'tasks') {
        return { ok: false as const, refusal: { refused: 'conflict' as const, error: `#${number} is not a bug or a task` } };
      }

      const carried = pointsOnIssue(labelNames(fresh.data));
      const stale = carried.filter((p) => p !== req.points);
      const value: ItemPointsResult = { id: `#${number}`, points: req.points };
      const missing = req.points !== null && !carried.includes(req.points);
      if (!missing && stale.length === 0) return { ok: true as const, value };

      if (req.points !== null && missing) {
        const added = await this.client.addLabels(repo, number, [pointsLabel(req.points)], { token });
        if (added.status !== 200) return { ok: false as const, refusal: refusalFor(added) };
      }
      let refusal: WriteRefusal | null = null;
      for (const p of stale) {
        const removed = await this.client.removeLabel(repo, number, pointsLabel(p), { token });
        if (removed.status === 200 || removed.status === 404) continue;
        refusal = refusalFor(removed);
        break;
      }

      const reread = await this.client.issue(repo, number, { token });
      if (reread.status === 200 && reread.data !== null) this.poller.absorbIssue(repo, reread.data);
      return refusal === null ? { ok: true as const, value } : { ok: false as const, refusal };
    });
  }

  /**
   * End the hold a run's stop put on the item — the thirteenth write route, and one comment edit when it writes at all.
   *
   * Both facts are read fresh inside the item's chain. The issue, because a closed one is not on hold whatever its comments say; the comments, because the
   * poller's copy can be a poll old, and a run that claimed the item since, or stopped it again for another reason, is exactly what must not be cleared
   * unseen. Which of those it is comes from `clearVerdict`. No label moves: the hold is read off the comment, so the edit is the whole of it.
   */
  async unhold(project: RegistryProject, marker: SourceMarker, req: ItemUnholdRequest): Promise<WriteOutcome<ItemUnholdResult>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(req.id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${req.id} does not name an issue in ${repo}` } };

    return this.writeChain(project, issueUrn(repo, number), async () => {
      const fresh = await this.client.issue(repo, number, { token });
      if (fresh.status !== 200 || fresh.data === null) return { ok: false as const, refusal: refusalFor(fresh) };
      this.poller.absorbIssue(repo, fresh.data);
      const claims = await this.allClaims(repo, number, token);
      if (!claims.ok) return claims;

      const id = `#${number}`;
      const conflict = (error: string): WriteOutcome<ItemUnholdResult> => ({ ok: false, refusal: { refused: 'conflict', error } });
      const now = Date.now();
      const verdict = clearVerdict(claims.value, req.commentId, fresh.data.state === 'open');
      switch (verdict.kind) {
        case 'already':
          return { ok: true as const, value: { id } };
        case 'held': {
          const { commentId, record } = verdict.holder;
          const holder = { session: record.session, host: record.host, heartbeat: record.heartbeat, ageMs: ageMsOf(record.heartbeat, now), commentId };
          return { ok: false as const, refusal: { refused: 'conflict' as const, error: `${id} is held by session ${record.session}`, holder } };
        }
        case 'newer':
          return conflict(`${id} was stopped again since — reload and read the new reason`);
        case 'none':
          return conflict(`${id} is not on hold`);
        case 'clear': {
          const { commentId, record } = verdict.claim;
          const cleared = { at: new Date(now).toISOString(), by: req.session ?? 'board' };
          const written = await this.writeClaim(repo, commentId, { ...record, cleared }, token);
          return written.ok ? { ok: true as const, value: { id } } : written;
        }
      }
    });
  }

  /**
   * The claim that holds one item — the lowest live id, or the newest claim
   * when nothing is live — the read route's whole implementation, and the
   * only read on `ItemWriter`.
   *
   * **The holder, not the newest (bug-58).** Inside a race window two claims
   * are live at once, and the loser's is the newer one until it deletes it.
   * Answering the newest there named the LOSER to every caller: `stop` refused
   * the winner, or later released the loser's comment and orphaned the
   * winner's; `heartbeat` was refused and let the winner's claim go stale.
   * `claim` leaves its own comment behind LIVE on two paths — a race loser's
   * failed delete whose fallback release failed as well (#807), and a failed
   * second read whose release and delete both failed too (#866) — and on those the window
   * is the full `CLAIM_STALE_MS`, not a poll tick.
   * `currentClaim` resolves the holder the way `claim` does.
   *
   * **Cache first, then one fresh read on a miss.** The cache is the fast path
   * and the common one: a claim this server posted is in it before the POST
   * that made it returned, so `stop` learns its own `start`'s comment id
   * without a request. The FALLBACK is what makes the answer trustworthy, and
   * it exists because of a Critical this branch's review caught — a cache miss
   * here is not "nobody holds it", it is "this process has not seen it", and
   * those are opposite answers to the one question `stop` and `heartbeat` ask.
   *
   * A miss is an ordinary state, not an exotic one: this process may have
   * started after the claim was posted, the poller is armed only once something
   * reads the board, and a second machine's server has never seen the first
   * machine's comments at all. Answering `null` there orphans the claim — the
   * CLI prints "not in progress", the counters only it can compute are lost,
   * `in-progress` and the assignee stay set, and the board draws a held item as
   * free. `issueNow` already handles exactly this shape for ISSUES, one line
   * over, and `allClaims` already paginates and absorbs what it reads.
   *
   * A genuinely unclaimed item costs one request per `stop` on a cold cache and
   * none afterwards, which is the right way round: the expensive case is the
   * one where being wrong is free, and the cheap case is the one where being
   * wrong loses a session's work.
   */
  async readClaim(_project: RegistryProject, marker: SourceMarker, id: string): Promise<WriteOutcome<ClaimResult | null>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${id} does not name an issue in ${repo}` } };

    const cached = currentClaim(claimsFor(number, this.poller.comments(repo), this.poller.writerLookup(repo)), Date.now());
    if (cached !== null) return { ok: true, value: { commentId: cached.commentId, record: cached.record } };

    // The fallback. Serialised on this item's chain like every other call that
    // touches it, so a `stop` cannot read the comments while the `claim` that
    // is about to post one is mid-flight.
    return this.serialise(issueUrn(repo, number), async () => {
      const fresh = await this.allClaims(repo, number, token);
      if (!fresh.ok) return fresh;
      const current = currentClaim(fresh.value, Date.now());
      return { ok: true as const, value: current === null ? null : { commentId: current.commentId, record: current.record } };
    });
  }

  /* ---------------------------------------------------------------------
   * The shared machinery the eight share.
   * ------------------------------------------------------------------- */

  /**
   * The two things every write needs, or the refusal in their place: a usable
   * repo off the marker, and a token.
   *
   * `no-token` is its own refusal (a 503) rather than an upstream failure,
   * because it is a fact about THIS machine that the person reading the message
   * can fix — and because sending an empty Authorization header would earn a
   * 401 that reads like a revoked credential.
   */
  private ready(marker: SourceMarker): WriteOutcome<{ repo: string; token: string }> {
    const repo = marker.repo;
    if (!isRepo(repo)) {
      return { ok: false, refusal: { refused: 'upstream', error: `backlog/source.json names no valid "repo" (expected "owner/name")`, status: 0 } };
    }
    const token = githubToken();
    if (token === null) {
      return { ok: false, refusal: { refused: 'no-token', error: 'BM_GITHUB_TOKEN is not set on this machine' } };
    }
    return { ok: true, value: { repo, token } };
  }

  /**
   * One issue, from the cache when it is there and from a fresh `GET` when it
   * is not — the "issue not found (fresh GET 404 after a cache miss)" rule.
   *
   * A cache miss is the ordinary case for an issue filed on another machine in
   * the last fifteen seconds, so a miss must not read as "no such issue". One
   * request answers both that and "does it exist at all".
   */
  private async issueNow(repo: string, number: number, token: string): Promise<WriteOutcome<GithubIssue>> {
    const cached = this.poller.issue(repo, number);
    if (cached !== undefined) return { ok: true, value: cached };
    const fetched = await this.client.issue(repo, number, { token });
    if (fetched.status !== 200 || fetched.data === null) return { ok: false, refusal: refusalFor(fetched) };
    this.poller.absorbIssue(repo, fetched.data);
    return { ok: true, value: fetched.data };
  }

  /** Retire a claim this same `claim` call posted and does not hold: a race loser whose DELETE GitHub refused (#807), or a call whose second read failed
   *  (#866). Answers whether GitHub took the edit. On `false` the claim is still live there, so the cache keeps it as it is, and it blocks the item until it
   *  goes stale unless the caller finds another way to be rid of it. */
  private async releaseAsLost(repo: string, commentId: number, record: ClaimRecord, token: string): Promise<boolean> {
    const lost: ClaimRecord = { ...record, released: { at: new Date().toISOString(), reason: LOST_REASON, by: record.session } };
    const edited = await this.client.updateComment(repo, commentId, renderClaim(lost), { token });
    if (edited.status === 200 && edited.data !== null) this.poller.absorbComment(repo, edited.data);
    // The status alone: a PATCH answered 200 has landed even when its body could not be read.
    return edited.status === 200;
  }

  /** Delete a claim this same `claim` call posted, the other way to be rid of one, and answer whether it is gone. A 404 says it is as well as a 2xx does;
   *  on anything else GitHub still has the comment, so the cache keeps it too. Never for a claim another call posted: those are released. */
  private async deleteOwnClaim(repo: string, commentId: number, token: string): Promise<boolean> {
    const deleted = await this.client.deleteComment(repo, commentId, { token });
    const gone = (deleted.status >= 200 && deleted.status < 300) || deleted.status === 404;
    if (gone) this.poller.forgetComment(repo, commentId);
    return gone;
  }

  /** Every claim on one issue, fresh off the network and paginated to the end.
   *  Fresh because the protocol's whole job is to see a comment posted a second
   *  ago, which no cache can promise.
   *
   *  The permission verdicts are resolved over THESE comments before they are parsed (#595): a `MEMBER`/`COLLABORATOR` claim counts only once their write
   *  permission is known. A rival writer's claim the poller has not resolved yet would otherwise read as untrusted and drop out, its lower id invisible, so
   *  two sessions could both win. So a claim whose author is STILL unresolved after the read — a 5xx or timeout on the permission request, or the repo
   *  asleep on a limit — refuses the whole read rather than dropping it, exactly as a failed comment read does: `claim` reports an error instead of a win,
   *  `editClaim` a refusal instead of `no claim`, and `pinBody` its warning instead of a silent skip. A RESOLVED read-only verdict still drops the claim;
   *  only "do not know" refuses.
   *
   *  It asks about the CLAIMANTS only (`claimantLogins`) and `fresh` — past the sweep's `WRITER_RETRY_MS` hold-off (#595 review, F4). Inheriting that
   *  hold-off made one failed read refuse every claim operation on that login's issues for five minutes, retries included; asking fresh costs at most one
   *  request per unresolved claimant per operation, and a still-failing read refuses exactly as before. */
  private async allClaims(repo: string, number: number, token: string): Promise<WriteOutcome<ParsedClaim[]>> {
    const comments = await this.allComments(repo, number, token);
    if (!comments.ok) return comments;
    await this.poller.resolveWriters(repo, claimantLogins(comments.value), token, { fresh: true });
    const writers = this.poller.writerLookup(repo);
    const unresolved = unresolvedClaimants(comments.value, writers);
    if (unresolved.length > 0) {
      return {
        ok: false,
        refusal: { refused: 'upstream', error: `could not check write access for ${unresolved.join(', ')}, who hold claims on #${number} — try again shortly` }
      };
    }
    return { ok: true, value: claimsFor(number, comments.value, writers) };
  }

  /** Every comment on one issue, fresh and paginated to the end, absorbed into the cache — `allClaims`'s read, and `state`'s outcome dedupe (#348), which
   *  must see a comment a failed close left behind seconds ago.
   *
   *  A page that is not a list refuses the whole read (#866). Every caller acts on what is MISSING — `claim` on no rival, `release` and `heartbeat` on no
   *  claim, the dedupe on no earlier outcome — so an unread page counted as empty is a wrong answer to each of them. The client answers `status: 0` for such
   *  a page already (#865); the check stands here too, because these are the decisions it protects. */
  private async allComments(repo: string, number: number, token: string): Promise<WriteOutcome<GithubComment[]>> {
    const comments: GithubComment[] = [];
    let page = await this.client.issueComments(repo, number, { token });
    for (;;) {
      if (page.status !== 200) return { ok: false, refusal: refusalFor(page) };
      if (!Array.isArray(page.data)) {
        const error = `the comments of #${number} could not be read — GitHub answered ${page.status} without a list, try again shortly`;
        return { ok: false, refusal: { refused: 'upstream', error } };
      }
      comments.push(...page.data);
      if (page.next === null) break;
      page = await this.client.page<GithubComment[]>(page.next, { token });
    }
    for (const comment of comments) this.poller.absorbComment(repo, comment);
    return { ok: true, value: comments };
  }

  /**
   * `release` and `heartbeat` are one shape — find the claim, decide, rewrite
   * the comment — so they share one implementation and differ only by the
   * `decide` callback. Two copies of "list the comments, find this one, refuse
   * if it is not there" is two places for the not-found case to read
   * differently.
   */
  private async editClaim(
    project: RegistryProject,
    marker: SourceMarker,
    id: string,
    commentId: number,
    decide: (existing: ClaimRecord, now: number, number: number) => ClaimRecord | WriteRefusal,
    after?: (repo: string, number: number, token: string) => Promise<void>
  ): Promise<WriteOutcome<ClaimResult>> {
    const ready = this.ready(marker);
    if (!ready.ok) return ready;
    const { repo, token } = ready.value;

    const number = issueNumberFor(id, repo);
    if (number === null) return { ok: false, refusal: { refused: 'not-found', error: `${id} does not name an issue in ${repo}` } };

    return this.writeChain(project, issueUrn(repo, number), async () => {
      const claims = await this.allClaims(repo, number, token);
      if (!claims.ok) return claims;
      const existing = claims.value.find((c) => c.commentId === commentId);
      if (existing === undefined) {
        return { ok: false as const, refusal: { refused: 'not-found' as const, error: `no claim ${commentId} on #${number}` } };
      }

      const decided = decide(existing.record, Date.now(), number);
      if ('refused' in decided) return { ok: false as const, refusal: decided };

      const written = await this.writeClaim(repo, commentId, decided, token);
      if (written.ok && after !== undefined) await after(repo, number, token);
      return written;
    });
  }

  /** Rewrite one claim comment and absorb what GitHub answered — the write half `editClaim` and `unhold` share, run inside the item's chain by both. */
  private async writeClaim(repo: string, commentId: number, record: ClaimRecord, token: string): Promise<WriteOutcome<ClaimResult>> {
    const edited = await this.client.updateComment(repo, commentId, renderClaim(record), { token });
    if (edited.status !== 200 || edited.data === null) return { ok: false, refusal: refusalFor(edited) };
    this.poller.absorbComment(repo, edited.data);
    return { ok: true, value: { commentId, record } };
  }

  /**
   * A write on one item's chain that first asks whether the project's sync is `off` (#17, spec §8). Every write method but `create` goes through here, and
   * `readClaim` — a read that only happens to share the chain — deliberately does not.
   *
   * The check is INSIDE the chain, not in front of it: a write queued behind another reads the setting as it is when its turn comes, not as it was when it
   * was queued, so a repo switched off while writes were waiting refuses the ones that had not started. It is the first thing the turn does, so a refused
   * write has made no outbound call.
   */
  private writeChain<T>(project: RegistryProject, urn: string, fn: () => Promise<WriteOutcome<T>>): Promise<WriteOutcome<T>> {
    return this.serialise(urn, async () => (await this.syncOff<T>(project)) ?? fn());
  }

  /** The `sync-off` refusal for `project`, or `null`. The words are `TrackerPollerService.syncOffBlock`'s, never composed here. */
  private async syncOff<T>(project: RegistryProject): Promise<WriteOutcome<T> | null> {
    const error = await this.poller.syncOffBlock(project.path);
    return error === null ? null : { ok: false, refusal: { refused: 'sync-off', error } };
  }

  /**
   * Run `fn` after every write already queued for this URN. The chain is kept
   * alive through failures (`then(fn, fn)`): one write refusing must not strand
   * every later write to the same item behind a rejected promise.
   *
   * The entry is dropped once it is the tail again, so the map is bounded by
   * the number of items being written RIGHT NOW rather than by every item this
   * process has ever written.
   */
  private serialise<T>(urn: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(urn) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined
    );
    this.chains.set(urn, settled);
    void settled.then(() => {
      if (this.chains.get(urn) === settled) this.chains.delete(urn);
    });
    return next;
  }

  /** The URN → cached issue lookup `body` and `find` share: shape, registry
   *  gate, cache — in that order, so an unconnected repo's URN never reaches
   *  the cache at all. */
  private cachedIssueFor(ref: string, registry: Registry): { repo: string; issue: GithubIssue } | null {
    const urn = parseUrn(ref);
    if (urn === null) return null;
    if (!connectedRepos(registry).has(urn.repo)) return null;
    const issue = this.poller.issue(urn.repo, urn.number);
    return issue === undefined ? null : { repo: urn.repo, issue };
  }

  /** One registered project's repo, or `null` — the registry side of the gate,
   *  read per call for the reason `connectedRepos` gives. */
  private repoOf(project: RegistryProject): string | null {
    const resolved = resolveSource(project.path, TRACKER_SOURCE_KINDS);
    if (resolved.kind !== 'tracker') return null;
    return isRepo(resolved.marker.repo) ? resolved.marker.repo : null;
  }
}

/** `bugs` → `type:bug`. The four sections that ARE a label; `out-of-scope` is
 *  deliberately absent — it is a closed state, not a type (see `labels.ts`). */
const TYPE_LABEL_BY_SECTION: Partial<Record<Section, string>> = {
  bugs: 'type:bug',
  ideas: 'type:idea',
  tasks: 'type:task',
  refactors: 'type:refactor'
};

const ZERO_COUNTERS: ClaimCounters = { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 };

/**
 * One failed `GithubResponse` → the refusal a route answers with. ONE mapping,
 * for the reason `handleFailure` in the poller gives for its own: every request
 * in this file can fail the same handful of ways, and a copy per method is how
 * one of them ends up reporting a rate limit as an upstream error.
 */
function refusalFor(res: GithubResponse<unknown>): WriteRefusal {
  if (res.secondary) {
    return { refused: 'rate-limited', error: 'secondary rate limit — try again in a minute' };
  }
  const limited = (res.status === 403 || res.status === 429) && (res.rate.remaining === 0 || res.retryAfter !== null);
  if (limited) {
    const resetMs = res.retryAfter !== null ? Date.now() + res.retryAfter * 1000 : res.rate.reset !== null ? res.rate.reset * 1000 : Date.now() + 60_000;
    // The reset TIME, never a duration — the rule `handleFailure`'s `detail`
    // already follows, for the same reason: a message read four minutes later
    // still reads true.
    const resetAt = new Date(resetMs).toISOString();
    return { refused: 'rate-limited', error: `rate limit reached — resets ${resetAt}`, resetAt };
  }
  if (res.status === 404) return { refused: 'not-found', error: res.error ?? 'not found' };
  return { refused: 'upstream', error: res.error ?? `HTTP ${res.status}`, status: res.status };
}

/**
 * How old a heartbeat is at `now`, in milliseconds, never negative and never
 * `NaN`.
 *
 * A number rather than the timestamp alone because the caller's clock is not
 * the one the liveness decision was made on: a CLI a few seconds out of step
 * with the server would print a different age than the one the refusal was
 * computed from, and the age is exactly what a person reads to decide whether
 * the holder is really still there. An unparseable heartbeat reads as `0` —
 * a claim whose heartbeat cannot be parsed is not live (`isLive`), so it never
 * reaches this as a holder; `0` is the honest "we cannot say" rather than a
 * fabricated duration.
 */
function ageMsOf(heartbeat: string, now: number): number {
  const beat = Date.parse(heartbeat);
  if (Number.isNaN(beat)) return 0;
  return Math.max(0, now - beat);
}

/** `unref`'d so a settle window never keeps the process alive on its own — the
 *  same treatment the poller's and the watchdog's timers get. */
function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** The repos the registry says someone is connected to, right now. Built from
 *  the registry handed in, one `resolveSource` per project — the same per
 *  request read `ItemsService` already makes, and deliberately not a cached
 *  set: connecting or disconnecting a project must take effect on the next
 *  request, like every other registry-shaped change in this server. */
function connectedRepos(registry: Registry): Set<string> {
  const out = new Set<string>();
  for (const project of registry.projects) {
    const resolved = resolveSource(project.path, TRACKER_SOURCE_KINDS);
    if (resolved.kind !== 'tracker') continue;
    if (isRepo(resolved.marker.repo)) out.add(resolved.marker.repo);
  }
  return out;
}
