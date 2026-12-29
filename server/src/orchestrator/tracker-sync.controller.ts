import { Body, Controller, HttpCode, HttpException, Post, UseGuards } from '@nestjs/common';

import { OrchestratorService } from './orchestrator.service';
import { StartingRunsService } from './starting-runs.service';
import { SameOriginPostGuard } from '../origin.guard';
import { TRACKER_SOURCE_KINDS, resolveSource } from '../items/sources/resolve.util';
import type { SourceSummary } from '../items/sources/source';
import { RegistryService } from '../registry/registry.service';
import { isRepo } from '../tracker/github.client';
import { TrackerPollerService } from '../tracker/poller.service';
import { TrackerSyncRepository } from '../tracker/tracker-sync.repository';
import { DEFAULT_SYNC_INTERVAL, isSyncInterval, type SyncInterval, type TrackerSyncRequest, type Unchecked } from '../../../shared/types';

/**
 * `POST /api/trackers/sync` — set one repo's sync interval on this machine (#17, spec §6). The one write path onto the `trackerSync` collection, which
 * `TrackerSyncRepository` owns; this handler validates, refuses, writes and re-arms, and never touches the store itself.
 *
 * **Why it lives in `OrchestratorModule` and not beside `GET /api/trackers`** (plan amendment 3): the 409 below needs `OrchestratorService` (the run files)
 * and `StartingRunsService` (the in-memory starting entries and spawn reservations), and both are provided here. `TrackerModule` is imported BY this module, so
 * hosting the route there would need those two back — orchestrator → tracker → orchestrator, a module cycle. The path stays `/api/trackers/…` because the route
 * is about the tracker; which module owns the class is plumbing.
 *
 * **Why `off` is refused under a live run** (spec §6, amendment 1): a run's driver claims, releases and writes through this server, and every one of those
 * refuses while a repo is `off` (`TrackerPollerService.syncOffBlock`) — so switching a repo off under a running drain would park it at its next write, and
 * under a PAUSED one would park its resume. A run file reading `running` or `paused` for any registered project on the repo, a starting entry for one, or an
 * orchestrate of one whose spawn has not answered yet (`isReserved`, #877) therefore answers 409. Any other interval during a run is allowed: slowing a live
 * run's sync costs latency, and that is the user's call to make.
 *
 * Guarded like every agents POST (`SameOriginPostGuard`, content type and origin): it calls nothing outbound, but it changes what this server will write
 * and refuse, which a cross-origin page must not be able to reach.
 */
@Controller('api/trackers')
export class TrackerSyncController {
  /** Repo → the last queued POST's settling, for `inTurn`. */
  private readonly turns = new Map<string, Promise<void>>();

  constructor(
    private readonly registry: RegistryService,
    private readonly poller: TrackerPollerService,
    private readonly orchestrator: OrchestratorService,
    private readonly syncRepo: TrackerSyncRepository,
    private readonly startingRuns: StartingRunsService
  ) {}

  /**
   * `@HttpCode(200)` for the reason `watchdog/config` gives: this redraws an existing setting rather than creating anything. The answer is the repo's
   * `summary()` — the same fields a `GET /api/trackers` row carries — so GitHub › Settings' Sync card can show the server's value rather than an optimistic one.
   *
   * The checks run in the table's order, each its own status: a malformed request is a 400 before anything is looked up, an unconnected repo a 404 before
   * any run is read, and the 409 only for `off` — or, for any interval, for a store that cannot be written (503, #270).
   */
  @UseGuards(SameOriginPostGuard)
  @Post('sync')
  @HttpCode(200)
  async sync(@Body() body: unknown): Promise<SourceSummary> {
    const b = body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Unchecked<TrackerSyncRequest>) : null;
    if (b === null || typeof b.repo !== 'string' || !isRepo(b.repo)) throw new HttpException({ error: 'repo must be owner/name' }, 400);
    const repo = b.repo;
    const interval = b.interval;
    if (!isSyncInterval(interval)) throw new HttpException({ error: 'interval must be one of 15s, 1m, 5m, off' }, 400);
    if (!this.poller.connectedRepos().includes(repo)) throw new HttpException({ error: `no registered project is connected to ${repo}` }, 404);

    await this.inTurn(repo, () => this.store(repo, interval));
    // Re-arm: a no-op when a chain is alive, a restart when every repo had been `off` and the chain had disarmed, and a disarm when this write turned the
    // last live repo off (`arm()` clears the timer when `shouldPoll` is false).
    await this.poller.arm();
    return this.poller.summary(repo);
  }

  /**
   * The run check, the write and, for an `off` a run raced, the revert. Only ever run through `inTurn`: `previous` is what the revert writes back, so another
   * POST for the repo between that read and that write would be undone by it, or be the value it takes for the old one.
   */
  private async store(repo: string, interval: SyncInterval): Promise<void> {
    if (interval === 'off') {
      const blocker = this.liveRunOn(repo);
      if (blocker !== null) throw new HttpException({ error: blocker }, 409);
    }

    // The store down answers 503 `database unavailable`, and a `tracker-sync.json` that could not be imported answers the import-refusal copy (503) — the store is
    // left alone either way (#270: replacing it would drop every other repo's setting). Any other throw is a failed write, and Nest's 500 is the honest answer.
    const previous = interval === 'off' ? ((await this.syncRepo.readAll()).get(repo) ?? DEFAULT_SYNC_INTERVAL) : null;
    await this.syncRepo.write(repo, interval);
    // The check above and the write are no longer one event-loop turn: an orchestrate POST for a project on this repo can read its `syncOffBlock` before this
    // write commits, pass it, and reserve the project after this handler already looked — a run that would park at its first write. Check again now that the
    // `off` is visible to every later reader, and put the old interval back; whatever reserves after this write reads `off` once more and refuses itself.
    if (previous !== null) {
      const raced = this.liveRunOn(repo);
      if (raced !== null) {
        // The revert can fail too (the store dropped between the two writes). The answer stays the 409 — the race is what the caller must hear — but it
        // says the `off` stuck, because the run it raced will park at its first write until someone sets the interval again. `interval` beside the sentence is
        // the same fact for the client, which takes any other 4xx it can read as "nothing changed" (#1024).
        const restored = await this.syncRepo.write(repo, previous).then(
          () => true,
          (err: unknown) => {
            console.warn(`tracker-sync: ${repo}: could not restore sync ${previous} after a raced off: ${err instanceof Error ? err.message : String(err)}`);
            return false;
          }
        );
        throw new HttpException(
          restored
            ? { error: raced }
            : { error: `${raced} — and sync stayed off: the previous interval could not be restored, set it again in GitHub › Settings`, interval },
          409
        );
      }
    }
  }

  /**
   * Runs `fn` after every POST already queued for this repo has settled, `GithubSource.serialise`'s shape: a refusal does not strand the ones behind it, and
   * the entry goes once it is the tail. Without it two `off`s racing one run (two tabs) both answered 409 while the second put back the FIRST one's `off`, so
   * sync stayed off and neither answer said so (#1024).
   */
  private inTurn<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.turns.get(repo) ?? Promise.resolve()).then(fn);
    const settled = next.then(
      () => undefined,
      () => undefined
    );
    this.turns.set(repo, settled);
    void settled.then(() => {
      if (this.turns.get(repo) === settled) this.turns.delete(repo);
    });
    return next;
  }

  /** The refusal naming the first run that holds `repo` open, or `null`. Registry order, so the answer is stable; one `runs()` read for both halves. */
  private liveRunOn(repo: string): string | null {
    const onRepo = this.registry.load().projects.filter((p) => {
      const resolved = resolveSource(p.path, TRACKER_SOURCE_KINDS);
      return resolved.kind === 'tracker' && resolved.marker.repo === repo;
    });
    const { runs, starting } = this.orchestrator.runs();
    for (const project of onRepo) {
      const run = runs.find((r) => r.project === project.path && (r.status === 'running' || r.status === 'paused'));
      if (run !== undefined) return `sync cannot be turned off while a run is ${run.status} in ${project.name} (run ${run.runId})`;
      if (starting.some((s) => s.project === project.path) || this.startingRuns.isReserved(project.path)) {
        return `sync cannot be turned off while a run is starting in ${project.name}`;
      }
    }
    return null;
  }
}
