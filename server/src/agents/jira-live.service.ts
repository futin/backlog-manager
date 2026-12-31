import { Injectable } from '@nestjs/common';
import { resolve } from 'node:path';
import type { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';

import { branchCarriesKey, keysInBranch } from '../../../shared/jira-branch';
import type { DashboardRow, JiraLink } from '../../../shared/types';
import { JiraConfigRepository } from '../jira/jira-config.repository';
import { JiraLiveService } from '../jira/live.service';
import { JiraPollerService } from '../jira/poller.service';
import { mainCheckoutOf } from '../jira/worktree-main.util';
import { dashboardSessionRows } from './dashboard-sessions.util';
import { readAgentsConfig } from './config.util';

/** How often the reconciler asks the dashboard when no Jira page is open (spec §3, §6). */
export const JIRA_RECONCILE_MS = 60_000;

/** …and how often while a Jira page is open (`JiraLiveService.pageOpen`): the page shows the rows, so it wants them fresher (spec §6). */
export const JIRA_RECONCILE_FAST_MS = 15_000;

/**
 * An entry younger than this is never judged on ABSENCE: a just-spawned session has no transcript yet, so the dashboard's list (a scan of `~/.claude/projects/`)
 * does not carry it, and "absent" for the first minutes means "not yet", never "gone" (spec §3). A row the list DOES carry is judged at any age — an idle one
 * starts the Quiet clock at once, so the Run gate opens in the same tick the row first reads Quiet (2026-11-27).
 */
export const JIRA_LIVE_GRACE_MS = 120_000;

/**
 * How long a session must have been Quiet, continuously, before its link ends (spec §5 Detach, §6). The second of two clocks: `quietSince` is never earlier
 * than `startedAt`, so no entry ends before it is this old, and an absent one also waits out JIRA_LIVE_GRACE_MS before its clock starts. Spec §5's prose says "more than 120 s" and §6 (with the test that predates this) says
 * "less than 120 s stays", i.e. exactly 120 s ends; this follows §6.
 */
export const JIRA_QUIET_MS = 120_000;

/** The most Jira reads one tick spends confirming detected keys (spec §5): the rest wait for the next tick, so a first sweep over a long session list cannot burst. */
export const JIRA_DETECT_READS_PER_TICK = 5;

/**
 * How long a pair whose `issueSummary` failed with anything but a 404 (a 5xx, 401, 429, a transport failure) is skipped before detection asks again (#586).
 * Without it the failed pair was forgotten and re-read first on the very next tick, so five failing pairs at the head of the dashboard's row order spent the
 * whole JIRA_DETECT_READS_PER_TICK budget every tick and no session behind them was ever reached. Long enough that a persistently failing pair stops eating
 * the budget, short enough that a Jira that recovers links the session within minutes.
 */
export const JIRA_DETECT_RETRY_MS = 5 * 60_000;

/** The two statuses that mean a session is still doing something (`ItemsAbortService` case B makes the same test). Only these keep a link live: the dashboard
 *  keeps an exited session as `idle` for its whole lookback, so a row being present proves nothing and only "not busy" reads as ended. */
const ACTIVE = new Set(['working', 'question']);

/**
 * C5: whether `row`, from a list whose read began at `readAt` (epoch ms), shows the ENDED `link`'s session working again. An active status alone does not say so
 * (#863) — it can be the session as it was before the end:
 *
 * - **The rows must be newer than the end.** The list is read across an await, so a Stop can land after the dashboard wrote its answer and before the tick
 *   judges it. An end at or after `readAt` waits for the next tick's rows. `expired` is the one exception: the 8-hour backstop is a verdict on the link's age,
 *   not on its session, and it is applied lazily, so it often fires inside this very tick — a session read as busy a moment before is still busy.
 * - **The dashboard must not be stopping it.** The signal is sent before the process goes, and until it does the row can still read `working`.
 *
 * An end of `stopped` is NOT refused for its reason: a person can resume a session they stopped, and a Stop can be answered `no live session` for a process the
 * dashboard does not own and which works on. Both show an active row, not `stopping`, on the first read made after the end.
 */
function worksAgain(link: JiraLink, row: DashboardRow | undefined, readAt: number): boolean {
  if (link.endedAt === null || row === undefined) return false;
  if (!ACTIVE.has(row.status) || row.stopState === 'stopping') return false;
  return link.endReason === 'expired' || Date.parse(link.endedAt) < readAt;
}

/**
 * Keeps `JiraLiveService` honest about sessions that ended without a Stop (Jira phase 5; spec §3 "reconciliation"), and — since Jira sessions — the one reader of
 * the dashboard's session rows the Jira page and detection draw on. A session that finished, was stopped from the dashboard or crashed leaves its link live, and
 * the card would show a strip for it until the 8-hour expiry — this is the timer that ends it.
 *
 * It lives in `agents/` and not beside the map because it calls the dashboard, and `jira/` imports nothing from here (`jira.module.ts` says why). The map
 * stays free of timers and of I/O; this class is the only thing that ever asks the dashboard about it. It does read the Jira settings (`agents/` may import `jira/`,
 * never the reverse) to learn whether Setup maps any repo.
 *
 * ## The rule
 *
 * One `GET /api/sessions` per tick, with the dashboard's caps, stored whole in the map (`setRows`). A dashboard that cannot be read marks the map unreachable
 * and ends NOTHING — lost contact is not evidence about any session, and the 8-hour expiry is the floor. For each live entry that holds a session id: a
 * `working` or `question` row clears its Quiet mark; any other row, at any age, or — past the grace — no row in a list shorter than the cap (`gone`), is Quiet — marked on the
 * first such tick, and ended (`idle`, or `gone`) once that mark is JIRA_QUIET_MS old. A full list proves nothing about an absent session, so it is left alone.
 * The mark has its own clock because a session is quiet after every finished turn: ending on the link's age alone would end it between two turns of one
 * conversation.
 * Never touched: a `starting` entry (no session id — its own Start or `RUN_STALE_MS` settles it) and an entry younger than the grace whose row is absent.
 * Then, C5: an ENDED entry whose row is `working` or `question` again, in a list read after the end and not `stopping`, is re-attached (`worksAgain`) — its
 * own entry re-opened, the 8-hour clock restarted — so a session the user resumed comes back without the history growing, and one the user just stopped does
 * not.
 *
 * ## Armed, idle — and why it is the watchdog's shape
 *
 * Like the run watchdog (`watchdog.service.ts`, whose "armed, idle, off" comment is the long form), there is no standing interval: one `setTimeout` is pending
 * only while there is something to watch — a live link, or a Setup that maps a repo (detection and re-attach read these rows even with nothing live) — so an
 * idle server pays nothing and "no timer" is a checkable state. The next link is scheduled AFTER the tick's awaits finish, so two ticks cannot overlap by
 * construction, and the timer is `unref()`'d so a pending tick never keeps a dying process alive. The period is chosen when the link is scheduled: 15 s while
 * a Jira page was read in the last 30 s, else 60 s — and a read that OPENS the page (it was closed) replaces a pending slow timer at once, through
 * `onPageOpened`, so the first read after minutes away does not wait out a minute. `arm()` is called after `JiraLiveService.confirm`, and at boot, and is
 * idempotent and self-gating — it starts a chain only when there is something to watch, so every caller may call it without knowing either. A tick that leaves nothing to watch does not
 * schedule the next one: that is the disarm.
 *
 * ## Never in a request's path, and never throws
 *
 * Nothing a request does awaits a tick: `arm()` only schedules. The tick's body is wrapped whole and swallows what it catches, because it runs from a timer
 * callback with nothing above it — a throw there is an unhandled rejection in a process that is serving the board, and the verdict "leave the map alone" is
 * already the answer to every failure it could have.
 */
@Injectable()
export class JiraLiveReconciler implements OnApplicationBootstrap, OnApplicationShutdown {
  /** The one pending timer, or null. "Armed" is derived from this and `inFlight`, never tracked as a second flag. */
  private timer: NodeJS.Timeout | null = null;

  /** The tick running now, or null — a second caller gets this promise rather than starting an overlapping read of the list. */
  private inFlight: Promise<void> | null = null;

  /**
   * Set once by `onApplicationShutdown` and never cleared: a tick already mid-`await` at shutdown must not schedule its successor, which `clearTimeout` cannot
   * reach. Without it a shutdown during a slow dashboard call leaves a live timer behind `app.close()` — the same hazard `WatchdogService.stopped` documents.
   */
  private stopped = false;

  /**
   * When each `(key, session id)` pair last failed a detection read with anything but a 404, keyed `<key>\u0000<session id>` as `detect`'s `known` set is.
   * Memory only, never written to the link store: the failure is transient by definition, `neverLink` there means "never", and a restart retrying each pair
   * once is the right answer. Pruned at the top of every `detect`, so it holds at most the pairs that failed in the last JIRA_DETECT_RETRY_MS.
   */
  private readonly failedAt = new Map<string, number>();

  /**
   * Whether Setup maps a repo, as the last successful read of the Jira settings saw it. A cache because `arm()` is synchronous and the settings are a database
   * read now: `refreshMapped` updates it at boot, on a repos save and at the top of every tick. A read that fails leaves it as it was, so an outage of the
   * database does not stand the chain down for good — nothing would re-arm it once the database answered again.
   */
  private mapped = false;

  constructor(
    private readonly live: JiraLiveService,
    private readonly poller: JiraPollerService,
    private readonly config: JiraConfigRepository
  ) {
    // Setup mapping a repo while the server runs is the one change `watchable` cannot see by itself: nothing else would start the chain, and detection would wait
    // for a restart. The listener lives on the jira side (`agents/` imports `jira/`, never back); `arm` is idempotent and self-gating.
    live.onReposChanged(() => void this.refreshMapped().then(() => this.arm()));
    // The period is picked when a link is SCHEDULED, so a 60 s timer pending while the page was closed would hold a freshly opened page to 60 s. A read that
    // opens the page drops that timer and re-arms, which picks 15 s; a read while the page is already open never reaches this (`notePageRead`'s transition).
    live.onPageOpened(() => this.rearmForOpenPage());
  }

  /** A server that restarts with live links in the file, or with repos mapped, has something to watch from the first second — nothing else would arm it. */
  onApplicationBootstrap(): void {
    // Not awaited: the boot must not wait on a database that may be down. The settings are readable only once their import has settled, so the first read waits
    // for that. A link already live arms the chain without a repo mapped — but the links are in Mongo too, and until their store has loaded memory is empty
    // and `hasLive()` says false, so the boot's `arm()` alone would miss a live link that loads later. The second wait is that link store's: once it has
    // loaded, `arm()` sees the live link and starts the chain. Two waits, not one `Promise.all`: a refused Jira settings file never settles `jira`, and must
    // not keep a live link unwatched.
    this.arm();
    void this.config
      .whenReady()
      .then(() => this.refreshMapped())
      .then(() => this.arm());
    void this.live.whenReady().then(() => this.arm());
  }

  /** Re-reads whether Setup maps a repo. Never rejects; a failed read keeps the last answer (see `mapped`). */
  async refreshMapped(): Promise<void> {
    try {
      this.mapped = Object.values((await this.config.read()).repos).some((paths) => paths.length > 0);
    } catch {
      // Keep the last answer.
    }
  }

  onApplicationShutdown(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Starts the chain, or confirms one is running. A no-op while a timer is pending or a tick is in flight (the tick schedules its own successor), after
   * shutdown, and when there is nothing to watch. Called after every `confirm` and at boot: it is a "something might be watchable now" signal, not a command.
   */
  arm(): void {
    if (this.stopped || this.timer !== null || this.inFlight !== null || !this.watchable()) return;
    const period = this.live.pageOpen(Date.now()) ? JIRA_RECONCILE_FAST_MS : JIRA_RECONCILE_MS;
    this.timer = setTimeout(() => {
      this.timer = null;
      // `arm` re-checks `watchable` after the tick, so a tick that ended the last link of an unmapped project stands the chain down, and the next `confirm`'s
      // `arm()` starts a fresh one.
      void this.tick().then(() => this.arm());
    }, period);
    // A pending reconcile is not a reason for a server to refuse to exit.
    this.timer.unref();
  }

  /**
   * The page just opened: replace a pending slow timer with a fast one. Only a PENDING timer is touched — while a tick is in flight (`timer` is null) the tick's
   * own successor reads `pageOpen` when it schedules and picks 15 s by itself, and a stopped or unarmed reconciler has no timer to replace, so `arm()`'s own
   * gates (`stopped`, `inFlight`, `watchable`) decide whether anything starts. Public for tests.
   */
  rearmForOpenPage(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.arm();
  }

  /** One reconciliation. Public for tests; returns the in-flight promise when a tick is already running, as `WatchdogService.tick` does. Never rejects. */
  tick(): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    const running = this.reconcile()
      .catch(() => undefined)
      .finally(() => {
        this.inFlight = null;
      });
    this.inFlight = running;
    return running;
  }

  /** Something is live, or Setup maps a repo (so a session on a mapped ticket may be found, or a resumed one re-attached). */
  private watchable(): boolean {
    return this.live.hasLive() || this.mapped;
  }

  private async reconcile(): Promise<void> {
    // The link store has not loaded from Mongo: memory is empty and is not the truth, so a tick that ended, re-attached or detected anything would act on nothing.
    // No timer change either — the chain carries on and the first tick after the load does the work.
    if (!this.live.ready()) return;
    const cfg = readAgentsConfig();
    await this.refreshMapped();
    if (!cfg.enabled || !this.watchable()) return;
    // Taken before the request leaves: the rows are at least this new, and nothing later is certain of them (`worksAgain`).
    const readAt = Date.now();
    let answer: Awaited<ReturnType<typeof dashboardSessionRows>>;
    try {
      answer = await dashboardSessionRows(cfg);
    } catch {
      // An unreachable dashboard, a 5xx, a body with no sessions: not an answer. Nothing ends; the page learns the rows are old.
      this.live.markUnreachable(Date.now());
      return;
    }
    const now = Date.now();
    this.live.setRows(answer.rows, now);
    const rows = new Map(answer.rows.map((r) => [r.id, r]));
    // Everything below is synchronous after the await above, so the links read here are the ones the verdicts apply to — and `end` is per (key, session id), so a
    // Stop-and-restart that landed inside the fetch can never have a verdict about the old session rewrite the new one.
    for (const link of this.live.liveLinks()) {
      const id = link.sessionId;
      if (id === null) continue;
      const row = rows.get(id);
      if (row !== undefined && ACTIVE.has(row.status)) {
        this.live.clearQuiet(link.key, id);
        continue;
      }
      // The grace covers ABSENCE only — a just-spawned session the list does not carry yet. A row the list does carry, reading idle, is quiet now, whatever the
      // link's age: holding its `quietSince` back for the grace kept the Run gate shut for up to two minutes while every page already drew the row as Quiet.
      // The end needs no grace of its own: `quietSince` is never earlier than `startedAt`, so a link cannot end before it is JIRA_QUIET_MS old.
      if (row === undefined && (answer.full || now - Date.parse(link.startedAt) < JIRA_LIVE_GRACE_MS)) continue;
      const quietSince = link.quietSince ?? new Date(now).toISOString();
      this.live.markQuiet(link.key, id, quietSince);
      if (now - Date.parse(quietSince) >= JIRA_QUIET_MS) this.live.end(link.key, id, row === undefined ? 'gone' : 'idle', now);
    }
    // C5: a session that ended and is working again is live again, on its own entry.
    for (const link of this.live.links()) {
      if (link.sessionId !== null && worksAgain(link, rows.get(link.sessionId), readAt)) this.live.reattach(link.key, link.sessionId, now);
    }
    await this.detect(answer.rows);
  }

  /**
   * Branch detection (Jira sessions §5): a `working` or `question` session whose `gitBranch` carries a key of a project Setup maps, launched in a repo Setup maps to
   * that project (or in a linked worktree of one — `mainCheckoutOf`, a file read), is linked. It only ever ADDS: nothing here ends, edits or re-attaches a link,
   * so a session that moved on from `PAY-151-x` keeps its PAY-151 line. A pair already in the store (live or ended), unlinked by a person, or answered 404 before
   * is skipped without a read; every other pair costs one `issueSummary` — at most JIRA_DETECT_READS_PER_TICK a tick, in the dashboard's row order, so a long list
   * drains over a few ticks. A 404 marks the pair never-link (the branch merely looks like a ticket); any other failure parks the pair for
   * JIRA_DETECT_RETRY_MS (`failedAt`, skipped before it costs budget), so a failing pair cannot spend the reads the pairs behind it are owed.
   *
   * A session that holds a `run` or `manual` link — live or ended, on any key — is never detected at all. A person named that session's ticket, and the branch
   * is only what the checkout held when it started: a Run launched without a worktree inherits whatever branch the last session left checked out, so detection
   * read it as a second ticket. The branch is evidence of a ticket only when nobody said which one it was. 2026-11-04: a TIMIFY-28021 Run in a microservice
   * checkout left on `feature/timify-26150-new-contacts` showed on the Jira page as two sessions, the second titled with TIMIFY-26150's summary.
   */
  private async detect(rows: DashboardRow[]): Promise<void> {
    let repos: Record<string, string[]>;
    try {
      repos = (await this.config.read()).repos;
    } catch {
      // Detection only ADDS links and the settings cannot be read: skip this tick's detection (the next one asks again) rather than fail the reconcile.
      return;
    }
    const projects = Object.keys(repos);
    if (projects.length === 0) return;
    const mapped = new Map(projects.map((p) => [p, new Set(repos[p].map((r) => resolve(r)))]));
    const links = this.live.links();
    const known = new Set(links.map((l) => `${l.key}\u0000${l.sessionId}`));
    const named = new Set(links.filter((l) => l.how !== 'branch' && l.sessionId !== null).map((l) => l.sessionId));
    let budget = JIRA_DETECT_READS_PER_TICK;
    const now = Date.now();
    for (const [pair, at] of this.failedAt) if (now - at >= JIRA_DETECT_RETRY_MS) this.failedAt.delete(pair);
    for (const row of rows) {
      if (!ACTIVE.has(row.status) || row.gitBranch === undefined || row.gitBranch === '' || row.projectPath === undefined || row.projectPath === '') continue;
      if (named.has(row.id)) continue;
      const keys = keysInBranch(row.gitBranch, projects);
      if (keys.length === 0) continue;
      const path = resolve(row.projectPath);
      const main = mainCheckoutOf(path);
      for (const key of keys) {
        const repo = [...(mapped.get(key.slice(0, key.lastIndexOf('-'))) ?? [])].find((r) => r === path || r === main);
        if (repo === undefined || !branchCarriesKey(row.gitBranch, key)) continue;
        const pair = `${key}\u0000${row.id}`;
        if (known.has(pair) || this.failedAt.has(pair) || this.live.isSuppressed(key, row.id) || this.live.isNeverLink(key, row.id)) continue;
        if (budget === 0) return;
        budget -= 1;
        const res = await this.poller.issueSummary(key);
        if (!res.ok) {
          if (res.response.status === 404) this.live.markNeverLink(key, row.id);
          else this.failedAt.set(pair, Date.now());
          continue;
        }
        const issue = res.value;
        this.live.addLink({
          key,
          sessionId: row.id,
          how: 'branch',
          action: null,
          name: row.sessionName ?? row.gitBranch,
          repo,
          branch: row.gitBranch,
          surface: row.surface === 'dashboard' ? 'dashboard' : null,
          model: row.model ?? null,
          effort: row.effort ?? null,
          snapshot: { summary: issue.summary, type: issue.type.name, parentKey: issue.parent?.key ?? null },
          startedAt: new Date().toISOString()
        });
      }
    }
  }
}
