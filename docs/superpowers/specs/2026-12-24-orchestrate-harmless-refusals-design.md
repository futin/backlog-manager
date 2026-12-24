# Orchestrate: a harmless refused call no longer parks the item — design

## Intent

`backlog-orchestrate` parks an item, before any review, when its headless session had even one refused tool call. On 2026-12-24 that parked three finished items
whose sessions had simply done the same work another way: lookout 165 and 181 (one read-only shell command each) and audit-manager 301 (a hook refused a nested
`git worktree add`, and the session used the path the hook named). The user wants such items to go on to review and verify, and only risky refusals to park.

## Goals

- A refused call is sorted by who refused it, from the refusal text in the transcript, and only a blocking kind parks the item.
- An item that continues has passed everything a clean one passes: a successful `## Outcome` with real check output, an independent review, a green verify.
- The reviewer is told which calls were refused, and checks that nothing in the change or its Outcome rests on one of them having run.
- A fix loop's session is judged by the same rule as the first session.

## Non-goals

- Items already parked, and runs already live. Continuing a parked item is #251.
- The merge and push denials of §9, which keep their own rules.
- Making sessions trigger fewer refusals.

**Anti-goal:** a call auto mode judged dangerous passing without a person seeing it.

## The kinds

The refused call's `tool_use_id` is looked up among the transcript's `tool_result` blocks, and the start of that block's text decides:

| Kind | Text | Blocks |
|---|---|---|
| `permission-check` | `This Bash command contains multiple operations. The following part requires approval: …` | no |
| `hook` | `PreToolUse:<tool> hook error: …` | no |
| `classifier` | `Permission for this action was denied by the Claude Code auto mode classifier. …` | yes |
| `unknown` | anything else, or no matching block | yes |

Thirty days of this machine's transcripts hold 218 `classifier` refusals and dozens from hooks. They also hold wordings that stay `unknown` on purpose: a deny rule
(`Permission to use Bash … has been denied`), the built-in removal check, and a classifier that was unavailable or gave no verdict. The match is on the start of
the text because hook and classifier messages quote commands, so a phrase further in proves nothing. If Claude Code rewords a refusal, items park as they do today.

One blocking refusal among harmless ones blocks the item.

## Approaches

| Way | Trade-off |
|---|---|
| **A. Sort by who refused — picked by the user** | Keeps a person in front of what auto mode judged risky. Depends on refusal text, and fails towards parking. |
| B. No refusal parks | Simplest, but a call judged risky and then worked around is only seen afterwards. |
| C. Only tell sessions to write simpler commands | Fewer refusals, same rule, so false parks remain. |

## What changes

- `orchestrate.mjs`: `inspect` and `denials` add each refused call's kind and a count of blocking ones. Their existing fields keep their meaning. When there are
  refused calls, `inspect` writes them to a file in the run directory, since a refused command is prose this run did not compose and never rides a command line.
- `SKILL.md` §5 and §7: the park rule reads the blocking count. Zero blocking goes on; the driver passes the file to the review.
- `backlog-review/references/procedure.md` and `agents/backlog-reviewer.md`: one optional field naming that file, sent to one group, with the check it asks for.
- `references/rationale.md` and `docs/subsystems/invariants.md`: why the rule is split, and why unknown text parks.

## Tests

- The three real refusals of 2026-12-24, cut down to fixtures with paths and commands shortened: none blocks.
- A classifier refusal, a deny-rule refusal, a classifier with no verdict, and a refused call with no matching result: each blocks.
- A harmless refusal together with a classifier one: blocks.
- A harmless opening that quotes the classifier's sentence later stays harmless; a classifier text that quotes a hook error stays blocking.
- A clean transcript writes no file, and an absent transcript still reads as unknown, never clean.
- By hand, before the PR: the changed tool over today's real transcripts of 165, 181 and 301.

## Left to the builder

Names of the new output fields and of the file, which review group gets the field, and the exact wording of the reviewer's check.
