import { PrOutcomeLine } from './PrOutcomeLine';
import { PrResolveLine } from './PrResolveLine';
import { whyLine, type PrOutcome } from '../../lib/prs';
import type { PrRepoView, PrResolveState, PullRequestRow } from '../../../../shared/types';

/**
 * The sub-line stack under a GitHub › PRs row (.claude/DESIGN.md §8.11, "Actions and their reasons" and "The outcome line"; spec
 * `2026-12-02-prs-track-redesign-design.md` §4.4): the why-line (the repo's and the token's reasons, `whyLine`), then the resolve line (`PrResolveLine`, what
 * the last resolve session did), then — when the caller passes `withOutcome` — the outcome line (`PrOutcomeLine`, a write's answer). One fixed order, in one
 * component, so the two layouts that draw rows cannot stack the three differently; a line with nothing to say renders nothing, so a quiet row has no stack.
 *
 * A fragment, not a box: the caller owns the container (`PrRow`'s `.prs-subs` under the whole row; the Matrix expansion's key strip until Task 10 retires it),
 * because where the stack sits is a layout's call and what it says is not.
 *
 * `omitUpdatingReason` drops `updating…` from the why-line for a layout that prints that word in a cell of its own, so one row does not say it twice.
 */
export function PrSubLines({
  repo,
  pr,
  updating,
  outcome,
  resolveState,
  withOutcome,
  omitUpdatingReason = false
}: {
  repo: PrRepoView;
  pr: PullRequestRow;
  updating: boolean;
  /** This PR's last outcome: `whyLine` reads its kind (an `updating` outcome already says `updating…`), and `withOutcome` draws it. */
  outcome: PrOutcome | undefined;
  resolveState: PrResolveState | undefined;
  /** Draw the outcome line last. Off where a foot elsewhere already draws it (the Matrix expansion's `PrFoot`). */
  withOutcome: boolean;
  omitUpdatingReason?: boolean;
}) {
  const reasons = whyLine(pr, repo, updating, outcome?.kind).filter((reason) => !(omitUpdatingReason && reason === 'updating…'));
  return (
    <>
      {reasons.length > 0 && <p className="prs-why">{reasons.join(' · ')}</p>}
      <PrResolveLine pr={pr} state={resolveState} />
      {withOutcome && <PrOutcomeLine outcome={outcome} updating={updating} />}
    </>
  );
}
