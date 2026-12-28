import { act, fireEvent, within } from '@testing-library/react';

/*
  Where the PR key strip's controls are (the next-move split, spec 2026-12-02-prs-track-redesign-design.md §4.2). The strip is the main half, named
  `<label> #n` for whichever of `nextMove`'s labels the PR is at (`Merge`, `Auto-merge`, `Auto-merge on`, `Update`, `Resolve`, `Blocked`, or a busy
  `Merging…` / `Resolving…` / `Updating…`), the chevron (`Merge options for #n`), the `Open #n on GitHub` link, and the `Merge menu` the chevron opens,
  whose rows hold one row per allowed merge method (or one `Merge` row with one method or none; each named `… anyway` on a red PR GitHub would still merge),
  Enable/Disable auto-merge and Update branch, plus Resolve conflicts while the agents gate is not `hidden`. Every PR suite reaches a control through these
  four, so a rename of one is a one-file change.

  `menuRow` opens the menu itself (synchronously, with a bare click, no pointer events) when it is not already open, so a suite can read a row the way it used
  to read a key. A row click closes the menu, so a row looked up after one reopens it.
*/

export const mainOf = (strip: HTMLElement): HTMLElement => within(strip).getByRole('button', { name: /^(Merge|Auto-merge|Auto-merge on|Update|Resolve|Blocked|Merging…|Resolving…|Updating…) #\d+$/ });
export const moreOf = (strip: HTMLElement): HTMLElement => within(strip).getByRole('button', { name: /^Merge options for #\d+$/ });
export const openOf = (strip: HTMLElement): HTMLElement => within(strip).getByRole('link', { name: /^Open #\d+ on GitHub$/ });

export type MenuRowName =
  | 'Merge'
  | 'Squash and merge'
  | 'Create a merge commit'
  | 'Rebase and merge'
  | 'Merge anyway'
  | 'Squash and merge anyway'
  | 'Create a merge commit anyway'
  | 'Rebase and merge anyway'
  | 'Enable auto-merge'
  | 'Disable auto-merge'
  | 'Update branch'
  | 'Resolve conflicts';

export function menuRow(strip: HTMLElement, name: MenuRowName): HTMLElement {
  if (within(strip).queryByRole('dialog', { name: 'Merge menu' }) === null) {
    act(() => {
      fireEvent.click(moreOf(strip));
    });
  }
  return within(within(strip).getByRole('dialog', { name: 'Merge menu' })).getByRole('button', { name });
}
