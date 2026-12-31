import { HttpException, Injectable } from '@nestjs/common';

import { GithubClient, isRepo, type GithubCombinedStatus, type GithubResponse, type GithubRunJobs, type GithubWorkflowRuns } from './github.client';
import { TrackerPollerService, WRITER_RETRY_MS, failureVerdict, heldOff, type Access, type FailureVerdict } from './poller.service';
import { actionsChecks, newestRuns, readPull, readPullList, setAutoMerge, type PullOne } from './pulls.query';
import { githubToken } from './token.util';
import { TRACKER_SOURCE_KINDS, resolveSource } from '../items/sources/resolve.util';
import { RegistryService, registryProjectsOr503 } from '../registry/registry.service';
import {
  MERGE_METHODS,
  PR_UPDATING_MS,
  type MergeMethod,
  type PrAutoMergeRequest,
  type PrMergeRequest,
  type PrRepoView,
  type PrUpdateBranchRequest,
  type PrWriteOutcome,
  type PrWriteResult,
  type PullRequestRow,
  type PullRequestsPayload
} from '../../../shared/types';

/**
 * The PRs page's cache (spec 2026-10-29-source-sections-design.md, "PR list freshness"): per repo, in memory, lost on restart, filled ON DEMAND.
 *
 * ## Why on demand, and why no timer
 *
 * The issue poller sweeps on a clock because the board, the claim protocol and every run read its cache whether or not anybody is looking. Nothing reads pull
 * requests except the client shell's one reader (`PullRequestsProvider`, armed only while a GitHub project is registered; spec §4.9a — the rail counts open PRs
 * on every page) and a Lookout hub polling the `prs` tile (`hub/hub-widgets.ts`, only while a Lookout client is open), so a sweep would spend GraphQL budget on
 * a list nobody is drawing and break "the poller is armed only while something is connected" in spirit — a tab closed an hour ago would still be polling. So
 * this service has NO `setTimeout`, no interval and no sweep: a read happens only inside `list()` (a `GET /api/prs` or a hub `prs` poll), inside a write's
 * re-read (task 4), inside `readOne` (the resolve route's one-PR read, spliced like a re-read), or inside `refreshNow` (a `POST /api/github/sweep` — a person's
 * press, or the PRs page's sync after its own merge). The shell reader's 60 s poll and the hub tile's are the only cadences, the TTL makes them one read per
 * repo, and each stops when its client closes (the shell's also when no GitHub project is registered).
 *
 * ## Why a cache at all
 *
 * The TTL is what makes two tabs, or a tab and a write's re-read, cost one query per minute per repo instead of one each. An entry younger than `PR_TTL_MS`
 * is served as it is; an older one is re-read. A concurrent second `list()` for a repo already being read awaits the SAME promise rather than sending a
 * second query — the fresh-check alone cannot do that, because nothing is fresh until the first answer lands.
 *
 * ## Its age is rendered, and a failure keeps the last answer
 *
 * This is one of the five caches whose age is a rendered value (CLAUDE.md names them):
 * `polledAt` rides on every repo's view and the page draws it. It moves on a SUCCESSFUL read only. A failure keeps the previous rows and their `polledAt`,
 * and sets `access`/`detail` from `failureVerdict` — the poller's one failure rule, applied unchanged, so a GraphQL rate limit reads exactly as a REST one
 * does on the board. A page that blanked its list on a 502 would trade a stale-but-labelled answer for no answer, which is never the better one.
 *
 * A failed read still counts against the TTL (ruling R6): freshness is judged from the later of `polledAt` and `attemptedAt`, the time of the last read
 * of either outcome. Without it a repo answering 502 would be re-queried on every `GET` — two tabs, two queries a minute each — which is exactly the cost the
 * TTL exists to cap; a failing repo is retried once a minute like a healthy one.
 *
 * Two things make an entry due BEFORE its TTL. A sweep that names its repo makes it due at once, unless a read has started since the press (`refreshNow`'s
 * `pressedAt`, #505). And an accepted update-branch adds a time to `dueAt`, `PR_UPDATING_MS` after the write. GitHub merges the base in
 * asynchronously, the write's own re-read usually still shows the old head, and the page's row says `updating…` for exactly that long and then re-reads
 * once (`shared/types.ts`, the one home of the number). Served from a 60 s TTL, that re-read would bring back the old head with the row's actions enabled on
 * it — and a `Merge` clicked then sends a stale SHA into a self-caused 409. `dueAt` only ever makes a read happen sooner; the in-flight join still holds,
 * so it never causes a second concurrent read. It is a list, because two PRs of one repo updated twenty seconds apart need a read each: with room for one time
 * the later was dropped, and the second PR's row kept its old head (#876).
 *
 * ## A read in flight never undoes a write
 *
 * A list read started before a write and landing after it carries GitHub's state from before the write. Stored, it would put a merged PR back on the page
 * for a whole TTL. So `splice` counts its changes (`splices`), a read notes the count when it starts, and a read that lands after a splice keeps its
 * verdict and its attempt time but not its rows — the rows the cache holds are the read's minus nothing it can prove, plus the write's re-read. Likewise a
 * successful read clears only a sleep that has run out: one a write recorded while the read was out is younger than the read's answer, not refuted by it.
 *
 * ## Rate limits
 *
 * Values, never sleeps inside a request. An hourly-limit verdict puts ONE POOL of this repo's entry to sleep until the reset — `rest` or `graphql`, the pool
 * the failed request spent (#395) — because GitHub counts the two primary budgets apart (ruling R1): a merge that exhausts REST must not put the GraphQL list
 * read to sleep, and a GraphQL limit must not refuse a REST merge. Every request checks the pool it spends: the list read, a write's re-read and auto-merge
 * check `graphql`; merge and update-branch check `rest`, and that rung also reads the issue poller's own sleep (`poller.restSleep`), since the poller spends
 * the same REST pool. Only a `graphql` sleep is the list's `access`/`detail`. A secondary verdict is shared — GitHub counts it per token, across both APIs —
 * so it also goes to `poller.noteSecondary`, and the poller's own `secondaryUntil` is read here before every request, which is the other direction of the
 * same sharing. A repo asleep is served from its entry (or an empty view) with the sleep as `detail`, and gets no request in that pool.
 *
 * ## One view per repo
 *
 * Keyed by repo, never by project: two checkouts of one repo are one list on GitHub. `syncOff` is resolved through the FIRST registered project on the repo,
 * because the poller's `syncOffBlocks` is keyed by project path and is the one home of its sentence; sync is per repo, so every checkout answers the same.
 */

/** How long a successful read is served before the next `list()` re-reads it — the page's own poll period, so a page open alone costs one query per minute
 *  per repo and a second tab costs nothing. */
export const PR_TTL_MS = 60_000;

/** How many refused rows' Actions reads `checksFromActions` keeps in flight at once, after the first row has answered alone. The list read answers only once
 *  every refused row is filled, so one at a time made the first `GET /api/prs` past the TTL wait one GitHub round trip per open PR — ~6 s at 25 PRs, and up
 *  to `GITHUB_TIMEOUT_MS` per row while REST stalled. Small on purpose: GitHub's secondary limits punish bursts of concurrent requests from one token. */
export const ACTIONS_CONCURRENCY = 4;

/** How long a refused Actions or commit-status read (a `401` or `403` that is not a limit) holds the fallback off for that repo (#876). The missing permission
 *  is the token's, so every row would meet the same refusal: at 25 PRs, two requests each and one list read a minute, that was 3,000 of the 5,000 REST requests
 *  an hour the issue poller, the merges and the claims share. `forceRefresh` ends it, so a person who has just granted the permission need not wait. */
export const ACTIONS_RETRY_MS = WRITER_RETRY_MS;

/** How long after its start one read's fallback may still start a row (#876). The list is stored and answered only once the fallback ends, and the client gives
 *  up at 60 s (`POLL_FETCH_TIMEOUT_MS`): the list read's 10 s, these 20 s, and at most 20 s more for a row started at the last moment (its two reads, then its
 *  jobs, 10 s each) end before that. A stalled REST ends sooner, at its first timed-out request; this bound is for answers that are slow but do come. */
export const ACTIONS_START_WINDOW_MS = 20_000;

/** The two primary rate-limit pools a PR request spends from — GitHub counts them apart (ruling R1). */
type PrPool = 'rest' | 'graphql';

/** One pool's sleep: the reset, and the verdict's sentence a request refused under it carries. */
interface PoolSleep {
  until: number;
  detail: string | null;
}

/** One repo's cached state. Created by the first read or the first sleep (`noteSleep`), whichever comes first. */
interface PrEntry {
  /** Epoch ms of the last SUCCESSFUL read; `null` before one. */
  polledAt: number | null;
  /** Epoch ms of the last list read of EITHER outcome; `null` before one. What the TTL is measured from, with `polledAt` (R6). */
  attemptedAt: number | null;
  /** The LIST's state — the list read's verdict, or a `graphql` sleep's — never a `rest` sleep's, which says nothing about whether the list can be read. */
  access: Access;
  detail: string | null;
  /** Per pool, the limit this cache met itself (an hourly reset or a secondary backoff), before whose end that pool gets no request; `null` when none. */
  sleeps: Record<PrPool, PoolSleep | null>;
  /** The epoch ms, in no order, at which the entry is due again although its TTL has not run out — one per accepted update-branch (`PR_UPDATING_MS`) or press;
   *  each cleared by a read that started at or after it (`answerDue`). Empty when only the TTL decides. */
  dueAt: number[];
  /** How many splices this entry has taken — a read that lands with a different count than it started with drops its rows. */
  splices: number;
  prs: PullRequestRow[];
  total: number;
  methods: MergeMethod[];
  autoMergeAllowed: boolean;
  /** GitHub's sentence for the `statusCheckRollup` this token may not read, from the last successful list read (`PullList.checksDetail`); `null` when every
   *  rollup was delivered. Beside `access`, never folded into it: the token reads the PRs fine, so the repo stays `ok` and drawn, and only its checks are
   *  `unknown`. Taken on every successful read, before the splice check — a write between the read's start and end changes rows, not what the token may
   *  see. */
  checksDetail: string | null;
}

/**
 * One refused head's last Actions answer (#709), so the next TTL's read of a head nothing has happened to costs two `304`s and no jobs request. `runs` and
 * `status` are the last successful bodies with the ETags they came with — sent back as `if-none-match`, a `304` reuses the body. `jobs` is keyed
 * `<run id>:<run_attempt>` and holds only the jobs read while that run was `completed`: a completed attempt's jobs never change, while a run still queued or
 * in progress is re-read every time so pending checks keep advancing, and a re-run is a new attempt under the same id, so it misses the key.
 */
interface ActionsMemo {
  runs: { etag: string | null; data: GithubWorkflowRuns };
  status: { etag: string | null; data: GithubCombinedStatus };
  jobs: Map<string, GithubRunJobs>;
}

/** `ActionsMemo.jobs`' key for a run, or `null` for one whose jobs may not be reused: not `completed`, or with no numeric `run_attempt` to tell a re-run by. */
function settledJobsKey(run: GithubWorkflowRuns['workflow_runs'][number]): string | null {
  if (run.status !== 'completed' || typeof run.run_attempt !== 'number') return null;
  return `${run.id}:${run.run_attempt}`;
}

/** A PR write's refusal: the HTTP status the route answers and the sentence it carries as `{ error }`. */
export interface PrWriteRefusal {
  ok: false;
  status: number;
  error: string;
}

/** What a PR write hands its route: the result with the success status (`200`, or `202` for update-branch), or the refusal. */
export type PrWriteAnswer = { ok: true; status: 200 | 202; result: PrWriteResult } | PrWriteRefusal;

/** `GithubSource.ready`'s sentence for the same fact, so the two write surfaces say it alike. */
const NO_TOKEN = 'BM_GITHUB_TOKEN is not set on this machine';

/** A 2xx with no error — GraphQL's refusals arrive as a `200` with `error` set, so the status alone is not success. */
function succeeded(res: GithubResponse<unknown>): boolean {
  return res.status >= 200 && res.status < 300 && res.error === null;
}

/** The row the cache should hold for a re-read PR: the row while it is open, `null` (a removal) once merged or closed. */
function openRow(one: PullOne): PullRequestRow | null {
  return one.state === 'OPEN' ? one.row : null;
}

function answered(status: 200 | 202, outcome: PrWriteOutcome, re: PullOne | null): PrWriteAnswer {
  return { ok: true, status, result: { ok: true, outcome, pr: re === null ? null : openRow(re), reread: re !== null } };
}

/** Newest update first — the list query's own order, restored after a splice adds or moves a row. ISO-8601 stamps from one source compare as strings. */
function byUpdatedDesc(a: PullRequestRow, b: PullRequestRow): number {
  return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;
}

@Injectable()
export class PullRequestsService {
  private readonly entries = new Map<string, PrEntry>();
  /** The read in flight per repo, so a second caller joins it instead of sending its own query. Removed when it settles. */
  private readonly reading = new Map<string, Promise<void>>();
  /** The write chain per `<repo>#<number>` (`serialise`). */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** Per repo, per refused head SHA, that head's last Actions answer (`ActionsMemo`, #709). A map of its own, never a field of `PrEntry`: the one-PR read and
   *  a write's re-read use it too, and must not create a list entry for a repo nobody listed (`view` would then report an entry with `polledAt: null`).
   *  Pruned to the list's heads on each successful list read (`pruneActions`); a repo's map goes with its last key. */
  private readonly actions = new Map<string, Map<string, ActionsMemo>>();
  /** Per repo, when GitHub last refused the fallback for a missing permission (`ACTIONS_RETRY_MS`, #876). Outside `PrEntry` for the reason `actions` is. */
  private readonly actionsRefusedAt = new Map<string, number>();

  constructor(
    private readonly registry: RegistryService,
    private readonly client: GithubClient,
    private readonly poller: TrackerPollerService
  ) {}

  /**
   * Every distinct registered GitHub repo's view, reading the ones whose entry is stale and that are not asleep. `now` is a parameter so a case can pin it;
   * the default is the real clock. No token answers `{ token: false, repos: [] }` before the registry is even read — there is nothing a request could be
   * made with, and the page says "no token" from that one bit.
   *
   * Throws 503 (`registryProjectsOr503`) for a registry that cannot be read, as `/api/trackers` does: an empty list would read as "no repos registered".
   */
  async list(now: number = Date.now()): Promise<PullRequestsPayload> {
    const token = githubToken();
    if (token === null) return { token: false, repos: [] };

    return this.build(this.registeredRepos(), now, token);
  }

  /**
   * `POST /api/prs/refresh`: the same payload `list()` builds, with the named repo — or every repo the list reads, sync-off ones included, when `repo` is
   * null — read regardless of its TTL (spec §4.7). Order: `404` for a repo the PR list does not read (decided from the registry, no GitHub call), then no token
   * answers `{ token: false, repos: [] }` as `list()` does, then the reads. An unreadable registry is `registeredRepos`'s 503, as for `GET /api/prs`.
   *
   * A repo with a read already out is JOINED and not marked due: `dueBy` would leave a due time standing that the joined read (started before it) cannot
   * answer, and the next `GET` would chain a second read — one GitHub read per repo per burst of presses is the contract. A repo with none out is made due
   * through `dueBy`, the mechanism `refreshNow`'s `pressedAt` and update-branch use, so `refresh` reads it inside its TTL and the read clears the due time. A
   * repo asleep in the GraphQL pool is not marked either: the sleep wins (`refresh` would skip it anyway, and a due time left standing would fire the moment
   * the sleep ends). Every repo not forced follows `list()`'s own TTL rule.
   *
   * The press also ends the named repos' `ACTIONS_RETRY_MS` hold-off (#876), a repo with a read out or asleep included: it is what a person presses after
   * giving the token its permission, and the next read should find out.
   */
  async forceRefresh(repo: string | null, now: number = Date.now()): Promise<PullRequestsPayload> {
    const repos = this.registeredRepos();
    if (repo !== null && !repos.has(repo)) throw new HttpException({ error: `${repo} is not a registered GitHub repository` }, 404);
    const token = githubToken();
    if (token === null) return { token: false, repos: [] };
    for (const target of repo === null ? repos.keys() : [repo]) {
      this.actionsRefusedAt.delete(target);
      if (this.reading.has(target) || this.sleepingUntil(target, now, 'graphql') !== null) continue;
      this.dueBy(target, now);
    }
    return this.build(repos, now, token);
  }

  private async build(repos: Map<string, string>, now: number, token: string): Promise<PullRequestsPayload> {
    // Every repo's read starts synchronously inside `map` (no await before `refresh` registers its promise), which is what lets a concurrent `list()`
    // find the in-flight read and join it.
    await Promise.all([...repos.keys()].map((repo) => this.refresh(repo, now, token)));
    // One read of the sync setting for the whole list (#826), and after the GitHub reads rather than beside them: a repo switched off while they ran is
    // reported off at once, and a down store's 503 still leaves those reads cached for the next GET.
    const syncOff = await this.poller.syncOffBlocks([...repos.values()]);
    return { token: true, repos: [...repos].map(([repo, path]) => this.view(repo, syncOff.get(path) ?? null, now)) };
  }

  /**
   * The GitHub sweep's second half: re-read these repos' PR lists, each once, through `refresh` — so a repo already being read is joined, not read twice, and
   * a repo asleep in the GraphQL pool is skipped. No token is nothing to do. Never rejects: a failed read is the entry's own `access`, as for `list()`.
   *
   * Without `pressedAt`, a repo is re-read only past `PR_TTL_MS`. With it, each repo whose last read STARTED before that moment is made due through `dueBy`,
   * the same mechanism an update-branch uses, so it is read inside its TTL too (#505). The route passes it only for a press that NAMES a repo — a repo row's
   * sync icon, or the PRs page's sync after its own merge — because the PRs page polls every 60 s, so a sweep right after a merge almost always met a fresh
   * entry and left the other PRs' behind / up-to-date state as it was. An unnamed `Sync now` keeps the TTL rule: forcing it would make one press cost a
   * GraphQL query per registered repo.
   *
   * Why "started before the press" and not simply "due now": two presses arriving together join one poller sweep, and the first one's PR read can land
   * before the second press gets here. Due-now would read again for the second; a read that started at or after the second press already shows everything
   * that press could ask about, so it answers it. A read still in flight has not stamped its attempt yet, so it never counts as answering — it is joined,
   * never doubled, and because it began before the due time it leaves that time standing and the next `GET /api/prs` reads once more (its rows may predate
   * the merge the press was about). `dueBy` never drops or moves another due time.
   */
  async refreshNow(repos: string[], now: number = Date.now(), opts: { pressedAt?: number } = {}): Promise<void> {
    const token = githubToken();
    if (token === null) return;
    const pressedAt = opts.pressedAt;
    if (pressedAt !== undefined) {
      for (const repo of repos) {
        const entry = this.entries.get(repo);
        const last = Math.max(entry?.polledAt ?? -Infinity, entry?.attemptedAt ?? -Infinity);
        if (last < pressedAt) this.dueBy(repo, pressedAt);
      }
    }
    await Promise.all(repos.map((repo) => this.refresh(repo, now, token).catch(() => undefined)));
  }

  /**
   * Put one re-read PR into the cached list (task 4's writes call this after the write's own single-PR read): replace the row with this number, add it
   * when absent, or — `row` null, the re-read said `MERGED` or `CLOSED` — remove it. `total` follows so `truncated` stays true to the list: a removal of a
   * held row counts down, and an add counts up only when the list was COMPLETE — on a list truncated at 100, a PR absent from the page is one GitHub's
   * `totalCount` already counted, and counting it again would overshoot. `polledAt` does NOT move, because it is the age of the list read and a splice
   * re-read one row. A repo with no successful read yet keeps no row — one row would draw as the whole list — but still counts the splice (#398): its
   * first read may be in flight, carrying the state from before this write. No entry at all means no read was ever started, since `read` creates one.
   */
  splice(repo: string, row: PullRequestRow | null, number: number): void {
    const entry = this.entries.get(repo);
    if (entry === undefined) return;
    // Counted before anything else, a no-op removal and a never-read entry included: a read in flight may still hold the row this splice found absent.
    entry.splices += 1;
    if (entry.polledAt === null) return;
    const at = entry.prs.findIndex((p) => p.number === number);
    if (row === null) {
      if (at === -1) return;
      entry.prs.splice(at, 1);
      entry.total = Math.max(0, entry.total - 1);
      return;
    }
    if (at === -1) {
      const complete = entry.total <= entry.prs.length;
      entry.prs.push(row);
      if (complete) entry.total += 1;
    } else {
      entry.prs[at] = row;
    }
    entry.prs.sort(byUpdatedDesc);
  }

  /**
   * Apply a limit verdict to a repo's entry — creating an empty, never-read entry when there is none (ruling R4: a write can meet a limit before any list
   * read did, and the sleep must not be lost to that ordering). A verdict that is not a limit is ignored here: a write's 409 or 422 is that write's answer,
   * not the repo's connection state. Sleeps `pool`, the one the failed request spent, and never shortens a sleep already set there. Only a `graphql` sleep
   * becomes the list's `access`/`detail`. A secondary verdict also sleeps the issue poller's repo — and, through its `secondaryUntil`, both pools here.
   */
  noteSleep(repo: string, verdict: FailureVerdict, pool: PrPool): void {
    if (verdict.sleepUntil === null) return;
    const entry = this.entryOf(repo);
    if (pool === 'graphql') {
      entry.access = verdict.access;
      entry.detail = verdict.detail;
    }
    const held = entry.sleeps[pool];
    if (held === null || verdict.sleepUntil > held.until) entry.sleeps[pool] = { until: verdict.sleepUntil, detail: verdict.detail };
    if (verdict.secondary) this.poller.noteSecondary(repo, verdict.sleepUntil);
  }

  /**
   * `POST /api/prs/merge`. GitHub's `200` is `merged`. A refusal re-reads the PR first: a re-read that says `MERGED` turns it into `200 already-merged` —
   * the second of two clicks, serialised behind the first by `serialise`, meets GitHub's `405` on a PR that is no longer open, and that is the answer the
   * person wanted, not an error — and any other refusal is answered after its re-read is spliced, so a `409` (head moved) leaves the cache holding the head
   * the page must now show. A successful merge splices the PR out even when its re-read fails, because GitHub's `200` already said it is merged.
   */
  merge(req: PrMergeRequest, at?: number): Promise<PrWriteAnswer> {
    return this.write(req.repo, req.number, at, 'rest', async (token, now) => {
      const res = await this.client.mergePull(req.repo, req.number, { merge_method: req.method, sha: req.headSha }, { token });
      if (succeeded(res)) {
        const re = await this.reread(req.repo, req.number, token, now);
        if (re === null) this.splice(req.repo, null, req.number);
        return answered(200, 'merged', re);
      }
      const refusal = this.refusal(req.repo, res, now, 'rest');
      if (refusal.status === 429) return refusal;
      const re = await this.reread(req.repo, req.number, token, now);
      if (re?.state === 'MERGED') return answered(200, 'already-merged', re);
      return refusal;
    });
  }

  /**
   * `POST /api/prs/auto-merge`. The PR is read FIRST — the mutations take its node id, which never leaves the server, and the read says whether anything is
   * armed — and that read is spliced, its refused checks filled as every other re-read's are (#876): spliced bare, it put `unknown` over the counts the list
   * read had found. A disarm of a PR with nothing armed is `200 noop` with no mutation sent. GitHub's refusal of the mutation (auto-merge
   * off on the repo, a PR already clean to merge) is a typed GraphQL error on a `200`, answered `409` with its text.
   */
  autoMerge(req: PrAutoMergeRequest, at?: number): Promise<PrWriteAnswer> {
    return this.write(req.repo, req.number, at, 'graphql', async (token, now) => {
      const before = await readPull(this.client, req.repo, req.number, { token });
      if (!succeeded(before) || before.data === null) return this.refusal(req.repo, before, now, 'graphql');
      const one = await this.oneWithChecks(req.repo, before.data, token, now);
      this.splice(req.repo, openRow(one), req.number);
      if (!req.enable && one.row.autoMerge === null) return answered(200, 'noop', one);

      const change = req.enable ? { enable: true as const, method: req.method ?? 'merge' } : { enable: false as const };
      const res = await setAutoMerge(this.client, one.id, change, { token });
      if (!succeeded(res)) {
        const refusal = this.refusal(req.repo, res, now, 'graphql');
        if (refusal.status !== 429) await this.reread(req.repo, req.number, token, now);
        return refusal;
      }
      return answered(200, req.enable ? 'auto-merge-enabled' : 'auto-merge-disabled', await this.reread(req.repo, req.number, token, now));
    });
  }

  /**
   * `POST /api/prs/update-branch`, GitHub's own update (the base merged into the head, never a rebase). Its `202` is `update-requested`: the update runs
   * asynchronously on GitHub, so the immediate re-read may still show the old head — the page shows `updating…` until a read shows a new one, or
   * `PR_UPDATING_MS` pass and it re-reads once. That re-read must reach GitHub, so the repo's entry is made due at the same moment (`dueAt`). A `422` (head
   * moved, a fork that does not allow edits) is a `409` with GitHub's text.
   */
  updateBranch(req: PrUpdateBranchRequest, at?: number): Promise<PrWriteAnswer> {
    return this.write(req.repo, req.number, at, 'rest', async (token, now) => {
      const res = await this.client.updatePullBranch(req.repo, req.number, req.headSha, { token });
      if (succeeded(res)) {
        const re = await this.reread(req.repo, req.number, token, now);
        this.dueBy(req.repo, now + PR_UPDATING_MS);
        return answered(202, 'update-requested', re);
      }
      const refusal = this.refusal(req.repo, res, now, 'rest');
      if (refusal.status !== 429) await this.reread(req.repo, req.number, token, now);
      return refusal;
    });
  }

  /**
   * The refusal ladder every PR write shares, in its order. Outside the chain: `404` for a repo no registered project resolves to (the registry is read per
   * call, so an unreadable one is `registryProjectsOr503`'s 503, as `GET /api/prs` answers), then `503` for no token — both facts about this machine that no
   * waiting changes. Inside `serialise('<repo>#<number>')`, re-judged when the write's turn comes rather than when it was queued: `409` sync off (the
   * poller's `syncOffBlock` sentence, its one home: these writes decide nothing from the issue cache, and are refused, as `projectFor` refuses the conflict
   * resolve, because `off` refuses every write asked of this server for the repo), `429` while `pool` — the one the write's own call spends — is asleep: this
   * cache's sleep in that pool, the poller's secondary one, and for `rest` the poller's own REST sleep (#395) — and only then `fn`, the GitHub calls. Nothing
   * before `fn` makes an outbound call. A write's re-read is GraphQL and is not judged here: it fails on its own, and the write's answer says `reread: false`.
   *
   * The clock is read when the write's turn comes, not when it was queued: a write behind another waits one GitHub round trip or more, and a `now` from
   * before that wait would judge the asleep check — and the sleep its own answer sets — against a moment already past. `at` pins it for a case.
   */
  private async write(
    repo: string,
    number: number,
    at: number | undefined,
    pool: PrPool,
    fn: (token: string, now: number) => Promise<PrWriteAnswer>
  ): Promise<PrWriteAnswer> {
    const path = this.registeredRepos().get(repo);
    if (path === undefined) return { ok: false, status: 404, error: `${repo} is not the repo of a registered GitHub project` };
    const token = githubToken();
    if (token === null) return { ok: false, status: 503, error: NO_TOKEN };
    return this.serialise(`${repo}#${number}`, async () => {
      const now = at ?? Date.now();
      const off = await this.poller.syncOffBlock(path);
      if (off !== null) return { ok: false, status: 409, error: off };
      const asleep = this.asleepDetail(repo, now, pool);
      if (asleep !== null) return { ok: false, status: 429, error: asleep };
      return fn(token, now);
    });
  }

  /**
   * The resolve route's repo → project step: the FIRST registered project on `repo` (registry order, as `registeredRepos` resolves it) — `404` with the
   * write ladder's sentence when none is, then `409` with `syncOffBlock`'s sentence, its one home, when sync is off for it. Throws `registryProjectsOr503`'s
   * 503 for a registry that cannot be read, exactly as every write does. Nothing here is outbound.
   */
  async projectFor(repo: string): Promise<{ ok: true; path: string } | { ok: false; status: 404 | 409; error: string }> {
    const path = this.registeredRepos().get(repo);
    if (path === undefined) return { ok: false, status: 404, error: `${repo} is not the repo of a registered GitHub project` };
    const off = await this.poller.syncOffBlock(path);
    if (off !== null) return { ok: false, status: 409, error: off };
    return { ok: true, path };
  }

  /**
   * One PR read fresh from GitHub, for the resolve route: `503` for no token, `429` while the `graphql` pool is asleep (no request), then `readPull`.
   * A GitHub 404 (`readPull`'s shape for GraphQL's null `pullRequest`) is `{ ok: true, pr: null }` — the route words it as not open — and removes any cached row;
   * a limit sleeps the pool through `noteSleep` and is `429` with the verdict's detail; anything else is `502`. A PR read in any other state is answered
   * as is, and `splice`d like a write's re-read (its row while open, its removal otherwise). Not serialised behind writes: it writes nothing.
   */
  async readOne(
    repo: string,
    number: number,
    at?: number
  ): Promise<{ ok: true; pr: PullOne | null } | { ok: false; status: 503 | 429 | 502; error: string }> {
    const token = githubToken();
    if (token === null) return { ok: false, status: 503, error: NO_TOKEN };
    const now = at ?? Date.now();
    const asleep = this.asleepDetail(repo, now, 'graphql');
    if (asleep !== null) return { ok: false, status: 429, error: asleep };
    const res = await readPull(this.client, repo, number, { token });
    if (res.status === 404) {
      this.splice(repo, null, number);
      return { ok: true, pr: null };
    }
    if (!succeeded(res) || res.data === null) {
      const verdict = failureVerdict(res, now);
      if (verdict !== null) {
        this.noteSleep(repo, verdict, 'graphql');
        if (verdict.sleepUntil !== null) return { ok: false, status: 429, error: verdict.detail ?? `HTTP ${res.status}` };
      }
      return { ok: false, status: 502, error: `could not read ${repo}#${number} from GitHub` };
    }
    const one = await this.oneWithChecks(repo, res.data, token, now);
    this.splice(repo, openRow(one), number);
    return { ok: true, pr: one };
  }

  /** Make `repo`'s entry due at `until`, whatever its TTL says, beside every due time already set. An entry never read is due anyway. */
  private dueBy(repo: string, until: number): void {
    const entry = this.entries.get(repo);
    if (entry === undefined) return;
    if (!entry.dueAt.includes(until)) entry.dueAt.push(until);
  }

  /** Clear the due times a read that started at `startedAt` answers: those at or before its start. */
  private answerDue(entry: PrEntry, startedAt: number): void {
    entry.dueAt = entry.dueAt.filter((due) => due > startedAt);
  }

  /**
   * A failed GitHub answer → the write's refusal. A limit (`failureVerdict`'s rule, the poller's one, unchanged) is `429` and puts `pool` — the one the
   * failed call spent — to sleep through `noteSleep` — ruling R4: the PR-cache entry, created empty when none exists, and the poller's repo too for a
   * secondary limit — so the next request from that pool makes none until it ends. A `401`/`403` that is not a limit is a token without the permission this write needs: a fine-grained token's
   * write permissions cannot be read back, so this is where a person learns it, from GitHub's own message, and the page disables no button on a guess. GitHub
   * refusing the write on its merits — REST's `405`/`409`/`422`, or a typed GraphQL error on a `200` — is `409` with GitHub's text. Anything else (a 5xx, a
   * transport failure, a 404) is `502`.
   */
  private refusal(repo: string, res: GithubResponse<unknown>, now: number, pool: PrPool): PrWriteRefusal {
    const message = res.error ?? `HTTP ${res.status}`;
    const verdict = failureVerdict(res, now);
    if (verdict !== null && verdict.sleepUntil !== null) {
      this.noteSleep(repo, verdict, pool);
      return { ok: false, status: 429, error: verdict.detail ?? message };
    }
    if (res.status === 401 || res.status === 403) return { ok: false, status: 502, error: `the token lacks permission for this — ${message}` };
    if (res.status === 405 || res.status === 409 || res.status === 422 || (res.status === 200 && res.error !== null)) {
      return { ok: false, status: 409, error: message };
    }
    return { ok: false, status: 502, error: message };
  }

  /**
   * The write's own single-PR read, spliced into the cache — the PR's row when it is open, its removal when it is merged or closed. Read, not patched from what
   * the person asked for: a merge queue, a required check or GitHub's own `mergeable` recomputation can make the PR something else. `null` when the read
   * failed, which no write turns into an error (the write has landed or been refused already; the answer says `reread: false`). A limit met here still
   * sleeps the repo's `graphql` pool, the one the read spent.
   */
  private async reread(repo: string, number: number, token: string, now: number): Promise<PullOne | null> {
    const res = await readPull(this.client, repo, number, { token });
    if (!succeeded(res) || res.data === null) {
      const verdict = failureVerdict(res, now);
      if (verdict !== null) this.noteSleep(repo, verdict, 'graphql');
      return null;
    }
    const one = await this.oneWithChecks(repo, res.data, token, now);
    this.splice(repo, openRow(one), number);
    return one;
  }

  /** `checksFromActions` for one PR's read — the resolve route's and a write's re-read — so a spliced row draws the checks the list read would have. */
  private async oneWithChecks(repo: string, one: PullOne, token: string, now: number): Promise<PullOne> {
    if (one.checksDetail === null || one.state !== 'OPEN') return one;
    const { rows } = await this.checksFromActions(repo, [one.row], token, now);
    return { ...one, row: rows[0] };
  }

  /**
   * Fill each row whose `statusCheckRollup` GitHub refused (`checks: 'unknown'`) from the head commit's workflow runs, their jobs and its combined status
   * (`actionsChecks`). The rollup is refused to EVERY fine-grained PAT on a private repo, because none can be granted `Checks`; `Actions: Read-only` and
   * `Commit statuses: Read-only` can be, and are all these reads need (lookout, 2026-12-04). They spend the REST pool, so they keep its rules: none is sent
   * while `rest` is asleep, and a limit one meets sleeps that pool through `noteSleep` and stops the rest of this read's fallback. Three more things stop it
   * (#876): a permission refusal, which also holds the repo's fallback off for `ACTIONS_RETRY_MS`, since it is the same for every row; a request that timed out,
   * since the next ones would each cost the same 10 s; and `ACTIONS_START_WINDOW_MS` since it began. A row the reads could
   * not finish keeps `unknown`. `answered` is false when any refused row's reads failed or were not sent — the token may still lack those permissions —
   * and true when each was answered, including an answer with nothing to count (the row then stays `unknown`, but there is no permission left to name).
   * The first refused row is read alone — it probes the pool, so a limit it meets costs one head's requests, never a burst — and the rest go out up to
   * `ACTIONS_CONCURRENCY` at a time, parallel within one row too, and only on a read the TTL already allowed. Whatever stops it mid-way stops every row not yet
   * sent; the reads already in flight finish, and their answers are kept. Rows keep the list's order whatever order the reads land in. Conditional per head
   * (#709, `readActions`): two requests per refused head carrying the ETags of its last answer — a head nothing has happened to answers two `304`s — plus a
   * jobs read only for each newest run that was not `completed` on the same attempt when last read.
   */
  private async checksFromActions(repo: string, rows: PullRequestRow[], token: string, now: number): Promise<{ rows: PullRequestRow[]; answered: boolean }> {
    let answered = true;
    let stopped = false;
    const out: PullRequestRow[] = rows.slice();
    const refused = rows.flatMap((row, i) => (row.checks === 'unknown' ? [i] : []));
    // The real clock, not `now`: `now` is when the whole read started, and a case may pin it.
    const startedAt = Date.now();
    const held = (): boolean =>
      this.sleepingUntil(repo, now, 'rest') !== null ||
      heldOff(this.actionsRefusedAt.get(repo), ACTIONS_RETRY_MS, now) ||
      Date.now() - startedAt >= ACTIONS_START_WINDOW_MS;
    const fill = async (i: number): Promise<void> => {
      if (stopped || held()) {
        stopped = true;
        answered = false;
        return;
      }
      const read = await this.readActions(repo, rows[i].headSha, token, now);
      if (read === 'stop') stopped = true;
      if (read === 'stop' || read === 'failed') answered = false;
      else if (read !== null) out[i] = { ...rows[i], ...read };
    };
    if (refused.length > 0) await fill(refused[0]);
    let next = 1;
    const worker = async (): Promise<void> => {
      while (next < refused.length) await fill(refused[next++]);
    };
    await Promise.all(Array.from({ length: Math.max(0, Math.min(ACTIONS_CONCURRENCY, refused.length - 1)) }, worker));
    return { rows: out, answered };
  }

  /** One head's runs, status and newest runs' jobs → `actionsChecks`' answer; `'failed'` for a read that failed for this head alone, `'stop'` for one
   *  whose failure the other heads would meet too: a REST limit (already slept on), a missing permission (already held off) or a timeout (#876).
   *  Uses and refreshes the head's `ActionsMemo`: the runs and status reads carry its ETags, a `304` reuses its body, and a
   *  newest run `completed` on an attempt whose jobs it holds is not re-read. A `'failed'` or `'stop'` answer leaves the memo as it was, so the next read
   *  retries with the old ETags; a success replaces it, keeping only the jobs this answer used, so it never outgrows the current newest runs. The counts are
   *  `actionsChecks` over whichever bodies were used, so they come out the same whether each part came from GitHub or the memo. */
  private async readActions(
    repo: string,
    sha: string,
    token: string,
    now: number
  ): Promise<Pick<PullRequestRow, 'checks' | 'checkCounts'> | null | 'failed' | 'stop'> {
    const memo = this.actions.get(repo)?.get(sha);
    let stop = false;
    const ok = <T>(res: GithubResponse<T>): res is GithubResponse<T> & { data: T } => {
      if (succeeded(res) && res.data !== null) return true;
      const verdict = failureVerdict(res, now);
      if (verdict !== null && verdict.sleepUntil !== null) {
        this.noteSleep(repo, verdict, 'rest');
        stop = true;
      } else if (res.status === 401 || res.status === 403) {
        this.actionsRefusedAt.set(repo, now);
        stop = true;
      } else if (res.timedOut === true) {
        stop = true;
      }
      return false;
    };
    // A `304` is the memo's body; one with no memo cannot happen (no ETag is sent without one) and is a failure rather than trusted.
    const take = <T>(res: GithubResponse<T>, held: { etag: string | null; data: T } | undefined): { etag: string | null; data: T } | null => {
      if (res.status === 304) return held ?? null;
      return ok(res) ? { etag: res.etag, data: res.data } : null;
    };
    const [runsRes, statusRes] = await Promise.all([
      this.client.workflowRuns(repo, sha, { token, etag: memo?.runs.etag ?? null }),
      this.client.commitStatus(repo, sha, { token, etag: memo?.status.etag ?? null })
    ]);
    const runs = take(runsRes, memo?.runs);
    const status = take(statusRes, memo?.status);
    if (runs === null || status === null) return stop ? 'stop' : 'failed';
    const newest = newestRuns(runs.data);
    const kept = new Map<string, GithubRunJobs>();
    const answers = await Promise.all(
      newest.map(async (run) => {
        const key = settledJobsKey(run);
        const held = key === null ? undefined : memo?.jobs.get(key);
        if (held !== undefined) return { key, data: held };
        const res = await this.client.runJobs(repo, run.id, { token });
        return { key, data: ok(res) ? res.data : null };
      })
    );
    const jobs = new Map<number, GithubRunJobs>();
    for (const [i, answer] of answers.entries()) {
      if (answer.data === null) return stop ? 'stop' : 'failed';
      jobs.set(newest[i].id, answer.data);
      if (answer.key !== null) kept.set(answer.key, answer.data);
    }
    let repoMemo = this.actions.get(repo);
    if (repoMemo === undefined) {
      repoMemo = new Map();
      this.actions.set(repo, repoMemo);
    }
    repoMemo.set(sha, { runs, status, jobs: kept });
    return actionsChecks(runs.data, jobs, status.data);
  }

  /** Drop every `ActionsMemo` of `repo` whose head is not one of `heads` — the heads a successful list read just saw. Only the list read prunes: a one-PR
   *  read sees one head and cannot say the others are gone. */
  private pruneActions(repo: string, heads: ReadonlySet<string>): void {
    const repoMemo = this.actions.get(repo);
    if (repoMemo === undefined) return;
    for (const sha of repoMemo.keys()) if (!heads.has(sha)) repoMemo.delete(sha);
    if (repoMemo.size === 0) this.actions.delete(repo);
  }

  /**
   * Run `fn` after every write already queued for this `<repo>#<number>` — `GithubSource.serialise`'s shape. The chain survives a refusal (`then(fn, fn)`),
   * and the entry is dropped once it is the tail again, so the map holds only the PRs being written right now. Per PR, not per repo: a merge of #12 is never
   * queued behind a merge of #7.
   */
  private serialise<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined
    );
    this.chains.set(key, settled);
    void settled.then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    return next;
  }

  /** The sentence a write is refused with while `pool` is asleep on `repo`, or `null` when it is awake: the verdict of this cache's own sleep in that pool,
   *  then for `rest` the poller's own sentence, then the poller's secondary backoff (worded as `view` words it) for one only the poller met. */
  private asleepDetail(repo: string, now: number, pool: PrPool): string | null {
    const until = this.sleepingUntil(repo, now, pool);
    if (until === null) return null;
    const own = this.entries.get(repo)?.sleeps[pool];
    if (own != null && own.until > now && own.detail !== null) return own.detail;
    const rest = pool === 'rest' ? this.poller.restSleep(repo) : null;
    if (rest !== null && rest.detail !== null) return rest.detail;
    return `secondary rate limit — backing off until ${new Date(until).toISOString()}`;
  }

  /** Repo → its FIRST registered project's path, in registry order — the path the poller's sync-off check is asked about. Resolved per call, as everywhere
   *  else: a marker committed a second ago counts. Throws `registryProjectsOr503`'s 503 for a registry that cannot be read. */
  private registeredRepos(): Map<string, string> {
    const repos = new Map<string, string>();
    for (const project of registryProjectsOr503(this.registry)) {
      const resolved = resolveSource(project.path, TRACKER_SOURCE_KINDS);
      if (resolved.kind !== 'tracker') continue;
      const repo = resolved.marker.repo;
      if (isRepo(repo) && !repos.has(repo)) repos.set(repo, project.path);
    }
    return repos;
  }

  /** Read `repo` unless its entry is fresh or it is asleep; join the read already in flight when there is one. Fresh is "inside the TTL and past
   *  none of its due times". */
  private refresh(repo: string, now: number, token: string): Promise<void> {
    const entry = this.entries.get(repo);
    const last = Math.max(entry?.polledAt ?? -Infinity, entry?.attemptedAt ?? -Infinity);
    const due = entry?.dueAt.some((at) => now >= at) === true;
    if (now - last < PR_TTL_MS && !due) return Promise.resolve();
    if (this.sleepingUntil(repo, now, 'graphql') !== null) return Promise.resolve();
    const inFlight = this.reading.get(repo);
    if (inFlight !== undefined) return inFlight;
    const read = this.read(repo, now, token).finally(() => this.reading.delete(repo));
    this.reading.set(repo, read);
    return read;
  }

  private async read(repo: string, now: number, token: string): Promise<void> {
    // The entry is made before the request goes out, not when it lands: a splice while a repo's FIRST read is out must find something to count on (#398).
    const entry = this.entryOf(repo);
    const splices = entry.splices;
    const res = await readPullList(this.client, repo, { token });
    entry.attemptedAt = now;
    // A read answers every due time at or before its start; one after it (a `dueAt` added while it was out, or another update's) it
    // does not — its answer predates
    // the update it was meant to see. It is answered by a read that FAILED (retrying a failing repo on every GET is what the TTL exists to stop) or one
    // whose rows were stored — never by one dropped for a splice below, which leaves the page holding the pre-update head it was due to replace.
    const verdict = failureVerdict(res, now);
    if (verdict !== null || res.data === null) {
      this.answerDue(entry, now);
      // `data` null on a 2xx cannot happen through `readPullList` (it maps a missing repository to a 404) — counted as an error rather than trusted.
      const v = verdict ?? { access: 'error' as const, detail: res.error ?? 'empty answer from GitHub', sleepUntil: null, secondary: false };
      entry.access = v.access;
      entry.detail = v.detail;
      this.noteSleep(repo, v, 'graphql');
      return;
    }
    const list = res.data;
    // A GraphQL sleep set while this read was out (a write's limit, R4) is still ahead and still the list's state; only one that has run out is cleared.
    // A `rest` sleep is left alone either way: this read spent nothing from that pool, so its success refutes nothing there.
    const graphql = entry.sleeps.graphql;
    if (graphql === null || graphql.until <= now) {
      entry.sleeps.graphql = null;
      entry.access = 'ok';
      entry.detail = null;
    }
    // The repo's merge settings are not something a splice touches, so they are taken either way.
    const allowed: Record<MergeMethod, boolean> = { squash: list.squashMergeAllowed, merge: list.mergeCommitAllowed, rebase: list.rebaseMergeAllowed };
    entry.methods = MERGE_METHODS.filter((m) => allowed[m]);
    entry.autoMergeAllowed = list.autoMergeAllowed;
    // Rows whose rollup was refused get their checks from Actions and commit statuses when the token may read those (`checksFromActions`).
    const filled = list.checksDetail === null ? { rows: list.rows, answered: true } : await this.checksFromActions(repo, list.rows, token, now);
    // Neither is what the token may read: set or cleared by every successful list read, so granting the permission clears the Access card's row at the
    // next poll without a restart. A refused rollup whose every row the fallback answered is not something the card needs to name: the checks are drawn.
    entry.checksDetail = filled.answered ? null : list.checksDetail;
    // Before the splice check, as `checksDetail` is: the list's heads are true as of GitHub's answer, and a memo for a head that is gone is never right to keep.
    this.pruneActions(repo, new Set(list.rows.map((r) => r.headSha)));
    // A write spliced this repo while the read was out: its rows predate that write, so they are dropped and `polledAt` — the age of the rows held —
    // stays where it was. The attempt above still counts, so the next read waits the TTL like any other.
    if (entry.splices !== splices) return;
    this.answerDue(entry, now);
    entry.polledAt = now;
    entry.prs = filled.rows;
    entry.total = list.totalCount;
  }

  /** The latest of this cache's own sleep in `pool`, the poller's secondary one and — for `rest` only — the poller's own REST sleep, when any is still
   *  ahead of `now`; else `null`. */
  private sleepingUntil(repo: string, now: number, pool: PrPool): number | null {
    const own = this.entries.get(repo)?.sleeps[pool]?.until ?? null;
    const shared = this.poller.secondaryUntil(repo);
    const rest = pool === 'rest' ? (this.poller.restSleep(repo)?.until ?? null) : null;
    const until = Math.max(own ?? 0, shared ?? 0, rest ?? 0);
    return until > now ? until : null;
  }

  private entryOf(repo: string): PrEntry {
    let entry = this.entries.get(repo);
    if (entry === undefined) {
      entry = {
        polledAt: null,
        attemptedAt: null,
        access: 'ok',
        detail: null,
        sleeps: { rest: null, graphql: null },
        dueAt: [],
        splices: 0,
        prs: [],
        total: 0,
        methods: [],
        autoMergeAllowed: false,
        checksDetail: null
      };
      this.entries.set(repo, entry);
    }
    return entry;
  }

  private view(repo: string, syncOff: string | null, now: number): PrRepoView {
    const entry = this.entries.get(repo);
    let access: Access = entry?.access ?? 'ok';
    let detail = entry?.detail ?? null;
    // A sleep the poller noted and this cache never met has no verdict on the entry; it is still why no request was made, so it is what the row says.
    const shared = this.poller.secondaryUntil(repo);
    const ownAhead = entry?.sleeps.graphql != null && entry.sleeps.graphql.until > now;
    if (!ownAhead && shared !== null && shared > now) {
      access = 'rate-limited';
      detail = `secondary rate limit — backing off until ${new Date(shared).toISOString()}`;
    }
    const prs = entry?.prs ?? [];
    const total = entry?.total ?? 0;
    return {
      repo,
      polledAt: entry?.polledAt == null ? null : new Date(entry.polledAt).toISOString(),
      access,
      detail,
      syncOff,
      methods: entry?.methods ?? [],
      autoMergeAllowed: entry?.autoMergeAllowed ?? false,
      checksDetail: entry?.checksDetail ?? null,

      prs: [...prs],
      total,
      truncated: total > prs.length
    };
  }
}
