import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { writeJsonAtomic } from '../atomic-write.util';
import { PR_MERGE_DEFAULTS, PR_MERGE_LIMIT, PR_MERGE_QUIET, PR_MERGE_STUCK } from '../../../shared/types';
import type {
  PrMergeConfig,
  PrMergeConfigKey,
  PrMergeLastRun,
  PrMergeLogEntry,
  PrMergeNeed,
  PrMergeOutcome,
  PrMergeScheduled
} from '../../../shared/types';

/**
 * pr-merge.util.ts — the three files of the PR merge job, as this server sees them.
 *
 * `~/.backlog-manager/settings/pr-merge.json` is the rules: this server is its ONE writer and `skills/pr-resolve/tools/pr-merge.mjs` reads it. The reader
 * here is a copy of `readSettings` in `pr-merge-lib.mjs`, because the server may not import from `skills/` and a skill's `tools/` may not import from here;
 * `test/guards/pr-merge-twin.test.ts` runs both over the same files, so change them together. It sits under `settings/` because that is the one directory of
 * `~/.backlog-manager` the container mounts read-write.
 *
 * `pr-merge/state.json` and `pr-merge/log.jsonl` are the other way round: the script writes them and this server only ever READS them. It never repairs,
 * renames or rewrites either, which is also what the `:ro` mount would refuse.
 *
 * Every path is read per call and nothing is cached: a run writes at any moment.
 */

/** `settings/pr-merge.json`, or `BM_PR_MERGE_FILE` when set. */
export function prMergeFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_PR_MERGE_FILE || join(homedir(), '.backlog-manager', 'settings', 'pr-merge.json');
}

/** `~/.backlog-manager/pr-merge/`, or `BM_PR_MERGE_HOME` when set. */
export function prMergeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_PR_MERGE_HOME || join(homedir(), '.backlog-manager', 'pr-merge');
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// A listed name goes into an API path, so `.` and `..` are no repository names. An owner may hold `_`: GitHub's managed accounts do (`name_corp`).
const REPO = /^[A-Za-z0-9_-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

/** Whether `name` is an `owner/name` the job may put into an API path. */
export const isPrMergeRepoName = (name: unknown): name is string => typeof name === 'string' && REPO.test(name);

/** Each repo once, as first spelled: GitHub ignores case in a name, so two spellings are one repo, and one run over it. */
export function uniqueRepos(repos: string[]): string[] {
  const byName = new Map<string, string>();
  for (const repo of repos) if (!byName.has(repo.toLowerCase())) byName.set(repo.toLowerCase(), repo);
  return [...byName.values()];
}

/** Each key's allowed values: what the reader takes from the file, and what a POST may set (`repos` is sifted further by each). */
export const PR_MERGE_VALID: Record<PrMergeConfigKey, (v: unknown) => boolean> = {
  enabled: (v) => typeof v === 'boolean',
  repos: Array.isArray,
  mergeUnstarted: (v) => typeof v === 'boolean',
  quietMinutes: (v) => PR_MERGE_QUIET.includes(v as number),
  limit: (v) => Number.isInteger(v) && (v as number) >= PR_MERGE_LIMIT.min && (v as number) <= PR_MERGE_LIMIT.max,
  stuckHours: (v) => PR_MERGE_STUCK.includes(v as number)
};

export interface PrMergeFileRead {
  source: 'default' | 'file' | 'unreadable';
  config: PrMergeConfig;
  error?: string;
}

const defaults = (): PrMergeConfig => ({ ...PR_MERGE_DEFAULTS, repos: [] });

/** Never throws. No file is the defaults; anything else that is not a JSON object is `unreadable`, with the defaults (so off) and why. A value outside its
 *  set is a hand edit: that key reads its default and the others stand. */
export function readPrMergeFile(file: string = prMergeFile()): PrMergeFileRead {
  const unreadable = (error: string): PrMergeFileRead => ({ source: 'unreadable', config: defaults(), error });
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { source: 'default', config: defaults() } : unreadable(reasonOf(e));
  }
  if (!isObject(parsed)) return unreadable('not a JSON object');
  const config = defaults();
  for (const [key, valid] of Object.entries(PR_MERGE_VALID)) {
    if (valid(parsed[key])) (config as unknown as Record<string, unknown>)[key] = parsed[key];
  }
  config.repos = uniqueRepos(config.repos.filter(isPrMergeRepoName));
  return { source: 'file', config };
}

/** The one write of the settings file. The caller has read it and refused an unreadable one. */
export function writePrMergeFile(config: PrMergeConfig, file: string = prMergeFile()): void {
  writeJsonAtomic(file, config);
}

// The text of a file under the home: `null` when there is none, and a thrown reason for a file that is there and cannot be read.
function slurp(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new Error(`${file}: ${reasonOf(e)}`);
  }
}

export interface PrMergeStateRead {
  lastRun: PrMergeLastRun | null;
  scheduled: PrMergeScheduled | null;
  needs: PrMergeNeed[];
}

/** What the board takes from `state.json`; the script keeps more there, which is its own business. A part damaged by hand reads as absent, as the script
 *  reads it. Throws `<file>: <reason>` for a file that cannot be read or is no JSON object. */
export function readPrMergeState(home: string = prMergeHome()): PrMergeStateRead {
  const file = join(home, 'state.json');
  const body = slurp(file);
  if (body === null) return { lastRun: null, scheduled: null, needs: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (e) {
    throw new Error(`${file}: ${reasonOf(e)}`);
  }
  if (!isObject(raw)) throw new Error(`${file}: not a JSON object`);
  const { lastRun, scheduled, needs } = raw;
  return {
    lastRun: isObject(lastRun) && isTime(lastRun.at) && Number.isInteger(lastRun.repos) ? { at: lastRun.at, repos: lastRun.repos as number } : null,
    scheduled:
      isObject(scheduled) && isTime(scheduled.at) && Number.isInteger(scheduled.everyMinutes)
        ? { at: scheduled.at, everyMinutes: scheduled.everyMinutes as number }
        : null,
    needs: (Array.isArray(needs) ? needs : []).flatMap((n) =>
      isObject(n) && typeof n.repo === 'string' && Number.isSafeInteger(n.number) && isTime(n.since)
        ? [{ repo: n.repo, number: n.number as number, title: text(n.title), reason: text(n.reason), since: n.since }]
        : []
    )
  };
}

// A record, so that an outcome added to the type and not here fails the typecheck.
const OUTCOMES: Record<PrMergeOutcome, true> = { merged: true, updated: true, 'needs you': true, 'not read': true };

// A line that does not parse, or that the board could not draw (no `seq`, time or known outcome), is no entry.
function logEntry(line: string): PrMergeLogEntry[] {
  let e: unknown;
  try {
    e = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObject(e) || !Number.isSafeInteger(e.seq) || !isTime(e.at) || !Object.hasOwn(OUTCOMES, e.outcome as string)) return [];
  return [
    {
      seq: e.seq as number,
      at: e.at,
      outcome: e.outcome as PrMergeOutcome,
      repo: text(e.repo),
      number: Number.isSafeInteger(e.number) ? (e.number as number) : null,
      title: text(e.title),
      reason: text(e.reason)
    }
  ];
}

/** The log, newest first. No log is `[]`; a log that is there and cannot be read throws `<file>: <reason>`: the script's `readLog` answers `[]` for both, and
 *  the board has to say which it is. */
export function readPrMergeLog(home: string = prMergeHome()): PrMergeLogEntry[] {
  const body = slurp(join(home, 'log.jsonl'));
  return body === null ? [] : body.split('\n').flatMap(logEntry).sort((a, b) => b.seq - a.seq);
}
