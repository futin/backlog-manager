# Merge a red pull request GitHub would accept — design

**Date:** 2026-12-27 · **Size:** a small change, client only · **Screen:** GitHub › PRs, List and Cards (`PrActions`)

## Why

ixray#490 read `Blocked` on the board while GitHub reported it `MERGEABLE` / `UNSTABLE`: one check was red and no rule required it. The block was the board's
own courtesy (`mergeBlock` in `client/src/lib/prs.ts` stops on any failing check), so the only way to merge was to leave for github.com. The person wants to
merge from the board whenever GitHub's API would accept it.

## What GitHub already tells us

`mergeStateStatus` is on every row (`PullRequestRow.mergeState`) and separates the two cases:

| `mergeState` with `checks: failure` | Meaning                                                | Merge from here |
| ----------------------------------- | ------------------------------------------------------ | --------------- |
| `unstable`                          | red, but nothing requires the check: GitHub will merge | offers override |
| `blocked`                           | a required check or review stops it                    | stays blocked   |
| `behind`                            | the base's up-to-date rule stops it                    | no, `Update`    |
| `unknown`, or anything else         | GitHub has not said it would merge                     | stays blocked   |

Read on 2026-12-27: ixray, lookout and release-kit have no required checks. audit-manager, backlog-manager, claude-agents-dashboard, guide-manager and ui-kit
require `ci / checks`, `ci / pr-title` and `ci / skills` through a ruleset nobody can bypass (`current_user_can_bypass: never`).

## Goals

- A PR whose ONLY obstacle is failing checks, and which GitHub reports `unstable`, can be merged from the Merge menu.
- The Merge cell stops claiming `blocked` about a PR GitHub would merge.

## Non-goals

- Bypassing a required check, a required review, a draft, a conflict or a switched-off sync.
- Auto-merge on a red PR: `autoMergeBlock` is unchanged.
- Any server, API or `shared/` change. `POST /api/prs/merge` never looked at checks, already sends the head SHA and already answers GitHub's refusal as a `409`.

**Anti-goal:** a red PR merged by a slip. One press must never do it.

## Approaches

1. **In the Merge menu (picked).** The main half stays `Blocked`; the menu's merge rows become live as `Merge anyway`. Opening the menu and picking the row is
   the deliberate step, so there is still no Confirm. Smallest change.
2. **On the main half, with an inline Confirm.** Easier to find, but it brings back the confirm step this page dropped on purpose, with more layout to hold.
3. **On the main half, one press.** Fastest, and one misclick puts a red PR on `main`.

## Design

**One predicate.** `canOverrideChecks(pr, repo)` in `client/src/lib/prs.ts`: true when `mergeBlock(pr, repo)` answers `checks failing`, `pr.mergeState` is
`unstable` and the repo allows at least one merge method. Everything below reads it. `mergeBlock` itself does not change, so the main half, the why-line and
auto-merge keep their answers.

**Merge cell** (`mergeCell`, `client/src/lib/pr-track.ts`): `can override`, tone `warn`, in place of `blocked`, only when the predicate holds. The checks before
it (merging, sync off, armed, draft) still win.

**Main half** (`nextMove`): unchanged. On an unarmed PR that is `Blocked`, dashed, reason `checks failing`, and a click does nothing; an armed one keeps
`Auto-merge on`.

**Menu rows** (`mergeMenuRows`): when the predicate holds, each merge row has `block: null`, is never ticked, and carries a new `override: true`; every other
row carries `false`.

- Label, one method: `Merge anyway`. Several: `Squash and merge anyway`, `Create a merge commit anyway`, `Rebase and merge anyway`.
- Line: `checkTally(pr)`'s `<count> <noun> failing · merges into <base> now`, so `1 check failing · …`, `1 of 3 checks failing · …`, `3 checks failing · …` when
  all three fail; with no tally, `checks failing · …`. No `· default` suffix: nothing is ticked, so no row repeats the main half.

**The row's look** (`PrActions`): every override row's tile is `red`, never `green`, however many methods there are.

**Focus.** Opening the menu focuses the first enabled row today. An override row must not take that focus, or Enter twice on the chevron would merge a red PR.
Focus goes to the first enabled row that is not an override; with none, to the first blocked row, which is focusable and does nothing. This is `Confirm`'s rule:
the safe answer holds the focus. On a PR like #490 that is `Enable auto-merge`, below the override row, and Shift+Tab reaches `Merge anyway`.
A poll can turn the rows into overrides while the menu is open, under a focus chosen before. The menu closes then, and the chevron takes the focus back.

**After the press.** The ordinary merge path: head SHA sent, `merging…`, merged in place, receipt. If GitHub refuses (a rule added since the read, a moved
head), its sentence is the row's outcome line, as for any merge.

## Tests

`prs-lib` (the predicate's truth table), `pr-track-lib` (cell, main half, rows, copy), `pr-row` and `prs-actions` (override row merges with its method; main
half still inert; focus; a `blocked` PR's rows still refuse). Then `/ui-verify` on both layouts.

## Docs

`.claude/DESIGN.md` (the key strip; Actions and their reasons; The track, which lists the Merge cell's words), `docs/subsystems/board.md` (Merge merges at
once), and the header comments in `pr-track.ts` and `PrActions.tsx` that restate them.