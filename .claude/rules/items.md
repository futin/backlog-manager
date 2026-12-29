---
paths: ["server/src/items/**", "server/src/git-run.util.ts", "server/src/releases/**", "server/src/agents/items-abort.*.ts", "server/src/tracker/tracker.controller.ts", "shared/types.ts", "Dockerfile"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **The thirteen `/api/items/*` write routes are guarded like the agents POSTs, refused for a `files` project, and serialised per item.** Every one of them is
  `@UseGuards(SameOriginPostGuard)` (`items-write.controller.ts`, one decorator on the class) and each is a thin pass-through to an `ItemWriter` method:
  `ItemsService.writerFor` gates the `project` against the registry by a RAW string compare, resolves the marker per request, and answers `unregistered` (404)
  / `files` (400, `this project's items are files — the skills write them directly`) / `unsupported` (400, carrying `resolveSource`'s own reason) / the call.
  None of those four makes a network request. `FilesSource` has no `writer` at all, and that absence IS the rule. The adapter answers a VALUE for every
  failure (`WriteRefusal`), and `answer` (`write-answer.util.ts`, #270) is the only mapping from one to a status — the twelve routes here, `abort` and the
  `GET /api/items/claim` read all go through it: `no-token` 503 · `not-found` 404 · `conflict` 409 · `rate-limited`
  429 · anything else 502. `heartbeat` also takes `finished: { at, status }` (task-48), validated field by field and accepted on a RELEASED claim, where it
  sets `finished` and nothing else — `finish` stamps a claim its terminal stage already released. `claim` takes an optional `host` (bug-46), validated by
  `optional()` as a non-empty string or a 400 naming the field: absent is a value (a caller that sends none writes no `host` key at all), but a blank or a
  non-string is a mistake worth hearing about. It is never derived here — a hostname read in the compose stack is a container id. `claim` also takes an
  optional `next` (`nextOf`), the issue numbers a groom has not come to yet: refused with a 400 beside any phase but `groom`, when it is not a non-empty array of
  distinct positive integers (`null` included), or when it names the claimed issue. `release` takes the same
  optional `host` through the same `optional()` (bug-48), as the assertion behind the release rule's third clause; the liveness proof that makes it narrow lives
  in `backlog.mjs abort`, never here, because this process can see neither the caller's filesystem nor its process table. `body` takes an optional `session`
  (#341) through the same `optional()` — `backlog.mjs body` always sends its own: when that session holds a LIVE claim on the issue, `GithubSource.pinBody`
  writes `pin` (`bodyHash` of the body GitHub's PATCH answered) into that claim comment inside the same per-URN chain, straight after the PATCH; no session or
  no live claim held by it pins nothing, and a failed claim read or edit after a landed PATCH is a 201 carrying `pinWarning` (`ItemBodyResult`), never a
  refusal. `GithubSource` keeps a `Map<urn,
  Promise>` so two local sessions never race on one item, and every response is absorbed into the poller's cache — but a write never moves `polledAt`, because
  nothing was polled. The token stays in the process; no response carries it. `state` takes `done`, `out-of-scope` or `open` (#1022, anything else a 400): `open`
  reopens a finished issue on the same chain, comment first and then the PATCH, writes nothing to one already open, and is the 409 every status is over
  `not_planned`; `orchestrate.mjs reopen-merged` is its one sender. The eighth, `queue` (task-52), takes `{ project, id, queued }` with `queued` a
  literal boolean or a 400, adds or removes `orchestrator:queued` through `ItemWriter.queue` on the same per-URN chain, and answers a REMOVAL's GitHub 404 as
  success, because every `queued: false` caller is a sweep. The ninth, `abort` (#225), is the one outside this directory — `agents/items-abort.controller.ts`,
  because it calls the dashboard — yet gates and maps through the same exported `writable`/`answer`, and releases with `authority: 'board'`, a field the
  `release` route never parses, so no HTTP body can set it. Its service has a second caller, a groom group's Stop (`GroomGroupsService`), under the same proofs. The tenth, `review` (execute `pr` mode), is `queue`'s twin: `{ project, id, inReview }` with
  `inReview` a literal boolean or a 400, adding or removing the `in-review` label through `ItemWriter.review` on the same per-URN chain, a removal's 404
  answered as success, and a landed REMOVAL re-reading the issue into the cache (an add absorbs nothing, so the label reaches the cache in the same sync as
  the PR pr-mode opened). The eleventh, `plan-review` (backlog-tick), is `review`'s twin again: `{ project, id, planReview }` with `planReview` a literal boolean
  or a 400, adding or removing the `plan-review` label through `ItemWriter.planReview` on the same per-URN chain, a removal's 404 answered as success. It is the
  hold a tick's groom puts on a plan nobody has read, and `create` and `body` carry the same mark as an optional `planReview` (a literal boolean or a 400, like
  `runnerFix`) so the label lands in the write that wrote the plan: in `create`'s own request, and in `body` as a label call on the same chain — an ADD after
  the `ifUpdatedAt` check and BEFORE the patch, CHECKED, a failure refused with nothing written, the patch's response (which then carries the label) absorbed
  so `show --json` sees the mark at once; a REMOVAL after the patch, checked (a 404 is success), then the issue re-read into the cache. Never `labels` in the
  PATCH, which replaces the set and would race the claim's and the queue's labels. The `plan-review` route re-reads and absorbs too, and takes an optional
  `ifBodyHash` (#884; blank or a non-string is a 400, never "absent"): the issue is read fresh inside the chain first, and a body with another `bodyHash` is a 409
  `#<n> changed since you read it` with no label touched. `GET /api/items/body` names the text it served in `x-bm-body-hash` (`BODY_HASH_HEADER`), the value the
  board's Approve plan sends back. A request without `ifBodyHash` stays valid and unchecked, for the CLI; the board never sends one (`PlanApprove` is held while
  it has no hash).
  Its label is `PLAN_REVIEW_LABEL` (`tracker/labels.ts`), the eleventh. The twelfth, `points`, takes `{ project, id, points }` with `points` one of `POINTS`
  (`shared/types.ts`) or `null` to clear, anything else a 400; an absent key is not `null`. It replaces one label out of six, on the same per-URN chain, in this
  order: a fresh read, a 409 `#<n> is not a bug or a task` (a clear is never refused for that), the missing label ADDED, every other `points:*` label REMOVED (a
  404 is success), a re-read into the cache. The add goes first so a failure half way leaves two scores, read as the higher one and reported, and never none;
  the refusal is answered, the re-read still runs, and the same request finishes the job. `create` takes an optional `points` too. The thirteenth, `unhold`,
  takes `{ project, id, commentId, session? }` with `commentId` a positive integer or a 400, and stamps `cleared` on that claim comment (`clearVerdict`,
  `tracker/hold.ts`, over a fresh read); it moves no label, a repeat writes nothing and succeeds, and held, stopped-again and not-on-hold are 409s.
  The two READS beside them are unguarded like every other GET: `GET /api/items/claim`, which exists because `start` and `stop` are two processes, and
  `GET /api/items/held` (`localHold`, `items/held.util.ts`), which reports a local `execute/<n>` branch and `.worktrees/execute-<n>` for the Lift review
  confirmation, behind `writable` and the repo and id checks, and decides nothing. Why:
  [invariants.md](docs/subsystems/invariants.md#the-thirteen-item-write-routes-are-guarded-refused-for-files-and-serialised-per-item)
- **A project's source is a committed marker, resolved per request, and an `unsupported` one never falls back to `files`.** `resolveSource`
  (`server/src/items/sources/resolve.util.ts`) reads `backlog/source.json` per request, caches nothing, and answers `missing` / `files` / `tracker` /
  `unsupported`; `ItemsService` dispatches over the adapters registered under `ITEM_SOURCES` and **throws at boot** if two claim one kind. Absent means `files`;
  an explicit `{"kind":"files"}` is honoured, and `files` never has to be registered. An unsupported marker contributes **no items** and one
  `ItemsIndex.errors` entry (prefixed with the marker's path), with `source: 'unsupported'`, zero counts and `missing: false` — `missing` still means no
  `backlog/` at all, whose `source` is `null`. A `github` marker with no valid `repo` resolves `tracker`, and `ItemSource.canHonour` turns it `unsupported` in
  `/api/projects` and `sourceOf`, matching `/api/trackers`; its one error is the adapter's `list`, and `writerFor` and `isTrackerProject` keep answering tracker.
  `SourceKind` is the closed list of adapters this build ships (`'files' | 'github'` since task-45) and widens only with the adapter;
  `BacklogItem.source` is required so the compiler is the fixture checklist. Why:
  [invariants.md](docs/subsystems/invariants.md#a-projects-source-is-a-committed-marker-resolved-per-request-and-an-unsupported-one-never-falls-back-to-files)
- **A tracker project has no item files, and that shows up in three places — and dispatch is NOT one of them.** `GET /api/items/uncommitted` answers
  `known: false`, and `uncommitted` stays a sibling endpoint nothing derived reads; `ItemsService.body` AND `ItemsService.find` dispatch on the REF'S SHAPE — a
  `gh:<owner>/<repo>#<n>` URN to the tracker adapter, anything else to files — in ONE place each side calls, and the adapter gates on the registry exactly as
  the files allowlist does; and `untyped` is a rendered badge that NOTHING derived reads (no type label → `ideas` with the badge and no error; two → the first
  alphabetically AND one `errors` entry). A closed issue keeps its `type:*` label so the original type is recoverable. **Dispatch is derived like any other
  item's since task-46** (the lift): `deriveAction` asks nothing about `source`, and the per-item block that stops a claimed tracker item is the claim,
  read by `progressBlock` off the `started` the mapper fills. Since #227 that block has ONE tracker-specific branch: a STALE hand claim lets dispatch through
  (the spawned session's `start` retires it), while a stale claim held by a run or by a session the board dispatched still blocks; and `AgentsService.dispatch`
  re-checks a tracker item's claim server-side (`itemClaimBlock`, same order, a stale claim going through `staleClaimProbe`) — a files item is not re-checked. **The ORCHESTRATOR lifted one phase later (task-47, phase
  4a)**: `projectIsFiles` is deleted and `AgentsService.orchestrate`'s `arrives in phase 4` 400 is gone, and what replaced them is `resolveIds` learning the
  vocabulary — `resolveTrackerIds` proves an id against `ItemsService` where the files path proves it against a directory scan, accepts `#31`, this project's own URN and a
  bare `31` (a URN naming another repo, compared case-insensitively, is a 400 — #270), and **emits bare digits alone**, so no `#` reaches the prompt. Why:
  [invariants.md](docs/subsystems/invariants.md#a-tracker-project-has-no-item-files-and-that-shows-up-in-three-places)
- **The middle rung of "last touched" comes from git, not the item file.** `lastCommit` (`server/src/items/git-dates.util.ts`) is the committer date of the last
  commit touching the file, keyed relative to the project path; every failure degrades to `created`, never throws. The container needs `git` installed and
  `safe.directory` in system config (Dockerfile). Memoised per project against the commit `HEAD` points at, read off the filesystem (`headSha`: detached sha, else the loose ref then `packed-refs`, in
  `commondir` for a linked worktree — never a spawn), falling back to the mtimes of `index` and `logs/HEAD` when it cannot be resolved (#747); `scanProject`'s
  per-file parse memo (`scan.util.ts`, keyed on each file's `ino`+`size`+`mtimeMs`+`ctimeMs`, `lastCommit`/`project`/`projectPath` applied per scan) is the
  other memo in `items/`, and `FilesSource.find` scans only the projects whose realpathed `backlog/` holds the ref. Since #277
  `lastCommitDates` is async and ALSO shares one in-flight spawn: concurrent misses for the same project and the same fingerprint get the one pending promise
  instead of each spawning git; a caller whose fingerprint differs is not handed it (that spawn began before whatever moved the key); the entry is dropped
  when the spawn settles, and a failed read (timeout, not a repo) is neither memoised nor kept pending, so the next call asks again. That sharing belongs to
  this function ALONE — see the `uncommitted` bullet below. Why:
  [invariants.md](docs/subsystems/invariants.md#the-middle-rung-comes-from-git-not-the-item-file)
- **The Orchestrate sheet's `uncommitted` flag is read from git per request, memoised nowhere, and must never join the memo one file over.**
  `uncommittedItemPaths` (`server/src/items/uncommitted.util.ts`), behind `GET /api/items/uncommitted`, is the one implementation. The question is "differs from
  the run's base" — `?base=`, the sheet's picked branch, proved by `resolveBaseBranch` like the orchestrate route's and defaulting to `main` (#254) — never
  "differs from `HEAD`"; three git reads (`diff` plus `ls-files --others` for membership, `ls-tree` at `main` for each row's fate), never fewer; a sibling endpoint, never a `BacklogItem` field; `known`
  gates the render; nothing derived reads it; it changes no default selection. Any surface stating a consequence must split it, by the endpoint's per-row `absent`:
  absent from `main` is skipped, present-but-edited is executed on `main`'s bytes. Async since #277, and it still never joins the memo one file over: no
  memo, and no in-flight sharing either — two concurrent calls spawn git twice, because a call that arrives after an edit must not be handed a read that began
  before it (`test/server/git-run.test.ts` pins it). Why:
  [invariants.md](docs/subsystems/invariants.md#the-orchestrate-sheets-uncommitted-flag-is-read-from-git-per-request-and-memoised-nowhere)
- **The server never spawns git synchronously: every git read is `runGit`, async, bounded at 10 s, and a timeout lands in the failure branch the call site
  already had.** `server/src/git-run.util.ts` is the one way this server runs git — `runGit(args, { cwd?, maxBuffer? })` answers stdout, or `null` for every
  failure alike (timeout, non-zero exit, spawn error, oversized output), and `''` for a command that succeeded and printed nothing, so a caller that only wants
  "did it exit 0" tests `!== null`. `GIT_TIMEOUT_MS` is 10 000, `execFile`'s `timeout`; the synchronous callers carried 5 s because that was a cap on how long
  the whole process could freeze, and async removes the freeze, so the bound now only says how long a request waits before the degraded answer. The call sites
  and what a `null` means to each: `lastCommitDates` → the empty map (falls back to `created`), `uncommittedItemPaths` → `known: false`, `originRepo` → `null`,
  `resolveBaseBranch` → the same 400 a missing branch gets, `OrchestrateArgsService.branches` → an empty list, and `ReleasesService`'s four reads — `for-each-ref` → the
  empty shape, `describe` → `current: null`, `remote get-url` → no `url`, `rev-parse` → the answer is not memoised, `localHold`'s `for-each-ref` → `branch: null` (never `false`, which would read as "nothing here"). No call site grew a new branch for a timeout and none may:
  a caller with a reason a timeout should differ from a missing repo is a new decision, not a refactor. `stdout` only, stdin closed, stderr dropped.
  `test/server/git-run.test.ts` is the guard: a fake slow `git` on `PATH`, the timeout landing in each branch above, the sharing cases, a route case in which
  `/api/health` answers in tens of milliseconds while `/api/items` waits out a 1 s git, and a grep that fails on `execFileSync`, `spawnSync` or `execSync`
  anywhere under `server/src`. The synchronous `fs` reads (`readFileSync`, `readdirSync`, `statSync`) stay synchronous on purpose — they were not the
  bottleneck. Why: [invariants.md](docs/subsystems/invariants.md#the-server-never-spawns-git-synchronously-in-a-request-path)
- **Item bodies are served through a registry-built allowlist** (`allow.util.ts`); a file outside every registered `backlog/` 404s.
- **`releases/` is read-only and git only**: `GET /api/releases` reads this checkout's release tags for the rail's version chip, and calls out to nothing.
