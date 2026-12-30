---
paths: ["server/src/gitlab/**", "docker-compose.yml"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **The GitLab token never leaves the server, never follows a redirect, and the poller is armed only while a mapped repo is on the site.** Send it only as
  `PRIVATE-TOKEN` from `GitlabClient.request`, only to a URL built from `BM_GITLAB_SITE`; follow no redirect or `Link`, which would carry it elsewhere. Keep no
  remote's userinfo. Enforced in `gitlab.client.ts`, `env.util.ts`, `remote.util.ts`.
- **`gitlab/` never imports `jira/`'s poller.** Read `JiraConfigRepository.read().repos` per sweep, hear a save through `onReposChanged`, and key the cache by
  the MRs' own ticket keys, so a board edit never re-aims it (`poller.service.ts`, `gitlab.module.ts`).
- **A failed read keeps the last good answer.** Never drop rows or facts on a failure, and count a non-JSON or misshapen 2xx as one (`requireData`, #865). The
  board renders `polledAt` as the cache's age (`poller.service.ts`).
- **The detail read also yields `GitlabMr.changes`, `{ files, capped } | null`.** Read anything unparsable as `null`, NOT READ, never zero: dispatch's `has no
  changes yet` 409 gates on it (`parseMrChanges`, `review.util.ts`).
- **One sweep reads at most `GITLAB_PAGES_PER_PROJECT` pages of `GITLAB_PER_PAGE` per project, then one detail read per kept open MR.** Read opened MRs first,
  newest first, so a spent budget cuts finished ones, and set `capped`. An unknown pipeline folds to `none`, never green (`poller.service.ts`,
  `mapping.util.ts`).
- **A review read is one more GET through `GitlabClient.request`, at most `GITLAB_REVIEW_PAGES` (3) pages of discussions per MR per read, and it is read-only.**
  Never write to GitLab. Fold no partial read, since it could read `clean`; keep the last facts, `failed`. `review: null` means not read, never "no review".
  Enforced in `poller.service.ts`.
- **The fold is facts, never a state.** Cache no state: `reviewState` (`shared/review.ts`) derives it where drawn, so a stuck trigger stops reading `reviewing`.
  Keep each CodeRabbit observation a small tested function in `review.util.ts`.
- **The cache is readable by `agents/` through two methods and nothing else.** Keep `findMr` and `reposFor` memory-only copies: dispatch must see what the board
  saw. `jira/` takes only `isGitlabProjectPath` from `gitlab/` (jira.md).
- **An MR's ticket keys come from `keysInBranch`, over its source branch and its title (`mrKeys`), never a pattern of its own** Never add a key pattern of its
  own: an MR and a Jira session must agree on the ticket, and `timify-1234-x` is never `TIMIFY-123` (`mapping.util.ts`).
- **The state's precedence is identity first: `checking`, `rejected` (401/403 on `/user`), `unreachable`, then `idle` (zero projects) or `connected`.** Keep a
  one-project 403 or 404 as that project's problem line, not the state. Expire the one 429 `retryAt` where it is read, never by a timer (`poller.service.ts`).
- **The sweep cadence is the `gitlab-sync` document's `interval`, read fresh by every `schedule()`; `POST /api/gitlab/sync` is its one writer.** Write only by
  compare-and-set in `GitlabSyncRepository`, and read the interval fresh per `schedule()`. A failed repos read sweeps nothing; `off` parks, armed
  (`sync-config.util.ts`, `poller.service.ts`).
- **`POST /api/gitlab/sweep` is `SameOriginPostGuard`ed, calls `arm()` and then `sweepNow()`** Keep the guard, `arm()` before `sweepNow()`, and 200 over a 401
  or 5xx inside the sweep: that is the status's to show (`gitlab.controller.ts`).
