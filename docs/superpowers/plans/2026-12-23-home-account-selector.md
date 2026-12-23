# Home account selector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans (recommended here) to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Settings › Edit Home picks one of the home dashboard's Claude accounts, and every new session this board starts on Home runs on it.

**Architecture:** The pick is stored as `home.accountId` in the `dashboards` settings document and sent as `account` on home spawn bodies. A resume names the account its
run's driver session is on. Usage readings and usage holds become per account; the hold becomes one file per account, written by `orchestrate.mjs` as today.

**Tech Stack:** NestJS + jest (`test/<feature>/`), React + testing-library (jsdom), plain Node ESM tools with `node --test` beside them. No new dependency.

**Spec:** [`docs/superpowers/specs/2026-12-23-home-account-selector-design.md`](../specs/2026-12-23-home-account-selector-design.md)

**Override of the writing-plans template:** this plan names behaviour, signatures and exact test cases, not literal code. Test steps list cases and expected values; the
implementer writes the assertions in the suite's own style, and may disagree with a detail here by saying so in the ledger. Line counts are soft.

## Global Constraints

- Work only in `.worktrees/home-account-selector`, branch `feat/home-account-selector`. `pnpm install` first: the worktree has no `node_modules`. Never commit
  `pnpm-lock.yaml`.
- Read before editing: `.claude/rules/dispatch-watchdog.md`, `orchestrator.md`, `board.md`, `skills.md`, `tick.md`, `tests.md`, `database.md`, `items.md`,
  `jira.md`; `.claude/DESIGN.md` for Task 6.
- Copy, exactly:
  - hint `New sessions this board starts on Home run on this account.`
  - options `Studio Secondary · Max 5× · 5 h 15% · week 6%`, `Dashboard default · Studio Main`, `Dashboard default`
  - options `Studio Secondary · no login`, `Studio Secondary · not found`; while the list loads, `Loading accounts…`
- Errors, exactly: 400 `unknown account` · 400 `<name> has no login on this machine` · 400 `send account or accountId, not both` ·
  502 `cannot check the account: the dashboard did not answer` · a launch's dashboard 409 as `<name>: <the dashboard's sentence>`.
- An account id is valid when it matches `^[A-Za-z0-9-]{1,64}$`. Anything else is a 400 `unknown account` in a body, dropped from a stored document, and never
  part of a file name.
- A launch refused for its account is never retried without it. No e-mail, folder, token or dashboard URL reaches the browser.
- `skills/` tools stay dependency-free and share no import with `server/`; a rule both need is a twin, with a comment naming the other side.
- Comments say why, at 160 columns. Docs cite `docs/subsystems/`, never `docs/superpowers/`.
- Run only the suites a task names, plus every `test/` hit of `grep -l <symbol> test/` for a shared symbol it gains a caller of. CI runs the full suite.
- On this machine give test runs their own `TMPDIR` (an empty scratch folder) and jest `--maxWorkers=4`: the system one holds over 65,000 entries, and the
  launcher's sweep of it took over 15 minutes. `MongooseServerSelectionError` or `Instance failed to start` is load, not a defect: rerun that suite alone before
  believing it. Baseline on 2026-12-23: the four skill suites 271/271, and `test/dashboards`, `test/watchdog`, the settings suite and the two guards green.
- Commits: conventional title, 72-column body, ending `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. The dashboard's default changed while a run was paused, with nothing picked: the resume still names the run's own account (Task 2).
2. The picked account's login is removed after it was picked: launch gives one named 409, the sheet shows `no login` still selected, and other fields still save
   (Tasks 1, 2, 6).
3. An older dashboard without `GET /api/accounts`: the text field stays, launches carry no `account`, usage reads as today (Tasks 1, 3, 6).
4. An unstamped `usage-hold.json` left by an older installed skill, beside a per-account file: the later one wins for that account (Tasks 4, 5).
5. Tests on a developer's machine that has a real `~/.claude.json`: the hold suites must not pick up its account (Task 4).

---

### Task 1: Store the pick and list the accounts

**Files:**
- Create: `server/src/settings/home-account.util.ts` (pure; `agents/` and `orchestrator/` both import it), `server/src/agents/dashboards/account-list.util.ts`
  (the one fetch of the route), `server/src/agents/dashboards/home-accounts.service.ts`
- Modify: `shared/types.ts` (`HomeEntry` :3156, `DashboardsView` :3286, two new types), `server/src/agents/dashboards/dashboards-file.util.ts` (`normaliseHome`
  :135), `dashboards.service.ts` (`Machine` :27, `machinesOf`, `view`, `setHome` :248), `dashboards.controller.ts`, `server/src/agents/agents.module.ts`
- Docs: `docs/subsystems/api.md`, `.claude/rules/dispatch-watchdog.md` (the settings shape at :143 and the outbound-read list at :166)
- Test: create `test/dashboards/home-accounts.test.ts`; extend `dashboards-file.test.ts`, `dashboards-store.test.ts`, `dashboards-routes.test.ts`

**Interfaces — Produces:**
- `HomeAccount { id: string; name: string; plan: string | null; signedIn: boolean; fiveHourPct: number | null; weekPct: number | null }`
- `HomeAccounts { accounts: HomeAccount[] | null; defaultId: string | null }`
- `HomeEntry.accountId?: string`, `Machine.accountId: string | null` (always `null` on a remote), `DashboardsView['home'].accountId: string | null`
- `isAccountId(v: unknown): v is string` and `pickedAccountId(rawDashboardsDocument: unknown): string | null` in `home-account.util.ts`
- `fetchAccountList(cfg: AgentsConfig): Promise<AccountList>`, never throws, where `AccountList` is `{ kind: 'ok'; entries: AccountEntry[]; defaultId: string |
  null }`, `{ kind: 'absent' }` (a 404: a dashboard too old for the route), `{ kind: 'off' }` or `{ kind: 'failed' }`
- `AccountEntry { id: string; name: string; plan: string | null; signedIn: boolean; usageStatus: string | null; usage: unknown }` — `usage` stays as received,
  because `UsageService`'s own window reader needs its `resetsAt`
- `HomeAccountsService.read(): Promise<AccountList>` and `list(): Promise<HomeAccounts>`, its wire form: `accounts: null` for all but `ok`. It depends on
  `readAgentsConfig()` only, so `DashboardsService` can inject it without a cycle.
- `GET /api/dashboards/accounts` → `HomeAccounts`, always 200, unguarded like the other GETs

- [ ] **Step 1: Write the failing tests**
  - `list()`: three accounts map to the six fields — A 44/69 on `Pro`, B 15/6 on `Max 5×` and the default, C without a login, in that order — percentages from
    `usage.fiveHour.utilization` / `usage.sevenDay.utilization`, clamped to 0–100; the default's id is kept; the upstream body's `email`-like and unknown keys
    are absent from the answer. `usage: null` gives both percentages `null`.
  - `list()` answers `{ accounts: null, defaultId: null }` for: BM_AGENTS off (and makes no request), a 404, a thrown fetch, a body without an `accounts` array,
    and a hang past 5 s (fake clock, as `dashboards-usage.test.ts` does it). An entry without a valid id or name is dropped, the rest stay.
  - `read()` answers `absent` for a 404, `off` with BM_AGENTS off, and `failed` for a 500, a hang and a body without the array.
  - `pickedAccountId`: a stored id; `null` for no document, no `home`, and an invalid id.
  - Stored document: a valid `accountId` survives normalisation; `''`, a number and `../x` are dropped, and `account` beside them stays.
  - `setHome`: one test per row of the spec's save table. The stored pair for a listed id is `{ accountId, account: <its name> }`; a name over 40 characters is
    cut to 40. A body with only `label` makes no request to the dashboard, also when an `accountId` is stored whose account has no login.
  - `view()` and `machines()` carry `accountId`; a remote's is `null` even if its stored entry has the key.
- [ ] **Step 2: Run** `pnpm exec jest test/dashboards` — the new cases fail, the old ones pass.
- [ ] **Step 3: Implement.** The outbound read uses `startDeadline` / `raceDeadline` / `releaseBody` as `usage.service.ts` does. `setHome` reads the list before
  `edit()`, because the compare-and-set's mutate must stay pure.
- [ ] **Step 4: Run** `pnpm exec jest test/dashboards test/guards` and `pnpm run typecheck` side by side — both pass.
- [ ] **Step 5: Commit** `feat(dashboards): store a picked Home account and list the dashboard's`

### Task 2: Launch and resume on the account

**Files:**
- Modify: `server/src/agents/agents.service.ts` (`launchInProject` :765, `orchestrate` spawn :1137, `spawnResume` :1478, the stop spawn :1764, `launch`),
  `server/src/agents/dashboard-sessions.util.ts` (`toRow` :62), `shared/types.ts` (`DashboardRow` :1295)
- Docs: `docs/subsystems/api.md`, `.claude/rules/dispatch-watchdog.md`, `.claude/rules/orchestrator.md`, a new entry in `docs/subsystems/invariants.md`: a
  resumed run keeps its account
- Test: extend `test/agents/agents-dispatch.test.ts`, `agents-dispatch-remote.test.ts`, `agents-dispatch-pr-resolve.test.ts`, `agents-resume.test.ts`,
  `agents-stop.test.ts`, `test/orchestrator/orchestrator-start.test.ts`, `test/jira/agents-dispatch-jira.test.ts`, `test/server/outage.test.ts`

**Interfaces:**
- Consumes: `Machine.accountId`, `Machine.account`, `HomeAccountsService.read` (the name of an account that is not the picked one)
- Produces: `DashboardRow.accountUuid?: string` (`shared/types.ts` :1295, set only for a valid id); `readDriverAccount(cfg: AgentsConfig, sessionId: string |
  null): Promise<DriverAccount>` in `dashboard-sessions.util.ts`, never throws, `DriverAccount` being `{ kind: 'account'; id: string } | { kind: 'none' } | {
  kind: 'failed'; error: unknown }`; `resume(project, origin, driver?: DriverAccount)`, which reads the row itself only when `driver` is absent or `failed`; a
  private helper on `AgentsService` that answers the picked `{ id, name } | null`, used by every home launch

- [ ] **Step 1: Write the failing tests** (picked = B, run's driver on A, so the two never coincide)
  - Nothing picked: the item, orchestrate, Jira, PR-resolve and stop bodies have no `account` key. The existing byte-exact body tests stay untouched and green.
  - B picked: each of those five carries `account: B`, and so does an item launch into the desktop app. A remote launch never does. `openDesktop`'s body is
    unchanged.
  - The dashboard answers 409 `account is not signed in`: the client gets 409 `<B's name>: account is not signed in`, after exactly one spawn call. Any other
    refusal is verbatim, as before: the prefix applies only to the five account sentences of the dashboard's `launchAccount` (`unknown account`, `account is not
    signed in`, `account folder holds another account`, `account does not share its sessions`, `launches cannot be recorded`).
  - Resume, one test per row of the spec's resume table: row A with B picked → A; row A with nothing picked → A; no driver, a 404, `accountUuid: null` and a row
    without the key → B, and no key when nothing is picked; a 500 from the row route → 502, no spawn, and the resume lock is free again (an immediate second
    resume is not `RESUME_LOCKED_CODE`).
  - A resume refused with one of the account sentences while on A names A by the dashboard's list, or says the sentence alone when the list cannot be read.
  - Mongo down: item launch and orchestrate answer 503 with no spawn; Stop still posts its session, without `account`; a files project's resume whose
    row names A still goes out on A; one that needs the pick (no driver, and separately a 404) answers 503 with no spawn and a free resume lock.
- [ ] **Step 2: Run** the eight suites; only new cases fail.
- [ ] **Step 3: Implement.** Read the row inside `spawnResume`, after the lock: its `catch` already frees the lock. Where the caller resolved `Machine` already,
  use its `accountId` instead of a second store read.
- [ ] **Step 4: Run** the eight suites plus `test/watchdog`, `test/guards/claude-rules.test.ts` and `pnpm run typecheck`, in parallel — pass.
- [ ] **Step 5: Commit** `feat(agents): run Home launches on the picked account`

### Task 3: Read usage per account

**Files:**
- Modify: `server/src/agents/dashboards/usage.service.ts`, `usage-hold.service.ts` (`homeFiveHour` :44), `dashboards.controller.ts` (`usage` :61)
- Docs: `docs/subsystems/api.md`, `.claude/rules/dispatch-watchdog.md` :170-173
- Test: extend `test/dashboards/dashboards-usage.test.ts`, `usage-hold.test.ts`, `dashboards-routes.test.ts`, `dashboards-machines.test.ts`,
  `dashboards-offers.test.ts`

**Interfaces:**
- Consumes: `Machine.accountId`, `fetchAccountList`, `AccountList`, `AccountEntry`
- Produces: `UsageService.read(m: Machine, nowMs: number, accountId: string | null = m.accountId): Promise<{ usage; ageMs; listAbsent?: true }>` — `null` means
  the dashboard's default, read as today; `listAbsent` is set only when an account was asked for and the list was `absent`, and `homeFiveHour` then reads the
  default; `UsageHoldService.homeFiveHour(nowMs: number, accountId: string | null = null)`; `GET /api/dashboards/usage?account=<id>`

- [ ] **Step 1: Write the failing tests** (A at 44/69, B at 15/6)
  - `read` with B asks `/api/accounts` and `/api/usage/profile?account=B`, never `/api/account`, and gives 15/6. With `null` it asks today's two routes.
  - B then A within 60 s are two entries: no answer of one is served for the other. The same account twice within 60 s is one pair of requests.
  - B absent from the list, `usageStatus` other than `ok`, or a failed `/api/accounts` → no reading, by the same stale rules as today.
  - Meters and offers for Home follow the pick; a remote's reads are unchanged.
  - Tick route: with B picked and no parameter → today's default reading. `?account=A` → 44. An unlisted or malformed id, or a
    repeated parameter → `{ usage: null }`. `?account=A` while the list route is a 404 → today's default reading; while it is a 500 or a timeout →
    `{ usage: null }`.
- [ ] **Step 2: Run** `pnpm exec jest test/dashboards` — new cases fail.
- [ ] **Step 3: Implement.** Cache and in-flight key: url plus account id, or url alone for the default. `fetchedAt` stays the time of this server's fetch.
- [ ] **Step 4: Run** `pnpm exec jest test/dashboards test/guards/claude-rules.test.ts` and typecheck — pass.
- [ ] **Step 5: Commit** `feat(dashboards): read usage for the account the work runs on`

### Task 4: One hold file per account, in the tools

**Files:**
- Modify: `skills/backlog-orchestrate/tools/orchestrate.mjs` (:5981-6095), `skills/backlog-tick/tools/tick.mjs` (`readUsageHoldTwin` :442, gate 3d :524)
- Docs: `skills/backlog-orchestrate/references/usage-limit.md` (the file names; `A wrong hold`; rebuild the stack before `plugin:sync`),
  `references/recovery.md` :123, `skills/backlog-tick/SKILL.md` :55, `.claude/rules/orchestrator.md` :50, `skills.md` :70, `tick.md`,
  `docs/subsystems/skills.md` :313, `invariants.md` :89 and :181
- Test: extend `skills/backlog-orchestrate/tools/orchestrate-limit.test.mjs`, `orchestrate-watch.test.mjs`, `orchestrate-cleanup.test.mjs` (:560 reads the hold
  file), `skills/backlog-tick/tools/tick.test.mjs`

**Interfaces — Produces:**
- `ownAccountUuid(env = process.env): string | null` in `orchestrate.mjs`, with a twin in `tick.mjs`: `oauthAccount.accountUuid` from
  `$CLAUDE_CONFIG_DIR/.claude.json` when the variable is set, else `<home>/.claude.json`; `null` for a missing, unparseable or invalid one
- `usageHoldPath(accountUuid: string | null = null)`: `usage-hold-<uuid>.json`, or `usage-hold.json` for `null`
- `readUsageHold(nowMs, accountUuid = null)` reads that one file
- `writeUsageHold(input, nowMs, accountUuid = ownAccountUuid())` writes that one file, and keeps a later future hold only within it; it still
  returns the hold now on disk in that file, so the queue item's `limit.until` is this account's

- [ ] **Step 1: Isolate the suites.** Give every test that writes or reads a hold its own `HOME` and no `CLAUDE_CONFIG_DIR`. Run them: still green, before any
  change.
- [ ] **Step 2: Write the failing tests**
  - `ownAccountUuid`: from the config folder; from home; folder set but without the file → `null`, not home's; broken JSON, no `oauthAccount`, and `../x` →
    `null`.
  - The writer with login A writes A's file and leaves `usage-hold.json` alone; with no login it writes `usage-hold.json`.
  - A's hold until 12:00 exists and B hits a limit until 09:00: B's file says 09:00, A's still 12:00, and B's queue item has `limit.until` 09:00. Within A's
    file, 09:00 never replaces a future 12:00.
  - `tick decide` on A: held by A's file; not by B's; held by `usage-hold.json`; with both A's and the shared file the reason names the later `until`. No own
    account: any file holds.
  - `tick decide --max-usage 80` on A asks `/api/dashboards/usage?account=A`; without an own account it asks the bare path.
- [ ] **Step 3: Run** the four suites side by side with `node scripts/test-tmpdir.mjs` as `test:skills` does, limited to these files — new cases fail.
- [ ] **Step 4: Implement**, then fix the prose: the driver decides from the item's own `limit.until` (`status --json`), not from a hold file it would have to
  name.
- [ ] **Step 5: Run** the four suites and `orchestrate-prompts.test.mjs`, and `pnpm exec jest test/guards/claude-rules.test.ts` — pass.
- [ ] **Step 6: Commit** `feat(orchestrate): keep one usage hold per Claude account`

### Task 5: Hold and pill per account, in the server

**Files:**
- Modify: `server/src/orchestrator/usage-hold.util.ts`, `watchdog-state.service.ts` (:439-453), `orchestrator.controller.ts` :108,
  `server/src/agents/dashboards/usage-hold.service.ts`, `server/src/agents/watchdog.service.ts` (:417-438, `visit`)
- Docs: `docs/subsystems/api.md` :482, `board.md` :247, `.claude/rules/dispatch-watchdog.md`, `board.md` :204, `orchestrator.md`
- Test: extend `test/dashboards/usage-hold.test.ts`, `test/watchdog/watchdog-sweep.test.ts`, `watchdog-state.test.ts`,
  `test/orchestrator/orchestrator-runs.test.ts`

**Interfaces:**
- Consumes: Task 3's `UsageService.read`, Task 2's `readDriverAccount` and `resume`'s third parameter, Task 1's `HomeAccountsService.read` and
  `pickedAccountId`, Task 4's file names
- Produces: `readHoldFiles(accountId: string | null, nowMs: number): UsageHold | null` — the later of the shared file and that account's; every
  `usage-hold*.json` for `null`. `UsageHoldService.current(nowMs, accountId: string | null)`. `WatchdogStateService` keeps the last sweep's meter per account,
  the default's id, and the hold it last applied to a run.

- [ ] **Step 1: Write the failing tests**
  - `readHoldFiles`: A's file does not hold B; the shared file holds both; the later wins; `null` reads all; a temp file (leading dot) and
    `usage-hold-../x.json`-like names are ignored; a missing directory is no hold.
  - Sweep with crashed runs on A and B, A at 100%, B at 15%: A gets one `held` line and no spawn, B resumes. Two crashed runs on A, neither held, cost two row
    reads in all (the sweep hands its answer to `resume()`) and one usage read.
  - Row unreadable: any hold holds the run, and with none the visit goes on to `resume()`. Row 404 or Unknown, each with the
    picked and the default account in opposite states: with B picked, A the default, A full → resumes; B full → held; nothing picked, A full → held.
  - Nothing picked, one crashed run whose row names no account: the sweep reads the account list once, and the default's meter comes from today's two routes.
    With an account picked, the default's id is not looked up.
  - Fresh runs cost no row read. Spawning disabled: no outbound call at all, as today.
  - Runs route, still without a dashboard call: B picked and A held → `usageHold: null`; A picked → A's hold; `Dashboard default` with the default's id never
    read, or read over 10 minutes ago → any hold; read → only the default's file and the shared one; B picked, B free, a crashed run on A held by the last sweep
    → A's hold; settings unreadable → any hold, status 200.
- [ ] **Step 2: Run** the four suites — new cases fail.
- [ ] **Step 3: Implement.** The route reads the pick as `pickedAccountId((await settings.get('dashboards'))?.value)` through `SettingsRepository`, which
  `OrchestratorModule` already has from `SettingsModule`. Nothing under `orchestrator/` may import from `agents/` (`test/guards/server-layering.test.ts`). The
  read decorates a display, so it degrades and never throws.
- [ ] **Step 4: Run** the four suites, `test/guards/claude-rules.test.ts`, `test/guards/server-layering.test.ts`, every hit of `grep -l usageHold test/ -r`, and
  typecheck, in parallel — pass.
- [ ] **Step 5: Commit** `feat(watchdog): hold a run only for its own account's limit`

### Task 6: The select on the Home sheet

**Files:**
- Create: `client/src/lib/home-accounts.ts`
- Modify: `client/src/components/settings/DashboardSheet.tsx` (`HomePatch` :45, `HomeSheet` :82), `DashboardsPage.tsx`, `client/src/components/ui/Select.tsx`
  (an option may be `disabled`), `client/src/lib/dashboards.ts`, `styles.css` only if the field needs it
- Docs: `docs/subsystems/board.md`, `.claude/rules/board.md`, `.claude/DESIGN.md` if `Select`'s entry describes its options
- Test: create `test/settings/home-accounts.test.ts`; extend `test/settings/settings-dashboards.test.tsx`

**Interfaces:**
- Consumes: `HomeAccounts`, `DashboardsView['home'].accountId`
- Produces: `homeAccountOptions(list: HomeAccounts, stored: { id: string; name: string | null } | null): { value: string; label: string; disabled?: boolean }[]
  | null` — `null` means "draw the text field". The default's value is `''`. `HomePatch` sends `account` in text mode, or `accountId` only when it changed.

- [ ] **Step 1: Write the failing tests**
  - Labels: the five option strings above, and `Studio Secondary` alone for a stored one when the list could not be read; plan missing → `Studio Secondary · 5 h
    15% · week 6%`; no percentages → `Studio Secondary · Max 5×`; 87.4 prints `87%` as `usagePercent` does.
  - `null` for: fewer than two accounts, `accounts: null`, each with nothing stored. With an account stored, both give the default and that account; with
    `accounts: null` it reads by its stored name alone, never `not found`.
  - A stored account without a login is selected and disabled; a stored unlisted one is `not found`, selected, and named by the stored label, or by its id if
    there is none.
  - Sheet: picking B and Save posts `accountId: B` and no `account`; changing only the label posts neither; `Dashboard default` posts `accountId: null`; a 400
    shows the server's sentence.
  - While the list loads the field is a disabled select reading `Loading accounts…`, and Save works for the other fields. No request before the sheet opens.
  - The remote sheet still has its text field.
- [ ] **Step 2: Run** `pnpm exec jest test/settings` — new cases fail.
- [ ] **Step 3: Implement.** The visible caption is `Account`, bound as the sheet's other fields are; the list is read once per open.
- [ ] **Step 4: Run** `pnpm exec jest test/settings test/ui test/guards`, typecheck and `pnpm run build`, in parallel — pass.
- [ ] **Step 5: Commit** `feat(settings): pick Home's Claude account from a list`

### Task 7: See it work

- [ ] **Step 1:** Start this branch's API and client on free ports, recording each pid, against a scratch database name and scratch `BM_ORCH_HOME`, never the
  live stack's. Stop only those pids.
- [ ] **Step 2:** Invoke `/ui-verify` on Settings › Dashboards › Edit Home against the spec's sheet table: two accounts, one stored and `not found`, one `no
  login`, `accounts: null`, a 40-character name; desktop and 375 px wide; light theme.
- [ ] **Step 3:** With a stub dashboard that records bodies, pick the second account and start an item launch: the recorded body has its id. Do not start a real
  session.
- [ ] **Step 4:** Read the live dashboard's `GET /api/accounts` through the branch's `GET /api/dashboards/accounts`: both accounts are listed, and no e-mail is
  in the answer.
- [ ] **Step 5:** Fix what this finds, with a test per defect, and commit.
