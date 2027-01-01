// Cases for the verdict rules of `pr-merge-lib.mjs`: which pull requests the merge job may touch, and what it does with each. Every fixture is a green,
// mergeable, hour-old PR with only the field under test changed, so a case fails for the one reason it names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendLog,
  checksOf,
  countReads,
  updateTarget,
  writeAnswer,
  inScope,
  isUnstarted,
  isUpdateBranchCommit,
  lastPushAt,
  mergeNeeds,
  needsReport,
  notify,
  prMergeFile,
  prMergeHome,
  readLog,
  readSettings,
  readState,
  runningUpToDate,
  verdictOf,
  writeState
} from './pr-merge-lib.mjs';

const NOW = Date.parse('2027-01-01T12:00:00.000Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const ago = (ms) => new Date(NOW - ms).toISOString();
const UNSTARTED = 'The job was not started because of an example reason.';
const ME = { login: 'futin', defaultBranch: 'main' };

let nextId = 1;
function run(name, over = {}) {
  const { workflow = 1, app = 1, event = 'pull_request', ...rest } = over;
  return {
    __typename: 'CheckRun',
    databaseId: nextId++,
    name,
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    startedAt: ago(HOUR),
    checkSuite: { status: 'COMPLETED', app: { databaseId: app }, workflowRun: { event, workflow: { databaseId: workflow } } },
    ...rest
  };
}
const running = (name, startedMsAgo) => run(name, { status: 'IN_PROGRESS', conclusion: null, startedAt: ago(startedMsAgo) });
const failed = (name, over = {}) => run(name, { conclusion: 'FAILURE', ...over });

function rollup(nodes, over = {}) {
  return { state: 'SUCCESS', contexts: { totalCount: nodes.length, checkRunCountsByState: [], statusContextCountsByState: [], nodes }, ...over };
}

/** `commit` and `checks` override the head commit and its check list; `rollup` replaces the whole rollup. */
function pr({ commit = {}, checks, rollup: whole, ...over } = {}) {
  return {
    number: 7,
    title: 'feat: a thing',
    url: 'https://github.com/acme/web/pull/7',
    body: 'Does a thing.',
    isDraft: false,
    isCrossRepository: false,
    baseRefName: 'main',
    headRefOid: 'a'.repeat(40),
    createdAt: ago(HOUR),
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    author: { login: 'futin' },
    labels: { nodes: [] },
    commits: {
      nodes: [
        {
          commit: {
            oid: 'a'.repeat(40),
            committedDate: ago(HOUR),
            committer: { name: 'futin' },
            signature: null,
            parents: { totalCount: 1 },
            messageHeadline: 'feat: a thing',
            statusCheckRollup: whole !== undefined ? whole : rollup(checks ?? [run('test')]),
            ...commit
          }
        }
      ]
    },
    ...over
  };
}

const verdict = (p, over = {}) => verdictOf(p, { now: NOW, quietMinutes: 30, unstarted: false, mergeUnstarted: false, ...over });
const is = (p, word, reason = '', over = {}) => assert.deepEqual(verdict(p, over), { verdict: word, reason, withoutCi: false });

test('scope: an open own PR on the default branch is in', () => {
  assert.equal(inScope(pr(), ME), true);
});

test('scope: draft, another author, a fork head, another base and a hold label are out', () => {
  const out = {
    draft: { isDraft: true },
    'another author': { author: { login: 'someone' } },
    'no author': { author: null },
    fork: { isCrossRepository: true },
    'base release': { baseRefName: 'release' },
    hold: { labels: { nodes: [{ name: 'ci' }, { name: 'hold' }] } },
    Hold: { labels: { nodes: [{ name: 'Hold' }] } }
  };
  for (const [name, over] of Object.entries(out)) assert.equal(inScope(pr(over), ME), false, name);
});

test('lastPushAt takes the latest of commit date, opening and first check', () => {
  const at = (commitAgo, createdAgo, startAgo) =>
    lastPushAt(pr({ commit: { committedDate: ago(commitAgo) }, createdAt: ago(createdAgo), checks: [run('test', { startedAt: ago(startAgo) })] }));
  assert.equal(at(1 * MIN, 5 * MIN, 5 * MIN), NOW - 1 * MIN);
  assert.equal(at(5 * MIN, 2 * MIN, 5 * MIN), NOW - 2 * MIN);
  assert.equal(at(5 * MIN, 5 * MIN, 3 * MIN), NOW - 3 * MIN);
});

test('lastPushAt: the first check, not a later one, and no check is no moment', () => {
  const p = pr({ checks: [run('a', { startedAt: ago(50 * MIN) }), run('b', { startedAt: ago(2 * MIN) }), run('c', { startedAt: null })] });
  assert.equal(lastPushAt(p), NOW - 50 * MIN);
  assert.equal(lastPushAt(pr({ rollup: null })), NOW - HOUR);
});

test('quiet wait: 29 min 59 s waits, 30 min merges', () => {
  const pushed = (ms) => pr({ commit: { committedDate: ago(ms) } });
  is(pushed(30 * MIN - 1000), 'wait');
  is(pushed(30 * MIN), 'merge');
});

test('quiet wait: an old commit in a PR opened 10 min ago waits', () => {
  is(pr({ commit: { committedDate: ago(5 * HOUR) }, createdAt: ago(10 * MIN), checks: [run('test', { startedAt: ago(5 * HOUR) })] }), 'wait');
});

// The SHA a write sends guards the commit that was judged, so a head commit that is not that one decides nothing.
test('a head commit whose oid is missing or differs from the head waits, whatever else it says', () => {
  for (const oid of [undefined, null, '', 'b'.repeat(40)]) {
    is(pr({ commit: { oid } }), 'wait');
    is(pr({ commit: { oid }, mergeStateStatus: 'BEHIND' }), 'wait');
    is(pr({ commit: { oid }, mergeable: 'CONFLICTING' }), 'wait');
    is(pr({ commit: { oid }, checks: [failed('test')] }), 'wait');
    is(pr({ commit: updateCommit({ oid }) }), 'wait');
  }
  is(pr({ headRefOid: undefined, commit: { oid: undefined } }), 'wait');
});

test('quiet wait beats a red check', () => {
  is(pr({ commit: { committedDate: ago(5 * MIN) }, checks: [failed('test')] }), 'wait');
});

const updateCommit = (over = {}) => ({
  committedDate: ago(2 * MIN),
  committer: { name: 'GitHub' },
  signature: { wasSignedByGitHub: true },
  parents: { totalCount: 2 },
  messageHeadline: "Merge branch 'main' into feat/x",
  ...over
});

test('an update-branch commit skips the quiet wait', () => {
  const p = pr({ commit: updateCommit() });
  assert.equal(isUpdateBranchCommit(p), true);
  is(p, 'merge');
});

test('anything short of an update-branch commit waits', () => {
  const near = {
    committer: { committer: { name: 'futin' } },
    unsigned: { signature: null },
    'signed elsewhere': { signature: { wasSignedByGitHub: false } },
    'one parent': { parents: { totalCount: 1 } },
    title: { messageHeadline: 'Merge pull request #3 from acme/x' },
    'another base': { messageHeadline: "Merge branch 'release' into feat/x" }
  };
  for (const [name, over] of Object.entries(near)) {
    const p = pr({ commit: updateCommit(over) });
    assert.equal(isUpdateBranchCommit(p), false, name);
    assert.equal(verdict(p).verdict, 'wait', name);
  }
});

test('an update-branch commit with no checks waits, then asks for a person', () => {
  const bare = (ms) => pr({ createdAt: ago(5 * HOUR), commit: updateCommit({ committedDate: ago(ms), statusCheckRollup: null }) });
  is(bare(2 * MIN), 'wait');
  is(bare(31 * MIN), 'needs-you', 'no checks');
});

test('needs-you: conflicts, changes requested, open findings', () => {
  is(pr({ mergeable: 'CONFLICTING' }), 'needs-you', 'conflicts with main');
  is(pr({ mergeStateStatus: 'DIRTY' }), 'needs-you', 'conflicts with main');
  is(pr({ reviewDecision: 'CHANGES_REQUESTED' }), 'needs-you', 'changes requested');
  is(pr({ body: 'Text\r\n\r\n## Open findings\r\n\r\n- one' }), 'needs-you', 'open review findings');
  is(pr({ body: 'There is no ## Open findings here.\n### Open findings\n## Open findings in a title' }), 'merge');
  is(pr({ body: null }), 'merge');
});

test('needs-you: one failed check beside three green is named, two are counted', () => {
  is(pr({ checks: [run('a'), run('b'), run('c'), failed('lint')] }), 'needs-you', 'lint failed');
  is(pr({ checks: [failed('lint'), failed('test'), run('c')] }), 'needs-you', '2 checks failed');
});

test('checks running: over 2 h asks for a person, exactly 2 h waits', () => {
  const p = (ms) => pr({ commit: { committedDate: ago(3 * HOUR) }, createdAt: ago(3 * HOUR), checks: [running('test', ms), running('lint', HOUR)] });
  is(p(2 * HOUR), 'wait');
  is(p(2 * HOUR + 1000), 'needs-you', 'checks running for over 2 h');
});

test('wait: running, GitHub still computing, or a required check not reported yet', () => {
  is(pr({ checks: [run('a'), running('b', 10 * MIN)] }), 'wait');
  for (const over of [{ mergeable: 'UNKNOWN' }, { mergeStateStatus: 'UNKNOWN' }]) {
    assert.deepEqual(verdict(pr(over)), { verdict: 'wait', reason: '', withoutCi: false, computing: true });
  }
  // Running checks are their own wait, and a person's need may end there: GitHub still working out the merge state alone does not mark it. An unknown
  // `mergeable` does, and has its own case below.
  // Started 40 min ago, so that it is the running check that holds the PR here and not the quiet wait.
  is(pr({ mergeStateStatus: 'UNKNOWN', checks: [running('b', 40 * MIN)] }), 'wait');
  is(pr({ rollup: rollup([run('a')], { state: 'PENDING' }), mergeStateStatus: 'BLOCKED' }), 'wait');
  is(pr({ checks: [{ __typename: 'StatusContext', context: 'ci/ext', state: 'EXPECTED' }] }), 'wait');
});

test('no checks: waits while the push is fresh, then asks for a person', () => {
  is(pr({ rollup: null }), 'needs-you', 'no checks');
  is(pr({ rollup: null, createdAt: ago(10 * MIN) }), 'wait');
});

test('order of rows: red before BEHIND, running before BEHIND, green BEHIND updates', () => {
  is(pr({ mergeStateStatus: 'BEHIND', checks: [failed('test')] }), 'needs-you', 'test failed');
  is(pr({ mergeStateStatus: 'BEHIND', checks: [running('test', MIN)] }), 'wait');
  is(pr({ mergeStateStatus: 'BEHIND' }), 'update', 'was behind main');
});

test('merge states: CLEAN, HAS_HOOKS and UNSTABLE merge, anything else asks for a person', () => {
  for (const s of ['CLEAN', 'HAS_HOOKS', 'UNSTABLE']) is(pr({ mergeStateStatus: s }), 'merge');
  is(pr({ mergeStateStatus: 'BLOCKED' }), 'needs-you', 'GitHub says blocked');
  is(pr({ mergeStateStatus: 'NEW_STATE' }), 'needs-you', 'GitHub says new_state');
});

test('checks: a cancelled run replaced by a green rerun is green', () => {
  const first = run('test', { conclusion: 'CANCELLED' });
  const again = run('test');
  assert.equal(checksOf(pr({ rollup: rollup([again, first], { state: 'FAILURE' }) })).kind, 'green');
});

test('checks: the same name in another workflow or app still counts', () => {
  for (const other of [{ workflow: 2 }, { app: 2 }]) {
    const bad = failed('test', other);
    const c = checksOf(pr({ checks: [bad, run('test')] }));
    assert.equal(c.kind, 'failing');
    assert.deepEqual(c.failing, [{ id: bad.databaseId, name: 'test' }]);
  }
});

test('checks: skipped and neutral pass, a status in ERROR fails', () => {
  assert.equal(checksOf(pr({ checks: [run('a', { conclusion: 'SKIPPED' }), run('b', { conclusion: 'NEUTRAL' })] })).kind, 'green');
  const c = checksOf(pr({ checks: [run('a'), { __typename: 'StatusContext', context: 'ci/ext', state: 'ERROR' }] }));
  assert.deepEqual([c.kind, c.failing], ['failing', [{ id: null, name: 'ci/ext' }]]);
});

test('checks: kinds, the oldest running start and the first start', () => {
  assert.deepEqual(checksOf(pr({ rollup: null })), { kind: 'none', runningSince: null, failing: [], firstStart: null });
  assert.deepEqual(checksOf(pr({ checks: [run('a', { startedAt: ago(3 * HOUR) }), running('b', 5 * MIN), running('c', 20 * MIN)] })), {
    kind: 'running',
    runningSince: NOW - 20 * MIN,
    failing: [],
    firstStart: NOW - 3 * HOUR
  });
});

test('checks: more than one page is read from GitHub own state, and names nothing', () => {
  const page = Array.from({ length: 100 }, (_, i) => run(`c${i}`));
  const of = (state, nodes = page, over = {}) =>
    pr({ rollup: { state, contexts: { totalCount: 101, checkRunCountsByState: [], statusContextCountsByState: [], nodes, ...over } } });
  assert.equal(checksOf(of('SUCCESS', [failed('x'), ...page.slice(1)])).kind, 'green');
  assert.equal(checksOf(of('PENDING')).kind, 'running');
  assert.equal(checksOf(of('SOMETHING_NEW')).kind, 'running');
  assert.deepEqual([checksOf(of('ERROR')).kind, checksOf(of('ERROR')).failing], ['failing', []]);
  const tallied = of('FAILURE', page, { checkRunCountsByState: [{ state: 'FAILURE', count: 2 }], statusContextCountsByState: [{ state: 'ERROR', count: 1 }] });
  is(tallied, 'needs-you', '3 checks failed');
  is(of('FAILURE'), 'needs-you', '1 check failed');
});

const red = (checks) => pr({ mergeStateStatus: 'UNSTABLE', rollup: rollup(checks, { state: 'FAILURE' }) });

test('unstarted: private, and every failed check says the job was not started', () => {
  assert.equal(isUnstarted({ isPrivate: true, annotations: [[UNSTARTED], ['other note', UNSTARTED]] }), true);
  assert.deepEqual(verdict(red([failed('a'), failed('b'), run('c')]), { unstarted: true, mergeUnstarted: true }), {
    verdict: 'merge',
    reason: 'merged without CI',
    withoutCi: true
  });
});

test('unstarted is narrow', () => {
  const no = {
    'one real failure': { isPrivate: true, annotations: [[UNSTARTED], ['Process completed with exit code 1.']] },
    unreadable: { isPrivate: true, annotations: [[UNSTARTED], null] },
    'no annotation': { isPrivate: true, annotations: [[UNSTARTED], []] },
    public: { isPrivate: false, annotations: [[UNSTARTED]] },
    'nothing read': { isPrivate: true, annotations: [] }
  };
  for (const [name, input] of Object.entries(no)) assert.equal(isUnstarted(input), false, name);
  const on = { unstarted: false, mergeUnstarted: true };
  is(red([failed('a'), run('c')]), 'needs-you', 'a failed', on);
  is(red([failed('a'), failed('b')]), 'needs-you', '2 checks failed', on);
});

test('unstarted with the setting off asks for a person with its own reason', () => {
  is(red([failed('a')]), 'needs-you', 'GitHub did not start the checks', { unstarted: true });
});

test('unstarted does not hide the other rows', () => {
  const on = { unstarted: true, mergeUnstarted: true };
  is(red([failed('a'), running('b', MIN)]), 'wait', '', on);
  // A queued run has no start yet; it is still not there.
  is(red([failed('a'), run('b', { status: 'QUEUED', conclusion: null, startedAt: null })]), 'wait', '', on);
  assert.equal(verdict({ ...red([failed('a')]), mergeStateStatus: 'BEHIND' }, on).verdict, 'update');
  is({ ...red([failed('a')]), mergeStateStatus: 'BLOCKED' }, 'needs-you', 'GitHub says blocked', on);
});

test('unstarted is never believed when the failed checks cannot all be listed', () => {
  const contexts = { totalCount: 101, checkRunCountsByState: [], statusContextCountsByState: [], nodes: [failed('a')] };
  const p = pr({ rollup: { state: 'FAILURE', contexts } });
  is(p, 'needs-you', '1 check failed', { unstarted: true, mergeUnstarted: true });
});

// A check that has no start time would otherwise wait for ever, and nobody would hear of it: it counts as running since the last push.
const queued = () => run('q', { status: 'QUEUED', conclusion: null, startedAt: null });
const untimed = {
  'a queued run': () => rollup([run('a'), queued()], { state: 'PENDING' }),
  'a pending status': () => rollup([run('a'), { __typename: 'StatusContext', context: 'ci/ext', state: 'PENDING' }], { state: 'PENDING' }),
  'a PENDING rollup with every listed check green': () => rollup([run('a')], { state: 'PENDING' })
};
// The listed green run started with the push, so the last push is `ms` old by all three of its sources.
const pushedAgo = (ms, make) => {
  const checks = make();
  for (const n of checks.contexts.nodes) if (n.startedAt) n.startedAt = ago(ms);
  return pr({ commit: { committedDate: ago(ms) }, createdAt: ago(ms), rollup: checks });
};

for (const [name, make] of Object.entries(untimed)) {
  test(`no start time: ${name} waits 2 h after the last push, then asks for a person`, () => {
    assert.equal(checksOf(pushedAgo(2 * HOUR, make)).runningSince, NOW - 2 * HOUR);
    is(pushedAgo(2 * HOUR, make), 'wait');
    is(pushedAgo(2 * HOUR + 1000, make), 'needs-you', 'checks running for over 2 h');
  });
}

test('oldest still running takes the earlier of a start time and the last push', () => {
  // The finished run is the head's first check, so the last push stays an hour old whatever the running one says.
  const at = (pushAgo, startAgo) => {
    const checks = [run('z', { startedAt: ago(pushAgo) }), running('a', startAgo), queued()];
    return checksOf(pr({ commit: { committedDate: ago(pushAgo) }, createdAt: ago(5 * HOUR), checks })).runningSince;
  };
  assert.equal(at(HOUR, 3 * HOUR), NOW - 3 * HOUR);
  assert.equal(at(HOUR, 10 * MIN), NOW - HOUR);
});

test('a check with its own start time keeps it, however old the push', () => {
  const p = pr({ commit: { committedDate: ago(3 * HOUR) }, createdAt: ago(3 * HOUR), checks: [running('a', 10 * MIN)] });
  assert.equal(checksOf(p).runningSince, NOW - 10 * MIN);
});

test('over 100 checks: no annotations were read, so the PR can never merge as unstarted', () => {
  const contexts = { totalCount: 101, checkRunCountsByState: [], statusContextCountsByState: [], nodes: [failed('a')] };
  const p = pr({ mergeStateStatus: 'UNSTABLE', rollup: { state: 'FAILURE', contexts } });
  const unstarted = isUnstarted({ isPrivate: true, annotations: checksOf(p).failing.map(() => [UNSTARTED]) });
  assert.equal(unstarted, false);
  assert.equal(verdict(p, { unstarted, mergeUnstarted: true }).verdict, 'needs-you');
});

test('checks: one workflow fired by two events is two checks, a rerun under one event is one', () => {
  const pushed = failed('test', { event: 'push' });
  const both = pr({ mergeStateStatus: 'UNSTABLE', rollup: rollup([pushed, run('test')], { state: 'FAILURE' }) });
  assert.deepEqual(checksOf(both).failing, [{ id: pushed.databaseId, name: 'test' }]);
  is(both, 'needs-you', 'test failed');
  const rerun = [failed('test', { event: 'push' }), run('test', { event: 'push' })];
  is(pr({ rollup: rollup(rerun, { state: 'FAILURE' }) }), 'merge');
});

test('checks: a workflow run with no event never replaces another', () => {
  const noEvent = { event: null };
  is(pr({ rollup: rollup([failed('test', noEvent), run('test', noEvent)], { state: 'FAILURE' }) }), 'needs-you', 'test failed');
});

test('checks: another app, with no workflow run, still counts its newest run only', () => {
  const app = { checkSuite: { status: 'COMPLETED', app: { databaseId: 9 }, workflowRun: null } };
  is(pr({ rollup: rollup([failed('scan', app), run('scan', app)], { state: 'FAILURE' }) }), 'merge');
});

// Green is an allow-list: what this file does not know to be good must not merge.
test('not green: a STALE run', () => {
  for (const state of ['SUCCESS', 'FAILURE']) is(pr({ rollup: rollup([run('a'), run('b', { conclusion: 'STALE' })], { state }) }), 'needs-you', 'b failed');
});

test('not green: a conclusion GitHub adds later, or none on a completed run', () => {
  for (const conclusion of ['SOMETHING_NEW', null]) is(pr({ checks: [run('a', { conclusion })] }), 'needs-you', 'a failed');
});

test('not green: an unknown run status is running', () => {
  const p = pr({ checks: [run('a', { status: 'SOMETHING_NEW', conclusion: null })] });
  assert.equal(checksOf(p).kind, 'running');
  is(p, 'wait');
});

test('not green: an unknown status context state is running', () => {
  is(pr({ checks: [{ __typename: 'StatusContext', context: 'ci/ext', state: 'SOMETHING_NEW' }] }), 'wait');
});

test('not green: an unknown rollup state with a green list is running', () => {
  is(pr({ rollup: rollup([run('a')], { state: 'SOMETHING_NEW' }) }), 'wait');
});

test('not green: a null rollup state with checks listed is running', () => {
  is(pr({ rollup: rollup([run('a')], { state: null }) }), 'wait');
});

test('not green: over 100 checks with an unknown or null state', () => {
  const contexts = { totalCount: 101, checkRunCountsByState: [], statusContextCountsByState: [], nodes: [run('a')] };
  for (const state of ['SOMETHING_NEW', null]) is(pr({ rollup: { state, contexts } }), 'wait');
});

test('a failed status context is never excused as unstarted, whatever the caller says', () => {
  const status = { __typename: 'StatusContext', context: 'ci/ext', state: 'FAILURE' };
  is(red([failed('a'), status]), 'needs-you', '2 checks failed', { unstarted: true, mergeUnstarted: true });
});

test('an unreadable commit date waits, for an update-branch commit too, and when no date at all is readable', () => {
  for (const committedDate of [undefined, null, 'not a date']) {
    is(pr({ commit: { committedDate } }), 'wait');
    is(pr({ commit: updateCommit({ committedDate }) }), 'wait');
    is(pr({ commit: { committedDate }, createdAt: undefined, checks: [run('a', { startedAt: null })] }), 'wait');
  }
});

test('scope: no signed-in login, or no author, is out', () => {
  for (const login of [undefined, null, '']) {
    assert.equal(inScope(pr({ author: null }), { ...ME, login }), false);
    assert.equal(inScope(pr({ author: { login } }), { ...ME, login }), false);
  }
});

// ---- Settings, state, log and notification. Every case gets its own temp directory: nothing here may touch `~/.backlog-manager`.

function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pr-merge-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const DEFAULTS = { enabled: false, repos: [], mergeUnstarted: false, quietMinutes: 30, limit: 3, stuckHours: 24 };

function settingsOf(t, body) {
  const file = path.join(tmp(t), 'pr-merge.json');
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  return readSettings(file);
}

test('the two paths are read from the env per call, and default under ~/.backlog-manager', () => {
  assert.equal(prMergeFile({ BM_PR_MERGE_FILE: '/x/s.json' }), '/x/s.json');
  assert.equal(prMergeHome({ BM_PR_MERGE_HOME: '/x' }), '/x');
  assert.equal(prMergeFile({}), path.join(os.homedir(), '.backlog-manager', 'settings', 'pr-merge.json'));
  assert.equal(prMergeHome({}), path.join(os.homedir(), '.backlog-manager', 'pr-merge'));
});

test('settings: no file is the defaults, which are off', (t) => {
  assert.deepEqual(readSettings(path.join(tmp(t), 'none.json')), { source: 'default', config: DEFAULTS });
});

test('settings: a full file is read as written', (t) => {
  const full = { enabled: true, repos: ['acme/web', 'acme/api'], mergeUnstarted: true, quietMinutes: 120, limit: 10, stuckHours: 48 };
  assert.deepEqual(settingsOf(t, full), { source: 'file', config: full });
});

test('settings: both ends of both ladders and of the limit are kept', (t) => {
  for (const [key, values] of [['quietMinutes', [15, 120]], ['stuckHours', [6, 48]], ['limit', [1, 10]]]) {
    for (const v of values) assert.equal(settingsOf(t, { [key]: v }).config[key], v, `${key} ${v}`);
  }
});

test('settings: a file that is not a JSON object is unreadable, says why, and is off', (t) => {
  for (const body of ['[]', 'null', '{"enabled": true', '', '"on"', '7']) {
    const got = settingsOf(t, body);
    assert.equal(got.source, 'unreadable', body);
    assert.deepEqual(got.config, DEFAULTS, body);
    assert.ok(typeof got.error === 'string' && got.error.length > 0, body);
  }
  // Present but not readable as a file is not the same as missing.
  assert.equal(readSettings(tmp(t)).source, 'unreadable');
});

test('settings: a missing key reads its default', (t) => {
  assert.deepEqual(settingsOf(t, { enabled: true }), { source: 'file', config: { ...DEFAULTS, enabled: true } });
});

test('settings: a hand-edited value outside its set reads the default of that key only', (t) => {
  const got = settingsOf(t, { enabled: 'true', mergeUnstarted: 1, quietMinutes: 45, limit: 0, stuckHours: '24', repos: 'acme/web' });
  assert.deepEqual(got, { source: 'file', config: DEFAULTS });
  for (const limit of [11, 2.5, '3', null]) assert.equal(settingsOf(t, { limit }).config.limit, 3, String(limit));
});

test('settings: repos keeps valid owner/name strings, once each', (t) => {
  const repos = ['acme/web', 'acme/web', 'acme/my__lib.js', 'acme', 'acme/web/x', 'acme.x/web', ' acme/api', 'acme/..', 'acme/.', 7, null];
  repos.push('futin/backlog-manager');
  assert.deepEqual(settingsOf(t, { repos }).config.repos, ['acme/web', 'acme/my__lib.js', 'futin/backlog-manager']);
});

const need = (number, over = {}) => ({
  repo: 'acme/web',
  number,
  title: `feat: ${number}`,
  url: `https://github.com/acme/web/pull/${number}`,
  reason: 'conflicts with main',
  sha: `sha${number}`,
  since: ago(HOUR),
  pushed: false,
  refused: false,
  ...over
});
const row = (number, over = {}) => ({
  number,
  title: `feat: ${number}`,
  url: `https://github.com/acme/web/pull/${number}`,
  sha: `sha${number}`,
  verdict: 'needs-you',
  reason: 'conflicts with main',
  refused: false,
  written: false,
  ...over
});
const seen = (rows, repos = ['acme/web']) => ({ repos, read: { 'acme/web': rows } });

test('needs: a new one starts now and is in `started`; the next run keeps since and pushed and does not start it again', () => {
  const first = mergeNeeds([], seen([row(1)]), { now: NOW });
  assert.deepEqual(first.needs, [need(1, { since: new Date(NOW).toISOString() })]);
  assert.deepEqual(first.started, first.needs);

  const kept = [{ ...first.needs[0], pushed: true }];
  const second = mergeNeeds(kept, seen([row(1, { title: 'feat: renamed', reason: 'changes requested' })]), { now: NOW + HOUR });
  assert.deepEqual(second.needs, [{ ...kept[0], title: 'feat: renamed', reason: 'changes requested' }]);
  assert.deepEqual(second.started, []);
});

test('needs: one that left is gone, and starts afresh when it returns', () => {
  const old = [need(1, { pushed: true })];
  for (const rows of [[], [row(1, { verdict: 'wait', reason: '' })], [row(1, { verdict: 'merge', reason: '' })], [row(1, { verdict: 'update' })]]) {
    assert.deepEqual(mergeNeeds(old, seen(rows), { now: NOW }), { needs: [], started: [] });
  }
  const back = mergeNeeds([], seen([row(1)]), { now: NOW });
  assert.equal(back.needs[0].pushed, false);
  assert.equal(back.needs[0].since, new Date(NOW).toISOString());
  assert.equal(back.started.length, 1);
});

test('needs: a repo not read keeps its entries untouched, and one taken off the list loses them', () => {
  const other = need(9, { repo: 'acme/api', pushed: true });
  const both = [need(1), other];
  assert.deepEqual(mergeNeeds(both, seen([], ['acme/web', 'acme/api']), { now: NOW }), { needs: [other], started: [] });
  assert.deepEqual(mergeNeeds(both, { repos: ['acme/web', 'acme/api'], read: {} }, { now: NOW }), { needs: both, started: [] });
  assert.deepEqual(mergeNeeds(both, seen([], ['acme/web']), { now: NOW }), { needs: [], started: [] });
  // The same number in another repo is another PR.
  const same = mergeNeeds([need(1, { repo: 'acme/api' })], seen([row(1)], ['acme/web', 'acme/api']), { now: NOW });
  assert.equal(same.needs.length, 2);
  assert.equal(same.started.length, 1);
});

const refusedRow = (number, over = {}) => row(number, { verdict: 'merge', reason: 'At least 1 approving review is required', refused: true, ...over });

test('needs: a refused write makes a need with GitHub’s sentence, started once', () => {
  const first = mergeNeeds([], seen([refusedRow(1)]), { now: NOW });
  assert.deepEqual(first.needs, [need(1, { since: new Date(NOW).toISOString(), reason: 'At least 1 approving review is required', refused: true })]);
  assert.equal(first.started.length, 1);
  const again = mergeNeeds(first.needs, seen([refusedRow(1)]), { now: NOW + HOUR });
  assert.deepEqual(again, { needs: first.needs, started: [] });
});

test('needs: a refused PR stays, with its sentence, while the head is the same, whatever the next reads say', () => {
  const old = [need(1, { reason: 'Required status check is expected', refused: true, pushed: true })];
  for (const verdict of ['wait', 'update', 'merge', 'needs-you']) {
    assert.deepEqual(mergeNeeds(old, seen([row(1, { verdict, reason: 'x' })]), { now: NOW }), { needs: old, started: [] }, verdict);
  }
});

test('needs: a refused PR leaves on a new head, on a write that succeeds, and when it closes', () => {
  const old = [need(1, { reason: 'nope', refused: true, pushed: true })];
  assert.deepEqual(mergeNeeds(old, seen([row(1, { sha: 'next', verdict: 'wait' })]), { now: NOW }).needs, []);
  assert.deepEqual(mergeNeeds(old, seen([row(1, { verdict: 'update', written: true })]), { now: NOW }).needs, []);
  assert.deepEqual(mergeNeeds(old, seen([]), { now: NOW }).needs, []);
  // A new head that still needs a person never left: same wait, no second push, and the reason of its own.
  assert.deepEqual(mergeNeeds(old, seen([row(1, { sha: 'next' })]), { now: NOW }), {
    needs: [{ ...old[0], sha: 'next', reason: 'conflicts with main', refused: false }],
    started: []
  });
});

const quiet = { limit: 3, stuckHours: 24, now: NOW, scheduled: true };
const state = (needs, readFailures = {}) => ({ needs, readFailures });

test('notify: 2 fresh PRs exit 0; 3 exit 1 and all are pushed; the same 3 again exit 0; a 4th exits 1', () => {
  const two = notify(state([need(1), need(2)]), quiet);
  assert.deepEqual([two.exit, two.needs.map((n) => n.pushed)], [0, [false, false]]);
  const three = notify(state([need(1), need(2), need(3)]), quiet);
  assert.deepEqual([three.exit, three.needs.map((n) => n.pushed)], [1, [true, true, true]]);
  assert.equal(notify(state(three.needs), quiet).exit, 0);
  const four = notify(state([...three.needs, need(4)]), quiet);
  assert.deepEqual([four.exit, four.needs.every((n) => n.pushed)], [1, true]);
});

test('notify: one PR exits 1 at 24 h, once; a push marks only the set, so two more then reach the limit', () => {
  const at = (age) => notify(state([need(1, { since: ago(age) })]), quiet);
  assert.equal(at(24 * HOUR - MIN).exit, 0);
  const day = at(24 * HOUR);
  assert.deepEqual([day.exit, day.needs[0].pushed], [1, true]);
  assert.equal(notify(state(day.needs), quiet).exit, 0);
  assert.equal(notify(state([...day.needs, need(2), need(3)]), quiet).exit, 1);

  // Under the limit, the set is the stuck ones alone: the fresh one keeps its own push.
  const mixed = notify(state([need(1, { since: ago(25 * HOUR) }), need(2)]), quiet);
  assert.deepEqual(mixed.needs.map((n) => n.pushed), [true, false]);
});

test('notify: by hand exits by the same rule, marks nothing, and the scheduled run after it still pushes', () => {
  const input = state([need(1), need(2), need(3)], { 'acme/web': { count: 3, pushed: false } });
  const frozen = structuredClone(input);
  const hand = notify(input, { ...quiet, scheduled: false });
  assert.deepEqual([hand.exit, hand.needs, hand.readFailures], [1, frozen.needs, frozen.readFailures]);
  assert.deepEqual(input, frozen);
  assert.equal(notify(state(hand.needs, hand.readFailures), quiet).exit, 1);
  assert.deepEqual(input, frozen, 'a scheduled run returns new objects too');
});

test('failed reads: the third scheduled run in a row exits 1, once, and again only after a good read', () => {
  for (const key of ['acme/web', 'settings']) {
    let failures = {};
    const runOnce = (ok, scheduled = true) => {
      const counted = countReads(failures, ok ? { good: [key] } : { failed: [key] }, { scheduled });
      const out = notify(state([], counted), { ...quiet, scheduled });
      failures = out.readFailures;
      return out.exit;
    };
    assert.deepEqual([runOnce(false), runOnce(false), runOnce(false), runOnce(false)], [0, 0, 1, 0], key);
    assert.deepEqual([runOnce(true), runOnce(false), runOnce(false), runOnce(false)], [0, 0, 0, 1], key);
  }
});

test('failed reads: a run by hand does not count', () => {
  const two = { 'acme/web': { count: 2, pushed: false } };
  assert.deepEqual(countReads(two, { failed: ['acme/web'] }, { scheduled: false }), two);
  assert.deepEqual(countReads({}, { failed: ['settings'] }, { scheduled: false }), {});
  // A good read ends the row whoever made it, and a repo taken off the list is forgotten.
  assert.deepEqual(countReads(two, { good: ['acme/web'] }, { scheduled: false }), {});
  const more = { ...two, 'acme/gone': { count: 5, pushed: true }, settings: { count: 1, pushed: false } };
  assert.deepEqual(Object.keys(countReads(more, { repos: ['acme/web'] }, { scheduled: true })), ['acme/web', 'settings']);
});

const FRESH = { lastRun: null, scheduled: null, seq: 0, needs: [], readFailures: {}, unsettled: [] };

test('state: no file is a fresh state, and a written one reads back with no temp file left', (t) => {
  const home = path.join(tmp(t), 'pr-merge');
  assert.deepEqual(readState(home), FRESH);
  const full = {
    lastRun: { at: ago(0), repos: 2 },
    scheduled: { at: ago(0), everyMinutes: 20 },
    seq: 12,
    needs: [need(1)],
    readFailures: { settings: { count: 1, pushed: false } },
    unsettled: [{ repo: 'acme/web', number: 2, title: 't', url: 'u', sha: 'abc', withoutCi: false, at: ago(0) }]
  };
  writeState(home, full);
  assert.deepEqual(readState(home), full);
  assert.deepEqual(fs.readdirSync(home), ['state.json']);
});

test('state: a file that does not parse is renamed aside and a fresh state is used', (t) => {
  for (const body of ['{"seq": 3', '[]', 'null', '']) {
    const home = tmp(t);
    fs.writeFileSync(path.join(home, 'state.json'), body);
    assert.deepEqual(readState(home, { now: NOW }), FRESH, body);
    assert.deepEqual(fs.readdirSync(home), [`state.json.bad-${NOW}`], body);
    assert.equal(fs.readFileSync(path.join(home, `state.json.bad-${NOW}`), 'utf8'), body);
  }
});

test('state: with `keep`, a dry run, the damaged file stays where it is', (t) => {
  const home = tmp(t);
  fs.writeFileSync(path.join(home, 'state.json'), 'junk');
  assert.deepEqual(readState(home, { keep: true }), FRESH);
  assert.deepEqual(fs.readdirSync(home), ['state.json']);
});

test('state: a field damaged by hand reads as if absent, and the rest is kept', (t) => {
  const home = tmp(t);
  const needs = [need(1), null, 'x', need(2, { since: 'yesterday' }), need(3, { number: '3' }), need(4, { repo: 7 }), need(5, { pushed: 'yes', refused: 1 })];
  const damaged = { lastRun: 'never', scheduled: { at: ago(0), everyMinutes: '20' }, seq: '9', needs, readFailures: { a: 1, b: { count: 2, pushed: false } } };
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify(damaged));
  assert.deepEqual(readState(home), { ...FRESH, needs: [need(1), need(5)], readFailures: { b: { count: 2, pushed: false } } });
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ needs: 'x', readFailures: [] }));
  assert.deepEqual(readState(home), FRESH);
});

const entry = (number, over = {}) => ({ at: ago(0), outcome: 'merged', repo: 'acme/web', number, title: `feat: ${number}`, reason: '', ...over });
const logFile = (home) => path.join(home, 'log.jsonl');
const EPOCH = Math.floor(NOW / 1000);

test('log: with neither file the seq starts at the current epoch second, and only grows', (t) => {
  const home = tmp(t);
  const s = readState(home);
  assert.deepEqual(readLog(home), []);
  const written = appendLog(home, s, [entry(1), entry(2)], { now: NOW });
  assert.deepEqual(written.map((e) => e.seq), [EPOCH, EPOCH + 1]);
  assert.equal(s.seq, EPOCH + 1);
  assert.deepEqual(readLog(home), written);
  assert.deepEqual(Object.keys(written[0]), ['seq', 'at', 'outcome', 'repo', 'number', 'title', 'reason']);
  assert.deepEqual(appendLog(home, s, [entry(3)], { now: NOW }).map((e) => e.seq), [EPOCH + 2]);
});

test('log: the next seq is one above the larger of the state’s and the log’s', (t) => {
  const home = tmp(t);
  fs.writeFileSync(logFile(home), `${JSON.stringify({ seq: 50, ...entry(1) })}\n`);
  assert.equal(appendLog(home, { seq: 10 }, [entry(2)], { now: NOW })[0].seq, 51);
  assert.equal(appendLog(home, { seq: 90 }, [entry(3)], { now: NOW })[0].seq, 91);
  fs.rmSync(logFile(home));
  assert.equal(appendLog(home, { seq: 90 }, [entry(4)], { now: NOW })[0].seq, 91);
});

test('log: 2,001 entries keep the newest 2,000', (t) => {
  const home = tmp(t);
  const s = { seq: 0 };
  appendLog(home, s, Array.from({ length: 2000 }, (_, i) => entry(i + 1)), { now: NOW });
  appendLog(home, s, [entry(2001)], { now: NOW });
  const log = readLog(home);
  assert.deepEqual([log.length, log[0].number, log.at(-1).number], [2000, 2, 2001]);
});

test('log: a broken line is skipped, the rest read, and it is gone after the next write, which leaves no temp file', (t) => {
  const home = tmp(t);
  const good = [1, 2].map((n) => JSON.stringify({ seq: n, ...entry(n) }));
  fs.writeFileSync(logFile(home), `${good[0]}\n{"seq": 7, "at"\nnull\n{"at":"no seq"}\n${good[1]}\n{"seq":3,"outc`);
  assert.deepEqual(readLog(home).map((e) => e.seq), [1, 2]);
  appendLog(home, { seq: 0 }, [entry(3)], { now: NOW });
  const lines = fs.readFileSync(logFile(home), 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(lines.map((l) => JSON.parse(l).seq), [1, 2, 3]);
  assert.deepEqual(fs.readdirSync(home), ['log.jsonl']);
});

test('log: nothing to append writes nothing', (t) => {
  const home = path.join(tmp(t), 'pr-merge');
  assert.deepEqual(appendLog(home, { seq: 0 }, []), []);
  assert.equal(fs.existsSync(home), false);
});

test('log: a log that cannot be read is renamed aside, not written over, and the run goes on', (t) => {
  const home = tmp(t);
  fs.mkdirSync(logFile(home));
  assert.deepEqual(readLog(home), []);
  assert.equal(appendLog(home, { seq: 4 }, [entry(1)], { now: NOW })[0].seq, 5);
  assert.deepEqual(fs.readdirSync(home).sort(), ['log.jsonl', `log.jsonl.bad-${NOW}`]);
});

const waiting = (n) => Array.from({ length: n }, (_, i) => need(i + 1, { since: ago((i + 1) * HOUR) }));

test('report: nothing waiting is no lines', () => {
  assert.deepEqual(needsReport([], NOW), []);
});

test('report: the longest-waiting first, each with its link, reason and how long', () => {
  const needs = [need(1, { since: ago(5 * MIN) }), need(2, { since: ago(72 * HOUR), reason: 'changes requested' }), need(3, { since: ago(47 * HOUR) })];
  assert.deepEqual(needsReport(needs, NOW), [
    '3 PRs need you:',
    'https://github.com/acme/web/pull/2 · changes requested · 3 d',
    'https://github.com/acme/web/pull/3 · conflicts with main · 47 h',
    'https://github.com/acme/web/pull/1 · conflicts with main · 5 min'
  ]);
  assert.equal(needsReport([need(1)], NOW)[0], '1 PR needs you:');
});

test('report: 18 PRs are 18 lines under one heading; 19 are 17 and `and 2 more`', () => {
  const full = needsReport(waiting(18), NOW);
  assert.equal(full.length, 19);
  assert.ok(full.slice(1).every((l) => l.startsWith('https://')));
  const over = needsReport(waiting(19), NOW);
  assert.equal(over.length, 19);
  assert.equal(over.filter((l) => l.startsWith('https://')).length, 17);
  assert.equal(over[0], '19 PRs need you:');
  assert.equal(over.at(-1), 'and 2 more');
});

test('report: no line is over 400 characters or broken in two, and the link and the wait survive', () => {
  const lines = needsReport([need(1, { reason: `Repository rule violations found\n\n${'x'.repeat(900)}` })], NOW);
  assert.equal(lines.length, 2);
  assert.equal(lines[1].length, 400);
  assert.ok(!lines[1].includes('\n'));
  assert.ok(lines[1].startsWith('https://github.com/acme/web/pull/1 · Repository rule violations found x'));
  assert.ok(lines[1].endsWith('… · 1 h'));
  const long = needsReport([need(1, { url: `https://github.com/${'a'.repeat(900)}` })], NOW);
  assert.ok(long.every((l) => l.length <= 400));
});

test('writeAnswer: refused, moved or lost', () => {
  assert.equal(writeAnswer({ status: 409, message: 'anything' }), 'moved');
  assert.equal(writeAnswer({ status: 403, message: 'API rate limit exceeded' }), 'moved');
  assert.equal(writeAnswer({ status: 422, message: "Expected head sha didn't match current head ref." }), 'moved');
  assert.equal(writeAnswer({ status: 403, message: 'Head branch was modified' }), 'refused');
  assert.equal(writeAnswer({ status: 404, message: 'Not Found' }), 'refused');
  assert.equal(writeAnswer({ status: 500, message: 'oops' }), 'lost');
  assert.equal(writeAnswer({ status: null, message: 'timeout' }), 'lost');
});

test('updateTarget: the oldest behind, none while a branch is already in CI', () => {
  const rows = [
    { number: 1, verdict: 'wait', runningUpToDate: false },
    { number: 2, verdict: 'update', runningUpToDate: false },
    { number: 3, verdict: 'update', runningUpToDate: false },
  ];
  assert.equal(updateTarget(rows).number, 2);
  assert.equal(updateTarget(rows, new Set([2])).number, 3);
  assert.equal(updateTarget([...rows, { number: 4, verdict: 'wait', runningUpToDate: true }]), null);
});

test('updateTarget: a stuck PR, which needs a person, does not hold the updates back', () => {
  const rows = [
    { number: 1, verdict: 'needs-you', runningUpToDate: true },
    { number: 2, verdict: 'update', runningUpToDate: false },
  ];
  assert.equal(updateTarget(rows).number, 2);
});

test('needs: computing keeps a need unchanged while the head is the same', () => {
  const old = [need(1, { pushed: true })];
  const computing = row(1, { verdict: 'wait', reason: '', computing: true, title: 'feat: renamed' });
  assert.deepEqual(mergeNeeds(old, seen([computing]), { now: NOW }), { needs: old, started: [] });
});

test('needs: computing forgets a need once the head moved, and starts none', () => {
  assert.deepEqual(mergeNeeds([need(1)], seen([row(1, { verdict: 'wait', computing: true, sha: 'next' })]), { now: NOW }), { needs: [], started: [] });
  assert.deepEqual(mergeNeeds([], seen([row(1, { verdict: 'wait', computing: true })]), { now: NOW }), { needs: [], started: [] });
});

const suite = (status, workflowRun = { event: 'pull_request', workflow: { databaseId: 1 } }) => ({ checkSuite: { status, app: { databaseId: 1 }, workflowRun } });

// A job with `needs:` gets its check only when the job before it ends, so a list that is all green can still be a workflow half run.
test('dependent jobs: a check is running while the suite of its workflow run is not completed', () => {
  for (const status of ['IN_PROGRESS', 'QUEUED', 'SOMETHING_NEW', null, undefined]) {
    const p = pr({ checks: [run('build', suite(status))] });
    assert.equal(checksOf(p).kind, 'running', String(status));
    is(p, 'wait');
  }
  is(pr({ checks: [run('build', suite('COMPLETED'))] }), 'merge');
});

test('dependent jobs: a check over 2 h in an unfinished suite asks for a person', () => {
  const p = pr({ commit: { committedDate: ago(4 * HOUR) }, createdAt: ago(4 * HOUR), checks: [run('build', { startedAt: ago(3 * HOUR), ...suite('IN_PROGRESS') })] });
  is(p, 'needs-you', 'checks running for over 2 h');
});

test('dependent jobs: another app, with no workflow run, is not held back by its queued suite', () => {
  is(pr({ checks: [run('scan', suite('QUEUED', null))] }), 'merge');
});

test('dependent jobs: over 100 checks, a listed one in an unfinished suite still waits', () => {
  const contexts = { totalCount: 101, checkRunCountsByState: [], statusContextCountsByState: [], nodes: [run('a', suite('IN_PROGRESS'))] };
  is(pr({ rollup: { state: 'SUCCESS', contexts } }), 'wait');
});

test('state: an unsettled merge is kept, and a malformed one is dropped', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pr-merge-lib-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = { repo: 'acme/web', number: 7, title: 't', url: 'u', sha: 'abc', withoutCi: true, at: ago(HOUR) };
  const bad = [null, 'x', { ...good, repo: 'nope' }, { ...good, number: '7' }, { ...good, sha: '' }, { ...good, sha: 5 }, { ...good, at: 'never' }];
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ unsettled: [...bad, { ...good, extra: 1 }] }));
  assert.deepEqual(readState(dir).unsettled, [good]);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ unsettled: 'x' }));
  assert.deepEqual(readState(dir).unsettled, []);
});

// ---- A skipped run is not a newer answer.

// A check of the workflow run `id`; `null` is an answer that names no run.
const inRun = (id, over = {}) => {
  const workflowRun = { event: 'pull_request', workflow: { databaseId: 1 }, ...(id === null ? {} : { databaseId: id }) };
  return run('test', { checkSuite: { status: 'COMPLETED', app: { databaseId: 1 }, workflowRun }, ...over });
};
const skippedIn = (id) => inRun(id, { conclusion: 'SKIPPED' });

// A workflow triggered again by a label or a title edit, with an `if:` false for that trigger, leaves a SKIPPED run over the failure of the push.
test('skipped: a skipped run of another workflow run does not replace a failure', () => {
  for (const [first, second] of [[100, 101], [null, null], [100, null], [null, 101]]) {
    const bad = inRun(first, { conclusion: 'FAILURE' });
    const p = pr({ checks: [bad, skippedIn(second)] });
    assert.deepEqual(checksOf(p).failing, [{ id: bad.databaseId, name: 'test' }], `${first} ${second}`);
    is(p, 'needs-you', 'test failed');
  }
});

test('skipped: the order GitHub lists the runs in does not matter, and two skipped runs do not add up', () => {
  // Weighed as listed, the skipped run of 101 would stand against the skipped one of 100 and the failure they cover would be gone.
  const bad = inRun(100, { conclusion: 'FAILURE' });
  const same = skippedIn(100);
  const later = skippedIn(101);
  is(pr({ checks: [same, later, bad] }), 'merge');
});

// `e2e` waits on `unit`, which the label's run skips: until `e2e` is listed, that run's only check is the skipped one the push's result stands over.
test('skipped: a skipped run that is set aside still runs while its suite is unfinished', () => {
  for (const status of ['IN_PROGRESS', 'QUEUED', null]) {
    const checks = [inRun(100, { name: 'unit' }), inRun(100, { name: 'e2e', conclusion: 'SKIPPED' })];
    const label = inRun(101, { name: 'unit', conclusion: 'SKIPPED' });
    label.checkSuite.status = status;
    const p = pr({ checks: [...checks, label] });
    assert.equal(checksOf(p).kind, 'running', String(status));
    is(p, 'wait');
    label.checkSuite.status = 'COMPLETED';
    is(p, 'merge');
  }
});

// The same window with nothing skipped over: the label's run is done and its own `unit` passed, while the push's run has not listed its `e2e` yet.
test('replaced: a run that a newer one replaced still runs while its own workflow run is unfinished', () => {
  const push = inRun(100, { name: 'unit' });
  const label = [inRun(101, { name: 'unit' }), inRun(101, { name: 'e2e', conclusion: 'SKIPPED' })];
  const p = pr({ checks: [push, ...label] });
  for (const status of ['IN_PROGRESS', 'QUEUED', null]) {
    push.checkSuite.status = status;
    assert.equal(checksOf(p).kind, 'running', String(status));
    is(p, 'wait');
  }
  push.checkSuite.status = 'COMPLETED';
  is(p, 'merge');
});

test('replaced: another app\'s run that a newer one replaced is not waited for, since it may stay queued for ever', () => {
  const suite = { status: 'QUEUED', app: { databaseId: 9 }, workflowRun: null };
  is(pr({ checks: [run('scan', { status: 'QUEUED', conclusion: null, checkSuite: suite }), run('scan', { checkSuite: suite })] }), 'merge');
});

test('skipped: an unfinished run of another workflow run stays running', () => {
  const first = inRun(100, { status: 'IN_PROGRESS', conclusion: null, startedAt: ago(10 * MIN) });
  const p = pr({ checks: [first, skippedIn(101)] });
  assert.equal(checksOf(p).kind, 'running');
  is(p, 'wait');
});

test('skipped: a later success replaces the failure, skipped alone passes, and a skipped run of the same workflow run replaces it', () => {
  is(pr({ checks: [inRun(100, { conclusion: 'FAILURE' }), inRun(101)] }), 'merge');
  is(pr({ checks: [skippedIn(100), skippedIn(101)] }), 'merge');
  is(pr({ checks: [inRun(100, { conclusion: 'FAILURE' }), skippedIn(100)] }), 'merge');
});

// ---- A re-run job beside jobs that finished long ago.

test('rerun: 2 h is measured from the checks still running, not from the finished ones of the same workflow run', () => {
  const open = { status: 'IN_PROGRESS', app: { databaseId: 1 }, workflowRun: { event: 'pull_request', databaseId: 100, workflow: { databaseId: 1 } } };
  const checks = [
    run('test', { startedAt: ago(3 * HOUR), checkSuite: open }),
    run('lint', { status: 'IN_PROGRESS', conclusion: null, startedAt: ago(MIN), checkSuite: open }),
  ];
  const p = pr({ commit: { committedDate: ago(3 * HOUR) }, createdAt: ago(3 * HOUR), checks });
  assert.equal(checksOf(p).runningSince, NOW - MIN);
  is(p, 'wait');
});

test('rerun: a second unfinished workflow run with no check running is still measured from its finished ones', () => {
  const open = (id, workflow) => ({ status: 'IN_PROGRESS', app: { databaseId: 1 }, workflowRun: { event: 'pull_request', databaseId: id, workflow: { databaseId: workflow } } });
  const checks = [
    run('build', { startedAt: ago(3 * HOUR), checkSuite: open(100, 1) }),
    run('lint', { status: 'IN_PROGRESS', conclusion: null, startedAt: ago(MIN), checkSuite: open(200, 2) }),
  ];
  is(pr({ commit: { committedDate: ago(3 * HOUR) }, createdAt: ago(3 * HOUR), checks }), 'needs-you', 'checks running for over 2 h');
});

test('rerun: with no check running, an unfinished suite is measured from the last one that finished, not the first', () => {
  const open = { status: 'IN_PROGRESS', app: { databaseId: 1 }, workflowRun: { event: 'pull_request', databaseId: 100, workflow: { databaseId: 1 } } };
  const checks = [run('lint', { startedAt: ago(2 * MIN), checkSuite: open }), run('test', { startedAt: ago(3 * HOUR), checkSuite: open })];
  for (const listed of [checks, [...checks].reverse()]) {
    const p = pr({ commit: { committedDate: ago(3 * HOUR) }, createdAt: ago(3 * HOUR), checks: listed });
    assert.equal(checksOf(p).runningSince, NOW - 2 * MIN);
    is(p, 'wait');
  }
});

test('rerun: the last finished check is taken per workflow run, so a busy one does not hide a stuck one', () => {
  const open = (id, workflow) => ({ status: 'IN_PROGRESS', app: { databaseId: 1 }, workflowRun: { event: 'pull_request', databaseId: id, workflow: { databaseId: workflow } } });
  const checks = [run('build', { startedAt: ago(3 * HOUR), checkSuite: open(100, 1) }), run('lint', { startedAt: ago(MIN), checkSuite: open(200, 2) })];
  is(pr({ commit: { committedDate: ago(3 * HOUR) }, createdAt: ago(3 * HOUR), checks }), 'needs-you', 'checks running for over 2 h');
});

// ---- Rows that only a rule of their own would separate.

test('the first matching row gives the reason: conflict, then changes requested, then findings, then the failed check', () => {
  const all = { mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED', body: '## Open findings\n', checks: [failed('lint')] };
  is(pr(all), 'needs-you', 'conflicts with main');
  is(pr({ ...all, mergeable: 'MERGEABLE' }), 'needs-you', 'changes requested');
  is(pr({ ...all, mergeable: 'MERGEABLE', reviewDecision: null }), 'needs-you', 'open review findings');
});

test('unstarted: the sentence has to open the message', () => {
  assert.equal(isUnstarted({ isPrivate: true, annotations: [[`Step failed. ${UNSTARTED}`]] }), false);
});

test('runningUpToDate: CI on a head that is behind or in conflict is not CI that a merge would use', () => {
  const busy = (over) => pr({ checks: [running('test', MIN)], ...over });
  assert.equal(runningUpToDate(busy({ mergeStateStatus: 'BLOCKED' })), true);
  for (const over of [{ mergeStateStatus: 'BEHIND' }, { mergeStateStatus: 'DIRTY' }, { mergeable: 'CONFLICTING' }]) {
    assert.equal(runningUpToDate(busy(over)), false, JSON.stringify(over));
  }
  assert.equal(runningUpToDate(pr()), false);
});

// While GitHub has not said whether the PR conflicts, running checks say nothing about a need that is already stored.
test('computing: mergeable UNKNOWN marks the wait even while checks run', () => {
  const p = pr({ mergeable: 'UNKNOWN', checks: [running('b', 40 * MIN)] });
  assert.deepEqual(verdict(p), { verdict: 'wait', reason: '', withoutCi: false, computing: true });
});

// ---- One repo under two spellings.

test('settings: one repo spelled two ways is listed once, as first met, and an owner may hold an underscore', (t) => {
  const repos = ['Acme/Web', 'acme/web', 'acme_corp/web', 'ACME/WEB'];
  assert.deepEqual(settingsOf(t, { repos }).config.repos, ['Acme/Web', 'acme_corp/web']);
});

test('needs: a repo respelled in the list keeps its need, read or not, and logs nothing again', () => {
  const old = [need(1)];
  const listed = ['Acme/Web'];
  assert.deepEqual(mergeNeeds(old, { repos: listed, read: {} }, { now: NOW }), { needs: old, started: [] });
  const got = mergeNeeds(old, { repos: listed, read: { 'Acme/Web': [row(1)] } }, { now: NOW });
  assert.deepEqual([got.needs.length, got.needs[0].since, got.started], [1, old[0].since, []]);
});

test('needs: a list that holds one repo twice counts each PR once', () => {
  const got = mergeNeeds([], { repos: ['acme/web', 'Acme/Web'], read: { 'acme/web': [row(1)], 'Acme/Web': [row(1)] } }, { now: NOW });
  assert.deepEqual([got.needs.length, got.started.length], [1, 1]);
});

test('reads: a repo respelled in the list keeps its count in a row, and a good read ends it', () => {
  const two = { 'acme/web': { count: 2, pushed: false } };
  assert.deepEqual(countReads(two, { failed: ['Acme/Web'], repos: ['Acme/Web'] }, { scheduled: true }), { 'Acme/Web': { count: 3, pushed: false } });
  assert.deepEqual(countReads(two, { repos: ['Acme/Web'] }, { scheduled: false }), two);
  assert.deepEqual(countReads(two, { good: ['Acme/Web'], repos: ['Acme/Web'] }, { scheduled: true }), {});
});
