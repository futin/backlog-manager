import {
  DndContext,
  DragOverlay,
  PointerSensor,
  TouchSensor,
  useDraggable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
  type DropAnimation,
  type DropAnimationKeyframeResolver
} from '@dnd-kit/core';
import { createPortal } from 'react-dom';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent
} from 'react';

import type { LaneFoldState } from '../../hooks/useLaneFolds';
import type { OffBoardRead } from '../../hooks/useOffBoardParent';
import { JIRA_COLUMNS, columnOf } from '../../lib/jira';
import { LANE_INDENT_CAP, laneCell, type JiraLaneView, type JiraLanes } from '../../lib/jira-lanes';
import { fetchJiraTransitions } from '../../lib/jira-api';
import { transitionZones, zoneOrder } from '../../lib/jira-moves';
import type { SessionCell } from '../../lib/jira-deck';
import type { SessionLink } from '../../lib/jira-sessions';
import type { JiraAction, JiraBoard, JiraIssue, JiraTransition, JiraWorktree } from '../../../../shared/types';
import { Chip } from '../ui/Chip';
import { JiraCard } from './JiraCard';
import { JiraDragEscape, useDragEscape } from './JiraDragEscape';
import { JiraDropZones, zoneId, type ZoneData, type ZoneRead } from './JiraDropZones';
import { JiraLaneHeader } from './JiraLaneHeader';
import { CARD_KEYBOARD_CODES, CardKeyboardSensor, DRAG_ANNOUNCEMENTS, DRAG_INSTRUCTIONS, zoneKeys } from './jira-drag-keys';

const NO_ENDED: readonly SessionLink[] = [];

/*
  The drag's input thresholds (spec §4.4, §8 leaves the numbers to the builder). A mouse drag starts once the pointer has moved POINTER_LIFT_PX with the
  button down, so a click — and a Cmd-, Ctrl- or middle-click — that wobbles a pixel or two is still a click. A touch drag starts after TOUCH_HOLD_MS of
  press with at most TOUCH_TOLERANCE_PX of travel; more travel inside the hold is a swipe, which scrolls the page as it always has.
*/
const POINTER_LIFT_PX = 6;
const TOUCH_HOLD_MS = 250;
const TOUCH_TOLERANCE_PX = 5;

/*
  What a press inside a card may start on and still never lift it (spec §4.4: `Run ▾` or any other button or link). The brief names `button`, `a` and
  `[role=menu]`; `[role="dialog"]` joins them because `Run ▾`'s panel is a `Popover` drawn INLINE inside the card (not portaled) with that role, and a press
  on its rows must stay a press; the form fields are there for the same reason should a panel ever carry one. The card's own root is a `role="button"` div,
  which none of these selectors matches, so a press on the card's face still lifts.
*/
const CARD_CONTROLS = 'button, a, [role="menu"], [role="dialog"], input, textarea, select';

/**
 * True when a press must not start a drag: it began on a control inside the card, or outside the card's DOM altogether — a React portal's event bubbles
 * through the React tree to the card's listener although the element it hit is elsewhere on the page, and nothing portaled into a card is a handle.
 */
function pressStartsOnControl(event: SyntheticEvent): boolean {
  const { target, currentTarget } = event;
  if (!(target instanceof Element) || !(currentTarget instanceof Element) || !currentTarget.contains(target)) return true;
  // Only a control INSIDE the card counts: a match above it (a board ever drawn inside a dialog) must not freeze every card.
  const hit = target.closest(CARD_CONTROLS);
  return hit !== null && hit !== currentTarget && currentTarget.contains(hit);
}

/*
  dnd-kit's own sensors, with the control filter in front of their activators. The pointer one also refuses a TOUCH pointer: a phone fires `pointerdown`
  with `pointerType: 'touch'` before `touchstart`, and letting the distance sensor take it would turn every swipe into a drag (spec §4.4's anti-goal) — a
  finger lifts only through the touch sensor's press-and-hold. The base activator still runs after the filter (primary button, `onActivation`).
*/
class CardPointerSensor extends PointerSensor {
  static activators = PointerSensor.activators.map(({ eventName, handler }) => ({
    eventName,
    handler: (event: ReactPointerEvent, options: Parameters<typeof handler>[1]): boolean =>
      event.nativeEvent.pointerType !== 'touch' && !pressStartsOnControl(event) && handler(event, options)
  }));
}
class CardTouchSensor extends TouchSensor {
  static activators = TouchSensor.activators.map(({ eventName, handler }) => ({
    eventName,
    handler: (event: Parameters<typeof handler>[0], options: Parameters<typeof handler>[1]): boolean => !pressStartsOnControl(event) && handler(event, options)
  }));
}

/** What a card's draggable registers: the issue as it was drawn at the press, and the lane it was drawn in. */
interface CardData {
  issue: JiraIssue;
  lane: string;
}

/** The drag in progress: which card, from which lane, and what its transitions read has said. `seq` ties a late answer to its own drag. */
interface Lifted extends CardData {
  seq: number;
  read: ZoneRead;
}

/** The issue `key` as `views` holds it in lane `lane` — searched through nested lanes — or null when it has left that lane or the board. */
function cardInLane(views: readonly JiraLaneView[], lane: string, key: string): JiraIssue | null {
  for (const view of views) {
    if (view.lane.key === lane) return view.cards.find((c) => c.key === key) ?? null;
    const deeper = cardInLane(view.lanes, lane, key);
    if (deeper !== null) return deeper;
  }
  return null;
}

/** The overlay's copy is a whole `JiraCard`, `Run ▾` and the link out included: `inert` takes all of it out of the tab order and the accessibility tree.
 *  A ref, because React 18 does not know the attribute (`@types/react` 18 has no `inert` prop). */
const markInert = (el: HTMLElement | null): void => el?.setAttribute('inert', '');

/**
 * JiraLaneBoard — the Board as one lane per parent (parent-lanes spec §3; .claude/DESIGN.md §8.9.1; mocks `Board.dc.html`, `BoardDeep.dc.html`).
 *
 * **No page-wide column header; each cell is a labelled tile** (user pick, 2026-11-19, mock option D over the live board — the page header was dropped as
 * redundant once every tile names itself). `To Do`, `In Progress`, `Done` in `JIRA_COLUMNS`' order and tones, each tile headed by its category dot, name and
 * the count of this lane's matching cards in it — before the cut, so `+ N more` never makes the count lie. Header issues are in no column and add nothing.
 * A status Jira files under a category (TIMIFY's `In Review` and `In Testing` are `new`) lands in that category's tile; the card's own status word says which.
 *
 * **A lane is its header, then three cells, then its nested lanes** (§3.2, §3.3). The lanes are drawn FLAT, each nested lane a sibling after its parent's
 * cells rather than a child element, so indentation is one `data-depth` read by CSS — `Math.min(depth, LANE_INDENT_CAP)`, the model's depth uncapped — and
 * never an indent that compounds through wrappers; a folded lane draws its header and skips its cells and every lane under it. Depth reaches CSS as an
 * attribute because the CSP allows no inline style.
 *
 * **A cell's cut is `laneCell`'s** — five cards, plus any card past them with a live session, never reordered — with `+ N more` / `show fewer` as the
 * flat chip with `aria-expanded`. Which cells are open is this component's state, keyed `<lane key>:<column>`, lost on reload as the shelves' was; a key
 * whose lane has left the board is simply never read again.
 *
 * **Folds are `useLaneFolds`'** (§3.6) and **the off-board read is `useOffBoardParent`'s**, both owned by the page (`JiraBoardView`) and handed in, because
 * the List draws the same lanes with the same folds (§4.1): a fold made in either view is the other's, and the newest click on any off-board header, in
 * either view, is the only one that may open Detail.
 *
 * Empty: one line — the List's words, `No issues` for an empty loaded list and `No issues match` when the filters hide everything.
 *
 * **Drag a card onto a transition** (Jira board drag-and-drop spec §4.2–§4.6; DESIGN.md §8.9.1; mock `drag-over-zones.jpg`). The board is one `DndContext`;
 * every drawn card is a draggable keyed by its issue key (cards past a cell's cut are not drawn, so they cannot be lifted until the cell is opened — §4.6),
 * disabled while the key is in `moving` (one write per card, §4.3.5). Lifting a card clears its old failure line (`onLift`) and reads its transitions
 * (`fetchJiraTransitions`, one Jira call, on activation and not on press — a click must cost no request). Until the read answers, every tile of the card's
 * OWN lane shows one `loading…` zone; then each tile shows the zones `transitionZones` files under its column, computed against the status that read
 * reports — Jira's current word on the issue, which is what its transition list is relative to — or `No move here`, or, on a failed read, `transitions
 * unavailable`. Every other lane dims and registers nothing, so a cross-lane drop has nowhere to land. Each drag carries a sequence number and a read
 * applies only while its drag is still the live one, so an answer that lands after a cancel, or after the next card has lifted, is dropped (§4.4).
 *
 * The drop writes only when it lands on a zone of the card's own lane AND the card is still in that lane in the CURRENT `views` (§4.5: a poll mid-drag can
 * move or remove it); anything else — the lane head, a tile head, another lane, a loading or failed tile — is a cancel, and nothing is written. The write
 * itself is the page's (`onDrop` → `useJiraMoves.move`), handed the issue as `views` now holds it. Collision is `pointerWithin`: the zone under the
 * POINTER, not under the floating card's rectangle, is the one the user is aiming at. A landed drop has no drop animation — the card has already been
 * placed optimistically where it landed, and an animation back to the origin would contradict that. A drag that ends without a write (a release anywhere
 * but a zone, Escape) DOES animate: the floating copy glides back onto the card it came from (`SNAP_BACK`), so a miss reads as "put back" and not as a
 * card that blinked out and in again (2026-12-03). The overlay's drop animation is ALWAYS configured and decides inside its keyframes (`snapBackOf`), from
 * a ref the end handler sets: dnd-kit refreshes its copy of the `dropAnimation` prop in a layout effect that runs AFTER the overlay has already started
 * its drop, so a prop flipped by the end handler arrives one drop late.
 *
 * **The overlay is portalled to `document.body`**, outside `.shell`. dnd-kit draws it `position: fixed` at the lifted card's client rect plus the pointer's
 * travel, all in screen pixels, and `.shell` carries `zoom: var(--font-scale)` (Settings → Text size): drawn inside it, every one of those pixels was
 * multiplied by the zoom, so at 120% the card landed (zoom − 1) × its distance from the top-left away from the pointer — the further down the screen, the
 * further off — and its box came out zoom² wide (2026-12-15). Outside the shell the overlay's pixels are the screen's; `.jira-drag-scale` zooms only the card
 * inside it back to the board's text size. The theme and density attributes sit on `<html>`, so the portal keeps them; React events still bubble through
 * this tree, and the copy is inert anyway.
 *
 * **The keyboard** (§4.4) is `jira-drag-keys.ts`': Space lifts the focused card and drops it, the arrows walk the lane's zones in reading order, Escape
 * cancels, and the live region speaks in keys and statuses. Its collision answers the zone in focus for a keyboard drag and keeps `pointerWithin` for the
 * rest. **Escape** (§4.6) is `JiraDragEscape`: from activation until one macrotask after the end, the drag holds the top of the `useDialogEscape` stack with
 * an entry that does nothing, so dnd-kit's own listener cancels the drag and the same press reaches nothing beneath it.
 */
export function JiraLaneBoard({
  views,
  lanes,
  folds,
  read,
  total,
  cells,
  ended,
  treesOf,
  board,
  me,
  now,
  site,
  onOpenIssue,
  onOpenPage,
  onRun,
  moving,
  failures,
  onDrop,
  onLift
}: {
  views: readonly JiraLaneView[];
  /** The UNFILTERED lanes of the loaded list — the kept parents (`parentOf`). */
  lanes: JiraLanes;
  folds: LaneFoldState;
  read: OffBoardRead;
  /** How many issues the loaded list holds — `No issues` at 0, `No issues match` otherwise. */
  total: number;
  cells: ReadonlyMap<string, SessionCell>;
  ended: ReadonlyMap<string, readonly SessionLink[]>;
  treesOf: (key: string) => readonly JiraWorktree[];
  board: JiraBoard;
  me: { accountId: string } | null;
  now: number;
  site: string;
  onOpenIssue: (issue: JiraIssue) => void;
  /** A card's Cmd-, Ctrl- or middle-click: the ticket page (`JiraCard`). */
  onOpenPage?: (issue: JiraIssue) => void;
  onRun: (issue: JiraIssue, action: JiraAction) => void;
  /** Keys of the cards dropped and not yet confirmed — drawn as moving in the drag UI. */
  moving: ReadonlySet<string>;
  /** Key → the sentence a refused drop carried. */
  failures: ReadonlyMap<string, string>;
  /** A card dropped on a zone: the transition to write. */
  onDrop: (issue: JiraIssue, t: JiraTransition) => void;
  /** A card lifted again: clears that key's failure. */
  onLift: (key: string) => void;
}) {
  const [openCells, setOpenCells] = useState<ReadonlySet<string>>(() => new Set());
  const [lifted, setLifted] = useState<Lifted | null>(null);
  const liftedRef = useRef<Lifted | null>(null);
  const seq = useRef(0);
  // The transitions read of the lift in the air. Moving `seq` on drops its answer; aborting this drops the request too (#1026), which would otherwise hold one
  // of the browser's ~6 connections until Jira answers — a few quick lifts on a slow Jira were enough to queue the drop's own POST behind them.
  const reading = useRef<AbortController | null>(null);
  // The drop re-checks the card against the views of the render the release happens in, not the ones the drag began under (§4.5).
  const viewsRef = useRef(views);
  viewsRef.current = views;
  // The keyboard's zones are the lifted card's lane's, in reading order, as the read has drawn them at the moment of the press — none until it is ready.
  const [keys] = useState(() =>
    zoneKeys(() => {
      const live = liftedRef.current;
      return live === null || live.read.state !== 'ready' ? [] : zoneOrder(live.read.zones).map((t) => zoneId(live.lane, t.id));
    })
  );
  const escape = useDragEscape();
  // Set by the end handler before dnd-kit renders the drop; read by the overlay's keyframes during it. A ref, not state: see `snapBackOf`.
  const snapBack = useRef(false);
  const dropAnimation = useMemo(() => snapBackOf(snapBack), []);
  const sensors = useSensors(
    useSensor(CardPointerSensor, { activationConstraint: { distance: POINTER_LIFT_PX } }),
    useSensor(CardTouchSensor, { activationConstraint: { delay: TOUCH_HOLD_MS, tolerance: TOUCH_TOLERANCE_PX } }),
    useSensor(CardKeyboardSensor, { keyboardCodes: CARD_KEYBOARD_CODES, coordinateGetter: keys.coordinateGetter })
  );
  /** Retires the read of the last lift, answer and request both, and returns the sequence number the next one takes. */
  const retireRead = useCallback((): number => {
    seq.current += 1;
    // After the sequence moved on, so the rejection this causes is a stale answer like any other and draws no failure line.
    reading.current?.abort();
    reading.current = null;
    return seq.current;
  }, []);
  // A transitions read that answers after unmount must not set state.
  useEffect(() => () => void retireRead(), [retireRead]);

  const commitLifted = (next: Lifted | null): void => {
    liftedRef.current = next;
    setLifted(next);
  };
  const onDragStart = ({ active }: DragStartEvent): void => {
    const data = active.data.current as CardData | undefined;
    if (data === undefined) return;
    keys.reset();
    escape.hold();
    onLift(data.issue.key);
    const mine = retireRead();
    const request = new AbortController();
    reading.current = request;
    commitLifted({ ...data, seq: mine, read: { state: 'loading' } });
    const answer = (read: ZoneRead): void => {
      const live = liftedRef.current;
      if (seq.current !== mine || live === null || live.seq !== mine) return;
      commitLifted({ ...live, read });
    };
    fetchJiraTransitions(data.issue.key, request.signal).then(
      (read) => answer({ state: 'ready', zones: transitionZones(read.status, read.transitions) }),
      (err: unknown) => answer({ state: 'failed', reason: err instanceof Error ? err.message : String(err) })
    );
  };
  const endDrag = (): Lifted | null => {
    const was = liftedRef.current;
    retireRead();
    keys.reset();
    escape.release();
    commitLifted(null);
    return was;
  };
  const onDragEnd = ({ over }: DragEndEvent): void => {
    const was = endDrag();
    const zone = over?.data.current as ZoneData | undefined;
    const issue = was === null || zone === undefined || zone.lane !== was.lane ? null : cardInLane(viewsRef.current, was.lane, was.issue.key);
    snapBack.current = issue === null;
    if (issue !== null && zone !== undefined) onDrop(issue, zone.transition);
  };
  const onDragCancel = (): void => {
    endDrag();
    snapBack.current = true;
  };
  const isLive = (key: string): boolean => (cells.get(key)?.lead ?? null) !== null;
  const toggleCell = (id: string): void =>
    setOpenCells((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const drawLane = (view: JiraLaneView): JSX.Element[] => {
    const { lane } = view;
    const open = folds.isOpen(lane);
    const header = lane.header;
    const out: JSX.Element[] = [
      <section
        key={lane.key}
        className={lifted !== null && lifted.lane !== lane.key ? 'jira-lane jira-lane-dimmed' : 'jira-lane'}
        data-depth={Math.min(lane.depth, LANE_INDENT_CAP)} data-lane={lane.key} data-open={open}>
        <JiraLaneHeader
          view={view}
          open={open}
          locked={folds.locked}
          onToggle={() => folds.toggle(lane)}
          board={board}
          me={me}
          now={now}
          parent={header === null ? null : (lanes.parentOf.get(header.key) ?? null)}
          session={header === null ? null : (cells.get(header.key) ?? null)}
          ended={header === null ? NO_ENDED : (ended.get(header.key) ?? NO_ENDED)}
          trees={header === null ? [] : treesOf(header.key)}
          site={site}
          read={read}
          onOpenIssue={onOpenIssue}
          onOpenPage={onOpenPage}
          onRun={onRun}
        />
        {open && (
          <div className="jira-lane-cells">
            {JIRA_COLUMNS.map((col) => {
              const id = `${lane.key}:${col.slug}`;
              const cellOpen = openCells.has(id);
              const all = view.cards.filter((c) => columnOf(c) === col.slug);
              const { shown, hidden } = laneCell(all, isLive, cellOpen);
              const drop = lifted !== null && lifted.lane === lane.key ? lifted.read : null;
              const zones = drop?.state === 'ready' ? drop.zones[col.slug] : [];
              // The tile grows so each zone is a comfortable target (§4.2): one slot per zone, or one for the single loading/failed/empty line. A
              // custom property through React's style prop — CSSOM, which the CSP allows — and the arithmetic stays in the stylesheet.
              const grow = drop === null ? undefined : ({ '--zone-slots': Math.max(zones.length, 1) } as CSSProperties);
              return (
                <div
                  key={col.slug}
                  className="jira-lane-cell"
                  data-col={col.slug}
                  data-testid={`cell-${lane.key}-${col.slug}`}
                  data-drop={drop === null ? undefined : ''}
                  style={grow}
                >
                  <div className="jira-cell-head" data-tone={col.slug}>
                    <span className="jira-cell-dot" aria-hidden="true" />
                    <span className="jira-cell-name">{col.label}</span>
                    <span className="jira-cell-count">{all.length}</span>
                  </div>
                  {drop !== null && <JiraDropZones lane={lane.key} read={drop} transitions={zones} />}
                  {shown.map((issue) => (
                    <DraggableCard
                      key={issue.key}
                      lane={lane.key}
                      moving={moving.has(issue.key)}
                      failure={failures.get(issue.key) ?? null}
                      issue={issue}
                      board={board}
                      me={me}
                      now={now}
                      parent={lanes.parentOf.get(issue.key) ?? null}
                      session={cells.get(issue.key) ?? null}
                      ended={ended.get(issue.key) ?? NO_ENDED}
                      trees={treesOf(issue.key)}
                      onOpen={onOpenIssue}
                      onOpenPage={onOpenPage}
                      onRun={onRun}
                    />
                  ))}
                  {(hidden > 0 || (cellOpen && laneCell(all, isLive, false).hidden > 0)) && (
                    <div className="jira-lane-more">
                      <Chip variant="flat" size={28} aria-expanded={cellOpen} onClick={() => toggleCell(id)}>
                        {cellOpen ? 'show fewer' : `+ ${hidden} more`}
                      </Chip>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    ];
    if (open) for (const child of view.lanes) out.push(...drawLane(child));
    return out;
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={keys.collisionDetection}
      accessibility={{ announcements: DRAG_ANNOUNCEMENTS, screenReaderInstructions: DRAG_INSTRUCTIONS }}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={onDragCancel}
    >
      {escape.held && <JiraDragEscape />}
      <div className="jira-lanes">
        {views.length === 0 ? <div className="board-empty">{total === 0 ? 'No issues' : 'No issues match'}</div> : views.flatMap(drawLane)}
      </div>
      {createPortal(
        <DragOverlay dropAnimation={dropAnimation} className="jira-drag-float">
          {lifted !== null && (
            <div aria-hidden="true" ref={markInert} className="jira-drag-scale">
              <JiraCard
                issue={lifted.issue}
                board={board}
                me={me}
                now={now}
                parent={lanes.parentOf.get(lifted.issue.key) ?? null}
                session={cells.get(lifted.issue.key) ?? null}
                ended={ended.get(lifted.issue.key) ?? NO_ENDED}
                trees={treesOf(lifted.issue.key)}
                onOpen={onOpenIssue}
                onRun={onRun}
                float
              />
            </div>
          )}
        </DragOverlay>,
        document.body
      )}
    </DndContext>
  );
}

/**
 * The overlay's drop: a drag that writes nothing glides its floating copy back onto the card it lifted from, 200 ms and decelerating, since the card is
 * settling rather than travelling; dnd-kit's default side effect hides the slot while the copy covers it, so the landing does not double up. A landed drop,
 * or any drop under `prefers-reduced-motion: reduce`, answers two identical keyframes, which dnd-kit reads as "no animation needed" and skips — side effect
 * included. The flag is a ref because the keyframes run inside dnd-kit's drop, after the end handler has set it and before any re-render could carry a prop.
 */
function snapBackOf(snapBack: { readonly current: boolean }): DropAnimation {
  const frame = (t: { x: number; y: number; scaleX: number; scaleY: number }): Keyframe => ({
    transform: `translate3d(${t.x}px, ${t.y}px, 0) scaleX(${t.scaleX}) scaleY(${t.scaleY})`
  });
  const keyframes: DropAnimationKeyframeResolver = ({ transform }) =>
    snapBack.current && motionAllowed() ? [frame(transform.initial), frame(transform.final)] : [frame(transform.initial), frame(transform.initial)];
  return { duration: 200, easing: 'ease-out', keyframes };
}

/** Read at the drop, not at mount: the setting can change while the board is open. jsdom and old engines without `matchMedia` animate. */
const motionAllowed = (): boolean => typeof window.matchMedia !== 'function' || !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * One lane card as a draggable (spec §4.6): the issue key is its id, `{ issue, lane }` its data, and a key still `moving` is disabled — no listeners, so a
 * press on it is a plain click. dnd-kit's `attributes` are NOT spread: the card already is a `role="button"` with its own tab stop, and dnd-kit's
 * `aria-roledescription` and `aria-pressed` would rename it for a screen reader. Only `aria-describedby` is taken, so the card reads dnd-kit's hidden
 * instructions (`DRAG_INSTRUCTIONS`). `busy` is dnd-kit's `active` — any card on the board lifted — which is what keeps Enter from opening mid-drag.
 */
function DraggableCard({
  lane,
  moving,
  failure,
  ...card
}: Omit<ComponentProps<typeof JiraCard>, 'drag' | 'moving' | 'failure' | 'float'> & { lane: string; moving: boolean; failure: string | null }) {
  const data: CardData = { issue: card.issue, lane };
  const { setNodeRef, listeners, isDragging, active, attributes } = useDraggable({ id: card.issue.key, data, disabled: moving });
  const drag = { ref: setNodeRef, listeners, lifted: isDragging, busy: active !== null, describedBy: attributes['aria-describedby'] };
  return <JiraCard {...card} drag={drag} moving={moving} failure={failure} />;
}
