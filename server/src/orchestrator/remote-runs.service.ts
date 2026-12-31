import { Injectable } from '@nestjs/common';

import { OrchestratorService } from './orchestrator.service';
import { deriveRemoteRuns } from './remote-runs.util';
import type { ItemClaim } from './remote-starting.service';
import { RegistryService } from '../registry/registry.service';
import { TRACKER_SOURCE_KINDS, resolveSource } from '../items/sources/resolve.util';
import { claimsFor } from '../tracker/claim';
import { isRepo } from '../tracker/github.client';
import { intervalFor } from '../tracker/sync-config.util';
import { DatabaseUnavailableError } from '../database/database-unavailable.error';
import { TrackerSyncRepository } from '../tracker/tracker-sync.repository';
import { TrackerPollerService } from '../tracker/poller.service';
import type { RemoteRun, SyncInterval } from '../../../shared/types';

/**
 * remote-runs.service.ts — `OrchestratorRunsPayload.remote` (task-48).
 *
 * The Nest half of `remote-runs.util.ts`: for each registered project that
 * resolves to a GitHub tracker, derive that repo's runs from the POLLER'S
 * CACHED comments, and concatenate.
 *
 * Makes no network request and keeps no cache of its own. Every call
 * re-derives from the poller's cache, which is one of the three caches in this
 * server whose age is rendered — a second copy here would be a second age
 * nobody renders. A repo that never synced has no comments and so no remote
 * runs, which is the same "says nothing" a never-synced repo's board shows.
 *
 * The per-poll rebuild is a recorded decision, not an oversight (#761). Measured on 2026-12-10: the whole runs route took about 65 ms, and its cost was the
 * BYTES — 1.09 MB per 5 s poll per tab, 873 KB of it `remote`, 504 KB of that verification tails — which `lastTailOnly` (`remote-runs.util.ts`) now trims to
 * the one tail the client draws, where a claim carries tails at all: a current driver publishes none (#1030). A memo of `deriveRemoteRuns` was declined: its
 * result depends on `nowMs` (`fresh` and staleness), so a memo needs a time key
 * as well as the comment cache's version, and the rule is that this service keeps no cache of its own — all to save part of ~65 ms. Measured again on 2026-12-17
 * (#826): 45–61 ms and 730 KB, so nothing has reopened that.
 *
 * `OrchestratorService` is not taught any of this. It stays the run-state
 * directory's one reader, and what it contributes is the set of run ids this
 * machine holds a file for, which is what a derived run is dropped against.
 */
@Injectable()
export class RemoteRunsService {
  constructor(
    private readonly registry: RegistryService,
    private readonly poller: TrackerPollerService,
    private readonly orchestrator: OrchestratorService,
    private readonly syncRepo: TrackerSyncRepository
  ) {}

  /**
   * Every repo's stored interval, for the call sites that DEGRADE (a failed read of any kind is the empty map, so every repo reads `15s` and none is dropped).
   * A database outage is the expected case and silent; anything else is logged once per call.
   */
  async syncIntervals(): Promise<Map<string, SyncInterval>> {
    try {
      return await this.syncRepo.readAll();
    } catch (err) {
      if (!(err instanceof DatabaseUnavailableError)) console.warn(`tracker sync intervals could not be read, every repo is treated as 15s: ${err instanceof Error ? err.message : String(err)}`);
      return new Map();
    }
  }

  async list(nowMs: number = Date.now()): Promise<RemoteRun[]> {
    return this.listFrom(await this.syncIntervals(), nowMs);
  }

  /** `list` over an interval map already read — for the caller that must not `await` between a check and the write it guards (`AgentsService.orchestrate`'s #719 reservation). */
  listFrom(intervals: ReadonlyMap<string, SyncInterval>, nowMs: number = Date.now()): RemoteRun[] {
    // repo → THIS machine's registry paths for it, in registry order. A claim carries no path; the other machine's would mean nothing here. Every path and not
    // the first alone (#1028): a claim names the repo, so a run of it is each checkout's, and a reader of the second one must find it.
    const projects = new Map<string, string[]>();
    for (const project of this.registry.load().projects) {
      const resolved = resolveSource(project.path, TRACKER_SOURCE_KINDS);
      if (resolved.kind !== 'tracker') continue;
      const repo = resolved.marker.repo;
      if (!isRepo(repo)) continue;
      const paths = projects.get(repo);
      if (paths === undefined) projects.set(repo, [project.path]);
      else paths.push(project.path);
    }
    // An `off` repo derives nothing (#17, spec §5) — the same "says nothing" a never-synced repo gets. Its comment cache is frozen, so a claim that was
    // live when sync stopped would keep drawing another machine's run as running for as long as sync stays off: bug-55's phantom, by a different road.
    // `intervals` degrades: with the store down every repo is treated as `15s`, so none is dropped and the runs route keeps answering — the remote runs of an
    // `off` repo reappear for the outage and are dropped again once the store answers.
    for (const repo of [...projects.keys()]) if (intervalFor(intervals, repo) === 'off') projects.delete(repo);
    if (projects.size === 0) return [];

    const localRunIds = this.orchestrator.localRunIds();
    const out: RemoteRun[] = [];
    for (const [repo, paths] of projects) {
      // One repo whose derivation throws says nothing, the same "says nothing" an unsynced repo gets, and every other repo still derives (#266). The
      // claims reaching `deriveRemoteRuns` are shape-checked by `parseClaim` now, so this is the second line, not the first: before it, one forged
      // comment answered 500 on every poll of the runs route — which carries this machine's own runs too — for as long as the comment sat in the cache.
      try {
        out.push(
          ...deriveRemoteRuns({
            repo,
            projects: paths,
            comments: this.poller.comments(repo),
            issueTitle: (n) => this.poller.issue(repo, n)?.title ?? null,
            localRunIds,
            nowMs,
            writers: this.poller.writerLookup(repo)
          })
        );
      } catch (err) {
        console.warn(`remote runs for ${repo} skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  }

  /**
   * Every claim on `itemId` in `project` — live and released alike, oldest comment first — read off the poller's cached comments, like `list`
   * (multi-dashboard task 6, reworked by final-review I2). `RemoteStartingService.list`'s `claimsOn`: a remote card dispatch's "starting on <machine>"
   * retires once a claim by that machine's host newer than the launch is on the item. Released claims are included on purpose — a release edits the
   * comment rather than deleting it (`map-issue.ts` reads the newest claim "released or not" for the same reason), and a groom that claims and releases
   * between two polls is otherwise never seen to land. Not `winner`: a race loser's comment is still that host's session reaching the item, and the
   * entry only ever asks "has this launch landed", never "who holds it".
   *
   * Empty for anything that is not a tracker item id (`#<n>`, the id a GitHub item carries) or not a tracker project — a files item never has a remote
   * entry to retire, because a remote launch of one is a 400.
   */
  claimsOn(project: string, itemId: string): ItemClaim[] {
    const number = /^#(\d+)$/.exec(itemId);
    if (number === null) return [];
    const resolved = resolveSource(project, TRACKER_SOURCE_KINDS);
    if (resolved.kind !== 'tracker' || !isRepo(resolved.marker.repo)) return [];
    const repo = resolved.marker.repo;
    return claimsFor(Number(number[1]), this.poller.comments(repo), this.poller.writerLookup(repo)).map((c) => ({
      commentId: c.commentId,
      host: c.record.host ?? null,
      at: c.record.at
    }));
  }

  /** The floor `RemoteStartingService.markItem` records: the highest claim comment id on the item right now, `0` when it has none. */
  claimFloor(project: string, itemId: string): number {
    return this.claimsOn(project, itemId).reduce((max, c) => Math.max(max, c.commentId), 0);
  }
}
