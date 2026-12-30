/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';

import { useCopy } from '../../client/src/hooks/useCopy';

/**
 * #658: the copy-to-clipboard state machine three components typed by hand (`JiraWorktreeRow`, `PlanApprove`, `JiraLaunchSheet`) — `Copied` for 2 s, a
 * refused write remembered, the timer cleared on unmount. One hook, so a fix to it reaches every copy button.
 */
describe('useCopy', () => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const setClipboard = (value: unknown): void => {
    Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
  };

  // `queueMicrotask` stays real: React 19 schedules its own work through it, and a faked one is counted by `jest.getTimerCount()` beside the hook's timers.
  beforeEach(() => jest.useFakeTimers({ doNotFake: ['queueMicrotask'] }));
  afterEach(() => {
    jest.useRealTimers();
    if (original !== undefined) Object.defineProperty(navigator, 'clipboard', original);
    else delete (navigator as { clipboard?: unknown }).clipboard;
  });

  // A resolved write's `.then` runs on a microtask; flushing inside act lets its setState land.
  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
    });
  };

  it('writes the text and reads Copied for exactly 2000 ms', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    const { result } = renderHook(() => useCopy());
    expect(result.current.canCopy).toBe(true);

    act(() => result.current.copy('x'));
    await flush();
    expect(writeText).toHaveBeenCalledWith('x');
    expect(result.current.copied).toBe(true);
    expect(result.current.refused).toBe(false);

    act(() => jest.advanceTimersByTime(1999));
    expect(result.current.copied).toBe(true);
    act(() => jest.advanceTimersByTime(1));
    expect(result.current.copied).toBe(false);
  });

  it('restarts the 2 s window on a second copy rather than stacking a second timer', async () => {
    setClipboard({ writeText: jest.fn().mockResolvedValue(undefined) });
    const { result } = renderHook(() => useCopy());

    act(() => result.current.copy('a'));
    await flush();
    act(() => jest.advanceTimersByTime(1000));
    act(() => result.current.copy('b'));
    await flush();
    expect(jest.getTimerCount()).toBe(1);

    // 2000 ms after the FIRST copy: still Copied, because the second restarted the window.
    act(() => jest.advanceTimersByTime(1000));
    expect(result.current.copied).toBe(true);
    act(() => jest.advanceTimersByTime(999));
    expect(result.current.copied).toBe(true);
    act(() => jest.advanceTimersByTime(1));
    expect(result.current.copied).toBe(false);
  });

  it('marks a rejected write refused and never Copied', async () => {
    setClipboard({ writeText: jest.fn().mockRejectedValue(new Error('denied')) });
    const { result } = renderHook(() => useCopy());

    act(() => result.current.copy('x'));
    await flush();
    expect(result.current.refused).toBe(true);
    expect(result.current.copied).toBe(false);
  });

  it('reports no clipboard as canCopy false, and a copy then reads refused without throwing', () => {
    setClipboard(undefined);
    const { result } = renderHook(() => useCopy());
    expect(result.current.canCopy).toBe(false);

    expect(() => act(() => result.current.copy('x'))).not.toThrow();
    expect(result.current.refused).toBe(true);
    expect(result.current.copied).toBe(false);
  });

  it('leaves no pending timer and sets no state after unmount', async () => {
    setClipboard({ writeText: jest.fn().mockResolvedValue(undefined) });
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { result, unmount } = renderHook(() => useCopy());

    act(() => result.current.copy('x'));
    await flush();
    expect(jest.getTimerCount()).toBe(1);
    unmount();
    expect(jest.getTimerCount()).toBe(0);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('sets no state when the write settles after unmount', async () => {
    let resolve: () => void = () => {};
    setClipboard({ writeText: jest.fn(() => new Promise<void>((r) => (resolve = r))) });
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { result, unmount } = renderHook(() => useCopy());

    act(() => result.current.copy('x'));
    unmount();
    resolve();
    await flush();
    expect(jest.getTimerCount()).toBe(0);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
