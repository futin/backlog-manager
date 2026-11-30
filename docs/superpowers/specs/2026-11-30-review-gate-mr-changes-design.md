# Review gate: an MR's own changes, and the branch a session is really on — design

Status: draft, 2026-11-30. Full design (project). Amends the CodeRabbit review spec's live-session gate (`2026-11-13-coderabbit-review-design.md` §5.2) and
the strict key check the Jira review skills spec kept for reviews (`2026-11-20-jira-review-skills-design.md` §6).

## Intent

On TIMIFY-28671 the Delivery tab's `Request review` was disabled with `jira TIMIFY-28671 is live on this ticket — Request review waits until it ends or you
stop it.` The session it named had been started as a Jira Run on that ticket, then reused in the desktop app for an unrelated hotfix: its dashboard row was on
`hotfix/timify-29311-deploy-hf-29305` in the main checkout, nowhere near the MR's branch. Two rules held the button anyway:

- the **ticket check** — any live `run` link on the key blocks a review, wherever that session is;
- the **stored branch** — a link's `branch` is the workspace it was STARTED on, and the branch check trusts it for as long as the link lives.

The person wants a review to start as soon as the MR has code and no review is running, in parallel with whatever session is working the ticket. And they want
to see, on the board, that the MR has code at all — as GitLab's own MR page shows it.

The constraint that shapes this: `Request review` is not read-only. It spawns an `mr-review-loop` session that posts the CodeRabbit trigger, waits, then fixes,
verifies, pushes and resolves threads on the MR's source branch (`reviewText`, `server/src/jira/prompt.util.ts`). Two sessions pushing one MR branch is the
failure the gate exists to prevent (CodeRabbit spec §5.2), and git refuses one branch in two worktrees. So "in parallel" means: never blocked by a session that
is not on the branch, and, when one is, a review that touches no code.

## Goals

1. **Changes on the MR are visible.** The Delivery pane's head reads `· 37 files changed` (GitLab's `changes_count`, the number on its MR page's Changes tab).
2. **An MR with no changes cannot be reviewed.** `Request review` and the review skills are disabled on it, with the reason on screen, and dispatch refuses it.
3. **The gate asks where a session IS, not where it started or which ticket it belongs to.** A review is blocked only by a session on the MR's source branch
   now. In the TIMIFY-28671 case the full `Request review` becomes available.
4. **A session on the branch no longer blocks `Request review` — it makes it trigger-only.** The review session posts the CodeRabbit trigger comment and stops:
   no checkout, no file edit, no fix, no push, no branch hold. `Fix review` (and every review skill) stays blocked while the branch is occupied, because fixing
   means pushing.
5. **Dispatch enforces exactly what the button draws**, as today: every client rule here has its server 409.

## Non-goals

- A commit count. GitLab's MR detail does not carry one, and `/merge_requests/:iid/commits` would be one more request per open MR per sweep (rejected below).
- Running a FIX alongside a live session on the same branch, in any form (a second worktree, a detached head, a scratch branch).
- A trigger-only form of the review skills. A skill is the person's own reviewer template and may edit and push; it keeps the full block.
- Any change to a Run's own gate (`yieldToQuiet`, the quiet-run spec) or to reply drafts.
- Ending, unlinking or re-pointing a session whose row has moved to another branch. The link stays; only the gate stops trusting its stored branch.
- The server posting the trigger comment itself. `gitlab/` is read-only (`.claude/rules/gitlab.md`); a GitLab write stays a session's.

## Anti-goals

- **Two sessions able to push one MR branch.** Every relaxation here must leave that impossible from the board: the trigger-only session touches no git at all,
  and every other review still waits for a free branch.
- **A review started while the gate could not tell where a session is.** Unknown location blocks, as the ticket check does today.
- **A disabled button with no reason on screen** (the 2026-11-16 rule behind `ReviewWhy`). The "no changes" block and the trigger-only state each say why.
- **A preview that differs from the spawn.** A trigger-only Start spawns the trigger-only prompt the sheet showed, or 409s.

## Constraints

- `gitlab/` never imports `jira/`'s poller, and `agents/` reads the GitLab cache only through `findMr` / `reposFor` (`.claude/rules/gitlab.md`).
- The per-open-MR detail read (`GitlabClient.mergeRequest`, `poller.service.ts` ~line 577) already runs every sweep; a failed detail read keeps that MR's last
  good pipeline — the new field follows the same rule.
- `GitlabMr` merged/closed carry `null` for what was not read (`pipeline`, `review`) — `null` means NOT READ, never "none".
- Dispatch derives the action and 409s a mismatch with what the sheet sent (`reviewOrThrow`'s `moved on — reopen the sheet`). It never accepts one blindly.
- The key reservation and the branch gate run in one synchronous turn (`jira-dispatch.service.ts`, the comment above `live.reserve`). Keep it that way.
- `JIRA_PROMPT_MAX` (4 000 characters) covers the trigger-only prompt with the workspace block and any edit.
- The server never writes git (`.claude/rules/security.md`).

## Approaches

### How the gate treats a session on the MR's branch (the person's pick: narrow + trigger-only)

| Option | Behaviour | Trade-off |
| ------ | --------- | --------- |
| **Narrow + trigger-only** (picked) | Block only on a session on the branch now; when there is one, `Request review` still runs as trigger-only. | Covers the 28671 case fully and still gets a review going when a session IS on the branch, with no second writer. One new review variant to build. |
| Narrow only | Same narrowing; a session on the branch blocks completely, as today. | Smaller, but a session working the MR branch for hours still blocks any review. |
| Trigger-only, no narrowing | Any live session → trigger-only. | Leaves the false block's cause in place; the 28671 case would get a crippled review for no reason. |
| Ignore sessions | Full loop regardless. | Two pushers on one branch, possibly in one worktree. Rejected: it is the failure the gate exists for. |

### How the board learns the MR has code (the person's pick: files changed)

| Option | Cost | Trade-off |
| ------ | ---- | --------- |
| **`changes_count` from the detail read** (picked) | No new request: the sweep already GETs `/merge_requests/:iid` per open MR. | Files, not commits. GitLab may answer `null` while it prepares the diff, and caps at `"1000+"`. |
| Files + commits | One more GET per open MR per sweep (`/commits`, total from the header). | More rate-limit spend on every sweep for a number nothing gates on. |
| Sum of `added N commit(s)` notes | Free (the review read has the discussions). | Misses commits pushed before the MR opened (every `setup-issue-branch` MR starts empty, but a hand-made one does not), and double-counts force-pushes. |

## Design

### 1. `GitlabMr.changes` — the MR's changed-file count

- `shared/types.ts`: `GitlabMr` gains `changes: { files: number; capped: boolean } | null`.
- Filled from the detail read's `changes_count` (add it to `RawMr` as `changes_count?: string | null`). GitLab sends a STRING: `"37"` → `{ files: 37, capped:
  false }`; `"1000+"` → `{ files: 1000, capped: true }`; `"0"` → `{ files: 0, capped: false }`. `null`, absent, or any other shape → `null` (unknown — GitLab
  answers `null` while the diff is still being prepared). One small exported pure parser, pinned by a test, like `countAddedCommits`.
- **Empty is also read from `diff_refs`** (same response; add `diff_refs?: { base_sha?: string; head_sha?: string } | null` to `RawMr`). Not verified against
  a live empty MR at design time (no `glab` on this machine, and the token stays in the server), so the parser does not depend on GitLab sending `"0"` for one:
  when `diff_refs.base_sha` and `diff_refs.head_sha` are both strings and equal, the source branch has no commit past the merge base and `changes` is
  `{ files: 0, capped: false }` whatever `changes_count` says. Otherwise `changes_count` decides as above. *(My call, from the builder check.)* The plan's
  `/ui-verify` task records what GitLab actually sends for an empty MR (a fresh `setup-issue-branch` Draft MR), and the parser's test pins it.
- Open MR, detail read fails or is skipped by a stop → the last good `changes`, exactly as `lastGood` keeps the pipeline. Never read successfully → `null`.
- Merged or closed MR → `null` (not read), as `pipeline` and `review` are.

### 2. Showing it (Delivery pane head, DESIGN.md §8.9.6)

`DeliveryPane`'s head today: `!16111 ↗`, `microservice → feature/…-pkg-4`, `polled 52 s ago` pushed right. A new `.jira-dlv-meta` span right after the target:

```
!16111 ↗  microservice → feature/timify-26279-deploy-globals-dn-pkg-4 · 37 files changed            polled 52 s ago
```

- `1 file changed`, `N files changed`, `1000+ files changed` (capped), `no changes yet` (zero). Nothing drawn for `null`.
- Same 12 px `--ink3` meta tone as its neighbours; `no changes yet` is not amber — it is a fact, the button's reason line carries the consequence.
- Only the pane head; the compact track, the strip pills and the List's Delivery cell are unchanged.
- The track's `MR open` step sub-label (`draft`) is unchanged.

### 3. The location of a session (one rule, client and server)

A live link is **on the MR's branch** when its location is the MR's source branch in a candidate repo (a candidate path, or a worktree whose main checkout is
one — `inCandidate` client-side, `mainCheckoutOf` server-side, as today). Its location is:

1. **its dashboard row, when it has one** — the row's `gitBranch` and `projectPath`, whatever the row's status (`working`, `question` or idle: an idle session
   sitting on the branch can still push when it wakes);
2. **else its stored `branch` and `repo`** — a session with no row yet (a headless Start still coming up, or a dashboard that has not reported it);
3. **else unknown** — no row and no stored branch (a `none`-mode Run before its row appears). **Unknown blocks** every review, the bot's and the skills', with
   the sentence the ticket check uses today (`<name> is live on this ticket`).

**Rows that cannot be trusted make the location unknown, never the stored branch.** *(My call, from the builder check: the anti-goal decides it.)* Step 2's
fallback is only for a link that has no row while the row list is fresh and complete. In each of these cases every live link without a row is **unknown**,
and blocks: the dashboard is unreachable and the server is serving its last rows (`markUnreachable`); the rows have not been read since the server started;
the last row list came back at its cap, so a missing row may only be cut off. A link that HAS a row while the rows are stale is also unknown — the session may
have moved back onto the MR's branch since. The client applies the same rule from what it reads (the sessions payload's reachability / staleness facts); where
it cannot see one of these conditions, dispatch's 409 is the authority, as today.

Rows that belong to no link keep counting as today: an ACTIVE row (`working`/`question`) on the branch in a candidate checkout blocks.

A `starting` reservation on the key (`status.live` entry with no link yet) still blocks: it has no location at all. In-flight review dispatches still hold
their branch (`branchHolds`), unchanged.

**What goes away:** a live `run` link on the key blocking a review purely because it is on the key. `reviewGate` (`client/src/components/jira/ReviewRow.tsx`)
loses its first check except for the two cases above (a `starting` entry; a link whose location is unknown); server-side, a review stops calling
`live.reserve(..., strict)` with today's meaning — the key reservation for a review refuses on a `run` reservation still starting, and on a live `run` link only
when that link's location is unknown; a live `run` link with a known location is the branch gate's to judge. How `reserve` grows that mode is the builder's,
provided the check-and-set stays one synchronous turn with the branch gate.

The gate's answer becomes `{ name, where, kind }`: `kind` is `branch` (a session located on the MR's branch), `ticket` (unknown location or a starting
reservation on the key), and `where` stays the branch for `branch` and `null` for `ticket`.

### 4. Which control the gate leaves, by half

| Gate | `Request review` (bot) | `Fix review` (bot) | Review skills |
| ---- | ---------------------- | ------------------ | ------------- |
| `null` | full review, as today | as today | as today |
| `branch` | **trigger-only** (§5) — enabled | blocked, today's copy | blocked, today's copy |
| `ticket` | blocked, today's copy | blocked, today's copy | blocked, today's copy |

Then the changes gate, on top: with `changes.files === 0` the `Request review` split and the review skills are blocked whatever the session gate says, with the
reason line `!16111 has no changes yet — Request review waits for a push.` (skills: `… — Review waits for a push.`). `Fix review` is not changes-gated (open
findings imply code). `changes === null` blocks nothing.

### 5. Trigger-only review

- **Half.** `ReviewHalf` gains `'trigger'` (`shared/types.ts`). The client sends it when the gate is `branch` and the state's half is `request`; the server
  derives the same and 409s a mismatch:
  - sent `request`, branch occupied → 409 `a session is live on <branch> — reopen the sheet` (the sheet will now offer trigger-only);
  - sent `trigger`, branch free → 409 `the review on !<iid> moved on — reopen the sheet`;
  - sent `trigger` while the state's half is `fix` → the existing `moved on` 409.
  `reviewHalf(state)` itself stays `request | fix | null` — `trigger` is a variant of `request` chosen by the branch, never by the review state.
- **Workspace.** None. The sheet's branch section is locked to `none` for a trigger and says so (`No checkout — posts the review trigger only`); dispatch 400s a
  trigger whose `choice.mode` is not `none`. No branch hold is taken (it holds no branch). The key reservation is taken as for any review.
- **Prompt** (`reviewText`, new third branch). Same opening as `request` (`readTicket`, `mr-review-loop` on the MR, discovery step for host/project/token only,
  skip Steps 2 and 3, post the trigger comment the trigger step names with the same fallback). Then: stop. Do not wait for the review, do not check out,
  edit, commit or push anything, and say that another session is working on the branch and the findings will be fixed with `Fix review` once it is free. The
  `missing`-skill sentence stays. It must fit `JIRA_PROMPT_MAX` with the workspace block.
- **Defaults on the sheet.** As `request`'s (surface, model, assign/transition off). Permission mode: the builder may default it lower than `request`'s
  `acceptEdits`, since it edits nothing; the spawn ceiling still clamps.
- **Copy.** The split keeps the label `Request review` and is ENABLED. The reason line under the row: `<b>jira TIMIFY-28671</b> is live on <branch> — Request
  review only posts the trigger; fixes wait until it ends.` The sheet's single tile: title `Request review`, sub-line `trigger only · mr-review-loop on !<iid>`.
- **The link remembers it was a trigger.** *(My call, from the builder check.)* The confirmed link's action metadata carries the half (`trigger`), so:
  `liveReviewLink` never treats a live trigger session as the review in flight (it never replaces `Fix review` with `Open session` for it — that session was
  told never to edit or push); and History, the List and the session card name it `Request review · trigger only`, not the plain review label.
- **The review menu under a `branch` gate.** *(My call, from the builder check; the `/ui-verify` target.)* Where the split carries the `More reviewers` chevron,
  both halves stay ENABLED: the bot row in the menu is the trigger-only review, and each review-skill row is drawn disabled with the gate's sentence as its
  title. One reason line under the row covers both: `<b>name</b> is live on <branch> — Request review only posts the trigger; fixes and review skills wait
  until it ends.` The ghost `Review ▾` (drawn where the split is not) offers only skills, so under a `branch` gate it is disabled with today's copy.
- **After it.** The trigger lands as a note; the next review read sees `triggeredAt` and the state moves to `reviewing` by the existing rules, so the button
  disappears until CodeRabbit lands. Then `open` → `Fix review`, blocked while the branch is occupied, as §4 says.
- **The 2-sub-tasks race.** Two tickets sharing one MR could both post a trigger (no branch hold). Accepted: a second trigger comment is harmless, and
  `reviewing` hides both buttons within a sweep.

### 6. Dispatch, in the order it runs today

`reviewOrThrow` gains, after the state checks: the changes gate (`changes?.files === 0` → 409 `!<iid> has no changes yet`), then the half derivation of §5.
`reviewSkillOrThrow` gains the changes gate too. `branchBusy` becomes the §3 location rule and returns the blocking session's name (for the 409 sentence) rather
than a boolean. For a `trigger` the branch gate is not a refusal — it is what made it a trigger — and no hold is set; for `request`, `fix` and skills it
refuses as today.

### 7. Documents to bring along

- CodeRabbit spec §5.2's **Live-session gate** and the review skills spec's strict-key sentence: a one-line pointer to this spec where each rule changes.
- `.claude/rules/jira.md` / `orchestrator.md` / `dispatch-watchdog.md` — wherever the review's strict key check or the branch gate's mechanism is stated (the
  builder greps `strict`, `branchBusy`, `reviewGate`).
- `.claude/rules/gitlab.md` — the detail read now also yields `changes`.
- `.claude/DESIGN.md` §8.9.6 — the head's new meta span and the two new reason lines.
- `docs/subsystems/` — wherever `GitlabMr`'s fields or the review gate are listed.

## Left to the builder

- How `JiraLiveService.reserve` expresses the review's new key mode, and how the server joins a link to its row (the rows map is keyed by session id).
- The exact CSS of the new meta span (reuse `.jira-dlv-meta`).
- Whether the gate's `kind` is a field or two return shapes.
- Test layout, within the repo's runner rules (`.claude/rules/tests.md`). The cases that must exist:
  - parser: `"37"`, `"1000+"`, `"0"`, `null`, absent, `"abc"`, a number instead of a string; `diff_refs` base == head with `changes_count` `null` → 0
    files; base == head with `"5"` → 0 files; base != head with `null` → `null`; `diff_refs` `null` or missing a sha → `changes_count` decides;
  - location trust: dashboard unreachable, no rows read yet, row list at its cap — each turns a link without a row (and a link with a stale row) into `ticket`;
  - trigger link: a live link whose half is `trigger` is not `liveReviewLink`, and its label reads `Request review · trigger only`;
  - poller: an open MR's `changes` from a 200 detail read; kept on a failed detail read; kept on a stop; `null` for merged/closed;
  - `reviewGate`: the 28671 shape (live `run` link, stored branch = MR branch, row on another branch in the main checkout) → `null`; row on the MR branch
    (idle) → `branch`; no row, stored branch = MR branch → `branch`; no row, no stored branch → `ticket`; a `starting` entry → `ticket`; an unlinked active row
    on the branch → `branch`;
  - dispatch: each 409/400 of §5 and §6, the 28671 shape dispatching a full `request`, a `trigger` composing the trigger prompt and taking no branch hold, a
    `fix` with the branch occupied refused, a skill with the branch occupied refused, an MR with zero changes refused for `request` and a skill but not `fix`;
  - prompt: the trigger text fits `JIRA_PROMPT_MAX` and never contains the fix/push sentence.
- The plan's last task is `/ui-verify` on the Delivery pane (head meta, the trigger-only reason line, the no-changes reason line), against a live MR.
