/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import type { ComponentType } from 'react';
import '@testing-library/jest-dom';

import { JiraSessionsView } from '../../client/src/components/jira/JiraSessionsView';
import { JiraSessionsContext } from '../../client/src/hooks/JiraSessionsContext';
import { TableColumnsProvider } from '../../client/src/hooks/TableColumnsContext';
import type { JiraSessionsPayload } from '../../shared/types';
import { settle } from '../helpers/settle';

/*
  The Sessions page's two renderings of an unreadable Jira config (Mongo spec, "Reads that render"): the band's sub-line carries the no-reason form and the
  table's empty slot the form with the reason. The board hook, the Jira context and the clock are stubbed because the subject is the copy; the session
  table is stubbed down to the `unavailable` node it is handed.
*/
let picked: Record<string, unknown>;

jest.mock('../../client/src/hooks/usePickedJiraBoard', () => ({ usePickedJiraBoard: () => picked }));
jest.mock('../../client/src/hooks/JiraContext', () => ({ useJiraContext: () => ({ data: null, config: { state: 'loading' } }) }));
jest.mock('../../client/src/hooks/useNow', () => ({ useNow: () => Date.now() }));
jest.mock('../../client/src/components/jira/JiraSessionList', () => ({
  JiraSessionList: ({ unavailable }: { unavailable: unknown }) => <div data-testid="table">{unavailable as never}</div>
}));

describe('JiraSessionsView unreadable config', () => {
  it('says why in the table and nothing more in the band', () => {
    picked = {
      boards: [], board: null, unreadable: 'database unavailable', pick: jest.fn(), list: { issues: [], loading: false },
      lanes: { childrenOf: null }, loaded: false, shown: null
    };
    render(<JiraSessionsView onOpenJiraPage={jest.fn()} onOpenIssue={jest.fn()} onRun={jest.fn()} nudge={0} />);
    expect(screen.getByTestId('table')).toHaveTextContent(/^Jira settings cannot be read — database unavailable$/);
    expect(screen.getByText('Jira settings cannot be read')).toBeInTheDocument();
  });
});

describe('JiraSessionList resizable columns', () => {
  const STORED = { ticket: 200, state: 190, run: 88, repository: 104, where: 88, model: 68, context: 96, started: 96, for: 52, open: 192 };
  const { JiraSessionList } = jest.requireActual('../../client/src/components/jira/JiraSessionList') as { JiraSessionList: ComponentType<Record<string, unknown>> };

  it('draws the saved widths, a handle on every header but Open, and the table at their sum', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ 'jira-sessions': STORED }) } as unknown as Response)
    ) as unknown as typeof fetch;
    const link = {
      key: 'PAY-1', sessionId: 's1', how: 'started', action: null, name: 'pay one', repo: 'api', branch: null, surface: 'desktop', model: null, effort: null,
      snapshot: { summary: 'Pay one', type: 'Story', parentKey: null }, startedAt: new Date(Date.now() - 7_200_000).toISOString(),
      endedAt: new Date(Date.now() - 3_600_000).toISOString(), endReason: null, quietSince: null, reattachedAt: null, state: 'ended', row: null, stateSince: new Date().toISOString()
    };
    const payload = { links: [link], reachable: true, rowsAt: null } as unknown as JiraSessionsPayload;
    render(
      <TableColumnsProvider>
        <JiraSessionsContext.Provider value={{ data: payload, error: null, reload: jest.fn(() => Promise.resolve()) }}>
          <JiraSessionList
            issues={[{ key: 'PAY-1', type: { name: 'Story', level: 0, subtask: false }, parent: null }]} search="" now={Date.now()} childrenOf={new Map()} onOpenIssue={jest.fn()} onRun={jest.fn()} unavailable={null} boardName="Board"
            onOpenJiraPage={jest.fn()}
          />
        </JiraSessionsContext.Provider>
      </TableColumnsProvider>
    );
    await settle();
    const heads = screen.getAllByRole('columnheader').filter((head) => head.hasAttribute('data-col'));
    expect(heads).toHaveLength(10);
    // every header, since each writes its own width key and handle by hand: [column, text, width, its handle's name]
    const drawn = heads.map((head) => [
      head.getAttribute('data-col'),
      head.textContent,
      head.style.width,
      head.querySelector('[role="separator"]')?.getAttribute('aria-label') ?? null
    ]);
    const resizable = (key: keyof typeof STORED, label: string) => [key, label, `${STORED[key]}px`, `Resize ${label} column`];
    expect(drawn).toEqual([
      resizable('ticket', 'Ticket'),
      resizable('state', 'State'),
      resizable('run', 'Run'),
      resizable('repository', 'Repository'),
      resizable('where', 'Where'),
      resizable('model', 'Model'),
      resizable('context', 'Context'),
      resizable('started', 'Started'),
      resizable('for', 'For'),
      ['open', '', 'auto', null]
    ]);
    expect(document.querySelector<HTMLElement>('.jira-list-table')!.style.width).toBe(`${Object.values(STORED).reduce((sum, width) => sum + width, 0)}px`);
  });
});
