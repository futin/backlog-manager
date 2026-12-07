# Settings by product — design

Date: 2026-12-07. Branch: `feat/settings-by-product`. Client code only — no server route, file or setting key changes. Text that names the old pages
also changes in docs, README and two skill files (see "Docs and rules that must follow"); the skill text reaches installs only after
`pnpm run plugin:sync`.

## Why

The user cannot find settings. Settings is split by *where a value is saved* (Local = this browser, Shared = this machine), so finding a GitHub, Jira or
orchestrator setting means first guessing which storage it lives in. Meanwhile GitHub › Settings and Jira › Setup already exist as per-product pages, so some
product settings are with their product and some are not. The visible symptom: "Auto-merge low-risk PRs" appears on both Local (a launch-sheet preselect)
and Shared (the tick's machine switch), and the two read as one setting in two places.

Success: a setting about product X is on X's own settings page; Settings itself holds only what is about no one product.

## Goals

- Every product-specific card moves to its product's settings page: Jira › Setup, GitHub › Settings (unchanged), and a new Runs › Settings.
- Settings' Local and Shared pages merge into one **General** page; the Settings switch becomes `General | Dashboards`.
- Scope stays legible per card: every card keeps its `this browser` / `this machine` pill. The board rule changes from "the page is the scope" to "the card
  is the scope".

## Non-goals

- No search box on Settings (approach C, deferred; it can sit on top of this later).
- No GitLab section. GitLab sync stays inside Jira › Setup, where it is reached through Jira repos today (user's decision).
- No change to any setting's meaning, default, storage key, clamp or API. A card moves; what it reads and writes does not.
- No change to the Dashboards page.

## Anti-goals

- A moved setting changes value, or loses its stored value, on upgrade.
- A setting becomes unreachable because it moved to a product page that is not drawn while the setting still applies. (This is why the PR defaults do NOT
  move to GitHub › Settings — see Placement.)
- A card mixes browser and machine values (the existing "no card mixes local and host" rule survives).

## Approaches considered

- **A. Move cards to the product's own pages — picked.** Fixes the cause (lookup by product). Most churn: a new Runs page, a rewritten board rule, several
  guard and settings suites.
- **B. Keep Local/Shared, group by product inside each.** Least churn, keeps the rule, but the reader still guesses Local vs Shared first — half the problem.
- **C. A plus a search box.** More work for ~35 rows; deferred.

## Placement (decided)

| Card (scope) | Today | After |
| --- | --- | --- |
| Display (browser): Theme, Density, Text size, Content width, Opens on | Local | General |
| Board (browser): Archive after | Local | General — spans Files and GitHub boards |
| Dispatch (browser): Default model, Default effort, finish default, Auto-merge PRs, Fix if it fails, Auto-merge low-risk PRs, Dashboard link | Local | General, minus the two Jira rows |
| Jira launch defaults (browser): Jira default action, Jira default permission | Local › Dispatch | **Jira › Setup**, a new card |
| Orchestrator (browser): Default merge mode, Default question mode | Local | **Runs › Settings** |
| Sources (machine) | Shared | General, first card |
| Time zone (machine), Reviewer (machine) | Shared | General |
| Orchestrator watchdog (machine) | Shared | **Runs › Settings** |
| Backlog tick (machine) | Shared | **Runs › Settings** — beside Runs › Ticks, the page that shows what it governs |
| Orchestrator plugins (machine) | Shared | **Runs › Settings** |
| GitHub Sync, Access (machine) | GitHub › Settings | unchanged |
| Jira Connection, Boards, Repositories, GitLab, Skills (machine) | Jira › Setup | unchanged |
| Dashboards, Suggest (machine) | Dashboards | unchanged |

Why the PR rows stay in General's Dispatch: execute's PR finish is offered for Files projects too (any repo with a GitHub remote), and GitHub › Settings is
drawn only while a GitHub-source project is registered. Moving them there would strand them for a Files-only user.

The Jira rows can move: they are already drawn only while Jira is configured. Jira › Setup can also render while the Jira status is still unknown
(`data` null), so the whole new card is hidden until the status answers `configured: true` — the same condition the rows use today.

## Behaviour details (decided)

- **Settings scope.** `SettingsScope` becomes `general | dashboards`. A stored `local` or `shared` reads as `general` (clamp, not an error), so an upgrade
  lands on General. The default is `general`.
- **Deep links.** `?section=settings&settings=local|shared` resolves to `general`; `general` and `dashboards` are accepted as-is.
- **Runs › Settings.** `RunsMode` gains `settings`: a fourth rail row under Runs, labelled `Settings`, after Ticks. Deep link `?section=runs&runs=settings`
  opens it. Layout is `.set-cols`, like GitHub › Settings and Jira › Setup. Its band is title `Settings`, sub-line
  `how runs start, and what the watchdog and the tick may do on this machine`, no pill (cards carry theirs), and none of the Runs band's run counts or
  filters.
- **General layout.** General stays one column (`.set-col`), Sources first, as Local and Shared each are today.
- **Band sub-line.** General reads per-card scope now, so its band sub-line stops claiming one storage place (wording is the builder's; it must not say
  "saves in this browser only" or "saved on this machine" for the whole page).
- **Jira › Setup band.** Its band carries a page-wide `this machine` pill today. That pill is removed — each card already says its own scope — and the
  sub-line gains ` · launch defaults in this browser` after the file names. The new card is titled `Launch defaults` with the `this browser` scope.
- **Cross-links.** The Sources card keeps its `GitHub page` and `Jira setup` links unchanged. The watchdog card's `Live view` row keeps its
  `Live view in Runs` link (it still opens Runs › Watchdog, now one rail row away).
- **The Watchdog page's `Policy in Settings ›` chip** (`WatchdogMonitor`, wired in `App.tsx` through `onOpenWatchdogSettings`, which today writes
  `settingsScope: 'shared'` and changes section to `settings`) now opens Runs › Settings: it sets the Runs mode to `settings` and stays in the `runs`
  section. Its wording is unchanged.
- **The duplicate name.** With the tick card on Runs › Settings the two "Auto-merge low-risk PRs" rows no longer share a page. The General row is renamed
  so the two still never read as one setting: name `Auto-merge if low-risk`, Switch label `auto-merge if low-risk` (the launch-sheet label it
  preselects), hint unchanged (`preselects Auto-merge if low-risk on an execute PR launch`). The tick card's row keeps its name.

## Docs and rules that must follow

- `.claude/rules/board.md` — the "Settings is three pages, the page is the scope" bullet is rewritten to "the card is the scope", the new page list, and
  Runs' four pages; its "`.set-cols` survives only on GitHub › Settings and Jira › Setup" clause gains Runs › Settings; and the Jira-section bullet's
  `App` → `SettingsView` → `SharedPage` → `SourcesGroup` threading names the General page instead.
- Every user-facing string or doc line naming the old pages gets its new home, mapped as: `Settings › Shared › Sources` → `Settings › General › Sources`;
  `Settings › Shared › Reviewer` → `Settings › General › Reviewer`; `Settings › Shared` (time zone) → `Settings › General`; `Settings › Shared › Backlog
  tick` → `Runs › Settings › Backlog tick`; `Settings › Shared › Orchestrator plugins` → `Runs › Settings › Orchestrator plugins`; `Settings › Local ›
  Dispatch` (the Jira rows) → `Jira › Setup › Launch defaults`. Known sites: `client/src/lib/delivery.ts:64` (the `failed` line, user-facing),
  `client/src/components/settings/WatchdogGroup.tsx` comments, `skills/backlog-tick/tools/tick.mjs:15,74`, `skills/backlog-tick/SKILL.md:34`,
  `README.md:82,476,483,484,486`, `docs/subsystems/jira.md`, `docs/subsystems/skills.md`. The builder greps for `Settings › Shared`, `Settings › Local`,
  `Local page` and `Shared page` and leaves no hit outside `docs/superpowers/`.
- `docs/subsystems/invariants.md` — the matching section.
- `.claude/DESIGN.md` §8.6, `docs/subsystems/board.md` — the Settings and Runs descriptions.

## Left to the builder

- Card order within General and within Runs › Settings, and which column each card sits in on the two-column pages.
- Whether the Jira launch-defaults card reuses the `pill` or the `scope` prop (GitHub/Jira pages use `scope=`, Settings cards `pill=`) — pick one per page
  consistently; the card must still show it is per browser.
- Which existing suites to move versus extend; every moved card keeps its current tests passing at its new mount point.
