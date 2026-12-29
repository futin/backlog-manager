import { useState } from 'react';

/** What one accepted write left behind: which text or claim it was about (`null` when the write had none to name), and whether the mark has been seen gone. */
interface Note {
  subject: string | null;
  cleared: boolean;
}

/**
 * useDoneNote — how long an item modal's `plan approved` / `review lifted` / `claim released` note stands (#1043, .claude/DESIGN.md §8.7).
 *
 * The three controls that draw one (`PlanApprove`, `ReviewLift`, `ClaimRelease`) each remove a MARK from the item: the plan-review label, the in-review
 * label, the claim. The note has to outlive the mark, because the board hands the modal the re-read item as soon as the write's own re-read lands. It also
 * has to outlive a mark that is merely not re-read yet. But it must not outlive the NEXT mark: the modal stays mounted while a re-groom writes a new plan or
 * another session claims the item, and a note that never ended hid the control for it until the modal was closed and opened again.
 *
 * So the note ends when the item asks again, which is one of two things:
 *
 * - the mark was seen gone, and is back;
 * - the mark was never seen gone, but it is about another subject than the one written about — another plan's body hash, another session's claim. The board
 *   polls, so a label lifted and set again between two reads looks like one that never left, and the subject is what tells them apart. A `null` on either
 *   side means "not known" and ends nothing: the plan's hash is null for as long as its body is being read again.
 *
 * Adjusted during render, as `PlanApprove`'s `askedOf` is: an effect would paint one frame of the stale note over the new question.
 */
export function useDoneNote(marked: boolean, subject: string | null = null): { done: boolean; finish: (subject?: string | null) => void } {
  const [note, setNote] = useState<Note | null>(null);

  let standing = note;
  if (standing !== null && !marked && !standing.cleared) standing = { ...standing, cleared: true };
  else if (standing !== null && marked && (standing.cleared || (standing.subject !== null && subject !== null && standing.subject !== subject))) standing = null;
  if (standing !== note) setNote(standing);

  return { done: standing !== null, finish: (written = null) => setNote({ subject: written, cleared: false }) };
}
