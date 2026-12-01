import { useState } from 'react';

import { Chevron } from '../ui/Chevron';
import { Fold } from '../ui/Fold';
import { WorktreeRow } from './JiraWorktreeRow';
import type { JiraWorktree } from '../../../../shared/types';

/* The ticket's Worktrees fold (DESIGN.md §8.9.6). The file keeps its old name from when it also held the flat Worktrees list, which had no caller left
   once the fold replaced it and was deleted (#659); `JiraTicketBody.tsx` imports the fold from here. */

/**
 * The ticket's Worktrees as a fold (Jira detail tabs spec §4.6; mock `Main.html`'s Worktrees fold; DESIGN.md §8.9.6): closed by default, `Worktrees N` on
 * its summary, the same `WorktreeRow`s once open. It sits at the bottom of the Delivery tab — a worktree is where the delivery's branch is checked out — or
 * of the Ticket tab on a ticket with no Delivery tab, so it is never lost with the tab. Its open state is its own and resets with the ticket (the body keys
 * it by key); the fold is closed because the list is a cleanup chore, not a reading, and it must not push the target rows down.
 */
export function WorktreesFold({ trees, issueKey, live, home }: { trees: readonly JiraWorktree[]; issueKey: string; live: boolean; home: string | null }) {
  const [open, setOpen] = useState(false);
  const head = (
    <>
      <Chevron dir={open ? 'down' : 'right'} />
      <span className="jira-wt-fold-label">Worktrees</span> <span className="jira-tab-count">{trees.length}</span>
    </>
  );
  return (
    <Fold className="jira-wt-fold" open={open} onToggle={() => setOpen((o) => !o)} head={head}>
      <ul className="jira-wt-list">
        {trees.map((t) => (
          <WorktreeRow key={t.path} tree={t} home={home} liveKey={live ? issueKey : null} showRepo />
        ))}
      </ul>
    </Fold>
  );
}
