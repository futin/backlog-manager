# A second dashboard entry for this machine — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An added dashboard entry whose URL is Home's own becomes a *local entry*: this Mac on its own Claude account, picked per launch in `Run on`, with
Home's launch path, lock and account select.

**Architecture:** One shared function decides locality per read. The server builds a local entry as a `Machine` with `home: true`, its own id, label and
`accountId`, and Home's url, token and budgets, so every existing `m.home` branch already does the right thing; the places that read "home" as "the one Home
entry" (the two-click reservation key, the dispatch record, `machine(id)`, offers' files-project shortcut, client `Run on`, PR origin and remote claim hosts)
are changed one by one. The entries route learns `accountId`, and the remote sheet switches to Home's select while the URL typed is Home's.

**Tech Stack:** NestJS + TypeScript server, React + Vite client, jest (`test/<feature>/`), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-24-second-local-account-design.md`

**How to read this plan (the user's standing rule):** tasks specify behaviour, signatures, exact values and exact test *cases*; they never hand you literal code.
Write the bodies and the test code yourself, in the style of the suite you extend. If a task's stated fact disagrees with the code, the code wins: say so in
your report and do what the spec means. Size figures here are soft.

## Global Constraints

- A request without `machine`, or with `machine: "home"`, is Home's, and with nothing picked its spawn body is byte for byte what it was (dispatch-watchdog rule).
- A remote's launch body never carries `account`; a remote's `Machine.accountId` stays `null`.
- No route takes a URL to call: the account list is always Home's own (`HomeAccountsService` / `GET /api/dashboards/accounts`).
- The compare-and-set `mutate` in `DashboardsService.edit` stays pure: any outbound check (`checkedAccount`) runs BEFORE `edit`.
- The reader never drops a row for its `accountId`; the route's 400s live in the route only.
- Exact copy:
  - 400 `accountId is only for an entry on this machine's dashboard`
  - 400 `a dashboard on this machine picks its account; it takes no account text`
  - token hint `This machine: uses Home's token.`
  - select hint `New sessions started on this entry run on this account.`
  - existing refusals reused unchanged: `unknown account`, `<name> has no login on this machine`, `cannot check the account: the dashboard did not answer`
- Wrap new prose and comments at 160 columns; commit bodies at 72. Comments explain why, at the density of the file you edit.
- Before editing a file under a `.claude/rules/` glob by a route that does not `Read` it, read that rule file (CLAUDE.md, "Rule files"). Most files here fall
  under `dispatch-watchdog.md`, `board.md`, `orchestrator.md` or `items.md`.
- Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. `git add` named paths only.
- Run only the suites a task touches (`pnpm exec jest <paths>`), plus every `test/` hit of `grep -l <symbol> test/` for a symbol the diff adds a caller of.

## Review Focus

1. **Two clicks, two entries, one project.** Home and the local entry clicked at once for the same project must give one spawn and one 409 — the reservation
   key is per machine id today. Pinned in Task 4.
2. **Old stored data.** The live `TimifySecondary` row has `account: "Timify Secondary"`, no `accountId`, `bmUrl`/`host` defaults. It must read as local with
   nothing picked, launch with no `account` key, and save without a 400. Pinned in Tasks 2, 3 and 4.
3. **Docker vs browser address.** The server's Home URL is `http://host.docker.internal:4173`; a person may type `http://localhost:4173`. Both must be local,
   on both sides. Pinned in Tasks 1 and 7.
4. **Stop after the entry is gone.** A session dispatched on a local entry must stop on Home's dashboard when the dashboards document is unreadable and after the entry is deleted,
   never 409 "no longer configured". Pinned in Task 4.
5. **A real remote is unchanged.** Linux-style entries keep the remote path, text label, offers ladder and no usage read on a files project. Pinned in Tasks 2,
   5 and 6.

---

### Task 1: The locality test

**Files:**
- Create: `shared/local-dashboard.ts`
- Test: `test/dashboards/local-dashboard.test.ts` (Create)

**Interfaces:**
- Produces: `isThisMachine(url: string, homeUrl: string): boolean` — true when both parse as http(s) URLs with equal scheme and port and hosts that are equal
  or both in the alias set `localhost`, `127.0.0.1`, `[::1]`, `host.docker.internal` (case-insensitive). Never throws: anything that does not parse → `false`.
  Default ports count (`http://localhost` ≡ `http://localhost:80`). A path or trailing slash on either side is ignored (compare origins).

- [ ] **Step 1: Write the failing tests**, one `it` each:
  - `http://host.docker.internal:4173` vs `http://host.docker.internal:4173` → true
  - `http://localhost:4173` vs `http://host.docker.internal:4173` → true; likewise `127.0.0.1`, `[::1]`, `LOCALHOST` against it, and each alias against
    `http://127.0.0.1:4173`
  - `http://localhost:4174` vs `http://localhost:4173` → false (another port)
  - `http://linux-box:4173` vs `http://localhost:4173` → false (another host)
  - `https://localhost:4173` vs `http://localhost:4173` → false (scheme)
  - `http://localhost:4173/` vs `http://localhost:4173` → true
  - home `localhost:4173` (no scheme) → false for every url, no throw; url `''` → false
- [ ] **Step 2:** `pnpm exec jest test/dashboards/local-dashboard.test.ts` → FAIL (module not found).
- [ ] **Step 3: Implement** with `new URL` inside a try. Header comment says why the aliases exist (the server in Docker and the person in a browser name
  this Mac differently) and that the answer is never stored.
- [ ] **Step 4:** same command → PASS. `pnpm exec jest test/guards/wire-types.test.ts test/guards/lib-import-cycles.test.ts` → PASS (a new `shared/` module).
- [ ] **Step 5: Commit** `feat(dashboards): judge whether a dashboard URL is this machine's`.

### Task 2: Stored shape, reader and the machine model

**Files:**
- Modify: `shared/types.ts` (`DashboardEntry` ~3144, `DashboardEntryInput` ~3155, `DashboardsView` ~3306)
- Modify: `server/src/agents/dashboards/dashboards-file.util.ts` (`validateEntry` ~100-133)
- Modify: `server/src/agents/dashboards/dashboards.service.ts` (`machinesOf` ~87-117, `machine` ~119-124, `view` ~146-182)
- Test: `test/dashboards/dashboards-file.test.ts`, `test/dashboards/dashboards-store.test.ts`

**Interfaces:**
- Consumes: `isThisMachine` (Task 1); `isAccountId` (`server/src/settings/home-account.util.ts`).
- Produces:
  - `DashboardEntry.accountId?: string`; `DashboardEntryInput` carries it too (optional, `string | null`).
  - `DashboardsView['dashboards'][number]` gains `local: boolean` and `accountId: string | null`.
  - `Machine` for a local entry: `{ id: name, label: name, home: true, host: null, bmUrl: null, cfg: <Home's cfg>, accountId: row.accountId ?? null,
    account: row.accountId ? row.account ?? null : null, models, efforts }`.
  - `DashboardsService.machine(id)` returns a local entry by its exact id.

Rules:
- `validateEntry` (shared by route and reader): a well-formed `accountId` is kept on the entry; a malformed one (fails `isAccountId`) is dropped as a key, the
  row kept, never a 400 string. `null`/absent → no key.
- Locality uses `readAgentsConfig(env).url` (Home's effective URL, `http://127.0.0.1:4173` when `BM_AGENTS_URL` is unset).
- Label rule for `account`, in `machinesOf` and in the view: a local row shows `account` only beside an `accountId`; a not-local row shows it only when no
  `accountId` is stored. A not-local row's stored `accountId` is ignored (Machine `accountId: null`) and stays on disk. The view's `accountId` field is the
  stored id on a local row and `null` on a not-local one, set explicitly after the row spread so the spread never leaks it.
- The view for a local entry: `tokenVar: 'BM_AGENTS_TOKEN'`, `tokenSet` = Home's, `local: true`.
- `byHost` keeps skipping `home: true`, which now skips local entries too — intended: their sessions carry Home's host.

- [ ] **Step 1: Write the failing tests.**
  - file: `{name:'S', url:'http://x:1', accountId:'d2786c5b-92eb'}` keeps `accountId`; `accountId: 'bad id!'` → row kept, no `accountId`; `accountId: null` → no key.
  - store, env `BM_AGENTS_URL=http://host.docker.internal:4173`, `BM_AGENTS_TOKEN=home-token`, `BM_AGENTS_TOKEN_S=s-token`, rows `Linux` (`http://linux:4173`, account `Pro`) and `S` (`http://localhost:4173`,
    `accountId: 'acc-s'`, `account: 'Secondary'`):
    - `machines()` → `[home, Linux, S]`; S is `home: true, host: null, bmUrl: null, accountId: 'acc-s', account: 'Secondary'`, cfg url = Home's; Linux unchanged
      (`home: false, accountId: null, account: 'Pro'`).
    - `machine('S')` → S; `machine('home')` → Home; `byHost('S')` → null.
    - S's `cfg.token === 'home-token'` (never `s-token`).
    - `view()` entries: S `local: true, accountId: 'acc-s', account: 'Secondary', tokenVar: 'BM_AGENTS_TOKEN', tokenSet: true`; Linux `local: false,
      accountId: null`.
  - old data: row `S` with `account: 'Timify Secondary'` and no `accountId` at Home's URL → Machine `accountId: null, account: null`; view `account`
    absent (the key is left out, matching `account?: string`), `local: true`.
  - not local any more: same `S` with `accountId: 'acc-s'` under env `BM_AGENTS_URL=http://elsewhere:4173` → `home: false`, `accountId: null`, `account: null`
    (no label beside a stored id), view `local: false`; back under the first env → pick returns.
  - unset `BM_AGENTS_URL`: row at `http://localhost:4173` is local.
- [ ] **Step 2:** `pnpm exec jest test/dashboards/dashboards-file.test.ts test/dashboards/dashboards-store.test.ts` → the new cases FAIL.
- [ ] **Step 3: Implement** the type changes and the three service methods. Update the `Machine` doc comment ("a remote's is always `null`") to say a local
  entry carries its own pick.
- [ ] **Step 4:** same command → PASS; `pnpm run typecheck` → clean (fix every consumer the new view fields break, e.g. test fixtures building
  `DashboardsView`; `grep -rl "tokenSet" test/` lists them).
- [ ] **Step 5: Commit** `feat(dashboards): read an entry at Home's address as this machine`.

### Task 3: Saving a local entry

**Files:**
- Modify: `server/src/agents/dashboards/dashboards.service.ts` (`upsertEntry` ~190-222, reuses `checkedAccount` ~307)
- Test: `test/dashboards/dashboards-routes.test.ts`

**Interfaces:**
- Consumes: `isThisMachine`, Task 2's `accountId` on `DashboardEntry`.
- Produces: `POST /api/dashboards/entries` behaviour below. No signature change.

Behaviour — locality is judged on the request's `entry.url` against Home's effective URL. Read `body.entry.accountId` raw (before `validateEntry` drops a
malformed one) and decide outside `edit`:

| Request | Local | Not local |
|---|---|---|
| `accountId` absent | keep the stored row's `accountId` and `account` (looked up inside `mutate` by the row it replaces: `replaces` or the same name); a stored text `account` with no `accountId` is dropped | store none |
| `accountId: null` | store neither key | store none |
| `accountId: "<id>"` | `checkedAccount(id)` before `edit`; store `{accountId: id, account: name}` | 400 `accountId is only for an entry on this machine's dashboard` |
| `account` with any value but absent or `null` (`''` included, as the spec says) | 400 `a dashboard on this machine picks its account; it takes no account text` | today's text label |

A malformed id on a local entry is `checkedAccount`'s 400 `unknown account`. A local save stores `bmUrl`/`host` as sent (blank → `validateEntry`'s defaults).

- [ ] **Step 1: Write the failing tests** (env Home URL `http://host.docker.internal:4173`, accounts list stubbed as `#919`'s home-accounts tests do):
  - add `S` at `http://localhost:4173` with `accountId: 'acc-s'` (signed in, name `Timify Secondary`) → 200; stored row has both keys.
  - rename `S` → `T` with no `accountId`, account list failing (502 source) → 200, pick kept (no outbound call needed).
  - edit `S` with `accountId: null` → stored row has neither key.
  - edit the old-data row (`account: 'Timify Secondary'`, no id) with neither key → 200, `account` dropped.
  - `accountId: 'acc-s'` with url `http://linux:4173` → 400 exact copy above; nothing written.
  - `accountId: null` with url `http://linux:4173` → 200, no `accountId` stored.
  - local entry with `account: ''` → 400 (same copy as `account: 'x'`).
  - local entry with `account: 'x'` → 400 exact copy above.
  - local entry with `accountId: 'acc-out'` (signed out, name `Main`) → 400 `Main has no login on this machine`; unknown id → 400 `unknown account`; list
    unavailable → 502 `cannot check the account: the dashboard did not answer`.
  - move a local `S` with a pick to `http://linux:4173` with no `accountId` → stored row has no `accountId`.
  - Linux edit with `account: 'Pro'` → unchanged from today.
- [ ] **Step 2:** `pnpm exec jest test/dashboards/dashboards-routes.test.ts` → new cases FAIL.
- [ ] **Step 3: Implement.** Comment why `null` clears here unlike the route's other optional keys (it is `POST /home`'s rule for the same fact).
- [ ] **Step 4:** same command → PASS.
- [ ] **Step 5: Commit** `feat(dashboards): save an account pick on an entry for this machine`.

### Task 4: Launch, lock and Stop on a local entry

**Files:**
- Modify: `server/src/agents/agents.service.ts` (`spawningKey` ~307; dispatch record ~766)
- Test: `test/agents/agents-dispatch.test.ts`, `test/orchestrator/orchestrator-start.test.ts`, `test/tracker/tracker-abort.test.ts` (item Stop,
  `ItemsAbortService`), `test/agents/agents-resume.test.ts`

**Interfaces:**
- Consumes: Task 2's local `Machine` (`home: true`, own `accountId`), `machine(id)`.
- Produces: `spawningKey(project, m)` keys every `m.home` machine as `HOME_ID`; the dispatch record's `machine` is `HOME_ID` for every `m.home` machine.

Everything else is already right once the machine is `home: true` — `launchInProject` takes `opts.machine.accountId`, `spawnOrchestrate` sends
`m.accountId`, `homeOrchestrateLocks` is per project, desktop and every finish/merge mode are home-only checks. Verify, do not rewrite.

- [ ] **Step 1: Write the failing tests** (Home pick `acc-p`, local entry `S` with `acc-s`, a remote `Linux`):
  - dispatch an item with `machine: 'S'` → spawn body `account: 'acc-s'`, sent to Home's dashboard URL; `finish: 'in-place'` and `'merge'` accepted;
    `surface: 'desktop'` accepted; dispatch record `machine: 'home'`.
  - dispatch with no `machine` → body `account: 'acc-p'`; with Home's pick cleared → no `account` key (byte-identical to today's body fixture).
  - dispatch on `S` with nothing picked on S → no `account` key.
  - orchestrate with `machine: 'S'`, `mergeMode: 'merge'` → accepted, body `account: 'acc-s'`; `branch` accepted too.
  - a run live on Home for project P → orchestrate on `S` for P is the 409 `a run is already in progress for this project (…)`; and the other way round.
  - two orchestrate requests for P, one on Home and one on `S`, issued together (spawn stubbed to resolve late) → exactly one spawn, the other 409.
  - remote `Linux` launch body still has no `account` key.
  - item Stop (`tracker-abort`) on an item dispatched on `S`: with Mongo up but the `dashboards` document unreadable (`homeAloneWhileDown` reads Home
    alone) → the stop goes to Home's dashboard URL; after `S` is deleted → same, never the 409 `… was dispatched to S, which is no longer configured`. The
    Mongo-down 503 `database unavailable` (sync-off check first) stays as it is.
    Seed both through a real `POST /api/agents/dispatch` with `machine: 'S'` (store holds `S` at Home's URL; extend the suite's `dispatch()` helper to take a
    `machine`), so the record written at ~766 is what the Stop reads. Make the document unreadable by stubbing `DashboardsRepository.read` to answer
    `{ source: 'unavailable' }` after the dispatch. `recordFor(…, 'home')` would pass today and pins nothing.
  - resume of a run whose driver cannot be placed, Home pick `acc-p` and `S` present → resume body `account: 'acc-p'` (accepted fallback, spec "Resume").
- [ ] **Step 2:** run the four suites → the lock-pair race, the dispatch record and Stop-after-delete FAIL. The rest are characterisation cases that pass
  once Task 2 lands (`launchInProject` and `spawnOrchestrate` already read `m.accountId`; the run-live 409 is `homeOrchestrateLocks`): keep them, expect green.
  Add one more: a `starting` mark on Home for P refuses orchestrate on `S` for P.
- [ ] **Step 3: Implement** the two one-line keys, each with a comment citing #719 / the store-down Stop, and rewrite the `orchestrateSpawning` doc comment
  (~325), which says Home's and each remote's reservations are independent: every entry of this machine now shares Home's.
- [ ] **Step 4:** the four suites → PASS; then `grep -l spawningKey test/` and `grep -l "DispatchRecordsService\|recordFor" test/` and run the hits.
- [ ] **Step 5: Commit** `feat(agents): launch on this machine's second entry with its own account`.

### Task 5: Offers and suggestion

**Files:**
- Modify: `server/src/agents/dashboards/offers.service.ts` (`offers` ~40-80)
- Test: `test/dashboards/dashboards-offers.test.ts` (helpers in `test/helpers/offers.ts`)

**Interfaces:**
- Consumes: local `Machine`s from `machinesAndSettings()`.
- Produces: `offers(project)` — the candidate set is every machine for a tracker project, and Home plus every local entry for a files project. When that set
  has one machine, today's shortcut (Home alone, no usage read). Otherwise each candidate is judged (`judgeHome` for `m.home`) and its usage read with its own
  `accountId`; non-candidates (remotes on a files project) are not listed, as today.

- [ ] **Step 1: Write the failing tests:**
  - files project, Home (pick `acc-p`, 70 % used) + `S` (`acc-s`, 20 %) → two offers, both `home: true`; the usage reads carried `acc-p` and `acc-s`;
    strategy `headroom` → suggestion `S`, `basis: 'usage'`.
  - Home and `S` both on `acc-p` → one usage reading serves both (one read for that account).
  - files project, Home + `Linux` → Home alone, no usage read (unchanged).
  - files project, Home only, no document → today's answer, no usage read.
  - tracker project, Home + `S` + `Linux` → three offers; `S` judged as Home is (dashboard gate), never `remoteProject`'d.
  - characterisation, passes once Task 2 lands: `GET /api/dashboards/machines` (`test/dashboards/dashboards-machines.test.ts`) lists `S` with Home's
    health budget and `S`'s own account's usage.
- [ ] **Step 2:** `pnpm exec jest test/dashboards/dashboards-offers.test.ts` → new cases FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** same + `test/dashboards/dashboards-suggest.test.ts test/dashboards/dashboards-machines.test.ts test/dashboards/dashboards-usage.test.ts` → PASS.
- [ ] **Step 5: Commit** `feat(dashboards): offer this machine's second entry for every project`.

### Task 6: Client — Run on, origin links, remote claims

**Files:**
- Modify: `client/src/hooks/useRunOn.ts` (~72-107), `client/src/lib/dashboards.ts` (`machineLabelByHost` ~186), `shared/pr-origin.ts` (`OriginView` ~76,
  `resolveOrigin` ~90-96), `client/src/components/board/BoardView.tsx` (~518), `client/src/components/github/PrRow.tsx` (~236, `dashboards.length > 0`
  reads any row as "another dashboard": count non-local rows)
- Test: `test/ui/run-on.test.tsx`, `test/github/pr-origin.test.ts`, `test/dashboards/dashboards-client.test.ts`

**Interfaces:**
- Consumes: view entries' `local` (Task 2).
- Produces: `useRunOn().request` is `{ machine }` whenever the chosen offer is not `HOME_MACHINE`, `{}` for Home. `remote` keeps meaning "another machine"
  (`!offer.home`) for every other use. `OriginView.dashboards[i].local?: boolean`; `resolveOrigin`, `machineLabelByHost` and `remoteHosts` skip local entries.

- [ ] **Step 1: Write the failing tests:**
  - run-on: offers Home + `S` (both `home: true`), pick `S` → `request` `{ machine: 'S' }`, `remote` false, no PR-only lock; pick Home → `request` `{}`.
  - pr-origin: view with a local `S` whose `host` is `S`, origin `machine: 'S'` → not `remote` (null, or home when it equals `home.machine`); a stamp with no
    machine and only local entries → `{ kind: 'home' }` (local entries do not count as "another dashboard").
  - client lib: one view with local `S` and remote `Linux` (host `linux`): `machineLabelByHost(view, 'S')` → null, `machineLabelByHost(view, 'linux')` →
    `Linux`. Put the same `Linux` row in the run-on fixture (pick it → `remote` true, `request` `{ machine: 'Linux' }`) and the pr-origin fixture (origin
    `machine: 'linux'` → `remote` `Linux`).
  - `remoteHosts`: extract the BoardView set into an exported helper in `client/src/lib/dashboards.ts` (`remoteHostsOf(view): ReadonlySet<string>`), test
    it holds `linux` and not `S`.
- [ ] **Step 2:** run the three suites → new cases FAIL.
- [ ] **Step 3: Implement.** `grep -rn "remoteHosts\|machineLabelByHost\|resolveOrigin" client/src shared` and check every caller reads the skip as intended.
- [ ] **Step 4:** the three suites + every `grep -l "useRunOn\|resolveOrigin\|machineLabelByHost" test/` hit → PASS.
- [ ] **Step 5: Commit** `feat(board): run on this machine's second entry from the launch sheets`.

### Task 7: Settings — the sheet and the list

**Files:**
- Modify: `client/src/components/settings/DashboardSheet.tsx` (`RemoteSheet` ~166-282, `AccountSelect` ~328), `client/src/components/settings/DashboardsPage.tsx`
  (rows ~157-170, remote sheet wiring ~318-330), `client/src/components/settings/DashboardsList.tsx` (pill ~51) if the row shape needs it
- Test: `test/settings/settings-dashboards.test.tsx`

**Interfaces:**
- Consumes: `isThisMachine` (Task 1), `view.home.url`, `fetchHomeAccounts` (`client/src/lib/dashboards.ts`), `homeAccountOptions` / `DEFAULT_ACCOUNT`
  (`client/src/lib/home-accounts.ts`),
  view entries' `local` and `accountId` (Task 2), Task 3's route.
- Produces: `RemoteSheet` takes `homeUrl: string`. Its save sends `DashboardEntryInput` with `accountId` (id or `null`) or neither account key, per below.

Behaviour, while `isThisMachine(url typed, homeUrl)`:
- `Account` is Home's select (`AccountSelect`, `homeAccountOptions(list, stored)` with the entry's stored pick), hint `New sessions started on this entry run on
  this account.` Where `homeAccountOptions` returns `null` (Home would draw its free-text field), draw no Account field.
- Board URL and Machine name hidden; save sends them blank. Token hint `This machine: uses Home's token.`
- Save: select on `DEFAULT_ACCOUNT` → `accountId: null`; on an id → that id; no field drawn → neither key. Never `account`.
- URL changed to another machine → the usual fields return, Board URL and Machine name blank, Account the text field (empty).
- List: a local row has `home: true` (the `this machine` pill) and its detail shows Home's token line; Remove stays offered.

- [ ] **Step 1: Write the failing tests:**
  - edit `S` (local, two accounts listed, stored `acc-s`) → select shows `Timify Secondary`, no Board URL / Machine name inputs, both hints exact; pick the
    default and save → body `entry.accountId === null`, no `account`, `bmUrl`/`host` absent or blank.
  - accounts list unavailable and nothing stored → no Account field; save body has neither key.
  - type `http://linux:4173` over the URL → Board URL, Machine name and the text Account field appear, blank.
  - add a new entry typing `http://localhost:4173` while `view.home.url` is `http://host.docker.internal:4173` → local mode.
  - list: `S` row shows `this machine`; `Linux` does not.
- [ ] **Step 2:** `pnpm exec jest test/settings/settings-dashboards.test.tsx` → new cases FAIL.
- [ ] **Step 3: Implement.** Keep one `AccountSelect`; no second copy of Home's option logic (`test/guards/one-home.test.ts`).
- [ ] **Step 4:** same + `test/settings/home-accounts.test.ts test/guards/one-home.test.ts test/guards/design-guards.test.ts test/guards/ui-kit-guard.test.ts` → PASS.
- [ ] **Step 5: Commit** `feat(settings): pick the account of this machine's second dashboard entry`.

### Task 8: Rules and docs

**Files:**
- Modify: `.claude/rules/dispatch-watchdog.md` (dashboards bullet ~151-170: stored row shape gains `accountId?`; "a machine id is `home` or a remote's
  `name`" → also a local entry's; "a remote's `Machine.accountId` is always `null`" → add the local entry; the two new 400s; the files-project offers
  candidate set; line ~102 "a (machine, project) reservation" → this machine's entries share Home's; ~183 "home first and then the remotes" → local
  entries are listed among them), `.claude/rules/board.md` (`Run on` sends `machine` for a local entry; the sheet's local mode), `docs/subsystems/api.md`,
  `docs/subsystems/board.md`, `docs/subsystems/invariants.md`, `CLAUDE.md` (Layout `shared/` list gains `local-dashboard.ts`, if `test/guards/claude-rules.test.ts`'s byte budget allows; else skip it and say so)
- Test: `pnpm exec jest test/guards` (rule-file and doc guards)

- [ ] **Step 1:** Write each change as a mechanism in its rule file and the reasoning in `invariants.md` (CLAUDE.md: rule files hold mechanism, never the
  reasoning). Cite `docs/subsystems/` or `docs/*.md`, never `docs/superpowers/`. Keep "no document → home only, no usage fetched": it stays true.
- [ ] **Step 2:** `pnpm exec jest test/guards` → PASS.
- [ ] **Step 3: Commit** `docs: describe a dashboard entry for this machine`.

### Task 9: /ui-verify

No mocks were picked for this change; verify against the spec's "The sheet" and "The list" sections.

- [ ] **Step 1:** Invoke `/ui-verify` for Settings › Dashboards (edit `S` local, edit `Linux`, add with a typed local URL) and an item's `Run on` with Home + `S`.
  Use a server you start yourself on free ports and kill by its recorded pid; do not touch the user's running compose stack on 4322/5177.
- [ ] **Step 2:** Fix defects on the branch; commit `fix(settings): <what>` per defect.
