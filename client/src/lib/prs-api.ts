import { errorOf, postJson, sendGet, sendJson } from './http';
import type {
  AgentDispatchResult,
  PrAutoMergeRequest,
  PrMergeRequest,
  PrRefreshRequest,
  PrResolvePayload,
  PrResolveRequest,
  PrUpdateBranchRequest,
  PrWriteOutcome,
  PrWriteResult,
  PullRequestsPayload
} from '../../../shared/types';

/**
 * The GitHub › PRs page's four calls (`.claude/DESIGN.md` §8.11), one fetch helper each and nothing else: no state, no polling (`hooks/usePullRequests.ts`
 * owns when a read happens). Every failure is an `Error` whose message is the server's own `{ error }` sentence VERBATIM (`errorOf`), falling back to the
 * status only when the body carries none — the server already says "this PR was merged by someone else" or "sync is off for futin/x — …" in words a person
 * can act on, and a client that paraphrased them would be a second place deciding what a refusal means.
 *
 * `GET /api/prs` reads the server's on-demand cache, which is why a token-less or sync-off answer is a 200 payload and not an error: only a registry the
 * server cannot read (503) or a network failure lands here.
 */

async function readError(res: Response, fallback: string): Promise<Error> {
  const body: unknown = await res.json().catch(() => null);
  return new Error(errorOf(body, fallback));
}

function isPayload(data: unknown): data is PullRequestsPayload {
  return (
    typeof data === 'object' && data !== null && typeof (data as { token?: unknown }).token === 'boolean' && Array.isArray((data as { repos?: unknown }).repos)
  );
}

/**
 * Fills the fields added since the route shipped where an older API leaves them out — a client rebuilt against a stack that is not yet, or the reverse
 * mid-`docker:sync` (#1043; `withOlderApiDefaults` in `hooks/useGitlab.ts` is the same for GitLab). The page reads each one without asking whether it came:
 * `checkCounts` and `checksDetail` are tested `!== null` and then dereferenced, `createdAt` sorts every row, and `access` decides whether a repo is drawn at
 * all. `null` is what a current API sends for "no tallies", "nothing refused" and "no session stamp", so every reader already draws it; an unknown creation
 * time is the update time, the only date the row has; and a repo without `access` failed exactly when it says why in `detail`.
 */
function withOlderApiDefaults(data: PullRequestsPayload): PullRequestsPayload {
  const repos = data.repos.map((repo) => ({
    ...repo,
    access: repo.access ?? (repo.detail == null ? 'ok' : 'error'),
    checksDetail: repo.checksDetail ?? null,
    prs: repo.prs.map((pr) => ({ ...pr, checkCounts: pr.checkCounts ?? null, origin: pr.origin ?? null, createdAt: pr.createdAt ?? pr.updatedAt }))
  }));
  return { ...data, repos };
}

/** `GET /api/prs`. Rejects with the abort's reason when `signal` aborts (the poller's deadline, #758). */
export async function fetchPullRequests(signal?: AbortSignal): Promise<PullRequestsPayload> {
  return sendGet(
    '/api/prs',
    async (res) => {
      if (!res.ok) throw await readError(res, `could not read pull requests (${res.status})`);
      const data: unknown = await res.json().catch(() => null);
      if (!isPayload(data)) throw new Error('unexpected /api/prs response');
      return withOlderApiDefaults(data);
    },
    signal
  );
}

/**
 * `POST /api/prs/refresh` (spec §4.7): the forcing read. `repo` named forces that one repo, omitted forces every repo; the answer is the same payload
 * `GET /api/prs` returns, so the caller stores it exactly as a poll's. An unknown repo is a 404 whose sentence rides in the `Error`, as every refusal here.
 * It rides the PR poll's own flight, so it takes that flight's `signal` beside `sendJson`'s write deadline: the poll's 60 s are the shorter and end it first.
 */
export async function refreshPullRequests(repo?: string, signal?: AbortSignal): Promise<PullRequestsPayload> {
  return sendJson(
    '/api/prs/refresh',
    repo === undefined ? {} : ({ repo } satisfies PrRefreshRequest),
    async (res) => {
      if (!res.ok) throw await readError(res, `could not refresh pull requests (${res.status})`);
      const data: unknown = await res.json().catch(() => null);
      if (!isPayload(data)) throw new Error('unexpected /api/prs/refresh response');
      return withOlderApiDefaults(data);
    },
    signal
  );
}

/** Every outcome the server answers. A `Record` over the union, so a new outcome in `shared/types.ts` fails the typecheck here until it is listed. */
const OUTCOMES: Record<PrWriteOutcome, true> = {
  merged: true,
  'already-merged': true,
  'auto-merge-enabled': true,
  'auto-merge-disabled': true,
  noop: true,
  'update-requested': true
};

/** A write's success body, checked as far as the page reads it: `outcome` is one it has a word for. A proxy's HTML page on a 200, or any body that is not
 *  ours, would otherwise reach `outcomeLine` as a garbage outcome and draw an empty line where a refusal belongs. */
function isWriteResult(body: unknown): body is PrWriteResult {
  if (typeof body !== 'object' || body === null) return false;
  const outcome = (body as { outcome?: unknown }).outcome;
  return typeof outcome === 'string' && Object.prototype.hasOwnProperty.call(OUTCOMES, outcome);
}

async function write(path: string, request: PrMergeRequest | PrAutoMergeRequest | PrUpdateBranchRequest, verb: string): Promise<PrWriteResult> {
  const res = await postJson(path, request);
  if (!res.ok || !isWriteResult(res.body)) throw new Error(errorOf(res.body, `${verb} failed (${res.status})`));
  return res.body;
}

export const mergePr = (body: PrMergeRequest): Promise<PrWriteResult> => write('/api/prs/merge', body, 'merge');
export const setAutoMerge = (body: PrAutoMergeRequest): Promise<PrWriteResult> => write('/api/prs/auto-merge', body, 'auto-merge');
export const updateBranch = (body: PrUpdateBranchRequest): Promise<PrWriteResult> => write('/api/prs/update-branch', body, 'update branch');

/**
 * The resolve states beside `GET /api/prs`: every PR with a live session or an outcome file. Always a 200 from the server (memory plus a file scan), so a failure
 * here is the network or a proxy page, and the caller keeps its last answer. Rejects with the abort's reason when `signal` aborts (the poller's
 * deadline, #758).
 */
export async function fetchPrResolves(signal?: AbortSignal): Promise<PrResolvePayload> {
  return sendGet(
    '/api/agents/pr-resolve',
    async (res) => {
      if (!res.ok) throw await readError(res, `could not read resolves (${res.status})`);
      const data: unknown = await res.json().catch(() => null);
      if (typeof data !== 'object' || data === null || !Array.isArray((data as { resolves?: unknown }).resolves))
        throw new Error('unexpected /api/agents/pr-resolve response');
      return data as PrResolvePayload;
    },
    signal
  );
}

/** Starts a headless resolve of one PR. A refusal (sync off, fork, already running, …) rejects with the server's own `error` sentence, like the PR writes. */
export async function dispatchPrResolve(req: PrResolveRequest): Promise<AgentDispatchResult> {
  const res = await postJson('/api/agents/dispatch-pr-resolve', req);
  const sessionId = (res.body as { sessionId?: unknown } | null)?.sessionId;
  if (!res.ok || typeof sessionId !== 'string') throw new Error(errorOf(res.body, `resolve failed (${res.status})`));
  return { sessionId };
}
