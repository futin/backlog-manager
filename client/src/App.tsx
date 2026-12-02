import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useWhatsNew } from 'ui-kit';

import { SectionBoundary } from './components/SectionBoundary';
import { ReleasesDrawer } from './components/ReleasesDrawer';
import { SideRail } from './components/SideRail';
import { JiraChip } from './components/JiraChip';
import { TrackerChip } from './components/TrackerChip';
import type { Section } from './lib/sections';
import { FALLBACK_SECTION, resolveLegacySection, type GithubPage } from './lib/source-page';
import { firstDrawn, settleSection } from './lib/sources';
import { SETTINGS_STORAGE_KEY } from './lib/settings';
import { readDeepLink, withoutDeepLink } from './lib/deep-link';
import type { JiraPage } from './lib/jira-page';
import { originFromState, ticketAddress } from './lib/ticket-url';
import { GitlabProvider } from './hooks/GitlabContext';
import { JiraProvider, useJiraContext } from './hooks/JiraContext';
import { JiraMentionsProvider } from './hooks/JiraMentionsContext';
import { JiraSessionsProvider } from './hooks/JiraSessionsContext';
import { setJiraPage, useJiraPage } from './hooks/useJiraPage';
import { forgetLegacyTicketKey, getJiraTicket, setJiraTicketKey, syncJiraTicket, useJiraTicketKey } from './hooks/useJiraTicketKey';
import { SettingsProvider, useSettings } from './hooks/useSettings';
import { ProjectsProvider, useProjectsContext } from './hooks/ProjectsContext';
import { OrchestratorRunsProvider, useOrchestratorRunsContext } from './hooks/OrchestratorRunsContext';
import { setFilesPage, setGithubPage, useFilesPage, useGithubPage } from './hooks/useSourcePage';
import { PullRequestsProvider, usePullRequestsContext } from './hooks/PullRequestsContext';
import { TrackersProvider, useTrackersContext } from './hooks/TrackersContext';
import { TimeZoneProvider } from './hooks/TimeZoneContext';
import { useNarrow } from './hooks/useNarrow';
import { setRunsMode } from './hooks/useRunsMode';

// Lazy: each section's chunk loads only when it is opened.
const BoardView = lazy(() => import('./components/board/BoardView'));
const RunsView = lazy(() => import('./components/runs/RunsView'));
const ArchiveView = lazy(() => import('./components/archive/ArchiveView'));
const JiraView = lazy(() => import('./components/jira/JiraView'));
const SettingsView = lazy(() => import('./components/settings/SettingsView'));
const GithubSettingsView = lazy(() => import('./components/github/GithubSettingsView'));
const PullRequestsView = lazy(() => import('./components/github/PullRequestsView'));

/** The stored section's key. Read raw once, in the shell's initializer (`readRaw`), and written only by `writeSection`. */
const SECTION_KEY = 'backlog-manager.section';

/**
 * The What's new drawer's last-seen key in `localStorage` — this board's since the chip shipped, and handed to ui-kit's `useWhatsNew` rather than replaced by
 * a shared one, so the move to ui-kit reset no viewer's unseen dot (spec D17).
 */
export const RELEASES_LAST_SEEN_KEY = 'backlog-manager.releases-last-seen';

/**
 * A stored value exactly as some build wrote it, or `undefined` when the key is absent or unreadable. The initializer needs the difference a fallback would
 * hide: an absent key is a PROVISIONAL landing (nothing was chosen) where a stored `github` is not.
 * The same is true of the `landing` pin, which `clampSettings` has already mapped from a legacy `board`/`archive` to `github` by the time `useSettings`
 * hands it over — so a real `github` pin and a legacy one are told apart only here, on the raw blob.
 */
function readRaw(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records a section the reader picked or a landing settled on. A plain write, called only at those moments, rather than `usePersistedState`, whose mount effect
 * writes its fallback when the key is absent: that stored a guessed `github` as if it were a pick, and the next load held it instead of settling it (#401).
 */
function writeSection(s: Section): void {
  try {
    localStorage.setItem(SECTION_KEY, JSON.stringify(s));
  } catch {
    /* ignore: private mode / quota */
  }
}

/** Whether a section is one of the two source rows, the only sections whose row the projects answer decides. */
function isSourceSection(s: Section): s is 'files' | 'github' {
  return s === 'files' || s === 'github';
}

export function App() {
  return (
    <SettingsProvider>
      {/* The shell's one `useTrackers` (the tracker strip spec, §4): the strip chip, Settings' Sources card and GitHub › Settings read one answer on
          one clock. */}
      <TrackersProvider>
        {/* The board's one shared time zone (#241), beside the trackers' for the same reason: every clock, day group and week window reads one answer. */}
        <TimeZoneProvider>
          {/* The shell's one `useJira` (Jira phase 2, spec §6.1), beside the trackers' for the same reason: the rail's Jira row, the shell's hold-and-fall
              below, the chip and both Jira pages read one answer on one clock. Above `AppShell`, because the fall is decided there. */}
          <JiraProvider>
            {/* The shell's one projects answer (source-sections spec): the rail's Files and GitHub rows are drawn from it, and the shell settles a section
                whose row has vanished. Inside `JiraProvider` only so the three shell-level answers nest in one place; it reads neither. */}
            <ProjectsProvider>
              {/* The shell's one runs poll (spec §4.9a): the rail's cursor and every view that reads the run payload share this answer and this clock. */}
              <OrchestratorRunsProvider>
                {/* The shell's one `GET /api/prs` read (spec §4.9a), beside the runs poll: the rail's GitHub count is drawn on every page, so the read no
                    longer belongs to the pages that draw PRs. Inside `TrackersProvider` because it is enabled by a registered GitHub project. */}
                <PullRequestsProvider>
                  {/* The shell's one `GET /api/gitlab` read: no enable gate (the Sources row must say "not configured"), so it sits beside the PR read
                      inside `JiraProvider`'s subtree, where the Jira ticket pages that draw MRs live. */}
                  <GitlabProvider>
                    <AppShell />
                  </GitlabProvider>
                </PullRequestsProvider>
              </OrchestratorRunsProvider>
            </ProjectsProvider>
          </JiraProvider>
        </TimeZoneProvider>
      </TrackersProvider>
    </SettingsProvider>
  );
}

/**
 * Inside the provider — `useSettings` cannot be called in `App` itself, and the
 * landing preference has to be readable before the first section paints.
 */
function AppShell() {
  const { settings, update, legacyLanding } = useSettings();
  const { working, liveCount } = useOrchestratorRunsContext();
  const prs = usePullRequestsContext();
  const trackers = useTrackersContext();
  // The rail footer's reading follows the shell's existing tracker read — no poller of its own: an error is `down`, an answer `ok`, and until either, nothing.
  const api = trackers.error ? 'down' : trackers.data ? 'ok' : null;
  /*
    The section is remembered across loads (`writeSection`): reopening on the section you left is what you want from a board you come back to.

    A `landing` other than 'last' pins the opening section. Resolved once, in the
    initializer, so there is no flash of the previously-open section — and only
    the *initial* value, never the stored one: the key keeps recording every
    change underneath, so switching the setting back to 'last' finds a real last
    section rather than whatever was current when the override was turned on.

    `resolveLegacySection` (`lib/source-page.ts`) wraps both arms rather than just
    the stored one, and reads each RAW (`readRaw`): a legacy `board`/`archive`, an
    unrecognised value and an absent key all land on the constant fallback,
    GitHub, as a PROVISIONAL section the projects answer settles below, while a
    real section — stored, or pinned — is held like any other. A pin falls back
    to its clamped value when the raw blob cannot be read: that is still a real
    section, just never a provisional one.
  */
  /*
    A deep link (`lib/deep-link.ts`, Lookout's Orchestrator tile) beats both, and is read once, here, for the same no-flash reason. Its Runs page is written
    inside the initializer rather than in an effect, because the lazy `RunsView` reads the stored page as it mounts and an effect could land after that. It
    is the same `setRunsMode` the rail's tree calls, so StrictMode's second run of the initializer writes the same value again.

    The Jira ticket pair (`?section=jira&ticket=<KEY>`, Jira ticket URL spec) is applied here for the same reason: the lazy `JiraView` reads the page and the
    key store as it mounts, so both must already say `ticket` and the key — a pasted link opens the ticket even with `board` stored. The key is SYNCED, not
    set: the address already says it, and the setter's `pushState` would add a second entry for the one the reader is on. The origin comes from the entry's
    own `history.state`, so a reload of a ticket opened from Sessions still goes back to Sessions; a pasted link has none and reads `board`.
    `forgetLegacyTicketKey` drops the key an older build persisted, once per load — the address is the key's only home now, and a stale copy left in storage
    would be a second answer nothing reads. Every write here is idempotent, so StrictMode's second run is harmless.
  */
  const [link] = useState(() => {
    const read = readDeepLink(window.location.search);
    if (read.runsMode !== null) setRunsMode(read.runsMode);
    // The GitHub page (`&github=prs`, Lookout's Open PRs tile) is written here for the Runs page's reason: the source page reads the store as it mounts.
    if (read.githubPage !== null) setGithubPage(read.githubPage);
    forgetLegacyTicketKey();
    if (read.ticket !== null) {
      syncJiraTicket(read.ticket, originFromState(window.history.state));
      setJiraPage('ticket');
    }
    return read;
  });
  /*
    Read AFTER the initializer above, so the first read sees the page a ticket link wrote. Read before it, the first render would hold the stored page
    (`board`, say) beside the link's key, and the derived rule below would take that pair for a leave and clear the key the link just opened.
  */
  const [jiraPage] = useJiraPage();
  const ticketKey = useJiraTicketKey();
  /*
    `pending` is the provisional landing, or `null` once there is none: the page a legacy `board`/`archive` meant, or `null` inside for a landing that
    named no page. It is written into BOTH page stores here, before either source page mounts, so whichever source the section settles on opens on it —
    StrictMode's second run of the initializer writes the same values again. Held in state rather than derived, because what clears it is an event (the
    first projects answer, or the reader picking a section), not a value.

    A legacy `board`/`archive` PIN is settled in Settings as well, but not through `pending`: the section is a guess about this load's screen, which a deep
    link or a click legitimately ends, while the pin is a stored preference nothing on screen settles. It has its own lifetime — `legacyLanding`, from the
    provider — and its own effect below (#399).
  */
  const [initial] = useState(() => {
    if (link.section !== null) return { section: link.section, pending: null };
    const raw =
      settings.landing === 'last' ? readRaw(SECTION_KEY) : ((readRaw(SETTINGS_STORAGE_KEY) as { landing?: unknown } | undefined)?.landing ?? settings.landing);
    const r = resolveLegacySection(raw);
    if (r.page !== null) {
      setFilesPage(r.page);
      setGithubPage(r.page);
    }
    return { section: r.section, pending: r.provisional ? { page: r.page } : null };
  });
  const [section, setSection] = useState<Section>(initial.section);
  const [pending, setPending] = useState<{ page: 'board' | 'archive' | null } | null>(initial.pending);
  /*
    The section and `pending` as last WRITTEN, ahead of the render that will show them — written in the same breath as each `setSection`/`setPending`, read
    by the two effects below to tell whether their closure is behind. It is: a click can land between a commit and that commit's passive effects (a
    default-lane commit hands its effects to the scheduler, and a busy frame splits the two), and React flushes those effects ahead of the click's render,
    with the closure that still holds the old values. The settle then saw `pending` the click had already cleared, and its `change('files')` overtook the
    click's `change('runs')` (test/ui/section-settle-race.test.tsx). An effect that finds itself behind does nothing: the writes that made it stale queued a
    render, and that render runs it again with the values it should have seen.
  */
  const intent = useRef({ section: initial.section, pending: initial.pending });
  const [filesPage] = useFilesPage();
  const [githubPage] = useGithubPage();
  /*
    A deep link's Settings page (`&settings=shared`) goes through `update({ settingsScope })`, the setter the rail's scope switch calls — never an in-page control.
    It cannot sit in the initializer above as the Runs page does: `update` is a state setter on the provider, and calling one while this component renders is a
    React error. A layout effect is the nearest point that is still before first paint, and the Settings view is lazy, so it mounts after this has landed.
    Mount only, like the effect below: `link` never changes.
  */
  useLayoutEffect(() => {
    if (link.settingsScope !== null) update({ settingsScope: link.settingsScope });
  }, []);
  /*
    Recorded as a click on the rail would record it, and taken out of the address bar so a reload inside the app reopens where the reader has gone since.
    Mount only: `link` never changes.

    Two exceptions to "taken out". A valid ticket pair STAYS — the ticket page is on screen, and the address is that page's (a reload or a copied link must
    reopen it) — rewritten through `ticketAddress` so any other deep-link parameter beside it goes and the pair reads in one canonical order; the entry's
    state is kept, since it carries the origin. And a `ticket=` that is not half of a valid pair (no `section=jira`, or not key-shaped) is stripped even when
    no valid section is present, so the address never names a ticket that is not on screen. Every other address with no valid section is left alone, as
    before — `?section=nope` and a lone `?runs=` are not this app's to rewrite, which is why the guard is not "any deep-link parameter present".
  */
  useEffect(() => {
    const { pathname, search, hash } = window.location;
    if (link.section === null && !new URLSearchParams(search).has('ticket')) return;
    if (link.section !== null) writeSection(link.section);
    const next = link.ticket !== null ? ticketAddress(pathname, search, hash, link.ticket) : withoutDeepLink(pathname, search, hash);
    window.history.replaceState(window.history.state, '', next);
  }, []);

  // The view on screen — the section, and for a source section its page. GitHub › Board and GitHub › Archive are one section, and a pick in the GitHub
  // tree swaps the view without a section change, so the boundary below keys on this rather than on the section alone.
  const view = section === 'files' ? `files:${filesPage}` : section === 'github' ? `github:${githubPage}` : section;

  // A section the reader (or a link, or the shell's own fall) moved to is never provisional: clearing `pending` here is what keeps a click made before the
  // first projects answer from being yanked back to wherever the settle below would have put the guess.
  const change = (s: Section): void => {
    intent.current = { section: s, pending: null };
    setSection(s);
    writeSection(s);
    setPending(null);
  };

  /*
    The source sections' settle and hold-and-fall (source-sections spec, Fallback). Nothing moves while the projects answer is unknown (`drawn` null: not
    answered yet, or every read so far failed) — a guess stays a guess, drawn as the loading shape below, and a section the reader chose is held, its row
    drawn by the rail's own hold. Once an answer exists:

    - a PROVISIONAL landing settles, once, through `change`, so the section key records where it landed. One that named a page (a legacy `board`/`archive`)
      goes to GitHub when this machine has a GitHub project and to the first drawn source otherwise (`settleSection`), opening the page the initializer
      already wrote into both stores; one that named nothing (no key, an unrecognised value, the Jira fall below while unknown) goes to the first drawn
      row, Files before GitHub (`firstDrawn`) — the rail's own order, since nobody chose GitHub. Neither has a project? Runs, the section that needs none.
    - a source section whose row the answer no longer draws falls the same way, to the first drawn row: a GitHub repo disconnected on another machine, the
      last files project unregistered. Keyed on the state, like the Jira fall, so a focus reload that drops the row is the same case as a first answer that
      never had it.

    `change` is left out of the dependencies for the Jira fall's reason: a fresh closure every render, reading no value of its own.
  */
  const drawn = useProjectsContext().drawn;
  useEffect(() => {
    if (drawn === null) return;
    if (intent.current.section !== section || intent.current.pending !== pending) return;
    if (pending !== null) {
      const settled = pending.page === null ? firstDrawn(drawn) : settleSection(section, drawn);
      change(settled);
      return;
    }
    if (isSourceSection(section) && !drawn[section]) change(firstDrawn(drawn));
  }, [drawn, section, pending]);

  /*
    A legacy `board`/`archive` pin is rewritten to where it settles: GitHub when this machine has a GitHub project, else the first drawn source. Written
    down, rather than left to the clamp's read-time `github`, so `Opens on` never reads GitHub on a machine that has none and a files-only machine never
    draws a held GitHub row and board on a later load — the flicker the spec's Fallback forbids. It reads neither the section, `pending` nor the deep link,
    so a deep-linked load, a click before the first answer and a failed read followed by a click all reach it (#399); the provider keeps any other
    `update()` from writing `github` meanwhile. Runs once: the write ends `legacyLanding`. With the projects answer unknown it waits, like the settle above.
  */
  useEffect(() => {
    if (drawn !== null && legacyLanding !== null) update({ landing: settleSection('github', drawn) });
  }, [drawn, legacyLanding]);

  /*
    The Jira section's hold-and-fall (Jira phase 2, spec §6.1). `resolveLegacySection` takes a stored `jira` like any section — it runs in the initializer
    above, long before `GET /api/jira` has answered — so whether Jira is really there is decided here, on the status, and only one answer decides it: an answer
    that says `configured: false` while Jira is the section moves the shell to the first drawn source row (Runs when there is none), through `change`, so the
    section key records it too — or, while the projects answer is unknown, to the provisional GitHub the effect above settles, which is a guess and is not
    recorded: the key keeps `jira` until the settle writes a real section. Nothing else moves it. While the
    status is unknown (not answered yet, or every read so far failed: `data` null) the section is HELD, drawn in `JiraView`'s loading or unavailable shape, and
    the rail keeps its row — a network blip at load must not throw away the section a reader left on a configured machine (Review Focus 5). A failure after a
    `configured: true` keeps that answer (`useJira` keeps the last payload), so it holds as well.

    Keyed on the STATE (`configured === false` with `jira` current) rather than on a remembered previous value: it fires on the transition into
    `configured: false`, which is the case the spec names, and also covers the one other way the pair could arise — a `change('jira')` landing while the
    status already says unconfigured — where falling is equally right, since the rail draws no row there to stand on. `change` is left out of the
    dependencies: it is a fresh closure every render, reading no value of its own.

    A `landing: 'jira'` preference takes the same fall: it seeds the initializer exactly as a stored section does, and the preference itself is left as
    set — the machine may get its credentials back.
  */
  const jiraConfigured = useJiraContext().data?.configured;
  useEffect(() => {
    if (jiraConfigured !== false || section !== 'jira' || intent.current.section !== section) return;
    if (drawn !== null) {
      change(firstDrawn(drawn));
      return;
    }
    // No projects answer yet: land on the provisional fallback, exactly as an absent stored section would, and let the settle above correct it. Not through
    // `change`, which would write the guess to the section key (#401).
    const fallback = { page: null };
    intent.current = { section: FALLBACK_SECTION, pending: fallback };
    setSection(FALLBACK_SECTION);
    setPending(fallback);
  }, [jiraConfigured, section]);

  /*
    What the Jira section's two in-page links open (`Open board` on Setup, the empty board's chip to Setup): the same PAIR the rail's Jira tree calls, in
    the same order — the page store first, then this shell's `change` — exactly as `onOpenWatchdog` below is the Runs tree's pair. Handed down rather than
    rebuilt inside the pages, so a link and a tree entry mean the same thing by construction and the section key is recorded in one place.
  */
  const onOpenJiraPage = (p: JiraPage): void => {
    setJiraPage(p);
    change('jira');
  };

  /*
    The address follows the screen (Jira ticket URL spec), by ONE derived rule rather than a clear on every route out: whenever a key is held and the screen
    is not (section `jira`, page `ticket`), the key goes, through the store's setter — whose key → none transition is the `replaceState` to the address
    without `section`/`ticket`. So every leave — the rail's tree and count pills, another section, the strip chips, `← <origin>`, `Forget <KEY>`, the Jira
    fall on `configured: false`, the source settle, `JiraView`'s `noTicket` write-back — drops the pair without any of them knowing the address exists, and a
    route added later cannot forget to. The rail's top-row `Jira` while on the page re-selects the section and keeps the page, so it is no leave and nothing
    here fires.

    It skips a render whose `section` is behind `intent` (the settle's guard above, for the same reason): a key and page written by store setters can commit
    in a render ahead of the `setSection` from the same handler — a store update is a sync re-render, a state update outside a React event may not be — and
    that render would show this rule the key without the section and clear a ticket that is on its way in. The section change queued a render, and that one
    runs this again with the values it should see.
  */
  useEffect(() => {
    if (intent.current.section !== section) return;
    if (ticketKey !== '' && !(section === 'jira' && jiraPage === 'ticket')) setJiraTicketKey('');
  }, [section, jiraPage, ticketKey]);

  /*
    Browser Back and Forward (Jira ticket URL spec, "Back and Forward keep the origin"): ONE `popstate` listener, bound on mount. It writes no history — the
    browser has already moved to the entry — so it uses `syncJiraTicket`, never the setter.

    - An entry with the ticket pair opens the ticket page with the origin that entry's state carries (`board` when it has none), through `onOpenJiraPage`
      — the same pair every other way in uses, so the section key is still recorded in one place.
    - An entry without it, while a ticket is held, takes the reader to the page the ticket was opened from, and sets that page in the SAME handler that
      clears the key. Cleared alone, `JiraView` would draw `ticket` with no key for a render, its `noTicket` effect would write `board`, and a reader who
      came from Sessions would land on the Board. With no ticket held it does nothing: an in-app leave already rewrote the ticket's entry to the bare
      address, so this Back press is the accepted one that changes nothing visible.

    Bound once, so it reaches `onOpenJiraPage` — whose `change` closes over this render — through a ref that every render refreshes.
  */
  const openJiraPageRef = useRef(onOpenJiraPage);
  openJiraPageRef.current = onOpenJiraPage;
  useEffect(() => {
    const onPop = (event: PopStateEvent): void => {
      const { ticket } = readDeepLink(window.location.search);
      if (ticket !== null) {
        syncJiraTicket(ticket, originFromState(event.state));
        openJiraPageRef.current('ticket');
        return;
      }
      const held = getJiraTicket();
      if (held.key === '') return;
      syncJiraTicket('', 'board');
      setJiraPage(held.origin);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  /* The Files section's pair, for the Sources card's `Open`: the Files board, page store first like its two siblings. */
  const onOpenFilesPage = (): void => {
    setFilesPage('board');
    change('files');
  };

  /*
    The GitHub section's pair, the same shape for the same reason: the Sources card's `GitHub › Settings` link (Settings › Shared) is this, never a
    `change('github')` of its own — a section set without its page would open whichever GitHub page was last stored, not the one the link names.
  */
  const onOpenGithubPage = (p: GithubPage): void => {
    setGithubPage(p);
    change('github');
  };

  /*
    The tracker chip has ONE home at a time, chosen here from the same `useNarrow` reading the rail uses (§8.0; the tracker strip spec, §1.2): the
    shell strip at desktop width, the rail's phone bar below 700 px, where the strip is not drawn. Never both, hidden by CSS — two mounted chips would
    be two one-second clocks and two popovers able to join the Escape stack. A change of home remounts it, which is what closes an open popover
    rather than leaving it anchored to a chip that moved.
  */
  const narrow = useNarrow();

  /*
    The version chip and the What's new drawer (DESIGN.md §8.10, docs/subsystems/releases.md). The shell owns all of it — the read, the unseen dot over
    `localStorage`, and the drawer, which renders here beside the rail rather than inside it: the phone rail hides with a transform, and a transformed
    ancestor turns a `position: fixed` panel into one positioned inside it. The wiring is ui-kit's `useWhatsNew` (spec D17): it reads `/api/releases` on
    mount and again as the drawer opens, mirrors storage in memory so a storage that throws still settles the dot, and never writes a version below the
    stored one. The key is passed in and is the one this board always used, so no viewer's dot resets with the move.
  */
  const whatsNew = useWhatsNew({ storageKey: RELEASES_LAST_SEEN_KEY });
  const releaseChip = whatsNew.chip ? { ...whatsNew.chip, onOpen: whatsNew.show } : undefined;

  // Both chips are one home's occupants: the Jira chip draws only while Jira is configured, as the tracker chip only while a tracker is connected, and each
  // renders `null` otherwise — so the strip (always in the tree) and the rail bar hold zero, one or two chips, never a hidden one.
  const chip = (
    <>
      <TrackerChip section={section} onOpenSettings={() => onOpenGithubPage('settings')} />
      <JiraChip section={section} onOpenSetup={onOpenJiraPage} />
    </>
  );

  /*
    No second clamp on the way to the render below, unlike the two-way guard
    this replaced. Everything untrusted was resolved in the initializer above,
    and the only other writer is `change`, which the rail calls with one of its
    own tab ids — so `section` cannot become invalid after mount, and a clamp
    here would only hide the type error if it ever could.
  */
  return (
    /*
      The shell's one Jira sessions poll (Jira sessions spec §7.4, C4), around the rail AND the section: the rail's Needs-you badge counts with the Jira
      section closed, and the section's deck, List, Detail and `Run ▾` read the same answer on the same clock. `enabled` is the status's `configured: true`
      — no poll and no badge on a machine without Jira, and none while the status is unknown — and `open` is "Jira is the section on screen", which is what
      asks the server's reconciler for its fast rate; with the section closed the request carries no `open=1`. A context element only, so neither flag
      remounts anything beneath it.
    */
    <JiraSessionsProvider open={section === 'jira'} enabled={jiraConfigured === true}>
      {/*
        The shell's one mentions poll (Jira mentions <-> board link), inside the sessions provider and around the same subtree: the Mentions page reads it
        now, the board's markers and the mention modal after it. Polled only while Jira is configured AND on screen; off, it keeps its last answer.
      */}
      <JiraMentionsProvider enabled={jiraConfigured === true && section === 'jira'}>
        <div className="shell">
          <SideRail
            section={section}
            onChange={change}
            chipSlot={narrow ? chip : undefined}
            working={working}
            releases={releaseChip}
            provisional={pending !== null}
            counts={{ prs: prs.data, liveRuns: liveCount }}
            api={api}
          />
          {whatsNew.open && whatsNew.data && <ReleasesDrawer data={whatsNew.data} onClose={whatsNew.close} />}
          {/* The strip over the well (§8.0). `.maincol` is `--strip` (white) while the rail is `--board`, so the well's 24 px top-left
            curve is drawn against white — it was grey on grey while `.main` made its own gap with a margin, because `body` is --board and stays so.
            The strip is always in the tree, empty without a tracker, so its height (`--main-gap`, which `.runs-board` subtracts) never depends on
            whether one is connected; CSS hides it below 700 px. */}
          <div className="maincol">
            <div className="topstrip">{narrow ? null : chip}</div>
            <main className="main">
              {/* One measure for every section since task-42. Settings used to be the
              exception — a narrow `wrap`, on the grounds that a column of
              label-and-control rows reads better that way — and the Local/Shared
              split took the exception away: both of its pages are two
              hand-balanced columns of cards now, the same shape every other
              section draws, and the narrow wrap folded them to one at every
              width. The cap itself is released entirely under
              `contentWidth: 'full'`, which is a stylesheet rule keyed off
              `<html>` and nothing this expression has to know about. */}
              <div className="wrap wide">
                {/* Keyed by view — section, and a source section's page — so a switch clears one page's failure rather than carrying it onto the next (#270,
                  `SectionBoundary`). By section alone, GitHub › Board's crash would follow the reader to GitHub › Archive, which was a section of its own
                  before the source rows and so never shared a boundary with it. */}
                <SectionBoundary key={view}>
                  <Suspense fallback={<SectionLoading />}>
                    {/* The board's run chip (DESIGN.md §8.3) navigates, and this is
                    the setter it navigates with — the same `change` the rail's own
                    Runs entry calls, handed down rather than reimplemented, so the
                    two cannot come to disagree about what opening Runs does (and
                    so the chip's click is recorded in `backlog-manager.section`
                    exactly as the rail's is). */}
                    {/* A provisional landing paints nothing the projects answer could take back: the section's loading shape until it settles. Gated on
                      `pending` alone, not on `drawn` too: in the render where the first answer lands, `drawn` is set and `pending` still is, and the settle
                      effect that clears it runs after that commit — gating on both rendered the guessed page for that one commit (and fetched its chunk). The
                      settle always ends in `change`, which clears `pending`, so this never holds past the answer. */}
                    {pending !== null ? (
                      <SectionLoading />
                    ) : (
                      <>
                        {section === 'files' && filesPage === 'board' && <BoardView source="files" onOpenRuns={() => change('runs')} />}
                        {section === 'files' && filesPage === 'archive' && <ArchiveView source="files" />}
                        {section === 'github' && githubPage === 'board' && <BoardView source="github" onOpenRuns={() => change('runs')} />}
                        {section === 'github' && githubPage === 'prs' && <PullRequestsView onOpenSettings={() => onOpenGithubPage('settings')} />}
                        {section === 'github' && githubPage === 'archive' && <ArchiveView source="github" />}
                        {section === 'github' && githubPage === 'settings' && <GithubSettingsView />}
                      </>
                    )}
                    {/* The Watchdog page's `Policy in Settings ›` chip is the reverse of Settings' `Live view` link below (#588): the policy card,
                      `WatchdogGroup`, is on Settings' Shared page, so it is the same `update({ settingsScope })` the deep link above uses, then this
                      shell's `change` — the scope first, so the lazy Settings view mounts on the page it was sent to. */}
                    {section === 'runs' && (
                      <RunsView
                        onOpenWatchdogSettings={() => {
                          update({ settingsScope: 'shared' });
                          change('settings');
                        }}
                      />
                    )}
                    {section === 'jira' && <JiraView onOpenJiraPage={onOpenJiraPage} />}
                    {/* Settings' watchdog card carries a `Live view` link to Runs ›
                    Watchdog (DESIGN.md §8.6), and this is what it opens with — the
                    same PAIR the rail's own Watchdog sub-nav entry calls, in the
                    same order: `setRunsMode` (the module-level store every mounted
                    reader subscribes to, `hooks/useRunsMode.ts`) and then this
                    shell's own `change`. Handed down rather than reimplemented in
                    Settings, for the reason the board's chip is handed `change`:
                    two expressions of "open Runs › Watchdog" would be two things
                    free to disagree, and the section key is recorded here. */}
                    {section === 'settings' && (
                      <SettingsView
                        onOpenWatchdog={() => {
                          setRunsMode('watchdog');
                          change('runs');
                        }}
                        onOpenFilesPage={onOpenFilesPage}
                        onOpenGithubPage={onOpenGithubPage}
                        onOpenJiraPage={onOpenJiraPage}
                      />
                    )}
                  </Suspense>
                </SectionBoundary>
              </div>
            </main>
          </div>
        </div>
      </JiraMentionsProvider>
    </JiraSessionsProvider>
  );
}

/**
 * The fallback for a section's chunk. An icon rather than bare text because this
 * is the one spinner that can be on screen for a whole network round trip — the
 * chunk is still being fetched, so there is nothing else painted in `main` to
 * say the app is alive.
 *
 * Inline SVG, not an icon package: this is the app's only icon, and a dependency
 * for one 32-byte arc would ship a whole font or component library through the
 * bundle the fallback exists to cover.
 *
 * `aria-hidden` on the mark and a live region around the word: a screen reader
 * should hear "loading…" once, not a nameless graphic beside it. The rotation is
 * CSS, so the global `prefers-reduced-motion` rule in styles.css freezes it with
 * everything else and the text still carries the meaning.
 */
function SectionLoading() {
  return (
    <div className="board-empty" role="status">
      <svg className="spinner" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        {/* Track first, arc over it — the gap in the arc is what reads as motion. */}
        <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" opacity=".25" />
        <path d="M8 1.5a6.5 6.5 0 0 1 6.5 6.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      loading…
    </div>
  );
}
