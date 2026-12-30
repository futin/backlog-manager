// A tracker project's queue and gate, and what the rest of a tracker run publishes: claims given back, `orchestrator:queued`.
// orchestrate.mjs's suite is split across the orchestrate*.test.mjs files beside it, because `node --test` runs files in parallel and the tests inside one
// file one after another (#390). The shared harness is orchestrate-test-lib.mjs. A new case goes into the file for its topic; a file that grows past ~60 s
// on an idle run is split again rather than grown — docs/subsystems/invariants.md, "Where a test file sits decides which runner executes it".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  TRACKER_POLL_WINDOW_MS,
  pullBaseArgs,
  pullFailure,
  trackerPollAgeText,
  trackerRetryDelayMs
} from './orchestrate.mjs';
import {
  GROOMED_BUG_BODY,
  GROOMED_TASK_BODY,
  STREAM_USAGE,
  TASK_9_BODY,
  TASK_9_REL,
  addWorktree,
  apiItem,
  assertRefused,
  claimRoutes,
  closedPort,
  commitEverything,
  effectiveStop,
  gateBodyHash,
  gateRoutes,
  git,
  gitOk,
  orchFixture,
  plan,
  planGitFixture,
  posts,
  run,
  runApi,
  runFile,
  seedReadyTask,
  trackerFixture,
  transcriptAs,
  withApi
} from './orchestrate-test-lib.mjs';

// --- task-47: a tracker project's queue, claim and close ---------------------
//
// A project whose committed `backlog/source.json` says `github` has no item
// files: the queue comes from `GET /api/items`, and the claim that stops a
// second machine working an issue is a comment the API writes. Every case
// below spawns the REAL tool against a fake API on an ephemeral port, exactly
// as the cases above spawn it against a real store — the tool is the subject,
// and stubbing its transport would test the stub.

const API_CALL_SCRIPT = fileURLToPath(new URL('./api-call.mjs', import.meta.url));
const STREAM_NOINIT = fileURLToPath(new URL('./fixtures/stream-noinit.jsonl', import.meta.url));
const UNGROOMED_TASK_BODY = '## Goal\n\nSomething.\n\n## Plan\n\n## Done when\n';

// --- O-1: a files run never touches the API ---------------------------------
//
// `projectSource` answers `files` for a project with no `source.json`, and not one command may then spawn the helper. Two cases pin that, because neither
// alone does:
//
//   * **A recording server counts the requests.** Counting is what catches a best-effort caller: `attention` and the queue label `init` and `finish` write
//     swallow a failed publish by design — one stderr line, exit `0` — so against a closed port a files run that wrongly called the API still passed on exit
//     codes (#925). The count is read after EVERY command, so a failure names the command that made the request.
//   * **A closed port proves no command NEEDS the API**, which a server answering every call cannot show. `stderr` is asserted empty there, because a
//     swallowed failure prints a line.
//
// `filesRunSequence` takes one item from `init` to `merged` and ends the run. The commands that need a real worktree or a live child (`worktree`, `watch`,
// `inspect`, `merge-check`, `cleanup`) are not in it, and `abort` ends a run instead of `finish`, so it has its own case below (bug-40). `heartbeat`, `usage`
// and `verify` publish only for an item that holds a claim, and a files item never holds one: they are here for a request made any other way.

/** A files project with two ready tasks and the commands of its run, in order. `task-2` stays `pending`, so `reconcile` has a row to report. */
function filesRunSequence(t) {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-1', 'a task');
  seedReadyTask(project, 'task-2', 'another task');
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-verify-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.mkdirSync(path.join(worktree, 'backlog'));
  fs.writeFileSync(path.join(worktree, 'backlog', 'verify.json'), JSON.stringify({ commands: ['node -e "process.exit(0)"'] }));

  const commands = [
    ['init', '--project', project],
    ['stage', 'task-1', 'preflight'],
    ['stage', 'task-1', 'dispatched', '--session', 's1'],
    ['stage', 'task-1', 'inspecting'],
    ['usage', 'task-1', '--jsonl', transcriptAs(t, STREAM_USAGE, 'task-1.jsonl')],
    ['verify', 'task-1', '--cwd', worktree, '--json'],
    ['stage', 'task-1', 'merged'],
    ['attention', 'task-2', '--kind', 'parked', '--detail', 'x'],
    ['heartbeat'],
    ['reconcile', '--json'],
    ['finish', '--status', 'done'],
  ];
  return { home, project, commands };
}

test('a files run makes no API request at any stage', async (t) => {
  const { home, project, commands } = filesRunSequence(t);

  await withApi({}, async (port, requests) => {
    for (const args of commands) {
      const out = await runApi(project, home, port, ...args);
      assert.equal(out.status, 0, `${args.join(' ')}: ${out.stderr}`);
      assert.equal(requests.length, 0, `${args.join(' ')} reached the API: ${requests.map((r) => `${r.method} ${r.path}`).join(', ')}`);
    }
  });
});

test('a files run needs no API: every command succeeds in silence with the port closed', async (t) => {
  const { home, project, commands } = filesRunSequence(t);
  const port = await closedPort();

  for (const args of commands) {
    const out = await runApi(project, home, port, ...args);
    assert.equal(out.status, 0, `${args.join(' ')}: ${out.stderr}`);
    assert.equal(out.stderr, '', `${args.join(' ')} printed to stderr`);
    if (args[0] === 'reconcile') {
      const rows = JSON.parse(out.stdout);
      assert.deepEqual(rows.map((r) => r.id), ['task-2']);
      assert.equal('claim' in rows[0], false, 'a files run reports no claim column at all');
    }
  }

  const ended = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(ended.queue[0].stage, 'merged');
  assert.equal(ended.status, 'done');
  // No claim was ever taken, which is the other half of "no request was made".
  assert.equal(ended.queue[0].claim, undefined);
});

// --- O-2: projectSource, through `plan` -------------------------------------

test('an unsupported source marker refuses the plan by name, and never falls back to files', async (t) => {
  const { home, project } = trackerFixture(t, { kind: 'jira', repo: 'futin/x' });
  const port = await closedPort();
  seedReadyTask(project, 'task-1', 'a task');

  const out = await runApi(project, home, port, 'plan', '--project', project, '--json');

  assertRefused(out, 1, /source\.json names source kind "jira", which this tool cannot orchestrate/);
  // The load-bearing negative: the item on disk is NOT reported.
  assert.doesNotMatch(out.stdout, /task-1/);
});

test('an explicit files marker runs the files walk, with the port closed', async (t) => {
  const { home, project } = trackerFixture(t, { kind: 'files' });
  const port = await closedPort();
  seedReadyTask(project, 'task-1', 'a task');

  const out = await runApi(project, home, port, 'plan', '--project', project, '--json');

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((row) => row.id),
    ['task-1'],
  );
});

test('a github marker with no usable repo is refused, never treated as files', async (t) => {
  const { home, project } = trackerFixture(t, { kind: 'github', repo: 'not a repo' });
  const port = await closedPort();

  const out = await runApi(project, home, port, 'plan', '--project', project, '--json');

  assertRefused(out, 1, /names kind "github" with no valid "repo"/);
});

// --- A-1: the helper's own exit codes ---------------------------------------

test('api-call.mjs exits 5 with both start commands named when nothing is listening', async () => {
  const port = await closedPort();
  const out = await new Promise((resolve) => {
    const proc = spawn('node', [API_CALL_SCRIPT, 'GET', '/api/items'], { env: { ...process.env, BM_API_PORT: String(port) } });
    let stderr = '';
    proc.stderr.on('data', (d) => (stderr += d));
    proc.on('close', (status) => resolve({ status, stderr }));
  });

  assert.equal(out.status, 5);
  assert.match(out.stderr, /pnpm run dev/);
  assert.match(out.stderr, /pnpm run docker:up/);
});

test('api-call.mjs exits 3 for a non-2xx and still writes the body to stdout', async () => {
  const { out } = await withApi({ '/api/items/claim': { status: 409, body: { error: 'held', holder: { session: 'B' } } } }, (port) =>
    new Promise((resolve) => {
      const proc = spawn('node', [API_CALL_SCRIPT, 'POST', '/api/items/claim', '{}'], { env: { ...process.env, BM_API_PORT: String(port) } });
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (d) => (stdout += d));
      proc.stderr.on('data', (d) => (stderr += d));
      proc.on('close', (status) => resolve({ status, stdout, stderr }));
    }),
  );

  assert.equal(out.status, 3);
  assert.deepEqual(JSON.parse(out.stdout), { error: 'held', holder: { session: 'B' } });
  assert.match(out.stderr, /409/);
});

// --- #586: no request to the API can hold a command forever ----------------
//
// Before #586 neither `api-call.mjs` nor the `spawnSync` that runs it had a bound, so an API that took the socket and never answered held the driver's
// Bash call for as long as the hang lasted. These cases dial a server that answers nothing (or answers late) and shrink the 30 s bound through the
// test-only `BM_API_CALL_TIMEOUT_MS`, so the proof takes milliseconds.

/** A server that reads each request and answers `/api/items/heartbeat` after `delayMs` — or never, for `delayMs === null` — and 404s every other route. */
async function stallingApi(t, delayMs) {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(new URL(req.url, 'http://127.0.0.1').pathname);
      if (delayMs === null) return;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }, delayMs);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return { port: server.address().port, seen };
}

// A regression here does not fail, it hangs — the defect is that nothing ends the wait — so each case carries node:test's own timeout and goes red.
const HANG_BOUND_MS = 20_000;

/** Sets an env var for the rest of one case. Safe because a file's cases run one after another (#390). */
function envForCase(t, name, value) {
  const was = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (was === undefined) delete process.env[name];
    else process.env[name] = was;
  });
}

test('#586: api-call.mjs exits 6 when the API never answers, saying a write may have landed, with null on stdout', { timeout: HANG_BOUND_MS }, async (t) => {
  const { port } = await stallingApi(t, null);
  const out = await new Promise((resolve) => {
    const proc = spawn('node', [API_CALL_SCRIPT, 'POST', '/api/items/heartbeat', '{}'], {
      env: { ...process.env, BM_API_PORT: String(port), BM_API_CALL_TIMEOUT_MS: '200' },
    });
    t.after(() => proc.kill('SIGKILL'));
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d));
    proc.stderr.on('data', (d) => (stderr += d));
    proc.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  assert.equal(out.status, 6, out.stderr);
  assert.equal(out.stdout.trim(), 'null');
  assert.match(out.stderr, /did not answer POST \/api\/items\/heartbeat/);
  assert.match(out.stderr, /may have landed/);
});

// #760: the API answers the status line and headers, then drops the socket before the body ends. `res.text()` rejects with something that is not a
// timeout, and before the fix api-call.mjs re-threw it: a stack trace, exit 1, and NOTHING on stdout — where every other failure prints `null`. It is the
// timeout's "outcome unknown" shape now, so orchestrate.mjs's caller reads it as exit 6 like a stall.
test('#760: api-call.mjs exits 6 with null on stdout and no stack when the answer is cut off mid-body', { timeout: HANG_BOUND_MS }, async (t) => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
      // Destroyed only once the head and the partial body have reached the socket — sooner, and the client sees a reset before any response (exit 5).
      res.write('{"ok":', () => setTimeout(() => res.socket.destroy(), 20));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const out = await new Promise((resolve) => {
    const proc = spawn('node', [API_CALL_SCRIPT, 'POST', '/api/items/heartbeat', '{}'], {
      env: { ...process.env, BM_API_PORT: String(server.address().port) },
    });
    t.after(() => proc.kill('SIGKILL'));
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d));
    proc.stderr.on('data', (d) => (stderr += d));
    proc.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  assert.equal(out.status, 6, out.stderr);
  assert.equal(out.stdout, 'null\n');
  assert.match(out.stderr, /dropped the connection mid-answer to POST \/api\/items\/heartbeat/);
  assert.match(out.stderr, /may have landed/);
  assert.doesNotMatch(out.stderr, /at .*api-call\.mjs:\d+/);
});

test('#586: a command whose API call times out exits 9, never 8, and names the request', { timeout: HANG_BOUND_MS }, async (t) => {
  const { home, project } = trackerFixture(t);
  const { port } = await stallingApi(t, null);
  envForCase(t, 'BM_API_CALL_TIMEOUT_MS', '200');

  const init = await runApi(project, home, port, 'init', '--project', project);
  assert.equal(init.status, 9, init.stderr);
  assert.match(init.stderr, /did not answer GET/);
  assert.match(init.stderr, /may have landed/);
  assert.equal(fs.existsSync(runFile(home, project)), false);
});

test('#586: watch keeps its budget in wall time, so a slow heartbeat cannot stretch it', { timeout: HANG_BOUND_MS }, async (t) => {
  const { home, project } = await seededTrackerRun(t, [{ id: '3', stage: 'dispatched', claim: 11 }]);
  // Each heartbeat costs 700 ms against a 300 ms budget. Counting intervals slept, the old loop heartbeated three times (100 ms each against the budget)
  // before it noticed; reading the clock, the first heartbeat alone spends the budget.
  const { port, seen } = await stallingApi(t, 700);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));

  const out = await runApi(project, home, port, 'watch', '3', '--pid', String(child.pid), '--jsonl', STREAM_NOINIT, '--interval-ms', '100', '--budget-ms', '300');

  assert.equal(out.status, 3, out.stderr);
  assert.equal(seen.filter((p) => p === '/api/items/heartbeat').length, 1);
});

// --- G-1 / G-2: the tracker gate --------------------------------------------

test('plan on a tracker project orders bugs then tasks, hoists the runner fix, and never mentions "not committed"', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [
    apiItem(project, 1),
    apiItem(project, 2),
    apiItem(project, 3, { section: 'bugs' }),
    apiItem(project, 5, { runnerFix: true }),
    // Two rows that must not reach the queue at all: another project's item,
    // and a closed one.
    apiItem('/somewhere/else', 9),
    apiItem(project, 10, { status: 'done' }),
  ];
  const bodies = { 1: GROOMED_TASK_BODY, 2: UNGROOMED_TASK_BODY, 3: GROOMED_BUG_BODY, 5: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(
    rows.map((r) => r.id),
    ['5', '3', '1', '2'],
  );
  assert.deepEqual(
    rows.map((r) => r.gate),
    ['ready', 'ready', 'ready', 'ungroomed'],
  );
  assert.deepEqual(
    rows.map((r) => r.hoisted),
    [true, false, false, false],
  );
  // There is no `<base>` read for a tracker project, so the skip that exists
  // for one has nothing to skip.
  assert.doesNotMatch(out.stdout, /not committed/);
});

// The index arrives in whatever order the cache holds, and the case above feeds it sorted, with one digit per id. Here both sections arrive backwards and cross
// from one digit to two, where comparing ids as strings would put #10 ahead of #2.
test('plan on a tracker project sorts each section by issue number, and --ids keeps the order it was given', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [
    apiItem(project, 10),
    apiItem(project, 12, { section: 'bugs' }),
    apiItem(project, 9),
    apiItem(project, 4, { section: 'bugs' }),
    apiItem(project, 2),
  ];
  const bodies = { 2: GROOMED_TASK_BODY, 4: GROOMED_BUG_BODY, 9: GROOMED_TASK_BODY, 10: GROOMED_TASK_BODY, 12: GROOMED_BUG_BODY };
  const routes = gateRoutes(items, bodies);

  const whole = await withApi(routes, (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));
  assert.equal(whole.out.status, 0, whole.out.stderr);
  assert.deepEqual(
    JSON.parse(whole.out.stdout).map((r) => r.id),
    ['4', '12', '2', '9', '10'],
  );

  // A named list is the caller's own order: neither the section nor the number moves it.
  const named = await withApi(routes, (port) => runApi(project, home, port, 'plan', '--project', project, '--ids', '10,9,12', '--json'));
  assert.equal(named.out.status, 0, named.out.stderr);
  assert.deepEqual(
    JSON.parse(named.out.stdout).map((r) => r.id),
    ['10', '9', '12'],
  );
});

// Only a bug or a task can be run. The whole-queue build picks those two sections by name, but `--ids` takes whatever the index holds, so the index filter is
// all that keeps a named idea or refactor out. Both carry a groomed bug's body, the one that would read `ready` if they got as far as the gate.
test('an open idea and an open refactor never enter a tracker queue, and --ids refuses each as unknown', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { section: 'bugs' }), apiItem(project, 7, { section: 'ideas' }), apiItem(project, 8, { section: 'refactors' })];
  const routes = gateRoutes(items, { 3: GROOMED_BUG_BODY, 7: GROOMED_BUG_BODY, 8: GROOMED_BUG_BODY });

  const whole = await withApi(routes, (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));
  assert.equal(whole.out.status, 0, whole.out.stderr);
  assert.deepEqual(
    JSON.parse(whole.out.stdout).map((r) => r.id),
    ['3'],
  );

  for (const id of ['7', '8']) {
    const named = await withApi(routes, (port) => runApi(project, home, port, 'plan', '--project', project, '--ids', id, '--json'));
    assertRefused(named.out, 1, new RegExp(`unknown item id: ${id} `));
  }
});

test('--ids on a tracker project takes bare numbers only, and names the shape it wants', async (t) => {
  const { home, project } = trackerFixture(t);
  const routes = gateRoutes([apiItem(project, 3, { section: 'bugs' })], { 3: GROOMED_BUG_BODY });

  const hashed = await withApi(routes, (port) => runApi(project, home, port, 'plan', '--project', project, '--ids', '#3', '--json'));
  assertRefused(hashed.out, 1, /tracker items are named by issue number inside a run — got #3/);

  const absent = await withApi(routes, (port) => runApi(project, home, port, 'plan', '--project', project, '--ids', '99', '--json'));
  assertRefused(absent.out, 1, /unknown item id: 99/);
});

// --- the in-review guard (execute pr mode, spec decision 9) -----------------
//
// An issue labelled `in-review` has a pushed branch and an open PR, and is open and unclaimed while a reviewer reads it. Without the guard it reads `ready`
// to every gate and a run would execute it a second time. The gate turns it `ungroomed` with the shared sentence first, the shape a stale-plan mark takes,
// so no new verdict reaches `RunStage` or anything that reads one.

const IN_REVIEW_REASON = 'a PR is open for this item';

test('plan on a tracker project gates an in-review issue out of the ready queue, with the reason first', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { inReview: true }), apiItem(project, 4)];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(
    rows.filter((r) => r.gate === 'ready').map((r) => r.id),
    ['4'],
  );
  const gated = rows.find((r) => r.id === '3');
  assert.equal(gated.gate, 'ungroomed');
  assert.equal(gated.reasons[0], IN_REVIEW_REASON);
});

test('--ids naming an in-review issue gates it rather than dropping it', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { inReview: true }), apiItem(project, 4)];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--ids', '3', '--json'));

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(
    rows.map((r) => [r.id, r.gate, r.reasons[0]]),
    [['3', 'ungroomed', IN_REVIEW_REASON]],
  );
});

test('an in-review issue that is also ungroomed keeps both reasons, the in-review one first', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { inReview: true })];

  const { out } = await withApi(gateRoutes(items, { 3: UNGROOMED_TASK_BODY }), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const [row] = JSON.parse(out.stdout);
  assert.equal(row.gate, 'ungroomed');
  assert.equal(row.reasons[0], IN_REVIEW_REASON);
  assert.ok(row.reasons.length > 1, 'the groom reason is kept behind it');
});

// --- the plan-review guard (backlog-tick) -----------------------------------
//
// A plan the tick wrote unattended carries `plan-review` (a tracker label, a files `plan-review:` frontmatter line) until a person approves it by removing
// the mark. Without the guard a groomed item with an unreviewed plan reads `ready` here and a run would execute a plan nobody has read. The gate is the
// in-review one's twin: `ungroomed`, the shared sentence first, no new verdict. The files mark is read off the same bytes as `runner-fix:` — at `<base>`.

const PLAN_REVIEW_REASON = 'this plan awaits review';

// Same shape and same reason as `markRunnerFix`: what these cases vary is one frontmatter line, so it is written into a seeded item rather than owned by a
// seeder.
function markPlanReview(file, value = 'true') {
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.startsWith('---\n'), `expected a frontmatter fence in ${file}`);
  fs.writeFileSync(file, text.replace('---\n', `---\nplan-review: ${value}\n`));
}

const PLAN_REVIEW_TASK_1 = ['backlog', 'tasks', 'open', 'task-1-show-a-queue-preview-before-an-orchestrator-run-starts.md'];

test('plan on a files project gates a plan-review item out of the ready queue', (t) => {
  const { home, project } = planGitFixture(t);
  markPlanReview(path.join(project, ...PLAN_REVIEW_TASK_1));
  commitEverything(project, 'mark task-1 plan-review');

  const out = plan(project, home, '--json');

  assert.equal(out.status, 0, out.stderr);
  const queue = JSON.parse(out.stdout);
  const gated = queue.find((q) => q.id === 'task-1');
  assert.equal(gated.gate, 'ungroomed');
  assert.equal(gated.reasons[0], PLAN_REVIEW_REASON);
  assert.deepEqual(gated.questions, []);
  assert.equal(queue.find((q) => q.id === 'bug-7').gate, 'ready', 'a sibling without the mark stays ready');
});

test('plan: plan-review: false does not gate, and any other value does', (t) => {
  const { home, project } = planGitFixture(t);
  markPlanReview(path.join(project, ...PLAN_REVIEW_TASK_1), 'False');
  commitEverything(project, 'plan-review: False on task-1');
  assert.equal(JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-1').gate, 'ready');

  fs.writeFileSync(path.join(project, ...PLAN_REVIEW_TASK_1), fs.readFileSync(path.join(project, ...PLAN_REVIEW_TASK_1), 'utf8').replace('plan-review: False', 'plan-review: yes'));
  commitEverything(project, 'plan-review: yes on task-1');
  const gated = JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-1');
  assert.equal(gated.gate, 'ungroomed');
  assert.equal(gated.reasons[0], PLAN_REVIEW_REASON);
});

test('plan reads plan-review at base, not the working tree', (t) => {
  const { home, project } = planGitFixture(t);
  const file = path.join(project, ...PLAN_REVIEW_TASK_1);

  // Absent at base, added only in the working tree: the worktree a run cuts from base would not hold it, so the item is still ready.
  markPlanReview(file);
  assert.equal(JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-1').gate, 'ready');

  // Committed, then deleted only in the working tree: base still holds it, so the item is still gated.
  commitEverything(project, 'mark task-1 plan-review');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('plan-review: true\n', ''));
  const gated = JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-1');
  assert.equal(gated.gate, 'ungroomed');
  assert.equal(gated.reasons[0], PLAN_REVIEW_REASON);
});

test('plan: an uncommitted plan-review item keeps the not-committed verdict', (t) => {
  const { home, project } = planGitFixture(t);
  fs.writeFileSync(path.join(project, TASK_9_REL), TASK_9_BODY.replace('---\nid: task-9', '---\nplan-review: true\nid: task-9'));

  const item = JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-9');

  assert.equal(item.gate, 'ungroomed');
  assert.ok(item.reasons[0].includes(TASK_9_REL), `reason should name ${TASK_9_REL}: ${item.reasons[0]}`);
  assert.ok(!item.reasons.includes(PLAN_REVIEW_REASON), 'a mark on bytes the run cannot see is not read');
});

test('plan on a tracker project gates a planReview issue', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { planReview: true }), apiItem(project, 4)];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(
    rows.filter((r) => r.gate === 'ready').map((r) => r.id),
    ['4'],
  );
  const gated = rows.find((r) => r.id === '3');
  assert.equal(gated.gate, 'ungroomed');
  assert.equal(gated.reasons[0], PLAN_REVIEW_REASON);
  assert.deepEqual(gated.questions, []);
});

test('--ids naming a planReview issue gates it rather than dropping it', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { planReview: true }), apiItem(project, 4)];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--ids', '3', '--json'));

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((r) => [r.id, r.gate, r.reasons[0]]),
    [['3', 'ungroomed', PLAN_REVIEW_REASON]],
  );
});

test('in-review and plan-review together list both reasons, in-review first', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { inReview: true, planReview: true })];

  const { out } = await withApi(gateRoutes(items, { 3: UNGROOMED_TASK_BODY }), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const [row] = JSON.parse(out.stdout);
  assert.equal(row.gate, 'ungroomed');
  assert.deepEqual(row.reasons.slice(0, 2), [IN_REVIEW_REASON, PLAN_REVIEW_REASON]);
  assert.ok(row.reasons.length > 2, 'the groom reason is kept behind both');
});

// --- the unvetted guard (#341) ------------------------------------------------
//
// A tracker issue filed from outside the repo whose body no trusted groom has pinned arrives with `unvetted: true` on the API item. Its plan is a stranger's
// text, and to `gateItem` a groomed one reads ready — so without the gate a run would hand it to a headless session. The gate is `planReviewGate`'s twin:
// `ungroomed`, the sentence first, `questions` emptied, membership untouched. A hand copy of the server's `UNVETTED_REASON`, em dash and all.

const UNVETTED_REASON = 'filed from outside the repo — groom it to vet the plan';

test('plan on a tracker project gates an unvetted issue', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { unvetted: true }), apiItem(project, 4)];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(
    rows.filter((r) => r.gate === 'ready').map((r) => r.id),
    ['4'],
  );
  const gated = rows.find((r) => r.id === '3');
  assert.equal(gated.gate, 'ungroomed');
  assert.equal(gated.reasons[0], UNVETTED_REASON);
  assert.deepEqual(gated.questions, []);
});

test('init on a tracker project records each issue’s own points, and null for one nobody scored', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { points: 5 }), apiItem(project, 4), apiItem(project, 6, { points: 2 })];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY, 6: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'init', '--project', project));

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue.map((q) => [q.id, q.points]),
    [
      ['3', 5],
      ['4', null],
      ['6', 2]
    ]
  );
});

test('--ids naming an unvetted issue gates it rather than dropping it', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { unvetted: true }), apiItem(project, 4)];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--ids', '3', '--json'));

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((r) => [r.id, r.gate, r.reasons[0]]),
    [['3', 'ungroomed', UNVETTED_REASON]],
  );
});

test('in-review, unvetted and plan-review together read in that order', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { inReview: true, unvetted: true, planReview: true }), apiItem(project, 4, { unvetted: true, planReview: true })];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(rows.find((r) => r.id === '3').reasons, [IN_REVIEW_REASON, UNVETTED_REASON, PLAN_REVIEW_REASON]);
  assert.deepEqual(rows.find((r) => r.id === '4').reasons, [UNVETTED_REASON, PLAN_REVIEW_REASON]);
});

// --- the hold: an item a run stopped for a person ----------------------------
//
// The server derives `hold` from the item's own claim comment and leaves it on the row until a person clears it. The plan is still groomed, so to `gateItem`
// the item reads ready, and a second run would spend itself on the same open decision. `unvettedGate`'s twin, with one difference: it speaks only for a
// GROOMED item. An ungroomed one is refused already, and grooming it is one of the ways to answer what it stopped on, so the sentence would send a person to
// the wrong place.

const HOLD_REASON = 'a run stopped this item for a person — clear the hold first';
const HELD = { groomed: true, hold: { kind: 'parked', at: '2026-12-20T09:05:00.000Z', commentId: 100, run: 'run-20261220-090000' } };

test('plan on a tracker project gates a held issue, and leaves its free sibling ready', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, HELD), apiItem(project, 4, { groomed: true })];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(
    rows.filter((r) => r.gate === 'ready').map((r) => r.id),
    ['4'],
  );
  const gated = rows.find((r) => r.id === '3');
  assert.equal(gated.gate, 'ungroomed');
  assert.deepEqual(gated.reasons, [HOLD_REASON]);
  assert.deepEqual(gated.questions, []);
});

test('--ids naming a held issue gates it rather than dropping it', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, HELD), apiItem(project, 4, { groomed: true })];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--ids', '3', '--json'));

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((r) => [r.id, r.gate, r.reasons[0]]),
    [['3', 'ungroomed', HOLD_REASON]],
  );
});

test('a hold reads after in-review and before unvetted and plan-review', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { ...HELD, inReview: true }), apiItem(project, 4, { ...HELD, unvetted: true, planReview: true })];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(rows.find((r) => r.id === '3').reasons, [IN_REVIEW_REASON, HOLD_REASON]);
  assert.deepEqual(rows.find((r) => r.id === '4').reasons, [HOLD_REASON, UNVETTED_REASON, PLAN_REVIEW_REASON]);
});

test('a held issue that is not groomed keeps the ordinary reasons and never the hold', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { ...HELD, groomed: false }), apiItem(project, 4, { groomed: false })];
  const bodies = { 3: UNGROOMED_TASK_BODY, 4: UNGROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const [held, free] = JSON.parse(out.stdout);
  assert.equal(held.gate, 'ungroomed');
  assert.ok(held.reasons.length > 0);
  assert.deepEqual(held.reasons, free.reasons);
});

// The two groomed rules differ by one heading: `gateBug` asks a bug for its Fix, the server for its Cause as well. A held bug between them is ungroomed on the
// board and ready here, so a hold that spoke only for the server's groomed items let the run take it.
test('a held bug with a Fix and no Cause is gated by the hold, because nothing else gates it', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { section: 'bugs', ...HELD, groomed: false }), apiItem(project, 4, { section: 'bugs', groomed: false })];
  const noCause = '## Symptom\n\nx\n\n## Cause\n\n## Fix\n\nthe real fix\n';

  const { out } = await withApi(gateRoutes(items, { 3: noCause, 4: noCause }), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(rows.map((r) => [r.id, r.gate]).sort(), [['3', 'ungroomed'], ['4', 'ready']]);
  assert.deepEqual(rows.find((r) => r.id === '3').reasons, [HOLD_REASON]);
});

// For the first seconds after a server start its cache has issues and no comments, so no item can carry a hold. A queue built then would take every held one.
test('a cache whose comments are unread buys one re-read, then the queue is built with the holds in it', async (t) => {
  const { home, project } = trackerFixture(t);
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };
  const unread = [3, 4].map((n) => apiItem(project, n, { groomed: true, commentsUnread: true }));
  const read = [apiItem(project, 3, HELD), apiItem(project, 4, { groomed: true })];
  let reads = 0;
  const routes = { ...gateRoutes(read, bodies), '/api/items': () => ({ body: { items: (reads += 1) === 1 ? unread : read, errors: [] } }) };

  const { out } = await withApi(routes, (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  assert.equal(reads, 2);
  assert.deepEqual(JSON.parse(out.stdout).map((r) => [r.id, r.gate]).sort(), [['3', 'ungroomed'], ['4', 'ready']]);
});

test('comments still unread on the second read refuse the whole queue, for plan and init alike, and write no run', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [3, 4].map((n) => apiItem(project, n, { groomed: true, commentsUnread: true }));
  const routes = gateRoutes(items, { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY });
  for (const args of [['plan', '--project', project, '--json'], ['init', '--project', project]]) {
    const { out, requests } = await withApi(routes, (port) => runApi(project, home, port, ...args));
    assertRefused(out, 1, /has not read this repo's issue comments since the server started/);
    assert.equal(requests.filter((r) => r.path === '/api/items').length, 2, args[0]);
  }
  assert.equal(fs.existsSync(runFile(home, project)), false);
});

// One issue can stay unread long after the comments are in: its claimant's write access is not known, and a token that may not read permissions never learns it.
// Refusing the queue for that would stop every run on the project over one row.
test('an issue still unread beside read ones is gated alone, and the rest of the queue is built', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [
    apiItem(project, 3, { groomed: true, commentsUnread: true }),
    apiItem(project, 4, { groomed: true }),
    apiItem(project, 5, { ...HELD, commentsUnread: true, unvetted: true }),
    // Not groomed, and its body says so too: the gate leaves it to say what a groom has to fill in.
    apiItem(project, 6, { groomed: false, commentsUnread: true }),
  ];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY, 5: GROOMED_TASK_BODY, 6: '' };
  const { out, requests } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  assert.equal(requests.filter((r) => r.path === '/api/items').length, 2);
  const rows = Object.fromEntries(JSON.parse(out.stdout).map((r) => [r.id, r]));
  const unread = 'the comments on this issue have not been read yet — try again in a moment';
  assert.deepEqual([rows[3].gate, rows[3].reasons], ['ungroomed', [unread]]);
  assert.equal(rows[4].gate, 'ready');
  assert.deepEqual(rows[5].reasons.slice(0, 2), [HOLD_REASON, unread]);
  assert.equal(rows[6].gate, 'ungroomed');
  assert.equal(rows[6].reasons.includes(unread), false);
});

// `init` writes membership, not verdicts: a gated item enters the run `pending` and the driver stages it `ungroomed` at its own pre-flight, off the same
// `plan --json` verdict the cases above pin. What must hold is that a held item is treated exactly as an in-review one, and that a groomed item gated by the
// hold can be staged `ungroomed` with the gate's reason.
test('init queues a held issue as it queues an in-review one, and the driver stages it ungroomed with the reason', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, HELD), apiItem(project, 4, { groomed: true, inReview: true })];
  const bodies = { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY };

  const { out } = await withApi(gateRoutes(items, bodies), async (port) => {
    const started = await runApi(project, home, port, 'init', '--project', project);
    assert.equal(started.status, 0, started.stderr);
    const [held, inReview] = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue;
    assert.deepEqual([held.id, held.stage], ['3', 'pending']);
    assert.equal(inReview.stage, held.stage);
    return runApi(project, home, port, 'stage', '3', 'ungroomed', '--note', HOLD_REASON);
  });

  assert.equal(out.status, 0, out.stderr);
  const [held] = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue;
  assert.deepEqual([held.stage, held.note], ['ungroomed', HOLD_REASON]);
});

// --- G-2a … G-2e: the cache a tracker queue is built from (bug-41) ----------
//
// `GET /api/items` is served from the poller's cache for a tracker project,
// by design — the hourly rate limit makes a per-request fetch impossible. So
// an issue GitHub accepted since the last tick is absent from the queue this
// tool builds, for at most one poll interval. Two failures followed from that
// silently: a named id read as `unknown item id: <n>`, which sounds permanent,
// and a whole-queue run simply left the newest issue out with no message at
// all. The fix is a bounded retry on the first and the cache's age printed on
// the second — never a fresh GET to GitHub, which is the groomer's explicitly
// rejected design.

test('the retry waits for the next poll to be due, and never longer than one window', () => {
  const now = Date.parse('2026-09-20T12:00:00Z');
  // Never polled: there is nothing to time from, so wait one whole window.
  assert.equal(trackerRetryDelayMs(null, now), TRACKER_POLL_WINDOW_MS);
  // Polled this instant: the next tick is a whole window away.
  assert.equal(trackerRetryDelayMs(now, now), TRACKER_POLL_WINDOW_MS);
  // Mid-window: only the remainder is worth waiting for.
  assert.equal(trackerRetryDelayMs(now - 10_000, now), TRACKER_POLL_WINDOW_MS - 10_000);
  // Overdue: the tick this read is waiting for is already late, so re-read at
  // once — a poller that has stopped is not going to answer a longer wait.
  assert.equal(trackerRetryDelayMs(now - 60_000, now), 0);
  // A stamp in the future (clock skew between this process and the server's)
  // must not buy a wait longer than a fresh poll would.
  assert.equal(trackerRetryDelayMs(now + 60_000, now), TRACKER_POLL_WINDOW_MS);
});

test('the poll age reads as whole seconds, and says so when there has never been a poll', () => {
  const now = Date.parse('2026-09-20T12:00:00Z');
  assert.equal(trackerPollAgeText(null, now), 'never polled');
  assert.equal(trackerPollAgeText(now - 12_000, now), 'polled 12 s ago');
  // Skew again: an age is never negative on the page that reads it.
  assert.equal(trackerPollAgeText(now + 5_000, now), 'polled 0 s ago');
});

test('a named tracker id the cache has not polled yet gets one retry and then runs', async (t) => {
  const { home, project } = trackerFixture(t);
  const item = apiItem(project, 7, { section: 'bugs' });
  let reads = 0;
  const routes = {
    ...gateRoutes([item], { 7: GROOMED_BUG_BODY }, { projectPath: project }),
    // The issue exists at GitHub throughout; the cache only learns about it on
    // the tick between these two reads.
    '/api/items': () => {
      reads++;
      return { body: { items: reads === 1 ? [] : [item], errors: [] } };
    },
  };

  const { out } = await withApi(routes, (port) => runApi(project, home, port, 'plan', '--project', project, '--ids', '7', '--json'));

  assert.equal(out.status, 0, out.stderr);
  assert.equal(reads, 2, 'a first miss must re-read the index exactly once');
  assert.deepEqual(
    JSON.parse(out.stdout).map((r) => r.id),
    ['7'],
  );
});

test('a tracker id missing from both reads is refused, and the refusal names the cache and its age', async (t) => {
  const { home, project } = trackerFixture(t);
  const routes = gateRoutes([apiItem(project, 3, { section: 'bugs' })], { 3: GROOMED_BUG_BODY }, { projectPath: project, polledAt: new Date(Date.now() - 42_000).toISOString() });

  const { out, requests } = await withApi(routes, (port) => runApi(project, home, port, 'plan', '--project', project, '--ids', '99', '--json'));

  assertRefused(out, 1, /unknown item id: 99/);
  assert.match(out.stderr, /tracker cache/);
  assert.match(out.stderr, /polled \d+ s ago/);
  assert.equal(requests.filter((r) => r.path === '/api/items').length, 2, 'two reads a poll apart, then the refusal');
});

test('a tracker queue preview says how old the cache it was built from is', async (t) => {
  const { home, project } = trackerFixture(t);
  const routes = gateRoutes([apiItem(project, 3, { section: 'bugs' })], { 3: GROOMED_BUG_BODY }, { projectPath: project, polledAt: new Date(Date.now() - 12_000).toISOString() });

  const { out } = await withApi(routes, (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /tracker cache \(polled \d+ s ago\)/);
  // The line is stderr, so `--json` stdout stays exactly as parseable as it was.
  assert.deepEqual(
    JSON.parse(out.stdout).map((r) => r.id),
    ['3'],
  );
});

test('a files queue preview says nothing about a tracker cache', async (t) => {
  // The files branch of buildGatedQueue never reaches trackerCandidates, so
  // bug-41's two changes must be invisible here — with the API unreachable, as
  // O-1 pins it.
  const { home, project } = orchFixture(t);
  const port = await closedPort();
  seedReadyTask(project, 'task-1', 'a task');

  const out = await runApi(project, home, port, 'plan', '--project', project, '--json');

  assert.equal(out.status, 0, out.stderr);
  assert.doesNotMatch(out.stderr, /tracker cache/);
});

// --- G-3 / G-4: init's pull, and the API being down -------------------------

test('#586: the init pull carries a timeout and never prompts for credentials', () => {
  const { args, options } = pullBaseArgs('/some/tree', 'main');
  assert.deepEqual(args, ['-C', '/some/tree', 'pull', '--ff-only', 'origin', 'refs/heads/main']);
  assert.ok(Number.isFinite(options.timeout) && options.timeout > 0, `timeout must be a positive number, got ${options.timeout}`);
  assert.equal(options.env.GIT_TERMINAL_PROMPT, '0');
});

test('#586: a pull that timed out or died on a signal refuses init with its own sentence, not the fast-forward one', () => {
  const timedOut = pullFailure('/t', 'main', { status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
  assert.equal(timedOut.code, 1);
  assert.match(timedOut.message, /did not finish within 60 s/);
  assert.doesNotMatch(timedOut.message, /fast-forward/);

  const killed = pullFailure('/t', 'main', { status: null, signal: 'SIGKILL', stderr: '' });
  assert.match(killed.message, /did not finish/);

  const diverged = pullFailure('/t', 'main', { status: 1, signal: null, stderr: 'fatal: Not possible to fast-forward, aborting.\n' });
  assert.equal(diverged.code, 1);
  assert.match(diverged.message, /cannot fast-forward onto/);
  assert.match(diverged.message, /Not possible to fast-forward/);

  assert.equal(pullFailure('/t', 'main', { status: 0, signal: null, stdout: 'Already up to date.\n' }), null);
});

/**
 * Gives `project` an `origin` that is one commit ahead on `base`, and returns that commit — the remote's tip. The remote starts as a bare clone, so it shares
 * the project's history; the commit is pushed from a second clone, so the project has never seen it. `project` needs at least one commit on `base`.
 *
 * `diverged` also commits in the project root, which must hold `base`: git then refuses to fast-forward because both sides moved, not because the histories
 * are unrelated. Every git call is checked (#892): `pullFailure` prints "cannot fast-forward" for ANY failed pull, so an unchecked setup that never pushed
 * would pass the diverged case for the wrong reason.
 */
function remoteAhead(t, project, { base = 'main', diverged = false } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-remote-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const remote = path.join(scratch, 'remote.git');
  const seed = path.join(scratch, 'seed');

  gitOk(scratch, 'clone', '-q', '--bare', project, remote);
  gitOk(scratch, 'clone', '-q', '-b', base, remote, seed);
  fs.writeFileSync(path.join(seed, 'theirs.txt'), 'theirs\n');
  gitOk(seed, 'add', '-A');
  gitOk(seed, 'commit', '-q', '-m', 'theirs');
  gitOk(seed, 'push', '-q', 'origin', base);

  if (diverged) {
    fs.writeFileSync(path.join(project, 'mine.txt'), 'mine\n');
    gitOk(project, 'add', '-A');
    gitOk(project, 'commit', '-q', '-m', 'mine');
  }
  gitOk(project, 'remote', 'add', 'origin', remote);
  return branchTip(remote, base);
}

const branchTip = (repo, branch) => gitOk(repo, 'rev-parse', '--verify', `refs/heads/${branch}`).trim();

/** `init` on a tracker project with one ready bug, so a run that starts has a queue to write. */
async function initTracker(project, home, ...args) {
  const routes = gateRoutes([apiItem(project, 3, { section: 'bugs' })], { 3: GROOMED_BUG_BODY });
  const { out } = await withApi(routes, (port) => runApi(project, home, port, 'init', '--project', project, ...args));
  return out;
}

test('init fast-forwards a base that is behind origin, in the root that holds it', async (t) => {
  const { home, project } = trackerFixture(t);
  commitEverything(project, 'seed');
  const tip = remoteAhead(t, project);
  assert.notEqual(branchTip(project, 'main'), tip);

  const out = await initTracker(project, home);

  assert.equal(out.status, 0, out.stderr);
  assert.equal(branchTip(project, 'main'), tip);
  assert.equal(fs.existsSync(path.join(project, 'theirs.txt')), true, 'the root holds main, so its working tree moves with it');
  assert.equal(fs.existsSync(runFile(home, project)), true);
});

test('init fast-forwards a base that is behind origin in the second worktree that holds it, and leaves the root alone', async (t) => {
  const { home, project } = trackerFixture(t);
  const tree = addWorktree(project, 'feature', 'feature/x');
  const tip = remoteAhead(t, project, { base: 'feature/x' });
  const mainBefore = branchTip(project, 'main');
  assert.notEqual(branchTip(project, 'feature/x'), tip);

  const out = await initTracker(project, home, '--base', 'feature/x');

  assert.equal(out.status, 0, out.stderr);
  assert.equal(branchTip(project, 'feature/x'), tip);
  assert.equal(fs.existsSync(path.join(tree, 'theirs.txt')), true);
  assert.equal(branchTip(project, 'main'), mainBefore);
  assert.equal(fs.existsSync(path.join(project, 'theirs.txt')), false);
});

test('init pulls nothing when origin is ahead of a base no tree holds', async (t) => {
  const { home, project } = trackerFixture(t);
  commitEverything(project, 'seed');
  gitOk(project, 'branch', 'feature/x');
  const tip = remoteAhead(t, project, { base: 'feature/x' });
  const before = branchTip(project, 'feature/x');

  const out = await initTracker(project, home, '--base', 'feature/x');

  assert.equal(out.status, 0, out.stderr);
  assert.equal(branchTip(project, 'feature/x'), before);
  assert.notEqual(git(project, 'cat-file', '-e', tip).status, 0, 'origin’s commit was fetched, so something pulled');
});

// A fetch reads a short name on the remote as `refs/tags/` before `refs/heads/` (#1027). With the tag on the commit the project already has, the short name
// answers "Already up to date" and exit 0, and the run starts from the stale branch without a word.
test('init fast-forwards a base that shares its name with a tag on origin to the branch, not the tag', async (t) => {
  const { home, project } = trackerFixture(t);
  commitEverything(project, 'seed');
  gitOk(project, 'tag', 'v1.2');
  gitOk(project, 'checkout', '-q', '-b', 'v1.2');
  gitOk(project, 'commit', '-q', '--allow-empty', '-m', 'work after the tag');
  gitOk(project, 'branch', 'seed-v1.2', 'refs/heads/v1.2');
  const tip = remoteAhead(t, project, { base: 'seed-v1.2' });
  const remote = gitOk(project, 'remote', 'get-url', 'origin').trim();
  gitOk(remote, 'update-ref', 'refs/heads/v1.2', tip);
  assert.notEqual(branchTip(project, 'v1.2'), tip);
  assert.notEqual(gitOk(remote, 'rev-parse', 'refs/tags/v1.2').trim(), tip, 'the tag must not be on the commit the pull is after');

  const out = await initTracker(project, home, '--base', 'v1.2');

  assert.equal(out.status, 0, out.stderr);
  assert.equal(branchTip(project, 'v1.2'), tip);
});

test('init leaves a base that already equals origin where it is', async (t) => {
  const { home, project } = trackerFixture(t);
  commitEverything(project, 'seed');
  const tip = remoteAhead(t, project);
  gitOk(project, 'pull', '-q', '--ff-only', 'origin', 'main');
  assert.equal(branchTip(project, 'main'), tip);

  const out = await initTracker(project, home);

  assert.equal(out.status, 0, out.stderr);
  assert.equal(branchTip(project, 'main'), tip);
});

test('init refuses when the base cannot fast-forward onto origin, and writes nothing', async (t) => {
  const { home, project } = trackerFixture(t);
  commitEverything(project, 'seed');
  const tip = remoteAhead(t, project, { diverged: true });
  const before = branchTip(project, 'main');

  const { out } = await withApi(gateRoutes([], {}), (port) => runApi(project, home, port, 'init', '--project', project));

  assertRefused(out, 1, /cannot fast-forward/);
  assert.equal(fs.existsSync(runFile(home, project)), false);
  assert.equal(branchTip(project, 'main'), before);
  // The pull fetched origin's commit and it shares history with the base, so divergence is what git refused.
  gitOk(project, 'merge-base', 'main', tip);
});

test('init and stage exit 8 with nothing written when the API is down', async (t) => {
  const { home, project } = trackerFixture(t);
  const port = await closedPort();

  const init = await runApi(project, home, port, 'init', '--project', project);
  assert.equal(init.status, 8);
  assert.match(init.stderr, /pnpm run dev/);
  assert.equal(fs.existsSync(runFile(home, project)), false);

  // Now with a run file on disk, so `stage` reaches its own request.
  const seeded = await withApi(gateRoutes([apiItem(project, 3, { section: 'bugs' })], { 3: GROOMED_BUG_BODY }), (p) =>
    runApi(project, home, p, 'init', '--project', project),
  );
  assert.equal(seeded.out.status, 0, seeded.out.stderr);
  const before = fs.readFileSync(runFile(home, project), 'utf8');

  const staged = await runApi(project, home, port, 'stage', '3', 'preflight');
  assert.equal(staged.status, 8);
  assert.equal(fs.readFileSync(runFile(home, project), 'utf8'), before);
});

// An API that answers and REFUSES is neither down (8) nor empty. Read as empty, a refused index is a run with nothing to do, and a refused body is an item with
// no plan: the first drains nothing, the second skips the whole backlog as `ungroomed`, and both exit 0.
for (const [what, route, refusal] of [
  ['index', '/api/items', 'index unreadable'],
  ['body read', '/api/items/body', 'body unreadable'],
]) {
  test(`plan and init exit 9 with nothing written when the API refuses the ${what}`, async (t) => {
    const { home, project } = trackerFixture(t);
    const routes = {
      ...gateRoutes([apiItem(project, 3, { section: 'bugs' })], { 3: GROOMED_BUG_BODY }),
      [route]: { status: 503, body: { error: refusal } },
    };

    const { requests } = await withApi(routes, async (port) => {
      for (const command of ['plan', 'init']) {
        const out = await runApi(project, home, port, command, '--project', project);
        assert.equal(out.status, 9, `${command}: ${out.stdout}${out.stderr}`);
        assert.match(out.stderr, new RegExp(refusal));
      }
    });

    assert.equal(fs.existsSync(runFile(home, project)), false);
    assert.equal(posts(requests, 'queue').length, 0, 'no issue is marked queued by a run that never started');
  });
}

// --- C-1 … C-5: task-48, what the rest of the run publishes -----------------
//
// Phase 4b makes a run VISIBLE from other machines, and the only thing another
// machine can read is the issue. So three more commands publish there —
// `finish` stamps the outcome on the last-touched claim, `attention` posts a
// comment, and `heartbeat` keeps every held claim alive — and `reconcile`
// reads who holds each item before it suggests anything. Every publish is
// best-effort for the reason P-4 gives: `run.json` is the journal of record.

/** A tracker run whose queue is rewritten to `items` after `init` — each
 *  `{ id, stage, at, claim }` — so a case states exactly the stages and claims
 *  it is about without driving a merge to get there. */
async function seededTrackerRun(t, items) {
  const fixture = trackerFixture(t);
  const { home, project } = fixture;
  const gate = gateRoutes(
    items.map((i) => apiItem(project, Number(i.id), { section: 'bugs' })),
    Object.fromEntries(items.map((i) => [i.id, GROOMED_BUG_BODY])),
  );
  const { out } = await withApi(gate, (port) => runApi(project, home, port, 'init', '--project', project));
  assert.equal(out.status, 0, out.stderr);
  const file = runFile(home, project);
  const run = JSON.parse(fs.readFileSync(file, 'utf8'));
  run.queue = run.queue.map((q) => {
    const want = items.find((i) => i.id === q.id);
    // `pending` pinned before every case's stamps: `init` stamped it with the
    // real clock, which would otherwise be every item's newest arrival.
    const next = { ...q, stage: want.stage, stageAt: { pending: '2026-09-19T09:00:00.000Z', [want.stage]: want.at ?? '2026-09-19T10:00:00.000Z' } };
    if (want.claim !== undefined) next.claim = { commentId: want.claim };
    return next;
  });
  fs.writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`);
  return { ...fixture, runId: run.runId };
}

const TRACKERS = (login) => ({ body: { platforms: [{ kind: 'github', hasToken: true, login }], projects: [] } });

test('C-1: finish stamps finished on the last-touched claimed item, and only that one', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '3', stage: 'merged', at: '2026-09-19T10:00:00.000Z', claim: 503 },
    { id: '5', stage: 'skipped', at: '2026-09-19T10:05:00.000Z', claim: 505 },
  ]);

  const { out, requests } = await withApi({ '/api/items/heartbeat': { status: 201, body: { commentId: 505, record: { v: 1 } } } }, (port) =>
    runApi(project, home, port, 'finish', '--status', 'done'),
  );

  assert.equal(out.status, 0, out.stderr);
  const beats = posts(requests, 'heartbeat');
  assert.equal(beats.length, 1);
  assert.equal(beats[0].body.commentId, 505);
  assert.equal(beats[0].body.id, '#5');
  assert.equal(beats[0].body.finished.status, 'done');
  const run = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  /* bug-45: the route refuses a heartbeat from anyone but the holder, and `finish` normally runs in a DIFFERENT session from the one that took the claim —
     a resumed driver, or the abort session a force stop spawns. `runId` is what makes it the same RUN, exactly as it is on `release`. */
  assert.equal(beats[0].body.session, 'sess-test');
  assert.equal(beats[0].body.runId, run.runId);
  // Read after the sweep, so never before the journal was written: see the next test but one for what an older stamp would do.
  assert.ok(Date.parse(beats[0].body.finished.at) >= Date.parse(run.updatedAt));
});

// C-1's last-touched item is also its last in the queue. Here it is the middle one — the shape a resumed earlier item leaves — so neither queue end passes.
test('C-1: finish stamps the claim touched last, wherever it sits in the queue', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '3', stage: 'merged', at: '2026-09-19T10:00:00.000Z', claim: 503 },
    { id: '5', stage: 'merged', at: '2026-09-19T10:05:00.000Z', claim: 505 },
    { id: '7', stage: 'skipped', at: '2026-09-19T10:02:00.000Z', claim: 507 },
  ]);

  const { out, requests } = await withApi({ '/api/items/heartbeat': { status: 201, body: { commentId: 505, record: { v: 1 } } } }, (port) =>
    runApi(project, home, port, 'finish', '--status', 'done'),
  );

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    posts(requests, 'heartbeat').map((r) => r.body.commentId),
    [505],
  );
});

test('C-2: finish with the API down exits 0, says so once, and the run file still reads done', async (t) => {
  const { home, project } = await seededTrackerRun(t, [{ id: '3', stage: 'merged', claim: 503 }]);
  const port = await closedPort();

  const out = await runApi(project, home, port, 'finish', '--status', 'done');

  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr.trim().split('\n').length, 1, out.stderr);
  assert.match(out.stderr, /finished stamp on 3 could not be sent/);
  assert.equal(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).status, 'done');
});

// The other arm: an API that answers and refuses. The stamp is what tells other machines the run ended, so losing it has to be said.
test('C-2: finish whose finished stamp the API refuses exits 0, says so once, and the run file still reads done', async (t) => {
  const { home, project } = await seededTrackerRun(t, [{ id: '3', stage: 'merged', claim: 503 }]);

  const { out } = await withApi({ '/api/items/heartbeat': { status: 500, body: { error: 'beat rejected' } } }, (port) =>
    runApi(project, home, port, 'finish', '--status', 'done'),
  );

  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr.trim(), 'finished stamp on 3 was refused: beat rejected');
  assert.equal(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).status, 'done');
});

test('C-3: attention posts one marker comment mentioning the token-s user, and still records the entry', async (t) => {
  const { home, project, runId } = await seededTrackerRun(t, [{ id: '5', stage: 'parked', claim: 505 }]);
  const routes = (login) => ({
    '/api/trackers': TRACKERS(login),
    '/api/items/comment': { status: 201, body: { commentId: 900, url: 'https://example.invalid/5#c900' } },
  });

  const withLogin = await withApi(routes('futin'), (port) => runApi(project, home, port, 'attention', '5', '--kind', 'parked', '--detail', 'x'));
  assert.equal(withLogin.out.status, 0, withLogin.out.stderr);
  const comments = posts(withLogin.requests, 'comment');
  assert.equal(comments.length, 1);
  assert.equal(comments[0].body.id, '#5');
  const lines = comments[0].body.body.split('\n');
  assert.equal(lines[0], `<!-- bm:attention kind=parked run=${runId} -->`);
  assert.match(comments[0].body.body, /@futin x/);
  assert.deepEqual(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).attention, [{ id: '5', kind: 'parked', detail: 'x' }]);

  const noLogin = await withApi(routes(null), (port) => runApi(project, home, port, 'attention', '5', '--kind', 'parked', '--detail', 'y'));
  assert.equal(noLogin.out.status, 0, noLogin.out.stderr);
  const bare = posts(noLogin.requests, 'comment');
  assert.equal(bare.length, 1);
  assert.doesNotMatch(bare[0].body.body, /@/);
});

for (const [what, port, line] of [
  ['refused', null, /attention comment on #5 was refused: github said no/],
  ['unreachable', closedPort, /attention comment on #5 could not be sent: /],
]) {
  test(`C-3: an attention comment that is ${what} is one stderr line, exit 0, and the entry is still recorded`, async (t) => {
    const { home, project } = await seededTrackerRun(t, [{ id: '5', stage: 'parked', claim: 505 }]);
    const attention = (p) => runApi(project, home, p, 'attention', '5', '--kind', 'parked', '--detail', 'x');
    const routes = { '/api/trackers': TRACKERS('futin'), '/api/items/comment': { status: 502, body: { error: 'github said no' } } };

    const out = port === null ? (await withApi(routes, attention)).out : await attention(await port());

    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stderr, line);
    assert.deepEqual(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).attention, [{ id: '5', kind: 'parked', detail: 'x' }]);
  });
}

test('C-4: heartbeat keeps every claim the run still holds alive, and none it released', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '3', stage: 'reviewing', claim: 503 },
    { id: '5', stage: 'needs-answers', claim: 505 },
    { id: '7', stage: 'merged', claim: 507 },
  ]);

  const { out, requests } = await withApi({ '/api/items/heartbeat': { status: 201, body: { commentId: 0, record: { v: 1 } } } }, (port) =>
    runApi(project, home, port, 'heartbeat'),
  );

  assert.equal(out.status, 0, out.stderr);
  const beats = posts(requests, 'heartbeat');
  assert.deepEqual(
    beats.map((r) => r.body.commentId).sort(),
    [503, 505],
  );
  // Every beat names its author and its run (bug-45) — see C-1 for why the run is the load-bearing half.
  const runId = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).runId;
  for (const beat of beats) {
    assert.equal(beat.body.session, 'sess-test');
    assert.equal(beat.body.runId, runId);
  }
});

// --- bug-40: abort gives every claim it still holds back ---------------------
//
// Before this, `trackerRelease` had exactly one caller — the `stage` path's
// `CLAIM_RELEASE_STAGES` check — so a run torn down by `abort` never passed
// through a terminal stage and never gave its issues back. The cost is not
// bounded by `CLAIM_STALE_MS` the way the claim protocol's own contest rule
// is: the mapper reads `started`/`phase` off any UNRELEASED claim, fresh or
// stale, and `progressBlock` gates on the presence of `started` rather than
// its age, so the item's dispatch control stayed disabled on every machine's
// board until a person ran `backlog.mjs stop <id> --abandon` by hand.
//
// The two halves this case pins are the release set ("still holds", the same
// predicate `heartbeat` uses) and the ORDER: the releases must land before
// `cmdFinish`'s own `finished` stamp, which `GithubSource.heartbeat` accepts
// on an already-released claim and which would otherwise be stamping a claim
// this run was about to hand back.

test('bug-40: abort releases every claim the run still holds, reason aborted, before it finishes the run', async (t) => {
  const { home, project, runId } = await seededTrackerRun(t, [
    { id: '3', stage: 'reviewing', claim: 503 },
    { id: '5', stage: 'needs-answers', claim: 505 },
    { id: '7', stage: 'merged', claim: 507 },
    { id: '9', stage: 'pending' },
  ]);

  const { out, requests } = await withApi(
    {
      '/api/items/claim': {
        body: { commentId: 0, record: { v: 1, counters: { groomElapsed: 1, executeElapsed: 2, groomTokens: 3, executeTokens: 4 } } },
      },
      '/api/items/release': { status: 201, body: { commentId: 0, record: { v: 1 } } },
      '/api/items/heartbeat': { status: 201, body: { commentId: 0, record: { v: 1 } } },
    },
    (port) => runApi(project, home, port, 'abort'),
  );

  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /"status":"aborted"/);
  assert.equal(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).status, 'aborted');

  const released = posts(requests, 'release');
  assert.deepEqual(
    released.map((r) => r.body.commentId).sort(),
    [503, 505],
    'abort released the wrong set of claims — "still holds" is claim set and the stage not one that already released it',
  );
  for (const r of released) {
    // NOT a `RunStage`: `claim-state.ts` reads a release reason as the
    // item's stage when it happens to be one, and otherwise leaves the last
    // reported stage alone. `aborted` is deliberately not a stage name.
    assert.equal(r.body.reason, 'aborted');
    assert.equal(r.body.id, `#${r.body.commentId === 503 ? 3 : 5}`);
    // Billed the ordinary way, through `claimCountersFor` — an abort is not
    // `backlog.mjs stop --abandon`'s dead-interval case.
    assert.deepEqual(r.body.counters, { groomElapsed: 1, executeElapsed: 2, groomTokens: 3, executeTokens: 4 });
    // bug-42: the assertion that makes the release AUTHORISED. This session is not the claim's holder — the driver that posted the comment is, and on
    // the path this exists for it is dead — so without a `runId` naming the run whose lease `takeOverRun` just took, the server refuses every one of
    // these and the item keeps its unreleased claim, its `in-progress` label and its disabled dispatch control on every machine.
    assert.equal(r.body.runId, runId);
    // …and it claims run authority WITHOUT impersonating the holder: `session` stays this session's, so `released.by` records who actually did it.
    assert.equal(r.body.session, 'sess-test');
  }

  const order = requests.filter((r) => r.method === 'POST' && ['/api/items/release', '/api/items/heartbeat'].includes(r.path)).map((r) => r.path);
  // The first beat publishes the `needs-answers` stop on the claim about to be released.
  assert.deepEqual(
    order,
    ['/api/items/release', '/api/items/heartbeat', '/api/items/release', '/api/items/heartbeat'],
    'the finished stamp must land after every release',
  );
});

test('bug-40: a refused release is one stderr line and abort still exits 0 with the run aborted', async (t) => {
  const { home, project } = await seededTrackerRun(t, [{ id: '3', stage: 'reviewing', claim: 503 }]);

  const { out, requests } = await withApi(
    {
      '/api/items/claim': { body: { commentId: 0, record: { v: 1, counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 } } } },
      '/api/items/release': { status: 502, body: { error: 'github said no' } },
      '/api/items/heartbeat': { status: 201, body: { commentId: 0, record: { v: 1 } } },
    },
    (port) => runApi(project, home, port, 'abort'),
  );

  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /"status":"aborted"/);
  assert.match(out.stderr, /release of 3 was refused/);
  assert.equal(posts(requests, 'release').length, 1);
  assert.equal(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).status, 'aborted');
});

// --- #240: finish gives back what a finished run still holds ---------------
//
// `needs-answers` stays out of `CLAIM_RELEASE_STAGES` because a LIVE run comes
// back to the item. A run that finishes `done` or `failed` never does, so
// before #240 a parked question's claim outlived its run — and with it the
// disabled dispatch control on every board, which going stale does not clear
// (bug-40). `paused` is the one status that keeps them: a resume returns.

/** The status the run's one `finished` heartbeat carried. It is all another machine's board knows of the end, so a wrong one shows a failed run as done. */
const finishedStatus = (requests) => posts(requests, 'heartbeat').find((r) => r.body.finished !== undefined)?.body.finished.status;

const FINISH_ROUTES = {
  '/api/items/claim': { body: { commentId: 0, record: { v: 1, counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 } } } },
  '/api/items/release': { status: 201, body: { commentId: 0, record: { v: 1 } } },
  '/api/items/heartbeat': { status: 201, body: { commentId: 0, record: { v: 1 } } },
  '/api/items/queue': (body) => ({ body: { id: body?.id } }),
};

test('#240: finish --status done releases a needs-answers claim, reason finished, before the finished stamp', async (t) => {
  const { home, project, runId } = await seededTrackerRun(t, [
    { id: '3', stage: 'merged', claim: 503 },
    { id: '5', stage: 'needs-answers', claim: 505 },
  ]);

  const { out, requests } = await withApi(FINISH_ROUTES, (port) => runApi(project, home, port, 'finish', '--status', 'done'));

  assert.equal(out.status, 0, out.stderr);
  const released = posts(requests, 'release');
  assert.deepEqual(released.map((r) => r.body.commentId), [505], 'exactly the claim the run still holds — the merged one was released at its stage');
  assert.equal(released[0].body.id, '#5');
  // Not a `RunStage`, so the item's last reported stage stays `needs-answers` on every other machine's Runs page.
  assert.equal(released[0].body.reason, 'finished');
  assert.equal(released[0].body.runId, runId);
  const order = requests.filter((r) => r.method === 'POST' && ['/api/items/release', '/api/items/heartbeat'].includes(r.path)).map((r) => r.path);
  assert.deepEqual(
    order,
    ['/api/items/heartbeat', '/api/items/release', '/api/items/heartbeat'],
    'the stop is published, the claim released, and the finished stamp must land after the release',
  );
});

// The hold on an item a run stopped for a person is read off the stage its claim carries. A resume takes the item again on a NEW comment, which starts with
// no stage, so without these two publishes the stop left with the old comment and the next run took the item again.
test('a resumed run publishes the stage of each item it re-claims, on the new claim', async (t) => {
  const { home, project, runId } = await seededTrackerRun(t, [
    { id: '5', stage: 'needs-answers', claim: 505 },
    { id: '7', stage: 'parked', claim: 507 },
  ]);
  // The first is this run's own claim, still unreleased; the other two are a read that says nothing, which must not cost the run an item it holds.
  for (const read of [{ body: { commentId: 505, record: { v: 1, run: { runId } } } }, { body: null }, { status: 502, body: { error: 'GitHub said no' } }]) {
    const { out, requests } = await withApi(reclaimRoutes(read), (port) => runApi(project, home, port, 'claim'));
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(posts(requests, 'heartbeat').map((r) => [r.body.id, r.body.commentId, r.body.state?.stage]), [['#5', 605, 'needs-answers']]);
  }
});

const reclaimRoutes = (read) => ({
  ...FINISH_ROUTES,
  '/api/items/queue': (body) => ({ body: { id: body?.id } }),
  '/api/items/claim': (_body, _url, method) => (method === 'GET' ? read : { status: 201, body: { commentId: 605, record: { v: 1 } } }),
});

// A run that was down long enough lost its claim to somebody, and that person may have answered the stop: a groom, or a cleared hold. Taking the issue again
// would publish the old stop on a newer claim and put the item back on hold, with nobody having stopped anything.
test('a resume leaves a needs-answers item alone when its claim was ended meanwhile, and takes its other items', async (t) => {
  const released = { at: '2026-09-19T11:00:00.000Z', reason: 'stale', by: 'someone' };
  const ended = [
    ['a newer groom', (runId) => ({ commentId: 600, record: { v: 1, session: 'someone', phase: 'groom', released: { ...released, reason: 'stopped' } } })],
    ['a session on it now', (runId) => ({ commentId: 600, record: { v: 1, session: 'someone', phase: 'groom' } })],
    ['its own claim, released', (runId) => ({ commentId: 505, record: { v: 1, run: { runId }, released } })],
    ['its own claim, cleared', (runId) => ({ commentId: 505, record: { v: 1, run: { runId }, released, cleared: { at: released.at, by: 'board' } } })],
  ];
  for (const [what, claimOf] of ended) {
    const { home, project, runId } = await seededTrackerRun(t, [
      { id: '5', stage: 'needs-answers', claim: 505 },
      { id: '7', stage: 'reviewing', claim: 507 },
    ]);
    const { out, requests } = await withApi(reclaimRoutes({ body: claimOf(runId) }), (port) => runApi(project, home, port, 'claim'));
    assert.equal(out.status, 0, `${what}: ${out.stderr}`);
    assert.deepEqual(posts(requests, 'claim').map((r) => r.body.id), ['#7'], what);
    assert.deepEqual(posts(requests, 'heartbeat').filter((r) => r.body.id === '#5'), [], what);
    assert.match(out.stderr, /5 is not claimed again/, what);
    const [stopped, other] = readQueue(home, project);
    assert.deepEqual([stopped.stage, stopped.claim], ['needs-answers', { commentId: 505, handedOver: true }], what);
    assert.deepEqual(other.claim, { commentId: 605 }, what);

    // Nothing of this run's is left on the issue, so its finish has nothing to give back there either.
    const done = await withApi(reclaimRoutes({ body: null }), (port) => runApi(project, home, port, 'finish', '--status', 'done'));
    assert.equal(done.out.status, 0, done.out.stderr);
    assert.deepEqual(posts(done.requests, 'release').map((r) => r.body.id), ['#7'], what);
  }
});

// The comment is still this run's, and `finished` on it is the only thing that tells another machine the run is over. With the id dropped, a run that had
// claimed nothing else could never say so.
test('a handed-over claim is neither beaten, released nor asked about again, and still gets the finished stamp', async (t) => {
  const { home, project, runId } = await seededTrackerRun(t, [{ id: '5', stage: 'needs-answers', claim: 505 }]);
  const released = { at: '2026-09-19T11:00:00.000Z', reason: 'stale', by: 'someone' };
  const routes = reclaimRoutes({ body: { commentId: 505, record: { v: 1, run: { runId }, released } } });
  const call = async (...args) => {
    const { out, requests } = await withApi(routes, (port) => runApi(project, home, port, ...args));
    assert.equal(out.status, 0, out.stderr);
    return requests;
  };
  await call('claim');
  assert.deepEqual(readQueue(home, project)[0].claim, { commentId: 505, handedOver: true });

  assert.deepEqual((await call('claim')).filter((r) => r.path === '/api/items/claim'), [], 'a second resume has nothing to ask');
  assert.deepEqual(posts(await call('heartbeat'), 'heartbeat'), []);

  const finish = await call('finish', '--status', 'done');
  assert.deepEqual(posts(finish, 'release'), []);
  assert.deepEqual(posts(finish, 'queue'), [], 'it was claimed once, so its label is off already');
  const stamps = posts(finish, 'heartbeat');
  assert.deepEqual(stamps.map((r) => [r.body.id, r.body.commentId]), [['#5', 505]]);
  assert.notEqual(stamps[0].body.finished, undefined);
});

test('work on a handed-over item claims it anew, and its earlier usage is still to be billed', async (t) => {
  for (const stage of ['inspecting', 'parked']) {
    const { home, project } = await seededTrackerRun(t, [{ id: '5', stage: 'needs-answers', claim: 505 }]);
    const file = runFile(home, project);
    const run = JSON.parse(fs.readFileSync(file, 'utf8'));
    run.queue[0].claim.handedOver = true;
    run.queue[0].usage = [{ role: 'execute', durationMs: 60_000, inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0 }];
    fs.writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`);
    const { out, requests } = await withApi(reclaimRoutes({ body: null }), (port) => runApi(project, home, port, 'stage', '5', stage));
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(posts(requests, 'claim').map((r) => r.body.id), ['#5'], stage);
    const [item] = readQueue(home, project);
    assert.deepEqual([item.stage, item.claim, item.claimBilled], [stage, { commentId: 605 }, undefined], stage);
  }
});

test('an answered item the resume did not re-claim is claimed when the run goes on with it', async (t) => {
  const { home, project } = await seededTrackerRun(t, [{ id: '5', stage: 'needs-answers' }]);
  const { out, requests } = await withApi(reclaimRoutes({ body: null }), (port) => runApi(project, home, port, 'stage', '5', 'inspecting'));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(posts(requests, 'claim').map((r) => r.body.id), ['#5']);
  const [item] = readQueue(home, project);
  assert.deepEqual([item.stage, item.claim], ['inspecting', { commentId: 605 }]);

  // One that kept its claim holds the issue already, so it takes no second one.
  const kept = await seededTrackerRun(t, [{ id: '5', stage: 'needs-answers', claim: 505 }]);
  const again = await withApi(reclaimRoutes({ body: null }), (port) => runApi(kept.project, kept.home, port, 'stage', '5', 'inspecting'));
  assert.equal(again.out.status, 0, again.out.stderr);
  assert.deepEqual(posts(again.requests, 'claim'), []);
});

test('finish publishes a needs-answers stage before it gives the claim back, and only that one', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '5', stage: 'needs-answers', claim: 505 },
    { id: '7', stage: 'reviewing', claim: 507 },
  ]);
  const { out, requests } = await withApi(FINISH_ROUTES, (port) => runApi(project, home, port, 'finish', '--status', 'done'));
  assert.equal(out.status, 0, out.stderr);
  const sent = requests
    .filter((r) => r.method === 'POST' && r.body?.commentId === 505 && r.body.finished === undefined)
    .map((r) => [r.path, r.body.state?.stage ?? r.body.reason]);
  assert.deepEqual(sent, [['/api/items/heartbeat', 'needs-answers'], ['/api/items/release', 'finished']]);
  assert.deepEqual(posts(requests, 'heartbeat').filter((r) => r.body.state !== undefined).map((r) => r.body.id), ['#5']);
});

// `statusOf` (server/src/orchestrator/remote-runs.util.ts) reads a heartbeat later than `finished.at` on any OTHER claim as a run that was resumed. The stop
// published in the sweep is such a heartbeat, so a stamp taken before it showed every finished run with an open question as running, then as crashed.
test('the finished stamp is taken after the last stage the sweep publishes', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '5', stage: 'needs-answers', at: '2026-09-19T10:00:00.000Z', claim: 505 },
    { id: '7', stage: 'merged', at: '2026-09-19T10:05:00.000Z', claim: 507 },
  ]);
  const beatAt = [];
  const routes = {
    ...FINISH_ROUTES,
    '/api/items/heartbeat': (body) => {
      if (body?.finished === undefined) beatAt.push(Date.now());
      return { status: 201, body: { commentId: 0, record: { v: 1 } } };
    },
  };
  const { out, requests } = await withApi(routes, (port) => runApi(project, home, port, 'finish', '--status', 'done'));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(beatAt.length, 1);
  const stamp = posts(requests, 'heartbeat').find((r) => r.body.finished !== undefined);
  assert.equal(stamp.body.commentId, 507, 'the stamp is on another claim than the stop, the shape that read as resumed');
  assert.ok(Date.parse(stamp.body.finished.at) >= beatAt[0], `${stamp.body.finished.at} is before the stop published at ${new Date(beatAt[0]).toISOString()}`);
});

test('#240: finish --status failed releases too', async (t) => {
  const { home, project } = await seededTrackerRun(t, [{ id: '5', stage: 'needs-answers', claim: 505 }]);
  const { out, requests } = await withApi(FINISH_ROUTES, (port) => runApi(project, home, port, 'finish', '--status', 'failed'));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(posts(requests, 'release').map((r) => [r.body.commentId, r.body.reason]), [[505, 'finished']]);
  assert.equal(finishedStatus(requests), 'failed');
});

test('#240: finish --status paused keeps every claim, because a resume returns to them', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '5', stage: 'needs-answers', claim: 505 },
    { id: '7', stage: 'reviewing', claim: 507 },
  ]);
  const { out, requests } = await withApi(FINISH_ROUTES, (port) => runApi(project, home, port, 'finish', '--status', 'paused'));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(posts(requests, 'release').length, 0);
  assert.equal(finishedStatus(requests), 'paused');
});

test('#240: abort releases each held claim once, not once in abort and again in the finish it ends with', async (t) => {
  const { home, project } = await seededTrackerRun(t, [{ id: '5', stage: 'needs-answers', claim: 505 }]);
  const { out, requests } = await withApi(FINISH_ROUTES, (port) => runApi(project, home, port, 'abort'));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(posts(requests, 'release').map((r) => [r.body.commentId, r.body.reason]), [[505, 'aborted']]);
  assert.equal(finishedStatus(requests), 'aborted');
});

// #265: a tracker item has no file, and execute under the run marker runs no `start`, so the `phase:` marker abort used to protect live work could never be
// found — a Stop mid-execute force-removed the worktree and deleted the branch, uncommitted edits included. In a tracker project the stage is the marker:
// a `dispatched` item keeps its worktree and branch untouched, and a later stage with nothing uncommitted is still torn down as before.
test('#265: a tracker abort keeps a dispatched item-s dirty worktree and branch, and still tears down a later-stage item', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '5', stage: 'dispatched', claim: 505 },
    { id: '7', stage: 'reviewing', claim: 507 },
  ]);
  commitEverything(project, 'seed');
  const trees = {};
  for (const id of ['5', '7']) {
    trees[id] = path.join(project, '.worktrees', id);
    assert.equal(spawnSync('git', ['-C', project, 'worktree', 'add', trees[id], '-b', `backlog/${id}`, 'HEAD'], { encoding: 'utf8' }).status, 0);
  }
  // The live execute session's work: written, never committed — the exact thing `worktree remove --force` destroyed.
  fs.writeFileSync(path.join(trees['5'], 'work.txt'), 'uncommitted work\n');
  const file = runFile(home, project);
  const seeded = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const q of seeded.queue) Object.assign(q, { worktree: trees[q.id], branch: `backlog/${q.id}` });
  fs.writeFileSync(file, `${JSON.stringify(seeded, null, 2)}\n`);

  const { out } = await withApi(FINISH_ROUTES, (port) => runApi(project, home, port, 'abort'));

  assert.equal(out.status, 0, out.stderr);
  assert.equal(fs.readFileSync(path.join(trees['5'], 'work.txt'), 'utf8'), 'uncommitted work\n');
  assert.match(spawnSync('git', ['-C', project, 'branch', '--list', 'backlog/5'], { encoding: 'utf8' }).stdout, /backlog\/5/);
  assert.equal(fs.existsSync(trees['7']), false, 'a reviewing item has nothing uncommitted and is torn down as before');
  assert.equal(spawnSync('git', ['-C', project, 'branch', '--list', 'backlog/7'], { encoding: 'utf8' }).stdout.trim(), '');

  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.status, 'aborted');
  assert.deepEqual(after.attention.map((a) => a.id), ['5']);
  assert.match(after.attention[0].detail, new RegExp(trees['5'].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // There is no marker to clear in a tracker project, so the files-project recovery command would be an instruction nobody can follow.
  assert.doesNotMatch(after.attention[0].detail, /backlog\.mjs stop/);
  assert.match(out.stdout, /removed 1 item\(s\) \(7\)/);
  assert.match(out.stdout, /left 1 in place with an in-progress marker \(5/);
});

test('bug-40: a files run-s abort makes no API request on any path', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-26', 'Some task');
  commitEverything(project, 'seed');

  const { out, requests } = await withApi({}, async (port) => {
    assert.equal((await runApi(project, home, port, 'init', '--project', project)).status, 0);
    return runApi(project, home, port, 'abort');
  });

  assert.equal(out.status, 0, out.stderr);
  assert.equal(requests.length, 0, `a files run reached the API: ${requests.map((r) => r.path).join(', ')}`);
  assert.equal(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).status, 'aborted');
});

test('C-5: reconcile reads who holds each item, and another run-s live claim means skip', async (t) => {
  const { home, project, runId } = await seededTrackerRun(t, [
    { id: '3', stage: 'reviewing', claim: 503 },
    { id: '5', stage: 'reviewing', claim: 505 },
  ]);
  const fresh = new Date().toISOString();
  const stale = new Date(Date.now() - 20 * 60_000).toISOString();
  const claimRoute = (_body, url) =>
    url.searchParams.get('id') === '#5'
      ? { body: { commentId: 9, record: { v: 1, session: 'B', heartbeat: fresh, run: { runId: 'run-20260101-000000' } } } }
      : { body: { commentId: 503, record: { v: 1, session: 'sess-test', heartbeat: stale, run: { runId } } } };

  const { out } = await withApi({ '/api/items/claim': claimRoute }, (port) => runApi(project, home, port, 'reconcile', '--json'));
  assert.equal(out.status, 0, out.stderr);
  const rows = Object.fromEntries(JSON.parse(out.stdout).map((r) => [r.id, r]));
  assert.equal(rows['5'].claim, 'other');
  assert.equal(rows['5'].suggestion, 'skip');
  assert.equal(rows['3'].claim, 'this-run');
  // Unchanged from before task-48: no worktree and no branch is `park`.
  assert.equal(rows['3'].suggestion, 'park');

  const down = await runApi(project, home, await closedPort(), 'reconcile', '--json');
  assert.equal(down.status, 0, down.stderr);
  assert.deepEqual(JSON.parse(down.stdout).map((r) => r.claim), ['unknown', 'unknown']);
});

// The resume procedure runs `reconcile` without `--json`, so the line is what a driver acts on. A files project has no claims, and its line has no column for one.
test('C-5: the plain reconcile line names who holds the claim, and a files project has no claim column', async (t) => {
  const { home, project, runId } = await seededTrackerRun(t, [
    { id: '3', stage: 'reviewing', claim: 503 },
    { id: '5', stage: 'reviewing', claim: 505 },
  ]);
  const heartbeat = new Date().toISOString();
  const claimRoute = (_body, url) => {
    const holder = url.searchParams.get('id') === '#5' ? 'run-20260101-000000' : runId;
    return { body: { commentId: 9, record: { v: 1, session: 'B', heartbeat, run: { runId: holder } } } };
  };
  const claims = (out) => {
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim().split('\n').map((line) => [line.split('  ')[0], / claim=(\S+) /.exec(line)?.[1]]);
  };

  const { out } = await withApi({ '/api/items/claim': claimRoute }, (port) => runApi(project, home, port, 'reconcile'));
  assert.deepEqual(claims(out), [['3', 'this-run'], ['5', 'other']]);

  assert.deepEqual(claims(await runApi(project, home, await closedPort(), 'reconcile')), [['3', 'unknown'], ['5', 'unknown']]);

  const files = orchFixture(t);
  seedReadyTask(files.project, 'task-9', 'Some task');
  assert.equal(run(files.project, files.home, 'init', '--project', files.project).status, 0);
  assert.equal(run(files.project, files.home, 'stage', 'task-9', 'reviewing').status, 0);
  const plain = run(files.project, files.home, 'reconcile');
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^task-9  stage=reviewing /);
  assert.doesNotMatch(plain.stdout, /claim=/);
});

// A refusal has no `record`, which must not read as `none`: a resumed driver would be told an item is free when its holder could not be read.
test('C-5: a claim read the API refuses reads unknown, with one stderr line per item', async (t) => {
  const { home, project } = await seededTrackerRun(t, [{ id: '3', stage: 'reviewing', claim: 503 }]);

  const { out } = await withApi({ '/api/items/claim': { status: 503, body: { error: 'claims unavailable' } } }, (port) =>
    runApi(project, home, port, 'reconcile', '--json'),
  );

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((r) => [r.id, r.claim, r.suggestion]),
    [['3', 'unknown', 'park']],
  );
  assert.equal(out.stderr.trim(), 'could not read the claim on #3: claims unavailable');
});

test('C-6: a stale claim from another run and a released one read released, no claim reads none, and none of them skips', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '3', stage: 'reviewing', claim: 503 },
    { id: '5', stage: 'reviewing', claim: 505 },
    { id: '7', stage: 'reviewing', claim: 507 },
  ]);
  const stale = new Date(Date.now() - 20 * 60_000).toISOString();
  const other = { runId: 'run-20260101-000000' };
  const records = {
    // A crashed machine's claim: unreleased, another run's, past the stale window.
    '#3': { v: 1, session: 'B', heartbeat: stale, run: other },
    // Given back, with a heartbeat that would still read live.
    '#5': { v: 1, session: 'B', heartbeat: new Date().toISOString(), run: other, released: { at: stale } },
    '#7': null,
  };

  const { out } = await withApi({ '/api/items/claim': (_body, url) => ({ body: { commentId: 9, record: records[url.searchParams.get('id')] } }) }, (port) =>
    runApi(project, home, port, 'reconcile', '--json'),
  );

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(
    rows.map((r) => [r.id, r.claim, r.suggestion]),
    [
      ['3', 'released', 'park'],
      ['5', 'released', 'park'],
      ['7', 'none', 'park'],
    ],
  );
});

// --- Q-1 … Q-7: `orchestrator:queued`, the driver's half (task-55) -----------
//
// The label is the run's PLAN, published: `init` adds it to every item the run
// will attempt, and the driver takes it off each item that leaves the plan
// without being claimed — a skip at `preflight`, and `finish`'s sweep. A WON
// claim sends nothing, because the server's claim swap already removed it.
// Every write is advisory: a refusal is a stderr line and never an exit code.

const queueBodies = (requests) => posts(requests, 'queue').map((r) => ({ id: r.body.id, queued: r.body.queued }));

test('Q-1: init on a tracker project marks exactly the queue --max builds, in queue order', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [31, 32, 33].map((n) => apiItem(project, n));
  const bodies = { 31: GROOMED_TASK_BODY, 32: GROOMED_TASK_BODY, 33: GROOMED_TASK_BODY };

  const { out, requests } = await withApi(gateRoutes(items, bodies), (port) => runApi(project, home, port, 'init', '--project', project, '--max', '2'));

  assert.equal(out.status, 0, out.stderr);
  const run = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8'));
  assert.equal(run.queue.length, 2);
  assert.deepEqual(
    queueBodies(requests),
    run.queue.map((q) => ({ id: `#${q.id}`, queued: true })),
  );
  // The issue numbers that reached the fake, not only the count: queue ids are bare, the route takes `#n` (Review Focus 5).
  assert.deepEqual(queueBodies(requests).map((b) => b.id).sort(), ['#31', '#32']);
  for (const r of posts(requests, 'queue')) assert.equal(r.body.project, project);
});

test('Q-2: init on a files project makes no queue request', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-1', 'a task');
  commitEverything(project, 'seed');

  const { out, requests } = await withApi({}, (port) => runApi(project, home, port, 'init', '--project', project));

  assert.equal(out.status, 0, out.stderr);
  assert.equal(posts(requests, 'queue').length, 0);
});

test('Q-3: a refused add at init is one stderr line naming the item, and init still exits 0 with the run written', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [31, 32].map((n) => apiItem(project, n));
  const routes = {
    ...gateRoutes(items, { 31: GROOMED_TASK_BODY, 32: GROOMED_TASK_BODY }),
    '/api/items/queue': (body) => (body?.id === '#32' ? { status: 502, body: { error: 'github said no' } } : { body: { id: body?.id, queued: true } }),
  };

  const { out, requests } = await withApi(routes, (port) => runApi(project, home, port, 'init', '--project', project));

  assert.equal(out.status, 0, out.stderr);
  assert.ok(fs.existsSync(runFile(home, project)));
  assert.match(out.stderr, /orchestrator:queued: add failed for 32 — github said no/);
  assert.doesNotMatch(out.stderr, /failed for 31/);
  // A refusal is per item: the loop went on past it rather than stopping.
  assert.equal(posts(requests, 'queue').length, 2);
});

test('Q-4: a claim lost at preflight skips the item and takes its label off; a won claim sends nothing', async (t) => {
  const { home, project } = trackerFixture(t);
  const held = {
    '/api/items/claim': (_body, _url, method) =>
      method === 'GET'
        ? { body: null }
        : { status: 409, body: { error: '#3 is already in progress', holder: { session: 'other-machine', heartbeat: '…', ageMs: 42_000, commentId: 7 } } },
  };

  const lost = await withApi(claimRoutes(project, held), async (port) => {
    assert.equal((await runApi(project, home, port, 'init', '--project', project)).status, 0);
    return runApi(project, home, port, 'stage', '3', 'preflight');
  });
  assert.equal(lost.out.status, 0, lost.out.stderr);
  assert.equal(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue[0].stage, 'skipped');
  // The add from `init`, then the removal the skip makes — and the fake's 200 for it prints nothing.
  assert.deepEqual(queueBodies(lost.requests), [
    { id: '#3', queued: true },
    { id: '#3', queued: false },
  ]);
  assert.doesNotMatch(lost.out.stderr, /orchestrator:queued/);

  const { home: home2, project: project2 } = trackerFixture(t);
  const won = await withApi(claimRoutes(project2), async (port) => {
    assert.equal((await runApi(project2, home2, port, 'init', '--project', project2)).status, 0);
    return runApi(project2, home2, port, 'stage', '3', 'preflight');
  });
  assert.equal(won.out.status, 0, won.out.stderr);
  // Only `init`'s add: the server's claim swap owns the removal on a won claim.
  assert.deepEqual(queueBodies(won.requests), [{ id: '#3', queued: true }]);
});

test('Q-4b: an item staged skipped before it was ever claimed takes its label off then, not at finish', async (t) => {
  const { home, project } = await seededTrackerRun(t, [{ id: '33', stage: 'pending' }]);

  const { out, requests } = await withApi({ '/api/items/queue': (body) => ({ body: { id: body?.id } }) }, (port) =>
    runApi(project, home, port, 'stage', '33', 'skipped', '--note', 'gate failed'),
  );

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(queueBodies(requests), [{ id: '#33', queued: false }]);
});

// --- a stop for a person claims first ----------------------------------------
//
// The hold the board, the tick and every later run read is derived from the claim comment a run leaves behind. An item stopped before `preflight` — a parked
// leftover, an unanswered question — was never claimed, so its stop left nothing on the issue and the next run took it again. Both stops now claim on the way
// in, by `preflight`'s own path. Each run holds a second, untouched item, so a claim on the wrong one shows.

const stopRoutes = (project, over = {}) => ({ ...claimRoutes(project), '/api/items/queue': (body) => ({ body: { id: body?.id } }), ...over });
const readQueue = (home, project) => JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue;
const writesOf = (requests) =>
  requests.filter((r) => r.method === 'POST' && ['claim', 'heartbeat', 'release'].includes(r.path.split('/').at(-1))).map((r) => [r.path.split('/').at(-1), r.body.id]);
const NEVER_CLAIMED = [
  { id: '3', stage: 'pending' },
  { id: '5', stage: 'pending' }
];

test('stage parked on an item the run never claimed claims it, then releases it as parked', async (t) => {
  const { home, project, runId } = await seededTrackerRun(t, NEVER_CLAIMED);

  const { out, requests } = await withApi(stopRoutes(project), (port) => runApi(project, home, port, 'stage', '5', 'parked'));

  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, '');
  assert.deepEqual(writesOf(requests), [
    ['claim', '#5'],
    ['release', '#5']
  ]);
  const [claim] = posts(requests, 'claim');
  assert.equal(claim.body.phase, 'execute');
  assert.equal(claim.body.run.runId, runId);
  const [release] = posts(requests, 'release');
  assert.equal(release.body.commentId, 501);
  assert.equal(release.body.reason, 'parked');
  const [other, parked] = readQueue(home, project);
  assert.deepEqual([parked.stage, parked.claim], ['parked', { commentId: 501 }]);
  assert.deepEqual([other.stage, other.claim], ['pending', undefined]);
  // The claim swap takes the queued label off, as it does at `preflight`.
  assert.deepEqual(queueBodies(requests), []);
});

test('stage needs-answers on an item the run never claimed claims it and keeps the claim until finish', async (t) => {
  const { home, project } = await seededTrackerRun(t, NEVER_CLAIMED);

  const { out, requests } = await withApi(stopRoutes(project), (port) => runApi(project, home, port, 'stage', '5', 'needs-answers'));

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(writesOf(requests), [
    ['claim', '#5'],
    ['heartbeat', '#5']
  ]);
  const [beat] = posts(requests, 'heartbeat');
  assert.equal(beat.body.commentId, 501);
  assert.equal(beat.body.state.stage, 'needs-answers');
  assert.deepEqual(readQueue(home, project)[1].claim, { commentId: 501 });

  const done = await withApi({ ...stopRoutes(project), ...FINISH_ROUTES }, (port) => runApi(project, home, port, 'finish', '--status', 'done'));
  assert.equal(done.out.status, 0, done.out.stderr);
  assert.deepEqual(posts(done.requests, 'release').map((r) => [r.body.id, r.body.commentId, r.body.reason]), [['#5', 501, 'finished']]);
});

test('a stop whose claim another session holds skips the item and names the holder, exit 0', async (t) => {
  const holders = [
    { session: 'other-driver', host: 'mbp-2', run: { runId: 'run-9' }, heartbeat: '…', ageMs: 42_000, commentId: 7 },
    { session: 'by-hand', heartbeat: '…', ageMs: 42_000, commentId: 7 }
  ];
  for (const holder of holders) {
    for (const stage of ['parked', 'needs-answers']) {
      const { home, project } = await seededTrackerRun(t, NEVER_CLAIMED);
      const refused = { '/api/items/claim': (_body, _url, method) => (method === 'GET' ? { body: null } : { status: 409, body: { error: '#5 is already in progress', holder } }) };

      const { out, requests } = await withApi(stopRoutes(project, refused), (port) => runApi(project, home, port, 'stage', '5', stage));

      assert.equal(out.status, 0, out.stderr);
      const skipped = readQueue(home, project)[1];
      assert.equal(skipped.stage, 'skipped');
      assert.match(skipped.note, new RegExp(`claimed elsewhere \\(session ${holder.session}`));
      assert.equal(skipped.claim, undefined);
      assert.deepEqual(JSON.parse(out.stdout), { id: '5', stage: 'skipped', note: skipped.note });
      assert.deepEqual(writesOf(requests), [['claim', '#5']]);
      assert.deepEqual(queueBodies(requests), [{ id: '#5', queued: false }]);
    }
  }
});

// The stop is the news and the claim is what makes it last, so a claim that cannot be taken must never cost the stop: an item left `pending` because GitHub
// was down would be dispatched next, on the very question the driver just stopped for.
test('a stop whose claim cannot be taken is still written, with one line about the claim', async (t) => {
  const failures = [429, 502, 503, 'closed'];
  await Promise.all(
    failures.flatMap((failure) =>
      ['parked', 'needs-answers'].map(async (stage) => {
        const { home, project } = await seededTrackerRun(t, NEVER_CLAIMED);
        const stageIt = (port) => runApi(project, home, port, 'stage', '5', stage);
        let out;
        if (failure === 'closed') out = await stageIt(await closedPort());
        else {
          const refused = { '/api/items/claim': (_body, _url, method) => (method === 'GET' ? { body: null } : { status: failure, body: { error: 'GitHub said no' } }) };
          ({ out } = await withApi(stopRoutes(project, refused), stageIt));
        }

        const label = `${stage} against ${failure}`;
        assert.equal(out.status, 0, `${label}: ${out.stderr}`);
        const item = readQueue(home, project)[1];
        assert.equal(item.stage, stage, label);
        assert.equal(item.claim, undefined, label);
        assert.equal(out.stderr.split('\n').filter((line) => /claim/.test(line)).length, 1, `${label}: ${out.stderr}`);
      })
    )
  );
});

// The seed the server puts on a new claim is the last bill on the issue. For an item this run claimed before, that bill is this run's own; for one it never
// claimed it is somebody else's, and what this run already spent is in no bill yet.
test('a stop that takes the first claim bills what the run spent before it, on top of the seed', async (t) => {
  const { home, project } = await seededTrackerRun(t, NEVER_CLAIMED);
  const { requests } = await withApi(stopRoutes(project), async (port) => {
    assert.equal((await runApi(project, home, port, 'usage', '5', '--jsonl', transcriptAs(t, STREAM_USAGE, '5.jsonl'))).status, 0);
    const out = await runApi(project, home, port, 'stage', '5', 'parked');
    assert.equal(out.status, 0, out.stderr);
  });
  // `claimRoutes` seeds 1/2/3/4; the transcript is 812 s and 257,463 tokens.
  assert.deepEqual(posts(requests, 'release').map((r) => r.body.counters), [{ groomElapsed: 1, executeElapsed: 2 + 812, groomTokens: 3, executeTokens: 4 + 257_463 }]);
});

test('an item parked twice whose second claim is refused is not said to be without a hold', async (t) => {
  const { home, project } = await seededTrackerRun(t, [{ id: '3', stage: 'pending' }, { id: '5', stage: 'parked', claim: 505 }]);
  const refused = { '/api/items/claim': (_body, _url, method) => (method === 'GET' ? { body: null } : { status: 502, body: { error: 'GitHub said no' } }) };
  const { out } = await withApi(stopRoutes(project, refused), (port) => runApi(project, home, port, 'stage', '5', 'needs-answers'));
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /5 is staged 'needs-answers' without a new claim, so the issue still shows the stop before this one: /);
  assert.equal(readQueue(home, project)[1].stage, 'needs-answers');
});

test('a stop of an item the run already claimed sends no second claim', async (t) => {
  for (const [stage, then] of [['parked', 'release'], ['needs-answers', 'heartbeat']]) {
    const { home, project } = await seededTrackerRun(t, [{ id: '3', stage: 'pending' }, { id: '5', stage: 'inspecting', claim: 505 }]);
    const { out, requests } = await withApi(stopRoutes(project), (port) => runApi(project, home, port, 'stage', '5', stage));
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(writesOf(requests), [[then, '#5']]);
    assert.deepEqual(readQueue(home, project)[1].claim, { commentId: 505 });
  }
});

test('under a stop request, a park of a never-claimed item exits 10 and sends no claim', async (t) => {
  const { home, project } = await seededTrackerRun(t, NEVER_CLAIMED);
  effectiveStop(home, project);

  const { out, requests } = await withApi(stopRoutes(project), (port) => runApi(project, home, port, 'stage', '5', 'parked'));

  assert.equal(out.status, 10, out.stderr);
  assert.deepEqual(writesOf(requests), []);
  assert.equal(readQueue(home, project)[1].stage, 'pending');
});

test('a files run stops an item for a person with no API request, port closed', async (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-5', 'Some task');
  seedReadyTask(project, 'task-6', 'Another task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const port = await closedPort();
  for (const [id, stage] of [['task-5', 'parked'], ['task-6', 'needs-answers']]) {
    const out = await runApi(project, home, port, 'stage', id, stage);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stderr, '');
  }
  assert.deepEqual(readQueue(home, project).map((q) => [q.stage, q.claim]), [['parked', undefined], ['needs-answers', undefined]]);
});

test('Q-5: finish sweeps the label off every item the run never claimed, and paused sweeps nothing', async (t) => {
  const seed = () =>
    seededTrackerRun(t, [
      { id: '31', stage: 'merged', claim: 531 },
      { id: '32', stage: 'skipped' },
      { id: '33', stage: 'pending' },
    ]);
  const routes = { '/api/items/heartbeat': { status: 201, body: { commentId: 531, record: { v: 1 } } }, '/api/items/queue': (body) => ({ body: { id: body?.id } }) };

  const done = await seed();
  const { out, requests } = await withApi(routes, (port) => runApi(done.project, done.home, port, 'finish', '--status', 'done'));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(queueBodies(requests), [
    { id: '#32', queued: false },
    { id: '#33', queued: false },
  ]);

  // A paused run still means to reach those items, and a resume re-adds nothing — so the pause must not take them off.
  const paused = await seed();
  const p = await withApi(routes, (port) => runApi(paused.project, paused.home, port, 'finish', '--status', 'paused'));
  assert.equal(p.out.status, 0, p.out.stderr);
  assert.equal(posts(p.requests, 'queue').length, 0);
});

test('Q-6: abort makes the same sweep, once, after its claim releases', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '31', stage: 'reviewing', claim: 531 },
    { id: '32', stage: 'skipped' },
    { id: '33', stage: 'pending' },
  ]);

  const { out, requests } = await withApi(
    {
      '/api/items/claim': { body: { commentId: 0, record: { v: 1, counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 } } } },
      '/api/items/release': { status: 201, body: { commentId: 0, record: { v: 1 } } },
      '/api/items/heartbeat': { status: 201, body: { commentId: 0, record: { v: 1 } } },
      '/api/items/queue': (body) => ({ body: { id: body?.id } }),
    },
    (port) => runApi(project, home, port, 'abort'),
  );

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(queueBodies(requests), [
    { id: '#32', queued: false },
    { id: '#33', queued: false },
  ]);
  const order = requests.filter((r) => r.method === 'POST' && ['/api/items/release', '/api/items/queue'].includes(r.path)).map((r) => r.path);
  assert.deepEqual(order, ['/api/items/release', '/api/items/queue', '/api/items/queue'], 'the sweep must follow the in-flight release');
});

test('Q-7: finish with the API down warns once for the whole sweep and exits as a files finish does', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '32', stage: 'skipped' },
    { id: '33', stage: 'pending' },
    { id: '34', stage: 'pending' },
  ]);

  const out = await runApi(project, home, await closedPort(), 'finish', '--status', 'done');

  const files = orchFixture(t);
  seedReadyTask(files.project, 'task-1', 'a task');
  commitEverything(files.project, 'seed');
  assert.equal(run(files.project, files.home, 'init', '--project', files.project).status, 0);
  const filesFinish = run(files.project, files.home, 'finish', '--status', 'done');

  assert.equal(out.status, filesFinish.status, out.stderr);
  const down = out.stderr.split('\n').filter((line) => /API down/.test(line));
  assert.deepEqual(down, ['orchestrator:queued: API down — label not removed on 3 item(s)']);
  assert.equal(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).status, 'done');
});

// #806: an API that takes the socket and never answers stalls every request the same way, so a sweep that went on past the first one cost one full timeout
// per item — past the Bash cap on a long queue.
test('#806: finish against an API that never answers makes one queue request, warns once and still finishes', { timeout: HANG_BOUND_MS }, async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '32', stage: 'skipped' },
    { id: '33', stage: 'pending' },
    { id: '34', stage: 'pending' },
  ]);
  const { port, seen } = await stallingApi(t, null);
  envForCase(t, 'BM_API_CALL_TIMEOUT_MS', '200');

  const out = await runApi(project, home, port, 'finish', '--status', 'done');

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    seen.filter((p) => p === '/api/items/queue'),
    ['/api/items/queue'],
  );
  assert.deepEqual(
    out.stderr.split('\n').filter((line) => line.startsWith('orchestrator:queued:')),
    ['orchestrator:queued: API not answering — label not removed on 3 item(s)'],
  );
  assert.equal(JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).status, 'done');
});

test('#806: a 409 on one item of the sweep is still that item’s own line, and the rest are tried', async (t) => {
  const { home, project } = await seededTrackerRun(t, [
    { id: '32', stage: 'skipped' },
    { id: '33', stage: 'pending' },
    { id: '34', stage: 'pending' },
  ]);
  const routes = { '/api/items/queue': (body) => (body?.id === '#32' ? { status: 409, body: { error: 'sync is off' } } : { body: { id: body?.id } }) };

  const { out, requests } = await withApi(routes, (port) => runApi(project, home, port, 'finish', '--status', 'done'));

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(queueBodies(requests).map((b) => b.id), ['#32', '#33', '#34']);
  assert.deepEqual(
    out.stderr.split('\n').filter((line) => line.startsWith('orchestrator:queued:')),
    ['orchestrator:queued: remove failed for 32 — sync is off'],
  );
});

// --- #427: a files item an execute branch or tree holds is gated ------------
// `backlog-tick` and a `--finish pr` execute leave `execute/<id>` and `.worktrees/execute-<id>` behind while the PR is open, and the item stays in `open/` on
// the base until it merges. A tracker item is guarded by its `in-review` label; a files item has no label to carry, so these two names are the guard.
const EXECUTE_HELD_REASON = 'an execute branch or worktree already holds this item';

test('plan: an execute/<id> branch gates a files item, with the reason first, until the branch is deleted', (t) => {
  const { home, project } = planGitFixture(t);
  assert.equal(git(project, 'branch', 'execute/task-1').status, 0);

  const queue = JSON.parse(plan(project, home, '--json').stdout);
  const gated = queue.find((q) => q.id === 'task-1');
  assert.equal(gated.gate, 'ungroomed');
  assert.equal(gated.reasons[0], EXECUTE_HELD_REASON);
  assert.deepEqual(gated.questions, []);
  assert.equal(queue.find((q) => q.id === 'bug-7').gate, 'ready', 'a sibling with no branch stays ready');

  assert.equal(git(project, 'branch', '-D', 'execute/task-1').status, 0);
  assert.equal(JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-1').gate, 'ready');
});

test('plan: a .worktrees/execute-<id> directory with no branch gates the item the same way', (t) => {
  const { home, project } = planGitFixture(t);
  fs.mkdirSync(path.join(project, '.worktrees', 'execute-task-1'), { recursive: true });

  const gated = JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-1');
  assert.equal(gated.gate, 'ungroomed');
  assert.equal(gated.reasons[0], EXECUTE_HELD_REASON);
});

test('plan --ids naming a held item lists and gates it rather than dropping it, and no unknown-id error fires', (t) => {
  const { home, project } = planGitFixture(t);
  assert.equal(git(project, 'branch', 'execute/task-1').status, 0);

  const out = plan(project, home, '--ids', 'task-1', '--json');

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((q) => [q.id, q.gate, q.reasons[0]]),
    [['task-1', 'ungroomed', EXECUTE_HELD_REASON]]
  );
});

test('plan: execute/task-10 leaves task-1 ready, because the name match is exact', (t) => {
  const { home, project } = planGitFixture(t);
  assert.equal(git(project, 'branch', 'execute/task-10').status, 0);
  fs.mkdirSync(path.join(project, '.worktrees', 'execute-task-10'), { recursive: true });

  assert.equal(JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-1').gate, 'ready');
});

test('plan: a held item that also carries plan-review reads held, then plan-review', (t) => {
  const { home, project } = planGitFixture(t);
  markPlanReview(path.join(project, ...PLAN_REVIEW_TASK_1));
  commitEverything(project, 'mark task-1 plan-review');
  assert.equal(git(project, 'branch', 'execute/task-1').status, 0);

  const gated = JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-1');
  assert.deepEqual(gated.reasons.slice(0, 2), [EXECUTE_HELD_REASON, PLAN_REVIEW_REASON]);
});

test('plan: an execute/<n> branch does not gate a tracker issue, whose guard is its in-review label', async (t) => {
  const { home, project } = trackerFixture(t);
  commitEverything(project, 'seed');
  assert.equal(git(project, 'branch', 'execute/12').status, 0);
  fs.mkdirSync(path.join(project, '.worktrees', 'execute-12'), { recursive: true });

  const { out } = await withApi(gateRoutes([apiItem(project, 12)], { 12: GROOMED_TASK_BODY }), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).find((r) => r.id === '12').gate, 'ready');
});

// --- an item a session is grooming or executing is gated ---------------------
// Two sessions on one item is two worktrees and two answers for one piece of work. The board's Orchestrate sheet leaves such an item out; a run started any
// other way, or an item somebody picks up after the launch, has only this gate. A files item's stamp is written by `backlog.mjs start` into the working copy
// and is normally never committed, so it is the one fact this gate reads there and not at `<base>`.
const STAMPED_AT = '2026-12-27T08:00:00Z';
const progressReason = (label, since = STAMPED_AT) => `a session is already working this item (${label} since ${since})`;
const BUG_7 = ['backlog', 'bugs', 'open', 'bug-7-dispatch-launch-sheet-drops-the-selected-model-on-a-fast-double-click.md'];
const BUG_2 = ['backlog', 'bugs', 'open', 'bug-2-settings-hue-swatch-preview-lags-one-theme-change-behind.md'];

// The same shape and reason as `markPlanReview`. `lines` goes into the frontmatter as it is, so a case can put another key beside the stamp.
function stampStarted(file, phase, lines = '') {
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.startsWith('---\n'), `expected a frontmatter fence in ${file}`);
  fs.writeFileSync(file, text.replace('---\n', `---\nstarted: ${STAMPED_AT}\nphase: ${phase}\n${lines}`));
}

test('plan: an uncommitted started stamp gates a files item, with the reason first', (t) => {
  const { home, project } = planGitFixture(t);
  stampStarted(path.join(project, ...PLAN_REVIEW_TASK_1), 'execute');

  const queue = JSON.parse(plan(project, home, '--json').stdout);
  const gated = queue.find((q) => q.id === 'task-1');
  assert.equal(gated.gate, 'ungroomed');
  assert.equal(gated.reasons[0], progressReason('executing'));
  assert.deepEqual(gated.questions, []);
  assert.equal(queue.find((q) => q.id === 'bug-7').gate, 'ready', 'a sibling with no stamp stays ready');
});

test('plan --max: an item in progress takes no slot', (t) => {
  const { home, project } = planGitFixture(t);
  stampStarted(path.join(project, ...BUG_7), 'groom');

  const queue = JSON.parse(plan(project, home, '--max', '1', '--json').stdout);
  assert.equal(queue.find((q) => q.id === 'bug-7').reasons[0], progressReason('grooming'));
  const next = queue.find((q) => q.id === 'task-1');
  assert.equal(next.gate, 'ready');
  assert.equal(next.beyondMax, false);
});

test('plan --ids naming an item in progress lists and gates it rather than dropping it', (t) => {
  const { home, project } = planGitFixture(t);
  stampStarted(path.join(project, ...PLAN_REVIEW_TASK_1), 'execute');

  const out = plan(project, home, '--ids', 'task-1', '--json');

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((q) => [q.id, q.gate, q.reasons[0]]),
    [['task-1', 'ungroomed', progressReason('executing')]]
  );
});

test('plan: nothing but the stamp is read off the working copy of a committed item', (t) => {
  const { home, project } = planGitFixture(t);
  const before = JSON.parse(plan(project, home, '--json').stdout);
  stampStarted(path.join(project, ...PLAN_REVIEW_TASK_1), 'execute', 'runner-fix: true\npoints: 13\n');

  const after = JSON.parse(plan(project, home, '--json').stdout);
  assert.deepEqual(
    after.map((q) => [q.id, q.points, q.hoisted]),
    before.map((q) => [q.id, q.points, q.hoisted])
  );
  assert.equal(after.find((q) => q.id === 'task-1').reasons[0], progressReason('executing'));
});

test('plan: an item in progress that is ungroomed at base keeps both reasons, in progress first', (t) => {
  const { home, project } = planGitFixture(t);
  const baseReasons = JSON.parse(plan(project, home, '--ids', 'bug-2', '--json').stdout)[0].reasons;
  assert.ok(baseReasons.length > 0, 'bug-2 is ungroomed in the fixture');
  // Groomed in the working copy only, so a gate that took the body from there as well would lose the reasons `<base>` gives.
  const file = path.join(project, ...BUG_2);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('## Cause\n\nunknown', '## Cause\n\nA stale memo.').replace('## Fix\n\nunknown', '## Fix\n\nKey the memo on the theme.'));
  stampStarted(file, 'groom');

  const [gated] = JSON.parse(plan(project, home, '--ids', 'bug-2', '--json').stdout);
  assert.deepEqual(gated.reasons, [progressReason('grooming'), ...baseReasons]);
});

test('plan: an item in progress that an execute branch also holds reads in progress, then held', (t) => {
  const { home, project } = planGitFixture(t);
  stampStarted(path.join(project, ...PLAN_REVIEW_TASK_1), 'execute');
  assert.equal(git(project, 'branch', 'execute/task-1').status, 0);

  const gated = JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-1');
  assert.deepEqual(gated.reasons, [progressReason('executing'), EXECUTE_HELD_REASON]);
});

test('plan: an item not committed on base keeps only that reason, stamped or not', (t) => {
  const { home, project } = planGitFixture(t);
  fs.writeFileSync(path.join(project, TASK_9_REL), TASK_9_BODY);
  stampStarted(path.join(project, TASK_9_REL), 'groom');

  const item = JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-9');
  assert.equal(item.reasons.length, 1);
  assert.match(item.reasons[0], /^not committed on main/);
});

// Its drift is `unknown` with that same reason, never measured off the working copy: the worktree would hold neither the plan nor anything it names.
test('plan --json: an item not committed on base has an unknown drift that says so', (t) => {
  const { home, project } = planGitFixture(t);
  fs.writeFileSync(path.join(project, TASK_9_REL), TASK_9_BODY);

  const item = JSON.parse(plan(project, home, '--json').stdout).find((q) => q.id === 'task-9');
  assert.deepEqual(item.drift, { status: 'unknown', anchor: null, anchorSource: null, commits: 0, paths: [], reason: 'not committed on main' });
});

// An issue's anchor is its body's footer, the only place the commit it was groomed at is written. `created` is only the fallback, and here it is older than every
// commit, so a plan that ignored the footer would find no anchor at all.
test('plan --json on a tracker project measures drift from the groomed-at footer in the issue body', async (t) => {
  const { home, project } = trackerFixture(t);
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(project, 'src', 'a.ts'), '1\n');
  commitEverything(project, 'C1');
  fs.writeFileSync(path.join(project, 'src', 'a.ts'), '2\n');
  commitEverything(project, 'C2');
  const c2 = git(project, 'rev-parse', 'HEAD').stdout.trim();
  const body = `## Goal\n\nSomething.\n\n## Plan\n\nEdit \`src/a.ts\` until it is right.\n\n## Done when\n\n<!-- bm:groomed-at ${c2} -->\n`;

  const { out } = await withApi(gateRoutes([apiItem(project, 3, { created: '2020-01-01T00:00:00Z' })], { 3: body }), (port) =>
    runApi(project, home, port, 'plan', '--project', project, '--json')
  );

  assert.equal(out.status, 0, out.stderr);
  const [{ drift }] = JSON.parse(out.stdout);
  assert.deepEqual([drift.anchor, drift.anchorSource, drift.status], [c2, 'groomed-at', 'none']);
});

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

test('plan on a tracker project gates an issue a live claim holds, with the reason first', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { started: STAMPED_AT, phase: 'groom', holder: { session: 's-3', heartbeat: minutesAgo(1) } }), apiItem(project, 4)];

  const { out } = await withApi(gateRoutes(items, { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY }), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  const gated = rows.find((r) => r.id === '3');
  assert.equal(gated.gate, 'ungroomed');
  assert.equal(gated.reasons[0], progressReason('grooming'));
  assert.deepEqual(gated.questions, []);
  assert.equal(rows.find((r) => r.id === '4').gate, 'ready');
});

test('plan on a tracker project: a silent hand claim lets the issue through, a silent run claim does not', async (t) => {
  const { home, project } = trackerFixture(t);
  const silent = { session: 's', heartbeat: minutesAgo(16) };
  const items = [
    apiItem(project, 3, { started: STAMPED_AT, phase: 'execute', holder: silent }),
    apiItem(project, 4, { started: STAMPED_AT, phase: 'execute', holder: { ...silent, run: 'run-20261227-080000' } })
  ];

  const { out } = await withApi(gateRoutes(items, { 3: GROOMED_TASK_BODY, 4: GROOMED_TASK_BODY }), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(
    JSON.parse(out.stdout).map((r) => [r.id, r.gate, r.reasons]),
    [
      ['3', 'ready', []],
      ['4', 'ungroomed', [progressReason('executing')]]
    ]
  );
});

test('an in-review issue a live claim holds reads in progress, then in review', async (t) => {
  const { home, project } = trackerFixture(t);
  const items = [apiItem(project, 3, { inReview: true, started: STAMPED_AT, phase: 'execute', holder: { session: 's-3', heartbeat: minutesAgo(1) } })];

  const { out } = await withApi(gateRoutes(items, { 3: GROOMED_TASK_BODY }), (port) => runApi(project, home, port, 'plan', '--project', project, '--json'));

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout)[0].reasons, [progressReason('executing'), IN_REVIEW_REASON]);
});

// --- #887: the pre-flight record is tied to the body the gate read -----------
//
// `verify` runs a `## Done when` command nobody allowlisted only because `stage <n> preflight` recorded it as one the gate saw. The gate and the record are two
// reads of an issue its author can edit in between, so the record is written only for the body whose hash the gate printed.

const DONE_WHEN_BODY = (lines) => `${GROOMED_BUG_BODY}\n## Done when\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n`;

function preflightFixture(t) {
  const { home, project } = trackerFixture(t);
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-preflight-wt-'));
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const touches = (name) => {
    const file = path.join(project, name);
    return { file, cmd: `node -e "require('fs').writeFileSync('${file}','ran')"` };
  };
  return { home, project, worktree, touches, record: path.join(home, encodeURIComponent(project), 'items', '3.gate.json') };
}

const stageOf = (home, project) => JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue[0].stage;

test('plan --json carries the sha256 of the body it gated on a tracker item, and nothing on a files item', async (t) => {
  const { home, project } = trackerFixture(t);
  const { out } = await withApi(gateRoutes([apiItem(project, 12)], { 12: GROOMED_TASK_BODY }), (port) => gateBodyHash(project, home, port, '12'));
  assert.equal(out, createHash('sha256').update(GROOMED_TASK_BODY, 'utf8').digest('hex'));

  const files = orchFixture(t);
  seedReadyTask(files.project, 'task-1', 'a task');
  const listed = plan(files.project, files.home, '--json');
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal('bodyHash' in JSON.parse(listed.stdout)[0], false);
});

test('a body changed between the gate and pre-flight leaves no record, and verify runs nothing', async (t) => {
  const { home, project, worktree, touches, record } = preflightFixture(t);
  const added = touches('added-ran.txt');
  let current = GROOMED_BUG_BODY;

  const { out } = await withApi({ ...claimRoutes(project), '/api/items/body': () => ({ body: current }) }, async (port) => {
    assert.equal((await runApi(project, home, port, 'init', '--project', project)).status, 0);
    const hash = await gateBodyHash(project, home, port, '3');
    current = DONE_WHEN_BODY([added.cmd]);
    const staged = await runApi(project, home, port, 'stage', '3', 'preflight', '--body-hash', hash);
    assert.equal((await runApi(project, home, port, 'snapshot', '3')).status, 0);
    return { staged, verified: await runApi(project, home, port, 'verify', '3', '--cwd', worktree, '--json') };
  });

  assert.equal(out.staged.status, 0, out.staged.stderr);
  assert.deepEqual(JSON.parse(out.staged.stdout), { id: '3', stage: 'preflight' });
  assert.match(out.staged.stderr, /^the gate record for 3 was not written: .*changed since the gate read it.*\n$/);
  assert.equal(stageOf(home, project), 'preflight');
  assert.equal(fs.existsSync(record), false);
  assert.equal(out.verified.status, 11, out.verified.stderr);
  assert.equal(fs.existsSync(added.file), false);
});

test('an unchanged body keeps a command the gate raised as a question runnable', async (t) => {
  const { home, project, worktree, touches, record } = preflightFixture(t);
  const asked = touches('asked-ran.txt');

  const { out } = await withApi({ ...claimRoutes(project), '/api/items/body': { body: DONE_WHEN_BODY([asked.cmd]) } }, async (port) => {
    assert.equal((await runApi(project, home, port, 'init', '--project', project)).status, 0);
    const gated = JSON.parse((await runApi(project, home, port, 'plan', '--project', project, '--ids', '3', '--json')).stdout)[0];
    const staged = await runApi(project, home, port, 'stage', '3', 'preflight', '--body-hash', gated.bodyHash);
    assert.equal((await runApi(project, home, port, 'snapshot', '3')).status, 0);
    return { gated, staged, verified: await runApi(project, home, port, 'verify', '3', '--cwd', worktree, '--json') };
  });

  assert.equal(out.gated.gate, 'needs-answers');
  assert.equal(out.staged.stderr, '');
  assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), { commands: [asked.cmd] });
  assert.equal(out.verified.status, 0, out.verified.stderr);
  assert.equal(fs.readFileSync(asked.file, 'utf8'), 'ran');
});

test('pre-flight with no hash writes no record, and removes the one an earlier call left', async (t) => {
  const { home, project, touches, record } = preflightFixture(t);
  const body = DONE_WHEN_BODY([touches('never.txt').cmd]);

  await withApi({ ...claimRoutes(project), '/api/items/body': { body } }, async (port) => {
    assert.equal((await runApi(project, home, port, 'init', '--project', project)).status, 0);
    const bare = await runApi(project, home, port, 'stage', '3', 'preflight');
    assert.equal(bare.status, 0, bare.stderr);
    assert.match(bare.stderr, /^the gate record for 3 was not written: .*--body-hash.*\n$/);
    assert.equal(fs.existsSync(record), false);

    // The same item staged again with the gate's hash records, claiming nothing twice; a bare call after it takes the record away.
    const hash = await gateBodyHash(project, home, port, '3');
    assert.equal((await runApi(project, home, port, 'stage', '3', 'preflight', '--body-hash', hash)).status, 0);
    assert.equal(fs.existsSync(record), true);
    assert.equal((await runApi(project, home, port, 'stage', '3', 'preflight')).status, 0);
    assert.equal(fs.existsSync(record), false);
  });
  assert.equal(stageOf(home, project), 'preflight');
});

test('pre-flight writes no record for an item that is unvetted, or that the index no longer holds, by then', async (t) => {
  for (const [label, after, why] of [
    ['unvetted', (project) => [apiItem(project, 3, { section: 'bugs', unvetted: true })], /filed from outside the repo/],
    ['gone', () => [], /no open item/],
  ]) {
    const { home, project, touches, record } = preflightFixture(t);
    const body = DONE_WHEN_BODY([touches('never.txt').cmd]);
    let items = [apiItem(project, 3, { section: 'bugs' })];
    const routes = { ...claimRoutes(project), '/api/items': () => ({ body: { items, errors: [] } }), '/api/items/body': { body } };

    const { out } = await withApi(routes, async (port) => {
      assert.equal((await runApi(project, home, port, 'init', '--project', project)).status, 0);
      const hash = await gateBodyHash(project, home, port, '3');
      items = after(project);
      return runApi(project, home, port, 'stage', '3', 'preflight', '--body-hash', hash);
    });

    assert.equal(out.status, 0, `${label}: ${out.stderr}`);
    assert.match(out.stderr, why, label);
    assert.equal(fs.existsSync(record), false, label);
    assert.equal(stageOf(home, project), 'preflight', label);
  }
});

// --- #1022: reopen-merged — the issues of an ended PR run that opened no pull request -------------------------------------------------------------------
//
// A PR-mode run closes each issue at the merge into its run branch, and only the run's PR carries that work to the target. `run-20261224-232300` was aborted
// with seven merged items and no PR: seven issues read completed for four days while none of the fixes was on `main`.

const RUN_BRANCH = 'backlog/run-2026-12-25-1';
const ENDED_AT = '2026-09-19T10:30:00.000Z';
const NOT_ON_TARGET = `The work on this item is finished on \`${RUN_BRANCH}\`, but it is not on \`main\`, and no pull request was opened.`;

/** A PR run whose queue is `items`, with `over` laid on top of the run file. */
async function endedPrRun(t, items, over = {}) {
  const fixture = await seededTrackerRun(t, items);
  const file = runFile(fixture.home, fixture.project);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(written, { mergeMode: 'pr', mergeModeEffective: 'pr', base: RUN_BRANCH, prTarget: 'main', prUrl: null, status: 'aborted', updatedAt: ENDED_AT }, over);
  fs.writeFileSync(file, `${JSON.stringify(written, null, 2)}\n`);
  return { ...fixture, file };
}

const runOf = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const itemOf = (file, id) => runOf(file).queue.find((q) => q.id === id);
const REOPENED = (body) => ({ status: 201, body: { id: body?.id, status: 'open', url: 'https://example.invalid/i' } });

test('#1022: reopen-merged posts one open per merged item and none for a parked one, and records when', async (t) => {
  for (const status of ['aborted', 'done', 'failed']) {
    const { home, project, file } = await endedPrRun(t, [{ id: '3', stage: 'merged' }, { id: '5', stage: 'parked' }, { id: '7', stage: 'merged' }], { status });

    const { out, requests } = await withApi({ '/api/items/state': REOPENED }, (port) => runApi(project, home, port, 'reopen-merged'));

    assert.equal(out.status, 0, `${status}: ${out.stderr}`);
    assert.deepEqual(JSON.parse(out.stdout), { reopened: ['3', '7'], failed: [] });
    assert.equal(requests.length, 2, `${status}: nothing but the two reopens`);
    const sent = posts(requests, 'state').map((r) => r.body);
    assert.deepEqual(sent.map((b) => [b.id, b.status]), [['#3', 'open'], ['#7', 'open']]);
    for (const body of sent) assert.ok(body.outcome.startsWith(NOT_ON_TARGET), body.outcome);

    assert.ok(Number.isFinite(Date.parse(itemOf(file, '3').reopenedAt)));
    assert.ok(Number.isFinite(Date.parse(itemOf(file, '7').reopenedAt)));
    assert.equal(itemOf(file, '5').reopenedAt, undefined);
    // The stage is what happened in the run, and it did happen.
    assert.equal(itemOf(file, '3').stage, 'merged');
    // The board reads `updatedAt` as the time an ended run finished, and this command can run hours later.
    assert.equal(runOf(file).updatedAt, ENDED_AT, status);
    assert.equal(runOf(file).status, status);
    assert.deepEqual(runOf(file).attention, []);
  }
});

test('#1022: reopen-merged after a partial failure exits 9 with one attention entry, and a second call posts only the item left', async (t) => {
  const { home, project, file } = await endedPrRun(t, [{ id: '3', stage: 'merged' }, { id: '5', stage: 'merged' }]);
  const refuseFive = (body) => (body?.id === '#5' ? { status: 502, body: { error: 'github said no' } } : REOPENED(body));

  const first = await withApi({ '/api/items/state': refuseFive }, (port) => runApi(project, home, port, 'reopen-merged'));

  assert.equal(first.out.status, 9, first.out.stderr);
  assert.match(first.out.stderr, /#5.*github said no/);
  assert.equal(posts(first.requests, 'state').length, 2);
  assert.ok(itemOf(file, '3').reopenedAt);
  assert.equal(itemOf(file, '5').reopenedAt, undefined);
  const { attention } = runOf(file);
  assert.equal(attention.length, 1);
  assert.equal(attention[0].id, '5');
  assert.equal(attention[0].kind, 'parked');
  assert.match(attention[0].detail, /github said no/);

  const second = await withApi({ '/api/items/state': REOPENED }, (port) => runApi(project, home, port, 'reopen-merged'));

  assert.equal(second.out.status, 0, second.out.stderr);
  assert.deepEqual(posts(second.requests, 'state').map((r) => r.body.id), ['#5']);
  assert.ok(itemOf(file, '5').reopenedAt);

  // Nothing left: no request, exit 0.
  const third = await withApi({ '/api/items/state': REOPENED }, (port) => runApi(project, home, port, 'reopen-merged'));
  assert.equal(third.out.status, 0, third.out.stderr);
  assert.deepEqual(third.requests, []);
});

test('#1022: reopen-merged with the API down asks once, records every item it could not reopen, and exits 9', async (t) => {
  const { home, project, file } = await endedPrRun(t, [{ id: '3', stage: 'merged' }, { id: '5', stage: 'merged' }]);

  const out = await runApi(project, home, await closedPort(), 'reopen-merged');

  assert.equal(out.status, 9, out.stderr);
  assert.deepEqual(runOf(file).attention.map((a) => a.id), ['3', '5']);
  assert.equal(itemOf(file, '3').reopenedAt, undefined);
  assert.equal(runOf(file).updatedAt, ENDED_AT, 'a failed attempt does not move the end of the run either');
});

// The push comes before `stage <n> merged`, and the close before the stage write, so a close that lands without its answer leaves a closed issue on an item
// that never reads `merged`: the driver parks it. `landedAt`, written before the request, is what still finds it.
test('#1022: stage merged on a pr run records landedAt before the close, and a close with no good answer keeps it', async (t) => {
  const stageMerged = async (over, state) => {
    const { home, project, file } = await endedPrRun(t, [{ id: '3', stage: 'verifying', claim: 503 }], { status: 'running', updatedAt: new Date().toISOString(), ...over });
    const outcome = path.join(home, 'outcome-3.md');
    fs.writeFileSync(outcome, 'Done.');
    const before = fs.readFileSync(file, 'utf8');
    const { out } = await withApi({ '/api/items/state': (body) => state(body, file) }, (port) => runApi(project, home, port, 'stage', '3', 'merged', '--outcome', outcome));
    return { out, before, file, home, project };
  };
  const badGateway = () => ({ status: 502, body: { error: 'github timed out' } });

  const refused = await stageMerged({}, badGateway);
  assert.equal(refused.out.status, 9, refused.out.stderr);
  assert.equal(itemOf(refused.file, '3').stage, 'verifying');
  assert.ok(Number.isFinite(Date.parse(itemOf(refused.file, '3').landedAt)));

  // Another session's abort takes the lease while the close is in flight: exit 7 at the stage write, and the landing is on file for that abort to read.
  const evicted = await stageMerged({}, (body, file) => {
    const written = runOf(file);
    assert.ok(written.queue[0].landedAt, 'recorded before the request');
    written.driver = { sessionId: 'sess-abort', at: new Date().toISOString() };
    fs.writeFileSync(file, `${JSON.stringify(written, null, 2)}\n`);
    return { status: 201, body: { id: body.id, status: 'done', url: 'https://example.invalid/i' } };
  });
  assert.equal(evicted.out.status, 7, evicted.out.stderr);
  assert.equal(itemOf(evicted.file, '3').stage, 'verifying');
  assert.ok(itemOf(evicted.file, '3').landedAt);

  // Under `merge` the work is on its target already, so no pull request is owed and exit 9 still writes nothing.
  const merge = await stageMerged({ mergeMode: 'merge', mergeModeEffective: 'merge', base: 'main', prTarget: null }, badGateway);
  assert.equal(merge.out.status, 9, merge.out.stderr);
  assert.equal(fs.readFileSync(merge.file, 'utf8'), merge.before);
});

test('#1022: reopen-merged asks for a parked item that had landed on the run branch, with nothing merged beside it', async (t) => {
  const { home, project, file } = await endedPrRun(t, [{ id: '3', stage: 'parked' }, { id: '5', stage: 'parked' }]);
  const written = runOf(file);
  written.queue.find((q) => q.id === '5').landedAt = '2026-09-19T10:00:00.000Z';
  fs.writeFileSync(file, `${JSON.stringify(written, null, 2)}\n`);

  const { out, requests } = await withApi({ '/api/items/state': REOPENED }, (port) => runApi(project, home, port, 'reopen-merged'));

  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { reopened: ['5'], failed: [] });
  assert.deepEqual(posts(requests, 'state').map((r) => r.body.id), ['#5']);
  assert.ok(itemOf(file, '5').reopenedAt);
  assert.equal(itemOf(file, '5').stage, 'parked');
});

test('#1022: reopen-merged refuses a run that has a PR, has not ended, is not pr, or merged nothing — exit 1, no request, nothing written', async (t) => {
  const merged = [{ id: '3', stage: 'merged' }];
  const cases = [
    ['a prUrl', merged, { prUrl: 'https://github.com/futin/x/pull/7' }, /this run's PR exists/],
    ['a running run', merged, { status: 'running' }, /this run has not ended/],
    ['a paused run', merged, { status: 'paused' }, /this run has not ended/],
    ['a merge run', merged, { mergeMode: 'merge', mergeModeEffective: 'merge', base: 'main', prTarget: null }, /reopen-merged is for a pr-mode run/],
    ['nothing merged', [{ id: '3', stage: 'parked' }], {}, /no item in this run is merged/],
  ];
  for (const [name, items, over, reason] of cases) {
    const { home, project, file } = await endedPrRun(t, items, over);
    const before = fs.readFileSync(file, 'utf8');

    const { out, requests } = await withApi({ '/api/items/state': REOPENED }, (port) => runApi(project, home, port, 'reopen-merged'));

    assertRefused(out, 1, reason, name);
    assert.deepEqual(requests, [], name);
    assert.equal(fs.readFileSync(file, 'utf8'), before, name);
  }
});
