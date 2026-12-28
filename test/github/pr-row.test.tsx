/**
 * @jest-environment jsdom
 */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { PrRow } from '../../client/src/components/github/PrRow';
import { PrTrack, PrTrackHeader } from '../../client/src/components/github/PrTrack';
import type { PrLayoutProps } from '../../client/src/components/github/pr-layout-props';
import type { MergeRecord } from '../../client/src/lib/pr-merge-flow';
import type { PrOutcome } from '../../client/src/lib/prs';
import { TRACK_CELLS, trackCells } from '../../client/src/lib/pr-track';
import { mainOf, moreOf, openOf } from '../helpers/pr-keys';
import type { DashboardsView, MergeMethod, OrchestratorRun, ProjectSummary, PrRepoView, PrResolveState, PullRequestRow, RunQueueItem } from '../../shared/types';

/**
 * One PR row as both layouts draw it (spec `2026-12-02-prs-track-redesign-design.md` §4.1, §4.2, §4.4, §4.3 step 2): the status tile, the `#n` link and title,
 * the four-cell track, the meta line, the next-move split with its menu, and the sub-line stack under it. The row decides nothing — the cells are `trackCells`',
 * the split `nextMove`'s, the menu `mergeMenuRows`' — so these cases pin what reaches the screen, and the lib suites pin the derivations.
 *
 * The clock is fixed (`NOW`), and every stamp is relative to it, so the `opened 3h ago` the meta line prints is exact whatever day the suite runs.
 */

const NOW = Date.parse('2026-10-29T12:00:00Z');
const HOUR = 3_600_000;
const iso = (ms: number): string => new Date(ms).toISOString();

function repo(over: Partial<PrRepoView> = {}): PrRepoView {
  return {
    repo: 'futin/x',
    polledAt: iso(NOW - 10_000),
    access: 'ok',
    detail: null,
    syncOff: null,
    methods: ['squash', 'merge'],
    autoMergeAllowed: true,
    prs: [],
    total: 0,
    truncated: false,
    checksDetail: null,
    ...over
  };
}

function pr(over: Partial<PullRequestRow> = {}): PullRequestRow {
  return {
    number: 5,
    title: 'title 5',
    url: 'https://github.com/futin/x/pull/5',
    author: 'ana',
    draft: false,
    head: 'feature/5',
    headSha: '5a'.repeat(20),
    base: 'main',
    crossRepository: false,
    maintainerCanModify: true,
    // Opened 3 h ago, touched 5 min ago: an age read off `updatedAt` would print `5m ago`, so `opened 3h ago` proves the meta reads `createdAt`.
    createdAt: iso(NOW - 3 * HOUR),
    updatedAt: iso(NOW - 5 * 60_000),
    mergeable: 'mergeable',
    mergeState: 'clean',
    review: 'approved',
    checks: 'success',
    checkCounts: { total: 9, failing: 0, running: 0 },
    autoMerge: null,
    canUpdateBranch: true,
    origin: null,
    ...over
  };
}

const EMPTY_CTX: PrLayoutProps['ctx'] = { projects: [], items: [], runs: [], remote: [], remoteStarting: [] };

function props(over: Partial<PrLayoutProps> = {}): PrLayoutProps {
  return {
    repos: [],
    outcomes: {},
    marks: {},
    now: NOW,
    ctx: EMPTY_CTX,
    write: async () => {},
    inFlight: new Set(),
    merging: new Set(),
    held: new Map(),
    receipts: [],
    pressing: null,
    press: () => Promise.resolve(null),
    onMerge: () => {},
    resolves: new Map(),
    gateFor: () => null,
    resolve: async () => {},
    dashboards: null,
    ...over
  };
}

interface Draw {
  r?: PrRepoView;
  p?: PullRequestRow;
  layout?: Partial<PrLayoutProps>;
  merging?: boolean;
  held?: MergeRecord;
  showRepo?: boolean;
  tileSize?: 28 | 40;
  actions?: 'title' | 'side';
  onMerge?: (r: PrRepoView, p: PullRequestRow, method: MergeMethod) => void;
}

function draw({ r = repo(), p = pr(), layout = {}, merging = false, held, showRepo = false, tileSize = 28, actions = 'side', onMerge = () => {} }: Draw = {}) {
  render(
    <ul>
      <PrRow
        repo={r}
        pr={p}
        props={props(layout)}
        tileSize={tileSize}
        merging={merging}
        held={held}
        showRepo={showRepo}
        repoLabel="x"
        actions={actions}
        onMerge={onMerge}
      />
    </ul>
  );
  return screen.getByTestId(`pr-row-${r.repo}#${p.number}`);
}

const keysOf = (row: HTMLElement) => row.querySelector('.prs-keys-side') as HTMLElement;
const cellOf = (row: HTMLElement, cell: string) => row.querySelector(`.prs-track-cell[data-cell="${cell}"]`) as HTMLElement;
const menuOf = (row: HTMLElement) => within(row).getByRole('dialog', { name: 'Merge menu' });
/** The element a control's `aria-describedby` points at, or `null`. */
function description(el: HTMLElement): HTMLElement | null {
  const id = el.getAttribute('aria-describedby');
  return id === null ? null : document.getElementById(id);
}

describe('PrTrack — the four cells', () => {
  it('draws Checks, Review, Base and Merge in that order, each its word as text with its tone', () => {
    const row = draw({ p: pr({ mergeState: 'behind', review: 'review-required' }) });
    const track = row.querySelector('.prs-track') as HTMLElement;
    expect([...track.querySelectorAll('.prs-track-cell')].map((el) => el.getAttribute('data-cell'))).toEqual([...TRACK_CELLS]);
    const expected = trackCells(pr({ mergeState: 'behind', review: 'review-required' }), repo(), { merging: false, updating: false });
    for (const cell of TRACK_CELLS) {
      expect(cellOf(row, cell)).toHaveTextContent(expected[cell].word);
      expect(cellOf(row, cell)).toHaveAttribute('data-tone', expected[cell].tone);
    }
    // Hand-checked words, so a builder that drew the wrong field could not pass by agreeing with itself.
    expect(cellOf(row, 'checks')).toHaveTextContent('9 passed');
    expect(cellOf(row, 'checks')).toHaveAttribute('data-tone', 'ok');
    expect(cellOf(row, 'review')).toHaveTextContent('required');
    expect(cellOf(row, 'review')).toHaveAttribute('data-tone', 'warn');
    expect(cellOf(row, 'base')).toHaveTextContent('behind main');
    expect(cellOf(row, 'merge')).toHaveTextContent('update first');
    expect(cellOf(row, 'merge')).toHaveAttribute('data-tone', 'na');
  });

  it('a red PR GitHub would still merge reads can override, amber, beside its red Checks cell', () => {
    const row = draw({ p: pr({ checks: 'failure', mergeState: 'unstable', checkCounts: { total: 1, failing: 1, running: 0 } }) });
    expect(cellOf(row, 'merge')).toHaveTextContent('can override');
    expect(cellOf(row, 'merge')).toHaveAttribute('data-tone', 'warn');
    expect(cellOf(row, 'checks')).toHaveAttribute('data-tone', 'bad');
  });

  it('names each cell to a screen reader by its column, and the header variant is the four labels, hidden from it', () => {
    render(
      <>
        <PrTrack cells={trackCells(pr(), repo(), { merging: false, updating: false })} />
        <PrTrackHeader />
      </>
    );
    const [track, header] = [...document.querySelectorAll('.prs-track')] as HTMLElement[];
    expect(track.querySelector('[data-cell="checks"]')).toHaveTextContent('Checks: 9 passed');
    expect(header).toHaveClass('prs-track-head');
    expect(header).toHaveAttribute('aria-hidden', 'true');
    expect([...header.children].map((el) => el.textContent)).toEqual(['Checks', 'Review', 'Base', 'Merge']);
  });
});

describe('PrRow — the meta line and no pills', () => {
  it('draws no pill for what a cell says, and keeps the run warning as the one pill at the meta line\'s end', () => {
    const runCtx: PrLayoutProps['ctx'] = {
      ...EMPTY_CTX,
      projects: [{ name: 'x', path: '/p/x', repo: 'futin/x' }] as unknown as ProjectSummary[],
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
    const row = draw({ p: pr({ mergeState: 'behind', head: 'backlog/42' }), layout: { ctx: runCtx } });
    const pills = [...row.querySelectorAll('.ui-pill')];
    expect(pills.map((el) => el.textContent)).toEqual(['run in progress on this machine']);
    for (const fact of ['approved', '9 checks passing', 'behind base']) expect(pills.some((el) => el.textContent?.includes(fact))).toBe(false);
    const meta = row.querySelector('.prs-meta') as HTMLElement;
    expect(meta.lastElementChild).toHaveTextContent('run in progress on this machine');
  });

  it('reads author · head → base · opened <age>, the age from createdAt, with no repo unless showRepo', () => {
    const row = draw();
    const meta = row.querySelector('.prs-meta') as HTMLElement;
    expect([...meta.querySelectorAll('.prs-meta-item')].map((el) => el.textContent)).toEqual(['Aana·', 'feature/5 → main·', 'opened 3h ago']);
    expect(row.querySelector('.prs-row-repo')).toBeNull();
  });

  it('opens the meta line with the repo label when showRepo, its full name on hover', () => {
    const row = draw({ showRepo: true });
    const items = [...row.querySelectorAll('.prs-meta-item')];
    expect(items[0]).toHaveTextContent('x·');
    expect(items[0].querySelector('.prs-row-repo')).toHaveAttribute('title', 'futin/x');
  });

  it('drops the opened part when createdAt cannot be read', () => {
    const row = draw({ p: pr({ createdAt: 'not a date' }) });
    expect([...row.querySelectorAll('.prs-meta-item')].map((el) => el.textContent)).toEqual(['Aana·', 'feature/5 → main']);
    expect(row).not.toHaveTextContent('opened');
  });
});

describe('PrRow — the next-move split', () => {
  it('labels the main half by nextMove: Merge, ink, on a ready PR; Update on a behind one; Auto-merge while checks run', () => {
    const ready = draw();
    expect(mainOf(keysOf(ready))).toHaveTextContent(/^Merge$/);
    expect(mainOf(keysOf(ready))).toHaveAccessibleName('Merge #5');
    expect(keysOf(ready).querySelector('.ui-split')).not.toHaveClass('ui-split-outline');
  });

  it('labels Update on a behind PR, outline', () => {
    const row = draw({ p: pr({ mergeState: 'behind' }) });
    expect(mainOf(keysOf(row))).toHaveTextContent(/^Update$/);
    expect(keysOf(row).querySelector('.ui-split')).toHaveClass('ui-split-outline');
  });

  it('labels Auto-merge while checks run', () => {
    const row = draw({ p: pr({ checks: 'pending', checkCounts: { total: 5, failing: 0, running: 2 } }) });
    expect(mainOf(keysOf(row))).toHaveTextContent(/^Auto-merge$/);
  });

  it('a blocked PR reads Blocked, dashed, aria-disabled, its reason the title and the described text', () => {
    const row = draw({ p: pr({ checks: 'failure' }) });
    const main = mainOf(keysOf(row));
    expect(main).toHaveTextContent(/^Blocked$/);
    expect(main).toHaveAttribute('aria-disabled', 'true');
    expect(main).toHaveAttribute('title', 'checks failing');
    expect(description(main)).toHaveTextContent(/^checks failing$/);
    expect(keysOf(row).querySelector('.ui-split')).toHaveClass('ui-split-dashed');
  });

  it('an armed PR on a sync-off repo reads Auto-merge on, aria-disabled', () => {
    const row = draw({ r: repo({ syncOff: 'sync is off for futin/x' }), p: pr({ autoMerge: { method: 'squash', enabledAt: iso(NOW - HOUR) } }) });
    const main = mainOf(keysOf(row));
    expect(main).toHaveTextContent(/^Auto-merge on$/);
    expect(main).toHaveAttribute('aria-disabled', 'true');
    expect(main).toHaveAttribute('title', 'sync off');
  });

  it('keeps Open on GitHub enabled at every tile size, blocked or busy', () => {
    const a = draw({ p: pr({ checks: 'failure' }), tileSize: 40 });
    expect(openOf(keysOf(a))).toHaveAttribute('href', 'https://github.com/futin/x/pull/5');
    expect(openOf(keysOf(a))).not.toHaveAttribute('aria-disabled');
  });

  it('the main half merges at once with the default method', async () => {
    const user = userEvent.setup();
    const calls: string[] = [];
    const row = draw({ onMerge: (r, p, m) => calls.push(`${r.repo}#${p.number} ${m}`) });
    await user.click(mainOf(keysOf(row)));
    expect(calls).toEqual(['futin/x#5 squash']);
  });
});

describe('PrRow — the Merge menu', () => {
  it('draws one row per allowed method, the default first and ticked, then auto-merge and Update branch', async () => {
    const user = userEvent.setup();
    const row = draw({ r: repo({ methods: ['squash', 'merge', 'rebase'] }) });
    await user.click(moreOf(keysOf(row)));
    const rows = within(menuOf(row)).getAllByRole('button');
    expect(rows.map((b) => document.getElementById(b.getAttribute('aria-labelledby')!)?.textContent)).toEqual([
      'Squash and merge',
      'Create a merge commit',
      'Rebase and merge',
      'Enable auto-merge',
      'Update branch'
    ]);
    expect(description(rows[0])).toHaveTextContent(/^merges into main now · default$/);
    expect(description(rows[1])).toHaveTextContent(/^merges into main now$/);
    expect(rows[0].querySelector('.prs-keys-tick')).not.toBeNull();
    expect(menuOf(row).querySelectorAll('.prs-keys-tick')).toHaveLength(1);
  });

  it('a method row merges with that method', async () => {
    const user = userEvent.setup();
    const calls: string[] = [];
    const row = draw({ r: repo({ methods: ['squash', 'merge', 'rebase'] }), onMerge: (_r, _p, m) => calls.push(m) });
    await user.click(moreOf(keysOf(row)));
    await user.click(within(menuOf(row)).getByRole('button', { name: 'Rebase and merge' }));
    expect(calls).toEqual(['rebase']);
  });

  it('one allowed method is one Merge row that merges with it', async () => {
    const user = userEvent.setup();
    const calls: string[] = [];
    const row = draw({ r: repo({ methods: ['rebase'] }), onMerge: (_r, _p, m) => calls.push(m) });
    await user.click(moreOf(keysOf(row)));
    const merge = within(menuOf(row)).getByRole('button', { name: 'Merge' });
    expect(description(merge)).toHaveTextContent(/^merges into main now$/);
    await user.click(merge);
    expect(calls).toEqual(['rebase']);
  });

  it('an override row merges a red PR with its own method', async () => {
    const user = userEvent.setup();
    const calls: string[] = [];
    const row = draw({
      p: pr({ checks: 'failure', mergeState: 'unstable', checkCounts: { total: 1, failing: 1, running: 0 } }),
      r: repo({ methods: ['squash', 'merge', 'rebase'] }),
      onMerge: (_r, _p, m) => calls.push(m)
    });
    await user.click(moreOf(keysOf(row)));
    const rebase = within(menuOf(row)).getByRole('button', { name: 'Rebase and merge anyway' });
    expect(description(rebase)).toHaveTextContent(/^1 check failing · merges into main now$/);
    await user.click(rebase);
    expect(calls).toEqual(['rebase']);
  });

  it('a blocked row is aria-disabled with its reason as its line, and a click merges nothing', async () => {
    const user = userEvent.setup();
    const calls: string[] = [];
    const row = draw({ p: pr({ checks: 'failure' }), onMerge: (_r, _p, m) => calls.push(m) });
    await user.click(moreOf(keysOf(row)));
    const squash = within(menuOf(row)).getByRole('button', { name: 'Squash and merge' });
    expect(squash).toHaveAttribute('aria-disabled', 'true');
    expect(description(squash)).toHaveTextContent(/^checks failing$/);
    await user.click(squash);
    expect(calls).toEqual([]);
  });
});

describe('PrRow — merging and merged in place', () => {
  it('while merging: the tile spins, the Merge cell reads merging…, the main half reads Merging… and both halves are disabled', () => {
    const row = draw({ merging: true });
    expect(row.querySelector('.prs-tile[data-tile="merging"]')).not.toBeNull();
    expect(row.querySelector('.prs-spin')).not.toBeNull();
    // The reduced-motion resting frame (spec §4.9): the merge glyph is in the tile beside the arc, both decorative; CSS alone picks (motion-style guard).
    const tile = row.querySelector('.prs-tile[data-tile="merging"]') as HTMLElement;
    expect(tile.querySelectorAll('.prs-spin svg[aria-hidden="true"]')).toHaveLength(1);
    expect(tile.querySelectorAll('.prs-merge-rest svg[aria-hidden="true"]')).toHaveLength(1);
    expect(row.querySelector('.ui-glyph-tile')).toBeNull();
    expect(cellOf(row, 'merge')).toHaveTextContent('merging…');
    expect(cellOf(row, 'merge')).toHaveAttribute('data-tone', 'run');
    expect(mainOf(keysOf(row))).toHaveTextContent(/^Merging…$/);
    expect(mainOf(keysOf(row))).toBeDisabled();
    expect(moreOf(keysOf(row))).toBeDisabled();
    expect(openOf(keysOf(row))).not.toHaveAttribute('aria-disabled');
  });

  it('held: no cells and no actions, the merged line across them, and the merged glyph for a tile', () => {
    const r = repo();
    const p = pr();
    const held: MergeRecord = {
      key: 'futin/x#5',
      repo: 'futin/x',
      number: 5,
      title: 'title 5',
      base: 'main',
      method: 'squash',
      group: 'ready',
      landedAt: NOW,
      snapshot: { repo: r, pr: p }
    };
    const row = draw({ r, p, held });
    expect(row).toHaveClass('prs-row-merged');
    expect(row.querySelector('.prs-track')).toBeNull();
    expect(row.querySelector('.prs-keys-side')).toBeNull();
    expect(row.querySelector('.prs-merged-line')).toHaveTextContent(/^Merged into main · squash · just now$/);
    expect(row.querySelector('.prs-tile[data-tile="merged"]')).not.toBeNull();
    expect(within(row).getByRole('link', { name: '#5' })).toHaveAttribute('href', 'https://github.com/futin/x/pull/5');
    expect(row).toHaveTextContent('title 5');
  });
});

describe('PrRow — where the keys sit', () => {
  it('puts the keys at the end of the title line under actions="title", with the track and meta under it across the text column', () => {
    const row = draw({ actions: 'title' });
    const main = row.querySelector(':scope > .prs-row-main') as HTMLElement;
    const title = main.querySelector(':scope > .prs-row-title') as HTMLElement;
    expect(title).toHaveClass('prs-row-top');
    expect(title.lastElementChild).toBe(keysOf(row));
    // The track is the text column's own child, outside the keys, so its width never depends on the next move's.
    const track = main.querySelector(':scope > .prs-track') as HTMLElement;
    expect(track).not.toBeNull();
    expect(keysOf(row).contains(track)).toBe(false);
    expect([...main.children].map((el) => el.className)).toEqual(['prs-row-title prs-row-top', 'prs-track', 'prs-line', 'prs-subs']);
    expect(row.querySelector(':scope > .prs-keys-side')).toBeNull();
  });

  it('puts the keys in a column beside the text under actions="side"', () => {
    const row = draw({ actions: 'side' });
    expect(row.querySelector(':scope > .prs-keys-side')).toBe(keysOf(row));
    expect(row.querySelector('.prs-row-title')).not.toHaveClass('prs-row-top');
    expect(row.querySelector('.prs-row-title .prs-keys-side')).toBeNull();
  });
});

describe('PrRow — the sub-line stack', () => {
  it('stacks the why-line, then the resolve line, then the outcome line, under the row', () => {
    const outcome: PrOutcome = { kind: 'error', text: 'GitHub refused the merge' };
    const resolve: PrResolveState = { repo: 'futin/x', number: 5, live: { sessionId: null }, outcome: null };
    const row = draw({
      r: repo({ autoMergeAllowed: false }),
      layout: { outcomes: { 'futin/x#5': outcome }, resolves: new Map([['futin/x#5', resolve]]) }
    });
    const subs = row.querySelector('.prs-subs') as HTMLElement;
    expect([...subs.children].map((el) => (el.matches('[data-testid]') ? el.getAttribute('data-testid') : el.className))).toEqual([
      'prs-why',
      'pr-resolve',
      'pr-outcome'
    ]);
    expect(subs.children[0]).toHaveTextContent(/^auto-merge not enabled on the repo$/);
    expect(subs.children[2]).toHaveTextContent('GitHub refused the merge');
    // The stack is the row's, not the strip's: the key strip draws none of the three.
    expect(keysOf(row).querySelector('.prs-why, [data-testid="pr-outcome"]')).toBeNull();
  });
});

/**
 * The origin item on the meta line: `session ↗` for the session that opened the PR, resolved to a dashboard by `resolveOrigin` (its own suite pins the rules),
 * and the plain short id when no dashboard can be named. The default Settings `linkBase` is `http://127.0.0.1:5174`.
 */
describe('PrRow — the origin session', () => {
  const SID = '7f3c2b1a-0d4e-4c55-9a1e-3b2f6c8d9e01';
  const view = (over: { label?: string; machine?: string | null; remotes?: Array<{ name: string; host: string; url: string }> } = {}): DashboardsView =>
    ({
      home: { label: over.label ?? 'Home', machine: over.machine === undefined ? 'mac' : over.machine },
      dashboards: over.remotes ?? []
    }) as unknown as DashboardsView;
  const remote = { name: 'linux', host: 'linux-box', url: 'http://linux.tail:5174' };
  const origin = (over: Partial<NonNullable<PullRequestRow['origin']>> = {}): PullRequestRow['origin'] => ({ session: 's1', machine: 'mac', items: [], ...over });
  const metaOf = (row: HTMLElement) => row.querySelector('.prs-meta') as HTMLElement;

  it('home origin links through linkBase, with no label', () => {
    const row = draw({ p: pr({ origin: origin() }), layout: { dashboards: view() } });
    const a = within(row).getByRole('link', { name: 'session ↗' });
    expect(a).toHaveAttribute('href', 'http://127.0.0.1:5174/?session=s1');
    expect(a).toHaveAttribute('target', '_blank');
    expect(a).toHaveAttribute('rel', 'noreferrer');
    expect(a).toHaveClass('prs-textlink');
    expect(row).not.toHaveTextContent('(Home)');
  });

  it('home origin with a remote configured is labelled', () => {
    const row = draw({ p: pr({ origin: origin() }), layout: { dashboards: view({ label: 'Studio', remotes: [remote] }) } });
    expect(row.querySelector('.prs-origin')).toHaveTextContent('session ↗ (Studio)');
    expect(within(row).getByRole('link', { name: 'session ↗' })).toHaveAttribute('href', 'http://127.0.0.1:5174/?session=s1');
  });

  it('remote origin links to that dashboard, labelled', () => {
    const row = draw({ p: pr({ origin: origin({ machine: 'linux-box' }) }), layout: { dashboards: view({ remotes: [remote] }) } });
    expect(within(row).getByRole('link', { name: 'session ↗' })).toHaveAttribute('href', 'http://linux.tail:5174/?session=s1');
    expect(row.querySelector('.prs-origin')).toHaveTextContent('session ↗ (linux)');
  });

  it('an unresolved origin is plain text with the full id and machine on hover', () => {
    const row = draw({ p: pr({ origin: origin({ session: SID, machine: 'gone' }) }), layout: { dashboards: view({ remotes: [remote] }) } });
    expect(within(row).queryByRole('link', { name: /session/ })).toBeNull();
    const el = row.querySelector('.prs-origin') as HTMLElement;
    expect(el).toHaveTextContent('session 7f3c2b1a');
    expect(el).toHaveAttribute('title', `session ${SID} on gone`);
  });

  it('a stamp with no machine, beside a remote, stays unresolved and says so', () => {
    const row = draw({ p: pr({ origin: origin({ session: SID, machine: null }) }), layout: { dashboards: view({ remotes: [remote] }) } });
    expect(row.querySelector('.prs-origin')).toHaveAttribute('title', `session ${SID}, machine not recorded`);
  });

  it('a missing dashboards view draws the plain-text id', () => {
    const row = draw({ p: pr({ origin: origin({ session: SID }) }), layout: { dashboards: null } });
    expect(row.querySelector('.prs-origin')).toHaveTextContent('session 7f3c2b1a');
    expect(within(row).queryByRole('link', { name: /session/ })).toBeNull();
  });

  it('sits after the age and before the run-warning pill', () => {
    const runCtx: PrLayoutProps['ctx'] = {
      ...EMPTY_CTX,
      projects: [{ name: 'x', path: '/p/x', repo: 'futin/x' }] as unknown as ProjectSummary[],
      runs: [{ runId: 'r1', project: '/p/x', status: 'running', base: 'main', queue: [{ id: '42', title: 't', stage: 'pending' } as RunQueueItem] } as OrchestratorRun]
    };
    const row = draw({ p: pr({ head: 'backlog/42', origin: origin() }), layout: { ctx: runCtx, dashboards: view() } });
    const meta = metaOf(row);
    const items = [...meta.children];
    const at = items.findIndex((el) => el.textContent?.includes('session ↗'));
    expect(items[at - 1]).toHaveTextContent('opened 3h ago');
    expect(items[at + 1]).toHaveTextContent('run in progress on this machine');
  });

  it('an orchestrate PR adds a disclosure of its item sessions', () => {
    const row = draw({
      p: pr({ origin: origin({ items: [{ id: '3', session: 'i3' }, { id: '5', session: 'i5' }] }) }),
      layout: { dashboards: view() }
    });
    const details = row.querySelector('details') as HTMLElement;
    expect(within(details).getByRole('link', { name: 'item 3 ↗', hidden: true })).toHaveAttribute('href', 'http://127.0.0.1:5174/?session=i3');
    expect(within(details).getByRole('link', { name: 'item 5 ↗', hidden: true })).toHaveAttribute('href', 'http://127.0.0.1:5174/?session=i5');
    expect(within(row).getByRole('link', { name: 'session ↗' })).toHaveAttribute('href', 'http://127.0.0.1:5174/?session=s1');
  });

  it('draws no disclosure for an unresolved origin, or one without items', () => {
    const items = [{ id: '3', session: 'i3' }];
    expect(draw({ p: pr({ origin: origin({ items }) }), layout: { dashboards: null } }).querySelector('details')).toBeNull();
    document.body.innerHTML = '';
    expect(draw({ p: pr({ origin: origin() }), layout: { dashboards: view() } }).querySelector('details')).toBeNull();
  });

  it('no origin leaves the meta line as it was', () => {
    const row = draw({ layout: { dashboards: view() } });
    expect([...row.querySelectorAll('.prs-meta-item')].map((el) => el.textContent)).toEqual(['Aana·', 'feature/5 → main·', 'opened 3h ago']);
  });
});
