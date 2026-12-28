/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { HoldClear } from '../../client/src/components/board/HoldClear';
import { ItemModal } from '../../client/src/components/board/ItemModal';
import { NO_REASON } from '../../client/src/lib/live-bar';
import { buildProjectHues } from '../../client/src/lib/project-hue';
import type { BacklogItem, ItemHold } from '../../shared/types';
import { readStyles, ruleBlock } from '../helpers/css-rule';
import { daysAgoDate, daysAgoStamp } from '../helpers/dates';

/**
 * The item modal's hold (an item an orchestrator run stopped for a person): why, where the work is, and `Clear hold` behind the inline confirm. The board
 * sends the id of the claim comment it is SHOWING, so the server can refuse a click that would clear a reason nobody has read.
 */
const PARKED: ItemHold = {
  kind: 'parked',
  at: daysAgoStamp(1),
  commentId: 9001,
  run: 'run-20261226-1',
  host: 'linux2',
  branch: 'execute/31',
  worktree: '/home/u/alpha/.worktrees/execute-31',
  reason: 'verify failed twice'
};
const ASKED: ItemHold = { kind: 'needs-answers', at: daysAgoStamp(1), commentId: 9002, run: 'run-20261226-2', reason: 'which port?' };

const ITEM: BacklogItem = {
  id: '#31',
  title: 'held task',
  created: daysAgoDate(2),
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
  started: '',
  path: 'gh:futin/x#31',
  source: 'github',
  url: 'https://github.com/futin/x/issues/31',
  assignee: null,
  untyped: false
};
const held = (hold: ItemHold): BacklogItem => ({ ...ITEM, hold });
const HUES = buildProjectHues([{ name: 'alpha', path: '/abs/alpha', createdAt: '2026-08-26T00:00:00.000Z' }]);

const PARKED_ON = (machine: string): string =>
  `Runs can take this item again. The parked work is neither continued nor removed: a run on ${machine} will likely stop at its worktree again, a run ` +
  'elsewhere starts from the beginning.';
const QUESTIONS = 'Runs can take this item again. Unless its plan now holds the answers, a run will likely stop on the same questions.';

let answer: { status: number; body: unknown };
/** Set to keep the POST in flight until the test lets it go. */
let gate: Promise<void> | null;
let posts: { url: string; body: unknown }[];

beforeEach(() => {
  posts = [];
  gate = null;
  answer = { status: 201, body: { id: '#31' } };
  global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      const { status, body } = answer;
      if (gate) await gate;
      return { ok: status < 300, status, json: () => Promise.resolve(body) } as Response;
    }
    return { ok: true, text: () => Promise.resolve('body') } as Response;
  }) as jest.Mock;
});

/** The facts drawn, label → value, in order: an absent fact must leave no label behind, so the whole list is compared. */
function facts(): [string, string][] {
  return [...document.querySelectorAll('.item-fact')].map((f) => [
    f.querySelector('.item-fact-label')!.textContent!,
    f.querySelector('.item-fact-value')!.textContent!
  ]);
}

describe('HoldClear, what it shows', () => {
  it('draws nothing without a hold', () => {
    const { container } = render(<HoldClear item={ITEM} onCleared={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('draws the reason, then every fact the claim recorded', () => {
    render(<HoldClear item={held(PARKED)} onCleared={() => {}} />);
    expect(facts()).toEqual([
      ['on hold', 'verify failed twice'],
      ['run', 'run-20261226-1'],
      ['machine', 'linux2'],
      ['worktree', '/home/u/alpha/.worktrees/execute-31'],
      ['branch', 'execute/31']
    ]);
  });

  it('leaves out each fact the claim lacks, label included, and says when there is no reason', () => {
    render(<HoldClear item={held({ kind: 'parked', at: daysAgoStamp(1), commentId: 9001, run: 'r1' })} onCleared={() => {}} />);
    expect(facts()).toEqual([
      ['on hold', NO_REASON],
      ['run', 'r1']
    ]);
  });

  // Neither of the two implies the other: a run can record a branch and lose its worktree, or be stopped over a tree it never made a branch for.
  it.each([
    ['worktree', { worktree: '/home/u/alpha/.worktrees/execute-31' }, '/home/u/alpha/.worktrees/execute-31'],
    ['branch', { branch: 'execute/31' }, 'execute/31']
  ])('draws the %s alone when the claim has only that', (label, over, value) => {
    render(<HoldClear item={held({ kind: 'parked', at: daysAgoStamp(1), commentId: 9001, run: 'r1', ...over })} onCleared={() => {}} />);
    expect(facts()).toEqual([
      ['on hold', NO_REASON],
      ['run', 'r1'],
      [label, value]
    ]);
  });

  it('shows a long reason as plain text, its line breaks kept', () => {
    const reason = 'first line\n<b>x</b> in the second\nthird';
    render(<HoldClear item={held({ ...PARKED, reason })} onCleared={() => {}} />);
    const el = document.querySelector('.hold-reason')!;
    expect(el.textContent).toBe(reason);
    expect(el.querySelector('b')).toBeNull();
  });

  it('keeps those line breaks on screen, and wraps rather than widening the modal', () => {
    const rule = ruleBlock(readStyles(), '.hold-reason');
    expect(rule).toMatch(/white-space:\s*pre-wrap/);
    expect(rule).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it('shows the reason but offers no write on a render site with nothing to re-read', () => {
    render(<HoldClear item={held(PARKED)} />);
    expect(document.querySelector('.hold-reason')).toHaveTextContent('verify failed twice');
    expect(screen.queryByTestId('hold-clear')).toBeNull();
  });
});

describe('HoldClear, the confirmation', () => {
  it.each<[string, ItemHold, string]>([
    ['a parked item, naming the machine', PARKED, PARKED_ON('linux2')],
    ['a parked item with no recorded machine', { ...PARKED, host: undefined }, PARKED_ON('the machine that parked it')],
    ['an item with questions', ASKED, QUESTIONS]
  ])('says what clearing does for %s', async (_name, hold, text) => {
    render(<HoldClear item={held(hold)} onCleared={() => {}} />);
    expect(screen.getByTestId('hold-clear')).toHaveTextContent('Clear hold');
    await userEvent.click(screen.getByTestId('hold-clear'));
    expect(document.querySelector('.ui-confirm-text')!.textContent).toBe(text);
    expect(screen.getByTestId('hold-clear-confirm-accept').textContent).toBe('Confirm');
  });

  it.each([
    ['the dismissal', () => userEvent.click(screen.getByTestId('hold-clear-confirm-dismiss'))],
    ['Escape', () => userEvent.keyboard('{Escape}')]
  ])('%s closes the question, not the modal, and sends nothing', async (_name, dismiss) => {
    const onClose = jest.fn();
    render(<ItemModal item={held(PARKED)} hues={HUES} onClose={onClose} onCleared={() => {}} />);
    await screen.findByText('body');
    await userEvent.click(screen.getByTestId('hold-clear'));
    await dismiss();
    expect(screen.queryByTestId('hold-clear-confirm')).toBeNull();
    expect(screen.getByTestId('hold-clear')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
  });
});

async function confirm(): Promise<void> {
  await userEvent.click(screen.getByTestId('hold-clear'));
  await userEvent.click(screen.getByTestId('hold-clear-confirm-accept'));
}

describe('HoldClear, the write', () => {
  it('sends the comment it is showing, once, and asks for a re-read', async () => {
    const onCleared = jest.fn();
    const { rerender } = render(<HoldClear item={held(PARKED)} onCleared={onCleared} />);
    await confirm();
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(posts).toEqual([{ url: '/api/items/unhold', body: { project: '/abs/alpha', id: '#31', commentId: 9001 } }]);
    // Said in the control's place, before the re-read and after it, so neither a second Clear hold nor a silent disappearance follows the click.
    expect(screen.getByTestId('hold-cleared')).toHaveTextContent('hold cleared');
    expect(screen.queryByTestId('hold-clear')).toBeNull();
    rerender(<HoldClear item={ITEM} onCleared={onCleared} />);
    expect(screen.getByTestId('hold-cleared')).toHaveTextContent('hold cleared');
  });

  it('shows the new hold when a run stops the item again with the modal still open', async () => {
    const onCleared = jest.fn();
    const { rerender } = render(<HoldClear item={held(PARKED)} onCleared={onCleared} />);
    await confirm();
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    rerender(<HoldClear item={held(ASKED)} onCleared={onCleared} />);
    expect(document.querySelector('.hold-reason')).toHaveTextContent('which port?');
    expect(screen.getByTestId('hold-clear')).toBeInTheDocument();
    expect(screen.queryByTestId('hold-cleared')).toBeNull();
  });

  it('drops an open confirmation when the stop it was about is replaced, so nobody clears one unread', async () => {
    const { rerender } = render(<HoldClear item={held(PARKED)} onCleared={() => {}} />);
    await userEvent.click(screen.getByTestId('hold-clear'));
    expect(screen.getByTestId('hold-clear-confirm')).toBeInTheDocument();
    rerender(<HoldClear item={held(ASKED)} onCleared={() => {}} />);
    expect(screen.queryByTestId('hold-clear-confirm')).not.toBeInTheDocument();
    expect(screen.getByTestId('hold-clear')).toBeInTheDocument();
    expect(posts).toEqual([]);
  });

  it('sends one request for two quick presses, and leaves no error', async () => {
    let release = (): void => {};
    gate = new Promise((resolve) => (release = resolve));
    const onCleared = jest.fn();
    render(<HoldClear item={held(PARKED)} onCleared={onCleared} />);
    await userEvent.click(screen.getByTestId('hold-clear'));
    const accept = screen.getByTestId('hold-clear-confirm-accept');
    // One batch, so the second press lands before React has taken the button away.
    act(() => {
      accept.click();
      accept.click();
    });
    expect(screen.getByTestId('hold-clear')).toBeDisabled();
    await act(async () => release());
    await waitFor(() => expect(onCleared).toHaveBeenCalledTimes(1));
    expect(posts).toHaveLength(1);
    expect(screen.queryByTestId('hold-clear-error')).toBeNull();
  });

  it('shows a refusal in the server’s words and keeps the control', async () => {
    const sentence = '#31 was stopped again since — reload and read the new reason';
    answer = { status: 409, body: { error: sentence } };
    const onCleared = jest.fn();
    render(<HoldClear item={held(PARKED)} onCleared={onCleared} />);
    await confirm();
    await waitFor(() => expect(screen.getByTestId('hold-clear-error').textContent).toBe(sentence));
    expect(screen.getByTestId('hold-clear')).toBeEnabled();
    expect(onCleared).not.toHaveBeenCalled();
  });
});

describe('ItemModal draws HoldClear', () => {
  it('after the dispatch control and before Lift review', async () => {
    render(
      <ItemModal
        item={{ ...held(PARKED), inReview: true, inReviewNoPr: true }}
        hues={HUES}
        onClose={() => {}}
        agents={null}
        onDispatch={() => {}}
        onLifted={() => {}}
        onCleared={() => {}}
      />
    );
    await screen.findByText('body');
    const dispatch = document.querySelector('.item-facts-dispatch')!;
    const clear = screen.getByTestId('hold-clear');
    const lift = screen.getByTestId('review-lift');
    expect(dispatch.compareDocumentPosition(clear) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(clear.compareDocumentPosition(lift) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // The modal traps no focus, so the keyboard can open a card behind it while it stays mounted: whatever the first item's control was in the middle of must not
  // follow. The other item has the same number in another repo, because an id alone does not name an item on a board of several projects.
  it('carries neither a refusal nor an open question over to the next item', async () => {
    const other: BacklogItem = { ...held({ ...ASKED }), title: 'the other', path: 'gh:futin/y#31' };
    const first = held(PARKED);
    const modal = (item: BacklogItem) => <ItemModal item={item} hues={HUES} onClose={() => {}} onCleared={() => {}} />;
    answer = { status: 409, body: { error: '#31 was stopped again since — reload and read the new reason' } };
    const { rerender } = render(modal(first));
    await screen.findByText('body');
    await confirm();
    await screen.findByTestId('hold-clear-error');
    rerender(modal(other));
    await screen.findByText('body');
    expect(screen.queryByTestId('hold-clear-error')).toBeNull();
    expect(screen.getByTestId('hold-clear')).toBeEnabled();

    await userEvent.click(screen.getByTestId('hold-clear'));
    expect(screen.getByTestId('hold-clear-confirm')).toBeInTheDocument();
    rerender(modal(first));
    await screen.findByText('body');
    expect(screen.queryByTestId('hold-clear-confirm')).toBeNull();
  });

  it('does not carry the open question of another control over either', async () => {
    const first: BacklogItem = { ...ITEM, inReview: true, inReviewNoPr: true };
    const other: BacklogItem = { ...first, title: 'the other', path: 'gh:futin/y#31' };
    const modal = (item: BacklogItem) => <ItemModal item={item} hues={HUES} onClose={() => {}} onLifted={() => {}} />;
    const { rerender } = render(modal(first));
    await screen.findByText('body');
    await userEvent.click(screen.getByTestId('review-lift'));
    expect(await screen.findByTestId('review-lift-confirm')).toBeInTheDocument();
    rerender(modal(other));
    await screen.findByText('body');
    expect(screen.queryByTestId('review-lift-confirm')).toBeNull();
    expect(screen.getByTestId('review-lift')).toBeEnabled();
  });

  it('shows the reason with no Clear hold when the mount passes no onCleared', async () => {
    render(<ItemModal item={held(PARKED)} hues={HUES} onClose={() => {}} />);
    await screen.findByText('body');
    expect(document.querySelector('.hold-reason')).toHaveTextContent('verify failed twice');
    expect(screen.queryByTestId('hold-clear')).toBeNull();
  });
});
