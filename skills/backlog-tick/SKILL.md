---
name: backlog-tick
description: >-
  Run one unattended unit of backlog work per scheduled tick, only when the project is idle: execute a ready bug or task to a PR, or groom one into a plan.
  Started by a dashboard job.
trigger: /backlog-tick
disable-model-invocation: true
---

# /backlog-tick — one unattended unit of work

A tick does at most ONE unit: an execute of a ready bug or task, or — when nothing is ready — a groom of an ungroomed bug or a refactor. `tick.mjs` decides
which, and keeps the lock and the memory of what failed; this session only carries the verdict out. The design is
`docs/superpowers/specs/2026-10-22-backlog-tick-design.md`.

## Rules

- **Never ask the user anything.** Nobody is there; an unanswered question parks the whole tick.
- **Never run anything in the background, and never end a turn with something still running.** This is `claude -p`: the process exits when the turn ends.
- **Touch backlog items only through the two skills and the two tools named here, plus one read:** `backlog.mjs show` (step 3). Never edit an item file by hand,
  never commit, never merge, and never push yourself — an execute's own `--finish pr` pushes its own branch, and that is the skill's, not yours.
- **A non-zero exit from `decide`, `record` or `forget` means stop:** report the stderr line as the final message. Never read it as "nothing to do". Exit `1`
  is usage and exit `2` is runtime. Exit `3` is `record` finding the lock held under ANOTHER id: the outcome was written, the lock was left, and the usual cause
  is recording an id other than the verdict's (step 3) — stop all the same, so the stall reaches the run log. If `decide` itself failed — or printed anything
  but one JSON line — there is no lock to release, so no `record` follows.
- **Tracker ids start with `#`, so single-quote the id in the shell** (`record '#12' ok …`) — unquoted, the shell reads `#12` as a comment. The `--reason`
  text is single-quoted too, and is one line.

## 1. Decide

Pass the trigger's flags through unchanged — `--max-prs M`, `--max-plans N`, `--max-usage P`, `--max-points S`, `--base <ref>`, `--lock-ttl <minutes>`,
`--dry-run` — and none it did not carry (the trigger never carries `--peek`: that flag is the scheduler's gate, never the session's, and a scheduler's gate
must repeat every `decide` flag the job's prompt carries, in the same values, or it would skip or cap a tick differently from the session; an omitted cap is
the board's Runs › Settings › Backlog tick value, else 2 PRs and 3 plans, and an omitted usage cap or largest item is the board's Runs › Settings value, else
off — never invent one):

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-tick/tools/tick.mjs" decide <the trigger's flags>
```

It prints ONE JSON line: `verdict`, `reason`, `root`, `caps`, `dryRun`, and for `execute` / `groom` also `id`, `skill` and `args`; for `recover` also `stop`,
and `id` when a lock was readable; an `execute` also carries `lowRiskAutoMerge` — `true` when `args` carries `--low-risk-auto-merge` (the machine's setting is
on and the lock TTL is at least 180 minutes), `false` when the setting is off, or `"off: lock TTL <n> min < 180"` when the setting was on but a shorter
`--lock-ttl` vetoed it. A `groom` also carries a top-level boolean `planReview` (not `caps.planReview`, which is the count of plans awaiting review):
`planReview: true` when the plan must land with the `plan-review` mark, `planReview: false` when `args` carries `--own-item` — a tracker issue a repo writer
filed, whose plan the groom writes unmarked. `root` is the project's main checkout (`null` when the cwd is not one); step 3 runs from it.
On `execute` and `groom` it has taken the lock; from here to step 3 the lock is held, and only `record` releases it.

**`dryRun` is `true` — whatever the verdict, run nothing and record nothing:** no lock was taken and no `stop` is safe. The final message is the `verdict` and
`reason` (plus `id` and `skill` when present). Done.

## 2. Act on the verdict

- **`idle` or `busy`** — nothing was taken. The final message is the `reason`. Done; do not `record`. The one thing a final `idle` leaves behind is
  `last-decide.json`, the caps `decide` saw, which the board reads to say why grooming waits — it is not a lock and needs no release. `idle` covers `halted` —
  the breaker has stopped this project after N failures in a row — an unreadable `tick.json`, and `held: Claude usage limit until <time>`, the usage
  limit of the Claude account this tick runs on not yet reset, and `held: five-hour usage <n>% ≥ <cap>%[ until <time>]`, that account's five-hour window at or
  over the usage cap (no fresh reading never holds), and `base <name> is not a local branch — …`, which holds every execute until a person runs the command it
  names, and `no ready bug or task scored <S> or below (<n> held back: …)`, ready items the largest-item limit leaves for another machine or for a person — do
  not score, rescore or execute one; each is the `reason` as printed, with nothing to run. On a tracker project it also covers a cache the server has not filled yet
  — `tracker not polled yet: <repo>`, `tracker <access>: <detail>`, or `tracker cache holds no items for <repo> (polled <time>)` — which is what a server
  restart looks like for a minute or so; the next scheduled tick is the retry, and nothing here waits for it.
- **`recover`** — a killed tick's lock was cleared and its failure recorded. When `stop` is `true`, run
  `node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" stop '<id>' --abandon` to clear the dead groom's `started:` marker. The final message is the
  `reason` plus one line saying whether the marker was cleared. On a tracker project the tool has also published the failure on the issue,
  unless the API was down or had restarted under the killed tick; a `could not publish` line on stderr is a warning to report, not a failure. Done; do not
  `record`.
- **`execute` or `groom`** — invoke the skill named in `skill` through the Skill tool as `backlog-manager:<skill>` (plugin skills need the `plugin:skill` form;
  prefix it unless `skill` already carries one), with `args` EXACTLY as printed — the `[backlog-tick]` marker at its end is what tells that skill nobody is
  there. Run it to its end in this session, then go to step 3. If the Skill tool itself errors, that is a `failed` outcome with the error as the reason.

## 3. Judge the outcome, then always record

Decide `ok` or `failed` from what the skill left behind, never from how confident its last sentence sounded:

| Verdict | `ok` | `failed` |
| --- | --- | --- |
| `execute` | the skill's final message ends with a PR URL on a line of its own | anything else — reason: its `failed:` line, or a one-line summary |
| `groom` | the item is groomed afterwards (below) | anything else, a skill that wrote nothing included — same reason |

A groom is `ok` only when the item is groomed AND, when step 1 said `planReview: true`, carries the `plan-review` mark: a **bug** has `## Cause` and `## Fix`
filled, neither a deferral (`unknown`, `Not decided`, `TBD`, …), and the mark; a **refactor** was promoted to a task that has a plan and the mark. Under
`planReview: false` the mark is not required — the plan was meant to land unmarked — and a plan that came back marked anyway is still `ok`: it only waits for a
review it did not need. Anything else is `failed` — a bug groom that ends still ungroomed, recorded `ok`, would be re-picked every tick, and under
`planReview: true` an unmarked plan would be executed unseen. Read it back, read-only, on the bug's id, or on the new task id the groom printed
— that new id is for this read-back ONLY:

```bash
cd '<root>' && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" show '<id or new task id>' --json
```

Every step-3 command starts `cd '<root>' &&`, with `root` from step 1's JSON: an execute's `--finish pr` leaves this session's cwd inside its own worktree.

In a tracker project the JSON carries `item.groomed` (`true` when Cause and Fix are filled and not a deferral — `unknown`, `Not decided`, `TBD`, … — or the task has a plan) and `item.planReview`
(`true`, or absent). In a files project `show` prints the path and frontmatter only — the `plan-review: true` line is in that block (any value but `false`
counts) — so Read the file at the printed path for the `## Cause` / `## Fix` or `## Plan` text.

Then run one of these in every case — after an error or a half-finished skill too, because the lock is released only here. **`record` always takes the
verdict's `id` from step 1** — for a promote the refactor's, never the new task's; any other id leaves the lock held and exits `3`. Make the reason ONE line
and write every apostrophe in it as `’` (or drop it), so the single quotes can never break and leave the lock held:

```bash
cd '<root>' && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-tick/tools/tick.mjs" record '<verdict id>' ok --kind <execute|groom>
cd '<root>' && node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-tick/tools/tick.mjs" record '<verdict id>' failed --kind <execute|groom> --reason '<one line>'
```

A `failed` outcome skips that item until its content changes, so one bad item cannot take every night's slot. There is no `blocked` outcome: a failure that was
the environment's fault — the stack down, `gh` signed out — is cleared with `tick.mjs forget '<id>'`, run by a person and never by this session.
On a tracker project the tool may record a `failed` as `released` when the API was down or had restarted under the tick; record `failed` all the same and do not try to
choose — the tool proves it, and a `released` item is simply offered again; `forget` is still how a person clears any other environment failure.
A `failed` groom also keeps that item off the execute queue until its content changes, since its plan may be one nobody reviewed; once a person has reviewed
it, `tick.mjs forget '<id>'` makes the item eligible again.
On a tracker project a `failed` record — a recovered killed tick's included — is also published on the issue,
so every machine's tick skips the item until its body changes, and `forget` clears it
for every machine; a `could not publish` line from `record` is a warning, not a failure of this step — report it in the final message and carry on.
A halted project is reset on the board (Runs › Ticks), not by `forget`, which only clears one item.

## 4. Final message

One short paragraph: what was done, the PR URL (execute) or the item groomed and, for a groom, `its plan awaits review` when step 1 said
`planReview: true`, otherwise `its plan is ready to execute`, or why nothing was done. A `failed` tick
still ends as an ordinary result — the run log is the signal, and a push per failed night would be noise — so do not escalate it. A `record` that exited
non-zero replaces the paragraph with its stderr line (see Rules). When the execute's final message carries `low-risk:` and `auto-merge:` lines (the flag was
passed), copy them into this paragraph — never into `record`'s `--reason`: a PR that opened is `ok` whatever auto-merge did, so a repo that refuses auto-merge
must not trip the breaker.
