import type { PrOutcome } from '../../lib/prs';

/**
 * The one line a finished write leaves under a pull request (.claude/DESIGN.md §8.11, "Row anatomy"; spec `2026-10-29-prs-layouts-design.md`, "Writes and
 * outcomes"). It is its own component because every layout that draws a PR — Cards' row and the List's, both `PrRow` through `PrSubLines` — shows the same line, and a
 * line each of them re-derived would be one more place to forget the `updating` rule.
 *
 * An `updating` outcome ("updating…") is a promise that GitHub is still merging base into head, so it is shown only while the page's mark says it is
 * (`updating`, the mark's presence) and drops out the moment the page drops the mark — a read that judged the update, or the timer's one re-read; every other outcome stays
 * until the next write on that PR leaves, which clears it. The write and its outcome belong to the page (`PullRequestsView`), so the line outlives a row the re-read removed — this
 * component only draws what it is handed. An error keeps the server's own sentence, in the error colour: the board does not paraphrase GitHub's refusal.
 * Nothing is rendered when there is no line, so a quiet row does not carry an empty `role="status"` region.
 */
function hasOutcomeLine(outcome: PrOutcome | undefined, updating: boolean): outcome is PrOutcome {
  return outcome !== undefined && !(outcome.kind === 'updating' && !updating);
}

/** The one place a line's kind becomes its class: an error is red, everything else the quiet ink. */
function outcomeClass(kind: PrOutcome['kind']): string {
  return kind === 'error' ? 'prs-outcome prs-outcome-error' : 'prs-outcome';
}

export function PrOutcomeLine({ outcome, updating }: { outcome: PrOutcome | undefined; updating: boolean }) {
  if (!hasOutcomeLine(outcome, updating)) return null;
  return (
    <p className={outcomeClass(outcome.kind)} data-testid="pr-outcome" role="status">
      {outcome.text}
    </p>
  );
}

/**
 * The same line for an outcome whose PR has left the list: no row is left to draw it under, so the layout draws it on its own — Cards at the foot of the repo's
 * card, the List in its foot. Each layout names the PR its own way (`#12 …` where the card already names the repo, `owner/repo#12 …` where nothing does), so
 * the text arrives composed; the paragraph, its error colour and `role="status"` live here, because Cards' own copy had lost the role and said nothing aloud
 * (#936). `prKey` is the test id's suffix, the key the page holds the outcome under.
 */
export function DepartedOutcomeLine({ prKey, kind, text }: { prKey: string; kind: PrOutcome['kind']; text: string }) {
  return (
    <p className={outcomeClass(kind)} data-testid={`pr-departed-${prKey}`} role="status">
      {text}
    </p>
  );
}
