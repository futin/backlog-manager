/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';

import { useExpiringNotice } from '../../client/src/hooks/useExpiringNotice';

/** #936: the one timer behind a refused sweep's sentence, for the chips' `Sync now` and Settings' `Read again` alike. */
describe('useExpiringNotice', () => {
  const NOW = Date.parse('2026-09-18T12:00:00Z');
  const inMinutes = (n: number): string => new Date(NOW + n * 60_000).toISOString();
  const pass = (minutes: number): void => act(() => void jest.advanceTimersByTime(minutes * 60_000));

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('draws the text until its time and not a moment longer', () => {
    const { result } = renderHook(() => useExpiringNotice());
    expect(result.current.notice).toBeNull();
    act(() => result.current.show('wait', inMinutes(10)));
    pass(9);
    expect(result.current.notice).toBe('wait');
    pass(1);
    expect(result.current.notice).toBeNull();
  });

  it.each([null, 'not a time'])('never expires a notice whose time is %p; clear takes it away', (retryAt) => {
    const { result } = renderHook(() => useExpiringNotice());
    act(() => result.current.show('failed', retryAt));
    expect(jest.getTimerCount()).toBe(0);
    pass(600);
    expect(result.current.notice).toBe('failed');
    act(() => result.current.clear());
    expect(result.current.notice).toBeNull();
  });

  it('a newer notice is not cut short by the older one’s time', () => {
    const { result } = renderHook(() => useExpiringNotice());
    act(() => result.current.show('first', inMinutes(5)));
    act(() => result.current.show('second', inMinutes(30)));
    expect(jest.getTimerCount()).toBe(1);
    pass(6);
    expect(result.current.notice).toBe('second');
    act(() => result.current.show('third', null));
    pass(60);
    expect(result.current.notice).toBe('third');
  });

  it('leaves no timer behind on clear or on unmount, and arms none for an answer that lands after it', () => {
    const { result, unmount } = renderHook(() => useExpiringNotice());
    act(() => result.current.show('wait', inMinutes(10)));
    act(() => result.current.clear());
    expect(jest.getTimerCount()).toBe(0);
    act(() => result.current.show('wait', inMinutes(10)));
    expect(jest.getTimerCount()).toBe(1);
    unmount();
    expect(jest.getTimerCount()).toBe(0);
    result.current.show('late', inMinutes(10));
    expect(jest.getTimerCount()).toBe(0);
  });
});
