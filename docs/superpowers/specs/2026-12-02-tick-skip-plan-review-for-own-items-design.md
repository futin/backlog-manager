# Tick: skip plan-review for items we filed — design

Status: draft, 2026-12-02. Size: a small change (short design).

## Intent

Every plan a tick grooms lands with the `plan-review` mark, and the user approves nearly all of them by hand, because nearly all of them are items we filed
ourselves (every issue on this repo's tracker is authored by the owner's login). The approve is friction with no signal. The user trusts the groom and the
process for our own items; the manual approve should stay only where it guards something — an item filed from outside the repo.

## Goals

- A tick groom of an item filed by us writes **no** `plan-review` mark, so the next idle tick may execute it to a PR. The person's review moves from the plan
  to the PR (the `## Assumptions (unattended)` section still lands in the plan, and so in the PR's diff of the item).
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
login whose permission has not been read is untrusted.

**Files projects** (builder's call, stated to the user, not objected to): always skip the mark. An item file reaches the repo only through someone with write
access, so every files item is "ours" by the same rule.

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
   - files project: `false`.
   The verdict JSON carries `planReview: true|false`, and the lock records it, so `record` and the SKILL.md read-back judge against what was asked.
3. **The groom's args — fail closed.** The groom marks by default, as today. Only when `planReview` is `false` does `decide` add a skip token before the
   marker (spelling is the builder's; e.g. `bug-7, plan the fix --own-item [backlog-tick]`). A tool older than the skill sends no token, so the skill still
   marks; a skill older than the tool ignores the token and marks — every skew writes the mark.
4. **`backlog-groom` under `[backlog-tick]`** (`references/backlog-tick.md`): write the `plan-review` mark in the same write as the plan, exactly as today,
   UNLESS the skip token is present — then write the plan with no mark (no `--plan-review` flag on the tracker call, no `plan-review: true` line in a files
   item or a promoted files task). Everything else in the unattended groom — `## Verify`, `## Assumptions (unattended)`, the stops — is unchanged.
5. **`backlog-tick` SKILL.md step 3 — the `ok` check.** A groom is `ok` when the item is groomed AND, if the verdict said `planReview: true`, carries the mark.
   A verdict with `planReview: false` that comes back marked anyway is still `ok` (the conservative error, a person approves it).
6. **The plan-review cap.** `maxPlans` keeps counting items carrying the mark, which now means outsider plans only. Trusted grooms are throttled by the
   execute side alone (`maxPrs`) and by the one-unit-per-tick rule. No change to the cap's code; the Settings copy in `TickGroup.tsx` that describes the cap
   says it now counts only plans of items filed from outside.
7. **Docs.** `docs/subsystems/skills.md` ("Unattended means a gate") and `docs/subsystems/invariants.md` (§ "A tick does one unit, only when idle, and never
   executes a plan that awaits review") say the gate now applies to outsider-filed items only, and why: authorship is the only fact that distinguishes a plan
   nobody trusted wrote the request for. The CLAUDE.md invariant line stays true as written (a tick still never executes a plan that carries `plan-review`).

## Test cases the plan must carry

- `mapIssue`: OWNER author → `filedByUs: true`; MEMBER with confirmed write → `true`; MEMBER with no permission read yet → absent; NONE/CONTRIBUTOR →
  absent; holds for a refactor and an idea, not only bugs/tasks; a pinned outsider bug is neither `filedByUs` nor `unvetted`.
- `tick.mjs decide` (tracker): our ungroomed bug → `planReview: false` and the skip token in args; outsider's ungroomed bug → `planReview: true`, no token;
  our refactor → `false`; outsider's refactor → `true`; an item with `filedByUs` absent (older server) → `true`.
- `tick.mjs decide` (files): any groom → `planReview: false`, token present.
- `record`: a groom recorded `ok` stores the decided `planReview` alongside; a lock without the field (older tick) is read as `planReview: true`.
- Existing plan-review execute gates (`trackerExecuteCandidate`, orchestrator, board Run, server ladder, execute's refusal) unchanged — their suites stay green.

## Left to the builder

The skip token's spelling; whether `planReview` lives in the lock or is re-derived at `record`; the exact doc wording; whether the twin guards in
`test/guards/` need a new entry for anything the tool copies.
