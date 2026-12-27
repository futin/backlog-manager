# Fewer reviewers per review Implementation Plan

**Goal:** `backlog-review` dispatches fewer reviewers for the same change, and the user can cap how many.

**Why:** PR 1016 (83 files, 4222 changed lines) was split into 20 groups, some of 7 to 29 lines. A finished reviewer costs roughly 79k–109k tokens whatever
its group's size, so the number of groups is the cost. Nothing controls it today.

**Plan convention (overrides the writing-plans template):** steps give behaviour and exact test cases, never code. The implementer may disagree, saying why.

## Decisions

- **One primitive for both parts.** Take the groups in bucket order and join the neighbouring pair with the smallest joint size, until a stop rule. Size is the
  larger of files ÷ 10 and lines ÷ 800, compared in whole numbers; a tie goes to the earlier pair. Folding joins only pairs that stay inside
  `GROUP_MAX_FILES` / `GROUP_MAX_LINES` and stops when none does. The cap then joins any pair until the count is at the cap. Whole groups are joined, so no file
  and no test/source pair is ever split.
- **"Small" needs no threshold of its own.** A neighbour is small enough when the joined group is inside the limits; those limits already say what one
  reviewer can read. Today's one-file fold is the special case.
- **The cap is `maxGroups`, a whole number 1–50, and absent means no cap.** The default has no cap: folding alone changes the default behaviour.
- **The key is optional in, and absent out.** `parseReviewConfig` and its twin accept a config without `maxGroups` (every `review.json` and run file written
  so far) or with `null`, and both normalise to an object WITHOUT the key. Every other missing or unknown key is still refused. Writing `maxGroups: null` instead
  would make every installed `review.mjs` older than this change refuse the file as `unknown key` and fall back to the default models. For the same reason
  `reviewFlags` spells `--review-max-groups` only when a cap is set.
- **`--review-max-groups <n>` works under `--review-mode same` and `split`, and needs `--review-mode` like every other review flag.** Flags replace the file
  rather than editing it; a lone cap that kept the file's models would be a second rule for one flag.
- **`--previous` keeps the previous round's groups and the cap does not re-partition them.** A `--carried` report finds its group by number, so joining groups
  between rounds would credit one group's report to another's files. The count cannot grow in such a round (a new file joins group 1, only touched groups
  re-run), so a loop that started under a cap stays under it. A cap set or lowered mid-loop takes effect at the next fresh partition; a previous round with no
  groups is partitioned afresh, under the cap.
- **The cap counts group reviewers only.** The one coverage retry and the finding checkers come after and are not counted. Docs say so.

## Task 1 — `review.mjs`

Files: `skills/backlog-review/tools/review.mjs`, `review.test.mjs`.

Folding cases: a(6 files) b(2) c(6) → two groups, b with a; a(10) b(2) c(3) → a alone, b with c; a chain of 14 one-file or two-file directories → the fewest
neighbour joins allow, every group inside both limits, every file exactly once, files in path order; two neighbours whose joint size is 10 files / 800 lines
join, 11 files or 801 lines do not; a small bucket beside a 900-line file stays apart from it; the same input twice gives the same groups.

Cap cases: three unfoldable groups with cap 2 → two groups, the smallest neighbouring pair joined although over 10 files; cap 1 → one group with every file;
cap equal to or above the count changes nothing; both modes; a test/source pair stays whole; the joined group is over `smallMaxLines`, so it gets the big pair;
the cap from `review.json` applies with no flag.

`--previous` cases: a round of three groups re-scoped with cap 1 keeps three groups; a previous round with no groups is partitioned under the cap.

Config cases: a file without the key prints exactly the five keys with no warning; with `4` it prints the key; `null` reads as absent; `0`, `51`, `2.5`, `"4"`
warn once and use the defaults from a file, exit 1 from `--review-config`; the flag refuses `0`, `51`, `2.5`, `default`, an empty value, and use without
`--review-mode`. The twin test compares both bounds with `shared/agent.ts`.

The three existing fixtures described as "none foldable" (a 10, b 3, c 3 files) now fold; they become a 10, b 3, c 8.

## Task 2 — shared shape, server, client

Files: `shared/types.ts`, `shared/agent.ts`, `client/src/lib/agents.ts`, `client/src/components/ui/ReviewerFields.tsx`, `client/src/hooks/useReviewSetting.ts`, their
suites. `review-config.util.ts` and `headless-config.util.ts` need no change: the first goes through `parseReviewConfig`, the second is another setting.

- `reviewerLabel` ends `, at most <n> reviewers` (`reviewer` for 1) when a cap is set.
- `Max reviewers` field, in both modes and on all three surfaces: empty is no cap, `4` saves `maxGroups: 4`, clearing it saves a body without the key, `0` and `51`
  draw red and send nothing. Either red field keeps a launch sheet locked, even when the other becomes valid.
- `useReviewSetting` must stop listing the keys it copies: today it would drop `maxGroups` on read.
- Route: a POST with `maxGroups: 4` is written and read back; without it the file has no such key; `0` is a 400 naming `maxGroups`.

## Task 3 — docs, proof, PR

`skills/backlog-review/SKILL.md`, `references/procedure.md` (§2 and §5), the flag lists in `backlog-execute` and `backlog-orchestrate`, `docs/subsystems/api.md`,
`board.md`, `skills.md`. Prove it by running `scope` on PR 1016's head and comparing with 20. Run only the touched suites and `typecheck`; look at the
Settings card and one sheet in a browser. PR body says: sync the plugin on every machine before setting a cap.
