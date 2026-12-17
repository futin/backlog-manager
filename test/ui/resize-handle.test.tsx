/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import { ResizeHandle } from '../../client/src/components/ui/ResizeHandle';

/*
  ResizeHandle (DESIGN.md §8.12): a focusable vertical separator in a header cell's right edge. It reports widths and the moments to save; the table hook
  decides what a width means. jsdom 20 has no `PointerEvent`, so the minimal one `test/jira/jira-board-dnd.test.tsx` builds on `MouseEvent` is copied here,
  as that file asks — it carries `clientX` and `button`, which is all the handle reads.
*/

class TestPointerEvent extends MouseEvent {
  pointerId: number;
  isPrimary: boolean;
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.isPrimary = init.isPrimary ?? true;
    this.pointerType = init.pointerType ?? 'mouse';
  }
}

const realPointer = (window as { PointerEvent?: unknown }).PointerEvent;
beforeAll(() => {
  (window as { PointerEvent?: unknown }).PointerEvent = TestPointerEvent;
});
afterAll(() => {
  (window as { PointerEvent?: unknown }).PointerEvent = realPointer;
});

function mount(width = 200) {
  const onResize = jest.fn();
  const onCommit = jest.fn();
  const onReset = jest.fn();
  render(<ResizeHandle label="Ticket" width={width} onResize={onResize} onCommit={onCommit} onReset={onReset} />);
  return { onResize, onCommit, onReset, handle: screen.getByRole('separator', { name: 'Resize Ticket column' }) };
}

describe('ResizeHandle', () => {
  afterEach(() => jest.useRealTimers());

  it('is a focusable vertical separator named for its column, its value the width', () => {
    const { handle } = mount(200);
    expect(handle).toHaveClass('ui-resize-handle');
    expect(handle).toHaveAttribute('aria-orientation', 'vertical');
    expect(handle).toHaveAttribute('aria-valuenow', '200');
    expect(handle).toHaveAttribute('tabindex', '0');
  });

  it('steps 8 px per arrow and 32 px with Shift', () => {
    const { handle, onResize } = mount(200);
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    expect(onResize.mock.calls).toEqual([[208], [168]]);
  });

  it('commits once, 500 ms after the last of three keys and not before', () => {
    jest.useFakeTimers();
    const { handle, onCommit } = mount(200);
    for (let press = 0; press < 3; press += 1) {
      fireEvent.keyDown(handle, { key: 'ArrowRight' });
      act(() => jest.advanceTimersByTime(300));
    }
    expect(onCommit).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(199));
    expect(onCommit).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(1));
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('resets on a double-click, and the two clicks commit nothing', () => {
    const { handle, onCommit, onReset } = mount(200);
    for (let click = 0; click < 2; click += 1) {
      fireEvent.pointerDown(handle, { clientX: 100, button: 0 });
      fireEvent.pointerUp(window, { clientX: 100 });
    }
    fireEvent.doubleClick(handle);
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('resets on Delete and on Backspace', () => {
    const { handle, onReset } = mount(200);
    fireEvent.keyDown(handle, { key: 'Delete' });
    fireEvent.keyDown(handle, { key: 'Backspace' });
    expect(onReset).toHaveBeenCalledTimes(2);
  });

  it('a reset cancels the pending keyboard commit', () => {
    jest.useFakeTimers();
    const { handle, onCommit, onReset } = mount(200);
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    fireEvent.keyDown(handle, { key: 'Delete' });
    act(() => jest.advanceTimersByTime(1000));
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('follows the pointer from where it went down, and commits once on release', () => {
    const { handle, onResize, onCommit } = mount(200);
    fireEvent.pointerDown(handle, { clientX: 100, button: 0 });
    fireEvent.pointerMove(window, { clientX: 130 });
    fireEvent.pointerUp(window, { clientX: 130 });
    expect(onResize.mock.calls).toEqual([[230]]);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onResize.mock.invocationCallOrder[0]).toBeLessThan(onCommit.mock.invocationCallOrder[0]);
    fireEvent.pointerMove(window, { clientX: 160 });
    expect(onResize).toHaveBeenCalledTimes(1);
  });
});
