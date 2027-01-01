import type { ReactNode } from 'react';

import { useDialogEscape } from '../../hooks/useDialogEscape';
import { useNarrow } from '../../hooks/useNarrow';

/**
 * Modal — the sidecar (.claude/DESIGN.md §8.7 "Sidecar modal", the design
 * spec's §6.1 and §12.2).
 *
 * A shell with air around it: `--scrim` over everything, a `--strip` panel at
 * 16 px radius carrying the design's ONE shell lift (§5 — `0 24px 64px` at
 * `--shadow2`; popovers, via `ui/Popover`, are the one other floating
 * surface and take a smaller lift and no scrim), a 290 px facts column left
 * of a body with a clean top edge.
 *
 * **This is the only modal shell anywhere in this app, and that is a decision rather than a coincidence** — stated here because a future reader should not have
 * to re-derive it from the spec, the same way `RunControls`' header states its own "why one component". There is no run modal and none is added: everything a
 * run modal would have drawn is the Runs page's own detail sheet (§8.4.1), always beside the list. That sheet, and not a modal, is where `RunControls` stands
 * for the length of a run: a Pause or a Resume has to have a standing place, which a surface a reader opens and closes does not offer. So `Modal` is composed
 * by exactly five surfaces, the
 * backlog item (`board/ItemModal.tsx`), since Jira phase 2 the Jira
 * issue (`jira/JiraDetail.tsx`, §8.9.2), which is the item modal's twin
 * and has no run to show either, since Jira mentions the mention modal (`jira/JiraMentionModal.tsx`, §8.9.7) — a ticket's comment thread, with no run
 * either — since the Markdown reply the reply editor (`jira/JiraReplyEditor.tsx`, §8.9.7), Write and Preview side by side over the mention modal, and since
 * the merge job the merge log (`github/MergeLogModal.tsx`, §8.11), what unattended merging did, opened from GitHub › PRs. A sixth composer is a design
 * change, not a reuse.
 *
 * **It owns the scrim, the exit and the Escape key, and its composers own none of them.** `useDialogEscape` is called HERE rather than by the item modal, which
 * is what keeps bug-23's rule — one owner, a LIFO stack, the topmost dialog closes — true of every surface that opens through this shell without each of them
 * having to remember it. `FormSheet` calls it the same way, so a new composer of either shell joins by construction. `ui/Confirm` calls it too (bug-53) and is
 * not a dialog: it draws inline, which is how the Stop can ask first without becoming a modal.
 *
 * `useNarrow` is the single authority for the 700 px shape, called rather than
 * restated as an `@media` rule of this family's own: under it the panel goes
 * full-screen and the facts column folds ABOVE the body instead of beside it.
 * A media query could carry the geometry but not the reading order, and two
 * copies of the breakpoint that had to agree is exactly what that hook exists
 * to prevent.
 *
 * **`head` is the split shape's, and only the Jira surfaces pass it** (Jira sessions spec §7.3, `Detail.dc.html`; DESIGN.md §8.9.2). Given a head, the
 * shell draws it across both columns, and the two columns become an even split on the board's ground rather than the 290 px facts column beside a body:
 * Detail's left column is a session card with a four-up facts grid and a history timeline, which 290 px stacked into one long ribbon. It is a SHAPE of
 * this one shell, not a second shell — scrim, exit, Escape and the 700 px fold are unchanged, and under 700 px the head, the facts and the body stack in
 * that order. The item modal passes none and keeps the sidecar exactly.
 *
 * **`head` with no `facts` is the single shape** (`.ui-modal-single`; Jira detail tabs spec §7.1, `B-Modal.html`), with two composers: Jira Detail, whose
 * ticket body brought its own strip and tabs, so a second column would only split one reading in two, and the merge log, one list under its filters. The head
 * band is the split shape's, drawn across the one column; under it the body alone, on the board's ground and at the split shape's width (spec §7.1 keeps
 * today's), scrolling under the head so the head's exits stay in reach. Scrim, exit, Escape and the 700 px fold are the shell's here too — under 700 px the
 * head and the body stack, the body the one scroller. The mention modal and the reply editor pass `facts` and keep the split; nothing about `lead` changes.
 *
 * **`tall` holds the panel at one height** (`.ui-modal-tall`: 820 px, or the screen less 48 px), with the body's scrollbar gutter reserved. The shell centres
 * a panel as tall as its content, so a body that filters a list would move the whole dialog, filters included, on every switch. The merge log is its one
 * composer; every other keeps its content's height, Jira Detail included. With it the body draws no top padding on a desktop, so a bar stuck to the top of
 * the scroll leaves no strip above it for rows to show through: the content brings its own.
 *
 * **`labelledBy` names the dialog by one element of its own** instead of `label`: Detail's body draws the ticket's title as its one `<h2>`, so the dialog
 * points at that heading rather than repeating its text in a string that could drift from it (or name the dialog twice). Exactly one of the two is passed.
 *
 * **`lead` weights the split toward the facts slot** (1.6 : 1 rather than Detail's 1.05 : 1), for the mention modal, whose facts slot is the comment thread
 * — the thing the reader opened it for — and whose body is a short ticket summary (`ModalA.dc.html`). A class on the shell, so the 700 px fold, which
 * comes later in the sheet at the same specificity, still collapses it to one column.
 *
 * **`foot` is a full-width band after the body**, for the reply editor (spec `2026-11-18-jira-reply-markdown-design.md`): its counter, Close and Post reply
 * sit under BOTH columns, as one action row for the whole dialog, rather than inside whichever column happened to be last. Passing one adds a grid row
 * (`.ui-modal-footed`) under the clamped content row, so the columns still scroll and the band never scrolls away; under 700 px the split shape's one
 * panel scroll keeps the band stuck to the bottom of the screen.
 *
 * **`over` stacks this shell above another one** (`.ui-modal-over` on the scrim and the panel, z 62 / 63 over 60 / 61): the reply editor opens over the
 * mention modal that launched it. Escape needs nothing new — `useDialogEscape`'s LIFO already closes the topmost dialog first. With neither prop the DOM
 * is exactly what it was.
 */
export function Modal({
  label,
  labelledBy,
  head,
  lead = false,
  facts,
  foot,
  over = false,
  tall = false,
  children,
  onClose
}: ({ label: string; labelledBy?: never } | { labelledBy: string; label?: never }) & {
  /** The split shape's full-width head (see the header); absent, the shell is the sidecar. With no `facts`, the single shape. */
  head?: ReactNode;
  /** The split shape only: give the facts slot the wider column (see the header). */
  lead?: boolean;
  /** The facts column. Absent only with a `head` — the single shape, which draws no facts slot at all. */
  facts?: ReactNode;
  /** A full-width action band after the body (see the header); absent, no band and no extra row. */
  foot?: ReactNode;
  /** Stack above another open modal (see the header). */
  over?: boolean;
  /** One fixed height, whatever the body holds (see the header). */
  tall?: boolean;
  children: ReactNode;
  onClose: () => void;
}) {
  const narrow = useNarrow();
  useDialogEscape(onClose);
  // `head` alone is the single shape; `head` with `facts` the split. With no head the facts slot is always drawn — the sidecar's two columns.
  const single = head !== undefined && facts === undefined;
  const split = head !== undefined && !single;
  const footed = foot !== undefined;
  const className = [
    'ui-modal',
    split ? 'ui-modal-split' : null,
    split && lead ? 'ui-modal-lead' : null,
    single ? 'ui-modal-single' : null,
    tall ? 'ui-modal-tall' : null,
    narrow ? 'ui-modal-narrow' : null,
    footed ? 'ui-modal-footed' : null,
    over ? 'ui-modal-over' : null
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      {/* The scrim is the exit a pointer reaches for first; the close control
          below is the one a keyboard reaches. Both, because neither alone is
          "a real exit" (§6.1) for both kinds of reader. */}
      <div className={over ? 'ui-modal-scrim ui-modal-over' : 'ui-modal-scrim'} data-testid="modal-scrim" onClick={onClose} />
      <div className={className} role="dialog" aria-modal="true" aria-label={label} aria-labelledby={labelledBy}>
        <button type="button" className="ui-modal-close" aria-label="close" onClick={onClose}>
          ✕
        </button>
        {/* Two slots, named rather than positional: a facts column that is
            always the facts and a body that is always the content is what lets
            the 290 px / fold-above geometry live in one stylesheet rule instead
            of in whatever order a composer happened to pass its children in. */}
        {head !== undefined && <div className="ui-modal-head">{head}</div>}
        {!single && <div className="ui-modal-facts">{facts}</div>}
        <div className="ui-modal-body">{children}</div>
        {footed && <div className="ui-modal-foot">{foot}</div>}
      </div>
    </>
  );
}
