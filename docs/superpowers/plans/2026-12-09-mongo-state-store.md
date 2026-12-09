# Mongo State Store (tiers 1–2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**This plan specifies behaviour and exact test cases, never literal code** (an override of the writing-plans template, from the user's global rules): each
task gives signatures, exact values and edge cases; the implementer writes the bodies and may disagree with a name if the code argues otherwise, saying
so in the task's commit body. Size budgets below are soft.

**Goal:** Move the server's tier-1 (Jira links, mentions, reply marks) and tier-2 (Jira settings, dashboards, time zone, tracker / GitLab sync, watchdog)
state from JSON files into one loopback-only MongoDB per machine, through Mongoose, with a once-per-store import of the existing files.

**Architecture:** A `DatabaseModule` owns the connection (`bufferCommands: false`, 2 s server selection) and one error type that every route maps to 503.
Tier-2 stores become async repositories read on every use; tier-1 stores keep memory as the truth, loaded at boot, written through per document with a
dirty set. A `MigrationService` imports each file once, gates each store until its import (and tier-1 load) is done, and renames the file `.migrated-<ISO>`.

**Tech Stack:** NestJS 11, `@nestjs/mongoose` + `mongoose` (current majors), MongoDB official image (pinned major, single-node replica set `rs0`),
`mongodb-memory-server` (`MongoMemoryReplSet`) for jest, ts-jest.

**Spec:** `docs/superpowers/specs/2026-12-09-mongo-state-store-design.md` — read it whole before Task 1; every task cites its section.

## Global Constraints

- Mongo is published ONLY on loopback: `127.0.0.1:${BM_MONGO_PORT:-27018}:27017`. Never `0.0.0.0`. No auth; no secrets in Mongo (tokens stay in `.env`).
- `BM_MONGO_URL` is the one connection variable. Host default `mongodb://127.0.0.1:27018/backlog-manager?replicaSet=rs0&directConnection=true`; inside
  compose it is set by topology to `mongo:27017` (same database name and replica-set parameters).
- Connection: `bufferCommands: false`, `serverSelectionTimeoutMS` 2000. The app boots with Mongo down; Mongoose reconnects in the background.
- The 503 body is `{ error: 'database unavailable' }` everywhere (the repo's `HttpException({ error })` shape).
- Import refusal copy (exact): `<file> cannot be imported: <reason> — fix the file and restart; nothing was written` (503).
- Settings conflict copy (exact): `settings changed while saving — try again; nothing was written` (409).
- Jira settings copy (exact): `Jira settings cannot be read — <reason>`, or `Jira settings cannot be read` where no reason is shown; `jira.mjs status`'s line
  label becomes `Jira settings:`.
- Timestamps stay ISO strings in Mongo exactly as the files hold them. No TTL index anywhere.
- No skill, `jira.mjs`, `tick.mjs`, `review.mjs` or `orchestrate.mjs` ever talks to Mongo. `review.json`, `tick.json`, `headless.json` and
  `orchestrator-control/` stay files; `DispatchRecordsService` stays memory.
- The server never writes git; never spawns git synchronously (unchanged rules).
- Every `.claude/rules/*.md` edit keeps `test/guards/claude-rules.test.ts` green (bullets only, at most one anchor each, headline byte-equal to CLAUDE.md).
- New authored text wraps at 160 columns; comments explain why, at the repo's density.
- Commits: `git add <paths>` then `git commit` (never `-A`); conventional prefixes; end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Verification must never boot against the developer's real `~/.backlog-manager/`**: the first real import renames real files. Every manual run in this
  plan sets `HOME` (or every `BM_*_FILE` and `BM_MONGO_URL`) to a scratch location. The first real import is the user's step, after merge.
- Local test runs are scoped (CLAUDE.md): run the suites a task touches plus every guard that greps a symbol the task adds a caller of
  (`grep -l <symbol> test/`). CI runs the full suite.

**Deviation from the spec, stated:** the spec's Testing section says "one `MongoMemoryReplSet` per jest worker". This plan starts ONE per jest run in
`globalSetup` and isolates by database name per suite file. Reason: a `mongod` per worker multiplies startup time and RAM by the worker count for no
isolation a distinct database does not already give. The reviewer may overrule.

## Review Focus

1. **Boot with Mongo down, then Mongo comes up.** Every store refuses (503) until its import and load finish, then serves — without a restart. Test in
   Task 2 (`migration resumes on reconnect`) and Task 7 (`link store serves after a late load`).
2. **A jest run that forgets `BM_MONGO_URL` or a `BM_*_FILE`.** It must never reach port 27018 or the real settings directory. Test in Task 1 (guard).
3. **Two browser tabs saving different dashboard field families at once.** Both land; a third conflicting write answers the 409 copy. Test in Task 3.
4. **A reply whose `answeredAt` write fails after Jira answered 2xx.** The route answers 2xx; no second POST is ever possible. Test in Task 8.
5. **A hand-edited `jira.json` that does not parse at first boot.** The Jira store refuses with the import copy at every boot until fixed; fixing and
   restarting imports it; nothing is renamed meanwhile. Test in Task 6.

---

### Task 1: Database runtime, 503 mapping, health, compose, test Mongo

Spec: "Runtime and connection", "Mongo unavailable" (first paragraph, `GET /api/health`), "Security", "Testing" (first bullet), "Where the import reads from".

**Files:**
- Modify: `package.json` (deps `mongoose`, `@nestjs/mongoose`; devDep `mongodb-memory-server`), `pnpm-lock.yaml`
- Create: `server/src/database/database.module.ts`, `server/src/database/mongo-url.util.ts`, `server/src/database/database-unavailable.error.ts`,
  `server/src/database/database-unavailable.filter.ts`, `server/src/database/db-state.service.ts`
- Modify: `server/src/app.module.ts`, `server/src/main.ts` (register the filter globally — or `APP_FILTER` in `DatabaseModule`, implementer's choice),
  `server/src/health/health.controller.ts`
- Modify: `docker-compose.yml` (mongo service, named volume, `server.depends_on`, `BM_MONGO_URL` topology value), `.env.example` (`BM_MONGO_PORT`, `BM_MONGO_URL`)
- Modify: `test/helpers/global-setup.ts`, `test/helpers/global-teardown.ts`, `test/helpers/env.ts`
- Modify: `.github/workflows/ci.yml` — cache the downloaded `mongod` binary (`~/.cache/mongodb-binaries`, keyed on the `mongodb-memory-server` version in
  `pnpm-lock.yaml`), so CI does not download it on every run (spec "Testing")
- Modify: `.claude/rules/security.md` (one bullet: Mongo is unauthenticated, loopback-only, never published by `tailnet`), `CLAUDE.md` only if the
  `claude-rules` guard demands a headline (it should not: the rule is path-scoped)
- Test: `test/server/database.test.ts`, `test/guards/compose-env.test.ts` (extend), `test/guards/test-mongo.test.ts` (new)

**Interfaces:**
- Produces: `mongoUrl(env?: NodeJS.ProcessEnv): string`; `class DatabaseUnavailableError extends Error` (`message` defaults to `database unavailable`;
  optional `status?: 503 | 409` is NOT added — one status); `isDriverUnavailable(err: unknown): boolean` (true for `MongoServerSelectionError`,
  `MongoNetworkError`, `MongoNotConnectedError`, `MongoNetworkTimeoutError`, and for any operation attempted while `connection.readyState !== 1`);
  `asUnavailable<T>(op: () => Promise<T>): Promise<T>` (runs `op`, rethrows driver-unavailable errors as `DatabaseUnavailableError`, anything else as is);
  `DbStateService.connected(): boolean`; `DatabaseModule` (global, exports `DbStateService`); health payload `{ ok: true; bootedAt: string; db: 'connected' | 'unavailable' }`.
- Produces (tests): `test/helpers/mongo.ts` — `testMongoUrl(): string` (this suite file's own database on the run's replica set);
  `withMongoDown<T>(app: INestApplication, fn: () => Promise<T>): Promise<T>` — closes THIS app's Mongoose connection (`getConnectionToken()`), runs `fn`,
  then reopens it on `testMongoUrl()` and waits for `connected`, also when `fn` throws. It is the only "Mongo down, then back" mechanism in this plan: no
  suite ever stops the shared memory server, which every worker uses.

- [ ] **Step 1: Write failing tests** in `test/server/database.test.ts`:
  - `mongoUrl({})` → `mongodb://127.0.0.1:27018/backlog-manager?replicaSet=rs0&directConnection=true`; `mongoUrl({ BM_MONGO_URL: 'mongodb://x:1/y' })` → that value.
  - A route that throws `DatabaseUnavailableError` (a tiny test controller in the suite's own module) answers `503 { error: 'database unavailable' }`.
  - `asUnavailable` turns a thrown `MongoServerSelectionError` into `DatabaseUnavailableError`, and passes a `TypeError` through unchanged.
  - `GET /api/health` answers `db: 'connected'` against the test Mongo, and `db: 'unavailable'` for an app built with `BM_MONGO_URL` pointing at a closed
    port (`mongodb://127.0.0.1:1/x?directConnection=true`) — and that app still boots and answers `/api/health` within 3 s (no buffering hang).
  - Use `listenLoopback` (`.claude/rules/tests.md`).
- [ ] **Step 2: Extend `test/guards/compose-env.test.ts`:** the compose `mongo` service's every `ports:` entry starts with `127.0.0.1:`; `server.depends_on.mongo.condition`
  is `service_started` (never `service_healthy`); `server.environment.BM_MONGO_URL` names host `mongo` and `replicaSet=rs0`; the mongo `command` includes
  `--replSet rs0` and `--bind_ip_all` only inside the container; `docker-compose.run.yml` declares no `mongo` service (it inherits).
- [ ] **Step 3: New guard `test/guards/test-mongo.test.ts`:** in a jest worker, `process.env.BM_MONGO_URL` is set and does not contain `:27018`; all eight
  `BM_JIRA_FILE`, `BM_JIRA_LINKS_FILE`, `BM_JIRA_MENTIONS_FILE`, `BM_DASHBOARDS_FILE`, `BM_TIMEZONE_FILE`, `BM_TRACKER_SYNC_FILE`, `BM_GITLAB_SYNC_FILE`,
  `BM_WATCHDOG_FILE` are set and none resolves under `os.homedir()`'s real `.backlog-manager`; and `BM_MONGO_URL` starts with
  `process.env.BM_TEST_MONGO_BASE` (so an exported URL on any port, not just `:27018`, fails the guard) (compare against the home captured in `global-setup`, since
  a suite may change `HOME`).
- [ ] **Step 4: Run** `pnpm exec jest test/server/database.test.ts test/guards/compose-env.test.ts test/guards/test-mongo.test.ts` — expect FAIL (modules missing).
- [ ] **Step 5: Implement.**
  - `global-setup.ts` starts one `MongoMemoryReplSet` (`replSet: { count: 1 }`), exports its base URI into `process.env.BM_TEST_MONGO_BASE` (inherited by
    forked workers, the same mechanism as `TZ` — see that file's header); `global-teardown.ts` stops it.
  - `env.ts` sets `BM_MONGO_URL` with `=`, not `||=` (the reasoning of its token block at `:112-117`: a developer's exported value is exactly the one
    that must not reach a test), to `testMongoUrl()` — base URI + a database name unique per suite file (`bm-<worker id>-<random>`) — and adds temp
    defaults for `BM_DASHBOARDS_FILE`, `BM_WATCHDOG_FILE`, `BM_TIMEZONE_FILE`, `BM_JIRA_MENTIONS_FILE` beside the four it already has, each with the
    same header style ("its untouched default is the developer's real …, which the import would RENAME").
  - `DatabaseModule`: `MongooseModule.forRootAsync` reading `mongoUrl()` via `ConfigService`, with the Global Constraints options; `DbStateService` reads
    `connection.readyState === 1`. The connection error at boot must not reject the module init.
  - Compose: `mongo` service (official image, pinned major, `command: ['--replSet', 'rs0', '--bind_ip_all']`, healthcheck that runs `rs.initiate()`
    idempotently and reports ok once primary — the healthcheck is for humans and `docker ps`, the server does not wait on it), named volume `mongo-data`
    at `/data/db`, ports `127.0.0.1:${BM_MONGO_PORT:-27018}:27017`. The replica set's member host must be `mongo:27017` so in-network clients resolve it;
    the host URL uses `directConnection=true` and therefore does not need that name.
- [ ] **Step 6: Run** the three suites — expect PASS. Then `grep -l "AppModule" test/ -r | head -20` and run 3 of those suites (one each from `jira/`,
  `agents/`, `tracker/`) to prove the app still boots under the test Mongo.
- [ ] **Step 7: Commit** `feat(server): mongo connection, 503 mapping, health db field, test mongo`.

### Task 2: Migration framework and store gate

Spec: "First-boot import" (all of it), "The import keeps every entry raw", "Mongo unavailable" (refusal until import).

**Files:**
- Create: `server/src/database/migration.service.ts`, `server/src/database/store-importer.ts` (types), `server/src/database/migration.schemas.ts`
  (`migrations`, `importUnplaced`)
- Modify: `server/src/database/database.module.ts` (provide and export `MigrationService`)
- Create: `test/helpers/mongo.ts` additions — `seedStore(app: INestApplication | TestingModule, store: StoreName, raw: unknown): Promise<void>` (via
  `MigrationService.importFromValue`), `resetStore(app: INestApplication | TestingModule, store): Promise<void>` (drops the store's collections and its
  `migrations` row, empties its memory, re-runs its import so it is ready again). Both need a Nest context — a bare `Connection` has no `MigrationService`.
  `test/helpers/jira-links-env.ts` opens NO Mongo connection (it runs in every suite, jsdom ones included — `jest.config.ts:26`): it keeps minting a
  fresh, absent `BM_JIRA_LINKS_FILE` / `BM_JIRA_MENTIONS_FILE` per test, which the importers then record as `none`. The suites that build the tier-1
  services directly — `new JiraLiveService()` in `test/jira/jira-live.test.ts` and `test/jira/agents-jira-live.test.ts`, and the mentions store in
  `test/jira/jira-mentions-store.test.ts` — switch to a suite-local `async` factory that builds a `TestingModule` with `DatabaseModule` and the store's
  module, calls `resetStore`, awaits `whenReady`, and returns the service; each suite closes its module in `afterEach`/`afterAll`. Their sync reads after
  construction (`jira-live.test.ts:42,226,329`) stay sync, because the factory returns only once the store is loaded.
- Test: `test/server/migration.test.ts`

**Interfaces:**
- Produces: `type StoreName = 'jira' | 'jira-links' | 'jira-mentions' | 'dashboards' | 'timezone' | 'tracker-sync' | 'gitlab-sync' | 'watchdog'`.
- Produces: `interface StoreImporter { store: StoreName; file(): string; badRule: 'empty' | 'refuse'; parse(text: string): { ok: true; raw: unknown } | { ok: false; reason: string };
  write(raw: unknown, session: ClientSession): Promise<{ imported: number; unplaced: number }>; load?(): Promise<void>; models(): Model<unknown>[] }` —
  `models` lists the store's Mongoose models, for the index build below; `parse` applies the store's
  own version / shape check; `write` upserts on each document's unique key and writes `importUnplaced` rows; `load` (tier 1 only) fills memory.
- Produces: `MigrationService.register(importer: StoreImporter): void`; `assertReady(store: StoreName): void` (throws `DatabaseUnavailableError`, or for a
  `refuse` store whose file is bad, a `DatabaseUnavailableError` whose message is the import refusal copy); `isReady(store): boolean`;
  `whenReady(store): Promise<void>`; `importFromValue(store, raw)` (used by `seedStore`: write + record `imported` + load, no file).
- Produces: `migrations` document `{ _id: StoreName, status: 'imported' | 'none' | 'bad', at: string, from: string | null, imported: number, unplaced: number }`;
  `importUnplaced` document `{ store, entry, reason, at }`.

Behaviour: runs every registered importer at `onApplicationBootstrap` IF connected, without delaying boot when not (no `await` on a down connection); runs
again on every Mongoose `connected` event until every store is ready. Per store, the spec's steps 1–5 in order. Import write and `migrations` record go in
one transaction; the rename comes after the commit (a crash between commit and rename leaves a recorded store whose file is never read again — step 1
skips it). Lost volume: no record, no live file, one or more `<name>.migrated-*` files → import the newest by name (ISO sorts), warn naming it, and do NOT
rename it again.

Indexes: the connection runs with `autoIndex: false`; at `onApplicationBootstrap` when already connected, and on every later `connected` event — in both
cases BEFORE any import — the service calls `createIndexes()` on every model the registered importers declare (`StoreImporter.models()`). On a normal boot
the `connected` event fires before the service listens, so the bootstrap path is the one that builds them. With `bufferCommands: false`, Mongoose's own boot-time index build would fail
on a Mongo-down boot and never retry; this handler is what builds them after a late connect. A failed index build leaves the store not ready.

Guard: this service renames files, so `test/guards/server-write-paths.test.ts`'s `WRITERS` table (`:31-45`) gains `database/migration.service.ts` with the
eight default store paths. Each of Tasks 3–8 removes the row of the util it stops writing from (Task 3: `gitlab/sync-config.util.ts`,
`settings/timezone-config.util.ts`; Task 4: `orchestrator/watchdog-config.util.ts`; Task 5: `agents/dashboards/dashboards-file.util.ts`,
`tracker/sync-config.util.ts`; Task 6: `jira/config.util.ts`; Task 7: `jira/links.store.ts`; Task 8: `jira/mentions.store.ts`) and runs that guard.

- [ ] **Step 1: Write failing tests** with a fake importer (store `'timezone'`, a JSON file in a temp dir):
  - missing file → record `{ status: 'none', imported: 0 }`, store ready.
  - good file → documents written, record `imported` with the count and `from` = the path, file renamed to `<name>.migrated-<ISO>` (assert by regex
    `/\.migrated-\d{4}-\d{2}-\d{2}T/`), store ready.
  - idempotent: run the import twice with the rename stubbed to throw the first time → second run imports nothing new (count of documents unchanged),
    records once.
  - bad file with `badRule: 'empty'` → nothing imported, record `bad`, file byte-identical, store ready; a third boot does not retry (importer's `write` not called).
  - bad file with `badRule: 'refuse'` → nothing recorded, file byte-identical, `assertReady` throws with message
    `<path> cannot be imported: does not parse as JSON — fix the file and restart; nothing was written`; fixing the file and re-running imports it.
  - lost volume: no record, no file, two files `x.json.migrated-2026-01-01T00-00-00.000Z` and `x.json.migrated-2026-02-01T00-00-00.000Z` → imports the
    February one, warns once naming it, neither file renamed.
  - `assertReady` throws `DatabaseUnavailableError('database unavailable')` before the import ran; `whenReady` resolves after it.
  - `migration resumes on reconnect`: an app booted with an unreachable URL has every store not ready; pointing a second app instance at the test Mongo is
    not the same thing — instead, call the service's reconnect handler directly after swapping the connection in the test module (implementer picks the
    seam; the assertion is: not ready → handler fires on `connected` → ready, no restart).
  - an `importUnplaced` row is written for an entry the fake importer rejects, with `{ store, reason }` and the raw entry.
  - indexes on a normal boot: an app booted with Mongo up has the fake importer's unique index before its first request.
  - indexes after a late connect: an app booted down, then connected through `withMongoDown`'s reopen, has the fake importer's unique index (assert via
    `collection.indexes()`), and a duplicate insert then fails.
  - `server-write-paths.test.ts` passes with the `migration.service.ts` row.
- [ ] **Step 2: Run** `pnpm exec jest test/server/migration.test.ts` — FAIL.
- [ ] **Step 3: Implement** the service and the test helper. `seedStore` replaces a suite's old "write `BM_*_FILE` before boot" pattern: it calls
  `importFromValue`, so seeded data goes through the SAME importer as a real file.
- [ ] **Step 4: Run** — PASS. **Step 5: Commit** `feat(server): store import and readiness gate`.

### Task 3: Settings documents (compare-and-set), time zone, GitLab sync

Spec: Collections → `settings` row, "Mongo unavailable" → GitLab poller bullet, "Reads that render" (TimeZoneGroup copy), "First-boot import" step 3 (timezone
is `empty`, gitlab-sync is `refuse`).

**Files:**
- Create: `server/src/settings/settings.repository.ts`, `server/src/settings/settings.schema.ts`, `server/src/settings/settings-conflict.error.ts`
- Modify: `server/src/settings/timezone-config.util.ts` (keep `timeZoneFile`, `canonicalTimeZone`; read/write become a `TimeZoneRepository` in
  `server/src/settings/timezone.repository.ts` + an importer), `server/src/settings/timezone.controller.ts`, `server/src/settings/settings.module.ts`
- Modify: `server/src/gitlab/sync-config.util.ts` (keep `gitlabSyncFile` and the interval parser), new `server/src/gitlab/gitlab-sync.repository.ts` + importer,
  `server/src/gitlab/gitlab.controller.ts`, `server/src/gitlab/poller.service.ts`, `server/src/gitlab/gitlab.module.ts`
- Modify: `client/src/components/settings/TimeZoneGroup.tsx:44` copy
- Test: `test/settings/settings-repository.test.ts` (new), the existing time-zone and GitLab-sync suites (convert from file fixtures to `seedStore`)

**Interfaces:**
- Produces: `SettingsRepository.get(id: SettingsId): Promise<{ value: unknown; rev: number } | null>`;
  `SettingsRepository.update<T>(id: SettingsId, apply: (raw: unknown) => T): Promise<T>` — read, `apply` to the raw value, `findOneAndUpdate({ _id, rev },
  { value, rev: rev + 1 })` (upsert with `rev: 1` when absent); no match → re-read and re-apply ONCE, then throw `SettingsConflictError` (409, the Global
  Constraints copy). `type SettingsId = 'timezone' | 'dashboards' | 'watchdog' | 'gitlab-sync' | 'jira-extra'`. Every call goes through `assertReady`.
- Produces: the 409 mapping — `SettingsConflictError` is answered `409 { error: 'settings changed while saving — try again; nothing was written' }` by
  Task 1's global filter, extended here to catch it (one filter, two error types).
- Produces: `TimeZoneRepository.read(): Promise<string | null>`, `.write(zone: string | null): Promise<string | null>`;
  `GitlabSyncRepository.readInterval(): Promise<SyncInterval>`, `.writeInterval(i: SyncInterval): Promise<void>`. Both throw `DatabaseUnavailableError` on
  Mongo-down; the GitLab POLLER catches it and uses `DEFAULT_GITLAB_INTERVAL` (`1m`), the route answers 503.

- [ ] **Step 1: Failing tests** (`settings-repository.test.ts`): two concurrent `update('dashboards', …)` calls touching different keys both land (final
  value has both keys, `rev` = 2); a conflict that persists past the one retry (inject a concurrent writer that bumps `rev` between every read and write)
  throws `SettingsConflictError` with the exact copy and leaves the stored value as the competing writer left it; `get` on an absent id → `null`;
  `update` before the store is ready throws `DatabaseUnavailableError`.
- [ ] **Step 2: Failing tests** in the converted time-zone suite: a seeded `{ timeZone: 'Europe/Belgrade' }` reads back; `POST /api/settings/timezone`
  writes and `GET` returns it; a bad `timezone.json` at boot → record `bad`, `GET` answers `timeZone: null`, a POST then writes normally; Mongo-down →
  `GET` and `POST` answer 503. GitLab suite: seeded `5m` reads `5m`; Mongo-down → the poller's interval read (`gitlab/poller.service.ts:158`, used by
  `schedule()`) degrades to `1m`; `GET /api/gitlab` (`@Get()`) answers 200 — `poller.payload()` reads the interval in both branches
  (`gitlab/poller.service.ts:280,329`, never cached per the field comment at `:66`), so `payload()` becomes async and its `interval` degrades the same way:
  seeded `5m` → `interval: '1m'` while down, `'5m'` once Mongo answers; `@Post('sync')` answers 503; a bad `gitlab-sync.json` refuses with the import copy.
- [ ] **Step 3: Run** these suites — FAIL. **Step 4: Implement**; change the TimeZoneGroup line to `Stored in the API host's database — ` + the rest of
  the existing sentence unchanged; update the client suite that asserts that text, if any (`grep -rl "timezone.json" test/`).
- [ ] **Step 5: Run** the suites plus `grep -l "readTimeZone\|writeTimeZone\|readGitlabInterval\|writeGitlabInterval" -r test/` hits — PASS.
- [ ] **Step 6: Commit** `feat(settings): time zone and gitlab sync in mongo`.

### Task 4: Watchdog settings

Spec: Collections → `settings`; "Mongo unavailable" → Watchdog bullet; "Reads that render" (WatchdogGroup copy); step 3 (`refuse`).

**Files:**
- Modify: `server/src/orchestrator/watchdog-config.util.ts` (keep `watchdogFile`, `watchdogEnvOff`, `clampWatchdogConfig`, the defaults; read/write move to
  `server/src/orchestrator/watchdog-config.repository.ts` + importer); callers `server/src/agents/watchdog.service.ts:214,321,406`,
  `server/src/agents/agents.controller.ts`, `server/src/orchestrator/watchdog-state.service.ts:332,380`, `server/src/orchestrator/pause-control.util.ts`
  (comment only), `server/src/orchestrator/orchestrator.service.ts:397` (`annotate()` caller); `server/src/tick/tick.service.ts` is NOT touched — it
  injects only `RegistryService` (`:114`) and names the watchdog reader in a comment (`:11`)
- Modify: `test/guards/server-layering.test.ts:103-107` — the `writeWatchdogConfig` assertion becomes: `watchdog.service.ts` holds the config write (through
  `WatchdogConfigRepository`), `agents.controller.ts` does not
- Modify: `client/src/components/settings/WatchdogGroup.tsx:283`
- Test: the existing `test/watchdog/*` suites that write `BM_WATCHDOG_FILE` (convert to `seedStore`), plus new cases below

**Interfaces:**
- Produces: `WatchdogConfigRepository.read(): Promise<WatchdogConfig>` (clamped; absent document → `DEFAULT_WATCHDOG_CONFIG`; throws on Mongo-down),
  `.write(patch: unknown): Promise<WatchdogConfig>` (through `SettingsRepository.update`, 400s unchanged).
- `WatchdogStateService.spawningEnabled(config: WatchdogConfig)` loses its default argument — every caller passes the config it read.

Per call site (the spec asks the plan to list each): sweep (`watchdog.service.ts:321`) — gate: on `DatabaseUnavailableError` spawn nothing, log
`watchdog: settings unavailable (database unavailable) — no spawns this sweep` once per outage (reset on the next successful read), keep the timer;
`status()` (`:214`) — decorates `GET` watchdog status: 503; settings POST — gate: 503; `watchdog-state.service.ts:380` is `annotate()`, which decorates
each run in the runs payload (`orchestrator.service.ts:397`): degrade — the runs request reads the config ONCE and passes it in (`annotate(run, config |
null)`, keeping the one-read rule its comment at `:376-379` gives), `null` on a throwing read, and `annotate` then returns `undefined` for every run (no
watchdog strip); the runs route answers 200. `GET /api/ticks` does not read the watchdog config and answers 200 throughout.

- [ ] **Step 1: Failing tests:** seeded config round-trips; POST patch persists (two field families in parallel both land, via Task 3's repository);
  Mongo-down during a sweep with a crashed run present → no spawn call is made, one warn line, and after Mongo answers the next sweep spawns; `GET` status
  answers 503 while down; the runs route answers 200 with no `watchdog` field on the crashed run while down, and with it once Mongo answers; `GET
  /api/ticks` answers 200 while down; a bad `watchdog.json` → refuse copy. Use `withMongoDown` (Task 1) for every "while down" case.
- [ ] **Step 2–4:** run (FAIL) → implement; WatchdogGroup copy becomes `These values live on the API host, in its database — not this browser's storage.`
  with the rest of the sentence unchanged → run the watchdog suites plus `grep -l "readWatchdogConfig\|spawningEnabled" -r test/` hits (PASS).
- [ ] **Step 5: Commit** `feat(watchdog): watchdog settings in mongo, sweep spawns nothing while down`.

### Task 5: Dashboards settings and tracker sync

Spec: Collections → `settings` (`dashboards`) and `trackerSync`; "Mongo unavailable" → Gates (dispatch, tracker), Stop/release/abort, Tracker poller.

**Files:**
- Modify: `server/src/agents/dashboards/dashboards-file.util.ts` (keep validators, `keptRows`, `normaliseOrder`, constants; `readDashboardsFile` /
  `writeDashboardsFile` become `DashboardsRepository` in `server/src/agents/dashboards/dashboards.repository.ts` + importer), `dashboards.service.ts:64,109,120,295-297`,
  `dashboards.controller.ts`, `server/src/registry/registry.service.ts` (comment only — confirm it does not call the reader)
- Modify: `server/src/tracker/sync-config.util.ts` (keep `syncConfigFile`, the interval parser; read/write → `server/src/tracker/tracker-sync.repository.ts`
  + importer, collection `trackerSync` `{ repo, interval }` unique on `repo`), `server/src/tracker/poller.service.ts:618,895-901,913-917,954,1037,1059`,
  `server/src/tracker/pulls.service.ts:408,424,778`, `server/src/orchestrator/remote-runs.service.ts:51`, `server/src/orchestrator/tracker-sync.controller.ts`,
  and every other `syncOffBlock` caller (`grep -rn syncOffBlock server/src`) including the items write paths and `plan()`
- Test: `test/dashboards/*`, `test/tracker/*`, `test/github/*`, `test/orchestrator/*` suites that write those files (convert), plus new cases

**Interfaces:**
- Produces: `DashboardsRepository.read(): Promise<DashboardsRead>` with today's three outcomes renamed for the medium: `'stored' | 'default' | 'unavailable'`
  (`default` = no document; `unavailable` = Mongo down or not ready — never thrown from this method, because two callers need the value), and
  `.update(mutate: (value, raw) => unknown): Promise<void>` (CAS, throws on down).
- Per call site: launch / dispatch (`dashboards.service.ts`' dispatch path) — gate: `unavailable` → 503; Stop, release, the abort's dashboard stop —
  `unavailable` reads as today's `unreadable` (home alone) and proceeds; the four dashboards POSTs — 503 (replacing today's `DashboardsFileUnreadable` 409,
  which goes away with the file); `GET /api/dashboards/offers` and the other dashboards reads — 503.
- Produces: `TrackerSyncRepository.readAll(): Promise<Map<string, SyncInterval>>` (throws on down), `.write(repo: string, interval: SyncInterval): Promise<void>`
  (upsert by `repo`; `15s` default is not stored — keep today's rule for what writing the default does). `intervalFor(map, repo)` becomes a pure function
  over that map. `syncOffBlock(projectPath)` becomes async, answering `string | null` as today OR throwing `DatabaseUnavailableError` (→ 503 at every
  route); `plan()` catches it per item and blocks the item with reason `database unavailable`.
- Tracker poller: reads the map once per tick; on down it uses `15s` for every repo (today's unreadable branch) and keeps sweeping.
- Per tracker call site — degrade (catch, use an empty map, so `intervalFor` answers `15s`): `tracker/poller.service.ts:618,954,1037,1059` (timing),
  `:891-901` (the items list's interval display), `orchestrator/remote-runs.service.ts:51` (drops `off` repos from the remote-runs derivation: while down
  every repo is treated as `15s`, so none is dropped); gate (503): `syncOffBlock` (`:913-917`) and every caller of it — `tracker/pulls.service.ts:408,424,
  778`, `agents/agents.service.ts:432,661,913,1333`, `agents/items-abort.service.ts:89`, `items/sources/github.source.ts:1335` — and the
  `tracker-sync.controller.ts` POST. The abort's `syncOffBlock` (`items-abort.service.ts:89`) runs before its dashboard stop, so an abort on a tracker
  project answers 503 while down and stops nothing; the "home alone" read applies to Stop and release only.
- Bad-file rule: `dashboards` and `tracker-sync` are `refuse` stores — every write answers the import refusal copy (503) until the file is fixed; the
  import is retried at each boot.

- [ ] **Step 1: Failing tests:** dashboards — two concurrent POSTs to `/api/dashboards/home` and `/api/dashboards/settings` both land; a seeded file with a
  malformed remote entry and an unknown top-level key round-trips both after an unrelated POST (the #349/#420/#588 rule); Mongo-down → a launch to a
  remote answers 503 and makes no outbound call, a Stop of a run dispatched home succeeds, a Stop of a run whose record names a remote answers
  `<id> was dispatched to <machine>, which is no longer configured` (409). Tracker — a repo named `acme/web.app` (dot) round-trips; seeded `off` makes the
  item write paths answer today's sync-off 409; Mongo-down → the same write answers 503 `database unavailable` (not 409), `plan()` blocks the item with
  reason `database unavailable`, the poller still sweeps at `15s`; a bad `tracker-sync.json` → refuse copy. While down (`withMongoDown`): the items list
  answers 200 with `15s` for a repo seeded `off`, and the runs route answers 200 with that repo's remote run included in `remote` (it is dropped once
  Mongo answers and `off` is read again); an abort on that tracker project answers 503. Dashboards: a bad `dashboards.json` → every dashboards write answers the refuse copy,
  the file is byte-identical, and a fixed file is imported at the next boot; a release of a run dispatched home succeeds while down. Settings 409 at the
  route: two POSTs to `/api/dashboards/settings` racing a writer that bumps `rev` between every read and write → `409 { error: 'settings changed while
  saving — try again; nothing was written' }`.
- [ ] **Step 2–4:** run (FAIL) → implement → run the converted suites plus `grep -l "syncOffBlock\|intervalFor\|readDashboardsFile" -r test/` hits (PASS).
- [ ] **Step 5: Commit** `feat(server): dashboards and tracker sync in mongo`.

### Task 6: Jira settings repository

Spec: Collections → `jiraBoards`, `jiraRepos`, `jiraRepoDefaults`, `jiraSkills`, `settings` (`jira-extra`); Validation; Atomicity (`writeSkillOrder`);
"Mongo unavailable" → Gates (config writes), Jira poller bullet, "Reads that render" (all `configUnreadable` renderings, JiraSetupView sub-line); step 3 (`refuse`).

**Files:**
- Modify: `server/src/jira/config.util.ts` — keep every validator and parser (`readBoard`, `readRepos`, `readRepoDefaults`, `readSkill`, `parse*Write`,
  `normaliseRepoPath`, `mintJiraId`, the regexes, `JiraUnknownIdError`, `JiraSkillOrderStaleError`); delete `readJiraConfig`, the writers and
  `JiraConfigUnreadableError`; create `server/src/jira/jira-config.repository.ts`, `server/src/jira/jira-config.schemas.ts`, importer
- Modify callers: `server/src/jira/jira.controller.ts:271,346`, `jira-write.controller.ts:138,176` and every writer route, `server/src/jira/poller.service.ts:472,543,713,720,863,1129,1256`,
  `server/src/agents/jira-live.service.ts:178,238`, `server/src/agents/jira-dispatch.service.ts:160`, `server/src/agents/dashboards/dashboards.service.ts`
  (`deleteBoard` / `deleteSkill` callers), `server/src/gitlab/poller.service.ts:154`; `server/src/jira/jira.module.ts` exports the repository
- Modify copy: `client/src/components/jira/JiraBoardView.tsx:82,239`, `JiraSetupView.tsx:70,144`, `JiraSessionsView.tsx:53,70`, comments in
  `JiraSkillsGroup.tsx:126` and `JiraReposGroup.tsx:53` (409 → 503 wording); `skills/jira/tools/jira.mjs:223`, `skills/jira/SKILL.md:90`
- Test: `test/jira/*` suites using `BM_JIRA_FILE` (convert), `skills/jira/tools/*.test.mjs` if one asserts the `jira.json:` line, client suites asserting
  the old strings (`grep -rl "jira.json cannot be read\|jira.json:" test/ skills/`)

**Interfaces:**
- Produces: `JiraConfigRepository.read(): Promise<JiraConfig>` — the same `JiraConfig` shape `readJiraConfig` returned minus the file-only `unreadable`
  field (boards and repos sorted by `order`, skills by `order`, invalid documents skipped with one `console.warn` naming collection and id); throws on down.
  Writers, same meanings and errors as today: `writeBoard(input)`, `deleteBoard(id)`, `writeRepos(input)`, `writeRepoDefaults(input)`, `writeSkill(input)`,
  `deleteSkill(id)`, `writeSkillOrder(ids: string[])` — each `Promise`. A new board / repo / skill gets `order` = current max + 1.
- `writeSkillOrder`: one transaction; the stale check compares `ids` with the ids `readSkill` ACCEPTS (set equality and equal length, as today); on match
  each accepted skill's `order` = its index in `ids`, and rejected documents keep their relative order after them (`order` = `ids.length + k`). An order
  equal to the stored one writes nothing.
- `GET /api/jira` keeps `configUnreadable: string | null`; it is `'database unavailable'` while the read throws, and then `boards`/`repos` answer empty.
- The Jira poller's `tick()` treats a throwing read as today's `unreadable` (no boards, prunes nothing, mentions check still runs, chain on `JIRA_POLL_MS`).
  The other poller sites (`:472` force-all, `:713/:720/:863` per-board lookups behind routes) — gate or decorate per the spec's rule; a route behind them
  answers 503.
- `gitlab/poller.service.ts:154` binds the GitLab sweep's repo list, read from the Jira config. `sweepOnce()` today starts the identity GET
  (`ensureIdentity`, `:469`) before it reads `this.repos()` (`:470`); the repos read moves first and is awaited, and a throwing read skips that sweep —
  no outbound call at all, identity included — and the next `schedule()` uses the GitLab interval (`1m` while Mongo is down) (spec "Mongo unavailable",
  GitLab poller bullet).

- [ ] **Step 1: Failing tests:** import of a `jira.json` with boards `[b_2, b_1]`, an entry with no id, a duplicate `b_2` and an unknown top-level key
  `extraKey` → boards read back in order `b_2, b_1`; the id-less entry and the duplicate are in `importUnplaced` with reasons; `jira-extra` holds
  `{ extraKey }`; after `writeBoard` of a new board it reads last; repos keyed `ZED` then `ABC` in the file (valid keys per
  `JIRA_PROJECT_KEY_RE`, `config.util.ts:73`; non-alphabetical on purpose) read back `ZED, ABC`. GitLab: with the Jira read failing (`withMongoDown`), one
  GitLab sweep makes no outbound call (identity GET included) and the poller reschedules with `1m`. Skill reorder: stored `[s_a, s_b]` plus an invalid skill document → reorder
  `[s_b, s_a]` succeeds (the invalid one is ignored), then reads `s_b, s_a, <invalid kept, still skipped on read>`; reorder `[s_a]` → `JiraSkillOrderStaleError`
  (409) and nothing changed. Concurrent `writeRepos` for two different project keys both land. A malformed `jira.json` at boot → every Jira write answers
  the refuse copy with the file's path, `GET /api/jira` answers `configUnreadable: 'database unavailable'` (a refusing store's reads answer as for
  Mongo-down, spec "First-boot import" step 3), the file is byte-identical, and after fixing it a new boot
  imports it. Mongo-down → every config write 503, `GET /api/jira` `configUnreadable: 'database unavailable'`, the Jira poller still runs the mentions check
  (spy) and reschedules on `JIRA_POLL_MS`. Client: each of the four rendering sites shows `Jira settings cannot be read — database unavailable` (or the
  no-reason form at `JiraSessionsView.tsx:70`). `jira.mjs status` prints `Jira settings: cannot be read — database unavailable` for a payload with
  `configUnreadable` set (node test beside the tool, if `jira.mjs`'s suite covers `status`; else add the case there).
- [ ] **Step 2–4:** run (FAIL) → implement, with the JiraSetupView sub-line `the boards this machine follows, and where each Jira project's code lives ·
  stored on the API host · launch defaults in this browser` → run `test/jira`, `test/agents`, `test/gitlab` suites touched, `pnpm run test:skills` scoped to
  `skills/jira/tools/` (`node --test skills/jira/tools/*.test.mjs`), and `grep -l "readJiraConfig\|JiraConfigUnreadableError" -r test/` hits (PASS).
- [ ] **Step 5: Commit** `feat(jira): jira settings in mongo`. The `skills/` half needs commit + push + `pnpm run plugin:sync` to take effect — push is held
  for the user; note it in the final report.

### Task 7: Write-through helper and the Jira link store

Spec: Goals (tier-1 memory truth), Collections → `jiraLinks`, `jiraLinkPairs`; Atomicity (tier-1 paragraph); "Mongo unavailable" → link store bullet and
"Not loaded yet"; step 2/3/5 for `jira-links` (`empty`).

**Files:**
- Create: `server/src/database/write-through.ts` — a small generic class, no Nest dependency
- Modify: `server/src/jira/links.store.ts` (keep `readLink`/`readPairs` validators as the importer's parser; `loadLinks`/`saveLinks` go), create
  `server/src/jira/links.repository.ts` + schemas + importer; `server/src/jira/live.service.ts` (`persist()` at `:569-579` becomes the write-through;
  constructor load at `:96-99` moves to the importer's `load`); `server/src/agents/jira-live.service.ts`, `jira-dispatch.service.ts` (not-loaded 503)
- Modify: the reconciler tick and `GET /api/jira/sessions` handler (find with `grep -rn "sessions" server/src/jira/*.controller.ts`); `.claude/rules/jira.md`
  (the sessions bullet gains: "while the link store has not loaded from Mongo it answers 503 `database unavailable`" — one clause, no new bullet)
- Test: `test/jira/*links*`, `test/jira/*live*`, `test/agents/jira-*` suites (convert from `BM_JIRA_LINKS_FILE`; the directly built suites use the Task 2
  factory pattern; `test/helpers/jira-links-env.ts` opens no connection), new `test/server/write-through.test.ts`

**Interfaces:**
- Produces: `class WriteThrough<T> { constructor(opts: { key(t: T): string; upsert(items: T[]): Promise<void>; remove(keys: string[]): Promise<void> });
  sync(current: T[]): void; flush(): Promise<void>; dirtyCount(): number; lastError(): { message: string; at: string } | null }` — `sync` diffs `current`
  against the last snapshot it SENT successfully (by `key` and a stable JSON of the item), queues upserts for new/changed and removes for gone keys, and
  starts a single-flight flush; a failed batch keeps its items dirty, sets `lastError`, and is retried on the next `sync` or a 5 s retry timer (unref'd);
  a successful flush of everything clears `lastError`. `flush()` resolves when nothing is dirty and rejects with the last error if the attempt it awaited failed.
- Links: one `WriteThrough<JiraLink>` keyed `key + '\u0000' + sessionId`; one per pair kind keyed `key + '\u0000' + sessionId`, carrying `seq`.
  `JiraLiveService.saveError()` (`:433`) returns the links' and pairs' `lastError` (the newest of them). `persist()` keeps calling `retain()` first.
- Not loaded yet: `JiraLiveService` exposes `ready(): boolean` (from `MigrationService.isReady('jira-links')`); Run / review / link / unlink throw
  `DatabaseUnavailableError` when not ready; the reconciler tick and the mentions check return early (no throw, no timer change); `GET /api/jira/sessions`
  → 503; `GET /api/jira` → 200 with `live` empty and `configUnreadable: 'database unavailable'`.

- [ ] **Step 1: Failing tests (`write-through.test.ts`):** sync of `[a, b]` upserts both; sync of `[a']` upserts `a'` and removes `b`; `upsert` rejecting →
  `dirtyCount()` 1, `lastError()` set, memory caller unaffected (no throw from `sync`); the next sync after `upsert` recovers sends the pending item and
  clears `lastError`; two `sync` calls during one in-flight flush send the latest state once more, never interleaved.
- [ ] **Step 2: Failing tests (links):** import of a links file with 25 ended links on key `ABC-1` and one live, plus 3 ended links on key `XYZ-2` → load
  keeps `ABC-1`'s live one and its 20 newest ended, and all 3 of `XYZ-2`'s, and Mongo holds exactly those 24 after the first `persist` (a global "20
  newest" fails this); a key whose newest ended link is 91 days old and which has a live link is kept whole;
  a key with nothing live and newest ended 91 days old is dropped from memory AND Mongo; 1,001 `suppressed` pairs plus 5 `neverLink` pairs → the oldest
  `suppressed` by `seq` is evicted, all 5 `neverLink` stay, and a reload returns 1,000 `suppressed` and 5 `neverLink`, each kind in its own `seq` order (a
  cap or `seq` shared across kinds fails this); Mongo-down at `addLink` → `added` (the launch is not refused), `GET /api/jira` payload `saveError` set
  to the driver message, and after Mongo answers the link is in Mongo and `saveError` is `null`; boot with Mongo down → `POST` dispatch-jira, jira-link,
  jira-unlink answer 503, `GET /api/jira/sessions` 503, `GET /api/jira` 200 with `live: []` and `configUnreadable: 'database unavailable'`, reconciler
  tick no-ops; Mongo comes up → `link store serves after a late load`: the same requests
  succeed without a restart; a bad `jira-links.json` → record `bad`, store empty and ready. Two concurrent Runs on one key with links loaded → exactly one
  starts (today's case, unchanged — keep it green).
- [ ] **Step 3–5:** run (FAIL) → implement → run converted suites plus `grep -l "loadLinks\|saveLinks\|saveError\|JiraLiveService" -r test/` hits (PASS).
- [ ] **Step 6: Commit** `feat(jira): link store writes through to mongo`.

### Task 8: Mentions store and reply marks

Spec: Collections → `jiraMentionDismissals`, `jiraMentionDrafts`, `jiraMentionMarks`; "Mongo unavailable" → Mention reply bullet (order, post-POST failure,
dismissal/draft rule); step 3 (`empty`).

**Files:**
- Modify: `server/src/jira/mentions.store.ts` (`JiraMentionsStore` keeps its sync read API — `isDismissed`, `draftFor`, prune rules, `PRUNE_GRACE_MS` — and its
  write methods `dismiss`, `restore`, `setDraft`, `dropDraft` become `Promise<void>`: build next state aside, await the per-document write, swap on success,
  throw `DatabaseUnavailableError` and leave memory as it was on failure); create `server/src/jira/mentions.repository.ts` + schemas + importer
- Modify: `server/src/jira/mentions.controller.ts:101,112,130,141,174` (await; the `save` wrapper's 5xx becomes the 503 via the filter)
- Modify: `server/src/jira/poller.service.ts` — `answeredAt` (`:362`) and `uncertain` (`:369`) maps loaded from `jiraMentionMarks` at boot (part of the
  `jira-mentions` store's `load`), written through a `WriteThrough` keyed by issue key; the reply method (`:960-1012`) and `landed` (`:1014-1022`); the prune
  at `:1244-1252` removes the pruned keys' documents through the same write-through
- Test: `test/jira/*mention*` suites (convert), new cases below

**Interfaces:**
- Consumes: `WriteThrough<T>` (Task 7), `MigrationService` (Task 2).
- Reply order (spec, exact): sync open-mention check and `replying` set → adopt-or-post check against the in-memory mark → set new `uncertainSince` in
  memory and `await marks.flush()`; on reject: delete the new mark from memory (restore the previous mark if there was one), free `replying`, answer 503,
  NO POST → POST → definite answer (2xx: `landed` sets `answeredAt` and clears the mark; definite 4xx: clear the mark) then `sync` WITHOUT awaiting the
  outcome for the route's answer — a failed write here leaves the documents dirty and logs once; unconfirmed answer: keep the mark.

- [ ] **Step 1: Failing tests:** a stubbed Jira POST asserts, at the moment it is called, that the mark's document is in Mongo; `flush` rejecting →
  503, the POST stub never called, `replying` free (a second attempt proceeds); POST 2xx with the marks collection made to fail afterwards → route answers
  2xx, `answeredAt` in memory, the document reaches Mongo once the collection recovers; module restart (new app on the same database) → `answeredAt` and
  an `uncertain` mark are back, and a reply on the uncertain key goes through the thread-read (adopt) path, not a blind POST; dismiss with the dismissals
  collection failing → 503 and `isDismissed` still false; draft the same; prune drops an `answeredAt` older than the window from Mongo too; a bad
  `jira-mentions.json` → record `bad`, empty, ready; not loaded yet → mentions list and drafts 503, mentions check no-op.
- [ ] **Step 2–4:** run (FAIL) → implement → run the mention suites plus `grep -l "JiraMentionsStore\|answeredAt\|uncertain" -r test/` hits (PASS).
- [ ] **Step 5: Commit** `feat(jira): mentions and reply marks in mongo; mark persisted before the post`.

### Task 9: Outage sweep, docs and rule files

Spec: "Mongo unavailable" (every route), "Testing" → outage bullet, "Docs to update".

**Files:**
- Create: `test/server/outage.test.ts`
- Modify docs: `CLAUDE.md` (intro "No database: …" sentence → MongoDB holds the server's settings and Jira state, the registry file and each project's
  `backlog/` stay files; the commands table's "no db" → "api + client + mongo"; Layout gains `server/src/database/`), `docs/overview.md`,
  `docs/subsystems/api.md` (a "Database" section: connection, 503, import, the store list, tier-1 write-through), `docs/subsystems/jira.md`,
  `docs/subsystems/gitlab.md`, `docs/subsystems/invariants.md` (the entries the spec names: reasoning moves from "a file" to "a collection"; the
  `registry.json` one-writer entry is untouched), `.claude/rules/jira.md`, `gitlab.md`, `tracker.md`, `dispatch-watchdog.md`, `scripts.md` (the compose
  `mongo` service), `security.md` (Task 1 added the bullet — reconcile), `board.md` where it cites the files; a provenance stamp refresh if `docs-sync`
  stamps exist on the touched docs
- Test: `test/guards/claude-rules.test.ts`, `test/guards/one-home.test.ts`, `test/guards/server-layering.test.ts`, `test/guards/server-write-paths.test.ts`

- [ ] **Step 1: Write `outage.test.ts`:** one app booted with stores ready, then every case below runs inside `withMongoDown` (Task 1) — never by stopping
  the shared memory server, which other workers are using. Assert, with the Jira and GitHub HTTP stubs recording calls: every config write
  route (Jira boards/repos/repo-defaults/skills/order, dashboards ×4, time zone, GitLab sync, tracker sync, watchdog) → 503 `database unavailable`; a Jira
  Run on a loaded store still answers as it does today and sets `saveError`; tracker item write → 503 and no GitHub call; dashboards launch to a remote →
  503 and no outbound call; Stop → succeeds; `GET /api/health` → `db: 'unavailable'`; no request takes longer than 3 s.
- [ ] **Step 2: Run** it — it should PASS if Tasks 3–8 are right; any failure is a missed call site: fix it in the store's module, not in the test.
- [ ] **Step 3: Update the docs and rule files** listed above. Grep for leftovers: `grep -rn "jira-links.json\|jira-mentions.json\|dashboards.json\|timezone.json\|tracker-sync.json\|gitlab-sync.json\|watchdog.json\|jira\.json" docs/subsystems docs/overview.md .claude/rules CLAUDE.md client/src`
  — every remaining hit either describes the import (source file) or is fixed.
- [ ] **Step 4: Run** the four guards plus `pnpm run typecheck` and `pnpm run build` — PASS. (`server-write-paths` and `server-layering` were edited in
  Tasks 2–8 as each writer moved; here they only confirm the final table.)
- [ ] **Step 5: Commit** `docs: mongo state store across overview, subsystems and rules`.

### Task 10: End-to-end check on a scratch home

Spec: Goals (import once, boot without Mongo), Global Constraints (never the real home).

- [ ] **Step 1:** With a scratch `HOME` holding copies of FIXTURE settings files (never the developer's real ones — build them from the test fixtures),
  start a throwaway `mongod` replica set (the memory server via a small node script in the scratchpad, recorded pid) and `pnpm run dev` on a free port
  with `BM_MONGO_URL` at it; record every pid you start.
- [ ] **Step 2:** `curl` `GET /api/health` (expect `db: connected`), `GET /api/jira`, `GET /api/settings/timezone`; confirm the scratch files are renamed
  `.migrated-<ISO>` and the `migrations` collection has one record per store.
- [ ] **Step 3:** Stop the `mongod` by its pid; `GET /api/health` → `db: unavailable` within 3 s; a Jira config write → 503. Restart it; writes succeed again.
- [ ] **Step 4:** Kill only the pids recorded in Step 1. Write the evidence (commands and outputs) into the final report. `docker compose` is NOT run
  against the real stack: bringing the compose stack up would import the developer's real files — that first real import is the user's step after merge.
- [ ] **Step 5:** No commit (verification only), unless a fix was needed — then commit that fix with its own test.
