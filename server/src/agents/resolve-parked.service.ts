import { HttpException, Injectable } from '@nestjs/common';

import { AgentsService } from './agents.service';
import { readAgentsConfig, type AgentsConfig } from './config.util';
import { dashboardSessionRow, sessionProcessLive } from './dashboard-sessions.util';
import { JIRA_LIVE_GRACE_MS } from './jira-live.service';
import { RECLAIMABLE_ID, readLock } from './pr-resolve.util';
import {
  RESOLVE_LOCK_TTL_MS,
  ResolveFiles,
  hintOf,
  orderRuns,
  outcomeOf,
  parkedIn,
  parseResolveParkedBody,
  reasonOf,
  resolveParkedHome,
  resolveParkedTrigger,
  resolvePaths,
  rowOf,
  runById,
  sourceOf,
  type RunEntry
} from './resolve-parked.util';
import { spawnOutcomeUnknown } from './spawn-outcome.util';
import { TRACKER_SOURCE_KINDS, resolveSource } from '../items/sources/resolve.util';
import { OrchestratorService, type ArchiveFile } from '../orchestrator/orchestrator.service';
import { RegistryService, registryProjectsOr503 } from '../registry/registry.service';
import { isRepo } from '../tracker/github.client';
import { TrackerPollerService } from '../tracker/poller.service';
import { projectDispatchGate } from '../../../shared/agent';
import { RUN_STALE_MS } from '../../../shared/types';
import type { AgentDispatchResult, OrchestratorRun, ResolveParkedPayload, ResolveParkedRun } from '../../../shared/types';

/** One session this server started, or may have. `sessionId` is `null` from the reservation until the spawn answers, and stays so when it never said. */
interface Entry {
  runId: string;
  startedAt: number;
  sessionId: string | null;
}

type Lock = NonNullable<ReturnType<typeof readLock>>;

const ENDED: ReadonlySet<OrchestratorRun['status']> = new Set(['done', 'failed', 'aborted']);
const RUNNING = 'parked items of this project are already being resolved';

const refuse = (error: string, status: number): never => {
  throw new HttpException({ error }, status);
};

/**
 * The board's Resolve parked action (#251): `dispatch` is `POST /api/agents/dispatch-resolve-parked`, `list` is `GET /api/agents/resolve-parked`.
 *
 * It starts one session and reads; the session decides. Which items are still parked, what happened to each and what to ask about them is the skill's to find,
 * so nothing here is passed on but the run's id (the server could work some of that out, but an answer worked out twice is two answers, and the button's would
 * be the older one), and nothing here writes a file: the progress file and the lock are `resolve.mjs`'s, the run files `orchestrate.mjs`'s.
 *
 * One session a project at a time, whichever run it was started for: two would work on the same repo's branches, and an item parked in both runs would be
 * finished twice. The map is memory only, for `PrResolveService`'s reason: a restart has no spawn in flight, and the lock and the progress file survive it.
 */
@Injectable()
export class ResolveParkedService {
  constructor(
    private readonly agents: AgentsService,
    private readonly orchestrator: OrchestratorService,
    private readonly poller: TrackerPollerService,
    private readonly registry: RegistryService
  ) {}

  /** Project path → the entry. Only `dispatch` adds, and only one judged over, or known to have started nothing, is removed. */
  private readonly live = new Map<string, Entry>();
  private readonly files = new ResolveFiles();

  async dispatch(body: unknown): Promise<AgentDispatchResult> {
    const parsed = parseResolveParkedBody(body);
    if (parsed === null) return refuse('body must be { project, runId }', 400);
    const { project, runId } = parsed;

    // An unregistered project gets the missing run's sentence: to this board neither exists.
    const registered = registryProjectsOr503(this.registry).some(({ path }) => path === project);
    const runs = registered ? orderRuns((await this.orchestrator.archiveFiles()).filter(({ dir }) => dir === encodeURIComponent(project))) : [];
    const entry = runById(runs, runId);
    if (entry === null) return refuse(`no run ${runId} for this project`, 404);
    if (!ENDED.has(entry.run.status)) return refuse('this run has not ended', 409);

    const repo = repoOf(project);
    if (repo === null) return refuse('resolving parked items needs a GitHub-backed project', 409);
    const off = await this.poller.syncOffBlock(project);
    if (off !== null) return refuse(off, 409);
    this.refuseBesideRun(project);

    // The gate's own sentence. 502 only when dispatch is on and the dashboard is unreachable; every other block is a state the reader can fix.
    const status = await this.agents.status();
    const gate = projectDispatchGate(status, project);
    if (gate.control !== 'enabled') return refuse(gate.reason, status.enabled && !status.reachable ? 502 : 409);

    if (!this.view(project, repo, runs, entry, null).items.some(({ counts }) => counts)) return refuse('no parked item is left in this run', 409);

    // An entry that outlived its session would refuse every press until a GET happened to sweep it. Judged before the reservation, because this may ask the
    // dashboard and nothing may be awaited between the check and the `set`.
    const cfg = readAgentsConfig();
    await this.entryOf(project, Date.now(), cfg);
    if (this.live.has(project)) return refuse(RUNNING, 409);
    // Asked again after the awaits above: a run started from the board meanwhile has its reservation by now.
    this.refuseBesideRun(project);
    const reservation: Entry = { runId, startedAt: Date.now(), sessionId: null };
    this.live.set(project, reservation);
    try {
      const started = await this.agents.spawnInProject(project, {
        prompt: await this.triggerFor(project, runId, cfg),
        name: `resolve parked ${runId}`,
        permissionMode: 'auto',
        maxPermission: status.spawnMaxPermission,
        // The session asks its questions in one round, and the board has no way to answer them: remote control is what lets the user do it away from the desk.
        remoteControl: true
      });
      reservation.sessionId = started.sessionId;
      return { sessionId: started.sessionId };
    } catch (e) {
      if (!spawnOutcomeUnknown(e) && this.live.get(project) === reservation) this.live.delete(project);
      throw e;
    }
  }

  private refuseBesideRun(project: string): void {
    if (this.agents.homeRunLock(project) !== null) refuse('an orchestrator run is live in this project', 409);
  }

  /** The trigger, or the refusal a leftover lock calls for. A dead owner's lock is reclaimed by name, so the new session need not wait out its three hours. */
  private async triggerFor(project: string, runId: string, cfg: AgentsConfig): Promise<string> {
    const lock = readLock(resolvePaths(resolveParkedHome(), project, runId).lockFile);
    const owner = lock === null ? 'expired' : await this.ownerOf(lock, Date.now(), cfg);
    if (owner === 'live') return refuse(RUNNING, 409);
    return resolveParkedTrigger(runId, owner === 'dead' ? (lock?.sessionId ?? null) : null);
  }

  /**
   * Who holds a lock. A lock with no session id, or with one a prompt may not carry, names nobody to ask about and nobody to reclaim from, so its age alone
   * decides, by the tool's own limit; with dispatch off there is no dashboard to ask either. Otherwise a young lock is a session the dashboard may not list yet,
   * and an answer that does not come counts as live: a second session beside a working one is the one mistake this must not make.
   */
  private async ownerOf(lock: Lock, now: number, cfg: AgentsConfig): Promise<'live' | 'dead' | 'expired'> {
    const age = now - lock.at;
    if (lock.sessionId === null || !RECLAIMABLE_ID.test(lock.sessionId) || !cfg.enabled) return age < RESOLVE_LOCK_TTL_MS ? 'live' : 'expired';
    if (age < JIRA_LIVE_GRACE_MS) return 'live';
    return (await this.processLive(lock.sessionId, cfg)) ? 'live' : 'dead';
  }

  private async processLive(sessionId: string, cfg: AgentsConfig): Promise<boolean> {
    try {
      return sessionProcessLive(await dashboardSessionRow(cfg, sessionId));
    } catch {
      return true;
    }
  }

  /**
   * This server's own entry for a project, if its session is still going; one that is over is dropped here. The session's end is the lock it removed with
   * `finish`, beside a progress file it wrote: a lock that was never there is a session still starting, and the file alone says nothing, being there from the
   * session's first minute. A spawn that never answered has no id, so it is taken from
   * a lock younger than the reservation, which only the session that got the project can hold.
   */
  private async entryOf(project: string, now: number, cfg: AgentsConfig): Promise<Entry | null> {
    const entry = this.live.get(project);
    if (entry === undefined) return null;
    const lock = readLock(resolvePaths(resolveParkedHome(), project, entry.runId).lockFile);
    if (entry.sessionId === null && lock !== null && lock.at >= entry.startedAt) entry.sessionId = lock.sessionId;
    if (await this.isLive(entry, project, lock !== null, now, cfg)) return entry;
    if (this.live.get(project) === entry) this.live.delete(project);
    return null;
  }

  private async isLive(entry: Entry, project: string, locked: boolean, now: number, cfg: AgentsConfig): Promise<boolean> {
    if (entry.sessionId !== null && !locked && this.files.progress(project, entry.runId)?.sessionId === entry.sessionId) return false;
    const age = now - entry.startedAt;
    if (age < JIRA_LIVE_GRACE_MS) return true;
    if (entry.sessionId === null) return age < RUN_STALE_MS;
    return !cfg.enabled || this.processLive(entry.sessionId, cfg);
  }

  /**
   * Every ended run of a GitHub-backed project that has a parked item no later run took over. Unlike the POST this only decorates a page that works without it,
   * so whatever cannot be read degrades: an unreadable registry hides nothing, and an item the tracker's cache does not know counts as open.
   */
  async list(now: number = Date.now()): Promise<ResolveParkedPayload> {
    const registry = this.registry.read();
    const known = registry.source === 'unreadable' ? null : new Set(registry.value.projects.map(({ path }) => path));
    const projects = new Map<string, ArchiveFile[]>();
    for (const file of await this.orchestrator.archiveFiles()) {
      const project = projectOf(file.dir);
      if (project === null || (known !== null && !known.has(project))) continue;
      projects.set(project, [...(projects.get(project) ?? []), file]);
    }
    const cfg = readAgentsConfig();
    const answers = await Promise.all([...projects].map(([project, files]) => this.projectRuns(project, orderRuns(files), now, cfg)));
    this.files.prune();
    return { runs: answers.flat() };
  }

  private async projectRuns(project: string, runs: ArchiveFile[], now: number, cfg: AgentsConfig): Promise<ResolveParkedRun[]> {
    // Of two files with one run id only the newer can be named by a request, so only it is listed.
    const parked = runs.filter((entry) => ENDED.has(entry.run.status) && runById(runs, entry.run.runId) === entry && parkedIn(runs, entry).length > 0);
    const repo = parked.length === 0 ? null : repoOf(project);
    if (repo === null) return [];
    const session = await this.sessionOf(project, runs, now, cfg);
    return parked.map((entry) => this.view(project, repo, runs, entry, session));
  }

  /** The project's live session and the run it works on: this server's own, else one it did not start, or started before a restart, found through its files. */
  private async sessionOf(project: string, runs: RunEntry[], now: number, cfg: AgentsConfig): Promise<Pick<Entry, 'runId' | 'sessionId'> | null> {
    const own = await this.entryOf(project, now, cfg);
    if (own !== null) return own;
    const home = resolveParkedHome();
    const lock = readLock(resolvePaths(home, project, '').lockFile);
    if (lock === null) return null;
    const held = runs.find(({ run }) => this.files.progress(project, run.runId)?.sessionId === lock.sessionId);
    if (held === undefined || (await this.ownerOf(lock, now, cfg)) !== 'live') return null;
    return { runId: held.run.runId, sessionId: lock.sessionId };
  }

  private view(project: string, repo: string, runs: RunEntry[], entry: RunEntry, session: Pick<Entry, 'runId' | 'sessionId'> | null): ResolveParkedRun {
    const { runId } = entry.run;
    const live = session?.runId === runId ? { sessionId: session.sessionId } : null;
    const file = this.files.progress(project, runId);
    // Beside a live session, another session's file is about an earlier press.
    const progress = live === null || (live.sessionId !== null && file?.sessionId === live.sessionId) ? file : null;
    const synced = this.poller.syncedAt(repo);
    const items = parkedIn(runs, entry).map((id) => {
      const source = sourceOf(runs, id, entry);
      const issue = this.poller.issue(repo, Number(id));
      const pullOpen = (pr: number): boolean => this.poller.pullOpen(repo, pr);
      const tracker = { repo, synced, issue, openPull: this.poller.openPull(repo, Number(id)), pullOpen };
      return {
        id,
        title: issue?.title ?? rowOf(entry.run, id)?.title ?? '',
        reason: reasonOf(source.run, id).reason,
        hint: hintOf(source, id, () => this.files.refused(source.file, id)),
        ...outcomeOf(tracker, progress?.items.find((item) => item.id === id) ?? null, live !== null)
      };
    });
    return { project, runId, live, questions: live === null ? 0 : (progress?.questions ?? 0), items };
  }
}

/** The project a state directory belongs to, or `null` for a name that is no encoded path. */
function projectOf(dir: string): string | null {
  try {
    return decodeURIComponent(dir);
  } catch {
    return null;
  }
}

function repoOf(project: string): string | null {
  const source = resolveSource(project, TRACKER_SOURCE_KINDS);
  return source.kind === 'tracker' && isRepo(source.marker.repo) ? source.marker.repo : null;
}
