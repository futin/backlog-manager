import { homedir } from 'os';
import { Controller, Get, HttpException, Param, Query, Res } from '@nestjs/common';
import type { Response } from 'express';

import { sessionState } from '../../../shared/jira-sessions';
import { isJiraKey, parseJiraActionParam } from '../../../shared/types';
import type {
  JiraBoardIssuesPayload,
  JiraBoardStatusesPayload,
  JiraIssue,
  JiraIssueDetail,
  JiraIssueTransitions,
  JiraJqlCheckResult,
  JiraProjectRef,
  JiraRepoRefs,
  JiraSessionsPayload,
  JiraStatusPayload,
  JiraWorkspace,
  JiraWorktreesPayload,
  ReviewHalf,
  ReviewSkillMr
} from '../../../shared/types';
import { renderTicketBlock } from './block';
import { REPLY_SHAPE_ERROR, parseBranchChoice, replyChoiceIsNarrow, resolveWorkspace } from './branch-choice.util';
import { JIRA_JQL_MAX_CHARS, isJiraId, normaliseRepoPath } from './config.util';
import { JiraConfigRepository } from './jira-config.repository';
import { jiraEnv, repoRoots } from './env.util';
import { JiraLiveService } from './live.service';
import { JIRA_SEARCH_MAX_CHARS, JiraPollerService } from './poller.service';
import { anyProjectRepoOrThrow, composeJiraPrompt, parseReviewHalf, parseReviewMr, parseReviewSkillMr, resolveJiraActionOrThrow } from './prompt.util';
import type { JiraComposeAction } from './prompt.util';
import { readRepoRefs, readWorktrees } from './refs.util';
import { unwrapJira } from './unwrap.util';
import { sessionFolders } from './worktree-main.util';

/**
 * The ten read routes under `/api/jira` (Jira phase 1, phase 5's `/prompt`, the repo/branch work's `/refs` and `/worktrees`, and the sessions page's `/sessions`; spec §5, errors per §8).
 * Every one answers from the poller's cache or status, or from ONE fresh read the poller performs for it (`/prompt` and `/statuses` may reuse the last one) —
 * never from a call this file makes, so the 429 window, the boot's missing `cloudId` and the 401 bookkeeping have one home (`JiraPollerService.gate` /
 * `routeFailed`) and a route cannot forget them. There is no POST here: the board and repository writes live in `jira-write.controller.ts` (phase 2), and the
 * dispatch route is `AgentsModule`'s (phase 5).
 *
 * The order inside every method is the same, and it is part of the contract: validate the parameter (400, or 404 for a board id that cannot be one of
 * ours), THEN refuse when Jira is not configured (503), THEN ask the poller. A malformed request is wrong whatever the environment, so it must not read as
 * an environment problem; and an unconfigured server never reaches the poller, which would otherwise have to answer for a site that does not exist.
 * `GET /api/jira` alone is exempt from the 503 — it is how the client LEARNS the server is unconfigured, so it answers 200 with `configured: false`.
 *
 * Failures are `jiraHttpError` (`errors.util.ts`), the one mapping of a Jira response to a status and a body, so a 401 means the same thing here as on the
 * next route. No credential reaches a body: the status payload carries `site` and `me` only (§10), and `jiraHttpError` builds its messages from Jira's own
 * sentence, the transport error's or the client's, none of which can hold the token (jira.client.ts's header).
 */
@Controller('api/jira')
export class JiraController {
  /**
   * When this server first saw each `(key, sessionId)` in the state it is in now (spec §6: "a wait's age is measured from when this server first saw it in
   * that state"). Memory only, never written: a restart restarts the clocks, which only ever under-states an age. Derived at read time rather than by the
   * reconciler, so it is the first READ that saw the state — a page open every 15 s sees it within a tick, and a closed page has no age to show.
   */
  private readonly stateSeen = new Map<string, { state: string; since: number }>();

  constructor(
    private readonly poller: JiraPollerService,
    private readonly live: JiraLiveService,
    private readonly config: JiraConfigRepository
  ) {}

  /**
   * `GET /api/jira` — memory, the environment and the Jira settings, no outbound call. The controller, not the poller, fills `live` from the live map: the poller
   * stays unaware of it. `snapshot()` is the live `run` entries alone: a detected or hand-made link is in the store but has no reader here until the List arrives. An unconfigured server keeps the poller's `{}` — it has no sessions to show, and no run can have started without credentials.
   */
  @Get()
  async status(): Promise<JiraStatusPayload> {
    const status = await this.poller.status();
    if (!status.configured) return status;
    // The link store has not loaded: its memory is empty and is not the truth, so `live` is `{}` rather than that memory. The poller's `configUnreadable`
    // and boards stand: the stores import independently, so the Jira settings can be readable with Mongo healthy while `jira-links` is still loading or its
    // import failed — and saying `database unavailable` there would hide every board behind a misdiagnosis (`MigrationService.assertReady`'s reason for
    // carrying a failure copy). Nothing is lost by answering: dispatch, link and unlink 503 on `live.assertReady()` by themselves, and the sessions page
    // 503s, so no Run is started against the empty memory.
    return { ...status, live: this.live.ready() ? this.live.snapshot() : {} };
  }

  /**
   * `GET /api/jira/sessions` — every link, live and ended, with its derived state (spec §6). The links and the rows are what the reconciler left in
   * `JiraLiveService`; the one thing read beside them is each live link's `.git` files (`sessionFolders`), and nothing here dials the dashboard or Jira, so it is
   * answered whether or not Jira is configured (an unconfigured server has no links and no read yet, which is `{ links: [], reachable: true, rowsAt: null,
   * saveError: null }` by itself — no 503, the client learns "nothing to show" the same way). The one 503 is the link store not having loaded from Mongo yet.
   * `?open=1` is the Jira section's own hook saying a page is on screen, which is what quickens the reconciler to ~15 s (spec §5, "while a Jira page is
   * open"); the rail badge's read does not send it, so a configured Jira with the section closed never holds the reconciler at the fast rate.
   */
  @Get('sessions')
  sessions(@Query('open') open?: string): JiraSessionsPayload {
    // Not loaded is a 503, not an empty list: an empty page would read as "nothing is linked" and a person would start a second Run beside a live one.
    this.live.assertReady();
    const now = Date.now();
    if (open === '1') this.live.notePageRead(now);
    const reachable = this.live.reachable();
    const seen = new Map<string, { state: string; since: number }>();
    const links = this.live.links().map((link) => {
      // An ended link has no row to look up; a live one may have none either (the dashboard does not list it) — both are `null`, never `undefined`.
      const row = link.endedAt === null && link.sessionId !== null ? (this.live.rowFor(link.sessionId) ?? null) : null;
      const state = sessionState(link, row, reachable);
      const id = `${link.key}\u0000${link.sessionId}`;
      const before = this.stateSeen.get(id);
      const entry = before !== undefined && before.state === state ? before : { state, since: now };
      seen.set(id, entry);
      // Where the session counts as being, for the client's review gate: by the folder it was linked with and by its row's, since which of the two decides is
      // the gate's rule. File reads each, so only for a live link — an ended one blocks nothing.
      const folders = link.endedAt === null ? { repo: sessionFolders(link.repo, homedir()), row: sessionFolders(row?.projectPath, homedir()) } : null;
      return { ...link, state, row, stateSince: new Date(entry.since).toISOString(), folders };
    });
    // Rebuilt from what is linked NOW, so an unlinked or evicted pair does not keep an entry forever.
    this.stateSeen.clear();
    for (const [id, entry] of seen) this.stateSeen.set(id, entry);
    return { links, reachable, rowsAt: this.live.rowsAt(), saveError: this.live.saveError() };
  }

  /**
   * `GET /api/jira/boards/:id/issues` — a board's cached list. `isJiraId('b', …)`, not the bare `JIRA_ID_RE` (P10): that also accepts a query's or a skill's
   * id, and the lookup would then miss it for the wrong reason. Both a malformed id and a well-formed one the Jira settings do not hold are `unknown board`:
   * the caller has no business learning which.
   */
  @Get('boards/:id/issues')
  async boardIssues(@Param('id') id: string): Promise<JiraBoardIssuesPayload> {
    if (!isJiraId('b', id)) throw new HttpException({ error: 'unknown board' }, 404);
    this.requireConfigured();
    const board = await this.poller.boardIssues(id);
    if (board === null) throw new HttpException({ error: 'unknown board' }, 404);
    return board;
  }

  /**
   * `GET /api/jira/statuses?board=<id>` — the Status filter's catalogue for one board (`JiraPollerService.boardStatuses`). A query parameter rather than
   * `boards/:id/statuses`: everything under `boards/:id/` is the board's cached list and its sweep, and this is a separate, slower-moving read. The same
   * order of refusals as `boards/:id/issues` — malformed or unknown board 404, then 503 — and a Jira failure maps through `unwrapJira` like any read.
   */
  @Get('statuses')
  async boardStatuses(@Query('board') board: unknown): Promise<JiraBoardStatusesPayload> {
    if (typeof board !== 'string' || !isJiraId('b', board)) throw new HttpException({ error: 'unknown board' }, 404);
    this.requireConfigured();
    const got = await this.poller.boardStatuses(board);
    if (got === null) throw new HttpException({ error: 'unknown board' }, 404);
    return unwrapJira(got);
  }

  /**
   * `GET /api/jira/issue/:key` — the issue, its children and its transitions, read fresh. `?format=text` answers the ticket block (`renderTicketBlock`) as
   * text/plain instead: the same Markdown a session prompt carries, for a person to copy. `@Res({ passthrough: true })` rather than a bare `@Res()` (P18):
   * the JSON branch still wants Nest to serialise, and only the text branch sets a content type. A key on no board is still 200 (`boards: []`) — the read
   * is fresh, so the board caches have no say in whether the issue exists.
   */
  @Get('issue/:key')
  async issue(
    @Param('key') key: string,
    @Query('format') format: unknown,
    @Res({ passthrough: true }) res: Response
  ): Promise<JiraIssueDetail | string> {
    if (!isJiraKey(key)) throw new HttpException({ error: 'invalid issue key' }, 400);
    if (format !== undefined && format !== 'text') throw new HttpException({ error: 'format must be text' }, 400);
    this.requireConfigured();
    const read = this.poller.issueDetail(key);
    // The link store gets until the Jira read lands to finish loading. At boot the two overlap, so a ticket opened in the first seconds still reads its live
    // Run, and the wait adds no latency: the race ends with the Jira read whichever way the store goes. Only a store still not loaded after that (Mongo down,
    // an import refused) leaves `snapshot()` empty memory, and `session` then reads null. Not a 503: the detail is a fresh Jira read the Launch sheet, the
    // mention modal and Detail need whatever the link store's state, no client reads `session` (the pages take a ticket's sessions from
    // `GET /api/jira/sessions`, which does 503 until the load), and a Start in that window is refused by dispatch's own `live.assertReady()`.
    await Promise.race([this.live.whenReady(), read.then(() => undefined, () => undefined)]);
    const detail = unwrapJira(await read);
    if (format === 'text') {
      res.type('text/plain; charset=utf-8');
      return renderTicketBlock(detail);
    }
    return { ...detail, session: this.live.ready() ? (this.live.snapshot()[key] ?? null) : null };
  }

  /**
   * `GET /api/jira/issue/:key/transitions` — the issue's current status and the transitions it offers, read fresh in one Jira call: the board's drag places
   * its drop zones from it on every lift (`JiraLaneBoard`), where the full detail above cost three sequential calls and one to two seconds. Same refusals in
   * the same order as the detail: malformed key 400, unconfigured 503, then `unwrapJira`'s mapping (a key Jira does not hold is 404 `issue not found`).
   */
  @Get('issue/:key/transitions')
  async issueTransitions(@Param('key') key: string): Promise<JiraIssueTransitions> {
    if (!isJiraKey(key)) throw new HttpException({ error: 'invalid issue key' }, 400);
    this.requireConfigured();
    return unwrapJira(await this.poller.issueTransitions(key));
  }

  /**
   * `GET /api/jira/search?q=` — the roots picker. A blank `q` is `[]` with no call (the poller decides that), but an ABSENT one is a caller bug and a 400.
   * The bound is on the trimmed text, the same text the search is built from.
   */
  @Get('search')
  async search(@Query('q') q: unknown): Promise<JiraIssue[]> {
    if (typeof q !== 'string') throw new HttpException({ error: 'q is required' }, 400);
    if (q.trim().length > JIRA_SEARCH_MAX_CHARS) throw new HttpException({ error: `q is too long (max ${JIRA_SEARCH_MAX_CHARS})` }, 400);
    this.requireConfigured();
    return unwrapJira(await this.poller.search(q));
  }

  /** `GET /api/jira/projects` — every project the credentials can see, sorted by key. */
  @Get('projects')
  async projects(): Promise<JiraProjectRef[]> {
    this.requireConfigured();
    return unwrapJira(await this.poller.projects());
  }

  /**
   * `GET /api/jira/jql/check?jql=` — the board sheet's check line. A JQL Jira rejects is `200 { ok: false, message }`, not a 4xx: the sheet shows it inline
   * as an answer, and a 4xx would read as the check itself having failed. The person's text goes through verbatim (§10) — only its length is bounded, by
   * `JIRA_JQL_MAX_CHARS` (P11), because a query that long is a paste accident, not a filter.
   *
   * The response closing before it finished writing means the browser aborted (the sheet does, on every edit), and the poller then skips the second Jira call
   * (#1049). `close` also follows every response that was sent whole, hence the `writableFinished` test. Vite's proxy closes its upstream request with the
   * browser's, so this holds on the web port too.
   */
  @Get('jql/check')
  async checkJql(@Query('jql') jql: unknown, @Res({ passthrough: true }) res: Response): Promise<JiraJqlCheckResult> {
    if (typeof jql !== 'string' || jql.trim() === '') throw new HttpException({ error: 'jql is required' }, 400);
    if (jql.length > JIRA_JQL_MAX_CHARS) throw new HttpException({ error: `jql is too long (max ${JIRA_JQL_MAX_CHARS})` }, 400);
    this.requireConfigured();
    const gone = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) gone.abort();
    });
    return unwrapJira(await this.poller.checkJql(jql, gone.signal));
  }

  /**
   * `GET /api/jira/prompt?key&action&repo&mode&branch&base&openMr&review&target` (and, for `action=review`, `mrProject&mrIid&half`; for a skill, `mrProject&mrIid&mrUrl&mrSource&mrTarget`) — exactly what Copy prompt copies and what Start sends but for the status and
   * assignee lines (spec §5, §7): the launch sheet previews it and the clipboard takes it from here, so there is one composition (`composeJiraPrompt`) behind
   * the preview, the copy and the spawn. The refusals come in the contract's order, each one wrong in a way no later check can excuse: `key` (400 `invalid
   * issue key`), `action` (400), `repo` present (400 `repo is required`), for a skill a `half` (400 `half is the review bot's only`) and then the MR's shape
   * (400 `mr must be { project, iid, url, source, target }`), the branch choice's shape (400, `parseBranchChoice` — the same sentences
   * `dispatch-jira` answers; `mode` is required, so a caller that sends none is refused rather than guessed at), configured (503 — after the three parameters,
   * as everywhere in this file), the Jira settings readable (503 `database unavailable` — a skill or a mapping we cannot read would be a guess), the skill exists (400
   * `unknown skill <id>`, before Jira is asked; then the group/MR pairing, which needs the skill — `<name> is a review skill and needs an MR` / `<name> is a
   * run skill and takes no MR`), the issue read (`unwrapJira`'s §8 mapping), the repo mapped for the ISSUE'S project (400) — for `reply`,
   * mapped to ANY project (400 `<repo> is not mapped to any Jira project`, `anyProjectRepoOrThrow`), whose branch fields R2 narrowed to mode `none` before
   * the branch choice was parsed — the choice against
   * the repo's refs (409, `resolveWorkspace` — a new branch that exists, a continued one the mapped checkout holds), the cap (400 `prompt too long`). The refs
   * are read only for a mode that names a branch, after the mapping check, so a repo that is not this project's is never handed to git; the repo's stored base
   * is looked up as `/refs` looks it up.
   *
   * The issue read is the one in this file that may be up to a minute old (`issueDetailForPreview`, #882): the sheet asks for a preview per action and per
   * settled edit, and the text takes only the key, its URL and the project. `GET issue/:key` and the dispatch still read fresh.
   *
   * The mapping is keyed by the detail's `project.key`, not the key's prefix: the detail is read anyway, and it is what Jira says the project is. The repo is
   * normalised exactly as `parseReposWrite` stored it (`~` expanded, one trailing slash dropped), so a path typed either way finds its entry, while the
   * sentence quotes the repo AS SENT — the caller recognises its own spelling. A repo that cannot be normalised matches nothing; it is the same 400, not a
   * second sentence for a case the caller cannot act on differently. The skill's template is read from the same file read as the mapping, so a skill and its
   * repo can never come from two moments.
   */
  @Get('prompt')
  async prompt(
    @Query('key') key: unknown,
    @Query('action') actionParam: unknown,
    @Query('repo') repo: unknown,
    @Query('mode') mode: unknown,
    @Query('branch') branch: unknown,
    @Query('base') base: unknown,
    @Query('openMr') openMr: unknown,
    @Query('review') reviewFlag: unknown,
    @Query('target') target: unknown,
    @Query('mrProject') mrProject: unknown,
    @Query('mrIid') mrIid: unknown,
    @Query('half') half: unknown,
    @Query('mrUrl') mrUrl: unknown,
    @Query('mrSource') mrSource: unknown,
    @Query('mrTarget') mrTarget: unknown,
    @Res({ passthrough: true }) res: Response
  ): Promise<string> {
    if (typeof key !== 'string' || !isJiraKey(key)) throw new HttpException({ error: 'invalid issue key' }, 400);
    const action = parseJiraActionParam(actionParam);
    if (action === null) throw new HttpException({ error: 'action must be execute, context, review, reply or skill:<id>' }, 400);
    if (typeof repo !== 'string' || repo.trim() === '') throw new HttpException({ error: 'repo is required' }, 400);
    // A review names its MR and half in the query; the preview only SHAPES them (no GitLab call), the dispatch route is what resolves the MR.
    let review: { mr: { project: string; iid: number }; half: ReviewHalf } | null = null;
    if (action === 'review') {
      const mr = parseReviewMr(mrProject, mrIid);
      if (mr === null) throw new HttpException({ error: 'mr must be { project, iid }' }, 400);
      const parsedHalf = parseReviewHalf(half);
      if (parsedHalf === null) throw new HttpException({ error: 'half must be request, fix or trigger' }, 400);
      review = { mr, half: parsedHalf };
    }
    // A skill action may carry an MR (spec 6): any of the five mr* keys present means "an MR was sent" and all five are then parsed, so a half-sent MR is the
    // shape 400 rather than silently a run. Order, each wrong in a way no later check excuses: `half` (the bot's only), then the MR's shape, and only later —
    // in resolveJiraActionOrThrow, after config — the group/MR pairing, which needs the skill. The preview only SHAPES the MR; jira/ never reads the GitLab cache.
    let skillMr: ReviewSkillMr | null = null;
    if (typeof action === 'object') {
      if (half !== undefined) throw new HttpException({ error: "half is the review bot's only" }, 400);
      if ([mrProject, mrIid, mrUrl, mrSource, mrTarget].some((value) => value !== undefined)) {
        skillMr = parseReviewSkillMr({ project: mrProject, iid: mrIid, url: mrUrl, source: mrSource, target: mrTarget }, 'query');
        if (skillMr === null) throw new HttpException({ error: 'mr must be { project, iid, url, source, target }' }, 400);
      }
    }
    // A reply's branch fields are R2's (the dispatch refuses the rest of its wider shape): mode none and nothing else, in R2's sentence, so the preview never
    // shows a workspace block that no reply dispatch would spawn.
    if (action === 'reply' && !replyChoiceIsNarrow({ mode, branch, base, openMr, review: reviewFlag, target })) {
      throw new HttpException({ error: REPLY_SHAPE_ERROR }, 400);
    }
    const choice = parseBranchChoice({ mode, branch, base, openMr, review: reviewFlag, target }, key, action);
    if (!choice.ok) throw new HttpException({ error: choice.error }, 400);
    this.requireConfigured();
    const config = await this.config.read();
    const composeAction: JiraComposeAction =
      review !== null ? { kind: 'review', half: review.half, mr: review.mr } : resolveJiraActionOrThrow(action, config.skills, skillMr);
    const detail = unwrapJira(await this.poller.issueDetailForPreview(key));
    // A reply's repo may be mapped to ANY project (most mentioned tickets live in unmapped ones) — the dispatch's rule through the same helper. No open-mention
    // gate here: the preview only reads, and the dispatch is what refuses a key with nothing to answer.
    let normalised: string | null;
    if (action === 'reply') normalised = anyProjectRepoOrThrow(repo, config.repos, homedir());
    else {
      normalised = normaliseRepoPath(repo, homedir());
      if (normalised === null || !(config.repos[detail.project.key] ?? []).includes(normalised)) {
        throw new HttpException({ error: `${repo} is not mapped to ${detail.project.key}` }, 400);
      }
    }
    let workspace: JiraWorkspace | null = null;
    if (choice.value.mode !== 'none') {
      const refs = await readRepoRefs(normalised, key, repoRoots(), config.repoDefaults[normalised]?.base ?? null);
      const resolved = resolveWorkspace(choice.value, key, normalised, refs);
      if (!resolved.ok) throw new HttpException({ error: resolved.error }, resolved.status);
      workspace = resolved.workspace;
    }
    const composed = composeJiraPrompt(detail, composeAction, normalised, workspace);
    if (!composed.ok) throw new HttpException({ error: composed.error }, 400);
    res.type('text/plain; charset=utf-8');
    return composed.prompt;
  }

  /**
   * `GET /api/jira/refs?repo&key` — one mapped repo's branches, local and `origin/` folded, for the launch sheet's picker (spec §4 and §5.2). The order of the
   * refusals is the prompt's: `repo` (400 `repo is required`), `key` when sent (400 `invalid issue key` — absent is fine and leaves `ticket` false everywhere;
   * an empty value is NOT absent), configured (503), the Jira settings readable (503 `database unavailable` — a mapping we cannot read would be a guess), then the repo
   * mapped to SOME project (400 `<repo> is not mapped`, quoting the repo as sent). Any project, not the key's: there is no Jira read here to learn the key's
   * project from, and the route reads git, not Jira — the mapping check only keeps it from being a way to list any directory the container can see.
   *
   * A repo the server cannot read is still a 200, `available: false` with its reason: the sheet shows the sentence and lets the person type a branch. The
   * stored base is the repo's `repoDefaults` entry's, found by the normalised path (`null` when it has none), read from the same file read as the mapping; the
   * roots come from the environment per call.
   */
  @Get('refs')
  async refs(@Query('repo') repo: unknown, @Query('key') key: unknown): Promise<JiraRepoRefs> {
    if (typeof repo !== 'string' || repo.trim() === '') throw new HttpException({ error: 'repo is required' }, 400);
    if (key !== undefined && !isJiraKey(key)) throw new HttpException({ error: 'invalid issue key' }, 400);
    this.requireConfigured();
    const config = await this.config.read();
    const normalised = normaliseRepoPath(repo, homedir());
    const mapped = Object.values(config.repos).some((paths) => paths.includes(normalised ?? ''));
    if (normalised === null || !mapped) throw new HttpException({ error: `${repo} is not mapped` }, 400);
    return readRepoRefs(normalised, key ?? null, repoRoots(), config.repoDefaults[normalised]?.base ?? null);
  }

  /**
   * `GET /api/jira/worktrees` — every working tree of every DISTINCT mapped path, for Setup → Repositories and the board's worktree readings (spec §5.5). A
   * path two projects map is read once. A repo that cannot be read is reported under `unavailable` with its reason, never dropped and never an error, so the
   * Setup row can carry the warning before a Start. The reads run in parallel — each is bounded by `runGit` — and the result keeps the order of the Jira settings.
   */
  @Get('worktrees')
  async worktrees(): Promise<JiraWorktreesPayload> {
    this.requireConfigured();
    const config = await this.config.read();
    const paths = [...new Set(Object.values(config.repos).flat())];
    const roots = repoRoots();
    const read = await Promise.all(paths.map(async (path) => ({ path, result: await readWorktrees(path, roots) })));
    const payload: JiraWorktreesPayload = { worktrees: [], unavailable: [] };
    for (const { path, result } of read) {
      if (typeof result === 'string') payload.unavailable.push({ repo: path, reason: result });
      else payload.worktrees.push(...result);
    }
    return payload;
  }

  private requireConfigured(): void {
    if (!jiraEnv().configured) throw new HttpException({ error: 'Jira is not configured' }, 503);
  }
}
