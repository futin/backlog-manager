# `--continue-from <branch>` — start from parked work

Read this file in full only when the trigger carries `--continue-from`, after `pr-mode.md` and before Pick an item. It is the first press or a later press on
an item an orchestrator run gave up on: `backlog-resolve` types the flag for the person who pressed **Resolve parked**, and a person can type it too. It
replaces `pr-mode.md` §2 — which tree, cut from what — and §3's takeover check; everything it does not mention holds as `pr-mode.md` says it.

**`<base-commit>` is what this session measures against.** Fetch first, and read it once, right after the fetch:

```bash
git -C <root> fetch origin <base>
git -C <root> rev-parse --verify origin/<base>^{commit}
```

`<root>` is the main working tree, as in §2. Use that commit, never local `<base>`, wherever §2's cleanup rule, §3 and §7 measure against `<base>` — the `base`
the review gets is this sha. `<base>` stays the branch's name in the mode line, in `Execute-Base: <base>`, in `gh pr create --base` and in §8's `Closes` rule.
Local `<base>` is neither read nor moved, so §2's check that a local one exists is skipped: right after a run's pull request merges on GitHub, the local base
lacks the very code the item was built on. A fetch that fails stops the session with git's own words, before anything is made.

**The refusal gate stays as it is, `in-review` included.** The flag lifts no gate: whoever wants an item with a closed pull request continued takes the label
off first. The claim is taken by `start <id>` as always, and lost the same way.

## Which conflicts this session may resolve

One rule for both ways on, and it is `pr-resolve`'s, not this file's: read step 5 of `${CLAUDE_PLUGIN_ROOT}/skills/pr-resolve/SKILL.md` and
`${CLAUDE_PLUGIN_ROOT}/skills/pr-resolve/references/classify.md` in full before touching a conflicted file. List the paths with
`git -C <tree> diff --name-only --diff-filter=U` and classify every hunk before resolving any. A path with no markers in it is a conflict too: one side
deleted the file and the other changed it.

- **Every hunk mechanical** → resolve them all, the lockfile case included, and keep a list — the file, and how — for the pull request.
- **One hunk that is not, or that this session is not sure about** → resolve nothing. The way on that hit it says how the tree is put back.

A stop here, or at any later point in this file once the claim is held, **ends the session with the paths**: write the reason and each path to
`<tmp>/outcome.md` (made as in §5), `comment <id> --body <tmp>/outcome.md`, plain `stop <id>`, and end with a `failed:` line naming them. No pull request is
opened, and nothing is pushed.

## From `backlog/<id>`

The first press: the branch an orchestrator run parked. Its change comes over as one commit on today's base; its history does not.

1. **`execute/<id>` already exists, here or on origin → stop and say so.** An earlier attempt made it, and that is the branch to continue. It may not hold
   everything the parked branch has by now; `carry.mjs source <id> --base <base>` answers that in `leftOut`, and what then is the person's decision. A path
   `<root>/.worktrees/execute-<id>` that exists stops the session too. All three are reads, before anything is made:

   ```bash
   git -C <root> show-ref --verify --quiet refs/heads/execute/<id>
   git -C <root> ls-remote --exit-code --heads origin refs/heads/execute/<id>
   test -e <root>/.worktrees/execute-<id>
   ```

   `ls-remote` exits `2` for no such branch. Any other failure of it stops the session: a remote that cannot be read is not a remote without the branch.
2. Cut the tree from the fetched base, never local `<base>`, and set it up as §2 does (the two `info/exclude` lines, the `node_modules` link):

   ```bash
   git -C <root> worktree add <root>/.worktrees/execute-<id> -b execute/<id> origin/<base>
   ```

3. `show <id>`, the refusal gate and `start <id>`, in that tree, as SKILL.md says. A refusal here falls under §2's "A refusal before any work leaves nothing
   behind", counted from `<base-commit>`.
4. Bring the change in — the parked commits and whatever was never committed there, as one staged change:

   ```bash
   cd <tree> && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-execute/tools/carry.mjs" apply <id> --from backlog/<id> --base <base> --into <tree>
   ```

   It prints one JSON line; its `head` is the `<sha>` every `Continued from` line below carries, and its `tree` the `<tree>` of step 5.
   - Exit `0` → staged, no conflict.
   - Exit `4` → staged, with conflicts: the section above. When one is not mechanical, put the tree back and remove it before ending with the paths —
     `git -C <tree> reset --merge`, then §2's cleanup. Nothing is lost: the tree held a copy, and the work is still on `backlog/<id>`. The tree must go,
     because an empty `execute/<id>` left behind would read as an earlier attempt the next time.
   - Exit `5` → refused, nothing changed, and `why` says why. Any other exit, or a call the permission layer denies → the same: remove what step 2 cut, and end
     with that reason in place of the paths. Never bring the change over another way.
5. Make it **one commit**, §6's shape, before any check runs:

   ```bash
   cd <tree> && git add -A && git commit -m "<subject>" -m "<id>: continued from backlog/<id> at <sha>, tree <tree>" -m "Execute-Base: <base>"
   ```

   Both lines are read by a program, so write them exactly so: `Execute-Base: <base>` lets a later takeover on another machine accept the branch (§3), and the
   `continued from` line lets a later press tell what was parked then from work the parked branch got since.
6. Then §3 step 4: run the item's checks on it — green skips the build and goes to a full review; red continues the work from here, each plan step checked
   against what the branch already holds. With `--fix-rounds`, §7 says what a red check costs. The push comes where §6 puts it, whether or not anything was
   added to this commit.

**The parked worktree, its index and its branch are never changed**, here or anywhere below: no checkout, no commit, no stash, no cleanup in it. It may hold the
only copy of somebody's work, and removing it is the person's decision, made elsewhere.

## From `execute/<id>`

A later press, or work another session of this skill left. **Never cut, never squash**: the branch goes on as it is, in its own tree.

1. Read the remote's copy, then prove it before anything uses it:

   ```bash
   git -C <root> ls-remote --exit-code --heads origin refs/heads/execute/<id>
   git -C <root> fetch origin execute/<id>
   ```

   Exit `2` from the first → there is none, and the local branch is the whole story. Any other failure stops the session. When there is one and it holds commits
   the local branch lacks, run §3's `Execute-Base:` proof over exactly those, `rev-list origin/execute/<id> --not refs/heads/execute/<id> origin/<base>`
   (without `refs/heads/execute/<id>` when there is no local branch): one commit without the line stops the session with its sha.
2. Local and remote, where neither contains the other → stop and name both shas, before the claim: which of the two to continue is a question for whoever typed
   the flag. Judge it on the two tips as they are now, before step 4 commits anything. The one thing that answers it is the sentence
   `Merge both copies of execute/<id>.` among the words that came with the trigger: go on, and step 5's first merge joins them.
3. The tree is `<root>/.worktrees/execute-<id>`: use it, or add it again when it is gone, then set it up as §2 does.

   ```bash
   git -C <root> worktree add <root>/.worktrees/execute-<id> execute/<id>
   git -C <root> worktree add <root>/.worktrees/execute-<id> -b execute/<id> origin/execute/<id>
   ```

   The first when the local branch exists, the second when only the remote has it. A tree whose directory was deleted by hand is still listed, marked
   `prunable`, and needs `worktree add -f`. The branch checked out at any other path, or that path holding anything else → stop and say so: that tree is a
   person's. So does a tree in the middle of a merge or a rebase.
4. `show <id>`, the refusal gate and `start <id>`, in that tree. Note the branch's tip now: it is the `<sha>` every `Continued from` line carries.
   **Commit what lies uncommitted there first**, in §6's shape and under §6's rule about a path that cannot be told apart from the work — the tree is this
   flow's own, and what lies in it is what an earlier session had not committed when it stopped.
5. Bring in what the remote has beyond the local branch, then the fetched base:

   ```bash
   cd <tree> && git merge -m "<subject>" -m "Execute-Base: <base>" --no-edit origin/execute/<id>
   cd <tree> && git merge -m "<subject>" -m "Execute-Base: <base>" --no-edit origin/<base>
   ```

   `<subject>` is §6's, so a merge commit can still title the pull request. This is this flow's own merge, not §3's takeover merge, which brings a pushed branch
   into a new tree and never resolves a conflict. A conflict here goes by the section above: resolved when every hunk is mechanical, then committed with
   the same two `-m` paragraphs (never `--no-edit`, which would keep git's `# Conflicts:` lines in the message); otherwise `git -C <tree> merge --abort`, which
   ends the session with the paths. The tree and the branch stay, with what step 4 committed.
6. Then §3 step 4, as above.

## What the PR and the last message say

- The Outcome's first line — and so the pull request's body — is `Continued from <branch> at <sha>`, and the final message carries the same line.
- Every conflict this session resolved, one line each: the file, and how.
- What was parked stays where it is: name the parked branch, and that nothing in it was changed.
