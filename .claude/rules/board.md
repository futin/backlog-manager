---
paths: ["client/src/**", "shared/agent.ts", "shared/theme.css", "client/index.html", "server/src/security.ts", "server/src/agents/agents.service.ts", "server/src/orchestrator/remote-runs.util.ts", "server/src/agents/watchdog.service.ts", "server/src/orchestrator/watchdog-state.service.ts"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **A starting entry blocks what a run file blocks, on every surface** (bug-21). Pass `starting` to `runClaimBlock` (`shared/agent.ts`), required, never a `[]`
  default; the block is project-wide. The toolbar Orchestrate control stays, its sheet disabling Execute alone (`executeBlock`, `lib/groom-draft.ts`). `POST
  /api/agents/orchestrate` refuses a starting project with `RUN_IN_PROGRESS_CODE`. `runHoldsItem` takes no `starting`.
- **Escape has one owner, and the topmost dialog is the only one that closes.** `hooks/useDialogEscape.ts` is a module-level LIFO stack plus a single `window`
  listener; ten dialogs are on it — the item modal, `LaunchSheet`, `OrchestrateSheet`, since Jira phase 2 `JiraDetail` and `JiraBoardSheet`, since the
  release chip `ReleasesDrawer`, since Jira phase 5 `JiraLaunchSheet`, since the Dashboards page's add/edit sheet `DashboardSheet`, and since Jira mentions
  `JiraMentionModal`, and since the reply editor `JiraReplyEditor` — and
  none binds its own (bug-23 — four until task-37 took the run drawer off the Board, whose content is the Runs page's inline detail sheet and never a dialog
  again; three from then until Jira phase 2). Since task-40 the hook is called by the overlay shells (`ui/Modal.tsx`, `ui/FormSheet.tsx`), not by the
  surfaces themselves: `Modal`'s composers are `ItemModal`, `JiraDetail`, `JiraMentionModal` (hosted by the Mentions page AND, since the board link, by
  `JiraView` — both through `jira/MentionModalHost.tsx`, one dialog with two homes, never a new one) and `JiraReplyEditor`, `FormSheet`'s are `LaunchSheet`,
  `OrchestrateSheet`,
  `JiraBoardSheet`, `JiraLaunchSheet` and `DashboardSheet`,
  so the five Jira surfaces and the Dashboards sheet joined by construction (`JiraLaunchSheet` is hosted once, in `JiraView`, and ranks above the issue modal
  because it MOUNTS later — it always opens while the modal is up — not because of its place in the JSX). `ReleasesDrawer` is the exception: its shell is
  ui-kit's since #298, so the wrapper calls the hook itself
  and passes `closeOnEscape={false}`, and ui-kit's drawer binds no key of its own. One further entry is not a dialog: `ui/Confirm.tsx` (bug-53), the inline confirmation the run's Stop, the
  item modal's claim release (#225), Lift review (`ReviewLift`), Approve plan (`PlanApprove`) and Clear hold (`HoldClear`), a Dashboards row's Remove, the board
  sheet's `Delete board`, the Skills card's `×`
  (`JiraSkillsGroup`), the Jira Detail's session card `Stop` and a groom group's `stop` (`GroomGroupLines`) open, joins the stack while it is drawn, so Escape dismisses it and nothing under it
  — it paints no scrim and is not counted. The second is `ui/Popover.tsx`, with eleven composers — the tracker's (`components/TrackerChip.tsx`), the band's
  Filters and Sort, the Jira chip's (`components/JiraChip.tsx`), the Jira board picker (`components/jira/JiraBoardPicker.tsx`), the board sheet's roots
  search (`components/jira/JiraBoardSheet.tsx`) `Run ▾`'s panel (`components/jira/JiraRunMenu.tsx`) the Jira Detail's Move-to panel (`components/jira/JiraTicketStrip.tsx`, the Status chip in the ticket body's strip) and `SessionOpen`'s `Session actions` menu (`components/jira/SessionOpen.tsx`, on the deck card and in Detail) and `PrActions`' `Merge menu` (`components/github/PrActions.tsx`, beside every pull request) and the Delivery row's `Review menu` (`components/jira/ReviewMenu.tsx`, the split's `More reviewers` chevron or the ghost `Review ▾`); the Jira board's Filters are `FilterBar`'s own — mounted only while open, which joins the same way and closes
  only itself; its click-outside is its own `pointerdown` listener, since the stack owns the key and not the pointer. The third is the Skills card's inline
  editor (`SkillEditor`, `components/jira/JiraSkillsGroup.tsx`), joined only while a row is being edited, Escape cancelling the edit alone — held while a write is out, below. The fourth is the Board drag (`JiraDragEscape`, `components/jira/JiraDragEscape.tsx`), joined from a card's lift until one
  macrotask after the drag ends and absorbing the key only — dnd-kit's own sensors cancel the drag, and nothing under it closes. Still ten dialogs
  counted.
  A form whose own write is out stays open (#880): `FormSheet`'s `busy` turns Escape, the scrim and ✕ into nothing, still absorbing the key, and the two Skills
  editors and the group switch hold the same way, because the refusal has to land on the typed draft. `test/guards/one-home.test.ts` fails a `FormSheet`
  composer without `busy`, save the three launch sheets it lists.
  A `Confirm` whose write guard serves other controls too takes `held`, the reason its accept is `aria-disabled`, and closes only when `useAction`'s `run`
  answers `true` (#1043); the same suite fails a composer without `held`, save the ones it lists.
  Ranking is by mount order; entries are removed by identity, never popped.
  Why:
  [invariants.md](docs/subsystems/invariants.md#escape-has-one-owner-and-the-topmost-dialog-is-the-only-one-that-closes)
- **ui-kit draws the version chip and the What's new drawer; this board only maps its tokens and places the chip.** Since ui-kit v0.3.0 every shape of the chip and the drawer — size, radius, spacing, the phone layout, the badge and baseline drawing — is
  ui-kit's, so the board's look matches the other two apps. `client/src/styles.css` carries the `--uk-*` mapping block and `.rail-foot`, a wrapper that
  places `VersionChip` and styles nothing of it (the chip takes no `className`); a rule that restyles a `.uk-*` class, or sets a `--uk-*` property that is not
  one of the kit's public tokens, fails `test/guards/ui-kit-guard.test.ts` (`ui-kit/guard`'s `checkHostCss` over every sheet this board ships, listed there so a new one
  is a deliberate add). The guard cannot see an unmapped token, so the same suite asserts the mapping sets `--uk-chip-bg` (the pill's well, per palette) and
  `--uk-zoom` (`--font-scale`, so the drawer fits the screen at any text size), and `test/guards/ui-kit-tokens.test.ts` holds every token the kit reads to being mapped.
  The narrow chip's 44 px hit area overhangs the pill by 8 px, so no ancestor of `.rail-foot` may clip (`overflow: hidden`/`clip`). Notes render through the
  kit's own `renderNotesHtml`; the wrapper passes no `renderNotes`. Why: [invariants.md](docs/subsystems/invariants.md#ui-kit-draws-the-version-chip-and-the-whats-new-drawer-this-board-only-maps-its-tokens-and-places-the-chip)
- **The strip's height and the well's gap are one token, `--main-gap`, read by the strip and the Runs page — never a px literal.** Design guard 9
  (`test/guards/design-guards.test.ts`) pins it. `App.tsx` renders the tracker chip in one home chosen by `useNarrow`, never two hidden by CSS.
- **Board-versus-Archive is derived from `updated ?? lastCommit ?? created` and the run payload, never stored.** Use `isStale`/`leavesBoard`
  (`client/src/lib/item-stale.ts`) and `lastTouched` (`item-touched.ts`), the one implementation each, read by both surfaces; `runs` is required, never a `[]`
  default. Never re-decide their rules in a caller.
- **Settings is two pages, the card is the scope, and it is the one page with an in-page switch beside the rail's tree.** `settingsScope` (`client/src/lib/settings.ts`) is
  `general | dashboards` (a stored `local` or `shared` reads as `general`): General holds what is about no one product — `Sources` first, then Display, Board,
  Dispatch, Time zone and Reviewer, in ONE column (`.set-col`) — and Dashboards is the machine list and each machine's health and usage, its own page since they
  outgrew a card. A setting about one product lives on that product's page: Runs › Settings (Orchestrator defaults, Orchestrator watchdog, Backlog tick, Orchestrator
  plugins), Jira › Setup (`Launch defaults`, `JiraLaunchDefaultsGroup`, hidden until Jira is configured) and GitHub › Settings. Each card carries its own scope pill, `this browser` or `this
  machine`. No card mixes browser and host — which is why `Claude Agents` was two cards and why `open dashboard ↗` sits beside the per-device field supplying its
  href. The `General | Dashboards` `Segmented` in the band writes the same `settingsScope` as the rail's tree (spec §3 overrides "the rail is the only switch" for
  this page, and only this one; Runs' four pages — History, Watchdog, Ticks, Settings — and Jira's are still the rail's alone). `Opens on` is a `Segmented`, not a select (decision 64). A host
  card may also sit on a source's own settings page — GitHub › Settings' `Sync` (each repo's sync interval), as Jira › Setup holds the Jira settings' — and `.set-cols`
  survives only on GitHub › Settings, Jira › Setup and Runs › Settings. One `RailTree` renders every tree — Files, GitHub, Jira, Runs and Settings, five call sites; `SECTIONS`/`Section`
  live in `client/src/lib/sections.ts` because the rail reading `useSettings` closed a cycle with `lib/settings.ts`. Why:
  [invariants.md](docs/subsystems/invariants.md#settings-is-two-pages-the-card-is-the-scope)
- **The Jira section's five pages are switched by the rail's tree, a link threaded down from it, or the address's `ticket` pair, never by an in-page control;
  the section is drawn only when
  `GET /api/jira` says configured.** `jira` sits in `SECTIONS` (`lib/sections.ts`) between `github` and `runs` UNCONDITIONALLY — `resolveLegacySection`
  (`lib/source-page.ts`) runs in a `useState` initializer, before the status exists — and the conditional half is the shell's alone. `SideRail`'s `drawn` skips
  the row unless the shell's one `useJira` (`JiraProvider`) says `configured: true`, or the status is unknown (`data` null) while `jira` is the section on
  screen. `App`'s hold-and-fall (`nextShellMove`, `lib/shell-section.ts`, #739) moves a `jira`
  section on `configured === false` and on nothing else — through `change` to `firstDrawn`
  (`lib/sources.ts`) of the projects answer, or, unwritten, to the provisional `FALLBACK_SECTION` while that answer is unknown, for the settle to correct;
  unknown holds,
  drawn in `JiraView`'s `loading…` or `Jira unavailable` shape. The page is `JIRA_PAGES` (`board | sessions | mentions | setup | ticket`), `JIRA_PAGE_KEY` and
  `isJiraPage` in
  `lib/jira-page.ts`, held by `hooks/useJiraPage.ts` — a `persistedStore` (`hooks/persistedStore.ts`, the one home of the client's persisted module
  store), because the rail's `RailTree` and the in-page links are two mounted writers. `ticket` is a page only
  while `hooks/useJiraTicketKey.ts` holds a key, and the key lives in the address, not in storage: `/?section=jira&ticket=<KEY>`, valid only as that pair with
  `isJiraKey`, parsed once in `lib/deep-link.ts` (`lib/ticket-url.ts` builds the address and reads `history.state`'s `jiraTicketOrigin`). The rail draws NO row
  for it, ever (`JIRA_TREE_PAGES`), and `JiraView` draws the Board for `ticket` with an empty key and writes `board` back. History: none → key `pushState` with
  the origin in state, key → another key `replaceState`, key → none `replaceState` with `null` state; the store's setter applies it, `syncJiraTicket` (load and
  popstate) writes none. One `App` effect drops the key whenever the screen is not (`jira`, `ticket`), which strips the address, so no leave route clears it;
  one `popstate` listener restores key, page and origin. `forgetLegacyTicketKey` removes the key an older build persisted. The Board and Sessions pages share
  one board pick and load (`hooks/usePickedJiraBoard.ts`, `JiraBoardPicker`). The links (`Open board` on Setup's Boards rows, `Open Setup` on the empty board or
  Sessions page, and the issue modal's `Open full page ↗` and a Cmd-, Ctrl- or middle-click on a card, lane header title, list row, Sessions title or
  children-tree row, which
  `JiraView`'s `openPage` turns into a key-store write (with the origin), and the Mentions page's `Open ticket page` (a chip on every List row and Card, a Cmd-, Ctrl- or middle-click
  on a row's key, and the mention modal head's `Open full page ↗`, which closes first and does nothing more on that ticket's own page) — and then
  `onOpenJiraPage('ticket')`) are `onOpenJiraPage`, built once in `App` as `setJiraPage(p)` then
  `change('jira')` and handed down through `JiraView`; the Sources card's `Jira setup` link is the same pair, threaded `App` → `SettingsView` → `GeneralPage`
  → `SourcesGroup` and drawn only while configured; no page or the chip's popover draws a page switch of its own (its `Sync now` and per-board icons sweep, they do not navigate). Settings' `Opens on` offers `Jira` only while
  configured (`landingOptions`), keeping a stored `jira` pin's option; a `landing: 'jira'` takes the same fall. Why:
  [invariants.md](docs/subsystems/invariants.md#the-jira-sections-five-pages-are-switched-by-the-rails-tree-and-the-section-is-drawn-only-when-configured)
- **A source row (Files, GitHub) is drawn only while a registered project has that source, and its pages are switched by the rail's tree or a link threaded down
  from it.** `files` and `github` sit in `SECTIONS` UNCONDITIONALLY and whether a row draws is the projects answer's: `ProjectsProvider`
  (`hooks/ProjectsContext.tsx`) is the shell's one read of `GET /api/projects`, through `useRefreshing` with no `armed` (mount + focus), keeping the last answer
  on a failure, and its `drawn` (`drawnSources`, `lib/sources.ts`) is `null` while unknown. `sourceSectionOf` puts `github` under GitHub and `files`,
  `unsupported` and a null source under Files — display grouping only, never a source of its own. `SideRail`'s `drawn` takes a source row when `drawn[id]` is
  true, or while the answer is unknown and that section is on screen and not `provisional`. `resolveLegacySection` (`lib/source-page.ts`) maps a stored
  `board`/`archive` to `github` with that page and anything unrecognised to `FALLBACK_SECTION` (`github`) with none, both provisional, and neither written to
  the section key, which only `writeSection` writes: a pick, a deep link or a settle (#401). `App` moves nothing while
  `drawn` is null; once it is known a provisional landing settles once, through `change` (`settleSection` for a page-named one, `firstDrawn` — Files, then
  GitHub, else Runs — otherwise), a legacy pin (`useSettings().legacyLanding`, the raw `board`/`archive`) is rewritten by its own effect on `[drawn,
  legacyLanding]` with `update({ landing: settleSection('github', drawn) })` — never through `pending`, which a deep link or a click clears — while
  `update` carries the raw value through any patch not naming `landing`, and a source section whose row is gone falls to
  `firstDrawn`; a provisional landing renders `SectionLoading` until it settles. The pages are `FILES_PAGES` (`board | archive`) and `GITHUB_PAGES` (`board |
  prs | archive | settings`), each with its key and guard, held by `useFilesPage`/`useGithubPage` (`hooks/useSourcePage.ts`), two more `persistedStore`s; the
  Sources card's `GitHub page` link is `onOpenGithubPage` (`setGithubPage(p)` then `change('github')`, built once in `App`), drawn only while
  `useProjectsContext().drawn?.github` — the rail's answer, never the tracker counts — and its Files row's `Open` is `onOpenFilesPage`
  (`setFilesPage('board')` then `change('files')`), drawn only while `drawn.files`. Board and Archive take a required `source` and cut the index with
  `narrowToSource`, which routes each index error by `errorSource`: a `gh:` issue URN to GitHub, a registered project's path (longest, on a `/` or `:`
  boundary) to that project's source, anything else to Files; an empty cut reads `nothing registered yet` only with no project of that source, else
  `no items yet`. Hues come from the whole registry, and the project filter key is per source (`projectKey`, `lib/view-keys.ts`). Settings' `Opens on` offers
  Files and GitHub only while drawn (`landingOptions`), keeping a stored pin's option. Why:
  [invariants.md](docs/subsystems/invariants.md#a-source-row-is-drawn-only-while-a-registered-project-has-that-source-and-its-pages-are-switched-by-the-rails-tree)
- **The served build carries a CSP (`server/src/security.ts`); dev does not.** `script-src` pins the pre-paint theme script's sha256 — edit that script and
  `test/server/csp.test.ts` goes red until `THEME_SCRIPT_SHA256` follows. `style-src` is `'self'` alone: write inline styles through CSSOM, never a `<style>` element
  or a `style=` attribute in markup. Why:
  [invariants.md](docs/subsystems/invariants.md#the-served-build-carries-a-csp-dev-does-not)
- **`contentWidth` is stamped before first paint, and the CSP hash travels with the script that stamps it.** `data-width` on `<html>`, written twice — by
  `client/index.html`'s inline script and by `useSettings`, whose dependency list must carry it or the setting works on reload and not on the click. One CSS
  block releases `.wrap` **and** `.wrap.wide`; the cap goes, the `margin: 0` stays. Editing that script invalidates `THEME_SCRIPT_SHA256`
  (`server/src/security.ts`), and dev has no CSP, so the failure is invisible until the built app is served. Why:
  [invariants.md](docs/subsystems/invariants.md#contentwidth-is-stamped-before-first-paint-and-the-csp-hash-travels-with-it)
- **An environment-level block hides the dispatch control; the per-item ones disable it.** Never turn a hidden one into a disabled button (`dispatchGate`,
  `shared/agent.ts`); the Jira `Run ▾` is the exception. `itemLadderBlock` holds the ladder's order. `DispatchButton` must not learn `executeHeldBlock`. Only a
  lone visibility block re-asks on click (`GatedChip`). Both `ItemModal` mounts pass the same write callbacks (`test/items/archive.test.tsx`).
- **Run ▾ on a Jira card is never hidden for the dashboard's sake: Copy prompt is its second exit, and only Start hides.** Do not hide it on `BM_AGENTS` off to
  match the Board (`components/jira/JiraRunMenu.tsx`). `JiraLaunchSheet` asks `projectDispatchGate` and draws `Start` only on `enabled` or `disabled`; `Copy
  prompt` never waits on the gate.
- **A Jira surface reads the stored settings through `useJiraContext().config`, one of three states, and `data` does not carry them.** Never cast past it
  (`lib/jira-config.ts`). `loading` and `unreadable` draw no "none stored" sentence; `unreadable` offers no write. A surface holding typed text reads
  `useLastReadConfig`. Add a new surface to `test/jira/jira-config-states.test.tsx`.
- **The review button is the MR's, not Run ▾'s: `JiraRunMenu` never offers `review`, and the Delivery tab's next row opens the launch sheet already set.** It
  draws per target with an open lead MR (`components/jira/NextRow.tsx`); `reviewGate` (`ReviewRow.tsx`) is the one live-session gate for split, chevron and
  ghost. No drawn label names the bot (`lib/review-copy.ts`). Dispatch's 409s stay the authority.
- **A crashed run renders as crashed, never as nothing.** Badges, card live strips and `runClaimBlock` stay freshness-based; the Runs page is not:
  `MergedRun.live` is the data authority, `isLive` the presentation gate, badges read `runStatusChip` (`lib/run-stage.ts`). A crashed run is a Live sheet row
  (`splitLive`). `crashed` is not a `RunStatus`.
- **`useOrchestratorRuns` polls while any run is `running`, fresh or not** — remote runs and `remoteStarting` entries too, through one coalesced request, never
  a second in flight. `WatchdogMonitor`'s `onRunsStale` is keyed on the watchdog status alone, never on `runs`. The runs route arms the sweeper for a
  terminal-started run; `GET /api/agents/watchdog` must not.
- **The board offers a hand resume exactly when the watchdog will not spawn one — absent a stop request, which suppresses both sides — and that is one function,
  not two agreeing expressions.** `watchdogStoodDown` (`shared/agent.ts`); `failing` stays required. Only `RunControls` offers Resume. A usage hold is not an
  input. Pinned by `test/watchdog/watchdog-coupling.test.tsx`.
- **The launch sheet's model/effort pickers seed from Settings, never the last launch** (`client/src/lib/settings.ts`; `LaunchSheet.tsx`). Permission mode has
  no stored default: it is `plan.defaultMode`, clamped in render to the picked machine's ceiling. A base is never stored; it seeds `main`. The Jira sheet seeds
  the action's stored pair, else Settings.
- **"Queue wait is not work."** Read how long an item took from `itemDurationMs` (`client/src/lib/run-time.ts`), never by subtracting stamps yourself; machine
  time (`runStageTotals`) counts `MACHINE_STAGES` only, so `pending` is never added to any total.
- **A client poller built on `useCoalescedFetch` never has two of its own requests in flight: its timer is armed by an answer, and a trigger that lands
  mid-flight folds into one follow-up (`useTrackers`, `useJira` and `useJiraMentions` are the deliberate exceptions, #231).** `lib/coalesced-poll.ts`
  (`createCoalescedPoll`, pure
  of React) is the one home of poll scheduling and `hooks/useCoalescedFetch.ts` is its React shell; `hooks/useRefreshing.ts` (#285) is the layer every board
  poller enters through — `useBoard`, `useAgents`, `useOrchestratorRuns`, `useWatchdog`, `useTicks`, `useOrchestratorArchive`, `TimeZoneProvider` (#241) and
  `ProjectsProvider` (no `armed`: none of the three polls) and `useJiraSessions` (15 s, one instance in `JiraSessionsContext`, mounted by the shell around the rail and the section, `enabled` only while Jira is configured) and `useMachines` (60 s, mounted only by Settings › Dashboards, so its `armed` is constant `true`) and `usePullRequests` (60 s, mounted ONCE by the shell's `PullRequestsProvider` while a GitHub project is registered — same constant `armed`; GitHub › PRs and Settings' Access card read its context. The server's PR cache has no timer, so that one mount is the only thing that ever reads PRs, and the rail counts open PRs on every page — spec §4.9a)
  and `useGitlab` (30 s, mounted ONCE by the shell's `GitlabProvider` with no enable gate, so its `armed` is constant `true`: the Sources row needs the
  status whatever it says; the Sources row and every delivery surface read its answer through `useGitlabContext`/`useDeliveryIndex`) and `useSubagents` (10 s, #611, mounted only by `SubagentList` inside an
  open `Subagents` disclosure, so its `armed` is constant `true` and closing the disclosure stops it; one instance per open disclosure) and `useResolveParked` (60 s, 5 s while a session is
  live; one instance, in `RunsView`, `armed` constant `true` because a session can start from another tab) and `useGroomGroups` (60 s, 5 s while a group is not
  ended; one instance, in `BoardView`, `armed` constant `true` for the same reason) — owning the
  mount + window-focus triggers once; no board poller is a `setInterval` (`useNow`'s clock tick is a display, not a request;
  the Board and Archive never pass it `enabled: false`, only the hourly `SLOW_CLOCK_MS`, because the staleness split ages with no payload, #884). `trigger()` while idle starts the task; while one is in flight it starts nothing and returns ONE queued follow-up's promise, shared
  by every trigger that arrived meanwhile and run when the flight settles, so its answer was requested after the caller asked. The timer is a `setTimeout`
  re-armed `intervalMs` after the LAST request of a chain settles, at most one pending, cleared the moment `armed` goes false (an in-flight request finishes;
  nothing re-arms after it) and on unmount, which also drops a queued follow-up. Every flight carries a deadline, `POLL_FETCH_TIMEOUT_MS` (60 s,
  `lib/http.ts`, #758): the task is handed its `AbortSignal`, the flight is raced against it, and a flight with no answer by then ends and re-arms as a
  failed one would, while the trigger's caller still gets the task's own promise; `useTrackers`, `useJira` and `useJiraMentions` put the same deadline on
  their own reads (through `lib/newest-read-poll.ts`), never using it for supersession. Every fetcher a poll task calls takes that signal and hands it to
  `sendGet` — the race ends the flight, only the abort frees the connection (#804). A write carries its own deadline,
  `WRITE_FETCH_TIMEOUT_MS` (120 s), set once in `sendJson`; a caller already under a poll's signal (the PR press) passes that beside it, and the shorter ends it.
  A timer that fires while `document.visibilityState` is `hidden` starts
  nothing and re-arms nothing — the poller parks — and `useCoalescedFetch`'s `visibilitychange` listener calls `wake()`, which runs the owed tick at once on
  the way back to visible; a mount, focus or explicit trigger is never parked, and any request that starts clears the park. Window focus calls the poller's
  `focus()`, not `trigger()` or `reload()`: the first focus after a `wake()` joins the read it started, since one return to a tab fires both events. That
  focus spends the join and the next `wake()` forgets it, so a later return asks again; in every other state it is the plain trigger (#1026, both
  schedulers; `useRefreshing` gets it from `useCoalescedPoll`, `useCoalescedFetch` returns `trigger` alone). `armed`
  stays each hook's OWN condition for asking again — `useOrchestratorRuns`'s live/remote/starting/grace test, `useBoard`'s `hasSyncingTracker`, the
  watchdog's `live` (its sweeper's phase picks only the period, 5 s armed and 15 s otherwise, #270) — and `useAgents`'s "the last
  read failed" (#864: a retry every 15 s, `AGENTS_RETRY_MS`; none while the last read succeeded — mount, focus and the explicit `reload`, coalesced). A failed
  read keeps the status already held and is "off" only when there is none; `reload` still resolves to "off", so a click that
  re-asks opens nothing, while a click on a control the held status enables asks nothing and still acts. A hook still guards the state its settled request
  sets with `useMountedRef`. A hook that also WRITES what it polls takes the poller's `supersede` (`useRefreshingPoll`, or `useCoalescedPoll` in
  `useWholeSetting`) and calls it as it installs a write's answer; its task asks the second argument, `isCurrent()`, before every state write, so a read asked
  before the write lands nowhere. The flight is not aborted, and a queued follow-up stays current (#1024). `useTrackers` is the deliberate exception, and the
  rule is scoped to the hooks built on this for it: its timer chases the server's
  own poll clock, and a focus refetch, the timer's read and `saveInterval`'s refetch CAN overlap — it guards writes by sequence number (only the newest read may
  write) instead of preventing the overlap (#231). `useJira` (`hooks/useJira.ts`) is the second exception, the same shape on the same counter: its timer is
  aimed at the soonest of the next board sweep (`polledAt + interval + TRACKER_FETCH_SLACK_MS`, floored at `JIRA_STATUS_FLOOR_MS`) and the mentions deadline
  (`mentions.polledAt + JIRA_MENTIONS_POLL_MS + slack`, same floor), no timer while unconfigured (`nextDelay` is null only then, or when no board syncs AND the
  status carries no mentions summary), and focus, timer and a Setup save's `reload` may overlap.
  `useJiraMentions` (`hooks/useJiraMentions.ts`, called once, by `JiraMentionsProvider` in `hooks/JiraMentionsContext.tsx`, which `App` mounts inside
  `JiraSessionsProvider` with `enabled` = Jira configured AND the Jira section on screen — while false there is no read, no timer and focus is a no-op, the last
  `data` is kept, and the false → true edge reads at once) is the third, the same shape on the same counter, aimed at the mentions
  cache's own clock: ONE timer at `polledAt + JIRA_MENTIONS_POLL_MS + TRACKER_FETCH_SLACK_MS` floored at `JIRA_STATUS_FLOOR_MS`, none while unconfigured, focus
  refetching at once, and a POST's answer taking a sequence number so an older GET cannot land over it, plus a re-read whenever the shell status's
  `mentions.polledAt` is strictly newer than the payload's (a check ran elsewhere, the chip's Sync now), through that same counter. While any ticket in
  `issues` or `dismissed` carries
  a reply-draft `session` (phase 2), `nextDelay` caps that same timer at `JIRA_REPLY_REREAD_MS` (15 s) — the 15 s re-read is the one timer shortened, never a
  second one, and it is the same sequence-numbered `reload`, so a POST's answer still wins over an older GET; once no `session` is left it is the cache clock
  again. `useJiraBoard` IS built on `useCoalescedFetch`; its `armed` is "the board syncs, or no read of it has succeeded yet and the last one failed" (#880),
  so an `off` board retries until its first list and then has no timer. The three exceptions share one home (#822): `lib/newest-read-poll.ts` (`createNewestReadPoll`,
  pure of React) and its shell `hooks/useNewestReadPoll.ts` own the sequence counter, the one timer each answer's `onAnswer`/`onFailure` delay aims
  (`null`: none), the deadline, the hidden-tab park and `wake`, the focus refetch, the `enabled` gate and `supersede` (a write's answer retiring older
  reads); each hook keeps only its read, payload guard, state and `nextDelay`, and `test/guards/one-home.test.ts` keeps `deadline(POLL_FETCH_TIMEOUT_MS)`
  out of `hooks/`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-client-poller-built-on-usecoalescedfetch-never-has-two-of-its-own-requests-in-flight)
- **A settings save goes through `useSettingSave`, never a POST the hook sends itself (#1024).** `useTicks`, `useWatchdog`, `TimeZoneProvider` and, through
  `useWholeSetting`, `useReviewSetting` and `useHeadlessSetting` hand it their write. One POST at a time, edits made meanwhile merged into one follow-up; the
  unconfirmed edit (`pending`) is drawn over the server's value, so the next edit starts from it; an answer is installed and calls `supersede()`. Only a
  4xx is a refusal (`writeFailure`, `lib/agents.ts`); every failure drops the edit, and any other one, a 5xx included, reads the setting again and posts
  nothing twice. `saveError` is `{ message, refused, valueKnown }`, and `SettingsNotSaved` prints "still on the server" only while `valueKnown`, which is false
  until some answer has given the hook a value (`holdsValue`) and while another edit is `pending`. `ReviewerFields`' number fields drop their draft and
  commit nothing while disabled.
  The two cards that post their whole config (Reviewer, Orchestrator plugins) stay disabled (`locked`) from such a save until a read succeeds, retried every
  `SETTING_REREAD_MS` and on focus. `useTicks().reset` is no settings save but keeps the same two rules by hand. `test/guards/one-home.test.ts` fails a hook
  that calls one of the five settings writes. Why:
  [invariants.md](docs/subsystems/invariants.md#a-settings-save-goes-through-one-hook-and-its-answer-retires-the-reads-before-it)
- **Every client GET goes out through `sendGet(url, read, signal?)` (`client/src/lib/http.ts`), the only file that calls `fetch` (#915).** Its deadline,
  `POLL_FETCH_TIMEOUT_MS` (60 s), covers the body, so it takes the caller's reader and never returns a `Response`; a caller's `signal` is added to the
  deadline, never in place of it. `sendJson(url, body, read, signal?)` keeps the same contract for a write under its own deadline (#1026). `useFetched` hands
  its `load` a signal it aborts on a key change and on unmount, and the caller passes it on — except a read shared between surfaces (`askParent`,
  `lib/jira-parent.ts`) and a POST (`LaunchSheet`'s plan). The other one-off reads that a newer
  one or a close retires — the board drag's transitions, `useOffers`, `ReviewLift`'s check, the board sheet's cached list — are aborted there too (#1026).
  `test/guards/one-home.test.ts` fails on `fetch(` anywhere else, and on an export of `http.ts` that hands back a `Response`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-client-poller-built-on-usecoalescedfetch-never-has-two-of-its-own-requests-in-flight)
- **`linkBase` becomes an href**, so `clampSettings` routes it through `clampOrigin` — URL-parsed, `http(s)` only. The one settings key a hand-edited
  localStorage value could turn into script execution.
- **Every derivation has one home in `lib/`, and every look more than one surface draws has one home in `components/ui/`.** Twenty-one behaviours once copied
  by hand — the JSON POST init, clipboard write, review-button label, settings error row, issue-type tile and initials disc (#658), four more from #739,
  five from #822, the `fetch` call itself (#915), four from #936 and the mentions payload check (#1025) — are pinned to theirs by
  `test/guards/one-home.test.ts`, which names each.
- **Every write body is named by a request type in `shared/`.** The client's literal ends in `satisfies <Type>`, or its variable is declared as one, and the
  route reads the body as `Unchecked<Type>` of that one type, never an inline type or a plain record. `test/guards/wire-types.test.ts` finds the sends, and the
  reads of a `body` or `raw`: a function that passes its body on goes in `WRAPPERS`, a variable in `TYPED_VARIABLES`, a route no client calls in `EXCEPTIONS`.
- **A points limit on the Orchestrate sheet always sends `ids`, even when every row passes it.** Without them the request is the whole queue, and an item
  groomed a minute later joins the run above the limit. A row the limit hides, unscored ones included, is not in the run; its tick survives. The limit opens on
  `any` and is stored nowhere. `resolveSelection` and every count take the VISIBLE queue (`splitByPoints`, `lib/orchestrate-draft.ts`).
- **The Orchestrate sheet's Execute side lists groomed items only.** `orchestrateQueue` (`lib/orchestrate-draft.ts`) keeps the rows whose `deriveAction` is
  `execute`; an ungroomed one is on the Groom side, so it is in no count and not in the hidden line. An untouched sheet still sends no `ids` for
  it. An empty list refuses `next` and Start (`selectionRefusal`).
- **The Orchestrate sheet leaves out what a session is grooming or executing, and counts it.** Its queue is `splitInProgress`'s `free`
  (`lib/orchestrate-draft.ts`), by the card's own `progressBlock` and `BoardView`'s `now`. The count comes first in the hidden line. It sends no `ids` for them:
  the runner has the same gate. The ticks still cover every groomed row, so an untick survives, and `narrowed` reads the held ones. With everything in progress,
  `ALL_IN_PROGRESS` refuses.
- **A held item stays in the Orchestrate sheet's list and out of everything else.** `splitHeld` takes it out of `queue`; only `listed` has it, limit or not. Its
  checkbox is disabled under `HOLD_REASON`, its tick survives, and an untick narrows. With nothing else left, `ALL_ON_HOLD` refuses first.
- **Every component cites its `.claude/DESIGN.md` subsection in a header comment.**
- **A dashboard entry marked `local` is this machine, never a remote.** `useRunOn` sends `machine` for every pick but Home's (`HOME_MACHINE` sends none), and a
  local pick locks nothing — Finish, Merge mode, model and effort stay as on Home. `machineLabelByHost`, `remoteHostsOf`, `resolveOrigin` and PrRow's
  `labelled` skip local entries, so a claim or PR made here reads as Home's. `DashboardSheet`'s remote form switches to local mode while `isThisMachine(url,
  home.url)`: Account is the one `AccountSelect` over `homeAccountOptions` (hint `New sessions started on this entry run on this account.`, no field where
  Home's would be free text), Board URL and Machine name are hidden and sent blank, the Name hint reads `This machine: uses Home's token.`, and Save sends
  `accountId` only when the pick changed and never `account`. The list gives the row Home's `this machine` pill; the detail shows Home's token line. Why:
  [invariants.md](docs/subsystems/invariants.md#a-dashboard-entry-at-homes-own-address-is-this-machine-with-another-account)
