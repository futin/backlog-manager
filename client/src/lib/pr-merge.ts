import { unwrap } from './agents';
import { sendGet, sendJson } from './http';
import type { PillTone } from './tones';
import type {
  PrMergeConfigPatch,
  PrMergeLogEntry,
  PrMergeLogPayload,
  PrMergeNeed,
  PrMergeOutcome,
  PrMergePayload,
  PrMergeReposPayload,
  PrMergeScheduled
} from '../../../shared/types';

/**
 * The client's calls to the PR merge routes (`/api/pr-merge`): the rules and counts, the log, the repos the card offers, and the one write, which changes the
 * rules and starts nothing. `unwrap`'s `as T` only promises a shape, so each answer is checked: the status at the fields a surface dereferences, the log and
 * the repos at their lists alone, since the server sifts each entry of those itself.
 */

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isStrings = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === 'string');

const isLastRun = (v: unknown): boolean => v === null || (isObject(v) && typeof v.at === 'string' && typeof v.repos === 'number');
const isScheduled = (v: unknown): boolean => v === null || (isObject(v) && typeof v.at === 'string' && typeof v.everyMinutes === 'number');

function isPayload(data: unknown): data is PrMergePayload {
  if (!isObject(data) || !isObject(data.config) || !isObject(data.unseen)) return false;
  const c = data.config;
  return (
    typeof c.enabled === 'boolean' &&
    isStrings(c.repos) &&
    typeof c.mergeUnstarted === 'boolean' &&
    typeof c.quietMinutes === 'number' &&
    typeof c.limit === 'number' &&
    typeof c.stuckHours === 'number' &&
    (c.source === 'default' || c.source === 'file' || c.source === 'unreadable') &&
    typeof data.unseen.total === 'number' &&
    typeof data.unseen.needsPerson === 'number' &&
    isLastRun(data.lastRun) &&
    isScheduled(data.scheduled) &&
    (data.newest === null || typeof data.newest === 'number') &&
    (data.error === null || typeof data.error === 'string')
  );
}

async function from<T>(res: Response, route: string, ok: (data: unknown) => data is T): Promise<T> {
  const data = await unwrap<T>(res);
  if (!ok(data)) throw new Error(`malformed ${route} response`);
  return data;
}

const isLog = (data: unknown): data is PrMergeLogPayload => isObject(data) && Array.isArray(data.entries) && Array.isArray(data.needs);
const isRepos = (data: unknown): data is PrMergeReposPayload => isObject(data) && isStrings(data.repos);

/** `GET /api/pr-merge`. `since` is the newest log `seq` this device has seen, which the unseen counts are taken from; `null` asks without one. */
export async function fetchPrMerge(since: number | null, signal?: AbortSignal): Promise<PrMergePayload> {
  const url = since === null ? '/api/pr-merge' : `/api/pr-merge?since=${since}`;
  return sendGet(url, (res) => from(res, '/api/pr-merge', isPayload), signal);
}

export async function fetchPrMergeLog(signal?: AbortSignal): Promise<PrMergeLogPayload> {
  return sendGet('/api/pr-merge/log', (res) => from(res, '/api/pr-merge/log', isLog), signal);
}

/** The GitHub repos of the registered projects. The server runs git once per project to find them, so this is for the card and never for a poll. */
export async function fetchPrMergeRepos(signal?: AbortSignal): Promise<PrMergeReposPayload> {
  return sendGet('/api/pr-merge/repos', (res) => from(res, '/api/pr-merge/repos', isRepos), signal);
}

/** `POST /api/pr-merge/config` with the keys `patch` names. The answer's `unseen` counts are zeros, since no `since` goes with a write. */
export async function updatePrMergeConfig(patch: PrMergeConfigPatch): Promise<PrMergePayload> {
  return sendJson('/api/pr-merge/config', patch satisfies PrMergeConfigPatch, (res) => from(res, '/api/pr-merge/config', isPayload));
}

/** Where a device keeps the newest log `seq` it has seen. Per device and not on the server, as the What's new marker is: "seen" is about one pair of eyes. */
export const MERGE_LOG_SEEN_KEY = 'backlog-manager.merge-log-last-seen';

/** The stored value as a number. Anything but a whole number, a storage that throws included, is `null`, which `seenState` reads as a first visit. */
export function readSeen(): number | null {
  try {
    const raw = localStorage.getItem(MERGE_LOG_SEEN_KEY);
    return raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
  } catch {
    return null;
  }
}

/** A storage that throws is swallowed: the caller keeps the number in memory too, and that copy settles the count. */
export function writeSeen(seq: number): void {
  try {
    localStorage.setItem(MERGE_LOG_SEEN_KEY, String(seq));
  } catch {
    /* a private window or blocked site data */
  }
}

/**
 * Whether entries count as new, and what to store (`seed`, `null` for nothing) — ui-kit's `dotState` over `seq` numbers, so this marker and What's new behave
 * alike. A first visit stores the newest and counts nothing, so a fresh browser does not call the whole log new; the log being `open` marks the newest seen.
 * A `newest` of `null` stores nothing here; `usePrMergeStatus` passes 0 for a log it knows was read and is empty.
 * The stored number never goes down. Pure: the caller writes.
 */
export function seenState(newest: number | null, stored: number | null, open: boolean): { count: boolean; seed: number | null } {
  if (newest === null) return { count: false, seed: null };
  if (stored === null) return { count: false, seed: newest };
  const above = newest > stored;
  if (open) return { count: false, seed: above ? newest : null };
  return { count: above, seed: null };
}

/**
 * The one pill the `Merge log` chip carries, or `null`. `not running` wins over a count: the last run that passed `--every` is MORE than three of its own
 * intervals old, by this page's clock. A run by hand never moves `scheduled`, so it never causes it.
 */
export function pillOf({
  scheduled,
  unseen,
  now
}: {
  scheduled: PrMergeScheduled | null;
  unseen: PrMergePayload['unseen'];
  now: number;
}): { tone: Extract<PillTone, 'warn' | 'bad' | 'neutral'>; text: string } | null {
  if (scheduled !== null && now - Date.parse(scheduled.at) > 3 * scheduled.everyMinutes * 60_000) return { tone: 'warn', text: 'not running' };
  if (unseen.total === 0) return null;
  return { tone: unseen.needsPerson > 0 ? 'bad' : 'neutral', text: `${unseen.total} new` };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** GitHub ignores case in a repo name, and the log, the needs, the settings and the registered list may each spell one repo their own way. */
export const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Each repo once, as first met: of a log's entries, newest first, that is the newest spelling. */
export function uniqueRepos(repos: string[]): string[] {
  return repos.filter((repo, i) => repos.findIndex((other) => sameRepo(other, repo)) === i);
}

/** What the merge log modal draws, from the whole log and the two filters. */
export interface MergeLogView {
  /** The drawn rows above the number the modal opened with, and the rest; both newest first. */
  fresh: PrMergeLogEntry[];
  earlier: PrMergeLogEntry[];
  /** Log lines per outcome filter, of the picked repo. */
  counts: Record<'all' | PrMergeOutcome, number>;
  /** The same of the whole log: the most any repo pick can show, which the switch reserves room for. */
  most: Record<'all' | PrMergeOutcome, number>;
  stats: {
    /** PRs that need a person now, from the last run — never log lines — and the one that has waited longest. */
    needs: { count: number; longest: PrMergeNeed | null };
    day: { merged: number; updated: number };
    week: { merged: number; updated: number };
  };
  /** Rows that match both filters, drawn or not. */
  total: number;
}

/**
 * `repo` and `outcome` are `'all'` or a value of the log's own (a repo is `owner/name`, so neither can be mistaken for the word), `repo` matched as `sameRepo`
 * does. The counts and the figures follow the repo and never the outcome, which would only zero them. An age of exactly the window is inside it.
 */
export function logView({
  entries,
  needs,
  repo,
  outcome,
  shown,
  seenSeq,
  now
}: {
  entries: PrMergeLogEntry[];
  needs: PrMergeNeed[];
  repo: string;
  outcome: 'all' | PrMergeOutcome;
  shown: number;
  /** Entries numbered above this are new; `null` draws none as new. */
  seenSeq: number | null;
  now: number;
}): MergeLogView {
  const ofRepo = <T extends { repo: string }>(all: T[]): T[] => (repo === 'all' ? all : all.filter((x) => sameRepo(x.repo, repo)));
  const inRepo = ofRepo(entries);
  const hit = outcome === 'all' ? inRepo : inRepo.filter((e) => e.outcome === outcome);
  const page = hit.slice(0, shown);
  const isNew = (e: PrMergeLogEntry): boolean => seenSeq !== null && e.seq > seenSeq;
  const countsOf = (list: PrMergeLogEntry[]): MergeLogView['counts'] => {
    const count = (o: PrMergeOutcome): number => list.filter((e) => e.outcome === o).length;
    return { all: list.length, 'needs you': count('needs you'), merged: count('merged'), updated: count('updated'), 'not read': count('not read') };
  };
  const within = (o: PrMergeOutcome, ms: number): number => inRepo.filter((e) => e.outcome === o && now - Date.parse(e.at) <= ms).length;
  const tally = (ms: number) => ({ merged: within('merged', ms), updated: within('updated', ms) });
  const waiting = ofRepo(needs);
  return {
    fresh: page.filter(isNew),
    earlier: page.filter((e) => !isNew(e)),
    counts: countsOf(inRepo),
    most: countsOf(entries),
    stats: {
      needs: { count: waiting.length, longest: [...waiting].sort((a, b) => Date.parse(a.since) - Date.parse(b.since))[0] ?? null },
      day: tally(DAY_MS),
      week: tally(7 * DAY_MS)
    },
    total: hit.length
  };
}
