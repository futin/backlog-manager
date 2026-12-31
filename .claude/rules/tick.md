---
paths: ["server/src/tick/**", "skills/backlog-tick/tools/tick.mjs", "skills/backlog-tick/tools/tick-breaker.mjs"]
---

# Rules scoped to these paths — CLAUDE.md repeats only the cross-cutting ones' headlines; a reason is at the enforcing code or in docs/subsystems/invariants.md

- **`~/.backlog-manager/settings/tick.json` has exactly one writer, the server, and a file that cannot be read is never replaced.** Write only through
  `writeTickFile` (`server/src/tick/tick-breaker.util.ts`). `tick.mjs` only reads it: a new key or clamp goes into both readers, and an unreadable file is
  `idle` there and `409` on a write here (`GET` shows defaults). Why:
  [invariants.md](docs/subsystems/invariants.md#tickjson-has-exactly-one-writer-the-server-and-a-file-that-cannot-be-read-is-never-replaced)
- **A tick's execute pick passes over an issue carrying `planReview`, `inReview`, `unvetted`, `hold` or `commentsUnread`.** Keep these checks ahead of the
  points count (`trackerExecuteCandidate`, `skills/backlog-tick/tools/tick.mjs`). Of those five the groom pick reads only `commentsUnread`. A tick never clears
  a hold.
