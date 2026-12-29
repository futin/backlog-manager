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
  /** `unsure`: the spawn's outcome is unknown, so a session may or may not be working these items. `ended`: there is no session any more. */
  phase: 'running' | 'unsure' | 'ended';
  /** The dashboard's id, `null` when the spawn answered none. */
  sessionId: string | null;
  /** The machine the group was started on, by the id a launch body names it with. A finish starts on the same one. */
  machine: string;
  startedAt: number;
  /** The last time an item's state moved. What an `unsure` group's age is measured from. */
  changedAt: number;
  permissionMode: PermissionMode;
  model?: string;
  effort?: string;
  remoteControl: boolean;
  /** In the order the session works them. */
  items: { id: string; title: string; state: GroomItemState }[];
}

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
 * themselves record. A restart forgets the lines and the queued marks, and loses no work: each item's own claim or stamp still says it is being groomed.
 *
 * State only. Which items are done, and whether a session has ended, is read elsewhere and written here, so this class makes no request and injects nothing.
 */
@Injectable()
export class GroomGroupsStore {
  private readonly groups = new Map<string, StoredGroom>();

  add(group: Omit<StoredGroom, 'id' | 'startedAt' | 'changedAt' | 'items'> & { items: { id: string; title: string }[] }): StoredGroom {
    const now = Date.now();
    const stored: StoredGroom = {
      ...group,
      id: randomUUID(),
      startedAt: now,
      changedAt: now,
      items: group.items.map(({ id, title }) => ({ id, title, state: 'queued' }))
    };
    this.groups.set(stored.id, stored);
    return stored;
  }

  /** Oldest first. */
  all(): StoredGroom[] {
    return [...this.groups.values()];
  }

  live(now: number = Date.now()): StoredGroom[] {
    return this.all().filter((group) => groomLive(group, now));
  }
}
