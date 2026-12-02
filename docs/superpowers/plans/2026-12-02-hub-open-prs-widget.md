# Hub widget: open PRs per repo — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan specifies behaviour and exact test cases, not literal code.** Write the code yourself from the signatures and expected values here. If a case
> here contradicts the spec, the spec wins; say so.

**Goal:** A fourth Lookout hub widget, `prs` (`Open PRs`, `status` render), that says whether there are open PRs and how many per repo.

**Architecture:** A pure reduction `openPrs(payload: PullRequestsPayload): LoadResult['status']` in `server/src/hub/hub-widgets.ts`, fed by a new
`HubSources.prs` getter that `HubModule` wires to `PullRequestsService.list()`. Lookout renders it with its existing status renderer; no Lookout change.

**Tech Stack:** NestJS 11, TypeScript, Jest (ts-jest), `lookout-widgets` (contract v1, `checkWidgets` testkit), supertest.

**Spec:** `docs/superpowers/specs/2026-12-02-hub-open-prs-widget-design.md`

## Global Constraints

- Widget: id `prs`, title `Open PRs`, render `status`, `refreshSeconds: 60`, `open: '/'`, appended LAST: catalog order `open-total`, `projects`, `run`, `prs`.
- Bands per repo by its `total`: 1 → `ok`, 2–3 → `warn`, ≥4 → `error`. Headline state = worst line state; `idle` when no lines.
- Copy, exact: `<n> open`, `no open PRs`, `GitHub not connected`, `no GitHub repos`, `cannot read PRs`.
- Count is `total`, never `prs.length`. Excluded repos: `access` `forbidden` or `not-found`.
- Read-only: no action declared. Tests never touch the network: no `BM_GITHUB_TOKEN` in any test that reaches `PullRequestsService`.

## Review Focus

1. A repo never read successfully (`polledAt: null`, `total: 0`) after a restart with GitHub failing must read `cannot read PRs`, not `no open PRs`.
2. Two repos with the same short name in different owners must not collapse into two identical `x` lines.
3. `total` above 100 with `prs` truncated must count `total`.
4. A ties-at-same-count pair must keep payload order (stable sort), not alphabetical.
5. The HTTP-level catalog test must not reach GitHub: with no token the `prs` load answers `GitHub not connected`.

---

### Task 1: `openPrs` reduction and the `prs` widget

**Files:**
- Modify: `server/src/hub/hub-widgets.ts` (header comment "three" → four and the hub as a PR-cache reader; `HubSources`; new `openPrs`; widget list)
- Test: `test/server/hub-widgets.test.ts`

**Interfaces:**
- Produces: `HubSources.prs: () => Promise<PullRequestsPayload>`; `export function openPrs(payload: PullRequestsPayload): LoadResult['status']`.

- [ ] **Step 1: Update the test helpers and pinned lists**

`hub(projects, runs, prs = { token: false, repos: [] })` passes `prs: async () => prs`. A `repo(name, total, over?)` builder returns a `PrRepoView` with
`access: 'ok'`, `polledAt: '2026-12-02T10:00:00.000Z'`, `detail: null`, `syncOff: null`, `methods: ['squash']`, `autoMergeAllowed: false`, `prs: []`,
`truncated: false`, `checksDetail: null`, spread `over` last. Change the catalog test to expect `['open-total', 'projects', 'run', 'prs']` (rename it "the
four widgets in order") and the open-map test to include `prs: '/'`. Add a `checkWidgets` case with a mixed PR payload (`a/x` 4, `a/y` 1, `a/z` forbidden)
expecting `[]`.

- [ ] **Step 2: Write the failing `describe('prs')` cases**

One `it` per row, asserting `openPrs(...)` with `toEqual` on the whole object (so an extra `detail` or `lines: []` fails):

| payload | expected |
| --- | --- |
| `{ token: false, repos: [] }` | `{ state: 'idle', label: 'GitHub not connected' }` |
| `token: true`, no repos | `{ state: 'idle', label: 'no GitHub repos' }` |
| `a/x` 0, `a/y` 0 | `{ state: 'idle', label: 'no open PRs' }` |
| `a/x` 1 | `{ state: 'ok', label: '1 open', lines: [{ label: 'x', value: '1', state: 'ok' }] }` |
| `a/x` 2, `a/y` 1 | warn, `3 open`, lines x 2 warn, y 1 ok |
| `a/x` 1, `a/y` 4, `a/z` 3 | error, `8 open`, lines y 4 error, z 3 warn, x 1 ok |
| `a/r1`…`a/r7` 1 each | ok, `7 open`, seven ok lines r1…r7 in that order |
| `a/x` 2, `a/y` 2 | warn, `4 open`, lines x then y (payload order on a tie) |
| `a/x` 3 forbidden, `a/y` 1 | ok, `1 open`, y 1 ok only |
| `a/x` 2 `access: 'rate-limited'`, `a/y` 0 | warn, `2 open`, x 2 warn |
| `a/x` 1, `b/x` 2 | warn, `3 open`, lines `b/x` 2 warn, `a/x` 1 ok |
| `a/x` 1, `b/x` 0 | ok, `1 open`, line `x` 1 ok (only line-getting repos collide) |
| `a/x` 150, `truncated: true` | error, `150 open`, x 150 error |
| `a/x` 0 `polledAt: null, access: 'error', detail: 'boom'`, `a/y` 0 `polledAt: null, access: 'rate-limited', detail: 'sleeps'` | `{ state: 'warn', label: 'cannot read PRs', detail: 'boom' }` |
| `a/x` 2 forbidden, `a/y` 1 not-found | `{ state: 'warn', label: 'cannot read PRs' }` (no `detail` key) |
| `a/x` 0 `polledAt: null, access: 'error'`, `a/y` 2 | warn, `2 open`, y 2 warn |
| band edges: totals 1, 2, 3, 4 on four repos | lines ok, warn, warn, error (order 4, 3, 2, 1) |

- [ ] **Step 3: Run and see them fail**

Run: `pnpm exec jest test/server/hub-widgets.test.ts`
Expected: FAIL — `openPrs` is not exported; catalog list mismatch.

- [ ] **Step 4: Implement `openPrs` and register the widget**

Order of rules (first match wins): no token → no repos → counted set (drop forbidden/not-found) has no repo with `polledAt !== null` → `cannot read PRs`
(+ first non-null `detail` across ALL payload repos, omitted when none) → otherwise lines for counted repos with `total > 0`, sorted by total descending
(stable), labelled by short name unless two line-getting repos share it. Reuse the file's `SEVERITY` map for worst-wins. Use the existing `LoadResult` /
`StatusLine` / `State` types; import `PullRequestsPayload` from `shared/types`.

- [ ] **Step 5: Run and see them pass**

Run: `pnpm exec jest test/server/hub-widgets.test.ts`
Expected: PASS, all cases.

- [ ] **Step 6: Commit**

```bash
git add server/src/hub/hub-widgets.ts test/server/hub-widgets.test.ts
git commit -m "feat(hub): add prs widget counting open PRs per repo"
```

### Task 2: Wire `HubModule`, HTTP test, docs

**Files:**
- Modify: `server/src/hub/hub.module.ts` (imports `TrackerModule`, injects `PullRequestsService`, `prs: () => prs.list()`; header names the PR read and
  why it is accepted)
- Modify: `test/server/hub-api.test.ts` (catalog list; one new case)
- Modify: `server/src/tracker/pulls.service.ts` header "Why on demand" (the hub as a second reader; comment only)
- Modify: `docs/subsystems/api.md` (line ~6 summary; "Hub widgets" section: four tiles, a `prs` bullet, reword "the first two opening `/`"; the PRs-page
  "a read only inside …" sentence near line ~206), `docs/overview.md` (~122, ~209), `docs/subsystems/invariants.md` (~3769-3772, "the only list reader is …"), `.claude/rules/security.md` (~29), `.claude/rules/tracker.md` ("a read
  happens only inside …")

**Interfaces:**
- Consumes: `HubSources.prs` from Task 1; `PullRequestsService.list()` (exported by `TrackerModule`).

- [ ] **Step 1: Write the failing HTTP cases**

Catalog case expects `['open-total', 'projects', 'run', 'prs']` (rename "four widgets"). New case: with `BM_GITHUB_TOKEN` deleted from `process.env` before
the app is created, `GET /api/hub/widgets/prs` answers 200 with `status.state === 'idle'` and `status.label === 'GitHub not connected'`. Check how the file's
`beforeEach` builds `process.env`; the deletion must happen there or before `createTestingModule` in that case.

- [ ] **Step 2: Run and see them fail**

Run: `pnpm exec jest test/server/hub-api.test.ts`
Expected: FAIL — `prs` missing / route 404 (the factory does not provide `prs` yet, or typecheck fails on `HubSources`).

- [ ] **Step 3: Wire the module**

- [ ] **Step 4: Run tests and typecheck**

Run: `pnpm exec jest test/server/hub-api.test.ts test/server/hub-widgets.test.ts && pnpm typecheck`
Expected: PASS, typecheck clean. If a Nest circular-import error appears from importing `TrackerModule`, stop and report it rather than reaching for
`forwardRef`.

- [ ] **Step 5: Docs and comments**

Edit each listed place: "three" → "four" where it counts widgets; add `prs` (status, 60 s) with one line on its rules (bands, worst wins, excluded repos,
`cannot read PRs`) and its cost (one GraphQL query per repo per minute while a Lookout client is connected, shared with the board's poll by the TTL). Then:
`grep -rn "three read-only\|three hub\|three widgets\|three Lookout" docs .claude server` → no hits about the hub.

- [ ] **Step 6: Commit**

```bash
git add server/src/hub/hub.module.ts server/src/tracker/pulls.service.ts test/server/hub-api.test.ts docs/subsystems/api.md docs/subsystems/invariants.md docs/overview.md .claude/rules/security.md .claude/rules/tracker.md
git commit -m "feat(hub): serve prs widget from the PR cache"
```

### Task 3: Live check

- [ ] **Step 1:** With this worktree's server NOT replacing the user's running one, run the reduction against today's live payload:
  `curl -s localhost:5177/api/prs` saved to the scratchpad, fed to `openPrs` via a one-off `pnpm exec ts-node`/jest-free script — expect `no open PRs` today
  (every repo `total: 0`). Report the result; do not restart the user's server. Placing the tile on a Lookout board is the user's step after merge.
