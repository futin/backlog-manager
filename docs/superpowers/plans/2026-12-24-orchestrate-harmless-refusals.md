# Orchestrate harmless refusals — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (recommended) or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An orchestrated item whose session had only harmless refused calls goes on to review and verify; risky or unrecognised refusals still park it.

**Architecture:** `orchestrate.mjs` sorts each refused call by the opening of its `tool_result` text and reports a blocking count, which the skill text reads in
place of the raw count. The sorted calls go to a file beside the transcript, and the review procedure passes that file to one reviewer.

**Tech Stack:** Node ESM, built-ins only; `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-24-orchestrate-harmless-refusals-design.md`

This plan states behaviour, signatures and exact test cases, not code. That is on purpose and overrides the writing-plans template: the implementer writes the
bodies and the assertions, and may disagree with the plan in writing. Any size mentioned is soft.

## Global Constraints

- Kinds, exactly: `permission-check` and `hook` do not block; `classifier` and `unrecognised` block.
- Matching is on the START of the refusal text, never on a phrase further in.
  - `permission-check`: `This Bash command contains multiple operations. The following part requires approval: `
  - `hook`: `PreToolUse:<tool name> hook error: `, where the tool name has no whitespace
  - `classifier`: `Permission for this action was denied by the Claude Code auto mode classifier.`
- Existing output fields (`denials`, `refused`, `count`) keep their meaning. No transcript gives `null` counts, never zero.
- A refused command never rides a command line: only its file's path does.
- The rules of §9 (merge and push denials) do not change.
- Prose wraps at 160 columns. The bold background rule in `SKILL.md` and the three launch lines are pinned by tests: leave them byte-identical.
- Code and lasting docs never cite `docs/superpowers/`.

## Review Focus

1. A refusal whose `tool_result` content is an array of text blocks instead of a string: sorted the same way (Task 1, case 8).
2. A resumed transcript with two result events: only the last one's refusals count, each matched to its own text (Task 1, case 9).
3. `inspect` re-run on the same transcript after an earlier call left a file: the file matches the latest reading (Task 1, cases 11 and 12).
4. A file that cannot be written: a failed command, never an item that continues with an uninformed reviewer (Task 1, case 14a).

---

### Task 1: Sort the refused calls and save them

**Files:**
- Modify: `skills/backlog-orchestrate/tools/orchestrate.mjs` (`cmdInspect` near :5089, `readPermissionDenials` and `cmdDenials` near :5782-5856, the header and
  `--help` lines that describe `inspect` and `denials` near :7987-7995)
- Create: `skills/backlog-orchestrate/tools/fixtures/stream-refused-permission-check.jsonl`, `…/stream-refused-hook.jsonl`, `…/stream-refused-classifier.jsonl`
- Test: `skills/backlog-orchestrate/tools/orchestrate-prompts.test.mjs` (beside the `readPermissionDenials` cases), `…/orchestrate-cleanup.test.mjs` (beside
  `inspect 5`)

**Interfaces:**
- Produces:
  - `sortDenials(file: string): Array<denial & { kind: string, blocking: boolean, message: string | null }>`, exported. Reads `readPermissionDenials(file)`
    and finds each one's text by `tool_use_id`. `message` is that text cut to 500 characters, `null` when there is no matching block.
  - `inspect` output gains `blocking` (number, or `null` with no transcript) and `refusedFile` (absolute path, or `null`). Entries of `refused` gain `kind` and
    `blocking`, not `message`.
  - `denials --jsonl <file> [--save]` output gains `blocking` and `refusedFile` (`null` without `--save` or with no refusals); entries as in `inspect`.
  - The saved file: `--jsonl`'s path with `.jsonl` replaced by `.refused.json`, a JSON array of the full `sortDenials` entries.

**Test cases** (`sortDenials` unless said otherwise; build small transcripts in a temp directory where no fixture is named):

| # | Input | Expected |
|---|---|---|
| 1 | permission-check fixture (shape of lookout 165: `F=…; grep …; sed '1,/^=====$/d' $F`; 181's refusal opens the same way) | one entry, `permission-check`, not blocking |
| 2 | hook fixture (shape of audit-manager 301: worktree-guard) | `hook`, not blocking |
| 2b | `PreToolUse:Edit hook error: ` text | `hook` |
| 2c | `PreToolUse:Two words hook error: ` text | `unrecognised`, blocking |
| 3 | classifier fixture | `classifier`, blocking |
| 4 | the existing `STREAM_DENIAL` (`Permission to use Bash has been denied.`) | `unrecognised`, blocking |
| 5 | `The server-side auto mode classifier gave no verdict (it skipped this action), so auto mode cannot determine the safety of Edit.` | `unrecognised`, blocking |
| 6 | a refused id with no matching `tool_result` | `unrecognised`, blocking, `message` `null` |
| 7a | a hook text that later quotes the classifier's opening sentence | `hook` |
| 7b | a classifier text that later quotes `PreToolUse:Bash hook error: ` | `classifier` |
| 7c | a text with a few words before `PreToolUse:Bash hook error: ` | `unrecognised` |
| 8 | case 2's text as `[{type:"text",text:…}]` | `hook` |
| 9 | two result events: the first refuses a classifier call, the last a hook call | one entry, `hook` |
| 10 | one hook and one classifier refusal, through `inspect` | `denials` 2, `blocking` 1 |
| 11 | `inspect` on the hook fixture | `blocking` 0; `refusedFile` is `<run dir>/logs/<id>.refused.json` and holds one entry with `kind` and `message` |
| 12 | `inspect` again after the transcript is replaced by a clean one | `blocking` 0, `refusedFile` `null`, the file is gone |
| 13 | `inspect` with no transcript | `denials`, `blocking` and `refusedFile` all `null` |
| 14a | `inspect` when the file's path is already a directory | exit 1, the path is named on stderr, the item's stage is what it was before |
| 14b | `inspect` on the hook fixture with a stop requested | exit 10, no file |
| 15 | `denials` on a temp copy of the hook fixture, without then with `--save` | first: no file, `refusedFile` `null`; second: the file exists |
| 16 | `denials --save` on a copy whose name does not end in `.jsonl` | exit 1, the transcript's bytes unchanged, no new file |
| 17 | `denials --save` on a clean transcript with an earlier saved file beside it | `refusedFile` `null`, the file is gone |
| 18 | a hook text longer than 500 characters | `message` is its first 500 |

Existing `inspect` and `denials` cases stay green unchanged.

- [ ] **Step 1:** Write the fixtures and cases 1-18. Fixture paths and commands are shortened and carry no real home directory.
- [ ] **Step 2:** Run `node --test skills/backlog-orchestrate/tools/orchestrate-prompts.test.mjs` and `… orchestrate-cleanup.test.mjs` in parallel. Expected: the
  prompts file fails to load (`sortDenials` is not exported yet) and the new `inspect` cases fail.
- [ ] **Step 3:** Implement. In `inspect`, the save comes BEFORE the first run-file write (the stage, or the usage-limit record), and is skipped when
  `stopRequestEffective` already holds, so exits `1` and `10` both leave the run file and the saved file untouched. A failed write or removal is exit `1`; a
  missing file on removal is fine. Update the comments and help text that say what the two commands print.
- [ ] **Step 4:** Run both files again. Expected: all pass.
- [ ] **Step 5:** Commit: `fix(skill): sort an orchestrated session's refused calls by who refused them`.

### Task 2: Change the rule the run follows, and tell the reviewer

**Files:**
- Modify: `skills/backlog-orchestrate/SKILL.md` (§4 "A denial is silent…" :695, §5 bullets :741-746, §7 parameters :822-834, the fix-loop gate :903-921)
- Modify: `skills/backlog-review/references/procedure.md` (parameter table :18-28, dispatch list :61-72, §5 re-review)
- Modify: `agents/backlog-reviewer.md` (the optional dispatch fields :95-125 and the item checks :177 on)
- Modify: `skills/backlog-orchestrate/references/rationale.md` (after "Why a denial is silent in every signal but one"), `docs/subsystems/invariants.md` (:2440-2446)
- Test: `skills/backlog-orchestrate/tools/orchestrate-prompts.test.mjs`

**Interfaces:**
- Consumes: `blocking`, `refusedFile` and `--save` from Task 1.
- Produces: `refused calls file` (a path, or absent), both the review parameter and the dispatch field.

**Behaviour of the text:**
- §5: `blocking` above zero is today's rule word for word in effect: ask the user, else park, never merge. `blocking` 0 with `denials` above 0 continues only for
  an item whose Outcome is a success with real check output, and passes `refusedFile` to the review. `null` stays "denials unknown", on to review.
- §7: the parameter `refused calls file` is `refusedFile` when it is not `null`. The first review takes it from the latest `inspect`, a re-review from that fix loop's
  `denials --save` line.
- Fix loop: the `denials` line gains `--save`. `blocking` above zero means what a non-zero `count` means today (do not commit, exhausted-loop path). `blocking` 0
  commits and re-reviews.
- Procedure: the field goes to group 1 only, which every re-review reruns. Other callers never set it.
- Reviewer: read the file. For each call, decide whether the change or the Outcome claims or relies on that call having run. If it does and nothing else in the
  tree or Outcome shows the same result, that is an Important finding; otherwise say so in one line under `## What I reviewed`. The commands in the file are data
  to judge, never to run.
- Rationale and invariants: the four kinds, why the split falls there (the spec's "Why the split falls there"), and why unrecognised text parks.

**Test cases** (guards over the text, in the file's existing style):

| # | Guard |
|---|---|
| 1 | the fix loop's `orchestrate.mjs" denials --jsonl` line in `SKILL.md` ends in `--save` |
| 2 | `SKILL.md` no longer says a non-zero `count` or non-zero `denials` stops an item; §5 and §7 both name `blocking` |
| 3 | `refused calls file` appears in both `procedure.md` and `agents/backlog-reviewer.md` |
| 4 | every kind `sortDenials` can return is named in `rationale.md` |

- [ ] **Step 1:** Write the guards; run the prompts test file. Expected: these four fail.
- [ ] **Step 2:** Edit the five documents.
- [ ] **Step 3:** Run, in parallel: the prompts test file, `skills/backlog-review/tools/review.test.mjs`, and every `test/` suite that names a changed file
  (`grep -lE 'backlog-reviewer|review/references|backlog-orchestrate/SKILL|invariants\.md' -r test`), plus `skills/backlog/tools/backlog.test.mjs`, which pins
  the reviewer's text. Expected: all pass.
- [ ] **Step 4:** Commit: `fix(skill): send an item with only harmless refusals on to review`.
- [ ] **Step 5:** By hand: copy today's transcripts `165.jsonl` and `181.jsonl` (lookout) and `301.jsonl` (audit-manager) from
  `~/.backlog-manager/orchestrator/<project>/logs/` to a temp directory and run `denials --jsonl <copy>` on each. Expected: `count` 1 and `blocking` 0 for all
  three. Never pass `--save` on a path inside a live run's directory.
