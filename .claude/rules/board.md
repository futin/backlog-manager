---
paths: ["client/src/**", "shared/agent.ts", "shared/theme.css", "client/index.html", "server/src/security.ts", "server/src/agents/agents.service.ts", "server/src/orchestrator/remote-runs.util.ts", "server/src/agents/watchdog.service.ts", "server/src/orchestrator/watchdog-state.service.ts"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **A starting entry blocks what a run file blocks, on every surface** (bug-21). `runClaimBlock` (`shared/agent.ts`) takes `starting` as a required third
  parameter, no `[]` default; the block is project-wide and deliberately coarse; the toolbar Orchestrate control stays on it, and on a live run, and its sheet opens on Groom with
  Execute disabled (`executeBlock`, `lib/groom-draft.ts`); `POST /api/agents/orchestrate`
  refuses a starting project with the same `RUN_IN_PROGRESS_CODE`. `runHoldsItem` deliberately does NOT gain the parameter. Why:
  [invariants.md](docs/subsystems/invariants.md#a-starting-entry-blocks-what-a-run-file-blocks-bug-21)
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
- **The strip's height and the well's gap are one token, `--main-gap`, read by the strip and the Runs page — never a px literal.** `--main-gap` is declared on
  `:root` (`50px`) and overridden to `0px` in the 700 px block, where `.topstrip` is `display: none`; `.topstrip`'s height is `var(--main-gap)`,
  `.runs-board`'s height subtracts it, and `.main` carries no `margin-top` (the strip IS the gap). `App.tsx` renders the tracker chip in ONE of two homes
  chosen by `useNarrow` — `.topstrip`, or `SideRail`'s `chipSlot` in the phone bar — never both hidden by CSS. Design guard 9 (`test/guards/design-guards.test.ts`)
  pins the two declarations and the two readers. Why:
  [invariants.md](docs/subsystems/invariants.md#the-strips-height-and-the-wells-gap-are-one-token)
- **Board-versus-Archive is derived from `updated ?? lastCommit ?? created` and the run payload, never stored.** `isStale`/`leavesBoard`
  (`client/src/lib/item-stale.ts`) are the one implementation and `lastTouched` (`client/src/lib/item-touched.ts`) the one precedence; both predicates take
  `runs`, required, no `[]` default. Six rules no caller may re-decide: in progress is never stale; held by a fresh run (`runHoldsItem`) is never stale; on hold
  (`item.hold`) is never stale; done
  or rejected is never stale; unparseable or absent stamps read as fresh; a task never leaves the Board, it gains a `stale` marker. `staleDays` (default 30)
  clamps to the DEFAULT below `min`, never to the bound. Why:
  [invariants.md](docs/subsystems/invariants.md#board-versus-archive-is-derived-and-last-touched-has-three-rungs)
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
- **An environment-level block hides the dispatch control; the per-item ones disable it.** With `BM_AGENTS` off the Board shows no dispatch buttons — do not
  "improve" that into disabled buttons. The stated exception is the Jira card's `Run ▾`, which is not a Board dispatch control (next bullet). The per-item blocks keep their button, read by `DispatchButton` in this order: project visibility (`dispatchGate`), a
  local session's `started:` stamp (`progressBlock`, `client/src/lib/item-progress.ts` — ANY stamp, fresh or stale, for a files item; a tracker claim past
  `CLAIM_STALE_MS` lets the click through unless a run or the board's own session holds it, #227), an open PR (`inReviewBlock`, `shared/agent.ts` — a
  tracker issue labelled `in-review`, while it is open: a rejected one's `capture` is not blocked;
  `in review, but no open PR references this item` when `inReviewNoPr` says none does, ended by `reviewWork`'s facts:
  `execute/<n>` on origin or not, and the machine that last executed it, an unread origin left out, #995), a hold (`holdBlock`, `shared/agent.ts` — a groomed
  item a run stopped for a person), comments the server has not read yet (`commentsUnreadBlock`, `shared/agent.ts` — `BacklogItem.commentsUnread`, the seconds
  after a restart, or a claimant whose write access is not known), an outsider's issue no groom of ours has pinned (`unvettedBlock`,
  `shared/agent.ts` — `BacklogItem.unvetted`, #341; after
  the hold and before plan-review), an orchestrator claim (`runClaimBlock`), a groom group that has not reached the item yet (`groomQueuedReason`, `shared/agent.ts`), a groom
  started elsewhere that has not (`groomElsewhereReason`, off `BacklogItem.queuedGroom`; `itemRunBlock` holds the order, and Archive passes no groups and names
  no machine). `itemLadderBlock` (`shared/agent.ts`, #468) is the one home of the order of
  in-review, execute-held, hold, unread comments, unvetted and
  plan-review, and the button and the server's `plan`/`dispatch` all read it. One more refusal is the server's alone and `DispatchButton` must not learn it:
  `executeHeldBlock`
  (`server/src/agents/execute-held.util.ts`, #427) reads git, per request, for a files item whose action is `execute`, and reaches that function as a value,
  `null` from the button, so the button stays enabled and the launch
  sheet and `dispatch` say `an execute branch or worktree already holds this item`.
  Exactly one lets the click through, and only when it speaks alone: the visibility block re-asks the status through `useReverify`
  (`client/src/hooks/useReverify.ts`), whose one caller is `GatedChip` (`components/ui/GatedChip.tsx`, rule in `lib/gate-view.ts`), which `DispatchButton` and
  the toolbar Orchestrate control both compose (bug-13, bug-16, #272); the other blocks keep swallowing it. The plan-review rung (`planReviewBlock`, after
  in-review) is the one that changes the button rather than disabling it, and only on the card: given `onReview`, it draws `Review plan`, which opens the item
  (#367) — never while the unvetted rung speaks, since approving a plan does not vet it. That modal has two mounts, `BoardView`'s and `ArchiveView`'s, and an
  absent callback draws no control, so both pass `onApproved`, `onLifted` and `onCleared` — a plan-review bug aged into Archive is approved there (#848) — and
  only the
  Board passes `onReleased`; `test/items/archive.test.tsx` fails a mount missing a prop the other passes, save its listed exceptions. Why:
  [invariants.md](docs/subsystems/invariants.md#environment-level-blocks-hide-the-dispatch-control-per-item-ones-disable-it)
- **Run ▾ on a Jira card is never hidden for the dashboard's sake: Copy prompt is its second exit, and only Start hides.** `JiraRunMenu`
  (`components/jira/JiraRunMenu.tsx`) is one component for the card's marker row and the Detail frame's head (and, for a failed pipeline, the Delivery tab's next row), and it reads `runChipState` (`lib/jira-actions.ts`)
  alone: `no-repo` draws a dashed chip that opens nothing, `unread` (the stored settings are not known) the same dashed chip titled with the reason, a `live` key (a `starting` reservation, or a live `run` link on it that does not yield — `runYields`, `shared/jira-sessions.ts`) a disabled one titled by `runBlockTitle`, anything else a `Popover` — and with agents off it still draws and still
  opens, because the launch sheet's `Copy prompt` needs no dashboard. `JiraLaunchSheet` asks `projectDispatchGate` and draws `Start` only on a `disabled` or
  `enabled` answer, never on `hidden`, and draws none before the agents status has landed; `Copy prompt` waits on the preview and a clipboard and on nothing
  else. Do not hide `Run ▾` on `BM_AGENTS` off to match the Board's buttons. Why:
  [invariants.md](docs/subsystems/invariants.md#run--on-a-jira-card-is-never-hidden-for-the-dashboards-sake)
- **A Jira surface reads the stored settings through `useJiraContext().config`, one of three states, and `data` does not carry them.** `boards`, `repos`,
  `repoDefaults`, `projects`, `skills` and `builtinModels` are stripped from the hook's `data` type (`JiraFacts`, `client/src/lib/jira-config.ts`);
  `jiraConfig(status, error)` is `loading`, `unreadable` with a reason, or `ready` with the fields, so the compiler refuses a read that skipped the check — never
  cast past it or read the raw `JiraContext`. `loading` and `unreadable` never draw a "none stored" sentence (`No boards yet`, `no repository mapped`, `deleted
  skill`, …) and `unreadable` offers no write; the sentence is `jiraUnreadLine`, a Setup card's row is `JiraConfigRow`, and `runLabel` takes `null` for skills not
  known (`knownSkills`). A surface that holds typed text (the Skills and Repositories cards, `JiraLaunchSheet`) reads `useLastReadConfig` instead: while
  `stale` is set it goes on drawing the last read settings under that sentence, every control that writes is disabled and no text field is (#1025). A new
  surface gets a row in `test/jira/jira-config-states.test.tsx`. Why:
  [invariants.md](docs/subsystems/invariants.md#a-jira-surface-reads-the-stored-settings-as-one-of-three-states-never-as-empty)
- **The review button is the MR's, not Run ▾'s: `JiraRunMenu` never offers `review`, and the Delivery tab's next row opens the launch sheet already set.**
  The review split (`ReviewSplit`, `ReviewWhy` and `reviewGate`, `components/jira/ReviewRow.tsx`) draws in `NextRow`'s `request`/`fix` branch on EACH
  expanded target row whose lead MR is open, not on one lead for the ticket, and only where `reviewRowText` has a sentence, which opens `Review · ` and never
  names the bot — absent for `reviewing`, `clean`, `unknown` and an unread review. Its button is HIDDEN, not disabled, where it can never work (no candidate repo,
  agents off or not yet answered, no `onReview`) and DISABLED while `reviewGate` holds. `reviewGate` asks where a session IS and answers
  `{ name, where, kind }`: a link is LOCATED when the sessions payload is `reachable && rowsAt !== null` and its row carries both `gitBranch` and `projectPath`,
  and then only the row decides (on the MR's source branch in a candidate, whatever its status, is `branch`; elsewhere it blocks nothing; "in a candidate" is any
  of the folders the payload's `folders` lists for the row's path, or for the link's `repo` — the server's `sessionFolders`, the list dispatch tests too); an unlocated `run` link on the key, a `starting` entry, a `live` entry that no open `run` link on the key accounts for, and a live `review` link on the key (trigger-only or not,
  located or not) are `ticket`; an unlocated link storing the MR's branch in a candidate, or whose `working`/`question` row is on it in one, is `branch`; `ticket` wins. A `ticket` gate disables the button — in
  the dashed skin, titled with `reviewGateText`, and pointing (`aria-describedby`) at a reason line under the row, since a disabled ink split draws like an
  enabled one — but a `branch` gate on a `Request review` row leaves it ENABLED as a trigger-only review (the reason line says it only posts the trigger), and
  a counted zero `GitlabMr.changes.files` disables `Request review` and every skill with `reviewChangesBlock`'s `!<iid> has no changes yet` line (`Fix review`
  is not changes-gated; `changes === null` blocks nothing); dispatch's 409s stay the authority for what the client cannot see. The click calls the row's
  `onReview`, threaded `JiraDeliveryTab` → `JiraTicketBody` → the modal or the ticket page's frame to `JiraView`'s launch state, and dispatches nothing
  itself. The sheet in review mode (`review` prop) shows ONE pressed tile (`Fix review` / `Request review`), offers only the MR's candidate repos
  (`GitlabProjectView.repos`, not every path the project maps), and locks the branch to `continue` on the MR's source branch (`useBranchState`'s `locked`, so
  the preview, Copy and Start carry one choice) — or, for the trigger-only tile (`trigger only · mr-review-loop on !<iid>`), to `none` (`noCheckout`,
  outranking `locked`; the section reads `No checkout — posts the review trigger only` and the prompt box is read-only); the MR and half ride the preview's
  query and Start's body, and a 409 carrying `half: 'trigger'` switches the open sheet to the trigger-only tile, drops any edit and re-previews. With at least
  one review skill the split gains a `More reviewers` chevron half (the `Chevron` mark, never a text triangle) that opens `ReviewMenu`'s `Review menu` — the
  bot row, which is the left half's own action and marked `default`, then the skills — and every other expanded target whose lead MR is open draws a ghost
  `Review ▾` (`Review with a skill`, skills only, never a bot row: a bot dispatch needs a half) after its `Open session`, `Run ▾` or GitLab chip, or alone
  where the row drew nothing; under a `ticket` gate the chevron, the ghost and every skill row are held by `reviewGate`, the ghost's reason tail reading
  `Review waits…` (`reviewBlockedTail`); under a `branch` gate on a `Request review` row the split's two halves stay enabled (the bot row in the menu is the
  trigger-only review; a `Fix review` row stays disabled under a `branch` gate) while each skill row and the ghost are drawn disabled under the gate's sentence
  (`reviewTriggerTail`). The `Fix review` half under a live review link turns into `Open session` only for a link that is not `triggerOnly` (`liveReviewLink`),
  and a trigger link's label is `Request review · trigger only` (`runLabel`). A skill row opens the sheet with `review={{ skill, mr, repos }}`: ONE pressed
  tile named for the skill (sub-line `on !<iid> · <source branch>`), the same branch lock and repos, and the five `mr` values riding the query and the body;
  `Run ▾` and the sheet's `A skill` tile list run skills only. Every sentence is `lib/review-copy.ts`'s and the state is `shared/review.ts`'s, derived at draw
  time against `now`, so the step, the row, the chip and the `Review open` filter cannot word one MR two ways. A step's `Ignore` is this browser's alone, in
  `hooks/useIgnoredSteps.ts` (`backlog-manager.jira-ignored-steps`, keyed by MR and pruned against the ticket's MRs). Why:
  [invariants.md](docs/subsystems/invariants.md#the-review-button-belongs-to-the-mr-never-to-run)
- **A crashed run renders as crashed, never as nothing.** Badges, card live strips and `runClaimBlock` stay freshness-based and say nothing the payload does
  not carry; the Runs page reads the same payload without that gate (bug-29): `MergedRun.live` is the data
  authority, `MergedRun.isLive` the presentation gate; both status badges read `crashed` through `runStatusChip` (`lib/run-stage.ts`), never from `authority`,
  and the dot beside each reads `runDotTone` (same file). A crashed run is a **Live sheet row** and never a History one — which sheet a row is in is
  `splitLive`'s call on `running`/`paused` presence, freshness deliberately excluded — and its three readings (`no heartbeat for <age>`,
  `last reported <id> at <stage>` or `all items at rest`, `watchdogClause`) travel in one element or the row says less than the strip it replaced. `crashed` is
  **not** a sixth `RunStatus`. Why: [invariants.md](docs/subsystems/invariants.md#a-crashed-run-renders-as-crashed-never-as-nothing)
- **`useOrchestratorRuns` polls while any run is `running`, fresh or not** — and, since task-48, while any REMOTE run is `running`, which is the only way this
  machine sees another's progress, and, since multi-dashboard, while `remoteStarting` is non-empty, so a `Starting on <machine>` row disappears when its entry
  clears and not when something else wakes the poll — through the same single coalesced request, never a second one in flight. With nothing live it reads on
  mount and focus only, except under an open Runs › Watchdog (#851): `WatchdogMonitor` calls `onRunsStale` (`refresh`) once per landed watchdog status that is
  not `armed` or watches an id no `running` run accounts for — keyed on the status alone, never on `runs`, or an unlisted id loops. The runs route is what arms
  the sweeper for a terminal-started run; `GET /api/agents/watchdog` must not. Why:
  [invariants.md](docs/subsystems/invariants.md#a-crashed-run-renders-as-crashed-never-as-nothing)
- **The board offers a hand resume exactly when the watchdog will not spawn one — absent a stop request, which suppresses both sides — and that is one
  function, not two agreeing expressions.** `watchdogStoodDown`
  (`shared/agent.ts`) is read by `watchdog.service.ts`'s `visit()` and by whichever surface offers the click — `RunStrip` until task-37, NOTHING in between, and
  `RunControls` from task-38, which is ONE reader for both surfaces that offer it (the Runs detail head and the Watchdog page's rows draw the same component, so
  `WatchdogMonitor` must never call the predicate itself). `test/watchdog/watchdog-coupling.test.tsx`'s reader list is an exact set for that reason. Its three inputs
  `spawningEnabled()`, `watchdogExhausted` (`attempts >= maxAttempts`) and bug-35's `watchdogFailing` (`consecutiveFailures >= maxAttempts`) are single
  implementations too, all three DERIVED and never stored; `failing` is a REQUIRED property with no default, so a caller cannot opt out of the third and put
  the board back to offering Resume while the sweeper still spawns. Pinned by
  `test/watchdog/watchdog-coupling.test.tsx` and `test/watchdog/watchdog-sweep.test.ts` driving both sides from one table of hand-checked verdicts. A usage-limit
  hold is deliberately NOT an input: the sweeper defers its spawn rather than standing down, so the board offers no Resume under a hold; the Runs band's `warn`
  pill (`usageHoldChipText`/`usageHoldChipTitle`, `lib/usage-hold.ts`, off `useOrchestratorRuns`' `usageHold`, dropped by the render's own clock) says why — the
  hold of the account new launches run on, else of a crashed run the last sweep kept back on another (`heldElsewhere`). Why:
  [invariants.md](docs/subsystems/invariants.md#the-resume-coupling-the-board-offers-a-hand-resume-exactly-when-the-sweeper-will-not)
- **The launch sheet's model/effort pickers seed from Settings, never the last launch** (`dispatchDefaultModel` / `dispatchDefaultEffort` in
  `client/src/lib/settings.ts`, clamped against `MODELS`/`EFFORTS`). Permission mode has no stored default — it comes from `plan.defaultMode`, clamped to the
  ceiling of the machine Run on picks (`useRunOn`'s `ceiling`: Home's own, or a remote offer's `maxPermission`, `null` reading as `plan`), and only in render, so
  going back to Home gives the pick back. The execute sheet's Finish picker seeds the same way from `executeDefaultFinish` (clamped by `pickOne` over `EXECUTE_FINISHES`), and its Base
  select seeds to the literal `main` every open — a base is never stored. The JIRA launch sheet narrows this one step, never toward the last launch: its model and
  effort seed from the current action's stored pair (a skill's own, or `builtinModels` for a built-in), else Settings. Why:
  [invariants.md](docs/subsystems/invariants.md#launch-sheet-modeleffort-pickers-seed-from-settings-never-the-last-launch)
- **"Queue wait is not work."** `itemDurationMs` (`client/src/lib/run-time.ts`) is the one implementation of "how long did this item take"; machine time
  (`runStageTotals`) excludes `pending` too; `MACHINE_STAGES` is the closed list of what counts. Why:
  [invariants.md](docs/subsystems/invariants.md#queue-wait-is-not-work)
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
