# Needs-person hold Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An item that an orchestrator run stopped for a person is marked on the board with its reason, and no run, tick or execute takes it until the user
clears it.

**Architecture:** The server derives a `hold` field for each tracker item from the claim and attention comments the poller already caches. Every gate (shared
ladder,
orchestrate queue, tick, execute) refuses on that field, and a thirteenth item write route stamps `cleared` on the deciding claim's comment. The driver changes
so
that every stop leaves a claim to read.

**Tech Stack:** TypeScript (NestJS server, React client, `shared/`), plain Node ESM for the skills' CLIs, jest and `node --test`.

**Spec:** [docs/superpowers/specs/2026-12-27-needs-person-hold-design.md](../specs/2026-12-27-needs-person-hold-design.md)

**This plan specifies behaviour, signatures and test cases, not literal code.** That overrides the writing-plans default of test assertions as code: each test
step lists cases with exact expected values, and the implementer writes the test in the style of the suite it joins. Size hints are soft. If a named signature
turns out wrong against the code, change it and say so in the commit body.

## Global Constraints

- Refusal sentence, everywhere, exactly: `a run stopped this item for a person — clear the hold first`.
- "Newest" always means the highest comment id, never a timestamp.
- `BacklogItem.hold` is absent when there is no hold, never `false` or `null`, and `server/src/tracker/map-issue.ts` is its only writer.
- No extra GitHub request per read. The hold comes from comments the poller already keeps.
- The server writes only the claim comment, and no git. Clear adds no label and no comment.
- `server/src/tracker/` must not import `server/src/orchestrator/` for anything this plan adds.
- A skill's `tools/` never imports from `shared/` or another skill; copies are pinned by a guard test.
- File-backed projects are untouched on every path. `failed` items are not held.
- Code, comments and lasting docs never cite `docs/superpowers/`. New prose wraps at 160 columns; commit bodies at 72.
- Read the matching `.claude/rules/*.md` before editing under its globs (CLAUDE.md's `## Rule files` table).
- jsdom fixtures date through `daysAgoDate`/`daysAgoStamp` (`test/helpers/dates.ts`); supertest suites listen through `listenLoopback`.
- Run only the suites a task touches. CI runs the full suite. `git add <files>` and `git commit` are separate commands; never `git add -A`.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

Commands: jest `pnpm exec jest <file>…`; node suites `node scripts/test-tmpdir.mjs <file>…`; types `pnpm run typecheck`.

## Review Focus

1. The Orchestrate sheet opens on a queue whose every item is held: it refuses to go on and says why, instead of starting a run with nothing to do. (Task 9)
2. A stop less than a minute old, or one whose time cannot be read: the band reads `parked just now`, or leaves the age out, never `now ago` or a dangling `·`.
   (Task 7)
3. An outsider posts a forged `bm:attention` comment on a public repo: its text never becomes the hold's reason. (Task 2)
4. A long reason with several lines or markup in it: the modal shows it as plain text with its line breaks, and it does not widen the modal. (Task 8)
5. `Confirm` pressed twice quickly: one request goes out and no error is left on screen. (Task 8)

## File map

| File | Change | Responsibility |
| --- | --- | --- |
| `server/src/tracker/claim-state.ts` | Create | Tolerant readers of `ClaimRecord.state`, `stageOf`, `stageAtOf` |
| `server/src/tracker/attention.ts` | Create | The `bm:attention` marker and its reader |
| `server/src/tracker/hold.ts` | Create | Deciding claim, hold derivation, clear verdict (pure) |
| `server/src/orchestrator/remote-runs.util.ts`, `orchestrator.service.ts`, `server/src/tracker/poller.service.ts` | Modify | Import from the new homes |
| `shared/types.ts`, `shared/agent.ts` | Modify | `ItemHold`, `ClaimCleared`, unhold request and result; `HOLD_REASON`, `holdBlock`, ladder rung |
| `server/src/tracker/map-issue.ts`, `server/src/items/sources/github.source.ts`, `source.ts`, `server/src/items/items-write.controller.ts` | Modify | The field, the write method, the route |
| `skills/backlog-orchestrate/`, `skills/backlog-tick/`, `skills/backlog-execute/`, `skills/backlog/` | Modify | Gates, claim before a stop, `unhold` |
| `client/src/components/board/HoldClear.tsx` | Create | Modal block |
| `client/src/lib/{live-bar,board-sort,item-stale,agents,orchestrate-draft}.ts`, `client/src/hooks/useOrchestrateDraft.ts`, `ItemCard`, `BoardView`, `ArchiveView`, `ItemModal`, `ItemsStep`, `styles.css` | Modify | Band, sort, stale rule, clear call, sheet row |
| `docs/subsystems/*`, `.claude/rules/*`, `.claude/DESIGN.md`, `CLAUDE.md`, `README.md`, `docs/overview.md` | Modify | Task 10 |

---

### Task 1: Move the claim-state and attention readers to `tracker/`

A move with no behaviour change, so that `tracker/` can read a claim's stage without importing `orchestrator/`.

**Files:**
- Create: `server/src/tracker/claim-state.ts`, `server/src/tracker/attention.ts`
- Modify: `server/src/orchestrator/remote-runs.util.ts:44-290`, `server/src/orchestrator/orchestrator.service.ts:11`, `server/src/tracker/poller.service.ts:18`
- Modify (comments naming the old home): `shared/types.ts:4234`, `skills/backlog-orchestrate/tools/orchestrate.mjs:4585-4588, 5565, 7893`,
  `skills/backlog-orchestrate/tools/orchestrate-tracker.test.mjs:1185`
- Test: `test/guards/marker-readers.test.ts:32-57`, `test/tracker/{marker-reader,tracker-poll}.test.ts`, `test/runs/remote-runs.test.ts`

**Interfaces:**
- Produces, from `claim-state.ts`: `isString`, `isObject`, `isRunVerification`, `readStageAt`, `isFixLoops`, `isRunSessionUsage`, `isRunAssumption`,
  `readClaimState(raw: unknown): ClaimState`,
  `stageOf(record: ClaimRecord, state: ClaimState): RunStage`, `stageAtOf(record: ClaimRecord, state: ClaimState): Partial<Record<RunStage, string>>`, and
  `ms(stamp: unknown): number | null`, which `remote-runs.util.ts` keeps using and now imports. Their other helpers move with them and stay private.
- Produces, from `attention.ts`: `ATTENTION_PREFIX`, `ATTENTION_LINE`, `ParsedAttention`, `parseAttention` — signatures unchanged.

- [ ] **Step 1: Point the tests at the new homes.** Update the imports in the three suites above. In `marker-readers.test.ts`'s `FILES`, give
  `server/src/tracker/attention.ts` the
  entry `remote-runs.util.ts` has now (`defines`, `reads`, pattern `ATTENTION_LINE`) and remove the old one.
- [ ] **Step 2: Run them; expect failure** on the missing modules:
  `pnpm exec jest test/guards/marker-readers.test.ts test/tracker/marker-reader.test.ts test/tracker/tracker-poll.test.ts test/runs/remote-runs.test.ts`
- [ ] **Step 3: Move the code verbatim, comments included.** No re-exports from `remote-runs.util.ts`; every importer names the new file. `git grep
  "remote-runs.util"` afterwards: each
  remaining hit is about `deriveRemoteRuns`.
- [ ] **Step 4: Run Step 2's command plus `test/tracker/tracker-reconcile.test.ts test/guards/server-layering.test.ts
  test/orchestrator/orchestrator-runs.test.ts`, and typecheck.** Expect PASS.
- [ ] **Step 5: Commit** `refactor(tracker): move the claim-state and attention readers beside the claim`.

### Task 2: Derive the hold and carry it on the item

**Files:**
- Create: `server/src/tracker/hold.ts`; Test: `test/tracker/tracker-hold.test.ts`
- Modify: `shared/types.ts` (`BacklogItem` after `unvetted`; `ClaimRecord` after `finished`, and the `state` comment at 4120-4139),
  `server/src/tracker/attention.ts`, `server/src/tracker/map-issue.ts:194-375`,
  `server/src/items/sources/github.source.ts` (`list` 165-197, `find` 238-255)
- Test: `test/tracker/tracker-map.test.ts`, `test/tracker/tracker-items.test.ts`

**Interfaces:**
- Consumes: Task 1's `readClaimState`, `stageOf`, `stageAtOf`, `parseAttention`; from `claim.ts` `ParsedClaim`, `heldClaim`, `LOST_REASON`.
- Produces, in `shared/types.ts`:
  - `ItemHold { kind: 'parked' | 'needs-answers'; at: string; commentId: number; run: string; host?: string; branch?: string; worktree?: string; reason?: string
    }`
  - `BacklogItem.hold?: ItemHold`
  - `ClaimCleared { at: string; by: string }` and `ClaimRecord.cleared?: ClaimCleared`
- Produces, in `attention.ts`: `AttentionEntry` (`ParsedAttention` plus `commentId: number`) and `attentionByIssue(comments, writers): Map<number,
  AttentionEntry[]>`, one pass, modelled on `tickOutcomesByIssue`.
- Produces, in `hold.ts`: `decidingClaim(claims: readonly ParsedClaim[]): ParsedClaim | null`, `isCleared(record: ClaimRecord): boolean`,
  `deriveHold(claims: readonly ParsedClaim[], attention: readonly AttentionEntry[]): ItemHold | null`.
- `mapIssue` gains a ninth positional parameter `attention: readonly AttentionEntry[] = []`, and sets `hold` by the conditional spread its neighbours use, only
  for an open issue.

Rules `deriveHold` implements, in order:
1. Any unreleased claim (`heldClaim`, so stale ones too) → `null`.
2. Deciding claim: highest comment id among claims with `phase: 'execute'`, a `run`, and a release reason other than `lost`. None → `null`.
3. Its `stageOf` is not `parked` or `needs-answers` → `null`. An unreadable state already falls to `preflight` there.
4. `isCleared` → `null`. True only for an object whose `at` parses as a date and whose `by` is a non-empty string.
5. Kind `needs-answers` and a `groom` claim with a higher comment id, released with a reason outside `lost`, `stale`, `abandoned`, `aborted` → `null`. Never
   applies to `parked`.
6. Otherwise a hold. `at` is `stageAtOf(...)[kind]`, else `released.at`. `host` from the record, `branch` and `worktree` from the state, each absent when
   unknown. `reason` is the
   non-empty detail of the highest-id attention entry with the same run id and a matching kind: `parked` accepts `parked` and `fix-exhausted`, `needs-answers`
   its own.

- [ ] **Step 1: Write `tracker-hold.test.ts`.** Pure cases over `deriveHold`; every claim gets its own comment id, run id, session and host so a swapped pick
  fails.
  - Released `parked` → a hold with every field: kind, `at` from `stageAt.parked` (a different value from `released.at`), comment id, run, host, branch,
    worktree, reason.
  - A table over every `RunStage` as the release reason (typed `Record<RunStage, boolean>`): `true` for `parked` and
    `needs-answers`, each giving its own kind, `false` for the other thirteen. `needs-answers` as state stage, released
    `finished` and released `aborted` → hold.
    State stage `executing`, released `aborted` → none.
  - No `stageAt` entry → `at` is `released.at`.
  - Newer run claim ended `merged`, `failed`, `skipped` → none. Newer run claim `parked` → its own id and reason. An older id with a LATER timestamp does not
    decide.
  - Newer `lost` run claim → the older parked one still decides.
  - Newer hand `execute` claim (no `run`): unreleased → none; unreleased with an old heartbeat → none; released `stopped` or `abandoned` → the hold is back.
  - Newer `groom` claim released `stopped` (what `backlog.mjs stop` sends): `needs-answers` → none, `parked` → hold. Table over `lost`, `stale`, `abandoned`,
    `aborted`: `needs-answers` still held. An OLDER groom claim lifts nothing.
  - `cleared` valid → none. Malformed → held: `true`, `{}`, `{ at: 'x', by: 'board' }`, `{ at: <valid> }`, `{ at: <valid>, by: '' }`, `[]`.
  - Claim without host, branch and worktree → those keys absent (`'host' in hold` is false).
  - `state` missing or a string, released `finished` → none.
  - Reason: no attention → key absent; only another run's → absent; `fix-exhausted` for a `parked` hold → its text; a `parked` entry for a `needs-answers` hold
    → absent; two matching → the higher id's;
    empty detail → absent.
- [ ] **Step 2: Add the mapper and source cases.**
  - `tracker-map.test.ts`: open issue with a parked claim → `item.hold`; closed → no key; open again → back; no hold → `'hold' in item` is false; with
    `in-review` on, both `inReview` and `hold` are set.
  - `tracker-map.test.ts` or `attentionByIssue`'s own cases: an attention comment by an untrusted author gives no entry (Review Focus 3); two issues parked by
    the SAME run each get their own reason.
  - `tracker-items.test.ts`: `list` and `find` return equal `hold` for a held issue, reason included, and the fake GitHub's request count for a read is what it
    was without the hold.
- [ ] **Step 3: Run and see them fail:** `pnpm exec jest test/tracker/tracker-hold.test.ts test/tracker/tracker-map.test.ts test/tracker/tracker-items.test.ts`
- [ ] **Step 4: Implement.** `list` builds the attention map once, as it does the tick outcomes; `find` passes its issue's entries. Rewrite the `state` comment:
  `hold.ts` now decides on `state.stage` for a
  `needs-answers` stop, still through the tolerant reader, and an unreadable state means no hold. Document `hold` in the style of `unvetted`: optional, never
  `false`, one writer, read by every execute gate.
- [ ] **Step 5: Run Step 3's command plus `test/tracker/tracker-read-counts.test.ts test/tracker/tracker-claim.test.ts`, and typecheck.** Expect PASS.
- [ ] **Step 6: Commit** `feat(tracker): derive a hold for an item a run stopped for a person`.

### Task 3: The ladder rung

**Files:**
- Modify: `shared/agent.ts:540-662`
- Test: `test/agents/agents-shared.test.ts` (~1304-1402), `test/agents/dispatch-button.test.tsx`, `test/tracker/tracker-dispatch.test.ts`

**Interfaces:**
- Consumes: `BacklogItem.hold`.
- Produces: `HOLD_REASON` (the sentence), `holdBlock(item: Pick<BacklogItem, 'hold' | 'groomed'>): string | null` — the sentence when `hold` is set and `groomed
  === true`, else `null`.
  `itemLadderBlock` order becomes in-review, execute-held, hold, unvetted, plan-review.

- [ ] **Step 1: Write the failing tests.**
  - The sentence as a literal. `holdBlock`: groomed held → sentence; ungroomed held (`false` and `null`) → `null`; no hold → `null`.
  - Ladder order against each neighbour: in-review + hold → in-review's sentence; an `executeHeld` value + hold → that value; hold + unvetted → hold; hold +
    plan-review → hold; hold alone → hold.
  - `DispatchButton`: held groomed task → disabled, described by the sentence, a click dispatches nothing. Held item with plan-review and `onReview` → no
    `Review plan` chip. Held ungroomed bug → groom enabled.
  - Server, through `find`: `plan` and `dispatch` of a held groomed issue refuse with the sentence and the status the plan-review rung answers, and nothing is
    spawned. A held ungroomed issue still dispatches a groom.
- [ ] **Step 2: Run and see them fail:** `pnpm exec jest test/agents/agents-shared.test.ts test/agents/dispatch-button.test.tsx
  test/tracker/tracker-dispatch.test.ts`
- [ ] **Step 3: Implement**, and correct the comments that count or list the rungs in `shared/agent.ts` and `DispatchButton.tsx`.
- [ ] **Step 4: Run again, and typecheck.** Expect PASS.
- [ ] **Step 5: Commit** `feat(agents): refuse to execute an item that is on hold`.

### Task 4: The skills' gates

**Files:**
- Modify: `skills/backlog-orchestrate/tools/orchestrate.mjs:2290-2522`, `skills/backlog-tick/tools/tick.mjs:800-830`, `skills/backlog-execute/SKILL.md:214-227`,
  `skills/backlog-execute/references/backlog-tick.md:21`, `skills/backlog-orchestrate/references/tracker.md`
- Test: `skills/backlog-orchestrate/tools/orchestrate-tracker.test.mjs`, `skills/backlog-tick/tools/tick.test.mjs`, `skills/backlog/tools/backlog.test.mjs`,
  `test/agents/agents-shared.test.ts`

**Interfaces:**
- Consumes: the API row's `hold` and `groomed`; Task 3's `HOLD_REASON`.
- Produces: in `orchestrate.mjs`, `const HOLD_REASON = '…'` on one line (the twin test reads source) and `holdGate(item, verdict)`, shaped like `unvettedGate`
  and nested between
  `inReviewGate` and `unvettedGate`, speaking only when `item.groomed === true`. `inProgressGate` stays the outermost: it needs a live claim and a hold needs
  none, so the two never speak together. The comment above the nesting counts four marks; it becomes five.

- [ ] **Step 1: Write the failing tests.**
  - `plan --json` over the API: a held groomed item is `gate: 'ungroomed'` with the sentence as `reasons[0]` and `questions: []`; the same when `--ids` names
    it; a second, free item stays ready. Held + in-review →
    in-review's reason first. Held + unvetted → the hold's reason first. Held + ungroomed → the ordinary ungroomed reasons, without the sentence.
  - `init` with a held item: it is not dispatched and is recorded `ungroomed` as an in-review one is.
  - Tick: a held groomed item and a free one → the free one is picked; only held ones → no execute, and the execute half of the reason reads
    `no ready bug or task`; a held ungroomed item is
    still a groom candidate.
  - Twin: `agents-shared.test.ts` finds `const HOLD_REASON = '<sentence>';` in `orchestrate.mjs`, and the sentence in `backlog-execute/SKILL.md`.
  - Prose, in `backlog.test.mjs`: execute's refusal gate names `"hold":`, `Clear hold`, `backlog.mjs unhold` and `--fix-rounds`.
- [ ] **Step 2: Run and see them fail:** `node scripts/test-tmpdir.mjs skills/backlog-orchestrate/tools/orchestrate-tracker.test.mjs
  skills/backlog-tick/tools/tick.test.mjs skills/backlog/tools/backlog.test.mjs`
  and `pnpm exec jest test/agents/agents-shared.test.ts`
- [ ] **Step 3: Implement.** In tick, a held item is skipped where the other API marks are, before the points counts; fix the comment that counts the marks. The
  execute bullet follows its two neighbours' form: in a
  tracker project, in either finish mode, refuse an item whose `show <id> --json` carries `"hold":`, say the sentence, and name both ways to clear it (`Clear
  hold` in the item on the board, or
  `backlog.mjs unhold <id>`). Exception: a trigger carrying `--fix-rounds` goes on, and the hold is not cleared by it.
- [ ] **Step 4: Run again.** Expect PASS.
- [ ] **Step 5: Commit** `feat(skills): keep a held item out of runs, ticks and executes`.

### Task 5: Every stop leaves a claim, and says what is open

**Files:**
- Modify: `skills/backlog-orchestrate/tools/orchestrate.mjs` (`cmdStage`, 4362-4487), `skills/backlog-orchestrate/SKILL.md:444` and the prose around 452 and 541,
  `skills/backlog-orchestrate/references/{check-failures,tracker}.md`
- Test: `skills/backlog-orchestrate/tools/orchestrate-tracker.test.mjs`, `skills/backlog-orchestrate/tools/orchestrate-prompts.test.mjs`

**Interfaces:**
- Consumes: `trackerClaim(run, item)` → `{ won: true, commentId }`, `{ won: false, note }`, or throws `OrchestrateError`; `trackerRelease`, `trackerHeartbeat`,
  `trackerQueueLabel`.

Behaviour: on a tracker project, `stage <id> parked` and `stage <id> needs-answers` claim first when the queue item has no `claim`, after every refusal
`cmdStage` already makes (stop, pause, lease) and through the same path as `preflight`.
- Won → the claim is recorded, then the stage is written; `parked` releases it with reason `parked`, `needs-answers` heartbeats it.
- `won: false` → exactly what `preflight` does: staged `skipped` with the holder in the note, exit `0`.
- Thrown → the stop is written as asked, exit `0`, one stderr line, no claim recorded.
- An item that already has a claim, and every files project, makes no claim call.

- [ ] **Step 1: Write the failing tests** (`seededTrackerRun`, `withApi`, `runApi`, `closedPort`; put two items in the queue, only one of them stopped).
  - Never-claimed item, `parked`, claim won: the API sees claim then release, on that item, reason `parked`; the run file has stage `parked` and the claim's
    comment id.
  - The same for `needs-answers`: claim, then a heartbeat whose state stage is `needs-answers`, and no release; a later `finish --status done` releases it
    `finished`.
  - Claim lost (409 naming another run, then one naming a hand session): stage `skipped`, holder in the note, exit `0`, queue label removed.
  - Table for `parked` and `needs-answers` against 429, 502, 503 and `closedPort()`: exit `0`, the stage as asked, no claim on the item, exactly one stderr line
    about the claim.
  - An already claimed item staged `parked`: no claim call. A files run: no request at all.
  - Under a stop request, `stage <id> parked` on a never-claimed item still exits `10` and sends no claim.
  - Prose: `asked, no channel — skipped` appears nowhere under `skills/`; SKILL.md's `needs-answers` command has a `--detail` placeholder asking for the open
    decision in the driver's own words; the rule against quoting the item is still there.
- [ ] **Step 2: Run and see them fail:** `node scripts/test-tmpdir.mjs skills/backlog-orchestrate/tools/orchestrate-tracker.test.mjs
  skills/backlog-orchestrate/tools/orchestrate-prompts.test.mjs`
- [ ] **Step 3: Implement.** The new `--detail` is `"<the decision that is open, your words>"`. An existing queue-label case may expect a never-claimed park to
  make only a label call; update it only where this
  behaviour is the reason. State in `references/tracker.md` that a stop claims too, and why: a stop without a claim leaves nothing to hold.
- [ ] **Step 4: Run again.** Expect PASS.
- [ ] **Step 5: Commit** `feat(orchestrate): claim an item before stopping it for a person`.

### Task 6: Clear — the write route and the CLI verb

**Files:**
- Modify: `shared/types.ts` (after `ItemPointsResult`), `server/src/tracker/hold.ts`, `server/src/items/sources/source.ts:271`,
  `server/src/items/sources/github.source.ts` (beside `points` 1198 and `editClaim` 1421),
  `server/src/items/items-write.controller.ts`, `skills/backlog/tools/backlog.mjs` (usage ~2465, verbs ~4089-4155)
- Modify (comments only): the total of item write routes goes from twelve to thirteen, and the count without `abort` (which `agents/` serves) from eleven to
  twelve. Totals: `server/src/tracker/poller.service.ts:767`, `server/src/items/write-gate.util.ts:18,20-21`,
  `items-write.controller.ts:31`. Without `abort`:
  `items-write.controller.ts:31,39,222,396`, `server/src/items/items.service.ts:328,389`, `source.ts:141`, `write-gate.util.ts:7`, `shared/types.ts:4003`,
  `agents-origin-guard.test.ts:102`, `test/server/outage.test.ts:46`, `test/tracker/tracker-cold-cache.test.ts:328`. `plan-review` stays the
  eleventh route and `points` the twelfth; the lists that name each route in order gain `unhold`, the thirteenth: `items-write.controller.ts:31-32`,
  `test/tracker/tracker-write.test.ts:24-28`, `test/agents/agents-origin-guard.test.ts:150-152`. Docs are Task 10's.
- Test: `test/tracker/{tracker-hold,tracker-write,tracker-sync-refusals}.test.ts`, `test/agents/agents-origin-guard.test.ts:181`,
  `test/guards/{wire-types,server-write-paths}.test.ts`, `skills/backlog/tools/backlog.test.mjs`

**Interfaces:**
- Produces: `POST /api/items/unhold`; `ItemUnholdRequest extends ItemWriteRequest { id: string; commentId: number; session?: string }`; `ItemUnholdResult { id:
  string }`.
  `cleared.by` is `session` when sent, else the literal `board`. A `session` that is present but not a non-empty string is a 400.
- Produces, in `hold.ts`: `clearVerdict(claims, commentId, open: boolean)` → `{ kind: 'clear', claim } | { kind: 'already' } | { kind: 'held', holder:
  ParsedClaim } | { kind: 'newer' } | { kind: 'none' }`.
- CLI: `backlog.mjs unhold <id>`.

`clearVerdict`, first match wins:

| State on the fresh read | Verdict | Answer |
| --- | --- | --- |
| Issue closed | `none` | 409 `<id> is not on hold` |
| An unreleased claim exists | `held` | 409 `<id> is held by session <session>`, with the `holder` body `release` sends |
| The sent claim decides and is cleared | `already` | 200, no write |
| The sent claim decides and holds the item | `clear` | 200, comment edited |
| Another claim decides and holds the item | `newer` | 409 `<id> was stopped again since — reload and read the new reason` |
| Anything else | `none` | 409 `<id> is not on hold` |

`<id>` is the `#<n>` form.

- [ ] **Step 1: Write the failing server tests.** `clearVerdict`: one case per row, plus a `needs-answers` hold a later groom lifted → `none`, and a newer
  deciding claim that is itself cleared → `none`. Through the route:
  - Success: exactly one comment PATCH, on the deciding claim's comment among several; the record equals the old one plus `cleared: { at: <server clock>, by:
    'board' }`; no label call, no new comment; the next `list` has no `hold` without a sync.
  - With `session: 's-7'` → `by: 's-7'`.
  - Repeat → 200 and no PATCH. Outdated id, closed issue, held item (live, and stale) → the 409 sentences above and no PATCH.
  - Sync off → the refusal its siblings answer, no request. Files project → refused as its siblings are. Unknown id → 404. `commentId` missing, `0`, `'7'` → 400
    `commentId must be a positive integer`.
  - A `finished` stamp through `heartbeat` after a clear keeps `cleared` byte for byte.
  - The route is in the origin-guard list, the wire-types table and the write-path guard.
- [ ] **Step 2: Write the failing CLI tests** (`withApi`, `runNode`, `apiEnv`).
  - A held item → POST body `{ project, id: '#31', commentId: <the row's>, session: <this session> }`, stdout `hold cleared: #31`, exit `0`. `31`, `#31` and the
    URN all work.
  - No `hold` on the row → stderr `#31 is not on hold`, exit `1`, no POST. Not in the index → the `no item` sentence, exit `1`.
  - A 409 → the server's sentence on stderr, exit `1`. API down → the exit code `points` gives. Files project → refused with exit `1`, as `plan-review` is
    there. No id → usage. The verb is in the help list.
- [ ] **Step 3: Run and see them fail:** `pnpm exec jest test/tracker/tracker-hold.test.ts test/tracker/tracker-write.test.ts
  test/tracker/tracker-sync-refusals.test.ts test/agents/agents-origin-guard.test.ts test/guards/wire-types.test.ts test/guards/server-write-paths.test.ts`
  and `node scripts/test-tmpdir.mjs skills/backlog/tools/backlog.test.mjs`
- [ ] **Step 4: Implement.** `GithubSource.unhold(project, marker, req)` follows `points`: `ready`, `issueNumberFor`, `writeChain`, a fresh issue and
  `allClaims`, the verdict, one comment edit, absorb. `editClaim`'s `decide` sees one claim and
  always writes, so either widen it (whole claim list, and a no-write success) or write the edit beside it; do not copy its PATCH-and-absorb half twice.
- [ ] **Step 5: Run again, and typecheck.** Expect PASS.
- [ ] **Step 6: Commit** `feat(items): clear a hold from the API and the command line`.

### Task 7: The card — band, sort, never stale

Draws a view. The mock is the card sketch in the spec's "On screen" section; the visual rules are `.claude/DESIGN.md` §8.3.

**Files:**
- Modify: `client/src/lib/live-bar.ts:170-205`, `client/src/lib/board-sort.ts:120-170`, `client/src/lib/item-stale.ts:76-140`,
  `client/src/components/board/ItemCard.tsx`, `client/src/components/board/BoardView.tsx:532-775`, `client/src/styles.css:889-908`
- Test: `test/runs/live-bar.test.ts`, `test/board/{board-sort,board-live-cards,queued-strip-style}.test.*`, `test/items/item-stale.test.ts`,
  `test/tracker/tracker-board.test.tsx`

**Interfaces:**
- Consumes: `BacklogItem.hold`, `elapsedSince(started, now)`, `machineLabelByHost(view, host)`.
- Produces: `heldStripFor(hold: ItemHold | undefined, machine: string | null, bar: LiveBar | null, now: number): HeldStrip | null` with `HeldStrip { word:
  string; title: string }`; `queuedStripFor(queued, bar, held)`,
  `null` while `held` is set; `sortRank(item, stage, now): 0 | 1 | 2`, `0` for a held item and `liveRank` otherwise, used by `sortItems` alone; `NO_REASON =
  'the run recorded no reason'`; an `ItemCard` prop `holdMachine?: string | null`.

- [ ] **Step 1: Write the failing tests.**
  - Words: `needs you · parked 2h ago · linux_secondary`; no machine → `needs you · parked 2h ago`; `needs you · has questions · 2h ago · linux_secondary`. An
    age `elapsedSince` calls `now` → `parked just now` and
    `has questions · just now`. Unreadable `at` → `needs you · parked · linux_secondary` and `needs you · has questions`. (Review Focus 2)
  - Title is the reason; without one, `the run recorded no reason`.
  - Precedence on a rendered card: live run strip and hold → only the live strip; stale claim strip and hold → only that; hold and queued → only the held band;
    queued alone → as today.
  - The machine is the configured remote's label; this machine, an unknown host and no host name nothing.
  - Sort: held above rank 1, level with rank 0, then by the picked key; two held items keep the picked key's order between them. `liveRank` of a held item stays
    `2`; under the "In progress" filter it is not
    listed, and a board with only held items runs the slow clock.
  - `liveKind` of a held item is what it was without the hold.
  - Stale: a held bug past `staleDays` is not stale and does not leave the Board; the same bug without the hold is and does.
  - Style, in `queued-strip-style.test.ts`: `.board-card-held` has the queued band's height, padding and font size, `.ui-pill-warn`'s ink and tint, and no
    gradient.
- [ ] **Step 2: Run and see them fail:** `pnpm exec jest test/runs/live-bar.test.ts test/board/board-sort.test.ts test/board/board-live-cards.test.tsx
  test/board/queued-strip-style.test.ts test/items/item-stale.test.ts test/tracker/tracker-board.test.tsx`
- [ ] **Step 3: Implement.** The band sits where the queued band does, and long text is cut with an ellipsis on one line. Update `liveRank`'s reader list and
  add the held rule to `isStale`'s comment in `item-stale.ts`.
- [ ] **Step 4: Run again plus `test/board/board.test.tsx test/items/archive.test.tsx test/guards/design-guards.test.ts`, and typecheck.** Expect PASS.
- [ ] **Step 5: Commit** `feat(board): mark a card that a run stopped for a person`.

### Task 8: The modal — reason and Clear hold

Draws a view. The spec's "On screen" (Modal) and "Clear" sections give content and copy; the layout follows `ReviewLift`, `.claude/DESIGN.md` for both.

**Files:**
- Create: `client/src/components/board/HoldClear.tsx`; Test: `test/agents/hold-clear.test.tsx`
- Modify: `client/src/lib/agents.ts:402-440`, `client/src/components/board/ItemModal.tsx:71-245`, `client/src/components/board/BoardView.tsx:797-805`,
  `client/src/components/archive/ArchiveView.tsx:353-368`,
  `client/src/styles.css`
- Test: `test/items/{item-modal,archive}.test.tsx`

**Interfaces:**
- Consumes: `POST /api/items/unhold`, `ItemUnholdRequest`, `NO_REASON`, `useAction`, `Confirm`.
- Produces: `clearHold(item: BacklogItem & { hold: ItemHold }): Promise<ItemUnholdResult>`, sending
  `{ project: item.projectPath, id: item.id, commentId: item.hold.commentId }` with `satisfies
  ItemUnholdRequest` and no `session`; `HoldClear({ item, onCleared? })`; an `ItemModal` prop `onCleared?`.

Behaviour: nothing without a hold. With one: the reason in full (or `NO_REASON`), then run, machine (the claim's `host` as recorded), worktree and branch, each
only when known. `Clear hold` is drawn only with `onCleared`. It opens the inline `Confirm`
with accept label `Confirm` and the text below; success calls `onCleared`; a failure shows the server's sentence in the error span and keeps the control.
- parked: `Runs can take this item again. The parked work is neither continued nor removed: a run on <machine> will likely stop at its worktree again, a run
  elsewhere starts from the beginning.` — `<machine>` is `hold.host`, else `the machine that parked it`.
- needs-answers: `Runs can take this item again. Unless its plan now holds the answers, a run will likely stop on the same questions.`

- [ ] **Step 1: Write the failing tests.**
  - No hold → nothing drawn. Every fact with distinct values; each absent one leaves no label behind; no reason → the `NO_REASON` sentence.
  - The three confirmation texts, exactly (parked with host, parked without, needs-answers). Dismiss and Escape close the confirmation, not the modal, and send
    nothing.
  - Confirm sends exactly `{ project, id, commentId }` once and calls `onCleared` once. Two quick presses → one request, no error (Review Focus 5).
  - A 409 `#31 was stopped again since — reload and read the new reason` is shown, and `onCleared` is not called.
  - A reason of three lines containing `<b>x</b>` renders as that literal text, line breaks kept, in the element with class
    `hold-reason`. A stylesheet case in this suite (`readStyles`, `ruleBlock`) pins `white-space: pre-wrap` and `overflow-wrap: anywhere` on that class (Review
    Focus 4).
  - Both mounts pass `onCleared` (the archive suite's shared-prop guard, with no new exception).
- [ ] **Step 2: Run and see them fail:** `pnpm exec jest test/agents/hold-clear.test.tsx test/items/item-modal.test.tsx test/items/archive.test.tsx`
- [ ] **Step 3: Implement.** `HoldClear` goes above `ReviewLift` in the modal. Its header comment cites its `.claude/DESIGN.md` subsection. Both mounts pass
  their `refetch`.
- [ ] **Step 4: Run again plus `test/board/dialog-escape.test.tsx test/guards/wire-types.test.ts test/guards/one-home.test.ts
  test/guards/design-guards.test.ts`, and typecheck.** Expect PASS.
- [ ] **Step 5: Commit** `feat(board): show why an item is on hold, and clear it`.

### Task 9: The Orchestrate sheet

Draws a view. The spec's "On screen" (Orchestrate sheet) section is the reference.

**Files:**
- Modify: `client/src/lib/orchestrate-draft.ts:40-215`, `client/src/hooks/useOrchestrateDraft.ts:354-364, 516-538` and its result type at 62-73,
  `client/src/components/board/orchestrate/ItemsStep.tsx`, `client/src/styles.css`
- Test: `test/orchestrator/{orchestrate-draft.test.ts,orchestrate-draft-hook.test.*,orchestrate-steps.test.tsx}`

**Interfaces:**
- Consumes: `holdBlock`.
- Produces: `splitHeld(rows: QueueRow[]): { queue: QueueRow[]; held: QueueRow[] }`, by `holdBlock(item) !== null`, applied to
  `splitInProgress(...).free`; `selectionRefusal(queueLength, visibleLength, tickedLength, max, inProgress, held)`, `held` a count like `inProgress`. The hook's
  `queue` becomes the rows a run can take, so the counts and the points split need no change of their own. It also returns `listed: QueueRow[]`: held and
  visible rows in `orchestrateQueue`'s order.
- The hook's existing `heldIds` means rows in PROGRESS. Rename it (`leftOutIds`) and let it carry the rows on hold too, both cut by the points limit as today, so
  `resolveSelection`'s third argument, `select all` and `select none` treat the two alike: neither is ever selected, and an unticked one still narrows. Without
  that, an item unticked and then put on hold would let the request become the whole queue, and run if the hold were cleared before its turn.

Rules: held rows stay listed under every points limit and are in no count (`N of M selected`, the points total, the hidden line). An ungroomed held row is not
"held" here, because the run only reports it as ungroomed. When `queue` is empty and `held` is not, `next` is
refused with `every item in this queue is on hold. Clear a hold first.` It speaks before `ALL_IN_PROGRESS` and before the limit's refusal, and `ItemsStep`'s
`allInProgress` also requires no held row, or its empty state would replace the list that shows them. Rows in progress stay hidden and counted as today.

- [ ] **Step 1: Write the failing tests.**
  - Queue: free `#1` (2 points), held `#2` (3), free `#3` (8), held ungroomed `#4` (1). `splitHeld` → `#1 #3 #4` and `#2`.
  - Step 2 of the sheet: `#2` is listed in its place, its checkbox disabled and unticked, the sentence shown on the row and tied to the checkbox by
    `aria-describedby`. The summary reads `3 of 3 selected`.
  - Untouched selection → no `ids` in the request. `#3` unticked → ids `#1 #4`. `select none` then `select all` → no `ids` again. With a hand order, ids never
    include `#2`.
  - Limit `5`: `#2` still listed, `2 of 2 selected`, hidden line `1 hidden: 1 above 5`, ids `#1 #4`.
  - Only `#2` in the queue → the refusal above, `next` disabled, with `any` and with a limit (Review Focus 1). No items at all → today's empty text and no
    refusal.
  - An item that becomes held while the sheet is open and ticked leaves the ids, and comes back ticked when the hold is cleared.
  - `#1` unticked, then held: with every other row ticked the request still carries `ids`, without `#1`.
  - One held row and one in progress, nothing else: the held row is listed, the hidden line reads `1 hidden: 1 in progress`, and the refusal is the hold's.
    Only rows in progress → `ALL_IN_PROGRESS`, as today.
- [ ] **Step 2: Run and see them fail:** `pnpm exec jest test/orchestrator/orchestrate-draft.test.ts test/orchestrator/orchestrate-draft-hook
  test/orchestrator/orchestrate-steps.test.tsx`
- [ ] **Step 3: Implement.** `orchestrate-steps.test.tsx:108-122` derives the hook's chain by hand; update it with the hook. Replace the row comment that says a
  checkbox is never disabled: an ungroomed row is not, a held one is.
- [ ] **Step 4: Run again, and typecheck.** Expect PASS.
- [ ] **Step 5: Commit** `feat(orchestrate): list a held item without letting it be picked`.

### Task 10: Docs and rule files

**Files:**
- Modify: `docs/subsystems/{api,board,skills,invariants}.md`, `docs/overview.md:81`, `README.md:94`, `CLAUDE.md:94`, `.claude/DESIGN.md` §8.3,
  `.claude/rules/{board,items,orchestrator,skills,tick,tracker}.md`
- Test: `test/guards/claude-rules.test.ts`

- [ ] **Step 1: Write the invariant.** In `invariants.md`, one section, **An item a run stopped for a person is held until the user clears it**: the reasoning
  (items stopped again over the same worktree or question), why it is derived from the claim and not a label, why
  the highest comment id decides, why a groom lifts only `needs-answers`, why `--fix-rounds` passes, why a stop claims first, and the accepted gap (a
  `needs-answers` stage that never reached the issue).
- [ ] **Step 2: Add its one rule bullet** to `.claude/rules/tracker.md`, linked to that anchor: derivation order, `clearVerdict`'s table in a sentence, the
  single writer. No CLAUDE.md headline, since the rule belongs to files under that glob and its byte budget is nearly spent.
- [ ] **Step 3: Update what is now false.** `board.md`: the ladder order (hold between execute-held and unvetted), "Five rules" → six with the held one, the
  `Confirm` list in the Escape rule, both mounts passing `onCleared`, the sheet's held rows. `orchestrator.md`: the driver also claims at a stop of a
  never-claimed item. `tick.md` and `skills.md`: the marks a tick and an execute refuse on. `docs/subsystems/*`: the same facts, the `hold` field, the `unhold`
  route and verb. DESIGN §8.3: the held band and the band order.
- [ ] **Step 4: Count the write routes as thirteen** in `CLAUDE.md:94`, `README.md:94`, `docs/overview.md:81`, `docs/subsystems/api.md:95`,
  `docs/subsystems/invariants.md` (872-873, 2124, 4768, 4784, 4884), `.claude/rules/items.md:7,51`, `.claude/rules/skills.md:131`. The count
  without `abort` becomes twelve in `docs/subsystems/api.md:57,180`, `docs/subsystems/invariants.md:4173`, `.claude/rules/items.md:12` and
  `.claude/rules/tracker.md:175`. The heading at 4768 changes its anchor,
  so change every link to `#the-twelve-item-write-routes-…` with it, and keep any CLAUDE.md headline byte-equal with its rule-file copy.
- [ ] **Step 5: Check.** `git grep -niE "eleven|twel(ve|fth)" -- . ':!docs/superpowers' ':!audits'` and read each hit: none may still give twelve as the total
  of item write routes, or eleven as the count without `abort`. Many hits count other things (labels, popovers, Jira routes) and stay. Then
  `pnpm exec jest test/guards`. Expect PASS.
- [ ] **Step 6: Commit** `docs: describe the hold on an item a run stopped for a person`.

### Task 11: `/ui-verify`

- [ ] **Step 1: Run `/ui-verify`** in the light theme against the spec's card sketch and copy, with fixture data and not live issues. Never press `Clear hold`
  on a real issue. States to look at: a parked card with a remote's machine; a `has questions` card; a card with a very long title
  and reason; held beside a live, a queued and a plain card, for sort order and band height; the modal with every fact, with none, with the confirmation open
  and with an error; the Orchestrate sheet with a held row, under a limit, and with only held rows; card and modal at phone width.
- [ ] **Step 2: Fix each defect on the branch**, with a test where one can catch it, and commit `fix(board): …`.
