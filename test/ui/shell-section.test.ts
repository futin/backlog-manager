import { nextShellMove, type ShellState } from '../../client/src/lib/shell-section';
import { FALLBACK_SECTION } from '../../client/src/lib/source-page';

/**
 * #739: the three rules that move the App shell's section without a click, decided by one pure function. No React here — the mounted behaviour (the settle
 * race, deep links, the boundary) stays covered by `section-settle-race.test.tsx`, `deep-link-app.test.tsx` and `section-boundary.test.tsx`; this suite pins
 * each rule's decision, its `intent` guard, and the order they are asked in.
 */

const BOTH = { files: true, github: true };
const FILES_ONLY = { files: true, github: false };

/** A settled shell on Runs with nothing held and Jira configured: no rule fires. Each case overrides what its rule reads; `intent` follows by default. */
function state(over: Partial<ShellState> = {}): ShellState {
  const base: Omit<ShellState, 'intent'> = {
    drawn: BOTH,
    section: 'runs',
    pending: null,
    jiraConfigured: true,
    ticketKey: '',
    jiraPage: 'board',
    ...over
  };
  return { ...base, intent: over.intent ?? { section: base.section, pending: base.pending } };
}

describe('nextShellMove — the settle', () => {
  it('settles a provisional landing that named no page on the first drawn row once the projects answer is known', () => {
    expect(nextShellMove(state({ section: FALLBACK_SECTION, pending: { page: null }, drawn: FILES_ONLY }))).toEqual({ kind: 'change', to: 'files' });
  });

  it('settles a legacy page landing through settleSection: GitHub when drawn, else the first drawn source', () => {
    expect(nextShellMove(state({ section: 'github', pending: { page: 'board' }, drawn: BOTH }))).toEqual({ kind: 'change', to: 'github' });
    expect(nextShellMove(state({ section: 'github', pending: { page: 'archive' }, drawn: FILES_ONLY }))).toEqual({ kind: 'change', to: 'files' });
  });

  it('falls off a source section whose row the answer no longer draws', () => {
    expect(nextShellMove(state({ section: 'github', drawn: FILES_ONLY }))).toEqual({ kind: 'change', to: 'files' });
    expect(nextShellMove(state({ section: 'files', drawn: { files: false, github: false } }))).toEqual({ kind: 'change', to: 'runs' });
  });

  it('keeps a source section whose row is drawn', () => {
    expect(nextShellMove(state({ section: 'github', drawn: BOTH }))).toBeNull();
  });

  it('stands down while behind intent — on the section, or on pending alone (a click clears pending without always moving)', () => {
    const pending = { page: null };
    expect(nextShellMove(state({ section: 'github', pending, drawn: BOTH, intent: { section: 'runs', pending: null } }))).toBeNull();
    expect(nextShellMove(state({ section: 'github', pending, drawn: BOTH, intent: { section: 'github', pending: null } }))).toBeNull();
    expect(nextShellMove(state({ section: 'github', drawn: FILES_ONLY, intent: { section: 'runs', pending: null } }))).toBeNull();
  });

  it('holds everything while the projects answer is unknown', () => {
    expect(nextShellMove(state({ section: 'github', pending: { page: null }, drawn: null }))).toBeNull();
    expect(nextShellMove(state({ drawn: null }))).toBeNull();
  });
});

describe('nextShellMove — the Jira fall', () => {
  it('falls to the first drawn row on configured: false with drawn known', () => {
    expect(nextShellMove(state({ section: 'jira', jiraConfigured: false, drawn: FILES_ONLY }))).toEqual({ kind: 'change', to: 'files' });
  });

  it('lands provisionally on the fallback, unrecorded, while the projects answer is unknown', () => {
    expect(nextShellMove(state({ section: 'jira', jiraConfigured: false, drawn: null }))).toEqual({ kind: 'provisional', to: FALLBACK_SECTION });
  });

  it('holds while the status is unknown or configured', () => {
    expect(nextShellMove(state({ section: 'jira', jiraConfigured: undefined }))).toBeNull();
    expect(nextShellMove(state({ section: 'jira', jiraConfigured: true }))).toBeNull();
  });

  it('stands down while the section is behind intent', () => {
    expect(nextShellMove(state({ section: 'jira', jiraConfigured: false, drawn: BOTH, intent: { section: 'runs', pending: null } }))).toBeNull();
    expect(nextShellMove(state({ section: 'jira', jiraConfigured: false, drawn: null, intent: { section: 'runs', pending: null } }))).toBeNull();
  });
});

describe('nextShellMove — the address rule', () => {
  it('drops a ticket key held off the ticket page', () => {
    expect(nextShellMove(state({ section: 'runs', ticketKey: 'PAY-1' }))).toEqual({ kind: 'drop-ticket' });
    expect(nextShellMove(state({ section: 'jira', jiraPage: 'board', ticketKey: 'PAY-1' }))).toEqual({ kind: 'drop-ticket' });
  });

  it('keeps the key while the ticket page is on screen, and does nothing with no key held', () => {
    expect(nextShellMove(state({ section: 'jira', jiraPage: 'ticket', ticketKey: 'PAY-1' }))).toBeNull();
    expect(nextShellMove(state({ section: 'runs', ticketKey: '' }))).toBeNull();
  });

  it('stands down while the section is behind intent — a ticket on its way in is not cleared', () => {
    expect(nextShellMove(state({ section: 'runs', jiraPage: 'ticket', ticketKey: 'PAY-1', intent: { section: 'jira', pending: null } }))).toBeNull();
  });

  it('is still asked while the projects answer is unknown', () => {
    expect(nextShellMove(state({ section: 'runs', ticketKey: 'PAY-1', drawn: null }))).toEqual({ kind: 'drop-ticket' });
  });
});

describe('nextShellMove — order', () => {
  it('answers the settle before the address rule when both would fire', () => {
    expect(nextShellMove(state({ section: 'github', drawn: FILES_ONLY, ticketKey: 'PAY-1' }))).toEqual({ kind: 'change', to: 'files' });
  });

  it('answers the Jira fall before the address rule when both would fire', () => {
    expect(nextShellMove(state({ section: 'jira', jiraPage: 'board', jiraConfigured: false, ticketKey: 'PAY-1', drawn: BOTH }))).toEqual({
      kind: 'change',
      to: 'files'
    });
  });
});
