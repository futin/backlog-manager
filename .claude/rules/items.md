---
paths: ["server/src/items/**", "server/src/git-run.util.ts", "server/src/releases/**", "server/src/agents/items-abort.*.ts", "server/src/tracker/tracker.controller.ts", "shared/types.ts", "Dockerfile"]
---

# Rules scoped to these paths: what to do and the file that enforces it — the reason is at that code, or in docs/subsystems/invariants.md for a linked rule

- **The thirteen `/api/items/*` write routes are guarded like the agents POSTs, refused for a `files` project, and serialised per item.** Twelve sit in
  `items-write.controller.ts`, guarded on the class, behind `writerFor`; `abort` is `agents/items-abort.*`, whose `authority: 'board'` no body sets.
  `write-answer.util.ts` maps writer refusals to statuses, `write-gate.util.ts` unwritable projects (404, 400). No response carries the token, writes never move
  `polledAt`, the body PATCH never carries `labels`; `GET /api/items/claim`, `/held` are unguarded. Rules: `items-write.controller.ts`,
  `items/sources/github.source.ts`.
- **A project's source is a committed marker, resolved per request, and an `unsupported` one never falls back to `files`.** `resolveSource`
  (`server/src/items/sources/resolve.util.ts`) reads `backlog/source.json` per request and caches nothing; no marker means `files`, and an explicit
  `{"kind":"files"}` is honoured. An unsupported marker contributes no items and one error. A `github` marker with no valid `repo` resolves `tracker` and lists
  as `unsupported`, while `isTrackerProject` stays true and `writerFor` still hands out its writer. `ItemsService` throws at boot on two adapters of one kind.
  `SourceKind` widens only with its adapter. Why:
  [invariants.md](docs/subsystems/invariants.md#a-projects-source-is-a-committed-marker-resolved-per-request-and-an-unsupported-one-never-falls-back-to-files)
- **A tracker project has no item files, and that shows up in three places — and dispatch is NOT one of them.** `GET /api/items/uncommitted` answers `known:
  false`, as for an `unsupported` one; `ItemsService.body` and `find` dispatch on the ref's shape, there and nowhere else; `untyped` is a badge nothing
  derived reads. Dispatch asks nothing about `source`: a stale tracker claim does not block it unless a run or a board-dispatched session holds it, or
  `staleClaimProbe` finds its holder `working` or `question` here (`progressBlock`, `itemClaimBlock`; the server does not re-check a files item's claim).
  `resolveTrackerIds` emits bare digits alone. Why:
  [invariants.md](docs/subsystems/invariants.md#a-tracker-project-has-no-item-files-and-that-shows-up-in-three-places)
- **The middle rung of "last touched" comes from git, not the item file.** `lastCommitDates` (`server/src/items/git-dates.util.ts`) never throws: every failure
  degrades to `created`. The container needs `git` and `safe.directory` (Dockerfile). Its memo is keyed on the `HEAD` commit (on mtimes where `HEAD` will not
  resolve) and shares an in-flight spawn, which `uncommitted` must not copy.
- **The Orchestrate sheet's `uncommitted` flag is read from git per request, memoised nowhere, and must never join the memo one file over.**
  `uncommittedItemPaths` (`server/src/items/uncommitted.util.ts`) compares with the run's base (`?base=`, default `main`), never `HEAD`, in three git reads,
  never fewer, with no memo and no shared in-flight spawn. It is its own endpoint, never a `BacklogItem` field; `known` gates the render; nothing derived reads
  it; it changes no default selection. A surface stating a consequence splits it by `absent`: absent is skipped, edited since is gated and executed from the
  base's copy. Why:
  [invariants.md](docs/subsystems/invariants.md#the-orchestrate-sheets-uncommitted-flag-is-read-from-git-per-request-and-memoised-nowhere)
- **The server never spawns git synchronously: every git read is `runGit`, async, bounded at 10 s, and a timeout lands in the failure branch the call site
  already had.** `runGit` (`server/src/git-run.util.ts`) answers `null` for every failure alike and `''` for a silent success, so test `!== null`; a new branch
  for a timeout is a new decision. Only `lastCommitDates` and the releases reader share a pending spawn. `test/server/git-run.test.ts` fails on a `*Sync` spawn
  under `server/src`; synchronous `fs` reads are allowed. Why:
  [invariants.md](docs/subsystems/invariants.md#the-server-never-spawns-git-synchronously-in-a-request-path)
- **Item bodies are served through a registry-built allowlist** (`allow.util.ts`); a file outside the `backlog/` of every registered `files` project 404s.
  `ItemsService` alone decides which projects have item files: read them through its `itemsOf`, `find` or `body`, never the scanner or the allowlist from
  outside `items/` (`test/guards/server-layering.test.ts`).
- **`releases/` is read-only and git only**: `GET /api/releases` reads this checkout's release tags for the rail's version chip, and calls out to nothing.
