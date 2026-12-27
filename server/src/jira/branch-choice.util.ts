import { branchCarriesKey, branchNameProblem, worktreePathFor } from '../../../shared/jira-branch';
import type { JiraAction, JiraBranchChoice, JiraDispatchRequest, JiraRepoRefs, JiraWorkspace, Unchecked } from '../../../shared/types';

// The type lives in shared/types.ts since the client's sheet builds one too; re-exported so the server's own imports stay as they were.
export type { JiraBranchChoice };

/**
 * branch-choice.util.ts — the branch choice `GET /api/jira/prompt` and `POST /api/agents/dispatch-jira` both take (Jira repo/branch, spec §5.3): what is
 * asked, validated once for both routes, and what the server re-checks against the repo's refs before the prompt is composed.
 *
 * Two halves, kept apart because they fail differently. `parseBranchChoice` is SHAPE — it reads no file and no repo, so it runs before the configured check
 * and its refusals are 400s, wrong whatever the environment. `resolveWorkspace` is STATE — it compares the choice with the refs one git read just produced, and
 * its refusals are 409s: the request was well formed and the repository disagrees (the sheet's own list can be minutes old, and `jira.mjs worktree` re-checks
 * the same two rules on the host, because the server cannot always read the repo).
 */

/**
 * The six flat fields as a route hands them over. `unknown` throughout: the query gives strings (and an array for a repeated parameter), the body gives
 * whatever JSON held, and a field of the wrong type is a refusal here, not a cast at the call site. `null` counts as absent, so a client that serialises its
 * unused fields as `null` is not refused for them. The names are picked from the dispatch body's own type (#935): an all-optional type spelled here takes any
 * body that shares one field with it, so a field renamed there would still compile and read as absent — a launch without the merge request it asked for.
 */
export type JiraBranchChoiceRaw = Unchecked<Pick<JiraDispatchRequest, 'mode' | 'branch' | 'base' | 'openMr' | 'review' | 'target'>>;

export type JiraBranchChoiceParse = { ok: true; value: JiraBranchChoice } | { ok: false; error: string };

const absent = (value: unknown): boolean => value === undefined || value === null;

/**
 * One name field's shape: a string that passes Table A, else the sentence `<field> <problem>`. A present value that is not a string is `<field> is required`
 * — nothing was supplied that could be a name — while an empty string is Table A's own `is empty`.
 */
function nameProblem(field: string, value: unknown, notAString: string): string | null {
  if (typeof value !== 'string') return notAString;
  const problem = branchNameProblem(value);
  return problem === null ? null : `${field} ${problem}`;
}

/** Ruling R2's one sentence, for every way a `reply` request is wider than the mention modal sends it — the dispatch's fields and the preview's alike. */
export const REPLY_SHAPE_ERROR = 'a reply takes mode none, no assign, no transition and no edited prompt';

/**
 * The branch-choice half of ruling R2: a `reply` is mode `none` with no branch, base or target, and `openMr`/`review` absent or off (`false`, or `'false'` on
 * the query — the same spellings `parseBranchChoice` reads as off). A reply session drafts words and changes nothing, so a worktree would be one it must not
 * use, and a preview that printed a workspace block would show a prompt no dispatch spawns. Checked BEFORE `parseBranchChoice` by both routes, so a reply
 * that names a branch is refused in R2's words rather than in whichever branch rule the wider shape happens to trip first. The dispatch adds the half the
 * preview has no field for (assign, transition, edited prompt, surface).
 */
export function replyChoiceIsNarrow(raw: JiraBranchChoiceRaw): boolean {
  const off = (value: unknown): boolean => absent(value) || value === false || value === 'false';
  return raw.mode === 'none' && absent(raw.branch) && absent(raw.base) && absent(raw.target) && off(raw.openMr) && off(raw.review);
}

/**
 * `raw` validated for `key` and `action`, the refusals in the order the spec lists them and the first hit winning — so a request wrong in two ways always
 * says the same sentence. `execute` is the one action that needs a branch: `none` is the "work in the mapped checkout" mode, and an execute with no worktree
 * would commit on whatever the checkout holds. `openMr` rides the query as `'true'`/`'false'` and the body as a boolean; absent is `false`, and so is `review`, which
 * is checked right after it and before `target`.
 *
 * `target` is the branch a Continue branch's work lands in — the MR's target when `openMr` is on, the base the review diffs against when `review` is on, both
 * when both are (#567). One fact, not two: the branch a change will merge into is the base it should be reviewed against, which is why `executeText` reads
 * `ws.target ?? ws.base` for the review. It is Continue's alone because a New branch already names that base as `base`; and it needs one of the two switches,
 * since with both off nothing in the prompt reads it.
 */
export function parseBranchChoice(raw: JiraBranchChoiceRaw, key: string, action: JiraAction): JiraBranchChoiceParse {
  const fail = (error: string): JiraBranchChoiceParse => ({ ok: false, error });
  const mode = raw.mode;
  if (mode !== 'new' && mode !== 'continue' && mode !== 'none') return fail('mode must be new, continue or none');
  if (action === 'execute' && mode === 'none') return fail('execute needs a branch (mode new or continue)');
  if (mode === 'none' && !absent(raw.branch)) return fail('branch is not for mode none');

  let branch = '';
  if (mode !== 'none') {
    const problem = nameProblem('branch', raw.branch, 'branch is required');
    if (problem !== null) return fail(problem);
    branch = raw.branch as string;
  }

  let base = '';
  if (mode === 'new') {
    const problem = nameProblem('base', raw.base, 'base is required for a new branch');
    if (problem !== null) return fail(problem);
    base = raw.base as string;
  } else if (!absent(raw.base)) {
    return fail('base is only for a new branch');
  }

  if (mode === 'new' && !branchCarriesKey(branch, key)) return fail(`branch must carry ${key}`);

  let openMr = false;
  if (!absent(raw.openMr)) {
    if (raw.openMr === true || raw.openMr === 'true') openMr = true;
    else if (raw.openMr !== false && raw.openMr !== 'false') return fail('openMr must be true or false');
  }
  if (openMr && (action !== 'execute' || mode === 'none')) return fail('openMr is only for execute with a branch');

  let review = false;
  if (!absent(raw.review)) {
    if (raw.review === true || raw.review === 'true') review = true;
    else if (raw.review !== false && raw.review !== 'false') return fail('review must be true or false');
  }
  if (review && (action !== 'execute' || mode === 'none')) return fail('review is only for execute with a branch');

  let target: string | null = null;
  if (!absent(raw.target)) {
    if (!((openMr || review) && mode === 'continue')) return fail('target is only for continue with openMr or review');
    const problem = nameProblem('target', raw.target, 'target is required');
    if (problem !== null) return fail(problem);
    target = raw.target as string;
  }

  if (mode === 'none') return { ok: true, value: { mode } };
  if (mode === 'new') return { ok: true, value: { mode, branch, base, openMr, review } };
  return { ok: true, value: { mode, branch, openMr, review, target } };
}

export type JiraWorkspaceResolution = { ok: true; workspace: JiraWorkspace | null } | { ok: false; status: 409; error: string };

/**
 * The workspace `choice` names in `repo`, or the 409 the repository's refs make of it (spec §5.3). The two refusals need refs the server could READ: with
 * `available: false` there is nothing to compare against, so none is made and the tool's own re-check on the host is the guard — and the expected worktree is
 * then the conventional path.
 *
 * A branch another worktree already holds is NOT a refusal: the session enters that tree, so the expected path is the one the refs found — any tree but the
 * mapped repo's own, which `continue` has already ruled out by name (`mainBranch`) and which the path compare guards a second time. The conventional path is
 * for a branch no tree holds. `key` is the ticket's, kept in the signature so a refusal can name it later without every caller changing; nothing reads it
 * today.
 */
export function resolveWorkspace(choice: JiraBranchChoice, _key: string, repo: string, refs: JiraRepoRefs): JiraWorkspaceResolution {
  if (choice.mode === 'none') return { ok: true, workspace: null };
  const { branch } = choice;
  if (refs.available) {
    if (choice.mode === 'new' && refs.branches.some((b) => b.name === branch)) {
      return { ok: false, status: 409, error: `${branch} exists — switch to Continue` };
    }
    if (choice.mode === 'continue' && refs.mainBranch === branch) {
      return { ok: false, status: 409, error: `${branch} is checked out in the mapped checkout ${repo}` };
    }
  }
  const held = refs.available ? (refs.branches.find((b) => b.name === branch)?.worktree ?? null) : null;
  const worktree = held !== null && held !== repo ? held : worktreePathFor(repo, branch);
  if (choice.mode === 'new') return { ok: true, workspace: { mode: 'new', branch, base: choice.base, worktree, openMr: choice.openMr, review: choice.review, target: null } };
  return { ok: true, workspace: { mode: 'continue', branch, base: null, worktree, openMr: choice.openMr, review: choice.review, target: choice.target } };
}
