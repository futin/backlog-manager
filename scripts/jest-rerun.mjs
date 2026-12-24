// `pnpm test`'s jest half: run `test:jest` once, and when it is red, rerun ONLY the suites it named as failed, once. A rerun that passes makes the jest
// half green and is reported as flaky; a rerun that fails again keeps it red. scripts/test-all.mjs is the one caller.
//
// Why it exists: run-20261224-113429, item 848. The orchestrator verifies an item with `pnpm test` off package.json, on a machine where other sessions held
// the load average between 30 and 70. Jest went red on 5 suites / 78 tests, every one a timeout (`test/jira/jira-links-store.test.ts:224` among them); the
// driver reran just those suites with `--onlyFailures` and all 274 tests passed in 67 s, but the only verdict verify accepts is a whole command's exit code,
// so it ran the entire suite again — 14 more minutes, and 40 min of `verifying` for a 6-line change. Rerunning the failed suites here gives the same answer
// in about a minute, inside the one command verify already runs, for a human's `pnpm test` and CI alike.
//
// Why ONLY the failed suites, and only once: a suite that failed on load is cheap to retry alone, and with the rest of the run gone the machine is quieter
// than it was the first time; a real break fails again just as cheaply. A loop would turn "flaky" into "eventually passed", which is not evidence.
//
// Why a flake is still visible: the summary names every suite that needed the rerun (flakySummary, on stderr — test-all.mjs explains why stderr), and under
// GitHub Actions it becomes a `::warning::` annotation on the run, so a suite that starts flaking in CI is seen rather than silently retried forever.
//
// Not rerun at all, and left red: a run that wrote no report (jest crashed or could not start), a red run whose report names no failed suite (an open
// handle, a coverage threshold — nothing a rerun of suites can change), and an interrupted run, whose report names only the suites it got to.
//
// The suite list comes from jest's own `--json --outputFile` report, not from parsing its console output: the report is the structured answer jest already
// writes, and `--runTestsByPath` takes those absolute paths as paths, so a file name holding regex characters is never misread as a pattern.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// The failed suites' absolute paths, or null when the report cannot explain the red by failed suites (see the header for each case).
export function failedSuitePaths(report) {
  if (!report || typeof report !== 'object' || report.wasInterrupted || !Array.isArray(report.testResults)) return null;
  const failed = report.testResults.filter((r) => r && r.status === 'failed' && typeof r.name === 'string').map((r) => r.name);
  return failed.length > 0 ? failed : null;
}

function readReport(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// `pnpm run test:jest <args>` — delegating to the named script, never re-spelling it, as test-all.mjs requires. pnpm forwards the extra args to jest as is.
function spawnJest(args) {
  return spawnSync('pnpm', ['run', 'test:jest', ...args], { stdio: 'inherit', shell: process.platform === 'win32' });
}

// `dir` holds the two reports and belongs to the caller. `spawn(args)` is the seam the tests use; it returns spawnSync's `{ status, error }`.
export function runJestWithRerun({ dir, spawn = spawnJest, log = (line) => console.error(line) }) {
  const first = path.join(dir, 'jest-first.json');
  const run1 = spawn(['--json', `--outputFile=${first}`]);
  if (!run1.error && run1.status === 0) return { ok: true, flaky: [] };
  if (run1.error) {
    log(`\njest: could not run \`pnpm run test:jest\` — ${run1.error.message}`);
    return { ok: false, flaky: [] };
  }

  const failed = failedSuitePaths(readReport(first));
  if (failed === null) return { ok: false, flaky: [] };

  log(`\njest: ${failed.length} suite${failed.length === 1 ? '' : 's'} failed — rerunning only ${failed.length === 1 ? 'it' : 'those'}, once, to tell a flake from a break.\n`);
  const run2 = spawn(['--json', `--outputFile=${path.join(dir, 'jest-rerun.json')}`, '--runTestsByPath', ...failed]);
  return !run2.error && run2.status === 0 ? { ok: true, flaky: failed } : { ok: false, flaky: [] };
}

// One line, repo-relative, at most five suites named — it has to survive the 20-line tail verify records, beside the PASS/FAIL lines.
export function flakySummary(flaky, root) {
  if (flaky.length === 0) return '';
  const shown = flaky.slice(0, 5).map((p) => path.relative(root, p));
  const more = flaky.length > shown.length ? `, +${flaky.length - shown.length} more` : '';
  return `flaky: ${flaky.length} suite${flaky.length === 1 ? '' : 's'} failed, then passed on rerun — ${shown.join(', ')}${more}`;
}
