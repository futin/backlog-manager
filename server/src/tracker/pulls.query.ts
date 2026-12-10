import { parseOriginStamp } from '../../../shared/pr-origin';
import { MERGE_METHODS, type MergeMethod, type PullRequestRow } from '../../../shared/types';
import {
  GithubClient,
  refuseRepo,
  type GithubCombinedStatus,
  type GithubResponse,
  type GithubRunJobs,
  type GithubWorkflowRuns,
  type GraphqlError
} from './github.client';

/**
 * The PRs page's GraphQL (spec 2026-10-29-source-sections-design.md, "PR list freshness"): the list query, the single-PR query, the two auto-merge
 * mutations, and `toRow`, the one mapping from a GraphQL PR node to `PullRequestRow`.
 *
 * GraphQL rather than REST because the list is ONE request per repo — REST needs a request per PR for its mergeable state, its checks and its review, and
 * the review decision is GraphQL-only anyway. The REST writes (merge, update-branch) are not here; they are `GithubClient` methods like every other REST
 * call. Everything in this file goes through `GithubClient.graphql`, so the one-host rule, the rate bookkeeping and "nothing throws" are the client's and
 * hold here without a second copy.
 *
 * `repo` is checked with `isRepo` BEFORE the owner/name split, as the REST writes check theirs: a malformed one answers `status: 0` and makes no request.
 * The split values travel as GraphQL variables, never interpolated into query text.
 *
 * One partial answer is an answer here, and only one: a FORBIDDEN on `statusCheckRollup`. A fine-grained token reads a private repo's PRs in full and is
 * refused that one field, per PR, with the rest of the answer whole — always, because no fine-grained token can be granted `Checks` (GitHub lists the
 * Checks API among those tokens' gaps; 2026-12-04) — so the reads below keep the list, mark each refused PR's checks `unknown` (never `none`: the commit
 * may well have checks) and carry GitHub's sentence as `checksDetail`. The PR cache then reads those rows' checks from Actions and commit statuses
 * (`actionsChecks`, `PullRequestsService.checksFromActions`), and only a token refused those too leaves the sentence for the Access card. Any other error, or that one beside any other, fails the read as before:
 * the tolerance is `checksRefusal`'s, one function, and it is an error's path and type that qualify it, never its sentence.
 */

/** The fields of one PR every query here selects, shared so the list and the single read can never disagree about what a row is. `commits(last: 1)` is
 *  the head commit — the one whose rollup is the PR's checks. `contexts(first: 100)` asks for the checks themselves beside GitHub's per-state tallies,
 *  because the tallies alone are wrong whenever a workflow ran twice on one commit: GitHub's rollup keeps EVERY check run of the commit, so a first run a
 *  `concurrency: cancel-in-progress` group cancelled stays in it beside the rerun that passed, and the rollup reads `FAILURE` with `8` checks where the PR
 *  page shows `4` green ones (audit-manager#92, 2026-12-04). The nodes let `latestChecks` keep only each check's newest run, as GitHub's own PR page does.
 *  It costs nothing in rate: measured 2026-12-04 with `rateLimit(dryRun: true)`, the list query costs 2 points with `first: 0` and with `first: 100` alike.
 *  The tallies stay for the commit with more than 100 checks, or a node this file does not know — there the row says GitHub's own verdict, as it did. */
const PR_FIELDS = `
  number
  title
  url
  isDraft
  headRefName
  headRefOid
  body
  baseRefName
  isCrossRepository
  maintainerCanModify
  createdAt
  updatedAt
  mergeable
  mergeStateStatus
  reviewDecision
  viewerCanUpdateBranch
  author { login }
  autoMergeRequest { mergeMethod enabledAt }
  commits(last: 1) {
    nodes {
      commit {
        statusCheckRollup {
          state
          contexts(first: 100) {
            totalCount
            checkRunCountsByState { state count }
            statusContextCountsByState { state count }
            nodes {
              __typename
              ... on CheckRun { databaseId name status conclusion checkSuite { app { databaseId } workflowRun { workflow { databaseId } } } }
              ... on StatusContext { context state }
            }
          }
        }
      }
    }
  }
`;

/**
 * Open PRs of one repo, newest update first, at most 100 — GitHub's page maximum, and one page on purpose: the page draws what fits and says how many it
 * left out (`totalCount`), rather than paginating a list nobody scrolls. The repo's merge settings ride along (one request, not two), because the page
 * offers only the methods the repo allows and disables auto-merge on a repo that has it off.
 */
export const PR_LIST_QUERY = `query PullRequests($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    squashMergeAllowed
    mergeCommitAllowed
    rebaseMergeAllowed
    autoMergeAllowed
    pullRequests(first: 100, states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      nodes {${PR_FIELDS}}
    }
  }
}`;

/** One PR in ANY state — a write's re-read must see `MERGED` to tell "already merged" from a failure — plus its node `id`, which the auto-merge
 *  mutations take and which never leaves the server. */
export const PR_ONE_QUERY = `query PullRequest($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      state${PR_FIELDS}
    }
  }
}`;

export const ENABLE_AUTO_MERGE = `mutation EnableAutoMerge($id: ID!, $method: PullRequestMergeMethod!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) {
    pullRequest { id }
  }
}`;

export const DISABLE_AUTO_MERGE = `mutation DisableAutoMerge($id: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $id }) {
    pullRequest { id }
  }
}`;

/** A PR node as the queries above select it. Every enum is a plain `string`: GitHub owns those lists, and `toRow` maps what it knows and falls back on
 *  what it does not, rather than a type pretending the list is closed. */
export interface GqlPullRequest {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  headRefName: string;
  headRefOid: string;
  /** Only `toRow` reads it, to parse the origin stamp; it never reaches the row. */
  body: string | null;
  baseRefName: string;
  isCrossRepository: boolean;
  maintainerCanModify: boolean;
  createdAt: string;
  updatedAt: string;
  mergeable: string;
  mergeStateStatus: string;
  reviewDecision: string | null;
  viewerCanUpdateBranch: boolean;
  author: { login: string } | null;
  autoMergeRequest: { mergeMethod: string; enabledAt: string | null } | null;
  commits: { nodes: ({ commit: { statusCheckRollup: GqlRollup | null } } | null)[] } | null;
}

/** One state's tally, as both `…CountsByState` lists answer it. */
interface GqlStateCount {
  state: string;
  count: number;
}

/** One check of the rollup, as `PR_FIELDS` selects it. `databaseId` grows with every run GitHub creates, so the larger of two runs of one check is the newer.
 *  `workflowRun` is `null` for a check run no Actions workflow made (another app's), and `checkSuite` is typed nullable because GraphQL says it is. A
 *  `__typename` this file does not name is a context kind GitHub added later; `latestChecks` gives up on the whole list rather than guess at it. */
export type GqlCheckNode =
  | {
      __typename: 'CheckRun';
      databaseId: number;
      name: string;
      status: string;
      conclusion: string | null;
      checkSuite: { app: { databaseId: number } | null; workflowRun: { workflow: { databaseId: number } } | null } | null;
    }
  | { __typename: 'StatusContext'; context: string; state: string }
  | { __typename: string };

/** The head commit's rollup. `contexts` is optional because a fixture, or a token refused the tallies but not the state, may answer without it — the row
 *  then has no counts and the page says the bare word, as it did before counts existed. `nodes` is optional for the same reason, and without it the row reads
 *  GitHub's own state and tallies. */
export interface GqlRollup {
  state: string;
  contexts?: {
    totalCount: number;
    checkRunCountsByState: GqlStateCount[] | null;
    statusContextCountsByState: GqlStateCount[] | null;
    nodes?: (GqlCheckNode | null)[] | null;
  } | null;
}

interface GqlListData {
  repository: {
    squashMergeAllowed: boolean;
    mergeCommitAllowed: boolean;
    rebaseMergeAllowed: boolean;
    autoMergeAllowed: boolean;
    pullRequests: { totalCount: number; nodes: (GqlPullRequest | null)[] };
  } | null;
}

interface GqlOneData {
  repository: { pullRequest: (GqlPullRequest & { id: string; state: string }) | null } | null;
}

/** One repo's list read, parsed: the rows, how many open PRs the repo has in all (more than `rows.length` means the page was cut at 100), and the repo's
 *  merge settings, which Task 3's cache turns into the offered methods and the auto-merge switch. */
export interface PullList {
  rows: PullRequestRow[];
  totalCount: number;
  squashMergeAllowed: boolean;
  mergeCommitAllowed: boolean;
  rebaseMergeAllowed: boolean;
  autoMergeAllowed: boolean;
  /** GitHub's sentence for the `statusCheckRollup` this token may not read, when the read was answered that way (every such row's `checks` is `unknown`);
   *  `null` when every rollup was delivered. The one partial answer these reads keep — see the file comment. */
  checksDetail: string | null;
}

/** One PR's read, parsed. `id` (the node id) and `state` sit beside the row, not in it, because neither is something the page draws: `id` is the
 *  auto-merge mutation's argument and never leaves the server, and `state` is how a write tells a merged PR from an open one. */
export interface PullOne {
  id: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  row: PullRequestRow;
  /** As `PullList.checksDetail`, for this one PR: GitHub's sentence when its rollup was refused (and `row.checks` is `unknown`), else `null`. */
  checksDetail: string | null;
}

/** `owner/name` → the query's two variables. Only ever called after `refuseRepo` passed it, so the split is of a string `isRepo` already accepted. */
function splitRepo(repo: string): { owner: string; name: string } {
  const [owner, name] = repo.split('/');
  return { owner, name };
}

/** The one field whose refusal these reads survive: the head commit's `statusCheckRollup`. An error path that is about checks ends at it, or — for the
 *  tallies beneath it (`contexts`), which a token could in principle be refused while the state is delivered — passes through it. */
const CHECKS_FIELD = 'statusCheckRollup';

/**
 * GitHub's sentence when `res` is the one partial answer these reads keep, else `null`: the client restated a FORBIDDEN (`status` 403), the repository
 * itself was delivered, and EVERY error is a FORBIDDEN whose path ends at or passes through `statusCheckRollup`. One error of any other kind, or on any
 * other field, fails
 * the read as a whole — a repo the token cannot see arrives as a FORBIDDEN at `['repository']`, and that must stay the 403 it is. The first message is the
 * detail: GitHub repeats one sentence per refused PR.
 */
function checksRefusal(res: GithubResponse<{ repository: unknown }>): string | null {
  const errors = res.errors ?? [];
  if (res.status !== 403 || res.data?.repository == null || errors.length === 0) return null;
  const onChecks = errors.every((e) => e.type === 'FORBIDDEN' && Array.isArray(e.path) && e.path.includes(CHECKS_FIELD));
  return onChecks ? (errors[0]?.message ?? 'checks not readable by this token') : null;
}

/** The list indices the refused paths name — `['repository', 'pullRequests', 'nodes', i, …]`'s fourth step. The nodes are read in GitHub's order, nulls
 *  kept in place, so an index is exactly the PR whose rollup was refused. */
function refusedIndices(errors: GraphqlError[] | undefined): Set<number> {
  const indices = new Set<number>();
  for (const e of errors ?? []) {
    const at = e.path?.[3];
    if (typeof at === 'number') indices.add(at);
  }
  return indices;
}

/** Read one repo's open PRs. Never throws; a malformed repo is `status: 0` with no request made. */
export async function readPullList(client: GithubClient, repo: string, opts: { token: string }): Promise<GithubResponse<PullList>> {
  const bad = refuseRepo<PullList>(repo, client.graphqlRate);
  if (bad !== null) return bad;
  const res = await client.graphql<GqlListData>(PR_LIST_QUERY, splitRepo(repo), opts);
  // Refused checks are the one error this read keeps (file comment): the answer is whole but for those fields, so it is read as the success it nearly is.
  const checksDetail = checksRefusal(res);
  if (checksDetail === null && (res.error !== null || res.status !== 200)) return { ...res, data: null };
  const r = res.data?.repository ?? null;
  // GitHub answers a repo it cannot see with a NOT_FOUND error (already a 404 above); a 200 with no repository is the same fact said less precisely.
  if (r === null) return { ...res, status: 404, data: null, error: `repository ${repo} not found` };
  const refused = checksDetail === null ? new Set<number>() : refusedIndices(res.errors);
  return {
    ...res,
    status: 200,
    error: null,
    data: {
      // Indexed before the null filter: the refused paths count GitHub's nodes, nulls included.
      rows: r.pullRequests.nodes.flatMap((n, i) => (n === null ? [] : [toRow(n, refused.has(i))])),
      totalCount: r.pullRequests.totalCount,
      squashMergeAllowed: r.squashMergeAllowed,
      mergeCommitAllowed: r.mergeCommitAllowed,
      rebaseMergeAllowed: r.rebaseMergeAllowed,
      autoMergeAllowed: r.autoMergeAllowed,
      checksDetail
    }
  };
}

/** Read one PR in any state. Never throws; a malformed repo or a non-positive number is `status: 0` with no request made. */
export async function readPull(client: GithubClient, repo: string, number: number, opts: { token: string }): Promise<GithubResponse<PullOne>> {
  const bad = refuseRepo<PullOne>(repo, client.graphqlRate);
  if (bad !== null) return bad;
  // The same refusal shape as a bad repo — a value, no request — with its own sentence.
  if (!Number.isInteger(number) || number < 1) {
    return { status: 0, data: null, etag: null, next: null, retryAfter: null, secondary: false, error: `not a pull request number: ${number}`, rate: client.graphqlRate };
  }
  const res = await client.graphql<GqlOneData>(PR_ONE_QUERY, { ...splitRepo(repo), number }, opts);
  // The same one tolerated error as the list's; here every refused path is this PR's.
  const checksDetail = checksRefusal(res);
  if (checksDetail === null && (res.error !== null || res.status !== 200)) return { ...res, data: null };
  const pr = res.data?.repository?.pullRequest ?? null;
  if (pr === null) return { ...res, status: 404, data: null, error: `pull request ${repo}#${number} not found` };
  const state = pr.state === 'MERGED' || pr.state === 'CLOSED' ? pr.state : 'OPEN';
  return { ...res, status: 200, error: null, data: { id: pr.id, state, row: toRow(pr, checksDetail !== null), checksDetail } };
}

/** Arm (`enable`) or disarm auto-merge on the PR whose node id `readPull` returned. `method` is required to arm and ignored to disarm. GitHub's refusal —
 *  auto-merge off on the repo, a PR already clean to merge — comes back as a 200 with `error` set, which the caller shows verbatim. */
export async function setAutoMerge(
  client: GithubClient,
  id: string,
  change: { enable: true; method: MergeMethod } | { enable: false },
  opts: { token: string }
): Promise<GithubResponse<unknown>> {
  return change.enable
    ? client.graphql<unknown>(ENABLE_AUTO_MERGE, { id, method: change.method.toUpperCase() }, opts)
    : client.graphql<unknown>(DISABLE_AUTO_MERGE, { id }, opts);
}

const MERGEABLE: Record<string, PullRequestRow['mergeable']> = { MERGEABLE: 'mergeable', CONFLICTING: 'conflicting', UNKNOWN: 'unknown' };
const REVIEW: Record<string, NonNullable<PullRequestRow['review']>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes-requested',
  REVIEW_REQUIRED: 'review-required'
};
/** `StatusState`: `ERROR` is a check that could not run, which blocks a merge exactly as a failure does; `EXPECTED` is a required check that has not
 *  reported yet, which is waiting, not failed. */
const CHECKS: Record<string, PullRequestRow['checks']> = {
  SUCCESS: 'success',
  FAILURE: 'failure',
  ERROR: 'failure',
  PENDING: 'pending',
  EXPECTED: 'pending'
};

/** `CheckRunState` values that count as failing: what GitHub's own rollup reads as a failure — a conclusion that blocks the merge. */
const RUN_FAILING = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'CANCELLED']);
/** `CheckRunState` values that count as running: not concluded yet, whether started or still waiting for a runner or an approval. */
const RUN_RUNNING = new Set(['IN_PROGRESS', 'PENDING', 'QUEUED', 'WAITING', 'REQUESTED']);
/** `StatusState` values, read as `CHECKS` above reads the rollup: `ERROR` fails, `EXPECTED` (a required context not reported yet) waits. */
const STATUS_FAILING = new Set(['FAILURE', 'ERROR']);
const STATUS_RUNNING = new Set(['PENDING', 'EXPECTED']);

/**
 * The rollup's tallies → `PullRequestRow.checkCounts`, or `null` when GitHub sent none. A sum over GitHub's own per-state counts, check runs and status
 * contexts alike, and nothing else: every state the sets above do not name (success, neutral, skipped, stale, a state added later) is neither failing nor
 * running, so it counts towards `total` only — `7 passing` reads `total`, never a third tally that a new state could fall outside of.
 */
function checkCounts(rollup: GqlRollup): PullRequestRow['checkCounts'] {
  const c = rollup.contexts;
  if (c == null) return null;
  const tally = (list: GqlStateCount[] | null, states: Set<string>) => (list ?? []).reduce((n, s) => n + (states.has(s.state) ? s.count : 0), 0);
  return {
    total: c.totalCount,
    failing: tally(c.checkRunCountsByState, RUN_FAILING) + tally(c.statusContextCountsByState, STATUS_FAILING),
    running: tally(c.checkRunCountsByState, RUN_RUNNING) + tally(c.statusContextCountsByState, STATUS_RUNNING)
  };
}

const isCheckRun = (n: GqlCheckNode): n is Extract<GqlCheckNode, { __typename: 'CheckRun' }> => n.__typename === 'CheckRun';
const isStatus = (n: GqlCheckNode): n is Extract<GqlCheckNode, { __typename: 'StatusContext' }> => n.__typename === 'StatusContext';

/**
 * The rollup's checks with every superseded run dropped → counts in `checkCounts`' shape, or `null` to fall back on GitHub's tallies. A check is one
 * (app, workflow, name): two workflows may each have a job called `test`, and those are two checks, while a rerun of one workflow — a new check suite on the
 * same commit — is the same check again, and only its largest `databaseId` counts. A check run reads running on any `RUN_RUNNING` status (its conclusion is
 * not in yet) and failing on a `RUN_FAILING` conclusion; a status context reads by its state, as the tallies do — GitHub already keeps one per context.
 *
 * `null` whenever the list cannot be the whole truth: no nodes, fewer nodes than `totalCount` (more than one page of checks), a null node, a node kind this
 * file does not know, or `refused` — a FORBIDDEN beneath the rollup (`checksRefusal` tolerates one) can blank `workflowRun` alone, which would merge two
 * workflows' same-named jobs into one check. Falling back is the old behaviour, never a worse one.
 */
function latestChecks(rollup: GqlRollup, refused: boolean): NonNullable<PullRequestRow['checkCounts']> | null {
  const c = rollup.contexts;
  const nodes = c?.nodes;
  if (refused || c == null || nodes == null || nodes.length !== c.totalCount) return null;
  const newest = new Map<string, Extract<GqlCheckNode, { __typename: 'CheckRun' }>>();
  const statuses: string[] = [];
  for (const n of nodes) {
    if (n === null) return null;
    if (isStatus(n)) statuses.push(n.state);
    else if (isCheckRun(n)) {
      const key = JSON.stringify([n.checkSuite?.app?.databaseId ?? null, n.checkSuite?.workflowRun?.workflow.databaseId ?? null, n.name]);
      const seen = newest.get(key);
      if (seen === undefined || n.databaseId > seen.databaseId) newest.set(key, n);
    } else return null;
  }
  const runs = [...newest.values()];
  const runRunning = runs.filter((r) => RUN_RUNNING.has(r.status)).length;
  const runFailing = runs.filter((r) => !RUN_RUNNING.has(r.status) && r.conclusion !== null && RUN_FAILING.has(r.conclusion)).length;
  return {
    total: runs.length + statuses.length,
    failing: runFailing + statuses.filter((s) => STATUS_FAILING.has(s)).length,
    running: runRunning + statuses.filter((s) => STATUS_RUNNING.has(s)).length
  };
}

/**
 * A row's checks from the REST reads a token refused `statusCheckRollup` can still make (`GithubClient.workflowRuns`, `runJobs`, `commitStatus`) → the
 * `checks` word and the counts, in `latestChecks`' terms, or `null` when they cannot be the whole truth: a page short of its `total_count` (runs, any run's
 * jobs, or statuses), a run whose jobs were not read, or nothing at all on the commit — another app's check runs are invisible to these reads, so an
 * empty answer says nothing, and the row stays `unknown` rather than `none`.
 *
 * A check is a job of the NEWEST run of each (workflow, event): a rerun is a new run of the same workflow, superseding the old one exactly as
 * `latestChecks` drops a superseded check suite, while the same workflow fired by `push` and by `pull_request` is two suites GitHub's rollup counts apart.
 * A run with no jobs yet (still queued) counts as one check of its own. REST spells states in lower case; they are read through the same sets as GraphQL's
 * upper-case ones, and a status context through `STATUS_FAILING`/`STATUS_RUNNING`. The word is `latestState`'s rule minus GitHub's own state, which this
 * path never has: failing if any check is, else pending if any is running, else success.
 */
export function actionsChecks(
  runs: GithubWorkflowRuns,
  jobs: ReadonlyMap<number, GithubRunJobs>,
  status: GithubCombinedStatus
): Pick<PullRequestRow, 'checks' | 'checkCounts'> | null {
  if (runs.workflow_runs.length < runs.total_count || status.statuses.length < status.total_count) return null;
  const counted: { running: boolean; failing: boolean }[] = [];
  for (const run of newestRuns(runs)) {
    const list = jobs.get(run.id);
    if (list === undefined || list.jobs.length < list.total_count) return null;
    const checks = list.jobs.length > 0 ? list.jobs : [run];
    for (const c of checks) {
      const running = RUN_RUNNING.has((c.status ?? '').toUpperCase());
      counted.push({ running, failing: !running && c.conclusion !== null && RUN_FAILING.has(c.conclusion.toUpperCase()) });
    }
  }
  for (const s of status.statuses) {
    const state = s.state.toUpperCase();
    counted.push({ running: STATUS_RUNNING.has(state), failing: STATUS_FAILING.has(state) });
  }
  if (counted.length === 0) return null;
  const checkCounts = { total: counted.length, failing: counted.filter((c) => c.failing).length, running: counted.filter((c) => c.running).length };
  return { checks: checkCounts.failing > 0 ? 'failure' : checkCounts.running > 0 ? 'pending' : 'success', checkCounts };
}

/** The newest run of each (workflow, event) — the runs whose jobs `actionsChecks` counts, and so the ones whose jobs the caller must read. Run ids grow
 *  with every run GitHub creates, so the larger id of two is the newer run. */
export function newestRuns(runs: GithubWorkflowRuns): GithubWorkflowRuns['workflow_runs'] {
  const newest = new Map<string, GithubWorkflowRuns['workflow_runs'][number]>();
  for (const run of runs.workflow_runs) {
    const key = JSON.stringify([run.workflow_id, run.event]);
    const seen = newest.get(key);
    if (seen === undefined || run.id > seen.id) newest.set(key, run);
  }
  return [...newest.values()];
}

/**
 * The `checks` word from the newest runs: failing if any is, else running if any is — else GitHub's own `pending` stands, because a required check that has
 * not reported yet is in no list and only the rollup's state knows it is owed — else `success`. Only ever called with `latestChecks`' answer, so a failure
 * GitHub's rollup read off a superseded run is the one verdict this can turn round.
 */
function latestState(counts: NonNullable<PullRequestRow['checkCounts']>, githubState: string): PullRequestRow['checks'] {
  if (counts.failing > 0) return 'failure';
  if (counts.running > 0) return 'pending';
  return (CHECKS[githubState] ?? 'pending') === 'pending' ? 'pending' : 'success';
}

/**
 * A GraphQL PR node → the row the page draws. Each field is one of GitHub's, renamed or narrowed — nothing combines two, so a row can always be read back
 * against GitHub's own view of the PR. An enum value this file does not know falls back to the reading that claims least: `unknown` mergeability, no review
 * decision, checks `pending` (present but not known to pass), and an armed auto-merge whose method is unrecognised reads as `merge`.
 *
 * `checksRefused` is the reader's knowledge, not the node's: a refused `statusCheckRollup` arrives as the same `null` a commit without checks has, and
 * only the error path beside the answer tells them apart. With it the row reads `unknown` — the commit may well have checks this token cannot see — and
 * never `none`, which the page would draw as "nothing to wait for". Passed explicitly by both reads; never `.map(toRow)`, whose index would land here.
 */
export function toRow(node: GqlPullRequest, checksRefused = false): PullRequestRow {
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
  // The newest run of each check when the whole list arrived, else `null` and GitHub's own state and tallies (`latestChecks`).
  const latest = rollup === null ? null : latestChecks(rollup, checksRefused);
  const auto = node.autoMergeRequest;
  const method = auto === null ? null : (MERGE_METHODS.find((m) => m === auto.mergeMethod.toLowerCase()) ?? 'merge');
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    author: node.author?.login ?? null,
    draft: node.isDraft,
    head: node.headRefName,
    headSha: node.headRefOid,
    base: node.baseRefName,
    crossRepository: node.isCrossRepository,
    maintainerCanModify: node.maintainerCanModify,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    mergeable: MERGEABLE[node.mergeable] ?? 'unknown',
    mergeState: node.mergeStateStatus.toLowerCase(),
    review: node.reviewDecision === null ? null : (REVIEW[node.reviewDecision] ?? null),
    checks: rollup === null ? (checksRefused ? 'unknown' : 'none') : latest !== null ? latestState(latest, rollup.state) : (CHECKS[rollup.state] ?? 'pending'),
    checkCounts: rollup === null ? null : (latest ?? checkCounts(rollup)),
    autoMerge: auto === null || method === null ? null : { method, enabledAt: auto.enabledAt ?? '' },
    // GitHub's own answer (verified against the public schema, 2026-10-29): false when the head is already up to date OR this token cannot update it.
    canUpdateBranch: node.viewerCanUpdateBranch,
    // The body is dropped here on purpose: it can be long and is not the page's to draw, so only the parsed stamp travels.
    origin: parseOriginStamp(node.body)
  };
}
