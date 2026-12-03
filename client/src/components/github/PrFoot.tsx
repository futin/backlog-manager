import { PrOutcomeLine, hasOutcomeLine } from './PrOutcomeLine';
import type { PrOutcome } from '../../lib/prs';

/**
 * The foot of a GitHub › PRs row (.claude/DESIGN.md §8.11, "Row anatomy" and "The outcome line"; spec `2026-10-30-prs-page-fixes-design.md`, "One key strip,
 * one foot"): the slot under a pull request where a write's outcome appears, placed directly under the row's text at the row's full width — never inside the
 * keys column.
 *
 * It held the merge Confirm too until the track redesign (spec `2026-12-02-prs-track-redesign-design.md` §4.3): a merge now leaves at once with the method the
 * row's split or menu names, so there is no question left to ask here. The one caller left is the Matrix expansion, whose sub-lines skip the outcome for it;
 * `PrRow` draws its outcome in the sub-line stack (`PrSubLines`) and no foot at all.
 *
 * Renders nothing at all when the outcome line does not draw, so a quiet row carries no empty foot for a layout to space around.
 */
export function PrFoot({
  outcome,
  updating
}: {
  outcome: PrOutcome | undefined;
  /** The page's word that an update-branch of this PR is still landing; an `updating` outcome is drawn only while it holds (`hasOutcomeLine`). */
  updating: boolean;
}) {
  if (!hasOutcomeLine(outcome, updating)) return null;
  return (
    <div className="prs-foot">
      <PrOutcomeLine outcome={outcome} updating={updating} />
    </div>
  );
}
