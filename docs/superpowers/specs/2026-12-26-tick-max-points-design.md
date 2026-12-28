# A maximum score for the tick

Status: design approved by the user on 2026-12-26. Branch `feat/tick-max-points`, cut from `feat/story-points` (PR 982), which it needs.

## Why

PR 982 gives every groomed bug and task a score: 1, 2, 3, 5, 8 or 13. The user wants a tick to execute only items up to a chosen score, so that a weaker machine
or a weaker Claude plan finishes small items and leaves the big ones to another machine. Today a tick takes the first ready bug or task, whatever its size.

This reverses one line of the story points design, which says no tick reads a score. It stays true everywhere else.

## Goals

- A person sets a maximum score for all ticks of a machine, and a single job can set its own.
- With a maximum set, a tick never executes an item above it, nor one nobody has scored.
- A tick that held ready items back for their score says so.

## Not goals

- No change to which items are groomed, or to the order items are taken in. The tick does not look for the best fit under the maximum.
- No change to the orchestrator, dispatch or `backlog-execute`: an item over the maximum still runs from the board or by hand.
- No maximum per project.

## Approaches

| Approach                                   | Trade-off                                                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| **A. Flag, else machine setting (picked)** | The shape `--max-usage` has. One setting covers every job on the weak machine, and one job can still differ       |
| B. Flag only                               | Every job's prompt and its scheduler gate need the edit, on each weak machine                                   |
| C. Setting only                            | Less code, but two jobs on one machine cannot differ                                                            |

For grooming, the user chose "as today" over holding grooming while every ready item is over the maximum. Items nobody has scored are skipped, not run.

## Design

### The value

`maxPoints` is one of 1, 2, 3, 5, 8, 13, or `null` for off. Off is the default and is exactly today's behaviour, unscored items included. The maximum is
inclusive: 5 allows 1, 2, 3 and 5. 13 allows every scored item and still skips the unscored.

- **Flag:** `tick.mjs decide --max-points N`. Any other value is a usage error, exit 1, at parse time, so a `--peek` gate fails loudly too. The flag wins over the
  setting, in either direction. There is no flag value for "off". The tool's usage text and the list of flags a session passes through in
  `skills/backlog-tick/SKILL.md` gain it: that list says "and none it did not carry", so a flag missing from it would be dropped and a 13 would run.
- **Setting:** `maxPoints` in `settings/tick.json`. A whole number between two scores reads as the lower one, below 1 as 1, above 13 as 13: a hand-edited `4`
  must not switch the limit off and let a 13 run. That protects whole numbers only: a `4.5`, a `"5"` or a missing key
  is off, as for `maxUsage`.
- **`POST /api/ticks/config`** takes one of the six numbers or `null`; anything else is `400 maxPoints must be one of 1, 2, 3, 5, 8, 13 or null`, never rounded.
  A write that omits the key keeps it. `GET /api/ticks` carries it in `config`, `null` when the file cannot be read.

### The pick

The limit is one more check in the execute step, in files and tracker projects alike. It comes after every check made before a body is fetched (groomed, plan
review, in review, not vetted, an existing branch) and before the item's failure record, so an item one of those already rules out is not counted as held back.
On a tracker project that also saves fetching the body of an item that will not run.

The score is read from what the pick already reads: the committed item in a files project, the API's row in a tracker project. So a score that is not committed
yet counts as no score.

When the limit held items back and nothing else was ready, the reason is

    no ready bug or task scored 3 or below (4 held back: 3 over the limit, 1 not scored)

in place of `no ready bug or task`, with a zero part left out. It appears wherever that text does today: in the `idle` reason and inside the groom reason. An item
that also has a failure record is counted, because its record is not looked at.

The limit is not a hold. The tick goes on to groom as it does today, it locks and records nothing for the skipped items, and it never counts toward the breaker.

`status` prints `caps: plans 3, PRs 2, points up to 3 (tick.json)`, with `points any` when the limit is off or the file cannot be read. `status --json` answers
`caps: { maxPlans, maxPrs, maxPoints, source }`, `maxPoints` being `null` for off. The `caps` object in a `decide` verdict, and so `last-decide.json`, does not
carry the limit, as it does not carry `maxUsage`; the reason says what was held back.

### Settings

Runs › Settings › Backlog tick gets one row, **Largest item to execute**, under the usage cap: a switch and a stepper over the six scores. Off by default;
switching it on writes 3. The hint: "A tick executes only bugs and tasks scored at or below this many points, and skips those with no score. Grooming is not
limited. A job’s `--max-points` overrides it."

### What it means in use

- On the day it is switched on, items groomed before PR 982 have no score, so the tick executes none of them until "score the backlog" has been run and, in a
  files project, its scores are committed to the base.
- With nothing small enough ready, the tick grooms. That still spends the plan's usage, and plans over the maximum collect until another machine, or a person,
  executes them. An item the user filed is groomed without a review mark, so the plan-review cap does not bound that pile. The user accepted this.
- The invariant that points gate nothing warns that a gate pushes a groom to write the number that gets its item through. A tick
  session can see the limit, in its flag and in the `decide` reason. So `skills/backlog-groom/references/points.md` gains the rule that a limit is never a reason
  for a lower score: the score comes from finished items of the same project. The rewritten invariant says so.
- A job with a `when:` gate repeats `--max-points` in it, as it does every `decide` flag.

## Constraints

- `tick.mjs` imports nothing from the server, `shared/` or another skill. The score list and the reading rules are hand copies, held by the guards that hold the
  others: `test/guards/tick-breaker-twin.test.ts` for the setting and `test/guards/item-reader-twin.test.ts` for a `points:` line.
- "Points never gate" is written in `docs/subsystems/invariants.md`, `docs/subsystems/skills.md`, two rule files, `shared/types.ts` and three skill files. Each
  that names the tick, or says nothing refuses an item for its score, changes in this branch. The plan lists the lines.
- The texts that describe `tick.json` and the flags change with the code: `.claude/rules/tick.md` (the file's shape, "the five keys", "the one key whose absence
  means OFF"), `.claude/rules/skills.md` (the `status --json` caps), and `docs/subsystems/skills.md` (the flags section). `TICK_CONFIG_KEYS` grows to six.
- The change reaches ticks only after merge, push and `pnpm run plugin:sync`, and the setting needs the rebuilt server.
- PR 982 merges first. This branch then takes `main` before its own PR is ready.

## Left to the builder

The helper names and where the count is kept.
