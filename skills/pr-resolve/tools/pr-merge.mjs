#!/usr/bin/env node
// The merge job: for each repo picked in Settings it merges what the rules allow, updates one PR that is behind, keeps the log and the state, and exits 1 when
// that should reach a person's phone (the Routine that runs it pushes on a failed job, so this tool holds no push code of its own). It talks to GitHub through
// `gh` with the user's sign-in, touches no checkout and runs no git. It is the one tool under `skills/` that merges outside `backlog-orchestrate`: no skill runs
// it and no session may; a schedule or a person starts it. Exit 0 ok, 1 a person is needed, 2 usage.
//
// Every rule is a pure function in `pr-merge-lib.mjs`; this file is the calls, the order and the writes. Synchronous: one repo after the other, every `gh` call
// bounded. Self-contained: imports only Node built-ins and its own directory.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  appendLog,
  checksOf,
  countReads,
  inScope,
  isRepoName,
  isUnstarted,
  mergeNeeds,
  needsReport,
  notify,
  onList,
  prMergeFile,
  prMergeHome,
  readLog,
  readSettings,
  readState,
  runningUpToDate,
  sameRepo,
  uniqueRepos,
  updateTarget,
  verdictOf,
  writeAnswer,
  writeState,
} from './pr-merge-lib.mjs';
import { releaseLock, takeLock } from './pr-resolve-lib.mjs';

const USAGE = 'usage: pr-merge.mjs [--every <minutes>] [--dry-run [owner/name …]]';

const CALL_MS = 30_000;
// Under the job's own ten minutes: after this no further call is started, and what was not reached keeps its state for the next run.
const BUDGET_MS = 8 * 60 * 1000;
// A run is minutes long, so a lock this old is a killed run's.
const LOCK_TTL_MS = 15 * 60 * 1000;
// How long a saved merge of a repo no longer picked is still asked about while GitHub cannot be.
const OFF_LIST_MS = 24 * 60 * 60 * 1000;
// GitHub computes mergeability again after a write (and lazily on a first read): how long to give it between reads, and how often to ask again.
const PAUSE_MS = 3000;
const REREADS = 2;
// A hundred PRs with their bodies and checks are far past `spawnSync`'s default of 1 MB.
const MAX_OUTPUT = 64 * 1024 * 1024;

const PR_FIELDS = `
  number title url isDraft headRefOid body baseRefName isCrossRepository createdAt mergeable mergeStateStatus reviewDecision
  author { login }
  labels(first: 100) { nodes { name } }
  commits(last: 1) {
    nodes {
      commit {
        oid committedDate messageHeadline
        parents { totalCount }
        committer { name }
        signature { wasSignedByGitHub }
        statusCheckRollup {
          state
          contexts(first: 100) {
            totalCount
            checkRunCountsByState { state count }
            statusContextCountsByState { state count }
            nodes {
              __typename
              ... on CheckRun {
                databaseId name status conclusion startedAt
                checkSuite { status app { databaseId } workflowRun { event databaseId workflow { databaseId } } }
              }
              ... on StatusContext { context state }
            }
          }
        }
      }
    }
  }`;

const QUERY = `query MergeJob($owner: String!, $name: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    isPrivate
    defaultBranchRef { name }
    pullRequests(first: 100, states: OPEN, orderBy: { field: CREATED_AT, direction: ASC }) { totalCount nodes {${PR_FIELDS}} }
  }
}`;

class Usage extends Error {}

// The three below are read from the environment for the tests, which cannot wait minutes.
function msFrom(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isInteger(raw) && raw > 0 ? raw : fallback;
}

const out = (line) => process.stdout.write(`${line}\n`);
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();

/** A program that did not finish within its limit. */
export class SpawnTimeoutError extends Error {}

/** The one place this tool starts a program: `spawnSync`'s own result, or a throw when the limit passed. */
export function runBounded(command, args, { timeout, ...options } = {}) {
  if (!Number.isInteger(timeout) || timeout <= 0) throw new TypeError(`${command} was started without a time limit`);
  const result = spawnSync(command, args, { ...options, timeout });
  if (result.error?.code === 'ETIMEDOUT') {
    const limit = timeout % 1000 === 0 ? `${timeout / 1000} s` : `${timeout} ms`;
    throw new SpawnTimeoutError(`${[command, ...args].join(' ').slice(0, 200)} did not finish within ${limit}`);
  }
  return result;
}

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// One `gh api` call: `{ ok, body }`, or `{ ok: false, status, message }` with GitHub's sentence, `status` null when no HTTP answer came back.
function gh(args) {
  let r;
  try {
    r = runBounded('gh', ['api', ...args], {
      encoding: 'utf8',
      timeout: msFrom('BM_PR_MERGE_CALL_MS', CALL_MS),
      maxBuffer: MAX_OUTPUT,
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    });
  } catch (e) {
    if (!(e instanceof SpawnTimeoutError)) throw e;
    return { ok: false, status: null, message: 'gh did not answer in time' };
  }
  if (r.error) {
    return { ok: false, status: null, message: r.error.code === 'ENOENT' ? 'gh is not installed or not on PATH' : `gh could not run: ${r.error.message}` };
  }
  const body = parseJson(r.stdout);
  // `errors` makes a GraphQL answer no answer, even beside partial data: a field that came back empty reads as out of scope, or hides a failed check.
  const errors = Array.isArray(body?.errors) && body.errors.length > 0 ? body.errors : null;
  if (r.status === 0 && errors === null) return { ok: true, body };
  const stderr = r.stderr ?? '';
  const status = /\(HTTP (\d{3})\)/.exec(stderr)?.[1];
  const said = [body?.message, ...(errors ?? []).map((e) => e?.message ?? e)].filter((m) => typeof m === 'string');
  const plain = stderr.split('\n')[0].replace(/^gh: /, '').replace(/ \(HTTP \d{3}\)$/, '');
  return { ok: false, status: status ? Number(status) : null, message: oneLine(said.join('; ') || plain || `gh exited with ${r.status ?? r.signal}`) };
}

// The failure messages of one check run, or `null` when they cannot be read, which counts as a real failure.
function annotationsOf(repo, id, run) {
  if (!run.annotations.has(id)) {
    const r = gh([`repos/${repo}/check-runs/${id}/annotations?per_page=100`]);
    if (!r.ok || !Array.isArray(r.body)) return null;
    run.annotations.set(id, r.body.filter((a) => a?.annotation_level === 'failure').map((a) => a.message));
  }
  return run.annotations.get(id);
}

const NOT_REACHED = { ok: false, reached: false };

// One repo's open PRs in scope, oldest first, each with whether GitHub started none of its failed checks. `reached: false` when the time ran out, which is no
// failed read: a verdict on annotations nobody had time to ask for would report a failure that may be none.
function readRepo(repo, run) {
  if (!run.hasTime()) return NOT_REACHED;
  const [owner, name] = repo.split('/');
  const r = gh(['graphql', '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`]);
  if (!r.ok) return { ok: false, reached: true, why: r.message };
  const repository = r.body?.data?.repository;
  if (!repository) return { ok: false, reached: true, why: 'GitHub answered without the repository' };

  const scope = { login: r.body.data.viewer?.login, defaultBranch: repository.defaultBranchRef?.name };
  const prs = [];
  // Oldest first, which is the order of the writes. The query asks for it too, to decide which hundred are read.
  const nodes = repository.pullRequests?.nodes ?? [];
  // Only one page is read, whoever opened what is on it, so a repo with more open PRs than that has to say so: the newer ones are not looked at.
  const total = repository.pullRequests?.totalCount;
  const cut = total > nodes.length ? `; ${total} open PRs, only the oldest ${nodes.length} read` : '';
  const mine = nodes.filter((p) => p && inScope(p, scope));
  for (const pr of mine.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
    const { failing } = checksOf(pr);
    let unstarted = false;
    // Asked for on a private repo whatever the setting says: the reason a person reads depends on it.
    if (repository.isPrivate === true && failing.length > 0) {
      const annotations = [];
      for (const check of failing) {
        if (check.id === null) annotations.push(null);
        else if (run.annotations.has(check.id) || run.hasTime()) annotations.push(annotationsOf(repo, check.id, run));
        else return NOT_REACHED;
      }
      unstarted = isUnstarted({ isPrivate: true, annotations });
    }
    prs.push({ pr, unstarted });
  }
  return { ok: true, prs, cut };
}

// A read with any PR still `UNKNOWN` is repeated twice more before it counts. A repeat that fails keeps the read already made.
function readSettled(repo, run) {
  let read = readRepo(repo, run);
  const computing = ({ pr }) => pr.mergeable === 'UNKNOWN' || pr.mergeStateStatus === 'UNKNOWN';
  for (let i = 0; i < REREADS && read.ok && read.prs.some(computing) && run.hasTime(); i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, msFrom('BM_PR_MERGE_PAUSE_MS', PAUSE_MS));
    const again = readRepo(repo, run);
    if (!again.ok) break;
    read = again;
  }
  return read;
}

// Each PR with its verdict, as the rules and the order need it.
function judge(read, config) {
  const now = Date.now();
  return read.prs.map(({ pr, unstarted }) => {
    const said = verdictOf(pr, { now, quietMinutes: config.quietMinutes, unstarted, mergeUnstarted: config.mergeUnstarted });
    return { number: pr.number, title: pr.title, url: pr.url, sha: pr.headRefOid, ...said, runningUpToDate: runningUpToDate(pr) };
  });
}

// What GitHub says became of one merge: `ours` (merged at the SHA that was sent), `no`, or `unknown` when it could not be asked, which is not a no.
function landed(repo, number, sha) {
  const r = gh([`repos/${repo}/pulls/${number}`]);
  if (!r.ok || typeof r.body?.merged !== 'boolean') return 'unknown';
  return r.body.merged && r.body.head?.sha === sha ? 'ours' : 'no';
}

// The saved intent goes in the same state write as whatever replaces it.
function forget(state, repo, number) {
  state.unsettled = state.unsettled.filter((u) => !sameRepo(u.repo, repo) || u.number !== number);
}

// Settles a repo's saved merges by number: one that is ours is logged, once, and one that could not be asked about is kept for the next run. `not merged` is
// believed only at the start of a run (`late` false): just after a lost answer GitHub may still be merging. A repo off the list drops what it could not be
// asked about after a day, or its row would stay for ever. Answers the numbers it logged.
function settle(repo, run, { listed = true, late = false } = {}) {
  const logged = [];
  for (const u of run.state.unsettled.filter((row) => sameRepo(row.repo, repo))) {
    if (!run.hasTime()) break;
    const fate = landed(repo, u.number, u.sha);
    if (fate === 'unknown' && (listed || Date.now() - Date.parse(u.at) < OFF_LIST_MS)) continue;
    if (fate === 'no' && late) continue;
    // A run killed between the log and the state leaves both, and a PR merges only once.
    if (fate === 'ours' && !readLog(run.home).some((e) => e.outcome === 'merged' && sameRepo(String(e.repo), repo) && e.number === u.number)) {
      const reason = u.withoutCi ? 'merged without CI' : '';
      appendLog(run.home, run.state, [{ at: u.at, outcome: 'merged', repo, number: u.number, title: u.title, reason }]);
      logged.push(u.number);
    }
    forget(run.state, repo, u.number);
    writeState(run.home, run.state);
  }
  return logged;
}

// The merge or the update of one PR, with the head SHA it was judged on, so that GitHub refuses a PR that moved since the read. Answers `done` (`merged` or
// `updated`), `refused` with GitHub's sentence, or `wait`, with `unknown` set when a merge may have landed or may still.
function write(repo, row) {
  const merge = row.verdict === 'merge';
  const pulls = `repos/${repo}/pulls/${row.number}`;
  const r = merge
    ? gh(['-X', 'PUT', `${pulls}/merge`, '-f', 'merge_method=squash', '-f', `sha=${row.sha}`])
    : gh(['-X', 'PUT', `${pulls}/update-branch`, '-f', `expected_head_sha=${row.sha}`]);
  if (r.ok) return { done: merge ? 'merged' : 'updated' };

  const answer = writeAnswer(r);
  if (answer === 'refused') return { refused: r.message };
  // No answer: only the PR itself says whether a merge landed. This read may start past the budget, being the tail of a write already made, and the job's
  // limit leaves room for it. A lost update needs no such read: the next read of the head says it.
  if (answer !== 'lost' || !merge) return { wait: true };
  // Anything but ours is still open to doubt: after a timeout or a 504 "not merged" may mean not yet.
  return landed(repo, row.number, row.sha) === 'ours' ? { done: 'merged' } : { wait: true, unknown: true };
}

// What the settings file says about one write, or `null` to send it. Read from the file before every write, not taken from the start of the run: the switch is
// how the user stops a run that is merging what it should not, and a merge cannot be taken back. `stop` is the line a run prints when nothing more may be
// written to `repo`, and `all` ends the run's writing, not only this repo's. `skip` holds back this one PR: a merge without CI whose setting was turned off
// since the run started. Turning it on changes nothing, since no PR was judged by it.
function writeGate(repo, row) {
  const { source, config } = readSettings(prMergeFile());
  if (source === 'unreadable') return { all: true, stop: 'stopped: the settings file could not be read during this run' };
  if (!config.enabled) return { all: true, stop: 'stopped: merging was turned off in Settings during this run' };
  if (!onList(config.repos, repo)) return { all: false, stop: `stopped: ${repo} was taken off the list in Settings during this run` };
  return row.verdict === 'merge' && row.withoutCi && !config.mergeUnstarted ? { skip: true } : null;
}

// One repo: merge every `merge` PR, oldest first, then update one `update` PR, reading again after every write.
function actOn(repo, run) {
  // Before the read, so that what an earlier run sent is accounted for whether or not the repo can be read now.
  const early = settle(repo, run);
  let read = readSettled(repo, run);
  if (!read.ok) return read;
  const written = new Set(early);
  const refused = new Map();
  const tried = new Set();
  const did = { merged: [...early], updated: [] };
  let updating = true;

  while (run.hasTime()) {
    const rows = judge(read, run.config);
    let row = rows.find((r) => r.verdict === 'merge' && !tried.has(r.number));
    if (!row && updating) row = updateTarget(rows, tried);
    if (!row) break;
    const gate = writeGate(repo, row);
    if (gate?.stop) {
      run.stops.add(gate.stop);
      run.stopped ||= gate.all;
      break;
    }
    tried.add(row.number);
    // Left for the next run to judge: no write and no log line.
    if (gate?.skip) continue;

    // Saved before the PUT: a lost answer, or a run killed before the log line, must not lose a merge that landed. A failed save sends nothing.
    if (row.verdict === 'merge') {
      forget(run.state, repo, row.number);
      const { number, title, url, sha, withoutCi } = row;
      run.state.unsettled.push({ repo, number, title, url, sha, withoutCi, at: new Date().toISOString() });
      writeState(run.home, run.state);
    }
    const answer = write(repo, row);
    // A refused update changed nothing, so the next PR behind may still have its turn; any other answer ends the updating.
    if (row.verdict === 'update' && !answer.refused) updating = false;
    if (answer.done) {
      written.add(row.number);
      did[answer.done].push(row.number);
      // Right after the write it records, and the state after it: a run killed from here on neither loses the line nor writes it twice.
      appendLog(run.home, run.state, [{ outcome: answer.done, repo, number: row.number, title: row.title, reason: row.reason }]);
    }
    if (!answer.unknown) {
      forget(run.state, repo, row.number);
      writeState(run.home, run.state);
    }
    if (answer.refused) refused.set(row.number, { sha: row.sha, reason: answer.refused });

    const again = readSettled(repo, run);
    if (!again.ok) {
      // With no read to show it, a merge refused because somebody else had just merged would reach a person as a refusal.
      if (answer.refused && row.verdict === 'merge' && gh([`repos/${repo}/pulls/${row.number}`]).body?.merged === true) {
        refused.delete(row.number);
        written.add(row.number);
      }
      break;
    }
    read = again;
    if (!updating) break;
  }

  // A merge not confirmed gets one more look before the run moves on.
  for (const number of settle(repo, run, { late: true })) {
    written.add(number);
    did.merged.push(number);
  }

  const rows = judge(read, run.config).map((r) => {
    const no = refused.get(r.number);
    return { ...r, ...no, refused: no !== undefined, written: written.has(r.number) };
  });
  return { ok: true, rows, did, cut: read.cut };
}

// A repo that cannot be read is logged once, when it starts. A row of `readFailures` is the mark that it did: a run by hand adds nothing to the count, so it
// leaves one at nought.
function logUnread(run, repo, why) {
  if (onList(Object.keys(run.state.readFailures), repo)) return;
  appendLog(run.home, run.state, [{ outcome: 'not read', repo, number: null, title: 'Could not read this repo', reason: why }]);
  run.state.readFailures[repo] = { count: 0, pushed: false };
  writeState(run.home, run.state);
}

// The last lines of a run that has a read to report: which, how often and why. Names share a line, so that many at once (`gh` signed out) leave the list of PRs
// inside the lines the Routine keeps.
function readLines(failures, why) {
  const due = Object.entries(failures).filter(([, f]) => f.count >= 3 && !f.pushed);
  if (due.length === 0) return [];
  const names = due.map(([key]) => (key === 'settings' ? 'the settings file' : key)).join(', ');
  const [key, { count }] = due[0];
  return [`could not read ${names}, ${count} runs in a row: ${oneLine(why.get(key) ?? 'no reason this run')}`];
}

// Counts the reads, decides the push, writes the state and returns the exit code with the lines that end the output. `needs` is `null` while the settings are
// unreadable: the stored needs are then kept as they are and none is pushed.
function finish(run, { good, why, repos, needs }) {
  const { state, config, home, scheduled } = run;
  const now = Date.now();
  state.readFailures = countReads(state.readFailures, { good, failed: [...why.keys()], repos }, { scheduled });
  const lastLines = readLines(state.readFailures, why);
  const said = notify({ ...state, needs: needs ?? [] }, { limit: config.limit, stuckHours: config.stuckHours, now, scheduled });
  if (needs !== null) state.needs = said.needs;
  state.readFailures = said.readFailures;
  writeState(home, state);
  return { exit: said.exit, lines: [...(needs === null ? [] : needsReport(state.needs, now)), ...lastLines] };
}

// What a run did in all its repos. The Routines page shows only a run's last line, which would otherwise be the last repo's and hide a merge in any other.
function totalLine({ read, merged, updated, waiting, needs }, size) {
  const names = merged.length > 0 ? ` (${merged.join(', ')})` : '';
  return `${read === size ? 'all' : `${read} of`} ${size} repos: merged ${merged.length}${names}, updated ${updated}, waiting ${waiting}, needs you ${needs}`;
}

function merge(run, settings) {
  const { config, state, home } = run;

  if (settings.source === 'unreadable') {
    const sentence = `could not read the settings file: ${oneLine(settings.error)}`;
    const { exit, lines } = finish(run, { good: [], why: new Map([['settings', settings.error]]), needs: null });
    for (const line of lines.length > 0 ? lines : [sentence]) out(line);
    return exit;
  }
  if (!config.enabled) {
    state.readFailures = countReads(state.readFailures, { good: ['settings'] }, { scheduled: run.scheduled });
    writeState(home, state);
    out('off in Settings');
    return 0;
  }

  // A repo taken off the list has no turn below, so its saved merges are settled here.
  for (const repo of uniqueRepos(state.unsettled.map((u) => u.repo))) {
    if (!onList(config.repos, repo)) settle(repo, run, { listed: false });
  }

  const results = new Map();
  const read = {};
  const why = new Map();
  for (const repo of config.repos) {
    // A stopped run reads no further repo: one not reached keeps what it had, as past the time budget.
    const result = run.stopped ? NOT_REACHED : actOn(repo, run);
    results.set(repo, result);
    if (result.ok) read[repo] = result.rows;
    else if (result.reached) {
      why.set(repo, result.why);
      logUnread(run, repo, result.why);
    }
  }

  const { needs, started } = mergeNeeds(state.needs, { repos: config.repos, read }, { now: Date.now() });
  appendLog(home, state, started.map((n) => ({ outcome: 'needs you', repo: n.repo, number: n.number, title: n.title, reason: n.reason })));
  state.lastRun = { at: new Date().toISOString(), repos: Object.keys(read).length };
  const { exit, lines } = finish(run, { good: ['settings', ...Object.keys(read)], why, repos: config.repos, needs });

  if (config.repos.length === 0) out('no repos are picked in Settings');
  const total = { read: 0, merged: [], updated: 0, waiting: 0, needs: 0 };
  for (const [repo, result] of results) {
    if (!result.ok) {
      out(`${repo}: ${result.reached ? `not read: ${oneLine(result.why)}` : 'not reached'}`);
      continue;
    }
    const waiting = needs.filter((n) => sameRepo(n.repo, repo));
    const others = result.rows.filter((r) => !r.written && !waiting.some((n) => n.number === r.number));
    const { merged, updated } = result.did;
    out(`${repo}: merged ${merged.length}, updated ${updated.length}, waiting ${others.length}, needs you ${waiting.length}${result.cut}`);
    total.read += 1;
    total.merged.push(...merged.map((number) => `${repo}#${number}`));
    total.updated += updated.length;
    total.waiting += others.length;
    total.needs += waiting.length;
  }
  if (results.size > 1) out(totalLine(total, results.size));
  for (const line of run.stops) out(line);
  for (const line of lines) out(line);
  return exit;
}

// Decisions only: reads, prints, and writes nothing. It works while the switch is off, and repos named on the command line stand in for the list in Settings.
function dryRun(run, settings, named) {
  if (settings.source === 'unreadable') out(`could not read the settings file: ${oneLine(settings.error)}`);
  const repos = named.length > 0 ? named : run.config.repos;
  if (repos.length === 0) out('no repos are picked in Settings');
  for (const repo of repos) {
    const read = readSettled(repo, run);
    if (!read.ok) {
      out(`${repo}: ${read.reached ? `not read: ${oneLine(read.why)}` : 'not reached'}`);
      continue;
    }
    out(`${repo}: ${read.prs.length} in scope${read.cut}`);
    const rows = judge(read, run.config).map((r) => {
      const need = run.state.needs.find((n) => n.refused && sameRepo(n.repo, repo) && n.number === r.number && n.sha === r.sha);
      return need ? { ...r, held: need.reason } : r;
    });
    const update = updateTarget(rows);
    for (const r of rows) {
      let word = { 'needs-you': 'needs you', merge: 'would merge', wait: 'wait' }[r.verdict];
      if (r.verdict === 'update') word = r === update ? 'would update' : 'update later';
      const reason = r.reason ? `: ${r.reason}` : '';
      // A write GitHub refused before is tried again, and still needs a person until one succeeds.
      out(`  ${repo}#${r.number} ${word}${reason}${r.held ? ` (needs you, refused before: ${oneLine(r.held)})` : ''}`);
    }
  }
  return 0;
}

function parseArgs(argv) {
  let every = null;
  let dry = false;
  const repos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') dry = true;
    else if (a === '--every') {
      const value = argv[++i];
      if (!/^[1-9]\d{0,6}$/.test(value ?? '')) throw new Usage('--every needs a number of minutes');
      every = Number(value);
    } else if (a.startsWith('--')) throw new Usage(`unknown flag ${a}`);
    else if (!isRepoName(a)) throw new Usage(`not owner/name: ${a}`);
    else repos.push(a);
  }
  if (repos.length > 0 && !dry) throw new Usage('repos can be named only with --dry-run');
  return { every, dry, repos: uniqueRepos(repos) };
}

function start({ every, dry, repos }) {
  const now = Date.now();
  const home = prMergeHome();
  const deadline = now + msFrom('BM_PR_MERGE_BUDGET_MS', BUDGET_MS);
  const context = () => {
    const settings = readSettings(prMergeFile());
    const state = readState(home, { now, keep: dry });
    const run = { home, state, config: settings.config, annotations: new Map(), hasTime: () => Date.now() < deadline, scheduled: every !== null };
    run.stops = new Set();
    return { settings, run };
  };

  if (dry) {
    const { settings, run } = context();
    return dryRun(run, settings, repos);
  }

  // One run at a time. Settings and state are read under the lock, so that no run works from a state another is about to replace.
  const lock = path.join(home, 'lock');
  const sessionId = randomUUID();
  if (!takeLock(lock, { sessionId, now, reclaim: null, ttlMs: LOCK_TTL_MS }).taken) {
    out('another run is going');
    return 0;
  }
  try {
    const { settings, run } = context();
    // The call is recorded however the run goes: it is how the board tells a schedule that stopped from a switch that is off.
    // Written at once, so that a run killed or thrown before its first other write has left it too.
    if (every !== null) {
      run.state.scheduled = { at: new Date(now).toISOString(), everyMinutes: every };
      writeState(home, run.state);
    }
    return merge(run, settings);
  } finally {
    releaseLock(lock, sessionId);
  }
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof Usage)) throw e;
    process.stderr.write(`${e.message}\n${USAGE}\n`);
    return 2;
  }
  return start(args);
}

function isMain(url) {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

// `process.exitCode`, NOT `process.exit()`: a pipe write is asynchronous and `process.exit()` never drains it.
if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
