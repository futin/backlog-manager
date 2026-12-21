# Jira breadcrumbs — design

Mock (picked option C, every state): [`mocks/2026-12-21-jira-breadcrumbs.html`](mocks/2026-12-21-jira-breadcrumbs.html).

## Intent

The Jira issue modal (`JiraDetail`) and the ticket page (`JiraTicketPage`) each draw a crumb line today, in two different shapes and neither one Jira's:

- modal head: `[type tile] KEY · Type · in PARENT-KEY summary · sprint` — all text;
- page top bar: `Jira / <board name> / PARENT-KEY summary / KEY` — all text, no glyphs.

The parent is reachable only through the strip's `Parent` cell (`JiraTicketBody`'s `parentLink`). The user wants Jira's breadcrumb — `[project] PROJECT / [parent
type] PARENT / [type] KEY` — on both surfaces, so a ticket reads the way it does in Jira and walking up to the parent happens where Jira puts it.

## Goals

- One crumb line, the same on the modal head and the page top bar: project, then the parent (when there is one), then the issue, separated by `/`.
- The parent crumb is THE parent link: clicking it walks to the parent exactly as the strip's `Parent` cell does today (modal: `JiraView`'s walk; page: the
  page's own walk), with the same busy state and the same failure sentence.
- The strip's `Parent` cell goes; the crumb replaces it, so each surface has one link to the parent, not two.

## Non-goals

- No grandparent. The issue carries one parent level (`JiraIssue.parent`); showing epic › story › sub-task would cost a read per open.
- The project crumb does not link anywhere (user's ruling): there is no in-app project page, and a Jira project URL would be a second link out built outside the
  server's `url` — the browser never builds a Jira link (DESIGN.md §8.9).
- No project avatar image (the browser never talks to Jira) — the project tile is a letter tile.
- The mention modal (`JiraMentionModal`) keeps its own head; it shows a mention, not the ticket body. It wears `.jira-detail-head`, `.jira-detail-crumbs` and
  `.jira-detail-key` (`JiraMentionModal.tsx:216-219`; the key's weight is the rule `.jira-detail-crumbs .jira-detail-key`, `styles.css:1457`), so all three
  rules stay as they are; so does `.jira-page-crumbs`, which the page's pre-issue frame still wears (`styles.css:1718-1719`).
- No Cmd/Ctrl/middle-click exit on the parent crumb (the Children rows have one; adding it here is a separate ask).
- The ticket page's pre-issue frame (`Jira / <KEY>`, no issue landed yet) is unchanged — no project, type or parent is known there.

## Decisions (user's)

- **Option C, "Replace"**: the crumbs become the parent link and the strip's `Parent` cell is removed; the parent-read failure line moves from under the strip
  to under the head / top bar.
- **Project crumb is plain text.**
- **Approach 1, lift the parent walk into the frames** (below).

## Approaches considered

1. **Lift the parent walk into the frames — picked.** A hook owns the parent read, the walk-up click, the busy flag and the failure sentence; each frame
   (`JiraDetail`, `JiraTicketFrame`) calls it, draws a shared crumbs component in its head, draws the failure line under the head, and hands the walk-up down
   to the body as `onOpenParent` (the Agent tab's `ParentSessionLine` still needs it). One read, one link, one failure line per surface; the frame owns the head
   and the body owns the content, as today. Cost: code moves out of `JiraTicketBody`, and the parent cases of the shared ticket-body table move to the frames.
2. **Body keeps the read and hands crumbs up** (render callback or portal into `Modal`'s `head` slot). Smallest body diff, but it inverts frame-owns-head /
   body-owns-content, and a portal into the head slot is fragile. Rejected.
3. **Crumbs inside the body, above the `<h2>`.** Literally where Jira draws them and the simplest wiring (the read is already there), but in the modal the body
   scrolls under the sticky head, so the crumbs scroll away and the head is left holding only its actions. Rejected.

## Design

### The crumb line (`JiraCrumbs`, new, `client/src/components/jira/`)

ONE element: `JiraCrumbs` renders the `<nav>` itself (flex-wrap, 12 px, `--ink2`, gap 6 px — the modal crumbs' type scale today) and takes the frame's layout
class as a `className` prop and its accessible name as a `label` prop; there is no second wrapper. The page passes `label="Ticket path"` (today's name, which
`test/jira/jira-ticket-page.test.tsx:146,232,253,506` and `test/ui/deep-link-app.test.tsx:153-206` use as the "ticket page is on screen" detector inside
`<main>` — `Modal` does not portal, so the modal must NOT carry that name); the modal passes `label="Issue path"`. A trailing `children` slot draws after the
issue crumb, inside the nav — the modal's `· <sprint>` goes there. In order:

1. **Project**: a letter tile (first character of `issue.project.key`) in the 18 px radius-5 neutral tile `IssueTypeTile` draws (`--strip-hi`, `--ink2`) —
   a new `components/ui/` component (e.g. `ProjectTile`) that wears `.ui-issue-type` with no `data-tone`, never a page-local copy of that look
   (`.claude/rules/board.md`, "every look more than one surface draws has one home in `components/ui/`", guarded by `test/guards/one-home.test.ts:153`), then
   `issue.project.key` as text. `title` on both is `issue.project.name` (omitted when empty). Plain text, no link. *My call*: neutral tile, not the red the
   exploration mock used — red is the bug tone in this design (§8.9.1), and every project would read as one.
2. `/` (`aria-hidden`, `--ink3`-ish separator).
3. **Parent** (only when `issue.parent !== null`): `IssueTypeTile` for `parent.type` (draws nothing when `null`, as on a stub), then the parent key as a
   `<button>` in the existing `.jira-detail-parent` link look, `title` = `parent.summary` when non-empty, `aria-busy`/`aria-disabled` while the read is out.
   Then `/`.
4. **Issue**: `IssueTypeTile` for `issue.type`, then the key at 600 `--ink` — the current `.jira-detail-key` weight. Not a link.

The modal appends `· <sprint>` after the issue (kept from today, sprint non-null and non-empty); the page does not draw the sprint. `· Type` and the parent's
`· in … summary` text go — the type name is the tile's `title`, the summary the parent button's `title`. The page drops `Jira /` and the board-name crumb
(`onPicked`, `pickBoard`), and with them the page's only use of the board pick for the crumb (the pick may still be read for anything else; the builder checks).

Both crumb blocks (the modal's `.jira-detail-crumbs` div and the page's `.jira-page-crumbs` nav) are replaced by `JiraCrumbs`. The shared look — flex-wrap,
`align-items: center`, gap 6 px, 12 px `--ink2`, the issue key at 600 `--ink` — lives in a rule on `JiraCrumbs`' OWN class (e.g. `.jira-crumbs`), never on
the frame's: `.jira-page-crumbs` is `--ink3` and `baseline` (`styles.css:1718`) and the key weight today is `.jira-detail-crumbs .jira-detail-key`
(`styles.css:1457`), which would not match on the page. The frame's `className` contributes placement only (`min-width`, its slot in the head / top bar), so
the two surfaces cannot drift; `.jira-page-crumbs` and `.jira-detail-crumbs` keep their rules for the pre-issue frame and the mention modal.

### The parent walk (`useParentWalk`, new hook)

Takes the issue shown as `JiraIssue | null` and the frame's walk step (`onOpenIssue`-shaped callback). `JiraTicketFrame` returns early on the pre-issue frame
(`issue === null`, `JiraTicketPage.tsx:127,135`), so it calls the hook ABOVE that return with `null`; with `null` the hook holds no key, reads nothing and returns
no error, and the pre-issue frame draws no failure line. Moves, unchanged in behaviour, what `JiraTicketBody` does today: `useParentRead(parent?.key ?? null)`,
the `parentAskedFor` stamp and its during-render reset on a key change (`JiraTicketBody.tsx:114-122` — without it a parent failure redraws after a walk
A → B → A, since the shared read keeps its failed state per key), its own key ref so an answer for a ticket the reader has walked away from is dropped
(`JiraTicketBody.tsx:111-112`, `185-205`), busy while `loading`, and the failure sentence shown only for the key it was asked on. Returns
`{ open, busy, error }`. The body keeps its own `keyRef` and key-change reset for the write-error line.

- `JiraDetail` calls it with `JiraView`'s walk (`onOpenIssue(p, childrenOf)`); `JiraTicketFrame` with the page's walk (`onOpenIssue(issue, p)`, as the body's
  `onOpenIssue` wrapper does today).
- The frame passes `open` to `JiraCrumbs` and to `JiraTicketBody` as a new required `onOpenParent`; the body hands it to `JiraAgentTab` as today, and loses
  its own `useParentRead`, `parentLink`, `parentAskedFor`, the strip's `parentLink` prop and the `Parent` cell (`JiraTicketStrip`).
- `JiraRunMenu`'s own `useParentRead` is untouched — the read is shared module-wide per key (`lib/jira-parent.ts`), so the frame's hold and the menu's agree.

### The failure line

`<p role="alert">` with today's wording — the read's own sentence, no prefix (`JiraTicketBody.tsx:190,363-367`; the mock shows a placeholder for it) —
drawn by the frame: in the modal as a full-width row at the end of the head (`flex-basis: 100%`), in the page under
the top bar. It is the same sentence the strip's alert line draws today, just moved. The body's write-error line stays under the strip.

### Docs

- `.claude/DESIGN.md` §8.9.2: the modal's head-crumbs paragraph (~lines 708-709) and the ticket page's top-bar paragraph (~lines 715-716), both describing
  today's shapes; the strip line naming `Parent` (~line 735), and "The parent link and the parent-live line" (~line 779), which says the link is
  drawn twice and its failure sits under the strip — now one crumb button and a line under the head / top bar.
- Header comments of `JiraDetail`, `JiraTicketPage`, `JiraTicketBody` (the "who owns what" paragraphs and the "parent here is TEXT" paragraph, now wrong) and
  `JiraTicketStrip`.

## Left to the builder

- Whether `useParentWalk` lives in `hooks/` or beside the frames; whether `JiraCrumbs` lives in `components/jira/` or `components/ui/` (`.claude/rules/board.md`: a look
  more than one surface draws has one home in `components/ui/` — both callers are Jira frames, so `components/jira/` is the expected home; pick and say why).
- The exact test reshuffle: the crumb and `Parent`-cell assertions in `test/jira/jira-detail.test.tsx`, `test/jira/jira-ticket-page.test.tsx`,
  `test/jira/jira-ticket-body.test.tsx`, `test/jira/jira-parent.test.tsx`, `test/helpers/ticket-body-cases.ts` (these name `useParentRead`, `parentLink`
  or the `Parent` cell today) and `test/ui/deep-link-app.test.tsx` (reads the page's `Ticket path` nav, whose name stays).
- The page's pre-issue frame keeps `Jira / <KEY>`; if the builder finds the crumb component can draw it cleanly from the key alone, that is fine, but the
  output must stay as it is.
