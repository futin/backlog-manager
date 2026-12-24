import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { failedSuitePaths, flakySummary, runJestWithRerun } from './jest-rerun.mjs';

// `pnpm test`'s jest half reruns only the suites a red run named, once, and calls a green rerun a flake (scripts/jest-rerun.mjs has the why). These cases
// drive it with a fake spawn that writes the `--json --outputFile` report a real jest would, so nothing here starts jest — the real path was proved by hand.

const suite = (name, status) => ({ name, status, assertionResults: [], message: '' });
const report = (results, extra = {}) => ({ success: results.every((r) => r.status === 'passed'), wasInterrupted: false, testResults: results, ...extra });

// One scripted answer per spawn: the exit status, and the report to write at the call's --outputFile (or none, as a jest that crashed before writing).
function fakeSpawn(answers) {
  const calls = [];
  const spawn = (args) => {
    calls.push(args);
    const answer = answers[calls.length - 1];
    assert.ok(answer, `unexpected spawn #${calls.length}: ${args.join(' ')}`);
    const out = args.find((a) => a.startsWith('--outputFile='));
    if (answer.report && out) fs.writeFileSync(out.slice('--outputFile='.length), JSON.stringify(answer.report));
    return { status: answer.status, error: answer.error };
  };
  return { spawn, calls };
}

function work() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jest-rerun-'));
}

test('failedSuitePaths names every failed suite, and only those', () => {
  assert.deepEqual(failedSuitePaths(report([suite('/r/a.test.ts', 'passed'), suite('/r/b.test.ts', 'failed'), suite('/r/c.test.ts', 'failed')])), [
    '/r/b.test.ts',
    '/r/c.test.ts'
  ]);
});

test('failedSuitePaths is null whenever the report cannot explain the red by failed suites', () => {
  assert.equal(failedSuitePaths(null), null);
  assert.equal(failedSuitePaths({}), null);
  assert.equal(failedSuitePaths(report([suite('/r/a.test.ts', 'passed')])), null, 'red with every suite passed: open handles, a threshold — not a flake');
  assert.equal(failedSuitePaths(report([suite('/r/b.test.ts', 'failed')], { wasInterrupted: true })), null, 'an interrupted run named only what it reached');
});

test('a green first run is the answer: one spawn, nothing flaky', () => {
  const { spawn, calls } = fakeSpawn([{ status: 0, report: report([suite('/r/a.test.ts', 'passed')]) }]);
  const r = runJestWithRerun({ spawn, dir: work(), log: () => {} });
  assert.deepEqual(r, { ok: true, flaky: [] });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('--json'));
});

test('a red run whose failed suites pass on the rerun is green, and names them flaky', () => {
  const { spawn, calls } = fakeSpawn([
    { status: 1, report: report([suite('/r/a.test.ts', 'passed'), suite('/r/b.test.ts', 'failed'), suite('/r/c.test.ts', 'failed')]) },
    { status: 0, report: report([suite('/r/b.test.ts', 'passed'), suite('/r/c.test.ts', 'passed')]) }
  ]);
  const r = runJestWithRerun({ spawn, dir: work(), log: () => {} });
  assert.deepEqual(r, { ok: true, flaky: ['/r/b.test.ts', '/r/c.test.ts'] });
  assert.equal(calls.length, 2);
  const i = calls[1].indexOf('--runTestsByPath');
  assert.ok(i >= 0, 'the rerun names its suites by path, never as regexes');
  assert.deepEqual(calls[1].slice(i + 1), ['/r/b.test.ts', '/r/c.test.ts']);
  assert.ok(!calls[1].includes('/r/a.test.ts'), 'a suite that passed is not rerun');
});

test('a suite that fails again on the rerun keeps jest red', () => {
  const { spawn, calls } = fakeSpawn([
    { status: 1, report: report([suite('/r/b.test.ts', 'failed')]) },
    { status: 1, report: report([suite('/r/b.test.ts', 'failed')]) }
  ]);
  assert.deepEqual(runJestWithRerun({ spawn, dir: work(), log: () => {} }), { ok: false, flaky: [] });
  assert.equal(calls.length, 2, 'one rerun, never a loop');
});

test('no rerun when the red run left nothing to rerun', () => {
  for (const [why, answer] of [
    ['no report written', { status: 1 }],
    ['every suite passed', { status: 1, report: report([suite('/r/a.test.ts', 'passed')]) }],
    ['interrupted', { status: 1, report: report([suite('/r/b.test.ts', 'failed')], { wasInterrupted: true }) }],
    ['could not spawn', { status: null, error: new Error('ENOENT') }]
  ]) {
    const { spawn, calls } = fakeSpawn([answer]);
    assert.deepEqual(runJestWithRerun({ spawn, dir: work(), log: () => {} }), { ok: false, flaky: [] }, why);
    assert.equal(calls.length, 1, why);
  }
});

test('flakySummary is one short line of repo-relative suites, capped', () => {
  assert.equal(flakySummary([], '/r'), '');
  assert.equal(flakySummary(['/r/test/a.test.ts'], '/r'), 'flaky: 1 suite failed, then passed on rerun — test/a.test.ts');
  const many = Array.from({ length: 7 }, (_, i) => `/r/test/s${i}.test.ts`);
  assert.equal(
    flakySummary(many, '/r'),
    'flaky: 7 suites failed, then passed on rerun — test/s0.test.ts, test/s1.test.ts, test/s2.test.ts, test/s3.test.ts, test/s4.test.ts, +2 more'
  );
});
