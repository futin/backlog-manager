# Groom many items from the board, step 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pick whole sections or single items on the board and have one session groom them all, with progress on the board and one button that brings back the items
that need an answer.

**Architecture:** A new server route derives and checks every item, reserves them together and starts one ordinary `/backlog-groom` session with a prompt the
server composes. The group lives in a small in-memory store that both the single launch and a new service read; progress is worked out from the items on every
read. The Orchestrate sheet gains a Groom side, and the board gains group lines and a queued mark. The groom skill learns the two board prompts, a depth check
(`backlog.mjs plan-check`) and per-session body files.

**Tech Stack:** NestJS (`server/src`), React + Vite (`client/src`), shared types (`shared/`), dependency-free Node CLIs with `node --test`
(`skills/*/tools/*.mjs`), jest.

**Spec:** [2026-12-29-multi-groom-design.md](../specs/2026-12-29-multi-groom-design.md), everything except "Step 2".

**Plan convention (overrides the writing-plans template):** steps give behaviour, signatures and exact test cases, never test or implementation code. Where a
test case names a value, that value is the requirement. The implementer writes the code and may disagree with a step, saying why. Any size hint is soft.

## Global Constraints

- Step 1 always starts one session. No Sessions control, no splitting, no `starting 3 of 5`.
- Dispatch derives the action and never accepts one. An item is claimed when its turn comes, one at a time, and the lowest live claim comment wins.
- The server writes no item file and makes no git write. A group is never written to disk.
- A repo whose sync is off refuses a group. A stored setting that cannot be read refuses the launch: fail closed.
- The tick and the orchestrator do not know about groups. A queued mark is a plan, never a claim: only this server's launch checks read it.
- Prompt limit 4,000 characters (`JIRA_PROMPT_MAX`, `shared/types.ts`), measured before anything is reserved. Session name at most 60 characters, in `NAME_RE`.
- Warning above 8 items, exact text: `More than 8 items in one session: later plans tend to get thinner.`
- Prompt markers, exact text: `[backlog-group]` and `[backlog-group-finish]`. `plan-check` exits `4` when something is missing.
- 15 minutes is `RUN_STALE_MS`; the start-up grace is `JIRA_LIVE_GRACE_MS`. Import both, never restate them.
- pnpm only. Comments explain why, at the surrounding density. New prose wraps at 160 columns. Code and lasting docs cite `docs/subsystems/`, never
  `docs/superpowers/`.
- Before editing a file by any route that does not `Read` it, read its rule file: `skills.md`, `dispatch-watchdog.md`, `orchestrator.md`, `board.md`, `items.md`,
  `jira.md`, `tests.md`. A task that touches `.claude/rules/`, `CLAUDE.md` or `invariants.md` runs `pnpm exec jest test/guards/claude-rules.test.ts`.
- Never run the whole `pnpm test`. Run the suites each task names, plus every hit of `grep -rl <symbol> test/` for a shared symbol whose callers changed.
- `git add <files>` and `git commit` are separate commands, never `git add -A`. Commit messages end with the implementing session's attribution trailer.
- **Mockups** (every UI task is built from these, not from the spec's sketch): `docs/superpowers/specs/2026-12-29-multi-groom-mockups/groom-sheet-items.jpg` and
  `docs/superpowers/specs/2026-12-29-multi-groom-mockups/board-group-lines.jpg`. One known error in the second: a queued card's `groom` button must be disabled.

## Review Focus

1. The session ends between two items, or crashes: every unreached item becomes left and can be groomed again at once. (Task 4)
2. The dashboard cannot be read while a group runs: the group stays live, its counts still move, and nothing is released. (Task 4)
3. The item list changes while the sheet is open (an item is groomed, claimed or filed elsewhere): the new item is never swept in, and one that became blocked
   leaves the selection instead of failing the whole Start. (Task 5)
4. Two presses, or two tabs, start overlapping groups: exactly one session starts. (Task 3)
5. A section name or id list long enough to overflow: 28 rows, a 120-character title and a 390-pixel window keep the footer and the counts in view. (Task 5, and by eye in Task 7)

## Decisions the spec leaves open

- **The group session is started one-shot** (`LaunchOpts.oneShot`): it never asks, so holding the dashboard's reply window open after its last turn would only
  delay "Answer and finish". The finishing session is not one-shot, because the user talks to it. `jira.md` says no other launch sets the flag; that changes.
- **A finishing session is a new group** holding the left items it took. Because an item belongs to its newest group, those leave the older line, which goes away
  when nothing left remains in it.
- **After an unknown spawn the route still answers the spawn's own error**, as every launch does, and the group exists anyway. The sheet shows the error; the
  line on the board says `may have started`.
- **An `unsure` group's 15 minutes** count from the last moment an item was claimed, in progress or finished. A release therefore restarts them: right after one the
  session is usually about to claim the next item.
- **The queued reading reaches the client in one new polled payload**, `GET /api/agents/groom-groups`, and never on `BacklogItem`.
- **Stop never releases a claim itself.** `ItemsAbortService.abort(project, id)` already stops a session and then releases its claim, and stays the one place that
  sends `authority: 'board'`. The group's Stop calls it for the item its session holds, and only stops the session when it holds none. So the rule "a tracker
  item is written only through the thirteen `/api/items/*` write routes" gains one caller of the ninth route's service and no fourteenth write. Task 7 says so in
  `CLAUDE.md`, `.claude/rules/items.md` and `invariants.md`.
- **Path tokens** in an item body follow `pathTokens` of `skills/backlog/tools/drift-lib.mjs`. The server may not import a skill's tool, so it keeps a copy that
  a twin test holds to the original.

## File structure

| File | Responsibility |
| --- | --- |
| `skills/backlog/tools/plan-check-lib.mjs` (new) | what a groomed item's body lacks, pure |
| `server/src/agents/groom-prompt.util.ts` (new) | the two prompts, the session name, the order by shared paths |
| `server/src/agents/groom-groups.store.ts` (new) | the groups in memory |
| `server/src/agents/groom-groups.service.ts` (new) | start, read, stop, dismiss, finish |
| `server/src/agents/groom-groups.controller.ts` (new) | the five routes |
| `client/src/lib/groom-draft.ts`, `client/src/hooks/useGroomDraft.ts` (new) | the Groom side's selection and request |
| `client/src/components/board/orchestrate/GroomItemsStep.tsx`, `GroomModesStep.tsx` (new) | its two steps |
| `client/src/lib/groom-groups-api.ts`, `client/src/hooks/useGroomGroups.ts` (new) | the wire and the poll |
| `client/src/lib/groom-groups.ts`, `client/src/components/board/GroomGroupLines.tsx` (new) | the lines above the columns |

---

### Task 1: `backlog.mjs plan-check`

**Files:**
- Create: `skills/backlog/tools/plan-check-lib.mjs`, `skills/backlog/tools/plan-check-lib.test.mjs`
- Modify: `skills/backlog/tools/backlog.mjs` (a command beside `drift`, and the usage text), `skills/backlog/tools/backlog.test.mjs`
- Docs: `docs/subsystems/skills.md` (the `backlog.mjs` command list), `.claude/rules/skills.md` (one unlinked bullet)

**Interfaces:**
- Consumes: `planSection`, `extractSection`, `pathTokens` (`drift-lib.mjs`), `deriveGroomed`, and the way `drift` reads an item in both kinds of project.
- Produces: `planGaps({ projectRoot, section, body, isGroomed }) → string[]`, with `isGroomed: (section, body) => boolean | null`; CLI `plan-check <id> [--json]`.

- [ ] **Step 1: Write the failing lib tests.** They pass the real `deriveGroomed`, imported from `backlog.mjs` as `backlog.test.mjs` does, never a stub. A temporary directory stands in for the project, holding `src/a.ts`. Cases:
  - a task with a filled `## Plan` that cites `` `src/a.ts:12` ``, a `## Verify` section with one list line, and a `## Points` section with one line → `[]`;
  - a bug with `## Cause` and `## Fix` filled, the citation inside Fix, the rest as above → `[]`;
  - empty Plan → one gap naming `## Plan`; a bug whose Fix is `Not decided` → one gap naming `## Cause` and `## Fix`; the other gaps are still listed beside it;
  - a plan citing only `` `src/new.ts` `` (absent, directory exists) → no gap; citing only `` `nowhere/new.ts` `` → a gap with the words `no file reference`;
  - a plan citing only `` `node x/y.mjs drift` `` → the same gap, since that is a command and not a file;
  - a path that climbs out of the project (`` `../other/a.ts` ``) → does not count, although the fixture creates that file beside the project directory;
  - `## Verify` missing, and `## Verify` present but blank → a gap naming `## Verify`; the same two
    for `## Points`. The number in the item's points field or label is not read: the section says why the size is what it is, and that is what is checked.
- [ ] **Step 2: Run** `node --test skills/backlog/tools/plan-check-lib.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `planGaps`.** `deriveGroomed` lives in `backlog.mjs`, which will import this lib, so the lib takes it as a parameter (`isGroomed`), never
  as an import. Order of gaps: plan (or cause and fix), file reference, verify, points. File existence is asked of the working tree.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Write the failing CLI tests** in `backlog.test.mjs`, beside the `drift` cases and with their fixtures, for a files project and a tracker project:
  - complete item → exit 0, stdout `plan-check <id>: complete`;
  - gaps → exit 4, one stdout line per gap; `--json` → `{ "id", "missing": [...] }` with the same exit codes;
  - unknown id → exit 1; an idea, refactor or out-of-scope id → exit 1 and a sentence saying only bugs and tasks have a plan; no id → the usage exit `drift` has;
  - the API down on a tracker project → the exit `drift` gives, never 4;
  - no file and no issue is written: the store's bytes and the fake API's request log show reads only.
- [ ] **Step 6: Run** `node --test --test-name-pattern "plan-check" skills/backlog/tools/backlog.test.mjs`. Expected: FAIL.
- [ ] **Step 7: Add the command**, then run both files whole. Expected: PASS. First confirm 4 is free with `grep -nE ", 4\)|return 4|exit\(4" skills/backlog/tools/*.mjs`.
- [ ] **Step 8: Write the docs lines, run `pnpm exec jest test/guards/claude-rules.test.ts`, and commit** as `feat(skills): report what a groomed plan lacks`.

### Task 2: The groom skill learns groups, plan-check and private body files

**Files:**
- Modify: `skills/backlog-groom/references/backlog-tick.md` (58–59), `skills/backlog-groom/references/pr-mode.md` (120–121, which describes the paths being replaced),
  `skills/backlog-groom/SKILL.md` ("Several items in one session" 86–103, the tracker section 105–182, Promote 296, Plan the fix 432, "Next" 606)
- Test: create `test/agents/groom-group-skill.test.ts` (jest; `test/agents/agents-shared.test.ts` already reads this SKILL.md the same way)
- Docs: `docs/subsystems/skills.md` (the multi-item paragraph near 111)

**Interfaces:**
- Consumes: `plan-check` (Task 1).
- Produces: the meaning of `[backlog-group]` and `[backlog-group-finish]`, which Task 3's prompts use.

- [ ] **Step 1: Write the failing text tests**, reading the skill file and its `references/`:
  - no `/tmp/item.md`, `/tmp/task.md`, `/tmp/promoted.md`, `/tmp/rejection.md` or any other fixed `/tmp/` path is left in any of them, and `mktemp -d` appears;
  - `plan-check` appears in Promote, in Plan the fix, and in the tracker section;
  - one needle per rule of step 3, in the table form `backlog.test.mjs:2980` uses, each naming the rule that was lost: both markers; never ask; order kept; the three
    unclear cases; doubt about size settled as not project-sized; one round before the first claim; an unanswered item stays unclaimed; held items skipped and
    named; plan-check before any release; an unfillable gap named and the item released; another non-zero exit is a failed check.
- [ ] **Step 2: Run the suite.** Expected: FAIL.
- [ ] **Step 3: Edit the skill.** It must say:
  - **`[backlog-group]`**: started from the board while the user may be away. Never call AskUserQuestion. Work the ids in the order given; do not reorder. Leave an
    unclear item unclaimed and name it with its question in the last message. Unclear means one of three things: an open question whose answers lead to different
    plans and that neither item nor code settles; you think it should be rejected; it is clearly project-sized. **Here a doubt about size is settled as not
    project-sized**, the reverse of the project route's own rule. A choice with an obvious default is made and written into the plan.
  - **`[backlog-group-finish]`**: the user is there. Look at every id first, ask everything in one round before the first claim, then groom. An item nobody
    answered for stays unclaimed. An item that is clear already is groomed without a question. A project-sized item is named as needing a groom of its own.
  - **Neither marker**: today's rule, unchanged.
  - An id that is already groomed or that somebody else holds is skipped and named, in all three cases.
  - `plan-check <id>` runs before **any** item is released, in a group or alone: the new task's id after a promote, the item's own after a plan, never for a
    reject. Exit 4 → fill the gaps and run it again. A gap that cannot be filled is named in the last message and the item is still released. Any other non-zero
    exit is a failed check, not a thin plan: say so and release.
  - Body files go in one directory per session, made once with `mktemp -d`; the literal path it printed is used in later commands, because a shell variable does
    not survive between calls. The runner-fix example at 150–151 changes too.
- [ ] **Step 4: Run the suite, plus** `pnpm exec jest test/guards/skills-plugin-root.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(skills): groom a group from the board without asking`.

### Task 3: Start a group

**Files:**
- Create: `server/src/agents/groom-prompt.util.ts`, `server/src/agents/groom-groups.store.ts`, `server/src/agents/groom-groups.service.ts`,
  `server/src/agents/groom-groups.controller.ts`
- Modify: `server/src/agents/agents.service.ts` (`dispatch` 557–845, `plan`, `reserveItem`, the `oneShot` comment 305–310), `server/src/agents/agents.module.ts`,
  `shared/types.ts` (beside `AgentDispatchRequest`, 2084; `GroomItemState = 'done' | 'in-progress' | 'queued' | 'left'` too), `shared/agent.ts`,
  `.claude/rules/jira.md` (243: a groom group is the second launch that sets `oneShot`)
- Test: create `test/agents/agents-dispatch-groom.test.ts`, `test/agents/groom-prompt.test.ts`, `test/guards/path-tokens-twin.test.ts`; modify
  `test/agents/spawn-outcome.test.ts`, `test/agents/agents-origin-guard.test.ts`, `test/server/outage.test.ts`, `test/guards/wire-types.test.ts`

**Interfaces:**
- Produces, in `shared/types.ts`:
  - `GroomDispatchRequest { project: string; ids: string[]; permissionMode: PermissionMode; remoteControl: boolean; machine?: string; model?: string; effort?: string }`
  - `GroomRefusal { id: string; reason: string }`. A 409 body is `{ error: string; refused?: GroomRefusal[] }`.
- Produces, on the server:
  - `groupPrompt(ids: string[], kind: 'group' | 'finish'): string`, `groupSessionName(ids: string[]): string`,
    `orderByPaths(items: { id: string; body: string }[]): string[]`, `pathTokens(text: string): string[]`
  - `GroomGroupsStore`: `add(group)`, `get(id)`, `all()`, `remove(id)`, `liveOn(project)`. An entry is `StoredGroom`:
    id, project, kind, phase (`running`, `unsure` or `ended`), session id, machine, start time, the picked model, effort, permission mode and remote control, the time
    of the last change, and per item its id, title and last known state, which is `queued` when the group is added. The queued check of this task reads those stored
    states; Task 4's read is what updates them
  - in `shared/agent.ts`: `groomQueuedReason(groups: { project: string; items: { id: string; state: GroomItemState }[] }[], item): string | null`, the one home of
    the queued sentence, read by the launch checks here and by the board in Task 6
  - `AgentsService.launchGroom(project, items, opts): Promise<{ sessionId: string; machine: Machine }>`, which owns checks, reservation and spawn
  - `GroomGroupsService.dispatch(body: unknown): Promise<AgentDispatchResult>`, route `POST /api/agents/dispatch-groom`

- [ ] **Step 1: Write the failing pure tests** (`groom-prompt.test.ts`, twin guard):
  - the group prompt names `backlog-manager:backlog-groom` in the words `composePrompt` uses, holds `[backlog-group]`, lists `#1041 #1040 #1039` in that order,
    ends with `COMMIT_RULE`, holds no title, and passes the existing no-slash-command assertion; the finish prompt differs in marker and asks for one round of
    questions before the first claim;
  - names: `['#1041','#1040','#1039']` → `groom 3 items 1041 1040 1039`; one id → `groom 1 item 1041`; 40 four-digit ids → at most 60 characters, no cut id,
    and it still says `groom 40 items`; files ids `bug-1`, `idea-2` stay as they are; every result matches `NAME_RE`;
  - order: no shared paths → input order; A and C cite `src/a.ts`, B does not → `A, C, B`; a chain (A–C share one path, C–D another) → `A, C, D, B`; an empty body
    keeps its place; the same input gives the same output;
  - `pathTokens`: server and skill copy agree on every token shape in `drift-lib.test.mjs`, line suffixes included.
- [ ] **Step 2: Run them, see them fail, implement, see them pass.** Commands: `pnpm exec jest test/agents/groom-prompt.test.ts test/guards/path-tokens-twin.test.ts`.
- [ ] **Step 3: Extract the per-item checks** of `dispatch` into one private method that returns the reason or `null`, with no change to order, wording or status
  codes. Then `pnpm exec jest test/agents/agents-dispatch.test.ts test/agents/agents-dispatch-remote.test.ts test/agents/agents-dispatch-desktop.test.ts test/agents/spawn-outcome.test.ts`.
  Expected: PASS with no test edited. Commit alone as `refactor(agents): share the per-item launch checks`.
- [ ] **Step 4: Write the failing route tests** (`agents-dispatch-groom.test.ts`), with the fake dashboard the neighbouring suites use:
  - two eligible items → 201 `{ sessionId }`, one spawn whose prompt lists both, `oneShot: true`, and the picked model, effort, mode and remote control;
  - A and C cite `src/a.ts` and B does not, sent as A B C → the prompt lists A, C, B; a body that cannot be read keeps its place and refuses nothing;
  - the body's own `action`, `prompt` or `finish` key, if sent, is ignored: the spawn is the same;
  - 400 for: no `project`, `ids` missing, empty, not strings, a repeated id, an id of another project, an unregistered project, a remote machine on a files project;
  - 700 seeded items, whose prompt passes 4,000 characters → 400 `prompt too long`, and a later single launch of the first id is not refused as starting;
  - one groomed bug and one item under a live claim among four → 409, `refused` holds exactly those two ids with their reasons, no spawn, none reserved;
  - a live run holding one item, a starting run, sync off, an item on hold, an item starting on another machine → 409 each, in the single launch's own words;
  - agents off → 409; dashboard down → 502; the machine list or sync setting unreadable → 503 and no spawn;
  - `{A, B}` and `{B, C}` requested in the same tick → one 201, one 409, one spawn, and a single launch of the loser's other item is accepted at once;
  - a refused spawn → the dashboard's status, no group, and every item can be launched again at once;
  - after a 201, a single launch of a queued item → 409 `#1040 is queued in a groom of 2 items`, and `plan` answers the same sentence in `blocked`;
  - files project: a second group while the first is live → 409; tracker project: a second group on other items → 201;
  - two projects: while `#1040` is queued in the first, the same id in a second repo can be launched; a live group in one files project does not refuse another's;
  - after a 201, `DispatchRecordsService.get(sessionId)` holds one record with the group's machine (the store keys by session, so it is one, with the first item's
    path), and the second item, once claimed by that session, is served as dispatched by the board.
- [ ] **Step 5: Run it.** Expected: FAIL, 404.
- [ ] **Step 6: Implement.** Order inside `launchGroom`: shape → machine → items found and of this project → remote choices → status → every item's checks, all
  collected → bodies read with `ItemsService.body(item.path)` and ids ordered with `orderByPaths` → compose and measure → reserve all with no `await` between the first and the last → spawn. The group is added to the store in the same tick the
  spawn answers, before the reservations go. A `groomQueuedReason` check joins the shared per-item checks, after the claim check.
- [ ] **Step 7: Join the guards.** `spawn-outcome` gets a seventh entry in `LAUNCHES` (after an unknown outcome the items stay refused, and 15 minutes later they
  are free); the origin guard gets the route in `GUARDED` with a body its controller accepts; the outage suite gets a 503 with no GitHub call; `wire-types` gets the
  two server files in `SIDES`.
- [ ] **Step 8: Run** `pnpm exec jest test/agents test/server/outage.test.ts test/guards/wire-types.test.ts test/guards/server-layering.test.ts test/tracker/tracker-abort.test.ts`
  and `pnpm run typecheck`. Expected: PASS. **Commit** as `feat(agents): start one groom session for many items`.

### Task 4: Follow, stop, dismiss and finish a group

**Files:**
- Modify: `server/src/agents/groom-groups.service.ts` (Stop calls `ItemsAbortService.abort`, whose own file does not change),
  `server/src/agents/groom-groups.controller.ts`, `server/src/agents/groom-groups.store.ts`, `shared/types.ts`
- Test: create `test/agents/groom-groups.test.ts`; modify the origin guard and wire-types suites again, and the outage suite. With Mongo
  down: finish → 503 and no spawn; stop on a GitHub-backed group → 503, as `/api/items/abort` answers; stop on a files project's group at Home → 200; dismiss → 200

**Interfaces:**
- Produces, in `shared/types.ts`:
  - `GroomGroup { id: string; project: string; kind: 'group' | 'finish'; phase: 'running' | 'unsure' | 'ended'; note: 'may-have-started' | 'no-sign' | null; sessionId: string | null; machine: string; startedAt: number; items: { id: string; title: string; state: GroomItemState }[]; stamped: string[] }`
  - `GroomGroupsPayload { groups: GroomGroup[] }`, `GroomGroupRequest { groupId: string }`,
    `GroomStopResult { stopped: boolean; released: string | null }`, `GroomFinishResult { sessionId: string | null; dropped: GroomRefusal[] }`
- Produces routes: `GET /api/agents/groom-groups` (always 200, newest first), and POST `groom-stop`, `groom-dismiss`, `groom-finish` under `/api/agents`

- [ ] **Step 1: Write the failing read tests:**
  - 4 items: one now groomed, one under this session's live claim, two untouched → states `done, in-progress, queued, queued`, phase `running`;
  - an idea closed by a promote, a task moved out of scope, and an id the project no longer lists → `done`; a project whose items cannot be read keeps the last states;
  - an item another session claimed (the tick, a typed groom) → `in-progress`, and Stop does not release it;
  - the session's row has no `processLive` after `JIRA_LIVE_GRACE_MS` → `ended`, the untouched ones `left`, and a single launch of a left item is allowed;
  - the same row inside the grace → still `running`; a dashboard answering 500 or nothing → still `running`, states still move;
  - the row is a 404 after the grace → `ended`;
  - every item done and the session over → the group is gone from the payload; 9 done and 2 left → it stays;
  - unknown spawn: `unsure`, note `may-have-started`, `sessionId` null; a claim by any session on one item changes that item only; no sign for 15 minutes → `ended`
    with note `no-sign`; a claim taken at minute 14 and released at minute 15 → ends at minute 30, note `null`; a claim still live at minute
    40 → still `unsure`;
  - a new group that takes one of two left items → the older group lists only the other; when it takes both, the older one is gone;
  - an ended group on a files project lists in `stamped` the ids that still carry `started:`.
- [ ] **Step 2: Write the failing verb tests:**
  - stop with a held claim → the dashboard's stop is called once for that session, on the group's machine (a remote one, not Home), the claim is released with
    reason `aborted` and `authority: 'board'`, the group is `ended`, and the rest are `left`; stop between two items → `released: null`, still 200;
  - an item claimed between the read and the stop → it is released too;
  - sync switched off under a live group → 409 before the dashboard is asked, the session untouched;
  - a stop the dashboard refuses (502) → the claim stays, the group stays `running`, and the error reaches the caller; a session already gone → 200, `stopped: false`,
    and a claim it left is released;
  - the item's claim belongs to another session → it is not released;
  - files project → no file changes on disk, `released: null`;
  - stop on an `unsure` group → 409; an unknown group id → 404 for every verb;
  - dismiss an `ended` or `unsure` group → 200 and its items are free; dismiss a `running` one → 409;
  - finish on 2 left items → one spawn with `[backlog-group-finish]`, remote control true though the group had it off, no `oneShot`, and the group's machine, model,
    effort and permission mode; one of them claimed meanwhile → it is in `dropped` with its reason and the other starts; none remains → 200, `sessionId: null`, no spawn;
  - finish on a group that has not ended → 409; two finishes at once → one spawn; finish with sync off → 409; finish on a files project while another group there is
    live → 409. The group under test has a remote machine and a non-default model, effort and permission mode, so a finish that fell back to defaults fails.
- [ ] **Step 3: Run** `pnpm exec jest test/agents/groom-groups.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** Done is `deriveAction(item) !== 'groom'` or not listed. Stop asks the sync gate first, then: if the items show a claim of this session,
  `abort` that item; else `stopDashboardSession`, then read the claim of the next queued item once, and `abort` it if this session took it meanwhile. The read asks the dashboard at most once per running group, and never holds
  the answer for longer than that call's own timeout.
- [ ] **Step 5: Run it, the guard suites of Task 3 step 8, and `pnpm run typecheck`.** Expected: PASS.
- [ ] **Step 6: Commit** as `feat(agents): follow, stop and finish a groom group`.

### Task 5: The Groom side of the sheet

**Files:**
- Create: `client/src/lib/groom-draft.ts`, `client/src/hooks/useGroomDraft.ts`, `client/src/lib/groom-groups-api.ts`,
  `client/src/components/board/orchestrate/GroomItemsStep.tsx`, `GroomModesStep.tsx`
- Modify: `client/src/components/board/OrchestrateSheet.tsx`, `client/src/components/board/BoardView.tsx` (485–500, 605, the toolbar chip, the sheet's render),
  `client/src/styles.css`
- Test: create `test/board/groom-draft.test.ts`, `test/board/groom-sheet.test.tsx`; modify `test/orchestrator/orchestrator-start-ui.test.tsx` (the case at 272),
  `test/guards/wire-types.test.ts` (the api file in `SIDES`, `req` in `TYPED_VARIABLES`), and any guard `grep -rl OrchestrateSheet test/guards` names
- Mock: `docs/superpowers/specs/2026-12-29-multi-groom-mockups/groom-sheet-items.jpg`

**Interfaces:**
- Consumes: `GroomDispatchRequest`, `POST /api/agents/dispatch-groom`, `useRunOn(project, homeCeiling)`, `deriveAction`, the block functions `BoardView` already uses.
- Produces: `groomRows(items, blockFor) → GroomRow[]` with `{ item, block: string | null }`; `sectionTicks(rows, selected)`; `startGroom(req): Promise<string>`;
  `OrchestrateSheet` gains `executeBlock: string | null`, `groomBlockFor: (item) => string | null` and `starting: boolean`.

- [ ] **Step 1: Write the failing draft tests:**
  - rows: every open item whose derived action is `groom`, in board order; a groomed one is absent; a blocked one is present with its reason;
  - opening selection: eligible bugs, refactors and tasks, never ideas, never blocked rows;
  - a section box is ticked only when all its eligible rows are selected; ticking selects them all, unticking clears them; a section with none is disabled and
    unticked; blocked rows never count in `N of M`;
  - an item that becomes blocked or groomed while the sheet is open leaves the selection; one filed meanwhile appears unselected, also when its section box was ticked.
- [ ] **Step 2: Write the failing sheet tests:**
  - the switch reads `Execute` and `Groom`; the sheet opens on Execute when no run is live, and all existing Execute cases stay green;
  - on Groom the steps read `1 · items` and `2 · modes`; `next` is disabled with nothing selected; the count reads `11 of 28 selected · 1 session`;
  - the warning is absent at 8 selected and present at 9, with the exact text of Global Constraints;
  - modes shows machine (tracker project only), model, effort, permission mode and remote control, and no finish, desktop or prompt field;
  - Start sends exactly the selected ids in the order shown, once for a double click; success closes the sheet and refreshes;
  - a 409 with `refused` lists each id and reason and keeps the sheet open; a 502 shows the server's sentence;
  - live run → the toolbar chip is drawn, the sheet opens on Groom, and Execute is disabled with the reason; starting run → the sheet says why instead of a list;
  - switching sides keeps each side's own selection; Escape closes;
  - with 28 rows and a 120-character title, the footer and the count are outside the scrolling list, and a stylesheet case as in `queued-strip-style.test.ts` pins that
    a row's title wraps and never widens the row.
- [ ] **Step 3: Run both files.** Expected: FAIL.
- [ ] **Step 4: Implement to the mock:** the `Segmented` track at the left of the steps row with the steps at its right, the intro note, section boxes with counts,
  the amber note, then `run-drawer-item` rows with the mustard `groom` word. `showOrchestrate` stops reading `orchestrateBusy`; Execute reads it instead.
- [ ] **Step 5: Run** `pnpm exec jest test/board test/orchestrator/orchestrator-start-ui.test.tsx test/orchestrator/orchestrate-steps.test.tsx test/guards` and
  `pnpm run typecheck`. Expected: PASS. **Commit** as `feat(board): pick sections or items to groom together`.

### Task 6: Group lines and the queued mark

**Files:**
- Create: `client/src/hooks/useGroomGroups.ts`, `client/src/lib/groom-groups.ts`, `client/src/components/board/GroomGroupLines.tsx`
- Modify: `client/src/lib/groom-groups-api.ts`, `BoardView.tsx`, `ItemCard.tsx` (258–260), `ItemModal.tsx`, `ClaimRelease.tsx`,
  `client/src/lib/item-surface.ts` (`itemRunBlock`, 68), `client/src/styles.css`
- Test: create `test/board/groom-group-lines.test.tsx`; modify `test/board/item-surface.test.ts`, `test/board/queued-strip-style.test.ts`,
  `test/board/poll-coalescing.test.tsx`, `test/tracker/tracker-board.test.tsx`
- Mock: `docs/superpowers/specs/2026-12-29-multi-groom-mockups/board-group-lines.jpg`

**Interfaces:**
- Consumes: `GroomGroup`, the four routes of Task 4, `groomQueuedReason` (`shared/agent.ts`, Task 3).
- Produces: `useGroomGroups() → { groups, stop, dismiss, finish, refresh }`, one instance, in `BoardView`, polling every 60 s and every 5 s while a group is not
  `ended`; `groupLine(group): string`.

- [ ] **Step 1: Write the failing tests:**
  - line texts, exact: running → `Grooming 11 · 4 done · 1 in progress · 6 queued`, with a part that is 0 left out; ended → `Groomed 11 · 9 done · 2 left, they need
    your answer`; `unsure` → the running counts plus ` · may have started`; no sign → `Groom of 11 · no sign of a session`;
  - buttons: running → open session, stop; ended with left items → open session, dismiss, Answer and finish; `unsure` → dismiss only; no session id → no link;
  - more than 8 left → the over-8 text beside Answer and finish; 8 left → none;
  - stop asks first; on a files project the question says that a stamped item keeps its stamp, and the ended line names `backlog.mjs stop <id> --abandon`;
  - a finish answered with `dropped` shows each id and reason; with `sessionId: null` it says that nothing started and why;
  - only the picked project's groups are drawn, and all of them when the board is unfiltered;
  - a queued item's card has the band `queued for groom` and a disabled groom button titled with the server's sentence; an in-progress item shows only today's
    groom band; an item in both the orchestrator's queue and a group shows one band, the orchestrator's;
  - the modal's groom chip is disabled with the same reason; Stop & release on an item of a running group says `This ends the session for 6 more items.`;
  - a successful Start, stop, dismiss or finish refreshes the groups at once, without waiting for the poll;
  - a failed read keeps the last groups; the hook is mounted once.
- [ ] **Step 2: Run them.** Expected: FAIL. **Step 3: Implement to the mock.**
- [ ] **Step 4: Run** `pnpm exec jest test/board test/tracker/tracker-board.test.tsx test/guards` and `pnpm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat(board): show groom groups and queued items`.

### Task 7: Docs, rules and the look of it

**Files:**
- Modify: `docs/subsystems/api.md` (routes beside 438–453; "the six that spawn" at 547), `docs/subsystems/board.md` (171, 674, 718),
  `docs/subsystems/invariants.md` (2281, 2464–2470: the toolbar control now stays for Groom), `.claude/rules/board.md` (line 8 and the poller list 246–251),
  `.claude/rules/dispatch-watchdog.md` (46–51 and "all six" near 138),
  `.claude/rules/items.md`, `CLAUDE.md` (94) and `invariants.md` (4971): the ninth write route's service has a second caller, the groom Stop

- [ ] **Step 1: Update the texts.** The rule that changes: the toolbar Orchestrate control no longer hides on a live or starting run; it opens on Groom with Execute
  disabled, and starting a second run is refused as before. Add one linked section to `invariants.md`, "A groom group is a plan in memory, never a claim", whose one
  rule-file home is `dispatch-watchdog.md`.
- [ ] **Step 2: Run** `pnpm exec jest test/guards` and `grep -rnE "[Aa]ll six|six that spawn" docs/subsystems .claude/rules`. Expected: PASS, and no hit that counts
  launches (`board.md:452` and `invariants.md:2728` count other things).
- [ ] **Step 3: Commit** as `docs: describe groom groups`.
- [ ] **Step 4: Invoke `/ui-verify`** with both mockups, on the sheet (items and modes, live run, starting run, 28 rows, a 120-character title, 390 pixels wide) and
  the board (running, ended, unsure and no-sign lines, two groups at once, queued cards). The views are empty in live data, so use fixture data. Fix what it finds on
  the branch, then re-run the suites of the files touched and commit the fixes as `fix(board): match the groom mockups`.

## Not in this plan

Section readers take a heading inside a code fence for a real one. That is its own open bug, backlog-manager 1045; `plan-check` uses the shared readers and gets the
fix with them.

The spec's own check on real items (five or more items, one unclear idea) needs the merged skill, `pnpm run plugin:sync` and a rebuilt board. It is the user's to
start after the merge.
