# Tick: skip plan-review for items we filed — design

Status: shipped in #673 (`4c00e25b`, merged 2026-12-02); written 2026-12-02. Size: a small change (short design).

## Intent

Every plan a tick grooms lands with the `plan-review` mark, and the user approves nearly all of them by hand, because nearly all of them are items we filed
ourselves (every issue on this repo's tracker is authored by the owner's login). The approve is friction with no signal. The user trusts the groom and the
process for our own items; the manual approve should stay only where it guards something — an item filed from outside the repo.

## Goals

- On a TRACKER project, a tick groom of an item filed by us writes **no** `plan-review` mark, so the next idle tick may execute it to a PR. The person's review moves from the plan
  to the PR (the `## Assumptions (unattended)` section still lands in the plan, which lives in the issue body — a tracker project has no item files — so it
  is read on the issue the PR closes; the PR body is unchanged).
- A tick groom of an item filed by anyone else keeps today's behaviour exactly: the plan lands with the mark, and every execute gate refuses it until a person
  approves.

## Non-goals

- No Settings toggle. Adding one later is a small change if the user wants the old behaviour back.
- Hand-run grooms (`/backlog-groom` with no `[backlog-tick]` marker) are untouched — they never wrote the mark.
- The `unvetted` gate (#341) is untouched: it still blocks a groomed outsider bug or task until a trusted groom pins its body.

## Anti-goals (a failure even if it "works")

- An outsider's plan reaching execute without a person reading it. Today `plan-review` is the ONLY gate on that path: a tick will groom an outsider's
  ungroomed bug, and that groom's own `body` write pins the body, which clears `unvetted`. So the skip must key on the item's AUTHOR, never on who wrote the
  plan.
- Trust becoming a model's judgement. The decision is made by `tick.mjs`, deterministically, and the groom session only obeys it.
- Failing open. Anything unknown — a writer permission not read yet, a missing field, a tool and a skill at different versions — writes the mark.

## Who counts as "us" (decided by the user)

Anyone `trustedAssociation` trusts: `OWNER`, or a `MEMBER`/`COLLABORATOR` whose write permission the poller has confirmed (#595). It is the same "inside the
repo" rule claims, pins and `bm:attention` already use, so the phrase cannot mean one thing for a comment and another for an issue. It already fails closed: a
login whose permission has not been read is untrusted. `filedByUs` calls `trustedAssociation` unchanged, so an issue with NO `author_association` counts as
ours, as it does for every other caller (`server/src/tracker/claim.ts`, "absent or `OWNER`"): GitHub states an association on every issue it returns, so only a
hand-built fixture lacks one. That is a different absence from the `filedByUs` FIELD being absent on an item, which reads as not ours (design 1).

**Files projects keep today's behaviour — the mark is always written** (autopilot call, review 1-2; it reverses the "always skip" proposal made in the
conversation). A tick never commits a groom (`skills/backlog-groom/references/backlog-tick.md`, "A tick never commits a groom") and the files execute candidate
is read at `<base>` (`filesExecuteCandidate`, `tick.mjs`), so a files plan cannot reach execute until a person commits it anyway. Skipping the mark there would
save deleting one line and cost the board's `Review plan` chip — the only sign an uncommitted unattended plan is waiting — and would make the commit a silent
approval.

## Approaches

| | Approach | Trade-off |
| - | -------- | --------- |
| **A (picked)** | The server adds a `filedByUs` flag to every tracker item, every section; `tick.mjs decide` reads it on the item it picked and tells the groom whether to mark | Deterministic, unit-testable in `tick.test.mjs`; touches server, tool, two skill docs |
| B | The groom skill reads the author from `show --json` and decides | Smallest tool change, but trust becomes a prompt-level judgement — the #341 failure mode |
| C | The groom always marks; the tick removes the mark for trusted authors afterwards | Keeps the "mark in the same write" rule literally, but two writes, and on a files project the tick would edit an item file — it writes none today |

The user picked A.

## Design (A)

1. **Server — `filedByUs` on every tracker item.** `mapIssue` sets `filedByUs: true` on any item, in any section (bugs, tasks, ideas, refactors,
   out-of-scope), whose issue author `trustedAssociation` trusts; absent otherwise. The flag is POSITIVE on purpose: an absent field — an older server, a
   test fixture, a missed mapping — reads as "not ours" and writes the mark, where an `outsider: true` flag would have failed open. It is distinct from
   `unvetted`: `unvetted` is "an outsider's bug/task whose body no trusted groom has pinned" and is cleared by a pin; `filedByUs` is the bare authorship fact
   and no pin changes it. `shared/types.ts` documents it beside `unvetted`. `backlog.mjs show --json` / list output carry it through as they carry `unvetted`.
2. **`tick.mjs decide` — the decision.** For a groom verdict the tool decides `planReview`:
   - tracker project: `false` only when the picked item carries `filedByUs: true` — for a refactor that is the REFACTOR's flag, read before the promote,
     because the promoted task is a new issue we author; `true` otherwise, absent field included.
   - files project: `true`, always (see "Files projects keep today's behaviour").
   The verdict JSON carries `planReview: true|false` on a groom verdict only. It is NOT stored in the lock: its one reader is the tick session's own step-3
   read-back (design 5), which has the verdict line it printed in step 1; `record` judges nothing and stays unchanged.
3. **The groom's args — fail closed.** The groom marks by default, as today. Only when `planReview` is `false` does `decide` add a skip token before the
   marker (spelling is the builder's; e.g. `bug-7, plan the fix --own-item [backlog-tick]`). A tool older than the skill sends no token, so the skill still
   marks; a skill older than the tool ignores the token and marks — every skew writes the mark.
4. **`backlog-groom` under `[backlog-tick]`** (`references/backlog-tick.md`): write the `plan-review` mark in the same write as the plan, exactly as today,
   UNLESS the skip token is present — then write the plan with no mark (no `--plan-review` flag on the tracker `body` or `new tasks … --from` call). The
   token only ever arrives on a tracker project; on a files project the skill writes the mark even if a token is somehow present. Everything else in the unattended groom — `## Verify`, `## Assumptions (unattended)`, the stops — is unchanged.
5. **`backlog-tick` SKILL.md step 3 — the `ok` check.** A groom is `ok` when the item is groomed AND, if the verdict said `planReview: true`, carries the mark.
   A verdict with `planReview: false` that comes back marked anyway is still `ok` (the conservative error, a person approves it).
6. **The caps, and the new throttle on our own grooms.** Today a groom runs whenever execute picked nothing — including when execute is CAPPED
   (`openPrs >= maxPrs`, or `cannot count open PRs`) — and its only gate is the count of marked items (`caps.planReview >= caps.maxPlans`). An unmarked
   groom never counts there, so without a new rule our grooms would run one per capped tick with no bound, piling up plans nobody reads while the PR pile is
   full. The rule (autopilot call, review 1-1): **a groom that would get `planReview: false` runs only when execute was not capped** — `decide` reached the
   groom step because no execute candidate existed, so the plan it writes is what the next tick executes. When execute IS capped, `trackerGroomCandidate`
   offers only items that would be marked (outsider items), still under `maxPlans`. What this guarantees: no own-item groom while the PR pile is full. It
   does not bound unexecuted own plans to one — a plan the execute step skips (a failed execute record, an `execute/<id>` branch, an unreadable body) lets
   the next uncapped tick groom another — and the spec claims no such bound. **The `maxPlans` gate stays and blocks EVERY groom** (autopilot call, review 2-2):
   a full pile of marked plans, or `--max-plans 0` ("never groom"), stops our grooms too, exactly as today. The `maxPlans` count is unchanged in code; it now counts outsider tracker plans and every files plan. When the throttle leaves nothing to groom, the `idle`
   reason's groom half says so, e.g. `own-item grooms wait while execute is capped` (spelling the builder's).
   **Settings copy** (`client/src/components/settings/TickGroup.tsx`, row `Plans awaiting review`, name unchanged), hint becomes exactly:
   `A tick stops grooming once this many plans wait for review. A plan for an issue filed by a repo writer skips review and is not counted. A job’s
   <code>--max-plans</code> overrides it.`
7. **Docs.** `docs/subsystems/skills.md` ("Unattended means a gate") and `docs/subsystems/invariants.md` (§ "A tick does one unit, only when idle, and never
   executes a plan that awaits review") say the gate now applies to outsider-filed items only, and why: authorship is the only fact that distinguishes a plan
   nobody trusted wrote the request for. The CLAUDE.md invariant line stays byte-equal and still true (a tick still never executes a plan that carries
   `plan-review`). The rule files are the one home of the mechanism and change with it: `.claude/rules/skills.md` (the tick bullet's "written in the SAME
   write as the plan" sentence and the `plan-review: true` frontmatter sentence: the mark is written for an outsider-filed tracker item and on every files
   project, and our own tracker grooms carry none, under the throttle of design 6) and `.claude/rules/tracker.md` (the outsider bullet, where `mapIssue`'s
   derived fields live: add `filedByUs`).
8. **Skill copy that becomes false** — each line is rewritten to say the mark depends on who filed the item, keeping the description to the shape rule
   (`>-` block scalar, routing only, no `Trigger:` trailer — `.claude/rules/skills.md`; `backlog-tick` is typed-only, so the byte ratchet does not count it):
   - `skills/backlog-tick/SKILL.md` description (lines 4–5, "groom one into a plan marked plan-review"); step 1's verdict-field list (~line 40: add
     `planReview` on a groom); step 3's `ok` rule (~lines 74–76, per design 5); step 4's final message (~line 108, "its plan awaits review" — only when the
     verdict said `planReview: true`, else "its plan is ready to execute").
   - `skills/backlog-groom/SKILL.md` line 27 ("The plan carries the `plan-review` mark, written in the same write as the plan and never after it"), which the
     groom session reads before the reference file: it carries the mark unless the skip token is present.
   - `skills/backlog-groom/references/backlog-tick.md`: the opening's "the prompt is exactly …" (lines 4–5, now with the optional skip token); "Never ask"'s
     "the person approving the plan" bullets (lines 24–27: the person reads them in the plan — on the issue — whether or not a mark was written); the plan-review mark
     section (per design 4).

## Test cases the plan must carry

- `mapIssue`: OWNER author → `filedByUs: true`; MEMBER with confirmed write → `true`; MEMBER with no permission read yet → absent; NONE/CONTRIBUTOR →
  absent; holds for a refactor and an idea, not only bugs/tasks; a pinned outsider bug is neither `filedByUs` nor `unvetted`.
- `tick.mjs decide` (tracker): our ungroomed bug → `planReview: false` and the skip token in args; outsider's ungroomed bug → `planReview: true`, no token;
  our refactor → `false`; outsider's refactor → `true`; an item with `filedByUs` absent (older server) → `true`.
- `tick.mjs decide` (files): any groom → `planReview: true`, no token (unchanged behaviour).
- `tick.mjs decide` throttle: execute capped (`openPrs >= maxPrs`) with only our ungroomed bug → `idle`, no groom; execute capped with our bug AND an
  outsider's bug → `groom` of the outsider's, `planReview: true`; execute not capped, no ready item, our bug → `groom`, `planReview: false`; `cannot count
  open PRs` counts as capped.
- `tick.mjs decide` pile full: execute not capped, no ready item, `caps.planReview >= caps.maxPlans`, our ungroomed bug → `idle`, no groom; `--max-plans 0`
  with our bug → `idle`.
- `mapIssue`: an issue with no `author_association` → `filedByUs: true` (the shared "absent is trusted" rule).
- Existing plan-review execute gates (`trackerExecuteCandidate`, orchestrator, board Run, server ladder, execute's refusal) unchanged — their suites stay green.

## Left to the builder

The skip token's spelling; the exact doc wording (the copy listed in design 8 is the minimum set, not new text); whether the twin guards in
`test/guards/` need a new entry for anything the tool copies.
