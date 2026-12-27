import { MERGE_MODE_TITLES, mergeModeOptionLabels, QUESTION_MODE_LABELS } from '../../client/src/lib/merge-mode';

/*
 * bug-36. The merge-mode picker's option words, which used to be a module-level
 * constant inside `OrchestrateSheet.tsx` and so could not vary with the base the
 * sheet's picker was sitting on. The whole point of the function these cases
 * cover is that `merge`'s label is a function of the destination, so the cases
 * are mostly "same call, different base" — and the one that matters most is the
 * `null` one, a caller that cannot know a base and must therefore not be told
 * `main`. Settings was that caller; it shows `MERGE_MODE_TITLES` since #936.
 *
 * A file of its own rather than more cases in `test/orchestrator/merge-mode.test.ts`: that
 * suite drives `POST /api/agents/orchestrate` through supertest and shares only
 * the words "merge mode" with this one. Plain jest, no jsdom — the function is
 * pure and renders nothing.
 */
describe('mergeModeOptionLabels', () => {
  it("names main as the destination when main is the base", () => {
    // The commonest run, and the string the sheet showed before this bug was
    // filed — pinned so the fix cannot be read as a regression for the base
    // that was always correct.
    expect(mergeModeOptionLabels('main').merge).toBe('Merge to main');
  });

  it('names whatever branch the base actually is', () => {
    // The case that was impossible to state before: the label is derived, so a
    // base two fields away on the same screen reaches it.
    expect(mergeModeOptionLabels('feature/tracker-backed').merge).toBe('Merge to feature/tracker-backed');
  });

  it('says "the base branch" — never "main" — when no base is knowable', () => {
    // A default picked before any run exists has no base yet. `null` means
    // exactly that, and the wrong answer here is the whole of bug-36: a surface
    // that cannot know the destination must not name one.
    expect(mergeModeOptionLabels(null).merge).toBe('Merge into the base branch');
    expect(mergeModeOptionLabels(null).merge).not.toBe('Merge to main');
  });

  it('names the PR target when there is one, and the base branch as a role when there is none', () => {
    // `pr` is the third option and, like `merge`, a function of the destination: the PR is opened INTO the base. Same null rule as `merge` for the same reason —
    // a caller with no base must not be told `main`.
    expect(mergeModeOptionLabels('main').pr).toBe('Open a PR into main');
    expect(mergeModeOptionLabels('feature/tracker-backed').pr).toBe('Open a PR into feature/tracker-backed');
    expect(mergeModeOptionLabels(null).pr).toBe('Open a PR into the base branch');
  });

  it('leaves the branch-mode label alone for every base', () => {
    // Branch mode's outcome does not mention a destination — it stops before
    // one — so the base must not reach it. Asserted for all three inputs
    // because "I derived one label and accidentally derived both" is the
    // plausible way to get this wrong.
    expect(mergeModeOptionLabels('main').branch).toBe('Leave branches for me');
    expect(mergeModeOptionLabels('feature/tracker-backed').branch).toBe('Leave branches for me');
    expect(mergeModeOptionLabels(null).branch).toBe('Leave branches for me');
  });
});

/** The short card titles and the question-mode words, shared by the sheet's Modes step and Settings since #936; the `ⓘ more` text quotes the same titles. */
describe('MERGE_MODE_TITLES and QUESTION_MODE_LABELS', () => {
  it('title each merge mode with no destination, so a surface with no base can show them', () => {
    expect(MERGE_MODE_TITLES).toEqual({ merge: 'Merge into base', branch: 'Leave branches', pr: 'Open a PR' });
  });

  it('name each question mode', () => {
    expect(Object.values(QUESTION_MODE_LABELS)).toEqual(['Decide and continue', 'Skip the item for me']);
  });
});
