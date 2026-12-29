/**
 * @jest-environment jsdom
 */
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import '@testing-library/jest-dom';

import { HeadlessPluginsGroup } from '../../client/src/components/settings/HeadlessPluginsGroup';
import { ReviewerGroup } from '../../client/src/components/settings/ReviewerGroup';
import { TickGroup } from '../../client/src/components/settings/TickGroup';
import { TimeZoneGroup } from '../../client/src/components/settings/TimeZoneGroup';
import { ReviewerFields } from '../../client/src/components/ui/ReviewerFields';
import { TimeZoneProvider, useTimeZone } from '../../client/src/hooks/TimeZoneContext';
import { useHeadlessSetting } from '../../client/src/hooks/useHeadlessSetting';
import { useReviewSetting } from '../../client/src/hooks/useReviewSetting';
import type { SaveError } from '../../client/src/hooks/useSettingSave';
import { useTicks } from '../../client/src/hooks/useTicks';
import { useWatchdog } from '../../client/src/hooks/useWatchdog';
import { SETTING_REREAD_MS } from '../../client/src/hooks/useWholeSetting';
import { DEFAULT_REVIEW_CONFIG } from '../../shared/agent';
import { DEFAULT_WATCHDOG_CONFIG } from '../../shared/types';
import type { ReviewConfig, TickConfig, TicksPayload, WatchdogStatus } from '../../shared/types';

/**
 * `useSettingSave` (#1024), run through every hook built on it: one table, so a rule fixed for one card cannot be missing from another. Each entry says how
 * its hook reads, saves and answers the setting numbered 1, 2 or 3 — the numbers stand for three different values, whatever the setting is. Every request
 * is held until the test answers it, because all of these cases are about the ORDER two answers land in.
 */

const UNSURE = 'the server did not answer — the change may or may not be saved';

type Held = { method: string; url: string; body: unknown; answer: (body: unknown, status?: number) => Promise<void>; drop: () => Promise<void> };

let held: Held[];
const gets = () => held.filter((h) => h.method === 'GET');
const posts = () => held.filter((h) => h.method === 'POST');

const flush = () => act(async () => void (await jest.advanceTimersByTimeAsync(0)));
const focus = () => act(async () => void window.dispatchEvent(new Event('focus')));

type Reading = { value: unknown; saveError: SaveError | null; save: (n: number) => Promise<unknown> };
interface Entry {
  use: () => Reading;
  wrapper?: (p: { children: ReactNode }) => ReactNode;
  /** What `use().value` reads for setting `n`. */
  value: (n: number) => unknown;
  get: (n: number) => unknown;
  /** The POST's body, and the server's answer to it. */
  body: (n: number) => unknown;
  answer: (n: number) => unknown;
}

const tickConfig = (over: Partial<TickConfig>): TickConfig => ({
  haltAfter: 1,
  maxPlans: 3,
  maxPrs: 2,
  lowRiskAutoMerge: false,
  maxUsage: null,
  maxPoints: null,
  source: 'file',
  ...over
});
const ticks = (over: Partial<TickConfig>): TicksPayload => ({ config: tickConfig(over), projects: [] });
const watchdog = (maxAttempts: number): WatchdogStatus => ({
  phase: 'idle',
  nextTickAt: null,
  config: { ...DEFAULT_WATCHDOG_CONFIG, maxAttempts },
  watching: [],
  events: []
});
const review = (smallMaxLines: number): ReviewConfig => ({ ...DEFAULT_REVIEW_CONFIG, smallMaxLines });
const headless = (n: number) => ({ enabled: true, plugins: ['backlog-manager', `plugin-${n}`] });
const ZONES = ['', 'UTC', 'Europe/Belgrade', 'Asia/Tokyo'];

const HOOKS: Record<string, Entry> = {
  useTicks: {
    use: () => {
      const { data, saveError, save } = useTicks({ live: false });
      return { value: data?.config.haltAfter, saveError, save: (n) => save({ haltAfter: n }) };
    },
    value: (n) => n,
    get: (n) => ticks({ haltAfter: n }),
    body: (n) => ({ haltAfter: n }),
    answer: (n) => ticks({ haltAfter: n })
  },
  useWatchdog: {
    use: () => {
      const { status, saveError, save } = useWatchdog({ live: false });
      return { value: status?.config.maxAttempts, saveError, save: (n) => save({ maxAttempts: n }) };
    },
    value: (n) => n,
    get: watchdog,
    body: (n) => ({ maxAttempts: n }),
    answer: watchdog
  },
  TimeZoneProvider: {
    use: () => {
      const { stored, saveError, save } = useTimeZone();
      return { value: stored, saveError, save: (n) => save(ZONES[n]) };
    },
    wrapper: ({ children }) => <TimeZoneProvider>{children}</TimeZoneProvider>,
    value: (n) => ZONES[n],
    get: (n) => ({ timeZone: ZONES[n] }),
    body: (n) => ({ timeZone: ZONES[n] }),
    answer: (n) => ({ timeZone: ZONES[n] })
  },
  useReviewSetting: {
    use: () => {
      const { config, saveError, save } = useReviewSetting();
      return { value: config?.smallMaxLines, saveError, save: (n) => save(review(n)) };
    },
    value: (n) => n,
    get: review,
    body: review,
    answer: review
  },
  useHeadlessSetting: {
    use: () => {
      const { setting, saveError, save } = useHeadlessSetting();
      return { value: setting?.config.plugins[1], saveError, save: (n) => save(headless(n)) };
    },
    value: (n) => `plugin-${n}`,
    get: (n) => ({ config: headless(n), source: 'file', error: null }),
    body: headless,
    answer: headless
  }
};

const realFetch = global.fetch;

beforeEach(() => {
  jest.useFakeTimers();
  held = [];
  global.fetch = jest.fn(
    (url: string, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        held.push({
          method: init?.method ?? 'GET',
          url,
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
          answer: async (body, status = 200) => {
            resolve({ ok: status < 300, status, json: () => Promise.resolve(body) } as Response);
            await flush();
          },
          drop: async () => {
            reject(new TypeError('Failed to fetch'));
            await flush();
          }
        });
      })
  ) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
  global.fetch = realFetch;
});

describe.each(Object.entries(HOOKS))('%s saves through useSettingSave', (_name, h) => {
  const mount = () => renderHook(h.use, { wrapper: h.wrapper as never });
  const saving = (r: { current: Reading }, n: number) => act(async () => void r.current.save(n));

  it('a GET out when the POST answers does not put the old value back', async () => {
    const { result } = mount();
    await saving(result, 2);
    await posts()[0].answer(h.answer(2));
    expect(result.current.value).toEqual(h.value(2));

    await gets()[0].answer(h.get(1));
    expect(result.current.value).toEqual(h.value(2));
  });

  it('two quick edits are two POSTs in order, and the last value is on screen throughout', async () => {
    const { result } = mount();
    await gets()[0].answer(h.get(1));
    await saving(result, 2);
    expect(result.current.value).toEqual(h.value(2));
    await saving(result, 3);
    expect(result.current.value).toEqual(h.value(3));
    expect(posts().map((p) => p.body)).toEqual([h.body(2)]);

    await posts()[0].answer(h.answer(2));
    expect(result.current.value).toEqual(h.value(3));
    expect(posts().map((p) => p.body)).toEqual([h.body(2), h.body(3)]);

    await posts()[1].answer(h.answer(3));
    expect(result.current.value).toEqual(h.value(3));
    expect(result.current.saveError).toBeNull();
  });

  it('a refusal puts the old value back and carries the server’s sentence, with no re-read', async () => {
    const { result } = mount();
    await gets()[0].answer(h.get(1));
    await saving(result, 2);
    await posts()[0].answer({ error: 'nope' }, 409);

    expect(result.current.value).toEqual(h.value(1));
    expect(result.current.saveError).toMatchObject({ message: 'nope', refused: true, valueKnown: true });
    expect(gets()).toHaveLength(1);
  });

  it('a dropped connection is not a refusal: it reads again and shows what the server holds', async () => {
    const { result } = mount();
    await gets()[0].answer(h.get(1));
    await saving(result, 2);
    await posts()[0].drop();

    expect(result.current.saveError).toMatchObject({ message: UNSURE, refused: false, valueKnown: false });
    expect(gets()).toHaveLength(2);

    // The write had landed: only its answer was lost.
    await gets()[1].answer(h.get(2));
    expect(result.current.value).toEqual(h.value(2));
    expect(result.current.saveError).toMatchObject({ message: UNSURE, refused: false, valueKnown: true });
  });

  // The API applied the write and died before answering, so the proxy speaks for it; or the route wrote and then failed to read its answer back.
  it.each([
    ['with no sentence', null, 'request failed (500) — the change may or may not be saved'],
    ['with the server’s own sentence', { error: 'database unavailable' }, 'database unavailable']
  ])('a 5xx %s is not a refusal either: the write may have landed, so it reads again', async (_how, body, message) => {
    const { result } = mount();
    await gets()[0].answer(h.get(1));
    await saving(result, 2);
    await posts()[0].answer(body, 500);

    expect(result.current.saveError).toMatchObject({ message, refused: false, valueKnown: false });
    expect(gets()).toHaveLength(2);
    await gets()[1].answer(h.get(2));
    expect(result.current.value).toEqual(h.value(2));
    expect(result.current.saveError).toMatchObject({ message, refused: false, valueKnown: true });
  });

  it('a refusal before any read has landed does not call the value on screen the server’s', async () => {
    const { result } = mount();
    await gets()[0].drop();
    await saving(result, 2);
    await posts()[0].answer({ error: 'nope' }, 400);
    expect(result.current.saveError).toMatchObject({ message: 'nope', refused: true, valueKnown: false });
  });

  it('a GET asked before an unanswered save does not say what the server holds; the one asked after it does', async () => {
    const { result } = mount();
    await saving(result, 2);
    await posts()[0].drop();
    await gets()[0].answer(h.get(1));
    expect(result.current.saveError).toMatchObject({ refused: false, valueKnown: false });

    expect(gets()).toHaveLength(2);
    await gets()[1].answer(h.get(2));
    expect(result.current.value).toEqual(h.value(2));
    expect(result.current.saveError).toMatchObject({ valueKnown: true });
  });

  it('a re-read still out when a later save is answered does not put its older value back', async () => {
    const { result } = mount();
    await gets()[0].answer(h.get(1));
    await saving(result, 2);
    await posts()[0].drop();
    await saving(result, 3);
    await posts()[1].answer(h.answer(3));
    await gets()[1].answer(h.get(2));
    expect(result.current.value).toEqual(h.value(3));
  });

  it('a refusal after an unanswered save still reads again, because the first one may have landed', async () => {
    const { result } = mount();
    await gets()[0].answer(h.get(1));
    await saving(result, 2);
    await saving(result, 3);
    await posts()[0].drop();
    expect(result.current.saveError).toBeNull();
    await posts()[1].answer({ error: 'nope' }, 409);

    expect(result.current.saveError).toMatchObject({ message: 'nope', refused: true, valueKnown: false });
    expect(gets()).toHaveLength(2);
    await gets()[1].answer(h.get(2));
    expect(result.current.value).toEqual(h.value(2));
    expect(result.current.saveError).toMatchObject({ valueKnown: true });
  });

  it('a save resolves to its own outcome', async () => {
    const { result } = mount();
    await gets()[0].answer(h.get(1));
    const seen: unknown[] = [];
    await act(async () => void result.current.save(2).then((m) => seen.push(m)));
    await posts()[0].answer({ error: 'nope' }, 409);
    await act(async () => void result.current.save(2).then((m) => seen.push(m)));
    await posts()[1].answer(h.answer(2));
    expect(seen).toEqual(['nope', null]);
  });
});

/* A patch names one key, so a queued patch for ANOTHER key does not carry the change the first one lost. */
describe('patches of different keys', () => {
  const mount = async () => {
    const view = renderHook(() => useTicks({ live: false }));
    await gets()[0].answer(ticks({}));
    await act(async () => {
      void view.result.current.save({ haltAfter: 4 });
      void view.result.current.save({ maxPlans: 5 });
      void view.result.current.save({ maxPrs: 6 });
    });
    expect(view.result.current.data?.config).toEqual(tickConfig({ haltAfter: 4, maxPlans: 5, maxPrs: 6 }));
    return view.result;
  };

  it('merge into one follow-up', async () => {
    const result = await mount();
    await posts()[0].answer(ticks({ haltAfter: 4 }));
    expect(posts().map((p) => p.body)).toEqual([{ haltAfter: 4 }, { maxPlans: 5, maxPrs: 6 }]);
    expect(result.current.data?.config).toEqual(tickConfig({ haltAfter: 4, maxPlans: 5, maxPrs: 6 }));
  });

  it('a refused one takes back its own key only, and its refusal stays when the follow-up lands', async () => {
    const result = await mount();
    await posts()[0].answer({ error: 'nope' }, 400);
    expect(result.current.data?.config).toEqual(tickConfig({ maxPlans: 5, maxPrs: 6 }));
    // Two of the values on screen are still only the person's.
    expect(result.current.saveError).toMatchObject({ message: 'nope', refused: true, valueKnown: false });
    await posts()[1].answer(ticks({ maxPlans: 5, maxPrs: 6 }));
    expect(result.current.saveError).toMatchObject({ message: 'nope', refused: true, valueKnown: true });
    expect(result.current.data?.config).toEqual(tickConfig({ maxPlans: 5, maxPrs: 6 }));
  });
});

/* A reset is no settings save, but it is a write whose answer replaces the same payload, so the same two rules hold for it. */
describe('useTicks().reset', () => {
  it('retires a GET that was out, and calls a lost answer unsure', async () => {
    const { result } = renderHook(() => useTicks({ live: false }));
    await act(async () => void result.current.reset('/r/a'));
    await posts()[0].answer(ticks({ haltAfter: 7 }));
    await gets()[0].answer(ticks({}));
    expect(result.current.data?.config.haltAfter).toBe(7);

    const seen: unknown[] = [];
    await act(async () => void result.current.reset('/r/a').then((m) => seen.push(m)));
    await posts()[1].drop();
    expect(seen).toEqual([UNSURE]);
    expect(gets()).toHaveLength(2);
    await gets()[1].answer(ticks({ haltAfter: 8 }));
    expect(result.current.data?.config.haltAfter).toBe(8);
  });

  it('reads again after a 5xx, and not after a refusal', async () => {
    const { result } = renderHook(() => useTicks({ live: false }));
    await gets()[0].answer(ticks({}));
    const seen: unknown[] = [];
    await act(async () => void result.current.reset('/r/a').then((m) => seen.push(m)));
    await posts()[0].answer({ error: 'no tick history for that project' }, 404);
    expect(gets()).toHaveLength(1);
    await act(async () => void result.current.reset('/r/a').then((m) => seen.push(m)));
    await posts()[1].answer(null, 500);
    expect(gets()).toHaveLength(2);
    expect(seen).toEqual(['no tick history for that project', 'request failed (500) — the change may or may not be saved']);
  });
});

describe('the error row', () => {
  it('says nothing about the server’s zone when none was ever read', async () => {
    render(
      <TimeZoneProvider>
        <TimeZoneGroup />
      </TimeZoneProvider>
    );
    await gets()[0].answer({ error: 'database unavailable' }, 503);
    await act(async () => void fireEvent.change(screen.getByRole('combobox', { name: 'Time zone' }), { target: { value: 'UTC' } }));
    await posts()[0].answer({ error: 'database unavailable' }, 503);
    expect(screen.getByRole('alert')).toHaveTextContent(/^Database unavailable\.$/);

    await gets()[1].answer({ timeZone: 'Europe/Belgrade' });
    expect(screen.getByRole('alert')).toHaveTextContent('Database unavailable. The value shown is the one still on the server.');
  });

  it('does not call the values the server’s while another pick is still on its way', async () => {
    render(<TickGroup />);
    await gets()[0].answer(ticks({}));
    await act(async () => screen.getByRole('button', { name: 'Increase Halt after' }).click());
    await act(async () => screen.getByRole('button', { name: 'Increase Plans awaiting review' }).click());
    await posts()[0].answer({ error: 'nope' }, 409);
    expect(posts()[1].body).toEqual({ maxPlans: 4 });
    expect(screen.getByRole('alert')).toHaveTextContent(/^Not saved — nope\.$/);

    await posts()[1].answer(ticks({ maxPlans: 4 }));
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved — nope. The values shown are the ones still on the server.');
  });

  it('names the server’s value only once a read has shown it, and never says "Not saved" about a save nobody answered', async () => {
    render(<TickGroup />);
    await gets()[0].answer(ticks({}));
    await act(async () => screen.getByRole('button', { name: 'Increase Halt after' }).click());
    await posts()[0].drop();
    expect(screen.getByRole('alert')).toHaveTextContent(/^The server did not answer — the change may or may not be saved\.$/);

    // The re-read fails too, and the next focus is what finds out.
    await gets()[1].drop();
    expect(screen.getByRole('alert')).not.toHaveTextContent('still on the server');
    await focus();
    await gets()[2].answer(ticks({ haltAfter: 2 }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The server did not answer — the change may or may not be saved. The values shown are the ones still on the server.'
    );
  });
});

/*
  The two cards that post their WHOLE config. An edit built on a value nobody has confirmed would carry the old one over whatever did land, so nothing can be
  edited between the lost answer and a read that worked.
*/
describe.each([
  ['Reviewer', <ReviewerGroup key="r" />, review, () => screen.getByRole('button', { name: 'Same for all groups' })],
  ['Orchestrator plugins', <HeadlessPluginsGroup key="h" />, HOOKS.useHeadlessSetting.get, () => screen.getByRole('switch')]
] as const)('%s locks while its value is unknown', (_name, card, get, press) => {
  const controls = () => [...document.querySelectorAll<HTMLButtonElement>('.set-group button:not(.set-more), .set-group input, .set-group select')];
  // The count is checked on every call: `every` over a card that draws no control at all would read as locked.
  const locked = () => {
    expect(controls().length).toBeGreaterThan(3);
    return controls().every((c) => c.disabled);
  };

  async function loseTheSaveAndTheReread(): Promise<void> {
    render(card);
    await gets()[0].answer(get(1));
    expect(locked()).toBe(false);
    await act(async () => press().click());
    await posts()[0].drop();
    expect(locked()).toBe(true);
    await gets()[1].drop();
    expect(locked()).toBe(true);
    expect(screen.getByRole('alert')).toHaveTextContent(/may or may not be saved\.$/);
  }

  it('until a retry of the read succeeds', async () => {
    await loseTheSaveAndTheReread();
    await act(async () => void (await jest.advanceTimersByTimeAsync(SETTING_REREAD_MS)));
    expect(gets()).toHaveLength(3);
    await gets()[2].answer(get(2));
    expect(locked()).toBe(false);
    expect(screen.getByRole('alert')).toHaveTextContent('The value shown is the one still on the server.');

    // One success ends the retries: the card is a one-shot read again.
    await act(async () => void (await jest.advanceTimersByTimeAsync(SETTING_REREAD_MS * 4)));
    await focus();
    expect(gets()).toHaveLength(3);
  });

  it('and a focus retries at once', async () => {
    await loseTheSaveAndTheReread();
    await focus();
    expect(gets()).toHaveLength(3);
    await gets()[2].answer(get(2));
    expect(locked()).toBe(false);
  });
});

/*
  The lock is the DOM's `disabled`, and a number typed but not committed when it falls is not covered by that: the browser may still send the blur. React drops
  no blur aimed at a disabled input (it mutes only the mouse events), so `fireEvent` stands for a browser that sends one.
*/
describe.each([
  ['Small group limit', 'spinbutton', '300'],
  ['Max reviewers', 'textbox', '']
] as const)('a draft in %s when the Reviewer card locks', (name, role, stored) => {
  it('is dropped: the blur posts nothing, and after the unlock the field shows the server’s number', async () => {
    render(<ReviewerGroup />);
    await gets()[0].answer(DEFAULT_REVIEW_CONFIG);
    await act(async () => void fireEvent.change(screen.getByRole('combobox', { name: 'Small groups — model' }), { target: { value: 'haiku' } }));
    const field = screen.getByRole<HTMLInputElement>(role, { name });
    act(() => field.focus());
    fireEvent.change(field, { target: { value: '7' } });

    await posts()[0].drop();
    expect(field.disabled).toBe(true);
    await act(async () => void fireEvent.blur(field));
    await act(async () => void fireEvent.keyDown(field, { key: 'Enter' }));
    expect(posts()).toHaveLength(1);

    // The model change had landed; the number is the one the server holds, not the draft.
    await gets()[1].answer({ ...DEFAULT_REVIEW_CONFIG, small: { ...DEFAULT_REVIEW_CONFIG.small, model: 'haiku' } });
    expect(field.disabled).toBe(false);
    expect(field.value).toBe(stored);
    expect(screen.getByRole('alert')).toHaveTextContent('The value shown is the one still on the server.');
    await act(async () => void fireEvent.blur(field));
    expect(posts()).toHaveLength(1);
  });
});

/* `commit` on its own, since the draft going back at the lock would hide a missing check there: a draft typed while the field is already disabled. */
it('a disabled number field commits nothing', () => {
  const onChange = jest.fn();
  render(<ReviewerFields value={DEFAULT_REVIEW_CONFIG} onChange={onChange} disabled />);
  const field = screen.getByRole('spinbutton', { name: 'Small group limit' });
  fireEvent.change(field, { target: { value: '7' } });
  fireEvent.blur(field);
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(onChange).not.toHaveBeenCalled();
});
