// Cases for `tick-lib.mjs` — the pure twins and read-only helpers `tick.mjs` builds on. Nothing here spawns a process; the one filesystem case
// (`projectSource`) works in its own throwaway directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UNKNOWN, apiBase, deriveGroomed, hostIdentity, isMarked, itemNumber, orchHome, orderExecute, orderGroom, projectDir, projectSource, readFrontmatter, tickHome } from './tick-lib.mjs';

const PARSE_UTIL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'src', 'items', 'parse.util.ts');

test('deriveGroomed matches the server', () => {
  const bug = (cause, fix) => `## Cause\n${cause}\n\n## Fix\n${fix}\n`;
  assert.equal(deriveGroomed('bugs', bug('The loop never exits.', 'Break out of it.')), true);
  assert.equal(deriveGroomed('bugs', bug('The loop never exits.', 'unknown')), false);
  assert.equal(deriveGroomed('bugs', bug('The loop never exits.', '**Unknown.** maybe X')), false);
  assert.equal(deriveGroomed('bugs', bug('', 'Break out of it.')), false);
  // the deferral check covers the Cause too: a filled Fix does not make up for a cause nobody found
  assert.equal(deriveGroomed('bugs', bug('unknown', 'Break out of it.')), false);
  assert.equal(deriveGroomed('tasks', '## Plan\n1. do it\n'), true);
  assert.equal(deriveGroomed('tasks', '## Plan\n\n## Notes\nx\n'), false);
  assert.equal(deriveGroomed('tasks', 'no plan heading at all'), false);
  assert.equal(deriveGroomed('ideas', '## Plan\nx'), null);
  assert.equal(deriveGroomed('refactors', '## Plan\nx'), null);
});

// #348: the twin of `sectionText`'s indented-boundary case in test/items/parse.test.ts — an indented `  ## Fix` ends Cause, so Cause reads empty and the bug is
// not groomed. Untrimmed, Cause swallowed the heading and a tick could pick a bug the orchestrate gate refuses.
test('deriveGroomed ends a section at an indented ## heading', () => {
  assert.equal(deriveGroomed('bugs', '## Cause\n\n  ## Fix\nreal fix\n'), false);
  assert.equal(deriveGroomed('tasks', '  ## Plan\nsteps\n'), true);
});

// #1045: a `## ` line inside a code fence is content. A bug that quotes the item template above its own `unknown` Cause and Fix read as groomed, and a tick
// would have executed it without a plan.
test('deriveGroomed reads no heading inside a code fence', () => {
  const body = (cause, fix) => `## Symptom\n\n\`\`\`\n## Cause\nquoted\n## Fix\nquoted\n\`\`\`\n\n## Cause\n\n${cause}\n\n## Fix\n\n${fix}\n`;
  assert.equal(deriveGroomed('bugs', body('unknown', 'unknown')), false);
  assert.equal(deriveGroomed('bugs', body('The loop never exits.', 'Break out of it.')), true);
});

// #494: the twin's half of parse.test.ts's deferral cases — a Fix that says "Not decided" is not a fix.
test('deriveGroomed reads a "Not decided" Fix as ungroomed', () => {
  assert.equal(deriveGroomed('bugs', '## Cause\n\ncause\n\n## Fix\n\nNot decided — this is a spec-level gap, not an implementation defect, and\nmore.\n'), false);
});

test('deriveGroomed is a byte copy of parse.util.ts', () => {
  const server = fs.readFileSync(PARSE_UTIL, 'utf8');
  assert.ok(server.includes(UNKNOWN.source), 'the twin UNKNOWN regex source must appear verbatim in server/src/items/parse.util.ts');
  assert.ok(UNKNOWN.flags === 'i');
});

test('isMarked reads presence, and only false opts out', () => {
  assert.equal(isMarked(undefined), false);
  assert.equal(isMarked('false'), false);
  assert.equal(isMarked(' FALSE '), false);
  assert.equal(isMarked('true'), true);
  assert.equal(isMarked('yes'), true);
  assert.equal(isMarked(''), true);
});

test('itemNumber reads the trailing number of either id shape', () => {
  assert.equal(itemNumber('bug-7'), 7);
  assert.equal(itemNumber('#12'), 12);
  assert.equal(itemNumber('task-100'), 100);
});

test('orderExecute: runner-fix first, then bugs, then tasks, each by number', () => {
  const ids = (items) => items.map((i) => i.id);
  const input = [
    { id: 'task-2', section: 'tasks', runnerFix: false },
    { id: 'bug-9', section: 'bugs', runnerFix: false },
    { id: 'task-1', section: 'tasks', runnerFix: true },
    { id: 'bug-3', section: 'bugs', runnerFix: false }
  ];
  assert.deepEqual(ids(orderExecute(input)), ['task-1', 'bug-3', 'bug-9', 'task-2']);
  // the input is not mutated
  assert.deepEqual(ids(input), ['task-2', 'bug-9', 'task-1', 'bug-3']);
  // tracker ids order numerically, not as strings
  assert.deepEqual(
    ids(
      orderExecute([
        { id: '#10', section: 'tasks', runnerFix: false },
        { id: '#2', section: 'tasks', runnerFix: false }
      ])
    ),
    ['#2', '#10']
  );
});

test('orderExecute is stable among runner-fix items of equal rank', () => {
  const out = orderExecute([
    { id: 'bug-5', section: 'bugs', runnerFix: true },
    { id: 'bug-5', section: 'bugs', runnerFix: true, tag: 'second' }
  ]);
  assert.equal(out[1].tag, 'second');
});

test('orderGroom: bugs by number, then refactors by number', () => {
  const input = ['ref-5:refactors', 'bug-4:bugs', 'ref-1:refactors', 'bug-2:bugs'].map((s) => {
    const [id, section] = s.split(':');
    return { id, section };
  });
  assert.deepEqual(
    orderGroom(input).map((i) => i.id),
    ['bug-2', 'bug-4', 'ref-1', 'ref-5']
  );
});

test('orderGroom never hoists a runner-fix item', () => {
  const input = [
    { id: 'ref-1', section: 'refactors', runnerFix: true },
    { id: 'bug-4', section: 'bugs', runnerFix: true },
    { id: 'bug-2', section: 'bugs', runnerFix: false }
  ];
  assert.deepEqual(
    orderGroom(input).map((i) => i.id),
    ['bug-2', 'bug-4', 'ref-1']
  );
});

// The default spells out the OS username and hostname on a public repo's issue, so the override has to be honoured, and a blank one must not publish nothing.
test('hostIdentity is BM_MACHINE_NAME, a blank one read as unset, else user@host', () => {
  const fallback = `${os.userInfo().username}@${os.hostname()}`;
  assert.equal(hostIdentity({ BM_MACHINE_NAME: 'build-box' }), 'build-box');
  assert.equal(hostIdentity({ BM_MACHINE_NAME: '  build-box  ' }), 'build-box');
  assert.equal(hostIdentity({ BM_MACHINE_NAME: '' }), fallback);
  assert.equal(hostIdentity({ BM_MACHINE_NAME: '   ' }), fallback);
  assert.equal(hostIdentity({}), fallback);
});

test('readFrontmatter splits key: value lines and returns the body', () => {
  const { fields, body, complete } = readFrontmatter('---\ntitle: A: B\nrunner-fix:\nplan-review: true\nno colon here\n---\n## Plan\nx\n');
  assert.deepEqual(fields, { title: 'A: B', 'runner-fix': '', 'plan-review': 'true' });
  assert.equal(body, '## Plan\nx\n');
  assert.equal(complete, true);
});

test('readFrontmatter on text with no frontmatter returns it all as body', () => {
  assert.deepEqual(readFrontmatter('## Plan\nx'), { fields: {}, body: '## Plan\nx', complete: false });
  // a tracker body from GitHub's web form: handed back as it came, never normalised (#910)
  assert.deepEqual(readFrontmatter('## Plan\r\nx'), { fields: {}, body: '## Plan\r\nx', complete: false });
});

test('readFrontmatter on a block that never closes keeps the fields it read and says it is not complete', () => {
  assert.deepEqual(readFrontmatter('---\nstarted: x\n## Plan\ny\n'), { fields: { started: 'x' }, body: '', complete: false });
});

test('projectSource reads backlog/source.json, absent meaning files', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-tick-lib-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(projectSource(root), 'files');
  fs.mkdirSync(path.join(root, 'backlog'));
  assert.equal(projectSource(root), 'files');
  const marker = path.join(root, 'backlog', 'source.json');
  fs.writeFileSync(marker, JSON.stringify({ kind: 'github', repo: 'a/b' }));
  assert.equal(projectSource(root), 'github');
  fs.writeFileSync(marker, JSON.stringify({ kind: 'files' }));
  assert.equal(projectSource(root), 'files');
  fs.writeFileSync(marker, JSON.stringify({ kind: 'gitlab' }));
  assert.equal(projectSource(root), 'unsupported');
  // a github marker with no usable repo, an unparseable file and a non-object are never read as files
  fs.writeFileSync(marker, JSON.stringify({ kind: 'github', repo: 'not a repo' }));
  assert.equal(projectSource(root), 'unsupported');
  fs.writeFileSync(marker, 'not json');
  assert.equal(projectSource(root), 'unsupported');
  fs.writeFileSync(marker, '[]');
  assert.equal(projectSource(root), 'unsupported');
});

test('homes and base url honour their environment overrides', (t) => {
  const saved = { tick: process.env.BM_TICK_HOME, orch: process.env.BM_ORCH_HOME, port: process.env.BM_API_PORT };
  t.after(() => {
    for (const [key, value] of [['BM_TICK_HOME', saved.tick], ['BM_ORCH_HOME', saved.orch], ['BM_API_PORT', saved.port]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.BM_TICK_HOME = '/x/tick';
  process.env.BM_ORCH_HOME = '/x/orch';
  process.env.BM_API_PORT = '9999';
  assert.equal(tickHome(), '/x/tick');
  assert.equal(orchHome(), '/x/orch');
  assert.equal(apiBase(), 'http://127.0.0.1:9999');
  delete process.env.BM_TICK_HOME;
  delete process.env.BM_ORCH_HOME;
  delete process.env.BM_API_PORT;
  assert.equal(tickHome(), path.join(os.homedir(), '.backlog-manager', 'tick'));
  assert.equal(orchHome(), path.join(os.homedir(), '.backlog-manager', 'orchestrator'));
  assert.equal(apiBase(), 'http://127.0.0.1:4322');
  assert.equal(projectDir('/r', '/a/b c'), path.join('/r', encodeURIComponent('/a/b c')));
});
