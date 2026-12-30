// Cases for `tick.mjs` — `decide`, `record`, `status` and `forget`, each run as the real CLI in a child process against a throwaway git repository.
//
// Every case pins the six things the tool reads from outside the repo: `BM_TICK_HOME` and `BM_ORCH_HOME` (temp dirs, so nothing here touches a real
// `~/.backlog-manager`), `BM_TICK_FILE` (a path inside the fixture that does not exist unless a case writes it — the harness spreads `process.env`, so an
// unpinned case would read the developer's real `tick.json` and halt or not halt by what that machine happens to hold), `BM_API_PORT` (a local fake of the
// five routes the tool calls, or a port nothing listens on for "stack down"), `HOME` (an empty dir: a tick reads which Claude account it runs on from the login
// there, and that decides which hold file stops it), and `PATH`, with a temp dir holding a fake `gh` in front of the real one — a
// test must never ask GitHub how many PRs a scratch repo has.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentHash } from './tick-state.mjs';

const SCRIPT = fileURLToPath(new URL('./tick.mjs', import.meta.url));
const MIN = 60_000;

// --- harness -------------------------------------------------------------

function git(cwd, ...args) {
  const identity = ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false'];
  const r = spawnSync('git', ['-C', cwd, ...identity, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function commitAll(root, message = 'items') {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', message);
}

/** A temp base holding the project (a git repo on `main` with a committed `backlog/`), the two homes and the fake-`gh` dir. */
function project(t, { tracker = false, backlog = true } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-tick-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  if (backlog) {
    fs.mkdirSync(path.join(root, 'backlog'));
    fs.writeFileSync(path.join(root, 'backlog', 'README.md'), 'the store\n');
  }
  if (tracker) fs.writeFileSync(path.join(root, 'backlog', 'source.json'), '{ "kind": "github", "repo": "futin/x" }\n');
  commitAll(root, 'init');
  const fx = { base, root, tickHome: path.join(base, 'tick'), orchHome: path.join(base, 'orch'), ghDir: path.join(base, 'bin') };
  fx.lockDir = path.join(fx.tickHome, encodeURIComponent(root));
  fx.lockFile = path.join(fx.lockDir, 'lock');
  fx.stateFile = path.join(fx.lockDir, 'state.json');
  fx.tickFile = path.join(base, 'tick.json');
  fx.userHome = path.join(base, 'user');
  fs.mkdirSync(fx.userHome);
  fs.mkdirSync(fx.ghDir);
  setGh(fx, []);
  return fx;
}

/** The fake `gh`: prints `list` as JSON (a string as it stands), or exits 1 when `list` is `'fail'`. */
function setGh(fx, list) {
  const script = path.join(fx.ghDir, 'gh');
  if (list === 'fail') {
    fs.writeFileSync(script, '#!/bin/sh\necho "gh: not logged in" >&2\nexit 1\n');
  } else {
    const data = path.join(fx.ghDir, 'gh.json');
    fs.writeFileSync(data, typeof list === 'string' ? list : JSON.stringify(list));
    fs.writeFileSync(script, `#!/bin/sh\ncat '${data}'\n`);
  }
  fs.chmodSync(script, 0o755);
}

const BUG_READY = '## Symptom\n\nx\n\n## Cause\n\na real cause\n\n## Fix\n\nthe real fix\n';
const BUG_RAW = '## Symptom\n\nx\n\n## Cause\n\nunknown\n\n## Fix\n\nunknown\n';
const TASK_READY = '## Goal\n\ng\n\n## Plan\n\nDo the work.\n';
const TASK_RAW = '## Goal\n\ng\n\n## Plan\n\n## Done when\n';
const ANY_BODY = '## What\n\nclean it up\n';
const SECTION = { bug: 'bugs', task: 'tasks', ref: 'refactors', idea: 'ideas' };

/** Writes `backlog/<section>/open/<id>-thing.md` in `tree` (the main checkout by default). Returns its path. */
function item(fx, id, body, fields = {}, tree = fx.root) {
  const dir = path.join(tree, 'backlog', SECTION[id.split('-')[0]], 'open');
  fs.mkdirSync(dir, { recursive: true });
  const fm = ['---', `title: ${id}`, 'created: 2026-10-01', ...Object.entries(fields).map(([k, v]) => `${k}: ${v}`), '---'].join('\n');
  const file = path.join(dir, `${id}-thing.md`);
  fs.writeFileSync(file, `${fm}\n${body}`);
  return file;
}

const rel = (fx, file) => path.relative(fx.root, file);

function tick(fx, args, { port, cwd = fx.root, env = {} } = {}) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [SCRIPT, ...args], {
      cwd,
      env: {
        ...process.env,
        BM_TICK_HOME: fx.tickHome,
        BM_ORCH_HOME: fx.orchHome,
        BM_TICK_FILE: fx.tickFile,
        HOME: fx.userHome,
        // An empty value reads as unset, and unlike `undefined` it needs no filtering out of the spread above.
        CLAUDE_CONFIG_DIR: '',
        BM_API_PORT: String(port ?? DEAD_PORT),
        PATH: `${fx.ghDir}${path.delimiter}${process.env.PATH}`,
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d));
    proc.stderr.on('data', (d) => (stderr += d));
    proc.on('close', (status) => {
      let v = null;
      try {
        v = JSON.parse(stdout);
      } catch {
        v = null;
      }
      resolve({ status, stdout, stderr, v });
    });
  });
}

/** `decide` that must answer one verdict line, exit 0. */
async function decide(fx, args = [], opts = {}) {
  const r = await tick(fx, ['decide', ...args], opts);
  assert.equal(r.status, 0, `decide exited ${r.status}: ${r.stderr}`);
  assert.equal(r.stdout.trim().split('\n').length, 1, `one line expected: ${r.stdout}`);
  assert.ok(r.v, `not JSON: ${r.stdout}`);
  return r.v;
}

// The fake API, shaped after orchestrate-test-lib.mjs's: a route is a fixed `{ status?, body }` or a function of the request URL returning one; a string body is
// served `text/plain`, as the real `/api/items/body` serves Markdown. A function route also gets `{ method, body }` — the request body parsed as JSON when it
// is JSON — so a case can record what a POST sent (#835's tick-outcome comment).
async function withApi(routes, fn) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const answer = routes[url.pathname];
      let sent = raw;
      try {
        sent = raw === '' ? null : JSON.parse(raw);
      } catch {
        sent = raw;
      }
      const resolved = typeof answer === 'function' ? answer(url, { method: req.method, body: sent }) : answer;
      if (resolved === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `no fake route for ${url.pathname}` }));
        return;
      }
      const payload = resolved.body;
      res.writeHead(resolved.status ?? 200, { 'content-type': typeof payload === 'string' ? 'text/plain; charset=utf-8' : 'application/json' });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload ?? null));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function closedPort() {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const DEAD_PORT = await closedPort();

const NO_RUNS = { runs: [], starting: [], remote: [] };

/** One issue as `GET /api/items` returns it — only the fields the tick reads. */
function apiItem(fx, number, over = {}) {
  const urn = `gh:futin/x#${number}`;
  const base = { id: `#${number}`, title: `issue ${number}`, section: 'bugs', status: 'open', projectPath: fx.root, groomed: true, path: urn };
  return { ...base, source: 'github', ...over };
}

/** This project's row as `GET /api/trackers` returns it — only the fields the tick reads — polled and healthy, so every case not about the poller gets past
 *  the not-polled guard (#332). */
const trackerRow = (fx, over = {}) => ({ name: 'x', path: fx.root, source: 'github', repo: 'futin/x', polledAt: ago(MIN), access: 'ok', detail: null, ...over });

function trackerRoutes(fx, items, { bodies = {}, runs = NO_RUNS, trackers = [trackerRow(fx)] } = {}) {
  return {
    '/api/health': { body: { status: 'ok' } },
    '/api/items': { body: { items, errors: [] } },
    '/api/trackers': { body: { platforms: [], projects: trackers } },
    '/api/items/body': (url) => {
      const p = url.searchParams.get('path');
      return { body: bodies[p] ?? `## Body\n\nof ${p}\n` };
    },
    '/api/orchestrator/runs': { body: runs },
  };
}

function writeLockFile(fx, lock) {
  fs.mkdirSync(fx.lockDir, { recursive: true });
  fs.writeFileSync(fx.lockFile, typeof lock === 'string' ? lock : JSON.stringify(lock));
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
// The caps a verdict carries once step 3b has read `tick.json` (absent here, so the defaults) but before anything was counted…
const CAPS = { openPrs: null, maxPrs: 2, planReview: null, maxPlans: 3 };
// …and before 3b: an unflagged cap is not resolved yet, because the setting it falls back to has not been read (#378).
const UNRESOLVED = { openPrs: null, maxPrs: null, planReview: null, maxPlans: null };

// --- not a project -------------------------------------------------------

test('not a git repository, not a main checkout, no backlog store', async (t) => {
  const fx = project(t);
  const plain = path.join(fx.base, 'plain');
  fs.mkdirSync(plain);
  assert.deepEqual(await decide(fx, [], { cwd: plain }), { verdict: 'idle', reason: 'not a git repository', root: null, caps: UNRESOLVED, dryRun: false });

  git(fx.root, 'worktree', 'add', '-q', path.join(fx.base, 'linked'), '-b', 'linked');
  assert.equal((await decide(fx, [], { cwd: path.join(fx.base, 'linked') })).reason, 'not a main checkout');

  const bare = project(t, { backlog: false });
  assert.equal((await decide(bare)).reason, 'no backlog store');

  fs.writeFileSync(path.join(fx.root, 'backlog', 'source.json'), '{ "kind": "github", "repo": "not a repo" }\n');
  assert.equal((await decide(fx)).reason, 'unsupported backlog source');
});

test('a subdirectory of the project resolves to the project root', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  const v = await decide(fx, ['--dry-run'], { cwd: path.join(fx.root, 'backlog') });
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, 'bug-1');
});

test('tracker project with the stack down is idle before any lock', async (t) => {
  const fx = project(t, { tracker: true });
  writeLockFile(fx, { host: 'h', verdict: { kind: 'groom', id: '#3' }, base: 'main', at: ago(10 * 60 * MIN) });
  assert.deepEqual(await decide(fx), { verdict: 'idle', reason: 'stack down', root: fx.root, caps: UNRESOLVED, dryRun: false });
  // the stale lock was not even looked at
  assert.ok(fs.existsSync(fx.lockFile));
  fs.rmSync(fx.lockFile);
  await decide(fx);
  assert.equal(fs.existsSync(fx.lockFile), false);
});

// #332: right after a server restart the tracker cache is empty until its first sync, and `/api/items` simply lists no rows for the project. Every one of
// these is `idle` — nothing locked, nothing recorded — and only the reason says why, so a false "nothing to do" never reaches Runs › Ticks again.
test('tracker: a repo the poller has not read yet is idle, never nothing to do', async (t) => {
  const fx = project(t, { tracker: true });
  const items = [apiItem(fx, 12)];
  const run = (opts) => withApi(trackerRoutes(fx, items, opts), (port) => decide(fx, [], { port }));

  let v = await run({ trackers: [trackerRow(fx, { path: `${fx.root}-other` })] });
  assert.deepEqual(v, { verdict: 'idle', reason: 'tracker not polled yet: futin/x', root: fx.root, caps: CAPS, dryRun: false });
  assert.equal(fs.existsSync(fx.lockFile), false);

  v = await run({ trackers: [trackerRow(fx, { polledAt: null })] });
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'tracker not polled yet: futin/x');
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('tracker: a repo the poller cannot read says why, with its detail or its name', async (t) => {
  const fx = project(t, { tracker: true });
  const items = [apiItem(fx, 12)];
  const run = (row) => withApi(trackerRoutes(fx, items, { trackers: [trackerRow(fx, row)] }), (port) => decide(fx, [], { port }));

  const detail = 'rate limit reached — resets 2026-10-22T17:00:00.000Z';
  let v = await run({ access: 'rate-limited', detail });
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, `tracker rate-limited: ${detail}`);
  // A first sync that failed leaves `polledAt` null too; the access reason is the more useful of the two and wins.
  v = await run({ access: 'forbidden', polledAt: null });
  assert.equal(v.reason, 'tracker forbidden: futin/x');
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('tracker: a polled cache holding no row for this project is named, a done row proves it filled', async (t) => {
  const fx = project(t, { tracker: true });
  const polledAt = '2026-10-22T15:58:16.000Z';
  const trackers = [trackerRow(fx, { polledAt })];
  const run = (list) => withApi(trackerRoutes(fx, list, { trackers }), (port) => decide(fx, [], { port }));

  let v = await run([apiItem(fx, 12, { projectPath: `${fx.root}-other` })]);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, `tracker cache holds no items for futin/x (polled ${polledAt})`);
  assert.equal(fs.existsSync(fx.lockFile), false);

  v = await run([apiItem(fx, 12, { status: 'done' })]);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'nothing to do: no ready bug or task; no ungroomed bug or refactor');
});

test('tracker: /api/trackers refusing is the stack going away, as for the other two reads', async (t) => {
  const fx = project(t, { tracker: true });
  for (const route of ['/api/trackers', '/api/orchestrator/runs', '/api/items']) {
    const routes = { ...trackerRoutes(fx, [apiItem(fx, 12)]), [route]: { status: 500, body: { error: 'boom' } } };
    const v = await withApi(routes, (port) => decide(fx, [], { port }));
    assert.equal(v.verdict, 'idle', route);
    assert.equal(v.reason, 'stack down', route);
    assert.equal(fs.existsSync(fx.lockFile), false, route);
  }
});

test('files project decides with the stack down', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  const v = await decide(fx);
  assert.deepEqual(v, {
    verdict: 'execute',
    reason: 'execute bug-1',
    id: 'bug-1',
    skill: 'backlog-execute',
    args: 'bug-1 --finish pr [backlog-tick]',
    lowRiskAutoMerge: false,
    root: fx.root,
    caps: { openPrs: 0, maxPrs: 2, planReview: 0, maxPlans: 3 },
    dryRun: false,
  });
  const lock = readJson(fx.lockFile);
  assert.deepEqual(lock.verdict, { kind: 'execute', id: 'bug-1' });
  assert.equal(lock.base, git(fx.root, 'rev-parse', 'main').trim());
  assert.equal(lock.host, os.hostname());
});

test('record, status and forget outside a project are a tool failure, exit 2', async (t) => {
  const fx = project(t);
  const plain = path.join(fx.base, 'plain');
  fs.mkdirSync(plain);
  for (const args of [['record', 'bug-1', 'ok', '--kind', 'groom'], ['status'], ['forget', 'bug-1']]) {
    const r = await tick(fx, args, { cwd: plain });
    assert.equal(r.status, 2, `${args[0]} → ${r.status}: ${r.stderr}`);
    assert.equal(r.stderr, "tick.mjs: not a git repository — run this from the project's main checkout\n");
    assert.equal(r.stdout, '');
  }
});

test('bad flags are a usage error, exit 1', async (t) => {
  const fx = project(t);
  const bad = [['--max-prs', '-1'], ['--max-prs', '1.5'], ['--max-plans', 'x'], ['--max-prs'], ['--bogus'], ['--lock-ttl', '0'], ['extra'], ['--base', '-x']];
  for (const args of bad) {
    const r = await tick(fx, ['decide', ...args]);
    assert.equal(r.status, 1, `${args.join(' ')} → ${r.status}`);
    assert.match(r.stderr, /usage/i);
    assert.equal(r.stdout, '');
  }
  assert.equal((await tick(fx, ['nope'])).status, 1);
  assert.equal(fs.existsSync(fx.lockDir), false);
});

// --- the lock ------------------------------------------------------------

test('fresh lock → busy another tick', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  const lock = { host: 'h', verdict: { kind: 'execute', id: 'bug-9' }, base: 'main', at: ago(MIN) };
  writeLockFile(fx, lock);
  assert.deepEqual(await decide(fx), { verdict: 'busy', reason: 'another tick', root: fx.root, caps: UNRESOLVED, dryRun: false });
  assert.deepEqual(readJson(fx.lockFile), lock);
});

test('idle and busy verdicts leave no lock', async (t) => {
  const fx = project(t);
  assert.equal((await decide(fx)).verdict, 'idle');
  assert.equal(fs.existsSync(fx.lockFile), false);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'bug-2', BUG_READY, { started: '2026-10-22T10:00:00Z' });
  commitAll(fx.root);
  assert.equal((await decide(fx)).verdict, 'busy');
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('dry-run leaves no lock', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'execute');
  assert.equal(v.dryRun, true);
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('two decides racing for one lock', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  const [a, b] = await Promise.all([tick(fx, ['decide']), tick(fx, ['decide'])]);
  const verdicts = [a.v, b.v].sort((x, y) => x.verdict.localeCompare(y.verdict));
  assert.equal(verdicts[0].verdict, 'busy');
  assert.equal(verdicts[0].reason, 'another tick');
  assert.equal(verdicts[1].verdict, 'execute');
  assert.equal(verdicts[1].id, 'bug-1');
  // the winner's lock, and the caps it counted (`last-decide.json`); the loser wrote nothing
  assert.deepEqual(fs.readdirSync(fx.lockDir).sort(), ['last-decide.json', 'lock']);
  assert.equal(readJson(path.join(fx.lockDir, 'last-decide.json')).verdict, 'execute');
});

// --- busy ----------------------------------------------------------------

function writeRun(fx, run) {
  const dir = path.join(fx.orchHome, encodeURIComponent(fx.root));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.json'), typeof run === 'string' ? run : JSON.stringify(run));
}

test('an orchestrator run file running or paused is busy; done is not', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  writeRun(fx, { status: 'running', project: fx.root });
  assert.deepEqual(await decide(fx), { verdict: 'busy', reason: 'orchestrator run running', root: fx.root, caps: CAPS, dryRun: false });
  writeRun(fx, { status: 'paused', project: fx.root });
  assert.equal((await decide(fx)).reason, 'orchestrator run paused');
  writeRun(fx, { status: 'done', project: fx.root });
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'execute');
  // a run file that cannot be read is a live run until proven otherwise
  writeRun(fx, '{ half');
  assert.equal((await decide(fx)).reason, 'orchestrator run file unreadable');
});

test('a starting entry for this root is busy', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  const routes = { '/api/orchestrator/runs': { body: { ...NO_RUNS, starting: [{ project: fx.root, requestedAt: ago(MIN) }] } } };
  const v = await withApi(routes, (port) => decide(fx, [], { port }));
  assert.equal(v.verdict, 'busy');
  assert.equal(v.reason, 'orchestrator run starting');
  // another project's starting entry is not this one's
  const other = { '/api/orchestrator/runs': { body: { ...NO_RUNS, starting: [{ project: `${fx.root}-other`, requestedAt: ago(MIN) }] } } };
  assert.equal((await withApi(other, (port) => decide(fx, ['--dry-run'], { port }))).verdict, 'execute');
});

test('tracker: a fresh remote run on this repo is busy, a stale one is not', async (t) => {
  const fx = project(t, { tracker: true });
  const remote = (fresh) => ({ status: 'running', fresh, remote: true, repo: 'futin/x', project: fx.root, queue: [] });
  const items = [apiItem(fx, 12)];
  let v = await withApi(trackerRoutes(fx, items, { runs: { ...NO_RUNS, remote: [remote(true)] } }), (port) => decide(fx, [], { port }));
  assert.equal(v.verdict, 'busy');
  assert.equal(v.reason, 'remote run');
  v = await withApi(trackerRoutes(fx, items, { runs: { ...NO_RUNS, remote: [remote(false)] } }), (port) => decide(fx, ['--dry-run'], { port }));
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, '#12');
  assert.equal(v.args, '#12 --finish pr [backlog-tick]');
  // a paused run still holds its items, and another repo's live run is no business of this project's
  const paused = { ...remote(false), status: 'paused', updatedAt: ago(MIN) };
  v = await withApi(trackerRoutes(fx, items, { runs: { ...NO_RUNS, remote: [paused] } }), (port) => decide(fx, ['--dry-run'], { port }));
  assert.equal(v.verdict, 'busy');
  assert.equal(v.reason, 'remote run');
  const elsewhere = [{ ...remote(true), repo: 'futin/other' }, { ...paused, repo: 'futin/other' }];
  v = await withApi(trackerRoutes(fx, items, { runs: { ...NO_RUNS, remote: elsewhere } }), (port) => decide(fx, ['--dry-run'], { port }));
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, '#12');
});

// #878: the server reports every finished status, `paused` included, as `fresh: false`, so the shape here is the one it sends.
test('tracker: a remote run paused inside the staleness window is busy, an older one or a finished one is not', async (t) => {
  const fx = project(t, { tracker: true });
  const items = [apiItem(fx, 12)];
  const remote = (over) => ({ status: 'paused', fresh: false, updatedAt: ago(MIN), remote: true, repo: 'futin/x', project: fx.root, queue: [], ...over });
  const run = (over, args = ['--dry-run']) =>
    withApi(trackerRoutes(fx, items, { runs: { ...NO_RUNS, remote: [remote(over)] } }), (port) => decide(fx, args, { port }));
  const v = await run({}, []);
  assert.equal(v.verdict, 'busy');
  assert.equal(v.reason, 'remote run');
  assert.equal((await run({ updatedAt: ago(14 * MIN) })).verdict, 'busy');
  const free = [
    { updatedAt: ago(16 * MIN) },
    { updatedAt: undefined },
    { repo: 'futin/other' },
    { status: 'done' },
    { status: 'aborted' },
    // a `running` run is still the server's verdict, however recent its last stamp
    { status: 'running' },
  ];
  for (const over of free) assert.equal((await run(over)).verdict, 'execute', JSON.stringify(over));
});

test('files: a started marker in the main checkout is busy', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'bug-2', BUG_RAW, { started: '2026-10-22T10:00:00Z' });
  commitAll(fx.root);
  assert.deepEqual(await decide(fx), { verdict: 'busy', reason: 'started marker on bug-2', root: fx.root, caps: CAPS, dryRun: false });
});

test('files: a started marker in a linked worktree is busy and names the tree', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'bug-2', BUG_RAW);
  commitAll(fx.root);
  const other = path.join(fx.base, 'other');
  git(fx.root, 'worktree', 'add', '-q', other, '-b', 'other');
  item(fx, 'bug-2', BUG_RAW, { started: '2026-10-22T10:00:00Z' }, other);
  assert.equal((await decide(fx)).reason, `started marker on bug-2 in ${other}`);
});

test('files: the orchestrator, execute and groom trees under .worktrees are skipped, any other tree there is not', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'bug-2', BUG_READY);
  commitAll(fx.root);
  const trees = path.join(fx.root, '.worktrees');
  for (const name of ['execute-bug-2', 'groom-bug-2', 'bug-2']) {
    const tree = path.join(trees, name);
    git(fx.root, 'worktree', 'add', '-q', tree, '-b', `b-${name}`);
    item(fx, 'bug-2', BUG_READY, { started: '2026-10-22T10:00:00Z', phase: 'execute' }, tree);
    const v = await decide(fx, ['--dry-run']);
    assert.equal(v.verdict, 'execute', `${name}: ${v.reason}`);
    git(fx.root, 'worktree', 'remove', '--force', tree);
  }
  const tree = path.join(trees, 'other');
  git(fx.root, 'worktree', 'add', '-q', tree, '-b', 'b-other');
  item(fx, 'bug-2', BUG_READY, { started: '2026-10-22T10:00:00Z' }, tree);
  assert.equal((await decide(fx)).reason, `started marker on bug-2 in ${tree}`);
});

test('tracker: a live claim is busy, a stale one is not', async (t) => {
  const fx = project(t, { tracker: true });
  const claimed = (heartbeatAgo) => [apiItem(fx, 4, { section: 'tasks', holder: { session: 's', heartbeat: ago(heartbeatAgo) } }), apiItem(fx, 12)];
  let v = await withApi(trackerRoutes(fx, claimed(5 * MIN)), (port) => decide(fx, [], { port }));
  assert.equal(v.verdict, 'busy');
  assert.equal(v.reason, 'live claim on #4');
  v = await withApi(trackerRoutes(fx, claimed(20 * MIN)), (port) => decide(fx, ['--dry-run'], { port }));
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, '#12');
});

// Between two items a grooming session holds no claim, so its queue is all that says the project is not idle. `dispatched` changes nothing here: the board's
// own group is as much in the pipeline as another machine's, and this tool cannot see the server's groups.
test('tracker: an open item in a groom queue is busy, whoever started that groom', async (t) => {
  const fx = project(t, { tracker: true });
  const rows = (over, ...more) => [apiItem(fx, 4, { groomed: false, ...over }), apiItem(fx, 12), ...more];
  for (const queuedGroom of [{ session: 's' }, { session: 's', dispatched: true }]) {
    const v = await withApi(trackerRoutes(fx, rows({ queuedGroom })), (port) => decide(fx, ['--dry-run'], { port }));
    assert.equal(v.verdict, 'busy');
    assert.equal(v.reason, 'groom queue on #4');
  }
  // The claim names where the work is now, so it is said first, wherever its row stands.
  const held = apiItem(fx, 5, { holder: { session: 's', heartbeat: ago(5 * MIN) } });
  let v = await withApi(trackerRoutes(fx, rows({ queuedGroom: { session: 's' } }, held)), (port) => decide(fx, ['--dry-run'], { port }));
  assert.equal(v.reason, 'live claim on #5');
  for (const over of [{ status: 'done', queuedGroom: { session: 's' } }, {}]) {
    v = await withApi(trackerRoutes(fx, rows(over)), (port) => decide(fx, ['--dry-run'], { port }));
    assert.equal(v.verdict, 'execute');
    assert.equal(v.id, '#12');
  }
});

// --- execute candidate ---------------------------------------------------

test('runner-fix item is picked first', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'task-1', TASK_READY, { 'runner-fix': 'true' });
  commitAll(fx.root);
  assert.equal((await decide(fx, ['--dry-run'])).id, 'task-1');
});

test('uncommitted approval is not an approval', async (t) => {
  const fx = project(t);
  const file = item(fx, 'bug-1', BUG_READY, { 'plan-review': 'true' });
  commitAll(fx.root);
  // the approval: the line deleted, in the working tree only
  item(fx, 'bug-1', BUG_READY);
  assert.notEqual(fs.readFileSync(file, 'utf8'), git(fx.root, 'show', `main:${rel(fx, file)}`));
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'nothing to do: no ready bug or task; no ungroomed bug or refactor');
});

test('uncommitted item is not a candidate', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'idle');
});

// Review fix I1: candidates are LISTED off the working tree's `open/` and only READ at `<base>` — the shape of orchestrate.mjs's `listOpenItems`. A ready
// bug rejected or archived on disk but not yet committed is still open at `<base>`, and a listing taken there would execute what was just decided against.
test('a committed ready bug moved out of open/ in the working tree only is not a candidate', async (t) => {
  for (const dest of [['out-of-scope'], ['bugs', 'done']]) {
    const fx = project(t);
    const file = item(fx, 'bug-1', BUG_READY);
    commitAll(fx.root);
    const dir = path.join(fx.root, 'backlog', ...dest);
    fs.mkdirSync(dir, { recursive: true });
    fs.renameSync(file, path.join(dir, path.basename(file)));
    const v = await decide(fx, ['--dry-run']);
    assert.equal(v.verdict, 'idle', dest.join('/'));
    assert.equal(v.reason, 'nothing to do: no ready bug or task; no ungroomed bug or refactor');
  }
});

test('existing execute branch or worktree skips the item', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'bug-2', BUG_READY);
  commitAll(fx.root);
  git(fx.root, 'branch', 'execute/bug-1');
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-2');
  git(fx.root, 'branch', '-D', 'execute/bug-1');
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-1');
  fs.mkdirSync(path.join(fx.root, '.worktrees', 'execute-bug-1'), { recursive: true });
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-2');
});

test('files: a groom/<id> branch or a .worktrees/groom-<id> tree takes the item out of the groom candidates', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_RAW);
  item(fx, 'bug-2', BUG_RAW);
  commitAll(fx.root);
  git(fx.root, 'branch', 'groom/bug-1');
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-2');
  git(fx.root, 'branch', '-D', 'groom/bug-1');
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-1');
  fs.mkdirSync(path.join(fx.root, '.worktrees', 'groom-bug-1'), { recursive: true });
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-2');
});

test('tracker: in-review, plan-review and an execute/<n> branch skip the issue', async (t) => {
  const fx = project(t, { tracker: true });
  const items = (over) => [apiItem(fx, 12, over), apiItem(fx, 13, { section: 'tasks' })];
  const pick = (list) => withApi(trackerRoutes(fx, list), (port) => decide(fx, ['--dry-run'], { port }));
  assert.equal((await pick(items({}))).id, '#12');
  assert.equal((await pick(items({ inReview: true }))).id, '#13');
  assert.equal((await pick(items({ planReview: true }))).id, '#13');
  assert.equal((await pick(items({ groomed: false }))).id, '#13');
  // another project's issue is never this one's
  assert.equal((await pick(items({ projectPath: `${fx.root}-other` }))).id, '#13');
  git(fx.root, 'branch', 'execute/#12');
  assert.equal((await pick(items({}))).id, '#12');
  git(fx.root, 'branch', 'execute/12');
  assert.equal((await pick(items({}))).id, '#13');
  git(fx.root, 'branch', '-D', 'execute/12');
  fs.mkdirSync(path.join(fx.root, '.worktrees', 'execute-12'), { recursive: true });
  assert.equal((await pick(items({}))).id, '#13');
});

// #341: an outsider-filed issue no trusted groom has pinned arrives `unvetted: true`. Groomed or not, its plan is a stranger's text, so the tick never
// executes it — and since it reads groomed, it is no groom candidate either: with nothing else open the tick has no unit at all.
test('tracker: an unvetted groomed bug is never the execute pick, and a trusted one beside it is', async (t) => {
  const fx = project(t, { tracker: true });
  const pick = (list) => withApi(trackerRoutes(fx, list), (port) => decide(fx, ['--dry-run'], { port }));
  const alone = await pick([apiItem(fx, 12, { unvetted: true })]);
  assert.notEqual(alone.verdict, 'execute');
  assert.equal(alone.verdict, 'idle');
  const beside = await pick([apiItem(fx, 12, { unvetted: true }), apiItem(fx, 13)]);
  assert.equal(beside.verdict, 'execute');
  assert.equal(beside.id, '#13');
});

// An item a run stopped for a person stays out of every tick until that person clears the hold, whatever its plan says. The hold refuses an execute only: an
// ungroomed item that carries one is still a groom candidate, because a new plan is one way to answer what the run stopped on.
test('tracker: a held groomed bug is never the execute pick, and a held ungroomed one is still groomed', async (t) => {
  const fx = project(t, { tracker: true });
  const hold = { kind: 'needs-answers', at: '2026-12-20T09:05:00.000Z', commentId: 100, run: 'run-20261220-090000' };
  const pick = (list) => withApi(trackerRoutes(fx, list), (port) => decide(fx, ['--dry-run'], { port }));

  const beside = await pick([apiItem(fx, 12, { hold }), apiItem(fx, 13)]);
  assert.equal(beside.verdict, 'execute');
  assert.equal(beside.id, '#13');

  const alone = await pick([apiItem(fx, 12, { hold })]);
  assert.equal(alone.verdict, 'idle');
  assert.equal(alone.reason, 'nothing to do: no ready bug or task; no ungroomed bug or refactor');

  // A server that has not read the comments since it started cannot say which items are held, so none of them is a pick either.
  const unread = await pick([apiItem(fx, 12, { commentsUnread: true })]);
  assert.equal(unread.verdict, 'idle');
  assert.equal(unread.reason, 'nothing to do: no ready bug or task; no ungroomed bug or refactor');

  const raw = await pick([apiItem(fx, 12, { hold, groomed: false })]);
  assert.equal(raw.verdict, 'groom');
  assert.equal(raw.id, '#12');

  // Nor which items somebody is working on right now, so a groom waits as well, for that one item and for no other.
  const blind = apiItem(fx, 12, { groomed: false, commentsUnread: true });
  const unreadRaw = await pick([blind]);
  assert.equal(unreadRaw.verdict, 'idle');
  assert.equal(unreadRaw.reason, 'nothing to do: no ready bug or task; no ungroomed bug or refactor');
  const nextRaw = await pick([blind, apiItem(fx, 13, { groomed: false })]);
  assert.deepEqual([nextRaw.verdict, nextRaw.id], ['groom', '#13']);
});

test('tracker: a groom/<n> branch or .worktrees/groom-<n> tree skips the issue for groom', async (t) => {
  const fx = project(t, { tracker: true });
  const items = [apiItem(fx, 12, { groomed: false }), apiItem(fx, 13, { section: 'refactors', groomed: null })];
  const pick = () => withApi(trackerRoutes(fx, items), (port) => decide(fx, ['--dry-run'], { port }));
  assert.equal((await pick()).id, '#12');
  git(fx.root, 'branch', 'groom/#12');
  assert.equal((await pick()).id, '#12');
  git(fx.root, 'branch', 'groom/12');
  assert.equal((await pick()).id, '#13');
  git(fx.root, 'branch', '-D', 'groom/12');
  fs.mkdirSync(path.join(fx.root, '.worktrees', 'groom-12'), { recursive: true });
  assert.equal((await pick()).id, '#13');
});

test('failed record with the same hash skips; an edited item is eligible again', async (t) => {
  const fx = project(t);
  const file = item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  assert.equal((await decide(fx)).id, 'bug-1');
  assert.equal((await tick(fx, ['record', 'bug-1', 'failed', '--kind', 'execute', '--reason', 'tests red'])).status, 0);
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'idle');
  // a bookkeeping stamp is not an edit
  item(fx, 'bug-1', BUG_READY, { updated: '2026-10-22T11:00:00Z' });
  commitAll(fx.root);
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'idle');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('the real fix', 'the better fix'));
  // edited in the working tree only: execute reads <base>, so still skipped
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'idle');
  commitAll(fx.root);
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-1');
});

// A groom judged failed — most often a plan that read back without the `plan-review` mark — keeps the item off the EXECUTE queue too while the bytes are
// unchanged: that plan is one nobody reviewed, and executing it is the thing the mark exists to stop. A person who has reviewed it runs `forget`.
test('a failed groom with the same hash keeps the item off the execute queue until forget', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  assert.equal((await tick(fx, ['record', 'bug-1', 'failed', '--kind', 'groom', '--reason', 'no mark'])).status, 0);
  // the premise: the groom's hash (working tree) is the execute's hash (`<base>` blob)
  assert.equal(readJson(fx.stateFile).items['bug-1'].hash, contentHash(git(fx.root, 'show', 'main:backlog/bugs/open/bug-1-thing.md')));
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'idle');
  assert.equal((await tick(fx, ['forget', 'bug-1'])).status, 0);
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-1');
});

test('tracker: a failed groom with the same hash keeps the issue off the execute queue', async (t) => {
  const fx = project(t, { tracker: true });
  const body = '## Cause\n\nc\n\n## Fix\n\nf\n';
  fs.mkdirSync(fx.lockDir, { recursive: true });
  const rec = { outcome: 'failed', kind: 'groom', reason: 'no mark', at: ago(MIN), hash: contentHash(body) };
  fs.writeFileSync(fx.stateFile, JSON.stringify({ items: { '#12': rec }, recent: [] }));
  const routes = trackerRoutes(fx, [apiItem(fx, 12)], { bodies: { 'gh:futin/x#12': body } });
  assert.equal((await withApi(routes, (port) => decide(fx, ['--dry-run'], { port }))).verdict, 'idle');
  // an edited body is a new situation
  const edited = trackerRoutes(fx, [apiItem(fx, 12)], { bodies: { 'gh:futin/x#12': body + 'more\n' } });
  assert.equal((await withApi(edited, (port) => decide(fx, ['--dry-run'], { port }))).id, '#12');
});

/** main has bug-1 as `mainBody`, develop as `developBody`; the checkout is left on main. */
function twoBases(fx, mainBody, developBody) {
  item(fx, 'bug-1', mainBody);
  commitAll(fx.root);
  git(fx.root, 'checkout', '-q', '-b', 'develop');
  item(fx, 'bug-1', developBody);
  commitAll(fx.root, 'develop');
  git(fx.root, 'checkout', '-q', 'main');
}

test('--base develop reads the candidate from develop and passes the base on', async (t) => {
  const fx = project(t);
  twoBases(fx, BUG_RAW, BUG_READY);
  const v = await decide(fx, ['--base', 'develop', '--dry-run']);
  assert.equal(v.verdict, 'execute');
  assert.equal(v.args, 'bug-1 --finish pr --base develop [backlog-tick]');
  // without it, main's ungroomed copy is what execute would see — and the working tree's makes it a groom
  const plain = await decide(fx, ['--dry-run']);
  assert.equal(plain.verdict, 'groom');
  assert.equal(plain.args, 'bug-1, plan the fix [backlog-tick]');
});

test('origin/HEAD names the default base when there is one', async (t) => {
  const fx = project(t);
  twoBases(fx, BUG_RAW, BUG_READY);
  git(fx.root, 'update-ref', 'refs/remotes/origin/develop', 'develop');
  git(fx.root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'execute');
  // the base was not given, so it is not passed on: execute resolves its own default
  assert.equal(v.args, 'bug-1 --finish pr [backlog-tick]');
});

// #886: a base that is not a local branch used to read as "no ready bug or task" on a files project, and hand out an execute that could only stop on a tracker.
const NO_BASE = (base) => `base ${base} is not a local branch — pass --base, or run git remote set-head origin -a`;

test('files: a base that is not a local branch is idle and names it, and --base with the real one executes', async (t) => {
  const fx = project(t);
  item(fx, 'task-1', TASK_READY);
  commitAll(fx.root);
  git(fx.root, 'branch', '-q', '-m', 'main', 'trunk');
  const v = await decide(fx);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, `nothing to do: ${NO_BASE('main')}; no ungroomed bug or refactor`);
  assert.equal(fs.existsSync(fx.lockFile), false);
  const right = await decide(fx, ['--base', 'trunk', '--dry-run']);
  assert.equal(right.verdict, 'execute');
  assert.equal(right.args, 'task-1 --finish pr --base trunk [backlog-tick]');
});

test('files: a base that is not a local branch still grooms, with the reason in its text', async (t) => {
  const fx = project(t);
  item(fx, 'task-1', TASK_READY);
  item(fx, 'bug-2', BUG_RAW);
  commitAll(fx.root);
  const v = await decide(fx, ['--base', 'nope', '--dry-run']);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.reason, `groom bug-2 (execute: ${NO_BASE('nope')})`);
});

test('tracker: a base that is not a local branch gives no execute, takes no lock and holds own-item grooms', async (t) => {
  const fx = project(t, { tracker: true });
  const ready = apiItem(fx, 12);
  const none = await decideTracker(fx, [ready], ['--base', 'nope']);
  assert.equal(none.verdict, 'idle');
  assert.equal(none.reason, `nothing to do: ${NO_BASE('nope')}; no ungroomed bug or refactor`);
  assert.equal(fs.existsSync(fx.lockFile), false);
  // An own item's plan carries no mark, so with execute blocked nothing would bound the pile; an outsider's is still groomed.
  const own = await decideTracker(fx, [ready, OWN_BUG(fx)], ['--base', 'nope', '--dry-run']);
  assert.equal(own.verdict, 'idle');
  assert.equal(own.reason, `nothing to do: ${NO_BASE('nope')}; own-item grooms wait while execute is capped`);
  const theirs = await decideTracker(fx, [ready, apiItem(fx, 5, { groomed: false })], ['--base', 'nope', '--dry-run']);
  assert.equal(theirs.verdict, 'groom');
  assert.equal(theirs.id, '#5');
});

test('record hashes at the lock\'s base', async (t) => {
  const fx = project(t);
  twoBases(fx, BUG_READY, BUG_READY.replace('the real fix', 'the develop fix'));
  assert.equal((await decide(fx, ['--base', 'develop'])).id, 'bug-1');
  const r = await tick(fx, ['record', 'bug-1', 'failed', '--kind', 'execute']);
  assert.equal(r.status, 0, r.stderr);
  const blob = git(fx.root, 'show', 'develop:backlog/bugs/open/bug-1-thing.md');
  assert.equal(readJson(fx.stateFile).items['bug-1'].hash, contentHash(blob));
  assert.equal((await decide(fx, ['--base', 'develop', '--dry-run'])).verdict, 'idle');
  // main's copy differs, so a decide against main is a different attempt
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-1');
});

// --- caps ----------------------------------------------------------------

test('open execute PRs cap execute, and groom still runs', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'bug-4', BUG_RAW);
  commitAll(fx.root);
  setGh(fx, [{ headRefName: 'execute/bug-7' }, { headRefName: 'execute/12' }, { headRefName: 'feature/x' }]);
  const capped = await decide(fx, ['--dry-run']);
  assert.equal(capped.verdict, 'groom');
  assert.equal(capped.id, 'bug-4');
  assert.deepEqual(capped.caps, { openPrs: 2, maxPrs: 2, planReview: 0, maxPlans: 3 });
  const open = await decide(fx, ['--dry-run', '--max-prs', '3']);
  assert.equal(open.verdict, 'execute');
  assert.equal(open.id, 'bug-1');
  assert.equal(open.caps.maxPrs, 3);
});

test('gh failure caps execute but not groom', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'bug-4', BUG_RAW);
  commitAll(fx.root);
  // beside the failed exit and the full page: a zero exit whose output is not JSON, or is JSON but not a list
  const full = Array.from({ length: 500 }, (_, n) => ({ headRefName: `feature/${n}` }));
  for (const list of ['fail', full, 'A new release of gh is available\n', { message: 'Bad credentials' }]) {
    setGh(fx, list);
    const v = await decide(fx, ['--dry-run']);
    assert.equal(v.verdict, 'groom');
    assert.equal(v.id, 'bug-4');
    assert.match(v.reason, /cannot count open PRs/);
    assert.equal(v.caps.openPrs, null);
  }
});

// #586: a `gh` that never answers. Before the fix `decide` waited on it without bound; now it is killed at the bound and reads as a count it cannot trust.
// node:test's timeout turns a regression into a red case rather than a hung suite.
test('a gh that hangs is killed at its bound and caps execute, as a failed one does', { timeout: 20_000 }, async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'bug-4', BUG_RAW);
  commitAll(fx.root);
  // `exec` so the timeout's SIGTERM reaches the sleep itself rather than only the shell around it.
  fs.writeFileSync(path.join(fx.ghDir, 'gh'), '#!/bin/sh\nexec sleep 60\n');
  fs.chmodSync(path.join(fx.ghDir, 'gh'), 0o755);
  process.env.BM_GH_TIMEOUT_MS = '300';
  t.after(() => delete process.env.BM_GH_TIMEOUT_MS);

  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.id, 'bug-4');
  assert.match(v.reason, /cannot count open PRs/);
  assert.equal(v.caps.openPrs, null);
});

// --- groom ---------------------------------------------------------------

test('ungroomed bug before refactor; a refactor alone is promoted', async (t) => {
  const fx = project(t);
  item(fx, 'ref-2', ANY_BODY);
  item(fx, 'bug-4', BUG_RAW);
  const v = await decide(fx);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.id, 'bug-4');
  assert.equal(v.skill, 'backlog-groom');
  assert.equal(v.args, 'bug-4, plan the fix [backlog-tick]');
  assert.deepEqual(readJson(fx.lockFile).verdict, { kind: 'groom', id: 'bug-4' });
  fs.rmSync(fx.lockFile);
  fs.rmSync(path.join(fx.root, 'backlog', 'bugs'), { recursive: true });
  const ref = await decide(fx, ['--dry-run']);
  assert.equal(ref.id, 'ref-2');
  assert.equal(ref.args, 'ref-2, promote it to a task [backlog-tick]');
});

// #494: a Fix that defers in words other than `unknown` ("Not decided — …") read as groomed, so the tick picked ixray #58 for EXECUTE and could never
// groom it. The widened sentinel makes it a groom candidate and never an execute one.
test('a bug whose Fix is "Not decided" is groomed, not executed', async (t) => {
  const fx = project(t);
  item(fx, 'bug-6', '## Symptom\n\nx\n\n## Cause\n\na real cause\n\n## Fix\n\nNot decided — this is a spec-level gap, not an implementation defect.\n');
  commitAll(fx.root);
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.id, 'bug-6');
});

test('ideas and ungroomed tasks are never groomed, nor a started or failed item', async (t) => {
  const fx = project(t);
  item(fx, 'idea-1', ANY_BODY);
  item(fx, 'task-3', TASK_RAW);
  commitAll(fx.root);
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'nothing to do: no ready bug or task; no ungroomed bug or refactor');
  // a failed groom with the same working-tree hash is skipped, and an edit makes it eligible again
  const file = item(fx, 'bug-4', BUG_RAW);
  assert.equal((await decide(fx)).id, 'bug-4');
  assert.equal((await tick(fx, ['record', 'bug-4', 'failed', '--kind', 'groom', '--reason', 'no cause'])).status, 0);
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'idle');
  fs.appendFileSync(file, '\nmore symptom\n');
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-4');
});

// #910: the tick used to read a CRLF file as having no frontmatter, so the mark vanished while the plan under it still read as groomed.
const rewrite = (file, fn) => fs.writeFileSync(file, fn(fs.readFileSync(file, 'utf8')));
const toCrlf = (text) => text.replace(/\n/g, '\r\n');

test('files: a CRLF task with plan-review is not executed, and counts as awaiting review', async (t) => {
  const fx = project(t);
  rewrite(item(fx, 'task-1', TASK_READY, { 'plan-review': 'true' }), toCrlf);
  commitAll(fx.root);
  const v = await decide(fx, ['--dry-run']);
  assert.notEqual(v.verdict, 'execute');
  assert.equal(v.caps.planReview, 1);
});

test('files: a CRLF task without the mark is executed', async (t) => {
  const fx = project(t);
  rewrite(item(fx, 'task-1', TASK_READY), toCrlf);
  commitAll(fx.root);
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, 'task-1');
  assert.equal(v.caps.planReview, 0);
});

// An opening nobody can read hides the marks under it, so such a file is no candidate for either kind of work, and counts as a plan nobody has approved.
test('files: a task or a bug whose frontmatter cannot be read is neither executed nor groomed', async (t) => {
  const fx = project(t);
  rewrite(item(fx, 'task-1', TASK_READY), (text) => `\uFEFF${text}`);
  rewrite(item(fx, 'bug-2', BUG_RAW), (text) => `\n${text}`);
  commitAll(fx.root);
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.caps.planReview, 2);
});

test('the plan-review count reads the working tree', async (t) => {
  const fx = project(t);
  item(fx, 'bug-4', BUG_RAW);
  commitAll(fx.root);
  for (const n of [5, 6, 7]) item(fx, `task-${n}`, TASK_READY, { 'plan-review': 'true' });
  const capped = await decide(fx, ['--dry-run']);
  assert.equal(capped.verdict, 'idle');
  assert.equal(capped.reason, 'nothing to do: no ready bug or task; 3 plans awaiting review (cap 3)');
  assert.equal(capped.caps.planReview, 3);
  const open = await decide(fx, ['--dry-run', '--max-plans', '4']);
  assert.equal(open.verdict, 'groom');
  assert.equal(open.id, 'bug-4');
});

test('nothing to do when both caps are full', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'bug-4', BUG_RAW);
  commitAll(fx.root);
  for (const n of [5, 6, 7]) item(fx, `task-${n}`, TASK_READY, { 'plan-review': 'yes' });
  setGh(fx, [{ headRefName: 'execute/bug-7' }, { headRefName: 'execute/bug-8' }]);
  const v = await decide(fx);
  assert.deepEqual(v, {
    verdict: 'idle',
    reason: 'nothing to do: 2 open execute PRs (cap 2); 3 plans awaiting review (cap 3)',
    root: fx.root,
    caps: { openPrs: 2, maxPrs: 2, planReview: 3, maxPlans: 3 },
    dryRun: false,
  });
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('tracker: groom counts planReview off the API and hashes the body', async (t) => {
  const fx = project(t, { tracker: true });
  const items = [
    apiItem(fx, 4, { groomed: false }),
    apiItem(fx, 2, { section: 'refactors', groomed: null }),
    apiItem(fx, 9, { section: 'tasks', planReview: true }),
  ];
  let v = await withApi(trackerRoutes(fx, items), (port) => decide(fx, ['--dry-run'], { port }));
  assert.equal(v.verdict, 'groom');
  assert.equal(v.args, '#4, plan the fix [backlog-tick]');
  assert.equal(v.caps.planReview, 1);
  v = await withApi(trackerRoutes(fx, items), (port) => decide(fx, ['--dry-run', '--max-plans', '1'], { port }));
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'nothing to do: no ready bug or task; 1 plans awaiting review (cap 1)');
});

// The API lists closed issues too, so both reads of it say `open` themselves (#1064).
test('tracker: a closed bug or refactor is never groomed', async (t) => {
  const fx = project(t, { tracker: true });
  const rows = (status) => [apiItem(fx, 4, { groomed: false, status }), apiItem(fx, 2, { section: 'refactors', groomed: null, status })];
  // Bodies served on purpose: the walk skips an item whose body it cannot read, which would pass here for the wrong reason.
  const bodies = { 'gh:futin/x#4': '## Symptom\n\ns\n', 'gh:futin/x#2': '## Why\n\nw\n' };
  const verdict = (items) => withApi(trackerRoutes(fx, items, { bodies }), (port) => decide(fx, ['--dry-run'], { port }));
  for (const status of ['done', 'out-of-scope']) {
    const v = await verdict(rows(status));
    assert.equal(v.verdict, 'idle', status);
    assert.ok(v.reason.endsWith('no ungroomed bug or refactor'), v.reason);
  }
  const open = await verdict(rows('open').slice(0, 1));
  assert.equal(open.verdict, 'groom');
  assert.equal(open.id, '#4');
});

test('tracker: a closed plan awaiting review does not count toward --max-plans', async (t) => {
  const fx = project(t, { tracker: true });
  const items = [
    apiItem(fx, 8, { section: 'tasks', status: 'done', planReview: true }),
    apiItem(fx, 9, { section: 'tasks', status: 'done', planReview: true }),
    apiItem(fx, 4, { groomed: false }),
  ];
  const v = await withApi(trackerRoutes(fx, items), (port) => decide(fx, ['--dry-run', '--max-plans', '1'], { port }));
  assert.equal(v.caps.planReview, 0);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.id, '#4');
});

// --- own-item grooms (planReview) ----------------------------------------
//
// A groom of an item a repo writer filed (`filedByUs: true` on the API row, one writer: the server's `mapIssue`) skips the `plan-review` mark: `decide` prints
// `planReview: false` and puts `--own-item` before the marker. Everything else — an outsider's item, an older server that sends no key, a non-`true` value, any
// files project — prints `planReview: true` and no token. And while execute is capped (or cannot be counted), own items are not groomed at all: an unmarked
// plan never counts toward `maxPlans`, so nothing else would bound a pile of own plans nobody executes.

const OWN_BUG = (fx, n = 4, over = {}) => apiItem(fx, n, { groomed: false, filedByUs: true, ...over });
const TWO_EXECUTE_PRS = [{ headRefName: 'execute/7' }, { headRefName: 'execute/8' }];
const decideTracker = (fx, items, args = ['--dry-run'], routesOpts) => withApi(trackerRoutes(fx, items, routesOpts), (port) => decide(fx, args, { port }));

test('own item: our ungroomed bug grooms with planReview false and the --own-item token', async (t) => {
  const fx = project(t, { tracker: true });
  const v = await decideTracker(fx, [OWN_BUG(fx)]);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.id, '#4');
  assert.equal(v.planReview, false);
  assert.equal(v.args, '#4, plan the fix --own-item [backlog-tick]');
});

test('own item: an outsider\'s bug, and a non-true filedByUs, keep planReview true and no token', async (t) => {
  const fx = project(t, { tracker: true });
  for (const over of [{ unvetted: true }, { filedByUs: 'true' }]) {
    const v = await decideTracker(fx, [apiItem(fx, 4, { groomed: false, ...over })]);
    assert.equal(v.verdict, 'groom', JSON.stringify(over));
    assert.equal(v.planReview, true, JSON.stringify(over));
    assert.equal(v.args, '#4, plan the fix [backlog-tick]', JSON.stringify(over));
  }
});

test('own item: a refactor reads its own filedByUs', async (t) => {
  const fx = project(t, { tracker: true });
  const ours = await decideTracker(fx, [apiItem(fx, 2, { section: 'refactors', groomed: null, filedByUs: true })]);
  assert.equal(ours.planReview, false);
  assert.equal(ours.args, '#2, promote it to a task --own-item [backlog-tick]');
  const theirs = await decideTracker(fx, [apiItem(fx, 2, { section: 'refactors', groomed: null })]);
  assert.equal(theirs.planReview, true);
  assert.equal(theirs.args, '#2, promote it to a task [backlog-tick]');
});

// Review Focus 2: an older server sends neither key — the item must read as not ours and keep the mark.
test('own item: an older server that sends neither filedByUs nor unvetted keeps the mark', async (t) => {
  const fx = project(t, { tracker: true });
  const v = await decideTracker(fx, [apiItem(fx, 4, { groomed: false })]);
  assert.equal(v.planReview, true);
  assert.equal(v.args, '#4, plan the fix [backlog-tick]');
});

test('own item: a files groom always keeps the mark, even with a hand-added filedByUs line', async (t) => {
  const fx = project(t);
  const file = item(fx, 'bug-4', BUG_RAW);
  let v = await decide(fx, ['--dry-run']);
  assert.equal(v.planReview, true);
  assert.equal(v.args, 'bug-4, plan the fix [backlog-tick]');
  fs.rmSync(file);
  item(fx, 'bug-4', BUG_RAW, { filedByUs: 'true' });
  v = await decide(fx, ['--dry-run']);
  assert.equal(v.planReview, true);
  assert.equal(v.args, 'bug-4, plan the fix [backlog-tick]');
});

test('own item: while execute is capped our bug waits, failed groom record or not', async (t) => {
  const fx = project(t, { tracker: true });
  setGh(fx, TWO_EXECUTE_PRS);
  const reason = 'nothing to do: 2 open execute PRs (cap 2); own-item grooms wait while execute is capped';
  let v = await decideTracker(fx, [OWN_BUG(fx)]);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, reason);
  // The author filter runs before the failure record, so an own item that record would also drop still reads as throttled.
  fs.mkdirSync(fx.lockDir, { recursive: true });
  const rec = { outcome: 'failed', kind: 'groom', reason: 'no mark', at: ago(MIN), hash: contentHash('## Body\n\nof gh:futin/x#4\n') };
  fs.writeFileSync(fx.stateFile, JSON.stringify({ items: { '#4': rec }, recent: [] }));
  v = await decideTracker(fx, [OWN_BUG(fx)]);
  assert.equal(v.reason, reason);
});

test('own item: while execute is capped an outsider\'s bug or refactor is groomed past ours', async (t) => {
  const fx = project(t, { tracker: true });
  setGh(fx, TWO_EXECUTE_PRS);
  // orderGroom takes bugs by number, so a missing filter would pick #4.
  let v = await decideTracker(fx, [OWN_BUG(fx, 4), apiItem(fx, 5, { groomed: false, unvetted: true })]);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.id, '#5');
  assert.equal(v.planReview, true);
  assert.equal(v.args, '#5, plan the fix [backlog-tick]');
  v = await decideTracker(fx, [
    apiItem(fx, 2, { section: 'refactors', groomed: null, filedByUs: true }),
    apiItem(fx, 3, { section: 'refactors', groomed: null }),
  ]);
  assert.equal(v.id, '#3');
  assert.equal(v.args, '#3, promote it to a task [backlog-tick]');
});

test('own item: with execute uncapped and nothing ready, our bug grooms', async (t) => {
  const fx = project(t, { tracker: true });
  const v = await decideTracker(fx, [OWN_BUG(fx)]);
  assert.equal(v.caps.openPrs, 0);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.planReview, false);
});

test('own item: an open-PR count that fails throttles our grooms too', async (t) => {
  const fx = project(t, { tracker: true });
  setGh(fx, 'fail');
  const v = await decideTracker(fx, [OWN_BUG(fx)]);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'nothing to do: cannot count open PRs; own-item grooms wait while execute is capped');
});

test('own item: a full plan-review pile blocks our grooms with the pile sentence', async (t) => {
  const fx = project(t, { tracker: true });
  const marked = apiItem(fx, 9, { section: 'tasks', planReview: true });
  let v = await decideTracker(fx, [marked, OWN_BUG(fx)], ['--dry-run', '--max-plans', '1']);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'nothing to do: no ready bug or task; 1 plans awaiting review (cap 1)');
  v = await decideTracker(fx, [OWN_BUG(fx)], ['--dry-run', '--max-plans', '0']);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'nothing to do: no ready bug or task; 0 plans awaiting review (cap 0)');
});

// Review Focus 3: both caps at once — the pile sentence wins, because the maxPlans check runs before any candidate search.
test('own item: capped AND pile full reads the pile sentence, not the throttle one', async (t) => {
  const fx = project(t, { tracker: true });
  setGh(fx, TWO_EXECUTE_PRS);
  const marked = apiItem(fx, 9, { section: 'tasks', planReview: true, unvetted: true });
  const v = await decideTracker(fx, [marked, OWN_BUG(fx)], ['--dry-run', '--max-plans', '1']);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'nothing to do: 2 open execute PRs (cap 2); 1 plans awaiting review (cap 1)');
});

test('own item: the lock and last-decide.json store nothing new', async (t) => {
  const fx = project(t, { tracker: true });
  const v = await decideTracker(fx, [OWN_BUG(fx)], []);
  assert.equal(v.planReview, false);
  assert.deepEqual(readJson(fx.lockFile).verdict, { kind: 'groom', id: '#4' });
  assert.deepEqual(Object.keys(readJson(path.join(fx.lockDir, 'last-decide.json')).caps).sort(), ['maxPlans', 'maxPrs', 'openPrs', 'planReview']);
});

// The token is a contract between two skills: tick.mjs prints it, backlog-groom's tick reference tells the groom session what it means. A rename on one
// side alone would leave the session reading a token it does not know — and a session that does not recognise it writes the mark, so the failure is silent
// (every own plan waits for review again). Read the reference as text, never import it: one skill's tools/ never imports another's.
test('own item: the skip token tick.mjs prints is the one backlog-groom/references/backlog-tick.md names — the two skills disagree otherwise', async (t) => {
  const fx = project(t, { tracker: true });
  const v = await decideTracker(fx, [OWN_BUG(fx)]);
  const m = /plan the fix (\S+) \[backlog-tick\]$/.exec(v.args);
  assert.ok(m, `no token between "plan the fix " and " [backlog-tick]" in ${JSON.stringify(v.args)}`);
  const token = m[1];
  assert.ok(token.startsWith('--'), `the token ${token} is not a flag`);
  const ref = fs.readFileSync(fileURLToPath(new URL('../../backlog-groom/references/backlog-tick.md', import.meta.url)), 'utf8');
  assert.ok(ref.includes(token), `tick.mjs prints ${token} but backlog-groom/references/backlog-tick.md never names it`);
});

// --- recover -------------------------------------------------------------

// A body that cannot be read cannot be checked against the item's failure record, so the walk passes it over and takes the next one.
test('tracker: an issue whose body cannot be read is neither executed nor groomed', async (t) => {
  const fx = project(t, { tracker: true });
  const bodyRoute = (url) => (url.searchParams.get('path') === 'gh:futin/x#12' ? { status: 500, body: { error: 'boom' } } : { body: '## Body\n' });
  const run = (items) => withApi({ ...trackerRoutes(fx, items), '/api/items/body': bodyRoute }, (port) => decide(fx, ['--dry-run'], { port }));
  for (const [verdict, over] of [['execute', {}], ['groom', { groomed: false }]]) {
    const next = await run([apiItem(fx, 12, over), apiItem(fx, 13, over)]);
    assert.equal(next.verdict, verdict);
    assert.equal(next.id, '#13');
    assert.equal((await run([apiItem(fx, 12, over)])).verdict, 'idle', verdict);
  }
});

const staleLock = (kind, id, at = ago(4 * 60 * MIN)) => ({ host: 'h', verdict: { kind, id }, base: 'main', at });

test('recover a killed groom: recorded failed, lock gone, stop when the marker is the groom\'s', async (t) => {
  const fx = project(t);
  const file = item(fx, 'bug-3', BUG_RAW, { started: '2026-10-22T10:00:00Z', phase: 'groom' });
  writeLockFile(fx, staleLock('groom', 'bug-3'));
  const v = await decide(fx);
  assert.deepEqual(v, { verdict: 'recover', reason: 'recovered a killed groom on bug-3', id: 'bug-3', stop: true, root: fx.root, caps: UNRESOLVED, dryRun: false });
  const rec = readJson(fx.stateFile).items['bug-3'];
  assert.equal(rec.outcome, 'failed');
  assert.equal(rec.kind, 'groom');
  assert.equal(rec.reason, 'killed at timeout');
  assert.equal(rec.hash, contentHash(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(fs.readdirSync(fx.lockDir), ['state.json']);
});

test('recover: stop only for a files groom whose marker says phase groom', async (t) => {
  const fx = project(t);
  item(fx, 'bug-3', BUG_RAW, { started: '2026-10-22T10:00:00Z', phase: 'execute' });
  writeLockFile(fx, staleLock('groom', 'bug-3'));
  assert.equal((await decide(fx)).stop, false);
  item(fx, 'bug-3', BUG_READY, { started: '2026-10-22T10:00:00Z', phase: 'groom' });
  commitAll(fx.root);
  writeLockFile(fx, staleLock('execute', 'bug-3'));
  const v = await decide(fx);
  assert.equal(v.reason, 'recovered a killed execute on bug-3');
  assert.equal(v.stop, false);
  // an execute recovery hashes the <base> blob, at the lock's base
  assert.equal(readJson(fx.stateFile).items['bug-3'].hash, contentHash(git(fx.root, 'show', 'main:backlog/bugs/open/bug-3-thing.md')));
});

test('recover: a tracker groom never stops, and hashes the issue body', async (t) => {
  const fx = project(t, { tracker: true });
  writeLockFile(fx, staleLock('groom', '#3'));
  const bodies = { 'gh:futin/x#3': '## Symptom\n\nthe body\n' };
  const v = await withApi(trackerRoutes(fx, [apiItem(fx, 3, { groomed: false })], { bodies }), (port) => decide(fx, [], { port }));
  assert.equal(v.verdict, 'recover');
  assert.equal(v.id, '#3');
  assert.equal(v.stop, false);
  assert.equal(readJson(fx.stateFile).items['#3'].hash, contentHash(bodies['gh:futin/x#3']));
});

test('recover honours --lock-ttl', async (t) => {
  const fx = project(t);
  item(fx, 'bug-3', BUG_RAW);
  writeLockFile(fx, staleLock('groom', 'bug-3', ago(2 * MIN)));
  assert.equal((await decide(fx)).verdict, 'busy');
  assert.equal((await decide(fx, ['--lock-ttl', '1'])).verdict, 'recover');
});

test('dry-run recover writes nothing', async (t) => {
  const fx = project(t);
  item(fx, 'bug-3', BUG_RAW, { started: '2026-10-22T10:00:00Z', phase: 'groom' });
  const lock = staleLock('groom', 'bug-3');
  writeLockFile(fx, lock);
  const v = await decide(fx, ['--dry-run']);
  assert.deepEqual(v, { verdict: 'recover', reason: 'recovered a killed groom on bug-3', id: 'bug-3', stop: true, root: fx.root, caps: UNRESOLVED, dryRun: true });
  assert.deepEqual(readJson(fx.lockFile), lock);
  assert.deepEqual(fs.readdirSync(fx.lockDir), ['lock']);
});

test('an unreadable lock is removed and nothing is recorded', async (t) => {
  const fx = project(t);
  writeLockFile(fx, 'not json');
  assert.deepEqual(await decide(fx), { verdict: 'recover', reason: 'removed an unreadable lock', stop: false, root: fx.root, caps: UNRESOLVED, dryRun: false });
  assert.deepEqual(fs.readdirSync(fx.lockDir), []);
  // parseable JSON with no usable verdict is the same case
  writeLockFile(fx, { host: 'h', verdict: { kind: 'merge', id: 'bug-1' }, at: ago(4 * 60 * MIN) });
  assert.equal((await decide(fx)).reason, 'removed an unreadable lock');
  assert.deepEqual(fs.readdirSync(fx.lockDir), []);
});

// Nothing could be recorded, so the claimed lock goes back: without it the next tick would not know the item was ever killed and could run it again.
test('recover that cannot record puts the stale lock back and exits 2', async (t) => {
  const fx = project(t);
  item(fx, 'bug-3', BUG_RAW);
  writeLockFile(fx, staleLock('groom', 'bug-3'));
  const before = fs.readFileSync(fx.lockFile, 'utf8');
  fs.writeFileSync(fx.stateFile, 'not json');
  const r = await tick(fx, ['decide']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(r.stdout, '');
  assert.equal(fs.readFileSync(fx.lockFile, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(fx.lockDir).sort(), ['lock', 'state.json']);
});

// --- record --------------------------------------------------------------

test('record failed stores the <base> blob hash and releases its own lock', async (t) => {
  const fx = project(t);
  const file = item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  // the working copy differs from main: the hash must be main's
  fs.appendFileSync(file, '\nlocal note\n');
  assert.equal((await decide(fx)).id, 'bug-1');
  const r = await tick(fx, ['record', 'bug-1', 'failed', '--kind', 'execute', '--reason', 'tests red']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  const rec = readJson(fx.stateFile).items['bug-1'];
  assert.equal(rec.outcome, 'failed');
  assert.equal(rec.kind, 'execute');
  assert.equal(rec.reason, 'tests red');
  assert.equal(rec.hash, contentHash(git(fx.root, 'show', 'main:backlog/bugs/open/bug-1-thing.md')));
  assert.equal(fs.existsSync(fx.lockFile), false);
});

// Exit 3, not 0: a lock naming another id is almost always the skill recording the wrong id (a promote's new task id instead of the refactor's), and an
// exit 0 would leave that lock held for the whole `--lock-ttl` with nothing in the run log. The record is still written — it is the outcome the caller saw.
test('record leaves another id\'s lock in place, says so and exits 3', async (t) => {
  const fx = project(t);
  item(fx, 'bug-2', BUG_RAW);
  const lock = staleLock('execute', 'bug-1', ago(MIN));
  writeLockFile(fx, lock);
  const r = await tick(fx, ['record', 'bug-2', 'ok', '--kind', 'groom']);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /bug-1/);
  assert.deepEqual(readJson(fx.lockFile), lock);
  const rec = readJson(fx.stateFile).items['bug-2'];
  assert.equal(rec.outcome, 'ok');
  assert.equal(rec.hash, undefined);
});

// C1 of the final review: `backlog-execute --finish pr` leaves the session's cwd inside `.worktrees/execute-<id>`, and the step-3 `record` that follows must
// still find the main checkout's lock — refused there, the lock was held for the whole `--lock-ttl` and the PR recorded `failed: killed at timeout`.
test('record, status and forget run inside a linked worktree act on the main checkout; decide still refuses one', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  const v = await decide(fx);
  assert.equal(v.id, 'bug-1');
  assert.equal(v.root, fx.root);
  const tree = path.join(fx.root, '.worktrees', 'execute-bug-1');
  git(fx.root, 'worktree', 'add', '-q', tree, '-b', 'execute/bug-1');

  const r = await tick(fx, ['record', 'bug-1', 'ok', '--kind', 'execute'], { cwd: tree });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /lock released/);
  assert.equal(fs.existsSync(fx.lockFile), false);
  assert.equal(readJson(fx.stateFile).items['bug-1'].outcome, 'ok');

  const s = await tick(fx, ['status', '--json'], { cwd: path.join(tree, 'backlog') });
  assert.equal(s.status, 0, s.stderr);
  assert.deepEqual(s.v.recent.map((e) => e.id), ['bug-1']);
  const f = await tick(fx, ['forget', 'bug-1'], { cwd: tree });
  assert.equal(f.status, 0, f.stderr);
  assert.deepEqual(readJson(fx.stateFile).items, {});

  assert.equal((await decide(fx, ['--dry-run'], { cwd: tree })).reason, 'not a main checkout');
});

test('record with no lock hashes at the default base and says so', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  const r = await tick(fx, ['record', 'bug-1', 'failed', '--kind', 'execute']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /\bmain\b/);
  assert.equal(readJson(fx.stateFile).items['bug-1'].hash, contentHash(git(fx.root, 'show', 'main:backlog/bugs/open/bug-1-thing.md')));
});

test('record usage errors exit 1 and write nothing', async (t) => {
  const fx = project(t);
  const bad = [
    ['bug-1', 'maybe', '--kind', 'groom'],
    ['bug-1', 'ok'],
    ['bug-1', 'ok', '--kind', 'merge'],
    ['bug-1'],
    [],
    ['bug-1', 'ok', '--kind', 'groom', '--what'],
  ];
  for (const args of bad) {
    const r = await tick(fx, ['record', ...args]);
    assert.equal(r.status, 1, `${args.join(' ')} → ${r.status}`);
    assert.match(r.stderr, /usage/i);
  }
  assert.equal(fs.existsSync(fx.stateFile), false);
});

// --- status and forget ---------------------------------------------------

// `decide` keys a tracker item as `#12`, so a bare `12` from a hand-typed `record` or `forget` must land on the same key, or the record skips nothing.
test('tracker: record and forget take a bare issue number as #<n>', async (t) => {
  const fx = project(t, { tracker: true });
  assert.equal((await tick(fx, ['record', '12', 'ok', '--kind', 'groom'])).status, 0);
  assert.deepEqual(Object.keys(readJson(fx.stateFile).items), ['#12']);
  assert.equal((await tick(fx, ['forget', '12'])).status, 0);
  assert.deepEqual(Object.keys(readJson(fx.stateFile).items), []);
});

test('status --json lists newest first; forget lets the next decide pick the item again', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  assert.equal((await tick(fx, ['record', 'bug-2', 'ok', '--kind', 'groom'])).status, 0);
  assert.equal((await tick(fx, ['record', 'bug-1', 'failed', '--kind', 'execute', '--reason', 'flaky env'])).status, 0);
  const s = await tick(fx, ['status', '--json']);
  assert.equal(s.status, 0);
  assert.equal(s.v.lock, null);
  assert.deepEqual(s.v.recent.map((e) => [e.id, e.outcome]), [['bug-1', 'failed'], ['bug-2', 'ok']]);
  const text = await tick(fx, ['status']);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /no lock/);
  assert.ok(text.stdout.indexOf('bug-1') < text.stdout.indexOf('bug-2'));

  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'idle');
  assert.equal((await tick(fx, ['forget', 'bug-1'])).status, 0);
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-1');
  const again = await tick(fx, ['forget', 'bug-1']);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /bug-1/);
  assert.equal((await tick(fx, ['forget', 'bug-99'])).status, 1);
});

test('status reports a held lock, and an unreadable one, and leaves both in place', async (t) => {
  const fx = project(t);
  const lock = staleLock('groom', 'bug-3', ago(MIN));
  writeLockFile(fx, lock);
  const held = await tick(fx, ['status', '--json']);
  assert.equal(held.status, 0, held.stderr);
  assert.deepEqual(held.v.lock, lock);
  const text = await tick(fx, ['status']);
  assert.ok(text.stdout.startsWith(`lock: groom bug-3 on h since ${lock.at}\n`), text.stdout);
  assert.deepEqual(readJson(fx.lockFile), lock);

  writeLockFile(fx, 'not json');
  assert.deepEqual((await tick(fx, ['status', '--json'])).v.lock, { unreadable: true });
  const broken = await tick(fx, ['status']);
  assert.ok(broken.stdout.startsWith('lock: unreadable\n'), broken.stdout);
  assert.equal(fs.readFileSync(fx.lockFile, 'utf8'), 'not json');
});

// --- the breaker ---------------------------------------------------------

/** `n` failed outcomes at the newest end of `state.json`'s `recent` (stored oldest first, as `tick-state.mjs` writes it), the newest `ageMs` old. */
function failures(fx, n, { ageMs = 10 * MIN, before = [] } = {}) {
  const recent = [...before];
  for (let i = 0; i < n; i++) {
    recent.push({ id: `bug-${i + 1}`, outcome: 'failed', kind: 'execute', at: ago(ageMs + (n - 1 - i) * MIN) });
  }
  fs.mkdirSync(fx.lockDir, { recursive: true });
  fs.writeFileSync(fx.stateFile, JSON.stringify({ items: {}, recent }));
  return recent;
}

const writeTickFile = (fx, body) => fs.writeFileSync(fx.tickFile, typeof body === 'string' ? body : JSON.stringify(body));
const HALTED = (streak, n) => `halted: ${streak} failures in a row (halt after ${n}) — reset on the board, Runs › Ticks`;

test('breaker: below N the decide proceeds to its normal verdict', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  failures(fx, 2);
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, 'bug-9');
});

test('breaker: N failures in a row with no settings file halts at the default 3', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  failures(fx, 3);
  assert.deepEqual(await decide(fx), { verdict: 'idle', reason: HALTED(3, 3), root: fx.root, caps: CAPS, dryRun: false });
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('breaker: a file haltAfter is the N, and a streak above it reports its own length', async (t) => {
  const fx = project(t);
  failures(fx, 5);
  writeTickFile(fx, { haltAfter: 3 });
  assert.match((await decide(fx)).reason, /^halted: 5 failures in a row \(halt after 3\)/);
});

test('breaker: raising N un-halts with no new record; lowering it halts', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  failures(fx, 1);
  writeTickFile(fx, { haltAfter: 1 });
  assert.equal((await decide(fx, ['--dry-run'])).reason, HALTED(1, 1));
  writeTickFile(fx, { haltAfter: 2 });
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'execute');
  writeTickFile(fx, { haltAfter: 1 });
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'idle');
});

test('breaker: haltAfter clamps into 1-10 on read', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  failures(fx, 1);
  writeTickFile(fx, { haltAfter: 0 });
  assert.equal((await decide(fx, ['--dry-run'])).reason, HALTED(1, 1));
  failures(fx, 9);
  writeTickFile(fx, { haltAfter: 42 });
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'execute');
});

test('breaker: a reset later than every record un-halts, and only for its own project', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  failures(fx, 3);
  writeTickFile(fx, { resetAt: { [fx.root]: ago(MIN) } });
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'execute');
  writeTickFile(fx, { resetAt: { '/some/other/project': new Date(Date.now() + MIN).toISOString() } });
  assert.equal((await decide(fx, ['--dry-run'])).reason, HALTED(3, 3));
});

test('breaker: a tracker project with the stack down says stack down, not halted', async (t) => {
  const fx = project(t, { tracker: true });
  failures(fx, 3);
  assert.deepEqual(await decide(fx), { verdict: 'idle', reason: 'stack down', root: fx.root, caps: UNRESOLVED, dryRun: false });
});

test('breaker: an unreadable tick.json is idle naming the file, whatever the streak', async (t) => {
  const fx = project(t);
  writeTickFile(fx, 'not json {');
  const v = await decide(fx);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, `${fx.tickFile} unreadable — fix or remove it by hand`);
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('breaker: a held fresh lock is busy, not halted', async (t) => {
  const fx = project(t);
  failures(fx, 3);
  writeLockFile(fx, { host: 'h', verdict: { kind: 'execute', id: 'bug-9' }, base: 'main', at: ago(MIN) });
  assert.equal((await decide(fx)).reason, 'another tick');
});

test('breaker: a stale lock is still recovered; the record that completes the streak halts the next decide', async (t) => {
  const fx = project(t);
  item(fx, 'bug-3', BUG_READY);
  commitAll(fx.root);
  failures(fx, 2);
  writeLockFile(fx, staleLock('execute', 'bug-3'));
  const first = await decide(fx);
  assert.equal(first.verdict, 'recover');
  assert.equal(readJson(fx.stateFile).items['bug-3'].outcome, 'failed');
  assert.equal((await decide(fx)).reason, HALTED(3, 3));
});

test('breaker: --dry-run reports the halted verdict', async (t) => {
  const fx = project(t);
  failures(fx, 3);
  assert.deepEqual(await decide(fx, ['--dry-run']), { verdict: 'idle', reason: HALTED(3, 3), root: fx.root, caps: CAPS, dryRun: true });
});

test('breaker: an unreadable state.json fails decide as it does today and starts nothing', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  fs.mkdirSync(fx.lockDir, { recursive: true });
  fs.writeFileSync(fx.stateFile, 'not json');
  const r = await tick(fx, ['decide']);
  // 2, the tool itself failing: 1 is a usage error and 10 is a peek's "do not spawn"
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('breaker: status prints the streak, the halted form and a reset', async (t) => {
  const fx = project(t);
  failures(fx, 1);
  assert.match((await tick(fx, ['status'])).stdout, /^no lock\nbreaker: 1 of 3 failures in a row\n/);
  const recent = failures(fx, 3);
  const halted = (await tick(fx, ['status'])).stdout;
  assert.ok(halted.includes(`breaker: HALTED — 3 failures in a row (halt after 3) since ${recent[0].at}\n`), halted);
  const at = ago(MIN);
  writeTickFile(fx, { resetAt: { [fx.root]: at } });
  assert.ok((await tick(fx, ['status'])).stdout.includes(`breaker: 0 of 3 failures in a row (reset ${at})\n`));
});

test('breaker: status --json carries the five keys, and settings unreadable for a bad file', async (t) => {
  const fx = project(t);
  const recent = failures(fx, 3);
  let s = await tick(fx, ['status', '--json']);
  assert.deepEqual(s.v.breaker, { streak: 3, haltAfter: 3, halted: true, resetAt: null, settings: 'default' });
  assert.equal(s.v.recent.length, recent.length);
  const at = ago(MIN);
  writeTickFile(fx, { haltAfter: 5, resetAt: { [fx.root]: at } });
  s = await tick(fx, ['status', '--json']);
  assert.deepEqual(s.v.breaker, { streak: 0, haltAfter: 5, halted: false, resetAt: at, settings: 'file' });
  writeTickFile(fx, 'nope');
  s = await tick(fx, ['status', '--json']);
  assert.equal(s.status, 0);
  assert.equal(s.v.breaker.settings, 'unreadable');
  assert.equal(s.v.breaker.halted, false);
  assert.deepEqual(Object.keys(s.v.breaker).sort(), ['haltAfter', 'halted', 'resetAt', 'settings', 'streak']);
});

// --- the usage hold (#628) ------------------------------------------------

// The hold is machine-wide: one account's limit stops every project on the machine, so every case's hold names ANOTHER project as its source, and the tick
// must hold this one all the same. The clock is relative because `decide` reads the real one.
function writeHold(fx, until, name = 'usage-hold.json') {
  fs.mkdirSync(fx.orchHome, { recursive: true });
  const hold = {
    until,
    resetKnown: true,
    detectedAt: ago(10 * MIN),
    rateLimitType: 'five_hour',
    message: "You've hit your session limit",
    source: { project: '/some/other/project', runId: 'run-20270115-060000', itemId: 'bug-3', transcript: '/x/bug-3.jsonl' }
  };
  fs.writeFileSync(path.join(fx.orchHome, name), typeof until === 'string' ? JSON.stringify(hold) : until.text);
}
const inAnHour = () => new Date(Date.now() + 60 * MIN).toISOString();
// The tick runs on the account logged in under its own home; the orchestrator files each account's limit under that account's name.
const LOGIN_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const LOGIN_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const login = (fx, accountUuid) => fs.writeFileSync(path.join(fx.userHome, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid } }));
const holdOf = (id) => `usage-hold-${id}.json`;

test('usage hold: a future hold turns an execute verdict into idle, naming the reset', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  const until = inAnHour();
  writeHold(fx, until);
  const v = await decide(fx);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, `held: Claude usage limit until ${until}`);
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('usage hold: a past hold gives the verdict the tick would have given', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  writeHold(fx, ago(60 * MIN));
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, 'bug-9');
});

test('usage hold: a corrupt or wrongly shaped hold file is no hold, and does not throw', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  for (const text of ['{', '[]', '{"until":"nope","source":{}}', JSON.stringify({ until: inAnHour() })]) {
    writeHold(fx, { text });
    assert.equal((await decide(fx, ['--dry-run'])).verdict, 'execute', text);
  }
});

test('usage hold: a halted project says halted, not held — the breaker is checked first', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  failures(fx, 3);
  writeHold(fx, inAnHour());
  assert.equal((await decide(fx)).reason, HALTED(3, 3));
});

test('usage hold: a held tick reads nothing from the API', async (t) => {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  const until = inAnHour();
  writeHold(fx, until);
  let calls = 0;
  const count = () => {
    calls++;
    return { body: NO_RUNS };
  };
  const v = await withApi({ '/api/orchestrator/runs': count, '/api/items': count, '/api/trackers': count }, (port) => decide(fx, [], { port }));
  assert.equal(v.reason, `held: Claude usage limit until ${until}`);
  assert.equal(calls, 0);
});

test("usage hold: a tick is held by its own account's file, and not by another account's", async (t) => {
  const fx = readyProject(t);
  login(fx, LOGIN_A);
  writeHold(fx, inAnHour(), holdOf(LOGIN_B));
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'execute');
  const until = inAnHour();
  writeHold(fx, until, holdOf(LOGIN_A));
  assert.equal((await decide(fx, ['--dry-run'])).reason, `held: Claude usage limit until ${until}`);
});

test('usage hold: usage-hold.json holds every account, and the later of it and the own file is the one named', async (t) => {
  const fx = readyProject(t);
  login(fx, LOGIN_A);
  const [soon, later] = [30, 90].map((m) => new Date(Date.now() + m * MIN).toISOString());
  writeHold(fx, soon);
  assert.equal((await decide(fx, ['--dry-run'])).reason, `held: Claude usage limit until ${soon}`);
  writeHold(fx, later, holdOf(LOGIN_A));
  assert.equal((await decide(fx, ['--dry-run'])).reason, `held: Claude usage limit until ${later}`);
  writeHold(fx, later);
  writeHold(fx, soon, holdOf(LOGIN_A));
  assert.equal((await decide(fx, ['--dry-run'])).reason, `held: Claude usage limit until ${later}`);
});

test("usage hold: a tick that cannot tell its own account is held by any account's file", async (t) => {
  const fx = readyProject(t);
  const until = inAnHour();
  writeHold(fx, until, holdOf(LOGIN_B));
  assert.equal((await decide(fx, ['--dry-run'])).reason, `held: Claude usage limit until ${until}`);
  login(fx, '../x');
  assert.equal((await decide(fx, ['--dry-run'])).reason, `held: Claude usage limit until ${until}`);
});

// A job under a second config folder runs on that folder's account. A folder with no login is an unknown account, never the home's.
test("usage hold: with CLAUDE_CONFIG_DIR set the account is that folder's login, never the home's", async (t) => {
  const fx = readyProject(t);
  login(fx, LOGIN_A);
  const config = path.join(fx.base, 'config');
  fs.mkdirSync(config);
  const opts = { env: { CLAUDE_CONFIG_DIR: config } };
  const until = inAnHour();
  writeHold(fx, until, holdOf(LOGIN_B));
  const held = `held: Claude usage limit until ${until}`;
  // no login in the folder: any account's hold applies, where the home's login (A) would have let this one through
  assert.equal((await decide(fx, ['--dry-run'], opts)).reason, held);
  fs.writeFileSync(path.join(config, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: LOGIN_B } }));
  assert.equal((await decide(fx, ['--dry-run'], opts)).reason, held);
  // and the home account's own hold is not this job's
  fs.rmSync(path.join(fx.orchHome, holdOf(LOGIN_B)));
  writeHold(fx, inAnHour(), holdOf(LOGIN_A));
  assert.equal((await decide(fx, ['--dry-run'], opts)).verdict, 'execute');
});

test('usage hold: a temp file or a name that is no account is not a hold', async (t) => {
  const fx = readyProject(t);
  for (const name of ['.usage-hold.json.12.ab.tmp', 'usage-hold-.json', 'usage-hold-a.b.json', `${holdOf(LOGIN_B)}.bak`]) writeHold(fx, inAnHour(), name);
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'execute');
});

// --- usage cap (gate 3d) -------------------------------------------------
// `--max-usage N` / `tick.json`'s `maxUsage` hold a tick while this machine's five-hour usage, read from the board's `/api/dashboards/usage`, is at or over
// the cap. The route is the only freshness judge, so every non-reading — null, 500, a dead socket, a stack that is down — passes, and each fail-open case below
// asserts the verdict the ladder gives WITHOUT a cap (an execute of the ready item) rather than merely "not held".

const USAGE_ROUTE = '/api/dashboards/usage';
const RESETS = '2026-12-07T14:05:00.000Z';
const reading = (pct, resetsAt = RESETS) => ({ body: { usage: { fiveHour: { pct, resetsAt }, fetchedAt: new Date().toISOString() } } });
/** A files project with one ready groomed bug, so "not held" is a positive `execute`. */
function readyProject(t) {
  const fx = project(t);
  item(fx, 'bug-9', BUG_READY);
  commitAll(fx.root);
  return fx;
}
/** `decide <args>` against a fake API whose usage route answers `answer`; returns the verdict and the paths the fake saw. */
async function decideUsage(fx, args, answer) {
  const seen = [];
  const routes = {
    '/api/health': { body: { status: 'ok' } },
    '/api/orchestrator/runs': { body: NO_RUNS },
    [USAGE_ROUTE]: (url) => {
      seen.push(`${url.pathname}${url.search}`);
      return answer;
    }
  };
  const v = await withApi(routes, (port) => decide(fx, args, { port }));
  return { v, seen };
}

test('usage cap: the tick asks for the account it runs on, and the bare route when it cannot tell', async (t) => {
  const fx = readyProject(t);
  assert.deepEqual((await decideUsage(fx, ['--max-usage', '80', '--dry-run'], reading(10))).seen, [USAGE_ROUTE]);
  login(fx, LOGIN_A);
  assert.deepEqual((await decideUsage(fx, ['--max-usage', '80', '--dry-run'], reading(10))).seen, [`${USAGE_ROUTE}?account=${LOGIN_A}`]);
});

test('usage cap: at 87.4% over a cap of 80 the tick is idle, with the floored percent and the reset time', async (t) => {
  const fx = readyProject(t);
  const { v } = await decideUsage(fx, ['--max-usage', '80'], reading(87.4));
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, `held: five-hour usage 87% ≥ 80% until ${RESETS}`);
});

test('usage cap: the percent is floored, never rounded', async (t) => {
  const fx = readyProject(t);
  const { v } = await decideUsage(fx, ['--max-usage', '80'], reading(87.6));
  assert.match(v.reason, /^held: five-hour usage 87% ≥ 80%/);
});

test('usage cap: exactly at the cap holds, a hair under it does not', async (t) => {
  const fx = readyProject(t);
  const at = await decideUsage(fx, ['--max-usage', '80', '--dry-run'], reading(80.0));
  assert.equal(at.v.verdict, 'idle');
  assert.equal(at.v.reason, `held: five-hour usage 80% ≥ 80% until ${RESETS}`);
  const under = await decideUsage(fx, ['--max-usage', '80', '--dry-run'], reading(79.9));
  assert.equal(under.v.verdict, 'execute');
  assert.equal(under.v.id, 'bug-9');
});

test('usage cap: a reading with no resetsAt has no `until`', async (t) => {
  const fx = readyProject(t);
  const { v } = await decideUsage(fx, ['--max-usage', '80'], reading(90, null));
  assert.equal(v.reason, 'held: five-hour usage 90% ≥ 80%');
});

test('usage cap: the cap is the flag, else tick.json — the flag wins in both directions', async (t) => {
  const fx = readyProject(t);
  writeTickFile(fx, { maxUsage: 60 });
  const fromFile = await decideUsage(fx, ['--dry-run'], reading(65));
  assert.equal(fromFile.v.verdict, 'idle');
  assert.match(fromFile.v.reason, /^held: five-hour usage 65% ≥ 60%/);
  const up = await decideUsage(fx, ['--max-usage', '90', '--dry-run'], reading(65));
  assert.equal(up.v.verdict, 'execute');
  writeTickFile(fx, { maxUsage: 90 });
  const down = await decideUsage(fx, ['--max-usage', '50'], reading(65));
  assert.equal(down.v.verdict, 'idle');
  assert.match(down.v.reason, /^held: five-hour usage 65% ≥ 50%/);
});

test('usage cap: with no flag and no setting the usage route is never requested', async (t) => {
  const fx = readyProject(t);
  const { v, seen } = await decideUsage(fx, ['--dry-run'], reading(99));
  assert.equal(v.verdict, 'execute');
  assert.deepEqual(seen, []);
});

test('usage cap: no reading passes — null, a 500, a closed socket and a malformed body each give the uncapped verdict', async (t) => {
  const fx = readyProject(t);
  const answers = {
    'usage: null': { body: { usage: null } },
    '500': { status: 500, body: { error: 'x' } },
    'no pct': { body: { usage: { fiveHour: { resetsAt: null } } } },
    'not an object': { body: 'nope' }
  };
  for (const [name, answer] of Object.entries(answers)) {
    const { v } = await decideUsage(fx, ['--max-usage', '50', '--dry-run'], answer);
    assert.equal(v.verdict, 'execute', name);
    assert.equal(v.id, 'bug-9', name);
  }
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const p = new URL(req.url, 'http://127.0.0.1').pathname;
      if (p === USAGE_ROUTE) return req.socket.destroy();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(p === '/api/orchestrator/runs' ? NO_RUNS : { status: 'ok' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const v = await decide(fx, ['--max-usage', '50', '--dry-run'], { port: server.address().port });
    assert.equal(v.verdict, 'execute');
    assert.equal(v.id, 'bug-9');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('usage cap: a files project with the stack down is not held', async (t) => {
  const fx = readyProject(t);
  const v = await decide(fx, ['--max-usage', '50', '--dry-run'], { port: DEAD_PORT });
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, 'bug-9');
});

test('usage cap: the usage read has its own 10 s budget, not the health check\'s 2 s', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /const USAGE_TIMEOUT_MS = 10_000;/);
  const call = src.split('\n').find((l) => l.includes('/api/dashboards/usage') && l.includes('apiJson'));
  assert.ok(call, 'the usage call site is missing');
  assert.match(call, /USAGE_TIMEOUT_MS/);
  assert.doesNotMatch(call, /HEALTH_TIMEOUT_MS/);
});

test('usage cap: a held tick writes no lock and adds nothing to state.json\'s recent', async (t) => {
  const fx = readyProject(t);
  const recent = failures(fx, 1);
  const { v } = await decideUsage(fx, ['--max-usage', '80'], reading(95));
  assert.equal(v.verdict, 'idle');
  assert.equal(fs.existsSync(fx.lockFile), false);
  assert.deepEqual(readJson(fx.stateFile).recent, recent);
});

test('usage cap: peek exits 10 when held, with the same reason', async (t) => {
  const fx = readyProject(t);
  const r = await withApi({ '/api/health': { body: {} }, '/api/orchestrator/runs': { body: NO_RUNS }, [USAGE_ROUTE]: reading(90) }, (port) =>
    peek(fx, ['--max-usage', '80'], { port })
  );
  assert.equal(r.status, 10);
  assert.equal(r.v.reason, `held: five-hour usage 90% ≥ 80% until ${RESETS}`);
});

test('usage cap: the breaker (3b) and the Claude usage limit hold (3c) are both said before the cap', async (t) => {
  const fx = readyProject(t);
  failures(fx, 3);
  assert.equal((await decideUsage(fx, ['--max-usage', '80'], reading(99))).v.reason, HALTED(3, 3));
  fs.rmSync(fx.stateFile);
  const until = inAnHour();
  writeHold(fx, until);
  assert.equal((await decideUsage(fx, ['--max-usage', '80'], reading(99))).v.reason, `held: Claude usage limit until ${until}`);
});

test('usage cap: --max-usage must be an integer 1–100, at parse time, peek included', async (t) => {
  const fx = readyProject(t);
  for (const bad of ['0', '101', 'abc', '79.5']) {
    for (const extra of [[], ['--peek']]) {
      const r = await tick(fx, ['decide', ...extra, '--max-usage', bad]);
      assert.equal(r.status, 1, `${extra} ${bad}`);
      assert.match(r.stderr.split('\n')[0], /--max-usage needs an integer 1-100/, `${extra} ${bad}`);
    }
  }
});

// --- last-decide.json ----------------------------------------------------

// The board's record of the caps the last counting decide saw (#367). Written by `execute`, `groom` and the final `idle` — never by a dry run, a `busy`, a
// `halted` idle or a `recover` — and never read back by `decide`.
const lastDecideFile = (fx) => path.join(fx.lockDir, 'last-decide.json');
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

test('last-decide: a final idle at the plan cap records its caps, and the verdict line is unchanged', async (t) => {
  const fx = project(t);
  for (const n of [5, 6, 7]) item(fx, `task-${n}`, TASK_READY, { 'plan-review': 'true' });
  commitAll(fx.root);
  const r = await tick(fx, ['decide', '--max-plans', '3']);
  const expected = {
    verdict: 'idle',
    reason: 'nothing to do: no ready bug or task; 3 plans awaiting review (cap 3)',
    root: fx.root,
    caps: { openPrs: 0, maxPrs: 2, planReview: 3, maxPlans: 3 },
    dryRun: false,
  };
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `${JSON.stringify(expected)}\n`);
  assert.equal(r.stderr, '');
  const rec = readJson(lastDecideFile(fx));
  assert.deepEqual(Object.keys(rec).sort(), ['at', 'caps', 'verdict']);
  assert.equal(rec.verdict, 'idle');
  assert.match(rec.at, ISO);
  assert.deepEqual(rec.caps, { openPrs: 0, maxPrs: 2, planReview: 3, maxPlans: 3 });
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('last-decide: an execute and a groom verdict each record their own verdict', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  assert.equal((await decide(fx)).verdict, 'execute');
  let rec = readJson(lastDecideFile(fx));
  assert.equal(rec.verdict, 'execute');
  assert.deepEqual(rec.caps, { openPrs: 0, maxPrs: 2, planReview: 0, maxPlans: 3 });

  const gx = project(t);
  item(gx, 'bug-4', BUG_RAW);
  item(gx, 'task-5', TASK_READY, { 'plan-review': 'true' });
  commitAll(gx.root);
  assert.equal((await decide(gx)).verdict, 'groom');
  rec = readJson(lastDecideFile(gx));
  assert.equal(rec.verdict, 'groom');
  assert.equal(rec.caps.planReview, 1);
});

test('last-decide: a dry run, a busy and a halted decide write none', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  assert.equal((await decide(fx, ['--dry-run'])).verdict, 'execute');
  assert.equal(fs.existsSync(lastDecideFile(fx)), false);

  writeLockFile(fx, { host: 'h', verdict: { kind: 'execute', id: 'bug-9' }, base: 'main', at: ago(MIN) });
  assert.equal((await decide(fx)).verdict, 'busy');
  assert.equal(fs.existsSync(lastDecideFile(fx)), false);
  fs.rmSync(fx.lockFile);

  item(fx, 'bug-2', BUG_READY, { started: '2026-10-22T10:00:00Z' });
  commitAll(fx.root);
  assert.equal((await decide(fx)).verdict, 'busy');
  assert.equal(fs.existsSync(lastDecideFile(fx)), false);

  const hx = project(t);
  item(hx, 'bug-9', BUG_READY);
  commitAll(hx.root);
  failures(hx, 3);
  assert.equal((await decide(hx)).reason, HALTED(3, 3));
  assert.equal(fs.existsSync(lastDecideFile(hx)), false);
});

test('last-decide: a write that fails is one stderr line, and the verdict and exit code stand', async (t) => {
  const fx = project(t);
  const before = await tick(fx, ['decide']);
  fs.rmSync(lastDecideFile(fx));
  // a directory where the file goes: the rename onto it fails
  fs.mkdirSync(lastDecideFile(fx), { recursive: true });
  const r = await tick(fx, ['decide']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, before.stdout);
  assert.equal(r.v.verdict, 'idle');
  const lines = r.stderr.trim().split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^tick: could not record caps: /);
});

test('last-decide: decide never reads it — a garbage file changes no verdict', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  item(fx, 'bug-4', BUG_RAW);
  commitAll(fx.root);
  const clean = await decide(fx, ['--dry-run']);
  fs.mkdirSync(fx.lockDir, { recursive: true });
  for (const garbage of ['not json', '{"at": 1}', JSON.stringify({ at: ago(MIN), verdict: 'idle', caps: { openPrs: 9, maxPrs: 0, planReview: 99, maxPlans: 0 } })]) {
    fs.writeFileSync(lastDecideFile(fx), garbage);
    assert.deepEqual(await decide(fx, ['--dry-run']), clean);
  }
  assert.equal((await decide(fx)).id, 'bug-1');
  assert.equal(readJson(lastDecideFile(fx)).verdict, 'execute');
});

// --- the caps from tick.json (#378) --------------------------------------

// Precedence is a job's flag > `tick.json` > the built-in 3 / 2, resolved at step 3b. These cases write the setting through `writeTickFile` (the fixture's
// `BM_TICK_FILE`), exactly as the server would leave it.

test('caps: no tick.json keeps the built-in defaults — one plan in review still leaves room to groom', async (t) => {
  const fx = project(t);
  item(fx, 'bug-4', BUG_RAW);
  item(fx, 'task-5', TASK_READY, { 'plan-review': 'true' });
  commitAll(fx.root);
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.id, 'bug-4');
  assert.deepEqual(v.caps, { openPrs: 0, maxPrs: 2, planReview: 1, maxPlans: 3 });
});

test('caps: tick.json maxPlans is the review cap, and last-decide records it', async (t) => {
  const fx = project(t);
  item(fx, 'bug-4', BUG_RAW);
  item(fx, 'task-5', TASK_READY, { 'plan-review': 'true' });
  commitAll(fx.root);
  writeTickFile(fx, { maxPlans: 1 });
  const v = await decide(fx);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'nothing to do: no ready bug or task; 1 plans awaiting review (cap 1)');
  assert.equal(v.caps.maxPlans, 1);
  assert.equal(readJson(lastDecideFile(fx)).caps.maxPlans, 1);
});

test('caps: a job flag beats tick.json', async (t) => {
  const fx = project(t);
  item(fx, 'bug-4', BUG_RAW);
  item(fx, 'task-5', TASK_READY, { 'plan-review': 'true' });
  commitAll(fx.root);
  writeTickFile(fx, { maxPlans: 1, maxPrs: 1 });
  const v = await decide(fx, ['--dry-run', '--max-plans', '5']);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.id, 'bug-4');
  assert.equal(v.caps.maxPlans, 5);
  // the cap the flag did not name still comes from the file
  assert.equal(v.caps.maxPrs, 1);
});

test('caps: tick.json maxPrs is the execute cap', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  setGh(fx, [{ headRefName: 'execute/bug-7' }]);
  writeTickFile(fx, { maxPrs: 1 });
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, 'nothing to do: 1 open execute PRs (cap 1); no ungroomed bug or refactor');
  assert.equal(v.caps.maxPrs, 1);
  // with the default 2 the same open PR leaves room
  writeTickFile(fx, {});
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-1');
});

test('caps: an unreadable tick.json is still idle naming the file, its caps unresolved', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  writeTickFile(fx, '{ "maxPlans": ');
  assert.deepEqual(await decide(fx), {
    verdict: 'idle',
    reason: `${fx.tickFile} unreadable — fix or remove it by hand`,
    root: fx.root,
    caps: UNRESOLVED,
    dryRun: false,
  });
});

test('caps: status reports the machine caps and where they came from', async (t) => {
  const fx = project(t);
  let s = await tick(fx, ['status', '--json']);
  assert.equal(s.status, 0, s.stderr);
  assert.deepEqual(s.v.caps, { maxPlans: 3, maxPrs: 2, maxPoints: null, source: 'default' });
  assert.match((await tick(fx, ['status'])).stdout, /^caps: plans 3, PRs 2, points any \(default\)$/m);

  writeTickFile(fx, { maxPlans: 5, maxPrs: 4 });
  s = await tick(fx, ['status', '--json']);
  assert.deepEqual(s.v.caps, { maxPlans: 5, maxPrs: 4, maxPoints: null, source: 'file' });
  assert.match((await tick(fx, ['status'])).stdout, /^caps: plans 5, PRs 4, points any \(tick\.json\)$/m);

  writeTickFile(fx, { maxPoints: 3 });
  s = await tick(fx, ['status', '--json']);
  assert.deepEqual(s.v.caps, { maxPlans: 3, maxPrs: 2, maxPoints: 3, source: 'file' });
  assert.match((await tick(fx, ['status'])).stdout, /^caps: plans 3, PRs 2, points up to 3 \(tick\.json\)$/m);

  writeTickFile(fx, 'nope');
  s = await tick(fx, ['status', '--json']);
  assert.equal(s.status, 0);
  assert.deepEqual(s.v.caps, { maxPlans: 3, maxPrs: 2, maxPoints: null, source: 'unreadable' });
  assert.match((await tick(fx, ['status'])).stdout, /^caps: plans 3, PRs 2, points any \(unreadable\)$/m);
});

// --- the largest item (`--max-points`, `maxPoints`) -----------------------

const HELD = (max, held) => `no ready bug or task scored ${max} or below (${held})`;
const NO_GROOM = 'no ungroomed bug or refactor';
/** Three ready files items: one over a limit of 3, one nobody scored, one exactly at 3. */
function scoredFiles(t) {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY, { points: 8 });
  item(fx, 'bug-2', BUG_READY);
  item(fx, 'task-3', TASK_READY, { points: 3 });
  commitAll(fx.root);
  return fx;
}
/** Routes that also list every body the tool asked for, so a case can prove a held item cost no request. */
function countedRoutes(fx, items) {
  const asked = [];
  const routes = trackerRoutes(fx, items);
  const body = routes['/api/items/body'];
  routes['/api/items/body'] = (url) => {
    asked.push(url.searchParams.get('path'));
    return body(url);
  };
  return { routes, asked };
}

test('max points, files: the item at the limit executes, past one over it and one nobody scored', async (t) => {
  const fx = scoredFiles(t);
  const v = await decide(fx, ['--dry-run', '--max-points', '3']);
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, 'task-3');
});

test('max points, files: with nothing that fits, idle counts what it held back and why', async (t) => {
  const fx = scoredFiles(t);
  const v = await decide(fx, ['--dry-run', '--max-points', '2']);
  assert.equal(v.verdict, 'idle');
  assert.equal(v.reason, `nothing to do: ${HELD(2, '3 held back: 2 over the limit, 1 not scored')}; ${NO_GROOM}`);
  // the board reads `caps` by shape, so the limit stays out of it
  assert.deepEqual(v.caps, { openPrs: 0, maxPrs: 2, planReview: 0, maxPlans: 3 });
});

test('max points: a part of the held-back count that is zero is left out', async (t) => {
  const over = project(t);
  item(over, 'bug-1', BUG_READY, { points: 5 });
  commitAll(over.root);
  assert.equal((await decide(over, ['--dry-run', '--max-points', '3'])).reason, `nothing to do: ${HELD(3, '1 held back: 1 over the limit')}; ${NO_GROOM}`);
  const none = project(t);
  item(none, 'bug-1', BUG_READY);
  commitAll(none.root);
  assert.equal((await decide(none, ['--dry-run', '--max-points', '3'])).reason, `nothing to do: ${HELD(3, '1 held back: 1 not scored')}; ${NO_GROOM}`);
});

test('max points, tracker: the row\'s own score decides, before any body is asked for', async (t) => {
  const fx = project(t, { tracker: true });
  // `#2` has no `points` key at all, as a row from an older server does not
  const items = [apiItem(fx, 1, { points: 5 }), apiItem(fx, 2), apiItem(fx, 3, { points: 3 })];
  const fits = countedRoutes(fx, items);
  const v = await withApi(fits.routes, (port) => decide(fx, ['--dry-run', '--max-points', '3'], { port }));
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, '#3');
  assert.deepEqual(fits.asked, ['gh:futin/x#3']);
  const held = countedRoutes(fx, items);
  const idle = await withApi(held.routes, (port) => decide(fx, ['--dry-run', '--max-points', '2'], { port }));
  assert.equal(idle.verdict, 'idle');
  assert.equal(idle.reason, `nothing to do: ${HELD(2, '3 held back: 2 over the limit, 1 not scored')}; ${NO_GROOM}`);
  assert.deepEqual(held.asked, []);
});

test('max points: no limit executes a 13 and an unscored item; a limit of 13 still wants a score', async (t) => {
  const big = project(t);
  item(big, 'bug-1', BUG_READY, { points: 13 });
  commitAll(big.root);
  assert.equal((await decide(big, ['--dry-run'])).id, 'bug-1');
  assert.equal((await decide(big, ['--dry-run', '--max-points', '13'])).id, 'bug-1');
  const unscored = project(t);
  item(unscored, 'bug-1', BUG_READY);
  commitAll(unscored.root);
  assert.equal((await decide(unscored, ['--dry-run'])).id, 'bug-1');
  assert.equal((await decide(unscored, ['--dry-run', '--max-points', '13'])).verdict, 'idle');
});

test('max points: tick.json is the limit when the job names none, and the flag beats it both ways', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY, { points: 8 });
  commitAll(fx.root);
  writeTickFile(fx, { maxPoints: 3 });
  assert.equal((await decide(fx, ['--dry-run'])).reason, `nothing to do: ${HELD(3, '1 held back: 1 over the limit')}; ${NO_GROOM}`);
  assert.equal((await decide(fx, ['--dry-run', '--max-points', '8'])).id, 'bug-1');
  writeTickFile(fx, { maxPoints: 8 });
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-1');
  assert.equal((await decide(fx, ['--dry-run', '--max-points', '3'])).verdict, 'idle');
});

test('max points, files: a score that is only on disk is not a score yet', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  item(fx, 'bug-1', BUG_READY, { points: 2 });
  assert.equal((await decide(fx, ['--dry-run', '--max-points', '3'])).reason, `nothing to do: ${HELD(3, '1 held back: 1 not scored')}; ${NO_GROOM}`);
  commitAll(fx.root);
  assert.equal((await decide(fx, ['--dry-run', '--max-points', '3'])).id, 'bug-1');
});

test('max points: a runner-fix over the limit does not jump it', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY, { points: 8, 'runner-fix': 'true' });
  item(fx, 'task-2', TASK_READY, { points: 2 });
  commitAll(fx.root);
  assert.equal((await decide(fx, ['--dry-run'])).id, 'bug-1');
  assert.equal((await decide(fx, ['--dry-run', '--max-points', '3'])).id, 'task-2');
});

test('max points: an item over the limit is counted whether or not it has a failure record', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY, { points: 8 });
  commitAll(fx.root);
  assert.equal((await decide(fx)).id, 'bug-1');
  assert.equal((await tick(fx, ['record', 'bug-1', 'failed', '--kind', 'execute', '--reason', 'tests red'])).status, 0);
  assert.equal((await decide(fx, ['--dry-run'])).reason, `nothing to do: no ready bug or task; ${NO_GROOM}`);
  assert.equal((await decide(fx, ['--dry-run', '--max-points', '3'])).reason, `nothing to do: ${HELD(3, '1 held back: 1 over the limit')}; ${NO_GROOM}`);
});

test('max points: an item something else already holds is not counted as held back', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY, { points: 8, 'plan-review': 'true' });
  item(fx, 'bug-2', BUG_READY, { points: 8 });
  commitAll(fx.root);
  git(fx.root, 'branch', 'execute/bug-2');
  assert.equal((await decide(fx, ['--dry-run', '--max-points', '3'])).reason, `nothing to do: no ready bug or task; ${NO_GROOM}`);
  const tr = project(t, { tracker: true });
  const hold = { kind: 'parked', at: '2026-12-20T09:05:00.000Z', commentId: 100, run: 'run-20261220-090000' };
  const rows = [apiItem(tr, 1, { points: 8, inReview: true }), apiItem(tr, 2, { points: 8, unvetted: true }), apiItem(tr, 3, { points: 8, hold })];
  rows.push(apiItem(tr, 4, { points: 8, commentsUnread: true }));
  assert.equal((await decideTracker(tr, rows, ['--dry-run', '--max-points', '3'])).reason, `nothing to do: no ready bug or task; ${NO_GROOM}`);
});

test('max points: grooming is not limited, and the groom says what execute held back', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY, { points: 8 });
  item(fx, 'bug-2', BUG_RAW, { points: 13 });
  commitAll(fx.root);
  const v = await decide(fx, ['--dry-run', '--max-points', '3']);
  assert.equal(v.verdict, 'groom');
  assert.equal(v.id, 'bug-2');
  assert.equal(v.reason, `groom bug-2 (execute: ${HELD(3, '1 held back: 1 over the limit')})`);
  // an own item too: the limit is not the PR cap, which is what holds own-item grooms
  const tr = project(t, { tracker: true });
  const own = await decideTracker(tr, [apiItem(tr, 1, { points: 8 }), OWN_BUG(tr)], ['--dry-run', '--max-points', '3']);
  assert.equal(own.verdict, 'groom');
  assert.equal(own.id, '#4');
  assert.equal(own.args, '#4, plan the fix --own-item [backlog-tick]');
});

test('max points: a peek with only oversized items exits 10 with the same reason, and touches nothing', async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY, { points: 8 });
  commitAll(fx.root);
  fs.mkdirSync(fx.lockDir, { recursive: true });
  const stateFile = path.join(fx.lockDir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ items: {}, recent: [] }));
  const before = fs.readFileSync(stateFile, 'utf8');
  const r = await peek(fx, ['--max-points', '3']);
  assert.equal(r.status, 10);
  assert.equal(r.v.reason, `nothing to do: ${HELD(3, '1 held back: 1 over the limit')}; ${NO_GROOM}`);
  assert.equal(fs.existsSync(fx.lockFile), false);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), before);
});

test('max points: --max-points must be one of the scores, at parse time, peek included', async (t) => {
  const fx = project(t);
  for (const extra of [[], ['--peek']]) {
    for (const bad of [['0'], ['4'], ['21'], ['2.5'], ['x'], ['05'], [''], []]) {
      const r = await tick(fx, ['decide', ...extra, '--max-points', ...bad]);
      assert.equal(r.status, 1, `${JSON.stringify(bad)} → ${r.status}`);
      const got = bad.length === 0 ? 'nothing' : JSON.stringify(bad[0]);
      assert.ok(r.stderr.includes(`--max-points needs one of 1, 2, 3, 5, 8, 13, got ${got}`), r.stderr);
      assert.equal(r.stdout, '');
    }
  }
});

// --- decide --peek -------------------------------------------------------
// The scheduler's pre-spawn gate: the verdict of a dry run, but `idle`/`busy` exit 10 so a shell can skip the spawn, and a final idle still records its caps.

/** A peek that must print one verdict line; the exit code is the caller's to assert, since 10 is the point. */
async function peek(fx, args = [], opts = {}) {
  const r = await tick(fx, ['decide', '--peek', ...args], opts);
  assert.ok(r.v, `not JSON: ${r.stdout} ${r.stderr}`);
  return r;
}

test('peek: nothing to do exits 10 and still records the caps it printed', async (t) => {
  const fx = project(t);
  const r = await peek(fx);
  assert.equal(r.status, 10);
  assert.equal(r.v.verdict, 'idle');
  assert.equal(r.v.peek, true);
  assert.equal(r.v.dryRun, true);
  assert.equal(fs.existsSync(fx.lockFile), false);
  const last = readJson(path.join(fx.lockDir, 'last-decide.json'));
  assert.equal(last.verdict, 'idle');
  assert.deepEqual(last.caps, r.v.caps);
});

test('peek: a ready task exits 0, takes no lock and records nothing', async (t) => {
  const fx = project(t);
  item(fx, 'task-4', TASK_READY);
  commitAll(fx.root);
  const r = await peek(fx);
  assert.equal(r.status, 0);
  assert.equal(r.v.verdict, 'execute');
  assert.equal(r.v.id, 'task-4');
  assert.equal(fs.existsSync(fx.lockFile), false);
  assert.equal(fs.existsSync(path.join(fx.lockDir, 'last-decide.json')), false);
});

test('peek: a stale lock is a recover verdict, exit 0, and nothing on disk moves', async (t) => {
  const fx = project(t);
  item(fx, 'bug-3', BUG_RAW, { started: '2026-10-22T10:00:00Z', phase: 'groom' });
  writeLockFile(fx, staleLock('groom', 'bug-3'));
  const lockBefore = fs.readFileSync(fx.lockFile);
  const r = await peek(fx);
  assert.equal(r.status, 0);
  assert.equal(r.v.verdict, 'recover');
  assert.deepEqual(fs.readFileSync(fx.lockFile), lockBefore);
  assert.equal(fs.existsSync(fx.stateFile), false);
});

test('peek: a fresh lock held for another id is busy, exit 10', async (t) => {
  const fx = project(t);
  writeLockFile(fx, staleLock('groom', 'bug-3', ago(1 * MIN)));
  const r = await peek(fx);
  assert.equal(r.status, 10);
  assert.equal(r.v.verdict, 'busy');
});

test('peek and dry-run together are a usage error naming both, in either order', async (t) => {
  const fx = project(t);
  for (const args of [['--peek', '--dry-run'], ['--dry-run', '--peek']]) {
    const r = await tick(fx, ['decide', ...args]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    const first = r.stderr.split('\n')[0];
    assert.match(first, /--peek/);
    assert.match(first, /--dry-run/);
    assert.doesNotMatch(first, /unknown argument/);
  }
});

test('plain decide with nothing to do still exits 0', async (t) => {
  const fx = project(t);
  const r = await tick(fx, ['decide']);
  assert.equal(r.status, 0);
  assert.equal(r.v.verdict, 'idle');
  assert.equal('peek' in r.v, false);
});

test('peek: a tracker project with the stack down is idle, exit 10', async (t) => {
  const fx = project(t, { tracker: true });
  const r = await peek(fx, [], { port: DEAD_PORT });
  assert.equal(r.status, 10);
  assert.equal(r.v.verdict, 'idle');
  assert.equal(r.v.reason, 'stack down');
});

// --- the boot stamp in the lock, and `record … failed` → `released` ------------------------------------------------------------------------------------------
// Fix 2 of docs/superpowers/specs/2026-11-14-tick-session-review-fixes-design.md. `decide` copies the health answer's `bootedAt` into the lock; `record … failed`
// on a tracker project asks health again and, when the API is down or its boot stamp is not the lock's, writes `released` — never counted, never hashed.

const BOOT_A = '2026-11-13T17:58:00.000Z';
const BOOT_B = '2026-11-13T18:01:30.000Z';

/** Tracker routes whose `/api/health` answers `body` (a string body is served as text/plain 200, a `{ status, body }` pair as given). */
const withHealth = (fx, health, items = [apiItem(fx, 12)]) => ({ ...trackerRoutes(fx, items), '/api/health': health });

/** Lock held for `id` by a tick whose health answer carried `bootedAt` (`null` → the key is not written, as an older tool would leave it; `undefined` would
 *  take the default, so it cannot mean "absent"). */
function takeLock(fx, id = '#12', bootedAt = BOOT_A) {
  writeLockFile(fx, { host: 'h', verdict: { kind: 'execute', id }, base: 'main', at: ago(MIN), ...(bootedAt === null ? {} : { bootedAt }) });
}

/** `record #12 failed --kind execute --reason boom` against `routes` (or a dead port when `routes` is null). */
function recordFailed(fx, routes, args = ['#12', 'failed', '--kind', 'execute', '--reason', 'boom']) {
  if (routes === null) return tick(fx, ['record', ...args], { port: DEAD_PORT });
  return withApi(routes, (port) => tick(fx, ['record', ...args], { port }));
}

test('L1: a tracker decide writes the health answer\'s bootedAt into the lock', async (t) => {
  const fx = project(t, { tracker: true });
  const v = await withApi(withHealth(fx, { body: { status: 'ok', bootedAt: BOOT_A } }), (port) => decide(fx, [], { port }));
  assert.equal(v.verdict, 'execute');
  assert.equal(readJson(fx.lockFile).bootedAt, BOOT_A);
});

test('L2: a health answer with no bootedAt leaves the key out of the lock', async (t) => {
  const fx = project(t, { tracker: true });
  const v = await withApi(withHealth(fx, { body: { status: 'ok' } }), (port) => decide(fx, [], { port }));
  assert.equal(v.verdict, 'execute');
  assert.equal('bootedAt' in readJson(fx.lockFile), false);
});

test('R1: failed with the API down is released — no hash, lock gone, exit 0', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  const r = await recordFailed(fx, null);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'recorded #12 released (execute); lock released\n');
  assert.match(r.stderr, /^tick\.mjs: /m);
  const rec = readJson(fx.stateFile).items['#12'];
  assert.equal(rec.outcome, 'released');
  assert.equal('hash' in rec, false);
  assert.ok(rec.reason.startsWith('environment: api down — '), rec.reason);
  assert.ok(rec.reason.endsWith('boom'), rec.reason);
  assert.equal(readJson(fx.stateFile).recent.at(-1).outcome, 'released');
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('R2: a different boot stamp is released, and the item is eligible at the next decide', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  const routes = withHealth(fx, { body: { status: 'ok', bootedAt: BOOT_B } });
  const r = await recordFailed(fx, routes);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'recorded #12 released (execute); lock released\n');
  const rec = readJson(fx.stateFile).items['#12'];
  assert.equal(rec.outcome, 'released');
  assert.equal('hash' in rec, false);
  assert.ok(rec.reason.startsWith(`environment: api restarted at ${BOOT_B} — `), rec.reason);
  // A `failed` here would carry a hash of the live body and be skipped; `released` offers the item again.
  const v = await withApi(routes, (port) => decide(fx, ['--dry-run'], { port }));
  assert.equal(v.verdict, 'execute');
  assert.equal(v.id, '#12');
});

test('R3: the same boot stamp stays failed, with a hash and the reason as given', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  const r = await recordFailed(fx, withHealth(fx, { body: { status: 'ok', bootedAt: BOOT_A } }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'recorded #12 failed (execute); lock released\n');
  const rec = readJson(fx.stateFile).items['#12'];
  assert.equal(rec.outcome, 'failed');
  assert.equal(typeof rec.hash, 'string');
  assert.equal(rec.reason, 'boom');
});

test('R4: a 500 from health is released as api down', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  const r = await recordFailed(fx, withHealth(fx, { status: 500, body: { error: 'x' } }));
  assert.equal(r.status, 0, r.stderr);
  const rec = readJson(fx.stateFile).items['#12'];
  assert.equal(rec.outcome, 'released');
  assert.ok(rec.reason.startsWith('environment: api down — '), rec.reason);
});

test('R5: a lock without bootedAt stays failed even when health has one', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx, '#12', null);
  const r = await recordFailed(fx, withHealth(fx, { body: { status: 'ok', bootedAt: BOOT_B } }));
  assert.equal(r.status, 0, r.stderr);
  const rec = readJson(fx.stateFile).items['#12'];
  assert.equal(rec.outcome, 'failed');
  assert.equal(typeof rec.hash, 'string');
});

test('R6: a health answer without bootedAt stays failed even when the lock has one', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  const r = await recordFailed(fx, withHealth(fx, { body: { status: 'ok' } }));
  assert.equal(r.status, 0, r.stderr);
  const rec = readJson(fx.stateFile).items['#12'];
  assert.equal(rec.outcome, 'failed');
  assert.equal(typeof rec.hash, 'string');
});

test('R7: a second environment result in a row is failed, "environment twice"', async (t) => {
  const fx = project(t, { tracker: true });
  const routes = withHealth(fx, { body: { status: 'ok', bootedAt: BOOT_B } });
  takeLock(fx);
  assert.equal((await recordFailed(fx, routes)).status, 0);
  assert.equal(readJson(fx.stateFile).items['#12'].outcome, 'released');
  takeLock(fx);
  const r = await recordFailed(fx, routes);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'recorded #12 failed (execute); lock released\n');
  const rec = readJson(fx.stateFile).items['#12'];
  assert.equal(rec.outcome, 'failed');
  assert.equal(typeof rec.hash, 'string');
  assert.ok(rec.reason.startsWith('environment twice: '), rec.reason);
});

test('R8: a 200 that is not JSON is released as api down, and the lock does not stay held', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  const r = await recordFailed(fx, withHealth(fx, { body: 'not json' }));
  assert.equal(r.status, 0, r.stderr);
  const rec = readJson(fx.stateFile).items['#12'];
  assert.equal(rec.outcome, 'released');
  assert.ok(rec.reason.startsWith('environment: api down — '), rec.reason);
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('R9: a lock naming another id gets no environment check — failed, exit 3, lock left', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx, '#99');
  const r = await recordFailed(fx, null);
  assert.equal(r.status, 3);
  assert.equal(readJson(fx.stateFile).items['#12'].outcome, 'failed');
  assert.equal(fs.existsSync(fx.lockFile), true);
});

test('R10: record ok on a tracker project never calls health', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  let calls = 0;
  const routes = withHealth(fx, () => {
    calls += 1;
    return { body: { status: 'ok', bootedAt: BOOT_B } };
  });
  const r = await recordFailed(fx, routes, ['#12', 'ok', '--kind', 'execute']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls, 0);
  assert.equal(readJson(fx.stateFile).items['#12'].outcome, 'ok');
});

test('R11: a files project records failed with a hash and never asks the API', async (t) => {
  const fx = project(t);
  writeLockFile(fx, { host: 'h', verdict: { kind: 'execute', id: 'bug-1' }, base: 'main', at: ago(MIN) });
  const r = await recordFailed(fx, null, ['bug-1', 'failed', '--kind', 'execute', '--reason', 'boom']);
  assert.equal(r.status, 0, r.stderr);
  const rec = readJson(fx.stateFile).items['bug-1'];
  assert.equal(rec.outcome, 'failed');
  assert.equal(typeof rec.hash, 'string');
});

// --- lowRiskAutoMerge (execute verdicts only) -----------------------------

// The setting rides `tick.json` (machine-wide) and reaches the execute unit's args as `--low-risk-auto-merge`, marker last. The 180-minute floor exists because
// an armed execute holds the lock while it waits up to 45 minutes: a job with a shorter `--lock-ttl` would see that lock "recovered" under a live session.

function lowRiskFixture(t, setting) {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  if (setting !== undefined) fs.writeFileSync(fx.tickFile, JSON.stringify({ lowRiskAutoMerge: setting }));
  return fx;
}

test('lowRiskAutoMerge on: the flag precedes the marker and the line says true', async (t) => {
  const fx = lowRiskFixture(t, true);
  const v = await decide(fx, ['--dry-run']);
  assert.equal(v.verdict, 'execute');
  assert.equal(v.args, 'bug-1 --finish pr --low-risk-auto-merge [backlog-tick]');
  assert.equal(v.lowRiskAutoMerge, true);
  git(fx.root, 'branch', 'develop');
  const withBase = await decide(fx, ['--dry-run', '--base', 'develop']);
  assert.equal(withBase.args, 'bug-1 --finish pr --base develop --low-risk-auto-merge [backlog-tick]');
});

test('lowRiskAutoMerge off or absent: args unchanged, the field is false', async (t) => {
  for (const setting of [undefined, false]) {
    const v = await decide(lowRiskFixture(t, setting), ['--dry-run']);
    assert.equal(v.args, 'bug-1 --finish pr [backlog-tick]');
    assert.equal(v.lowRiskAutoMerge, false);
  }
});

test('lowRiskAutoMerge on with a lock TTL under 180 min is vetoed and says so; 180 keeps it', async (t) => {
  const fx = lowRiskFixture(t, true);
  const short = await decide(fx, ['--dry-run', '--lock-ttl', '120']);
  assert.equal(short.args, 'bug-1 --finish pr [backlog-tick]');
  assert.equal(short.lowRiskAutoMerge, 'off: lock TTL 120 min < 180');
  const floor = await decide(fx, ['--dry-run', '--lock-ttl', '180']);
  assert.equal(floor.args, 'bug-1 --finish pr --low-risk-auto-merge [backlog-tick]');
  assert.equal(floor.lowRiskAutoMerge, true);
});

test('lowRiskAutoMerge is absent from a groom and an idle verdict', async (t) => {
  const fx = project(t);
  item(fx, 'bug-4', BUG_RAW);
  commitAll(fx.root);
  fs.writeFileSync(fx.tickFile, JSON.stringify({ lowRiskAutoMerge: true }));
  const groom = await decide(fx, ['--dry-run']);
  assert.equal(groom.verdict, 'groom');
  assert.equal('lowRiskAutoMerge' in groom, false);
  const idle = await decide(project(t), ['--dry-run']);
  assert.equal(idle.verdict, 'idle');
  assert.equal('lowRiskAutoMerge' in idle, false);
});

test('lowRiskAutoMerge on: --dry-run and --peek print the field and take no lock', async (t) => {
  const fx = lowRiskFixture(t, true);
  const r = await peek(fx);
  assert.equal(r.status, 0);
  assert.equal(r.v.lowRiskAutoMerge, true);
  assert.equal(r.v.args, 'bug-1 --finish pr --low-risk-auto-merge [backlog-tick]');
  assert.equal(fs.existsSync(fx.lockFile), false);
  assert.equal((await decide(fx, ['--dry-run'])).lowRiskAutoMerge, true);
  assert.equal(fs.existsSync(fx.lockFile), false);
});

// --- #835: a failure another machine published on the issue --------------------------------------------------------------------------------------------
// Tick records are per machine; a tracker project's queue is shared. So `record … failed` publishes the failure as a `<!-- bm:tick-outcome -->` comment, the
// server maps the newest one onto the row as `tickOutcome`, and `decide` honours it exactly like a local record — same hash rule, same kind rule.

const TICK_OUTCOME_MARKER = '<!-- bm:tick-outcome -->';
const SHARED_BODY = '## Cause\n\nc\n\n## Fix\n\nf\n';
const shared = (over = {}) => ({ outcome: 'failed', kind: 'execute', hash: contentHash(SHARED_BODY), at: ago(MIN), host: 'other@box', ...over });

/** The JSON inside a rendered tick-outcome comment body. */
function outcomeJson(text) {
  assert.ok(text.startsWith(`${TICK_OUTCOME_MARKER}\n`), `marker first: ${text}`);
  return JSON.parse(/```json\s*\n([\s\S]*?)\n```/.exec(text)[1]);
}

// #910: a failure recorded before files were normalised holds the sha256 of the body's exact bytes, and must go on matching: a body GitHub's web form saved in
// CRLF, opening with a horizontal rule, is the one that looks like a CRLF item file.
const RULED_BODY = '---\r\nintro\r\n---\r\n## Cause\r\n\r\nc\r\n';
const RULED_HASH = createHash('sha256').update(RULED_BODY).digest('hex');

test('tracker: a CRLF body that opens with a rule keeps its exact-bytes hash in decide and in record', async (t) => {
  for (const [kind, groomed] of [['execute', true], ['groom', false]]) {
    const fx = project(t, { tracker: true });
    const row = apiItem(fx, 12, { groomed, tickOutcome: shared({ kind, hash: RULED_HASH }) });
    const v = await withApi(trackerRoutes(fx, [row], { bodies: { 'gh:futin/x#12': RULED_BODY } }), (port) => decide(fx, ['--dry-run'], { port }));
    assert.equal(v.verdict, 'idle', `${kind}: a recorded failure on these bytes was offered again`);
  }
  const fx = project(t, { tracker: true });
  takeLock(fx, '#12');
  const r = await recordFailed(fx, { ...publishRoutes(fx, []), '/api/items/body': { body: RULED_BODY } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readJson(fx.stateFile).items['#12'].hash, RULED_HASH);
});

test('tracker: decide skips a tracker item whose shared tickOutcome failed on the same body hash', async (t) => {
  const fx = project(t, { tracker: true });
  const pick = (outcome, body = SHARED_BODY) =>
    withApi(trackerRoutes(fx, [apiItem(fx, 12, { tickOutcome: outcome })], { bodies: { 'gh:futin/x#12': body } }), (port) => decide(fx, ['--dry-run'], { port }));
  assert.equal((await pick(shared())).verdict, 'idle');
  // a failed GROOM blocks execute too — that plan was never reviewed
  assert.equal((await pick(shared({ kind: 'groom' }))).verdict, 'idle');
  // a forgotten record skips nothing, and nor does a failure with no hash
  assert.equal((await pick(shared({ outcome: 'forgotten', hash: undefined }))).id, '#12');
  assert.equal((await pick(shared({ hash: undefined }))).id, '#12');
  // and the decide wrote nothing: a skip on another machine's failure is no record on this one
  assert.equal(fs.existsSync(fx.stateFile), false);
});

test('tracker: decide picks it once the body changes', async (t) => {
  const fx = project(t, { tracker: true });
  const routes = trackerRoutes(fx, [apiItem(fx, 12, { tickOutcome: shared() })], { bodies: { 'gh:futin/x#12': SHARED_BODY + 'edited\n' } });
  assert.equal((await withApi(routes, (port) => decide(fx, ['--dry-run'], { port }))).id, '#12');
});

test('tracker: a shared failed groom keeps the issue off the groom queue too', async (t) => {
  const fx = project(t, { tracker: true });
  const raw = '## Symptom\n\nx\n';
  const item = apiItem(fx, 4, { groomed: false, tickOutcome: shared({ kind: 'groom', hash: contentHash(raw) }) });
  const routes = trackerRoutes(fx, [item], { bodies: { 'gh:futin/x#4': raw } });
  assert.equal((await withApi(routes, (port) => decide(fx, ['--dry-run'], { port }))).verdict, 'idle');
  const edited = trackerRoutes(fx, [item], { bodies: { 'gh:futin/x#4': raw + 'more\n' } });
  assert.equal((await withApi(edited, (port) => decide(fx, ['--dry-run'], { port }))).verdict, 'groom');
});

test('tracker: a shared failure never counts toward this machine\'s breaker streak', async (t) => {
  const fx = project(t, { tracker: true });
  const routes = trackerRoutes(fx, [apiItem(fx, 12, { tickOutcome: shared() })], { bodies: { 'gh:futin/x#12': SHARED_BODY } });
  assert.equal((await withApi(routes, (port) => decide(fx, [], { port }))).verdict, 'idle');
  const status = await tick(fx, ['status', '--json']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).breaker.streak, 0);
});

/** Tracker routes for `record`/`forget`: the item, its body, and a `/api/items/comment` that records every POST into `posts` and answers `status`. */
function publishRoutes(fx, posts, { status = 201, items = [apiItem(fx, 12)] } = {}) {
  return {
    ...withHealth(fx, { body: { status: 'ok', bootedAt: BOOT_A } }, items),
    '/api/items/body': { body: SHARED_BODY },
    '/api/items/comment': (_url, req) => {
      posts.push(req);
      return { status, body: status < 300 ? { commentId: 7, url: 'https://github.com/futin/x/issues/12#issuecomment-7' } : { error: 'boom' } };
    },
  };
}

test('tracker: record failed POSTs one tick-outcome comment carrying the hash record stored', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  const posts = [];
  const r = await recordFailed(fx, publishRoutes(fx, posts));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].method, 'POST');
  assert.equal(posts[0].body.project, fx.root);
  assert.equal(posts[0].body.id, '#12');
  const json = outcomeJson(posts[0].body.body);
  const rec = readJson(fx.stateFile).items['#12'];
  assert.deepEqual(
    { v: json.v, outcome: json.outcome, kind: json.kind, hash: json.hash, reason: json.reason },
    { v: 1, outcome: 'failed', kind: 'execute', hash: rec.hash, reason: 'boom' },
  );
  assert.equal(json.hash, contentHash(SHARED_BODY));
  assert.equal(typeof json.host, 'string');
  assert.ok(!Number.isNaN(Date.parse(json.at)), json.at);
});

test('tracker: a refused publish still exits 0 and says other machines may run it again', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  const posts = [];
  const r = await recordFailed(fx, publishRoutes(fx, posts, { status: 500 }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(posts.length, 1);
  assert.match(r.stderr, /tick\.mjs: could not publish the failure of #12 to the tracker \(500\); other machines may run it again/);
  assert.equal(readJson(fx.stateFile).items['#12'].outcome, 'failed');
});

test('tracker: record ok and an environment release publish nothing', async (t) => {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  const posts = [];
  const routes = publishRoutes(fx, posts);
  const ok = await withApi(routes, (port) => tick(fx, ['record', '#12', 'ok', '--kind', 'execute'], { port }));
  assert.equal(ok.status, 0, ok.stderr);
  takeLock(fx);
  const released = await recordFailed(fx, { ...routes, '/api/health': { body: { status: 'ok', bootedAt: BOOT_B } } });
  assert.equal(released.status, 0, released.stderr);
  assert.equal(readJson(fx.stateFile).items['#12'].outcome, 'released');
  assert.equal(posts.length, 0);
});

test('tracker: forget with only a shared record posts forgotten and exits 0', async (t) => {
  const fx = project(t, { tracker: true });
  const posts = [];
  const routes = publishRoutes(fx, posts, { items: [apiItem(fx, 12, { tickOutcome: shared() })] });
  const r = await withApi(routes, (port) => tick(fx, ['forget', '12'], { port }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.id, '#12');
  const json = outcomeJson(posts[0].body.body);
  assert.equal(json.outcome, 'forgotten');
  assert.equal(json.kind, 'execute');
  assert.equal('hash' in json, false);
});

test('tracker: forget with neither record exits 1; a refused forgotten post exits 1', async (t) => {
  const fx = project(t, { tracker: true });
  const posts = [];
  const none = await withApi(publishRoutes(fx, posts), (port) => tick(fx, ['forget', '12'], { port }));
  assert.equal(none.status, 1);
  assert.match(none.stderr, /nothing recorded for #12/);
  assert.equal(posts.length, 0);
  const refused = await withApi(publishRoutes(fx, posts, { status: 500, items: [apiItem(fx, 12, { tickOutcome: shared() })] }), (port) =>
    tick(fx, ['forget', '12'], { port }),
  );
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /could not clear the shared record of #12/);
});

// Both records, made the way they arise: this machine recorded the failure, and the server mapped its comment onto the row (#1064).
async function bothRecords(t, status) {
  const fx = project(t, { tracker: true });
  takeLock(fx);
  const recorded = await recordFailed(fx, publishRoutes(fx, []));
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(readJson(fx.stateFile).items['#12'].outcome, 'failed');
  const posts = [];
  const routes = publishRoutes(fx, posts, { status, items: [apiItem(fx, 12, { tickOutcome: shared() })] });
  const r = await withApi(routes, (port) => tick(fx, ['forget', '12'], { port }));
  return { fx, posts, r };
}

test('tracker: forget with a local and a shared record clears both', async (t) => {
  const { fx, posts, r } = await bothRecords(t, 201);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'forgot #12 on every machine\n');
  assert.equal(posts.length, 1);
  assert.equal(outcomeJson(posts[0].body.body).outcome, 'forgotten');
  assert.equal('#12' in readJson(fx.stateFile).items, false);
});

test('tracker: forget with both records and a refused post exits 1 and says only this machine forgot it', async (t) => {
  const { fx, posts, r } = await bothRecords(t, 500);
  assert.equal(r.status, 1);
  assert.equal(posts.length, 1);
  assert.ok(r.stderr.includes('(500); forgot it on this machine only — other machines still skip it'), r.stderr);
  assert.equal(r.stdout, '');
  assert.equal('#12' in readJson(fx.stateFile).items, false);
});

test('tracker: forget with a local record and a forgotten shared one posts nothing', async (t) => {
  const fx = project(t, { tracker: true });
  assert.equal((await tick(fx, ['record', '12', 'ok', '--kind', 'groom'])).status, 0);
  const posts = [];
  const routes = publishRoutes(fx, posts, { items: [apiItem(fx, 12, { tickOutcome: shared({ outcome: 'forgotten', hash: undefined }) })] });
  const r = await withApi(routes, (port) => tick(fx, ['forget', '12'], { port }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(posts.length, 0);
});

// #886: a tick the dashboard killed never reaches `record`, so the recovery that records its failure publishes it too.
const killedLock = (over = {}) => ({ ...staleLock('execute', '#12'), bootedAt: BOOT_A, ...over });

test('tracker: a recovered killed tick is published on the issue, with the hash record would have used', async (t) => {
  const fx = project(t, { tracker: true });
  writeLockFile(fx, killedLock());
  const posts = [];
  const v = await withApi(publishRoutes(fx, posts), (port) => decide(fx, [], { port }));
  assert.equal(v.verdict, 'recover');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.project, fx.root);
  assert.equal(posts[0].body.id, '#12');
  const json = outcomeJson(posts[0].body.body);
  assert.deepEqual(
    { v: json.v, outcome: json.outcome, kind: json.kind, hash: json.hash, reason: json.reason },
    { v: 1, outcome: 'failed', kind: 'execute', hash: contentHash(SHARED_BODY), reason: 'killed at timeout' },
  );
  assert.equal(readJson(fx.stateFile).items['#12'].hash, json.hash);
  assert.equal(fs.existsSync(fx.lockFile), false);
});

test('tracker: a recovery publishes nothing on a dry run, a peek, a body it cannot read, or an API that restarted under the tick', async (t) => {
  const posts = [];
  for (const args of [['--dry-run'], ['--peek']]) {
    const fx = project(t, { tracker: true });
    writeLockFile(fx, killedLock());
    const v = await withApi(publishRoutes(fx, posts), (port) => decide(fx, args, { port }));
    assert.equal(v.verdict, 'recover');
    assert.equal(posts.length, 0, args[0]);
  }
  const unread = project(t, { tracker: true });
  writeLockFile(unread, killedLock());
  const routes = { ...publishRoutes(unread, posts), '/api/items/body': { status: 500, body: { error: 'boom' } } };
  assert.equal((await withApi(routes, (port) => decide(unread, [], { port }))).verdict, 'recover');
  assert.equal(posts.length, 0, 'no hash');
  const restarted = project(t, { tracker: true });
  writeLockFile(restarted, killedLock({ bootedAt: BOOT_B }));
  assert.equal((await withApi(publishRoutes(restarted, posts), (port) => decide(restarted, [], { port }))).verdict, 'recover');
  assert.equal(posts.length, 0, 'restarted');
  // the local record does not change with it: still failed, still hashed
  const rec = readJson(restarted.stateFile).items['#12'];
  assert.equal(rec.outcome, 'failed');
  assert.equal(rec.reason, 'killed at timeout');
  assert.equal(rec.hash, contentHash(SHARED_BODY));
});

test('files: a recovery publishes nothing, even with the API up', async (t) => {
  const fx = project(t);
  item(fx, 'bug-3', BUG_RAW);
  writeLockFile(fx, { ...staleLock('groom', 'bug-3'), bootedAt: BOOT_A });
  const posts = [];
  assert.equal((await withApi(publishRoutes(fx, posts, { items: [] }), (port) => decide(fx, [], { port }))).verdict, 'recover');
  assert.equal(posts.length, 0);
});

test('tracker: a refused publish leaves the recover verdict and exit 0, with one warning', async (t) => {
  const fx = project(t, { tracker: true });
  writeLockFile(fx, killedLock());
  const posts = [];
  const r = await withApi(publishRoutes(fx, posts, { status: 500 }), (port) => tick(fx, ['decide'], { port }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.v.verdict, 'recover');
  assert.equal(posts.length, 1);
  assert.equal(r.stderr, 'tick.mjs: could not publish the failure of #12 to the tracker (500); other machines may run it again\n');
  assert.equal(readJson(fx.stateFile).items['#12'].outcome, 'failed');
  assert.equal(fs.existsSync(fx.lockFile), false);
});

// --- #913: every program this tool starts has a time limit -----------------------------------------------------------------------------------------------

// `tick.mjs` runs `main` on import (it has no entry guard), so its runner is exercised in a child and what it did comes back as JSON.
test('the runner refuses a call without a limit, kills a late child by name, and hands back a failure that came in time', () => {
  const code = `
    const { runBounded } = await import(${JSON.stringify(SCRIPT)});
    const said = (fn) => { try { const r = fn(); return { status: r.status, stderr: r.stderr, timedOut: r.timedOut }; } catch (e) { return e.message; } };
    console.log(JSON.stringify([
      said(() => runBounded('git', ['--version'], { encoding: 'utf8' })),
      said(() => runBounded('sleep', ['30'], { timeout: 300 })),
      said(() => runBounded('sleep', ['30'], { timeout: 300 }, { timeoutAsResult: true })),
      said(() => runBounded('sh', ['-c', 'echo said >&2; exit 3'], { encoding: 'utf8', timeout: 20_000 })),
    ]));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  const [bare, late, asResult, failed] = JSON.parse(r.stdout);
  assert.equal(bare, 'git was started without a time limit');
  assert.equal(late, 'sleep 30 did not finish within 300 ms');
  assert.deepEqual([asResult.status, asResult.timedOut], [null, 'sleep 30 did not finish within 300 ms']);
  assert.deepEqual([failed.status, failed.stderr, failed.timedOut], [3, 'said\n', null]);
});

/** A `git` beside the fake `gh`, hanging on any call that contains `pattern`; `exec`, so the limit kills the sleep itself. */
function hangGit(t, fx, pattern) {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(fx.ghDir, 'git'), `#!/bin/sh\ncase "$*" in *"${pattern}"*) exec sleep 30;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  process.env.BM_SPAWN_TIMEOUT_MS = '2000';
  t.after(() => delete process.env.BM_SPAWN_TIMEOUT_MS);
}

// `show` is the sharp one: a blob that could not be read is an item that is not committed, so before #913 a git killed at a limit would have come out as
// "no ready bug or task" — an answer, exit 0, about a backlog nobody read. The others are "not a git repository", "base … is not a local branch" and "no
// marker in any linked worktree".
for (const pattern of ['show main:', 'rev-parse --git-dir', 'show-ref', 'worktree list']) {
  test(`decide exits 2 and takes no lock when \`git ${pattern}\` hangs`, { timeout: 20_000 }, async (t) => {
    const fx = project(t);
    item(fx, 'bug-1', BUG_READY);
    commitAll(fx.root);
    hangGit(t, fx, pattern);

    const r = await tick(fx, ['decide']);
    assert.equal(r.status, 2, r.stdout);
    assert.equal(r.stdout, '', 'no verdict: a verdict is an answer');
    assert.match(r.stderr, /^tick\.mjs: git .* did not finish within 2 s\n$/);
    assert.equal(fs.existsSync(fx.lockFile), false);
  });
}

test('a git that hangs while a killed tick is recovered exits 2 and puts the stale lock back', { timeout: 20_000 }, async (t) => {
  const fx = project(t);
  item(fx, 'bug-1', BUG_READY);
  commitAll(fx.root);
  writeLockFile(fx, { host: 'h', verdict: { kind: 'execute', id: 'bug-1' }, base: 'main', at: ago(1000 * MIN) });
  const before = fs.readFileSync(fx.lockFile, 'utf8');
  hangGit(t, fx, 'ls-tree');

  const r = await tick(fx, ['decide']);
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /ls-tree .* did not finish within 2 s/);
  assert.equal(fs.readFileSync(fx.lockFile, 'utf8'), before, 'the next tick tries the recovery again');
  assert.equal(fs.existsSync(fx.stateFile), false, 'nothing recorded about an item nobody could read');
});
