import { Injectable } from '@nestjs/common';

import { ItemsService } from '../items/items.service';
import { claimHeartbeatLive, deriveAction } from '../../../shared/agent';
import type { BacklogItem, GroomItemState, ItemsIndex } from '../../../shared/types';
import { dashboardSessionRow, sessionProcessLive } from './dashboard-sessions.util';
import { HOME_ID } from './dashboards/dashboards-file.util';
import { DashboardsService } from './dashboards/dashboards.service';
import { GroomGroupsStore, groomLive, type StoredGroom } from './groom-groups.store';
import { JIRA_LIVE_GRACE_MS } from './jira-live.service';

/** One item as this read found it, `gone` when the project no longer lists it, `unread` when nothing can be said. */
type Reading = BacklogItem | 'gone' | 'unread';

/**
 * What one read learned about a group's session. `believed`: its machine is configured, and nothing there says the session is over. `no-machine`: Settings does
 * not name that machine any more, so nothing can ask about the session, or stop it. `unread`: nothing was asked, or Settings itself could not be read.
 */
type SessionReading = 'believed' | 'over' | 'no-machine' | 'unread';

/**
 * Brings the groom groups level with what their items and sessions say. Nobody reports progress: a group's session only grooms, and this reads the result off
 * the items, so a session that crashed, or was stopped by hand, leaves a line that is still true.
 *
 * Its own class because both sides need it. The board's read shows the groups, and a launch must not refuse an item for a group whose session is over, which
 * nobody notices while no board is open; `GroomGroupsService` injects `AgentsService`, so the second could not ask the first.
 */
@Injectable()
export class GroomProgressService {
  constructor(
    private readonly items: ItemsService,
    private readonly dashboards: DashboardsService,
    private readonly groups: GroomGroupsStore
  ) {}

  /**
   * Every group, or one project's. One read of the items and at most one dashboard call per running group, all at once, so it takes no longer than the slowest
   * of those calls may. Never throws: what cannot be read stays as it was.
   */
  async refresh(project?: string): Promise<void> {
    const groups = this.groups.all().filter((g) => project === undefined || g.project === project);
    if (groups.length === 0) return;
    const [index, sessions] = await Promise.all([this.items.index().catch(() => null), Promise.all(groups.map((g) => this.sessionOf(g)))]);
    const now = Date.now();
    groups.forEach((group, i) => {
      settle(group, readings(index, group.project), sessions[i], now);
      this.groups.dropIfSpent(group);
    });
  }

  /** For a launch in `project`: only a group that has not ended can refuse one, so without one there is nothing to read. */
  async refreshOpen(project: string): Promise<void> {
    if (this.groups.all().some((g) => g.project === project && g.phase !== 'ended')) await this.refresh(project);
  }

  /**
   * A session is over when its dashboard holds no process for it. Inside the grace that means "not yet", as for every session this server starts. A dashboard
   * that does not answer says nothing, and the group stays.
   *
   * A machine is gone only by a list that was read: home alone, the answer of a store that is down, would take every remote away. So a remote's read may throw,
   * which lands in `unread`, and only home's, which needs no store, goes without it.
   */
  private async sessionOf(group: StoredGroom): Promise<SessionReading> {
    if (group.phase === 'ended' || group.sessionId === null || Date.now() - group.startedAt < JIRA_LIVE_GRACE_MS) return 'unread';
    try {
      const machine = await this.dashboards.machine(group.dashboard, process.env, { homeAloneWhileDown: group.dashboard === HOME_ID });
      if (machine === null) return 'no-machine';
      if (!machine.cfg.enabled) return 'believed';
      const row = await dashboardSessionRow(machine.cfg, group.sessionId).catch(() => 'no answer' as const);
      return row === 'no answer' || sessionProcessLive(row) ? 'believed' : 'over';
    } catch {
      return 'unread';
    }
  }
}

/** The group's session is over. Everything it did not finish is left from here on, whatever the next read finds on the item. */
export function endGroom(group: StoredGroom, now: number): void {
  group.phase = 'ended';
  group.endedAt = now;
  for (const item of group.items) if (item.state !== 'done') item.state = 'left';
}

/**
 * How to read one item of `project` out of the index. An item the project does not list was closed or removed, which counts as done, so the cases where it is
 * missing for another reason have to be told apart: no index at all, a project that lists nothing (its marker or its store is broken, or its tracker cannot
 * be read), a directory that could not be scanned, and a file that is there and does not parse, which a session writing it can cause.
 */
function readings(index: ItemsIndex | null, project: string): (id: string) => Reading {
  const listed = new Map((index?.items ?? []).filter((i) => i.projectPath === project).map((i) => [i.id, i]));
  if (listed.size === 0) return () => 'unread';
  const errors = (index?.errors ?? []).filter((e) => e.startsWith(`${project}/`));
  return (id) => listed.get(id) ?? (errors.some((e) => !e.includes('.md') || e.includes(`/${id}-`) || e.includes(`/${id}.md`)) ? 'unread' : 'gone');
}

/** Synchronous, and it reads the phase as it is now: a Stop that landed while the reads were out has the last word. */
function settle(group: StoredGroom, read: (id: string) => Reading, session: SessionReading, now: number): void {
  follow(group, session, now);
  const found = new Map<string, Reading>();
  for (const item of group.items) {
    const reading = read(item.id);
    found.set(item.id, reading);
    const state = stateOf(group, item.state, reading, now);
    if (state !== item.state) group.changedAt = now;
    item.state = state;
    if (state === 'done' || state === 'in-progress') group.seen = true;
  }
  // An `unsure` group ends by its age, which only means something while its items can be read: a claim nobody could see is not a missing one.
  const silent = group.phase === 'unsure' && !groomLive(group, now) && [...found.values()].some((r) => r !== 'unread');
  if ((group.phase === 'running' && session === 'over') || silent) endGroom(group, now);
  if (group.phase === 'ended' && [...found.values()].some((r) => r !== 'unread')) group.stamped = stampedOf(group, found);
}

/**
 * A running group whose machine left Settings turns `unsure`: nothing will ever say its session is over, so it needs the end and the dismiss of a group nobody
 * can vouch for. Its 15 minutes start here, because until now it was believed for a reason. A machine that is configured again, a rename undone say, answers
 * for the session again, so the group runs on.
 */
function follow(group: StoredGroom, session: SessionReading, now: number): void {
  if (group.phase === 'running' && session === 'no-machine') {
    group.phase = 'unsure';
    group.changedAt = now;
  } else if (group.phase === 'unsure' && (session === 'believed' || session === 'over')) {
    group.phase = 'running';
  }
}

function stateOf(group: StoredGroom, last: GroomItemState, read: Reading, now: number): GroomItemState {
  if (read === 'unread') return last;
  if (read === 'gone' || deriveAction(read) !== 'groom') return 'done';
  if (group.phase === 'ended') return 'left';
  return held(group, read, now) ? 'in-progress' : 'queued';
}

/**
 * Whether a session is on the item, this group's or another. A stale claim of another session holds nothing, since the next `start` retires it, and reading it as
 * progress would take the item out of what the group keeps from being launched twice. This group's own is believed at any age while it runs, since it ends with its session. An `unsure`
 * one has no such end, so there a claim nobody keeps alive would hold it for good.
 */
function held(group: StoredGroom, item: BacklogItem, now: number): boolean {
  if (item.source !== 'github') return item.started !== '';
  const { holder } = item;
  return holder !== undefined && ((group.phase === 'running' && holder.session === group.sessionId) || claimHeartbeatLive(holder.heartbeat, now));
}

/**
 * The items this group's session left stamped, a done one included: the session may have written the plan and been stopped before it let go. A stamp written
 * after the group ended, or by an execute, is another session's, and the line must not tell a person to clear it.
 */
function stampedOf(group: StoredGroom, found: Map<string, Reading>): string[] {
  const endedAt = group.endedAt;
  return group.items.flatMap(({ id }) => {
    const item = found.get(id);
    if (item === undefined || typeof item === 'string' || item.source !== 'files' || item.status !== 'open' || item.started === '' || item.phase === 'execute') return [];
    return endedAt !== null && Date.parse(item.started) > endedAt ? [] : [id];
  });
}
