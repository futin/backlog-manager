import { useState } from 'react';

import { useAction } from '../../hooks/useAction';
import { clearHold } from '../../lib/agents';
import { NO_REASON } from '../../lib/live-bar';
import { Chip } from '../ui/Chip';
import { Confirm } from '../ui/Confirm';
import { Fact } from '../ui/Fact';
import type { BacklogItem, ItemHold } from '../../../../shared/types';

/** What clearing does, per kind of stop. Neither promises that the next run gets further: clearing only lets one take the item. */
function consequence(hold: ItemHold): string {
  if (hold.kind === 'needs-answers') {
    return 'Runs can take this item again. Unless its plan now holds the answers, a run will likely stop on the same questions.';
  }
  const machine = hold.host ?? 'the machine that parked it';
  return (
    `Runs can take this item again. The parked work is neither continued nor removed: a run on ${machine} will likely stop at its worktree again, a run ` +
    'elsewhere starts from the beginning.'
  );
}

/**
 * HoldClear — why an orchestrator run stopped this item for a person, and the item modal's **Clear hold** (.claude/DESIGN.md §8.7: facts in the modal's own
 * column, the confirmation `ui/Confirm` inline in place of the chip, never a second overlay). Drawn under the dispatch control, whose button the hold
 * disables, and above `ReviewLift`.
 *
 * The reason is printed in full here because the card can only cut it to a title, which a touch reader never sees. It is the run's own words, so it is drawn
 * as text and never through the Markdown renderer. The machine is the claim's `host` as recorded, not the card's label for it: this is where a person looks
 * for the worktree, and the name on the claim is the one that machine gives itself. A fact the claim does not carry leaves no label — an item parked over a
 * leftover worktree records neither worktree nor branch, and names both in its reason.
 *
 * The click sends the id of the claim comment this hold came from (`clearHold`), so the server refuses to clear a stop the reader has not seen, and its
 * sentence is printed verbatim with the control back. `onCleared`'s presence is what draws the control, as `ReviewLift`'s `onLifted` is; the facts need no
 * callback, so a render site with nothing to re-read still says why the item is held.
 */
export function HoldClear({ item, onCleared }: { item: BacklogItem; onCleared?: () => void }) {
  // The comment the open confirmation is about, not a flag: a poll can replace the hold under it, and `Confirm` would then clear a stop nobody has read.
  const [asking, setAsking] = useState<number | null>(null);
  // The comment whose hold was cleared here, not a flag: a run that stops the item again writes another claim, and that hold has to be read, not hidden
  // under a note about the last one.
  const [cleared, setCleared] = useState<number | null>(null);
  const { busy, error, run } = useAction();
  const { hold } = item;

  if (cleared !== null && (hold === undefined || hold.commentId === cleared)) {
    return (
      <p className="item-claim-note" data-testid="hold-cleared">
        hold cleared
      </p>
    );
  }
  if (hold === undefined) return null;

  // The confirm closes at once, so a second press lands on nothing; `useAction`'s guard covers one that arrives before the repaint.
  const accept = (): void => {
    setAsking(null);
    run(() => clearHold({ ...item, hold }), {
      onSuccess: () => {
        setCleared(hold.commentId);
        onCleared?.();
      }
    });
  };

  return (
    <div className="item-facts-claim">
      <dl className="item-facts-list">
        <Fact label="on hold">
          <span className="hold-reason">{hold.reason ?? NO_REASON}</span>
        </Fact>
        <Fact label="run">
          <span className="item-facts-path">{hold.run}</span>
        </Fact>
        {hold.host !== undefined && <Fact label="machine">{hold.host}</Fact>}
        {hold.worktree !== undefined && (
          <Fact label="worktree">
            <span className="item-facts-path">{hold.worktree}</span>
          </Fact>
        )}
        {hold.branch !== undefined && (
          <Fact label="branch">
            <span className="item-facts-path">{hold.branch}</span>
          </Fact>
        )}
      </dl>
      {onCleared &&
        (asking === hold.commentId ? (
          <Confirm
            label="confirm clear hold"
            testId="hold-clear-confirm"
            acceptLabel="Confirm"
            dismissLabel="Keep on hold"
            onDismiss={() => setAsking(null)}
            onAccept={accept}
          >
            {consequence(hold)}
          </Confirm>
        ) : (
          <Chip size={28} data-testid="hold-clear" title="let runs take this item again" disabled={busy} onClick={() => setAsking(hold.commentId)}>
            Clear hold
          </Chip>
        ))}
      {error !== null && (
        <span className="run-controls-error" data-testid="hold-clear-error">
          {error}
        </span>
      )}
    </div>
  );
}
