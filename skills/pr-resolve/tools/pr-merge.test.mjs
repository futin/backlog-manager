// Whole runs of `pr-merge.mjs`, each a child process with a temp home, a temp settings file and a fake `gh` first on `PATH`. The fake answers from a scenario
// file and records its calls, so nothing here reaches GitHub or `~/.backlog-manager`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('./pr-merge.mjs', import.meta.url));
const MINUTE = 60 * 1000;
const ago = (minutes) => new Date(Date.now() - minutes * MINUTE).toISOString();

// The fake: a repo is `{ private, branch, prs }` or `{ fail: sentence }`, and `reads` counts per repo. A PR may carry `unknownReads` (answer `UNKNOWN` that
// many times once `armed`). `writes["merge acme/web#1"]` is a list of answers, taken in order, the last one repeating; none means success.
const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(process.argv[1]);
const file = path.join(dir, 'scenario.json');
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const field = (name) => { const a = args.find((x) => x.startsWith(name + '=')); return a === undefined ? undefined : a.slice(name.length + 1); };
const save = () => fs.writeFileSync(file, JSON.stringify(s));
const log = (line) => fs.appendFileSync(path.join(dir, 'calls.log'), line + '\\n');
const end = (code, stdout, stderr) => { save(); if (stdout) process.stdout.write(stdout); if (stderr) process.stderr.write(stderr); process.exitCode = code; };
const fail = (status, message) => end(1, JSON.stringify({ message }), 'gh: ' + message + (status ? ' (HTTP ' + status + ')' : '') + '\\n');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const endpoint = args.find((a) => a === 'graphql' || a.startsWith('repos/'));

// GitHub answers only what a query asks for, and so does this: a fixture field the query does not select never reaches the tool.
function selection(query) {
  const tokens = query.replace(/\\([^()]*\\)/g, '').match(/\\.\\.\\.|[{}]|\\w+/g);
  let i = tokens.indexOf('{');
  const parse = () => {
    const node = {};
    let last;
    for (i += 1; tokens[i] !== '}'; ) {
      if (tokens[i] === '...') {
        const type = tokens[i + 2];
        i += 3;
        node['...' + type] = parse();
      } else if (tokens[i] === '{') node[last] = parse();
      else {
        last = tokens[i++];
        node[last] = true;
      }
    }
    i += 1;
    return node;
  };
  return parse();
}
function project(value, asked) {
  if (Array.isArray(value)) return value.map((v) => project(v, asked));
  if (value === null || typeof value !== 'object' || asked === true) return value;
  const fields = { ...asked, ...asked['...' + value.__typename] };
  return Object.fromEntries(Object.keys(value).filter((k) => Object.hasOwn(fields, k)).map((k) => [k, project(value[k], fields[k])]));
}

function graphql() {
  const repo = field('owner') + '/' + field('name');
  log('read ' + repo);
  const r = s.repos[repo] ?? { fail: 'Could not resolve to a Repository' };
  if (s.kill && s.kill === repo && s.merged) process.kill(process.ppid, 'SIGKILL');
  if (r.breakState) fs.mkdirSync(path.join(r.breakState, 'state.json', 'x'), { recursive: true });
  if (r.sleep) sleep(r.sleep);
  if (r.failAfterWrite && s.wrote) return fail(502, 'Server Error');
  if (r.fail) return end(1, JSON.stringify({ data: { repository: null }, errors: [{ message: r.fail }] }), 'gh: ' + r.fail + '\\n');
  const prs = r.prs.filter((p) => !p.gone).map((p) => {
    const { unknownReads, gone, ...pr } = p;
    if (p.armed !== false && p.unknownReads > 0) {
      p.unknownReads -= 1;
      return { ...pr, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' };
    }
    return pr;
  });
  const answer = { data: { viewer: { login: 'futin' }, repository: { isPrivate: r.private === true,
    defaultBranchRef: { name: r.branch ?? 'main' }, pullRequests: { totalCount: r.total ?? prs.length, nodes: prs } } } };
  answer.data = project(answer.data, selection(field('query')));
  if (r.errors) answer.errors = r.errors;
  end(r.errors ? 1 : 0, JSON.stringify(answer), r.errors ? 'gh: ' + r.errors[0].message + '\\n' : '');
}

function rest() {
  const put = args.includes('PUT');
  const m = /^repos\\/([^/]+\\/[^/]+)\\/(.*)$/.exec(endpoint);
  const [, repo, rest] = m;
  const note = /^check-runs\\/(\\d+)\\/annotations/.exec(rest);
  if (note) {
    log('annotations ' + repo + ' ' + note[1]);
    if (s.noteSleep) sleep(s.noteSleep);
    const a = s.annotations?.[note[1]];
    const full = (x) => (typeof x === 'string' ? { annotation_level: 'failure', message: x } : x);
    return a === undefined ? fail(404, 'Not Found') : end(0, JSON.stringify(a.map(full)));
  }
  const [, number, op] = /^pulls\\/(\\d+)(?:\\/(merge|update-branch))?$/.exec(rest);
  const prs = s.repos[repo].prs;
  const pr = prs.find((p) => p.number === Number(number));
  if (!put) {
    log('one ' + repo + '#' + number);
    if (s.oneFails > 0) {
      s.oneFails -= 1;
      return fail(502, 'Server Error');
    }
    const said = JSON.stringify({ merged: pr.gone === true, head: { sha: pr.headRefOid } });
    // A merge GitHub finishes late: "late" counts the reads of the PR that still see it open.
    if (pr.late > 0) {
      pr.late -= 1;
      if (pr.late === 0) pr.gone = true;
    }
    return end(0, said);
  }
  const kind = op === 'merge' ? 'merge' : 'update';
  log(kind + ' ' + repo + '#' + number + ' ' + (field('sha') ?? field('expected_head_sha')) + (kind === 'merge' ? ' ' + field('merge_method') : ''));
  const list = s.writes?.[kind + ' ' + repo + '#' + number] ?? [];
  const answer = list.length > 1 ? list.shift() : list[0];
  s.wrote = true;
  // Somebody changing Settings while the run is on this write.
  if (answer?.settings !== undefined) fs.writeFileSync(process.env.BM_PR_MERGE_FILE, answer.settings);
  if (answer?.late) pr.late = answer.late;
  if (answer?.merged) pr.gone = true;
  if (answer?.die) { save(); process.kill(process.ppid, 'SIGKILL'); return; }
  if (answer?.sleep) { save(); sleep(answer.sleep); }
  if (answer && !answer.ok) return fail(answer.status, answer.message);
  if (kind === 'merge') {
    pr.gone = true;
    s.merged = true;
    for (const other of prs) if (other.armed === false) other.armed = true;
  } else {
    pr.mergeStateStatus = 'BLOCKED';
    pr.commits.nodes[0].commit.statusCheckRollup.state = 'PENDING';
  }
  end(0, JSON.stringify({ merged: true }));
}

if (args[0] !== 'api') fail(0, 'unknown command');
else if (endpoint === 'graphql') graphql();
else rest();
`;

let nextSha = 0;
const run = (id, over = {}) => ({
  __typename: 'CheckRun',
  databaseId: id,
  name: 'test',
  status: 'COMPLETED',
  conclusion: 'SUCCESS',
  startedAt: ago(120),
  checkSuite: { status: 'COMPLETED', app: { databaseId: 1 }, workflowRun: { event: 'pull_request', workflow: { databaseId: 2 } } },
  ...over,
});

function pr(number, over = {}) {
  const { checks = [run(number * 10)], rollup = 'SUCCESS', committed = ago(120), commit = {}, repo = 'acme/web', ...rest } = over;
  const sha = rest.headRefOid ?? `sha${number}-${++nextSha}`;
  return {
    number,
    title: `feat: ${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    isDraft: false,
    headRefOid: sha,
    body: '',
    baseRefName: 'main',
    isCrossRepository: false,
    createdAt: ago(500 - number),
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    author: { login: 'futin' },
    labels: { nodes: [] },
    commits: {
      nodes: [
        {
          commit: {
            oid: sha,
            committedDate: committed,
            messageHeadline: 'work',
            parents: { totalCount: 1 },
            committer: { name: 'futin' },
            signature: null,
            statusCheckRollup: { state: rollup, contexts: { totalCount: checks.length, checkRunCountsByState: [], statusContextCountsByState: [], nodes: checks } },
            ...commit,
          },
        },
      ],
    },
    ...rest,
  };
}

const failedPr = (number, over = {}) => pr(number, { checks: [run(number * 10, { conclusion: 'FAILURE' })], rollup: 'FAILURE', mergeStateStatus: 'UNSTABLE', ...over });
const behindPr = (number, over = {}) => pr(number, { mergeStateStatus: 'BEHIND', ...over });
const runningPr = (number, over = {}) =>
  pr(number, { checks: [run(number * 10, { status: 'IN_PROGRESS', conclusion: null, startedAt: ago(40) })], rollup: 'PENDING', mergeStateStatus: 'BLOCKED', ...over });
const NOT_STARTED = 'The job was not started because of an example reason.';

// One machine: temp directory, fake gh, the settings file and the run home.
function machine(t, { settings = { enabled: true, repos: ['acme/web'] }, repos = { 'acme/web': { prs: [pr(1)] } }, ...scenario } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pr-merge-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  const scenarioFile = path.join(bin, 'scenario.json');
  const settingsFile = path.join(dir, 'pr-merge.json');
  const home = path.join(dir, 'home');
  fs.writeFileSync(scenarioFile, JSON.stringify({ repos, ...scenario }));
  if (settings !== null) fs.writeFileSync(settingsFile, typeof settings === 'string' ? settings : JSON.stringify(settings));

  const m = {
    dir,
    home,
    settingsFile,
    run(args = [], env = {}) {
      const r = spawnSync(process.execPath, [CLI, ...args], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          BM_PR_MERGE_FILE: settingsFile,
          BM_PR_MERGE_HOME: home,
          BM_PR_MERGE_PAUSE_MS: '1',
          ...env,
        },
      });
      return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, lines: r.stdout.trimEnd().split('\n') };
    },
    calls() {
      try {
        return fs.readFileSync(path.join(bin, 'calls.log'), 'utf8').trimEnd().split('\n');
      } catch {
        return [];
      }
    },
    writes: () => m.calls().filter((c) => /^(merge|update) /.test(c)),
    forget: () => fs.rmSync(path.join(bin, 'calls.log'), { force: true }),
    log() {
      try {
        return fs.readFileSync(path.join(home, 'log.jsonl'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    state: () => JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')),
    scenario: () => JSON.parse(fs.readFileSync(scenarioFile, 'utf8')),
    set: (change) => {
      const s = m.scenario();
      change(s);
      fs.writeFileSync(scenarioFile, JSON.stringify(s));
    },
  };
  return m;
}

const EVERY = ['--every', '20'];
const entries = (m) => m.log().map(({ outcome, repo, number, title, reason }) => ({ outcome, repo, number, title, reason }));
const entry = (outcome, number, reason = '', repo = 'acme/web') => ({ outcome, repo, number, title: `feat: ${number}`, reason });

test('off: says so, calls nothing and records only the scheduled call', (t) => {
  const m = machine(t, { settings: { enabled: false, repos: ['acme/web'] } });
  fs.mkdirSync(m.home);
  const need = { repo: 'acme/web', number: 9, title: 'x', url: 'u', reason: 'r', sha: 's', since: ago(60), pushed: true, refused: false };
  const lastRun = { at: ago(90), repos: 3 };
  fs.writeFileSync(path.join(m.home, 'state.json'), JSON.stringify({ lastRun, seq: 5, needs: [need] }));
  const r = m.run(EVERY);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'off in Settings\n');
  assert.deepEqual(m.calls(), []);
  const state = m.state();
  assert.equal(state.scheduled.everyMinutes, 20);
  assert.deepEqual(state.lastRun, lastRun);
  assert.deepEqual(state.needs, [need]);
  assert.deepEqual(m.log(), []);
});

test('no settings file is off', (t) => {
  const m = machine(t, { settings: null });
  assert.equal(m.run().stdout, 'off in Settings\n');
  assert.deepEqual(m.calls(), []);
});

test('unreadable settings: no call, and the third scheduled run exits 1', (t) => {
  const m = machine(t, { settings: '{ nope' });
  for (const n of [1, 2]) {
    const r = m.run(EVERY);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.lines.at(-1), /^could not read the settings file: /);
    assert.equal(m.state().readFailures.settings.count, n);
  }
  const third = m.run(EVERY);
  assert.equal(third.status, 1, third.stderr);
  assert.match(third.lines.at(-1), /^could not read the settings file, 3 runs in a row: .+/);
  assert.equal(m.run(EVERY).status, 0);
  assert.deepEqual(m.calls(), []);
  assert.equal(m.state().lastRun, null);
});

test('unreadable settings keep the stored needs', (t) => {
  const m = machine(t, { settings: '[]' });
  fs.mkdirSync(m.home);
  const need = { repo: 'acme/web', number: 9, title: 'x', url: 'u', reason: 'r', sha: 's', since: ago(60 * 30), pushed: false, refused: false };
  fs.writeFileSync(path.join(m.home, 'state.json'), JSON.stringify({ needs: [need] }));
  assert.equal(m.run(EVERY).status, 0);
  assert.deepEqual(m.state().needs, [need]);
});

test('a green PR is squash merged with its head sha and logged once', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1, { headRefOid: 'abc' })] } } });
  const r = m.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.writes(), ['merge acme/web#1 abc squash']);
  assert.deepEqual(entries(m), [entry('merged', 1)]);
  assert.equal(m.state().lastRun.repos, 1);
  assert.equal(m.state().seq, m.log()[0].seq);
  assert.equal(m.state().scheduled, null);
  assert.equal(r.lines[0], 'acme/web: merged 1, updated 0, waiting 0, needs you 0');
});

test('only PRs in scope are touched', (t) => {
  const prs = [pr(1, { isDraft: true }), pr(2, { author: { login: 'other' } }), pr(3, { labels: { nodes: [{ name: 'hold' }] } }), pr(4, { baseRefName: 'dev' })];
  const m = machine(t, { repos: { 'acme/web': { prs } } });
  m.run();
  assert.deepEqual(m.writes(), []);
  assert.deepEqual(m.state().needs, []);
});

test('unstarted checks on a private repo merge without CI when the setting is on', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/web'], mergeUnstarted: true },
    repos: { 'acme/web': { private: true, prs: [failedPr(1)] } },
    annotations: { 10: [NOT_STARTED] },
  });
  assert.equal(m.run().status, 0);
  assert.equal(m.writes().length, 1);
  assert.deepEqual(entries(m), [entry('merged', 1, 'merged without CI')]);
});

test('unstarted checks with the setting off need a person', (t) => {
  const m = machine(t, { repos: { 'acme/web': { private: true, prs: [failedPr(1)] } }, annotations: { 10: [NOT_STARTED] } });
  m.run();
  assert.deepEqual(m.writes(), []);
  assert.deepEqual(entries(m), [entry('needs you', 1, 'GitHub did not start the checks')]);
  assert.equal(m.calls().filter((c) => c.startsWith('annotations ')).length, 1);
});

test('an annotation that cannot be read is a real failure', (t) => {
  const m = machine(t, { settings: { enabled: true, repos: ['acme/web'], mergeUnstarted: true }, repos: { 'acme/web': { private: true, prs: [failedPr(1)] } } });
  m.run();
  assert.deepEqual(m.writes(), []);
  assert.deepEqual(entries(m), [entry('needs you', 1, 'test failed')]);
});

test('a public repo asks for no annotations', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/web'], mergeUnstarted: true },
    repos: { 'acme/web': { prs: [failedPr(1)] } },
    annotations: { 10: [NOT_STARTED] },
  });
  m.run();
  assert.deepEqual(m.calls(), ['read acme/web']);
  assert.deepEqual(entries(m), [entry('needs you', 1, 'test failed')]);
});

test('two green PRs: the older first, with a read between the writes', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(2, { headRefOid: 'b', createdAt: ago(200) }), pr(1, { headRefOid: 'a', createdAt: ago(300) })] } } });
  m.run();
  assert.deepEqual(m.calls(), ['read acme/web', 'merge acme/web#1 a squash', 'read acme/web', 'merge acme/web#2 b squash', 'read acme/web']);
});

for (const branch of ['main', 'trunk']) {
  test(`three behind: one update, was behind ${branch}`, (t) => {
    const prs = [1, 2, 3].map((n) => behindPr(n, { headRefOid: `s${n}`, baseRefName: branch }));
    const m = machine(t, { repos: { 'acme/web': { branch, prs } } });
    const r = m.run();
    assert.deepEqual(m.writes(), ['update acme/web#1 s1']);
    assert.deepEqual(entries(m), [entry('updated', 1, `was behind ${branch}`)]);
    assert.equal(r.lines[0], 'acme/web: merged 0, updated 1, waiting 2, needs you 0');
  });
}

test('no update while another up-to-date PR has checks running', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [runningPr(1), behindPr(2)] } } });
  m.run();
  assert.deepEqual(m.writes(), []);
});

test('a running PR inside the quiet wait holds the update back too', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [behindPr(1), runningPr(2, { committed: ago(1) })] } } });
  m.run();
  assert.deepEqual(m.writes(), []);
});

test('UNKNOWN once after the first merge: the second is still merged in this run', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1), pr(2, { armed: false, unknownReads: 1 })] } } });
  m.run();
  assert.equal(m.writes().length, 2);
});

test('UNKNOWN three times after a merge: it waits', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1), pr(2, { armed: false, unknownReads: 3 })] } } });
  const r = m.run();
  assert.equal(m.writes().length, 1);
  assert.equal(m.calls().filter((c) => c === 'read acme/web').length, 4);
  assert.equal(r.lines[0], 'acme/web: merged 1, updated 0, waiting 1, needs you 0');
});

test('UNKNOWN on the first read of a run is read again too', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1, { unknownReads: 2 })] } } });
  m.run();
  assert.equal(m.writes().length, 1);
});

const MOVED = [
  ['merge', 409, 'Head branch was modified. Review and try the merge again.', () => pr(1)],
  ['merge', 405, 'Base branch was modified. Review and try the merge again.', () => pr(1)],
  ['update', 422, 'expected head sha didn’t match current head ref.', () => behindPr(1)],
  ['update', 422, 'There are no new commits on the base branch.', () => behindPr(1)],
  ['merge', 429, 'Too many requests', () => pr(1)],
  ['merge', 403, 'You have exceeded a secondary rate limit.', () => pr(1)],
  ['merge', 502, 'Server Error', () => pr(1)],
  ['merge', 0, 'connection reset by peer', () => pr(1)],
];
for (const [kind, status, message, make] of MOVED) {
  test(`${kind} answered ${status} "${message}" waits, with no entry`, (t) => {
    // The second PR behind pins that a moved update ends the updating.
    const prs = kind === 'update' ? [make(), behindPr(2)] : [make()];
    const m = machine(t, { repos: { 'acme/web': { prs } }, writes: { [`${kind} acme/web#1`]: [{ status, message }] } });
    const r = m.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(m.writes().length, 1);
    // No HTTP answer and a 5xx say nothing about the merge, so the PR itself is asked.
    assert.equal(m.calls().includes('one acme/web#1'), status === 0 || status === 502);
    // After a lost answer "not merged yet" is no definite no, so the saved merge stays.
    assert.equal(m.state().unsettled.length, status === 0 || status === 502 ? 1 : 0);
    assert.deepEqual(m.log(), []);
    assert.deepEqual(m.state().needs, []);
  });
}

for (const status of [403, 405, 422]) {
  test(`a ${status} refusal needs a person, with GitHub's sentence`, (t) => {
    const m = machine(t, { writes: { 'merge acme/web#1': [{ status, message: 'Resource not accessible by integration' }] } });
    m.run();
    assert.deepEqual(entries(m), [entry('needs you', 1, 'Resource not accessible by integration')]);
    assert.equal(m.state().needs[0].refused, true);
  });
}

test('a refused update tries the next PR behind', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [behindPr(1), behindPr(2), behindPr(3)] } }, writes: { 'update acme/web#1': [{ status: 403, message: 'no' }] } });
  m.run();
  assert.deepEqual(m.writes().map((w) => w.split(' ')[1]), ['acme/web#1', 'acme/web#2']);
});

test('the same refusal over three runs, the middle one reading UNKNOWN, is one entry and one push', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/web'], limit: 1 },
    writes: { 'merge acme/web#1': [{ status: 403, message: 'no' }] },
  });
  const first = m.run(EVERY);
  assert.equal(first.status, 1, first.stderr);
  m.set((s) => (s.repos['acme/web'].prs[0].unknownReads = 3));
  assert.equal(m.run(EVERY).status, 0);
  assert.equal(m.run(EVERY).status, 0);
  assert.equal(m.writes().length, 2);
  assert.deepEqual(entries(m), [entry('needs you', 1, 'no')]);
});

test('a merge with no answer that reads MERGED is logged merged', (t) => {
  const m = machine(t, { writes: { 'merge acme/web#1': [{ merged: true, sleep: 8000 }] } });
  const r = m.run([], { BM_PR_MERGE_CALL_MS: '3000' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(m.calls().includes('one acme/web#1'));
  assert.deepEqual(entries(m), [entry('merged', 1)]);
});

test('two repos, the first unreadable: the second is merged and the failure is logged once', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/api', 'acme/web'] },
    repos: { 'acme/api': { fail: 'Could not resolve to a Repository' }, 'acme/web': { prs: [pr(1)] } },
  });
  const r = m.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.lines[0], 'acme/api: not read: Could not resolve to a Repository');
  assert.equal(m.writes().length, 1);
  const notRead = { outcome: 'not read', repo: 'acme/api', number: null, title: 'Could not read this repo', reason: 'Could not resolve to a Repository' };
  assert.deepEqual(entries(m), [notRead, entry('merged', 1)]);
  assert.equal(m.state().lastRun.repos, 1);
  m.run();
  m.run(EVERY);
  assert.equal(m.log().length, 2);
});

test('any GraphQL error makes the repo unreadable, even beside data', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1)], errors: [{ message: 'Resource not accessible' }] } } });
  const r = m.run();
  assert.deepEqual(m.writes(), []);
  assert.equal(r.lines[0], 'acme/web: not read: Resource not accessible');
});

test('dry run: decisions only, while off, with no file touched', (t) => {
  const prs = [pr(1), behindPr(2), behindPr(3), failedPr(4)];
  const m = machine(t, { settings: { enabled: false, repos: ['acme/web'] }, repos: { 'acme/web': { prs } } });
  const before = fs.readFileSync(m.settingsFile, 'utf8');
  const r = m.run(['--dry-run', ...EVERY]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /acme\/web#1 would merge/);
  assert.match(r.stdout, /acme\/web#2 would update: was behind main/);
  assert.match(r.stdout, /acme\/web#3 update later: was behind main/);
  assert.match(r.stdout, /acme\/web#4 needs you: test failed/);
  assert.deepEqual(m.writes(), []);
  assert.equal(fs.existsSync(m.home), false);
  assert.equal(fs.readFileSync(m.settingsFile, 'utf8'), before);
});

test('dry run with repos named and no settings file', (t) => {
  const m = machine(t, { settings: null, repos: { 'acme/api': { prs: [pr(1, { repo: 'acme/api' })] } } });
  const r = m.run(['--dry-run', 'acme/api']);
  assert.match(r.stdout, /acme\/api#1 would merge/);
  assert.equal(fs.existsSync(m.settingsFile), false);
  assert.equal(fs.existsSync(m.home), false);
});

test('dry run leaves a damaged state file where it is', (t) => {
  const m = machine(t);
  fs.mkdirSync(m.home);
  fs.writeFileSync(path.join(m.home, 'state.json'), 'nope');
  assert.equal(m.run(['--dry-run']).status, 0);
  assert.deepEqual(fs.readdirSync(m.home), ['state.json']);
});

test('killed after a merge: the entry is there, and the next run neither loses nor repeats it', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1), pr(2, { mergeStateStatus: 'BLOCKED', checks: [] })] } }, kill: 'acme/web' });
  const first = m.run();
  assert.equal(first.signal, 'SIGKILL');
  assert.deepEqual(entries(m), [entry('merged', 1)]);
  assert.equal(m.state().seq, m.log()[0].seq);
  const lock = path.join(m.home, 'lock');
  fs.writeFileSync(lock, JSON.stringify({ ...JSON.parse(fs.readFileSync(lock, 'utf8')), at: ago(16) }));
  m.set((s) => delete s.kill);
  const second = m.run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(entries(m).filter((e) => e.outcome === 'merged').length, 1);
  assert.equal(fs.existsSync(lock), false);
});

test('a run by hand moves lastRun and leaves the scheduled call', (t) => {
  const m = machine(t);
  m.run(EVERY);
  const { scheduled, lastRun } = m.state();
  assert.equal(scheduled.everyMinutes, 20);
  spawnSync(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)']);
  m.run();
  assert.deepEqual(m.state().scheduled, scheduled);
  assert.ok(m.state().lastRun.at > lastRun.at);
});

test('a held lock: says so, calls nothing and writes nothing', (t) => {
  const m = machine(t);
  fs.mkdirSync(m.home);
  const lock = JSON.stringify({ sessionId: 'other', at: ago(14) });
  fs.writeFileSync(path.join(m.home, 'lock'), lock);
  const r = m.run(EVERY);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'another run is going\n');
  assert.deepEqual(m.calls(), []);
  assert.deepEqual(fs.readdirSync(m.home), ['lock']);
  assert.equal(fs.readFileSync(path.join(m.home, 'lock'), 'utf8'), lock);
});

test('the lock is gone after a run, and after a run that threw', (t) => {
  const m = machine(t);
  m.run();
  assert.equal(fs.existsSync(path.join(m.home, 'lock')), false);
  m.set((s) => (s.repos['acme/web'].breakState = m.home));
  fs.rmSync(path.join(m.home, 'state.json'));
  const r = m.run();
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(path.join(m.home, 'lock')), false);
});

// A schedule's page shows only the last line of a run, so a run over several repos ends with what it did in all of them.
test('several repos: the last line is the total, with the merged PRs named', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/api', 'acme/web', 'acme/zoo'] },
    repos: { 'acme/api': { prs: [pr(1), pr(2)] }, 'acme/web': { prs: [pr(3), behindPr(4)] }, 'acme/zoo': { prs: [runningPr(5)] } },
  });
  const r = m.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.lines.length, 4, r.stdout);
  assert.equal(r.lines[2], 'acme/zoo: merged 0, updated 0, waiting 1, needs you 0');
  assert.equal(r.lines.at(-1), 'all 3 repos: merged 3 (acme/api#1, acme/api#2, acme/web#3), updated 1, waiting 1, needs you 0');
});

test('several repos with nothing to do: the total says so and names nothing', (t) => {
  const m = machine(t, { settings: { enabled: true, repos: ['acme/api', 'acme/web'] }, repos: { 'acme/api': { prs: [] }, 'acme/web': { prs: [] } } });
  assert.equal(m.run().lines.at(-1), 'all 2 repos: merged 0, updated 0, waiting 0, needs you 0');
});

test('one repo prints no total', (t) => {
  assert.deepEqual(machine(t).run().lines, ['acme/web: merged 1, updated 0, waiting 0, needs you 0']);
});

test('the total says how many repos it does not cover', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/api', 'acme/web'] },
    repos: { 'acme/api': { fail: 'Could not resolve to a Repository' }, 'acme/web': { prs: [pr(1)] } },
  });
  assert.equal(m.run().lines.at(-1), '1 of 2 repos: merged 1 (acme/web#1), updated 0, waiting 0, needs you 0');
});

test('the total names a merge settled from an earlier run, and the needs list still comes after it', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/api', 'acme/web'] },
    repos: { 'acme/api': { prs: [failedPr(7)] }, 'acme/web': { prs: [gonePr()] } },
  });
  leave(m, { unsettled: [leftover()] });
  const r = m.run();
  assert.deepEqual(r.lines.slice(2, 4), ['all 2 repos: merged 1 (acme/web#1), updated 0, waiting 0, needs you 1', '1 PR needs you:']);
});

test('past the budget a repo not reached keeps its needs and is not "not read"', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/web', 'acme/api'] },
    repos: { 'acme/web': { prs: [pr(1)], sleep: 2500 }, 'acme/api': { prs: [] } },
  });
  fs.mkdirSync(m.home);
  const need = { repo: 'acme/api', number: 9, title: 'x', url: 'u', reason: 'r', sha: 's', since: ago(60), pushed: true, refused: false };
  fs.writeFileSync(path.join(m.home, 'state.json'), JSON.stringify({ needs: [need], readFailures: { 'acme/api': { count: 2, pushed: false } } }));
  const r = m.run(EVERY, { BM_PR_MERGE_BUDGET_MS: '2000' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.calls(), ['read acme/web']);
  assert.equal(r.lines[1], 'acme/api: not reached');
  assert.deepEqual(m.state().needs, [need]);
  assert.deepEqual(m.state().readFailures, { 'acme/api': { count: 2, pushed: false } });
  assert.deepEqual(m.log(), []);
});

test('the needs list comes last and exit 1 ends with the PR link', (t) => {
  const m = machine(t, { settings: { enabled: true, repos: ['acme/web'], limit: 1 }, repos: { 'acme/web': { prs: [pr(1, { reviewDecision: 'CHANGES_REQUESTED' })] } } });
  const r = m.run(EVERY);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(r.lines.slice(0, 2), ['acme/web: merged 0, updated 0, waiting 0, needs you 1', '1 PR needs you:']);
  assert.match(r.lines.at(-1), /^https:\/\/github\.com\/acme\/web\/pull\/1 · changes requested · /);
  assert.equal(m.run(EVERY).status, 0);
});

test('no gh on PATH: every repo is not read, with no stack trace', (t) => {
  const m = machine(t, { settings: { enabled: true, repos: ['acme/web', 'acme/api'] } });
  const empty = path.join(m.dir, 'empty');
  fs.mkdirSync(empty);
  const r = m.run([], { PATH: empty });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.lines[0], /^acme\/web: not read: .*gh/);
  assert.match(r.lines[1], /^acme\/api: not read: .*gh/);
  assert.equal(r.stderr, '');
});

test("a repo's third failed scheduled read ends the output with the could-not-read line", (t) => {
  const m = machine(t, { repos: { 'acme/web': { fail: 'Bad credentials' } } });
  assert.equal(m.run(EVERY).status, 0);
  assert.equal(m.run().status, 0);
  assert.equal(m.run(EVERY).status, 0);
  const third = m.run(EVERY);
  assert.equal(third.status, 1, third.stderr);
  assert.equal(third.lines.at(-1), 'could not read acme/web, 3 runs in a row: Bad credentials');
  assert.equal(m.run(EVERY).status, 0);
  assert.equal(m.log().length, 1);
});

test('a green PR pushed 20 minutes ago waits at a quiet wait of 30 and merges at 15', (t) => {
  const prs = () => ({ 'acme/web': { prs: [pr(1, { committed: ago(20), createdAt: ago(20), checks: [run(10, { startedAt: ago(19) })] })] } });
  const at = (quietMinutes) => {
    const m = machine(t, { settings: { enabled: true, repos: ['acme/web'], quietMinutes }, repos: prs() });
    m.run();
    return m.writes().length;
  };
  assert.equal(at(30), 0);
  assert.equal(at(15), 1);
});

const BLOCKED = {
  draft: { isDraft: true },
  'a fork head': { isCrossRepository: true },
  'a hold label': { labels: { nodes: [{ name: 'hold' }] } },
  'another base': { baseRefName: 'dev' },
  'another author': { author: { login: 'other' } },
  conflicting: { mergeable: 'CONFLICTING' },
  dirty: { mergeStateStatus: 'DIRTY' },
  'changes requested': { reviewDecision: 'CHANGES_REQUESTED' },
  'open review findings': { body: '## Open findings\n\n- one' },
  'a commit oid that is not the head': { commit: { oid: 'other' } },
  'no commit oid': { commit: { oid: null } },
  'a check list longer than what was read': {
    commit: { statusCheckRollup: { state: 'FAILURE', contexts: { totalCount: 2, checkRunCountsByState: [], statusContextCountsByState: [], nodes: [run(10)] } } },
  },
  // One workflow on two events runs twice on one commit: the newer green run must not stand for the other's failure.
  'a failure on another event': {
    checks: [
      run(10, { conclusion: 'FAILURE', checkSuite: { status: 'COMPLETED', app: { databaseId: 1 }, workflowRun: { event: 'push', databaseId: 3, workflow: { databaseId: 2 } } } }),
      run(11),
    ],
  },
};
for (const [name, over] of Object.entries(BLOCKED)) {
  test(`not merged: ${name}`, (t) => {
    const m = machine(t, { repos: { 'acme/web': { prs: [pr(1, over)] } } });
    const r = m.run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(m.writes(), []);
    assert.equal(r.lines[0].startsWith('acme/web: merged 0, updated 0'), true, r.lines[0]);
  });
}

test('an update-branch commit is recognised from the answer, and skips the quiet wait', (t) => {
  const commit = { messageHeadline: "Merge branch 'main' into feat/x", parents: { totalCount: 2 }, committer: { name: 'GitHub' }, signature: { wasSignedByGitHub: true } };
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1, { committed: ago(2), commit })] } } });
  m.run();
  assert.equal(m.writes().length, 1);
});

test('a rerun on the same event replaces the failure it reran', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1, { checks: [run(10, { conclusion: 'FAILURE' }), run(11)] })] } } });
  m.run();
  assert.equal(m.writes().length, 1);
});

test('only a failure annotation says a check did not start', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/web'], mergeUnstarted: true },
    repos: { 'acme/web': { private: true, prs: [failedPr(1)] } },
    annotations: { 10: [{ annotation_level: 'warning', message: NOT_STARTED }, 'Process completed with exit code 1.'] },
  });
  m.run();
  assert.deepEqual(m.writes(), []);
});

test('a re-read that fails after a write keeps the last good read', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1), pr(2)], failAfterWrite: true } } });
  const r = m.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(m.writes().length, 1);
  assert.equal(r.lines[0], 'acme/web: merged 1, updated 0, waiting 1, needs you 0');
});

test('a merge refused because it was already merged needs nobody, even when the re-read fails', (t) => {
  const m = machine(t, {
    repos: { 'acme/web': { prs: [pr(1)], failAfterWrite: true } },
    writes: { 'merge acme/web#1': [{ status: 405, message: 'Pull Request is not mergeable', merged: true }] },
  });
  assert.equal(m.run().status, 0);
  assert.deepEqual(m.log(), []);
  assert.deepEqual(m.state().needs, []);
});

// A merge whose outcome is unknown: saved before the PUT, settled by number later.
const LOST = { 'merge acme/web#1': [{ status: 502, message: 'Server Error', merged: true }] };
const merged = (m) => entries(m).filter((e) => e.outcome === 'merged');

test('the answer lost and the confirming read failing: the next run logs the merge exactly once', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/web'], mergeUnstarted: true },
    repos: { 'acme/web': { private: true, prs: [failedPr(1, { headRefOid: 'abc' })] } },
    annotations: { 10: [NOT_STARTED] },
    writes: LOST,
    oneFails: 99,
  });
  assert.equal(m.run().status, 0);
  assert.deepEqual(m.log(), []);
  const [saved] = m.state().unsettled;
  assert.deepEqual({ ...saved, at: null }, { repo: 'acme/web', number: 1, title: 'feat: 1', url: 'https://github.com/acme/web/pull/1', sha: 'abc', withoutCi: true, at: null });
  // Still no answer: "could not ask" is not "not merged".
  m.run();
  assert.equal(m.state().unsettled.length, 1);
  m.set((s) => (s.oneFails = 0));
  m.forget();
  m.run();
  assert.deepEqual(m.calls(), ['one acme/web#1', 'read acme/web']);
  assert.deepEqual(entries(m), [entry('merged', 1, 'merged without CI')]);
  assert.equal(m.log()[0].at, saved.at);
  assert.deepEqual(m.state().unsettled, []);
  m.run();
  assert.equal(merged(m).length, 1);
});

test('a confirm that fails once is asked again at the end of the repo', (t) => {
  const m = machine(t, { writes: LOST, oneFails: 1 });
  const r = m.run();
  assert.deepEqual(entries(m), [entry('merged', 1)]);
  assert.deepEqual(m.state().unsettled, []);
  assert.equal(r.lines[0], 'acme/web: merged 1, updated 0, waiting 0, needs you 0');
});

test('killed between the PUT and the log: the next run logs it exactly once', (t) => {
  const m = machine(t, { writes: { 'merge acme/web#1': [{ merged: true, die: true }] } });
  assert.equal(m.run().signal, 'SIGKILL');
  assert.deepEqual(m.log(), []);
  assert.equal(m.state().unsettled.length, 1);
  fs.rmSync(path.join(m.home, 'lock'));
  assert.equal(m.run().status, 0);
  m.run();
  assert.deepEqual(entries(m), [entry('merged', 1)]);
  assert.deepEqual(m.state().unsettled, []);
});

const leftover = (over = {}) => ({ repo: 'acme/web', number: 1, title: 'feat: 1', url: 'u', sha: 'abc', withoutCi: false, at: ago(30), ...over });
const leave = (m, state) => {
  fs.mkdirSync(m.home);
  fs.writeFileSync(path.join(m.home, 'state.json'), JSON.stringify(state));
};
const gonePr = (over = {}) => pr(1, { headRefOid: 'abc', gone: true, ...over });

test('killed between the log and the state: the line is not written twice', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [gonePr()] } } });
  leave(m, { unsettled: [leftover()] });
  fs.writeFileSync(path.join(m.home, 'log.jsonl'), JSON.stringify({ seq: 1, at: ago(30), ...entry('merged', 1) }) + '\n');
  m.run();
  assert.equal(m.log().length, 1);
  assert.deepEqual(m.state().unsettled, []);
});

test('a leftover merged at another head was not ours', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [gonePr({ headRefOid: 'def' })] } } });
  leave(m, { unsettled: [leftover()] });
  m.run();
  assert.deepEqual(m.log(), []);
  assert.deepEqual(m.state().unsettled, []);
});

const OFF_LIST = [
  { name: 'merged', oneFails: 0, age: 30, logged: [entry('merged', 1)], kept: 0 },
  { name: 'no answer, kept', oneFails: 99, age: 23 * 60, logged: [], kept: 1 },
  { name: 'no answer for a day, dropped', oneFails: 99, age: 25 * 60, logged: [], kept: 0 },
];
for (const { name, oneFails, age, logged, kept } of OFF_LIST) {
  test(`a leftover for a repo off the list: ${name}`, (t) => {
    const m = machine(t, { settings: { enabled: true, repos: [] }, repos: { 'acme/web': { prs: [gonePr()] } }, oneFails });
    leave(m, { unsettled: [leftover({ at: ago(age) })] });
    assert.equal(m.run().status, 0);
    assert.deepEqual(m.calls(), ['one acme/web#1']);
    assert.deepEqual(entries(m), logged);
    assert.equal(m.state().unsettled.length, kept);
  });
}

// A 504 says nothing: GitHub may finish the merge after the read that still saw the PR open.
const TIMED_OUT = { status: 504, message: 'Gateway Timeout' };
for (const [late, when] of [[1, 'in this run'], [2, 'in the next run']]) {
  test(`a merge that lands after the confirming read is logged exactly once, ${when}`, (t) => {
    const m = machine(t, { writes: { 'merge acme/web#1': [{ ...TIMED_OUT, late }] } });
    assert.equal(m.run().status, 0);
    assert.equal(merged(m).length, late === 1 ? 1 : 0);
    m.run();
    m.run();
    assert.deepEqual(entries(m), [entry('merged', 1)]);
    assert.deepEqual(m.state().unsettled, []);
  });
}

test('a 504 on a PR that stays open: the next run drops the saved merge and merges it, with one line', (t) => {
  const m = machine(t, { writes: { 'merge acme/web#1': [TIMED_OUT, { ok: true }] } });
  const r = m.run();
  assert.equal(r.lines[0], 'acme/web: merged 0, updated 0, waiting 1, needs you 0');
  assert.equal(m.writes().length, 1);
  assert.deepEqual(m.log(), []);
  assert.equal(m.state().unsettled.length, 1);
  m.forget();
  m.run();
  assert.deepEqual(m.calls().slice(0, 2), ['one acme/web#1', 'read acme/web']);
  assert.equal(m.writes().length, 1);
  assert.deepEqual(entries(m), [entry('merged', 1)]);
  assert.deepEqual(m.state().unsettled, []);
});

test('a dry run settles nothing', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [gonePr()] } } });
  leave(m, { unsettled: [leftover()] });
  m.run(['--dry-run']);
  assert.deepEqual(m.calls(), ['read acme/web']);
  assert.deepEqual(fs.readdirSync(m.home), ['state.json']);
});

for (const args of [['--every', '0'], ['--every', 'x'], ['--every'], ['acme/web'], ['--dry-run', 'nope'], ['--dry-run', 'acme/..'], ['--zzz-nope']]) {
  test(`usage: ${args.join(' ')} exits 2`, (t) => {
    const m = machine(t);
    const r = m.run(args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /usage: pr-merge\.mjs/);
    assert.deepEqual(m.calls(), []);
    assert.equal(fs.existsSync(m.home), false);
  });
}

const OK_THEN = (settings) => ({ 'merge acme/web#1': [{ ok: true, settings }] });
const STOPPED = [
  ['the switch turned off', JSON.stringify({ enabled: false, repos: ['acme/web', 'acme/api'] }), 'stopped: merging was turned off in Settings during this run'],
  ['the file unreadable', '{ nope', 'stopped: the settings file could not be read during this run'],
];
for (const [name, after, line] of STOPPED) {
  test(`${name} between two merges: one merge, and no further call for a repo not reached`, (t) => {
    const m = machine(t, {
      settings: { enabled: true, repos: ['acme/web', 'acme/api'] },
      repos: { 'acme/web': { prs: [pr(1), pr(2)] }, 'acme/api': { prs: [pr(3, { repo: 'acme/api' })] } },
      writes: OK_THEN(after),
    });
    fs.mkdirSync(m.home);
    const need = { repo: 'acme/api', number: 9, title: 'x', url: 'u', reason: 'r', sha: 's', since: ago(60), pushed: true, refused: false };
    fs.writeFileSync(path.join(m.home, 'state.json'), JSON.stringify({ needs: [need] }));
    const r = m.run(EVERY);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(m.writes().length, 1);
    assert.ok(!m.calls().includes('read acme/api'));
    assert.ok(r.lines.includes(line), r.stdout);
    assert.deepEqual(entries(m), [entry('merged', 1)]);
    assert.deepEqual(m.state().unsettled, []);
    assert.deepEqual(m.state().needs, [need]);
  });
}

test('the repo taken off the list between two merges: one merge there, and the next repo goes on', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/web', 'acme/api'] },
    repos: { 'acme/web': { prs: [pr(1), pr(2)] }, 'acme/api': { prs: [pr(3, { repo: 'acme/api' })] } },
    writes: OK_THEN(JSON.stringify({ enabled: true, repos: ['acme/api'] })),
  });
  const r = m.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.writes().map((w) => w.split(' ')[1]), ['acme/web#1', 'acme/api#3']);
  assert.ok(r.lines.includes('stopped: acme/web was taken off the list in Settings during this run'), r.stdout);
  assert.deepEqual(m.state().unsettled, []);
});

test('the switch turned off before an update: no update-branch', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1), behindPr(2)] } }, writes: OK_THEN(JSON.stringify({ enabled: false, repos: ['acme/web'] })) });
  m.run();
  assert.equal(m.writes().length, 1);
});

test('a conflict, then UNKNOWN past the re-reads, then the conflict again: one line, one push, the same since', (t) => {
  const m = machine(t, { settings: { enabled: true, repos: ['acme/web'], limit: 1 }, repos: { 'acme/web': { prs: [pr(1, { mergeable: 'CONFLICTING' })] } } });
  assert.equal(m.run(EVERY).status, 1);
  const [first] = m.state().needs;
  m.set((s) => (s.repos['acme/web'].prs[0].unknownReads = 3));
  assert.equal(m.run(EVERY).status, 0);
  assert.deepEqual(m.state().needs, [first]);
  assert.equal(m.run(EVERY).status, 0);
  assert.deepEqual(m.state().needs, [first]);
  assert.deepEqual(entries(m), [entry('needs you', 1, 'conflicts with main')]);
});

test('UNKNOWN in mergeStateStatus alone is read again too', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1, { mergeStateStatus: 'UNKNOWN' })] } } });
  m.run();
  assert.equal(m.calls().filter((c) => c === 'read acme/web').length, 3);
});

test('a green list in a workflow run that is not finished waits, and merges once it is', (t) => {
  const suite = (status) => ({ status, app: { databaseId: 1 }, workflowRun: { event: 'pull_request', workflow: { databaseId: 2 } } });
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1, { checks: [run(10, { checkSuite: suite('IN_PROGRESS') })] })] } } });
  m.run();
  assert.deepEqual(m.writes(), []);
  m.set((s) => (s.repos['acme/web'].prs[0].commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0].checkSuite.status = 'COMPLETED'));
  m.run();
  assert.equal(m.writes().length, 1);
});

test('the scheduled call is on disk before the first read', (t) => {
  const m = machine(t, { kill: 'acme/web', merged: true });
  assert.equal(m.run(EVERY).signal, 'SIGKILL');
  assert.equal(m.state().scheduled.everyMinutes, 20);
});

test('more than 100 open PRs: the line says how many were read', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1, { isDraft: true })], total: 130 } } });
  assert.equal(m.run().lines[0], 'acme/web: merged 0, updated 0, waiting 0, needs you 0; 130 open PRs, only the oldest 1 read');
  assert.match(m.run(['--dry-run']).stdout, /^acme\/web: 0 in scope; 130 open PRs, only the oldest 1 read$/m);
});

// ---- Merge without CI turned off during a run.

const UNSTARTED_TWO = (writes) => ({
  settings: { enabled: true, repos: ['acme/web'], mergeUnstarted: true },
  repos: { 'acme/web': { private: true, prs: [failedPr(1), failedPr(2), pr(3)] } },
  annotations: { 10: [NOT_STARTED], 20: [NOT_STARTED] },
  writes,
});

test('mergeUnstarted turned off during a run: no further merge without CI, nothing logged for it, and the rest goes on', (t) => {
  const off = JSON.stringify({ enabled: true, repos: ['acme/web'], mergeUnstarted: false });
  const m = machine(t, UNSTARTED_TWO(OK_THEN(off)));
  const r = m.run(EVERY);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.writes().map((w) => w.split(' ')[1]), ['acme/web#1', 'acme/web#3']);
  assert.deepEqual(entries(m), [entry('merged', 1, 'merged without CI'), entry('merged', 3)]);
  assert.deepEqual(m.state().needs, []);
  assert.deepEqual(m.state().unsettled, []);
  assert.equal(r.lines[0], 'acme/web: merged 2, updated 0, waiting 1, needs you 0');
});

test('mergeUnstarted turned on during a run changes nothing in that run', (t) => {
  const on = JSON.stringify({ enabled: true, repos: ['acme/web'], mergeUnstarted: true });
  const m = machine(t, { ...UNSTARTED_TWO({ 'merge acme/web#3': [{ ok: true, settings: on }] }), settings: { enabled: true, repos: ['acme/web'] } });
  m.run();
  assert.deepEqual(m.writes().map((w) => w.split(' ')[1]), ['acme/web#3']);
});

test('the list respelled during a run stops nothing', (t) => {
  const respelled = JSON.stringify({ enabled: true, repos: ['Acme/Web'] });
  const m = machine(t, { repos: { 'acme/web': { prs: [pr(1), pr(2)] } }, writes: OK_THEN(respelled) });
  m.run();
  assert.equal(m.writes().length, 2);
});

test('a dry run that names a repo twice under two spellings reads it once', (t) => {
  const m = machine(t);
  const r = m.run(['--dry-run', 'acme/web', 'Acme/Web']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.calls(), ['read acme/web']);
});

test('a merge settled at the start of a run is counted', (t) => {
  const m = machine(t, { repos: { 'acme/web': { prs: [gonePr()] } } });
  leave(m, { unsettled: [leftover()] });
  assert.equal(m.run().lines[0], 'acme/web: merged 1, updated 0, waiting 0, needs you 0');
});

test('a branch that is behind with running checks does not hold back the update of another', (t) => {
  const busy = runningPr(1, { mergeStateStatus: 'BEHIND' });
  const m = machine(t, { repos: { 'acme/web': { prs: [busy, behindPr(2)] } } });
  m.run();
  assert.deepEqual(m.writes().map((w) => w.split(' ').slice(0, 2).join(' ')), ['update acme/web#2']);
});

// The annotations of a second failed check are not asked for once the time is up: a verdict without them would report a failure that may be none.
test('the time running out between two annotation reads is "not reached", and no failure is logged', (t) => {
  const checks = [run(10, { name: 'a', conclusion: 'FAILURE' }), run(11, { name: 'b', conclusion: 'FAILURE' })];
  const m = machine(t, {
    repos: { 'acme/web': { private: true, prs: [failedPr(1, { checks })] } },
    annotations: { 10: [NOT_STARTED], 11: [NOT_STARTED] },
    noteSleep: 6000,
  });
  const r = m.run(EVERY, { BM_PR_MERGE_BUDGET_MS: '5000' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.calls(), ['read acme/web', 'annotations acme/web 10']);
  assert.equal(r.lines[0], 'acme/web: not reached');
  assert.deepEqual(m.log(), []);
});

test('the stuck hours in Settings are the ones the push goes by', (t) => {
  const m = machine(t, {
    settings: { enabled: true, repos: ['acme/web'], limit: 3, stuckHours: 6 },
    repos: { 'acme/web': { prs: [pr(1, { reviewDecision: 'CHANGES_REQUESTED', headRefOid: 'abc' })] } },
  });
  const need = { repo: 'acme/web', number: 1, title: 'feat: 1', url: 'u', reason: 'changes requested', sha: 'abc', since: ago(7 * 60), pushed: false, refused: false };
  leave(m, { needs: [need] });
  assert.equal(m.run(EVERY).status, 1);
});
