# PR origin session — design

Date: 2026-12-10. Status: draft, awaiting approval.

## Intent

A PR card on the GitHub page shows checks, review, base and merge state, but not which Claude session opened the PR. When something is off — CI red, merge
blocked, conflicts — the user today finds the session by hand: checks both machines and matches the worktree or the issue number in the branch
(`execute/109` → item 109). The card should carry a link that opens the origin session directly, on whichever machine it ran.

## Goals, non-goals, anti-goals

- **Goal:** every PR a backlog-manager skill opens carries its origin session(s); the card renders a `session ↗` link to it, on the right machine.
- **Goal:** the link keeps working after the session ends and long after the dashboard's session list (50 rows / 168 h) has dropped it.
- **Non-goal:** PRs opened by hand from desktop or terminal sessions (user's call: only our skills' PRs need it). They render exactly as today.
- **Non-goal:** back-filling PRs that are open today. They age out within days.
- **Non-goal:** `pr-resolve` — it opens no PR, and its session is already on the card (`PrResolveLine`).
- **Anti-goal:** a new outbound call per PR or per poll. The PR list's one GraphQL query already runs; the stamp rides in it.
- **Anti-goal:** a visible change to the PR body a human reviewer reads. The stamp is an HTML comment.

## Approaches

| | How | Trade-off |
| - | --- | --------- |
| **A — PR-body stamp (picked)** | The skill writes `<!-- backlog-manager:origin … -->` into the body at `gh pr create`; the server reads it from the PR query. | Reliable across machines and after the session ends; zero extra calls. Only PRs opened after it ships get a link. |
| B — branch match | Server matches `headRefName` against every machine's dashboard `/api/sessions` rows (`gitBranch`) plus Home's run files. | No skill change, works for live PRs now; misses ended/old sessions (the exact blocked-PR case), costs a read per machine per poll, cannot read a remote's run files. |
| C — A + B fallback | Stamp first, branch match when absent. | Covers today's open PRs; roughly double the code for a gap that empties in days. |

The user picked A.

## Design

### 1. The stamp

One line, appended last to the PR body:

```
<!-- backlog-manager:origin session=<id> machine=<host> [item=<id>:<session>…] -->
```

- `session` — the session that opened the PR: `CLAUDE_CODE_SESSION_ID` of the execute/groom session, or the orchestrate **driver** session.
- `machine` — the machine's `BM_MACHINE_NAME` (e.g. `home`, `linux`) and nothing else. Unlike tracker claims, the stamp never falls back to
  `<user>@<hostname>`: the PR body is public, and a user name or host name must not land there. Unset → the key is omitted.
- **The stamp is a mapping, never a link.** No URL, host name, port or path is ever written to GitHub (user's rule: no `localhost` or real Linux address
  in a public place). The session id and the short machine name are the only facts it carries.
- `item=<id>:<session>` — orchestrate run PRs only, one per item the run merged onto the run branch: that item's execute session from the run file. A CI
  failure on a run PR usually belongs to one item's change, and the driver alone would not lead there.
- No session id in the env (an old CLI) → no stamp at all. A half stamp is worse than none.

**One writer of the format.** A `backlog.mjs pr-stamp [--item <id>:<session>…]` subcommand prints the line; `backlog-execute` and `backlog-groom`'s
`pr-mode.md` append its output to `<tmp>/pr.md` before `gh pr create`, and `orchestrate.mjs` calls the same function when it builds the run PR body. The
format lives once, in `skills/backlog/tools/`, with its node test beside it.

### 2. Server

- `pulls.query.ts` adds `body` to the PR node selection. The parsed stamp, not the body, goes on the wire: a new optional `origin` on the PR row in
  `shared/types.ts` — `{ session: string; machine: string; items: { id: string; session: string }[] } | null`.
- A pure `parseOriginStamp(body)` (in `shared/`, so its tests need no server) returns that shape or `null`: the LAST matching comment wins (a body edited
  by hand could hold an older one), unknown keys are ignored, a malformed line is `null`, never a throw.
- Machine resolution, in order (the claims' `sameHost` rule — both sides non-empty, absence never matches): `origin.machine` equals this server's
  `BM_MACHINE_NAME` → Home; else `DashboardsService.byHost(origin.machine)` → that remote; else `machine` absent or unmatched and Home is the only configured machine → Home (the
  stamp cannot have come from anywhere else the board knows); else unresolved. The server runs in Docker, so its own `<user>@<hostname>` is never
  compared — only `BM_MACHINE_NAME`. _(Builder check; the author's call.)_
- **No new setting: the links come from what the board already knows.** A remote's link is that remote's own dashboard URL, the one the server already
  calls for sessions and usage (`Machine.cfg.url`): it is a tailnet name, so any device on the tailnet opens it. The server builds the `href`
  (`sessionUrl` shape, `<url>/?session=<id>`) and puts it on the PR row beside the machine label. Home is the exception: its server-side URL
  (`BM_AGENTS_URL`) is the Docker-internal address, so a Home row carries no `href` and the client builds it from the per-device Settings `linkBase`,
  as `PrResolveLine` does. Every URL stays in this local board's responses and is never written to GitHub. _(User's call.)_
- Orchestrate run PRs: every item's execute session runs on the driver's own dashboard, so one `machine=` covers the driver and every `item=`.
  _(Builder check; answered by how the driver spawns.)_
- Nothing in our skills rewrites a PR body after `gh pr create` (auto-merge arming does not touch it); a hand edit that duplicates the stamp is handled
  by last-wins. _(Builder check; the author's call.)_

### 3. Client

On the card's meta line (`futin · ⑂ execute/109 → main · opened 25m ago`) a ` · session ↗` text link, styled as `PrResolveLine`'s `prs-textlink`:

```
F futin · ⑂ execute/109 → main · opened 25m ago · session ↗ (Home)
```

- Home → `sessionUrl(settings.linkBase, id)`; a remote → the row's server-built `href`. The machine label shows only when more than one dashboard is
  configured.
- Machine unresolved → plain text `session <short-id>` with the full id and machine identity in the `title`, so it can still be found by hand.
- Orchestrate run PR with `items` → the link opens the driver; a small disclosure lists `item 109 ↗`, `item 112 ↗`, one per item session.
- No stamp → nothing is drawn; the line is exactly today's.

The link is always drawn when there is a stamp, not only when the card is red: that is the cheap, predictable choice, and the user wants it most when the
card is red, which it then already is.

## Constraints

- `.claude/rules/skills.md`, `tracker.md`, `board.md`, `security.md` govern the touched paths; read them before the plan's tasks.
- Editing `skills/` changes nothing until committed, pushed and `pnpm run plugin:sync` runs — the stamp appears only on PRs opened after that.
- The PR body's `## What's new` section must stay first: `ci / pr-title` reads it on this repo's own PRs. The stamp goes last.
- Node suites sit beside the tool; jest suites one level down in `test/<feature>/`.

## Left to the builder

- Whether the item disclosure is a popover or an inline list; match `.claude/DESIGN.md`.
- Test cases for `parseOriginStamp` (valid, last-wins, malformed, missing, extra keys) and for the card's three render states.
