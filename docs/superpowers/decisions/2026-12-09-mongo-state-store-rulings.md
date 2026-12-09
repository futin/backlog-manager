# Mongo state store (tiers 1–2) — execution rulings

Plan: [2026-12-09-mongo-state-store.md](https://github.com/futin/backlog-manager/blob/85f6e2d0/docs/superpowers/plans/2026-12-09-mongo-state-store.md). Spec:
[2026-12-09-mongo-state-store-design.md](../specs/2026-12-09-mongo-state-store-design.md). Branch `mongo-state-store`, `52f62318..HEAD`: the server's
settings and Jira state move from JSON files under `~/.backlog-manager/` into MongoDB — a database module with a 503 `database unavailable` filter and a
409 on a compare-and-set conflict, a one-time import per store on first boot (each file renamed `.migrated-<ISO>`), a repository per store, a
`WriteThrough<T>` helper behind the two tier-1 in-memory stores (Jira links, mention marks), an outage sweep over every write route, and the docs and
rules to match.

Rulings made during subagent-driven execution, each as what was decided, why, and what it costs if wrong. The per-task ledger, briefs, reports and reviews
lived under the git-ignored `.superpowers/` and are not kept; the final review and its fix wave are summarised at the end.

## Pre-flight

- **R1 — `test/helpers/mongo.ts` is born in Task 1** with `testMongoUrl()` and `withMongoDown()`, because Task 1's Interfaces produce them; Task 2 adds to
  the same file. Cost if wrong: none, file placement only.
- **R2 — Task 2 ships `seedStore`/`resetStore` and a reusable tier-1 test shape but converts none of the three directly-built tier-1 suites.** Task 7
  converts `test/jira/jira-live.test.ts` and `test/jira/agents-jira-live.test.ts`, Task 8 `test/jira/jira-mentions-store.test.ts`, because the importers
  they need do not exist before then. Cost if wrong: the Task 7 and 8 briefs are a little larger.
- **R3 — one memory replica set per jest run, not one per worker,** as the plan has it; the spec's binding intent (no suite ever reaches the dev stack's
  27018, isolation per suite) holds through one database per test file. Cost if wrong: contention slows jest; moving to one replica set per worker in
  `globalSetup` is a local change.
- **R4 — `main` merged into the branch before Task 1,** so every line the plan cites is measured against current code. Cost if wrong: none (the branch held
  only docs then).

## Tasks 2–6 — settings stores

- **R5 — Task 5 ran as 5a (dashboards) and 5b (tracker sync):** two implementer runs, two commits, one task review each. Cost if wrong: one extra review.
- **R6 — `@nestjs/mongoose` 11 with `mongoose` 8,** not the newest majors: v12 is ESM-only and will not load under ts-jest, and mongoose 9's handshake
  fails under jest 29. Cost if wrong: a later major bump to do.
- **R7 — no mongod binary cache added to CI.** `ci.yml` only calls the `futin/release-kit` reusable workflow and has no step to hook a cache into;
  `test/helpers/global-setup.ts` pins `MONGOMS_DOWNLOAD_DIR=~/.cache/mongodb-binaries` so a later release-kit cache step has a fixed path. Cost if wrong:
  CI downloads mongod on every run. **Open follow-up.**
- **R8 — every `BM_*_FILE` default in the test setup is set with `=`, never `||=`.** A developer's exported path would otherwise reach a suite, and the
  import would rename the developer's real file. Cost if wrong: a suite that relied on an exported override breaks loudly.
- **R9 — the `jira-extra` settings id is gated by the `jira` store's readiness,** because the `jira` import writes it. Cost if wrong: none visible.
- **R10 — a `gitlab-sync.json` that is valid JSON but not an object is refused at import** (the spec's step 3, "a version this code reads"). Cost if wrong:
  a user with `[]` in that file fixes it by hand.
- **R11 — the GitLab poller's interval and repos reads default or skip on ANY error,** logging the ones that are not `DatabaseUnavailableError`. The old
  file reader never threw, so a new throw out of `schedule()` would have ended the poller's chain. Carried into Task 6. Cost if wrong: one extra catch.
- **R12 — a boot sweep that races the first import spawns nothing and re-arms at the default interval,** so the first watchdog sweep can be up to 60 s
  late. Fail-closed is the spec's watchdog rule. Cost if wrong: a crashed run is recovered a minute later after a restart.
- **R13 — commit trailers name the model that actually wrote each commit,** not the plan's literal Opus line. Cost if wrong: cosmetic.
- **R5b-1 — tracker degrade sites catch ANY `readAll()` error as an empty map** (logging non-database ones once); gate sites map only
  `DatabaseUnavailableError` to 503. Same reason as R11: a non-database throw must not end the poller chain. Cost if wrong: one extra catch.
- **R5b-2 — the 15 s tracker sync interval keeps today's write-the-default rule** rather than deleting the document. Cost if wrong: one stray document.
- **R14 — Task 6 ran as 6a (server) and 6b (client copy and `skills/jira`).** 5b alone used 95 of ~100 tool calls and Task 6 was wider; the client and
  skill read only the `configUnreadable` string, so 6a stayed green alone. Cost if wrong: one extra review.

## Tasks 7–8 — tier-1 write-through stores

- **R15 — Task 7 ran as 7a (`WriteThrough<T>` and its own suite) and 7b (the link store and everything that touches it).** 7a is a pure class with no
  Nest, cheap to review alone; 7b spans links, live sessions, agents, the reconciler and the rules. Cost if wrong: one extra review.
- **R16 — the in-memory fake stays for the directly-built suites of R2, and one real-Mongo case round-trips a fully populated link and a pair through a
  restart.** The fake keeps those suites fast and Mongo-independent; the real case proves the schema and fields the fake cannot. Cost if wrong: a mapping
  drift between fake and repository stays invisible in those suites and is caught only by the one real case.
- **R17 — `uncertainSince` stays epoch milliseconds in `jiraMentionMarks`.** The ISO-timestamp constraint governs data imported from files; marks were
  never in a file and only the poller reads them back, which holds epoch milliseconds in memory. A comment at the schema field records it. Cost if wrong:
  one field's type differs from the other collections — a one-line migration later.

## Task 9 — outage sweep, docs and rules

- **R18 — Task 9 ran as 9a (the outage suite, any call site it found, and code-text leftovers: client copy and comments) and 9b (docs, rule files,
  `CLAUDE.md`).** The brief's single `docs:` commit would have carried client copy and test code under a non-releasing type, in one diff too wide for one
  review. Cost if wrong: two commits instead of one, no behaviour difference.

## After the final review

- **R19 — `docs/subsystems/api.md` no longer sends the reader to the spec for the list of gated sites;** it names `test/server/outage.test.ts`, which
  sweeps every gated write route. Lasting docs never cite `docs/superpowers/`, and the spec leaves with this branch's scaffolding. Cost if wrong: the
  read-side degrade sites are described in prose only, with no one list.
- **Two minors from the fix wave's re-review are left open:** a write-through flight already in the air at `dispose()` still carries what was synced
  after it (the outcome stays safe — nothing is lost or resent wrongly), and the import-retry test's "stops on module destroy" check passes even with the
  timer clear removed. Cost if wrong: one weak assertion and one benign extra send at shutdown.

## Settled without a ruling, reported here

- **The plan says a Jira Run with Mongo down answers 200 and only reports `saveError`.** It answers 503: dispatch reads the Jira settings before it adds
  the link, and that read is refused. The code is the faithful reading of the spec; the plan's sentence is wrong. Run-then-`saveError` is covered by the
  link store's add-link case.
- **`DashboardsView.file` stays on the wire, unused,** since the dashboards store left its file. Removing it is a shared-type change for a later cleanup.

## Final review and fix wave

The whole-branch review (Opus) found no Critical issue, two Important and four should-fix items; one fix wave closed all six, each with a test shown red
before its fix:

- the watchdog sweep now survives any settings-read error and re-arms, instead of rethrowing out of a `void` tick;
- a store import that fails while Mongo stays up is retried with an unref'd backoff from 2 s to 5 min, uncapped (the reason is in `scheduleRetry`'s
  comment), instead of waiting for a restart;
- the Jira session reconciler arms once the link store has loaded;
- `flush()` after `dispose()` refuses while entries are dirty, and a mention reply racing shutdown answers 503 without posting;
- the mentions readiness-gate tests are pinned to ids only the gate can refuse;
- the Suggest card and `settings/` docs were corrected;
- also: server state-change refusals map to 503, and the watchdog config read returns a copy of the defaults.
