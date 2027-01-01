# backlog-manager

A Claude Code plugin that publishes nine backlog skills — capture, groom, execute, orchestrate, resolve, retro, tick, review and a read-only board printer — and a
`jira` skill that reads and moves a Jira ticket through the local API, and a `pr-resolve` skill that merges a conflicting GitHub PR's base into its head,
together with a local web app that shows every registered project's backlog on one board. MongoDB holds the server's settings and Jira state; the registry file and each project's `backlog/`
directory _are_ the data, and everything the app displays about a backlog is derived from them on the way out.

The plugin half and the app half share one rule that explains most of the design: **the skills write, everything else reads.** The server and the client never
touch an item file, and each file that holds state has exactly one writer. The one place the server writes items is a TRACKER project (task-46), whose items
are GitHub issues rather than files: there a skill, or for a few writes a person on the board (releasing a claim, approving a plan, lifting a review or a
hold), asks for the write, and the server carries it out, because the credential lives nowhere else.

## Map

| doc                                                  | what it is                                                                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| [README.md](../README.md)                            | the human front door — what this is, quick start, the surfaces                                                          |
| [CLAUDE.md](../CLAUDE.md)                            | the floor every session pays: commands, one line per seam, the rule-file map, the cross-cutting rules                   |
| [subsystems/api.md](subsystems/api.md)               | the Nest side: the routes other programs call, the stores, the environment and outbound modules                                  |
| [subsystems/jira.md](subsystems/jira.md)             | the Jira integration: credentials, the calls to Jira, stored shapes, routes, the `jira` CLI and the rules of a session   |
| [subsystems/gitlab.md](subsystems/gitlab.md)         | the read-only GitLab connection: the MR poller and its cache, `/api/gitlab` and the CodeRabbit review facts              |
| [subsystems/releases.md](subsystems/releases.md)     | the board's own versions: `GET /api/releases` from the checkout's tags, the rail's version chip and the What's new drawer |
| [.claude/DESIGN.md](../.claude/DESIGN.md)            | the client's visual language: the reference design (§1–7, copied from the dashboard) and how this board applies it (§8) |
| [subsystems/skills.md](subsystems/skills.md)         | the eleven skills, the CLIs beneath them, and the two agents                                                               |
| [subsystems/invariants.md](subsystems/invariants.md) | the rationale behind the rules whose "why" outruns one line — most encode a failure that already happened               |
| [workflows/development.md](workflows/development.md) | running the app while you work on it: stack or host, ports, verification, failure modes                                 |
| [workflows/publishing.md](workflows/publishing.md)   | getting a skill edit out of the working tree and into the installed plugin                                              |
| [workflows/ci.md](workflows/ci.md)                   | the PR gate: `ci / checks`, `ci / pr-title`, `ci / skills` from release-kit, and the `main-pr-only` ruleset             |
| [workflows/remote-machine.md](workflows/remote-machine.md) | adding a second machine to the launch picker: its name, its tailnet reach, its allowlist and token, this board's `.env` |

`.claude/rules/` sits beside that table rather than in it: [Where the rules live](#where-the-rules-live).

Deliberately not tracked by `/docs-sync`, each for the reason [`.docs-sync.yml`](.docs-sync.yml) gives: `backlog/`, `docs/superpowers/`, `audits/`, `skills/`,
`agents/` and `.github/pull_request_template.md`.

[`guides/tutor/backlog-tick-deck.html`](guides/tutor/backlog-tick-deck.html) is an interactive lesson about the tick, made by the tutor skill (#336); no sync
check covers it, so read it as a record of the day it was made, 2026-10-23.

## Architecture

### The data plane

MongoDB holds the server's settings and Jira state (api.md's Database section); ten file artefacts hold everything else, and the single-writer column is the
load-bearing part:

| artefact                                             | one writer                                         | read by                                                                                                     |
| ---------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `~/.backlog-manager/registry.json`                   | `skills/backlog/tools/backlog.mjs`                 | the server, per request, never cached                                                                       |
| each project's `backlog/**/*.md`                     | the skills                                         | the server's scan; the client renders it                                                                    |
| `~/.backlog-manager/orchestrator/<project>/run.json` | `skills/backlog-orchestrate/tools/orchestrate.mjs` | `server/src/orchestrator/`, fresh per request                                                               |
| `~/.backlog-manager/settings/`                       | the server                                         | `orchestrate.mjs` (the control file and `headless.json`), `tick.mjs` (`tick.json`), `review.mjs` (`review.json`) and `pr-merge.mjs` (`pr-merge.json`) |
| `~/.backlog-manager/retro/`                          | `skills/backlog-retro/tools/retro.mjs record`      | `retro.mjs sweep`, read-only, for the deltas against the newest record of the same scope                    |
| `~/.backlog-manager/tick/`                           | `skills/backlog-tick/tools/tick.mjs`               | the server's `tick/` module, read-only, for `GET /api/ticks`                                                |
| `~/.backlog-manager/reviews/`                        | `skills/backlog-review/tools/review.mjs`           | `review.mjs` alone, the next `scope` on the same branch, for an incremental re-review                      |
| `~/.backlog-manager/pr-resolve/`                     | `skills/pr-resolve/tools/pr-resolve.mjs`           | the server's `agents/` module, read-only, for `GET /api/agents/pr-resolve`                                   |
| `~/.backlog-manager/resolve-parked/`                 | `skills/backlog-resolve/tools/resolve.mjs`         | the server's `agents/` module, read-only, for `GET /api/agents/resolve-parked`                               |
| `~/.backlog-manager/pr-merge/`                       | `skills/pr-resolve/tools/pr-merge.mjs`             | the server's `pr-merge/` module, read-only, for `GET /api/pr-merge` and `/api/pr-merge/log`                  |

`settings/` is the one row that flows the other way: the server writes it, through guarded routes, for a tool to read. It holds the control file, one per project,
with a pause or a stop request, [`tick.json`](subsystems/api.md#tick--the-tick-breakers-board), [`review.json`](subsystems/api.md#settings--the-reviewer),
[`headless.json`](subsystems/api.md#settings--the-orchestrators-plugin-allowlist) and `pr-merge.json`, the rules of unattended PR merging. Everything else the
server owns is in MongoDB, which no skill ever talks to: [the state store](subsystems/api.md#database--the-state-store) lists what is there.

### The API

Nest, every route under `/api`, one module per directory of `server/src/`, `health/` a controller alone: [subsystems/api.md](subsystems/api.md).

### The client

A React SPA, five sections behind a side rail ([`App.tsx`](../client/src/App.tsx)): Files, GitHub, Jira, Runs and Settings. The server returns whole corpora, so
most of what you see is decided in the browser: whether an item belongs on the Board or in Archive, how long it has been in progress, what a run cost. Each of
those derivations is one implementation in `client/src/lib/`, or in [`shared/`](../shared/agent.ts) when the server needs it too, precisely so two surfaces cannot
disagree about the same item; `shared/` never imports from `client/`. The look is [`.claude/DESIGN.md`](../.claude/DESIGN.md); what a change to the client must
obey is [`.claude/rules/board.md`](../.claude/rules/board.md).

**The merge log.** While merging is allowed, GitHub › PRs has a `Merge log` button beside Refresh
([`MergeLogModal.tsx`](../client/src/components/github/MergeLogModal.tsx)): what unattended merging merged, updated or left for a person, filtered by outcome
and repo. The board only reads it. The whole log is requested only while it is open, and the button's count of new entries is remembered per device.

**Addresses other programs open.** `client/src/lib/deep-link.ts` reads `section`, `runs=history|watchdog|settings` (beside `section=runs`),
`settings=general|dashboards` (beside `section=settings`; `local` and `shared` still read as `general`), `github=board|prs|archive|settings` (beside
`section=github`) and `ticket=<KEY>` (beside `section=jira`). The ticket pair is the ticket page's address, so it stays in the address bar (#580); beside a
valid `section`, the others are applied once and stripped. Lookout's Orchestrator and Open PRs tiles open `/?section=runs&runs=history` and
`/?section=github&github=prs`. Going out, a session link is `<dashboard link base>/?session=<id>`, the agents dashboard's own deep link (`sessionUrl`,
`client/src/lib/agents.ts`).

**Which settings are per device.** This browser's `localStorage` holds every field of `Settings` (`client/src/lib/settings.ts`: theme, density, text scale,
content width, landing page, dashboard link base, Archive age, and the launch and run defaults), and beside it what the reader left open, picked or folded away,
such as each section's page, the board's project, status and sort, and the pull requests layout. The time zone, reviewer, watchdog, tick, headless plugins, sync
intervals, Dashboards list, the Jira boards, repositories and skills and table column widths live on the API host, so every browser that opens the board reads
the same ones.

### The skills

Eleven skills under `skills/`, the CLIs beneath them and two agents under `agents/`: [subsystems/skills.md](subsystems/skills.md).

### Where the rules live

[CLAUDE.md](../CLAUDE.md) holds a few short rules of its own, such as pnpm only, and maps each rule file to its paths. Every other rule lives in exactly one
`.claude/rules/*.md` file, which a session loads when it reads a file under its `paths:` glob; `CLAUDE.md` repeats the headline of one that matters whichever file
is touched. The rule file says what to obey, the mechanism's home is the code, and the reason is at the enforcing code or, for a rule that links it, in
[subsystems/invariants.md](subsystems/invariants.md). If these ever disagree, the code and its tests decide — but the disagreement itself is a bug worth fixing
in the same sitting. `test/guards/claude-rules.test.ts` guards the rule files instead of `/docs-sync`, because what can rot in them is mechanical, such as a dead
anchor or a glob that matches nothing.

<!-- docs-sync:
  sources:
    - server/src/app.module.ts
    - server/src/static.ts
    - client/src/App.tsx
    - client/src/lib/deep-link.ts
    - client/src/lib/settings.ts
    - client/src/components/SideRail.tsx
    - shared/types.ts
    - shared/agent.ts
    - skills
    - agents
    - docs/.docs-sync.yml
  kind: overview
  verified: 336aaafea17d20daf3bc1f8eef3b6bb1ef5cd490
-->
