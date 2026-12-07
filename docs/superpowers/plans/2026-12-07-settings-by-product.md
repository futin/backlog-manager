# Settings by product Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan specifies behaviour and exact test cases, never literal code** (overrides the writing-plans template). Write the bodies yourself; where you
> disagree with a name or a split here, say so in your report rather than transcribing around it. Size is a soft budget.

**Goal:** Move every product-specific Settings card to its product's own page and merge Settings' Local and Shared pages into one General page.

**Architecture:** Client-only. `SettingsScope` shrinks to `general | dashboards` with a clamp for stored `local`/`shared`; `RunsMode` grows `settings`, a
new Runs › Settings page that mounts the moved run cards; Jira › Setup gains a `Launch defaults` card holding the two Jira dispatch rows. No card changes what
it reads or writes. Docs, README and two skill files follow the new names.

**Tech Stack:** React + TypeScript (Vite), jest + Testing Library (`test/<feature>/`), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-07-settings-by-product-design.md`

## Global Constraints

- Client code only; no server route, file, storage key, default or clamp changes. A moved card reads and writes exactly what it did.
- Every card keeps its scope marker (`pill="this browser"` / `pill="this machine"`, or `scope=` on product pages). No card mixes browser and machine values.
- Settings switch is `General | Dashboards` (`SettingsScope = 'general' | 'dashboards'`), default `general`; stored `local`/`shared` read as `general`.
- Deep link `?section=settings&settings=local|shared` → `general`; `?section=runs&runs=settings` → Runs › Settings.
- Runs rail rows: `History`, `Watchdog`, `Ticks`, `Settings` (in that order).
- Runs › Settings band: title `Settings`, sub `how runs start, and what the watchdog and the tick may do on this machine`, no pill, no run counts or filters;
  layout `.set-cols`.
- General is one `.set-col`, `Sources` first. Its band sub-line must not claim a single storage place.
- Jira › Setup: band pill removed; sub-line gains ` · launch defaults in this browser` after the file names; new card title `Launch defaults`, scope
  `this browser`, hidden until `GET /api/jira` answers `configured: true`.
- Renamed General row: name `Auto-merge if low-risk`, Switch label `auto-merge if low-risk`, hint unchanged `preselects Auto-merge if low-risk on an
  execute PR launch`. The tick card's `Auto-merge low-risk PRs` row keeps its name.
- Watchdog page chip `Policy in Settings ›` keeps its wording and now opens Runs › Settings (runs mode `settings`, section stays `runs`).
- Every component cites its `.claude/DESIGN.md` subsection in a header comment (board rule). Comments explain why, at the repo's existing density.
- New prose wraps at 160 columns.

## Review Focus

1. A browser whose localStorage holds `settingsScope: 'shared'` (or `'local'`) opens Settings on General, not a blank page or a crash.
2. A bookmarked `?section=settings&settings=shared` link lands on General; `?section=runs&runs=settings` lands on Runs › Settings.
3. Jira status unknown (`data` null) or `configured: false` on Jira › Setup: the Launch defaults card is not drawn at all — no empty card, no select over
   nothing.
4. The Watchdog page's `Policy in Settings ›` chip lands on the card it promises (Runs › Settings, watchdog card visible) and does not leave the Runs section.
5. A stored `jiraDefaultAction` naming a deleted skill still reads `Work it end to end` on its new card (the `resolveJiraAction` fall-back travels with it).

Each line's test sits in the owning task below.

---

### Task 1: Settings scope becomes `general | dashboards`

**Files:**
- Modify: `client/src/lib/settings.ts` (`SettingsScope` :53, `DEFAULT_SETTINGS.settingsScope` :228, `SETTINGS_SCOPES` :349, clamp :421)
- Modify: `client/src/lib/deep-link.ts` (settings param :39-40)
- Modify: `client/src/components/SideRail.tsx` (Settings tree labels :535-545)
- Test: `test/settings/settings.test.ts`, `test/ui/deep-link.test.ts`, `test/ui/rail.test.tsx`; update the stored-value pins in
  `test/ui/deep-link-app.test.tsx:87,95` (`'shared'` → `'general'`, the `?? 'local'` fallback → `'general'`) and `test/board/source-sections.test.tsx:281`
  (`'shared'` → `'general'`); run all `test/settings` suites in Steps 2 and 4.

**Interfaces:**
- Produces: `type SettingsScope = 'general' | 'dashboards'`; `SETTINGS_SCOPES = ['general', 'dashboards']`; `clampSettings` maps a stored `'local'` or
  `'shared'` to `'general'`, anything else unknown to the default `'general'`.

- [ ] **Step 1: Failing tests.**
  - `settings.test.ts`: `clampSettings({ settingsScope: 'shared' }).settingsScope === 'general'`; same for `'local'`; `'dashboards'` stays `'dashboards'`;
    `'bogus'` → `'general'`; the default is `'general'`.
  - `deep-link.test.ts` ("the Settings page" describe): `?section=settings&settings=shared` → `settingsScope: 'general'`; `settings=local` → `'general'`;
    `settings=general` → `'general'`; `settings=dashboards` → `'dashboards'`; `settings=general` beside `section=runs` → `null`.
  - `rail.test.tsx`: the `Settings pages` group lists exactly `General`, `Dashboards`.
- [ ] **Step 2: Run** `pnpm exec jest test/settings/settings.test.ts test/ui/deep-link.test.ts test/ui/rail.test.tsx` — expect the new cases to FAIL.
- [ ] **Step 3: Implement.** Change the union, list, default and labels; the clamp is a small alias step (`local`/`shared` → `general`) before
  `pickOne`. The deep-link parser applies the same alias. Update the comments that explain Local/Shared naming to the card-is-the-scope reason.
  Interim `SettingsView.tsx`: `general` draws BOTH old pages' cards in one `.set-col`, Sources first, then the former Local cards, then the rest of the
  former Shared cards — so nothing is drawn nowhere between Tasks 1 and 3. Existing `renderView('local' | 'shared')` cases in `settings-view`,
  `settings-tick`, `settings-timezone` (and the other `test/settings` suites) switch to `'general'` in this task.
- [ ] **Step 4: Run** the three suites plus `pnpm run typecheck` — PASS.
- [ ] **Step 5: Commit** `refactor(settings): settings scope is general | dashboards`.

### Task 2: Runs › Settings page

**Files:**
- Modify: `client/src/lib/runs-mode.ts` (`RunsMode`, `RUNS_MODES`)
- Modify: `client/src/components/SideRail.tsx` (`RAIL_SUB_LABEL` :524)
- Modify: `client/src/lib/deep-link.ts` (`RUNS_PAGES` :29)
- Create: `client/src/components/settings/OrchestratorGroup.tsx` — `OrchestratorGroup` moved out of `SettingsView.tsx` (:321-) unchanged in behaviour.
- Create: `client/src/components/runs/RunsSettings.tsx` — `export function RunsSettings({ onOpenWatchdog }: { onOpenWatchdog: () => void })`
- Modify: `client/src/components/runs/RunsView.tsx` (mode branches :715-740)
- Modify: `client/src/App.tsx` (`onOpenWatchdogSettings` :497-500)
- Test: `test/runs/runs-view.test.tsx`, `test/ui/rail.test.tsx`, `test/ui/deep-link.test.ts`, `test/runs/runs-mode.test.ts:25` (`RUNS_MODES` →
  `['runs', 'watchdog', 'ticks', 'settings']`), `test/ui/nav.test.tsx` (App-rendering, for Review Focus 4); the existing `OrchestratorGroup` cases in
  `test/settings/settings-view.test.tsx` (~:870-930) MOVE to a new `test/runs/runs-settings.test.tsx` mounting `RunsSettings` — moved, none deleted

**Interfaces:**
- Consumes: `WatchdogGroup`, `TickGroup`, `HeadlessPluginsGroup` (existing, unchanged props), `setRunsMode` (`hooks/useRunsMode.ts`).
- Produces: `RunsMode = 'runs' | 'watchdog' | 'ticks' | 'settings'`; `RunsSettings`; `OrchestratorGroup` exported from its own file.

- [ ] **Step 1: Failing tests.**
  - `rail.test.tsx`: Runs tree rows are exactly `History`, `Watchdog`, `Ticks`, `Settings`.
  - `deep-link.test.ts`: `?section=runs&runs=settings` → `runsMode: 'settings'`.
  - `runs-view.test.tsx`: with runs mode `settings`, the page shows a band titled `Settings` with the sub-line above, cards `Orchestrator`
    (`this browser`), `Orchestrator watchdog`, `Backlog tick`, `Orchestrator plugins` (each `this machine`), and NO run count line or project/range filter.
  - `runs-view.test.tsx`: the watchdog card's `Live view in Runs` link switches runs mode to `watchdog`.
  - Review Focus 4, in `test/ui/nav.test.tsx` rendering `App` (a `jest.fn()` callback in runs-view cannot see App's wiring): clicking
    `Policy in Settings ›` on the Watchdog page leaves the stored section `runs` and runs mode `settings`, and the `Orchestrator watchdog` card is drawn.
- [ ] **Step 2: Run** those suites — FAIL.
- [ ] **Step 3: Implement.** Extract `OrchestratorGroup` to its own file (header comment cites DESIGN.md §8.6). `RunsSettings` lays the four cards out in
  `.set-cols` (column split is yours: e.g. Orchestrator + Tick | Watchdog + Plugins), band per Global Constraints. `RunsView` returns `RunsSettings` for mode
  `settings` the way it returns `TickMonitor` for `ticks`, passing `onOpenWatchdog={() => setRunsMode('watchdog')}`. `App`'s `onOpenWatchdogSettings`
  becomes `setRunsMode('settings')` (no section change, no `settingsScope` write). Leave the four cards still mounted on Settings for now — Task 3 removes
  them.
- [ ] **Step 4: Run** the suites + `pnpm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(runs): Runs › Settings holds the orchestrator, watchdog, tick and plugin cards`.

### Task 3: Settings › General page

**Files:**
- Modify: `client/src/components/settings/SettingsView.tsx` (`SharedPage` :170, `LocalPage` :195, `SCOPE_OPTIONS` :142, `BAND_SUB` :152, `DispatchGroup` :414)
- Test: `test/settings/settings-view.test.tsx`; and move (not delete) the mount in `settings-watchdog`, `settings-tick`, `settings-headless`,
  `settings-timezone`, `settings-reviewer` suites so each renders its card where it now lives (`RunsSettings` or General).

**Interfaces:**
- Consumes: `OrchestratorGroup` (Task 2) is no longer mounted here; `SettingsScope` (Task 1).
- Produces: `GeneralPage` (module-private) replacing `LocalPage` and `SharedPage`.

- [ ] **Step 1: Failing tests** in `settings-view.test.tsx`:
  - the `Settings page` switch offers exactly `General`, `Dashboards`;
  - General's cards in order start with `Sources`, and the page contains `Display`, `Board`, `Dispatch`, `Time zone`, `Reviewer` — and does NOT contain
    `Orchestrator`, `Orchestrator watchdog`, `Backlog tick`, `Orchestrator plugins`;
  - General's band sub-line is neither `saves in this browser only` nor `saved on this machine`;
  - the Dispatch card has a row named `Auto-merge if low-risk` with a switch labelled `auto-merge if low-risk` and hint `preselects Auto-merge if low-risk
    on an execute PR launch`, and no row named `Auto-merge low-risk PRs`;
  - Review Focus 1, two cases: localStorage `settingsScope: 'local'`, and `'shared'` — each opens on General and draws BOTH `Display` (former Local) and
    `Sources` (former Shared).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** One `GeneralPage` in one `.set-col`: Sources, Display, Board, Dispatch, Time zone, Reviewer (order after Sources is yours).
  `BAND_SUB.general` is your wording within the constraint (suggested: `what applies everywhere · each card says where it saves`). Rename the low-risk row.
  Keep the Jira rows in Dispatch for now — Task 4 moves them. Update comments that describe two pages.
- [ ] **Step 4: Run** `pnpm exec jest test/settings test/runs/runs-view.test.tsx test/board/sources-group.test.tsx test/board/source-sections.test.tsx` +
  typecheck — PASS.
- [ ] **Step 5: Commit** `feat(settings): merge Local and Shared into one General page`.

### Task 4: Jira › Setup › Launch defaults

**Files:**
- Create: `client/src/components/jira/JiraLaunchDefaultsGroup.tsx` — `export function JiraLaunchDefaultsGroup()`
- Modify: `client/src/components/jira/JiraSetupView.tsx` (band :66-71, card list :72-86)
- Modify: `client/src/components/settings/SettingsView.tsx` (`DispatchGroup`: drop the two Jira rows and the `useJiraContext` read they need)
- Test: `test/jira/jira-setup.test.tsx`, `test/settings/settings-view.test.tsx` — the existing `Jira default action` / `Jira default permission` cases
  in `settings-view.test.tsx` (~:757-866) MOVE to `jira-setup.test.tsx`, re-pointed at the new card; moved, none deleted

**Interfaces:**
- Consumes: `useSettings`, `useJiraContext`, `resolveJiraAction`, `jiraSettingOf`, `JIRA_DEFAULT_PERMISSIONS`, `JIRA_BUILTIN_LABELS` (all existing, as
  `DispatchGroup` uses them today).

- [ ] **Step 1: Failing tests.**
  - `jira-setup.test.tsx`: configured Jira → a card `Launch defaults` marked `this browser` with rows `Jira default action` and `Jira default permission`;
    changing either writes the same settings keys as before (`jiraDefaultAction`, `jiraDefaultPermission`).
  - Review Focus 3: Jira status `data` null, and `configured: false` → no `Launch defaults` card.
  - Review Focus 5: stored `jiraDefaultAction: 'deleted-skill'` → the select reads `Work it end to end`, and the stored value is not rewritten.
  - The Setup band has no `this machine` pill, and its sub-line ends with `· launch defaults in this browser`.
  - `settings-view.test.tsx`: Dispatch has no `Jira default action` / `Jira default permission` row even with Jira configured.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Move the two rows verbatim (hint, `more`, options) into the new card; place it on Setup where it reads well (yours). Use
  Setup's prevailing `scope=` prop if the other Setup cards use it, else `pill=` — but the text `this browser` must be visible.
- [ ] **Step 4: Run** `pnpm exec jest test/jira/jira-setup.test.tsx test/jira/jira-sections.test.tsx test/settings/settings-view.test.tsx` + typecheck —
  PASS.
- [ ] **Step 5: Commit** `feat(jira): Jira launch defaults move to Jira › Setup`.

### Task 5: Strings, docs and rules follow

**Files:**
- Modify: `client/src/lib/delivery.ts:64` (`failed` line → `GitLab could not be read — Settings › General › Sources`) and its test (grep the old string
  in `test/`)
- Modify: `client/src/components/settings/WatchdogGroup.tsx` (comments :32, :284)
- Modify: `skills/backlog-tick/tools/tick.mjs:15,74`, `skills/backlog-tick/SKILL.md:34`
- Modify: `README.md:82,476,483,484,486`, `docs/subsystems/jira.md`, `docs/subsystems/skills.md`, `docs/subsystems/board.md`,
  `docs/subsystems/invariants.md` (the "settings is three pages" section), `.claude/DESIGN.md` §8.6, `.claude/rules/board.md`

- The Step 2 grep is the authority, not this Files list: about thirty more comment hits exist in client, test and `.claude/DESIGN.md` (e.g.
  `App.tsx:386,493`, `JiraSkillsGroup.tsx:96`, `DESIGN.md:780,853,884`). A comment-only edit to `server/src/gitlab/poller.service.ts:301` is allowed —
  it changes no code. `audits/` are dated records: excluded from the grep and never rewritten.

- [ ] **Step 1:** Apply the spec's mapping (Docs and rules section) to every hit. `.claude/rules/board.md`: rewrite the Settings bullet to "Settings is two
  pages and the card is the scope", Runs' four pages, the `.set-cols` clause gains Runs › Settings, and the Jira bullet's `SharedPage` threading names
  `GeneralPage`. Keep the invariants.md anchor slug working: if the heading text changes, update every link to it (grep the old anchor repo-wide,
  `CLAUDE.md` included).
- [ ] **Step 2: Verify** `grep -rnE "Settings › (Shared|Local)|Local page|Shared page|SharedPage|LocalPage" --exclude-dir=node_modules --exclude-dir=superpowers --exclude-dir=audits --exclude-dir=.git .`
  returns nothing outside `docs/superpowers/`; run `pnpm exec jest test/guards` and the delivery suite, and `pnpm run test:skills` scoped to
  `skills/backlog-tick` — PASS.
- [ ] **Step 3: Commit** `docs: name settings by their new pages`.

### Task 6: Visual check

- [ ] Run `/ui-verify` against the spec's Placement table and Global Constraints (no mocks exist): Settings › General, Settings › Dashboards, Runs ›
  Settings, Jira › Setup, at desktop and 700 px. Fix defects on the branch; report what could not be checked (e.g. Jira unconfigured locally).
- [ ] Before push: for each symbol this branch added a caller of or moved (`OrchestratorGroup`, `RunsSettings`, `JiraLaunchDefaultsGroup`,
  `setRunsMode`, `settingsScope`), `grep -l <symbol> test/` and run every hit (CLAUDE.md source-guard rule).
