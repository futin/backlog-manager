---
paths: ["server/src/database/**", "server/src/settings/**"]
---

# Rules scoped to these paths: what to do and the file that enforces it — the reason is at that code, or in docs/subsystems/invariants.md for a linked rule

- **A store read that gates a write, a spawn or an outbound call fails closed, and one that only decorates a display degrades.** An unreachable Mongo, or an
  import not landed or refused, is `DatabaseUnavailableError`; no handler turns it into a status itself, `DatabaseUnavailableFilter` answers the 503, and
  `SettingsConflictError` is a separate 409. A gate lets the error stop its route (503; the launch sheet blocks its item instead) or the part of a
  sweep it gates; only where a caller passes `homeAloneWhileDown` does the machine list read as home alone. A decoration (a display or a pace) catches it and
  answers what a missing file gave (`15s`, `null`, `unavailable`). A read that starts to gate moves to the throwing call. Why:
  [invariants.md](docs/subsystems/invariants.md#a-store-read-that-gates-a-write-a-spawn-or-an-outbound-call-fails-closed-and-one-that-only-decorates-a-display-degrades)
- **An operation on a silent Mongo ends in five seconds, and only `MigrationService`'s long work gets more.** `MONGO_CONNECT_OPTIONS` bounds each wait (socket,
  pool, connect); the driver's `timeoutMS` does nothing. Index builds and tier-1 resends pass `MIGRATION_TIMEOUT_MS` through `withOperationLimit`; Mongoose
  drops it from `createIndexes`' own options, so it rides on each index (`withIndexLimit`). A transaction goes through `boundedTransaction`, never
  `connection.transaction`, which the driver repeats for 120 seconds, and writes one document per call.
