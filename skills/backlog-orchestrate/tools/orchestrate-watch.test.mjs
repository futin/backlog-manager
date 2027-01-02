// `watch`, `keepalive`, `verify`, `reconcile` and `abort` over real child processes and real worktrees, and the run lock serialising their writes.
// orchestrate.mjs's suite is split across the orchestrate*.test.mjs files beside it, because `node --test` runs files in parallel and the tests inside one
// file one after another (#390). The shared harness is orchestrate-test-lib.mjs. A new case goes into the file for its topic; a file that grows past ~60 s
// on an idle run is split again rather than grown — docs/subsystems/invariants.md, "Where a test file sits decides which runner executes it".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
// The namespace import is for exports a later case reaches for by name, so a missing export fails ITS case rather
// than the whole file's link step.
import * as orch from './orchestrate.mjs';
import {
  CLI_MAX_BUFFER,
  LOGIN_A,
  LOGIN_B,
  SCRIPT,
  STREAM_INIT,
  STREAM_USAGE,
  TEST_SESSION_ID,
  assertRefused,
  branchList,
  commitEverything,
  effectiveStop,
  GROOMED_BUG_BODY,
  apiItem,
  gateRoutes,
  gitOk,
  limitTranscriptAs,
  loginAs,
  mergeCheckFixture,
  orchFixture,
  posts,
  readRunJson,
  run,
  runApi,
  runAs,
  runFile,
  seedReadyTask,
  trackerFixture,
  transcriptAs,
  treeListing,
  withApi,
  writeControl
} from './orchestrate-test-lib.mjs';

const STREAM_NOINIT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'stream-noinit.jsonl');
// Fix round 1 (Minor): a leading line that isn't valid JSON at all, ahead of
// a real init event — pins findSessionIdInJsonl's malformed-line-skip branch
// (a bad line is swallowed and parsing continues, it is never a wedge).
const STREAM_MALFORMED_THEN_INIT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'stream-malformed-then-init.jsonl');

// --- Task 5 fixtures: real child processes and real git worktrees ----------
// watch's contract is about a real pid and a real (possibly live-appended)
// file, and abort/reconcile's contract is about real git worktrees/branches
// — the brief bans stubbing any of this out, so these helpers all shell out
// for real rather than mocking process liveness or git state.

// A real, short-lived child for watch's pid-liveness tests. t.after kills it
// defensively (SIGKILL, errors ignored) so a test that asserts before the
// child would have exited on its own never leaves an orphan node process
// running past this file's own test run.
function spawnChild(t, ms) {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], { stdio: 'ignore' });
  t.after(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // already dead — nothing to clean up
    }
  });
  return child;
}

// Runs the CLI asynchronously rather than through `run()`'s blocking
// spawnSync — required for any test that ALSO owns a short-lived
// `spawnChild` expected to die WHILE the CLI call is in flight. `spawnSync`
// blocks this test file's own event loop for the whole call, which stops
// Node from reaping ITS OWN already-exited child in the meantime — a
// zombie process still answers `kill(pid, 0)` as "alive" until its parent
// reaps it (a real POSIX rule, not a bug in cmdWatch), so a test using
// `run()` here would see watch's pid check spuriously stay true for the
// zombie's entire lifetime. Using `spawn`+`await once(..., 'close')` instead
// keeps this process's event loop free to reap that child the moment it
// actually exits, exactly like a real caller (a shell driving `claude -p
// … &` and `orchestrate.mjs watch` as separate, unrelated processes) would
// never have this problem in the first place.
async function runAsync(cwd, home, ...args) {
  const proc = spawn('node', [SCRIPT, ...args], { cwd, env: { ...process.env, BM_ORCH_HOME: home, CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID } });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (d) => {
    stdout += d;
  });
  proc.stderr.on('data', (d) => {
    stderr += d;
  });
  // `close`, not `exit`: a process can be reported gone while its last output is still in the pipe, and these callers read it.
  const [status] = await once(proc, 'close');
  return { status, stdout, stderr };
}

// --- Task 5: watch --------------------------------------------------------
// Every case here uses a real `node -e` child (never a mock of process
// liveness) and the two checked-in stream-json fixture heads — see this
// file's own header comment for why, and the brief's own ban on ever
// invoking the real `claude` binary from an automated test.

// Test case 1: a short-lived child + stream-init.jsonl → exits 0 the moment
// the child dies, the fixture's session id landed in run.json via the same
// field cmdStage's own `--session` writes, and updatedAt strictly advanced.
test('watch exits 0 the moment a short-lived child dies, with the fixture session id landed in run.json and updatedAt moved', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-9', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const before = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));

  const child = spawnChild(t, 200);

  // runAsync, not the blocking `run()` — see that helper's own comment:
  // this test's own event loop must stay free to reap `child` the moment
  // it actually exits, or `child.pid` looks "alive" to watch's pid check
  // for as long as this test's process is blocked, zombie or not.
  const out = await runAsync(
    project,
    home,
    'watch',
    'task-9',
    '--pid',
    String(child.pid),
    '--jsonl',
    STREAM_INIT,
    '--interval-ms',
    '30',
    '--budget-ms',
    '5000'
  );

  assert.equal(out.status, 0, out.stderr);
  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  const item = after.queue.find((q) => q.id === 'task-9');
  assert.equal(item.sessionId, 'a1b2c3d4-5e6f-4a1b-8c2d-9f0e1a2b3c4d');
  assert.ok(Date.parse(after.updatedAt) > Date.parse(before.updatedAt), 'updatedAt did not strictly advance');
});

// Test case 2: a long-lived child with a tiny budget → exits 3 (child still
// alive; the test kills it), having heartbeated at least twice along the
// way — sampled by polling run.json from a SEPARATE process while watch's
// own blocking loop runs, since watch itself is synchronous end-to-end (see
// orchestrate.mjs's own sleepSync comment for why that is safe here).
// The `updatedAt` that `init` wrote is excluded: it is on disk before the watch starts, so counting it let a watch that heartbeats once pass (#924).
// The budget is wall time (#586), so it is ten intervals long: a late wake on a slow machine still leaves room for a second tick.
test('watch heartbeats at least twice before its budget elapses, then exits 3 with the child still alive', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-11', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const file = runFile(home, project);
  const readUpdatedAt = () => JSON.parse(fs.readFileSync(file, 'utf8')).updatedAt;
  const initialUpdatedAt = Date.parse(readUpdatedAt());

  const child = spawnChild(t, 60_000);
  const watchProc = spawn(
    'node',
    [SCRIPT, 'watch', 'task-11', '--pid', String(child.pid), '--jsonl', STREAM_NOINIT, '--interval-ms', '100', '--budget-ms', '1000'],
    { cwd: project, env: { ...process.env, BM_ORCH_HOME: home, CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID } }
  );
  t.after(() => {
    try {
      watchProc.kill('SIGKILL');
    } catch {
      // already exited
    }
  });

  const heartbeats = new Set();
  const sample = () => {
    const updatedAt = readUpdatedAt();
    if (Date.parse(updatedAt) > initialUpdatedAt) heartbeats.add(updatedAt);
  };
  const poll = setInterval(() => {
    try {
      sample();
    } catch {
      // a transient read racing writeRunAtomic's rename — try again next tick
    }
  }, 20);

  const [code] = await once(watchProc, 'exit');
  clearInterval(poll);
  // One last read: a heartbeat written between the last poll and the exit still counts.
  sample();

  assert.equal(code, 3);
  assert.ok(heartbeats.size >= 2, `expected at least two distinct heartbeats from the watch itself, saw ${heartbeats.size}`);
  assert.deepEqual([child.exitCode, child.signalCode], [null, null], 'the child died before the watch exited');
  child.kill('SIGKILL');
});

// Test case 3: stream-noinit.jsonl (no init-type event anywhere in it) never
// crashes and never picks up the OTHER lines' own `session_id` fields —
// only a `type:"system","subtype":"init"` event counts. Exit is still
// governed purely by the pid rule.
test('watch with stream-noinit.jsonl never finds a session id, and still exits cleanly once the child dies', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-12', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const child = spawnChild(t, 200);

  // runAsync — see test case 1's own comment on why the blocking `run()`
  // would risk seeing a zombie `child` as falsely "alive."
  const out = await runAsync(
    project,
    home,
    'watch',
    'task-12',
    '--pid',
    String(child.pid),
    '--jsonl',
    STREAM_NOINIT,
    '--interval-ms',
    '30',
    '--budget-ms',
    '5000'
  );

  assert.equal(out.status, 0, out.stderr);
  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(after.queue.find((q) => q.id === 'task-12').sessionId, null);
});

// Fix round 1 (Minor): a leading line that isn't valid JSON at all must be
// skipped, not treated as a wedge — findSessionIdInJsonl's own lenient
// branch, pinned directly rather than only implied by stream-noinit.jsonl
// (which never has a bad line, only a plain absence of an init event).
test('watch skips a malformed leading line and still finds the session id on the line after it', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-15', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const child = spawnChild(t, 200);

  const out = await runAsync(
    project,
    home,
    'watch',
    'task-15',
    '--pid',
    String(child.pid),
    '--jsonl',
    STREAM_MALFORMED_THEN_INIT,
    '--interval-ms',
    '30',
    '--budget-ms',
    '5000'
  );

  assert.equal(out.status, 0, out.stderr);
  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(after.queue.find((q) => q.id === 'task-15').sessionId, 'deadbeef-1111-4fff-8fff-222222222222');
});

// The normal order for a fresh dispatch: the transcript is empty (or holds half a line) on the first check and gains its init event later. A watch that
// scanned only once would leave `sessionId` null, and `reconcile` would then suggest redispatching where it could have resumed.
test('watch picks up the session id from an init event appended after its first check', async (t) => {
  const fx = watchFixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-jsonl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jsonl = path.join(dir, 'task-9.jsonl');
  const init = fs.readFileSync(STREAM_INIT, 'utf8');
  fs.writeFileSync(jsonl, init.slice(0, 20));
  const child = spawnChild(t, 60_000);
  const before = readRunFile(fx).updatedAt;

  const watching = startCli(t, fx, {}, 'watch', 'task-9', '--pid', String(child.pid), '--jsonl', jsonl, '--interval-ms', '20', '--budget-ms', '30000');
  // A heartbeat proves a check has already run over the incomplete file.
  await until(() => readRunFile(fx).updatedAt !== before, 'the watch never ticked');
  assert.equal(readRunFile(fx).queue[0].sessionId, null);
  fs.appendFileSync(jsonl, init.slice(20));
  await until(() => readRunFile(fx).queue[0].sessionId === 'a1b2c3d4-5e6f-4a1b-8c2d-9f0e1a2b3c4d', 'the appended init event was never read');

  child.kill('SIGKILL');
  const out = await watching.done;
  assert.equal(out.status, 0, out.stderr);
});

// Supplementary: a `--jsonl` file that never gets created is tolerated for
// exactly one interval (the child may not have opened it yet) but is a
// hard exit-1 the moment a SECOND check still finds it missing.
// --- #628: the usage limit ---------------------------------------------
//
// A dead child whose transcript ends in the usage limit is exit 12, not today's 0: the driver must stage nothing and wait, never Inspect a session
// whose empty Outcome would read as a death. The child is reaped before `watch` starts, so its pid is gone on the first check.
async function deadPid(t) {
  const child = spawnChild(t, 0);
  await once(child, 'exit');
  return child.pid;
}

function watchFixture(t) {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-9', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  return { home, project };
}

const holdFile = (home) => path.join(home, 'usage-hold.json');

test('watch on a dead child whose transcript hit the usage limit exits 12 with one limit line, a stamp and the hold file', async (t) => {
  const { home, project } = watchFixture(t);
  const { file, until } = limitTranscriptAs(t, 'limit-five-hour.jsonl', 'task-9.jsonl');

  const out = await runAsync(project, home, 'watch', 'task-9', '--pid', String(await deadPid(t)), '--jsonl', file, '--interval-ms', '30', '--budget-ms', '5000');

  assert.equal(out.status, 12, out.stderr);
  assert.equal(out.stdout, `${JSON.stringify({ limit: { until, resetKnown: true } })}\n`);
  const item = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue.find((q) => q.id === 'task-9');
  assert.equal(item.limit.until, until);
  assert.equal(item.limit.transcript, file);
  assert.equal(JSON.parse(fs.readFileSync(holdFile(home), 'utf8')).source.itemId, 'task-9');
});

test("watch files the limit under the driver's own account, and stamps that account's reset although another account is held longer", async (t) => {
  const { home, project } = watchFixture(t);
  const { file, until } = limitTranscriptAs(t, 'limit-five-hour.jsonl', 'task-9.jsonl');
  const longer = JSON.stringify({ until: new Date(Date.now() + 5 * 3600_000).toISOString(), source: {} });
  fs.writeFileSync(path.join(home, `usage-hold-${LOGIN_A}.json`), longer);

  const args = ['watch', 'task-9', '--pid', String(await deadPid(t)), '--jsonl', file, '--interval-ms', '30', '--budget-ms', '5000'];
  const out = await runAsyncEnv(project, home, loginAs(t, LOGIN_B), ...args);

  assert.equal(out.status, 12, out.stderr);
  assert.equal(out.stdout, `${JSON.stringify({ limit: { until, resetKnown: true } })}\n`);
  assert.equal(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue.find((q) => q.id === 'task-9').limit.until, until);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, `usage-hold-${LOGIN_B}.json`), 'utf8')).until, until);
  assert.equal(fs.readFileSync(path.join(home, `usage-hold-${LOGIN_A}.json`), 'utf8'), longer);
  assert.equal(fs.existsSync(holdFile(home)), false);
});

test('watch on a dead child with a healthy transcript is today\'s exit 0, with no stamp and no hold file', async (t) => {
  const { home, project } = watchFixture(t);
  const { file } = limitTranscriptAs(t, 'healthy.jsonl', 'task-9.jsonl');

  const out = await runAsync(project, home, 'watch', 'task-9', '--pid', String(await deadPid(t)), '--jsonl', file, '--interval-ms', '30', '--budget-ms', '5000');

  assert.equal(out.status, 0, out.stderr);
  const item = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue.find((q) => q.id === 'task-9');
  assert.equal(item.limit, undefined);
  assert.equal(fs.existsSync(holdFile(home)), false);
});

test('watch\'s own session-id write keeps an existing usage-limit stamp — only stage --session clears it', async (t) => {
  const { home, project } = watchFixture(t);
  const file = runFile(home, project);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.queue.find((q) => q.id === 'task-9').limit = { at: '2027-01-15T07:00:00.000Z', until: '2027-01-15T08:00:00.000Z', transcript: '/l/task-9.jsonl' };
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  const { file: jsonl } = limitTranscriptAs(t, 'healthy.jsonl', 'task-9.jsonl');

  const out = await runAsync(project, home, 'watch', 'task-9', '--pid', String(await deadPid(t)), '--jsonl', jsonl, '--interval-ms', '30', '--budget-ms', '5000');

  assert.equal(out.status, 0, out.stderr);
  const item = JSON.parse(fs.readFileSync(file, 'utf8')).queue.find((q) => q.id === 'task-9');
  assert.equal(item.sessionId, 'sess-limit');
  assert.equal(item.limit.until, '2027-01-15T08:00:00.000Z');
});

test('watch on a dead child with an unreadable transcript is still exit 1, never 12', async (t) => {
  const { home, project } = watchFixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-wedge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const out = await runAsync(project, home, 'watch', 'task-9', '--pid', String(await deadPid(t)), '--jsonl', dir, '--interval-ms', '30', '--budget-ms', '5000');

  assertRefused(out, 1, /could not be read .* parse wedge/);
  assert.equal(fs.existsSync(holdFile(home)), false);
});

test('watch: a stop request still wins over a usage-limit transcript (exit 10, not 12)', async (t) => {
  const { home, project } = watchFixture(t);
  const { file } = limitTranscriptAs(t, 'limit-five-hour.jsonl', 'task-9.jsonl');
  effectiveStop(home, project);

  // runAsync sets no control home, and the stop request lives there.
  const out = await runAsyncEnv(project, home, { BM_ORCH_CONTROL_HOME: `${home}-control` }, 'watch', 'task-9', '--pid', String(await deadPid(t)), '--jsonl', file, '--interval-ms', '30', '--budget-ms', '5000');

  assert.equal(out.status, 10, out.stderr);
  assert.equal(fs.existsSync(holdFile(home)), false);
});

test('watch exits 1 when the jsonl file is still missing after the first interval', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-13', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const child = spawnChild(t, 60_000);
  const missingJsonl = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-jsonl-')), 'never-written.jsonl');

  const out = run(project, home, 'watch', 'task-13', '--pid', String(child.pid), '--jsonl', missingJsonl, '--interval-ms', '30', '--budget-ms', '5000');

  assertRefused(out, 1, /--jsonl file not found after the first interval: .*never-written\.jsonl/);
  child.kill('SIGKILL');
});

// Supplementary: a "parse wedge" — `--jsonl` naming something that is not
// even readable as a file (here, a directory) — is a hard exit-1 on the
// very FIRST check, distinct from the missing-file grace period above.
test('watch exits 1 when --jsonl names something unreadable as a file at all (a parse wedge)', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-14', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const child = spawnChild(t, 60_000);
  const dirAsJsonl = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-wedge-'));
  t.after(() => fs.rmSync(dirAsJsonl, { recursive: true, force: true }));

  const out = run(project, home, 'watch', 'task-14', '--pid', String(child.pid), '--jsonl', dirAsJsonl, '--interval-ms', '30', '--budget-ms', '5000');

  assertRefused(out, 1, /could not be read .* parse wedge/);
  child.kill('SIGKILL');
});

test('watch with no run exits 3 before ever touching the pid or jsonl file', (t) => {
  const { home, project } = orchFixture(t);

  const out = run(project, home, 'watch', 'ghost-1', '--pid', '999999', '--jsonl', '/nonexistent');

  assert.equal(out.status, 3);
});

test('watch with an unknown item id exits 1', (t) => {
  const { home, project } = orchFixture(t);
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const out = run(project, home, 'watch', 'ghost-1', '--pid', '999999', '--jsonl', '/nonexistent');

  assertRefused(out, 1, /unknown item id: ghost-1/);
});

test('watch missing --pid or --jsonl exits 1', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-1', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  assertRefused(run(project, home, 'watch', 'task-1', '--jsonl', STREAM_INIT), 1, /^usage: orchestrate\.mjs watch <itemId> --pid/m);
  assertRefused(run(project, home, 'watch', 'task-1', '--pid', '123'), 1, /^usage: orchestrate\.mjs watch <itemId> --pid/m);
});

// The dead pid ends a watch that accepted a bad value on its first check, so a lost refusal shows as a wrong status rather than a hang.
test('watch refuses a --pid, --interval-ms or --budget-ms that is not a positive integer, writing nothing', async (t) => {
  const { home, project } = watchFixture(t);
  const before = fs.readFileSync(runFile(home, project), 'utf8');
  const gone = String(await deadPid(t));

  for (const flag of ['--pid', '--interval-ms', '--budget-ms']) {
    for (const value of ['0', '-1', '1.5', 'abc']) {
      const flags = { '--pid': gone, '--jsonl': STREAM_INIT, '--interval-ms': '20', '--budget-ms': '200', [flag]: value };
      const out = run(project, home, 'watch', 'task-9', ...Object.entries(flags).flat());

      // `--interval-ms abc` and `--budget-ms abc` are answered with `NaN`, not with what was typed, so the value is left out for those two rather than pinned.
      const said = value === 'abc' && flag !== '--pid' ? '' : `: ${value.replace('.', '\\.')}$`;
      assertRefused(out, 1, new RegExp(`${flag} must be a positive integer${said}`, 'm'), `${flag} ${value}`);
    }
  }
  assert.equal(fs.readFileSync(runFile(home, project), 'utf8'), before);
});

// --- Task 5: verify ---------------------------------------------------------
// verify's own `--cwd` is a SEPARATE directory from the project root
// resolveProjectRoot() finds from the CLI's own process cwd — exactly the
// worktree-vs-project-root split this file's header comment on
// resolveProjectRoot documents. Every test below spawns the CLI with `cwd:
// project` (so run.json resolves normally) while pointing `--cwd` at an
// unrelated throwaway directory standing in for "the item's worktree."

// Test case 4: backlog/verify.json with one passing, one failing command.
test('verify runs backlog/verify.json commands in order, capturing pass/fail and tails; exit 1 on any failure', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-1', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.mkdirSync(path.join(worktree, 'backlog'), { recursive: true });
  fs.writeFileSync(
    path.join(worktree, 'backlog', 'verify.json'),
    JSON.stringify({ commands: ['node -e "process.exit(0)"', 'node -e "console.error(\'boom\'); process.exit(1)"'] })
  );

  const out = run(project, home, 'verify', 'task-1', '--cwd', worktree, '--json');

  assert.equal(out.status, 1, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].cmd, 'node -e "process.exit(0)"');
  assert.equal(rows[0].ok, true);
  assert.equal(rows[1].ok, false);
  assert.match(rows[1].tail, /boom/);
  const written = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.deepEqual(written.queue[0].verification, rows);
});

// Test case 5: no verify.json, package.json with only a `test` script.
test('verify with no verify.json falls back to the package.json test script only', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-2', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));

  const out = run(project, home, 'verify', 'task-2', '--cwd', worktree, '--json');

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cmd, 'npm run test');
  assert.equal(rows[0].ok, true);
});

test('verify prefers pnpm run when pnpm-lock.yaml is present, and orders test/typecheck/build', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-3', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.writeFileSync(path.join(worktree, 'pnpm-lock.yaml'), '');
  fs.writeFileSync(
    path.join(worktree, 'package.json'),
    JSON.stringify({ scripts: { build: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"', typecheck: 'node -e "process.exit(0)"' } })
  );

  const out = run(project, home, 'verify', 'task-3', '--cwd', worktree, '--json');

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((r) => r.cmd),
    ['pnpm run test', 'pnpm run typecheck', 'pnpm run build']
  );
});

// No lockfile in the verified directory (a workspace member, say), so `packageManager` alone has to pick the runner. Both runners are stubs on PATH: the case
// is about which one is called, and a real pnpm asked for a pinned version would reach the network through corepack.
test('verify takes the runner from package.json\'s packageManager when there is no pnpm lockfile', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-3', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-bin-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  for (const runner of ['npm', 'pnpm']) fs.writeFileSync(path.join(bin, runner), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  for (const [packageManager, expected] of [
    ['pnpm@9.0.0', 'pnpm run test'],
    ['npm@10.0.0', 'npm run test']
  ]) {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
    t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
    fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ packageManager, scripts: { test: 'true' } }));

    const out = spawnSync('node', [SCRIPT, 'verify', 'task-3', '--cwd', worktree, '--json'], {
      encoding: 'utf8',
      cwd: project,
      maxBuffer: CLI_MAX_BUFFER,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        BM_ORCH_HOME: home,
        BM_ORCH_CONTROL_HOME: `${home}-control`,
        CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID
      }
    });

    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(
      JSON.parse(out.stdout).map((r) => r.cmd),
      [expected],
      packageManager
    );
  }
});

// Test case 6: nothing resolvable at all → exit 5, zero rows written.
test('verify with nothing resolvable exits 5 and writes zero verification rows', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-4', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const before = fs.readFileSync(runFile(home, project));

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));

  const out = run(project, home, 'verify', 'task-4', '--cwd', worktree, '--json');

  assert.equal(out.status, 5);
  assert.deepEqual(JSON.parse(out.stdout), []);
  assert.ok(before.equals(fs.readFileSync(runFile(home, project))), 'run.json must be untouched when nothing was resolved');
});

// Reuses Task 4's own extractDoneWhenCommands rather than a second parser —
// this is the test proving that reuse actually happened: a fenced `## Done
// when` block in the item's WORKTREE copy adds its own commands after the
// baseline, and an exact repeat of a baseline command collapses to one row.
test('verify appends the item\'s own fenced "## Done when" commands after the baseline, de-duplicating an exact repeat', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-5', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  // Placed under done/, not open/ — by the time verify runs, backlog-execute
  // has typically already moved the item there (see the design spec's own
  // per-item loop, step 2), so verify's own item-file search must look in
  // both, not just open/ the way listOpenItems (the gate's own reader) does.
  fs.mkdirSync(path.join(worktree, 'backlog', 'tasks', 'done'), { recursive: true });
  fs.writeFileSync(
    path.join(worktree, 'backlog', 'tasks', 'done', 'task-5-fixture.md'),
    '---\nid: task-5\ntitle: Some task\ncreated: 2026-08-01\n---\n\n## Plan\n\nDone.\n\n## Done when\n\n```bash\nnode -e "process.exit(0)"\necho only-in-done-when\n```\n'
  );
  fs.writeFileSync(path.join(worktree, 'backlog', 'verify.json'), JSON.stringify({ commands: ['node -e "process.exit(0)"'] }));

  const out = run(project, home, 'verify', 'task-5', '--cwd', worktree, '--json');

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((r) => r.cmd),
    ['node -e "process.exit(0)"', 'echo only-in-done-when']
  );
});

// Fix round 1 (Minor): a non-string entry in verify.json's own `commands`
// array must be a clean, code-1 OrchestrateError — not a raw exception from
// handing a number/object straight to `spawnSync` inside runVerifyCommand.
// Also pins that this is a HARD failure, never silently treated as "no
// verify.json" and quietly falling back to package.json scripts.
test('verify.json with a non-string commands entry exits 1 with a clean message, and writes nothing', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-6', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const before = fs.readFileSync(runFile(home, project));

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.mkdirSync(path.join(worktree, 'backlog'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'backlog', 'verify.json'), JSON.stringify({ commands: ['node -e "process.exit(0)"', 42] }));

  const out = run(project, home, 'verify', 'task-6', '--cwd', worktree, '--json');

  assertRefused(out, 1, /"commands" must be an array of strings/);
  assert.ok(before.equals(fs.readFileSync(runFile(home, project))), 'run.json must be untouched on a malformed verify.json');
});

// The other two ways verify.json can be unusable are NOT refusals: a file that does not parse, or whose `commands` is not an array, gives way to the
// package.json scripts.
test('verify falls back to the package.json scripts when verify.json does not parse or its commands is not an array', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-6', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  for (const content of ['{ "commands": [', JSON.stringify({ commands: 'node -e "process.exit(1)"' })]) {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
    t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
    fs.mkdirSync(path.join(worktree, 'backlog'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'backlog', 'verify.json'), content);
    fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));

    const out = run(project, home, 'verify', 'task-6', '--cwd', worktree, '--json');

    assert.equal(out.status, 0, `${content}: ${out.stderr}`);
    assert.deepEqual(
      JSON.parse(out.stdout).map((r) => r.cmd),
      ['npm run test'],
      content
    );
  }
});

// Final-review Important 4: Node's default spawnSync maxBuffer is 1 MiB, and
// a PASSING command that prints more than that is SIGTERMed — `status` comes
// back `null`, so `status === 0` is false and a green suite is recorded red.
// This test pins the fix by asserting the honest outcome (exit 0, `ok: true`)
// for a command that exits 0 after ~1.6 MiB of stdout; against the old code
// it fails on both the exit status (1) and the row (`ok: false`). The volume
// is generated by the command itself rather than by a fixture file, so the
// 1 MiB threshold is crossed by the CHILD's output — the thing maxBuffer
// actually bounds — and not by anything on disk.
test('verify records a passing command that prints more than 1 MiB as passing, not as a failure', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-7', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.mkdirSync(path.join(worktree, 'backlog'), { recursive: true });
  const chatty = `node -e "for (let i=0;i<20000;i++) console.log('x'.repeat(80))"`;
  fs.writeFileSync(path.join(worktree, 'backlog', 'verify.json'), JSON.stringify({ commands: [chatty] }));

  const out = run(project, home, 'verify', 'task-7', '--cwd', worktree, '--json');

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, true, `a command that exits 0 must be recorded ok: ${rows[0].tail}`);
  // The row is still a TAIL, not the whole 1.6 MiB — the bigger buffer buys
  // an honest exit status, it does not widen what gets stored on the run.
  assert.ok(rows[0].tail.split('\n').length <= 20);
});

// The tail has a second limit beside the 20 lines: a few very long lines must not put megabytes on the run file. The END is what is kept.
test('verify keeps only the last 8 KiB characters of a tail whose lines are very long', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-7', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const worktree = verifyWorktree(t, ['node -e "for (let i = 0; i < 5; i++) console.log(String(i).repeat(4000))"']);

  const out = run(project, home, 'verify', 'task-7', '--cwd', worktree, '--json');

  assert.equal(out.status, 0, out.stderr);
  const printed = [0, 1, 2, 3, 4].map((i) => String(i).repeat(4000)).join('\n');
  assert.equal(JSON.parse(out.stdout)[0].tail, printed.slice(-8192));
});

// Which 20 lines: a failing suite says what broke at the end of its log, so the opening lines are the ones to drop.
test('verify keeps the last 20 lines of a tail, not the first 20', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-7', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const worktree = verifyWorktree(t, ['node -e "for (let i = 1; i <= 30; i++) console.log(String(i))"']);

  const out = run(project, home, 'verify', 'task-7', '--cwd', worktree, '--json');

  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout)[0].tail, Array.from({ length: 20 }, (_, i) => i + 11).join('\n'));
});

// Same finding, the other half: `result.error` is "we could not run this
// command", which must never be recorded as if the command had run and
// reported a failure. E2BIG is the one such error a test can provoke without
// touching the environment — a command string past the OS argument limit —
// and spawnSync returns it with `status: null` and `signal: null`, i.e. the
// exact shape the old `status === 0` line silently reduced to "failed".
test('verify distinguishes "could not run this command" from a command that ran and failed', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-8', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.mkdirSync(path.join(worktree, 'backlog'), { recursive: true });
  const unspawnable = `true # ${'a'.repeat(3 * 1024 * 1024)}`;
  fs.writeFileSync(
    path.join(worktree, 'backlog', 'verify.json'),
    JSON.stringify({ commands: [unspawnable, 'node -e "console.error(\'real failure\'); process.exit(1)"'] })
  );

  const out = run(project, home, 'verify', 'task-8', '--cwd', worktree);

  // Rows read back from the run file, not from stdout, and deliberately
  // without `--json`: run.json is written before anything is printed, so the
  // file is the whole and honest record either way — which is the thing worth
  // asserting on.
  //
  // Both rows are red — an unrunnable command is no more proof the item works
  // than a failing one — but they do not read the same.
  assert.equal(out.status, 1);
  const rows = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue[0].verification;
  assert.equal(rows[0].ok, false);
  assert.match(rows[0].tail, /could not run this command \(E2BIG\)/);
  assert.equal(rows[1].ok, false);
  assert.match(rows[1].tail, /real failure/);
  assert.doesNotMatch(rows[1].tail, /could not run this command/);
});

// SKILL.md's driver reads the exit code and these lines, so the words are pinned as they are printed. Every other case here asks for `--json` or reads run.json.
test('verify without --json prints one PASS or FAIL line per command, and says so when it finds nothing to run', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-7', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const red = run(project, home, 'verify', 'task-7', '--cwd', verifyWorktree(t, ['true', 'false']));
  assert.equal(red.stdout, 'PASS  true\nFAIL  false\n');
  assert.equal(red.status, 1);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const none = run(project, home, 'verify', 'task-7', '--cwd', empty);
  assert.equal(none.status, 5, none.stderr);
  assert.match(none.stdout, /^nothing to verify: /);
});

// #585: a check that never exits used to block verify forever while `watch` kept the run fresh, so nothing ever stepped in. Now each command is bounded
// (`BM_VERIFY_TIMEOUT_MS` shortens the hour to 400 ms here), the hung one is a red row that says it timed out, and the command after it still runs. The
// outer `timeout` is the regression's failure mode: without the bound this spawn is killed at 30 s and the status assertion fails, rather than the suite
// hanging the way the run did.
test('verify kills a command that outlives BM_VERIFY_TIMEOUT_MS and records it as a red "timed out" row, then runs the next command', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-10', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.mkdirSync(path.join(worktree, 'backlog'), { recursive: true });
  // It ignores SIGTERM, so only a SIGKILL ends it inside the bound: `spawnSync` signals once and then waits. The shell's `trap` is in force before anything
  // runs and survives `exec`, and the sleep ends by itself past the outer timeout, so a regression leaves no process behind.
  const hang = "trap '' TERM; exec sleep 40";
  fs.writeFileSync(path.join(worktree, 'backlog', 'verify.json'), JSON.stringify({ commands: [hang, 'node -e "process.exit(0)"'] }));

  const started = Date.now();
  const out = spawnSync('node', [SCRIPT, 'verify', 'task-10', '--cwd', worktree, '--json'], {
    encoding: 'utf8',
    cwd: project,
    maxBuffer: CLI_MAX_BUFFER,
    timeout: 30_000,
    env: {
      ...process.env,
      BM_ORCH_HOME: home,
      BM_ORCH_CONTROL_HOME: `${home}-control`,
      CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID,
      BM_VERIFY_TIMEOUT_MS: '400'
    }
  });
  const elapsed = Date.now() - started;

  assert.equal(out.status, 1, `verify did not return within the bound: ${out.error?.code ?? ''} ${out.stderr}`);
  assert.ok(elapsed < 15_000, `verify took ${elapsed} ms against a 400 ms bound`);
  const rows = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue[0].verification;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].cmd, hang);
  assert.equal(rows[0].ok, false);
  assert.match(rows[0].tail, /^timed out after 400 ms and was killed/);
  assert.doesNotMatch(rows[0].tail, /could not run this command/);
  assert.equal(rows[1].ok, true, 'the command after a timed-out one must still run');
});

// #294: verify's children used to inherit the driver's environment verbatim, and a driver launched under a parent `pnpm` (the dashboard's) carries
// `COREPACK_ROOT`, which makes a non-corepack pnpm earlier on PATH refuse the `packageManager` pin instead of switching — every check red before it ran. The
// unit case pins exactly which keys go (a parent's identity) and which stay (the user's own configuration, PATH included); `orch.verifyEnv` through the
// namespace import, so a missing export fails this case alone.
test('verifyEnv drops COREPACK_ROOT and a parent run\'s npm_* identity keys, keeps PATH and the user\'s own config, and does not mutate its argument', () => {
  const env = {
    PATH: 'p',
    COREPACK_ROOT: 'c',
    COREPACK_HOME: 'h',
    PNPM_HOME: 'ph',
    npm_execpath: 'x',
    npm_config_user_agent: 'u',
    npm_lifecycle_event: 'test',
    npm_package_name: 'n',
    npm_config_registry: 'r'
  };
  const before = { ...env };
  assert.deepEqual(orch.verifyEnv(env), { PATH: 'p', COREPACK_HOME: 'h', PNPM_HOME: 'ph', npm_config_registry: 'r' });
  assert.deepEqual(env, before, 'verifyEnv mutated the env it was given');
});

test('verify runs every check without the driver\'s COREPACK_ROOT or npm_lifecycle_* keys in its environment', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-9', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.mkdirSync(path.join(worktree, 'backlog'), { recursive: true });
  const probe = 'node -e "process.exit(process.env.COREPACK_ROOT || process.env.npm_lifecycle_event ? 1 : 0)"';
  fs.writeFileSync(path.join(worktree, 'backlog', 'verify.json'), JSON.stringify({ commands: [probe] }));

  // `run()` with two extra keys, the shape a driver spawned under a parent `pnpm run` inherits.
  const out = spawnSync('node', [SCRIPT, 'verify', 'task-9', '--cwd', worktree, '--json'], {
    encoding: 'utf8',
    cwd: project,
    maxBuffer: CLI_MAX_BUFFER,
    env: {
      ...process.env,
      BM_ORCH_HOME: home,
      BM_ORCH_CONTROL_HOME: `${home}-control`,
      CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID,
      COREPACK_ROOT: '/x',
      npm_lifecycle_event: 'test'
    }
  });

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, true, 'the check saw the driver\'s COREPACK_ROOT or npm_lifecycle_event');
});

test('verify with no run exits 3', (t) => {
  const { home, project } = orchFixture(t);
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));

  const out = run(project, home, 'verify', 'task-1', '--cwd', worktree);

  assert.equal(out.status, 3);
});

test('verify with an unknown item id exits 1 and writes nothing', (t) => {
  const { home, project } = orchFixture(t);
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const before = fs.readFileSync(runFile(home, project));
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));

  const out = run(project, home, 'verify', 'ghost-1', '--cwd', worktree);

  assertRefused(out, 1, /unknown item id: ghost-1/);
  assert.ok(before.equals(fs.readFileSync(runFile(home, project))));
});

test('verify without --cwd exits 1', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-1', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const out = run(project, home, 'verify', 'task-1');

  assertRefused(out, 1, /usage: orchestrate\.mjs verify <itemId> --cwd <dir>/);
});

// --- Task 5: reconcile -------------------------------------------------
// Read-only, always — every test below either asserts run.json is
// byte-identical before/after, or (like the plan section's own case 8)
// simply never gives reconcile a reason its file would need writing in the
// first place. Real git worktrees throughout, per this file's own
// commitEverything/spawnChild header comment.

test('reconcile suggests redispatch-after-stop when the worktree survives with an in-progress phase: marker but no recorded session id', (t) => {
  const { home, project } = orchFixture(t);
  const itemFile = seedReadyTask(project, 'task-20', 'Some task');
  commitEverything(project, 'seed');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktreePath = path.join(project, '.worktrees', 'task-20');
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', worktreePath, '-b', 'backlog/task-20', 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(run(project, home, 'stage', 'task-20', 'dispatched', '--worktree', worktreePath, '--branch', 'backlog/task-20').status, 0);

  // Simulate a crashed execute session: `start --as execute` wrote
  // started:/phase: onto the WORKTREE's own copy, uncommitted (execute
  // never commits — see the design spec's per-item loop) — and no session
  // id, because the crash happened before watch's own jsonl parse ever
  // caught the init event.
  const worktreeItemFile = path.join(worktreePath, 'backlog', 'tasks', 'open', path.basename(itemFile));
  const original = fs.readFileSync(worktreeItemFile, 'utf8');
  fs.writeFileSync(worktreeItemFile, original.replace('created: 2026-08-01\n---', 'created: 2026-08-01\nstarted: 2026-08-30T10:00:00Z\nphase: execute\n---'));

  const before = fs.readFileSync(runFile(home, project));
  const out = run(project, home, 'reconcile', '--json');

  assert.equal(out.status, 0, out.stderr);
  const [row] = JSON.parse(out.stdout).filter((r) => r.id === 'task-20');
  assert.equal(row.suggestion, 'redispatch-after-stop');
  assert.ok(before.equals(fs.readFileSync(runFile(home, project))), 'reconcile must never write to run.json');
});

test('reconcile suggests resume-session when a session id is already recorded and the marker is still live', (t) => {
  const { home, project } = orchFixture(t);
  const itemFile = seedReadyTask(project, 'task-21', 'Some task');
  commitEverything(project, 'seed');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktreePath = path.join(project, '.worktrees', 'task-21');
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', worktreePath, '-b', 'backlog/task-21', 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(
    run(project, home, 'stage', 'task-21', 'dispatched', '--worktree', worktreePath, '--branch', 'backlog/task-21', '--session', 'sess-abc').status,
    0
  );
  const worktreeItemFile = path.join(worktreePath, 'backlog', 'tasks', 'open', path.basename(itemFile));
  const original = fs.readFileSync(worktreeItemFile, 'utf8');
  fs.writeFileSync(worktreeItemFile, original.replace('created: 2026-08-01\n---', 'created: 2026-08-01\nstarted: 2026-08-30T10:00:00Z\nphase: execute\n---'));

  const out = run(project, home, 'reconcile', '--json');

  assert.equal(out.status, 0, out.stderr);
  const [row] = JSON.parse(out.stdout).filter((r) => r.id === 'task-21');
  assert.equal(row.suggestion, 'resume-session');
});

// Test case 7: the recorded worktree was deleted out-of-band (a plain
// `rm -rf`, never `git worktree remove` — exactly what a crash or a human
// cleaning up by hand leaves behind: git's own admin entry and the branch
// survive, the working directory does not). No file survives to read a
// marker from, so the only honest suggestion is `inspect`, never a
// redispatch that would silently skip billing a marker nobody can see.
test('reconcile suggests inspect when the recorded worktree was deleted out-of-band, since no marker can be read', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-22', 'Some task');
  commitEverything(project, 'seed');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktreePath = path.join(project, '.worktrees', 'task-22');
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', worktreePath, '-b', 'backlog/task-22', 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(run(project, home, 'stage', 'task-22', 'dispatched', '--worktree', worktreePath, '--branch', 'backlog/task-22').status, 0);
  fs.rmSync(worktreePath, { recursive: true, force: true });

  const before = fs.readFileSync(runFile(home, project));
  const out = run(project, home, 'reconcile', '--json');

  assert.equal(out.status, 0, out.stderr);
  const [row] = JSON.parse(out.stdout).filter((r) => r.id === 'task-22');
  assert.equal(row.suggestion, 'inspect');
  assert.ok(before.equals(fs.readFileSync(runFile(home, project))), 'reconcile must never write to run.json');
});

test('reconcile suggests park when neither the worktree directory nor the branch ever actually exist', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-23', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  assert.equal(
    run(project, home, 'stage', 'task-23', 'dispatched', '--worktree', path.join(project, '.worktrees', 'task-23'), '--branch', 'backlog/task-23').status,
    0
  );

  const out = run(project, home, 'reconcile', '--json');

  assert.equal(out.status, 0, out.stderr);
  const [row] = JSON.parse(out.stdout).filter((r) => r.id === 'task-23');
  assert.equal(row.suggestion, 'park');
});

// #628: reconcile finds a session the usage limit cut off from the item's transcripts — the newest by mtime decides — and hands the driver the three
// fields a continuation needs. A crashed driver never watched the session to its end, so there may be no stamp at all; a stamp may also be stale.
function limitReconcileFixture(t, id, { sessionId, marker = false } = {}) {
  const { home, project } = orchFixture(t);
  const itemFile = seedReadyTask(project, id, 'Some task');
  commitEverything(project, 'seed');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const worktreePath = path.join(project, '.worktrees', id);
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', worktreePath, '-b', `backlog/${id}`, 'HEAD'], { encoding: 'utf8' }).status, 0);
  const stage = ['stage', id, 'dispatched', '--worktree', worktreePath, '--branch', `backlog/${id}`];
  if (sessionId) stage.push('--session', sessionId);
  assert.equal(run(project, home, ...stage).status, 0);
  if (marker) {
    const worktreeItemFile = path.join(worktreePath, 'backlog', 'tasks', 'open', path.basename(itemFile));
    const original = fs.readFileSync(worktreeItemFile, 'utf8');
    fs.writeFileSync(worktreeItemFile, original.replace('created: 2026-08-01\n---', 'created: 2026-08-01\nstarted: 2026-08-30T10:00:00Z\nphase: execute\n---'));
  }
  const logs = path.join(home, encodeURIComponent(project), 'logs');
  fs.mkdirSync(logs, { recursive: true });
  // A transcript under `name`, `minutesAgo` old, its init session renamed — every fixture's own init id is `sess-limit`.
  const transcript = (fixture, name, minutesAgo, initId = 'sess-limit') => {
    const { file } = limitTranscriptAs(t, fixture, name, { dir: logs });
    if (fixture !== 'limit-no-init.jsonl') fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('sess-limit', initId));
    const when = new Date(Date.now() - minutesAgo * 60 * 1000);
    fs.utimesSync(file, when, when);
    return file;
  };
  const stamp = (transcriptFile) => {
    const data = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
    data.queue.find((q) => q.id === id).limit = { at: new Date().toISOString(), until: new Date(Date.now() + 3600_000).toISOString(), transcript: transcriptFile };
    fs.writeFileSync(runFile(home, project), JSON.stringify(data, null, 2));
  };
  const reconcileRow = () => {
    const out = run(project, home, 'reconcile', '--json');
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout).find((r) => r.id === id);
  };
  // The command as the resume procedure runs it: no `--json`, one line per item.
  const reconcileText = () => {
    const out = run(project, home, 'reconcile');
    assert.equal(out.status, 0, out.stderr);
    return out.stdout;
  };
  return { home, project, transcript, stamp, reconcileRow, reconcileText };
}

test('reconcile: a stamped limit on the newest transcript, with a marker and a session id, is resume-after-limit, and nothing is written', (t) => {
  const fx = limitReconcileFixture(t, 'task-40', { sessionId: 'EXEC', marker: true });
  const file = fx.transcript('limit-five-hour.jsonl', 'task-40.jsonl', 5, 'EXEC');
  fx.stamp(file);
  const before = fs.readFileSync(runFile(fx.home, fx.project));

  const row = fx.reconcileRow();

  assert.equal(row.suggestion, 'resume-after-limit');
  assert.equal(row.limitTranscript, file);
  assert.equal(row.limitSessionId, 'EXEC');
  assert.equal(row.limitSlot, 1);
  assert.ok(before.equals(fs.readFileSync(runFile(fx.home, fx.project))), 'reconcile must never write to run.json');
  assert.equal(fs.existsSync(path.join(fx.home, 'usage-hold.json')), false, 'reconcile must never write the hold file');
});

test('reconcile: an unwatched death — no stamp, and the newest of three transcripts is a limit — is resume-after-limit on that file', (t) => {
  const fx = limitReconcileFixture(t, 'task-41');
  fx.transcript('healthy.jsonl', 'task-41.jsonl', 30);
  fx.transcript('healthy.jsonl', 'task-41-fix-1.jsonl', 20);
  const newest = fx.transcript('limit-five-hour.jsonl', 'task-41-retry-1.jsonl', 5);

  const row = fx.reconcileRow();

  assert.equal(row.suggestion, 'resume-after-limit');
  assert.equal(row.limitTranscript, newest);
});

test('reconcile: a fix loop that hit the limit resumes the FIXER session, not the execute session the item records', (t) => {
  const fx = limitReconcileFixture(t, 'task-42', { sessionId: 'EXEC', marker: true });
  fx.transcript('healthy.jsonl', 'task-42.jsonl', 30, 'EXEC');
  fx.transcript('limit-five-hour.jsonl', 'task-42-fix-1.jsonl', 5, 'FIXER');

  const row = fx.reconcileRow();

  assert.equal(row.suggestion, 'resume-after-limit');
  assert.equal(row.limitSessionId, 'FIXER');
});

// The resume procedure reads the plain-text report, so the three fields a continuation launch needs must be in it — the fixer's session, not the item's own.
test('reconcile: the plain-text report carries the transcript, session and slot on a limit row, and none of them on an ordinary row', (t) => {
  const limited = limitReconcileFixture(t, 'task-48', { sessionId: 'EXEC', marker: true });
  limited.transcript('healthy.jsonl', 'task-48.jsonl', 30, 'EXEC');
  const file = limited.transcript('limit-five-hour.jsonl', 'task-48-fix-1.jsonl', 5, 'FIXER');
  const ordinary = limitReconcileFixture(t, 'task-49', { sessionId: 'EXEC', marker: true });
  ordinary.transcript('healthy.jsonl', 'task-49.jsonl', 5, 'EXEC');

  assert.equal(
    limited.reconcileText(),
    'task-48  stage=dispatched  worktree=true  branch=true  marker=true  session=EXEC  ' +
      `limitTranscript=${file}  limitSessionId=FIXER  limitSlot=1  -> resume-after-limit\n`
  );
  assert.equal(ordinary.reconcileText(), 'task-49  stage=dispatched  worktree=true  branch=true  marker=true  session=EXEC  -> resume-session\n');
});

test('reconcile: a continuation that hit the limit again chains — its own session id, and the next slot', (t) => {
  const fx = limitReconcileFixture(t, 'task-43');
  fx.transcript('limit-five-hour.jsonl', 'task-43.jsonl', 30, 'EXEC');
  fx.transcript('limit-five-hour.jsonl', 'task-43-limit-1.jsonl', 5, 'L1');

  const row = fx.reconcileRow();

  assert.equal(row.suggestion, 'resume-after-limit');
  assert.equal(row.limitSessionId, 'L1');
  assert.equal(row.limitSlot, 2);
});

test('reconcile: a stale stamp — a newer continuation ended cleanly — falls through to the ladder it always had', (t) => {
  const fx = limitReconcileFixture(t, 'task-44', { marker: true });
  const old = fx.transcript('limit-five-hour.jsonl', 'task-44.jsonl', 30);
  fx.stamp(old);
  fx.transcript('healthy.jsonl', 'task-44-limit-1.jsonl', 5);

  const row = fx.reconcileRow();

  assert.equal(row.suggestion, 'redispatch-after-stop');
  assert.equal(row.limitTranscript, undefined);
});

// `watch --jsonl` takes any path, so the stamp can be the only thing that knows where the session's transcript is: a scan of `logs/` alone would miss it
// and send the item down the ladder for a session that simply died. The older file in `logs/` shows the stamped one competes on mtime like any other.
test('reconcile: a stamped limit transcript outside logs/ is still found, and is resume-after-limit on that file', (t) => {
  const fx = limitReconcileFixture(t, 'task-47', { sessionId: 'EXEC', marker: true });
  fx.transcript('healthy.jsonl', 'task-47.jsonl', 30, 'EXEC');
  const { file } = limitTranscriptAs(t, 'limit-five-hour.jsonl', 'elsewhere.jsonl');
  fx.stamp(file);

  const row = fx.reconcileRow();

  assert.equal(row.suggestion, 'resume-after-limit');
  assert.equal(row.limitTranscript, file);
  assert.equal(row.limitSessionId, 'sess-limit');
});

test('reconcile: a limit transcript with no init event has no session to resume — the suggestion is unchanged', (t) => {
  const marked = limitReconcileFixture(t, 'task-45', { marker: true });
  marked.transcript('limit-no-init.jsonl', 'task-45.jsonl', 5);
  assert.equal(marked.reconcileRow().suggestion, 'redispatch-after-stop');

  const unmarked = limitReconcileFixture(t, 'task-46');
  unmarked.transcript('limit-no-init.jsonl', 'task-46.jsonl', 5);
  assert.equal(unmarked.reconcileRow().suggestion, 'inspect');
});

test('reconcile only reports non-terminal queue items, skipping merged/etc', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-24', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  assert.equal(run(project, home, 'stage', 'task-24', 'merged').status, 0);

  const out = run(project, home, 'reconcile', '--json');

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), []);
});

// Controller ruling on top of the task-3 brief (spec §4's classification
// table lists `branched` in RECONCILE_TERMINAL_STAGES explicitly): an item
// already at this exit has left the pipeline exactly as completely as a
// `merged` one has, so --resume's own reconcile pass must not treat an
// already-delivered branch as unfinished work to redispatch into.
test('reconcile also skips a branched item — branched is a true exit like merged', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-25', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project, '--merge-mode', 'branch').status, 0);
  assert.equal(run(project, home, 'stage', 'task-25', 'branched').status, 0);

  const out = run(project, home, 'reconcile', '--json');

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), []);
});

// Every terminal stage by name, each on its own item, beside one still in flight: a stage dropped from the set, or added to it, shows as a wrong list of ids.
test('reconcile skips an item at each of the seven terminal stages and reports the one still in flight', (t) => {
  const { home, project } = orchFixture(t);
  const stages = ['merged', 'branched', 'failed', 'skipped', 'needs-answers', 'ungroomed', 'parked', 'verifying'];
  const ids = stages.map((_, i) => `task-${60 + i}`);
  for (const id of ids) seedReadyTask(project, id, 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  // Set on disk: reaching every exit through `stage` would test `stage`'s own preconditions, not reconcile's filter.
  const data = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  for (const item of data.queue) item.stage = stages[ids.indexOf(item.id)];
  assert.equal(data.queue.length, stages.length);
  fs.writeFileSync(runFile(home, project), JSON.stringify(data, null, 2));

  const out = run(project, home, 'reconcile', '--json');

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((r) => r.id),
    ['task-67']
  );
});

test('reconcile with no run exits 3', (t) => {
  const { home, project } = orchFixture(t);

  const out = run(project, home, 'reconcile');

  assert.equal(out.status, 3);
});

// --- Task 5: abort -------------------------------------------------------

// Test case 8.
test('abort removes a real worktree and its branch, then finishes the run as aborted', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-26', 'Some task');
  commitEverything(project, 'seed');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktreePath = path.join(project, '.worktrees', 'task-26');
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', worktreePath, '-b', 'backlog/task-26', 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(run(project, home, 'stage', 'task-26', 'dispatched', '--worktree', worktreePath, '--branch', 'backlog/task-26').status, 0);

  const out = run(project, home, 'abort');

  assert.equal(out.status, 0, out.stderr);
  assert.equal(fs.existsSync(worktreePath), false);
  const branchList = spawnSync('git', ['-C', project, 'branch', '--list', 'backlog/task-26'], { encoding: 'utf8' });
  assert.equal(branchList.stdout.trim(), '');
  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(after.status, 'aborted');
  // Fix round 1 (Minor): the one-line human-readable summary — this is the
  // simple "everything torn down cleanly" case, so it names the removed id
  // and reports nothing preserved.
  assert.match(out.stdout, /removed 1 item\(s\) \(task-26\)/);
  assert.match(out.stdout, /left 0 in place/);
});

// Fix round 1 (Important): an earlier version of abort recorded the marker
// in `attention` with instructions to run `backlog.mjs stop` "before the
// worktree is discarded" and then discarded the worktree in the very same
// loop iteration — making that instruction impossible to follow by the time
// anyone could read it, and destroying whatever uncommitted work the live
// session had done. The fix: a marker-carrying item's worktree AND branch
// are left COMPLETELY ALONE (neither `git worktree remove` nor `git branch
// -D` ever runs for it) — see cmdAbort's own header comment for the full
// three-part reasoning. This test asserts the worktree, its item file, and
// its branch all survive byte-for-byte, and that the attention entry names
// both the absolute path and the exact `backlog.mjs stop` command.
test('abort leaves a marker-carrying worktree and its branch completely alone, and names the exact recovery command in attention', (t) => {
  const { home, project } = orchFixture(t);
  const itemFile = seedReadyTask(project, 'task-10', 'Some task');
  commitEverything(project, 'seed');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const worktreePath = path.join(project, '.worktrees', 'task-10');
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', worktreePath, '-b', 'backlog/task-10', 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(run(project, home, 'stage', 'task-10', 'dispatched', '--worktree', worktreePath, '--branch', 'backlog/task-10').status, 0);

  const worktreeItemFile = path.join(worktreePath, 'backlog', 'tasks', 'open', path.basename(itemFile));
  const original = fs.readFileSync(worktreeItemFile, 'utf8');
  const marked = original.replace('created: 2026-08-01\n---', 'created: 2026-08-01\nstarted: 2026-08-30T10:00:00Z\nphase: execute\n---');
  fs.writeFileSync(worktreeItemFile, marked);

  const out = run(project, home, 'abort');

  assert.equal(out.status, 0, out.stderr);
  // The worktree, its branch, AND its (uncommitted) marked item file all
  // survive byte-for-byte — this tool never touched any of it.
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(fs.readFileSync(worktreeItemFile, 'utf8'), marked);
  const branchList = spawnSync('git', ['-C', project, 'branch', '--list', 'backlog/task-10'], { encoding: 'utf8' });
  assert.match(branchList.stdout, /backlog\/task-10/);

  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(after.status, 'aborted', 'abort must still finish the run overall');
  assert.equal(after.attention.length, 1);
  assert.equal(after.attention[0].id, 'task-10');
  assert.match(after.attention[0].detail, new RegExp(worktreePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'attention must name the absolute worktree path');
  assert.match(after.attention[0].detail, /backlog\.mjs stop task-10/, 'attention must name the exact recovery command');

  assert.match(out.stdout, /left 1 in place with an in-progress marker \(task-10/);
});

// Fix round 1 (Important) — the exact scenario the review asked to pin: a
// mixed run with ONE clean item and ONE marker-carrying item. Abort must
// still complete for everything else — the clean item's worktree/branch are
// torn down exactly as before, only the marked item's survive.
test('abort tears down a clean item normally while leaving a marker-carrying item in the same run untouched', (t) => {
  const { home, project } = orchFixture(t);
  const cleanItemFile = seedReadyTask(project, 'task-17', 'A clean task');
  const markedItemFile = seedReadyTask(project, 'task-18', 'A marked task');
  commitEverything(project, 'seed');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const cleanWorktree = path.join(project, '.worktrees', 'task-17');
  const markedWorktree = path.join(project, '.worktrees', 'task-18');
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', cleanWorktree, '-b', 'backlog/task-17', 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', markedWorktree, '-b', 'backlog/task-18', 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(run(project, home, 'stage', 'task-17', 'dispatched', '--worktree', cleanWorktree, '--branch', 'backlog/task-17').status, 0);
  assert.equal(run(project, home, 'stage', 'task-18', 'dispatched', '--worktree', markedWorktree, '--branch', 'backlog/task-18').status, 0);

  const markedWorktreeItemFile = path.join(markedWorktree, 'backlog', 'tasks', 'open', path.basename(markedItemFile));
  const original = fs.readFileSync(markedWorktreeItemFile, 'utf8');
  fs.writeFileSync(
    markedWorktreeItemFile,
    original.replace('created: 2026-08-01\n---', 'created: 2026-08-01\nstarted: 2026-08-30T10:00:00Z\nphase: execute\n---')
  );
  void cleanItemFile; // seeded only so task-17 gates into the queue; not otherwise inspected

  const out = run(project, home, 'abort');

  assert.equal(out.status, 0, out.stderr);

  // The clean item: torn down exactly as before the fix.
  assert.equal(fs.existsSync(cleanWorktree), false);
  const cleanBranch = spawnSync('git', ['-C', project, 'branch', '--list', 'backlog/task-17'], { encoding: 'utf8' });
  assert.equal(cleanBranch.stdout.trim(), '');

  // The marked item: worktree AND branch both survive, exactly as seeded.
  assert.equal(fs.existsSync(markedWorktree), true);
  const markedBranch = spawnSync('git', ['-C', project, 'branch', '--list', 'backlog/task-18'], { encoding: 'utf8' });
  assert.match(markedBranch.stdout, /backlog\/task-18/);

  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(after.status, 'aborted', 'abort must complete for the whole run, not just the clean item');
  assert.equal(after.attention.length, 1);
  assert.equal(after.attention[0].id, 'task-18');
  assert.match(after.attention[0].detail, new RegExp(markedWorktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'attention must name the surviving worktree path');

  assert.match(out.stdout, /removed 1 item\(s\) \(task-17\)/);
  assert.match(out.stdout, /left 1 in place with an in-progress marker \(task-18/);
});

test('abort on a run with a never-dispatched pending item does nothing destructive and still finishes aborted', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-25', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const out = run(project, home, 'abort');

  assert.equal(out.status, 0, out.stderr);
  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(after.status, 'aborted');
  assert.deepEqual(after.attention, []);
});

// Task-3 review fix round (Important) — the data-destroying defect: before
// this fix, abort's teardown loop decided "preserve vs. remove" purely from
// the phase:-marker check above, so a `branched` item (branch mode's own
// terminal stage — design §5.3, "no `git branch -d`. The branch is the
// deliverable.") had its branch force-deleted (`branch -D`, which bypasses
// git's own not-fully-merged safety check) exactly like any other finished
// item, with `main` never having touched its commits at all. This test pins
// the fix: a `branched` item's worktree is still removed (§5.3 already has
// the run do that at the moment the item is staged; leaving the call
// ungated also still clears a stale worktree admin entry, same as before
// this fix), but its branch survives, and the survival is recorded in
// `attention` — not just this command's own stdout — so an operator who
// aborts the rest of a queue after several items have already completed as
// `branched` can find every kept branch from the run file alone.
test("abort removes a branched item's worktree but keeps its branch, recording the kept branch in attention", (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-60', 'A branch-mode task');
  commitEverything(project, 'seed');
  assert.equal(run(project, home, 'init', '--project', project, '--merge-mode', 'branch').status, 0);

  const worktreePath = path.join(project, '.worktrees', 'task-60');
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', worktreePath, '-b', 'backlog/task-60', 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(run(project, home, 'stage', 'task-60', 'dispatched', '--worktree', worktreePath, '--branch', 'backlog/task-60').status, 0);
  assert.equal(run(project, home, 'stage', 'task-60', 'branched').status, 0);

  const out = run(project, home, 'abort');

  assert.equal(out.status, 0, out.stderr);
  // Worktree gone...
  assert.equal(fs.existsSync(worktreePath), false);
  // ...but the branch itself is the surviving deliverable.
  const branchList = spawnSync('git', ['-C', project, 'branch', '--list', 'backlog/task-60'], { encoding: 'utf8' });
  assert.match(branchList.stdout, /backlog\/task-60/);

  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(after.status, 'aborted');
  assert.equal(after.attention.length, 1);
  assert.equal(after.attention[0].id, 'task-60');
  assert.equal(after.attention[0].kind, 'parked');
  assert.match(after.attention[0].detail, /backlog\/task-60/, 'attention must name the kept branch');
  assert.match(after.attention[0].detail, /branched/, 'attention must say why the branch was kept');

  assert.match(out.stdout, /kept 1 branch\(es\).*\(task-60/);
});

// Task-3 review fix round (Important) — the converse pin the finding calls
// for: the fix above must not be over-broad. A `merged` item's branch was
// already deleted by the run itself at merge time (§9) — abort attempting
// `branch -D` on it again is a pre-existing, harmless no-op, and this test
// proves the new `stage === 'branched'` gate did not accidentally widen to
// catch `merged` (or any other stage) too. One run, two items: a `merged`
// item torn down exactly as before this fix, and a `branched` item whose
// branch survives — so the same abort call demonstrates both halves at
// once, the same "mixed run" shape the marker tests above already use.
test("abort still deletes a merged item's branch normally — only a branched item's branch is exempt", (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-61', 'A merged task');
  seedReadyTask(project, 'task-62', 'A branched task');
  commitEverything(project, 'seed');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const mergedWorktree = path.join(project, '.worktrees', 'task-61');
  const branchedWorktree = path.join(project, '.worktrees', 'task-62');
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', mergedWorktree, '-b', 'backlog/task-61', 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', branchedWorktree, '-b', 'backlog/task-62', 'HEAD'], { encoding: 'utf8' }).status, 0);
  assert.equal(run(project, home, 'stage', 'task-61', 'dispatched', '--worktree', mergedWorktree, '--branch', 'backlog/task-61').status, 0);
  assert.equal(run(project, home, 'stage', 'task-62', 'dispatched', '--worktree', branchedWorktree, '--branch', 'backlog/task-62').status, 0);
  assert.equal(run(project, home, 'stage', 'task-61', 'merged').status, 0);
  assert.equal(run(project, home, 'stage', 'task-62', 'branched').status, 0);

  const out = run(project, home, 'abort');

  assert.equal(out.status, 0, out.stderr);

  // The merged item: torn down exactly as before this fix — worktree AND
  // branch both gone.
  assert.equal(fs.existsSync(mergedWorktree), false);
  const mergedBranch = spawnSync('git', ['-C', project, 'branch', '--list', 'backlog/task-61'], { encoding: 'utf8' });
  assert.equal(mergedBranch.stdout.trim(), '');

  // The branched item: worktree gone, branch kept.
  assert.equal(fs.existsSync(branchedWorktree), false);
  const branchedBranch = spawnSync('git', ['-C', project, 'branch', '--list', 'backlog/task-62'], { encoding: 'utf8' });
  assert.match(branchedBranch.stdout, /backlog\/task-62/);

  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(after.attention.length, 1, 'only the branched item gets an attention entry, not the merged one');
  assert.equal(after.attention[0].id, 'task-62');
});

// #264: a `parked` or `failed` item's branch holds committed work that never reached the base — a merge conflict, an exhausted fix loop — and in merge mode
// that branch is never pushed, so it is the only copy. Such an item has already run `stop --keep-started`, so it carries no `phase:` marker, and before this
// fix the teardown read "no marker" as "disposable" and force-removed both. One run, three items: the parked and the failed one keep worktree AND branch, and
// a plain in-flight item without a marker is still torn down, so the new gate is pinned from both sides.
test('abort keeps a parked and a failed item\'s worktree and branch, and still tears down an in-flight item without a marker (#264)', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-63', 'A parked task');
  seedReadyTask(project, 'task-64', 'A failed task');
  seedReadyTask(project, 'task-65', 'An in-flight task');
  commitEverything(project, 'seed');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const trees = {};
  for (const id of ['task-63', 'task-64', 'task-65']) {
    trees[id] = path.join(project, '.worktrees', id);
    assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', trees[id], '-b', `backlog/${id}`, 'HEAD'], { encoding: 'utf8' }).status, 0);
    assert.equal(run(project, home, 'stage', id, 'dispatched', '--worktree', trees[id], '--branch', `backlog/${id}`).status, 0);
  }
  // The parked item's work is a real commit on its branch, never merged — the exact shape the bug destroyed.
  fs.writeFileSync(path.join(trees['task-63'], 'work.txt'), 'unmerged work\n');
  assert.equal(spawnSync('git', ['-C', trees['task-63'], 'add', 'work.txt'], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['-C', trees['task-63'], '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'work'], { encoding: 'utf8' }).status, 0);
  assert.equal(run(project, home, 'stage', 'task-63', 'parked').status, 0);
  assert.equal(run(project, home, 'stage', 'task-64', 'failed').status, 0);

  const out = run(project, home, 'abort');

  assert.equal(out.status, 0, out.stderr);
  for (const id of ['task-63', 'task-64']) {
    assert.equal(fs.existsSync(trees[id]), true, `${id}'s worktree must survive abort`);
    const kept = spawnSync('git', ['-C', project, 'branch', '--list', `backlog/${id}`], { encoding: 'utf8' });
    assert.match(kept.stdout, new RegExp(`backlog/${id}`), `${id}'s branch must survive abort`);
  }
  assert.equal(fs.readFileSync(path.join(trees['task-63'], 'work.txt'), 'utf8'), 'unmerged work\n');
  assert.equal(fs.existsSync(trees['task-65']), false);
  assert.equal(spawnSync('git', ['-C', project, 'branch', '--list', 'backlog/task-65'], { encoding: 'utf8' }).stdout.trim(), '');

  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(after.status, 'aborted');
  const kept = after.attention.filter((a) => /KEPT by abort/.test(a.detail)).map((a) => a.id).sort();
  assert.deepEqual(kept, ['task-63', 'task-64']);
  assert.match(out.stdout, /removed 1 item\(s\) \(task-65\)/);
  assert.match(out.stdout, /kept 2 parked\/failed item\(s\) \(task-63, task-64/);
});

/* #1139: git said no. Abort read only whether its two git calls had hit their limit, so a refusal passed for a removal: the item was listed as removed with its
   tree and branch still on disk, and nobody was told. Two dispatched items in each case, `task-1` the one git refuses, so that what a refusal must not stop is
   asserted beside what it must report. */
function refusedFixture(t) {
  const fx = mergeCheckFixture(t, { ids: ['task-1', 'task-2'] });
  const tree = (id) => path.join(fx.project, '.worktrees', id);
  for (const id of ['task-1', 'task-2']) {
    const staged = run(fx.project, fx.home, 'stage', id, 'dispatched', '--worktree', tree(id), '--branch', `backlog/${id}`);
    assert.equal(staged.status, 0, staged.stderr);
  }
  return { ...fx, tree: tree('task-1'), otherTree: tree('task-2') };
}

/** What every refusal has in common. Returns the one attention entry's text. */
function assertOneRefused(fx, out) {
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /removed 1 item\(s\) \(task-2\);/);
  assert.match(out.stdout, /could not finish 1 item\(s\) \(task-1 /);
  assert.equal(fs.existsSync(fx.otherTree), false, 'the item after the refused one was not torn down');
  assert.ok(!branchList(fx.project).includes('backlog/task-2'));
  const state = readRunJson(fx);
  assert.equal(state.status, 'aborted');
  assert.deepEqual(
    state.attention.map((a) => [a.id, a.kind]),
    [['task-1', 'parked']]
  );
  return state.attention[0].detail;
}

test('abort: git refuses to remove a locked worktree — the tree and the branch stay, the entry quotes git, and the next item is torn down', (t) => {
  const fx = refusedFixture(t);
  gitOk(fx.project, 'worktree', 'lock', fx.tree);

  const detail = assertOneRefused(fx, run(fx.project, fx.home, 'abort'));

  assert.ok(fs.existsSync(path.join(fx.tree, 'src', 'a.ts')), 'a locked tree was deleted');
  assert.ok(treeListing(fx.project).includes(fx.tree), 'the locked tree was unregistered');
  assert.ok(branchList(fx.project).includes('backlog/task-1'));
  assert.match(detail, /cannot remove a locked working tree/);
  assert.ok(detail.includes(`worktree remove --force ${fx.tree}`), detail);
  assert.ok(detail.includes('branch -D backlog/task-1'), detail);
});

// Gone from the disk is not gone from git: a locked tree whose directory was deleted by hand is still registered and still holds its branch.
test('abort: git refuses to remove a locked worktree whose directory is gone — still a refusal, never "already removed"', (t) => {
  const fx = refusedFixture(t);
  gitOk(fx.project, 'worktree', 'lock', fx.tree);
  fs.rmSync(fx.tree, { recursive: true, force: true });

  const detail = assertOneRefused(fx, run(fx.project, fx.home, 'abort'));

  assert.ok(treeListing(fx.project).includes(fx.tree));
  assert.ok(branchList(fx.project).includes('backlog/task-1'));
  assert.match(detail, /cannot remove a locked working tree/);
});

test(
  'abort: git refuses to finish a worktree holding an undeletable file — the directory and the branch stay, and the entry offers no worktree remove',
  { skip: process.getuid?.() === 0 && 'root deletes from a read-only directory' },
  (t) => {
    const fx = refusedFixture(t);
    const held = path.join(fx.tree, 'held');
    fs.mkdirSync(held);
    fs.writeFileSync(path.join(held, 'file.txt'), 'stays\n');
    fs.chmodSync(held, 0o555);

    // Given back at once rather than in `t.after`: the fixture's own hook was registered first, runs first, and could not delete the project.
    let out;
    try {
      out = run(fx.project, fx.home, 'abort');
    } finally {
      fs.chmodSync(held, 0o755);
    }

    const detail = assertOneRefused(fx, out);
    assert.equal(fs.readFileSync(path.join(held, 'file.txt'), 'utf8'), 'stays\n');
    assert.ok(!treeListing(fx.project).includes(fx.tree), 'git kept the tree registered, so this case no longer tests what it says');
    assert.ok(branchList(fx.project).includes('backlog/task-1'));
    assert.match(detail, /failed to delete/);
    assert.ok(detail.includes(fx.tree), detail);
    assert.ok(detail.includes('branch -D backlog/task-1'), detail);
    assert.doesNotMatch(detail, /worktree remove/, 'git no longer tracks that directory, so the command would only be refused');
  }
);

test('abort: git refuses to delete a branch whose ref is locked — the worktree is gone, the branch stays and the entry names the command', (t) => {
  const fx = refusedFixture(t);
  const lock = path.join(fx.project, '.git', 'refs', 'heads', 'backlog', 'task-1.lock');
  fs.writeFileSync(lock, '');

  const detail = assertOneRefused(fx, run(fx.project, fx.home, 'abort'));

  assert.equal(fs.existsSync(fx.tree), false);
  assert.ok(branchList(fx.project).includes('backlog/task-1'));
  assert.match(detail, /cannot lock ref|task-1\.lock/);
  assert.ok(detail.includes(`git -C ${fx.project} branch -D backlog/task-1`), detail);
  assert.doesNotMatch(detail, /worktree remove/);
});

test('abort: git refuses to remove the locked worktree of a branched item — one entry, which calls the branch the deliverable and never claims a removal', (t) => {
  const fx = refusedFixture(t);
  assert.equal(run(fx.project, fx.home, 'merge-mode', 'branch', '--note', 'for this case').status, 0);
  assert.equal(run(fx.project, fx.home, 'stage', 'task-1', 'branched').status, 0);
  gitOk(fx.project, 'worktree', 'lock', fx.tree);

  const detail = assertOneRefused(fx, run(fx.project, fx.home, 'abort'));

  assert.match(detail, /deliverable/);
  assert.doesNotMatch(detail, /still removed|branch -D/);
  assert.ok(fs.existsSync(fx.tree));
  assert.ok(branchList(fx.project).includes('backlog/task-1'));
});

// The one refusal that is not one: git no longer knows the tree or the branch, which is the state abort is after.
test('abort: a worktree and a branch somebody already removed by hand count as removed, and nobody is told', (t) => {
  const fx = refusedFixture(t);
  gitOk(fx.project, 'worktree', 'remove', '--force', fx.tree);
  gitOk(fx.project, 'branch', '-D', 'backlog/task-1');

  const out = run(fx.project, fx.home, 'abort');

  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /removed 2 item\(s\) \(task-1, task-2\);/);
  assert.doesNotMatch(out.stdout, /could not finish/);
  assert.deepEqual(readRunJson(fx).attention, []);
  assert.deepEqual(branchList(fx.project), ['main']);
});

test('abort with no run exits 3', (t) => {
  const { home, project } = orchFixture(t);

  const out = run(project, home, 'abort');

  assert.equal(out.status, 3);
});

// --- #349: the run lock serialising verify's and watch's read-modify-writes -------------------------------------------------------------------------------
//
// `verify` runs detached beside a `watch` heartbeating the same run.json (SKILL.md §8), and both used to be blind read-modify-writes: a tick that read before
// verify's write and wrote after it put back the old `verification` array. Both now go through `mutateRun`, behind `<dir>/run.json.lock`.

function runLockFile(home, project) {
  return path.join(home, encodeURIComponent(project), 'run.json.lock');
}

// `runAsync` with extra environment — the lock's deadline is overridable so the timeout case stays fast.
async function runAsyncEnv(cwd, home, extraEnv, ...args) {
  const proc = spawn('node', [SCRIPT, ...args], {
    cwd,
    env: { ...process.env, BM_ORCH_HOME: home, CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID, ...extraEnv }
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (d) => {
    stdout += d;
  });
  proc.stderr.on('data', (d) => {
    stderr += d;
  });
  // `close`, not `exit`: a process can be reported gone while its last output is still in the pipe, and these callers read it.
  const [status] = await once(proc, 'close');
  return { status, stdout, stderr };
}

function verifyWorktree(t, commands) {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-lock-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.mkdirSync(path.join(worktree, 'backlog'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'backlog', 'verify.json'), JSON.stringify({ commands }));
  return worktree;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('verify waits on a run lock held by a live pid, writing nothing, and writes its rows once the lock is released', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-1', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const worktree = verifyWorktree(t, ['node -e "process.exit(0)"']);
  const before = fs.readFileSync(runFile(home, project), 'utf8');

  // This test process's own pid: alive for the whole case, so the lock is never broken as dead.
  fs.writeFileSync(runLockFile(home, project), `${process.pid}\n${new Date().toISOString()}\n`);
  const pending = runAsyncEnv(project, home, {}, 'verify', 'task-1', '--cwd', worktree, '--json');
  await delay(600);
  assert.equal(fs.readFileSync(runFile(home, project), 'utf8'), before, 'verify wrote run.json while the lock was held');
  fs.rmSync(runLockFile(home, project));

  const out = await pending;
  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue[0].verification, rows);
  assert.equal(fs.existsSync(runLockFile(home, project)), false);
});

test('verify breaks a run lock whose holder pid is dead, writes its rows, and leaves no lock behind', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-1', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const worktree = verifyWorktree(t, ['node -e "process.exit(0)"']);

  // A child that has already exited and been reaped by spawnSync: its pid names no process.
  const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
  fs.writeFileSync(runLockFile(home, project), `${dead}\n${new Date().toISOString()}\n`);

  const out = run(project, home, 'verify', 'task-1', '--cwd', worktree, '--json');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue[0].verification.length, 1);
  // Neither the lock nor the temp stamp it was linked from, nor the aside a break renamed it to, is left behind.
  assert.deepEqual(fs.readdirSync(path.dirname(runLockFile(home, project))).filter((n) => n.startsWith('run.json.lock')), []);
});

// A lock file in a directory of its own, `ageMs` old by mtime — the only clock `runLockBreakable` reads.
function lockStamp(t, text, ageMs = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-break-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run.json.lock');
  fs.writeFileSync(file, text);
  const at = (Date.now() - ageMs) / 1000;
  fs.utimesSync(file, at, at);
  return file;
}

test('a run lock older than 30 s is breakable though its pid is alive — that pid has been reused; a younger one is waited on (#428)', (t) => {
  const stamp = `${process.pid}\n2026-10-01T00:00:00Z\n`;
  assert.equal(orch.runLockBreakable(lockStamp(t, stamp, 31_000)), stamp);
  assert.equal(orch.runLockBreakable(lockStamp(t, stamp, 25_000)), null);
  assert.equal(orch.runLockBreakable(lockStamp(t, stamp)), null);
});

test('a fresh run lock whose first line is not a positive integer pid is breakable — it names no process to wait for (#428)', (t) => {
  // `0` and `-1` are the sharp ones: `process.kill` accepts both, so without the check they read as alive and hold every writer out until the deadline.
  for (const first of ['abc', '0', '-1', '1.5', '']) {
    const stamp = `${first}\n2026-10-01T00:00:00Z\n`;
    assert.equal(orch.runLockBreakable(lockStamp(t, stamp)), stamp, JSON.stringify(first));
  }
});

test('breakRunLock removes the lock it judged, and puts back a lock replaced after the judgement (#428)', (t) => {
  const stale = `not-a-pid\n2026-10-01T00:00:00Z\n`;
  const judgedAndKept = lockStamp(t, stale);
  orch.breakRunLock(judgedAndKept, orch.runLockBreakable(judgedAndKept));
  assert.deepEqual(fs.readdirSync(path.dirname(judgedAndKept)), []);

  // Another waiter broke the stale lock and took its own between this waiter's judgement and its break.
  const replaced = lockStamp(t, stale);
  const judged = orch.runLockBreakable(replaced);
  const fresh = `${process.pid}\n2026-10-01T00:00:01Z\n`;
  fs.writeFileSync(replaced, fresh);
  orch.breakRunLock(replaced, judged);
  assert.equal(fs.readFileSync(replaced, 'utf8'), fresh);
  assert.deepEqual(fs.readdirSync(path.dirname(replaced)), ['run.json.lock'], 'the aside was left behind');

  // Released between the judgement and the break: nothing to do, and no throw.
  fs.rmSync(replaced);
  orch.breakRunLock(replaced, judged);
  assert.deepEqual(fs.readdirSync(path.dirname(replaced)), []);
});

test('verify exits 1 naming run.json.lock when a live holder keeps the lock past BM_RUN_LOCK_TIMEOUT_MS, leaving run.json byte-identical', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-1', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const worktree = verifyWorktree(t, ['node -e "process.exit(0)"']);
  const before = fs.readFileSync(runFile(home, project), 'utf8');
  fs.writeFileSync(runLockFile(home, project), `${process.pid}\n${new Date().toISOString()}\n`);
  t.after(() => fs.rmSync(runLockFile(home, project), { force: true }));

  const out = await runAsyncEnv(project, home, { BM_RUN_LOCK_TIMEOUT_MS: '300' }, 'verify', 'task-1', '--cwd', worktree, '--json');
  assertRefused(out, 1, /run\.json\.lock: held by another process past 300 ms/);
  assert.equal(fs.readFileSync(runFile(home, project), 'utf8'), before);
  // The holder's lock is still the holder's: a timed-out waiter never removes it.
  assert.equal(fs.readFileSync(runLockFile(home, project), 'utf8').split('\n')[0], String(process.pid));
});

test('watch waits on a held run lock before heartbeating, then heartbeats once it is released and leaves no lock behind', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-9', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const before = fs.readFileSync(runFile(home, project), 'utf8');
  const child = spawnChild(t, 30_000);

  fs.writeFileSync(runLockFile(home, project), `${process.pid}\n${new Date().toISOString()}\n`);
  const pending = runAsyncEnv(project, home, {}, 'watch', 'task-9', '--pid', String(child.pid), '--jsonl', STREAM_INIT, '--interval-ms', '50', '--budget-ms', '300');
  await delay(600);
  assert.equal(fs.readFileSync(runFile(home, project), 'utf8'), before, 'watch heartbeated while the lock was held');
  fs.rmSync(runLockFile(home, project));

  const out = await pending;
  assert.equal(out.status, 3, out.stderr);
  const after = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.ok(Date.parse(after.updatedAt) > Date.parse(JSON.parse(before).updatedAt), 'updatedAt did not advance after the lock was released');
  assert.equal(fs.existsSync(runLockFile(home, project)), false);
});

test('verify beside a fast-ticking watch on the same item keeps every row it printed, run after run', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-9', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  // The watch's budget is wall time (#586), so it is set far past any round and never ends one: each round kills the watched child once `verify` has returned and
  // the watch has ticked again, and the watch exits 0 because its child is gone. A tick seen before `verify` starts and another after it returns put
  // `verify`'s write inside the watch's ticking, so a budget that runs out early fails here instead of quietly passing (#923). The 600 ms command keeps
  // `verify` going for some thirty tick intervals.
  const worktree = verifyWorktree(t, ['node -e "setTimeout(() => {}, 600)"', 'node -e "process.exit(0)"']);
  const readState = () => JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  const waitForHeartbeatAfter = async (updatedAt, message) => {
    const deadline = Date.now() + 5_000;
    while (Date.parse(readState().updatedAt) <= Date.parse(updatedAt)) {
      assert.ok(Date.now() < deadline, message);
      await delay(5);
    }
  };

  for (let round = 0; round < 4; round++) {
    const child = spawnChild(t, 120_000);
    const beforeWatch = readState().updatedAt;
    const watching = runAsyncEnv(project, home, {}, 'watch', 'task-9', '--pid', String(child.pid), '--jsonl', STREAM_INIT, '--interval-ms', '20', '--budget-ms', '30000');
    await waitForHeartbeatAfter(beforeWatch, `round ${round}: the watch never started ticking`);
    const out = await runAsyncEnv(project, home, {}, 'verify', 'task-9', '--cwd', worktree, '--json');
    assert.equal(out.status, 0, out.stderr);
    await waitForHeartbeatAfter(readState().updatedAt, `round ${round}: no heartbeat after verify returned — the watch was not ticking when verify wrote`);

    const printed = JSON.parse(out.stdout);
    const assertRowsKept = (when) => {
      const onDisk = readState().queue.find((q) => q.id === 'task-9').verification;
      for (const row of printed) assert.ok(onDisk.some((r) => JSON.stringify(r) === JSON.stringify(row)), `round ${round}, ${when}: a printed row is missing from run.json`);
      assert.equal(onDisk.length, printed.length * (round + 1), `round ${round}, ${when}: run.json lost rows`);
    };
    assertRowsKept('while the watch was still ticking');
    child.kill('SIGKILL');
    const watched = await watching;
    assert.equal(watched.status, 0, watched.stderr);
    // Again once the watch is gone: a stale tick landing late is the loss this case exists for.
    assertRowsKept('after the watch exited');
  }
  assert.equal(fs.existsSync(runLockFile(home, project)), false);
});

// --- #951: `keepalive`, the heartbeat of a review ----------------------------------------------------------------------------------------------------------
//
// A review runs in the driver's foreground, so nothing stamped run.json for as long as it took, and past RUN_STALE_MS a healthy run read as crashed. `keepalive`
// is the helper SKILL.md §7 starts beside it. Every wait below is a poll with a deadline, never a guess at when a tick lands.

/** A Claude Code session registry (`<configDir>/sessions/<pid>.json`) holding `entries`, one file each; a string entry is written as it stands. */
function sessionRegistry(t, entries) {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-registry-'));
  t.after(() => fs.rmSync(config, { recursive: true, force: true }));
  fs.mkdirSync(path.join(config, 'sessions'));
  entries.forEach((entry, i) => fs.writeFileSync(path.join(config, 'sessions', `${entry.pid ?? i}.json`), typeof entry === 'string' ? entry : JSON.stringify(entry)));
  return config;
}

const readRunFile = (fx) => JSON.parse(fs.readFileSync(runFile(fx.home, fx.project), 'utf8'));

async function until(check, message) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const answer = check();
    if (answer) return answer;
    assert.ok(Date.now() < deadline, message);
    await delay(5);
  }
}

/** The CLI in the background, with its output readable while it runs. `env` values of `undefined` unset the variable. */
function startCli(t, fx, env, ...args) {
  const merged = { ...process.env, BM_ORCH_HOME: fx.home, BM_ORCH_CONTROL_HOME: `${fx.home}-control`, CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID, ...env };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  const proc = spawn('node', [SCRIPT, ...args], { cwd: fx.project, env: merged });
  t.after(() => proc.kill('SIGKILL'));
  const cli = { proc, stdout: '', stderr: '' };
  proc.stdout.on('data', (d) => (cli.stdout += d));
  proc.stderr.on('data', (d) => (cli.stderr += d));
  cli.done = once(proc, 'close').then(([status]) => ({ status, stdout: cli.stdout, stderr: cli.stderr }));
  return cli;
}

/** Ends a helper the case is done with, before the fixture's own teardown removes the directory it writes into. */
async function endCli(cli) {
  cli.proc.kill('SIGKILL');
  await cli.done;
}

/** A files run with `task-9` at `reviewing` (and `task-1` beside it, untouched), a stand-in driver process, and a registry naming it as this session's. */
function reviewingFixture(t, { stage = 'reviewing' } = {}) {
  const fx = orchFixture(t);
  seedReadyTask(fx.project, 'task-1', 'The item another command works');
  seedReadyTask(fx.project, 'task-9', 'The item under review');
  assert.equal(run(fx.project, fx.home, 'init', '--project', fx.project).status, 0);
  assert.equal(run(fx.project, fx.home, 'stage', 'task-9', stage).status, 0);
  const driver = spawnChild(t, 120_000);
  const config = sessionRegistry(t, [{ pid: driver.pid, sessionId: TEST_SESSION_ID }]);
  return { ...fx, driver, env: { CLAUDE_CONFIG_DIR: config } };
}

/** Resolves once `updatedAt` has moved `times` times. */
async function beats(fx, times) {
  for (let i = 0; i < times; i++) {
    const from = readRunFile(fx).updatedAt;
    await until(() => readRunFile(fx).updatedAt !== from, `updatedAt did not move (beat ${i + 1} of ${times})`);
  }
}

const endOf = (out) => {
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
};

const stageOfItem = (fx, id) => readRunFile(fx).queue.find((q) => q.id === id).stage;

test('keepalive stamps updatedAt while its item is reviewing, and ends `stage` when the driver moves the item on', async (t) => {
  const fx = reviewingFixture(t);
  const helper = startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '20');
  await beats(fx, 2);

  const staged = await startCli(t, fx, {}, 'stage', 'task-9', 'verifying').done;
  assert.equal(staged.status, 0, staged.stderr);

  const end = endOf(await helper.done);
  assert.equal(end.id, 'task-9');
  assert.equal(end.ended, 'stage');
  assert.ok(end.beats >= 2, `beats: ${end.beats}`);
  // The beat after the stage change must not have written the old stage back.
  assert.equal(stageOfItem(fx, 'task-9'), 'verifying');
});

test('keepalive ends `driver-gone` once the driver process is dead, and stamps nothing after it', async (t) => {
  const fx = reviewingFixture(t);
  // One long sleep between beats, so the driver dies and run.json is read inside it: a stamp the helper adds on its way out then has bytes to differ from. Read
  // after the helper ended, run.json could only match itself. The cap is for a helper that never notices: it fails here as `cap` instead of beating for an hour.
  const helper = startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '1500', '--max-ms', '10000');
  await beats(fx, 1);

  const gone = once(fx.driver, 'exit');
  fx.driver.kill('SIGKILL');
  await gone;
  const before = fs.readFileSync(runFile(fx.home, fx.project), 'utf8');

  assert.deepEqual(endOf(await helper.done), { id: 'task-9', beats: 1, ended: 'driver-gone' });
  assert.equal(fs.readFileSync(runFile(fx.home, fx.project), 'utf8'), before);
  assert.equal(stageOfItem(fx, 'task-9'), 'reviewing');
});

test('keepalive ends `stop` on an effective stop request, with run.json byte-identical', async (t) => {
  const fx = reviewingFixture(t);
  effectiveStop(fx.home, fx.project);
  const before = fs.readFileSync(runFile(fx.home, fx.project), 'utf8');
  const end = endOf(await startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '20').done);
  assert.deepEqual(end, { id: 'task-9', beats: 0, ended: 'stop' });
  assert.equal(fs.readFileSync(runFile(fx.home, fx.project), 'utf8'), before);
});

// The same stop, asked for while the helper is already beating, which is when a person presses it. The cap ends a helper that no longer looks, as `cap`.
test('keepalive ends `stop` on a request that arrives after a beat', async (t) => {
  const fx = reviewingFixture(t);
  const helper = startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '20', '--max-ms', '5000');
  await beats(fx, 1);

  effectiveStop(fx.home, fx.project);

  const end = endOf(await helper.done);
  assert.equal(end.ended, 'stop');
  assert.ok(end.beats >= 1, `beats: ${end.beats}`);
});

test('keepalive keeps beating under a pause request: the run is still finishing the item it has', async (t) => {
  const fx = reviewingFixture(t);
  writeControl(fx.home, fx.project, { runId: readRunFile(fx).runId, requestedAt: new Date().toISOString(), kind: 'pause' });
  const helper = startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '20');
  await beats(fx, 2);
  assert.equal(helper.proc.exitCode, null, 'a pause ended the helper');
  fx.driver.kill('SIGKILL');
  assert.equal(endOf(await helper.done).ended, 'driver-gone');
});

test('keepalive ends `cap` at --max-ms, with the item still reviewing', async (t) => {
  const fx = reviewingFixture(t);
  const end = endOf(await startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '20', '--max-ms', '60').done);
  assert.equal(end.ended, 'cap');
  assert.ok(end.beats >= 1);
  assert.equal(stageOfItem(fx, 'task-9'), 'reviewing');
});

test('keepalive ends `run` on a run that is not running, and `stage` on an item that is not reviewing, writing nothing', async (t) => {
  const finished = reviewingFixture(t);
  assert.equal(run(finished.project, finished.home, 'finish', '--status', 'done').status, 0);
  const verifying = reviewingFixture(t, { stage: 'verifying' });
  for (const [fx, ended] of [
    [finished, 'run'],
    [verifying, 'stage']
  ]) {
    const before = fs.readFileSync(runFile(fx.home, fx.project), 'utf8');
    const end = endOf(await startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '20').done);
    assert.deepEqual(end, { id: 'task-9', beats: 0, ended });
    assert.equal(fs.readFileSync(runFile(fx.home, fx.project), 'utf8'), before);
  }
});

test('keepalive ends `run` when a different running run has taken run.json, and stamps nothing on it', async (t) => {
  const fx = reviewingFixture(t);
  // `--max-ms` ends a helper that wrongly keeps beating, so that shows as `cap` instead of an hour's wait.
  const helper = startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '20', '--max-ms', '15000');
  await beats(fx, 1);

  // Swapped under the run lock, so a beat already in progress cannot write the old run back over the new one.
  const lock = runLockFile(fx.home, fx.project);
  await until(() => {
    try {
      fs.writeFileSync(lock, `${process.pid}\n${new Date().toISOString()}\n`, { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      return false;
    }
  }, 'the run lock never came free');
  const next = readRunFile(fx);
  next.runId = `${next.runId}-next`;
  const replaced = `${JSON.stringify(next, null, 2)}\n`;
  fs.writeFileSync(runFile(fx.home, fx.project), replaced);
  fs.rmSync(lock);

  assert.equal(endOf(await helper.done).ended, 'run');
  assert.equal(fs.readFileSync(runFile(fx.home, fx.project), 'utf8'), replaced);
});

test('keepalive refuses with exit 7 when another session leads the run, writing nothing', async (t) => {
  const fx = reviewingFixture(t);
  const file = runFile(fx.home, fx.project);
  const led = readRunFile(fx);
  led.driver = { sessionId: 'sess-other', at: led.updatedAt };
  fs.writeFileSync(file, `${JSON.stringify(led, null, 2)}\n`);
  const before = fs.readFileSync(file, 'utf8');
  const out = await startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '20').done;
  assert.equal(out.status, 7, out.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('keepalive refuses with exit 1 and writes nothing when it cannot find its driver process', async (t) => {
  const fx = reviewingFixture(t);
  const before = fs.readFileSync(runFile(fx.home, fx.project), 'utf8');
  const noDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-registry-'));
  t.after(() => fs.rmSync(noDirectory, { recursive: true, force: true }));
  const cases = {
    'no session id': [{ ...fx.env, CLAUDE_CODE_SESSION_ID: undefined }, /CLAUDE_CODE_SESSION_ID/],
    'no registry directory': [{ CLAUDE_CONFIG_DIR: noDirectory }, /could not be read/],
    'a registry without this session': [{ CLAUDE_CONFIG_DIR: sessionRegistry(t, [{ pid: fx.driver.pid, sessionId: 'sess-other' }]) }, /no running entry for this session/]
  };
  for (const [name, [env, why]] of Object.entries(cases)) {
    const out = await startCli(t, fx, env, 'keepalive', 'task-9', '--interval-ms', '20').done;
    assertRefused(out, 1, why, name);
    assert.equal(fs.readFileSync(runFile(fx.home, fx.project), 'utf8'), before, name);
  }
});

test('keepalive: a bad argument or an unknown item is exit 1, and no run is exit 3', async (t) => {
  const fx = reviewingFixture(t);
  const usage = /^usage: orchestrate\.mjs keepalive/m;
  const cases = [
    [[], usage],
    [['task-9', '--interval-ms', '0'], /--interval-ms must be a positive integer: 0/],
    [['task-9', '--interval-ms', 'x'], /--interval-ms must be a positive integer: NaN/],
    [['task-9', '--max-ms', '-1'], /--max-ms must be a positive integer: -1/],
    [['task-9', '--what'], usage],
    [['task-77'], /unknown item id: task-77/]
  ];
  for (const [args, reason] of cases) {
    const out = await startCli(t, fx, fx.env, 'keepalive', ...args).done;
    assertRefused(out, 1, reason, `keepalive ${args.join(' ')}`);
  }
  const empty = orchFixture(t);
  assert.equal((await startCli(t, empty, fx.env, 'keepalive', 'task-9').done).status, 3);
});

test('keepalive survives a run lock it cannot get: one stderr line, and the next tick beats', async (t) => {
  const fx = reviewingFixture(t);
  const lock = runLockFile(fx.home, fx.project);
  const before = readRunFile(fx).updatedAt;
  fs.writeFileSync(lock, `${process.pid}\n${new Date().toISOString()}\n`);
  const helper = startCli(t, fx, { ...fx.env, BM_RUN_LOCK_TIMEOUT_MS: '40' }, 'keepalive', 'task-9', '--interval-ms', '20');
  await until(() => /run\.json\.lock/.test(helper.stderr), 'no line about the held lock');
  assert.equal(readRunFile(fx).updatedAt, before);
  assert.equal(helper.proc.exitCode, null, 'a held lock ended the helper');
  fs.rmSync(lock);
  await until(() => readRunFile(fx).updatedAt !== before, 'no beat after the lock was released');
  await endCli(helper);
});

test('keepalive makes a run read fresh again: after its first beat another session\'s claim is refused', async (t) => {
  const fx = reviewingFixture(t);
  const old = readRunFile(fx);
  old.updatedAt = new Date(Date.now() - 16 * 60_000).toISOString();
  fs.writeFileSync(runFile(fx.home, fx.project), `${JSON.stringify(old, null, 2)}\n`);
  const helper = startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '20');
  await until(() => readRunFile(fx).updatedAt !== old.updatedAt, 'no beat');
  assert.equal(runAs('sess-b', fx.project, fx.home, 'claim').status, 7);
  await endCli(helper);
});

/** A tracker run holding `3` at `reviewing`, `5` at `needs-answers` and `7` released at `merged`, each with a claim comment. */
async function reviewingTrackerFixture(t) {
  const fx = trackerFixture(t);
  const claims = { 3: ['reviewing', 503], 5: ['needs-answers', 505], 7: ['merged', 507] };
  const ids = Object.keys(claims);
  const gate = gateRoutes(ids.map((id) => apiItem(fx.project, Number(id), { section: 'bugs' })), Object.fromEntries(ids.map((id) => [id, GROOMED_BUG_BODY])));
  const { out } = await withApi(gate, (port) => runApi(fx.project, fx.home, port, 'init', '--project', fx.project));
  assert.equal(out.status, 0, out.stderr);
  const seeded = readRunFile(fx);
  for (const item of seeded.queue) {
    const [stage, commentId] = claims[item.id];
    item.stage = stage;
    item.claim = { commentId };
  }
  fs.writeFileSync(runFile(fx.home, fx.project), `${JSON.stringify(seeded, null, 2)}\n`);
  return fx;
}

test('keepalive on a tracker project heartbeats every claim the run holds on each beat, and none it released', async (t) => {
  const fx = await reviewingTrackerFixture(t);
  const env = { CLAUDE_CONFIG_DIR: sessionRegistry(t, [{ pid: spawnChild(t, 120_000).pid, sessionId: TEST_SESSION_ID }]) };
  const { out, requests } = await withApi({ '/api/items/heartbeat': { status: 201, body: { commentId: 0, record: { v: 1 } } } }, (port) =>
    startCli(t, fx, { ...env, BM_API_PORT: String(port) }, 'keepalive', '3', '--interval-ms', '20', '--max-ms', '400').done
  );
  const end = endOf(out);
  // First, or a helper that ended before its first beat compares two empty lists.
  assert.equal(end.ended, 'cap');
  assert.ok(end.beats >= 1, `beats: ${end.beats}`);
  const sent = posts(requests, 'heartbeat').map((r) => r.body.commentId);
  assert.deepEqual(sent, Array.from({ length: end.beats }, () => [503, 505]).flat());
});

test('keepalive on a files project makes no request', async (t) => {
  const fx = reviewingFixture(t);
  const { out, requests } = await withApi({}, (port) => startCli(t, fx, { ...fx.env, BM_API_PORT: String(port) }, 'keepalive', 'task-9', '--interval-ms', '20', '--max-ms', '60').done);
  assert.equal(endOf(out).ended, 'cap');
  assert.deepEqual(requests, []);
});

// `keepalive` runs beside the driver's own commands, so the ones that change run.json during a review must apply their change to a read taken under the lock.
// Staged rather than raced: the test holds the lock until the command is waiting for it, changes run.json meanwhile, and both changes must survive.
test('stage, attention, assume and heartbeat apply their change to a read taken under the run lock', async (t) => {
  const answers = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-assume-')), 'answers.json');
  t.after(() => fs.rmSync(path.dirname(answers), { recursive: true, force: true }));
  fs.writeFileSync(answers, JSON.stringify([{ question: 'q', answer: 'a' }]));
  const item = (r, id) => r.queue.find((q) => q.id === id);
  const cases = [
    [['stage', 'task-9', 'fixing', '--fix-loop'], (r) => assert.deepEqual([item(r, 'task-9').stage, item(r, 'task-9').fixLoops], ['fixing', 5])],
    [['attention', 'task-9', '--kind', 'parked', '--detail', 'mine'], (r) => assert.deepEqual(r.attention.map((a) => a.detail), ['theirs', 'mine'])],
    [['assume', 'task-9', '--json', answers], (r) => assert.deepEqual(item(r, 'task-9').assumptions.map((a) => a.question), ['earlier', 'q'])],
    [['heartbeat'], (r) => assert.notEqual(r.updatedAt, '2020-01-01T00:00:00.000Z')]
  ];
  for (const [args, check] of cases) {
    const fx = reviewingFixture(t);
    const file = runFile(fx.home, fx.project);
    const lock = runLockFile(fx.home, fx.project);
    const seeded = readRunFile(fx);
    seeded.questionMode = 'decide';
    fs.writeFileSync(file, `${JSON.stringify(seeded, null, 2)}\n`);

    fs.writeFileSync(lock, `${process.pid}\n${new Date().toISOString()}\n`);
    const cli = startCli(t, fx, { BM_RUN_LOCK_TIMEOUT_MS: '20000' }, ...args);
    // `run.json.lock.<pid>` is the waiter's own stamp: it exists from the moment the command wants the lock until it has it.
    await until(() => cli.proc.exitCode !== null || fs.existsSync(`${lock}.${cli.proc.pid}`), `${args[0]} never asked for the lock`);
    assert.equal(cli.proc.exitCode, null, `${args[0]} wrote run.json without the lock`);

    const meanwhile = readRunFile(fx);
    item(meanwhile, 'task-1').note = 'written meanwhile';
    item(meanwhile, 'task-9').fixLoops = 4;
    item(meanwhile, 'task-9').assumptions = [{ question: 'earlier', answer: 'b' }];
    meanwhile.attention = [{ id: 'task-1', kind: 'parked', detail: 'theirs' }];
    meanwhile.updatedAt = '2020-01-01T00:00:00.000Z';
    fs.writeFileSync(file, `${JSON.stringify(meanwhile, null, 2)}\n`);
    fs.rmSync(lock);

    const out = await cli.done;
    assert.equal(out.status, 0, `${args[0]}: ${out.stderr}`);
    const after = readRunFile(fx);
    assert.equal(item(after, 'task-1').note, 'written meanwhile', `${args[0]} wrote its first read back`);
    check(after);
    if (args[0] === 'stage') assert.equal(JSON.parse(out.stdout).fixLoops, 5, 'stage printed a count it did not write');
  }
});

// --- #1119: every write of run.json happens under the run lock ------------------------------------------------------------------------------------------
// A board Stop starts `--abort` beside a live driver at any moment, so no command may write a read it took before it had the lock. Staged like the case above:
// the lock is held until the command asks for it, run.json (or the control file) changes meanwhile, and the command must judge and write the new state.

const itemOf = (r, id) => r.queue.find((q) => q.id === id);

/** Runs `args` against a lock this test holds, calls `change` once the command is waiting for it, releases the lock and answers how the command ended. */
async function whileLocked(t, fx, args, change) {
  const lock = runLockFile(fx.home, fx.project);
  fs.writeFileSync(lock, `${process.pid}\n${new Date().toISOString()}\n`);
  const cli = startCli(t, fx, { BM_RUN_LOCK_TIMEOUT_MS: '20000' }, ...args);
  await until(() => cli.proc.exitCode !== null || fs.existsSync(`${lock}.${cli.proc.pid}`), `${args[0]} never asked for the lock`);
  assert.equal(cli.proc.exitCode, null, `${args[0]} ended without waiting for the lock: ${cli.stderr}`);
  change();
  fs.rmSync(lock);
  return cli.done;
}

/** Rewrites run.json through `edit` and answers the exact text it left there. */
function editRunFile(fx, edit) {
  const body = readRunFile(fx);
  edit(body);
  const text = `${JSON.stringify(body, null, 2)}\n`;
  fs.writeFileSync(runFile(fx.home, fx.project), text);
  return text;
}

const runText = (fx) => fs.readFileSync(runFile(fx.home, fx.project), 'utf8');

const PR_URL = 'https://github.com/futin/x/pull/7';

/** Each command that used to write outside the lock: the run it needs, its argv, and what its own change looks like on file. */
const LOCKED_WRITERS = [
  { name: 'merge-mode', args: () => ['merge-mode', 'branch', '--note', 'x'], own: (r) => assert.deepEqual([r.mergeModeEffective, r.mergeModeNote], ['branch', 'x']) },
  {
    name: 'usage',
    args: (t) => ['usage', 'task-9', '--jsonl', transcriptAs(t, STREAM_USAGE, 'task-9.jsonl')],
    own: (r) => assert.deepEqual(itemOf(r, 'task-9').usage.map((u) => u.kind), ['execute'])
  },
  { name: 'pr --url', seed: (r) => (r.mergeMode = 'pr'), args: () => ['pr', '--url', PR_URL], own: (r) => assert.equal(r.prUrl, PR_URL) },
  { name: 'claim', args: () => ['claim'], own: (r) => assert.notEqual(r.updatedAt, '2020-01-01T00:00:00.000Z') },
  { name: 'unpause', seed: (r) => (r.status = 'paused'), args: () => ['unpause'], own: (r) => assert.deepEqual([r.status, r.unpausedAt], ['running', r.updatedAt]) }
];

for (const { name, seed, args, own } of LOCKED_WRITERS) {
  test(`${name} applies its change to a read taken under the run lock`, async (t) => {
    const fx = reviewingFixture(t);
    if (seed) editRunFile(fx, seed);

    const out = await whileLocked(t, fx, args(t), () =>
      editRunFile(fx, (r) => {
        itemOf(r, 'task-1').note = 'written meanwhile';
        r.updatedAt = '2020-01-01T00:00:00.000Z';
      })
    );

    assert.equal(out.status, 0, out.stderr);
    const after = readRunFile(fx);
    assert.equal(itemOf(after, 'task-1').note, 'written meanwhile', `${name} wrote its first read back`);
    own(after);
  });
}

for (const { name, args } of LOCKED_WRITERS.filter((w) => w.name === 'usage' || w.name === 'merge-mode')) {
  test(`${name} exits 7 and writes nothing when the lease moves while it waits for the run lock`, async (t) => {
    const fx = reviewingFixture(t);
    let theirs;

    const out = await whileLocked(t, fx, args(t), () => {
      theirs = editRunFile(fx, (r) => (r.driver = { sessionId: 'sess-abort', at: '2026-01-01T00:00:00.000Z', aborting: '2026-01-01T00:00:00.000Z' }));
    });

    assertRefused(out, 7, /driven by session sess-abort/);
    assert.equal(runText(fx), theirs);
  });
}

test('merge-mode judges its one-way rule on the read it takes under the run lock', async (t) => {
  const fx = reviewingFixture(t);
  let theirs;

  const out = await whileLocked(t, fx, ['merge-mode', 'branch', '--note', 'second'], () => {
    theirs = editRunFile(fx, (r) => Object.assign(r, { mergeModeEffective: 'branch', mergeModeNote: 'first' }));
  });

  assertRefused(out, 1, /merge mode cannot move from 'branch' to 'branch'/);
  assert.equal(runText(fx), theirs);
});

test('unpause refuses a run that was aborted while it waited for the run lock', async (t) => {
  const fx = reviewingFixture(t);
  editRunFile(fx, (r) => (r.status = 'paused'));
  let theirs;

  const out = await whileLocked(t, fx, ['unpause'], () => {
    theirs = editRunFile(fx, (r) => (r.status = 'aborted'));
  });

  assertRefused(out, 1, /this run is aborted, not paused/);
  assert.equal(runText(fx), theirs);
});

test('unpause refuses a stop put on file while it waited for the run lock', async (t) => {
  const fx = reviewingFixture(t);
  const paused = editRunFile(fx, (r) => (r.status = 'paused'));

  const out = await whileLocked(t, fx, ['unpause'], () => effectiveStop(fx.home, fx.project));

  assertRefused(out, 10, /stop request on file/);
  assert.equal(runText(fx), paused);
});

test('usage exits 1 naming the run lock when a live holder keeps it past the deadline, leaving run.json byte-identical', (t) => {
  const fx = reviewingFixture(t);
  const before = runText(fx);
  fs.writeFileSync(runLockFile(fx.home, fx.project), `${process.pid}\n${new Date().toISOString()}\n`);

  const out = spawnSync('node', [SCRIPT, 'usage', 'task-9', '--jsonl', transcriptAs(t, STREAM_USAGE, 'task-9.jsonl')], {
    encoding: 'utf8',
    cwd: fx.project,
    env: { ...process.env, BM_ORCH_HOME: fx.home, CLAUDE_CODE_SESSION_ID: TEST_SESSION_ID, BM_RUN_LOCK_TIMEOUT_MS: '100' }
  });

  assertRefused(out, 1, /run\.json\.lock: held by another process past 100 ms/);
  assert.equal(runText(fx), before);
});

test('writeRunAtomic refuses a write outside the run lock, naming mutateRun, before it touches the disk', (t) => {
  const { home } = orchFixture(t);
  const dir = path.join(home, 'some-project');

  assert.throws(() => orch.writeRunAtomic(dir, { runId: 'r' }), /mutateRun/);

  assert.equal(fs.existsSync(dir), false);
});

test('stage and attention beside a fast keepalive lose no stage, no fix loop and no attention entry', async (t) => {
  const fx = reviewingFixture(t);
  const helper = startCli(t, fx, fx.env, 'keepalive', 'task-9', '--interval-ms', '1');
  await beats(fx, 1);
  const rounds = 15;
  for (let n = 1; n <= rounds; n++) {
    const staged = await startCli(t, fx, {}, 'stage', 'task-1', 'fixing', '--fix-loop').done;
    assert.equal(staged.status, 0, staged.stderr);
    const entry = await startCli(t, fx, {}, 'attention', 'task-1', '--kind', 'parked', '--detail', `entry ${n}`).done;
    assert.equal(entry.status, 0, entry.stderr);
    // A beat that read before those writes and lands after them is the loss, so give one the chance.
    await beats(fx, 1);
    const now = readRunFile(fx);
    const other = now.queue.find((q) => q.id === 'task-1');
    assert.deepEqual([other.stage, other.fixLoops, now.attention.length], ['fixing', n, n], `round ${n}`);
  }
  assert.equal(helper.proc.exitCode, null, helper.stderr);
  await endCli(helper);
});
