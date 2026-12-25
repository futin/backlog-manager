import type { JiraMentionDraft } from '../../../../shared/types';

/**
 * keptReplies — a mention reply the person edited and has not posted, kept while the dialog is closed (#880; DESIGN.md §8.9.7 for the box it belongs to).
 *
 * The edited text was `DraftReply`'s own state, and every way out of the mention modal unmounts that box: Escape, the scrim, ✕, `Open full page ↗`, and the
 * walk's step to another ticket. Any of them dropped the edit with nothing said, and the reopened box showed the session's draft again. So the box writes each
 * edit here and starts from it.
 *
 * **In memory, one entry per ticket, never localStorage.** An unposted reply is the text of a Jira comment, and a copy in the browser's storage would outlive
 * the draft on the server, the day and the person at the screen. A reload starts from the server's draft, as it always did.
 *
 * **An entry is for the draft that was on screen when it was written (`at`), not for the ticket.** A newer draft that lands while the dialog is closed is
 * what the next open shows: nobody chose the old words over it. One that landed while the box was open, and was offered and not taken, is already `at` here,
 * so the reopened box shows the edit with the same offer: `seed` is the draft the edit started from, and the two differing is what draws the offer.
 */
export interface KeptReply {
  /** The draft the edit started from. */
  seed: Pick<JiraMentionDraft, 'at' | 'text'>;
  text: string;
}

const kept = new Map<string, KeptReply & { at: string }>();

/** The edit kept for this ticket, if the draft on screen (`at`) is still the one it was written over. */
export function keptReply(key: string, at: string): KeptReply | null {
  const entry = kept.get(key);
  return entry !== undefined && entry.at === at ? entry : null;
}

export function keepReply(key: string, at: string, reply: KeptReply): void {
  kept.set(key, { ...reply, at });
}

export function dropReply(key: string): void {
  kept.delete(key);
}

/** For the suites: module state outlives a test's unmount, which is the point of it everywhere else. */
export function resetKeptReplies(): void {
  kept.clear();
}
