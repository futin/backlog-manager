import { HttpException, Injectable } from '@nestjs/common';

import { ItemsService } from '../items/items.service';
import { TrackerPollerService } from '../tracker/poller.service';
import type {
  AgentDispatchResult,
  GroomDispatchRequest,
  GroomFinishResult,
  GroomGroup,
  GroomGroupRequest,
  GroomGroupsPayload,
  GroomStopResult,
  Unchecked
} from '../../../shared/types';
import { AgentsService } from './agents.service';
import { DashboardsService } from './dashboards/dashboards.service';
import { GroomGroupsStore, type StoredGroom } from './groom-groups.store';
import { endGroom, GroomProgressService } from './groom-progress.service';
import { ItemsAbortService } from './items-abort.service';
import { stopDashboardSession } from './session-stop.util';

const refuse = (error: string, status = 400): never => {
  throw new HttpException({ error }, status);
};

/**
 * The body, rebuilt field by field, or a 400. Only the shape is judged here: which project and which items these are is asked of the registry and the items
 * themselves by `AgentsService.launchGroom`. An action, a prompt or a finish in the body is never read, so none can reach the session.
 *
 * `machine` goes on as it came, a non-string included: `launchGroom` answers `unknown machine "<x>"` for whatever names none, and dropping it here would start
 * the group at home instead. `permissionMode` goes on too, since `clampMode` is what turns a junk one into `plan`.
 */
function parseGroomBody(body: unknown): GroomDispatchRequest {
  const raw = (typeof body === 'object' && body !== null ? body : {}) as Unchecked<GroomDispatchRequest>;
  const { project, ids } = raw;
  if (typeof project !== 'string' || project === '') return refuse('project is required');
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id): id is string => typeof id === 'string')) return refuse('ids must be a list of item ids');
  const repeated = ids.find((id, i) => ids.indexOf(id) !== i);
  if (repeated !== undefined) return refuse(`${repeated} is in ids twice`);
  return {
    project,
    ids,
    permissionMode: raw.permissionMode as GroomDispatchRequest['permissionMode'],
    model: raw.model as string | undefined,
    effort: raw.effort as string | undefined,
    machine: raw.machine as string | undefined,
    remoteControl: raw.remoteControl === true
  };
}

/** The line the board draws. A copy, built by name, so what only the server needs (the finish's picks) stays here. */
function lineOf(group: StoredGroom): GroomGroup {
  const { id, project, kind, phase, sessionId, machine, startedAt, stamped } = group;
  const silent = phase === 'ended' && sessionId === null && !group.seen;
  const unsure = sessionId === null ? 'may-have-started' : 'machine-gone';
  const note = phase === 'unsure' ? unsure : silent ? 'no-sign' : null;
  return { id, project, kind, phase, note, sessionId, machine, startedAt, items: group.items.map((i) => ({ ...i })), stamped: [...stamped] };
}

/**
 * Groom groups: one session, many items. Started through `AgentsService`, which holds every rule about whether it may; followed through `GroomProgressService`.
 *
 * Stop is why this is more than a list. `POST /api/items/abort` lets go of an item a session holds, and between two items a group's session holds none, so that
 * route has nothing to stop by. Here the group names the session. The release itself is still that route's service, on its proofs and with its authority.
 */
@Injectable()
export class GroomGroupsService {
  constructor(
    private readonly agents: AgentsService,
    private readonly store: GroomGroupsStore,
    private readonly progress: GroomProgressService,
    private readonly items: ItemsService,
    private readonly aborts: ItemsAbortService,
    private readonly dashboards: DashboardsService,
    private readonly poller: TrackerPollerService
  ) {}

  async dispatch(body: unknown): Promise<AgentDispatchResult> {
    return this.agents.launchGroom(parseGroomBody(body));
  }

  async list(): Promise<GroomGroupsPayload> {
    await this.progress.refresh();
    return { groups: this.store.all().reverse().map(lineOf) };
  }

  /**
   * End the group's session, and let go of the claim it holds. The sync setting is asked first, for `abort`'s reason: a stop followed by a refused release is a
   * dead session whose claim still stands. A stop that fails changes nothing here, so the line stays and can be pressed again.
   */
  async stop(body: unknown): Promise<GroomStopResult> {
    const group = this.named(body);
    const { sessionId } = group;
    if (group.phase === 'ended') return refuse('this groom has ended already', 409);
    if (sessionId === null) return refuse('nothing shows that this groom started, so there is no session to stop', 409);
    await this.refuseSyncOff(group);

    const holding = await this.heldItem(group, sessionId);
    if (holding !== null) {
      const aborted = await this.abort(group, sessionId, holding);
      if (aborted !== null) return this.ended(group, { stopped: aborted.stopped, released: holding });
    }

    const machine = await this.dashboards.machine(group.dashboard, process.env, { homeAloneWhileDown: true });
    if (machine === null) return refuse(`this groom runs on ${group.dashboard}, which is no longer configured`, 409);
    if (!machine.cfg.enabled) return refuse('agents are off on this machine, so nothing here can stop the session', 409);
    const stopped = await stopDashboardSession(machine.cfg, sessionId, 'the group is untouched');
    // From here the session is over whatever happens next, so a release that fails below leaves an ended group and its error, and the card's own release.
    endGroom(group, Date.now());

    // The session may have moved on to its next item while it was being stopped.
    const late = await this.takenMeanwhile(group, sessionId);
    if (late !== null && (await this.abort(group, sessionId, late)) !== null) return this.ended(group, { stopped, released: late });
    return this.ended(group, { stopped, released: null });
  }

  /** Forget a group nobody is working, or one nobody can vouch for, whose items are free from here on. */
  dismiss(body: unknown): GroomGroupRequest {
    const group = this.named(body);
    if (group.phase === 'running') return refuse('this groom is still running, so stop it first', 409);
    this.store.remove(group.id);
    return { groupId: group.id };
  }

  /** One more session for what the group left, with the group's own picks and the person who pressed the button there to answer it. */
  async finish(body: unknown): Promise<GroomFinishResult> {
    const group = this.named(body);
    // Asked for the whole request. Left to the per-item checks it would drop every item, and read as if none could be groomed any more.
    await this.refuseSyncOff(group);
    await this.progress.refresh(group.project);
    if (group.phase !== 'ended') return refuse('this groom has not ended yet', 409);
    const { project, permissionMode, model, effort, machine } = group;
    const ids = group.items.filter((i) => i.state === 'left').map((i) => i.id);
    return this.agents.finishGroom({ project, ids, permissionMode, model, effort, machine, remoteControl: true });
  }

  private named(body: unknown): StoredGroom {
    const raw = (typeof body === 'object' && body !== null ? body : {}) as Unchecked<GroomGroupRequest>;
    if (typeof raw.groupId !== 'string' || raw.groupId === '') return refuse('groupId is required');
    return this.store.get(raw.groupId) ?? refuse('no such groom group', 404);
  }

  private async refuseSyncOff(group: StoredGroom): Promise<void> {
    const off = await this.poller.syncOffBlock(group.project);
    if (off !== null) refuse(off, 409);
  }

  private async ended(group: StoredGroom, result: GroomStopResult): Promise<GroomStopResult> {
    if (group.phase !== 'ended') endGroom(group, Date.now());
    await this.progress.refresh(group.project);
    return result;
  }

  /** The item whose claim this session holds, or `null`. Read off all of them: one that is groomed already is still held until the session lets go of it. */
  private async heldItem(group: StoredGroom, sessionId: string): Promise<string | null> {
    const { items } = await this.items.index();
    const ids = new Set(group.items.map((i) => i.id));
    return items.find(({ projectPath, id, holder }) => projectPath === group.project && ids.has(id) && holder?.session === sessionId)?.id ?? null;
  }

  /**
   * The item the session claimed while its stop was on the way, or `null`. A session on this machine claims through this server, so the items show it. One on
   * another machine claims through its own, and only GitHub knows until the next poll, so the item it would have come to next is asked for once.
   */
  private async takenMeanwhile(group: StoredGroom, sessionId: string): Promise<string | null> {
    if (this.items.sourceOf(group.project) !== 'github') return null;
    const shown = await this.heldItem(group, sessionId);
    if (shown !== null) return shown;
    const reached = group.items.reduce((last, item, i) => (item.state === 'done' ? i : last), -1);
    const next = group.items.slice(reached + 1).find((i) => i.state !== 'done') ?? group.items.find((i) => i.state !== 'done');
    return next !== undefined && (await this.holds(group.project, next.id, sessionId)) ? next.id : null;
  }

  private async holds(project: string, id: string, sessionId: string): Promise<boolean> {
    const claim = await this.items.readClaim(project, id);
    return claim !== null && claim.record.released === undefined && claim.record.session === sessionId;
  }

  /**
   * `POST /api/items/abort`'s own ladder for one item of the group, for this session alone, or `null` when the session let go of it in the meantime. That
   * ladder refuses it then, as "not claimed" or as held by another session (#1142). Every other refusal is the caller's to hear.
   */
  private async abort(group: StoredGroom, sessionId: string, id: string): Promise<{ stopped: boolean } | null> {
    try {
      return await this.aborts.abort(group.project, id, sessionId);
    } catch (e) {
      if (await this.holds(group.project, id, sessionId).catch(() => true)) throw e;
      return null;
    }
  }
}
