# The board (client)

A React SPA in five sections behind a side rail — Files, GitHub, Jira, Runs, Settings — each page its own lazy chunk, Files and GitHub drawn only while a
registered project has that source, Jira only on a machine whose server says it is configured ([jira.md](jira.md) has its client half). The server returns whole
corpora, so most of what appears on screen is decided here: whether an item is groomed, whether it belongs on the Board or in Archive, how long an item's work
took, what a run cost. Those derivations live in `client/src/lib/` as one implementation each, so two surfaces cannot disagree about the same item.

The look is not decided here. [`.claude/DESIGN.md`](../../.claude/DESIGN.md) is the visual language — §1–7 the system, §8 how this board applies it, one
subsection per surface — and every component cites its subsection in a header comment. This document is the mechanism: what each surface is made of, what it
reads, and which file owns each decision.

## Mechanism

### The rail

Files / GitHub / Jira / Runs / Settings, a plain section switch, with one rule drawn above Settings. `SECTIONS` in `client/src/lib/sections.ts` is the one
runtime list of them — it lived in `SideRail.tsx` until the rail gained a `useSettings` read and the two files closed an import cycle — and the rail keeps only
the LABELS, as a `Record<Section, string>`, so a section added to the list cannot ship without one. `resolveLegacySection` (`client/src/lib/source-page.ts`)
maps a stored value that names no section — the root `board` and `archive` from before the source rows, the older `'projects'`, a hand-edited value — onto a
PROVISIONAL GitHub, remembering the page a `board`/`archive` meant, and the shell settles it on the first projects answer, so an upgrade never opens on a blank
main area.

One URL beats both the stored section and `landing` (#328): `readDeepLink` (`client/src/lib/deep-link.ts`) reads `section`, `runs=history|watchdog|settings`
only beside `section=runs`, `settings=general|dashboards` (`local`/`shared` read as `general`) only beside `section=settings`, and
`github=board|prs|archive|settings` only beside `section=github`, and ignores anything it does not recognise, so a bad link opens the app as a plain load does —
an old `?section=board` included, since it names no section. Lookout's Orchestrator tile opens `/?section=runs&runs=history` and its Open PRs tile
`/?section=github&github=prs`. `App` reads it once, in a `useState` initializer for the no-flash reason, records the section as a rail click would and strips
the parameters with `history.replaceState`, so a reload reopens where the reader has gone since. One pair is kept rather than stripped (#580): `ticket=<KEY>`
beside `section=jira`, valid only as that pair and only when `isJiraKey` passes, is the Jira ticket page's address, so `App` opens that page from it and keeps
the pair in the bar while the page is on screen; a `ticket=` that is not half of a valid pair is stripped. How the address follows the page is
[jira.md](jira.md#the-client-phase-2-the-modals-controls-phase-3)'s.

`jira`, `files` and `github` are members of `SECTIONS` unconditionally, because `resolveLegacySection` runs in a `useState` initializer before `GET /api/jira`
or `GET /api/projects` has answered; whether a row is drawn is the shell's alone — Jira's row only on a machine whose server says it is configured, a source row
only while a registered project has that source (`ProjectsProvider`, `lib/sources.ts`). `App` moves nothing while an answer is unknown (its section moves are
decided by `nextShellMove`, `client/src/lib/shell-section.ts`, #739); a provisional landing settles once, and a legacy `Opens on` pin is rewritten on its own
effect, keyed on the provider's `legacyLanding`, so a deep link or an early click that ends the provisional section never leaves the pin unsettled (#399). Until
a provisional landing settles the well draws the section's loading shape, so a files-only machine never flashes a GitHub board. The mechanism and every edge is
[the rule file](../../.claude/rules/board.md) (the Jira section and source-row bullets); the reasons are [the Jira
section](invariants.md#the-jira-sections-five-pages-are-switched-by-the-rails-tree-and-the-section-is-drawn-only-when-configured) and [the source
rows](invariants.md#a-source-row-is-drawn-only-while-a-registered-project-has-that-source-and-its-pages-are-switched-by-the-rails-tree) in invariants.md.

A section that fails to render does not take the rail with it (#270). The lazy sections sit inside `SectionBoundary`
(`client/src/components/SectionBoundary.tsx`), keyed by view (`files:board`, `github:settings`, `runs`, …) so a crash on one source page does not follow the
reader to its sibling; it draws `this section failed to load` and a reload button in the well, and switching views clears it. So does switching pages inside
Runs, Jira or Settings, which share one view (#883): `App` hands the boundary the page on screen as `resetKey`, a prop and not a second React key, because a key
would remount a healthy Jira section on every page switch and drop its open modal. Its common cause — a rebuild
deleting the chunk an open tab asks for next — rarely gets that far: `installPreloadReload` (`client/src/lib/preload-reload.ts`, installed in `main.tsx`)
answers Vite's `vite:preloadError` with one page reload, and a second failure within `RELOAD_GUARD_MS` of it (a timestamp in `sessionStorage`) is left to the
boundary instead, so a chunk a reload cannot bring back never loops.

The wordmark's cursor blinks while a run on this machine is working (`.claude/DESIGN.md` §8.0). The answer is `runsWorking` (`client/src/lib/run-pulse.ts`: a
`starting` entry, or a local run `running` and not `isCrashed`). There is ONE `useOrchestratorRuns()` per tab, called by `OrchestratorRunsProvider`
(`hooks/OrchestratorRunsContext.tsx`, mounted in `App` above `AppShell`); the shell and the four views that read the run payload (Board, Archive, GitHub › PRs,
Runs) take it through `useOrchestratorRunsContext()`. The provider's `working` is `undefined` until the first answer, so the cursor is solid then and on a
crashed run, and a view switch — Settings included — loses nothing.

Every section has a sub-nav tree under its row, all five drawn by one component, `RailTree`, because the markup carries three details that must not drift — the
`rail-sub`/`rail-sublink` classes, `aria-current="true"` rather than `"page"`, and closing the phone menu on a pick. In every case the tree is the **only**
control that switches between the views — there is no in-page switch at any width (`.claude/DESIGN.md` §8.0); Settings' band switch is the one exception (spec
§3, below).

The trees differ in where their value lives, and the difference is not arbitrary. Runs' mode goes through `useRunsMode`, a module-level value every mounted
reader subscribes to, because the rail is not its only writer — the Watchdog page's own rows jump back to History with a run selected, and the Settings watchdog
card's `Live view` link opens Watchdog — and a second copy would let the rail and the page look at different views; `lib/runs-mode.ts` stays the one home of the
key, the member list and the guard. Settings' scope is a field on the settings object instead, because both of its readers already sit inside `SettingsProvider`
and nothing outside Settings writes it. Jira's page (`useJiraPage`) and the source rows' pages (`useFilesPage`/`useGithubPage`) take Runs' road for Runs'
reason: Setup's `Open board`, the empty board's `Open Setup` and the Sources card's `Open`, `GitHub page` and `Jira setup` land on a page too, through
`onOpenJiraPage` / `onOpenGithubPage` / `onOpenFilesPage`, the tree's own pair (the page setter, then the shell's `change`) built once in `App` and handed down,
as the Settings watchdog card's `Live
view` is `onOpenWatchdog`. Every one of these stores is a `persistedStore` (`client/src/hooks/persistedStore.ts`), the one home of the subscribe, read and write
they share.

The rail's last element is the version chip with its What's new drawer ([releases.md](releases.md)); the shell owns the read, the dot and the drawer. The chip
shares the rail's foot card (`.rail-foot`) with `API connected` or `API unreachable`, read in `AppShell` from the shell's one `useTrackers` answer with no
poller of its own.

The rail's pending counts (restyle spec §4.9a, per page since `docs/superpowers/specs/2026-11-16-rail-pending-counts-design.md`) are built by `railCounts`
(`lib/rail-counts.ts`) from four inputs: the PRs payload and `liveCount` handed down from `App` as `counts`, `useJiraNeedsYou`, which `SideRail` reads itself
because `JiraSessionsProvider` mounts inside the shell's own return and a read above it would get the context's empty default, and the Jira status payload's
mentions summary. Each lands as a `Pill` on the sub-row of the page that holds the items — GitHub › PRs, Runs › History, Jira › Sessions, Jira › Mentions — and
the section's top row draws `sectionTotal`, their sum, as an `aria-hidden` span while its tree is drawn so no count is announced twice. Zero draws no pill. The
two Jira pills are buttons; the top row's sum keeps a click only while exactly one page counts.

The Jira › Sessions count is the Needs-you count (Jira sessions spec §7.4, C4): `useJiraNeedsYou` reads the shell's one sessions answer —
`JiraSessionsProvider`, hoisted out of `JiraView` into `App`'s shell around the rail AND the section, with `enabled` = Jira configured (no poll and no badge
otherwise) and `open` = Jira is the current section, so with the section closed the request carries no `open=1` — and counts `needsYouCount`
(`lib/jira-list.ts`): plan, permission, reply and answer across EVERY linked ticket, not the picked board's, each session once, by `sessionId`, even when it is
linked to two tickets. While the dashboard is unreachable (`reachable: false`, every live link reads Lost contact) or a read fails, the hook keeps the last
count it was sure of. The count is a `button.rail-count` beside the Sessions sub-row's button, inside that item's `.rail-group` — never nested in the row's
button (a button in a button is invalid, and the row must still just open Jira); its click sets the Jira page to `sessions` and the filters to `{ chip:
'needs-you', allTickets: true }`, then `change('jira')`, so the Sessions page it lands on shows every session it counted; it never touches the Board page's
view.

Below 700 px the rail is a bar across the top with a menu, and every tree stands open inside it. `useNarrow` (`client/src/hooks/useNarrow.ts`) is the one place
JavaScript knows that breakpoint; everything else reads it from there or from a media query.

### Primitives

`client/src/components/ui/` holds the patterns more than one surface draws. Each is one component owning one class family, declared once inside `styles.css`'s
`/* ── ui primitives` block: page CSS lays a primitive out — grid, gap, width — and never restates its look, which is the same rule `lib/` follows for
derivations and for the same reason. A surface that needs a variant adds a prop, never a second family. `test/guards/design-guards.test.ts`'s guard 7 enforces
it — it pins the family list, the block's two delimiters, and that no selector outside the block starts with a family name. The components, their props and
their composers are the directory itself; `.claude/DESIGN.md` §8 names the surfaces that draw each.

`label` and `title` are separate props on both overlay shells (`Modal`, `FormSheet`) because a dialog's accessible name and its visible title are different
strings on every surface that draws one, and `title` is a node — a name cannot be derived from it.

Two entries differ from the design spec's §12.2 table on purpose, and both are code's reading rather than the spec's: `StageBars` draws its own stacked bar
rather than composing `ProgressRow` (the spec listed it as a composer), and `NumberField` has composers that table does not list, in two modes. **Ladder** mode
is `−` / `+` over fixed rungs with the value as text and no textbox: the watchdog card's three policy values, the `Fix loops` value in Settings
(`OrchestratorGroup`) and on the launch sheet (`ModesStep`), and the Backlog tick card's other numbers. **Free** mode is a typed number: the tick card's usage
percentage and the Dashboards page's Suggest card threshold. It was once kept with no composer at all, because
the family is part of the 36 px control set guard 7 pins, and because a numeric row was the next Settings addition's obvious control — which is what the
Suggest card's threshold (1–100 %, #340) turned out to be, and why `disabled` joined its props: a card whose save is in flight must not take a
new figure (a refused save disables nothing — the field re-mounts on the stored value and the refusal shows under it). The card rounds and clamps what was typed
into `DASHBOARD_THRESHOLD_LIMITS` before it posts, because the route refuses `150` and `79.5` rather than repairing them (#935). A blur that leaves the box empty or
non-numeric commits nothing and re-seeds it (#588).

Three components sit in `ui/` without being `.ui-*` families, on purpose: `Fact` (hoisted out of `ItemModal`) and `SettingsRow`/`SettingsGroup` (promoted from
`settings/`) moved in Jira phase 2 because a second surface now draws each — the Jira Detail dialog's facts column, the Jira Setup page's cards — and a
component only one directory can import is the drift the one-home rule exists to stop. Their CLASSES did not move: `.item-fact*` and `.set-*` were never `.ui-*`
families, they sit outside the ui primitives block, and guard 7 does not pin them, because the hoist moved the components and left their CSS byte-for-byte where
both surfaces already read it. `LiveStrip` followed for the same reason in Jira phase 5: it was `ItemCard`'s inline markup until the Jira card needed the same
band for a live session (the Jira board card has since traded it for `.ui-stripe` and a state line; the Sessions page's `JiraSessionCard` still draws it), and
the component owns the markup while `.board-card-live` stays the stylesheet's, declared once. `DeliveryTrack` (the GitLab connection) sits in `ui/` for the same
reason and with the same split: two surfaces draw it — the Detail's Delivery pane (full) and the List's Delivery cell (`compact`) — and its `.jira-dlv-*`
classes are the Jira stylesheet's. `GatedChip` draws `.ui-chip` and owns no family; its disabled half is `gateView` (`lib/gate-view.ts`).

Everything else page-shaped stays in its section's directory. `JiraChip` sits at the top level of `components/` beside `TrackerChip`, because the shell draws
it. `FilterBar` sits there, like `lib/view-keys.ts`, because more than one lazy chunk reads it (Board, Archive and the Jira board); `RunControls` sits there
too, though only the Runs chunk reads it. `FilterBar.tsx` is three components, not one — the band's filter-and-sort track (`FilterBar`), one section of the
filter popover (`FilterSection`) and the `Project` section both pages draw (`ProjectPicks`) — the last two so that no page draws a section heading or a project
chip of its own. Its family is `.filter-bar*`, never `.ui-*`.

### Board

Drawn once per source: Files › Board and GitHub › Board are one `BoardView` with a required `source` prop. The index is cut by `narrowToSource` and the project
list by `projectsIn` (`lib/sources.ts`), hues stay keyed on the whole registry so a project keeps its colour on either page, and the project filter is stored
per source (`projectKey(source)`, `lib/view-keys.ts`). The warnings strip shows only the index errors `errorSource` routes to this source. An empty cut reads
`nothing registered yet` only when this source has no registered project; with one, it reads `no items yet` — a freshly connected repo with no open issues, or
an empty files store — since the rail draws the row because that project is registered. Archive has the same pair.

The band is titled with the scope (`All projects`, or the picked project's name, since the picker is behind a popover), then search, `FilterBar` (a `Filters`
popover holding the Project picks, the Status switch, the `Max points` limit and the `Awaiting review` toggle (#387), with `Clear all`; a `Sort by` popover,
each key arriving in its natural direction) and the Orchestrate chip, then four fixed columns (refactors/ideas/bugs/tasks). Out-of-scope has no Board column at all; it belongs to
Archive. A scored item's card leads its marker row with the score, `5 points`, in the Orchestrate sheet's words (`pointsText`); an unscored one says nothing.
`Max points` keeps items scored at or below the pick and hides unscored ones, by the sheet's own rule (`withinPoints`, `lib/orchestrate-draft.ts`), so a limit
empties Ideas and Refactoring. Like `Awaiting review` it is not persisted, and it does not carry over to the sheet's own limit.
A click on a card opens the **item modal** — `ItemModal` composing `Modal`: a facts column beside the item's rendered Markdown body, folding above it
under 700 px; for a tracker item (`BacklogItem.url` set, #497) the path fact links its `gh:<owner>/<repo>#<n>` to the issue's page. The body goes through
`renderMarkdown` (`client/src/lib/markdown.ts`), the sanitising `marked` configuration also used by the Jira issue modal: raw HTML never renders as markup — a
comment span renders as nothing, text around it in the same token renders as Markdown (a span holds no second opener, so a `-->` closes only the nearest `<!--`
before it and any other `<!--` stays as literal text, #419), and any other tag as escaped literal text, so `Promise<void>` survives in prose, and text marked
lexes inside an inline `<script>`/`<pre>` is escaped too (#350) — a link may name only `http`, `https` or `mailto` (or no scheme), and an image may name no
scheme at all, so the board makes no outbound fetch on a viewer's behalf.

A dispatch control — on the card and again in the modal — opens a launch sheet onto `../claude-agents-dashboard`. An execute's sheet adds a **Finish** picker
(`In place` / `PR`, seeded on every open from the `executeDefaultFinish` setting, never from the last launch) and, under PR, a **Base** select (the project's
local branches, seeded to the literal `main` and never stored; a failed branch fetch leaves `main` alone) and two Switches, `auto-merge` and `fix if it fails`
(seeded from `prAutoMergeDefault` and `prFixDefault` each time the finish becomes PR, cleared on leaving it; Fix is disabled, not hidden, while Auto-merge is
off, and turning Auto-merge off takes Fix with it). An **execute** sheet under PR draws a third Switch, `auto-merge if low-risk` (seeded from
`prLowRiskAutoMergeDefault`; shown checked and disabled while Auto-merge is on, and sent as `lowRiskAutoMerge` only when Auto-merge is off). A groom's sheet
draws the same rows seeded from `groomDefaultFinish`, but only for a groom run on home: a remote groom has no finish (the server 400s one, and its clause is
always the commit rule), so the rows wait for `useRunOn`'s `loading` to clear — until the offers answer `runOn` reads home, and a suggested remote landing a
moment later would take a Finish the person had already touched away. Below the editable body a read-only line shows the closing clause exactly as the server
will append it, tracking every control; `finish` is sent on every execute launch (and a home groom's), `base`, `autoMerge` and `fix` only under PR, and `fix`
only as `autoMerge && fix`. A capture sheet keeps its closing rule inside the editable text. An execute's or a groom's sheet on home also draws an **Open in**
Dashboard | Desktop `Segmented` when the plan carries `launchSurface` (home's dashboard said `desktopAvailable`), preselected from it — the dashboard's own
Shared default, never this board's Settings and never the last launch (the Jira launch sheet is the one exception: it seeds Open in, the repository and the
branch from the ticket's last linked session, resolved against live state — [jira.md](jira.md)) — and sends its pick as `surface`; a sheet that drew no control
sends no key. A remote pick hides it, and it waits for `useRunOn`'s `loading` the way a groom's Finish does. Under Desktop, permission mode, model, effort and
remote control are disabled, not hidden, beside a line saying the app uses its own, and the launch button reads `open in desktop`; the answer carries no session
id, so the sheet says `Opened in the desktop app` instead of linking to a session. The toolbar Orchestrate control opens `OrchestrateSheet`, which has two
sides, `Execute | Groom`. Groom is described under [Groom groups](#groom-groups); what follows is Execute, which it left as it was but for its list, now the
groomed items alone: three steps inside a `FormSheet`, with Start on the last one alone so it never sits under a scroll region whose length is the project's
queue. The sheet itself holds only `step`: the run's state, its three reads and Start are `hooks/useOrchestrateDraft.ts`'s, the derivations
`lib/orchestrate-draft.ts`'s, and each step is a presentational view under `board/orchestrate/` over the one `OrchestrateDraft` the hook returns (#306):

1. **Items.** Previews the queue, the open bugs and tasks that are groomed, and selects a subset of it (an ungroomed one is on the Groom side, and in no
   count here; an untouched sheet sends no `ids`, so one groomed before its turn still joins the run), flagging with an `uncommitted` chip every row whose
   file on disk is not the file at `main`, and a
   note that states only the fates actually present, each with its own count — absent from `main` is skipped in the run's own words (`not committed on main`),
   present-but-stale is gated and run on `main`'s bytes — read per row from the endpoint's `absent`, plus a `deselect uncommitted (N)` control. Fed once per
   sheet open, and again per base picked (#254 — every `main` here reads as the picked base), by `GET /api/items/uncommitted?base=`, rendering nothing at all on
   `known: false` or a failed/malformed answer, and deliberately changing no default: an untouched sheet still posts no `ids`. Every row shows its story
   points, `—` for an item nobody scored, and `max points` above the list shows and runs only the items up to the value picked. A hidden row is not in the run
   and keeps its tick for when the limit is lifted; an item without a score is hidden by every limit, because nobody can say it is under one. The line beside
   the picker counts the ticked rows and their points, and a second line says how many rows are hidden and why. With a limit set the sheet always posts `ids`.
   An item a session is grooming or executing is left out as well, limit or not, by the rule that disables its card's Run button (`splitInProgress` over
   `progressBlock`), and the hidden line counts it first: `3 hidden: 1 in progress, 2 above 5`. An untouched sheet still posts no `ids` for it, because the
   runner gates the same item itself. It keeps its tick, or its untick, for when it is released, and an unticked one makes the sheet post `ids`, so it cannot
   come back through a whole-queue run. An item on hold is listed, because it waits for the reader, but cannot be ticked, and its row says why; it is in no
   count and no request, and keeps its tick the same way (`splitHeld`). When every groomed bug and task is in progress the sheet says so in place of the list and
   refuses to go on, when all that is left is on hold it refuses with a sentence of its own, and with nothing groomed at all it says that and refuses too.
2. **Order.** Hand-orders that selection with ↑/↓ and a reset (`order: string[] | null`, `null` meaning queue order, reconciled against the live queue every
   render, never stored resolved). Under a points limit it lists only the items in the run, and says that a
   reset does not lift the limit. The screen says a `runner-fix:` item may still hoist above the chosen order, and that it cannot tell which.
3. **Modes.** Seven pickers — permission mode, model, effort, merge mode, question mode, fix loops per item, base branch. Five of the seven seed from Settings:
   model and effort off the same `dispatchDefaultModel` / `dispatchDefaultEffort` keys the launch sheet reads, merge mode, question mode and the fix loops (a
   stepper from 1 to 6, `orchestrateDefaultFixLoops`) off the three orchestrator defaults. The other two deliberately do not, for
   opposite reasons. Permission mode has no stored default and starts at `auto`, clamped down to whatever ceiling the picked machine's dashboard reports (#884).
   **Base branch seeds from the literal `'main'`, never from Settings** (task-44): its three neighbours have permanently sensible values, while a base
   names one experiment's branch, so a stored one would outlive that experiment and silently send a later run onto a stale feature branch. Its options come from
   `GET /api/agents/branches`, fetched once per sheet open, falling back to `['main']` alone on any failure and never blocking a launch. Plus, in merge and PR
   mode (a PR run asks the classifier for the same merge at every item), a setup hint fed by `GET /api/agents/merge-check` when the project's and the user's
   settings files, taken together, do not allow every git merge command the run uses (it lists only the rules still missing; where a `deny` or `ask` rule
   stops the merge it names that rule and offers nothing to paste, #1027; when an older server never looked for one, or this one could not read a settings file, a note says so whatever it answered), and, for a non-`main` base, a note
   saying `main` will not be written. The merge-mode picker's option words come from `mergeModeOptionLabels` (`lib/merge-mode.ts`) and are **derived from the
   picked base** — `Merge to <base>` — so the control and that note are one statement rather than two that can disagree (bug-36). Settings, picking a default
   before any run and so before any base exists, names none: its three cards and the `ⓘ more` text that explains them share the short titles of
   `MERGE_MODE_TITLES` in the same file (`Merge into base`, `Leave branches`, `Open a PR`). The third option, `pr`, is **offered only for a `github`-source
   project**: the sheet takes a `source` prop that `BoardView` passes from the registered project's `ProjectSummary.source` — never off `items[0]`, which an
   empty queue does not have — and a `pr` Settings default (or a `pr` pick left over from another project) reads as `merge` on any project whose source is not
   `github`. Settings is pre-project, so it lists `pr` for every project and leaves the refusal to the sheet and to the server's 400.

**Run on, when more than one machine can take the launch.** `components/ui/RunOn.tsx` draws one toggle card per machine at the top of both the launch sheet and
Orchestrate step 3, and nothing below two machines, so a setup with no other entry is the sheet it always was, as is a files project with no
entry at Home's own address. A machine the server did not offer is drawn disabled with its reason in the card. `useRunOn(project, homeCeiling)` owns the state:
one `GET /api/dashboards/offers?project=` per sheet open (`useOffers`), the
pick held as `null` until a person clicks and otherwise derived from the offers (`defaultMachine` — the suggestion, else the first offered, else home), so a
sheet that opens before the answer lands is on home and moves to the suggestion when it arrives, and a person who has already clicked is never moved. A remote
pick LOCKS Finish and Merge mode to `pr` (the controls read as PR with the reason beside them) and narrows model and effort to the machine's lists and the
permission mode to that machine's `maxPermission` (none named reads as `plan`; the pick itself is kept, so going back to home restores it, #884), each select
keeping its "default" option first; a narrowed-away model or effort shows the Settings default (or the first listed) and switching back to home restores the
Settings default — not the person's pre-lock pick — while Finish and Merge are derived and come back for free. `''`, the "default", is never narrowed: it goes
out as no key on every machine, and the server fills a remote's model from that machine's list and sends no effort at all (final-review I4). The button reads
`Start on <label>`, and the request carries `machine` for every pick but Home, a second entry of this machine included — a home pick sends today's body, byte
for byte. A failed offers read with nothing
to show is home, with a warning note (`OFFERS_FAILED_TEXT`), because blocking a local launch on a fan-out to other machines would make the board's only launch
path depend on them. The launched panel's link goes to the machine the launch was sent to, recorded at the send: home (a second entry of this machine included)
through Settings' `linkBase` as `open in dashboard ↗`, a remote through its offer's `url` as `open in <label>'s dashboard ↗`, and a remote with no `url` shows
the session id and no link (#849). Jira's launch sheet has no picker: its Start stays home-only ([jira.md](jira.md)).

The item modal reads its body again whenever the item's `updated` moves (`useItemBody`, #884), keeping the text on screen until the new one lands: a different
text draws `the plan changed while this was open`, and a failed re-read keeps the old text under a line saying it may be out of date. Nothing retries a failed
read while the item stays still, so both failures, that one and a first read with no text to show, draw `Read again`.

Both sheets, the item modal and the other overlays are on the Escape stack (`useDialogEscape`, called by `Modal` and `FormSheet`, and by `ReleasesDrawer` itself
since its shell is ui-kit's, #298); `ui/Confirm` (bug-53), `ui/Popover` and the Jira Skills card's inline editor join it while drawn without being dialogs. The
full list, the ranking and the reasons are [the rule file](../../.claude/rules/board.md) and
[invariants.md](invariants.md#escape-has-one-owner-and-the-topmost-dialog-is-the-only-one-that-closes).

### What leaves the Board

An open refactor, idea or bug nobody has touched inside the staleness window (30 days by default, `Settings → General → Board → Archive after`) leaves it for
Archive on its own. "Touched" is the `updated:` stamp every `start`/`stop` writes, falling back to the last commit that touched the item file, and to `created`
only when git can answer neither — that middle rung is there because a groom session which edits an item through the editor rather than through the CLI leaves
the frontmatter silent. The window is judged against a clock that ticks at least hourly and on window focus (`SLOW_CLOCK_MS`, `hooks/useNow.ts`), so a tab left
open for days still ages its items (#884).

So the first load after upgrading moves genuinely old, never-touched items off the Board. Nothing is lost: grooming one refreshes the stamp and it is back at
the next load. Three things outrank the arithmetic outright — an item a skill session is working right now, an item a live orchestrator run has
claimed, and an item on hold for a person — because none of them is neglected, whatever its own stamps say: a run writes `started:` inside its own worktree, so
the copy the board renders stays silent for the
whole run. Tasks are the exception and never leave — a task rotting for six weeks is a fact to look at, so it keeps its column and gains a `stale` marker
instead.

### Archive

Where those land, in four columns — refactoring, ideas, bugs, out of scope — grouped under sticky month subheaders, newest month first. The column is the
Board's own `BoardColumn` and the card its own `ItemCard`, not a second set: what differs is the fourth column, whose dot carries no type hue at all, because a
rejection is a verdict rather than a type. There is no Tasks column, because a task never leaves the Board to fill one. Its `FilterBar` has no sort half and a
`Filters` popover holding the Project picks alone — its contents are defined by staleness and rejection, not by status, so a status filter there would either do
nothing or contradict the surface. No card here ever paints a live strip — whatever put an item in Archive already took it off the Board a run could be holding
— which `ArchiveView` guarantees by handing `ItemCard` no run at all. A card opens the same item modal the Board opens. Archive is drawn once per source as well
(one `ArchiveView` taking the same `source` prop and `narrowToSource` cut).

Nothing in it is finished, and both halves come back by their own route — a stale item by dispatching a **groom**, which refreshes `updated:` and puts it back
on the Board at the next load; a rejected one by dispatching a **capture**, which files a _new_ item citing `from: <id>` and leaves the original rejected on the
record. (That id keeps whatever prefix it always had — a rejection moves a file, it never renames one.) As everywhere else, the board writes no item file; the
spawned session does.

### Runs

Four pages under one rail entry (History, Watchdog, Ticks, Settings). History and Watchdog read the one `useOrchestratorRuns` payload, so moving between them
adds no poller and neither owns a second copy of the run list (Watchdog does ask for that payload again, below); Ticks reads its own `/api/ticks` through
`useTicks` and joins nothing; Settings (`RunsSettings`)
polls nothing of its own. The layout and look of every page are `.claude/DESIGN.md` §8.

**History** — the section's default, and named for what a reader arrives looking for rather than for its contents, which are three parts present and one part
past. Its band counts all three states at once (`3 live · 1 starting · 28 past`) and carries the project select and the four-step range control (`RUN_RANGES`,
`lib/run-range.ts`, calendar-aligned windows on a run's `startedAt`, read in the shared time zone since #241), which scopes the figures, both lists and the wide
cell together. While the payload carries a future `usageHold` (#628) the band's right slot leads with a warn `Pill` — `Usage limit · held until 14:55`, `~`
before the clock when the reset was guessed, its title naming the source; it is the hold of the account new launches run on, or, when that one is free, of a
crashed run waiting on another account — and a 15 s `useNow` tick drops it once `until` passes, poll or no poll. Under the
band, the **figure strip** reads what `aggregateRuns` (`lib/run-stats.ts`) returns and nothing else; its sixth cell is `StageBars` — machine time by stage over
all seven `MACHINE_STAGES`, `—` for a stage never recorded, queue wait excluded — and the strip hides with the list when the range or project filter empties it.
Once the board is 1400 px or wider the strip stands as a 320 px rail on the right. The switch is a container query on `.runs-frame`, the measuring wrapper
History renders around itself — a media query cannot see the rail, the measure cap, the padding or `.shell`'s `zoom`, and the container cannot sit on `.wrap` or
`.main` because layout containment would make either the containing block for the fixed overlays rendered inside them. The 1280 px measure cap sits under the
threshold, so the rail appears only with content width set to full. Watchdog renders no wrapper.

- **The Live sheet** holds one row per run that is `running` or `paused`, plus one per `starting` entry. A starting row reads `starting… · <age>`, carries no
  controls and cannot be selected: there is no run file for the detail sheet to show. A remote orchestrate launch (`remoteStarting`) is a starting row of its
  own, `Starting on <machine>`, equally unselectable. A crashed run — `running`, heartbeat stale — is a two-line row carrying all three of its readings together
  (`no heartbeat for <age>`; `last reported <id> at <stage>` or `all items at rest`; the `watchdogClause` sentence), and it is always a Live row, never a
  History one: which sheet a row belongs to is `splitLive`'s call (`lib/runs-list.ts`) on `running`/`paused` presence, with freshness deliberately excluded. A
  **remote** run (task-48 — another machine's run on a tracker project, from the payload's `remote` array) follows the same rule and carries a neutral `remote`
  pill, in either sheet.
- **The History sheet** holds one row per finished run under day kickers, newest first, behind a counted `load more` in pages of 25 — a render decision over a
  corpus the client already holds whole, exactly as the staleness window is. A row **selects**; nothing opens, and there is no run modal anywhere in the app.
  A run that left items parked carries a second line, `4 parked · worktrees kept`, or `Resolving · 2 of 4 done` while a session works on them: text only,
  because the row is a button already and the press belongs to the detail it opens.
- **The detail sheet** shows the selected run whole. `RunControls` sit under the status pill: Pause, Cancel with its `Pausing after <id>` note, Stop beside both
  — and on a crashed run too, which is the run a person most needs to end — Resume for a paused run with Stop beside it (#305, drawn even when the environment
  ladder hides the Resume), and Resume for a crashed one exactly when `watchdogStoodDown` says the sweeper will not. Stop asks first (bug-53): the chip is
  replaced in place by `ui/Confirm` naming the item it abandons and saying the run cannot be resumed — or, with nothing in flight and items parked, that the
  parked items keep their worktree and branch — and only its `Stop run` sends the request; `Keep running` and Escape send nothing. While a Pause, Cancel or
  Resume is out, Stop and `Stop run` are held with that reason as their title, and the question closes only once the stop has gone out (#1043). A run with a
  stop on file drops to the `Stopping` reading and offers no control at all — no withdrawal, because the `--abort` session has already been spawned, and no Resume in any
  branch. When the run file carries a `prUrl` that passes `isPrUrl`, the sheet closes on `PR opened · <base> → <prTarget> · #<n>`, a link-out opened with
  `rel="noopener noreferrer"`. `mergeModeLabel`'s pill reads `PR mode` for an effective `pr` run and `branch mode (downgraded)` for a degraded one. Items the
  run let go of without working them (`ungroomed`, `skipped`; `isNotRun`, `shared/agent.ts`) are the exception to pipeline order: `notRunLast` moves them
  below the rest, receded, with a plain `not run` where the other rows read their span line, because at the top with a `queue 43s` they read as items still
  waiting their turn. On a LOCAL run's item with a session id while the dashboard has agents on, a closed `Subagents` disclosure (`SubagentDisclosure`, #611)
  follows, kept on an ended item as its post-mortem. The attention entries come last of all — an empty list is the common case and the chip row already carries
  its count, so the section earns the screen only when it has something in it. Selection is one run across both sheets: the first live run is selected on
  arrival, and with nothing live the newest History row is, so a reader lands on the current item's stage track with no second click. Every reading in the head,
  facts strip, notes and chip row is `runDetailModel` (`lib/run-detail.ts`, #271) — a pure function of the three tiers and one `now`, unit-tested without a
  render. The sheet's clock ticks each second for a fresh run, once a minute for a crashed one and not at all for a finished one; a crashed run needs it only
  for `last heartbeat`, which names its day once midnight has passed (#883), and its durations stay held at the heartbeat (`crashedNow`, `lib/run-time.ts`).
  For a remote run the sheet is read-only: `controls live on the machine that ran it` stands where `RunControls` would, nothing fetches `archive/run`,
  and a line under the items says the ones the run has not claimed yet are not visible from here. A LOCAL run of a tracker project that has claimed nothing yet
  says `Not visible from other machines: this run has not claimed an issue yet.` — `lib/remote-run.ts` holds these derivations, and
  `hooks/useProjectSources.ts` reads the project sources once on mount. A remote run's row and the `completed / queued` tile count over the queue length its
  claims publish (`queueTotalOf`); one from a driver too old to publish it reads `N of M claimed` on its Live card and
  `N / M claimed` on its History row (#1043), since M is then only what it has reached.
- **The parked block** (`ResolveParkedBlock`, #251) stands between the branch list and the items on an ended run of this machine that left items parked in a
  tracker project: each item with its reason and what a session would do with it, and one `Resolve parked` button that starts one `backlog-resolve` session for
  all of them ([skills.md](skills.md)). While that session is live the button is `Open session`, the head counts (`checking 4 items`, `3 questions are waiting
  for you`, `2 of 4 done`) and each row carries the session's own word on it. The button follows the dispatch gate `RunControls` follows; the items stay
  readable without it. The block and the row's marker appear and go together, since `parkedFor` (`lib/resolve-parked.ts`) answers for both.

Cost rides all three surfaces — the History row's foot line, the detail head's `$ · N turns · N sessions`, and each item's own line under its track — absent
rather than zeroed for a run that predates the recording. Empty states are `no runs yet` and `no runs in this range`, the figure strip hidden alongside the
second.

**Watchdog** — the sweeper's own page (`WatchdogMonitor`), the only surface that additionally mounts `useWatchdog()` live (`WatchdogGroup` on Runs ›
Settings mounts it with `live: false`). Its status band's `next check in 42s`
countdown is drawn in one place only (`stateLine`, `watchdog-state-line`), and its flat `Policy in Settings ›` chip opens Runs › Settings, where `WatchdogGroup`
is, through `onOpenWatchdogSettings` (built in `App`, threaded through `RunsView`), because the policy is read here and edited there; it is not drawn without
the callback (#588: it was an inert button). The Watching sheet annotates each `running` run from the sweeper's own set with the skew rendered rather than
hidden, a heartbeat meter against `RUN_STALE_MS`, and on a crashed row the Resume control (`RunControls`) drawn only when `watchdogStoodDown` allows; a row
jumps to History with that run selected. The page also keeps the runs payload it annotates current (#851): `useOrchestratorRuns` has no timer while nothing is
live, so each landed watchdog status that is not `armed`, or that watches an id no `running` run accounts for, asks for the runs once (`onRunsStale`, the shared
hook's `refresh`). That is one extra read per 15 s while idle, and per 5 s only while an unknown id is watched. A run started from a terminal is therefore on
the page within one idle poll with no focus event, and the same `GET /api/orchestrator/runs` arms the sweeper for it, which `GET /api/agents/watchdog` never
does. The other readers of the payload — Board, Archive, GitHub › PRs, History — still learn of such a run on focus.
The activity ledger names the day of an event that is not from today (`formatDatedClock`, #883), so the page's clock runs at a minute even while idle.
The activity ledger is the last `WATCHDOG_EVENT_CAP` events, held in the API process's memory and emptied by a restart,
which its subtitle says rather than buries.

**Ticks** — the tick breaker's page (`TickMonitor`, `RunsMode` `'ticks'`), reached only through the rail's tree. It mounts `useTicks({ live: true })` — the one
source, a 15 s poll while the page is open. Its `Policy in Settings ›` chip opens Runs › Settings, where the Backlog tick card is, through its one prop
`onOpenTickSettings` (`RunsView` passes its own mode setter, #883), and is not drawn without the callback, like the Watchdog page's twin: the threshold is
edited in Settings and a Reset is the only write here. Every stamp on the page — halted since, last tick, the caps line's `as of`, a strip cell's title, the
ledger — goes through `formatDatedClock`, which adds the weekday or the date once a stamp is not from today. The last-24-hours figure (`ticksLast24h`) is the
one reading that moves with no new payload, so the page's clock ticks at a minute; the policy figure reads `tick.json cannot be read — showing the default` when
the server answers
`source: "unreadable"`. A Projects sheet lists every project the server listed, halted first (`sortTickProjects`), each with a strip of its newest twelve ticks
(`tickStrip`), and a `Reset` button on a halted row. `streak`, `halted` and `haltedSince` arrive derived by the server (the rule is
`server/src/tick/tick-breaker.util.ts`, never recomputed in the browser), so a row prints a verdict rather than computing one. Reset is guarded twice, both in
the component: a ref-held in-flight set closes the button before the first POST settles, and each refusal is kept per project root from that call's own answer
(`reset` resolves to its error or `null`), so two Resets in flight each land under their own row whatever order they settle in (#808) — the hook-wide
`saveError` holds only the last one. A failed first read draws a notice, not an empty list, so a page that could not reach the server never says the breaker is
quiet; before the first read answers the page says `Loading the tick history…` instead, since a read still out is no outage (the Watchdog page splits its own
null `status` the same way).

### Settings

TWO pages, picked from the rail's tree and from the band's `General | Dashboards` `Segmented` (spec §3 of the app restyle; both write the one setting) —
`settingsScope` (`general | dashboards`) is the setting, `general` the default, and a stored `local` or `shared` reads as `general`. **The card is the scope**:
each card carries a `Pill` at `neutral` (`this browser` for what is in this browser's `localStorage`, `this machine` for what the API reads off the host), and
no card mixes the two. The band's sub-line says where each page saves only where it can say it truthfully — Dashboards `saved on this machine`, General names no
single place, because it holds both kinds of card. A setting about one product lives on that product's own page, not here: Runs › Settings (Orchestrator,
Orchestrator watchdog, Backlog tick, Orchestrator plugins), Jira › Setup › Launch defaults and GitHub › Settings. The rule and its reasoning: [the rule
file](../../.claude/rules/board.md), [invariants.md](invariants.md#settings-is-two-pages-the-card-is-the-scope).

General draws one readable `.set-col` at every width (spec §4.10; `.set-cols` survives on GitHub › Settings, Jira › Setup and Runs › Settings): Sources,
Display, Board, Dispatch, Time zone, Reviewer. The old Local and Shared pages merged into it (task-45 added `Trackers` under `Claude Agents`, multi-dashboard
put `Dashboards` between them, and `Dashboards` absorbed `Claude Agents`) until the machine list outgrew a card and became its own page. Runs › Settings is the
Runs section's fourth page (`RunsSettings`, runs mode `settings`) and holds the cards that govern what a run or the tick may do.

General's `Dispatch` card is the per-device half of what the old `Claude Agents` card mixed with a backend, and a page that promises a scope cannot carry one
that does. It holds the default model and effort every launch sheet seeds from, the dashboard link base and the `open dashboard ↗` link (which rides the
`Dashboard link` row it reads its href from, so the link sits beside the field supplying it), `Execute finish` (`executeDefaultFinish`), `Groom finish`
(`groomDefaultFinish`), `Auto-merge PRs` (`prAutoMergeDefault`), `Fix if it fails` (`prFixDefault`, disabled while the row above it is off, its stored value
left alone), `Auto-merge if low-risk` (`prLowRiskAutoMergeDefault`, never disabled by Auto-merge, since it is the alternative to it) and, only while Jira is
configured, `Jira default permission` (`jiraDefaultPermission`, the Jira launch sheet's Permissions seed — `Per action` or one mode for every action, capped by
the host's ceiling at launch, not here).

`Sources · this machine` (`SourcesGroup`) is the General report and is read-only by design, not by phase: one row per source (Files, GitHub, Jira, GitLab) plus
a `Last read` row when a read failed and an earlier answer is shown. Its foot reads `Last read <age> ago` (`Not read yet` before any answer), the oldest of the four
shell providers' latest answers — projects, trackers, Jira, GitLab — each stamped by its provider as it lands (`useAnsweredAt`, #588), never by the card, which
mounts when the page opens and would call a five-minute-old answer `0 s ago`; its `Read again` runs the three sweeps and re-reads every context. A project is
connected by committing `backlog/source.json`, so what the card offers instead of a button is the `backlog.mjs connect github <owner>/<repo>` command as
copyable text, with the repo read off that project's `origin` per request. It never shows the token — only whether one is set, and whose login it is. Its three
links — `Open` on the Files row, `GitHub page` and `Jira setup` — are the shell's pairs (`onOpenFilesPage`, `onOpenGithubPage`, `onOpenJiraPage`), each drawn
only while the section it opens is drawn — Files' and GitHub's while the rail's projects answer draws their row (`useProjectsContext().drawn`, not the tracker
counts, a separate fetch that can be out of step with it), Jira's while configured. The GitLab row has none. An empty list is not always none, so `serviceWord`
takes the reason one may be unread (#884): the Jira pill says `settings
unreadable` while `configUnreadable` is set, with the reason in the row's hint in place of `0 boards`, and the GitHub pill `marker unreadable` when no GitHub
repo is known but some project's `backlog/source.json` cannot be read. An unreadable registry is a 503, so GitHub's row is `unavailable` then. GitLab's pill
reads its server's `state` and counts nothing.

**Dashboards** is the one page that writes the machine list (`DashboardsPage`, drawn to `.claude/DESIGN.md` §8.6): the Suggest card, then `DashboardsList`
beside `DashboardDetail`, folding to one column at 1100 px. The detail also states, for a remote, its Board and the `BM_MACHINE_NAME` a claim's `host` must
equal. Home's detail also carries the dispatch status line (`DispatchStatus.tsx`, read by `useAgents`, so it draws even while the list has not loaded) and the
`Setting it up` steps while it is unhealthy. **Two reads, and neither waits on the other.** `useDashboards` reads the file once on mount (no poll, no focus
trigger: the file changes only when a person edits it) and every write — `POST /api/dashboards/entries`, `/entries/delete`, `/entries/enabled`, `/home`, `/settings` — answers the
whole fresh view, which the page draws rather than an optimistic copy. `useMachines` reads `GET /api/dashboards/machines` — health and usage per machine, up to
two outbound budgets on the server — on mount, on focus, every minute through `useRefreshing`, and at once after each write; the dots stay quiet and the meters
absent (`checking…`) until it answers, so a slow or dead remote can never hold the config. Its answer is matched to the list by machine id and its own order
ignored; a failed read keeps the previous answer. **Each machine but Home has a switch, and "off" is read from the view, never from the machines read**: a
machine that is off is missing from that answer, or still in one taken a moment before, so the page gives neither its health nor its usage to the dot, the meters
or the status line while the view says off, and says `checking…` after switching it on until the next answer holds it. Selection is page state, never stored. **A token is never on the page in any form**: the payload carries
`tokenSet` and the env var's name, and the fact says `✓ set` or `not set — needed only if that dashboard does not trust this machine` (a tailnet-trusting
dashboard takes a call with no token, so unset is the common case, not a fault); there is no field to type one into, because the env var is the only place the
server reads it from. Add and Edit open `DashboardSheet` (a `FormSheet`) rather than a form in place; Edit Home reads `GET /api/dashboards/accounts` once as it
opens and draws `Account` as a `Select` when the list holds two or more, or when an account is already picked: `Dashboard default · <name>` first, then each
account with its plan and usage, one with no login disabled and marked `no login` — still drawn selected when it is the stored pick. With no such list the field
stays the free-text label, and `Loading accounts…` stands there until the read answers. Save sends the id only when it changed, so every other field saves with
the dashboard down, and it clears a name typed before there was a pick once the select stands there. An entry whose Dashboard URL is Home's own is this machine
with another account: while the URL typed is Home's, its sheet draws the same select over Home's list (no Account field where Home's would be free text),
hides Board URL and Machine name, says `This machine: uses Home's token.`, and saves `accountId` the same way; the list gives it the `this machine` pill and
its detail shows Home's token line. In Run on it is a card of its own that locks nothing; Remove stays an inline `Confirm`. A same-name Add is held
at the sheet (the server treats it as an update), every box ticked is sent as no list, and an unavailable database (or a `dashboards.json` the import refused)
answers 503 on every write with nothing written — the refusal shows under the control that sent it, and a read that answers 503 draws the page's `Unavailable`
placeholder until it answers again
([invariants.md](invariants.md#the-dashboards-setting-has-exactly-one-writer-the-server-and-a-file-that-cannot-be-imported-is-never-replaced)). The deep link
`/?section=settings&settings=dashboards` lands on this page.

Daylight is the default theme and the first one listed (`THEMES` and `DEFAULT_SETTINGS.theme` in `lib/settings.ts`); Midnight, the default until 2026-10-14, is
second. The default only reaches a browser that has no valid stored theme: `clampSettings` keeps any theme it recognises, so anyone who had already picked
Midnight keeps it. `theme.css`'s `:root` block still holds Midnight's palette, which is why `index.html`'s pre-paint script stamps `data-theme="daylight"`
before its `try` — a fresh browser, a corrupt blob or blocked storage paints Daylight with no dark first frame.

Since #17 ([spec](../superpowers/specs/2026-09-22-tracker-sync-interval-design.md)) the sync interval is the one thing this board sets about a tracker, and
since the source-sections change it lives on **GitHub › Settings** (`GithubSettingsView`): a `Sync` card (`GithubSyncGroup`) with a `Segmented` pill per
`github` repo (`SYNC_INTERVALS`' keys, never a second list), and an `Access` card (`GithubAccessGroup`) that appears only when the token cannot read some repo,
or some repo's checks. It is a host card on a page outside Settings, which the scope rule allows: the control governs one source, so it lives in that source's
section ([invariants.md](invariants.md#a-sources-own-settings-page-may-hold-a-host-card)). The interval is how often THIS machine asks GitHub, so it is the
machine's, in the database's `trackerSync` collection. `useTrackers().saveInterval` posts `POST /api/trackers/sync` and refetches, so the pill shows the
server's value, never the one clicked: a 2xx puts the saved interval in the held payload, the refetch replaces it, and the pill is disabled until that refetch
has settled (#884). A write with no answer says `the server did not answer — the change may or may not be saved` and refetches too, so the next read decides. A refusal (turning a repo off under a live or paused run) keeps the old value selected and puts the server's sentence in
the row's hint — or shows `off`, when the refusal names it as the interval now stored because the server could not put the old one back (#1024) — until the next
pick for that repo or a read in which its interval has moved — not any read, which would wipe it within a second. A 5xx, or a refusal
whose body was lost on the way, refetches as well, because the change may have landed (#1024). Two checkouts of
one repo are one key, so both rows move.

Jira › Setup carries the GitLab twin (#527): a `GitLab` card (`GitlabSyncGroup`), one `Sync interval` row with the same pill. One row, not one per repo, because
the GitLab poller reads every mapped project in one sweep, so the cadence is the machine's, in the `gitlab-sync` setting. It draws nothing until there is a true
value to show — no answer yet, GitLab unconfigured, or a status with no `interval` (an older API). A pick posts `POST /api/gitlab/sync`, holds the pill disabled
until the post and the context's `refresh()` both settle, and shows the server's value, never the click; a refusal's sentence or `could not save — <message>`
replaces the hint until the next pick. A saved interval goes into the held payload at once (`confirmInterval`), as `saveInterval` does for a repo, so a
failed re-read cannot leave the old one drawn; and while an error stands, picking the drawn interval again posts it again (#1025).

The `Backlog tick` card (`TickGroup`, Runs › Settings) holds machine-wide controls (`this machine`; `Orchestrator` alone is `this browser`): three ladder
steppers over 1–10 (`NumberField` ladder mode) — failed ticks in a row that halt a project (`haltAfter`, default 3) and the two caps a tick job applies when its
prompt carries no flag (#378), **Plans awaiting review** (`maxPlans`, default 3) and **Open execute PRs** (`maxPrs`, default 2) — then **Five-hour usage cap**
(`maxUsage`, off by default, a Switch beside a free 1–100 `NumberField`: on posts `TICK_USAGE_LIMITS.default`, 80, off posts `null`; it rounds and clamps what
it posts because the server answers a `maxUsage` outside the range with a 400), **Largest item to execute** (`maxPoints`, off by default, a Switch beside a
ladder over the six scores: on posts `TICK_POINTS_DEFAULT`, 3, off posts `null`), and a Switch, **Auto-merge low-risk PRs** (`lowRiskAutoMerge`, default off);
each limit's hint names the `--max-plans` / `--max-prs` / `--max-usage` / `--max-points` flag that still wins (DESIGN.md §8.6 states the exception). Each pick
posts only its own
key to `settings/tick.json` through `POST /api/ticks/config`; it shows at once, so a second press starts from it, and the POST's own answer then redraws the
card; it mounts `useTicks({ live: false })`, so it
never polls. When the server reports `source: "unreadable"` all six are disabled and the first hint names the file, because every write would be a 409; a
refused save renders one red line under the controls while every value shown stays the one the server holds. A save with no answer says `The server did not
answer — the change may or may not be saved` instead and reads the setting again, as a 5xx does with
the server's own sentence, on this card and on the four below that save the same way (#1024).

The `Time zone` card (`TimeZoneGroup`, #241), on General: one `Select` over the platform's zones, its first option `Each browser's own (<this browser's zone>)`
— unset, `null` on the wire. It writes the `timezone` setting through `POST /api/settings/timezone`: the pick is drawn at once, then the POST's own canonical
answer. The value is
the zone EVERY reading on the board is drawn in — a run's clocks, the Runs list's day groups, the range windows, the tracker's and a machine's reset clocks,
Archive's month groups — so a phone, a laptop and a tailnet browser read one clock for one run. It is read once per page load by `TimeZoneProvider`;
`lib/time-zone.ts` is the one home of the zone math, and `test/guards/time-zone-guard.test.ts` refuses a `Date`'s local getters and setters and the locale
date/time formatters in every other client file.

The `Reviewer` card (`ReviewerGroup`) closes General, with the `this machine` pill: which model and effort review a change, `Same for all groups` or `Big and
small groups` (two pairs and the changed-line limit under which a group takes the small pair), and in both, last, `Max reviewers`: the most group reviewers one
review may run, empty for no limit. It reads and writes `settings/review.json` through `GET`/`POST
/api/settings/review` (`useReviewSetting`), saving on every change; the edit shows at once, saves go one POST at a time with edits made
meanwhile merged into one queued POST (the server writes in arrival order, bug #508), and a refused save puts the server's value back. Every edit posts the
whole config, so after a save with no answer the pickers are disabled until a read has shown what the server holds (#1024). A `fileError` answer draws a hint
that the file was ignored and the defaults are shown. The pickers are one component,
`ReviewerFields`, drawn here and in two launch sheets: the execute sheet when its finish is a PR (a groom's PR gets none) and the Orchestrate sheet's modes
step. Each sheet seeds them once from the saved setting (`useReviewPick`), reading it once per open — the execute sheet starts the read at its first PR finish
and keeps it across Finish flips (#534) — and on Home sends a `review` override only when the pick differs from that seed (`reviewOverride`,
`lib/agents.ts`) — never `review: null`, which the server refuses. A launch on another machine always carries the pick, untouched or not (#1043): that machine reads its own
`review.json`, so without it the reviewer there would not be the one the sheet shows. The two number fields commit only a value that
parses and report through one callback whether both drafts parse
(`onLimitValidChange`), so both sheets' Launch / Start stay disabled while either is drawn red rather than sending the last valid pick (#509); a field's
unmount reports it valid, so leaving PR or stepping back from the modes step unlocks the sheet, and so does picking `Same for all groups` when only the
small-group limit was red. The Runs detail sheet reads who reviewed a run as `Reviewer: …` (`reviewerLabel`,
`shared/agent.ts`) from the config the run recorded at `init`; a run recorded before the setting existed, or a value that fails `parseReviewConfig`, reads
`Reviewer: default`.

The `Orchestrator plugins` card (`HeadlessPluginsGroup`, #625), Runs › Settings: which plugins an orchestrator run's per-item sessions still load — a `Trim
plugins in orchestrator sessions` switch, the kept plugins as chips (`backlog-manager` first and locked, since the tool keeps it whatever the list says) and an
add field checked against `HEADLESS_PLUGIN_SHAPE` before anything is sent. It reads and writes `settings/headless.json` through `GET`/`POST
/api/settings/headless` (`useHeadlessSetting`); a change shows at once, and unlike the Reviewer's its controls are disabled while any save is out, and like the
Reviewer's after one with no answer until a read succeeds (#1024). An `unreadable` answer disables every control and draws the server's `error` (`<file>:
<reason>`, `BM_HEADLESS_FILE`'s path when set), because the server refuses to
write over it (409).

Settings writes to the server from its own cards and from two sync controls on a source's page: GitHub › Settings' sync picker (#17), Jira › Setup's `GitLab`
card (`POST /api/gitlab/sync`, #527; that page's Jira writes are in [jira.md](jira.md)), the `Backlog tick` card, the `Time zone` card (#241), the `Reviewer` card
(#507), the `Orchestrator plugins` card (#625), the Dashboards page's five `POST /api/dashboards/*` writes, and the watchdog card — four knobs in the `watchdog`
setting in MongoDB rather than in this browser, plus a `Live view` link that opens Runs › Watchdog through the same pair the rail's tree calls. Because it
writes, it can be refused: a rejected `POST /api/agents/watchdog/config` renders one red line in its own row directly under the control it was refused for,
while every knob goes back to the value the server actually holds. That is a separate hook field (`saveError`) from the failed-GET `error`, because a failed
read replaces the whole group and a failed write must not.

`contentWidth` is the one setting here whose effect is not drawn by a component at all: `fixed | full`, stamped on `<html>` as `data-width` pre-paint and by
`useSettings` (mechanism and the CSP-hash coupling: [the rule file](../../.claude/rules/board.md)). Every section renders in `wrap wide`, Settings included.

### A connected tracker

One shell-level chip and two item readings (task-45, [spec](../superpowers/specs/2026-09-17-tracker-backed-backlog-design.md) §5.5; the chip since #228,
[spec](../superpowers/specs/2026-09-28-tracker-header-strip-design.md)), all derived in `lib/tracker.ts` and merely rendered by the components:

- **The tracker status pill** (`TrackerChip`) is the connection's one freshness reading and belongs to the shell, not to a page: a poll is a fact about the
  whole tracker, so it is drawn once — in the strip above the well (`.topstrip`), or, below 700 px where the strip does not exist, in the phone bar through
  `SideRail`'s `chipSlot`; `App` builds the one element and hands it to exactly one of the two homes. It is drawn only while `hasTracker` finds a github row in
  `/api/trackers`. Tone is `serviceTone` (grey while no sync-on repo has been polled, amber while one is `rate-limited` or polled more than twice its interval
  ago, red when `githubDown`, green on time); its accessible name is `GitHub: on time|late|down`, or for a grey pill `sync off` (every repo off) or
  `not polled yet` (`serviceWord`, #884), no age. Clicking opens `TrackerPopover` (`ui/Popover`): `Sync
  now` (`POST /api/github/sweep`), a per-repo sync icon (`POST /api/github/sweep { repo }`), each repo's `polled 12 s ago` line and access sentence, or the
  `BM_GITHUB_TOKEN` note when no token is set. A row the server's running sweep still owes (`row.syncing`) reads `syncing…`, and while any does `Sync now` and
  every icon are disabled with the title `a sync is running` and `useTrackers` re-reads at its one-second floor, so the sweep lands row by row. Each repo runs
  on its own clock since #17, `syncCycleMs(interval)` — one `TRACKER_CYCLE_MS` per server tick the interval spans (`1m` is four, `5m` twenty), because the
  server restamps a slow repo on its n-th tick and every tick carries a sweep's length; `useTrackers` aims its re-read at each repo's stamp plus that cycle.
- **The card** gains an `untyped` marker (amber, like `stale` — both mark something a person must do before the board can be trusted), the assignee's login on
  the foot line (NOT on the live strip — it records who owns the issue, not who is working it right now; that is the claim's job), and a link-out to the issue
  that stops its click, and its Enter and Space, from opening the modal behind it — the same two-half guard `DispatchButton` uses.
- **The item modal** prints its project's `polled 12 s ago` line under the title, because the body it shows came out of the poller's cache rather than from
  GitHub on open — the one place a per-project poll age is still drawn, since it qualifies that one body.
- **Sync off** (#17). A repo this machine no longer syncs reads `futin/x · sync off · polled 3h ago` (or `· never polled`) in the modal and on the Sources
  card's GitHub row, an access reason still winning over it. Because the server refuses every write and spawn for it, the card's and modal's dispatch control is
  DISABLED with the server's sentence (`syncOffReason`, byte-equal to `syncOffBlock`, pinned on both sides) — carried on `DispatchButton`'s `runBlock`, never
  hidden, since it is a per-project block rather than an environment one — and so is the toolbar's Orchestrate chip, whose click re-asks nothing for this reason
  because no status refetch could clear it (both controls ride `GatedChip`'s one rule since #272).
- **The PRs page** (GitHub › PRs, [spec](../superpowers/specs/2026-10-29-source-sections-design.md) Goal 2, reshaped by [the fixes
  spec](../superpowers/specs/2026-10-30-prs-page-fixes-design.md); `.claude/DESIGN.md` §8.11 draws it). `PullRequestsView` lists every open pull request of the
  registered GitHub repos — forks and other authors included — as a List or Cards (`PrRow` under both; the layout is a per-device `Segmented`, `PR_LAYOUT_KEY`,
  an unknown or retired word reads as List). The List's `Show` filter is the page's state, so it survives a look at Cards and back (#1043); it is not stored
  across a reload, on purpose, as the Board's `Awaiting review` is not: a remembered filter would hide what became ready since. Its one read is
  `usePullRequests` (`GET /api/prs`, every 60 s after the last answer, plus mount and focus), mounted
  once by the shell's `PullRequestsProvider` and read through `usePullRequestsContext`: the server's PR cache has no timer, so with no GitHub project registered
  there are no PR reads at all. The same tick reads `GET /api/agents/pr-resolve` into `resolves`; only the PR read decides `error` and what `refresh` resolves.
  A repo the token cannot read (`forbidden`/`not-found`, `splitReach`) is handed to no layout and counted as `N repos hidden — no access` with a link to GitHub
  › Settings, whose `Access` card lists each with GitHub's `detail` and the token fix; a repo whose checks alone the token may not read is drawn with every PR's
  `checks` `unknown` and listed there under `Checks not readable`; a rate-limited or `error` repo is transient, keeps its rows and is said once below the list
  as `Can't read · <repo> — <detail>`, never as a row. Every row carries the same four-cell track (`PrTrack`, `trackCells`: Checks, Review, Base, Merge, first
  match winning per cell) so the two layouts cannot word one PR two ways. **The origin link** (` · session ↗`, `PrOrigin`; the stamp and its privacy rule are
  [skills.md](skills.md#the-pr-origin-stamp)): the server sends the parsed stamp only, and the page joins it with `useDashboards().view` through `resolveOrigin`
  (`shared/pr-origin.ts`) — the stamp's machine equals Home's `home.machine` → Home's `sessionUrl(settings.linkBase, id)` (Home's own agents URL is
  Docker-internal, as in `PrResolveLine`); else a remote whose `host` or `name` equals it → that dashboard's URL; no machine and no remote configured → Home.
  Anything else is the short session id as plain text, never a guessed link, because a wrong one opens another machine's session list. No URL is ever read from
  the PR body. **Merge merges at once**: no Confirm and no `confirming` key; the split's main half is `nextMove`'s answer and uses the repo's `defaultMethod`, a
  menu row the method it names. Failing checks block the half, but where GitHub reports the PR `unstable` (a red check nothing requires) the menu's merge rows
  stay live as `… anyway` (`canOverrideChecks`), red and never the row the menu opens on, and the Merge cell reads `can override`. A blocked half or row is
  `aria-disabled` with its reason (`mergeBlock`, `updateBlock`, `autoMergeBlock`) as title and
  `aria-describedby`; the split is `disabled` outright only while its PR's write runs (the page's in-flight set, keyed `<repo>#<number>`, `prKey`).
  `updateBlock` reads `conflicts` for a conflicting PR and never refuses a behind one on GitHub's `viewerCanUpdateBranch` alone, which answered false on a
  behind PR the token could update (claude-agents-dashboard#493): the write decides, and a real refusal comes back as the server's permission 502. **A merge is
  held, then folded** (`lib/pr-merge-flow.ts`). In flight, the row's tile is a spinner and its Merge cell reads `merging…`; on `merged` or `already-merged` the
  page keeps a `MergeRecord` and draws the row from it in place (`Merged into <base> · <method> · <age>`) until nothing is merging and the newest landing has
  been held `FOLD_MIN_HOLD_MS` (1.5 s), when the held rows fold into receipts (each repo keeping its newest `DEPARTED_KEEP`). A refused merge folds nothing;
  past `MERGE_ANSWER_CAP_MS` (30 s) the row stops saying `merging…` and the outcome line reads `no answer from GitHub yet — the next read shows whether it
  merged`. That cap aborts nothing, so a late answer is still honoured, until `sendJson`'s own deadline (`WRITE_FETCH_TIMEOUT_MS`) aborts the
  POST. A Merge answered `merged`/`already-merged` then syncs that PR's repo (#505): one
  `postSweep('github', <repo>)` before the page's own re-read, and on `ok` the shell's trackers `reload()`, so the merge's closed issues and the repo's other
  PRs are current without a press of Sync. No other outcome posts one; a refused sweep is silent; it does not go through `useSweep`, so the GitHub pill's
  spinner does not turn. **Refresh.** The band's `Refresh` chip, Cards' head icon and the List's repo chip are three controls on one state: `press(repo | null)`
  from `PullRequestsContext` calls `POST /api/prs/refresh` (`{repo?}`, `SameOriginPostGuard`-guarded, answering a fresh `PullRequestsPayload`; unnamed forces
  every repo past the cache's 60 s TTL, named forces one, `PullRequestsService.forceRefresh`), and `pressing` is the one slot each control reads its spin and
  words from, so none keeps a busy flag of its own. The route is a read, not a write; a refused press lands in `error` as `refresh failed — <error>`. A row's
  run warning (`prRunWarning`, while a live or paused run, a remote launch or a live claim is still working the branch) is a warn pill that leaves every action
  enabled. A write's outcome is one line (`outcomeLine`, or the server's refusal verbatim) held per `<repo>#<number>`; a non-merge write that left the list
  keeps a `#12 <outcome>` line, the newest three per repo. An update-branch's 202 marks the PR at the head SHA it was asked from (`UpdateMark`): the Base cell
  reads `updating…` while the mark is present, a read showing a new head drops it and says `branch updated`, and `UPDATING_MS` (30 s, `PR_UPDATING_MS` in
  `shared/types.ts`) later the page re-reads once and judges that answer — one the server answers from GitHub, because the update made the repo due at that
  moment. **Resolve conflicts** ([spec](../superpowers/specs/2026-11-17-pr-conflict-resolve-design.md), "The board") is the Merge menu's fourth row. The page
  reads `useAgents()` and hands every layout `gateFor` (`resolveGateFor`, `lib/pr-resolve.ts`): a `null` gate (status not landed) or a `hidden` one (an
  environment-level block: dispatch off, the dashboard unreachable, no `CLAUDE_BIN`, remote answers off, or no registered project mapping the repo) leaves the
  row out — the environment-level half of the hidden-versus-disabled rule — and a `disabled` or `enabled` one draws it. Its per-PR reasons are `resolveBlock`'s,
  in the route's own refusal order (sync off, the project's visibility, `fork — cannot push`, `mergeability pending`, `no conflicts`, `resolving…`, `resolved —
  waiting for GitHub`, then `prRunWarning`'s text); a stopped outcome is no block. `PrResolveLine` draws every state as a line of text in the why-line's look
  (`.prs-why`, `role="status"`), never a chip (#618): a 28 px chip right under the Merge split read as one more button.

**A claim control in the item modal (#225, #227).** `claimControl` (`lib/tracker.ts`) reads `BacklogItem.holder` and answers `'stop-release'` for a claim whose
session the board dispatched, live or stale (a `claude -p` waiting on a reply sends no heartbeat, so its age says nothing); `'release'` for any other live claim
that is not a run's; `'release-stale'` for one whose heartbeat is `CLAIM_STALE_MS` old or unparseable; and `null` for a files item, no holder, or a run-held
claim. `ClaimRelease` asks through `ui/Confirm` (the Release wording says a board-dispatched session waiting on a reply also looks stopped, the one thing the
server cannot see; the stale wording names the heartbeat age and host, and says a session still running is refused at its next heartbeat), posts `POST
/api/items/abort`, prints any refusal verbatim, and on success calls `onReleased` so the Board re-reads. It is drawn only where the modal is handed `onReleased`
— the Board; the card carries no claim reading to hang one on.

**Where a card's work is (multi-dashboard).** A card whose live claim names a remote host's `host`, or whose launch went to a remote and has not claimed yet,
carries a `Marker` of tone `machine` (`running on <machine>` / `Starting on <machine>`; `--ink3`: it names a place, not a problem). `lib/remote-starting.ts` is
the one home of the `Starting on` wording, so the card and the Runs page cannot word one launch three ways. `claimControl` treats a remote host's claim as a
board-dispatched one: `ClaimRelease` offers Stop & release, and the server routes the stop to that dashboard ([api.md](api.md#launching-on-another-machine)).

**A stale claim reads stale (#227).** The mapper still fills `started`/`phase` from any unreleased claim, so every reader that means "is somebody on this" asks
`claimReading` (`lib/tracker.ts`) — `'live' | 'stale' | null` by the reader's clock. A stale holder draws the card's live strip as `stale · no heartbeat <age> ·
<host>` in the stale queued band's muted pair (`liveBarFor`), ranks 2 and drops out of the Status filter's "In progress" (`liveRank`), and reads `stale claim`
in the item modal. It does NOT leave the board — `leavesBoard` is unchanged, because the release control lives on the Board and Archive has none. The clock's
own gate, `hasLive`, reads the rank UNAGED: a claim that is live now has to keep the clock running to be seen going stale. `progressBlock` lets dispatch through
over a stale hand claim — the spawned session's `start` retires it — and the Launch sheet says so (`staleTakeover`); a stale claim a run holds, or the board's
own session holds, still blocks.

**An item a run stopped for a person (`hold`).** The card draws a pale amber band, `.board-card-held` (`heldStripFor`, `lib/live-bar.ts`): `needs you · parked
2d ago · <machine>` or `needs you · has questions · 2d ago`, titled with the run's own reason, the machine named only when it is a configured one that is not
this. One band a card: a live strip wins, then the stale claim, then this, then `queued`. It sorts level with an item a live run is blocked on (`sortRank`,
`lib/board-sort.ts`) while `liveRank` still says nobody is on it, so it is not In progress and starts no clock, and it never ages into the Archive. The modal
prints the hold in full, with the machine, worktree and branch the claim recorded, and draws `Clear hold` (`HoldClear.tsx`), whose confirm says what clearing
means for this kind of stop. Clearing deletes nothing. Why:
[invariants.md](invariants.md#an-item-a-run-stopped-for-a-person-is-held-until-the-user-clears-it).

**A fifth card reading, `queued` (task-52, [spec](../superpowers/specs/2026-09-23-orchestrator-queued-label-design.md) §4.2).** An issue carrying the
`orchestrator:queued` label maps to `BacklogItem.queued`, and `queuedReading` (`lib/tracker.ts`) turns it into `'live'` while the project has a local run that
is `paused`, or `running` and not crashed, or a live remote run for the same repo, and `'stale'` when the label is there and no live run holds the project — a
crash, a run that died on another machine without its Stop, a label added by hand. The card draws a neutral band across its top edge, `.board-card-queued`
(`queuedStripFor`), `queued`, or the lighter `queued · stale` whose title says no live run holds it and where to remove it. Any live strip wins over it, and it
is outside `liveRank`'s live set, so a queued card neither floats up its column nor counts as In progress. It is a reading, never a block: dispatch, the
Orchestrate sheet and every gate ignore it, because the label is a plan and the claim is the only exclusion.

**Dispatch is drawn exactly as it is for a files item (task-46).** Task-45 hid the control here, because a spawned session would have run the file-writing
skills against a project with no files; phase 3 made that false — the skills write through the API — so `deriveAction` asks nothing about an item's `source`.
The per-item block that stops a CLAIMED item is the ordinary `progressBlock`; its one tracker-specific branch is #227's above, and the server re-checks a
tracker item's claim at dispatch (`itemClaimBlock`) where it never re-checks a files item's stamp. The remaining rungs of the per-item ladder
(`itemLadderBlock`, `shared/agent.ts`, the one home of their order — the full list and mechanism are in [the rule file](../../.claude/rules/board.md)) read as
follows:

- **`in-review`** (execute `pr` mode) disables the control with `a PR is open for this item` (`inReviewBlock`, the mapped `inReview` flag). The label goes on
  once execute has pushed a `pr`-mode branch — the moment its claim is released and the still-open issue would otherwise read ready — and comes off when the PR
  merges and closes the issue, or by `backlog.mjs review <id> off`. A `Refs #<n>` PR closes nothing, so the flag is also lifted without a write once the latest
  closed referencing PR merged into the default branch and none is open (#411, `TrackerPollerService.reviewLifted`) — the label stays, the card reads ready. A
  files item never carries it. It speaks on an open item only: a rejected issue keeps its label, but its `capture` in Archive files a new item and repeats no
  work, so it stays enabled.
- **`in-review` with no open PR** (ixray #214): an in-place execute sets the label and opens no PR, and a PR closed unmerged lifts nothing, so the mapper's
  `inReviewNoPr` (`TrackerPollerService.reviewPullOpen`) turns the sentence into `in review, but no open PR references this item`, and
  `reviewWork` ends it with whether `execute/<n>` is on origin and which machine last executed the item (#995): `— execute/742 is not on origin, last executed
  on aj_macbook`. A fact nobody read is left out, never guessed. `ReviewLift`
  (`components/board/ReviewLift.tsx`) draws only then, for an open `github` item: the whole sentence as visible text above its chip, since the card and the
  dispatch chip carry it only in a tooltip; its inline confirm reads `GET /api/items/held` once per opening and words its
  sentence by what it finds (`reviewLiftText`, naming that machine when the work is not found here), keeps Lift enabled in every state, and posts
  `POST /api/items/review` with `inReview: false`; a refusal prints
  the server's sentence.
- **An execute branch or tree already holds a files item** (#427): a `--finish pr` execute in a new tree leaves `execute/<id>` and `.worktrees/execute-<id>`
  behind while the item stays in `open/` (one that reused a linked worktree leaves neither, and is not caught). The server's `plan`/`dispatch` refuse it
  (`executeHeldBlock`), but `DispatchButton` passes `null` for this rung, because the answer is a git read the board's payload never carries — the click opens
  the sheet and the sheet says why. Execute only (a groom still opens), never a tracker item; deleting the branch and tree frees the item on the next plan:
  nothing is memoised.
- **`a run stopped this item for a person — clear the hold first`** (`holdBlock`, after `in-review` and the execute-held rung and before the next one) reads
  `BacklogItem.hold` on a groomed tracker item. An ungroomed one keeps its groom button, because grooming is how a question gets its answer.
- **`the comments on this issue have not been read yet — try again in a moment`** (`commentsUnreadBlock`, right after the hold) reads
  `BacklogItem.commentsUnread`, which the server sets while it has not read the issue's comments since it started, or does not know yet whether a claimant may
  write to the repo. A hold is read off a claim comment, so until then "no hold" is a guess. Like the hold it speaks on a groomed item only.
- **`filed from outside the repo — groom it to vet the plan`** (#341; `unvettedBlock`, between the unread comments and plan-review) because approving the plan
  does not vet it, so an item carrying both must say the reason the approval would not clear. `BacklogItem.unvetted` is carried only by a tracker bug or task: `mapIssue` sets it when
  the author is neither `OWNER` nor a `MEMBER`/`COLLABORATOR` with write access (#595) and the body does not hash to the pin a trusted groom's `body` write left
  in its claim. While it speaks `Review plan` is NOT drawn — reviewing is not the way out, grooming is
  ([invariants.md](invariants.md#an-outsiders-tracker-issue-is-executable-only-while-its-body-matches-a-pin-a-groom-of-ours-wrote)).
- **`this plan awaits review`** (backlog-tick, #330; `planReviewBlock`, the last rung, so an item that also carries `in-review` says the PR) reads
  `BacklogItem.planReview`, which both sources carry: a tracker issue's `plan-review` label, a files item's `plan-review:` frontmatter line. The tick's groom
  adds the mark in the write that wrote the plan, and a person removes it to approve — the label through `backlog.mjs plan-review <id> off`, the files line by
  deleting it.

**A plan that awaits review is something to act on, on the card and in the modal** (#367). Given `onReview` (`ItemCard` passes its own `onOpen`),
`DispatchButton` draws `Review plan` in place of the disabled chip when the plan-review rung speaks alone, and a click opens the item; the modal's own chip
stays the disabled one. Under it the modal draws `PlanApprove`: on a tracker item a confirm-gated `Approve plan` posting `planReview: false` to `POST
/api/items/plan-review` (`approvePlan`) with the hash of the body on screen as `ifBodyHash`, so a plan edited since is refused (#884), and then re-reading
(`onApproved`). The board never approves a body it has not shown: with no hash — the read is out, it failed, or the answer named none — the chip is disabled
over a sentence that says why and names the way on (`Read again`, or `backlog.mjs plan-review '<id>' off`), until a read brings one. On a files item no request,
only a `Copy prompt` (`planApprovePrompt`), because the
board never writes item files. So the modal reflects the approval, `BoardView` hands it the FRESH item — found in the payload by project and id during render,
the click's snapshot only when the payload no longer has it — never an effect that calls `setOpen`; `ArchiveView` derives its open item the same way (#350),
both through `freshOpenItem` (`client/src/lib/item-surface.ts`, #739). The band adds `PlanReviewChip`: `N plans awaiting review`, with the tick's `--max-plans`
cap and ` · tick blocked` once a tick has recorded its caps (`TickProject.lastDecide`); `awaitsPlanReview` is the one rule the chip, `PlanApprove` and the
Board's filter all call. Since #387 a click flips the Board's `Awaiting review` filter (`Plan review`, one pick chip in the Filters panel, not a fifth Status
pill), which composes with project, status and search and counts in the Filters badge. It is deliberately NOT persisted: the pile is transient, and a remembered
toggle would reload into a board narrowed to plans someone has since approved. `leavesBoard` still applies on top, so a plan-review bug aged into Archive is
missing from the filtered board and the chip can read one more than it shows. The empty board says `no plans awaiting review` only when `noPlansWait` answers
true — the chip counts none in scope and every repo in scope has been read at least once — and `no matches` otherwise (#1043). A plan-review bug aged into
Archive is approved there (#848): `ArchiveView` hands its `ItemModal`
`onApproved`, `onLifted` and `onCleared` as `BoardView` does, so `PlanApprove`, `ReviewLift` and `HoldClear` draw there too, and only the claim control stays
the Board's alone. Runs ›
Ticks prints the same caps per project row.

**The toolbar's Orchestrate control is drawn for a tracker project too, since task-47 (phase 4a).** Task-46 kept it off with a fifth condition,
`projectIsFiles`, because a tracker project could not then be orchestrated at all; phase 4a made it orchestratable, so that predicate is DELETED and
`showOrchestrate` lost it again (the server's matching refusal went with it; the two were one rule stated twice). The sheet's `uncommitted`
column already renders nothing when `GET /api/items/uncommitted` answers `known: false`, which it does for a project whose items are issues. A live or a
starting run no longer hides the control either, since the sheet has a Groom side: it blocks the sheet's Execute side instead (`executeBlock`,
`lib/groom-draft.ts`), and the server refuses a second run as before.

### Groom groups

The Orchestrate sheet's **Groom** side starts ONE session on the ungroomed items a person ticks. A group exists because a session's start-up context is most of
what a single groom costs, so several items in one session cost far less than one session each ([skills.md](skills.md)). The sheet opens on Groom, with Execute
disabled and its reason in words, while a run is live or starting in the project; the two sides keep their picks when switched.

1. **Items.** A box per section, Bugs, Refactors, Ideas and Tasks, over one row per open item whose next step is a groom. Everything but the ideas opens ticked,
   because an idea most often needs the user. An item that has aged into Archive (`leavesBoard`, handed down by `BoardView` as `isArchived`) is not listed; its
   own card in Archive still grooms it. A blocked item stays listed with the reason its own card would give and cannot be ticked. The ticks are ids: an
   item filed while the sheet is open joins the list unticked, and one that became blocked leaves the count and the request instead of failing the whole Start.
   Above 8 items a warning says that later plans tend to get thinner; it never refuses. While a run is starting every item is held, so one sentence stands in
   for the list.
2. **Modes.** Run on, permission mode, model, effort and remote control, seeded as a single launch seeds them. No finish picker, since a group always leaves its
   plans in place, no desktop launch and no prompt. A refused Start names every refused item with its reason.

A line per group stands between the band and the columns (`GroomGroupLines`), on whichever source page holds its project: how many items, then how many are done,
in progress, queued and left, with `open session`, `stop`, `dismiss` and `Answer and finish` as its phase allows. Stop asks first, and the question says what
becomes of the items not reached. A group on a machine that was taken out of Settings says so and offers `dismiss` alone. An ended files group names the
command for each item it left stamped, a done one included, because the server writes no item file. Cards show the
rest: an item the session has not reached wears the queued band as `queued for groom` and its launch button is disabled with the reason, and the item modal's
Stop & release says how many more items that session was still to reach. Archive reads no groups, and the server refuses such a launch anyway. The words and the
readings are `lib/groom-groups.ts`'s, over states the server decides.

On a tracker project the same band and the same refusal reach the other machines, and cover a groom typed into a terminal, through `BacklogItem.queuedGroom`:
the band then reads `queued for groom · on <machine>` when Settings names the host, and there is no line, because this server has no session to follow. An item
in one of this server's own groups never reads it, and nor does one whose entry says `dispatched`, so an item an ended group left is free here at once. Why:
[invariants.md](invariants.md#a-groom-group-is-a-plan-in-memory-never-a-claim).

## Interfaces

- `lib/runs-list.ts` (#376) — the order the Runs page cuts its lists in. The range and then the project narrow the runs; a `starting` placeholder answers to the
  project alone, having no `startedAt` to put in a range. Live and History are split after both, so a filter that hides the only live run leaves no empty Live
  sheet, and the project select is built from the unfiltered list, so no filter removes the option that undoes it. The window (task-16) is over History alone, so
  `load more` moves no figure. The archive is read again when the set of fresh runs changes, never on a poll that changed nothing.
- `lib/resolve-parked.ts` (#251) — every word and number of the parked block and the history marker, from one entry of `GET /api/agents/resolve-parked`. With a
  session live, "2 of 4" counts the items in that session's file, finished ones included; without one it counts what still counts as parked.
- `lib/time-zone.ts` (#241) — every function that reads a date takes the zone as a required argument, never a default, and so does every `lib/` function that
  calls one, so a caller cannot fall back to the browser's zone by forgetting it. A calendar date's first instant is right on a DST day and on a day that skips
  midnight, and a clock that may be days old names its day (`09:12`, `Mon 09:12`, `12 oct 09:12`).
- `hooks/TimeZoneContext.tsx` (#241) — `TimeZoneProvider`, the shell's one read of `GET /api/settings/timezone` (through `useRefreshing` with no `armed`: mount
  and window focus, never a poll — the value changes on a person's pick). The zone is the stored one, else the browser's; a failed read keeps the last answer. A
  component mounted without the provider reads the browser's zone, which is what the jsdom suites rely on.
- `hooks/TableColumnsContext.tsx` and `hooks/useResizableTable.ts` (§8.12) — `TableColumnsProvider`, the shell's one read of `GET /api/settings/table-columns`
  (mount only, no focus refetch, so a late answer cannot overwrite a drag in progress; a failed read leaves `{}`) with a `save` that updates state at once and
  queues `POST /api/settings/table-columns` per table in call order. Every board `<table>` draws its headers through `useResizableTable`, which gives the last
  drawn column no resize handle, and no column one in a narrow viewport. The registry of columns, floors and defaults is `shared/table-columns.ts`, which the
  server validates against too.
- `lib/coalesced-poll.ts` and `hooks/useCoalescedFetch.ts` (#277) — the one home of poll scheduling, for every poller that goes through `useRefreshing` (below)
  and for `useJiraBoard` directly: one request in flight at a time, every trigger that lands during it folded into one follow-up, and the next timer armed when an answer settles
  rather than by the wall clock. Where a hook below says "poll", read a `setTimeout` chain re-armed `intervalMs` after each answer, never a `setInterval`.
  A tick that comes due while the tab is hidden asks nothing and parks the chain; `visibilitychange` back to visible runs it at once. Mount, focus and an
  explicit refresh are never parked. The window focus of that same return joins the read it started instead of queueing a second one (#1026). Every flight carries a deadline, `POLL_FETCH_TIMEOUT_MS` (60 s, `lib/http.ts`, #758): the task is handed its
  `AbortSignal`, which every poller hands on to its fetcher, so the abort frees the connection (#804, #915), and a flight with no answer by then
  is abandoned and re-arms like a failed one, so one request that never answers cannot stop a poll for good. `useTrackers`, `useJira` and
  `useJiraMentions` put the same deadline on their own reads, and park the same way, through `hooks/useNewestReadPoll.ts` (below). A write has a deadline of its own, `WRITE_FETCH_TIMEOUT_MS` (120 s, #804), set in `sendJson`
  for every POST and covering its answer's body (#1026): one that never answers in full is aborted and reported as `no answer in 120 s`, so the
  control waiting on it is usable again. The PRs page's Refresh also rides its poll's signal, whose 60 s end it first. The abort does not undo the write — the next poll shows whether the server applied it.
- `lib/http.ts` — the only client file that calls `fetch`, and the home of both deadlines. `sendGet(url, read, signal?)` (#915) sends every GET, polled or
  not: it resolves to what the caller's reader returns and rejects with `no answer in 60 s` when the answer, body included, is not there in
  `POLL_FETCH_TIMEOUT_MS`. A caller's `signal` is one more way to end the read and never replaces the deadline. `sendJson(url, body, read, signal?)` sends
  every POST on the same terms, with the write's deadline.
- `hooks/useSettingSave.ts` (#1024) — the one home of a settings save, for `useTicks`, `useWatchdog`, `TimeZoneProvider`, `useReviewSetting` and
  `useHeadlessSetting`: one POST at a time with later edits merged into one follow-up, the unconfirmed edit handed back as `pending` to draw over the server's
  value, and a refusal told apart from a save nobody answered (`SaveError`). `hooks/useWholeSetting.ts` adds the read for the last two, which are read once and
  saved whole: one GET, repeated only after an unanswered save, every 15 s (`SETTING_REREAD_MS`) and on focus until one succeeds. Why:
  [invariants.md](invariants.md#a-settings-save-goes-through-one-hook-and-its-answer-retires-the-reads-before-it).
- `hooks/useRefreshing.ts` (#285) — `useCoalescedFetch` plus the board's mount + window-focus triggers, the one entry every coalesced poller but
  `useJiraBoard` and `useWholeSetting`'s retry goes through. `useRefreshingPoll` beside it also hands out `supersede`, for a hook that writes what it reads:
  calling it retires the reads already asked (#1024). `TimeZoneProvider`, `ProjectsProvider` and `useOrchestratorArchive` pass no `armed` and never poll.
- `hooks/useFetched.ts` (#285) — the keyed one-shot read: a key change reads `pending` on the render that carries it, and a
  superseded or post-unmount answer sets nothing. Its `load` is handed an `AbortSignal` that fires at that moment, so the read left behind gives its
  connection back (#915); the server's own work on it still runs to its end.
- `hooks/useAgents.ts` — status read on mount and window focus, plus the one re-ask a click against a project-visibility block provokes. No timer while the
  last read succeeded; while it failed, a retry every 15 s (`AGENTS_RETRY_MS`, #864). A failed read keeps the status already held — the state reads "off" only
  when no read has ever succeeded — and `reload` resolves to "off" either way, so the click that asked opens nothing. A click on a control the held status
  enables asks nothing and acts, outage or not (a board chip opens its sheet); the server's own check at the start is what refuses.
- `hooks/useAction.ts` — the one home of a click-fired mutation's in-flight guard (#286, bug-19's layer 1): a second click before the first answer sends nothing,
  and writes that must not overlap share one instance, as the Jira ticket body's and Jira › Setup's Repositories' do. It matters most where each POST
  creates something: a Jira board create mints a fresh id per request, so its double click wrote two boards (#642). A caller keeps only its own success and refusal branches, and no component under
  `client/src/components` writes a `busyRef` of its own (`test/guards/one-home.test.ts`).
- `hooks/useOrchestratorRuns.ts` — the same cadence, plus a 5s poll while any run is fresh or still `running`, any `remote` run is `running`, or any
  `starting` or `remoteStarting` entry is present, plus a grace window after a Resume click. An open Watchdog page calls its `refresh` on its own poll (#851).
- `hooks/useOrchestratorArchive.ts` — mount and window focus only; history moves at run boundaries, not on a heartbeat. Coalesced since #285: a focus or
  `refresh()` mid-flight folds into one follow-up.
- `hooks/useResolveParked.ts` (#251) — the runs page's one read of parked items, for the block and every row's marker. Mount and window focus, plus a 5 s poll
  while a session is live and a 60 s one otherwise, never disarmed: a session can be started from another tab. A press settles only once the page has been read
  again, failed or not, so the button never returns before the answer that would replace it. A failed read keeps the last answer.
- `hooks/useGroomGroups.ts` — `BoardView`'s one read of the groom groups, for the lines, the cards' marks and the launch blocks. Mount and window focus, plus a
  5 s poll while a group is not ended and a 60 s one otherwise, never disarmed: a group can be started from another tab. Every press reads the groups again,
  failed or not, and a failed read keeps the last answer.
- `hooks/useWatchdog.ts` — mounted live by the Watchdog page alone, and with `live: false` by `WatchdogGroup` on Runs › Settings; the runs payload it annotates
  comes in as a prop. Mount and window focus, plus a 5s poll
  while the sweeper reads `armed` and a 15s one otherwise (#270 — armed-only left an idle page blind to a run starting); Settings' `live: false` polls at
  neither.
- `hooks/useTicks.ts` (`TICKS_POLL_MS`, 15 s) — the breaker's read. Mount and window focus, plus
  the 15 s poll only while `live` — the Runs › Ticks page passes `true`, Settings' card `false`. A save or a reset redraws from the POST's own answer, never a
  follow-up GET, and a refused or unanswered save lands in `saveError`, beside the failed-GET `error`, so neither blanks `data`; only an unanswered one, a
  5xx included, reads again. `save` and `reset` also resolve to
  their own outcome (`null`, or the message), which is what Runs › Ticks keeps per row; `saveError` is the Settings card's.
- `hooks/useSubagents.ts` (#611) — one session's subagents, a 10 s poll mounted only by an open `SubagentDisclosure`, so closing it stops the poll. A failed read
  after a good one keeps `data` and sets `error`, which is the route's own sentence, or `malformed response` for a 200 with no `agents` array.
- `hooks/useMachines.ts` (`MACHINES_POLL_MS`, 60 s) — `GET /api/dashboards/machines`, health and usage per machine, for Settings › Dashboards only: the page's
  mount is the arming, and a failed read keeps the previous answer silently.
- `hooks/useDashboards.ts` and `hooks/useOffers.ts` — the configured machines, read once on mount and again after a write, never on focus; and one project's
  offers, asked when a sheet passes a project and dropped by sequence number and by project tag, so no frame shows the previous project's cards. A failed read
  keeps the last good answer (for offers, the same project's) and says why.
- `hooks/useBoard.ts` — mount and window focus, plus a 15s poll while any registered project's `source` is a tracker whose sync is not `off`
  (`hasSyncingTracker`, #17): a tracker's items move on the server's poll clock, which this tab has no event for. No syncing tracker means no timer at all.
- `hooks/useTrackers.ts` — the shell's one instance, provided by `TrackersProvider` (`hooks/TrackersContext.tsx`) and read by the chip, by the
  Sources card on Settings › General and by GitHub › Settings' Sync card through `useTrackersContext`. Mount and window focus, plus a timer on the server's poll
  clock: `nextDelay` arms the next read
  `TRACKER_FETCH_SLACK_MS` after the newest stamp's cycle ends, drops to a 1 s floor while any `ok` repo of the same sweep is still due (the server stamps repos
  one after another, so the newest stamp lands before the sweep does), and waits one whole cycle — never the floor — once the newest deadline has passed with
  nothing due (overdue or failing stamps do not move) and after an error. No github row means no timer at all. Since #17 each row counts on its own
  `syncCycleMs`: the deadline is the EARLIEST next stamp still ahead, a row is due for one base cycle after its own cycle ends, `off` rows are skipped, and a
  payload whose every github row is off sets no timer — nothing on the server moves it, and the card's own save refetches. Reads that overlap (focus, timer,
  the save's refetch) are sequenced, not cancelled (#231): only the newest may set state or arm the timer, so an older answer that settles last does nothing.
- `lib/newest-read-poll.ts` and `hooks/useNewestReadPoll.ts` (#822) — the scheduling `useTrackers`, `useJira` and `useJiraMentions` share: reads that may
  overlap, a sequence number per read so only the newest writes, one timer aimed by the delay each answer's (or failure's) handler returns, `null` for none,
  the #758 deadline, the hidden-tab park with `wake()` on `visibilitychange`, the window-focus refetch (which joins a read that `wake()` started, #1026), an `enabled` gate (the mentions provider's) and
  `supersede(delay)` for a write's answer that replaces the data and retires older reads. `reload()` resolves once the newest read's answer is written (#884). Each hook keeps its read, payload guard, state and `nextDelay`.
- `hooks/useJira.ts` and `hooks/useJiraBoard.ts` (Jira phase 2) — the shell's one `GET /api/jira` instance, provided by `JiraProvider`
  (`hooks/JiraContext.tsx`) on `useTrackers`' shape, and the Jira Board page's issue list on `useCoalescedFetch`; both are described in
  [jira.md](jira.md#the-client-phase-2-the-modals-controls-phase-3).
- `hooks/ProjectsContext.tsx` — `ProjectsProvider`, the shell's one read of `GET /api/projects` for the source rows (through `useRefreshing` with no `armed`:
  mount and window focus, never a poll), keeping the last answer on a failure; `drawn` is `null` while unknown. A component mounted without the provider reads the
  unknown state and never fetches.
- `hooks/useProjectSources.ts` — one read of `/api/projects` on mount, failing soft to an empty map: the Runs page needs each project's `source` for one
  explanatory line, and a committed marker changes on a commit rather than on a poll.
- [`shared/`](../../shared/agent.ts) — what goes in is what server and client must agree on: the wire types, and each derivation or list both of them read, so
  neither side can hold a second answer. `shared/` never imports from `client/`.

## Invariants

The rules this surface is held to — one implementation per derivation, board-versus-archive being derived and never stored, the per-item dispatch blocks
([listed there](invariants.md#environment-level-blocks-hide-the-dispatch-control-per-item-ones-disable-it); the two newest are the hold, `a run stopped this
item for a person — clear the hold first`, and right under it, above the unvetted rung, the claims the server
cannot tell yet, `the comments on this issue have not been read yet — try again in a moment`) and which one lets a
click through, the dialog escape stack and its ten dialogs, a crashed run rendering as crashed, "queue wait is not work",
[Settings being two pages whose card IS the scope](invariants.md#settings-is-two-pages-the-card-is-the-scope),
[the Jira section's tree and its configured-only
row](invariants.md#the-jira-sections-five-pages-are-switched-by-the-rails-tree-and-the-section-is-drawn-only-when-configured), [the source rows' tree and
their registered-only rows](invariants.md#a-source-row-is-drawn-only-while-a-registered-project-has-that-source-and-its-pages-are-switched-by-the-rails-tree), and [the content-width stamp that
the CSP hash travels with](invariants.md#contentwidth-is-stamped-before-first-paint-and-the-csp-hash-travels-with-it) — are in [invariants.md](invariants.md),
with the failure each one encodes. Not restated here.

<!-- docs-sync:
  sources:
    - client/src
    - shared/types.ts
  kind: subsystem
  verified: 15710a5146fcb6b6662b7fc6095232445cb5910f
-->