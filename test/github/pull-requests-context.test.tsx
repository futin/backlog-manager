/**
 * @jest-environment jsdom
 */
import { render, screen, act } from '@testing-library/react';
import '@testing-library/jest-dom';

import { PullRequestsProvider, usePullRequestsContext } from '../../client/src/hooks/PullRequestsContext';

/**
 * The provider's disable → enable flip: the previous read must not be exposed while the freshly mounted reader has not yet reported. The tracker answer and the
 * reader are stubbed, so the test sees only the provider's own state.
 */
let trackers: { projects: { source: string }[] } | null;
const FIRST = { token: true, repos: [] };
jest.mock('../../client/src/hooks/TrackersContext', () => ({ useTrackersContext: () => ({ data: trackers }) }));
jest.mock('../../client/src/lib/tracker', () => ({ hasTracker: (p: { source: string }[]) => p.some((x) => x.source === 'github') }));
let readerData: typeof FIRST | null = null;
const LIVE = { repo: 'futin/x', number: 5, live: { sessionId: 's1' }, outcome: null };
let readerResolves: (typeof LIVE)[] = [];
const refresh = () => Promise.resolve(null);
const readerPress = jest.fn(() => Promise.resolve(null));
let readerPressing: { repo: string | null } | null = null;
jest.mock('../../client/src/hooks/usePullRequests', () => ({
  usePullRequests: () => {
    // Set by the test: the first reader answers at once; the remounted one reports nothing yet, so only the provider's own state can show an old read.
    return { data: readerData, error: null, refresh, resolves: readerResolves, press: readerPress, pressing: readerPressing };
  }
}));

// Every render's value, because the stale read lived for one render before the new reader's effect replaced it — a settled DOM cannot show it.
let seen: string[] = [];
function Probe() {
  const v = usePullRequestsContext();
  seen.push(`${v.enabled}:${v.data === null ? 'null' : 'data'}`);
  return <p data-testid="p">{`${v.enabled}:${v.data === null ? 'null' : 'data'}`}</p>;
}

const tree = () => (
  <PullRequestsProvider>
    <Probe />
  </PullRequestsProvider>
);

it('clears the stale read when the shell stops reading, so a re-enable does not expose it', () => {
  readerData = FIRST;
  trackers = { projects: [{ source: 'github' }] };
  const { rerender } = render(tree());
  expect(screen.getByTestId('p')).toHaveTextContent('true:data');
  trackers = { projects: [] };
  readerData = null;
  act(() => rerender(tree()));
  expect(screen.getByTestId('p')).toHaveTextContent('false:null');
  trackers = { projects: [{ source: 'github' }] };
  seen = [];
  act(() => rerender(tree()));
  expect(screen.getByTestId('p')).toHaveTextContent('true:null');
  expect(seen).not.toContain('true:data');
});

it("hands the reader's resolves through while enabled, and [] while disabled", () => {
  readerData = FIRST;
  readerResolves = [LIVE];
  trackers = { projects: [{ source: 'github' }] };
  let value: ReturnType<typeof usePullRequestsContext> | null = null;
  function Grab() {
    value = usePullRequestsContext();
    return null;
  }
  const grab = () => (
    <PullRequestsProvider>
      <Grab />
    </PullRequestsProvider>
  );
  const { rerender } = render(grab());
  expect(value!.resolves).toEqual([LIVE]);
  trackers = { projects: [] };
  act(() => rerender(grab()));
  expect(value!.enabled).toBe(false);
  expect(value!.resolves).toEqual([]);
});

it('passes press and pressing through while enabled; disabled, press resolves null without asking anything', async () => {
  readerData = FIRST;
  readerPressing = { repo: 'futin/a' };
  readerPress.mockClear();
  trackers = { projects: [{ source: 'github' }] };
  let value: ReturnType<typeof usePullRequestsContext> | null = null;
  function Grab() {
    value = usePullRequestsContext();
    return null;
  }
  const grab = () => (
    <PullRequestsProvider>
      <Grab />
    </PullRequestsProvider>
  );
  const { rerender } = render(grab());
  expect(value!.pressing).toEqual({ repo: 'futin/a' });
  // The reader reports upward through an effect keyed on its parts: a new `pressing` beside the SAME `data` must still reach the context.
  readerPressing = { repo: 'futin/b' };
  act(() => rerender(grab()));
  expect(value!.pressing).toEqual({ repo: 'futin/b' });
  readerPressing = null;
  act(() => rerender(grab()));
  expect(value!.pressing).toBeNull();
  readerPressing = { repo: 'futin/a' };
  act(() => rerender(grab()));
  await value!.press('futin/a');
  expect(readerPress).toHaveBeenCalledWith('futin/a');
  trackers = { projects: [] };
  act(() => rerender(grab()));
  readerPress.mockClear();
  expect(value!.pressing).toBeNull();
  await expect(value!.press(null)).resolves.toBeNull();
  expect(readerPress).not.toHaveBeenCalled();
});
