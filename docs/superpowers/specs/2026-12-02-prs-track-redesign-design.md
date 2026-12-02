# GitHub › PRs: pipeline track, merge at once, refresh — design

Date: 2026-12-02 · Branch: `docs/prs-track-redesign` · Mocks: [`2026-12-02-prs-track-mockups/`](2026-12-02-prs-track-mockups/) (canvas copy of the private
Design artifact "PR Cards — states, merge, refresh").

| Mock file | What it settles |
| --------- | --------------- |
| `B-Track.dc.html` | Cards: the 4-cell track per row, next-move button, band Refresh chip, per-card refresh icon, oldest first |
| `D-MergeFlow.dc.html` | The merge moments (click → merging → merged → folds away) and refresh in motion; interactive, press Play |
| `E-List.dc.html` | List: Inbox + Matrix folded into one table grouped by next move; parallel merges held in place, folded together |
| `F-Kept.dc.html` | Every state the page shows today that B/D/E leave out, drawn in the new row's shape (the audit's "keep" column) |

D still folds each merged row on its own after 3.2 s and draws rows without the track; where D and E disagree, **E wins** (hold, fold together; track rows).

**Where the mocks lose to this document** (build the text, not the mock):
- F row 3's `merge failed — ` prefix: the red line is the server sentence verbatim, no prefix (§4.3 step 4).
- F row 4's `update requested — …` outcome: today's `updating…` mark and copy stay (§4.2, edge 6).
- F row 6's Merge cell `unstable` on a review-required PR: the Merge cell reads `needs review` there (review required comes before the unnamed block, §4.1).
- F's armed-menu row `Merge now — squash into main, ahead of the checks`: the menu Merge row reads as §4.2 says (`merges into <base> now`, or one row per
  method).
- `repo default` in D, F and earlier drafts of G3: the label is `default` (§4.2); GitHub exposes no repo default.
- D's main half `Squash & merge`: the main half reads `Merge` (§4.2).
- E's group hints and count pills: §4.6's words and pill rules win (E counts `run` as amber; the spec does not).
- Monospace `#n` and branch names in the mocks: the build follows `.claude/DESIGN.md` guard 2 (no mono outside code), as today's rows do.
- The spinning status tile on running-checks rows in B, E and F: the tile keeps today's `checksTone` / `checksGlyph` (the clock for pending); the only
  spinner tile is the merging one (§4.1).
- F row 5's why-line `sync off · auto-merge not enabled on the repo`: the why-line is whatever `whyLine` returns today; F draws a combination it cannot
  produce.
- F's sync-off sentence: the build prints the server's sentence (`repo.syncOff`) verbatim, as today, not F's wording.
- D's moving line under a merging row: removed (anti-goal: no moving bars or hairlines).

## 1. Intent

The user lives on GitHub › PRs, mostly in Cards, often with several PRs moving at once. Three things hurt today:

1. **Merging gives no feedback.** Click Merge → a Confirm with a method `Select` → Accept → nothing visible while GitHub works → a plain `merged` line → the
   row is gone. With two or three merges in flight it is unclear which one did what.
2. **The Confirm asks a question with one answer.** Most repos allow exactly one merge method (squash), yet every merge goes through the method picker.
3. **State is hard to read in bulk.** A row's state is a wrap of up to six pills (`approved`, `9 checks passing`, `behind base`, `conflicts`, …) whose order
   and presence change per PR, so the eye cannot scan a column. Inbox and Matrix also overlap: two ranked cross-repo lists with different looks.

Plus a question: how to refresh? Today there is no control on the page (see §6.1).

Success: a glance down any layout says what each PR waits on and what the one useful click is; a merge visibly runs, visibly lands, and the row leaves only
when nothing else is mid-click; the user can force a fresh read of one repo or all.

## 2. Goals, non-goals, anti-goals

**Goals**
- G1. One fixed 4-cell **pipeline track** — Checks · Review · Base · Merge — on every row, in both layouts, same words and tones.
- G2. The split button's main half is the row's **next move**: `Update`, `Resolve`, `Merge`, `Auto-merge`, `Auto-merge on`, or a dashed `Blocked`.
- G3. **Merge at once**: no Confirm. One allowed method → it merges with it. Several → the main half merges with the default (the first allowed, `defaultMethod`); the chevron menu lists
  each method as its own row.
- G4. A merge is visible end to end: spinner tile + disabled `Merging…` + Merge cell `merging…` → the row turns into `Merged into <base> · <method> · just
  now` **in place** → merged rows fold together into receipts once no merge is in flight.
- G5. **Refresh**: a band chip (all shown repos) and a per-repo control (Cards: icon in the card head; List: the repo chip), each showing `refreshing…` with a
  spinning icon while out.
- G6. **Two layouts: List and Cards.** List replaces Inbox and Matrix, grouped by next move. Cards sorts oldest first by creation date inside each repo.
- G7. **Nothing the page shows today is lost** (§8 audit; mock F).

**Non-goals**
- No new write. The four writes stay merge, auto-merge arm/disarm, update branch, resolve conflicts (DESIGN §8.11).
- No undo/grace window on merge (the user picked "Merge at once" over "3 s undo", 2026-12-02).
- No repo priority in List: the repo is a label on the row.
- No server push / websockets; the page still polls.

**Anti-goals** (would make this a failure even if it works)
- Rows jumping under the pointer while the user clicks the next Merge (why merged rows hold their place).
- Any moving bar or hairline animation for merging or refreshing (removed by the user twice on the canvas — on D and on E). Spinner tile, spinning icon and
  the `run` cell's stripes are the only motion.
- A failed merge that looks like nothing happened: with no Confirm, the red outcome line is the only feedback a refused merge gets (§5.3).
- Cards and List drifting apart: they share the row parts (§4.4).

## 3. Approaches considered

| | Approach | Trade-off | Verdict |
| - | -------- | --------- | ------- |
| A | **Status sentence** — one verdict line per row ("Ready: checks passed, approved") replacing pills | Reads well alone, scans badly in bulk; a sentence was tried and removed in the restyle (`prVerdict`) | Rejected |
| B | **Pipeline track** — 4 fixed cells, each a tone + a word, in the same column on every row | Fixed width per row; needs a mapping from today's facts into 4 cells | **Picked** (2026-12-02) |
| C | **Lanes** — kanban columns by state | Moves cards on every poll; worst for "rows jump under the pointer" | Rejected |

Merge confirmation: "Merge at once" (picked) vs "3 s undo toast" (recommended, declined). Fold timing: "Hold, fold together" (picked) vs "each folds after
3 s". Layouts: "Merge Inbox + Matrix into one List" (picked) vs keeping three. List order: "By next move" (picked) vs by repo.

## 4. Design

### 4.1 The track (both layouts)

Four cells, fixed order, fixed column. Each cell is a tone and a short word. Tones (mock CSS `.c.*`):

| Tone | Look | Meaning |
| ---- | ---- | ------- |
| `ok` | green tint | fine |
| `warn` | amber tint | yours to act on, not broken |
| `bad` | red tint | broken / needs you |
| `run` | amber tint + sliding diagonal stripes | moving by itself |
| `go` | solid green, 600 weight | ready (Merge cell only) |
| `na` | grey, hollow dot | not applicable / not yet |

Mapping from `PullRequestRow` (folds today's `MATRIX_COLUMNS` five into four — Mergeable into Base and Merge, Auto-merge into Merge):

| Cell | Value → tone · word |
| ---- | ------------------- |
| **Checks** | `success` → ok `N passed` · `failure` → bad `F of N failing` · `pending` → run `R of N running` · `unknown` → na `unknown` · `none` → na `no checks`. Without `checkCounts`, drop the counts (`passed`, `failing`, `running`) — `checkTally` today |
| **Review** | draft (`pr.draft`, read first — `review` itself is never `draft`) → na `draft` · `approved` → ok `approved` · `changes-requested` → bad `changes` · `review-required` → warn `required` · `null` → na `not required` |
| **Base** | update mark present → run `updating…` · `mergeable === 'conflicting'` → bad `conflicts` · `mergeable === 'unknown'` → run `computing` · `mergeState === 'behind'` → warn `behind <base>` · else ok `up to date` |
| **Merge** | merging in flight → run `merging…` · sync off → na `sync off` (before armed: a sync-off repo refuses even a disarm) · `autoMerge` armed → run `auto · <method>` · draft → na `draft` · failing checks or conflicts → na `blocked` · no allowed merge method (`repo.methods` empty) → na `no method` · changes requested → na `after changes` · behind → na `update first` · checks pending → na `after checks` · mergeability unknown → na `waiting` · review required → na `needs review` · unnamed GitHub block (`levelFacts` `blocked` kind: `blocked`/`unstable` with no other fact) → warn `<mergeState>` · else go `ready` |

First match wins in each cell, in the order written. The builder owns exact words where the mocks disagree slightly, but one function produces them for both
layouts (replaces `matrixCells`; `MATRIX_COLUMNS` / `MATRIX_LABEL` / `columnCounts` follow).

The status tile at the row's left stays (`checksTone` / `checksGlyph`), except: merging → spinner; merged in place → magenta merge glyph on white (`.tile.m`).

The pills wrap (`prPills`) is **removed from rows**: every fact it carried is in a cell, except `auto-merge · <method>` (now the Merge cell) and `draft`
(Review + Merge cells). The run warning pill stays (§8).

### 4.2 The next-move button

`SplitChip` stays (main half + chevron + `Open on GitHub` icon chip, never disabled). Main half, first match wins:

| State | Main half | Skin |
| ----- | --------- | ---- |
| merging in flight | `Merging…`, disabled | outline, dimmed |
| resolve session live | `Resolving…`, disabled (my call — F row 2) | outline, dimmed |
| update mark present | `Updating…`, disabled (my call — F row 4) | outline, dimmed |
| auto-merge armed | `Auto-merge on` — click disarms (today's behaviour). When `autoMergeBlock` is non-null (only `sync off`), the name stays `Auto-merge on` but the half is dashed and `aria-disabled` with that reason — today's deliberate name/look split (`PrActions.tsx` header) | outline, or dashed when blocked |
| behind and `updateBlock` null | `Update` — before any block, as `primaryKey` does today (updating is often the fix for a failing PR) | outline |
| conflicting and resolve gate not hidden and `resolveBlock` null | `Resolve` (robot glyph) — starts the headless resolve | outline |
| `mergeBlock` non-null (sync off / draft / conflicts / failing checks / no merge method) | `Blocked`, dashed, `aria-disabled`, reason in `title` + sr-only `aria-describedby` (today's pattern) | dashed |
| checks pending and `autoMergeBlock` null | `Auto-merge` — arms with `defaultMethod` | outline |
| otherwise | `Merge` — merges at once with the default method | **ink** only when the Merge cell is `go`; outline otherwise (checks pending with auto-merge not allowed, computing, review required, changes requested) |

`Blocked` text: `Blocked` in both layouts (Matrix's `blockedText` reason-as-label goes; the why-line and `title` carry the reason). The block rules
themselves (`mergeBlock`, `updateBlock`, `autoMergeBlock`, `resolveBlock`) do not change: `changes requested` still does not block Merge (GitHub decides, and
a refusal lands in the red outcome line); the row sits in Needs you and its Review cell is red.

**The chevron menu** (mock F, right): with several allowed methods, one row per method in `MERGE_METHODS` order (`Squash and merge`, `Create a merge commit`,
`Rebase and merge`), each with the line `merges into <base> now`, and the default's line `merges into <base> now · default` (the first allowed in that
order — `defaultMethod`; GitHub exposes no repo default, so the word never claims one); with one method, one `Merge` row (`merges into <base> now`); with
none, one `Merge` row, disabled, its line `no merge method allowed`. Then `Enable / Disable auto-merge`, `Update branch`, and `Resolve conflicts` under
today's hidden-versus-disabled gate. Every row keeps today's block reasons in place of its line. A Merge row merges at once like the main half. **Tick
rule (today's, `PrActions.tsx`):** the tick and the selected ground mark the one row that does what the main half does, when it is not blocked — the
default method's row when the main half is `Merge`, `Enable auto-merge` when it is `Auto-merge`, `Disable auto-merge` when `Auto-merge on`, `Update
branch` when `Update`; no row when the main half is `Blocked`, `Resolve` (its row is `Resolve conflicts`, ticked) or a busy label.

### 4.3 Merge flow (G4)

1. Click Merge (main half or a menu method). No Confirm. Row enters **merging**: tile spinner, Merge cell `run merging…`, main half `Merging…` disabled,
   chevron closed and disabled. A **new client `merging` set** drives it, cleared the moment the merge answer lands — NOT today's `inFlight`, which stays
   set through the follow-up `postSweep` and `refresh()` (`PullRequestsView.tsx` `write`; the sweep alone can take up to 20 s), so it would show `Merging…`
   long after GitHub merged and hold the fold back. `inFlight` keeps its job of disabling the row's other writes.
2. Answer `merged` / `already-merged` → row enters **merged in place**: merged tint, cells and actions hidden, text `Merged into <base> ·
   <method> · just now` across the cells' span. For `already-merged` someone else merged it by a method this page does not know, so the method is left
   out: `Merged into <base> · just now` (and the receipt drops it too). Tint tokens: the mock's `--t-*` variables are mock-only and the app has no such
   tokens; the build maps `ok` / `warn` / `bad` / `run` / `na` to the theme tokens today's Matrix cells and pills use, and adds ONE new token,
   `--merged`, to every palette in `shared/theme.css` for the merged-in-place tint and glyph (`--magenta` is not purple in every palette). The row stays in its slot even after the re-read drops the PR from the payload.
3. **Fold**: while any merge on the page is in flight, every merged-in-place row holds. When none is, all merged-in-place rows fold together into
   **receipts**: Cards → at the foot of their repo's card; List → one block at the bottom of the table (`✓ #677 title · Merged into main · squash · 2 m ago ·
   repo`). Receipts keep today's limit (`DEPARTED_KEEP = 3` per repo — in List's single block too, each repo cut on its own, block ordered by merged-at,
   newest last). Today a departed PR's line is `#n <outcome text>` for any non-`updating` outcome (`departedOutcomes`, `PrCards.tsx`) — `#12 merged`
   for a merge, with no title, base, method or time — so the page stores, at merge time and client-side only, the row's title and base, the method it
   merged with and the moment the answer landed (the merged-in-place row and the receipt both read it; nothing persists across a reload, as today). A
   departed PR whose last outcome was NOT a merge (an error, an arm, a disarm, then the PR left the list) keeps today's plain line, in the same place as
   the receipts (Cards: card foot, `#n <outcome text>`; List: the bottom block, `<owner/name>#n <outcome text>` as list layouts print it today, since two
   repos can share a number), under the same per-repo cut.
4. Error → row stays a normal row, red outcome line under it (`PrOutcomeLine`, server sentence verbatim), button returns. The line stays until that row's next
   write (today's rule).

Builder owns: the minimum hold before folding (so a single fast merge is seen — suggest the fold waits at least ~1.5 s after the last merge lands), and how
a held row is kept once the re-read no longer lists the PR (a client-side "held" snapshot of the row keyed `<repo>#<n>`).

Fixed rules around the flow:
- **A merge POST that never answers** must not hold the fold forever: the `merging` entry clears on the answer, on a thrown error (network failure → the
  red outcome line with the error text, as any failed write today) and at the latest after 30 s (my call), which draws the red line
  `no answer from GitHub yet — the next read shows whether it merged`. The next poll or refresh then shows the truth. The POST is not aborted and
  `inFlight` stays set until it answers, so meanwhile the main half reads `Merge`, disabled outright (today's busy state). A late answer still counts:
  `merged` / `already-merged` replaces the red line with merged-in-place (and holds the fold again until it folds); a late error replaces the line with
  its own sentence. If the PR leaves the payload before any answer, the red line stays as a departed line until the next write or a reload.
- **Layout switch** while rows are merging or held: the `merging` set, the held snapshots and the merge records live in the page (`PullRequestsView`), not
  in a layout, so they survive a switch; the other layout draws them in its own place (Cards: in the repo card; List: in the group the row had).

### 4.4 Shared row parts

Both layouts draw the same parts from the same components: status tile, `#n` link + title, meta line, the 4 cells, the next-move split + GitHub chip, and
under the row the **sub-line** stack: why-line (repo reasons), resolve line, outcome line. Cards stacks the cells under the title on narrow cards (builder's
call; B draws them in a row under a per-card column header); List uses one table grid (E: `28px | 1fr | 4×128px | 190px`).

Meta line: `repo (List only) · author disc + login · head → base · opened <age>` + the run warning pill at its end. **Age switches from `updatedAt` to
`createdAt`** ("opened 3h ago") in both layouts, to match the sort.

### 4.5 Cards

- **Repo order becomes stable**: every drawn repo — open PRs, held rows or receipts only — in ONE list by full name, so a repo whose last PR merged keeps
  its slot through the fold. Today's `groupRepos` order (newest-touched repo on top) makes whole cards jump when any PR updates or a held row's PR leaves
  the payload — the anti-goal. `groupRepos`' order feeds every layout (`PullRequestsView` `shown`), so the by-name order is page-wide: Cards' cards, List's
  repo chips and every per-repo page note (sync-off sentences, `showing n of total`, `Can't read`) follow it. List draws a repo chip for every shown repo
  with an open PR, a held row or a receipt.
- Repo cards as today (two-up grid, head with ink branch tile, short name, `N open` pill, `sync off` pill, polled age, `showing n of total`,
  sync-off sentence). Head gains a refresh icon chip (§4.7).
- **Inside a repo, PRs sort by `createdAt` ascending (oldest first)**, ties by number. A PR that updates does not move.
- A per-card header row names the four cells (B).
- Departed receipts at the card's foot (today's place).

### 4.6 List (replaces Inbox and Matrix)

- One table across all shown repos (E). Header: `Pull request`, then each cell's name with its count pills (defined below; they replace Matrix's
  `columnCounts`, which counted `bad` and `meh` as one number).
- **Groups, drawn in this order**, each a header row with its name, count and a hint: **Ready to merge**, **Needs you**, **Update**, **In motion**,
  **Parked**. Each row is in exactly one group, picked by ONE ordered classifier — **first match wins, in this evaluation order** (which is not the drawn
  order):
  1. merging or merged in place → the group it had when the merge started (held until the fold).
  2. draft, or its repo's sync is off → **Parked** (a failing draft is Parked, as mock E draws #511; sync off is not fixed per PR — my call).
  3. checks failing, conflicts, or changes requested → **Needs you**.
  4. behind its base and NOT auto-merge armed → **Update** (whether or not `updateBlock` allows it; a fork that refuses edits says why in the why-line).
     An armed behind PR falls to rule 5 (In motion), matching its `Auto-merge on` button (§4.2 puts armed before behind); its Base cell still says
     `behind <base>`, and `Update branch` stays in its menu.
  5. checks running, auto-merge armed, mergeability computing, or an update mark → **In motion**.
  6. Merge cell `go` → **Ready to merge**.
  7. anything else — review required, an unnamed GitHub block, no allowed merge method → **Parked**. (Checks `unknown` with nothing else wrong has a `go`
     Merge cell and so lands in Ready at rule 6, as it ranks above Quiet today: `mergeBlock` does not block it.)
  Inside a group: `createdAt` ascending, ties by number ascending; a missing or unparseable `createdAt` sorts after every dated row and its meta line drops
  `opened <age>`. Empty groups are not drawn (their filter segment stays, count 0). The rail badge (`needsYouCount`) is NOT derived from this classifier: it
  keeps today's three facts and today's draft rule — a draft is Quiet before anything is read (`prLevel`), so drafts never count — and its number does not
  change.
- **Group hints** (the spec's words win over mock E's): Ready to merge `checks passed, nothing in the way` · Needs you `failing, conflicting or changes asked
  for` · Update `behind the base — update first` · In motion `running, armed or still computing — no click needed` · Parked `drafts, sync off, waiting on a
  review, blocks GitHub does not name`.
- **Header count pills** (per cell column, from the rows currently drawn under the filter, held rows excluded): red = cells with tone `bad`, amber = cells
  with tone `warn`; `run` is motion, not a fact, and is not counted (as `columnCounts` counts facts only); the Merge column also shows a green pill = cells
  with tone `go`. Cells are read as if no update mark were set, so a Base count holds steady from an Update click to the re-read (today's `columnCounts`
  rule). A pill with 0 is not drawn.
- **Empty states.** A selected group with count 0 → `No pull request in this group.` (today's `No pull request at this level.`, reworded for groups).
  While any held row or receipt is drawn, List is not empty and draws no `no open pull requests`. After the last open PR merges and its receipt is shown,
  the table keeps its header and the receipts block; when the receipts age out (`DEPARTED_KEEP` / reload), the page falls back to today's
  `no open pull requests`. In Cards, a held row or receipt keeps its repo's card drawn (today's `cardRepos` rule, extended to held rows) and keeps that repo
  out of `emptyRepoNote`'s count.
- **Show filter** (`Segmented`, track skin): one segment per group with its count; a second click on the selected one clears it (Inbox's rule kept). A
  filter that hides a merging/held row does not cancel it.
- A merging or merged-in-place row keeps its group slot until the fold (§4.3), even if its facts would now put it elsewhere.
- Repo chips in the bar: `<short name> N open · <polled age>` + refresh icon (§4.7); `sync off` pill on a sync-off repo's chip (F).
- No expand arrow and no expansion row: the actions are on the row, the cells say why.
- Page notes keep today's places, except departed lines: hidden-repo note in the toolbar; sync-off sentences above the table; departed lines (receipts and
  plain `#n <outcome>` lines) MOVE to the bottom block of the table (§4.3); `showing n of total` and `Can't read` lines below the table (`PrRepoNotes`).
- The Matrix legend becomes the tone legend under the table (E: fine / yours to fix / broken / moving / ready / not yet).
- Layout key: `PrLayout` becomes `'list' | 'cards'`; a stored `inbox` or `matrix` parses to `list` (`parseLayout`), default `list`.

### 4.7 Refresh (G5)

Today (answered for the user): no control on the page. `GET /api/prs` runs on mount, on window focus and every 60 s (`PRS_POLL_MS`); the server caches each
repo 60 s (`PR_TTL_MS`). A write re-reads; a merge also posts a GitHub sweep for that repo; update-branch makes the repo due after `PR_UPDATING_MS`. The only
manual route is the tracker chip's `Sync now` (`POST /api/github/sweep`), and the page only shows its result at its next poll or focus.

Why not reuse `POST /api/github/sweep`: an UNNAMED press deliberately keeps the 60 s TTL (it re-reads only repos older than `PR_TTL_MS`,
`pulls.service.ts` `refreshNow`), and the page already polls every 60 s, so a band chip on it would almost never fetch anything; and `sweepTargets` drops
sync-off repos, so a sync-off repo's icon would get a 200 and do nothing. It also sweeps tracker issues, which a PR refresh does not need.

New:
- **Route** `POST /api/prs/refresh`, body `{ repo?: string }` (400 for a malformed `owner/name`; 404 for a repo the PR list does not read). It forces the
  PR read — the named repo, or every repo the PR list reads (sync-off ones included, since the page lists them) when unnamed — regardless of TTL, then
  answers the fresh `PullRequestsPayload`. One GraphQL query per repo per press; a press already in flight for a repo joins it rather than starting a
  second (the builder reuses `refreshNow`'s join/pressedAt machinery or adds a `force` option to it). Lives in `PullsController`
  (`server/src/tracker/pulls.controller.ts`, which serves `GET /api/prs`) with `@UseGuards(SameOriginPostGuard)` per route like its three POSTs, and the
  guard-list test that pins those routes (`test/agents/agents-origin-guard.test.ts`) gains it. Outbound stays inside `tracker/` (invariant: the server's
  outbound modules). It is not a write: it reads GitHub only, so the "four writes" non-goal holds.
- **Payload scope**: always the whole list, built exactly as `GET /api/prs` builds it. A named press forces only its repo; every other repo follows
  `GET`'s own rule (re-read past `PR_TTL_MS`, otherwise served from cache).
- **Check order**: 400 (malformed `repo`) → 404 (repo not in the PR list, decided from the registry, no GitHub call) → no token → read.
- **Route answers in the awkward cases** (each mirrors what `GET /api/prs` already does, so nothing new is invented):
  - No token → 200 with the same `{ token: false, … }` payload `GET` answers; nothing is read.
  - A repo asleep on a rate limit (its `graphql` pool) → **the sleep still wins**: it is not read, and the payload carries its existing `access`/`detail`
    (`rate-limited`). Named or unnamed alike; a named asleep repo is a 200, not an error.
  - Registry unreadable or no repo registered → whatever `GET /api/prs` answers in that state (same payload builder).
  - A read already in flight for a repo when the press arrives → joined; its result answers the press, and no second read is chained after it (one GitHub
    read per repo per burst of presses). The rows may predate the press by the length of that read — accepted.
- **Band chip** `Refresh` → the route unnamed; **per repo** (Cards head icon, List repo chip) → the route named. The client stores the answer as it stores
  a poll (no wait for the 60 s timer), through `usePullRequests`' ONE coalesced request — not a second fetcher, so the hook keeps board.md's "never two
  of its own requests in flight" rule and stays off its exception list. A press while a poll is out becomes that request's follow-up; a poll that wakes
  while a press is pending folds into the press. The follow-up carries the press's repo; two pending presses for different repos, or a named and an
  unnamed one, merge into one unnamed press (my call — at worst one extra read per repo). The press re-reads the resolves (`fetchPrResolves`) as a poll
  does. Because reads never overlap, no answer can overwrite a fresher one and no read is dropped, so every `refresh()` caller (the update-mark timer
  included) still gets the payload its request stored.
- **Control states** (no hairline anywhere):

  | Control | Idle | While its press is out | While another press is out | Failed |
  | ------- | ---- | ---------------------- | -------------------------- | ------ |
  | Band chip (unnamed) | refresh icon + `Refresh` | icon spins, text `Refreshing…`, disabled; the band sub-line's `polled <age>` reads `refreshing…` | a named press leaves the band chip enabled | page's `refresh failed — <error>` line (today's) |
  | Cards head icon (named) | icon chip, accessible name `Refresh <owner/name>`, `title` the same | icon spins, disabled; the head's polled age reads `refreshing…` | while an unnamed press is out: the same as its own press (spins, disabled, age `refreshing…`); a named press on another repo leaves it alone | same line |
  | List repo chip (named) | `<short> N open · <polled age>` + icon | icon spins, age reads `refreshing…`, disabled | same as the Cards icon | same line |

  A sync-off repo's control works like any other (the route reads sync-off repos). A repo never polled shows `not read yet` in place of its age, and its
  control works. A press merged into an unnamed one (above) shows as unnamed.
- A merge keeps posting its GitHub sweep (`postSweep('github', repo)`) as today — that also refreshes the tracker side.

### 4.8 Server change: `createdAt`

`PullRequestRow` has no `createdAt` (it has `updatedAt`). Add `createdAt: string` to the GraphQL selection in `server/src/tracker/pulls.query.ts`, the row
type in `shared/types.ts`, the mapper and every fixture. The query still fetches `first: 100` ordered `UPDATED_AT DESC` — keep that order for **reach** (the
most active PRs are the ones fetched); the client sorts oldest first. A truncated repo already says `showing n of total`, so oldest-first over a truncated
set is honest.

### 4.9 Docs that change with this

- `.claude/DESIGN.md` §8.11: layouts (two, not three), Inbox/Matrix paragraphs → List, the key strip (next move, no Confirm, methods in the menu), the
  outcome line (merged in place, hold and fold), Cards sort, refresh controls, the track; and the two §8.11 passages that describe the merge Confirm —
  "What every layout carries" (the one Confirm per page) and "Actions and their reasons" (`Merge` asks first through `Confirm`). §8.7's `Popover`
  list keeps `PrActions`' `Merge menu`; its `Confirm` composer list never named PRs and does not change. `.claude/rules/board.md`'s `useDialogEscape`
  composer list drops GitHub › PRs' Merge.
- `.claude/DESIGN.md` §8.8 (motion): the PR page's three moving things — the `run` cell's stripes, the merging spinner tile and the refresh icon's spin —
  join its list, each frozen to a static resting frame under `prefers-reduced-motion: reduce` (stripes drawn still, the spinner tile shows a static
  merge glyph, the icon stops unrotated) with an explicit `animation: none` per selector, as §8.8 requires; `test/guards/motion-style.test.ts`'s table
  gains the three selectors.
- `docs/subsystems/board.md` (PRs section) to match.
- `.claude/rules/tracker.md`: the PR-cache paragraph (a read now also happens inside `POST /api/prs/refresh`, forcing past the TTL but never past a sleep)
  and the "pull-request writes" rule's route list (`PullsController` gains a guarded read-only POST). `docs/subsystems/api.md`, which lists
  `PullsController`'s routes, to match.

## 5. Edge cases the plan must test

1. One method allowed → main half click merges with it, no Confirm rendered; several → main merges with `defaultMethod`, each menu method row merges with its
   own method.
2. Two merges in parallel: first lands → merged in place, holds; second still merging; second lands → both fold together; no fold while either is in flight.
3. A merge lands while the user has the List filtered to another group → the held row is not drawn there, but the fold still waits for it.
4. Merge refused (409 — the server maps GitHub's 405/409/422 to it, e.g. head modified or not mergeable; 502 permission; 429 rate limit) → row stays, red
   verbatim line, button back to `Merge`, no fold triggered. `already-merged` → merged in place without a method.
5. `already-merged` → treated as merged in place.
6. Update mark → Base `updating…`, main `Updating…`; mark drops on head move (`branch updated` line) — today's `updateTransition` untouched.
7. Sync-off repo → every row's main half dashed and `aria-disabled` (`Blocked`, or `Auto-merge on` for an armed PR, §4.2), Merge cell `sync off` (also
   for an armed PR), why-line `sync off`; Parked group in List.
8. Draft → Review `draft`, Merge `draft`, Parked, `Blocked`.
9. Checks `unknown` → Checks `unknown` (na) — never `no checks`; with nothing else wrong, Merge cell `go` and List group Ready to merge. No allowed merge
   method → Merge cell `no method`, `Blocked`, Parked.
10. Unnamed block (`unstable`) → Merge cell warn `unstable`, Parked.
11. Conflicts with resolve gate hidden → `Blocked`, no Resolve row in the menu; gate shown but `resolveBlock` set → `Blocked`, menu row disabled with reason.
12. Resolve live → `Resolving…`, resolve line with live dot + session link; stopped → reason + link.
13. Stored layout `inbox` / `matrix` → List.
14. Cards order: PRs `#10 created 3d`, `#12 created 1h`, `#11 created 2d` → `#10, #11, #12`; an update to `#10` does not move it.
15. Refresh: unnamed press re-reads every PR-list repo even inside the TTL; named press re-reads that repo only, sync-off included; two presses on one
    repo while one is out cause one GitHub read; while out → spinner + `refreshing…`, chip disabled; result drawn without waiting for the 60 s poll; a
    failure → `refresh failed — …`; malformed repo → 400; unknown repo → 404; a cross-origin POST → refused by the guard; an asleep repo is not read and
    keeps `rate-limited`; no token → `token: false`; a `GET /api/prs` started before the press and answering after it does not overwrite the press's
    payload (the press waits as the coalesced follow-up); an unnamed press spins and disables every repo control; named presses on two repos merge into
    one unnamed read; a named press returns the whole list with only its repo forced; 400 before 404 before the no-token answer.
17. Classifier precedence: armed + behind → In motion, `Auto-merge on`, Base `behind <base>`; failing draft → Parked; behind + failing → Needs you (rule 3 before 4) but its button is `Update`; behind + running → Update;
    review required alone → Parked, outline `Merge`, Merge cell `needs review`; changes requested → Needs you, outline `Merge`, Merge cell `after changes`.
18. `Merging…` clears when the merge answer lands, while `inFlight` is still set for the sweep + re-read; the fold may run before the re-read finishes.
19. Cards repo order does not change when a PR in another repo updates; a repo whose only PR merged stays in place (held row, then receipts) — repos
    `b/x` (only PR merging), `a/y`, `c/z` stay `a/y, b/x, c/z` before and after the fold; List's repo chips follow the same order.
20. Receipt shows title, base, method and age from the stored merge record; a reload drops receipts (as today); a departed PR whose last outcome was an
    error keeps a plain `#n <text>` line in the receipts' place.
21. Merge POST with no answer for 30 s → `merging` clears, red `no answer from GitHub yet — …` line, the fold is no longer held by it.
22. Layout switch during a merge → the other layout shows the row merging / held; the fold still waits for it.
23. List empty: selected group with 0 → `No pull request in this group.`; last PR merged → header + receipts, no `no open pull requests`; Cards: a repo
    with only a held row or receipt keeps its card and is not counted by `emptyRepoNote`.
24. Header pills: a `run` cell is not counted; a behind PR with an update mark still counts under Base; held rows are not counted.
16. Narrow (< 700 px): List rows stack (cells wrap under the title, actions under the cells) — builder's call, verified in `/ui-verify`.

## 6. Audit: picked mocks vs today's code

Every element the page renders today, where it goes. "Keep" means same words and behaviour; mock F draws the ones B/D/E leave out.

| Element today (component) | Mock | Change |
| ------------------------- | ---- | ------ |
| Band title, live dot, `N open in M repos · polled <age>` (`PrBandSub`) | B, E | keep |
| Layout switch Inbox / Matrix / Cards | B, E | → List / Cards |
| — | B, E | NEW band `Refresh` chip |
| Toolbar: `N repos hidden — no access · GitHub › Settings`, `N repos with no open PRs` | F | keep (empty-repo note: Cards only, as today) |
| `refresh failed — <error>` line, `loading…`, no token, no repo registered, `no repo this token can read`, `no open pull requests` | F (refresh failed) | keep |
| Inbox triage (Needs you / Worth a look / Quiet), second click clears | E (Show filter) | → five next-move groups, same toggle rule |
| Inbox rank `rankPrs` (level → severity → newest update) | E | → group order, oldest created first |
| Inbox `Quiet` heading | E | → group headers |
| Matrix table, sticky PR column, column count pills | E | keep table + counts; 5 columns → 4 cells |
| Matrix row click / Enter expands to `PrActions` + `PrFoot` | E | removed; actions on the row |
| Matrix `blockedText` (reason as label) | E | → `Blocked` + why-line + `title` |
| Matrix legend | E | → tone legend |
| Cards repo sheet: ink tile, short name, `N open`, `sync off` pill, polled age, `showing n of total`, sync-off sentence | B, F | keep; + refresh icon |
| Cards sort newest update first | B | → oldest created first |
| Row status tile (checks tone/glyph) | B, E | keep; + merging spinner, merged glyph |
| `#n` link + title | B, E | keep |
| Pills wrap (`prPills`: draft, review, checks, conflicts, mergeability pending, behind, auto-merge, unnamed block) | B, E | → the 4 cells |
| Meta: repo label (Inbox), author disc + login, branches, age | B, E, F | keep; age → `opened` from `createdAt`; author kept (B/E omit it, F draws it) |
| Run warning pill (`prRunWarning`) | F | keep, end of meta line |
| Split main half (`mergeMain`: Merge / Auto-merge / Auto-merge on / dashed Blocked) | B, E | → next move (§4.2) |
| `ink` emphasis only when `primaryKey` = merge | B, E | keep idea: ink only on an unblocked `Merge` |
| Merge menu: Merge (asks first), Enable/Disable auto-merge, Update branch, Resolve conflicts (gated), blocked rows with reasons, tick on primary | F | keep; Merge row → one per allowed method, merges at once |
| `Open on GitHub` chip | B, E | keep (List gains it) |
| Why-line (`whyLine`, repo reasons) | F | keep, sub-line |
| Resolve line (live / pushed / stopped + session link) | F | keep, sub-line |
| Merge Confirm with method `Select` (`PrFoot` → `MergeConfirm`), Escape closes, one Confirm per page | D | **removed** (merge at once) |
| Outcome line (ok words, red server sentence verbatim) | F | keep for errors and non-merge writes; a merge's ok outcome → merged-in-place row |
| `updating…` mark (`UpdateMark`, `UPDATING_MS` re-read) | F | keep; Base cell `updating…`, main `Updating…` |
| Departed lines `#n <outcome text>` (`DEPARTED_KEEP = 3`; Cards card foot, Inbox/Matrix above list) | B, E | merges → receipts after the fold; other outcomes keep the plain line; List: both at the bottom of the table |
| `Can't read · repo — detail` lines, `<repo>: showing n of total` below list (`PrRepoNotes`) | F | keep |
| Busy state (`inFlight`) closes the menu, disables the split | D, E | keep; + `Merging…` label |
| Rail badge `needsYouCount` | — | keep exactly as today (three facts; drafts never count — `prLevel` makes them Quiet); not derived from List groups |
| Cards repo order (`groupRepos`: newest-touched first) | B | → stable, by name |
| Band/tracker `Sync now` (`POST /api/github/sweep`) | — | keep; the page's own Refresh uses the new `POST /api/prs/refresh` |

## 7. Left to the builder

- Exact cell words where B/E/F differ by a word; one function feeds both layouts.
- Fold minimum hold and the held-row snapshot (§4.3).
- Cards cell placement on narrow cards; List stacking under 700 px.
- How `POST /api/prs/refresh` forces and joins (a `force` option on `refreshNow`, or its own path) — the behaviour in §4.7 and test 15 is fixed.
- Test layout follows the repo's rules (`test/<feature>/` jest suites; the source guards that count symbols — grep `test/` for every hook/helper touched).
- The plan's last task is `/ui-verify` against these mock files, in the light theme, with live data and with fixtures for the states live data lacks.
