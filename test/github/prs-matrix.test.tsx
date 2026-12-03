/**
 * @jest-environment jsdom
 */
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'fs';
import { join } from 'path';
import { useState } from 'react';
import '@testing-library/jest-dom';

import { PrMatrix } from '../../client/src/components/github/PrMatrix';
import type { PrLayoutProps } from '../../client/src/components/github/pr-layout-props';
import { prRunWarning } from '../../client/src/lib/pr-run';
import { mainOf, moreOf, openOf, menuRow } from '../helpers/pr-keys';
import type { OrchestratorRun, ProjectSummary, PrRepoView, PullRequestRow, RunQueueItem } from '../../shared/types';

/**
 * GitHub › PRs, Matrix layout (`.claude/DESIGN.md` §8.11; spec `2026-10-29-prs-layouts-design.md`, "Matrix" and "Writes and outcomes"). `PrMatrix` is rendered with
 * fixture props and a `jest.fn` write — or, for every case that opens a Confirm, inside `Harness`, which holds the confirming key the way the page does (spec
 * `2026-10-30-prs-page-fixes-design.md`, "Matrix"). What must hold: the header counts the rows whose cell is a problem, a cell reports its own fact whatever
 * the row's rank, one row's expansion is open at a time and is UNMOUNTED (not hidden) when it closes — closing its Confirm with it — a click on a link or
 * control inside a row never toggles, every element is keyed by `<repo>#<number>`, an outcome is drawn once (inside the open block, or as its own row while
 * collapsed), `updating…` is said only in the Base cell, the table scrolls sideways with its first two columns pinned, and a repo whose read failed keeps its
 * rows and is a `Can't read` line below the table.
 */

const NOW = Date.parse('2026-10-29T12:00:00Z');
const SHA = 'a'.repeat(40);

function pr(over: Partial<PullRequestRow> = {}): PullRequestRow {
  return {
    number: 1,
    title: 'title 1',
    url: 'https://github.com/a/x/pull/1',
    author: 'ana',
    draft: false,
    head: 'feature/1',
    headSha: SHA,
    base: 'main',
    crossRepository: false,
    maintainerCanModify: true,
    createdAt: '2026-10-24T07:40:00Z',
    updatedAt: '2026-10-29T11:00:00Z',
    mergeable: 'mergeable',
    mergeState: 'clean',
    review: null,
    checks: 'success',
    checkCounts: null,
    autoMerge: null,
    canUpdateBranch: true,
    ...over
  };
}

function repo(name: string, prs: PullRequestRow[], over: Partial<PrRepoView> = {}): PrRepoView {
  return {
    repo: name,
    polledAt: '2026-10-29T11:59:50Z',
    access: 'ok',
    detail: null,
    syncOff: null,
    methods: ['squash', 'merge'],
    autoMergeAllowed: true,
    prs,
    total: prs.length,
    truncated: false,
    checksDetail: null,
    ...over
  };
}

const EMPTY_CTX: PrLayoutProps['ctx'] = { projects: [], items: [], runs: [], remote: [], remoteStarting: [] };

function props(repos: PrRepoView[], over: Partial<PrLayoutProps> = {}): PrLayoutProps {
  return {
    repos,
    outcomes: {},
    marks: {},
    now: NOW,
    ctx: EMPTY_CTX,
    write: jest.fn(() => Promise.resolve()),
    inFlight: new Set(),
    confirming: null,
    setConfirming: jest.fn(),
    // The Resolve conflicts inputs: no state, the agents status unread (no row), and a resolve that never runs — the page's suite covers those.
    resolves: new Map(),
    gateFor: () => null,
    resolve: jest.fn(() => Promise.resolve()),
    ...over
  };
}

/** One failing, one behind, one clean PR on one repo. */
const failing = pr({ number: 1, title: 'failing one', checks: 'failure' });
const behind = pr({ number: 2, title: 'behind one', mergeState: 'behind', url: 'https://github.com/a/x/pull/2' });
const clean = pr({ number: 3, title: 'clean one', url: 'https://github.com/a/x/pull/3' });
const trio = () => repo('a/x', [clean, behind, failing]);

/** The page's half of the Confirm, mirrored, as in `prs-inbox.test.tsx`; `confirming-key` shows the state. */
function Harness(p: Omit<PrLayoutProps, 'confirming' | 'setConfirming'>) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const write: PrLayoutProps['write'] = (key, repo, sha, call) => {
    if (confirming === key) setConfirming(null);
    return p.write(key, repo, sha, call);
  };
  return (
    <>
      <output data-testid="confirming-key">{confirming ?? ''}</output>
      <PrMatrix {...p} write={write} confirming={confirming} setConfirming={setConfirming} />
    </>
  );
}

function hp(repos: PrRepoView[], over: Partial<PrLayoutProps> = {}) {
  const { confirming: _c, setConfirming: _s, ...rest } = props(repos, over);
  return rest;
}

/** The main half of the split Merge in an open expansion — the Confirm's accept is also named `Merge`, so the key is found in the strip. */
const mergeKey = (key: string) => mainOf(screen.getByTestId(`pr-expand-${key}`).querySelector('.prs-keys-side') as HTMLElement);

const row = (key: string) => screen.getByTestId(`pr-mrow-${key}`);
const rowIds = () => screen.getAllByTestId(/^pr-mrow-/).map((el) => el.getAttribute('data-testid'));

describe('PrMatrix — header, cells and order', () => {
  it('shows a count on a header only when some row has a problem in that column', () => {
    render(<PrMatrix {...props([trio()])} />);
    expect(screen.getByRole('columnheader', { name: 'Checks 1' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Base 1' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Review' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Mergeable' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Auto-merge' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Updated' })).toBeInTheDocument();
  });

  it('draws rows in rank order: failing, then behind, then clean', () => {
    render(<PrMatrix {...props([trio()])} />);
    expect(rowIds()).toEqual(['pr-mrow-a/x#1', 'pr-mrow-a/x#2', 'pr-mrow-a/x#3']);
  });

  it('draws the PR column: link, title, repo · head → base, draft pill and the age', () => {
    render(<PrMatrix {...props([repo('a/x', [pr({ number: 5, title: 'a draft', draft: true })])])} />);
    const r = row('a/x#5');
    expect(within(r).getByRole('link', { name: '#5' })).toHaveAttribute('href', 'https://github.com/a/x/pull/1');
    expect(r).toHaveTextContent('a draft');
    // The sub-line opens with the SHORT repo name (`repoShortName`), as Inbox's meta and Cards' head do — the owner is the same on every repo of a machine.
    expect(r).toHaveTextContent('x · feature/1 → main');
    expect(r).not.toHaveTextContent('a/x · feature/1');
    expect(within(r).getByText('draft')).toBeInTheDocument();
    expect(r).toHaveTextContent('1h ago');
  });

  it('keeps the title on one line: the full title rides the truncating element as its title attribute, and the sub-line names the short repo', () => {
    const long = 'refactor(agents): one ordered item-block ladder in shared/agent.ts for plan, dispatch and DispatchButton';
    render(<PrMatrix {...props([repo('a/x', [pr({ number: 5, title: long })])])} />);
    const title = within(row('a/x#5')).getByText(long);
    expect(title).toHaveAttribute('title', long);
    expect(title).toHaveClass('prs-title');
    const sub = row('a/x#5').querySelector('.prs-matrix-pr .prs-meta');
    expect(sub?.textContent?.startsWith('x · ')).toBe(true);
  });

  it('keeps the sub-line on one line too: its full text rides the span as its title attribute', () => {
    // #474: inside the 60cqw cap, `.prs-branches`' Inbox-wide `overflow-wrap: anywhere` broke long branch names mid-word at 390 px. Matrix scopes it to one
    // line with an ellipsis, so the full repo and branch pair has to stay reachable the way the title's is. jsdom lays nothing out: the rule is read below.
    const head = 'backlog/474-runs-and-prs-views-break-at-phone-width';
    render(<PrMatrix {...props([repo('a/x', [pr({ number: 5, head })])])} />);
    const sub = row('a/x#5').querySelector('.prs-matrix-pr .prs-branches');
    expect(sub?.textContent).toBe(`x · ${head} → main`);
    expect(sub).toHaveAttribute('title', `x · ${head} → main`);
    const css = readFileSync(join(__dirname, '../../client/src/styles.css'), 'utf8');
    expect(css).toMatch(/\.prs-matrix-pr \.prs-branches \{[^}]*white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; overflow-wrap: normal/);
  });

  it('keeps the full owner/name on the sub-line where two shown repos share a short name', () => {
    render(<PrMatrix {...props([repo('a/ui-kit', [pr({ number: 5 })]), repo('b/ui-kit', [pr({ number: 6 })])])} />);
    expect(row('a/ui-kit#5').querySelector('.prs-meta')?.textContent?.startsWith('a/ui-kit · ')).toBe(true);
    expect(row('b/ui-kit#6').querySelector('.prs-meta')?.textContent?.startsWith('b/ui-kit · ')).toBe(true);
  });

  it('gives a draft with failing checks a failing cell while it stays ranked with the quiet rows', () => {
    const draft = pr({ number: 4, title: 'wip', draft: true, checks: 'failure', updatedAt: '2026-10-29T11:59:00Z' });
    render(<PrMatrix {...props([repo('a/x', [draft, clean, behind])])} />);
    // The draft is the newest PR, but a draft is Quiet: it ranks after the behind PR, with the clean one.
    expect(rowIds()).toEqual(['pr-mrow-a/x#2', 'pr-mrow-a/x#4', 'pr-mrow-a/x#3']);
    expect(within(row('a/x#4')).getByText('failing')).toHaveClass('ui-pill-bad');
    expect(screen.getByRole('columnheader', { name: 'Checks 1' })).toBeInTheDocument();
  });

  it('counts a problem column in a pill on its header, red under Checks and amber elsewhere, and draws none at zero', () => {
    render(<PrMatrix {...props([trio()])} />);
    const checks = screen.getByRole('columnheader', { name: 'Checks 1' });
    expect(within(checks).getByText('1')).toHaveClass('ui-pill', 'ui-pill-bad');
    expect(within(screen.getByRole('columnheader', { name: 'Base 1' })).getByText('1')).toHaveClass('ui-pill-warn');
    expect(screen.getByRole('columnheader', { name: 'Review' }).querySelector('.ui-pill')).toBeNull();
  });

  it('draws a failing cell as a red pill and a behind cell as an amber one, and a passing cell as plain text', () => {
    render(<PrMatrix {...props([trio()])} />);
    expect(within(row('a/x#1')).getByText('failing')).toHaveClass('ui-pill', 'ui-pill-bad');
    expect(within(row('a/x#2')).getByText('behind')).toHaveClass('ui-pill', 'ui-pill-warn');
    expect(within(row('a/x#3')).getByText('passing')).not.toHaveClass('ui-pill');
    expect(within(row('a/x#3')).getByText('passing').closest('.ui-pill')).toBeNull();
  });

  it('puts each fact in its own tone class', () => {
    render(<PrMatrix {...props([repo('a/x', [pr({ number: 6, review: 'approved', autoMerge: { method: 'squash', enabledAt: '2026-10-29T10:00:00Z' } })])])} />);
    const r = row('a/x#6');
    expect(within(r).getByText('passing')).toHaveClass('prs-cell-ok');
    expect(within(r).getByText('approved')).toHaveClass('prs-cell-ok');
    // Colour marks problems only: a healthy row draws no pill in its cells.
    expect(r.querySelectorAll('.ui-pill')).toHaveLength(0);
    expect(within(r).getByText('squash')).toHaveClass('prs-cell-live');
    expect(within(r).queryAllByText('—')).toHaveLength(0);
  });

  it('shows updating… in the Base cell while a mark holds, in place of behind', () => {
    const marks = { 'a/x#2': { sha: SHA } };
    render(<PrMatrix {...props([repo('a/x', [behind])], { marks })} />);
    expect(within(row('a/x#2')).getByText('updating…')).toHaveClass('prs-cell-live');
    expect(within(row('a/x#2')).queryByText('behind')).not.toBeInTheDocument();
    // The header counts facts, not motion (`columnCounts`): the marked row is still behind, so the header keeps its `1` from the click to the re-read.
    expect(screen.getByRole('columnheader', { name: 'Base 1' })).toBeInTheDocument();
  });

  it('names the five tones in a legend under the table', () => {
    render(<PrMatrix {...props([trio()])} />);
    const legend = screen.getByTestId('pr-matrix-legend');
    for (const word of ['healthy', 'needs you', 'worth a look', 'in motion', 'not applicable']) expect(legend).toHaveTextContent(word);
  });

  it('says no open pull requests when no shown repo has a PR', () => {
    render(<PrMatrix {...props([repo('a/x', [])])} />);
    expect(screen.getByText('no open pull requests')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('counts two behind rows under Base while one of them is updating', () => {
    const other = pr({ number: 4, mergeState: 'behind', headSha: 'd'.repeat(40), url: 'https://github.com/a/x/pull/4' });
    render(<PrMatrix {...props([repo('a/x', [behind, other])], { marks: { 'a/x#2': { sha: SHA } } })} />);
    expect(screen.getByRole('columnheader', { name: 'Base 2' })).toBeInTheDocument();
  });

  it('puts the table in its own scroll box, with the dot and PR cells sticky', () => {
    render(<PrMatrix {...props([trio()])} />);
    const table = screen.getByRole('table');
    expect(table.parentElement).toHaveClass('prs-matrix-scroll');
    const cells = row('a/x#1').querySelectorAll('td');
    expect(cells[0]).toHaveClass('prs-matrix-sticky');
    expect(cells[1]).toHaveClass('prs-matrix-sticky');
    expect(cells[2]).not.toHaveClass('prs-matrix-sticky');
    const heads = screen.getAllByRole('columnheader');
    expect(heads[0]).toHaveClass('prs-matrix-sticky');
    expect(heads[1]).toHaveClass('prs-matrix-sticky');
  });
});

describe('PrMatrix — the expansion', () => {
  it('opens the split Merge and Open link under a row on click and reaches the merge confirm through Merge', async () => {
    const user = userEvent.setup();
    render(<Harness {...hp([repo('a/x', [clean])])} />);
    expect(screen.queryByTestId('pr-expand-a/x#3')).not.toBeInTheDocument();
    await user.click(row('a/x#3'));
    expect(row('a/x#3')).toHaveAttribute('aria-expanded', 'true');
    const expansion = screen.getByTestId('pr-expand-a/x#3');
    const keys = within(expansion.querySelector('.prs-keys') as HTMLElement);
    expect(keys.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Merge #3', 'Merge options for #3']);
    expect(keys.getByRole('link', { name: 'Open #3 on GitHub' })).toHaveAttribute('href', 'https://github.com/a/x/pull/3');
    await user.click(mergeKey('a/x#3'));
    expect(within(expansion).getByTestId('pr-merge-confirm')).toBeInTheDocument();
  });

  it('draws the why-line in the expansion when a repo reason holds', async () => {
    const user = userEvent.setup();
    render(<PrMatrix {...props([repo('a/x', [clean], { autoMergeAllowed: false })])} />);
    await user.click(row('a/x#3'));
    expect(screen.getByTestId('pr-expand-a/x#3').querySelector('.prs-why')).toHaveTextContent('auto-merge not enabled on the repo');
  });

  it('draws the expansion as the table row right under its own PR, not under the last row, and ties it to that row', async () => {
    // #480 was drawn under #479 because the strip sat after the whole table: the open PR must not be the last row for this case to mean anything.
    const user = userEvent.setup();
    render(<PrMatrix {...props([repo('a/x', [clean, behind])])} />);
    expect(rowIds()).toEqual(['pr-mrow-a/x#2', 'pr-mrow-a/x#3']);
    await user.click(row('a/x#2'));
    const expansion = screen.getByTestId('pr-expand-a/x#2');
    expect(expansion.tagName).toBe('TR');
    expect(expansion).toHaveClass('prs-matrix-expand');
    expect(row('a/x#2').nextElementSibling).toBe(expansion);
    expect(expansion.nextElementSibling).toBe(row('a/x#3'));
    expect(expansion.querySelector('td')).toHaveAttribute('colspan', '8');
    expect(expansion.querySelector('td > .prs-matrix-pinned')).not.toBeNull();
    expect(expansion.id).not.toBe('');
    expect(row('a/x#2')).toHaveAttribute('aria-controls', expansion.id);
    expect(document.querySelector('.prs-matrix-panel')).toBeNull();
  });

  it('draws the Merge menu inside the expansion row, in flow, so the scroll box cannot clip it', async () => {
    const user = userEvent.setup();
    render(<PrMatrix {...props([repo('a/x', [clean])])} />);
    await user.click(row('a/x#3'));
    await user.click(moreOf(screen.getByTestId('pr-expand-a/x#3')));
    const menu = screen.getByRole('dialog', { name: 'Merge menu' });
    expect(screen.getByTestId('pr-expand-a/x#3')).toContainElement(menu);
    // jsdom lays nothing out, so the in-flow half is read from the sheet: one rule, both widths (the phone's `position: fixed` would be pinned to the
    // scroll box, a size container, so it is released here too), and no rule left for the after-the-table panel this replaced.
    const css = readFileSync(join(__dirname, '../../client/src/styles.css'), 'utf8');
    expect(css).toMatch(/\.prs-matrix-expand \.prs-keys-merge > \[role='dialog'\] \{[^}]*position: static/);
    expect(css).not.toMatch(/\.prs-matrix-panel/);
  });

  it('runs the ink bar down the full height of the expansion: the cell keeps no vertical padding outside the block that carries the bar', () => {
    // The bar is the pinned block's inset shadow, so any padding on the cell itself is a strip of ground with no bar — the 14 px the table's cells keep
    // below their content left the bar stopping short of the row's foot. jsdom lays nothing out, so this is read from the sheet.
    const css = readFileSync(join(__dirname, '../../client/src/styles.css'), 'utf8');
    expect(css).toMatch(/\.prs-matrix-expand \.prs-matrix-pinned \{[^}]*box-shadow: inset 3px 0 0 var\(--ink\)/);
    expect(css).toMatch(/\.prs-matrix-expand td \{[^}]*padding-top: 0; padding-bottom: 0/);
  });

  it('collapses row A when row B opens', async () => {
    const user = userEvent.setup();
    render(<PrMatrix {...props([repo('a/x', [clean, behind])])} />);
    await user.click(row('a/x#3'));
    await user.click(row('a/x#2'));
    expect(row('a/x#3')).toHaveAttribute('aria-expanded', 'false');
    expect(row('a/x#3')).not.toHaveAttribute('aria-controls');
    expect(screen.queryByTestId('pr-expand-a/x#3')).toBeNull();
    expect(screen.getByTestId('pr-expand-a/x#2')).toBeInTheDocument();
  });

  it('reads the reason on a blocked Merge in the expansion, and leaves it aria-disabled', async () => {
    const user = userEvent.setup();
    render(<PrMatrix {...props([repo('a/x', [failing])])} />);
    await user.click(row('a/x#1'));
    const blocked = mainOf(screen.getByTestId('pr-expand-a/x#1'));
    expect(blocked).toHaveTextContent('checks failing');
    expect(blocked).toHaveAttribute('aria-disabled', 'true');
  });

  it('closes the Confirm when its row collapses', async () => {
    const user = userEvent.setup();
    render(<Harness {...hp([repo('a/x', [clean])])} />);
    await user.click(row('a/x#3'));
    await user.click(mergeKey('a/x#3'));
    expect(screen.getByTestId('confirming-key')).toHaveTextContent('a/x#3');
    await user.click(row('a/x#3'));
    expect(screen.queryByTestId('pr-merge-confirm')).not.toBeInTheDocument();
    expect(screen.getByTestId('confirming-key')).toHaveTextContent(/^$/);
    // Re-opened, the row starts from its keys, not from a Confirm the state still remembered.
    await user.click(row('a/x#3'));
    expect(screen.queryByTestId('pr-merge-confirm')).not.toBeInTheDocument();
  });

  it('closes the first expansion when a second row opens, and UNMOUNTS it with its Confirm', async () => {
    const user = userEvent.setup();
    render(<Harness {...hp([repo('a/x', [clean, pr({ number: 8, url: 'https://github.com/a/x/pull/8' })])])} />);
    await user.click(row('a/x#3'));
    await user.click(mergeKey('a/x#3'));
    expect(screen.getByTestId('pr-merge-confirm')).toBeInTheDocument();
    await user.click(row('a/x#8'));
    expect(screen.getByTestId('confirming-key')).toHaveTextContent(/^$/);
    expect(screen.queryByTestId('pr-expand-a/x#3')).not.toBeInTheDocument();
    expect(row('a/x#3')).toHaveAttribute('aria-expanded', 'false');
    // Unmounted, not hidden: a Confirm left in a hidden subtree would still sit on useDialogEscape's stack.
    expect(screen.queryByTestId('pr-merge-confirm')).not.toBeInTheDocument();
    expect(screen.getByTestId('pr-expand-a/x#8')).toBeInTheDocument();
  });

  it('toggles closed on a second click of the same row', async () => {
    const user = userEvent.setup();
    render(<PrMatrix {...props([repo('a/x', [clean])])} />);
    await user.click(row('a/x#3'));
    await user.click(row('a/x#3'));
    expect(screen.queryByTestId('pr-expand-a/x#3')).not.toBeInTheDocument();
  });

  it('toggles on Enter and on Space of a focused row, and Space does not scroll', async () => {
    const user = userEvent.setup();
    render(<PrMatrix {...props([repo('a/x', [clean])])} />);
    const r = row('a/x#3');
    expect(r).toHaveAttribute('tabindex', '0');
    r.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('pr-expand-a/x#3')).toBeInTheDocument();
    await user.keyboard(' ');
    expect(screen.queryByTestId('pr-expand-a/x#3')).not.toBeInTheDocument();
    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    act(() => {
      r.dispatchEvent(space);
    });
    expect(space.defaultPrevented).toBe(true);
  });

  it('does not toggle on a click on the #n link, nor on Enter pressed on that link', async () => {
    const user = userEvent.setup();
    render(<PrMatrix {...props([repo('a/x', [clean])])} />);
    const link = within(row('a/x#3')).getByRole('link', { name: '#3' });
    link.addEventListener('click', (e) => e.preventDefault());
    await user.click(link);
    expect(screen.queryByTestId('pr-expand-a/x#3')).not.toBeInTheDocument();
    link.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('pr-expand-a/x#3')).not.toBeInTheDocument();
  });

  it('does not toggle on a click inside the expansion', async () => {
    const user = userEvent.setup();
    render(<Harness {...hp([repo('a/x', [clean])])} />);
    await user.click(row('a/x#3'));
    await user.click(mergeKey('a/x#3'));
    const confirm = screen.getByTestId('pr-merge-confirm');
    await user.click(within(confirm).getByRole('combobox', { name: 'Merge method' }));
    expect(screen.getByTestId('pr-expand-a/x#3')).toBeInTheDocument();
  });

  it('expands a/x#7 and a/y#7 independently', async () => {
    const user = userEvent.setup();
    const ax = pr({ number: 7, checks: 'failure', url: 'https://github.com/a/x/pull/7' });
    const ay = pr({ number: 7, review: 'review-required', url: 'https://github.com/a/y/pull/7' });
    render(<PrMatrix {...props([repo('a/x', [ax]), repo('a/y', [ay])])} />);
    await user.click(row('a/y#7'));
    expect(screen.getByTestId('pr-expand-a/y#7')).toBeInTheDocument();
    expect(screen.queryByTestId('pr-expand-a/x#7')).not.toBeInTheDocument();
    expect(row('a/x#7')).toHaveAttribute('aria-expanded', 'false');
  });

  it('hands the page its write keyed by <repo>#<number>, with the repo and the PR head', async () => {
    const user = userEvent.setup();
    const write = jest.fn(() => Promise.resolve());
    render(<PrMatrix {...props([repo('a/x', [behind])], { write })} />);
    await user.click(row('a/x#2'));
    await user.click(menuRow(screen.getByTestId('pr-expand-a/x#2'), 'Update branch'));
    expect(write).toHaveBeenCalledWith('a/x#2', 'a/x', SHA, expect.any(Function));
  });
});

describe('PrMatrix — keys', () => {
  it('keeps the open expansion, and its Confirm, on a/y#7 when a/x#7, ranked ahead of it, leaves the list', async () => {
    const user = userEvent.setup();
    const ax = pr({ number: 7, checks: 'failure', updatedAt: '2026-10-29T11:30:00Z', url: 'https://github.com/a/x/pull/7' });
    const ay = pr({ number: 7, review: 'review-required', url: 'https://github.com/a/y/pull/7' });
    const { rerender } = render(<Harness {...hp([repo('a/x', [ax]), repo('a/y', [ay])])} />);
    expect(rowIds()).toEqual(['pr-mrow-a/x#7', 'pr-mrow-a/y#7']);
    await user.click(row('a/y#7'));
    await user.click(mergeKey('a/y#7'));
    expect(screen.getByTestId('pr-merge-confirm')).toBeInTheDocument();
    rerender(<Harness {...hp([repo('a/x', []), repo('a/y', [{ ...ay }])])} />);
    expect(screen.queryByTestId('pr-mrow-a/x#7')).not.toBeInTheDocument();
    expect(row('a/y#7')).toHaveAttribute('aria-expanded', 'true');
    expect(within(screen.getByTestId('pr-expand-a/y#7')).getByTestId('pr-merge-confirm')).toBeInTheDocument();
  });

  it('keeps the same DOM row for a PR whose position shifts across a re-render', () => {
    const { rerender } = render(<PrMatrix {...props([trio()])} />);
    const before = row('a/x#3');
    // The clean PR gains failing checks and moves from last to first.
    rerender(
      <PrMatrix {...props([repo('a/x', [pr({ number: 3, title: 'clean one', checks: 'failure', updatedAt: '2026-10-29T11:59:00Z' }), behind, failing])])} />
    );
    expect(rowIds()).toEqual(['pr-mrow-a/x#3', 'pr-mrow-a/x#1', 'pr-mrow-a/x#2']);
    expect(row('a/x#3')).toBe(before);
  });
});

describe('PrMatrix — outcomes, run warning and failing repos', () => {
  it('draws an outcome as its own pinned row while collapsed, and inside the expansion, with no outcome row, while open', async () => {
    const user = userEvent.setup();
    render(<PrMatrix {...props([trio()], { outcomes: { 'a/x#3': { text: 'auto-merge off', kind: 'ok' } } })} />);
    expect(screen.getByTestId('pr-outcome')).toHaveTextContent('auto-merge off');
    const outcomeRow = row('a/x#3').nextElementSibling as HTMLElement;
    expect(outcomeRow).toHaveClass('prs-matrix-outcome');
    expect(outcomeRow).toContainElement(screen.getByTestId('pr-outcome'));
    expect((outcomeRow.querySelector('td') as HTMLElement).firstElementChild).toHaveClass('prs-matrix-pinned');
    expect(document.querySelectorAll('.prs-matrix-outcome')).toHaveLength(1);
    await user.click(row('a/x#3'));
    expect(screen.getAllByTestId('pr-outcome')).toHaveLength(1);
    expect(screen.getByTestId('pr-expand-a/x#3')).toContainElement(screen.getByTestId('pr-outcome'));
    expect(document.querySelector('.prs-matrix-outcome')).toBeNull();
  });

  it('says updating… in the Base cell only: no outcome row or line, collapsed or open, and the split itself reads Updating…', async () => {
    const user = userEvent.setup();
    const marks = { 'a/x#2': { sha: SHA } };
    render(<PrMatrix {...props([repo('a/x', [behind])], { marks, outcomes: { 'a/x#2': { text: 'updating…', kind: 'updating' } } })} />);
    expect(within(row('a/x#2')).getByText('updating…')).toBeInTheDocument();
    expect(document.querySelector('.prs-matrix-outcome')).toBeNull();
    expect(screen.queryByTestId('pr-outcome')).not.toBeInTheDocument();
    await user.click(row('a/x#2'));
    const expansion = screen.getByTestId('pr-expand-a/x#2');
    expect(screen.queryByTestId('pr-outcome')).not.toBeInTheDocument();
    // A busy next move (`nextMove`'s `updating`) disables the whole split, so the menu's old `updating…` Update row is unreachable: the main half says it.
    const main = within(expansion).getByRole('button', { name: 'Updating… #2' });
    expect(main).toBeDisabled();
    expect(within(expansion).getByRole('button', { name: 'Merge options for #2' })).toBeDisabled();
    expect(expansion.querySelector('.prs-why')?.textContent ?? '').not.toContain('updating…');
  });

  it('draws branch updated as an outcome row under the collapsed row', () => {
    render(<PrMatrix {...props([repo('a/x', [behind])], { outcomes: { 'a/x#2': { text: 'branch updated', kind: 'ok' } } })} />);
    const outcomeRow = row('a/x#2').nextElementSibling as HTMLElement;
    expect(outcomeRow).toHaveClass('prs-matrix-outcome');
    expect(outcomeRow).toHaveTextContent('branch updated');
  });

  it('draws no extra row for a PR with no outcome line', () => {
    render(<PrMatrix {...props([repo('a/x', [clean])])} />);
    expect(row('a/x#3').nextElementSibling).toBeNull();
  });

  it('draws the outcome of a PR a write took off the list above the table', () => {
    render(<PrMatrix {...props([trio()], { outcomes: { 'a/x#12': { text: 'merged', kind: 'ok' } } })} />);
    expect(screen.getByText('a/x#12 merged')).toBeInTheDocument();
  });

  it('draws the truncated note below the table', () => {
    render(<PrMatrix {...props([repo('a/x', [clean], { truncated: true, total: 90 })])} />);
    expect(screen.getByTestId('pr-truncated-a/x')).toHaveTextContent('a/x: showing 1 of 90');
  });

  it('puts the run warning in the PR column sub-line', () => {
    const runPr = pr({ number: 9, head: 'backlog/42', review: 'approved', url: 'https://github.com/a/x/pull/9' });
    const ctx: PrLayoutProps['ctx'] = {
      ...EMPTY_CTX,
      projects: [{ name: 'x', path: '/p/x', repo: 'a/x' }] as unknown as ProjectSummary[],
      runs: [
        {
          runId: 'r1',
          project: '/p/x',
          status: 'running',
          base: 'main',
          queue: [{ id: '42', title: 't', stage: 'pending' } as RunQueueItem]
        } as OrchestratorRun
      ]
    };
    expect(prRunWarning(runPr, 'a/x', ctx, NOW)).toBe('run in progress on this machine');
    render(<PrMatrix {...props([repo('a/x', [runPr])], { ctx })} />);
    expect(row('a/x#9')).toHaveTextContent('run in progress on this machine');
  });

  it("keeps a rate-limited repo's rows, draws no muted row for it, and says Can't read below the table", () => {
    const limited = repo('a/x', [failing, clean], { access: 'rate-limited', detail: 'GitHub rate limit reached' });
    render(<PrMatrix {...props([limited])} />);
    expect(rowIds()).toEqual(['pr-mrow-a/x#1', 'pr-mrow-a/x#3']);
    expect(document.querySelector('.prs-matrix-fail')).toBeNull();
    expect(screen.queryByTestId(/^pr-mfail-/)).not.toBeInTheDocument();
    const line = screen.getByTestId('pr-cantread-a/x');
    expect(line).toHaveTextContent("Can't read · a/x — GitHub rate limit reached");
    expect(screen.getByRole('table').compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("draws only the Can't read line for a failing repo that holds no PR, and no empty-state sentence for it", () => {
    render(<PrMatrix {...props([repo('a/x', [clean]), repo('a/y', [], { access: 'error', detail: 'boom' })])} />);
    expect(screen.getByTestId('pr-cantread-a/y')).toHaveTextContent("Can't read · a/y — boom");
    expect(rowIds()).toEqual(['pr-mrow-a/x#3']);
    expect(screen.queryByText('no open pull requests')).not.toBeInTheDocument();
  });

  it('draws no table, no empty sentence and no legend when the only shown repo failed — only the line', () => {
    render(<PrMatrix {...props([repo('a/y', [], { access: 'rate-limited', detail: 'slow down' })])} />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByText('no open pull requests')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pr-matrix-legend')).not.toBeInTheDocument();
    expect(screen.getByTestId('pr-cantread-a/y')).toHaveTextContent("Can't read · a/y — slow down");
  });
});
