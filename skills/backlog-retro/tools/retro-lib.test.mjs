// Module-level cases for backlog-retro's lib/. These live at the `tools/`
// level rather than beside the modules they cover because `pnpm run
// test:skills` globs `skills/*/tools/*.test.mjs` — a file under `tools/lib/`
// would never be run, which is the same as not existing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { claudeProjectKey, claudeProjectsRoot, decodeProjectDir, orchHome, projectDir, readRegistryNames, registryFile, retroHome } from './lib/paths.mjs';

// --- Task 1: paths -------------------------------------------------------

test('claudeProjectKey mirrors Claude Code’s own project directory key', () => {
  // Both spellings observed on this machine: a plain project root, and a
  // linked worktree under `.worktrees/`, whose leading dot becomes a second
  // dash — which is why the key is a replacement of BOTH `/` and `.` and
  // not a `split('/').join('-')`.
  assert.equal(claudeProjectKey('/Users/a/Documents/custom-projects/backlog-manager'), '-Users-a-Documents-custom-projects-backlog-manager');
  assert.equal(claudeProjectKey('/Users/a/x/.worktrees/bug-26'), '-Users-a-x--worktrees-bug-26');
  // #707: every character outside [A-Za-z0-9-] becomes a dash, `_` included — the slug Claude Code writes for a checkout under
  // /home/futin_ubuntu/ has no underscore in it, and the old `/`-and-`.` rule produced a directory that never exists.
  assert.equal(claudeProjectKey('/home/futin_ubuntu/custom-projects/backlog-manager'), '-home-futin-ubuntu-custom-projects-backlog-manager');
  assert.equal(claudeProjectKey('/home/a_b/x/.worktrees/bug-26'), '-home-a-b-x--worktrees-bug-26');
});

test('projectDir and decodeProjectDir round-trip a project path', () => {
  const dir = projectDir('/h', '/Users/a/p');
  assert.ok(dir.endsWith('%2FUsers%2Fa%2Fp'), dir);
  assert.equal(decodeProjectDir(path.basename(dir)), '/Users/a/p');
});

test('every home honours its own env override, and falls back under the home directory', (t) => {
  // All four are pinned BY NAME, not merely exercised through the CLI. The
  // override is the reason a test can run at all: `orchHome()` reading the
  // ambient environment would point a sweep at the developer's real run
  // state, and `retroHome()` doing so would let `record` write into their
  // real history. `registryFile()` and `claudeProjectsRoot()` are the two
  // reads that are easy to forget the tool even performs — which is exactly
  // why they are listed here beside the two nobody forgets.
  const keys = {
    BM_ORCH_HOME: orchHome,
    BM_RETRO_HOME: retroHome,
    BM_REGISTRY_FILE: registryFile,
    BM_CLAUDE_PROJECTS: claudeProjectsRoot
  };
  const before = Object.fromEntries(Object.keys(keys).map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const defaults = {
    BM_ORCH_HOME: path.join(os.homedir(), '.backlog-manager', 'orchestrator'),
    BM_RETRO_HOME: path.join(os.homedir(), '.backlog-manager', 'retro'),
    BM_REGISTRY_FILE: path.join(os.homedir(), '.backlog-manager', 'registry.json'),
    BM_CLAUDE_PROJECTS: path.join(os.homedir(), '.claude', 'projects')
  };
  // CLAUDE_CONFIG_DIR moves `claudeProjectsRoot()`'s default (#707), so it is unset around the defaults and restored after.
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  t.after(() => {
    if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = configDir;
  });
  delete process.env.CLAUDE_CONFIG_DIR;
  for (const [key, fn] of Object.entries(keys)) {
    process.env[key] = `/tmp/pinned-${key}`;
    assert.equal(fn(), `/tmp/pinned-${key}`);
    delete process.env[key];
    assert.equal(fn(), defaults[key]);
  }
});

test('claudeProjectsRoot follows CLAUDE_CONFIG_DIR, and BM_CLAUDE_PROJECTS still wins over it', (t) => {
  // The same precedence as backlog.mjs's `claudeConfigDir` (#707): a machine with CLAUDE_CONFIG_DIR set keeps its transcripts there, and a retro that
  // looked under ~/.claude/projects instead would read every driver as `not-found`. The retro's own override stays on top, for tests.
  const before = { BM_CLAUDE_PROJECTS: process.env.BM_CLAUDE_PROJECTS, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  delete process.env.BM_CLAUDE_PROJECTS;
  process.env.CLAUDE_CONFIG_DIR = '/tmp/cc';
  assert.equal(claudeProjectsRoot(), '/tmp/cc/projects');
  process.env.CLAUDE_CONFIG_DIR = '';
  assert.equal(claudeProjectsRoot(), path.join(os.homedir(), '.claude', 'projects'));
  process.env.CLAUDE_CONFIG_DIR = '/tmp/cc';
  process.env.BM_CLAUDE_PROJECTS = '/tmp/pinned';
  assert.equal(claudeProjectsRoot(), '/tmp/pinned');
});

test('readRegistryNames maps every registered path to its name, and never throws', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-reg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'registry.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      projects: [
        { name: 'alpha', path: '/Users/a/alpha', createdAt: '2026-01-01T00:00:00.000Z' },
        { name: 'beta', path: '/Users/a/beta', createdAt: '2026-01-02T00:00:00.000Z' }
      ]
    })
  );
  const names = readRegistryNames(file);
  assert.equal(names.size, 2);
  assert.equal(names.get('/Users/a/alpha'), 'alpha');
  assert.equal(names.get('/Users/a/beta'), 'beta');
  // A registry that is missing, or garbage, must not stop a sweep: the names
  // are decoration beside a path the sweep already knows.
  assert.equal(readRegistryNames(path.join(dir, 'nope.json')).size, 0);
  fs.writeFileSync(path.join(dir, 'bad.json'), 'not json {');
  assert.equal(readRegistryNames(path.join(dir, 'bad.json')).size, 0);
});

// --- Task 2: run files ---------------------------------------------------

const T0 = Date.parse('2026-09-01T10:00:00Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();

test('stageSpans differences consecutive stamps and keeps queue wait out of the pipeline', async () => {
  const { stageSpans } = await import('./lib/run-files.mjs');
  const { stages, queueWaitMin } = stageSpans({
    pending: at(0),
    preflight: at(2),
    dispatched: at(2.5),
    inspecting: at(22.5),
    reviewing: at(23),
    fixing: at(29),
    verifying: at(51),
    merging: at(53),
    merged: at(53.2)
  });
  // `pending` is queue wait, never pipeline time, and the TERMINAL stamp
  // opens no span at all — so nine stamps yield seven from-stage keys.
  assert.equal(queueWaitMin, 2);
  assert.deepEqual(Object.keys(stages).sort(), ['dispatched', 'fixing', 'inspecting', 'merging', 'preflight', 'reviewing', 'verifying']);
  assert.equal(stages.dispatched, 20);
  assert.equal(stages.fixing, 22);
  assert.equal(stages.merging, 0.2);
});

test('stageSpans sorts by time, not by key order', async () => {
  const { stageSpans } = await import('./lib/run-files.mjs');
  const { stages, queueWaitMin } = stageSpans({
    merged: at(53.2),
    fixing: at(29),
    pending: at(0),
    preflight: at(2),
    verifying: at(51)
  });
  assert.equal(queueWaitMin, 2);
  assert.equal(stages.preflight, 27);
  assert.equal(stages.fixing, 22);
  assert.equal(stages.verifying, 2.2);
});

test('verificationFailures strips ANSI and extracts files, test names and error lines', async () => {
  const { verificationFailures } = await import('./lib/run-files.mjs');
  const tail = [
    '\x1b[31mFAIL\x1b[0m test/agents/agents-origin-guard.test.ts',
    '  ● the agents POST guard › 403s an Origin: null POST to plan',
    'sh: jest: command not found'
  ].join('\n');
  assert.deepEqual(verificationFailures(tail), {
    files: ['test/agents/agents-origin-guard.test.ts'],
    tests: ['the agents POST guard › 403s an Origin: null POST to plan'],
    errors: ['sh: jest: command not found']
  });
});

// A real failing tail is thousands of lines, and what this returns is stored in the record and quoted in the report: three error lines, the FIRST three, and
// 120 characters of a test name. A name of exactly 120 is whole.
test('verificationFailures keeps the first three error lines and 120 characters of a test name', async () => {
  const { verificationFailures } = await import('./lib/run-files.mjs');
  const whole = 'w'.repeat(120);
  const tail = [`  ● ${whole}`, `  ● ${'c'.repeat(120)}X`, 'TypeError: one', 'a line that is not one', '  Cannot find module two', 'ENOENT: three', 'Timeout four', 'Error: five'];
  assert.deepEqual(verificationFailures(tail.join('\n')), {
    files: [],
    tests: [whole, 'c'.repeat(120)],
    errors: ['TypeError: one', 'Cannot find module two', 'ENOENT: three']
  });
});

// --- Task 3: session logs ------------------------------------------------

// A stream-json transcript in the shape `claude -p --output-format
// stream-json` actually writes, mirrored from this machine's own
// `logs/bug-10.jsonl`: hook events, an `init` event carrying the session
// id, one `assistant` event per turn with `message.usage`, and a final
// `result` event.
function writeLog(file, { contexts = [], result, sessionId = 'sess-x' } = {}) {
  const lines = [JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, cwd: '/tmp' })];
  for (const total of contexts) {
    // Split so cache_read + cache_creation + input adds up to the sample —
    // the three fields the tool sums for "context at this turn".
    const input = 2;
    const cacheCreation = 1000;
    const cacheRead = total - input - cacheCreation;
    lines.push(
      JSON.stringify({
        type: 'assistant',
        session_id: sessionId,
        message: {
          usage: {
            input_tokens: input,
            cache_creation_input_tokens: cacheCreation,
            cache_read_input_tokens: cacheRead,
            output_tokens: 10
          }
        }
      })
    );
  }
  if (result) lines.push(JSON.stringify({ type: 'result', session_id: sessionId, ...result }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

test('classifyLog reads the dispatch slot out of the file name', async () => {
  const { classifyLog } = await import('./lib/sessions.mjs');
  assert.deepEqual(classifyLog('bug-26.jsonl'), { itemId: 'bug-26', kind: 'execute', loop: null });
  assert.deepEqual(classifyLog('task-6-fix-2.jsonl'), { itemId: 'task-6', kind: 'fix', loop: 2 });
  assert.deepEqual(classifyLog('bug-4-retry-1.jsonl'), { itemId: 'bug-4', kind: 'retry', loop: 1 });
  assert.deepEqual(classifyLog('bug-4-limit-1.jsonl'), { itemId: 'bug-4', kind: 'limit', loop: 1 });
  // The sidecars beside a transcript are not transcripts.
  assert.equal(classifyLog('bug-26.err'), null);
  assert.equal(classifyLog('bug-26.pid'), null);
  assert.equal(classifyLog('notes.jsonl'), null);
});

test('classifyLog reads a tracker item’s bare-number id, and still refuses its sidecars', async () => {
  const { classifyLog } = await import('./lib/sessions.mjs');
  // A tracker item's id reaches the run file, and so every sidecar path, without its `#` — `logs/18.jsonl`, never `logs/#18.jsonl` (#223).
  assert.deepEqual(classifyLog('18.jsonl'), { itemId: '18', kind: 'execute', loop: null });
  assert.deepEqual(classifyLog('18-fix-2.jsonl'), { itemId: '18', kind: 'fix', loop: 2 });
  assert.deepEqual(classifyLog('18-retry-1.jsonl'), { itemId: '18', kind: 'retry', loop: 1 });
  assert.deepEqual(classifyLog('18-limit-2.jsonl'), { itemId: '18', kind: 'limit', loop: 2 });
  assert.equal(classifyLog('18.err'), null);
  assert.equal(classifyLog('18.pid'), null);
  // No writer ever puts a `#` in a path, so a file carrying one is a file nobody wrote and must not classify as an item.
  assert.equal(classifyLog('#18.jsonl'), null);
});

test('readSession reads the result event, the context envelope and the session id', async (t) => {
  const { readSession } = await import('./lib/sessions.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = writeLog(path.join(dir, 'bug-26.jsonl'), {
    contexts: [60000, 55000, 70000, 40000, 120000],
    sessionId: 'sess-26',
    result: {
      total_cost_usd: 5.4632055,
      num_turns: 66,
      duration_ms: 824747,
      usage: {
        input_tokens: 126,
        cache_creation_input_tokens: 129875,
        cache_read_input_tokens: 6880201,
        output_tokens: 28949
      },
      modelUsage: { 'claude-opus-5[1m]': { costUSD: 5.46 } },
      permission_denials: [{}, {}],
      is_error: false,
      result: 'done'
    }
  });
  const s = readSession(file, { itemId: 'bug-26', kind: 'execute', loop: null });
  assert.equal(s.result.costUsd, 5.4632055);
  assert.equal(s.result.turns, 66);
  assert.equal(s.result.durationMs, 824747);
  assert.equal(s.result.denials, 2);
  assert.equal(s.result.model, 'claude-opus-5[1m]');
  assert.equal(s.result.terminated, 'ok');
  assert.equal(s.result.cacheRead, 6880201);
  // `floor` is the smallest of the FIRST THREE samples — the session's
  // standing context once it has loaded, before the work grew it. The
  // fourth sample is DELIBERATELY lower than all three: a compaction drops
  // the window mid-session, and a floor taken over the whole run would
  // report that trough as the standing toll it never was.
  assert.deepEqual(s.context, { floor: 55000, peak: 120000, messages: 5 });
  assert.equal(s.sessionId, 'sess-26');
});

test('readSession separates a spend limit from any other error', async (t) => {
  const { readSession } = await import('./lib/sessions.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const limit = writeLog(path.join(dir, 'a-1.jsonl'), {
    contexts: [10],
    result: { is_error: true, result: "You've hit your individual spend limit for this period." }
  });
  assert.equal(readSession(limit, {}).result.terminated, 'spend-limit');
  const other = writeLog(path.join(dir, 'a-2.jsonl'), {
    contexts: [10],
    result: { is_error: true, result: 'API error 500' }
  });
  assert.equal(readSession(other, {}).result.terminated, 'error');
});

// #1029: the CLI reports the account usage limit as a 429 on the result or a `rate_limit` error on the last assistant event, and never says "spend limit".
// `test/guards/usage-limit-twin.test.ts` holds this rule to orchestrate.mjs's `detectUsageLimit`.
test('readSession names a usage-limit apart from a spend limit and any other error', async (t) => {
  const { readSession } = await import('./lib/sessions.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const terminated = (...events) => {
    const file = path.join(dir, 'a-1.jsonl');
    fs.writeFileSync(file, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
    return readSession(file, {}).result.terminated;
  };
  const limited = { type: 'assistant', message: {}, error: 'rate_limit' };
  const clean = { type: 'assistant', message: {} };
  const failed = (fields = {}) => ({ type: 'result', is_error: true, ...fields });

  assert.equal(terminated(clean, failed({ api_error_status: 429 })), 'usage-limit', 'a 429');
  assert.equal(terminated(limited, failed()), 'usage-limit', 'a rate_limit assistant error without a 429');
  assert.equal(terminated(limited, failed({ api_error_status: 429, result: "You've hit your spend limit" })), 'spend-limit', 'a spend limit with a 429');
  assert.equal(terminated(clean, failed({ api_error_status: 500 })), 'error', 'a 500');
  assert.equal(terminated(limited, clean, failed()), 'error', 'a rate_limit the session recovered from');
});

test('readSession reports a killed session as result: null but still measures its context', async (t) => {
  const { readSession } = await import('./lib/sessions.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = writeLog(path.join(dir, 'a-3.jsonl'), { contexts: [10000, 20000, 30000] });
  const s = readSession(file, {});
  assert.equal(s.result, null);
  assert.deepEqual(s.context, { floor: 10000, peak: 30000, messages: 3 });
  // The id still comes off the init event — a killed session is still a
  // session somebody can go and read.
  assert.equal(s.sessionId, 'sess-x');
});

test('readSession skips a malformed line rather than giving up on the file', async (t) => {
  const { readSession } = await import('./lib/sessions.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a-4.jsonl');
  writeLog(file, { contexts: [1000], result: { total_cost_usd: 1, num_turns: 2, is_error: false } });
  fs.writeFileSync(file, `not json at all {\n${fs.readFileSync(file, 'utf8')}`);
  assert.equal(readSession(file, {}).result.costUsd, 1);
});

// --- Task 4: reviews and totals -----------------------------------------

test('readReviews pulls the verdict, the pass number and the two excerpts', async (t) => {
  const { readReviews } = await import('./lib/reviews.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rev-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  const write = (name, body) => fs.writeFileSync(path.join(dir, 'reviews', name), body);

  write(
    'bug-21-2.md',
    [
      '# Review — bug-21 (backlog/bug-21)',
      '',
      'verdict: fix',
      '',
      '## Critical',
      '',
      'None.',
      '',
      '## Important',
      '',
      '- x:1 — the comment says the opposite',
      '',
      '## Minor',
      '',
      '- y',
      ''
    ].join('\n')
  );
  write('bug-22-1.md', ['# Review', '', 'verdict: approve', '', '## Critical', '', 'None.', ''].join('\n'));
  write('bug-23-1.md', ['# Review', '', '## Critical', '', 'None.', ''].join('\n'));
  write('notes.md', 'ignored');

  const reviews = readReviews(dir, '/P');
  assert.equal(reviews.length, 3);

  const fixed = reviews.find((r) => r.itemId === 'bug-21');
  assert.equal(fixed.pass, 2);
  assert.equal(fixed.verdict, 'fix');
  // A section reading `None.` is EMPTY, not the literal word — otherwise
  // every approving review would look like it carried a finding.
  assert.equal(fixed.critical, '');
  assert.equal(fixed.important, '- x:1 — the comment says the opposite');
  // The key is the shape labels.json uses: `<project>/reviews/<file>`.
  assert.equal(fixed.file, '/P/reviews/bug-21-2.md');

  // Excerpts exist for a `fix` verdict alone — there is nothing to label on
  // an approving review, and carrying its (empty) sections would put a row
  // in front of the session that has no judgement to make.
  const approved = reviews.find((r) => r.itemId === 'bug-22');
  assert.equal(approved.verdict, 'approve');
  assert.ok(!('critical' in approved));
  assert.ok(!('important' in approved));

  assert.equal(reviews.find((r) => r.itemId === 'bug-23').verdict, null);
});

test('readReviews reads a tracker item’s review, named by its bare number', async (t) => {
  const { readReviews } = await import('./lib/reviews.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rev-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'reviews', '18-1.md'), ['# Review — #18 (backlog/18)', '', 'verdict: pass', ''].join('\n'));
  // Not a review: a bare id with no pass number.
  fs.writeFileSync(path.join(dir, 'reviews', '18.md'), 'verdict: pass\n');

  const reviews = readReviews(dir, '/P');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].itemId, '18');
  assert.equal(reviews[0].pass, 1);
  assert.equal(reviews[0].verdict, 'pass');
});

test('readReviews lifts the drift-tagged Minor entries out of an approving review, and nothing else', async (t) => {
  // #559: the reviewer demotes prose-only drift to Minor with a literal `drift: ` tag, and a review whose only findings were demoted approves — so the
  // approving review is where most of them live.
  const { readReviews } = await import('./lib/reviews.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rev-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'reviews', 'bug-30-1.md'),
    [
      '# Review — bug-30 (group 1 of 1)',
      '',
      'verdict: approve',
      '',
      '## Critical',
      'none',
      '',
      '## Minor',
      '- README.md:3 — drift: says nine skills, there are ten',
      '- server/x.ts:9 — unused import',
      '- drift: PLAN.md figure is stale',
      '  more text',
      '- docs/a.md:1 — Drift: capitalised',
      '- docs/b.md:2 — [docs] drift: a kind-tagged entry (#531)',
      '- [docs] drift: an item-level kind-tagged entry',
      '- docs/c.md:3 — [docs] stale but untagged as drift',
      '',
      '## Checked and clean',
      '- drift: not a Minor at all',
      ''
    ].join('\n')
  );
  const [review] = readReviews(dir, '/P');
  // Case-sensitive tag, continuation line ignored, untagged entry dropped, a `[<kind>] ` ahead of the tag allowed, and the section ends at the next heading.
  assert.deepEqual(review.driftMinors, [
    'README.md:3 — drift: says nine skills, there are ten',
    'drift: PLAN.md figure is stale',
    'docs/b.md:2 — [docs] drift: a kind-tagged entry (#531)',
    '[docs] drift: an item-level kind-tagged entry',
  ]);
});

test('readReviews lifts drift-tagged Minors from a fix review and still extracts its excerpts', async (t) => {
  const { readReviews } = await import('./lib/reviews.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rev-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'reviews', 'bug-31-1.md'),
    [
      '# Review',
      '',
      'verdict: fix',
      '',
      '## Critical',
      '- a.ts:1 — inverted',
      '',
      '## Important',
      '- b.ts:2 — missing test',
      '',
      '## Minor',
      '- c.md:4 — drift: stale date',
      ''
    ].join('\n')
  );
  const [review] = readReviews(dir, '/P');
  assert.deepEqual(review.driftMinors, ['c.md:4 — drift: stale date']);
  assert.equal(review.critical, '- a.ts:1 — inverted');
  assert.equal(review.important, '- b.ts:2 — missing test');
});

test('readReviews reads an empty or missing Minor section as no drift, and gives an unfinished review no key', async (t) => {
  const { readReviews } = await import('./lib/reviews.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rev-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  const write = (name, lines) => fs.writeFileSync(path.join(dir, 'reviews', name), lines.join('\n'));
  write('bug-40-1.md', ['verdict: approve', '', '## Minor', '', 'None.', '']);
  write('bug-41-1.md', ['verdict: approve', '', '## Critical', 'none', '']);
  write('bug-42-1.md', ['# Review', '', '## Minor', '- drift: x', '']);
  const byId = Object.fromEntries(readReviews(dir, '/P').map((r) => [r.itemId, r]));
  assert.deepEqual(byId['bug-40'].driftMinors, []);
  assert.deepEqual(byId['bug-41'].driftMinors, []);
  assert.ok(!('driftMinors' in byId['bug-42']));
});

test('readVerifyStatus reads the exit code the run recorded, or null', async (t) => {
  const { readVerifyStatus } = await import('./lib/reviews.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-ver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'verify', 'bug-1.status'), '0\n');
  fs.writeFileSync(path.join(dir, 'verify', 'bug-2.status'), '1');
  const live = { file: path.join(dir, 'run.json'), current: true };
  assert.equal(readVerifyStatus(dir, 'bug-1', live), 0);
  assert.equal(readVerifyStatus(dir, 'bug-2', live), 1);
  assert.equal(readVerifyStatus(dir, 'bug-3', live), null);
});

// #720: the run writes `echo $? > verify/<id>.status`, and the shell truncates before it writes — so a run cut off there leaves an empty file, which
// `Number('')` used to read as 0, a pass. Only the digits `$?` can write are an exit code; everything else is "not derivable here".
test('readVerifyStatus reads only a bare exit code; empty, whitespace or any other number shape is null', async (t) => {
  const { readVerifyStatus } = await import('./lib/reviews.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-ver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
  const live = { file: path.join(dir, 'run.json'), current: true };
  const cases = [
    ['', null],
    ['  \n', null],
    ['0\n', 0],
    ['1', 1],
    ['137\n', 137],
    ['0x0', null],
    ['1.5', null],
    ['-1', null],
  ];
  for (const [i, [text, expected]] of cases.entries()) {
    fs.writeFileSync(path.join(dir, 'verify', `bug-${i}.status`), text);
    assert.equal(readVerifyStatus(dir, `bug-${i}`, live), expected, JSON.stringify(text));
  }
});

// #270 row 8. Two runs that both worked `bug-1` each left a `verify/bug-1.status`, one per sidecar directory: the older run's under `runs/run-A/` (it
// failed), the newer's under `runs/run-B/` (it passed), and the live run has not verified `bug-1` at all. Keyed by item id alone, every one of the three
// read whichever root `sidecarRoots` listed first that had the file — `run-A`'s `1` — so run B's merge was reported as a failed proof and the live run
// borrowed a status it never recorded. Each run must read its own directory and nothing else.
test('readVerifyStatus reads the status of the run it is asked about, never another run’s', async (t) => {
  const { readVerifyStatus } = await import('./lib/reviews.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-ver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [stem, code] of [
    ['run-A', '1'],
    ['run-B', '0']
  ]) {
    fs.mkdirSync(path.join(dir, 'runs', stem, 'verify'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'runs', stem, 'verify', 'bug-1.status'), code);
  }
  const runA = { file: path.join(dir, 'runs', 'run-A.json'), current: false };
  const runB = { file: path.join(dir, 'runs', 'run-B.json'), current: false };
  const live = { file: path.join(dir, 'run.json'), current: true };
  assert.equal(readVerifyStatus(dir, 'bug-1', runA), 1);
  assert.equal(readVerifyStatus(dir, 'bug-1', runB), 0);
  assert.equal(readVerifyStatus(dir, 'bug-1', live), null);
  // And the live run's own file wins for the live run, without leaking into the archived ones.
  fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'verify', 'bug-1.status'), '2');
  assert.equal(readVerifyStatus(dir, 'bug-1', live), 2);
  assert.equal(readVerifyStatus(dir, 'bug-1', runA), 1);
});

test('median and p90 follow one convention everywhere, and are null on nothing', async () => {
  const { median, p90 } = await import('./lib/totals.mjs');
  // Even length: the mean of the two middle values, so two 30-minute items
  // and two 60-minute ones report 45 rather than an arbitrary one of them.
  assert.equal(median([30, 60]), 45);
  assert.equal(median([1, 2, 3]), 2);
  // Nearest rank at ceil(0.9n) - 1: with two values that is the larger.
  assert.equal(p90([30, 60]), 60);
  assert.equal(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 9);
  // `null`, never `0` — "nothing was measured" and "it measured zero" are
  // different facts and a report that conflates them is lying.
  assert.equal(median([]), null);
  assert.equal(p90([]), null);
});

// --- Task 5: rates and the driver transcript -----------------------------

const TEST_RATES = { cacheRead: 0.5e-6, cacheCreation: 10e-6, output: 24.8e-6, input: 82e-6 };

// Eight token mixes whose four columns are mutually non-proportional — if
// `input` also followed `i + 1` it would duplicate the `cacheRead` column
// and the normal equations would be singular, which is a different test.
function syntheticSessions(n) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const t = {
      cacheRead: 1e6 * (i + 1),
      cacheCreation: 1e5 * ((i % 3) + 1),
      output: 1e4 * ((i % 5) + 1),
      input: 100 * ((i % 4) + 1)
    };
    const costUsd = t.cacheRead * TEST_RATES.cacheRead + t.cacheCreation * TEST_RATES.cacheCreation + t.output * TEST_RATES.output + t.input * TEST_RATES.input;
    out.push({ result: { costUsd, ...t } });
  }
  return out;
}

test('fitRates recovers known per-token rates from eight measured sessions', async () => {
  const { fitRates } = await import('./lib/rates.mjs');
  const rates = fitRates(syntheticSessions(8));
  assert.ok(rates, 'expected a fit');
  for (const key of ['cacheRead', 'cacheCreation', 'output', 'input']) {
    const rel = Math.abs(rates[key] - TEST_RATES[key]) / TEST_RATES[key];
    assert.ok(rel < 1e-6, `${key}: ${rates[key]} vs ${TEST_RATES[key]}`);
  }
  assert.equal(rates.sessions, 8);
  assert.ok(rates.maxResidualUsd < 1e-6, String(rates.maxResidualUsd));
});

test('fitRates refuses to fit too little, or a singular system', async () => {
  const { fitRates } = await import('./lib/rates.mjs');
  // Seven is one short of the floor: four unknowns fitted from seven points
  // is a number, but not one worth putting a dollar sign on.
  assert.equal(fitRates(syntheticSessions(7)), null);
  // Eight identical mixes carry one row of information, not eight.
  const identical = Array.from({ length: 8 }, () => ({
    result: { costUsd: 1, cacheRead: 1e6, cacheCreation: 1e5, output: 1e4, input: 100 }
  }));
  assert.equal(fitRates(identical), null);
});

test('priceTokens multiplies each token count by its own rate', async () => {
  const { priceTokens } = await import('./lib/rates.mjs');
  assert.equal(priceTokens({ cacheRead: 2e6, cacheCreation: 0, output: 0, input: 0 }, TEST_RATES), 1.0);
  // Every count and every rate is different, so a kind priced at another kind's rate changes the sum.
  const rates = { cacheRead: 2, cacheCreation: 3, output: 5, input: 7 };
  assert.equal(priceTokens({ cacheRead: 1, cacheCreation: 10, output: 100, input: 1000 }, rates), 7532);
  // A missing count adds nothing, and does not turn the sum into NaN.
  assert.equal(priceTokens({ cacheRead: 1, cacheCreation: 10, input: 1000 }, rates), 7032);
});

test('readDriver measures the orchestrating session from its own transcript', async (t) => {
  const { readDriver } = await import('./lib/driver.mjs');
  const { claudeProjectKey } = await import('./lib/paths.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-cc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = '/Users/a/p';
  const dir = path.join(root, claudeProjectKey(project));
  fs.mkdirSync(dir, { recursive: true });

  const samples = [
    { cache_read_input_tokens: 90000, cache_creation_input_tokens: 9990, input_tokens: 10, output_tokens: 1000 },
    { cache_read_input_tokens: 100000, cache_creation_input_tokens: 19990, input_tokens: 10, output_tokens: 1000 },
    { cache_read_input_tokens: 110000, cache_creation_input_tokens: 29990, input_tokens: 10, output_tokens: 1000 }
  ];
  const lines = samples.map((usage) => JSON.stringify({ type: 'assistant', message: { usage } }));
  lines.push(
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Agent', input: {} },
          { type: 'tool_use', name: 'Agent', input: {} }
        ]
      }
    })
  );
  lines.push(
    JSON.stringify({
      type: 'user',
      message: { content: 'task done <subagent_tokens>150000</subagent_tokens>' }
    })
  );
  fs.writeFileSync(path.join(dir, 'd1.jsonl'), `${lines.join('\n')}\n`);

  const d = readDriver({ runId: 'R1', project, driverSessionId: 'd1' }, root, TEST_RATES);
  assert.equal(d.turns, 3);
  assert.deepEqual(d.context, { avg: 120000, max: 140000 });
  assert.deepEqual(d.tokens, { input: 30, output: 3000, cacheRead: 300000, cacheCreation: 59970 });
  // Two Agent dispatches, one of which reported its tokens: the other is
  // UNMEASURED, never zero — a subagent that ran and did not report still
  // cost money.
  assert.deepEqual(d.subagents, { count: 2, tokens: 150000, unmeasured: 1 });
  assert.equal(d.estimated, true);
  const { priceTokens } = await import('./lib/rates.mjs');
  assert.equal(d.estimatedCostUsd, priceTokens(d.tokens, TEST_RATES));
});

test('readDriver reports each way a transcript is missing with its own reason', async (t) => {
  const { readDriver } = await import('./lib/driver.mjs');
  const { claudeProjectKey } = await import('./lib/paths.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-cc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = '/Users/a/p';

  // Every run before bug-19's driver lease reads this one.
  assert.deepEqual(readDriver({ runId: 'R0', project, driverSessionId: null }, root, TEST_RATES), { runId: 'R0', project, driver: null, reason: 'no-lease' });
  assert.equal(readDriver({ runId: 'R1', project, driverSessionId: 'gone' }, root, TEST_RATES).reason, 'not-found');

  const dir = path.join(root, claudeProjectKey(project));
  fs.mkdirSync(path.join(dir, 'dir.jsonl'), { recursive: true });
  assert.equal(readDriver({ runId: 'R2', project, driverSessionId: 'dir' }, root, TEST_RATES).reason, 'unreadable');

  // A projects root that does not exist at all is `not-found` too, never a throw.
  assert.equal(readDriver({ runId: 'R3', project, driverSessionId: 'gone' }, path.join(root, 'no-such-root'), TEST_RATES).reason, 'not-found');
});

// #707. The directory is written under the REAL slug, spelled literally rather than through claudeProjectKey, so the fixture cannot agree with a wrong
// key: on a checkout whose path holds `_`, Claude Code writes `-home-u-v-p`, and the old `/`-and-`.` rule looked in `-home-u_v-p`, which never exists.
test('readDriver finds the transcript of a project whose path holds an underscore', async (t) => {
  const { readDriver } = await import('./lib/driver.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-cc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '-home-u-v-p'), { recursive: true });
  fs.writeFileSync(path.join(root, '-home-u-v-p', 'd8.jsonl'), `${JSON.stringify({ type: 'assistant', message: { usage: usage(1, 1, 1, 1) } })}\n`);
  const d = readDriver({ runId: 'R1', project: '/home/u_v/p', driverSessionId: 'd8' }, root, TEST_RATES);
  assert.equal(d.reason, undefined);
  assert.notEqual(d.driver, null);
  assert.equal(d.turns, 1);
});

// A driver run from a linked worktree, or a future change to Claude Code's slug rule, puts the transcript under a directory no key derives. The scan by
// session id — backlog.mjs's `transcriptFiles` reasoning — still finds it.
test('readDriver finds a transcript under a directory no slug rule derives, by scanning for the session id', async (t) => {
  const { readDriver } = await import('./lib/driver.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-cc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'aaa-unrelated'), { recursive: true });
  fs.mkdirSync(path.join(root, 'some-other-slug'), { recursive: true });
  fs.writeFileSync(path.join(root, 'some-other-slug', 'd9.jsonl'), `${JSON.stringify({ type: 'assistant', message: { usage: usage(2, 0, 0, 0) } })}\n`);
  const d = readDriver({ runId: 'R1', project: '/Users/a/p', driverSessionId: 'd9' }, root, TEST_RATES);
  assert.equal(d.reason, undefined);
  assert.equal(d.turns, 1);
  assert.equal(d.tokens.input, 2);
  assert.equal(d.transcript, path.join(root, 'some-other-slug', 'd9.jsonl'));
});

test('readDriver leaves the cost unpriced when there is no fit', async (t) => {
  const { readDriver } = await import('./lib/driver.mjs');
  const { claudeProjectKey } = await import('./lib/paths.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-cc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = '/Users/a/p';
  const dir = path.join(root, claudeProjectKey(project));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'd2.jsonl'),
    `${JSON.stringify({
      type: 'assistant',
      message: { usage: { cache_read_input_tokens: 10, cache_creation_input_tokens: 0, input_tokens: 0, output_tokens: 1 } }
    })}\n`
  );
  const d = readDriver({ runId: 'R1', project, driverSessionId: 'd2' }, root, null);
  // Tokens are still measured; only the dollars are unknown.
  assert.equal(d.tokens.cacheRead, 10);
  assert.equal(d.estimatedCostUsd, null);
});

// #345. Claude Code writes one API turn as one record PER CONTENT BLOCK (thinking, text, tool_use), each repeating the request's `usage` verbatim, so a
// per-record sum counted a three-block turn three times. One request is one turn, keyed `requestId ?? uuid` — `sumFreshTokens`' rule in backlog.mjs.
function writeDriver(t, name, records) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-cc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = '/Users/a/p';
  const dir = path.join(root, claudeProjectKey(project));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.jsonl`), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return { root, run: { runId: 'R1', project, driverSessionId: name } };
}

function usage(input, output, cacheRead, cacheCreation) {
  return { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreation };
}

test('readDriver counts a turn split across records once, by requestId', async (t) => {
  const { readDriver } = await import('./lib/driver.mjs');
  const split = usage(10, 20, 100, 5);
  const { root, run } = writeDriver(t, 'd3', [
    { type: 'assistant', requestId: 'req_1', uuid: 'u1', message: { content: [{ type: 'thinking' }], usage: split } },
    { type: 'assistant', requestId: 'req_1', uuid: 'u2', message: { content: [{ type: 'text' }], usage: split } },
    { type: 'assistant', requestId: 'req_1', uuid: 'u3', message: { content: [{ type: 'tool_use', name: 'Bash' }], usage: split } },
    { type: 'assistant', requestId: 'req_2', uuid: 'u4', message: { content: [{ type: 'text' }], usage: usage(1, 2, 3, 4) } }
  ]);
  const d = readDriver(run, root, TEST_RATES);
  // cache_read stays IN: the driver is priced, and cache reads are billed — only the double counting goes.
  assert.deepEqual(d.tokens, { input: 11, output: 22, cacheRead: 103, cacheCreation: 9 });
  assert.equal(d.turns, 2);
  assert.equal(d.context.max, 115);
  assert.equal(d.context.avg, Math.round((115 + 8) / 2));
});

test('readDriver falls back to uuid when a record has no requestId, and counts a record with neither', async (t) => {
  const { readDriver } = await import('./lib/driver.mjs');
  const one = usage(1, 0, 0, 0);
  const { root, run } = writeDriver(t, 'd4', [
    { type: 'assistant', uuid: 'a', message: { usage: one } },
    { type: 'assistant', uuid: 'b', message: { usage: one } },
    { type: 'assistant', uuid: 'c', message: { usage: one } },
    { type: 'assistant', uuid: 'c', message: { usage: one } },
    { type: 'assistant', message: { usage: one } },
    { type: 'assistant', message: { usage: one } }
  ]);
  const d = readDriver(run, root, TEST_RATES);
  // a, b, c once, and both keyless records — nothing to dedupe them on, so each is counted (sumFreshTokens' rule).
  assert.equal(d.tokens.input, 5);
  assert.equal(d.turns, 5);
});

test('readDriver still counts an Agent dispatched in a later record of a split turn', async (t) => {
  const { readDriver } = await import('./lib/driver.mjs');
  const split = usage(1, 1, 1, 1);
  const { root, run } = writeDriver(t, 'd5', [
    { type: 'assistant', requestId: 'req_1', uuid: 'u1', message: { content: [{ type: 'text' }], usage: split } },
    { type: 'assistant', requestId: 'req_1', uuid: 'u2', message: { content: [{ type: 'tool_use', name: 'Agent', input: {} }], usage: split } }
  ]);
  const d = readDriver(run, root, TEST_RATES);
  assert.equal(d.turns, 1);
  // Each content block lives in exactly one record, so the Agent count stays per record — counting only a request's first record would drop this one.
  assert.equal(d.subagents.count, 1);
});

// --- Task 6: deltas ------------------------------------------------------

// A record as `record` writes one: the sweep verbatim under `sweep`, the
// session's judgments under `labels`, and who wrote it.
function writeRecord(dir, generatedAt, totals, labels) {
  fs.mkdirSync(dir, { recursive: true });
  const stem = generatedAt.replace(/[:.]/g, '-');
  const file = path.join(dir, `${stem}.json`);
  fs.writeFileSync(file, JSON.stringify({ sweep: { generatedAt, totals }, labels, recordedBy: 't' }));
  return file;
}

const RECORD_TOTALS = {
  runs: { total: 1 },
  items: { total: 2, dispatched: 2 },
  merged: 1,
  costUsd: { measured: 10 },
  costPerMerged: { measured: 10 },
  fixLoops: { itemsAffected: 1 },
  verdicts: { byPass: { 1: { approve: 1, fix: 1 } } },
  itemWallMin: { median: 20 },
  queueWaitMin: { median: 3 }
};

test('newestRecord picks the latest stem, and null on an empty home', async (t) => {
  const { newestRecord } = await import('./lib/totals.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(newestRecord(dir), null);
  writeRecord(dir, '2026-09-06T21:03:30.697Z', RECORD_TOTALS, { reviews: {}, candidates: [] });
  writeRecord(dir, '2026-09-07T09:00:00.000Z', RECORD_TOTALS, { reviews: {}, candidates: [] });
  // Stems are filesystem-safe ISO stamps, so lexical order IS time order —
  // no parsing, and no clock skew between the name and the content.
  assert.ok(newestRecord(dir).file.endsWith('2026-09-07T09-00-00-000Z.json'));
  assert.equal(newestRecord(path.join(dir, 'nope')), null);
});

// #270 row 9. A `--project` sweep and a machine-wide one measure different populations, so differencing one against the other reports the gap between two
// scopes as if it were movement. Given a scope, `newestRecord` must skip a newer record taken at a different one; a record with no `scope` key at all was
// written machine-wide (it predates nothing — `scope` is `null` for every unscoped sweep), so it counts as `null`.
test('newestRecord, given a scope, picks the newest record taken at that same scope', async (t) => {
  const { newestRecord } = await import('./lib/totals.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (generatedAt, scope) => {
    const file = path.join(dir, `${generatedAt.replace(/[:.]/g, '-')}.json`);
    const sweep = { generatedAt, totals: RECORD_TOTALS };
    if (scope !== undefined) sweep.scope = scope;
    fs.writeFileSync(file, JSON.stringify({ sweep, labels: { reviews: {}, candidates: [] }, recordedBy: 't' }));
  };
  write('2026-09-06T00:00:00.000Z', undefined);
  write('2026-09-07T00:00:00.000Z', '/P');
  write('2026-09-08T00:00:00.000Z', '/Q');
  write('2026-09-09T00:00:00.000Z', null);
  write('2026-09-10T00:00:00.000Z', '/Q');

  assert.ok(newestRecord(dir, { scope: '/P' }).file.endsWith('2026-09-07T00-00-00-000Z.json'));
  assert.ok(newestRecord(dir, { scope: '/Q' }).file.endsWith('2026-09-10T00-00-00-000Z.json'));
  assert.ok(newestRecord(dir, { scope: null }).file.endsWith('2026-09-09T00-00-00-000Z.json'));
  assert.equal(newestRecord(dir, { scope: '/R' }), null);
  // No scope given is `last`'s question — the newest record of any scope — and it is unchanged.
  assert.ok(newestRecord(dir).file.endsWith('2026-09-10T00-00-00-000Z.json'));

  // The scope-less legacy record stands in for `null` once the newer machine-wide one is gone.
  fs.rmSync(path.join(dir, '2026-09-09T00-00-00-000Z.json'));
  assert.ok(newestRecord(dir, { scope: null }).file.endsWith('2026-09-06T00-00-00-000Z.json'));
});

// One damaged record must not hide the history behind it: the scoped search is for a record that MATCHES, and a corrupt file matches nothing, so it is passed
// over. `last`'s unscoped question is about the newest file itself, so there a corrupt newest is no answer rather than an older record passed off as the newest.
test('newestRecord skips an unparseable record when given a scope, and answers null for one without', async (t) => {
  const { newestRecord } = await import('./lib/totals.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const older = writeRecord(dir, '2026-09-06T00:00:00.000Z', RECORD_TOTALS, { reviews: {}, candidates: [] });
  fs.writeFileSync(path.join(dir, '2026-09-07T00-00-00-000Z.json'), '{"sweep":{"generatedAt":');
  assert.equal(newestRecord(dir, { scope: null })?.file, older);
  assert.equal(newestRecord(dir), null);
  // Nothing readable left behind the damaged one.
  fs.rmSync(older);
  assert.equal(newestRecord(dir, { scope: null }), null);
});

test('computePrevious differences every headline measure against the record', async (t) => {
  const { computePrevious, newestRecord } = await import('./lib/totals.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeRecord(dir, '2026-09-06T21:03:30.697Z', RECORD_TOTALS, {
    reviews: { 'P/reviews/B-1.md': 'drift' },
    candidates: [{ title: 'x', kind: 'bug', project: 'P', status: 'declined' }]
  });
  const now = {
    totals: {
      runs: { total: 1 },
      items: { total: 3, dispatched: 3 },
      merged: 2,
      costUsd: { measured: 15 },
      costPerMerged: { measured: 7.5 },
      fixLoops: { itemsAffected: 1, byMode: { resumed: { loops: 2 }, fresh: { loops: 1 } } },
      // Lopsided, and with a second pass that disagrees: an inverted ratio or one counting pass 2 gives a different number.
      verdicts: { byPass: { 1: { approve: 3, fix: 1 }, 2: { approve: 0, fix: 5 } } },
      itemWallMin: { median: 45 },
      queueWaitMin: { median: 5 }
    }
  };
  const previous = computePrevious(now, newestRecord(dir));
  assert.deepEqual(previous.deltas, {
    runs: { then: 1, now: 1, delta: 0 },
    items: { then: 2, now: 3, delta: 1 },
    merged: { then: 1, now: 2, delta: 1 },
    costMeasured: { then: 10, now: 15, delta: 5 },
    costPerMergedMeasured: { then: 10, now: 7.5, delta: -2.5 },
    fixLoopRate: { then: 0.5, now: 0.33, delta: -0.17 },
    fixVerdictRate: { then: 0.5, now: 0.25, delta: -0.25 },
    // The record carries no `byMode`, so these two are not comparable.
    fixLoopsResumed: { then: null, now: 2, delta: null },
    fixLoopsFresh: { then: null, now: 1, delta: null },
    itemWallMedianMin: { then: 20, now: 45, delta: 25 },
    queueWaitMedianMin: { then: 3, now: 5, delta: 2 }
  });
  // One label out of one is the whole of that record's judgments.
  assert.equal(previous.labelRates.drift, 1);
  assert.equal(previous.labelRates.defect, 0);
  assert.equal(previous.candidates[0].status, 'declined');
  assert.equal(previous.generatedAt, '2026-09-06T21:03:30.697Z');
});

// One label out of one is 1 with or without the division, so the shares need a record with several labels.
test('computePrevious reports each label as its share of all the labels in the record', async (t) => {
  const { computePrevious, newestRecord } = await import('./lib/totals.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeRecord(dir, '2026-09-06T21:03:30.697Z', RECORD_TOTALS, {
    reviews: { 'P/reviews/B-1.md': 'drift', 'P/reviews/B-2.md': 'defect', 'P/reviews/B-3.md': 'drift', 'P/reviews/B-4.md': 'red-proof' },
    candidates: []
  });
  const previous = computePrevious({ totals: RECORD_TOTALS }, newestRecord(dir));
  assert.deepEqual(previous.labelRates, { drift: 0.5, 'red-proof': 0.25, defect: 0.25, other: 0 });
});

// An item that was queued and never dispatched had no chance to need a fix loop, so it is not in the denominator.
test('the fix-loop rate divides by the dispatched items, not by the whole queue', async (t) => {
  const { computePrevious, newestRecord } = await import('./lib/totals.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeRecord(dir, '2026-09-06T21:03:30.697Z', RECORD_TOTALS, { reviews: {}, candidates: [] });
  const now = { ...RECORD_TOTALS, items: { total: 10, dispatched: 4 }, fixLoops: { itemsAffected: 2 } };
  assert.equal(computePrevious({ totals: now }, newestRecord(dir)).deltas.fixLoopRate.now, 0.5);
});

test('computePrevious leaves a delta null when either side is unmeasured', async (t) => {
  const { computePrevious, newestRecord } = await import('./lib/totals.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeRecord(
    dir,
    '2026-09-06T21:03:30.697Z',
    { ...RECORD_TOTALS, itemWallMin: { median: null } },
    {
      reviews: {},
      candidates: []
    }
  );
  const previous = computePrevious({ totals: { ...RECORD_TOTALS, itemWallMin: { median: 40 } } }, newestRecord(dir));
  // `null`, not 40: there is nothing to have moved FROM, and printing a
  // delta of 40 would claim an improvement nobody measured.
  assert.equal(previous.deltas.itemWallMedianMin.delta, null);
  // A record with no labels at all has no rates, which is not "0% drift".
  assert.equal(previous.labelRates, null);
});

// --- #226: fix loops split by mode -----------------------------------------

// A hand-built sweep with only what the mode split reads. Sessions and
// reviews carry the key/file shapes the readers produce —
// `<project>/logs/<name>` and `<project>/reviews/<name>`, or the same under
// `runs/<stem>/` once archived — because that storage location is how a
// review is matched to its run's sessions: reviews carry no run id.
function modeSweep(sessions, reviews = []) {
  return { runs: [], items: [], sessions, reviews, drivers: [], projects: [] };
}

function modeSession(name, { sessionId, peak = null, cost = null, root = 'P' }) {
  const m = /^(.+?)(?:-(retry|fix)-(\d+))?$/.exec(name);
  return {
    key: `${root}/logs/${name}.jsonl`,
    project: 'P',
    itemId: m[1],
    kind: m[2] ?? 'execute',
    loop: m[3] === undefined ? null : Number(m[3]),
    sessionId,
    context: peak === null ? null : { floor: 20000, peak, messages: 10 },
    result: cost === null ? null : { costUsd: cost }
  };
}

function modeReview(itemId, pass, verdict, root = 'P') {
  return { file: `${root}/reviews/${itemId}-${pass}.md`, project: 'P', itemId, pass, verdict };
}

const EMPTY_MODE = { loops: 0, costUsd: 0, peakMedian: null, nextPass: { approve: 0, fix: 0 } };

test('computeTotals totals the drift-tagged Minors, keyed only by projects that have any', async () => {
  // #559: the retro drafts a sweep for a project whose count reaches two, so a zero row would be noise, never a reading.
  const { computeTotals } = await import('./lib/totals.mjs');
  const review = (project, n) => ({ file: `${project}/reviews/bug-1-1.md`, project, itemId: 'bug-1', pass: 1, verdict: 'approve', driftMinors: Array(n).fill('drift: x') });
  const totals = computeTotals(modeSweep([], [review('/P', 2), review('/P', 1), review('/Q', 0)]));
  assert.deepEqual(totals.driftMinors, { total: 3, byProject: { '/P': 3 } });
  assert.deepEqual(computeTotals(modeSweep([], [])).driftMinors, { total: 0, byProject: {} });
});

// Called directly: JSON turns the `Infinity` of a division by zero into `null`, so a case over `sweep --json` could not fail. The driver is priced, or `allIn`
// would be null for want of an estimate and its own guard would go untested.
test('with nothing merged there is no cost per merged item, measured or all-in', async () => {
  const { computeTotals } = await import('./lib/totals.mjs');
  const sweep = modeSweep([modeSession('bug-1', { sessionId: 's1', cost: 4 })]);
  sweep.drivers = [{ driver: 'd1', estimatedCostUsd: 2 }];
  const totals = computeTotals(sweep);
  assert.equal(totals.merged, 0);
  assert.equal(totals.costUsd.allIn, 6);
  assert.deepEqual(totals.costPerMerged, { measured: null, allIn: null });
});

test('a fix loop that kept its execute session id is resumed, and its next pass is credited to that mode', async () => {
  const { computeTotals } = await import('./lib/totals.mjs');
  const totals = computeTotals(
    modeSweep(
      [modeSession('bug-1', { sessionId: 's1', peak: 90000, cost: 5 }), modeSession('bug-1-fix-1', { sessionId: 's1', peak: 120000, cost: 2.5 })],
      [modeReview('bug-1', 1, 'fix'), modeReview('bug-1', 2, 'approve')]
    )
  );
  assert.deepEqual(totals.fixLoops.byMode, {
    resumed: { loops: 1, costUsd: 2.5, peakMedian: 120000, nextPass: { approve: 1, fix: 0 } },
    fresh: EMPTY_MODE
  });
});

test('a fresh fix loop and the loop that resumes it are split, each with its own next pass', async () => {
  const { computeTotals } = await import('./lib/totals.mjs');
  const totals = computeTotals(
    modeSweep(
      [
        modeSession('bug-1', { sessionId: 's1', peak: 240000, cost: 9 }),
        modeSession('bug-1-fix-1', { sessionId: 's2', peak: 40000, cost: 1.25 }),
        // Loop 2 resumes loop 1's fresh session, not the execute session.
        modeSession('bug-1-fix-2', { sessionId: 's2', peak: 70000, cost: 0.75 })
      ],
      [modeReview('bug-1', 1, 'fix'), modeReview('bug-1', 2, 'fix'), modeReview('bug-1', 3, 'approve')]
    )
  );
  assert.deepEqual(totals.fixLoops.byMode.fresh, { loops: 1, costUsd: 1.25, peakMedian: 40000, nextPass: { approve: 0, fix: 1 } });
  assert.deepEqual(totals.fixLoops.byMode.resumed, { loops: 1, costUsd: 0.75, peakMedian: 70000, nextPass: { approve: 1, fix: 0 } });
});

test('a fix session with no session id is counted in neither mode', async () => {
  const { computeTotals } = await import('./lib/totals.mjs');
  const totals = computeTotals(
    modeSweep(
      [modeSession('bug-1', { sessionId: null, cost: 5 }), modeSession('bug-1-fix-1', { sessionId: null, cost: 2 })],
      [modeReview('bug-1', 2, 'approve')]
    )
  );
  assert.deepEqual(totals.fixLoops.byMode, { resumed: EMPTY_MODE, fresh: EMPTY_MODE });
});

test('a fix loop with no following review counts in loops and in no verdict', async () => {
  const { computeTotals } = await import('./lib/totals.mjs');
  const totals = computeTotals(
    modeSweep([modeSession('bug-1', { sessionId: 's1' }), modeSession('bug-1-fix-1', { sessionId: 's1' })], [modeReview('bug-1', 1, 'fix')])
  );
  // No cost and no context were recorded: the cost sums nothing and the
  // median has nothing to be the middle of.
  assert.deepEqual(totals.fixLoops.byMode.resumed, { loops: 1, costUsd: 0, peakMedian: null, nextPass: { approve: 0, fix: 0 } });
});

test('the mode split matches sessions and reviews within one storage location, never across runs', async () => {
  const { computeTotals } = await import('./lib/totals.mjs');
  const totals = computeTotals(
    modeSweep(
      [
        // An archived run dispatched bug-1 as s1 and resumed it for loop 1;
        // the live run dispatched it again as s9 and ran loop 1 fresh as s8.
        // Each run's pass-2 review belongs to that run's loop alone — joined
        // by item id only, both loops would be credited with both verdicts.
        modeSession('bug-1', { sessionId: 's1', root: 'P/runs/old' }),
        modeSession('bug-1-fix-1', { sessionId: 's1', root: 'P/runs/old' }),
        modeSession('bug-1', { sessionId: 's9' }),
        modeSession('bug-1-fix-1', { sessionId: 's8' })
      ],
      [modeReview('bug-1', 2, 'fix', 'P/runs/old'), modeReview('bug-1', 2, 'approve')]
    )
  );
  assert.deepEqual(totals.fixLoops.byMode.resumed.nextPass, { approve: 0, fix: 1 });
  assert.deepEqual(totals.fixLoops.byMode.fresh.nextPass, { approve: 1, fix: 0 });
});

// #1029: the fix-loop cost used to include crash retries, so one retry and no fix round printed `0 loop(s), $5.00`.
test('retries are costed beside the fix loops and never inside them', async () => {
  const { computeTotals } = await import('./lib/totals.mjs');
  const work = modeSession('bug-1', { sessionId: 's1', cost: 9 });
  const retry = modeSession('bug-1-retry-1', { sessionId: 's2', cost: 5 });
  const fix = modeSession('bug-1-fix-1', { sessionId: 's2', cost: 2 });

  const retryOnly = computeTotals(modeSweep([work, retry]));
  assert.equal(retryOnly.fixLoops.costUsd, 0);
  assert.deepEqual(retryOnly.retries, { count: 1, costUsd: 5 });

  const both = computeTotals(modeSweep([work, retry, fix]));
  assert.equal(both.fixLoops.costUsd, 2);
  assert.equal(both.fixLoops.byMode.resumed.costUsd + both.fixLoops.byMode.fresh.costUsd, both.fixLoops.costUsd);
  assert.deepEqual(both.retries, { count: 1, costUsd: 5 });

  assert.deepEqual(computeTotals(modeSweep([work])).retries, { count: 0, costUsd: 0 });
});

test('computePrevious reads a record with no mode split as not comparable, never as zero loops', async (t) => {
  const { computePrevious, newestRecord } = await import('./lib/totals.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-retro-rec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeRecord(dir, '2026-09-06T21:03:30.697Z', RECORD_TOTALS, { reviews: {}, candidates: [] });
  const now = {
    ...RECORD_TOTALS,
    fixLoops: { ...RECORD_TOTALS.fixLoops, byMode: { resumed: { ...EMPTY_MODE, loops: 2 }, fresh: { ...EMPTY_MODE, loops: 1 } } }
  };
  const previous = computePrevious({ totals: now }, newestRecord(dir));
  assert.deepEqual(previous.deltas.fixLoopsResumed, { then: null, now: 2, delta: null });
  assert.deepEqual(previous.deltas.fixLoopsFresh, { then: null, now: 1, delta: null });
});

// --- #1007: a cost is summed in one place --------------------------------

test('sumCosts adds the finite costs and says whether every cost was recorded', async () => {
  const { sumCosts } = await import('./lib/totals.mjs');
  assert.deepEqual(sumCosts([1.5, 2]), { sum: 3.5, complete: true });
  assert.deepEqual(sumCosts([0]), { sum: 0, complete: true });
  assert.deepEqual(sumCosts([1.5, undefined, 2]), { sum: 3.5, complete: false });
  assert.deepEqual(sumCosts([null, NaN, '3']), { sum: 0, complete: false });
  assert.deepEqual(sumCosts([]), { sum: 0, complete: false });
});

// Every place that dropped an unrecorded cost and added up the rest was its own copy of the same filter-and-reduce, and one of them forgot that a partial sum
// is not an item's cost. `sumCosts` answers "was that all of it?" beside the sum, so a new sum has to go through it to be asked.
const COST_SUM_HOME = 'lib/totals.mjs';

// The file with the body of one top-level function blanked, line numbers kept. By NAME, so the helper can move and a second sum beside it is still seen.
function withoutFunction(source, name) {
  const lines = source.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^(export )?function ${name}\\(`).test(l));
  assert.notEqual(start, -1, `no function ${name}`);
  const end = lines.indexOf('}', start);
  assert.notEqual(end, -1, `no end of function ${name}`);
  return lines.map((l, i) => (i >= start && i <= end ? '' : l)).join('\n');
}

// The numbers of the lines that sum a cost: a `.reduce(` whose own line, or the chain of `.`-led lines it ends together with the line that starts that chain,
// says "cost"; or a `+=` onto a name that does.
function costSums(source) {
  const lines = source.split('\n');
  const found = [];
  lines.forEach((line, i) => {
    if (/[\w$.[\]]*cost[\w$.[\]]*\s*\+=/i.test(line)) found.push(i + 1);
    if (!line.includes('.reduce(')) return;
    let first = i;
    while (first > 0 && lines[first].trim().startsWith('.')) first -= 1;
    if (/cost/i.test(lines.slice(first, i + 1).join('\n'))) found.push(i + 1);
  });
  return found;
}

test('a cost is summed only in the sumCosts helper', () => {
  // The check itself first: a scan that matches nothing would pass every tree.
  assert.deepEqual(costSums('const x = rows.reduce((a, r) => a + r.costUsd, 0);'), [1]);
  assert.deepEqual(costSums('const x = rows\n  .map((r) => r.costUsd)\n  .filter(Number.isFinite)\n  .reduce((a, b) => a + b, 0);'), [4]);
  assert.deepEqual(costSums('const costs = rows\n  .map(value)\n  .reduce((a, b) => a + b, 0);'), [3]);
  assert.deepEqual(costSums('let cost = 0;\nfor (const r of rows) cost += r.value;'), [2]);
  assert.deepEqual(costSums('row.costUsd += 1;\nbyKind.cost[kind] += 1;'), [1, 2]);
  assert.deepEqual(costSums('const cost = 1;\nconst n = rows.reduce((a, r) => a + r.minutes, 0);\nturns += 1;'), []);
  const helper = 'export function sumCosts(costs) {\n  return costs.reduce((a, b) => a + b, 0);\n}\nconst y = costs.reduce((a, b) => a + b, 0);';
  assert.deepEqual(costSums(withoutFunction(helper, 'sumCosts')), [4]);

  const tools = path.dirname(fileURLToPath(import.meta.url));
  const files = fs
    .readdirSync(tools, { recursive: true })
    .map((f) => f.split(path.sep).join('/'))
    .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'));
  assert.ok(files.includes(COST_SUM_HOME) && files.includes('retro.mjs'), files.join(', '));

  // `<file>` -> why it may sum a cost itself. Empty on purpose: an entry needs its reason beside it.
  const exceptions = {};
  const sums = files
    .filter((f) => !(f in exceptions))
    .flatMap((f) => {
      const source = fs.readFileSync(path.join(tools, f), 'utf8');
      return costSums(f === COST_SUM_HOME ? withoutFunction(source, 'sumCosts') : source).map((n) => `${f}:${n}`);
    });
  assert.deepEqual(sums, [], 'sum recorded costs with sumCosts (lib/totals.mjs), which says whether the list was complete');
});
