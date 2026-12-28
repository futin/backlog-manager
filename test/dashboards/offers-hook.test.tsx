/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react';

import { useOffers } from '../../client/src/hooks/useOffers';
import { homeOnly } from '../helpers/offers';

/**
 * `useOffers` — the read behind a launch sheet's machine picker. The sheets' own suites cover what the offers draw; this one pins that a read nobody waits for
 * is cancelled (#1026): the server answers it with a fan-out to every remote, and a dropped answer used to keep its connection until that came back.
 */
let asked: { url: string; signal: AbortSignal; answer: (project: string) => void }[];
const realFetch = global.fetch;

beforeEach(() => {
  asked = [];
  global.fetch = jest.fn(
    (url: string, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        const answer = (project: string): void => resolve({ ok: true, status: 200, json: () => Promise.resolve(homeOnly(project)) } as Response);
        asked.push({ url, signal: init?.signal as AbortSignal, answer });
      })
  ) as unknown as typeof fetch;
});
afterEach(() => {
  global.fetch = realFetch;
});

const mount = (project: string | null) => renderHook(({ p }: { p: string | null }) => useOffers(p), { initialProps: { p: project } });
const aborted = (): boolean[] => asked.map((a) => a.signal.aborted);

it('aborts the read when the sheet closes, and shows no error for it', async () => {
  const { result, rerender } = mount('/abs/alpha');
  expect(aborted()).toEqual([false]);
  rerender({ p: null });
  await act(async () => {});
  expect(aborted()).toEqual([true]);
  expect(result.current).toMatchObject({ offers: null, error: null });
});

it('aborts the old project’s read for a new one, whose answer lands', async () => {
  const { result, rerender } = mount('/abs/alpha');
  rerender({ p: '/abs/beta' });
  await act(async () => {});
  expect(aborted()).toEqual([true, false]);
  expect(result.current.error).toBeNull();
  await act(async () => asked[1].answer('/abs/beta'));
  await waitFor(() => expect(result.current.offers?.project).toBe('/abs/beta'));
});

it('aborts a read that a refresh replaced, and the refresh itself on unmount', async () => {
  const { result, unmount } = mount('/abs/alpha');
  act(() => void result.current.refresh());
  expect(aborted()).toEqual([true, false]);
  unmount();
  await act(async () => {});
  expect(aborted()).toEqual([true, true]);
});
