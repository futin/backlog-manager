import { isPrUrl } from '../../../shared/agent';
import type { OrchestratorRun, ResolveParkedItem, ResolveParkedRun } from '../../../shared/types';
import type { PillTone } from './tones';

/**
 * Everything the parked block (`components/runs/ResolveParkedBlock.tsx`) and the history row's marker (`RunsView.tsx`) say, derived from one entry of
 * `GET /api/agents/resolve-parked` (.claude/DESIGN.md §8.4.1). The two are read side by side, so both take every number from here.
 *
 * Pure and React-free: `test/runs/resolve-parked.test.ts` holds the two copy tables row for row.
 */

const DONE: readonly ResolveParkedItem['state'][] = ['pr-open', 'closed'];

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The items a number is about. With a session at work it is everything in that session's file, finished ones included, so "2 of 4 done" keeps its 4 while
 * items stop counting one by one; an item that was over before the press has no state there. Without one, and until the file is written, it is what counts.
 */
function inHand(run: ResolveParkedRun): ResolveParkedItem[] {
  const touched = run.live === null ? [] : run.items.filter((item) => item.state !== null);
  return touched.length > 0 ? touched : run.items.filter((item) => item.counts);
}

const progress = (items: readonly ResolveParkedItem[]): string => `${items.filter((item) => DONE.includes(item.state)).length} of ${items.length} done`;

/** The live session's line, in the order a session goes through them: it checks every item, asks everything at once, and only then works. */
function liveSub(run: ResolveParkedRun, items: readonly ResolveParkedItem[]): string {
  if (run.live?.sessionId === null) return 'starting';
  if (items.some((item) => item.state === 'asks')) return run.questions === 1 ? '1 question is waiting for you' : `${run.questions} questions are waiting for you`;
  // Answered items go back to `checking` until their turn comes, so the questions already asked are what says the checks are over.
  const checking = run.questions === 0 && items.every((item) => item.state === null || item.state === 'checking');
  return checking ? `checking ${plural(items.length, 'item')}` : progress(items);
}

export function parkedHead(run: ResolveParkedRun): { title: string; sub: string } {
  const items = inHand(run);
  const title = plural(items.length, 'parked item');
  if (run.live !== null) return { title: `Resolving ${title}`, sub: liveSub(run, items) };
  return {
    title,
    sub: items.length === 1 ? 'worktree kept, nothing merged · it becomes its own PR' : 'worktrees kept, nothing merged · each one becomes its own PR'
  };
}

/** The history row's words, or `null` when nothing is left to resolve. `null` also means there is no block: the row and the detail never disagree. */
export function parkedMarker(run: ResolveParkedRun): string | null {
  const items = inHand(run);
  if (run.live !== null) return `Resolving · ${progress(items)}`;
  return items.length === 0 ? null : `${items.length} parked · worktree${items.length === 1 ? '' : 's'} kept`;
}

const PILLS: Record<NonNullable<ResolveParkedItem['state']>, { text: string; tone: PillTone }> = {
  checking: { text: 'checking', tone: 'neutral' },
  asks: { text: 'needs your answer', tone: 'warn' },
  working: { text: 'working', tone: 'live' },
  'pr-open': { text: 'PR open', tone: 'done' },
  closed: { text: 'closed', tone: 'neutral' },
  held: { text: 'another session has it', tone: 'neutral' },
  left: { text: 'still parked', tone: 'warn' },
  stopped: { text: 'stopped', tone: 'warn' }
};

/** An item no session touched that a pull request took off the list. A closed issue says more than a pull request nobody closed after it. */
const pullOpen = (item: ResolveParkedItem): boolean => item.state === null && !item.counts && item.issue !== 'closed' && item.pr !== null;

/** What a session said about the item, or the open pull request that took it off the list. `null` where {@link parkedAside} speaks instead. */
export function parkedPill(item: ResolveParkedItem): { text: string; tone: PillTone } | null {
  if (pullOpen(item)) return PILLS['pr-open'];
  if (item.state === null) return null;
  if (item.state === 'working' && item.loop !== null && item.loops !== null) return { text: `fix loop ${item.loop} of ${item.loops}`, tone: 'live' };
  return PILLS[item.state];
}

/** The muted words where an item has no pill: what a session would do with it first, or why none will. */
export function parkedAside(item: ResolveParkedItem): string | null {
  if (parkedPill(item) !== null) return null;
  return item.issue === 'closed' ? 'closed since' : item.hint;
}

/** The pull request a `PR open` pill links to. Its address becomes an `href`, so only a real pull request's passes. */
export function parkedPr(item: ResolveParkedItem): { number: number; url: string } | null {
  return (item.state === 'pr-open' || pullOpen(item)) && item.pr !== null && isPrUrl(item.pr.url) ? item.pr : null;
}

/** The line under the title. A session's note is the newer answer to "why is this still here", so it takes the run's reason's place where there is one. */
export function parkedText(item: ResolveParkedItem): string | null {
  const said = item.state === 'left' || item.state === 'held' ? (item.note ?? item.reason) : item.reason;
  return said === null || said.trim() === '' ? null : said;
}

export interface ParkedSubject {
  project: string;
  runId: string;
  remote: boolean;
  status: OrchestratorRun['status'];
}

const ENDED: readonly OrchestratorRun['status'][] = ['done', 'failed', 'aborted'];

/**
 * The parked entry a run's row and detail draw, or `null`. The server lists ended runs of this machine alone, but its answer is up to a minute old and names a
 * run by project and id, which another machine's run can share: both are asked again of the run on screen.
 */
export function parkedFor(runs: readonly ResolveParkedRun[], subject: ParkedSubject): ResolveParkedRun | null {
  if (subject.remote || !ENDED.includes(subject.status)) return null;
  const run = runs.find(({ project, runId }) => project === subject.project && runId === subject.runId);
  return run === undefined || parkedMarker(run) === null ? null : run;
}
