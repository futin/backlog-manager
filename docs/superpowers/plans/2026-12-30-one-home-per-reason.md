# One home per reason — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut this repo's reference docs so that each documented reason has one home, as seven stacked local branches that can be pushed and merged in order.

**Architecture:** Branch 1 adds a guard that fails on a dead doc path or section, so the cuts after it cannot leave one behind. Branches 2 to 6 each take a
group of rule files together with the `invariants.md` sections those rule files cite and the subsystem doc of the same area. Branch 7 cuts `.claude/DESIGN.md`.
Every cut is preceded by the move pass below, which records a home for every fact that leaves a doc.

**Tech Stack:** Markdown, Jest (`test/`), `node --test` (`skills/*/tools`, `scripts/`), TypeScript, the docs-sync checker.

**Spec:** `docs/superpowers/specs/2026-12-30-one-home-per-reason-design.md`. Read its sections *The rule*, *Anti-goals* and *Design* before any task.

**This plan names behaviour, facts and exact test cases, not literal code or literal doc text.** The implementer writes both and may disagree with a placement
below: the spec's rule decides, and the disagreement goes into the task report. This overrides the writing-plans default of assertions as code.

## Global Constraints

- **No reason is lost to reach a number.** Every size below is soft. The spec's rule decides; a fact with no home gets one before its passage goes.
- Source edits are comments, doc paths, and the tests that pin doc text. No behaviour change. `code-unchanged.mjs` proves it (below).
- Text new or rewritten is wrapped at 160 columns. Untouched text is not reflowed. Commit bodies are wrapped at 72.
- A moved reason is a comment of one to three lines at the line it protects. A longer one is allowed when three lines would drop part of the reason; its row
  says so.
- Code and lasting docs never cite `docs/superpowers/` in new text. Existing citations stay.
- An existing long comment is left alone. A comment found false is corrected.
- A kept section keeps its title word for word, so its anchor holds. Its `###` subsections go; a link to one is pointed at the parent section. In a rule file it
  is dropped instead when another rule file links the parent, because `claude-rules.test.ts` allows one home per anchor.
- Every rule keeps its headline, byte-equal, in the rule file that has it today. `paths:` lines do not change. A rule file stays bullets only.
- Not touched, beyond repairing a link: `docs/superpowers/`, `docs/guides/`, `audits/`, `backlog/`, the prose of `skills/*/SKILL.md` and `skills/*/references/`,
  `agents/backlog-reviewer.md`, DESIGN.md sections 1 to 7.
- Nothing leaves the machine: no push, no PR, no issue, no comment. **`/backlog-capture` opens a GitHub issue here, so it is not run.** A rule the code breaks
  is written up in `to-file.md` instead (below).
- Never the whole `pnpm test`. Run the suites a change touches. Suites that do not depend on each other run in parallel in one call, in the foreground.
- Commits name their files; never `git add -A`. Every commit ends with the `Co-Authored-By:` line of the session that wrote it.
- Never open `.env` or `secrets/`.

## Review Focus

1. A reason that stood only in the deleted text and is in no table row. A reader years later should still find why. Pinned by step 5 of the move pass
   (`lost-tokens.mjs`) and by the reviewer's own reading of the deleted text.
2. A "comment" moved into a template string or a prompt, which changes what a spawned session is told. Pinned by `code-unchanged.mjs` in every task.
3. A docs-only PR that breaks a section named in code and stays green, because CI picks suites by path. Pinned by the `ci-scope` cases of Task 1.
4. A doc reference wrapped over two comment lines, or one inside `.claude/worktrees/`, read wrongly by the guard. Pinned by Task 1's fixture cases.
5. A test that pinned a contract sentence and was deleted as "only a copy". Pinned by step 6: every changed or deleted assertion is a row of the table.

## Working files (gitignored, never committed)

Everything is under `.superpowers/docs-cut/`:

- `tools/sections.mjs <doc> [ref]` lists headings with line range, words and anchor; `--show <anchor>` prints one section; `--cites <anchor>` lists who cites
  it. Read `invariants.md` only through `--show`: the file is 763 KB.
- `tools/code-unchanged.mjs <base>` compares every changed source file with `<base>`, comments left out, and prints each one whose code differs.
- `tools/lost-tokens.mjs <base> [doc…]` prints issue numbers, `bug-`/`task-` ids and measured numbers of the deleted lines that now stand nowhere in the tree.
- `pr-<N>/table-<task>.md` is the move table, `pr-<N>/body.md` the filled PR body, `pr-<N>/to-file.md` the rules the code breaks.

`<base>` is always the branch before the current one: `main` for branch 1, `docs/one-home-1-guard` for branch 2, and so on.

## The move pass (every cutting task runs these steps)

1. **Read** the passages of the task in full, one section at a time, and the rule-file bullets that belong to them.
2. **List** the contracts, decisions and operational facts of each passage. History (which change added which case, what a count used to be) and description of
   what the code visibly does are not facts of this kind; they are named in one closing line per section, `left to git: …`.
3. **Find the home** of each fact: a test that would fail (`file` and test name), a comment at the enforcing code (`file:line`), or a kept doc. Open the line; a
   grep hit is not a home until the reason is read there. **Check the claim against the code** while there. A false description is dropped. A false rule ("never
   X", and the code does X) goes to `to-file.md` with the doc's text, the code's `file:line` and a proposed title.
4. **Give a home** to each fact without one, in this order: a short comment at the enforcing code; the header of the guard suite, for hand-kept copies; one line
   in the subsystem doc of that module. Then cut the passage, or rewrite the section when it stays: what the rule is today, the contract, the failure that made
   it with its issue number. Then cut the rule-file bullet to its headline, what to do or never do, and the enforcing file, with the `Why:` link only when the
   section stays. An unlinked bullet is at most 80 words, a linked one at most 120.
5. **Repair every link** to a section that went (`--cites`), in docs, rules and code. Run `lost-tokens.mjs`; each token it prints is either in a `left to git`
   line or gets a home.
6. **Tests that read doc text** (list below) are looked at one at a time: a pin on a kept contract follows the new wording, a pin on a copy goes with the copy.
   Each changed or deleted assertion is a row of the table.

**The move table** has one block per section or bullet: a heading with the section title and `goes` or `stays`, a Markdown table `| Fact | Home | Status |`, and
the `left to git` line. Status is one of `already there`, `moved`, `dropped: false`, `to file: <title>`. A home is `path:line` at the task's last commit, a test
name, or `doc §section`. Example rows:

| Fact | Home | Status |
|---|---|---|
| Only the topmost dialog closes on Escape, because a press that closes two loses the draft under the first | `client/src/hooks/useDialogEscape.ts:12` | already there |
| `kill` waits 5 s before SIGKILL: the CLI flushes its transcript on SIGTERM | `server/src/agents/session-stop.util.ts:40` | moved |

**Checks at the end of every cutting task**, run in parallel, all in the foreground:

- `node .superpowers/docs-cut/tools/code-unchanged.mjs <base>` prints no file outside tests.
- `pnpm run typecheck`, when a `.ts` or `.tsx` file changed.
- `pnpm run test:jest -- test/guards/doc-paths.test.ts test/guards/claude-rules.test.ts` passes, plus every Jest suite that names a changed doc or a changed
  source file's comment (`git grep -l`).
- `node scripts/test-tmpdir.mjs <suite…>` for each skill suite that reads a changed doc or whose tool changed, one process per suite.

**Tests that read doc text today:** `test/guards/dialog-count-docs.test.ts` (`rules/board.md`, `invariants.md`), `test/guards/claude-rules.test.ts` (all rule
files, `CLAUDE.md`, anchors of `invariants.md`), `skills/backlog/tools/backlog.test.mjs` (the in-review sentence of `invariants.md` with "after §8’s push"; the
import bullet of `rules/skills.md`, found by `marker first` and `bm:imported`), `skills/backlog-orchestrate/tools/orchestrate-prompts.test.mjs` (`#1022` reads
`invariants.md` and `rules/orchestrator.md` for sentences that must not come back; the `--detail` scan reads `invariants.md`), and `scripts/ci-scope.test.mjs`
(which suites a doc picks). No suite reads `DESIGN.md`, `api.md`, `board.md`, `jira.md` or `skills.md` as text before Task 1's guard does;
`tracker-labels.test.ts`, which the spec names, reads `backlog.mjs`.

## Placement of the `invariants.md` sections

**K** stays, **G** goes, **R** is in neither of the spec's lists: the implementer places it by the rule, and the value after `R` is this plan's guess.

| Task | Sections (first words of the title) |
|---|---|
| 3 | G: Environment-level blocks · Run ▾ on a Jira card · A Jira surface reads · Launch sheet model/effort pickers · The strip's height · Queue wait is not work · Board-versus-Archive is derived · The review button belongs |
| 4 | G: Escape has one owner · A client poller built on · A settings save goes through · ui-kit draws the version chip · The served build carries a CSP · `linkBase` is per-device · A dashboard entry at Home's own address · Settings is two pages · The Jira section's five pages · A source row is drawn · `contentWidth` is stamped |
| 6 | K: Dispatch derives the action · A board-started run is visible. R→K: One run per project, checked twice. G: A resumed run keeps its account · The orchestrate and Jira spawn prompts · The browser never talks · A project the dashboard cannot see · A spawn whose outcome is unknown · A groom group is a plan · Resolving parked items · `agents/` reads the GitLab poller's cache · `isItemId` accepts three shapes |
| 7 | K: The dashboards setting · The watchdog spawns. G: A resume is serialized at three layers |
| 8 | K: A project's source is a committed marker · The Orchestrate sheet's uncommitted flag · A store read that gates · A tracker project has no item files · The server never spawns git synchronously · The server never writes git. G: Loopback bind · Every route is gated by a Host allowlist · Every agents POST is guarded · The thirteen item-write routes |
| 10 | K: The Jira settings have exactly one writer. G: The Jira token · The GitLab token · Jira's Done column · Every value the server puts into JQL · A Jira branch name · The board's Jira writes · A Jira session is a persisted link · A review is read as facts · A review dispatch decides · A review skill is the person's reviewer · A reply-draft session reads only |
| 12 | K: `registry.json` · `retro/` · `tick/` · `pr-resolve/` · A tick does one unit · `tick.json`. G: The only `started:` marker a tick clears. R→G: A tick halt is derived (twin: `tick-breaker-twin`) |
| 13 | K: `started:` and `phase:` · `refactors/` · Editing `skills/` · `backlog.mjs` in a tracker project · `import` writes the marker first. G: `agents/` is part of the plugin's publish surface · A new orchestrate rule enters `SKILL.md` · Every skill CLI exits through · A skill tool never waits without a limit |
| 14 | K: Where a test file sits (becomes `##`, same words) · Path-scoped `.claude/rules` · The state store is MongoDB. G: `pnpm test` is the union · A supertest suite listens once · A fixture date is relative · The tailnet serve is a script · This file stays one document (its decision becomes one line in the file's opening) |
| 16 | K: The orchestrator's run file · The Claude usage-limit hold · A pause request · A stop is the control file's second kind. G: A stale-plan mark is keyed |
| 17 | K: `backlog-orchestrate` is the only skill that merges · The merge happens in whichever tree · Undoing an already-completed orchestrator merge · Merge mode is run-scoped · `merged` is not the only success exit · PR mode drains onto a run branch · Question mode · The fix-loop limit. R→G: A classifier denial degrades the run |
| 18 | K: A `runner-fix:` item · A session's cost · `orchestrator:queued` · The driver owns a tracker item's claim · Remote runs ride beside `runs`. G: `orchestrate.mjs` is always invoked from the project root · A launch sent to another machine. R→G: Story points gate only |
| 19 | K: The GitHub token · A repo whose sync is off · the five caches. G: The board's pull-request writes |
| 20 | K: The claim protocol · A `bm:` comment marker · An outsider's tracker issue · An item a run stopped for a person |

---

## Branch 1 — `docs/one-home-1-guard`, cut from this branch (it carries the spec and this plan)

PR title: `test(guards): check the doc paths and sections that code names`

### Task 1: The `doc-paths` guard

**Files:**
- Create: `test/guards/doc-paths.test.ts`
- Modify: `scripts/ci-scope.test.mjs` (the `expect` map of "this repo's doc and skill guards are selected by the files they read"), every file whose reference
  turns out to be dead
- Reference to port: `/Users/andrejajevtic/Documents/custom-projects/claude-agents-dashboard/test/guards/doc-paths.test.ts` (its behaviour and fixtures; that
  repo has no Jest)

**Interfaces — produces:** a suite the later tasks run by path. It reads files as source and exports nothing.

**Behaviour:**
- Scans the text files under `server/`, `client/`, `shared/`, `skills/`, `scripts/`, `agents/`, `test/`, `.github/`, and `CLAUDE.md`, `.claude/*.md`,
  `.claude/rules/*.md`, `.env.example`, `docker-compose*.yml`, `Dockerfile`. Inside those roots it skips `node_modules`, `dist` and dot folders. It never reads
  `.claude/worktrees/` or `.env`.
- A reference is `docs/overview.md`, `docs/subsystems/<name>.md`, `docs/workflows/<name>.md`, `.claude/rules/<name>.md`, `.claude/DESIGN.md`, or a bare
  `DESIGN.md`. The file must exist. A glob, a template and a bare folder are no reference.
- A section directly after a path must exist in that doc: `#anchor` is the anchor of a heading of any level (GitHub's rule, as `slugify` in
  `claude-rules.test.ts`, which itself reads only `##` and `###`), `§name` starts a heading or a bold lead-in, up to a word's end, case ignored. `, "Title"` and
  ` ("Title")` directly after a path name a section the same way as `§`, because about as many citations use that form. After a DESIGN path, `§8.9.1` must be a
  numbered heading. `#123` is an issue number.
- Markdown links between `README.md`, `CLAUDE.md`, `docs/overview.md`, `docs/subsystems/*.md`, `docs/workflows/*.md`, `.claude/DESIGN.md` and
  `.claude/rules/*.md`: a `#anchor`, with or without a file before it, must be a heading of the target. A heading inside a code fence is none.
- An exceptions list of `{ file, reference, why }`; an entry that excuses nothing fails the suite.
- The file names `'CLAUDE.md'`, `'README.md'`, `'.claude'`, `'rules'`, `'docs'`, `'subsystems'`, `'workflows'` in quotes on code lines, so `ci-scope` picks it.

**Test cases** (on inline fixtures, before the case over the real tree):
1. A path in a line comment, a string and a block comment is read with its 1-based line.
2. `docs/subsystems/*.md`, `docs/subsystems/${name}.md`, `docs/subsystems/<name>.md`, `docs/subsystems/` and `mydocs/subsystems/a.md` give no reference.
3. A missing doc is reported as `file:line path`.
4. `a.md#first-part` passes with the heading `## First part` and fails with only a bold `**First part**`; `a.md #376` reads as no section.
5. `a.md §First part` passes for a heading and for a bold lead-in; `§Plug` does not match `## Plugin trim`.
6. A `§` name wrapped over two ` * ` lines and over two `//` lines reads as one name; the name after a `//` comment ends before the code below it.
7. `DESIGN.md §8.9.1` passes with the heading `#### 8.9.1 Board` and fails without it; `DESIGN.md §8.9` does not pass on `### 8.90`.
8. A markdown link `[x](invariants.md#gone)` from another reference doc is reported; `[x](#here)` resolves in its own file; a heading inside a fence does not
   count.
9. `a.md, "First part"` and `a.md ("First part")` read as the section `First part`, also when the quote starts on the next comment line; `a.md says "x"` names
   none.
10. An exception excuses its one reference in its one file; one that excuses nothing is reported.
11. The list of scanned files holds `.env.example` and no other `.env*` file, holds nothing under `.claude/worktrees/`, and the scan reads more than 300
    references (a scan that finds nothing must not pass).
12. The real tree: no dead reference, no unused exception.

- [ ] **Step 1:** Write cases 1 to 11 with a stub, see them fail, implement, see them pass.
- [ ] **Step 2:** Run case 12. Fix each dead reference at its source: point it at the right section, or drop the link when the comment already gives the reason.
  List every fix in `pr-1/table-1.md`; an empty list is a valid result.
- [ ] **Step 3:** In `scripts/ci-scope.test.mjs`, expect `test/guards/doc-paths.test.ts` for `CLAUDE.md`, `README.md`, `.claude/rules/board.md`,
  `.claude/DESIGN.md`, `docs/overview.md`, `docs/subsystems/invariants.md`, `docs/subsystems/api.md` and `docs/workflows/ci.md`. Run `node
  scripts/test-tmpdir.mjs scripts/ci-scope.test.mjs`.
- [ ] **Step 4:** Name the suite in `docs/workflows/ci.md`, in "Docs are not test-free here". Run typecheck, the new suite and `claude-rules.test.ts`. Commit.

### Task 2: The reworded rule and the docs-sync entries

**Files:** Modify `CLAUDE.md`, `.claude/rules/tests.md`, `docs/.docs-sync.yml`, `docs/workflows/remote-machine.md`, and the header comments of
`test/guards/claude-rules.test.ts` and `test/helpers/rule-tiers.ts`, which describe the tiers

- [ ] **Step 1: remote-machine.md, first.** Read all of it against the code it names. Correct what is false. Give it a provenance stamp in the form the other
  docs carry, with the sources it describes and `verified:` at `main`'s commit `6df4c0175a74c8f9f80372be717f28abc1eb1121`. Add it to `docs/.docs-sync.yml` as
  `kind: workflow`, and `.github/pull_request_template.md` as an out-of-scope entry with a reason.
- [ ] **Step 2:** Reword the headline of the rule-files rule, byte-equal in `CLAUDE.md` and `.claude/rules/tests.md`: every `.claude/rules/` file carries
  `paths:` and says what to obey; the mechanism's home is the code. Its anchor stays. Say the same in the *Rule files* intro, the *Invariants* intro, *Layout*'s
  opening sentence and its `.claude/rules/` line: the reason is at the enforcing code, or in `invariants.md` for a rule that binds several programs.
  The header comments of the suite and of `rule-tiers.ts` get the same wording: a rule file says what to obey, the code holds the mechanism, and the reason is at the
  enforcing code or in `invariants.md`; their sentence about "the full bullet — headline, how the rule is implemented" goes. Leave the
  body of the `tests.md` bullet and the header lines of the other rule files for the branches that cut them. `CLAUDE.md` stays under 19 KB.
- [ ] **Step 3:** Run typecheck, `claude-rules.test.ts` and `doc-paths.test.ts`, and the docs-sync checker
  (`node ~/.claude/plugins/cache/audit-manager-marketplace/audit-manager/0.4.0/skills/docs-sync/tools/provenance.mjs --repo .`): `layout: 0 violations`. Commit.

---

## Branch 2 — `docs/one-home-2-board`

PR title: `docs(board): give each client rule one home`

### Task 3: Dispatch blocks, launch sheet, run and board display

Move pass over Task 3's sections (9,500 words) and their bullets in `.claude/rules/board.md`. `client/src/lib/run-stats.ts` cites two anchors of *Queue wait is
not work*; its comments keep the reason and drop the link. The bullet that links *A starting entry blocks what a run file blocks* and the three that link
watchdog subsections (*The Resume coupling*, *A crashed run renders as crashed* twice) are shortened to at most 80 words and lose their link: the parent
sections have their home in `dispatch-watchdog.md`, and branch 3 rewrites them. The bullet *The middle rung of "last touched" comes from git* in
`.claude/rules/items.md` links a subsection this task cuts, so it is cut here too, to at most 80 words without a link.

### Task 4: Escape, pollers, settings pages, the rail

Move pass over Task 4's sections (11,300 words), their bullets in `.claude/rules/board.md`, and the eight bullets there that link no section. Also:
- Delete `test/guards/dialog-count-docs.test.ts`; its assertions are rows of the table. Drop its two expectations from `scripts/ci-scope.test.mjs` and its name
  from `docs/workflows/ci.md`. `docs/subsystems/invariants.md` in that map then expects `doc-paths.test.ts` alone.
- The header line of `.claude/rules/board.md` says what the file is now.

### Task 5: `docs/subsystems/board.md`

Move pass over the whole file (17,200 words). It keeps the deep-link addresses other apps open, which settings are per device, and any contract with another
program. If what is left is under about 300 words, it moves into `docs/overview.md`, and the file goes with its entry in `docs/.docs-sync.yml`, its link in
`CLAUDE.md` and every other link to it. Then write `pr-2/body.md` (*Branch close-out*, below).

---

## Branch 3 — `docs/one-home-3-dispatch`

PR title: `docs(agents): give the dispatch, items and security rules one home`

### Task 6: Dispatch

Move pass over Task 6's sections (10,500 words) and their bullets in `.claude/rules/dispatch-watchdog.md`.

### Task 7: The dashboards setting, resume, the watchdog

Move pass over Task 7's sections (10,100 words) and their bullets in `dispatch-watchdog.md`. The kept watchdog section states who spawns, who never writes, the
grace and attempts contract and why the settings file is a directory mount. The header line of `dispatch-watchdog.md` changes here.

### Task 8: Items, security, the stores

Move pass over Task 8's sections (10,600 words) and all of `.claude/rules/items.md`, `security.md` and `database.md`, header lines included. The one-program
rules that stay because `CLAUDE.md` links them (*uncommitted flag*, *never spawns git synchronously*, *never writes git*) are cut the hardest: what each
forbids, the incident, and the enforcing file. `backlog.test.mjs` pins that the in-review label goes on "after §8’s push"; the sentence stands in *The thirteen
item-write routes*, which goes. The contract binds the execute skill and the tool, so it moves as one sentence into *The claim protocol*, and the pin follows
its wording, with the comment above it (`backlog.test.mjs:3777`), which names the route paragraph as the home.

### Task 9: `docs/subsystems/api.md`

Move pass over the whole file (18,700 words). It keeps the routes something outside this repo's client calls (find the callers: `skills/*/tools`, Lookout's
widgets, another board through `hub/` and the remote-run routes), with request, response and refusals; the stores and what each document holds; env keys; which
modules may call out. Then `pr-3/body.md`.

---

## Branch 4 — `docs/one-home-4-jira`

PR title: `docs(jira): give the Jira and GitLab rules one home`

### Task 10: Jira and GitLab sections

Move pass over Task 10's sections (9,000 words) and all of `.claude/rules/jira.md` and `gitlab.md`, header lines included.

### Task 11: `docs/subsystems/jira.md` and `gitlab.md`

Move pass over both files (19,800 words). `jira.md` keeps the credentials, the calls to Jira with the facts that were probed, the stored shapes, the routes
`jira.mjs` calls and the rules of a Jira session; the file-by-file list and both client chapters go. `gitlab.md` loses its client half. Then `pr-4/body.md`.

---

## Branch 5 — `docs/one-home-5-skills`

PR title: `docs(skills): give the skill, tick and test rules one home`

### Task 12: The machine-wide files and the tick

Move pass over Task 12's sections (7,600 words), their bullets in `.claude/rules/skills.md`, and all of `.claude/rules/tick.md`, header line included.

### Task 13: Skill vocabulary and tools

Move pass over Task 13's sections (9,200 words) and the other bullets of `.claude/rules/skills.md`, header line included. The import bullet keeps `marker first`
and `bm:imported`, which `backlog.test.mjs` looks for. `git diff main...origin/execute/1045 -- .claude/rules/skills.md docs/subsystems/skills.md` shows open
work on both files: what it says is true only once that branch merges, so it is not copied. Branch 5 is merged after that branch instead, as the spec allows;
the report names the bullet and the place where it will conflict, for the hand-over.

### Task 14: Tests and scripts

Move pass over Task 14's sections (7,500 words) and all of `.claude/rules/tests.md` and `scripts.md`, header lines included. *Where a test file sits decides
which runner executes it* becomes a `##` section with the same words, so `CLAUDE.md`'s link holds; the `scripts.md` bullet that links its parent loses its link
and falls under the 80-word cap. The opening of `invariants.md` gets the one line that says the file stays one document, and why.
`docs/workflows/development.md` is trimmed under 200 prose lines (212 today), by the same rule.

### Task 15: `docs/subsystems/skills.md` and `releases.md`

Move pass over both files (14,300 words). `skills.md` keeps the CLIs' exit codes, the files they write, and what each skill may touch. `releases.md` loses its
client half. Test and tool comments cite sections of `skills.md` in quotes ("The PR origin stamp", "Descriptions carry routing only", "The plugin install"):
repoint each one whose section goes. *The PR origin stamp* is cited in both copies of `origin-stamp.mjs`, which must stay byte-identical, so both change
together. Then `pr-5/body.md`.

---

## Branch 6 — `docs/one-home-6-orchestrator`

PR title: `docs(orchestrator): give the run and tracker rules one home`

### Task 16: Run file, hold, pause, stop

Move pass over Task 16's sections (8,700 words) and their bullets in `.claude/rules/orchestrator.md`.

### Task 17: Merging and run options

Move pass over Task 17's sections (9,800 words) and their bullets. The old sentences that `orchestrate-prompts.test.mjs` `#1022` forbids must not come back.

### Task 18: Queue, cost, the driver's claim, remote runs

Move pass over Task 18's sections (8,600 words) and the other bullets of `orchestrator.md`, header line included.

### Task 19: Tokens, sync, caches, pull-request writes

Move pass over Task 19's sections (6,500 words) and their bullets in `.claude/rules/tracker.md`.

### Task 20: The claim protocol, markers, pins, holds

Move pass over Task 20's sections (8,200 words) and the other bullets of `tracker.md`, header line included. The sentence Task 8 moved into *The claim protocol*
(the in-review label goes on after §8’s push) stays, with its pin in `backlog.test.mjs`.

### Task 21: The 120-word cap and the overview

**Files:** Modify `test/helpers/rule-tiers.ts`, `test/guards/claude-rules.test.ts`, `docs/overview.md`, `README.md` (links only)

- [ ] **Step 1:** Add `LINKED_WORD_CAP = 120` beside `UNLINKED_WORD_CAP`. `ruleBulletOffenders` also reports a bullet with one anchor over the cap, as `<line>:
  <n> words, one anchor`. Test cases: a linked bullet of exactly 120 words passes; 121 words is reported with that text; the existing unlinked and two-anchor
  cases keep their results; the count includes the `Why:` link's tokens, as `wordCount` does today. Write them first and see the 121-word case fail.
- [ ] **Step 2:** Run it over the real rule files. A bullet it reports is cut by the rule, not compressed: what the code already says goes.
- [ ] **Step 3:** `docs/overview.md` (2,400 words): move pass. It keeps the map and what no single file says about the data plane; *The API*, *The client* and
  *The skills* become one line each.
- [ ] **Step 4:** `invariants.md`: every `CLAUDE.md` `Why:` link resolves, every remaining section passes the rule, the file is under about 700 lines or the
  report says why not. Then `pr-6/body.md`.

---

## Branch 7 — `docs/one-home-7-design`

PR title: `docs(design): keep the design decisions, drop what the CSS shows`

Each task runs the move pass over its sections of `.claude/DESIGN.md`. A section keeps its number and heading, also when one line is left. For each screen it
keeps the decision with the alternative it beat; what a component or its CSS already shows (sizes, colours, order of parts, copy) goes. Sections 1 to 7 stay
untouched. `design-guards.test.ts`, `daylight-contrast.test.ts` and `motion-style.test.ts` run in every task whose CSS comments change.

### Task 22: §8.9 Jira, its opening, §8.9.1 and §8.9.2 (10,900 words)
### Task 23: §8.9.3 to §8.9.7 (9,900 words)
### Task 24: §8.3 Board, §8.4 Runs, §8.5 Archive (10,400 words)
### Task 25: §8.6 Settings, §8.7 Overlays, §8.11 GitHub › PRs (11,300 words)
### Task 26: §8.0 to §8.2, §8.8, §8.10, §8.12 (6,400 words), then `pr-7/body.md`

---

## Branch close-out (the last task of each branch)

- `body.md` follows `.github/pull_request_template.md`: the lead, the spec and plan links, *Why this shape*, *What changed*, *Verification* with real output,
  and word counts before and after for each doc. The move tables follow it in the body; when body and tables pass 60,000 characters, the tables stay in their
  own files, each under that size, to be posted as comments.
- *After merge* says `pnpm run plugin:sync` when a file under `skills/` or `agents/` changed.
- A fresh reviewer has checked every table of the branch (next section) and its findings are fixed.

## Review of a cutting task

The reviewer is fresh and gets the deleted text (`git diff <base>..HEAD` of the task's docs), the move table, the spec and this plan. It opens every row's home
and reads whether the reason is there; it reads the deleted text for a contract, decision or operational fact that is in neither the table nor a kept doc; it
checks that kept sections and bullets state what the code does today; and it checks that no moved comment is false, cites `docs/superpowers/`, or landed in a
string.

## Task 27: Hand-over

- [ ] Whole range `main..docs/one-home-7-design`: `code-unchanged.mjs main` lists only test files; `pnpm run typecheck`; every suite in *Tests that read doc
  text*; the docs-sync checker shows no dead link and no layout violation (stale stamps are expected until branch 8).
- [ ] Word counts per doc, before and after. Copy the PR bodies, tables and `to-file.md` files to the shared notes folder,
  `/Users/andrejajevtic/Library/Application Support/Claude/side-session-notes/local_36764b0d-c932-4972-bcd3-6ec2f91ae1b2`.
- [ ] Write the hand-over list for the user, with exact commands: board runs and ticks in this repo are off, on both machines, while a cut PR is open;
  `origin/execute/1045` merges before branch 5; before each merge, `main` is merged into the branch, and every passage `main` changed in a doc the branch cuts
  goes through the move pass again; each entry of `to-file.md` is filed and its number goes into the PR body.
- [ ] Park branch 8: after 7 merges, on a branch from `main`, read every kept doc in full, restamp it, set the caps of the spec's section 7 in
  `docs/.docs-sync.yml` (`invariants.md` 700, `README.md` 550, no raised cap on `api.md`, `board.md`, `jira.md`, `skills.md`), and list for the user any doc
  still over its cap.
- [ ] Park the audit-manager change of the spec's section 7 as a piece of work of its own.
