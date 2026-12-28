---
paths: ["server/src/tick/**", "skills/backlog-tick/tools/tick.mjs", "skills/backlog-tick/tools/tick-breaker.mjs"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **`~/.backlog-manager/settings/tick.json` has exactly one writer, the server, and a file that cannot be read is never replaced.** The file is `$BM_TICK_FILE`,
  else `~/.backlog-manager/settings/tick.json`, shaped
  `{ haltAfter, maxPlans, maxPrs, lowRiskAutoMerge, maxUsage, maxPoints, resetAt: { <abs main-checkout path>: <ISO> } }`, and `writeTickFile` in
  `server/src/tick/tick-breaker.util.ts` is the only thing that writes it, through `writeJsonAtomic`, merged over the current file with `resetAt` merged key by
  key, so a Reset of one project never forgets another's, and every value the write was not sent (the three numbers, the boolean, `maxUsage` and `maxPoints`)
  carried over
  from the file. `tick.mjs` (`readTickSettings`) reads it for `decide` and `status` (and `lowRiskAutoMerge`, which `decide` turns into `--low-risk-auto-merge`
  on an execute's args, before the marker, when the lock TTL is at least 180 minutes, and into a `lowRiskAutoMerge` field on that verdict alone: `true`,
  `false`, or `"off: lock TTL <n> min < 180"`); the server reads it only to answer GET and to merge its own write. Reading has three outcomes — `ok`, `missing`
  (ENOENT: `haltAfter` 3, `maxPlans` 3, `maxPrs` 2, `lowRiskAutoMerge` false, `maxUsage` and `maxPoints` null, no resets) and `unreadable` — and UNREADABLE is
  an I/O error that
  is not ENOENT, text that is not JSON, or JSON that is not a plain object (stricter than the Jira settings' import, which accepts a parsed non-object: a hand-edit in flight
  is not "3, no resets"). An unreadable file is never replaced — both POSTs throw `TickFileUnreadable` BEFORE any write and answer `409`, leaving the file
  byte-identical; `GET /api/ticks` answers `config.source: "unreadable"` with `haltAfter` 3 and the caps 3 and 2, `lowRiskAutoMerge` false, `maxUsage` and
  `maxPoints` null (off) for display only; and `tick.mjs decide` answers `idle`, so no project ticks until a person fixes it. `haltAfter` is an integer 1–10
  (`TICK_HALT_LIMITS`), and so are `maxPlans` and `maxPrs` (`TICK_CAP_LIMITS`, the tool's `CAP_MIN`/`CAP_MAX` hand copy, pinned by twin `CAP_CLAMP` tables): a
  non-integer in the FILE reads as that key's default, in a POST body it is a `400` naming the key; a number outside the range clamps; `lowRiskAutoMerge` is a
  boolean read as `true` only for a literal `true` (`"true"`, `1`, absent are `false`), a POST body that carries a non-boolean is
  `400 lowRiskAutoMerge must be a boolean`, and a write of `false` replaces a `true` on file; `POST /api/ticks/config` takes any non-empty subset of the six
  keys — three integers, the boolean, `maxUsage` and `maxPoints` (`400 nothing to set` for none), and an omitted cap flag on `decide` falls back to the file
  before 3 / 2. `maxUsage` (`TICK_USAGE_LIMITS`, the tool's `USAGE_MIN`/`USAGE_MAX` hand copy) and `maxPoints` are the two keys whose absence means OFF. For
  `maxUsage` the file reads an integer clamped into
  1–100 and anything else (a float, a string, `true`, a missing key) as `null`, `writeTickFile` always writes the key (`null` when off) and keeps it when a
  patch omits it, and a POST body is an integer 1–100 or `null` — anything else, an out-of-range integer included, is
  `400 maxUsage must be an integer 1–100 or null`, never clamped. `maxPoints` (`POINTS`, the tool's hand copy in `tick-lib.mjs`) is a score on the scale, read
  by `readPointsCap` in both copies: a whole number between two scores in the file reads as the lower one (below 1 as 1, above 13 as 13), so a hand edit never
  lets a larger item in and never turns the limit off, and anything else reads `null`; in a POST any value off the scale is
  `400 maxPoints must be one of 1, 2, 3, 5, 8, 13 or null`; it is written and kept as `maxUsage` is. `POST /api/ticks/reset` stamps `max(now, the newest
  parseable at in that project's recent)`,
  allowed in every state, touches no lock and writes nothing under the tick home; it is `404` for a project with no tick directory and `400` for anything but an
  absolute string. The server only READS `$BM_TICK_HOME` (per call, cached nowhere), skips a directory name that does not decode, is relative, or does not
  re-encode to itself, and `tick/` is not an outbound-calling module. Both POSTs sit behind `SameOriginPostGuard`. Why:
  [invariants.md](docs/subsystems/invariants.md#tickjson-has-exactly-one-writer-the-server-and-a-file-that-cannot-be-read-is-never-replaced)
- **A tick's execute pick passes over an issue carrying `planReview`, `inReview`, `unvetted`, `hold` or `commentsUnread`.** `trackerExecuteCandidate`
  (`tick.mjs`) reads the five API marks before any points count, so none is reported as held back by the limit. The groom pick reads only
  `commentsUnread`, since a row that carries it may be missing its `holder`. A tick never clears a hold.
