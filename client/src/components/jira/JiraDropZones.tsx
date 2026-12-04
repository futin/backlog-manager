import { useDroppable } from '@dnd-kit/core';

import type { JiraZones } from '../../lib/jira-moves';
import type { JiraTransition } from '../../../../shared/types';

/** What the lifted card's transitions read has said so far — `JiraLaneBoard` owns it, one value for every tile of the lane; `ready` carries
 * `transitionZones`' split, of which each tile draws its own column. */
export type ZoneRead = { state: 'loading' } | { state: 'failed'; reason: string } | { state: 'ready'; zones: JiraZones };

/** The `data` every zone registers, read back by `JiraLaneBoard`'s drop handler — the lane is re-checked there, never trusted from the id string. */
export interface ZoneData {
  lane: string;
  transition: JiraTransition;
}

/** A zone's droppable id — one home, because the keyboard's walk (`jira-drag-keys.ts`) names the same zones the tiles register. */
export const zoneId = (lane: string, transitionId: string): string => `${lane}/${transitionId}`;

/**
 * JiraDropZones — one tile's drop zones while a card of its lane is lifted (Jira board drag-and-drop spec §4.2, §4.6; .claude/DESIGN.md §8.9.1; mock
 * `drag-over-zones.jpg`, drawn over the live board with TIMIFY-29698's transitions).
 *
 * **An overlay inside the tile, under its head** (§4.6): absolutely placed over the tile's cards so the origin card's faded slot stays where it was and the
 * tile never reflows under the pointer, the zones stacked and sharing the tile's height (each `flex: 1`). A zone reads the transition's NAME, an `↓`, and the
 * status it lands in as a pill — the name is what the user picks in Jira, the pill is where the card will be, and the two differ (`In progress` lands in
 * `In Progress`, `In Review (2)` in `In Review`).
 *
 * **Only a real transition is a drop target.** `loading…` and `transitions unavailable` are drawn as zones so the tile reads the same shape in every state,
 * but they register nothing, and a tile with no transition draws a quiet `No move here` and registers nothing either — dnd-kit's collision only ever sees
 * zones a drop can write. The failure's `title` is the `failureOf` sentence `fetchJiraDetail` rejected with, the Status chip's word for the same failure.
 *
 * Each zone is its own `useDroppable` with id `<lane key>/<transition id>`: a transition id is unique within one issue's list, and the lane prefix keeps two
 * lanes' ids apart should a future change draw more than one lane's zones at once. `data-zone` carries the same id for the DOM (the suite's geometry stub
 * and anyone inspecting the page); `data-over` is the hover look, set from dnd-kit's own `isOver` rather than `:hover`, because during a drag the pointer is
 * over the floating copy, never the zone.
 */
export function JiraDropZones({ lane, read, transitions }: { lane: string; read: ZoneRead; transitions: readonly JiraTransition[] }) {
  if (read.state === 'loading')
    return (
      <div className="jira-zones">
        <div className="jira-zone" data-state="loading">
          loading…
        </div>
      </div>
    );
  if (read.state === 'failed')
    return (
      <div className="jira-zones">
        <div className="jira-zone" data-state="failed" title={read.reason}>
          transitions unavailable
        </div>
      </div>
    );
  if (transitions.length === 0)
    return (
      <div className="jira-zones">
        <div className="jira-zone-none">No move here</div>
      </div>
    );
  return (
    <div className="jira-zones">
      {transitions.map((t) => (
        <DropZone key={t.id} lane={lane} transition={t} />
      ))}
    </div>
  );
}

function DropZone({ lane, transition }: ZoneData) {
  const id = zoneId(lane, transition.id);
  const data: ZoneData = { lane, transition };
  const { setNodeRef, isOver } = useDroppable({ id, data });
  return (
    <div ref={setNodeRef} className="jira-zone" data-zone={id} data-over={isOver ? '' : undefined}>
      <span className="jira-zone-name">{transition.name}</span>
      <span className="jira-zone-arrow" aria-hidden="true">
        ↓
      </span>
      <span className="jira-zone-pill">{transition.to.name}</span>
    </div>
  );
}
