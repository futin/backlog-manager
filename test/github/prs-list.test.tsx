/**
 * @jest-environment jsdom
 */
import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { PrList } from '../../client/src/components/github/PrList';
import type { PrLayoutProps } from '../../client/src/components/github/pr-layout-props';
import { DEPARTED_KEEP, type PrGroup } from '../../client/src/lib/pr-layouts';
import type { MergeRecord } from '../../client/src/lib/pr-merge-flow';
import { menuRow } from '../helpers/pr-keys';
import type { PrRepoView, PullRequestRow } from '../../shared/types';

/**
 * GitHub › PRs, List layout (`.claude/DESIGN.md` §8.11; spec `2026-12-02-prs-track-redesign-design.md` §4.6, §4.3 step 3, §4.7, edges 3, 13, 23 and 24; mock
 * `E-List.dc.html`). `PrList` is rendered with fixture props; the page's own suite (`prs-view.test.tsx`) drives the merge flow and the presses end to end.
 * What must hold: one table across repos, the five next-move groups in their drawn order with their exact hints, oldest first inside a group, the Show
 * filter's toggle, a held row in the group its record kept, the receipts and departed lines in the table's bottom block, the header pills counted from the
 * drawn rows only, the repo chips and the tone legend — and no expansion anywhere.
 */

const NOW = Date.parse('2026-10-29T12:00:00Z');
const DAY = 24 * 3_600_000;
const SHA = 'a'.repeat(40);

function pr(over: Partial<PullRequestRow> & Pick<PullRequestRow, 'number'>): PullRequestRow {
  return {
    title: `title ${over.number}`,
    url: `https://github.com/a/x/pull/${over.number}`,
    author: 'ana',
    draft: false,
    head: `feature/${over.number}`,
    headSha: SHA,
    base: 'main',
    crossRepository: false,
    maintainerCanModify: true,
    createdAt: new Date(NOW - 6 * DAY).toISOString(),
    updatedAt: new Date(NOW - 3_600_000).toISOString(),
    mergeable: 'mergeable',
    mergeState: 'clean',
    review: null,
    checks: 'success',
    checkCounts: null,
    autoMerge: null,
    canUpdateBranch: true,
    origin: null,
    ...over
  };
}

/** `polledAt` is relative to the REAL clock: the chips' `PolledAge` runs on its own `useNow`, not on the fixture's `now`. */
function repo(name: string, prs: PullRequestRow[], over: Partial<PrRepoView> = {}): PrRepoView {
  return {
    repo: name,
    polledAt: new Date(Date.now() - 12_000).toISOString(),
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
    merging: new Set(),
    held: new Map(),
    receipts: [],
    pressing: null,
    press: jest.fn(() => Promise.resolve(null)),
    onMerge: jest.fn(),
    resolves: new Map(),
    gateFor: () => null,
    resolve: jest.fn(() => Promise.resolve()),
    dashboards: null,
    ...over
  };
}

/** `PrList` over the filter state its page holds (`PullRequestsView`, #1043), so the segments work here as they do there. */
function Listed(p: PrLayoutProps) {
  const [filter, setFilter] = useState<PrGroup | null>(null);
  return <PrList {...p} filter={filter} onFilter={setFilter} />;
}

/** A landed merge of `p` in `r`, two minutes before NOW unless said otherwise. */
function record(r: PrRepoView, p: PullRequestRow, over: Partial<MergeRecord> = {}): MergeRecord {
  return {
    key: `${r.repo}#${p.number}`,
    repo: r.repo,
    number: p.number,
    title: p.title,
    base: p.base,
    method: 'squash',
    group: 'ready',
    landedAt: NOW - 120_000,
    snapshot: { repo: r, pr: p },
    ...over
  };
}

/** One PR per group: clean (Ready), failing (Needs you), behind (Update), running (In motion), draft (Parked). */
const READY = pr({ number: 1, title: 'ready one' });
const FAILING = pr({ number: 2, title: 'failing one', checks: 'failure' });
const BEHIND = pr({ number: 3, title: 'behind one', mergeState: 'behind' });
const RUNNING = pr({ number: 4, title: 'running one', checks: 'pending' });
const DRAFT = pr({ number: 5, title: 'draft one', draft: true });

const groupOf = (g: PrGroup): HTMLElement | null => screen.queryByTestId(`pr-group-${g}`);
const rowsIn = (g: PrGroup): string[] =>
  [...(groupOf(g)?.querySelectorAll('[data-testid^="pr-row-"]') ?? [])].map((el) => el.getAttribute('data-testid') ?? '');
const show = (): HTMLElement => screen.getByRole('group', { name: 'Show' });
const headCell = (cell: string): HTMLElement => screen.getByTestId(`pr-list-head-${cell}`);
const pills = (el: HTMLElement): string[] => [...el.querySelectorAll('.ui-pill')].map((p) => `${p.className.replace(/^ui-pill ui-pill-/, '')}:${p.textContent}`);

describe('PrList — groups', () => {
  it('draws the groups in the order Ready to merge, Needs you, Update, In motion, Parked, each with its name, count and hint', () => {
    render(<Listed {...props([repo('a/x', [DRAFT, RUNNING, BEHIND, FAILING, READY])])} />);
    const groups = [...document.querySelectorAll('[data-testid^="pr-group-"]')];
    expect(groups.map((g) => g.getAttribute('data-testid'))).toEqual([
      'pr-group-ready',
      'pr-group-needs-you',
      'pr-group-update',
      'pr-group-in-motion',
      'pr-group-parked'
    ]);
    const head = (g: PrGroup) => groupOf(g)?.querySelector('.prs-list-group') as HTMLElement;
    expect(head('ready').querySelector('.prs-list-group-name')).toHaveTextContent(/^Ready to merge$/);
    expect(head('ready').querySelector('.ui-pill')).toHaveTextContent(/^1$/);
    expect(head('ready').querySelector('.prs-list-group-hint')).toHaveTextContent(/^checks passed, nothing in the way$/);
    expect(head('needs-you').querySelector('.prs-list-group-hint')).toHaveTextContent(/^failing, conflicting or changes asked for$/);
    expect(head('update').querySelector('.prs-list-group-hint')).toHaveTextContent(/^behind the base — update first$/);
    expect(head('in-motion').querySelector('.prs-list-group-hint')).toHaveTextContent(/^running, armed or still computing — no click needed$/);
    expect(head('parked').querySelector('.prs-list-group-hint')).toHaveTextContent(/^drafts, sync off, waiting on a review, blocks GitHub does not name$/);
    expect(rowsIn('needs-you')).toEqual(['pr-row-a/x#2']);
    expect(rowsIn('parked')).toEqual(['pr-row-a/x#5']);
  });

  it('draws no empty group, and keeps its Show segment with count 0', () => {
    render(<Listed {...props([repo('a/x', [READY, FAILING])])} />);
    expect(groupOf('parked')).toBeNull();
    expect(groupOf('update')).toBeNull();
    expect(
      within(show())
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['Ready to merge 1', 'Needs you 1', 'Update 0', 'In motion 0', 'Parked 0']);
    expect(show()).toHaveClass('ui-seg-track');
  });

  it('sorts a group oldest first across repos, and labels each row with its repo', () => {
    const a5 = pr({ number: 5, title: 'a five', url: 'https://github.com/futin/a/pull/5', createdAt: new Date(NOW - 2 * DAY).toISOString() });
    const b3 = pr({ number: 3, title: 'b three', url: 'https://github.com/futin/b/pull/3', createdAt: new Date(NOW - 4 * DAY).toISOString() });
    render(<Listed {...props([repo('futin/a', [a5]), repo('futin/b', [b3])])} />);
    expect(rowsIn('ready')).toEqual(['pr-row-futin/b#3', 'pr-row-futin/a#5']);
    expect(screen.getByTestId('pr-row-futin/a#5').querySelector('.prs-row-repo')).toHaveTextContent(/^a$/);
    expect(screen.getByTestId('pr-row-futin/b#3').querySelector('.prs-row-repo')).toHaveTextContent(/^b$/);
  });

  it('draws two repos each with #7, keyed apart', () => {
    render(<Listed {...props([repo('a/x', [pr({ number: 7, checks: 'failure' })]), repo('a/y', [pr({ number: 7, checks: 'failure' })])])} />);
    expect(screen.getByTestId('pr-row-a/x#7')).toBeInTheDocument();
    expect(screen.getByTestId('pr-row-a/y#7')).toBeInTheDocument();
  });

  it('puts a row with an update mark In motion', () => {
    render(<Listed {...props([repo('a/x', [READY])], { marks: { 'a/x#1': { sha: SHA } } })} />);
    expect(rowsIn('in-motion')).toEqual(['pr-row-a/x#1']);
  });
});

describe('PrList — the Show filter', () => {
  it('shows one group on a click and every group on a second', async () => {
    const user = userEvent.setup();
    render(<Listed {...props([repo('a/x', [READY, FAILING, BEHIND])])} />);
    const needs = within(show()).getByRole('button', { name: 'Needs you 1' });
    await user.click(needs);
    expect(needs).toHaveAttribute('aria-pressed', 'true');
    expect(groupOf('needs-you')).not.toBeNull();
    expect(groupOf('ready')).toBeNull();
    expect(groupOf('update')).toBeNull();
    await user.click(needs);
    expect(needs).toHaveAttribute('aria-pressed', 'false');
    expect(groupOf('ready')).not.toBeNull();
    expect(groupOf('update')).not.toBeNull();
  });

  it('says No pull request in this group. when the selected group holds none', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Listed {...props([repo('a/x', [READY, FAILING])])} />);
    await user.click(within(show()).getByRole('button', { name: 'Needs you 1' }));
    rerender(<Listed {...props([repo('a/x', [READY, pr({ number: 2, title: 'failing one' })])])} />);
    expect(screen.getByText('No pull request in this group.')).toBeInTheDocument();
    expect(within(show()).getByRole('button', { name: 'Needs you 0' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('no open pull requests')).not.toBeInTheDocument();
  });
});

describe('PrList — held rows', () => {
  it('held row keeps its group: under Ready to merge until the fold, even when the payload no longer lists it (edge 3)', async () => {
    const user = userEvent.setup();
    const a = repo('futin/a', [READY]);
    const held = new Map([['futin/a#1', record(a, READY, { landedAt: NOW })]]);
    // The next payload lists nothing for #1, and a failing #2 under Needs you.
    const after = repo('futin/a', [FAILING]);
    render(<Listed {...props([after], { held })} />);
    expect(rowsIn('ready')).toEqual(['pr-row-futin/a#1']);
    expect(screen.getByTestId('pr-row-futin/a#1').querySelector('.prs-merged-line')).toHaveTextContent(/^Merged into main · squash · just now$/);
    // The Show segments count the held row in the group it is drawn in.
    expect(within(show()).getByRole('button', { name: 'Ready to merge 1' })).toBeInTheDocument();
    expect(within(show()).getByRole('button', { name: 'Needs you 1' })).toBeInTheDocument();

    // Filtered to Needs you: the held row is not drawn there, and nothing about it changes — the fold is the page's and does not read the filter.
    await user.click(within(show()).getByRole('button', { name: /^Needs you/ }));
    expect(screen.queryByTestId('pr-row-futin/a#1')).toBeNull();
    expect(rowsIn('needs-you')).toEqual(['pr-row-futin/a#2']);
  });

  it('keeps a held row in its record group when the re-read still lists it under another', () => {
    const a = repo('futin/a', [READY]);
    const held = new Map([['futin/a#1', record(a, READY, { landedAt: NOW })]]);
    render(<Listed {...props([repo('futin/a', [{ ...READY, checks: 'failure' }])], { held })} />);
    expect(rowsIn('ready')).toEqual(['pr-row-futin/a#1']);
    expect(groupOf('needs-you')).toBeNull();
  });

  it('draws a chip for a repo whose only content is a held row', () => {
    const a = repo('futin/a', [READY]);
    const held = new Map([['futin/a#1', record(a, READY, { landedAt: NOW })]]);
    render(<Listed {...props([repo('futin/a', []), repo('futin/b', [pr({ number: 2 })])], { held })} />);
    expect(screen.getByTestId('pr-chip-futin/a')).toHaveTextContent(/^a0 open · /);
    expect(rowsIn('ready')).toEqual(['pr-row-futin/a#1', 'pr-row-futin/b#2']);
  });

  it('draws neither a held row nor a receipt for a repo that is not shown, as Cards does not', () => {
    const gone = repo('futin/gone', [READY]);
    const held = new Map([['futin/gone#1', record(gone, READY, { landedAt: NOW })]]);
    const receipts = [record(gone, pr({ number: 9 }), { repo: 'futin/gone', key: 'futin/gone#9' })];
    render(<Listed {...props([repo('futin/b', [pr({ number: 2 })])], { held, receipts })} />);
    expect(screen.queryByTestId('pr-row-futin/gone#1')).toBeNull();
    expect(screen.queryByTestId('pr-receipt-futin/gone#9')).toBeNull();
    expect(screen.queryByTestId('pr-chip-futin/gone')).toBeNull();
  });
});

describe('PrList — the bottom block', () => {
  it('draws receipts in landing order across repos, newest last, each repo cut to DEPARTED_KEEP', () => {
    const a = repo('futin/a', [READY]);
    const b = repo('futin/b', []);
    // Interleaved landings: a#11 (oldest) … a#15; b#21, b#22. a keeps its newest DEPARTED_KEEP.
    const receipts = [
      record(a, pr({ number: 11 }), { repo: 'futin/a', key: 'futin/a#11', landedAt: NOW - 70_000 }),
      record(b, pr({ number: 21 }), { repo: 'futin/b', key: 'futin/b#21', landedAt: NOW - 60_000 }),
      record(a, pr({ number: 12 }), { repo: 'futin/a', key: 'futin/a#12', landedAt: NOW - 50_000 }),
      record(a, pr({ number: 13 }), { repo: 'futin/a', key: 'futin/a#13', landedAt: NOW - 40_000 }),
      record(b, pr({ number: 22 }), { repo: 'futin/b', key: 'futin/b#22', landedAt: NOW - 30_000 }),
      record(a, pr({ number: 14 }), { repo: 'futin/a', key: 'futin/a#14', landedAt: NOW - 20_000 })
    ];
    render(<Listed {...props([a, b], { receipts })} />);
    const foot = screen.getByTestId('pr-list-foot');
    const keys = [...foot.querySelectorAll('[data-testid^="pr-receipt-"]')].map((el) => el.getAttribute('data-testid')?.slice('pr-receipt-'.length));
    expect(DEPARTED_KEEP).toBe(3);
    expect(keys).toEqual(['futin/b#21', 'futin/a#12', 'futin/a#13', 'futin/b#22', 'futin/a#14']);
    // The block sits inside the table, after every group.
    const table = screen.getByTestId('pr-list-table');
    expect(table).toContainElement(foot);
    expect(groupOf('ready')?.compareDocumentPosition(foot) ?? 0).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('reads one receipt as ✓ #n <title> · Merged into main · squash · 2m ago · <owner/name>', () => {
    const a = repo('futin/a', [READY]);
    const p677 = pr({ number: 677, title: 'fix(jira): keep a picked status chip' });
    render(<Listed {...props([a], { receipts: [record(a, p677)] })} />);
    const line = screen.getByTestId('pr-receipt-futin/a#677');
    expect(line).toHaveTextContent(/^✓ #677 fix\(jira\): keep a picked status chip · Merged into main · squash · 2m ago · futin\/a$/);
    expect(line.querySelector('.prs-receipt-mark')).toHaveAttribute('aria-hidden', 'true');
  });

  it('draws a departed outcome as <owner/name>#n <text>, the error one in red, in the same block', () => {
    const outcomes = {
      'futin/a#7': { text: 'auto-merge armed', kind: 'ok' as const },
      'futin/a#8': { text: 'Pull Request is not mergeable', kind: 'error' as const }
    };
    render(<Listed {...props([repo('futin/a', [READY])], { outcomes })} />);
    const foot = screen.getByTestId('pr-list-foot');
    expect(within(foot).getByTestId('pr-departed-futin/a#7')).toHaveTextContent(/^futin\/a#7 auto-merge armed$/);
    expect(within(foot).getByTestId('pr-departed-futin/a#8')).toHaveClass('prs-outcome-error');
  });

  it('keeps the table header and the receipts when every PR has merged, and says no open pull requests once they are gone', () => {
    const a = repo('futin/a', []);
    const { rerender } = render(<Listed {...props([a], { receipts: [record(a, READY)] })} />);
    expect(screen.getByTestId('pr-list-head')).toBeInTheDocument();
    expect(screen.getByTestId('pr-receipt-futin/a#1')).toBeInTheDocument();
    expect(screen.queryByText('no open pull requests')).not.toBeInTheDocument();

    rerender(<Listed {...props([a])} />);
    expect(screen.getByText('no open pull requests')).toBeInTheDocument();
    expect(screen.queryByTestId('pr-list-table')).toBeNull();
  });

  it('does not claim no open pull requests while a shown repo could not be read', () => {
    render(<Listed {...props([repo('a/x', []), repo('a/y', [], { access: 'rate-limited', detail: 'slow down' })])} />);
    expect(screen.queryByText('no open pull requests')).not.toBeInTheDocument();
    expect(screen.getByTestId('pr-cantread-a/y')).toHaveTextContent("Can't read · a/y — slow down");
  });
});

describe('PrList — the header pills', () => {
  it('counts red and amber per cell, green on Merge, over the drawn rows only, held rows excluded, and draws no 0', async () => {
    const user = userEvent.setup();
    const a = repo('futin/a', [READY, FAILING, BEHIND, pr({ number: 6, checks: 'failure', mergeState: 'behind' })]);
    // #9 is held (it would be a third green) and must not count.
    const p9 = pr({ number: 9 });
    const held = new Map([['futin/a#9', record(a, p9, { landedAt: NOW })]]);
    render(<Listed {...props([a], { held })} />);
    expect(headCell('checks')).toHaveTextContent(/^Checks/);
    expect(pills(headCell('checks'))).toEqual(['bad:2']);
    expect(pills(headCell('base'))).toEqual(['warn:2']);
    expect(pills(headCell('review'))).toEqual([]);
    expect(pills(headCell('merge'))).toContain('done:1');

    // Filtered to Update: only #3 is drawn (#6 is failing, so Needs you).
    await user.click(within(show()).getByRole('button', { name: /^Update/ }));
    expect(pills(headCell('checks'))).toEqual([]);
    expect(pills(headCell('base'))).toEqual(['warn:1']);
  });

  it('counts a behind PR under Base even while its update mark is set (edge 24)', () => {
    render(<Listed {...props([repo('a/x', [BEHIND])], { marks: { 'a/x#3': { sha: SHA } } })} />);
    expect(pills(headCell('base'))).toEqual(['warn:1']);
  });
});

describe('PrList — the repo chips', () => {
  const chip = (name: string): HTMLElement => screen.getByTestId(`pr-chip-${name}`);

  it('draws a chip per repo with something to show, by name, reading <short> N open · <age> with a refresh icon, and presses its repo', () => {
    const press = jest.fn(() => Promise.resolve(null));
    const z = repo('futin/z', [pr({ number: 1 })]);
    const b = repo('futin/b', [pr({ number: 2 }), pr({ number: 3 })]);
    const empty = repo('futin/e', []);
    render(<Listed {...props([z, empty, b], { press })} />);
    const chips = [...document.querySelectorAll('[data-testid^="pr-chip-"]')].map((el) => el.getAttribute('data-testid'));
    expect(chips).toEqual(['pr-chip-futin/b', 'pr-chip-futin/z']);
    expect(chip('futin/b')).toHaveTextContent(/^b2 open · polled 12 s ago$/);
    expect(chip('futin/b')).toHaveAttribute('title', 'Refresh futin/b');
    // The name is stable: the full repo and its count, never the ticking poll age the chip shows.
    expect(chip('futin/b')).toHaveAccessibleName('Refresh futin/b · 2 open');
    expect(chip('futin/b').querySelector('.prs-refresh-glyph svg')).not.toBeNull();
    fireEvent.click(chip('futin/z'));
    expect(press).toHaveBeenCalledWith('futin/z');
  });

  it('carries a sync off pill on a sync-off repo, and the sync-off sentence once above the table', () => {
    const y = repo('futin/y', [pr({ number: 4 })], { syncOff: 'sync is off for futin/y — turn it on in GitHub › Settings' });
    render(<Listed {...props([y])} />);
    expect(within(screen.getByTestId('pr-chip-futin/y')).getByText('sync off')).toHaveClass('ui-pill-warn');
    const sentence = screen.getByTestId('pr-syncoff-futin/y');
    expect(sentence).toHaveTextContent('sync is off for futin/y');
    expect(sentence.compareDocumentPosition(screen.getByTestId('pr-list-table')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The row itself says it on its why-line, and is Parked.
    expect(screen.getByTestId('pr-row-futin/y#4').querySelector('.prs-why')).toHaveTextContent('sync off');
    expect(rowsIn('parked')).toEqual(['pr-row-futin/y#4']);
  });

  it('draws a chip for a repo whose only content is a receipt', () => {
    const a = repo('futin/a', []);
    render(<Listed {...props([a, repo('futin/b', [READY])], { receipts: [record(a, pr({ number: 9 }))] })} />);
    expect(screen.getByTestId('pr-chip-futin/a')).toHaveTextContent(/^a0 open · /);
  });

  it('spins, disables and says refreshing… on its own press and on an unnamed one, not on another repo’s', () => {
    const repos = [repo('futin/a', [READY]), repo('futin/b', [pr({ number: 2 })])];
    const { rerender } = render(<Listed {...props(repos, { pressing: { repo: 'futin/a' } })} />);
    expect(chip('futin/a')).toBeDisabled();
    expect(chip('futin/a')).toHaveTextContent(/^a1 open · refreshing…$/);
    expect(chip('futin/a').querySelector('.prs-spin')).not.toBeNull();
    expect(chip('futin/b')).toBeEnabled();
    expect(chip('futin/b').querySelector('.prs-spin')).toBeNull();

    rerender(<Listed {...props(repos, { pressing: { repo: null } })} />);
    expect(chip('futin/a')).toBeDisabled();
    expect(chip('futin/b')).toBeDisabled();
    expect(chip('futin/b')).toHaveTextContent('refreshing…');
  });

  it('says not read yet for a repo never polled', () => {
    render(<Listed {...props([repo('futin/a', [READY], { polledAt: null })])} />);
    expect(chip('futin/a')).toHaveTextContent(/^a1 open · not read yet$/);
  });
});

describe('PrList — legend, rows and notes', () => {
  it('draws the tone legend under the table: fine, yours to fix, broken, moving, ready, not yet', () => {
    render(<Listed {...props([repo('a/x', [READY])])} />);
    const legend = screen.getByTestId('pr-list-legend');
    expect([...legend.querySelectorAll('.prs-track-cell')].map((el) => [el.textContent, el.getAttribute('data-tone')])).toEqual([
      ['fine', 'ok'],
      ['yours to fix', 'warn'],
      ['broken', 'bad'],
      ['moving', 'run'],
      ['ready', 'go'],
      ['not yet', 'na']
    ]);
    expect(screen.getByTestId('pr-list-table').compareDocumentPosition(legend) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('draws no expand arrow, and Enter on a row opens nothing', () => {
    render(<Listed {...props([repo('a/x', [READY, FAILING])])} />);
    const r = screen.getByTestId('pr-row-a/x#2');
    fireEvent.keyDown(r, { key: 'Enter' });
    // The only `aria-expanded` on the page is each split's chevron, and none is open.
    for (const el of document.querySelectorAll('[aria-expanded]')) expect(el).toHaveClass('ui-split-more');
    expect(document.querySelector('[aria-expanded="true"]')).toBeNull();
    expect(r).not.toHaveAttribute('tabindex');
    expect(document.querySelector('.prs-matrix-expand, [data-testid^="pr-expand-"]')).toBeNull();
  });

  it('draws the 28 px tile, the side keys and the GitHub link on every row', () => {
    render(<Listed {...props([repo('a/x', [READY])])} />);
    const r = screen.getByTestId('pr-row-a/x#1');
    expect(r.querySelector('.ui-glyph-tile')).toHaveAttribute('data-size', '28');
    expect(r.lastElementChild).toHaveClass('prs-keys-side');
    expect(within(r).getByRole('link', { name: 'Open #1 on GitHub' })).toBeInTheDocument();
  });

  it('hands the page its write keyed by <repo>#<number>, with the repo and the PR head', async () => {
    const user = userEvent.setup();
    const write = jest.fn(() => Promise.resolve());
    render(<Listed {...props([repo('a/x', [BEHIND])], { write })} />);
    await user.click(menuRow(screen.getByTestId('pr-row-a/x#3').querySelector('.prs-keys-side') as HTMLElement, 'Update branch'));
    expect(write).toHaveBeenCalledWith('a/x#3', 'a/x', SHA, expect.any(Function));
  });

  it('draws an outcome line under its row', () => {
    render(<Listed {...props([repo('a/x', [READY])], { outcomes: { 'a/x#1': { text: 'auto-merge armed', kind: 'ok' } } })} />);
    expect(within(screen.getByTestId('pr-row-a/x#1')).getByTestId('pr-outcome')).toHaveTextContent('auto-merge armed');
  });

  it('draws the truncated and Can’t read lines below the table', () => {
    const x = repo('a/x', [READY], { truncated: true, total: 140 });
    render(<Listed {...props([x, repo('a/y', [], { access: 'error', detail: 'boom' })])} />);
    const table = screen.getByTestId('pr-list-table');
    for (const id of ['pr-truncated-a/x', 'pr-cantread-a/y']) {
      expect(table.compareDocumentPosition(screen.getByTestId(id)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.getByTestId('pr-truncated-a/x')).toHaveTextContent('a/x: showing 1 of 140');
  });
});
