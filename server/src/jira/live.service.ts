import { Injectable } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';

import { MigrationService } from '../database/migration.service';
import { WriteThrough } from '../database/write-through';

import { runBlockPhrase, runYields } from '../../../shared/jira-sessions';
import type { RunBlockPhrase } from '../../../shared/jira-sessions';
import { jiraSessionName, RUN_STALE_MS } from '../../../shared/types';
import type { DashboardRow, JiraEndReason, JiraLink, JiraLiveSession, JiraMentionReplySession, JiraSaveError } from '../../../shared/types';
import { JiraLinksRepository, linkId } from './links.repository';
import type { LoadedLinks, SeqPair } from './links.repository';
import type { JiraPairKind } from './jira-links.schemas';

/** At most this many LIVE entries are remembered; one more evicts the oldest confirmed one (spec §3, C6). */
export const JIRA_LIVE_CAP = 100;

/** A live entry older than this is ended as `expired`: a session that long outlived whatever the reconciler could still see of it (spec §3, §5). */
export const JIRA_LIVE_TTL_MS = 8 * 3600_000;

/** C6: per ticket, the newest this many ENDED links are kept (live ones always are)… */
export const JIRA_HISTORY_PER_KEY = 20;

/** …and a ticket whose newest ended link is older than this, with nothing live, is dropped whole. */
export const JIRA_HISTORY_MAX_AGE_MS = 90 * 24 * 3600_000;

/** The suppressed and never-link lists are bounded too, oldest first — they only ever grow otherwise, and a pair that old will not come back. */
export const JIRA_PAIR_LIST_CAP = 1000;

/** What `confirm` is given beyond the ids: the launch's own facts, for the link it turns the reservation into. */
export type JiraConfirmMeta = Pick<JiraLink, 'action' | 'name' | 'branch' | 'surface' | 'model' | 'effort' | 'snapshot' | 'skillAtSpawn' | 'triggerOnly'>;

/** A Run reserved on a key whose dashboard has not answered yet. Memory only, never written — a restart drops it and the key is free again (spec §5). */
interface Starting {
  repo: string;
  /** `Date.now()` at `reserve`, in ms. */
  startedAt: number;
  /** Set by `keepUnanswered` (#877): the spawn failed without saying whether it started a session, so the entry stands for `RUN_STALE_MS` and no longer. */
  unanswered?: true;
}

/** A Jira page whose last read is this recent counts as open: the reconciler then ticks every 15 s instead of every 60 s (spec §6). Inclusive at the edge. */
export const JIRA_PAGE_OPEN_MS = 30_000;

const same = (a: SeqPair, key: string, sessionId: string): boolean => a.key === key && a.sessionId === sessionId;

/**
 * Which Jira tickets have a session linked to them — live and ended (Jira sessions, spec §5; it grew out of phase 5's memory-only live map). The state is the
 * link store (`links.repository.ts`; `~/.backlog-manager/settings/jira-links.json` is only the first-boot import's source) held in memory. A stored link
 * outlives the process it names, so nothing on load says it still runs: the reconciler judges it from the rows. It is loaded once at the import's step 5 and
 * every change but a `starting` reservation is written through to Mongo — per document, an upsert or a delete, through three `WriteThrough`s (the links, and
 * the `suppressed` and `neverLink` pairs). A write that fails is logged and costs nothing else — the memory is the truth for this run of the server, and a
 * launch must never fail because its history could not be saved. Keeping it free of `agents/` and of the poller means `jira/` gains no new
 * dependency: `AgentsModule` already imports `JiraModule`, so the dispatch reserves, confirms or releases through this provider, the reconciler reads
 * `confirmed()` and ends entries, and the controller composes `live` / `session` from `snapshot()`. The poller never sees it.
 *
 * A `reply` (a read-only session drafting a reply to a mention) reserves in its OWN map, `startingReply`, beside `starting`, and is refused only by another live or
 * starting `reply` on the key — so a Run and a reply draft on one key coexist, and neither gate looks at the other kind. `get`, `snapshot`, `confirmed` and
 * `hasConfirmed` stay `run`-only for the reason below, a reply never showing through them; `replySession` is the reply's own reader. The cap, the 8-hour expiry
 * and eviction count both maps. `unlink` refuses a `reply` link too: it is ended from the mention, never removed by hand.
 *
 * The Run gate is `run`-only, and quiet-only for a Run (spec 2026-11-17-jira-quiet-run-gate-design.md): a live Run on the key refuses the next one until
 * every live Run there yields (`runYields`). A review (`reserve(…, 'review')`) is judged by where the key's sessions sit instead: a starting reservation,
 * another live review on the key, or a live Run that `locate` cannot place, refuses it, and a located Run is left to dispatch's branch gate, since a Run
 * that has since moved off the MR's branch is no reason to hold a review. A Run is `starting` from `reserve` until `confirm` hands it the dashboard's
 * session id; `reserve` is a synchronous check-and-set, so two concurrent dispatches for the same key cannot both pass it, and it ignores `branch` and
 * `manual` links, which the user started outside this board. `get`, `snapshot`, `confirmed` and `hasConfirmed` read the `run` entries alone, for the same
 * reason: their readers (the gate, Stop's starting check, the run chip) are about the Run on the key, and a detected branch link showing through them would
 * block a Run or offer a Stop that is not the board's to give. `release` undoes a reserve whose spawn started nothing and refuses to touch a confirmed entry —
 * a late failure path must never drop a session that did start. `keepUnanswered` is the other failure (#877): a spawn that never said what it did keeps its key
 * for `RUN_STALE_MS`.
 *
 * The dashboard rows the reconciler last read live here too, in memory only (`setRows`, `rowFor`, `reachable`), with the time a Jira page was last read
 * (`notePageRead`, `pageOpen`), which sets the reconciler's pace. None of it is persisted: it is a cache of the dashboard's state, never a link.
 *
 * An entry that ENDS stays as history (`end`, with a reason), and stays ended: a late `confirm` for a pair that has ended does not revive it. Only `reattach`
 * does, from the dashboard's own row (spec C5), and it re-opens the pair's own entry rather than adding one. `unlink` removes a `branch`/`manual` link and
 * remembers the pair so detection never re-adds it (C9); it refuses a `run` link, because dropping one would free the Run gate under a live session.
 * Retention is C6's and runs on every save: per ticket the live entries and the 20 newest ended ones, and a ticket idle for 90 days with nothing live goes.
 *
 * Time is `Date.now()`, never `new Date()`, like the poller (`poller.service.ts`), so a suite that sets the system time moves expiry and eviction with it.
 * The 8-hour backstop is applied lazily at the top of every call rather than by a timer: there is nothing to arm, and no call can observe an expired entry.
 *
 * Eviction at the cap is oldest-first by `startedAt` but NEVER takes a `starting` entry (plan ruling R6): a starting key has a spawn in flight that will
 * `confirm`, `release` or `keepUnanswered` it, and evicting it would let a second dispatch pass the gate while the first is still launching. When every entry
 * is starting, `reserve` returns false instead — the caller reads that as "busy", the same as a duplicate. An evicted entry is not deleted: it ends as
 * `expired`, so it keeps its line in the history like any other session that outlived what the reconciler could see.
 */
@Injectable()
export class JiraLiveService implements OnModuleDestroy {
  private readonly starting = new Map<string, Starting>();
  private readonly startingReply = new Map<string, Starting>();
  private entries: JiraLink[] = [];
  private readonly reposListeners: (() => void)[] = [];

  /** `onPageOpened`'s listeners: told when a Jira page read moves `pageOpen` from false to true, never on a read while it is already open. */
  private readonly pageOpenedListeners: Array<() => void> = [];
  private suppressed: SeqPair[] = [];
  private neverLink: SeqPair[] = [];
  /** The next `seq` each pair list hands out: max + 1, so an eviction never renumbers (and so never re-upserts) the pairs that stay. */
  private nextSeq: Record<JiraPairKind, number> = { suppressed: 0, neverLink: 0 };
  private rows = new Map<string, DashboardRow>();
  private rowsAtMs: number | null = null;
  private up = true;
  /** The last message `console.warn`ed for a failed write, so a store that fails on every change logs once per distinct message. */
  private lastLogged: string | null = null;
  private readonly linkWrites: WriteThrough<JiraLink>;
  private readonly pairWrites: Record<JiraPairKind, WriteThrough<SeqPair>>;
  private pageReadAt: number | null = null;

  constructor(
    private readonly repo: JiraLinksRepository,
    private readonly migration: MigrationService
  ) {
    this.linkWrites = new WriteThrough<JiraLink>({
      key: (l) => linkId(l.key, l.sessionId as string),
      upsert: (items, timeoutMS) => this.logged(() => this.repo.upsertLinks(items, timeoutMS)),
      remove: (ids) => this.logged(() => this.repo.removeLinks(ids))
    });
    const pairs = (kind: JiraPairKind): WriteThrough<SeqPair> =>
      new WriteThrough<SeqPair>({
        key: (p) => linkId(p.key, p.sessionId),
        upsert: (items, timeoutMS) => this.logged(() => this.repo.upsertPairs(kind, items, timeoutMS)),
        remove: (ids) => this.logged(() => this.repo.removePairs(kind, ids))
      });
    this.pairWrites = { suppressed: pairs('suppressed'), neverLink: pairs('neverLink') };
    // The import's step 5 fills memory from Mongo (and `resetStore` empties it) through these two hooks: the service is built before any module init, so the
    // repository's importer always finds them bound.
    this.repo.bind({ fill: (state) => this.fill(state), clear: () => this.clear(), resync: (timeoutMS) => this.resync(timeoutMS) });
  }

  /** Whether the link store has loaded from Mongo. Until it has, memory is empty and is NOT the truth: nothing that reads or changes it may run. */
  ready(): boolean {
    return this.migration.isReady('jira-links');
  }

  /** Resolves once the link store has loaded from Mongo (its import's step 5), at once when it already has. */
  whenReady(): Promise<void> {
    return this.migration.whenReady('jira-links');
  }

  /** Throws `DatabaseUnavailableError` (a 503) while the store has not loaded — the first line of every entry point that needs it. */
  assertReady(): void {
    this.migration.assertReady('jira-links');
  }

  /** Stops the retry timers: a closed connection must not be called by a service that is going away. */
  onModuleDestroy(): void {
    this.linkWrites.dispose();
    for (const wt of Object.values(this.pairWrites)) wt.dispose();
  }

  /** Waits for every write-through to send what is pending and swallows a failure (it is in `saveError()`); for tests and for a clean shutdown. */
  async settled(): Promise<void> {
    await Promise.allSettled([this.linkWrites.flush(), ...Object.values(this.pairWrites).map((w) => w.flush())]);
  }

  /**
   * Claims `key` for a Run (the default) or a reply draft in `repo`. A Run is refused while a `run` reservation holds the key — two Starts never race, whatever
   * `yieldToQuiet` says — and while a live `run` link does, unless `yieldToQuiet` is set and EVERY live `run` link on the key yields (`runYields`: the
   * reconciler marked it quiet AND its row in the latest good read reads Quiet — the quiet-only Run gate, spec 2026-11-17-jira-quiet-run-gate-design.md). The
   * dispatch sets it for every Run action except a review, which reserves in `review` mode instead (below): it is judged by where the key's sessions are, not
   * by the key. A key can therefore hold several live `run` links, which is why `get`, `snapshot` and `runBlock` read the newest. A reply is refused while a
   * live `reply` link or a reply reservation does — the kinds never look at each other. Either is refused when
   * the store is full of starting entries. A `review` reserves in the same `starting` map as a Run (once confirmed it IS a `run` link) but is judged by
   * `locate` instead of the Run gate, see the branch below.
   *
   * Still one synchronous check-and-set: the rows and reachability it reads are memory the reconciler keeps here (`setRows` / `markUnreachable`), so no
   * `await` sits between the check and the `set`, and of two Starts that both see a quiet key exactly one reserves it.
   */
  reserve(key: string, repo: string, kind: 'run' | 'reply' | 'review' = 'run', yieldToQuiet = false): boolean {
    this.expire();
    const map = this.reservations(kind === 'review' ? 'run' : kind);
    if (map.has(key)) return false;
    if (kind === 'review') {
      // A review is judged by WHERE the key's sessions sit, not by whether they are busy (spec 2026-11-30-review-gate-mr-changes §3): another review on the
      // key refuses (located or not, trigger-only or not — one MR, one reviewer), and so does any Run whose place is unknown, because it might be on the MR's
      // branch. A located non-review Run does not refuse here; dispatch's branch gate compares its place with the MR's branch.
      const refused = this.liveRun(key).some((l) => l.action === 'review' || this.locate(l) === null);
      if (refused) return false;
    } else {
      const holders = this.liveOf(key, kind);
      if (holders.length > 0) {
        const yields = kind === 'run' && yieldToQuiet && holders.every((l) => runYields(l, this.rowFor(l.sessionId as string) ?? null, this.up));
        if (!yields) return false;
      }
    }
    if (this.liveCount() >= JIRA_LIVE_CAP && !this.evictOldestConfirmed()) return false;
    map.set(key, { repo, startedAt: Date.now() });
    return true;
  }

  /**
   * The dashboard answered: the reservation on `key` becomes a `run` link with `sessionId`. A key that was released or expired in the meantime stays gone —
   * nothing is resurrected — and so does a pair that has already ended: it keeps its end.
   */
  confirm(key: string, sessionId: string, meta: JiraConfirmMeta, kind: 'run' | 'reply' = 'run'): void {
    this.expire();
    const map = this.reservations(kind);
    const reserved = map.get(key);
    if (reserved === undefined) return;
    map.delete(key);
    const existing = this.find(key, sessionId);
    if (existing !== undefined) {
      // A reply never upgrades or rewrites another kind's entry, and a pair that ended keeps its end.
      if (kind === 'reply') return;
      // The board's own Run met the same session already linked by detection or by hand: it becomes the Run (one entry, the Run's meta merged in, its
      // reservation consumed above), so the Run gate sees it. Anything else — an ended pair — keeps its end.
      if (existing.endedAt === null && (existing.how === 'branch' || existing.how === 'manual')) {
        existing.how = 'run';
        existing.action = meta.action;
        existing.name = meta.name;
        existing.repo = reserved.repo;
        existing.branch = meta.branch;
        existing.surface = meta.surface;
        existing.model = meta.model;
        existing.effort = meta.effort;
        existing.snapshot = { ...meta.snapshot };
        existing.skillAtSpawn = meta.skillAtSpawn === null ? null : { ...meta.skillAtSpawn };
        if (meta.triggerOnly === true) existing.triggerOnly = true;
        this.persist();
      }
      return;
    }
    this.entries.push({
      key,
      sessionId,
      how: kind,
      action: meta.action,
      name: meta.name,
      repo: reserved.repo,
      branch: meta.branch,
      surface: meta.surface,
      model: meta.model,
      effort: meta.effort,
      snapshot: { ...meta.snapshot },
      startedAt: new Date(reserved.startedAt).toISOString(),
      endedAt: null,
      endReason: null,
      quietSince: null,
      reattachedAt: null,
      skillAtSpawn: meta.skillAtSpawn === null ? null : { ...meta.skillAtSpawn },
      ...(meta.triggerOnly === true ? { triggerOnly: true } : {})
    });
    this.persist();
  }

  /** Drops a `starting` Run or reply — its launch started nothing — of that `kind` only. A confirmed one, and any `branch`/`manual` link, is left alone. */
  release(key: string, kind: 'run' | 'reply' = 'run'): void {
    this.reservations(kind).delete(key);
  }

  /** The other end of a failed launch (#877): nobody can say whether its session started, so the key stays `starting` for `RUN_STALE_MS` (`expire`). */
  keepUnanswered(key: string, kind: 'run' | 'reply' = 'run'): void {
    const reserved = this.reservations(kind).get(key);
    if (reserved !== undefined) reserved.unanswered = true;
  }

  /** The key's reply draft in flight: the starting reservation (no session id yet), else the newest live `reply` link, else `null`. */
  replySession(key: string): JiraMentionReplySession | null {
    this.expire();
    const reserved = this.startingReply.get(key);
    if (reserved !== undefined) return { sessionId: null, startedAt: new Date(reserved.startedAt).toISOString(), repo: reserved.repo };
    const reply = this.liveOf(key, 'reply').sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
    return reply === undefined ? null : { sessionId: reply.sessionId, startedAt: reply.startedAt, repo: reply.repo };
  }

  /** The key's live `run` entry, `starting` included; a live `branch`/`manual` link never shows through. */
  get(key: string): { sessionId: string | null; repo: string; startedAt: string } | null {
    this.expire();
    const reserved = this.starting.get(key);
    if (reserved !== undefined) return { sessionId: null, repo: reserved.repo, startedAt: new Date(reserved.startedAt).toISOString() };
    const run = this.liveRun(key).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
    return run === undefined ? null : { sessionId: run.sessionId, repo: run.repo, startedAt: run.startedAt };
  }

  /**
   * Why the key's live Runs still refuse the next Run: the `runBlockPhrase` of the NEWEST (by `startedAt`) live `run` link on the key that does not yield,
   * or `null` when every one yields (or there is none). The dispatch's 409 ends with it (`<KEY> has a Run <phrase>`); the newest, because it is the one the
   * band and the chip already show, so the refusal names the session the person is looking at. Ignores a reservation — `busy` checks that first.
   */
  runBlock(key: string): RunBlockPhrase | null {
    this.expire();
    for (const l of this.liveRun(key).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))) {
      const phrase = runBlockPhrase(l, this.rowFor(l.sessionId as string) ?? null, this.up);
      if (phrase !== null) return phrase;
    }
    return null;
  }

  /**
   * The `live` field of `GET /api/jira`: one entry per key with a live `run` entry, `starting` included, `branch`/`manual` links not (their readers arrive
   * with the List). With several live Runs on a key (the quiet-only gate lets one start beside a quiet one) it reports the NEWEST by `startedAt`, not
   * whichever the store happens to hold last — a store loaded from disk keeps no promise about order. A `starting` reservation still wins over both.
   */
  snapshot(): Record<string, JiraLiveSession> {
    this.expire();
    const out: Record<string, JiraLiveSession> = {};
    for (const l of this.entries) {
      if (l.how !== 'run' || l.endedAt !== null) continue;
      const held = out[l.key];
      if (held === undefined || Date.parse(l.startedAt) > Date.parse(held.startedAt)) {
        out[l.key] = { name: l.name, sessionId: l.sessionId, startedAt: l.startedAt, repo: l.repo, starting: false };
      }
    }
    for (const [key, s] of this.starting) {
      out[key] = { name: jiraSessionName(key), sessionId: null, startedAt: new Date(s.startedAt).toISOString(), repo: s.repo, starting: true };
    }
    return out;
  }

  /** The live `run` entries that hold a session id — what the reconciler asks the dashboard about. A starting entry has nothing to ask for. */
  confirmed(): { key: string; sessionId: string; startedAt: string }[] {
    this.expire();
    return this.entries
      .filter((l) => l.how === 'run' && l.endedAt === null)
      .map((l) => ({ key: l.key, sessionId: l.sessionId as string, startedAt: l.startedAt }));
  }

  /** Whether any live `run` entry holds a session id. */
  hasConfirmed(): boolean {
    this.expire();
    return this.entries.some((l) => l.how === 'run' && l.endedAt === null);
  }

  /** Every link, live and ended, as copies: a caller cannot move the store by editing what it got. */
  links(): JiraLink[] {
    this.expire();
    return this.entries.map(copy);
  }

  /** The live links, any `how`. */
  liveLinks(): JiraLink[] {
    this.expire();
    return this.entries.filter((l) => l.endedAt === null).map(copy);
  }

  /** Whether any link is live (a `starting` reservation has nothing to reconcile and does not count) — what keeps the reconciler armed. */
  hasLive(): boolean {
    this.expire();
    return this.entries.some((l) => l.endedAt === null);
  }

  /** Ends the live pair with `reason` and keeps it as history. False when that pair is not live (absent, or already ended — an ended entry keeps its first end). */
  end(key: string, sessionId: string, reason: JiraEndReason, now: number = Date.now()): boolean {
    this.expire();
    const link = this.find(key, sessionId);
    if (link === undefined || link.endedAt !== null) return false;
    this.endLink(link, reason, now);
    this.persist();
    return true;
  }

  /** C5: the pair's own entry is live again — `endedAt`, the reason and `quietSince` cleared, nothing added. False when the store has no such pair. */
  reattach(key: string, sessionId: string, now: number = Date.now()): boolean {
    this.expire();
    const link = this.find(key, sessionId);
    if (link === undefined) return false;
    link.endedAt = null;
    link.endReason = null;
    link.quietSince = null;
    link.reattachedAt = new Date(now).toISOString();
    this.persist();
    return true;
  }

  /**
   * Adds a detected (`branch`) or hand-made (`manual`) link, live. `suppressed` when a person unlinked this pair, `exists` when the pair is already in the
   * store, live or ended — a pair that ended comes back through `reattach`, never through here. A `run` link is made only by `reserve` + `confirm`, which is
   * the Run gate; adding one here would walk round it.
   */
  addLink(link: Omit<JiraLink, 'endedAt' | 'endReason' | 'quietSince' | 'reattachedAt' | 'skillAtSpawn'>): 'added' | 'exists' | 'suppressed' {
    if (link.how === 'run' || link.sessionId === null) throw new Error('addLink takes a branch or manual link with a session id');
    this.expire();
    if (this.isSuppressed(link.key, link.sessionId)) return 'suppressed';
    if (this.find(link.key, link.sessionId) !== undefined) return 'exists';
    if (this.liveCount() >= JIRA_LIVE_CAP) this.evictOldestConfirmed();
    // A branch or manual link ran no skill of ours: nothing to keep a name for.
    this.entries.push({ ...copy({ ...link, endedAt: null, endReason: null, quietSince: null, reattachedAt: null, skillAtSpawn: null }) });
    this.persist();
    return 'added';
  }

  /** Removes a `branch`/`manual` link and remembers the pair so detection never re-adds it (C9). `run` refuses — only Stop ends one — and `missing` is no such pair. */
  unlink(key: string, sessionId: string): 'removed' | 'missing' | 'run' | 'reply' {
    this.expire();
    const link = this.find(key, sessionId);
    if (link === undefined) return 'missing';
    if (link.how === 'run') return 'run';
    if (link.how === 'reply') return 'reply';
    this.entries = this.entries.filter((l) => l !== link);
    this.remember('suppressed', key, sessionId);
    this.persist();
    return 'removed';
  }

  isSuppressed(key: string, sessionId: string): boolean {
    return this.suppressed.some((p) => same(p, key, sessionId));
  }

  /** Lifts a suppression — an explicit `/jira link` of the pair is the person changing their mind. */
  unsuppress(key: string, sessionId: string): void {
    const before = this.suppressed.length;
    this.suppressed = this.suppressed.filter((p) => !same(p, key, sessionId));
    if (this.suppressed.length !== before) this.persist();
  }

  /** Jira answered 404 for `key`: detection never asks about this pair again. */
  markNeverLink(key: string, sessionId: string): void {
    if (this.isNeverLink(key, sessionId)) return;
    this.remember('neverLink', key, sessionId);
    this.persist();
  }

  isNeverLink(key: string, sessionId: string): boolean {
    return this.neverLink.some((p) => same(p, key, sessionId));
  }

  /**
   * The first tick that saw the pair neither `working` nor `question`. Keeps an earlier value — the 120 s clock runs from the FIRST quiet tick, and every later
   * tick of the same quiet spell must not restart it — so only the first call after a `clearQuiet` writes, and a steady tick costs no file write.
   */
  markQuiet(key: string, sessionId: string, at: string): void {
    const link = this.find(key, sessionId);
    if (link === undefined || link.endedAt !== null || link.quietSince !== null) return;
    link.quietSince = at;
    this.persist();
  }

  /** A tick saw the pair active again. A no-op, and no write, when it was not quiet. */
  clearQuiet(key: string, sessionId: string): void {
    const link = this.find(key, sessionId);
    if (link === undefined || link.quietSince === null) return;
    link.quietSince = null;
    this.persist();
  }

  /**
   * The rows of the reconciler's latest good read of the dashboard, and when it was made. Memory only — they are a cache of someone else's state, rebuilt by the
   * next tick, and a restart starts with none. `markUnreachable` is the other outcome of a tick: the dashboard did not answer, so the rows kept are old and the
   * board says so, but nothing about any link changes.
   */
  setRows(rows: DashboardRow[], at: number): void {
    this.rows = new Map(rows.map((r) => [r.id, r]));
    this.rowsAtMs = at;
    this.up = true;
  }

  /** ISO time of the latest good read, or null before there has been one. */
  rowsAt(): string | null {
    return this.rowsAtMs === null ? null : new Date(this.rowsAtMs).toISOString();
  }

  /** The dashboard's row for `sessionId` from the latest good read, or undefined (absent from it, or no read yet). */
  rowFor(sessionId: string): DashboardRow | undefined {
    return this.rows.get(sessionId);
  }

  /**
   * Where a live link's session sits, from its dashboard row alone: the branch and project path the row reports, or `null` when that is not known — the
   * dashboard unreachable or never read, the link has no session id, the row is gone, or the row lacks either value. Status is ignored on purpose: an idle
   * session still holds its branch in its tree. Memory only and synchronous, like `rowFor`, so review `reserve` can ask it with no `await` in between.
   */
  locate(link: JiraLink): { branch: string; path: string } | null {
    if (!this.up || this.rowsAtMs === null || link.sessionId === null) return null;
    const row = this.rowFor(link.sessionId);
    if (row === undefined || !row.gitBranch || !row.projectPath) return null;
    return { branch: row.gitBranch, path: row.projectPath };
  }

  /**
   * Every kept row whose session is still doing something (`working` or `question`, the reconciler's ACTIVE pair), as copies. Review dispatch's branch gate
   * (spec §5.2) reads it: a session the board never linked can still be pushing the MR's branch, and its row's `gitBranch` and `projectPath` are the only
   * record of that. Memory only and synchronous, like `rowFor`, so the gate can read it between the reservation and its own entry with no `await` between.
   */
  activeRows(): DashboardRow[] {
    return [...this.rows.values()].filter((r) => r.status === 'working' || r.status === 'question').map((r) => ({ ...r }));
  }

  /** The latest tick could not read the dashboard. The previous rows stay, so a page can still show them, flagged stale. */
  markUnreachable(_at: number): void {
    this.up = false;
  }

  /** False only after a tick that could not read the dashboard, until the next good one; true before any tick has run — nothing has failed yet. */
  reachable(): boolean {
    return this.up;
  }

  /**
   * The newest write-through failure across the three collections, or null once they all succeed (and before any has failed). Memory only — it describes Mongo, so it cannot be written there.
   * `GET /api/jira/sessions` carries it so the List can say the store is not being kept; see `JiraSessionsPayload.saveError`.
   */
  saveError(): JiraSaveError | null {
    const errors = [this.linkWrites.lastError(), ...Object.values(this.pairWrites).map((w) => w.lastError())].filter((e): e is JiraSaveError => e !== null);
    if (errors.length === 0) return null;
    // The newest across the three: whichever collection failed last is what the person needs to hear about.
    return { ...errors.reduce((a, b) => (Date.parse(b.at) > Date.parse(a.at) ? b : a)) };
  }

  /**
   * Setup's repo mapping changed (`POST /api/jira/repos` saved). The reconciler is armed only while something is live or a repo is mapped, and a mapping made
   * while the server runs would otherwise wait for the next `confirm` or restart to start detection. `agents/` imports `jira/`, never the reverse, so the edge
   * back is this one callback list rather than an import: the reconciler subscribes, the write route emits, neither names the other. A listener that throws must
   * not fail the save that already landed, so each is isolated.
   */
  onReposChanged(listener: () => void): void {
    this.reposListeners.push(listener);
  }

  /** Tells every `onReposChanged` listener the mapping was saved. */
  reposChanged(): void {
    for (const listener of this.reposListeners) {
      try {
        listener();
      } catch {
        // The save has landed; a listener's failure is its own.
      }
    }
  }

  /**
   * Subscribes to a page read that OPENS a page: `pageOpen` was false and this read makes it true. The reconciler picks its period (15 s open, 60 s closed)
   * when it schedules a link, so a 60 s timer scheduled while the page was closed would otherwise keep the page waiting a full minute after a reader opens
   * Jira, against the spec's "15 s while a page is open". `onReposChanged`'s shape and its reason: `agents/` imports `jira/`, never back, so the edge the
   * other way is a callback list the reconciler subscribes to.
   */
  onPageOpened(listener: () => void): void {
    this.pageOpenedListeners.push(listener);
  }

  /**
   * A Jira page was read at `now` (`GET /api/jira/sessions?open=1` is its caller), so the reconciler can tell a page is open. A read that finds the page
   * closed tells every `onPageOpened` listener AFTER the stamp is set, so a listener that asks `pageOpen` sees the new answer; a read while open tells nobody,
   * so a poll every 15 s never re-arms the reconciler it is already pacing.
   */
  notePageRead(now: number): void {
    const opened = !this.pageOpen(now);
    this.pageReadAt = now;
    if (!opened) return;
    for (const listener of this.pageOpenedListeners) {
      try {
        listener();
      } catch {
        // The read has landed; a listener's failure is its own.
      }
    }
  }

  /** A page read within the last 30 s. */
  pageOpen(now: number): boolean {
    return this.pageReadAt !== null && now - this.pageReadAt <= JIRA_PAGE_OPEN_MS;
  }

  private find(key: string, sessionId: string): JiraLink | undefined {
    return this.entries.find((l) => l.key === key && l.sessionId === sessionId);
  }

  private liveOf(key: string, how: 'run' | 'reply'): JiraLink[] {
    return this.entries.filter((l) => l.key === key && l.how === how && l.endedAt === null);
  }

  private liveRun(key: string): JiraLink[] {
    return this.liveOf(key, 'run');
  }

  private reservations(kind: 'run' | 'reply'): Map<string, Starting> {
    return kind === 'reply' ? this.startingReply : this.starting;
  }

  private liveCount(): number {
    return this.starting.size + this.startingReply.size + this.entries.filter((l) => l.endedAt === null).length;
  }

  private endLink(link: JiraLink, reason: JiraEndReason, now: number): void {
    link.endedAt = new Date(now).toISOString();
    link.endReason = reason;
    link.quietSince = null;
  }

  private remember(kind: JiraPairKind, key: string, sessionId: string): void {
    const list = this[kind];
    list.push({ key, sessionId, seq: this.nextSeq[kind]++ });
    if (list.length > JIRA_PAIR_LIST_CAP) list.splice(0, list.length - JIRA_PAIR_LIST_CAP);
  }

  /**
   * The 8-hour backstop: a live entry strictly older than the TTL ends as `expired` (an exactly-8-hour-old one is still live, one millisecond more is not), and
   * a `starting` one is dropped — it never reached the file, and its spawn will find the key free. An unanswered one is dropped at `RUN_STALE_MS` instead
   * (#877): no spawn is left to confirm it, and a session that did come up has shown itself on the dashboard long before.
   */
  private expire(): void {
    const now = Date.now();
    const cutoff = now - JIRA_LIVE_TTL_MS;
    for (const map of [this.starting, this.startingReply]) {
      for (const [key, s] of map) if (s.unanswered === true ? now - s.startedAt >= RUN_STALE_MS : s.startedAt < cutoff) map.delete(key);
    }
    let changed = false;
    for (const l of this.entries) {
      // The clock restarts at a re-attach: an entry the dashboard shows working again has just proved it is not the stale thing the backstop is for.
      const since = Math.max(Date.parse(l.startedAt), l.reattachedAt === null ? 0 : Date.parse(l.reattachedAt));
      if (l.endedAt === null && since < cutoff) {
        this.endLink(l, 'expired', now);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /** Ends the confirmed live entry with the smallest `startedAt` as `expired` (the earlier-inserted wins a tie); false when there is none. */
  private evictOldestConfirmed(): boolean {
    let oldest: JiraLink | undefined;
    for (const l of this.entries) {
      if (l.endedAt === null && (oldest === undefined || Date.parse(l.startedAt) < Date.parse(oldest.startedAt))) oldest = l;
    }
    if (oldest === undefined) return false;
    this.endLink(oldest, 'expired', Date.now());
    this.persist(); // the end is a change like any other: a restart must not bring the evicted entry back live
    return true;
  }

  /** C6, in memory first so the store and the next read agree: per key every live entry and the 20 newest ended; a key idle 90 days with nothing live is dropped. */
  private retain(): void {
    const cutoff = Date.now() - JIRA_HISTORY_MAX_AGE_MS;
    const byKey = new Map<string, JiraLink[]>();
    for (const l of this.entries) byKey.set(l.key, [...(byKey.get(l.key) ?? []), l]);
    const keep = new Set<JiraLink>();
    for (const group of byKey.values()) {
      const live = group.filter((l) => l.endedAt === null);
      const ended = group.filter((l) => l.endedAt !== null).sort((a, b) => Date.parse(b.endedAt as string) - Date.parse(a.endedAt as string));
      for (const l of live) keep.add(l);
      if (live.length === 0 && ended.length > 0 && Date.parse(ended[0].endedAt as string) < cutoff) continue;
      for (const l of ended.slice(0, JIRA_HISTORY_PER_KEY)) keep.add(l);
    }
    this.entries = this.entries.filter((l) => keep.has(l));
  }

  /** Retention first (memory is the truth, so the trim is what Mongo then mirrors), then every collection's write-through is told the whole current state. */
  private persist(): void {
    this.retain();
    this.mirror();
  }

  private mirror(): void {
    this.linkWrites.sync(this.savedLinks());
    this.pairWrites.suppressed.sync(this.suppressed);
    this.pairWrites.neverLink.sync(this.neverLink);
  }

  /** A link is saved under its session id, so one that has none yet is memory only. */
  private savedLinks(): JiraLink[] {
    return this.entries.filter((l) => l.sessionId !== null);
  }

  /**
   * The import's step 5: memory takes what Mongo holds, the write-throughs are told Mongo already holds exactly that (`prime`), and THEN retention and the pair
   * caps run — so a key the file left past its 90 days, or a pair list an import left over the cap, is removed from Mongo too rather than only hidden.
   */
  private fill(state: LoadedLinks): void {
    this.entries = state.links;
    this.suppressed = state.suppressed;
    this.neverLink = state.neverLink;
    this.linkWrites.prime(state.links);
    for (const kind of ['suppressed', 'neverLink'] as const) {
      this.pairWrites[kind].prime(this[kind]);
      this.nextSeq[kind] = this[kind].reduce((m, p) => Math.max(m, p.seq + 1), 0);
      if (this[kind].length > JIRA_PAIR_LIST_CAP) this[kind].splice(0, this[kind].length - JIRA_PAIR_LIST_CAP);
    }
    this.persist();
  }

  /**
   * Mongo lost the store's documents while the server ran (`MigrationService.resendLost`): memory is still the truth, but every write-through's `sent` snapshot
   * claims Mongo holds what it held before, so `diff` would only ever send what changes next. `resend` marks that whole snapshot unknown — every current
   * document is dirty again, and a remove still owed stays owed — and sends the whole state in one upsert with `timeoutMS` to land in. Awaited with
   * `Promise.all`, not `settled()`'s `allSettled`: a failure must reach the repair, which records the store only once the resend landed. A flight already
   * running when `resend` marks `sent` records its own keys on success, so the worst a race costs is one duplicate upsert of an identical document.
   */
  async resync(timeoutMS?: number): Promise<void> {
    await Promise.all([
      this.linkWrites.resend(this.savedLinks(), timeoutMS),
      this.pairWrites.suppressed.resend(this.suppressed, timeoutMS),
      this.pairWrites.neverLink.resend(this.neverLink, timeoutMS)
    ]);
  }

  /** `resetStore`'s memory half: Mongo is emptied right after, so the write-throughs start from an empty known state too. */
  private clear(): void {
    this.entries = [];
    this.suppressed = [];
    this.neverLink = [];
    this.nextSeq = { suppressed: 0, neverLink: 0 };
    this.linkWrites.prime([]);
    for (const wt of Object.values(this.pairWrites)) wt.prime([]);
    this.persist();
  }

  /** A write-through call, logged once per distinct failure message and rethrown: the write-through owns the retry and `saveError()` owns the telling. */
  private async logged(call: () => Promise<void>): Promise<void> {
    try {
      await call();
      this.lastLogged = null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.lastLogged !== message) console.warn(`jira links not saved: ${message}`);
      this.lastLogged = message;
      throw err;
    }
  }
}

function copy(l: JiraLink): JiraLink {
  return {
    ...l,
    action: l.action !== null && typeof l.action === 'object' ? { ...l.action } : l.action,
    snapshot: { ...l.snapshot },
    skillAtSpawn: l.skillAtSpawn === null ? null : { ...l.skillAtSpawn }
  };
}
