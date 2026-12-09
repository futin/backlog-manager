# Server state in MongoDB (tiers 1–2) — design

Date: 2026-12-09. Status: draft, awaiting approval.

## Intent

The server keeps all of its own state in JSON files under `~/.backlog-manager/settings/` and in process memory. The user is a backend developer and wants this
backend to stand on a real database, for two reasons they named:

1. **Robustness.** Every store today rewrites a whole file on each change (`writeJsonAtomic`) — the settings stores as a read-merge-write per request, the
   link and mentions stores as a dump of the memory that is their truth (loaded once at boot) — with hand-built recovery: `.bad-<ISO>` renames, 409s for "the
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
- **Each store keeps its current read semantics; only the medium changes.** The tier-2 settings stores are read fresh from their file on every use today,
  so they read Mongo on every use, with no cache (the "read fresh, cached nowhere" rule keeps holding). The tier-1 stores (Jira links, mentions, and the
  `answeredAt` / `uncertain` marks) are loaded once and held in memory as the truth today (`server/src/jira/live.service.ts` header, `mentions.store.ts`'s
  "load once"), so they stay that way: loaded from Mongo at boot, every change written through to Mongo per document. Their gates (the Run reservation,
  the review branch check, the reply's single-flight) keep their synchronous reads unchanged. History queries read Mongo, which the write-through keeps
  in step.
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
- `registry.json`, `orchestrator/`, `tick/`, `pr-resolve/`, `reviews/`, `retro/` — skill-written (tier 3, out of scope).

**Stays in memory, deliberately:** `DispatchRecordsService.records`. Its header says why: the record is only true while this process has been up, and after
a restart the abort route must fall back to its stricter no-record check. Persisting it would reverse that decision. (The inventory listed it as tier 1; it
is dropped from scope.)

**Stays in memory, by design:** `starting-runs`, `remote-starting` (invariant: a board-started run is visible from memory that is never written to disk),
`JiraLiveService.starting` / `startingReply` reservations, `branchHolds`, `replying`, every in-flight / `chains` promise map, `forced`, `forceNow`, `owed`,
`stateSeen`, the dashboard `rows` and usage answers, `watchdog-state` entries, and the GitHub / Jira / GitLab caches.

## Approaches considered

- **A. Async repositories, read Mongo on every use — chosen for the tier-2 settings stores.** (Review round 1 found the tier-1 link and mentions stores
  are memory-truth today, not read-fresh; they keep that and write through to Mongo — see Goals. Decided under autopilot, parked for the user.) Each store becomes a Nest provider backed by Mongoose models; callers `await` it. About 20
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
  available; see "Atomicity". `docker-compose.run.yml` is layered over `docker-compose.yml`, so run mode inherits the service with no change there. The
  `server` service `depends_on` it with `condition: service_started` — never `service_healthy`, which would make the stack wait on Mongo and contradict the
  goal that the server boots while Mongo is down; the connection retries in the background instead (below).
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

- Gates (503 `database unavailable`): every Jira config write, the tracker sync check on every tracker write path and in `plan()` (`syncOffBlock` answers
  the 503 itself, never the 409 `sync is off …` sentence, because the repo is not known to be off; in `plan()` the item goes to `blocked` with the reason
  `database unavailable`), every dispatch that reads `dashboards.json`, every Settings write. Stop, release and
  the abort's dashboard stop are recovery paths and do NOT gate: they read `dashboards.json` as today's `unreadable` (`.claude/rules/dispatch-watchdog.md`
  — every remote ignored, home alone), so a Stop still works through an outage and a remote dispatch answers today's `… which is no longer configured` 409.
- Decorates (degrade): the runs route's sync display, the items list's sync / interval fields. Everything else that only reads answers 503 — see "Reads
  that render" below. Tier-1 stores are in memory once loaded, so the link, sessions and mentions reads keep working through an outage; only their
  write-through can fail (below).

Per consumer:

- **The link store (Run, review, link, unlink, reconciler):** works from memory as today. A failed write-through is today's failed save: logged once per
  distinct message, the link kept in memory, and the payload's existing `saveError` (`shared/types.ts`, `{ message, at }`) set to the Mongo error — "a
  launch must never fail on a save" keeps holding. The next successful write of a document clears `saveError`; the builder makes the write-through
  re-send every document changed while it was failing (a dirty set), so memory and Mongo converge after the outage. Before the store's boot load has
  finished it refuses (see "First-boot import"), so a Run is never decided against an empty store. "Not loaded yet" (a boot while Mongo is down), per
  consumer: Run, review, link and unlink answer 503 `database unavailable`; the reconciler's tick and the poller's mentions check skip that tick (no throw,
  no timer change); `GET /api/jira/sessions` answers 503 `database unavailable` — a new answer for that route, whose rule today says it never 503s because it
  needs neither Jira nor the dashboard (`.claude/rules/jira.md` gains the exception), since an empty list would claim no sessions exist; `GET /api/jira`
  answers with `live` empty and `configUnreadable: 'database unavailable'`. The mentions list and drafts answer 503 the same way.
- **Mention reply:** works from memory as today, in today's order, with one change: the `uncertain` mark is persisted BEFORE the POST. Order: the
  synchronous open-mention check and `replying` set (single-flight, unchanged) → the adopt-or-post check against the existing mark in memory (unchanged:
  it needs the previous attempt's start) → set the new `uncertainSince` in memory and AWAIT its write to Mongo; a failed write clears it, frees
  `replying` and answers 503 with no POST → the POST → on a definite answer (2xx, which also sets and persists `answeredAt`, or a definite 4xx) clear the
  mark and persist the clear; on an unconfirmed answer keep it. A process that dies mid-POST leaves the mark in Mongo, so the next attempt after restart
  adopts or posts instead of posting blind. A failed Mongo write AFTER the POST answered (the `answeredAt` set or the mark's clear) does not change the
  route's answer — the comment is posted, and failing the route would invite a retry that posts twice: memory is updated, the document goes into the
  dirty set and is re-sent, and the error is logged once. If the process dies before the re-send, Mongo still holds the mark, so the next attempt adopts
  the posted comment. Dismissal and draft writes keep today's rule (`mentions.store.ts`: a write that throws changes nothing in memory and the route
  answers 5xx): the write to Mongo is awaited, and on failure memory is left as it was and the route answers 503 `database unavailable`.
- **Pollers**, each keeping the branch it has today for an unreadable file, with Mongo-down read as "unreadable":
  - Jira poller: a failed config read is today's `unreadable` (`poller.service.ts`, `tick()`): no boards, the caches pruned of nothing, and the sweep
    still runs — so the board-less mentions check keeps going — with the chain rescheduled on `JIRA_POLL_MS` as today.
  - GitLab poller: a failed interval read uses `DEFAULT_GITLAB_INTERVAL` (`1m`), as an unreadable `gitlab-sync.json` does today; a failed repos read
    skips the sweep.
  - Tracker poller: today an unreadable `tracker-sync.json` reads every repo `15s` and keeps sweeping (`sync-config.util.ts`); Mongo-down does the same for
    the polling cadence — the sweep is a read of GitHub, not a write — while every write path refuses as above.
  - Watchdog: today an unreadable `watchdog.json` reads `DEFAULT_WATCHDOG_CONFIG`; Mongo-down instead makes the sweep spawn nothing (it is a spawn gate)
    and log once per outage. It resumes on the next sweep after Mongo answers.
  - Jira session reconciler: works from memory (the link store), unaffected.
- **Reads that render:** `GET /api/jira` keeps its `configUnreadable` field and sets it to `database unavailable` while the config read fails. Its
  renderings say "jira.json" today, and every one changes to `Jira settings cannot be read — <reason>` (or `Jira settings cannot be read` where no reason
  is shown): `client/src/components/jira/JiraBoardView.tsx` (the board, and its header comment), `JiraSetupView.tsx`, `JiraSessionsView.tsx` (both
  strings), `skills/jira/tools/jira.mjs` (`status`'s `jira.json:` line becomes `Jira settings:`), and `skills/jira/SKILL.md`, which documents that line.
  The two `skills/` files are a skill change: commit, push and `pnpm run plugin:sync` before it takes effect (the push is the user's). Every other read route whose answer needs a tier-2 read answers 503 `database unavailable`,
  and the client shows it through the error state that page already has for a failed load. Copy that names a retired file changes:
  `WatchdogGroup.tsx` → `These values live on the API host, in its database — not this browser's storage.` (the rest of that sentence unchanged);
  `TimeZoneGroup.tsx` → `Stored in the API host's database — …` (the rest unchanged); `JiraSetupView.tsx`'s sub-line → `the boards this machine follows,
  and where each Jira project's code lives · stored on the API host · launch defaults in this browser`. Other comments that name the files (not rendered)
  are updated as the builder meets them.
- **`GET /api/health`** gains `db: 'connected' | 'unavailable'` (my call; the dashboard health check reads `ok` only, so this is additive).

### Collections

Field shapes mirror today's TypeScript types in `shared/types.ts` and the store files; the builder ports them to Mongoose schemas. Timestamps stay the ISO
strings they are today (no TTL index needs a `Date`), so an imported value is stored exactly as the file held it. `_id` is Mongo's own unless stated.

**Tier 1**

| Collection | One document per | Indexes | Notes |
| --- | --- | --- | --- |
| `jiraLinks` | `JiraLink` — (key, sessionId) | unique `{ key, sessionId }`; `{ sessionId }`; `{ key, startedAt: -1 }` | No TTL index. Retention stays today's rule, in code (`retain()` in `live.service.ts`): per key every live link and the 20 newest ended are kept, and a key is dropped whole only when nothing is live and its newest ended link is older than 90 days. Whatever `retain()` drops from memory is deleted from Mongo in the same write-through. Live cap (100) and 8 h expiry stay in code as today. Only confirmed links are written; a `starting` reservation stays memory-only, as today. |
| `jiraLinkPairs` | a `suppressed` or `neverLink` pair, plus a `seq` number | unique `{ kind, key, sessionId }`; `{ kind, seq }` | A pair has no timestamp: today its age is its array position (`links.store.ts`, `readPairs`). `seq` carries that order — the array index at import, max + 1 for each new pair — and the load sorts by it, so "oldest out" at the 1,000-per-kind cap evicts what it evicts today. |
| `jiraMentionDismissals` | a dismissal (today's `JiraDismissal`) | as its lookups need | Today's prune rules (`PRUNE_GRACE_MS`) port as they are. |
| `jiraMentionDrafts` | a draft, keyed by issue key | unique `{ key }` | |
| `jiraMentionMarks` | an issue key | unique `{ key }` | `answeredAt` (the reply comment's `created`) and `uncertainSince` (the post attempt's start). Pruned by the same rule that prunes them in memory today. |

**Tier 2**

| Collection | One document per | Notes |
| --- | --- | --- |
| `jiraBoards` | board, `_id` = its `b_` id, plus an `order` number | read sorted by `order`, which is the file's order at import; a new board gets the max + 1 — so boards are served in today's order |
| `jiraRepos` | Jira project key → `paths[]`, plus an `order` number | unique on the key; read sorted by `order`, set the same way |
| `jiraRepoDefaults` | absolute normalised path → `{ base?, namePattern? }` | unique on the path; deleting both values deletes the document, as today |
| `jiraSkills` | skill, `_id` = its `s_` id, plus an `order` number | the list is read sorted by `order` |
| `trackerSync` | a repo (`owner/name`), with its interval | unique on the repo. Its own collection, not a map inside one document: a repo name holds a `.`, which a `$set` by path cannot address, and one document per repo makes each write single-document |
| `settings` | one area, `_id` ∈ `timezone`, `dashboards`, `watchdog`, `gitlab-sync`, `jira-extra`, plus a `rev` number | the whole small value as one document, stored RAW (approach C's shape, used only here); `jira-extra` holds `jira.json`'s top-level keys this code does not know. **Every write is a compare-and-set on `rev`**: read the document, apply the write to the raw value as today's writer does, then `findOneAndUpdate({ _id, rev }, { value, rev: rev + 1 })` (upsert when the document did not exist); no match means another write landed in between — re-read and re-apply once, then answer 409 `settings changed while saving — try again; nothing was written`. This keeps `dashboards.json`'s four field-family writers from losing each other's updates |

### Validation and the per-entry fallback

Each store keeps its existing validator (`readBoard`, `readSkill`, `patternProblem`, `defaultBaseProblem`, the interval tokens, …) as the one source of
validity. **Writes** validate before they reach Mongo and refuse as today (400). **Reads** keep the per-entry fallback: a document that fails its validator
(say, edited by hand in `mongosh`) is skipped with one `console.warn` naming collection and id, and the rest load. Mongoose schemas give types and required
fields; they do not replace those validators.

Errors that existed only because of files go away: `JiraConfigUnreadableError` (the 409 "cannot be read … nothing was written"), the `.bad-<ISO>` rename,
`unreadable` read results. Errors with a meaning beyond files stay with their status: `JiraUnknownIdError` (404), `JiraSkillOrderStaleError` (409), every 400.

### Atomicity

Tier-2 writes touch one document (the `settings` compare-and-set above included), except `writeSkillOrder`, which runs in a transaction (the reason for
the replica set): the stale check and every `order` update together; a mismatch aborts with today's 409. The stale check compares against the ids
`readSkill` ACCEPTS, as `writeSkillOrder` does today (`config.util.ts`) — never every stored document, since an invalid skill kept as a document would
otherwise make every reorder 409. Documents the validator rejects keep their relative order and sort after the ordered ones.

Tier-1 write-through needs no transaction: memory is the truth and decides; each change is sent as per-document upserts and deletes (a link's end, the
oldest live link ended by the cap, the links `retain()` dropped, a pair evicted from the 1,000 cap). A partial failure leaves those documents in the
dirty set and they are re-sent; the gates never read Mongo, so the Run reservation (`reserve` / `starting`) and the review branch check (`branchBusy`,
`branchHolds`) stay exactly as they are today — synchronous, in memory, race-free.

### First-boot import

A `MigrationService` runs at boot, once per store, after the connection is up (and again on each reconnect until all are done):

**Until a store's import is recorded, that store refuses** — every read and write through its repository raises `DatabaseUnavailableError`. So nothing
reads an empty link store at boot, and no write lands before the import could overwrite it.

1. If the `migrations` collection already has a document for this store, skip.
2. If the file is missing:
   - and a `<name>.migrated-*` file sits beside it (the Mongo volume was lost after an earlier import), import the newest such file by steps 3–4 and warn
     once, naming it — never start silently empty while a migrated copy exists;
   - otherwise record the store as migrated (`status: 'none'`, nothing to import).
3. If the file does not parse, or its `version` is not one this code reads, import nothing, warn once and leave the file untouched. What follows keeps each
   store's current rule for a bad file:
   - `jira-links.json`, `jira-mentions.json` load EMPTY today, and `timezone.json` reads as no zone and is overwritten by the next save
     (`writeTimeZone`): record `status: 'bad'` (never retried, so a file fixed later can never import over newer Mongo data) and the store starts empty.
   - `jira.json`, `dashboards.json`, `tracker-sync.json`, `watchdog.json`, `gitlab-sync.json` are never replaced today, and their writes
     refuse until the file is fixed: record nothing, so the import is retried at every boot, and the store keeps refusing — reads as for Mongo-down
     (above), writes 503 `<file> cannot be imported: <reason> — fix the file and restart; nothing was written`. Fixing the file and restarting imports it.
4. Otherwise import with upserts on each document's unique key (so a re-run after a crash is idempotent), then write the `migrations` document
   (`{ _id: <store>, status: 'imported', at, from: <path>, imported: <count>, unplaced: <count> }`), then rename the file `<name>.migrated-<ISO>`.
5. The tier-1 stores then load their collections into memory; until that load finishes they refuse as above.

**Where the import reads from.** The existing path helpers (`jiraFile`, `jiraLinksFile`, `jiraMentionsFile`, `dashboardsFile`, `trackerSyncFile`,
`gitlabSyncFile`, `watchdogFile`, `timezoneFile`) and their `BM_*_FILE` overrides stay, as the import's source paths only. Today `test/helpers/env.ts`
defaults only four of the eight to a temp directory (tracker sync, GitLab sync, `jira.json`, `jira-links.json`; `jira-mentions.json` only per test, in
`test/helpers/jira-links-env.ts`). It gains temp defaults for the other four (`dashboards.json`, `watchdog.json`, `timezone.json`, `jira-mentions.json`),
because a jest boot would otherwise import — and rename — the developer's real files, and a guard asserts all eight are set before any suite runs.

**The import keeps every entry raw, valid or not.** The "keep malformed entries and unknown keys" rule (#349, #420, #588 for `dashboards.json`, the same
rule in `jira.json`'s writers) holds in Mongo by construction: each entry is its own document, a write touches only the document it targets, so a malformed
one is never rewritten or dropped by another entry's save. Entries are imported as they are, with the schema `strict: false` where an entry may carry keys
this code does not know; the read-side validator skips the invalid ones as it does today. An entry with no usable identity — a board or skill whose id
is missing or not a string, a second entry with an id already imported, a link without key or session id — cannot have its own document; it goes raw
into an `importUnplaced` collection (`{ store, entry, reason, at }`), is counted in the migration record and warned once, and is read by nothing. It is
kept, not dropped; nothing in this spec reads it back. `jira.json`'s unknown top-level keys go to the `settings`
document `jira-extra`; `dashboards.json` is a single raw document already, so its repair stays a view and is never written back.

The import never deletes a file. Memory-only state (`answeredAt`, `uncertain`) has nothing to import. `review.json`, `tick.json`, `headless.json` and
`orchestrator-control/` are not touched. Rollback to a pre-Mongo build is manual (rename the `.migrated-` files back) and loses anything written after the
import; the spec accepts this.

### The repository layer

One injectable repository per store (or per collection group), owning its models, its validators and its error mapping. Every existing exported
tier-2 read/write function is replaced by an async method with the same meaning; callers change from a sync call to `await`. The tier-1 services
(`JiraLiveService`, the mentions store, the poller's marks) keep their synchronous in-memory API; only their `saveLinks` / save calls become the
write-through. No module reaches another
module's models directly — it goes through that module's exported repository (the Jira config repository is exported by `JiraModule` for the GitLab poller
and the agents module, matching today's imports of `readJiraConfig`).

The `BM_*_FILE` overrides stay as the import's source seam (above); `BM_MONGO_URL` (and a per-suite database name in tests) is the store seam.

### Security

- Mongo runs without authentication, so it must only be reachable from this machine: loopback publish only, inside the compose network otherwise.
  `pnpm run tailnet` publishes the web port only and must stay that way. Add the rule to `.claude/rules/security.md` and a guard test that the compose
  `mongo` port is bound to `127.0.0.1`.
- No secrets go into Mongo. The Jira / GitLab / GitHub tokens stay in `.env`, read per call, as today.

### Testing

- Every jest suite runs against a test Mongo, never the real one: jest setup starts `mongodb-memory-server`'s replica-set mode (`MongoMemoryReplSet`) and
  sets `BM_MONGO_URL` to it for EVERY suite before any app boots (one `MongoMemoryReplSet` per jest run, a fresh database name per test file), so no suite can reach
  `127.0.0.1:27018` and record a store `none` there, which would make the real server skip its import. A guard asserts the setup sets `BM_MONGO_URL` and
  that the value never names port 27018. Caching the downloaded `mongod` binary in CI is an open follow-up (`ci.yml` has no step to hook a cache into).
- Suites that today write a `BM_*_FILE` fixture switch to seeding through the repository (or a small seeding helper) — about 50 test files across
  `jira`, `tracker`, `dashboards`, `watchdog`, `timezone`.
- New cases the design requires, at least:
  - import: idempotent across a simulated crash between upsert and rename; a bad links/mentions file imports nothing, is left untouched and is recorded
    `bad` (never retried); a bad `jira.json` / `dashboards.json` / `tracker-sync.json` is retried each boot and its store refuses with the stated 503; a
    missing file with a `.migrated-*` beside it re-imports the newest one; malformed entries and unknown keys survive import and a neighbouring write; an
    entry without a usable identity lands in `importUnplaced`; boards and repos come back in file order; a jest boot never touches the real settings dir (all eight `BM_*_FILE` paths and `BM_MONGO_URL`
    asserted); a bad `timezone.json` is recorded `bad` and the zone starts unset; pairs keep their order through a reload and the cap evicts the oldest.
  - stores: a store refuses until its import (and, for tier 1, its load) has finished; a document that fails its validator is skipped on read; two
    concurrent `settings` writes to different field families both land (compare-and-set retry), and a third conflicting one answers the stated 409; a
    tracker repo name with a `.` round-trips; skill reorder with a stale list aborts and changes nothing.
  - tier 1: a failed write-through keeps the link in memory, sets `saveError`, and the dirty documents are re-sent once Mongo answers; `retain()`'s drops
    are deleted from Mongo and a 91-day-old ended link on a ticket with a live one is kept; the `uncertain` mark is in Mongo before the reply POST is sent,
    a failed mark write sends no POST, a failed `answeredAt` write after a 2xx still answers 2xx and is re-sent, and `uncertain` / `answeredAt` survive a
    module restart; a failed dismissal or draft write leaves memory unchanged and answers 503; before the tier-1 load finishes, each consumer answers as
    listed under "Not loaded yet"; a skill reorder ignores a rejected skill document; Stop and release work with Mongo down.
  - outage: every route under "Mongo unavailable" answers as stated with the connection down, no Jira or GitHub write happens, the watchdog spawns
    nothing, and the tracker write paths answer 503, not the sync-off 409; the compose / security guards.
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
- Server boots without Mongo; gating routes 503; each poller keeps its unreadable-file branch, except the watchdog, which spawns nothing.
- `GET /api/jira` reuses `configUnreadable` for "database unavailable", and its two renderings say `Jira settings cannot be read — …` instead of
  `jira.json: cannot be read — …`.
- `GET /api/health` gains a `db` field.
- Import renames files `.migrated-<ISO>` and never deletes; each store keeps its current bad-file rule (links/mentions empty, the rest refuse until fixed).
- `mongodb-memory-server` replica set for tests.
- Small settings as one document each in a `settings` collection, written by compare-and-set on `rev`; tracker sync as one document per repo.
- From the builder check: `headless.json` stays a file (orchestrate.mjs reads it); dispatch records stay in memory (their header's deliberate reason);
  gate-vs-decorate rule for Mongo-down reads; a store refuses until its import is recorded; `uncertain` is persisted before the POST; the import keeps
  entries raw, and entries without an identity go to `importUnplaced`.
- From review round 1: tier-1 stores keep memory as the truth with per-document write-through (parked for you); retention stays today's code rule, no
  TTL index; boards and repos keep file order through an `order` field.

## Left to the builder

Exact Mongoose schema definitions and field names beyond those named above; the Mongo image's pinned major; how the replica set is initiated in compose;
whether a repository spans one collection or a group; the seeding helper's shape; the order call sites are converted in.
