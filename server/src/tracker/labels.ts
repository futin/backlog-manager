import { POINTS, type Points } from '../../../shared/types';

/**
 * The seventeen labels a connected repo must carry (task-45, spec §5.2), and the
 * one home for that list.
 *
 * Four of them ARE the mapping: `section` is read off the one `type:*` label
 * an issue carries (spec §5.3), so an issue in a repo without them is untyped
 * by construction and every item lands in `ideas`. The other five are the
 * fields the file store keeps in frontmatter and a tracker has nowhere else to
 * put — a refactor's `kind:`, the orchestrator's `runner-fix:` marker, and the
 * `in-progress` flag the claim protocol sets (task-46) — plus one the file
 * store has no equivalent of at all: `orchestrator:queued`, which a live
 * tracker run puts on every issue it intends to work and has not yet picked up
 * (task-52, the orchestrator:queued spec §1). It is advisory, a plan and never
 * a claim: nothing that decides who may work an item reads it.
 *
 * A repo bootstrapped when the list was eight long gains the ninth on its next
 * successful sync, because the bootstrap diffs names rather than counting —
 * which is also why the ninth is APPENDED: order is cosmetic to GitHub, but
 * this file's order is what spec §5.2 and its tests read.
 *
 * The tenth, `in-review`, arrived with the execute pr-mode spec (decision 9) and
 * is appended for the same reason. It is the one label here besides `in-progress`
 * that gates DO read: a PR is open for the item, so the dispatch ladders, the
 * orchestrator's queue and execute's refusal all skip it — an open, unclaimed
 * issue would otherwise look ready to every machine while its work waits in review.
 * It stops being READ once the latest closed referencing PR merged into the
 * default branch and none is open (#411): a `Refs #<n>` merge closes nothing and takes no label
 * off, so the mapper derives the lift instead of anything writing it.
 *
 * Created by the POLLER, the first time a repo syncs successfully and any is
 * missing, which is why `connect` needs no server and no network (spec §5.7):
 * the poller is the first thing that holds a token, and a `connect` that
 * created labels would need one too — a second place the credential lives.
 *
 * ## Why this list cannot simply be imported by `connect`
 *
 * `skills/backlog/tools/backlog.mjs` writes issue forms that pre-apply the
 * four `type:*` labels, so the two lists must agree. It cannot import this
 * file: a plugin skill's `tools/` is installed as a standalone copy of what
 * was pushed, with no build step and no path back into `server/`, and
 * CLAUDE.md forbids one skill's tools reaching into another's for the same
 * reason. So the agreement is enforced the other way round, mechanically:
 * `test/tracker/tracker-labels.test.ts` reads the skill's SOURCE and asserts the
 * `type:*` labels its forms apply are exactly the four named here. A test
 * rather than an import, because the boundary is real and a comment asking
 * two files to stay in step is what drifted in the first place.
 */

/** One label, as GitHub's create-label API wants it. Colours are the six-digit
 *  hex GitHub expects with no leading `#`; they are cosmetic, and chosen only
 *  so the four `type:*` labels read as a family in the web UI. */
export interface TrackerLabel {
  name: string;
  color: string;
  description: string;
}

/** The four labels that decide an item's section — one per store section that
 *  an issue can be filed into. `out-of-scope` is deliberately absent: it is a
 *  CLOSED state (`state_reason` other than `completed`), not a type, and the
 *  type label stays on a closed issue so the original type is recoverable. */
export const TYPE_LABELS = ['type:bug', 'type:idea', 'type:task', 'type:refactor'] as const;

/**
 * The one spelling of the queued label's name (task-52). The write route that
 * adds and removes it, the won-claim swap and the Stop sweep all import this
 * rather than repeating the string, so a rename is one edit and a typo is a
 * compile error instead of a label GitHub silently creates on first use.
 */
export const QUEUED_LABEL = 'orchestrator:queued';

/**
 * The one spelling of the in-review label's name (execute pr-mode spec, decision 9),
 * for the same reason `QUEUED_LABEL` has one: the write route and the mapper
 * import it, so a rename is one edit and a typo is a compile error rather than a
 * label GitHub silently creates on first use.
 */
export const IN_REVIEW_LABEL = 'in-review';

/**
 * The one spelling of the plan-review label's name (backlog-tick), for the reason `QUEUED_LABEL` and `IN_REVIEW_LABEL` have one: the mapper, the write route and
 * the tick's own label calls import it, so a rename is one edit and a typo is a compile error rather than a label GitHub silently creates on first use.
 */
export const PLAN_REVIEW_LABEL = 'plan-review';

/** What every points label starts with. Read by nothing outside this file: a label is one of ours only when its WHOLE name is (`pointsOnIssue`). */
const POINTS_PREFIX = 'points:';

/** One spelling of a score's label name, for the write route and the create call. */
export function pointsLabel(points: Points): string {
  return `${POINTS_PREFIX}${points}`;
}

/** The six, ascending — derived from the shared scale, so a value cannot exist without its label. */
export const POINTS_LABELS: readonly string[] = POINTS.map(pointsLabel);

/**
 * The scores an issue's labels carry, ascending AS NUMBERS (as text, 13 sorts before 2). Exact names only: `points:4` is somebody's own label, so it is no
 * score and stays a tag, and no write of ours ever removes it.
 */
export function pointsOnIssue(names: string[]): Points[] {
  return POINTS.filter((p) => names.includes(pointsLabel(p)));
}

/** What each score means when a project has no finished items to compare with. The groom's own table (`skills/backlog-groom/references/points.md`) says the
 *  same; here it is what somebody reads who meets the label on GitHub. */
const POINTS_MEANING: Record<Points, string> = {
  1: 'one obvious edit',
  2: 'one place, known fix, one test',
  3: 'a few files in one area, nothing unknown',
  5: 'several files or two areas, or one real unknown',
  8: 'crosses server, client and skills, or changes a shared contract',
  13: 'too big for one session to do and prove'
};

/** The seventeen, in the order spec §5.2 lists them, then `orchestrator:queued`, `in-review`, `plan-review` and the six points labels appended last, each so a
 *  bootstrapped repo's diff is only what it lacks. */
export const TRACKER_LABELS: readonly TrackerLabel[] = [
  { name: 'type:bug', color: 'd73a4a', description: 'A defect — backlog section: bugs' },
  { name: 'type:idea', color: '0e8a16', description: 'Something new — backlog section: ideas' },
  { name: 'type:task', color: '1d76db', description: 'Planned work — backlog section: tasks' },
  { name: 'type:refactor', color: '5319e7', description: 'An existing thing to improve — backlog section: refactors' },
  { name: 'kind:chore', color: 'c5def5', description: "A refactor's flavour: tidying that carries no tracked risk" },
  { name: 'kind:debt', color: 'fbca04', description: "A refactor's flavour: a deliberate shortcut, now due" },
  { name: 'runner-fix', color: 'b60205', description: 'Executing this repairs machinery the orchestrator run itself depends on' },
  { name: 'in-progress', color: 'ededed', description: 'A session holds this item (set by the claim protocol)' },
  { name: QUEUED_LABEL, color: 'bfdadc', description: "In a live orchestrator run's queue, not yet picked up — a plan, not a claim" },
  { name: IN_REVIEW_LABEL, color: 'fef2c0', description: 'A PR for this item is open — the work lands when it merges' },
  { name: PLAN_REVIEW_LABEL, color: 'f9d0c4', description: 'A plan written unattended — remove this label to approve it for execution' },
  // One colour for the six: they are one scale, and a ramp would read as a warning about the item.
  ...POINTS.map((p) => ({ name: pointsLabel(p), color: 'd4c5f9', description: `Story points ${p}: ${POINTS_MEANING[p]}` }))
];

/**
 * A refactor's two flavours, DERIVED from the list above rather than written
 * out again (task-46) — `['chore', 'debt']`.
 *
 * The write route validates `kind` against this, so "which kinds exist" has one
 * home: the labels a connected repo carries. A hand-written copy in the
 * controller would be the copy that goes stale the day a third flavour is
 * added, and it would let a caller ask for a `kind:` label no repo has — which
 * GitHub creates silently on first use, so the mistake would show up as a
 * mystery grey label rather than as a refusal.
 *
 * The client's own `REFACTOR_KINDS` (`client/src/components/board/ItemCard.tsx`)
 * is a third statement of the same two words and is deliberately left alone:
 * it decides which kinds get a BADGE, over a `kind` string the API passes
 * through verbatim from either source, and coupling a render decision to the
 * tracker's label list would make a files project's badges depend on GitHub.
 */
export const KIND_NAMES: readonly string[] = TRACKER_LABELS.filter((l) => l.name.startsWith('kind:')).map((l) => l.name.slice('kind:'.length));

/** The seventeen names alone — what the bootstrap compares the repo's existing
 *  labels against. Case-insensitive on purpose: GitHub label names are
 *  case-preserving but collide case-insensitively, so a repo that already has
 *  `Type:Bug` has the label, and creating it again is a 422. */
export const TRACKER_LABEL_NAMES: readonly string[] = TRACKER_LABELS.map((l) => l.name);
