---
paths: ["server/src/gitlab/**", "docker-compose.yml"]
---

# Rules scoped to these paths: what to do and the file that enforces it — the reason is at that code, or in docs/subsystems/invariants.md for a linked rule

- **The GitLab token never leaves the server, never follows a redirect, and the poller is armed only while a mapped repo is on the site.** Send it only as
  `PRIVATE-TOKEN` from `GitlabClient.request`, never in a URL, log, message or payload, and only to a URL built from `BM_GITLAB_SITE`; follow no redirect or
  `Link`, which would carry it elsewhere. Keep no remote's userinfo. Enforced in `gitlab.client.ts`, `env.util.ts`, `remote.util.ts`.
- **`gitlab/` never imports `jira/`'s poller.** Read `JiraConfigRepository.read().repos` per sweep, hear a save through `onReposChanged`, and key the cache by
  the MRs' own ticket keys, so a board edit never re-aims it. `GitlabModule` takes only those two from `JiraModule` (`poller.service.ts`, `gitlab.module.ts`).
- **A failed read keeps the last good answer.** Never drop rows or facts on a failure, and count as one a non-JSON 2xx, a 200 detail with no object or a
  discussions page with no array (`requireData`, #865). A misshapen MR list is not checked: it reads as no MRs. The board renders `polledAt` as the cache's age
  (`poller.service.ts`).
- **The detail read also yields `GitlabMr.changes`, `{ files, capped } | null`.** Read anything unparsable as `null`, NOT READ, never zero: dispatch's `has no
  changes yet` 409 gates on it. A failed detail read or a stop keeps the last value, and a merged or closed MR carries `null` (`parseMrChanges`,
  `review.util.ts`, `poller.service.ts`).
- **One sweep reads at most `GITLAB_PAGES_PER_PROJECT` pages of `GITLAB_PER_PAGE` per project, then one detail read per kept open MR.** Read opened MRs first,
  newest first, so a spent budget cuts finished ones, and set `capped`. An unknown pipeline folds to `none`, never green (`poller.service.ts`,
  `mapping.util.ts`).
- **A review read is one more GET through `GitlabClient.request`, at most `GITLAB_REVIEW_PAGES` (3) pages of discussions per MR per read, and it is read-only.**
  Never write to GitLab. Fold no partial read, since it could read `clean`, save a third page still full, folded as `capped`. A failed read keeps the last
  facts, `failed`. A merged or closed MR is never read: `review: null` means not read, never "no review". Enforced in `poller.service.ts`.
- **The fold is facts, never a state.** Cache no state: `reviewState` (`shared/review.ts`) derives it where drawn, so a stuck trigger stops reading `reviewing`.
  Keep each CodeRabbit observation a small tested function in `review.util.ts`.
- **The cache is readable by `agents/` through two methods and nothing else.** Keep `findMr` and `reposFor` memory-only copies: dispatch must see what the board
  saw. `jira/` takes only `isGitlabProjectPath` from `gitlab/` (jira.md).
- **An MR's ticket keys come from `keysInBranch`, over its source branch and its title (`mrKeys`), never a pattern of its own**. An MR and a Jira session must
  agree on the ticket, so `timify-1234-x` is never `TIMIFY-123`. An MR naming none of its project's mapped keys is dropped (`mapping.util.ts`).
- **The state's precedence is identity first: `checking`, `rejected` (401/403 on `/user`), `unreachable`, then `idle` (zero projects) or `connected`.** Keep a
  one-project 403 or 404 as that project's problem line, not the state. Expire the one 429 `retryAt` where it is read, never by a timer (`poller.service.ts`).
- **The sweep cadence is the `gitlab-sync` document's `interval`, read fresh by every `schedule()`; `POST /api/gitlab/sync` is its one writer.** Write only by
  compare-and-set in `GitlabSyncRepository`. A failed interval read takes the default; a failed repos read sweeps nothing. `off` parks, still armed: `arm()`,
  `Sync now` and a repos save sweep (`sync-config.util.ts`, `poller.service.ts`).
- **`POST /api/gitlab/sweep` is `SameOriginPostGuard`ed, calls `arm()` and then `sweepNow()`**. Keep the guard and `arm()` before `sweepNow()`. `not-armed` is a
  409 and an open 429 window a 429; anything else is 200, a 401 or 5xx inside the sweep included, since that is the status's to show (`gitlab.controller.ts`).
