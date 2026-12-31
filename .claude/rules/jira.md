---
paths: ["server/src/jira/**", "server/src/agents/jira-*.ts", "skills/jira/**", "docker-compose.yml", "shared/jira-branch.ts", "server/src/agents/session-stop.util.ts"]
---

# Rules scoped to these paths: what to do and the file that enforces it — the reason is at that code, or in docs/subsystems/invariants.md for a linked rule

- **The Jira settings live in MongoDB, written only by the server, and a file that cannot be imported is never replaced.** Write only through
  `JiraConfigRepository`'s writers, one document each, except `writeSkillOrder`, which moves every skill in one transaction. Never treat an unreadable store or
  an unparsable import file as empty: the next write would erase what it held. A bad entry, or a bad path default's one value, costs only itself. Config writes
  stay open under `access: unauthorized`, since they touch only the database. Enforced in `jira-config.repository.ts`, `config.util.ts`,
  `jira-write.controller.ts`. Why:
  [invariants.md](docs/subsystems/invariants.md#the-jira-settings-have-exactly-one-writer-the-server-and-a-file-that-cannot-be-imported-is-never-replaced)
- **The Jira token never leaves the server: the browser and `jira.mjs` both go through the server's own routes (`/api/jira`, `/api/jira/mentions/draft` for
  `draft`, and `/api/agents/jira-link|jira-unlink` for `link` and `unlink`), and the poller is armed while the site is configured and not `unsupported`.** No
  route, payload, log or URL carries the email or token. `jira.mjs` reads no Jira credential and sends no `authorization`: a ticket's text could ask its session
  to print one. Enforced in `env.util.ts`, `jira.client.ts`, `jira.test.mjs`.
- **Jira's Done column is a window, not a store: a done issue whose resolution — or, lacking one, whose last update — is older than 14 days is dropped at map
  time.** Keep `JIRA_DONE_WINDOW_DAYS` in `map-issue.ts` alone, for the `done` category only. The issue detail, children and roots search pass `now: null`; the
  re-read after a write keeps the window on. The root walk still names dropped keys (`poller.service.ts`).
- **Every value the server puts into JQL — a key or the search term — is quoted and escaped, and a person's JQL is passed verbatim for Jira to parse.**
  Interpolate only through `jqlString` (`jira.client.ts`), Jira's own keys included: an unquoted search term would run a query nobody wrote with the server's
  credentials. Never edit a person's query; only its length is bounded.
- **The board's Jira writes are assign, transition and the mention reply, nothing else; assign and transition each re-read the issue and splice it into every
  board cache holding the key.** Add no other write. Never send `{ accountId: null }` (it unassigns) or take an account from the request. A reply is not
  idempotent: keep it single-flight, and read the thread before resending an unconfirmed one (status 0 or 500 up). Enforced in `jira-write.controller.ts`,
  `poller.service.ts`.
- **A Jira branch name obeys one rule, in `shared/jira-branch.ts`, and `jira.mjs` carries its one hand-kept copy.** Change `shared/jira-branch.ts` and
  `skills/jira/tools/jira.mjs` together, with both suites. Never widen the charset: the name sits bare in a shell command in the spawn prompt. Only the repo
  path is `shellQuote`d.
- **A Jira session is a persisted link, and Stop, a quiet dashboard or the 8-hour backstop each end it.** Reserve before the first Jira write; release every
  failure after it, save a spawn whose outcome is unknown. An unknown state blocks the next Run; a review is judged by where the sessions are. An unreadable
  list, or a stop the dashboard did not confirm (its `no live session` 404 does), ends nothing. `jira/` never imports `agents/`. Enforced in `live.service.ts`,
  `jira-live.service.ts`, `jira-dispatch.service.ts`.
- **`review` is a third built-in action, and it is built from the GitLab cache, never from the request's spelling.** Check the sent half against the cache;
  `trigger`, chosen by the branch, passes only where `request` does. Put no MR finding text in the prompt: it is a stranger's. `jira/` imports
  `gitlab/remote.util.ts` alone from `gitlab/`. Keep the branch gate synchronous with `live.reserve`; a `trigger` takes no checkout and no hold. Enforced in
  `jira-dispatch.service.ts`, `prompt.util.ts`.
- **A review skill is a `{ skill }` action whose skill has `group: 'review'`: composed against one MR from the GitLab cache and gated exactly as the bot's
  review.** No state checks or `half`, but always apply the changes gate, and refuse an occupied branch (no trigger-only). Dispatch 409s a sheet whose `url`,
  `source` or `target` moved and composes from the cache; the preview never reads the GitLab cache. A live one is not `liveReviewLink` (`NextRow.tsx`). Enforced in
  `jira-dispatch.service.ts`.
- **`reply` is the fourth built-in action: a read-only session that drafts an answer to a mention, dispatched only from the mention modal.** Never give the
  session a way to post: only a person's click does. Keep ticket and thread text out of its prompt, and its wire narrow: mode `none`, no assign, transition or
  edited prompt, dashboard surface only. Its reservation is apart from a Run's. Enforced in `prompt.util.ts`, `jira-dispatch.service.ts`,
  `mentions.controller.ts`.
- **Only `GET /api/jira/prompt` may answer from a remembered ticket**. `GET /api/jira/issue/:key` and the dispatch read fresh. Call `forgetDetail` after every
  Jira write of ours, whatever Jira answered, and never remember a failed read (`poller.service.ts`, #882).
- **`boardStatuses` calls Jira once per project however many ask at once**. A second caller joins the read that is out, its failure included, and the entry goes
  when it settles (`poller.service.ts`, #882).
- **`jira.mjs` writes no file of its own**; its one exception, `worktree`, is git only — it fetches and makes the ticket's worktree in a mapped repo.
