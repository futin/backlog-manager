import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';

import { RUN_STALE_MS } from '../../../shared/types';
import type { GroomItemState, PermissionMode } from '../../../shared/types';
import type { GroomGroupKind } from './groom-prompt.util';

/** One group as this server remembers it. */
export interface StoredGroom {
  id: string;
  project: string;
  kind: GroomGroupKind;
  /**
   * `unsure`: a session may or may not be working these items, and nothing can say. Either the spawn's outcome is unknown (no `sessionId`), or the machine the
   * session runs on is not in Settings any more. `ended`: there is no session any more.
   */
  phase: 'running' | 'unsure' | 'ended';
  /** The dashboard's id, `null` when the spawn answered none. */
  sessionId: string | null;
  /** The machine the group was started on, by the id a launch body names it with. A finish starts on the same one. */
  machine: string;
  /** The machine whose dashboard has the session: `home` for every entry of this computer, as a dispatch record says it. Read and Stop go there. */
  dashboard: string;
  startedAt: number;
  /** When the session was found to be over, or was stopped. */
  endedAt: number | null;
  /** The last time an item's state moved, or the machine was found gone. What an `unsure` group's age is measured from. */
  changedAt: number;
  /** Whether any item was ever seen claimed or finished. Without it, an `unsure` group that ended says there was no sign of a session. */
  seen: boolean;
  permissionMode: PermissionMode;
  model?: string;
  effort?: string;
  remoteControl: boolean;
  /** In the order the session works them. */
  items: { id: string; title: string; state: GroomItemState }[];
  /** Files project, ended group: the ids whose `started:` stamp the session left behind. */
  stamped: string[];
}

/** What a launch knows about its group. The rest starts out the same for every one. */
type NewGroom = Pick<
  StoredGroom,
  'project' | 'kind' | 'phase' | 'sessionId' | 'machine' | 'dashboard' | 'permissionMode' | 'model' | 'effort' | 'remoteControl'
> & { items: { id: string; title: string }[] };

/**
 * Whether a session may still be working this group, which is what keeps its queued items from being launched a second time. An `unsure` group is believed for
 * as long as every other launch nobody can vouch for (`RUN_STALE_MS`), and past that only while one of its items is in progress: that is the session, showing.
 */
export function groomLive(group: StoredGroom, now: number): boolean {
  if (group.phase !== 'unsure') return group.phase === 'running';
  return now - group.changedAt < RUN_STALE_MS || group.items.some((i) => i.state === 'in-progress');
}

/**
 * The groom groups started from this board, in memory and nowhere else, like `StartingRunsService` and for its reason: a group is a view of work the items
 * themselves record. A restart forgets the lines and loses no work: each item's own claim or stamp still says it is being groomed, and on a tracker project
 * that session's claim also lists the items still queued (`groomQueueByIssue`), so those marks come back, read as any other machine reads them. The costs: the
 * items left then stay refused until that list runs out, not free at once, and on a files project, or before a first claim, a second launch of an item the
 * group had not reached is no longer refused.
 *
 * State only. Which items are done, and whether a session has ended, is read elsewhere and written here, so this class makes no request and injects nothing.
 */
@Injectable()
export class GroomGroupsStore {
  private readonly groups = new Map<string, StoredGroom>();

  /** An item belongs to its newest group, so the new one takes its items out of every older one, and an ended group with nothing left goes. */
  add(group: NewGroom): StoredGroom {
    const now = Date.now();
    const taken = new Set(group.items.map((i) => i.id));
    for (const older of this.all()) {
      if (older.project !== group.project) continue;
      older.items = older.items.filter(({ id }) => !taken.has(id));
      older.stamped = older.stamped.filter((id) => !taken.has(id));
      this.dropIfSpent(older);
    }
    const stored: StoredGroom = {
      ...group,
      id: randomUUID(),
      startedAt: now,
      endedAt: null,
      changedAt: now,
      seen: false,
      stamped: [],
      items: group.items.map(({ id, title }) => ({ id, title, state: 'queued' }))
    };
    this.groups.set(stored.id, stored);
    return stored;
  }

  get(id: string): StoredGroom | null {
    return this.groups.get(id) ?? null;
  }

  remove(id: string): void {
    this.groups.delete(id);
  }

  /** A group whose session is over is worth a line only while it has an item to finish, or a stamp a person has to clear. */
  dropIfSpent(group: StoredGroom): void {
    if (group.phase === 'ended' && group.stamped.length === 0 && !group.items.some((i) => i.state === 'left')) this.remove(group.id);
  }

  /** Oldest first. */
  all(): StoredGroom[] {
    return [...this.groups.values()];
  }

  live(now: number = Date.now()): StoredGroom[] {
    return this.all().filter((group) => groomLive(group, now));
  }
}
