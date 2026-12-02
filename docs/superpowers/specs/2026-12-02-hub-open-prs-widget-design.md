# Hub widget: open PRs per repo

Date: 2026-12-02. Status: draft. Size: small change. Mockups (daylight, sample data; option A picked):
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
- No new GitHub read: the widget reads the same cached payload `GET /api/prs` serves.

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

Source: `PullRequestsService.list()` (the pure read behind `GET /api/prs`), added to `HubSources` as `prs` and wired in `hub.module.ts` like `projects`.
Reduction is a small exported pure function (`openPrs(payload)`), tested directly like `openTotal` / `runStatus`.

- **Counted repos**: every repo whose `access` is not `forbidden` or `not-found` (the PRs page hides those the same way). A repo whose last read failed for
  another reason (rate-limited, `error`) still counts its last known `total`, as the PRs page keeps drawing it.
- **Count** is `total`, not `prs.length` (`prs` stops at 100).
- **Line order**: highest count first; ties keep registry order (stable sort).
- **Line label**: the repo's short name (`futin/lookout` → `lookout`); when two counted repos share a short name, both use `owner/repo`.
- **Line value**: the count as a string (`"4"`).
- **No token** (`payload.token === false`): `idle`, label `GitHub not connected`, no lines.
- **No `detail`.**
- `refreshSeconds: 60` — the PR cache's own TTL (`PR_TTL_MS`), so a poll never reads fresher than the cache can give. Lookout polls only while a client is open.
- `open: '/'` — see "Left to the builder".

### Exact cases (for the plan's tests)

| payload repos (`repo`: `total`, access `ok` unless noted) | state | label | lines (label value state) |
| --- | --- | --- | --- |
| none, `token: true` | idle | `no open PRs` | — |
| a/x: 0, a/y: 0 | idle | `no open PRs` | — |
| a/x: 1 | ok | `1 open` | x 1 ok |
| a/x: 2, a/y: 1 | warn | `3 open` | x 2 warn; y 1 ok |
| a/x: 1, a/y: 4, a/z: 3 | error | `8 open` | y 4 error; z 3 warn; x 1 ok |
| a/x: 1 ×7 repos (each 1) | ok | `7 open` | seven lines, all ok |
| a/x: 3 (`forbidden`), a/y: 1 | ok | `1 open` | y 1 ok |
| a/x: 2 (`rate-limited`), a/y: 0 | warn | `2 open` | x 2 warn |
| a/x: 1, b/x: 2 | warn | `3 open` | b/x 2 warn; a/x 1 ok |
| `token: false` | idle | `GitHub not connected` | — |
| a/x: 150, `prs` holds 100 | error | `150 open` | x 150 error |

Bands at their edges: 1 → ok, 2 → warn, 3 → warn, 4 → error.

## Docs

`docs/subsystems/api.md` "Hub widgets" gains a `prs` bullet and "three tiles" becomes four; the `hub-widgets.ts` header likewise.

## Left to the builder (calls made here, correct me)

- **Tap target is `/`**, like `open-total` and `projects`. A `?section=github&github=prs` deep link would land on the PRs page, but `deep-link.ts` has no
  GitHub page parameter today, so that is a client change of its own; worth a backlog item, not this one.
- Whether `PullRequestsService` needs exporting from its module for `HubModule` to inject it — follow how `hub.module.ts` gets `items` and `orchestrator`.
- After merge, placing the tile on a Lookout board is a manual step in Lookout (Add widget → backlog-manager → Open PRs), per machine.
