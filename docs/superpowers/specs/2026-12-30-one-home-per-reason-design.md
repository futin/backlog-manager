# One home per reason — design for cutting the reference docs

Date: 2026-12-30. Status: draft, awaiting approval. Counts are from `main` at `6df4c017`, words by `wc -w`.

## Intent

The user wants the docs cut to the sections worth keeping up to date: "What is not really useful, no reason to keep it up to date, everything can be understood
from code." audit-manager did this on 2026-12-11 (futin/audit-manager#186), claude-agents-dashboard on 2026-12-30 (its spec: `2026-12-30-docs-cut-design.md`, 44
subsystem docs and 142,700 words down to 24 and 39,700). This applies the same decision here.

What the docs cost today:

| Docs | Words |
|---|---|
| `docs/subsystems/invariants.md` | 127,000 |
| the other six subsystem docs | 70,000 |
| `.claude/DESIGN.md` | 51,000 |
| `.claude/rules/` (13 files) | 41,000 |
| `README.md`, `docs/workflows/`, `docs/overview.md`, `CLAUDE.md` | 20,000 |

- 188 of the 234 commits since 2026-11-15 that touch code also touch these docs. 9 of the 13 tracked docs are stale by their stamps anyway.
- Rule files are read into a session's context when it reads a file under their `paths:`. `board.md` alone is 7,100 words, for any file under `client/src/`.

This repo differs from the other two: the problem is less prose that describes code than **one reason written several times**. "Escape has one owner" stands in
`invariants.md` (2,200 words), in `rules/board.md` and in the header of `client/src/hooks/useDialogEscape.ts`. All three name the ten dialogs and tell how the
count grew from three, and `test/guards/dialog-count-docs.test.ts` fails when one of them lags. The code holds about 760,000 words of comments, so for many
rules the reason is already at the line it protects. Only two sections were compared closely, so how many is not known; the move pass finds out.

Issue #828 tried docs-sync's trim here. It left `invariants.md` out, and five docs ended with raised caps (`invariants.md` at 7,000 lines against 300). The trim
rule keeps every "why" word for word and may edit only the doc, so a repeated reason and a rule's history both survive it.

## The rule

A passage stays in a doc when it holds at least one of:

1. **Contract** — the shape of something that crosses a boundary the code on one side does not show.
2. **Decision** — why something is the way it is: the failure it prevents, the alternative rejected, the measurement a constant rests on.
3. **Operational fact** — what someone must do or know to run, release, recover or configure the system.

and passes both of these:

4. **It is not already said where it is enforced.** A reason the comment at the enforcing code gives, or a test's name and header give, is a restatement in
   a doc.
5. **It is today's reason, not the road to it.** Which change added which case, what a count used to be and which phase built what belong to git. The failure
   that made the rule stays, in one sentence, with its issue number.

**Where a reason lives** follows from how many programs it binds:

- **One place in the code enforces it** → a comment there. No section in `invariants.md`.
- **It binds two or more programs** (skill CLIs, the server, the client, a spawned session, another machine, GitHub), so no single file can carry it → a section
  in `invariants.md`.

## Goals

- `invariants.md` holds only cross-program rules, each stated as it is today.
- A rule-file bullet says what to do and names the file that enforces it, and stops there.
- No reason lost: each one found only in a cut passage has a new home before the passage goes.
- A doc path or a section named in code cannot go dead without a test failing.
- docs-sync's own trim rule includes tests 4 and 5, so the docs do not grow back.

## Non-goals

- Behaviour changes. Code edits are comments, doc paths, and the tests that pin doc text.
- `docs/superpowers/`, `docs/guides/`, `audits/` and `backlog/`, beyond repairing links into what was cut.
- The prose of `skills/*/SKILL.md` and `references/`: it is product, read by sessions at run time.
- Shortening existing code comments. A comment that turns out to be false is corrected; one that is merely long stays.
- Splitting `invariants.md`. The decision of 2026-09-12 that it stays one document holds.

## Anti-goals

- **Losing a reason to reach a number.** Every size here is soft.
- **Pasting sections into code.** A moved reason is one to three lines at the line it protects. The code is already 20% to 60% comment lines.

## Approaches

| Approach | Trade-off |
|---|---|
| **One home per reason (picked by the user, 2026-12-30)** | Ends the repetition, so an edit touches one place. Several PRs, and the tests that pin doc text change |
| audit-manager's cut: only formats, setup, CI and security stay | Least upkeep; the most reasons to move at once, so the likeliest to lose some |
| Shorten in place: every section kept, cut to a paragraph | Safest; each rule keeps three copies to hold in step |

## Design

### 1. The move pass, before every cut

For each passage to be cut, list its contracts, decisions and operational facts, and find where each one already lives: a test that would fail, a comment at the
enforcing code, or a kept doc. One without a home gets one, in this order of preference: a short comment at the enforcing code, then a line in the kept doc.

- **Check each claim against the code before moving it.** A false description is dropped and listed. A false **rule** ("never X") may mean the code broke it: it
  is filed with `/backlog-capture`, with the doc's text and the code's `file:line`, and the PR names the item.
- **The PR carries the move table:** fact, home (`file:line`, test or doc), and `already there` / `moved` / `dropped: false` / `filed #N`. A reviewer checks
  that table, since a lost reason does not show in a diff that only deletes. A table too long for a PR body (GitHub's limit is 65,536 characters) goes into PR
  comments.

### 2. `invariants.md`: 110 sections to about 47

The grouping below was made from headings, sizes and the files each section names, not from a full read. The full read decides; a section that turns out to be
in the wrong group moves to the other one, and the PR says so.

**Stays, rewritten to today's reason** (about 47 sections, 70,600 words now; soft target 12,000 in all):

- *Files with one writer:* `registry.json`, the run file, the usage-limit hold, `retro/`, `tick/`, `pr-resolve/`, `tick.json`, the dashboards setting, the Jira
  settings.
- *The run and its controls:* pause, stop, the two merge sections, `git revert -m 1`, merge mode, `merged`/`branched`, PR mode, question mode, `runner-fix:`, a
  board-started run, the watchdog, session cost, remote runs.
- *Backlog vocabulary and the skills:* what a tick does, `started:`/`phase:`, `refactors/`, publishing `skills/`, dispatch derives the action, the source
  marker, path-scoped rules in a worktree, `backlog.mjs` in a tracker project, `import`.
- *The tracker:* the GitHub token, a repo whose sync is off, the five caches, no item files, the claim protocol, the `bm:` marker, an outsider's pin, a held
  item, `orchestrator:queued`, the driver's claim.
- *Server-wide:* the state store, a store read that gates a write, the `uncommitted` flag, no synchronous git, no git writes.

Every rule that `CLAUDE.md` states with a `Why:` link is in this group, because the link needs a target. One of them is a part of a section that otherwise goes:
*Where a test file sits decides which runner executes it*, under *`pnpm test` is the union of both runners*. That part stays as a section of its own with its
heading's wording.

**Goes to the code** (about 63 sections, 56,400 words): the client's rules (Escape, the pollers, settings pages, the launch sheet's pickers, dispatch blocks,
queue wait, the rail), the dispatch and resume internals, the Jira and GitLab module rules, the item-write routes, the test-runner and fixture rules, the
skill-tool exit and timeout rules, the security headers, and the section that records why the file is one document (its decision becomes one line in the file's
opening).

A section title that stays keeps its wording, so its anchor holds. A link to a section that goes is removed or pointed at the enforcing file, wherever it is.

### 3. `.claude/rules/`: short instructions

A bullet is its headline, what to do or never do, and the file that enforces it. Its `Why:` link stays only when the section stays. The guard already holds a
bullet without a link to 80 words (`UNLINKED_WORD_CAP`); a linked bullet gets a cap too, 120 words, added to `claude-rules.test.ts` in the last PR that touches
rules. Soft target: 41,000 words to about 12,000. `paths:` lines do not change.

The rule in `CLAUDE.md` that says a rule file "is the one home of its rules' mechanism — never the reasoning" is reworded: the mechanism's home is the code, the
rule file says what to obey, and the reason is at the code or, for a cross-program rule, in `invariants.md`. The *Rule files* and *Invariants* intros say the
same.

### 4. The other subsystem docs and the overview

- **`api.md`** keeps the routes that something outside this repo's client calls (the skill CLIs, Lookout's widgets, another board), with their request, response
  and refusals; the stores and what each document holds; env keys; which modules may call out. Routes only the client calls are read from the controllers.
- **`board.md`** keeps the deep-link addresses other apps open and which settings are per device. The page-by-page description goes. If what is left is under
  about 300 words, it moves into `overview.md` and the file is deleted.
- **`jira.md`** keeps the credentials, the calls to Jira with the facts that were probed, the stored shapes, the routes `jira.mjs` calls and the rules of a Jira
  session. The file-by-file list and both client chapters go.
- **`skills.md`** keeps the CLIs' exit codes and the files they write, and what each skill may touch. **`gitlab.md`** and **`releases.md`** lose their client
  halves.
- **`overview.md`** keeps the map and what no single file says about the data plane; *The API*, *The client* and *The skills* become one line each.

Soft target for these six docs: 70,000 words to about 25,000. `README.md` and the workflow docs are setup and commands; they only get link repairs and take in a
fact that moves there.

### 5. `.claude/DESIGN.md`, last

It keeps the tokens, type, spacing, reusable patterns, motion, and for each screen the decision with the alternative it beat. What a component or its CSS
already shows (sizes, colours, order of parts, copy) goes. §8.9 Jira (20,800 words), §8.4 Runs and §8.11 pull requests hold two thirds of the file and lose the
most.

**Section numbers do not change**, and a section that empties keeps its heading with one line. Code, tests and docs cite a `§8.x` about 880 times. Sections 1 to
7 describe the dashboard this language came from; they stay untouched, since the dashboard's file is their source.

### 6. Guards

- **New: doc paths in code.** `test/guards/doc-paths.test.ts`, after the dashboard's suite of that name, in Jest. It fails when `server/`, `client/`, `shared/`,
  `skills/`, `scripts/`, `agents/`, `test/`, `CLAUDE.md` or `.claude/` names a file under `docs/subsystems/` or `docs/workflows/`, `docs/overview.md`, a
  `.claude/rules/` file or `.claude/DESIGN.md` that does not exist, or a section of one (`#anchor`, `§name`, `DESIGN.md §8.9.1`) that does not. Globs, templates
  and made-up fixture paths are skipped or listed as exceptions with a reason. It also checks the anchors in links between the reference docs. A reference that
  is already wrong is fixed in the PR that adds it.
- **`dialog-count-docs.test.ts` goes.** It keeps three copies of a count in step, and there will be one. Its one check on code, the hook's own comment, goes
  with it; `dialog-escape.test.tsx` tests the behaviour.
- **Other tests that read doc text** (the skill suites that pin a sentence of `invariants.md` or `skills.md`, `tracker-labels.test.ts`, the DESIGN readers) are
  checked one at a time. A test that pins a kept contract stays and follows the new wording. A test that only pins a copy goes with the copy, and the PR lists
  it.

### 7. docs-sync

One PR in audit-manager, independent of the ones here:

- `references/trim.md` gains tests 4 and 5 above. Its "keep verbatim" line becomes: keep contracts verbatim; keep a decision's reason, not its history.
- Its "edit only the doc" step stays for unattended runs. An attended run may move a reason to a comment at the enforcing code, with the user's yes.
- The `docs` section of `skills/audit/references/dimensions.md` states the three tests a second time, for the auditors. It gains tests 4 and 5
  in the same PR, or an audit would not flag what the trim removes. That repo changes the file only with a spec, so its PR carries a short one.

Here, `docs/.docs-sync.yml` loses the raised caps, except where a doc is still over 300 lines after the cut with only earning content; that needs the user's own
reason. `remote-machine.md` and the PR template get their missing entries, which clears the two layout violations the checker reports today. The older copy of
the skill in `~/claude-global` is already being retired on branches there and is not part of this.

## Order

| PR | Holds |
|---|---|
| 1 | `doc-paths.test.ts` and the references it finds broken, the reworded rule in `CLAUDE.md`, the missing `.docs-sync.yml` entries |
| 2 | Client rules: `invariants.md` sections, `rules/board.md`, `board.md`; `dialog-count-docs.test.ts` goes |
| 3 | Dispatch, watchdog, items, security: sections, their rule files, `api.md` |
| 4 | Jira and GitLab: sections, their rule files, `jira.md`, `gitlab.md` |
| 5 | Skills, tick, scripts, tests: sections, their rule files, `skills.md`, `releases.md` |
| 6 | Orchestrator and tracker: the kept sections rewritten, their rule files; the 120-word cap; the rest of `overview.md` |
| 7 | `.claude/DESIGN.md` |
| 8 | After 7 merges: every kept doc read in full is restamped, the raised caps go |

- A PR takes a kept section when its rule file does, so no section waits on another PR. A PR too large to review is split by rule file.
- PRs 2 to 7 run one after another, because they share `invariants.md` and `CLAUDE.md`. No board run should be live in this repo while one of them is open: a
  run's items edit the same docs. The old branches `backlog/863`, `866`, `879`, `882` and `883` also hold edits to `invariants.md`; their issues are closed, so
  they are leftovers and block nothing.
- Stamps wait for PR 8: `main` merges by squash, which orphans a stamp set on a branch.
- Titles are `docs:` or `test:`, so none cuts a release. A comment moved into `skills/` reaches the installed plugin at the next `pnpm run plugin:sync`; nothing
  depends on it.
- The user merges each PR or turns on auto-merge for it.

## Verification

- Every PR: `pnpm run typecheck`, the guards that read docs, and the suites that name a changed doc; CI runs the rest.
- PRs 2 to 7: a script compares each changed source file with its base, comments left out, and finds no difference outside test files.
- PRs 2 to 7: one fresh reviewer gets the deleted text and the move table, opens every row, and looks for a reason that is in neither the table nor a kept doc.
- PR 8: docs-sync reports no dead link, no layout violation and no stale doc; the word counts are printed beside the ones above.

What this cannot prove is that no reason was lost. The table and the reviewer lower the risk, and git keeps every deleted section.

## Decided by the user

- One home per reason, over the two other approaches (2026-12-30).
- `.claude/DESIGN.md` is part of the cut, as the last content PR (2026-12-30).

## My calls, to correct

- The line between `invariants.md` and the code is "does it bind more than one program".
- The history of a rule goes to git; only the failure that made it stays.
- Rule files are cut in the same PR as their sections, though the user named only docs, since they are the second copy.
- `CLAUDE.md`'s headlines stay as they are. They are the floor every session pays for, and they already carry no mechanism.
- Long code comments are left alone.
- The 120-word cap on a linked rule bullet, and every target size.

## Left to the builder

The wording of moved comments, the cut inside each kept section, how the guard reads paths, and where a PR is split.
