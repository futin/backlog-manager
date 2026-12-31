import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { useAction } from '../../hooks/useAction';
import { useCopy } from '../../hooks/useCopy';
import { useDoneNote } from '../../hooks/useDoneNote';
import type { ItemBody } from '../../hooks/useItemBody';
import { approvePlan } from '../../lib/agents';
import { awaitsPlanReview, planApprovePrompt } from '../../lib/plan-review';
import { Chip } from '../ui/Chip';
import { Confirm } from '../ui/Confirm';
import type { BacklogItem } from '../../../../shared/types';

/**
 * PlanApprove — the item modal's **Approve plan** (#367), drawn under the facts column's dispatch control and above `ClaimRelease` (.claude/DESIGN.md §8.7:
 * the confirmation is `ui/Confirm`, inline in place of the chip, never a second overlay).
 *
 * A tick's groom writes its plan with the `plan-review` mark, and every execute gate refuses an item that carries it until a person has read the plan. Before
 * this, lifting the mark meant a terminal — `backlog.mjs plan-review '#N' off` or deleting a frontmatter line — while the plan itself was being read here.
 * The person reading it is the one entitled to approve it, so the approval sits beside the body.
 *
 * Two shapes, by source, because the board writes tracker items and never item files:
 *
 * - **Tracker** — `Approve plan` → a confirm → `POST /api/items/plan-review` with `planReview: false`, one of the guarded item write routes. Success draws a
 *   `plan approved` note in place of the chip and asks the board to re-read (`onApproved`), so the dispatch chip above stops reading `Review plan` once the
 *   fresh item lands. The note ends when the item asks again: the mark is back, or it stands over another text than the approved one (`useDoneNote`, #1043). A
 *   refusal prints the server's sentence verbatim and the chip comes back.
 * - **Files** — no request at all, because the board never writes item files. A line saying why, and `Copy prompt`, which copies a sentence a Claude session
 *   can act on (`planApprovePrompt`). It reads `Copied` for 2 s; with no clipboard API, or a refused write, the prompt is drawn below so it can be selected by
 *   hand — `WorktreeRow`'s posture, and `useCopy`'s state machine.
 *
 * Drawn only for an item `awaitsPlanReview` answers true for — open and carrying the mark, the rule the band chip counts and the Board's `Awaiting review`
 * filter narrows by; anything else renders nothing, so the modal can mount it unconditionally.
 *
 * **An approval is for the text on screen** (#884). `plan.hash` names it, goes out with the write, and the server refuses when the issue has another body by
 * then. A hash that changes while the question is open closes the question: it was asked about a plan that is no longer the one shown.
 *
 * **With no such text there is no approval.** The route reads a request without a hash as "do not check" (the CLI sends none), so a chip left live over
 * `loading…` or a failed read would approve a plan nobody has seen. The chip is held instead, `holdOf`'s sentence under it says why, and it lets go on the
 * read that brings a text with its hash. The sentence always names the way on, so no item is left unapprovable: the modal's `Read again` after a failed read,
 * the CLI when the server names no hash (a server from before #884, or a proxy that drops the header), where reading again may never help.
 */
export function PlanApprove({
  item,
  plan,
  onApproved
}: {
  item: BacklogItem;
  /** The body the modal is drawing — what an approval would be for. */
  plan: Pick<ItemBody, 'body' | 'hash' | 'failed'>;
  onApproved?: () => void;
}) {
  const bodyHash = plan.hash;
  const holdId = useId();
  const [stage, setStage] = useState<'idle' | 'confirm'>('idle');
  const note = useDoneNote(awaitsPlanReview(item), bodyHash);
  // Compared during render, not in an effect: an effect would paint one frame of the old question over the new text, and that frame can be clicked.
  const [askedOf, setAskedOf] = useState(bodyHash);
  if (askedOf !== bodyHash) {
    setAskedOf(bodyHash);
    if (stage === 'confirm') setStage('idle');
  }
  // The in-flight guard, `busy` and the refusal's message are `useAction`'s (#286), as they are for ClaimRelease beside it.
  const { busy, error, run } = useAction();

  // The note is checked FIRST: the board hands the modal the fresh item once its re-read lands (#367, BoardView's `openItem`), and that item no longer
  // carries the mark — gating on the mark first would drop the note the moment the approval it reports took effect.
  if (note.done) {
    return (
      <p className="item-claim-note" data-testid="plan-approved">
        plan approved
      </p>
    );
  }
  if (!awaitsPlanReview(item)) return null;
  if (item.source === 'files') return <PlanApprovePrompt item={item} />;

  const hold = holdOf(item, plan);

  // The confirm closes at once and the chip comes back disabled while the request is out; a refusal lands back at `idle` with the message under the chip.
  const accept = (): void => {
    setStage('idle');
    if (bodyHash === null) return;
    run(() => approvePlan(item.projectPath, item.id, bodyHash), {
      onSuccess: () => {
        note.finish(bodyHash);
        onApproved?.();
      }
    });
  };

  return (
    <div className="item-facts-claim">
      {stage === 'confirm' ? (
        <Confirm
          label="confirm approve plan"
          testId="plan-approve-confirm"
          acceptLabel="Approve"
          dismissLabel="Keep in review"
          onDismiss={() => setStage('idle')}
          onAccept={accept}
        >
          {`Approve the plan on ${item.id}? The next tick, or Execute here, can then run it.`}
        </Confirm>
      ) : (
        <Chip
          size={28}
          data-testid="plan-approve"
          title="lift the plan-review mark so the plan can be executed"
          disabled={busy || hold !== null}
          aria-describedby={hold === null ? undefined : holdId}
          onClick={() => setStage('confirm')}
        >
          Approve plan
        </Chip>
      )}
      {hold !== null && (
        <p className="item-claim-note" id={holdId} data-testid="plan-approve-hold">
          {hold}
        </p>
      )}
      {error !== null && (
        <span className="run-controls-error" data-testid="plan-approve-error">
          {error}
        </span>
      )}
    </div>
  );
}

/** Why the chip is held, or `null` when the text on screen can be approved. Non-null exactly when `plan.hash` is null: a hash only ever comes with a text. */
function holdOf(item: BacklogItem, plan: Pick<ItemBody, 'body' | 'hash' | 'failed'>): ReactNode {
  if (plan.hash !== null) return null;
  if (plan.failed) return 'The plan’s text could not be read, so there is nothing to approve yet — press Read again.';
  if (plan.body === null) return 'Waiting for the plan’s text — there is nothing to approve yet.';
  return (
    <>
      The server did not say which text this is, so the board cannot approve it. Open the item again to re-read it, or run{' '}
      <code>{`backlog.mjs plan-review '${item.id}' off`}</code> in this project.
    </>
  );
}

/** The files-project shape: the board never writes an item file, so approval is a prompt for a Claude session to carry out. */
function PlanApprovePrompt({ item }: { item: BacklogItem }) {
  const prompt = planApprovePrompt(item);
  const { copied, refused, copy: copyText } = useCopy();
  const copy = (): void => copyText(prompt);
  return (
    <div className="item-facts-claim">
      <p className="item-claim-note">Approve from a Claude session — the board never writes item files.</p>
      <Chip size={28} data-testid="plan-approve-copy" title="copy a prompt that lifts the plan-review mark" onClick={copy}>
        {copied ? 'Copied' : 'Copy prompt'}
      </Chip>
      {refused && (
        <code className="item-plan-prompt" data-testid="plan-approve-prompt">
          {prompt}
        </code>
      )}
    </div>
  );
}
