import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

/**
 * ResizeHandle — the grip in a table header cell's right edge that widens or narrows its column (.claude/DESIGN.md §8.12).
 *
 * It reports, and decides nothing: `onResize(px)` with the width the pointer or a key asks for, `onCommit()` when that request is finished — the pointer
 * released, or 500 ms after the last arrow key — and `onReset()` for the whole-table reset. Clamping, the first-touch snapshot and whether a finished
 * request is worth a save are `useResizableTable`'s, so the handle stays a look any table can carry.
 *
 * The move and release are listened on `window` from the press on: a fast drag leaves the 8 px hit area at once, and jsdom has no pointer capture to hold it.
 * A press that never moved commits nothing, so the two clicks of a double-click reach the hook as one reset and not as two empty commits.
 */
const STEP = 8;
const SHIFT_STEP = 32;
const KEY_COMMIT_MS = 500;

export function ResizeHandle({
  label,
  width,
  onResize,
  onCommit,
  onReset
}: {
  label: string;
  width: number;
  onResize: (px: number) => void;
  onCommit: () => void;
  onReset: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  // The window listeners outlive the render that added them, so they call through the latest callbacks rather than the ones from the press.
  const latest = useRef({ onResize, onCommit });
  latest.current = { onResize, onCommit };
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const endDrag = useRef<(() => void) | null>(null);

  const cancelKeyCommit = () => {
    if (commitTimer.current !== null) clearTimeout(commitTimer.current);
    commitTimer.current = null;
  };

  useEffect(
    () => () => {
      endDrag.current?.();
      // A table that unmounts inside the debounce still saves what the keys set.
      if (commitTimer.current !== null) {
        cancelKeyCommit();
        latest.current.onCommit();
      }
    },
    []
  );

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // Without this the drag selects the header text it sweeps across.
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    let moved = false;
    const move = (moveEvent: PointerEvent) => {
      moved = true;
      latest.current.onResize(startWidth + moveEvent.clientX - startX);
    };
    const up = () => {
      stop();
      if (moved) latest.current.onCommit();
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      endDrag.current = null;
      setDragging(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    endDrag.current = stop;
    setDragging(true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      cancelKeyCommit();
      onReset();
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = event.shiftKey ? SHIFT_STEP : STEP;
    onResize(width + (event.key === 'ArrowRight' ? step : -step));
    cancelKeyCommit();
    commitTimer.current = setTimeout(() => {
      commitTimer.current = null;
      latest.current.onCommit();
    }, KEY_COMMIT_MS);
  };

  const onDoubleClick = () => {
    cancelKeyCommit();
    onReset();
  };

  return (
    <div
      className="ui-resize-handle"
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-label={`Resize ${label} column`}
      tabIndex={0}
      data-dragging={dragging ? '' : undefined}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
    />
  );
}
