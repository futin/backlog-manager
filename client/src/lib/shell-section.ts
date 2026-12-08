import type { JiraPage } from './jira-page';
import type { Section } from './sections';
import { FALLBACK_SECTION } from './source-page';
import { firstDrawn, settleSection, type DrawnSources } from './sources';

/**
 * shell-section.ts — the three rules that move the App shell's section on their own, without a click: the source sections' settle and hold-and-fall, the
 * Jira section's hold-and-fall, and the address rule that drops a held ticket key once the ticket page is no longer on screen. Until #739 each was its own
 * passive effect in `App.tsx`, each repeating the `intent` staleness check that fixed the settle race (`test/ui/section-settle-race.test.tsx`); the DECISION
 * now lives here, as one pure function, and `AppShell` keeps one effect that applies its answer. The legacy-landing write (`App.tsx`, #399) is not one of
 * them: it reads neither `intent` nor the section, and moves a preference rather than the screen.
 *
 * Rule order is the order the three effects ran in — settle, then Jira fall, then address — and only the first rule that fires is answered. That is not a
 * new priority: in the three-effect form, a move made by an earlier effect wrote `intent` before the later effects of the same commit ran, so each of them saw
 * itself behind and stood down, and the move's own re-render ran them again on the values it should see. The same holds here: the move re-renders, and the
 * next call sees the next rule.
 *
 * Why the `intent` check exists at all. An effect reads the values of the render that queued it, and that render can be behind: after a click, a passive
 * effect from an earlier commit can flush ahead of the click's render with a closure that still holds the old values (a default-lane commit hands its effects
 * to the scheduler, and a busy frame splits the two). The settle then saw `pending` the click had already cleared, and its `change('files')` overtook the
 * click's `change('runs')`. A call that finds itself behind answers `null`: the writes that made it stale queued a render, and that render calls this again.
 */

/** Where a provisional landing was headed: `page` is the legacy `board`/`archive` it named, `null` when it named nothing; the whole value `null` once settled. */
export type ShellPending = { page: 'board' | 'archive' | null } | null;

/** Everything the three rules read: the render's own values, plus `intent` — the section and `pending` as last WRITTEN (the ref's current value). */
export type ShellState = {
  drawn: DrawnSources | null;
  section: Section;
  pending: ShellPending;
  jiraConfigured: boolean | undefined;
  ticketKey: string;
  jiraPage: JiraPage;
  intent: { section: Section; pending: ShellPending };
};

/**
 * The one move the shell should make now, or `null`:
 *
 * - `change` — through the shell's `change`, which records the section key and clears `pending`;
 * - `provisional` — land on `FALLBACK_SECTION` as a provisional landing that named no page, NOT through `change`, so the guess is never written to the
 *   section key (#401); the settle corrects it once the projects answer exists;
 * - `drop-ticket` — clear the held Jira ticket key, through the store's setter.
 */
export type ShellMove = { kind: 'change'; to: Section } | { kind: 'provisional'; to: typeof FALLBACK_SECTION } | { kind: 'drop-ticket' };

/** Whether a section is one of the two source rows, the only sections whose row the projects answer decides. */
function isSourceSection(s: Section): s is 'files' | 'github' {
  return s === 'files' || s === 'github';
}

/**
 * The source sections' settle and hold-and-fall (source-sections spec, Fallback). Nothing moves while the projects answer is unknown (`drawn` null: not
 * answered yet, or every read so far failed) — a guess stays a guess, drawn as the loading shape, and a section the reader chose is held, its row drawn by
 * the rail's own hold. Once an answer exists:
 *
 * - a PROVISIONAL landing settles, once, through `change`, so the section key records where it landed. One that named a page (a legacy `board`/`archive`)
 *   goes to GitHub when this machine has a GitHub project and to the first drawn source otherwise (`settleSection`), opening the page the initializer
 *   already wrote into both stores; one that named nothing (no key, an unrecognised value, the Jira fall below while unknown) goes to the first drawn row,
 *   Files before GitHub (`firstDrawn`) — the rail's own order, since nobody chose GitHub. Neither has a project? Runs, the section that needs none.
 * - a source section whose row the answer no longer draws falls the same way, to the first drawn row: a GitHub repo disconnected on another machine, the
 *   last files project unregistered. Keyed on the state, like the Jira fall, so a focus reload that drops the row is the same case as a first answer that
 *   never had it.
 *
 * Behind when EITHER the section or `pending` differs from `intent`: a click clears `pending` without always changing the section.
 */
function settleMove({ drawn, section, pending, intent }: ShellState): ShellMove | null {
  if (drawn === null) return null;
  if (intent.section !== section || intent.pending !== pending) return null;
  if (pending !== null) return { kind: 'change', to: pending.page === null ? firstDrawn(drawn) : settleSection(section, drawn) };
  if (isSourceSection(section) && !drawn[section]) return { kind: 'change', to: firstDrawn(drawn) };
  return null;
}

/**
 * The Jira section's hold-and-fall (Jira phase 2, spec §6.1). `resolveLegacySection` takes a stored `jira` like any section — it runs in the shell's
 * initializer, long before `GET /api/jira` has answered — so whether Jira is really there is decided here, on the status, and only one answer decides it: an
 * answer that says `configured: false` while Jira is the section moves the shell to the first drawn source row (Runs when there is none), through `change`,
 * so the section key records it too — or, while the projects answer is unknown, to the provisional GitHub the settle corrects, which is a guess and is not
 * recorded: the key keeps `jira` until the settle writes a real section. Nothing else moves it. While the status is unknown (not answered yet, or every read
 * so far failed: `configured` undefined) the section is HELD, drawn in `JiraView`'s loading or unavailable shape, and the rail keeps its row — a network blip
 * at load must not throw away the section a reader left on a configured machine (Review Focus 5). A failure after a `configured: true` keeps that answer
 * (`useJira` keeps the last payload), so it holds as well.
 *
 * Keyed on the STATE (`configured === false` with `jira` current) rather than on a remembered previous value: it fires on the transition into
 * `configured: false`, which is the case the spec names, and also covers the one other way the pair could arise — a `change('jira')` landing while the status
 * already says unconfigured — where falling is equally right, since the rail draws no row there to stand on.
 *
 * A `landing: 'jira'` preference takes the same fall: it seeds the initializer exactly as a stored section does, and the preference itself is left as set —
 * the machine may get its credentials back.
 */
function jiraFallMove({ drawn, section, jiraConfigured, intent }: ShellState): ShellMove | null {
  if (jiraConfigured !== false || section !== 'jira' || intent.section !== section) return null;
  return drawn !== null ? { kind: 'change', to: firstDrawn(drawn) } : { kind: 'provisional', to: FALLBACK_SECTION };
}

/**
 * The address follows the screen (Jira ticket URL spec), by ONE derived rule rather than a clear on every route out: whenever a key is held and the screen is
 * not (section `jira`, page `ticket`), the key goes, through the store's setter — whose key → none transition is the `replaceState` to the address without
 * `section`/`ticket`. So every leave — the rail's tree and count pills, another section, the strip chips, `← <origin>`, `Forget <KEY>`, the Jira fall on
 * `configured: false`, the source settle, `JiraView`'s `noTicket` write-back — drops the pair without any of them knowing the address exists, and a route
 * added later cannot forget to. The rail's top-row `Jira` while on the page re-selects the section and keeps the page, so it is no leave and nothing here
 * fires.
 *
 * It skips a call whose `section` is behind `intent` (the settle's guard, for the same reason): a key and page written by store setters can commit in a
 * render ahead of the `setSection` from the same handler — a store update is a sync re-render, a state update outside a React event may not be — and that
 * render would show this rule the key without the section and clear a ticket that is on its way in.
 */
function addressMove({ section, ticketKey, jiraPage, intent }: ShellState): ShellMove | null {
  if (intent.section !== section) return null;
  return ticketKey !== '' && !(section === 'jira' && jiraPage === 'ticket') ? { kind: 'drop-ticket' } : null;
}

/** The first of the three rules that fires, in their order — settle, Jira fall, address — or `null` when none does. */
export function nextShellMove(s: ShellState): ShellMove | null {
  return settleMove(s) ?? jiraFallMove(s) ?? addressMove(s);
}
