---
paths: ["server/src/jira/**", "server/src/agents/jira-*.ts", "skills/jira/**", "docker-compose.yml", "shared/jira-branch.ts", "server/src/agents/session-stop.util.ts"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **The Jira settings live in MongoDB, written only by the server, and a file that cannot be imported is never replaced.** Write only through
  `JiraConfigRepository`'s writers, one document each. Never treat an unreadable store or an unparsable import file as empty: the next write would erase what it
  held. A bad entry costs only itself. Enforced in `jira-config.repository.ts` and `config.util.ts`. Why:
  [invariants.md](docs/subsystems/invariants.md#the-jira-settings-have-exactly-one-writer-the-server-and-a-file-that-cannot-be-imported-is-never-replaced)
- **The Jira token never leaves the server: the browser and `jira.mjs` both go through the server's own routes (`/api/jira`, `/api/jira/mentions/draft` for
  `draft`, and `/api/agents/jira-link|jira-unlink` for `link` and `unlink`), and the poller is armed while the site is configured and not `unsupported`.** No
  route, payload, log or URL carries the email or token. `jira.mjs` reads no Jira credential and sends no `authorization`: a ticket's text could ask its session
  to print one. Enforced in `env.util.ts`, `jira.client.ts`, `jira.test.mjs`.
- **Jira's Done column is a window, not a store: a done issue whose resolution — or, lacking one, whose last update — is older than 14 days is dropped at map
  time.** Keep `JIRA_DONE_WINDOW_DAYS` in `map-issue.ts` alone, for the `done` category only. Fresh reads pass `now: null`, and the root walk still names
  dropped keys.
- **Every value the server puts into JQL — a key or the search term — is quoted and escaped, and a person's JQL is passed verbatim for Jira to parse.**
  Interpolate only through `jqlString` (`jira.client.ts`), Jira's own keys included: an unquoted search term would run a query nobody wrote with the server's
  credentials. Never edit a person's query; only its length is bounded.
- **The board's Jira writes are assign, transition and the mention reply, nothing else; assign and transition each re-read the issue and splice it into every
  board cache holding the key.** Add no other write. Never send `{ accountId: null }` (it unassigns) or take an account from the request. A reply is not
  idempotent: stay single-flight, read before resending. Enforced in `poller.service.ts`.
- **A Jira branch name obeys one rule, in `shared/jira-branch.ts`, and `jira.mjs` carries its one hand-kept copy.** Change `shared/jira-branch.ts` and
  `skills/jira/tools/jira.mjs` together, with both suites. Never widen the charset: the name sits bare in a shell command in the spawn prompt. Only the repo
  path is `shellQuote`d.
- **A Jira session is a persisted link, and Stop, a quiet dashboard or the 8-hour backstop each end it.** Reserve before the first Jira write; anything unknown
  blocks the Run gate. A failed stop or unreadable list ends nothing. `jira/` never imports `agents/`. Enforced in `live.service.ts`, `jira-live.service.ts`,
  `jira-dispatch.service.ts`.
- **`review` is a third built-in action, and it is built from the GitLab cache, never from the request's spelling.** Derive the half from the cache, never
  accept it. Put no MR finding text in the prompt: it is a stranger's. `jira/` imports `gitlab/remote.util.ts` alone from `gitlab/`. Keep the branch gate
  synchronous with `live.reserve`. Enforced in `jira-dispatch.service.ts`, `prompt.util.ts`.
- **A review skill is a `{ skill }` action whose skill has `group: 'review'`: composed against one MR from the GitLab cache and gated exactly as the bot's
  review.** Run no state checks and take no `half`. Refuse a sheet whose `url`, `source` or `target` moved, and compose from the cache. It is never
  `liveReviewLink`. Enforced in `jira-dispatch.service.ts`.
- **`reply` is the fourth built-in action: a read-only session that drafts an answer to a mention, dispatched only from the mention modal.** Never give the
  session a way to post: only a person's click does. Keep ticket and thread text out of its prompt, and its wire narrow: no branch, assign, transition or edit.
  Enforced in `prompt.util.ts`, `jira-dispatch.service.ts`, `mentions.controller.ts`.
- **Only `GET /api/jira/prompt` may answer from a remembered ticket** Every other read is fresh, and the dispatch above all. Call `forgetDetail` after every
  Jira write of ours, whatever Jira answered, and never remember a failed read (`poller.service.ts`, #882).
- **`boardStatuses` calls Jira once per project however many ask at once** A second caller joins the read that is out, its failure included, and the entry goes
  when it settles (`poller.service.ts`, #882).
- **`jira.mjs` writes no file of its own**; its one exception, `worktree`, is git only — it fetches and makes the ticket's worktree in a mapped repo.
