import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';

import { isFixLoopLimit, isMergeMode, isPrUrl, parseReviewConfig } from '../../../shared/agent';
import { FIX_LOOP_LIMIT_DEFAULT, RUN_STALE_MS } from '../../../shared/types';
import type { OrchestratorArchivePayload, OrchestratorArchiveRun, OrchestratorRun, OrchestratorRunsPayload, WatchdogConfig } from '../../../shared/types';
import { isFixLoops, isObject, isRunAssumption, isRunSessionUsage, isRunVerification, isString, readStageAt } from '../tracker/claim-state';
import { pauseRequestEffective, readPauseRequest, stopRequestEffective } from './pause-control.util';
import { StartingRunsService } from './starting-runs.service';
import { WatchdogStateService } from './watchdog-state.service';

/**
 * `$BM_ORCH_HOME` when set, else `~/.backlog-manager/orchestrator/` — must
 * resolve identically to orchestrate.mjs's own `orchHome()`
 * (skills/backlog-orchestrate/tools/orchestrate.mjs), because that tool is
 * the only writer of everything this service reads: a mismatch here would
 * have the board watching an empty directory while the CLI writes real runs
 * a few characters away. A plain exported function, not a value captured
 * once — see OrchestratorService.runs() below for why it is called fresh
 * on every request rather than resolved at construction.
 */
export function orchHome(): string {
  return process.env.BM_ORCH_HOME || join(homedir(), '.backlog-manager', 'orchestrator');
}

/** One run of the archive with where it came from (`archiveFiles`). */
export interface ArchiveFile {
  /** The project's directory under the state home: `encodeURIComponent(<absolute project path>)`. */
  dir: string;
  file: string;
  run: OrchestratorArchiveRun;
}

/**
 * Which entries directly under `orchHome()` are PROJECT DIRS — the directories only, by `withFileTypes`, never by name. A missing `root` still throws, so each
 * caller keeps its own empty-state `catch` exactly as it was.
 *
 * `orchHome()` stopped being a listing of project dirs alone in #628: the usage-hold files (`usage-hold.json`, `usage-hold-<account>.json`) live there — written by
 * orchestrate.mjs's `usageHoldPath()` (temp file plus rename, so a `.usage-hold.json.<pid>.….tmp` can sit there for a moment too), read by tick-hold.mjs and `usage-hold.util.ts`.
 * Read as a project dir, such a file is a `run.json` lookup under a FILE, which `runs()` reported as an unreadable run on every 5 s poll (#761). A name filter
 * ("skip `usage-hold.json`") would miss its temp file today and the next machine-wide file tomorrow; a directory filter cannot. A DIRECTORY without a
 * `run.json` still warns in `runs()` and `archive()`: that is a real oddity in a project dir, unlike a file a tool keeps here on purpose.
 *
 * The ONE implementation of "which entries are project dirs", read by `runs()`, `localRunIds()`, `archive()` and `archivedRun()`'s allowlist — for the
 * reason `archivedRunFiles` is the one implementation of "which entries are run files": two expressions that agree today are two chances to disagree later.
 */
function projectDirNames(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/**
 * `JSON.parse` alone only proves the file held *some* JSON value — a
 * truncated write, a hand-edit, or an unrelated file that happens to parse
 * (a bare `42`, `{}`) would otherwise be spread straight into the API
 * response as a fake run. This checks just enough fields to make every read
 * this service performs on the result safe (the two used for `fresh`, plus
 * the two that identify a run as a run at all), the same "enough to be safe
 * downstream, not a full schema" scope as RegistryService's
 * isRegistryProject.
 */
function isPlausibleRun(value: unknown): value is OrchestratorRun {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Partial<OrchestratorRun>;
  return (
    typeof r.runId === 'string' && typeof r.project === 'string' && typeof r.status === 'string' && typeof r.updatedAt === 'string' && Array.isArray(r.queue)
  );
}

/**
 * Totalises the run file's merge-shaped fields — `OrchestratorRun.mergeMode` /
 * `mergeModeEffective` / `mergeModeNote` (shared/types.ts §2.5 of the design)
 * and, since task-44, `base` — to the pre-feature behaviour, a plain merge to
 * `main` with no note, whenever the run file doesn't hold a value this reader
 * recognises. Two distinct
 * inputs collapse to that same default, deliberately not distinguished any
 * further:
 *
 *   1. The keys are simply absent. Every run.json on every machine predates
 *      this feature (it shipped after `orchestrate.mjs` had already been
 *      writing run files for a while), so this is not an edge case, it is
 *      the common case — every archived run this reader will ever see until
 *      the fleet ages out. `JSON.parse` hands back `undefined` for a key
 *      that was never written, and `isMergeMode`/`typeof … === 'string'`
 *      both correctly say no to `undefined`.
 *   2. The keys are present but hold something `isMergeMode` (shared/agent.ts)
 *      doesn't recognise, or `mergeModeNote` holds something other than a
 *      string — a hand-edited file, a future build's mode this server has
 *      never heard of, or plain corruption.
 *
 * This is the deliberate asymmetry with `POST /api/agents/orchestrate`'s
 * `resolveMergeMode` (orchestrate-args.service.ts), which 400s on the identical bad
 * string instead of defaulting it. There, the value is a caller's
 * *instruction* about to be acted on, and merging to `main` is the
 * irreversible direction (undoable afterwards only via `git revert -m 1`,
 * never `git reset --hard` — see CLAUDE.md's invariant on that), so a bad
 * value must be refused before it can select that outcome. Here, the value
 * is a *reading* of a file `orchestrate.mjs` already wrote describing a run
 * that has already happened; this service's whole contract (see the class
 * doc comment below, and `isPlausibleRun`/`readOneRun` above) is to degrade
 * a file it doesn't fully trust rather than throw, because refusing to
 * render history helps nobody and a single bad byte on disk must not 500 an
 * entire project's run list.
 *
 * Applied at the one site that hands a parsed run file back to a caller, through
 * `sanitizeRun` below — `parseOneRun()` further down in this file
 * (shared by `runs()`, `archive()` and `archivedRun()`) — rather than folded
 * into `isPlausibleRun` itself: that guard's job is "safe enough to read the
 * handful of fields this service touches directly," not "every field is
 * valid," and conflating the two would make a merge-mode typo reject an
 * otherwise-perfectly-good run the same way a missing `runId` does.
 *
 * `base` (task-44) is the fourth field and is here rather than in a reader of
 * its own for all three of the reasons above at once: it is absent from every
 * run file written before task-44, it is read at exactly these same sites, and
 * a run that has already happened is a reading to be degraded rather than an
 * instruction to be refused. Absent resolves to `'main'`, which is not a
 * guess — a run that predates the field could merge nowhere else, so this is a
 * statement of what those runs actually did. **This is the one place that
 * resolution happens**, which is what lets `OrchestratorRun.base` be declared
 * required and lets every consumer above this layer read it without its own
 * `?? 'main'`; see that field's own comment for why a fifth reader
 * re-implementing the default is the failure this prevents.
 *
 * `prTarget` and `prUrl` (spec P4/P5) are the fifth and sixth, for the same three reasons: absent from every run file written before `pr` mode, read at
 * exactly these sites, and a reading of a run that already happened. Absent resolves to `null`, which is a statement of fact, not a guess — no earlier run
 * opened a pull request. `prTarget` is any non-empty string, taken verbatim for `base`'s historical-reading reason. `prUrl` is held to the narrower
 * `isPrUrl`, because it is the one of the two that becomes an `href` on the client: a hand-edited or corrupt value is dropped to `null` rather than rendered.
 *
 * Note the narrower check `base` gets: any non-string degrades, but a string
 * is taken **verbatim**, with no attempt to confirm the branch still exists.
 * That is deliberate and is the same historical-reading argument one paragraph
 * up — the branch a finished run merged into may well have been deleted since,
 * and a run list that hid such a run, or rewrote its base to `main`, would be
 * lying about where that work actually landed. Validating a base against the
 * repository is `POST /api/agents/orchestrate`'s job, on the way in, where the
 * value is still an instruction (`resolveBase`, orchestrate-args.service.ts).
 *
 * `reviewConfig` is the seventh and the one that degrades by ABSENCE rather than to a value: the type declares it optional and absent already renders as
 * "Reviewer: default", so a record `parseReviewConfig` refuses is removed instead of replaced. Held to the same strict parser the launch route uses, because
 * `reviewerLabel` names its members on the client and a half-written record would read as a reviewer nobody chose. A valid one is kept as the parser's
 * normalised copy, so no stray key in the file rides along.
 *
 * `fixLoopLimit` is the eighth, and resolves the way `base` does: absent from every run file written before the setting existed, and `FIX_LOOP_LIMIT_DEFAULT`
 * is a statement of fact about those runs, which all stopped at two. A value no `init` writes gets the same answer. Resolved HERE so that a local run always
 * carries a limit and the client reads an absent one as a single thing, a run on another machine.
 */
function sanitizeMergeFields(run: OrchestratorRun): OrchestratorRun {
  const { reviewConfig, ...rest } = run;
  const parsed = reviewConfig === undefined ? null : parseReviewConfig(reviewConfig);
  return {
    ...rest,
    ...(parsed?.ok ? { reviewConfig: parsed.config } : {}),
    mergeMode: isMergeMode(run.mergeMode) ? run.mergeMode : 'merge',
    mergeModeEffective: isMergeMode(run.mergeModeEffective) ? run.mergeModeEffective : 'merge',
    mergeModeNote: typeof run.mergeModeNote === 'string' ? run.mergeModeNote : null,
    base: typeof run.base === 'string' && run.base !== '' ? run.base : 'main',
    prTarget: typeof run.prTarget === 'string' && run.prTarget !== '' ? run.prTarget : null,
    prUrl: isPrUrl(run.prUrl) ? run.prUrl : null,
    fixLoopLimit: isFixLoopLimit(run.fixLoopLimit) ? run.fixLoopLimit : FIX_LOOP_LIMIT_DEFAULT
  };
}

/**
 * The queue's half of the same degrade-don't-throw reading (#349, #885). `isPlausibleRun` checks only that `queue` is an array, so a hand-edited run file, or
 * one written before a field existed, could hand a reader an item short of a field it dereferences: `toArchiveEntry` threw on a missing `verification`, a 500
 * for the whole Archive page, and in the browser `run-stats.ts` walks `stageAt` with `Object.entries`, `RunDetail` reads `questions.length` and `run-detail.ts`
 * sums `fixLoops` — one bad item there took every other run off the page. Repaired here rather than in those readers, so each of them is covered and none needs
 * a check of its own.
 *
 * Every item that leaves this service is an object with a text `id` and a text `stage`; one without either is dropped, because no row can be keyed or placed
 * without them. A stage NAME this build does not know stays: the page prints it as a word without a tone, and hiding a newer driver's item would lose more.
 * A missing `title` is the `id`, a missing `stageAt`, `verification` or `questions` is empty, a missing `fixLoops` is 0, and a malformed member of any of them
 * is dropped alone.
 *
 * `usage`, `assumptions`, `branch` and `sessionId` are repaired only when PRESENT. Absent stays absent: a missing `usage` means the run predates cost
 * recording, and `[]` would say it had been measured; the other three are read through `??`. Present and malformed is what threw: `foldUsage` reads each
 * entry's `costUsd` for every row of the list, so one `null` in one item's `usage` took the whole section down and one `{}` made the run's cost `NaN`; the
 * opened run prints both halves of an assumption, and `branch` inside its merge command, where an object is a React crash. An array keeps the members that pass
 * the predicate the remote path holds a claim comment to; any other malformed value leaves the key absent, which is what each reader already takes for "not
 * recorded".
 *
 * The rest of an item (`pid`, `worktree`, `permissionMode`, `note`, `claim`, `claimBilled`) passes through as it is, because no page prints or walks it.
 * `test/orchestrator/orchestrator-archive.test.ts` removes each field in turn and states its answer, and `test/runs/runs-view.test.tsx` draws the page with
 * each one malformed. Not folded into `isPlausibleRun` for the reason above: one bad queue item must not hide the whole run.
 */
function sanitizeQueue(run: OrchestratorRun): OrchestratorRun {
  const queue: unknown[] = run.queue;
  return {
    ...run,
    queue: queue
      .filter((item): item is OrchestratorRun['queue'][number] => isObject(item) && isString(item.id) && isString(item.stage))
      .map((item) => ({
        ...withoutMalformedOptionals(item),
        title: isString(item.title) ? item.title : item.id,
        fixLoops: isFixLoops(item.fixLoops) ? item.fixLoops : 0,
        stageAt: readStageAt(item.stageAt),
        verification: Array.isArray(item.verification) ? item.verification.filter(isRunVerification) : [],
        questions: Array.isArray(item.questions) ? item.questions.filter(isString) : []
      }))
  };
}

/** The present-only half of `sanitizeQueue`. Assigned in place on a copy, never rebuilt from parts, so a healthy item keeps its keys in the file's order. */
function withoutMalformedOptionals(item: OrchestratorRun['queue'][number]): OrchestratorRun['queue'][number] {
  const out: Record<string, unknown> = { ...item };
  for (const [key, isMember] of [['usage', isRunSessionUsage], ['assumptions', isRunAssumption]] as const) {
    const value = out[key];
    if (Array.isArray(value)) out[key] = value.filter(isMember);
    else delete out[key];
  }
  for (const key of ['branch', 'sessionId'] as const) {
    if (out[key] !== null && !isString(out[key])) delete out[key];
  }
  return out as unknown as OrchestratorRun['queue'][number];
}

/** What an attention entry says when its own text cannot be read. A statement about the file and nothing more: the reason is lost, so none is given. */
const NO_ATTENTION_DETAIL = 'no readable detail in the run file';

/**
 * `attention`, held to the same rule (#885): the Runs list and the detail sheet both read `attention.length` and then print each entry's three texts, so a run
 * without the array has none, and an entry without a text `id` or `kind` is dropped, because it names nothing a person could look at.
 *
 * An entry short only of its `detail` STAYS, with `NO_ATTENTION_DETAIL` in its place. The item's stage does not always repeat what the entry says: `abort`
 * files a `parked` entry about an item it leaves staged `dispatched` or `branched`, so dropping it would leave nothing on the page saying a person is wanted.
 * `kind` is any text, not one of the three known kinds, for the reason an unknown stage stays above.
 */
function sanitizeAttention(run: OrchestratorRun): OrchestratorRun {
  const attention: unknown = run.attention;
  return {
    ...run,
    attention: Array.isArray(attention)
      ? attention
          .filter((a): a is OrchestratorRun['attention'][number] => isObject(a) && isString(a.id) && isString(a.kind))
          .map((a) => (isString(a.detail) ? a : { ...a, detail: NO_ATTENTION_DETAIL }))
      : []
  };
}

/**
 * The two stamps `isPlausibleRun` does not ask for. Absent, every reader copes: an unparseable `startedAt` sorts last and draws no clock, and most runs have no
 * `unpausedAt`. But `Date.parse` converts an object to text first, and throws on one that will not convert (`{"toString": 1}`), so a stamp that is not text is
 * removed and reads as absent (#885).
 */
function sanitizeStamps(run: OrchestratorRun): OrchestratorRun {
  const out: Record<string, unknown> = { ...run };
  for (const key of ['startedAt', 'unpausedAt'] as const) if (!isString(out[key])) delete out[key];
  return out as unknown as OrchestratorRun;
}

/** The one repair every parsed run file goes through before a caller sees it. */
function sanitizeRun(run: OrchestratorRun): OrchestratorRun {
  return sanitizeAttention(sanitizeQueue(sanitizeMergeFields(sanitizeStamps(run))));
}

/**
 * `run-YYYYMMDD-HHMMSS`, optionally suffixed `-<n>` for a same-second
 * collision — the exact shape `archiveStem` (orchestrate.mjs) mints, and
 * `archivedRun()` below's first guard. Tested before anything else touches
 * the filesystem: the threat this exists to name is traversal
 * (`../../etc/passwd`-shaped input), and the only way to be sure a
 * traversal-shaped runId never reaches `path.join` is to reject it before
 * the first join, not to join first and hope the result stays inside a
 * directory this service intended.
 */
const RUN_ID_RE = /^run-\d{8}-\d{6}(-\d+)?$/;

/**
 * Which entries under one project's `runs/` folder are actually RUN FILES —
 * `[]` when the folder doesn't exist yet (no run for this project has ever
 * been superseded by a later `init` — see orchestrate.mjs's own archiving
 * comment on cmdInit).
 *
 * The `.json` filter is load-bearing, not defensive tidiness: since task-31,
 * `init` archives a superseded run's SIDECAR directories (`logs/`,
 * `reviews/`, `verify/`, `questions/`, and whatever else a driver invented)
 * alongside its run file, as `runs/<stem>/` beside `runs/<stem>.json`. So
 * `runs/` is a mixed listing, and every non-`.json` entry in it is one run's
 * archived evidence — never a run of its own. Do not "simplify" this filter
 * away: without it every archived run is counted twice by `countPastRuns`
 * (the number RunDrawer prints as "<n> past runs") and read twice by
 * `archive()`, whose second read hands a directory to `readFileSync` and
 * logs an EISDIR warning per archived run per request.
 *
 * ONE implementation read by both callers, for the reason `isStale` and
 * `leavesBoard` are one: two expressions that merely agree today are two
 * chances to disagree later.
 */
/** The run id at the front of an archived run file's name — see `localRunIds`. */
const ARCHIVED_RUN_ID = /^(run-\d{8}-\d{6})(?:-\d+)?\.json$/;

function archivedRunFiles(runsDir: string): string[] {
  try {
    return readdirSync(runsDir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
}

/** Run-file count for one project's archived-runs folder — `pastRuns` on the
 *  live payload, and nothing more than `archivedRunFiles`' length. */
function countPastRuns(runsDir: string): number {
  return archivedRunFiles(runsDir).length;
}

/** How every warning names a run file: `<file> for "<project directory name>"`. The one spelling, because `RunFileWarnings` compares it. */
function runFileLabel(file: string, name: string): string {
  return `${file} for "${name}"`;
}

/**
 * Which run files are known to be bad, so each is logged when it goes bad and not on every read (#934): the board polls `runs()` every 5 s, and one bad
 * `run.json` was a line per poll for as long as it stayed. `GitlabPollerService.logOnce`'s rule — a new or changed message is news — plus the clearing: a file
 * that reads well, or a project directory that is gone, leaves the map, so the same fault coming back is news again. One instance per service, shared by all
 * three readers, so one bad file is one line whichever of them meets it first.
 */
class RunFileWarnings {
  private readonly last = new Map<string, string>();

  bad(label: string, message: string): void {
    if (this.last.get(label) === message) return;
    this.last.set(label, message);
    console.warn(`orchestrator: ${label} ${message}`);
  }

  good(label: string): void {
    this.last.delete(label);
  }

  /** Forgets every file of a project directory `names` does not list. */
  keepProjects(names: string[]): void {
    for (const label of this.last.keys()) if (!names.some((name) => label.endsWith(runFileLabel('', name)))) this.last.delete(label);
  }
}

/**
 * Parses and validates one run file at `path`, skip-and-warn on failure —
 * `runs()` reads each project's `run.json` through it, and `archive()`
 * (below) performs the same read, asynchronously, twice per
 * project: once for `run.json`, once per `runs/*.json` sibling. `label` is
 * folded into the warning so a skipped archived file names itself
 * (`runs/run-20260831-211011.json for "…"`) rather than borrowing
 * `run.json`'s own wording for a file that isn't `run.json`.
 *
 * `expectMiss` (default false) exists for one more caller: `archivedRun()`'s
 * speculative probe of `runs/<runId>.json` (below) tries that exact path
 * before knowing whether an archived file with that name exists at all — for
 * a request naming the *current* run (arguably the most common shape a
 * request takes), it never will, and that miss is not a problem to report,
 * just the probe finding out "no, check run.json instead." Passing
 * `expectMiss: true` keeps THAT ONE outcome — the file genuinely absent,
 * `ENOENT` — silent. Every other way this function can fail still warns
 * (once, `RunFileWarnings`), `expectMiss` or not: a permission error, truncated
 * JSON, a file that parses but isn't shaped like a run. Those are facts
 * about a file that exists and is broken, which is a different situation
 * from a file that was never there to begin with, and only the caller
 * making a speculative "does this exist" probe knows to read an absence as
 * the harmless answer to its own question rather than as a problem.
 */
function readOneRun(path: string, label: string, warnings: RunFileWarnings, expectMiss = false): OrchestratorRun | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    return unreadableRun(e, label, warnings, expectMiss);
  }
  return parseOneRun(text, label, warnings);
}

/**
 * `readOneRun` for `archive()`, the one caller that reads every run file ever archived: the same answers and warnings, but the file read yields the event
 * loop. The archive grows with every run and nothing prunes run files (only sidecar directories, `pruneArchivedSidecars`), so a synchronous read of all of
 * them — 288 files, ~2.8 MB on one machine — held every other request, the 5 s runs poll included, for as long as it took. `run.json` goes through here on
 * every request; an archived `runs/*.json` only when `archive()`'s `(mtimeMs, size)` memo misses (`OrchestratorService.archiveMemo`, #761).
 */
async function readOneRunAsync(path: string, label: string, warnings: RunFileWarnings): Promise<OrchestratorRun | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (e) {
    return unreadableRun(e, label, warnings, false);
  }
  return parseOneRun(text, label, warnings);
}

function parseOneRun(text: string, label: string, warnings: RunFileWarnings): OrchestratorRun | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return unreadableRun(e, label, warnings, false);
  }
  if (!isPlausibleRun(parsed)) {
    warnings.bad(label, 'parsed but is not a run, skipping');
    return null;
  }
  warnings.good(label);
  return sanitizeRun(parsed);
}

/** A run file that could not be read or did not parse: `null`, with a warning unless it is the absence an `expectMiss` caller asked about. */
function unreadableRun(e: unknown, label: string, warnings: RunFileWarnings, expectMiss: boolean): null {
  // `.code`, not `e instanceof Error`: a plain property read survives
  // across the realm boundary Jest's node test environment puts between a
  // built-in fs error (constructed in Node's own realm) and this module's
  // `Error` global (rebound inside the test VM context) — `instanceof`
  // does not, so it silently evaluates false here for every fs error, the
  // same reason the fallback branch below (`String(e)`, not `e.message`)
  // already fires in this suite's own warning output. Guarding with
  // `typeof e === 'object'` first, not just casting straight to
  // ErrnoException, is what keeps this safe for the JSON.parse branch too:
  // a SyntaxError has no `.code` at all, so `code === 'ENOENT'` is simply
  // false for it rather than throwing on a read from `null`/`undefined`.
  const code = typeof e === 'object' && e !== null ? (e as NodeJS.ErrnoException).code : undefined;
  const isExpectedMiss = expectMiss && code === 'ENOENT';
  if (!isExpectedMiss) {
    // Covers both "not valid JSON" and "doesn't exist at all" (a missing
    // run.json reads as ENOENT here, same as runs() treats it) — a project
    // dir that only ever has runs/ and no current run.json is a legitimate
    // shape (a crashed-then-cleaned run), so this is skip-and-warn, not a
    // reason to fail the whole payload.
    const message = e instanceof Error ? e.message : String(e);
    warnings.bad(label, `is unreadable or not valid JSON, skipping (${message})`);
  }
  return null;
}

/**
 * Builds a new `OrchestratorArchiveRun` from a parsed run rather than
 * mutating the parsed object in place — `run` may still be aliased to
 * nothing else today, but the whole point of building fresh objects at
 * every level (the run, its queue array, each item, each verification
 * entry) is that `archive()` never has to reason about aliasing as this
 * shape picks up more differences from `OrchestratorRun` later. Today the
 * only difference is verification tails stripped to `{cmd, ok}` (see
 * `VerificationSummary`'s doc comment in shared/types.ts for why) plus the
 * `current` flag this function is also responsible for stamping.
 */
function toArchiveEntry(run: OrchestratorRun, current: boolean): OrchestratorArchiveRun {
  return {
    ...run,
    queue: run.queue.map((item) => ({
      ...item,
      verification: item.verification.map(({ cmd, ok }) => ({ cmd, ok }))
    })),
    current
  };
}

/**
 * Read-only view of the orchestrator's run-state directory
 * (~/.backlog-manager/orchestrator/, or $BM_ORCH_HOME) — the same role
 * RegistryService (server/src/registry/registry.service.ts) plays for
 * ~/.backlog-manager/registry.json, pointed at a different tree: written
 * only by skills/backlog-orchestrate/tools/orchestrate.mjs, never by this
 * process, and read fresh on every call rather than cached. A running
 * orchestrate.mjs process re-stamps run.json on every heartbeat, and the
 * whole point of this endpoint is to let the board watch that happen live —
 * a cache here would show a run frozen at whatever moment the server last
 * happened to read it. The one memo is `archiveMemo`, over ARCHIVED run
 * files that nothing writes after their rename, and never over `run.json`.
 *
 * Unlike ItemsService, this service takes no RegistryModule dependency: a
 * run's project identity lives entirely inside its own run.json (`project`,
 * the same absolute path RegistryProject.path would carry), so there is
 * nothing to cross-reference — this service only ever walks orchHome()'s
 * own subdirectories, one per project that has ever had a run.
 *
 * `WatchdogStateService` is injected for exactly one read, inside `runs()`
 * below: `annotate()`, called once per run this loop already parsed, to
 * decide whether that run's payload entry gains a `watchdog` field at all.
 * That read is the only thing `WatchdogStateService` does here — `runs()`
 * stays otherwise unchanged, and in particular stays a PURE read with no
 * side effects of its own. The one side effect this feature adds —
 * `WatchdogStateService.observe()`, which can arm the sweeper — is
 * deliberately NOT called from here; it happens in
 * `OrchestratorController.runs()`, after this method has already returned
 * a finished payload, because a payload builder that also decides who else
 * gets notified stops being a function you can reason about as "just
 * builds the response" — see that method's own comment for the rest of the
 * reasoning.
 *
 * `StartingRunsService` (task-14) is injected for the same reason and split
 * along that same seam: `runs()` calls its PURE `list()` to fill the
 * payload's `starting` array, and the mutating counterpart (`sweep()`) is
 * called from the controller afterwards. It is not a cache of anything on
 * disk — it answers a question no run file can, namely "did this process
 * spawn a session that has not written its run file yet" — see that
 * service's own class comment.
 *
 * One amendment to "this service only ever walks orchHome()" above (task-17):
 * `runs()` also reads this process's OWN pause-request file
 * (`pause-control.util.ts`) to derive each entry's `pauseRequested`. That is
 * not a second reader of the tool's state — the control file is written by
 * this server and read by the tool, the one file in the system travelling
 * that direction — so the single-writer relationship this class is built
 * around is untouched: `orchestrate.mjs` still owns every byte of every
 * `run.json` this service reads.
 */
@Injectable()
export class OrchestratorService {
  /**
   * `archive()`'s parse memo for ARCHIVED run files only, keyed by absolute path, each entry valid while the file's `(mtimeMs, size)` still match (#761).
   * The class comment's "read fresh, never cached" is about `run.json`, which `orchestrate.mjs` re-stamps on every heartbeat, and `run.json` never enters
   * this map. An archived `runs/<stem>.json` is written once, by `cmdInit`'s rename (`archiveStem`), and nothing writes it again — and the memo `stat`s it
   * on every request anyway, so a file replaced by hand is re-read. Only a successful parse is stored, so a corrupt file is read again on every request (and logged once, `warnings`);
   * `entry` is the tail-stripped `toArchiveEntry(run, false)`, so the memo holds no test output; and every key the latest `archive()` did not list is
   * pruned at its end, so the map never outgrows the archive on disk. `archivedRun()` and `localRunIds()` never read it.
   */
  private readonly archiveMemo = new Map<string, { mtimeMs: number; size: number; entry: OrchestratorArchiveRun }>();

  /** One line per bad run file across `runs()`, `archive()` and `archivedRun()` — see `RunFileWarnings`. It changes what is logged, never what is returned. */
  private readonly warnings = new RunFileWarnings();

  constructor(
    private readonly watchdogState: WatchdogStateService,
    private readonly starting: StartingRunsService
  ) {}

  /**
   * The path of this project's `run.json` when it is one `orchestrate.mjs init` would refuse although no reader here can show it as a run, or `null` (#1027).
   * `runs()` skips such a file, which is right for a list and wrong for a launch: `init` answers a file it cannot read or parse with exit 1, ANY file that
   * says `running` with exit 4, whatever else is in it, and one with no `runId` to archive it under (`{}`, `[]`, `null`) with exit 1. The same questions here,
   * so only a file `init` would archive and start over stays `null`.
   * Looked up by directory, as `init` does, and never by a `project` field a damaged file may not have. Ask only after the live and the crashed run are ruled out.
   */
  damagedRunFile(project: string): string | null {
    const file = join(orchHome(), encodeURIComponent(project), 'run.json');
    if (!existsSync(file)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      const archivable = isObject(parsed) && parsed.status !== 'running' && isString(parsed.runId) && parsed.runId !== '';
      return archivable ? null : file;
    } catch {
      return file;
    }
  }

  /**
   * `watchdogConfig` is the one read of the watchdog's settings the runs ROUTE made for this request (Mongo, so asynchronous — this method stays synchronous
   * for its many internal callers). `null`, the default, is "none": the route's read failed, or the caller (the lock checks, `resume()`, the sweep) has no use
   * for the watchdog strip. Either way a crashed run simply carries no `watchdog` field.
   */
  runs(watchdogConfig: WatchdogConfig | null = null): OrchestratorRunsPayload {
    const root = orchHome();
    let entries: string[];
    try {
      entries = projectDirNames(root);
    } catch {
      // No orchestrator state directory at all — nothing has ever run here.
      // Not an error: the board's "no runs yet" empty state, the same
      // spirit as RegistryService returning { projects: [] } for a missing
      // registry file rather than a 500.
      //
      // `starting` still has to be filled here, and this is the MOST
      // important of the two return paths to get right rather than an
      // afterthought: a project whose very first orchestrator run is the one
      // starting right now has no state directory at all yet, so this catch
      // is the exact shape a first-ever run takes. `[]` as the real runs,
      // because there genuinely are none — which also means rule 1 cannot
      // match and only the RUN_STALE_MS rule can retire an entry here.
      this.warnings.keepProjects([]);
      return { runs: [], starting: this.starting.list([]), remote: [], remoteStarting: [], usageHold: null };
    }

    this.warnings.keepProjects(entries);
    const runs: OrchestratorRunsPayload['runs'] = [];
    for (const name of entries) {
      const dir = join(root, name);
      // Missing run.json (a stray non-project entry), unreadable, not valid
      // JSON at all, or not a run — skip this one project rather than fail
      // the whole payload. A board showing three runs out of four beats one
      // showing none because a single file on disk is mid-write or
      // hand-edited.
      const run = readOneRun(join(dir, 'run.json'), runFileLabel('run.json', name), this.warnings);
      if (run === null) continue;

      const fresh = run.status === 'running' && Date.now() - Date.parse(run.updatedAt) < RUN_STALE_MS;
      const pastRuns = countPastRuns(join(dir, 'runs'));
      // `annotate()` returns undefined for every run but the crashed one
      // (status === 'running' && !fresh) — spread it in conditionally so a
      // fresh or finished run's payload entry carries no `watchdog` key at
      // all, rather than a `watchdog: undefined` a naive `{ ...run, fresh,
      // pastRuns, watchdog }` would produce. Key ABSENCE is the contract
      // OrchestratorRunsPayload's own doc comment describes ("this run has
      // never crashed"), and JSON.stringify would in fact drop an
      // undefined-valued key too — but this repo's own tests assert on `in`/
      // `toHaveProperty`, which a value-only distinction can't satisfy
      // before serialisation, and correctness here shouldn't depend on this
      // object happening to cross a JSON boundary before anyone inspects it.
      const watchdog = this.watchdogState.annotate({ ...run, fresh }, watchdogConfig);
      // task-17: derived per request from this process's OWN control file,
      // never from anything the run file says — the run has no idea a request
      // exists until it next reaches a dispatch gate. Same posture as `fresh`
      // above: computed once here so every client isn't re-implementing the
      // predicate against its own clock and its own copy of the rules.
      //
      // bug-39: ONE control-file read, two verdicts. Two reads would be two
      // answers to one question with a window between them, and the two
      // predicates are disjoint over the same bytes — so a single read is
      // also the only way `pauseRequested` and `stopRequested` can never
      // both be true for one file.
      const control = readPauseRequest(run.project);
      const pauseRequested = pauseRequestEffective(control, run);
      const stopRequested = stopRequestEffective(control, run);
      runs.push({ ...run, fresh, pastRuns, pauseRequested, stopRequested, ...(watchdog ? { watchdog } : {}) });
    }

    // `list`, the pure half — this method stays a pure read (see the class
    // comment). The prune that drops the entries this filter just hid lives
    // in OrchestratorController.runs(), beside watchdogState.observe(), and
    // nothing depends on it having run: `list` re-applies every eviction
    // rule on every call, so an unswept entry is filtered out here anyway.
    //
    // Filtered against `runs`, the real runs just read off disk, rather than
    // against `[]` — that argument IS eviction rule 1, and passing an empty
    // list would leave every placeholder alive until its RUN_STALE_MS
    // expiry, i.e. a card claiming a run is still starting for fifteen
    // minutes after it started.
    return { runs, starting: this.starting.list(runs), remote: [], remoteStarting: [], usageHold: null };
  }

  /**
   * Every run id this machine holds a run file for — each project's current
   * `run.json` and every archived `runs/*.json` — the set a derived remote run
   * is dropped against (task-48): a run this machine can read its own journal
   * of is never also drawn from its claims.
   *
   * The archived half is read off the FILE NAMES `archivedRunFiles` lists,
   * never by opening them: this runs on every `GET /api/orchestrator/runs`,
   * which polls, and an archive grows without bound. A name is `<stem>.json`
   * where `archiveStem` makes the stem the run id, or the run id plus `-<n>`
   * when that name was taken, so the id is the leading `RUN_ID_RE`-shaped part.
   */
  localRunIds(): Set<string> {
    const ids = new Set<string>();
    const root = orchHome();
    let entries: string[];
    try {
      entries = projectDirNames(root);
    } catch {
      return ids;
    }
    for (const name of entries) {
      const dir = join(root, name);
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
        const runId = (parsed as { runId?: unknown } | null)?.runId;
        if (typeof runId === 'string') ids.add(runId);
      } catch {
        // No current run, or an unreadable one — `runs()` already warns about
        // the latter; a second warning here would be noise.
      }
      for (const file of archivedRunFiles(join(dir, 'runs'))) {
        const id = ARCHIVED_RUN_ID.exec(file);
        if (id !== null) ids.add(id[1]);
      }
    }
    return ids;
  }

  /**
   * Every run this orchestrator state directory has ever recorded, across
   * every project — the archive view's (Task 4) data source. Where runs()
   * exists for the live board strip (one entry per project, `fresh`/
   * `pastRuns` annotated, tails intact because a live run's own detail is
   * what the drawer renders from directly), this exists for browsing
   * history: every project's `run.json` *and* every `runs/*.json` sibling,
   * flattened into one list with tails stripped so the payload's size
   * tracks run count rather than run count times average test-output size.
   *
   * Not paged, by decision (#934): the Runs page computes its totals over every run (`client/src/lib/run-stats.ts`), so a page would make those numbers wrong
   * or need a second route — revisit when the payload passes 10 MB.
   */
  async archive(): Promise<OrchestratorArchivePayload> {
    return { runs: (await this.archiveFiles()).map(({ run }) => run) };
  }

  /**
   * `archive()`'s runs, each with the file it was read from and its project's directory name. The resolve-parked reader needs both: two files can carry one run
   * id, a run's side files sit in a directory named after the FILE, and the directory name is the project's key whatever the file says of itself.
   */
  async archiveFiles(): Promise<ArchiveFile[]> {
    const root = orchHome();
    let entries: string[];
    try {
      entries = projectDirNames(root);
    } catch {
      // Same empty-state reasoning as runs(): no state directory at all
      // means nothing has ever run here, not an error. Nothing is listed,
      // so nothing in the memo survives either.
      this.archiveMemo.clear();
      this.warnings.keepProjects([]);
      return [];
    }
    this.warnings.keepProjects(entries);

    const runs: ArchiveFile[] = [];
    const listed = new Set<string>();
    for (const name of entries) {
      const dir = join(root, name);
      const projectRuns: ArchiveFile[] = [];

      // run.json — this project's current/latest run, if any. Absent is a
      // legitimate shape (a crashed-then-cleaned project dir with only
      // archived history left, or one whose only run never finished
      // writing this file) — readOneRun already skip-and-warns on it, so
      // there is nothing further to do here beyond checking for null.
      const currentFile = join(dir, 'run.json');
      const current = await readOneRunAsync(currentFile, runFileLabel('run.json', name), this.warnings);
      if (current) projectRuns.push({ dir: name, file: currentFile, run: toArchiveEntry(current, true) });

      // runs/ — every run this project has archived, one file per
      // superseded run. A project with only ever one run has no runs/ dir
      // at all, which is exactly as unremarkable as countPastRuns treats
      // it above: no warning, no entries, just an empty read. The listing
      // also holds each archived run's sidecar DIRECTORY since task-31,
      // which archivedRunFiles is what filters back out — see its comment.
      // Each file is parsed once per (mtimeMs, size) — see `archiveMemo`.
      // A failed stat is a miss: the read below then reports the file.
      for (const file of archivedRunFiles(join(dir, 'runs'))) {
        const path = join(dir, 'runs', file);
        listed.add(path);
        const st = await stat(path).catch(() => null);
        const memo = this.archiveMemo.get(path);
        if (st && memo && memo.mtimeMs === st.mtimeMs && memo.size === st.size) {
          projectRuns.push({ dir: name, file: path, run: memo.entry });
          continue;
        }
        const archived = await readOneRunAsync(path, runFileLabel(`runs/${file}`, name), this.warnings);
        if (!archived) {
          // Never memo a failure, nor keep an earlier success for a file
          // that now fails: it is read again on the next request.
          this.archiveMemo.delete(path);
          continue;
        }
        const entry = toArchiveEntry(archived, false);
        if (st) this.archiveMemo.set(path, { mtimeMs: st.mtimeMs, size: st.size, entry });
        else this.archiveMemo.delete(path);
        projectRuns.push({ dir: name, file: path, run: entry });
      }

      // Newest first within this project. Plain string comparison is
      // correct here, not just convenient: a runId embeds a second-
      // precision timestamp (run-YYYYMMDD-HHMMSS), and a `-2` collision
      // suffix sorts after its unsuffixed base under '<' the same way
      // "abc" sorts before "abcd" — the suffixed run was archived later,
      // so descending order correctly puts it first. Projects themselves
      // are appended in readdirSync order rather than interleaved; the
      // client re-sorts the flattened list globally (Task 4).
      projectRuns.sort(({ run: a }, { run: b }) => (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0));
      runs.push(...projectRuns);
    }

    // A file or project gone from disk leaves the memo with this request.
    for (const path of this.archiveMemo.keys()) if (!listed.has(path)) this.archiveMemo.delete(path);
    return runs;
  }

  /**
   * One run file, in full (tails included) and repaired like every run this
   * service hands out (`sanitizeRun`) — the detail pane's data source
   * (Task 2), the companion to archive() above: that method lists every run
   * with tails stripped so the payload scales with run count, this one
   * fetches a single run in full for the one entry a user actually opens.
   *
   * Two guards run in order before either `project` or `runId` — both
   * caller-supplied, both riding in as raw query-string values by the time
   * they reach the controller — is allowed anywhere near a filesystem path:
   *
   *   1. RUN_ID_RE above rejects anything not shaped like a run id, so a
   *      traversal or shell-metacharacter payload never survives to be
   *      joined into a path at all.
   *   2. `encodeURIComponent(project)` is checked for *string equality*
   *      against an entry `projectDirNames(orchHome())` actually returned — the
   *      same allowlist-by-listing shape server/src/items/allow.util.ts uses
   *      for item bodies. The raw `project` string is never path.joined
   *      first and then checked; it is only ever compared against names the
   *      filesystem already listed, so an unregistered path can't be probed
   *      into existing.
   *
   * Every failure below — bad runId shape, missing state dir, unregistered
   * project, no matching archived file AND no matching run.json — collapses
   * to the same `null`. The controller turns every one of those into an
   * identical 404: GET /api/items/body's own stance, that the caller has no
   * business learning which check failed.
   */
  archivedRun(project: string, runId: string): OrchestratorRun | null {
    if (!RUN_ID_RE.test(runId)) return null;

    const root = orchHome();
    let entries: string[];
    try {
      entries = projectDirNames(root);
    } catch {
      // Same empty-state reasoning as runs()/archive(): no state directory
      // at all means nothing has ever run here, which is indistinguishable
      // from "this project was never registered" as far as this guard cares.
      return null;
    }

    // Guard 2 itself: encodeURIComponent(project) is compared against the
    // listing, never joined into a path before this check runs. A raw
    // project string that happens to share a directory listing's *prefix*
    // (e.g. the registered path minus its last segment) fails this exact
    // string-equality test the same as one that shares nothing at all —
    // there is no startsWith here to fool.
    const encoded = encodeURIComponent(project);
    if (!entries.includes(encoded)) return null;

    const dir = join(root, encoded);

    // Archived first: an archived run's filename IS the claim (orchestrate.mjs
    // never writes runs/<runId>.json under any name but its own runId), so a
    // direct read needs no further check once it parses and passes
    // isPlausibleRun. `expectMiss: true` is what this call site is FOR —
    // this is exactly the speculative probe readOneRun's own doc comment
    // describes: "no archived file with this name" is the routine outcome
    // for any request naming the current run (it lives in run.json, never
    // in runs/), not an error worth a log line, so it stays quiet here and
    // falls through to run.json below. A corrupt or implausible file that
    // DOES exist under this name is still a real problem and still warns —
    // expectMiss only silences the "genuinely not there" ENOENT case.
    // No task-31 filter needed here, unlike archive()/countPastRuns above:
    // this probes the one exact path `runs/<runId>.json`, which a sibling
    // sidecar directory named `<runId>` can never answer to, and RUN_ID_RE
    // is unchanged.
    // Labelled by the DIRECTORY name, not `project`, so a file `runs()` or `archive()` already reported is not a second line here.
    const archived = readOneRun(join(dir, 'runs', `${runId}.json`), runFileLabel(`runs/${runId}.json`, encoded), this.warnings, true);
    if (archived) return archived;

    // Fall back to the current run — but only when ITS OWN runId field
    // matches what was requested. Unlike the archived file above, run.json's
    // filename says nothing about which run it holds (it is always literally
    // "run.json"), so this is the one branch where archivedRun has to check
    // content rather than trust a path's existence.
    const current = readOneRun(join(dir, 'run.json'), runFileLabel('run.json', encoded), this.warnings);
    if (current && current.runId === runId) return current;

    return null;
  }
}
