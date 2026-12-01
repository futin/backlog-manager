import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';

/*
  Keeping a press off the enclosing card (DESIGN.md §8.3 "The card", §8.9.1's Jira card) — the one home of a guard six controls re-typed (#658).

  A card is a role="button" that opens something (the item modal, Jira Detail) on click, on Enter/Space, and on a Jira card or row a middle-click opens the
  ticket page. Any control inside it therefore stops three things, and only three:

  - `click`: without it one click on the inner control does its own thing AND opens the card's.
  - `auxclick`: a middle-click on the inner control is nobody's, and must not reach the card's or row's own middle-click (Jira spec §2.3). Stopping
    propagation never cancels the browser's own default — a middle-click on a link still opens it in a new tab — it only keeps an ancestor's handler from
    firing as well.
  - `keydown`, bounded to Enter and Space, the two keys the card's own handler acts on. That handler bubbles from ANY descendant and calls
    `preventDefault()` + its open. Left unstopped, Enter on an inner link has that handler run first, and its `preventDefault()` cancels the ANCHOR'S OWN
    activation (which the browser runs as the default action of that keydown) — the modal opens and the link is never followed, with no other keyboard path
    to it. On an inner button, Enter's activation is cancelled the same way, and Space opens the card on keydown while the button's own keyup click still
    fires — both open, the double-open the click half prevents, back through the keyboard.

  Stopping EVERY key instead was a real bug (`DispatchButton`, before this file): React 18 delegates keydown at the root, so a synthetic stopPropagation also
  stops the native event and nothing at `window` ever sees it. With focus still on the inner button after its sheet opened — where focus is, since nothing in
  the sheet takes it — Escape never reached the dialog stack's window listener and the sheet would not close; the same for the drawer's Escape while its
  head button held focus.

  Nothing here calls `preventDefault()`: the inner control's own default is the whole point of pressing it.
*/

const stop = (e: MouseEvent | KeyboardEvent): void => e.stopPropagation();

/** The three handlers, to spread on a control that sits directly inside a card: `<a {...stopCardPress}>`. */
export const stopCardPress = {
  onClick: stop,
  onAuxClick: stop,
  onKeyDown: (e: KeyboardEvent): void => {
    if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
  }
};

/**
 * A `<span>` carrying `stopCardPress`, for a control that cannot take the handlers itself — a `Chip`, whose `onClick` is a bare `() => void` by design, so
 * the stopping has to happen one level out. It still happens before the card's own handlers: these fire on the way up, and the card is further up.
 */
export function Contained({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={className} {...stopCardPress}>
      {children}
    </span>
  );
}
