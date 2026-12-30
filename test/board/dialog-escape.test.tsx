/**
 * @jest-environment jsdom
 */
/*
 * bug-23: one Escape press used to close BOTH the launch sheet and the item
 * modal it layers over (the item DRAWER, when this was written), because each
 * of the four dialogs this app had then
 * bound its own unguarded `keydown` listener on `window` and called its own
 * `onClose` unconditionally. Every listener registered at the moment of the
 * press fired. (Three since task-37, which took the run drawer off the Board:
 * the stack owns the rule, not the count, which is why nothing here moved.)
 *
 * The two-dialogs-at-once state is deliberate and already pinned elsewhere
 * (`test/agents/dispatch-button.test.tsx`, "opens the sheet from inside the drawer,
 * leaving the drawer open behind it") — what nothing pinned was that Escape
 * from there must close exactly one of them, the topmost.
 *
 * These cases go through the two real hosts rather than the components alone,
 * because the defect only exists where two of them coexist, and the coexistence
 * is the host's decision (BoardView's `open`/`dispatching` are independent
 * state, and ArchiveView copies that). The hook's own contract — LIFO ranking
 * and listener teardown — is the last case, against throwaway components.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { useState } from 'react';

import ArchiveView from '../../client/src/components/archive/ArchiveView';
import BoardView from '../../client/src/components/board/BoardView';
import { ItemModal } from '../../client/src/components/board/ItemModal';
import { LaunchSheet } from '../../client/src/components/board/LaunchSheet';
import { OrchestrateSheet } from '../../client/src/components/board/OrchestrateSheet';
import { JiraBoardSheet } from '../../client/src/components/jira/JiraBoardSheet';
import { JiraDetail } from '../../client/src/components/jira/JiraDetail';
import { JiraSkillsGroup } from '../../client/src/components/jira/JiraSkillsGroup';
import { ReleasesDrawer } from '../../client/src/components/ReleasesDrawer';
import { Confirm } from '../../client/src/components/ui/Confirm';
import { JiraContext } from '../../client/src/hooks/JiraContext';
import { useDialogEscape } from '../../client/src/hooks/useDialogEscape';
import { buildProjectHues } from '../../client/src/lib/project-hue';
import { daysAgoDate, daysAgoStamp } from '../helpers/dates';
import { NoGitlab } from '../helpers/no-gitlab';
import type { AgentsStatus, BacklogItem, ItemsIndex, JiraIssue, JiraStatusPayload, OrchestratorRunsPayload, ProjectSummary, ReleasesResponse } from '../../shared/types';
import { OrchestratorRunsProvider } from '../../client/src/hooks/OrchestratorRunsContext';

const READY: AgentsStatus = {
  enabled: true,
  reachable: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'auto',
  projectPaths: ['/abs/alpha']
};

/* Archive shows an item only once it is stale, Board only while it is fresh —
   the same corpus therefore cannot serve both hosts, so each gets its own
   `updated` stamp. Relative to now for the reason archive.test.tsx states: a
   literal date changes meaning as the calendar moves past it — and since bug-44 from `test/helpers/dates.ts`, which is where that idiom lives. */

function fakeItem(over: Partial<BacklogItem> = {}): BacklogItem {
  const base: BacklogItem = {
    id: 'task-1',
    title: 'a task',
    created: daysAgoDate(2),
    started: '',
    tags: [],
    updated: daysAgoStamp(1),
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
    path: '/abs/alpha/backlog/tasks/open/task-1.md',
    source: 'files',
    url: null,
    assignee: null,
    untyped: false
  };
  return { ...base, ...over };
}

const PROJECTS: ProjectSummary[] = [
  {
    name: 'alpha',
    path: '/abs/alpha',
    createdAt: '2026-08-26T00:00:00.000Z',
    missing: false,
    counts: { bugs: 0, ideas: 0, tasks: 1, refactors: 0, 'out-of-scope': 0 },
    source: 'files',
    repo: null,
    polledAt: null,
    access: null,
    detail: null,
    interval: null
  }
];

const realFetch = global.fetch;

/** Both hosts' whole world. `/api/items/body` answers `text()`, not `json()` —
 *  `ItemModal`'s effect calls the former, and a json-only stub leaves the modal
 *  stuck in its "item file unavailable" state, which would make these cases
 *  prove that the sheet layers over a BROKEN modal. */
function stubFetch(items: BacklogItem[]): void {
  const index: ItemsIndex = { items, errors: [] };
  global.fetch = jest.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/jira/issue/')) {
      // The detail the issue modal reads on mount, so the six-deep case layers over a loaded modal rather than its failure shape.
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ...JIRA_CARD, description: '', children: [], transitions: [], boards: [], session: null })
      } as Response);
    }
    if (url.includes('/api/items/body')) {
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('') } as Response);
    }
    const payload: unknown = url.includes('/api/agents/status')
      ? READY
      : url.includes('/api/orchestrator/runs')
        ? ({ runs: [], starting: [], remote: [], remoteStarting: [], usageHold: null } satisfies OrchestratorRunsPayload)
        : url.includes('/api/agents/plan')
          ? {
              action: 'execute',
              prompt: 'do it',
              project: 'alpha',
              allowedModes: ['plan', 'acceptEdits'],
              defaultMode: 'acceptEdits'
            }
          : url.includes('/api/projects')
            ? PROJECTS
            : index;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) } as Response);
  }) as jest.Mock;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  global.fetch = realFetch;
});

/** Opens the drawer on `a task`, then the launch sheet from inside it, and
 *  returns once both dialogs are on screen and the drawer's body fetch has
 *  landed (an unawaited resolution lands a setState after the assertions). */
async function openDrawerThenSheet(): Promise<void> {
  await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());
  await userEvent.click(screen.getByText('a task'));
  const drawer = await screen.findByRole('dialog', { name: 'a task' });
  await waitFor(() => expect(within(drawer).queryByText('loading…')).not.toBeInTheDocument());
  await userEvent.click(within(drawer).getByRole('button', { name: 'execute' }));
  await screen.findByRole('dialog', { name: /dispatch task-1/ });
  expect(screen.getByRole('dialog', { name: 'a task' })).toBeInTheDocument();
}

describe('Escape with the launch sheet layered over the item drawer', () => {
  it('closes only the sheet on the board, leaving the drawer behind it open', async () => {
    stubFetch([fakeItem()]);
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await openDrawerThenSheet();

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog', { name: /dispatch task-1/ })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'a task' })).toBeInTheDocument();
  });

  it('closes the drawer on the second press', async () => {
    stubFetch([fakeItem()]);
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await openDrawerThenSheet();

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /dispatch task-1/ })).not.toBeInTheDocument());
    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'a task' })).not.toBeInTheDocument());
  });

  /* The case that catches a registration effect keyed on `[onClose]`. Both
     hosts pass an inline arrow, so `onClose` has a new identity on every
     render — an effect keyed on it would pop and re-push the drawer's entry,
     climbing it back above the sheet. BoardView re-renders on its 5s runs poll
     and on `useNow` in real use; typing in its own search box is the same
     re-render with no timers to fake. */
  it('still closes only the sheet after the host re-renders underneath it', async () => {
    stubFetch([fakeItem()]);
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await openDrawerThenSheet();

    await userEvent.type(screen.getByRole('searchbox', { name: 'Search items' }), 'a');
    expect(screen.getByRole('searchbox', { name: 'Search items' })).toHaveValue('a');

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog', { name: /dispatch task-1/ })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'a task' })).toBeInTheDocument();
  });

  // Archive renders the same two components from the same two independent
  // pieces of state, so the defect is reachable there identically.
  it('closes only the sheet on Archive too', async () => {
    stubFetch([fakeItem({ updated: daysAgoStamp(90), section: 'bugs', id: 'bug-1', groomed: false })]);
    render(<OrchestratorRunsProvider><ArchiveView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.queryByText('loading…')).not.toBeInTheDocument());
    await userEvent.click(screen.getByText('a task'));
    const drawer = await screen.findByRole('dialog', { name: 'a task' });
    await waitFor(() => expect(within(drawer).queryByText('loading…')).not.toBeInTheDocument());
    await userEvent.click(within(drawer).getByRole('button', { name: 'groom' }));
    await screen.findByRole('dialog', { name: /dispatch bug-1/ });

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog', { name: /dispatch bug-1/ })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'a task' })).toBeInTheDocument();
  });
});

const JIRA_CARD: JiraIssue = {
  key: 'PAY-131',
  id: '10131',
  url: 'https://acme.atlassian.net/browse/PAY-131',
  summary: 'Refund partial captures',
  project: { key: 'PAY', name: 'Payments' },
  type: { name: 'Story', level: 0, subtask: false },
  status: { name: 'In Review', category: 'indeterminate' },
  priority: 'High',
  assignee: null,
  reporter: null,
  parent: null,
  subtasks: 0,
  labels: [],
  sprint: null,
  created: daysAgoStamp(10),
  updated: daysAgoStamp(1),
  resolved: null
};

const JIRA_STATUS: JiraStatusPayload = {
  configured: true,
  configUnreadable: null,
  site: 'acme.atlassian.net',
  me: null,
  tokenKind: 'classic',
  access: 'ok',
  detail: null,
  boards: [],
  repos: {},
  repoDefaults: {},
  projects: [],
  skills: [],
  calls: { sweep: 0, last429At: null },
  live: {},
  armed: false,
  home: '/Users/ada',
  mentions: null
};

const RELEASES: ReleasesResponse = {
  current: { version: '0.1.0', ahead: 0 },
  releases: [{ version: '0.1.0', date: '2026-10-14T12:00:00+00:00', title: 'Baseline — versioning starts here', type: 'baseline', breaking: false, notes: '', items: [] }]
};

/**
 * Task-40's test case 5, grown with the stack: it ranks SIX dialogs — three
 * when task-40 wrote it, five since Jira phase 2, six since the What's new
 * drawer — and Escape still closes exactly the topmost of them.
 *
 * Direct-rendered rather than driven through a host, because no host mounts
 * all of them: the Board deliberately makes the orchestrate sheet and the item
 * modal mutually exclusive (`openOrchestrateSheet` clears `open`), so the
 * three-deep stack is reachable only by mounting the three components
 * themselves. That is the right level anyway — what is being pinned is the
 * hook's ranking across its three real callers, not a host's state machine.
 *
 * No `RunDrawer` here and none coming back: task-37 deleted it, and its
 * content is the Runs page's inline detail sheet, which is not a dialog and
 * has nothing for Escape to close.
 */
describe('the six dialogs on the stack', () => {
  const HUES = buildProjectHues([{ name: 'alpha', path: '/abs/alpha', createdAt: '2026-08-26T00:00:00.000Z' }]);

  it('closes them one at a time, topmost first, across all six callers', async () => {
    stubFetch([fakeItem()]);
    const item = fakeItem();
    const close = Array.from({ length: 6 }, () => jest.fn());
    const jira = { data: JIRA_STATUS, loading: false, error: false, reload: () => {} };

    // Mount order is the ranking (the hook's own contract), so these six
    // renders are the test's whole setup; each unmount below is what a host
    // does on close, so the key is handed down one dialog at a time.
    const views = [
      render(<ItemModal item={item} hues={HUES} onClose={close[0]} />),
      render(<LaunchSheet item={item} onClose={close[1]} />),
      render(<OrchestrateSheet project="/abs/alpha" projectName="alpha" source="files" items={[item]} spawnMaxPermission="acceptEdits" now={Date.now()} executeBlock={null} groomBlockFor={() => null} isArchived={() => false} starting={false} onClose={close[2]} refresh={() => {}} />),
      render(
        <JiraContext.Provider value={jira}>
          <JiraDetail issue={JIRA_CARD} childrenOf={null} onOpenIssue={() => {}} back={null} onBack={() => {}} onWrote={() => {}} onRun={() => {}} onClose={close[3]} />
        </JiraContext.Provider>,
        // Detail's Delivery pane reads the shell's GitLab answer; a pending one draws nothing and fetches nothing.
        { wrapper: NoGitlab }
      ),
      render(
        <JiraContext.Provider value={jira}>
          <JiraBoardSheet board={null} projects={{ list: [], error: null }} onClose={close[4]} onSaved={() => {}} />
        </JiraContext.Provider>
      ),
      render(<ReleasesDrawer data={RELEASES} onClose={close[5]} />)
    ];
    await waitFor(() => expect(screen.getAllByRole('dialog')).toHaveLength(6));

    for (let top = 5; top >= 0; top--) {
      await userEvent.keyboard('{Escape}');
      expect(close.map((f) => f.mock.calls.length)).toEqual(close.map((_, i) => (i === top ? 1 : 0)));
      close[top].mockClear();
      views[top].unmount();
    }
  });

  /* The What's new drawer opens from the rail with whatever else is already
     open left alone, so the item modal can be under it: one Escape is the
     drawer's, and the modal keeps its own for the next press. */
  it("closes the What's new drawer over an open item modal, and leaves the modal for the next press", async () => {
    stubFetch([fakeItem()]);
    const closeModal = jest.fn();
    const closeDrawer = jest.fn();

    render(<ItemModal item={fakeItem()} hues={HUES} onClose={closeModal} />);
    const drawer = render(<ReleasesDrawer data={RELEASES} onClose={closeDrawer} />);
    await waitFor(() => expect(screen.getAllByRole('dialog')).toHaveLength(2));

    await userEvent.keyboard('{Escape}');
    expect([closeModal.mock.calls.length, closeDrawer.mock.calls.length]).toEqual([0, 1]);

    drawer.unmount();
    await userEvent.keyboard('{Escape}');
    expect([closeModal.mock.calls.length, closeDrawer.mock.calls.length]).toEqual([1, 1]);
  });

  /* The other half of "topmost only": as each dialog unmounts, the next one
     down inherits the key. Unmounting is what the hosts actually do on close,
     so this is the sequence a person pressing Escape three times sees. */
  it('hands the key back down the stack as each one unmounts', async () => {
    stubFetch([fakeItem()]);
    const item = fakeItem();
    const closeModal = jest.fn();
    const closeLaunch = jest.fn();

    render(<ItemModal item={item} hues={HUES} onClose={closeModal} />);
    const launch = render(<LaunchSheet item={item} onClose={closeLaunch} />);
    await waitFor(() => expect(screen.getAllByRole('dialog')).toHaveLength(2));

    await userEvent.keyboard('{Escape}');
    expect(closeLaunch).toHaveBeenCalledTimes(1);
    expect(closeModal).not.toHaveBeenCalled();

    launch.unmount();
    await userEvent.keyboard('{Escape}');
    expect(closeModal).toHaveBeenCalledTimes(1);
    expect(closeLaunch).toHaveBeenCalledTimes(1);
  });
});

describe('useDialogEscape', () => {
  function Dialog({ onClose }: { onClose: () => void }) {
    useDialogEscape(onClose);
    return null;
  }

  it('gives Escape to the last dialog mounted, then back to the one below it', async () => {
    const first = jest.fn();
    const second = jest.fn();
    render(<Dialog onClose={first} />);
    const { unmount } = render(<Dialog onClose={second} />);

    await userEvent.keyboard('{Escape}');
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();

    unmount();
    await userEvent.keyboard('{Escape}');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  /* The listener is installed on the first entry and removed on the last one
     leaving — not installed permanently — so launch-sheet.test.tsx's "removes
     its Escape listener when it unmounts" keeps testing something real. */
  it('leaves no window listener behind once the stack empties', async () => {
    const remove = jest.spyOn(window, 'removeEventListener');
    const onClose = jest.fn();
    const { unmount } = render(<Dialog onClose={onClose} />);
    unmount();

    expect(remove).toHaveBeenCalledWith('keydown', expect.any(Function));
    // And the proof it is gone rather than merely reported gone: the entry
    // that was on the stack hears nothing from a press after it left.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).not.toHaveBeenCalled();
    remove.mockRestore();
  });

  /* A dialog can unmount while another sits above it — the drawer's own close
     button while the sheet is open — so entries are removed by identity, never
     popped off the end. */
  it('removes the right entry when a dialog below the top unmounts', async () => {
    const below = jest.fn();
    const top = jest.fn();
    const { unmount } = render(<Dialog onClose={below} />);
    render(<Dialog onClose={top} />);

    unmount();
    await userEvent.keyboard('{Escape}');

    expect(top).toHaveBeenCalledTimes(1);
    expect(below).not.toHaveBeenCalled();
  });

  /* The callback behind an entry may change on every render; its position may
     not. This is the hook-level half of the board case above. */
  it('calls the latest onClose an entry was rendered with', async () => {
    const stale = jest.fn();
    const fresh = jest.fn();
    function Rerendering() {
      const [swapped, setSwapped] = useState(false);
      useDialogEscape(swapped ? fresh : stale);
      return <button onClick={() => setSwapped(true)}>swap</button>;
    }
    render(<Rerendering />);
    await userEvent.click(screen.getByRole('button', { name: 'swap' }));

    await userEvent.keyboard('{Escape}');

    expect(fresh).toHaveBeenCalledTimes(1);
    expect(stale).not.toHaveBeenCalled();
  });
});

/**
 * bug-53's `ui/Confirm` — a stack entry that is not a dialog. It paints no scrim, so nothing on screen says it outranks what is open under it, and a
 * `window` listener of its own would fire beside the stack's: one press would dismiss the question AND close the item modal it was asked over. Mounted
 * last, it is topmost, and Escape is its alone; once it is gone the key goes back to the modal.
 */
describe('the inline confirmation on the stack', () => {
  const HUES = buildProjectHues([{ name: 'alpha', path: '/abs/alpha', createdAt: '2026-08-26T00:00:00.000Z' }]);

  it('takes Escape from the dialog under it, and hands it back when it goes', async () => {
    stubFetch([fakeItem()]);
    const closeModal = jest.fn();
    const dismiss = jest.fn();
    render(<ItemModal item={fakeItem()} hues={HUES} onClose={closeModal} />);
    const confirm = render(
      <Confirm label="confirm stop" testId="confirm" acceptLabel="Stop run" dismissLabel="Keep running" onAccept={jest.fn()} onDismiss={dismiss}>
        End this run now?
      </Confirm>
    );

    await userEvent.keyboard('{Escape}');
    expect([dismiss.mock.calls.length, closeModal.mock.calls.length]).toEqual([1, 0]);

    confirm.unmount();
    await userEvent.keyboard('{Escape}');
    expect(closeModal).toHaveBeenCalledTimes(1);
  });

  /* The Skills card's inline editor (2026-11-20 review-skills spec §2) is the same shape: no scrim, drawn in a row's place, joining the stack only while
     it is open. Escape cancels the edit and leaves the dialog under it; with the editor gone, the next press is the dialog's. */
  it("the Skills card's inline editor takes Escape from the dialog under it, and hands it back once cancelled", async () => {
    stubFetch([fakeItem()]);
    const closeModal = jest.fn();
    const skill = { id: 's_000000b1', name: 'Claude code review', prompt: '/code-review high {mr.url}', group: 'review' as const };
    const jira = { data: { ...JIRA_STATUS, skills: [skill] }, loading: false, error: false, reload: () => {} };
    render(<ItemModal item={fakeItem()} hues={HUES} onClose={closeModal} />);
    render(
      <JiraContext.Provider value={jira}>
        <JiraSkillsGroup />
      </JiraContext.Provider>
    );
    await userEvent.click(within(screen.getByRole('group', { name: 'Skill group' })).getByRole('button', { name: /^Review/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Edit Claude code review' }));
    expect(screen.getByRole('textbox', { name: 'Edited skill name' })).toBeInTheDocument();

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Edited skill name' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit Claude code review' })).toBeInTheDocument();
    expect(closeModal).not.toHaveBeenCalled();

    await userEvent.keyboard('{Escape}');
    expect(closeModal).toHaveBeenCalledTimes(1);
  });
});
