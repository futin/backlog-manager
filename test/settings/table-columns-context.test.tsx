/**
 * @jest-environment jsdom
 */
import { act, cleanup, render } from '@testing-library/react';
import '@testing-library/jest-dom';

import { TableColumnsProvider, useColumnWidths } from '../../client/src/hooks/TableColumnsContext';
import { TABLE_COLUMNS, type ColumnWidths, type TableId } from '../../shared/table-columns';
import { settle } from '../helpers/settle';

/** The context under test: `useColumnWidths` reads the one GET the provider makes and queues each table's saves through `POST /api/settings/table-columns`. */

const URL = '/api/settings/table-columns';

function entryOf(tableId: TableId, width: number): ColumnWidths {
  return Object.fromEntries(TABLE_COLUMNS[tableId].map((tableColumn) => [tableColumn.key, Math.max(width, tableColumn.floor)]));
}

function respond(status: number, body: unknown): Promise<Response> {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as unknown as Response);
}

interface Stub {
  fn: jest.Mock;
  posts: () => Array<{ tableId: TableId; widths: ColumnWidths | null }>;
}

/** GET answers `get` (or rejects when it is `'reject'`); each POST answers `post(callIndex)`. */
function stubFetch(opts: { get: unknown; post?: (index: number) => Promise<Response> }): Stub {
  let postCount = 0;
  const fn = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== URL) return respond(404, {});
    if (init?.method === 'POST') return (opts.post ?? (() => respond(200, {})))(postCount++);
    return opts.get === 'reject' ? Promise.reject(new Error('down')) : respond(200, opts.get);
  });
  global.fetch = fn as unknown as typeof fetch;
  const posts = () =>
    fn.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').map(([, init]) => JSON.parse(String((init as RequestInit).body)));
  return { fn, posts };
}

type Hook = ReturnType<typeof useColumnWidths>;

function Probe({ tableId, out }: { tableId: TableId; out: { current: Hook | null } }) {
  out.current = useColumnWidths(tableId);
  return null;
}

async function mount(tableId: TableId, bare = false) {
  const out: { current: Hook | null } = { current: null };
  const probe = <Probe tableId={tableId} out={out} />;
  render(bare ? probe : <TableColumnsProvider>{probe}</TableColumnsProvider>);
  await settle();
  return out;
}

describe('useColumnWidths', () => {
  afterEach(() => {
    cleanup();
    jest.restoreAllMocks();
  });

  it('reads the stored entry for its table and null for one nobody stored', async () => {
    const stored = entryOf('runs-watchdog', 120);
    stubFetch({ get: { 'runs-watchdog': stored } });
    expect((await mount('runs-watchdog')).current?.widths).toEqual(stored);
    cleanup();
    expect((await mount('jira-issues')).current?.widths).toBeNull();
  });

  it('reads an entry missing a key as null', async () => {
    const incomplete = entryOf('runs-watchdog', 120);
    delete incomplete[TABLE_COLUMNS['runs-watchdog'][0].key];
    stubFetch({ get: { 'runs-watchdog': incomplete } });
    expect((await mount('runs-watchdog')).current?.widths).toBeNull();
  });

  it('ignores an unknown table id without throwing', async () => {
    const stored = entryOf('runs-watchdog', 130);
    stubFetch({ get: { nope: { a: 50 }, 'runs-watchdog': stored } });
    expect((await mount('runs-watchdog')).current?.widths).toEqual(stored);
  });

  it('reads null when the GET rejects', async () => {
    stubFetch({ get: 'reject' });
    expect((await mount('runs-watchdog')).current?.widths).toBeNull();
  });

  it('leaves another table untouched when one saves', async () => {
    const ticks = entryOf('runs-ticks', 150);
    stubFetch({ get: { 'runs-watchdog': entryOf('runs-watchdog', 120), 'runs-ticks': ticks } });
    const ticksHook = await mount('runs-ticks');
    const watchdogOut: { current: Hook | null } = { current: null };
    render(
      <TableColumnsProvider>
        <Probe tableId="runs-watchdog" out={watchdogOut} />
        <Probe tableId="runs-ticks" out={ticksHook} />
      </TableColumnsProvider>
    );
    await settle();
    act(() => watchdogOut.current?.save(entryOf('runs-watchdog', 200)));
    expect(ticksHook.current?.widths).toEqual(ticks);
  });

  it('shows a save at once and posts it exactly once', async () => {
    const stub = stubFetch({ get: {} });
    const out = await mount('runs-watchdog');
    const widths = entryOf('runs-watchdog', 180);
    act(() => out.current?.save(widths));
    expect(out.current?.widths).toEqual(widths);
    await settle();
    expect(stub.posts()).toEqual([{ tableId: 'runs-watchdog', widths }]);
    expect(stub.fn.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')[0][0]).toBe(URL);
  });

  it('holds a second save until the first settles, and sends them in order', async () => {
    let releaseFirst: (res: Response) => void = () => {};
    const stub = stubFetch({
      get: {},
      post: (index) => (index === 0 ? new Promise<Response>((resolve) => (releaseFirst = resolve)) : respond(200, {}))
    });
    const out = await mount('runs-watchdog');
    const first = entryOf('runs-watchdog', 150);
    const second = entryOf('runs-watchdog', 250);
    act(() => {
      out.current?.save(first);
      out.current?.save(second);
    });
    await settle();
    expect(stub.posts()).toEqual([{ tableId: 'runs-watchdog', widths: first }]);
    await act(async () => releaseFirst(await respond(200, {})));
    await settle();
    expect(stub.posts()).toEqual([
      { tableId: 'runs-watchdog', widths: first },
      { tableId: 'runs-watchdog', widths: second }
    ]);
  });

  it('keeps the saved value and logs when the POST fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    stubFetch({ get: {}, post: () => respond(503, { error: 'unavailable' }) });
    const out = await mount('runs-watchdog');
    const widths = entryOf('runs-watchdog', 170);
    act(() => out.current?.save(widths));
    await settle();
    expect(out.current?.widths).toEqual(widths);
    expect(consoleError).toHaveBeenCalled();
  });

  it('is inert with no provider: null widths, a save that sends nothing', async () => {
    const stub = stubFetch({ get: {} });
    const out = await mount('runs-watchdog', true);
    expect(out.current?.widths).toBeNull();
    act(() => out.current?.save(entryOf('runs-watchdog', 170)));
    await settle();
    expect(stub.fn).not.toHaveBeenCalled();
  });
});
