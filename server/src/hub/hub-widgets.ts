import { createHubHandler, type HubHandler, type LoadResult, type RowStatus, type State, type StatusLine, type WidgetDecl } from 'lookout-widgets';

import { isCrashed } from '../../../shared/agent';
import { ATTENTION_RUN_STAGES, RUN_CLAIMED_STAGES } from '../../../shared/types';
import type { OrchestratorRunsPayload, PrRepoView, ProjectSummary, PullRequestsPayload, RunStage, SectionCounts } from '../../../shared/types';

/**
 * hub-widgets.ts — this board's four Lookout hub tiles, served as widget catalog contract v1 under `/api/hub/widgets` through the `lookout-widgets`
 * package (#249, docs/subsystems/api.md "Hub widgets").
 *
 * **Read-only, and that is the point, not a v1 shortcut.** The package does no authentication, and Lookout's POST is server-to-server with no `Origin`
 * header, so an action route here could not pass the guard every other POST in this server carries (`SameOriginPostGuard`) — it would have to be a write
 * path with no guard at all, and the item files and the tracker are written only through guarded routes and the skills. No widget declares an action, so
 * every POST under the route falls to the package's own 404. A row action (releasing a stale claim, say) is a separate item once Lookout has an auth story.
 *
 * **The `run` tile reads THIS machine's run files only** — `payload.runs`, never `payload.remote`. A remote run is another machine's to watch and to rescue,
 * which is the same posture the watchdog takes: it walks local runs and nothing else. A hub that wants that machine's state polls that machine's board.
 *
 * **The `prs` tile goes through `PullRequestsService.list()`, so a hub poll can READ GitHub**: `list()` re-reads every repo older than `PR_TTL_MS`. That
 * makes the hub the PR cache's second on-demand reader beside the shell's `PullRequestsProvider` — accepted, because a cache peek would leave the tile empty
 * whenever no board tab is open, which is the normal case when looking from the phone (docs/subsystems/api.md, "Hub widgets").
 * The TTL and the shared in-flight read keep a board tab plus the hub at one query per repo per minute.
 *
 * The client has no URL routing, so a tile opens `/` unless the one deep-link reader (`client/src/lib/deep-link.ts`) has a page for it: `run` opens
 * Runs › History and `prs` GitHub › PRs; `open-total` and `projects` span every source, so `/` is their page.
 * No `icon` either: the board's favicon is a `data:` URI in `client/index.html` and the contract wants a relative path — an invalid icon is dropped anyway.
 *
 * The reductions are small exported pure functions so the suite hits them directly; `createBacklogHub` only wires them to the getters.
 */

export interface HubSources {
  projects: () => Promise<ProjectSummary[]>;
  runs: () => OrchestratorRunsPayload;
  prs: () => Promise<PullRequestsPayload>;
}

/** `2 bugs`, `1 task` — the one pluralisation every caption and subtitle here goes through. */
function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/**
 * The `open-total` stat. Bugs and tasks only: an idea or a refactor is not work until it is promoted into a task, and out-of-scope is never open work.
 * `warn` while any bug is open anywhere — that is the reading worth a glance — and `ok` otherwise, zero projects included.
 */
export function openTotal(projects: ProjectSummary[]): LoadResult['stat'] {
  let bugs = 0;
  let tasks = 0;
  for (const p of projects) {
    bugs += p.counts.bugs;
    tasks += p.counts.tasks;
  }
  return { value: bugs + tasks, caption: `${count(bugs, 'bug')} · ${count(tasks, 'task')}`, tone: bugs > 0 ? 'warn' : 'ok' };
}

const SUBTITLE_SECTIONS: ReadonlyArray<readonly [keyof SectionCounts, string]> = [
  ['bugs', 'bug'],
  ['tasks', 'task'],
  ['ideas', 'idea'],
  ['refactors', 'refactor']
];

/** One `projects` row's subtitle: the non-zero open sections in board order, or why there is nothing to count. */
export function projectSubtitle(p: ProjectSummary): string {
  if (p.missing) return 'no backlog/ directory';
  if (p.source === 'unsupported') return 'unsupported source';
  const parts = SUBTITLE_SECTIONS.filter(([section]) => p.counts[section] > 0).map(([section, noun]) => count(p.counts[section], noun));
  return parts.length === 0 ? 'nothing open' : parts.join(' · ');
}

function projectStatus(p: ProjectSummary): RowStatus {
  if (p.missing) return 'error';
  if (p.source === 'unsupported') return 'warn';
  return 'ok';
}

/**
 * The `projects` list, in registry order. A row's id is the project's PATH, not its name: two checkouts of one repo share a name and never a path. With no
 * actions declared, the contract's `.`/`..` row-id restriction (it exists for action paths) cannot bite on an absolute path either.
 */
export function projectRows(projects: ProjectSummary[]): LoadResult['list'] {
  return {
    rows: projects.map((p) => ({ id: p.path, title: p.name, subtitle: projectSubtitle(p), status: projectStatus(p), open: '/' })),
    total: projects.length
  };
}

type LocalRun = OrchestratorRunsPayload['runs'][number];

/** Worst wins: a crashed run anywhere outranks a paused one, which outranks one that is merely running. */
const SEVERITY: Record<State, number> = { error: 3, warn: 2, ok: 1, idle: 0 };

function runState(run: LocalRun): { state: State; label: string } {
  if (isCrashed(run)) return { state: 'error', label: 'crashed' };
  if (run.status === 'paused') return { state: 'warn', label: 'paused' };
  if (run.status === 'running') {
    return run.queue.some((q) => ATTENTION_RUN_STAGES.includes(q.stage)) ? { state: 'warn', label: 'needs a person' } : { state: 'ok', label: 'running' };
  }
  // done / aborted / failed: a finished run is history, not an alarm that stays lit until the next run starts.
  return { state: 'idle', label: 'no run' };
}

function projectName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/**
 * The two stages at which a run let an item go without ever working it: `ungroomed` (the preflight gate refused it) and `skipped` (another run held its
 * claim). The client's `isNotRun` (lib/run-detail.ts) reads the same two off `STAGE_TONE`'s `muted` tone; this server cannot import the client.
 */
const NOT_RUN_STAGES: readonly RunStage[] = ['ungroomed', 'skipped'];

/**
 * `<finished>/<worked>`, plus `· N not run` when the run let any item go unworked. Finished is the complement of the claimed stages, so a stage this server
 * does not know counts as finished. Never-worked items are kept out of both numbers: counted as finished they made a run with four ungroomed items and one
 * in flight read `4/5` with nothing done (run-20261214-114048) — it now reads `0/1 · 4 not run`.
 */
function progress(run: LocalRun): string {
  const worked = run.queue.filter((q) => !NOT_RUN_STAGES.includes(q.stage));
  const finished = worked.filter((q) => !RUN_CLAIMED_STAGES.includes(q.stage)).length;
  const notRun = run.queue.length - worked.length;
  return `${finished}/${worked.length}${notRun === 0 ? '' : ` · ${notRun} not run`}`;
}

/**
 * The `run` status: every local run reduced to its own state, and the worst of them wins the headline. Two `warn` causes (paused, needs a person) tie at
 * one severity; the label is the first one met in run order. `lines` gives every non-idle run one line — its project, `progress` and its own
 * state — worst first, ties in run order, so the dots say which project produced the headline. No `detail`: naming the projects there would repeat them.
 */
export function runStatus(payload: OrchestratorRunsPayload): LoadResult['status'] {
  let best: { state: State; label: string } = { state: 'idle', label: 'no run' };
  const live: { run: LocalRun; state: State }[] = [];
  for (const run of payload.runs) {
    const s = runState(run);
    if (s.state === 'idle') continue;
    if (SEVERITY[s.state] > SEVERITY[best.state]) best = s;
    live.push({ run, state: s.state });
  }
  if (live.length === 0) return best;
  // Array#sort is stable, so runs of one severity keep their run order.
  const lines: StatusLine[] = live
    .sort((x, y) => SEVERITY[y.state] - SEVERITY[x.state])
    .map(({ run, state }) => ({ label: projectName(run.project), value: progress(run), state }));
  return { ...best, lines };
}

/** One repo's open-PR count as a colour: 1 is fine, 2-3 worth a look, 4 or more too many open (the user's bands, spec Goal 4). */
function prBand(total: number): State {
  if (total >= 4) return 'error';
  if (total >= 2) return 'warn';
  return 'ok';
}

/** `futin/lookout` → `lookout`. */
function shortName(repo: string): string {
  return repo.slice(repo.indexOf('/') + 1);
}

/**
 * The `prs` status: are there open PRs, and how many in each repo. First match wins: no token, no repos, nothing readable, then the count.
 *
 * A repo the token cannot read (`forbidden`, `not-found`) is left out, as the PRs page hides it. A repo whose last read failed otherwise still counts its
 * last known `total`. "Nothing readable" is no counted repo with a successful read (`polledAt`): a never-read repo carries `total: 0`, so without it a
 * GitHub outage after a restart would say `no open PRs`. Its `detail` is the first non-null one in payload order.
 *
 * Lines are the repos with at least one PR, highest count first, ties in payload order; each is coloured by its own count, and the headline takes the worst
 * line, never the total, so seven repos with one PR each stay green. A short name two lines share is shown as `owner/repo` on both.
 */
export function openPrs(payload: PullRequestsPayload): LoadResult['status'] {
  if (!payload.token) return { state: 'idle', label: 'GitHub not connected' };
  if (payload.repos.length === 0) return { state: 'idle', label: 'no GitHub repos' };

  const counted = payload.repos.filter((r) => r.access !== 'forbidden' && r.access !== 'not-found');
  if (!counted.some((r) => r.polledAt !== null)) {
    const detail = payload.repos.find((r) => r.detail !== null)?.detail;
    return detail ? { state: 'warn', label: 'cannot read PRs', detail } : { state: 'warn', label: 'cannot read PRs' };
  }

  // Array#sort is stable, so repos of one count keep payload order.
  const busy: PrRepoView[] = counted.filter((r) => r.total > 0).sort((x, y) => y.total - x.total);
  if (busy.length === 0) return { state: 'idle', label: 'no open PRs' };

  const shorts = busy.map((r) => shortName(r.repo));
  let best: State = 'idle';
  let sum = 0;
  const lines: StatusLine[] = busy.map((r, i) => {
    const state = prBand(r.total);
    if (SEVERITY[state] > SEVERITY[best]) best = state;
    sum += r.total;
    const label = shorts.indexOf(shorts[i]) === shorts.lastIndexOf(shorts[i]) ? shorts[i] : r.repo;
    return { label, value: String(r.total), state };
  });
  return { state: best, label: `${sum} open`, lines };
}

export function createBacklogHub(sources: HubSources): HubHandler {
  const widgets: WidgetDecl[] = [
    { id: 'open-total', title: 'Open work', render: 'stat', refreshSeconds: 60, open: '/', load: async () => openTotal(await sources.projects()) },
    { id: 'projects', title: 'Projects', render: 'list', refreshSeconds: 60, open: '/', load: async () => projectRows(await sources.projects()) },
    { id: 'run', title: 'Orchestrator', render: 'status', refreshSeconds: 15, open: '/?section=runs&runs=history', load: () => runStatus(sources.runs()) },
    // 60 s: the PR cache's own TTL (`PR_TTL_MS`), so a poll never asks fresher than the cache serves.
    { id: 'prs', title: 'Open PRs', render: 'status', refreshSeconds: 60, open: '/?section=github&github=prs', load: async () => openPrs(await sources.prs()) }
  ];
  return createHubHandler({ app: { name: 'backlog-manager' }, widgets });
}
