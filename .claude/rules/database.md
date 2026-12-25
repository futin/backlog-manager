---
paths: ["server/src/database/**", "server/src/settings/**"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **A store read that gates a write, a spawn or an outbound call fails closed, and one that only decorates a display degrades.** Mongo cannot be reached, or a store's import has not landed or was refused, and the one error is `DatabaseUnavailableError`
  (`server/src/database/database-unavailable.error.ts`), which a handler or service never turns into a status itself: it propagates to the global
  `DatabaseUnavailableFilter` (`APP_FILTER` in `database.module.ts`), the one 503 `{ error: 'database unavailable' }` — or, for a refused import, the refusal
  copy `MigrationService.assertReady` puts on the same error. `SettingsConflictError` is a separate 409 and never shares that status. A GATE — a read whose
  answer decides whether a write, a spawn or an outbound call happens (the tracker sync check's `readAll()`, the Jira link store's `assertReady` before a
  reservation, an awaited dismissal or draft write) — awaits the store and lets the error throw, nothing done. A DECORATION — a read only a display or a pace
  consumes (the tracker and GitLab pollers' `intervals()`, `GET /api/jira/issue/:key`'s `session`, `GET /api/health`'s `db`) — catches it and answers the
  value a missing file gave (`15s`, `null`, `unavailable`), logging a non-outage failure once. A read that starts to gate moves to the throwing call. Why:
  [invariants.md](docs/subsystems/invariants.md#a-store-read-that-gates-a-write-a-spawn-or-an-outbound-call-fails-closed-and-one-that-only-decorates-a-display-degrades)
- **Every Mongo operation ends within five seconds, and only `MigrationService`'s long work gets more.** `MONGO_CONNECT_OPTIONS` sets `timeoutMS: 5000`
  for the whole operation, so a silent Mongo is a 503. `createCollection`, each index build, the import transaction and a tier-1 resend pass
  `MIGRATION_TIMEOUT_MS` (60 s); Mongoose drops it from `createIndexes`' own options, so it rides on each index (`withIndexLimit`). Inside
  `connection.transaction` write one document per call: the driver refuses `bulkWrite` and `insertMany` there.
