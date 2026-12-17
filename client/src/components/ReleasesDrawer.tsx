import { ReleasesDrawer as KitReleasesDrawer, type ReleasesResponse } from 'ui-kit';

import { useDialogEscape } from '../hooks/useDialogEscape';
import { useNarrow } from '../hooks/useNarrow';

/**
 * The What's new drawer (.claude/DESIGN.md §8.10, docs/subsystems/releases.md): every release this checkout carries, newest first, behind the rail's
 * version chip. The drawer itself — the scrim, the panel, the ✕ and every entry's markup — is ui-kit's (`ReleasesDrawer`, spec D15/D16 in futin/release-kit
 * `docs/superpowers/specs/2026-10-18-shared-releases-ui-design.md`); this wrapper is the two things that stay this app's: Escape and the phone shape.
 *
 * Escape: `useDialogEscape(onClose)` here and `closeOnEscape={false}` on ui-kit's drawer, so the key keeps one owner and the drawer stays the sixth entry on
 * the stack. Left at ui-kit's default, the drawer would bind a `keydown` listener of its own beside the stack's, and one press would close it AND the item
 * modal it opened over — bug-23's exact defect, which `test/board/dialog-escape.test.tsx` pins.
 *
 * The phone shape: `narrow` is `useNarrow()`, the 700 px reading every overlay here uses — ui-kit's CSS has no media queries, so the host decides.
 *
 * Notes: ui-kit's own `renderNotesHtml` — escape-first, so a PR body's `## What's new` section, written by whoever opened the PR, is safe to set as HTML with
 * no sanitiser behind it, and it reads the same in every app (ui-kit v0.3.0 removed the `renderNotes` prop). This board's `renderMarkdown` is no longer
 * used here; it stays the item modal's.
 *
 * `data` is typed as ui-kit's own `ReleasesResponse`, the type `useWhatsNew` hands over: the hook fetches the answer itself and allows an older server whose
 * releases carry no `items`, which this app's server type (`shared/types.ts`, `items` required) does not.
 *
 * Rendered by `AppShell`, never inside the rail: the phone menu is a transformed ancestor, and a transformed ancestor turns a `position: fixed` panel into
 * one positioned inside it (the dashboard's reason, measured there).
 */
export function ReleasesDrawer({ data, onClose }: { data: ReleasesResponse; onClose: () => void }) {
  const narrow = useNarrow();
  useDialogEscape(onClose);

  return (
    <KitReleasesDrawer
      data={data}
      onClose={onClose}
      closeOnEscape={false}
      narrow={narrow}
    />
  );
}
