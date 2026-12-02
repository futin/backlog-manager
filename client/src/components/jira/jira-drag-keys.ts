import {
  KeyboardCode,
  KeyboardSensor,
  pointerWithin,
  type Announcements,
  type CollisionDetection,
  type KeyboardCodes,
  type KeyboardCoordinateGetter,
  type ScreenReaderInstructions,
  type UniqueIdentifier
} from '@dnd-kit/core';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

import type { ZoneData } from './JiraDropZones';

/*
  The Board drag's keyboard half (Jira board drag-and-drop spec §4.4 Keyboard; .claude/DESIGN.md §8.9.1). Kept beside `JiraLaneBoard` rather than in it:
  the board already owns the context, the pointer and touch sensors and the drag state, and what lives here is the part dnd-kit leaves to the caller — which
  keys do what, where an arrow goes, which zone a keyboard drag is over, and the words a screen reader hears. None of it is pure (it speaks dnd-kit's types and
  reads the DOM's rectangles), so it is not `lib/`'s.
*/

/**
 * Space lifts and Space drops; Escape cancels. Enter is deliberately in neither list — dnd-kit's default `end` carries it, which would make the card's own
 * Enter (open the issue, pinned by `jira-board.test.tsx`) drop a drag in progress instead, and the spec keeps Enter as the modal's key alone and ignores it
 * for the length of a drag.
 */
export const CARD_KEYBOARD_CODES: KeyboardCodes = {
  start: [KeyboardCode.Space],
  end: [KeyboardCode.Space],
  cancel: [KeyboardCode.Esc]
};

/**
 * dnd-kit's keyboard sensor, lifting only on a press whose target IS the card. Its own activator lifts on any Space that bubbles to the handle when no
 * activator node is set, so a Space on `Run ▾`, the link out or a session control would lift the card around it; those controls stop the key today, and this
 * keeps the card from depending on every future control remembering to.
 */
export class CardKeyboardSensor extends KeyboardSensor {
  static activators = KeyboardSensor.activators.map(({ eventName, handler }) => ({
    eventName,
    handler: (event: ReactKeyboardEvent, options: Parameters<typeof handler>[1], context: Parameters<typeof handler>[2]): boolean =>
      event.target === event.currentTarget && handler(event, options, context) === true
  }));
}

const NEXT = new Set<string>([KeyboardCode.Down, KeyboardCode.Right]);
const PREVIOUS = new Set<string>([KeyboardCode.Up, KeyboardCode.Left]);

/** The keyboard's focused zone, and the two dnd-kit hooks that read and move it. One per board, created once. */
export interface ZoneKeys {
  /** The sensor's `coordinateGetter`: an arrow moves the focus one zone and the floating card onto it. */
  coordinateGetter: KeyboardCoordinateGetter;
  /** The context's `collisionDetection`: the focused zone for a keyboard drag, `pointerWithin` for every other. */
  collisionDetection: CollisionDetection;
  /** Forgets the focused zone — at every lift and every end, so a new drag starts with none. */
  reset: () => void;
}

/**
 * The keyboard's walk over the lifted card's zones (§4.4). `zoneIds` answers, at the moment of the press, the droppable ids of the zones the lane draws, in
 * reading order (`zoneOrder`: To Do, In Progress, Done tile by tile, Jira's order within each) — empty while the lane reads `loading…`, `transitions
 * unavailable` or only `No move here`, so the arrows do nothing there and the Space that follows drops on nothing, which the board treats as a cancel.
 *
 * Down and Right step to the next zone, Up and Left to the previous; the lift focuses none, and the first press of either goes to the first; the ends hold,
 * with no wrap. The getter returns the coordinates that centre the dragged card's rectangle on the zone (dnd-kit's coordinates are that rectangle's top-left),
 * so the floating copy visibly sits on the zone in focus.
 *
 * Which zone the drag is OVER is not left to geometry: dnd-kit's keyboard drag has no pointer (`pointerCoordinates` is null for a keyboard activation), so
 * `pointerWithin` would find nothing, and the card's own rectangle may overlap two zones of a short tile. The collision answers the focused zone itself,
 * which is what gives that zone the hover look (`data-over`) and makes a Space drop on it. A pointer or touch drag has coordinates and keeps `pointerWithin`.
 */
export function zoneKeys(zoneIds: () => readonly string[]): ZoneKeys {
  let focus: string | null = null;
  const coordinateGetter: KeyboardCoordinateGetter = (event, { context }) => {
    const forward = NEXT.has(event.code);
    if (!forward && !PREVIOUS.has(event.code)) return undefined;
    // An arrow during a drag is the drag's, even where it moves nothing: it must not scroll the page under the lifted card.
    event.preventDefault();
    const ids = zoneIds();
    if (ids.length === 0) return undefined;
    const at = focus === null ? -1 : ids.indexOf(focus);
    const next = at === -1 ? ids[0] : ids[Math.min(Math.max(at + (forward ? 1 : -1), 0), ids.length - 1)];
    const rect = context.droppableRects.get(next) ?? context.droppableContainers.get(next)?.node.current?.getBoundingClientRect() ?? null;
    if (rect === null) return undefined;
    focus = next;
    const width = context.collisionRect?.width ?? 0;
    const height = context.collisionRect?.height ?? 0;
    return { x: rect.left + rect.width / 2 - width / 2, y: rect.top + rect.height / 2 - height / 2 };
  };
  const collisionDetection: CollisionDetection = (args) => {
    if (args.pointerCoordinates !== null) return pointerWithin(args);
    const id: UniqueIdentifier | null = focus;
    return id !== null && args.droppableContainers.some((c) => c.id === id) ? [{ id }] : [];
  };
  return {
    coordinateGetter,
    collisionDetection,
    reset: () => {
      focus = null;
    }
  };
}

/** The zone a drag is over, as its droppable registered it — `undefined` over nothing. */
const zoneOf = (over: { data: { current?: unknown } } | null): ZoneData | undefined => over?.data.current as ZoneData | undefined;

/**
 * The live region's words (§4.4), in the board's terms rather than dnd-kit's draggable and droppable ids: the card by its key, a zone by the status it lands
 * in and the transition that gets it there (the two differ — `In progress` lands in `In Progress`). Leaving a zone for nothing announces nothing; the next
 * zone or the end says where the card is. A drop over a zone is `Moved to …` — the write it starts may still be refused, which the card's own failure line
 * then says — and a drop over nothing, like Escape, is `Cancelled`, because that is what the board does with it.
 */
export const DRAG_ANNOUNCEMENTS: Announcements = {
  onDragStart: ({ active }) => `Lifted ${String(active.id)}`,
  onDragOver: ({ over }) => {
    const zone = zoneOf(over);
    return zone === undefined ? undefined : `Over ${zone.transition.to.name} via ${zone.transition.name}`;
  },
  onDragEnd: ({ over }) => {
    const zone = zoneOf(over);
    return zone === undefined ? 'Cancelled' : `Moved to ${zone.transition.to.name}`;
  },
  onDragCancel: () => 'Cancelled'
};

/** What a screen reader hears on a focused card (dnd-kit's hidden text, which the card points `aria-describedby` at). */
export const DRAG_INSTRUCTIONS: ScreenReaderInstructions = {
  draggable:
    'Enter opens the issue. Press Space to lift the card, then the arrow keys to step through the moves its lane offers; ' +
    'Space again makes the move in focus, and Escape cancels.'
};
