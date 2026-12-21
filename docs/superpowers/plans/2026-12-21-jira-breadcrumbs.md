# Jira breadcrumbs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Jira modal's head crumbs and the ticket page's top-bar crumbs with one Jira-style breadcrumb — `[project tile] PROJECT / [type] PARENT / [type] KEY` — whose parent crumb is THE parent link, and drop the strip's `Parent` cell.

**Architecture:** A new hook `useParentWalk` lifts the parent read, walk-up click, busy flag and failure sentence out of `JiraTicketBody` into the two frames (`JiraDetail`, `JiraTicketFrame`). A new `JiraCrumbs` component draws the line in each frame's head; a new `ProjectTile` in `components/ui/` draws the project letter tile. The body receives the walk-up as a required `onOpenParent` (its Agent tab's `ParentSessionLine` still needs it).

**Tech Stack:** React 18 + TypeScript client, jest + Testing Library (jsdom), plain CSS in `client/src/styles.css`.

**Spec:** `docs/superpowers/specs/2026-12-21-jira-breadcrumbs-design.md` — **Mock:** `docs/superpowers/specs/mocks/2026-12-21-jira-breadcrumbs.html` (option C, every state; light theme).

**This plan specifies behaviour, signatures and exact test cases, never literal code** (user's standing rule). Where a line below reads like code it is a
signature or an expected value. Write the bodies yourself; if a plan value looks wrong against the code, say so and follow the code's evidence.

## Global Constraints

- The browser never talks to Jira: no project avatar image, no Jira URL built in the client; the project crumb is plain text, not a link.
- The parent failure line is the read's own sentence, no prefix (today's `JiraTicketBody.tsx:363-367` wording).
- Page nav accessible name stays `Ticket path`; the modal's nav is `Issue path` (tests find the page by `Ticket path` inside `<main>`, and `Modal` does not portal).
- The ticket page's pre-issue frame output (`Jira / <KEY>`, `← <origin>`, loading / failure + Retry / Forget) is unchanged.
- `JiraMentionModal` is untouched; `.jira-detail-head`, `.jira-detail-crumbs`, `.jira-detail-crumbs .jira-detail-key` and `.jira-page-crumbs` keep their rules.
- `JiraRunMenu`'s own `useParentRead` is untouched.
- `.claude/rules/board.md`: every look more than one surface draws has one home in `components/ui/`; every component cites its `.claude/DESIGN.md` subsection in its header comment; comments explain why, at length; new text wraps at 160 columns.
- Jest suites live in `test/<feature>/`; jsdom suites carry the `@jest-environment jsdom` docblock; a fetch on mount settles inside `act()` (act-guard fails the test otherwise).
- Do not run the whole `pnpm test`; run the named suites plus `pnpm run typecheck`.

## Review Focus

1. **Walk A → B → A after a failed parent read on A**: A opens with no failure line (the shared read keeps `failed` per key; only the per-ticket "asked for" stamp hides it). — Task 2 hook test.
2. **Parent answer landing after the reader moved** (modal swapped issue, modal closed, page walked or left): no walk step fires. — Task 2 hook tests; Task 3 keeps the modal's two existing cases.
3. **Double click on the parent crumb while the read is out**: one request, one walk step, `aria-busy="true"` meanwhile. — Task 1 (attrs), Task 2 (one read), Task 3 (frame).
4. **Off-board parent stub** (`type: null`, `summary: ''`): no parent tile, no `title` on the button, the button's name is the key alone. — Task 1.
5. **Long keys and summaries in a narrow head** (modal at 700 px fold, page narrow): the crumbs wrap, the actions do not get pushed off. — Task 5 `/ui-verify` overflow check.

---

### Task 1: `ProjectTile` and `JiraCrumbs`

Draw the mock's crumb line (every "Modal head" state in the mock — with parent, busy, no parent, stub with no type) as a self-contained component. No frame uses it yet.

**Files:**
- Modify: `client/src/components/ui/IssueTypeTile.tsx` — add `ProjectTile` beside `IssueTypeTile` (same `.ui-issue-type` family, so `test/guards/design-guards.test.ts` guard 7's family list needs no new entry and the tile look keeps one home).
- Create: `client/src/components/jira/JiraCrumbs.tsx`
- Modify: `client/src/styles.css` — near `.ui-issue-type` (`:5140-5143`) a letter-tile rule; the `.jira-crumbs` rules AFTER `.jira-page-crumbs` (`:1718-1720`), with a comment saying why: `.jira-page-crumbs` has the same specificity and sets `--ink3`/`baseline`, so a `.jira-crumbs` rule declared earlier in the sheet loses to it on the page.
- Test: `test/jira/jira-crumbs.test.tsx` (new, jsdom)

**Interfaces:**
- Produces: `ProjectTile({ project }: { project: { key: string; name: string } })` — a `<span class="ui-issue-type" data-kind="project" aria-hidden="true">` holding the first character of `project.key`, `title` = `project.name` when non-empty; renders nothing for an empty key. No `data-tone`.
- Produces: `JiraCrumbs({ issue, label, className, walk, children }: { issue: JiraIssue; label: string; className?: string; walk: { open: () => void; busy: boolean }; children?: ReactNode })` — ONE `<nav aria-label={label} className="jira-crumbs <className>">`.

**Look** (mock `.cr`, `.pj`, `.sl`, `.k`, `.ln`): `.jira-crumbs` — flex, wrap, `align-items: center`, gap 6 px, 12 px, `--ink2`, `min-width: 0`; separators `--ink3`; the issue key 600 `--ink`. The parent button reuses the existing `.jira-detail-parent` class (link look, `[aria-busy='true']` progress cursor). The project tile letter: 11 px, 600, inside the 18 px neutral tile (`.ui-issue-type[data-kind="project"]`). The frame's `className` adds placement only — never colour, alignment or weight.

**Order inside the nav:** `ProjectTile`, project key text (`title` = project name when non-empty), `/`, then when `issue.parent !== null`: `IssueTypeTile(parent.type)`, parent key `<button type="button" class="jira-detail-parent">` (`title` = parent summary when non-empty, `aria-busy`/`aria-disabled` `"true"` while `walk.busy`, else absent; click → `walk.open()`), `/`; then `IssueTypeTile(issue.type)`, issue key; then `children`. Every `/` is `aria-hidden="true"`.

- [ ] **Step 1: Write the failing tests** in `test/jira/jira-crumbs.test.tsx`. Fixture: issue `PAY-131`, project `{ key: 'PAY', name: 'Payments' }`, type `{ name: 'Story', level: 0, subtask: false }`, parent `{ key: 'PAY-120', summary: 'Refund flows', type: { name: 'Epic', level: 1, subtask: false }, status: null }`; `walk = { open: jest.fn(), busy: false }`.
  - `names the nav by its label and carries the frame class`: `getByRole('navigation', { name: 'Issue path' })` has classes `jira-crumbs` and `x-frame` (passed `className="x-frame"`).
  - `reads project / parent / issue in order`: the nav's text, whitespace-collapsed, is `PPAY/PAY-120/PAY-131`; the nav holds 3 `.ui-issue-type` elements; the first has `data-kind="project"`, no `data-tone`, `title="Payments"`, `aria-hidden="true"`, text `P`; the second's `title` is `Epic`; the third's `title` is `Story`.
  - `the parent key is a button titled by the summary`: `getByRole('button', { name: 'PAY-120' })` has `title="Refund flows"` and class `jira-detail-parent`; it is the only button in the nav; clicking it calls `walk.open` once.
  - `busy marks the button`: with `busy: true`, the button has `aria-busy="true"` and `aria-disabled="true"`; with `busy: false` neither attribute is present.
  - `no parent: no button and one separator`: parent `null` → `queryByRole('button')` is null; text is `PPAY/PAY-131`; exactly one `[aria-hidden="true"]` element whose text is `/`.
  - `stub parent: no tile, no title`: parent `{ key: 'PAY-120', summary: '', type: null, status: null }` → 2 `.ui-issue-type` in the nav; the button's name is `PAY-120` and it has no `title` attribute.
  - `empty project name sets no title`: project `{ key: 'PAY', name: '' }` → neither the tile nor the key text carries a `title`.
  - `children draw last, inside the nav`: `children = <span>· Sprint 42</span>` → the nav's last child's text is `· Sprint 42`.
  - `separators are hidden from assistive tech`: every element whose text is `/` has `aria-hidden="true"`.

- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-crumbs.test.tsx` — expect FAIL (module not found).
- [ ] **Step 3: Implement** `ProjectTile`, `JiraCrumbs` and the CSS as above. Header comments: `ProjectTile` cites §8.9.1 and says why it shares `IssueTypeTile`'s file and family; `JiraCrumbs` cites §8.9.2 and says why it owns its look rather than the frame class (the page's `.jira-page-crumbs` is `--ink3`/`baseline`, `styles.css:1718`, and still dresses the pre-issue frame).
- [ ] **Step 4: Run** `pnpm exec jest test/jira/jira-crumbs.test.tsx test/guards/design-guards.test.ts test/guards/one-home.test.ts` and `pnpm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** — `git add` the four paths; `git commit -m "feat(jira): JiraCrumbs and ProjectTile for Jira-style breadcrumbs"`.

---

### Task 2: `useParentWalk`

**Files:**
- Create: `client/src/hooks/useParentWalk.ts` (beside `useParentRead`; two frames call it, so it is not a frame-local helper).
- Test: `test/jira/jira-parent.test.tsx` — add a `describe('useParentWalk — the frame's walk up', …)` using the suite's existing deferred-`fetch` harness (`urls`, `pending`, `land`) and its `issue()`/`detail()` fixtures.

**Interfaces:**
- Consumes: `useParentRead(parentKey: string | null): { read: ParentRead; ask: () => Promise<JiraIssue | null> }` (`client/src/hooks/useParentRead.ts`).
- Produces: `export type ParentWalk = { open: () => void; busy: boolean; error: string | null }` and `useParentWalk(issue: JiraIssue | null, step: (parent: JiraIssue) => void): ParentWalk`.

**Behaviour** (moved unchanged from `JiraTicketBody.tsx:111-122` and `:185-205`): holds `useParentRead(issue?.parent?.key ?? null)`; `busy` = read `loading`; `open()` is a no-op while busy or with no parent; otherwise stamps "asked for" with `issue.key`, asks, and calls `step(parent)` only if the answer is non-null AND the key shown is still the one asked on (a ref updated every render); `error` is the read's failure sentence only while the stamp equals the current key; a change of `issue?.key` resets the stamp DURING render (React's adjust-state-on-prop-change), so the new key's first frame has no error. `null` issue: holds no key, reads nothing, `error` null, `busy` false.

- [ ] **Step 1: Write the failing tests** (`renderHook(({ i }) => useParentWalk(i, step), { initialProps })`, `step = jest.fn()`; sub-task `SUB = issue('PAY-175', { parent: { key: 'P-1', summary: 'S', type: null, status: null } })`):
  - `null issue reads nothing`: `open()` → `urls` stays `[]`; `busy` false; `error` null.
  - `no parent reads nothing`: `issue('PAY-9')` → same.
  - `open walks to the parent once`: `open()` twice before landing, each in its own `act()` reading a fresh `result.current.open` (the busy guard is the render-time `busy` flag, moved unchanged, so the second call must see the `loading` render) → `urls` is `['/api/jira/issue/P-1']`, `busy` true; `land(0, json(detail('P-1')))` → `step` called once with an issue whose `key` is `P-1`; `busy` false.
  - `a failure is the server's sentence, and no step`: `land(0, json({ error: 'boom' }, 500))` → `error` is `boom`; `step` not called. (Check `fetchJiraDetail`'s error shape for the 500 body the suite already uses; match the existing `useParentRead` failure case.)
  - `an answer for a key walked away from is dropped`: `open()` on SUB, rerender with `issue('PAY-176', { parent: { key: 'P-1', … } })` (same parent key, different issue), land → `step` not called.
  - `A → B → A shows no stale failure` (Review Focus 1): fail on SUB (`error` `boom`), rerender with `issue('PAY-9')` → `error` null; rerender with SUB → `error` null.
  - `unmount mid-read walks nowhere`: `open()`, `unmount()`, land → `step` not called.
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-parent.test.tsx` — expect the new cases FAIL (module not found).
- [ ] **Step 3: Implement** `useParentWalk` with the header comment carried over from the body's parent-read comments (why the stamp, why the reset during render, why the key ref), citing §8.9.2.
- [ ] **Step 4: Run** `pnpm exec jest test/jira/jira-parent.test.tsx` and `pnpm run typecheck` — expect PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(jira): useParentWalk lifts the parent walk out of the ticket body"`.

---

### Task 3: The modal wears the crumbs; the body and strip give up the parent link

Mock states: "Modal head — issue with a parent", "parent read failed", busy, "no parent; parent stub with no type".

**Files:**
- Modify: `client/src/components/jira/JiraTicketBody.tsx` — remove `useParentRead`, `parentAskedFor` (state + its line in the key-change reset at `:114-122`), `parent`/`parentRead`/`parentBusy`/`parentError`/`openParent`/`parentLink` (`:185-205`) and the parent alert (`:362-367`); add required prop `onOpenParent: () => void`, passed to `JiraAgentTab` where `openParent` went (`:283`). Keep `keyRef` and the key-change reset for the write error. Rewrite the header's "parent read" bullet (`:45`) and the `onOpenIssue` doc (`:90`).
- Modify: `client/src/components/jira/JiraTicketStrip.tsx` — drop the `parentLink` prop (`:53`, `:69-70`) and the `Parent` cell (`:130`); fix its header comment.
- Modify: `client/src/components/jira/JiraDetail.tsx` — call `useParentWalk(src, (p) => onOpenIssue(p, childrenOf))`; replace the `.jira-detail-crumbs` div (`:93-105`) with `<JiraCrumbs issue={src} label="Issue path" className="jira-detail-crumbs" walk={…}>` whose `children` is the `· <sprint>` span (sprint non-null, non-empty); after `.jira-detail-acts`, when `walk.error !== null`, a `<p className="jira-modal-error jira-detail-head-error" role="alert">` with the sentence; pass `onOpenParent={walk.open}` to the body. Drop the `IssueTypeTile` import if unused. Rewrite the header's "The head" paragraph (`:22-28`), "Who owns what" (`:33-36`) and the walk paragraph (`:48`).
- Modify: `client/src/components/jira/JiraTicketPage.tsx` — `JiraTicketFrame` calls `useParentWalk(issue, (p) => issue !== null && onOpenIssue(issue, p))` ABOVE the `issue === null` early return (`:135`) and passes `onOpenParent={walk.open}` to the body. Its top bar stays as is in this task (Task 4 replaces it).
- Modify: `client/src/styles.css` — `.jira-detail-head-error { flex-basis: 100% }`; delete `.jira-detail-crumb-parent` and `.jira-detail-crumb-in` (`:1468-1469`, now unused — grep first); update the `.jira-detail-parent` comment (`:1458`), which names the `Parent` fact.
- Modify: `.claude/DESIGN.md` §8.9.2 — the head-crumbs paragraph (~`:708-709`), the strip cell list naming `Parent` (~`:735`), "The parent link and the parent-live line" (~`:779`): one parent link, the head's crumb button; its failure under the head.
- Test: `test/jira/jira-detail.test.tsx`, `test/jira/jira-ticket-body.test.tsx`, `test/helpers/ticket-body-cases.ts`.

**Interfaces:**
- Consumes: `JiraCrumbs`, `ParentWalk`, `useParentWalk` (Tasks 1–2).
- Produces: `JiraTicketBody`'s required `onOpenParent: () => void`; `JiraTicketStrip` without `parentLink`.

- [ ] **Step 1: Update the tests first.**
  - `jira-detail.test.tsx:296` and `:330`: the head reads `getByRole('navigation', { name: 'Issue path' })` with whitespace-collapsed text `PPAY/PAY-120/PAY-131· Sprint 42` (adjust the project letter/key to the suite's fixture project — check `ISSUE.project`); `:297` becomes `fact('Parent')` is null.
  - `:1121-1123`: the strip's cells no longer include `Parent` (`expect(cells).not.toContain('Parent')`, and the other three still present).
  - The parent `describe` from `:1757`: `parentLink()` becomes `within(getByRole('navigation', { name: 'Issue path' })).getByRole('button', { name: 'P-1' })` with `title="S"`. The first case (`:1770`, the "names the parent in the head crumb as text…" case) is renamed "links the parent in the head crumb; a double click reads P-1 once and pushes it with the same childrenOf" and asserts the nav text `PPAY/P-1/PAY-175· Sprint 42` (fixture project) and no `.jira-detail-crumb-in`. `:1803-1804` ("no link without a parent"): no button in the nav, `fact('Parent')` null. The `alerts()` helper (`:1762`) reads the whole modal, so:
    - `:1789` ("a failed read …"): `alerts()` is `['boom']`, and that alert is inside `.jira-detail-head`.
    - `:1884` is renamed "draws the read alert in the head and the write alert under the strip; the next crumb click clears only the read one": after both fail, `alerts()` is `['boom', 'Jira refused: nope']` (head first, DOM order); after the next crumb click with a held read, `['Jira refused: nope']`.
    - every other case in that `describe` keeps its assertions with the new `parentLink()`.
  - `ticket-body-cases.ts:483` asserts the strip's `PAY-3 Refund flows` button, which this task deletes: replace it with `within(strip()).queryByRole('button', { name: /PAY-3/ })` is null.
  - `ticket-body-cases.ts:466-471`: the case keeps "sprint is a cell, absent when the ticket has none" and asserts `Parent` is absent for a ticket WITH a parent too (mount with `ISSUE`, whose `parent` is `PAY-3`) — the cell is gone, not conditional. Every `mount` of the body in this helper and in `jira-ticket-body.test.tsx` passes `onOpenParent` (a `jest.fn()`).
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-detail.test.tsx test/jira/jira-ticket-body.test.tsx` — expect FAIL on the crumb, cell and alert-order cases.
- [ ] **Step 3: Implement** the file changes above.
- [ ] **Step 4: Run** `pnpm exec jest test/jira/jira-detail.test.tsx test/jira/jira-ticket-body.test.tsx test/jira/jira-ticket-page.test.tsx test/jira/jira-parent.test.tsx test/jira/jira-mention-modal.test.tsx test/guards/one-home.test.ts test/guards/design-guards.test.ts` and `pnpm run typecheck` — expect PASS (the page suite still passes: its top bar is unchanged in this task). Then `grep -rl "parentLink\|jira-detail-crumb-parent\|jira-detail-crumb-in" client/src` — expect no hits (the test suite keeps a `parentLink()` helper name and a negative `.jira-detail-crumb-in` assertion on purpose).
- [ ] **Step 5: Commit** — `git commit -m "feat(jira): the modal's head crumb is the parent link; the strip's Parent cell goes"`.

---

### Task 4: The ticket page's top bar wears the crumbs

Mock states: "Page top bar — landed", "Page — pre-issue `Jira / KEY`" (unchanged).

**Files:**
- Modify: `client/src/components/jira/JiraTicketPage.tsx` — in the landed frame replace the `<nav className="jira-page-crumbs">` (`:180-196`) with `<JiraCrumbs issue={issue} label="Ticket path" className="jira-page-crumbs" walk={walk} />` (no sprint, no `Jira /`, no board crumb); under `.jira-page-top`, when `walk.error !== null`, `<p className="jira-modal-error" role="alert">` with the sentence. Remove `onPicked`, `picked`, `pickBoard`, `usePersistedState`/`JIRA_BOARD_KEY` and `useJiraContext` if nothing else in the file reads them (check). Pre-issue frame untouched. Rewrite the header's crumb description and walk paragraph (`:35`).
- Modify: `client/src/styles.css` — delete `.jira-page-crumb-parent` (`:1720`) if unused (grep).
- Modify: `.claude/DESIGN.md` §8.9.2 top-bar paragraph (~`:715-716`).
- Test: `test/jira/jira-ticket-page.test.tsx`; run `test/ui/deep-link-app.test.tsx` unchanged.

**Interfaces:**
- Consumes: `JiraCrumbs` (Task 1), the `walk` from Task 3's `useParentWalk` call in `JiraTicketFrame`.

- [ ] **Step 1: Update the tests first** in `jira-ticket-page.test.tsx`:
  - `crumbs()` (`:144-146`): join the nav's children's text, skipping empty ones (type tiles carry no text), with `' '`; update its doc comment.
  - `:359` case: pre-issue still `Jira / PAY-12`; landed becomes `P PAY / PAY-3 / PAY-12` (the fixture's project — check `ISSUE.project`; parent `PAY-3` is a stub with `type: null`, so no parent tile). Retitle to drop "full crumbs".
  - `:379` ("no board crumb … not on the picked board") is replaced by: "the landed top bar draws no `Jira` and no board crumb, whatever board is picked" — landed `crumbs()` does not contain `Jira` nor `BOARD_NAME`.
  - `:453`: same expected value as `:359`'s landed.
  - New: "the parent crumb walks the page up": add `details['PAY-3'] = () => ok(detail({ ...ISSUE, key: 'PAY-3', summary: 'Refund flows', parent: null }))` (adjust `id`/`url` to the fixture's shape) — an unlisted key stays pending (`:84`), so without it the read never lands; the key is read twice (the parent read, then the page's own detail read after the step). Then click `getByRole('button', { name: 'PAY-3' })` inside the `Ticket path` nav → the page shows `PAY-3` (`crumbs()` ends with `PAY-3`) and the Back chip reads `← PAY-12`.
  - New: "a failed parent read says so under the top bar": the parent read answers 500 `{ error: 'boom' }` → one `role="alert"` with text `boom`, and it is not inside `.jira-page-body`.
  - `:430`, `:436`, `:480` (`toMatch(/PAY-1x$/)`) keep passing unchanged.
- [ ] **Step 2: Run** `pnpm exec jest test/jira/jira-ticket-page.test.tsx` — expect FAIL on the landed-crumb, board-crumb and new cases.
- [ ] **Step 3: Implement** the file changes above.
- [ ] **Step 4: Run** `pnpm exec jest test/jira/jira-ticket-page.test.tsx test/ui/deep-link-app.test.tsx test/jira/jira-detail.test.tsx test/guards/one-home.test.ts test/guards/design-guards.test.ts` and `pnpm run typecheck` — expect PASS. `grep -l "pickBoard\|JiraCrumbs\|useParentWalk" test/` and add any other hit to the run.
- [ ] **Step 5: Commit** — `git commit -m "feat(jira): the ticket page's top bar is the Jira breadcrumb"`.

---

### Task 5: `/ui-verify`

- [ ] Run `/ui-verify` against the mock `docs/superpowers/specs/mocks/2026-12-21-jira-breadcrumbs.html` for the modal (with parent, no parent, stub parent, parent failed, busy) and the ticket page (landed, pre-issue), light theme, with fixture data where the live board has no sub-task; include the overflow check of Review Focus 5 (long parent key + summary at the 700 px modal fold and a narrow page). Also read the computed style of the page's crumb nav (`getComputedStyle`): `color` is `--ink2`'s value and `align-items` is `center`, the same as the modal's — jest cannot see the cascade. Fix defects on the branch and commit each fix as `fix(jira): …`.
