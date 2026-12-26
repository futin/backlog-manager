/**
 * @jest-environment jsdom
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import SettingsView from '../../client/src/components/settings/SettingsView';
import { TimeZoneGroup } from '../../client/src/components/settings/TimeZoneGroup';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import { TimeZoneProvider, useTimeZone } from '../../client/src/hooks/TimeZoneContext';
import { TrackersProvider } from '../../client/src/hooks/TrackersContext';
import { POLL_FETCH_TIMEOUT_MS } from '../../client/src/lib/http';
import { SETTINGS_STORAGE_KEY } from '../../client/src/lib/settings';
import { browserTimeZone, formatZonedClock } from '../../client/src/lib/time-zone';
import type { AgentsStatus, TimeZoneSetting } from '../../shared/types';
import { hungFetch } from '../helpers/abort-reaches-fetch';
import { NoGitlab } from '../helpers/no-gitlab';
import { settle } from '../helpers/settle';

/**
 * #241's Settings card: `Time zone` on Settings › General — one Select over the platform's zones, its first option "unset", writing
 * `POST /api/settings/timezone` through `TimeZoneProvider`. The card is rendered bare (inside its provider) for the control, and through `SettingsView` only
 * for the question that is about the page.
 */

const AGENTS_STATUS: AgentsStatus = {
  enabled: true,
  reachable: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'auto',
  projectPaths: []
};

function respond(status: number, body: unknown): Promise<Response> {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as unknown as Response);
}

/** `GET /api/settings/timezone` answers `get`; its POST answers `post(body)` — by default echoing the body, as the server does for a canonical id. Anything
 *  else is the agents status, which is all `SettingsView`'s other cards need to mount quietly. */
function stubFetch(opts: { get: TimeZoneSetting; post?: (body: TimeZoneSetting) => { status: number; body: unknown } }): jest.Mock {
  const fn = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/settings/timezone')) {
      if (init?.method === 'POST') {
        const answer = (opts.post ?? ((b) => ({ status: 200, body: b })))(JSON.parse(String(init.body ?? '{}')));
        return respond(answer.status, answer.body);
      }
      return respond(200, opts.get);
    }
    return respond(200, AGENTS_STATUS);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

const posts = (fn: jest.Mock) =>
  fn.mock.calls.filter(([url, init]) => String(url).endsWith('/api/settings/timezone') && (init as RequestInit)?.method === 'POST');

function renderCard() {
  render(
    <TimeZoneProvider>
      <TimeZoneGroup />
    </TimeZoneProvider>
  );
}

describe('TimeZoneGroup', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => cleanup());

  it('reads "Each browser\'s own (…)" while the server holds no zone', async () => {
    const fn = stubFetch({ get: { timeZone: null } });
    renderCard();

    const select = (await screen.findByRole('combobox', { name: 'Time zone' })) as HTMLSelectElement;
    await waitFor(() => expect(fn.mock.calls.some(([url]) => String(url).endsWith('/api/settings/timezone'))).toBe(true));
    expect(select.value).toBe('');
    expect(select.selectedOptions[0]).toHaveTextContent(`Each browser's own (${browserTimeZone()})`);
    expect(document.querySelector('.ui-sheet-title')).toHaveTextContent('Time zone');
    expect(document.querySelector('.ui-pill-neutral')).toHaveTextContent('this machine');
    expect([...select.options].map((o) => o.value)).toEqual(expect.arrayContaining(['', 'UTC', 'Europe/Belgrade']));
    // Labels carry the zone's offset, and a zero offset reads `UTC` (the value stays the bare id).
    expect((select.querySelector('option[value="UTC"]') as HTMLOptionElement).textContent).toBe('UTC · UTC');
    expect((select.querySelector('option[value="Europe/Belgrade"]') as HTMLOptionElement).textContent).toMatch(/^Europe\/Belgrade · UTC\+[12]$/);
  });

  it('posts exactly {"timeZone":"Europe/Belgrade"} and shows the answer', async () => {
    const fn = stubFetch({ get: { timeZone: null } });
    renderCard();

    const select = (await screen.findByRole('combobox', { name: 'Time zone' })) as HTMLSelectElement;
    await userEvent.selectOptions(select, 'Europe/Belgrade');

    await waitFor(() => expect(select.value).toBe('Europe/Belgrade'));
    expect(posts(fn)).toHaveLength(1);
    expect(String((posts(fn)[0][1] as RequestInit).body)).toBe('{"timeZone":"Europe/Belgrade"}');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('posts {"timeZone":null} for the first option', async () => {
    const fn = stubFetch({ get: { timeZone: 'Europe/Belgrade' } });
    renderCard();

    const select = (await screen.findByRole('combobox', { name: 'Time zone' })) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('Europe/Belgrade'));
    await userEvent.selectOptions(select, '');

    await waitFor(() => expect(select.value).toBe(''));
    expect(posts(fn)).toHaveLength(1);
    expect(String((posts(fn)[0][1] as RequestInit).body)).toBe('{"timeZone":null}');
  });

  it('shows the refusal and keeps the server value on a 400', async () => {
    stubFetch({ get: { timeZone: 'UTC' }, post: () => ({ status: 400, body: { error: 'boom' } }) });
    renderCard();

    const select = (await screen.findByRole('combobox', { name: 'Time zone' })) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('UTC'));
    await userEvent.selectOptions(select, 'Europe/Belgrade');

    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved — boom. The value shown is the one still on the server.');
    expect(select.value).toBe('UTC');
  });

  it('keeps a stored zone this browser does not list selectable, rather than reading as the first option', async () => {
    stubFetch({ get: { timeZone: 'Mars/Olympus' } });
    renderCard();

    const select = (await screen.findByRole('combobox', { name: 'Time zone' })) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('Mars/Olympus'));
  });
});

describe('TimeZoneProvider with a stored zone this browser rejects', () => {
  afterEach(() => cleanup());

  /** A reader the way every board surface reads: `zone` straight into a formatter, mid-render. */
  function Clock() {
    const { zone, stored } = useTimeZone();
    return (
      <p data-testid="clock">
        {stored ?? 'unset'} · {zone} · {formatZonedClock(Date.parse('2026-09-01T22:30:00Z'), zone)}
      </p>
    );
  }

  it('draws in the browser zone instead of throwing mid-render', async () => {
    // An id picked on a newer engine (`America/Coyhaique` on old ICU) reaches this browser as one `Intl` throws a RangeError on.
    stubFetch({ get: { timeZone: 'Mars/Olympus' } });
    render(
      <TimeZoneProvider>
        <Clock />
      </TimeZoneProvider>
    );

    await waitFor(() => expect(screen.getByTestId('clock')).toHaveTextContent(/^Mars\/Olympus/));
    expect(screen.getByTestId('clock')).toHaveTextContent(
      `Mars/Olympus · ${browserTimeZone()} · ${formatZonedClock(Date.parse('2026-09-01T22:30:00Z'), browserTimeZone())}`
    );
  });
});

describe('the Time zone card, by page', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => cleanup());

  async function renderView(scope: 'general' | 'dashboards') {
    if (scope === 'dashboards') localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ settingsScope: 'dashboards' }));
    render(
      <SettingsProvider>
        <TrackersProvider>
          <TimeZoneProvider>
            <NoGitlab><SettingsView /></NoGitlab>
          </TimeZoneProvider>
        </TrackersProvider>
      </SettingsProvider>
    );
    await settle();
  }

  const titles = () => [...document.querySelectorAll('.set-group .ui-sheet-title')].map((el) => el.textContent);

  it('is on General, under the Dispatch card', async () => {
    stubFetch({ get: { timeZone: null } });
    await renderView('general');
    await screen.findByRole('combobox', { name: 'Time zone' });

    expect(titles().indexOf('Time zone')).toBe(titles().indexOf('Dispatch') + 1);
  });

  it('is not on Dashboards', async () => {
    stubFetch({ get: { timeZone: null } });
    await renderView('dashboards');

    expect(titles()).not.toContain('Time zone');
    expect(screen.queryByRole('combobox', { name: 'Time zone' })).toBeNull();
  });
});

describe('TimeZoneProvider — a read that never answers (#915)', () => {
  const realFetch = global.fetch;
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    cleanup();
    jest.useRealTimers();
    global.fetch = realFetch;
  });

  it('is aborted at POLL_FETCH_TIMEOUT_MS', async () => {
    const fn = hungFetch();
    global.fetch = fn as unknown as typeof fetch;
    render(<TimeZoneProvider>{null}</TimeZoneProvider>);
    expect(fn).toHaveBeenCalledTimes(1);
    const [url, init] = fn.mock.calls[0];
    expect(url).toBe('/api/settings/timezone');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(POLL_FETCH_TIMEOUT_MS - 1);
    });
    expect(init?.signal?.aborted).toBe(false);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(init?.signal?.aborted).toBe(true);
  });
});
