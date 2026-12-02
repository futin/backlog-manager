# GitHub › PRs: pipeline track, merge at once, refresh — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the PR page's pills, merge Confirm and three layouts with a 4-cell pipeline track, a next-move button that merges at once, a List + Cards
pair, a visible merge flow (merging → merged in place → fold into receipts) and a forcing Refresh control backed by a new `POST /api/prs/refresh`.

**Architecture:** Pure derivations in `client/src/lib/` (track cells, next move, List groups, merge-flow state) feed shared row parts used by both layouts;
`PullRequestsView` owns the page state (merging set, merge records, held snapshots, refresh presses). The server adds `createdAt` to the row and one guarded
read-only POST inside `tracker/`.

**Tech Stack:** NestJS (server), React 18 + Vite (client), jest + Testing Library (jsdom), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-02-prs-track-redesign-design.md` — read it whole before Task 1; every task cites the sections it builds. Mocks:
`docs/superpowers/specs/2026-12-02-prs-track-mockups/` (`B-Track`, `D-MergeFlow`, `E-List`, `F-Kept` `.dc.html`). Where a mock and the spec disagree, the
spec wins — its "Where the mocks lose" list names each case.

**Plan convention (overrides the writing-plans template):** this plan gives behaviour, names, signatures and exact test cases — **never literal code**. A
code block appears only for an exact copy string or an algorithm the signature and tests do not determine. Disagree with a name or a split when the code
says otherwise; record why in the commit body. Size is a soft budget, never a reason to drop a rule.

## Global Constraints

- pnpm only. Ports: API 4322, Vite 5177. Every server route lives under `/api`.
- Read `.claude/rules/board.md` before editing `client/src/**` or `shared/theme.css`; `.claude/rules/tracker.md` and `.claude/rules/security.md` before
  editing `server/src/tracker/**`; `.claude/rules/items.md` before `shared/types.ts`; `.claude/rules/tests.md` before `test/**`; `.claude/DESIGN.md` §8.11
  and §8.8 before any PR view or motion CSS.
- Comments explain *why*, at the repo's existing density; wrap new prose at 160 columns; commit bodies at 72.
- No new write to GitHub: merge, auto-merge arm/disarm, update branch, resolve stay the only writes (spec §2 non-goals).
- No moving bar or hairline anywhere. The only motion: the `run` cell's stripes, the merging spinner tile, the refresh icon's spin — each frozen under
  `prefers-reduced-motion: reduce` (spec §4.9).
- Copy strings are the spec's, verbatim: `Merging…`, `Resolving…`, `Updating…`, `Auto-merge on`, `Auto-merge`, `Update`, `Resolve`, `Merge`, `Blocked`,
  `Merged into <base> · <method> · just now`, `Merged into <base> · just now` (already-merged), `Refresh`, `Refreshing…`, `refreshing…`, `not read yet`,
  `No pull request in this group.`, `no answer from GitHub yet — the next read shows whether it merged`, `merges into <base> now`, `· default`,
  `no merge method allowed`, the five group names and hints (spec §4.6), the cell words (spec §4.1).
- Jest suites sit one level down in `test/<feature>/`. Run only the suites a task touches; before each commit `grep -l <symbol> test/` for every shared
  symbol the task adds a caller of or removes, and run those hits too. CI runs the full suite — never run all of `pnpm test` locally.
- Commit with `git add <paths>` then `git commit` as separate commands; trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.
- Fixtures discriminate: every asserted field gets a distinct value; per-repo logic uses at least 2 repos; `createdAt` and `updatedAt` differ in every
  fixture that sorts.
- `client/src/lib/` must stay free of import cycles (`test/guards/lib-import-cycles.test.ts`). The one direction for the PR libs is `prs.ts` ←
  `pr-track.ts` ← `pr-layouts.ts` ← `pr-merge-flow.ts` (each may import only modules to its left). Every task that touches one of them (3, 4, 5, 6, 9, 10)
  adds that guard to its run.

## Review Focus

1. Two merges in flight across two repos, one refused: the refused row returns to `Merge` with its red line, the other's merged-in-place row holds until
   no merge is in flight, and the refused one never triggers the fold — Task 8b test `fold waits for the last answer and ignores a refusal`.
2. A poll answer landing while a merged-in-place row's PR has left the payload: the row must stay in its slot (held snapshot), in its group, and its repo
   card must not move or vanish — Task 8b test `held row survives a read without its PR`, Task 9 test `repo with only a held row keeps its card and slot`.
3. Refresh pressed during a poll: no second request in flight, the press's payload wins, the update-mark timer's `refresh()` still gets a payload — Task 7
   test `press during a poll becomes the follow-up`.
4. Armed PR on a sync-off repo: Merge cell `sync off`, main half `Auto-merge on` dashed and `aria-disabled`, group Parked — Task 3, Task 4 and Task 5 (`armed + sync off → parked`) tests.
5. Reduced motion: stripes, merging spinner and refresh icon all carry `animation: none` under the media query — Task 11 guard rows.

---

### Task 1: Server — `createdAt` on every PR row

Spec §4.8.

**Files:**
- Modify: `server/src/tracker/pulls.query.ts` (selection near `updatedAt` at :37, node type at :109, mapper at :333)
- Modify: `shared/types.ts` (`PullRequestRow`, beside `updatedAt`)
- Modify: `test/helpers/pr-fixtures.ts` (`row()` default)
- Test: `test/github/github-graphql.test.ts`, `test/guards/wire-types.test.ts` (run; extend only if it enumerates row fields)

**Interfaces:**
- Produces: `PullRequestRow.createdAt: string` (ISO 8601, GitHub's `createdAt`). `row()` defaults it to a value different from its `updatedAt` default.

- [ ] **Step 1: Failing test** in `github-graphql.test.ts`: `maps createdAt from the GraphQL node` — a node with `createdAt: '2026-11-01T08:00:00Z'` and
  `updatedAt: '2026-12-01T09:30:00Z'` maps to a row with exactly those two values; and the query text contains `createdAt` inside the pull-request node
  selection.
- [ ] **Step 2: Run** `pnpm exec jest test/github/github-graphql.test.ts` — FAIL on the missing field.
- [ ] **Step 3: Implement**: add `createdAt` to the selection, the node type, the mapper, the shared row type and the fixture default. Keep the query's
  `first: 100` `UPDATED_AT DESC` order and the service's `updatedAt` sort unchanged (spec §4.8: order for reach).
- [ ] **Step 4: Run** `pnpm exec jest test/github/github-graphql.test.ts test/guards/wire-types.test.ts` plus `pnpm run typecheck` — PASS (typecheck finds
  every hand-built `PullRequestRow` literal outside `row()`; give each a distinct `createdAt`).
- [ ] **Step 5: Commit** `feat(prs): read createdAt for every pull request`.

### Task 2: Server — `POST /api/prs/refresh`

Spec §4.7 (route, payload scope, check order, awkward cases), §4.9 (tracker rule, api doc), edge 15 (server half).

**Files:**
- Modify: `server/src/tracker/pulls.service.ts` (a forcing variant beside `refreshNow`; reuse `refresh`'s join and sleep checks)
- Modify: `server/src/tracker/pulls.controller.ts` (new route, `@UseGuards(SameOriginPostGuard)`, header comment's route list)
- Modify: `test/agents/agents-origin-guard.test.ts` (guarded route list near :181 gains `/api/prs/refresh`)
- Create: `test/github/prs-refresh-route.test.ts`
- Modify: `.claude/rules/tracker.md` (PR-cache paragraph; the "pull-request writes" rule's route list — a guarded read-only POST), `docs/subsystems/api.md`
  (PullsController routes)

**Interfaces:**
- Produces: `PullRequestsService.forceRefresh(repo: string | null, now?: number): Promise<PullRequestsPayload>` — `null` = every repo the PR list reads
  (sync-off included); a named repo forces only itself and the rest follow `list()`'s TTL rule; returns the same payload `list()` builds.
- Produces: HTTP `POST /api/prs/refresh`, body `{ repo?: string }` → 200 `PullRequestsPayload` | 400 `{ error }` | 404 `{ error }`.

- [ ] **Step 1: Failing tests** in `prs-refresh-route.test.ts` (copy the harness of `test/github/prs-cache.test.ts` / `github-sweep-route.test.ts`; stub
  GitHub with a counter per repo; two registered repos `futin/a` and `futin/b`, `futin/b` sync-off):
  - `unnamed press reads every PR-list repo inside the TTL` — after a `GET /api/prs` read both repos, a press 5 s later reads each once more (counter 2 each),
    sync-off `futin/b` included; the answer's `repos` carry the second read's rows.
  - `named press forces only its repo` — inside the TTL, `{ repo: 'futin/a' }` reads `futin/a` (2) and not `futin/b` (1); answer is the whole list.
  - `named press re-reads another repo past its TTL as GET would` — `futin/b` polled 61 s ago, press names `futin/a`: both read.
  - `press joins a read in flight` — hold `futin/a`'s read open, fire a press, release: counter for `futin/a` is 1, and no second read is chained; a
    `GET /api/prs` right after (inside the TTL) still leaves it at 1 (no due time left standing).
  - `asleep repo is not read` — `futin/a` asleep on its `graphql` pool: press answers 200, counter unchanged, its `access` is `rate-limited`; same named.
  - `no token answers token false` — 200 with `token: false`, no GitHub call.
  - `malformed repo is 400` — `{ repo: 'nope' }` → 400; `{ repo: 7 }` → 400.
  - `unknown repo is 404` — `{ repo: 'futin/zzz' }` → 404, no GitHub call; also 404 before the no-token answer (no token + unknown repo → 404).
  - `cross-origin POST is refused` — the origin-guard test list includes `/api/prs/refresh` (asserted in `agents-origin-guard.test.ts`).
- [ ] **Step 2: Run** the two suites — FAIL (404 route).
- [ ] **Step 3: Implement** `forceRefresh`: for the named repo or every repo, a repo with a read in `this.reading` is joined and NOT marked due (marking
  it through `dueBy` would leave the due time standing after the joined read, `pulls.service.ts:204-208`, and chain a second read); a repo with no read
  out is forced past its TTL through the `dueBy` mechanism `refreshNow`'s `pressedAt` uses; never past `sleepingUntil`; then build via the same path
  `list()` uses. Then the route (validate with `isRepo`; 404 when the repo is not among the repos the PR list reads, decided
  from the registry without a GitHub call). Outbound stays in `tracker/`. Update the two docs.
- [ ] **Step 4: Run** `pnpm exec jest test/github/prs-refresh-route.test.ts test/agents/agents-origin-guard.test.ts test/github/prs-cache.test.ts
  test/github/github-sweep-route.test.ts test/guards/server-layering.test.ts test/guards/claude-rules.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(prs): add a forcing POST /api/prs/refresh`.

### Task 3: Client lib — the track cells

Spec §4.1 (tones, mapping table, first match wins), edges 7–10.

**Files:**
- Create: `client/src/lib/pr-track.ts`
- Test: Create `test/github/pr-track-lib.test.ts`

**Interfaces:**
- Produces: `type TrackTone = 'ok' | 'warn' | 'bad' | 'run' | 'go' | 'na'`; `const TRACK_CELLS = ['checks', 'review', 'base', 'merge'] as const`;
  `type TrackCell`; `const TRACK_LABEL: Record<TrackCell, string>` (`Checks`, `Review`, `Base`, `Merge`); `interface TrackValue { tone: TrackTone; word:
  string }`; `trackCells(pr: PullRequestRow, repo: PrRepoView, state: { merging: boolean; updating: boolean }): Record<TrackCell, TrackValue>`;
  `githubBlocked(pr: PullRequestRow): boolean` — `mergeState` is `blocked` or `unstable` and checks are not `pending` (the part of `levelFacts`' blocked
  test that does not depend on its other facts).

- [ ] **Step 1: Failing tests**, one per row of the spec's mapping table, each cell's first-match order pinned by a fixture that matches two branches:
  - Checks: `success` + counts 9 → ok `9 passed`; `failure` 2 of 9 → bad `2 of 9 failing`; `pending` 3 of 9 → run `3 of 9 running`; `unknown` → na `unknown`;
    `none` → na `no checks`; `failure` without `checkCounts` → bad `failing` (and `passed`, `running` likewise).
  - Review: draft + `approved` → na `draft`; `approved` → ok `approved`; `changes-requested` → bad `changes`; `review-required` → warn `required`; `null` →
    na `not required`.
  - Base: update mark + conflicting → run `updating…`; conflicting + behind → bad `conflicts`; mergeable `unknown` + behind → run `computing`; behind (base
    `main`) → warn `behind main`; else ok `up to date`.
  - Merge (order pinned): merging + sync off → run `merging…`; sync off + armed → na `sync off`; armed squash → run `auto · squash`; draft → na `draft`;
    failing → na `blocked`; conflicting → na `blocked`; `methods: []` → na `no method`; changes requested → na `after changes`; behind → na `update first`;
    pending (not armed) → na `after checks`; mergeable unknown → na `waiting`; review required → na `needs review`; review required + `mergeState:
    'unstable'` → na `needs review`; `mergeState: 'unstable'` alone → warn `unstable`; clean → go `ready`; checks `unknown` + clean → go `ready`.
- [ ] **Step 2: Run** `pnpm exec jest test/github/pr-track-lib.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** `trackCells` in `pr-track.ts`, reusing `checkTally` (`lib/prs.ts`) for counts. The unnamed-block rule today lives in
  `levelFacts`' `blocked` kind (`lib/pr-layouts.ts:87-90`, not exported); `pr-track.ts` must not import `pr-layouts.ts`, so only its `mergeState` +
  `checks !== 'pending'` test moves into `githubBlocked`; `levelFacts` keeps its own `facts.length === 0` guard and calls `githubBlocked` for the rest
  (behaviour unchanged; `pr-layouts-lib.test.ts` stays green). `trackCells` applies the "no other fact" part itself through its first-match order. Do not delete `matrixCells` yet (Task 10 removes it with Matrix).
- [ ] **Step 4: Run** the suite — PASS.
- [ ] **Step 5: Commit** `feat(prs): derive the four track cells`.

### Task 4: Client lib — next move and the Merge menu rows

Spec §4.2 (main-half table, `Blocked` text, armed + sync off, menu rows, tick rule), edges 1, 11, 12, 17.

**Files:**
- Modify: `client/src/lib/pr-track.ts` (not `prs.ts`: these consume `trackCells`, and `pr-track.ts` already imports `prs.ts`; `mergeMain` in `prs.ts`
  and `primaryKey` in `pr-layouts.ts` stay until Task 8 switches their callers, then are deleted there)
- Test: `test/github/pr-track-lib.test.ts`

**Interfaces:**
- Consumes: `trackCells` (Task 3) — `ink` is true only when the Merge cell is `go`.
- Produces: `type NextMoveKind = 'merging' | 'resolving' | 'updating' | 'disarm' | 'update' | 'resolve' | 'blocked' | 'arm' | 'merge'`;
  `interface NextMove { kind: NextMoveKind; label: string; block: string | null; busy: boolean; ink: boolean }`;
  `nextMove(pr, repo, state: { merging: boolean; resolveLive: boolean; updating: boolean; resolveGate: 'hidden' | 'shown'; resolveBlock: string | null }):
  NextMove`.
- Produces: `interface MergeMenuRow { id: 'merge' | `merge:${MergeMethod}` | 'auto-merge' | 'update' | 'resolve'; label: string; line: string; block:
  string | null; ticked: boolean; method?: MergeMethod }`; `mergeMenuRows(pr, repo, move: NextMove, state): MergeMenuRow[]`.

- [ ] **Step 1: Failing tests** (`describe('nextMove')`, `describe('mergeMenuRows')`):
  - Order: merging beats everything → `Merging…`, busy; resolve live → `Resolving…`; update mark → `Updating…`; armed → `Auto-merge on`, block null; armed
    + sync off → label `Auto-merge on`, block `sync off`, kind `disarm`; behind + `updateBlock` null + failing → `Update` (before Blocked); conflicting +
    gate shown + `resolveBlock` null → `Resolve`; conflicting + gate hidden → `Blocked` block `conflicts`; conflicting + gate shown + `resolveBlock`
    `a fork` → `Blocked`; draft → `Blocked` `draft`; `methods: []` → `Blocked` `no merge method allowed`; pending + arm allowed → `Auto-merge`; pending +
    auto-merge not enabled → `Merge`, ink false; clean → `Merge`, ink true; review required → `Merge`, ink false; changes requested → `Merge`, ink false.
  - Menu, three methods (repo `methods` arrive in `MERGE_METHODS` order, `shared/types.ts:638` = `['squash', 'merge', 'rebase']`) on base `main`: rows
    `Squash and merge`, `Create a merge commit`, `Rebase and merge`; the first carries line `merges into main now · default` and is ticked when the main
    half is `Merge`; the others `merges into main now`, unticked. Methods `['merge', 'rebase']` → `Create a merge commit` is the default row. One method → one `Merge` row, line `merges into main
    now`. Zero methods → one `Merge` row, block `no merge method allowed`. Then `Enable auto-merge` / `Disable auto-merge`, `Update branch`, `Resolve
    conflicts` (absent when gate hidden; present + blocked with reason when `resolveBlock` set). Tick: `Auto-merge` → `Enable auto-merge` ticked; `Auto-merge
    on` → `Disable auto-merge`; `Update` → `Update branch`; `Resolve` → `Resolve conflicts`; `Blocked` or a busy label → nothing ticked.
  - Blocked for reasons other than conflicts: sync off, not armed, behind → `Blocked` block `sync off` (sync off beats `Update`: `updateBlock` refuses
    it); failing, not behind, no conflict → `Blocked` block `checks failing` (`mergeBlock`'s reason, `client/src/lib/prs.ts:126`).
- [ ] **Step 2: Run** `pnpm exec jest test/github/pr-track-lib.test.ts` — FAIL.
- [ ] **Step 3: Implement** both functions from the existing block functions (`mergeBlock`, `updateBlock`, `autoMergeBlock`) — the block rules themselves
  do not change.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(prs): derive the next move and the merge menu rows`.

### Task 5: Client lib — List groups, ordering, counts, layout key

Spec §4.5 (repo order, created-ascending), §4.6 (classifier, hints, pills, empty states, layout key), edges 9, 13, 14, 17, 19, 24.

**Files:**
- Modify: `client/src/lib/pr-layouts.ts`
- Test: `test/github/pr-layouts-lib.test.ts`

**Interfaces:**
- Consumes: `trackCells` (Task 3).
- Produces: `type PrGroup = 'ready' | 'needs-you' | 'update' | 'in-motion' | 'parked'`; `PR_GROUPS: readonly PrGroup[]` (drawn order: ready, needs-you,
  update, in-motion, parked); `PR_GROUP_LABEL`, `PR_GROUP_HINT: Record<PrGroup, string>` (spec §4.6 words verbatim); `prGroup(pr, repo, state: { updating:
  boolean }): PrGroup`; `byCreated(a: PullRequestRow, b: PullRequestRow): number`; `byRepoName(a: PrRepoView, b: PrRepoView): number`;
  `trackCounts(rows: ReadonlyArray<{ pr: PullRequestRow; repo: PrRepoView }>): Record<TrackCell, { bad: number; warn: number; go: number }>`;
  `PrLayout = 'list' | 'cards'`; `parseLayout` maps `inbox` / `matrix` / unknown → `list`; `PR_LAYOUT_OPTIONS` = List, Cards.
- `needsYouCount`, `prLevel`, `levelFacts`, and the `rankPrs` / `levelCounts` it is built on (`pr-layouts.ts:171-174`), keep their behaviour unchanged (rail
  badge unchanged; `levelFacts` only delegates to `githubBlocked`, Task 3); only its doc comment loses the Inbox wording in Task 10.

- [ ] **Step 1: Failing tests**:
  - Classifier precedence (spec §4.6 evaluation order): failing draft → parked; sync-off clean → parked; armed + sync off → parked (rule 2 before 5; Review
    Focus 4); behind + failing → needs-you; behind + running → update; armed + behind → in-motion; armed with checks `success` → in-motion; pending →
    in-motion; mergeable unknown → in-motion; update mark on behind → update (rule 4 before 5); update mark, not behind, checks `success` → in-motion (the
    mark alone, with `updating: false` the same row is ready); clean → ready; checks unknown + clean → ready; review required → parked; `unstable` → parked; `methods: []` → parked; changes requested → needs-you.
  - `PR_GROUP_HINT` equals the five spec strings exactly.
  - `byCreated`: `#10 created 3d ago`, `#12 1h`, `#11 2d` → `[10, 11, 12]`; equal `createdAt` → by number; `createdAt: ''` and `'garbage'` sort after
    every dated row; `updatedAt` never consulted (give the oldest the newest `updatedAt`).
  - `byRepoName`: `futin/b`, `futin/a`, `zeta/c` → `futin/a, futin/b, zeta/c`.
  - `trackCounts`: one row each of failing (Checks bad), review required (Review warn), pending (Checks `run` — not counted), clean (Merge go) → Checks
    `{ bad: 1, warn: 0 }`, Review `{ warn: 1 }`, Merge `go: 1`; a behind PR with an update mark counts Base warn 1 (read with `updating: false`).
  - `parseLayout('inbox') === 'list'`, `'matrix'` → `list`, `'cards'` → `cards`, `undefined` → `list`.
- [ ] **Step 2: Run** `pnpm exec jest test/github/pr-layouts-lib.test.ts` — FAIL.
- [ ] **Step 3: Implement**; keep the Inbox and Matrix helpers until Task 10 deletes them with their views. Also modify
  `client/src/components/github/PullRequestsView.tsx` (its layout switch and per-layout branches read the old `PrLayout`) and
  `test/github/prs-view.test.tsx`: Inbox-reaching cases are re-pointed at the `List` label / `list` key (e.g. `:165`, `:1355`), and `matrix` is dropped
  from the `it.each(['inbox', 'matrix', 'cards'])` tables (`:999`–`:1487`), `inbox` becoming `list`.
- [ ] **Step 4: Run** the suite, `test/guards/lib-import-cycles.test.ts`, `prs-view.test.tsx`, `pnpm run typecheck`, plus
  `grep -l "parseLayout\|PR_LAYOUT_OPTIONS\|PrLayout" test/` hits — PASS.
  Between this task and Task 10, `list` draws the existing Inbox view inside `PullRequestsView` and Matrix has no layout key: delete the `prs-view.test.tsx`
  and `prs-matrix.test.tsx` cases that reach Matrix through the page's layout switch (Task 10 deletes Matrix); `prs-matrix.test.tsx`'s component-level
  cases, which render `PrMatrix` directly, stay green until Task 10 deletes the suite.
- [ ] **Step 5: Commit** `feat(prs): classify pull requests into next-move groups`.

### Task 6: Client lib — merge-flow state

Spec §4.3 (whole), §4.6 (held rows keep their group). Pure functions only; the page wires them in Task 8b, after the row parts exist.

**Files:**
- Create: `client/src/lib/pr-merge-flow.ts` (pure state: records, held snapshots, fold decision, receipts)
- Test: Create `test/github/pr-merge-flow-lib.test.ts`

**Interfaces:**
- Produces (lib): `interface MergeRecord { key: string; repo: string; number: number; title: string; base: string; method: MergeMethod | null; group:
  PrGroup; landedAt: number; snapshot: { repo: PrRepoView; pr: PullRequestRow } }` (`method` null for `already-merged`); `FOLD_MIN_HOLD_MS = 1500`;
  `MERGE_ANSWER_CAP_MS = 30_000`; `shouldFold(merging: ReadonlySet<string>, held: readonly MergeRecord[], now: number): boolean`;
  `mergedLine(record: MergeRecord, now: number): string` (`Merged into main · squash · just now`, or without method; the age is
  `ageText(new Date(landedAt).toISOString(), now)` from `pr-layouts.ts` — it takes an ISO string — so `2m ago`, never `2 m ago`; if it returns `null` the
  ` · <age>` part is left out); `receiptsByRepo(records, keep = DEPARTED_KEEP): Map<string, MergeRecord[]>` (Cards: newest-last,
  cut per repo); `receiptsBlock(records, keep = DEPARTED_KEEP): MergeRecord[]` (List's one block: each repo cut on its own, then flattened and ordered by
  `landedAt` across repos, newest last).

- [ ] **Step 1: Failing lib tests**: `shouldFold` false while any key is merging; false within 1500 ms of the last `landedAt`; true after; `mergedLine` for
  squash/merge/rebase and for `method: null`, at `landedAt` (`just now`) and at `landedAt + 120_000` (`Merged into main · squash · 2m ago`); `base: 'develop'`, `rebase` → `Merged into develop · rebase · just now`;
  `receiptsByRepo` keeps 3 per repo over 2 repos (4 + 2 records → 3 + 2), ordered by `landedAt`; `receiptsBlock` over `futin/a` landed at t1, t3, t5, t6
  and `futin/b` at t2, t4 → `futin/a`'s t1 dropped, order t2(b), t3(a), t4(b), t5(a), t6(a).
- [ ] **Step 2: Run** `pnpm exec jest test/github/pr-merge-flow-lib.test.ts test/guards/lib-import-cycles.test.ts` — FAIL.
- [ ] **Step 3: Implement** in `pr-merge-flow.ts` (imports `pr-layouts.ts` for `PrGroup`, `DEPARTED_KEEP`, `ageText`; nothing in `pr-layouts.ts` imports
  it back).
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(prs): pure merge-flow state for hold, fold and receipts`.

### Task 7: Refresh on the client

Spec §4.7 (client half: coalesced press, merge of pending presses, control states), edge 15 (client half). Mock: `B-Track.dc.html` (band chip, card icon),
`E-List.dc.html` (repo chips), `D-MergeFlow.dc.html` (refreshing state).

**Files:**
- Modify: `client/src/lib/prs-api.ts` (`refreshPullRequests(repo?: string): Promise<PullRequestsPayload>`, same error reading as `fetchPullRequests`)
- Modify: `client/src/hooks/usePullRequests.ts` (press through the ONE coalesced request)
- Modify: `client/src/hooks/PullRequestsContext.tsx` (`PullRequestsContextValue`, the `Read` pick, `DISABLED` and the reader effect's deps at `:8-31`
  carry `press` and `pressing`; `DISABLED.press` resolves `null`) — the page reads `usePullRequestsContext()` (`PullRequestsView.tsx:102`), not the hook
- Test: `test/github/use-pull-requests.test.tsx`, `test/github/pull-requests-context.test.tsx` (the context passes `press` / `pressing` through; the
  disabled value's `press` resolves `null` without a request)

**Interfaces:**
- Produces: `usePullRequests()` adds `press(repo: string | null): Promise<PullRequestsPayload | null>` and `pressing: { repo: string | null } | null`
  (`repo: null` = unnamed). `refresh()` keeps its signature and meaning.

- [ ] **Step 1: Failing tests**:
  - `press calls POST /api/prs/refresh and stores its payload` — named press → body `{ repo: 'futin/a' }`; unnamed → `{}`; `data` becomes the answer
    without advancing the 60 s timer; resolves are re-read once.
  - `press during a poll becomes the follow-up` — hold a `GET /api/prs` open, press: no POST yet (one request in flight); release the GET: the POST
    fires; `data` ends as the POST's payload; a `refresh()` call made during the hold resolves with a payload, never `null` from a dropped read.
  - `pending presses merge` — while a poll is out, press `futin/a` then `futin/b`: one POST with `{}`; `pressing.repo` reads `null`.
  - `press failure sets error` — POST 502 → `error` holds the server message; `pressing` clears.
  - Run `test/guards/` hits for `useCoalescedFetch` / `useRefreshing` (`grep -l`) — the hook must stay off board.md's exception list.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**: the coalesced task reads a pending-press slot (repo or null); a poll trigger while a press is pending folds into it; the
  slot clears when its request starts.
- [ ] **Step 4: Run** the suite and the guard hits — PASS.
- [ ] **Step 5: Commit** `feat(prs): refresh through the page's coalesced read`.

### Task 8: Shared row parts — track row, next-move split, menu, sub-lines

Spec §4.1 (tile, pills removed), §4.2, §4.4 (meta line with `opened <age>` from `createdAt`), §4.3 step 2 (merged-in-place row look). Mocks: `B-Track.dc.html`
(row anatomy), `E-List.dc.html` (row grid), `F-Kept.dc.html` (every kept state: run warning, resolving, red line, updating, sync off, unknown checks, menus).

**Files:**
- Modify: `client/src/components/github/PrRow.tsx`, `PrActions.tsx`, `PrOutcomeLine.tsx`, `PrResolveLine.tsx` (placement only)
- Create: `client/src/components/github/PrTrack.tsx` (the 4 cells; `header` variant for the column labels)
- Modify: `client/src/styles.css` (track tones, merged-in-place row, spinner tile), `shared/theme.css` (`--merged` in every palette)
- Modify: `client/src/lib/prs.ts` / `pr-layouts.ts` — delete `mergeMain`, `primaryKey`, `prPills` once no caller remains
- Test: `test/github/prs-actions.test.tsx`; Create `test/github/pr-row.test.tsx`

**Interfaces:**
- Consumes: `trackCells` (T3), `nextMove` / `mergeMenuRows` (T4), `MergeRecord` / `mergedLine` (T6).
- Produces: `PrTrack({ cells }: { cells: Record<TrackCell, TrackValue> })`, `PrTrackHeader()`; `PrRow` props gain `merging: boolean`, `held: MergeRecord |
  undefined`, `showRepo: boolean` (List only) and `onMerge(repo, pr, method: MergeMethod)` as `PrRow`'s own props (not on `PrLayoutProps`, which gains
  `onMerge` in Task 8b). The Confirm props stay until Task 8b removes them. Interim: `PrCards.tsx` and `PrInbox.tsx` (add both to this task's files) pass
  `merging` false, `held` undefined, and an `onMerge` that ignores the method and opens today's unchanged Confirm (`setConfirming(prKey(...))`).

- [ ] **Step 1: Failing tests** (`pr-row.test.tsx`, `prs-actions.test.tsx`):
  - Each cell renders its word as text with a tone class (`.prs-cell.ok` … names the builder's; assert the word and `data-tone`).
  - No pill wrap: `approved`, `9 checks passing`, `behind base` never render as pills; the run warning pill still renders at the meta line's end.
  - Meta: `author · head → base · opened 3h ago` with `createdAt` 3 h before now and `updatedAt` 5 min before (asserts the age comes from `createdAt`);
    repo label only when `showRepo`; unparseable `createdAt` → no `opened` part.
  - Split: label per `nextMove`; `Blocked` dashed, `aria-disabled="true"`, reason as `title` and `aria-describedby` text; armed + sync off reads `Auto-merge
    on` with `aria-disabled="true"`; `Open on GitHub` chip always enabled and present in both layouts.
  - Menu rows per `mergeMenuRows`, a blocked row disabled with its reason as its line; a method row click calls `onMerge` with that method.
  - Merging: tile shows the spinner, cell `merging…`, chevron disabled. Held: the row's cells and actions are absent, text `Merged into main · squash · just
    now` spans them, tile is the merged glyph.
  - Sub-line stack order: why-line, resolve line, outcome line.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** to the mocks' anatomy; tones map to the theme tokens today's Matrix cells and pills use; `--merged` added to every palette in
  `shared/theme.css` (it must pass `test/guards/daylight-contrast.test.ts` and `ui-kit-tokens.test.ts`). Monospace stays out (DESIGN guard 2).
- [ ] **Step 4: Run** the two suites plus `grep -l "prPills\|mergeMain\|primaryKey\|PrRow\|PrActions" test/` hits and the design guards
  (`design-guards`, `ui-kit-guard`, `ui-kit-tokens`, `daylight-contrast`, `chevrons`, `one-home`) — PASS.
- [ ] **Step 5: Commit** `feat(prs): draw rows as a track with a next-move split`.

### Task 8b: Page state — merge at once, merging set, merged in place, fold

Runs after Task 8 (it needs the row parts' `Merging…`, spinner tile, per-method menu rows and held row). Spec §4.3 (whole), §4.6 (held rows keep their
group), edges 1–5, 18, 20–22. Mock: `D-MergeFlow.dc.html` (motion moments only), `E-List.dc.html` (hold and fold together).

**Files:**
- Modify: `client/src/components/github/PullRequestsView.tsx` (`write` for merges; drop `confirming`; expose `merging`, `held`, `receipts` to layouts),
  `client/src/components/github/pr-layout-props.ts` (drop `confirming` / `setConfirming`, `:30-36`), `client/src/components/github/PrFoot.tsx` (remove
  `MergeConfirm`), and every reader of `confirming`: `PrRow.tsx`, `PrActions.tsx`, `PrCards.tsx`, `PrInbox.tsx`, `PrMatrix.tsx` (Inbox and Matrix only
  stop passing it; they are deleted in Task 10). `PrCards.tsx` also draws each held snapshot in its slot (the receipt foot and `cardRepos` /
  `emptyRepoNote` counting held rows wait for Task 9)
- Test: modify `test/github/prs-view.test.tsx` (delete Confirm tests, add flow tests), `test/github/prs-actions.test.tsx`, and the Confirm cases in
  `prs-inbox.test.tsx` / `prs-matrix.test.tsx` (deleted, not ported)

**Interfaces:**
- Consumes: Task 6's lib, Task 8's `PrRow` props `merging` / `held`.
- Produces (props): layouts receive `merging: ReadonlySet<string>`, `held: ReadonlyMap<string, MergeRecord>` (merged in place, not yet folded),
  `receipts: readonly MergeRecord[]`, and `onMerge(repo, pr, method: MergeMethod)`.

- [ ] **Step 1: Failing view tests** (fake timers; stub `mergePr` per call; Cards layout, List cases wait for Task 10 except where noted):
  - `merges at once with the only method` — one method `squash`: clicking `Merge` calls `mergePr` with `method: 'squash'` and no dialog renders (no
    `Confirm`, no method `Select`).
  - `menu method merges with its own method` — three methods: clicking `Rebase and merge` posts `rebase`; main half posts `defaultMethod`.
  - `merging shows spinner, Merging… and merging… then clears on the answer` — while the stubbed POST is pending: main half `Merging…` disabled, Merge cell
    `merging…`, chevron disabled; when it resolves `merged`, before the stubbed re-read resolves (`inFlight` still set): row reads `Merged into main ·
    squash · just now`.
  - `fold waits for the last answer and ignores a refusal` — repo `futin/a` #1 and repo `futin/b` #2 merging, #3 in `futin/a` refused 409: #1 lands →
    held; #3 refused → normal row, red verbatim line, `Merge` back; advance 5 s → #1 still held (#2 in flight); #2 lands; advance 1499 ms → both held; 1 ms
    more → both folded: neither merged-in-place row renders and the layout's `receipts` prop holds both records (drawing receipts is Task 9's test).
    Fixture: `futin/b` has a second open PR, so its card stays without Task 9's held-row counting.
  - `held row survives a read without its PR` — after #1 lands, the next payload omits #1: the merged-in-place row still renders in its slot.
  - `already-merged shows no method` — answer `already-merged` → `Merged into main · just now`; receipt has no method.
  - `no answer within 30 s` — POST never resolves: at 30 000 ms `merging` clears, red line `no answer from GitHub yet — the next read shows whether it
    merged`, main half `Merge` disabled (still in flight), and a held row elsewhere may now fold; a late `merged` then replaces the line with merged in place.
  - `a merge still posts its GitHub sweep` — `postSweep('github', repo)` called after `merged` (existing behaviour kept).
- [ ] **Step 2: Run** `pnpm exec jest test/github/prs-view.test.tsx test/github/prs-actions.test.tsx` — FAIL.
- [ ] **Step 3: Implement**: a `merging` set separate from `inFlight` (cleared on answer, error or the 30 s cap); records stored at answer time from the row
  as it was; held snapshots drawn until `shouldFold`; a timer re-checks the fold. Remove `confirming` and `MergeConfirm`; keep `inFlight` disabling the
  row's other writes. The departed-outcome path keeps non-merge outcomes (`departedOutcomes` unchanged).
- [ ] **Step 4: Run** both suites, `prs-inbox` / `prs-matrix`, plus `prs-actions.test.tsx` and `grep -l "MergeConfirm\|confirming" test/` hits — PASS.
- [ ] **Step 5: Commit** `feat(prs): merge at once and hold merged rows until the fold`.

### Task 9: Cards

Spec §4.5, §4.3 step 3 (receipts at the card foot), §4.7 (card head icon), edges 14, 19, 23 (Cards half). Mocks: `B-Track.dc.html`, `D-MergeFlow.dc.html`,
`F-Kept.dc.html` (cards head with `sync off`, truncated note).

**Files:**
- Modify: `client/src/components/github/PrCards.tsx`, `client/src/lib/pr-layouts.ts` (`cardRepos`, `emptyRepoNote` count held rows and receipts as
  content — they take the repos that hold one as a `ReadonlySet<string>` of full names, never a `MergeRecord`, so `pr-layouts.ts` does not import
  `pr-merge-flow.ts`), `client/src/components/github/PullRequestsView.tsx` (`shown` ordered by `byRepoName` page-wide)
- Test: `test/github/prs-view.test.tsx` (Cards describe) or Create `test/github/prs-cards.test.tsx`

**Interfaces:**
- Consumes: T3–T8 parts; `press`, `pressing` (T7); `byCreated`, `byRepoName` (T5); `receiptsByRepo` (T6).

- [ ] **Step 1: Failing tests**:
  - Repos `zeta/c`, `futin/b`, `futin/a` render in order `futin/a, futin/b, zeta/c`; a payload where `zeta/c`'s PR has the newest `updatedAt` does not move
    it.
  - Inside a repo, `#10 (3d)`, `#12 (1h)`, `#11 (2d)` render `#10, #11, #12`; a new payload updating `#10` keeps it first.
  - `repo with only a held row keeps its card and slot` — `futin/b` (only PR merging) between `futin/a` and `zeta/c`: same order before, during hold and
    after the fold (receipt keeps the card); `emptyRepoNote` does not count it.
  - Per-card header names `Checks`, `Review`, `Base`, `Merge`.
  - Card foot: receipts `✓ #12 <title> · Merged into main · squash · 2m ago` two minutes after landing (the age from `ageText`; builder may drop the repo
    in Cards), and a non-merge departed outcome stays as `#n <text>`.
  - Head refresh icon: accessible name `Refresh futin/a`; click → `press('futin/a')`; while pressing that repo: icon has the spin class, button disabled,
    head age reads `refreshing…`; while an unnamed press is out every card's icon is disabled and reads `refreshing…`; a never-polled repo shows `not read
    yet`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the suite, `test/guards/lib-import-cycles.test.ts`, plus `grep -l "cardRepos\|emptyRepoNote\|groupRepos" test/` hits — PASS.
- [ ] **Step 5: Commit** `feat(prs): stable oldest-first cards with refresh and receipts`.

### Task 10: List (replaces Inbox and Matrix), band Refresh chip, layout switch

Spec §4.6 (whole), §4.7 (band chip, repo chips, control table), §4.3 (List receipts block), edges 3, 13, 23, 24. Mocks: `E-List.dc.html`, `F-Kept.dc.html`
(sync-off chip, notes), `B-Track.dc.html` (band chip).

**Files:**
- Create: `client/src/components/github/PrList.tsx`
- Modify: `PullRequestsView.tsx` (layout switch List / Cards; band `Refresh` chip), `PrBandSub.tsx` (`refreshing…` in place of `polled <age>` while an
  unnamed press is out), `PrRepoNotes.tsx` (departed lines move to the List bottom block; keep `<owner/name>#n`)
- Delete: `client/src/components/github/PrInbox.tsx`, `PrMatrix.tsx`, `test/github/prs-inbox.test.tsx`, `test/github/prs-matrix.test.tsx`; from
  `pr-layouts.ts` delete `LEVEL_LABEL`/`LEVEL_DOT` if unused, `matrixCells`, `MATRIX_COLUMNS`, `MATRIX_LABEL`, `columnCounts` — `rankPrs` and
  `levelCounts` stay, `needsYouCount` is built on them (move any still-needed test cases from the deleted suites into `prs-list.test.tsx` first)
- Test: Create `test/github/prs-list.test.tsx`; modify `test/github/prs-view.test.tsx`

**Interfaces:**
- Consumes: `prGroup`, `PR_GROUPS`, `PR_GROUP_LABEL`, `PR_GROUP_HINT`, `byCreated`, `trackCounts` (T5); `receiptsBlock`, `mergedLine` (T6); T8b props;
  T7 `press`/`pressing`; T8 row parts.

- [ ] **Step 1: Failing tests** (`prs-list.test.tsx`):
  - Groups drawn in order Ready to merge, Needs you, Update, In motion, Parked, each header with its name, count and exact hint; an empty group is not drawn
    but its `Show` segment stays with count 0.
  - Inside a group rows sort by `createdAt` ascending across two repos (`futin/a#5` created 2d, `futin/b#3` created 4d → `#3` first); each row shows its
    repo label.
  - Show filter: click `Needs you` → only that group; click again → all; selected group with count 0 → `No pull request in this group.`.
  - `held row keeps its group` — a Ready row merges; the next payload would classify nothing for it: it stays under Ready until the fold; with the filter
    on Needs you the held row is not drawn but the fold still waits (edge 3).
  - Receipts block at the bottom of the table from `receiptsBlock`: `futin/a` and `futin/b` merges landing interleaved render in landing order, newest
    last, `DEPARTED_KEEP` per repo; one full line two minutes after landing reads `✓ #677 <title> · Merged into main · squash · 2m ago · futin/a`; plain
    departed line `futin/a#7 <text>`.
  - Empty: all PRs merged → table header + receipts, no `no open pull requests`; after receipts drop → `no open pull requests`.
  - Header pills from `trackCounts` over drawn rows, held rows excluded; 0 → no pill.
  - Repo chips in `byRepoName` order, `<short> N open · <polled age>` + refresh icon; a sync-off repo's chip carries a `sync off` pill; chip press →
    `press(repo)`.
  - Tone legend under the table: `fine`, `yours to fix`, `broken`, `moving`, `ready`, `not yet`.
  - No expand arrow; Enter on a row does not open anything.
  - View (`prs-view.test.tsx`): layout switch offers `List` and `Cards` only; stored `inbox` and `matrix` open List; band `Refresh` → `press(null)`; while
    out it reads `Refreshing…`, disabled, the band sub-line reads `refreshing…`, every repo control disabled; a named press leaves the band chip enabled; a
    failed press shows `refresh failed — <error>`; `layout switch keeps the flow` (edge 22, moved from Task 8b: List draws held rows only from here) —
    switch Cards → List mid-merge: the row is still `Merging…`; after landing it is held in List, also after a payload without its PR.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** `PrList` on the E grid (`28px | 1fr | 4×128px | 190px`) with the shared row parts; delete Inbox, Matrix and their helpers.
- [ ] **Step 4: Run** `prs-list`, `prs-view`, `pr-layouts-lib`, `test/guards/lib-import-cycles.test.ts`, plus `grep -l "PrInbox\|PrMatrix\|rankPrs\|matrixCells\|columnCounts\|MATRIX_" test/` hits
  (expect none left but the deleted ones) and `pnpm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(prs): one List grouped by next move replaces Inbox and Matrix`.

### Task 11: Motion, reduced motion, narrow widths

Spec §2 anti-goals, §4.9 (§8.8), edge 16 (narrow). Mocks: `D-MergeFlow.dc.html` (motion), `B-Track.dc.html` / `E-List.dc.html` (widths).

**Files:**
- Modify: `client/src/styles.css` (keyframes for stripes, spinner tile, icon spin; reduced-motion overrides beside each rule; List stacking under 700 px,
  Cards cells under the title on narrow cards)
- Modify: `test/guards/motion-style.test.ts` (table gains the three selectors)

- [ ] **Step 1: Failing guard rows**: each of the three selectors (names from Task 8/9/10's CSS) has an `animation: none` override under
  `prefers-reduced-motion: reduce`, with `!important` only where its unconditional rule outranks it (assert as the table already does for its other rows).
  Also assert no new `@keyframes` on the PR page beyond those three.
- [ ] **Step 2: Run** `pnpm exec jest test/guards/motion-style.test.ts` — FAIL.
- [ ] **Step 3: Implement**; resting frames: stripes still, spinner tile shows the static merge glyph, refresh icon unrotated. Under 700 px List rows stack
  (cells wrap under the title, actions under the cells); no horizontal page scroll at 375 px.
- [ ] **Step 4: Run** the guard plus `design-guards`, `content-width-style` — PASS.
- [ ] **Step 5: Commit** `feat(prs): reduced-motion and narrow layouts for the track`.

### Task 12: Docs

Spec §4.9.

**Files:**
- Modify: `.claude/DESIGN.md` §8.11 (two layouts; List replaces Inbox/Matrix paragraphs; next move, no Confirm, methods in the menu; merged in place, hold
  and fold; Cards sort and stable repo order; refresh controls; the track; the "What every layout carries" and "Actions and their reasons" passages lose the
  Confirm), §8.8 (three moving things and their reduced-motion frames). §8.7's `Popover` list keeps `Merge menu`.
- Modify: `.claude/rules/board.md` (`useDialogEscape` composer list drops the PRs Merge Confirm; any PR-page rule naming Inbox/Matrix)
- Modify: `docs/subsystems/board.md` (PRs section)
- Test: `test/guards/dialog-count-docs.test.ts`, `test/guards/claude-rules.test.ts`, `test/guards/design-guards.test.ts`, `test/guards/one-home.test.ts`

- [ ] **Step 1:** `grep -rn "Inbox\|Matrix\|MergeConfirm\|merge Confirm" .claude/DESIGN.md .claude/rules/ docs/subsystems/ CLAUDE.md` on the PR page's
  passages; every hit is either edited or left with a reason in the commit body.
- [ ] **Step 2:** Edit the docs. Code comments cite `docs/subsystems/` or `.claude/DESIGN.md`, never `docs/superpowers/` for lasting facts.
- [ ] **Step 3: Run** the four guards — PASS (the dialog count may drop by one: update the count where the guard reads it).
- [ ] **Step 4: Commit** `docs(prs): describe the track, merge at once and refresh`.

### Task 13: `/ui-verify`

Spec §7 (last), all mocks.

- [ ] **Step 1:** Run `/ui-verify` with the built-in browser (`mcp__Claude_Browser__*`; Playwright MCP is not available). Start the stack with a server
  you started and recorded the pid of; seed fixture data that shows every state F draws plus B/E's groups (two repos, a sync-off repo, a draft, failing,
  conflicting, behind, pending, armed, review required, unknown checks).
- [ ] **Step 2:** Compare against `B-Track`, `E-List`, `F-Kept` (and `D-MergeFlow` for the merge moments) at 1280 px and 375 px; report overflow numbers.
  Differences the spec's "Where the mocks lose" list names are not defects.
- [ ] **Step 3:** Fix defects on the branch, re-run the touched suites, commit `fix(prs): ui-verify findings`.
