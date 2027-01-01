// #628: the usage-limit detector and the machine-wide hold file — `detectUsageLimit`, `usageHoldPath`, `readUsageHold` and `writeUsageHold`.
// The pure readers and the one writer are tested here as functions, against fixed 2027-01-15 instants; the CLI paths that call them (`watch`, `inspect`,
// `reconcile`) are pinned in their own topic files with a relative clock, because a child process reads the real one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as orch from './orchestrate.mjs';
import { detectUsageLimit, readUsageHold, suggestReconcileAction, usageHoldPath, writeUsageHold } from './orchestrate.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'limit');
const fixture = (name) => path.join(FIXTURES, name);

const at = (iso) => Date.parse(iso);

// Every case gets its own orchestrator home, so a hold one case writes is never another case's existing file. The functions read `$BM_ORCH_HOME` per
// call, and the cases in one file run one after another, so setting it on `process.env` is safe here.
function holdHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-limit-'));
  // `HOME` and `CLAUDE_CONFIG_DIR` with it: the writer names its file after the account logged in there, and the developer's own login must not decide that.
  const keys = ['BM_ORCH_HOME', 'HOME', 'CLAUDE_CONFIG_DIR'];
  const before = keys.map((k) => process.env[k]);
  const user = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-limit-user-'));
  process.env.BM_ORCH_HOME = home;
  process.env.HOME = user;
  delete process.env.CLAUDE_CONFIG_DIR;
  t.after(() => {
    keys.forEach((k, i) => {
      if (before[i] === undefined) delete process.env[k];
      else process.env[k] = before[i];
    });
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(user, { recursive: true, force: true });
  });
  return home;
}

// A copy of a fixture whose mtime is pinned, because `detectedAt` is the transcript's mtime and a checked-out fixture's mtime is whenever git wrote it.
function transcriptAt(t, home, iso, name = 'limit-five-hour.jsonl') {
  const file = path.join(home, `transcript-${Math.random().toString(36).slice(2)}.jsonl`);
  fs.copyFileSync(fixture(name), file);
  const when = new Date(iso);
  fs.utimesSync(file, when, when);
  return file;
}

function input(transcript, over = {}) {
  return {
    resetsAt: '2027-01-15T08:00:00.000Z',
    rateLimitType: 'five_hour',
    message: "You've hit your session limit",
    transcript,
    project: '/p/one',
    runId: 'run-20270115-060000',
    itemId: 'task-9',
    ...over
  };
}

// --- detectUsageLimit -----------------------------------------------------

test('detectUsageLimit reads the reset, the window, the message and the session id off a five-hour limit', () => {
  const got = detectUsageLimit(fixture('limit-five-hour.jsonl'));
  assert.equal(got.limited, true);
  assert.equal(got.resetsAt, '2027-01-15T08:00:00.000Z');
  assert.equal(got.rateLimitType, 'five_hour');
  assert.match(got.message, /^You've hit your session limit/);
  assert.equal(got.sessionId, 'sess-limit');
});

test('detectUsageLimit: an error result after a rate_limit assistant message is a limit even with no api_error_status', () => {
  assert.equal(detectUsageLimit(fixture('limit-no-status.jsonl')).limited, true);
});

// The other half of the either/or, alone: every fixture whose result says 429 also has a `rate_limit` assistant error, so only a transcript without one
// shows that the status is enough. Read as an ordinary failure, it would write no hold and every later session would run into the same limit.
test('detectUsageLimit: a 429 result is a limit even with no rate_limit assistant message', (t) => {
  const file = path.join(holdHome(t), 'status-only.jsonl');
  const events = [
    { type: 'system', subtype: 'init', session_id: 'sess-429' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Working on it.' }] } },
    { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: "You've hit your session limit" }
  ];
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e) + '\n').join(''));
  assert.deepEqual(detectUsageLimit(file), {
    limited: true,
    resetsAt: null,
    rateLimitType: null,
    message: "You've hit your session limit",
    sessionId: 'sess-429'
  });
});

// The result's own sentence can be missing. The last thing the assistant said stands in for it, and an assistant message with no text in it — a tool call — leaves
// nothing to quote, which is `null` and still a limit.
test('detectUsageLimit: an empty result falls back to the last assistant text, and to null when there is none', (t) => {
  const home = holdHome(t);
  const withLast = (name, content) => {
    const file = path.join(home, name);
    const events = [
      { type: 'system', subtype: 'init', session_id: 'sess-429' },
      { type: 'assistant', message: { content } },
      { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: '' }
    ];
    fs.writeFileSync(file, events.map((e) => JSON.stringify(e) + '\n').join(''));
    return detectUsageLimit(file);
  };

  const said = withLast('text.jsonl', [{ type: 'text', text: 'last words' }]);
  assert.equal(said.limited, true);
  assert.equal(said.message, 'last words');

  const silent = withLast('tool.jsonl', [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'true' } }]);
  assert.equal(silent.limited, true);
  assert.equal(silent.message, null);
});

test('detectUsageLimit: no rejected event is a limit with an unknown reset', () => {
  const got = detectUsageLimit(fixture('limit-no-reset.jsonl'));
  assert.equal(got.limited, true);
  assert.equal(got.resetsAt, null);
});

test('detectUsageLimit: a healthy session and an allowed_warning are not limits', () => {
  assert.equal(detectUsageLimit(fixture('healthy.jsonl')).limited, false);
  assert.equal(detectUsageLimit(fixture('allowed-warning.jsonl')).limited, false);
});

test('detectUsageLimit drops a partial last line and still sees the limit before it', () => {
  assert.equal(detectUsageLimit(fixture('partial-last-line.jsonl')).limited, true);
});

test('detectUsageLimit: the LAST result decides, so a session that recovered is not limited', () => {
  assert.equal(detectUsageLimit(fixture('recovered.jsonl')).limited, false);
});

test('detectUsageLimit: the LAST rejected event decides the reset', () => {
  // A reader that kept the first would give 05:13:20.
  assert.equal(detectUsageLimit(fixture('two-rejected.jsonl')).resetsAt, '2027-01-15T08:00:00.000Z');
});

test('detectUsageLimit: a missing file is not a limit and does not throw', () => {
  assert.equal(detectUsageLimit(path.join(FIXTURES, 'no-such-file.jsonl')).limited, false);
});

// The mirror of the limit fixtures: the session DID end in an error, and it was not the usage limit. Reading it as one would write an account-wide hold
// that stops ticks and other runs, and `inspect` would answer `limit` for an item that simply failed.
test('detectUsageLimit: a session that ended in another error is not a limit', (t) => {
  const home = holdHome(t);
  const init = { type: 'system', subtype: 'init', session_id: 'sess-err' };
  const text = [{ type: 'text', text: 'API Error: 500' }];
  const cases = [
    [
      'a 500 from the API',
      [
        { type: 'assistant', message: { content: text }, error: 'server_error', api_error_status: 500 },
        { type: 'result', subtype: 'success', is_error: true, api_error_status: 500, result: 'API Error: 500' }
      ]
    ],
    ['an error result with no status and no assistant error', [{ type: 'result', subtype: 'error_max_turns', is_error: true }]],
    // The limit was over by the time this session ended: the assistant message after it clears the error, so what ended the session is the turn cap.
    [
      'a session that recovered from a rate_limit and then ran out of turns',
      [
        { type: 'assistant', message: { content: [{ type: 'text', text: "You've hit your session limit" }] }, error: 'rate_limit' },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Working on it.' }] } },
        { type: 'result', subtype: 'error_max_turns', is_error: true }
      ]
    ]
  ];
  for (const [label, events] of cases) {
    const file = path.join(home, 'other-error.jsonl');
    fs.writeFileSync(file, [init, ...events].map((e) => JSON.stringify(e) + '\n').join(''));
    const got = detectUsageLimit(file);
    assert.equal(got.limited, false, label);
    assert.equal(got.sessionId, 'sess-err', `${label}: the transcript was not read`);
  }
});

// --- writeUsageHold / readUsageHold ---------------------------------------

test('usageHoldPath sits directly under orchHome()', (t) => {
  const home = holdHome(t);
  assert.equal(usageHoldPath(), path.join(home, 'usage-hold.json'));
});

test('writeUsageHold: an unknown reset holds 30 minutes from the transcript mtime', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T07:00:00Z');
  const hold = writeUsageHold(input(file, { resetsAt: null }), at('2027-01-15T07:01:00Z'));
  assert.equal(hold.until, '2027-01-15T07:30:00.000Z');
  assert.equal(hold.resetKnown, false);
  assert.equal(hold.detectedAt, '2027-01-15T07:00:00.000Z');
  assert.deepEqual(JSON.parse(fs.readFileSync(usageHoldPath(), 'utf8')), hold);
});

test('writeUsageHold clamps a reset more than 8 days out to mtime + 8 days', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T07:00:00Z');
  const hold = writeUsageHold(input(file, { resetsAt: '2027-01-24T07:00:00.000Z' }), at('2027-01-15T07:01:00Z'));
  assert.equal(hold.until, '2027-01-23T07:00:00.000Z');
  // The clamped time is not the published reset, so it must be shown as an estimate.
  assert.equal(hold.resetKnown, false);
});

test('writeUsageHold stores the first 300 characters of a long message', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T07:00:00Z');
  const long = 'x'.repeat(400);
  const hold = writeUsageHold(input(file, { message: long }), at('2027-01-15T07:01:00Z'));
  assert.equal(hold.message, long.slice(0, 300));
});

// What the case above on a transcript with nothing to quote hands on: a hold with no message is still a hold.
test('writeUsageHold writes a null message as null', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T07:00:00Z');
  const hold = writeUsageHold(input(file, { message: null }), at('2027-01-15T07:01:00Z'));
  assert.equal(hold.message, null);
  assert.equal(hold.until, '2027-01-15T08:00:00.000Z');
  assert.deepEqual(JSON.parse(fs.readFileSync(usageHoldPath(), 'utf8')), hold);
});

test('writeUsageHold never shortens a hold that is later and still in the future', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T07:00:00Z');
  const existing = {
    until: '2027-01-15T10:00:00.000Z',
    resetKnown: true,
    detectedAt: '2027-01-15T06:00:00.000Z',
    rateLimitType: 'seven_day',
    message: 'earlier',
    source: { project: '/p/other', runId: 'run-20270115-050000', itemId: 'bug-3', transcript: '/x/bug-3.jsonl' }
  };
  const bytes = JSON.stringify(existing, null, 2) + '\n';
  fs.writeFileSync(usageHoldPath(), bytes);
  const hold = writeUsageHold(input(file), at('2027-01-15T07:00:00Z'));
  assert.equal(fs.readFileSync(usageHoldPath(), 'utf8'), bytes);
  assert.equal(hold.until, '2027-01-15T10:00:00.000Z');
  assert.equal(hold.source.itemId, 'bug-3');
});

test('writeUsageHold extends a hold that is still in the future and ends earlier', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T07:00:00Z');
  const now = at('2027-01-15T07:00:00Z');
  writeUsageHold(input(file, { resetsAt: '2027-01-15T07:30:00.000Z' }), now);
  assert.equal(writeUsageHold(input(file), now).until, '2027-01-15T08:00:00.000Z');
  assert.equal(readUsageHold(now).until, '2027-01-15T08:00:00.000Z');
});

test('writeUsageHold replaces a hold that is already past', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T07:00:00Z');
  fs.writeFileSync(
    usageHoldPath(),
    JSON.stringify({
      until: '2027-01-15T06:00:00.000Z',
      resetKnown: true,
      detectedAt: '2027-01-15T05:00:00.000Z',
      rateLimitType: 'five_hour',
      message: null,
      source: { project: '/p/other', runId: 'r', itemId: 'bug-3', transcript: '/x' }
    })
  );
  writeUsageHold(input(file), at('2027-01-15T07:00:00Z'));
  assert.equal(JSON.parse(fs.readFileSync(usageHoldPath(), 'utf8')).until, '2027-01-15T08:00:00.000Z');
});

test('writeUsageHold from a two-day-old transcript with no reset writes a hold already past', (t) => {
  // detectedAt is the mtime, not now: a driver that re-reads an old limit transcript must not invent a fresh 30-minute hold.
  const home = holdHome(t);
  const now = at('2027-01-15T07:00:00Z');
  const file = transcriptAt(t, home, '2027-01-13T07:00:00Z');
  const hold = writeUsageHold(input(file, { resetsAt: null }), now);
  assert.ok(Date.parse(hold.until) < now, hold.until);
});

test('readUsageHold reads a missing, unparseable or wrongly shaped file as no hold', (t) => {
  holdHome(t);
  const now = at('2027-01-15T07:00:00Z');
  assert.equal(readUsageHold(now), null);
  for (const text of ['{', '[]', '{"until":"nope"}', JSON.stringify({ until: '2027-01-15T08:00:00.000Z', resetKnown: true })]) {
    fs.writeFileSync(usageHoldPath(), text);
    assert.equal(readUsageHold(now), null, text);
  }
});

test('readUsageHold returns a past hold too — callers decide', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T05:00:00Z');
  writeUsageHold(input(file, { resetsAt: '2027-01-15T06:00:00.000Z' }), at('2027-01-15T05:01:00Z'));
  assert.equal(readUsageHold(at('2027-01-15T07:00:00Z')).until, '2027-01-15T06:00:00.000Z');
});

test('writeUsageHold over a corrupt or wrongly shaped file replaces it without throwing', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T07:00:00Z');
  for (const text of ['{', '[]', '{"until":"nope"}']) {
    fs.writeFileSync(usageHoldPath(), text);
    writeUsageHold(input(file), at('2027-01-15T07:00:00Z'));
    assert.equal(JSON.parse(fs.readFileSync(usageHoldPath(), 'utf8')).until, '2027-01-15T08:00:00.000Z', text);
  }
});

test('writeUsageHold leaves no temp file behind', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T07:00:00Z');
  writeUsageHold(input(file), at('2027-01-15T07:00:00Z'));
  assert.deepEqual(
    fs.readdirSync(home).filter((name) => name.endsWith('.tmp')),
    []
  );
});

// --- suggestReconcileAction's limit rung ----------------------------------
//
// The rung sits below the claim and both worktree rungs and above the marker: another holder's live claim still means hands off, a continuation needs a
// worktree to run in, and a session the limit cut off still carries its `phase:` marker, which must not send it to `resume-session`.

const LIMIT = { transcript: '/l/task-9.jsonl', sessionId: 'sess-limit' };
const ladder = (over) => suggestReconcileAction({ worktreeExists: true, itemBranchExists: true, marker: false, sessionId: null, claim: undefined, limit: LIMIT, ...over });

test('suggestReconcileAction: another holder\'s live claim outranks a limit', () => {
  assert.equal(ladder({ claim: 'other' }), 'skip');
});

test('suggestReconcileAction: with neither worktree nor branch a limit still parks', () => {
  assert.equal(ladder({ worktreeExists: false, itemBranchExists: false }), 'park');
});

test('suggestReconcileAction: with a branch but no worktree a limit still inspects', () => {
  assert.equal(ladder({ worktreeExists: false }), 'inspect');
});

test('suggestReconcileAction: a worktree and a limit resume after the limit, marker and session id or not', () => {
  assert.equal(ladder({}), 'resume-after-limit');
  assert.equal(ladder({ marker: true, sessionId: 'EXEC' }), 'resume-after-limit');
  assert.equal(ladder({ marker: true }), 'resume-after-limit');
});

test('suggestReconcileAction: no limit is the ladder it always was', () => {
  assert.equal(ladder({ limit: null, marker: true, sessionId: 'EXEC' }), 'resume-session');
  assert.equal(ladder({ limit: null, marker: true }), 'redispatch-after-stop');
  assert.equal(ladder({ limit: null }), 'inspect');
});

// --- one hold file per Claude account ---------------------------------------
// `orch.` rather than a named import, so a missing export fails its own case and not the whole file.

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const login = (dir, accountUuid) => fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid } }));

test('ownAccountUuid reads the config folder when one is set, and the home otherwise', (t) => {
  const home = holdHome(t);
  const folder = path.join(home, 'folder');
  fs.mkdirSync(folder);
  login(home, A);
  login(folder, B);
  assert.equal(orch.ownAccountUuid({ HOME: home }), A);
  assert.equal(orch.ownAccountUuid({ HOME: home, CLAUDE_CONFIG_DIR: '' }), A);
  assert.equal(orch.ownAccountUuid({ HOME: home, CLAUDE_CONFIG_DIR: folder }), B);
});

test("ownAccountUuid never falls back to the home's login when a config folder is set without one", (t) => {
  const home = holdHome(t);
  const folder = path.join(home, 'folder');
  fs.mkdirSync(folder);
  login(home, A);
  assert.equal(orch.ownAccountUuid({ HOME: home, CLAUDE_CONFIG_DIR: folder }), null);
});

test('ownAccountUuid is null for a login file it cannot use', (t) => {
  const home = holdHome(t);
  assert.equal(orch.ownAccountUuid({ HOME: home }), null, 'missing file');
  const texts = ['{', '[]', 'null', '{}', '{"oauthAccount":null}', '{"oauthAccount":{}}', '{"oauthAccount":{"accountUuid":7}}'];
  for (const id of ['../x', '', 'a b', 'a/b', 'a'.repeat(65)]) texts.push(JSON.stringify({ oauthAccount: { accountUuid: id } }));
  for (const text of texts) {
    fs.writeFileSync(path.join(home, '.claude.json'), text);
    assert.equal(orch.ownAccountUuid({ HOME: home }), null, text);
  }
});

test("usageHoldPath names the account's own file", (t) => {
  const home = holdHome(t);
  assert.equal(usageHoldPath(A), path.join(home, `usage-hold-${A}.json`));
  assert.equal(usageHoldPath(null), path.join(home, 'usage-hold.json'));
});

test('writeUsageHold writes the logged-in account\'s file and leaves usage-hold.json alone', (t) => {
  const home = holdHome(t);
  const file = transcriptAt(t, home, '2027-01-15T06:59:00Z');
  fs.writeFileSync(path.join(home, 'usage-hold.json'), 'as it was');
  login(process.env.HOME, A);
  const hold = writeUsageHold(input(file), at('2027-01-15T07:00:00Z'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, `usage-hold-${A}.json`), 'utf8')), hold);
  assert.deepEqual(readUsageHold(at('2027-01-15T07:00:00Z'), A), hold);
  assert.equal(fs.readFileSync(path.join(home, 'usage-hold.json'), 'utf8'), 'as it was');
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.endsWith('.tmp')), []);
});

test('writeUsageHold with no login writes usage-hold.json', (t) => {
  const home = holdHome(t);
  writeUsageHold(input(transcriptAt(t, home, '2027-01-15T06:59:00Z')), at('2027-01-15T07:00:00Z'));
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.startsWith('usage-hold')), ['usage-hold.json']);
});

test("a later hold of another account never replaces this account's, and one account's own later hold still stands", (t) => {
  const home = holdHome(t);
  const now = at('2027-01-15T07:00:00Z');
  const file = transcriptAt(t, home, '2027-01-15T06:59:00Z');
  writeUsageHold(input(file, { resetsAt: '2027-01-15T12:00:00.000Z' }), now, A);
  assert.equal(writeUsageHold(input(file, { resetsAt: '2027-01-15T09:00:00.000Z' }), now, B).until, '2027-01-15T09:00:00.000Z');
  assert.equal(readUsageHold(now, B).until, '2027-01-15T09:00:00.000Z');
  assert.equal(readUsageHold(now, A).until, '2027-01-15T12:00:00.000Z');
  assert.equal(writeUsageHold(input(file, { resetsAt: '2027-01-15T09:00:00.000Z' }), now, A).until, '2027-01-15T12:00:00.000Z');
  assert.equal(readUsageHold(now, A).until, '2027-01-15T12:00:00.000Z');
});
