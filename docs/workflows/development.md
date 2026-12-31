# Running the app while you work on it

Run this when you want the board in front of you — either the whole stack in Docker or the two processes on the host: the Nest API serves `/api`, and Vite
serves the client and proxies `/api` to it. In development you open **Vite**, not the API — that is the one with hot reload. There is no fixture to load: the
registry file and each registered project's `backlog/` directory _are_ the backlog data, so a working checkout plus a registered project is the whole setup.

## Steps

### Once

pnpm only, pinned by [`packageManager`](../../package.json) and enforced through corepack in the image, which is `node:24-slim`
([`Dockerfile`](../../Dockerfile)). Node ≥ 22.13 is this repo's own floor (`engines.node`), not pnpm's.
`@types/node` follows the major of that floor, 22, and not the image's 24: code must run on the oldest Node the floor allows, and newer types would let a call
through that Node 22 does not have. So a newer major of the types on the registry does not make them behind; the two numbers move together, and
`test/guards/node-types.test.ts` fails when only one does.

```bash
pnpm install
cp .env.example .env
```

Everything in [`.env.example`](../../.env.example) but `PORT=4322` is commented out and documents its own default — `PORT` is set live, to the same 4322
`server/src/main.ts` falls back to, so copying the file leaves the API where it was. [README's Configuration](../../README.md#configuration) also names the
settings it leaves out, mostly state-file paths and time limits. The common reasons to edit it are moving the host-side ports, pointing the container at a
project tree that isn't `~/Documents/custom-projects` (or, with `BM_JIRA_REPO_ROOT`, at a tree of Jira-mapped repos that isn't `~/Documents/timify-projects`),
turning dispatch on, giving the GitHub, Jira and GitLab connections their credentials, and naming this machine (`BM_MACHINE_NAME`, which each machine sets in
its own board's `.env`, so a PR card can link to the session that opened the PR). A reverse proxy also needs its host name in `BM_ALLOWED_HOSTS`, or the API
answers every request through it with a 403. That key covers the API port, and the whole board under `docker:run`, where the API serves the client. It does not
cover the dev stack's web port: Vite there admits only an IP, `localhost` and `.ts.net` names, whatever the key says. A proxy that rewrites `Host` without
rewriting `Origin` also gets a 403 on every guarded POST, because the origin guard compares the two's host and port. It ignores the scheme, so a
TLS-terminating proxy that keeps `Host` passes.

`BM_AGENTS` is **off** by default, and compose passes it through as `${BM_AGENTS:-off}` rather than setting a literal, so that documented default survives the
documented quick start. The credentials pass through the same way, empty when unset (`${BM_GITHUB_TOKEN:-}`), because a literal there would commit a token, or
one machine's account, to the repo. Absent is a supported state: without `BM_GITHUB_TOKEN` the tracker poller stays disarmed; until `BM_JIRA_SITE`,
`BM_JIRA_EMAIL` and `BM_JIRA_TOKEN` are all set Jira reads as not configured and its poller stays disarmed ([jira.md](../subsystems/jira.md)); until
`BM_GITLAB_SITE` and `BM_GITLAB_TOKEN` are both set the board has no delivery marks. `BM_GITLAB_REVIEW_BOT` empty reads as its default `coderabbitai`.
`BM_API_PORT` also moves the skills: in a tracker project `backlog.mjs` dials `http://127.0.0.1:${BM_API_PORT:-4322}`, so there is no second port setting for
them.

### The whole stack

```bash
pnpm run docker:up
```

Then open **http://localhost:5177**. `docker:sync` is down-then-up, for after a dependency change; `docker:down` stops it. Both services build
from the same dev image and receive the source through a bind mount, so a code change needs no rebuild — but [`vite.config.ts`](../../vite.config.ts) and the
[`vite.settings.ts`](../../vite.settings.ts) it imports are read at server start, so editing either needs `docker compose restart client`.

`docker:up` builds with Docker's layer cache, so neither it nor `docker:sync` is a rebuild from scratch. For that, run `docker compose build --no-cache` and
then `pnpm run docker:sync`. When the dependencies in the container are stale, delete only their volume: `docker compose down`, then `docker volume rm` with the
full name `docker volume ls` prints for the one ending in `backlog-manager-node-modules`; the next `docker:up` fills it again from the image. Do not reach for
`docker compose down -v`: it deletes the `mongo-data` volume too, and with it the board's settings and Jira state. It leaves the `.migrated-*` copies under
`~/.backlog-manager/settings/` ([api.md](../subsystems/api.md#database--the-state-store)).

`pnpm run docker:run` is the same stack without the development half ([`docker-compose.run.yml`](../../docker-compose.run.yml)): one app container beside
`mongo` builds both halves and serves the client on the same web port, using less memory than the watch-mode pair because no watcher and no Vite run. It tears
the stack down first because a still-running client would hold `:5177`; `docker:up` and `docker:down` switch back and stop it as before.

The client runs Vite without `CHOKIDAR_USEPOLLING`. Docker Desktop's VirtioFS delivers host edits to the container as inotify events, so HMR fires on its own.
If an edit on the host ever stops reaching the browser, putting `CHOKIDAR_USEPOLLING: 'true'` back on the client service is the fallback.

### Host only

```bash
pnpm run dev      # Nest API, watch mode
pnpm run dev:web  # Vite
```

Ports are API **4322** and Vite **5177** (guide-manager holds 4321/5175/5176 on this machine). A host run moves them with `PORT` and `WEB_PORT`, not the `BM_*`
pair: the API reads `PORT` from `.env` or the shell, and Vite reads `WEB_PORT` for itself and `PORT` for its `/api` proxy target from the shell only —
`vite.settings.ts` does not load `.env`. `BM_API_PORT` / `BM_WEB_PORT` in `.env` move only the compose stack's published host ports (inside the stack both are
fixed), and `BM_API_PORT` is also the port the skills dial, so a host API moved with `PORT` needs `BM_API_PORT` set to the same number for a tracker project's
skills to reach it.

### What binds where

Both processes bind `127.0.0.1` unless `BM_BIND` says otherwise ([`server/src/main.ts`](../../server/src/main.ts), and the same default and override in
`vite.settings.ts`). Nothing here has auth in front of it and `/api/items/body` reads registered projects' files straight off disk, so the bind is the access
control. Compose sets `BM_BIND=0.0.0.0` in both services for the opposite reason: there the `127.0.0.1:<port>:<port>` publish is the boundary, and a
container-loopback bind would only make the published port unreachable. Before widening it: with `BM_AGENTS` on, the bind also fronts a POST that starts a
session with file-write permission, and the [Host allowlist](../../server/src/allowed-hosts.ts) admits every IP address.

Reaching the board from another device is a separate, deliberate step: `pnpm run tailnet` ([`scripts/tailnet.mjs`](../../scripts/tailnet.mjs)) puts a `tailscale
serve` in front of the loopback port, reading `BM_WEB_PORT` the way compose reads it, because a hand-typed `tailscale serve` stores a second copy of the port
inside tailscaled, which drifts. That serve is also the only thing that makes `allowedHosts: ['.ts.net']` in the Vite config mean anything.

### What the container mounts

`~/.backlog-manager` and the project tree come in **read-only**, at their host paths, because the registry stores absolute host paths and they have to mean the
same thing inside. One nested mount is read-write: `~/.backlog-manager/settings`, the only directory the server itself writes files in (the run control
requests, `tick.json`, `review.json`, `headless.json` and the first-boot import's `.migrated-<ISO>` renames); all other state is in the `mongo` compose service,
a one-member replica set the server reaches at `mongo:27017` and never waits for. The image also carries `git` and a system-config `safe.directory` — see
Failure modes. On the host, `pnpm run dev` reaches that same Mongo on `127.0.0.1:27018` unless `BM_MONGO_URL` says otherwise, so `pnpm run docker:up` must have
started it once. The host API does not read `BM_MONGO_PORT`, which moves only the host side of compose's publish: move it and `BM_MONGO_URL` has to move with
it. `review.json` is also read on the host, by `review.mjs`, so `BM_REVIEW_FILE` moves it only when it is set for both the server and the shell that runs the
skill.

A second tree comes in read-only the same way: `BM_JIRA_REPO_ROOT` (default `~/Documents/timify-projects`), the repos a Jira project is mapped to in Setup →
Repositories. The server never writes them — `jira.mjs worktree` does, on the host. A host path that does not exist is created by Docker's bind mount as an
empty directory (root-owned on Linux), so point the variable at a directory that already exists. Compose also hands the server both roots, `:`-joined, as
`BM_REPO_ROOTS` — compose's to set, not `.env`'s — so a mapped repo outside every mount reads as "not mounted into the board" rather than as missing; a host-run
API leaves it unset and skips that check.

## Verification

```bash
pnpm test        # both runners: jest, then node --test over the skills
pnpm run typecheck
pnpm run build
```

`pnpm test` is [`scripts/test-all.mjs`](../../scripts/test-all.mjs), and it runs `test:jest` **and** `test:skills` every time, printing a two-line PASS/FAIL
summary to **stderr** and exiting `1` if either failed. Both halves are load-bearing:

- The two runners cover disjoint trees. Jest's `testMatch` ([`jest.config.ts`](../../jest.config.ts)) is `test/**/*.test.ts(x)` and can never reach
  `test:skills`'s own globs, `skills/*/tools/*.test.mjs` and `scripts/*.test.mjs`, so bare jest under the name `test` was a false green over `orchestrate.mjs`
  and `backlog.mjs`.
- Stderr, and last, because an orchestrated item's verification step records only a short tail of stdout-then-stderr, and jest writes its whole report to
  stderr. A summary on stdout would sort _above_ jest's output and never survive the tail.

A red jest run is not the last word: [`scripts/jest-rerun.mjs`](../../scripts/jest-rerun.mjs) reruns only the failed suites, once. If they pass, the jest half
is green and the summary adds a `flaky: N suites failed, then passed on rerun — …` line (in CI also a `::warning::` annotation). A suite that keeps showing up
on that line is a test to fix, not noise to accept.

An orchestrator run verifies an item with the same three, resolved off [`package.json`](../../package.json), so they are the real gate.

`typecheck` passes `--tsBuildInfoFile node_modules/.cache/tsconfig.tsbuildinfo`, and that flag is load-bearing. `tsconfig.json` sets `incremental: true` with
`outDir: ./dist`, so even `tsc --noEmit` writes `dist/tsconfig.tsbuildinfo` — and `dist/` belongs to **root**, because the compose stack's server container
builds into the same bind-mounted tree. A host `pnpm run typecheck` then dies on `error TS5033: … EACCES`, with nothing wrong with the code. Deleting `dist/`
does not fix it: the next `docker compose up` recreates it as root.

`typecheck` then runs `tsc -p tsconfig.vite.json`, which covers `vite.config.ts` alone and checks it as the ES module Vite loads it as; the main
`tsconfig.json` compiles to CommonJS and does not include it. Vite 8 and its React plugin ship as ES modules only, which jest's CommonJS loader cannot load.
That is why the `server` and `build` settings sit in `vite.settings.ts`, which imports nothing from Vite: jest can load that file, and the bind, proxy and
font checks read it.

Nest 12 ships as ES modules only as well. Node 22.12 and later loads those through `require`, so the CommonJS server build needs nothing, but jest's own loader
cannot. [`test/helpers/nest-esm-transform.js`](../../test/helpers/nest-esm-transform.js) compiles the `@nestjs` packages to CommonJS for it, wired in
[`jest.config.ts`](../../jest.config.ts).

Suites run on jest's worker pool (one worker per core less one, four at most), on a pinned timezone, with `BM_WATCHDOG=off` defaulted for every suite
(`test/helpers/env.ts`). That default is not tidiness: any suite that builds `AppModule` arms the watchdog's bootstrap scan, which reads the developer's real
orchestrator state directory wherever `BM_ORCH_HOME` is unset — and with `BM_AGENTS` on in that shell, a crashed run sitting there would have `pnpm test` start
a real agent session against the developer's own repo. The same file gives every `BM_*_FILE` and `BM_*_HOME` the server reads a temp path, so no suite reads or
writes the real `~/.backlog-manager` (`test/guards/env-isolation.test.ts`), and blanks every `BM_*_TOKEN`, because `ConfigModule.forRoot` loads the checkout's
`.env` into any key that does not exist; a suite that wants no token assigns `''` and never deletes the key, and the same guard refuses the `delete`.
`test/helpers/jira-links-env.ts` points `BM_JIRA_LINKS_FILE` and `BM_JIRA_MENTIONS_FILE` at a fresh path before every test, because the first-boot import
renames the file it reads; a suite that sets the variable in its own `beforeEach` still wins. `test/helpers/act-guard.ts` fails any test that logs a React `not
wrapped in act(...)` warning and names the component (#668): it fails rather than filters, so a real race cannot be hidden. The remedy is to await what the
fetch renders, or, when the test has nothing of the fetch's to await, `settle()` (`test/helpers/settle.ts`) once inside the suite's render helper.

Every fixture either runner creates lands in one per-run temp root, not in `/tmp` itself (`test/helpers/tmp-root.ts` for jest, `scripts/test-tmpdir.mjs`, which
also caps `node --test` at four files at once, for `test:skills`), and a run killed before its teardown has its root swept by the next one. So a new suite can
keep calling `mkdtempSync(join(tmpdir(), …))` without cleaning up — before this, ~69k leaked fixture directories exhausted the tmpfs's inodes and broke every
`Bash` call on the machine (#243).

`scripts/test-tmpdir.mjs` also stops a node run after 30 minutes, prints `test-tmpdir: node --test timed out after 30 min and was stopped` and exits `1`, so a
test file that never ends turns the run red and `pnpm test` still prints its summary (#1057). `BM_NODETEST_TIMEOUT_MS` changes the limit, in milliseconds.
Node's own `--test-timeout` is no substitute: it fails the test on time and then waits for the file's process all the same.

Jest's `globalSetup` starts one in-memory MongoDB replica set (`test/helpers/global-setup.ts`) for the whole run, because the code under test uses transactions
and the settings writer's compare-and-swap, and each suite file gets its own database on it (`test/helpers/mongo.ts`) — no compose `mongo` is needed. It needs a
`mongod` binary: the first jest run on a machine downloads one into `~/.cache/mongodb-binaries` (`MONGOMS_DOWNLOAD_DIR` moves it), because `pnpm-workspace.yaml`
turns off `mongodb-memory-server`'s install-time download. So the first `pnpm test` on a fresh machine pauses on that download, and offline it fails in
`globalSetup` before any suite runs; every later run reuses the cache.

Two test-authoring rules have their mechanism in [`.claude/rules/tests.md`](../../.claude/rules/tests.md): a supertest suite listens once on `127.0.0.1` through
`listenLoopback` ([bug-33](../subsystems/invariants.md#a-supertest-suite-listens-once-on-127001-through-listenloopback)), and a jsdom fixture date is relative —
`daysAgoDate` / `daysAgoStamp` ([bug-44](../subsystems/invariants.md#a-fixture-date-is-relative-to-the-clock-the-assertion-runs-under)).

A suite that needs a run file on disk writes it through `writeRunFile(orchHome, project, run)` (`test/helpers/store.ts`); `runStateDir` is the same directory
for its siblings. `orchestrate.mjs` is standalone, so its layout is restated once there instead of in every suite.

## Failure modes

**`pnpm install` fails with `ERR_PNPM_IGNORED_BUILDS`.** A dependency has an install script that `allowBuilds` in
[`pnpm-workspace.yaml`](../../pnpm-workspace.yaml) does not name, and the error lists it (`Ignored build scripts: <name>@…`). Name it with `true` to run the
script or `false` to skip it. Use `false` only when nothing here needs the script: the install then passes and nothing says it was skipped, so a script that
was needed shows up much later than its cause, as a tool that dies at startup.

**Every container start reinstalls the whole dependency tree.** `PNPM_CONFIG_STORE_DIR` disagreed with the path baked into `node_modules/.modules.yaml`, so pnpm
judged `node_modules` stale. It is pinned to `/pnpm/store` on both sides — the `Dockerfile` and both compose services — and the two must stay equal. Note the
prefix: pnpm reads `PNPM_CONFIG_*` and silently ignores the npm-compatible `npm_config_*` form, which looks exactly like the bug being unfixed.

**`EADDRINUSE` after a watch restart.** The Nest CLI restarts by walking the process tree with `ps`, and swallows a missing `ps` by returning no children — so
on an image without `procps` the real server survived as an orphan holding the port and every later rebuild died. Fixed twice over: `procps` in the image, and
`--no-shell` in the `dev` script so the server is the CLI's direct child.

**The server keeps serving the old build after a merge.** `nest start --watch` runs TypeScript's own watcher, not chokidar, and its inotify watches failed
silently on Docker Desktop's virtiofs bind mount (#15): a file replaced on the host (`git merge`, `git checkout`, an atomic-write editor) gets a new inode that
is never watched again, and nothing on the board says which build is live. The server service therefore sets `TSC_WATCHFILE: DynamicPriorityPolling` and
`TSC_WATCHDIRECTORY: RecursiveDirectoryUsingDynamicPriorityPolling` in [`docker-compose.yml`](../../docker-compose.yml) — two vocabularies, and tsc treats any
other directory value, the file variable's spelling included, as its inotify default without a word. tsc honours both only while no tsconfig carries
`watchOptions` — keep it that way, or the host `pnpm run dev` polls too. `CHOKIDAR_USEPOLLING` cannot help here: tsc never reads it. A changed compose
environment needs `docker compose up -d --force-recreate server` (or `pnpm run docker:sync`); a plain `docker compose restart` keeps the old environment.

**Every item's date looks like its `created:` date.** `git` is missing from the container, or git refuses the read-only host mounts as dubiously owned: the scan
derives each item's `lastCommit` through `git log` and **degrades silently** to `created` on any failure. The image installs `git` and adds `safe.directory` to
_system_ config — `safe.directory` is honoured only from protected configuration, so neither `-c` nor `GIT_CONFIG_*` would work.

**A new route 404s in dev — or worse, doesn't.** The Vite proxy has exactly one entry, `/api`, asserted by `test/guards/vite-proxy.test.ts`. A route outside that
prefix is answered by Vite's SPA fallback with `index.html` rather than a 404, which reads as a broken response body instead of a missing route.

**`test/server/csp.test.ts` goes red after a theme change.** The served build's CSP pins the pre-paint theme script's sha256, so editing that script means
updating `THEME_SCRIPT_SHA256` ([`server/src/security.ts`](../../server/src/security.ts)). Dev serves no CSP, so this only shows up in the build path.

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
    - vite.settings.ts
    - pnpm-workspace.yaml
    - docker-compose.yml
    - docker-compose.run.yml
    - Dockerfile
    - .env.example
    - scripts/test-all.mjs
    - scripts/jest-rerun.mjs
    - server/src/main.ts
  kind: workflow
  verified: 15710a5146fcb6b6662b7fc6095232445cb5910f
-->
