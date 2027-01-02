import type { Settings } from './settings';
import { doubtfulWrite, errorOf, postJson, sendGet, sendJson } from './http';
import { jiraActionParam } from '../../../shared/types';
import type {
  ReviewHalf,
  JiraAction,
  JiraBoard,
  JiraBoardWrite,
  JiraBuiltinModelsRequest,
  JiraJqlCheckResult,
  JiraReposWrite,
  JiraSkillOrderWrite,
  JiraSkillWrite,
  JiraBoardIssuesPayload,
  JiraBoardStatusesPayload,
  JiraBranchChoice,
  JiraDispatchRequest,
  JiraDispatchResult,
  JiraIdRequest,
  JiraIssue,
  JiraIssueAssignRequest,
  JiraIssueDetail,
  JiraIssueStatus,
  JiraIssueTransitionRequest,
  JiraParentRef,
  JiraProjectRef,
  JiraRepoDefaultsWrite,
  JiraRepoDefaultsWriteResult,
  JiraRepoRefs,
  ReviewSkillMr,
  JiraOpenDesktopRequest,
  JiraSessionRequest,
  JiraSessionsPayload,
  JiraStatusPayload,
  JiraIssueTransitions,
  JiraMentionReplyRequest,
  JiraMentionsDismissRequest,
  JiraMentionsKeyRequest,
  JiraMentionsPayload,
  JiraPostedComment,
  JiraThreadPayload,
  JiraWorktreesPayload,
  Unchecked
} from '../../../shared/types';
import { defaultModeFor } from './jira-actions';
import { JIRA_NO_ANSWER } from './jira-config';
import {
  failureOfMentions,
  isJiraThreadPayload,
  isRecord,
  mentionsWriteFailure,
  readJiraMentions,
  type JiraMentionsFailure
} from './jira-mentions';

/**
 * jira-api.ts — every HTTP call the Jira surfaces make, and the shape guards their answers are read through. The ONE `lib/jira*.ts` module
 * that calls `sendGet` or `sendJson`; every other one is pure, so a derivation can be tested without a network and a call site can never hide in one.
 *
 * Split out of `lib/jira.ts` (#696), whose file header holds the rules every `lib/jira*.ts` module keeps — above all, nothing reads a clock of
 * its own: `now` is a required parameter wherever an age is printed.
 */

/**
 * The shape guard `useJira` reads `GET /api/jira` through (`isTrackersPayload`'s role and reason). It checks what a render MAPS or READS without a
 * null-safe expression — the three collections and `armed`, the field phase 2 added (it proves a phase-2 server, so `home` is read null-safely after
 * it), and the two phase 5 added: `skills` (Settings' Dispatch row maps it) and `live` (`runChipState` indexes it) —
 * because a body missing one throws a `TypeError` inside a render, and React unmounts the page when it does. A wrong-shaped ROW degrades to a
 * row that says less instead.
 *
 * Since Jira mentions it checks the `mentions` summary too, field by field: the pill popover's Mentions row prints `count` and `detail` as React children
 * (an object there throws), and `useJira`'s `nextDelay` and the row parse `polledAt` and `retryAt`. `null` (unconfigured, or the check not armed) passes, and
 * so does an ABSENT slice — a status body from before mentions, which every reader treats as `null` — but a present one of the wrong shape refuses the
 * answer.
 */
export function isJiraStatusPayload(value: unknown): value is JiraStatusPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const isRecord = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
  return (
    typeof p.configured === 'boolean' &&
    typeof p.armed === 'boolean' &&
    Array.isArray(p.boards) &&
    Array.isArray(p.projects) &&
    Array.isArray(p.skills) &&
    isRecord(p.repos) &&
    isRecord(p.live) &&
    isRecord(p.calls) &&
    (p.mentions === undefined || p.mentions === null || isMentionsSummary(p.mentions))
  );
}

/** The status payload's `mentions` slice, every field a reader prints or parses (see `isJiraStatusPayload`). */
function isMentionsSummary(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const m = v as Record<string, unknown>;
  const stringOrNull = (x: unknown): boolean => x === null || typeof x === 'string';
  return (
    stringOrNull(m.polledAt) &&
    (m.count === null || typeof m.count === 'number') &&
    stringOrNull(m.detail) &&
    stringOrNull(m.retryAt) &&
    typeof m.truncated === 'boolean'
  );
}

/**
 * The one reader of `GET /api/jira/boards/:id/issues`, for the Board page's poll (`useJiraBoard`) and the edit sheet's roots (`JiraBoardSheet`). A body with no
 * `issues` array is no answer at all, `null`, and each caller keeps its own meaning for that. A bad ROW is filtered rather than refusing the payload, because one
 * bad row must not blank a board: `key` and `summary` are the two fields both readers use without a null-safe expression. `polledAt` reads `null` unless it is a
 * string, the same "not swept yet" the server sends before the first sweep lands.
 */
export function parseJiraBoardIssues(value: unknown): JiraBoardIssuesPayload | null {
  if (typeof value !== 'object' || value === null) return null;
  const { issues, polledAt } = value as Unchecked<JiraBoardIssuesPayload>;
  if (!Array.isArray(issues)) return null;
  const isRow = (row: unknown): row is JiraIssue => {
    if (typeof row !== 'object' || row === null) return false;
    const { key, summary } = row as Unchecked<JiraIssue>;
    return typeof key === 'string' && typeof summary === 'string';
  };
  // A parent sent before the server carried a type and status (a stale poll, an older server) reads as `null` for each, never `undefined`.
  const object = (v: unknown): v is object => typeof v === 'object' && v !== null;
  const rows = issues.filter(isRow).map((row) => {
    if (!object(row.parent)) return row;
    const { type, status } = row.parent as Unchecked<JiraParentRef>;
    const parent: JiraParentRef = {
      ...row.parent,
      type: object(type) ? (type as JiraParentRef['type']) : null,
      status: object(status) ? (status as JiraParentRef['status']) : null
    };
    return { ...row, parent };
  });
  return { issues: rows, polledAt: typeof polledAt === 'string' ? polledAt : null };
}

// ── The wire (Jira phase 5 — the launch sheet and the modal read one issue the same way) ────────────────────────────────────────────────────────────

/** What the reads below that word their own failures take from a `Response`: its status, and its parsed body or `null` when it is not JSON. */
type Answer = { ok: boolean; status: number; body: unknown };

const answerOf = async (res: Response): Promise<Answer> => ({ ok: res.ok, status: res.status, body: await res.json().catch(() => null) });

/**
 * The sentence a failed read or write carries: the server's `{ error }` when it sent one, else the HTTP status, else whatever the network said. The
 * reading itself is `errorOf` (lib/http.ts), the board's one reader of a refusal's sentence; a body that is not JSON reads as `null` and so falls to the status.
 */
export async function failureOf(res: Response): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  return errorOf(body, `HTTP ${res.status}`);
}

/**
 * The shape guard the detail is read through (`isJiraStatusPayload`'s role and reason): every field of the detail a render reads. One it dereferences
 * (`transitions.length`, `labels.map`, `assignee === null` and then `.name`) would throw when absent, and React would unmount the whole page under the modal or
 * sheet; one it only compares with `null` would draw an empty cell as if Jira had said so. Either way the body is a failed read. `mapJiraIssue` always sends
 * every field, so no real answer is refused. A field added to the detail is added here, or named in `test/jira/jira-lib.test.ts`'s table with the reason no
 * render needs it — `id`, `subtasks` and `session` today (#885).
 */
export function isIssueDetail(value: unknown): value is JiraIssueDetail {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;
  const text = (v: unknown): boolean => typeof v === 'string';
  const present = (v: unknown): boolean => typeof v === 'object' && v !== null;
  return (
    [d.key, d.url, d.summary, d.created, d.updated, d.description].every(text) &&
    [d.priority, d.reporter, d.sprint, d.resolved].every((v) => v === null || text(v)) &&
    [d.project, d.type, d.status].every(present) &&
    [d.assignee, d.parent].every((v) => v === null || present(v)) &&
    [d.labels, d.children, d.transitions, d.boards].every(Array.isArray)
  );
}

/**
 * `GET /api/jira/issue/:key`, fresh. Resolves to the detail, and rejects with `failureOf`'s sentence — or `malformed response` for a 200 whose body is not an
 * issue — so the modal and the launch sheet, which both read the same endpoint for the same transitions, word every failure identically.
 */
export async function fetchJiraDetail(key: string, signal?: AbortSignal): Promise<JiraIssueDetail> {
  return sendGet(
    `/api/jira/issue/${encodeURIComponent(key)}`,
    async (res) => {
      if (!res.ok) throw new Error(await failureOf(res));
      // A body that does not parse (a proxy's HTML page answering 200) reads as `null` and so falls to the guard's sentence, never the parser's own (#587).
      const body: unknown = await res.json().catch(() => null);
      if (!isIssueDetail(body)) throw new Error('malformed response');
      return body;
    },
    signal
  );
}

/**
 * `GET /api/jira/issue/:key/transitions`, fresh — the board's drag reads it on every lift: the issue's current status and the transitions it offers, one
 * Jira call where `fetchJiraDetail` costs three. Rejects with `failureOf`'s sentence, or `malformed response` for a 200 whose body lacks a status name or a
 * transitions array — the two fields `transitionZones` reads.
 */
export async function fetchJiraTransitions(key: string, signal?: AbortSignal): Promise<JiraIssueTransitions> {
  return sendGet(
    `/api/jira/issue/${encodeURIComponent(key)}/transitions`,
    async (res) => {
      if (!res.ok) throw new Error(await failureOf(res));
      const body: unknown = await res.json().catch(() => null);
      if (!isIssueTransitions(body)) throw new Error('malformed response');
      return body;
    },
    signal
  );
}

function isIssueTransitions(value: unknown): value is JiraIssueTransitions {
  if (typeof value !== 'object' || value === null) return false;
  const d = value as Record<string, unknown>;
  const status = d.status as Record<string, unknown> | null | undefined;
  return typeof status === 'object' && status !== null && typeof status.name === 'string' && Array.isArray(d.transitions);
}

/** Each issue-write route's path under `/api/jira/issue/`, mapped to the body that route reads (#778) — so a misspelled field is a compile error at the caller. */
export interface JiraIssueWriteBodies {
  assign: JiraIssueAssignRequest;
  transition: JiraIssueTransitionRequest;
}

/**
 * POSTs one issue write and resolves when it LANDED: a non-OK answer rejects with `failureOf`'s sentence, a dropped request with the network's own error.
 * The 200's body is not read — `reread: false` is the SERVER's re-read failing after the write stood, and must not turn a landed write into an error.
 * Lifted from the ticket body when the board's drag became its second caller. The body is typed by `path` through `JiraIssueWriteBodies`, the shared request
 * types the controller reads too, so `transitionID` or a transition id on an assign fails typecheck instead of reaching the route's 400.
 */
export async function postJiraWrite<P extends keyof JiraIssueWriteBodies>(path: P, body: JiraIssueWriteBodies[P]): Promise<void> {
  return sendJson(`/api/jira/issue/${path}`, body, async (res) => {
    if (!res.ok) throw new Error(await failureOf(res));
  });
}

/**
 * `GET /api/jira/prompt` — exactly what Copy prompt copies and Start sends, as text. `text/plain` on success, so this reads `.text()`, never `.json()`;
 * a refusal is the usual `{ error }` and rejects with its sentence (`unknown skill s_…`, `prompt too long`, `<branch> exists — switch to Continue`). The query
 * is built by `URLSearchParams`, so the repository's slashes and a skill's colon are escaped exactly once, here.
 *
 * `branch` is the sheet's choice and `mode` always rides (the route 400s without it). The other four go out only with the modes they belong to — `base` with
 * `new`, `target` with `continue` and only when set (the MR's target and the review's base), `openMr` and `review` only when true — because the server
 * refuses a field that does not belong (`base is only for a new branch`) rather than ignoring it, so a client that sent every field blank would be refused
 * for the ones it did not mean.
 */
export async function fetchJiraPrompt(
  key: string,
  action: JiraAction,
  repo: string,
  branch: JiraBranchChoice,
  review?: { half: ReviewHalf; mr: { project: string; iid: number } } | { skillMr: ReviewSkillMr },
  signal?: AbortSignal
): Promise<string> {
  const query = new URLSearchParams({ key, action: jiraActionParam(action), repo, mode: branch.mode });
  // A review names its MR and half on the query (CodeRabbit spec §5.4, §6): the preview only shapes them, the dispatch route is what resolves the MR.
  if (review !== undefined && 'skillMr' in review) {
    // A review SKILL carries the MR's five values and no half (spec §5): the server composes `{mr.*}` from them and re-checks them against its cache.
    query.set('mrProject', review.skillMr.project);
    query.set('mrIid', String(review.skillMr.iid));
    query.set('mrUrl', review.skillMr.url);
    query.set('mrSource', review.skillMr.source);
    query.set('mrTarget', review.skillMr.target);
  } else if (review !== undefined) {
    query.set('mrProject', review.mr.project);
    query.set('mrIid', String(review.mr.iid));
    query.set('half', review.half);
  }
  if (branch.mode !== 'none') {
    query.set('branch', branch.branch);
    if (branch.mode === 'new') query.set('base', branch.base);
    if (branch.openMr) query.set('openMr', 'true');
    if (branch.review) query.set('review', 'true');
    if (branch.mode === 'continue' && branch.target !== null) query.set('target', branch.target);
  }
  return sendGet(
    `/api/jira/prompt?${query.toString()}`,
    async (res) => {
      if (!res.ok) throw new Error(await failureOf(res));
      return res.text();
    },
    signal
  );
}

/**
 * `GET /api/jira/refs` — one mapped repo's branches for the launch sheet's picker. `key` marks the ticket's own branches and is left off the query when `null`
 * (the route treats an EMPTY `key` as invalid, so absent and empty are not interchangeable). An unreadable repo is a 200 with `available: false`, not a
 * rejection; this rejects only on a refusal (`<repo> is not mapped`) or a body that is not refs — `available` without the field it promises included (#1025),
 * because `branches` is mapped over during render.
 */
export async function fetchJiraRefs(repo: string, key: string | null, signal?: AbortSignal): Promise<JiraRepoRefs> {
  const query = new URLSearchParams({ repo });
  if (key !== null) query.set('key', key);
  return sendGet(
    `/api/jira/refs?${query.toString()}`,
    async (res) => {
      if (!res.ok) throw new Error(await failureOf(res));
      const body = (await res.json().catch(() => null)) as Unchecked<{ repo: string; available: boolean; branches: unknown[]; reason: string }> | null;
      if (typeof body !== 'object' || body === null || typeof body.repo !== 'string') throw new Error('malformed response');
      const whole = body.available === true ? Array.isArray(body.branches) : body.available === false && typeof body.reason === 'string';
      if (!whole) throw new Error('malformed response');
      return body as unknown as JiraRepoRefs;
    },
    signal
  );
}

/**
 * `GET /api/jira/statuses?board=<id>` — the board's workflow statuses for the Status filter. Rejects with the server's sentence, or `malformed response`
 * without a `statuses` array; an entry that is not a `{ name, category }` is dropped rather than failing the read, since the chips are only a convenience.
 */
export async function fetchJiraBoardStatuses(board: string, signal?: AbortSignal): Promise<JiraIssueStatus[]> {
  return sendGet(
    `/api/jira/statuses?board=${encodeURIComponent(board)}`,
    async (res) => {
      if (!res.ok) throw new Error(await failureOf(res));
      const body = (await res.json().catch(() => null)) as Unchecked<JiraBoardStatusesPayload> | null;
      if (typeof body !== 'object' || body === null || !Array.isArray(body.statuses)) throw new Error('malformed response');
      return body.statuses.filter(
        (st): st is JiraIssueStatus =>
          typeof st === 'object' && st !== null && typeof st.name === 'string' && st.name !== '' && ['new', 'indeterminate', 'done'].includes(st.category)
      );
    },
    signal
  );
}

/** `GET /api/jira/worktrees` — every working tree of every mapped repo. Rejects with the server's sentence, or `malformed response` without both lists. */
export async function fetchJiraWorktrees(signal?: AbortSignal): Promise<JiraWorktreesPayload> {
  return sendGet(
    '/api/jira/worktrees',
    async (res) => {
      if (!res.ok) throw new Error(await failureOf(res));
      const body = (await res.json().catch(() => null)) as Partial<JiraWorktreesPayload> | null;
      if (typeof body !== 'object' || body === null || !Array.isArray(body.worktrees) || !Array.isArray(body.unavailable)) throw new Error('malformed response');
      return body as JiraWorktreesPayload;
    },
    signal
  );
}

/**
 * `GET /api/jira/projects` — the Jira projects Setup's `Jira project` pickers offer. Rejects with the sentence the page shows under the empty picker: the
 * server's own `{ error }` when it sent one, else the HTTP status; `malformed response` when the body is not a list at all. A row without a string `key`
 * and `name` is dropped rather than failing the read — `parseJiraBoardIssues`'s rule for a list a person picks from, where one bad row must not blank the
 * picker.
 */
export async function fetchJiraProjects(signal?: AbortSignal): Promise<JiraProjectRef[]> {
  let answer: Answer;
  try {
    answer = await sendGet('/api/jira/projects', answerOf, signal);
  } catch {
    throw new Error('the project list could not be read — the server did not answer');
  }
  const { ok, status, body } = answer;
  if (!ok) throw new Error(errorOf(body, `the project list could not be read (HTTP ${status})`));
  if (!Array.isArray(body)) throw new Error('the project list could not be read — malformed response');
  return body.filter((r): r is JiraProjectRef => r !== null && typeof r === 'object' && typeof r.key === 'string' && typeof r.name === 'string');
}

/**
 * `POST /api/jira/repo-defaults`. BOTH keys always go out, `null` for unset: the server treats the body as a full replace of the path's entry, so leaving a key
 * off would not mean "keep it" — and a client that sent only the one it edited would have no way to say the other was already empty. Resolves to the entry as
 * stored (the path normalised); rejects with the server's sentence.
 */
export async function saveRepoDefaults(
  path: string,
  base: string | null,
  namePattern: string | null
): Promise<JiraRepoDefaultsWriteResult> {
  return sendJson('/api/jira/repo-defaults', { path, base, namePattern } satisfies JiraRepoDefaultsWrite, async (res) => {
    if (!res.ok) throw new Error(await failureOf(res));
    return (await res.json()) as JiraRepoDefaultsWriteResult;
  });
}

/**
 * A refusal from an agents route: the server's sentence as `message`, plus the `half` its 409 named when a review's dispatch finds a session live on the MR's
 * branch (`'trigger'` — the half the sheet should now offer). The sheet reads the field, never the sentence, to switch (spec §5, "409 switch"); every other
 * refusal leaves `half` undefined.
 */
export class AgentsRefusal extends Error {
  constructor(
    message: string,
    readonly half?: ReviewHalf
  ) {
    super(message);
    this.name = 'AgentsRefusal';
  }
}

/** POSTs `body` as JSON to an agents route and resolves to its parsed 200; a refusal rejects with the server's sentence (`failureOf`) as an `AgentsRefusal`. */
async function postAgents<T>(path: string, body: unknown): Promise<T> {
  return sendJson(path, body, async (res) => {
    if (!res.ok) {
      const refusal: unknown = await res.json().catch(() => null);
      const half = typeof refusal === 'object' && refusal !== null && (refusal as { half?: unknown }).half === 'trigger' ? 'trigger' : undefined;
      throw new AgentsRefusal(errorOf(refusal, `HTTP ${res.status}`), half);
    }
    return (await res.json()) as T;
  });
}

/** `POST /api/agents/dispatch-jira` — the launch sheet's Start. Rejects with the server's sentence (a 409 for a key that already has a live session, say). */
export function dispatchJira(req: JiraDispatchRequest): Promise<JiraDispatchResult> {
  return postAgents<JiraDispatchResult>('/api/agents/dispatch-jira', req);
}

/**
 * `POST /api/agents/jira-stop` — Stop one named session: a ticket can hold several live ones, so the body names which. Resolves when the dashboard accepted it;
 * rejects with the server's sentence (a 409 for a session id that is not live on the key, say).
 */
export async function stopJira(key: string, sessionId: string): Promise<void> {
  await postAgents<{ ok: true }>('/api/agents/jira-stop', { key, sessionId } satisfies JiraSessionRequest);
}

/**
 * `GET /api/jira/sessions` — every link, live and ended. `open` adds `?open=1`, which is the Jira section saying a page is on screen (what quickens the
 * server's reconciler); the rail badge's own read leaves it off. Rejects with `failureOf`'s sentence, `malformed response` for a body without `links`, or
 * the abort's reason when `signal` aborts (the poller's deadline, #758).
 */
export async function fetchJiraSessions(open: boolean, signal?: AbortSignal): Promise<JiraSessionsPayload> {
  const url = open ? '/api/jira/sessions?open=1' : '/api/jira/sessions';
  return sendGet(
    url,
    async (res) => {
      if (!res.ok) throw new Error(await failureOf(res));
      const body: unknown = await res.json().catch(() => null);
      if (typeof body !== 'object' || body === null || !Array.isArray((body as { links?: unknown }).links)) throw new Error('malformed response');
      return body as JiraSessionsPayload;
    },
    signal
  );
}

/** `POST /api/agents/jira-unlink` — drop one `branch` link (C9). A `run` link is refused with a 409 and the server's sentence. */
export async function unlinkJira(key: string, sessionId: string): Promise<void> {
  await postAgents<{ ok: true }>('/api/agents/jira-unlink', { key, sessionId } satisfies JiraSessionRequest);
}

/** `POST /api/agents/jira-open-desktop` — the dashboard's own hand-over to the Desktop app, guarded there (C2). Rejects with the server's sentence. */
export async function openDesktopJira(sessionId: string): Promise<void> {
  await postAgents<{ ok: true }>('/api/agents/jira-open-desktop', { sessionId } satisfies JiraOpenDesktopRequest);
}

/**
 * The launch a mention's `Draft a reply` makes, with no sheet (plan ruling R3): the launch sheet's defaults for model, effort and permission, remote control
 * on, and no `surface` (a dashboard launch). `mode`, `assign` and `transitionId` are sent EXPLICITLY, as `'none'`, `false` and `null`: the server refuses a
 * `reply` body that omits them or carries anything else (ruling R2), so a read-only drafting session can never get a worktree, an assign, a transition or an
 * edited prompt — which could carry thread text — from this call.
 */
export function dispatchReply(
  key: string,
  repo: string,
  settings: Pick<Settings, 'dispatchDefaultModel' | 'dispatchDefaultEffort' | 'jiraDefaultPermission'>
): Promise<JiraDispatchResult> {
  const { dispatchDefaultModel: model, dispatchDefaultEffort: effort } = settings;
  return dispatchJira({
    key,
    repo,
    action: 'reply',
    assign: false,
    transitionId: null,
    mode: 'none',
    ...(model === '' ? {} : { model }),
    ...(effort === '' ? {} : { effort }),
    permissionMode: defaultModeFor('reply', settings.jiraDefaultPermission),
    remoteControl: true
  });
}

// ── Mentions (moved here from `jira-mentions.ts`, #696, so this stays the one module that calls the network) ─────────────────────────────────────────────────

/** `GET /api/jira/mentions`. Rejects with a `JiraMentionsFailure` — or, when `signal` aborts (the caller's deadline, #758), with the abort's reason. */
export async function fetchJiraMentions(signal?: AbortSignal): Promise<JiraMentionsPayload> {
  return sendGet(
    '/api/jira/mentions',
    async (res) => {
      if (!res.ok) throw failureOfMentions(res.status, await res.json().catch(() => null), `Jira answered ${res.status}`);
      const payload = readJiraMentions(await res.json().catch(() => null));
      if (payload === null) throw { message: 'malformed /api/jira/mentions response', retryAt: null, status: 0 } satisfies JiraMentionsFailure;
      return payload;
    },
    signal
  );
}

/**
 * Each mentions write route's path under `/api/jira/mentions/`, mapped to the body that route reads (#778) — the shared request types the controller reads
 * through `Unchecked<>`, so a misspelled field is a compile error at the caller. `sweep` takes no fields; `reply` is `postJiraReply`'s, which answers more.
 */
export interface JiraMentionsWriteBodies {
  sweep: Record<string, never>;
  dismiss: JiraMentionsDismissRequest;
  restore: JiraMentionsKeyRequest;
  'draft/discard': JiraMentionsKeyRequest;
}

/** What a failed mentions write says when its body carries no sentence: a 4xx changed nothing and is named by its status, a 5xx may have saved (#1141). */
const wordlessWrite = (status: number): string => (status >= 500 ? doubtfulWrite(status) : `Jira answered ${status}`);

/** A write to one of the mentions routes; resolves the new payload, rejects with what `mentionsWriteFailure` reads. */
export async function postJiraMentions<P extends keyof JiraMentionsWriteBodies>(path: P, body: JiraMentionsWriteBodies[P]): Promise<JiraMentionsPayload> {
  const res = await postJson(`/api/jira/mentions/${path}`, body);
  if (!res.ok) throw failureOfMentions(res.status, res.body, wordlessWrite(res.status));
  const payload = readJiraMentions(res.body);
  if (payload === null) throw { message: 'malformed response', retryAt: null, status: 0 } satisfies JiraMentionsFailure;
  return payload;
}

/**
 * `POST /api/jira/mentions/reply` — the one route that writes a Jira comment. Resolves the new payload and the posted comment; rejects with a
 * `JiraMentionsFailure` whose message is the server's sentence (`text too long`, a 409, or the 503 rate-limit sentence with its `retryAt`).
 */
export async function postJiraReply(
  key: string,
  text: string
): Promise<{ payload: JiraMentionsPayload; posted: JiraPostedComment }> {
  const res = await postJson('/api/jira/mentions/reply', { key, text } satisfies JiraMentionReplyRequest);
  if (!res.ok) throw failureOfMentions(res.status, res.body, wordlessWrite(res.status));
  const body = res.body;
  const posted = isRecord(body) && isRecord(body.posted) ? body.posted : null;
  const payload = readJiraMentions(body);
  if (payload === null || posted === null || typeof posted.id !== 'string' || typeof posted.url !== 'string') {
    throw { message: 'malformed response', retryAt: null, status: 0 } satisfies JiraMentionsFailure;
  }
  return { payload, posted: { id: posted.id, url: posted.url } };
}

/**
 * `POST /api/jira/mentions/sweep` for a caller that has no `useJiraMentions` — the Jira pill's popover. That hook arms its own GET poller and the chip is
 * mounted app-wide, so the chip posts the press itself and re-reads the shell's status for the row's age. Never rejects: a refusal (409 `Jira is not being
 * polled`, 429 with the wait's end, no answer) resolves as the `JiraMentionsFailure` the row words. No answer is `JIRA_NO_ANSWER`, not the "may or may not be
 * saved" of the other writes: a sweep saves nothing of the person's.
 */
export async function sweepJiraMentions(): Promise<{ ok: true } | { ok: false; failure: JiraMentionsFailure }> {
  try {
    await postJiraMentions('sweep', {});
    return { ok: true };
  } catch (e) {
    return { ok: false, failure: mentionsWriteFailure(e, JIRA_NO_ANSWER).failure };
  }
}

/**
 * `GET /api/jira/issue/:key/thread`, read fresh each time the modal lands on a ticket (spec: "the thread is the point and it must be current"). Rejects with
 * an `Error` whose message is the server's own `{ error }` sentence — `SUP-208 is not readable` for a ticket Jira will not show this token — which the modal
 * prints as it stands, so the reader learns why and not just that it failed.
 */
export async function fetchJiraThread(key: string, signal?: AbortSignal): Promise<JiraThreadPayload> {
  return sendGet(
    `/api/jira/issue/${encodeURIComponent(key)}/thread`,
    async (res) => {
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) throw new Error(errorOf(body, `HTTP ${res.status}`));
      if (!isJiraThreadPayload(body)) throw new Error('malformed response');
      return body;
    },
    signal
  );
}

// ── Setup's writes and the board sheet's reads (#822 — every Jira call a component made by hand now comes through here) ───────────────────────────────

/**
 * A row a person can pick from a Jira answer: a string `key` and a string `summary`, the two fields `JiraBoardSheet`'s search list renders as React children
 * without a null-safe expression. A `null` or an object without them is dropped rather than rendered — one bad row must not throw inside the list's render.
 */
export function isJiraIssue(value: unknown): value is JiraIssue {
  if (typeof value !== 'object' || value === null) return false;
  const { key, summary } = value as Unchecked<JiraIssue>;
  return typeof key === 'string' && typeof summary === 'string';
}

/** A stored board as `POST /api/jira/boards` answers it: the fields the sheet's caller reads to close and select it, each of its own type. */
export function isJiraBoard(value: unknown): value is JiraBoard {
  if (typeof value !== 'object' || value === null) return false;
  const { id, name, roots, queries, interval } = value as Unchecked<JiraBoard>;
  return typeof id === 'string' && typeof name === 'string' && Array.isArray(roots) && Array.isArray(queries) && typeof interval === 'string';
}

/**
 * `GET /api/jira/boards/:id/issues` for one board, through `parseJiraBoardIssues`. `null` for a refusal or a body that is no list at all — the edit sheet's
 * roots read their bare keys then, as before the answer landed; a dropped request rejects with the network's error, which that caller swallows the same way.
 */
export async function fetchJiraBoardIssuesFor(boardId: string, signal?: AbortSignal): Promise<JiraBoardIssuesPayload | null> {
  return sendGet(
    `/api/jira/boards/${encodeURIComponent(boardId)}/issues`,
    async (res) => {
      if (!res.ok) return null;
      return parseJiraBoardIssues(await res.json().catch(() => null));
    },
    signal
  );
}

/**
 * `GET /api/jira/search?q=` — the board sheet's roots search. A refusal resolves `{ ok: false, error }` with the server's sentence (the caller closes its list
 * then); an answer resolves the rows that pass `isJiraIssue`, `[]` for a body that is not a list. A dropped request rejects with the sentence the sheet shows.
 */
export async function searchJira(term: string, signal?: AbortSignal): Promise<{ ok: true; issues: JiraIssue[] } | { ok: false; error: string }> {
  let answer: Answer;
  try {
    answer = await sendGet(`/api/jira/search?q=${encodeURIComponent(term)}`, answerOf, signal);
  } catch {
    throw new Error('the search failed — the server did not answer');
  }
  const { ok, status, body } = answer;
  if (!ok) return { ok: false, error: errorOf(body, `the search failed (HTTP ${status})`) };
  return { ok: true, issues: Array.isArray(body) ? body.filter(isJiraIssue) : [] };
}

/**
 * `GET /api/jira/jql/check?jql=` — one query row's check line. Never rejects: a count is `ok`, Jira's own refusal of the JQL is `bad` with Jira's message, and
 * anything else — the server's refusal, a malformed answer, a dropped request — is `bad` with the sentence the row shows.
 */
export async function checkJql(jql: string, signal?: AbortSignal): Promise<{ kind: 'ok'; count: number } | { kind: 'bad'; message: string }> {
  let answer: Answer;
  try {
    answer = await sendGet(`/api/jira/jql/check?jql=${encodeURIComponent(jql)}`, answerOf, signal);
  } catch {
    return { kind: 'bad', message: 'the check failed — the server did not answer' };
  }
  const { ok, status, body } = answer;
  const b = (typeof body === 'object' && body !== null ? body : {}) as Unchecked<JiraJqlCheckResult>;
  if (ok && b.ok === true && typeof b.count === 'number') return { kind: 'ok', count: b.count };
  if (ok && b.ok === false && typeof b.message === 'string') return { kind: 'bad', message: b.message };
  return { kind: 'bad', message: errorOf(body, `the check failed (HTTP ${status})`) };
}

/**
 * One Setup write: POST `body` to `url`, resolve the parsed answer when it landed, reject with `<fallback> (HTTP n)` or the server's own sentence on a
 * refusal and `<fallback> — the server did not answer` when the request never landed. Each caller's `fallback` is the sentence its card printed by hand.
 */
async function postSetupWrite(url: string, body: unknown, fallback: string): Promise<unknown> {
  let answer: Awaited<ReturnType<typeof postJson>>;
  try {
    answer = await postJson(url, body);
  } catch {
    throw new Error(`${fallback} — the server did not answer`);
  }
  if (!answer.ok) throw new Error(errorOf(answer.body, `${fallback} (HTTP ${answer.status})`));
  return answer.body;
}

/** `POST /api/jira/boards` — create (`id: null`) or update a board. Resolves the stored board; an answer that is not one rejects, so the caller never selects it. */
export async function saveJiraBoard(write: JiraBoardWrite): Promise<JiraBoard> {
  const stored = await postSetupWrite('/api/jira/boards', write, 'the board was not saved');
  if (!isJiraBoard(stored)) throw new Error('the board was not saved — malformed response');
  return stored;
}

/** `POST /api/jira/boards/delete`. */
export async function deleteJiraBoard(id: string): Promise<void> {
  await postSetupWrite('/api/jira/boards/delete', { id } satisfies JiraIdRequest, 'the board was not deleted');
}

/** `POST /api/jira/repos` — one project's WHOLE new list of paths (spec §5). */
export async function saveJiraRepos(write: JiraReposWrite): Promise<void> {
  await postSetupWrite('/api/jira/repos', write, 'the repositories were not saved');
}

/** The Skills card's four write routes under `/api/jira/`, each mapped to the body it reads, so a misspelled field is a compile error at the card (`JiraIssueWriteBodies`' shape). */
export interface JiraSkillsWriteBodies {
  skills: JiraSkillWrite;
  'skills/delete': JiraIdRequest;
  'skills/order': JiraSkillOrderWrite;
  'builtin-models': JiraBuiltinModelsRequest;
}

/** One Skills card write; `fallback` is the card's sentence for that write (`the skill was not saved`, …). */
export async function postJiraSkillsWrite<P extends keyof JiraSkillsWriteBodies>(path: P, body: JiraSkillsWriteBodies[P], fallback: string): Promise<void> {
  await postSetupWrite(`/api/jira/${path}`, body, fallback);
}
