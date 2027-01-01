// The rules of the merge job (`pr-merge.mjs`): which pull requests it may touch, what it does with each, what it keeps between runs and when it tells a person.
// Every verdict and notification function here takes what the CLI read and the moment as arguments and does no I/O, so the suite can state each rule as one
// fixture. The file functions, at the end, take their paths as arguments and are synchronous.
//
// Self-contained by the same rule every skill's tools are (`.claude/rules/skills.md`): it imports nothing from another skill's `tools/`, from `server/` or
// from `shared/`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { writeAtomic } from './pr-resolve-lib.mjs';

const MINUTE_MS = 60 * 1000;
// Checks still running after this long are treated as stuck: nobody would find out about them otherwise.
const RUNNING_LIMIT_MS = 2 * 60 * 60 * 1000;

// Green is an allow-list, because here it merges: a word this file does not know is never read as a pass.
const RUN_PASSING = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);
// A finished rollup. `FAILURE` and `ERROR` over a passing list come from a run a rerun replaced, which GitHub keeps counting.
const ROLLUP_FINISHED = new Set(['SUCCESS', 'FAILURE', 'ERROR']);
// Only for GitHub's tallies, where the checks themselves cannot be listed.
const RUN_FAILING = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'CANCELLED', 'STALE']);
const STATUS_FAILING = new Set(['FAILURE', 'ERROR']);

// What is left of `mergeStateStatus` once the rows above it have spoken and the merge may be asked for. `UNSTABLE` is what a check that did not start leaves.
const MERGEABLE_STATES = new Set(['CLEAN', 'HAS_HOOKS', 'UNSTABLE']);

// A body line of its own, as `backlog-execute --open-with-findings` writes it: the words inside a sentence are only talk about findings.
const OPEN_FINDINGS = /^## Open findings[ \t\r]*$/m;

const UNSTARTED_PREFIX = 'The job was not started because';

const headCommit = (pr) => pr.commits?.nodes?.[0]?.commit ?? null;

/** Which PRs the job looks at: the signed-in user's own, ready, same-repo, into the default branch and not held. The caller asks for open PRs only. */
export function inScope(pr, { login, defaultBranch }) {
  // An unknown login matches nobody, least of all a PR whose author is unknown too.
  return (
    Boolean(login) &&
    pr.author?.login === login &&
    !pr.isDraft &&
    !pr.isCrossRepository &&
    pr.baseRefName === defaultBranch &&
    !(pr.labels?.nodes ?? []).some((l) => l?.name?.toLowerCase() === 'hold')
  );
}

const time = (iso) => {
  const ms = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
};
const earliest = (values) => {
  const known = values.filter((v) => v !== null);
  return known.length === 0 ? null : Math.min(...known);
};
const latest = (values) => {
  const known = values.filter((v) => v !== null);
  return known.length === 0 ? null : Math.max(...known);
};

// The latest of the head commit's date, the PR's opening and the start of the first check; 0 when none is readable.
function pushTime(pr, firstStart) {
  const known = [time(headCommit(pr)?.committedDate), time(pr.createdAt), firstStart].filter((v) => v !== null);
  return known.length === 0 ? 0 : Math.max(...known);
}

// Which of two runs of one check counts. A SKIPPED run ran nothing: a workflow triggered again by a label or a title edit, with an `if:` that is false for that
// trigger, leaves one over the failure (or the unfinished run) of the push, and nothing has run that check again. Only inside one workflow run is it the newer
// answer.
function newerOf(a, b) {
  const [older, newer] = a.databaseId < b.databaseId ? [a, b] : [b, a];
  if (newer.conclusion !== 'SKIPPED' || older.conclusion === 'SKIPPED') return newer;
  const id = (r) => r.checkSuite?.workflowRun?.databaseId ?? null;
  return id(older) !== null && id(older) === id(newer) ? newer : older;
}

// The head commit's checks, plus `running`, which `checksOf` leaves out: a failed check outranks a running one in `kind`, and a merge without CI must
// still wait for the running one, which may have no start time yet to show it.
//
// The counting is a COPY of `latestChecks` in `server/src/tracker/pulls.query.ts` (only a check's newest run counts, so a run a rerun replaced is no
// failure). It may not be imported: a skill's tools run from the installed plugin, where there is no server tree, and the server's is TypeScript. It differs
// in four places, because there the answer colours a row and here it merges. A check is one app, workflow, EVENT and name: a workflow on `push` and
// `pull_request` runs twice on one commit, and the newer green run would hide the other's failure. A run or status passes only by a word listed as passing,
// where the server's lists the failing and running ones. A check of a workflow run counts as running until that run's suite is completed, which the server
// does not ask. And a SKIPPED run replaces a run that was not skipped only inside one workflow run (`newerOf`).
function readChecks(pr) {
  const rollup = headCommit(pr)?.statusCheckRollup ?? null;
  if (rollup === null) return { kind: 'none', running: false, runningSince: null, failing: [], firstStart: null };

  const contexts = rollup.contexts ?? null;
  const nodes = contexts?.nodes ?? [];
  const isRun = (n) => n?.__typename === 'CheckRun';
  const isStatus = (n) => n?.__typename === 'StatusContext';
  const firstStart = earliest(nodes.filter(isRun).map((n) => time(n.startedAt)));
  // More than one page of checks, or something this file does not know: the list is not the whole truth, and GitHub's own state is.
  const complete = contexts !== null && nodes.length === contexts.totalCount && nodes.every((n) => isRun(n) || isStatus(n));

  const newest = new Map();
  // Oldest first, so that `newerOf` always weighs a run against what stood before it, whatever order GitHub lists them in.
  for (const n of nodes.filter(isRun).sort((a, b) => a.databaseId - b.databaseId)) {
    const workflowRun = n.checkSuite?.workflowRun ?? null;
    // A workflow run whose event was not read replaces nothing, or it could hide the other event's failure.
    const event = workflowRun === null ? null : (workflowRun.event ?? `run ${n.databaseId}`);
    const key = JSON.stringify([n.checkSuite?.app?.databaseId ?? null, workflowRun?.workflow?.databaseId ?? null, event, n.name]);
    const seen = newest.get(key);
    newest.set(key, seen === undefined ? n : newerOf(seen, n));
  }
  const runs = [...newest.values()];
  const statuses = nodes.filter(isStatus);
  // A job with `needs:` gets its check only when the job before it ends, so every listed check of a workflow can be green while the rest has not been listed
  // yet: a check counts as running until its run's suite is done too, and a suite nobody can tell about is not done. Only a workflow's suite: another app may
  // leave its own queued for ever.
  const unfinished = (r) => r.status !== 'COMPLETED' || (Boolean(r.checkSuite?.workflowRun) && r.checkSuite.status !== 'COMPLETED');
  // A run that does not count, replaced by a newer one or skipped and set aside, gives no result, but its workflow run may still be going, with a job waiting that
  // has no check yet. Again only a workflow's.
  const notCounted = nodes.filter((n) => isRun(n) && Boolean(n.checkSuite?.workflowRun) && !runs.includes(n));
  const runningRuns = [...runs, ...notCounted].filter(unfinished);
  // A status has one word for both: passed, failed, or (anything else, a later addition included) not there yet.
  const pendingStatus = statuses.some((s) => s.state !== 'SUCCESS' && !STATUS_FAILING.has(s.state));

  let failing = [];
  let failed;
  let running;
  if (complete) {
    failing = [
      ...runs.filter((r) => r.status === 'COMPLETED' && !RUN_PASSING.has(r.conclusion)).map((r) => ({ id: r.databaseId, name: r.name })),
      // A status has no check run, so no annotations can excuse it: `id: null` keeps it a real failure.
      ...statuses.filter((s) => STATUS_FAILING.has(s.state)).map((s) => ({ id: null, name: s.context })),
    ];
    failed = failing.length > 0;
    // `PENDING` with every listed check green is a required check that has not reported yet.
    running = runningRuns.length > 0 || pendingStatus || (!failed && !ROLLUP_FINISHED.has(rollup.state));
  } else {
    // `failing` stays empty: a partial list must never let `isUnstarted` excuse the failures it did not see.
    failed = STATUS_FAILING.has(rollup.state);
    // A state word added later reads as running, the answer that claims least.
    running = !failed && (rollup.state !== 'SUCCESS' || runningRuns.length > 0);
  }

  // What is pending with no start of its own (a queued run, a status, a required check that has not reported) counts from the last push: measured from
  // nothing it would wait for ever, and nobody would hear of it.
  //
  // A finished check of an unfinished suite says when the suite last did something, so the latest start is the one that counts, and only while no check of
  // that suite is running: beside a re-run job, the ones that passed hours ago would make a minute-old run look stuck.
  const suiteOf = (r) => {
    const w = r.checkSuite?.workflowRun;
    return w ? JSON.stringify([r.checkSuite.app?.databaseId ?? null, w.databaseId ?? [w.workflow?.databaseId ?? null, w.event ?? null]]) : null;
  };
  const busy = new Set(runningRuns.filter((r) => r.status !== 'COMPLETED').map(suiteOf));
  const lastFinished = new Map();
  const starts = [];
  for (const r of runningRuns) {
    const suite = suiteOf(r);
    if (r.status !== 'COMPLETED') starts.push(time(r.startedAt));
    else if (!busy.has(suite)) lastFinished.set(suite, latest([lastFinished.get(suite) ?? null, time(r.startedAt)]));
  }
  starts.push(...lastFinished.values());
  const untimed = starts.includes(null) || pendingStatus || (running && starts.length === 0);
  const runningSince = earliest([...starts, untimed ? pushTime(pr, firstStart) : null]);

  const kind = failed ? 'failing' : running ? 'running' : runs.length + statuses.length > 0 || !complete ? 'green' : 'none';
  return { kind, running, runningSince, failing, firstStart };
}

/** The head commit's checks: `kind` (`none`, `running`, `failing`, `green`), since when the oldest pending one has run, the failed checks and the first
 *  check's start. */
export function checksOf(pr) {
  const { running, ...checks } = readChecks(pr);
  return checks;
}

/** When the head was last pushed, as near as GitHub tells: the latest of the commit's date, the PR's opening and the start of the first check. The commit
 *  date alone is not enough, since a commit can be hours old when it is pushed. */
export function lastPushAt(pr) {
  return pushTime(pr, readChecks(pr).firstStart);
}

/** A head made by GitHub's update-branch (or a conflict resolved on github.com, the same commit): nobody is still working on it, so it skips the wait. */
export function isUpdateBranchCommit(pr) {
  const commit = headCommit(pr);
  return (
    commit?.parents?.totalCount === 2 &&
    commit.committer?.name === 'GitHub' &&
    commit.signature?.wasSignedByGitHub === true &&
    commit.messageHeadline?.startsWith(`Merge branch '${pr.baseRefName}' into `) === true
  );
}

/** Whether GitHub started none of the failed checks. `annotations` holds one entry per failed check: its failure messages, or `null` when unreadable.
 *  Narrow on purpose, since `true` lets a PR merge without CI: a public repo, an empty list, an unreadable entry or one other failure is `false`. */
export function isUnstarted({ isPrivate, annotations }) {
  return (
    isPrivate === true &&
    annotations.length > 0 &&
    annotations.every((messages) => Array.isArray(messages) && messages.some((m) => typeof m === 'string' && m.startsWith(UNSTARTED_PREFIX)))
  );
}

// Only for a list that names no check (more than one page): GitHub's tallies are then the only count there is. They include runs a rerun replaced.
function failedCount(pr) {
  const c = headCommit(pr)?.statusCheckRollup?.contexts;
  const tally = (list, states) => (list ?? []).reduce((n, s) => n + (states.has(s.state) ? s.count : 0), 0);
  return Math.max(1, tally(c?.checkRunCountsByState, RUN_FAILING) + tally(c?.statusContextCountsByState, STATUS_FAILING));
}

function failedReason(pr, failing) {
  if (failing.length === 1) return `${failing[0].name} failed`;
  const count = failing.length || failedCount(pr);
  return count === 1 ? '1 check failed' : `${count} checks failed`;
}

/** One PR's verdict, the first row that matches: `wait`, `needs-you`, `update` or `merge`, with the reason the log and the push show. `unstarted` is the
 *  fact that GitHub started none of the failed checks, `mergeUnstarted` the setting that lets such a PR merge. A `wait` that is only GitHub still computing
 *  also carries `computing: true`: it says nothing about the PR, so `mergeNeeds` must not read it as the PR no longer needing a person. */
export function verdictOf(pr, { now, quietMinutes, unstarted, mergeUnstarted }) {
  const verdict = (word, reason = '', withoutCi = false) => ({ verdict: word, reason, withoutCi });
  const needsYou = (reason) => verdict('needs-you', reason);
  const quiet = now - lastPushAt(pr) >= quietMinutes * MINUTE_MS;

  // The SHA a write sends protects only the commit that was judged, so a commit that is not the head, or has no oid to tell, decides nothing.
  const oid = headCommit(pr)?.oid;
  if (!oid || oid !== pr.headRefOid) return verdict('wait');
  // Without the commit's date the last push is unknown, and unknown is never past the wait.
  if (time(headCommit(pr)?.committedDate) === null) return verdict('wait');
  // First, so that a red check a session is still fixing is not counted.
  if (!quiet && !isUpdateBranchCommit(pr)) return verdict('wait');

  const checks = readChecks(pr);
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') return needsYou(`conflicts with ${pr.baseRefName}`);
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return needsYou('changes requested');
  if (OPEN_FINDINGS.test(pr.body ?? '')) return needsYou('open review findings');
  // Neither a partial list nor a status, which has no annotation to show it did not start, excuses a failure, whatever the caller says about it.
  const excused = checks.kind === 'failing' && unstarted && checks.failing.length > 0 && checks.failing.every((f) => f.id !== null);
  if (checks.kind === 'failing' && !(excused && mergeUnstarted)) {
    return needsYou(excused ? 'GitHub did not start the checks' : failedReason(pr, checks.failing));
  }
  if (checks.running && now - checks.runningSince > RUNNING_LIMIT_MS) return needsYou('checks running for over 2 h');
  if (checks.kind === 'none' && quiet) return needsYou('no checks');

  // Before GitHub has said whether the PR conflicts, a wait on checks says nothing about a conflict already reported either.
  const computing = { ...verdict('wait'), computing: true };
  if (checks.running || checks.kind === 'none') return pr.mergeable === 'UNKNOWN' ? computing : verdict('wait');
  if (pr.mergeable === 'UNKNOWN' || pr.mergeStateStatus === 'UNKNOWN') return computing;
  if (pr.mergeStateStatus === 'BEHIND') return verdict('update', `was behind ${pr.baseRefName}`);
  if (MERGEABLE_STATES.has(pr.mergeStateStatus)) return verdict('merge', excused ? 'merged without CI' : '', excused);
  return needsYou(`GitHub says ${String(pr.mergeStateStatus).toLowerCase()}`);
}

// ---- Writing: what GitHub's answer to a merge or an update means, and which PR to update.

// GitHub's sentences for a write that lost a race rather than being refused: the read it was based on is out of date, and the next run reads again. A merge
// before it in the same repo often causes this. `didn't` comes with either apostrophe.
const MOVED = /(head|base) branch was modified|expected head sha (did not|didn['’]t) match|no new commits on the base/i;

/** What a failed write means, from the HTTP status (`null` when none came back) and GitHub's sentence: `refused` is GitHub's no, which a person has to hear
 *  of; `moved` waits for the next run; `lost` is no answer at all, so the PR has to be read again to know what happened. */
export function writeAnswer({ status, message }) {
  if (status === 409 || status === 429) return 'moved';
  if (status === 403 && /rate limit/i.test(message)) return 'moved';
  if ((status === 405 || status === 422) && MOVED.test(message)) return 'moved';
  return status >= 400 && status < 500 ? 'refused' : 'lost';
}

/** Whether CI is already running on a head that is up to date with its base, as near as one read tells. */
export function runningUpToDate(pr) {
  const behind = pr.mergeStateStatus === 'BEHIND' || pr.mergeStateStatus === 'DIRTY' || pr.mergeable === 'CONFLICTING';
  return !behind && checksOf(pr).runningSince !== null;
}

/** The one PR to update, or `null`. `rows` are a repo's PRs in scope, oldest first, each with its `verdict` and `runningUpToDate`. Where GitHub requires
 *  up-to-date branches every merge puts the others behind again, so a second branch in CI would only burn it. A PR that needs a person does not count: a stuck
 *  check would otherwise stop every update of the repo until somebody looked. `tried` holds the numbers already written to. */
export function updateTarget(rows, tried = new Set()) {
  if (rows.some((r) => r.runningUpToDate && r.verdict !== 'needs-you')) return null;
  return rows.find((r) => r.verdict === 'update' && !tried.has(r.number)) ?? null;
}

// ---- Between runs: the settings the board writes, the state and log only this tool writes, and the rule for telling a person.

const HOUR_MS = 60 * MINUTE_MS;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Both read per call, never cached: the suites and the server's tests point them at a temp directory through the env.
export function prMergeFile(env = process.env) {
  return env.BM_PR_MERGE_FILE || path.join(os.homedir(), '.backlog-manager', 'settings', 'pr-merge.json');
}

export function prMergeHome(env = process.env) {
  return env.BM_PR_MERGE_HOME || path.join(os.homedir(), '.backlog-manager', 'pr-merge');
}

const DEFAULT_CONFIG = { enabled: false, repos: [], mergeUnstarted: false, quietMinutes: 30, limit: 3, stuckHours: 24 };
const QUIET_MINUTES = [15, 30, 60, 120];
const STUCK_HOURS = [6, 12, 24, 48];
// A listed name goes into an API path, so `.` and `..` are no repository names. The owner takes an underscore: GitHub's enterprise managed users have one.
const REPO = /^[A-Za-z0-9_-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

/** Whether `name` is an `owner/name` this job may put into an API path. */
export const isRepoName = (name) => typeof name === 'string' && REPO.test(name);

// GitHub reads owner and name without case, so two spellings are one repository: every compare, lookup and de-duplication of a repo goes through these three.
const fold = (repo) => repo.toLowerCase();
export const sameRepo = (a, b) => fold(a) === fold(b);
export const onList = (repos, repo) => repos.some((r) => sameRepo(r, repo));

/** `repos` with each repository once, in the spelling first met. */
export function uniqueRepos(repos) {
  const seen = new Map();
  for (const repo of repos) if (!seen.has(fold(repo))) seen.set(fold(repo), repo);
  return [...seen.values()];
}

// A value outside its set is a hand edit: that key reads its default and the others stand.
const CONFIG_KEYS = {
  enabled: (v) => typeof v === 'boolean',
  repos: Array.isArray,
  mergeUnstarted: (v) => typeof v === 'boolean',
  quietMinutes: (v) => QUIET_MINUTES.includes(v),
  limit: (v) => Number.isInteger(v) && v >= 1 && v <= 10,
  stuckHours: (v) => STUCK_HOURS.includes(v),
};

/** The settings file, which only the server writes. No file is the defaults, and a file that cannot be read is the defaults too (so off: nothing may merge on
 *  a setting nobody can read) with why. The server has its own reader of this file, pinned to this one by a test: change them together. */
export function readSettings(file) {
  const defaults = () => ({ ...DEFAULT_CONFIG, repos: [] });
  const unreadable = (error) => ({ source: 'unreadable', config: defaults(), error });
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return e.code === 'ENOENT' ? { source: 'default', config: defaults() } : unreadable(e.message);
  }
  if (!isObject(parsed)) return unreadable('not a JSON object');
  const config = defaults();
  for (const [key, valid] of Object.entries(CONFIG_KEYS)) if (valid(parsed[key])) config[key] = parsed[key];
  config.repos = uniqueRepos(config.repos.filter(isRepoName));
  return { source: 'file', config };
}

// A damaged file is kept for a person to look at, out of the next write's way.
const setAside = (file, now) => fs.renameSync(file, `${file}.bad-${now}`);

const freshState = () => ({ lastRun: null, scheduled: null, seq: 0, needs: [], readFailures: {}, unsettled: [] });
const isNeed = (n) => isObject(n) && typeof n.repo === 'string' && Number.isSafeInteger(n.number) && time(n.since) !== null;
const text = (v) => (typeof v === 'string' ? v : '');
// Without the repo and number there is nothing to ask about, without the SHA no telling whose merge it was, and without `at` no line to write.
const isUnsettled = (u) =>
  isObject(u) && typeof u.repo === 'string' && isRepoName(u.repo) && Number.isSafeInteger(u.number) && text(u.sha) !== '' && time(u.at) !== null;

// Field by field: a part damaged by hand reads as absent, and the rest is kept.
function cleanState(raw) {
  const { lastRun, scheduled, seq, needs, readFailures, unsettled } = raw;
  return {
    lastRun: isObject(lastRun) && time(lastRun.at) !== null && Number.isInteger(lastRun.repos) ? lastRun : null,
    scheduled: isObject(scheduled) && time(scheduled.at) !== null && Number.isInteger(scheduled.everyMinutes) ? scheduled : null,
    seq: Number.isSafeInteger(seq) && seq > 0 ? seq : 0,
    needs: (Array.isArray(needs) ? needs : []).filter(isNeed).map((n) => ({
      repo: n.repo,
      number: n.number,
      title: text(n.title),
      url: text(n.url),
      reason: text(n.reason),
      sha: text(n.sha),
      since: n.since,
      pushed: n.pushed === true,
      refused: n.refused === true,
    })),
    readFailures: Object.fromEntries(
      Object.entries(isObject(readFailures) ? readFailures : {})
        .filter(([, f]) => isObject(f) && Number.isInteger(f.count))
        .map(([key, f]) => [key, { count: f.count, pushed: f.pushed === true }]),
    ),
    unsettled: (Array.isArray(unsettled) ? unsettled : []).filter(isUnsettled).map((u) => ({
      repo: u.repo,
      number: u.number,
      title: text(u.title),
      url: text(u.url),
      sha: u.sha,
      withoutCi: u.withoutCi === true,
      at: u.at,
    })),
  };
}

/** What the last runs left. `unsettled` holds merges this tool sent, or was about to send, whose outcome it does not know yet: `{ repo, number, title, url,
 *  sha, withoutCi, at }`, saved before the PUT and removed with the log line, on a refusal, or when a later run finds the PR not merged. A row there is no
 *  merge: only the log says what did. A file that is there and does not parse is renamed to `state.json.bad-<epoch ms>` and a fresh state is used: one
 *  repeated log line and push per waiting PR costs less than a job that dies every time it is called. `keep` leaves it in place, for a dry run, which writes
 *  nothing. */
export function readState(home, { now = Date.now(), keep = false } = {}) {
  const file = path.join(home, 'state.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (isObject(parsed)) return cleanState(parsed);
  } catch (e) {
    if (e.code === 'ENOENT') return freshState();
  }
  if (!keep) setAside(file, now);
  return freshState();
}

export function writeState(home, state) {
  writeAtomic(path.join(home, 'state.json'), JSON.stringify(state, null, 2) + '\n');
}

const LOG_LIMIT = 2000;
const logPath = (home) => path.join(home, 'log.jsonl');

// A line that does not parse, or is no entry, is skipped; the next write drops it.
function parseLog(body) {
  const entries = [];
  for (const line of body.split('\n')) {
    try {
      const entry = JSON.parse(line);
      if (isObject(entry) && Number.isSafeInteger(entry.seq)) entries.push(entry);
    } catch {
      // Blank, or damaged.
    }
  }
  return entries;
}

/** The log, oldest first; empty when there is none or it cannot be read. */
export function readLog(home) {
  try {
    return parseLog(fs.readFileSync(logPath(home), 'utf8'));
  } catch {
    return [];
  }
}

/** Appends `entries`, numbering them above both the state's last `seq` and the log's, and keeps the newest 2,000. With neither, numbering starts at the epoch
 *  second, so a log that was deleted still numbers above what a device has stored. Moves `state.seq` on (the caller writes the state) and returns what was
 *  written. */
export function appendLog(home, state, entries, { now = Date.now() } = {}) {
  if (entries.length === 0) return [];
  const file = logPath(home);
  let log = [];
  try {
    log = parseLog(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    // There but unreadable: writing over it would lose what it holds.
    if (e.code !== 'ENOENT') setAside(file, now);
  }
  const last = log.reduce((max, e) => Math.max(max, e.seq), state.seq);
  let seq = last > 0 ? last : Math.floor(now / 1000) - 1;
  const written = entries.map(({ at = new Date(now).toISOString(), outcome, repo, number, title, reason }) => ({
    seq: ++seq,
    at,
    outcome,
    repo,
    number,
    title,
    reason,
  }));
  writeAtomic(file, [...log, ...written].slice(-LOG_LIMIT).map((e) => `${JSON.stringify(e)}\n`).join(''));
  state.seq = seq;
  return written;
}

const prKey = (repo, number) => `${fold(repo)}#${number}`;

/** The PRs that need a person after this run, and those that did not before (`started`, logged once). `seen.repos` is the list in Settings and `seen.read`
 *  holds the repos this run could read, each with one row per PR in scope. A repo not read keeps what it had; one off the list is forgotten, as is a PR with
 *  no row. A row that is only `computing` keeps a need it had, unchanged, while its head is the same: forgetting it would log and push it again on the next
 *  read, and restart its `since`. A refused write (`refused`, its sentence in `reason`) keeps the PR until a write on it succeeds (`written`) or its head
 *  moves, whatever the reads say: a PR GitHub refuses every time is then logged and pushed once. Do not call it while the settings are unreadable: their
 *  `repos` is then `[]`, which reads as every repo taken off the list and drops every need. Keep the needs the state has. */
export function mergeNeeds(previous, seen, { now }) {
  const before = new Map(previous.map((n) => [prKey(n.repo, n.number), n]));
  const needs = [];
  const started = [];
  for (const repo of uniqueRepos(seen.repos)) {
    if (!Object.hasOwn(seen.read, repo)) {
      needs.push(...previous.filter((n) => sameRepo(n.repo, repo)));
      continue;
    }
    for (const row of seen.read[repo]) {
      if (row.written) continue;
      const old = before.get(prKey(repo, row.number));
      if (!row.refused && row.computing && old?.sha === row.sha) {
        needs.push(old);
        continue;
      }
      const held = old?.refused === true && old.sha === row.sha;
      if (!row.refused && !held && row.verdict !== 'needs-you') continue;
      const need = {
        repo,
        number: row.number,
        title: row.title,
        url: row.url,
        reason: held && !row.refused ? old.reason : row.reason,
        sha: row.sha,
        since: old?.since ?? new Date(now).toISOString(),
        pushed: old?.pushed ?? false,
        refused: row.refused || held,
      };
      needs.push(need);
      if (old === undefined) started.push(need);
    }
  }
  return { needs, started };
}

// A read is reported on its third failed scheduled run in a row.
const READ_FAILURE_LIMIT = 3;

/** The failed reads in a row, per repo and for `settings`, after this run. A good read ends a row; only a scheduled run adds to one, since only its exit code
 *  reaches the phone. `repos`, when given, is the list in Settings, and a row of a repo no longer on it is dropped.
 *  While the settings are unreadable, leave `repos` out: it is then `[]`, and would drop every repo's row. */
export function countReads(previous, { failed = [], good = [], repos }, { scheduled }) {
  const listed = repos === undefined ? null : [...repos, 'settings'];
  const counts = Object.fromEntries(Object.entries(previous).filter(([key]) => !onList(good, key) && (listed === null || onList(listed, key))));
  if (!scheduled) return counts;
  for (const key of failed) {
    // Moved to this run's spelling, which is the one `notify`'s caller has the reason under.
    const was = Object.keys(counts).find((k) => sameRepo(k, key));
    const row = was === undefined ? undefined : counts[was];
    if (was !== undefined) delete counts[was];
    counts[key] = { count: (row?.count ?? 0) + 1, pushed: row?.pushed ?? false };
  }
  return counts;
}

/** Whether this run exits `1`, which is what sends the push: `limit` PRs need a person, or one has for `stuckHours`, and that set holds one not pushed before;
 *  or a read has failed three scheduled runs in a row and was not pushed. A scheduled run marks what it pushed; a run by hand marks nothing and leaves the next
 *  scheduled run its push. Returns copies. */
export function notify(state, { limit, stuckHours, now, scheduled }) {
  const due = state.needs.length >= limit ? state.needs : state.needs.filter((n) => now - Date.parse(n.since) >= stuckHours * HOUR_MS);
  const pushNeeds = due.some((n) => !n.pushed);
  const dueReads = Object.entries(state.readFailures).filter(([, f]) => f.count >= READ_FAILURE_LIMIT && !f.pushed);

  const marked = new Set(scheduled && pushNeeds ? due : []);
  const needs = state.needs.map((n) => (marked.has(n) ? { ...n, pushed: true } : { ...n }));
  const readFailures = { ...state.readFailures };
  if (scheduled) for (const [key, f] of dueReads) readFailures[key] = { ...f, pushed: true };
  return { exit: pushNeeds || dueReads.length > 0 ? 1 : 0, needs, readFailures };
}

// The Routine keeps the last 20 lines of a run's output: one heading, 18 lines of PRs and one line left for a failed read.
const REPORT_LINES = 18;
// And 8,192 characters of it.
const REPORT_WIDTH = 400;

function waited(ms) {
  if (ms < HOUR_MS) return `${Math.max(0, Math.floor(ms / MINUTE_MS))} min`;
  if (ms < 48 * HOUR_MS) return `${Math.floor(ms / HOUR_MS)} h`;
  return `${Math.floor(ms / (24 * HOUR_MS))} d`;
}

// GitHub's sentence can be long and run over lines, and it is the one part that may be cut.
function reportLine(need, now) {
  const link = need.url || `${need.repo}#${need.number}`;
  const age = waited(now - Date.parse(need.since));
  const reason = need.reason.replace(/\s+/g, ' ').trim();
  const room = Math.max(1, REPORT_WIDTH - link.length - age.length - ' ·  · '.length);
  const fitted = reason.length > room ? `${reason.slice(0, room - 1)}…` : reason;
  return `${link} · ${fitted} · ${age}`.slice(0, REPORT_WIDTH);
}

/** The lines a run ends with: every PR that needs a person, the longest-waiting first, cut to what the Routine keeps. */
export function needsReport(needs, now) {
  if (needs.length === 0) return [];
  const sorted = [...needs].sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
  const shown = sorted.length > REPORT_LINES ? REPORT_LINES - 1 : sorted.length;
  const lines = [needs.length === 1 ? '1 PR needs you:' : `${needs.length} PRs need you:`, ...sorted.slice(0, shown).map((n) => reportLine(n, now))];
  if (shown < sorted.length) lines.push(`and ${sorted.length - shown} more`);
  return lines;
}
