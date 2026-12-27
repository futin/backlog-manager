import type { MergeMode, QuestionMode } from '../../../shared/types';

/**
 * The words the merge-mode PICKER puts on its three options (design §2.2) where
 * the option is a line of text: the Orchestrate sheet's per-launch control. The
 * Settings cards use the short `MERGE_MODE_TITLES` below instead.
 *
 * Each label names the OUTCOME a successful run ends in, never the flag a
 * caller would type — "why would I pick 'branch'" is a worse question for
 * this control to answer than "why would I pick 'leave branches for me'".
 * A `Record<MergeMode, string>` return type rather than an ordered pair of
 * literals, for the same reason `isMergeMode` is a guard rather than an
 * inline comparison chain (shared/agent.ts): the compiler refuses to build
 * this file the day `MergeMode` gains a third member and nobody has decided
 * what these controls call it. That reasoning came with the constant this
 * function replaces (`MERGE_MODE_LABELS`, formerly in `OrchestrateSheet.tsx`)
 * and survives the move intact — what did not survive was the constant's
 * SHAPE. A module-level record of static strings is evaluated once at import
 * time, so it can never vary with the base a sheet's picker is currently
 * sitting on, and after task-44 made the base run-scoped that is exactly
 * what the `merge` label has to do (bug-36: the picker read "Merge to main"
 * while the note directly beneath it correctly named a feature branch).
 *
 * `base` is `string | null`, and `null` means "no base is knowable at this
 * point" — never "main": a caller that cannot name the destination gets the
 * base branch as a role, not a guess at which branch fills it. Settings was
 * that caller, picking a DEFAULT before any run has a base, until its text
 * began to quote its own cards' titles (`MERGE_MODE_TITLES`, #936).
 *
 * Not to be confused with `mergeModeLabel` (`lib/run-stage.ts`), whose name
 * is one character away: that one is the short BADGE word for a run that has
 * already started and whose mode may have been downgraded ('branch mode',
 * 'branch mode (downgraded)'). This one is the picker's option text, before
 * a run exists. Two near-homonyms in one `lib/` is how the next edit lands
 * in the wrong file, so each says so in its own doc comment.
 */
export function mergeModeOptionLabels(base: string | null): Record<MergeMode, string> {
  return {
    merge: base === null ? 'Merge into the base branch' : `Merge to ${base}`,
    branch: 'Leave branches for me',
    // Like `merge`, named by its destination, and under the same null rule: the PR is opened INTO the base, so a surface that cannot know the base says
    // "the base branch" and never guesses `main`.
    pr: base === null ? 'Open a PR into the base branch' : `Open a PR into ${base}`
  };
}

/**
 * The same three choices as the titles of Runs › Settings' merge cards (DESIGN.md §8.6): short, because each card draws a glyph and a one-line explanation
 * beside its title, and with no base in them, because a default is picked before any run has one. The card row's `ⓘ more` text quotes these, the words on the
 * cards it explains, rather than the sheet's longer labels. A `Record`, for the reason `mergeModeOptionLabels` gives.
 */
export const MERGE_MODE_TITLES: Record<MergeMode, string> = {
  merge: 'Merge into base',
  branch: 'Leave branches',
  pr: 'Open a PR'
};

/**
 * The question-mode picker's words (design §7), for the Orchestrate sheet's per-launch select and Settings' default alike. A `Record`, so a third
 * `QuestionMode` stops this file compiling until somebody has decided what both controls call it.
 *
 * Both labels name what the RUN will do, never the flag a caller would type. `park`'s in particular is written from the person's side — "skip the item for
 * me" — rather than the tool's `--question-mode park`, because the whole decision this control asks for is what should happen to an item nobody is there to
 * answer a question about.
 */
export const QUESTION_MODE_LABELS: Record<QuestionMode, string> = {
  decide: 'Decide and continue',
  park: 'Skip the item for me'
};
