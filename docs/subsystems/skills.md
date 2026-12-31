# The skills

Eleven skills under `skills/` — nine backlog skills, `jira` and `pr-resolve` — two agents under `agents/`, and the CLIs beneath the skills, each the only writer
of what it owns: `backlog.mjs` (items and the registry), `orchestrate.mjs` (the run file), `tick.mjs` (the tick home), `pr-resolve.mjs` (the pr-resolve home),
`resolve.mjs` (the resolve-parked home), `retro.mjs` (the retro home) and `review.mjs` (the review home); `jira.mjs` writes no file of its own and reaches Jira
only through the local API, its one git command (`worktree`) aside. `orchestrate.mjs` also runs one single-purpose helper as a child (`api-call.mjs`, task-47), and `backlog-execute` carries
`low-risk.mjs`, the read-only diff classifier its `--low-risk-auto-merge` runs once a PR is open, and `carry.mjs`, which finds the change a parked item made on its
own and stages it in a fresh worktree without writing to the parked one. This is the plugin's skill root — never duplicated under
`.claude/skills/`, which would load the same skills twice and drift.

## Mechanism

### The eleven

| skill                 | what it does                                                                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backlog`             | prints the board and nothing else; it never writes                                                                                                                                                                                          |
| `backlog-capture`     | files one new item, creating the store if the repo has none                                                                                                                                                                                 |
| `backlog-groom`       | promotes an idea or refactor into a task with a plan, fills a bug's cause and fix, or closes something out as decided against                                                                                                               |
| `backlog-execute`     | does the work on a groomed bug or task, then archives it once verification proves it worked — or, when its trigger says `--finish pr`, commits it in its own worktree, has it reviewed, pushes and opens a pull request |
| `backlog-orchestrate` | drains a project's groomed queue unattended, one item per git worktree, each reviewed and verified before it merges                                                                                                                         |
| `backlog-resolve`     | finishes what an ended orchestrator run left parked, started by the board's Resolve parked: checks every parked item without changing anything, asks the person everything in one round, then takes the items one at a time, each in its own subagent, through `backlog-execute` to its own pull request — which it never merges |
| `backlog-retro`       | sweeps every orchestrator run on the machine into a report of what the pipeline cost, where the time went and how much was rework, proposes backlog items from what it finds, and records the sweep for the next one to be measured against |
| `backlog-tick`        | one unattended unit of work per scheduled tick, started by a dashboard job: only when the project is idle, it executes a ready bug or task to a PR, or grooms an ungroomed bug or a refactor into a plan marked `plan-review` |
| `backlog-review`      | reviews the change in a checkout against its base — committed, uncommitted and untracked work alike — with one `backlog-reviewer` per file group in parallel, proves every changed file covered, pins every finding to a quoted line, offers to fix and never commits; its `references/procedure.md` is also the review the orchestrator and `pr`-mode execute follow |
| `pr-resolve`          | resolves a conflicting GitHub PR unattended, started by the board's Resolve conflicts: merges the base into the PR's head in a detached worktree, resolves only the mechanical conflicts, proves the merge with the project's checks and pushes it, never forced — or pushes nothing and says why on the PR when any conflict is a judgment call |
| `jira`                | reads one Jira ticket and moves it — prints it, lists and applies its transitions, assigns it to me, checks the connection — all through `/api/jira`; links or unlinks the calling session through `/api/agents/jira-link`/`jira-unlink`; on a Jira Run, makes the ticket's git worktree in a mapped repo (git only)           |

Told `--merge-mode pr` — tracker projects only; `init` refuses any other with exit `1` and nothing written — it merges onto a run branch of its own,
`backlog/run-<date>-<n>`, which `init` creates at the tip of the branch `--base` named. The run file's `base` is then the run branch and the new `prTarget` is
what `--base` named, so every command that reads `base` needs no change. The tool makes no GitHub call: at the finish the driver runs `orchestrate.mjs pr-draft`
(writes the body, prints the title and the two branch names), opens the pull request with `gh pr create`, and records the URL with `orchestrate.mjs pr --url`. An
aborted run gets its pull request too, opened after `abort` returns; when none can be opened, `orchestrate.mjs reopen-merged` opens the merged items' issues again. A
run that merged nothing has its empty run branch deleted by `finish`. The mechanism and its reasoning are in
[invariants.md](invariants.md#pr-mode-drains-onto-a-run-branch-and-opens-one-pr-per-run).

`backlog-execute` has a per-run **finish mode**, read from its trigger: `--finish in-place|pr`, with `--base <ref>` beside `pr`. `in-place` — the default, and
what an absent flag means — works in the tree it starts in and never commits or pushes. In a tracker project an `in-place` execute never closes the issue
either: it posts the Outcome as a comment, puts `in-review` on so no gate runs the item again, and releases the claim, and the issue closes when a commit
carrying `Closes #<n>` reaches the default branch — a board prompt's commit rule makes the session write that line into its own commit. `pr` makes execute one
of the skills that commit and push outside an orchestrator run (groom's `pr` mode, below, and [`pr-resolve`](#pr-resolve) are the others, beside a Jira Run
whose prompt says to: an Execute one pushes only with Open MR on, a review one pushes its fixes to the open MR; `backlog-resolve`'s clean-up removes worktrees
and branches, and `jira.mjs worktree` fetches, adds a tree and fast-forwards a branch, but neither commits): it works in its own worktree
(`.worktrees/execute-<id>` on `execute/<id>`), commits there, has `backlog-reviewer` review the diff (at most two fix rounds), pushes that branch and opens a
pull request into `base` with `gh pr create` — on a tracker project the branch is pushed after each commit, before the review, so a session that takes over a
stale claim continues from it (#834). It never merges, never pushes `base`, never force-pushes, and under an `[orchestrator-run` marker ignores the mode
entirely — inside a run the orchestrator still owns git. `base` is the trigger's `--base`, else the remote's default branch (`origin/HEAD`), else `main`. An
unknown or doubled `--finish` stops execute rather than falling back to either mode.
In a tracker project nothing is archived: the claim is held through the review, and after the last push `backlog.mjs review <id> on` puts the `in-review` label on,
so every gate reads the open issue as `a PR is open for this item` until the PR merges (the board and the server say `in review, but no open PR references this
item`, plus where the work was last seen, while none does; the skills' copies keep the first sentence, reading the label alone) — a `Closes #<n>` merge shuts
the issue, and a `Refs #<n>` one into
the default branch lifts the guard by derivation (#411) while the issue stays open. In a files project a new tree's branch and directory are the guard (#427),
and a reused tree on its own branch has neither name, so nothing guards its item until the PR merges: `orchestrate.mjs`'s `executeHeldGate`, applied over
`planReviewGate`, turns the item `ungroomed` with `an execute branch or worktree already holds this item` (a hand-kept copy of `EXECUTE_HELD_REASON`), and the
server's `plan`/`dispatch` refuse it with the same sentence, while a leftover branch blocks until a person deletes it. Over both sits `inProgressGate`, which
does the same for an item a session is grooming or executing right now, in either source: a files item by the `started:` and `phase:` of its working copy, a
tracker item by its claim, with the sentence the card's Run button gives. A hand claim silent for 15 minutes no longer gates; one a run or the board's own session
holds gates at any age, so a claim an ended run failed to release is cleared by hand (`backlog.mjs start <n>`, then `stop <n> --abandon`). The board's execute launch sheet is where
the flag normally comes from: its Finish picker (seeded from `executeDefaultFinish`) and Base select make the server append the clause.
`--auto-merge` and `--fix` ride beside `--finish pr` (never beside `in-place`, and `--fix` only with `--auto-merge`): after the PR is open, execute arms GitHub
auto-merge on it (`gh pr merge <pr> --auto --<method>`, squash over merge over rebase, only when the repo's `allow_auto_merge` is on), waits up to 45 minutes in
the foreground for GitHub to land it and, under `--fix`, repairs a red check or a base conflict in at most three rounds, the one `git merge` being
`origin/<base>` into the PR's own branch. A non-merge outcome leaves auto-merge armed and says so; the skill never merges without `--auto`. The procedure is
`skills/backlog-execute/references/auto-merge.md`, shared with groom, and the sheet's Auto-merge and Fix toggles are seeded from `prAutoMergeDefault` and
`prFixDefault`.
`--low-risk-auto-merge` is the opt-in form of both: legal only beside `--finish pr` (refused otherwise), redundant and ignored beside `--auto-merge`, and
ignored under an `[orchestrator-run` marker. After the PR is open execute runs `tools/low-risk.mjs --base <base>` once; a low-risk verdict (docs-only,
tests-only or a small patch) proceeds exactly as `--auto-merge --fix`, anything else — including a classifier that was denied, failed or never ran for want of a
PR — prints one `low-risk:` line above the PR URL and leaves the PR open. The sheet's "auto-merge if low-risk" toggle is seeded from
`prLowRiskAutoMergeDefault`, and a tick appends the flag to its execute when `tick.json`'s `lowRiskAutoMerge` is on and the lock TTL is at least 180 minutes.
The classifier's rule is **listed or refused** (#911): every changed file must be docs, a test or patch source, and a file that is none of them refuses the
whole change with `<path> is not on the low-risk list`. Docs are markdown-like files and `LICENSE`-type names, save the ones an agent or a tool reads as
instructions (#1030): a `SKILL.md`, a `CLAUDE.local.md` or `AGENTS.override.md`, anything below a dot folder at any depth, and anything below a folder named
`skills`, `agents`, `commands`, `prompts`, `rules` or `hooks` unless the path starts with `docs/` or `doc/`. Docs have no size limit, which is why a nested skill
must not count as one. A change of any size to such a file waits for a person, except for the agent instruction files the patch list below names, a root
`agents/*.md` among them: those stay patch source under its limits. Tests are source files with a test name, plus
listed data extensions inside a test-data directory (`fixtures`, `__snapshots__`, `testdata`, …) below a test directory; a `testdata` or `__snapshots__` outside
one counts as tests only when the file has a test name, and otherwise as patch. Patch source is a file with a known source extension, or an agent instruction
file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `agents/*.md`), in a modification of at most 3 files and 40 lines. Source that steers a tool is never patch
source: a file at the repository root, a `.config.`, `.setup.` or dot name, a runner or build config (`conftest.py`, `setup.py`, `gulpfile.*`, …), anything below
a dot directory, `scripts/`, `bin/` or `ci/`. Shell scripts are on no list. The deny list (manifests, lockfiles, `.github/`, `skills/`, …) runs first and only
gives well-known names a clearer reason.
The classifier counts only item files under `backlog/<leaf dir>/` as the skill's own bookkeeping; any other path under `backlog/` (`verify.json`, `source.json`)
is behaviour and denies like `skills/` or `.github/` (#759). Source under a test directory counts as a test only by its name (`*.test.*`, `*.spec.*`,
`*_test.*`, `test_*.*`); without one it is harness — `test/helpers/env.ts` — and answers to the small-patch limits (#806).
`--continue-from <branch>`, `--fix-rounds <n>` and `--open-with-findings` finish an item an orchestrator run parked; `backlog-resolve` types them, one item at a
time. All three are legal only beside `--finish pr` on a tracker project, stop execute by name anywhere else, and are ignored under an `[orchestrator-run`
marker. **`--continue-from`** takes the item's own `backlog/<id>` or `execute/<id>`. From the parked branch it cuts `.worktrees/execute-<id>` from a freshly
fetched `origin/<base>` and brings the item's change over with `carry.mjs apply`, committed as one commit whose `Execute-Base:` line a later takeover accepts;
from `execute/<id>` it cuts nothing and squashes nothing, commits what an earlier session left in that tree and merges the fetched base in. Both measure the
review against the fetched commit, never local `<base>`, and both resolve a conflict only when it is mechanical by `pr-resolve`'s classification. Then the item's
checks decide: green goes straight to a full review, red continues the work. **`--fix-rounds`** (1 to 6) replaces the two rounds with one count that red checks
spend too. **`--open-with-findings`**, only with `--fix-rounds 0`, opens the pull request on a `fix` verdict when the checks are green, every open finding at the
top of its body and one nobody had listed marked `new`; it is refused beside either auto-merge flag. The body and the last message name the work continued:
`Continued from <branch> at <sha>`. The flow is `skills/backlog-execute/references/continue-from.md`, read only with that flag.
`skills/backlog-execute/references/pr-mode.md` is the whole flow, and
[invariants.md](invariants.md#backlog-orchestrate-is-the-only-skill-that-merges-into-a-base-execute-and-groom-commit-and-push-only-in-pr-mode-and-may-arm-github-auto-merge)
the reasoning.
`backlog-groom` has the same finish modes: `--finish in-place|pr`, with `--base <ref>` and `--auto-merge`/`--fix` beside `pr`. In place — the default — a groom
lands on disk only, so an item has to be committed before an orchestrator run can read it. Under `pr` it works in `.worktrees/groom-<id>` on `groom/<id>`
(`<id>` without any `#`, cut from local `<base>`), stages only the item's own files, commits once, pushes `-u` and opens one PR into `<base>`; there is no
reviewer, a PR that holds a plan is the person's review, and it never runs under a `[backlog-tick]` marker, so a tick's groom stays on disk. A tick treats that
tree and branch as a groom already taken. `skills/backlog-groom/references/pr-mode.md` is the flow.
A groom also writes a `## Verify` checklist — after `## Fix` on a bug, after `## Done when` on a task, 3–8 `- ` lines each answered by running something — and
`backlog-capture` files a task with it as its fifth heading. Execute records one `Verify <n>:` line per item in `## Outcome`, the reviewer checks them off,
nothing in the orchestrator reads it, and it is not part of groomed-ness, so an item without one executes as before (#631).
A bug's groom also searches the whole repository for the defect its cause names. It lists every site in `## Affects`, records the search in `## Fix` as one
`Sibling search:` line — an empty search too — and, when there is more than one site or the cause was fixed before, names one shared home and one guard test
that bans the pattern and lists only exceptions. Execute runs the search again before the fix and once more after it, proves the guard fails on a copy of the
defect, and answers with one `Sibling sweep:` line in `## Outcome`; the reviewer calls a missing answer Important and re-runs the search itself. Everything keys
on the `Sibling search:` line, so a bug groomed without one executes and is reviewed as before. A site too large for the change is left with the reason
`needs its own item`, never filed by the groom. Why: `/recurring` on 2026-12-23 found 18 causes still in the code after an earlier fix, most often because the
fix repaired the reported place and left its copies (#909).
A groom asked for several items ("groom all open bugs") works them in one session, in sequence: one claim at a time, no subagents, each plan as deep as it
would get alone, and never a reject without asking. `--finish pr` and a tick stay at one item. Why: over 82 groom sessions up to 2026-12-25, an item cost 37–72k
billable tokens in a session that worked several in sequence, about 107k in a session of its own, where 60% is the start-up context, and 153k when one session
handed its 22 bugs to six subagents. That last figure is one run, and nothing controlled for how hard the items were.

The board can start the same kind of session, and its prompt then carries a marker. `[backlog-group]` means the user may be away: the session never asks, keeps
the order it was given, and leaves an unclear item unclaimed with its question in the last message. Unclear is an open question whose answers lead to different
plans, an item it would reject, or one that is clearly project-sized, and a doubt about size counts as not project-sized. `[backlog-group-finish]` is the session
**Answer and finish** starts over the left items, with the user there: it looks at all of them, asks in one round before its first claim, and then grooms. An item
already groomed or held elsewhere is skipped and named. Every groom, grouped or not, runs `plan-check` before it releases an item, and hands its texts to
`backlog.mjs` through a directory `mktemp -d` made for that session, because two sessions sharing a fixed path can put one item's plan on another's issue.

A groom that writes a plan also gives it story points, one of `1, 2, 3, 5, 8, 13`: it compares the plan with finished items of the same project
(`backlog.mjs points-refs`), writes one line saying why under `## Points`, and sets the number with `backlog.mjs points` before it releases the item. A failed
`points` is reported and never holds the groom up. **Score only** ("score the backlog") is the one other thing the skill does with points: asked for by a
person, it scores the finished items `points-refs --unscored` picks, has the person agree them, then scores the open groomed ones, and it never changes a
score that is there. Points gate only where a person sets a limit
([invariants.md](invariants.md#story-points-gate-only-where-a-person-sets-a-limit-and-they-are-relative-to-one-project)); `backlog-retro` prints what each score
cost in its
`WHAT EACH SCORE COST` table, which is how a scale that measures nothing would show. The flow is `skills/backlog-groom/references/points.md`.

#### Descriptions carry routing only

Every model-invocable skill's and agent's `description:` is preloaded into every Claude Code session on a machine with the plugin installed, in any
project, so it carries routing and nothing else: one clause on what the skill does, the phrases a person or a dispatch prompt actually uses, and at most one
"Not for X — that is /Y" line where two skills are easily confused. Mechanism and guarantees ("never commits unless …") live in the SKILL.md body, which loads
only when the skill runs, and the `Trigger: /x` trailer is gone — the `trigger:` key already holds it. Three skills are typed-only
(`disable-model-invocation: true`), so their descriptions are not preloaded at all: `backlog-tick`, which only the dashboard's routines start, as a typed
`/backlog-manager:backlog-tick`, `backlog-retro`, which nothing in `server/`, `client/` or another skill invokes, and `backlog-resolve`,
which only the board's button starts, as a typed trigger. `backlog-groom`, `backlog-execute`
and `backlog-capture` must stay model-invocable — the board's dispatch prompt names them in natural language (`server/src/agents/prompt.util.ts`) and
`backlog-tick` step 2 invokes groom and execute through the Skill tool — and so must `jira`, whose Run prompts say `Use the backlog-manager:jira skill`
(`server/src/jira/prompt.util.ts`). `backlog-orchestrate` and `pr-resolve` are started by the board through typed triggers but stay model-invocable: people
ask to "drain the backlog". `backlog-reviewer` and `backlog-finding-checker` are dispatched by `subagent_type`, never chosen by their descriptions, so each
description is one sentence.
`test/guards/skill-descriptions.test.ts` pins all of it — the block-scalar form, no trailer, exactly those three typed-only, the four that must stay invocable,
and a byte ratchet on the model-invocable total (4,911 B before #557, 2,398 B after), lowered when a trim lands and raised only with a reason in the PR.

### The CLIs

- `skills/backlog/tools/backlog.mjs` — the CLI every skill calls, and the registry's only writer. Since task-45 it also carries `connect github [owner/repo]`,
  which writes a project's committed `backlog/source.json` marker (and, by default, four GitHub issue forms) and touches the registry not at all — the marker is
  the project's, not the machine's. Since task-50 it also carries `import github [owner/repo] [--no-forms]`, which moves a files project's items onto issues
  through the local API and deletes the files last. Since task-46 it has **two modes**, chosen by that marker and nothing else (see below).
- `skills/backlog-orchestrate/tools/orchestrate.mjs` — `backlog-orchestrate`'s own CLI, and the run file's only writer. Since task-47 it has two modes of its
  own, chosen by the same committed marker `backlog.mjs` reads (see below). Since #625 its `headless-settings <id>` verb writes the one settings file each per-item
  session is launched with — the main tree's `settings.local.json` plus `enabledPlugins: false` for every enabled plugin `settings/headless.json`'s allowlist
  does not name — and every way it can fail prints nothing, so the launch falls back to `settings.local.json` alone.
- `skills/backlog-tick/tools/tick.mjs` — `backlog-tick`'s own CLI, and the tick home's only writer (through `tick-state.mjs`, the one file that writes). Four
  subcommands: `decide [--dry-run | --peek]` (reads the project and prints ONE JSON verdict — `execute`, `groom`, `recover`, `busy` or `idle` — taking the lock
  only for the first two; `--peek` is the scheduler's pre-spawn gate and exits `10` for `idle`/`busy`), `record <id> ok|failed --kind groom|execute` (the
  session's vocabulary stays `ok|failed`; the tool may store a `failed` as `released`, below), `status` and `forget <id>`. See [`backlog-tick`](#backlog-tick)
  below.
- `skills/pr-resolve/tools/pr-resolve.mjs` — `pr-resolve`'s own CLI, and the pr-resolve home's only writer. `parse <owner/repo#N> [--reclaim <id>]` prints
  the target's worktree, lock and outcome paths; `lock take|release` holds one resolve per PR (exit `3` refused), and a
  `take` that recovers a dead resolve's lock removes its trees within a shared 420 s; `outcome` writes the record the board reads.
  The merge of the PR's base into its head is the skill's, never the tool's.
  See [`pr-resolve`](#pr-resolve) below.
- `skills/backlog-resolve/tools/resolve.mjs` — `backlog-resolve`'s own CLI, and the resolve-parked home's only writer. `start` takes the project's lock and
  opens the run's progress file, `check` prints the facts about every parked item and writes nothing, `ask` and `set` record where the session is and renew the
  lock, `finish` releases it. It reads issues through `backlog.mjs show` and branches through `carry.mjs`, both as child processes. See
  [`backlog-resolve`](#backlog-resolve) below.
- `skills/backlog-orchestrate/tools/api-call.mjs` — one HTTP request and nothing else, run by `orchestrate.mjs` with `spawnSync` (task-47). It exists so the
  parent can stay synchronous: `fetch` is asynchronous and `orchestrate.mjs`'s entry guard rests on nothing holding the event loop open, so the asynchrony is
  exiled into a child that is reaped before the parent's call returns. Its exit codes are private (`0`/`3`/`5`/`6`) and `apiCall` maps them onto the tool's own
  `8` (the stack is down) and `9` (a refusal this command cannot absorb). `6` is a request that did not answer within 30 s (`BM_API_CALL_TIMEOUT_MS`), and it
  maps onto `9` too, its sentence saying `a write may have landed; re-read before retrying`.
- `skills/jira/tools/jira.mjs` — the `jira` skill's CLI (Jira phase 4): `show`, `transitions`, `transition`, `assign` and `status`, each one to three requests to
  `/api/jira` on `127.0.0.1`, plus `thread` (the ticket's recent comments, a fresh read) and `draft` (the reply text on stdin, handed to `/api/jira/mentions/draft`
  with `CLAUDE_CODE_SESSION_ID`; it has no post verb, a person's click posts), plus `link` and `unlink`, one request each to `/api/agents/jira-link`/`jira-unlink` carrying `CLAUDE_CODE_SESSION_ID` (Jira
  sessions). API-only except `worktree`, which runs git in the mapped repo (below); the API commands have no files mode and write no file,
  and none of it carries a Jira credential, the server being Jira's one caller.
  Exit `0` success, `1` usage (a key that is not one included — nothing is sent), `2` a 4xx, `3` a 5xx, `5` the stack is down, `6` no answer within 90 s
  (`BM_API_TIMEOUT_MS`, the twin of `backlog.mjs`'s deadline: a read wrote nothing, a write may have landed and names `jira.mjs show <KEY>` to run first).
  Since the repo/branch work it has one more command, `worktree <KEY> --repo <path> --mode new|continue --branch <name> [--base <name>]`, and it is the
  exception to all of that: git only, no request, so it works with the stack down. It fetches (one retry on a lock, `BM_JIRA_FETCH_RETRY_MS` apart; each
  attempt killed after 60 s, `BM_JIRA_FETCH_TIMEOUT_MS`, and ssh run with `BatchMode=yes` unless something already configures it), re-checks
  the Run's choice against the fresh refs, enters or makes the tree at `<repo>/.worktrees/<branch with / as ->`, fast-forwards a clean tree with `--ff-only`,
  writes `.worktrees/` and `node_modules` to `info/exclude` and links `node_modules` for a tree it made, and prints one JSON line
  (`{ worktree, branch, created, notes }`). It never runs `--force`, `-D`, `prune` or `reset`. Exit `0`, `1` usage, or `4` — git refused, or a re-check
  stopped the Run, and nothing changed unless the sentence says `left behind:` — never `2`, `3`, `5` or `6`. A failed `worktree add` is settled from what is in the repo (#886): a complete tree whose
  `post-checkout` hook failed is used, with a note (not when the add was killed at its 300 s limit, #913: then it is exit `4` and the tree is named); a branch
  the add made and left without a tree is deleted, so a retry works; anything else stays, and the
  sentence names it and the command that clears it. A fast-forward killed at its limit names the tree too, one the call only entered included, with the
  `git status` to look with and no command that clears it.
- `skills/backlog-retro/tools/retro.mjs` — `backlog-retro`'s own CLI, and the only writer of `~/.backlog-manager/retro/` (`$BM_RETRO_HOME`). It is the one
  writer among them whose files nothing else reads at runtime: it reads the run-state directory (`$BM_ORCH_HOME`), the registry (`$BM_REGISTRY_FILE`) and, by
  recorded lease id, a run's driver transcript (`$BM_CLAUDE_PROJECTS`), and its `record` command writes a sweep, the session's labels and the report beside
  them, once, refusing to overwrite.
- `skills/backlog-review/tools/review.mjs` — the review's tool, shared by `/backlog-review` and both gates through `references/procedure.md`. `scope` writes
  the manifest of reviewer groups to `--out`, folding neighbouring groups up to 10 files and 800 changed lines and then, past those limits when it must, down to
  the config's `maxGroups`, and only then picking each group's model by `smallMaxLines` (`--previous` keeps an earlier round's groups for
  a fix loop, whatever the cap). It skips `node_modules` at any depth, but `dist`, `build` and `coverage` only directly under the repo root or under a directory
  that holds a package manifest in `to`, since deeper down those are ordinary names for source modules (#1106). `merge` reads the group reports, proves every
  reviewed file appears under some report's `## Coverage`, resolves each finding's `anchor:` quote against `to`, computes the verdict (`approve`, `fix`, or
  `incomplete` when a file went unreviewed or nobody did the item checks of a change that has an item (#868); Minors, counted per kind `bug`, `test`, `docs`,
  `trivial`, never change it), names in its `generated` key each folder skipped as generated with its file count, which changes no verdict
  either, and records the branch's review state, open Minors included, under `~/.backlog-manager/reviews/` (`$BM_REVIEW_HOME`), the one
  directory it owns, so the next incremental review — or a fix loop's `--previous` round — carries them forward instead of dropping them. The state also holds
  a hash of the item that review checked, so `scope` answers "its verdict stands" on an unmoved branch only for that item's text. When the branch's state is not the previous round's own — its `merge` was incomplete and
  wrote none — `scope --previous` carries the earlier Minors that round's manifest recorded instead (#720). `config` prints the resolved reviewer config. It
  writes no git and no repo file.

No skill's tools may import another skill's: one skill's `tools/` directory is not on another's path once installed, so a helper two of them need exists twice,
on purpose, each copy naming its original and pinned by its own tool's suite. No helper is shared by all of them: `backlog.mjs` and `orchestrate.mjs` each carry
the linked-worktree discriminator (the `commondir` entry in a `gitdir:` target, never "`.git` is a file"), `orchHome()` and `projectDir()` are carried by
`orchestrate.mjs`, retro's `lib/paths.mjs`, `tick-lib.mjs`, execute's `carry.mjs` and `resolve-lib.mjs` (`test/guards/run-home-twin.test.ts` runs orchestrate's,
`carry.mjs`'s and `resolve-lib.mjs`'s over one table; the retro and tick copies are not in it), `orchestrate.mjs` and `jira.mjs` each carry
`ensureExcludeLines`, and `jira.mjs` carries Tables A and
B (`branchNameProblem`, `branchCarriesKey`) whose other home is `shared/jira-branch.ts`, which the server and the client import and no skill can —
`jira.test.mjs` pins the same rows as `test/jira/jira-branch.test.ts` — and a copy of `backlog.mjs`'s `apiRequest`, its API deadline included (#643).
`retro.mjs` has no discriminator at all — it needs no git root, because its subject is every project at once — and `backlog.mjs` has neither path helper,
because the run-state directory is none of its business. One helper crosses every border but one: `isMain`, the run-as-main guard, which compares
`process.argv[1]` and `import.meta.url` through `realpathSync` so a script started through a symlinked path still runs `main()` instead of exiting `0` having
done nothing (#453). `backlog.mjs`'s copy carries the reasoning; every other CLI, and `scripts/sync-plugin.mjs`, `ci-scope.mjs`, `tailnet.mjs` and
`test-tmpdir.mjs`, carry a twin naming it, all pinned by `scripts/run-as-main.test.mjs` rather than by their own suites. `tick.mjs` has none: it calls `main`
unguarded.

#### `backlog.mjs`'s two modes (task-46, spec §6.5)

No marker, or `{"kind":"files"}`, is **files mode** — synchronous, making no HTTP request on any verb. `{"kind":"github"}` with a valid repo is **API mode**:
the project has no item files, so every command routes through `http://127.0.0.1:${BM_API_PORT || 4322}`, where the server holds `BM_GITHUB_TOKEN` and does the
writing. Anything else is exit `1` naming the marker — never a fallback to files, which would write item files into a project whose items live on GitHub.

A refused connection is **exit `5`**, naming the port and both ways to start the stack; a request the API takes and never answers is **exit `6`**, after 90 s
(`BM_API_TIMEOUT_MS`): a read says `nothing was written`, a write says it may have landed and names the `show <id> --json` to run before retrying. There is no
offline queue — a parked write would be a second source of truth on one laptop
([invariants.md](invariants.md#backlogmjs-in-a-tracker-project-needs-the-stack-up)). An answer whose connection drops after the headers is exit `6` too, with
the same split (#760) — `api-call.mjs` prints `null` and exits `6` for it, and `jira.mjs` exits `3`, each in its own file's vocabulary.

What each verb does differently, and the seven that exist only here:

| Verb             | API mode                                                                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init`           | registers and prints `already connected: <root> → github <repo>`; creates no directories; exit `0`                                                 |
| `new`            | `--body <file>` REQUIRED (and refused in files mode); `--kind`, `--from` ride along; prints the id, the url and the URN                            |
| `show`           | prints the URN, a frontmatter-shaped block, `---`, and **the body** — there is no file to read afterwards. `--json` adds `updatedAt` and the claim |
| `board`          | `GET /api/items`, filtered to this project's open rows, printed by the same code path                                                              |
| `move`           | `state`; `--outcome <file>` becomes the closing comment (refused in files mode); a bare or repeated `--outcome` or any other token is usage exit `1`, no request |
| `start` / `stop` | the claim protocol. `--as` REQUIRED on `start`; `stop` rediscovers the claim, bills the counters and releases. `--next "<ids>"`, legal only beside `--as groom`, puts the ids a groom of several items has not come to yet on the claim, so every machine shows them as queued; an empty value sends nothing, and a files project checks the flag's shape and ignores the list |
| `heartbeat`      | new — says this session still holds the item; refused (exit `1`) on another session's claim, naming both sessions and, when the claim recorded one, both machines (bug-45, bug-46). Files mode: exit `1` |
| `abort`          | new — releases a LIVE claim this machine's own dead session left behind (bug-48): refused unless the claim's `host` equals `hostIdentity()` and Claude Code's session registry (`<configDir>/sessions/*.json`) holds no running entry for the holder — and refused as `cannot tell` when that registry is unreadable, malformed, or has no running entry for the aborting session itself (bug-49); a board-dispatched `claude -p` session between turns has no entry either, and reads as gone; releases with `reason: 'aborted'` and no `counters`. A dead claim exits `0` saying the next `start` retires it. Files mode: exit `1`, naming `stop <id> --abandon` |
| `comment`        | new — appends a comment. Files mode: exit `1`                                                                                                      |
| `body`           | new — groom's body patch, behind `--if-updated-at`; a bug's or task's body gets exactly one `bm:groomed-at` footer (#322). It always sends its own session id, so a session holding the claim pins the body it wrote (#341); a `pinWarning` is one stderr line, still exit `0`. Files mode: exit `1`     |
| `drift`          | both modes — files reads the item file, API mode the body and its footer; GET requests only (#322)                                               |
| `plan-check`     | both modes, read as `drift` reads: `plan-check <id> [--json]` lists what a bug's or task's body lacks. Exit `4` when something is missing, `0` when nothing is; every other non-zero exit is a check that did not run |
| `import`         | files mode ONLY — the command that moves a project INTO API mode; refused (already tracker-backed) once there                                      |
| `review`         | new — `review <id> on\|off` sets or clears the `in-review` label through `POST /api/items/review` (execute `pr` mode). Files mode: exit `1`         |
| `plan-review`    | new — `plan-review <id> on\|off` sets or clears the `plan-review` label through `POST /api/items/plan-review` (backlog-tick); `review`'s twin, and `off` is how a plan is approved. `new` and `body` also take `--plan-review`, so the mark lands in the same write as the plan. Files mode: exit `1`, naming the `plan-review: true` line to delete |
| `unhold`         | new — `unhold <id>` clears the hold a run left on an item it stopped for a person, through `POST /api/items/unhold`; the board's `Clear hold` in the terminal. A person's act: no skill runs it. Files mode: exit `1`, since a files project keeps no claim |
| `points`         | `points <id> <n>\|none` sets or clears the item's story points through `POST /api/items/points`. In files mode it writes the `points:` line of the item file, and nothing else in it |
| `points-refs`    | read-only in both modes: up to two of the newest finished items per score (points, id, title), for a groom to compare a plan with, and a line saying so when fewer than three are scored. `--unscored` lists what *Score only* should score instead: finished items spread by cost, and the open groomed ones; it is the form that prints execute tokens |

Session identity is `CLAUDE_CODE_SESSION_ID`, falling back to `<user>@<host>` — stable across the two processes `start` and `stop` run in. The MACHINE a claim
records (`hostIdentity()`, bug-46) rides beside the session, never inside it: `BM_MACHINE_NAME` when set and not blank, else `<user>@<host>`. `orchestrate.mjs`
reads the same variable, because the server's release clause compares the two tools' strings for equality — and on a public repository the claim comment
publishes that string, so the variable is a privacy setting first.

Every CLI ends `process.exitCode = main(...)`, never `process.exit(main(...))` — the rule is in [rules/skills.md](../../.claude/rules/skills.md) and
[invariants.md](invariants.md#every-skill-cli-exits-through-processexitcode-never-processexit). The shipped instance was a 442,757-byte `retro.mjs sweep --json`
that arrived through `| jq` as 65,536 bytes and a parse error, while a `> file.json` redirect stayed fine, which is why it survived every hand check;
`retro.mjs`'s comment is the long-form copy the others point at, and `backlog.test.mjs`'s source guard reads every one of them.

`backlog.mjs`, `api-call.mjs`, `jira.mjs` and `tick.mjs` end `process.exitCode = await main(...)`: the rule is that nothing holds the event loop open when
`main` returns, and each awaits every `fetch` to completion with `connection: close`; their request timeouts are an unref'd `AbortSignal.timeout` and every
child `tick.mjs` runs is `spawnSync`. The source guard accepts the awaited form for those four and requires the synchronous one of `orchestrate.mjs`,
`retro.mjs`, `review.mjs`, `pr-resolve.mjs`, `low-risk.mjs`, `carry.mjs` and `resolve.mjs`; `backlog.test.mjs`'s `CLI_SOURCES` is where the list of files lives, never a count in prose.

Every program a skill tool starts has a limit, and a call that hit it is reported as no answer, never as a missing branch, item or tree (#913): each file's one
`runBounded` refuses to run without a limit — 60 s for a local read, 300 s for a `git worktree` verb — and `test/guards/skill-spawn-bound.test.ts` fails on a
call made around it ([invariants.md](invariants.md#a-skill-tool-never-waits-without-a-limit-and-a-timeout-is-never-an-answer)). 300 s is more than the Bash
tool's own two-minute default, so each SKILL.md that calls such a verb asks for `timeout: 600000`, and the two calls that may stall more than once — `abort`,
once per item, and `pr-resolve.mjs lock take`, up to three times — share 420 s over all of it.

Every `git worktree add` in `orchestrate.mjs` (`worktree`, `merge-check`) goes through `worktreeAddArgs`: bounded at 300 s with terminal prompts off, because a
`post-checkout` hook or git-lfs smudge could otherwise block the synchronous driver forever. A killed add is exit `1` (`worktree`) or a park (`merge-check`), and
nothing is deleted.

#### `orchestrate.mjs`'s two modes (task-47, spec §7)

The same marker decides, read per call and cached nowhere. **Files mode is byte for byte what it always was** — no command spawns `api-call.mjs` at all, which
the suite pins by driving a whole stage sequence twice: against a server that counts requests, and with `BM_API_PORT` pointed at a closed port.
**`github` mode** changes these things and nothing else:

| Where                | Tracker behaviour                                                                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the queue            | candidates from `GET /api/items` filtered to this project; bodies from `GET /api/items/body`; the UNCHANGED `gateItem` verdicts. No `<base>` read, so no "not committed on `<base>`" skip. `hoisted` reads the `runner-fix` LABEL. That index is the poller's CACHE, so (bug-41) a `--ids` entry it has not polled yet buys one re-read timed off `polledAt` before the refusal, and a whole-queue preview prints the cache's age on stderr |
| ids                  | the BARE issue number (`31`). `--ids` accepts nothing else, naming the shape it wants                                                                 |
| `init`               | `git pull --ff-only origin refs/heads/<base>` in the tree holding the base, BEFORE the queue is built, bounded at 60 s with terminal prompts off. A failure or a timeout refuses the init, nothing written |
| the claim            | `stage <n> preflight` claims, and so do the first `stage` out of `parked` to a non-release stage (#250), the first one out of a `needs-answers` whose claim a resume did not take back, and a stop, `parked` or `needs-answers`, of an item never claimed or whose claim was handed over that way; every field-changing command heartbeats the state; a terminal stage releases with this run's bill, and so does `finish` for everything the run still holds on any status but `paused` — a `needs-answers` item's claim, say (reason `finished`, #240; `aborted` when `abort` ends the run, bug-40); `stage <n> merged --outcome <file>` closes the issue |
| publishing (task-48) | `finish` stamps `finished` on the last-touched claimed item; `attention` posts a `bm:attention` comment with an `@mention`; `heartbeat`, and every beat of the `keepalive` a review starts (#951), heartbeats every held claim — all best-effort, one stderr line on failure. No verify output and no path outside the project is published, and a park the tool words itself publishes a shorter text than the run file keeps (#1030) |
| `orchestrator:queued` (task-52) | `init` adds the label to every queue item as built, within `--max`; a skip removes it from an item never claimed; `finish` and `--abort` sweep every never-claimed item. All through `POST /api/items/queue`, all advisory: a refusal is one stderr line per item, the API down or not answering is ONE line for the batch and ends it (#806), and no exit code moves. A won claim removes it server-side, so a claimed item needs nothing here |
| `reconcile`          | each row gains `claim` (`this-run`/`other`/`released`/`none`/`unknown`, from `GET /api/items/claim`); `other` makes the suggestion `skip` |

Two commands exist only here: `snapshot <n>` (the issue body plus the session's Outcome, as one file the reviewer and `verify` read) and `stage`'s `--outcome`
flag, which is required for `merged` in a tracker project and refused in a files one. `docs/subsystems/invariants.md`'s
"the driver owns a tracker item's claim for the whole item" carries the reasoning.

#### A fix loop resumes, or starts fresh past 150k (#226)

A reviewer's `fix` verdict used to resume the item's last session every time, and that session had already read everything the execute pass read.
`orchestrate.mjs fix-mode <id>` now decides, read-only: it reads the last `usage` entry's `peakContextTokens` (the largest context any one turn carried,
recorded by `usage`) and answers `fresh` at or above 150,000 tokens, or when there is no session id to resume, and `resume` otherwise — an entry without the
field resumes, so a run from before the change behaves as it did. `SKILL.md` §7 copies the verdict into one of two launchers: `--resume`, or a new `claude -p`
handed the findings and pointers in a prompt file. `retro.mjs` splits `totals.fixLoops` into `byMode.resumed` and `byMode.fresh`, so the threshold can be tuned
from what each mode came to. Design: `docs/superpowers/specs/2026-09-25-fresh-session-fix-loop-design.md`.

#### `plan-check`: what a groomed item still lacks

Tasks promoted in a batch had plans about a quarter as long as those promoted alone, and nothing read the result back. `planGaps` in
`skills/backlog/tools/plan-check-lib.mjs` lists what is missing, all of it at once: a filled `## Plan` (a bug's `## Cause` and `## Fix`, by the same
`deriveGroomed` the board uses), one backticked path naming a file that exists or a new file in a directory that exists, a filled `## Verify`, a filled
`## Points`. A new file has to be written with its directory, since the project's root always exists and any dotted name would pass there. The check is for
presence and never for length, because a minimum length would only be padded. `backlog-groom` runs it before it releases an item.

#### Groom drift: the anchor, `drift`, the marker and the mark (#322)

A plan is written against one commit and executed against a later one. Four pieces close that gap, and only the last one is stored:

- **The anchor.** `backlog.mjs new` stamps `groomed-at: <HEAD sha>` into a bug's or task's frontmatter — or, in a tracker project, a
  `<!-- bm:groomed-at <sha> -->` footer on the body's last line, which `body` keeps to exactly one — and a groom `stop` re-stamps it. An abandon, an execute
  stop and an idea or refactor never do. `import` turns the key into that line, above its own footer, with the sha unchanged. A repository with no commits yet
  writes no key.
- **`backlog.mjs drift <id> [--base <ref>] [--json]`.** Derived per call from `skills/*/tools/drift-lib.mjs` — two byte-identical copies, one beside each tool,
  because `orchestrate.mjs` imports nothing from `skills/backlog/tools/`, and `drift-lib.test.mjs` pins them equal. The anchor is `groomed-at` (or its
  merge-base with the base, off a side branch), else the last commit before `created:` (a bare date read as UTC midnight), else nothing. The paths are the
  plan's backticked tokens that look like paths and that git knows at the anchor or the base; the answer is `none`, `drifted` (commits since the anchor touching
  them, counted distinct, or a path gone) or `unknown` with a reason. `orchestrate.mjs plan` prints it as a `~` line under each row that is not `none`, and
  `--json` carries it as `drift`. Drift is never a verdict.
  The same file's `extractSection` finds the `## Plan` / `## Fix` heading case-insensitively (#639), and `orchestrate.mjs`'s gate imports that one function
  instead of keeping its own (#705), so a `## plan` the board calls groomed is neither hashed as empty nor refused as a missing heading.
  A `## ` line inside a code fence is content and neither starts nor ends a section (#1045): the hash covers a plan past a `## install` shell comment, and a
  quoted item template grooms nothing. That rule is `headingLines`, one copy each in `import-lib.mjs`, both `drift-lib.mjs` files, `tick-lib.mjs` and the
  server's `parse.util.ts`, run over one table by `test/guards/item-reader-twin.test.ts`; the board, the tick and the gate therefore read the same sections.
  A `bm:groomed-at` line is not content either, so an empty last section over that footer still reads as empty.
- **The marker.** `backlog-execute`'s Task path runs `drift` before `executing-plans`. On `drifted`/`unknown` it checks every step: minor drift is adapted and
  listed under `Plan adapted:` in the Outcome; a plan that no longer holds changes no code and writes an Outcome whose first line is exactly
  `Plan no longer holds: <what broke>`, on the existing "nothing moves" path.
- **The mark.** `orchestrate.mjs inspect` reports that line as `planStale`; the driver runs `stage <id> ungroomed --plan-stale`, which re-reads the line from
  the same Outcome — the session's prose never rides a command line — and files `{ planHash, detail, runId, at }` in `<projectDir>/stale-plans.json`. Every
  later `plan`/`init` gate turns the item `ungroomed` while the plan's hash still
  matches; a re-groom changes the hash and so clears it. `archiveSidecars` never moves the file. `docs/subsystems/invariants.md`'s "a stale-plan mark is keyed
  by the plan's hash" carries the reasoning.

#### The PR origin stamp

Every PR a backlog-manager skill opens carries one hidden line at the end of its body, so the board's PR card can link back to the session that opened it
(GitHub › PRs, `client/src/components/github/PrRow.tsx`; the parsed row, `server/src/tracker/pulls.query.ts`):

```
<!-- backlog-manager:origin session=<id> [machine=<name>] [item=<id>:<session>…] -->
```

- **Writer.** `skills/backlog/tools/origin-stamp.mjs` holds the grammar; `backlog.mjs pr-stamp [--item <id>:<session>]…` prints `\n<stamp>\n` from
  `CLAUDE_CODE_SESSION_ID` and `BM_MACHINE_NAME` alone — no repo, API or registry, and never the transcript fallback, since a guessed session would link to the
  wrong one. No usable session prints nothing and exits `0`; a malformed `--item` is exit `1`. Execute's and groom's `pr`-mode references append it to
  the PR body last (`>> pr.md`) and treat any non-zero exit as "open the PR unstamped": a stamp never blocks a PR. `orchestrate.mjs`'s `prBody` calls its
  own copy in process and adds one `item=<id>:<session>` per item the run merged onto the run branch, so a CI failure on a run PR leads to the item's
  session as well as the driver's.
- **Two byte-identical copies.** A skill's `tools/` never imports another's, so `skills/backlog-orchestrate/tools/origin-stamp.mjs` is a twin of the backlog
  one, pinned equal by `origin-stamp.test.mjs` as `drift-lib.mjs` is. Edit the backlog copy and `cp` it over the other. `shared/pr-origin.ts` is the TypeScript
  reader and keeps the same regexes by hand, since `shared/` cannot import a skill's `.mjs`; a value outside the grammar is dropped, never repaired.
- **Privacy: the stamp carries no address.** A PR body is public once the repo is, so the line holds only the session id and a short `BM_MACHINE_NAME` label
  — never a URL, host, port, path or `user@host` (the `machine` class has no `@`, `:`, `/` or space, so none can match). The links are built on the
  reader's side, from the dashboard URLs the board already holds (Home's from the per-device Settings link base, a remote's from its dashboards entry);
  none of them is ever written to GitHub.
- **Each machine sets `BM_MACHINE_NAME`**, in its shell environment (`~/.zshenv`) and its board's `.env`. The board matches the stamp's label to Home's name,
  or to a remote's `host` or `name` in Settings › Dashboards, so the two must be the same string
  ([remote-machine.md](../workflows/remote-machine.md)). Without it the card shows the short session id as plain text rather than a guessed link.

### `backlog-tick`

Spec: [2026-10-22-backlog-tick-design.md](../superpowers/specs/2026-10-22-backlog-tick-design.md). A dashboard job fires the skill on a schedule, and every
firing asks `tick.mjs decide` one question — is there a unit of work worth starting, and is the project idle? — and does exactly what the answer says, then
reports `record`. The skill never runs by hand and never decides anything itself: the verdict is data from a tool, and the session only carries it out.

**`decide` prints one JSON line.** `execute <id>` (the next ready bug or task, off the working tree, while fewer than `--max-prs` `execute/*` pull requests are
open), `groom <id>` (an ungroomed bug's fix, or a refactor promoted to a task, while fewer than `--max-plans` items carry `plan-review`), `recover` (a lock
older than `--lock-ttl` minutes was found and claimed), `busy` (the project is occupied — what counts is in [rules/skills.md](../../.claude/rules/skills.md),
and the reason names it: `live claim on #5`, or `groom queue on #4` for an item a groom of several still has to reach) or
`idle` (nothing worth starting, or a tracker project whose stack is down — or whose tracker cache the tool cannot trust yet, #332). Execute wins over groom. An
omitted `--max-prs` / `--max-plans` is `tick.json`'s `maxPrs` / `maxPlans` (Runs › Settings › Backlog tick, 1–10), else 2 / 3 — the flag always wins (#378).
`tick.json`'s boolean `lowRiskAutoMerge` (default off, no CLI flag: it is a policy, not a cap) makes `decide` append `--low-risk-auto-merge` to an execute's
args and print a `lowRiskAutoMerge` field on every execute verdict: `true`, `false`, or `"off: lock TTL <n> min < 180"`.

**Gate 3d, the five-hour usage cap.** `--max-usage P` (an integer 1–100, range-checked at parse time so `--peek --max-usage 0` is a usage error and never an
`idle`), else `tick.json`'s `maxUsage`, else off, makes `decide` answer `idle: held: five-hour usage <n>% ≥ <cap>%[ until <resetsAt>]` while the five-hour
window of the Claude account this tick runs on is at or over the cap. It sits right after 3c — so a real limit already hit says so, with its exact `until` — and
before any other read of the world; it locks nothing and records nothing, so being over the cap never counts toward the breaker. The reading is `GET
/api/dashboards/usage?account=<the tick's own account>` (no `account` when the tick cannot tell it; `{ usage:
{ fiveHour: { pct, resetsAt }, fetchedAt } | null }`, a 10 s budget), asked only when a cap is in force. The gate FAILS OPEN: the route answers `null` for any
reading it will not vouch for (BM_AGENTS off, unreachable, stale, a window already past its reset) and a down stack, a timeout, a non-200 or a malformed body
count as no reading too, because blocking on a missing reading would stop a files project's ticks whenever the board is off. The peek gate must repeat
`--max-usage` like every other `decide` flag.

**The largest item a tick executes.** `--max-points S` (one of `1, 2, 3, 5, 8, 13`, anything else a usage error at parse time), else `tick.json`'s `maxPoints`
(Runs › Settings › Backlog tick), else off, makes the execute step pass over every ready item scored above it and every one with no score, and take the next
that fits. When nothing fits, the execute half of an `idle` or `groom` reason reads `no ready bug or task scored <S> or below (<n> held back: <a> over the
limit, <u> not scored)`, a zero part left out, and it stays `no ready bug or task` when the limit held nothing back. Grooming goes on as without a limit,
own-item grooms included. Nothing is recorded for a held-back item, and the peek gate must repeat the flag like every other.

**A tracker project's index is believed only once the poller has read its repo.** The server's cache is in memory and per repo, so after every restart
`/api/items` lists no rows for a project until that repo's first sync lands — and an empty list read as it stands is `nothing to do`. So `decide` also reads
`GET /api/trackers` and finds the project's row by `path`: no row, or a `null` `polledAt`, is `idle: tracker not polled yet: <repo>`; an `access` other than
`ok` is `idle: tracker <access>: <detail ?? repo>` (checked first, since a failed first sync leaves both); and a polled repo with not one row of any status for
this project is `idle: tracker cache holds no items for <repo> (polled <polledAt>)`. All three come before the busy check, lock nothing and record nothing; the
next tick is the retry. A future `until` in a usage hold that counts for this tick is `idle: held: Claude usage limit until <until>` (step 3c, #628): the later
of `<orchHome>/usage-hold-<accountUuid>.json` for the Claude account the tick runs on and `usage-hold.json`, which names no account and counts for all; a tick
that cannot tell its own account counts every file. It is read by `readUsageHoldTwin` (`tick-hold.mjs`) and taken after the breaker: a hold is the account's
wait, not this project's failure, so it records nothing either. The server's half is
one log line per repo per process, `tracker <repo>: cold sync <status> — <n> issues cached, <pages> page(s)`, at the end of its first successful sync, so an
empty cache can be told from one that filled and was emptied. `--dry-run` writes nothing, not even the lock; `--peek` is the scheduler's pre-spawn gate (no
lock, no stale-lock claim, no `state.json`, `last-decide.json` only on the final `idle`, exit `10` for `idle`/`busy`) and must repeat every `decide` flag the
job's prompt carries, in the same values.

**The breaker is `decide`'s step 3b.** After the lock step and before any API read, `decide` answers `idle`, reason `halted: N failures in a row (halt after M)
— reset on the board, Runs › Ticks`, once the streak of `state.json`'s `recent` reaches `haltAfter` (`$BM_TICK_FILE`, 1–10, default 3). A halt is never stored,
and only a person's Reset clears it; `released` (below) neither counts nor resets. The walk, the two `streakOf` copies and their pins, the
unreadable-`tick.json` case and `status`'s `breaker:` / `caps:` lines (`status --json` carries `breaker: { streak, haltAfter, halted, resetAt, settings }` and
`caps: { maxPlans, maxPrs, maxPoints, source }`) are in [rules/skills.md](../../.claude/rules/skills.md) and
[invariants.md](invariants.md#a-tick-halt-is-derived-from-the-records-and-the-reset-time-never-stored-and-only-a-persons-reset-clears-it).

**`released` is an environment failure, proved by the boot stamp.** On a tracker project a tick's lock records the `bootedAt` that `GET /api/health` answered;
when `record … failed` finds health down or a different `bootedAt`, the API restarted under the tick and the item is not at fault, so the tool stores `released`
(no hash, so the item is offered again) instead of `failed`. At most once in a row — a second is a `failed` with `environment twice: ` — and it neither counts
toward the breaker streak nor resets it.

**A tracker failure is published on the issue, so every machine skips it (#835).** `state.json` is per machine and a tracker queue is shared, so a failure
recorded only locally let every other machine's tick run the same failed item again. `record … failed` with a hash also POSTs a `<!-- bm:tick-outcome -->`
comment (`renderTickOutcome`, `tick-lib.mjs`: the marker, a fenced `{ v: 1, outcome, kind, hash?, reason, host, at }`, a line of prose) through
`/api/items/comment`; the server's poller keeps that comment's body (`keepsBody`), `parseTickOutcome` reads it (a trusted author, the marker on line 1), and `mapIssue` puts the
newest one on the row as `tickOutcome: { outcome, kind, hash?, at, host }`. `decide` runs `isSkipped` over it beside the local record — same hash rule, same
kind rule — and never copies it into `state.json`, so it never reaches the breaker. `forget` posts `forgotten` (no hash, so it skips nothing; the newer comment
wins) when the row's record is `failed`. The recovery of a killed tick publishes its `killed at timeout` the same way (#886), because the killed session never
reached `record`; it stays local when the API went away under that tick (the boot-stamp test above), since the item may not be at fault.
A refused publish from `record` warns and keeps the exit; a refused `forgotten` is exit 1. `host` is `BM_MACHINE_NAME`,
else `<user>@<host>`, `hostIdentity`'s rule, because the comment is public on a public repository.

**An execute needs a base that is a local branch (#886).** Execute cuts its worktree from the base, so with one that is missing — a clone whose
`refs/remotes/origin/HEAD` is unset and whose default branch is not `main`, or a mistyped `--base` — `decide` offers no execute and says `base <name> is not a
local branch — pass --base, or run git remote set-head origin -a`. Grooms still run, with that reason in their text; own-item grooms wait, as they do whenever
execute is capped.

**Unattended means a gate.** A groom a tick runs lands the plan in the same write as the `plan-review` mark (a label, or a `plan-review: true` frontmatter
line), and every gate that could execute the item refuses it with `this plan awaits review` until a person removes the mark — `backlog.mjs plan-review <id>
off`, or delete-and-commit on a files project. A tick's groom never promotes an idea, never rejects, never commits and never asks a question. Why:
[invariants.md](invariants.md#a-tick-does-one-unit-only-when-idle-and-never-executes-a-plan-that-awaits-review).

**Except a plan for an issue a repo writer filed.** The mark is written for a tracker item an outsider filed and on every files project. A tick's groom of a
tracker issue whose API row carries `filedByUs: true` (the server's `mapIssue`: author `OWNER`, or `MEMBER`/`COLLABORATOR` with write access, the test
`unvetted` uses, #595) writes none: `decide` prints `planReview: false` on the groom verdict and puts `--own-item` before the `[backlog-tick]` marker, and the
groom reference drops `--plan-review` on seeing it. The session never reads the author itself. Such a plan is executable at once, so its review moves to the PR
an execute opens — unless Settings' low-risk auto-merge is on: then the tick's execute carries `--low-risk-auto-merge`, and a diff the classifier calls low-risk
can merge with nobody reading the plan or the PR. That is the trust the setting already grants every executed plan, now reaching own plans one step earlier. Own
items are groomed only while execute is not capped; otherwise the groom half of an `idle` reason reads `own-item grooms wait while execute is capped`, and a
full `maxPlans` pile blocks every groom, own items included.

**A plan an outsider wrote is gated the same way, one rung earlier** (#341). A tracker bug or task whose issue author is neither `OWNER` nor a
`MEMBER`/`COLLABORATOR` with write access (#595) carries `unvetted` on its API item until a trusted groom's `body` write pins the body it wrote, and every gate
that reads `planReview` reads it too, with `filed from outside the repo — groom it to vet the plan`: `tick.mjs`'s `trackerExecuteCandidate` skips it,
`orchestrate.mjs`'s `unvettedGate` (a hand-kept copy of `UNVETTED_REASON`) turns it `ungroomed` (over `planReviewGate`, under `inReviewGate`), and
`backlog-execute` refuses an item whose `show --json` carries `item.unvetted`. Removing `plan-review` does not lift it, and a tick never grooms one — an
outsider's bug with Cause and Fix filled is already `groomed`, so it is a person's groom, or a trusted session's
([invariants.md](invariants.md#an-outsiders-tracker-issue-is-executable-only-while-its-body-matches-a-pin-a-groom-of-ours-wrote)).

**An item a run stopped for a person is left alone** by the same gates: `trackerExecuteCandidate` skips an item carrying `hold`, `orchestrate.mjs`'s `holdGate`
(a hand-kept copy of `HOLD_REASON`) turns a groomed one `ungroomed`, over `unvettedGate` and under `inReviewGate`, and `backlog-execute` refuses it, save on a
trigger carrying `--fix-rounds`, which was started to finish exactly such an item. A groom that finishes lifts a `needs-answers` hold and never a `parked` one
([invariants.md](invariants.md#an-item-a-run-stopped-for-a-person-is-held-until-the-user-clears-it)).

**State lives in `~/.backlog-manager/tick/<project-key>/`** (`$BM_TICK_HOME`): a `lock`, a `last-decide.json` (#367 — the caps the last `decide` that took the
lock, or answered `idle`, saw, for the board's plan-review reading; written without the lock and never read back) and a `state.json` recording each item the
tick failed on by content hash, so an item that cannot be done is skipped until it changes — by the same kind of unit, except that a failed groom holds back
execute too, because its plan may be one nobody reviewed; a person who has reviewed it runs `forget`. `decide` refuses a linked worktree; `record`, `status` and
`forget` follow one to its main checkout, because an execute's `--finish pr` leaves the session inside its own tree, and `record` exits `3` when the lock names
another id. The tool is self-contained and writes no git; its twins, and the guards that run them against their originals, are in
[rules/skills.md](../../.claude/rules/skills.md). A killed tick's lock is recovered by the next one, which clears only the groom `started:` its own stale lock
proves was its own ([invariants.md](invariants.md#the-only-started-marker-a-tick-clears-is-the-one-a-killed-tick-left)); the ownership rule is
[invariants.md](invariants.md#backlog-managertick-has-exactly-one-writer-and-the-tick-never-writes-run-state).

### `pr-resolve`

Spec: [2026-11-17-pr-conflict-resolve-design.md](../superpowers/specs/2026-11-17-pr-conflict-resolve-design.md). The board's Resolve conflicts on a conflicting
PR spawns `/backlog-manager:pr-resolve <owner>/<repo>#<N>` headless, in the repo's main checkout, on the default model and effort; a terminal can run the same
trigger. The session never asks. In a **detached** worktree at `origin/<head>` (`.worktrees/pr-resolve-<N>`) it runs `git merge --no-ff --no-commit
origin/<base>` and classifies every conflicted hunk as mechanical or judgment (worked examples: `skills/pr-resolve/references/classify.md`); one judgment hunk
aborts the whole resolve with nothing pushed. A mechanical resolution is proved with the project's own checks; a check that fails is re-run on the base in a
second detached tree (`.worktrees/pr-resolve-<N>-base`), and only a failure the merge added stops it. The merge is committed with paths staged one by one, never
`-A`, and pushed `git push origin HEAD:<head>`, never forced. Every exit after the lock removes the trees this session made, releases the lock, writes the
outcome file, posts one `gh pr comment` and ends on one of three lines — `pr-resolve: pushed`, `pr-resolve: up to date — nothing pushed`, `pr-resolve: stopped —
<one-line reason>`.

**State lives in `~/.backlog-manager/pr-resolve/`** (`$BM_PR_RESOLVE_HOME`): one outcome file per PR, `<owner>__<repo>__<N>.json` (`{ sessionId, outcome,
reason, fromSha, headSha, at }`), and one lock per PR under `locks/`. Every outcome write then prunes, best-effort, every other outcome file older than 30 days
(#747) — the board shows an outcome only while its PR sits at the head it names, so a month-old one is invisible, and without the prune the home only grew. The
lock mechanics (exclusive create, the 3-hour stale window, `--reclaim`, the `claimStaleLock` twin) are in [rules/skills.md](../../.claude/rules/skills.md), and
the claimer removes the trees the dead resolve left. The server reads both and writes neither
([invariants.md](invariants.md#backlog-managerpr-resolve-has-exactly-one-writer-and-the-server-only-reads-it)). Like execute's and
groom's `pr` modes, the skill commits and pushes outside an orchestrator run — into a PR's own head, never into a base
([invariants.md](invariants.md#backlog-orchestrate-is-the-only-skill-that-merges-into-a-base-execute-and-groom-commit-and-push-only-in-pr-mode-and-may-arm-github-auto-merge)).

### `backlog-resolve`

The board's **Resolve parked** on an ended run spawns `/backlog-manager:backlog-resolve --run <runId>` in the project's main checkout, headless and with remote
control on, because it has to ask questions; a terminal can run the same trigger. Only a tracker-backed project, only a run that ended (`done`, `failed`,
`aborted`) on this machine, one session per project at a time. It works in the order start, check, ask, finish, report.

**Which items, and whose record.** An item parked in several runs belongs to the newest of them, and to none once a later run finished it. That newest run often
did no work of its own — it parked the item again because the old worktree was in the way — so the reason, the loops, the branch, the refused calls and the last
review report come from the newest run that recorded a branch for it. `resolve-lib.mjs` holds these rules, and the server's copies are pinned to them.

**The check changes nothing.** `resolve.mjs check` prints, per item, its issue, its claim, what the run recorded and what `carry.mjs` says about its branch; the
skill adds the pull requests from `gh`. `SKILL.md` then places each item in one of seventeen rows, each with what happens and whether it asks. Rows that settle
an item (closed, a pull request already open, held by another session, already on the target, in the run's own open pull request, on a local target nobody
pushed) come first; then the ones that say the work cannot simply be brought over; then the spent fix loops. A claim the board itself started counts as held
however long it is silent, as in the orchestrator's `progressBlock`: a session that waits for an answer sends no heartbeat.

**Which work goes on, when an item has two branches.** `execute/<id>`, which an earlier press made, unless the parked branch got more since: a later run may have
gone on in the same worktree. The commit a first press makes names the tree it took over, uncommitted edits included, and `carry.mjs source` compares that with
what is parked now. Anything it cannot prove is `leftOut`, which becomes a question before the item counts as finished anywhere.

**One round of questions, before any work.** Items share a question only in the same row with the same offers, four questions to a call, the clean-up question
last. A question nobody answers gives up on the items of that call and of the calls not yet asked — `left`, "not answered" — and the others are finished.
Nothing is cleaned up without a yes. A refused call that could change something outside the item's worktree is always asked about, and only the main session
runs an approved one, once.

**One item at a time, each in its own subagent**, which reads `references/finish-item.md` and runs `backlog-execute <id> --finish pr --base <target>` with
`--fix-rounds` always, and `--continue-from` and `--open-with-findings` as the check and the answers say ([above](#the-eleven)). An answer without a flag
travels as a sentence beside the trigger. `<target>` is the run's `prTarget`, else its `base`. The subagent's last line — a pull request's URL, `held` or `left:
<why>` — is what the main session records. An item whose change is already on the target needs no session: the main session closes its issue with a comment that
names the commit.

**State lives in `~/.backlog-manager/resolve-parked/`** (`$BM_RESOLVE_PARKED_HOME`): per project, `<encodeURIComponent(main checkout)>/`, one progress file a
run, `<runId>.json` (`{ project, runId, sessionId, startedAt, updatedAt, questions, items }`, an item being `{ id, state, note, pr, loop, loops, at }`), and one
`lock`. The states are `checking`, `asks`, `working`, `pr-open`, `closed`, `held` and `left`. The lock follows `pr-resolve`'s rules — exclusive create, free
after 3 hours without a write, or when `--reclaim` names its session — and every progress write renews it, the subagent's included: it writes before every check
run, review and fix loop, so the longest silence is one of those. The run file is never written.

**Its own git writes are the clean-up alone**: `git worktree remove` without `--force` and `git branch -d`, for the worktrees and branches the person said yes
to. Everything else on git is `backlog-execute`'s, in its own worktree. It merges nothing.

**What a dashboard-started session may do (checked on 2026-12-27 with a session started by the board's own spawn request: headless, permission mode `auto`,
remote control on).** A subagent of the main session may start its own subagent: the inner one answered. A subagent has `Agent` and `Skill` and has no
`AskUserQuestion`, so only the main session can ask the user anything. A question of the main session reaches the dashboard, and the pick comes back as the
tool's ordinary answer. A question nobody answers in the dashboard's window (10 minutes unless its settings say otherwise) comes back as a refused call that
starts `Nobody answered this question on the dashboard in time.` and goes on `No option was chosen and nothing was approved. Do not ask it again now: do the
work that does not depend on it, then end your turn and say what still needs a decision.` After one such question the dashboard no longer holds the session's
next ones, until the user replies to it: each is refused at once. A dashboard that stops while a question waits ends it with `Tool permission request failed:
AbortError: Stream closed`. All of these mean the same thing: there is no answer. The two dashboard sentences are read from its source
(`server/lib/pending.ts`); the other results were seen in the session.

### `references/`

`skills/backlog-orchestrate/references/` holds the parts its `SKILL.md` deliberately does **not** carry inline, because a run re-reads its whole body on
every one of its several hundred turns: `recovery.md` (all of `--resume`/`--abort`, read in full before either), `rationale.md` (the measurements and the
incident stories behind the rules), `tracker.md` (the github-source path, read only when the committed `backlog/source.json` says `github`, on a fresh and on a
resumed run), and five failure paths a clean run never takes, each read on an observable trigger: `questions.md`, `stopping.md` (pause and stop),
`merge-failures.md`, `check-failures.md` and `usage-limit.md` (the Claude usage limit: `watch` exits `12`, `inspect` prints a `limit`, or `reconcile`
suggests `resume-after-limit`). The convention that keeps the body that way — a rule enters it as one statement, its story and its rare branches
go here — is [invariants.md](invariants.md#a-new-orchestrate-rule-enters-skillmd-as-one-statement-its-story-and-its-rare-branches-go-to-references); the body's
size is printed as a `t.diagnostic` line by every `pnpm run test:skills` run, as information and never as a budget.

`skills/backlog-retro/references/rationale.md` is the same idea: why a tool computes and a session labels, why the label set is closed, and the 2026-09-06
baseline the first record is measured against.

`backlog-execute` and `backlog-groom` keep the same split for the paths an ordinary session never takes: `skills/backlog-execute/references/pr-mode.md` (the
whole `--finish pr` flow), with `auto-merge.md` (arming and the wait, shared with groom) and `continue-from.md` (read only with `--continue-from`) beside it,
`skills/backlog-execute/references/backlog-tick.md` (the reasoning and stops behind a session dispatched under a `[backlog-tick]` marker),
`skills/backlog-groom/references/pr-mode.md` (groom's own `--finish pr` flow), `points.md` beside it (scoring a plan) and
`skills/backlog-groom/references/backlog-tick.md` (read in full, before `show`, by a groom carrying that marker).

`skills/pr-resolve/references/classify.md` (the worked examples of a mechanical and a judgment conflict, read in full at the classifying step every time — the
line between the two is that skill's main content) and `skills/jira/references/review.md` (how a Jira Execute Run with `review` on reviews its own commit before
the ticket moves or anything is pushed, read only when the prompt sends the session there) are each their skill's one reference.

`skills/backlog-resolve/references/finish-item.md` is read by a subagent, not by the session that runs the skill: the brief every parked item's own session
starts from, kept out of the main session's context.

`skills/backlog-review/references/procedure.md` is the other way round: not a rare branch of one skill but the one description of how any change is reviewed —
scope, dispatch every group in one message, merge, one coverage retry, a check of each new finding and `[risk]` clean claim, and the `--previous` re-review a
fix loop uses. `/backlog-review`, orchestrate's §7 and execute's `pr`-mode §7 each follow it with their own parameters, so the three reviews cannot drift apart.

The procedure waits for its agents inside the turn that dispatched them. Where Agent calls block, that is all. The desktop app returns each one as a background
launch and wakes the session once per finished agent, so there the procedure sends up to 24 waits of about 25 seconds in one message, each counting the files
that hold their `verdict:` or `check:` line. One long wait does not work: the first agent to report moves it to the background (tried 2026-12-28, Claude Code
2.1.354: a single long wait was moved out both times it was tried, ten short ones held the turn for 3.5 minutes).

What follows a review is each caller's own. `/backlog-review` offers to fix, then to re-review, at most two rounds. In a session that was auto-compacted twice
or more, both offers add a fresh session as an extra choice: the fix is handed over by the merged report's path, the re-review by nothing but the same command
in the same checkout, since the review state is stored per branch. The two rounds are counted across the sessions.

### `agents/`

The plugin's own agents, one file each, discovered from this root-level directory by Claude Code's own convention — no `.claude-plugin/plugin.json` declaration
needed. `backlog-reviewer.md` is the read-only reviewer `backlog-orchestrate` dispatches before every merge, `backlog-execute` before its `pr` mode opens a pull
request, and
`/backlog-review` on a person's own checkout; each dispatch is one group of the manifest `review.mjs scope` wrote, and its report grammar (`## Coverage`, a
quoted `anchor:` per finding, earlier findings marked `resolved` or `open`) is the one `review.mjs merge` parses. What its prompt encodes that the file does not
explain: prose-only drift keeps its severity only where an agent or tool acts on the stale text, and is otherwise a Minor tagged `drift: `, which
`/backlog-retro` totals as `totals.driftMinors` (#559). It reads the item's `## Plan` / `## Fix` first and its `## Outcome` last, for the contract-sweep,
red-proof, sibling-sweep (#909: owed only by an item with a `Sibling search:` line) and `Verify <n>:` lines (#627: one per `## Verify` item, a missing one
Important, a `fail` on a change offered as done Critical) — and, when the dispatch carries a `refused calls file`, for a claim that rests on a call the
session was refused and nothing else shows (Important) — so the
executor's own verdict cannot anchor the review; it quotes the plan line, as `plan: "…"`, in every unkept-promise finding, and files an observable behaviour
change the plan never asked for as a `[bug]` Minor tagged `unrequested: `, never Critical or Important on that ground. It looks for the repo's own rules in
`CLAUDE.md` and `.claude/CLAUDE.md` under any heading, since most registered repos have no `## Invariants` section: a broken invariant or hard limit is
Critical by default, a broken convention takes the severity of its effect, and `rules read: …` in the report says which files it found.
Two named lenses run inside its
correctness check — a silent-failure lens over every hunk, and a git-history lens (`git log -L` against the merge base, at most 5 hunks per group) over the
lines the change deletes or rewrites, looking for an undone fix (#568). A clean claim about a path that decides allow/deny, filters a set, or handles a default
or an empty set is tagged `[risk]`, at most 3 per group, so it gets checked like a finding; and a test-mutation lens asks of each rule a new or changed test
claims to pin whether a one-step mutation of the code would leave that test green (#799). `backlog-finding-checker.md` (Sonnet, read-only) is the procedure's
§4b: after `merge`, one checker per new code-located Critical or Important finding reads that one statement against `to` and writes `check: confirmed` or
`check: refuted` plus one line of evidence; a second `merge --checks` demotes every refuted finding to a Minor that keeps its record, drops it from the findings
`--previous` hands on, and lets the verdict approve once nothing else holds it at `fix` (#558). One checker per `[risk]` clean claim runs in the same pass, on
an `approve` as well as a `fix`, and a refuted claim becomes a new Important finding that holds the verdict at `fix` (#799). A checker that wrote nothing
readable leaves its finding confirmed and its claim standing. Both agents are published only because `PUBLISHED_PATHS` (`scripts/sync-plugin.mjs`) names
`agents` alongside `skills/`.

## Interfaces

- **The registry** — `backlog.mjs` upserts on `init`/`new` and removes on `unregister`; everything else in this repo only reads it.
- **Each project's store** — the skills are its only writers, one Markdown file per item.
- **The run file** — `orchestrate.mjs` writes it; the API reads it. The control file travels the other way, server → tool, as `settings/tick.json`,
  `settings/review.json` and `settings/headless.json` do; it alone is addressed to one run: one per project, holding either a PAUSE (stop at the next item
  boundary) or a STOP (end the run now, bug-39), never both.
- **The retro home** — `retro.mjs record` writes `~/.backlog-manager/retro/` (`$BM_RETRO_HOME`) and nothing else does, once per sweep and refusing to overwrite
  an existing record; `retro.mjs sweep` only reads it back for the deltas. Nothing in the server or the client reads it at all — a board view over the newest
  record is a separate design, once records exist.
- **The tick home** — `tick.mjs` writes `~/.backlog-manager/tick/` (`$BM_TICK_HOME`), one directory per project, and nothing else does; it reads the run-state
  directory, the registry and the project's items to say `busy`, and writes none of them. The server reads it, per request and never writes it — `GET
  /api/ticks` and the board's Runs › Ticks page ([api.md](api.md#tick--the-tick-breakers-board)); the one file the server writes for the breaker is
  `settings/tick.json`, which `decide` and `status` read.
- **The pr-resolve home** — `pr-resolve.mjs` writes `~/.backlog-manager/pr-resolve/` (`$BM_PR_RESOLVE_HOME`) and nothing else does: the outcome files and
  the per-PR locks. The server reads both, per request, and writes neither.
- **The resolve-parked home** — `resolve.mjs` writes `~/.backlog-manager/resolve-parked/` (`$BM_RESOLVE_PARKED_HOME`) and nothing else does: one progress file a
  run and one lock per project. The server reads both, per request, and writes neither.
- **The review home** — `review.mjs` writes `~/.backlog-manager/reviews/` (`$BM_REVIEW_HOME`) and nothing else does; only the next review of the same branch
  reads it. The server neither reads nor writes it.
- **The plugin install** — a run resolves its own skill files through the plugin-root path its skill text was loaded with,
  a copy of the pushed `HEAD`. Getting an edit there is
  [workflows/publishing.md](../workflows/publishing.md).

**Every command in a SKILL.md spells the plugin root `${CLAUDE_PLUGIN_ROOT}`, braces included.** Claude Code substitutes that exact braced form into a plugin
skill's text when it loads the skill, and exports no such variable to the Bash tool — so the bare `$CLAUDE_PLUGIN_ROOT` survives loading untouched, expands to
the empty string in the shell, and every `node` line becomes `node "/skills/…"`. Sessions noticed and fell back to guessing the plugin cache path by hand.
A file read with `Read` (the `references/` files, a SKILL.md re-read from the repo after a runner fix) is never substituted; `backlog-orchestrate` says what
to replace the placeholder with there, and those files spell it braced too, so there is one placeholder to recognise. Guarded by
`test/guards/skill-plugin-root.test.ts`, which refuses the bare spelling in every `.md` and `.mjs` under `skills/` — prose and usage headers included.

**Start orchestrator runs from the board, not by typing the trigger into a terminal** — the board spawns `claude -p`, and headless sessions were measured
flooring well below an interactive session's context.

## Invariants

The rules the tools enforce rather than the prose — the single-writer relationships, what `start`/`stop` may write into frontmatter, the worktree refusal, the
driver lease and the exit codes, the `runner-fix:` hoist, which merge failures park and which degrade to a branch — are in [invariants.md](invariants.md). Each
skill's own `SKILL.md` is the authority on how that skill behaves; this doc is the map, not a second copy of it.

<!-- docs-sync:
  sources:
    - skills
    - agents
  kind: subsystem
  verified: 15710a5146fcb6b6662b7fc6095232445cb5910f
-->
