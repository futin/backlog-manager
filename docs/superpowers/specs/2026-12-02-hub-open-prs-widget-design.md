# Hub widget: open PRs per repo

Date: 2026-12-02. Status: shipped in #671 (`dfa4bb78`, merged 2026-12-02). Size: small change. Mockups (daylight, sample data; option A picked):
https://claude.ai/artifact/WFdARuDgKWjgCnJAD5mpjL

## Intent

From the Lookout board on the phone, answer two things at a glance: **are there open pull requests**, and **how many in each repo**. Nothing more — no
check state, no review state, no actions. The GitHub › PRs page already answers "what is wrong with it"; this tile only says whether a trip there is due.

## Goals

1. A fourth hub widget, `prs` (title `Open PRs`), in `server/src/hub/hub-widgets.ts`, rendered by Lookout's existing `status` renderer. No Lookout change.
2. Headline: `<n> open` (`n` = sum of every counted repo's `total`), or `no open PRs` when `n` is 0.
3. One `lines` entry per repo with at least one open PR: label the repo, value its count, own dot coloured by that count.
4. Colour by count, per repo (user's rule): **1 → `ok` (green), 2–3 → `warn` (orange), 4+ → `error` (red, too many open)**.
5. Headline state = the worst line's state (same "worst wins" as the `run` tile); `idle` (grey) when there are no open PRs.

## Non-goals

- No check, review, mergeability or draft distinction. A draft counts as an open PR.
- No actions (the hub stays read-only, `hub-widgets.ts` header).
- No params (no repo filter, no threshold settings). The 1 / 2–3 / 4+ bands are fixed.
- No new GitHub query shape and no timer: the widget goes through the same on-demand cache `GET /api/prs` uses (see "Source and cost").

## Anti-goals

- Repos with zero PRs listed as lines — the tile must stay short when little is open.
- A colour rule that turns red because many repos each have one PR. Colour is per repo; the headline follows the worst repo, never the total (decided
  2026-12-02: "worst repo", not "same rule on the total").

## Approaches

| | Renderer | Trade-off | Verdict |
| --- | --- | --- | --- |
| A | `status` (small) | Headline + aligned per-repo counts, a dot per repo, fits beside Orchestrator | **Picked** |
| B | `stat` (wide) | Biggest total, but repos crammed into one caption with one tone, so per-repo colour is lost | Rejected |
| C | `list` | Room for a second fact per repo, but no total and the tallest tile | Rejected |

## Behaviour

### Source and cost

Source: `PullRequestsService.list()`, the method behind `GET /api/prs`, added to `HubSources` as `prs: () => Promise<PullRequestsPayload>`. `HubModule`
adds `TrackerModule` to its `imports` and `PullRequestsService` to the factory's `inject` (`TrackerModule` already exports the service).

`list()` is **not** a pure read: it re-reads every repo whose entry is older than `PR_TTL_MS` (60 s), one GraphQL query per repo. So the hub becomes a
**second on-demand reader** of the PR cache, beside the client shell's `PullRequestsProvider` (decided 2026-12-02, autopilot decision 3: a cache peek would
leave the tile empty or stale whenever no board tab is open, which is the normal case when looking from the phone). Cost: while a Lookout client is connected,
one query per registered GitHub repo per minute; with a board tab also open, the TTL and the shared in-flight read make it the same one query, not two. Still
no timer: Lookout's poller runs only while a Lookout client is connected. The rules and docs that say "a read happens only inside `GET /api/prs` …" gain the
hub as a caller (see Docs).

Reduction is a small exported pure function (`openPrs(payload)`), tested directly like `openTotal` / `runStatus`.

- **Counted repos**: every repo whose `access` is not `forbidden` or `not-found` (the PRs page hides those the same way). A repo whose last read failed for
  another reason (rate-limited, `error`) still counts its last known `total`, as the PRs page keeps drawing it.
- **Count** is `total`, not `prs.length` (`prs` stops at 100).
- **Line order**: highest count first; ties keep registry order (stable sort).
- **Line label**: the repo's short name (`futin/lookout` → `lookout`); when two repos that get a line share a short name, both use `owner/repo`.
- A repo with sync off is still read and drawn by the PRs page, so it counts like any other.
- No cap on lines (the contract has none): with many busy repos the tile grows. Accepted; zero-PR repos never get a line.
- **Slow GitHub read**: `load` awaits `list()`, which awaits any stale repo's read (GitHub bound 10 s, `GITHUB_TIMEOUT_MS`), while Lookout gives a tile
  fetch 5 s. A read slower than 5 s is a failed fetch in Lookout, which keeps drawing the tile's last good value with its age; the read itself is not
  cancelled, so it lands in the cache and the next poll is served from it. Accepted (autopilot decision 7): no deadline or cache peek in the hub.
- `list()` throws 503 for an unreadable registry; `load` lets it throw and the package answers 500, which Lookout shows as its own failed-fetch state.
- **Line value**: the count as a string (`"4"`).
- **No token** (`payload.token === false`): `idle`, label `GitHub not connected`, no lines.
- **No GitHub repos registered** (`token: true`, `repos: []`): `idle`, label `no GitHub repos`, no lines.
- **Nothing readable**: repos are registered but no counted repo has a successful read (`polledAt === null` on every counted repo, or every repo is
  excluded as `forbidden` / `not-found`): `warn`, label `cannot read PRs`, `detail` the first non-null `detail` among the repos in payload order (none when
  all are null), no lines. A never-read repo has `total: 0`, so without this rule a GitHub outage after a restart would read as `no open PRs`.
- **Partly readable**: at least one counted repo has `polledAt !== null` → counted normally; a counted repo with `polledAt === null` adds 0 and no line.
- **`detail`** only in the "Nothing readable" case; never alongside lines.
- `refreshSeconds: 60` — the PR cache's own TTL (`PR_TTL_MS`), so a poll never reads fresher than the cache can give. Lookout polls only while a client is open.
- `open: '/'` — see "Left to the builder".

### Exact cases (for the plan's tests)

Every repo below has access `ok` and a non-null `polledAt` unless noted.

| payload repos (`repo`: `total`) | state | label | lines (label value state) |
| --- | --- | --- | --- |
| none, `token: true` | idle | `no GitHub repos` | — |
| a/x: 0 (`polledAt` null, `error`, detail `boom`), a/y: 0 (`polledAt` null, `rate-limited`, detail `sleeps`) | warn | `cannot read PRs`, detail `boom` | — |
| a/x: 2 (`forbidden`), a/y: 1 (`not-found`) | warn | `cannot read PRs` | — |
| a/x: 0 (`polledAt` null, `error`), a/y: 2 | warn | `2 open` | y 2 warn |
| a/x: 0, a/y: 0 | idle | `no open PRs` | — |
| a/x: 1 | ok | `1 open` | x 1 ok |
| a/x: 2, a/y: 1 | warn | `3 open` | x 2 warn; y 1 ok |
| a/x: 1, a/y: 4, a/z: 3 | error | `8 open` | y 4 error; z 3 warn; x 1 ok |
| a/r1 … a/r7: 1 each | ok | `7 open` | r1 … r7, each 1 ok, in payload order |
| a/x: 2, a/y: 2 | warn | `4 open` | x 2 warn; y 2 warn |
| a/x: 1, b/x: 0 | ok | `1 open` | x 1 ok |
| a/x: 3 (`forbidden`), a/y: 1 | ok | `1 open` | y 1 ok |
| a/x: 2 (`rate-limited`), a/y: 0 | warn | `2 open` | x 2 warn |
| a/x: 1, b/x: 2 | warn | `3 open` | b/x 2 warn; a/x 1 ok |
| `token: false` | idle | `GitHub not connected` | — |
| a/x: 150, `prs` holds 100 | error | `150 open` | x 150 error |

Bands at their edges: 1 → ok, 2 → warn, 3 → warn, 4 → error.

## Docs

`prs` is appended last in catalog order: `open-total`, `projects`, `run`, `prs`. Every place that counts the widgets or pins their list changes with it:

- `docs/subsystems/api.md` "Hub widgets" (the `prs` bullet, "three tiles" → four) and its line 6 summary; the PR cache's "who reads" sentence near line 206.
- `docs/subsystems/invariants.md` "pull-request cache is the third" paragraph (~3769-3772: "the only list reader is the shell's one
  `PullRequestsProvider`", "the only thing that arms the cache") — add the hub.
- `docs/overview.md` lines ~122 and ~209; `.claude/rules/security.md` line ~29; `.claude/rules/tracker.md` "a read happens only inside …" (add the hub).
- Headers: `server/src/hub/hub-widgets.ts` ("three hub tiles"), `server/src/hub/hub.module.ts` (imports and the read it takes), `server/src/tracker/pulls.service.ts`
  "Why on demand" (the hub as a second reader).
- Tests pinning the list: `test/server/hub-api.test.ts` (~66-71) and `test/server/hub-widgets.test.ts` (~62-69, and the id → `open` map case at ~72).

## Left to the builder (calls made here, correct me)

- **Tap target** (changed at the finish, user's call 2026-12-02): `/?section=github&github=prs`, with `deep-link.ts` gaining a `github` page parameter
  beside `section=github`. Originally `/`, like `open-total` and `projects`. A `?section=github&github=prs` deep link would land on the PRs page, but `deep-link.ts` has no
  GitHub page parameter today, so that is a client change of its own; worth a backlog item, not this one.
- After merge, placing the tile on a Lookout board is a manual step in Lookout (Add widget → backlog-manager → Open PRs), per machine.
