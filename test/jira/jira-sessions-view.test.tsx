/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import { JiraSessionsView } from '../../client/src/components/jira/JiraSessionsView';

/*
  The Sessions page's two renderings of an unreadable Jira config (Mongo spec, "Reads that render"): the band's sub-line carries the no-reason form and the
  table's empty slot the form with the reason. The board hook, the Jira context and the clock are stubbed because the subject is the copy; the session
  table is stubbed down to the `unavailable` node it is handed.
*/
let picked: Record<string, unknown>;

jest.mock('../../client/src/hooks/usePickedJiraBoard', () => ({ usePickedJiraBoard: () => picked }));
jest.mock('../../client/src/hooks/JiraContext', () => ({ useJiraContext: () => ({ data: null }) }));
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
