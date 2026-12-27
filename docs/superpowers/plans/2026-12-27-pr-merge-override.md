# Merge a red pull request GitHub would accept — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the PRs page merge a PR whose only obstacle is failing checks, when GitHub reports it `unstable`.

**Architecture:** One predicate in `client/src/lib/prs.ts` decides; the Merge cell and the menu rows in `client/src/lib/pr-track.ts` read it; `PrActions` draws
the override row red and keeps the opening focus off it. The merge itself is the existing path. No server, API or `shared/` change.

**Tech Stack:** React, TypeScript, Jest with Testing Library.

**Spec:** [2026-12-27-pr-merge-override-design.md](../specs/2026-12-27-pr-merge-override-design.md)

**Convention, overriding the writing-plans default:** steps give behaviour, signatures and exact test cases with exact values, never literal code. The
implementer writes both the tests and the bodies, and may disagree with a step by saying so.

## Global Constraints

- Offered only when `mergeBlock` answers `checks failing`, `mergeState` is `unstable`, and the repo allows at least one merge method.
- Copy, exact: cell `can override`; labels `Merge anyway`, `Squash and merge anyway`, `Create a merge commit anyway`, `Rebase and merge anyway`; line `<count>
  <check|checks> failing · merges into <base> now`, or `checks failing · merges into <base> now` with no usable counts. No `· default` on an override row.
- `mergeBlock`, `autoMergeBlock`, `updateBlock`, `whyLine` and `nextMove` keep their answers.
- One press must never merge a red PR.
- Existing tests stay as they are: their base fixtures are not `unstable`, so `checks: 'failure'` alone is not overridable.
- Authored text wraps at 160 columns; comments explain why.

## Review Focus

1. The menu is open on an override and a poll turns the PR `blocked`: the row must refuse the click. (Task 2)
2. Every other menu row is blocked, so the override is the only live one: focus must still not land on it. (Task 2)
3. GitHub sent no check counts: the line must read as a sentence, not `null checks failing`. (Task 1)
4. The repo allows no merge method: no override row and no `can override` cell. (Task 1)
5. Auto-merge is armed on the red PR: the cell keeps `auto · squash` while the override row is live. (Task 1)

---

### Task 1: The predicate, the cell and the menu rows

**Files:**
- Modify: `client/src/lib/prs.ts` (after `mergeBlock`)
- Modify: `client/src/lib/pr-track.ts` (`mergeCell`, `MergeMenuRow`, `mergeMenuRows`)
- Test: `test/github/prs-lib.test.ts`, `test/github/pr-track-lib.test.ts`, `test/github/pr-layouts-lib.test.ts`

**Interfaces:**
- Produces: `canOverrideChecks(pr: PullRequestRow, repo: PrRepoView): boolean` exported from `prs.ts`; `MergeMenuRow.override: boolean`, `true` only on a live
  override row and `false` on every other row.

- [ ] **Step 1: Write the failing tests.** `prs-lib`, `canOverrideChecks`, base case `checks: 'failure', mergeState: 'unstable'` on a repo with methods →
  `true`. Each of these alone turns it `false`: `mergeState` `blocked`, `behind`, `clean`, `unknown`, `dirty`, `has_hooks`; `checks` `success`, `pending`,
  `unknown`; `draft: true`; `mergeable: 'conflicting'`; repo `syncOff` set; repo `methods: []`. An armed `autoMerge` keeps it `true`. `mergeBlock` on the base
  case still answers `checks failing`.
- [ ] **Step 2: Same step, `pr-track-lib`.** Merge cell: base case → `warn` / `can override`; `mergeState: 'blocked'` + failing → `na` / `blocked`; base +
  `methods: []` → `na` / `blocked`; base + armed squash → `run` / `auto · squash`; base + `merging` → `run` / `merging…`; base + `draft` → `na` / `draft`.
  `nextMove` on the base case → `blocked`, `Blocked`, `checks failing`, not ink. In `test/github/pr-layouts-lib.test.ts`, `prGroup` on the base case is still
  `needs-you` (a pin, it passes before the change), and `trackCounts` over the base case gives `merge` `warn` 1 where the same PR with `mergeState: 'blocked'`
  gives 0: the List header's amber Merge pill counts these rows, as it counts every `warn` cell.
- [ ] **Step 3: Same step, `mergeMenuRows` on the base case.** One method → one row, id `merge`, `Merge anyway`, `block: null`, `ticked: false`, `override:
  true`, method kept. Three methods → the three `… anyway` labels in order, each with its method, none ticked, none with `· default`. Lines on base `main`:
  counts 1 total / 1 failing → `1 check failing · merges into main now`; 3 / 1 → `1 of 3 checks failing · merges into main now`; 2 / 2 → `2 checks failing ·
  merges into main now`; counts `null` → `checks failing · merges into main now`. The base is the PR's: `release/2` appears in the line. The auto-merge row
  stays blocked with `checks failing` and `override: false`. With `mergeState: 'blocked'`: today's labels, `block: 'checks failing'`, `override: false`. A clean
  PR's rows all have `override: false`. Base + `methods: []` → one `Merge` row, `block: 'checks failing'`, `override: false`. Base + armed squash → the override
  rows are live, and `Disable auto-merge` is ticked with `block: null`, `override: false`.
- [ ] **Step 4: Run them, see them fail** for the missing export and the old copy: `pnpm exec jest test/github/prs-lib`, `pnpm exec jest
  test/github/pr-track-lib` and `pnpm exec jest test/github/pr-layouts-lib`, side by side.
- [ ] **Step 5: Implement.** The predicate asks `mergeBlock` rather than repeating its ladder. In `mergeCell` the new answer sits right before the `blocked`
  one, after merging, sync off, armed and draft. The count comes from `checkTally`. Update the header comments of `mergeBlock`, `mergeCell` and `mergeMenuRows`
  to say why the override exists, and the module header's example if it no longer holds.
- [ ] **Step 6: Run the three suites, see them pass. Commit** `feat(prs): derive when a red PR can be merged anyway`. Until Task 2 lands the override row still
  takes the opening focus and a green tile, so do not try the branch between the two commits.

### Task 2: The row in the menu, its focus and the docs

**Files:**
- Modify: `client/src/components/github/PrActions.tsx` (tile tone, opening focus; the header and the two inline comments that say "first enabled row" and "the
  one green mark")
- Modify: `test/helpers/pr-keys.ts` (the four new row names)
- Modify: `.claude/DESIGN.md` (The key strip; The track; Actions and their reasons), `docs/subsystems/board.md` (Merge merges at once)
- Test: `test/github/prs-actions.test.tsx`, `test/github/pr-row.test.tsx`

**Interfaces:**
- Consumes: `MergeMenuRow.override` from Task 1.

- [ ] **Step 1: Write the failing tests.** On an unarmed PR with `checks: 'failure', mergeState: 'unstable'`. `pr-row` takes the first two, `prs-actions` the
  rest:
  - The rendered Merge cell reads `can override` with `data-tone="warn"`.
  - A drawn row's override row calls `onMerge` with its own method.
  - The main half is still `Blocked`, `aria-disabled`, titled `checks failing`, and a click merges nothing.
  - A repo with squash and merge draws `Squash and merge anyway` and `Create a merge commit anyway`, neither `aria-disabled`; picking the second merges once,
    with `merge`, and closes the menu.
  - A repo allowing only `rebase` draws `Merge anyway`, which merges with `rebase`.
  - Every override tile has `data-tone="red"`; no merge tile is `green`. A clean PR's first merge tile is still `green`.
  - Focus on open: with `Update branch` live, it lands on `Update branch`; with `canUpdateBranch: false` too, on `Enable auto-merge` (the first blocked row),
    and Enter there merges nothing and posts nothing.
  - With the menu open the row is live; the PR then re-renders with `mergeState: 'blocked'`: the row, now under its ordinary name, is `aria-disabled` and a
    click merges nothing.
- [ ] **Step 2: Run both suites side by side, see the new cases fail.**
- [ ] **Step 3: Implement.** The opening-focus effect must tell an override row from an ordinary one in the DOM or from `rows`; the implementer picks. Order:
  first enabled row that is not an override, else first blocked row.
- [ ] **Step 4: Docs.** `DESIGN.md`'s key strip: `Blocked` also covers failing checks, which is the board's stop and not GitHub's; the override rows, their
  copy, red tile and focus rule; `The track`: `can override` (warn) joins the Merge cell's words, and the List's Merge pill counts it. `Actions and their
  reasons`: `checks failing` closes the merge rows only while GitHub does not say `unstable`. `board.md`: one sentence at **Merge merges at once**.
- [ ] **Step 5: Run both suites plus `test/guards` (split in two commands, side by side) and `pnpm run typecheck`, see them pass. Commit** `feat(prs): merge a
  red PR from the Merge menu`.

### Task 3: Look at it

There is no mock file. The reference is the spec's **Design** section and this sketch, which the user picked:

```
Merge: can override

[ Blocked | v ]
  +-------------------------------+
  | [!] Merge anyway              |
  |     1 check failing ·         |
  |     merges into main now      |
  |-------------------------------|
  | [ ] Enable auto-merge         |
  |     checks failing            |
  | [ ] Update branch             |
  |     already up to date        |
  +-------------------------------+
```

- [ ] **Step 1: Run `/ui-verify`** on GitHub › PRs, Cards and List, light theme, at 1440 wide and at its narrow width. Fixtures: `unstable` red with one method;
  `unstable` red with three methods and 1 of 3 failing; `blocked` red; clean. Check that `can override` is not cut off in its cell, that the menu does not
  overflow, and that the red tile reads as red.
- [ ] **Step 2: Fix what it finds, re-measure, run the six PR suites split in parallel (`prs-lib`, `pr-track-lib`, `pr-layouts-lib`, `pr-row`, `prs-actions`,
  `prs-view`), commit.**