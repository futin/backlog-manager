/**
 * @jest-environment jsdom
 */
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';

import { useOrchestrateDraft } from '../../client/src/hooks/useOrchestrateDraft';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import { daysAgoDate, daysAgoStamp } from '../helpers/dates';
import { homeOnly, proSuggested } from '../helpers/offers';
import { DEFAULT_REVIEW_CONFIG } from '../../shared/agent';
import type { BacklogItem, ItemHold, PermissionMode, Points, ProjectOffers, ReviewConfig } from '../../shared/types';

/**
 * #306 step 6 — the permission mode follows the host ceiling. Before it the hook seeded `mode` once, from the ceiling at mount, and never looked again: a
 * ceiling that dropped while the sheet was open left a pick above it, sent with Start, and refused by the server. Now the pick is stored and the sent value
 * is derived in render, `mergeMode`'s pattern — so a ceiling that rises again gives the pick back.
 */

const realFetch = global.fetch;

/** The bodies posted to `POST /api/agents/orchestrate`, in order. */
let launches: { ids?: string[]; machine?: string; review?: ReviewConfig }[] = [];
/** What `GET /api/dashboards/offers` answers. */
let offers: ProjectOffers;

beforeEach(() => {
  launches = [];
  offers = homeOnly();
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const answer = (body: unknown): Promise<Response> => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
    if (url.includes('/api/dashboards/offers')) return answer(offers);
    if (url.endsWith('/api/settings/review')) return answer(DEFAULT_REVIEW_CONFIG);
    if (url.includes('/api/agents/branches')) return answer({ branches: ['main'] });
    if (url.includes('/api/agents/merge-check')) return answer({ covered: true, source: null, missing: [], blocked: [], unread: [] });
    if (url.includes('/api/items/uncommitted')) return answer({ paths: [], absent: [], known: true });
    if (url.endsWith('/api/agents/orchestrate')) {
      launches.push(JSON.parse(String(init?.body)) as (typeof launches)[number]);
      return answer({ sessionId: 'sess-1' });
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  }) as jest.Mock;
});

afterEach(() => {
  global.fetch = realFetch;
});

const wrapper = ({ children }: { children: ReactNode }) => <SettingsProvider>{children}</SettingsProvider>;

function renderDraft(spawnMaxPermission: PermissionMode | null) {
  return renderHook(
    ({ ceiling }: { ceiling: PermissionMode | null }) =>
      useOrchestrateDraft({ project: '/abs/alpha', source: 'files', items: [], spawnMaxPermission: ceiling, now: Date.now(), refresh: () => {}, onClose: () => {} }),
    { wrapper, initialProps: { ceiling: spawnMaxPermission } }
  );
}

describe('useOrchestrateDraft — mode', () => {
  it('clamps a pick to a ceiling that drops, and gives it back when the ceiling rises', async () => {
    const { result, rerender } = renderDraft('acceptEdits');
    await waitFor(() => expect(result.current.runOn.loading).toBe(false));
    act(() => result.current.setMode('acceptEdits'));
    expect(result.current.mode).toBe('acceptEdits');
    rerender({ ceiling: 'plan' });
    expect(result.current.mode).toBe('plan');
    rerender({ ceiling: 'acceptEdits' });
    expect(result.current.mode).toBe('acceptEdits');
  });

  it('seeds auto under a ceiling above it', async () => {
    const { result } = renderDraft('bypassPermissions');
    await waitFor(() => expect(result.current.runOn.loading).toBe(false));
    expect(result.current.mode).toBe('auto');
  });
});

/** The story-points fixture: `#1` 3, `#2` 5, `#3` 2, `#4` 8, `#5` 13 and `#6` not scored, in queue order. */
function scored(n: number, points?: Points): BacklogItem {
  return {
    id: `#${n}`,
    title: `item ${n}`,
    created: daysAgoDate(2),
    started: '',
    tags: [],
    updated: '',
    lastCommit: '',
    phase: '',
    groomElapsed: 0,
    executeElapsed: 0,
    groomTokens: 0,
    executeTokens: 0,
    kind: '',
    section: 'tasks',
    status: 'open',
    project: 'alpha',
    projectPath: '/abs/alpha',
    groomed: true,
    path: `gh:futin/alpha#${n}`,
    source: 'github',
    url: null,
    assignee: null,
    untyped: false,
    ...(points === undefined ? {} : { points })
  };
}
const SIX = [scored(1, 3), scored(2, 5), scored(3, 2), scored(4, 8), scored(5, 13), scored(6)];

async function open(items: BacklogItem[] = SIX) {
  const onClose = jest.fn();
  const view = renderHook(
    (props: { items: BacklogItem[] }) =>
      useOrchestrateDraft({ project: '/abs/alpha', source: 'github', items: props.items, spawnMaxPermission: 'acceptEdits', now: Date.now(), refresh: () => {}, onClose }),
    { wrapper, initialProps: { items } }
  );
  await waitFor(() => expect(view.result.current.runOn.loading).toBe(false));
  const draft = () => view.result.current;
  /** The ticked ids of the WHOLE queue, hidden rows included. */
  const ticked = () => draft().queueIds.filter((id) => draft().isSelected(id));
  const limit = (max: Points | null) => act(() => draft().setMaxPoints(max));
  const launch = async () => {
    act(() => draft().start());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    return launches[launches.length - 1];
  };
  return { ...view, draft, ticked, limit, launch };
}

/**
 * The points limit narrows what the sheet SHOWS and what the run gets, never what the person ticked: `selected` keeps speaking about the whole queue, so
 * going back to "any" gives every tick back.
 */
describe('useOrchestrateDraft — the points limit', () => {
  it('opens on "any", and a new mount after a limit opens on "any" again', async () => {
    const first = await open();
    expect(first.draft().maxPoints).toBeNull();
    first.limit(5);
    expect(first.draft().maxPoints).toBe(5);
    first.unmount();
    expect((await open()).draft().maxPoints).toBeNull();
  });

  it('sends the visible ids when nothing was touched', async () => {
    const { limit, launch, draft } = await open();
    limit(5);
    expect(draft().visible.map((r) => r.item.id)).toEqual(['#1', '#2', '#3']);
    expect((await launch()).ids).toEqual(['#1', '#2', '#3']);
  });

  it('sends ids even when every row passes the limit', async () => {
    const { limit, launch } = await open(SIX.slice(0, 5));
    limit(13);
    expect((await launch()).ids).toEqual(['#1', '#2', '#3', '#4', '#5']);
  });

  it('selects none and all of the visible rows only, and keeps a hidden tick as it was', async () => {
    const { limit, draft, ticked } = await open();
    act(() => draft().toggle('#4'));
    limit(5);
    act(() => draft().selectNone());
    limit(null);
    expect(ticked()).toEqual(['#5', '#6']);
    limit(5);
    act(() => draft().selectAll());
    limit(null);
    expect(ticked()).toEqual(['#1', '#2', '#3', '#5', '#6']);
  });

  it('is the whole-queue request again after select none, select all and "any"', async () => {
    const { limit, draft, launch } = await open();
    limit(5);
    act(() => draft().selectNone());
    act(() => draft().selectAll());
    limit(null);
    expect('ids' in (await launch())).toBe(false);
  });

  it('is narrowed by a visible unticked row, never by a hidden one', async () => {
    const { limit, draft } = await open();
    act(() => draft().toggle('#4'));
    limit(5);
    expect(draft().narrowed).toBe(false);
    act(() => draft().toggle('#2'));
    expect(draft().narrowed).toBe(true);
  });

  it('refuses start once the polled queue is empty under a limit', async () => {
    const { limit, draft, rerender } = await open();
    limit(5);
    rerender({ items: [] });
    expect(draft().refusal).toBe('nothing groomed and open in this project');
    expect(draft().emptySelection).toBe(true);
    act(() => draft().start());
    expect(draft().busy).toBe(false);
    expect(launches).toEqual([]);
  });

  it('refuses start when the only open items are ungroomed, and lets go once one is groomed', async () => {
    const { draft, rerender, launch } = await open([{ ...scored(1, 2), groomed: false }]);
    expect(draft().refusal).toBe('nothing groomed and open in this project');
    act(() => draft().start());
    expect(launches).toEqual([]);
    rerender({ items: [scored(1, 2)] });
    expect(draft().refusal).toBeNull();
    expect('ids' in (await launch())).toBe(false);
  });

  it('ticks a newly groomed row under the limit, since the set was never narrowed', async () => {
    const { limit, draft, rerender } = await open();
    limit(5);
    rerender({ items: [...SIX, scored(7, 2)] });
    expect(draft().selectedIds).toEqual(['#1', '#2', '#3', '#7']);
  });

  it('keeps a hand order for the visible rows, and has the hidden ones back under "any"', async () => {
    const { limit, draft } = await open();
    act(() => draft().move(2, -1));
    limit(5);
    expect(draft().arranged).toEqual(['#1', '#3', '#2']);
    limit(null);
    expect(draft().arranged).toEqual(['#1', '#3', '#2', '#4', '#5', '#6']);
  });

  // `#3` fits the limit and `#4` does not, so only the first is one of the rows `select none` and `select all` speak about, in progress or not.
  it('gives select none and select all the held rows the limit would show, and leaves the others their tick', async () => {
    const { limit, draft, ticked, rerender } = await open();
    const stamped = SIX.map((i) => (i.id === '#3' || i.id === '#4' ? { ...i, started: daysAgoStamp(0) } : i));
    rerender({ items: stamped });
    limit(5);
    act(() => draft().selectNone());
    expect(ticked()).toEqual(['#4', '#5', '#6']);
    rerender({ items: SIX });
    expect(draft().selectedIds).toEqual([]);

    act(() => draft().toggle('#4'));
    rerender({ items: stamped });
    act(() => draft().selectAll());
    expect(draft().narrowed).toBe(false);
    expect(ticked()).toEqual(['#1', '#2', '#3', '#5', '#6']);
  });

  it('unticks a held row with select none under "any", so it does not join a list picked by hand', async () => {
    const { draft, rerender } = await open();
    rerender({ items: SIX.map((i) => (i.id === '#3' ? { ...i, started: daysAgoStamp(0) } : i)) });
    act(() => draft().selectNone());
    act(() => draft().toggle('#1'));
    rerender({ items: SIX });
    expect(draft().selectedIds).toEqual(['#1']);
  });
});

/** An item a run stopped for a person is listed and can never be part of the run, whatever the ticks, the limit or the order say. */
describe('useOrchestrateDraft — items on hold', () => {
  const HOLD: ItemHold = { kind: 'parked', at: daysAgoStamp(1), commentId: 9001, run: 'run-1' };
  const FREE = [scored(1, 2), scored(2, 3), scored(3, 8), scored(4, 1)];
  const FOUR = FREE.map((i) => (i.id === '#2' ? { ...i, hold: HOLD } : i));
  const rowIds = (rows: { item: BacklogItem }[]): string[] => rows.map((r) => r.item.id);

  it('lists the held item in its place and counts it nowhere', async () => {
    const { draft } = await open(FOUR);
    expect(rowIds(draft().listed)).toEqual(['#1', '#2', '#3', '#4']);
    expect(rowIds(draft().queue)).toEqual(['#1', '#3', '#4']);
    expect(rowIds(draft().visible)).toEqual(['#1', '#3', '#4']);
    expect(draft().selectedIds).toEqual(['#1', '#3', '#4']);
    expect(draft().narrowed).toBe(false);
  });

  it('is still the whole-queue request when nothing was touched', async () => {
    const { launch } = await open(FOUR);
    expect('ids' in (await launch())).toBe(false);
  });

  it('sends the ticked rows without it', async () => {
    const { draft, launch } = await open(FOUR);
    act(() => draft().toggle('#3'));
    expect((await launch()).ids).toEqual(['#1', '#4']);
  });

  it('is the whole-queue request again after select none and select all', async () => {
    const { draft, launch } = await open(FOUR);
    act(() => draft().selectNone());
    act(() => draft().selectAll());
    expect('ids' in (await launch())).toBe(false);
  });

  it('never puts it in a hand order', async () => {
    const { draft, launch } = await open(FOUR);
    act(() => draft().move(1, -1));
    expect((await launch()).ids).toEqual(['#3', '#1', '#4']);
  });

  it('stays listed under every limit, and out of the ids', async () => {
    const { draft, limit, launch } = await open(FOUR);
    limit(1);
    expect(rowIds(draft().listed)).toEqual(['#2', '#4']);
    limit(5);
    expect(rowIds(draft().listed)).toEqual(['#1', '#2', '#4']);
    expect((await launch()).ids).toEqual(['#1', '#4']);
  });

  it.each([null, 5] as (Points | null)[])('refuses a queue where every item is on hold, under a limit of %s', async (max) => {
    const { draft, limit } = await open([FOUR[1]]);
    limit(max);
    expect(draft().refusal).toBe('every item in this queue is on hold. Clear a hold first.');
    expect(draft().emptySelection).toBe(true);
    act(() => draft().start());
    expect(launches).toEqual([]);
  });

  it('drops a ticked item that is stopped while the sheet is open, and has it back ticked once the hold is cleared', async () => {
    const { draft, rerender } = await open(FREE);
    act(() => draft().toggle('#3'));
    expect(draft().selectedIds).toEqual(['#1', '#2', '#4']);
    rerender({ items: FOUR });
    expect(draft().selectedIds).toEqual(['#1', '#4']);
    rerender({ items: FREE });
    expect(draft().selectedIds).toEqual(['#1', '#2', '#4']);
  });

  // Select none unticks what the reader can see. The held item was hidden by the limit, so nobody unticked it.
  it('keeps a held item ticked through a select none made while the limit hid it', async () => {
    const { draft, limit, rerender } = await open(FOUR);
    limit(1);
    act(() => draft().selectNone());
    rerender({ items: FREE });
    limit(null);
    expect(draft().isSelected('#2')).toBe(true);
    expect(draft().isSelected('#4')).toBe(false);
  });

  // Otherwise the request would become the whole queue, and take the unticked item if its hold were cleared before its turn.
  it('still sends a list when the one unticked item is the one on hold', async () => {
    const { draft, rerender, launch } = await open(FREE);
    act(() => draft().toggle('#2'));
    rerender({ items: FOUR });
    expect(draft().narrowed).toBe(true);
    expect((await launch()).ids).toEqual(['#1', '#3', '#4']);
  });

  it('keeps a row in progress hidden and counted beside it', async () => {
    const { draft } = await open([FOUR[1], { ...scored(5, 1), started: daysAgoStamp(0) }]);
    expect(rowIds(draft().listed)).toEqual(['#2']);
    expect(draft().inProgress).toBe(1);
    expect(draft().refusal).toBe('every item in this queue is on hold. Clear a hold first.');
  });
});

/**
 * #1043: the sheet's reviewer is seeded from THIS machine's saved setting, and a run on another machine reads its own. An untouched pick therefore goes with
 * the request to a remote and stays out of it on Home, where the run reads the very setting the pick came from.
 */
describe('useOrchestrateDraft — the reviewer', () => {
  it('sends an untouched pick to another machine', async () => {
    offers = proSuggested();
    const { launch, draft } = await open();
    await waitFor(() => expect(draft().review).toEqual(DEFAULT_REVIEW_CONFIG));
    expect(await launch()).toMatchObject({ machine: 'Pro', review: DEFAULT_REVIEW_CONFIG });
  });

  it('sends no review for the same pick on Home', async () => {
    const { launch, draft } = await open();
    await waitFor(() => expect(draft().review).toEqual(DEFAULT_REVIEW_CONFIG));
    expect('review' in (await launch())).toBe(false);
  });
});
