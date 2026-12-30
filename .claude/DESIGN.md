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
site-wide, with each board's sync on its own row's icon (§8.9.4).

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

Cards in columns — `01-board-shape.html`, option A: today's kanban, redrawn at this scale, `BoardColumn` composing the column and `ItemCard` the card. Rejected:
each column as one sheet with hairline rows (~35 % less height, but the header grows a subtitle and the card stops being a card), and one ledger grouped by type
(the densest read, but it loses the four-column scan).

**One board per source.** Files › Board and GitHub › Board are one `BoardView` cut to their source's projects; nothing about a card, a column or the band
changes between them.

**The band.** The title names the scope, `All projects` or the one picked project, with no count line under it. Orchestrate is the band's one ink chip: the
filter panel's picked chips take `Chip`'s own pressed look rather than the ink fill the dashboard and the mock gave them, which would be a second. The band also
holds search, the `FilterBar` track, the plan-review chip and no tracker reading (§8.0's shell strip has it). The groom lines sit between the band and the
columns, one card-like row per group, because a row stands for a set of cards (mock `2026-12-29-multi-groom-mockups/board-group-lines.jpg`).

**Columns.** Four columns in a fixed order, two and then one as the width shrinks, each with its ramp `Dot` and count, on its own `--steel` ground that
stretches to the foot of the page; Archive's columns have no ground (§8.5).

**The card.** A card is told from the page by its ground, with no stroke and no shadow; its markers lead with the points so scores start at one x down a column
(mock `2026-12-26-card-points-mockups/compare.jpg`, option A; rejected: a pill at the title's right edge, which narrows every scored title and reads like the
column's count, and six size bars, a new graphic on every card). The dispatch chip stays at the right end of the marker row, always drawn.

Across the card's top edge sits at most one band: live, stale claim, held or queued. Solid hatched `--fill-live` covers a card somebody is on now and one whose
run has stopped on it for a person, told apart by the stage word alone, so a hand session and an orchestrator stage share it. The other three bands, where
nobody is on the card, take quieter paint: muted for a stale claim, pale amber for a hold that waits for the reader, neutral ink for a queued plan.

### 8.4 Runs

Runs is four pages under one rail entry, `History` (the default), `Watchdog`, `Ticks` and `Settings`, each opening on a `Band`. History and Watchdog read one
runs payload, so moving between them adds no second copy of the run list; Ticks is built from Watchdog's primitives over its own `/api/ticks`.

The shape is `03-runs-shape.html`, **option D**: the figures lead, then a split of list and detail. Rejected: the split alone (A, which lacks the figures, rows
and detail body D carries), one ledger whose selected row expands underneath (B, a long detail shoves every row beneath it down the page), and live runs first
as cards with the figure strip between them and history and the History detail in a modal (C). Watchdog is `04-watchdog.html`, option A, its own page; rejected:
folding the sweeper's per-run facts onto the runs themselves (B) and hanging the console off Runs as an aside (C).

**The wide board** (2026-09-17). With the measure set to full, a wide screen stands the figure strip as a right rail beside an unchanged split. Rejected: a
second panel holding the five figures and the selected run's own machine time (B), and that plus the run's facts and counts (C); both move readings out of the
run's own sheet to make a panel look full, and C separates the status word from the controls that act on it.

**Only the Activity sheet gives up height** on Watchdog and Ticks: the figures are drawn at their height even where the page then scrolls. On a wide board Ticks
stands Projects and Activity side by side, and each scrolls itself.

#### 8.4.0 Settings (the fourth page)

The cards that govern how a run starts and what the watchdog and the tick may do are drawn on Runs, beside the pages that show their effect (`RunsSettings`).
They are §8.6's cards, unchanged.

#### 8.4.1 History

`History` names the rail destination, not the contents: the page holds the figures, the live runs, the past runs and the selected run whole, and it is what a
person looks for when they arrive with nothing running. The band counts every state at once, with the project select and the range control as chips.

**The statistics lead.** The figure strip is one card the ground divides. A line under a figure says only what the figure means, so it reads nothing
`aggregateRuns` does not return; a comparison with a prior period or a parked count would be invented. The machine time is one stacked bar over a legend of
every stage, not seven bars of one hue, which say how long each stage took and not its share; at full width the bar is the cell's subject.

**The split.** The list is 420 px beside one detail sheet, stacked under 1100 px, and whatever does not survive that width is in the detail, which is beside the
list and not behind a click. No run opens in a modal.

**The Live sheet** draws a run as a card, not a row: a live run is what the page is opened for, and its progress bar needs a line of its own. A starting entry
stays a row with no controls, because there is no run file to show. A crashed card carries what the strip it replaced did, all of it together, or it says less
than the strip.

**The History sheet** prints the status word beside the dot, because a dot alone cannot tell done from aborted from failed (§5). A run reaches it when it has
finished, not when it has stopped reporting. Parked items show as text under the row's head, never a control, because the row is a button.

**The detail sheet's head** leads with the status word, since the state is what a person came to read and the controls act on it. Resume is one component,
`RunControls`, here and on the Watchdog page's crashed rows, so the two cannot disagree. Stop asks first through `Confirm`; a control that destroys nothing must
not read as one. In the body the attention entries come **last** (the user's call, 2026-09-17, reversing task-38): the list is usually empty, the chip above
already counts it, and it is only worth the screen when it is not.

**Rules that moved here** from the Board's deleted strips: a crashed run is a Live card, never nothing; Resume is `RunControls`, in the detail head and on
Watchdog; a launch is visible as a starting row before its run file exists.

#### 8.4.2 Watchdog

The page's reading is one status-band sheet: the phase as a word, its sentence, the sweep meter, and a flat `Policy in Settings ›` chip, because the policy is
read here and edited there. The countdown is drawn once. The policy is a three-cell row below the band, not three numbers inline, which the user found hard to
read, and it names the enabled switch: that is the user's toggle and withholds the spawn alone, while `off` is the operator's environment.

**Why it stays a page.** The console is read during a run, and its Watching set is the sweeper's, one poll tick of skew away from the runs payload by design. As
annotations on the run rows that skew would read as the list being wrong; as its own set, with `· not yet watched` on the rows that differ, it reads as the fact
it is. A row jumps to History and selects the run.

**Ticks** (`TickMonitor`; mock `RunsOps.dc.html`) is one project per row with one verdict pill; no whole-row fill, which hides the text it sits behind, and no
second `halted` pill. Its strip of recent ticks is solid marks, not tints.

#### 8.4.3 The stage track

`StageTrack` keeps seven equal columns. The node states (reached, current, stalled, not reached, skipped) are told apart by fill and ring together rather than
by shades of one colour, so a skipped `fixing` is a dashed ring and not one more grey. The fix-loop count sits in the `fixing` column, on the stage it counts.

#### 8.4.4 Subagent list

`SubagentList` shows one session's subagents under the History item row and the Jira session card (§8.9). It is behind a quiet text button, never a chip,
because it opens a reading and launches nothing, and with no count, because a closed one has fetched nothing. In a narrow list each row breaks in the same
places, so it reads as one block.

### 8.5 Archive

Archive reuses the Board's own card and column language (§8.3) rather than drawing a second one, once per source as the Board is. Its four columns are
Refactoring, Ideas, Bugs and Out of scope; the first three keep their type's ramp hue, and out of scope has none, because a rejection is a verdict rather than a
type. Cards group by month, and the month reads as a rule about the list, not a card inside it. There is no `Status` filter and no sort control: Archive's
contents are defined by staleness and rejection, and the month grouping is already the ordering.

### 8.6 Settings

Settings uses the dashboard's §8.2 card language (`../claude-agents-dashboard/.claude/DESIGN.md:225-246`) rather than a second one: a band, then borderless
`--strip` cards at 16 px radius, each a title with its own scope pill. Rows are boxless, a hairline between them, and a row's control comes from the 36 px
family.

Two pages, General and Dashboards, picked from the rail's tree (§8.0) and from a `Segmented` in the band. This page alone overrides "the rail is the only
switch", because a switch inside the page is one tap fewer than the phone's menu. Both write the one stored `settingsScope`.

The card is the scope, so a card never mixes backends, and the pill sits on the card (`this browser`, `this machine`), not once in the band: whether a change
affects anybody else differs card by card. It is the neutral `Pill`, the word carrying the distinction. Rejected: a tone of its own, since each of `PillTone`'s
members names a reading, and a second pill look in the settings block (§12.1).

General is one column at every width. Rejected: two hand-balanced columns folding at 1100 px, since a row is a label, a line and a control and reads the same
down one column on any screen. Two columns stay where two cards read side by side: GitHub › Settings, Jira › Setup, Runs › Settings.

Settings' `Segmented`s take the `pill` skin; a surface that wants another look asks through the `skin` prop, not a second class family. The watchdog's and the
tick card's numbers are steppers over a fixed ladder, because the server clamps or refuses what it is sent and a free field would offer values it will not keep.
The one exception among them is the tick card's `Five-hour usage cap`, a free 1–100 field beside an off switch: a percentage does not fit a ladder. The theme
and the default merge mode are pictured cards, not rows.

**Dashboards** is a page of its own, not a card in a column: the machine list, its selection and each machine's health and usage outgrew one. The Suggest card
spans the top, under it a list beside the selected machine's detail; add and edit open a sheet (§8.7), Remove asks inline. A remote machine's on/off is a
`Switch` first among the detail head's controls, a raised control for a state ahead of the chips that act.

### 8.7 Overlays

Three shapes, all the dashboard's own. The first two were chosen there after five drawings each (`../claude-agents-dashboard/.claude/DESIGN.md:355-444`), and
this board adopts them rather than re-running the comparison; the third, the drawer, is the dashboard's releases drawer (§8.10).

**Sidecar modal.** `Modal`: the scrim, a `--strip` panel at 16 px radius with the one shell lift (§5), a 290 px facts column left of a body with a clean top
edge, full-screen under 700 px with the facts folding above the body. The Jira surfaces pass a `head`, which splits it or draws one column (`Modal`'s header).
It has four composers, the item, the Jira issue, a mention and the reply editor; a fifth is a design change, not a reuse. The item's facts column also carries
its actions, a write among them confirmed inline in its place, and the body draws code spans on `--steel`.

There is no run modal. A run's reading is the detail sheet (§8.4.1), always beside the list, which is also the one surface able to hold Pause and Resume for the
length of a run: a modal a reader opens and closes has no standing place for them.

**Confirm and popover.** `Confirm` draws inline, in place of the chip that opened it, with no scrim: a box over the Runs page would cover the run it asks about.
`Popover` hangs under its control with a hairline border and the tooltip's small lift (§5), no scrim. Neither hides the page it floats over.

**Sheet.** `FormSheet`: scrim, air on every side, 620 px wide, the modal's lift, full-screen under 700 px, for a form that starts or saves something. A sheet
with steps puts a 13/500 stepper on a hairline; one without draws no rule.

The Orchestrate sheet has two sides, `Execute | Groom`, because both answer one question, what a session should do with this project's items. While a run is
live or starting it opens on Groom with Execute disabled, and says why in words, since a phone shows no `title`. In Groom a blocked item stays listed, disabled,
with its reason. In Execute an item's score is plain tabular text in a column of its own, never a pill: a score is not a state. Mock:
`2026-12-29-multi-groom-mockups/groom-sheet-items.jpg`.

**Drawer.** ui-kit's `Drawer`, through its `ReleasesDrawer`; this board themes it and restyles none of it (§8.10).

**Escape** has one owner, `useDialogEscape`'s stack: the topmost entry closes and nothing else. The two shells call it, so a new composer of either joins by
construction.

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
carrier: the state's word sits in the row. The Jira Board, List and Sessions filter through one `FilterBar` funnel whose foot reads `Showing N of M` (the
optional `showing` prop) with `Clear`, so there is one place the count of what is showing is printed.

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
actions` menu holds every action, and Detail's session card draws the same one. The List
(`docs/superpowers/specs/2026-11-05-jira-sessions-page-mockups/canvas/Main.dc.html`) is the same lanes as rows of one table, uncut, since a list that hides rows
cannot be scanned by eye. Its `Run ▾` shows on a row's hover or focus, so a page of ink buttons never stacks up, and stays in the DOM and tabbable.

**The session table and the Sessions page** (mocks `SessionsB.dc.html`, `SessionTable.dc.html`). Jira › Sessions is a rail page of its own, one row per session,
Live then Ended, and the one place an ended session, or one on a ticket off the board, is a row.

**The card** is §8.3's card, composed and never restated, plus what a Jira issue has: a head (type tile, key, crumb, priority), a person's disc, the raw status
word, an age and the worktree chip, a fact about the ticket and not a control. No crumb names the parent: the lane header does. The priority pill folds Jira's
five-colour scale into the board's own red, amber and grey, so the card keeps one palette.

**Run** is one button that only opens the menu, and every pick opens the launch sheet first (mock `RunButton.dc.html`). Rejected: a split whose main half opened
the sheet on one stored default action: people who run different skills on different tickets have no one action to default to, and the model and effort now
belong to the skill. It is never hidden while agents are off. **Run on** (mock `run-on-toggle.png`): a sub-task's menu can run its parent story, which owns the
branch and is usually on no board; a story under an epic gets no toggle.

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

Jira › Setup (`Setup.html`, `BoardsTen.html`) is §8.6's Settings page applied to the boards this machine follows: a `Band`, the connection banner, then cards
in Settings' own two hand-balanced columns. Rejected: boards as tiles with the query editor at the bottom of the page, and Setup as a rail entry of its own
beside Jira.

**Connection** (`JiraConnectionGroup`) is a banner above both columns and not a card in one. It reports the server's `.env` and sets nothing, because a control
here could only lie.

**Skills** (`JiraSkillsGroup`; mock `Review-Skills.dc.html` and the 2026-12-11 per-skill model and effort mock, variant B, where the spec differs the spec
wins). A row is drawn in the Run menu's own shape. Reorder is `↑` / `↓` and not drag-and-drop, for the reasons the Orchestrate order step and Settings ›
Dashboards chose arrows: keyboard-reachable, no library, testable. `Edit` swaps the row in place for its fields, rather than the mock's sheet. The template is
the row's title and not a clamped sub-line, which hid the part a person was checking. There is no default mark, because there is no default action.

**The board sheet** (`JiraBoardSheet`; `BoardSheet.html`, `NewBoard.html`) is `FormSheet`'s third composer (§8.7), one sheet for new and edit. Its interval is
the control GitHub › Settings' `Sync` card draws, so the two read alike.

**Repositories** (`JiraReposGroup`). Base, branch pattern and worktrees belong to a path and not to a project, so they sit under the path's first row only. The
card and the ticket find a tree by the key its branch carries, so this list is where a tree on `develop` is still seen and removed.

#### 8.9.4 Chip and the Sources card's Jira row

**The status pill** (`JiraChip`) is §8.0's GitHub status pill a second time, on the same `.tracker-chip*` classes: a second family for the same pill is how two
of them come to disagree. Its popover is GitHub's shape with one row per board and a Mentions row. `Sync now` in its head is site-wide. Each row's icon syncs
that board alone, on its own route, which a 429 window does not refuse: a manual-only board is the one the icon exists for. The row that the page on screen
shows wears an amber wash, so the mark follows the page instead of singling out one row for good.

**The Sources card's Jira row** (`SourcesGroup`, §8.6) is read-only: a board's interval is set on Setup's Boards card beside the roots it polls, and a second
picker here would be a second writer of one setting.

#### 8.9.5 Launch sheet

`JiraLaunchSheet` is `FormSheet`'s fourth composer (§8.7) and the board's `LaunchSheet` read for a ticket: dispatch edits code in another repository with
nobody at a terminal, so this is where the prompt is read before it is sent. The foot line says where the session lands, so the last click is not a guess.

**Action** is three picture tiles rather than a select, so what Claude will do is seen before it is chosen. There is no default action: the sheet is seeded from
the row picked in `Run ▾`.

**Review mode**, opened by a Delivery row's review button (§8.9.6) and never by `Run ▾`, is the same sheet with one pressed, inert tile and the branch locked to
the MR's source branch, not a second sheet.

#### 8.9.6 Delivery

The GitLab connection's surfaces ([spec](../docs/superpowers/specs/2026-11-12-gitlab-connection-design.md) §7; mocks
`docs/superpowers/specs/2026-11-12-gitlab-connection-mockups/`: `OptionC.dc.html` for Detail, `Cards.dc.html` for the card, `List.dc.html` for the List). Every
word, tone and mark is `lib/delivery.ts`'s, so a card, a List row and Detail can never call one MR two things; the surfaces only arrange them. An answer that
is not yet known is never drawn as `no MR`, and an unread pipeline never as passing.

**The card, the List and the band** read each ticket's lead MR; the List adds only a count of the others. A failed pipeline outranks open findings in its word,
because it blocks the merge outright, and a draft never turns amber for findings. The band's GitLab half (mock A, 2026-11-18) is never amber, since a GitLab
project has no interval to be late against. The quick filter is one value, offered in the Filters panel and, on the List, above the table too.

**A target row.** The Delivery tab (Jira detail tabs spec §4) draws one row per (project, target branch) and not one lead per ticket, because a merge into
`develop` says nothing about `demo`. The ticket's Worktrees fold (§8.9.2) sits on this tab too.

**The next row** holds the control for what is next, which only Detail rings: the card, List, band and filters keep the plain reading, so a failed pipeline
stays red there however often it is ignored here. The board never merges GitLab; a reviewed, green MR gets a link to it. The review control is on the next row
of each expanded target, so a ticket with two open targets offers two review buttons, each on its own MR. The sentence names no product, since which bot reviews
is the repository's. With review skills, `Review ▾` (mock `Main.dc.html`) offers them also on rows where the bot has no half, because picking a reviewer must
not wait on the bot's state.

#### 8.9.7 Mentions

The comments that @-mention the reader and still wait on them ([spec](../docs/superpowers/specs/2026-11-16-jira-mentions-design.md); mocks `Main.dc.html`,
`ListB.dc.html`, `ModalA.dc.html`, `Sync.dc.html` and `Rail.dc.html` in its `-mockups/canvas/`, and since phase 2 `ModalDraft.dc.html` for the reply; `ModalB`
was not picked). The fourth Jira page, between Sessions and Setup, built from the Board's own parts rather than new ones (`JiraMentionsView`): its band, a
`List | Cards` switch and its table. List has one row per open mention, Cards one card per ticket. **Dismiss** is the ticket's in both and in the modal, because
the reader answers a thread and not a comment.

**The mention modal** (`JiraMentionModal`) is thread first, on the wider side, because the thread is what the reader came for, and is read fresh on open rather
than from the list's cache. It never stacks on the ticket modal: the `@ N` mark in Detail's strip swaps Detail for it.

**Draft a reply** lives in that same modal, on an open ticket only, since a reply to a thread the reader set aside is not what `Restore` promises. A session
writes the draft and never posts it; `Post reply` does. The **Reply editor** (`JiraReplyEditor`) opens the same text as Write beside Preview, with Post in a
foot that stays in view however long either column grows.

### 8.10 Releases

The dashboard's version chip and What's new drawer, copied rather than redrawn (`../claude-agents-dashboard/client/src/styles.css`, `.rel-*`), on this board's tokens. The data is `GET /api/releases`, this checkout's own release tags (docs/subsystems/releases.md).

**The chip.** ui-kit's `VersionChip`, drawn entirely by the kit (its README and `ui-kit/styles.css` hold the geometry, type size and states; this board does not restate them). The board places it and maps its tokens: `.rail-foot` is the wrapper that makes it the rail's last element, under everything else in it, and in the phone menu its last row, and `--uk-chip-bg` maps to the recessed `--steel` well so the pill follows each palette. It reads `v0.2.0`, or `v0.2.0+3` three commits past the tag, with the kit's accent dot (`--uk-accent`, `--cyan`) while a release newer than the last one this browser opened the drawer on exists. No chip while the checkout has no version. On a phone the board passes `narrow` from `useNarrow()`, which gives the pill the kit's 44 px hit area; nothing around the wrapper may clip it.

**The drawer.** ui-kit's `ReleasesDrawer` over its `Drawer` (§8.7), drawn entirely by the kit: the head, one entry per release newest first, the type badges, Breaking as a badge of its own, the baseline rule, the notes and the PR link are the kit's markup and the kit's geometry, the same in every app that carries it (ui-kit's README is the reference). The notes go through the kit's own escape-first renderer, so a `###` line reads as a heading. This board owns only the `--uk-*` mapping in `styles.css`: each badge's status word on a 14 % tint of its own token over `--strip` (Feature `--green`, Fix `--amber-ink`, Performance `--cyan`, Breaking `--red`), a code span marked as the item body marks one — `--uk-code-bg` a `--steel` fill and `--uk-font-mono` the board's one face (§8.1), never a monospace — `--uk-z: 80`, and `--uk-zoom` on `--font-scale` so the panel fits the screen at any text size. `test/guards/ui-kit-guard.test.ts` fails on any rule here that restyles a `.uk-*` class or sets a `--uk-*` property that is not one of the kit's public tokens.

### 8.11 GitHub › PRs

GitHub's second page, switched by its tree alone (§8.0). It lists the open pull requests of the registered GitHub repos and offers exactly four writes: merge,
auto-merge, update branch and a headless conflict resolve. It draws in Settings' language rather than a new one: a band, then one of two layouts, `ui/`
primitives laid out by page-own `.prs-*` classes. What it says about a pull request is derived in `client/src/lib/`; the layouts place them and decide nothing.

**The band and the layout switch.** The title over a line of counts and age; `Refresh` and the `List | Cards` switch sit in its trailing slot, not on a row
under it (user override, 2026-11-06). The switch takes the `track` skin, not §8.6's `pill`, because this page is a port of the dashboard's Management pages and
its switch reads as theirs. Both layouts are offered at every width: the List stacks its rows rather than the layout vanishing or a table scrolling sideways.

**List**, the default: one table grouped by next move (Ready to merge, Needs you, Update, In motion, Parked) rather than by severity. It replaced ranked inbox
cards beside a matrix table, two ways to read one fact. Rows are oldest first and repos ordered by name, so nothing changes slot when a PR updates.

**Cards.** One card per repo, not a kicker over one long list, because what a person can do differs by repo: merge methods, auto-merge, sync. They flow two-up
(user override, 2026-11-06).

**Repo heading** (Cards). The tile is a plain dark branch mark, not a checks tone of the repo's worst row: a failing row already says so (user override,
2026-11-06).

**What every layout carries.** One row component, one key strip and one set of sub-lines, so the two differ only in placement and nothing one shows is lost in
the other.

**Row anatomy.** A fixed four-cell track, Checks, Review, Base, Merge, replaced a wrap of fact pills: position says which fact a cell is and the word says its
state, so hue is never the only carrier.

**The key strip.** One split next-move and an icon to GitHub, replacing four equal outlined chips (`Merge`, `Auto-merge`, `Update`, `Open ↗`), the same
too-default problem as `Run ▾` (§11): one action is what a row is for. Merge merges at once, with no Confirm.

**Actions and their reasons.** A blocked key stays focusable and says why. The run warning warns and does not block: merge, auto-merge and update keep the state
they would have had, and only Resolve conflicts reads it as a reason.

**The outcome line.** A refusal is the server's sentence, verbatim. A merge gets no line: its row is drawn merged in place, then folds into a receipt.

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
