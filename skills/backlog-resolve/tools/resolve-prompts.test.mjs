// The guards over backlog-resolve's prose: what the session and an item's subagent are told, checked without starting either. The tool has its own suite,
// `resolve.test.mjs`. Every needle is looked for in whitespace-flattened text, so a re-wrap never fails one, and each carries the rule that is lost without it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
const flat = (text) => text.replace(/\s+/g, ' ');

const SKILL = read('../SKILL.md');
const BRIEF = read('../references/finish-item.md');
const EXECUTE = read('../../backlog-execute/SKILL.md');
const CONTINUE = read('../../backlog-execute/references/continue-from.md');
const USAGE = spawnSync(process.execPath, [fileURLToPath(new URL('./resolve.mjs', import.meta.url))], { encoding: 'utf8' }).stderr;

function holds(text, needles) {
  const flattened = flat(text);
  const lost = needles.filter(([needle]) => !flattened.includes(needle));
  assert.deepEqual(lost.map(([needle, rule]) => `${rule}: "${needle}"`), []);
}

// --- the check table ----------------------------------------------------------------------------------------------------------------------------------------

// What is found, a fact it is told by, what happens, whether it asks. The order is the skill's own numbering, which its other sections cite.
const ROWS = [
  ['Its issue is already closed', '`issue: "closed"`', 'Recorded `closed`', 'Once for all'],
  ['A pull request is already open for it', 'the list of open pull requests', 'Recorded `pr-open` with its link', 'No'],
  ['Its pull request was closed without merging', '`inReview: true`', 'Continue from that branch, or leave it', 'Yes'],
  ['Another session holds the claim', '`claim.fresh: true`', 'Recorded `held`', 'No'],
  ['Parked over a refused call', '`refusals`', 'the pull request names the call', 'Only when the call is risky'],
  ['Checks were red or flaky', '`fixLoops` below `fixLoopLimit`', 'Runs them again on the continued work', 'No'],
  ['Its work is already on the target', '`on-base`', 'Closes the issue', 'No'],
  ["Its commits are in the run's own pull request, still open", '`carry.inRunPull`', 'Recorded `pr-open` with that link', 'No'],
  ['Merged into the local target branch, never pushed', '`on-local-base`', 'git push origin <target>', 'No'],
  ['Merged into a run branch that never became a pull request', '`CLOSED`', 'goes on to its own pull request', 'No'],
  ["The item's session died or ran out of time", '`reason`', 'Continues from what is there', 'No'],
  ['Nothing was built yet', '`nothing`', 'Starts from scratch', 'No'],
  ['Fix loops spent, checks still red', '`verificationRed: true`', 'More loops, or leave it', 'Yes'],
  ['Fix loops spent, only review findings left', '`verificationRed: false`', 'open the pull request with the findings listed', 'Yes'],
  ["The old work conflicts with today's code", '`conflict`', 'Redo it on today\'s code with the old work as reference', 'Only when not mechanical'],
  ["It needs code from the run's own pull request, which is not merged", '`carry.sharedPaths`', 'redo it without that code', 'Yes'],
  ['Anything else, or anything unclear', '`unknown-cut`', 'offers the sensible ways on', 'Yes']
];

test('the check table has the seventeen rows, in order, each with its fact, its outcome and whether it asks', () => {
  const rows = SKILL.split('\n')
    .filter((line) => /^\| \d+ \|/.test(line))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
  assert.deepEqual(rows.map(([number]) => Number(number)), ROWS.map((_, i) => i + 1));
  rows.forEach(([number, found, told, happens, asks], i) => {
    const [wantFound, wantTold, wantHappens, wantAsks] = ROWS[i];
    assert.equal(found, wantFound, `row ${number}`);
    assert.ok(told.includes(wantTold), `row ${number} is not told by ${wantTold}: ${told}`);
    assert.ok(happens.includes(wantHappens), `row ${number} does not say ${wantHappens}: ${happens}`);
    assert.ok(asks.startsWith(wantAsks), `row ${number} asks "${asks}", not "${wantAsks}"`);
  });
});

test('which row an item is in is decided in one order', () => {
  holds(SKILL, [
    ['rows 1, 2, 4, 7, 8 and 9 settle it', 'a settled item is recorded before anything is asked about it'],
    ['With `leftOut: true`, rows 7, 8 and 9 never do', 'they speak for execute/<id> alone, and the newer work is somewhere else'],
    ['Row 17 for `leftOut` comes before every other row that asks', 'whether to go on without the newer work is the first question'],
    ['Rows 15, 16 and 17 come before rows 3, 13 and 14', 'no number of loops helps work that cannot be brought over'],
    ['Rows 5, 6, 10, 11 and 12 ask nothing', 'a row that only says how an item goes on never hides one that asks'],
    ['a risky refused call is always asked about', 'the call question is asked beside any other'],
    ['`from` is `execute/<id>`', 'a redo needs a free branch'],
    ['no question', 'an item with no free branch to redo on is left, not asked about'],
    ['rev-list --left-right --count <target>...origin/<target>', 'a local target is wrong for a redo in both directions'],
    ['would put them in this item\'s pull request', 'what a target ahead of origin costs'],
    ['is `left` with the command: `git push origin <target>` for commits only the local one has, else `git pull`', 'each direction has its own way out'],
    ['merge-file -p --object-id --diff3', 'the conflicting hunks are read from git, never by merging in a tree'],
    ['skills/pr-resolve/references/classify.md', "what is mechanical is pr-resolve's rule, not a second one"],
    ['its issue could not be read', 'an item nobody could read is left, not guessed about']
  ]);
});

// --- the round of questions ---------------------------------------------------------------------------------------------------------------------------------

test('the questions are one round, before any work', () => {
  holds(SKILL, [
    ['No item is changed before every question is answered or given up on.', 'nothing starts while a question waits'],
    ['only when they are in the same row and get the same offers', 'items share a question only then'],
    ['at most four questions', "AskUserQuestion's own limit"],
    ['in queue order, the clean-up question last', 'the order of the questions'],
    ['straight after each other, before any work starts', 'a longer round is several calls, not a call per item'],
    ['Recommended first', 'the recommended answer is the first offer'],
    ["the run's own limit again", 'more loops means as many as before'],
    ['`6` only when the limit is below it', 'the larger number is not offered when it is not larger'],
    ['then opening the pull request with the findings listed, then leaving it', 'the offers of row 14, in order'],
    ['are recorded `left` with the note `not answered`', 'an unanswered call gives up on its items and on the later calls'],
    ['the others are finished', 'one unanswered question does not stop the rest'],
    ['Never ask it again', 'the dashboard refuses the next one unheard'],
    ['Any answer that is not a pick', 'a timeout, a skip, a call that was never held and a closed stream are all the same'],
    ['no `AskUserQuestion` tool', 'without the tool every asking item is left'],
    ['An unanswered clean-up question removes nothing', 'nothing is deleted without a yes']
  ]);
});

test('a row that speaks for finished work is told by everything that would contradict it', () => {
  const told = (number) => SKILL.split('\n').find((line) => line.startsWith(`| ${number} |`)).split('|')[3];
  // Edits on top of commits the run's pull request holds are in no pull request at all.
  assert.match(told(8), /no `carry\.dirty`/);
  assert.match(told(17), /`leftOut: true`/);
  assert.match(told(17), /`carry\.dirty` beyond/);
  holds(SKILL, [
    ['`leftOut`: leave it, the note naming both branches; go on from `execute/<id>` without the newer work', 'the offers for work an earlier press never saw'],
    ['go on with the edits, as `--continue-from`', 'the offers for edits on top of commits in an open pull request']
  ]);
});

test('a risky call is told from a harmless one in the words that were agreed', () => {
  holds(SKILL, [
    ["could change something outside the item's own worktree: deleting, publishing, credentials, other repos, settings", 'what counts as risky'],
    ['When unsure, ask', 'doubt goes to the person'],
    ['go on without that call, run it once and then go on, or leave the item parked', 'the three offers'],
    ['Only this session runs an approved call, once', 'a subagent could not ask again'],
    ['Refused again', 'a second refusal is final'],
    ['nothing works around it', 'a refusal is never worked around'],
    ['with the command for the person to run', 'the call is handed over']
  ]);
});

// --- finishing ----------------------------------------------------------------------------------------------------------------------------------------------

test('the items are finished one at a time, each by a subagent that cannot ask', () => {
  holds(SKILL, [
    ['One item at a time, in queue order', "the project's checks share one machine"],
    ['each in its own subagent', "the session's context stays small"],
    ['Never end a turn while a subagent is running', 'the session would be over'],
    ['review <id> off', 'a closed pull request leaves the label on, and execute refuses it'],
    ['`--fix-rounds` is always there', 'without it execute stops at the first red check'],
    ['gh pr list --state open --head', 'a subagent that ended without its line is looked up once']
  ]);
  holds(BRIEF, [
    ['You cannot ask anybody anything', 'a subagent has no AskUserQuestion'],
    ['report it instead', 'what to do in place of asking'],
    ['when you start and before every check run, every review and every fix loop', 'the board row and the lock both live on these writes'],
    ['--loop <k> --loops <n>', 'the board shows the loop'],
    ['Exit `3`', 'a session whose lock was taken stops'],
    ['backlog-manager:backlog-execute', 'the work is execute\'s, through the Skill tool'],
    ['word for word', 'the trigger is not rewritten'],
    ['something to read, never to merge', 'the old work of a redo'],
    ['the last line of your last message', 'the main session reads one line'],
    ['`held`', 'a lost claim is not a failure'],
    ['`left: <why>`', 'everything else is said in one line']
  ]);
});

test('neither text lets anybody merge, force, clean up unasked or touch the main checkout', () => {
  const never = [
    ['merge a pull request', 'the person merges'],
    ['arm auto-merge', 'the person merges'],
    ['force', 'no history is rewritten'],
    ['main checkout', 'nobody works in it']
  ];
  for (const text of [SKILL, BRIEF]) {
    const rules = flat(text).split(/(?<=[.:]) /).filter((sentence) => /\b[Nn]ever\b/.test(sentence)).join(' ');
    holds(rules, never);
  }
  holds(SKILL, [
    ["remove a worktree or a branch without the person's yes", 'the parked work may be the only copy'],
    // Seen in the rehearsal: the session's own `git -C <worktree> status` rewrote the parked index.
    ['git --no-optional-locks -C', 'a plain `git status` in a parked worktree writes its index'],
    ["worktree remove '<worktree>'", 'the clean-up'],
    ['without `--force`', 'what git refuses stays'],
    ["branch -d '<branch>'", 'an unmerged branch stays'],
    ['What git refuses stays, and the report says so', 'the clean-up is reported as it went']
  ]);
  assert.doesNotMatch(`${SKILL}${BRIEF}`, /branch -D|worktree remove --force|push --force|push -f\b|gh pr merge/);
});

test('the lock is released on every way out', () => {
  holds(SKILL, [
    ['`finish` runs on every way out, the failed ones included', 'a lock left behind blocks the project for three hours'],
    ['Exit `3`', 'a refused start took no lock, so there is none to release']
  ]);
});

// --- the seams ----------------------------------------------------------------------------------------------------------------------------------------------

/** Every shell line of a text that runs `tool`. */
const callsOf = (text, tool) => text.split('\n').filter((line) => line.includes(`/${tool}"`));

test('words this skill did not choose never ride on a shell line', () => {
  holds(SKILL, [
    ['--note-file', 'the note comes from a file'],
    ['A note in words this file does not spell out goes through a file', 'an apostrophe breaks the line, and a `$(…)` runs'],
    ['Leave `--loops` out when that is `0`', 'the tool takes no 0, and the item has no loop to show']
  ]);
  assert.doesNotMatch(SKILL, /--note '<why>'/);
});

test('every call of the tool is one it accepts', () => {
  const accepted = new Map(
    [...USAGE.matchAll(/resolve\.mjs (\w+) (.*)/g)].map(([, name, rest]) => [name, [...rest.matchAll(/--[a-z]+(?:-[a-z]+)*/g)].map(([flag]) => flag)])
  );
  assert.deepEqual([...accepted.keys()], ['start', 'check', 'ask', 'set', 'finish']);
  const states = /--state <([^>]+)>/.exec(USAGE)[1].split('|');
  const called = new Set();
  for (const line of [...callsOf(SKILL, 'resolve.mjs'), ...callsOf(BRIEF, 'resolve.mjs')]) {
    const [, name, rest] = /\/resolve\.mjs" (\w+)(.*)/.exec(line);
    called.add(name);
    for (const [flag] of rest.matchAll(/--[a-z]+(?:-[a-z]+)*/g)) assert.ok(accepted.get(name)?.includes(flag), `${name} takes no ${flag}: ${line}`);
    for (const [, state] of rest.matchAll(/--state ([a-z-]+)/g)) assert.ok(states.includes(state), `no state ${state}: ${line}`);
  }
  assert.deepEqual([...called].sort(), ['ask', 'check', 'finish', 'set', 'start']);
});

test('the trigger it types is one execute reads', () => {
  const [trigger] = SKILL.match(/<id> --finish pr --base <target>.*/) ?? [];
  assert.ok(trigger, 'the trigger line');
  for (const flag of ['--finish pr', '--base', '--continue-from', '--fix-rounds', '--open-with-findings']) {
    assert.ok(trigger.includes(flag), `the trigger line lacks ${flag}`);
    assert.ok(EXECUTE.includes(flag), `execute does not know ${flag}`);
  }
  // Two phrases execute looks for word for word, in the words that come with the trigger.
  for (const phrase of ['Findings already seen:', 'Merge both copies of execute/<id>.']) {
    assert.ok(flat(SKILL).includes(phrase), `the skill never writes "${phrase}"`);
  }
  assert.ok(flat(CONTINUE).includes('Merge both copies of execute/<id>.'), 'continue-from.md does not say what that sentence allows');
});

test('the frontmatter is typed-only and sends a drain elsewhere', () => {
  const [, front] = /^---\n([\s\S]*?)\n---\n/.exec(SKILL);
  assert.match(front, /^disable-model-invocation: true$/m);
  assert.match(front, /^trigger: \/backlog-manager:backlog-resolve$/m);
  holds(front, [
    ['/backlog-manager:backlog-resolve --run <runId>', 'how it is started'],
    ['/backlog-orchestrate', 'where a drain is started']
  ]);
});
