import { useEffect, useRef } from 'react';

/**
 * One owner for the Escape key: a module-level LIFO stack of the dialogs that
 * are currently open, and exactly one `window` listener, which closes the top
 * entry and nothing else.
 *
 * bug-23: before this, ItemDrawer, LaunchSheet, RunDrawer and OrchestrateSheet
 * each carried their own copy of the same four-line effect, binding `keydown`
 * on `window` and calling their own `onClose` unconditionally. Two of them are
 * mounted together BY DESIGN — BoardView and ArchiveView both keep the item
 * drawer open behind the launch sheet, which is deliberate and separately
 * tested — so one press ran both callbacks and took the drawer the user
 * expected to come back to. DOM nesting cannot rank `window` listeners and a
 * bubbling `stopPropagation` cannot reach them, so ranking has to be explicit,
 * and it has to live somewhere every dialog can see. That is this module.
 *
 * Three of them now, not four: task-37 deleted `RunDrawer` with the rest of
 * the run's detail on the Board (the run is the Runs page's own inline sheet,
 * never a dialog), so it left the stack rather than moving up it. Nothing in
 * this module changed for that — which is the point of a stack whose entries
 * are removed by identity.
 *
 * Five since Jira phase 2: the Jira issue modal (`components/jira/JiraDetail.tsx`) composes `ui/Modal` and the Jira board sheet
 * (`components/jira/JiraBoardSheet.tsx`) composes `ui/FormSheet`, so both joined the stack through the two shells, by construction — the item modal,
 * `LaunchSheet`, `OrchestrateSheet` and those two. Nothing here changed for that either, which is what moving the call into the shells (task-40) bought.
 *
 * Six since the What's new drawer: `ReleasesDrawer` (`components/ReleasesDrawer.tsx`) — and it can open from the rail over any of the other five, which the
 * stack already ranks. It joined through a third shell, `ui/Drawer`, until #298 moved the drawer into ui-kit; ui-kit's drawer binds its own `keydown` unless
 * told not to, so the wrapper is the one exception to "the shells call this": it calls the hook itself and passes `closeOnEscape={false}`.
 *
 * Seven since Jira phase 5: `JiraLaunchSheet` (`components/jira/JiraLaunchSheet.tsx`) composes `ui/FormSheet`, so it joined by construction like the board sheet
 * before it, with nothing here changed — `FormSheet`'s composers are now `LaunchSheet`, `OrchestrateSheet`, `JiraBoardSheet` and it. It is hosted once, in
 * `JiraView`, after the issue modal, so a sheet opened from the modal's `Run ▾` ranks above it by mount order.
 *
 * Eight since the Dashboards card's add/edit sheet: `DashboardSheet` (`components/settings/DashboardSheet.tsx`) composes `ui/FormSheet`, its fifth composer,
 * and joined by construction with nothing here changed.
 *
 * Nine since Jira mentions: `JiraMentionModal` (`components/jira/JiraMentionModal.tsx`) composes `ui/Modal`, its third composer after the item modal and
 * `JiraDetail`, and joined by construction with nothing here changed. It is hosted by the Mentions page and by `JiraView` (both through
 * `MentionModalHost`), opens over the Board, Sessions and the ticket page, and never stacks on the ticket modal (the strip's mark swaps them).
 *
 * Ten since the reply editor: `JiraReplyEditor` (`components/jira/JiraReplyEditor.tsx`) composes `ui/Modal`, its fourth composer, portalled into `.shell`
 * and mounted after the mention modal it opens from, so it ranks above it — joined by construction with nothing here changed.
 *
 * Eleven since the merge log: `MergeLogModal` (`components/github/MergeLogModal.tsx`) composes `ui/Modal`, its fifth composer, hosted by `PullRequestsView`,
 * and joined by construction with nothing here changed.
 *
 * One entry is not a dialog at all, and it is not one of the eleven: bug-53's
 * `ui/Confirm.tsx`, the inline confirmation the run's Stop opens (as do the claim release, the Jira board sheet's `Delete board`, the Skills card's `×` and the
 * Jira modal's `Stop session`). It paints no
 * scrim and floats over nothing, but it calls this hook while it is drawn,
 * because the rule is about who owns the key — a listener of its own would run
 * beside this one, and one press would close it and the dialog under it.
 *
 * The second non-dialog entry is `ui/Popover.tsx`, the panel that hangs under a control, in the same shape: mounted only while open, one call to this hook,
 * closing only itself. It has eleven composers — the tracker strip's (`components/TrackerChip.tsx`), the band's Filters and Sort, and since Jira phase 2
 * the Jira chip's (`components/JiraChip.tsx`), the Jira board picker (`components/jira/JiraBoardPicker.tsx`) and the board sheet's roots search
 * (`components/jira/JiraBoardSheet.tsx`, drawn OVER that sheet, so it is the topmost entry while open) and, since Jira phase 5, `Run ▾`'s panel
 * (`components/jira/JiraRunMenu.tsx`, on the card and in the modal) Detail's Move-to panel (`components/jira/JiraTicketStrip.tsx`, the Status chip's, in the ticket body's strip since Jira detail tabs) and `SessionOpen`'s `Session actions` menu (`components/jira/SessionOpen.tsx`, on the deck card and in Detail's session card) and, since the Runs and GitHub restyle, `PrActions`' `Merge menu` (`components/github/PrActions.tsx`, beside every pull request in all three layouts) and, since Jira review skills, the Delivery row's `Review menu` (`components/jira/ReviewMenu.tsx`, opened by the split's `More reviewers` chevron or the ghost `Review ▾`) — and each is its own entry while it is open. The Jira
 * board's Filters are `FilterBar`'s own panel, already counted. Its click-outside is its own `pointerdown` listener — this module owns the key, not the
 * pointer.
 *
 * The third non-dialog entry is the Skills card's inline editor (`SkillEditor` in `components/jira/JiraSkillsGroup.tsx`, 2026-11-20 review-skills spec §2):
 * drawn in place of the skill row it edits, mounted only while open, one call to this hook, and Escape cancels the edit and nothing under it — the same
 * shape as `Confirm`, and like it not one of the ten. While its write is out its close does nothing, as `FormSheet`'s does under `busy`: the press is absorbed
 * and the draft stays for the refusal to land on (#880).
 *
 * The fourth non-dialog entry is the Jira board's drag (`JiraDragEscape` in `components/jira/JiraDragEscape.tsx`, 2026-12-02 board drag-and-drop spec §4.6): mounted
 * while a card is lifted, with a close that does nothing — dnd-kit's own sensors cancel the drag on Escape, so the entry only absorbs the press, and it comes off
 * one macrotask after the drag ends so the same press cannot reach a popover or dialog beneath. Not one of the ten either.
 *
 * They stay `window` listeners rather than becoming element handlers because
 * none of these overlays traps focus (each one's own comment says so): Escape
 * has to work wherever focus happens to sit, including on the card button that
 * opened the sheet. The `<dialog>` element would get topmost-only Escape from
 * the platform for free, and was rejected in grooming: it also brings its own
 * focus, scroll-locking and backdrop behaviour to every surface at once, which
 * is a redesign rather than this fix.
 *
 * Module state rather than a React context, the same shape `lib/view-keys.ts`
 * already uses: four suites mount these components standalone, and Board and
 * Archive are separate lazy chunks, so a provider would have to sit in
 * `App.tsx` and every isolated mount would need wrapping to keep working.
 *
 * **Ranking is by mount order — the most recently opened dialog owns Escape.**
 * That is a contract now, not an accident: the sheet mounts after the drawer it
 * layers over, so it wins, and the drawer is top again the moment it unmounts.
 * One case is knowingly out of scope: nothing traps focus, so a keyboard user
 * can tab to a card behind the sheet and open the drawer AFTER it, which makes
 * the drawer topmost in this stack while the sheet is still painted above it.
 * Ranking by paint order instead would mean a z-index registry; the bug being
 * fixed here is one press closing two dialogs, and that stays fixed either way.
 */

/** A mounted dialog's slot in the stack. The callback is a mutable field
 *  rather than the entry itself so that the entry's IDENTITY — its position —
 *  survives every re-render of its host (see the effect below). */
type Entry = { onClose: () => void };

const stack: Entry[] = [];

function onKey(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  const top = stack[stack.length - 1];
  if (top !== undefined) top.onClose();
}

export function useDialogEscape(onClose: () => void): void {
  const entry = useRef<Entry>({ onClose });
  /* Written on every render, deliberately: every call site — the two overlay
     shells, `Confirm` and `Popover` — is handed an inline arrow
     (`onClose={() => setOpen(null)}`), so the callback has a new
     identity every time its host re-renders. Reading it through the ref is
     what lets the registration effect below take an empty dependency array. */
  entry.current.onClose = onClose;

  useEffect(() => {
    const mine = entry.current;
    stack.push(mine);
    /* Installed on the first entry and removed with the last, rather than kept
       permanently: an app-wide listener that outlives every dialog would make
       "removes its Escape listener when it unmounts" (launch-sheet.test.tsx)
       assert nothing, and would leave this module holding a key nobody is
       waiting on. */
    if (stack.length === 1) window.addEventListener('keydown', onKey);

    return () => {
      /* By identity, never `pop()`: a dialog can unmount while another sits
         above it — closing the drawer from its own button with the sheet still
         open — and popping would evict the wrong one. */
      const at = stack.indexOf(mine);
      if (at !== -1) stack.splice(at, 1);
      if (stack.length === 0) window.removeEventListener('keydown', onKey);
    };
    /* Empty on purpose. An effect keyed on `[onClose]` would tear its entry
       down and re-push it on every render of the host, silently climbing the
       drawer back above the sheet — and BoardView re-renders on a 5s runs poll
       and on `useNow`, so that would happen while the user was just reading.
       Stack position is fixed for the dialog's mounted lifetime; only the
       callback behind it may change. */
  }, []);
}
