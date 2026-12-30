# Design analysis — the board's visual language

Sections 1–7 below are copied verbatim from ../claude-agents-dashboard/.claude/DESIGN.md at commit c179ca4 (2026-09-12) on 2026-09-15; they describe the reference design framework and not this application. Section 8, to follow, documents how this app applies them.

## 1. Typography

### Typeface
A single geometric-grotesque sans is used for everything — UI, labels and numerals. Characteristics visible in the screenshots: tall x-height, closed apertures, straight-cut terminals, circular `o`/`e`, single-story `a`, flat-sided `$`, tabular-feeling lining numerals, slightly condensed caps in the wordmark.

A geometric grotesque in the vein of the Aeonik / Neue Montreal class. Suggested substitutes, in preference order:

```
font-family: "General Sans", "Hanken Grotesk", "Plus Jakarta Sans", Helvetica, sans-serif;
```

No secondary/display face, no serif, no monospace. Numerals are set in the same face as text (not a separate mono) — set `font-variant-numeric: tabular-nums` on all figures and table columns.

### Weights in use
| Weight | Where |
|---|---|
| 400 Regular | body copy, secondary labels, table cells, axis labels |
| 500 Medium | nav items, buttons, card titles, legend labels, tab/chip labels |
| 600–700 Semibold/Bold | big money figures, wordmark, percentages in lists |

Only three weights; nothing lighter than 400, nothing heavier than 700.

### Type scale
| Role | Size | Weight | Line height | Tracking |
|---|---|---|---|---|
| Hero metric (`$12,450`) | 44 px | 700 | 1.05 | −0.02em |
| Large metric (`$15,000`, `$8,450`, `$15,780`) | 30 px | 700 | 1.1 | −0.02em |
| Gauge value (`75%`) | 28 px | 700 | 1.1 | −0.02em |
| Card title (`Monthly spending limit`, `Cost analysis`, `My card`) | 19–20 px | 500 | 1.3 | −0.01em |
| Wordmark | 20 px | 700 | 1 | +0.01em |
| Nav item | 16 px | 500 | 1.4 | 0 |
| Promo heading (`Upgrade to Pro!`) | 20 px | 700 | 1.25 | −0.01em |
| Body / list row (`Housing`, transaction name) | 14–15 px | 400 | 1.45 | 0 |
| Card subtitle (`Balance overview`, `Spending overview`) | 13 px | 400 | 1.4 | 0 |
| Legend, chip label (`7d`, `January`), button label | 13 px | 500 | 1.3 | 0 |
| Meta / axis / tooltip body / date under transaction | 12 px | 400 | 1.35 | 0 |
| Status micro-label (`Completed`, `Declined`), sub-caption (`Left to save 4 months`) | 11 px | 400 | 1.3 | 0 |
| Badge count (`19`) | 11 px | 500 | 1 | 0 |

Pattern: every card uses a **title + one-line subtitle** pair (19/500 over 13/400 grey), then the metric, then the visual. Deltas (`5.1% from last month`) mix two colors in one 12 px line: the number colored, the trailing words grey.

---

## 2. Color

### Neutrals / backgrounds
| Token | Value | Use |
|---|---|---|
| `--bg-page` | `#D9D9D9` | outer canvas behind the app shell (screenshot backdrop) |
| `--bg-app` | `#F4F4F3` | main content area behind the cards (very slightly warm grey) |
| `--bg-surface` | `#FFFFFF` | cards, sidebar, header controls, tooltip |
| `--bg-subtle` | `#F2F2F1` | sidebar active row, icon-button fill, chart track / empty bar |
| `--bg-track` | `#EDEDEC` | progress-bar and gauge remainders, placeholder bars |
| `--border` | `#EAEAE8` | card borders (1 px), divider rules, input outline |
| `--border-strong` | `#DCDCDA` | button outlines (`7d`, `January`, quick-action tiles) |
| `--ink-inverse` | `#111111` | Upgrade-now button fill, avatar/logo dot |

### Text
| Token | Value | Use |
|---|---|---|
| `--text-primary` | `#131313` | headings, metrics, nav items, list labels |
| `--text-secondary` | `#6E6E6E` | subtitles, axis labels, "from last month", table headers |
| `--text-tertiary` | `#A0A0A0` | placeholder ("Quick search"), limit ceiling `$10,000`, `Other` |
| `--text-on-dark` | `#FFFFFF` | Upgrade button, card-face text |

### Accent / data colors
The palette is a three-step warm-to-green ramp; green = positive, orange = spend, yellow = savings.

| Token | Value | Meaning |
|---|---|---|
| `--green-600` | `#5FA92C` | positive delta text, darkest ramp step |
| `--green-500` | `#7DC242` | primary accent green — debit card, filled progress, income bars |
| `--green-400` | `#9BD25C` | gauge mid, ramp step |
| `--green-200` | `#CDE8A8` | light ramp / decorative tiles |
| `--yellow-400` | `#F2E635` | Savings series, Food category |
| `--orange-400` | `#F5A15C` | Expenses series, Housing / Debt / Car / Travel bars |
| `--orange-300` | `#F9C79A` | decorative tiles, negative delta arrow |

Filled bars, the debit card and the gauge all carry a **fine 45° diagonal hatch** (≈2 px stripe, ~8% white over the fill) — the signature texture of the design. Empty/placeholder bars are flat `--bg-track` with no hatch.

Third-party logos in the transaction list keep their own colors on small rounded tiles; everything else stays inside the palette above.

---

## 3. Spacing

Base unit **4 px**; the layout runs on an 8 px rhythm.

| Token | Value | Use |
|---|---|---|
| `space-1` | 4 px | icon-to-label in dense rows, legend dot gap |
| `space-2` | 8 px | label-to-value, list row gap, chip padding-y |
| `space-3` | 12 px | title-to-subtitle block, inner row padding |
| `space-4` | 16 px | gap between cards in a row/column, nav item padding-x |
| `space-5` | 20 px | card inner padding (small cards) |
| `space-6` | 24 px | card inner padding (standard), app-area padding |
| `space-8` | 32 px | sidebar padding, header-to-first-card |

Measured specifics
- App shell inset from canvas: **≈40 px** all round; shell corner radius 24 px.
- Sidebar width **≈300 px**; content gutter left of cards **24 px**.
- Card grid gutter: **16 px** horizontal and vertical, consistently.
- Card padding: **24 px** on the large ones (balance chart, card widget, transaction history), **20 px** on the short tip/limit cards.
- Header row height **≈56 px**; search field height 48 px; icon buttons 48 × 48 px.
- Nav row height **≈44 px**, 8 px between rows, icon-label gap 12 px. Sub-nav (`History`, `Integration`, `Reports`) indented 36 px with a 1 px L-shaped tree rule.
- Section divider above `Learning center`: 1 px rule with 24 px space above and below.
- Title → subtitle: 4 px. Subtitle → metric: 12–16 px. Metric → chart: 20–24 px.
- List rows (categories, transactions): 26–28 px tall, ~10 px between.
- Quick-action tiles: 48 × 48 px, 12 px gap, label 8 px below.
- Quick-payment avatars: 44 × 44 px, 8 px gap.
- Progress bars: 10 px tall; segmented cost bar 10 px tall with 4 px gaps between segments.
- Spread bar (`ui/SpreadBar`, card scale): 4 px tall, three segments — done `--fill-progress`, in progress `--fill-live`, to do `--ink3` — with 2 px gaps and
  an optional 12 px `--ink3` caption under it; a zero segment is not drawn, and all three at zero draw nothing.

---

## 4. Radii

| Token | Value | Applied to |
|---|---|---|
| `radius-xs` | 4 px | bar-chart column caps, cost-analysis segments, legend swatches |
| `radius-sm` | 8 px | progress bars (pill-ish at 10 px height), small logo tiles |
| `radius-md` | 12 px | chips (`7d`, `January`), quick-action tiles, avatars, tooltip, badges on avatars |
| `radius-lg` | 16 px | cards, sidebar promo card, debit/credit card faces, search field, header icon buttons, Upgrade button, nav active row |
| `radius-xl` | 24 px | outer app shell |
| `radius-full` | 999 px | notification badge `19`, legend dots, avatar in header |

Nothing is fully square; the smallest radius anywhere is 4 px. Rounding scales with element size — a consistent ratio of roughly 1:8 (radius : shortest side) at the card level.

---

## 5. Elevation & strokes

- Cards sit on `--bg-app` with a **1 px `--border` stroke and no shadow** (or an imperceptible `0 1px 2px rgba(0,0,0,.03)`).
- Only two things float: the chart **tooltip** (`0 8px 24px rgba(0,0,0,.10)`, white, 12 px radius) and the **app shell** against the grey canvas (`0 24px 64px rgba(0,0,0,.10)`).
- Chart gridlines: 1 px `#EFEFEE`, horizontal only, no vertical lines, no axis line.
- Active nav is marked by a 3 px black bar flush to the left edge of the row plus the `--bg-subtle` fill — not by a color change in the text.
- Drop targets for widgets use a 1 px dashed `--border-strong` outline with 16 px radius.

---

## 6. Iconography

Outline icons, ~1.5 px stroke, 20 px box in nav and 20–22 px in tiles, rounded joins, `--text-primary` color. Chevrons and the `>` in `Read more` are 12–14 px. Icons never take accent color.

---

## 7. Reusable patterns

- **Metric card**: title (19/500) → subtitle (13/400 grey) → figure (30/700) → delta line (12 px, colored number + grey words) → visual.
- **Warn chip**: `Chip variant="warn"` (`.ui-chip-warn`), the chip base — 12 px radius, 13/500 label — in `.ui-pill-warn`'s amber tint and ink, for the `@ N`
  mention mark (§8.9.1, §8.9.7) so a thing that waits on you reads as the same amber the other "needs you" pills use.
- **Filter chip**: 13/500 label + chevron, 12 px radius, 1 px `--border-strong`, white fill, sits top-right of the card it filters.
- **Progress row**: name + `current / target` (target in grey), 10 px hatched bar over `--bg-track`, 11 px grey caption under.
- **Two-tone amount**: spent value in `--text-primary`, ceiling in `--text-tertiary`, same size — used for limits and goals alike.
- **Ramp encoding**: category order follows the orange → yellow → green ramp, so the segmented bar and the legend read as one object.

---

## 8. Applying this to the board

§8 is written new, not copied, for the same reason the dashboard's own §8 is: that section applies §1–7 to sessions, usage, analytics and management — pages this board does not have — and nothing in it draws a kanban column, an item card, a run, a stage track or a watchdog console. What follows is this app's own reading of §§2–6, in the dashboard's register: a number, the rule it sets, then the reason it was set. Two lessons the dashboard's own §8 carries apply to every subsection below, so they are stated once here rather than per subsection: nothing on `--board` uses `--strip-hi` as its only separator — on daylight the two sit two points apart and the element vanishes, which holds for a hover fill too: a control drawn on the board hovers to `--tile-hover` (§8.2) — and a raised control marks a state, never a button.

### 8.0 Shell and rail

The rail is the dashboard's own shipped rail, figure for figure, because the two apps sit in neighbouring tabs and a reader switching between them should see one sidebar rather than two that nearly agree. Until 2026-10-01 this board drew its own 280 px rail with 32/16 padding and an `--ink3` sub-nav, and the first side-by-side read the difference as a bug. Where the dashboard's shipped CSS departs from the spec/mock the two apps share, this board departs with it — recorded here so the next reader does not "correct" either app back to the mock's numbers without the other:

| | Spec / mock | This board | Why |
|---|---|---|---|
| Rail width | 300 px | **240 px**, 24 px above and below and 12 px at the sides, rows 4 px apart, painted `--frame` | the dashboard's shipped rail width (`.rail{flex:0 0 240px}`); this board was 280 px, and that 40 px was the most visible of the differences when switching tabs. The side padding is 12 px since the restyle (spec §4.9) because a row is now a card with a padding of its own. The paper moved with the rows: the rail is grey so the white open row reads as a card on it (decision 63). Since 2026-11-06 the rail and `.maincol` share `--frame`, a step darker than `--board`, so the well is one lighter sheet set into the frame rather than the rail's own grey under a white strip |
| Nav row height | 44 px | **40 px** at least (44 px on the phone menu), around a 28 px `GlyphTile`, 13/500 | the shell mock's row (spec §4.9): a tile and a label rather than an icon and a label. The mock's full 44 px is kept for the phone menu, where the row is a thumb target rather than a pointer one |
| Sub-nav indent | 36 px (the icon's right edge) | **38 px** in from the row's edge: 28 px rows at 12.5/400 `--ink2`, the open page a white `--strip` row at 600 `--ink` | the shell mock's. The white row replaces the old 24 px stem and 12 px tick, so there is no stem to hang from an icon's centreline and the tree is simply indented past the tile; a phone sub-row floors at 40 px. Resting rows beside an `--ink` one would still read as disabled, so the open page is told apart by weight, ink and the white ground together |

The wordmark is a 28 px ink `GlyphTile` (the grid glyph) beside a prompt, in the one face (§1 — no mono): `backlog manager` at 14/700 (`-.01em`) ending in a 7 ×
14 `--green-solid` cursor (1 px radius) 6 px from the word, over an 11/400 uppercase `.rail-kicker` (`.16em` tracking, `--ink3`) that reads `this machine`, 4 px
under it. It was the dashboard's prompt cursor (design handoff "1h") — a `BACKLOG` kicker over a 22/600 `› manager▌` — until the shell restyle (spec §4.9) took
the mock's tile and one-line prompt, and the sub-line now says whose board this is. The cursor is the one part that moves: it blinks (`steps(1)` over 1.06 s) while a run on this machine is working — `runsWorking` (`client/src/lib/run-pulse.ts`): a `starting` entry, or a local run that is `running` and not crashed, never a paused or a remote one — and stands solid otherwise (and before the first answer). It is a hint and never the record; The Runs page says it in words. `App` reads it from the shell's one runs poll (`OrchestratorRunsProvider`, `useOrchestratorRunsContext().working`), which is `undefined` until the first answer lands and survives a view change. The `<h1>` is named `Backlog Manager` by `aria-label` and its drawn parts are `aria-hidden`. In the phone bar the brand loses its padding and the kicker stays at 11 px — guard 3's floor. Every `<button>` in the rail draws Hanken Grotesk because of one reset rule — `button, input, select, textarea { font-family: inherit; font-variant-numeric: inherit }` — which design guard 2 pins: without it the UA's own `font` shorthand drew every rail row and every card chip in Arial, and that, more than any figure in this table, is why the two rails once looked different.

A row is a 28 px `GlyphTile` and a 13/500 label 10 px apart, with 6 px of padding, a 10 px radius and 40 px at least. At rest the tile is neutral and the label
`--ink2`. The open row is white — `--strip` paper with a faint `--ink` 8 % lift — on the grey `--frame` rail, its tile gone `ink` and its label `--ink` at 600,
so the open section is the one white card in the rail and never a colour change in the label alone (§5). Hover darkens the label and nothing else; the white
fill stays reserved for the open row, so a hovered row and a selected row read as two different things rather than one filled twice. A tile names its section;
the one thing it shows of state is the ink tone of the open row (§6).

The sub-nav tree is drawn only for the open section, as quiet 28 px rows, the open page a white row like the section's own. Runs gets the first one this board
has, History, Watchdog, Ticks and Settings (§8.4) — the same choice `RUNS_MODE_KEY` (`client/src/lib/runs-mode.ts`) already persists and guards, whose segmented control
is replaced by the tree at every width, not only above the phone breakpoint. Settings' General and Dashboards (§8.6), Jira's Board, Sessions, Mentions and
Setup (§8.9) — four fixed rows, none for the ticket page, whose key lives in the address bar (jira-ticket-url spec) — Files' Board and Archive and GitHub's
Board, Archive and Settings (§8.3, §8.5, §8.6) follow Runs' tree, one `RailTree` drawing all five, and each tree is its section's page switch — Settings' is the
one with a second, in the page's own band (§8.6; spec §3 overrides the old "the rail is the only switch" rule for that page alone).

Since the source-sections change the rail lists five sections — Files, GitHub, Jira, Runs, Settings, in `SECTIONS` order — and draws three of them only when they have something to show: Files and GitHub while a registered project has that source, Jira while `GET /api/jira` says the site is configured (each also while a section the reader chose is being held for its answer; §8.9 for Jira). A machine without Jira credentials or without a GitHub project sees only the rows it can fill, and nothing in the rail moves to make room for an absent one. A load with no stored section, or one that stored the old root Board or Archive, paints the section's loading shape and no source row until the projects answer settles where it lands, so a files-only machine never flashes a GitHub row and board.

**The counts** (restyle spec §4.9, per page since the rail pending-counts spec, `docs/superpowers/specs/2026-11-16-rail-pending-counts-design.md`; they
replace the Needs-you disc of Jira sessions spec §7.4, C4) are one `Pill` each — on a tree's sub-row, for the page that holds the items, and on the section's
top row as their sum — and nowhere else. `railCounts` (`lib/rail-counts.ts`) is their one home: a map section → page → `{ n, tone, label, onOpen? }` holding an
entry only while its number is above zero, so a new count is one entry there and no rail markup. Four today. **GitHub › PRs**: every open PR the PRs page
lists (`openPrCount`, the same `N` as the band's `N open in M repos`), read from the shell's one `PullRequestsProvider` so it is true on every section.
**Runs › History**: the live runs, running and paused, local and remote, from the shell's one `OrchestratorRunsProvider`. **Jira › Sessions**: the sessions
that need you — plan, permission, reply and answer, across every linked ticket, each session once. **Jira › Mentions** (§8.9.7): the tickets whose open
mentions still wait on you, read from the status payload's `mentions` summary — tickets, not comments, because the rail asks how many threads owe an answer.
The tone: amber (`warn`) when the count includes something waiting on the reader, grey (`neutral`) when it is only a quantity — PRs amber while any PR ranks
Needs you (`needsYouCount`), History grey, Sessions and Mentions amber.
The top row draws `sectionTotal`: the sum of its section's entries, amber if any is, named by their labels joined with `; ` in tree order. `.rail-count` hangs
over the row's right end, 10 px in and vertically centred: every top row's button and its count share one `.rail-group`, the count's positioning parent, with
the open tree outside it so the count centres on the row alone, and each tree item is a `.rail-group` of its own holding the full-width `.rail-sublink` and its
pill. An entry with `onOpen` (Jira › Sessions and Jira › Mentions) draws a real `<button>` beside the row's (a button in a button is invalid) — the row
opens the page, Sessions' count opens the Sessions page (§8.9.1) filtered to Needs you with All tickets, Mentions' opens the Mentions page (§8.9.7) — and every
other pill is a plain `role="img"` span that lets the click through to its row; a top row's pill is that button only while its section has exactly one entry
and that entry has `onOpen`. No pill is announced twice: while a section's tree is drawn (open at desktop width, always below 700 px) its top-row pill is an
`aria-hidden` span and only the sub-rows carry names and buttons. Each is named in words (`5 open PRs, 2 need you`, `1 live run`, `3 sessions need you`, `2
tickets mention you` — `1 ticket mentions you` for one). Zero draws no element, not an empty pill, on a top row and a sub-row alike; while the dashboard is
unreachable Jira's keeps the last count rather than showing a false zero.

**The foot.** `.rail-foot`, sunk to the rail's bottom by `margin: auto 0 0`, is a `--strip` card with a hairline border and a 12 px radius holding the version
chip (§8.10) and, at its right, `.rail-api`: an 8 px dot — `--green-solid`, or `--red` when the server is unreachable — and `API connected` or `API unreachable`
at 11 px `--ink3`, from the shell's health read (`App`'s `api`; `null` draws nothing). The card is drawn only while it has either, and in the phone menu it is
the last row, 12 px under the rows.

Settings sits under a 1 px rule with 24 px of air either side: it is about the board, the rows above it — up to four: Files, GitHub, Jira, Runs — are about the work. `.main` sits on `--board` with a 24 px top-left radius — the one corner the rail and the shell strip meet — and no top margin: the strip above it is the gap. The rail and the strip are one `--frame` surface, so the corner is drawn against the frame on both sides.

Below 700 px the rail becomes a top bar, wordmark left and ☰ right, with every tree standing open so a sub-view is a tap away rather than behind an accordion. The bar hides on a downward scroll and returns on the first upward one, and stays pinned while the menu is open, because the menu hangs off it.

**Shell strip.** Right of the rail, `.maincol` stacks a 50 px `.topstrip` over the well on `--frame`, the rail's own token: rail and strip are one frame round the well, and the well's 24 px top-left curve is drawn against it. Decision 63
made the strip `--strip` while the rail was `--board`, and the well — the rail's own grey — met a white band at its corner, which read as a notch (user review,
2026-11-06; three variants shot over the live Settings page, the darker frame picked) (a top margin on `.main` drew it grey on grey, because `body` is `--board` too, and
`body` stays so). On the phone `.maincol` is `display: contents`. The strip's height, the well's gap and what `.runs-board` subtracts to fill the viewport are
one token, `--main-gap` (50 px, `0px` on the phone), and design guard 9 pins it. The strip holds what is true of the machine wherever you stand — the
dashboard's rule for its account header — which today is up to two things, right-aligned and 8 px apart: the GitHub status pill and, after it, the Jira one
(§8.9.4), each drawn only while its service is set up; with neither the strip is drawn empty at full height, so the well's top edge never moves.

**The status pills** (restyle spec §4.9a; the Shell mock's top right) are `TrackerChip` for GitHub and `JiraChip` for Jira, one `StatusPill` each: a 28 px chip
of a 7 px dot in the service's tone, the word `GitHub` or `Jira` and, when there is one, how long ago the newest repo or board was polled, inside a bare
`<button>` (`.tracker-chip`) that draws nothing of its own and only lifts the pill's fill to `--hairline` while hovered or open. The tone is `serviceTone`
(`lib/service-status.ts`): green on time, amber late, red down, grey before the first answer. What the old chip drew as numbers — the login, a `POLL` countdown,
an `API` meter, a 36 px `.acct` pill with an avatar and a caret — is gone from the strip, because a poll age and an API budget are things you look up and not
things you glance at; they moved into the popover. The button's accessible name is `GitHub: on time|late|down`, or for a grey pill
`sync off` or `not polled yet` (`serviceWord`, #884; Jira's pill has two more, §8.9.4), without the age: `pollAge` prints whole seconds
under a minute and a name that changes is re-announced (#230), so the age is visible only.

The popover is `Popover` (§8.7) at 330 px (`--strip`, a hairline border, 12 px radius, 16 px padding, 8 px below the pill, the small `0 8px 24px` lift rather
than the dialogs' `0 24px 64px`). It is no longer "a reading with no links and no buttons" — spec §3 overrides that rule, and it carries three kinds of control,
none a section or Settings-page switch of its own. The head (`ServiceHead`, shared by both pills so they cannot disagree about where focus lands) is an initials
disc, the login (or `no token`), `● connected · github.com` and `Sync now`, a 28 px outline `Chip` that posts `POST /api/github/sweep` for every repo through
`useSweep`, is disabled while a sweep is out and carries its reason as a title when it cannot work (no token, a 409's sentence), and takes focus on open; under
it two figures on `--strip-hi` tiles, `Last sweep` and `Rate limit` (`N of M · resets HH:MM`); the `● connected · site` line wraps under the name rather
than clipping under `Sync now`. Then one row per connected repo — its name over `owner/repo`, `polled 12 s ago`
(`syncing…` while its own sweep is out, `· sync off` for an off repo), the access sentence in `--red` when it is not `ok` — with a sync icon at its right (`Sync
<repo>`, `POST /api/github/sweep { repo }`, disabled for an `off` repo). Last, one link, `GitHub page ↗`, which is `onOpenSettings`: the shell's pair, `App`
setting the section and its page together, never a switch of the popover's own. With no token the rows give way to the `BM_GITHUB_TOKEN` note. The sweep's state
lives in the pill and not in the popover, which unmounts on close, so a sweep still out when it is reopened still reads `syncing…`. Jira's `Sync now` is
site-wide where the spec drew a per-board one — a spec §5 deviation, set out in §8.9.4.

Below 700 px the strip is not drawn and the pills sit in the rail bar between the wordmark and ☰ — one element in one home, chosen by `useNarrow` in JS. There
they drop their age (`.rail-bar .tracker-chip > span > span:nth-child(3)`) and nothing else (#229): at 375 px the bar's 351 px content box holds the brand (88),
☰ (36) and two gaps, which leaves ~211 for two pills that measure ~215 with their ages, and every item but ☰ is `flex: none`, so the deficit would land on ☰ —
the phone's only section switch — and push it past `.rail`'s `overflow-x: hidden`. The dot keeps the tone, the button's name and the popover still carry the
age, and a lone pill is outside the rule only in that it would fit.

Every disclosure mark is the one `Chevron` (`client/src/components/ui/Chevron.tsx`) — a stroked SVG in `currentColor`, 11 px here (the dashboard's is 9), `dir` `down`, `up` or `right` as rotations of one path, the 160 ms turn off under `prefers-reduced-motion`. Today that is the split buttons' and pickers' carets and the dispatch control's mark; `test/guards/chevrons.test.ts` fails any component or `content:` rule that draws a text triangle (`▸ ▾ ▴ ◂ ▶ ▼`) instead.

### 8.1 Type

| Role | Size / weight | Where |
|---|---|---|
| Page and card title | 19/500, −.01em, 1.3 | band titles, sheet titles, the Runs detail sheet's project |
| Large metric | 30/700, −.02em, 1.1 | figure strip values |
| Row name | 15/500 | column header names |
| Card title | 14/500, 1.35 | item card title, Runs list row project (Live and History), stage track item title |
| Subtitle / hint | 13/400 | band subtitle, sheet subtitle, figure label, control label |
| Body, chip and button label | 13 (500 on buttons) | filter chips, controls |
| Meta / axis / caption | 12/400 | `id · date`, project name beside its dot, stage durations, table time column |
| Pill, badge, status | 11/500 | count pills, markers, mode pill, stage word on the live strip |

11 px is the floor beneath all of these; nothing on the board goes smaller.

Hanken Grotesk is the one face — self-hosted via `@fontsource/hanken-grotesk`, weights 400, 500, 600 and 700 imported in `client/src/main.tsx` — rather than linked the way the dashboard's own foundation links Google Fonts. That is the one place this section departs from the dashboard's: the served build's CSP is `default-src 'self'` with no `font-src`, `style-src` is pinned exactly by `test/server/csp.test.ts`, and the tailnet/phone use case this board is built for wants no third-party fetch at all.

`--mono` and `--display` are deleted from `theme.css`, not aliased to `--font` — an alias would let a stale `var(--mono)` left behind by the redesign keep quietly resolving to Plex. Deleting it means the same rule instead falls back to the inherited face, which is the failure this board wants to surface rather than hide. `code, kbd, samp, pre { font-family: inherit }` removes the UA's own monospace default for the same reason, so a code span is marked by its fill and ink alone, and `body` carries `font-variant-numeric: tabular-nums` so figures line up wherever they appear. `text-transform: uppercase` survives on `.rail-kicker` alone.

Three faces — Barlow, Barlow Condensed and IBM Plex Mono — left behind 80 `--mono` uses, 14 `--display` uses and 31 `text-transform: uppercase` rules in `client/src/styles.css`, and 124 of that file's 130 `font-size` declarations sat at 12.5 px or smaller. `task-36` cleared all of them: the two tokens and the uppercasing are gone outright (`test/guards/design-guards.test.ts`'s guards 1 and 4 hold them there), and every size below the 11 px floor was raised to the role this table gives it. The sizes at or above 11 px that the table does not name by element were left where they were, because each sits on a surface tasks 2–5 redraw and the primitives those tasks compose carry the full table already.

### 8.2 Tokens and themes

`shared/theme.css` keeps its vocabulary; daylight's values are rewritten to the reference palette, the same values the dashboard's own daylight block already carries:

| Token(s) | Daylight |
|---|---|
| `--board` / `--steel` / `--strip` / `--strip-hi` | `#f4f4f3` / `#ededec` / `#ffffff` / `#f2f2f1` |
| `--tile-hover` | `#e8e8e6` |
| `--card-hover` / `--card-hover-steel` | `var(--steel)` / `#f6f6f5` — a board card's hover fill on `--board`, and inside a `--steel` column (`.board-col[data-ground]` re-points the first at the second); both `--strip-hi` on the dark palettes |
| `--frame` | `#e8e8e6` — the rail and the shell strip; on the dark palettes a step darker than their `--board` (`test/guards/daylight-contrast.test.ts` holds it ≥ 1.04:1 off the board and on the dark side of it) |
| `--edge` / `--hairline` / `--hairline2` | `rgba(0,0,0,.03)` / `#eaeae8` / `#dcdcda` |
| `--ink` / `--ink2` / `--ink3` | `#131313` / `#525252` / `#6b6b6b` |
| `--green` / `--amber` / `--mustard` / `--cyan` / `--red` / `--magenta` | `#38631a` / `#c4761f` / `#5f530b` / `#306c0f` / `#b03b28` / `#6b52a8` |
| `--green-solid` / `--amber-solid` / `--amber-text` / `--amber-ink` / `--live-ink` | `#7dc242` / `#c4761f` / `var(--ink)` / `#8a5214` / `var(--amber-ink)` |
| `--on-accent` / `--scrim` / `--shadow` / `--shadow2` | `#ffffff` / `rgba(19,19,19,.28)` / `rgba(0,0,0,.06)` / `rgba(0,0,0,.1)` |

Every token set as text holds WCAG AA (4.5:1) on all four surfaces, and that is why several values are not the reference palette's. The palette's own `#6e6e6e` / `#a0a0a0` greys and the first daylight status hues — `--green` `#5fa92c` (`--green-600`), `--amber` `#c4761f`, `--mustard` `#9a8712`, `--cyan` `#3f8f14` — measured 2.6–4.35:1 on paper; the values above are the dashboard's AA set, and `test/guards/daylight-contrast.test.ts` recomputes every pair from `shared/theme.css`, the tint sites read off `styles.css` at their own percentage and surface. A second case reads off `styles.css` every token a rule actually sets a word in and holds it to the same line, so a word set in a fill or a mark goes red the day it lands; a rule whose `background` paints something is measured against that ground instead — reverse type on a one-token fill by a third case, words on a tint by the tint case — while `background: none` or `transparent` spares nothing; it spares only a ground it cannot compute (a gradient), the `●` dots and the wordmark's caret (marks drawn as glyphs, closed by selector), and the `--proj-N` identity hues, which are not status colours.

`--tile-hover` is the hover fill of a control drawn straight on `--board`: the Board band's run and plan-review chips, and every `Chip` and `Segmented` a `Band` holds. On the four dark themes it is `--strip-hi`'s own value, lighter than the paper, so the control lifts; on daylight `--strip-hi` sits between the white paper and the grey board, 1.02:1 against the board, and a hovered chip looked transparent, so daylight takes a grey a step below the board. `--strip-hi` keeps every job it has on paper — the rail's active row, popover rows, pressed chips. The shared primitives reach it through a context token, `--hover-fill`: `--strip-hi` on `:root`, re-pointed at `--tile-hover` by `.ui-band` and back by `.ui-popover`, because a `.ui-band .ui-chip:hover` rule would out-specify the chip's own disabled and ink hovers. `test/guards/daylight-contrast.test.ts` holds a hovered control at least as far from the board as a resting one, on every palette.

Marks and text part ways here, under the dashboard's names, so the two repos keep one vocabulary. A status hue is both the ink a word is set in and the fill of a dot, meter, bar or border; on the dark themes one bright value does both, but on paper no green or amber light enough to look like itself clears 4.5:1 as text. So `--green` is the text and `--green-solid` the mark (`--green-500`, the same value as `--fill-progress` — two tokens because they answer different questions; it is 2.2:1 on `--strip`, and every green mark the board draws has its word beside it). Amber's mark is `--amber-solid`, the bright `#c4761f`, 3:1 on every surface a mark sits on. Amber text has no value that is both AA and amber-looking on white, so it takes one of two tokens by what is around it: `--amber-text`, the plain ink, where a neighbouring amber mark or pill already says "warning" (the crashed Live row's line under its `⚠ crashed` pill, the Watchdog card's line holding its attempt pips); `--amber-ink`, a brown `#8a5214`, where the word must carry the hue itself — on an amber tint (the warn pill, the stage chip, the notes and flags) and wherever nothing amber stands beside it (markers, the status word, sheet errors, the degraded-scan line). `--mustard` and `--cyan` stay single tokens, dark enough as text to serve as marks too. The live and paused status words — `running`, `paused`, the Watchdog feed's live kind — read `--live-ink`, `--fill-live`'s text twin: they were set in the fill itself, 2.07:1 on `--strip`, until the branch that made daylight the default. Daylight points it at `--amber-ink` rather than a new brown, so `running` and `aborted` share a colour here exactly as they already do on every dark theme, and the word tells them apart.

On the four dark themes each new token is derived, never declared: a `:root` block in `shared/theme.css`, placed above the daylight block so daylight overrides it, sets `--green-solid` to `var(--green)`, the three amber tokens to `var(--amber)` and `--live-ink` to `var(--fill-live)` — so every dark theme computes exactly what it did before the split. The board's tints keep their own mix per site (6–14 % over `--strip` or `--steel`) rather than a `--X-tint` token per hue as the dashboard has, because one token per hue would move every dark theme's pill fill; each site only mixes the mark token of its hue. `client/src/styles.css` reads bare `var(--amber)` nowhere.

Two tokens are new, added to every theme block, because the design draws two things in the ramp's bright fills and the palette otherwise has no fill that is not also a text colour:

| Token | Meaning | Daylight | Dark themes |
|---|---|---|---|
| `--fill-live` | the card's live strip, the current stage node, the "you are here" bar | `#F5A15C` (`--orange-400`, §2) | `var(--amber)` |
| `--fill-progress` | filled progress, a reached stage node | `#7DC242` (`--green-500`, §2) | `var(--green)` |
| `--on-fill` | ink ON either of those two fills | `var(--ink)` | `var(--on-accent)` |

`--on-fill` is `task-37`'s, added when the card's live strip first set type on one of those fills: `--ink` is right on daylight (`#131313` on `#F5A15C`, 7.3:1) and wrong on the four dark themes, where it is near-white against a bright amber — 1.4:1 on midnight at 11 px. `--on-accent` fails the other way, because on daylight the accents are dark and so that token is white. So the third token is the dark end of whichever palette declares it, and §8.3's "11/500 `--ink` text" is read through it.

Each dark theme block declares its own `var(--amber)` / `var(--green)` line for these rather than sharing one rule across all four, the same way every other ramp token is themed per block. Beyond these two lines, the four dark theme blocks are otherwise unchanged as overrides — no other dark-theme rule in this section is touched.

`.hatch` is one utility rule over any fill: `repeating-linear-gradient(45deg, rgba(255,255,255,.30) 0 1px, transparent 1px 4px)`.

The four column dots read the design's category ramp left to right — refactors `--amber`, ideas `--mustard`, bugs `--red`, tasks `--green` — replacing today's magenta/mustard/red/cyan ticks. The refactors tick is `--magenta`'s last *column* job, but not its last job: the capture dispatch control still reads it. That was four of the token's five uses in the stylesheet — `.dispatch-tab.capture` and `.dispatch-chip.capture`, base and hover — against the tick's one; `task-37` collapsed the control's two shapes into one `Chip` whose action tone paints the WORD, so the four became `.dispatch-word.capture` alone and the tick survived on Archive's own column header until `task-39` put that surface on `BoardColumn` too, which left `.dispatch-word.capture` as the token's one remaining reader. The dispatch chip keeps its three action tones exactly as coded, unchanged by this redesign: groom `--mustard`, execute `--cyan`, capture `--magenta`. Ideas now sharing mustard with the groom chip costs nothing — a column dot and a card's own control are never read as the same object.

The project-hue rule carries over unchanged: one 8 px dot, on the card and on the modal's facts column, never on text — the project name sits in `--ink2` beside it. The eight `--proj-N` sets are themselves untouched; the dot is applied by class, never a `style` attribute, so a theme swap recolours it for free.

The one-home rule for primitives (the design spec's §12.1) applies to every pattern this section draws that more than one surface uses: each is one component in `client/src/components/ui/`, owning one class family in `styles.css`, so two surfaces can never restate — or quietly disagree about — the same look. `.claude/rules/board.md` carries this rule, and the spec's §12 table is the pointer for which primitive owns which pattern.

### 8.3 Board

Cards in columns — `01-board-shape.html`, option A: today's kanban, redrawn at this scale, `BoardColumn` composing the column and `ItemCard` the card. Rejected: each column as one sheet with hairline rows (~35 % less height, but the header grows a subtitle and the card stops being a card), and one ledger grouped by type (the densest read, but it loses the four-column scan).

**One board per source.** Files › Board and GitHub › Board are one `BoardView` cut to their source's projects; nothing about a card, a column or the band changes between them. A project keeps its hue on either page, because the hues are assigned over the whole registry rather than the page's slice, and the index's unreadable-file warnings draw on Files alone — an error names a file, not a project, and Files is the source that owns the unreadable projects.

**The band.** `Band` carries the 19/500 title and no count line under it. The title names the scope — `All projects`, or the picked project's name once one is picked, because the picker is behind a popover and nothing else on the band would say which project the board shows — and the columns' own counts say how many. Then right-aligned a 36 px search field (12 px radius, `--hairline` stroke), the filter track and Orchestrate. The track is `FilterBar`, the dashboard's toolbar shape: one recessed `--hairline2` ground (12 px radius, 3 px padding) holding a 34 × 30 funnel button, a 1 × 18 px `--ink3` divider at 45 %, the 13 px `--ink2` reading `Sort: Created (desc)` with its key in `--ink` 500, and a sort button — 18 px outline icons at a 1.5 px stroke; below 700 px the reading goes and the two icons stay. The funnel is raised (`--strip`, `0 1px 2px var(--shadow)`) only while a filter is set, with a 16 px `--ink` count badge at 11 px — §8's rule that a raised control marks a state, the state here being "something is hidden". Each button opens a 300 px `Popover` (§8.7) hanging from the track's right edge, one at a time; a pick does not close it. **Filters** is a header with `Clear all` (inert while nothing is set; it resets project, status, max points and the plan-review toggle, never the search or the sort), then `Project` with the hint `· one at a time — Orchestrate needs one` over pick chips — `All projects`, then each registered project with its hue `Dot` — `Status` over a full-width four-way `Segmented pill`: `Open`, `In progress`, `Done`, `All` — `Max points`, with the hint `· hides items with no score`, over a seven-way one, `Any` `1` `2` `3` `5` `8` `13`, whose options drop their side padding to fit (5 shows 5 and below; mock `2026-12-26-card-points-mockups/filter.jpg`) — and `Plan review` over one `Awaiting review` pick chip, a toggle that composes with the others rather than a fifth pill, which the panel's width has no room for. **Sort by** is three rows — `Created`, `Name`, `Project`, each with an 11 px `--ink3` hint and a tick on the chosen one — a rule, an `Ascending` / `Descending` `Segmented pill`, and the 11 px foot line `Live cards and items waiting on you always sort first, whatever the order.` A picked chip is `Chip size={28} pressed`, `Chip`'s own pressed look (`--strip-hi` under an `--ink3` stroke), and deliberately not the ink fill the dashboard and the mock gave it: Orchestrate is the page's one ink chip, and an ink pick in a panel hanging just under it would be a second. Orchestrate (`variant: ink`, `--ink` fill, `--strip` text) follows the track; a run does not hide it, because its sheet can still groom (§8.7). The band carries no tracker reading: the per-repo `polled … ago` lines it printed from task-45 moved into the shell strip's chip (§8.0), which is on every section rather than this one.

**The plan-review chip.** `PlanReviewChip` (#367) sits right-aligned in the band before the search field, and since #387 is a control — a button (32 px, 10 px padding, 8 px gap) with the `--tile-hover` hover fill and the `›` mark as its affordance, because a click flips the Board's `Awaiting review` filter (on when off, off when on, the project scope left as it is). It is `aria-pressed` while that filter is on and then holds the hover fill, so "on" reads with the pointer elsewhere; the Filters panel's `Awaiting review` chip is the same state. An 8 px `Dot` in the `paused` tone while any project in scope sits at its tick's `--max-plans` cap — work is waiting on a person, the reading a paused run gives — and toneless otherwise; then 12/500 text: scoped to one project `2/3 plans awaiting review`, plus ` · tick blocked` at the cap, or the bare count before any tick has recorded its caps; across all projects the summed count plus ` · tick blocked in <name>, <name>`. Its `title` lists every project in scope as `<name>: N/cap`. Absent when nothing carries the mark: a chip reading `0 plans` is a permanent invitation to look at nothing. The arithmetic is `lib/plan-review.ts`'s; the caps come from `GET /api/ticks`' `lastDecide`, read without a poll (`useTicks({ live: false })`).

**The groom lines.** `GroomGroupLines` draws one row per groom group between the band and the columns, 10 px apart, and nothing when there is none. A row is a card in ground and radius (`--strip`, 12 px), because it stands for a set of them: at least 48 px high, 13 px `--ink2` text whose first phrase is 600 in `--ink`, the controls 28 px chips at the right, wrapping under the text on a phone. The text is `Grooming 11 · 4 done · 1 in progress · 6 queued`, a part that is 0 left out, `Groomed 11 · 9 done · 2 left, they need your answer` once the session ended, ` · may have started` after a launch nobody answered for, ` · Pro is no longer configured` when its machine left Settings, and `Groom of 11 · no sign of a session` when nothing ever came of one. On a board showing every project the row starts with the project's `Dot` and name. A running group has `open session` and `stop` (outline), whose question is `ui/Confirm` drawn inline; an ended one has `open session` and `dismiss` (flat), then `Answer and finish`, its one ink chip, with the more-than-8 warning in `--amber-ink` before it. An ended files group names the command that clears each stamp it left on a 12 px `--ink3` line under the text. Mock: `2026-12-29-multi-groom-mockups/board-group-lines.jpg`.

**Columns.** `repeat(4, minmax(0, 1fr))` at 16 px gaps: two columns under 1100 px, one under 700 px, the steps explicit rather than a fluid `auto-fit`. Each `BoardColumn` header is an 8 px ramp `Dot` (§8.2's four column hues), the name at 15/500, then a `Pill` (`tone: neutral`) sized 22×20 at 11/500 on `--strip-hi`, pushed right. No rule is drawn under the header — the cards' own ground gap is the only separation. Each column sits on its own `--steel` ground (radius 16, 12 px padding, the header inside it; the `ground` prop, `.board-col[data-ground]` — user override of restyle spec §4.3, 2026-11-06, which gave the ground to Jira alone), cards white on it; Archive's columns pass no `ground`, because its sticky `.archive-month` paints `--board` and would read as a white band across it. The grid stretches its items and the board fills the well down to its foot (`.board > .board-columns { flex: 1 }`), so every column is one height and an empty one is a full-height ground with its head, never a strip.

**The card.** `ItemCard` is `--strip`, 12 px radius, no stroke and no shadow. Hover fills it with `--card-hover` — `--strip-hi` on the dark themes, so the card lifts. On daylight it is `--steel` on the bare board, a step darker than the board (anything between white paper and the board dissolves the card into the page, and `--tile-hover` would drop `--ink3` below 4.5:1), and `#f6f6f5` inside a `--steel` column, halfway between paper and column. The Jira board's `JiraCard` and the archive compose `.board-card`, so they hover the same way. Face padding is 14/16/12 with a 10 px internal gap.

- Title 14/500, 1.35, wraps.
- Foot row: an 8 px `Dot` in `--proj-N` plus the project name at 12/400 `--ink2`, ellipsised, then `id · date` at 12/400 `--ink3` pushed right, `flex: none`.
- Marker row, drawn whenever a marker applies or dispatch is available (below): `Marker` renders the item's score first, `1 point` / `5 points` in `--ink2`, so scores start at one x down a column (mock `2026-12-26-card-points-mockups/compare.jpg`, option A; rejected: a pill at the title's right edge, which narrows every scored title and reads like the column's count, and six size bars, a new graphic on every card) and nothing at all for an item nobody scored; then `groomed` in `--green`, `chore`/`debt` in `--ink3`, `done` in `--ink3`, `stale` in `--amber-ink`, and — when the work is on another machine — `running on <machine>` or `Starting on <machine>` in `--ink3`, a place and not a warning, all 11/500 — the same words, the same tokens, §7's size.
- The live strip: 24 px across the card's top edge, `--fill-live` with the `.hatch` utility (§8.2), 11/500 `--ink` text — the stage word left (`grooming`, `executing`, `in progress`, or an orchestrator stage through `needs-answers`/`parked`), the elapsed reading right. The hand-session set is `progressLabel`'s own three words (`client/src/lib/item-progress.ts:39-43`), not spec §3.4's example list, which names `reviewing` beside them — that word is a `RunStage` (`shared/types.ts`), not a `phase` one, so this section keeps the two axes apart rather than repeat the spec's mixed list. One fill covers both a hand session and an orchestrator stage; the word alone carries the distinction, and the second tone the strip used to switch between is gone, because this design marks state by ink, never by accent (§5).
- The stale claim strip (#227), on a tracker card whose claim's heartbeat is past `CLAIM_STALE_MS`: the live strip's band with the stale queued band's paint — `--ink2` on `--hairline2`, no `.hatch` — reading `stale · no heartbeat <age> · <host>`, the host clause dropped when the claim recorded none, and nothing on the right, because the age is in the words. Muted rather than amber because nobody is on the card, and dimmed rather than warning-inked because an abandoned claim is a fact the item modal's Release claim acts on, not an alarm. The card sorts with idle work and is out of "In progress", but stays on the Board, where that control is.
- The held band, on a tracker card a run stopped for a person (`BacklogItem.hold`): the live strip's own band — 24 px, `--card-pad-x`, 11/500 — in `--amber-ink` on `--amber-solid` mixed 14% into `--strip`, no `.hatch`, reading `needs you · parked 2d ago · <machine>` or `needs you · has questions · 2d ago`, the machine only when it is a configured one that is not this, and titled with the run's reason. Amber because it waits for the reader and nothing else will move it, and pale and unhatched because nobody is working on it: the full hatched fill keeps that one meaning. It sorts level with a live run's blocked item, stays out of "In progress", and never leaves for the Archive.
- The queued band, on a tracker card carrying `orchestrator:queued`: the live strip's own band — 24 px, `--card-pad-x`, 11/500, word left — as an ink band — `--ink2` fill, `--strip` text, no `.hatch` — reading `queued` while a live run holds the project, or `queued · stale` stepped back to `--ink2` on `--hairline2` (titled with the way out) when none does; the right half is empty, because the label carries no stamp to age. It moved up from the marker row, where one plain word got lost among the others. Inverted ink rather than a lighter surface, because daylight's `--strip-hi` (#f2f2f1) vanished against the white card; neutral rather than `--fill-live`, because the hatched amber says somebody is on this now and the label is a plan, never a claim. The bands never stack, and one is drawn, in this order: the live strip, the stale claim, the held band, the queued band (`heldStripFor`, `queuedStripFor`) — so a claimed item reads `executing` even during the poll its label takes to clear, and a queued card does not rank as live work. An item a groom group has not reached yet wears the same band reading `queued for groom`, under the orchestrator's own when both hold it, and its dispatch chip is disabled with the reason. When another machine's session has it queued the band says where, `queued for groom · on Pro`, a machine Settings does not name leaving the bare words; the clause is cut with an ellipsis before the band grows.
- The dispatch chip: the control `CLAUDE.md`'s invariants name `DispatchButton`, composing `Chip` at 28 px, sits at the right end of the marker row. It is **always drawn** whenever the environment allows dispatch at all — **never hover-revealed** — because a disabled control a user can click to re-ask its status (bug-13) has to be visible to be clicked, and this design marks nothing by hover. The marker row therefore renders whenever dispatch is available, markers or not; its three disabled blocks and the re-ask click are unchanged. Its **fourth reading** (#367) is `Review plan`: a plan awaiting review (`planReviewBlock`) on a card draws a plain 28 px `Chip` with that word in place of the disabled execute chip, and a click opens the item — where the plan is read and approved — instead of only saying why it will not run. Only that rung changes: an in-progress or in-review item keeps its own disabled reading, and the item modal's own dispatch chip stays the disabled one, because Approve sits right under it.

**What leaves.** `RunStrip.tsx`, `StartingStrip.tsx`, `RunDrawer.tsx` and their CSS. What stays: `useOrchestratorRuns` keeps polling while any run is `running`, fresh or not, and `runClaimBlock` / `runHoldsItem` keep the inputs they already take — the Board still needs both to draw the card's live strip and to block dispatch on a claimed item. The rules the departing components carried move to Runs; §8.4 is where they land.

### 8.4 Runs

Runs is four pages under one rail entry — `History`, the section's default, `Watchdog`, `Ticks` and `Settings` — reached through §8.0's sub-nav tree. All four open on a `Band`; History and Watchdog read the same `useOrchestratorRuns` payload (`client/src/hooks/useOrchestratorRuns.ts`) and Watchdog additionally mounts `useWatchdog` (`client/src/hooks/useWatchdog.ts`), exactly as `WatchdogMonitor` does today, so moving between those two adds no runs poller and neither page owns a second copy of the run list; an open Watchdog asks for that same payload again on its own poll (`onRunsStale`, #851). Ticks reads none of that: it is built as the Watchdog page is, from the same primitives (§8.4.2), but over its own `/api/ticks` through `useTicks` — the breaker's record is the tick home's `state.json`, not a run — so it adds one poll, only while the page is open.

The shape is `03-runs-shape.html`, **option D** — the figures lead, then a split. Three shapes were drawn against it and rejected: the split alone (A — a list sheet and a detail sheet, the closest of the three to today's Runs; D *is* that arrangement, carrying D's content, so what A lacks is not its shape but everything the rows, the detail body and the sixth figure cell were redrawn to hold); one ledger whose selected row expands underneath (B — one layout at every width, at the price of a long detail shoving every row beneath it down the page); and live runs first as cards with history under them (C, picked and audited earlier on 2026-09-15 and superseded by D the same afternoon — it sat the figure strip between live and history, and its History detail opened in a modal). D takes A's arrangement and C's content: it keeps C's band, range control, figure cells, status words, load-more and empty states verbatim, and changes only where the strip sits, that a live run is a row rather than a card, and that the run's detail is a sheet rather than a modal. Watchdog is `04-watchdog.html`, option A — its own page; rejected: folding the sweeper's per-run facts onto the runs themselves (B) and hanging the console off Runs as an aside (C).

**Amended 2026-09-17 — the wide board.** D was drawn at the 1280 px measure, where the strip can only lead the page. With `contentWidth: full` (§8.6) a 1920 px window gives the board half as much width again, and three prototypes were drawn over the live page at that size and picked between: **A**, the strip standing as a 320 px right rail with the split unchanged beside it — **picked**; **B**, a 480 px panel with the five figures in a 2-column grid and the selected run's own machine time moved up beside the range's so the two bars compare; **C**, B plus the run's facts strip and count chips moved into that panel, leaving the detail sheet its head, attention and items. B and C were rejected together: both move readings out of the run's own sheet to make a panel look full, and C separates the status word from the controls that act on it. The rail is §8.4.1's "Wide" paragraph below; the pick also moved two blocks inside the detail body (see the body list).

**Only the Activity sheet gives up height** (plan 3 ui-verify, D5). The Watchdog and Ticks pages fill the viewport inside `.runs-board`, a fixed-height flex
column, and `.ui-figure-strip` is `overflow: hidden`, so its automatic minimum height is 0 and the strip shrank to 5 px beside the page's other sheets.
`.watchdog-monitor > :not(.watchdog-activity) { flex-shrink: 0 }` keeps every sheet but the Activity ledger at its own height (strip 116 px at 1440 × 1000;
Watchdog still fits, with Activity at 215 px of a 902 px board). Ticks has less to give — its figures (116 px) and Projects sheet (657 px) cannot shrink and
Activity bottoms out at its 120 px floor — so it stands ~72 px taller than the viewport at 1440 × 1000 and the page scrolls by that much. That is the price of
drawing the figures at their height, and the right one.

**Amended 2026-12-17 — Ticks splits on a wide board.** Once the board itself is at least 1100 px wide (a container query on `.tick-frame`, for
`.runs-frame`'s reason: the rail, the body padding and the text zoom all come out of the window first), Projects and Activity stand side by side under the
figures, a 5 : 7 grid with Projects never under 360 px, and each sheet scrolls itself inside the height the band and the figures leave. At 1440 × 1000 that
is Projects 474 px and Activity 664 px, both 695 px tall, and the page fits the viewport. Under 1100 px of board the two stack as before, and the paragraph
above still describes them.

#### 8.4.0 Settings (the fourth page)

`Runs · Settings` (`RunsSettings`, runs mode `settings`) is the page for what a run, the watchdog and the tick may do: a `Band` titled `Settings` with the sub-line `how runs start, and what the watchdog and the tick may do on this machine`, no pill and no run counts or filters, over Settings' own `.set-cols` of `SettingsGroup` cards — `Orchestrator` (`this browser`: default merge and question mode), `Orchestrator watchdog`, `Backlog tick` and `Orchestrator plugins` (`this machine`). The cards are the ones §8.6 describes, drawn here because they govern what Runs › History and Runs › Ticks show; the Watchdog page's `Policy in Settings ›` chip opens this page.

#### 8.4.1 History

**Why the name.** `History` names the rail destination — Runs › History — not the contents of the page under it. That page carries four things and only one of them is past: the figures, the live runs, the past runs, and the selected run whole. It is named for what a person is looking for when they arrive with nothing running, and because a tree whose first leaf repeats its own parent teaches nothing.

**The band.** `Runs` at 19/500 over a 13 px `--ink2` line that counts all three states at once — `3 live · 1 starting · 28 past` — then, right, the project select and the range control as chips. The range control is `RUN_RANGES`' four steps (`client/src/lib/run-range.ts`) as one segmented chip, and the sheet subtitles below name whichever is in force.

**The figure strip, directly under the band — the statistics lead.** One sheet the ground divides: five figures on a 2 px `--board` gap grid, wrapping five → three → two under 1100 and under 700 with the seam drawn in both directions, so the gap reads as one grid at every width rather than as five cards that happen to touch. Each cell is a label at 13 `--ink2`, a value at 30/700, and a 12 px line under it. All five carry that line where before this redesign only `runs` and `avg item work` did, and the three new ones say what the figure above them *means* — which is the only thing a line here is allowed to be. The five read what `aggregateRuns` returns (`client/src/lib/run-stats.ts`) and nothing else, and that is what rules out the three lines the mock had drawn instead: `+4 vs prior 30 days` compares against a prior period nothing computes, `3 parked` counts something the aggregate does not keep, and `1 red of 41` was invented and in the wrong unit besides.

- **runs** — its line the five-status breakdown, glyph and count each, in `STATUS_ORDER`'s order (`client/src/lib/runs-list.ts`), under a stacked bar (`.runs-status-bar`, `aria-hidden`): one segment per status that has runs, its width that status's share of the runs, toned by `runTone`. The bar is the restyle's (spec §4.6: the tile states a distribution, and a row of five counts makes a reader do the division); it is decoration over the words, which stay, because a tone alone is never the only carrier.
- **completed / queued** — line `merged or branched`, which is the definition of completed rather than a gloss on it.
- **avg item work** — line `queue wait excluded`, the same rule `itemDurationMs` already enforces (`client/src/lib/run-time.ts`).
- **rework / completed** — the one-decimal ratio `RunAggregates.fixLoopsPerMerged` (`client/src/lib/run-stats.ts`) over the line `fix loops per completed item`, with today's long sentence kept as the cell's `title`. The mock's `6 / 41` fraction needs two numbers the aggregate does not return.
- **verify pass** — a rate over verification *runs*, not items, and its line `of every verification run` says which, because the unit is the whole claim.

The wide machine-time tile becomes the strip's **sixth cell, full width**, holding `StageBars` (`client/src/components/runs/StageBars.tsx`) redrawn at a 10 px bar height — up from the 6 px `.run-bars-track` shipped before this redesign, because at full width the bar is now the cell's subject rather than a sparkline beside a number. **It is one stacked bar over a legend, not seven one-hue bars** (restyle spec §4.6: seven bars of one hue say how long each stage took but not what share of the machine's time it was). The bar draws a segment only for a stage that recorded time, its width that stage's share, so the widths sum to 100 %; no stage tokens exist and none were added, so the segments use the existing mark tokens — dispatched `--green-solid`, reviewing `--cyan`, fixing `--amber-solid`, verifying `--magenta`, inspecting `--mustard`, preflight and merging `--ink3` — and the legend, which carries the word and the time beside a swatch, is why hue is never the only carrier. The LEGEND is always seven rows, in pipeline order, `—` for a stage never recorded: the seven are `MACHINE_STAGES` (`client/src/lib/run-stats.ts`), and a stage that drops out when it has no total turns the chart into a different chart per range. Its line is `<range> · queue wait excluded`. The whole strip hides with the list when the range or project filter empties it, as today.

**The split**, under the strip: a **420 px** list column on the left carrying the Live sheet and then the History sheet, and one detail sheet on the right showing the selected run. Under **1100** px the two columns stack, list first, the detail a scroll away; under **700** px the sheets are full width. 420 px is the figure the row designs below answer to — every reading that does not survive that width is in the detail sheet instead, and the list is what has to stay legible when the detail is a scroll away. The Live sheet never yields to the History below it, but it is capped at the column less the History's 240 px floor and the gap, and scrolls itself past that, so a tall live list never pushes the page past one viewport and the rail off screen (#474); the cap comes off with the rest of the bound under 1100 px.

**Wide** (2026-09-17): once the BOARD is **1400 px** or wider, the page becomes three columns — the band spanning the top, the split holding the first column exactly as above, and the figure strip leaving the top of the page to stand as a **320 px rail** on the right, one figure wide, its five cells over the range's machine-time bars, top-aligned and scrolling itself when the six exceed the board. Nothing else moves: the list stays 420 px, the rows and the detail body are unchanged, and under 1400 px the page is byte-identical to the paragraph above. The bars' label and value columns narrow to 72/56 in the rail so the track keeps about 140 px, below which a seven-row chart stops being comparable — which is the only thing the chart is for.

The threshold is 420 + ~600 + 320 + two `--group-gap`, where ~600 px is the width below which the detail's seven-node stage track stops being legible. The 1280 px `.wrap.wide` cap sits under it deliberately, so the rail is reachable only with content width set to full, and there only on a window around 1728 px or wider at 100 % text.

It is a **container query on a measuring wrapper the History page renders around itself** (`.runs-frame`), and both halves of that are load-bearing. A media query is the wrong instrument: the board's width is the window minus the 240 px rail, minus `--body-pad` twice, minus whatever the measure cap is doing, all divided by `.shell`'s `zoom` — at 120 % text a 1920 px window leaves at most 1312 CSS px of board (1600 − 240 − 48), which is not room for three columns and which `@media (min-width: 1920px)` would fill with them anyway. And the container is that wrapper rather than `.wrap` or `.main` because `container-type: inline-size` applies layout containment, which makes the element the containing block for every `position: fixed` descendant: the item modal and the form sheets (§8.7) are fixed and render inside `.wrap` with no portal, so a container up there would pin them to the section instead of the viewport. Nothing under Runs is fixed today; whatever becomes so must portal to `body`. Watchdog renders no wrapper — it has no strip to stand as a rail. The strip and the band are placed through the page's own classes (`.runs-stats`, `.runs-band`) passed to the primitives as `className`, the contract `Sheet` already had (the design spec's §12.1), never by selecting `.ui-figure-strip` from the page.

**The Live sheet.** Title and a subtitle counting its own contents (`3 runs · 1 starting`), then one **card** per run whose status is `running` or `paused` (`LiveRow`, a button on a `ui-stripe` edge in the run's tone, `--red` when crashed) — **a card again, where the first redesign drew a row** (restyle spec §4.6: a live run is what the page is opened for, and a progress bar needs a line of its own that a one-line row cannot give it) — and one **row** per entry that is `starting`. The card carries the project at 14/500, `⚠ N` in `--amber` when the run carries attention entries (N is how many), and a state `Pill` — `running` live, `‖ paused` warn, `⚠ crashed` warn; the stripe and the pill say the state, so the breathing dot is gone — then the run id as a code span, the machine tag when remote and the elapsed time at 12 `--ink3`, and `N of M items` over a 4 px progress `Meter`, which replaced the two-tone `1 / 5` here (`CountPair` stays on the History rows). Each card is a card of its own, as the mock and the Jira deck card draw one: `--strip` ground, a `--hairline` stroke, 10 px radius, 8 px between cards — never rows sharing a hairline, where same-tone stripes met end to end and read as one bar. Hover deepens the stroke to `--hairline2`; selection is a lift — the `--hairline2` stroke, the stripe widened from 3 to 5 px in the run's own tone, and a soft `0 2px 10px` `--shadow2` drop (§8's raised-marks-a-state rule) — where it was an `--ink` stroke plus a 1 px `--ink` ring, which read as a black frame that out-shouted the page (2026-11-06). Neither fills the card: `--strip-hi` is the neutral `Pill`'s own ground, so a filled card swallowed its `remote` tag.

- A **starting** entry is a row reading `starting… · <age>` with no controls, and cannot be selected: there is no run file yet, so there is nothing for the detail sheet to show. A launch sent to another machine reads `Starting on <machine>` on the same terms, and the band's line counts them apart as `N launching elsewhere`; a remote run's row carries a machine tag beside its `remote` one.
- A **crashed** run — running, heartbeat stale — is a card with a `--red` stripe and a `crashed` pill, and a second line in `--amber` at 12 px carrying `no heartbeat for <age>`, then `last reported <id> at <stage>` or `all items at rest` (`LiveRow`, `client/src/components/runs/RunsView.tsx`), then the clause `watchdogClause` composes (`client/src/lib/run-watchdog.ts`). All three readings travel together or the row says less than the strip it replaces did.

Everything C's live card carried that no longer fits a 420 px card — the run id and start clock, the heartbeat word, `$ · N turns · N sessions`, the mode pill, `paused after <id>`, and the current item's stage track — is in the detail sheet, which is beside the list rather than behind a click.

**The History sheet.** Title and subtitle (`28 runs · all`), day kickers at 13/500 `--ink2` in `dayLabel`'s own form (`client/src/lib/run-stats.ts`), and one **44 px** row per past run: the dot **and** the status word from `runStatusChip` (`client/src/lib/run-stage.ts`) — `done` / `aborted` / `failed` / `paused`, toned `--ink3`, `--amber`, `--red` and `--fill-live` — then the project at 14/500 (laid out at its own width, floored at 20ch, so the trailing items wrap under it before it is cut — #474), the two-tone count, wall time at 12 `--ink3` and the cost beside it when usage exists. The word is not decoration: a dot alone cannot tell the first three apart, and three colours of the same dot is the encoding §5 rules out. Load-more stays a flat chip at the sheet's foot, in pages of 25. Each row insets its contents **12 px** from the sheet's content box, so the dot clears the row's leading edge and the 2 px selection marker on it, while the row itself keeps the full width and the day kicker keeps the box's own edge — the rows read as indented under the date labelling them. The kicker rests **flush at the scroll box's top edge**: the sheet's top padding is moved inside the scrolled content, because a sticky child of a scroll box otherwise parks at the box's content edge with rows still visible in the padding band above it, and the date then appears to travel across the rows (reported 2026-09-17). A row **selects** the run into the detail sheet — nothing opens. There is no run modal on this page, and none anywhere in this redesign. Live runs are never in this list, and a crashed run is a Live row rather than a History one; a run reaches History when it has finished, not when it has stopped reporting. A run that left items parked (#251) carries one more line under its head, a strip the row's full width in `--amber-ink` on an 8% amber tint: `4 parked · worktrees kept`, or `Resolving · 2 of 4 done` while a session works on them. It is text and never a control, because the row is a button and a button inside one is unreachable by keyboard; it takes the parked block's amber so the row and the block read as one thing.

**The detail sheet.** One run, whole, beside the list.

Its **head** is the project (a `Dot` plus 19/500), the run id at 12 `--ink3`, the item count when the run is finished, and `RunControls` (`client/src/components/RunControls.tsx`) right as 28 px chips — unchanged in what it offers: running and fresh gets **Pause**; a run with a pause requested gets the note `Pausing after <id>` (inside `RunControls`, `client/src/components/RunControls.tsx`) beside **Cancel**, which withdraws the request and takes no accent, because nothing here stops a run and a control that is not destructive must not read as one; `paused` gets **Resume run** with **Stop** beside it (#305), the Resume hidden when the environment cannot spawn and the Stop drawn either way, `aria-disabled` with the reason as its title when the project is not visible, `Resuming…` in flight — behind that word `RunControls` carries the synchronous in-flight guard (bug-19's first layer, the table below): the board's `resuming` mark is set only once the request has already answered, so for the whole gap before that nothing else stands watch, and without this guard a click repeated into that gap fires a second request the first has not yet answered; a crashed run gets **Resume run** exactly when `watchdogStoodDown` (`shared/agent.ts`) says the sweeper will not — and `test/watchdog/watchdog-coupling.test.tsx`, which drives that coupling from one table of hand-checked verdicts, drives this head. **Stop** sits beside Pause, beside Cancel, on a paused run and on a crashed run, and it asks first (bug-53): the chip is replaced in place by `Confirm` (`client/src/components/ui/Confirm.tsx`) — the question at 12/400 in full `--ink`, naming the item in flight and that the run cannot be resumed — or, with nothing in flight and items parked, that those keep their worktree and branch — then a `danger` **Stop run** and a `flat` **Keep running**, the second holding the focus — so a misclick one chip over from Pause costs a second click rather than a run. While another of the four requests is out the **Stop** chip and **Stop run** are both `aria-disabled` with `waiting for the request in flight` as their title, Resume's own reading (#1043). A run with a stop on file reads `Stopping — this run is being ended` and offers nothing beside it but, when no abort session could start, the refusal and the ids still labelled queued (`#31, #32 still carry orchestrator:queued`, #883), wrapped in a 20ch column (`.run-controls-stopped`) so a long queue cannot widen the head: the `--abort` session has already been spawned by then, and a `Cancel stop` there was an undo that undid nothing. A finished run has no controls. There is no `Open ›`: the detail needs no opening. **Restyle (spec §4.6): the head's right column leads with the status word and its note, and the controls sit under them.** The run id is a code span in the head's sub line, followed by the item count when the run is over; the word is `runStatusChip`'s glyph and label, and the note under it (`pausing · finishes <id>`, `paused after <id>`) is what the facts strip's `status` cell used to carry, moved because the state is what a person came to read and the controls sit beside the word they act on. The controls' slot is reserved whether or not a control draws, so the head never grows by a chip's height the instant the sweeper stands down. The controls themselves, and the gate behind them, are unchanged.

Its **body** is the whole of `RunDetail` (`client/src/components/runs/RunDetail.tsx`) re-flowed to one column, in this order:

1. A **facts strip** — a glyph-labelled grid (`FactCell`: the glyph and the label over the reading; restyle spec §4.6), four cells at most: `Started` (calendar; and `finished`) with the wall reading from `runWallMs` (`client/src/lib/run-stats.ts`) or the elapsed one; `Machine` (cpu), only for a remote run, naming the machine that ran it; `Base · mode` (branch), the base branch in a code span, the pill `mergeModeLabel` returns (`client/src/lib/run-stage.ts`) as a warn `Pill` — `branch mode` or `branch mode (downgraded)`, and nothing for a merge-mode run, which draws no badge — and the `questions` mode under it; and `Cost` (coin), `$ · N turns · N sessions` from `runUsageTotals` (`client/src/lib/run-stats.ts`) when usage exists. The `status` cell is not here: it is the head's. A crashed run's sentence, `last heartbeat HH:MM` (with its weekday or date when that is not today, #883) ` · every stage below is last reported, not current`, draws boxed directly under the strip, because a boxed alert inside one narrow cell of a wrapping grid is not readable and a reader who skims past it reads every stage below as current.
2. The mode and question notes — `mergeModeNote` (a run-file field, `shared/types.ts`) when the effective mode differs from the requested one (`client/src/lib/run-detail.ts`), and the headless note under `decide` — as one 12 px line under the strip.
3. The counts in a row, as `Pill`s now (restyle spec §4.6; the same words and test hooks as the chips they replace): merged, `done` while above zero; branched, `done`, when above zero; skipped; attention, `warn` while above zero; fix loops; plus **active** (`live` while above zero) and **queued** while the run is live. The tone says only what is worth a glance. An earlier draft named "fifteen stage chips"; they do not exist today and are not added here.
4. **Branches to merge** when any — one `git merge --no-ff <branch>` per branched item, because a branch-mode run's output is a list of commands a person still has to run.
5. The **parked block** (#251, `ResolveParkedBlock`), only on an ended run of this machine that left items parked: a 12 px-radius card of its own with `.run-drawer-attn`'s amber stroke, because it is the one part of a finished run that still asks for something. Its head, on an 8% amber tint, is the count at 15/500 over one 13 px `--ink2` line, with one ink chip right: `Resolve parked`, `Starting…` disabled while the start is out, `Open session` once there is one. Under it a hairline-divided row per item on plain paper (twelve tinted rows would read as twelve alarms): the id in `--ink3`, the title over the reason at 12 `--ink2` clamped to three lines with the whole text in its `title`, and right a `Pill` once a session has said something about the item (`needs your answer`, `still parked` and `stopped` warn, `working` and `fix loop 3 of 4` live, `PR open` done with its number as a link, the rest neutral) or else a muted `--ink3` hint. Under 700 px the chip drops below the head's text and the pill below the reason.
6. **Items**, in pipeline order with the never-worked ones (`ungroomed`, `skipped`) moved below the rest and receded: a head carrying the id at 12 `--ink3`, the title at 14/500, the outcome `Pill` (the real stage word and nothing else, toned by `stagePillTone` over the same `STAGE_TONE` the Board's cards read, `client/src/lib/run-stage.ts`, so a stage keeps one colour meaning everywhere; the chip's glyph went with the restyle, spec §4.6) and its `RowTime` reading right (`client/src/components/runs/RunRowTime.tsx`) — `span · finish clock` for a terminal stage, `span elapsed` otherwise, nothing at all for a skipped or ungroomed item, `—` for a pending one; then the `queue … · preflight …` lead at 12 `--ink3`, a plain `not run` on a never-worked item; then the stage track (§8.4.3) with its `2 of 4` fix-loop pill and a terminal node reading the finish clock in `--ink2`; then the per-item usage line from `itemUsageTotals` (`client/src/lib/run-stats.ts`), its session count drawn only above one; then the `assumed` list under `decide`; then the last verification as a disclosure — command, `ok` / `failed`, tail — open when failed. The track's terminal node answers the item first and the run's mode second (`stepperTerminal`, `client/src/lib/run-time.ts`), so a run the classifier downgraded mid-queue still reads `merged` on the item that merged before the downgrade and `branched` on the rest. A crashed run's current node renders stalled — the current tone, no ring, no pulse — against a clock clamped at the last heartbeat, because a pulsing node on a dead run is an animation asserting something false.
7. **Machine time by stage** — `StageBars` over `runStageTotals` (`client/src/lib/run-stats.ts`), the strip's sixth cell scoped to one run, the same seven rows, its line `this run · queue wait excluded`.
8. The attention entries, each with its questions — **last**, and this is a reversal (2026-09-17, the user's call while picking the wide layout): task-38 had moved this block to the top of the body, arguing that a reader scrolling a forty-item queue to learn whether anything waits on them has been made to work for the one reading the sheet is opened for. What won against it is what the sheet looks like on almost every run: an empty list is the common case, so the section was `nothing needs a look` standing between the chips and the items, and the chip row at item 3 already carries the count. The chip counts; this is the list; the list is only worth the screen when it is not empty.
9. The run's **outcome line** closes the sheet (restyle spec §4.6): `PR opened · <base> → <prTarget> · #462`, `#462` the link to the pull request (`sheet-link`, new tab, `noopener noreferrer`), drawn only when the run has a `prUrl` that passes the pattern the tool and the server hold, so a failed or denied `gh pr create` draws nothing. It moved here from the head's sub line, where it was that line's one link.


Verification tails arrive with `fetchArchivedRun` (`client/src/lib/agents.ts`) when a finished run is selected, and `couldn't load verification output` reads under the facts strip when that fetch fails. Task-27's rule that a session's cost is recorded per transcript is unchanged in what it shows; only its surfaces move, to the History row (`wall · $`), this facts strip and each item's usage line.

**Selection** is one run across both sheets. The first live run is selected on arrival — so a reader lands on the current item's stage track with no second click — and with nothing live, the newest History row is. **Empty states** are unchanged: `no runs yet` when there is nothing anywhere, `no runs in this range` when the range or project filter empties the list, with the figure strip hidden alongside it.

**Rules that moved here.** Each of these was reasoned against a surface this redesign deleted. Each rule stood; only its home moved. The table says where each rule lives now; the reason is at the code, and for some in `docs/subsystems/invariants.md`.

| Rule | Home |
|---|---|
| A crashed run renders as crashed, never as nothing | the **Live card** (`--red` stripe, `crashed` pill, the three readings and the clause on its second line) and its detail sheet; a History row once the run has finished; the Board's chip counts it (`1 crashed ›`) |
| Resume for a crashed run stays on the strip alone | the **detail sheet's head** alone. Resume for `paused` shares that one surface, so neither state has two Resumes to keep in agreement |
| A resume is serialized at three layers (bug-19), layer 1 | the detail sheet's head: `RunControls` dispatches through `useAction`'s synchronous `busy` guard, the only half that can catch a second click before the first answer lands, because the board's own `resuming` mark is set from `onChanged`, i.e. after the request settles; that mark's window ends on `running` **and** `fresh`, not on `running` alone (`hasResumed`, `client/src/hooks/useOrchestratorRuns.ts`) — a click and its answer are not simultaneous, and nothing else stands watch for the gap between them |
| The board offers a hand resume exactly when the watchdog will not | the detail sheet's head and the Watchdog page's Resume control (`RunControls`, §8.4.2), both reading `watchdogStoodDown`, pinned by `test/watchdog/watchdog-coupling.test.tsx`, which drives the detail head |
| A board-started run is visible before its run file exists | the Board's chip (`1 starting ›`) and a **Live row** (still a row, not a card) reading `starting… · <age>`, with no controls and no selection |
| The toolbar Orchestrate control under a starting entry or a live run | the control stays, and its sheet opens on **Groom** with **Execute** disabled and the reason in words (§8.7) |
| `useOrchestratorRuns` polls while any run is `running`, fresh or not | Board (chip, card strips) and Runs — unchanged |

#### 8.4.2 Watchdog

**The band and the status band.** `Runs · Watchdog`, the `section · destination` convention the tree sets, is the `Band`'s title alone. The page's reading is
the **status band** under it (restyle spec §4.7), one `Sheet` row: a ring `GlyphTile` (green while armed), the phase as a word beside a `Dot` (`stateWord`:
`Idle · nothing to watch`, `Watching N`, `Off · <reason>`; the dot breathes only while a sweep is pending), `stateLine`'s own sentence (`client/src/lib/run-watchdog.ts`)
as its 13 px sub — `armed — watching <ids>, next check in 42s`, `idle — no running run`, `off — <reason>`, each gaining `· resume disabled` when the switch is
off — the 6 px sweep meter under that while armed, and, right, one flat `Policy in Settings ›` chip: the policy is read here and edited there, and a second
editor for the same three numbers is a second thing to keep in agreement. **The countdown is drawn once**, in that sub and in the one form `next check in 42s`
(numeral and unit with no space): the Sweeper figure's second `next sweep in 4m 12s · every 10m` line is gone with the figure, so the page no longer prints two
countdowns that disagree by a rounding. `checked N s ago` is not served by the API and is not drawn.

**The policy row.** The three figures this page opened on — Sweeper, Watching, Policy — are replaced by the status band above and a policy row BELOW it (restyle
spec §4.7: the user found three numbers inline hard to read, and the other two figures restated what the status band and the Watching sheet's head already say).
The row is a three-cell `FigureStrip` (`watchdog-config-line`): `Check every`, `Leave a resumed run alone` and `Give up after` (`N resumes`), each a label over
a value, with the enabled switch's state as one 12 px line under it. The Sweeper's phase word and its `.hatch` sweep meter (§8.2; a quantity of work, the tick's
own elapsing) moved into the status band; the Watching count is a `Pill` in the Watching sheet's head, and the split the old figure printed — `⚠ 1 crashed · 2
fresh · 1 not yet watched`, the last drawn only when the runs payload is a tick ahead of the sweeper (`client/src/components/runs/WatchdogMonitor.tsx`) — is that head's sub. Those three
words are still the page's own and not a paraphrase of them: what a reader needs is how many runs the sweeper holds an opinion about and how many it does not
yet, and a count this page cannot name is the one thing it must never print. Every policy value is the saved config's, not a constant; their bounds are
`WATCHDOG_LIMITS` (`shared/types.ts`), and the Settings ladders and the server's clamp already read that one triple.

Two switches reach this page and they are not interchangeable, which is why the Policy line names its own — in the mock's words, `resume spawns on · your switch, not the phase`. `WatchdogConfig.enabled` is the user's Settings toggle and withholds the **spawn** alone: a watchdog disabled there still arms, still ticks, and still reports the crashed run it would have resumed. The phase reads `off` only when the environment says so — `offReason()` returns `BM_WATCHDOG off` or `BM_AGENTS off` and nothing else (`offReason` in `server/src/agents/watchdog.service.ts`, whose own comment records that `enabled` is deliberately not folded in) — and it is that state, an operator's rather than a user's, which hides the Watching sheet below and puts `nothing is watched while off` in this tile.

**The Watching sheet.** Its head is `Watching` with the count as a `Pill`, and the crashed / fresh / not-yet-watched split as its sub; the sheet is omitted while the sweeper is off, the status band having said why. One row per run in the runs payload whose status is `running`, annotated from `watching` exactly as today — skew rendered, not hidden. Each row carries a `Dot`, the project at 14/500, the run id at 12 `--ink3`, `· not yet watched` when the payload is a tick ahead of the sweeper (`WatchdogMonitor`, `client/src/components/runs/WatchdogMonitor.tsx`), the verdict as glyph plus word (`● ok` / `⚠ crashed`), `last reported <id> · <stage>` or `between items`, and the heartbeat meter — the age against `RUN_STALE_MS` (`shared/types.ts`), amber once past it — under its two labels. A crashed row adds the attempts dots, the `watchdogClause` sentence, `→ session <id>`, and `leave alone Nm more` while the grace clock runs. A Resume control — `RunControls`, the component §8.4.1's detail head draws, not a chip of this page's own — is drawn **only** when `watchdogStoodDown` allows — never while the sweeper will still spawn (attempts left AND, since bug-35, refusals under the same ceiling), whatever the grace clock says, because that is the one function both this chip and §8.4.1's detail head read. A watched id with no run in the payload renders as a placeholder line rather than as nothing: a set the console cannot explain is the failure this page exists to show.

The meter's first label is `heartbeat Ns ago` (`{beat}`, `client/src/components/runs/WatchdogMonitor.tsx`) — a numeral every time. Its second label carries none: `stale at <RUN_STALE_MS>` and `past the <RUN_STALE_MS> stale line` are both formatted from the constant at render time (the meter's `ProgressRow` in `WatchdogMonitor`), and the comment standing beside them gives the reason: a meter labelled with a typed literal keeps naming the old window the day `RUN_STALE_MS` moves, and on that day the label lies while the meter behind it is still right. The same rule is why this section names the constant instead of its value.

The row is a button, and it **jumps to History and selects the run in its detail sheet** — which is what `WatchdogMonitor` does today (`onSelectRun`, `client/src/components/runs/WatchdogMonitor.tsx`), and under option D is the only place it could send anyone: the run's detail *is* that sheet.

**The Activity sheet.** The event ledger keeps today's five columns and full run ids — `time · kind · project · run · what the sweeper did` — with `th` at 12/400 `--ink2`, `td` at 13, and the time column at 12 `--ink3`. Its subtitle keeps the caveat rather than burying it: the last `WATCHDOG_EVENT_CAP` events only (`shared/types.ts`), held in the API process's memory, emptied by a restart. The kind cell is a `Pill` (restyle spec §4.7: a coloured word in a ledger reads as text, and a pill reads as a state) holding `WATCHDOG_KIND_GLYPH` plus the word, toned by `WATCHDOG_KIND_TONE` through `WATCHDOG_KIND_PILL` (`client/src/lib/run-watchdog.ts`) — `live`, `done`, `bad` and `warn` to the Pill tones of the same names, `muted` to `neutral`; seven kinds share those five tones, and the word beside the glyph is always the readable answer. The sheet scrolls inside itself under 700 px rather than letting five columns set the page's width.

**Why it stays a page.** Folding the console into the run rows was drawn twice and picked against both times, and the reason is what the console is for: it is read *during* a run, while the reader is already looking at that run, and its Watching set is the **sweeper's** set — one poll tick of skew away from the runs payload by design. Rendered as annotations on the run rows, that skew would read as the list being wrong; rendered as its own set, with `· not yet watched` on the rows that differ, it reads as the one true fact it is.

**Ticks.** `Runs · Ticks` (`TickMonitor`, restyle spec §4.7; mock `RunsOps.dc.html`) is built from the Watchdog page's primitives over its own `/api/ticks`. Its
`Band` sub is `N halted · M with tick history`, with the same flat `Policy in Settings ›` chip, opening Runs › Settings; three figures follow (the breaker, the
last 24 hours, the policy), then a Projects sheet with one row per project and an activity ledger whose outcome cell is a `Pill`. A project's row is its name,
the verdict, a strip
of its last twelve ticks, the last tick's line and, on a halted project, `Reset`. **The verdict is one pill, `N failures in a row`**: red once the breaker has
halted the project (with the `since <clock> · last: <reason> on <id>` line under it, the clock naming its day when that is not today), amber while the streak is
still running toward the limit. The separate
`halted` pill and the pink row fill (`.tick-row-halted`) are gone: a whole-row fill hides the text it sits behind (restyle spec §11), and two pills saying one
thing is one too many. **The strip's cells are solid marks, not tints** (`tickStrip`; 12 × 16 px, 3 px radius, oldest left): `ok` is `--green-solid`, `failed`
is `--red`, anything else is `--hairline2`, and hovering a cell titles it with the clock, kind, id and outcome. The strip is `aria-hidden` with one `sr-only`
sentence (`last 12 ticks: 9 ok, 3 failed`) standing in for it, so a screen reader hears counts rather than twelve unlabelled boxes.

#### 8.4.3 The stage track

`StageTrack` (`client/src/components/runs/StageTrack.tsx`) keeps its seven equal columns and its data; only the drawing changes. Nodes are 12 px dots on a 2 px `--steel` rail, and the four states are told apart by fill and ring together rather than by four shades of one colour: reached is `--fill-progress`; current is `--fill-live` under a 3 px ring at 30 % that pulses; not reached is `--steel` with a `--hairline2` ring; and skipped — `fixing` on a run that ran no fix loop — is a dashed `--hairline2` ring, so "never needed" and "not there yet" are told apart by the stroke rather than left to the duration underneath. An item the run let go of (`ungroomed`, `skipped`) before any of these stages draws no track at all; one it dispatched first keeps the stages it reached (#1043).

Stage names sit under the dot at 11 `--ink2`, durations under those at 12/500. Under **700** px each of the seven columns is floored at 64 px — the widest word, `dispatched`, measures 53 px at 11 — and the track scrolls sideways inside itself, as the old PRs Matrix did, rather than clipping the words (#474). The fix-loop badge is an 11/500 pill in the `fixing` column, the last line under the duration — on the node it counts, because the number is a property of that stage and nowhere else. It reads the item's loops against the run's limit, `2 of 4`, and stays the bare count, `×2`, where there is no limit to read (another machine's run) or the count is past it (a person asked for one more loop; the hover text then names the limit). It is one line, and it is laid out in its column rather than beside the dot, where `2 of 4` covered the next node's dot in a narrow pane. Under the track, the verification line: a `✓` or `✕` glyph, the command in an inline code span (`--ink` on `--steel`, 4 px corner, inheriting the face — §8.1 deletes the monospace default and this span is the reason the fill has to carry the distinction), and the summary at 12 `--ink2`.

#### 8.4.4 Subagent list

`SubagentDisclosure` and `SubagentList` (`client/src/components/ui/SubagentList.tsx`, #611) list one session's subagents where the board already draws that
session: each History detail item row with a session id (not on a remote run, not while agents are off; an ended item keeps it — its subagents are the
post-mortem), and the same component under the facts of §8.9's Jira session card. The words are the spec's copy table
(`docs/superpowers/specs/2026-11-24-subagent-visibility-design.md`), all of them in `client/src/lib/subagents.ts`.

- **The disclosure** is a quiet 12/500 `--ink2` text button, `Subagents` after a right chevron that turns down when open — never a chip, because it opens a
  reading and launches nothing, and never with a count: a closed one has fetched nothing, so it has nothing to count.
- **Open**, the body sits under a `--hairline` rule: a header line at 12 `--ink2` with tabular figures — the summary (`3 subagents · 1 working · 1 blocked ·
  1 ended`), then the parent's badge as a `Pill`, neutral for `waiting on subagent` and `bad` for `waiting on a blocked subagent`. A failed refresh adds one
  12 `--red` line under it, `couldn’t refresh — <sentence>`, and the last good list stays. Before the first answer, `loading subagents…`; an empty list,
  `no subagents`; a first failure, the route's sentence in the list's place — each a 12 `--ink3` line.
- **A row** wraps on a narrow card: the state `Pill` in its tone (working live, quiet neutral, stuck warn, blocked and killed bad, ended done), a blocked
  row's reason at 11 `--red` after it, an orphan's `orphan` tag — an 11/500 `--amber-ink` pill on a dashed `--hairline2` ring, `cursor: help`, its title
  saying why it matters; then the label in `--ink`, taking the slack and ellipsising; then `type · fg|bg · model` and the times in `--ink3` (age, and
  `last write <duration>` while running, or `ran 4m` once ended); the last tool on its own line at 11 `--ink3`, ellipsised with the full text as its title.
- **A narrow list** (under 520 px of its own width — a phone, or the session card) breaks every row in the same places, by a container query: the state and
  the label on the first line, the meta and the times on the second, the tool on the third, with 10 px between rows so each row reads as one block. A wide
  list keeps the one-line row.

### 8.5 Archive

Archive reuses the Board's own card and column language (§8.3) rather than drawing a second one — the same `ItemCard`, the same column shape — under the four columns `ArchiveView.tsx`'s own list already names: Refactoring, Ideas, Bugs, Out of scope (`ArchiveView.tsx:80-85`). The column is literally `BoardColumn`, whose `BoardColumnSlug` gained `out-of-scope` as its fifth member for this — the union is the two surfaces' columns put together, and its `RAMP_SLUGS` is the one place that decides which of them carries a hue. There is no fifth Tasks column: `leavesBoard` (`client/src/lib/item-stale.ts`) never lets a task leave the Board at all, so a Tasks column here could only ever stand empty. Three of the four keep the ramp hue §8.2 and §8.3 already set for the type they name — refactors `--amber`, ideas `--mustard`, bugs `--red` — because the tick names a type, and a type does not change once an item goes quiet; out of scope carries none of that ramp, a plain `--ink3` dot, because a rejection is a verdict rather than a type, and giving it an accent would put it in the same vocabulary as the three columns that are still live work.

Like the Board, Archive is drawn once per source — Files › Archive and GitHub › Archive, one `ArchiveView` cut to its source's projects — in the same language on both, and its project filter shares its source's Board key.

Inside each column, cards group by month exactly as `groupByMonth` (`client/src/lib/item-month.ts`) already orders them; only the kicker's face changes, to 13/500 `--ink2` riding the `--board` ground rather than a card of its own, so the month reads as a rule about the list rather than one more card competing with the ones under it.

The band carries search and the filter button and nothing else — the Board's own `FilterBar` (§8.3) drawn without its sort half, so the track is the funnel alone and the `Filters` panel holds `Project` and nothing more: the same pick chips, without the `· one at a time — Orchestrate needs one` hint (there is no Orchestrate control here to need it), and `Clear all` resets the project alone. A picked project is named on the count line — `<n> archived in <name>` — because the panel is closed most of the time and nothing else on the band would say which project the number counts. No `Status` group and no sort control, deliberately: Archive's contents are defined by staleness and rejection rather than by status, so a status filter here would either do nothing or contradict the surface it sits on, and the month grouping is already the ordering a sort control would otherwise offer (`ArchiveView.tsx:178-182`). No live strip ever paints here either: whatever put a card in Archive already took it off the board a run could be holding. The one action an Archive card can still derive is `capture` (`shared/agent.ts:102`): reviving a rejection by filing a new item that cites it, the only `AgentAction` an out-of-scope item derives at all (`deriveAction`), and the one dispatch chip standing among cards that are otherwise finished.

### 8.6 Settings

Settings restates the dashboard's own §8.2 rather than deriving a second version of the same card language
(`../claude-agents-dashboard/.claude/DESIGN.md:225-246`), and the shell restyle (spec §4.10) draws it the way the shell mock does: a band header — the 19/500
title over a 13 px line that says where the page saves, the same band every other page on this board opens with (§8.3), with the page switch at its right —
above borderless `--strip` cards at 16 px radius and 24 px padding, each a title with a scope pill. `SettingsGroup` takes `title` and `pill` separately, because
the pill answers a different question from the name — whether changing this setting affects anybody but the person changing it — and it now sits on the card,
where a card that wrote somewhere else would say so, rather than once in the band. General's six cards are `Sources` (`this machine`), `Display`, `Board` and `Dispatch` (`this browser`), then `Time zone` and `Reviewer` (`this machine`); the product cards moved to their
product's page — Runs › Settings holds `Orchestrator` (`this browser`), `Orchestrator watchdog`, `Backlog tick` and `Orchestrator plugins` (`this machine`), and Jira › Setup holds `Launch defaults` (`this browser`).
`WatchdogGroup.tsx`'s card is a distinct card from `Orchestrator` beside it, not a second rendering of it, and is rendered from its own file. The redesign restyles the cards,
not what they group.

Rows inside stay boxless: 16 px of vertical padding and a hairline between them, name at 15/500 over a 13 px hint on the left, the control on the right. One 36
px control family carries every row's control at 12 px radius with a `--hairline2` stroke — `Select`, `NumberField`, a text field and a button. Every choice
among a few named things is a `Segmented` in its `pill` skin, a recessed `--steel` track under a raised `--strip` option: density, text size, content width,
`Opens on` (decision 64 — it was a native select, which draws blank when its value matches no option; a `Segmented` marks none of them instead and the row still
says what is stored), and the page switch in the band. The Runs band's range control is the same component and §8.4.1 asks it for a stroked chip, and the PR
layout switch asks for `track` (§8.11), so the surfaces disagree through a prop (the design spec's §12.1) and not through a second class family. The on/off rows
take `Switch`. A number is a stepper: `NumberField`'s ladder mode, `−` and `+` over a fixed ladder with no textbox — the watchdog's three knobs and the tick
card's four, the last of them (`Largest item to execute`) over the six story-point scores and paired with an off `Switch` — because the server clamps
or refuses what it is sent and a free field would offer values it will not keep. The one exception is the tick card's
`Five-hour usage cap` row: a free 1–100 `NumberField` paired with an off `Switch`, because a percentage does not fit a ladder, and the row clamps and rounds
what it posts. A hint longer than one line goes behind an `ⓘ
more` button on the row (`SettingsRow`'s `more`: closed by default, `aria-expanded`, the text revealed under the row); the merge-mode doctrine and the PR
defaults live there. Two choices are not a row: the theme picker is a full-width track of picture cards under its own label (`.set-themes`), each a miniature of
the board in that theme (`.set-theme-board`) over its name, and the default merge mode is three icon cards (`.set-merge-cards`: a glyph, a title and one line
each, in `MERGE_MODES` order), because a choice that changes what a run does is worth seeing whole before it is made.

**One column.** General draws one readable `.set-col`, top to bottom at every width (spec §4.10): the two hand-balanced columns and their 1100 px
fold are gone, because a row is a label, a one-line description and a control, and a single column of those reads the same on a phone and a desktop. General runs
`Sources` first — the one report, which every card after it presumes — then `Display`, `Board`, `Dispatch`, `Time zone` and `Reviewer`. The reading order that carried meaning in the columns is kept on Runs › Settings: the watchdog follows the orchestrator pair's subject (what a run
is started with, then what happens to one that has crashed), on one page again. The two-column `.set-cols` that folds at 1100 px survives where a page has
two cards that read side by side — GitHub › Settings, Jira › Setup and Runs › Settings — and nowhere on Settings itself.

Settings is TWO pages — General (the old Local and Shared, merged) and Dashboards — picked from the rail's sub-nav tree (§8.0) and from the `General |
Dashboards` `Segmented` in the band's right slot (spec §3 and §4.10, overriding "the rail is the only switch" for this one page). The two write the one stored
`settingsScope` — the tree through `setSettingsScope`, the switch through `update` — so they cannot disagree, and the switch is drawn at every width, because
the phone's rail trees stand open but a switch inside the page is one tap fewer than the menu. The band's subtitle changes with the page and says where it saves
(Dashboards says `saved on this machine`; General holds both kinds of card, so its line names no single place), which is the one word the old band pill said; the scope pill moved onto each card (`this browser` on
the browser cards, `this machine` on the host cards and the Dashboards page), all of them the existing `Pill` primitive at `tone="neutral"` with the word carrying the
distinction, because `PillTone`'s five members each name a *reading* (`live`, `warn`, `bad`, `done`, `neutral`), none of them means "shared", and minting a
second pill look inside the settings block would be a second home for a primitive, which §12.1 forbids and `test/guards/design-guards.test.ts`'s guard 7 pins. The card
is the scope, so a card never mixes backends. `Sources` is read-only — one row per source, Files, GitHub, Jira and GitLab,
each a `StatusPill` (green, or the service's
own tone for GitHub and Jira, grey while unanswered) over what this machine reaches — and its `.set-link`s are `Open` (Files), `GitHub page` and `Jira setup`,
drawn only while the section each opens is drawn, so the card never offers a page the rail would refuse. The card's foot says when all four sources last
answered and carries `Read again`, which sweeps GitHub, Jira and GitLab (`POST /api/github/sweep`, `POST /api/jira/sweep`,
`POST /api/gitlab/sweep`; a 429's sentence stands under it until the window it names ends, a 409 means nothing is armed and is not an
error on a card whose job is to say what the machine has) and then re-reads every context. The sync interval the old `Trackers` card carried (task-45, #17) is GitHub › Settings' now: a `Settings` band with a `this machine` pill over a `Sync` card, a `Segmented` `pill` per GitHub repo in the row's right slot, showing the server's answer rather than the click, disabled until the save's refetch has settled (#884), and putting a refusal in the row's hint — a host card on a source's own page, as Jira › Setup's are. Beside it, in the second of the page's two columns (folding to one at 1100 px with the rest), the `Access` card (`GithubAccessGroup`): drawn only while a repo is one the token cannot read, or one whose checks it cannot (`PrRepoView.checksDetail`), never before the first answer and never with no token. Its head carries a `bad` `Pill`, `N without access`, and a `warn` one, `N without checks`, each only while its count is non-zero; its rows are a lead (the PRs page leaves these repos out; each comes back on its own once it can), one row per unreadable repo with GitHub's own `detail` in `--red` (`.set-error`) and no age — `PrRepoView` records no attempt time, so a `checked … ago` would be a guess — then a second lead, `Checks not readable` (the token reads these repos' pull requests but not their check runs or commit statuses, so every PR there shows `checks unknown`), one row per such repo with its `checksDetail` in the same red, a fix note naming the fine-grained token's repository access, **Pull requests: Read and write** (list, update branch, auto-merge), **Contents: Read and write** (merge), **Actions: Read-only** and **Commit statuses: Read-only** (a private repo's checks) and the `BM_GITHUB_TOKEN` variable, never a value, and a muted `N repos readable.`. The second list is warn and not bad because those PRs are drawn and their merge works; only the checks column says `unknown`. It reads `usePullRequestsContext`, the shell's one pull-request read (`PullRequestsProvider`), so it adds no request and the Access card and the rail's GitHub count are one answer. The dispatch status line that used to head a card here is Home's detail on the Dashboards page now. The in-page switch is Settings' alone: Runs' four pages, Jira's and every source's are still switched by the rail's tree or a link threaded down from it. The `Claude Agents` card splits to make the arrangement honest — its three per-device rows become `Dispatch · this device` on General, carrying `open dashboard ↗` onto the `Dashboard link` row that supplies its href, and the status row that stays behind has no control in its right slot at all (it is Home's first line on the Dashboards page now).

**The GitLab row** (GitLab connection spec §5.2). Read-only like the rest, and with no `.set-link`: GitLab has no page of its own here, and what it polls
is set in Jira › Setup › Repositories. Its `StatusPill` says `checking…` before the first answer and `unavailable` when that read failed, `not configured`
(grey) without both variables, `checking…` (grey) while the identity is unanswered, and otherwise the card's word for its tone — red when the site refused the
token or did not answer, grey for `idle` (connected, but no mapped repo is on the site), amber inside a 429 window, green otherwise (`gitlabTone`,
`lib/service-status.ts`). The hint's lines (`gitlabLines`) name the variables to set or say the site is not a hostname; `<site> refused the token (<code>) —
<reason>` or `<site> did not answer — <reason>`; for `idle`, `<user> · <site>` and `no mapped repository is on <site> — found <hosts>`; for `connected`,
`<user> · <site>`, `N repos mapped via Jira › Setup › Repositories`, one line per problem (`cannot read <path> (403)`, `<repo>: could not read origin`,
`<path>: first N shown`) and `rate limited — next read in <age>` inside the window. Never the token, never a remote's userinfo.

**Dashboards (the second page).** Not cards in a column but a page of its own, `saved on this machine` in the band, because the machine list, its
selection and each machine's health and usage outgrew a card. From the top, the Suggest card (`SuggestCard` — the three strategies as a radio group and the
threshold) spans the well; under it two panes, a list column of 360 px beside the selected machine's detail, which takes the rest; under both a footer carrying
the file's path and the lead line. A list row reads at a glance — its place in prefer order, a health dot, the name, the account, two usage meters drawn by the
same `ui/` primitives every other meter uses, labelled `5 h` and `week` — each row its own `--strip` card standing on the well with no enclosing `Sheet`,
and the selected row keeps that paper with an ink edge. The detail is a `Sheet`: the head with the machine's
controls, the dispatch status line for Home (setup steps under it while it is unhealthy), the two usage tiles, the models and efforts as pills, and one facts
list. The facts list is where the account lives — the account pill is the `Account` fact, not the head's — and it is two kinds: Home draws three, `Dashboard`
(its URL and the `BM_AGENTS_URL` pill), `Account` and `Token`; a remote draws five, adding `Board` and `Machine name` (the claim's `host`) between the URL and
the account, and its `Token` is `BM_AGENTS_TOKEN_<NAME>`. `Token` is the variable's NAME and `✓ set`, or the not-set sentence — never a value, and never drawn
as a fault. Every machine but Home has an on/off `Switch` named `Use <name>`, first among the head's controls: a raised control for a state, before the chips
that act. Off, the list row gains an `off` pill beside the account's, its dot goes quiet and its meters go; the detail's status line reads `turned off — not
contacted, and not offered for launches`, the usage block is not drawn at all, and the pills and facts stay, because they are still what is stored. The word is
on the row only — in the head the switch already says it.
Add and Edit open `DashboardSheet` (§8.7); Remove stays an inline `Confirm` in place of the detail head's controls. The list and the detail draw
from the file's answer at once; the dots, meters and usage area wait on the separate health-and-usage read and say `checking…` until it lands, so a dead remote
can never hold the config. The page folds to one column at 1100 px — the list above the detail, the three strategies stacked — and its CSS is own `.dash-page*`
classes only, so no `.ui-*` primitive is restyled from here (guard 7).

The watchdog group keeps its four rows exactly as `WatchdogGroup.tsx` already writes them — Enabled, Check every, Leave a resumed run alone for, Give up after. What changes is the orientation row above them: the `Live view` line was prose with no control; `task-39` made it a real link, opening Runs › Watchdog through the same pair the rail's sub-nav tree calls (§8.0) — `setRunsMode` and then the shell's own section setter, both handed down from `App` as one prop so the link and the rail cannot come to disagree about the destination. The status line above that link is the phase word only (`stateWord`: `Idle`, `Watching N`, `Off · <reason>`, a `Dot` that is live only while armed) and carries no `checked 12 s ago`: `WatchdogStatus` serves no last-check time, so an age there would be a guess (decision 65). The three ladders are `NumberField` steppers.

### 8.7 Overlays

Three shapes, all the dashboard's own. The first two were chosen there after five drawings each (`../claude-agents-dashboard/.claude/DESIGN.md:355-444`) — this board adopts them rather than re-running the comparison — and the third, the drawer, is the dashboard's releases drawer, copied with the version chip it opens from (§8.10).

**Sidecar modal.** `Modal` composes what was `ItemDrawer`'s panel into a modal with air around it — the item modal, since Jira phase 2 the Jira issue modal (§8.9.2), since Jira mentions the mention modal (§8.9.7), and since the reply editor the Write/Preview editor the mention modal's draft box opens (§8.9.7), its four composers: there is no run modal, and none is added here. `--scrim` covers everywhere the drawer used to reserve for desktop alone; the shell is `--strip` at 16 px radius carrying the design's one shell lift, `0 24px 64px` at `--shadow2`; inside it a 290 px facts column sits left of a body with a clean top edge. Max width 1080 px, `calc(100vw / var(--font-scale) - 48px)` below that, full-screen under 700 px with the facts column folding above the body instead of beside it — the dashboard's own sidecar geometry, untouched here because it was never sized for a run in the first place. A composer that passes `head` and `facts` gets the split shape instead (`.ui-modal-split`, the mention modal and the reply editor do; the mention modal also passes `lead`, which weights the columns 1.6 : 1 toward the facts slot, its thread): a full-width head band on `--strip` over two equal-ish columns on `--board`, 1320 px max, the facts slot left and the body right, each scrolling on its own; under 700 px it folds to one column and the whole panel scrolls. `head` with no `facts` is the single shape (`.ui-modal-single`, Jira Detail's alone since the detail tabs, §8.9.2): the same head band over one body column on `--board`, at the split shape's width, the body scrolling under the head.

Facts: project dot plus name, id, section, created / updated / last commit, `groomed`, tags, `in progress since <started>` with its elapsed reading while a session holds the item (or, once a tracker claim's heartbeat is past the window, `stale claim` — `no heartbeat <age> (since <heartbeat>) · <host>` — in its place, #227), elapsed and token counters when present, the file path, the dispatch control — and under it, for a tracker claim that is not a run's, live or stale, **Stop & release** or **Release claim** (#225, #227, `ClaimRelease`), a 28 px chip whose confirmation is `ui/Confirm` drawn inline in its place, never a second overlay. Between the dispatch control and that one, for an open item carrying the plan-review mark, **Approve plan** (#367, `PlanApprove`): on a tracker item the same 28 px chip and inline confirm — `Approve the plan on <id>? The next tick, or Execute here, can then run it.`, `Approve` / `Keep in review` — then a `plan approved` note in the claim note's 12 px `--ink3`; while the modal shows no text, or a text the server named no hash for, the chip is disabled over a sentence in that same note saying why and what to do (#884); on a files item no request, the line `Approve from a Claude session — the board never writes item files.` over a `Copy prompt` chip that reads `Copied` for two seconds, the prompt drawn below in 12 px `--ink2` for selection by hand when the clipboard is missing or refuses. Between the dispatch control and `Approve plan`, for an open tracker item whose `in-review` label no open PR answers (`inReviewNoPr`), **Lift review** (`ReviewLift`, the in-review-without-PR spec), under the block's whole sentence as visible text in the claim note's 12 px `--ink3` — `in review, but no open PR references this item — execute/<n> is not on origin, last executed on <host>` (#995), since elsewhere it is only a tooltip — and gone once the lift succeeds: the same 28 px chip, titled `remove the in-review label so this item can be executed again`, and the same inline confirm, `Lift review` / `Keep in review`, whose sentence is read off `GET /api/items/held` when it opens — `Checking this machine for execute/<n>…` while the read is out, `execute/<n> still holds work for <id> on this machine — push it and open a PR instead. Lift anyway?` when a branch or worktree is found, `No execute/<n> branch or worktree here. Work left uncommitted in a checkout, or on another machine, does not show up — lift only once you know it is gone or pushed.` when neither is, and `Could not check this machine for execute/<n>. Lift only once you know the work is gone or pushed.` when git could not be asked or the read failed, those last two with `It was last executed on <host>.` after their first sentence when a machine is recorded — Lift enabled in every one of them, since the read informs and never decides; then a `review lifted` note in the claim note's 12 px `--ink3`. After the dispatch control, for an item on hold (`HoldClear`), the hold in the facts' own list — `on hold` with the run's reason as plain text keeping its line breaks (`the run recorded no reason` when it left none), then the run, the machine, the worktree and the branch, each only when the claim recorded it — and under it **Clear hold**: the same 28 px chip and inline confirm, whose sentence says what clearing means for a parked item and for one with questions, `Confirm` / `Keep on hold`, then a `hold cleared` note in the claim note's 12 px `--ink3`. Body: the rendered Markdown at §8.1's scale — 15/400 body, 19/500 headings, code spans on `--steel` — and over it, only when it applies, a `role="status"` line (`.item-body-notice`): `the plan changed while this was open`, or that the item changed and its text could not be read again (#884). That line, and `item file unavailable` when there is no text at all, each stand over a 28 px `Read again` chip.

There is no run modal, and the reason is where the run's own reading already lives. Everything a run modal would have drawn is §8.4.1's detail sheet, always beside the list rather than behind a click — which is also why that sheet, and not a modal, is the one surface able to carry `RunControls` at all: a modal a reader opens and closes has no standing place to hold a Pause or a Resume across the length of a run the way an always-visible sheet does. Its contents stay §8.4.1's alone; this section names it only to say why `Modal` is composed by the four surfaces that need opening and closing, the item, the Jira issue, the mention and the reply editor, and not by the run. The Jira issue modal is the second composer and not a second design (the mention modal is the third, on the same terms, and the reply editor the fourth), and it is right for the reason the run is wrong: it is the same sidecar reading — a facts column and a body — of a ticket instead of an item, opened, read and closed, and it holds no run state, so there is nothing in it that needs a standing place across the length of a run. The Stop's confirmation (bug-53) is not a second modal either: `Confirm` draws inline, in place of the chip that opened it, with no scrim and no lift — a box over the Runs page would sit on top of the very run it is asking about; its composers are the run's Stop, a groom group's stop (§8.3), the item modal's claim release, Clear hold, Lift review and plan approval, Settings' Dashboards page, the board sheet's `Delete board` (§8.9.3), the Skills card's `×` (`JiraSkillsGroup`, §8.9.3) and the Jira modal's `Stop session` (§8.9.2). `Popover` — eleven composers since Jira review skills: the tracker strip's panel, the band's two, the Jira chip's (§8.9.4), the Jira board's picker (§8.9.1), the board sheet's roots search (§8.9.3) `Run ▾`'s panel (§8.9.1) the Jira modal's Move-to panel (§8.9.2) `SessionOpen`'s `Session actions` menu (§8.9.1's deck card and §8.9.2's session card) and `PrActions`' `Merge menu` (§8.11, the split Merge beside every pull request) and the Delivery row's `Review menu` (§8.9.6, the split's `More reviewers` chevron or the ghost `Review ▾`) — is the one other thing that floats, and it is not a modal either: it hangs under the control that opened it with no scrim, a hairline border and the tooltip's small `0 8px 24px` lift (§5) rather than the shell's, and it joins `useDialogEscape` without being counted among the ten dialogs, as `Confirm` does.

**Sheet.** `FormSheet` is `LaunchSheet` and `OrchestrateSheet`'s shell, both keeping every step and field they already have, and since Jira phase 2 `JiraBoardSheet`'s, its third composer (§8.9.3), which draws no steps, since Jira phase 5 `JiraLaunchSheet`'s, its fourth (§8.9.5), which draws none either, and since the Dashboards card stopped editing in place `DashboardSheet`'s, its fifth (§8.6's add and edit forms — an `add dashboard` / `edit dashboard` / `edit home` kicker over the name, the fields in the body, a note, Cancel and Save in the footer), with no steps: scrim, air on every side, 620 px wide, the same shell lift as the sidecar modal, full-screen under 700 px. Controls are §8.6's 36 px family; both sheets open with the `RunOn` group when two or more machines exist — one chip-skinned card per machine with its 5 h and weekly `Meter`s, a not-offered card dashed with its reason in the card — and draw nothing otherwise; the orchestrate sheet's three-step header is a 13/500 stepper on a hairline, and Start stays on the last step alone. The `uncommitted` chip renders as an 11/500 `--amber` pill, its two consequences — absent from `main` is skipped, present-but-edited is executed on `main`'s bytes — still spelled out in words rather than left to the pill's colour alone.

The orchestrate sheet has two sides, a track `Segmented` reading `Execute | Groom` at the left of the stepper's row, which wraps on a phone. Execute is the three steps
below. While a run is live or starting the sheet opens on Groom, Execute is disabled and a note says why, since a phone shows no `title`. **Groom** has two
steps, `items` and `modes`. Items: a checkbox per section with its count (`Bugs 6`, `Ideas` the one that opens unticked) and `11 of 28 selected · 1 session`,
the two pinned to the top of the scrolling body on `--strip`, then the more-than-8 warning in 12 px `--amber-ink`, then a row per item in the execute list's own
shape: checkbox, id, a title that wraps in its column, `groom`. An archived item has no row. A blocked row stays, its checkbox disabled, its reason under the title in 12 px `--ink2`. Modes
is what a single groom offers, and refused items are listed there under the error, one line each. Mock: `2026-12-29-multi-groom-mockups/groom-sheet-items.jpg`.

The orchestrate sheet's items step opens with the points row: `max points` and its 36 px `Select` (§8.6) at the left, the count of what is ticked and its points
at the right, wrapping to two lines when the sheet is narrow. What the limit hides is one muted note on the line below, beside `select all`, drawn only when
something is hidden. The list is the groomed items alone; an ungroomed one is on the Groom side. A row on hold stays listed, its checkbox disabled and unticked, with the reason on a line of its own under the title, in the title's column, in 12 px `--ink2`. In a
row the score sits between the title and the action word, right-aligned at a fixed width in tabular digits, so the numbers read as a
column; `—` is an item nobody scored. It is plain text and never a pill or a tone: a score is not a state. The `uncommitted` pill follows the title's last word
and wraps with it, so nothing stands right of the action word and the column holds on a flagged row too.

**Drawer.** Since #298 the shell is ui-kit's `Drawer` (`github:futin/ui-kit`, reached through its `ReleasesDrawer`), not a file here — this board themes it
through the `--uk-*` block in `styles.css` (`--uk-z: 80`, `--uk-zoom`) and passes `narrow` from `useNarrow()`, because the kit's CSS has no media queries. Its
geometry, panel edge and lift are the kit's and the same in every app (§8.10; ui-kit's README); this board restyles none of it. It stacks above the modal and the sheet, because it opens from the rail with either of them still open.

`useDialogEscape` (`client/src/hooks/useDialogEscape.ts`) is untouched in mechanism: one owner, a module-level LIFO stack, the topmost entry closes and nothing else. What changes is the count it ranks. Its own comment named four dialogs before this redesign — `ItemDrawer`, `LaunchSheet`, `RunDrawer`, `OrchestrateSheet` — and reads **three** after it: the item modal and these two sheets. Jira phase 2 makes the count **five** — the Jira issue modal and the board sheet joined through the two shells, exactly as the next sentence promises a fourth surface would. One further step landed with the overlays: the three no longer call the hook themselves, the two SHELLS do (`Modal`, `FormSheet`), so a fourth surface opened through either joins the stack by construction rather than by remembering to. `RunDrawer` does not hand its slot to a renamed surface; it leaves the stack outright, because its content is now §8.4.1's detail sheet, sitting inline on the Runs page beside the list rather than opening and closing as a dialog at all — there is nothing left there for Escape to close. The rule survives every surface that has ever carried it. The What's new drawer makes it **six**: `ReleasesDrawer` joined through the third shell, `Drawer`, the same way — until #298 moved that shell into ui-kit,
since when the wrapper calls the hook itself and hands the kit `closeOnEscape={false}`, the one surface that joins by remembering to. `Confirm` joins the stack too while it is drawn, and is not counted among the dialogs: it is not a dialog, but Escape is still the stack's key and not a listener of its own. Jira phase 5 makes the count **seven**: `JiraLaunchSheet` (§8.9.5) composes `FormSheet`, so it joined by construction like the board sheet did, and `JiraView` hosts it once, after the issue modal, so a launch from the modal's `Run ▾` ranks above the modal and one Escape closes the sheet alone. The Dashboards sheet makes it **eight**, `FormSheet`'s fifth composer, joined the same way.

### 8.8 Motion

Seven places on this board move on their own, and one mechanism covers them rather than seven separate ones:

- A live `Dot` breathes a ring — `Dot`'s own `breathe?` flag (the design spec's §12.2, per §8.2's one-home rule) rather than an animation local to one surface, so every live `Dot` on the board earns the same motion for free.
- The **stage track**'s current node (§8.4.3) pulses the 3 px ring already stated there as one of its four node states; this section is where its behaviour under reduced motion is decided, not where its look is drawn a second time.
- A **needs-you control** fades into place rather than snapping in: the crashed run's `Resume run` (§8.4.1's detail sheet head) and the Watchdog page's Resume control (`RunControls`, §8.4.2) are gated by the one function, `watchdogStoodDown`, and mean the same thing wherever they appear — the sweeper has given up and a person is the only path left — so both arrive by fading into a slot the layout already reserves rather than shoving the row beside them.
- The **wordmark's cursor** (§8.0) blinks while a run on this machine is working — `.rail-cursor.blink`, the one class `SideRail` adds from `working`.
- The **PR track's `run` cell** (§8.11): `.prs-track-cell[data-tone='run']` slides diagonal stripes (`prs-slide`) behind the word, the one motion a checks, base
  or merge cell has.
- The **merging tile** (§8.11): while a merge of a pull request is in flight its status tile turns an arc, `.prs-spin`, in place of the checks mark.
- The **refresh icon** (§8.11): the band chip's, Cards' head icon's and the List repo chip's icon turn the same `.prs-spin` arc while their press is in flight.

All seven are silenced under `prefers-reduced-motion: reduce` through the same pattern this codebase already uses, not a mechanism written new for this redesign: a blanket `@media (prefers-reduced-motion: reduce)` rule (`client/src/styles.css`, the `* { animation-duration: .01ms !important; … }` rule in the "quality floor" section) cuts every animation's duration to near zero and runs it once, which freezes it on its LAST keyframe rather than cancelling it — wrong whenever that last frame is not the element's resting state. Two elements already needed the fix for exactly that reason: an explicit `animation: none` after the unconditional rule, in whichever reduced-motion block sits nearest it, carrying `!important` whenever that unconditional rule outranks it on specificity. `.board-card-stage-glyph` is the worked example: its override sits in the quality-floor block itself, and its unconditional rule is `.board-card-stage .board-card-stage-glyph`, two classes deep, so plain source order cannot win and the override needs the flag. `.run-track-dot-current` / `.run-track-node[data-in="live"]::before` need neither: each shares its selector with its own unconditional rule earlier in the stage-track section, and that section's own reduced-motion block comes after both, so source order alone settles it. The four this section names carry the same explicit override, each judged per selector and each in a one-line reduced-motion block beside its own rule: `.ui-dot-breathe`, the stage track's `.run-track-dot-current` (the stage-track block above), `.run-controls-needs-you` (the run-controls section) and `.rail-cursor.blink` (the shell section), none of them needing the flag, because each shares its selector with the unconditional rule it corrects and comes after it — a cursor frozen on `opacity: 0` would read as no wordmark at all. The three the PRs page added carry a resting frame rather than a frozen one (each in a one-line reduced-motion block beside its own rule): the `run` cell's stripes are drawn still (`animation: none`, so the cell keeps its amber pair and its stripes without sliding), the merging tile swaps its turning arc for the static merge glyph (`.prs-tile[data-tile='merging'] .prs-spin` hidden, `.prs-merge-rest` shown, since an arc frozen mid-turn reads as a broken circle), and the refresh icon rests unrotated (`.prs-spin { animation: none }`). `test/guards/motion-style.test.ts` drives six selectors from one table — those four, the `run` cell's and `.prs-spin` — and asserts the glyph's `!important` beside them so that "only where it is needed" stays a judgement rather than a habit. Every citation here is a file and a selector, never a line number: `grep -n` on the selector finds it wherever the file has grown.

### 8.9 Jira

The Jira section: a rail row between GitHub and Runs, drawn only while `GET /api/jira` says the site is configured, with a Board/Sessions/Mentions/Setup tree
that is its only page switch (§8.0). It is a parallel section and not a third source beside Files and GitHub, because a Jira issue does not fit `BacklogItem`'s
sections, statuses or ids. It draws in the Board's and Settings' language: every surface composes an existing component or primitive, and one small `.jira-*`
family covers only what a Jira issue has and a backlog item does not. The picked mocks are `BoardB.html`, `IssueModal.html`, `Setup.html`, `BoardSheet.html`,
`NewBoard.html`, `BoardsTen.html` and `Trackers.html` (`docs/superpowers/specs/2026-10-15-jira-mockups/`); where the spec and a mock differ, the spec wins. The
browser never talks to Jira: no avatar image, no fetched link, and the one link out on each surface is the issue's `url` exactly as the server built it, in a
new tab with no referrer.

**Shared pieces.** A state has one tone on every row that carries it (`lib/tones.ts`), drawn as a `.ui-stripe` edge or a `.ui-stripe-dot` and never as the only
carrier: the state's word sits in the row. Every page that filters uses one `FilterBar` funnel whose foot reads `Showing N of M` with `Clear`, so there is one
place the count of what is showing is printed.

#### 8.9.1 Board

Cards in columns, `BoardB.html`: §8.3's Board read as a Jira board. Rejected: the roots as groups with their subtasks nested under them (`Main.dc.html`),
because the hierarchy took over the column's job, and a column has to say one thing.

**The lanes** (mocks `Board.dc.html`, `BoardDeep.dc.html`). One lane per parent, each a header over its own three cells, so a column still says status and the
lane says whose child a card is. Rejected: one card per top with its children folded inside it, which hid a card's parent behind a count and cut the page by
status before parent. An on-board parent's header is that issue's card laid out as one row (rejected: the mock's reduced header); an off-board parent's shows
only what a child told us about it, tagged `not on this board`.

**Columns.** Three, one per status category, each cell a tile that names itself; a page-wide column header over them was one header too many. Rejected: a column
per status name, built and reverted (#576), since the tile already separates the states the user cares about and the card's own word says which status it is. A
category is a verdict about progress and not a backlog type, so no ramp hue reaches it.

**The drag** (mock `drag-over-zones.jpg`). A lifted card drops only on a transition of its own lane, never on a column or another lane; a refused write puts it
back with the server's sentence under its title, readable without hovering.

**The band.** The line under the board's name is fact pills (mock A). No Orchestrate: nothing on a Jira board is a run.

**The picker** only picks. Rejected: the mock's `Edit` and `New` in the same panel, because a picker that also edits is a second Setup page with half its
controls.

**Filters.** The Board's `FilterBar` without its sort half, Archive's precedent (§8.5): the lanes have one order, and a sort would only reorder what the cells
already make scannable. Matching is per issue.

**The deck and the view switch.** A deck of the live sessions sits over the lanes, and a session's card also stays in its lane. `Board | List` is a view of one
board and never a page, so the rail stays the only page switch (§8.0). Rejected: a second row of chips under each deck card for Unlink and Stop; one `Session
actions` menu holds every action, and Detail's session card draws the same one. The List (`Main.dc.html`) is the same lanes as rows of one table, uncut, since a
list that hides rows cannot be scanned by eye. Its `Run ▾` shows on a row's hover or focus, so a page of ink buttons never stacks up, and stays in the DOM and
tabbable.

**The session table and the Sessions page** (mocks `SessionsB.dc.html`, `SessionTable.dc.html`). Jira › Sessions is a rail page of its own, one row per session,
Live then Ended, and the one place an ended session, or one on a ticket off the board, is a row.

**The card** is §8.3's card, composed and never restated, plus what a Jira issue has: a head (type tile, key, crumb, priority), a person's disc, the raw status
word, an age and the worktree chip, a fact about the ticket and not a control. No crumb names the parent: the lane header does. The priority pill folds Jira's
five-colour scale into the board's own red, amber and grey, so the card keeps one palette.

**Run** is one button that only opens the menu, and every pick opens the launch sheet first (mock `RunButton.dc.html`). Rejected: a split whose main half ran a
default action, which skipped the sheet and with it the model and effort the Run starts on. It is never hidden while agents are off. **Run on** (mock
`run-on-toggle.png`): a sub-task's menu can run its parent story, which owns the branch and is usually on no board; a story under an epic gets no toggle.

**Delivery** on a card, deck card and band is §8.9.6's, and the `@ N` **mention mark** is §8.9.7's: pressing it opens the mention modal and never Detail.

#### 8.9.2 Detail: the ticket body, the modal and the ticket page

One ticket reading, two frames (mocks `docs/superpowers/specs/2026-11-19-jira-detail-tabs-mockups/Main.dc.html` for the page, `B-Modal.dc.html` for the modal,
`States.dc.html` for the edge states): `JiraTicketBody` draws heading, summary strip, tabs and panes for both, so the two cannot word one ticket two ways.
Rejected: the modal's two columns, Agent and Ticket, where a ticket with three MRs, two live sessions and twenty children pushed what the reader came for a
screen down.

**The modal** is §8.7's sidecar applied to a ticket, not a second modal design, with one column: a head band over the body. **Head:** the Jira-style crumbs,
whose parent is the ONE parent link, then `Open full page ↗`, `Open in Jira ↗` and `Run ▾`. A parent or child click swaps the issue in this same dialog, never a
second modal, and offers `← <key>` one step back (rejected: a breadcrumb trail, which grows with depth).

**The ticket page** is the same body at the main area's width, with no row in §8.0's tree: its address is `/?section=jira&ticket=<KEY>`, so it reloads and
pastes, and the browser's Back leaves it.

**The summary strip** holds what must be seen on every tab (a failed pipeline, findings to fix, a session waiting on its reader), and never `Run ▾`. It also
holds the two writes. The status chip is itself the Move-to control, because a status and the move out of it are one fact; its rows are named by the landing
status and apply on click with no confirm step. A refusal is one alert line under the strip, and the frame stays open: a `Jira refused: …` is something to read
and retry.

**Tabs:** `Ticket` · `Delivery` · `Agent` · `Children & comments`, the pick shared by both frames. **Ticket** is the description beside the facts the strip does
not hold. **Delivery** is §8.9.6's. **Agent** is the Run gate's line, one card per live session, then `History`, folded. A sub-task also names its parent's live
session, the way up to the child line's way down.

**Children and comments.** Two folds. Children is a tree of the fresh direct children with their descendants from the board's lanes (none on the page, which
mounts no board poll). Comments are not shown; the fold says where mentions are and links the issue.

**Worktrees** is a closed fold under the Delivery tab, or the Ticket tab when there is none. `Remove` copies the command and runs nothing, because the board
never writes git.

#### 8.9.3 Setup

Jira › Setup, `Setup.html` and `BoardsTen.html`: §8.6's Settings page applied to the boards this machine follows. A `Band` titled `Setup`, its sub-line naming what the page is and the files it writes (`~/.backlog-manager/settings/jira.json, gitlab-sync.json`), and, since settings-by-product, no pill in the right slot — the page holds a `this browser` card (`Launch defaults`) beside its `this machine` ones, so the scope is each card's pill and the sub-line ends ` · launch defaults in this browser`. Below it, cards composed from `SettingsGroup` / `SettingsRow` (promoted to `components/ui/` for this) in Settings' own two hand-balanced columns, folding to one at Settings' 1100 px rather than at a third breakpoint of its own: Boards over Repositories over GitLab on the left, the cards a person edits (GitLab since #527 — `GitlabSyncGroup`, one `Sync interval` row holding the `Segmented` `pill` GitHub › Settings' `Sync` card draws, scope `this machine`, the hint `<site> · every mapped repo, one sweep` or the server's refusal; drawn only once GitLab is configured and the status carries an interval); Skills alone on the right (phase 5), because Connection is no longer a card in a column but the banner above both. Rejected: boards as tiles with the query editor at the bottom of the page, and Setup as a rail entry of its own beside Jira.

**The connection banner** (`JiraConnectionGroup`, `.jira-setup-banner`, restyle spec §4.4), a headless `Sheet` named `Connection` (a `region`) above the two columns: a 36 px initials disc (no avatar is served, §8.9; `.jira-setup-av` on a magenta tint), `Connected as <name>` over `<site> · <token kind>` (scopes are not served and are not drawn), then three figures — `Last sweep`, `Every` and `Calls` with the last 429's age under it when there is one — and a health `Pill`, `Healthy` on `ok`, amber for a rate limit or an unreachable site, red for the rest, with the server's own error text in `--red` under the row. There is no pill before the first status read: `Connecting…` already says the state, and a green `Healthy` would claim what nothing has checked. The page still offers no control for the connection, and the line says `restart the server to change it`.

**Boards.** A `New board` chip in the card's head. One row per board, sorted by name with `off` boards last (spec §1 overrides the mock's order): the name over `boardRowLine`'s sentence — `2 roots · 1 query · 14 issues · every 1m · polled 12 s ago`, zero counts omitted, an `off` board reading `sync off · last polled <age>` — drawn as fact `Pill`s (`boardRowLine`'s `facts`: the same counts and `every 1m`) and, at the end, the age (`not polled yet` when the board was never swept), with the last sweep's failure in `--red` after it, and two 28 px chips, `Open board` (the rail's own navigation threaded down, §8.0, landing on the Board with that board picked) and `Edit`. From the sixth board (`JIRA_BOARD_FILTER_FROM`) a filter field sits above the rows, a substring of the name, per mount; below it the list fits on a screen and a search box is furniture. Settings that are not known draw one row in place of the whole body (`JiraConfigRow`, shared with Repositories and Skills): `loading…` before the first answer, `Jira settings cannot be read — <reason>` in `--red` when the server could not read them. No list, no form, no "none yet" sentence and `New board` disabled, because a save made then would go over data nobody can see. The tile wording `BoardsTen.html` and `NewBoard.html` draw is the mocks' alone.

**Launch defaults.** `JiraLaunchDefaultsGroup` — a `SettingsGroup` titled `Launch defaults` with the `this browser` pill (`pill=`, the Settings cards' prop): `Jira default permission` (the card had a `Jira default action` row beside it until 2026-12-11), moved off Settings › General › Dispatch (settings-by-product) because a Jira card's Run menu is Jira's. It writes `localStorage` through `useSettings`, never `jira.json`, and is not drawn until `GET /api/jira` answers `configured: true`.

**Skills.** Phase 5's card, under Connection: `SettingsGroup` titled `Skills`; settings never read draw the Boards card's one row (`JiraConfigRow`) and nothing else, and a store that goes down after that puts the row above the list last read, with every write disabled and an open editor's text kept (#1025). Two pinned rows first — the built-ins' labels (`Work it end to end`, `Open with the ticket loaded`) with an `Edit` chip where a skill's `↑` / `↓` / `×` sit and none of those three, because a built-in is code and not a stored row — then one row per skill in the Run menu's own shape (restyle spec §4.4): a `GlyphTile` (`play` and `document` for the built-ins, `sparkle` for a skill), the name over the slash command as a `.jira-setup-code` sub-line followed by the row's model and effort as its own quiet span (`· opus · high`, `· Settings default`, `· opus · default`, `· default · high`; the whole sub-line for a skill with no slash command; the 2026-12-11 per-skill model and effort mock, variant B, where the spec differs the spec wins), the whole template in the row's `title`, and no default mark: there is no default action, so no `default` badge and no `Make default` chip. A skill row (never a built-in, which stays pinned above) carries `↑` and `↓`, two flat 28 px `Chip`s 4 px apart (`.jira-setup-move`), labelled `Move <name> up|down`: a click swaps the skill with its neighbour and stores the whole order (`POST /api/jira/skills/order`), which the Run menu then follows. `↑` is disabled on the first skill and `↓` on the last, both while a write is in flight, while that row's `×` is asking, and after a landed move until the status reload answers, so no click acts on the list drawn before it; a refusal (409 when another tab changed the list) is the server's sentence under the add row, like every other. Arrows over drag-and-drop for the reasons the Orchestrate order step and Settings › Dashboards chose them: keyboard-reachable, no library, testable. At phone width (≤ 700 px) every Skills row wraps: the name keeps the first line beside its tile and the controls sit under it, pushed right, since the three controls left a skill name two letters wide. "Mono" on this page means the code-span treatment, `.jira-setup-code` (`--steel` fill, `--ink`, 4 px radius), never a second face (§8.1 allows none). The template's two-line clamp is gone: the template is a sub-line on the Run menu and nowhere else to read, and a clamp only hid the part a person was checking. The `×` asks through `ui/Confirm` inline in its place, one row at a time. The add row stacks a 36 px name field, a `.sheet-prompt` textarea for the template and an `Add` chip, disabled until both hold something after trim; a refusal is the server's sentence in `--red` under it and changes nothing. The hint lists the three placeholders (`{key}`, `{url}`, `{repo}`), says a template without `{key}` gets the ticket key on a line after it, and says a skill has to exist in the repo or the Claude install and that this list only names it. Jira › Setup › Launch defaults holds `Jira default permission` alone, drawn only while the status says configured. The pair a row shows is the one the launch sheet preselects (spec 2026-12-11), so every built-in that starts a headless session — `Work it end to end`, `Open with the ticket loaded` and the Review bot — gains an `Edit` chip like a skill's; a value stored outside the model or effort lists reads as `Settings default` for that field alone.

**Run and Review groups** (Jira review skills spec §2; mock `Review-Skills.dc.html`). A skill carries a group, and the card draws one at a time behind a
two-segment switch under its head — `Run <n>` | `Review <n>`, the counts from the list, Run pressed on every render (not persisted) — with the group's one-line
explainer under it (`Run skills show in a ticket's Run ▾.` / `Review skills show in an MR's Review ▾ and start on that MR's source branch, never a new one.`).
Each group has its own pinned `Built in` head: Run keeps the two pinned rows above, Review has one, `Review bot` over `request a review, or fix what it found`,
with an `Edit` chip for its pair, no `↑` / `↓` and no `×`. Then `Your run skills · <n>` / `Your review skills · <n>` (no head at zero), the hint `↑↓ to
reorder · order = menu order` while the group holds two or more, and the rows; `↑` and `↓` move a skill inside its group's slice and the card still posts the
whole list, so the first row's `↑` and the last row's `↓` are disabled within the group. A group with no skills draws `No review skills yet.` under its built-in
row (Run draws nothing extra). The add row sits under the shown group and adds to it, its placeholders per group (`Groom
ticket` / `/jira-groom {key}`; `Claude code review` / `/code-review high {mr.url}`) and its hint per group: Review's reads `Fills in: {key}, {mr.url}, {mr.iid},
{mr.source}, {mr.target}, {mr.project} · a template without {key} gets the ticket key on a line after it`. The `×` confirm names the menu that loses the skill
(`A card's Run menu stops offering it.` / `An MR's Review menu stops offering it.`).

**The inline editor** (`SkillEditor`, spec §2). Each skill row gains an `Edit` chip beside `↑` / `↓` / `×`. It swaps the row, in place and not in a sheet, for
the add row's two fields pre-filled, a `Group` label over a two-segment `Segmented` `pill` (`Run` | `Review`, with `Review: shows on an open MR, works on its
source branch` under it while Review is pressed) and the chips `Save` (a 28 px `Chip`, disabled until the name and template hold something after trim) and
`Cancel` (flat). `Save` posts the skill with its id, so the id and list position are kept, and closes the editor; a refusal is the card's alert row and the
editor stays open. One editor at a time: opening another, or asking `×` on a row, cancels the first. Escape cancels it through `useDialogEscape` — the card's
alert row is cleared with it — except while a write is out, when Escape and the Run | Review switch are held as `Cancel` is, so a refusal lands on the typed draft — and a group change moves the skill to the other segment while the shown segment stays where it was. After the Group switch the editor draws a `Model` and an `Effort` `Select` (first option `Settings default`, then the `MODELS` / `EFFORTS` aliases as their labels, stored as the bare alias) with the hint `preselected on Run · still changeable there`, before `Save` / `Cancel`. A built-in's editor is the head, those two selects and `Save` / `Cancel` only — no name, template or group, which are code — and saves through `POST /api/jira/builtin-models`.

**The board sheet.** `JiraBoardSheet`, `BoardSheet.html` and `NewBoard.html`: `FormSheet`'s third composer (§8.7), one sheet for new and edit — titled `New board` under a `new board` kicker, interval `1m`, `Create board` and no delete for a new one; the board's own name under `edit board`, `Save` and `Delete board` for an edit. Three sections on hairline rules, each a 15/500 title over a 13 px `--ink2` line saying what it is for:

- **Name & sync** — two `SettingsRow`s, the name in the 36 px text field and the interval as a `Segmented` `pill` over `SYNC_INTERVALS`, the control GitHub › Settings' `Sync` card draws for a GitHub repo's interval, so the two read alike.
- **Roots** — one 32 px row per key, the key at 12/500 `--ink2` and a `×`, then a search field whose 420 px `Popover` lists `/api/jira/search` answers (a key already on the board inert, reading `already a root`); a pick adds the key. A row reads the key alone, because only the key is stored, and the mock's `· 7 under it` has no source (spec §1).
- **Queries** — the four chips `+ Assigned to me`, `+ Open in current sprint`, `+ Unresolved in a project…` (which reveals a project `Select` in place) and `+ Custom JQL`, and one row per query: the label, the JQL in a 13 px textarea, and the check line under it — `4 issues match · checked 3 s ago` in `--green`, or Jira's parse message in `--red` with the textarea's stroke `--red` too — checked 500 ms after the last keystroke.

The footer: a 12 px `--ink3` note (`polled right after you create it` / `polled again right after you save`), `Delete board` (`danger`, edit only, asking through `ui/Confirm` inline in its place), `Cancel` (`flat`), and the action (`ink`), disabled with a title until there is a name and at least one root or query, reading `saving…` for as long as the server takes to sweep the saved board (at most 20 s). A refusal keeps the sheet open with every edit where it was and the server's sentence in `--red` under the footer. While a save or a delete is out nothing closes the sheet: Escape and the scrim do nothing, and ✕ and `Cancel` are disabled (`FormSheet`'s `busy`, which `DashboardSheet` passes too).

**Repositories.** One row per mapped path (`RepoRow`) — the project key as a `Pill` whose `title` is the project's name, so the name is one hover away and not repeated beside a key every Jira user reads (`PAY · Payments` survives only on the unmapped-project warning row), the path in `~` form as a `.jira-setup-code` span, an `N worktrees` toggle chip when this is the path's first row and it has trees, and a `×` — then a `--mustard` warning row for each project with issues on some board and no path, in the spec's words (`no repository yet — PAY cards cannot Start until a path is mapped`, spec §1's override of the mock's), then the add row: a project `Select`, a path field and `Add`. Mustard, not red: an unmapped project is a step not taken yet, not a failure. Settings never read draw the Boards card's one row (`JiraConfigRow`) and nothing else; a store that goes down later draws it above the rows last read, writes disabled, typed text kept (#1025). A refusal is shown under the add row in the server's words and changes nothing locally — the card only ever draws what the status says is stored.

**A path's defaults** (Jira repo/branch, spec §5.1). Under the FIRST row of each distinct path — the defaults belong to the path, not to a project, because one checkout can serve two, and the toggle and the worktree list follow the same once-per-path rule — one wrapping line: a base field (placeholder `e.g. develop`, the path's branches offered as a datalist once the row's one `/refs` read lands), a wider pattern field (placeholder `{key}-{slug}`) and a `Save` chip, posting both values to `/repo-defaults` with an empty field sent as `null` (unset, so the sheet falls back). A pattern `patternProblem` refuses is a hint under the line and never disables `Save` — the server is the judge; a repository the board cannot read says `branches unavailable — <path> <reason>` there, with both fields still usable. A refused save is the server's sentence in the add row's slot and changes nothing.

**A path's worktrees** (M7, the repo/branch final review). Under the same first row, behind the `N worktrees` toggle (collapsed, absent at zero; headed `Open worktrees beside this checkout`) and no longer a stacked row with a count `Pill`: every tree the path has open beside its own checkout (`repoWorktrees`) — ticket or not, detached included — as §8.9.2's own rows (`JiraWorktreeRow`), without the repository column, which is the row above, and in this Setup variant (`projectKey` passed) with a state `Pill` and a ticket `Pill` and the path as a code span; the issue modal's rows are unchanged. The card and the modal find a tree by the key its branch carries, so a Continue on `develop` makes a tree neither shows; this list is where it is still seen and its `Remove` still copied. A row a live session's key is on (`treeLiveKey` over `liveTicketKeys`: any live link, a Run's, a branch's or a manual one, a `starting` reservation, or a confirmed `status.live` entry whose session the sessions payload does not link yet) is disabled and titled `a session is running on <KEY>`; a key-less tree cannot be tied to a session and keeps the title that says so. `/worktrees` is read on mount and again only when the set of mapped paths or of live keys changes, never on a status reload, and the last answer stays drawn while a re-read is out; a path with no tree, or a failed read, draws no row.

**Connection.** A report of the server's `.env` and nothing to set: `Site`, `Signed in as` (the name Jira gives, never an e-mail; in `--red` with the reason while access is not `ok`), `Token` (`classic` or `scoped`, whose hint names the three scopes a scoped token needs and does not claim to have checked them — spec §1), and `Last sweep` (`every 15 s` or `idle`, `· N calls`, then `· last 429 <age> ago` in `--red` inside 15 min or `· no 429 since start`), closing on `restart the server to change it`, because a control here could only lie.

#### 8.9.4 Chip and the Sources card's Jira row

**The status pill.** `JiraChip`: §8.0's GitHub status pill a second time, on the same `.tracker-chip*` classes — one look, because a second family for the same
pill is how two of them come to disagree — drawn after it in the strip and only while Jira is configured. A 28 px `StatusPill`: a dot, the word `Jira` and the
age of the newest board's last poll. The tone is `serviceTone` over `jiraDown`: red only when access is neither `ok` nor `rate-limited` (`jiraDown`); grey
while no board with sync on has been polled; amber while access is `rate-limited` or a board is overdue (polled more than twice its own interval ago); green on time.
`JIRA_429_RED_MS` feeds neither the pill nor the popover — only the Connection card's `sweepLine` reads it, through `recent429`. The old `Jira · <first name>`, the 26 px avatar, the
`POLL` and `CALLS` meters and the caret are gone. The accessible name is `Jira: on time|late|down`, or for a grey pill §8.0's two words, `nothing connected` with no board, or `settings unreadable` when the
server could not read the boards (`configUnreadable`) — with no age, for the reason §8.0 gives (#230).

Its popover is `Popover` at 330 px with the same `ServiceHead` as GitHub's, and like it no longer "a reading with no links and no buttons" (spec §3): the
identity disc and name, `● connected · acme.atlassian.net` (`not connected` when red), `Sync now`, and two figures — `Last sweep` (`12 s ago · every 15 s`,
`idle` while the poller is not armed, `settings unreadable` in place of both when they are, over `Jira settings cannot be read — <reason>` in `--red`) and `Calls` (the last tick's spend and `no 429 since start` or `last 429 12 s ago`). The access phrase in `--red`, with
Jira's detail, follows when access is not `ok`, worded by the Connection card's own `sweepLine` and `accessPhrase` so the two surfaces cannot word one fact two
ways. Then one row per board — the name over `polled 12 s ago · every 1m` (`last polled · sync off` for an `off` board) with its failure and a refused sync in
`--red`, wrapping rather than truncating because a failure's sentence is what a person acts on — and a sync icon at its right (`Sync <board>`). Last, one link,
`Jira setup ↗` (`onOpenSetup`, the shell's pair). **Spec §5 deviation: `Sync now` is site-wide.** The spec's per-row sync is drawn, but the head's button posts
`POST /api/jira/sweep` with no board — every board, through `useSweep` — and a 429 there reads `Jira asked to wait until HH:MM` and blocks it. A board's icon
keeps #472's own call, `POST /api/jira/boards/sweep { id }`, which is NOT refused in a 429 window or while the poller is idle, because a manual-only (`off`)
board is the one an icon exists for; so a row stays enabled when `Sync now` is blocked. GitHub's rows keep `{ repo }` on the one route. In-flight board sweeps
live in one module store (`useJiraBoardSweeps`), not the popover, so closing and reopening it mid-sweep still says `syncing…`, and a sync pressed on the
Board page's band (§8.9.1) reads `syncing…` here too.

**The "this page" row.** One row at most wears a left-to-right amber wash built from tokens (`--amber-solid` mixed into `--strip`, `data-here`): the one the
page on screen shows — the Mentions row on Jira › Mentions, the picked board's row (`pickBoard` over the stored pick) on Jira › Board and Sessions, and none
on Setup, the ticket page or outside the Jira section. The wash follows the page so it answers "which of these am I looking at", rather than singling out one
row for good.

**The Mentions row** (Jira mentions phase 1; mock `Sync.dc.html`). Under the board rows, while the mentions check is armed, one more row on the board rows'
shape: `Mentions · N` over `checked 1 min ago · every 3m` (`checkedAge`, §8.9's one exception to `pollAge`), `· newest 100 tickets checked` when the check
was truncated, Jira's failure in `--red`, and the board rows' refresh icon, which checks mentions only (`sweepJiraMentions`, `POST /api/jira/mentions/sweep`).
It wears the amber wash only on Jira › Mentions (above). It reads the status payload's `mentions` summary and never calls the page's hook; a `null` summary — not configured, or a site the check does not support —
draws no row. The head's site-wide `Sync now` sweeps the boards AND checks mentions.

Below 700 px the pill moves into the rail bar beside GitHub's, one element in one home as §8.0 says; both drop their age there, so ☰ keeps its 36 px.

**The Sources card's Jira row.** Settings › General › Sources (§8.6) closes on one read-only Jira row in every state — `configured · acme.atlassian.net · 2 boards` (`settings cannot be read — <reason>` in the count's place when the server says so), `not configured`, or `checking…` / `unavailable` before Jira has answered, under a `StatusPill` — and carries no control of its own: a board's interval is set on Setup's Boards card beside the roots it polls, and a second picker here would be a second writer of one setting. While Jira is configured the card adds a `Jira setup` `.set-link` — `onOpenJiraPage('setup')`, the shell's pair threaded down from `App`, never a switch of the card's own — so it opens exactly what the rail's tree entry opens. The old `Trackers` row wrote `Jira › Setup` as text for the rail rule; the threaded pair is what lets a link keep that rule.

#### 8.9.5 Launch sheet

`JiraLaunchSheet` (Jira phase 5; spec §7): `FormSheet`'s fourth composer (§8.7), the one extra tap between a ticket and a running Claude — dispatch edits code in another repository with nobody at a terminal, so this is where the prompt is read before it is sent. It is the board's `LaunchSheet` read for a ticket, and composes the same primitives: scrim, air, 620 px, the shell lift, full-screen under 700 px, §8.6's 36 px controls and the `.sheet-*` field family. The header is a `run` kicker over `<KEY> · <summary>`; the footer is a `launchFootLine` (`Starts in <repo>`, then `on a new worktree`, `on <branch>` or `on the checkout itself` once the branch section has a ready choice; absent before a repository is picked), `Copy prompt` (`flat`, 28 px, reading `Copied` for two seconds, absent without a clipboard API) and `Start session` (`ink`, reading `starting…` while the request is out) — the line says where the session lands so the last click is not a guess (restyle spec §4.5). Escape and the scrim are the shell's, and the sheet is hosted once, in `JiraView`, after the modal (§8.7).

With the settings store down under an open sheet, the sheet keeps the settings it last read and everything typed, a `.sheet-blocked` line at the top says why, and Start and the Repository pick are disabled (#1025).
A repository unmapped under an open sheet, clicked or chosen by the sheet itself, stays picked and drawn, with `<path> is not mapped to <PROJECT>` as a `.sheet-blocked` line under it and Start held.

The fields, top to bottom: **Action** (three picture tiles in a `role="group"` named `Action`, each an `aria-pressed` button over a `GlyphTile` — `End to end` (`plan, change, test, PR`), `Ticket loaded` (`you drive`) and `A skill`, whose sub-line is the picked skill's name or `N on this machine` and which is disabled and titled `no skills on this machine` at zero; pressing it with none picked takes the first skill, and a `Skill` `Select` follows only while a skill is the action. A group of buttons and not a radiogroup, for `Segmented`'s reason: each press applies at once. Seeded from the row picked in the `Run ▾` menu — the sheet reads no default action, there is none); **Repository** (the mapped paths: a static line in `~` form when there is one; a `Segmented` of the basenames when there are two to four with distinct ones, the full path as each button's title, and NO option pressed until one is picked — unless the ticket's last session worked in one of them (#503), which is then pressed, and the sheet's first line is a `.sheet-note`, `Prefilled from the last session · <age>`, drawn whenever Open in, the repository or the branch was taken from that session ([jira.md](../docs/subsystems/jira.md)); a `Select` opening on `choose…` for five or more or for basenames that cannot tell two checkouts apart — in every several-path shape the preview waits for a pick rather than guessing); **Prompt** — an editable `.sheet-prompt` textarea in a code box (`.launch-code`) with a `Copy` chip inside it, the foot's handler under a fixed accessible name, seeded with the server's own composition (`GET /api/jira/prompt`; the sheet never builds one), or the server's refusal in the `.sheet-blocked` line with Start disabled, or `loading…` / `choose a repository to see the prompt`. Once the reader types, the box is theirs: Start sends the text as `prompt` and Copy copies it, a later preview never overwrites it, and a `.launch-prompt-meta` line under the box draws `edited · <n> / 4000` in 12 px `--ink3` (`--red` over the cap, Start then disabled with `prompt too long`), `the generated prompt changed — Reset to take it` once the preview moved on, and a 28 px flat `Reset` chip at its right end; typing the text back to the generated one drops the edit. The session is linked to the ticket either way; **Assign to me** and **Move to**, side by side — a `Switch` and a `Select` opening on `leave as is`, both off, the server applying them BEFORE the spawn — assign, then transition, then the session — so a write that landed stands if the spawn then fails; **Permissions**, **Model** and **Effort** on one row, permissions seeded from the action (`plan` for `context`, `acceptEdits` for `execute`) and clamped to the dashboard's ceiling, model and effort seeded from the action's stored pair (the skill's own, or the built-in's from Jira › Setup), else Settings, and never the last launch — each follows the action tile until the reader picks one, and a pick survives a tile switch; and **Remote control**, a `Switch`, for the reason §8's standing rule gives (a raised control marks a state, and this one persists for the session it launches).

**Branch** (Jira repo/branch, spec §5.3, §5.6), under Repository and above Prompt — where the session will work. A `Segmented` of `New` / `Continue` / `No branch`, `No branch` absent for `execute` (an execute with no tree would commit on whatever the mapped checkout holds); each mode keeps its own fields, so flipping away and back returns what was typed. Under it the age of the list, `as of last fetch, N min ago` or `never fetched` (`fetchAgeLine`), at 12 px `--ink3`: the board lists refs and never fetches, so the reader is told how old they are. `New` is a base `Select` (seeded from the path's stored base, else `origin/HEAD`, else the checkout's own branch) and a name field (seeded from the path's pattern); `Continue` is a `Select` grouped `this ticket` (the branches that carry the key), `worktrees` (held by a tree other than the mapped checkout), `local` and `remote` (on `origin` only), with a search field (`.set-text`, `search N branches…`) over it and over the base `Select` — a big repo lists hundreds of `origin/*` branches; every term must match, `Enter` takes the first match, an `N of M` or `no branch matches` count says what is left, and searching never changes the choice on its own (`branchPickerOptions`, `BranchPicker`) — with the word `behind` or `diverged` beside it (`.sheet-static`, 11 px `--ink2`, titled with what it compares) on one `.jira-branch-line` — the session starts from the local tip, so a stale one is worth a word. A repository the board cannot read swaps the age line for one `.sheet-blocked` line, `branches unavailable — <path> <reason>`, and turns both selects into text fields, because `jira.mjs worktree` re-checks on the host what the board could not. Where the session goes is said only when it is not the obvious place: `will work in <path>` when Continue picks a branch another tree already holds, and `works in the mapped checkout itself — no branch, no worktree` for `No branch` — both `.sheet-note`, every path in `~` form (`displayPath`). A Continue on a branch that carries no key (`continueOffTicket`) is accepted and says one more `.sheet-note`, `this tree won't show on the card — it's listed under the repo in Setup` (M7) — drawn only while no refusal is, so the two sentences never stand together. A draft the server would refuse (`draftRefusal`, the same rules) is said in the `.sheet-blocked` line before Start, and a New name that already exists carries a `switch to Continue` chip on that branch, the server's own remedy. The server's own refusal of the same draft reaches the Prompt field's `.sheet-blocked` line through the preview, and a Start it refuses is §8.9.5's `.sheet-error` alert like any other. For `execute` with a branch, an `Open MR when done` `Switch`, off on every open; with `Continue` and that switch or `Review before finishing` on, a `Target` field — the branch the work lands in, so the review's base as well as the MR's target (#567) — with `the repository's default` as its empty option. The choice rides both the preview and Start, so the prompt shown is the prompt sent.

**Settings not known.** While the stored Jira settings are loading or unread, Repository is one line — `loading…`, or `Jira settings cannot be read — <reason>` in
`.sheet-blocked` — with no Branch section under it, the skill tile reads `not known` in place of a count, the prompt box `the prompt waits on the Jira settings`, and `Start` is disabled with that
reason first, in review mode too: the server refuses the launch while it cannot read them.

**Review mode** (CodeRabbit review spec §5.4; opened by the review button on a Delivery target row's next row (§8.9.6), never by `Run ▾`). The Action group is ONE pressed, inert tile — `Fix
review` or `Request review`, sub-line `mr-review-loop on !<iid>`, the play glyph. The Repository select lists only the MR's candidate repos. Branch is two
static values, `Continue` and the MR's source branch, in place of the `New` / `Continue` / `No branch` segmented, the picker and the Open MR switch. The
preview, Copy prompt and Start carry the MR and the half; the rest of the sheet is unchanged. The trigger-only variant (review-gate-mr-changes spec §5) is the
same one tile, sub-line `trigger only · mr-review-loop on !<iid>`, with the branch locked to `none` (one static line,
`No checkout — posts the review trigger only`) and a read-only prompt box (Copy stays); a 409 `half: 'trigger'` switches an open sheet to it.

`Start` is the only thing the environment can hide (`JiraRunMenu`'s header): none is drawn before the agents status has landed or while the gate says `hidden`, and a `disabled` one carries the first reason that applies as its `title` — `choose a repository`, the dashboard's view of the repository, then the prompt's own refusal (for an edited prompt, the route's: `the prompt is empty`, `prompt too long`). `Copy prompt` waits for the preview and nothing else. A failed Start is the `.sheet-error` `role="alert"` line and the sheet stays open with every field where it was — except when the refusal says the writes stand (`— the assign stands`, `— the Jira writes stand`): the ticket has moved, so the board is reloaded as a landed Start would reload it and `Move to` goes back to `leave as is`, because the fresh read no longer offers that transition; a landed one replaces the form with `started · <session id>`, an `open in dashboard ↗` link and a note that the session's questions appear there — and on the phone, if the dashboard's hooks are installed — and drops the footer, because a second `Start` would be a second session on the same ticket.

#### 8.9.6 Delivery

The GitLab connection's surfaces ([spec](../docs/superpowers/specs/2026-11-12-gitlab-connection-design.md) §7; mocks
`docs/superpowers/specs/2026-11-12-gitlab-connection-mockups/` — `OptionC.dc.html` for Detail, `Cards.dc.html` for the card, `List.dc.html` for the List).
Every word, tone and mark is `lib/delivery.ts`'s, so a card, a List row and Detail can never call one MR two things; the surfaces only arrange them.

**Which tickets draw delivery at all.** Nothing anywhere while GitLab is unconfigured, unarmed, or its answer could not be fetched (`deliveryShown`;
`useDeliveryIndex` answers `null`) — no band line, no List column, no filter control, and a stored filter reads as `All`. Then per ticket: one whose Jira
project maps no GitLab project on the site is `hidden` and draws nothing. A sub-task with no MR of its own shows its parent's, one level only, marked
`via <PARENT>` in Detail; an inherited MR never raises `not merged`.

**Known versus unknown.** A ticket with no MR is only `no MR` once every project its Jira project maps has been read and none was capped. Before that it is
unknown — the card draws nothing, the List `—`, Detail `GitLab not read yet`, `GitLab could not be read — Settings › General › Sources` (a first read that
failed) or `more merge requests than were read — some may be missing` (capped) — and no filter but `All` matches it. Known and empty, Detail says
`no merge request for <KEY> in <repos> in the last 30 days` and the List `no MR`, both `--ink3`; the card draws nothing, since an empty foot already says it.

**The lead MR and its look.** A ticket's lead is its newest opened MR, else merged, else closed (then path, then iid, so it never flickers between sweeps).
Its look, by state and pipeline:

| MR                     | card chip                  | List / Detail word    | tone    | track (Pushed · MR open · Pipeline · last)  |
| ---------------------- | -------------------------- | --------------------- | ------- | ------------------------------------------- |
| merged                 | `!N · merged`              | `merged`              | magenta | every step magenta, last `Merged`           |
| closed, unmerged       | `!N · closed`              | `closed`              | grey    | on, on, off, grey `Closed`                  |
| draft (any pipeline)   | `!N · draft`               | `draft`               | grey    | on, grey, off, off                          |
| pipeline passed        | `!N · ✓ pipeline`          | `pipeline passed`     | green   | on, on, green, off                          |
| pipeline failed        | `!N · ✕ pipeline failed`   | `pipeline failed`     | red     | on, on, red, off                            |
| pipeline running       | `!N · ◷ running`           | `pipeline running`    | amber   | on, on, amber, off                          |
| pipeline canceled      | `!N · pipeline canceled`   | `pipeline canceled`   | grey    | on, on, grey, off                           |
| open, no pipeline read | `!N · open`                | `open, no pipeline`   | grey    | on, on, off, off                            |

An unknown pipeline reads as absent, never as passing. The amber `not merged` chip follows the lead wherever the ticket is done in Jira and its own lead MR
is still open.

The track column of that table is the first three steps and the last; the Review step between them is below. With findings the table's open rows change word:
see
**Chip precedence**.

**Review step** (CodeRabbit review spec §5.1, §5.3, §5.5; `lib/review-copy.ts`, `reviewMark` in `lib/delivery.ts`). The fourth step, `Review`, on every open MR
including a draft (a draft still draws it); a merged MR draws it magenta with the rest and a closed one `off`. Its mark follows `reviewState(review, now)`:
`open`
amber, `clean` green, `reviewing` and `stale` grey, and `off` (a hollow ring) for `none`, `unknown` and a review not read. The word under it, full shape only:
`not reviewed`, `reviewing… 4m`, `<n> open · <k> <worst>` (`<n>+ open` when capped, with no severity part), `<n> commit(s) since review`, `last review didn't
land`,
`0 open · <n> resolved`, `too long to read`. When the latest read failed its `title` adds ` · not refreshed since <age>` from the last good `readAt`, so a stale
count never reads as current. The Pipeline step keeps its own word (`pipelineWord`) whatever the review says, so `pipeline passed` and `2 open · 1 major` sit
side
by side. The head draws no review word.

**Chip precedence** (`deliveryLook(mr, now)`), for an open MR, worst first: `draft`, then a failed pipeline, then findings to fix — `!N · <n> to fix`, `<n>+ to
fix`
when capped, amber — then the pipeline's own chip. The List word and the card chip read the same string; `matchesDelivery` and the band's `failing` are
unchanged
by it. A draft never turns amber for findings, and a failed pipeline outranks them because it blocks the merge outright.

**Review row** (`ReviewRow`'s `ReviewSplit`/`ReviewWhy`, drawn by `NextRow`; Jira detail tabs spec §4.4, §4.7; mock `Main.dc.html`; the CodeRabbit review
spec's `opt-b-open.png` and `opt-b-none.png` for the button). Not a row of its own any more: it is the next row (below) of each EXPANDED target whose
representative is open and whose next step is Review — `request` or `fix` — so a ticket with two open targets offers two review buttons, each launching on its
own MR. The sentence names no product (spec §4.7): `Review · <n> open findings · 1 critical, 2 major · reviewed 3h ago` (`Fix review`), `Review · not
reviewed yet`, `Review · <n> commit(s) since the last review` or `Review · the last review didn't land` (`Request review`), each with `· not refreshed since
<age>` after a failed read (`reviewRowText`, `lib/review-copy.ts`); amber 14 % for findings to fix, `--strip-hi` and `--ink2` for a request. The button is an
ink `ui-split-28` with the play glyph — a split's lone main half, no chevron, while this machine has no review skill; with one it gains the chevron (below).
It is hidden
where it can never work and disabled while the live-session gate holds (`ReviewRow.tsx`'s header) — then it wears the dashed skin (`.ui-split-dashed`, the
look `Run ▾` without a repo and a blocked Merge wear), is titled with the gate's sentence, and a reason line (`.jira-dlv-review-why`) sits under the row: a
7 px green live dot, the session's name at 500 `--ink`, then `is live on this ticket` / `is live on <branch>` and `— <label> waits until it ends or you stop
it.` at 12 `--ink2`, wrapping rather than ellipsising. Two more reason lines: under a `branch` gate the split stays enabled as a trigger-only review and the
line ends `— Request review only posts the trigger; fixes wait until it ends.` (`and review skills` added where the `More reviewers` chevron is drawn, whose
skill rows are then disabled); with a counted zero-file MR it reads `!<iid> has no changes yet — Request review waits for a push.` (`Review
waits…` for the ghost). While a live `review` link is on the key, `fix` draws the Agent card's `Open session` instead (it asks fix-or-leave). It opens the Run
launch sheet in review mode (§8.9.5) with that row's MR.

**`Review ▾`** (`ReviewMenu`, `.jira-review`; Jira review skills spec §4; mock `Main.dc.html`'s target row). With at least one review skill the split gains a
chevron half — always the `Chevron` mark (`components/ui/Chevron.tsx`), never a text `▾`, which the chevrons guard bans — named `More reviewers`; the left half
stays the bot's preset action. It opens a 340 px `Popover` (Run ▾'s 300 ellipsised the bot row before its iid), `Review menu`,
in `JiraRunMenu`'s row language (`.jira-run-*`: head, 40 px row, 28 px `sparkle`
tile, label over a quiet sub-line): head `Built in`, the bot row — `Review bot — request review` over `Posts the review request on !<iid>`, or on the fix half
`Review bot — fix findings` over `Fixes the open findings on !<iid>` — marked `default`, then head `Your review skills` and one row per review skill, its
sub-line the leading slash command (`skillCommand`) and its whole template the title. Where the bot split is not drawn — the row's control is `Open session`,
`Run ▾`, the GitLab chip, or the row has none — every expanded target whose lead MR is open still draws a **ghost `Review ▾`** after that control (or alone, the
row drawing for it): an outline one-half split reading `Review` over the `Chevron`, named `Review with a skill`, whose menu holds the skills alone, never the
bot row, because a bot dispatch needs a half. The same `reviewGate` disables the chevron, the ghost and every menu row — dashed skin, the gate's sentence as
title, the reason line under the row with its tail naming the control that waits (`Review waits until it ends or you stop it.` for the ghost). A pick closes the
menu and opens the launch sheet in review mode for that skill: one pressed tile, the skill's name over `on !<iid> · <source branch>`, the branch locked to
`continue` on the MR's source branch (§8.9.5).

**The track** (`DeliveryTrack`, `components/ui/`; `.jira-dlv-*`). Five equal columns — `Pushed`, `MR open`, `Review`, `Pipeline`, then `Merged` or `Closed` —
the
steps an array so a step can be inserted without a surface changing (`Review` was, CodeRabbit spec §5.1). Full shape (Detail): a 22 px dot per step on a 2 px
rail drawn INTO each
step from the previous one, the label at 12/500 `--ink` (`--ink3` when off) and a word under it at 12 `--ink3` — Pushed and MR open the created-at age,
Pipeline the table's word, Merged the merged-at age. Marks are a fill and a ring together, never a shade alone: on `--fill-progress`, green `--green-solid`,
amber `--amber-solid`, red `--red`, magenta `--magenta`, grey `--ink3`, off a hollow `--hairline2` ring; a tick on a reached step and a cross on a failed
pipeline, in `--on-fill` or `--on-accent` by the fill. Compact shape (the List): the dots alone, 8 px with 6 px rails, `aria-hidden` beside a word that says
the same.

**The MR chip** (`.jira-mr-chip`): a 22 px pill at 11/500 on a 14 % tint of its tone (grey on `--strip-hi`), shrinking and ellipsising like the worktree
chip so `Run ▾` keeps its width; `not merged` is the same pill in amber beside it. On the card's foot after the worktree chip; on a deck card, its own line.

**The band's GitLab half** (`.jira-band-gitlab`, on `JiraBandSub`'s row after a 1 × 16 px `--hairline2` divider; mock A, 2026-11-18): the `merge` glyph
(named `GitLab` for a screen reader), a `Pill` per non-zero count over the matching issues' leads, each MR once — `3 open`, `1 failing` as the `bad` pill,
`1 merged`, the neutral ones `raised` as the Jira half's — then GitLab's own `PollAge`; `no merge requests` in `--ink3` when all are zero; the dot alone with `not read yet` while a mapped project is unread;
absent when no matching issue draws delivery. The dot is green, red while any mapped project's last read failed, grey while one is unread — never amber, since
a GitLab project has no interval to be late against. The age is the oldest `polledAt` among the mapped projects, so the half never claims fresher data than
its stalest part. `bandDelivery` (`lib/delivery.ts`) builds the parts, and its sentence, `GitLab: 3 open · 1 failing · 1 merged · polled 2 m ago`, is the
half's `title`. The halves wrap as two words would on a narrow band, and each wraps its pills inside itself.

**The List's Delivery column** (`th.jira-issues-dlv-h`, 256 px, after Status). The compact track, the `!iid` link at 600 `--cyan`, the word at 12 px in its
tone's ink (the one part that ellipsises), `not merged`, then `+N MR` at 12 `--ink3`; `no MR` or `—` in `--ink3`; an empty cell for a hidden ticket. The
widths around it:

| column                 | without Delivery | with Delivery |
| ---------------------- | ---------------- | ------------- |
| Type, Status, Key      | 100, 116, 110    | 100, 116, 110 |
| Summary                | the rest         | the rest      |
| Updated                | 60               | 60            |
| Delivery               | —                | 256           |
| Session                | 126              | 126           |
| Assignee, Sprint       | 124, 76          | 124, 76       |
| Priority, Run          | 116, 164         | 116, 164      |
| table `min-width`      | 1120 px          | 1456 px       |
| scrolls inside         | `max-width:` 1121 | `max-width:` 1457 |

**The quick filter.** `All`, `Has MR`, `Pipeline failing`, `Done, not merged`, `Review open` — a `Delivery` section of 28 px `Chip`s in the Filters panel
(counted by the
funnel's badge) and, on the List only, the same value as a `Segmented` right-aligned above the table (`.jira-issues-quick`). It ANDs with the other filters
per issue with nothing rolled up, so a card is kept only for its own MR. `Has MR` is a lead that is not closed; `Pipeline failing` an open, non-draft lead whose
pipeline failed (the band's `failing`); `Done, not merged` exactly the `not merged` chip. `Review open` an open lead (own or inherited) whose review state is
`open`.

**Detail's Delivery tab** (`JiraDeliveryTab`; Jira detail tabs spec §4; mocks `Main.dc.html` and `States.dc.html`). The ticket's MRs grouped by
(project, target branch) — `deliveryTargets` (`lib/delivery.ts`), each group led by `leadMr` and ordered by `leadOrder`, so the first row is the MR the card
and the List show. The head line (`.jira-dlv-head`): `Branch <source branch>` in mono when every group shares one, `via <PARENT>` when inherited, and pushed
right `<N> targets · <M> MRs` (`1 target`, `1 MR`). `none` and `unknown` draw their sentences in place of rows.

- **A target row** (`DeliveryTargetRow`, `details.jira-dlv-tgt`). Its summary only folds: the chevron, `into <target>` (`.jira-dlv-into`), the repo basename
  only when the groups span more than one project, the `!iid` link (new tab, no referrer), the title ellipsised, the compact five-dot track, the state pill,
  the review word at `--ink3`, `+N earlier` when older MRs exist, and the age. Expanded, it is `DeliveryPane` for the representative: `!iid ↗`, `<repo> →
  <target>` at 12 `--ink3`, then (review-gate-mr-changes spec §2) a `.jira-dlv-meta` span `· 37 files changed` (`changesPhrase`: `1 file changed`, `1000+
  files changed` when capped, `no changes yet` for a counted zero, nothing for an unread `null`; the same 12 px `--ink3`, never amber), `polled <age>` pushed
  right, the full track, then the next row and the older MRs. No `Also:` line — other targets are rows and the rest are older. The first row opens by default,
  the others are closed, a strip pill opens its row, and nothing is remembered across tickets.
- **The next step** (`deliveryNext`, `lib/delivery.ts`, spec §4.5's table). Detail only: the card, List, band, filters and the strip's pill keep
  `deliveryLook`. The track rings the next step's dot with a dashed `--cyan` outline (`data-next`; dashed so it never reads as a reached green step) and
  writes `next · <word>` — `review`, `fix <n>` (`<n>+` when capped), `re-review`, `fix pipeline`, `re-run`, `merge`, `mark ready` — in cyan under its label;
  the compact track rings the same dot, and the row's pill reads `next: <word>` in the same accent. Review comes before Pipeline before Merge; a waiting or
  done row rings nothing and its pill is `deliveryLook(mr).word`.
- **The next row** (`NextRow`, `.jira-dlv-next`): a hairline, the sentence on a pill at the left (`.jira-dlv-next-text`, ellipsising), then the row's one
  control and a quiet `Ignore` (`.jira-dlv-next-btns`). The control is the review button (above), a second `JiraRunMenu` for a failed pipeline (`The
  pipeline failed — fix it in a Run session.`, disabled with `runBlockTitle` while a run is live), `Merge in GitLab ↗` when reviewed and green (the board
  never merges GitLab), or `GitLab ↗` for a canceled pipeline or a clean draft (`Still a draft — mark it ready in GitLab.`). A row with no sentence, no
  control and no `Ignore` draws nothing.
- **Ignore** (spec §4.5.1). It ignores the next step — Review or Pipeline — for that MR in this browser only: the step draws grey with a tick and the word
  `ignored`, a button titled `ignored in this browser — click to stop ignoring` that un-ignores; the compact dot goes grey and the ring moves on. Stored in
  `backlog-manager.jira-ignored-steps` (`hooks/useIgnoredSteps.ts`), keyed `<project>!<iid>` with the step's state and a stamp, so a new review round or a
  new push drops the ignore on read.
- **Older MRs** (`.jira-dlv-older`), under the expanded pane: a nested fold, closed, `<N> earlier MRs into <target> · <x merged>, <y closed>` (a zero part
  left out, `<z open>` when there are any). Each row (`.jira-dlv-orow`): the `!iid` link, its state pill, `from <branch>` in mono only when it differs from
  the representative's, the title, the age; newest first. No older MRs, no fold.

#### 8.9.7 Mentions

The comments that @-mention the reader and still wait on them ([spec](../docs/superpowers/specs/2026-11-16-jira-mentions-design.md); mocks `Main.dc.html`,
`ListB.dc.html`, `ModalA.dc.html`, `Sync.dc.html` and `Rail.dc.html` in its `-mockups/canvas/`, and since phase 2 `ModalDraft.dc.html` for the reply; `ModalB`
was not picked). The fourth Jira
page, between Sessions and Setup, built from the Board's own parts rather than new ones (`JiraMentionsView`).

**The band.** `Band`, as the Board's: the title, then `4 waiting · last 30 days · checked 1 min ago` in List or `3 tickets waiting · …` in Cards, plus
`· newest 100 tickets checked` when the check was truncated; the failure, the access sentence or `Jira asked to wait until 14:32` in `--red` in the Board
band's shape, with the last result kept below it; `checking…` only while a check is out and one can run. On the right: the `List | Cards` switch
(`Segmented track`, `JiraViewSwitch`'s), the `.board-band-search` input (key, summary, author and excerpt, client side), the `Show dismissed · N` chip (`Hide dismissed` while it is on), and a
`Sync now` chip that checks mentions only — its icon turns while a check is out, and it is disabled with the window's end in its tooltip during a 429. The
view pick and Show dismissed are remembered per viewer, the way the Board remembers its view.

**List** (`JiraMentionList`, `Main.dc.html`). The Board › List table a second time — `JiraIssueList`'s frame, scroll box, 44 px single-line rows, row hover and
the fade-in action cell — with one row per open mention, so two on one ticket are two rows. Columns: Key, Summary (type icon + title), Asked by, Comment (the
excerpt on one ellipsised line, the full text in the cell's `title`), Status (dot + name), Boards (`none` muted), When, actions (`Dismiss`, `Open in Jira ↗`,
which lands on the comment). **Asked by is an initials disc and a name, never the avatar image** — §8.9's rule that the browser never talks to Jira outranks
the mock's photo.

**Cards** (`JiraMentionCards`, `ListB.dc.html`). One `.jira-mentions-card` per ticket, two columns, one below 1000 px, on a 1px `--hairline` stroke as
`ListB`'s card draws: key, summary and status, then the ticket's NEWEST visible mention quoted — `<name> asked you · 2 h ago` (`.jira-mentions-quote-meta`,
`--amber-ink`) over the excerpt — then `+N earlier mention(s)`, the boards line and `Dismiss` / `Reply in Jira ↗`. The quote and `+N` count the ticket's
visible mentions whatever the search says; search only decides which tickets show.

**The `@name` chip.** Wherever an excerpt or a comment shows the reader's own mention it stays where the comment put it, as `.jira-mentions-at`: 600 weight,
`--ink`, a `--cyan` tint mixed into `--strip`, 4 px radius — never cut out of the excerpt.

**Dismiss** is per ticket in both views and in the modal: it hides every open mention on that ticket until someone mentions the reader there again. With Show
dismissed on, the dismissed tickets still inside the window draw dimmed with `Restore`. A refused write changes nothing and is said where it was pressed (a ticket
with more than 50 open mentions is dismissed in groups, and a refusal keeps the groups already sent dismissed) —
in red in the band on the page, as a `role="alert"` line in the modal's footer. Empty and healthy: `Nothing waiting on you in the last 30 days.`; unconfigured:
the same
pointer to Setup the other pages draw.

**The mention modal** (`JiraMentionModal`, `ModalA.dc.html`; §8.7's sidecar modal with `head` and `lead`, so its columns weigh 1.6 : 1 toward the thread). The
head: type swatch, key, type, project and `on none of your boards` when so; the summary as title; `Mention 1 of N` with previous / next over the rows the view
shows, dismissed ones only while Show dismissed is on; Close. Left, **thread first**: `Comments · <total>` in time order, those older than the reader's own
latest comment folded under `Show N earlier comments`, the reader's own reading `You`, and each open mention as `.jira-mention-cm.ask` — the amber strip
`Asks you · 2 h ago` over a block tinted with `--amber-solid` in `--strip`. When the thread came back truncated and the focused mention is older than every
loaded comment, a muted line takes the fold row's place at the top — `This mention is older than the N newest comments loaded here — open it in Jira.` (not
in the mock). The footer under it: `You have not commented since this mention.`, `Dismiss`
and `Reply in Jira ↗` (primary); after Dismiss, `Dismissed. It comes back if someone mentions you on <KEY> again.` with `Undo`; a dismissed mention opens
with `Restore` in Dismiss's place. Right, **Ticket**: status, assignee, reporter, priority, parent, updated, the description's first lines, `Open ticket in
Jira ↗`, `Open ticket page` (a text `Chip` under them that closes the modal and goes to the ticket's full page, origin = the page it was opened from; always
drawn where a caller hosts it, and on that ticket's own page it only closes the dialog). Its data is a fresh read on
open, never the list's cache, because the thread is the point.

**Where it opens from** (board link). The Mentions page's rows and cards, and the `@ N` mark (§8.9.1) on a board card, lane header or List row and in the
Detail's summary strip, all through `MentionModalHost`; on the board it has no `Mention i of N` order beyond the ticket's own mentions (newest first). It
never stacks on the ticket modal: the mark in the Detail strip swaps the Detail for it, and Escape returns to the page beneath. The Mentions page's List rows
and Cards also carry an `Open ticket page` chip (a document icon in List, a text chip before `Reply in Jira` in Cards, dismissed rows and cards too); a Cmd-,
Ctrl- or middle-click on a row's key does the same.

**Draft a reply** (phase 2, `ModalDraft.dc.html`) lives inside the same modal, and only on an OPEN ticket; a dismissed one shows none of it
until restored. Idle: `Draft a reply` (outline) joins the footer between Dismiss and Reply in Jira, disabled with `Map a repository in Jira › Setup first` (while the stored settings are not known, with `loading…` or `Jira settings cannot be read — <reason>` instead)
as its title when no repo is mapped, and the right column gains **Draft session** under the ticket: `Repo <name> · read only` (a select of the mapped repos,
the ticket project's first, until a session holds one) and `The session reads the thread, the ticket and the code, and writes a draft here. It never posts;
Post reply does.` Drafting: the footer is the run card (`.jira-reply-run`, the thread card's `--strip`) — `Drafting a reply`, the elapsed time, `Open
session` and `Stop`. Ready: the draft box (`.jira-reply`), one card with a `--hairline2` border that turns `--cyan` while its text has focus — a head row
(`Your reply` and `drafted by a session <age> · edit before posting` on one line, the head actions right) over a hairline, the fixed `To @<name>` line in
`--cyan`, the borderless editable textarea, and a `--strip-hi` bar holding `Posts to <KEY> as you and clears this mention.`, an `n / 8000` counter that
turns `--red` past the cap, and `Redraft`, `Discard` and `Post reply` (ink) in one row. A newer draft over unedited text replaces it; over edited text it shows `A newer draft arrived · Use it`.
Edited text survives closing the modal or stepping to another ticket (`keptReplies.ts`, in memory, one per ticket) until it is posted, discarded or typed back
to the draft; a newer draft that arrived meanwhile opens instead.
Replacing: the run card above the old draft, which says it is being replaced. Posted: the reply joins the thread as `You · just now` and the green done line
says `Posted to <KEY>. The mention left your list.` with `View in Jira ↗` and `Next mention`, both outline. A ticket with a draft carries the warn `Draft
ready` pill on its List row (after the summary) and its card (the foot), each inside a `.jira-mentions-marker` wrapper that holds it at its own width.

**Reply editor** (spec `docs/superpowers/specs/2026-11-18-jira-reply-markdown-design.md`, "Draft box and Reply editor"). The draft box's head actions
open with an `Open editor` chip, before Redraft, which opens `JiraReplyEditor`: a second `Modal`, stacked over the mention modal with `over` (scrim and panel
at z 62/63), in the split shape with an even split. The head reads `Reply to <KEY>` with `To @<name>` under it in `--cyan`; the left column is **Write**, a
textarea that fills it (the same text as the box, so closing keeps what was typed), with `A newer draft arrived · Use it` above it when one is offered; the
right is **Preview**, the reply rendered as Jira will show it (Markdown, the lead mention chipped, single newlines as breaks), or `Nothing to preview yet.`
on blank text. A `foot` band runs the full width under both columns and holds the `n / 8000` counter, `Close` and `Post reply` (ink), so Post stays in view
however long either column scrolls; a refusal shows in that foot, since the mention modal's own alert line is behind the editor's scrim. Escape closes the
editor only. Under 700 px the columns fold, Write above Preview, as every split modal does.

### 8.10 Releases

The dashboard's version chip and What's new drawer, copied rather than redrawn (`../claude-agents-dashboard/client/src/styles.css`, `.rel-*`), on this board's tokens. The data is `GET /api/releases`, this checkout's own release tags (docs/subsystems/releases.md).

**The chip.** ui-kit's `VersionChip`, drawn entirely by the kit (its README and `ui-kit/styles.css` hold the geometry, type size and states; this board does not restate them). The board places it and maps its tokens: `.rail-foot` is the wrapper that makes it the rail's last element, under everything else in it, and in the phone menu its last row, and `--uk-chip-bg` maps to the recessed `--steel` well so the pill follows each palette. It reads `v0.2.0`, or `v0.2.0+3` three commits past the tag, with the kit's accent dot (`--uk-accent`, `--cyan`) while a release newer than the last one this browser opened the drawer on exists. No chip while the checkout has no version. On a phone the board passes `narrow` from `useNarrow()`, which gives the pill the kit's 44 px hit area; nothing around the wrapper may clip it.

**The drawer.** ui-kit's `ReleasesDrawer` over its `Drawer` (§8.7), drawn entirely by the kit: the head, one entry per release newest first, the type badges, Breaking as a badge of its own, the baseline rule, the notes and the PR link are the kit's markup and the kit's geometry, the same in every app that carries it (ui-kit's README is the reference). The notes go through the kit's own escape-first renderer, so a `###` line reads as a heading. This board owns only the `--uk-*` mapping in `styles.css`: each badge's status word on a 14 % tint of its own token over `--strip` (Feature `--green`, Fix `--amber-ink`, Performance `--cyan`, Breaking `--red`), a code span marked as the item body marks one — `--uk-code-bg` a `--steel` fill and `--uk-font-mono` the board's one face (§8.1), never a monospace — `--uk-z: 80`, and `--uk-zoom` on `--font-scale` so the panel fits the screen at any text size. `test/guards/ui-kit-guard.test.ts` fails on any rule here that restyles a `.uk-*` class or sets a `--uk-*` property that is not one of the kit's public tokens.

### 8.11 GitHub › PRs

GitHub's second page, between Board and Archive in its tree (`GITHUB_PAGES`), and like every source page switched by that tree alone (§8.0). It lists every open pull request of the registered GitHub repos — forks and other authors included — and offers exactly four writes: merge, arm or disarm auto-merge, update branch (the source-sections spec, Goal 2), and start a headless conflict resolve (the pr-conflict-resolve spec, "The board"). It draws in Settings' language rather than a new one: a band, a toolbar, then one of two layouts, every look a `ui/` primitive's wherever one exists, and its own `.prs-*` classes for layout — guard 7 forbids restyling a primitive from here. The track cell tones (`.prs-track-cell[data-tone]`) and the text-link look (`.prs-textlink`) are page-own looks, because no second surface draws them. It scrolls in the well like Settings and reserves no height, so it reads no strip token (§8.0's `--main-gap` has exactly two readers). Every derivation it prints lives in `client/src/lib/prs.ts`, `lib/pr-run.ts`, `lib/pr-resolve.ts`, `lib/pr-track.ts`, `lib/pr-layouts.ts` and `lib/pr-merge-flow.ts`; `PullRequestsView` and the two layouts (`PrList`, `PrCards`) place them and decide nothing. The page draws ONE of two layouts — the List or Cards — over the same row component, and both carry everything the page does (the layouts paragraphs below).

**The band.** `Pull requests` over a live dot and `N open in M repos · polled <age>` (`PrBandSub`; `1 repo` for one) — `N` the sum of each SHOWN repo's `total` (a repo the token cannot read is not counted, see Hidden repos), not of the rows drawn, `M` the shown repos holding at least one open PR, the age the newest shown repo's (`pollAge`, on its own one-second clock; no shown repo read yet, no `· polled …` tail). The dot is the mock's 7 px `--green-solid` span (`.prs-band-dot`), page-local because `Dot` has no such tone and guard 7 forbids restyling it. The layout switch is in the band's trailing slot, right of the title (§ The toolbar and the layout switch); there is no `N open` pill. Until the first answer, and for a server with no token or no registered repo, the sub-line is the static `open pull requests on this machine's GitHub repos` and the slot is empty. Below 700 px the slot wraps under the title at full width and the `Refresh` chip and the layout buttons share it (§ Refresh), so no layout is a sideways scroll away. Before the first answer the page says `loading…`; a failed first read says `pull requests unavailable — <error>`; a failed later read keeps the rows and puts `refresh failed — <error>` above them, because a person part-way through the list should not lose it to one bad poll. A server with no token draws no card at all, only `no token — set BM_GITHUB_TOKEN in .env and restart`: the fix is on the host, so the page says where.

**The toolbar and the layout switch.** The `Segmented` with the `track` skin (`Layout`: `List`, `Cards`, both at every width — `PR_LAYOUT_OPTIONS`) sits in the
band's trailing slot, after the `Refresh` chip, not under the band (user override, 2026-11-06 — it was a toolbar row under the band; restyle fixes I5) — the
dashboard's `.seg`, a recessed `--hairline2` ground at 12 px radius under a raised `--strip` option, the ground `FilterBar` draws on the Board's band, and
deliberately not §8.6's `pill`: this page is a port of the dashboard's Management pages and its switch reads as theirs. Under the band, the toolbar is a row of
14 px gaps that wraps and holds only the notes: the hidden-repo note when there is one, then `N repos with no open PRs` (`1 repo with no open PRs`;
`emptyRepoNote`, a second `.prs-toolbar-note` after the hidden-repo note or in its place); with neither note the row is not drawn at all. The choice is stored
per device (`PR_LAYOUT_KEY`, `usePersistedState`) and read through `parseLayout`, so anything that is not `cards` — an unknown word, or the `inbox` and `matrix`
an earlier build stored — is the List, the default. Both layouts are offered at every width: the List stacks its rows below a window width (List, below) rather
than the layout vanishing or a table scrolling sideways. The loading, `no token`, `pull requests unavailable` and `refresh failed` lines sit where the band's
paragraph puts them, above or instead of the toolbar.

**Hidden repos and the empty states.** A repo whose last read was `forbidden` or `not-found` is one the token cannot read (`splitReach`, `isNoAccess`, `lib/pr-layouts.ts`): no layout is ever handed it — even if an earlier read left it rows, they are not rows to act on — and the band's `N open in M repos` leaves it out. The toolbar says `N repos hidden — no access · GitHub › Settings`, the last part a `.prs-textlink` button (this page's own text-link look: `.set-link` is §8.6's bordered 36 px row control and reads as a button inside a sentence, so it is not borrowed) calling `onOpenSettings`, the shell's pair threaded down from `App` the way the Sources card's links are, so the rail's tree stays the only page switch; Settings' `Access` card (§8.6) names them and the fix. A rate-limited or generic `error` repo is transient and is NOT hidden: its PRs from the last good read stay ranked and actionable, because a failed refresh is no reason to stop offering a merge, and every layout says it once below the list as `Can't read · <repo> — <detail>` (`access` when the server gave no detail; `PrRepoNotes`, `pr-cantread-<repo>`) — never as a row, since a repo that failed is not a pull request. A hidden repo returns on its own with the next read that answers `ok`. A repo the token reads but whose checks it may not (`PrRepoView.checksDetail`, a GraphQL `FORBIDDEN` on `statusCheckRollup` alone) is NOT hidden: every layout draws its PRs with `checks: 'unknown'` — Quiet on their other facts, a neutral `checks unknown` chip, a Checks cell reading `unknown` in the `na` tone rather than `no checks` — and the toolbar says nothing about it, because the sentence and the fix belong on Settings' `Access` card, said once, not on every page that shows the rows. Empty states are checked in this order and are the same in every layout: `no GitHub repo registered` tests the payload's repo list, never the shown one; a payload whose every repo is hidden says `no repo this token can read`; shown repos holding no open PR make the layout say `no open pull requests` once — but only while every shown repo read cleanly, since a rate-limited or errored repo's missing rows are not a read anyone got, so then only its `Can't read` line is drawn. That sentence is distinct from the List's `No pull request in this group.`, which only a selected Show segment can draw.

**List** (`PrList`, the default; the dashboard Git inbox's grouping, replacing the ranked Inbox cards and the Matrix table, which were two ways to read one
fact). One table across every shown repo, its rows the shared `PrRow` (below) with the keys in the table's last column (`actions="side"`), grouped by next move
rather than by severity: **Ready to merge**, **Needs you**, **Update**, **In motion**, **Parked** (`PR_GROUPS` order, `PR_GROUP_LABEL`, each with its
`PR_GROUP_HINT` in the group header beside a neutral count `Pill`). `prGroup` is the one ordered classifier, first match winning, and its evaluation order is
not the drawn order: a draft or a sync-off repo is Parked before anything else is read; failing checks, a conflict or changes requested are Needs you; a behind
PR with no auto-merge armed is Update; running checks, an armed auto-merge, mergeability still computing or an update mark are In motion; and the rest are Ready
to merge when the Merge cell says `ready`, Parked when it says anything else (a waiting review, a block GitHub does not name). Inside a group the rows are
oldest first by `createdAt` (`byCreated`, ties by number), across repos, never by `updatedAt`, so a PR that a push or a re-read updates does not change slot
under the pointer. An empty group is not drawn; its segment stays, count 0.
The bar above the table is the `Show` `Segmented` (`track` skin, the layout switch's recessed ground) over the five groups with their counts: a second click on
the selected group clears it, and there is no `All` segment — with nothing pressed every group is drawn. The pick is the page's, not the List's, so a switch to
Cards and back keeps it; a reload does not. A filter that matches nothing says `No pull request in
this group.` inside the table. Then one **repo chip** per repo that has an open PR, a held row or a receipt, by full name (`byRepoName`): `<short> N open ·
polled <age>` with the refresh icon and a warn `sync off` pill where it applies — the whole chip is that repo's refresh press (Refresh, below), the List having
no repo head to carry an icon of its own. The table head names the columns — `Pull request`, Checks, Review, Base, Merge — and each track column carries count
`Pill`s of the rows drawn under the filter (`trackCounts`): red for `bad` cells, amber for `warn`, and on Merge alone a green count of `go` cells, the ready
merges. `run` is motion, not a fact, so it is not counted, and a held row, whose cells are no longer drawn, is not either. A row is not a toggle: there is no
expansion and no row focus, since every action is on the row and the cells say why.
The grid is a 28 px status tile, the title column, four 128 px track cells and a 190 px key column, 8 px between them. The table cannot be a container, so the
collapse is a window media query, **1296 px**: the title column keeps a 200 px floor — about thirty characters of the 13 px title a line — and the arithmetic
(fixed columns 730, gaps 48, row padding 28, border 2 = 808 px of row that never gives way, 1008 px of table with the floor, plus the 240 px rail and two 24 px
body pads) is written in the `styles.css` comment above the rule, because a window query reads unzoomed pixels and `.shell`'s text scale shrinks the well. At
and below it the head goes, the track takes its own line under the text as four equal cells, and the keys follow, left-aligned. Under **700 px** the track
becomes two rows of two and the keys take a fifth line; Cards' column labels go with it, since two rows of two no longer sit under their labels. Every box is
`minmax(0, …)` or wraps, so neither step sets a width the pane cannot give and the page never scrolls sideways.
Below the groups, the table's **bottom block** holds what left the list: the receipts of folded merges (`receiptsBlock`, landing order across repos, each repo
cut to its newest `DEPARTED_KEEP`; `✓ #n <title> · Merged into <base> · <method> · <age> · <owner/name>`, the full name because a receipt has no row left to
borrow a label from), then a line for each PR a non-merge write took off the list (`<owner/name>#n <outcome>`). Above the table only each sync-off repo's server
sentence is drawn (`PrRepoNotes part="above"`); `showing n of total` and each `Can't read` line sit below it with the **tone legend** (`fine`, `yours to fix`,
`broken`, `moving`, `ready`, `not yet` — each drawn as a small cell of its own colours, so the key is the thing it explains). A held row or a receipt keeps the
table, header included, so the last merge's receipt is not orphaned; with no row, no receipt and no departed line the List says `no open pull requests`, and not
even that while a shown repo failed to read, since its `Can't read` line says what the page does not know.

**The key strip.** `PrActions` (`pr-keys-<key>`, `.prs-keys-side`), the one strip every layout draws, is a **split next-move** and an `Open on GitHub` icon
(restyle spec §4.8). It replaced four outlined `Chip`s — `Merge`, `Auto-merge`, `Update`, `Open ↗` — whose only job was to look like options: four equal
outlined chips on a row is the same too-default problem as `Run ▾` (§11), and one action is what a row is for. `SplitChip` at 28 px: the **main half** is
`nextMove`'s answer (`lib/pr-track.ts`, the one derivation, first match winning, the order being the logic) and says what a press does — `Merging…`,
`Resolving…` or `Updating…` while something is already moving the PR (the whole split is `disabled` and dimmed, `data-busy`, the menu closed: a press could only
start a second write against a head the first may already have moved); `Auto-merge on` once armed, enabled, and a click disarms; `Update` on a behind PR;
`Resolve` on a conflicting one a session could fix; `Blocked` when GitHub would refuse, and on failing checks, where the stop is the board's own and the menu
may still offer the merge (the override, below); `Auto-merge` while checks run and arming is allowed, which arms with the
default method rather than offer a merge GitHub would refuse right now; otherwise `Merge`. `Update` sits before every block because updating is often the fix
for a failing PR, and `Blocked` after `Resolve` so a conflict the page can clear is never a dead end. **Merge merges at once**: the main half merges with the
repo's `defaultMethod`, and a menu row merges with the method it names — no Confirm, since the only question the Confirm asked was the method and the split or
the row already names it. The half is `ink` only when it is `Merge` and the Merge cell says `ready`; otherwise `outline`, so a PR with a problem has no bright
key and the cells, not a button, are where the eye lands.
The **chevron** opens the Merge menu, a `Popover` (`Merge menu`, 280 px) hanging right-anchored under the split (`.ui-popover`'s own `right: 0`; `PrActions`
passes no placement of its own, and only `.jira-detail-status` flips it) of up to a few rows, each a 28 px glyph tile (the first merge row's green, the rest
neutral, so the default reads first and the reversible actions recede; Update draws the `up` arrow as the mock does, not `refresh` — ui-verify D5; the ticked
row also rests on the `--strip-hi` ground, `.prs-keys-row-on`, beside its tick — restyle fixes I9), a label and ONE line on what it does. **The merge methods
live here** (`mergeMenuRows`): a repo allowing one method gets one `Merge` row (`merges into <base> now`), a repo allowing several gets a row per method in
`MERGE_METHODS` order — `Squash and merge`, `Create a merge commit`, `Rebase and merge`, the first marked `· default` — and a repo allowing none gets a `Merge`
row reading `no merge method allowed`. **The override**: on a PR whose checks fail while GitHub says `unstable` — mergeable, with a red check nothing requires
(`canOverrideChecks`) — the merge rows are live although the main half stays `Blocked`. Each is named `… anyway` (`Merge anyway` on a one-method repo, else
`Squash and merge anyway`, `Create a merge commit anyway`, `Rebase and merge anyway`), its tile is `red`, and its line says what fails before what happens
(`1 of 3 checks failing · merges into <base> now`, `checks failing · …` with no count), with no `· default` and no tick. Opening the menu and picking the row
are the two deliberate steps, so there is no Confirm. On a PR GitHub itself reports `blocked` the rows stay closed with `checks failing`. A rule follows the
last merge row, then `Enable auto-merge` (`GitHub merges when checks pass`) or, while armed, `Disable
auto-merge` (`GitHub stops waiting to merge`), `Update branch` (`merge <base> into <head>`) and `Resolve conflicts` (`merge <base> in with a headless session`,
a `robot` tile). The tick marks the one row that does what the main half does and only while that row is not blocked, so a `Blocked` or busy half ticks nothing.
The last row follows the dispatch controls' hidden-versus-disabled rule: an environment-level block — the agents status not landed, dispatch off, the dashboard
unreachable, no `CLAUDE_BIN`, remote answers off, or no registered project mapping the repo (`resolveGateFor`) — leaves it out of the menu entirely, and every
per-PR reason (`resolveBlock`) keeps it, disabled and saying why. The chevron stays enabled while any row is allowed, so a blocked PR can still be updated or
armed. A blocked row is `aria-disabled` and states its reason in the place of its line; the menu's focus lands on the first row that is neither blocked nor an
override, or, with none, on the first blocked row, which can hold focus and does nothing: a second Enter on the chevron must never merge a red PR. A poll that
turns the rows into overrides under an open menu closes it, and the chevron takes the focus back. A PR that cannot
merge shows the **dashed main half** — dashed on its own, `PrActions` passing the `outline` skin only when the half is not blocked, because the later,
equal-weight `.ui-split-outline` repainted the border solid and the word ink (ui-verify D4) — word `Blocked`, `aria-disabled` and still focusable, the reason
reaching a screen reader through a visually hidden `aria-describedby` sibling and showing as its `title`. An armed PR on a sync-off repo is the one half whose
name and look disagree on purpose: it still reads `Auto-merge on`, because that is what it is, and is dashed, because `sync off` stops a disarm like every
write. `Open on GitHub` is a `Chip as="a"` icon (`Open #n on GitHub`) to the PR on github.com, in a new tab with no referrer, and is never disabled. The strip
draws no line of its own: the sub-lines under the row (`PrSubLines`, `.prs-subs`) are the row's — the why-line (Actions and their reasons), then the resolve
line (`PrResolveLine`, `pr-resolve`, `role="status"`, drawn only when it has something to say), always a line in the why-line's look (`.prs-why`), never a chip:
`resolving…` behind a breathing `live` `Dot` while a resolve session is live, or `resolved — waiting for GitHub` behind a `done` `Dot` while a push GitHub has
not caught up with still shows, or `resolve stopped: <reason>` for a stopped session; the live and stopped lines end in a ` session ↗` text link
(`.prs-textlink`, new tab, no referrer) when the session is known. An up-to-date outcome, or one about another head, draws nothing. The live and pushed lines
were 28 px outline `Chip`s until 2026-11-24, and under the split they read as one more button (user report) — a state is a dot and a word here, as on the Jira
card.

**The track.** `PrTrack`, the four cells every row draws under its title, in the one fixed order **Checks, Review, Base, Merge** (`TRACK_CELLS`), each a tone
and a short word from `trackCells` (`lib/pr-track.ts`) — derived once, so the two layouts cannot word one PR two ways; the first match inside a cell wins and
the order of the tests is the logic, so a draft with failing checks says `draft` in Review and Merge, never `blocked`. Checks: `N passed` (ok), `N failing`
(bad), `N of M done` (run, a bare `running` with no tally), `unknown` (na: the token cannot read them) or `no checks`. Review: `draft`,
`approved`, `changes` (bad), `required` (warn) or `not required`. Base: `updating…` (run), `conflicts` (bad), `computing` (run), `behind <base>` (warn) or `up to date`. Merge: `merging…` (run), `sync off`, `auto ·
<method>` (run), `draft`, `can override` (warn: checks fail and GitHub would merge it anyway, so it waits on a person; the List header's amber Merge pill counts
it like every warn), `blocked`, `no method`, `after changes`, `update first`, `after checks`, `waiting`, `needs review`, GitHub's own block word (warn)
when nothing above names it, or `ready` (go). Six tones, the cell's ground and word colour: `ok` green tint, `warn` amber tint, `bad` red tint, `run` the amber
pair under sliding diagonal stripes (§8.8), `go` the solid green with the on-fill word, `na` no ground and a hollow dot. A 6 px dot leads each cell and is
decoration; the word is always text, and each cell carries its column's name as a visually hidden lead (`Checks: 9 passed`), so hue is never the only carrier.
`data-tone` is the stylesheet's hook and the tests' handle.
A column label is drawn once, by the layout, never by the cell: Cards draws `PrTrackHeader` as a header row per card (`.prs-cards-colhead`, a row shaped like a
row, so a label sits over its cell), the List draws its table head. The labels are `aria-hidden` — every cell already names its column to a screen reader.

**Cards** (`PrCards`). One `RepoSheet` per repo that holds an open PR, a held row, a receipt or a departed outcome (`cardRepos`), whose anatomy the paragraphs
headed `(Cards)` below describe. A repo read cleanly that lists none is not drawn — the toolbar counts it instead (`emptyRepoNote`) — and a repo not yet read is
neither drawn nor counted, because unknown is not empty. A repo that could not be read is a `Can't read` line below the cards (`PrRepoNotes part="failures"`),
and keeps its card as well while it still holds rows from an earlier read. When neither a card nor a `Can't read` line is drawn, Cards says `no open pull
requests` once.

**What every layout carries.** Nothing the cards show is lost in the List, or the reverse. The run warning is a warn `Pill` at the end of the meta line in both
(`PrRow`), the key strip (`PrActions`) is one component placed by the row, and the sub-lines under the row (`PrSubLines`: why-line, resolve line, outcome line)
are one component at the row's full width, never in the keys' column. Where the two differ is only placement and what is shared at page level: the outcome of a
write that took the PR off the list is a line in the List's bottom block (`.prs-list-foot`, inside the table, after the receipts' block), each sync-off repo's
server sentence is drawn once above the List's table, and `<repo>: showing n of total` then each `Can't read` line below it (`PrRepoNotes`); Cards says the
first three in each repo's card and draws only the `Can't read` lines below the cards. A PR's keys
stay disabled in every layout while its write runs: the page holds an in-flight set keyed `<repo>#<number>` and passes it down as `busy`, because a filter or a
layout switch unmounts the strip and with it its own busy state. Outcomes, update marks, the merging set and the held records are the page's, so switching
layout mid-update or mid-merge keeps all of them. There is no merge Confirm: the page holds nothing a click is waiting to confirm, so a layout switch or a
re-read has nothing to close.

**Refresh.** Three controls, one state. The band's `Refresh` chip (28 px, before the layout switch) presses every shown repo (`press(null)`, the server's forced
`POST /api/prs/refresh`, which re-reads past the cache's 60 s TTL); each repo's own control — Cards' flat 28 px head icon (`Refresh <owner/name>`, for a screen
reader and on hover, since it has no visible word) and the List's repo chip — presses that repo. All of them read their spin, disabled state and words from the
shell's one `pressing` slot (`PullRequestsContext`; `usePullRequests` coalesces a press during a poll into one follow-up request whose payload wins) and keep no
busy flag of their own, so a card drawn mid-press is already busy: the band chip says `Refreshing…` only for an unnamed press, the band's sub-line age reads
`refreshing…` for the same press (`PrBandSub`; a named press leaves the page's age alone), a repo's head or chip reads `refreshing…` in place of `polled N s
ago` for its own press or an unnamed one, and a repo not read yet says `not read yet` there. The arc turns inside `.prs-spin` (§8.8) and rests unrotated under
reduced motion. A refused press lands in the context's `error`, which is the page's existing `refresh failed — <error>` line — no second error surface. The
route is a read, not a write, so the page still offers exactly four writes.

**Grouping (Cards).** One `Sheet` per drawn repo (16 px radius, 24 px padding, `--strip`), flowing two-up in `.prs-cards-grid` (`repeat(auto-fill,
minmax(min(520px, 100%), 1fr))`, 16 px gap, top-aligned — one column below ~1100 px of pane, user override, 2026-11-06: it was one column stacked) with the
`Can't read` notes under the grid. Repos are ordered **by name, page-wide** (`byRepoName`, the full `owner/name`), the same order the List's repo chips use, and
rows inside a card are **oldest first by `createdAt`** (`byCreated`) — so nothing moves when a PR updates, and a repo whose last PR has just merged keeps its
slot through the hold and the fold instead of jumping to the end. The earlier order (repos with open PRs first, the most recently touched on top, rows newest
update first: `groupRepos`) is gone because it reshuffled the page under every poll. The payload's own order is never what is drawn. A repo is a card of its
own, not a kicker over one long list, because what a person can do differs by repo — its merge methods, its auto-merge setting, whether its sync is on — and a
card is where that boundary reads.

**The repo heading (Cards).** `SheetHead`, whose title group is a 28 px dark (`ink`) `GlyphTile` with the `branch` glyph, the repo's short name (`repoShortName`: the last `/` segment, the full `owner/name` only when another shown repo shares it) as the 19/500 title, and the neutral `N open` pill right after the name, ahead of any `sync off` pill (restyle spec §4.8); user override, 2026-11-06: the tile was a 32 px checks-tone mark of the repo's worst row, which the mock does not draw — a failing row already says so on its own tile, and the band carries the aggregate. The head's right slot, at the trailing edge, carries the readings, 12 px apart: `polled N s ago` (`pollAge`, the same reading the tracker chip and the Jira board use, on a one-second clock of its own so only that span re-renders; `refreshing…` or `not read yet` in its place, see Refresh), `showing <n> of <total>` when GitHub had more than one page (`truncated`; the page states what it left out rather than paginating), then the repo's refresh icon (Refresh). A repo whose sync is off puts a warn `sync off` pill in the head's right slot and the server's full sentence (`repo.syncOff`, `syncOffBlock`'s one home, never a client copy) on a 13 px `--ink2` line under the head, once — readable without hover, because a phone has none. A card never says `no open pull requests` — an empty repo is not drawn — and a repo that could not be read says so in its `Can't read` line below the cards, not in its head. A card kept only for a departed outcome has that outcome as its one line under the head.

**Row anatomy.** `PrRow`, the one row component the List and Cards share, so the two cannot drift: boxless, a hairline between rows, the status tile at the left
(a `GlyphTile`, 28 px in both layouts: `tileSize` is the layout's to pass), the text column, and the keys wherever `actions` puts them. The tile
is in the `checks` tone (`checksTone`, `checksGlyph`: `failure` a red cross, `pending` an amber clock, `success` a green tick, `none` and `unknown` the grey
pull-request mark) — the track says the rest, so the tile only gives the glance. The text, top to bottom: `#<n>` in `--ink2` (a link to the PR on github.com, in
a new tab with no referrer, underlined on hover) beside the title at 15/500 `--ink` — one line, ellipsised, the full title on its `title` (both mocks' `.ttl`; a
wrapped title made a Cards row three times its neighbours' height), wrapping again only under 700 px where the row stacks; the **track** (above); the meta line
(`.prs-line`) at 13 px `--ink2`,
`[repo ·] author · head → base · opened <age> · session ↗ [(<label>)]` — the repo only in the List (`showRepo`, `repoShortName`: the last `/` segment, the full `owner/name` only where
two shown repos share it), the author (`ghost` for a deleted account) led by a 16 px initials disc (`.prs-av`: one uppercase letter, computed in JS because
guard 4 allows one `text-transform` rule; the Jira card's magenta tint on `--strip`, 11 px at 600; `aria-hidden`), the branches led by the `branch` glyph
(`aria-hidden`), the age from `createdAt` to match the sort, the `session ↗` a `prs-textlink` to the session that opened the PR on the dashboard its stamp names (`PrOrigin`; the label only when more than one dashboard exists, the short id as plain text when none can be named, an `N items` disclosure of item links on an orchestrate run's PR), each `·` trailing inside the item before it so a wrap never strands one — with the run warning as a
warn `Pill` at its end (in the List the meta line is one line too, ellipsised, as `E-List.dc.html` draws it, so every unstamped List row is two lines tall; a row whose PR carries an origin stamp wraps its meta line at every width, because the
ellipsis hid the `session ↗` link and clipped an opened items disclosure; every row wraps again under 700 px); then the sub-lines (`PrSubLines`). There are no fact pills: every fact the old wrap of pills (`prPills`, `prChips`) carried has a cell,
and the one pill left, the run warning, is not a fact about the PR.
**Where the keys sit** (`PrRow`'s `actions`, required so no layout inherits the other's): `title` — Cards — puts the actions at the end of the title line
(`.prs-row-top`), the next-move split and the GitHub chip pushed to the trailing edge, so the 4-cell track spans the whole text column under the title at full
width, every card's tracks are the same width and line up with the card's column header, and none shifts with the width of its own next move; `side` — the List
— puts them in the table's last column, and below the 1296 px collapse on a line of their own under the track. It is the same `PrActions` either way: only its
parent changes, so no layout forks the split, its menu or its busy state. Everything is keyed `<repo>#<number>`, never by index (`pr-row-<key>`), so a re-read
that reorders the list cannot remount a row under the person's eye, nor hand a held record's drawing to the row that now sits in its slot.
**Merging and merged in place.** While a merge of the row is in flight (the page's `merging` set), the tile is a **spinner tile** instead of the checks mark — a
page-own `.prs-tile` box with a turning arc in `.prs-spin`, since `GlyphTile`'s tones are fixed marks — and the Merge cell and the split say `merging…` and
`Merging…`, both read off the same flag. When the answer says merged, the page holds a `MergeRecord` for the row and the row is drawn from that record alone, in
place: a merged tile with the merge glyph, the title, and `Merged into <base> · <method> · just now` (`mergedLine`) across where the track was, `role="status"`,
with no cells and no keys — nothing on a merged PR can be pressed, and the PR may already be gone from the payload the cells would read. The row keeps its slot
and its group (the group is read when Merge was pressed, so a re-read that would re-classify the PR cannot move it) and, once the payload drops the PR, is drawn
from the record's snapshot, so a repo whose last PR merged keeps its card and its place. Held rows then **fold** together — only when nothing is still merging
and the newest landing has been on screen `FOLD_MIN_HOLD_MS` (1.5 s; `shouldFold`), so the last answer starting the hold is what lets the fold run — into
**receipts**: `✓ #n <title> · <mergedLine>` at the card's foot in Cards (the head already says the repo) or in the List's bottom block (with it), each repo
keeping its newest `DEPARTED_KEEP`. A refused merge never folds anything: its row returns to `Merge` with the refusal in red, and the other rows' hold is not
waiting on it. At `MERGE_ANSWER_CAP_MS` (30 s) the row stops saying `merging…` and the outcome line says `no answer from GitHub yet — the next read shows
whether it merged` in red; the POST is not aborted and a late answer is still honoured.

**The warning chip.** When something is still working the PR's branch — a live or paused run on this machine or another, a launch pending on another machine, a live claim — `prRunWarning`'s reading (`run in progress on this machine`, `run in progress on <host>`, `launch pending`, `claimed by a live session`) is a warn `Pill`: at the end of the meta line in both layouts (the one `PrRow`). It is a warning and never a refusal: every action keeps exactly the state it would have without it (the spec's "warned about, not refused"). The page derives it from what the Board already polls and adds no request for it.

**Actions and their reasons.** A blocked key — the split Merge's main half, or a Merge-menu row — is `aria-disabled="true"` with a click guard — never the `disabled` attribute, which drops it from the tab order and so from a screen reader's reach — and carries its reason as its `title` and in a visually hidden `aria-describedby` span, `GatedChip`'s pattern (a menu row states it in the place of its line); the span is the key's sibling, because inside the button it would join the key's name. The reasons are `mergeBlock`, `updateBlock` and `autoMergeBlock` (and, for the Resolve conflicts row, `resolveBlock`, whose list is the pr-conflict-resolve spec's table), first match wins: `sync off` (the short word on each key of a sync-off repo, since the heading carries the sentence), `updating…` (Update, while the mark is present), `draft`, `conflicts` (Merge, auto-merge and Update alike — a conflict closes every key until it is resolved in a checkout), `checks failing` (the main half and auto-merge always; the Merge rows only while GitHub does not say `unstable`, see the override in The key strip), `no merge method allowed`, `fork does not allow edits`, `already up to date` (never on a PR GitHub says is behind: its Update stays open and GitHub's answer decides), `auto-merge not enabled on the repo`. The why-line (`.prs-why`, the first of the row's sub-lines — `PrSubLines`' `.prs-subs`, under the text column at full width, never under the keys alone; one 12 px `--ink2` line, reasons joined by ` · `; `whyLine`) says the reasons the row does not already show — the repo's and the token's (`REPO_REASONS`: `sync off`, `no merge method allowed`, `auto-merge not enabled on the repo`, `fork does not allow edits`) and `updating…` unless the outcome line already says it; a draft, a conflict, failing checks or an up-to-date branch are the row's own facts, on its cells, so the line does not repeat them. `Merge` does not ask: the main half merges with the default method and a menu row with its own (The key strip), and the menu line `merges into <base> now` is the warning. No other menu row asks either, because arming is undone by the same key, an update-branch only merges base into head, and a resolve only starts a session that merges base into head and pushes it, never forced. While a write is in flight both halves of the split Merge are `disabled` outright and its menu closes (the Open icon stays a link) — momentary, with no reason to read — until the page's re-read lands, so a second click cannot send a head SHA the first may already have moved.

**The outcome line.** `PrOutcomeLine` (`pr-outcome`, `role="status"`), the last of the row's sub-lines (`PrSubLines`) in every layout, never inside a collapsed part: one 13 px `--ink2` line: `outcomeLine`'s word for a write that stood (`merged`, `already merged`, `auto-merge armed`, `auto-merge off`, `no auto-merge was armed`), `branch updated` for an update that landed, or the server's refusal sentence verbatim in `--red` — a 409's `Head branch was modified…`, a 502's `the token lacks permission for this — …` — never a paraphrase. Every write re-reads afterwards, success or failure. A merge records no outcome line: its row is drawn merged in place, then folds into a receipt (Merging and merged in place), which is what says it. A non-merge write that takes the PR off the open list moves its line — to the foot of the repo's card in Cards, to the List's bottom block — as `#<n> <outcome>` rather than vanishing with the row that earned it (`DepartedOutcomeLine`, one component for both layouts, `role="status"` too, so each is announced; the List's text starts `<owner>/<repo>#<n>`). A PR's line clears the moment its next write leaves, and a repo keeps only its newest three departed lines (`DEPARTED_KEEP`), so a page left open through many writes does not pile them up.

**`updating…`.** GitHub answers update-branch with a 202 and merges later, so the page marks the PR at the head SHA the update was asked from (`UpdateMark`), and the row says `updating…` — its outcome line, and `Update`'s reason — for as long as the mark is present: the mark has no clock of its own, so a render never frees `Update` before a read has judged the update. Any read that shows the head moved drops the mark and says `branch updated`; one that no longer lists the PR drops the mark alone. `UPDATING_MS` (30 s, `shared/types.ts`'s `PR_UPDATING_MS`) after the update the page re-reads once and judges that answer — a new head is `branch updated`, the same head or a failed read drops the mark and its `updating…` — and the server makes the repo due at that same moment, so the re-read is GitHub's answer and not the cache's 60 s TTL. The timer's verdict lands only while the page is mounted. The Base cell says `updating…` and so does the `Updating…` half; an `updating` outcome draws no outcome line of its own, though `Update` still carries it as its reason.

### 8.12 Resizable columns

Every `<table>` on the board — Jira's Sessions, Issues and Mentions lists, Runs' Ticks and Watchdog ledgers — lets the user widen or narrow a column by its
header's right edge; grid lists that only look like tables (GitHub › PRs' List, a `Ledger` with `columns`) do not. One set of widths is stored board-wide
(the `table-columns` settings document) and applied on every desktop. The grip is `ui/ResizeHandle`; the table's props and the rules below are
`hooks/useResizableTable.ts`, the one place a table asks for them.

**The look.** An 8 px hit area flush inside the header cell's right edge (`right: 0`, never overhanging — a resized Runs header clips its overflow), the
cell's full height, `cursor: col-resize`. At rest it draws nothing. On hover and while dragging, a 2 px `--ink3` line at the cell's right edge; on keyboard
focus the board's ring, `outline: 2px solid var(--cyan)`, stated on `.ui-resize-handle:focus-visible` because the quality floor's
`:where` list does not name `[role=separator]`, and drawn inset (`outline-offset: -2px`) because a resized Runs header clips its overflow and would cut an
outset ring down to a sliver. The handle is `position: absolute` in its `th`: the Jira headers take `position: relative`, the Runs headers
keep their `position: sticky`, which is already a containing block and is never overridden. Every column has a handle except a table's last drawn one.

**The rules.** The handle is a focusable `role="separator"`, `aria-orientation="vertical"`, `aria-valuenow` the column's width, named `Resize {label}
column` from the registry (`shared/table-columns.ts`; the unlabelled headers read `Open`, `Run`, `Actions`). The pointer drags the width and one save goes
out on release; ArrowLeft / ArrowRight step 8 px (Shift 32 px) and the save goes out 500 ms after the last key. Every width is held inside the column's
floor and 1200 px. A drag or key run that ends where it began saves nothing, so the two clicks of a double-click send nothing. Double-click, Delete or
Backspace resets the whole table to its CSS layout (and cancels a pending keyboard save). The first touch of a table nobody has resized measures every drawn
header as it stands — `22%`, `auto` and auto-layout columns included — rounds and clamps each, gives a column not drawn now its default width (Issues'
Delivery without GitLab: 256 px), and only the touched column then changes. A table with saved widths is laid out from them alone: `table-layout: fixed`,
each drawn header at its px width and the table at the sum of the drawn ones (inline styles, since `.jira-issues-scroll[data-delivery] .jira-issues-table`'s
`min-width` would out-rank a sheet rule), marked `data-resized` so its scroll box can scroll sideways. The table is never narrower than its box
(`min-width: 100%`): the last drawn column, which carries no handle, is `width: auto` and takes any slack, so on a wide screen the rows reach the sheet's edge
instead of ending mid-sheet (2026-12-17; it left the space bare until then), and every column a person can drag still draws at its saved width.

**The narrow-screen fold.** At `max-width: 700px` (`useNarrow`) no handle is drawn and no saved width applies: every table draws its CSS layout, as it did
before resizing existed. The widths stay stored and return at desktop width.
