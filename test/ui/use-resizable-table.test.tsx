/**
 * @jest-environment jsdom
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import { TableColumnsProvider } from '../../client/src/hooks/TableColumnsContext';
import { useResizableTable } from '../../client/src/hooks/useResizableTable';
import { NARROW_QUERY } from '../../client/src/hooks/useNarrow';
import type { ColumnWidths, TableColumnsValue, TableId } from '../../shared/table-columns';
import { settle } from '../helpers/settle';

/*
  useResizableTable (DESIGN.md §8.12; spec "Layout of a resized table", "Resizing", "Saving") over a harness table under the real provider, `fetch` mocked.
  jsdom has no layout, so each header's width comes from `MEASURED`, keyed by its `data-col`. jsdom 20 has no `PointerEvent` either: the minimal one
  `test/jira/jira-board-dnd.test.tsx` builds on `MouseEvent` is copied here, as that file asks.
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

let MEASURED: Record<string, number> = {};
const realRect = Element.prototype.getBoundingClientRect;
const realPointer = (window as { PointerEvent?: unknown }).PointerEvent;
beforeAll(() => {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const width = MEASURED[this.getAttribute('data-col') ?? ''] ?? 0;
    return { left: 0, top: 0, width, height: 30, right: width, bottom: 30, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  };
  (window as { PointerEvent?: unknown }).PointerEvent = TestPointerEvent;
});
afterAll(() => {
  Element.prototype.getBoundingClientRect = realRect;
  (window as { PointerEvent?: unknown }).PointerEvent = realPointer;
});

const URL = '/api/settings/table-columns';

function stubFetch(stored: TableColumnsValue) {
  const fn = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const body = String(input) === URL ? (init?.method === 'POST' ? {} : stored) : {};
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as unknown as Response);
  });
  global.fetch = fn as unknown as typeof fetch;
  return () =>
    fn.mock.calls
      .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { tableId: TableId; widths: ColumnWidths | null });
}

function Harness({ tableId, drawn }: { tableId: TableId; drawn: readonly string[] }) {
  const { tableProps, headerProps, handle } = useResizableTable(tableId, drawn);
  return (
    <table {...tableProps} data-testid="table">
      <thead>
        <tr>
          {drawn.map((key) => (
            <th key={key} {...headerProps(key)}>
              {key}
              {handle(key)}
            </th>
          ))}
        </tr>
      </thead>
    </table>
  );
}

async function mount(tableId: TableId, drawn: readonly string[], stored: TableColumnsValue = {}) {
  const posts = stubFetch(stored);
  render(
    <TableColumnsProvider>
      <Harness tableId={tableId} drawn={drawn} />
    </TableColumnsProvider>
  );
  await settle();
  return posts;
}

const handleFor = (label: string) => screen.getByRole('separator', { name: `Resize ${label} column` });
const header = (key: string) => document.querySelector(`th[data-col="${key}"]`) as HTMLElement;

async function drag(label: string, by: number) {
  const handle = handleFor(label);
  fireEvent.pointerDown(handle, { clientX: 500, button: 0 });
  fireEvent.pointerMove(window, { clientX: 500 + by });
  fireEvent.pointerUp(window, { clientX: 500 + by });
  await settle();
}

function expectCssLayout(drawn: readonly string[]) {
  const table = screen.getByTestId('table');
  expect(table).not.toHaveAttribute('data-resized');
  // React leaves `style=""` behind when a reset takes the inline widths off, which is the same layout as no attribute.
  expect(table.getAttribute('style') ?? '').toBe('');
  for (const key of drawn) expect(header(key).getAttribute('style') ?? '').toBe('');
}

const ISSUES_DRAWN = ['type', 'status', 'key', 'summary', 'updated', 'session', 'assignee', 'sprint', 'priority', 'run'];
const ISSUES_MEASURED = { type: 12, status: 100, key: 90, summary: 333.4, updated: 80, session: 120, assignee: 110, sprint: 100, priority: 70, run: 170 };

const WATCHDOG_DRAWN = ['time', 'kind', 'project', 'run', 'detail'];
const WATCHDOG_MEASURED = { time: 90, kind: 80, project: 120, run: 100, detail: 300 };
const WATCHDOG_STORED: ColumnWidths = { time: 40, kind: 80, project: 120, run: 100, detail: 300 };

describe('useResizableTable', () => {
  afterEach(() => {
    cleanup();
    jest.useRealTimers();
    jest.restoreAllMocks();
    Reflect.deleteProperty(window as unknown as Record<string, unknown>, 'matchMedia');
  });

  it('names each header by its column label, not by the separator inside it', async () => {
    await mount('jira-issues', ISSUES_DRAWN);
    expect(screen.getByRole('columnheader', { name: 'Type' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Summary' })).toBeInTheDocument();
    expect(handleFor('Type')).toBeInTheDocument();
  });

  it('draws the CSS layout when nothing is stored', async () => {
    MEASURED = WATCHDOG_MEASURED;
    await mount('runs-watchdog', WATCHDOG_DRAWN);
    expectCssLayout(WATCHDOG_DRAWN);
    expect(handleFor('time')).toHaveAttribute('aria-valuenow', '90');
  });

  // The last drawn column is `auto` and the table at least its box, so a sum narrower than the box gives the slack to that column instead of ending the
  // rows short of the sheet's edge; jsdom has no layout, so the two inline styles that cause it are what this pins.
  it('lays a stored entry out from its widths alone, never narrower than its box, the last column taking the slack', async () => {
    MEASURED = WATCHDOG_MEASURED;
    await mount('runs-watchdog', WATCHDOG_DRAWN, { 'runs-watchdog': WATCHDOG_STORED });
    const table = screen.getByTestId('table');
    expect(table).toHaveAttribute('data-resized', '');
    expect(table.style.tableLayout).toBe('fixed');
    expect(table.style.width).toBe('640px');
    expect(table.style.minWidth).toBe('100%');
    expect(header('time').style.width).toBe('40px');
    expect(header('run').style.width).toBe('100px');
    expect(header('detail').style.width).toBe('auto');
    expect(handleFor('time')).toHaveAttribute('aria-valuenow', '40');
  });

  it('snapshots every column on the first drag: rounded, clamped, an undrawn one at its default and out of the table width', async () => {
    MEASURED = ISSUES_MEASURED;
    const posts = await mount('jira-issues', ISSUES_DRAWN);
    await drag('Status', 20);
    expect(posts()).toEqual([
      {
        tableId: 'jira-issues',
        widths: { type: 40, status: 120, key: 90, summary: 333, updated: 80, delivery: 256, session: 120, assignee: 110, sprint: 100, priority: 70, run: 170 }
      }
    ]);
    const table = screen.getByTestId('table');
    expect(table).toHaveAttribute('data-resized', '');
    expect(table.style.width).toBe('1233px');
    expect(header('summary').style.width).toBe('333px');
    expect(header('priority').style.width).toBe('70px');
    expect(header('run').style.width).toBe('auto');
    expect(header('delivery')).toBeNull();
  });

  it('clamps an oversize measured column to 1200', async () => {
    MEASURED = { key: 90, summary: 1500, 'asked-by': 100, comment: 200, status: 90, boards: 90, when: 80, actions: 132 };
    const posts = await mount('jira-mentions', ['key', 'summary', 'asked-by', 'comment', 'status', 'boards', 'when', 'actions']);
    await drag('Key', 10);
    expect(posts()[0].widths).toMatchObject({ key: 100, summary: 1200 });
  });

  it('a press without movement saves nothing and leaves the CSS layout; a double-click sends only the reset', async () => {
    MEASURED = WATCHDOG_MEASURED;
    const posts = await mount('runs-watchdog', WATCHDOG_DRAWN);
    const handle = handleFor('time');
    fireEvent.pointerDown(handle, { clientX: 500, button: 0 });
    fireEvent.pointerUp(window, { clientX: 500 });
    await settle();
    expect(posts()).toEqual([]);
    expectCssLayout(WATCHDOG_DRAWN);

    fireEvent.pointerDown(handle, { clientX: 500, button: 0 });
    fireEvent.pointerUp(window, { clientX: 500 });
    fireEvent.pointerDown(handle, { clientX: 500, button: 0 });
    fireEvent.pointerUp(window, { clientX: 500 });
    fireEvent.doubleClick(handle);
    await settle();
    expect(posts()).toEqual([{ tableId: 'runs-watchdog', widths: null }]);
  });

  it('keyboard on a table with no entry saves one full snapshot 500 ms after the last key', async () => {
    MEASURED = WATCHDOG_MEASURED;
    const posts = await mount('runs-watchdog', WATCHDOG_DRAWN);
    jest.useFakeTimers();
    for (let press = 0; press < 3; press += 1) fireEvent.keyDown(handleFor('time'), { key: 'ArrowRight' });
    act(() => jest.advanceTimersByTime(499));
    expect(posts()).toEqual([]);
    act(() => jest.advanceTimersByTime(1));
    jest.useRealTimers();
    await settle();
    expect(posts()).toEqual([{ tableId: 'runs-watchdog', widths: { time: 114, kind: 80, project: 120, run: 100, detail: 300 } }]);
  });

  it('Delete within the keyboard debounce sends only the reset', async () => {
    MEASURED = WATCHDOG_MEASURED;
    const posts = await mount('runs-watchdog', WATCHDOG_DRAWN, { 'runs-watchdog': { ...WATCHDOG_STORED, time: 90 } });
    jest.useFakeTimers();
    fireEvent.keyDown(handleFor('time'), { key: 'ArrowRight' });
    fireEvent.keyDown(handleFor('time'), { key: 'Delete' });
    act(() => jest.advanceTimersByTime(1000));
    jest.useRealTimers();
    await settle();
    expect(posts()).toEqual([{ tableId: 'runs-watchdog', widths: null }]);
    expectCssLayout(WATCHDOG_DRAWN);
  });

  it('clamps a drag to the floor and to 1200', async () => {
    MEASURED = WATCHDOG_MEASURED;
    const posts = await mount('runs-watchdog', WATCHDOG_DRAWN);
    await drag('time', -500);
    expect(posts()[0].widths).toMatchObject({ time: 40 });
    await drag('project', 2000);
    expect(posts()[1].widths).toMatchObject({ time: 40, project: 1200 });
  });

  it('ArrowLeft at the floor changes nothing and saves nothing', async () => {
    MEASURED = WATCHDOG_MEASURED;
    const posts = await mount('runs-watchdog', WATCHDOG_DRAWN, { 'runs-watchdog': WATCHDOG_STORED });
    jest.useFakeTimers();
    fireEvent.keyDown(handleFor('time'), { key: 'ArrowLeft' });
    act(() => jest.advanceTimersByTime(500));
    jest.useRealTimers();
    await settle();
    expect(posts()).toEqual([]);
    expect(header('time').style.width).toBe('40px');
  });

  it('on a narrow screen applies no entry and draws no handle', async () => {
    Object.defineProperty(window, 'matchMedia', {
      value: jest.fn(() => ({ matches: true, media: NARROW_QUERY, addEventListener: () => {}, removeEventListener: () => {} })),
      configurable: true,
      writable: true
    });
    MEASURED = WATCHDOG_MEASURED;
    await mount('runs-watchdog', WATCHDOG_DRAWN, { 'runs-watchdog': WATCHDOG_STORED });
    expectCssLayout(WATCHDOG_DRAWN);
    expect(screen.queryAllByRole('separator')).toEqual([]);
  });

  it('gives every drawn column a handle but the last', async () => {
    MEASURED = ISSUES_MEASURED;
    await mount('jira-issues', ISSUES_DRAWN);
    expect(screen.getAllByRole('separator')).toHaveLength(ISSUES_DRAWN.length - 1);
    expect(screen.queryByRole('separator', { name: 'Resize Run column' })).toBeNull();
    expect(screen.queryByRole('separator', { name: 'Resize Delivery column' })).toBeNull();
  });
});
