import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { FIX_LOOP_LIMIT_DEFAULT } from '../../../shared/types';
import type { ArchiveQueueItem, OrchestratorArchiveRun, ResolveParkedItem, ResolveParkedRequest, ResolveParkedState, Unchecked } from '../../../shared/types';

/*
 * resolve-parked.util.ts — the pure half of the resolve-parked routes (#251): the files the skill's tool writes and this server only READS, which run a parked
 * item belongs to and what that run says about it, and the trigger and body shapes.
 *
 * The server never imports a skill's tools, so these are this side's COPY of `skills/backlog-resolve/tools/resolve-lib.mjs`, under the tool's own names except
 * where noted, and a change to one is a change to both:
 *
 * - `resolveParkedHome` (`resolveHome`), `resolvePaths` (`paths`) and `isRunId`;
 * - `RESOLVE_PARKED_STATES` (`STATES`), `UNFINISHED_STATES` (`UNFINISHED`) and `RESOLVE_LOCK_TTL_MS` (`LOCK_TTL_MS`);
 * - the order of the runs, `orderRuns` (the sort inside `readRuns`), and `runById`;
 * - `rowOf`, `parkedIn`, `sourceOf`, `reasonOf` with `ABORT_MARK`, `limitOf` and `verificationRed`;
 * - which saved refusals belong to an item, `ResolveFiles.refused` (`refusalsOf`).
 *
 * `test/guards/resolve-parked-twin.test.ts` runs the tool and these over one set of run files, so a copy changed on one side alone turns it red.
 */

// --- names --------------------------------------------------------------------------------------------------------------------------------------------------

/** The tool's home rule, read per call and never cached — the suites point it at a temp dir through the env. */
export function resolveParkedHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_RESOLVE_PARKED_HOME || join(homedir(), '.backlog-manager', 'resolve-parked');
}

const RUN_ID = /^run-\d{8}-\d{6}$/;
export const isRunId = (value: unknown): value is string => typeof value === 'string' && RUN_ID.test(value);

/** One directory a project, holding one progress file a run and the project's one lock. */
export function resolvePaths(home: string, project: string, runId: string): { lockFile: string; progressFile: string } {
  const dir = join(home, encodeURIComponent(project));
  return { lockFile: join(dir, 'lock'), progressFile: join(dir, `${runId}.json`) };
}

export const RESOLVE_LOCK_TTL_MS = 3 * 60 * 60 * 1000;
export const RESOLVE_PARKED_STATES: readonly ResolveParkedState[] = ['checking', 'asks', 'working', 'pr-open', 'closed', 'held', 'left'];
/** What only a live session can be in. */
export const UNFINISHED_STATES: readonly ResolveParkedState[] = ['checking', 'asks', 'working'];

// --- which run an item belongs to ---------------------------------------------------------------------------------------------------------------------------

export interface RunEntry {
  file: string;
  run: OrchestratorArchiveRun;
}

/** Two archived files can carry one run id: the second is `<runId>-2.json`. The later file is the newer run, and `run.json` is newer than both. */
function suffixOf(file: string): number {
  const name = basename(file);
  if (name === 'run.json') return Infinity;
  return Number(/^run-\d{8}-\d{6}-(\d+)\.json$/.exec(name)?.[1] ?? 1);
}

/** One project's runs, newest first. */
export function orderRuns<T extends RunEntry>(entries: readonly T[]): T[] {
  const started = ({ run }: T): number => Date.parse(run.startedAt) || 0;
  return [...entries].sort((a, b) => started(b) - started(a) || suffixOf(b.file) - suffixOf(a.file));
}

export const runById = <T extends RunEntry>(runs: readonly T[], runId: string): T | null => runs.find(({ run }) => run.runId === runId) ?? null;

const bareId = (id: unknown): string => String(id).replace(/^#/, '');
export const rowOf = (run: OrchestratorArchiveRun, id: string): ArchiveQueueItem | null => run.queue.find((item) => bareId(item.id) === id) ?? null;

/** The run an item is parked in: the newest one that parked it, or `null` when a later run finished it. A run that only queued or skipped it says nothing. */
function parkedRun(runs: readonly RunEntry[], id: string): RunEntry | null {
  for (const entry of runs) {
    const stage = rowOf(entry.run, id)?.stage;
    if (stage === 'parked') return entry;
    if (stage === 'merged' || stage === 'branched') return null;
  }
  return null;
}

/** The ids still parked in `entry`, in its queue order. Only issue numbers: one from before the project moved to GitHub names no issue. */
export function parkedIn(runs: readonly RunEntry[], entry: RunEntry): string[] {
  return entry.run.queue.map((item) => bareId(item.id)).filter((id) => /^\d+$/.test(id) && parkedRun(runs, id) === entry);
}

/** The run whose records tell an item's story: the newest that recorded a branch for it, else `entry`. */
export const sourceOf = (runs: readonly RunEntry[], id: string, entry: RunEntry): RunEntry => runs.find(({ run }) => rowOf(run, id)?.branch) ?? entry;

// --- what a run says about an item --------------------------------------------------------------------------------------------------------------------------

/** What an aborted run adds for every parked item it leaves, which says nothing about why it was parked. */
export const ABORT_MARK = 'KEPT by abort';

export function reasonOf(run: OrchestratorArchiveRun, id: string): { kind: string | null; reason: string | null } {
  const entry = run.attention
    .filter((note) => bareId(note.id) === id && (note.kind === 'parked' || note.kind === 'fix-exhausted') && !String(note.detail).includes(ABORT_MARK))
    .pop();
  return { kind: entry?.kind ?? null, reason: entry?.detail ?? null };
}

export const limitOf = (run: OrchestratorArchiveRun): number => run.fixLoopLimit ?? FIX_LOOP_LIMIT_DEFAULT;

/** Whether the item's checks ended red. Every verification appends rows, so only the last row of each command counts. */
export function verificationRed(item: ArchiveQueueItem | null): boolean {
  const last = new Map((item?.verification ?? []).map(({ cmd, ok }) => [cmd, ok]));
  return [...last.values()].includes(false);
}

/** What a session would do with an item first, from the run file alone. The first rule that matches wins; the session decides after its own check. */
export function hintOf(source: RunEntry, id: string, refused: () => boolean): string {
  const row = rowOf(source.run, id);
  if (!row?.branch) return 'will start from scratch';
  const red = verificationRed(row);
  if (row.fixLoops >= limitOf(source.run) || reasonOf(source.run, id).kind === 'fix-exhausted') {
    return red ? 'will ask: more fix loops?' : 'will ask: more loops, or ship it?';
  }
  if (refused()) return 'will judge the call, then review';
  return red ? 'will re-run the tests' : 'will look into it';
}

// --- the files ----------------------------------------------------------------------------------------------------------------------------------------------

export interface ProgressItem {
  id: string;
  state: ResolveParkedState;
  note: string | null;
  pr: { number: number; url: string } | null;
  loop: number | null;
  loops: number | null;
  at: number;
}

export interface Progress {
  sessionId: string | null;
  questions: number;
  items: ProgressItem[];
}

const PULL_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/([1-9]\d*)$/;
const orNull = <T>(value: unknown, is: (v: unknown) => v is T): value is T | null => value === null || is(value);
const isString = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

function parseItem(raw: unknown): ProgressItem | null {
  if (raw === null || typeof raw !== 'object') return null;
  const { id, state, note, pr, loop, loops, at } = raw as Record<string, unknown>;
  const link = isString(pr) ? PULL_URL.exec(pr) : null;
  const time = isString(at) ? Date.parse(at) : Number.NaN;
  if (!isString(id) || !RESOLVE_PARKED_STATES.includes(state as ResolveParkedState) || Number.isNaN(time)) return null;
  if (!orNull(note, isString) || !orNull(loop, isCount) || !orNull(loops, isCount) || (pr !== null && link === null)) return null;
  return { id, state: state as ResolveParkedState, note, pr: link && { number: Number(link[1]), url: link[0] }, loop, loops, at: time };
}

/** A progress file, or `null` for one that is not what the tool writes for this run: half a file read as progress would put a wrong word on an item. */
export function parseProgress(text: string, project: string, runId: string): Progress | null {
  const raw: unknown = JSON.parse(text);
  if (raw === null || typeof raw !== 'object') return null;
  const file = raw as Record<string, unknown>;
  if (file.project !== project || file.runId !== runId || !orNull(file.sessionId, isString) || !isCount(file.questions) || !Array.isArray(file.items)) return null;
  const items = file.items.map(parseItem);
  if (items.includes(null)) return null;
  return { sessionId: file.sessionId, questions: file.questions, items: items as ProgressItem[] };
}

/** Far above anything the tool writes. A larger file is not read at all, so a runaway one cannot hold the poll up. */
const MAX_BYTES = 1024 * 1024;

/**
 * The files one GET reads, kept parsed until their stat moves: the board polls, and most of them belong to runs that ended days ago. The tools write by temp file
 * plus rename, so a rewrite is a new inode. Anything missing, too large or malformed reads as `null`. `prune` drops what the last pass did not ask for.
 */
export class ResolveFiles {
  private readonly parsed = new Map<string, { key: string; value: unknown }>();
  private seen = new Set<string>();

  private read<T>(file: string, parse: (text: string) => T | null): T | null {
    this.seen.add(file);
    try {
      const st = statSync(file);
      const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
      const known = this.parsed.get(file);
      if (known?.key === key) return known.value as T | null;
      let value: T | null = null;
      try {
        if (st.size <= MAX_BYTES) value = parse(readFileSync(file, 'utf8'));
      } catch {
        // Not what the tool writes: remembered as nothing, until the file changes.
      }
      this.parsed.set(file, { key, value });
      return value;
    } catch {
      this.parsed.delete(file);
      return null;
    }
  }

  progress(project: string, runId: string): Progress | null {
    return this.read(resolvePaths(resolveParkedHome(), project, runId).progressFile, (text) => parseProgress(text, project, runId));
  }

  /** Whether a refused tool call parked this item: a blocking entry in what `denials --save` wrote for its execute session or for one of its fix sessions. */
  refused(runFile: string, id: string): boolean {
    const dir = dirname(runFile);
    const logs = basename(runFile) === 'run.json' ? join(dir, 'logs') : join(dir, basename(runFile, '.json'), 'logs');
    let names: string[];
    try {
      names = readdirSync(logs);
    } catch {
      return false;
    }
    const own = new RegExp(`^${id}(?:-fix-\\d+)?\\.refused\\.json$`);
    return names
      .filter((name) => own.test(name))
      .some((name) => this.read(join(logs, name), (text) => (JSON.parse(text) as { blocking?: unknown }[]).some((call) => Boolean(call.blocking))) === true);
  }

  prune(): void {
    for (const file of this.parsed.keys()) if (!this.seen.has(file)) this.parsed.delete(file);
    this.seen = new Set();
  }
}

// --- one item, as the board shows it ------------------------------------------------------------------------------------------------------------------------

/** What the tracker's cache says of an item's issue, and since when (`null`: this process never synced the repo). */
export interface TrackerWord {
  repo: string;
  synced: number | null;
  issue: { title: string; state: string } | undefined;
  /** The pull request open for this issue, found by what its body references. */
  openPull: number | null;
  /** Whether a pull request of this repository is open, whatever it references. */
  pullOpen: (pr: number) => boolean;
}

type Outcome = Pick<ResolveParkedItem, 'issue' | 'pr' | 'counts' | 'state' | 'note' | 'loop' | 'loops'>;

/**
 * Whether an item still needs work, and which of the session's words about it still hold. The tracker decides, except about a pull request the session opened
 * or an issue it closed since the last sync: those the cache cannot know yet, and without the file's word the item would flash back as parked. After that sync
 * the tracker decides, or a pull request closed without merging would hide its item for good. A `left` or `held` item keeps its note, which is the only place
 * that says why. After the session is gone, what it said holds only as long as the item's state does not contradict it.
 *
 * One pull request the tracker's index never ties to the item: the run's own, which names no issue and may hold the item's finished work. The session records it
 * as the item's, so it is asked about by its number, and the item counts again only once it is closed.
 */
export function outcomeOf(tracker: TrackerWord, file: ProgressItem | null, live: boolean): Outcome {
  const { synced } = tracker;
  const recorded = file?.state === 'pr-open' ? file.pr : null;
  const urlOf = (pr: number): string => `https://github.com/${tracker.repo}/pull/${pr}`;
  const recordedOpen = recorded !== null && recorded.url.toLowerCase() === urlOf(recorded.number).toLowerCase() && tracker.pullOpen(recorded.number);
  const openPull = tracker.openPull ?? (recordedOpen ? recorded.number : null);
  const issue = synced === null || tracker.issue === undefined ? 'unknown' : tracker.issue.state === 'closed' ? 'closed' : 'open';
  const newer = (file?.state === 'pr-open' || file?.state === 'closed') && (synced === null || file.at > synced);
  const counts = !newer && issue !== 'closed' && openPull === null;
  const state = shownState(file?.state ?? null, live || newer, { counts, issue, openPull });
  const tracked = openPull === null ? null : { number: openPull, url: urlOf(openPull) };
  const pr = file !== null && state === 'pr-open' && (newer || tracked === null) ? file.pr : tracked;
  const said = state === null ? null : file;
  return { issue, pr, counts, state, note: said?.note ?? null, loop: said?.loop ?? null, loops: said?.loops ?? null };
}

function shownState(said: ResolveParkedState | null, holds: boolean, now: Pick<Outcome, 'counts' | 'issue'> & { openPull: number | null }): Outcome['state'] {
  if (said === null || holds) return said;
  if (said === 'pr-open') return now.openPull === null ? null : said;
  if (said === 'closed') return now.issue === 'closed' ? said : null;
  if (!now.counts) return null;
  return UNFINISHED_STATES.includes(said) ? 'stopped' : said;
}

// --- the request --------------------------------------------------------------------------------------------------------------------------------------------

/** The skill's trigger, composed here and never taken from the body. `reclaim` is a validated session id or `null`. */
export function resolveParkedTrigger(runId: string, reclaim: string | null): string {
  return `/backlog-manager:backlog-resolve --run ${runId}${reclaim === null ? '' : ` --reclaim ${reclaim}`}`;
}

/** The body's shape: a project path and a run id, nothing else read. The project is proven against the registry before it is used as a path. */
export function parseResolveParkedBody(body: unknown): ResolveParkedRequest | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const { project, runId } = body as Unchecked<ResolveParkedRequest>;
  return isString(project) && isRunId(runId) ? { project, runId } : null;
}
