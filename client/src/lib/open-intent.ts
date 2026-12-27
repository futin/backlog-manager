/**
 * open-intent — which frame a click on a ticket opens (Jira detail tabs spec §2.3, decision 11; DESIGN.md §8.9.2). Pure: the surfaces read it off their own
 * click events and the platform string, so the rule is one function and not an expression per surface that could disagree.
 *
 * Every surface that opens Detail — a Board card, an on-board lane header's title, a List row, a deck card, a Sessions row, a Mentions row's key (the mention
 * modal, there), a Children row inside the modal — opens the MODAL on a plain click, as it always has, and the full ticket PAGE on Cmd-click (macOS),
 * Ctrl-click (elsewhere) or a middle-click. These surfaces are buttons, `role="button"` divs and table rows, not links: there is no URL to open in a new
 * browser tab, so the modifier is read off the event rather than left to the browser. Both modifiers are honoured on every platform — the title names the
 * platform's own, but a Ctrl-click on a Mac reaching `click` at all (some trackpads) or a Cmd-click through a remote desktop should not quietly open the modal
 * instead.
 */

/** The fields of a mouse event the rule reads — a React `MouseEvent` satisfies it, and a test can hand a plain object. */
export interface ClickLike {
  metaKey: boolean;
  ctrlKey: boolean;
  button: number;
}

/** Whether this click asks for the full page rather than the modal: a held Cmd or Ctrl, or the middle button (`button === 1`, an `auxclick`). */
export function wantsPage(e: ClickLike): boolean {
  return e.metaKey || e.ctrlKey || e.button === 1;
}

/**
 * Whether an `auxclick` asks for the full page: the middle button alone. `auxclick` also fires for the RIGHT button (`button === 2`), and a Cmd- or
 * Ctrl-right-click — on macOS a plain Ctrl-click, which the OS turns into a secondary click — still carries the modifier, so `wantsPage`'s modifiers must not
 * be read here or that gesture opens the page. This is the auxclick half of the rule `wantsPage` is the click half of (#644): every `onAuxClick` that opens
 * Detail reads it, so the surfaces cannot disagree again.
 */
export function wantsPageAux(e: ClickLike): boolean {
  return e.button === 1;
}

/**
 * The `title` each surface gains, naming the platform's own modifier: `⌘-click: full page` where the platform string says Mac, `Ctrl-click: full page`
 * everywhere else. Takes the string rather than reading `navigator`, so the wording is testable on any machine.
 */
export function fullPageTitle(platform: string): string {
  return /Mac/i.test(platform) ? '⌘-click: full page' : 'Ctrl-click: full page';
}

/**
 * The browser's platform string, for `fullPageTitle`: `navigator.userAgentData.platform` where the browser has it (Chromium, which deprecates
 * `navigator.platform`), else `navigator.platform`, else `''` — which reads as not-Mac, the wording for the larger share of machines.
 */
export function browserPlatform(): string {
  if (typeof navigator === 'undefined') return '';
  const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  return data?.platform ?? navigator.platform ?? '';
}

/** What an element that opens a ticket spreads onto itself: the click, the middle-click and the title that says there is a second frame. */
export interface PageClickProps {
  onClick: (e: ClickLike) => void;
  onAuxClick: (e: ClickLike) => void;
  title: string | undefined;
}

/**
 * The whole trio for one element: `onOpen` on a plain click, `onOpenPage` on a Cmd-, Ctrl- or middle-click, and the title naming the modifier. Six surfaces
 * wrote it by hand and the lane header's title, which should have been the seventh, had only the plain click (#936). With no `onOpenPage` every click is
 * `onOpen` and there is no title to promise otherwise. A caller whose element shows another title overrides it after the spread. The List's and the Sessions
 * page's `<tr>` keep handlers of their own, because a row must first ask whether the press was on a control inside it (`rowOpens`).
 */
export function pageClickProps(onOpen: () => void, onOpenPage: (() => void) | undefined): PageClickProps {
  return {
    onClick: (e) => (onOpenPage !== undefined && wantsPage(e) ? onOpenPage() : onOpen()),
    onAuxClick: (e) => {
      if (onOpenPage !== undefined && wantsPageAux(e)) onOpenPage();
    },
    title: onOpenPage === undefined ? undefined : fullPageTitle(browserPlatform())
  };
}
