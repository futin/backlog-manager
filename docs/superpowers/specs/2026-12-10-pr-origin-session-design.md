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
<!-- backlog-manager:origin session=<id> [machine=<name>] [item=<id>:<session>…] -->
```

Grammar, written and parsed alike: a session id (`session`, and an item's) is `[A-Za-z0-9-]{1,128}`; `machine` is `[A-Za-z0-9._-]{1,64}`; an item id is
`[A-Za-z0-9-]{1,64}`; at most 50 `item=` keys, a duplicate item id keeps its first. The writer omits a `machine` or `item` value outside its charset; the
parser rejects the whole stamp (`null`) when `session` is missing or outside its charset, and drops an invalid `machine` or `item` key. A PR body is
public and anyone can write one, so nothing outside these shapes ever reaches an `href`. More parser rules: a duplicate `session=` or `machine=` key →
`null`; past 50 `item=` keys the rest are dropped; a token with no `=` or an unknown key is ignored; key order is free; the LAST whole-line stamp outside a
fence is the one parsed, and when it is malformed the answer is `null`, never an earlier stamp. The writer emits no stamp at all when `session` fails its
charset, and reads `CLAUDE_CODE_SESSION_ID` directly — never `backlog.mjs`'s `sessionIdentity()`, which falls back to `<user>@<hostname>`.

- `session` — the session that opened the PR: `CLAUDE_CODE_SESSION_ID` of the execute/groom session. For an orchestrate run PR, the run file's
  `run.driver.sessionId`, else `CLAUDE_CODE_SESSION_ID` of whichever session runs `pr-draft` (it runs lease-free, from an aborting session too).
- `machine` — the machine's `BM_MACHINE_NAME` (e.g. `home`, `linux`) and nothing else. Unlike tracker claims, the stamp never falls back to
  `<user>@<hostname>`: the PR body is public, and a user name or host name must not land there. Unset → the key is omitted.
- **The stamp is a mapping, never a link.** No URL, host name, port or path is ever written to GitHub (user's rule: no `localhost` or real Linux address
  in a public place). The session id and the short machine name are the only facts it carries.
- `item=<id>:<session>` — orchestrate run PRs only, one per item the run merged onto the run branch: that item's execute session from the run file. A CI
  failure on a run PR usually belongs to one item's change, and the driver alone would not lead there.
- No `session` value (an old CLI; a run file with no driver id run from a hand terminal) → no stamp at all, even when `item=` sessions exist: the
  stamp's grammar needs a `session`. A merged item whose `sessionId` is `null` is left out; a retried item carries the id the run file holds now.

**One format, two byte-identical copies.** `skills/backlog/tools/origin-stamp.mjs` writes the line; a `backlog.mjs pr-stamp [--item <id>:<session>…]`
verb prints it, and `backlog-execute` / `backlog-groom`'s `pr-mode.md` append its output to `<tmp>/pr.md` before `gh pr create`. The verb makes no
request and needs no project root: it prints `\n<stamp>\n` and exits 0, or prints nothing and exits 0 when there is no stamp; a usage error exits 1.
`pr-mode.md` treats any non-zero exit as "open the PR unstamped" — the stamp never blocks a PR. A skill's `tools/` may
never import another's (`.claude/rules/tracker.md`), so `skills/backlog-orchestrate/tools/origin-stamp.mjs` is a TWIN — byte-identical, pinned equal by
a node test, as `drift-lib.mjs` is (`docs/subsystems/skills.md`) — and `orchestrate.mjs`'s `prBody` calls it in process. No child process, so no failure
mode beyond the module's own.

### 2. Server

- `pulls.query.ts` adds `body` to the PR node selection. The parsed stamp, not the body, goes on the wire: `PullRequestRow.origin: PrOrigin | null`,
  `PrOrigin = { session: string; machine: string | null; items: { id: string; session: string }[] }` (`machine: null` — a stamp with no `machine=` is
  valid).
- **The tracker never resolves machines.** `AgentsModule` imports `TrackerModule` (`server/src/agents/agents.module.ts`), so the tracker cannot inject
  `DashboardsService` without a cycle. The row carries only the parsed stamp; the client joins it with `GET /api/dashboards` (an agents-side read the
  Settings page already uses), which gains `home.machine: string | null` — this server's `BM_MACHINE_NAME`, trimmed, `null` when blank.
- A pure `parseOriginStamp(body)` (in `shared/`, so its tests need no server) returns that shape or `null`: the LAST matching comment wins (a body edited
  by hand could hold an older one), unknown keys are ignored, a malformed line is `null`, never a throw.
- Machine resolution, a pure `resolveOrigin(origin, view)` in `shared/pr-origin.ts`, in order (the claims' `sameHost` rule — both sides non-empty,
  absence never matches): view unavailable (store down, 503, fetch failed) → unresolved, and the PR list never waits on or fails from it;
  `origin.machine` equals `view.home.machine` → Home; else a remote whose `host` or `name` equals `origin.machine` → that remote; else `origin.machine`
  is `null` AND no remote is configured → Home (the one named exception: a stamp written without `BM_MACHINE_NAME` on a single-machine setup); else
  unresolved — a non-empty name nobody claims (a remote since removed, or the server's own `BM_MACHINE_NAME` unset, the compose default) is never
  guessed into Home. The server runs in Docker, so its own `<user>@<hostname>` is never compared. _(Builder check and review 1; the author's call.)_
- **No new setting: the links come from what the board already knows.** A remote's link is that remote's own dashboard URL, the one the server already
  calls for sessions and usage (`Machine.cfg.url`): it is a tailnet name, so any device on the tailnet opens it. The client builds the `href`
  as `sessionUrl(entry.url, id)` from the dashboards view's remote entry. Home is the exception: its server-side URL (`BM_AGENTS_URL`) is the
  Docker-internal address, so Home's link is `sessionUrl(settings.linkBase, id)`, the per-device Settings value, as `PrResolveLine` does. Every URL stays in this local board's responses and is never written to GitHub. _(User's call.)_
- Orchestrate run PRs: every item's execute session runs on the driver's own dashboard, so one `machine=` covers the driver and every `item=`.
  _(Builder check; answered by how the driver spawns.)_
- Nothing in our skills rewrites a PR body after `gh pr create` (auto-merge arming does not touch it); a hand edit that duplicates the stamp is handled
  by last-wins. _(Builder check; the author's call.)_

### 3. Client

On the card's meta line (`futin · ⑂ execute/109 → main · opened 25m ago`) a ` · session ↗` text link, styled as `PrResolveLine`'s `prs-textlink`, placed
after `opened <age>` and before the run-warning pill that ends the line:

```
F futin · ⑂ execute/109 → main · opened 25m ago · session ↗ (Home)
```

- Link text: `session ↗` when the view lists no remote; `session ↗ (<label>)` otherwise — `view.home.label` (default `Home`) or the remote's `name`. The
  GitHub page mounts `useDashboards()` (`client/src/hooks/useDashboards.ts`, today mounted by Settings, the board and Runs) once in `PullRequestsView`
  and passes its `view` down. Until the first read lands — and whenever it has never succeeded — `view` is `null` and the row draws the unresolved plain
  text; the link appears on the next render once it loads. No separate loading state: the plain text is already the honest answer.
- Machine unresolved → plain text `session <short>` where `<short>` is `shortSession(id)` (`client/src/lib/tracker.ts`, the first 8 characters), with
  `title` exactly `session <full id> on <machine>` — or `session <full id>, machine not recorded` when `machine` is `null`.
- Orchestrate run PR with `items` → the link opens the driver; a disclosure lists one `item <id> ↗` per item, the id as the stamp holds it (`item 109 ↗`,
  `item task-12 ↗`), each linking to that item's session on the same machine.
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
