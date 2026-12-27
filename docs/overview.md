# backlog-manager

A Claude Code plugin that publishes eight backlog skills — capture, groom, execute, orchestrate, retro, tick, review and a read-only board printer — and a
`jira` skill that reads and moves a Jira ticket through the local API, and a `pr-resolve` skill that merges a conflicting GitHub PR's base into its head,
together with a local web app that shows every registered project's backlog on one board. MongoDB holds the server's settings and Jira state; the registry file and each project's `backlog/`
directory _are_ the data, and everything the app displays about a backlog is derived from them on the way out.

The plugin half and the app half share one rule that explains most of the design: **the skills write, everything else reads.** The server and the client never
touch an item file, and each file that holds state has exactly one writer. The one place the server writes items is a TRACKER project (task-46), whose items
are GitHub issues rather than files: there the skills still decide every write, and the server carries it out, because the credential lives nowhere else.

## Map

| doc                                                  | what it is                                                                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| [README.md](../README.md)                            | the human front door — what this is, quick start, the surfaces                                                          |
| [CLAUDE.md](../CLAUDE.md)                            | the floor every session pays: commands, one line per seam, the rule-file map, the cross-cutting rules                   |
| [subsystems/api.md](subsystems/api.md)               | the Nest side: what each module owns, which reads are cached and which must never be                                    |
| [subsystems/jira.md](subsystems/jira.md)             | the Jira integration's server half: the client, the board poller and its caches, the `/api/jira` read routes            |
| [subsystems/gitlab.md](subsystems/gitlab.md)         | the read-only GitLab connection: the MR poller and its cache, `/api/gitlab`, and the Jira view's delivery surfaces       |
| [subsystems/board.md](subsystems/board.md)           | the client: the five sections, and what the browser derives rather than fetches                                         |
| [subsystems/releases.md](subsystems/releases.md)     | the board's own versions: `GET /api/releases` from the checkout's tags, the rail's version chip and the What's new drawer |
| [.claude/DESIGN.md](../.claude/DESIGN.md)            | the client's visual language: the reference design (§1–7, copied from the dashboard) and how this board applies it (§8) |
| [subsystems/skills.md](subsystems/skills.md)         | the ten skills, the CLIs beneath them, and the two agents                                                               |
| [subsystems/invariants.md](subsystems/invariants.md) | the rationale behind the rules whose "why" outruns one line — most encode a failure that already happened               |
| [workflows/development.md](workflows/development.md) | running the app while you work on it: stack or host, ports, verification, failure modes                                 |
| [workflows/publishing.md](workflows/publishing.md)   | getting a skill edit out of the working tree and into the installed plugin                                              |
| [workflows/ci.md](workflows/ci.md)                   | the PR gate: `ci / checks`, `ci / pr-title`, `ci / skills` from release-kit, and the `main-pr-only` ruleset             |
| [workflows/remote-machine.md](workflows/remote-machine.md) | adding a second machine to the launch picker: its name, its tailnet reach, its allowlist and token, this board's `.env` |

`.claude/rules/` sits beside that table rather than in it: the path-scoped files that a session loads automatically when it reads a file under their `paths:`
glob, each the one home of the rules scoped to its paths, mechanism included — CLAUDE.md keeps only the cross-cutting rules' headlines and a table of which file
covers which paths, `subsystems/invariants.md` the reasoning. They are guarded by `test/guards/claude-rules.test.ts` rather than by `/docs-sync`, because what can rot
in them is mechanical: a dead anchor, a glob that matches nothing, a CLAUDE.md headline with no byte-equal copy in a rule file, a rule homed in two files, a
table row that no longer matches its file's `paths:`.

Deliberately not tracked, and each for a stated reason in [`.docs-sync.yml`](.docs-sync.yml): `backlog/` (the store's own items and README), `docs/superpowers/`
(specs, plans, decision logs), `audits/` (dated findings), and `skills/` + `agents/` — those are the product, not documentation about it.

## Architecture

### The data plane

MongoDB holds the server's settings and Jira state (api.md's Database section); eight file artefacts hold everything else, and the single-writer column is the load-bearing part:

| artefact                                             | one writer                                         | read by                                                                                                     |
| ---------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `~/.backlog-manager/registry.json`                   | `skills/backlog/tools/backlog.mjs`                 | the server, per request, never cached                                                                       |
| each project's `backlog/**/*.md`                     | the skills                                         | the server's scan; the client renders it                                                                    |
| `~/.backlog-manager/orchestrator/<project>/run.json` | `skills/backlog-orchestrate/tools/orchestrate.mjs` | `server/src/orchestrator/`, fresh per request                                                               |
| `~/.backlog-manager/settings/`                       | the server                                         | `orchestrate.mjs` (the control file and `headless.json`), `tick.mjs` (`tick.json`) and `review.mjs` (`review.json`) |
| `~/.backlog-manager/retro/`                          | `skills/backlog-retro/tools/retro.mjs record`      | `retro.mjs sweep`, read-only, for the deltas against the newest record of the same scope                    |
| `~/.backlog-manager/tick/`                           | `skills/backlog-tick/tools/tick.mjs`               | the server's `tick/` module, read-only, for `GET /api/ticks`                                                |
| `~/.backlog-manager/reviews/`                        | `skills/backlog-review/tools/review.mjs`           | `review.mjs` alone, the next `scope` on the same branch, for an incremental re-review                      |
| `~/.backlog-manager/pr-resolve/`                     | `skills/pr-resolve/tools/pr-resolve.mjs`           | the server's `agents/` module, read-only, for `GET /api/agents/pr-resolve`                                   |

The `settings/` row is the one exception to the direction of travel: everything else under `~/.backlog-manager` flows tool → server, and the control file — one
per project, holding a pause request or a stop request (bug-39) — flows server → tool. The retro home travels nowhere at all — one tool writes it and the same tool
reads it back on the next sweep. The run file's own single-writer guarantee is untouched by it. `settings/` holds what the server writes for a tool to read, each
through guarded routes: `tick.json` (the tick breaker's halt threshold, the default plan-review and open-PR caps, the five-hour usage cap and the largest item
a tick executes — a job's `--max-plans` / `--max-prs` / `--max-usage` / `--max-points` flag still wins — and per-project resets; `POST /api/ticks/config` and
`/reset`, read only by `tick.mjs`), `review.json` (which model and effort review a change; `POST /api/settings/review`,
read by `review.mjs`, [api.md](subsystems/api.md#settings--the-reviewer)) and `headless.json` (the plugin allowlist an orchestrator run's per-item sessions load;
`POST /api/settings/headless`, read by `orchestrate.mjs headless-settings` at every launch, [api.md](subsystems/api.md#settings--the-orchestrators-plugin-allowlist)).
Everything else the server owns is MongoDB, not a file, and no skill ever talks to it: the Jira settings ([jira.md](subsystems/jira.md)), the machine list a launch can
go to ([remote-machine.md](workflows/remote-machine.md)), the board's one shared time zone, the tracker and GitLab sync intervals, the watchdog's config, the Jira link
store ([jira.md](subsystems/jira.md#the-link-store)) and the mentions the reader dismissed, with their reply drafts and marks
([jira.md](subsystems/jira.md#mentions-jira-mentions-phase-1-spec)). The files those used to be are read once, at first boot, and renamed `.migrated-<ISO>`
([api.md](subsystems/api.md#database--the-state-store)).

### The API — [full doc](subsystems/api.md)

Nest, composed in [`app.module.ts`](../server/src/app.module.ts), every route under `/api`. Four modules make outbound calls and no others do: `agents/` (the local
claude-agents-dashboard, and the only module that can start a session), `tracker/` (GitHub), `jira/` (Jira Cloud, only while `BM_JIRA_SITE`, `BM_JIRA_EMAIL` and
`BM_JIRA_TOKEN` are all set) and `gitlab/` (read-only, only while `BM_GITLAB_SITE` and `BM_GITLAB_TOKEN` are set; a client that never follows a redirect). Five
caches in this server render their age: tracker issues, Jira boards, PRs (60 s TTL, no timer), GitLab MRs and Jira mentions. The rest — `items/`, `orchestrator/`,
`registry/`, `hub/`, `tick/`, `releases/`, `database/`, `settings/` — are read-mostly, and the table of what each owns is [Every seam](#every-seam-in-detail).

- **`items/`** resolves which source owns each project's items (its committed `backlog/source.json`, read per request; absent means the files on disk) and serves
  item bodies through a registry-built allowlist, so a file outside every registered `backlog/` cannot be read. Since task-46 it holds the app's ONLY writes to
  anybody's items — twelve guarded POST routes (`abort` is served from `agents/` because it calls the dashboard), refused outright for a `files` project, because
  the credential never leaves the server. Every git spawn the server makes is async with a 10 s timeout (`git-run.util.ts`, #277), so a slow repository slows
  only the routes that read it.
- **`orchestrator/`** is a read-only view of the run-state directory plus two pieces of in-memory bookkeeping that are lost on restart on purpose: what the
  watchdog has done, and which projects this process has just asked to start a run. Since task-48 the runs other machines drove on a tracker project are derived
  from the poller's cached claim comments and served in a separate `remote` array, never among the local runs.
- **`agents/`** is off unless `BM_AGENTS` says otherwise, and every POST here is additionally guarded by content-type and `Origin`, because loopback is no boundary
  against a page in this machine's own browser (the `Host` allowlist is what covers the rebinding case those two checks do not). The run watchdog is armed only
  while some run file says `running`. Its `dashboards/` folder lets a launch go to ANOTHER machine's dashboard; those remote dashboards and boards are still
  this one module, and with none nothing about a launch changes ([setup](workflows/remote-machine.md)).
- **`tracker/`** has a poller armed only while a project is connected and `BM_GITHUB_TOKEN` is set, and the claim protocol's pure half (`claim.ts` — what a claim
  IS, and why the lowest live comment id wins). The token is read per call from the environment and reaches no payload.
- **`jira/`** — the Jira client and poller, the mentions cache and the guarded writes; the only writes this server makes to Jira are `/issue/assign`,
  `/issue/transition` and the reply comment `/mentions/reply`. A link store of Jira sessions (several per ticket, kept in MongoDB) is driven from `agents/`.
  Part of the [Jira integration](superpowers/specs/2026-10-15-jira-integration-design.md); [full doc](subsystems/jira.md).
- **`gitlab/`** writes nothing to GitLab, and to the database only its sweep interval, the `gitlab-sync` setting (#527) — part of the
  [GitLab connection](superpowers/specs/2026-11-12-gitlab-connection-design.md); [full doc](subsystems/gitlab.md).
- **`hub/`** serves four read-only Lookout widgets at `/api/hub/widgets` through the `lookout-widgets` package (#249). No actions, so no write path; it reads runs
  through the pure service read, so a hub poll never arms the watchdog, though the PRs widget reads through the PR cache's `list()` and can re-read GitHub. The
  widgets open the client's deep links, read by one reader (`client/src/lib/deep-link.ts`) that also honours `settings=general|dashboards` beside
  `section=settings` and `ticket=<KEY>` beside `section=jira`.
- **`tick/`** reads the tick home `tick.mjs` writes (`state.json`, `lock`, `last-decide.json` per project) and never writes under it; the two guarded POSTs write `tick.json`.
- **`releases/`** — `GET /api/releases`, this checkout's own `vX.Y.Z` tags, git only, every call through `runGit`; [full doc](subsystems/releases.md).
- **`database/`** — one global module connecting to MongoDB (`BM_MONGO_URL`, a one-member replica set), 503 `database unavailable` while it is down; the server
  boots without it. → [docs/subsystems/api.md](subsystems/api.md#database--the-state-store).
- **`settings/`** — the `timezone` setting (#241): the server only stores, validates and canonicalises the IANA id and never formats a date itself; beside it the
  `table-columns` setting (the resizable board tables' saved column widths, a read that degrades to `{}`) and the `review.json` and `headless.json` routes
  above.
- **`static.ts` / `security.ts` / `allowed-hosts.ts`** — the built client is served only if it was built; the served build carries a CSP whose `script-src` pins
  the inline theme script by hash; and every route, read or write, is gated by a `Host` allowlist, which is what a page that rebinds DNS onto loopback cannot
  pass.

### The client — [full doc](subsystems/board.md)

A React SPA, five sections behind a side rail ([`App.tsx`](../client/src/App.tsx)) — Files and GitHub (each drawn only while a registered project has that
source, with Board and Archive under each and GitHub's own Settings page), Jira (drawn only when configured), Runs, Settings — and each page its own lazy chunk.
The server returns whole corpora, so most of what you see is decided in the browser — whether an item is groomed, whether it belongs on the Board or in Archive,
how long an item's work took, what a run's cost was. Those derivations live in `client/src/lib/` as one implementation each, precisely
so two surfaces cannot disagree about the same item; the ones the server needs too live in [`shared/`](../shared/agent.ts) beside the wire types. The
rail ends in a version chip that opens a What's new drawer of every release, read from the checkout's own tags ([releases](subsystems/releases.md)).

### The skills — [full doc](subsystems/skills.md)

Ten skills under `skills/`, the CLIs beneath them, each the only writer of its own home where it has one (the seam list below names them), and two agents under
`agents/`: one the orchestrator dispatches per file group to review an item's branch before it merges (and execute, before a `pr`-mode push; a Jira Execute Run,
before its transition; and `/backlog-review`, on any checkout), and one that checks each new Critical or Important finding of that review against the code
before it can drive a fix loop, and each clean claim the reviewer tagged `[risk]`, on an approve too.
`backlog-orchestrate` is the only skill that merges into a base — it works one item per worktree and merges each into the run's base branch (`main` unless the run
was given `--base`), or leaves a reviewed branch per item in branch mode, or — in PR mode, tracker projects only — merges them onto a run branch of its own and
opens one pull request into the base, and for a tracker project it pushes that base — while execute does the work and groom writes the plans. Execute and groom
commit and push only when their trigger says `--finish pr` (the board's launch sheet picks it per run), and then only their own branch in their own worktree
(`execute/<id>`, `groom/<id>`), ending in a pull request rather than a merge; with `--auto-merge` (and optionally `--fix`) they may arm GitHub auto-merge on
that PR and wait for GitHub to land it, which is still not the skill merging. Execute's `--low-risk-auto-merge` is the opt-in form: it arms auto-merge only
when `tools/low-risk.mjs` calls the PR's diff low-risk, and otherwise leaves the PR open.

An install is a copy of the pushed `HEAD`, never the working tree; see [workflows/publishing.md](workflows/publishing.md).

### Where the rules live

Every rule lives in exactly one `.claude/rules/*.md` file, loaded when a session reads a file under its scope; [CLAUDE.md](../CLAUDE.md) repeats the headline
only of a rule that matters whichever file is touched, and maps each rule file to its paths; and [subsystems/invariants.md](subsystems/invariants.md) carries
the reasoning. If the tiers ever disagree, the code and its tests decide — but the disagreement itself is a bug worth fixing in the same sitting.

### Every seam, in detail

Moved from CLAUDE.md on 2026-11-02, which now keeps one line per seam.

The mechanism lives in the subsystem docs linked below, the reasoning behind every rule in [docs/subsystems/invariants.md](subsystems/invariants.md).

- `server/src/` — Nest, every route under `/api`: `health/`, `items/` (items, projects, item bodies, `uncommitted`, the read-only claim and `held` lookups, the item-source
  adapters, and the eleven guarded write routes in `items-write.controller.ts`, which with `abort` (in `agents/`) are the ONLY writes this server makes to
  anybody's items), `agents/` (the dashboard calls — the item `abort` among them — the run watchdog, `POST /api/agents/dispatch-jira`, `/jira-stop`, `/jira-link`
  and `/jira-unlink`, the 15 s / 60 s reconciler that keeps the Jira link store honest, the board's PR conflict resolve — `POST /api/agents/dispatch-pr-resolve` and
  `GET /api/agents/pr-resolve` — and `agents/dashboards/`, the machine list's reader/writer, offers, health and usage reads, and launch and stop on another
  machine, whose outbound calls are part of THIS module, not a fifth), `tracker/` (the GitHub client, the issue poller and its cache, the label bootstrap, the
  read-only `trackers` route, `GET /api/github/calls`, the sync intervals' reader/writer, and the PRs page's on-demand cache behind `GET /api/prs` with its guarded
  `POST /api/prs/merge`, `/auto-merge`, `/update-branch` and `/refresh`), `jira/` (the Jira Cloud client, the board poller and its caches, the mentions cache, the
  fourteen read routes under `/api/jira`, the Jira settings' eight guarded write routes in `jira-write.controller.ts`, the mentions POSTs, the writes to Jira
  itself — `POST /api/jira/issue/assign`, `/issue/transition` and `/mentions/reply` — and the persisted link store `JiraLiveService`, kept across a restart,
  → [docs/subsystems/jira.md](subsystems/jira.md)), `gitlab/` (the read-only client, the MR poller and its cache, `GET /api/gitlab`, `POST /api/gitlab/sweep` and
  `/sync`, → [docs/subsystems/gitlab.md](subsystems/gitlab.md)) — those four are the outbound-calling modules, and the ONLY four —
  `orchestrator/` (a read-only view of the run-state directory, the in-memory watchdog and starting-run records, the remote-run derivation over the tracker cache,
  the one file the server does write, `pause-control.util.ts`'s, and `POST /api/trackers/sync`, which writes the database), `hub/` (`/api/hub/widgets`, no actions),
  `releases/` (read-only, git only), `tick/` (`tick.json`'s reader/writer and the three `/api/ticks` routes, read-only on `~/.backlog-manager/tick/`), `settings/`
  (the `timezone`, `table-columns`, `review.json` and `headless.json` readers/writers behind `/api/settings/*`), `registry/`, `static.ts` (serves `client/dist`
  only when built), `security.ts`, `allowed-hosts.ts` (the Host allowlist every route is gated by), `origin.guard.ts` (`SameOriginPostGuard`, the content-type
  and origin check every
  module's POSTs carry), `git-run.util.ts` (`runGit`, the one way this server runs git), `atomic-write.util.ts` (`writeJsonAtomic`, the one way this server
  replaces a JSON file it owns — now `tick.json`, `review.json`, `headless.json` and the control files), `outbound.util.ts` (`numberHeader`, `transportMessage` and
  `boundedWait`, the request helpers the GitHub, Jira and GitLab clients and pollers share, plus `startDeadline`/`raceDeadline`, the one request deadline those
  three clients, the remote board and the usage reader race against, and `releaseBody`, the one way an unread response body gives its socket back — pure, with no
  `fetch` of its own, so not an outbound-calling module), `poll-chain.util.ts` (`PollChain`, the one `setTimeout` chain the GitHub, Jira and GitLab
  pollers run on). → [docs/subsystems/api.md](subsystems/api.md)
- `client/src/` — React SPA: five lazy sections behind a side rail (Files, GitHub, Jira, Runs, Settings — Files and GitHub each drawn only while a registered
  project has that source, Jira only while `GET /api/jira` says configured) that ends in a version chip opening the What's new drawer
  ([releases](subsystems/releases.md)), and the three-step Orchestrate sheet. Runs is FOUR pages under one rail entry — History, Watchdog, Ticks and Settings —
  switched by the rail's sub-nav tree alone, never by an in-page control. Every derivation has one home in `lib/`, and every look more than one surface draws has
  one home in `components/ui/`. One ticket's Jira page has no rail row: its key lives in the address bar (`?section=jira&ticket=<KEY>`), so the page reloads,
  pastes and shares, and Back returns to the page it was opened from. → [docs/subsystems/board.md](subsystems/board.md)
- [`.claude/DESIGN.md`](../.claude/DESIGN.md) — the client's visual language: §1–7 copied from the dashboard, §8 how this board applies it; every component must
  cite its subsection in a header comment. Not a `.claude/rules/` file — those hold the mechanism tier for a path scope, every bullet anchored into
  `invariants.md`.
- `shared/` — `types.ts` (all shared shapes), `agent.ts` (`deriveAction`, `dispatchGate`, the item-block ladder `itemLadderBlock`,
  `DEFAULT_REVIEW_CONFIG`, `parseHeadlessConfig`, `executeBranchName` and the run/watchdog predicates — `isCrashed`, `claimHeartbeatLive` — both sides must agree on), `theme.css`
  (five theme palettes), `jira-branch.ts` (a Jira Run's branch-naming rules, which server and launch sheet both import; `jira.mjs` keeps its one hand copy),
  `jira-sessions.ts` (a linked Jira session's state, derived — never stored — so server and client cannot disagree on a row), `review.ts` (a GitLab MR's
  CodeRabbit review state, derived from the cached facts against the clock), `pr-origin.ts` (a PR body's origin stamp, parsed on the server and resolved
  to a session link on the board, [skills.md](subsystems/skills.md#the-pr-origin-stamp)), `table-columns.ts` (every resizable board table's columns and their
  least widths, which the server validates a saved width set against and the client reads one through) and `local-dashboard.ts` (whether a dashboard entry's URL
  is this machine's own).
- `skills/backlog/`, `skills/backlog-capture/`, `skills/backlog-groom/`, `skills/backlog-execute/`, `skills/backlog-orchestrate/`, `skills/backlog-retro/`,
  `skills/backlog-tick/`, `skills/backlog-review/`, `skills/jira/`, `skills/pr-resolve/` — the skills this repo publishes.
  `skills/backlog/tools/backlog.mjs` is the registry's only writer;
  `skills/backlog-orchestrate/tools/orchestrate.mjs` is the run file's only writer. `skills/backlog-retro/tools/retro.mjs` reads the run-state directory, the
  registry and — by recorded lease id — each run's driver transcript, and owns `~/.backlog-manager/retro/`
  ([spec](superpowers/specs/2026-09-06-backlog-retro-design.md)). `skills/backlog-tick/tools/tick.mjs` decides one unattended unit of work per scheduled
  tick (read-only against items, the run state and git) and owns `~/.backlog-manager/tick/`
  ([spec](superpowers/specs/2026-10-22-backlog-tick-design.md)). `skills/jira/tools/jira.mjs` reads and moves one Jira ticket
  through `/api/jira` and writes no file of its own (`link` and `unlink`, which tie this session to a ticket on the board, go through `/api/agents`); its one
  exception, `worktree`, is git only — it fetches and makes the ticket's worktree in a mapped repo. `skills/backlog-review/tools/review.mjs` resolves the
  reviewer config from `settings/review.json`, scopes a change into reviewer groups and merges their reports, and owns `~/.backlog-manager/reviews/`.
  `skills/pr-resolve/tools/pr-resolve.mjs` guards one resolve per PR with a lock and writes the outcome file the board reads, and owns
  `~/.backlog-manager/pr-resolve/`; the merge of the PR's base into its head is the skill's, never the tool's.
  **Start orchestrator runs from the board, not by typing the trigger into a terminal.** →
  [docs/subsystems/skills.md](subsystems/skills.md)
- `agents/` — the plugin's own agents, one file each, discovered from this root-level directory by Claude Code's own convention. Currently two:
  `backlog-reviewer.md`, dispatched one per file group by `skills/backlog-review/references/procedure.md` — which `backlog-orchestrate` follows before every
  merge, `backlog-execute` before a `pr`-mode push, a Jira Execute Run before its transition, and `/backlog-review` on any checkout — and
  `backlog-finding-checker.md`, dispatched by the same procedure's §4b, one per new code-located Critical or Important finding, to confirm or refute it — and
  one per clean claim the reviewer tagged `[risk]`, on an approve too, where a refuted claim becomes an Important finding; the reviewer also runs a
  test-mutation lens over its group's test files (#799).
- `.claude/rules/` — the path-scoped files, injected into a session the moment it reads a file under their `paths:` glob. Each is the ONE home of the
  mechanism text for the rules scoped to its paths; CLAUDE.md keeps the cross-cutting rules' headlines, `docs/subsystems/invariants.md` the reasoning. Guarded
  by `test/guards/claude-rules.test.ts`: bullets only, each anchored at most once, one home per linked rule, CLAUDE.md's headlines byte-equal with their rule-file
  copies.
- `backlog/` — this repo's own backlog, self-registered like any project. Tracker-backed: it holds the `source.json` marker, and its items are GitHub issues.
- `scripts/` — `sync-plugin.mjs` (reinstall the plugin from the pushed HEAD, → [docs/workflows/publishing.md](workflows/publishing.md)), `test-all.mjs`
  (`pnpm test`, → [docs/workflows/development.md](workflows/development.md)), `jest-rerun.mjs` (its jest half: a red run reruns only the failed suites, same
  doc), `test-tmpdir.mjs` (the per-run temp root `test:skills` runs `node --test`
  inside, same doc), `tailnet.mjs` (`pnpm run tailnet` — the `tailscale serve` wrapper) and `ci-scope.mjs` (CI's one check command — what a PR's diff can
  break, → [docs/workflows/ci.md](workflows/ci.md#scoped-checks)).
- `docs/` — the reference docs; `docs/superpowers/` holds the design specs code comments cite, decision logs and in-flight plans — a plan is kept only while it
  is in flight and leaves in a later removal commit once its PR has merged (it stays readable in git), and review reports are never tracked
  ([README](superpowers/README.md)).

<!-- docs-sync:
  sources:
    - server/src/app.module.ts
    - server/src/static.ts
    - client/src/App.tsx
    - client/src/components/SideRail.tsx
    - shared/types.ts
    - shared/agent.ts
    - skills
    - agents
    - docs/.docs-sync.yml
  kind: overview
  verified: 9df7c51b6bbef5a82811b3eeda09f0f2dcefcbb8
-->
