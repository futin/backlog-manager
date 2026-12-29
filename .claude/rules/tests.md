---
paths: ["test/**", ".claude/rules/**"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **Every `.claude/rules/` file carries `paths:` and is the one home of its rules' mechanism — never the reasoning.** `paths:` is mandatory because a rule file
  without one loads at `session_start` in every session — a context-floor increase on all of them, the one failure mode this mechanism can introduce. Every
  Why-linked rule has exactly one rule-file home — an unlinked CLAUDE.md bullet needs none and answers to the 80-word cap alone — and CLAUDE.md keeps a linked
  headline only for a rule that matters whichever file is touched — byte-equal with its rule-file copy — pinned by `test/guards/claude-rules.test.ts`: a rule file is
  bullets and nothing else, each citing at most one anchor, an unanchored one at most 80 words; CLAUDE.md's headlines are a subset of the rule files' bullets,
  with one home per anchor, or per headline for an unanchored bullet; a linked CLAUDE.md bullet is a headline and a link, any other bullet at most 80 words;
  CLAUDE.md's `## Rule files` table equals the rule files' `paths:`, both ways; and CLAUDE.md stays under a byte budget — so mechanism cannot creep back by any
  door. Measured, not assumed (Claude Code 2.1.268): a glob fires for a headless `claude -p`, inside a linked worktree, and for a custom subagent's read; it
  does NOT fire for `Write`, `Grep`/`Glob`, or a source read through `codegraph_explore` — CLAUDE.md's `## Rule files` table, which names the file to open
  before such an edit, is what covers that gap, and the reviewer is told to open the matching rule files against every diff. `backlog-execute`'s contract sweep
  visits `.claude/rules/*.md`, because this tier states contract. Why:
  [invariants.md](docs/subsystems/invariants.md#path-scoped-clauderules-reach-a-headless-run-in-a-linked-worktree-task-35)
- **A suite that hands an app to supertest listens once, on `127.0.0.1`, via `listenLoopback` (`test/helpers/app.ts`)** — never on the wildcard, never per
  request. supertest dials `http://127.0.0.1:<port>` unconditionally while a bare `listen(0)` binds `::`, so any process holding that port on `127.0.0.1`
  answers instead: ~1 request in 1,500 on a loaded machine, which is one false red per `pnpm test` and so a merge-gate defect (bug-33). Not `jest.retryTimes`.
  `watchdog-sweep.test.ts` is the one exception — `createApp({ listen: true })`, opt-in, because its other cases install fake timers first. Pinned by a source
  guard in `test/guards/supertest-bind.test.ts`: behaviour cannot catch a suite that forgets, since forgetting is green 1,499 runs in 1,500. Why:
  [invariants.md](docs/subsystems/invariants.md#a-supertest-suite-listens-once-on-127001-through-listenloopback)
- **A jsdom suite's fixture dates are relative to the clock the assertion runs under** — `daysAgoDate`/`daysAgoStamp` (`test/helpers/dates.ts`), read at call
  time so a faked clock is honoured, never an absolute literal. `created` is compared against the REAL clock by `leavesBoard` → `isStale` → `lastTouched`, so a
  literal is not a constant but an expiry date: the card renders for `staleDays` and then stops, red on a tree nobody touched (bug-44, three cases, two suites,
  every orchestrator run parked at `verify`). `test/guards/fixture-clock.test.ts` is the source guard — every `test/**/*.test.tsx`, the four keys `created`, `updated`,
  `lastCommit`, `started`, a closed allowlist whose every entry carries its reason — and it reads source because behaviour cannot: a fresh literal is green for
  thirty days. `.ts` suites are out of scope (they pass `now` explicitly), and a literal behind a NAME passes the guard, which `board.test.tsx`'s `CREATED` uses
  deliberately and says so. Why:
  [invariants.md](docs/subsystems/invariants.md#a-fixture-date-is-relative-to-the-clock-the-assertion-runs-under)
- **Jest suites sit one level down in `test/<feature>/`; node suites sit beside the tool they cover, and the node globs do not descend, so a node suite one
  level deeper never runs** — `*.test.ts` / `*.test.tsx` in the feature directory of the code they cover (`agents/`, `board/`, `dashboards/`, `github/`,
  `gitlab/`, `items/`, `jira/`, `orchestrator/`, `runs/`, `server/`, `settings/`, `tick/`, `tracker/`, `ui/`, `watchdog/`) or in `guards/` when the suite
  reads source across the repo rather than covering one feature; never at the top of `test/`, where only `helpers/` and `fixtures/` sit. Component suites opting into jsdom with a `@jest-environment jsdom` docblock; skill tests next to the
  tool they cover (`skills/*/tools/*.test.mjs`) under node's own test runner, not jest — but `pnpm test` runs both runners, via `scripts/test-all.mjs`. The
  split is which runner executes a file, not which ones one word covers; that half is the `pnpm test` rule in `.claude/rules/scripts.md`. Cases that pin a
  **skill's prose** rather than a tool live in `skills/backlog/tools/backlog.test.mjs` too (`backlog-groom`'s stamp order and its closing `Groomed on disk only`
  line, `backlog-execute`'s pre-review checks and the `agents/backlog-reviewer.md` half that reads them): that glob is the node runner's only reach into
  `skills/` — the other half of the pair, `scripts/*.test.mjs`, covers `scripts/` alone — and no suite beside those files reads them.
  The one exception is deliberate — the `Groomed on disk only` cases assert `skills/backlog-orchestrate/SKILL.md`'s half of that seam too, in this suite
  rather than in `orchestrate-prompts.test.mjs`, because the rule is two skills agreeing on one sentence and a suite that reads only one half cannot catch them drifting
  apart; the reviewer/execute pair is the same shape. They read that file, never import it — the "one skill's `tools/` may never import another's" rule is
  untouched. `backlog-retro` splits its suite in two — `retro.test.mjs` (the CLI, spawned as a child process) and `retro-lib.test.mjs` (the modules under
  `tools/lib/`) — and BOTH sit at the `tools/` level on purpose: `test:skills`'s globs are `skills/*/tools/*.test.mjs` and `scripts/*.test.mjs`, so a file
  under `tools/lib/` matches neither and would never be run, which is the same as not existing. Why:
  [invariants.md](docs/subsystems/invariants.md#where-a-test-file-sits-decides-which-runner-executes-it)
- **A jsdom test whose component fetches on mount settles that fetch inside `act()`** — await what it renders, else `settle()` (`test/helpers/settle.ts`) once
  in the suite's render helper. `test/helpers/act-guard.ts` (`setupFilesAfterEnv`) fails any test that logs a React `not wrapped in act(...)` warning, naming
  the component; never filter the warning or mock `console.error` to pass it. Reasoning in `docs/workflows/development.md` (#668).
- **A test that waits for a request it did not await bounds the wait by real time** — `waitUntil` (`test/helpers/wait-until.ts`): fast `setImmediate`
  turns, then real 5 ms sleeps up to a deadline; never a bare count of turns, which a Mongo round trip on a loaded runner outlasts (#753).
  `test/guards/turn-bounded-wait.test.ts` fails any `setImmediate` loop under a numeric bound with no real clock; its closed allowlist admits a deliberate
  negative check, with its reason.
- **"No token" in a suite is `process.env[…] = ''`, never `delete`** — `ConfigModule.forRoot` fills every key that does not exist from the checkout's `.env`,
  so a deleted token comes back as the developer's own (#1044); every reader takes `''` as absent. `test/helpers/env.ts` blanks each `BM_*_TOKEN` that
  `server/src` names, and `test/guards/env-isolation.test.ts` pins both halves.
