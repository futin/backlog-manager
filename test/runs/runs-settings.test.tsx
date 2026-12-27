/**
 * @jest-environment jsdom
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import { RunsSettings } from '../../client/src/components/runs/RunsSettings';
import { SettingsProvider } from '../../client/src/hooks/useSettings';
import { SETTINGS_STORAGE_KEY } from '../../client/src/lib/settings';
import { settle } from '../helpers/settle';

/*
  The Orchestrator card's cases, moved from `settings-view.test.tsx` when the card moved to Runs › Settings (settings-by-product task 2) — moved, none dropped.
  Every other card on the page keeps its own suite and is exercised through the page in `runs-view.test.tsx`; this file pins the card's own behaviour.
*/
function groupTitles(): string[] {
  return [...document.querySelectorAll('.set-group .ui-sheet-title')].map((el) => el.textContent ?? '');
}

function rowNamesIn(title: string): string[] {
  const group = [...document.querySelectorAll('.set-group')].find((el) => el.querySelector('.ui-sheet-title')?.textContent === title);
  if (!group) throw new Error(`no settings card titled ${title}`);
  return [...group.querySelectorAll('.set-name')].map((el) => el.textContent ?? '');
}

describe('RunsSettings', () => {
  beforeEach(() => {
    localStorage.clear();
    // The watchdog, tick and plugin cards fetch on mount; an answered-with-nothing fetch leaves each in its own unavailable row, which these cases ignore.
    global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) } as Response)) as jest.Mock;
  });

  async function renderView() {
    render(
      <SettingsProvider>
        <RunsSettings onOpenWatchdog={() => undefined} />
      </SettingsProvider>
    );
    await settle();
  }

  describe('the Orchestrator group', () => {
    /*
      This case used to read `renders above the watchdog group`, and task-42
      had to restate it rather than keep it: `Orchestrator` is Local and
      `Orchestrator watchdog` is Shared, so "renders above" is no longer a
      question either page can be asked. The adjacency it protected — the same
      subject read at two scopes, met in that order — is gone BY DESIGN, since
      the scopes are now the pages themselves, and a test asserting a layout
      the design deliberately dropped is worse than no test at all.

      What survives is the half that is still true and still worth pinning:
      the card exists on Runs › Settings and holds its own three rows rather than having
      shed them into the Dispatch card beside it.
    */
    it('holds its own three rows on Runs › Settings', async () => {
      await renderView();

      expect(groupTitles()).toContain('Orchestrator');
      expect(rowNamesIn('Orchestrator')).toEqual(['Default merge mode', 'Default question mode', 'Fix loops per item']);
    });

    // Starts on `park` — what every run did before the mode existed — and
    // offers both real members with no blank "CLI default" third state, for
    // the same reason the merge-mode row above has none: the union is closed
    // and absent already means one of the two server-side.
    it('offers a default question mode, starting on park, and persists a pick', async () => {
      await renderView();
      const select = (await screen.findByLabelText('Default question mode')) as HTMLSelectElement;
      expect(select.value).toBe('park');
      expect([...select.options].map((o) => o.value)).toEqual(['decide', 'park']);

      await userEvent.selectOptions(select, 'decide');
      const stored = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) ?? '{}');
      expect(stored.orchestrateDefaultQuestionMode).toBe('decide');
    });

    it('steps the fix loops an item gets up from 2, and stores the pick', async () => {
      await renderView();
      expect(screen.getByLabelText('Fix loops per item')).toHaveTextContent(/^2$/);

      await userEvent.click(screen.getByRole('button', { name: 'Increase Fix loops per item' }));
      expect(screen.getByLabelText('Fix loops per item')).toHaveTextContent(/^3$/);
      expect(JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) ?? '{}').orchestrateDefaultFixLoops).toBe(3);
    });

    it.each([
      [6, 'Increase', 'Decrease'],
      [1, 'Decrease', 'Increase']
    ])('stops the fix-loop stepper at %i', async (stored, stopped, open) => {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ orchestrateDefaultFixLoops: stored }));
      await renderView();
      expect(screen.getByRole('button', { name: `${stopped} Fix loops per item` })).toBeDisabled();
      expect(screen.getByRole('button', { name: `${open} Fix loops per item` })).toBeEnabled();
    });

    const pressedMode = (): string[] =>
      within(screen.getByRole('group', { name: 'Default merge mode' }))
        .getAllByRole('button')
        .filter((b) => b.getAttribute('aria-pressed') === 'true')
        .map((b) => b.getAttribute('aria-label') ?? '');

    it('offers the three modes as icon cards, each with its one line, starting on Merge into base', async () => {
      await renderView();
      const group = screen.getByRole('group', { name: 'Default merge mode' });
      expect(within(group).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Merge into base', 'Leave branches', 'Open a PR']);
      expect(group).toHaveTextContent("each item lands on the run's base");
      expect(group).toHaveTextContent('stop at a reviewed branch per item');
      expect(group).toHaveTextContent('one PR per run, tracker projects');
      expect(pressedMode()).toEqual(['Merge into base']);
    });

    it('keeps a stored pr default and falls back to merge for a value outside the vocabulary', async () => {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ orchestrateDefaultMergeMode: 'pr' }));
      await renderView();
      expect(pressedMode()).toEqual(['Open a PR']);
      cleanup();

      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ orchestrateDefaultMergeMode: 'pull' }));
      await renderView();
      expect(pressedMode()).toEqual(['Merge into base']);
    });

    // bug-36, kept through the card redraw: the long text behind `ⓘ more` names no base — this row picks a default BEFORE any run exists — and the stale
    // "every run does today" claim stays gone. Since #936 it quotes the cards' own titles (`MERGE_MODE_TITLES`), so the text explains the words on screen.
    it('words its merge-mode text with the three card titles, without a base and without the stale claim', async () => {
      await renderView();
      const row = screen.getByText('Default merge mode', { selector: '.set-name' }).closest('.set-row') as HTMLElement;
      await userEvent.click(within(row).getByRole('button', { name: 'ⓘ more' }));
      const text = row.textContent ?? '';
      const cards = within(row).getAllByRole('button', { name: /^(Merge into base|Leave branches|Open a PR)/ });
      expect(cards).toHaveLength(3);
      for (const title of ['Merge into base', 'Leave branches', 'Open a PR']) expect(text).toContain(`“${title}”`);
      expect(text).not.toContain('the base branch');
      expect(text).not.toContain('every run does today');
    });

    it('persists a merge-mode pick from its card', async () => {
      await renderView();
      await userEvent.click(screen.getByRole('button', { name: 'Open a PR' }));
      expect(JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) ?? '{}').orchestrateDefaultMergeMode).toBe('pr');
      expect(pressedMode()).toEqual(['Open a PR']);
      await userEvent.click(screen.getByRole('button', { name: 'Leave branches' }));
      expect(JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) ?? '{}').orchestrateDefaultMergeMode).toBe('branch');
    });
  });
});
