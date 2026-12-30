# Running the app while you work on it

Run this when you want the board in front of you — either the whole stack in Docker or the two processes on the host. The compose stack starts its own MongoDB
for the settings; there is no fixture to load: the registry file and each registered project's `backlog/` directory _are_ the backlog data, so a working
checkout plus a registered project is the whole setup.

Two processes, always. The Nest API serves `/api` and, once built, the client bundle; Vite serves the client in development and proxies `/api` through to the
API. In development you open **Vite**, not the API — that is the one with hot reload.

## Steps

### Once

pnpm only, pinned by [`packageManager`](../../package.json) and enforced through corepack in the image. Node ≥ 22.13, the floor `engines.node` declares in the
same file; the image is `node:24-slim` ([`Dockerfile`](../../Dockerfile)). That floor is this repo's, not the package manager's — pnpm 12, the pinned version,
asks only for Node ≥ 18, where the pnpm 11 this was pinned to before died on Node 20 during its own module init, before it ever read the lockfile.

```bash
pnpm install
cp .env.example .env
```

Everything in [`.env.example`](../../.env.example) but `PORT=4322` is commented out and documents its own default — `PORT` is set live, to the same 4322
`server/src/main.ts` falls back to, so copying the file leaves the API where it was. It covers the settings usually set by hand;
[README's Configuration](../../README.md#configuration) also names the ones it leaves out, mostly state-file paths and time limits. The common reasons to edit
it are moving the host-side ports, pointing the container at a project tree that isn't `~/Documents/custom-projects` (or, with `BM_JIRA_REPO_ROOT`, at a tree of
Jira-mapped repos that isn't `~/Documents/timify-projects`), turning dispatch on, giving the tracker poller its `BM_GITHUB_TOKEN`, giving the Jira poller its
three credentials, giving the GitLab connection its two, and naming this machine (`BM_MACHINE_NAME`, which each machine sets in its own board's `.env`, so a PR
card can link to the session that opened the PR). A reverse proxy also needs its host name in `BM_ALLOWED_HOSTS`, or the API answers every request through it
with a 403. That key covers the API port, and the whole board under `docker:run`, where the API serves the client. It does not cover the dev stack's web port:
Vite there admits only an IP, `localhost` and `.ts.net` names, whatever the key says.

`BM_AGENTS` is **off** by default, and compose passes it through as `${BM_AGENTS:-off}` rather than setting a literal, so that documented
default survives the documented quick start. `BM_GITHUB_TOKEN` is passed through the same way (`${BM_GITHUB_TOKEN:-}`), because a literal there would be a token
committed to the repo; absent is a supported state, and the poller stays disarmed. `BM_JIRA_SITE`, `BM_JIRA_EMAIL` and `BM_JIRA_TOKEN` are passed through the
same way (`${BM_JIRA_SITE:-}` and so on), all three and not only the token — the email and the site would commit one machine's account — and until all three are
set the server reads Jira as not configured and its poller stays disarmed ([jira.md](../subsystems/jira.md)). `BM_GITLAB_SITE` and `BM_GITLAB_TOKEN` are passed
through the same way, both or neither, and until both are set the board simply has no delivery marks; compose also passes `BM_GITLAB_REVIEW_BOT` through empty,
which the server reads as its default `coderabbitai`. `BM_API_PORT` also moves the skills: in a tracker project `backlog.mjs` dials
`http://127.0.0.1:${BM_API_PORT:-4322}`, so there is no second port setting for them.

### The whole stack

```bash
pnpm run docker:up
```

Then open **http://localhost:5177**. `docker:sync` is down-then-up, for after a dependency change; `docker:down` stops it. Both services build
from the same dev image and receive the source through a bind mount, so a code change needs no rebuild — but [`vite.config.ts`](../../vite.config.ts) is read at
server start, so editing it needs `docker compose restart client`.

`docker:up` builds with Docker's layer cache, so neither it nor `docker:sync` is a rebuild from scratch. For that, run `docker compose build --no-cache` and
then `pnpm run docker:sync`. When the dependencies in the container are stale, delete only their volume: `docker compose down`, then `docker volume rm` with the
full name `docker volume ls` prints for the one ending in `backlog-manager-node-modules`; the next `docker:up` fills it again from the image. Do not reach for
`docker compose down -v`: it deletes the `mongo-data` volume too, and with it the board's settings and Jira state.

`pnpm run docker:run` is the same stack without the development half: [`docker-compose.run.yml`](../../docker-compose.run.yml) layers over the base file, turns
the server's command into `pnpm run build` then `node dist/server/src/main.js`, publishes the web port on the server too, and parks the client behind a `dev`
profile so it never starts. One app container beside `mongo`, using less memory than the watch-mode pair because no watcher and no Vite run. It tears
the stack down first because a still-running client would hold `:5177`; `docker:up` and `docker:down` switch back and stop it as before.

The client runs Vite without `CHOKIDAR_USEPOLLING`. Docker Desktop's VirtioFS delivers host edits to the container as inotify events, so HMR fires on its own.
If an edit on the host ever stops reaching the browser, putting `CHOKIDAR_USEPOLLING: 'true'` back on the client service is the fallback.

### Host only

```bash
pnpm run dev      # Nest API, watch mode
pnpm run dev:web  # Vite
```

Ports are API **4322** and Vite **5177** (guide-manager holds 4321/5175/5176 on this machine). A host run moves them with `PORT` and `WEB_PORT`, not the `BM_*`
pair: the API reads `PORT` (`server/src/main.ts`, from `.env` through `@nestjs/config` or from the shell), and Vite reads `WEB_PORT` for itself and `PORT` for
its `/api` proxy target from the shell only — `vite.config.ts` does not load `.env`. `BM_API_PORT` / `BM_WEB_PORT` in `.env` move only the compose stack's
published host ports (inside the stack both are fixed), and `BM_API_PORT` is also the port the skills dial (`skills/backlog/tools/backlog.mjs`), so a host API
moved with `PORT` needs `BM_API_PORT` set to the same number for a tracker project's skills to reach it.

### What binds where

Both processes bind `127.0.0.1` unless `BM_BIND` says otherwise ([`server/src/main.ts`](../../server/src/main.ts), and the same default and override in
`vite.config.ts`). Nothing here has auth in front of it and `/api/items/body` reads registered projects' files straight off disk, so the bind is the access
control. Compose sets `BM_BIND=0.0.0.0` in both services for the opposite reason: there the `127.0.0.1:<port>:<port>` publish is the boundary, and a
container-loopback bind would only make the published port unreachable.

Reaching the board from another device is a separate, deliberate step: `pnpm run tailnet` ([`scripts/tailnet.mjs`](../../scripts/tailnet.mjs)) puts a
`tailscale serve` in front of the loopback port, reading `BM_WEB_PORT` the way compose reads it so the two ports are always one number — a hand-typed
`tailscale serve` stores a second copy of the port inside tailscaled instead, which drifts. That serve is also the only thing that makes
`allowedHosts: ['.ts.net']` in the Vite config mean anything.

### What the container mounts

`~/.backlog-manager` and the project tree come in **read-only**, at their host paths, because the registry stores absolute host paths and they have to mean the
same thing inside. One nested mount is read-write: `~/.backlog-manager/settings`, the only directory the server itself writes files in — the pause or stop
request a live run reads back, `tick.json`, `review.json` and `headless.json`, plus the first-boot import's `.migrated-<ISO>` renames of the files whose state
moved to MongoDB (the `mongo` compose service, a one-member replica set the server reaches at `mongo:27017` and never waits for). The image also carries `git`
and a system-config `safe.directory` — see Failure modes. On the host, `pnpm run dev` reaches that same Mongo on `127.0.0.1:27018` unless
`BM_MONGO_URL` says otherwise, so `pnpm run docker:up` must have started it once. The host API does not read `BM_MONGO_PORT`, which moves only the host side of
compose's publish: move it and `BM_MONGO_URL` has to move with it. `review.json` is also read on the host, by `review.mjs`, so `BM_REVIEW_FILE`
moves it only when it is set for both the server and the shell that runs the skill.

A second tree comes in read-only the same way: `BM_JIRA_REPO_ROOT` (default `~/Documents/timify-projects`), the repos a Jira project is mapped to in Setup →
Repositories. The server reads their branches and worktrees and never writes them — `jira.mjs worktree` does, on the host. A host path that does not exist is
created by Docker's bind mount as an empty directory (root-owned on Linux), so point the variable at a directory that already exists. Compose also hands the
server both roots, `:`-joined, as `BM_REPO_ROOTS` — compose's to set, not `.env`'s — so a mapped repo outside every mount reads as "not mounted into the
board" rather than as missing; a host-run API leaves it unset and skips that check.

## Verification

```bash
pnpm test        # both runners: jest, then node --test over the skills
pnpm run typecheck
pnpm run build
```

`pnpm test` is [`scripts/test-all.mjs`](../../scripts/test-all.mjs), and it runs `test:jest` **and** `test:skills` every time, printing a two-line PASS/FAIL
summary to **stderr** and exiting `1` if either failed. Both halves are load-bearing:

- The two runners cover disjoint trees. Jest's `testMatch` ([`jest.config.ts`](../../jest.config.ts)) is `test/**/*.test.ts(x)` and can never reach
  `test:skills`'s own glob pair — `skills/*/tools/*.test.mjs`, where this repo's single-writer tooling is proved, plus `scripts/*.test.mjs` — so bare jest under
  the name `test` was a false green over `orchestrate.mjs` and `backlog.mjs`.
- Stderr, and last, because an orchestrated item's verification step records only a short tail of stdout-then-stderr, and jest writes its whole report to
  stderr. A summary on stdout would sort _above_ jest's output and never survive the tail.

A red jest run is not the last word: [`scripts/jest-rerun.mjs`](../../scripts/jest-rerun.mjs) reads jest's own `--json` report and reruns only the suites it
names as failed, once. If they pass, the jest half is green and the summary adds a `flaky: N suites failed, then passed on rerun — …` line (in CI also a
`::warning::` annotation); if any fails again, it stays red. A suite that keeps showing up on that line is a test to fix, not noise to accept. No report, no
failed suite (an open handle, a threshold) or an interrupted run means no rerun.

An orchestrator run verifies an item with `test`, `typecheck` and `build` resolved off [`package.json`](../../package.json), so those three are the real gate —
the same three a human types.

`typecheck` passes `--tsBuildInfoFile node_modules/.cache/tsconfig.tsbuildinfo`, and that flag is load-bearing rather than tuning. `tsconfig.json` sets
`incremental: true` with `outDir: ./dist`, so even `tsc --noEmit` writes `dist/tsconfig.tsbuildinfo` — and `dist/` belongs to **root**, because the compose
stack's server container builds into the same bind-mounted tree as the user that runs inside it. A host `pnpm run typecheck` then dies on
`error TS5033: … EACCES`, with nothing wrong with the code. Redirecting the file to `node_modules/` puts it back under the host user's ownership (and inside an
already-ignored directory). Deleting `dist/` does not fix it: the next `docker compose up` recreates it as root. Nothing in the image runs `typecheck`, so the
flag only ever affects the host.

Suites run on jest's worker pool (one worker per core less one, four at most), on a pinned timezone, with `BM_WATCHDOG=off` defaulted for every suite
(`test/helpers/env.ts`, wired through `setupFiles`). That default is not tidiness: any suite that builds `AppModule` arms the watchdog's bootstrap scan, which
reads the developer's real orchestrator state directory wherever `BM_ORCH_HOME` is unset — and with `BM_AGENTS` genuinely on in that shell, a crashed run
sitting there would have `pnpm test` start a real agent session against the developer's own repo. The same file gives every `BM_*_FILE` and `BM_*_HOME` the
server reads a temp path, `BM_ORCH_HOME` included, so no suite reads or writes the real `~/.backlog-manager` (`test/guards/env-isolation.test.ts`).
It also blanks every `BM_*_TOKEN` the server reads, because `ConfigModule.forRoot` loads the checkout's `.env` into any key that does not exist; a suite that wants
no token assigns `''` and never deletes the key, and the same guard refuses the `delete`.
A `setupFilesAfterEnv` entry, `test/helpers/jira-links-env.ts`, likewise points
`BM_JIRA_LINKS_FILE` (and `BM_JIRA_MENTIONS_FILE` beside it) at a fresh per-case temp path before every test: the link store is Mongo now and the file is only
its first-boot import source, but the import reads it and renames it once imported, so a path shared by the whole process would hand the first case's file to
whichever case imports next; a suite that sets the variable in its own `beforeEach` still wins. A second entry, `test/helpers/act-guard.ts`, fails any test that
logs a React `not wrapped in act(...)` warning and names the component (#668): a component that fetches on mount gets its mocked answer a microtask later, and a
test that awaits only what it asserts let that `setState` land after it ended — 114 such warnings from 9 suites on every run, which buried any real race among
them. The guard fails rather than filters, so a real one cannot be hidden, and touches no other `console.error`. The remedy is to await what the fetch renders,
or, when the test has nothing of the fetch's to await, `settle()` (`test/helpers/settle.ts`) once inside the suite's render helper.

Every fixture either runner creates lands in one per-run temp root, not in `/tmp` itself: jest's `globalSetup` points `TMPDIR` at a `bm-jest-<pid>-…`
directory and `globalTeardown` removes it (`test/helpers/tmp-root.ts`), and `test:skills` goes through `scripts/test-tmpdir.mjs`, which does the same around
`node --test` with a `bm-nodetest-<pid>-…` root and caps it at four files at once. A run killed before its teardown leaves its root
behind, and the next run sweeps every root whose pid is dead.
So a new suite can keep calling `mkdtempSync(join(tmpdir(), …))` without cleaning up — before this, ~69k leaked fixture directories exhausted the tmpfs's
inodes and broke every `Bash` call on the machine (#243).

The same launcher stops a node run after 30 minutes, prints `test-tmpdir: node --test timed out after 30 min and was stopped` and exits `1`, so a test file
that never ends (an open handle, a child that never exits) turns the run red and `pnpm test` still prints its summary (#1057).
`BM_NODETEST_TIMEOUT_MS` changes the limit, in milliseconds; a value that is not a positive integer is ignored. Node's own `--test-timeout` is no substitute:
it fails the test on time and then waits for the file's process all the same.

The same `globalSetup` starts one in-memory MongoDB replica set (`MongoMemoryReplSet.create({ replSet: { count: 1 } })`, in `test/helpers/global-setup.ts`)
for the whole jest run, because the code under test uses transactions and the settings writer's compare-and-swap, and each suite file gets its own
database on it (`test/helpers/mongo.ts`) — no compose `mongo` is needed. It needs a `mongod` binary: the first jest run on a machine downloads one into
`~/.cache/mongodb-binaries` (`MONGOMS_DOWNLOAD_DIR` moves it), because `pnpm-workspace.yaml` turns off `mongodb-memory-server`'s install-time download. So the
first `pnpm test` on a fresh machine pauses on that download, and offline it fails in `globalSetup` before any suite runs; every later run reuses the cache.

Two test-authoring rules have their mechanism in [`.claude/rules/tests.md`](../../.claude/rules/tests.md) and their reasoning in invariants.md: a supertest suite
listens once on `127.0.0.1` through `listenLoopback` ([bug-33](../subsystems/invariants.md#a-supertest-suite-listens-once-on-127001-through-listenloopback),
`test/guards/supertest-bind.test.ts`), and a jsdom fixture date is relative — `daysAgoDate` / `daysAgoStamp`
([bug-44](../subsystems/invariants.md#a-fixture-date-is-relative-to-the-clock-the-assertion-runs-under), `test/guards/fixture-clock.test.ts`).

A suite that needs a run file on disk writes it through `writeRunFile(orchHome, project, run)` (`test/helpers/store.ts`), which puts `run.json` where
`orchestrate.mjs`'s own `runFilePath()` does and writes a string verbatim for the corrupt-file cases; `runStateDir` is the same directory for a suite that
needs its siblings. That script is standalone with no package boundary into the TS project, so the layout is restated once there instead of in every suite.

## Failure modes

**`pnpm install` fails with `ERR_PNPM_IGNORED_BUILDS`.** A dependency has an install script that `allowBuilds` in
[`pnpm-workspace.yaml`](../../pnpm-workspace.yaml) does not name; pnpm runs none that is not named there, and the error lists the ones it ignored
(`Ignored build scripts: esbuild@0.25.12`). Name it with `true` to run the script or `false` to skip it. `esbuild` stays `true`: with `false` the install
passes and nothing says the script was skipped, so where the script was needed the symptom arrives much later than its cause, as a dev server that dies at
startup.

**Every container start reinstalls the whole dependency tree.** `PNPM_CONFIG_STORE_DIR` disagreed with the path baked into `node_modules/.modules.yaml`, so pnpm
judged `node_modules` stale. It is pinned to `/pnpm/store` on both sides — the `Dockerfile` and both compose services — and the two must stay equal. Note the
prefix: pnpm reads `PNPM_CONFIG_*` and silently ignores the npm-compatible `npm_config_*` form, which looks exactly like the bug being unfixed.

**`EADDRINUSE` after a watch restart.** The Nest CLI restarts by walking the process tree with `ps`, and swallows a missing `ps` by returning no children — so
on an image without `procps` the real server survived as an orphan holding the port and every later rebuild died. Fixed twice over: `procps` in the image, and
`--no-shell` in the `dev` script so the server is the CLI's direct child.

**The server keeps serving the old build after a merge.** `nest start --watch` runs TypeScript's own watcher, not chokidar, and by default it binds one
`fs.watch` to each source file's inode — which on Docker Desktop's virtiofs bind mount failed silently two ways (#15). A file replaced on the host (`git merge`,
`git checkout`, an atomic-write editor) gets a new inode, the container never learns the old one died, and that path is never watched again. And the long-lived
inotify instance can stop being fed at all, even for in-place writes a fresh `fs.watch` still sees. Either way Nest never recompiles or restarts, and nothing on
the board says which build is live. The server service therefore sets `TSC_WATCHFILE: DynamicPriorityPolling` and `TSC_WATCHDIRECTORY:
RecursiveDirectoryUsingDynamicPriorityPolling` in [`docker-compose.yml`](../../docker-compose.yml) — two vocabularies, and tsc treats any other directory value,
the file variable's spelling included, as its inotify default without a word. tsc honours both only while no tsconfig carries `watchOptions` — keep it that way,
or the host `pnpm run dev` polls too. `CHOKIDAR_USEPOLLING` cannot help here: tsc never reads it. A changed compose environment needs `docker compose up -d
--force-recreate server` (or `pnpm run docker:sync`); a plain `docker compose restart` keeps the container's old environment.

**Every item's date looks like its `created:` date.** `git` is missing from the container, or git refuses the read-only host mounts as dubiously owned. The scan
derives each item's `lastCommit` through `git log` and **degrades silently** to `created` on any failure, which is the exact staleness bug that rung exists to
fix. The image installs `git` and adds `safe.directory` to _system_ config — `safe.directory` is honoured only from protected configuration, so neither `-c` nor
`GIT_CONFIG_*` would work.

**A new route 404s in dev — or worse, doesn't.** The Vite proxy has exactly one entry, `/api`, asserted by `test/guards/vite-proxy.test.ts`. A route outside that
prefix is answered by Vite's SPA fallback with `index.html` rather than a 404, which reads as a broken response body instead of a missing route.

**`test/server/csp.test.ts` goes red after a theme change.** The served build carries a CSP whose `script-src` pins the pre-paint theme script's sha256
([`server/src/security.ts`](../../server/src/security.ts)). Editing that script means updating `THEME_SCRIPT_SHA256`; dev serves no CSP, so this only ever shows
up in the build path.

**A `.env` edit doesn't reach the container.** `environment:` in [`docker-compose.yml`](../../docker-compose.yml) _is_ `process.env` in the container, and
dotenv never overwrites a key already there — so a literal in that block outranks `.env` outright. That is why `BM_AGENTS` is a passthrough. `BM_AGENTS_URL` is
stack topology (`host.docker.internal`), not a policy default, so it is overridable under a **second** key instead: compose reads
`${BM_AGENTS_DOCKER_URL:-http://host.docker.internal:4173}` and never interpolates `BM_AGENTS_URL`, whose loopback value means the container itself in here. Set
`BM_AGENTS_DOCKER_URL` when that default cannot reach your host — under WSL2 it resolves and then refuses, and so do the bridge gateways, which is why
`extra_hosts: host-gateway` is no fix; use one of the host's own interface IPs, a tailnet address for preference. The symptom is a
`reachable: false, "error": "fetch failed"` from `/api/agents/status` while `curl 127.0.0.1:4173/api/health` on the host answers `200`.

<!-- docs-sync:
  sources:
    - package.json
    - jest.config.ts
    - vite.config.ts
    - pnpm-workspace.yaml
    - docker-compose.yml
    - docker-compose.run.yml
    - Dockerfile
    - .env.example
    - scripts/test-all.mjs
    - scripts/jest-rerun.mjs
    - server/src/main.ts
  kind: workflow
  verified: 57a9a8573929d2f6ef2887456e4f18bf947284c7
-->
