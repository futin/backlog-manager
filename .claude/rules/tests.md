---
paths: ["test/**", ".claude/rules/**"]
---

# Rules scoped to these paths — CLAUDE.md repeats only the cross-cutting ones' headlines; a reason is at the enforcing code or in docs/subsystems/invariants.md

- **Every `.claude/rules/` file carries `paths:` and says what to obey; the mechanism's home is the code.** A file without `paths:` loads in every session.
  Bullets only, at most one `invariants.md` link each, 80 words without one and 120 with; a linked CLAUDE.md bullet is headline and link, byte-equal in the rule
  file that fences the rule (`test/guards/claude-rules.test.ts`). A glob fires on a `Read`, never on `Write`, `Grep`, `Glob` or `codegraph_explore`: open the
  matching rule file yourself before such an edit. Why:
  [invariants.md](docs/subsystems/invariants.md#path-scoped-clauderules-reach-a-headless-run-in-a-linked-worktree-task-35)
- **A suite that hands an app to supertest listens once, on `127.0.0.1`, via `listenLoopback` (`test/helpers/app.ts`)** — never on the wildcard, never per
  request, and never papered over with `jest.retryTimes`. `watchdog-sweep.test.ts` alone passes `createApp({ listen: true })`.
  `test/guards/supertest-bind.test.ts` pins it; the helper's header says why.
- **A jsdom suite's fixture dates are relative to the clock the assertion runs under** — `daysAgoDate`/`daysAgoStamp` (`test/helpers/dates.ts`), never an
  absolute literal: staleness reads the real clock, so a literal expires (bug-44). `test/guards/fixture-clock.test.ts` guards `*.test.tsx`; `.ts` suites pass
  `now` explicitly. A literal behind a name passes the guard, so only a commented exception may use one.
- **Jest suites sit one level down in `test/<feature>/`; node suites sit beside the tool they cover, and the node globs do not descend, so a node suite one
  level deeper never runs** — never at the top of `test/`; `test/guards/` for a source guard across the repo; jsdom by docblock. Node suites are
  `skills/*/tools/*.test.mjs` and `scripts/*.test.mjs`. The prose cases for groom's stamp order and its `Groomed on disk only` line (orchestrate's half
  included) and for execute's pre-review checks (the reviewer's half included) live in `skills/backlog/tools/backlog.test.mjs`, which reads those files and
  never imports them. Why:
  [invariants.md](docs/subsystems/invariants.md#where-a-test-file-sits-decides-which-runner-executes-it)
- **A jsdom test whose component fetches on mount settles that fetch inside `act()`** — await what it renders, else `settle()` (`test/helpers/settle.ts`) once
  in the suite's render helper. `test/helpers/act-guard.ts` (`setupFilesAfterEnv`) fails any test that logs a React `not wrapped in act(...)` warning, naming
  the component; never filter the warning or mock `console.error` to pass it. The guard's header says why (#668).
- **A test that waits for a request it did not await bounds the wait by real time** — `waitUntil` (`test/helpers/wait-until.ts`): fast `setImmediate`
  turns, then real 5 ms sleeps up to a deadline; never a bare count of turns, which a Mongo round trip on a loaded runner outlasts (#753).
  `test/guards/turn-bounded-wait.test.ts` fails any `setImmediate` loop under a numeric bound with no real clock; its closed allowlist admits a deliberate
  negative check, with its reason.
- **"No token" in a suite is `process.env[…] = ''`, never `delete`** — `ConfigModule.forRoot` fills every key that does not exist from the checkout's `.env`,
  so a deleted token comes back as the developer's own (#1044); every reader takes `''` as absent. `test/helpers/env.ts` blanks each `BM_*_TOKEN` that
  `server/src` names, and `test/guards/env-isolation.test.ts` pins both halves.
