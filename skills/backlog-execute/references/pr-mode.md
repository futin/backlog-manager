# backlog-execute — the `pr` finish mode

Read this file **in full, once**, when the trigger says `--finish pr` — before Pick an item. An `in-place` session (no `--finish`, or `--finish in-place`)
never opens it, and neither does a session under an `[orchestrator-run` marker: the run owns the worktree, the branch and every git step, so no finish mode is
read there.

In `pr` mode execute works the item in a worktree that holds this item's work and nothing else, and on verified success commits it, has
`backlog-manager:backlog-reviewer` review the commit, pushes the branch and opens one PR into the base — on a tracker project it pushes the branch right after
each commit, before the review, and still opens the PR only once the review approves (#834, §6). It never merges — a person (or GitHub) does that, and
`backlog-orchestrate` stays the only skill that merges into a base. With `--auto-merge` it arms GitHub auto-merge on that PR and waits for GitHub to merge it
(§8, last; `references/auto-merge.md`) — still GitHub's merge, never this skill's. It never asks "should I push / open a PR?": the trigger already answered
that, and asking is the exact step this mode exists to remove.

Numbered sections follow the flow in order. Everything SKILL.md says that this file does not replace still holds — the refusal gate, dispatch, verification,
the pre-review checks — and is done inside the tree §2 picks. A reference file is read with the Read tool and never has `${CLAUDE_PLUGIN_ROOT}` filled in:
replace it in any command copied from here with the absolute path SKILL.md's own commands show. `<root>`, `<tree>`, `<base>` and `<id>` are defined where
they are first used; in a tracker project `<id>` is the bare issue number (`31`, never `#31`).

## 1. Resolve the mode

Once, right after the trigger, before `show`, from the tree the session started in. SKILL.md's Finish mode section has already read `--finish pr` out of the
trigger and refused an unknown or doubled `--finish`; this section settles `<base>`.

- **`<base>` is the trigger's `--base <ref>`.** With no `--base`, it is the remote's default branch:

  ```bash
  git symbolic-ref --quiet --short refs/remotes/origin/HEAD
  ```

  It prints `origin/<branch>`: strip the `origin/` prefix, and `<branch>` is `<base>`. It prints nothing — no `origin`, or a clone that never recorded its
  `HEAD` — and `<base>` is `main`. A local git read, in a files and a tracker project alike: no `backlog.mjs` call, so it works with the stack down. Whatever
  the value, §2's first check is what proves a local `<base>` branch exists. That `<base>` is `<base>` everywhere below.
- **An unknown or doubled `--finish` never falls back to either mode:** a quiet `in-place` would skip the PR the person asked for, and a quiet `pr` would
  commit and push where nobody asked for it.
- **It is read once, from the trigger, and never re-read in the new worktree.**
- **State the mode in one line and ask nothing:** `finish mode: pr → PR into <base>`, followed by `, auto-merge` and `, fix` for each of those flags the
  trigger carries, or `, auto-merge if low-risk` for `--low-risk-auto-merge` — `finish mode: pr → PR into <base>, auto-merge, fix` with both. SKILL.md's
  Finish mode section has already refused a flag that arrived without the ones it needs (`--auto-merge` needs `--finish pr`; `--fix` needs both).
- **A board-dispatched prompt in `pr` mode ends with**
  ``Finish with `--finish pr --base <base>`: the skill commits, reviews, pushes and opens the PR into <base>, and never merges.``
  — the real base in place of `<base>`. That sentence is the trigger's flag, composed server-side from the launch sheet's pickers: its `--finish pr` is the
  same one signal a typed trigger carries, and its `--base` is `<base>`. A board prompt ending in `COMMIT_RULE`'s "commit … Do not push." sentence is an
  `in-place` launch, untouched by this file. Nothing else is a signal: generic commit or PR wording elsewhere in a prompt switches nothing.
- **With the sheet's Auto-merge and Fix if it fails ticked, it ends instead with**
  ``Finish with `--finish pr --base <base> --auto-merge --fix`: the skill commits, reviews, pushes, opens the PR into <base> and arms GitHub auto-merge if the repository allows it, then waits for GitHub to merge it, fixing failing checks and conflicts with <base> meanwhile; the skill never merges itself.``
  — and with Auto-merge alone, the same sentence without ` --fix` inside the backticks and without the ", fixing … meanwhile" clause. The flags count only
  inside the backticks, exactly like `--finish pr`; the prose after the colon describes `references/auto-merge.md` and is no signal of its own. "The skill
  never merges itself" holds: arming auto-merge asks GitHub to merge, and GitHub performs the merge into `<base>`.
- **With the sheet's "auto-merge if low-risk" pick, it ends instead with**
  ``Finish with `--finish pr --base <base> --low-risk-auto-merge`: the skill commits, reviews, pushes and opens the PR into <base>, then arms GitHub auto-merge and fixes failing checks and conflicts with <base> only if the PR's diff is docs-only, tests-only or a small patch; the skill never merges itself.``
  — the same flag-only-inside-the-backticks rule applies. It is `--auto-merge --fix` behind a classifier gate, not a different procedure.

## 2. Pick the tree

**With `--continue-from <branch>`, read `${CLAUDE_PLUGIN_ROOT}/skills/backlog-execute/references/continue-from.md` in full now** and pick the tree by it: it
replaces both paths below, the reuse one included, and measures against the fetched `origin/<base>` instead of local `<base>`. "Set the new tree up", the
cleanup rule and "Every command runs in that tree" hold there too. Without the flag, never read that file.

Before `show`, because `show` resolves the item from the cwd's tree and the item has to be read from the tree the work happens in. With no id in the trigger,
choose one first with `board` from the starting tree — a read — then pick the tree; `show` and everything after it run in that tree.

**First check, ahead of both paths below:** `git rev-parse --verify --quiet refs/heads/<base>` in the starting tree. No local `<base>` branch → stop and
say so, and do not fetch one into existence: the reuse check's `git rev-list --count <base>..HEAD` errors without it, and a new tree is cut from it.

### Reuse the tree you started in — only when every one of these holds

```bash
git rev-parse --path-format=absolute --git-dir --git-common-dir
git symbolic-ref --quiet --short HEAD
git status --porcelain
git rev-list --count <base>..HEAD
```

- It is a **linked worktree**: the first two paths differ. The main checkout is never reused, however clean it is.
- `HEAD` is on a **named branch** — `git symbolic-ref` printed one. A detached `HEAD` is never reused: there is no branch to commit onto, push, or open a PR
  from.
- That branch is not `<base>`. A tree checked out on `<base>` is never reused — the orchestrator's `_base-<base>` tree included — because committing there
  commits to the base, the one branch this mode never writes.
- That branch is not a `backlog/<…>` branch. That namespace is the orchestrator's: its leftover probe reads it, and a commit there turns a run's leftover into
  this session's work.
- `git status --porcelain` prints nothing — no modified, staged or untracked path.
- `git rev-list --count <base>..HEAD` prints `0` — no commits of its own, so everything a later commit carries is this item's work.

All of them → work right there, on its existing branch; `<tree>` is this tree's top level (`git rev-parse --show-toplevel`). If it is **behind** `<base>`
(`git rev-list --count HEAD..<base>` is not `0`), fast-forward it first with `git merge --ff-only <base>` — safe, because it is clean and has nothing of its
own — so the work runs on the current base and a groom committed after the tree was cut is visible.

Any one of them fails → cut a new tree, below. Never "clean up" a tree to make it qualify.

### Otherwise, cut a new one

`<root>` is the main working tree — `git worktree list --porcelain | sed -n '1s/^worktree //p'` — and the new tree is cut from **local** `<base>`, not
`origin/<base>`: local is where a freshly groomed item is committed, the same reason the orchestrator cuts from local base.

```bash
git -C <root> show-ref --verify --quiet refs/heads/execute/<id>
test -e <root>/.worktrees/execute-<id>
git -C <root> worktree add <root>/.worktrees/execute-<id> -b execute/<id> <base>
```

- **The branch `execute/<id>` or the path `.worktrees/execute-<id>` already exists → stop and say so. Never reuse it from here and never delete it** — it may
  hold an earlier session's work. (A person who wants that tree worked can start a session inside it; the reuse rule above then decides.) Only
  `--continue-from execute/<id>` lifts this, and only for that branch.
- The names are chosen so they never collide with the orchestrator's `.worktrees/<id>` / `backlog/<id>`, whose leftover probe parks an item that has either.
- `<tree>` is `<root>/.worktrees/execute-<id>`.

### Set the new tree up

The same setup the orchestrator gives its own trees (orchestrate SKILL.md §4, _Create the worktree_; `WORKTREE_EXCLUDES` in `orchestrate.mjs`).
`ensureExcludeLines` itself has no verb any tool exposes — its one caller is `orchestrate.mjs init` — so here it is prose:

1. **`.worktrees/` and `node_modules` go into the COMMON git dir's `info/exclude`**, each as a whole line, only when absent — never `.gitignore`, which is
   tracked, and never committed. `node_modules` is **bare**, no trailing slash: the tree gets a symlink, and a directory-only pattern cannot match one, so
   `git add -A` would commit the link as a blob.

   ```bash
   EXCL="$(git -C <root> rev-parse --path-format=absolute --git-common-dir)/info/exclude"
   mkdir -p "$(dirname "$EXCL")"; touch "$EXCL"
   [ -s "$EXCL" ] && [ -n "$(tail -c1 "$EXCL")" ] && echo >> "$EXCL"
   for p in '.worktrees/' 'node_modules'; do grep -qxF "$p" "$EXCL" || printf '%s\n' "$p" >> "$EXCL"; done
   ```

2. **Dependencies: a `node_modules` symlink to the main tree's directory** — set under "Every command runs in that tree" below, because a reused tree needs
   it as much as a new one.

   **Nothing else goes on that list** — not a shim, a scratch config, a build artifact. `info/exclude` lives in the common git dir, so a line added there
   also hides that path in the person's main checkout and in every other tree, and nothing ever takes it out again. A file this session writes into the tree
   only to make verification possible is deleted before §6's commit instead, and §6 stops on any untracked path it cannot attribute.

### A refusal before any work leaves nothing behind

If `show`, the refusal gate, the claim race at `start`, or any other stop before `start` succeeds ends the session after it cut a new tree, remove what it
cut — only the tree and the branch this session made, and only while the branch has no commits beyond `<base>`:

```bash
git -C <root> rev-list --count <base>..refs/heads/execute/<id>
git -C <root> worktree remove <root>/.worktrees/execute-<id>
git -C <root> branch -D execute/<id>
```

The first must print `0`, or nothing is removed. `worktree remove` runs without `--force`; if it refuses, leave both as they are. Either way the refusal message
says so — what was removed, or what was left and where. **A reused tree is never removed**, and its branch is never deleted: neither was this session's to
make. (A fast-forward §2 gave it stays; it moved the branch to a commit the base already has.)

### Every command runs in that tree

`cd <tree> && …` on every later command — `backlog.mjs`, tests, builds, git — never a `--root` flag, and never a path into another tree. `backlog.mjs` keeps
resolving its store from the cwd, so the `backlog.mjs`-writes clause of SKILL.md's "writes only under the repo root `show` resolved" is the one that holds: the
resolved root simply is `<tree>`. The three writes pr mode makes outside it are the ones this file instructs — the new tree and its `.git/worktrees/`
entry, the common `info/exclude`, and `<tmp>`.

**Dependencies, in a new tree and a reused one alike:** a `node_modules` symlink to the main tree's directory — the orchestrator's mechanism, "the
`node_modules` idiom" (`backlog-orchestrate/references/rationale.md` §4). A fresh checkout has none of its own, and the project's tests usually cannot run
without one. A guarded no-op when the link or the directory already exists, so it is safe to run on either path:

```bash
[ -d <root>/node_modules ] && [ ! -e <tree>/node_modules ] && ln -s <root>/node_modules <tree>/node_modules
```

(For a reused tree `<root>` is the main working tree, `git worktree list --porcelain | sed -n '1s/^worktree //p'`, as above.)

## 3. Pick an item, refusal gate, mark in progress, dispatch, verify — unchanged, plus the tracker takeover

All of it as SKILL.md says, inside `<tree>`. The "item absent from this tree → refuse" rule now also catches an item groomed but never committed — which is
correct: say to commit the groom first, then remove what §2 cut. An item carrying `inReview: true` is refused by the gate in either mode with
`a PR is open for this item`, naming the PR when it can.

**Tracker: take over a pushed `execute/<id>` after winning the claim.** Since #834 a tracker session pushes its branch right after every commit (§6), so a
session that died mid-review — a usage limit, a crash — leaves its work on the remote rather than as local commits on one machine. The session that wins the
item next (the dead one's claim went stale and `start` retired it) continues from that branch instead of redoing the item: #828 lost ~3.46M billable tokens
redoing work another machine had already done. Run this right after `start <id>` succeeds and before dispatch, and only when the project is a tracker AND the
tree is a **new** tree §2 cut on `execute/<id>`. A reused tree is never taken over: its branch has another name, so no other machine could have pushed to it,
and there is nothing on the remote to find.

**With `--continue-from` this whole check is skipped**, steps 1 to 3 and their fail-closed stops alike: the caller already chose the branch to continue, and
`references/continue-from.md` reads the remote itself. That file sends the session back to step 4 below.

1. Read the remote for the branch (make `<tmp>` first, the way §5 does — every failure below writes its reason there):

   ```bash
   git -C <tree> ls-remote --exit-code --heads origin refs/heads/execute/<id>
   ```

   - Exit `2` — no such branch: today's flow, nothing else changes.
   - Exit `0` — a pushed branch exists: take it over, below.
   - Any other exit (no network, an auth failure) — fail closed. The remote this session must later push to cannot be read, and guessing "no branch" would
     redo work that may be sitting there. Write the reason to `<tmp>/outcome.md`,
     `comment <id> --body <tmp>/outcome.md`, plain `stop <id>`, remove what §2 cut by
     its rule in "A refusal before any work leaves nothing behind" (the branch still has no commits beyond `<base>`), and end with a `failed:` line.
2. Fetch it with the remote's `<base>`, and prove it was cut from THIS `<base>` before merging anything:

   ```bash
   git -C <tree> fetch origin <base> execute/<id>
   git -C <tree> rev-list origin/execute/<id> --not <base> origin/<base> \
     | while read c; do git -C <tree> log -1 --format=%B "$c" | grep -qxF 'Execute-Base: <base>' || echo "$c"; done
   ```

   Every commit this flow makes on `execute/<id>` carries an `Execute-Base: <base>` line (§6, each fix round, the takeover merge below), so the second
   command prints nothing for a branch cut from this `<base>`. It prints the sha of each commit without that exact line — which is every commit another base
   has beyond this one when the dead session ran with another `--base` (a tick on `develop`, this one on `main`), and any commit this flow did not make.
   Merging that would ride another base's work into this PR, reviewed as this item's change and perhaps auto-merged. So any sha printed fails closed, the way
   step 1's unreadable remote does: the reason and the printed shas to `<tmp>/outcome.md`, `comment`, plain `stop <id>`, §2's cleanup, a `failed:` line. A
   branch pushed before the line existed is refused the same way — a person decides what it is. The line is read from each commit's whole message, never
   through git's trailer parsing: git reads trailers from the last paragraph only, and a `Co-Authored-By:` paragraph a session appends after it would hide it and
   refuse every legitimate takeover. The fetch updates `origin/<base>` and `origin/execute/<id>` (a configured remote's default refspec does), and the range
   excludes `origin/<base>` as well as `<base>` because a tick never pulls: on a machine whose `<base>` trails the remote's, `<base>..origin/execute/<id>`
   would hold the base's own newer commits, none with the line, and refuse for the wrong reason.

   Then prove this tree's `<base>` holds the point the pushed branch was cut from:

   ```bash
   git -C <tree> merge-base --is-ancestor "$(git -C <tree> merge-base origin/<base> origin/execute/<id>)" <base>
   ```

   Exit `1` means this machine's `<base>` is behind the dead session's: merging would carry the base's newer commits into this branch, and §7's review —
   which diffs from `merge-base(<base>, HEAD)` — would review them as this item's change. Fail closed the same way, with the reason
   `<base> is behind origin/<base> — pull <base> in the main checkout`: the tick records it as the environment's fault, and a person pulls and runs
   `tick.mjs forget`. Then merge, with §6's subject so a merge commit never becomes the PR's title (§8 takes the title from `HEAD`'s subject, and git's
   default `Merge branch …` fails a PR-title rule such as this repo's `ci / pr-title`):

   ```bash
   git -C <tree> merge -m "<subject>" -m "Execute-Base: <base>" --no-edit origin/execute/<id>
   ```

   `<subject>` is the subject §6 would write for this item. A fast-forward makes no merge commit and `HEAD` is the dead session's own §6-shaped commit. The
   tree sat at `<base>` with nothing of its own, so the result is the pushed work plus the current base, and a later push of it is a fast-forward of the
   remote branch — never a force.
3. A merge conflict: read the conflicting paths first (`git -C <tree> diff --name-only --diff-filter=U`), then `git -C <tree> merge --abort`. Never resolve it
   here — that is a person's call on two pieces of work, not a mechanical step. Write the branch and those paths to `<tmp>/outcome.md` (made as in step 1),
   `comment <id> --body <tmp>/outcome.md`, plain `stop <id>`, remove what §2 cut
   (after the abort the branch is back at `<base>`, so the cleanup's `rev-list --count` rule still holds), and end with a `failed:` line.
4. Merged: run the item's verification exactly as SKILL.md defines it — the plan's verification commands, `## Done when`'s fenced commands, `## Verify`.
   Nothing the dead session claimed is trusted: its Outcome was a local temp file and is gone with it.
   - Green → skip dispatch. §5 writes the Outcome as usual, its first line `Continued from origin/execute/<id> at <sha>`, the sha `origin/execute/<id>` held when fetched. §6 commits only if
     the tree has changes (normally none) and pushes whatever the merge added — a merge commit; a fast-forward adds nothing — and §7 runs its own full
     review (`mode: full`, the review counter from `1`, the fix rounds from `0`).
   - Red → dispatch as usual, the work starting from this branch: check each plan step against what the branch already holds and do only what is missing or
     broken. The Outcome's first line is the same `Continued from …` line, and the rest of the flow is unchanged.
5. The final message and the PR body's Outcome each carry that one line, the branch and the sha the session continued from.

A taking-over session that stops for good leaves the branch for the next one in turn, and the loop is bounded elsewhere: a tick records the stop `failed` and
publishes it on the issue (#836), so other machines' ticks skip the item until its content changes.

**Tracker: heartbeat across everything below.** A claim reads stale after 15 minutes without one, and a review loop easily crosses that. Run
`heartbeat <id>` before §6's commit, before every reviewer dispatch, right after every verdict, and before every push (§6's, each fix round's and §8's). A
refused heartbeat means another
session has taken the item: stop right there — commit nothing more, push nothing — and report the branch and the tree. Nothing is lost at either point:
before §6 the work sits uncommitted in `<tree>`, after it the work is committed on the branch.

The reviewer dispatch in §7 is one message of parallel reviewer calls — one per group, the review as long as its slowest group — plus at most one coverage
retry message after `merge`, and no heartbeat lands while either runs. That is accepted: the claim only goes stale (contestable), it is never
released, and the reviewer is bounded. Do not split the dispatch to squeeze one in.

## 4. Verification fails

SKILL.md's failure path, nothing more: **no commit, no push, no PR.** The tree is left exactly as it is for the person to look at, and the final message names
the worktree path and the branch.

With `--fix-rounds <n>` and a round left, a red check is a fix round instead (§7), and this section is where the session lands once none is left. A commit
`--continue-from` made before the checks ran stays on the local branch; it is not pushed.

## 5. Verification passes — archive (files) or hold (tracker)

- **Files project:** SKILL.md's archive step, unchanged — `## Outcome` appended, `stop <id> --keep-started`, `move <id> done`. Those writes land in `<tree>`
  and so in the commit; the item reaches `done/` on `<base>` only when the PR merges.
- **Tracker project: nothing is archived here, and there is no `move` at any point.** The issue closes when the PR merges (`Closes #<n>`, §8). Write the whole
  `## Outcome` — contract-sweep, red-proof, sibling-sweep (when owed) and `Verify` lines included — to `<tmp>/outcome.md`. **The claim is held**, heartbeats
  continuing, through §6-§8; the comment and the release come at the end of §8.

**`<tmp>` is this session's own temp directory**, made here in either mode, and every temp file below goes inside it:

```bash
T="$(node -p 'require("os").tmpdir()')/backlog-execute"; mkdir -p "$T"
mktemp -d "$T/<id>-XXXXXX"
```

The path `mktemp` prints is `<tmp>`. It is one directory per session because ids are not unique across projects — `#12` and `task-12` recur in every repo —
and two pr-mode sessions sharing a name would overwrite each other's Outcome, snapshot, review report and PR body. It is outside every repository on purpose,
so `git add -A` can never commit a file this flow writes there.

## 6. Commit

```bash
cd <tree> && git status --short
cd <tree> && git add -A && git commit -m "<subject>" -m "<id>: <one sentence from the Outcome>" -m "Execute-Base: <base>"
```

The `Execute-Base: <base>` line goes on every commit this flow makes on the branch, fix rounds included, exactly as written and on a line of its own: it is
how §3's takeover proves a pushed branch was cut from the base it is about to merge into, and the line costs nothing on a files project. An attribution
paragraph (`Co-Authored-By: …`) may follow it — §3 reads the whole message, not git's trailer block, so nothing after the line can hide it.

**Tracker project: push right after the commit, before §7.** Then, still in `<tree>`:

```bash
cd <tree> && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" heartbeat <id>
cd <tree> && git push -u origin <branch>
```

A claim goes stale after 15 minutes without a heartbeat, and a review loop easily outlasts a session that dies inside it (a usage limit, a crash); the machine
that then takes the item continues from this pushed branch (§3's takeover) instead of redoing it from scratch, which is what #828's run did (#834). A files
project pushes nothing before §8: no other machine can claim its item, so there is no one to hand the branch to, and its order stays commit → review → push.
The PR still waits for §7's `approve` either way. A push the remote rejects, or one the permission layer denies, follows §8's "When a step is refused": no
PR has been opened, so it is §7's release. Never force, in any spelling — `--force`, `--force-with-lease`, `-f`, a `+` refspec: a rejected push here is how a
session that lost its claim finds out (§3), and forcing would overwrite the work of the session that won it.

`git add -A` is safe here for the reason it is safe in the orchestrator's tree: §2 guarantees the tree holds this item's work and nothing else. Read
`git status --short` first anyway, and make every path in it this item's work: delete a file this session wrote only for verification, and **stop on any
untracked path that cannot be told apart from the work** (a build artifact the project does not ignore, a file another hand left). Stopping commits nothing
and never adds the path to `info/exclude` (§2): the final message lists each such path with the tree and the branch, and a tracker item is released in §7's
shape. `add -A` runs in `<tree>` only — never in a tree §2 did not pick.

**One conventional commit.** Subject: a bug is `fix:`, a task is `feat:`, an optional lowercase `(scope)`, then the item's title — one line. Where the
target repo has a PR-title rule (this repo's `ci / pr-title`; look in `.github/workflows/` and any contributing guide), the subject satisfies it, because it
becomes the PR's title in §8.

## 7. Review

**Review through `skills/backlog-review/references/procedure.md`, and never describe the dispatch yourself** — read that file in full before this session's
first review (a reference file, so replace `${CLAUDE_PLUGIN_ROOT}` in its commands as above), and follow it with these parameters:

- `tree` — `<tree>`
- `base` — `<base>`. Every diff the review takes is measured against it.
- `item` — files: the item's absolute path inside `<tree>` (`show <id>` prints it, now under `done/`). Tracker: `<tmp>/item.md`, which this session writes —
  the issue body (`show <id> --json`, its `body`) followed by the contents of `<tmp>/outcome.md` — beside the report.
- `mode` — `full`: a gate reviews the commit's whole diff, never an increment since an earlier review.
- `report` — `<tmp>/review-<k>.md`, `<k>` counting reviews from `1`; `group report pattern` — `<tmp>/review-<k>.g<n>.md`; `manifest path` —
  `<tmp>/review-<k>.manifest.json`. Outside the repo, so the commit can never carry them.
- `config` — the `--review-*` flags SKILL.md's Finish mode section read, exactly as typed; with none, nothing, and `scope` reads `review.json`.
- `outcome` — `present`: §5 wrote the Outcome before this commit.

The procedure hands back `merge`'s stdout — one JSON line, then one `<path>:<line> — <Severity>: <text>` line per Critical/Important finding — and the merged
report path. That stdout is the review's whole result: never read a report into context, and never re-derive the verdict from one. Wait for every reviewer
inside the same turn, and never end a turn waiting on one: a board-dispatched session is `claude -p` and exits when its turn ends.

- **`"verdict":"approve"`** → §8.
- **`merge` prints `"verdict":"incomplete"` after the procedure's one coverage retry, or `scope` prints `"files":0`** → **open no PR.** An incomplete review
  proved nothing about the files in `uncovered`, nor — when `itemChecks` is `missing` — about whether the change does what the item asked, and an empty diff
  means the commit holds no change to publish. Report it the way §4 reports a failure: what is uncovered, that nobody checked the change against the item (or
  that the diff is empty), the report path, the tree and the branch. Tracker: comment and release as the "open no PR" paragraph below does.
- **`scope` or `merge` exits `1`, so the procedure hands back its stderr line instead of a verdict** (a bad `--review-*` flag, an unreadable manifest, a git
  failure) → **open no PR.** No verdict is not an `approve`, and a review dispatched outside the procedure to stand in for it is not one either. Report it
  the way §4 reports a failure: the line the procedure handed back, the tree and the branch. Tracker: comment and release as the "open no PR" paragraph
  below does.
- **`"verdict":"fix"`** → a fix round, below.

**`"verdict":"fix"` → a fix round, at most two.** Fix exactly the Critical/Important lines `merge`'s stdout printed — never a Minor in a fix round. A
Minor's fix touches a file whose group may already have approved, `scope --previous` re-runs every group a fix touched, and that re-review is the cost #834
measured: groups re-reviewed for wording fixes cost #828's fix round ~199k billable tokens. Minors never enter this session's context (procedure.md §3);
§8 forwards them to the person in the PR body. Run the pre-review checks over what the fix changed; **re-run the
Outcome's verification commands** and append a `### Fix loop <n>` record — what changed and their real output — under `## Outcome` (files: the item file in
`<tree>`; tracker: `<tmp>/outcome.md`, rewriting `<tmp>/item.md` from it). Commit again in `<tree>` (`git add -A`, a conventional subject naming the
round, the same `Execute-Base: <base>` line as §6). On a tracker project push that commit before the re-review, for §6's reason — `heartbeat <id>`, then `cd <tree> && git push origin <branch>` (the
upstream §6 set), a rejected or denied push handled as §6 says; a files project's fix commits stay local until §8. Then review again with the next `<k>` through the procedure's re-review branch: `scope --previous <the latest manifest>`
(`<tmp>/review-<k-1>.manifest.json`), dispatch only the groups it marks `rerun`, and pass the others' latest reports to `merge` as `--carried`.

**With `--fix-rounds <n>` the limit is `<n>` instead of two, and it is one count for red checks and review findings, starting at zero in this session.** The
item's checks coming out red takes a round when one is left — after a build, after a fix, and on work `--continue-from` brought over, whose first run is already
one; the first build of an item nothing was brought over for is not. A `fix` verdict takes the next number. Say `fix loop <k> of <n>` as each round starts, fix
what the checks or the findings show, append the `### Fix loop <k>` record, and run the checks again. Red with no round left opens no PR: before §6's commit
that is §4, after it the stop below. Never a second count, and never a round beyond `<n>`. Without `--fix-rounds` nothing in this paragraph applies: red before
the review is §4 at once, and two is the limit.

**With `--open-with-findings`, a `"verdict":"fix"` with every check green goes to §8 instead** of ending here: the person who started this has said yes to a PR
with known findings and to no more loops, so `--fix-rounds 0` is always beside it. Green means the item's checks passed on the commit that was reviewed. Red
checks still open nothing, and an incomplete review, or no verdict at all, still opens nothing: the yes was to findings somebody has read, not to a change
nobody could check.

When verification is red after a fix (commit nothing more), or the review after the last fix round — the second, or `--fix-rounds`' `<n>`th — still says `fix` →
**open no PR**, `--open-with-findings` aside. Report it the way §4 reports a failure: what failed, the findings, the report paths, the tree and the branch, and
the §8 commands for the person who decides the findings are wrong.

"Open no PR", in each of the three stops above, means: no `gh pr create`, no `review <id> on`, and no further push. A files project has pushed nothing. A
tracker project's branch is already on the remote — §6's push and every fix round's — and it stays there for the next session to continue from (§3's
takeover). Tracker: before posting, make `<tmp>/outcome.md` say what the next session inherits — the pushed branch, `origin/execute/<id>` (or the reused
tree's `origin/<branch>`), and every open Critical/Important finding line from the last `merge` stdout, copied verbatim — and the reason it stopped. Then
post it with `comment <id> --body <tmp>/outcome.md` and release with a plain `stop <id>`. No `in-review` label: no PR exists for it to point at, and the label
would keep the next session off the very branch it is meant to continue.

## 8. Push, open the PR, hand a tracker item to the label

```bash
cd <tree> && git push -u origin <branch>
cd <tree> && gh pr create --base <base> --title "$(git log -1 --format=%s)" --body-file <tmp>/pr.md
```

`<branch>` is the tree's branch — `execute/<id>`, or the reused tree's own. On a tracker project §6 and every fix round already pushed it, so this push
(after its `heartbeat <id>`) normally reports it up to date — run it anyway, as the check that nothing was left behind. **Never force-push**, in any
spelling. A push the remote rejects stops here and is reported with git's own words — nothing after it runs except the tracker release in §7's shape
(comment, plain `stop`), because no PR exists for a label to guard; what a tracker project pushed earlier stays on the remote for the next session.

The PR body, written to `<tmp>/pr.md`:

- first, a `## What's new` section: one to three lines in the target app's user terms saying what someone using it can now do — no file paths, flags or
  function names — or `None — <reason>` on its own line when the change has nothing user-visible. The commit is `feat:` or `fix:`, so the PR cuts a
  release and this section is its release note; a repo whose CI passes release-kit's `require-notes: true` fails `ci / pr-title` while it is missing or
  empty, which would leave an auto-merge PR waiting forever. Where the target repo's `.github/pull_request_template.md` carries its own guide in that
  section's comment, follow it. The section ends at the next `## ` heading, so everything below goes under a `## Outcome` heading;
- only when `--open-with-findings` let a `fix` verdict through: a `## Open findings` section above `## Outcome`, holding every open Critical and Important line
  the last `merge` stdout printed, each as `- **<Severity>** <path>:<line> — <text>`. A finding that is not in the list the caller handed over under
  `Findings already seen:` is marked `new` at the end of its line: the review ran fresh, and the person's yes was to the ones they had read. The same defect
  on a moved line is the same finding. With no list handed over, every line is marked;
- with `--continue-from`: the Outcome's first line, `Continued from <branch> at <sha>`, and each conflict the session resolved, the file and how;
- the Outcome summary — what was done, the verification command and the lines of its output that show it passing, the `Contract sweep:` and `Red proof:`
  lines, the `Sibling sweep:` line when the Outcome carries one, and the `Verify <n>:` lines (or `Verify: none on item`);
- the review verdict, the number of fix rounds, and the one-line summary of every Critical/Important finding the rounds fixed — never a local report path;
- when the final `merge` stdout's `minor` is greater than `0`: a `## Minor findings (not fixed)` section holding the merged report's `## Minor` entries inside
  `<details><summary><n> Minor findings</summary>` … `</details>`, `<n>` that count. A fix round fixes no Minor (§7), so this is how they reach the person.
  Copy them by shell, never by reading the report into context (procedure.md §3), with `<report>` the merged report path the last review handed back:

  ```bash
  { printf '## Minor findings (not fixed)\n\n<details><summary>%s Minor findings</summary>\n\n' <n>
    sed -n '/^## Minor$/,/^## /{/^## /d;p;}' <report>
    printf '\n</details>\n\n'; } >> <tmp>/pr.md
  ```

  `minor` `0` → no section;
- tracker only: `Closes #<n>` when `<base>` is the repository's default branch, otherwise `Refs #<n>` — GitHub only auto-closes from a PR into the default
  branch. The default branch is `git symbolic-ref --quiet --short refs/remotes/origin/HEAD` with its `origin/` prefix stripped (it prints `origin/main`,
  which never equals a `<base>` of `main`; §1's `<base>` fallback strips it the same way), else
  `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`.
- last, after every bullet above, the origin stamp: `node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" pr-stamp >> <tmp>/pr.md`.
  It appends one HTML comment (invisible when rendered) carrying only this session's id and `BM_MACHINE_NAME`, which is how the board's PR card links back
  to the session that opened the PR. Any non-zero exit: open the PR unstamped.

**No `gh`, not authenticated, or not a GitHub remote** → the branch is still pushed; the final message says the PR was not opened and why, and gives the exact
`gh pr create` command above to run by hand.

**Tracker, after a successful push — whether or not the PR opened — in this order:**

```bash
cd <tree> && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" review <id> on
cd <tree> && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" comment <id> --body <tmp>/outcome.md
cd <tree> && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" stop <id> --keep-started
```

The claim covered the work, the review and every earlier push (§6's and each fix round's); the `in-review` label takes over after this last push, so no gate —
an orchestrator run on any machine, the board's Run — executes the item again while its PR is open. `--keep-started` is inert in tracker mode; it is the
archive spelling. **A failed label write undoes nothing** — the comment and the release still run — and the final message says the guard is missing, with the
`review <id> on` command.

### When a step is refused

- **The permission layer refuses a `git add`, `git commit`, `git push` or `gh` call** (a denial, as opposed to a rejection by the remote): stop the git and
  `gh` steps right there. Never retry it another way — another command, a wrapper shell, the API. Whatever is done stays done (a local commit stays
  committed). **A denial stops only those steps; a tracker item's `backlog.mjs` steps still run, in the shape the push decides.** Before §8's push succeeded —
  a denied `add`, `commit` or `push`, at §6, in a fix round or here — that is §7's release: the reason it stopped goes into `<tmp>/outcome.md`, then `comment <id> --body <tmp>/outcome.md`
  and a plain `stop <id>`. After one — a denied `gh` — it is §8's sequence, `review <id> on`, `comment`, `stop <id> --keep-started`, exactly as when `gh` is
  missing. The final message lists the exact remaining git and `gh` commands, in order, to run by hand — and, when the push is among them, `review <id> on`
  right after it, because nothing guards pushed work until the label is on. The board's spawn permissions are not this skill's to change.
- **The remote rejects the push:** stop and report; never force (above).
- **`gh` is missing or not authenticated:** report the command (above).

### Last, with `--low-risk-auto-merge`: classify, then arm or leave the PR open

Only when the trigger carries `--low-risk-auto-merge` and **not** `--auto-merge` (beside `--auto-merge` the flag is redundant: the explicit flag wins
and the classifier never runs), and only once the PR is open and — tracker — the `review <id> on`, `comment` and `stop <id> --keep-started` sequence
above has run, so no claim is held. **No PR opened:** do not run the classifier; print `low-risk: not checked — no PR`, then
`auto-merge: not armed — no PR`. Otherwise run the classifier in `<tree>`, after the push, with `<base>` the same base §1 chose:

```bash
cd <tree> && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-execute/tools/low-risk.mjs" --base <base>
```

It prints one JSON line, `{ lowRisk, category, reason, files, lines }`, and exits 0 for either verdict — a git failure inside it is a `lowRisk: false` verdict
whose `reason` is git's error. Exit 2 is a usage error, and any other non-zero exit is a failure of the tool itself. Run it **once**: never again after a fix
round, because a fix commit changes the diff and a second verdict would not be the one the session armed on.

- **`lowRisk: true`** — print `low-risk: <category> (<files> files, <lines> lines) — arming auto-merge`, then read
  `${CLAUDE_PLUGIN_ROOT}/skills/backlog-execute/references/auto-merge.md` in full and run it now, in `<tree>`, with `<pr>` the number of the PR this section
  opened, **exactly as if the trigger had carried `--auto-merge --fix`**: arm, wait, fix. It is the same procedure with the same bounds, and it still never
  merges itself.
- **`lowRisk: false`** — print `low-risk: no — <reason> — PR left open for review`, skip `auto-merge.md`, and finish as a plain `--finish pr` run:
  the PR is open, nothing is armed, and the final message carries no `auto-merge:` line.
- **The permission layer denies the `node … low-risk.mjs` call** — never retry it another way. Print
  `low-risk: not checked — classifier call denied — PR left open for review` and finish as above.
- **The tool exits non-zero, or its stdout is not one JSON line with a boolean `lowRisk`** — print
  `low-risk: not checked — classifier failed: <first line of its stderr, or "bad output"> — PR left open for review` and finish as above.

Every doubt resolves to "not low-risk, PR left open": arming is the only thing the classifier can unlock, so a failure of the classifier unlocks nothing.

### Last, with `--auto-merge`: arm it and wait

Only when the trigger carries `--auto-merge`, and only once the PR is open and — tracker — the `review <id> on`, `comment` and `stop <id> --keep-started`
sequence above has run — whether or not the label write succeeded, since a failed one is already reported and undoes nothing — so no claim is held: read
`${CLAUDE_PLUGIN_ROOT}/skills/backlog-execute/references/auto-merge.md` in full and run it now, in `<tree>`, with `<pr>` the number of the PR this section
opened. It arms GitHub auto-merge if the repository allows it, waits for GitHub to merge, and with `--fix` repairs failing checks and conflicts with `<base>`
meanwhile; it never merges itself.

No PR opened — `gh` missing or unauthenticated, a refused or rejected step anywhere above — means there is nothing to arm: skip that file, and the final
message's auto-merge line says `auto-merge: not armed — no PR`. Under `--low-risk-auto-merge` the classifier is not run either, and the final message's
`low-risk:` line says `low-risk: not checked — no PR`, with the `auto-merge: not armed — no PR` line after it.

## 9. Leave the tree, and the final message

The worktree stays where it is: the PR may need follow-up fixes there. The final message carries:

- **with `--low-risk-auto-merge` (and no `--auto-merge`):** the one `low-risk:` line §8 printed, **above** the PR URL. The PR URL stays the message's last line
  whatever else the message carries, because `backlog-tick` records an execute `ok` only when the message ends with it;
- the PR URL — or the exact `gh pr create` command and why it was not run;
- the branch and the absolute worktree path;
- **with `--continue-from`:** `Continued from <branch> at <sha>`, and the conflicts resolved on the way;
- **with `--open-with-findings`, when it let a `fix` verdict through:** how many open findings the PR carries, and how many of them are marked `new`;
- **tracker:** that `in-review` is on `#<n>` and comes off by itself when the PR merges and closes the issue; that a PR closed without merging leaves it on an
  open issue, removed with `backlog.mjs review <n> off`; with `Refs #<n>`, that the guard stops blocking by itself once the latest closed referencing PR merged into the
  default branch and none is open (the board derives it; the label stays), and that the issue must still be closed by hand when the work is complete. If the
  label write failed: that the guard is missing, and the command to add it;
- **files:** "merge this PR" — until it merges the item is still in `open/` on `<base>`. **In a new tree** (§2), this branch and worktree are what keep it from
  running again: an orchestrator run and the board's launch sheet both refuse it with `an execute branch or worktree already holds this item`, and if the PR
  closes without merging, deleting the branch and the worktree frees the item. **In a reused tree** neither name exists, so nothing guards the item: say that an
  orchestrator run or a click on Run would execute it again until the PR merges. Not printed when the auto-merge wait saw the PR merge;
- **with `--auto-merge`, a low-risk verdict that armed it, or `--low-risk-auto-merge` with no PR:** the one `auto-merge:` outcome line and every
  fix commit (`<short sha> <subject>`, or `fix commits: none`), as `references/auto-merge.md` §4 lists them. A merged PR with `Closes #<n>` closed
  the issue and took `in-review` with it, so the tracker line above becomes "merged and closed"; with `Refs #<n>` the hand steps above still apply.

## Where each rule comes from

The design spec (`docs/superpowers/specs/2026-10-21-execute-pr-mode-design.md`) records the decisions this file follows:

- **Decision 5, reuse a clean worktree** — a linked worktree with no uncommitted change and no commits beyond the base is reused on its own branch; anything
  else gets a new tree from the base (§2).
- **Decision 6, review before push** — the reviewer reviews the committed diff, Critical/Important findings are fixed in a bounded loop, and the PR body
  summarises the verdict (§7, §8). Since #834 a tracker project pushes before the review — after each commit, so a session that dies mid-review leaves its
  work on the remote for the next one (§3, §6) — the PR still waits for an `approve`, and a fix round fixes no Minor; the PR body forwards them instead.
- **Decision 7, verification fails** — nothing committed, nothing pushed, no PR; the tree is left and named (§4).
- **Decision 8, the tracker issue closes when the PR merges** — no archive, the claim held through review and push, then comment and release, no `move` (§5,
  §8).
- **Decision 9, the `in-review` label guards a tracker item while its PR is open** — added after §8's push, read by every gate, removed by the merge
  or by the person (§3, §8, §9); since #411 also lifted, without a write, once the latest closed referencing PR merged into the default branch and none is open.

And the calls the spec made itself: the mode is read once and never re-read in the new tree (§1); commands reach the tree by `cd`, never a new flag (§2); a
permission denial stops only the git and `gh` steps — a tracker item's `backlog.mjs` steps still run — and hands over the remaining commands (§8); the
reviewer is used as-is, with its report outside the repo and only one-line
summaries in the PR body (§7, §8); a tree behind the base is fast-forwarded (§2); a new tree's names are `execute/<id>` and `.worktrees/execute-<id>` (§2);
at most two fix rounds, mirroring the orchestrator's loop (§7); `Refs #<n>` for a non-default base (§8); and the worktree is left in place (§9).

`--auto-merge` and `--fix` come from `docs/superpowers/specs/2026-10-24-groom-pr-and-auto-merge-design.md`: legal only beside `--finish pr` (and `--fix`
only beside `--auto-merge`), refused rather than dropped (§1, SKILL.md's Finish mode); run after the tracker guard is on and the claim released (§8, last);
the procedure, its bounds and its rulings live in `references/auto-merge.md`, shared with `backlog-groom`'s pr mode.

`--low-risk-auto-merge` comes from `docs/superpowers/specs/2026-11-24-execute-low-risk-auto-merge-design.md`: the same legality as `--auto-merge`
(only beside `--finish pr`, refused rather than dropped), a classifier verdict in place of the person's tick, and every failure of the classifier
resolving to a PR left open (§8, last).

`--continue-from`, `--fix-rounds` and `--open-with-findings` are `backlog-resolve`'s ([skills.md](../../../docs/subsystems/skills.md)): legal only beside
`--finish pr` on a tracker project, refused by name otherwise (SKILL.md's Finish mode), and each loosens one rule of this file for the session that carries it —
the stop on an existing `execute/<id>` (§2), the two rounds (§7), no PR on a `fix` verdict (§7).
