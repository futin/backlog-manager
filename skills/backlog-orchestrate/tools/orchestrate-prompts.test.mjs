// The guards over SKILL.md, references/ and the composed dispatch prompts: text the run depends on, checked without running a run.
// orchestrate.mjs's suite is split across the orchestrate*.test.mjs files beside it, because `node --test` runs files in parallel and the tests inside one
// file one after another (#390). The shared harness is orchestrate-test-lib.mjs. A new case goes into the file for its topic; a file that grows past ~60 s
// on an idle run is split again rather than grown — docs/subsystems/invariants.md, "Where a test file sits decides which runner executes it".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  readPermissionDenials,
  sortDenials
} from './orchestrate.mjs';
import {
  CLASSIFIER_REFUSAL,
  HOOK_REFUSAL,
  SCRIPT,
  STREAM_DENIAL,
  STREAM_NO_RESULT,
  STREAM_REFUSED_CLASSIFIER,
  STREAM_REFUSED_HOOK,
  STREAM_REFUSED_PERMISSION_CHECK,
  STREAM_REFUSED_PERMISSION_CHECK_PARTS,
  addWorktree,
  assertRefused,
  orchFixture,
  run,
  runFile,
  seedReadyTask,
  writeRefusals
} from './orchestrate-test-lib.mjs';

// --- bug-3: the dispatch flag, and the denial check that makes it safe ----
// Two halves of one fix. The guard below pins the flag itself, because a
// flag is the kind of thing that gets quietly pasted back in by anyone
// debugging a stuck dispatch; the reader tests below pin the check that
// exists precisely because a milder flag can now refuse a call, and a
// refused call is invisible in every other signal the run produces (exit
// code 0, result subtype "success", is_error false — all three measured on
// this machine against CLI 2.1.250).

const SKILL_MD = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'SKILL.md');
const SKILLS_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// --- fenced blocks, read one way by every guard below (#926) ---------------

// The lines INSIDE the fenced code blocks of `text`, as `{ line, text }`: 1-based line number, text untouched. Fence lines themselves are never returned.
// One helper because a hand-rolled `startsWith` toggle was written out per guard and two of them forgot to trim: a block nested in a list item is indented, so
// its fence is not at column 0 and 66 blocks under skills/ were scanned by nothing while both guards stayed green.
//
// The rules are Markdown's own. A fence opens on a line whose first non-blank characters are three or more backticks or tildes, and closes on a line of the
// SAME character, at least as long, with nothing after it — so a ``` line inside a ```` block, or inside a ~~~ one, is content. A backtick opener with another
// backtick later on its line is an inline code span that happens to start the line, not a fence. An unclosed fence runs to the end of the file: for a guard,
// reading too much is a false alarm somebody sees, and reading too little is silence.
function fencedLines(text) {
  const out = [];
  let open = null;
  text.split('\n').forEach((raw, i) => {
    const [, marker, rest] = /^\s*(`{3,}|~{3,})(.*)$/.exec(raw) ?? [];
    if (open === null) {
      if (marker && !(marker[0] === '`' && rest.includes('`'))) open = marker;
      return;
    }
    if (marker && marker[0] === open[0] && marker.length >= open.length && rest.trim() === '') {
      open = null;
      return;
    }
    out.push({ line: i + 1, text: raw });
  });
  return out;
}

// The same lines as the commands a session types: trimmed, numbers dropped.
const fencedCommands = (text) => fencedLines(text).map((l) => l.text.trim());

// Every file under `dir`, `node_modules` skipped.
function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : filesUnder(full);
    return entry.isFile() ? [full] : [];
  });
}

test('fencedLines returns the lines of a block at column 0 with their 1-based numbers', () => {
  const text = ['prose', '```bash', 'one', '  two', '```', 'after'].join('\n');
  assert.deepEqual(fencedLines(text), [{ line: 3, text: 'one' }, { line: 4, text: '  two' }]);
});

test('fencedLines reads a block indented under a list item, and stops where it closes', () => {
  const text = ['1. Run it:', '', '   ```bash', '   one', '   ```', '', '   after'].join('\n');
  assert.deepEqual(fencedLines(text), [{ line: 4, text: '   one' }]);
});

test('fencedLines closes a fence only on the same character, at least as long, with nothing after it', () => {
  const tilde = ['~~~', '```', 'one', '~~~', 'after'].join('\n');
  assert.deepEqual(fencedLines(tilde), [{ line: 2, text: '```' }, { line: 3, text: 'one' }]);
  const four = ['````md', '```bash', 'one', '```', '````', 'after'].join('\n');
  assert.deepEqual(fencedLines(four).map((l) => l.line), [2, 3, 4]);
  const info = ['```', '```bash', 'one', '`````', 'after'].join('\n');
  assert.deepEqual(fencedLines(info).map((l) => l.line), [2, 3]);
});

test('fencedLines ignores an inline triple-backtick span, wherever on the line it sits', () => {
  assert.deepEqual(fencedLines(['a ```span``` in prose', 'after'].join('\n')), []);
  assert.deepEqual(fencedLines(['```span``` opens the line', 'after'].join('\n')), []);
});

test('fencedLines reads an unclosed fence to the end of the file', () => {
  assert.deepEqual(fencedLines(['   ```', 'one', '', 'two'].join('\n')).map((l) => l.line), [2, 3, 4]);
});

test('fencedLines reaches the indented blocks of the real skills/ tree, not only the column-0 ones', () => {
  // The two sweeps below pass on an empty scan exactly as they pass on a clean tree, so a helper that shrank back to column 0 would look fine. A block is
  // counted by its first line — the one whose predecessor is a fence line, not another content line — and sorted by where that fence sits.
  let blocks = 0;
  let atColumnZero = 0;
  for (const file of filesUnder(SKILLS_ROOT).filter((f) => f.endsWith('.md'))) {
    const text = fs.readFileSync(file, 'utf8');
    const rows = text.split('\n');
    const inside = new Set(fencedLines(text).map((l) => l.line));
    for (const line of inside) {
      if (inside.has(line - 1)) continue;
      blocks += 1;
      if (/^[`~]/.test(rows[line - 2])) atColumnZero += 1;
    }
  }
  assert.ok(atColumnZero > 0, 'no column-0 block found — the count itself is broken');
  assert.ok(blocks > atColumnZero, `only column-0 blocks were read (${blocks} of ${atColumnZero}) — indented fences are skipped again`);
});

test("all three of SKILL.md's headless dispatch lines carry --permission-mode auto", () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  // Every line that actually launches a headless session — the step 4
  // dispatch, step 5's --resume retry and §7's fresh fixer (#226). Matched by `claude -p` rather
  // than by line number so the assertion survives the file growing, which
  // it already did once between this bug being filed and being fixed.
  const dispatchLines = text.split('\n').filter((l) => l.includes('exec claude -p'));
  assert.equal(dispatchLines.length, 3, `expected exactly 3 headless dispatch lines, found ${dispatchLines.length}`);
  for (const line of dispatchLines) {
    assert.ok(line.includes('--permission-mode auto'), `dispatch line is missing --permission-mode auto: ${line}`);
  }
});

// The offending lines of one file, as `<file>:<line>: <trimmed line>`. Fenced blocks are executable content in a skill's Markdown and prose is not — so inside a
// fence the flag is an offence wherever it sits, continuation line included, and outside one only beside the command it would be handed to.
function skipPermissionsOffenders(file, text) {
  if (!text.includes('--dangerously-skip-permissions')) return [];
  const fenced = new Set(file.endsWith('.md') ? fencedLines(text).map((l) => l.line) : []);
  return text.split('\n').flatMap((line, i) => {
    if (!line.includes('--dangerously-skip-permissions')) return [];
    if (fenced.has(i + 1)) return [`${file}:${i + 1} (in a fenced block): ${line.trim()}`];
    return /\bclaude\b/.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : [];
  });
}

test('skipPermissionsOffenders catches the flag on a continuation line of an indented block, and lets prose name it', () => {
  // One array element per line on purpose: the sweep below reads this file too, and the flag beside the command on one line would be an offender here.
  const block = [
    '1. Dispatch:',
    '',
    '   ```bash',
    '   exec claude -p "go" \\',
    '     --dangerously-skip-permissions',
    '   ```'
  ].join('\n');
  assert.deepEqual(skipPermissionsOffenders('a.md', block), ['a.md:5 (in a fenced block): --dangerously-skip-permissions']);
  assert.deepEqual(skipPermissionsOffenders('a.md', 'The flag --dangerously-skip-permissions is gone.'), []);
});

test('no command anywhere under skills/ passes --dangerously-skip-permissions', () => {
  // A whole-tree sweep rather than a check on the dispatch lines above:
  // the point is not that those lines are clean, it is that nothing in the
  // published skill surface hands the flag to a CLI. Reinstating it would be
  // a one-word edit nobody reviewing a diff would necessarily flag, and it
  // buys back the top of the permission ladder for a job that measurably
  // does not need it.
  //
  // Two matchers, because the flag can be reintroduced two ways. The first
  // catches an invocation on one line (`claude … --dangerously-skip-
  // permissions`). The second catches one split across a fenced block's
  // continuation lines, which is how a shell command in a SKILL.md would
  // most plausibly grow long enough to hide it. Prose *naming* the flag is
  // deliberately allowed — this fix's own explanation of why the flag is
  // gone has to be able to say the word, and a guard that forbade that
  // would push the reasoning out of the file it belongs in.
  const offenders = filesUnder(SKILLS_ROOT).flatMap((file) => skipPermissionsOffenders(file, fs.readFileSync(file, 'utf8')));
  assert.deepEqual(offenders, [], `--dangerously-skip-permissions is back in:\n${offenders.join('\n')}`);
});

// --- bug-9: no positional parameters in a published skill body --------------

// The offending lines of one Markdown text, as `<file>:<line>: <trimmed line>`.
//
// `$0` is included (#238). The substitution is 0-indexed: `$0` is the FIRST argument and `$1` the second — which is why bug-9's `/backlog-orchestrate bug-2
// bug-3` turned `$1` into `bug-3`. An earlier version of this guard skipped `$0` as "the shell itself", and §9's base-tree awk program, which reads `$0` twice,
// arrived in a run started as `/backlog-orchestrate 172` as `substr(172,10)` — printing nothing, so a reviewed item parked instead of merging. awk's `$0` is
// the record, not a shell positional, and it is rewritten all the same: the pass knows nothing about languages.
//
// A digit after `$` or `${` is an offender whatever follows it, and so is `$ARGUMENTS`, which the same pass fills in (#1061). A `\b` after ONE digit let
// `$10` and `$1_x` through. Nothing in a skill's fences needs either today, so there is no exception to carry.
function positionalOffenders(file, text) {
  return fencedLines(text)
    .filter((l) => /\$\{?(?:[0-9]|ARGUMENTS)/.test(l.text))
    .map((l) => `${file}:${l.line}: ${l.text.trim()}`);
}

test('positionalOffenders catches a positional in an indented block, and lets prose name it', () => {
  const block = ['1. Print it:', '', '   ```bash', '   echo $1', '   ```'].join('\n');
  assert.deepEqual(positionalOffenders('a.md', block), ['a.md:4: echo $1']);
  assert.deepEqual(positionalOffenders('a.md', ['1. Print it:', '', '   echo $1'].join('\n')), []);
});

test('positionalOffenders catches every spelling of a positional and $ARGUMENTS, and no other variable', () => {
  const bad = ['$1', '$10', '${10}', '$1_x', '${1:-x}', '$ARGUMENTS', '${ARGUMENTS}'];
  for (const word of bad) assert.deepEqual(positionalOffenders('a.md', ['```bash', `echo ${word}`, '```'].join('\n')), [`a.md:2: echo ${word}`]);
  assert.deepEqual(positionalOffenders('a.md', ['```bash', 'echo "$PWD" $?', '```'].join('\n')), []);
  assert.deepEqual(positionalOffenders('a.md', bad.join('\n')), [], 'prose has to be able to name them');
});

test('no fenced block under skills/ reads a positional parameter', () => {
  // Slash-command argument substitution rewrites `$0`..`$9` in a SKILL.md
  // BEFORE the session reads it, and it does not exempt fenced code. Invoked
  // as `/backlog-orchestrate bug-2 bug-3 …`, step 8's verify launcher once
  // arrived in a live session as `node "bug-3/skills/…"` — with the bullet
  // explaining the positional rewritten to match, so it read as deliberate.
  //
  // That corruption never touches disk, so no amount of reading the file
  // finds it; this guard is the only thing standing between a future edit and
  // a silent recurrence. Carry paths in named `env` variables instead.
  //
  // Fenced blocks only. Prose has to be able to say `$1` in order to explain
  // why it must not be used — the same allowance the flag guard above makes,
  // for the same reason.
  //
  // Do not retire this as a one-bug relic: bug-18 made it load-bearing a
  // second time, for an unrelated reason. The orchestrator's dispatch prompt
  // now carries a run marker after the id, so those words reach the dispatched
  // session as `$2`..`$N` and are substituted into backlog-execute/SKILL.md
  // before it is read. That substitution is only safe while no fenced block
  // under skills/ reads a positional — i.e. while this test passes.
  const offenders = filesUnder(SKILLS_ROOT)
    .filter((file) => file.endsWith('.md'))
    .flatMap((file) => positionalOffenders(file, fs.readFileSync(file, 'utf8')));
  assert.deepEqual(offenders, [], `a positional parameter is back in a fenced block:\n${offenders.join('\n')}`);
});

// --- bug-8: the merge gate's two failures are not the same failure --------

// RE-POINTED (task 5 of the body-shrink plan): the conflict branch moved to references/merge-failures.md, so this reads body + references. The count it pinned —
// exactly one executable `merge --abort` under the conflict branch — is now exactly one that targets the BASE tree: the worktree-side resolve gained its own
// abort in the item's worktree (the gap this task closed), which `merge-failures.md aborts the worktree-side merge …` (below) pins by itself.
test('SKILL.md keeps merge --abort under the conflict branch only', () => {
  // A pre-merge refusal ("your local changes would be overwritten") and a
  // conflict are different states: the first never started, has no MERGE_HEAD,
  // and answers `git merge --abort` with `fatal: There is no merge to abort`.
  // Collapsing the two branches back into one is the plausible future edit —
  // they sit adjacent and read alike — and it would send an unattended run to
  // a failing command at the one gate with no margin for an unhandled state.
  const text = skillText();
  const aborts = text.split('\n').filter((l) => l.includes('merge --abort') && !l.trimStart().startsWith('*'));
  // One in a fenced block that targets the base tree (the conflict recovery), and prose references that
  // explain when it does NOT apply. The fenced base-tree occurrence is the one pinned.
  const fenced = fencedCommands(text).filter((l) => l.includes('-C "<base tree>" merge --abort'));
  assert.equal(fenced.length, 1, `expected exactly 1 executable base-tree merge --abort, found ${fenced.length}:\n${fenced.join('\n')}`);
  assert.ok(aborts.length >= 1);
  // And the refusal must be named as its own case somewhere in step 9, so the
  // distinction survives a reader who only skims the fences.
  assert.ok(text.includes('would be overwritten by merge'), 'step 9 no longer names the pre-merge refusal as a distinct failure');
});

// RETIRED: 'step 9 probes the base tree for paths the branch also touches' pinned the three-line diff / diff --cached / comm
// probe as prose. The probe is `merge-check`'s now, and `merge-check 6`, `7` and `8` (orchestrate-merge.test.mjs) EXECUTE it: an
// unstaged overlap, the STAGED-only overlap this test existed to protect (`diff --cached` is the half most likely to be dropped
// as redundant, and a `git diff`-only probe reads clean over it), and a dirty file the branch does not touch. The `-C
// <base tree>` half — the dirt that can refuse a merge is the dirt in the tree being WRITTEN to — is `merge-check 8b` to `8e`, on a
// `--base` run, where the base tree is not the project root.

test('step 9 documents resolving on the branch side before parking', () => {
  // Merging into a base that moved after step 8 puts content into it that
  // nothing green ever ran — every step green, the combination untested. The
  // recovery (merge the base INTO the worktree, re-verify there, merge out) is
  // what keeps "never merges red" true, so it has to stay written down.
  //
  // task-44: the ref pulled into the worktree is `<base>`, not the literal
  // `main`. A `--base` run that pulled `main` here would verify the item
  // against a branch it is not merging into — the exact hole this recovery
  // exists to close, reopened.
  const text = skillText();
  assert.ok(text.includes('.worktrees/<id>" merge --no-edit refs/heads/<base>'), 'step 9 lost the worktree-side merge of the base');
  assert.ok(/re-run \*\*all of step 8\*\*/.test(text), 'step 9 no longer requires re-verification after the worktree-side merge');
});

test("step 8's verify launcher carries its paths in named env variables", () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const launcher = text.split('\n').filter((l) => l.includes('orchestrate.mjs" verify'));
  assert.equal(launcher.length, 1, `expected exactly 1 verify launcher line, found ${launcher.length}`);
  const line = launcher[0];
  assert.ok(line.includes('BM_PLUGIN_ROOT'), `verify launcher lost BM_PLUGIN_ROOT: ${line}`);
  assert.ok(line.includes('BM_RUN_DIR'), `verify launcher lost BM_RUN_DIR: ${line}`);
  // The single quotes are the whole reason env is needed rather than plain
  // interpolation: `$?` must reach the inner shell, not this one. A rewrite
  // that switched them to double quotes would capture the OUTER shell's exit
  // code into .status — a merge gate reading the wrong command's answer.
  assert.ok(line.includes("sh -c 'node"), `verify launcher's script body is no longer single-quoted: ${line}`);
});

// #951: a review runs in the foreground of the driver's own session, so nothing else stamps the run while it lasts. Asked of every block of every Markdown file
// of the skill, not of §7 by name, so a second place that starts a review cannot be written without its helper.
function fencedBlocks(text) {
  const blocks = [];
  let last = null;
  for (const { line, text: content } of fencedLines(text)) {
    if (last === null || line !== last + 1) blocks.push([]);
    blocks.at(-1).push(content);
    last = line;
  }
  return blocks.map((lines) => lines.join('\n'));
}

test('every block that starts a review starts the keepalive helper, and no block takes it for the session of the item', () => {
  const blocks = filesUnder(path.dirname(SKILL_MD))
    .filter((f) => f.endsWith('.md'))
    .flatMap((file) => fencedBlocks(fs.readFileSync(file, 'utf8')).map((block) => ({ file, block })));
  const reviews = blocks.filter(({ block }) => block.includes('stage <id> reviewing'));
  assert.ok(reviews.length > 0, 'no fenced block runs `stage <id> reviewing` any more — this guard is reading nothing');
  for (const { file, block } of reviews) {
    const launcher = block.split('\n').find((l) => l.includes('keepalive <id>'));
    assert.ok(launcher, `${file}: a review is started without \`keepalive <id>\`, so one longer than fifteen minutes reads as a crashed run:\n${block}`);
    assert.ok(/^\s*nohup env .*&$/.test(launcher), `${file}: the keepalive helper is not detached, so the review would wait an hour for it: ${launcher}`);
    assert.ok(launcher.includes('logs/<id>.keepalive.out"'), `${file}: the keepalive helper's output has no file of its own: ${launcher}`);
    // An item whose finished work was picked up from an earlier run reaches its review with nothing dispatched, so nothing else has made logs/ yet. The redirect
    // would fail before node starts, and the launcher's own /dev/null would hide it.
    const made = block.indexOf('mkdir -p "<dir>/logs"');
    assert.ok(made !== -1 && made < block.indexOf(launcher), `${file}: nothing makes <dir>/logs before the keepalive helper writes to it:\n${block}`);
  }
  // `--abort` signals the pid in logs/<id>.pid as the item's `claude` session.
  for (const { file, block } of blocks.filter(({ block: b }) => b.includes('keepalive <id>'))) {
    assert.ok(!block.includes('logs/<id>.pid'), `${file}: a block that starts the keepalive helper writes logs/<id>.pid, which --abort reads as the item's session`);
  }
});

const STREAM_NO_DENIALS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'stream-no-denials.jsonl');
const STREAM_DENIAL_PARTIAL_TAIL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'stream-denial-partial-tail.jsonl');
const STREAM_TWO_RESULTS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'stream-two-results.jsonl');

test('readPermissionDenials returns the denial recorded on the result event', () => {
  const denials = readPermissionDenials(STREAM_DENIAL);
  assert.equal(denials.length, 1);
  assert.equal(denials[0].tool_name, 'Bash');
  assert.match(denials[0].tool_input.command, /^curl -X POST/);
});

test('readPermissionDenials reads an absent permission_denials field as no denials', () => {
  assert.deepEqual(readPermissionDenials(STREAM_NO_DENIALS), []);
});

test('readPermissionDenials finds a denial ahead of a partial trailing line', () => {
  const denials = readPermissionDenials(STREAM_DENIAL_PARTIAL_TAIL);
  assert.equal(denials.length, 1);
  assert.equal(denials[0].tool_use_id, 'toolu_01PartialTailProbe');
});

test('readPermissionDenials takes the LAST result event when a resumed transcript holds several', () => {
  // First result clean, second refused. A reader that stopped at the first
  // would clear a resumed run whose retry never ran the command it needed.
  const denials = readPermissionDenials(STREAM_TWO_RESULTS);
  assert.equal(denials.length, 1);
  assert.equal(denials[0].tool_use_id, 'toolu_01ResumedRunDenial');
});

test('readPermissionDenials takes a clean LAST result over an earlier refused one', (t) => {
  // The other order: keeping the last NON-EMPTY list would report a resumed session that finished clean as denied.
  const file = writeRefusals(path.join(refusalDir(t), 's.jsonl'), [CLASSIFIER_REFUSAL], []);

  assert.deepEqual(readPermissionDenials(file), []);
});

test('readPermissionDenials returns no denials for a transcript that has no result event at all', () => {
  // The crashed-session shape watch already knows about: the child died
  // before it could summarise anything. "No denials recorded" is the honest
  // answer — step 5 judges that run by the item file, as it always has.
  //
  // Its own fixture rather than the reused stream-noinit.jsonl, which was
  // the first thing this test pointed at and was wrong: that file DOES carry
  // a result event (one with no permission_denials key), so this test was a
  // second copy of the absent-field case above it and the branch it is named
  // for — the loop never matching a result event at all, so the initial []
  // is what comes back — went uncovered.
  assert.deepEqual(readPermissionDenials(STREAM_NO_RESULT), []);
});

test('denials --jsonl prints the denial count and the denials themselves', (t) => {
  const { home, project } = orchFixture(t);

  const out = run(project, home, 'denials', '--jsonl', STREAM_DENIAL);

  assert.equal(out.status, 0, out.stderr);
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.count, 1);
  assert.equal(parsed.denials[0].tool_name, 'Bash');
});

test('denials on a missing --jsonl exits 1 rather than reporting a clean run', (t) => {
  // The failure mode worth spending an exit code on: an unreadable
  // transcript answering "no denials" is indistinguishable from a clean run,
  // and step 5 would merge on it.
  const { home, project } = orchFixture(t);

  const out = run(project, home, 'denials', '--jsonl', path.join(project, 'nope.jsonl'));

  assertRefused(out, 1, /--jsonl .*nope\.jsonl: could not be read/);
});

/* --- sortDenials: who refused a call decides whether it parks the item -------------------------------------------------
   Known by the START of the refusal's text only: hook and classifier messages quote commands, so a phrase further in proves nothing. Anything the
   sort does not know blocks, so a reworded refusal parks an item instead of waving it through. */

function refusalDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-refused-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The one refusal of a session refused once, with that text.
function sortedRefusal(t, content) {
  const sorted = sortDenials(writeRefusals(path.join(refusalDir(t), 's.jsonl'), [content]));
  assert.equal(sorted.length, 1);
  return sorted[0];
}

for (const [who, file, kind, blocking, opening] of [
  ['the permission check', STREAM_REFUSED_PERMISSION_CHECK, 'permission-check', false, /^This Bash command contains multiple operations\./],
  [
    'the permission check over several parts',
    STREAM_REFUSED_PERMISSION_CHECK_PARTS,
    'permission-check',
    false,
    /^This Bash command contains multiple operations\. The following parts require approval: /
  ],
  ['a hook', STREAM_REFUSED_HOOK, 'hook', false, /^PreToolUse:Bash hook error: worktree-guard/],
  ['the classifier', STREAM_REFUSED_CLASSIFIER, 'classifier', true, /^Permission for this action was denied/],
  ['a deny rule', STREAM_DENIAL, 'unrecognised', true, /^Permission to use Bash has been denied\.$/]
]) {
  test(`sortDenials: a call refused by ${who} is ${kind}, ${blocking ? 'blocking' : 'not blocking'}`, () => {
    const sorted = sortDenials(file);
    assert.equal(sorted.length, 1);
    assert.equal(sorted[0].kind, kind);
    assert.equal(sorted[0].blocking, blocking);
    assert.match(sorted[0].message, opening);
    // The recorded denial itself is kept, not replaced by the sort.
    assert.equal(sorted[0].tool_name, 'Bash');
    assert.equal(typeof sorted[0].tool_input.command, 'string');
  });
}

for (const [what, content, kind] of [
  ['a hook on another tool', 'PreToolUse:Edit hook error: guard: refusing.', 'hook'],
  ['a tool name with a space in it', 'PreToolUse:Two words hook error: guard: refusing.', 'unrecognised'],
  [
    'a classifier that gave no verdict',
    'The server-side auto mode classifier gave no verdict (it skipped this action), so auto mode cannot determine the safety of Edit.',
    'unrecognised'
  ],
  ['a hook text that quotes the classifier later', `${HOOK_REFUSAL} ${CLASSIFIER_REFUSAL}`, 'hook'],
  ['a classifier text that quotes a hook error later', `${CLASSIFIER_REFUSAL} ${HOOK_REFUSAL}`, 'classifier'],
  ['words before the hook opening', `Note that ${HOOK_REFUSAL}`, 'unrecognised'],
  ['a line before the hook opening', `Note\n${HOOK_REFUSAL}`, 'unrecognised'],
  ['a hook text sent as text blocks', [{ type: 'text', text: HOOK_REFUSAL }], 'hook']
]) {
  test(`sortDenials: ${what} is ${kind}`, (t) => {
    const sorted = sortedRefusal(t, content);
    assert.equal(sorted.kind, kind);
    assert.equal(sorted.blocking, kind === 'classifier' || kind === 'unrecognised');
  });
}

test('sortDenials: a refused call with no matching tool_result is unrecognised, blocking, with a null message', (t) => {
  const sorted = sortedRefusal(t, undefined);
  assert.equal(sorted.kind, 'unrecognised');
  assert.equal(sorted.blocking, true);
  assert.equal(sorted.message, null);
});

test('sortDenials: only the last result event counts, so a refusal an earlier segment had is not listed', (t) => {
  const sorted = sortDenials(writeRefusals(path.join(refusalDir(t), 's.jsonl'), [CLASSIFIER_REFUSAL], [HOOK_REFUSAL]));
  assert.deepEqual(sorted.map((d) => [d.tool_use_id, d.kind]), [['toolu_1_0', 'hook']]);
});

test('sortDenials: message is the first 500 characters of a longer text', (t) => {
  const text = `${HOOK_REFUSAL} ${'0123456789'.repeat(60)}`;
  assert.equal(sortedRefusal(t, text).message, text.slice(0, 500));
});

test('denials counts the blocking ones, and writes the refused calls down only with --save', (t) => {
  const { home, project } = orchFixture(t);
  const dir = refusalDir(t);
  const transcript = path.join(dir, 'task-5-fix-1.jsonl');
  fs.copyFileSync(STREAM_REFUSED_HOOK, transcript);
  const saved = path.join(dir, 'task-5-fix-1.refused.json');

  const plain = run(project, home, 'denials', '--jsonl', transcript);
  assert.equal(plain.status, 0, plain.stderr);
  const printed = JSON.parse(plain.stdout);
  assert.equal(printed.count, 1);
  assert.equal(printed.blocking, 0);
  assert.equal(printed.refusedFile, null);
  assert.equal(printed.denials[0].kind, 'hook');
  assert.equal(printed.denials[0].blocking, false);
  assert.equal('message' in printed.denials[0], false, 'the refusal text belongs in the saved file, not in the driver context');
  assert.equal(fs.existsSync(saved), false);

  const save = run(project, home, 'denials', '--jsonl', transcript, '--save');
  assert.equal(save.status, 0, save.stderr);
  assert.equal(JSON.parse(save.stdout).refusedFile, saved);
  assert.deepEqual(JSON.parse(fs.readFileSync(saved, 'utf8')), sortDenials(transcript));
});

test('denials over a session the usage limit cut in two reads both halves, and saves one list beside the last', (t) => {
  // The continuation's own transcript is clean. Read alone, it hides a classifier refusal from the first half.
  const { home, project } = orchFixture(t);
  const dir = refusalDir(t);
  const cut = writeRefusals(path.join(dir, 'task-5.jsonl'), [HOOK_REFUSAL, CLASSIFIER_REFUSAL]);
  const rest = path.join(dir, 'task-5-limit-1.jsonl');
  fs.copyFileSync(STREAM_NO_DENIALS, rest);

  const out = run(project, home, 'denials', '--jsonl', cut, '--jsonl', rest, '--save');

  assert.equal(out.status, 0, out.stderr);
  const printed = JSON.parse(out.stdout);
  assert.equal(printed.count, 2);
  assert.equal(printed.blocking, 1);
  assert.equal(printed.refusedFile, path.join(dir, 'task-5-limit-1.refused.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(printed.refusedFile, 'utf8')).map((d) => d.kind), ['hook', 'classifier']);

  const missing = run(project, home, 'denials', '--jsonl', path.join(dir, 'gone.jsonl'), '--jsonl', rest, '--save');
  assertRefused(missing, 1, /--jsonl .*gone\.jsonl: could not be read/, 'an unreadable half read as a clean one');
  assertRefused(run(project, home, 'denials', '--jsonl', cut, '--jsonl'), 1, /^usage: orchestrate\.mjs denials --jsonl <file>/m);
});

test('denials --save refuses a transcript whose name does not end in .jsonl, and writes nothing', (t) => {
  const { home, project } = orchFixture(t);
  const dir = refusalDir(t);
  const transcript = path.join(dir, 'task-5.log');
  fs.copyFileSync(STREAM_REFUSED_HOOK, transcript);
  const before = fs.readFileSync(transcript);

  const out = run(project, home, 'denials', '--jsonl', transcript, '--save');

  assertRefused(out, 1, /the refused calls are saved beside a \.jsonl file only/);
  assert.ok(before.equals(fs.readFileSync(transcript)), 'the transcript was overwritten');
  assert.deepEqual(fs.readdirSync(dir), ['task-5.log']);
});

test('denials --save on a clean transcript removes the file an earlier session left', (t) => {
  const { home, project } = orchFixture(t);
  const dir = refusalDir(t);
  const transcript = path.join(dir, 'task-5.jsonl');
  fs.copyFileSync(STREAM_NO_DENIALS, transcript);
  fs.writeFileSync(path.join(dir, 'task-5.refused.json'), '[]\n');

  const out = run(project, home, 'denials', '--jsonl', transcript, '--save');

  assert.equal(out.status, 0, out.stderr);
  const printed = JSON.parse(out.stdout);
  assert.equal(printed.blocking, 0);
  assert.equal(printed.refusedFile, null);
  assert.deepEqual(fs.readdirSync(dir), ['task-5.jsonl']);
});

test('stage <id> dispatched --permission-mode records the mode on the queue item', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-7', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const out = run(project, home, 'stage', 'task-7', 'dispatched', '--worktree', '/tmp/w', '--branch', 'backlog/task-7', '--permission-mode', 'auto');

  assert.equal(out.status, 0, out.stderr);
  const item = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue.find((q) => q.id === 'task-7');
  assert.equal(item.permissionMode, 'auto');
});

test('a queue item starts with a null permissionMode, before any dispatch has chosen one', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-8', 'Some task');

  assert.equal(run(project, home, 'init', '--project', project).status, 0);

  const item = JSON.parse(fs.readFileSync(runFile(home, project), 'utf8')).queue.find((q) => q.id === 'task-8');
  assert.equal(item.permissionMode, null);
});

test('every step that runs a headless session checks its transcript for denials before committing', () => {
  // The structural half of the denials gate, and the one a reading of step 5
  // alone misses. Two paths in this file run a session and then commit its
  // work: step 5 (dispatch → Inspect → Commit) and step 7's fix loop
  // (resume → watch → Commit, reaching Commit WITHOUT passing back through
  // step 5). The gate was added to the first and not the second, so a fix
  // loop's denial would have been committed and merged with every other
  // signal reporting success — which is exactly the shape of bug this whole
  // check exists to catch, reappearing one section over.
  //
  // Asserted by section rather than by line number so the file can keep
  // growing, which it does constantly. If a section is renamed, update the
  // titles here — do not delete the case.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const sections = new Map();
  let current = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) {
      current = line.slice(3).trim();
      sections.set(current, []);
    } else if (current !== null) {
      sections.get(current).push(line);
    }
  }
  // Step 5 may satisfy this with `inspect <id>`, which counts the denials as one of its four steps (its behaviour is pinned by the `inspect` cases
  // below); step 7's fix loop reaches Commit without passing back through step 5, so it keeps the literal `denials` line.
  const MUST_CHECK = ['5. Inspect what the session left behind', '7. Review'];
  for (const title of MUST_CHECK) {
    assert.ok(sections.has(title), `section not found (renamed?): ${title}`);
    const body = sections.get(title).join('\n');
    assert.ok(
      body.includes('orchestrate.mjs" denials --jsonl') || (title.startsWith('5.') && body.includes('orchestrate.mjs" inspect <id>')),
      `section "${title}" runs a session and then commits, but never checks its transcript for denials`
    );
  }
});

// The other half of the sort: `sortDenials` says which refusals block, and these texts are what act on it. A session refused only by the permission check or
// a hook goes on to review, so the reviewer has to be handed what was refused — a rule changed in one of the four files and not the others would wave an
// item through with nobody told.

function skillSection(title) {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const start = text.indexOf(`\n## ${title}`);
  assert.notEqual(start, -1, `section not found (renamed?): ${title}`);
  const end = text.indexOf('\n## ', start + 1);
  return text.slice(start, end === -1 ? undefined : end);
}

test("the fix loop's denials line saves the refused calls for the re-review", () => {
  const lines = skillSection('7. Review')
    .split('\n')
    .filter((line) => line.includes('orchestrate.mjs" denials --jsonl'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], / --save$/);
});

test('an item stops on blocking refusals, not on any refusal, in step 5 and in the fix loop alike', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  assert.doesNotMatch(text, /non-zero\s+`(count|denials)`/i);
  assert.doesNotMatch(text, /`denials`[^.]*\*\*non-zero means/i);
  for (const title of ['5. Inspect what the session left behind', '7. Review']) {
    assert.match(skillSection(title), /`blocking` above\s+zero/, `section "${title}" no longer says what a blocking refusal does`);
  }
});

test('the refused calls reach the reviewer: the run passes them, the procedure hands them on, the agent knows the field', () => {
  const root = path.join(path.dirname(SKILL_MD), '..', '..');
  assert.match(skillSection('7. Review'), /`refused calls file`/);
  for (const file of ['skills/backlog-review/references/procedure.md', 'agents/backlog-reviewer.md']) {
    assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /`refused calls file`/, `${file} no longer names the field`);
  }
});

test('the retry that takes over a dead group 1 is handed the refused calls too', () => {
  const procedure = fs.readFileSync(path.join(path.dirname(SKILL_MD), '..', 'backlog-review', 'references', 'procedure.md'), 'utf8');
  const start = procedure.indexOf('\n## 4. One coverage retry');
  assert.notEqual(start, -1, 'the coverage retry section is gone (renamed?)');
  assert.match(procedure.slice(start, procedure.indexOf('\n## ', start + 1)), /`itemChecks` is `missing`[^]*`refused calls file`/);
});

test('a session cut off by the usage limit is judged on both halves', () => {
  const text = fs.readFileSync(path.join(REFERENCES, 'usage-limit.md'), 'utf8');
  const lines = text.split('\n').filter((line) => line.includes('orchestrate.mjs" denials --jsonl'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /--jsonl "[^"]+" --jsonl "<dir>\/logs\/<id>-limit-<n>\.jsonl" --save$/);
  assert.match(text, /`blocking`/);
});

test('a driver that did not see the refused calls counted is told to count them again, never to leave them out', () => {
  assert.match(skillSection('7. Review'), /`refused calls file`[^]*did not see[^]*`references\/recovery\.md`/);
  const recovery = fs.readFileSync(path.join(REFERENCES, 'recovery.md'), 'utf8');
  assert.match(recovery, /orchestrate\.mjs" denials --jsonl "[^"]+" --save/);
  assert.match(recovery, /`blocking` above\s+zero/);
});

test('step 5 says every reason inspect exits 1 with nothing staged', () => {
  assert.match(skillSection('5. Inspect what the session left behind'), /Exit `1` is an unreadable transcript or a refused-calls file that could not be saved/);
});

test('the rationale names every kind of refusal the sort can return', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  const kinds = [...source.matchAll(/kind: '([a-z-]+)', blocking: /g)].map((m) => m[1]);
  assert.deepEqual([...kinds].sort(), ['classifier', 'hook', 'permission-check', 'unrecognised']);
  const rationale = fs.readFileSync(path.join(REFERENCES, 'rationale.md'), 'utf8');
  for (const kind of kinds) assert.ok(rationale.includes(`\`${kind}\``), `rationale.md does not name \`${kind}\``);
});

// --- bug-2: a cwd inside a linked worktree must refuse loudly, never resolve --
// The whole point of these cases is the DIFFERENCE between the two ways a
// `.git` entry can be a file. A linked worktree's gitdir carries a
// `commondir`; a submodule's does not — verified empirically against real
// git plumbing, not assumed, which is why case 6 below builds an actual
// submodule rather than hand-rolling a `.git` file. Sniffing "`.git` is a
// file" alone would refuse inside a submodule, where resolving the working
// tree to itself is the correct answer.
//
// The refusal must exit 1, never 3: 3 is the ordinary "no run yet" answer,
// and an unattended loop that reads 3 as "nothing to do" would read a
// perfectly healthy run as absent. That conflation IS the bug.

test('a command run from inside a linked worktree refuses with exit 1 and names both the worktree and the project root', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-30', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const worktreePath = addWorktree(project, 'task-30', 'backlog/task-30');
  const before = fs.readFileSync(runFile(home, project));

  const out = run(worktreePath, home, 'heartbeat');

  assertRefused(out, 1, /is a linked git worktree, not a project root/);
  assert.match(out.stderr, new RegExp(worktreePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'refusal must name the worktree it was run from');
  assert.match(out.stderr, new RegExp(project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'refusal must name the project root to re-run from');
  // The live run is untouched, and nothing was keyed under the worktree.
  assert.ok(before.equals(fs.readFileSync(runFile(home, project))), 'the refusal must never write to the real run.json');
  assert.equal(fs.existsSync(path.join(home, encodeURIComponent(worktreePath))), false, 'nothing may be keyed under the worktree path');
});

test('the worktree refusal fires from a subdirectory of the worktree too — the walk reaches its .git before any parent', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-31', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const worktreePath = addWorktree(project, 'task-31', 'backlog/task-31');
  const nested = path.join(worktreePath, 'a', 'b');
  fs.mkdirSync(nested, { recursive: true });

  const out = run(nested, home, 'heartbeat');

  assertRefused(out, 1, /is a linked git worktree, not a project root/);
  assert.match(out.stderr, new RegExp(worktreePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

// git writes the pointer relative when it is configured to (`worktree.useRelativePaths`), and it is relative to the directory of the `.git` file, not to the cwd.
// From the top of the worktree the two are one directory, so only the call from inside it tells them apart.
test('the worktree refusal reads a relative gitdir pointer against the worktree, from its top and from a subdirectory', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-33', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const worktreePath = addWorktree(project, 'task-33', 'backlog/task-33');
  const pointer = path.join(worktreePath, '.git');
  const gitdir = /^gitdir: (.+)$/m.exec(fs.readFileSync(pointer, 'utf8'))[1];
  const relative = path.relative(worktreePath, path.resolve(worktreePath, gitdir));
  assert.ok(relative.startsWith('..'), `expected a relative path, got ${relative}`);
  fs.writeFileSync(pointer, `gitdir: ${relative}\n`);
  const nested = path.join(worktreePath, 'a', 'b');
  fs.mkdirSync(nested, { recursive: true });

  for (const cwd of [worktreePath, nested]) assertRefused(run(cwd, home, 'heartbeat'), 1, /is a linked git worktree/, cwd);
});

test('init --project pointed at a linked worktree refuses with exit 1 and writes nothing at all', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-32', 'Some task');
  const worktreePath = addWorktree(project, 'task-32', 'backlog/task-32');

  const out = run(project, home, 'init', '--project', worktreePath);

  assertRefused(out, 1, /is a linked git worktree, not a project root/);
  assert.match(out.stderr, new RegExp(worktreePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.deepEqual(fs.readdirSync(home), [], 'init must write nothing anywhere under BM_ORCH_HOME when it refuses');
});

test('a directory in no git repository at all still exits 1 with the original "no .git found" message — the new refusal must not reword it', (t) => {
  const { home } = orchFixture(t);
  // A temp directory with no .git anywhere up its chain. macOS /tmp is
  // itself inside no repository, so the walk runs to / and refuses there.
  const orphan = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-orphan-')));
  t.after(() => fs.rmSync(orphan, { recursive: true, force: true }));

  const out = run(orphan, home, 'heartbeat');

  assertRefused(out, 1, /no \.git found/);
  // The whole set of commands that do not read the cwd, because the person reading this error is standing in the wrong directory and choosing what to run next.
  assert.match(out.stderr, /for every command except init, plan and denials/);
});

// The other half of the refusal: these two take the project, or the file, from a flag, so the worktree they are called from means nothing to them.
test('plan --project and denials --jsonl answer from inside a linked worktree, where heartbeat refuses', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-33', 'Some task');
  const worktreePath = addWorktree(project, 'task-33', 'backlog/task-33');

  const plan = run(worktreePath, home, 'plan', '--project', project);
  assert.equal(plan.status, 0, plan.stderr);
  const denials = run(worktreePath, home, 'denials', '--jsonl', STREAM_NO_RESULT);
  assert.equal(denials.status, 0, denials.stderr);
  assertRefused(run(worktreePath, home, 'heartbeat'), 1, /is a linked git worktree, not a project root/);
});

test('a submodule working tree resolves to itself and is never refused — commondir, not "\.git is a file", is the discriminator', (t) => {
  const { home } = orchFixture(t);
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-submodule-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  // A real submodule, because the entire claim under test is what git's own
  // plumbing writes: a submodule gitdir (<super>/.git/modules/<name>) has no
  // `commondir` entry, a worktree gitdir (<main>/.git/worktrees/<name>) does.
  // `protocol.file.allow=always` is required for a local-path submodule on
  // git >= 2.38.
  const inner = path.join(scratch, 'inner');
  const superRepo = path.join(scratch, 'super');
  fs.mkdirSync(inner);
  fs.mkdirSync(superRepo);
  const ident = ['-c', 'user.email=test@example.com', '-c', 'user.name=Test'];
  for (const repo of [inner, superRepo]) {
    // `-b main` because the run's default base is `main` and this machine's git may default to `master`; every other fixture here pins it the same way.
    assert.equal(spawnSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { encoding: 'utf8' }).status, 0);
    fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
    spawnSync('git', ['-C', repo, 'add', '-A'], { encoding: 'utf8' });
    assert.equal(spawnSync('git', ['-C', repo, ...ident, 'commit', '-qm', 'seed'], { encoding: 'utf8' }).status, 0);
  }
  const added = spawnSync('git', ['-C', superRepo, '-c', 'protocol.file.allow=always', ...ident, 'submodule', 'add', '-q', inner, 'sub'], { encoding: 'utf8' });
  assert.equal(added.status, 0, added.stderr);
  const submodule = path.join(superRepo, 'sub');
  assert.equal(fs.statSync(path.join(submodule, '.git')).isFile(), true, 'fixture sanity: a submodule .git is a file');

  // init keys the run under the submodule's own path (no refusal), and a
  // later command run from inside it finds that same run.
  assert.equal(run(submodule, home, 'init', '--project', submodule).status, 0);
  const out = run(submodule, home, 'heartbeat');

  assert.equal(out.status, 0, out.stderr);
  assert.equal(fs.existsSync(runFile(home, submodule)), true, 'the submodule must resolve to itself, exactly as before');
});

test('verify --cwd pointed at a real linked worktree is untouched by the refusal — the flag names a worktree deliberately', (t) => {
  const { home, project } = orchFixture(t);
  seedReadyTask(project, 'task-33', 'Some task');
  assert.equal(run(project, home, 'init', '--project', project).status, 0);
  const worktreePath = addWorktree(project, 'task-33', 'backlog/task-33');
  fs.writeFileSync(path.join(worktreePath, 'backlog', 'verify.json'), JSON.stringify({ commands: ['node -e "process.exit(0)"'] }));

  const out = run(project, home, 'verify', 'task-33', '--cwd', worktreePath, '--json');

  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, true);
});

// --- the references split: what left the body must stay reachable ----------
// SKILL.md is injected in full into every turn of a run, and a run is several
// hundred turns long — 60,168 chars of it, measured off a real run's
// transcript, against backlog-execute's 10,736. So the two parts a *clean* run
// never reads (the recovery path, and the evidence behind the rules) live in
// references/ and are read on demand. These cases pin the two ways that split
// can go wrong: a rule that lost its story also losing itself, and a reference
// nothing points at.

const REFERENCES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'references');

test("the body's recovery stub points at references/recovery.md", () => {
  // The failure this guards is narrow and expensive: §10 gets moved out and
  // the pointer does not follow, leaving an unattended run with no instruction
  // at the one moment it is already in trouble.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  assert.ok(text.includes('references/recovery.md'), 'SKILL.md no longer names references/recovery.md');
  assert.ok(fs.existsSync(path.join(REFERENCES, 'recovery.md')), 'references/recovery.md is gone');
});

// The verdicts recovery.md explains, in file order: a bullet of its own that opens with the name, not the bare word — "inspection", "parked" and "skips" are
// all over the rest of the file.
const verdictBullets = (text) => [...text.matchAll(/^- \*\*`([^`]+)`\*\* —/gm)].map((m) => m[1]);

test('references/recovery.md explains exactly the six reconcile verdicts', () => {
  // `reconcile` prints exactly one of six suggestions per item (`skip` since
  // task-48, tracker projects only; `resume-after-limit` since #628). A
  // recovery doc missing one strands a run on the case it dropped, with no
  // other file saying what that word means — and one it explains that
  // `reconcile` never prints is a verdict renamed on one side only.
  const text = fs.readFileSync(path.join(REFERENCES, 'recovery.md'), 'utf8');
  const six = ['inspect', 'park', 'redispatch-after-stop', 'resume-after-limit', 'resume-session', 'skip'];
  assert.deepEqual(verdictBullets(text).sort(), six);
  assert.deepEqual(verdictBullets(`${text}\n- **\`adopt\`** — a seventh.\n`).sort(), ['adopt', ...six], 'a seventh verdict bullet goes unread');
});

test('references/recovery.md still bills a resumed session rather than abandoning it', () => {
  // This is the ruling that deliberately contradicts backlog-groom, which
  // prescribes `stop --abandon` for a marker that looks identical. A
  // re-layout is exactly how a surprising rule gets "corrected" back to the
  // sibling skill's version by someone reading only one of them.
  const text = fs.readFileSync(path.join(REFERENCES, 'recovery.md'), 'utf8');
  assert.ok(text.includes('`--abandon` is not used'), 'recovery.md no longer states that a resumed session is billed, not abandoned');
});

test('every call that may wait 300 s on git tells the session to raise the Bash timeout', () => {
  // The default ends a call at 120 s, so without this the tool's own timeout branch — the park, the attention entry, the run's ending — is never reached.
  const files = [SKILL_MD, ...fs.readdirSync(REFERENCES).filter((f) => f.endsWith('.md')).map((f) => path.join(REFERENCES, f))];
  const call = /orchestrate\.mjs" (?:worktree|merge-check|cleanup|abort)\b.*\n(?:.*\n)*?```\n([\s\S]{0,200})/g;
  let calls = 0;
  for (const file of files) {
    for (const match of fs.readFileSync(file, 'utf8').matchAll(call)) {
      calls += 1;
      assert.ok(match[1].includes('timeout: 600000'), `${path.basename(file)}: nothing raises the Bash timeout after ${match[0].split('\n')[0]}`);
    }
  }
  assert.equal(calls, 7, 'a call was added or removed: the scan above has to reach every one');
});

test('the body keeps the rules whose stories moved to references/', () => {
  // One assertion per rule, each naming the rule rather than the string, so a
  // failure says which rule was lost instead of "substring not found". Every
  // one of these had a paragraph of evidence moved out from under it. A fixed sequence of repository checks is no rule of the body's at all: it goes into an
  // `orchestrate.mjs` subcommand, where it is unit-tested against real repositories, and the body says to run it and act on its verdict.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const RULES = [
    ['git revert -m 1', 'undoing a completed merge is a revert'],
    ['reset --hard', 'and never a hard reset'],
    ['it is a wait, not a groom job', 'an item a session is grooming or executing is gated, and nobody is told to groom it'],
    ['A leftover does not clear by itself', 'a stamp or claim nobody is behind is ended by a person, and the summary says how'],
    ['never clear one yourself', 'the driver does not end a stamp or claim that may be a live session'],
    ['a `parked` one is freed by no groom', 'a groom frees only a hold left by a question; everything else waits for a person to clear it'],
    ['have not been read yet — try again in a moment` is a wait as well', 'an item whose claims are not known yet is not a groom job'],
    ['list every item on hold', 'the summary names held items as waiting for a person, apart from the ones that want a groom'],
    ['names what has to be decided, never that nobody\nanswered', 'the attention detail is the reason a person reads, so it names the open decision'],
    ['also claim an issue this run has not claimed yet, or whose\nclaim it handed over, so either can print `"stage":"skipped"`', 'a stop for a person claims first, and can lose the issue'],
    ['--no-ff', 'every item merges as its own merge commit'],
    ['( cd ', 'worktree-scoped backlog.mjs calls run in a subshell'],
    ['the next command is `cd "<project root>"`, alone', 'a driver that landed in a worktree returns to the project root by itself'],
    ["That holds over Claude Code's own environment note", 'the worktree note telling a session not to cd back does not bind the driver'],
    ['Never end the turn to ask first', 'a driver outside the project root does not stop to ask for permission to return'],
    ['--permission-mode auto', 'the dispatch rung'],
    ['BM_PLUGIN_ROOT', "step 8's launcher carries its paths in named env variables"],
    // Task 6 of the body shrink: each rule below had a paragraph of evidence moved to references/rationale.md; the needle is a phrase of the one statement
    // the body kept.
    ['`--model opus` stays on the line', 'every launch line carries --model opus, the retry and fix-loop lines included'],
    ['never run this body under zsh', 'the --settings expansion is correct only under sh'],
    [
      'the path `orchestrate.mjs headless-settings <id>` printed, else the main tree',
      'a per-item session gets ONE --settings: the allowlist file the verb printed, else settings.local.json'
    ],
    ['never a second `--settings` beside it', 'the allowlist rides the one --settings flag, because claude keeps only the last'],
    ['never in front of `nohup`', 'BM_ORCH_RUN is a prefix on exec inside the sh -c body'],
    ['**`unset COREPACK_ROOT;` opens the `sh -c \'…\'` body of every launch line', 'every launch line unsets COREPACK_ROOT inside its sh -c body'],
    ['and no `:` or `/` in it', "the session's -n name is the item id, with a space separator and no : or /"],
    ['retry names itself `orch <id> retry 1`**', "the retry's -n name carries the retry counter"],
    ['If this call exits `10` a stop landed in the gap', 'a refused pid record is not retried or worked around'],
    ['`<dir>/logs/<id>.pid` — `--abort` reads that file first', 'the echo $! line writes exactly the path abort reads'],
    ['No apostrophes" above governs only the fixed marker text', 'prose this run did not compose is the general form of the no-apostrophes rule'],
    ['**`test -s "<file>" &&` ahead of the assignment**', "the retry launcher guards its prompt file so an empty one spawns nothing"],
    ['**The Write tool, never a heredoc and never `printf`.**', 'retry and fix prompts are written with the Write tool'],
    ['retry is the session most tempted to background', 'the retry prompt ends with the fresh dispatch background rule'],
    ['**That note is fixed text, not the classifier\'s message.**', 'the merge-mode probe note is fixed text'],
    ['do **not** "tighten" it to `dontAsk`', '`auto` is not tightened to dontAsk plus an allowlist'],
    ['Substitute `<dir>` once, into `env`', "step 8's launcher substitutes <dir> once"],
    ['`branch -d` runs in the base tree, never `$PWD`', 'cleanup commands that follow a merge run in the tree the merge happened in'],
    ["**Make this call, and §9's `merge-check` and `cleanup`, with the Bash tool's `timeout: 600000`.**", 'the three calls that wait 300 s on git raise the Bash timeout'],
    ['never report the second as a missing item', 'a worktree park has two causes, and a check that hit its limit is not a missing item'],
    ['which says nothing about whether a branch or a tree exists', 'a worktree exit 1 can be a probe read that hit its limit'],
    ['git gave no answer: that is no evidence about the merge', 'a cleanup whose git hit its limit says nothing about whether the merge happened'],
    ['The entries are **never committed**', "the runner's own exclude entries are never committed"],
    ['`node_modules` is listed **bare**', 'the node_modules exclude entry is bare, so it matches a symlink'],
    ['walked by this skill and', 'the merge, the only door back into the base, is walked by the orchestrator and never by the session'],
    ['`fix-mode` decides fresh or resume', 'the fix loop mode is the tool\'s decision, not the driver\'s'],
    // Final-review fixes: the retry's own transcript is inspected, and a null denial count is unknown rather than clean.
    ['inspect <id> --jsonl "<dir>/logs/<id>-retry-1.jsonl"', "after a retry the run inspects the RETRY's transcript, never the first session's again"],
    ['`null` means unknown, never clean', 'an item with no transcript in this run reports denials unknown, never a clean zero'],
    // PR mode: each statement the body gained, its story and rare branches in references/tracker.md (§2 PR mode's run branch, §4, §9, §10 The pull request).
    ['**from here on every `<base>` in this file is the run branch**', 'a pr run records its run branch as base, so every <base> command targets it'],
    ['**Skip both commands when `status --json` shows `mergeMode` `pr`**', "a pr run skips §4's pull, keyed on the requested mode"],
    ['parking this item, then §10\'s _Finishing_', 'stopping the run goes through §10, so a failed finish opens the PR as a done one does'],
    ["gh pr list --head <head> --state open --json url --jq '.[0].url // empty'", 'the finish asks whether an OPEN PR already exists before creating one'],
    ['**When `status --json` shows `mergeMode` `pr`, some item is `merged`', 'the PR gate keys on the requested mergeMode: a degraded pr run opens its PR'],
    ['gh pr create --base <target> --head <head> --title "<title>" --body-file "<bodyFile>"', "the PR is opened by the driver, from pr-draft's head and target"],
    ['pr --url "<url>"', "the PR's url is recorded on the run"],
    ['is not a park and changes no finish status', 'a failed or denied gh pr create is not a park'],
    ['some item is `merged` or carries `landedAt`', 'an item that landed on the run branch without reading merged is owed the PR too'],
    ['in the session whose `abort` ended the run it comes after `abort` has returned', 'an aborted pr run still gets its PR, from the one session that ended it'],
    ["**Once such a run has ended — `finish` or `abort` has run — open its merged items' issues again:**", 'a run that ends with no PR gives its closed issues back'],
    ['the local run branch is kept and nothing deletes it', 'an opened PR leaves the local run branch in place'],
    ['**In a `pr` run that branch is `prTarget`, never the run branch**', "a pr run's merge list names prTarget, never the run branch"],
    ['PR mode adds no fourth git command', "the push hard limit names gh pr create as PR mode's one extra remote write"],
    // Groom drift: the one statement §5 gained; the story is references/rationale.md §5.
    ['`stage <id> ungroomed --plan-stale` — no `--note`, the tool reads that line itself — then skip review, verify, retry and park', 'a plan-stale Outcome is staged ungroomed with its mark, and nothing else runs on it'],
    // The grouped reviewer: §2 records the reviewer config once, §7 reviews through the backlog-review procedure. Each needle is a phrase of the one
    // statement the body keeps; the dispatch itself lives only in procedure.md.
    ['[--review-mode same|split', 'the trigger accepts the review flags'],
    ['**Before `init`, run `review.mjs config`', 'the reviewer config is resolved by review.mjs config before init and recorded by it'],
    ["--review-config '<reviewConfig>'", "every scope carries the run file's recorded reviewer config"],
    ['config --defaults', 'a run file with no reviewConfig reviews on the default config, never the current review.json'],
    ['scope --previous <the latest manifest>', "a fix loop's re-review rescopes against the latest manifest"],
    ['--carried', "a fix loop's re-review passes the groups it does not re-run as carried reports"],
    ["`merge`'s finding lines, verbatim", "the fix prompt file holds merge's resolved finding lines and the merged report path"],
    ['skills/backlog-review/references/procedure.md', '§7 delegates the dispatch to the backlog-review procedure'],
    // The review's heartbeat: two statements; why a helper, and why it looks for the driver's process, in references/rationale.md §7.
    ['**All three commands in one Bash call, before every review, a re-review included.**', 'every review starts keepalive, which stamps the run while its reviewers run'],
    ['Nothing waits for it, stops it or records its pid', "the keepalive helper ends itself and is never taken for the item's session"],
    // questionMode decide: the one statement §3 gained; the rule itself (research, decide, the five stop reasons) lives in references/questions.md.
    ['park only for the five stop reasons', 'under decide the run decides what a follow-up commit can undo and parks only for the five stop reasons'],
    // The fix-loop limit: three statements; the sentences that hold the first two are pinned word for word in their own case below.
    ['add `--fix-loops <n>` to `init`', "the trigger's fix-loop limit reaches init, which records it"],
    ['a run file without `fixLoopLimit` reads as `2`', 'a run started before the limit could be picked keeps its two loops'],
    ['Never take it from the trigger', 'a resumed driver never saw the trigger, so the limit is read from the run file'],
    // The usage limit: two statements, the continuation and its story in references/usage-limit.md.
    [
      '**exit `12`** — the session hit the Claude usage limit',
      "watch's exit 12 is the usage limit: a future until stages nothing, records no attention entry and ends the turn; a past one continues per usage-limit.md"
    ],
    ['non-null `limit` exactly as to', "a non-null limit from inspect gets exit 12's reaction, never a failure shape"],
    // The archive retention: one statement; why 20, why a count and why run files are kept live beside pruneArchivedSidecars in orchestrate.mjs.
    ['keeps the newest 20 archived sidecar directories', "init prunes archived sidecars past the newest 20, so a driver never relies on an older run's logs/"]
  ];
  for (const [needle, rule] of RULES) {
    assert.ok(text.includes(needle), `SKILL.md lost the rule: ${rule} (${needle})`);
  }
});

// #1022: four documents said that an aborted run opens no pull request, while its merged items' issues were closed already. The rule is reversed; this fails
// when a later edit puts the old sentence back in any of them, and pins that the reopen follows the failed `gh pr create` in the body.
test('#1022: no document says an aborted run opens no PR, and SKILL.md runs reopen-merged after a gh pr create that gave none', () => {
  const fold = (file) => fs.readFileSync(file, 'utf8').replace(/\s*\n\s*/g, ' ');
  const repo = path.join(REFERENCES, '..', '..', '..');
  const files = [
    SKILL_MD,
    path.join(REFERENCES, 'recovery.md'),
    path.join(REFERENCES, 'tracker.md'),
    path.join(repo, 'docs', 'subsystems', 'invariants.md'),
    path.join(repo, '.claude', 'rules', 'orchestrator.md')
  ];
  const OLD = [/`aborted` or `paused` run opens no PR/, /abort opens no PR/, /No PR on `paused` or `aborted`/, /no PR opens on `paused` (\([^)]*\) )?or on `aborted`/i, /no PR opens on `paused` or `aborted`/];
  for (const file of files) for (const old of OLD) assert.doesNotMatch(fold(file), old, file);

  const body = fold(SKILL_MD);
  const create = body.indexOf('gh pr create --base <target>');
  const reopen = body.indexOf('orchestrate.mjs" reopen-merged');
  assert.ok(create !== -1 && reopen > create, 'SKILL.md §10 must name reopen-merged after the gh pr create line');
  assert.ok(fold(path.join(REFERENCES, 'recovery.md')).includes('Only the session whose `abort` ended the run opens it.'));
});

// #628: the usage-limit continuation lives in references/ only, so its load-bearing lines are pinned there — the same shape as the body's RULES, read
// with line breaks folded so a reflow is not a failure.
test('references/usage-limit.md keeps the continuation rules', () => {
  const read = (name) => fs.readFileSync(path.join(REFERENCES, name), 'utf8').replace(/\s*\n\s*/g, ' ');
  const RULES = [
    ['usage-limit.md', '`resume-after-limit`', 'the reconcile verdict that leads here'],
    ['usage-limit.md', '<id>-limit-<n>.jsonl', 'a continuation transcript has its own -limit- slot'],
    ['usage-limit.md', '--resume <session>', 'a continuation resumes the cut-off session in place'],
    [
      'usage-limit.md',
      'Never run a command in the background, and never end a turn with one still running; run tests, typecheck and build in the foreground. One exception: a dev server for Playwright browser verification, its pid recorded in the call that starts it and killed by that pid, never by pattern, before the turn ends.',
      "the continuation prompt ends with the fresh dispatch's background rule, word for word"
    ],
    ['usage-limit.md', '--session <session>', 'the continuation re-stages with --session, which drops the stamp'],
    ['usage-limit.md', 'never `--fix-loop`', 'a limit never counts against fixLoops'],
    ['usage-limit.md', 'usage-hold.json', 'deleting the hold file is how a person clears a wrong hold'],
    ['recovery.md', '`resume-after-limit`', 'recovery.md routes the verdict to usage-limit.md']
  ];
  for (const [file, needle, rule] of RULES) {
    assert.ok(read(file).includes(needle), `references/${file} lost the rule: ${rule} (${needle})`);
  }
});

// The scan behind the no-history guard below, factored out so its pattern is proved on synthetic text (the self-tests after it) rather than only on whatever
// SKILL.md happens to contain today — a guard whose only input is the file it guards cannot show it would catch the next offender. Returns each offending line
// as `"<lineNo>: <trimmed line>"`, 1-based. What is inside a fence is `fencedLines`' answer and is exempt: a toggle of this function's own took an inline
// ```span``` for an opener and a ``` inside a ```` block for its end, and read nothing from there on (#1061).
// History is `bug-N` / `task-N`, `#N` with one digit or more (a single-digit `#3` is the same backstory as `#226`), or a run id, `run-` + 8 digits + `-` +
// 6 digits — the full shape only, so `run-2026` or `run-id` prose stays clean. A line containing any allowlisted substring is exempt.
function historyOffenders(text, allowed) {
  const offenders = [];
  const fenced = new Set(fencedLines(text).map((l) => l.line));
  text.split('\n').forEach((line, i) => {
    if (fenced.has(i + 1)) return;
    if (/\b(bug|task)-[0-9]+|#[0-9]+|\brun-[0-9]{8}-[0-9]{6}\b/.test(line) && !allowed.some((a) => line.includes(a))) {
      offenders.push(`${i + 1}: ${line.trim().slice(0, 140)}`);
    }
  });
  return offenders;
}

test('historyOffenders flags bug-N, task-N, #N of any width and full run ids, and nothing shaped like them but shorter', () => {
  assert.deepEqual(historyOffenders('see bug-7 for why', []), ['1: see bug-7 for why']);
  assert.deepEqual(historyOffenders('task-12 moved', []), ['1: task-12 moved']);
  assert.deepEqual(historyOffenders('(#3)', []), ['1: (#3)']);
  assert.deepEqual(historyOffenders('(#226;', []), ['1: (#226;']);
  assert.deepEqual(historyOffenders('in run-20260923-154625 it failed', []), ['1: in run-20260923-154625 it failed']);
  assert.deepEqual(historyOffenders('a run-2026 note', []), []);
  assert.deepEqual(historyOffenders('the run-id field', []), []);
});

test('historyOffenders exempts backtick and tilde fences, indented openers included, and only until the fence closes', () => {
  const json = ['```json', '{ "runId": "run-20260831-123118" }', '```', '{ "runId": "run-20260831-123118" }'].join('\n');
  assert.deepEqual(historyOffenders(json, []), ['4: { "runId": "run-20260831-123118" }']);
  const tilde = ['~~~', 'bug-4', '~~~', 'bug-4'].join('\n');
  assert.deepEqual(historyOffenders(tilde, []), ['4: bug-4']);
  const indented = ['   ```bash', 'echo bug-4', '   ```'].join('\n');
  assert.deepEqual(historyOffenders(indented, []), []);
});

test('historyOffenders is not switched off by an inline span that opens a line, or by a fence quoted inside a longer one', () => {
  assert.deepEqual(historyOffenders(['```span``` opens the line', 'see bug-7 for why'].join('\n'), []), ['2: see bug-7 for why']);
  const four = ['````md', '```bash', 'echo bug-4', '````', 'see bug-7 for why'].join('\n');
  assert.deepEqual(historyOffenders(four, []), ['5: see bug-7 for why']);
});

test('historyOffenders honours the allowlist and reports 1-based line numbers with the line trimmed', () => {
  const line = 'Ids are `31`, never `#31` (`#` opens a shell comment).';
  assert.deepEqual(historyOffenders(line, ['never `#31`']), []);
  assert.deepEqual(historyOffenders(line, []), [`1: ${line}`]);
  assert.deepEqual(historyOffenders(['clean', '', '   bug-9 here  '].join('\n'), []), ['3: bug-9 here']);
});

test('the SKILL.md body carries no bug-N / task-N / #N / run-id history outside fenced blocks; history lives in references/rationale.md', () => {
  // A backstory that names the defect it came from is evidence, not instruction: it costs every turn of every run for a sentence the run never acts on. The
  // body keeps the rule as one imperative statement and `references/rationale.md` keeps the story. Fenced blocks — ``` or ~~~ — are exempt because they hold
  // text the run TYPES or is shown (the `plan` sample board, example ids, the sample `init` output's run id), and an id there is data, not history. ALLOWED
  // lists any prose line that must keep a number anyway, each with the reason it is an instruction. The pattern is `#` plus one or more digits, not only the
  // parenthesised `(#N)` form: `(#226;` slipped past a narrower one once. A run id (`run-YYYYMMDD-HHMMSS`) is history too — it names the run an incident
  // happened in, which is exactly the story rationale.md exists to hold (#247). The scan itself is `historyOffenders`, above.
  const ALLOWED = [
    // "Ids inside a run are bare issue numbers, `31`, never `#31`" — an instruction about what to type (`#` opens a shell comment), not a backstory; the
    // number is an example id, not a reference to a defect.
    'never `#31`'
  ];
  const offenders = historyOffenders(fs.readFileSync(SKILL_MD, 'utf8'), ALLOWED);
  assert.deepEqual(offenders, [], `history is back in the SKILL.md body (move it to references/rationale.md):\n${offenders.join('\n')}`);
});

test('the SKILL.md body size is reported against its baselines — informational, it can never fail', (t) => {
  // INFORMATIONAL ONLY, and it must never become an assertion. The body is resident for every turn of a run, so its growth is a cost nobody sees in a diff;
  // this line makes it visible in every test run instead. A hard budget was the rejected alternative: a size cap is how a load-bearing rule gets compressed
  // away to fit, which has already happened twice on this machine. When the size and a rule disagree, the rule wins and the number moves — edit
  // AFTER_SHRINK to the new measurement, do not turn the comparison into a check.
  //
  // Units: the 2026-09-01 baseline is CHARACTERS (read off a transcript's injected skill text), the 2026-10-05 "before" figure is BYTES (`wc -c`, em dashes
  // count three), and AFTER_SHRINK is characters (`wc -m`) — so each baseline is compared in its own unit, and both sizes are printed.
  const BASELINE_2026_09_01_CHARS = 60168;
  const BEFORE_SHRINK_2026_10_05_BYTES = 151246;
  const AFTER_SHRINK_CHARS = 104745; // `wc -m skills/backlog-orchestrate/SKILL.md` when the body-shrink plan landed
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const chars = text.length;
  const bytes = Buffer.byteLength(text, 'utf8');
  const fmt = (n) => n.toLocaleString('en-US');
  const delta = (now, from) => `${now >= from ? '+' : '-'}${fmt(Math.abs(now - from))}`;
  t.diagnostic(
    `SKILL.md body: ${fmt(chars)} chars (${fmt(bytes)} bytes) — ${delta(chars, BASELINE_2026_09_01_CHARS)} chars vs the 2026-09-01 trim (${fmt(BASELINE_2026_09_01_CHARS)}), ` +
      `${delta(bytes, BEFORE_SHRINK_2026_10_05_BYTES)} bytes vs before the 2026-10-05 shrink (${fmt(BEFORE_SHRINK_2026_10_05_BYTES)}), ` +
      `${delta(chars, AFTER_SHRINK_CHARS)} chars vs when the shrink landed (${fmt(AFTER_SHRINK_CHARS)})`
  );
});

// Every `references/*.md`, as absolute paths, read from the directory for the reason the next comment gives.
function referenceFiles() {
  return fs
    .readdirSync(REFERENCES)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => path.join(REFERENCES, f));
}

// The whole text a tracker run reads: the body, then every `references/*.md`. Read from the directory rather than a list, so a reference added later is
// picked up by every case that calls this without anybody remembering to add it here. A case whose needle may live in either place reads it; a case whose
// needle must stay in the body (a literal git call, a launch line) keeps reading `SKILL_MD` on its own.
function skillText() {
  return [SKILL_MD, ...referenceFiles()].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
}

test('the body and recovery.md both send a github-source run to references/tracker.md, in a sentence that names github', () => {
  // The trigger is the point, not the filename: a body that names the file but not WHEN to read it leaves a tracker run working from the files-project
  // text alone, and a files run opening a file it never needed. The run file has no `source` field, so the predicate is the committed marker. There are
  // TWO entry paths and each has to carry it: a fresh run reads the file before §1, but a `--resume` or unpaused run goes recovery.md -> `reconcile` ->
  // the loop and never executes §1, so recovery.md must say it too — after `claim`, before `reconcile`.
  const sentenceNaming = (text) => {
    const at = text.indexOf('references/tracker.md');
    assert.ok(at !== -1, 'the text never names references/tracker.md');
    // A paragraph, cut at the nearest blank line or bullet, so a neighbouring bullet cannot lend its words to the sentence.
    const start = Math.max(text.lastIndexOf('\n\n', at), text.lastIndexOf('\n- ', at)) + 1;
    const ends = [text.indexOf('\n\n', at), text.indexOf('\n- ', at)].filter((i) => i !== -1);
    const end = ends.length ? Math.min(...ends) : text.length;
    const paragraph = text.slice(start, end).replace(/\s*\n\s*/g, ' ');
    return paragraph.split(/(?<=[.!?])\s+(?=[A-Z*`])/).find((s) => s.includes('references/tracker.md'));
  };
  const bodySentence = sentenceNaming(fs.readFileSync(SKILL_MD, 'utf8'));
  const recoverySentence = sentenceNaming(fs.readFileSync(path.join(REFERENCES, 'recovery.md'), 'utf8'));
  for (const [name, sentence] of [
    ['SKILL.md', bodySentence],
    ['recovery.md', recoverySentence]
  ]) {
    assert.match(sentence, /`github`/, `${name}: the sentence naming references/tracker.md does not say github: ${sentence}`);
    assert.match(sentence, /backlog\/source\.json/, `${name}: the trigger is not the committed source marker`);
    assert.match(sentence, /in full/, `${name}: the trigger does not say to read the file in full`);
  }
  assert.match(bodySentence, /before §1/, 'SKILL.md: the fresh-run trigger does not say before §1');
  assert.match(bodySentence, /--resume/, 'SKILL.md: the trigger does not cover a resumed run');
  assert.match(recoverySentence, /after `claim`/, 'recovery.md: the trigger does not say when, relative to `claim`');
  assert.match(recoverySentence, /before `reconcile`/, 'recovery.md: the trigger does not say it comes before `reconcile`');
  assert.ok(fs.existsSync(path.join(REFERENCES, 'tracker.md')), 'references/tracker.md does not exist');
});

test('the tracker rules that left the body are still in body + references, and the body keeps a marker at every site', () => {
  // Move, never delete: each needle is a rule or a `--detail` template that now lives in references/tracker.md. The body half is the marker, which has to
  // name the file so a tracker run that skipped the up-front read still finds it at the step.
  const all = skillText();
  const flatAll = all.replace(/\s*\n\s*/g, ' ');
  for (const [rule, needle] of [
    ['the attention comment marker', '<!-- bm:attention kind=… run=… -->'],
    ['a claim elsewhere is a skip', '"stage":"skipped"'],
    ['the claim-refused park', 'the claim for this item was refused'],
    ['the pull-failure park', 'cannot fast-forward onto origin'],
    ['the outcome clause of the dispatch marker', 'outcome <dir>/outcomes/<n>.md'],
    ['the snapshot the reviewer reads', 'snapshot <n>'],
    ['the rejected-push park', 'merge landed locally but the push was rejected'],
    ['the refused-close park', 'merged and pushed; the issue was not closed'],
    ['finish stamps the last-touched claim', 'finished: { at, status }'],
    ['abort releases every claim', 'gives every claim the run still holds back']
  ]) {
    assert.ok(flatAll.includes(needle), `the tracker rule is gone from body + references: ${rule} (${needle})`);
  }
  const body = fs.readFileSync(SKILL_MD, 'utf8');
  const markers = body.match(/references\/tracker\.md/g) ?? [];
  assert.ok(markers.length >= 12, `only ${markers.length} references/tracker.md pointers in the body — a moved site lost its marker`);
});

test('every file under references/ is named by the body', () => {
  // An unreferenced reference is a file no session will ever open. Reading
  // them is not automatic — the body has to say when.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const files = fs.readdirSync(REFERENCES).filter((f) => f.endsWith('.md'));
  assert.ok(files.length > 0, 'references/ has no .md files');
  for (const f of files) {
    assert.ok(text.includes(`references/${f}`), `references/${f} is never named in SKILL.md`);
  }
});

// Task 5 of the body-shrink plan: four rare-path sections left the body. Each is read on an OBSERVABLE event inside the loop (an exit code, a merge result, a
// `merge-check`/`cleanup`/`verify` output, a found question), and the loop is the one place a fresh run and a resumed run both pass through — a resumed run goes
// recovery.md -> `claim` -> `reconcile` -> the loop, never §1, so a trigger phrased on "before §1" would miss it. These cases pin that the trigger is in the
// SAME SENTENCE as the file's name, never a "see also". A reference the driver opens stays in its context, so only a file a clean run never opens leaves the
// floor: one reference per phase would be the same bytes plus the calls that fetch them.

// Every sentence of `text` that names `needle`, each cut from its own paragraph (a blank line, a bullet or a table row bounds it) so a neighbour cannot lend
// its words.
function sentencesNaming(text, needle) {
  const found = [];
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const start = Math.max(text.lastIndexOf('\n\n', at), text.lastIndexOf('\n- ', at), text.lastIndexOf('\n|', at)) + 1;
    const ends = [text.indexOf('\n\n', at), text.indexOf('\n- ', at), text.indexOf('\n|', at)].filter((i) => i !== -1);
    const end = ends.length ? Math.min(...ends) : text.length;
    const paragraph = text.slice(start, end).replace(/\s*\n\s*/g, ' ');
    for (const s of paragraph.split(/(?<=[.!?])\s+(?=[A-Z*`|])/)) if (s.includes(needle)) found.push(s);
  }
  return found;
}

const RARE_PATH_REFERENCES = [
  ['questions.md', [/question/i]],
  ['stopping.md', [/exits `6` or `10`/]],
  ['merge-failures.md', [/merge call does not succeed/, /`overlap`/, /`runnerFix`/]],
  // The reviewer procedure's three no-verdict branches: `merge` still incomplete after its one coverage retry, `scope` finding an empty committed diff, and
  // `scope` or `merge` exiting 1 — without that last trigger a headless driver handed an error line instead of a verdict has no rule to follow.
  [
    'check-failures.md',
    [/`verify` exits non-zero/, /review says `fix` with `fixLoops` at or past the run's `fixLoopLimit`/, /"verdict":"incomplete"/, /"files":0/, /`scope` or `merge` exits `1`/]
  ]
];

test('the body names each rare-path reference in the sentence that states its trigger', () => {
  const body = fs.readFileSync(SKILL_MD, 'utf8');
  for (const [file, triggers] of RARE_PATH_REFERENCES) {
    assert.ok(fs.existsSync(path.join(REFERENCES, file)), `references/${file} does not exist`);
    const sentences = sentencesNaming(body, `references/${file}`);
    assert.ok(sentences.length > 0, `SKILL.md never names references/${file}`);
    for (const trigger of triggers) {
      assert.ok(
        sentences.some((s) => trigger.test(s)),
        `no sentence naming references/${file} carries the trigger ${trigger}: ${sentences.join(' | ')}`
      );
    }
  }
});

test('the body no longer carries the rare-path prose, and the four references hold it', () => {
  // Flattened, so a needle that prose wrapping splits across two lines still matches.
  const flatten = (s) => s.replace(/\s*\n\s*/g, ' ');
  const body = flatten(fs.readFileSync(SKILL_MD, 'utf8'));
  const read = (f) => flatten(fs.readFileSync(path.join(REFERENCES, f), 'utf8'));
  // Moved, not deleted: each needle is a rule or a template that now lives in exactly one reference, and is absent from the body.
  for (const [file, needle, rule] of [
    ['questions.md', 'assume <id> --json', 'a decided answer is recorded with `assume`'],
    ['questions.md', '--detail "stop reason 4 — a product fork no document settles: <the decision that is open, your words>"', 'a stop under `decide` names the open decision, which is what the board shows as why the item is held'],
    ['questions.md', 'A decided answer is an assumption', 'a decided answer is written as an assumption, never as a human ruling'],
    ['stopping.md', 'You are here because `stage <id> preflight` or `stage <id> dispatched` exited `6`', 'the pause path'],
    ['stopping.md', 'You are here because a command exited `10`', 'the stop path'],
    ['stopping.md', 'inspect any worktree', 'an abort refused with 7 inspects no worktree'],
    ['merge-failures.md', 'Blocked by classifier.', 'the classifier denial'],
    ['merge-failures.md', 'would be overwritten by merge', 'the pre-merge refusal'],
    [
      'merge-failures.md',
      '--detail "merge refused before it started: local changes in the base tree would be overwritten — worktree and branch kept"',
      'a pre-merge refusal the overlap probe cannot see (untracked files) is parked by hand with fixed words, never looped on merge-check'
    ],
    [
      'recovery.md',
      'rm -rf "$PWD/.worktrees/<id>"',
      'an abort whose worktree removal fails with "failed to delete" finishes the delete by hand on the literal path — cleanup refuses an aborted item'
    ],
    ['merge-failures.md', 'merge --no-edit refs/heads/<base>', 'the worktree-side resolve'],
    ['merge-failures.md', 'runner fix — the remainder of this run follows the repo copy', 'the runner-fix switch'],
    // The item's own count first: a refused fix session lands here on its first loop, and an item a person sent back is past the limit, so the limit alone
    // would report loops nobody ran.
    ['check-failures.md', '--detail "<n> fix loops (limit <limit>), still:', 'the exhausted review loop'],
    ['check-failures.md', '--detail "<n> fix loops (limit <limit>), verification still red', 'the exhausted verify loop'],
    ['check-failures.md', "`fixLoops` is at or past the run's `fixLoopLimit`", 'an item a person sent back past the limit is stopped too'],
    ['check-failures.md', 'could not run this command', 'a verify row that never executed']
  ]) {
    assert.ok(read(file).includes(needle), `references/${file} lost ${rule} (${needle})`);
    assert.ok(!body.includes(needle), `SKILL.md still carries ${rule} (${needle}) — it should now live only in references/${file}`);
  }
  // What stays in the body, each with the reason it cannot leave.
  for (const [needle, rule] of [
    ['git -C "<base tree>" merge --no-ff --no-edit refs/heads/backlog/<id>', 'the literal merge — the classifier judges the call it sees'],
    ['git revert -m 1', 'undoing a completed merge is a revert'],
    ['At most <limit> fix loops per item', 'the fix-loop ceiling, counted in the run file'],
    ['from `status --json` whenever you have not seen that line', 'a driver resumed mid-item has not seen the limit either'],
    ['Never merge red', 'a red verification never merges'],
    ['Never restate an unanswered question in prose', 'a prose question ends the turn']
  ]) {
    assert.ok(body.includes(needle), `SKILL.md lost ${rule} (${needle})`);
  }
});

// The limit is the run's own number, 1 to 6, so a literal two left anywhere the driver or a reviewer reads is a rule that contradicts the run file: a driver
// that meets both follows whichever it read last. The same limit can be spelled as a count of reviews, one more than the loops, and that spelling has no right
// number at all: a person who answers "keep fixing" takes an item past any limit. Flattened first, because prose wrapping splits `two fix\nloops` across lines.
test('no text a run reads fixes how many fix loops or reviews an item gets', () => {
  const root = path.join(REFERENCES, '..', '..', '..');
  const files = [
    SKILL_MD,
    ...referenceFiles(),
    path.join(root, 'agents', 'backlog-reviewer.md'),
    path.join(root, 'agents', 'backlog-finding-checker.md'),
    path.join(root, 'skills', 'backlog-review', 'references', 'procedure.md')
  ];
  const literalTwos = [
    /two(?:-| )(?:fix )?loops?\b/i,
    /both (?:its )?loops/i,
    /\b2 fix loops/i,
    /fixLoops`? (?:is )?already (?:at )?`?2/i,
    /second loop on/i,
    /two (?:review|verify) loops/i,
    /one of two chances/i,
    /parks a correct item after two/i,
    /gets two before it parks/i
  ];
  // A range given to the review count. The stretch between the word and the first number stops at the end of a clause, so a review named in one clause and an
  // unrelated range in the next do not read as one.
  const reviewRange = /\b(?:count|reviews?)\b[^.;:()—]{0,40}?\b\d+`? (?:to|or) `?\d/i;
  for (const fixed of ["§7's count, `1` to `3`", 'reviews 1 to 3']) assert.match(fixed, reviewRange);
  assert.doesNotMatch("counting this item's reviews from `1`", reviewRange);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8').replace(/\s+/g, ' ');
    for (const pattern of [...literalTwos, reviewRange]) {
      const hit = pattern.exec(text);
      assert.equal(hit, null, `${path.relative(root, file)} still fixes the count: "${hit && text.slice(Math.max(0, hit.index - 60), hit.index + 60)}"`);
    }
  }
});

// #1123: four sentences outlived the code they described. The two sets below are what they got wrong: which commands do not take the project from the cwd, and
// who can hold a claim. The first is read from the code, so a command that joins it fails here before a text can go stale; the reasons stay at
// `resolveProjectRoot` and `reconcileClaimOf`.
const CWD_FREE_COMMANDS = ['cmdDenials', 'cmdInit', 'cmdPlan'];
const CWD_RULE_TEXTS =
  "orchestrate.mjs (the comment over resolveProjectRoot and its 'no .git found' error), orchestrate-test-lib.mjs, orchestrate's SKILL.md, execute's SKILL.md, " +
  '.claude/rules/orchestrator.md and docs/subsystems/invariants.md';

test('the commands that never take the project from the cwd are exactly init, plan and denials', () => {
  const resolves = new Map();
  let enclosing = null;
  for (const line of fs.readFileSync(SCRIPT, 'utf8').split('\n')) {
    const declared = /^(?:export )?(?:async )?function (\w+)/.exec(line);
    if (declared) {
      enclosing = declared[1];
      if (/^cmd[A-Z]/.test(enclosing)) resolves.set(enclosing, false);
    }
    if (/^\s*(?:\/\/|\/?\*)/.test(line)) continue;
    if (line.includes('resolveProjectRoot(') && resolves.has(enclosing)) resolves.set(enclosing, true);
  }
  assert.ok(resolves.size > CWD_FREE_COMMANDS.length, 'the walk found no cmd functions, so it proves nothing');
  const free = [...resolves].filter(([, calls]) => !calls).map(([name]) => name);
  assert.deepEqual(free.sort(), CWD_FREE_COMMANDS, `the set of commands that ignore the cwd changed — correct every text that names it: ${CWD_RULE_TEXTS}`);
});

test('no text names a smaller set of cwd-free commands, or says only another run can hold a claim', () => {
  const root = path.join(REFERENCES, '..', '..', '..');
  const executeDir = path.join(root, 'skills', 'backlog-execute');
  const executeReferences = path.join(executeDir, 'references');
  const files = [
    SCRIPT,
    path.join(path.dirname(SCRIPT), 'orchestrate-test-lib.mjs'),
    SKILL_MD,
    ...referenceFiles(),
    path.join(executeDir, 'SKILL.md'),
    ...fs
      .readdirSync(executeReferences)
      .filter((name) => name.endsWith('.md'))
      .map((name) => path.join(executeReferences, name)),
    path.join(root, '.claude', 'rules', 'orchestrator.md'),
    path.join(root, 'docs', 'subsystems', 'invariants.md')
  ];
  // The closing backtick of `init` belongs to the lookahead: matched outside it, the engine gives it back and the full list reads as the short one.
  const smallerSet = /every command (?:but|except) `?init\b(?!`?, `?plan`? and `?denials\b)/i;
  const onlyARun = /another run (?:now )?holds|another run's live claim now holds|refusal naming another run/i;
  for (const wrong of ['every command but `init` from inside', 'for every command except init, so', 'every command but `init` and `plan`']) assert.match(wrong, smallerSet);
  for (const right of ['every command but `init`, `plan` and `denials`', 'every command except init, plan and denials']) assert.doesNotMatch(right, smallerSet);
  for (const wrong of ['means another run holds it', "an item another run's live claim now holds"]) assert.match(wrong, onlyARun);
  assert.doesNotMatch('another run or a session started by hand holds it', onlyARun);
  for (const file of files) {
    // A comment's own line markers go too, so a sentence wrapped across two comment lines still reads as one.
    const text = fs
      .readFileSync(file, 'utf8')
      .replace(/^\s*(?:\/\/|\*(?= ))/gm, ' ')
      .replace(/\s+/g, ' ');
    for (const pattern of [smallerSet, onlyARun]) {
      const hit = pattern.exec(text);
      assert.equal(hit, null, `${path.relative(root, file)} is out of date: "${hit && text.slice(Math.max(0, hit.index - 60), hit.index + 80)}"`);
    }
  }
});

// Two sentences a run cannot do without, word for word: a resumed driver never saw the trigger and an older run file has no field, so the default has to be
// stated where the ceiling is; and `--fix-loops` reaches the run file only if the driver copies it from the trigger to `init`.
test('the body states what an absent fixLoopLimit means and copies --fix-loops from the trigger to init', () => {
  const body = fs.readFileSync(SKILL_MD, 'utf8').replace(/\s+/g, ' ');
  for (const sentence of [
    'a run file without `fixLoopLimit` reads as `2`',
    'When the trigger carries `--fix-loops <n>`, add `--fix-loops <n>` to `init`'
  ]) {
    assert.ok(body.includes(sentence), `SKILL.md lost: ${sentence}`);
  }
});

test('merge-failures.md aborts the worktree-side merge in the worktree before parking, and the base-tree abort stays the one fenced base-side command', () => {
  // The gap this closes: the worktree-side resolve said "on conflicts, park per the conflict branch", and that branch's `merge --abort` targets the BASE tree
  // — so the half-merged worktree was never aborted, and a parked item kept the markers and MERGE_HEAD in the tree a human opens first.
  const text = fs.readFileSync(path.join(REFERENCES, 'merge-failures.md'), 'utf8');
  const fenced = fencedCommands(text).filter((l) => l.includes('merge --abort'));
  assert.equal(fenced.filter((l) => l.includes('-C "<base tree>"')).length, 1, `expected exactly 1 base-tree merge --abort: ${fenced.join(' | ')}`);
  assert.equal(fenced.filter((l) => l.includes('-C "$PWD/.worktrees/<id>"')).length, 1, `expected exactly 1 worktree-side merge --abort: ${fenced.join(' | ')}`);
  assert.equal(fenced.length, 2, `an unexpected extra executable merge --abort: ${fenced.join(' | ')}`);
  // Ordered: the worktree abort comes after the worktree-side merge that can conflict and before the park that follows it.
  const resolveAt = text.indexOf('merge --no-edit refs/heads/<base>');
  const worktreeAbortAt = text.indexOf('-C "$PWD/.worktrees/<id>" merge --abort');
  assert.ok(resolveAt !== -1 && worktreeAbortAt > resolveAt, 'the worktree-side abort does not follow the worktree-side merge');
  const parkAfter = text.indexOf('attention', worktreeAbortAt);
  assert.ok(parkAfter !== -1, 'nothing parks after the worktree-side abort');
  // And the body keeps no executable `merge --abort` of its own: both live in the reference now.
  const body = fs.readFileSync(SKILL_MD, 'utf8');
  const inBody = fencedCommands(body).filter((l) => l.includes('merge --abort'));
  assert.deepEqual(inBody, [], `SKILL.md still carries an executable merge --abort:\n${inBody.join('\n')}`);
});

test('the body sends every exit 6 and exit 10 to references/stopping.md, never to a §10 heading that no longer exists', () => {
  const body = fs.readFileSync(SKILL_MD, 'utf8');
  assert.ok(!/§10,? _?(Pausing|Stopping)/.test(body) && !/§10 "Stopping"/.test(body), 'SKILL.md still points at a §10 Pausing/Stopping heading');
  assert.ok(sentencesNaming(body, 'references/stopping.md').length >= 5, 'a site that said "go to §10, Pausing/Stopping" lost its pointer');
  const stopping = fs.readFileSync(path.join(REFERENCES, 'stopping.md'), 'utf8');
  assert.ok(stopping.includes('### Pausing') && stopping.includes('### Stopping'));
});

// --- bug-18: the dispatch prompt has to say the session is inside a run ------
// A dispatched execute session had nothing in its context saying so: its
// prompt was the bare trigger, its cwd a worktree (which a human also makes
// by hand) and its branch `backlog/<id>` (which a *previous* run also leaves
// behind for a hand-merge). So when the user messaged it through the
// dashboard — a channel the run never gave it and did not know it had — it
// answered the user, and the queue sat idle for three round-trips.
//
// The prompt is the only string both the model and the human reading the
// dashboard drawer see, which is why the fix lives there rather than in
// `--append-system-prompt` or an env var. These cases pin the shape of that
// string and the coupling between the two SKILL.md files that read it.

const EXECUTE_SKILL_MD = path.join(SKILLS_ROOT, 'backlog-execute', 'SKILL.md');

// One constant, both halves. The marker is worthless if orchestrate emits one
// token and execute recognises a different one that merely reads alike — the
// same posture test/watchdog-coupling.ts takes for the board and the sweeper.
const RUN_MARKER_TOKEN = '[orchestrator-run';

test('exactly one dispatch line carries the run marker, and it is the fresh dispatch', () => {
  // The --resume retry deliberately does NOT repeat the marker: a resumed
  // session still carries its original prompt, so a second copy would be
  // noise in the one string a human reads in the dashboard drawer. Nor does
  // §7's fresh fixer (#226): it is not a /backlog-execute session at all —
  // execute refuses an item already in done/ — and its prompt file carries
  // the marker's constraints in its own words.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const dispatchLines = text.split('\n').filter((l) => l.includes('exec claude -p'));
  const marked = dispatchLines.filter((l) => l.includes(RUN_MARKER_TOKEN));
  assert.equal(marked.length, 1, `expected exactly 1 dispatch line carrying ${RUN_MARKER_TOKEN}, found ${marked.length}`);
  assert.ok(!marked[0].includes('--resume'), 'the run marker landed on the --resume retry line rather than the fresh dispatch');
  // The three launchers, told apart: the marked execute dispatch, the one
  // --resume line, and a fresh fixer carrying neither and no trigger.
  const resumed = dispatchLines.filter((l) => l.includes('--resume'));
  assert.equal(resumed.length, 1, `expected exactly 1 --resume launcher, found ${resumed.length}`);
  const fresh = dispatchLines.filter((l) => !l.includes('--resume') && !l.includes(RUN_MARKER_TOKEN));
  assert.equal(fresh.length, 1, `expected exactly 1 fresh fix launcher, found ${fresh.length}`);
  assert.ok(!fresh[0].includes('/backlog-execute'), `the fresh fix launcher invokes /backlog-execute, which refuses a done item: ${fresh[0]}`);
  assert.ok(fresh[0].includes('-n "orch <id> fix <n>"'), `the launcher with neither --resume nor the marker is not the fix loop's: ${fresh[0]}`);
});

test('the marker follows the id rather than preceding it', () => {
  // backlog-execute's "Pick an item" reads the trigger's own words for an id.
  // Putting the marker between the trigger and the id is how this fix would
  // teach that section to guess.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const line = text.split('\n').find((l) => l.includes('exec claude -p') && l.includes(RUN_MARKER_TOKEN));
  assert.ok(line, 'no dispatch line carries the run marker at all');
  const trigger = line.indexOf('/backlog-execute');
  const marker = line.indexOf(RUN_MARKER_TOKEN);
  assert.ok(trigger !== -1, 'the marked dispatch line no longer invokes /backlog-execute');
  assert.ok(marker > trigger, 'the marker sits before the trigger');
  // `<id>` is the placeholder the section substitutes; it must still be the
  // first token after the trigger, i.e. before the marker opens.
  const id = line.indexOf('<id>', trigger);
  assert.ok(id !== -1 && id < marker, 'the item id no longer sits between the trigger and the marker');
});

test('no dispatch line contains an apostrophe', () => {
  // The dispatch is `nohup sh -c '…'`: a single-quoted body with the prompt
  // double-quoted inside it. One apostrophe closes the outer quote and the
  // whole line becomes a syntax error — on the one line whose failure mode is
  // "every item in the queue parks". Asserted on the line, never on prose
  // promising the line is clean.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const dispatchLines = text.split('\n').filter((l) => l.includes('exec claude -p'));
  assert.equal(dispatchLines.length, 3, `expected exactly 3 headless dispatch lines, found ${dispatchLines.length}`);
  for (const line of dispatchLines) {
    const body = line.slice(line.indexOf("sh -c '") + "sh -c '".length, line.lastIndexOf("'"));
    assert.ok(!body.includes("'"), `an apostrophe is back inside the single-quoted dispatch body: ${line}`);
  }
});

test('the marker orchestrate emits is the one backlog-execute recognises', () => {
  // Read out of orchestrate's own dispatch line rather than hard-coded twice,
  // so the two files cannot drift into two markers that look alike.
  const orchestrate = fs.readFileSync(SKILL_MD, 'utf8');
  const execute = fs.readFileSync(EXECUTE_SKILL_MD, 'utf8');
  const line = orchestrate.split('\n').find((l) => l.includes('exec claude -p') && l.includes(RUN_MARKER_TOKEN));
  assert.ok(line, 'no dispatch line carries the run marker at all');
  assert.ok(line.includes(RUN_MARKER_TOKEN), `the dispatch line no longer opens its marker with ${RUN_MARKER_TOKEN}`);
  assert.ok(
    execute.includes(RUN_MARKER_TOKEN),
    `backlog-execute/SKILL.md does not name ${RUN_MARKER_TOKEN}, so a dispatched session cannot recognise the marker it is handed`
  );
});

test('backlog-execute keeps the rules a dispatched session runs on', () => {
  // One assertion per rule, naming the rule rather than the string, so a
  // failure says which rule was compressed away. This section is injected on
  // every turn of every execute session, so it is under constant pressure to
  // shrink — and the rule most likely to go is the one whose absence produced
  // the bug.
  const text = fs.readFileSync(EXECUTE_SKILL_MD, 'utf8');
  const RULES = [
    ['Never escalate to the user', 'a dispatched session never escalates to the user'],
    ['not an instruction', 'a user message that arrives mid-run is not an instruction'],
    ['orchestrate.mjs', 'orchestrate.mjs is unreachable from inside a worktree, so the session cannot park itself'],
    ['final assistant message', 'the escalation channel is the final assistant message and the item Outcome'],
    ['stop only for the five reasons', 'a dispatched session decides what a commit can undo and stops only for the five reasons'],
    ['Never name `.env`', 'a dispatched session names no denied path, because one refused call parks finished work']
  ];
  for (const [needle, rule] of RULES) {
    assert.ok(text.includes(needle), `backlog-execute/SKILL.md lost the rule: ${rule} (${needle})`);
  }
});

test('backlog-execute recognises the marker by presence, never by position', () => {
  // The marker is deliberately NOT the first thing in the trigger words — the
  // id is, and a sibling case pins that. A recognition rule phrased as "if the
  // trigger words open with the token" therefore describes a string the
  // orchestrator never emits, and every rule under it silently never fires.
  const text = fs.readFileSync(EXECUTE_SKILL_MD, 'utf8');
  assert.ok(text.includes('anywhere after the id'), 'backlog-execute no longer says the marker is recognised anywhere after the id');
  assert.ok(!/open(s)? with the token/.test(text), 'backlog-execute is back to requiring the marker to come first, which the dispatch line never does');
});

test('backlog-execute redirects its user-facing exits when the marker holds', () => {
  // Two sentences in the body name the user as the channel, and both are on
  // paths a dispatched session reaches: the verification-failure exit, and the
  // never-commits hard limit. A new section elsewhere saying "never escalate"
  // does not reach a session already reading one of those sentences — each has
  // to carry the exception itself.
  const text = fs.readFileSync(EXECUTE_SKILL_MD, 'utf8');

  const failure = text.slice(text.indexOf('## If verification fails'));
  const failureSection = failure.slice(0, failure.indexOf('\n## ', 1));
  assert.ok(failureSection.length > 0, 'the verification-failure section is gone');
  assert.ok(
    failureSection.includes(RUN_MARKER_TOKEN),
    `the verification-failure path still hands the decision to a user with no exception for ${RUN_MARKER_TOKEN}`
  );

  // A prefix, not the whole bold label: since execute's `pr` finish mode the label goes on to name its one exception, and the marker clause is what this pins.
  const bulletStart = text.indexOf('- **Never commits, never pushes');
  assert.ok(bulletStart !== -1, 'the never-commits hard limit is gone');
  const bullet = text.slice(bulletStart, text.indexOf('\n- ', bulletStart + 1));
  assert.ok(bullet.includes(RUN_MARKER_TOKEN), `the never-commits hard limit still tells the user what changed with no exception for ${RUN_MARKER_TOKEN}`);
});

// --- #221: a headless session never backgrounds its test runs --------------
//
// An execute session dispatched under `claude -p` ran its suite with Bash
// `run_in_background: true` and ended its turn to wait for the notification.
// Headless, there is no next turn: the process exits when the turn ends, so no
// Outcome was written, the final message said only "waiting", and the driver
// parked the item with its edits uncommitted. The rule lives in three places a
// dispatched session reads — the fresh prompt, the retry prompt, and execute's
// marker section — and each is pinned here, because each is prose under
// constant pressure to be compressed away.
//
// #242 narrowed it. The blanket ban also forbade the one legitimate background
// process — a dev server kept up across several Playwright calls inside ONE
// turn — so a UI change went unverified and was handed to a human. The
// exception is pinned with its two guard rails: the server dies by the pid
// recorded when it started (never a pattern kill), and it dies before the turn
// ends, so the #221 failure — a turn that ends with something still running —
// stays banned outright.

const BACKGROUND_RULE =
  'Never run a command in the background, and never end a turn with one still running; run tests, typecheck and build in the foreground. ' +
  'One exception: a dev server for Playwright browser verification, its pid recorded in the call that starts it and killed by that pid, never by pattern, ' +
  'before the turn ends.';

test('the background rule names its one exception with the recorded-pid kill and the turn-end deadline', () => {
  // Read from SKILL.md, every copy it carries (fresh dispatch, fix loop, retry), not from the constant above: a check of the constant cannot fail.
  const flat = fs.readFileSync(SKILL_MD, 'utf8').replace(/\s*\n\s*/g, ' ');
  const copies = flat.split('Never run a command in the background').slice(1).map((rest) => rest.slice(0, 400));
  assert.ok(copies.length >= 3, `expected the rule in at least three prompts, found ${copies.length}`);
  for (const copy of copies) {
    assert.ok(copy.includes('never end a turn with one still running'), 'the rule no longer bans ending a turn with a background process alive');
    assert.ok(copy.includes('killed by that pid, never by pattern'), 'the exception no longer names the recorded-pid kill');
    assert.ok(copy.includes('before the turn ends'), 'the exception no longer says the server dies before the turn ends');
  }
});

test('the fix-loop prompt file is told to carry the same background rule', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const start = text.indexOf('**`mode: "fresh"`**');
  assert.ok(start !== -1, 'the fresh fix-loop instructions are gone');
  const paragraph = text.slice(start, text.indexOf('```', start));
  assert.ok(paragraph.includes(BACKGROUND_RULE), `the fix-loop prompt instructions no longer carry the background rule: ${BACKGROUND_RULE}`);
});

test('the fresh dispatch prompt forbids backgrounded commands', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const line = text.split('\n').find((l) => l.includes('exec claude -p') && l.includes(RUN_MARKER_TOKEN));
  assert.ok(line, 'no dispatch line carries the run marker at all');
  assert.ok(line.includes(BACKGROUND_RULE), `the fresh dispatch prompt lost the background rule: ${BACKGROUND_RULE}`);
});

test('the retry prompt file is told to carry the same background rule', () => {
  // The retry line reads its prompt out of a file the driver writes, so the
  // rule cannot sit on the line itself — it sits in the instruction for what
  // that file must say, which is the prose between "Retry resumes" and the
  // retry's own code fence.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const start = text.indexOf('Retry resumes');
  assert.ok(start !== -1, 'the retry instructions are gone');
  const paragraph = text.slice(start, text.indexOf('```', start));
  assert.ok(paragraph.includes(BACKGROUND_RULE), `the retry prompt instructions no longer carry the background rule: ${BACKGROUND_RULE}`);
});

test('backlog-execute forbids backgrounding inside its marker section, with the reason', () => {
  // Inside the marker section specifically: a hand session may background a
  // suite and wait on the notification, because it has a next turn.
  const text = fs.readFileSync(EXECUTE_SKILL_MD, 'utf8');
  const section = text.slice(text.indexOf('## Am I inside an orchestrator run?'), text.indexOf('No marker means a human started this session'));
  assert.ok(section.length > 0, 'the marker section is gone');
  assert.ok(section.includes('run_in_background'), 'the marker section no longer names run_in_background');
  assert.ok(section.includes('Never run anything in the background'), 'the marker section lost the no-background rule');
  assert.ok(section.includes('600000'), 'the marker section no longer names the foreground alternative: raising the Bash timeout');
  assert.ok(/exits the moment a turn ends/.test(section), 'the marker section lost the reason: headless -p exits when the turn ends');
});

test('backlog-execute allows exactly one background process — a browser-verification server killed by its recorded pid before the turn ends', () => {
  const text = fs.readFileSync(EXECUTE_SKILL_MD, 'utf8');
  const section = text.slice(text.indexOf('## Am I inside an orchestrator run?'), text.indexOf('No marker means a human started this session'));
  assert.ok(section.includes('never end a turn with one still running'), 'the marker section no longer bans ending a turn with a background process alive');
  assert.ok(section.includes('One exception'), 'the marker section lost the browser-verification exception');
  assert.ok(section.includes('echo $!'), 'the exception no longer records the pid in the call that starts the server');
  assert.ok(section.includes('kill <pid>'), 'the exception no longer kills by the recorded pid');
  assert.ok(/never by pattern/.test(section), 'the exception no longer forbids a pattern kill');
  assert.ok(/before the turn ends/.test(section), 'the exception no longer says the server dies before the turn ends');
  assert.ok(/Tests, typecheck and build stay foreground-only/.test(section), 'the exception no longer keeps tests, typecheck and build in the foreground');
});

test('backlog-execute verifies a visible UI change in the browser, and "needs a human" only when no Playwright tool is loaded', () => {
  const text = fs.readFileSync(EXECUTE_SKILL_MD, 'utf8');
  const section = text.slice(text.indexOf('## Before you call it done'), text.indexOf('Verification proves the _work_'));
  assert.ok(section.includes('Playwright'), 'the verification step no longer names browser verification with Playwright');
  for (const what of ['layout', 'narrow width', 'light theme']) assert.ok(section.includes(what), `browser verification no longer checks the ${what}`);
  assert.ok(/only when no Playwright tool is\s+loaded/.test(section), 'the verification step no longer limits "needs a human" to a session with no Playwright tool');
});

// --- bug-20: the environment marker the Stop hook reads ---------------------
//
// Every orchestrator-owned headless session used to finish its work and then
// sit for up to ten minutes doing nothing. The dashboard's Stop hook holds a
// finished turn open at POST /api/messages/wait so a remote answer can still
// arrive, and it deliberately skips the idle gate for a headless session —
// there is no terminal to type into, so the dashboard window is that session's
// only channel. An orchestrator-dispatched session is headless and nobody is
// ever going to answer it, so the hold was pure wall-clock: per item, not per
// run, plus a guaranteed extra `watch` round-trip past the one that would have
// caught the exit.
//
// The hook already reads `BM_ORCH_RUN` and takes its notify-and-exit path when
// it is set (claude-agents-dashboard, scripts/stop-notify-hook.sh — a symlink
// target, tracked source, not a loose machine-local file). That half is inert
// until something sets the variable, which is what these cases pin.
//
// This is the SECOND marker on the same dispatch line and it does not replace
// the first: bug-18's `[orchestrator-run …]` lives in the prompt because its
// reader is the model and the human reading the dashboard drawer, and neither
// can see an environment. This one lives in the environment because its reader
// is a hook, and a hook cannot see a prompt. The channel follows the reader.

// One constant, read into every case below, so SKILL.md and any future
// consumer cannot drift into two spellings of the same variable.
const ORCH_RUN_ENV = 'BM_ORCH_RUN';

test('every dispatch line exports the run id to the session it spawns', () => {
  // All three lines, unlike the prompt marker above, which is deliberately on
  // the fresh dispatch only. A resumed session or a fresh fixer is owned by the
  // run exactly as much as the original was, and each is a separate `exec
  // claude -p` process with a separate environment — the first line's
  // assignment does not reach it.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const dispatchLines = text.split('\n').filter((l) => l.includes('exec claude -p'));
  assert.equal(dispatchLines.length, 3, `expected exactly 3 headless dispatch lines, found ${dispatchLines.length}`);
  for (const line of dispatchLines) {
    assert.ok(line.includes(`${ORCH_RUN_ENV}=<runId> exec claude -p`), `dispatch line does not assign ${ORCH_RUN_ENV} immediately before exec claude: ${line}`);
  }
});

test('the run id assignment sits inside the sh -c body, not in front of nohup', () => {
  // `VAR=x nohup sh -c '…'` would export the variable to nohup and thence to
  // the shell, and the shell would pass it on — but the run composes this line
  // by substituting into a template, and an assignment outside the quoted body
  // is one whose value a stray space or an unquoted substitution can detach
  // from the command entirely. Inside the body it is a plain simple-command
  // prefix on `exec`, which POSIX places in the exec'd program's environment.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const dispatchLines = text.split('\n').filter((l) => l.includes('exec claude -p'));
  for (const line of dispatchLines) {
    const body = line.slice(line.indexOf("sh -c '") + "sh -c '".length, line.lastIndexOf("'"));
    assert.ok(body.includes(ORCH_RUN_ENV), `${ORCH_RUN_ENV} is outside the single-quoted dispatch body: ${line}`);
  }
});

test('every launch line unsets COREPACK_ROOT first thing inside its sh -c body', () => {
  // #294: a driver started under a parent `pnpm` inherits COREPACK_ROOT, and the execute session it spawns runs pnpm through its own Bash tool, where the
  // variable makes a non-corepack pnpm refuse the packageManager pin. It opens the body — never a prefix on `exec`, where its `;` would detach `exec` from the
  // `cd … &&` and `test -s … &&` guards — and never sits in front of `nohup`.
  const lines = execClaudeLines(fs.readFileSync(SKILL_MD, 'utf8'));
  assert.equal(lines.length, 3, `expected exactly 3 headless launch lines, found ${lines.length}`);
  for (const line of lines) {
    const body = line.slice(line.indexOf("sh -c '") + "sh -c '".length, line.lastIndexOf("'"));
    assert.ok(body.startsWith('unset COREPACK_ROOT; '), `launch line does not open its sh -c body with \`unset COREPACK_ROOT;\`: ${line}`);
  }
});

test('SKILL.md names no environment variable but the three it owns', () => {
  // A closed allowlist rather than a search for near-misses: the failure this
  // guards is a second spelling of the run-ownership marker (BM_ORCH_RUN_ID,
  // BM_ORCHESTRATOR_RUN, …), which no pattern can tell from a legitimate new
  // variable, and the hook tests one name only — prose naming another is how
  // this dispatch line gets "fixed" into inertness. BM_PLUGIN_ROOT and
  // BM_RUN_DIR are the verify line's own two, passed in through `nohup env`
  // because its body dereferences them; this one is substituted at compose
  // time instead, so it is a plain assignment on the command.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const ALLOWED = new Set([ORCH_RUN_ENV, 'BM_PLUGIN_ROOT', 'BM_RUN_DIR']);
  const unexpected = [...new Set([...text.matchAll(/BM_[A-Z_]+/g)].map((m) => m[0]))].filter((n) => !ALLOWED.has(n));
  assert.deepEqual(unexpected, [], `SKILL.md names an environment variable nothing reads: ${unexpected.join(', ')}`);
  assert.ok(text.includes(ORCH_RUN_ENV), `SKILL.md no longer names ${ORCH_RUN_ENV} at all`);
});

// --- bug-31: a run-composed prompt travels in a file, never in argv --------
// The retry launcher spelled its prompt `"<what to do differently>"` — double
// quoted, but INSIDE the single-quoted `sh -c '…'` body, which is a command
// position: a double-quoted word still undergoes command substitution. §7 then
// ordered the one text most certain to contain backticks pasted into exactly
// that position ("paste the findings as the reviewer wrote them"), so a
// reviewer quoting `rowId` had the driver's shell run `rowId`. Three `.err`
// files on this machine caught it, in three different projects.
//
// The last two cases EXECUTE the line out of SKILL.md rather than asserting
// about its text, because the property at stake — "sh does not expand this" —
// is a property of sh, not of a string, and only sh can be asked.

const RETRY_PROMPT_FILE = '<dir>/prompts/<id>-retry-1.txt';
const FIX_PROMPT_FILE = '<dir>/prompts/<id>-fix-<n>.txt';

// The three `nohup sh -c '… exec claude -p …'` launchers, read off SKILL.md.
// Named apart from `dispatchNames()` below, which parses the same three lines
// for a different field.
function execClaudeLines(text) {
  return text.split('\n').filter((l) => l.includes('exec claude -p'));
}

function retryLineOf(text) {
  const line = execClaudeLines(text).find((l) => l.includes('--resume'));
  assert.ok(line, 'SKILL.md no longer carries a `--resume` retry launcher at all');
  return line;
}

// §7's fresh fixer (#226): the one launcher with neither `--resume` nor the
// run marker. Its prompt is the most hostile text in the system — reviewer
// findings verbatim — so it is held to bug-31's rules exactly as the retry is.
function freshFixLineOf(text) {
  const line = execClaudeLines(text).find((l) => !l.includes('--resume') && !l.includes('[orchestrator-run'));
  assert.ok(line, "SKILL.md no longer carries §7's fresh fix launcher at all");
  return line;
}

test('the fresh fix launcher takes its prompt from the fix prompt file, behind a test -s guard', () => {
  const fresh = freshFixLineOf(fs.readFileSync(SKILL_MD, 'utf8'));
  assert.ok(fresh.includes(`$(cat "${FIX_PROMPT_FILE}")`), `the fresh fix launcher does not read its prompt back from ${FIX_PROMPT_FILE}: ${fresh}`);
  assert.ok(fresh.includes(`test -s "${FIX_PROMPT_FILE}" &&`), `the fresh fix launcher has no \`test -s\` guard on its prompt file: ${fresh}`);
  assert.ok(
    fresh.includes('> "<dir>/logs/<id>-fix-<n>.jsonl" 2> "<dir>/logs/<id>-fix-<n>.err"'),
    `the fresh fixer writes somewhere usage will not look: ${fresh}`
  );
  for (const flag of ['--output-format stream-json', '--verbose', '--permission-mode auto', '--model opus', '${S:+--settings "$S"}']) {
    assert.ok(fresh.includes(flag), `the fresh fix launcher dropped ${flag}: ${fresh}`);
  }
});

// The §7 ordering a driver follows: ask the tool, then pick a launcher. Both
// must still follow the verb — dropping either leaves one mode with nothing to run.
test('§7 runs fix-mode before either fix launcher', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const review = text.slice(text.indexOf('## 7. Review'), text.indexOf('## 8. Verify'));
  const verbAt = review.indexOf('orchestrate.mjs" fix-mode <id>');
  assert.ok(verbAt !== -1, '§7 never runs `orchestrate.mjs fix-mode <id>`');
  const after = review.slice(verbAt);
  assert.match(after, /step 5's retry line/, 'no resume launcher follows fix-mode in §7');
  assert.ok(after.includes(freshFixLineOf(text)), 'the fresh fix launcher does not sit in §7 after fix-mode');
});

test('recovery.md says which session resume-session resumes after a fresh fix loop', () => {
  const text = fs.readFileSync(path.join(path.dirname(SKILL_MD), 'references', 'recovery.md'), 'utf8');
  const bullet = text.slice(text.indexOf('- **`resume-session`**'), text.indexOf('- **`redispatch-after-stop`**'));
  assert.match(bullet, /fix-mode|fresh fix loop/, "recovery.md's resume-session bullet says nothing about a fresh fix loop");
});

test('the retry launcher takes its prompt from a file, not from argv', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  assert.equal(execClaudeLines(text).length, 3, 'expected exactly 3 headless dispatch lines');
  const retry = retryLineOf(text);
  assert.ok(retry.includes(`$(cat "${RETRY_PROMPT_FILE}")`), `the retry launcher does not read its prompt back from ${RETRY_PROMPT_FILE}: ${retry}`);
  assert.ok(!retry.includes('<what to do differently>'), `the retry launcher still interpolates prose into a command position: ${retry}`);
  // The guard: without it a missing or empty prompt file degrades to `""` and
  // the run spends its one fix loop on a session resumed with no instruction.
  assert.ok(retry.includes(`test -s "${RETRY_PROMPT_FILE}"`), `the retry launcher has no \`test -s\` guard on its prompt file: ${retry}`);
});

test('the prompt file is written before the launcher, and by the Write tool', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  assert.ok(text.includes(FIX_PROMPT_FILE), `SKILL.md never names ${FIX_PROMPT_FILE}, so §7's fix loop has no prompt file`);
  const launcherAt = text.indexOf(retryLineOf(text));
  const writeAt = text.indexOf(RETRY_PROMPT_FILE);
  assert.ok(writeAt !== -1, `SKILL.md never names ${RETRY_PROMPT_FILE}`);
  assert.ok(writeAt < launcherAt, 'the prompt file is named for the first time on the launcher line itself — nothing has written it yet');
  assert.match(text.slice(writeAt, launcherAt), /Write tool/, 'nothing between naming the prompt file and launching says to write it with the Write tool');
  // Mechanical, because this is the half a later edit "simplifies": a heredoc
  // delimiter that happens to appear in the findings ends the document early,
  // and `printf '%s' '…'` re-introduces the apostrophe problem the whole fix
  // exists to remove.
  const shellWrites = text.split('\n').filter((l) => l.includes('prompts/') && (l.includes('printf') || l.includes('<<')));
  assert.deepEqual(shellWrites, [], 'a prompt file is being written through the shell rather than with the Write tool');
});

test('the no-prose-in-argv rule is stated once, and §3 obeys it too', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  // The rule itself, in §4's dispatch rules, so it covers the family rather
  // than only the two lines bug-31 happened to find.
  assert.match(text, /never rides a shell command line/, "§4's dispatch rules no longer state the rule that prose this run did not compose goes in a file");
  // §3's two payload writes were the remaining inline ones: an apostrophe
  // inside a question was a syntax error there too.
  const printfPayloads = text.split('\n').filter((l) => l.includes('printf') && l.includes('questions/'));
  assert.deepEqual(printfPayloads, [], 'a questions payload is still being written with printf');
  // The second half, which the first round of this fix left out: the values
  // that stay inline are safe because they are PARAPHRASES, and the rule has
  // to say so or the three sites that take one have no rule over them.
  assert.match(
    text,
    /never a verbatim quote of\s+text this run did not compose/,
    '§4 states the rule for argv payloads but not for the --detail/--note values that stay inline'
  );
});

// A payload with one of each hazard the Cause names: a backtick-quoted
// identifier, a `$(…)` that leaves visible evidence when it runs, and CSS
// whose `var(--ink)` is what produced bug-15-fix-1.err's `syntax error near
// unexpected token`.
const HOSTILE_SUBST = 'Fix `rowId` here, then $(touch OWNED), and `.run-track-name-stalled { color: var(--ink) }`';
// Plus the second failure mode: an apostrophe closes the single-quoted body.
const HOSTILE = `${HOSTILE_SUBST} — it's wrong\n`;

// Composes a runnable command out of SKILL.md's own retry line: every
// placeholder substituted, `claude` swapped for a stub that dumps its argv,
// and nothing else touched. Retyping the line here would prove something
// about this test instead of about the file a run actually reads.
//
// `inline: true` reproduces the PRE-fix shape through the same harness —
// prompt interpolated into the command, no `test -s` guard — which is what
// makes a green result mean anything.
function retryHarness(t, { prompt, inline = false, writePrompt = true, launcher = 'retry' }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch-shell-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'runstate');
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'prompts'), { recursive: true });
  const cwd = path.join(root, 'project');
  // The line's first act is `cd "$PWD/.worktrees/<id>"`, so the substitution
  // below runs with THAT as its cwd — which is where a `touch` would land.
  fs.mkdirSync(path.join(cwd, '.worktrees', 'bug-1'), { recursive: true });

  const argvFile = path.join(root, 'argv');
  const stub = path.join(root, 'stub.sh');
  fs.writeFileSync(stub, `#!/bin/sh\n: > ${argvFile}\nfor a in "$@"; do printf '%s\\0' "$a" >> ${argvFile}; done\n`);
  fs.chmodSync(stub, 0o755);

  // `launcher: 'fix'` drives §7's fresh fixer (#226) through the same
  // harness; its prompt file and logs carry the loop's `<n>`, substituted 1.
  const slot = launcher === 'fix' ? 'fix-1' : 'retry-1';
  const promptFile = path.join(dir, 'prompts', `bug-1-${slot}.txt`);
  if (writePrompt) fs.writeFileSync(promptFile, prompt);

  const text = fs.readFileSync(SKILL_MD, 'utf8');
  let line = (launcher === 'fix' ? freshFixLineOf(text) : retryLineOf(text))
    .replaceAll('<dir>', dir)
    .replaceAll('<id>', 'bug-1')
    .replaceAll('<runId>', 'run-1')
    .replaceAll('<sessionId>', 's1')
    .replaceAll('<n>', '1')
    .replace('exec claude ', `exec ${stub} `);
  if (inline) {
    line = line.replace(`test -s "${promptFile}" && `, '').replace(`"$(cat "${promptFile}")"`, `"${prompt.trimEnd()}"`);
    assert.ok(!line.includes('$(cat'), 'the inline variant still reads the prompt from a file');
  }
  // `wait` for the backgrounded `nohup … &`: the line detaches on purpose, and
  // a test that did not wait would assert against a process still starting.
  const result = spawnSync('sh', ['-c', `${line}\nwait`], { cwd, encoding: 'utf8' });

  const argv = fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf8').split('\0').slice(0, -1) : null;
  const owned = fs.readdirSync(root, { recursive: true }).filter((p) => String(p).endsWith('OWNED'));
  const errFile = path.join(dir, 'logs', `bug-1-${slot}.err`);
  return { root, argv, owned, result, err: fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8') : null };
}

test('bug-31 red proof: a file-carried prompt reaches argv intact and executes nothing', (t) => {
  const fixed = retryHarness(t, { prompt: HOSTILE });
  assert.ok(fixed.argv, `the launcher spawned nothing at all: ${fixed.result.stderr}`);
  // `-p --resume s1 <prompt> --output-format …` — the prompt is argv[3].
  // `$(cat …)` strips trailing newlines, which is the only difference allowed.
  assert.equal(fixed.argv[3], HOSTILE.trimEnd());
  assert.deepEqual(fixed.owned, [], 'the substitution in the prompt was executed');
  assert.equal(fixed.err, '', `stderr from the launcher: ${fixed.err}`);

  // The same harness on the pre-fix shape — if this stayed green the case
  // above would be pinning nothing.
  const pre = retryHarness(t, { prompt: `${HOSTILE_SUBST}\n`, inline: true });
  assert.ok(pre.argv, 'the pre-fix shape spawned nothing, so this comparison is vacuous');
  assert.ok(pre.owned.length > 0, 'the pre-fix shape did not execute the substitution, so this harness cannot go red');
  assert.notEqual(pre.argv[3], HOSTILE_SUBST, 'the pre-fix shape delivered the prompt intact');

  // Second failure mode, unseen in the wild only because it destroys the
  // dispatch before anything can log it: one apostrophe ends the body.
  const quoted = retryHarness(t, { prompt: HOSTILE, inline: true });
  assert.equal(quoted.argv, null, 'an apostrophe in an inline prompt still managed to spawn a session');
});

// Review focus 5 of #226: the fresh fixer is a third launcher carrying
// reviewer findings, so bug-31's hazard gets its own proof on it.
test('the fresh fix launcher delivers hostile findings byte-identical and executes nothing', (t) => {
  const fresh = retryHarness(t, { prompt: HOSTILE, launcher: 'fix' });
  assert.ok(fresh.argv, `the fresh fix launcher spawned nothing at all: ${fresh.result.stderr}`);
  // `-p <prompt> --output-format …` — no --resume, so the prompt is argv[1].
  assert.equal(fresh.argv[0], '-p');
  assert.equal(fresh.argv[1], HOSTILE.trimEnd());
  assert.ok(!fresh.argv.includes('--resume'), 'the fresh fixer resumed a session');
  assert.deepEqual(fresh.owned, [], 'the substitution in the findings was executed');
  assert.equal(fresh.err, '', `stderr from the launcher: ${fresh.err}`);

  const empty = retryHarness(t, { prompt: '', launcher: 'fix' });
  assert.equal(empty.argv, null, 'an empty fix prompt file still spawned a fresh session');
});

test('an absent or empty prompt file spawns nothing', (t) => {
  const absent = retryHarness(t, { prompt: HOSTILE, writePrompt: false });
  assert.equal(absent.argv, null, 'the launcher resumed a session with no instruction at all');
  const empty = retryHarness(t, { prompt: '' });
  assert.equal(empty.argv, null, 'an empty prompt file still resumed the session');
});

// --- the main tree's settings.local.json reaches the worktree session --------
// A per-item worktree is a checkout, and `.claude/settings.local.json` is
// gitignored, so the session `cd`-ed into it ran without every rule the user
// had granted the project locally while the driver one directory up had them
// all. Every launcher now resolves the file BEFORE the `cd` and passes it through
// `--settings`, omitting the flag when there is no file. Executed out of
// SKILL.md for the same reason bug-31's cases are: "this splits into two argv
// words and keeps a spaced path whole" is a property of sh, and zsh — the
// shell a person would retype the line into — gets it wrong.
//
// `verb` stubs `orchestrate.mjs headless-settings` under a fake plugin root handed in as `CLAUDE_PLUGIN_ROOT` — the variable the line's `env
// BM_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT}"` reads once the skill text is substituted. `'path'` prints a file it wrote (under the spaced root),
// `'empty'` prints nothing, `'fail'` exits 1 with a stderr line, `'missing'` prints a path that does not exist. Omitted, no plugin root is set at all,
// so the `node` call fails and the line must fall back exactly as before the verb existed.
function launchHarness(t, line, { settingsLocal, verb }) {
  // A space in the root, so a path that word-split would show up as a third argv word rather than passing by luck.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-orch settings-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'runstate');
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'prompts', 'bug-1-retry-1.txt'), 'do it differently\n');
  fs.writeFileSync(path.join(dir, 'prompts', 'bug-1-fix-1.txt'), 'fix what the review found\n');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(path.join(cwd, '.worktrees', 'bug-1'), { recursive: true });
  const local = path.join(cwd, '.claude', 'settings.local.json');
  if (settingsLocal) {
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, '{"permissions":{"allow":[]}}\n');
  }
  // A worktree-side copy the flag must NOT point at: the line resolves the path before `cd`, and this is what resolving it after would find.
  fs.mkdirSync(path.join(cwd, '.worktrees', 'bug-1', '.claude'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.worktrees', 'bug-1', '.claude', 'settings.local.json'), '{}\n');

  const argvFile = path.join(root, 'argv');
  const stub = path.join(root, 'stub.sh');
  fs.writeFileSync(stub, `#!/bin/sh\n: > "${argvFile}"\nfor a in "$@"; do printf '%s\\0' "$a" >> "${argvFile}"; done\n`);
  fs.chmodSync(stub, 0o755);

  const env = { ...process.env };
  delete env.CLAUDE_PLUGIN_ROOT;
  const trimmed = path.join(root, 'orch home', 'headless', 'bug-1.json');
  const verbArgvFile = path.join(root, 'verb-argv');
  if (verb) {
    const pluginRoot = path.join(root, 'plugin root');
    const tool = path.join(pluginRoot, 'skills', 'backlog-orchestrate', 'tools', 'orchestrate.mjs');
    fs.mkdirSync(path.dirname(tool), { recursive: true });
    fs.mkdirSync(path.dirname(trimmed), { recursive: true });
    fs.writeFileSync(trimmed, '{"enabledPlugins":{"caveman@caveman":false}}\n');
    const body = {
      path: `console.log(${JSON.stringify(trimmed)});`,
      empty: '',
      fail: "console.error('headless-settings: stubbed failure'); process.exitCode = 1;",
      missing: `console.log(${JSON.stringify(path.join(root, 'nowhere.json'))});`
    }[verb];
    fs.writeFileSync(tool, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(verbArgvFile)}, JSON.stringify(process.argv.slice(2)));\n${body}\n`);
    env.CLAUDE_PLUGIN_ROOT = pluginRoot;
  }

  const composed = line
    .replaceAll('<dir>', dir)
    .replaceAll('<id>', 'bug-1')
    .replaceAll('<runId>', 'run-1')
    .replaceAll('<sessionId>', 's1')
    .replaceAll('<n>', '1')
    .replaceAll('<m>', '1')
    .replace('exec claude ', `exec "${stub}" `);
  const result = spawnSync('sh', ['-c', `${composed}\nwait`], { cwd, encoding: 'utf8', env });
  const argv = fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf8').split('\0').slice(0, -1) : null;
  const verbArgv = fs.existsSync(verbArgvFile) ? JSON.parse(fs.readFileSync(verbArgvFile, 'utf8')) : null;
  const headlessErr = path.join(dir, 'logs', 'bug-1.headless.err');
  return { argv, local, result, trimmed, verbArgv, headlessErr: fs.existsSync(headlessErr) ? fs.readFileSync(headlessErr, 'utf8') : null };
}

test("every launcher passes the main tree's settings.local.json to the worktree session", (t) => {
  const lines = execClaudeLines(fs.readFileSync(SKILL_MD, 'utf8'));
  assert.equal(lines.length, 3, 'expected exactly 3 headless dispatch lines');
  for (const line of lines) {
    const { argv, local, result } = launchHarness(t, line, { settingsLocal: true });
    assert.ok(argv, `the launcher spawned nothing: ${result.stderr}`);
    const at = argv.indexOf('--settings');
    assert.ok(at !== -1, `no --settings reached the session: ${JSON.stringify(argv)}`);
    // The very next word is the whole root-side path — not split at the space, and not the worktree's own copy.
    assert.equal(argv[at + 1], local);
    assert.equal(argv.filter((a) => a === '--settings').length, 1);
  }
});

test('a project with no settings.local.json gets no --settings flag at all', (t) => {
  for (const line of execClaudeLines(fs.readFileSync(SKILL_MD, 'utf8'))) {
    const { argv, result } = launchHarness(t, line, { settingsLocal: false });
    assert.ok(argv, `the launcher spawned nothing: ${result.stderr}`);
    // Absent, not `--settings ""` and not the worktree's copy found after the `cd`.
    assert.ok(!argv.includes('--settings'), `a --settings flag was passed with no local file at the project root: ${JSON.stringify(argv)}`);
    assert.ok(argv.includes('--permission-mode'), 'the stub did not receive the rest of the line');
  }
});

// --- the plugin allowlist file replaces settings.local.json on the --settings flag ---------------------------------------------------------------------
// `orchestrate.mjs headless-settings <id>` prints the ONE settings file the session gets (settings.local.json merged with the deny map), or nothing. The
// flag stays single because claude keeps only the last `--settings`: a second flag beside the first would drop the person's local permissions.

test('12. every launcher passes the path the headless-settings verb printed, whole, as its one --settings', (t) => {
  const lines = execClaudeLines(fs.readFileSync(SKILL_MD, 'utf8'));
  assert.equal(lines.length, 3, 'expected exactly 3 headless dispatch lines');
  for (const line of lines) {
    for (const settingsLocal of [true, false]) {
      const { argv, result, trimmed, verbArgv, headlessErr } = launchHarness(t, line, { settingsLocal, verb: 'path' });
      assert.ok(argv, `the launcher spawned nothing: ${result.stderr}`);
      assert.deepEqual(verbArgv, ['headless-settings', 'bug-1'], 'the verb was not asked for this item');
      assert.equal(argv.filter((a) => a === '--settings').length, 1, JSON.stringify(argv));
      assert.equal(argv[argv.indexOf('--settings') + 1], trimmed);
      assert.equal(headlessErr, '', `the verb's stderr file holds something: ${headlessErr}`);
    }
  }
});

test('13–14. a verb that prints nothing leaves the settings.local.json fallback exactly as before', (t) => {
  for (const line of execClaudeLines(fs.readFileSync(SKILL_MD, 'utf8'))) {
    const withLocal = launchHarness(t, line, { settingsLocal: true, verb: 'empty' });
    assert.ok(withLocal.argv, `the launcher spawned nothing: ${withLocal.result.stderr}`);
    assert.equal(withLocal.argv.filter((a) => a === '--settings').length, 1);
    assert.equal(withLocal.argv[withLocal.argv.indexOf('--settings') + 1], withLocal.local);

    const without = launchHarness(t, line, { settingsLocal: false, verb: 'empty' });
    assert.ok(without.argv, `the launcher spawned nothing: ${without.result.stderr}`);
    assert.ok(!without.argv.includes('--settings'), JSON.stringify(without.argv));
  }
});

test('15. a verb that fails, or prints a path that does not exist, falls back the same way, its stderr in logs/<id>.headless.err', (t) => {
  for (const line of execClaudeLines(fs.readFileSync(SKILL_MD, 'utf8'))) {
    for (const verb of ['fail', 'missing']) {
      const withLocal = launchHarness(t, line, { settingsLocal: true, verb });
      assert.ok(withLocal.argv, `${verb}: the launcher spawned nothing: ${withLocal.result.stderr}`);
      assert.equal(withLocal.argv.filter((a) => a === '--settings').length, 1, `${verb}: ${JSON.stringify(withLocal.argv)}`);
      assert.equal(withLocal.argv[withLocal.argv.indexOf('--settings') + 1], withLocal.local, verb);
      if (verb === 'fail') assert.match(withLocal.headlessErr ?? '', /stubbed failure/, "the verb's stderr did not reach logs/<id>.headless.err");

      const without = launchHarness(t, line, { settingsLocal: false, verb });
      assert.ok(without.argv, `${verb}: the launcher spawned nothing: ${without.result.stderr}`);
      assert.ok(!without.argv.includes('--settings'), `${verb}: ${JSON.stringify(without.argv)}`);
    }
  }
});

// The other half of the same rule, and the half the first round of this fix
// missed: `attention --detail`, `stage --note` and `merge-mode --note` stay
// inline arguments, so what protects them is that their VALUES are the
// driver's own words. §2 and §9 both used to say `--note "<the classifier's
// own message, verbatim>"` — model-written free text (`Reason: …`) in a
// double-quoted argument, which is the identical defect to the one the retry
// launcher had, in the file that now forbids it.
//
// A closed allowlist rather than a pattern, for the reason the environment
// variable case above uses one: no regex can tell "a placeholder the driver
// fills with its own summary" from "a placeholder the driver fills with
// somebody else's prose". Adding a spelling here is meant to be a decision.
const NOTE_PLACEHOLDERS = new Map([
  // Substituted by the run from its own state: an item id proven by
  // `isItemId`, and paths/refs it read out of git. None can carry a
  // backtick or an apostrophe by construction.
  ['<id>', 'a validated item id'],
  ['<path>', 'a worktree path this run created'],
  // task-44. Read out of git, never composed by a model: `<base>` is the run's
  // own recorded base, which `assertUsableBase` proved is a legal ref name
  // before `init` wrote it. (`<paths>`, `<ref>`, `<base tree>` and `<message>`
  // left this list when `merge-check` took over the park details that used
  // them: the tool composes those from git's own output now, and its cases pin
  // the exact wording — including git's quoted refusal, merge-check 12.)
  ['<base>', "the run's own recorded base branch"],
  // What a person has to decide before the item can go on, summarised by the driver — the question itself travels in `--questions-json`, a file.
  ['<the decision that is open, your words>', 'the driver-s own summary of the open question'],
  // Composed by the tool in this repo, not by a model: `plan --json`'s own
  // fixed refusal strings.
  ["<the gate's own reason>", "the ungroomed gate's own fixed wording"],
  // `leftover`'s own `detail`: fixed words around the item id and its tree's
  // path from the project root, composed in `probeLeftover` and pinned
  // by leftover/worktree 5, 5b and 5c (5c is the archive-diff failure, whose git
  // error rides in a separate `gitError` field the body never quotes).
  // Nothing a model or a person wrote.
  ["<the leftover verdict's detail>", "`leftover`'s own fixed wording for an unexpected branch/worktree/directory combination"],
  // Spelled to say whose words they are. The verbatim text each of these
  // summarises lives where the same string points — the reviewer's report,
  // the rows in `status --json`, this session's transcript.
  ['<what happened, your words>', "the driver's summary of a dead session"],
  ['<verdict summary, your words>', "the driver's summary of a review verdict"],
  ['<the failing command names>', 'command names, never their output'],
  ['<why, your words>', "the driver's reason for skipping an item"],
  // task-47, and spelled the same way as the three above it for the same
  // reason. An API refusal's sentence is composed by the SERVER out of what
  // GitHub said — prose this run did not compose, carrying whatever
  // punctuation GitHub felt like — so it is exactly the text this rule exists
  // to keep off a command line. The copy of record is the tool's own stderr in
  // the run's log; the detail is a summary in the driver's voice.
  ['<what the API refused, your words>', "the driver's summary of an API refusal"],
  // The review tool's exit-1 line names a bad argument, an unreadable manifest or git's own failure — stderr this run did not compose, and git's half of it
  // can quote a path the branch named. The copy of record is the driver's transcript; the detail is a summary in the driver's voice.
  ['<what the review tool refused, your words>', "the driver's summary of a review tool's exit-1 line"],
  // Not prose at all: the count of this item's reviews, which the driver reads off its own report names (SKILL.md §7) — an integer, so it cannot carry a
  // backtick or an apostrophe.
  ['<k>', "the item's review count, an integer"],
  // The item's own `fixLoops`, a counter only `stage --fix-loop` writes: an integer too.
  ['<n>', "the item's fix-loop count, an integer"],
  // The run file's own `fixLoopLimit`, a whole number `init` checked against 1 to 6 before it wrote it: an integer for the same reason as the row above.
  ['<limit>', "the run's fix-loop limit, an integer"]
]);

// Values can wrap across lines in prose (`--detail\n"<what happened…>"`), so
// the text is flattened first: a line-by-line scan silently misses those, and
// a missed site is exactly how this class survived round one.
function noteValues(file) {
  const flat = fs.readFileSync(file, 'utf8').replace(/\s*\n\s*/g, ' ');
  return [...flat.matchAll(/--(?:note|detail)\s+"([^"]*)"/g)].map((m) => m[1]);
}

test("every --detail and --note value is the driver's own words", () => {
  // `invariants.md` is in this list because leaving it out is how the rule
  // drifted: fix loop 1 changed both `merge-mode branch --note` sites in
  // SKILL.md and left this file — the one CLAUDE.md sends a reader to before
  // touching merge mode — still prescribing the value it had just removed. The
  // canonical statement of a command and the command itself are two copies of
  // one contract, so one scan reads both. It spells no `--detail`/`--note`
  // value today; it stays listed so that one written back there is scanned.
  const FILES = [
    SKILL_MD,
    path.join(SKILLS_ROOT, 'backlog-orchestrate', 'references', 'recovery.md'),
    path.join(SKILLS_ROOT, 'backlog-orchestrate', 'references', 'rationale.md'),
    path.join(SKILLS_ROOT, 'backlog-orchestrate', 'references', 'tracker.md'),
    // The four rare-path references (task 5 of the body-shrink plan) carry `--detail` templates that left the body with their prose.
    path.join(SKILLS_ROOT, 'backlog-orchestrate', 'references', 'questions.md'),
    path.join(SKILLS_ROOT, 'backlog-orchestrate', 'references', 'stopping.md'),
    path.join(SKILLS_ROOT, 'backlog-orchestrate', 'references', 'merge-failures.md'),
    path.join(SKILLS_ROOT, 'backlog-orchestrate', 'references', 'check-failures.md'),
    path.join(SKILLS_ROOT, '..', 'docs', 'subsystems', 'invariants.md')
  ];
  const seen = new Set();
  let count = 0;
  for (const file of FILES) {
    for (const value of noteValues(file)) {
      count += 1;
      assert.doesNotMatch(
        value,
        /verbatim|word for word|as the reviewer wrote|as written/i,
        `a --detail/--note value asks for a verbatim quote of prose the run did not compose: "${value}" (${path.basename(file)})`
      );
      // #1030: a tracker project publishes the value, and a path on this machine carries its user's name. `.worktrees/<id>` says the same.
      assert.doesNotMatch(
        value,
        /\$PWD|\$\{|<dir>|<root>|~\/|(^|[\s`(])\/\w/,
        `a --detail/--note value holds a path on this machine: "${value}" (${path.basename(file)})`
      );
      for (const [placeholder] of value.matchAll(/<[^>]*>/g)) {
        seen.add(placeholder);
        assert.ok(
          NOTE_PLACEHOLDERS.has(placeholder),
          `${placeholder} appears in a --detail/--note value in ${path.basename(file)} and is not on the list of values the driver composes itself. ` +
            'Either spell it so it says whose words it is, or add it here with the reason it is safe.'
        );
      }
    }
  }
  // The file is the authority, not this list: a spelling that disappears from
  // the prose has to disappear from here too, or the next reader takes the
  // list for a description of a file it no longer matches.
  const unused = [...NOTE_PLACEHOLDERS.keys()].filter((k) => !seen.has(k));
  assert.deepEqual(unused, [], `these placeholders are on the list but no longer appear in any --detail/--note value: ${unused.join(', ')}`);
  // A guard on the scan itself: a regex that quietly stopped matching would
  // make every assertion above vacuous.
  assert.ok(count >= 15, `only ${count} --detail/--note values found — the scan is no longer reaching them`);
});

// The `--detail` of a stop is what the board and the issue show a person as the reason the item waits. A fixed `asked, no channel — skipped` said how the
// question was asked and nothing about what is open, so everybody had to open the run to learn what to decide.
test('a needs-answers stop says which decision is open, in the driver-s own words', () => {
  const canned = 'asked, no channel — skipped';
  for (const file of filesUnder(SKILLS_ROOT).filter((f) => f.endsWith('.md'))) {
    assert.ok(!fs.readFileSync(file, 'utf8').includes(canned), `${path.relative(SKILLS_ROOT, file)} still hands the driver "${canned}"`);
  }
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  assert.ok(text.includes('attention <id> --kind needs-answers --detail "<the decision that is open, your words>"'), 'the needs-answers command lost its placeholder');
  // The detail is published on the issue, so asking for the decision must not turn into pasting the item's own sentence.
  assert.ok(text.replace(/\s+/g, ' ').includes('`--detail` is published text — your own words, never a quote'), 'SKILL.md lost the rule against quoting');
});

// #244. The scan above checks the --detail values a file spells out; it cannot see a park instruction that spells out no value at all and
// tells the driver, in prose, to fill one with text a tool wrote — "naming git's message", "with the classifier's message quoted", "that row
// quoted in the detail". Three such sentences survived the body shrink verbatim, each an instruction to put git's error line, the auto-mode
// classifier's `Reason:` or a check's captured output inside a double-quoted argument. So each park site is pinned to its fixed template here,
// and the prose shape that produced them is refused across every file the scan above reads.
test('every park instruction gives fixed --detail words and never quotes tool text', () => {
  const read = (rel) => fs.readFileSync(path.join(SKILLS_ROOT, 'backlog-orchestrate', rel), 'utf8').replace(/\s*\n\s*/g, ' ');
  const RULES = [
    [
      'SKILL.md',
      '--detail "push of the item branch to origin failed — branch and worktree kept, nothing merged"',
      'a failed branch-mode push parks with fixed words, not git\'s message'
    ],
    [
      'references/tracker.md',
      '--detail "push of the item branch to origin failed — branch and worktree kept, nothing merged"',
      'tracker.md restates the branch-mode push park with the same fixed words as the body'
    ],
    [
      'references/tracker.md',
      '--detail "merge landed locally but the auto-mode classifier denied the push to <base> — push it by hand"',
      'a classifier-denied push parks with fixed words, not the classifier\'s message'
    ],
    [
      'references/check-failures.md',
      '--detail "a check could not run: <the failing command names> — fix the command or the environment"',
      'a check that never ran parks naming the command, not quoting its row'
    ],
    // The grouped review's two no-verdict exits: an `incomplete` merge parks pointing at the merged report, never listing the uncovered paths a branch named.
    [
      'references/check-failures.md',
      '--detail "review incomplete — see the coverage section of the merged review report"',
      'an incomplete review parks pointing at the merged report, not listing the uncovered files'
    ],
    [
      'references/check-failures.md',
      '--detail "review not run — the item\'s committed diff is empty"',
      'an empty committed diff parks with fixed words'
    ],
    // A review tool's exit 1 parks with the driver's summary: its stderr can carry git's own words and a path the branch named.
    [
      'references/check-failures.md',
      '--detail "review reached no verdict — the review tool exited 1: <what the review tool refused, your words>"',
      "a review tool exit 1 parks with the driver's summary of its stderr line, never the line itself"
    ],
    // The fix-exhausted entry names the report the exhausting verdict came from: a verify-red loop re-reviews, so that can be review 3 and review 2 an approve.
    [
      'references/check-failures.md',
      '— report at reviews/<id>-<k>.md in the run directory"',
      'the fix-exhausted entry points at the report its verdict came from, not a fixed -2.md'
    ],
    // Fix loop 1: the exit-9 row and its tracker.md restatement said "park the item with the server's own sentence in the detail" — the same defect in a
    // phrasing the first guard did not know.
    [
      'SKILL.md',
      '--detail "the API refused this step — <what the API refused, your words>"',
      "an unabsorbed API refusal (exit 9) parks with the driver's summary, not the server's sentence"
    ],
    [
      'references/tracker.md',
      '--detail "the API refused this step — <what the API refused, your words>"',
      'tracker.md restates the exit-9 park with the same fixed words as the body'
    ]
  ];
  for (const [file, needle, rule] of RULES) {
    assert.ok(read(file).includes(needle), `${file} lost the rule: ${rule} (${needle})`);
  }
  const FILES = ['SKILL.md', ...fs.readdirSync(REFERENCES).filter((name) => name.endsWith('.md')).map((name) => `references/${name}`)];
  for (const file of FILES) {
    const text = read(file);
    assert.doesNotMatch(
      text,
      // The last alternative is the general shape — somebody else's text "in the detail" — so a new phrasing of the same instruction is caught by its
      // grammar, not only by the three spellings that already happened.
      /naming git's message|the classifier's message quoted|quoted in the detail|(?:server|git|classifier|tool|check|row)'s (?:own )?[a-z]+ in the detail/i,
      `${file} tells the driver to put tool text into a park detail — give fixed --detail words instead`
    );
  }
});

test('the classifier denial records the run fact, not the classifier prose', () => {
  // Both denial sites — §2's pre-flight probe and §9's real merge — and the
  // note has to name which one asked, because that IS the answer
  // `mergeModeNote` exists to give.
  const flat = skillText().replace(/\s*\n\s*/g, ' ');
  const notes = [...flat.matchAll(/merge-mode branch --note "([^"]*)"/g)].map((m) => m[1]);
  assert.equal(notes.length, 2, `expected exactly 2 \`merge-mode branch --note\` sites, found ${notes.length}`);
  assert.deepEqual(notes.sort(), ['auto mode classifier denied the merge of <id>', 'auto mode classifier denied the merge probe']);
});


// --- bug-28: the per-item execute session is named ------------------------
// Every other session this system spawns carries a `-n` display name
// (`orchestrate <project>`, `<action> <id> <title>`, `resume <project>`,
// `watchdog resume <project>` — all composed server-side and sent to the
// dashboard's POST /api/spawn). The per-item execute session is the one that
// never goes through that route: the running orchestrator spawns it itself
// from the line written into SKILL.md, and that line passed no `-n` at all, so
// its dashboard row read as a bare project name — indistinguishable from a
// session someone started in a terminal, for the one session actually doing
// the work.
//
// Pinned as a text assertion because the fix IS prose: there is no function to
// unit-test. Measured end-to-end before it was written, on CLI 2.1.250:
// `claude -p … -n "orch bug-28"` appends a `{"type":"custom-title",
// "customTitle":"orch bug-28"}` record to the transcript, which is exactly the
// record the dashboard reads (`titleFromRecord`, title-cache.ts). Repeating it
// with `--resume <id> -n "orch bug-28 retry 1"` exits 0 and appends a second
// such record to the SAME file — and the dashboard's own reader scans
// newest-first, so the row renames to the retry rather than gaining a second
// entry. That is why both lines carry the flag and why the retry name is
// allowed to differ from the dispatch one.
//
// NAME_RE and NAME_CAP are COPIES of the dashboard's own
// (../claude-agents-dashboard/server/lib/spawn.ts), for the reason
// test/agents/agents-prompt.test.ts states for its copy: importing from a sibling
// repo would make this suite depend on a checkout of another one. They are
// checked here even though this spawn path never touches the dashboard's
// validator — the CLI accepts any string — because the three server-side
// helpers all concluded the same charset, and a name that agrees with them is
// one that keeps working if this line ever does grow a server hop.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;
const NAME_CAP = 60;

/** The `-n "…"` argument of every headless dispatch line, in file order. */
function dispatchNames() {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const lines = text.split('\n').filter((l) => l.includes('exec claude -p'));
  assert.equal(lines.length, 3, `expected exactly 3 headless dispatch lines, found ${lines.length}`);
  return lines.map((line) => {
    const m = /-n "([^"]*)"/.exec(line);
    assert.ok(m, `dispatch line passes no -n "<name>": ${line}`);
    return { line, name: m[1] };
  });
}

test('every dispatch line names the session it spawns', () => {
  for (const { line, name } of dispatchNames()) {
    // Double-quoted, and inside the single-quoted sh -c body: the name holds a
    // space, so an unquoted one would split into `-n orch` plus a stray word
    // the CLI would read as another argument, and a flag outside the body
    // would be handed to `nohup` instead of to `claude`. Same failure shape
    // BM_ORCH_RUN's own placement test guards, for the same reason.
    const body = line.slice(line.indexOf("sh -c '") + "sh -c '".length, line.lastIndexOf("'"));
    assert.ok(body.includes(`-n "${name}"`), `-n is outside the single-quoted dispatch body: ${line}`);
  }
});

test('the three names are the documented spellings, and none carries the run id', () => {
  const [dispatch, retry, fix] = dispatchNames();
  // Exact spellings rather than a pattern: this is where bug-28's one open
  // judgement is recorded. The run id is deliberately absent — the worktree
  // already gives the row its own project (`…--worktrees-<id>`), `run.json`
  // maps session id to run for anything machine-side, `BM_ORCH_RUN` carries it
  // in the environment for the hook, and a `run-20260906-151336` in the name
  // would eat a third of the cap to repeat what a reader is not looking for.
  // The id is what a reader IS looking for, so the id is what the name says.
  assert.equal(dispatch.name, 'orch <id>');
  // `retry 1` and not `retry <n>`: the log file this same block writes is
  // `<id>-retry-1.jsonl`, so one counter is substituted into both and a reader
  // comparing the row to the transcript sees the same number. `<n>` is also
  // already spent on the dispatch prompt's `item <n> of <m>`, and two meanings
  // for one placeholder on adjacent lines is how a substitution goes wrong.
  assert.equal(retry.name, 'orch <id> retry 1');
  // §7's fresh fixer (#226) keeps the name the resumed fix loop always had,
  // so a row reads the same whichever mode `fix-mode` picked.
  assert.equal(fix.name, 'orch <id> fix <n>');
});

test('every composed name satisfies the dashboard charset and cap', () => {
  // Rendered, not asserted as templates: `<id>` and `<n>` are placeholders the
  // run substitutes, and `<`/`>` are outside NAME_RE — so the raw line can
  // never be tested against the regex directly, and a test that did would
  // either be red forever or quietly weakened until it passed.
  for (const { name } of dispatchNames()) {
    const rendered = name.replace('<id>', 'bug-28').replace('<n>', '2');
    assert.match(rendered, NAME_RE, `composed name is outside the dashboard charset: ${rendered}`);
    assert.ok(rendered.length <= NAME_CAP, `composed name is over the ${NAME_CAP}-char cap: ${rendered}`);
  }
});

test('a pathologically long id still composes a name under the cap', () => {
  // The cap matters because going over it is SILENT on the server-side route
  // (parseSpawnRequest drops the name and the row falls back to the project),
  // and nothing here can slice: the name is composed by substitution into
  // prose, so headroom is the only mechanism available. 40 characters is far
  // past anything backlog.mjs mints (`^[a-z]+-\d+$`); leaving the project and
  // the run id out of the name is what buys the room.
  const id = 'x'.repeat(40);
  for (const { name } of dispatchNames()) {
    const rendered = name.replace('<id>', id).replace('<n>', '2');
    assert.ok(rendered.length <= NAME_CAP, `a ${id.length}-char id overflows the cap: ${rendered.length} chars`);
  }
});

test('the retry name differs from the dispatch name for the same item', () => {
  // `-n` on a `--resume` renames the existing row rather than adding one
  // (measured; see this section's head), so the two names are not independent:
  // the retry must stay recognisable as the same item — same `orch <id>`
  // prefix — while still reading as the retry it now is, or the row silently
  // claims the first dispatch is still the thing running.
  const [dispatch, retry] = dispatchNames();
  assert.notEqual(retry.name, dispatch.name);
  assert.ok(retry.name.startsWith(dispatch.name), `retry name no longer extends the dispatch name: ${retry.name}`);
});

// --- task-44: the base-tree resolution ---------------------------------------
// The scan, the create and both preconditions are `merge-check`'s now, and its cases (orchestrate-merge.test.mjs) execute them.
// What stays pinned as prose is what stays in SKILL.md: the merge line, and the removal boundary.
//
// RETIRED, each replaced by a `merge-check` case in the same commit:
//   - 'step 9 states all three base-tree outcomes, including the one the scan cannot see' -> merge-check 1 (a tree holds it),
//     2 (none does: created), 3 (the path is taken: park) and 12 (a mid-rebase tree reports `detached`, so the scan cannot see
//     it and `worktree add` refuses with `is already used by worktree at` — a REAL rebase, not a quotation of git's message).
//   - 'step 9 states the sanitisation of a base worktree name exactly, not vaguely' -> merge-check 2 and 10, which run it on
//     `feature/tracker-backed` and require the second call to reuse the path rather than create a second worktree.
//   - 'step 9 resolves the merge site from git ...' kept only its merge-line needle, below. Its `worktree list --porcelain` and
//     `symbolic-ref HEAD` needles are merge-check 1-5.

// The lines of a tool's source where `merge` or `push` is an element of an array literal, which is how every runner in these tools is handed its git verb. Tied
// to the ARGUMENT and not to the function that takes it (#1061): the guard this replaced looked for `spawnSync('git'`, and went blind the day the last of those
// calls became `runBounded('git'`. A word between two commas of a plain call reads the same and is caught too: a false alarm somebody sees, where a miss would
// be silence. Comments go first, since they name both commands to say who runs them; a comment's lines are kept as blank ones, so the numbers hold.
function gitMergeOrPushOffenders(source) {
  const allowed = [
    // The run's merge MODES, a vocabulary compared against `--merge-mode`. Nothing hands this list to a program.
    "const MERGE_MODES = ['merge', 'branch', 'pr'];"
  ];
  const code = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, (c) => c.replace(/[^\n]/g, '')).replace(/(^|\s)\/\/.*$/gm, '$1');
  const rows = code.split('\n');
  return [...code.matchAll(/(?<=[[,]\s*)(['"`])(?:merge|push)\1(?=\s*[,\]])/g)]
    .map((m) => code.slice(0, m.index).split('\n').length)
    .filter((line) => !allowed.includes(rows[line - 1].trim()))
    .map((line) => `${line}: ${rows[line - 1].trim()}`);
}

test('gitMergeOrPushOffenders catches the verb in any argument array, whoever is called, and nothing else that says merge or push', () => {
  for (const verb of ['merge', 'push']) {
    const call = `runBounded('git', ['-C', tree, '${verb}'], {})`;
    assert.deepEqual(gitMergeOrPushOffenders(call), [`1: ${call}`]);
    const first = `spawnSync("git", ["${verb}", "origin"])`;
    assert.deepEqual(gitMergeOrPushOffenders(first), [`1: ${first}`]);
    const spread = ["runBounded('git', [", "  '-C', // the tree", '  tree,', `  '${verb}',`, "  'origin'", '], {});'].join('\n');
    assert.deepEqual(gitMergeOrPushOffenders(spread), [`4: '${verb}',`]);
  }
  const clean = ["if (mode === 'merge') return;", 'list.push(x);', "let mode = 'merge';", "// never ['push', 'origin']", "/* nor ['merge',", "   'push'] */"];
  assert.deepEqual(gitMergeOrPushOffenders(clean.join('\n')), []);
});

test('step 9 merges in the base tree explicitly, never wherever cwd happens to be', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  // The merge itself must carry `-C`. Without it the command lands wherever
  // cwd happens to be — correct only while the base is `main`, which is why
  // this would pass every default run and fail exactly the runs the feature
  // exists for.
  assert.ok(text.includes('git -C "<base tree>" merge --no-ff --no-edit refs/heads/backlog/<id>'), 'the merge no longer names the base tree explicitly');
  // The merge stays a literal Bash call in the body and `merge-check` never runs it: one classifier verdict per call.
  assert.ok(text.includes('merge-check <id>'), 'step 9 no longer calls merge-check before the merge');
  assert.deepEqual(
    gitMergeOrPushOffenders(fs.readFileSync(SCRIPT, 'utf8')),
    [],
    'orchestrate.mjs runs git merge or git push itself — those stay literal Bash calls in the skill body'
  );
});

test('step 9 and the hard limits both say the run removes only a base worktree it created', () => {
  // The boundary that keeps an unattended run from deleting someone's working
  // tree. Asserted in BOTH places because §9 is read during a run and the hard
  // limits are what a skimming reader stops at — a rule that survived in only
  // one of them would be half a rule.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  assert.ok(/removes a base worktree \*\*only if it created it\*\*|removes a base worktree only if it created it/.test(text), '§9 lost the removes-only-what-it-created rule');
  assert.ok(/remove only a base worktree this run created/.test(text), 'the hard limits lost the removes-only-what-it-created rule');
  // Tied back to the existing sentence rather than standing as a new rule —
  // the two must read as one boundary, not two that could drift apart.
  assert.ok(text.includes('authority stops at worktrees it created itself'), 'the base-worktree rule is no longer tied to the existing authority sentence');
});

test('step 10 removes a run-created base worktree without failing the run', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  assert.ok(text.includes('worktree remove "$PWD/.worktrees/_base-'), 'finishing no longer removes the base worktree this run created');
  // Re-pointed: the decision to remove is read from the run file (merge-check 11 pins that the field is there and true),
  // never from the driver's memory of which outcome it took — a resumed session has none.
  assert.ok(text.includes('baseTree.created: true'), 'finishing no longer reads baseTree.created from status --json');
  // Flattened before matching, for the reason `noteValues` above already
  // gives: this sentence wraps mid-phrase in the prose, and a raw scan misses
  // it — a missed site reads as a missing rule.
  const flat = text.replace(/\s*\n\s*/g, ' ');
  assert.ok(/does not fail the run/.test(flat), 'a failed base-worktree removal is no longer explicitly non-fatal');
});

// --- bug-37: the runner's own scaffolding is excluded, never committed -------
// A per-item worktree has no `node_modules` of its own, so on this machine the
// runner links one in before the verify step can resolve anything. `.gitignore`
// carried `node_modules/` — directory-only — and git stores a symlink as a blob
// with mode 120000, so the link was neither ignored nor reported by
// `git status`, and §6's `git add -A` committed it onto `backlog/task-45` as a
// root-level path resolving outside every clone but the one that made it.
//
// `.gitignore` is fixed separately (test/guards/gitignore-node-modules.test.ts). This
// half is the one that generalises: §4 already writes a local exclude for
// `.worktrees/`, and anything else the runner puts in a tree to make
// verification possible belongs in that same file — so a run is safe in a repo
// whose own `.gitignore` has the identical gap, and safe for the next such file,
// which will not be called `node_modules` either.
//
// The executable half of this block moved with the mechanism: `worktree <id>` appends the two lines, and its cases
// (leftover/worktree 6 and 7, plus the ensureExcludeLines unit case) run it for real. The three tests that executed
// SKILL.md's fenced `info/exclude` block are retired in the same commit that took the block out of the body. What stays
// below is the rule as prose, which no behaviour test can pin.

test('§4 states the rule as a rule, not as one file name', () => {
  // Naming `node_modules` alone would be fixed the day the runner needs a pnpm
  // shim or a scratch config instead, and nothing in the file would say what to
  // do with it.
  const text = fs.readFileSync(SKILL_MD, 'utf8').replace(/\s*\n\s*/g, ' ');
  assert.ok(
    text.includes('writes into a worktree to make verification possible'),
    '§4 no longer states the general rule about the runner\'s own scaffolding'
  );
  assert.ok(text.includes('never committed'), '§4 no longer says the scaffolding is excluded locally rather than committed');
});

// --- bug-38: every post-merge command runs in the tree the merge happened in -
// `git branch -d` has no `--merged-into`: it tests reachability from the HEAD
// of the repository the command runs in, so the invoking tree *is* the
// parameter. Before run-scoped bases that was invisible, because the project
// root and the tree holding the base were the same directory. On a `--base`
// run they are not, and the project root's HEAD is `main` while the merge
// commit sits on `<base>` — so the safe delete correctly refuses a branch that
// is genuinely merged. Measured on run-20260918-081422 (task-45, base
// feature/tracker-backed): `error: the branch 'backlog/task-45' is not fully
// merged` one line after `Merge made by the 'ort' strategy`.
//
// The leftover branch is the small half. The large half is that §9 told the
// driver to read that refusal as proof the merge did not happen — which is
// wrong in the direction that stops a healthy run, on every item of every
// `--base` run.
//
// These guards are over the SKILL's text rather than over behaviour because
// the SKILL body *is* the runner: no code executes these commands, a headless
// driver does, and the only way a wrong `-C` can be caught before it reaches
// a run is by reading the file.

// RETIRED with `cleanup`: 'no branch delete in SKILL.md runs in the project root' and "the runner-fix pickup diffs the merge commit, which is the
// base tree's HEAD". The body no longer holds either command, because `cleanup` runs both from the recorded base tree by construction; cleanup 1
// and 4 run the delete, cleanup 6-7 the diff, and cleanup 10 runs both on a `--base` run where the project root would give the wrong answer.

test('SKILL.md reads a branch -d refusal against the tree it was run in', () => {
  // The sentence that turned a stale command into a wrong instruction. A
  // refusal is only evidence of a missing merge when the delete ran in the
  // base tree; from anywhere else it is evidence the command was pointed at
  // the wrong tree. `git branch --merged <base>` is what settles which, and
  // is named here so a driver has something cheap to run before believing
  // either reading.
  //
  // RE-POINTED (body shrink, Task 6): the two readings and the command that settles them moved to references/rationale.md §9, so those three needles
  // read the body + references; the general rule stays one statement in the body and keeps its own body-only assertion. Needles unchanged.
  const text = skillText();
  for (const [rule, needle] of [
    ['the refusal is stated against the base tree', 'a refusal from the base tree'],
    ['the wrong-tree reading is stated too', 'pointed at the wrong tree'],
    ['the check that settles it is named', 'git branch --merged <base>'],
    [
      'the general rule is stated for the next command someone adds',
      'every cleanup command that follows a merge belongs in the tree that merge happened in',
    ],
  ]) {
    assert.ok(text.includes(needle), `SKILL.md §9 lost the rule: ${rule} (${needle})`);
  }
  assert.ok(
    fs.readFileSync(SKILL_MD, 'utf8').includes('every cleanup command that follows a merge belongs in the tree that merge happened in'),
    'the body no longer states the general rule: every cleanup command that follows a merge belongs in the tree that merge happened in',
  );
  assert.ok(
    !text.includes('so a refusal here is real information'),
    'SKILL.md still carries the unqualified "a refusal here is real information" reading',
  );
});

// The git commands in `text`'s fenced blocks that run in the project root, or in a tree the guard does not know, and are not on the allowlist, each as its
// whole line. The comment inside says why it is an allowlist.
function projectRootOffenders(text) {
  // The general guard, and it is an ALLOWLIST rather than a search for the
  // bad shape — because the property that matters cannot be seen in the
  // string.
  //
  // The first version of this guard looked for lines that both named `$PWD`
  // and mentioned `HEAD`, on the theory that "names HEAD" marked the
  // commands that must follow the merge into the base tree. That is wrong
  // for the exact command bug-38 is about: `git branch -d backlog/<id>`
  // contains no `HEAD` anywhere, yet it tests reachability from the HEAD of
  // the repository it runs in, because it has no `--merged-into` and so the
  // invoking tree IS the parameter. The reverted bug would have passed that
  // guard. So would `branch --merged`, `branch --contains`, a bare `diff`
  // and a `status`.
  //
  // "Depends on the HEAD of the tree it runs in" is a fact about git's
  // semantics, not about the text, and no regex over a markdown file can
  // decide it. What a text guard CAN do honestly is fail closed: enumerate
  // the command shapes somebody has already checked are HEAD-independent,
  // and refuse everything else. A new `git -C "$PWD" …` line then goes red
  // until its author comes here, works out whether it depends on the
  // invoking tree's HEAD, and either moves it to `<base tree>` or adds it
  // below with the reason it is safe.
  //
  // It reads fenced blocks only. A command named in inline code, in the
  // middle of a sentence, is not checked: the prose has to be able to name
  // the wrong command in order to forbid it.
  //
  // Inside a fence it judges every `git` word, wherever on the line it
  // stands (#1061). Looking only after `;`, `&`, `|` and `(` missed one behind
  // a variable assignment, `!`, `if`, `env` or `timeout`, and a list of those
  // openers would miss the next one. A `git` that is no command is then a
  // false alarm somebody sees. The `-C` value is held to a closed list for
  // the same reason: a value that is not known to be another tree may be
  // this one under a different spelling, so it is an offender.
  //
  // That is the whole claim. This guard does not detect HEAD-dependence and
  // is not a substitute for the `cleanup` cases, which run the two specific
  // commands bug-38 moved, and the test above it, which pins the prose that reads their refusals.
  const allowed = [
    // A ref lookup by full name. Reads `refs/heads/…` directly; HEAD is not
    // consulted, and refs are shared by every tree in the repository.
    { why: 'ref lookup by full name', re: /^show-ref --verify\b/ },
    // Worktree administration is repo-wide by definition — the list, and the
    // directories added and removed, belong to the repository rather than to
    // whichever tree the command was typed in.
    { why: 'repo-wide worktree administration', re: /^worktree (list|add|remove)\b/ },
    // Given an explicit two-ref range, so no endpoint is resolved through
    // HEAD. The range is part of the allowlisted shape, not incidental to
    // it: `git -C "$PWD" diff --name-only` with the range dropped would be
    // HEAD-relative and must fail this guard.
    { why: 'diff over an explicit <base>...branch range', re: /^diff --name-only refs\/heads\/<base>\.\.\.refs\/heads\/backlog\/<id>(?=\s|$)/ },
    { why: 'log over an explicit <base>..branch range', re: /^log --oneline refs\/heads\/<base>\.\.refs\/heads\/backlog\/<id>(?=\s|$)/ },
    // An abort's own clean-up (references/recovery.md). `-D` skips the
    // merged check, and that check is the only part of `branch -d` that reads
    // HEAD — so `-d` stays off this list, and `-D` is on it for this one
    // branch name and nothing after it.
    { why: 'forced delete of the item branch, which asks nothing of HEAD', re: /^branch -D backlog\/<id>$/ },
  ];

  // A bare `git …` runs in the project root too: the driver never leaves it. It is held to the same list, and to these besides — bare forms only.
  const bareAllowed = [
    { why: '§2 merge probe: asks whether the project root may merge at all, and HEAD into itself changes nothing', re: /^merge --no-ff --no-edit HEAD$/ },
    { why: '§2 tracker merge probe: the same question in the tracker merge\'s shape', re: /^merge --no-ff( -m "")+ HEAD$/ },
    { why: '§10 summary: printed for the person to run later, never run by the driver', re: /^merge --no-ff refs\/heads\/backlog\/<id>$/ },
  ];
  // Which tree a `-C` value names. Anything not listed is `unknown`, a variable and an unquoted `$PWD` included.
  const treeNamed = (value) => {
    if (['"$PWD"', '.', '"$(pwd)"'].includes(value)) return 'root';
    return value === '"<base tree>"' || /^"\$PWD\/\.worktrees\/[^"/.][^"/]*"$/.test(value) ? 'other' : 'unknown';
  };
  const offenders = [];
  for (const command of fencedCommands(text)) {
    // The `-C` value is read first, while its quotes still say what it is. Then a -m message is blanked, since a `;` or a `git` in one is text. Any other
    // quoted string is blanked only when it holds no `git` word: `sh -c 'git …'` and `"$(git …)"` are commands, so they keep their words and lose their quotes.
    const bare = command
      .replace(/(?<![\w.-])git\s+-C\s+("[^"]*"|'[^']*'|[^\s;&|)]+)/g, (_, value) => `git -C @${treeNamed(value)}`)
      .replace(/(\s-m\s+)("[^"]*"|'[^']*')/g, '$1""')
      .replace(/"[^"]*"|'[^']*'/g, (q) => (/(?<![\w.-])git(?=\s|$)/.test(q.slice(1, -1)) ? ` ${q.slice(1, -1)} ` : '""'));
    for (const [, words] of bare.matchAll(/(?<![\w.-])git(?=\s|$)([^;&|)]*)/g)) {
      const [, tree, rest] = /^\s+-C @(\w+)(.*)$/.exec(words) ?? [null, null, words];
      const asked = rest.trim();
      // Another tree, unless a second `-C` or a `--git-dir` right after it moves the command again.
      if (tree === 'other' && !asked.startsWith('-')) continue;
      const list = tree === null ? [...allowed, ...bareAllowed] : tree === 'root' ? allowed : [];
      if (!list.some((a) => a.re.test(asked))) offenders.push(command);
    }
  }
  return offenders;
}

test('every project-root git command in SKILL.md and references/ is on the HEAD-independent allowlist', () => {
  const offenders = [SKILL_MD, ...referenceFiles()].flatMap((file) =>
    projectRootOffenders(fs.readFileSync(file, 'utf8')).map((command) => `${path.basename(file)}: ${command}`)
  );
  assert.deepEqual(
    offenders,
    [],
    'a git command runs in the project root without being on the HEAD-independent allowlist.\n' +
      'Work out whether it depends on the HEAD of the tree it runs in: if it does, point it at "<base tree>";\n' +
      'if it does not, add its shape to the allowlist in projectRootOffenders with the reason.\n' +
      offenders.join('\n'),
  );
});

test('projectRootOffenders judges a git command with and without -C "$PWD", and leaves another tree and prose alone', () => {
  const fenced = (...lines) => ['1. Run it:', '', '   ```bash', ...lines.map((l) => `   ${l}`), '   ```'].join('\n');
  for (const bad of [
    'git branch -d backlog/<id>',
    'git -C "$PWD" branch -d backlog/<id>',
    'git merge --no-ff backlog/other',
    'git -C "$PWD" merge --no-ff --no-edit HEAD',
    'echo ok; git -C "$PWD" status',
    'GIT_TERMINAL_PROMPT=0 git branch -d x',
    '! git branch -d x',
    'if git branch -d x; then',
    'env A=1 git status',
    'timeout 60 git status',
    'git -C . branch -d x',
    'git -C "$(pwd)" branch -d x',
    'git -C "$OTHER" status',
    'git -C "$PWD/.worktrees/.." status',
    'git -C "<base tree>" -C "$PWD" status',
    'sh -c \'git branch -d x\'',
    'test -z "$(git -C "$PWD" status --porcelain)"',
    'git -C "$PWD" branch -D backlog/<id> main',
  ]) {
    assert.deepEqual(projectRootOffenders(fenced(bad)), [bad]);
  }
  const good = [
    'git -C "$PWD" worktree list',
    'git worktree list',
    'git merge --no-ff --no-edit HEAD',
    'git -C "<base tree>" branch -d backlog/<id>',
    'git -C "$PWD/.worktrees/<id>" status',
    'git -C "$PWD" branch -D backlog/<id>',
    'git -C "<base tree>" commit -m "one; git branch -d x"',
    'cat .git/HEAD',
  ];
  assert.deepEqual(projectRootOffenders(fenced(...good)), []);
  assert.deepEqual(projectRootOffenders('Never run `git branch -d backlog/<id>` there.'), []);
});

// --- W-1 / W-2: the push-and-pull prose (task-47) ---------------------------

// A push as this skill writes one, `git -C "<tree>" push …`, and the bare form.
const PUSH_RE = /\bgit(\s+-[cC]\s+("[^"]*"|'[^']*'|\S+))*\s+push\b/;

// Every push in `text`'s fenced blocks, with the paragraph nearest above its block, joined to one line.
function pushesWithParagraph(text) {
  const rows = text.split('\n');
  const fenced = fencedLines(text);
  const inside = new Set(fenced.map((l) => l.line));
  return fenced
    .filter((l) => PUSH_RE.test(l.text))
    .map((l) => {
      let fence = l.line; // 1-based, walked up to the opening fence's own row
      while (inside.has(fence)) fence -= 1;
      let end = fence - 1; // rows above the fence
      while (end > 0 && rows[end - 1].trim() === '') end -= 1;
      let start = end;
      while (start > 0 && rows[start - 1].trim() !== '') start -= 1;
      return { command: l.text.trim(), paragraph: rows.slice(start, end).map((r) => r.trim()).join(' ') };
    });
}

test('SKILL.md carries the tracker push and pull, and leaves the files merge line alone', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  for (const [rule, needle] of [
    ['the per-item pull', 'pull --ff-only origin refs/heads/<base>'],
    ['the push after a merge', 'push origin refs/heads/<base>'],
    ['the branch-mode push', 'push -u origin backlog/<n>'],
    ['the merge commit names the issue', 'Fixes #<n>'],
    ['the close rides the stage', 'stage <n> merged --outcome'],
  ]) {
    assert.ok(text.includes(needle), `SKILL.md lost the tracker rule: ${rule} (${needle})`);
  }
  // The files path is untouched, which is the other half of the claim: a
  // tracker-shaped edit that also rewrote the ordinary merge would pass every
  // assertion above.
  assert.ok(text.includes('git -C "<base tree>" merge --no-ff --no-edit refs/heads/backlog/<id>'), 'the files merge line changed');
  // The two below are the tracker ones; a third is a push no tracker rule covers.
  const pushes = pushesWithParagraph(text);
  assert.deepEqual(
    pushes.map((p) => p.command),
    ['git -C "$PWD/.worktrees/<n>" push -u origin backlog/<n>', 'git -C "<base tree>" push origin refs/heads/<base>'],
    'a files-path push appeared in SKILL.md'
  );
  // And each is under a paragraph that says whose it is. A push moved below a files paragraph keeps the list above intact.
  for (const { command, paragraph } of pushes) assert.match(paragraph, /tracker project/, `"${command}" is not introduced as a tracker project's: ${paragraph}`);
  const filesMerge = fencedBlocks(text).filter((block) => block.includes('--no-ff --no-edit refs/heads/backlog/<id>'));
  assert.equal(filesMerge.length, 1, `expected one files merge block, found ${filesMerge.length}`);
  assert.doesNotMatch(filesMerge[0], /\bpush\b/, 'the files merge block pushes');
});

// Beside a tag of the base's name git reads the short name as the tag, or refuses it as ambiguous (#1027), so no command the driver runs or hands on may carry
// it bare. `gh --base <base>` is a GitHub branch name and never a git revision, and an `origin/<base>` cannot be read as a tag of that name.
test('no git command in the skill text hands git the short base name', () => {
  const refs = path.join(path.dirname(SKILL_MD), 'references');
  const files = [SKILL_MD, ...fs.readdirSync(refs).filter((f) => f.endsWith('.md')).map((f) => path.join(refs, f))];
  const bare = files.flatMap((file) =>
    [...fs.readFileSync(file, 'utf8').matchAll(/(?:pull --ff-only origin|push origin|merge --no-edit|git diff|diff --name-only|log --oneline) <base>/g)].map(
      (m) => `${path.basename(file)}: ${m[0]}`
    )
  );
  assert.deepEqual(bare, []);
});

test('SKILL.md says a classifier-denied PUSH parks, in the push paragraph itself', () => {
  // The one place the classifier-denial rule does NOT apply, and it has to be
  // stated beside the push rather than somewhere in the file: a denied MERGE
  // degrades the run to branch mode because nothing landed, while a denied
  // PUSH follows a merge that HAS landed, so `branched` would be a falsehood
  // written into the run file and into the summary a person reads afterwards.
  //
  // The bullet's own words, read from the list right under the push (#1061):
  // "park" and "branched" anywhere near the command are there in a bullet
  // that says the opposite too.
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const at = text.indexOf('git -C "<base tree>" push origin refs/heads/<base>\n```');
  assert.ok(at !== -1, 'the push command is gone');
  const outcomes = text.slice(at).split(/\n\s*\n/)[1].split(/\n(?=- )/).map((b) => b.replace(/\s*\n\s*/g, ' '));
  const denied = outcomes.filter((b) => /denied by the auto-mode classifier/i.test(b));
  assert.equal(denied.length, 1, `expected one bullet for a denied push under the push itself, found ${denied.length}:\n${outcomes.join('\n')}`);
  assert.match(denied[0], /→ \*\*park it too\*\*, never `branched`/);
});

// --- #222: the merge is one Bash call of its own, and the probe asks what it will ask ---
//
// run-20260923-154625 (claude-agents-dashboard) chained `git merge …; git push
// origin main` into ONE Bash call. The classifier judges a call as a whole, so
// a reviewed, green merge was denied as "[Merge Without Review]" and the run
// degraded to branch mode — the push question had turned into a merge denial.
// The tracker snippet had also lost its branch argument, which is what invited
// the driver to improvise the command in the first place.

test('the tracker merge snippet names its branch and carries the review provenance', () => {
  const lines = fencedCommands(fs.readFileSync(SKILL_MD, 'utf8'));
  const tracker = lines.filter((l) => l.startsWith('git -C "<base tree>" merge --no-ff -m "Merge backlog/<n>'));
  assert.equal(tracker.length, 1, `expected exactly one tracker merge snippet, found ${tracker.length}`);
  const [merge] = tracker;
  assert.ok(merge.endsWith(' refs/heads/backlog/<n>'), `the tracker merge does not name the branch it merges: ${merge}`);
  assert.ok(merge.includes('-m "Fixes #<n>"'), 'the tracker merge lost its Fixes line');
  assert.match(merge, /-m "Reviewed: approve \(reviews\/<n>-<k>\.md\)"/, 'the tracker merge does not show the classifier the review it passed');
});

test('no snippet chains a git merge with anything else, and the rule says why', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  // Selected by the merge alone, wherever it stands: a scan for lines that begin with `git` drops the one somebody put a `cd … &&` in front of, and "at least"
  // this many hides that it did (#1061). The count is exact, so a snippet added on purpose changes it here.
  const merges = fencedCommands(text).filter((l) => l.includes('merge --no-ff'));
  assert.equal(merges.length, 5, `expected 5 merge snippets, found ${merges.length}:\n${merges.join('\n')}`);
  for (const line of merges) {
    assert.match(line, /^git\s/, `a merge snippet does not start with git: ${line}`);
    // Quotes stripped first: a `;` or `|` inside a -m message is text, not a chain.
    const bare = line.replace(/"[^"]*"/g, '""');
    assert.ok(!/;|&&|\|\||\|/.test(bare), `a merge snippet chains another command: ${line}`);
    assert.ok(!/\bpush\b/.test(bare), `a merge snippet pushes: ${line}`);
  }
  const flat = text.replace(/\s*\n\s*/g, ' ');
  assert.match(flat, /never chains `git merge` with anything else/, 'the one-call rule is not stated');
  assert.match(flat, /one classifier verdict per (Bash )?call/i, 'the one-call rule lost its reason');
});

test('the probe has the tracker merge\'s shape, and a resumed run probes before its first merge', () => {
  const text = fs.readFileSync(SKILL_MD, 'utf8');
  const lines = fencedCommands(text);
  const mFlags = (l) => (l.replace(/"[^"]*"/g, '""').match(/ -m ""/g) ?? []).length;
  const [trackerMerge] = lines.filter((l) => l.startsWith('git -C "<base tree>" merge --no-ff -m "Merge backlog/<n>'));
  const trackerProbe = lines.filter((l) => /^git merge --no-ff -m .* HEAD$/.test(l));
  assert.equal(trackerProbe.length, 1, `expected exactly one tracker-shaped probe, found ${trackerProbe.length}`);
  assert.equal(mFlags(trackerProbe[0]), mFlags(trackerMerge), 'the tracker probe does not carry as many -m messages as the tracker merge');
  assert.ok(lines.includes('git merge --no-ff --no-edit HEAD'), 'the files probe changed');
  const flat = text.replace(/\s*\n\s*/g, ' ');
  assert.match(flat, /resumed or unpaused[^.]*probes? before its first merge/i, 'SKILL.md does not make a resumed run probe');
  const recovery = fs.readFileSync(path.join(path.dirname(SKILL_MD), 'references', 'recovery.md'), 'utf8').replace(/\s*\n\s*/g, ' ');
  assert.match(recovery, /before this session's first merge: run SKILL\.md §2's merge probe/, 'recovery.md does not send a resumed run to the probe');
});
