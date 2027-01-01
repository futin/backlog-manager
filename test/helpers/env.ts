import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MONGO_CONNECT_OPTIONS } from '../../server/src/database/mongo-url.util';

/**
 * env.ts — the one process-wide environment guard every jest suite in this
 * repo inherits, wired in through `jest.config.ts`'s `setupFiles` (which
 * runs once per test file, before the test framework and before any module
 * under test is imported).
 *
 * It exists for exactly one reason, and it is not tidiness.
 *
 * The orchestrator watchdog (`server/src/agents/watchdog.service.ts`) is a
 * Nest provider with an `onApplicationBootstrap` hook: the moment ANY suite
 * builds a Nest application from `AppModule` and calls `app.init()`, the
 * sweeper arms itself and takes a `runs()` read. That read goes through
 * `orchHome()` (`server/src/orchestrator/orchestrator.service.ts`), which
 * resolves to `~/.backlog-manager/orchestrator/` — the DEVELOPER'S REAL
 * orchestrator state directory — for any suite that has not overridden
 * `BM_ORCH_HOME`. Most suites have no reason to override it, because until
 * this feature landed nothing in the server ever acted on what it found
 * there.
 *
 * `BM_ORCH_HOME` has a temp default of its own further down now, so a suite
 * has to delete or repoint it to reach the real directory. The switch stays
 * as the second guard: it holds whatever path the sweeper would read.
 *
 * Two things go wrong without this file, and the second is much worse than
 * the first:
 *
 *   1. A crashed run sitting in the developer's real directory would make a
 *      suite that stubs `global.fetch` for its own reasons observe a
 *      `POST /api/spawn` that none of its assertions expect — a failure
 *      that reproduces only on the machine whose real directory happens to
 *      hold a stale run, i.e. the worst kind of flake there is.
 *   2. With `BM_AGENTS` genuinely on in a developer's shell, that spawn is
 *      not a stub at all: it is a real `claude -p` session started against
 *      the developer's real repository, by `pnpm test`. Running the test
 *      suite must never start an agent session, and no assertion anywhere
 *      can undo one that already started.
 *
 * `BM_WATCHDOG=off` is the operator kill switch (design §5.1,
 * `watchdogEnvOff` in `server/src/orchestrator/watchdog-config.util.ts`):
 * phase `off`, no timer, no reads, no spawn — the sweeper does nothing at
 * all. Setting it here, globally, is what makes "a suite forgot to override
 * `BM_ORCH_HOME`" a harmless oversight rather than a live incident.
 *
 * `||=`, not `=`: a suite (or a developer running one deliberately) that has
 * already set `BM_WATCHDOG` to something else keeps its own value. The
 * watchdog's own suite is the one that turns the sweeper ON, and it does so
 * by DELETING this variable in its `beforeEach` — but only after pointing
 * `BM_ORCH_HOME` at a `mkdtempSync` directory of its own, which is the
 * precondition this default exists to cover for everyone else.
 *
 * And `||=`, not `??=` — this is the one place in the file that is NOT
 * tidiness either. `??=` only assigns when the variable is `null` or
 * `undefined`, so a shell that exports `BM_WATCHDOG=` (empty string, not
 * absent) already satisfies `??=`'s "already set" test and the line above
 * is skipped. `watchdogEnvOff()` requires the literal, trimmed string
 * `'off'` (`watchdog-config.util.ts`), so that empty string reads as "not
 * off": every suite that builds `AppModule` would then arm a live sweeper
 * against the developer's REAL `~/.backlog-manager/orchestrator/` — the
 * exact incident this file exists to rule out, reached through the one
 * shell state `??=` cannot see. `||=` treats an empty string the same as
 * absent, since both are falsy, while still leaving any non-empty value —
 * a deliberate `BM_WATCHDOG=on`, say — alone, so nothing above about
 * suites keeping their own value changes.
 */
process.env.BM_WATCHDOG ||= 'off';

/**
 * `BM_ORCH_CONTROL_HOME` — the pause-request directory (task-17,
 * `server/src/orchestrator/pause-control.util.ts`), defaulted here for the
 * same class of reason `BM_WATCHDOG=off` above is set, but for the writing
 * half rather than the reading half.
 *
 * `POST /api/agents/pause` WRITES this directory, and its untouched default
 * is `~/.backlog-manager/settings/orchestrator-control/` — the developer's
 * real one, inside the same `settings/` tree the watchdog config lives in. A
 * suite that builds `AppModule` and posts to that route without an override
 * would leave a real pause request on the machine, and the process it would
 * be read by is a real orchestrator run: `orchestrate.mjs` reads exactly
 * this path at its two dispatch gates. Running `pnpm test` must never be
 * able to pause somebody's run, and — like a spawned session — no assertion
 * can undo a request a real run has already acted on.
 *
 * One temp directory for the whole process, not one per suite: nothing here
 * needs isolation BETWEEN suites (each writes under its own project path
 * key), only isolation from the real directory. Per-suite overrides still
 * win, hence `||=`.
 */
process.env.BM_ORCH_CONTROL_HOME ||= mkdtempSync(join(tmpdir(), 'bm-control-'));

/**
 * `BM_TRACKER_SYNC_FILE` — the per-repo sync interval file (#17, `server/src/tracker/sync-config.util.ts`), the first-boot IMPORT source of the `trackerSync` collection.
 * Its untouched default is the developer's real `~/.backlog-manager/settings/tracker-sync.json`, which the import would read into the test database and RENAME,
 * seeding every suite's sync settings with a real `off`. A file under a fresh temp directory that does not exist yet imports nothing, so every repo reads `15s` —
 * what every suite that is not about this feature assumes. `=`, not `||=`: a developer's exported path would otherwise be read and RENAMED by a jest boot; no suite relies on an inherited value (each
 * that wants a fixture assigns its own after this runs).
 */
process.env.BM_TRACKER_SYNC_FILE = join(mkdtempSync(join(tmpdir(), 'bm-tracker-sync-')), 'tracker-sync.json');

/**
 * `BM_GITLAB_SYNC_FILE` — the GitLab sweep interval file (#527, `server/src/gitlab/sync-config.util.ts`), the first-boot IMPORT source of the `gitlab-sync` settings
 * document, defaulted for the `BM_TRACKER_SYNC_FILE` reason above. Its untouched default is the developer's real `~/.backlog-manager/settings/gitlab-sync.json`,
 * whose `off` the import would carry into the test database and park every suite's poller. A file under a fresh temp directory that does not exist yet imports nothing, so the cadence is `1m`, the default. `=`, not `||=`, for the same
 * reason as the tracker file above.
 */
process.env.BM_GITLAB_SYNC_FILE = join(mkdtempSync(join(tmpdir(), 'bm-gitlab-sync-')), 'gitlab-sync.json');

/**
 * `BM_JIRA_SITE`, `BM_JIRA_EMAIL`, `BM_JIRA_TOKEN` — the Jira credentials (`server/src/jira/env.util.ts`), blanked here for the same class of reason
 * `BM_WATCHDOG=off` is set, but for the outbound half: the Jira poller is armed the moment all three are present, and any suite that builds `AppModule` and
 * calls `app.init()` then makes a REAL request to a REAL site at boot (the `tenant_info` lookup and the identity probe, then a sweep every poll). A suite
 * that stubs `global.fetch` for its own reasons would see calls it never expects, and one that does not would send the developer's real API token to the
 * network from `pnpm test`.
 *
 * `=`, not `||=` — the opposite choice to every block above, and deliberately. Those default a value so a suite can still choose its own; these must
 * OVERWRITE whatever is there, because the value a developer has is exactly the one that must not reach a test. A shell that exports `BM_JIRA_TOKEN` would
 * survive `||=`, and `ConfigModule.forRoot` makes it worse: it reads `.env` at import time but never overrides a key that already EXISTS, so a key set to
 * `''` here, before any import, is what keeps `.env`'s real values out of the process. An empty string is "absent" to `jiraEnv` (whitespace-only counts as
 * unset), so `configured: false` follows without a suite doing anything. A suite that wants Jira on passes `jiraEnv` an object, or sets the three itself in
 * `beforeEach` — and every suite that builds `AppModule` with them set overrides `JiraClient` with one built on a fake `fetch`.
 */
process.env.BM_JIRA_SITE = '';
process.env.BM_JIRA_EMAIL = '';
process.env.BM_JIRA_TOKEN = '';

/**
 * `BM_GITLAB_SITE`, `BM_GITLAB_TOKEN` — the GitLab pair (`server/src/gitlab/env.util.ts`), blanked with `=` for the Jira trio's reason above: `ConfigModule.forRoot`
 * loads `.env` and never overrides a key that already exists, so a key set to `''` here, before any import, keeps the developer's real values out of the
 * process. From the GitLab poller on, every `AppModule` suite's bootstrap would otherwise send the developer's real token to the real site. An empty string is
 * "absent" to `gitlabEnv`, so `configured: false` follows without a suite doing anything; a suite that wants GitLab on passes `gitlabEnv` an object.
 */
process.env.BM_GITLAB_SITE = '';
process.env.BM_GITLAB_TOKEN = '';

/**
 * `BM_GITHUB_TOKEN` (`server/src/tracker/token.util.ts`) and `BM_AGENTS_TOKEN` (`server/src/agents/config.util.ts`), blanked with `=` for the Jira trio's reason
 * above. Without the first, a checkout whose `.env` holds a token armed the tracker poller in every `AppModule` suite over a GitHub project, and 18 tracker tests
 * failed there and nowhere else (#1044). Both readers take an empty string as absent. A suite that wants "no token" assigns `''` again and never `delete`s: a
 * deleted key does not exist, so the next `forRoot` fills it from `.env`.
 * `test/guards/env-isolation.test.ts` requires a blank here for every `BM_*_TOKEN` that `server/src` names, and refuses the `delete`.
 */
process.env.BM_GITHUB_TOKEN = '';
process.env.BM_AGENTS_TOKEN = '';

/**
 * `BM_JIRA_FILE` — the first-boot IMPORT source of the Jira settings (`~/.backlog-manager/settings/jira.json`), defaulted so no suite imports the developer's real
 * boards: a real board list would change what `GET /api/jira` answers (and what the poller sweeps, once a suite arms it), and the import would rename the file. A file under
 * a fresh temp directory that does not exist yet imports nothing, which is what every suite that is not about Jira assumes. `=`, not `||=`, so a developer's
 * exported path is never inherited; a suite that wants a fixture sets its own value after this file has run.
 */
process.env.BM_JIRA_FILE = join(mkdtempSync(join(tmpdir(), 'bm-jira-')), 'jira.json');

/**
 * `BM_JIRA_LINKS_FILE` — the Jira session link store's first-boot IMPORT source (`~/.backlog-manager/settings/jira-links.json`; the store itself is the `jiraLinks`
 * and `jiraLinkPairs` collections now). Nothing writes the file any more, but the import reads and renames it, so a suite that boots an `AppModule` without an
 * override would import the developer's real links into the test database and rename their file. A file under a fresh temp directory that does not exist yet reads
 * as no links. `=`, not `||=`, so a developer's exported path is never inherited; `jira-links-env.ts` (a `setupFilesAfterEnv` entry) then hands every TEST a fresh
 * path of its own.
 */
process.env.BM_JIRA_LINKS_FILE = join(mkdtempSync(join(tmpdir(), 'bm-jira-links-')), 'jira-links.json');

/**
 * `BM_DASHBOARDS_FILE`, `BM_WATCHDOG_FILE`, `BM_TIMEZONE_FILE`, `BM_TABLE_COLUMNS_FILE`, `BM_JIRA_MENTIONS_FILE` — the five remaining settings files the Mongo import reads. Each untouched
 * default is the developer's real `~/.backlog-manager/settings/…`, which the import would RENAME the first time a suite booted `AppModule` (it moves a file
 * aside once it has imported it), so `pnpm test` could consume a real settings file. A path under a fresh temp directory that does not exist yet reads as that
 * store's empty state. `=`, not `||=`, like the sync and Jira file blocks above: a developer's exported path would be imported and renamed by a boot. A suite that wants a fixture assigns its own after this runs.
 */
process.env.BM_DASHBOARDS_FILE = join(mkdtempSync(join(tmpdir(), 'bm-dashboards-')), 'dashboards.json');
process.env.BM_WATCHDOG_FILE = join(mkdtempSync(join(tmpdir(), 'bm-watchdog-')), 'watchdog.json');
process.env.BM_TIMEZONE_FILE = join(mkdtempSync(join(tmpdir(), 'bm-timezone-')), 'timezone.json');
process.env.BM_TABLE_COLUMNS_FILE = join(mkdtempSync(join(tmpdir(), 'bm-table-columns-')), 'table-columns.json');
process.env.BM_JIRA_MENTIONS_FILE = join(mkdtempSync(join(tmpdir(), 'bm-jira-mentions-')), 'jira-mentions.json');

/**
 * `BM_REVIEW_FILE`, `BM_HEADLESS_FILE`, `BM_TICK_FILE` — three more settings files the server WRITES (`POST /api/settings/review`, `/api/settings/headless`,
 * `/api/ticks/config`), so a suite that posts to one without an override would overwrite the developer's real `~/.backlog-manager/settings/…`; and
 * `BM_TICK_HOME`, the per-project tick state the server only reads, which `GET /api/ticks` would otherwise answer from the developer's real machine. A path
 * under a fresh temp directory that does not exist yet reads as that store's empty state. `=`, not `||=`, as above: an exported path is exactly the real one.
 */
process.env.BM_REVIEW_FILE = join(mkdtempSync(join(tmpdir(), 'bm-review-')), 'review.json');
process.env.BM_HEADLESS_FILE = join(mkdtempSync(join(tmpdir(), 'bm-headless-')), 'headless.json');
process.env.BM_TICK_FILE = join(mkdtempSync(join(tmpdir(), 'bm-tick-file-')), 'tick.json');
process.env.BM_TICK_HOME = join(mkdtempSync(join(tmpdir(), 'bm-tick-home-')), 'tick');

/**
 * `BM_PR_MERGE_FILE`, `BM_PR_MERGE_HOME` — the PR merge rules, which the server WRITES (`POST /api/pr-merge/config`), and the home `pr-merge.mjs` keeps its
 * state and log in, which the server only reads. A write to the untouched default would change what the developer's scheduled merge job does.
 */
process.env.BM_PR_MERGE_FILE = join(mkdtempSync(join(tmpdir(), 'bm-pr-merge-file-')), 'pr-merge.json');
process.env.BM_PR_MERGE_HOME = join(mkdtempSync(join(tmpdir(), 'bm-pr-merge-home-')), 'pr-merge');

/**
 * `BM_REGISTRY_FILE`, `BM_ORCH_HOME`, `BM_PR_RESOLVE_HOME`, `BM_RESOLVE_PARKED_HOME` — what the skills write and the server only reads: the project list, the
 * run files, the PR resolve outcomes and the parked-items progress. Nothing is damaged when a suite reads the developer's own, but its answer then depends on
 * which projects and runs that machine happens to have. A path under a fresh temp directory that does not exist yet reads as none of any. `=`, not `||=`, as
 * above.
 * `test/guards/env-isolation.test.ts` requires a line in this file for every `BM_*_FILE` and `BM_*_HOME` that `server/src` names.
 */
process.env.BM_REGISTRY_FILE = join(mkdtempSync(join(tmpdir(), 'bm-registry-')), 'registry.json');
process.env.BM_ORCH_HOME = join(mkdtempSync(join(tmpdir(), 'bm-orch-')), 'orchestrator');
process.env.BM_PR_RESOLVE_HOME = join(mkdtempSync(join(tmpdir(), 'bm-pr-resolve-')), 'pr-resolve');
process.env.BM_RESOLVE_PARKED_HOME = join(mkdtempSync(join(tmpdir(), 'bm-resolve-parked-')), 'resolve-parked');

/**
 * `BM_MONGO_URL` — this suite file's own database on the run's memory replica set (`global-setup.ts` starts it and exports its base). `=`, not `||=`, for the
 * reason the credential block above gives: a developer's exported `BM_MONGO_URL` is exactly the value that must not reach a test, and the untouched default
 * is the real compose database on `127.0.0.1:27018`. The name is unique per suite file (`bm-<worker>-<random>`) so two suites never see each other's
 * documents; env.ts runs once per file, so every app one suite builds lands in the same database — which is what lets `testMongoUrl()` just read this back.
 */
const mongoBase = process.env.BM_TEST_MONGO_BASE;
if (mongoBase) {
  const dbName = `bm-${process.env.JEST_WORKER_ID ?? '0'}-${randomBytes(4).toString('hex')}`;
  process.env.BM_MONGO_URL = `${mongoBase}${dbName}?${process.env.BM_TEST_MONGO_QUERY ?? ''}`;
} else {
  // Fail CLOSED. Without global-setup (a config lacking globalSetup, a per-project run, an IDE runner) there is no memory replica set, and leaving
  // BM_MONGO_URL alone would hand a booting suite the developer's exported value or the 27018 compose default — the real database. Port 1 refuses at
  // once, so such a suite gets the 503 path instead; jsdom suites run this file too but never boot DatabaseModule, so they are unaffected.
  process.env.BM_MONGO_URL = 'mongodb://127.0.0.1:1/bm-no-test-mongo?directConnection=true';
}

/**
 * The driver loads `os` for its handshake through a dynamic `import()` (since 7.9). Jest's module sandbox refuses one without `--experimental-vm-modules`, the
 * driver swallows that error, and the server then rejects every connection: `Missing required sub-document 'driver' in the client metadata document`. The
 * driver's own option for handing the module in is the way round it. Set here and not in `MONGO_CONNECT_OPTIONS` itself, because the server needs none of it.
 */
MONGO_CONNECT_OPTIONS.runtimeAdapters = { os };
