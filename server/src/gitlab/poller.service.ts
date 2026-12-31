import { createHash } from 'node:crypto';
import { Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import {
  GITLAB_FINISHED_DAYS,
  GITLAB_IDENTITY_RETRY_MS,
  GITLAB_PAGES_PER_PROJECT,
  GITLAB_RATE_LIMIT_DEFAULT_MS,
  GITLAB_SWEEP_WAIT_MS,
  SYNC_INTERVALS,
  type GitlabMr,
  type GitlabPayload,
  type GitlabPipeline,
  type GitlabProjectView,
  type GitlabReview,
  type GitlabRepoProblem,
  type GitlabState,
  type GitlabStatus,
  type SyncInterval,
  DEFAULT_GITLAB_INTERVAL
} from '../../../shared/types';
import { REVIEW_REREAD_MS, reviewState } from '../../../shared/review';
import type { JiraLiveService } from '../jira/live.service';
import { runGit } from '../git-run.util';
import { boundedWait } from '../outbound.util';
import { PollChain } from '../poll-chain.util';
import { GITLAB_REVIEW_PAGES, gitlabEnv, gitlabReviewBot } from './env.util';
import { GITLAB_PER_PAGE, GitlabClient, type GitlabResponse, type RawMr } from './gitlab.client';
import { foldReview, parseMrChanges, type RawDiscussion } from './review.util';
import { foldMrState, foldPipeline, mrKeys, resolveGitlabProjects, type GitlabMapping, type GitlabProjectTarget } from './mapping.util';
import { DatabaseUnavailableError } from '../database/database-unavailable.error';

/**
 * The GitLab poller: the one writer of the in-memory MR cache `GET /api/gitlab` serves, and of the identity and state the Sources row draws (spec §5.2,
 * §6.3, §6.4). The tracker poller's shape — a `setTimeout` chain armed only while there is something to poll, one sweep in flight that every caller joins,
 * since #822 the same `PollChain` (`server/src/poll-chain.util.ts`) that poller and the Jira one run on — with the Jira poller's 429 window: one stored `retryAt`, expired where it is read rather than by a timer.
 *
 * **The cadence is this machine's setting** (#527): the `gitlab-sync` setting's interval (`GitlabSyncRepository.readInterval`, `1m` by default and while Mongo is down), read fresh at every `schedule()`
 * and chosen in Jira › Setup › GitLab. `off` PARKS the poller rather than disarming it — armed, with no schedule: one cold-boot sweep, then only `Sync now`
 * or a repos save sweeps — so the delivery surfaces gating on `armed` stay up. A write calls `reschedule()`, so a new interval counts from the click.
 *
 * **Decoupled from the Jira boards and the Jira poller** (spec §6.3). What it polls is every GitLab project a Jira settings repo's `origin` names on the site,
 * and the cache is keyed by the ticket keys those projects' MRs carry — not by the keys on a board. So Detail can show an MR for a ticket no board holds
 * (Sessions › All tickets, a parent reached through `Run on`), a board edit never has to re-aim this loop, and `gitlab/` never imports `jira/`'s poller: it
 * reads `JiraConfigRepository.read().repos` per sweep and hears a repos save through `JiraLiveService.onReposChanged`, the callback list that exists so `jira/` names
 * nobody who listens.
 *
 * It is a cache because a read per request would be a GitLab request per ticket per render.
 *
 * **Failure keeps the last good answer.** A project whose list read fails keeps its MRs and its `polledAt` as they were and records the failure beside them;
 * a detail read that fails keeps that MR's last good pipeline. The Jira poller's reasoning: a list that empties on a blip makes every chip on the board
 * vanish and flash back on the next sweep, which reads as the work disappearing — while a `polledAt` that stops moving is the honest way to say "this is
 * old", and the board already renders it.
 *
 * **Identity is its own question** (spec §5.2): read at bootstrap and when the (site, token) fingerprint changes, independent of arming, so a refused token
 * shows on the Sources row even when no mapped repo is on the site. The fingerprint is a SHA-256 of the pair, held in memory — never the token, which this
 * file only ever passes straight from `gitlabEnv` to the client.
 */

/** What `sweepNow` answers; the sweep route maps it (`not-armed` → 409, `wait` → 429). */
export type GitlabSweepResult = { kind: 'done' } | { kind: 'not-armed' } | { kind: 'wait'; retryAt: number };

export interface GitlabPollerDeps {
  /**
   * Jira project key → repo paths; `JiraConfigRepository.read().repos`, read fresh per sweep so a repos save lands on the next poll. A throw (the database is
   * down, or anything else) skips that sweep with no outbound call and keeps the chain alive — see `readRepos`.
   */
  repos?: () => Record<string, string[]> | Promise<Record<string, string[]>>;
  /** A repo's `origin` URL, `null` for any failure; `runGit`'s `remote get-url`, the one git call this module makes (a read). */
  readOrigin?: (repoPath: string) => Promise<string | null>;
  env?: () => NodeJS.ProcessEnv;
  now?: () => number;
  /**
   * The sweep interval; `GitlabSyncRepository.readInterval()`, read at every use and never cached, so a write lands on the next `schedule()` without a restart.
   * A `DatabaseUnavailableError` from it is caught here and reads as `DEFAULT_GITLAB_INTERVAL`: the poller keeps its cadence while Mongo is down.
   */
  interval?: () => SyncInterval | Promise<SyncInterval>;
  /**
   * Resolves once `repos` can answer; `JiraConfigRepository.whenReady()`. The bootstrap arms the chain only after it, because the Jira settings import
   * settles AFTER bootstrap (`MigrationService` runs it un-awaited): a boot sweep that read the repos first would always skip and wait a full interval, so
   * for the first minute of every restart `GET /api/gitlab` would answer `idle` with nothing mapped and review dispatch would find no MR. Absent, the boot
   * arms at once (a suite that hands in a repos reader that is already readable).
   */
  ready?: () => Promise<void>;
}

type IdentityVerdict =
  | { kind: 'checking' }
  | { kind: 'ok'; user: { username: string; name: string } }
  | { kind: 'rejected'; httpStatus: number; reason: string | null }
  | { kind: 'unreachable'; httpStatus: number | null; reason: string };

/** The cached answer for one GitLab project. Replaced whole on a successful read of its lists; on a failure only `failed`/`cannotRead` move. */
interface ProjectCache {
  mrs: GitlabMr[];
  polledAt: string | null;
  capped: boolean;
  /** Rows the capped read fetched, for `first <N> shown`. */
  shown: number;
  failed: boolean;
  cannotRead: 403 | 404 | null;
  /**
   * Per open MR: its `updated_at` at the last SUCCESSFUL review read (spec §4.3 rule 1). Server-only — `GitlabMr` does not carry it — and advanced only by a
   * read that succeeded, so a failed read leaves the MR due again on the next sweep instead of being mistaken for "seen".
   */
  reviewSeen: Map<number, string>;
}

/** A call that got no HTTP answer, a 5xx, a refused 3xx or a 2xx whose body could not be read — what turns the state `unreachable`. */
type Unanswered = { httpStatus: number | null; reason: string };

/** What one sweep has learned so far, shared by the project loop: the first unanswered call, and whether the sweep has to stop (a 429, a refused token). */
interface SweepRun {
  site: string;
  token: string;
  now: number;
  unanswered: Unanswered | null;
  stop: boolean;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const DAY_MS = 24 * 60 * 60 * 1000;

function fingerprint(site: string, token: string): string {
  // A NUL between the two so `ab`+`c` and `a`+`bc` cannot collide; the digest is the only thing kept, so the token is never held twice.
  return createHash('sha256').update(site).update('\0').update(token).digest('hex');
}

const unansweredStatus = (status: number): boolean => status === 0 || status >= 500;

/**
 * A 200 that does not carry what its read must — an object for an MR's detail, an array for a page of discussions — turned into the failed read the client
 * already makes of a body that is not JSON: `status: 0`, the same sentence (#865). The client lets an empty body and any JSON through, because only the caller
 * knows the shape; taken as an answer here, "nothing" would replace a red pipeline, a file count or a review's open findings. Any other status is untouched.
 */
function requireData<T>(res: GitlabResponse<T>, usable: (data: unknown) => boolean): GitlabResponse<T> {
  if (res.status !== 200 || usable(res.data)) return res;
  return { status: 0, data: null, message: 'GitLab answered 200 with a body that could not be read', retryAfter: null };
}

const isObject = (data: unknown): boolean => typeof data === 'object' && data !== null && !Array.isArray(data);

@Injectable()
export class GitlabPollerService implements OnApplicationBootstrap, OnApplicationShutdown {
  /**
   * The timer, the in-flight sweep, the mid-sweep re-arm and the hard stop (`server/src/poll-chain.util.ts`, #822). A sweep that throws is logged `gitlab sweep failed:` and
   * rescheduled at the stored interval — this poller's catch since #527, now the chain's for all three pollers.
   */
  private readonly chain = new PollChain('gitlab', {
    // `parked` is consumed on entry, as the chain consumes the timer, so a sweep that finds zero projects on the site still disarms; `armed` reads true
    // meanwhile through the sweep in flight.
    sweep: async () => {
      this.parked = false;
      if (await this.sweepOnce()) await this.schedule();
    },
    recover: () => this.schedule(),
    // An `arm()` that landed mid-sweep (`noteArm`): the sweep that just ended may have read the repos before the save that armed it, so if it left no timer the
    // chain sweeps once more with the new ones. "No timer", never `!this.armed`: a sweep that parked (interval `off`) reads armed, and must still get its one
    // extra sweep.
    rearm: () => this.arm()
  });
  /**
   * Armed with no schedule: the interval is `off`, so `schedule()` made no timer. The poller still has mapped projects and answers `Sync now`; it sweeps only
   * when asked (a press, a repos save, bootstrap). Cleared on a sweep's entry (as the timer is), by `disarm()` and by an unconfigured `arm()`.
   */
  private parked = false;

  /** The 429 window's end, epoch ms. Expired where read (`retryAtNow`), never by a timer — the Jira poller's rule. */
  private retryAt: number | null = null;

  /** The identity verdict and the fingerprint of the (site, token) pair it answers. A verdict for another pair is not shown. */
  private identity: { fp: string; verdict: IdentityVerdict } | null = null;
  /** The identity read in flight, for the pair it was started with; every caller joins it rather than asking twice. */
  private identityRead: { fp: string; promise: Promise<void> } | null = null;
  /** When the last identity read STARTED — the one pace `payload()` and the sweep share for retries. */
  private identityReadAt: number | null = null;

  /** The last mapping a sweep derived, with the site it was derived for; `null` until the first sweep. */
  private mapping: (GitlabMapping & { site: string }) | null = null;
  private readonly cache = new Map<string, ProjectCache>();
  /** The last finished sweep's first unanswered call, or `null` when it had none — the precedence rule's `unreachable` from a sweep. */
  private sweepUnanswered: Unanswered | null = null;

  private readonly repos: () => Record<string, string[]> | Promise<Record<string, string[]>>;
  private readonly readOrigin: (repoPath: string) => Promise<string | null>;
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly readIntervalRaw: () => SyncInterval | Promise<SyncInterval>;
  private readonly ready: (() => Promise<void>) | null;
  /**
   * The last sweep skipped because the repos could not be read. Read once, when the store becomes ready: a sweep that ran in the boot window (a `Sync now`
   * pressed before the import settled) skipped and left a full-interval timer, which `arm()` would honour — so that timer is dropped and the first real sweep
   * runs at once. A sweep that DID read the repos clears it, so a store ready from the start is never swept twice.
   */
  private reposSkipped = false;

  constructor(
    private readonly client: GitlabClient,
    live: Pick<JiraLiveService, 'onReposChanged'>,
    deps: GitlabPollerDeps = {}
  ) {
    this.repos = deps.repos ?? (() => ({}));
    this.readOrigin = deps.readOrigin ?? ((repoPath) => runGit(['-C', repoPath, 'remote', 'get-url', 'origin']));
    this.env = deps.env ?? (() => process.env);
    this.now = deps.now ?? Date.now;
    this.readIntervalRaw = deps.interval ?? (() => DEFAULT_GITLAB_INTERVAL);
    this.ready = deps.ready ?? null;
    // A repo mapped after boot arms the poller without a restart (spec §6.3). `arm()` never throws and never awaits, so the save that emits this is never
    // held up by GitLab.
    live.onReposChanged(() => this.arm());
  }

  /**
   * A tick is coming OR one is running. Unlike the tracker's `timer !== null`, a sweep in flight counts: a sweep clears its own timer on entry and makes
   * the next one only at its end, so a timer-only answer would read `false` for the whole of every sweep — and every delivery surface that gates on
   * `armed` would blink out each time GitLab is asked. And `parked` counts too (#527): under an `off` interval there is never a timer between sweeps, yet the
   * poller has mapped projects and answers `Sync now` — a timer-or-sweep answer would make every delivery surface vanish the moment someone picks `off`.
   */
  get armed(): boolean {
    return this.chain.armed || this.chain.running !== null || this.parked;
  }

  onApplicationBootstrap(): void {
    const env = gitlabEnv(this.env());
    // Identity is independent of arming (spec §5.2): a refused token must show even when no mapped repo is on the site and the poller never arms.
    if (env.configured) void this.ensureIdentity(env.site, env.token, this.now(), false);
    if (this.ready === null) this.arm();
    else void this.armWhenReady(this.ready);
  }

  /**
   * The boot's arm, deferred until the repos store has settled (`deps.ready`) — `agents/jira-live.service.ts`'s pattern for the same race. Not awaited by
   * the boot, which must not wait on a database that may be down. Until then the poller is unarmed, which is the truth: with the repos unreadable it has
   * nothing mapped to poll, and a store that never settles (a refused import) leaves it unarmed rather than armed and sweeping nothing every minute.
   */
  private async armWhenReady(ready: () => Promise<void>): Promise<void> {
    // `whenReady` never rejects once the store is registered; if it ever does, arm anyway — a sweep that cannot read the repos skips on its own.
    await ready().catch(() => undefined);
    // A sweep a `Sync now` started in the boot window may still be running; let it end first, so the check below sees what it left.
    if (this.chain.running !== null) await this.chain.running;
    if (this.reposSkipped) this.chain.disarm();
    this.arm();
  }

  onApplicationShutdown(): void {
    this.chain.stop();
    this.parked = false;
  }

  /**
   * Start the chain, or confirm it is already running. A signal, not a command: the bootstrap hook, a repos save and the sweep route all call it, and
   * whether there is anything to poll is the sweep's to find out (it re-derives the mapping and disarms on zero projects).
   */
  arm(): void {
    if (this.chain.stopped) return;
    if (!gitlabEnv(this.env()).configured) {
      this.chain.disarm();
      this.parked = false;
      return;
    }
    if (this.chain.running !== null) {
      this.chain.noteArm();
      return;
    }
    if (this.chain.armed) return;
    // No timer: unarmed, or parked under `off`. Either way sweep once now — a mapping change must not wait for someone to press `Sync now` — and the
    // sweep's own `schedule()` parks it again if the interval is still `off`.
    void this.tick();
  }

  disarm(): void {
    this.chain.disarm();
    this.parked = false;
  }

  /**
   * The interval was just written (`POST /api/gitlab/sync`): make it count from now. Stopped or not armed → nothing (the next `arm()` reads the store). A sweep
   * in flight → nothing (its end calls `schedule()`, which reads the store fresh). Otherwise — a pending timer, or parked — drop the old schedule and make a
   * new one: `5m` → `15s` sweeps 15 s later rather than up to five minutes later, `1m` → `off` cancels the pending sweep, `off` → `1m` sweeps a minute
   * later. Never an immediate sweep: that is `Sync now`.
   */
  async reschedule(): Promise<void> {
    if (this.chain.stopped || !this.armed || this.chain.running !== null) return;
    // Read BEFORE touching the timer: `armed` is `timer || inFlight || parked`, so clearing first and awaiting after would blink it false for a request or two.
    const interval = await this.interval();
    if (this.chain.stopped || !this.armed || this.chain.running !== null) return;
    this.chain.disarm();
    this.parked = false;
    this.scheduleWith(interval);
  }

  /** The stored interval, or the default while Mongo is down or the store's import has not settled — the poller keeps its cadence through an outage. */
  private async interval(): Promise<SyncInterval> {
    try {
      return await this.readIntervalRaw();
    } catch (e) {
      // ANY failure reads as the default (R11): a throw here would escape `schedule()` and end the chain. Only a non-DB one is news worth a line.
      this.logOnce('interval', e);
      return DEFAULT_GITLAB_INTERVAL;
    }
  }

  /** The repos mapping, or `null` when it cannot be read — the sweep then skips, asking GitLab nothing. Never throws. */
  private async readRepos(): Promise<Record<string, string[]> | null> {
    try {
      return await this.repos();
    } catch (e) {
      this.logOnce('repos', e);
      return null;
    }
  }

  /** Last non-DB failure message per read, so a persistent fault logs once rather than every minute. A down database is expected and silent. */
  private readonly lastFailure = new Map<string, string>();

  private logOnce(what: string, e: unknown): void {
    if (e instanceof DatabaseUnavailableError) return;
    const message = (e as Error)?.message ?? String(e);
    if (this.lastFailure.get(what) === message) return;
    this.lastFailure.set(what, message);
    console.warn(`gitlab ${what} read failed: ${message}`);
  }

  /** One sweep — the running one when there is one, so an older sweep can never write the cache after a newer one (spec §6.3). */
  tick(): Promise<void> {
    return this.chain.tick();
  }

  /**
   * Read again. In order: inside a 429 window → `wait` with the stored end, no call; a sweep in flight (the immediate one `arm()` starts included) → join
   * it, bounded, then `not-armed` if it left the poller unarmed (nothing to poll) else `done`; not armed → `not-armed`; else (a pending timer, or parked
   * under `off`) start a sweep and wait for it, bounded by `GITLAB_SWEEP_WAIT_MS` — past the bound it answers `done` anyway and the sweep finishes behind
   * it, the Jira save-sweep's precedent.
   */
  async sweepNow(): Promise<GitlabSweepResult> {
    const retryAt = this.retryAtNow(this.now());
    if (retryAt !== null) return { kind: 'wait', retryAt };
    if (this.chain.running !== null) {
      const finished = await this.bounded(this.chain.running);
      // `armed`, not `timer === null`: a re-arm sweep an `arm()` that landed mid-sweep starts in the finally is in flight with no timer yet.
      if (finished && !this.armed) return { kind: 'not-armed' };
      return { kind: 'done' };
    }
    if (this.chain.stopped || !this.armed) return { kind: 'not-armed' };
    await this.bounded(this.tick());
    return { kind: 'done' };
  }

  /**
   * `GET /api/gitlab`: one Mongo read (the interval, which falls back to the default rather than failing), then memory and env — no awaited call to GitLab.
   * A changed or retry-due identity is asked for here, un-awaited.
   */
  async payload(): Promise<GitlabPayload> {
    // Read first, so the rest of the answer is one synchronous snapshot of memory: nothing it reads can move across an await.
    const interval = await this.interval();
    const now = this.now();
    const env = gitlabEnv(this.env());
    if (!env.configured) {
      return {
        status: {
          state: 'unconfigured',
          site: null,
          malformedSite: env.malformedSite,
          user: null,
          httpStatus: null,
          reason: env.detail,
          armed: this.armed,
          retryAt: null,
          mappedRepos: 0,
          foundHosts: [],
          problems: [],
          interval
        },
        jiraProjects: {},
        mrs: []
      };
    }
    void this.ensureIdentity(env.site, env.token, now, false);

    // Only a mapping derived for THIS site is shown; one derived for another (before a restart that changed it) describes nothing here.
    const mapping = this.mapping !== null && this.mapping.site === env.site ? this.mapping : null;
    const projects = mapping?.projects ?? [];
    const verdict = this.identity !== null && this.identity.fp === fingerprint(env.site, env.token) ? this.identity.verdict : { kind: 'checking' as const };

    const jiraProjects: Record<string, GitlabProjectView[]> = {};
    const mrs: GitlabMr[] = [];
    const cannotRead: GitlabRepoProblem[] = [];
    const capped: GitlabRepoProblem[] = [];
    for (const p of projects) {
      const c = this.cache.get(p.path);
      // A refused token stops the sweep before any project is asked (`sweepOnce`), so a project never read would stay `failed: false` and every ticket
      // under it would read "not read yet" for as long as the token is wrong. Spec §7.2 counts `rejected` from the start as a failed read: say so, so the
      // ticket points at Settings › General › Sources. A project read before keeps its own flag — its last good answer still stands (§6.3).
      const polledAt = c?.polledAt ?? null;
      const failed = (c?.failed ?? false) || (verdict.kind === 'rejected' && polledAt === null);
      const view: GitlabProjectView = { path: p.path, repo: p.repo, polledAt, capped: c?.capped ?? false, failed, repos: [] };
      // `repos` per Jira key: a checkout mapped under `OPS` is no candidate for a `PAY` ticket, so one shared view copy would be wrong (spec §5.2).
      for (const key of p.jiraKeys) (jiraProjects[key] ??= []).push({ ...view, repos: [...(p.repos[key] ?? [])] });
      if (c === undefined) continue;
      mrs.push(...c.mrs.map((m) => ({ ...m, keys: [...m.keys], review: m.review === null ? null : { ...m.review, bySeverity: { ...m.review.bySeverity } } })));
      if (c.failed && c.cannotRead !== null) cannotRead.push({ kind: 'cannot-read', path: p.path, status: c.cannotRead });
      if (c.capped) capped.push({ kind: 'capped', path: p.path, shown: c.shown });
    }
    const origins: GitlabRepoProblem[] = (mapping?.originFailures ?? []).map((repo) => ({ kind: 'origin', repo }));

    const { state, httpStatus, reason } = this.stateOf(verdict, projects.length);
    const retryAt = this.retryAtNow(now);
    return {
      status: {
        state,
        site: env.site,
        malformedSite: false,
        user: verdict.kind === 'ok' ? { ...verdict.user } : null,
        httpStatus,
        reason,
        armed: this.armed,
        retryAt: retryAt === null ? null : iso(retryAt),
        mappedRepos: projects.length,
        foundHosts: [...(mapping?.foundHosts ?? [])],
        problems: [...cannotRead, ...origins, ...capped],
        interval
      },
      jiraProjects,
      mrs
    };
  }

  /**
   * The cached MR of `project` (the GitLab path, exact — `GRP/proj` is not `grp/proj`) and `iid`, or `null`. Review dispatch's read (spec §6): the cache
   * only, no request, so it sees what the board saw. A copy, so a caller cannot move the cache.
   */
  findMr(project: string, iid: number): GitlabMr | null {
    const mr = this.cache.get(project)?.mrs.find((m) => m.iid === iid);
    if (mr === undefined) return null;
    return { ...mr, keys: [...mr.keys], review: mr.review === null ? null : { ...mr.review, bySeverity: { ...mr.review.bySeverity } } };
  }

  /** The Jira settings paths under `jiraProject` whose origin is `gitlabProject` — the same list the project view carries; `[]` for any unknown pair. */
  reposFor(jiraProject: string, gitlabProject: string): string[] {
    const env = gitlabEnv(this.env());
    if (!env.configured || this.mapping === null || this.mapping.site !== env.site) return [];
    const target = this.mapping.projects.find((p) => p.path === gitlabProject);
    return [...(target?.repos[jiraProject] ?? [])];
  }

  /**
   * State precedence, the one place it is decided (configured is already established): the identity verdict while it is not a working token; then
   * `unreachable` while the last finished sweep had a call with no HTTP answer, a 5xx, a refused 3xx or an unreadable 2xx; then `idle` with nothing on the
   * site, else `connected`. A 403/404 on one project is that project's line, not the state — one unreadable project does not make the source down.
   */
  private stateOf(verdict: IdentityVerdict, projects: number): { state: GitlabState; httpStatus: number | null; reason: string | null } {
    if (verdict.kind === 'checking') return { state: 'checking', httpStatus: null, reason: null };
    if (verdict.kind === 'rejected') return { state: 'rejected', httpStatus: verdict.httpStatus, reason: verdict.reason };
    if (verdict.kind === 'unreachable') return { state: 'unreachable', httpStatus: verdict.httpStatus, reason: verdict.reason };
    if (this.sweepUnanswered !== null) return { state: 'unreachable', ...this.sweepUnanswered };
    return { state: projects === 0 ? 'idle' : 'connected', httpStatus: null, reason: null };
  }

  // ---- identity -------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Ask for the identity when it needs asking, and hand back the read to wait on (or `null` when nothing is asked). A changed fingerprint asks at once and
   * reads `checking` until it lands. An unanswered or `unreachable` verdict is re-asked at most once per `GITLAB_IDENTITY_RETRY_MS`, measured from the last
   * read's start, whoever asks; `force` (a 401 on some other call — a token revoked after a good read) skips the pace. A `rejected` verdict is otherwise
   * final for its pair: the server cannot tell a fixed scope from an unfixed one without asking, and spec §5.2 asks only on a pair change or a 401. A read
   * already in flight for this pair is joined, never doubled.
   */
  private ensureIdentity(site: string, token: string, now: number, force: boolean): Promise<void> | null {
    const fp = fingerprint(site, token);
    if (this.identity === null || this.identity.fp !== fp) {
      this.identity = { fp, verdict: { kind: 'checking' } };
      return this.startIdentityRead(site, token, fp, now);
    }
    if (this.identityRead !== null && this.identityRead.fp === fp) return this.identityRead.promise;
    if (force) return this.startIdentityRead(site, token, fp, now);
    const kind = this.identity.verdict.kind;
    if (kind !== 'checking' && kind !== 'unreachable') return null;
    if (this.identityReadAt !== null && now - this.identityReadAt < GITLAB_IDENTITY_RETRY_MS) return null;
    return this.startIdentityRead(site, token, fp, now);
  }

  private startIdentityRead(site: string, token: string, fp: string, now: number): Promise<void> {
    this.identityReadAt = now;
    const promise: Promise<void> = this.client
      .currentUser(site, token)
      .then((res) => {
        // A read for a pair that has since changed answers nothing about the current one.
        if (this.identity === null || this.identity.fp !== fp) return;
        const verdict = this.identityVerdict(res);
        if (verdict !== null) this.identity = { fp, verdict };
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.identityRead?.promise === promise) this.identityRead = null;
      });
    this.identityRead = { fp, promise };
    return promise;
  }

  /** `null` leaves the verdict as it was: a 429 opens the window and says nothing about the token. */
  private identityVerdict(res: GitlabResponse<{ username: string; name: string }>): IdentityVerdict | null {
    if (res.status === 200) {
      const d = res.data as { username?: unknown; name?: unknown } | null;
      if (d !== null && typeof d.username === 'string' && d.username !== '') {
        return { kind: 'ok', user: { username: d.username, name: typeof d.name === 'string' ? d.name : d.username } };
      }
      return { kind: 'unreachable', httpStatus: 200, reason: 'unexpected answer from /user' };
    }
    if (res.status === 401 || res.status === 403) return { kind: 'rejected', httpStatus: res.status, reason: res.message };
    if (res.status === 429) {
      this.openWindow(res);
      return null;
    }
    // Status 0 (no answer, a deadline, a refused 3xx, a 2xx that is not JSON), a 5xx — and any other code `/user` has no business answering, which is not a
    // working token either.
    return { kind: 'unreachable', httpStatus: res.status === 0 ? null : res.status, reason: res.message ?? `HTTP ${res.status}` };
  }

  // ---- 429 window -----------------------------------------------------------------------------------------------------------------------------------

  private openWindow(res: GitlabResponse<unknown>): void {
    const now = this.now();
    // A window already in force keeps its end: a second 429 inside it is the same limit, and moving the end would let a burst push it out forever.
    if (this.retryAtNow(now) !== null) return;
    this.retryAt = now + (res.retryAfter !== null ? res.retryAfter * 1000 : GITLAB_RATE_LIMIT_DEFAULT_MS);
  }

  /** The window's end while it is ahead, else `null` — and an expired one is dropped here, where it is read. */
  private retryAtNow(now: number): number | null {
    if (this.retryAt === null) return null;
    if (now < this.retryAt) return this.retryAt;
    this.retryAt = null;
    return null;
  }

  // ---- the sweep ------------------------------------------------------------------------------------------------------------------------------------

  /** One sweep's work; answers whether a successor should be scheduled. */
  private async sweepOnce(): Promise<boolean> {
    const env = gitlabEnv(this.env());
    if (this.chain.stopped || !env.configured) return false;
    const { site, token } = env;
    const startedAt = this.now();

    // The repos are read BEFORE the identity call: a sweep that cannot read them skips with no outbound call at all, and keeps its chain (the successor
    // reschedules at the GitLab interval, `1m` while the database is down).
    const repos = await this.readRepos();
    this.reposSkipped = repos === null;
    if (repos === null) return true;
    // The identity (when due) and the mapping are independent: asked together. The sweep waits for the identity so the state it leaves is decided.
    const identity = this.ensureIdentity(site, token, startedAt, false);
    const mapping = await resolveGitlabProjects(repos, site, this.readOrigin);
    if (identity !== null) await identity;
    this.mapping = { ...mapping, site };
    const mapped = new Set(mapping.projects.map((p) => p.path));
    for (const path of [...this.cache.keys()]) if (!mapped.has(path)) this.cache.delete(path);

    // Nothing on the site: disarm (no successor). The state reads `idle` once the identity is good; a sweep that asked nothing has nothing unanswered.
    if (mapping.projects.length === 0) {
      this.sweepUnanswered = null;
      return false;
    }
    // A refused token gets nothing more asked with it; the chain stays up so a re-derived mapping still lands, and a pair change re-reads the identity.
    if (this.identity?.verdict.kind === 'rejected') return true;
    // Inside a 429 window nothing is asked; the successor (scheduled past the window's end) waits it out.
    if (this.retryAtNow(startedAt) !== null) return true;

    const run: SweepRun = { site, token, now: startedAt, unanswered: null, stop: false };
    for (const target of mapping.projects) {
      await this.sweepProject(run, target);
      if (run.stop) break;
    }
    // A sweep cut short keeps the previous verdict unless it saw an unanswered call itself; one that ran to the end replaces it either way.
    if (run.unanswered !== null || !run.stop) this.sweepUnanswered = run.unanswered;
    return true;
  }

  /**
   * One project: the MR lists within the page budget, then one detail read per kept OPEN MR for its head pipeline. The lists decide the project's verdict;
   * a detail failure only ever costs that MR its fresh pipeline.
   */
  private async sweepProject(run: SweepRun, target: GitlabProjectTarget): Promise<void> {
    const prev = this.cache.get(target.path);
    const rows: RawMr[] = [];
    let pages = 0;
    let capped = false;
    const updatedAfter = iso(run.now - GITLAB_FINISHED_DAYS * DAY_MS);

    // Opened first, then merged and closed, each newest-updated first (the client asks `order_by=updated_at&sort=desc`): the budget cuts the oldest
    // finished MRs, never an open one while finished ones are kept (spec §6.3).
    for (const state of ['opened', 'merged', 'closed'] as const) {
      let page = 1;
      for (;;) {
        if (pages >= GITLAB_PAGES_PER_PROJECT) {
          // The budget is spent and the last page was full: there is more than was read.
          capped = true;
          break;
        }
        const res = await this.client.listMergeRequests(run.site, run.token, target.path, {
          state,
          page,
          ...(state === 'opened' ? {} : { updatedAfter })
        });
        pages++;
        if (res.status !== 200) {
          await this.listFailed(run, target.path, prev, res);
          return;
        }
        // Unlike the detail and discussions reads, not held to `requireData`: a 2xx that is no array reads as no MRs and replaces the cached ones.
        const list = Array.isArray(res.data) ? res.data : [];
        rows.push(...list);
        if (list.length < GITLAB_PER_PAGE) break;
        page++;
      }
      if (capped) break;
    }

    // Fold and key. A row read twice (an MR updated between two page reads moves up the order) keeps its first, fresher read.
    const byIid = new Map<number, GitlabMr>();
    for (const raw of rows) {
      if (byIid.has(raw.iid)) continue;
      const state = foldMrState(raw.state);
      if (state === null) continue;
      const keys = mrKeys(raw.source_branch, raw.title, target.jiraKeys);
      // An MR that names no ticket of this project's keys has nowhere to be drawn.
      if (keys.length === 0) continue;
      byIid.set(raw.iid, {
        project: target.path,
        iid: raw.iid,
        title: raw.title,
        webUrl: raw.web_url,
        state,
        draft: raw.draft === true,
        sourceBranch: raw.source_branch,
        targetBranch: raw.target_branch,
        createdAt: raw.created_at,
        updatedAt: raw.updated_at,
        mergedAt: raw.merged_at ?? null,
        headSha: typeof raw.sha === 'string' ? raw.sha : null,
        // Finished MRs are not read for a pipeline (spec §6.3 bounds the requests by open MRs), so they carry `null`, never a guessed `none`.
        pipeline: null,
        review: null,
        // Read from the detail read of an open MR only, like the pipeline.
        changes: null,
        keys
      });
    }

    const lastGood = (iid: number): GitlabPipeline => prev?.mrs.find((m) => m.iid === iid)?.pipeline ?? 'none';
    const lastReview = (iid: number): GitlabReview | null => prev?.mrs.find((m) => m.iid === iid)?.review ?? null;
    const lastChanges = (iid: number): GitlabMr['changes'] => prev?.mrs.find((m) => m.iid === iid)?.changes ?? null;
    const reviewSeen = new Map<number, string>();
    const bot = gitlabReviewBot(this.env());
    for (const mr of byIid.values()) {
      if (mr.state !== 'opened') continue;
      const seen = prev?.reviewSeen.get(mr.iid);
      if (seen !== undefined) reviewSeen.set(mr.iid, seen);
      if (run.stop) {
        // Unread this sweep, not failed: a stop says nothing about this MR, so its last good facts stand exactly as they were.
        mr.pipeline = lastGood(mr.iid);
        mr.review = lastReview(mr.iid);
        mr.changes = lastChanges(mr.iid);
        continue;
      }
      const res = requireData(await this.client.mergeRequest(run.site, run.token, target.path, mr.iid), isObject);
      if (res.status === 200) {
        mr.pipeline = foldPipeline(res.data?.head_pipeline?.status);
        // An MR whose count is unusable reads `null` (not read), not the last good: it is GitLab's answer for this read, and a stale count could gate a review.
        // A 200 that carries no MR at all is no answer, and took the branch below (`requireData`).
        mr.changes = res.data ? parseMrChanges(res.data) : null;
      } else {
        mr.pipeline = lastGood(mr.iid);
        mr.changes = lastChanges(mr.iid);
        if (res.status === 429) {
          this.openWindow(res);
          run.stop = true;
        } else if (res.status === 401) {
          if (await this.reReadIdentity(run)) run.stop = true;
        } else if (unansweredStatus(res.status)) {
          run.unanswered ??= { httpStatus: res.status === 0 ? null : res.status, reason: res.message ?? `HTTP ${res.status}` };
        }
        // A detail 403/404 (or any other code) is that MR's problem alone: last good pipeline, no project verdict, no state.
      }
      // The review read goes after the detail read, under the same stop guard (spec §4.3).
      const previous = lastReview(mr.iid);
      if (run.stop) {
        mr.review = previous;
        continue;
      }
      if (!this.reviewDue(previous, seen, mr.updatedAt, run.now)) {
        mr.review = previous;
        continue;
      }
      const read = await this.readReview(run, target.path, mr.iid, bot);
      if (read.ok) {
        mr.review = read.review;
        reviewSeen.set(mr.iid, mr.updatedAt);
      } else {
        // The last good facts, flagged: `readAt` stays the last success's, so the board can say how old they are.
        mr.review = previous === null ? null : { ...previous, bySeverity: { ...previous.bySeverity }, failed: true };
      }
    }

    // The lists were read: they are the answer, even when a stop above left some pipelines at their last good value.
    this.cache.set(target.path, {
      mrs: [...byIid.values()],
      polledAt: iso(run.now),
      capped,
      shown: capped ? rows.length : 0,
      failed: false,
      cannotRead: null,
      reviewSeen
    });
  }

  /**
   * Spec §4.3: a review is read when (3) it never was, (1) the MR's `updated_at` is not the one at the last SUCCESSFUL read, or (2) its state is `reviewing`
   * or `open` and its facts are over `REVIEW_REREAD_MS` old — GitLab may not bump `updated_at` when a thread is resolved or the bot edits its note, so a
   * round in flight or a list of findings is re-asked on a clock instead. (4) A previous read that FAILED is always due: the facts it kept are stale by
   * definition, and `reviewState` may have since moved off `reviewing`/`open` (a trigger that crossed the stuck line), which would otherwise park the flagged
   * facts until the MR next changed.
   */
  private reviewDue(previous: GitlabReview | null, seenUpdatedAt: string | undefined, updatedAt: string, now: number): boolean {
    if (previous === null || seenUpdatedAt === undefined) return true;
    if (seenUpdatedAt !== updatedAt) return true;
    if (previous.failed) return true;
    const state = reviewState(previous, now);
    if (state !== 'reviewing' && state !== 'open') return false;
    const readAt = Date.parse(previous.readAt);
    return Number.isNaN(readAt) || now - readAt > REVIEW_REREAD_MS;
  }

  /**
   * Up to `GITLAB_REVIEW_PAGES` pages of discussions, then one fold. Every page must answer 200 with an array (`requireData`) or the whole read fails
   * — a fold is never built from a partial set (two pages of three could read `clean` about an MR that is not, the one answer that makes a person stop
   * looking), and only a real `[]` says there are no discussions. A page shorter than `GITLAB_PER_PAGE` ends it; a third
   * page that is still full means there may be more unread (`capped`), and the fold is told so.
   * Failure handling mirrors the detail read: 429 opens the window and stops the sweep, 401 re-reads the identity, an unanswered status is recorded once.
   */
  private async readReview(run: SweepRun, project: string, iid: number, bot: string): Promise<{ ok: true; review: GitlabReview } | { ok: false }> {
    const all: RawDiscussion[] = [];
    let capped = false;
    for (let page = 1; page <= GITLAB_REVIEW_PAGES; page++) {
      const res = requireData(await this.client.mergeRequestDiscussions(run.site, run.token, project, iid, page), Array.isArray);
      if (res.status !== 200) {
        if (res.status === 429) {
          this.openWindow(res);
          run.stop = true;
        } else if (res.status === 401) {
          if (await this.reReadIdentity(run)) run.stop = true;
        } else if (unansweredStatus(res.status)) {
          run.unanswered ??= { httpStatus: res.status === 0 ? null : res.status, reason: res.message ?? `HTTP ${res.status}` };
        }
        return { ok: false };
      }
      const list = res.data ?? [];
      all.push(...list);
      if (list.length < GITLAB_PER_PAGE) break;
      if (page === GITLAB_REVIEW_PAGES) capped = true;
    }
    return { ok: true, review: foldReview(all, bot, capped, iso(run.now)) };
  }

  /** A list read that did not answer 200: the project keeps its MRs and `polledAt`, and the code decides what else happens. */
  private async listFailed(run: SweepRun, path: string, prev: ProjectCache | undefined, res: GitlabResponse<unknown>): Promise<void> {
    if (res.status === 429) {
      // The limit is GitLab's, not the project's: no verdict on it, and the sweep stops.
      this.openWindow(res);
      run.stop = true;
      return;
    }
    const kept: ProjectCache = prev ?? { mrs: [], polledAt: null, capped: false, shown: 0, failed: false, cannotRead: null, reviewSeen: new Map() };
    if (res.status === 401) {
      // A token revoked after a good identity read: ask again now, so the row turns `rejected` within this sweep rather than at a restart.
      if (await this.reReadIdentity(run)) {
        run.stop = true;
        return;
      }
    }
    if (unansweredStatus(res.status)) run.unanswered ??= { httpStatus: res.status === 0 ? null : res.status, reason: res.message ?? `HTTP ${res.status}` };
    const cannotRead = res.status === 403 || res.status === 404 ? res.status : null;
    this.cache.set(path, { ...kept, failed: true, cannotRead });
  }

  /** Re-read the identity at once (a 401 somewhere); answers whether the token is now refused, which stops the sweep. */
  private async reReadIdentity(run: SweepRun): Promise<boolean> {
    const read = this.ensureIdentity(run.site, run.token, this.now(), true);
    if (read !== null) await read;
    return this.identity?.verdict.kind === 'rejected';
  }

  // ---- timers -----------------------------------------------------------------------------------------------------------------------------------------

  private async schedule(): Promise<void> {
    if (this.chain.stopped || this.chain.armed) return;
    // Read fresh every time: the setting has one writer and no notification but `reschedule()`, so the store is the truth.
    this.scheduleWith(await this.interval());
  }

  /** The synchronous half of `schedule()`: re-checks what the read's await may have changed, then arms (or parks) for `interval`. */
  private scheduleWith(interval: SyncInterval): void {
    if (this.chain.stopped || this.chain.armed) return;
    const ms = SYNC_INTERVALS[interval];
    if (ms === null) {
      this.parked = true;
      return;
    }
    // Inside a 429 window the next sweep waits the window out rather than finding it open and asking nothing — whatever the interval (#527, decision 5).
    const now = this.now();
    const retryAt = this.retryAtNow(now);
    const delay = retryAt === null ? ms : Math.max(ms, retryAt - now);
    this.chain.arm(delay);
  }

  /** Wait for `p`, at most `GITLAB_SWEEP_WAIT_MS`; answers whether it finished in time. `boundedWait` (`outbound.util.ts`), shared with Jira and GitHub. */
  private bounded(p: Promise<void>): Promise<boolean> {
    return boundedWait(p, GITLAB_SWEEP_WAIT_MS);
  }
}
