# Server state in MongoDB (tiers 1–2) — design

Date: 2026-12-09. Status: draft, awaiting approval.

## Intent

The server keeps all of its own state in JSON files under `~/.backlog-manager/settings/` and in process memory. The user is a backend developer and wants this
backend to stand on a real database, for two reasons they named:

1. **Robustness.** Every store today is a read-merge-write of a whole file (`writeJsonAtomic`), with hand-built recovery: `.bad-<ISO>` renames, 409s for "the
   file cannot be read", per-entry fallback on read. Some state that matters lives only in memory and is lost on restart (the mentions `answeredAt` and
   `uncertain` marks — losing `uncertain` can re-post a Jira reply that already landed; losing `answeredAt` can resurface an answered mention).
2. **Query and history.** The Jira link store is already 81 KB of history (sessions per ticket, 90 days, 20 per key) that can only be read by loading the
   whole file. It should be queryable by index.

This spec moves the server-owned stores ("tiers 1–2" of the 2026-12-09 inventory) to MongoDB through Mongoose. It is a storage change: routes, payloads and
client behaviour stay as they are. New history routes or UI are a later spec; this one only makes them cheap by putting the indexes in place.

## Relation to earlier decisions

The 2026-09-15 rejection of a "Jira-like Postgres re-platform" (idea-12) was about where backlog **items** live. Items stay in GitHub issues / Jira / the
project `backlog/` files; nothing here touches them. This spec covers only state the server itself owns. It does retire the "No database" line in `CLAUDE.md`
and `docs/overview.md`, which must be updated.

## Goals

- Every store in scope lives in MongoDB, one Mongo per machine, run by docker-compose.
- Reads are fresh on every use, from Mongo, with no cache (the existing "read fresh, cached nowhere" rule keeps holding).
- Writes are single-document (or single transaction) updates, never a whole-store rewrite.
- `answeredAt` and `uncertain` survive a restart.
- Existing files are imported once, automatically, and kept on disk renamed.
- The server boots and serves everything that does not need Mongo while Mongo is down.

## Non-goals

- No new routes, payload fields or UI for history (a follow-up spec).
- No shared / multi-machine database. One Mongo per machine; documents carry no machine id.
- No cache layer. The repository interface is the seam where one could be added later, only if profiling shows a hot read.
- Skill-written or skill-read stores stay files (see Scope).
- No change to the GitHub / Jira / GitLab poller caches (they stay in memory).

## Anti-goals (would be a failure even if it works)

- A launch that starts a second Run on a ticket because the link store was unreachable. Mongo down must refuse, never "assume empty".
- A Jira reply posted twice because `uncertain` was lost or unreadable.
- Any write to Mongo from a skill, `jira.mjs`, `tick.mjs`, `review.mjs` or `orchestrate.mjs`.
- Mongo reachable from beyond this machine (it is unauthenticated; see Security).
- A request that hangs because Mongoose buffers commands while disconnected.

## Scope

**Moves to Mongo:**

| Store today | Owner today |
| --- | --- |
| `settings/jira-links.json` — links, `suppressed`, `neverLink` | `server/src/jira/links.store.ts`, `JiraLiveService` |
| `settings/jira-mentions.json` — dismissals, drafts | `server/src/jira/mentions.store.ts` |
| `JiraPollerService.answeredAt`, `.uncertain` (memory) | `server/src/jira/poller.service.ts` |
| `settings/jira.json` — boards, repos, repoDefaults, skills (+ order) | `server/src/jira/config.util.ts` (7 writers, `readJiraConfig`) |
| `settings/dashboards.json` | `server/src/agents/dashboards/dashboards-file.util.ts` |
| `settings/timezone.json` | `server/src/settings/timezone-config.util.ts` |
| `settings/tracker-sync.json` | `server/src/tracker/sync-config.util.ts` |
| `settings/gitlab-sync.json` | `server/src/gitlab/sync-config.util.ts` |
| `settings/watchdog.json` | `server/src/orchestrator/watchdog-config.util.ts` |

**Stays a file** (a process other than the server reads or writes it, and those processes run without the server):

- `settings/review.json` — read by `skills/backlog-review/tools/review.mjs`.
- `settings/tick.json` — read by `skills/backlog-tick/tools/tick.mjs` and `tick-breaker.mjs`.
- `settings/orchestrator-control/` — read by `orchestrate.mjs`.
- `settings/headless.json` — read by `orchestrate.mjs`'s `headless-settings` verb through the same `BM_HEADLESS_FILE`, pinned by the headless-twin guards.
  (The 2026-12-09 inventory listed it as server-only; the builder check found the reader.)

**Stays in memory, deliberately:** `DispatchRecordsService.records`. Its header says why: the record is only true while this process has been up, and after
a restart the abort route must fall back to its stricter no-record check. Persisting it would reverse that decision. (The inventory listed it as tier 1; it
is dropped from scope.)
- `registry.json`, `orchestrator/`, `tick/`, `pr-resolve/`, `reviews/`, `retro/` — skill-written (tier 3, out of scope).

**Stays in memory, by design:** `starting-runs`, `remote-starting` (invariant: a board-started run is visible from memory that is never written to disk),
`JiraLiveService.starting` / `startingReply` reservations, `branchHolds`, `replying`, every in-flight / `chains` promise map, `forced`, `forceNow`, `owed`,
`stateSeen`, the dashboard `rows` and usage answers, `watchdog-state` entries, and the GitHub / Jira / GitLab caches.

## Approaches considered

- **A. Async repositories, read Mongo on every use — chosen.** Each store becomes a Nest provider backed by Mongoose models; callers `await` it. About 20
  call sites turn async (mostly pollers and controllers: `readJiraConfig` has 7 caller files, the watchdog config 4, the GitLab interval 3, the rest 2 each).
  Keeps "read fresh" true, gives real indexes, single-document writes. Cost: the biggest diff.
- **B. Load into memory at boot, write through to Mongo.** Call sites stay sync, but it adds exactly the cache the current rules avoid, an edit made in
  `mongosh` is invisible until restart, and history queries need a second read path. Rejected.
- **C. One whole-JSON document per file** (`{ _id: 'jira', value: {...} }`). Least code, but keeps the whole-store rewrite and gives history nothing.
  Rejected as the approach; kept only as the shape for small single-value settings (below).
- **Cache layer now?** Asked and decided: no. Reads are local indexed lookups (sub-millisecond); the hottest path is the runs route at one poll per 5 s per
  open board. A cache would reintroduce staleness and invalidation. The repository interface is where a caching decorator would go later.

## Design

### Runtime and connection

- **Mongo in compose:** a `mongo` service (official `mongo` image, a pinned major), a named volume for `/data/db`, started as a **single-node replica set**
  (`--replSet rs0`, initiated idempotently by the service's healthcheck or an init step). The replica set is what makes multi-document transactions
  available; see "Atomicity". `docker-compose.run.yml` gets the same service. The `server` service `depends_on` it (`service_healthy`).
- **Published only on loopback:** `127.0.0.1:${BM_MONGO_PORT:-27018}:27017`, so `pnpm run dev` on the host can reach it. Never `0.0.0.0`. 27018 on the
  host because 27017 may already be taken by another local Mongo.
- **`BM_MONGO_URL`** is the one connection variable. Inside compose it is set by topology (like `BM_AGENTS_URL`), pointing at `mongo:27017`; on the host it
  defaults to `mongodb://127.0.0.1:27018/backlog-manager?replicaSet=rs0&directConnection=true`. Read through `ConfigModule`, added to `.env.example`, and
  pinned by `test/guards/compose-env.test.ts`.
- **Nest wiring:** `@nestjs/mongoose` + `mongoose`, one `DatabaseModule` imported by `AppModule`, each feature module registering its own models
  (`MongooseModule.forFeature`) next to its repository.
- **No hanging:** `bufferCommands: false` and a short `serverSelectionTimeoutMS` (order of 2 s), so a call made while disconnected fails fast. The connection
  is not required at boot: the app starts, Mongoose keeps reconnecting in the background.

### Mongo unavailable

One error type, `DatabaseUnavailableError`, raised by every repository when the driver cannot reach the server, and also while that store's first-boot
import has not finished (see "First-boot import"). Routes map it to **503 `database unavailable`** and write nothing.

**The principle, for every read site:** a read that GATES a write, a spawn or an outbound call fails closed (503, nothing done); a read that only
DECORATES a display degrades to the value it already falls back to for a missing file, and the page still renders. The builder classifies every call site
by this rule; the plan lists each with its answer. The known ones:

- Gates (503): `dispatch-jira`, `jira-link` / `jira-unlink`, the mention reply, every Jira config write, the tracker sync check on every tracker write path
  (`syncOffBlock` — a repo whose sync cannot be read is treated as off, i.e. refused, never as on), every dispatch that reads `dashboards.json`, the
  watchdog's spawn decisions.
- Decorates (degrade): the runs route's sync display, the items list's sync / interval fields, the sessions and mentions pages' reads (empty plus the
  `configUnreadable`-style note below), the Settings pages (they show the error and disable Save).

Per consumer:

- **Run / review dispatch (`dispatch-jira`, `jira-link`):** refused with the 503 before any Jira write. Never treated as "no live link".
- **Mention reply:** refused with the 503 before the POST. `uncertain` must be readable before a post is attempted. **The mark is written BEFORE the
  POST, not after it fails** (a change from today): `uncertainSince` is upserted first — a failed upsert refuses with no POST — and cleared only on a
  definite answer (2xx, which also writes `answeredAt`, or a definite 4xx). A process that dies mid-POST, or a Mongo that drops after it, leaves the mark,
  so the next attempt goes through today's adopt-or-post check instead of posting blind.
- **Pollers** (Jira, GitLab, tracker, watchdog, reconciler) that read config at the start of a sweep: the sweep is skipped, logged once per outage, and the
  next one is scheduled from the last interval they used (or the default). This is the failure branch each already has for an unreadable file.
- **Reads that render** (`GET /api/jira`, Settings pages): `GET /api/jira` keeps its `configUnreadable` field and sets it to `database unavailable`, so the
  client and `jira.mjs` need no change. Other read routes answer 503.
- **`GET /api/health`** gains `db: 'connected' | 'unavailable'` (my call; the dashboard health check reads `ok` only, so this is additive).

### Collections

Field shapes mirror today's TypeScript types in `shared/types.ts` and the store files; the builder ports them to Mongoose schemas. Dates become `Date`
where they are compared or expired by Mongo (TTL), and stay ISO strings in the API payloads. `_id` is Mongo's own unless stated.

**Tier 1**

| Collection | One document per | Indexes | Notes |
| --- | --- | --- | --- |
| `jiraLinks` | `JiraLink` — (key, sessionId) | unique `{ key, sessionId }`; `{ sessionId }`; `{ key, startedAt: -1 }`; partial `{ key }` where `endedAt` is null (live); TTL on `endedAt` at 90 days | TTL deletes only ended links (a live link has no `endedAt`). The 20-per-key cap stays in code, applied when a link ends. Live cap (100) and 8 h TTL stay in code as today. |
| `jiraLinkPairs` | a `suppressed` or `neverLink` pair | unique `{ kind, key, sessionId }`; `{ kind, at }` | Cap 1,000 per kind, oldest out, in code. |
| `jiraMentionDismissals` | a dismissal (today's `JiraDismissal`) | as its lookups need | Today's prune rules (`PRUNE_GRACE_MS`) port as they are. |
| `jiraMentionDrafts` | a draft, keyed by issue key | unique `{ key }` | |
| `jiraMentionMarks` | an issue key | unique `{ key }` | `answeredAt` (the reply comment's `created`) and `uncertainSince` (the post attempt's start). Pruned by the same rule that prunes them in memory today. |

**Tier 2**

| Collection | One document per | Notes |
| --- | --- | --- |
| `jiraBoards` | board, `_id` = its `b_` id | |
| `jiraRepos` | Jira project key → `paths[]` | unique on the key |
| `jiraRepoDefaults` | absolute normalised path → `{ base?, namePattern? }` | unique on the path; deleting both values deletes the document, as today |
| `jiraSkills` | skill, `_id` = its `s_` id, plus an `order` number | the list is read sorted by `order` |
| `settings` | one area, `_id` ∈ `timezone`, `dashboards`, `watchdog`, `tracker-sync`, `gitlab-sync`, `jira-extra` | the whole small value as one document, stored RAW (approach C's shape, used only here); `tracker-sync` holds its per-repo map; `jira-extra` holds `jira.json`'s top-level keys this code does not know |

### Validation and the per-entry fallback

Each store keeps its existing validator (`readBoard`, `readSkill`, `patternProblem`, `defaultBaseProblem`, the interval tokens, …) as the one source of
validity. **Writes** validate before they reach Mongo and refuse as today (400). **Reads** keep the per-entry fallback: a document that fails its validator
(say, edited by hand in `mongosh`) is skipped with one `console.warn` naming collection and id, and the rest load. Mongoose schemas give types and required
fields; they do not replace those validators.

Errors that existed only because of files go away: `JiraConfigUnreadableError` (the 409 "cannot be read … nothing was written"), the `.bad-<ISO>` rename,
`unreadable` read results. Errors with a meaning beyond files stay with their status: `JiraUnknownIdError` (404), `JiraSkillOrderStaleError` (409), every 400.

### Atomicity

Most writes touch one document and need nothing more. Three touch several and run in a transaction (the reason for the replica set):

- `writeSkillOrder` — the stale check (the ids sent must be exactly the stored ids) and every `order` update, in one transaction; a mismatch aborts with
  today's 409.
- Adding a link when the live cap is full — end the oldest live link and insert the new one together.
- Retention on link end — mark ended, then trim that key beyond 20, together.

### The Run and review gates under async reads

Today `reserve` and the review's branch check (`branchBusy`, `branchHolds` in `jira-dispatch.service.ts`) are race-free only because no `await` sits
between reading the live links, deciding, and inserting the reservation or the branch hold. Reading links from Mongo puts an `await` in front. The rule:

1. **Read first, decide synchronously.** Await the live links for the key (and, for a review, every live link on the repo) BEFORE the gate. Then, in one
   synchronous block with no `await`, run the gate against those links PLUS the in-memory `starting` reservations and `branchHolds`, and insert the
   reservation and the hold. A second request that read the same links before the first inserted still meets the first's in-memory reservation or hold in
   its own synchronous block, and is refused. The in-memory reservation and hold maps stay exactly as today; they are the race guard, not a cache.
2. **Persist the reservation before the first Jira write.** After the synchronous gate, upsert the link as a `starting` document (it carries no session id
   yet; the builder picks the placeholder, such as a reservation id, under the same unique index). A failed upsert releases the in-memory reservation and
   answers 503 — before assign, transition or spawn. On spawn the document is confirmed with the session id; on any failure it is deleted with the
   reservation. So a running session is never left without a link because a write after the spawn failed.
3. The unique `{ key, sessionId }` index is the last backstop.

### First-boot import

A `MigrationService` runs at boot, once per store, after the connection is up (and again on each reconnect until all are done):

**Until a store's import is recorded, that store refuses** — every read and write through its repository raises `DatabaseUnavailableError`. So nothing
reads an empty link store at boot, and no write lands before the import could overwrite it.

1. If the `migrations` collection already has a document for this store, skip.
2. If the file is missing, record the store as migrated (`status: 'none'`, nothing to import).
3. If the file does not parse, or its `version` is not one this code reads, import nothing, warn once, leave the file untouched, and **record the store as
   migrated with `status: 'bad'`** — so it is never retried, and a file fixed later can never import over newer Mongo data. The store starts empty, matching
   today's "a bad file loads empty"; the file stays for a human to inspect (a manual re-import is out of scope).
4. Otherwise import with upserts on each document's unique key (so a re-run after a crash is idempotent), then write the `migrations` document
   (`{ _id: <store>, status: 'imported', at, from: <path>, imported: <count> }`), then rename the file `<name>.migrated-<ISO>`.

**The import keeps every entry raw, valid or not.** The "keep malformed entries and unknown keys" rule (#349, #420, #588 for `dashboards.json`, the same
rule in `jira.json`'s writers) holds in Mongo by construction: each entry is its own document, a write touches only the document it targets, so a malformed
one is never rewritten or dropped by another entry's save. Entries are imported as they are, with the schema `strict: false` where an entry may carry keys
this code does not know; the read-side validator skips the invalid ones as it does today. `jira.json`'s unknown top-level keys go to the `settings`
document `jira-extra`; `dashboards.json` is a single raw document already, so its repair stays a view and is never written back.

The import never deletes a file. Memory-only state (`answeredAt`, `uncertain`) has nothing to import. `review.json`, `tick.json`, `headless.json` and
`orchestrator-control/` are not touched. Rollback to a pre-Mongo build is manual (rename the `.migrated-` files back) and loses anything written after the
import; the spec accepts this.

### The repository layer

One injectable repository per store (or per collection group), owning its models, its validators and its error mapping. Every existing exported
read/write function in scope is replaced by an async method with the same meaning; callers change from a sync call to `await`. No module reaches another
module's models directly — it goes through that module's exported repository (the Jira config repository is exported by `JiraModule` for the GitLab poller
and the agents module, matching today's imports of `readJiraConfig`).

The `BM_*_FILE` overrides for the moved stores go away; `BM_MONGO_URL` (and a per-suite database name in tests) replaces them as the test seam.

### Security

- Mongo runs without authentication, so it must only be reachable from this machine: loopback publish only, inside the compose network otherwise.
  `pnpm run tailnet` publishes the web port only and must stay that way. Add the rule to `.claude/rules/security.md` and a guard test that the compose
  `mongo` port is bound to `127.0.0.1`.
- No secrets go into Mongo. The Jira / GitLab / GitHub tokens stay in `.env`, read per call, as today.

### Testing

- Repository suites run against a real Mongo: `mongodb-memory-server`'s replica-set mode (`MongoMemoryReplSet`), one per jest worker, a fresh database
  name per suite. CI caches the downloaded `mongod` binary.
- Suites that today write a `BM_*_FILE` fixture switch to seeding through the repository (or a small seeding helper) — about 50 test files across
  `jira`, `tracker`, `dashboards`, `watchdog`, `timezone`.
- New cases the design requires, at least: import is idempotent across a simulated crash between upsert and rename; a bad file imports nothing, is left
  untouched and is never retried; a store refuses until its import is recorded; malformed entries and unknown keys survive import and a neighbouring write;
  two concurrent Runs on one key and two concurrent reviews on one branch are decided exactly once with links read from Mongo; a failed reservation upsert
  makes no Jira write; the `uncertain` mark is in Mongo before the reply POST is sent; a document that fails its validator is skipped on read; every route listed under "Mongo unavailable" answers as stated with the connection
  down, and no Jira write happens; `uncertain` and `answeredAt` survive a module restart; TTL and caps hold (the TTL monitor's own timing is not tested, the
  index's existence and options are); skill reorder with a stale list aborts and changes nothing; the compose / security guards.
- Node suites beside the skills are unaffected.

### Docs to update

`CLAUDE.md` (the "No database" lines, the commands table's "no db"), `docs/overview.md`, `docs/subsystems/api.md` (a database section), `docs/subsystems/jira.md`
(the link store, mentions, `jira.json`'s reader and writers), `docs/subsystems/gitlab.md` (the sync setting), `docs/subsystems/invariants.md` (the entries
for `jira.json`'s one writer, the link store, the mentions store, the GitLab / tracker sync files; reasoning moves from "a file" to "a collection"), and the
rule files whose mechanism text names the files: `.claude/rules/jira.md`, `gitlab.md`, `tracker.md`, `dispatch-watchdog.md`, `scripts.md`, `security.md`,
`board.md` where it cites them.

## Decided in the conversation

- One Mongo per machine, in compose (user).
- Tiers 1–2 only; review.json, tick.json, orchestrator-control and all skill-written stores stay files (user agreed to the tiers; the review/tick carve-out
  was proposed and not objected to).
- Approach A, async repositories reading Mongo every time; no cache now (user).
- Why: robustness, query/history, and a real database for a backend of this size (user).

## My calls (check these)

- Single-node replica set, for transactions.
- Host port 27018, loopback only.
- Server boots without Mongo; affected routes 503; pollers skip a sweep.
- `GET /api/jira` reuses `configUnreadable` for "database unavailable" instead of a new field.
- `GET /api/health` gains a `db` field.
- Import renames files `.migrated-<ISO>` and never deletes; a bad file is left as it is and the store starts empty.
- `mongodb-memory-server` replica set for tests.
- Small settings as one document each in a `settings` collection.
- From the builder check: `headless.json` stays a file (orchestrate.mjs reads it); dispatch records stay in memory (their header's deliberate reason);
  gate-vs-decorate rule for Mongo-down reads; a store refuses until its import is recorded, and a bad file is recorded `bad` and never retried; the Run and
  review gates read first and decide synchronously, and the reservation is persisted before the first Jira write; `uncertain` is written before the POST;
  the import keeps entries raw.

## Left to the builder

Exact Mongoose schema definitions and field names beyond those named above; the Mongo image's pinned major; how the replica set is initiated in compose;
whether a repository spans one collection or a group; the seeding helper's shape; the order call sites are converted in.
