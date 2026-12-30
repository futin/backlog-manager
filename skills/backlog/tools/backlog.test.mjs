import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as cli from './backlog.mjs'
import { BacklogError, SECTIONS, resolveRoot, slugify, init, parseFrontmatter, renderFrontmatter, nextId, readItem, listOpen, registerProject, unregisterProject, registryFile, linkedWorktreeInfo, registryRoot, startItem, stopItem, transcriptFiles, sumFreshTokens, sessionTokensSince, parseOriginRepo, isValidRepo, backlogItemFiles, pickPointsRefs, pickUnscored } from './backlog.mjs'
import { IMPORT_BODY_CAP } from './import-lib.mjs'

const SCRIPT = fileURLToPath(new URL('./backlog.mjs', import.meta.url))
const run = (cwd, ...args) => spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8', cwd })
// The same spawn with the child's environment named outright, for the two
// Task 11 cases that are ABOUT the environment (a session id and a config dir
// pointing at a fixture transcript). A sibling rather than an extra parameter
// on `run` so that every existing `run(dir, ...)` call site stays byte-
// identical — those tests care about the tool, not about what it inherits.
const runWithEnv = (cwd, env, ...args) => spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8', cwd, env })

// `run` spawns the real CLI as a child process, which inherits this process's
// env by default. Task 4 wires registerBestEffort into `init` and `new`, so
// without this, every CLI-driven test below (there are a dozen `new` calls)
// would upsert its own throwaway tmpdir into a developer's REAL
// ~/.backlog-manager/registry.json every time this suite runs — exactly the
// file this tool must not touch outside of real usage. One throwaway file for
// the whole test process keeps that write off the real registry. The
// registryFile test below still exercises BM_REGISTRY_FILE handling correctly
// on top of this default, since it saves and restores whatever value it finds.
const REGISTRY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-registry-test-'))
process.env.BM_REGISTRY_FILE = path.join(REGISTRY_DIR, 'registry.json')

// The same hazard again, for Task 11's token counting, and it only appears in
// one environment: run this suite from inside a Claude Code session and every
// fixture `stop --as groom` below would resolve the DEVELOPER'S LIVE
// TRANSCRIPT — `run` spawns the real CLI as a child that inherits this
// process's env, CLAUDE_CODE_SESSION_ID included — and bill real tokens into
// throwaway items, turning several round-trip assertions red for reasons that
// have nothing to do with the change. Deleting the session id is what makes
// the ambient case deterministic; pointing CLAUDE_CONFIG_DIR at an empty
// throwaway directory covers the same hazard from the other side, so even a
// child that somehow acquires a session id has no transcript to find. The two
// tests that WANT a transcript opt in explicitly by passing an env to
// `runWithEnv` above.
delete process.env.CLAUDE_CODE_SESSION_ID
const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-config-test-'))
process.env.CLAUDE_CONFIG_DIR = CONFIG_DIR

// Both folders are made when this file loads, so no case's own cleanup covers them, and a direct `node --test` of this file has no temp root to go with
// (#1052). The paths are constants because a case swaps `BM_REGISTRY_FILE`.
process.on('exit', () => {
  for (const dir of [REGISTRY_DIR, CONFIG_DIR]) fs.rmSync(dir, { recursive: true, force: true })
})

// Every later task (ids, board+show, move) reuses this: a fresh tmpdir that
// is already a git repo, plus the backlog/ path resolveRoot would compute
// for it. Nothing is exported from this file — later tests here call it
// directly.
//
// realpathSync matters on macOS: os.tmpdir() hands back a path through the
// /var -> /private/var symlink, but a child process's own process.cwd() (via
// getcwd(2)) reports the resolved physical path. Without this, any test that
// spawns the CLI and compares its output against a path built from the raw
// mkdtemp string fails on a string mismatch that has nothing to do with the
// tool's behavior.
function backlogFixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-')))
  spawnSync('git', ['-C', dir, 'init', '-q'], { encoding: 'utf8' })
  return { dir, backlog: path.join(dir, 'backlog') }
}

test('resolveRoot finds the repo root above the cwd and computes backlog/', () => {
  const { dir, backlog } = backlogFixture()
  const nested = path.join(dir, 'a', 'b')
  fs.mkdirSync(nested, { recursive: true })

  assert.deepEqual(resolveRoot(nested), { root: dir, backlog })
})

test('resolveRoot throws a code-2 BacklogError when no ancestor has a .git', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-no-git-')))

  assert.throws(() => resolveRoot(dir), (e) => e instanceof BacklogError && e.code === 2)
})

test('CLI root exits 2 with no .git ancestor and creates no directory', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-no-git-')))

  const out = run(dir, 'root')

  assert.equal(out.status, 2)
  assert.match(out.stderr, /\.git/)
  assert.equal(out.stdout, '')
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('CLI root prints the resolved backlog/ path and exits 0', () => {
  const { dir, backlog } = backlogFixture()
  const nested = path.join(dir, 'a', 'b')
  fs.mkdirSync(nested, { recursive: true })

  const out = run(nested, 'root')

  assert.equal(out.status, 0)
  assert.equal(out.stdout, backlog + '\n')
})

test('slugify lowercases and dashes punctuation', () => {
  assert.equal(slugify('Deck Scroll Chains!'), 'deck-scroll-chains')
})

test('slugify collapses and trims surrounding whitespace', () => {
  assert.equal(slugify('  Trailing  spaces  '), 'trailing-spaces')
})

test('slugify strips diacritics via NFD normalization', () => {
  assert.equal(slugify('Émigré café'), 'emigre-cafe')
})

test('slugify collapses a run of dashes and spaces to one dash', () => {
  assert.equal(slugify('a --- b'), 'a-b')
})

test('slugify refuses a title with no [a-z0-9] characters left', () => {
  assert.throws(() => slugify('#$%'), (e) => e instanceof BacklogError && e.code === 1)
})

test('init creates all nine leaf directories plus a non-empty README', () => {
  const { backlog } = backlogFixture()

  const created = init(backlog)

  assert.equal(created.length, 10)
  for (const rel of [
    'bugs/open',
    'bugs/done',
    'ideas/open',
    'ideas/done',
    'tasks/open',
    'tasks/done',
    'refactors/open',
    'refactors/done',
    'out-of-scope',
  ]) {
    assert.equal(fs.statSync(path.join(backlog, rel)).isDirectory(), true)
  }
  assert.ok(fs.readFileSync(path.join(backlog, 'README.md'), 'utf8').length > 0)
})

test('init run twice creates nothing new and never truncates a hand-edited README', () => {
  const { backlog } = backlogFixture()
  init(backlog)
  const readmePath = path.join(backlog, 'README.md')
  const handEdited = '# Hand-edited\n\nDo not overwrite me.\n'
  fs.writeFileSync(readmePath, handEdited)

  const second = init(backlog)

  assert.deepEqual(second, [])
  assert.equal(fs.readFileSync(readmePath, 'utf8'), handEdited)
})

// --- nextId ---------------------------------------------------------------

test('nextId returns 1 for a section with no items yet (store not even initialized)', () => {
  const { backlog } = backlogFixture()

  assert.equal(nextId(backlog, 'bugs'), 1)
})

test('nextId returns max+1 across open/ and done/, preserving the gap', () => {
  const { backlog } = backlogFixture()
  fs.mkdirSync(path.join(backlog, 'bugs', 'open'), { recursive: true })
  fs.mkdirSync(path.join(backlog, 'bugs', 'done'), { recursive: true })
  fs.writeFileSync(path.join(backlog, 'bugs', 'open', 'bug-1-a.md'), '')
  fs.writeFileSync(path.join(backlog, 'bugs', 'done', 'bug-3-b.md'), '')

  assert.equal(nextId(backlog, 'bugs'), 4)
})

test('nextId for out-of-scope counts only oos- ids, ignoring rejected items kept under their original prefix', () => {
  const { backlog } = backlogFixture()
  fs.mkdirSync(path.join(backlog, 'out-of-scope'), { recursive: true })
  fs.writeFileSync(path.join(backlog, 'out-of-scope', 'bug-7-x.md'), '')
  fs.writeFileSync(path.join(backlog, 'out-of-scope', 'oos-2-y.md'), '')

  assert.equal(nextId(backlog, 'out-of-scope'), 3)
})

// Complement of the case above: a bug-2 rejected into out-of-scope/ keeps
// its original id (see moveItem), so nextId('bugs') must count it too, or a
// freshly captured bug would reuse the rejected item's id.
test('nextId for bugs counts a bug rejected into out-of-scope/, not just open/ and done/', () => {
  const { backlog } = backlogFixture()
  fs.mkdirSync(path.join(backlog, 'bugs', 'open'), { recursive: true })
  fs.mkdirSync(path.join(backlog, 'out-of-scope'), { recursive: true })
  fs.writeFileSync(path.join(backlog, 'bugs', 'open', 'bug-1-first-bug.md'), '')
  fs.writeFileSync(path.join(backlog, 'out-of-scope', 'bug-2-second-bug.md'), '')

  assert.equal(nextId(backlog, 'bugs'), 3)
})

test('nextId for bugs ignores an idea rejected into out-of-scope/ — the prefix filter still discriminates', () => {
  const { backlog } = backlogFixture()
  fs.mkdirSync(path.join(backlog, 'bugs', 'open'), { recursive: true })
  fs.mkdirSync(path.join(backlog, 'out-of-scope'), { recursive: true })
  fs.writeFileSync(path.join(backlog, 'bugs', 'open', 'bug-1-first-bug.md'), '')
  fs.writeFileSync(path.join(backlog, 'out-of-scope', 'idea-9-rejected-idea.md'), '')

  assert.equal(nextId(backlog, 'bugs'), 2)
})

test('nextId throws a code-1 BacklogError for an unknown section', () => {
  const { backlog } = backlogFixture()

  assert.throws(() => nextId(backlog, 'nope'), (e) => e instanceof BacklogError && e.code === 1)
})

// --- CLI new ----------------------------------------------------------------

test('CLI new on an empty store prints the path to write and writes nothing', () => {
  const { dir } = backlogFixture()

  const out = run(dir, 'new', 'bugs', 'Deck Scroll Chains!')

  assert.equal(out.status, 0)
  const path1 = out.stdout.split('\n')[0]
  assert.match(path1, /backlog\/bugs\/open\/bug-1-deck-scroll-chains\.md$/)
  assert.equal(fs.existsSync(path1), false)
})

test('CLI new stdout carries exactly id/title/created, no from, no tags', () => {
  const { dir } = backlogFixture()

  const out = run(dir, 'new', 'bugs', 'Deck Scroll Chains!')
  const lines = out.stdout.split('\n')

  // The created line's own date, pulled straight from CLI output: must match
  // the YYYY-MM-DD shape and equal today's date computed the same way here,
  // rather than a hardcoded date that will rot.
  const createdMatch = lines[4].match(/^created: (\d{4}-\d{2}-\d{2})$/)
  assert.ok(createdMatch, `expected a created: line, got ${JSON.stringify(lines[4])}`)
  assert.equal(createdMatch[1], new Date().toISOString().slice(0, 10))

  assert.deepEqual(lines.slice(1, -1), [
    '---',
    'id: bug-1',
    'title: Deck Scroll Chains!',
    lines[4],
    '---',
  ])
})

test('CLI new run twice on the same section allocates sequential ids without writing files', () => {
  const { dir } = backlogFixture()

  const out1 = run(dir, 'new', 'bugs', 'Same Title')
  assert.equal(out1.status, 0)
  const path1 = out1.stdout.split('\n')[0]
  assert.match(path1, /bug-1-same-title\.md$/)
  assert.equal(fs.existsSync(path1), false)

  // Simulate the skill completing the write, as real usage would — nextId
  // must see this file on disk to hand out bug-2 on the next call.
  fs.mkdirSync(path.dirname(path1), { recursive: true })
  fs.writeFileSync(path1, out1.stdout.split('\n').slice(1).join('\n'))

  const out2 = run(dir, 'new', 'bugs', 'Same Title')
  assert.equal(out2.status, 0)
  const path2 = out2.stdout.split('\n')[0]
  assert.match(path2, /bug-2-same-title\.md$/)
  assert.notEqual(path1, path2)
})

test('CLI new --from carries the from: key in stdout', () => {
  const { dir } = backlogFixture()

  const out = run(dir, 'new', 'tasks', 'Panel minimise', '--from', 'idea-3')

  assert.equal(out.status, 0)
  assert.match(out.stdout, /^from: idea-3$/m)
})

test('CLI new with no section exits 1 and names the four sections in usage', () => {
  const { dir } = backlogFixture()

  const out = run(dir, 'new')

  assert.equal(out.status, 1)
  for (const name of ['bugs', 'ideas', 'tasks', 'out-of-scope']) {
    assert.match(out.stderr, new RegExp(name))
  }
})

// A newline in a value does not make one long frontmatter line — it makes
// EXTRA lines, so a title can inject `status:` and parseFrontmatter refuses
// the file it lands in forever after. Refused, not stripped: the truncated
// title would be a different item under a name nobody chose.
test('CLI new refuses a title carrying a newline, names the offending title, and prints nothing', () => {
  const { dir } = backlogFixture()

  const out = run(dir, 'new', 'bugs', 'Injected\nstatus: open')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /title must not contain a newline/)
  assert.match(out.stderr, /status: open/)
  assert.equal(out.stdout, '')
})

test('CLI new refuses a --from carrying a newline, names the offending value, and prints nothing', () => {
  const { dir } = backlogFixture()

  const out = run(dir, 'new', 'tasks', 'Panel minimise', '--from', 'idea-3\nid: bug-1')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /from must not contain a newline/)
  assert.match(out.stderr, /id: bug-1/)
  assert.equal(out.stdout, '')
})

// --- parseFrontmatter / renderFrontmatter ------------------------------------

test('parseFrontmatter splits tags on commas into trimmed strings', () => {
  const doc = '---\nid: bug-1\ntags: guides, mobile\n---\nbody\n'

  const { data } = parseFrontmatter(doc)

  assert.deepEqual(data.tags, ['guides', 'mobile'])
})

test('parseFrontmatter defaults tags to an empty array when there is no tags line', () => {
  const doc = '---\nid: bug-1\ntitle: Something\n---\nbody\n'

  const { data } = parseFrontmatter(doc)

  assert.deepEqual(data.tags, [])
})

test('parseFrontmatter refuses a status: key because the directory is the state', () => {
  const doc = '---\nid: bug-1\nstatus: open\n---\nbody\n'

  assert.throws(() => parseFrontmatter(doc), (e) => e instanceof BacklogError && e.code === 1)
})

test('parseFrontmatter preserves an unknown key verbatim', () => {
  const doc = '---\nid: bug-1\nowner: me\n---\nbody\n'

  const { data } = parseFrontmatter(doc)

  assert.equal(data.owner, 'me')
})

// The value `start` writes contains colons, and the split is on the FIRST one.
// Asserted rather than reasoned about, because the whole in-progress timer
// rests on this one line surviving a parse/render cycle intact.
test('parseFrontmatter keeps a timestamped started value whole, colons included', () => {
  const doc = '---\nid: bug-1\nstarted: 2026-08-28T14:03:07Z\n---\nbody\n'

  const { data } = parseFrontmatter(doc)

  assert.equal(data.started, '2026-08-28T14:03:07Z')
  assert.match(renderFrontmatter(data), /^started: 2026-08-28T14:03:07Z$/m)
})

test('renderFrontmatter round-trips through parseFrontmatter', () => {
  const doc = '---\nid: bug-1\ntitle: Something\ncreated: 2026-08-23\ntags: guides, mobile\nowner: me\n---\nbody\n'
  const { data } = parseFrontmatter(doc)

  const rendered = renderFrontmatter(data)
  const reparsed = parseFrontmatter(`${rendered}\nbody\n`)

  assert.deepEqual(reparsed.data, data)
})

test('parseFrontmatter throws a code-1 BacklogError when there is no opening --- fence at all', () => {
  const doc = 'just some text\nno frontmatter here\n'

  assert.throws(() => parseFrontmatter(doc), (e) => e instanceof BacklogError && e.code === 1)
})

// Distinct from the case above: this doc DOES open with `---`, it just never
// closes. A skill writing an item file could plausibly produce this (a
// truncated write), and the alternative to guarding it is silently walking
// into the body treating prose lines as key: value pairs.
test('parseFrontmatter throws a code-1 BacklogError when the opening --- fence is never closed', () => {
  const doc = '---\nid: bug-1\ntitle: Something\n'

  assert.throws(() => parseFrontmatter(doc), (e) => e instanceof BacklogError && e.code === 1)
})

// --- board / show -----------------------------------------------------------

// Writes one item file directly (bypassing CLI `new`, which only ever prints
// what a caller should write) and returns its absolute path, so callers can
// assert against the exact path instead of re-deriving a slug by hand.
function writeItem(backlog, rel, id, title, created = new Date().toISOString().slice(0, 10)) {
  const filePath = path.join(backlog, rel, `${id}-${slugify(title)}.md`)
  fs.writeFileSync(filePath, renderFrontmatter({ id, title, created }) + '\n')
  return filePath
}

// Shared by every board/show test below: one open bug, one done bug, one
// out-of-scope item — enough to prove "board shows only the open one" and
// "show resolves an id no matter which of the three it lives in."
function boardFixture() {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const openBugPath = writeItem(backlog, 'bugs/open', 'bug-7', 'Deck scroll chains out of the phone overlay')
  const doneBugPath = writeItem(backlog, 'bugs/done', 'bug-3', 'Old bug already fixed')
  const oosPath = writeItem(backlog, 'out-of-scope', 'oos-2', 'Considered and declined')
  return { dir, backlog, openBugPath, doneBugPath, oosPath }
}

test('CLI board names the open bug and omits the done bug and the oos item', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'board')

  assert.equal(out.status, 0)
  assert.match(out.stdout, /bug-7/)
  assert.doesNotMatch(out.stdout, /bug-3/)
  assert.doesNotMatch(out.stdout, /oos-2/)
})

test('CLI board prints every section header, including a zero-item one', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'board')

  assert.match(out.stdout, /^bugs \(1 open\)$/m)
  assert.match(out.stdout, /^tasks \(0 open\)$/m)
})

test('CLI board --section prints only the requested section', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'board', '--section', 'bugs')

  assert.equal(out.status, 0)
  assert.match(out.stdout, /bugs/)
  assert.doesNotMatch(out.stdout, /ideas/)
  assert.doesNotMatch(out.stdout, /tasks/)
})

test('CLI board --json prints a parseable array of items with all seven fields', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'board', '--json')

  assert.equal(out.status, 0)
  const items = JSON.parse(out.stdout)
  assert.equal(items.length, 1)
  for (const key of ['id', 'section', 'title', 'created', 'ageDays', 'started', 'path']) {
    assert.ok(key in items[0], `missing key ${key}`)
  }
})

test('board --json computes ageDays as whole days since created', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  writeItem(backlog, 'bugs/open', 'bug-1', 'Seven days old', sevenDaysAgo)

  const out = run(dir, 'board', '--json')

  const items = JSON.parse(out.stdout)
  assert.equal(items[0].ageDays, 7)
})

test('board --json gives an item created today an ageDays of 0', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  writeItem(backlog, 'bugs/open', 'bug-1', 'Brand new')

  const out = run(dir, 'board', '--json')

  const items = JSON.parse(out.stdout)
  assert.equal(items[0].ageDays, 0)
})

test('CLI board exits 3 and names init when there is no backlog/ store yet', () => {
  const { dir } = backlogFixture()

  const out = run(dir, 'board')

  assert.equal(out.status, 3)
  assert.match(out.stderr, /init/)
})

test('CLI board exits 2 before the store check when there is no .git ancestor', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-no-git-')))

  const out = run(dir, 'board')

  assert.equal(out.status, 2)
  assert.match(out.stderr, /\.git/)
})

test('CLI show prints the absolute path then the frontmatter for an open item', () => {
  const { dir, openBugPath } = boardFixture()

  const out = run(dir, 'show', 'bug-7')

  assert.equal(out.status, 0)
  const lines = out.stdout.split('\n')
  assert.equal(lines[0], openBugPath)
  assert.match(out.stdout, /title:/)
})

test('CLI show resolves an id that lives in done/', () => {
  const { dir, doneBugPath } = boardFixture()

  const out = run(dir, 'show', 'bug-3')

  assert.equal(out.status, 0)
  assert.equal(out.stdout.split('\n')[0], doneBugPath)
})

test('CLI show resolves an id that lives in out-of-scope/', () => {
  const { dir, oosPath } = boardFixture()

  const out = run(dir, 'show', 'oos-2')

  assert.equal(out.status, 0)
  assert.equal(out.stdout.split('\n')[0], oosPath)
})

test('CLI show exits 1 and names the id when it does not exist', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'show', 'bug-99')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug-99/)
})

// A bare prefix used to resolve: the id was split on `-` and only its first
// segment checked, so `bug` matched `bug-` against the whole directory and
// came back with whatever readdirSync listed first. Refused now, with the
// shape as the suggestion — `bug` is the likely typo for `bug-1`.
test('CLI show bug refuses the bare prefix, suggesting bug-1', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'show', 'bug')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug is a section prefix, not an id/)
  assert.match(out.stderr, /bug-1/)
  assert.equal(out.stdout, '')
})

// The other half of the same defect: any id that is a proper prefix of a
// real filename used to resolve, because the scan matched on `${id}-`. So
// `bug-7-deck` silently answered as bug-7 — a partial name is not an id, and
// the tool must not guess which item it meant.
test('CLI show refuses a partial filename as an id, though it would prefix-match a real file', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'show', 'bug-7-deck')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /not an id: bug-7-deck/)
  assert.equal(out.stdout, '')
})

test('listOpen sorts by the fixed section order, then by numeric id ascending', () => {
  const { backlog } = backlogFixture()
  init(backlog)
  writeItem(backlog, 'ideas/open', 'idea-5', 'Backlog dashboard tab')
  writeItem(backlog, 'ideas/open', 'idea-3', 'Per-turn token usage')
  writeItem(backlog, 'bugs/open', 'bug-7', 'Deck scroll chains out of the phone overlay')

  const items = listOpen(backlog)

  assert.deepEqual(items.map((item) => item.id), ['bug-7', 'idea-3', 'idea-5'])
})

test('readItem reports state from the directory an item lives in: open, done, or terminal', () => {
  const { backlog } = boardFixture()

  assert.equal(readItem(backlog, 'bug-7').state, 'open')
  assert.equal(readItem(backlog, 'bug-3').state, 'done')
  assert.equal(readItem(backlog, 'oos-2').state, 'terminal')
})

// A malformed item (unclosed frontmatter fence) must not blind `board` to
// the rest of what's open: it should still print the well-formed items,
// name the broken file's own absolute path on stderr, and exit 1.
test('CLI board exits 1, names the malformed item file, and still prints the well-formed ones', () => {
  const { dir, backlog } = boardFixture()
  const brokenPath = path.join(backlog, 'bugs', 'open', 'bug-9-broken-fence.md')
  fs.writeFileSync(brokenPath, '---\nid: bug-9\ntitle: Missing its closing fence\ncreated: 2026-08-01\n')

  const out = run(dir, 'board')

  assert.equal(out.status, 1)
  assert.ok(out.stderr.includes(brokenPath), `expected stderr to name ${brokenPath}, got ${JSON.stringify(out.stderr)}`)
  assert.match(out.stdout, /bug-7/)
})

// Same tolerance under --json: the machine-readable output must still parse,
// carrying the items that were readable, with the failure on stderr only.
// A problem written into stdout would break every caller doing JSON.parse.
test('CLI board --json still emits parseable JSON for the readable items when one is malformed', () => {
  const { dir, backlog } = boardFixture()
  const brokenPath = path.join(backlog, 'bugs', 'open', 'bug-9-broken-fence.md')
  fs.writeFileSync(brokenPath, '---\nid: bug-9\ntitle: Missing its closing fence\ncreated: 2026-08-01\n')

  const out = run(dir, 'board', '--json')

  assert.equal(out.status, 1)
  const items = JSON.parse(out.stdout)
  assert.deepEqual(items.map((item) => item.id), ['bug-7'])
  assert.ok(out.stderr.includes(brokenPath), `expected stderr to name ${brokenPath}, got ${JSON.stringify(out.stderr)}`)
})

// Two branches can each mint bug-7 — nextId is max+1 per working tree — and
// the merge is clean because the filenames differ. Nothing can prevent that
// here, so board must at least refuse to hide it: every command resolves the
// FIRST match, which leaves the other file unreachable while board would
// otherwise print its twin twice and exit 0. Reported through the same
// problems channel a malformed item uses, so there is one way this tool says
// the store is broken.
test('CLI board reports a duplicated open id on stderr, exits 1, prints it once, and still prints the rest', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const oneBranch = writeItem(backlog, 'bugs/open', 'bug-7', 'Minted on one branch')
  const otherBranch = writeItem(backlog, 'bugs/open', 'bug-7', 'Minted on the other branch')
  writeItem(backlog, 'ideas/open', 'idea-1', 'Still perfectly readable')

  const out = run(dir, 'board')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /duplicate id bug-7/)
  assert.ok(
    out.stderr.includes(oneBranch) && out.stderr.includes(otherBranch),
    `expected stderr to name both bug-7 files, got ${JSON.stringify(out.stderr)}`,
  )
  assert.match(out.stdout, /idea-1/)
  assert.equal(out.stdout.match(/bug-7/g).length, 1)
})

// --- move --------------------------------------------------------------

test('CLI move bug-7 done moves an open bug into bugs/done/, prints the new path, and removes the old file', () => {
  const { dir, backlog, openBugPath } = boardFixture()

  const out = run(dir, 'move', 'bug-7', 'done')

  assert.equal(out.status, 0)
  const newPath = path.join(backlog, 'bugs', 'done', path.basename(openBugPath))
  assert.equal(out.stdout, newPath + '\n')
  assert.equal(fs.existsSync(newPath), true)
  assert.equal(fs.existsSync(openBugPath), false)
})

test('CLI move bug-7 done preserves the file content byte-for-byte', () => {
  const { dir, backlog, openBugPath } = boardFixture()
  const before = fs.readFileSync(openBugPath)

  const out = run(dir, 'move', 'bug-7', 'done')

  assert.equal(out.status, 0)
  const newPath = path.join(backlog, 'bugs', 'done', path.basename(openBugPath))
  assert.ok(before.equals(fs.readFileSync(newPath)))
})

test('CLI move bug-7 out-of-scope keeps the bug-7 id and filename unchanged — no oos- rename', () => {
  const { dir, backlog, openBugPath } = boardFixture()
  const filename = path.basename(openBugPath)

  const out = run(dir, 'move', 'bug-7', 'out-of-scope')

  assert.equal(out.status, 0)
  const newPath = path.join(backlog, 'out-of-scope', filename)
  assert.equal(out.stdout, newPath + '\n')
  assert.equal(fs.existsSync(newPath), true)
  assert.equal(fs.existsSync(openBugPath), false)
})

test('CLI move idea-5 out-of-scope succeeds — rejection is available from any section', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const ideaPath = writeItem(backlog, 'ideas/open', 'idea-5', 'Backlog dashboard tab')

  const out = run(dir, 'move', 'idea-5', 'out-of-scope')

  assert.equal(out.status, 0)
  const newPath = path.join(backlog, 'out-of-scope', path.basename(ideaPath))
  assert.equal(out.stdout, newPath + '\n')
  assert.equal(fs.existsSync(newPath), true)
})

test('CLI move task-2 done twice: the second call refuses because it is already done, leaving the file untouched', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const taskPath = writeItem(backlog, 'tasks/open', 'task-2', 'Some task')

  const first = run(dir, 'move', 'task-2', 'done')
  assert.equal(first.status, 0)
  const donePath = path.join(backlog, 'tasks', 'done', path.basename(taskPath))
  const before = fs.readFileSync(donePath)

  const second = run(dir, 'move', 'task-2', 'done')

  assert.equal(second.status, 1)
  assert.match(second.stderr, /already done/)
  assert.ok(before.equals(fs.readFileSync(donePath)))
})

test('CLI move oos-2 done refuses because out-of-scope is terminal, leaving the file untouched', () => {
  const { dir, oosPath } = boardFixture()
  const before = fs.readFileSync(oosPath)

  const out = run(dir, 'move', 'oos-2', 'done')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /terminal/)
  assert.ok(before.equals(fs.readFileSync(oosPath)))
})

test('CLI move bug-99 done exits 1 and names the unknown id', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'move', 'bug-99', 'done')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug-99/)
})

// The same bare-prefix guard as `show bug` above, on the write path — where
// it did real damage: `move bug done` archived bug-1, an item the caller
// never named.
test('CLI move bug done refuses the bare prefix and leaves the open bug where it was', () => {
  const { dir, openBugPath } = boardFixture()

  const out = run(dir, 'move', 'bug', 'done')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug is a section prefix, not an id/)
  assert.match(out.stderr, /bug-1/)
  assert.equal(fs.existsSync(openBugPath), true)
})

// renameSync overwrites its destination without a word, so this move used to
// destroy the done/ item — including the `## Outcome` recording how the work
// was verified. Both files must come out of the refusal byte-identical: a
// refusal that still truncates the victim is worse than the bug it replaced.
test('CLI move refuses when the destination filename is already taken, leaving both files byte-identical', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const openPath = writeItem(backlog, 'bugs/open', 'bug-7', 'Deck scroll chains')
  // What a clean merge of two branches that each minted bug-7 under the same
  // title looks like once one of them has been closed out.
  const donePath = path.join(backlog, 'bugs', 'done', path.basename(openPath))
  fs.writeFileSync(donePath, '---\nid: bug-7\ntitle: Deck scroll chains\ncreated: 2026-08-01\n---\n\n## Outcome\n\nnode --test: 66/66 green\n')
  const doneBefore = fs.readFileSync(donePath)
  const openBefore = fs.readFileSync(openPath)

  const out = run(dir, 'move', 'bug-7', 'done')

  assert.equal(out.status, 1)
  assert.ok(out.stderr.includes(donePath), `expected stderr to name ${donePath}, got ${JSON.stringify(out.stderr)}`)
  assert.ok(doneBefore.equals(fs.readFileSync(donePath)), 'the done/ item lost content')
  assert.ok(openBefore.equals(fs.readFileSync(openPath)), 'the open item lost content')
})

// The complement of "already done -> done is refused": done -> out-of-scope
// is permitted, because out-of-scope is reachable from any section and this
// command never touches the body. (The skill-level reject, which rewrites the
// body, is the one that must refuse a done item — see the design spec.)
test('CLI move bug-3 out-of-scope succeeds from done/, byte-for-byte', () => {
  const { dir, backlog, doneBugPath } = boardFixture()
  const before = fs.readFileSync(doneBugPath)

  const out = run(dir, 'move', 'bug-3', 'out-of-scope')

  assert.equal(out.status, 0)
  const newPath = path.join(backlog, 'out-of-scope', path.basename(doneBugPath))
  assert.equal(out.stdout, newPath + '\n')
  assert.equal(fs.existsSync(doneBugPath), false)
  assert.ok(before.equals(fs.readFileSync(newPath)))
})

// move resolves a location and renames; it never parses. That is deliberate —
// a broken frontmatter block must not stand between an item and getting
// closed out or rejected — so a malformed item moves like any other.
test('CLI move moves a malformed item without parsing it, byte-for-byte', () => {
  const { dir, backlog } = boardFixture()
  const brokenPath = path.join(backlog, 'bugs', 'open', 'bug-9-broken-fence.md')
  const broken = '---\nid: bug-9\ntitle: Missing its closing fence\ncreated: 2026-08-01\n'
  fs.writeFileSync(brokenPath, broken)

  const out = run(dir, 'move', 'bug-9', 'done')

  assert.equal(out.status, 0)
  const newPath = path.join(backlog, 'bugs', 'done', 'bug-9-broken-fence.md')
  assert.equal(out.stdout, newPath + '\n')
  assert.equal(fs.readFileSync(newPath, 'utf8'), broken)
  assert.equal(fs.existsSync(brokenPath), false)
})

test('CLI move bug-7 nowhere exits 1 with a usage line naming both valid destinations', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'move', 'bug-7', 'nowhere')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /done/)
  assert.match(out.stderr, /out-of-scope/)
})

test('CLI move bug-7 done recreates bugs/done/ when it was deleted from the store', () => {
  const { dir, backlog, openBugPath } = boardFixture()
  fs.rmSync(path.join(backlog, 'bugs', 'done'), { recursive: true })

  const out = run(dir, 'move', 'bug-7', 'done')

  assert.equal(out.status, 0)
  const newPath = path.join(backlog, 'bugs', 'done', path.basename(openBugPath))
  assert.equal(fs.statSync(path.join(backlog, 'bugs', 'done')).isDirectory(), true)
  assert.equal(fs.existsSync(newPath), true)
})

test('after CLI move bug-7 out-of-scope, CLI show bug-7 resolves to the new path', () => {
  const { dir, backlog, openBugPath } = boardFixture()
  const moveOut = run(dir, 'move', 'bug-7', 'out-of-scope')
  assert.equal(moveOut.status, 0)
  const newPath = path.join(backlog, 'out-of-scope', path.basename(openBugPath))

  const out = run(dir, 'show', 'bug-7')

  assert.equal(out.status, 0)
  assert.equal(out.stdout.split('\n')[0], newPath)
})

test('after CLI move bug-7 out-of-scope, CLI board no longer lists bug-7', () => {
  const { dir } = boardFixture()
  const moveOut = run(dir, 'move', 'bug-7', 'out-of-scope')
  assert.equal(moveOut.status, 0)

  const out = run(dir, 'board')

  assert.equal(out.status, 0)
  assert.doesNotMatch(out.stdout, /bug-7/)
})

// End-to-end regression for the nextId fix above: a unit test on nextId
// alone would not catch this, because the bug only shows up once new and
// move are chained through real files on disk exactly as a skill would.
// Before the fix, this reproduced with bug-2 handed out twice: new bugs
// 'First bug' -> bug-1, new bugs 'Second bug' -> bug-2, move bug-2
// out-of-scope, new bugs 'Third bug' -> bug-2 again (should be bug-3).
test('CLI new bugs allocates bug-3 after bug-2 is rejected into out-of-scope, not the freed-looking bug-2', () => {
  const { dir } = backlogFixture()

  const out1 = run(dir, 'new', 'bugs', 'First bug')
  assert.equal(out1.status, 0)
  const path1 = out1.stdout.split('\n')[0]
  fs.mkdirSync(path.dirname(path1), { recursive: true })
  fs.writeFileSync(path1, out1.stdout.split('\n').slice(1).join('\n'))

  const out2 = run(dir, 'new', 'bugs', 'Second bug')
  assert.equal(out2.status, 0)
  const path2 = out2.stdout.split('\n')[0]
  assert.match(path2, /bug-2-second-bug\.md$/)
  fs.writeFileSync(path2, out2.stdout.split('\n').slice(1).join('\n'))

  const moveOut = run(dir, 'move', 'bug-2', 'out-of-scope')
  assert.equal(moveOut.status, 0)

  const out3 = run(dir, 'new', 'bugs', 'Third bug')
  assert.equal(out3.status, 0)
  const path3 = out3.stdout.split('\n')[0]
  assert.match(path3, /bug-3-third-bug\.md$/)
})

// --- start / stop ------------------------------------------------------------
// `start` and `stop` are the only commands that rewrite an EXISTING item's
// content: `new` writes a file that did not exist, and `move` renames without
// ever opening one. So most of what follows is about what they must not
// disturb — the body, unknown keys, and every byte of a file they refuse to
// touch — rather than about the one line they add.

const TODAY = new Date().toISOString().slice(0, 10)

// writeItem's items have no body at all, which is exactly the case where a
// body-preserving bug hides. Anything asserting on the body uses this.
function writeItemWithBody(backlog, rel, id, title, body) {
  const filePath = path.join(backlog, rel, `${id}-${slugify(title)}.md`)
  fs.writeFileSync(filePath, `${renderFrontmatter({ id, title, created: '2026-01-02' })}\n${body}`)
  return filePath
}

// Second-precision UTC, `Z`-suffixed, no milliseconds. The shape is asserted
// rather than a literal value because the CLI runs in a child process with its
// own clock — what matters is that the line is a timestamp and not a bare date,
// since the card's minutes-and-hours label has nothing to read otherwise.
const STAMP_LINE = /^started: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m
// Same shape as STAMP_LINE, but for asserting against a parsed value (e.g.
// `parseFrontmatter(...).data.started`) rather than a raw frontmatter line.
const STAMP_LINE_VALUE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/

// #910: a CRLF item is a valid item. The time limit is the assertion on `show`: `frontmatterBlock` used to loop until it met a line equal to `---`, so a parser
// that accepts CRLF beside a block slicer that does not would spin for ever rather than fail.
const CRLF_BODY = '## Symptom\n\nIt breaks.\n\n## Cause\n\nunknown\n'
function crlfFixture() {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const file = writeItemWithBody(backlog, 'bugs/open', 'bug-1', 'Saved on Windows', CRLF_BODY)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n'))
  return { dir, file }
}
const runBounded = (cwd, ...args) => spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8', cwd, timeout: 20_000 })

test('CLI show on a CRLF item prints its frontmatter and ends', () => {
  const { dir, file } = crlfFixture()

  const out = runBounded(dir, 'show', 'bug-1')

  assert.equal(out.error, undefined)
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stdout, `${file}\n---\nid: bug-1\ntitle: Saved on Windows\ncreated: 2026-01-02\n---\n`)
})

test('CLI start and stop on a CRLF item exit 0 and leave an LF file with the same body', () => {
  const { dir, file } = crlfFixture()

  const started = runBounded(dir, 'start', 'bug-1')
  assert.equal(started.status, 0, started.stderr)
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(!text.includes('\r'), 'start left a carriage return behind')
  assert.match(text, STAMP_LINE)
  assert.equal(parseFrontmatter(text).body, CRLF_BODY)

  // Back to CRLF, as an editor would save it over the tool's own write, so `stop` meets one too.
  fs.writeFileSync(file, text.replace(/\n/g, '\r\n'))
  const stopped = runBounded(dir, 'stop', 'bug-1')
  assert.equal(stopped.status, 0, stopped.stderr)
  const after = fs.readFileSync(file, 'utf8')
  assert.ok(!after.includes('\r'), 'stop left a carriage return behind')
  assert.doesNotMatch(after, STAMP_LINE)
  assert.equal(parseFrontmatter(after).body, CRLF_BODY)
})

test('CLI start bug-7 adds a started: line stamped to the second in UTC and prints the item path', () => {
  const { dir, openBugPath } = boardFixture()

  const out = run(dir, 'start', 'bug-7')

  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stdout.split('\n')[0], openBugPath)
  const text = fs.readFileSync(openBugPath, 'utf8')
  assert.match(text, STAMP_LINE)
  // The date the CLI ran is still in there — the timestamp is a refinement of
  // the old value, not a different fact.
  assert.match(text, new RegExp(`^started: ${TODAY}T`, 'm'))
})

// The injected stamp is what the tool writes, verbatim: `startItem`'s third
// parameter is the seam every caller-supplied time goes through, and a test
// that only ever checks a regex cannot tell a passthrough from a re-derivation.
test('startItem writes the stamp it is handed, unchanged', () => {
  const { backlog, openBugPath } = boardFixture()

  startItem(backlog, 'bug-7', '2026-08-28T14:03:07Z')

  assert.match(fs.readFileSync(openBugPath, 'utf8'), /^started: 2026-08-28T14:03:07Z$/m)
})

// Every file stamped before `start` wrote a time carries a bare date, and
// nothing rewrites an existing item's frontmatter — so both shapes are on disk
// permanently. The refusal must name whichever one it found, or a re-run
// silently moves the value forward and erases the age the value exists to carry.
test('CLI start refuses an item already started with a legacy date-only value, naming that value', () => {
  const { dir, openBugPath } = boardFixture()
  const { data, body } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  fs.writeFileSync(openBugPath, `${renderFrontmatter({ ...data, started: '2026-08-26' })}\n${body}`)
  const before = fs.readFileSync(openBugPath, 'utf8')

  const out = run(dir, 'start', 'bug-7')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug-7 is already in progress/)
  assert.match(out.stderr, /2026-08-26/)
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

test('CLI start leaves the body byte-for-byte identical, fences and blank lines included', () => {
  const { dir, backlog } = boardFixture()
  const body = '\n## Cause\n\nThe cache never invalidates.\n\n```js\nconst a = 1\n```\n\n\n## Fix\n\nunknown\n'
  const itemPath = writeItemWithBody(backlog, 'tasks/open', 'task-4', 'Rework the cache', body)

  const out = run(dir, 'start', 'task-4')

  assert.equal(out.status, 0, out.stderr)
  const text = fs.readFileSync(itemPath, 'utf8')
  assert.equal(text.slice(text.indexOf('---', 3) + 4), body)
})

test('CLI start preserves an unknown frontmatter key such as from:', () => {
  const { dir, backlog } = boardFixture()
  const itemPath = path.join(backlog, 'tasks/open', 'task-4-promoted.md')
  fs.writeFileSync(itemPath, `${renderFrontmatter({ id: 'task-4', title: 'Promoted', created: '2026-01-02', from: 'idea-9' })}\n`)

  const out = run(dir, 'start', 'task-4')

  assert.equal(out.status, 0, out.stderr)
  assert.match(fs.readFileSync(itemPath, 'utf8'), /^from: idea-9$/m)
})

test('CLI start bug-7 twice refuses, names the date already there, and leaves the file untouched', () => {
  const { dir, openBugPath } = boardFixture()
  assert.equal(run(dir, 'start', 'bug-7').status, 0)
  const before = fs.readFileSync(openBugPath, 'utf8')

  const out = run(dir, 'start', 'bug-7')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug-7 is already in progress/)
  assert.match(out.stderr, new RegExp(TODAY))
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

test('CLI start bug-3 refuses because a done item has nothing left to start', () => {
  const { dir, doneBugPath } = boardFixture()
  const before = fs.readFileSync(doneBugPath, 'utf8')

  const out = run(dir, 'start', 'bug-3')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug-3 is done/)
  assert.equal(fs.readFileSync(doneBugPath, 'utf8'), before)
})

test('CLI start oos-2 refuses because out-of-scope is terminal', () => {
  const { dir, oosPath } = boardFixture()
  const before = fs.readFileSync(oosPath, 'utf8')

  const out = run(dir, 'start', 'oos-2')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /oos-2 is out of scope/)
  assert.equal(fs.readFileSync(oosPath, 'utf8'), before)
})

// Grooming an idea — promoting it to a task, or rejecting it outright — is
// itself the active work a started: marker exists to describe, so start no
// longer refuses ideas. backlog-groom is the skill that now owns the
// marker's whole lifecycle on an idea: start on the way in, stop on the way
// out (its own refusal is unaffected — this only removes start's).
test('CLI start idea-5 succeeds, because grooming an idea is the active work the marker describes', () => {
  const { dir, backlog } = boardFixture()
  // A real body — fence and blank lines included, same shape as the
  // byte-for-byte precedent above for a task — so the round-trip assertion
  // below has something to actually corrupt if start ever touched the body.
  const body = '\n## Notes\n\nWorth spiking once the API settles.\n\n```js\nconst rows = fetchRows()\n```\n\n\nSee also idea-2.\n'
  const ideaPath = writeItemWithBody(backlog, 'ideas/open', 'idea-5', 'Maybe a graph view', body)

  const out = run(dir, 'start', 'idea-5')

  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stdout.split('\n')[0], ideaPath)
  const text = fs.readFileSync(ideaPath, 'utf8')
  assert.match(text, STAMP_LINE)
  assert.equal(parseFrontmatter(text).body, body)
})

test('CLI start bug-99 exits 1 and names the unknown id', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'start', 'bug-99')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /unknown id: bug-99/)
})

test('CLI start with no id exits 1 and prints a usage line naming both verbs, each flag on its own line only', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'start')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /usage: backlog\.mjs start <id>/)
  // `--as` is start's own flag and `--abandon` is stop's own flag: stop reads
  // phase off the file instead of taking it as a flag (see the "phase"
  // section below), and start has no dead marker to walk away from, so
  // neither line should suggest the other verb takes its flag. Asserted
  // line-by-line rather than with one regex so a future edit that moved a
  // flag onto the wrong line fails clearly instead of just failing to match
  // at all.
  const lines = out.stderr.trim().split('\n')
  assert.match(lines[0], /^usage: backlog\.mjs start <id> \[--as groom\|execute\] \[--next "<ids>"\]$/)
  assert.match(lines[1], /^\s*backlog\.mjs stop <id> \[--abandon\] \[--keep-started\] \[--why <file>\] \[--branch <name>\] \[--uncommitted\]$/)
  assert.doesNotMatch(lines[0], /--abandon/)
  assert.doesNotMatch(lines[1], /--as/)
})

test('CLI start exits 3 and names init when there is no backlog/ store yet', () => {
  const { dir } = backlogFixture()

  const out = run(dir, 'start', 'bug-1')

  assert.equal(out.status, 3)
  assert.match(out.stderr, /init/)
})

// Pre-dates the updated: stamp, back when stop really did restore the whole
// file byte-for-byte: start and stop were the only two writes, and stop's
// write undid start's. That is no longer literally true — writeItemFile now
// stamps `updated:` on every write it makes, stop's included, so the second
// write does not undo the first one's effect on that one line; it only ever
// refreshes it. What still holds, and is what this asserts now: the body is
// untouched, `started` is gone again, and every OTHER key is back to
// exactly what it was — `updated` is the one line allowed, and expected, to
// differ from `before`.
test('CLI stop bug-7 removes the started: line, leaving the body and every other key as they were', () => {
  const { dir, openBugPath } = boardFixture()
  const beforeText = fs.readFileSync(openBugPath, 'utf8')
  const before = parseFrontmatter(beforeText)
  assert.equal(run(dir, 'start', 'bug-7').status, 0)
  assert.notEqual(fs.readFileSync(openBugPath, 'utf8'), beforeText)

  const out = run(dir, 'stop', 'bug-7')

  assert.equal(out.status, 0, out.stderr)
  const after = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(after.body, before.body)
  assert.equal('started' in after.data, false)
  const { updated, ...afterRest } = after.data
  assert.deepEqual(afterRest, before.data)
  assert.match(updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
})

// stop's job is clearing a marker, and it must not learn to care which of the
// two shapes it is clearing — a legacy date-only value on an item someone
// abandoned is precisely a marker worth being able to remove. Same
// updated:-is-the-one-exception adjustment as the test above.
test('CLI stop bug-7 removes a legacy date-only started: line as readily as a timestamp', () => {
  const { dir, openBugPath } = boardFixture()
  const before = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  fs.writeFileSync(openBugPath, `${renderFrontmatter({ ...before.data, started: '2026-08-26' })}\n${before.body}`)

  const out = run(dir, 'stop', 'bug-7')

  assert.equal(out.status, 0, out.stderr)
  const after = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(after.body, before.body)
  assert.equal('started' in after.data, false)
  const { updated, ...afterRest } = after.data
  assert.deepEqual(afterRest, before.data)
  assert.match(updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
})

test('CLI stop bug-7 refuses when the item was never started, leaving the file untouched', () => {
  const { dir, openBugPath } = boardFixture()
  const before = fs.readFileSync(openBugPath, 'utf8')

  const out = run(dir, 'stop', 'bug-7')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug-7 is not in progress/)
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

// The whole point of keeping `started` out of move's way: an archived item
// keeps the moment it was picked up, so "started 01-02, done today" survives in
// the file. move never reads content, so this is really a test that start
// wrote something move can carry.
test('CLI move bug-7 done after a start keeps the started: line in the archived file', () => {
  const { dir, backlog, openBugPath } = boardFixture()
  assert.equal(run(dir, 'start', 'bug-7').status, 0)

  const out = run(dir, 'move', 'bug-7', 'done')

  assert.equal(out.status, 0, out.stderr)
  const movedPath = path.join(backlog, 'bugs/done', path.basename(openBugPath))
  assert.match(fs.readFileSync(movedPath, 'utf8'), STAMP_LINE)
})

test('CLI board marks a started item with the » column', () => {
  const { dir } = boardFixture()
  assert.equal(run(dir, 'start', 'bug-7').status, 0)

  const out = run(dir, 'board')

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /»\s*Deck scroll chains/)
})

// The column is conditional so that a board with no work in progress prints
// exactly the bytes it printed before this feature existed — the `backlog`
// skill shows this output to a human, and every unstarted board is the
// common case.
test('CLI board with nothing started prints no » column at all', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'board')

  assert.equal(out.status, 0, out.stderr)
  assert.doesNotMatch(out.stdout, /»/)
})

test('CLI board --json carries started, empty for an item nobody has started', () => {
  const { dir, backlog } = boardFixture()
  writeItem(backlog, 'tasks/open', 'task-4', 'Untouched task')
  assert.equal(run(dir, 'start', 'bug-7').status, 0)

  const out = run(dir, 'board', '--json')

  assert.equal(out.status, 0, out.stderr)
  const items = JSON.parse(out.stdout)
  // Verbatim, timestamp and all: consumers age this value themselves (the
  // board's own card reads it down to the minute), so anything truncated here
  // is information they cannot get back.
  assert.match(items.find((i) => i.id === 'bug-7').started, new RegExp(`^${TODAY}T\\d{2}:\\d{2}:\\d{2}Z$`))
  assert.equal(items.find((i) => i.id === 'task-4').started, '')
})

// --- updated: stamp -----------------------------------------------------------
// `updated` is stamped by writeItemFile itself (see the comment there), so
// both start and stop refresh it as a side effect of the one thing they
// already do — rewrite the file. move is the deliberate exception: it never
// calls writeItemFile at all (see moveItem's own comment), so the regression
// guard at the end of this section pins that down directly rather than
// relying on it staying true by omission.

test('startItem on an item with no updated: key adds one, as the last key, holding the stamp it was handed', () => {
  const { backlog, openBugPath } = boardFixture()

  startItem(backlog, 'bug-7', '2026-08-30T12:00:00Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  // `tags` is excluded from this order check on purpose: renderFrontmatter
  // never writes a `tags:` line when it's empty (see renderFrontmatter's own
  // comment), so it is not a real line in the file at all — re-parsing puts
  // it back at the very end regardless of where it started, which would
  // make this assertion about the file's real key order say something false
  // about `tags` specifically. `updated` must land after every key the file
  // ACTUALLY HAD and after the `started` this same call just added.
  assert.deepEqual(Object.keys(data).filter((k) => k !== 'tags'), ['id', 'title', 'created', 'started', 'updated'])
  assert.equal(data.updated, '2026-08-30T12:00:00Z')
})

test('startItem on an item that already has updated: overwrites it in place, keeping title right after it', () => {
  const { backlog, openBugPath } = boardFixture()
  const { body } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  fs.writeFileSync(
    openBugPath,
    `${renderFrontmatter({ id: 'bug-7', updated: '2026-01-01T00:00:00Z', title: 'Deck scroll chains out of the phone overlay' })}\n${body}`,
  )

  startItem(backlog, 'bug-7', '2026-08-30T12:00:00Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  // A spread preserves an existing key's position — `updated` must still be
  // the second key, with `title` immediately after it, exactly as before
  // start ran. Only the VALUE changes. `tags` is excluded from the order
  // check for the same reason as the sibling test above: it never renders
  // when empty, so a fresh re-parse always puts it last regardless of where
  // it actually started.
  assert.deepEqual(Object.keys(data).filter((k) => k !== 'tags'), ['id', 'updated', 'title', 'started'])
  assert.equal(data.updated, '2026-08-30T12:00:00Z')
})

test('stopItem stamps updated: too, to the exact value it is handed', () => {
  const { backlog, openBugPath } = boardFixture()
  startItem(backlog, 'bug-7')

  stopItem(backlog, 'bug-7', '2026-08-30T12:00:00Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data.updated, '2026-08-30T12:00:00Z')
})

test('CLI start then stop preserve unknown frontmatter keys unchanged and in their original relative order', () => {
  const { dir, backlog } = boardFixture()
  const itemPath = path.join(backlog, 'tasks/open', 'task-4-promoted.md')
  fs.writeFileSync(
    itemPath,
    `${renderFrontmatter({ id: 'task-4', title: 'Promoted', created: '2026-01-02', from: 'idea-3', 'promoted-to': 'task-9' })}\n`,
  )

  assert.equal(run(dir, 'start', 'task-4').status, 0)
  assert.equal(run(dir, 'stop', 'task-4').status, 0)

  const text = fs.readFileSync(itemPath, 'utf8')
  assert.match(text, /^from: idea-3$/m)
  assert.match(text, /^promoted-to: task-9$/m)
  assert.ok(text.indexOf('from:') < text.indexOf('promoted-to:'), 'from: must still precede promoted-to:')
  // The point of the round trip: stop's own rewrite must not have dropped
  // the stamp start's rewrite just added.
  assert.match(text, /^updated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m)
})

// #720: `start` and `stop` used to truncate the item file and write it in place, so the server's scan could read it empty mid-write and a process killed
// in that window left the item empty — body and banked counters gone. They now write a temp file beside it and rename it over, the writeRegistryAtomic
// pattern: the inode changes (replaced, not truncated), the bytes are exactly what the in-place write produced, and no temp file is left behind.
test('startItem and stopItem replace the item file by rename, write the same bytes, and leave no temp file', () => {
  const { backlog } = boardFixture()
  const body = '\n## Notes\n\nkept\n'
  const itemPath = writeItemWithBody(backlog, 'tasks/open', 'task-4', 'Rework the cache', body)
  fs.writeFileSync(itemPath, `${renderFrontmatter({ id: 'task-4', title: 'Rework the cache', created: '2026-01-02', from: 'idea-3' })}\n${body}`)
  const dir = path.dirname(itemPath)
  const temps = () => fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))
  const inodeBefore = fs.statSync(itemPath).ino

  startItem(backlog, 'task-4', '2026-08-28T14:03:07Z', 'execute')

  assert.notEqual(fs.statSync(itemPath).ino, inodeBefore, 'start must replace the file, not rewrite it in place')
  assert.equal(
    fs.readFileSync(itemPath, 'utf8'),
    `${renderFrontmatter({ id: 'task-4', title: 'Rework the cache', created: '2026-01-02', from: 'idea-3', started: '2026-08-28T14:03:07Z', phase: 'execute', updated: '2026-08-28T14:03:07Z' })}\n${body}`,
  )
  assert.deepEqual(temps(), [])

  const inodeStarted = fs.statSync(itemPath).ino
  stopItem(backlog, 'task-4', '2026-08-28T14:05:07Z')
  assert.notEqual(fs.statSync(itemPath).ino, inodeStarted, 'stop must replace the file, not rewrite it in place')
  const after = fs.readFileSync(itemPath, 'utf8')
  assert.ok(after.endsWith(`\n${body}`), 'body byte-identical after stop')
  assert.match(after, /^from: idea-3$/m)
  assert.match(after, /^updated: 2026-08-28T14:05:07Z$/m)
  assert.deepEqual(temps(), [])
})

// The failure half: a directory nobody may write into makes the temp write fail, and then `start` exits non-zero, the original file is untouched and no
// temp file is left. Skipped as root, whom a 0o555 directory does not stop.
test('CLI start in a read-only item directory fails, leaves the item byte-identical and leaves no temp file', { skip: process.getuid?.() === 0 }, (t) => {
  const { dir, backlog } = boardFixture()
  const itemPath = writeItemWithBody(backlog, 'tasks/open', 'task-4', 'Rework the cache', '\n## Notes\n')
  const itemDir = path.dirname(itemPath)
  const before = fs.readFileSync(itemPath, 'utf8')
  fs.chmodSync(itemDir, 0o555)
  t.after(() => fs.chmodSync(itemDir, 0o755))

  const out = run(dir, 'start', 'task-4')

  assert.notEqual(out.status, 0)
  assert.equal(fs.readFileSync(itemPath, 'utf8'), before)
  assert.deepEqual(fs.readdirSync(itemDir).filter((name) => name.endsWith('.tmp')), [])
})

test('CLI start then stop leave a body byte-for-byte identical, even one containing its own --- line', () => {
  const { dir, backlog } = boardFixture()
  // A `---` line inside the body, trailing whitespace on a real content
  // line, and a trailing newline at the very end — three ways a naive
  // byte-preservation bug could show up, all in one fixture.
  const body = '\n## Notes\n\n---\n\nTrailing spaces on this line.   \n'
  const itemPath = writeItemWithBody(backlog, 'tasks/open', 'task-4', 'Rework the cache', body)

  assert.equal(run(dir, 'start', 'task-4').status, 0)
  assert.equal(run(dir, 'stop', 'task-4').status, 0)

  const text = fs.readFileSync(itemPath, 'utf8')
  // The stamp lands somewhere in the frontmatter — the assertion below is
  // what actually matters here, but confirming it exists first keeps a
  // future regression from passing this test for the wrong reason (an
  // `updated:` line that itself corrupted the body would still slice out
  // the same bytes below if the fence-finding logic broke in just the
  // wrong way).
  assert.match(text, /^updated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m)
  assert.equal(text.slice(text.indexOf('---', 3) + 4), body)
})

// The regression guard: move must gain no updated: key of its own. This
// passes already, before writeItemFile stamps anything — moveItem never
// calls writeItemFile at all, only fs.renameSync — so it proves the
// exclusion rather than target it.
test('CLI move does not add an updated: key and leaves the file byte-for-byte unchanged', () => {
  const { dir, backlog, openBugPath } = boardFixture()
  const before = fs.readFileSync(openBugPath)

  const out = run(dir, 'move', 'bug-7', 'done')

  assert.equal(out.status, 0, out.stderr)
  const newPath = path.join(backlog, 'bugs', 'done', path.basename(openBugPath))
  const after = fs.readFileSync(newPath)
  assert.ok(before.equals(after))
  assert.doesNotMatch(after.toString('utf8'), /^updated:/m)
})

// --- phase ---------------------------------------------------------------
// `phase` names which activity currently holds the started: marker — the
// value `--as` writes. It is layered strictly on top of everything above:
// omit `--as` and start behaves exactly as it did before this section
// existed (no phase: key at all, not even an empty one), and every existing
// refusal (done, out-of-scope, already-started) fires the same way whether
// or not `--as` was given. Task 3 is what makes `stop` read this key back
// to bill elapsed time; these tests only cover start writing and refusing
// it, and stop refusing the flag outright.

test('CLI start --as groom writes phase: groom alongside started:', () => {
  const { dir, openBugPath } = boardFixture()

  const out = run(dir, 'start', 'bug-7', '--as', 'groom')

  assert.equal(out.status, 0, out.stderr)
  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data.phase, 'groom')
  assert.match(data.started, STAMP_LINE_VALUE)
})

test('CLI start --as execute writes phase: execute', () => {
  const { dir, openBugPath } = boardFixture()

  const out = run(dir, 'start', 'bug-7', '--as', 'execute')

  assert.equal(out.status, 0, out.stderr)
  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data.phase, 'execute')
})

test('CLI start with no --as writes started: and no phase: key at all', () => {
  const { dir, openBugPath } = boardFixture()

  const out = run(dir, 'start', 'bug-7')

  assert.equal(out.status, 0, out.stderr)
  const text = fs.readFileSync(openBugPath, 'utf8')
  assert.match(text, STAMP_LINE)
  assert.doesNotMatch(text, /^phase:/m)
})

// An unrecognised value is a refusal naming both accepted ones, not a bare
// "invalid phase" the caller would have to guess at — and it must not write
// anything, so a mistyped --as can never leave started: set with no
// matching phase.
test('CLI start --as reviewing refuses, names both accepted values, and leaves the file untouched', () => {
  const { dir, openBugPath } = boardFixture()
  const before = fs.readFileSync(openBugPath, 'utf8')

  const out = run(dir, 'start', 'bug-7', '--as', 'reviewing')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /groom/)
  assert.match(out.stderr, /execute/)
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

// `--as` with nothing after it is a usage error, not "no phase" — silently
// falling back to the no-flag behavior here would make a truncated command
// line (a missing shell-quoted argument, say) succeed quietly instead of
// telling the caller their flag had no value.
test('CLI start --as with no value refuses with the start/stop usage text', () => {
  const { dir } = boardFixture()

  const out = run(dir, 'start', 'bug-7', '--as')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /^usage: backlog\.mjs start <id> \[--as groom\|execute\] \[--next "<ids>"\]$/m)
  assert.match(out.stderr, /^\s*backlog\.mjs stop <id> \[--abandon\] \[--keep-started\] \[--why <file>\] \[--branch <name>\] \[--uncommitted\]$/m)
})

// stop reads the phase off the file (Task 3); a --as flag here could name
// something different from what is actually stored, so it is refused
// outright rather than accepted and ignored.
test('CLI stop rejects --as with the usage text and leaves the file untouched', () => {
  const { dir, openBugPath } = boardFixture()
  const before = fs.readFileSync(openBugPath, 'utf8')

  const out = run(dir, 'stop', 'bug-7', '--as', 'groom')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /^usage: backlog\.mjs start <id> \[--as groom\|execute\] \[--next "<ids>"\]$/m)
  assert.match(out.stderr, /^\s*backlog\.mjs stop <id> \[--abandon\] \[--keep-started\] \[--why <file>\] \[--branch <name>\] \[--uncommitted\]$/m)
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

// start has no dead marker of its own to walk away from — --abandon only
// ever means something to stop, which is reading a marker back off the file
// to decide whether to bill it. Refused the same way stop already refuses
// --as: a usage error on the command line itself, before anything is read
// or written.
test('CLI start rejects --abandon with the usage text and leaves the file untouched', () => {
  const { dir, openBugPath } = boardFixture()
  const before = fs.readFileSync(openBugPath, 'utf8')

  const out = run(dir, 'start', 'bug-7', '--abandon')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /^usage: backlog\.mjs start <id> \[--as groom\|execute\] \[--next "<ids>"\]$/m)
  assert.match(out.stderr, /^\s*backlog\.mjs stop <id> \[--abandon\] \[--keep-started\] \[--why <file>\] \[--branch <name>\] \[--uncommitted\]$/m)
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

// The groom skill's stale-marker takeover (SKILL.md) runs exactly this: stop
// --abandon, then start --as groom, to clear a marker nobody has been
// actively holding without billing the dead interval as if it were work. The
// existing bucket must survive completely untouched — --abandon skips the
// billing block entirely rather than billing zero, so it can never disagree
// with a corrupt or merely-inconvenient existing value either.
test('CLI stop --abandon clears the marker and stamps updated:, without billing the existing bucket at all', () => {
  const { dir, openBugPath } = boardFixture()
  run(dir, 'start', 'bug-7', '--as', 'groom')
  // Backdated well past "now" rather than left at the real start's stamp: if
  // --abandon failed to suppress billing, the seconds between this stale
  // marker and "now" would be enormous and unmistakably wrong, not a
  // coincidental near-zero gap that could pass whether or not the skip
  // actually works.
  withFrontmatter(openBugPath, { started: '2020-01-01T00:00:00Z', 'groom-elapsed': 90 })

  const out = run(dir, 'stop', 'bug-7', '--abandon')

  assert.equal(out.status, 0)
  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['groom-elapsed'], '90')
  assert.equal('started' in data, false)
  assert.equal('phase' in data, false)
  assert.match(data.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
})

// --abandon changes what stop does with a live marker, not whether one has
// to exist first: an item with nothing to clear is exactly as much a refusal
// with --abandon as without it.
test('CLI stop --abandon on an item that was never started still refuses with the existing message', () => {
  const { dir, openBugPath } = boardFixture()
  const before = fs.readFileSync(openBugPath, 'utf8')

  const out = run(dir, 'stop', 'bug-7', '--abandon')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug-7 is not in progress/)
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

test('CLI start --as groom twice refuses on the second call with the existing already-in-progress message', () => {
  const { dir } = boardFixture()
  assert.equal(run(dir, 'start', 'bug-7', '--as', 'groom').status, 0)

  const out = run(dir, 'start', 'bug-7', '--as', 'groom')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug-7 is already in progress/)
  assert.match(out.stderr, new RegExp(TODAY))
})

// --- elapsed billing (stop) ---------------------------------------------------
// stopItem bills the wall-clock time between `started:` and the stamp it is
// handed into whichever of `groom-elapsed:` / `execute-elapsed:` the item's
// `phase:` key names (see PHASES's own comment for why there are exactly
// two). Every case below drives stopItem directly with a pinned `stamp` —
// the same seam startItem's own "writes the stamp it is handed" test above
// uses — because the CLI never exposes a way to pin the clock, and seconds
// arithmetic is exactly the kind of assertion a real clock would make flaky.
//
// T0 is the one `started:` value every case shares, so each test states only
// what actually varies: the phase, any pre-existing bucket value, and the
// stamp stop is handed.
const T0 = '2026-08-30T10:00:00Z'

// The one `stamp` value the Task 7 (`--keep-started`) cases below share —
// 7860 seconds (2h11m) after T0 — so each of those states only what varies:
// the phase, any pre-existing bucket value, and whether `started:` survives.
const STAMP = '2026-08-30T12:11:00Z'

// Overwrites just the named frontmatter fields on an already-written item,
// keeping every other key and the body exactly as boardFixture/writeItem (or
// writeItemWithBody) left them — the same read-modify-write shape the
// legacy-date test earlier in this file uses, pulled out here because every
// case below needs it.
function withFrontmatter(itemPath, fields) {
  const { data, body } = parseFrontmatter(fs.readFileSync(itemPath, 'utf8'))
  fs.writeFileSync(itemPath, `${renderFrontmatter({ ...data, ...fields })}\n${body}`)
}

test('stopItem bills a first groom session into groom-elapsed and clears started/phase', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom' })

  stopItem(backlog, 'bug-7', '2026-08-30T10:01:30Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['groom-elapsed'], '90')
  assert.equal('started' in data, false)
  assert.equal('phase' in data, false)
})

test('stopItem accumulates onto an existing groom-elapsed rather than overwriting it', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom', 'groom-elapsed': 90 })

  stopItem(backlog, 'bug-7', '2026-08-30T10:00:30Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['groom-elapsed'], '120')
})

test('stopItem bills execute into its own bucket, leaving groom-elapsed untouched', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'execute', 'groom-elapsed': 90 })

  stopItem(backlog, 'bug-7', '2026-08-30T10:00:10Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['execute-elapsed'], '10')
  assert.equal(data['groom-elapsed'], '90')
})

test('stopItem with no phase: key bills nothing, but still clears started and stamps updated', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0 })

  stopItem(backlog, 'bug-7', '2026-08-30T10:05:00Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('groom-elapsed' in data, false)
  assert.equal('execute-elapsed' in data, false)
  assert.equal('started' in data, false)
  assert.match(data.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
})

test('stopItem never bills a legacy bare-date started:, though it still clears it', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: '2026-08-30', phase: 'groom' })

  stopItem(backlog, 'bug-7', '2026-08-30T10:05:00Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('groom-elapsed' in data, false)
  assert.equal('started' in data, false)
  assert.equal('phase' in data, false)
  assert.match(data.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
})

// FULL_TIMESTAMP is a shape test, not a validity test: `2026-08-30T25:00:00Z`
// matches its digit pattern exactly but names an hour that does not exist, so
// Date.parse returns NaN for it. Before this guard, that NaN flowed straight
// into the arithmetic and out to disk as the literal string "NaN" — and
// because DIGITS_ONLY (a few lines above) then refuses to touch that value on
// any later stop, the item was permanently wedged: stop could never bill
// again, and start could never re-stamp a file that still carried the old
// started:. Treated exactly like the legacy bare-date case just above: cleared,
// never billed.
test('stopItem never bills an unparseable started: that still matches the timestamp shape, and writes no bucket at all', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: '2026-08-30T25:00:00Z', phase: 'groom' })

  stopItem(backlog, 'bug-7', '2026-08-30T10:05:00Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('groom-elapsed' in data, false)
  assert.equal('started' in data, false)
  assert.equal('phase' in data, false)
  assert.match(data.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  // The point of this test: no matter what, "NaN" must never reach the file.
  assert.doesNotMatch(fs.readFileSync(openBugPath, 'utf8'), /NaN/)
})

// A hand-edited phase: value outside PHASES (e.g. a typo, or a value from
// some future version) falls through the PHASES.includes guard exactly like
// no phase: at all — nothing to bill against, but the marker still clears.
// This is the same "cleared but not billed" shape as the bare-date and
// unparseable-timestamp cases above; unlike those two, this one is reachable
// only by hand-editing the file, since startItem itself never writes a phase
// outside PHASES.
test('stopItem bills nothing for an unrecognized phase:, but still clears both keys', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'intake' })

  stopItem(backlog, 'bug-7', '2026-08-30T10:05:00Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('groom-elapsed' in data, false)
  assert.equal('execute-elapsed' in data, false)
  assert.equal('started' in data, false)
  assert.equal('phase' in data, false)
  assert.match(data.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
})

test('stopItem floors a stamp earlier than started to 0 rather than a negative number', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom' })

  stopItem(backlog, 'bug-7', '2026-08-30T09:59:00Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['groom-elapsed'], '0')
})

test('stopItem bills 0 seconds when the stamp equals started exactly', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom' })

  stopItem(backlog, 'bug-7', T0)

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['groom-elapsed'], '0')
})

// Overwriting a corrupt bucket would destroy a number nobody can recover, so
// stop refuses outright rather than resetting it to 0 — the same "a refusal
// must not also be the thing that does the damage" guarantee move's own
// occupied-destination refusal makes for a file it might otherwise clobber.
test('stopItem refuses a non-numeric groom-elapsed, naming the key and the bad value, and writes nothing', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom', 'groom-elapsed': 'abc' })
  const before = fs.readFileSync(openBugPath, 'utf8')

  assert.throws(
    () => stopItem(backlog, 'bug-7', '2026-08-30T10:01:00Z'),
    (e) => e instanceof BacklogError && e.code === 1 && /groom-elapsed/.test(e.message) && /abc/.test(e.message),
  )
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

test('stopItem refuses a negative groom-elapsed just as it refuses a non-numeric one, writing nothing', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom', 'groom-elapsed': -5 })
  const before = fs.readFileSync(openBugPath, 'utf8')

  assert.throws(
    () => stopItem(backlog, 'bug-7', '2026-08-30T10:01:00Z'),
    (e) => e instanceof BacklogError && e.code === 1,
  )
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

test('stopItem removes phase: unconditionally, whichever phase it names', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'execute' })

  stopItem(backlog, 'bug-7', '2026-08-30T11:00:00Z')

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('phase' in data, false)
})

test('stopItem on an item never started still refuses with the existing message, file untouched', () => {
  const { backlog, openBugPath } = boardFixture()
  const before = fs.readFileSync(openBugPath, 'utf8')

  assert.throws(
    () => stopItem(backlog, 'bug-7', '2026-08-30T10:05:00Z'),
    (e) => e instanceof BacklogError && e.code === 1 && /bug-7 is not in progress/.test(e.message),
  )
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

test('stopItem bills groom time and round-trips an unknown key and the body byte-for-byte', () => {
  const { backlog } = boardFixture()
  const body = '\n## Notes\n\n---\n\nSome content.\n'
  const itemPath = writeItemWithBody(backlog, 'tasks/open', 'task-4', 'Promoted task', body)
  withFrontmatter(itemPath, { started: T0, phase: 'groom', from: 'idea-3' })

  stopItem(backlog, 'task-4', '2026-08-30T10:01:00Z')

  const { data, body: afterBody } = parseFrontmatter(fs.readFileSync(itemPath, 'utf8'))
  assert.equal(data.from, 'idea-3')
  assert.equal(data['groom-elapsed'], '60')
  assert.equal(afterBody, body)
})

// --- --keep-started (Task 7) --------------------------------------------------
// Closes the gap the whole-branch review found: backlog-execute's successful
// archive moved a fix or task to done/ without ever calling `stop`, so the
// headline number — how long the execution actually took — was never
// recorded for a task that finished, only for one that was abandoned. `stop
// --keep-started` bills exactly as a plain `stop` does and still drops
// `phase:`, but leaves `started:` on the file instead of clearing it, so an
// archived item ends up with all three facts: when work began (`started`),
// how long it took (`execute-elapsed`), and when it ended (`updated`).
//
// Every billing-shape case below is the direct `opts.keepStarted: true`
// counterpart of an existing plain-`stop` case above — same T0, same STAMP
// (7860s later) — so a diff between the two proves `--keep-started` changes
// nothing about the gate or the arithmetic, only whether `started:` survives.

test('stopItem --keep-started bills execute-elapsed and leaves started: in place', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'execute' })

  stopItem(backlog, 'bug-7', STAMP, { keepStarted: true })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['execute-elapsed'], '7860')
  assert.equal(data.started, T0)
  assert.equal('phase' in data, false)
  assert.equal(data.updated, STAMP)
})

test('stopItem --keep-started accumulates onto an existing execute-elapsed rather than overwriting it', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'execute', 'execute-elapsed': 100 })

  stopItem(backlog, 'bug-7', STAMP, { keepStarted: true })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['execute-elapsed'], '7960')
})

test('stopItem --keep-started bills groom-elapsed just as readily, and still keeps started:', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom' })

  stopItem(backlog, 'bug-7', STAMP, { keepStarted: true })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['groom-elapsed'], '7860')
  assert.equal(data.started, T0)
})

// Regression guard: the two existing behaviours below must survive the
// signature change from a lone `abandon` boolean to `opts.{abandon,
// keepStarted}` unchanged — a lone `stop`, and `stop --abandon`, must still
// clear `started:` exactly as they did before `keepStarted` existed.
test('stopItem with no opts still removes started: on an execute phase — regression guard', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'execute' })

  stopItem(backlog, 'bug-7', STAMP)

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['execute-elapsed'], '7860')
  assert.equal('started' in data, false)
})

test('stopItem with { abandon: true } bills nothing and still removes started: — regression guard', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'execute' })

  stopItem(backlog, 'bug-7', STAMP, { abandon: true })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('execute-elapsed' in data, false)
  assert.equal('started' in data, false)
})

// `--abandon` and `--keep-started` together have no meaning worth inventing
// (see the CLI's own comment on this refusal): abandoning already leaves
// nothing dated for `--keep-started` to preserve. Refused as a usage error,
// at the CLI layer, before the file is ever opened.
test('CLI stop --abandon --keep-started together is a usage error, file untouched', () => {
  const { dir, openBugPath } = boardFixture()
  assert.equal(run(dir, 'start', 'bug-7', '--as', 'execute').status, 0)
  const before = fs.readFileSync(openBugPath, 'utf8')

  const out = run(dir, 'stop', 'bug-7', '--abandon', '--keep-started')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /^usage: backlog\.mjs start <id> \[--as groom\|execute\] \[--next "<ids>"\]$/m)
  assert.match(out.stderr, /^\s*backlog\.mjs stop <id> \[--abandon\] \[--keep-started\] \[--why <file>\] \[--branch <name>\] \[--uncommitted\]$/m)
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

// start has no dead marker of its own to preserve `started:` on — refused
// the same way it already refuses --abandon.
test('CLI start rejects --keep-started with the usage text and leaves the file untouched', () => {
  const { dir, openBugPath } = boardFixture()
  const before = fs.readFileSync(openBugPath, 'utf8')

  const out = run(dir, 'start', 'bug-7', '--keep-started')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /^usage: backlog\.mjs start <id> \[--as groom\|execute\] \[--next "<ids>"\]$/m)
  assert.match(out.stderr, /^\s*backlog\.mjs stop <id> \[--abandon\] \[--keep-started\] \[--why <file>\] \[--branch <name>\] \[--uncommitted\]$/m)
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

// `--keep-started` changes what a live marker's stop leaves behind; it does
// not change whether one has to exist first.
test('CLI stop --keep-started on an item never started still refuses with the existing message', () => {
  const { dir, openBugPath } = boardFixture()
  const before = fs.readFileSync(openBugPath, 'utf8')

  const out = run(dir, 'stop', 'bug-7', '--keep-started')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug-7 is not in progress/)
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

test('stopItem --keep-started never bills a legacy bare-date started:, but keeps it verbatim', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: '2026-08-30', phase: 'groom' })

  stopItem(backlog, 'bug-7', STAMP, { keepStarted: true })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('groom-elapsed' in data, false)
  assert.equal(data.started, '2026-08-30')
  assert.equal('phase' in data, false)
  assert.match(data.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
})

test('stopItem --keep-started never bills an unparseable started:, writes no NaN, and keeps it verbatim', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: '2026-08-30T25:00:00Z', phase: 'groom' })

  stopItem(backlog, 'bug-7', STAMP, { keepStarted: true })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('groom-elapsed' in data, false)
  assert.equal(data.started, '2026-08-30T25:00:00Z')
  assert.equal('phase' in data, false)
  // The point of this test, same as the plain-stop precedent above: no
  // matter what, "NaN" must never reach the file.
  assert.doesNotMatch(fs.readFileSync(openBugPath, 'utf8'), /NaN/)
})

test('stopItem --keep-started still refuses a corrupt bucket, naming the key and the bad value, writing nothing', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom', 'groom-elapsed': 'abc' })
  const before = fs.readFileSync(openBugPath, 'utf8')

  assert.throws(
    () => stopItem(backlog, 'bug-7', STAMP, { keepStarted: true }),
    (e) => e instanceof BacklogError && e.code === 1 && /groom-elapsed/.test(e.message) && /abc/.test(e.message),
  )
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

test('stopItem --keep-started bills execute time and round-trips an unknown key and the body byte-for-byte', () => {
  const { backlog } = boardFixture()
  const body = '\n## Notes\n\n---\n\nSome content.\n'
  const itemPath = writeItemWithBody(backlog, 'tasks/open', 'task-4', 'Promoted task', body)
  withFrontmatter(itemPath, { started: T0, phase: 'execute', from: 'idea-3' })

  stopItem(backlog, 'task-4', STAMP, { keepStarted: true })

  const { data, body: afterBody } = parseFrontmatter(fs.readFileSync(itemPath, 'utf8'))
  assert.equal(data.from, 'idea-3')
  assert.equal(data['execute-elapsed'], '7860')
  assert.equal(data.started, T0)
  assert.equal(afterBody, body)
})

// The real archive path end to end: this is the sequence backlog-execute's
// SKILL.md now documents (append ## Outcome -> stop --keep-started -> move
// ... done), and it is the regression test for the defect Task 7 closes — an
// executed-to-done task must carry its execute-elapsed, not just an
// abandoned one. `move` is a renameSync that never opens the file (see
// moveItem's own comment), so everything `stop --keep-started` wrote must
// come through into done/ byte-for-byte; comparing the pre-move and
// post-move values (rather than asserting a literal timestamp, which the
// CLI gives no way to pin) is what actually proves that.
test('CLI start --as execute, stop --keep-started, then move done carries started/execute-elapsed/updated through the archive', () => {
  const { dir, backlog, openBugPath } = boardFixture()
  assert.equal(run(dir, 'start', 'bug-7', '--as', 'execute').status, 0)

  const stopOut = run(dir, 'stop', 'bug-7', '--keep-started')
  assert.equal(stopOut.status, 0, stopOut.stderr)
  const afterStop = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8')).data
  assert.match(afterStop.started, STAMP_LINE_VALUE)
  assert.match(afterStop['execute-elapsed'], /^\d+$/)
  assert.match(afterStop.updated, STAMP_LINE_VALUE)
  assert.equal('phase' in afterStop, false)

  const moveOut = run(dir, 'move', 'bug-7', 'done')
  assert.equal(moveOut.status, 0, moveOut.stderr)

  const movedPath = path.join(backlog, 'bugs', 'done', path.basename(openBugPath))
  const afterMove = parseFrontmatter(fs.readFileSync(movedPath, 'utf8')).data
  assert.equal(afterMove.started, afterStop.started)
  assert.equal(afterMove['execute-elapsed'], afterStop['execute-elapsed'])
  assert.equal(afterMove.updated, afterStop.updated)
  assert.equal('phase' in afterMove, false)
})

// --- board registry ----------------------------------------------------------

function tmpRegistry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-registry-'))
  return path.join(dir, 'nested', 'registry.json') // nested: mkdir -p is part of the contract
}

test('registryFile honours BM_REGISTRY_FILE and falls back to the home default', () => {
  const prev = process.env.BM_REGISTRY_FILE
  try {
    process.env.BM_REGISTRY_FILE = '/tmp/somewhere/registry.json'
    assert.equal(registryFile(), '/tmp/somewhere/registry.json')
    delete process.env.BM_REGISTRY_FILE
    assert.equal(registryFile(), path.join(os.homedir(), '.backlog-manager', 'registry.json'))
  } finally {
    if (prev === undefined) delete process.env.BM_REGISTRY_FILE
    else process.env.BM_REGISTRY_FILE = prev
  }
})

test('registerProject inserts a new project with name = basename and an ISO createdAt', () => {
  const file = tmpRegistry()
  registerProject('/abs/path/my-project', file)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(written.projects.length, 1)
  assert.equal(written.projects[0].name, 'my-project')
  assert.equal(written.projects[0].path, '/abs/path/my-project')
  assert.ok(!Number.isNaN(Date.parse(written.projects[0].createdAt)))
})

test('registerProject upserts by path and never rewrites createdAt', () => {
  const file = tmpRegistry()
  registerProject('/abs/path/my-project', file)
  const first = JSON.parse(fs.readFileSync(file, 'utf8')).projects[0]
  registerProject('/abs/path/my-project', file)
  const again = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(again.projects.length, 1)
  assert.equal(again.projects[0].createdAt, first.createdAt)
})

test('registerProject keeps other projects and appends new ones', () => {
  const file = tmpRegistry()
  registerProject('/abs/one', file)
  registerProject('/abs/two', file)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.projects.map((p) => p.path), ['/abs/one', '/abs/two'])
})

// #255: a registry that exists but cannot be parsed is the OTHER projects' only record, so starting fresh over it deletes every one of them from the board.
// The file stays byte-identical, a copy lands beside it for whoever repairs it, and the registration is refused with a throw registerBestEffort turns into a
// stderr line — the capture that triggered it still succeeds.
test('registerProject refuses an unparseable registry, leaves it byte-identical and copies it aside', () => {
  const file = tmpRegistry()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{"projects": [{"name": "other", "path": "/abs/oth')
  const before = fs.readFileSync(file)

  assert.throws(() => registerProject('/abs/one', file), /registry\.json\.corrupt-/)

  assert.ok(before.equals(fs.readFileSync(file)), 'the corrupt registry must never be overwritten')
  const copies = fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith('registry.json.corrupt-'))
  assert.equal(copies.length, 1)
  assert.ok(before.equals(fs.readFileSync(path.join(path.dirname(file), copies[0]))))
})

test('registerProject refuses a registry that parses but has no projects array', () => {
  const file = tmpRegistry()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'null\n')

  assert.throws(() => registerProject('/abs/one', file), /registry\.json\.corrupt-/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'null\n')
})

test('registerProject still creates the registry, and its directory, when the file is missing', () => {
  const file = tmpRegistry()
  assert.equal(fs.existsSync(path.dirname(file)), false, 'fixture sanity: nothing exists yet')

  registerProject('/abs/one', file)

  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).projects.map((p) => p.path), ['/abs/one'])
})

// Atomicity is observed through the inode: a temp file renamed over the target is a NEW inode, while writeFileSync truncates and rewrites the old one in
// place — which is exactly the window a concurrent reader sees an empty or half-written file through. No temp file may survive the write either.
test('registerProject and unregisterProject replace the registry by rename and leave no temp file behind', () => {
  const file = tmpRegistry()
  registerProject('/abs/one', file)
  const first = fs.statSync(file).ino

  registerProject('/abs/two', file)
  const second = fs.statSync(file).ino
  assert.notEqual(second, first, 'registerProject must rename a new file into place, not rewrite the old one')

  assert.equal(unregisterProject('/abs/one', file), true)
  assert.notEqual(fs.statSync(file).ino, second, 'unregisterProject must rename a new file into place, not rewrite the old one')

  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['registry.json'])
})

// --- bug-17: a linked worktree must never be registered as its own project ---
// The registry stores absolute host paths and every consumer keys on them: the
// board lists them, the item-body allowlist is built from them, the orchestrator
// keys a run under one. A per-item orchestrator worktree is none of those things
// — it is deleted the moment its item merges — yet one was registered as a
// standalone project named "bug-13" and outlived the directory it pointed at.
//
// resolveRoot is NOT the bug and is deliberately not changed: an execute session
// running inside a worktree MUST resolve backlog/ to that worktree's own copy,
// which is exactly why its walk accepts a `.git` file. The registry is the one
// consumer of that root for which the worktree is the wrong answer, so the
// mapping lives at that seam alone.
//
// Every fixture below drives real git plumbing rather than hand-rolling a `.git`
// file, because the entire claim under test is what git itself writes: a linked
// worktree's gitdir carries a `commondir` entry and a submodule's does not. A
// future git that changes that layout must fail here loudly instead of silently
// rewriting every submodule's registry entry.

const GIT_IDENT = ['-c', 'user.email=test@example.com', '-c', 'user.name=Test']

function seedCommit(repo) {
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n')
  assert.equal(spawnSync('git', ['-C', repo, 'add', '-A'], { encoding: 'utf8' }).status, 0)
  assert.equal(spawnSync('git', ['-C', repo, ...GIT_IDENT, 'commit', '-qm', 'seed'], { encoding: 'utf8' }).status, 0)
}

// A real repo plus a real linked worktree under it, the same shape
// backlog-orchestrate builds per item. `git worktree add` needs HEAD to
// resolve, hence the seed commit.
function worktreeFixture(name = 'bug-13') {
  const { dir } = backlogFixture()
  seedCommit(dir)
  const worktree = path.join(dir, '.worktrees', name)
  const added = spawnSync('git', ['-C', dir, 'worktree', 'add', worktree, '-b', `backlog/${name}`, 'HEAD'], { encoding: 'utf8' })
  assert.equal(added.status, 0, added.stderr)
  return { project: dir, worktree }
}

// A real submodule working tree. `protocol.file.allow=always` is required for a
// local-path submodule on git >= 2.38.
function submoduleFixture() {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-submodule-')))
  const inner = path.join(scratch, 'inner')
  const superRepo = path.join(scratch, 'super')
  for (const repo of [inner, superRepo]) {
    fs.mkdirSync(repo)
    assert.equal(spawnSync('git', ['-C', repo, 'init', '-q'], { encoding: 'utf8' }).status, 0)
    seedCommit(repo)
  }
  const added = spawnSync(
    'git',
    ['-C', superRepo, '-c', 'protocol.file.allow=always', ...GIT_IDENT, 'submodule', 'add', '-q', inner, 'sub'],
    { encoding: 'utf8' },
  )
  assert.equal(added.status, 0, added.stderr)
  const submodule = path.join(superRepo, 'sub')
  assert.equal(fs.statSync(path.join(submodule, '.git')).isFile(), true, 'fixture sanity: a submodule .git is a file')
  return { superRepo, submodule }
}

// Spawns the real CLI with its registry pointed at one throwaway file. The
// module-level BM_REGISTRY_FILE at the top of this suite already keeps every
// spawn off the developer's real registry; this narrows it to one file per test
// so the assertions below can read the WHOLE file rather than search it.
function runWithRegistry(cwd, file, ...args) {
  return spawnSync('node', [SCRIPT, ...args], {
    encoding: 'utf8',
    cwd,
    env: { ...process.env, BM_REGISTRY_FILE: file },
  })
}

test('linkedWorktreeInfo returns null for an ordinary clone, where .git is a directory', () => {
  const { dir } = backlogFixture()

  assert.equal(fs.statSync(path.join(dir, '.git')).isDirectory(), true, 'fixture sanity')
  assert.equal(linkedWorktreeInfo(dir), null)
})

test('linkedWorktreeInfo identifies a real linked worktree and names its main working tree', () => {
  const { project, worktree } = worktreeFixture()

  const info = linkedWorktreeInfo(worktree)

  assert.ok(info, 'a linked worktree must be recognised')
  assert.equal(info.worktree, worktree)
  assert.equal(info.projectRoot, project)
})

test('linkedWorktreeInfo returns null for a real submodule working tree — commondir, not ".git is a file", is the discriminator', () => {
  const { submodule } = submoduleFixture()

  assert.equal(linkedWorktreeInfo(submodule), null)
})

test('registryRoot passes an ordinary repo root through unchanged', () => {
  const { dir } = backlogFixture()

  assert.equal(registryRoot(dir), dir)
})

test('registryRoot maps a linked worktree onto the main tree, never the worktree', () => {
  const { project, worktree } = worktreeFixture()

  assert.equal(registryRoot(worktree), project)
})

test('registryRoot returns a submodule working tree as itself', () => {
  const { submodule } = submoduleFixture()

  assert.equal(registryRoot(submodule), submodule)
})

test('CLI init run from inside a linked worktree registers the main tree, not the worktree', () => {
  const { project, worktree } = worktreeFixture()
  const file = tmpRegistry()

  const out = runWithRegistry(worktree, file, 'init')

  assert.equal(out.status, 0, out.stderr)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.projects.map((p) => p.path), [project], 'the worktree path must never reach the registry')
  assert.equal(written.projects[0].name, path.basename(project), 'the name follows the main tree, not the item branch')
})

test('CLI new run from inside a linked worktree registers the main tree too — the other upsert call site', () => {
  const { project, worktree } = worktreeFixture('bug-14')
  const file = tmpRegistry()

  const out = runWithRegistry(worktree, file, 'new', 'bugs', 'Something broke')

  assert.equal(out.status, 0, out.stderr)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.projects.map((p) => p.path), [project])
})

test('CLI init run inside a real submodule registers the submodule itself', () => {
  const { submodule } = submoduleFixture()
  const file = tmpRegistry()

  const out = runWithRegistry(submodule, file, 'init')

  assert.equal(out.status, 0, out.stderr)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.projects.map((p) => p.path), [submodule])
})

// --- unregister: the registry's only removal path ---------------------------
// The upsert has no undo and this tool is the registry's only writer, so the
// repair for an entry that should never have been written has to live here too
// — not in the server, which is read-only by invariant, and not in a text
// editor. Every case below runs from a cwd that is NOT a git repo on purpose:
// unregister names its target explicitly and must never consult one.

test('unregisterProject removes exactly the named entry and leaves the others byte-identical', () => {
  const file = tmpRegistry()
  registerProject('/abs/one', file)
  registerProject('/abs/two', file)
  registerProject('/abs/three', file)
  const before = JSON.parse(fs.readFileSync(file, 'utf8')).projects

  assert.equal(unregisterProject('/abs/two', file), true)

  const after = JSON.parse(fs.readFileSync(file, 'utf8')).projects
  assert.deepEqual(after.map((p) => p.path), ['/abs/one', '/abs/three'])
  assert.deepEqual(after, before.filter((p) => p.path !== '/abs/two'), 'createdAt and name must survive untouched')
})

test('unregisterProject reports false and rewrites nothing for a path that is not registered', () => {
  const file = tmpRegistry()
  registerProject('/abs/one', file)
  const before = fs.readFileSync(file)

  assert.equal(unregisterProject('/abs/nope', file), false)

  assert.ok(before.equals(fs.readFileSync(file)))
})

test('CLI unregister removes the entry and exits 0', () => {
  const file = tmpRegistry()
  registerProject('/abs/one', file)
  registerProject('/abs/two', file)

  const out = runWithRegistry(path.dirname(file), file, 'unregister', '/abs/one')

  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).projects.map((p) => p.path), ['/abs/two'])
})

test('CLI unregister exits 1 on a path that is not registered and rewrites nothing', () => {
  const file = tmpRegistry()
  registerProject('/abs/one', file)
  const before = fs.readFileSync(file)

  const out = runWithRegistry(path.dirname(file), file, 'unregister', '/abs/nope')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /not registered/)
  assert.ok(before.equals(fs.readFileSync(file)), 'a miss must never rewrite the file')
})

test('CLI new over an unparseable registry still files the item, warns on stderr and leaves the registry untouched', () => {
  const { dir } = backlogFixture()
  const file = tmpRegistry()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{"projects": [')
  assert.equal(runWithRegistry(dir, path.join(path.dirname(file), 'scratch.json'), 'init').status, 0)

  const out = runWithRegistry(dir, file, 'new', 'bugs', 'Something broke')

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stderr, /registry update failed.*registry\.json\.corrupt-/)
  assert.equal(fs.readFileSync(file, 'utf8'), '{"projects": [')
})

test('CLI unregister with no path prints usage and exits 1 — there is deliberately no cwd default', () => {
  const file = tmpRegistry()
  registerProject('/abs/one', file)
  const before = fs.readFileSync(file)

  const out = runWithRegistry(path.dirname(file), file, 'unregister')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /usage: backlog\.mjs unregister/)
  assert.ok(before.equals(fs.readFileSync(file)))
})

// --- refactors section ----------------------------------------------------
// Refactoring is a peer section, not a facet on ideas. Everything below either
// proves the new section behaves like its peers, or pins the one thing about it
// that is genuinely new (`kind:`). What these tests deliberately do NOT do is
// re-test the generic machinery per section — nextId, PREFIX_TO_SECTION,
// QUEUE_SECTIONS and compareOpenItems all derive from the one SECTIONS map, and
// asserting each of them once for `refactors` is what proves that derivation
// held, not that a fourth copy of each rule was written correctly.

test('CLI new refactors mints ref-1 and puts it under refactors/open', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)

  const out = run(dir, 'new', 'refactors', 'Split the item scanner')

  assert.equal(out.status, 0, out.stderr)
  const printedPath = out.stdout.split('\n')[0]
  assert.equal(printedPath, path.join(backlog, 'refactors', 'open', 'ref-1-split-the-item-scanner.md'))
  assert.match(out.stdout, /^id: ref-1$/m)
})

// The `ref` prefix rather than `refactor` is a UI constraint (the card's meta
// line), so it is worth an assertion of its own: a rename here silently breaks
// every id already written into a from: line or a commit message.
test('the refactors id prefix is ref, not refactor', () => {
  assert.equal(SECTIONS.refactors, 'ref')
})

// nextId's contract is max+1 across THREE directories, not two: a rejected
// refactor keeps its ref-N id inside out-of-scope/ and must not have that id
// handed out again. Asserted here for refactors specifically because the
// section is new — the rule itself is generic and tested for bugs above.
test('nextId for refactors scans open/, done/ and out-of-scope/', () => {
  const { backlog } = backlogFixture()
  init(backlog)
  writeItem(backlog, 'refactors/open', 'ref-2', 'Still open')
  writeItem(backlog, 'refactors/done', 'ref-5', 'Already done')
  writeItem(backlog, 'out-of-scope', 'ref-9', 'Rejected but keeps its id')

  assert.equal(nextId(backlog, 'refactors'), 10)
})

test('readItem resolves a ref id from refactors/open and from refactors/done', () => {
  const { backlog } = backlogFixture()
  init(backlog)
  writeItem(backlog, 'refactors/open', 'ref-1', 'Open refactor')
  writeItem(backlog, 'refactors/done', 'ref-2', 'Done refactor')

  const open = readItem(backlog, 'ref-1')
  const done = readItem(backlog, 'ref-2')

  assert.equal(open.section, 'refactors')
  assert.equal(open.state, 'open')
  assert.equal(done.section, 'refactors')
  assert.equal(done.state, 'done')
})

// The same defect the bare `bug` test above pins, for the new prefix: without
// a shape check, `ref` matches `ref-` against every file in the directory and
// the tool acts on whichever readdirSync listed first.
test('CLI show ref refuses the bare prefix, suggesting ref-1', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  writeItem(backlog, 'refactors/open', 'ref-4', 'Some refactor')

  const out = run(dir, 'show', 'ref')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /ref is a section prefix, not an id/)
  assert.match(out.stderr, /ref-1/)
  assert.equal(out.stdout, '')
})

test('CLI board prints a refactors header and lists an open refactor', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  writeItem(backlog, 'refactors/open', 'ref-1', 'Split the item scanner')

  const out = run(dir, 'board')

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /^refactors \(1 open\)$/m)
  assert.match(out.stdout, /ref-1/)
})

test('CLI board --section refactors prints only that section', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  writeItem(backlog, 'bugs/open', 'bug-1', 'A bug')
  writeItem(backlog, 'refactors/open', 'ref-1', 'A refactor')

  const out = run(dir, 'board', '--section', 'refactors')

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /ref-1/)
  assert.doesNotMatch(out.stdout, /bug-1/)
})

test('CLI move ref-1 done archives it into refactors/done', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  writeItem(backlog, 'refactors/open', 'ref-1', 'Split the item scanner')

  const out = run(dir, 'move', 'ref-1', 'done')

  assert.equal(out.status, 0, out.stderr)
  assert.equal(fs.existsSync(path.join(backlog, 'refactors', 'done', 'ref-1-split-the-item-scanner.md')), true)
  assert.equal(fs.existsSync(path.join(backlog, 'refactors', 'open', 'ref-1-split-the-item-scanner.md')), false)
})

// A refactor is rejectable exactly as an idea is, and rejection keeps the id.
test('CLI move ref-1 out-of-scope keeps the ref id in the flat directory', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  writeItem(backlog, 'refactors/open', 'ref-1', 'Split the item scanner')

  const out = run(dir, 'move', 'ref-1', 'out-of-scope')

  assert.equal(out.status, 0, out.stderr)
  assert.equal(fs.existsSync(path.join(backlog, 'out-of-scope', 'ref-1-split-the-item-scanner.md')), true)
})

// `start`/`stop` were never section-aware and must stay that way: grooming a
// refactor is real work and the board's amber bar is how anyone sees it.
test('CLI start ref-1 --as groom stamps the refactor and stop bills groom-elapsed', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const refPath = writeItem(backlog, 'refactors/open', 'ref-1', 'Split the item scanner')

  const started = run(dir, 'start', 'ref-1', '--as', 'groom')
  assert.equal(started.status, 0, started.stderr)
  const stamped = fs.readFileSync(refPath, 'utf8')
  assert.match(stamped, STAMP_LINE)
  assert.match(stamped, /^phase: groom$/m)

  const stopped = run(dir, 'stop', 'ref-1')
  assert.equal(stopped.status, 0, stopped.stderr)
  const cleared = fs.readFileSync(refPath, 'utf8')
  assert.doesNotMatch(cleared, /^started:/m)
  assert.doesNotMatch(cleared, /^phase:/m)
  assert.match(cleared, /^groom-elapsed: \d+$/m)
})

// `kind` is not a key this tool knows: it is written by backlog-capture into
// the block `new` printed, and every later start/stop rewrites that block. So
// what actually protects it is the unknown-key round trip — the same guarantee
// `from:` and `promoted-to:` rely on. Both a known and an unrecognised value
// are asserted, because "preserved verbatim" is the whole contract: nothing in
// this tool validates `kind`, and a third value added later must survive a
// groom session untouched without any change here.
test('a kind: line round-trips through parse and render untouched', () => {
  for (const kind of ['chore', 'debt', 'whatever-comes-next']) {
    const doc = `---\nid: ref-1\ntitle: Split it\ncreated: 2026-08-30\nkind: ${kind}\n---\nbody\n`
    const { data } = parseFrontmatter(doc)

    assert.equal(data.kind, kind)
    assert.equal(parseFrontmatter(`${renderFrontmatter(data)}\nbody\n`).data.kind, kind)
  }
})

test('CLI start and stop leave a refactor kind: line exactly where it was', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const refPath = path.join(backlog, 'refactors', 'open', 'ref-1-split-it.md')
  fs.writeFileSync(refPath, `${renderFrontmatter({ id: 'ref-1', title: 'Split it', created: '2026-08-30', kind: 'debt' })}\n## What exists today\n`)

  run(dir, 'start', 'ref-1', '--as', 'groom')
  run(dir, 'stop', 'ref-1')

  assert.match(fs.readFileSync(refPath, 'utf8'), /^kind: debt$/m)
})

// The upgrade path, not the fresh-install one: a store initialised before this
// section existed has seven leaves and quite possibly a hand-edited README.
// Re-running init has to add exactly the two missing directories and touch
// nothing else — the README especially, since `init` returning "already
// initialized" is what every capture relies on being harmless.
test('init on a pre-refactors store adds only the two new directories and spares a hand-edited README', () => {
  const { backlog } = backlogFixture()
  for (const rel of ['bugs/open', 'bugs/done', 'ideas/open', 'ideas/done', 'tasks/open', 'tasks/done', 'out-of-scope']) {
    fs.mkdirSync(path.join(backlog, rel), { recursive: true })
  }
  const readmePath = path.join(backlog, 'README.md')
  const handEdited = '# Hand-edited\n\nDo not overwrite me.\n'
  fs.writeFileSync(readmePath, handEdited)

  const created = init(backlog)

  assert.deepEqual(created, [
    path.join(backlog, 'refactors', 'open'),
    path.join(backlog, 'refactors', 'done'),
  ])
  assert.equal(fs.readFileSync(readmePath, 'utf8'), handEdited)
})

test('the README init writes documents the refactors row and the two kinds', () => {
  const { backlog } = backlogFixture()
  init(backlog)

  const readme = fs.readFileSync(path.join(backlog, 'README.md'), 'utf8')

  assert.match(readme, /^\| refactors\s+\| ref\s+\| open -> done\s+\|$/m)
  assert.match(readme, /kind: chore/)
  assert.match(readme, /kind: debt/)
})

// --- token accounting (Task 11) ---------------------------------------------
// The measured usage shape of one real API turn, reused by every case below so
// each states only what it varies. The fresh total is deliberately NOT the sum
// of all four fields: cache_read_input_tokens is excluded, so
// 2 + 38041 + 370 = 38413.
const BASE_USAGE = {
  input_tokens: 2,
  cache_creation_input_tokens: 38041,
  cache_read_input_tokens: 37538,
  output_tokens: 370,
}
const FRESH = 38413

// The window every sumFreshTokens case below counts against. `TOKEN_TO` is
// second-truncated exactly as a real `started:`/`stamp` pair is, which is what
// the sub-second upper-bound case turns on.
const TOKEN_FROM = Date.parse('2026-08-30T09:00:00Z')
const TOKEN_TO = Date.parse('2026-08-30T09:51:50Z')

// One assistant record as the transcript actually writes them. `usage` is
// spread fresh per call so a case that mutates its own copy cannot leak into
// the next.
function assistantRecord(fields = {}) {
  const { usage = {}, ...rest } = fields
  return {
    type: 'assistant',
    requestId: 'req_1',
    uuid: 'uuid-1',
    timestamp: '2026-08-30T09:30:00.000Z',
    message: { usage: { ...BASE_USAGE, ...usage } },
    ...rest,
  }
}

// The three records one API turn is actually split into: same requestId, same
// usage byte-for-byte, one content block each. Summing them per-record gives
// 115239 — three times the right answer — which is why every case that uses
// this asserts the exact deduped value rather than "greater than zero".
function splitTurn(overrides = {}) {
  return ['thinking', 'text', 'tool_use'].map((_, i) =>
    assistantRecord({ apiBlockIndex: i, uuid: `uuid-${i}`, ...overrides }),
  )
}

test('sumFreshTokens counts one API turn once, however many content blocks it was split across', () => {
  assert.equal(sumFreshTokens(splitTurn(), TOKEN_FROM, TOKEN_TO), FRESH)
})

test('sumFreshTokens excludes cache_read_input_tokens entirely', () => {
  const records = splitTurn({ usage: { cache_read_input_tokens: 999999 } })

  assert.equal(sumFreshTokens(records, TOKEN_FROM, TOKEN_TO), FRESH)
})

test('sumFreshTokens does not add thinking_tokens, which are a subset of output_tokens', () => {
  const record = assistantRecord({ usage: { output_tokens_details: { thinking_tokens: 281 } } })

  assert.equal(sumFreshTokens([record], TOKEN_FROM, TOKEN_TO), FRESH)
})

test('sumFreshTokens does not add usage.iterations, which is a breakdown of the top-level fields', () => {
  const record = assistantRecord({ usage: { iterations: [{ ...BASE_USAGE }] } })

  assert.equal(sumFreshTokens([record], TOKEN_FROM, TOKEN_TO), FRESH)
})

test('sumFreshTokens ignores a record timestamped before the window opened', () => {
  const records = [
    assistantRecord({ requestId: 'req_before', timestamp: '2026-08-30T08:59:00.000Z' }),
    assistantRecord({ requestId: 'req_inside' }),
  ]

  assert.equal(sumFreshTokens(records, TOKEN_FROM, TOKEN_TO), FRESH)
})

// The turn that issued the `stop` call itself lands inside the second the
// stamp names but after its .000 — without the upper bound covering the whole
// second, a stop would never count its own final turn.
test('sumFreshTokens counts a record in the same second as the upper bound, milliseconds and all', () => {
  const record = assistantRecord({ timestamp: '2026-08-30T09:51:50.900Z' })

  assert.equal(sumFreshTokens([record], TOKEN_FROM, TOKEN_TO), FRESH)
})

test('sumFreshTokens counts a record landing exactly on the lower bound', () => {
  const record = assistantRecord({ timestamp: '2026-08-30T09:00:00.000Z' })

  assert.equal(sumFreshTokens([record], TOKEN_FROM, TOKEN_TO), FRESH)
})

test('sumFreshTokens skips every non-assistant record type and an assistant record with no usage', () => {
  const records = [
    { type: 'user', timestamp: '2026-08-30T09:30:00.000Z', message: { usage: { ...BASE_USAGE } } },
    { type: 'attachment', timestamp: '2026-08-30T09:30:00.000Z' },
    { type: 'last-prompt', timestamp: '2026-08-30T09:30:00.000Z' },
    { type: 'assistant', requestId: 'req_x', timestamp: '2026-08-30T09:30:00.000Z', message: {} },
  ]

  assert.equal(sumFreshTokens(records, TOKEN_FROM, TOKEN_TO), 0)
})

test('sumFreshTokens dedupes on uuid when a record carries no requestId', () => {
  const { requestId, ...noRequestId } = assistantRecord()

  assert.equal(sumFreshTokens([noRequestId, { ...noRequestId }], TOKEN_FROM, TOKEN_TO), FRESH)
})

test('sumFreshTokens returns 0 for no records at all', () => {
  assert.equal(sumFreshTokens([], TOKEN_FROM, TOKEN_TO), 0)
})

// A throwaway CLAUDE_CONFIG_DIR-shaped tree: <root>/projects/<dir>/... Returns
// the projects root, which is what transcriptFiles takes.
function transcriptFixture() {
  const config = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-transcripts-')))
  const projects = path.join(config, 'projects')
  fs.mkdirSync(projects, { recursive: true })
  return { config, projects }
}

function writeTranscript(projects, dirName, name, records) {
  const dir = path.join(projects, dirName)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return file
}

const SID = '61710af2-900c-4026-b79d-c819f3e5c919'

test('transcriptFiles finds the session transcript by scanning project directories, not by slug', () => {
  const { projects } = transcriptFixture()
  for (const other of ['proj-b', 'proj-c', 'proj-d']) {
    writeTranscript(projects, other, 'someone-elses-session.jsonl', [])
  }
  const main = writeTranscript(projects, 'proj-a', `${SID}.jsonl`, [])

  assert.deepEqual(transcriptFiles(projects, SID), [main])
})

test('transcriptFiles returns the subagent transcripts too, main file first', () => {
  const { projects } = transcriptFixture()
  const main = writeTranscript(projects, 'proj-a', `${SID}.jsonl`, [])
  const x = writeTranscript(projects, 'proj-a', path.join(SID, 'subagents', 'agent-x.jsonl'), [])
  const y = writeTranscript(projects, 'proj-a', path.join(SID, 'subagents', 'agent-y.jsonl'), [])

  assert.deepEqual(transcriptFiles(projects, SID), [main, x, y])
})

test('transcriptFiles ignores tool-results/ and non-jsonl files sitting beside the subagent transcripts', () => {
  const { projects } = transcriptFixture()
  const main = writeTranscript(projects, 'proj-a', `${SID}.jsonl`, [])
  const x = writeTranscript(projects, 'proj-a', path.join(SID, 'subagents', 'agent-x.jsonl'), [])
  writeTranscript(projects, 'proj-a', path.join(SID, 'subagents', 'agent-x.meta.json'), [])
  writeTranscript(projects, 'proj-a', path.join(SID, 'tool-results', 'foo.txt'), [])

  assert.deepEqual(transcriptFiles(projects, SID), [main, x])
})

test('transcriptFiles returns every copy when one session id appears under two project directories', () => {
  const { projects } = transcriptFixture()
  const a = writeTranscript(projects, 'proj-a', `${SID}.jsonl`, [])
  const b = writeTranscript(projects, 'proj-b', `${SID}.jsonl`, [])

  assert.deepEqual(transcriptFiles(projects, SID), [a, b])
})

test('transcriptFiles returns [] when no project directory holds that session', () => {
  const { projects } = transcriptFixture()
  writeTranscript(projects, 'proj-a', 'another-session.jsonl', [])

  assert.deepEqual(transcriptFiles(projects, SID), [])
})

test('transcriptFiles returns [] for a projects root that does not exist, rather than throwing', () => {
  assert.deepEqual(transcriptFiles(path.join(os.tmpdir(), 'bm-no-such-root-12345', 'projects'), SID), [])
})

// Collects the stderr notes instead of printing them, so a unit test asserting
// a `null` can also assert that the reason was stated.
function collector() {
  const lines = []
  return { lines, warn: (m) => lines.push(m) }
}

const STARTED_ISO = '2026-08-30T09:00:00Z'
const STOPPED_ISO = '2026-08-30T09:51:50Z'

test('sessionTokensSince returns null and says so when CLAUDE_CODE_SESSION_ID is unset', () => {
  const { lines, warn } = collector()

  assert.equal(sessionTokensSince(STARTED_ISO, STOPPED_ISO, {}, warn), null)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /CLAUDE_CODE_SESSION_ID/)
})

test('sessionTokensSince returns null and names the session when no transcript matches it', () => {
  const { config } = transcriptFixture()
  const { lines, warn } = collector()

  const env = { CLAUDE_CODE_SESSION_ID: SID, CLAUDE_CONFIG_DIR: config }

  assert.equal(sessionTokensSince(STARTED_ISO, STOPPED_ISO, env, warn), null)
  assert.equal(lines.length, 1)
  assert.match(lines[0], new RegExp(SID))
})

test('sessionTokensSince reads the transcript CLAUDE_CONFIG_DIR names and sums the window', () => {
  const { config, projects } = transcriptFixture()
  writeTranscript(projects, 'proj-a', `${SID}.jsonl`, splitTurn())
  const { lines, warn } = collector()

  const env = { CLAUDE_CODE_SESSION_ID: SID, CLAUDE_CONFIG_DIR: config }

  assert.equal(sessionTokensSince(STARTED_ISO, STOPPED_ISO, env, warn), FRESH)
  assert.deepEqual(lines, [])
})

// Proves CLAUDE_CONFIG_DIR is actually consulted rather than ignored in favour
// of a hard-coded ~/.claude: the same transcript is on disk, and pointing the
// fallback somewhere empty is enough to make the answer null.
test('sessionTokensSince falls back to HOME/.claude, and finds nothing there', () => {
  const { projects } = transcriptFixture()
  writeTranscript(projects, 'proj-a', `${SID}.jsonl`, splitTurn())
  const emptyHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-empty-home-')))
  const { warn } = collector()

  const env = { CLAUDE_CODE_SESSION_ID: SID, HOME: emptyHome }

  assert.equal(sessionTokensSince(STARTED_ISO, STOPPED_ISO, env, warn), null)
})

test('sessionTokensSince returns null when the transcript path is a directory rather than a file', () => {
  const { config, projects } = transcriptFixture()
  fs.mkdirSync(path.join(projects, 'proj-a', `${SID}.jsonl`), { recursive: true })
  const { warn } = collector()

  const env = { CLAUDE_CODE_SESSION_ID: SID, CLAUDE_CONFIG_DIR: config }

  assert.equal(sessionTokensSince(STARTED_ISO, STOPPED_ISO, env, warn), null)
})

// A transcript being written by a session that is still running routinely ends
// mid-line, and a log this tool does not own may hold shapes it has never
// seen. Neither may fail a stop, and neither may cost the records around it.
test('sessionTokensSince skips a line that is not valid JSON and still counts the records around it', () => {
  const { config, projects } = transcriptFixture()
  const dir = path.join(projects, 'proj-a')
  fs.mkdirSync(dir, { recursive: true })
  const first = assistantRecord({ requestId: 'req_a', uuid: 'uuid-a' })
  const second = assistantRecord({ requestId: 'req_b', uuid: 'uuid-b' })
  fs.writeFileSync(
    path.join(dir, `${SID}.jsonl`),
    `${JSON.stringify(first)}\n{"type":"assistant","mess\n${JSON.stringify(second)}\n`,
  )
  const { warn } = collector()

  const env = { CLAUDE_CODE_SESSION_ID: SID, CLAUDE_CONFIG_DIR: config }

  assert.equal(sessionTokensSince(STARTED_ISO, STOPPED_ISO, env, warn), FRESH * 2)
})

test('sessionTokensSince sums a subagent transcript alongside the main one, deduping across both', () => {
  const { config, projects } = transcriptFixture()
  writeTranscript(projects, 'proj-a', `${SID}.jsonl`, splitTurn())
  writeTranscript(projects, 'proj-a', path.join(SID, 'subagents', 'agent-x.jsonl'), [
    ...splitTurn(),
    assistantRecord({ requestId: 'req_sub', uuid: 'uuid-sub' }),
  ])
  const { warn } = collector()

  const env = { CLAUDE_CODE_SESSION_ID: SID, CLAUDE_CONFIG_DIR: config }

  assert.equal(sessionTokensSince(STARTED_ISO, STOPPED_ISO, env, warn), FRESH * 2)
})

test('stopItem writes a first groom session token count into groom-tokens', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom' })

  stopItem(backlog, 'bug-7', STAMP, { tokens: 1234 })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['groom-tokens'], '1234')
})

test('stopItem accumulates onto an existing groom-tokens rather than overwriting it', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom', 'groom-tokens': 1000 })

  stopItem(backlog, 'bug-7', STAMP, { tokens: 234 })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['groom-tokens'], '1234')
})

test('stopItem bills execute tokens into their own bucket, leaving groom-tokens untouched', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'execute', 'groom-tokens': 1000 })

  stopItem(backlog, 'bug-7', STAMP, { tokens: 500 })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['execute-tokens'], '500')
  assert.equal(data['groom-tokens'], '1000')
})

// The token count rides the elapsed gate rather than carrying a second one of
// its own, so every case that bills no seconds bills no tokens either — the
// three below are that gate's three arms.
test('stopItem with no phase: key writes no token key, exactly as it bills no seconds', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0 })

  stopItem(backlog, 'bug-7', STAMP, { tokens: 999 })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('groom-tokens' in data, false)
  assert.equal('execute-tokens' in data, false)
  assert.equal('groom-elapsed' in data, false)
})

test('stopItem writes no token key for a legacy bare-date started:, though it still clears it', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: '2026-08-30', phase: 'groom' })

  stopItem(backlog, 'bug-7', STAMP, { tokens: 999 })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('groom-tokens' in data, false)
  assert.equal('groom-elapsed' in data, false)
  assert.equal('started' in data, false)
})

test('stopItem --abandon bills no tokens either, but still clears the marker and stamps updated', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom' })

  stopItem(backlog, 'bug-7', STAMP, { abandon: true, tokens: 999 })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('groom-tokens' in data, false)
  assert.equal('groom-elapsed' in data, false)
  assert.equal('started' in data, false)
  assert.equal(data.updated, STAMP)
})

test('stopItem --keep-started bills tokens exactly as it bills seconds', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom' })

  stopItem(backlog, 'bug-7', STAMP, { keepStarted: true, tokens: 777 })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal(data['groom-tokens'], '777')
  assert.equal(data.started, T0)
  assert.equal('phase' in data, false)
})

// "Cannot attribute" is a different fact from "attributed, and it was tiny",
// and only the second one is a number worth writing down.
test('stopItem writes no token key for a null count, and bills the seconds as normal', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom' })

  stopItem(backlog, 'bug-7', '2026-08-30T10:01:30Z', { tokens: null })

  const { data } = parseFrontmatter(fs.readFileSync(openBugPath, 'utf8'))
  assert.equal('groom-tokens' in data, false)
  assert.equal(data['groom-elapsed'], '90')
})

test('stopItem refuses a non-numeric groom-tokens, naming the key and the bad value, and writes nothing', () => {
  const { backlog, openBugPath } = boardFixture()
  withFrontmatter(openBugPath, { started: T0, phase: 'groom', 'groom-tokens': '12x' })
  const before = fs.readFileSync(openBugPath, 'utf8')

  assert.throws(
    () => stopItem(backlog, 'bug-7', STAMP, { tokens: 5 }),
    (e) => e instanceof BacklogError && e.code === 1 && /groom-tokens/.test(e.message) && /12x/.test(e.message),
  )
  assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
})

test('stopItem writing a token key still round-trips an unknown key and the body byte-for-byte', () => {
  const { backlog } = boardFixture()
  const body = '\n## Plan\n\n---\n\nA literal fence in the body.\n'
  const itemPath = writeItemWithBody(backlog, 'tasks/open', 'task-4', 'Ship it', body)
  withFrontmatter(itemPath, { started: T0, phase: 'groom', from: 'idea-2' })

  stopItem(backlog, 'task-4', STAMP, { tokens: 4200 })

  const { data, body: afterBody } = parseFrontmatter(fs.readFileSync(itemPath, 'utf8'))
  assert.equal(afterBody, body)
  assert.equal(data.from, 'idea-2')
  assert.equal(data['groom-tokens'], '4200')
})

// The one case that proves the whole chain the seam above skips: a real child
// process, a real environment, a real transcript file, a real frontmatter
// write. The records are stamped between the two spawns so they land inside
// whatever window the tool's own clock produces, rather than at a fixed date
// that would age out of it.
test('CLI stop reads the session transcript named by the environment and writes groom-tokens', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const itemPath = writeItem(backlog, 'bugs/open', 'bug-7', 'Board drops an item')
  const { config, projects } = transcriptFixture()

  const env = { ...process.env, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: SID }

  const started = runWithEnv(dir, env, 'start', 'bug-7', '--as', 'groom')
  assert.equal(started.status, 0, started.stderr)

  const now = new Date().toISOString()
  writeTranscript(projects, 'proj-a', `${SID}.jsonl`, splitTurn({ timestamp: now }))

  const stopped = runWithEnv(dir, env, 'stop', 'bug-7')
  assert.equal(stopped.status, 0, stopped.stderr)
  assert.equal(stopped.stdout, itemPath + '\n')

  const { data } = parseFrontmatter(fs.readFileSync(itemPath, 'utf8'))
  assert.equal(data['groom-tokens'], String(FRESH))
})

test('CLI stop with no CLAUDE_CODE_SESSION_ID still exits 0, writes no token key, and says why on stderr', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const itemPath = writeItem(backlog, 'bugs/open', 'bug-7', 'Board drops an item')

  const started = run(dir, 'start', 'bug-7', '--as', 'groom')
  assert.equal(started.status, 0, started.stderr)

  const stopped = run(dir, 'stop', 'bug-7')

  assert.equal(stopped.status, 0)
  assert.equal(stopped.stdout, itemPath + '\n')
  assert.deepEqual(stopped.stderr.trim().split('\n'), [
    'backlog: CLAUDE_CODE_SESSION_ID is not set — recording no token count for this session',
  ])

  const { data } = parseFrontmatter(fs.readFileSync(itemPath, 'utf8'))
  assert.equal('groom-tokens' in data, false)
  assert.match(data['groom-elapsed'], /^\d+$/)
})

// --- bug-30: the prose that decides WHEN `start` is called -----------------
// `start`/`stop` are the single writer of `started:`, `groom-elapsed:` and
// `groom-tokens:`, and every case above tests what they write once called.
// What they cannot test from inside the tool is *when* a caller calls them,
// which is the one thing that decides whether those counters are true: `start`
// cannot know how long a session ran before it, and `stop` bills the interval
// it is handed. So the rule lives in `backlog-groom`'s prose, and that prose
// is pinned here — beside the counters it governs — rather than in a suite of
// its own, because backlog-groom publishes no tool to hang one off.
//
// The failure: SKILL.md gated the stamp on "Only once both are confirmed — the
// item and the verdict", which a directed prompt ("groom bug-23, fill in Cause
// and Fix, leave it in bugs/open/") satisfies on turn one — but the prose read
// as a *sequence* ("once you have worked out the verdict"), so a session
// investigated first and stamped minutes later. Two costs: the item is
// unlocked for that whole window (`start`'s "already in progress" refusal is
// the only mutex an item has), and both counters bill only the cheapest minute
// of the session, permanently, since nothing ever resets them. Grooming bug-23
// on 2026-09-06 left `groom-elapsed: 57` on a groom several times that.
const GROOM_SKILL_MD = fileURLToPath(new URL('../../backlog-groom/SKILL.md', import.meta.url))

// The whole point is the ORDER of instructions inside one section, so every
// case below reads that section alone. A needle that drifted out of it into,
// say, the "already in progress" section would still be in the file and would
// still pass a whole-file search, while a session reading top-to-bottom would
// meet it after the stamp it was supposed to precede.
// Returned with every run of whitespace collapsed to one space, because this
// file is hard-wrapped prose: the phrases below are sentence fragments, and a
// re-wrap that pushed one across a line break would fail every case here while
// changing nothing a session reads. The needles are what the section SAYS, not
// how it is laid out.
const markInProgressSection = () => {
  const text = fs.readFileSync(GROOM_SKILL_MD, 'utf8')
  const at = text.indexOf('### Mark it in progress')
  assert.notEqual(at, -1, 'backlog-groom/SKILL.md no longer has a "### Mark it in progress" section')
  const rest = text.slice(at)
  const end = rest.slice(1).search(/\n#{2,4} /)
  const section = end === -1 ? rest : rest.slice(0, end + 1)
  return section.replace(/\s+/g, ' ')
}

test('backlog-groom names the directed-prompt case and stamps before investigating', () => {
  // One assertion per rule, each naming the rule rather than the string, so a
  // failure says which half of the fix was lost instead of "substring not
  // found". The directed groom is the common case and had no sentence of its
  // own anywhere in the document.
  const section = markInProgressSection()
  const RULES = [
    ['already named the item and the verdict', 'a directed prompt IS the confirmation'],
    ['before any investigation', 'in that case `start` runs as the very next command'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `backlog-groom/SKILL.md lost the rule: ${rule} (${needle})`)
  }
})

test('backlog-groom argues both directions of the stamp, not just too-early', () => {
  // A paragraph that argues one direction reads as the only direction there is
  // a cost in — which is exactly how the too-late failure survived a rule that
  // technically already forbade it.
  const section = markInProgressSection()
  assert.ok(
    section.includes("let's not"),
    'backlog-groom/SKILL.md dropped the too-early cost (stamping ahead of consent)',
  )
  const RULES = [
    ['unlocked', 'stamping late leaves the item unlocked for a second session to claim'],
    ['groom-tokens', 'stamping late under-bills the counters'],
    ['permanent', 'and does so permanently, because nothing ever resets them'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `backlog-groom/SKILL.md lost the rule: ${rule} (${needle})`)
  }
})

test('backlog-groom carries the show-to-start invariant verbatim', () => {
  // The sentence a session applies to a case nobody enumerated. Pinned as a
  // whole sentence rather than by keyword: its value is that it is total, and
  // a paraphrase that admits one exception is how it stops being.
  const section = markInProgressSection()
  assert.ok(
    section.includes('Nothing sits between `show` and `start` but the verdict decision itself.'),
    'backlog-groom/SKILL.md lost the invariant tying `show` directly to `start`',
  )
})

test('backlog-groom still gates the stamp on confirmation, and the gate still precedes the command', () => {
  // The fix is additive. A test that checked only the new text would pass a
  // rewrite that dropped the consent rule — trading this bug for the
  // stamp-before-consent one the current order exists to prevent.
  const section = markInProgressSection()
  const gate = section.indexOf('Only once both are confirmed')
  const command = section.indexOf('start <id> --as groom')
  assert.notEqual(gate, -1, 'backlog-groom/SKILL.md lost the "Only once both are confirmed" gate')
  assert.notEqual(command, -1, 'backlog-groom/SKILL.md lost the `start <id> --as groom` command')
  assert.ok(gate < command, 'the confirmation gate no longer precedes the `start` command')
})

// --- task-28: the executor's pre-review checks, and the reviewer that reads them
//
// The 2026-09-06 cross-run sweep classified every fix-verdict review this
// machine had produced (29 reviews, four projects): 14 were "another statement
// of the old contract left standing" and 5 were "a new test that still passes
// with the change reverted" — 19 of 29, against 8 genuine defects. Both are
// mechanical checks over the executing session's own diff, so backlog-execute
// now runs them before it writes `## Outcome`, records the result in two fixed
// lines, and backlog-reviewer treats a missing pair as an Important finding.
//
// Pinned here for the same reason the backlog-groom cases above are: this is
// prose that a headless session obeys, in files no compiler and no other test
// reads, and the whole mechanism is one skill and one agent agreeing on two
// literal line shapes. If either side re-words its half, the agreement is gone
// and nothing else in this repo would notice.
//
// In THIS file rather than beside the skill it covers, like those cases and for
// the same reason: `test:skills`'s glob is `skills/*/tools/*.test.mjs`, and
// the suites in `backlog-execute/tools/` cover its two CLIs alone — none of
// them reads the skill's prose. `agents/backlog-reviewer.md` is further still from any tool, and
// is read here because the contract is between the two files, so one suite
// asserting both halves is the only shape that can catch them drifting apart.
// A file read, never an import: the "one skill's tools/ may never import
// another's" rule is untouched.
const EXECUTE_SKILL_MD = fileURLToPath(new URL('../../backlog-execute/SKILL.md', import.meta.url))
const REVIEWER_MD = fileURLToPath(new URL('../../../agents/backlog-reviewer.md', import.meta.url))

// Whitespace-collapsed for markInProgressSection's reason: both files are
// hard-wrapped prose, and a re-wrap that pushed a phrase across a line break
// changes nothing a session reads.
const flat = (file) => fs.readFileSync(file, 'utf8').replace(/\s+/g, ' ')

test('backlog-execute runs the pre-review checks after verification and before it writes ## Outcome', () => {
  // The ORDER is the rule, not the presence: a sweep run before the work is
  // finished sweeps a diff that is not the diff, and a red proof written into
  // `## Outcome` after `move` has already archived the item proves nothing to
  // anyone. Positions are asserted against the document, so a section that
  // drifts below the archive steps fails here rather than being "still in the
  // file".
  const text = fs.readFileSync(EXECUTE_SKILL_MD, 'utf8')
  const step = text.indexOf('## Before you call it done')
  const verification = text.indexOf('superpowers:verification-before-completion')
  const outcome = text.indexOf('## Archive when verification proves it')
  assert.notEqual(step, -1, 'backlog-execute/SKILL.md lost the "Before you call it done" step')
  assert.notEqual(verification, -1, 'backlog-execute/SKILL.md no longer invokes verification-before-completion')
  assert.notEqual(outcome, -1, 'backlog-execute/SKILL.md lost the archive section')
  assert.ok(step < verification, 'the pre-review checks no longer sit with the verification step')
  assert.ok(verification < outcome, 'verification no longer precedes the `## Outcome` write')
})

test('backlog-execute states the contract sweep and the red proof, and why each one cannot be done by reading the diff', () => {
  // One assertion per rule, naming the rule rather than the string, so a
  // failure says which half was lost. The two "why" needles are the load-
  // bearing halves: a sweep scoped to the diff finds nothing (the stale
  // sentence is always in a file the diff did not touch), and a red proof
  // that never reverts anything is a test run, not a proof.
  const text = flat(EXECUTE_SKILL_MD)
  const RULES = [
    ['Contract sweep', 'the sweep itself'],
    ['Red proof', 'the red proof itself'],
    ['not over the diff', 'the sweep is over the repository text, not the diff'],
    ['confirm it fails', 'the red proof actually reverts and re-runs'],
    ['does not pin the change', 'a test that stays green is the finding, not a pass'],
    ['Never `git stash`', 'the stash stack is shared across worktrees and must not be used here'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(text.includes(needle), `backlog-execute/SKILL.md lost the rule: ${rule} (${needle})`)
  }
})

// The two line shapes are the entire contract between the skill that writes
// them and the agent that reads them. Pinned verbatim, from one table both
// suites below iterate, so neither side can be re-worded alone: that is the
// failure mode this whole mechanism exists to catch, applied to itself.
const OUTCOME_LINES = ['Contract sweep:', 'Red proof:']

test('backlog-execute writes the two fixed ## Outcome lines', () => {
  const text = flat(EXECUTE_SKILL_MD)
  for (const line of OUTCOME_LINES) {
    assert.ok(text.includes(line), `backlog-execute/SKILL.md lost the \`${line}\` Outcome line`)
  }
  // Both branches of each line, so a rewrite cannot drop the "nothing to
  // report" wording and leave a session with no honest way to say so — which
  // is how a fixed shape turns into a line nobody writes.
  const BRANCHES = ['Contract sweep: none found', 'Red proof: skipped']
  for (const branch of BRANCHES) {
    assert.ok(text.includes(branch), `backlog-execute/SKILL.md lost the empty-case branch: ${branch}`)
  }
})

test('backlog-reviewer reads both lines and calls a missing pair Important', () => {
  // Without this half the step is unenforced: a headless run has nobody to
  // notice it was skipped, and the reviewer is the only reader the executor's
  // `## Outcome` gets before the merge.
  const text = flat(REVIEWER_MD)
  for (const line of OUTCOME_LINES) {
    assert.ok(text.includes(line), `backlog-reviewer.md no longer names the \`${line}\` line`)
  }
  assert.ok(
    /missing or half-present pair is an Important finding\*\*/.test(text),
    'backlog-reviewer.md no longer treats a missing pair as an Important finding',
  )
})

// --- #627: the `## Verify` checklist groom writes and execute proves line by line ----------------------------------------------------------------------------
// The three line shapes are the contract between the skill that writes them into `## Outcome` and the agent that reads them, pinned from one table both sides
// iterate — the OUTCOME_LINES shape above, for the same reason: neither side can be re-worded alone.
const VERIFY_LINES = ['Verify <n>: pass', 'Verify <n>: fail', 'Verify: none on item']
const GROOM_TICK_MD = fileURLToPath(new URL('../../backlog-groom/references/backlog-tick.md', import.meta.url))
const VERIFY_CAPTURE_MD = fileURLToPath(new URL('../../backlog-capture/SKILL.md', import.meta.url))

test('backlog-execute writes one Verify line per ## Verify item, in the three fixed shapes', () => {
  const text = flat(EXECUTE_SKILL_MD)
  for (const line of VERIFY_LINES) {
    assert.ok(text.includes(line), `backlog-execute/SKILL.md lost the \`${line}\` Outcome line`)
  }
})

test('backlog-reviewer reads the Verify lines: a missing one is Important, a fail on a change offered as done is Critical', () => {
  const text = flat(REVIEWER_MD)
  for (const line of VERIFY_LINES) {
    assert.ok(text.includes(line), `backlog-reviewer.md no longer names the \`${line}\` line`)
  }
  assert.ok(
    /missing `Verify <n>:` line, or a count that does not match the `## Verify` items, is an Important finding/.test(text),
    'backlog-reviewer.md no longer calls a missing or miscounted Verify line Important',
  )
  assert.ok(
    /`Verify <n>: fail` line on a change offered as done is a Critical finding/.test(text),
    'backlog-reviewer.md no longer calls a failed Verify line on a change offered as done Critical',
  )
  assert.ok(
    text.includes('`Verify: none on item`, and its absence there is not a finding'),
    'backlog-reviewer.md no longer excuses an Outcome written before Verify existed',
  )
  // The contract-first paragraph and the unkept-promise rule both name the sections a promise can come from; Verify has to be one of them, or a reviewer could
  // not quote an unproved Verify line as the promise it breaks.
  const raw = fs.readFileSync(REVIEWER_MD, 'utf8')
  const start = raw.indexOf('\n## What you check, in this order\n')
  assert.ok(start !== -1, 'backlog-reviewer.md lost its `## What you check, in this order` section')
  const contract = raw.slice(start, raw.indexOf('\n## ', start + 1)).replace(/\s+/g, ' ')
  assert.ok(contract.includes('`## Done when`, `## Verify`'), 'the contract-first paragraph no longer reads `## Verify` before the diff')
  assert.ok(contract.includes('`## Done when` or `## Verify` promised'), 'the unkept-promise rule no longer lets a `## Verify` line be quoted')
})

test('backlog-execute treats any failed or unrunnable Verify line as failed verification', () => {
  const text = flat(EXECUTE_SKILL_MD)
  const RULES = [
    ['Any `Verify <n>: fail` means verification failed', 'a fail line takes the verification-failed path, never the archive'],
    ['Verify line this session cannot run', 'an unrunnable Verify line is named as a case'],
    ['is a `fail` with that reason — never skipped, never `pass`', 'an unrunnable Verify line is a fail, never skipped or passed'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(text.includes(needle), `backlog-execute/SKILL.md lost the rule: ${rule} (${needle})`)
  }
})

test('backlog-groom writes a 3–8 line ## Verify that is not part of groomed-ness, and the tick puts Assumptions after it and the Points line', () => {
  const groom = flat(GROOM_SKILL_MD)
  const RULES = [
    ['## Verify', 'groom writes a `## Verify` section'],
    ['3–8 lines', 'the 3–8 line bound'],
    ['Run each command once before you write its line', 'a check that passes without testing anything is caught by the groom, not published'],
    ['`## Verify` is not part of groomed-ness', 'Verify never decides groomed-ness'],
    ['`## Goal`, `## Plan`, `## Test cases`, `## Done when`, `## Verify`, `## Points`', 'a promoted task gets all six headings'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(groom.includes(needle), `backlog-groom/SKILL.md lost the rule: ${rule} (${needle})`)
  }
  assert.ok(!/all four task headings|all four answered/.test(groom), 'backlog-groom/SKILL.md still speaks of four task headings')
  const tick = flat(GROOM_TICK_MD)
  assert.ok(
    tick.includes('the last heading of the body, after `## Points`'),
    'backlog-groom/references/backlog-tick.md no longer puts `## Assumptions (unattended)` last, after `## Points`',
  )
})

const TICK_SKILL_MD = fileURLToPath(new URL('../../backlog-tick/SKILL.md', import.meta.url))

// The own-item skip is three files agreeing: tick.mjs decides (`planReview` on the groom verdict, `--own-item` in its args), the groom reference obeys the
// token, and the tick skill judges the groom's result by `planReview` rather than by "every plan is marked". tick.test.mjs pins that the token the tool prints
// is the one the reference names; these pins keep each file's half of the rule from being edited away.
test('backlog-groom omits the plan-review mark only on --own-item, and backlog-tick judges a groom by planReview', () => {
  const ref = flat(GROOM_TICK_MD)
  for (const [needle, rule] of [
    ['`--own-item`', 'the groom reads the --own-item token'],
    ['a files project writes the mark whatever the prompt carries', 'a files project marks regardless of the token'],
  ]) {
    assert.ok(ref.includes(needle), `backlog-groom/references/backlog-tick.md lost the rule: ${rule} (${needle})`)
  }
  assert.ok(flat(GROOM_SKILL_MD).includes('--own-item'), 'backlog-groom/SKILL.md lost the --own-item exception to the plan-review mark')
  const tick = flat(TICK_SKILL_MD)
  for (const [needle, rule] of [
    ['planReview: true', 'a marked plan is required only when the verdict says planReview: true'],
    ['planReview: false', 'a planReview: false groom is ok unmarked'],
    ['its plan is ready to execute', 'the final message for an unmarked own-item plan'],
  ]) {
    assert.ok(tick.includes(needle), `backlog-tick/SKILL.md lost the rule: ${rule} (${needle})`)
  }
  assert.ok(!tick.includes('marked plan-review'), 'backlog-tick/SKILL.md still claims every groom is marked plan-review')
})

// The session passes on only the flags this sentence names, so a flag `decide` knows and the sentence does not is one a schedule sets and the tick then drops.
test('backlog-tick passes --max-points through to decide', () => {
  const tick = flat(TICK_SKILL_MD)
  const passed = tick.slice(tick.indexOf("Pass the trigger's flags through unchanged"), tick.indexOf('and none it did not carry'))
  assert.ok(passed.includes('`--max-points S`'), `backlog-tick/SKILL.md does not pass --max-points through: ${passed}`)
})

test('backlog-capture gives a task the ## Verify slot after ## Done when, and a bug none', () => {
  const text = flat(VERIFY_CAPTURE_MD)
  assert.ok(
    text.includes('| task | `## Goal`, `## Plan`, `## Test cases`, `## Done when`, `## Verify` |'),
    'backlog-capture/SKILL.md task row no longer lists `## Verify` after `## Done when`',
  )
  assert.ok(
    text.includes('| bug | `## Symptom`, `## Repro`, `## Affects`, `## Cause`, `## Fix` |'),
    'backlog-capture/SKILL.md bug row changed — a fresh bug gets its Verify from groom, not capture',
  )
})

test('backlog-reviewer demotes prose-only drift to a tagged Minor, except where something acts on the text', () => {
  // #559: 23 of 62 measured fix loops were forced only by stale prose nothing acts on. The rule is scoped to the Severity section, because that is the
  // section the verdict is derived from — the same words anywhere else in the file would not decide a severity.
  // Sliced on the raw file's line-start headings and only then flattened: the section itself quotes `## Plan`, which a slice of the flattened text would
  // read as the next heading.
  const raw = fs.readFileSync(REVIEWER_MD, 'utf8')
  const start = raw.indexOf('\n## Severity, and what it decides\n')
  assert.ok(start !== -1, 'backlog-reviewer.md lost its `## Severity, and what it decides` section')
  const end = raw.indexOf('\n## ', start + 1)
  const severity = raw.slice(start, end === -1 ? undefined : end).replace(/\s+/g, ' ')
  assert.ok(severity.includes('Prose-only drift') || severity.includes('prose-only drift'), 'the Severity section no longer defines prose-only drift')
  assert.ok(/prose-only drift is \*\*Minor\*\*/.test(severity), 'the Severity section no longer makes other prose-only drift Minor')
  assert.ok(severity.includes('`drift: `'), 'the Severity section no longer names the literal `drift: ` tag /backlog-retro counts')
  for (const place of ['CLAUDE.md', '.claude/rules/', 'SKILL.md']) {
    assert.ok(severity.includes(place), `the Severity section no longer keeps severity for drift in \`${place}\`, a file a session acts on`)
  }
  assert.ok(severity.includes('tells a session to read'), 'the Severity section no longer keeps severity for a doc an instruction file sends a session to')
  assert.ok(severity.includes('own `## Plan` / `## Fix` promised'), 'the Severity section no longer excepts a text edit the item’s own plan promised')
})

// --- #568: the reviewer's spec axis, reading order and two lenses -----------------------------------------------------------------------------------------
// Four rules lifted from Relay's review skill into our one reviewer, without its eight parallel agents. Each case pins the rule where it decides something —
// the check list, the Output contract — so a later trim fails naming the rule it lost. Sections are sliced on the raw file's line-start headings and only then
// flattened, for the reason the drift case above gives. The Output contract quotes a whole report, headings and all, inside a fence, so that section is cut
// at the heading named after it rather than at the next `## `.
const reviewerSection = (heading, next = null) => {
  const raw = fs.readFileSync(REVIEWER_MD, 'utf8')
  const start = raw.indexOf(`\n${heading}\n`)
  assert.ok(start !== -1, `backlog-reviewer.md lost its \`${heading}\` section`)
  const end = next === null ? raw.indexOf('\n## ', start + 1) : raw.indexOf(`\n${next}\n`, start + 1)
  return raw.slice(start, end === -1 ? undefined : end).replace(/\s+/g, ' ')
}
const CHECKS_HEADING = '## What you check, in this order'

test('backlog-reviewer quotes the plan line an unkept-promise finding relies on', () => {
  const text = flat(REVIEWER_MD)
  assert.ok(text.includes('An unkept promise quotes the promise'), 'backlog-reviewer.md lost the rule that an unkept-promise finding quotes the item')
  assert.ok(text.includes('as `plan: "<quoted line>"`'), 'backlog-reviewer.md no longer spells the literal plan: "…" quote form')
  assert.ok(text.includes('A promise you cannot quote is not an unkept-promise finding'), 'backlog-reviewer.md lets a paraphrased promise stand as a finding')
})

test('backlog-reviewer files an unrequested behaviour change as a tagged bug Minor, never Critical/Important on that ground', () => {
  const text = flat(REVIEWER_MD)
  assert.ok(/a Minor of kind `bug`, its text starting with the literal tag `unrequested: `/.test(text), 'the unrequested change is no longer a `[bug]` Minor tagged `unrequested: `')
  assert.ok(text.includes('Being unrequested never makes a finding Critical or Important'), 'being unrequested can now raise a finding to Critical/Important')
  const contract = reviewerSection('## Output contract — the part that must not drift', '## Hard limits')
  assert.ok(contract.includes('[bug] unrequested: <text>'), 'the Output contract’s Minor entries no longer name the `unrequested: ` tag beside `drift: `')
  assert.ok(contract.includes('`drift: ` wins when both apply'), 'the Output contract no longer says which tag wins when drift and unrequested both apply')
})

test('backlog-reviewer still keeps behaviour-preserving refactors out of scope', () => {
  const checks = reviewerSection(CHECKS_HEADING)
  assert.ok(/Out of scope, deliberately: [^.]*refactors the item never asked for/.test(checks), 'the out-of-scope paragraph no longer excludes unasked refactors')
  assert.ok(checks.includes('a refactor that changes no behaviour is still not a finding'), 'the unrequested Minor now reads as making every unasked refactor a finding')
})

test('backlog-reviewer reads the Outcome last, as a claim and not evidence', () => {
  const checks = reviewerSection(CHECKS_HEADING)
  const rule = checks.indexOf('Read the item\'s contract first and its `## Outcome` last')
  assert.ok(rule !== -1, 'the check list no longer says to read `## Outcome` after checks 1–3')
  const check4 = checks.indexOf('4. **The executor\'s own checks.**')
  assert.ok(check4 !== -1, 'the check list lost check 4')
  assert.ok(rule < check4, 'the Outcome-last rule no longer comes before check 4, so it no longer governs how checks 1–3 are read')
  assert.ok(checks.includes('a claim, not evidence, for checks 1–3'), 'the Outcome is no longer named a claim rather than evidence for checks 1–3')
  assert.ok(checks.includes('Never withdraw a finding because the Outcome says the case was handled'), 'an Outcome sentence can now withdraw a finding')
})

test('backlog-reviewer runs a named silent-failure lens over every hunk', () => {
  const checks = reviewerSection(CHECKS_HEADING)
  const RULES = [
    ['The silent-failure lens', 'the lens is named'],
    ['a `catch` that is empty or only logs', 'the empty or log-only catch shape'],
    ['`|| true`, `2>/dev/null`', 'the suppressed-exit shape'],
    ['a fallback value on error that a caller cannot tell from a real result', 'the fallback-indistinguishable-from-a-result shape'],
    ['A deliberate swallow with a comment saying why', 'the deliberate-swallow exemption'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(checks.includes(needle), `backlog-reviewer.md lost the silent-failure rule: ${rule} (${needle})`)
  }
})

// The reviewer runs in every registered project, and this repo's own layout — a root CLAUDE.md with an `## Invariants` section — is the exception among them:
// others keep the file at `.claude/CLAUDE.md`, or call the section `## Code rules` or `## Global constraints`, or write bare bullets under no heading. A lookup
// that names one path and one heading finds nothing there and says nothing about it, which reads exactly like a change that broke no rule.
test('backlog-reviewer finds a repo\'s rules at either CLAUDE.md path and under any heading', () => {
  const checks = reviewerSection(CHECKS_HEADING)
  const RULES = [
    ['`<worktree>/CLAUDE.md` and `<worktree>/.claude/CLAUDE.md`', 'both places the file can sit'],
    ['read each one that exists', 'one file present does not end the search'],
    ['whatever heading it sits under, or none', 'a rule is found by what it says, not by its heading'],
    ['the `.claude/rules/*.md` whose `paths:` covers it', 'the path-scoped rule files are still opened per touched file'],
    ['how a session works', 'rules about the session, not the code, are left out'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(checks.includes(needle), `backlog-reviewer.md lost the rules lookup: ${rule} (${needle})`)
  }
  assert.ok(!checks.includes('work through its **Invariants** section'), 'the lookup is back to one heading, which most registered repos do not have')
})

// Reading every rule section means reading style rules too, and "breaking a rule is Critical" was written for invariants alone. Without the split, a repo whose
// rules are mostly conventions would get a `fix` verdict, and so a fix loop, for a misplaced file.
test('backlog-reviewer keeps Critical for invariants and hard limits, and grades a broken convention by its effect', () => {
  const checks = reviewerSection(CHECKS_HEADING)
  assert.ok(checks.includes('Breaking an invariant or a hard limit is Critical by default even when the code "works"'), 'a broken invariant is no longer Critical by default')
  assert.ok(checks.includes('A broken convention takes the severity its effect earns'), 'a broken convention is no longer graded by the Severity section')
  assert.ok(checks.includes('Important when a user or a caller meets it'), 'a broken convention a user can see may now pass as a Minor, and so as an approve')
  assert.ok(checks.includes('names the file and quotes the rule'), 'a broken-rule finding no longer has to quote the rule it relies on')
})

test('backlog-reviewer records which rule files it read, or that the repo has none', () => {
  const text = flat(REVIEWER_MD)
  assert.ok(text.includes('`rules read: <files>`'), 'the `## Checked and clean` record of the rules lookup is gone')
  assert.ok(text.includes('`rules read: none found`'), 'a repo with no rules is indistinguishable from a skipped check again')
})

test('backlog-reviewer runs a bounded git-history lens over deleted or rewritten lines', () => {
  const checks = reviewerSection(CHECKS_HEADING)
  const RULES = [
    ['The git-history lens', 'the lens is named'],
    ['delete or rewrite lines the base already had', 'the lens is limited to deleted or rewritten lines'],
    ['at most the 5 largest hunks per group', 'the cap of 5 hunks per group'],
    ['the no-hunch rule above stands', 'the no-hunch rule holds for a commit-message finding'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(checks.includes(needle), `backlog-reviewer.md lost the git-history rule: ${rule} (${needle})`)
  }
  const text = flat(REVIEWER_MD)
  assert.match(text, /git -C <worktree> log [^\n]*-L <start>,<end>:<path> <merge-base>/, 'backlog-reviewer.md lost the git log -L command the lens runs')
  assert.ok(text.includes('`git history: <n> hunks checked`'), 'the `## Checked and clean` record of the git-history lens is gone')
})

// #799: the two leaks a replay of 20 reviews found — a clean claim about a risk path nobody read twice, and a test called a pin that a one-token mutation of
// the code would leave green. `review.mjs merge` reads the `[risk]` tag, so its spelling and its cap are a contract, not a style.
test('backlog-reviewer tags risk-path clean claims and runs a test-mutation lens', () => {
  const checks = reviewerSection(CHECKS_HEADING)
  const CHECK_RULES = [
    ['The risk-path rule', 'the rule is named'],
    ['`[risk]`', 'a risk-path clean claim carries the tag merge reads'],
    ['all of nothing', 'the empty case is walked explicitly'],
    ['at most 3 per group', 'the cap on tagged claims'],
    ['a refuted one becomes an Important finding', 'what a wrong clean claim costs'],
    ['The test-mutation lens', 'the lens is named'],
    ['sibling field or set', 'the sibling-field mutation'],
    ['swapped an order or a comparison\'s operands', 'the swapped-order mutation'],
    ['dropped the filter or guard', 'the dropped-filter mutation'],
    ['on an empty input', 'the empty-input mutation'],
    ['`mutation lens: <n> pinned rules checked`', 'the record that the lens ran'],
    ['`mutation lens: no test files in this group`', 'the record that the lens had nothing to run on'],
  ]
  for (const [needle, rule] of CHECK_RULES) {
    assert.ok(checks.includes(needle), `backlog-reviewer.md lost the risk-claim or mutation-lens rule: ${rule} (${needle})`)
  }
  const text = flat(REVIEWER_MD)
  assert.ok(text.includes('- <path>:<line> — [risk] <'), 'the Output contract lost the grammar of a [risk] entry')
  assert.ok(text.includes('An untagged clean line is prose'), 'the Output contract no longer says an untagged clean line is not parsed')
})

test('backlog-reviewer gives itself no confidence score', () => {
  // #568 decided against a 0–100 confidence axis: #563's finding checker already gives each fresh Critical/Important an independent second look, and a
  // score the reviewer awards itself would be a weaker copy of that check. Bringing it back is a new decision, not a drift.
  assert.ok(!flat(REVIEWER_MD).includes('confidence:'), 'backlog-reviewer.md introduces a confidence: field, which #568 dropped in favour of the finding checker')
})

// --- #909: the sibling search groom records, the sweep execute reports, and the reviewer that reads it ------------------------------------------------------
// The most common reason a fixed problem came back in this repo was a missed site: the reported place was repaired and its copies were left. Three files
// agree on two line shapes to stop that — groom writes `Sibling search:` into `## Fix`, execute answers it with `Sibling sweep:` in `## Outcome`, the
// reviewer flags a missing answer. The sweep line is CONDITIONAL (only a bug that carries the search owes it), so it has a table of its own rather than a row
// in OUTCOME_LINES, whose "missing pair" assertions are about two lines every Outcome owes.
const EXECUTE_PR_MODE_MD = fileURLToPath(new URL('../../backlog-execute/references/pr-mode.md', import.meta.url))
const SIBLING_SEARCH_LINES = [
  'Sibling search: <command or query> — <n> sites, <f> fixed here, <l> left',
  'Sibling search: <command or query> — none found',
]
const SIBLING_SWEEP_LINES = ['Sibling sweep: <n> sites fixed (<paths>), <l> left', 'Sibling sweep: none found']

// One section of a prose file, from its heading to the next heading named, whitespace collapsed like `flat`. Both ends are asserted, so a renamed heading fails
// by name instead of handing the caller the rest of the file, where a phrase from some other section would satisfy the assertion.
const proseSection = (file, heading, next) => {
  const raw = fs.readFileSync(file, 'utf8')
  const start = raw.indexOf(`\n${heading}`)
  assert.notEqual(start, -1, `${file} lost its \`${heading}\` section`)
  const end = raw.indexOf(`\n${next}`, start + 1)
  assert.notEqual(end, -1, `${file} lost the \`${next}\` heading that ends \`${heading}\``)
  return raw.slice(start, end).replace(/\s+/g, ' ')
}
const planTheFix = () => proseSection(GROOM_SKILL_MD, '### Plan the fix', '### Reject')

// "Groom all open bugs" had no step of its own, so each session improvised one. On 2026-12-24 one of them handed 22 bugs to six subagents at more than twice
// the tokens per bug of the sessions that worked theirs in sequence, and it finished no sooner. Each rule below is a choice a session would otherwise make
// again, and a different way every time.
test('backlog-groom works several items in one session, in sequence, one claim at a time', () => {
  const section = proseSection(GROOM_SKILL_MD, '## Several items in one session', '## In a tracker project')
  const RULES = [
    ['in sequence, and never hand them to subagents', 'no fan-out'],
    ['before the next `start`', 'one claim at a time, never all of them up front'],
    ['a plan as deep as it would get alone', 'a batch does not thin the plans'],
    ['never a Reject', 'a section-wide trigger is not consent to reject an item'],
    ['ask about all of those in one round at the end', 'the open questions wait, and come together'],
    ['--as groom --next "', 'the ids still to come are published, or no other machine shows them as queued'],
    ['not come to yet', 'the list is what is left, not the whole group'],
    ["The last item's `start` leaves `--next` out", 'a list with nothing in it is not sent'],
    ['trust the store and not the summary', 'a compacted session re-reads what is done'],
    ['Under `[backlog-tick]` it never applies', 'a tick stays at one unit of work'],
    ['a `pr` groom takes one item per session', 'pr mode cuts one tree and one PR for one item'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `"Several items in one session" lost the rule: ${rule} (${needle})`)
  }
  // The section is only reached if the step that picks an item sends a session there before it claims anything.
  const pick = proseSection(GROOM_SKILL_MD, '## Pick an item', '## Several items in one session')
  assert.ok(pick.includes('"Several items in one session" below before the first `start`'), '"Pick an item" no longer points at the several-items section')
})

test('backlog-groom records a sibling search in both shapes, before it releases the marker', () => {
  const section = planTheFix()
  const stop = section.search(/backlog\.mjs" stop <id>/)
  assert.notEqual(stop, -1, '"Plan the fix" lost its `stop <id>` command')
  for (const line of SIBLING_SEARCH_LINES) {
    const at = section.indexOf(line)
    assert.notEqual(at, -1, `"Plan the fix" lost the shape: ${line}`)
    // A search written down after the release is one an interrupted groom never writes, on an item that already reads as finished.
    assert.ok(at < stop, `the shape comes after the \`stop <id>\` command: ${line}`)
  }
  const search = section.indexOf('Search the whole repository')
  assert.notEqual(search, -1, '"Plan the fix" no longer searches the whole repository for the cause')
  assert.ok(search < section.indexOf('Edit `## Cause` and `## Fix`'), 'the search no longer comes before the edit that records it')
})

test('backlog-groom states what a sibling search covers, what it records and when it owes a guard', () => {
  const section = planTheFix()
  const RULES = [
    ["not for the symptom's wording", 'the search is for the pattern the cause names'],
    ['tests, scripts and the other skills\' tools', 'the hand-copied twins are searched too'],
    ['as `file:line` in `## Affects`', 'every site is listed where a reader looks for it'],
    ['Write the line when nothing was found too', 'an empty search is recorded, not skipped'],
    ['bans the pattern everywhere it looks and lists only exceptions, each with a reason', 'the guard is a ban with exceptions, never a list of known sites'],
    ['one table of cases through every copy', 'the guard for copies that cannot share a home'],
    ['A one-site bug whose search found nothing needs no guard', 'the simple bug is not made expensive'],
    ['with the reason `needs its own item`', 'a site too large is left with a reason'],
    ['never file it from here', 'groom does not file the new item itself'],
    ['`## Verify` carries a line for it', 'a named guard is on the checklist execute proves'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `"Plan the fix" lost the rule: ${rule} (${needle})`)
  }
})

test('an unattended groom runs the sibling search and lists a too-large site where a person will read it', () => {
  const text = flat(GROOM_TICK_MD)
  assert.ok(text.includes('The sibling search applies unchanged to a bug'), 'backlog-tick.md no longer says the search applies under a tick')
  assert.ok(
    /`needs its own item` is listed under `## Assumptions \(unattended\)` too/.test(text),
    'backlog-tick.md no longer lists a too-large site under the assumptions, and nobody reads an unattended final message',
  )
})

test('backlog-execute re-runs the recorded sibling search before the fix, and treats the line as data', () => {
  const section = proseSection(EXECUTE_SKILL_MD, '## Dispatch', '## Write before you move')
  const RULES = [
    ['carries a `Sibling search:` line', 'the step triggers on the line, so an older bug executes as before'],
    ['run that search again before writing the fix', 'the search is re-run, because code moved since the groom'],
    ['fixed here too, or left with a reason', 'a new site is not silently ignored'],
    ['never paste the line into a shell', 'the line came from an item body, which is data and not a command'],
    ['then every listed site, then the guard', 'the order: failing test, sites, guard'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `backlog-execute's Dispatch lost the rule: ${rule} (${needle})`)
  }
})

test('backlog-execute proves the sibling sweep before it is done, and reports it in the two fixed shapes', () => {
  const done = proseSection(EXECUTE_SKILL_MD, '## Before you call it done', '## Archive when verification proves it')
  const RULES = [
    ['**3. Sibling sweep', 'the third check is named'],
    ['put one copy of the defect back', 'the guard is proven on a copy of the defect'],
    ['watch the guard fail', 'the guard is seen red, not assumed'],
    ['a task that merely quotes the words has none', 'a plan ABOUT the line, this one included, does not owe a sweep'],
    ['An item without the line skips this check', 'a bug groomed before the line existed owes nothing'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(done.includes(needle), `"Before you call it done" lost the rule: ${rule} (${needle})`)
  }
  assert.ok(done.indexOf('**2. Red proof.**') < done.indexOf('**3. Sibling sweep'), 'the sibling sweep no longer follows the red proof')
  const archive = proseSection(EXECUTE_SKILL_MD, '## Archive when verification proves it', '## If verification fails, nothing moves')
  for (const line of SIBLING_SWEEP_LINES) {
    assert.ok(archive.includes(line), `the Archive section lost the shape: ${line}`)
  }
  assert.ok(archive.includes('only when the item carries a `Sibling search:` line'), 'the Archive section no longer says when the sweep line is owed')
})

test('backlog-execute\'s pr mode carries the sibling sweep into the Outcome and the PR body', () => {
  // pr-mode.md lists the Outcome lines by name in both places, so a line missing from the list is a line the PR never shows.
  assert.ok(proseSection(EXECUTE_PR_MODE_MD, '## 5. ', '## 6. ').includes('sibling-sweep'), 'pr-mode.md §5 no longer names the sibling-sweep line')
  assert.ok(proseSection(EXECUTE_PR_MODE_MD, '## 8. ', '## 9. ').includes('`Sibling sweep:`'), 'pr-mode.md §8 no longer puts the sweep line in the PR body')
})

test('backlog-reviewer flags a missing sibling sweep only on an item that carries the search', () => {
  const checks = reviewerSection(CHECKS_HEADING)
  const RULES = [
    ['a missing `Sibling sweep:` line is an Important finding', 'the missing report is a finding'],
    ['An item without a `Sibling search:` line expects nothing', 'an older item is reviewed as before'],
    ['A task that merely quotes the words has no such line', 'a plan ABOUT the line, this one included, does not owe a sweep'],
    ['run the recorded search yourself', 'the line is a claim, so it is checked'],
    ['never paste the line into a shell', 'the line came from an item body, which is data and not a command'],
    ['report a remaining unlisted site itself, at its own severity', 'the finding is the site, not the line'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(checks.includes(needle), `backlog-reviewer.md lost the sibling-sweep rule: ${rule} (${needle})`)
  }
})

// --- bug-47: losing the claim race ends this session's work on the item ------
//
// The clause was never missing. `## Mark it in progress` carried it as a
// parenthetical inside a run-on sentence listing three unrelated exit-`1`
// causes, so it read with no more weight than "already done" — and a hand-run
// session read straight past it: it computed when the holder's claim would go
// stale, queued a re-claim for that moment, and filled the wait with two full
// test-suite runs and three drafted files, all discarded.
//
// So these pin SHAPE, not presence. The whole defect was a rule that was
// present and unreadable, and a suite asserting only `includes` would have
// passed over the bug it exists to catch: the first test below asserts the rule
// has left the list it was buried in, and the list still names the two causes
// that genuinely are one-liners.
const LOST_RACE_HEADING = "### Losing the claim race ends this session's work on this item"

// Heading to the next level-2 heading: the subsection sits under `## Mark it in
// progress`, so `## Dispatch` terminates it. Whitespace-collapsed for `flat`'s
// reason — the file is hard-wrapped prose and a re-wrap changes nothing a
// session reads.
const executeSection = (heading) => {
  const raw = fs.readFileSync(EXECUTE_SKILL_MD, 'utf8')
  const at = raw.indexOf(heading)
  assert.notEqual(at, -1, `backlog-execute/SKILL.md no longer has a "${heading}" section`)
  const end = raw.indexOf('\n## ', at)
  return raw.slice(at, end === -1 ? raw.length : end).replace(/\s+/g, ' ')
}

test('backlog-execute gives the lost claim race its own subsection, out of the exit-1 list', () => {
  const raw = fs.readFileSync(EXECUTE_SKILL_MD, 'utf8')
  const exit1 = raw.indexOf('Exit `1` here means')
  const heading = raw.indexOf(LOST_RACE_HEADING)
  assert.notEqual(exit1, -1, 'backlog-execute/SKILL.md lost the exit `1` reading of `start`')
  assert.notEqual(heading, -1, `backlog-execute/SKILL.md lost "${LOST_RACE_HEADING}"`)
  assert.ok(exit1 < heading, 'the lost-race subsection no longer follows the exit `1` sentence it was lifted out of')

  // The exit-`1` sentence keeps the two causes that are genuinely one-liners
  // and hands the third to the subsection. If the parenthetical comes back,
  // the rule is back to carrying the weight of "already done".
  const sentence = raw.slice(exit1, heading).replace(/\s+/g, ' ')
  assert.ok(!/working it twice/.test(sentence), 'the lost-race rule is a parenthetical inside the exit `1` list again')
  for (const cause of ['already done', 'out of scope']) {
    assert.ok(sentence.includes(cause), `the exit \`1\` sentence no longer names its "${cause}" cause`)
  }
})

test('backlog-execute forbids waiting out a foreign claim, in as many words', () => {
  // One assertion per rule, naming the rule rather than the string, so a
  // failure says which half was lost. Every needle here is a thing the session
  // in the bug actually did, or the belief that let it: a rule that does not
  // name the behaviour by name is the rule that was already there.
  const section = executeSection(LOST_RACE_HEADING)
  const RULES = [
    ["ends this session's work on this item", 'the rule itself — a lost race is terminal for this session'],
    ['Report the holder and stop', 'what to do instead'],
    ['schedule a retry', 'the retry the losing session queued for the staleness deadline'],
    ['wait out the staleness window', 'the wait itself, named'],
    ['read-only work', 'the work the wait was filled with'],
    ["a person's decision, not the session's", 'who owns the next attempt'],
    ['is not evidence the holder is dead', 'the enabling belief, from bug-46'],
    ['heartbeat age', 'the only liveness evidence that exists for a foreign claim'],
    ['Work it through to verification', 'the completion-shaped prompt this holds under'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `backlog-execute/SKILL.md lost the rule: ${rule} (${needle})`)
  }
})

test('backlog-execute reads the tracker refusal the same two ways backlog-groom does', () => {
  // One refusal, one reading. Groom's half is pinned by its own suite above;
  // this asserts execute states the same two cases with the same verdicts, so
  // a session that loaded either skill acts the same way on the same line.
  const section = executeSection(LOST_RACE_HEADING)
  const RULES = [
    ['heartbeat 12s ago', 'the refusal quoted, so a reader matches it to the line they just saw'],
    ['fifteen minutes', 'the staleness window the two cases split on'],
    ['`stop --abandon`', 'the stale case names the takeover it must NOT do first'],
    ['re-run `start`', 'the stale case names what it does instead'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `backlog-execute/SKILL.md lost the rule: ${rule} (${needle})`)
  }
})

test('backlog-execute refuses a held item, names both ways to clear it, and lets a --fix-rounds trigger through', () => {
  // The mark is the only thing that says a run stopped here for a person: the plan reads groomed and the issue is unclaimed.
  const section = executeSection('## The refusal gate')
  const RULES = [
    ['"hold":', 'the field in `show --json` the refusal reads'],
    ['a run stopped this item for a person — clear the hold first', 'the shared sentence'],
    ['`Clear hold`', "the board's way out"],
    ['`backlog.mjs unhold <id>`', "the terminal's way out"],
    ['`--fix-rounds`', 'the one trigger that may work on a held item'],
    ['"commentsUnread":true', 'an item whose comments are unread may be on hold, so it is refused too'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `backlog-execute/SKILL.md lost the rule: ${rule} (${needle})`)
  }
})

// --- execute's `pr` finish mode: which tree it commits in, and what it removes --
//
// `pr` mode is the first time `backlog-execute` runs `git add -A` and pushes, and both are safe only because of the tree they run in: one that holds this
// item's work and nothing else. The reference that says which tree that is, and what a refusal before any work may delete, is prose a session follows
// literally — so the two rules whose loss would be silent are pinned here, beside the other execute prose cases and for their reason (no suite in
// `backlog-execute/tools/` reads the skill's prose). Read, never imported.
//
// (a) Reuse. A rule that dropped "named branch" would let a detached `HEAD` through, with no branch to push; one that dropped the `<base>` refusal would
// let `git add -A` + commit land on the base itself — the one branch this mode never writes, and the case the orchestrator's `_base-<base>` tree presents.
// (b) Cleanup. Removing a tree the session did not make, or a branch that already carries commits, destroys somebody's work; the rule's limits are the rule.
const PR_MODE_MD = fileURLToPath(new URL('../../backlog-execute/references/pr-mode.md', import.meta.url))

// Heading to the next heading of the same or a higher level, whitespace-collapsed for `flat`'s reason.
const prModeSection = (heading) => {
  const raw = fs.readFileSync(PR_MODE_MD, 'utf8')
  const at = raw.indexOf(heading)
  assert.notEqual(at, -1, `backlog-execute/references/pr-mode.md no longer has a "${heading}" section`)
  const level = heading.match(/^#+/)[0].length
  const next = new RegExp(`\\n#{1,${level}} `, 'g')
  next.lastIndex = at + heading.length
  const end = next.exec(raw)
  return raw.slice(at, end ? end.index : raw.length).replace(/\s+/g, ' ')
}

// task: the reviewer config flags ride the finish clause. `--review-*` are read in the same pass as `--auto-merge`/`--fix` and are meaningful only beside
// `--finish pr`, because the review they configure is pr-mode §7's. Without the refusal a bare `--review-mode split` would be silently ignored.
test('backlog-execute reads review flags only beside --finish pr', () => {
  const text = flat(EXECUTE_SKILL_MD)
  const at = text.indexOf('## Finish mode')
  assert.notEqual(at, -1, 'backlog-execute/SKILL.md lost its Finish mode section')
  const next = text.indexOf(' ## ', at + 5)
  const section = text.slice(at, next === -1 ? text.length : next)
  assert.ok(section.includes('--review-mode'), 'Finish mode no longer names --review-mode')
  assert.ok(/`--review-\*` flags? (?:are|is) read in the same pass[^.]*only beside `--finish pr`/.test(section), 'Finish mode lost the beside---finish-pr rule for review flags')
  assert.ok(/`--review-[^`]*` without `--finish pr`[^.]*stop and name that rule/.test(section), 'Finish mode no longer refuses a review flag without --finish pr')
})

// pr-mode §7 hands the review to the shared procedure rather than describing the dispatch: a third copy of the steps is a third, drifting, review.
test('pr-mode §7 follows the review procedure', () => {
  const raw = fs.readFileSync(PR_MODE_MD, 'utf8')
  const section = prModeSection('## 7. Review')
  assert.ok(section.includes('skills/backlog-review/references/procedure.md'), 'pr-mode §7 no longer follows the review procedure')
  assert.ok(section.includes('scope --previous'), 'pr-mode §7 fix rounds no longer re-review through scope --previous')
  assert.ok(!raw.includes('it diffs `<base>...<branch>`'), 'pr-mode.md describes the reviewer dispatch itself again')
})

// An incomplete review and an empty diff are both "nothing was proven", and a PR after either would offer unreviewed work for merge. Since #834 a tracker
// branch is already on the remote by then, so the stop is "open no PR", not "do not push": the pushed commits stay for the next session to continue from.
test('pr-mode §7 opens no PR on incomplete coverage or an empty diff', () => {
  const section = prModeSection('## 7. Review')
  assert.ok(section.includes('"verdict":"incomplete"'), 'pr-mode §7 no longer names the incomplete verdict')
  assert.ok(section.includes('"files":0'), 'pr-mode §7 no longer names the empty-diff scope result')
  assert.ok(/open no PR/i.test(section), 'pr-mode §7 no longer says open no PR')
})

// review.mjs exiting 1 hands the session an error line and no verdict; without its own branch nothing stopped §8 from opening a PR on an unreviewed commit.
test('pr-mode §7 opens no PR when scope or merge exits 1', () => {
  const section = prModeSection('## 7. Review')
  assert.ok(section.includes('`scope` or `merge` exits `1`'), 'pr-mode §7 no longer has a branch for scope or merge exiting 1')
  assert.ok(/exits `1`[^→]*→ \*\*open no PR\.\*\*/.test(section), 'pr-mode §7 no longer refuses the PR when scope or merge exits 1')
})

// #834: a session that died mid-review (#828, a usage limit) left its work as local commits on one machine, and the machine that retired the stale claim
// redid the item from scratch. A tracker branch is pushed right after each commit, so whoever wins the claim next can continue from it. A files project has
// no cross-machine claim and keeps pushing only in §8.
test('pr-mode §6 pushes a tracker branch before review', () => {
  const section = prModeSection('## 6. Commit')
  assert.ok(section.includes('git push -u origin <branch>'), 'pr-mode §6 no longer pushes the branch right after the commit')
  assert.ok(section.includes('heartbeat <id>'), 'pr-mode §6 no longer heartbeats before its push')
  assert.ok(/tracker project/i.test(section), 'pr-mode §6 no longer scopes the early push to a tracker project')
  assert.ok(section.includes('files project pushes nothing'), 'pr-mode §6 no longer says a files project pushes nothing before §8')
  assert.ok(section.includes('-m "Execute-Base: <base>"'), 'pr-mode §6 commits no longer carry the Execute-Base trailer the takeover checks')
})

// The same reason for every fix commit: a fix round left local is a fix round the next machine redoes.
test('pr-mode §7 pushes each tracker fix commit', () => {
  const section = prModeSection('## 7. Review')
  assert.ok(section.includes('git push origin <branch>'), 'pr-mode §7 no longer pushes a tracker fix commit')
  assert.ok(section.includes('heartbeat <id>'), 'pr-mode §7 no longer heartbeats before a fix-commit push')
})

// The other half of the early push: the session that wins a stale claim reads the remote for `execute/<id>` and merges it, instead of starting over.
// A failure to read the remote fails closed, a conflict is never resolved here, and a reused tree (another branch name) is never taken over.
test('pr-mode §3 takes over a pushed execute branch', () => {
  const section = prModeSection('## 3. Pick an item')
  const RULES = [
    ['ls-remote --exit-code --heads origin refs/heads/execute/<id>', 'the remote is read for a pushed execute branch'],
    ['--no-edit origin/execute/<id>', 'the pushed branch is merged into the fresh tree'],
    ['merge -m "<subject>"', 'the takeover merge carries §6’s subject, so a merge commit never titles the PR (#838 review F1)'],
    ["grep -qxF 'Execute-Base: <base>'", 'a pushed branch not cut from this base is refused before the merge (#838 review F2)'],
    ['fetch origin <base> execute/<id>', 'the takeover fetches the remote base too, so a stale local base does not read as another base (#838 review F4)'],
    ['--not <base> origin/<base>', 'the base check excludes the remote base as well as the local one (#838 review F4)'],
    ['merge-base --is-ancestor', 'a local base behind the pushed branch’s fork point fails closed with a pull reason (#838 review F4)'],
    ['merge --abort', 'a takeover conflict is aborted, never resolved'],
    ['Continued from origin/execute/<id>', 'the Outcome names the branch the session continued from'],
    ['reused tree', 'a reused tree is never taken over'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `pr-mode §3 lost the takeover rule: ${rule} (${needle})`)
  }
  // #838 review F3: git parses trailers from the last paragraph only, so a `Co-Authored-By:` paragraph after `-m "Execute-Base: <base>"` hides it from
  // `%(trailers:…)` and every legitimate takeover would fail closed. The check reads the body line instead.
  assert.ok(!section.includes('%(trailers:'), 'pr-mode §3 checks Execute-Base by trailer parsing, which an attribution paragraph after it defeats')
})

// #838 review F5: the `review` write-route paragraph said the label goes on "right after a successful push, PR or not". Since #834 a tracker branch is
// pushed at §6 and after every fix round while the claim is still held, and the label goes on only after §8's push — a session reading the old sentence
// would label an early push and block the takeover the push exists for.
test('invariants.md puts the in-review label after the PR push, not any push', () => {
  const doc = fs.readFileSync(fileURLToPath(new URL('../../../docs/subsystems/invariants.md', import.meta.url)), 'utf8')
  assert.ok(!doc.includes('right after a successful push, PR or not'), 'invariants.md still labels every push in-review')
  assert.ok(doc.includes('after §8’s push'), 'invariants.md no longer says the in-review label goes on after §8’s push')
})

// Pushing earlier means pushing more often, and the race with a session that lost its claim is settled by the remote rejecting a non-fast-forward — which
// holds only while nothing in the file ever forces.
test('pr-mode never force-pushes', () => {
  const raw = fs.readFileSync(PR_MODE_MD, 'utf8')
  const forced = raw.split('\n').filter((line) => /git push[^\n]*(--force|--force-with-lease|\s-f\b|\s\+)/.test(line))
  assert.deepEqual(forced, [], 'pr-mode.md has a git push line that forces')
  assert.ok(raw.includes('Never force-push'), 'pr-mode.md no longer says never force-push')
})

// #834: a Minor fixed in a fix round touches a file whose group already approved, `scope --previous` re-runs that group, and #828 paid ~199k billable tokens
// re-reviewing wording fixes. A fix round fixes the Critical/Important lines `merge` printed and nothing else.
test('pr-mode §7 fixes no Minor in a fix round', () => {
  const section = prModeSection('## 7. Review')
  assert.ok(section.includes('never a Minor'), 'pr-mode §7 no longer keeps Minors out of a fix round')
  assert.ok(!section.includes('Fix exactly what the findings name'), 'pr-mode §7 fixes every finding again, Minors included')
})

// The Minors a fix round skips still reach the person: §8 copies them into the PR body by shell, only when `merge` counted any.
test('pr-mode §8 forwards open Minors to the PR body', () => {
  const section = prModeSection('## 8. Push, open the PR')
  assert.ok(section.includes('## Minor findings (not fixed)'), 'pr-mode §8 no longer forwards the open Minors to the PR body')
  assert.ok(section.includes('<details>'), 'pr-mode §8 no longer folds the forwarded Minors into a details block')
  assert.ok(section.includes('`minor`'), 'pr-mode §8 no longer conditions the Minor section on merge’s minor count')
})

// A tracker session that stops for good leaves its pushed branch on the remote; the Outcome comment says where, so the next session or a person knows what
// it inherits.
test('pr-mode §7 stop names the pushed branch', () => {
  const section = prModeSection('## 7. Review')
  assert.ok(section.includes('origin/execute/<id>'), 'pr-mode §7 no longer names the pushed branch in a tracker stop')
})

test('pr mode reuses only a clean linked worktree on a named branch that is not the base', () => {
  const section = prModeSection('### Reuse the tree you started in')
  const RULES = [
    ['linked worktree', 'only a linked worktree is reusable — never the main checkout'],
    ['named branch', 'the reused tree must have HEAD on a named branch'],
    ['A detached `HEAD` is never reused', 'a detached HEAD has no branch to push or open a PR from'],
    ['A tree checked out on `<base>` is never reused', 'committing there would commit to the base itself'],
    ['`git status --porcelain` prints nothing', 'clean means no uncommitted or untracked change'],
    ['`git rev-list --count <base>..HEAD` prints `0`', 'no commits of its own beyond the base'],
    ['git merge --ff-only <base>', 'a reused tree behind the base is fast-forwarded first'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `pr-mode.md lost the reuse rule: ${rule} (${needle})`)
  }
})

test('pr mode cleans up after a refusal only what this session made, and never a reused tree', () => {
  const section = prModeSection('### A refusal before any work leaves nothing behind')
  const RULES = [
    ['only the tree and the branch this session made', 'the cleanup is limited to what this session created'],
    ['only while the branch has no commits beyond `<base>`', 'a branch carrying commits is never deleted'],
    ['A reused tree is never removed', 'a worktree the session found and reused is not its to remove'],
    ['the refusal message says so', 'the person is told what was removed'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(section.includes(needle), `pr-mode.md lost the cleanup rule: ${rule} (${needle})`)
  }
})

// (c) Temp files. One machine-wide `<tmpdir>/backlog-execute/<id>-…` namespace collides across projects — issue numbers and `task-N` ids repeat — so two
// concurrent pr-mode sessions in different repos would overwrite each other's Outcome, snapshot, PR body and review report. One `mktemp -d` per session.
test('pr mode keeps every temp file in one per-session directory', () => {
  const text = fs.readFileSync(PR_MODE_MD, 'utf8')
  assert.ok(/mktemp -d "[^"\n]*\/<id>-XXXXXX"/.test(text), 'pr-mode.md no longer makes a per-session temp directory with mktemp -d')
  assert.ok(text.includes('/backlog-execute"'), 'pr-mode.md no longer roots its per-session temp directories under <tmpdir>/backlog-execute')
  assert.ok(!/<tmp>\/<id>-/.test(text), 'pr-mode.md names a temp file by id directly under the shared directory again — two projects can collide there')
})

// (d) The exclude list. The common git dir's `info/exclude` is shared with the person's main checkout and nobody cleans it, so any line this flow adds
// silently hides that path from `git status` and `git add -A` there too. Only the orchestrator's two lines go in; anything else is deleted, or stops the flow.
test('pr mode adds only .worktrees/ and node_modules to info/exclude', () => {
  const section = prModeSection('### Set the new tree up')
  assert.ok(section.includes('Nothing else goes on that list'), 'pr-mode.md no longer limits info/exclude to its two lines')
  assert.ok(!/goes onto the same exclude list/.test(fs.readFileSync(PR_MODE_MD, 'utf8')), 'pr-mode.md tells the session to exclude its own scratch files again')
  const commit = prModeSection('## 6. Commit')
  assert.ok(commit.includes('cannot be told apart from the work'), 'pr-mode.md no longer stops on an untracked path it cannot attribute')
})

// --- execute continues parked work: `--continue-from`, `--fix-rounds`, `--open-with-findings` --------------------------------------------------------
//
// The three flags `backlog-resolve` types for a parked item. Each one loosens a rule pr mode otherwise holds without exception — an `execute/<id>` that
// already exists is a stop, two fix rounds are the most, a `fix` verdict opens no PR — so what is pinned here is both halves: what the flag allows, and that
// nothing is loosened without it. A flag refused quietly, or read in a mode that cannot honour it, would do the ordinary thing under the caller's belief
// that it did the other one.
const CONTINUE_FROM_MD = new URL('../../backlog-execute/references/continue-from.md', import.meta.url)

const assertRules = (text, file, rules) => {
  for (const [needle, rule] of rules) assert.ok(text.includes(needle), `${file} lost the rule: ${rule} (${needle})`)
}

test('backlog-execute refuses each parked-work flag where it cannot be honoured, by name', () => {
  assertRules(proseSection(EXECUTE_SKILL_MD, '## Finish mode', '## Pick an item'), 'backlog-execute/SKILL.md Finish mode', [
    ['`--continue-from <branch>`, `--fix-rounds <n>` and `--open-with-findings` are read in the same pass', 'the three flags are read once, with the others'],
    ['Any of the three without `--finish pr`, or in a files project → stop and name that rule', 'each flag needs pr mode and a tracker project'],
    ["`--continue-from` takes `backlog/<id>` or `execute/<id>` with this item's own id; any other value → stop", 'the branch is one of two, and this item’s'],
    ['`--fix-rounds` outside 1 to 6 → stop, except `0` beside `--open-with-findings`', 'the range, and the one case for 0'],
    ['`--open-with-findings` without `--fix-rounds 0` → stop', 'opening with findings means no more loops'],
    ['`--open-with-findings` beside `--auto-merge` or `--low-risk-auto-merge` → stop', 'a PR with known findings is never armed to merge itself'],
    ['Under an `[orchestrator-run` marker all three are ignored', 'a run owns its own rounds and its own git'],
    ['references/continue-from.md', 'the reference that holds the first flag’s flow is named'],
    ['never read it without the flag', 'an ordinary run does not pay for the reference']
  ])
})

test('pr-mode keeps its rules when none of the parked-work flags is there', () => {
  assertRules(prModeSection('### Otherwise, cut a new one'), 'pr-mode §2', [
    ['already exists → stop and say so. Never reuse it from here and never delete it', 'an execute branch that exists still stops an ordinary run'],
    ['Only `--continue-from execute/<id>` lifts this', 'the one flag, and the one value of it, that lifts the stop']
  ])
  assertRules(prModeSection('## 4. Verification fails'), 'pr-mode §4', [
    ['**no commit, no push, no PR.**', 'red still stops an ordinary run at once'],
    ['With `--fix-rounds <n>` and a round left, a red check is a fix round instead (§7)', 'the flag is what makes red a round']
  ])
  assertRules(prModeSection('## 7. Review'), 'pr-mode §7', [
    ['a fix round, at most two', 'two rounds stay the limit without the flag'],
    ['Without `--fix-rounds` nothing in this paragraph applies', 'the shared count belongs to the flag alone']
  ])
})

test('pr-mode §3 leaves the takeover check out when the branch was already chosen', () => {
  assertRules(prModeSection('## 3. Pick an item'), 'pr-mode §3', [
    ['With `--continue-from` this whole check is skipped', 'the caller chose the branch, so the remote is not asked for another'],
    ['An item carrying `inReview: true` is refused by the gate in either mode', 'the in-review refusal stands, flag or not']
  ])
})

test('pr-mode §7 counts red checks and review findings in one number under --fix-rounds', () => {
  assertRules(prModeSection('## 7. Review'), 'pr-mode §7', [
    ['one count for red checks and review findings, starting at zero in this session', 'one shared count, from zero'],
    ['fix loop <k> of <n>', 'each round is announced'],
    ['Red with no round left opens no PR', 'a red check never becomes a PR'],
    ['Never a second count, and never a round beyond `<n>`', 'no counter resets between build and review']
  ])
})

test('pr-mode opens a PR with known findings only on the flag, green checks and a real verdict', () => {
  assertRules(prModeSection('## 7. Review'), 'pr-mode §7', [
    ['With `--open-with-findings`, a `"verdict":"fix"` with every check green goes to §8 instead', 'green and fix opens the PR'],
    ['Red checks still open nothing', 'the flag does not cover a red check'],
    ['an incomplete review, or no verdict at all, still opens nothing', 'the flag does not cover a review that proved nothing']
  ])
  assertRules(prModeSection('## 8. Push, open the PR'), 'pr-mode §8', [
    ['a `## Open findings` section above `## Outcome`', 'the findings come first in the PR body'],
    ['every open Critical and Important line', 'all of them, not a pick'],
    ['marked `new`', 'a finding the person had not seen when they said yes is told apart'],
    ['Continued from <branch> at <sha>', 'the PR body names the work it continues']
  ])
  assertRules(prModeSection('## 9. Leave the tree'), 'pr-mode §9', [
    ['Continued from <branch> at <sha>', 'the final message names it too']
  ])
})

test('continue-from.md: a first press carries the parked change in as one commit on a fresh base', () => {
  assertRules(proseSection(CONTINUE_FROM_MD, '## From `backlog/<id>`', '## From `execute/<id>`'), 'continue-from.md', [
    ['worktree add <root>/.worktrees/execute-<id> -b execute/<id> origin/<base>', 'the tree is cut from the fetched base'],
    ['never local `<base>`', 'every place that measures against the base measures against the same commit'],
    ['`execute/<id>` already exists, here or on origin → stop and say so', 'naming the parked branch while an earlier attempt exists is refused'],
    ['carry.mjs" apply <id> --from backlog/<id> --base <base> --into <tree>', 'the one command that brings the change in'],
    ['**one commit**', 'the parked history does not come along'],
    ['continued from backlog/<id> at <sha>, tree <tree>', 'a later press can tell what this one took over'],
    ['Execute-Base: <base>', 'a later takeover on another machine still accepts the branch'],
    ['green skips the build and goes to a full review; red continues the work', '§3 step 4 decides from there'],
    ['When one is not mechanical, put the tree back and remove it', 'an empty execute branch left behind would read as an earlier attempt'],
    ['The parked worktree, its index and its branch are never changed', 'the parked work is read, never touched']
  ])
})

test('continue-from.md: a second press never cuts, never squashes, and merges the fetched base in', () => {
  assertRules(proseSection(CONTINUE_FROM_MD, '## From `execute/<id>`', '## What the PR and the last message say'), 'continue-from.md', [
    ['Never cut, never squash', 'an earlier attempt is continued as it is'],
    ['add it again when it is gone', 'a removed tree is no reason to start over'],
    ['Commit what lies uncommitted there first', 'edits left in that tree are this flow’s own'],
    ["§3's `Execute-Base:` proof", 'the pushed copy is proved before it is merged'],
    ['neither contains the other → stop', 'two diverged copies were a question for the caller'],
    ['merge -m "<subject>" -m "Execute-Base: <base>" --no-edit origin/<base>', 'the merge can title the PR and passes a later takeover'],
    ["not §3's takeover merge", 'the merge that never resolves a conflict is another one'],
    ['merge --abort', 'a conflict that is not mechanical is aborted'],
    ['ends the session with the paths', 'and the caller is told where']
  ])
})

test('continue-from.md: the PR and the last message name the branch and the commit', () => {
  const text = flat(CONTINUE_FROM_MD)
  assertRules(text, 'continue-from.md', [
    ['git -C <root> fetch origin <base>', 'the base is fetched, because the local one may lack the code the item was built on'],
    ['pr-resolve/references/classify.md', 'mechanical means what pr-resolve says it means'],
    ['or that this session is not sure about** → resolve nothing', 'one doubtful hunk stops the whole carry'],
    ['Use that commit, never local `<base>`, wherever', 'every rule that measures against the base measures against the fetched one'],
    ['Continued from <branch> at <sha>', 'the one line both carry'],
    ['The refusal gate stays as it is, `in-review` included', 'the flag lifts no gate']
  ])
  const raw = fs.readFileSync(CONTINUE_FROM_MD, 'utf8')
  assert.deepEqual(raw.split('\n').filter((l) => /git push[^\n]*(--force|\s-f\b|\s\+)/.test(l)), [], 'continue-from.md has a git push line that forces')
})

// --- task-44: the orchestrator hands the reviewer its base -------------------
//
// Another two-files-one-contract seam, the same shape as the pair above and
// living here for the same reason: `backlog-orchestrate/SKILL.md` §7 composes
// the dispatch and `agents/backlog-reviewer.md` declares what it expects, and
// a suite reading only one half cannot catch them drifting apart.
//
// What makes this one worth pinning rather than trusting: if the orchestrator
// stops handing `base`, or the reviewer goes back to a literal `main`, nothing
// fails and nothing errors. The reviewer simply diffs against the wrong ref on
// a `--base` run and reviews that branch's entire divergence from `main` as
// though it were one item's work — a much larger diff that still reads like a
// legitimate one, approved or rejected on content this item's author never
// wrote. Silent, and only on the runs the feature exists for.

test('backlog-orchestrate hands the reviewer a base and the reviewer diffs against it', () => {
  const skill = flat(ORCHESTRATE_SKILL_MD)
  const reviewer = flat(REVIEWER_MD)

  assert.ok(/- `base` — this run's base branch/.test(skill), 'backlog-orchestrate/SKILL.md §7 no longer hands the reviewer a base')
  assert.ok(/\*\*`base`\*\* —/.test(reviewer), 'backlog-reviewer.md no longer declares a base among the fields the dispatch gives it')

  // The diff commands are the whole point of the field, so they are asserted
  // directly rather than inferred from the field being mentioned.
  assert.ok(reviewer.includes('git -C <worktree> diff <from> <to>'), 'backlog-reviewer.md no longer takes its diff between the manifest\'s from and to')
  assert.ok(
    !/git -C <worktree> diff main\.\.\.<branch>/.test(reviewer),
    'backlog-reviewer.md still has a diff hardcoded against main — on a --base run that reviews the wrong change set',
  )
  assert.ok(
    !/git -C <worktree> log --oneline main\.\./.test(reviewer),
    'backlog-reviewer.md still has a log hardcoded against main',
  )

  // Both halves must agree on the count, or the reviewer's own "if any is
  // missing, stop" rule silently stops checking for one of them.
  assert.ok(/Five fields, always/.test(reviewer), 'backlog-reviewer.md no longer says how many fields the dispatch gives it')
  assert.ok(/If any of the five is missing/.test(reviewer), "backlog-reviewer.md's missing-field rule no longer matches its own field count")
})

// --- backlog-review: the grouped reviewer, its procedure and the standalone skill ---------------------------------------------------------------------
//
// Three files and one tool agree on a report grammar and a dispatch shape, and nothing but these cases reads all of them: `review.mjs merge` parses what
// the agent writes (`## Coverage`, `anchor:`, `## Earlier findings`), `procedure.md` is the only description of how groups are dispatched and merged, and
// `backlog-review/SKILL.md` is the one entry point that may offer to fix. A section the agent stops writing is not an error anywhere — `merge` reads an
// absent `## Coverage` as every file uncovered and an absent `anchor:` as `(unanchored)` — so the drift shows up only as reviews that never approve.
// The `<base>...<branch>` pairing the old diff-string stood for is pinned in `review.test.mjs` (`full from is the merge base with the given base`).
const REVIEW_SKILL_MD = fileURLToPath(new URL('../../backlog-review/SKILL.md', import.meta.url))
const REVIEW_PROCEDURE_MD = fileURLToPath(new URL('../../backlog-review/references/procedure.md', import.meta.url))

test('backlog-reviewer reports coverage, anchors and earlier findings', () => {
  const text = flat(REVIEWER_MD)
  const RULES = [
    ['## Coverage', 'the per-file coverage section merge counts'],
    ['anchor:', 'the quoted-code anchor line on every Critical/Important'],
    ['## Earlier findings', 'the resolved/open marks for earlier findings'],
    ['not checked: no Outcome', 'outcome: none skips check 4 instead of raising it'],
    ['never read a tree other than the one given', 'the tree rule that replaced "never review the main tree"'],
    ['any file', 'a group may raise a finding about any file'],
    ['full severity', 'a finding outside the group keeps its full severity'],
    ['[<kind>] <text>', 'a Minor entry carries its kind tag (#531)'],
    ['`bug`', 'the bug Minor kind'],
    ['`test`', 'the test Minor kind'],
    ['`docs`', 'the docs Minor kind'],
    ['`trivial`', 'the trivial Minor kind'],
    ['counted as `bug`', 'an untagged Minor counts as bug'],
    ['with the reproducing input or state named in the finding, is Important — never Minor', 'a reachable bug is Important, never Minor'],
    ['an earlier Minor marked `open` does not change the verdict', 'an earlier Minor left open never makes fix'],
    ['an earlier Critical or Important finding you mark `open`, means `verdict: fix`', 'only an open earlier Critical/Important makes fix'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(text.includes(needle), `backlog-reviewer.md lost the rule: ${rule} (${needle})`)
  }
  for (const gone of ['<base>...<branch>', '<base>..<branch>', 'The main tree is not yours']) {
    assert.ok(!text.includes(gone), `backlog-reviewer.md still says ${gone} — the diff is <from> <to> from the manifest`)
  }
})

test('the review procedure dispatches every group in one message and retries coverage once', () => {
  const text = flat(REVIEW_PROCEDURE_MD)
  const RULES = [
    ['in one message', 'every group is dispatched in one message'],
    ['review.mjs scope', 'the procedure starts with scope'],
    ['review.mjs merge', 'the reports go back through merge'],
    ['--retry', 'one coverage retry, merged with --retry'],
    ['--fallback', 'a refused model or effort is recorded with --fallback'],
    ['item file path', 'the item reaches the reviewer'],
    ['outcome: none', 'an item without ## Outcome is dispatched with outcome: none'],
    ['--previous', 'the re-review branch scopes against the latest manifest'],
    ['--carried', "a re-review passes the other groups' reports as carried"],
    ['backlog-finding-checker', 'each new finding is checked by its own agent'],
    ['--checks', 'the second merge takes the check files'],
    ['claims.json', 'the clean claims to check are read from the file merge wrote'],
    ['kind: claim', 'a checker is told it was handed a clean claim'],
    ['"claimsRefuted"', 'merge stdout counts the refuted clean claims'],
    ['`approve` included', 'the check step runs on an approve too'],
    ['.check-C<n>.md', 'a claim has its own check path'],
    ['## 4b', 'the check step sits between the retry and the re-review without renumbering §5'],
    ['Minor [<kind>]: <text>', 'an earlier Minor is dispatched with its kind and no anchor'],
    ['"minorByKind"', 'merge stdout counts Minors per kind'],
    ['"minorCarried"', 'merge stdout counts the Minors carried from earlier rounds'],
    ['"minorUntouched"', 'merge stdout counts the carried Minors no reviewer re-read'],
    ['"minorResolved"', 'merge stdout counts the earlier Minors resolved'],
    ['kinds a person chose to fix', 'the caller reads only the chosen kinds of ## Minor'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(text.includes(needle), `procedure.md lost the rule: ${rule} (${needle})`)
  }
  assert.ok(
    /`model` and `effort` as the Agent tool's own `model` and `effort` parameters/.test(text),
    "procedure.md no longer passes a group's model and effort as the Agent tool's own parameters",
  )
})

// The checker's half of the check pass (#558): `review.mjs merge --checks` parses its first two lines, so the grammar is as binding as the reviewer's.
const FINDING_CHECKER_MD = fileURLToPath(new URL('../../../agents/backlog-finding-checker.md', import.meta.url))

test('backlog-finding-checker confirms or refutes one finding and writes nothing else', () => {
  const raw = fs.readFileSync(FINDING_CHECKER_MD, 'utf8')
  const front = /^---\n([\s\S]*?)\n---\n/.exec(raw)?.[1] ?? ''
  assert.match(front, /^name: backlog-finding-checker$/m, 'the agent is addressed as backlog-manager:backlog-finding-checker')
  assert.match(front, /^model: sonnet$/m, 'the checker runs on Sonnet, fixed in its frontmatter')
  const text = flat(FINDING_CHECKER_MD)
  const RULES = [
    ['check: confirmed', 'a confirmed finding is written as check: confirmed'],
    ['check: refuted', 'a refuted finding is written as check: refuted'],
    ['evidence:', 'the second line carries the evidence'],
    ['never raise a new finding', 'the checker judges one claim and raises nothing new'],
    ['"I cannot tell" is `confirmed`', 'doubt keeps the finding'],
    ['Never write inside the worktree or the repo', 'the check file never lands in the diff under review'],
    ['kind: claim', 'a clean claim is dispatched under its own kind'],
    ['Checking a clean claim', 'the polarity of a claim has its own section'],
    ['names the input or state', 'a claim is refuted only with the input that makes it false'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(text.includes(needle), `backlog-finding-checker.md lost the rule: ${rule} (${needle})`)
  }
})

test('backlog-review offers to fix and commits nothing', () => {
  const text = flat(REVIEW_SKILL_MD)
  const RULES = [
    ['`Fix Critical and Important`', 'the Critical/Important fix option'],
    ['`Fix Critical/Important + Minor bug, test, docs`', 'the middle tier: Minor bug, test and docs'],
    ['`Fix all, including trivial Minor`', 'the fix-everything option'],
    ["`Don't fix`", 'the decline option'],
    ['Exactly one fix option carries ` (Recommended)`', 'one option is Recommended (#531)'],
    ["state the reason in that option's description", 'the Recommended pick is judgment with a stated reason'],
    ['so not re-reviewed; none dropped', 'the result says carried Minors were not re-reviewed, not dropped'],
    ['commits nothing', 'a fix is left uncommitted for the user'],
    ['at most two', 'the fix rounds are capped'],
    ['autopilot decide', 'an autopilot-gated offer takes the Recommended option and logs it'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(text.includes(needle), `backlog-review/SKILL.md lost the rule: ${rule} (${needle})`)
  }
  assert.ok(/headless[^.]*no offer/.test(text), 'backlog-review/SKILL.md no longer says a headless session gets no offer')
})

// The desktop app returns every Agent call as a background launch and wakes the session once per finished agent. One long wait does not help: the first agent
// to report moves it to the background and the turn comes back. Waits of about 25 s, all sent in one message, held a turn for 3.5 minutes when this was tried.
test('the review procedure holds the turn with short waits when its agents come back as launched', () => {
  const text = fs.readFileSync(REVIEW_PROCEDURE_MD, 'utf8')
  const section = (from, to) => text.slice(text.indexOf(from), text.indexOf(to)).replace(/\s+/g, ' ')
  const dispatch = section('## 2. Dispatch', '## 3. Merge')
  const RULES = [
    ['Where an Agent call blocks until its agent is done, this turn already waited: skip this', 'the foreground case needs no wait'],
    ['never end the turn on a launched agent', 'nothing is left running when a turn ends'],
    ['as 24 separate foreground calls', 'the waits are many short calls in one message'],
    ['at most 10 minutes', 'the whole wait is bounded'],
    ['Never make it one long wait instead', 'a long wait is moved to the background'],
    ['A report counts only when it holds its `verdict:` line', 'a half-written report does not count'],
    ['never a line of a report', 'the wait prints no report text'],
    ['go on to `merge`, which reports a missing report as `uncovered`', 'what happens at the limit'],
    ['send the same message once more, then go on to `merge` whatever the count', 'agents still running get one more wait, not an endless one'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(dispatch.includes(needle), `procedure.md §2 lost the rule: ${rule} (${needle})`)
  }
  assert.ok(section('## 4. One', '## 4b').includes('comes back as launched is waited for as in §2'), '§4 no longer waits for a launched retry')
  const check = section('## 4b. Check', '## 5. Re-review')
  assert.ok(check.includes("waited for with §2's short waits"), '§4b no longer points to the wait in §2')
  assert.ok(check.includes('`^check:` in place of `^verdict:`'), '§4b no longer says which line finishes a check file')
})

test('the wait command of the review procedure counts finished files only and prints no report text', () => {
  const line = fs.readFileSync(REVIEW_PROCEDURE_MD, 'utf8').split('\n').find((l) => l.startsWith('i=0; while n=$(grep'))
  assert.ok(line, 'procedure.md lost its wait command')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-wait-'))
  fs.writeFileSync(path.join(dir, 'r.g1.md'), '# Review — x\n\nverdict: approve\n\n## Coverage\n- SECRET-BODY — clean\n')
  fs.writeFileSync(path.join(dir, 'r.g2.md'), '# Review — x\n\nverdict: fix\n')
  fs.writeFileSync(path.join(dir, 'r.g3.md'), '# Review — x\n\n')
  const run = (names, many, cmd = line) =>
    spawnSync('bash', ['-c', cmd
      .replace("<the dispatched groups' reports>", names.map((n) => `'${path.join(dir, n)}'`).join(' '))
      .replaceAll('<how many>', String(many))
      .replace('sleep 2', 'sleep 0')], { encoding: 'utf8', timeout: 20000 })
  assert.equal(run(['r.g1.md', 'r.g2.md'], 2).stdout.trim(), '2 of 2')
  // half-written and missing files: the loop runs out instead of ending early, and says how many are done
  assert.equal(run(['r.g1.md', 'r.g3.md', 'r.g4.md'], 3).stdout.trim(), '1 of 3')
  fs.writeFileSync(path.join(dir, 'r.check-F1.md'), 'check: refuted\nevidence: a.mjs:1 SECRET\n')
  assert.equal(run(['r.check-F1.md'], 1, line.replace('^verdict:', '^check:')).stdout.trim(), '1 of 1')
  fs.rmSync(dir, { recursive: true, force: true })
})

// A review that went through several compactions fixed on with a context that was mostly summary. The offer of a fresh session is only useful when that session
// has its input (the report) and its rules (skip to the fix, same checkout, same two rounds), so each of those is pinned beside the offer itself.
test('backlog-review offers a fresh session after two auto-compactions, with what that session needs', () => {
  const text = flat(REVIEW_SKILL_MD)
  const RULES = [
    ['When this session was auto-compacted twice or more, this offer and the re-review offer below also say so and offer a fresh session', 'both offers name the compactions and the fresh session'],
    ["grep -c '\"subtype\":\"compact_boundary\".*\"trigger\":\"auto\"'", 'the compactions are counted, not guessed'],
    ['`Fix here` / `Fix in a fresh session`', 'the fix offer asks where as a second question, since its four options are taken'],
    ['`Re-review in a fresh session`', 'the re-review offer has the third option'],
    ['It is an extra choice, never a refusal', 'going on in this session stays allowed'],
    ['An autopilot run always goes on here', 'an unattended run never stops to wait for a new session'],
    ["Report: <the merged report's path>", 'the fix hand-over names the merged report'],
    ["Last report: <the merged report's path>", 'the re-review hand-over names the merged report'],
    ['skips §1–§4 and has no `merge` stdout, so the report is its input', 'the fresh fix session starts from the report'],
    ['an ordinary incremental `/backlog-review` in the same checkout, because the review state is stored per branch', 'the fresh re-review needs no hand-over of state'],
    ['A fresh session does not start the count again', 'the two fix rounds hold across sessions'],
    ['in a fresh session opened to fix, the sections §5 names for it', 'the hard limit on reading reports allows the fresh session its input'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(text.includes(needle), `backlog-review/SKILL.md lost the rule: ${rule} (${needle})`)
  }
})

test('backlog-review says when there is nothing to review', () => {
  assert.ok(
    flat(REVIEW_SKILL_MD).includes('nothing to review — no changes against <base>'),
    'backlog-review/SKILL.md lost the empty-diff sentence',
  )
})

// --- pr-resolve: the three final lines, the push it never forces, the staging it never widens ------------------------------------------------------
//
// A headless pr-resolve session ends on one of three literal lines, and the outcome file the board reads repeats the same outcome — so the line is a
// vocabulary the board, the session and a person reading a terminal run all share (spec: docs/superpowers/specs/2026-11-17-pr-conflict-resolve-design.md,
// "The skill"). Its two git rules are the feature's anti-goals: a rewritten PR branch, or a merge commit that swept up an untracked file, is a failure even
// when everything passes. Nothing else reads SKILL.md, so a trim that drops one of them is green everywhere but here. Read, never imported.
const PR_RESOLVE_SKILL_MD = fileURLToPath(new URL('../../pr-resolve/SKILL.md', import.meta.url))

test('pr-resolve ends on one of three exact final lines, and a lock stop says who holds it', () => {
  const text = flat(PR_RESOLVE_SKILL_MD)
  for (const line of ['pr-resolve: pushed', 'pr-resolve: up to date — nothing pushed', 'pr-resolve: stopped — <one-line reason>']) {
    assert.ok(text.includes(line), `pr-resolve/SKILL.md lost the final line \`${line}\``)
  }
  assert.ok(text.includes('another resolve of #<N> is running'), 'pr-resolve/SKILL.md lost the lock-stop reason')
})

test('pr-resolve pushes the head never forced and stages by path, never -A', () => {
  const text = flat(PR_RESOLVE_SKILL_MD)
  const RULES = [
    ['git push origin HEAD:<head>', 'the push names the PR head and nothing else'],
    ['never forced', 'the push is never forced'],
    ['never `-A`', 'staging is by path, so no untracked file rides into the merge commit'],
    ['git merge --no-ff --no-commit origin/<base>', 'the merge leaves the commit to the commit step'],
    ['One judgment hunk aborts the whole resolve', 'a judgment call is never guessed at'],
    // A tree with no node_modules symlink (the main checkout had none to link) must not turn `rm` into a false install stop.
    ['rm -f node_modules && pnpm install', 'the lockfile install tolerates a tree that never got a symlink'],
    // <root> is a value every tool call needs; the block that learns it has to print it, or the session guesses it from its cwd.
    ['echo "$ROOT"', 'step 1 prints <root> rather than leaving it to be inferred'],
  ]
  for (const [needle, rule] of RULES) {
    assert.ok(text.includes(needle), `pr-resolve/SKILL.md lost the rule: ${rule} (${needle})`)
  }
  // Every spelling of a forced push: `--force` / `--force-with-lease`, the short `-f`, and a `+` refspec (`+HEAD:<head>`), which forces without a flag.
  assert.ok(!/git push[^`]*(--force|\s-f\b|\s\+)/.test(text), 'pr-resolve/SKILL.md spells a forced push')
})

// --- backlog-groom's closing "on disk only" line -----------------------------
//
// The seam: `backlog-orchestrate`'s gate reads each candidate at the ref its
// worktree is created from, so an item groomed in the working tree and never
// committed reaches the gate as ungroomed and is skipped with "not committed on
// main". That verdict fired five times across three projects in the 2026-09-06
// sweep (bug-12 twice here, bug-13 in claude-agents-dashboard, bug-16 in ixray,
// bug-7 in the dashboard), each one a spent run slot and a second trip for a
// person. `backlog-groom` is the skill that creates the uncommitted state, the
// commit is the user's own act — no in-place groom commits for them (a
// `--finish pr` groom does, in its own worktree, and prints no such line) —
// and `backlog.mjs` has no notion of whether a file is committed, so the whole
// fix is one sentence said where the state is made.
//
// Pinned here for the reason the two prose blocks above are: no compiler and no
// other test reads these files, and this rule is two skills agreeing on one
// literal sentence. Read, never imported.
const ORCHESTRATE_SKILL_MD = fileURLToPath(new URL('../../backlog-orchestrate/SKILL.md', import.meta.url))

// The line is printed, so it is quoted in SKILL.md as a blockquote and hard
// wrapped across three source lines. Strip the `>` markers before collapsing
// whitespace: the needle is what a session prints, and neither the marker nor
// the wrap column is part of that.
const flatQuoted = (file) =>
  fs.readFileSync(file, 'utf8').replace(/^[ \t]*>[ \t]?/gm, '').replace(/\s+/g, ' ')

const ON_DISK_LINE =
  'Groomed on disk only. A run reads `<path>` at the commit it starts from, ' +
  'so commit it before `/backlog-orchestrate` — uncommitted, the gate skips it as ungroomed.'

// Same shape as markInProgressSection, generalised: these cases care which
// section a phrase is in, because "the rejection path does not carry it" is a
// statement about one section and would pass trivially against the whole file.
const groomSectionText = (heading) => {
  const text = fs.readFileSync(GROOM_SKILL_MD, 'utf8')
  const at = text.indexOf(heading)
  assert.notEqual(at, -1, `backlog-groom/SKILL.md no longer has a "${heading}" section`)
  const rest = text.slice(at)
  const end = rest.slice(1).search(/\n#{2,4} /)
  return (end === -1 ? rest : rest.slice(0, end + 1)).replace(/\s+/g, ' ')
}

test('backlog-groom carries the on-disk-only line verbatim, path placeholder and all', () => {
  // The placeholder is half the point: the line names the path groom just
  // wrote, so a `git add` can be pasted off it. A line that dropped `<path>`
  // would still read as advice and would no longer be actionable.
  const text = flatQuoted(GROOM_SKILL_MD)
  assert.ok(
    text.includes(ON_DISK_LINE),
    'backlog-groom/SKILL.md lost the verbatim "Groomed on disk only" line',
  )
})

test('both executable verdicts end by pointing at that line', () => {
  // Promote and plan-the-fix are the two verdicts that leave something a run
  // would pick up. The line lives in one place; each verdict's last step has to
  // send a session there, or a session reading only its own verdict never
  // reaches it.
  for (const heading of ['### Promote — an idea or a refactor becomes a task', '### Plan the fix — bug stays a bug']) {
    assert.ok(
      groomSectionText(heading).includes('Groomed on disk only'),
      `backlog-groom/SKILL.md's "${heading}" no longer ends by printing the on-disk-only line`,
    )
  }
})

test('the rejection and no-verdict paths do not carry it', () => {
  // A rejected item is closed and an idea left as an idea is not a candidate:
  // no run would pick either up, so committing changes nothing about them and
  // the line would be noise attached to the wrong state.
  for (const heading of ['### Reject — out of scope, open items only', '## If the session ends without a verdict']) {
    assert.ok(
      !groomSectionText(heading).includes('Groomed on disk only'),
      `backlog-groom/SKILL.md's "${heading}" should not print the on-disk-only line`,
    )
  }
})

test('backlog-groom states which grooms do not print the line', () => {
  // Stated as a rule rather than left to the two absences above, because a
  // session decides per groom and cannot see what other sections omit.
  const text = flatQuoted(GROOM_SKILL_MD)
  assert.ok(
    /Not printed for a rejection/.test(text),
    'backlog-groom/SKILL.md no longer says which grooms leave the line out',
  )
})

test('backlog-groom says the boundary in its own description of what it does not do', () => {
  // Front matter and the opening paragraph are what a reader meets before
  // running the skill; the boundary belongs there too, not only in the step
  // that prints it.
  const text = flatQuoted(GROOM_SKILL_MD)
  const head = text.slice(0, text.indexOf('## Pick an item'))
  assert.ok(
    /on disk only/.test(head),
    'backlog-groom/SKILL.md no longer names the on-disk-only boundary up front',
  )
})

test('backlog-orchestrate points its "not committed" verdict back at groom line', () => {
  // The two skills describe one seam, and the whole value of the line is that
  // the person reading either file meets the same words.
  // task-44 made the ref the gate reads run-scoped, so the verdict names
  // `<base>` rather than the literal `main`. BOTH skills are read here, not
  // just orchestrate's: this case exists because the two files state one
  // sentence, and a version that checked only one half would have let
  // task-44 update orchestrate and leave groom quoting a verdict the tool no
  // longer prints — which is exactly what it caught.
  const text = flatQuoted(ORCHESTRATE_SKILL_MD)
  const groom = flatQuoted(GROOM_SKILL_MD)
  assert.ok(
    text.includes('not committed on <base>'),
    'backlog-orchestrate/SKILL.md no longer explains the "not committed on <base>" verdict',
  )
  assert.ok(
    groom.includes('not committed on <base>'),
    'backlog-groom/SKILL.md quotes a different "not committed" verdict from backlog-orchestrate/SKILL.md — one sentence, two skills, one wording',
  )
  assert.ok(
    /Groomed on disk only/.test(text),
    'backlog-orchestrate/SKILL.md no longer points at backlog-groom\'s "Groomed on disk only" line',
  )
})

// --- task-34: the entry guard exits through process.exitCode ----------------
// `process.stdout.write` to a PIPE is asynchronous, so `process.exit()` in an
// entry guard tears the process down without draining it and everything past
// the 64KB pipe buffer is silently dropped. retro.mjs shipped that bug for an
// afternoon (a 442,757-byte sweep arrived through `| jq` as exactly 65,536 and
// a parse error, while `> file.json` — a synchronous write on POSIX — was
// always fine); retro.mjs:396-407 is the long-form record. These three cases
// are the other two tools' half of it.

test('a board larger than the pipe buffer arrives whole', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  // The fixture has to actually exceed 65,536 bytes or this case is vacuous —
  // it would pass just as well against the bug. 250 items with ~120-character
  // titles clears it with room to spare (this repo's own board measured 2,745
  // bytes for 8 items on 2026-09-13, and a tmpdir's paths are shorter than
  // this repo's, so the count is deliberately generous rather than fitted),
  // and the byte assertion below is what actually enforces the sizing.
  const count = 250
  const title = (i) => `Item ${i} with a deliberately long ASCII title so the rendered board comfortably outgrows the pipe buffer`
  for (let i = 1; i <= count; i += 1) writeItem(backlog, 'tasks/open', `task-${i}`, title(i))

  // `run` is spawnSync, i.e. a REAL pipe — the entire point. A test that
  // redirected stdout to a file could not fail on this bug at all, because a
  // file write is synchronous on POSIX and `process.exit()` never truncates it.
  const out = run(dir, 'board', '--json')

  assert.equal(out.status, 0, out.stderr)
  // `run` decodes with encoding: 'utf8', so measure bytes explicitly rather
  // than trusting `.length` (characters) to be the same number.
  const bytes = Buffer.byteLength(out.stdout, 'utf8')
  assert.ok(bytes > 65536, `only ${bytes} bytes reached the pipe`)
  const board = JSON.parse(out.stdout)
  assert.equal(board.length, count)
})

// Read as text, never imported: these are three separate skills' tools, and
// the rule is one agreement spanning all three — the same shape as the
// GROOM_SKILL_MD / EXECUTE_SKILL_MD cross-skill cases above, and the same
// reason (a suite that reads only its own half cannot catch the halves
// drifting apart). This guard is why the two behaviour cases are not enough on
// their own: they drive two surfaces, and a new CLI or a second entry point
// would reintroduce the bug green.
const CLI_SOURCES = {
  'backlog.mjs': fileURLToPath(new URL('./backlog.mjs', import.meta.url)),
  'orchestrate.mjs': fileURLToPath(new URL('../../backlog-orchestrate/tools/orchestrate.mjs', import.meta.url)),
  'retro.mjs': fileURLToPath(new URL('../../backlog-retro/tools/retro.mjs', import.meta.url)),
  // task-47's fourth entry point, and the reason this list is not named after
  // the three skills: `api-call.mjs` is a CHILD of orchestrate.mjs, spawned
  // per request so the asynchrony of `fetch` never reaches the parent's own
  // synchronous `main`. It is still a process whose stdout is a pipe the
  // parent reads, so the truncation this guard exists for applies to it
  // exactly as it does to the three above.
  'api-call.mjs': fileURLToPath(new URL('../../backlog-orchestrate/tools/api-call.mjs', import.meta.url)),
  // Jira phase 4's CLI, a skill of its own. Every command is a request to `/api/jira`, so its stdout — a whole ticket for `show` — is a pipe a caller reads
  // exactly as it reads the others'.
  'jira.mjs': fileURLToPath(new URL('../../jira/tools/jira.mjs', import.meta.url)),
  // backlog-tick's CLI. `decide` prints one JSON line a scheduled step's skill reads off a pipe, and `status --json` grows with the outcome history.
  'tick.mjs': fileURLToPath(new URL('../../backlog-tick/tools/tick.mjs', import.meta.url)),
  // backlog-review's CLI. `scope` and `merge` print JSON a driver reads off a pipe, so the same truncation guard applies.
  'review.mjs': fileURLToPath(new URL('../../backlog-review/tools/review.mjs', import.meta.url)),
  // pr-resolve's CLI. Every subcommand prints one JSON line a headless session reads off a pipe.
  'pr-resolve.mjs': fileURLToPath(new URL('../../pr-resolve/tools/pr-resolve.mjs', import.meta.url)),
  // backlog-execute's classifier. It prints one JSON verdict line a skill reads off a pipe, so the same truncation guard applies.
  'low-risk.mjs': fileURLToPath(new URL('../../backlog-execute/tools/low-risk.mjs', import.meta.url)),
  // backlog-execute's carrier. Its one JSON line lists every commit and path a parked item holds, so it can outgrow a pipe's buffer.
  'carry.mjs': fileURLToPath(new URL('../../backlog-execute/tools/carry.mjs', import.meta.url)),
  // backlog-resolve's CLI. `check` prints every parked item's facts on one line, each with `carry.mjs`'s whole answer inside.
  'resolve.mjs': fileURLToPath(new URL('../../backlog-resolve/tools/resolve.mjs', import.meta.url)),
}

// Comment lines are stripped before matching because retro.mjs's own note
// quotes the literal `process.exit()` twice while being the CORRECT file — a
// naive whole-file substring search goes red on the reference copy.
const codeLines = (file) =>
  fs.readFileSync(file, 'utf8').split('\n').filter((line) => !line.trimStart().startsWith('//'))

// `= await main(` is accepted for the CLIs whose work is a `fetch` — backlog.mjs (task-46), api-call.mjs and jira.mjs — and for no other. The invariant is
// about `process.exit()` truncating a pipe, which asynchrony has nothing to do with; what it actually requires is that nothing be left holding the event loop
// open when main returns. API mode keeps that — every `fetch` is awaited to completion and each one sends `connection: close`, so no pooled socket outlives the
// call — and the API-mode cases assert it behaviourally, by expecting each child process to EXIT rather than hang. The other two CLIs hold no asynchronous work
// at all and stay on the synchronous form, so a stray `await` appearing in either of them still goes red here.
//
// `api-call.mjs` takes the awaited shape too (task-47), and its safety argument is its own rather than a copy of backlog.mjs's: it makes exactly ONE `fetch`,
// awaits it to completion, sends `connection: close`, and holds no server or child of its own — its one timer is the unref'd
// `AbortSignal.timeout` (#586). A-1 asserts it behaviourally from the other side — the child is expected to EXIT with a code, not to hang.
//
// `jira.mjs` (Jira phase 4) takes it for backlog.mjs's reason: one awaited `fetch` per request, each with `connection: close`, nothing else asynchronous. Its
// suite's children are expected to exit too, and its RF 5 case pipes a 200 000-byte ticket through stdout whole.
//
// `tick.mjs` (backlog-tick) takes it for the same reason: every `fetch` is awaited with `connection: close` and an `AbortSignal.timeout` (an unref'd timer),
// every child is `spawnSync`, and its suite expects every child to exit — the stack-down cases among them, against a port nothing listens on.
const ENTRY_SHAPES = {
  'backlog.mjs': ['process.exitCode = main(', 'process.exitCode = await main('],
  'orchestrate.mjs': ['process.exitCode = main('],
  'retro.mjs': ['process.exitCode = main('],
  'api-call.mjs': ['process.exitCode = await main('],
  'jira.mjs': ['process.exitCode = await main('],
  'tick.mjs': ['process.exitCode = await main('],
  'review.mjs': ['process.exitCode = main('],
  'pr-resolve.mjs': ['process.exitCode = main('],
  'low-risk.mjs': ['process.exitCode = main('],
  'carry.mjs': ['process.exitCode = main('],
  'resolve.mjs': ['process.exitCode = main('],
}

test('every skill CLI ends through process.exitCode, never process.exit', () => {
  for (const [name, file] of Object.entries(CLI_SOURCES)) {
    const lines = codeLines(file)
    const accepted = ENTRY_SHAPES[name]
    assert.ok(
      lines.some((line) => accepted.some((shape) => line.includes(shape))),
      `${name} no longer sets process.exitCode from main() in its entry guard (accepted: ${accepted.join(' or ')})`,
    )
    const offenders = lines.filter((line) => line.includes('process.exit('))
    assert.deepEqual(
      offenders,
      [],
      `${name} calls process.exit(), which truncates a --json payload larger than the pipe buffer`,
    )
  }
})

// --- task-45 step 8: connect github ------------------------------------------
// `connect` writes the project's own committed source marker — `backlog/source.json` — which is what the server's `resolveSource` reads per request to decide
// whether a project's items come from files or from a tracker's API. Two things make these cases worth their length. First, every refusal has to leave the
// project byte-identical: a marker is committed and pulled by every machine, so a half-connected project is a project whose items are invisible on somebody
// else's board with nothing to say why. Second, the marker is interpolated into an api.github.com URL path by the server, which is why the repo value is
// PROVED here on the way in rather than clamped or trusted.
//
// The CLI cases spawn the real tool exactly as every other CLI case here does; the parsing cases call the exported function directly, because origin URL
// shapes are a table and a table is cheaper to read than a dozen `git remote add`s.

// A repo with an optional origin remote. `backlogFixture` already gives a real `git init`, so the remote is a real remote and `git remote get-url` is really
// what answers — the point of the derive-from-origin cases is precisely that this tool asks git rather than parsing `.git/config` itself.
function connectFixture(originUrl) {
  const { dir, backlog } = backlogFixture()
  if (originUrl !== undefined) {
    const added = spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', originUrl], { encoding: 'utf8' })
    assert.equal(added.status, 0, added.stderr)
  }
  return { dir, backlog }
}

// The paths printed under the "commit these files" header, which is the command's actual last step: the marker does nothing until the board's machine has
// pulled it. Sliced off the header rather than matched line by line so a test that expects a file to be listed fails on the LIST, not on some other line of
// output that happens to mention the same path.
function commitList(stdout) {
  const lines = stdout.split('\n')
  const header = lines.findIndex((line) => line.startsWith('commit these files'))
  assert.notEqual(header, -1, `no "commit these files" header in:\n${stdout}`)
  return lines.slice(header + 1).filter((line) => line !== '')
}

const FORM_FILES = ['bug.yml', 'idea.yml', 'task.yml', 'refactor.yml']
const formPath = (dir, file) => path.join(dir, '.github', 'ISSUE_TEMPLATE', file)

test('parseOriginRepo reads both shapes git writes for a GitHub remote', () => {
  assert.equal(parseOriginRepo('git@github.com:futin/backlog-manager.git'), 'futin/backlog-manager')
  assert.equal(parseOriginRepo('ssh://git@github.com/futin/backlog-manager.git'), 'futin/backlog-manager')
  assert.equal(parseOriginRepo('https://github.com/futin/backlog-manager.git'), 'futin/backlog-manager')
  assert.equal(parseOriginRepo('https://github.com/futin/backlog-manager'), 'futin/backlog-manager')
  assert.equal(parseOriginRepo('https://github.com/futin/backlog-manager/'), 'futin/backlog-manager')
  // A token in the URL is a credential someone pasted into their remote; the repository it names is still the right answer, and the token is not carried into
  // anything this command writes.
  assert.equal(parseOriginRepo('https://x-access-token:secret@github.com/futin/backlog-manager.git'), 'futin/backlog-manager')
  assert.equal(parseOriginRepo('  git@github.com:futin/x.git  '), 'futin/x')
})

test('parseOriginRepo answers null for anything it cannot honestly name', () => {
  // Not github.com: deriving `owner/repo` off another host would write a marker naming a repository that does not exist on GitHub.
  assert.equal(parseOriginRepo('git@gitlab.com:futin/backlog-manager.git'), null)
  assert.equal(parseOriginRepo('https://bitbucket.org/futin/x.git'), null)
  // More than two path segments — truncating to the first two would invent a repository name out of a URL that never named one.
  assert.equal(parseOriginRepo('https://github.com/futin/x/tree/main'), null)
  assert.equal(parseOriginRepo('/srv/mirrors/backlog-manager.git'), null)
  assert.equal(parseOriginRepo(''), null)
  assert.equal(parseOriginRepo(undefined), null)
})

test('isValidRepo takes exactly one slash and the characters GitHub allows', () => {
  assert.equal(isValidRepo('futin/backlog-manager'), true)
  assert.equal(isValidRepo('futin.dev/my_repo.v2'), true)
  assert.equal(isValidRepo('futin'), false)
  assert.equal(isValidRepo('futin/x/y'), false)
  assert.equal(isValidRepo('futin/ x'), false)
  assert.equal(isValidRepo('futin/../etc'), false)
  // #887: one slash and legal characters are not enough — `..` climbs out of `/repos/` in the URL path the marker is interpolated into.
  for (const repo of ['../user', '../..', 'a/..', './a', 'a/.']) assert.equal(isValidRepo(repo), false, repo)
  for (const repo of ['x/.github', 'a.b/c..d']) assert.equal(isValidRepo(repo), true, repo)
  assert.equal(isValidRepo(undefined), false)
})

test('backlogItemFiles counts items in the nine leaf directories and ignores the store furniture', () => {
  const { backlog } = backlogFixture()
  init(backlog)
  fs.writeFileSync(path.join(backlog, 'source.json'), '{}\n')

  // A freshly `init`ed store has a README and (here) a marker, and neither is an item — connecting a project that has been initialised and never captured into
  // is exactly the case this command is for.
  assert.deepEqual(backlogItemFiles(backlog), [])

  writeItem(backlog, 'bugs/open', 'bug-1', 'Something broke')
  writeItem(backlog, 'out-of-scope', 'oos-2', 'Declined')

  assert.deepEqual(backlogItemFiles(backlog), ['bugs/open/bug-1-something-broke.md', 'out-of-scope/oos-2-declined.md'])
})

test('backlogItemFiles answers empty for a project with no backlog/ at all', () => {
  const { backlog } = backlogFixture()

  assert.deepEqual(backlogItemFiles(backlog), [])
})

test('CLI connect refuses inside a linked worktree, naming the worktree and the project root', () => {
  const { project, worktree } = worktreeFixture('task-45-connect')

  const out = run(worktree, 'connect', 'github', 'futin/x')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /linked git worktree/)
  assert.ok(out.stderr.includes(worktree), `the refusal must name the worktree:\n${out.stderr}`)
  assert.ok(out.stderr.includes(project), `the refusal must name the project root to re-run from:\n${out.stderr}`)
  // Nothing written, in either tree: a worktree is deleted the moment its item merges, so a marker written there would connect a directory that stops existing
  // while the project everyone else pulls stays on files.
  assert.equal(fs.existsSync(path.join(worktree, 'backlog', 'source.json')), false)
  assert.equal(fs.existsSync(path.join(project, 'backlog', 'source.json')), false)
  assert.equal(fs.existsSync(path.join(worktree, '.github')), false)
})

test('CLI connect exits 2 outside a git repository and creates nothing', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-no-git-')))

  const out = run(dir, 'connect', 'github', 'futin/x')

  // Code 2 is resolveRootOrFail's, reused rather than re-worded: "you are not in a repo" reads the same from every command in this tool.
  assert.equal(out.status, 2)
  assert.match(out.stderr, /\.git/)
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('CLI connect refuses with no argument and no origin to derive one from', () => {
  const { dir, backlog } = connectFixture()

  const out = run(dir, 'connect', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /origin/)
  assert.match(out.stderr, /connect github <owner>\/<repo>/)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)
})

test('CLI connect refuses a non-GitHub origin the same way, naming the URL it found', () => {
  const { dir, backlog } = connectFixture('git@gitlab.com:futin/x.git')

  const out = run(dir, 'connect', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /github\.com remote/)
  assert.ok(out.stderr.includes('git@gitlab.com:futin/x.git'), `the refusal must name the origin it rejected:\n${out.stderr}`)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)
})

// #887: an https remote can carry a credential, and this refusal lands in the transcript of whatever session ran the command. Shared with `import`'s case.
const CREDENTIAL_ORIGINS = [
  'https://oauth2:not-a-real-token@gitlab.example/group/repo.git',
  'https://not-a-real-token@gitlab.example/group/repo.git',
  'https://gitlab.example/group/repo.git?private_token=not-a-real-token#oauth2',
]

function assertOriginRedacted(out, origin) {
  assert.equal(out.status, 1, out.stderr)
  for (const stream of [out.stdout, out.stderr]) {
    assert.ok(!stream.includes('oauth2'), `${origin} leaked its user name:\n${stream}`)
    assert.ok(!stream.includes('not-a-real-token'), `${origin} leaked its token:\n${stream}`)
  }
  assert.ok(out.stderr.includes('gitlab.example/group/repo.git'), `the refusal must still name the origin it rejected:\n${out.stderr}`)
}

test('CLI connect never prints a token carried in the origin address (#887)', () => {
  for (const origin of CREDENTIAL_ORIGINS) {
    const { dir } = connectFixture(origin)
    assertOriginRedacted(run(dir, 'connect', 'github'), origin)
  }
})

test('CLI connect prints no address at all for an origin it cannot parse (#887)', () => {
  // A port that is no number, and a remote-helper prefix the URL parser would read as an opaque path, credential included.
  for (const origin of ['https://oauth2:not-a-real-token@gitlab.example:port/group/repo.git', 'ext::https://oauth2:not-a-real-token@gitlab.example/x.git']) {
    const { dir } = connectFixture(origin)
    const out = run(dir, 'connect', 'github')
    assert.equal(out.status, 1)
    assert.match(out.stderr, /origin is not a github\.com remote/)
    assert.doesNotMatch(out.stdout + out.stderr, /oauth2|not-a-real-token|gitlab\.example/)
  }
})

test('CLI connect refuses a project that still has item files, naming import', () => {
  const { dir, backlog } = connectFixture('git@github.com:futin/x.git')
  init(backlog)
  writeItem(backlog, 'tasks/open', 'task-3', 'Still a file item')

  const out = run(dir, 'connect', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /import/)
  assert.ok(out.stderr.includes('task-3-still-a-file-item.md'), `the refusal must name at least one of the files blocking it:\n${out.stderr}`)
  // The whole reason this is a refusal rather than a connect-and-leave-them: a connected project contributes no file items, so these files would not be
  // deleted, they would simply stop being visible anywhere.
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)
  assert.equal(fs.existsSync(path.join(dir, '.github')), false)
})

test('CLI connect writes the marker and the four forms, prints them to commit, and never touches the registry', () => {
  const { dir, backlog } = connectFixture('git@github.com:futin/backlog-manager.git')
  // An `init`ed but empty store: the README is store furniture, not an item, and must not read as one.
  init(backlog)
  const registry = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-connect-registry-'))), 'registry.json')

  const out = runWithRegistry(dir, registry, 'connect', 'github')

  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(backlog, 'source.json'), 'utf8')), { kind: 'github', repo: 'futin/backlog-manager' })
  // Pretty-printed with a trailing newline, like every other JSON this tool writes: the file is committed and read in diffs.
  assert.match(fs.readFileSync(path.join(backlog, 'source.json'), 'utf8'), /^\{\n {2}"kind": "github",\n {2}"repo": "futin\/backlog-manager"\n\}\n$/)
  for (const file of FORM_FILES) {
    assert.ok(fs.existsSync(formPath(dir, file)), `${file} was not written`)
  }
  assert.deepEqual(commitList(out.stdout), [
    'backlog/source.json',
    '.github/ISSUE_TEMPLATE/bug.yml',
    '.github/ISSUE_TEMPLATE/idea.yml',
    '.github/ISSUE_TEMPLATE/task.yml',
    '.github/ISSUE_TEMPLATE/refactor.yml',
  ])
  // `connect` writes the project's own marker and nothing per machine. The registry's single-writer relationship with this tool stands, but registration
  // answers a different question ("does this machine's board know this project at all") and connecting must not silently re-answer it — so the file this run's
  // registry points at is never even created.
  assert.equal(fs.existsSync(registry), false, 'connect wrote to the registry')
})

test('CLI connect --no-forms writes the marker and no issue forms', () => {
  const { dir, backlog } = connectFixture('https://github.com/futin/backlog-manager.git')

  const out = run(dir, 'connect', 'github', '--no-forms')

  assert.equal(out.status, 0, out.stderr)
  // The https shape derives the same repo the ssh one does — asserted through the CLI as well as in the parsing table above, because this is the path where
  // the value actually comes back from git.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(backlog, 'source.json'), 'utf8')), { kind: 'github', repo: 'futin/backlog-manager' })
  assert.equal(fs.existsSync(path.join(dir, '.github')), false)
  assert.deepEqual(commitList(out.stdout), ['backlog/source.json'])
})

test('CLI connect takes an explicit owner/repo over the origin remote', () => {
  const { dir, backlog } = connectFixture('git@github.com:futin/from-origin.git')

  const out = run(dir, 'connect', 'github', 'futin/explicit', '--no-forms')

  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(backlog, 'source.json'), 'utf8')), { kind: 'github', repo: 'futin/explicit' })
})

test('CLI connect refuses a malformed owner/repo argument rather than writing it', () => {
  const { dir, backlog } = connectFixture('git@github.com:futin/x.git')

  const out = run(dir, 'connect', 'github', 'futin/../../etc')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /owner\/repo/)
  // The server interpolates this value into an api.github.com URL path on every machine that reads the marker, so a bad one is refused here rather than
  // committed and discovered on somebody else's laptop.
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)
})

test('CLI connect refuses to overwrite an existing source.json and leaves it byte-identical', () => {
  const { dir, backlog } = connectFixture('git@github.com:futin/x.git')
  fs.mkdirSync(backlog, { recursive: true })
  const existing = '{ "kind": "github", "repo": "someone/else" }\n'
  fs.writeFileSync(path.join(backlog, 'source.json'), existing)

  const out = run(dir, 'connect', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /already connected/)
  assert.equal(fs.readFileSync(path.join(backlog, 'source.json'), 'utf8'), existing)
})

test('CLI connect skips an issue form that already exists, leaves it untouched, and keeps it out of the commit list', () => {
  const { dir, backlog } = connectFixture('git@github.com:futin/x.git')
  fs.mkdirSync(path.join(dir, '.github', 'ISSUE_TEMPLATE'), { recursive: true })
  const mine = 'name: My own bug form\n'
  fs.writeFileSync(formPath(dir, 'bug.yml'), mine)

  const out = run(dir, 'connect', 'github')

  assert.equal(out.status, 0, out.stderr)
  assert.equal(fs.readFileSync(formPath(dir, 'bug.yml'), 'utf8'), mine, 'a hand-written form must never be overwritten')
  assert.match(out.stdout, /skipped \.github\/ISSUE_TEMPLATE\/bug\.yml/)
  // A skipped file is not this run's output, and a path in the commit list that turns out to be unchanged teaches the operator to ignore the list.
  assert.deepEqual(commitList(out.stdout), [
    'backlog/source.json',
    '.github/ISSUE_TEMPLATE/idea.yml',
    '.github/ISSUE_TEMPLATE/task.yml',
    '.github/ISSUE_TEMPLATE/refactor.yml',
  ])
  assert.ok(fs.existsSync(path.join(backlog, 'source.json')))
})

test('each issue form pre-applies its type label and carries its section headings at level two', () => {
  const { dir } = connectFixture('git@github.com:futin/x.git')

  const out = run(dir, 'connect', 'github')
  assert.equal(out.status, 0, out.stderr)

  const expected = {
    'bug.yml': { label: 'type:bug', headings: ['## Symptom', '## Repro', '## Affects', '## Cause', '## Fix'] },
    'idea.yml': { label: 'type:idea', headings: ['## Problem', '## Rough shape', '## Open questions'] },
    'task.yml': { label: 'type:task', headings: ['## Goal', '## Plan', '## Test cases', '## Done when', '## Verify'] },
    'refactor.yml': { label: 'type:refactor', headings: ['## What exists today', '## Why it should change', '## Rough shape'] },
  }
  for (const [file, { label, headings }] of Object.entries(expected)) {
    const text = fs.readFileSync(formPath(dir, file), 'utf8')
    assert.match(text, new RegExp(`^ {2}- "${label}"$`, 'm'), `${file} does not pre-apply ${label}`)
    for (const heading of headings) {
      // Level TWO, inside the textarea's value. GitHub renders a form field's answer under `### <field label>`, so a field per heading would produce `### Cause`
      // and `sectionText` — which matches `## ` exactly — would read every bug as having no Cause at all. The headings have to survive into the issue body at
      // the level `deriveGroomed` reads, which is why they live in one pre-filled textarea.
      assert.match(text, new RegExp(`^ {8}${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'), `${file} is missing ${heading}`)
    }
  }
  // The two headings `deriveGroomed` actually reads for a bug come pre-filled with `unknown`, exactly as backlog-capture writes them: a reporter filing through
  // the web UI does not know the cause, and a form that left them empty would derive the same "ungroomed" answer by accident rather than by statement.
  const bug = fs.readFileSync(formPath(dir, 'bug.yml'), 'utf8')
  assert.match(bug, /^ {8}## Cause\n\n {8}unknown$/m)
  assert.match(bug, /^ {8}## Fix\n\n {8}unknown$/m)
})

test('CLI connect refuses an unknown platform and two repo arguments with its usage line', () => {
  const { dir, backlog } = connectFixture('git@github.com:futin/x.git')

  const gitlab = run(dir, 'connect', 'gitlab', 'futin/x')
  assert.equal(gitlab.status, 1)
  assert.match(gitlab.stderr, /usage: backlog\.mjs connect github/)

  const two = run(dir, 'connect', 'github', 'futin/x', 'futin/y')
  assert.equal(two.status, 1)
  assert.match(two.stderr, /usage: backlog\.mjs connect github/)

  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)
})

test('connect appears in the top-level usage block', () => {
  const { dir } = backlogFixture()

  const out = run(dir, 'nonsense')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /^ {2}connect {5}/m)
})

// --- task-46: backlog.mjs in API mode ----------------------------------------
//
// A project whose committed marker says `github` has NO ITEM FILES (spec §6.5): every command routes through the backlog-manager API on this machine, which
// holds the credential and does the writing. These cases spawn the REAL tool against a fake API on an ephemeral port, exactly as every other CLI case here
// spawns it against a real store — the tool is the subject, and stubbing its transport would test the stub.
//
// Two properties are asserted over and over and are the reason for the shape of this harness:
//
//   * **What goes on the wire.** The CLI cannot import the server's request types (a plugin skill's `tools/` is a standalone copy of what was pushed, with no
//     path back into the repo), so the agreement between the two sides is enforced mechanically instead: these cases assert the exact bodies, and
//     `shared/types.ts` declares the shapes the routes validate.
//   * **The child EXITS.** `main` is async in this mode, and the "all three CLIs exit through process.exitCode" invariant requires that nothing hold the event
//     loop open. Every case below is a `spawnSync` that has to return — a hanging socket would time the suite out rather than pass quietly.

import http from 'node:http'

/** The fake API: records every request and answers from a per-route table. */
function fakeApi(routes) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url, 'http://127.0.0.1')
      let body = null
      try {
        body = raw === '' ? null : JSON.parse(raw)
      } catch {
        body = raw
      }
      requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body })

      const answer = routes[url.pathname]
      // A route function is given the REQUEST as well as the body, because one path answers two verbs: `GET /api/items/body` is an item's Markdown and
      // `POST /api/items/body` replaces it, and a fake that could not tell them apart would have to answer one of them wrongly.
      const resolved = typeof answer === 'function' ? answer(body, { method: req.method, query: Object.fromEntries(url.searchParams) }) : answer
      if (resolved === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: `no fake route for ${url.pathname}` }))
        return
      }
      const status = resolved.status ?? 200
      const payload = resolved.body
      // text/plain for the body route, which answers Markdown rather than JSON — the same content type the real one uses.
      const type = typeof payload === 'string' ? 'text/plain; charset=utf-8' : 'application/json'
      res.writeHead(status, { 'content-type': type })
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload ?? null))
    })
  })
  return { server, requests }
}

/**
 * Stand a fake API up, run one command against it, tear it down.
 *
 * `async`, which makes the cases below the only asynchronous ones in this file — `listen` is resolved by the event loop and there is no synchronous way to
 * learn the ephemeral port it chose. The SPAWN inside is still `spawnSync`, exactly as every other CLI case here, so what each case asserts on is a completed
 * child process rather than a stream.
 *
 * `127.0.0.1`, never the wildcard, for the reason `test/helpers/app.ts` gives at length on the jest side: a bare `listen(0)` binds `::` and the kernel picks a
 * port against that address alone, so another process holding the same number on IPv4 loopback answers instead.
 */
/**
 * The same spawn every other CLI case here makes, ASYNCHRONOUSLY — and the difference is a deadlock, not a preference.
 *
 * The fake API runs in THIS process. `spawnSync` blocks this process's event loop until the child exits, so a child that connects to the fake would wait for
 * an accept that cannot happen until it has already exited: the first version of these cases sat for five minutes and then reported exit `5`, which reads
 * exactly like a stack that is not running. Every case that stands a server up therefore awaits its child instead.
 */
function runNode(cwd, env, ...args) {
  return new Promise((resolve) => {
    const child = spawn('node', [SCRIPT, ...args], { cwd, env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.on('data', (c) => (stderr += c))
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

async function withApi(routes, fn) {
  const { server, requests } = fakeApi(routes)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    return { out: await fn(port), requests }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

/** A tracker fixture: a git repo whose `backlog/` holds the marker and nothing else. */
function trackerFixture(repo = 'futin/x') {
  const { dir, backlog } = backlogFixture()
  fs.mkdirSync(backlog, { recursive: true })
  fs.writeFileSync(path.join(backlog, 'source.json'), JSON.stringify({ kind: 'github', repo }, null, 2) + '\n')
  return { dir, backlog }
}

// `BM_MACHINE_NAME` blanked unless a case sets it: a machine that exports one (the claim host nickname lives in `~/.zshenv`) would otherwise leak it into
// every child, and each case that compares a claim's host against `THIS_HOST` would fail there and pass everywhere else. Blank reads as unset.
const apiEnv = (port, extra = {}) => ({ ...process.env, BM_MACHINE_NAME: '', BM_API_PORT: String(port), ...extra })

/** One issue as `/api/items` returns it, with only what a case is about spelled out. */
function apiItem(over = {}) {
  return {
    id: '#31',
    title: 'the board lies',
    created: '2026-09-01',
    started: '',
    updated: '2026-09-02T10:00:00Z',
    lastCommit: '',
    phase: '',
    groomElapsed: 0,
    executeElapsed: 0,
    groomTokens: 0,
    executeTokens: 0,
    kind: '',
    tags: [],
    section: 'bugs',
    status: 'open',
    project: 'gamma',
    projectPath: '',
    groomed: true,
    path: 'gh:futin/x#31',
    source: 'github',
    url: 'https://github.com/futin/x/issues/31',
    assignee: null,
    untyped: false,
    ...over,
  }
}

test('API mode: nothing listening is exit 5, names the port and both start commands, and prints nothing to stdout', async () => {
  const { dir } = trackerFixture()
  // Port 1 is privileged and nothing listens there; the connection is refused rather than hanging.
  const out = await runNode(dir, apiEnv(1), 'board')

  assert.equal(out.status, 5)
  assert.match(out.stderr, /127\.0\.0\.1:1/)
  assert.match(out.stderr, /pnpm run dev/)
  assert.match(out.stderr, /pnpm run docker:up/)
  assert.equal(out.stdout, '')
})

// #586: an API that takes the request and never answers. Before the fix `fetch` had no bound, so these cases did not fail — they hung — which is why each
// carries node:test's own timeout. `BM_API_TIMEOUT_MS` shrinks the 90 s bound so the proof takes milliseconds.
async function withStallingApi(fn) {
  const server = http.createServer((req) => req.resume())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn(server.address().port)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

test('API mode: a read the API never answers is exit 6, says nothing was written, and prints nothing to stdout', { timeout: 20_000 }, async () => {
  const { dir } = trackerFixture()
  const out = await withStallingApi((port) => runNode(dir, apiEnv(port, { BM_API_TIMEOUT_MS: '200' }), 'board'))

  assert.equal(out.status, 6, out.stderr)
  assert.match(out.stderr, /did not answer GET \/api\/items/)
  assert.match(out.stderr, /nothing was written/)
  assert.equal(out.stdout, '')
})

test('API mode: a write the API never answers is exit 6, and says it may have landed with the show command to check', { timeout: 20_000 }, async () => {
  const { dir } = trackerFixture()
  const out = await withStallingApi((port) =>
    runNode(dir, apiEnv(port, { BM_API_TIMEOUT_MS: '200', CLAUDE_CODE_SESSION_ID: 'sess-abc' }), 'start', '31', '--as', 'groom'),
  )

  assert.equal(out.status, 6, out.stderr)
  assert.match(out.stderr, /did not answer POST \/api\/items\/claim/)
  assert.match(out.stderr, /the write may have landed; run `show #31 --json` before retrying/)
})

// #760: an API that answers the status line and headers, then drops the socket before the body ends. `res.text()` rejects with something that is not a
// timeout, and before the fix `apiRequest` re-threw it raw: Node printed a stack trace and exited 1 — this file's "the store said no" — so a caller read a
// write that may have landed as a refusal it could retry. It is exit 6 now, the same "outcome unknown" code a stalled answer gets.
async function withHalfAnswerApi(fn) {
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' })
      // Destroyed only once the head and the partial body have reached the socket: destroyed sooner, the client sees a reset BEFORE any response, which is
      // the pre-response exit 5 path and proves nothing about a body cut off mid-way.
      res.write('{"items":[', () => setTimeout(() => res.socket.destroy(), 20))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn(server.address().port)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

test('API mode: a read whose answer is cut off mid-body is exit 6, says nothing was written, and prints no stack', { timeout: 20_000 }, async () => {
  const { dir } = trackerFixture()
  const out = await withHalfAnswerApi((port) => runNode(dir, apiEnv(port), 'board'))

  assert.equal(out.status, 6, out.stderr)
  assert.match(out.stderr, /dropped the connection mid-answer to GET \/api\/items/)
  assert.match(out.stderr, /nothing was written/)
  assert.doesNotMatch(out.stderr, /at .*backlog\.mjs:\d+/)
  assert.equal(out.stdout, '')
})

test('API mode: a write whose answer is cut off mid-body is exit 6, and says it may have landed with the show command to check', { timeout: 20_000 }, async () => {
  const { dir } = trackerFixture()
  const out = await withHalfAnswerApi((port) => runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-abc' }), 'start', '31', '--as', 'groom'))

  assert.equal(out.status, 6, out.stderr)
  assert.match(out.stderr, /dropped the connection mid-answer to POST \/api\/items\/claim/)
  assert.match(out.stderr, /may have landed/)
  assert.match(out.stderr, /show #31 --json/)
  assert.doesNotMatch(out.stderr, /at .*backlog\.mjs:\d+/)
})

test('API mode: a marker naming a kind this tool cannot write to is exit 1, and makes no request', async () => {
  const { dir, backlog } = trackerFixture()
  fs.writeFileSync(path.join(backlog, 'source.json'), JSON.stringify({ kind: 'gitlab', repo: 'a/b' }))

  const { out, requests } = await withApi({}, async (port) => await runNode(dir, apiEnv(port), 'board'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /gitlab/)
  assert.deepEqual(requests, [])
})

// The load-bearing negative, and the same one `resolveSource` carries on the server: a marker this tool cannot read must NEVER fall back to files. Falling
// back would write item files into a project whose items live on GitHub, on one machine, where nothing would ever report them.
test('API mode: a github marker with a malformed repo is exit 1, not a fallback to files', async () => {
  const { dir, backlog } = trackerFixture()
  fs.writeFileSync(path.join(backlog, 'source.json'), JSON.stringify({ kind: 'github', repo: 'not-a-repo' }))

  const out = run(dir, 'new', 'bugs', 'a title')
  assert.equal(out.status, 1)
  assert.match(out.stderr, /repo/)
  assert.deepEqual(fs.readdirSync(backlog), ['source.json'])
})

test('API mode: init registers the project, creates no directories, and says it is already connected', async () => {
  const { dir, backlog } = trackerFixture()
  const registry = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-reg-')), 'registry.json')

  const out = await runNode(dir, { ...process.env, BM_REGISTRY_FILE: registry }, 'init')

  assert.equal(out.status, 0)
  assert.match(out.stdout, /already connected: .* → github futin\/x/)
  assert.deepEqual(fs.readdirSync(backlog), ['source.json'])
  assert.ok(JSON.parse(fs.readFileSync(registry, 'utf8')).projects.some((p) => p.path === dir))
})

test('API mode: new posts create and prints the id, the url and the urn', async () => {
  const { dir } = trackerFixture()
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, '## Symptom\n\nit breaks\n')

  const { out, requests } = await withApi(
    { '/api/items/create': { status: 201, body: { id: '#77', urn: 'gh:futin/x#77', url: 'https://github.com/futin/x/issues/77', number: 77 } } },
    async (port) => await runNode(dir, apiEnv(port), 'new', 'bugs', 'a title', '--body', bodyFile),
  )

  assert.equal(out.status, 0)
  assert.deepEqual(out.stdout.trim().split('\n'), ['#77', 'https://github.com/futin/x/issues/77', 'gh:futin/x#77'])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].path, '/api/items/create')
  assert.deepEqual(requests[0].body, { project: dir, section: 'bugs', title: 'a title', body: '## Symptom\n\nit breaks\n' })
})

// `--body` is REQUIRED here and REFUSED in files mode, and the two contracts are opposites on purpose: a files `new` prints what to write and the skill writes
// the file, so a `--body` flag there would make this command a second writer of item files.
test('API mode: new without --body is a usage error and makes no request', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi({}, async (port) => await runNode(dir, apiEnv(port), 'new', 'bugs', 'a title'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /--body <file>/)
  assert.deepEqual(requests, [])
})

test('files mode: new --body is refused and writes nothing', async () => {
  const { dir, backlog } = backlogFixture()
  run(dir, 'init')
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, 'x\n')

  const out = run(dir, 'new', 'bugs', 'a title', '--body', bodyFile)
  assert.equal(out.status, 1)
  assert.match(out.stderr, /usage: backlog.mjs new/)
  assert.deepEqual(fs.readdirSync(path.join(backlog, 'bugs', 'open')), [])
})

test('API mode: new --from sends the cited id in the tracker spelling', async () => {
  const { dir } = trackerFixture()
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, 'x\n')

  const { requests } = await withApi({ '/api/items/create': { status: 201, body: { id: '#77', urn: 'gh:futin/x#77', url: 'u', number: 77 } } }, async (port) =>
    await runNode(dir, apiEnv(port), 'new', 'tasks', 't', '--body', bodyFile, '--from', '12'),
  )

  assert.equal(requests[0].body.from, '#12')
})

// #17. A repo whose sync is `off` on this machine refuses every write with a 409 whose `error` is the whole instruction — which page, which card. The CLI
// must print it verbatim, since a skill reading "409" alone would have nothing to tell its user. `apiPost`'s generic non-2xx mapping already does this; the
// case pins it, so a later special-case for 409s (the claim race's `holder` shape) cannot swallow a 409 that carries no holder.
test('API mode: a sync-off refusal prints the server-s sentence verbatim and exits 1', async () => {
  const { dir } = trackerFixture()
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, 'x\n')
  const sentence = 'sync is off for futin/x — turn it on in GitHub › Settings'

  const { out } = await withApi({ '/api/items/create': { status: 409, body: { error: sentence } } }, async (port) =>
    await runNode(dir, apiEnv(port), 'new', 'tasks', 't', '--body', bodyFile),
  )

  assert.equal(out.status, 1)
  assert.ok(out.stderr.includes(sentence), out.stderr)
})

// Three spellings, one issue. A person types `31`, a skill's prose says `#31`, and the board posts the URN — and all three have to mean the same item or a
// skill written against one of them breaks against another.
test('API mode: show accepts a number, a #number and this project-s urn identically', async () => {
  const { dir } = trackerFixture()
  const routes = {
    '/api/items': { body: { items: [apiItem({ projectPath: dir, started: '2026-09-18T10:00:00Z', phase: 'groom', groomElapsed: 120, groomTokens: 4000 })], errors: [] } },
    '/api/items/body': { body: '## Symptom\n\nthe cached issue body\n' },
    '/api/items/claim': { body: null },
  }

  const outputs = []
  for (const id of ['31', '#31', 'gh:futin/x#31']) {
    const { out } = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'show', id))
    outputs.push(out)
  }

  for (const out of outputs) assert.equal(out.status, 0)
  assert.equal(outputs[0].stdout, outputs[1].stdout)
  assert.equal(outputs[1].stdout, outputs[2].stdout)

  const printed = outputs[0].stdout
  assert.match(printed, /^gh:futin\/x#31\n/)
  assert.match(printed, /started: 2026-09-18T10:00:00Z/)
  assert.match(printed, /phase: groom/)
  assert.match(printed, /groom-elapsed: 120/)
  assert.match(printed, /groom-tokens: 4000/)
  // The body, byte for byte, after the closing `---` — spec §6.5: there is no file for the skill to read.
  assert.ok(printed.endsWith('## Symptom\n\nthe cached issue body\n'))
})

test('API mode: show refuses another repo-s urn and a file-shaped id, each with its own sentence', async () => {
  const { dir } = trackerFixture()
  const routes = { '/api/items': { body: { items: [], errors: [] } } }

  const { out: other } = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'show', 'gh:other/y#31'))
  assert.equal(other.status, 1)
  assert.match(other.stderr, /other\/y/)

  // #887: refused on its shape, before it is ever compared with this project's repo.
  const { out: dots } = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'show', 'gh:../user#1'))
  assert.equal(dots.status, 1)
  assert.match(dots.stderr, /not an item id/)

  const { out: fileId } = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'show', 'task-31'))
  assert.equal(fileId.status, 1)
  assert.match(fileId.stderr, /file id/)
})

test('API mode: show --json carries the urn, the body, updatedAt and the claim', async () => {
  const { dir } = trackerFixture()
  const { out } = await withApi(
    {
      '/api/items': { body: { items: [apiItem({ projectPath: dir })], errors: [] } },
      '/api/items/body': { body: '# body\n' },
      '/api/items/claim': { body: { commentId: 100, record: { v: 1, session: 'A', phase: 'groom', at: '2026-09-18T10:00:00Z', heartbeat: '2026-09-18T10:05:00Z', counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 } } } },
    },
    async (port) => await runNode(dir, apiEnv(port), 'show', '31', '--json'),
  )

  assert.equal(out.status, 0)
  const parsed = JSON.parse(out.stdout)
  assert.equal(parsed.urn, 'gh:futin/x#31')
  assert.equal(parsed.body, '# body\n')
  assert.equal(parsed.updatedAt, '2026-09-02T10:00:00Z')
  assert.equal(parsed.claim.commentId, 100)
})

/* bug-45, the readable half. `show` already READ the claim — it was in `--json` and nowhere a person or a skill reading the block would see it — so an item
   that says `started:` looked identical whether this session held it or another machine did. Two keys answer it by comparison, needing no knowledge of the
   protocol: who holds the claim, and who is asking. Both are always printed, empty when nobody holds it, because a key that disappears is a key a skill has
   to branch on. */
test('API mode: show names the claim-s holder and this session, and --json carries this session too', async () => {
  const { dir } = trackerFixture()
  const routes = {
    '/api/items': { body: { items: [apiItem({ projectPath: dir, started: '2026-09-18T10:00:00Z', phase: 'groom' })], errors: [] } },
    '/api/items/body': { body: '# body\n' },
    '/api/items/claim': { body: { commentId: 100, record: { v: 1, session: 'e33d0074', phase: 'groom', at: '2026-09-18T10:00:00Z', heartbeat: '2026-09-18T10:05:00Z', counters: {} } } },
  }

  const { out } = await withApi(routes, async (port) => await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'show', '31'))
  assert.equal(out.status, 0)
  assert.match(out.stdout, /claim-session: e33d0074/)
  assert.match(out.stdout, /this-session: sess-mine/)

  const { out: json } = await withApi(routes, async (port) => await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'show', '31', '--json'))
  assert.equal(JSON.parse(json.stdout).session, 'sess-mine')

  // Nobody holds it: both keys are still there, the holder's empty — an absent key would be a second shape for a skill to handle.
  const { out: free } = await withApi({ ...routes, '/api/items/claim': { body: null } }, async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'show', '31'),
  )
  assert.match(free.stdout, /claim-session: \n/)
  assert.match(free.stdout, /this-session: sess-mine/)
})

test('API mode: board reads /api/items once and prints only this project-s open rows', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi(
    {
      '/api/items': {
        body: {
          items: [
            apiItem({ projectPath: dir, started: '2026-09-18T10:00:00Z' }),
            apiItem({ id: '#32', title: 'somebody else-s', projectPath: '/abs/elsewhere' }),
            apiItem({ id: '#33', title: 'already done', projectPath: dir, status: 'done' }),
          ],
          errors: [],
        },
      },
    },
    async (port) => await runNode(dir, apiEnv(port), 'board'),
  )

  assert.equal(out.status, 0)
  assert.match(out.stdout, /the board lies/)
  assert.doesNotMatch(out.stdout, /somebody else-s/)
  assert.doesNotMatch(out.stdout, /already done/)
  // The in-progress marker, drawn from `started` exactly as it is for a files row.
  assert.match(out.stdout, /»\s*the board lies/)
  assert.equal(requests.filter((r) => r.path === '/api/items').length, 1)
})

// A tracker item's `created` is the issue's full `created_at` stamp (#237), not the bare date a files item carries. `ageDays` reads it by its UTC
// calendar day, the same day the board's card prints — so midnight today is 0, and a non-`Z` stamp whose instant falls on the next UTC day ages from that
// day, not from the date written in its left half.
test('API mode: board --json ages a timestamped created by its UTC calendar day', async () => {
  const { dir } = trackerFixture()
  const DAY = 24 * 60 * 60 * 1000
  const utcDate = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString().slice(0, 10)
  const { out } = await withApi(
    {
      '/api/items': {
        body: {
          items: [
            apiItem({ id: '#41', title: 'a week', projectPath: dir, created: `${new Date(Date.now() - 7 * DAY).toISOString().slice(0, 19)}Z` }),
            apiItem({ id: '#42', title: 'midnight', projectPath: dir, created: `${utcDate(0)}T00:00:00Z` }),
            apiItem({ id: '#43', title: 'offset', projectPath: dir, created: `${utcDate(7)}T23:30:00-02:00` }),
          ],
          errors: [],
        },
      },
    },
    async (port) => await runNode(dir, apiEnv(port), 'board', '--json'),
  )

  assert.equal(out.status, 0)
  const ages = Object.fromEntries(JSON.parse(out.stdout).map((item) => [item.id, item.ageDays]))
  assert.deepEqual(ages, { '#41': 7, '#42': 0, '#43': 6 })
})

test('API mode: the text board prints a timestamped created-s age in days, never NaNd', async () => {
  const { dir } = trackerFixture()
  const created = `${new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19)}Z`
  const { out } = await withApi(
    { '/api/items': { body: { items: [apiItem({ projectPath: dir, created })], errors: [] } } },
    async (port) => await runNode(dir, apiEnv(port), 'board'),
  )

  assert.equal(out.status, 0)
  assert.match(out.stdout, /#31\s+7d\s+the board lies/)
  assert.doesNotMatch(out.stdout, /NaN/)
})

test('API mode: board --section filters', async () => {
  const { dir } = trackerFixture()
  const { out } = await withApi(
    { '/api/items': { body: { items: [apiItem({ projectPath: dir }), apiItem({ id: '#40', title: 'an idea', section: 'ideas', projectPath: dir })], errors: [] } } },
    async (port) => await runNode(dir, apiEnv(port), 'board', '--section', 'ideas'),
  )

  assert.equal(out.status, 0)
  assert.match(out.stdout, /an idea/)
  assert.doesNotMatch(out.stdout, /the board lies/)
})

test('API mode: move posts state, carrying --outcome-s bytes', async () => {
  const { dir } = trackerFixture()
  const outcomeFile = path.join(dir, 'outcome.md')
  fs.writeFileSync(outcomeFile, '## Outcome\n\nit worked\n')

  const { out, requests } = await withApi({ '/api/items/state': { body: { id: '#31', status: 'done', url: 'https://github.com/futin/x/issues/31' } } }, async (port) =>
    await runNode(dir, apiEnv(port), 'move', '31', 'done', '--outcome', outcomeFile),
  )

  assert.equal(out.status, 0)
  assert.equal(out.stdout.trim(), 'https://github.com/futin/x/issues/31')
  assert.deepEqual(requests[0].body, { project: dir, id: '#31', status: 'done', outcome: '## Outcome\n\nit worked\n' })
})

test('API mode: move without --outcome sends no outcome key at all', async () => {
  const { dir } = trackerFixture()
  const { requests } = await withApi({ '/api/items/state': { body: { id: '#31', status: 'out-of-scope', url: 'u' } } }, async (port) =>
    await runNode(dir, apiEnv(port), 'move', '31', 'out-of-scope'),
  )

  assert.deepEqual(requests[0].body, { project: dir, id: '#31', status: 'out-of-scope' })
})

test('files mode: move --outcome is refused and the item does not move', async () => {
  const { dir, backlog } = backlogFixture()
  run(dir, 'init')
  const file = path.join(backlog, 'bugs', 'open', 'bug-1-x.md')
  fs.writeFileSync(file, '---\nid: bug-1\ntitle: x\ncreated: 2026-09-01\n---\n\nbody\n')
  const outcomeFile = path.join(dir, 'o.md')
  fs.writeFileSync(outcomeFile, 'x\n')

  const out = run(dir, 'move', 'bug-1', 'done', '--outcome', outcomeFile)
  assert.equal(out.status, 1)
  assert.ok(fs.existsSync(file))
})

// #760: `move` used to take `argv[i + 1]` after `--outcome` unchecked and skip every other token, so a bare `--outcome` or a misspelled `--outcom f.md`
// closed a tracker issue with no Outcome comment and exit 0 — the verification record lost with nothing said. Each of these must refuse with the usage
// and make NO request at all: the refusal is a parse error, decided before the store is even resolved.
for (const [label, flags, named] of [
  ['a bare --outcome', ['--outcome'], null],
  ['--outcome followed by another flag', ['--outcome', '--json'], null],
  ['a misspelled --outcom', ['--outcom', 'f.md'], /--outcom\b/],
  ['a repeated --outcome', ['--outcome', 'a.md', '--outcome', 'b.md'], /--outcome/],
]) {
  test(`API mode: move with ${label} is usage exit 1 and sends nothing`, async () => {
    const { dir } = trackerFixture()
    for (const f of ['a.md', 'b.md', 'f.md']) fs.writeFileSync(path.join(dir, f), 'x\n')
    const { out, requests } = await withApi({ '/api/items/state': { body: { id: '#31', status: 'done', url: 'u' } } }, async (port) =>
      await runNode(dir, apiEnv(port), 'move', '#31', 'done', ...flags),
    )

    assert.equal(out.status, 1, out.stderr)
    assert.match(out.stderr, /usage: backlog\.mjs move/)
    if (named !== null) assert.match(out.stderr, named)
    assert.equal(requests.filter((r) => r.path === '/api/items/state').length, 0)
    assert.equal(out.stdout, '')
  })
}

test('files mode: move with a bare --outcome is usage exit 1 and the item does not move', () => {
  const { dir, backlog } = backlogFixture()
  run(dir, 'init')
  const file = path.join(backlog, 'bugs', 'open', 'bug-1-x.md')
  fs.writeFileSync(file, '---\nid: bug-1\ntitle: x\ncreated: 2026-09-01\n---\n\nbody\n')

  const out = run(dir, 'move', 'bug-1', 'done', '--outcome')
  assert.equal(out.status, 1)
  assert.match(out.stderr, /usage: backlog\.mjs move/)
  assert.ok(fs.existsSync(file))
})

test('API mode: start posts claim with the session identity and prints the urn, the comment id and the heartbeat hint', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi(
    { '/api/items/claim': { status: 201, body: { commentId: 100, record: { v: 1, session: 'sess-abc', phase: 'groom', at: '2026-09-18T10:00:00Z', heartbeat: '2026-09-18T10:00:00Z', counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 } } } } },
    async (port) =>
      await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-abc' }), 'start', '31', '--as', 'groom'),
  )

  assert.equal(out.status, 0)
  // `host` is bug-46's and is asserted for its SHAPE one test down; here the point is that the claim POST carries these keys and no others.
  const { host, ...rest } = requests[0].body
  assert.deepEqual(rest, { project: dir, id: '#31', phase: 'groom', session: 'sess-abc' })
  assert.equal(typeof host, 'string')
  assert.match(out.stdout, /^gh:futin\/x#31\n/)
  assert.match(out.stdout, /claim 100/)
  assert.match(out.stdout, /heartbeat #31 between long steps/)
})

test('API mode: start without --as is a usage error and makes no request', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi({}, async (port) => await runNode(dir, apiEnv(port), 'start', '31'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /--as/)
  assert.deepEqual(requests, [])
})

// --- start --next: the ids a grooming session has not come to yet, published on the claim so that every board shows them as queued -------------------

const CLAIM_ROUTE = { '/api/items/claim': { status: 201, body: { commentId: 100, record: {} } } }
const startNext = async (routes, ...args) => {
  const { dir } = trackerFixture()
  return withApi(routes, (port) => runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-abc' }), ...args))
}

test('API mode: start --next sends the ids as issue numbers, however they are separated', async () => {
  for (const ids of ['1042,1043', '#1042, #1043', '#1042 1043']) {
    const { out, requests } = await startNext(CLAIM_ROUTE, 'start', '31', '--as', 'groom', '--next', ids)
    assert.equal(out.status, 0, `${ids}: ${out.stderr}`)
    assert.deepEqual(requests[0].body.next, [1042, 1043], ids)
  }
})

test('API mode: start with an empty --next, or none, sends no list at all', async () => {
  for (const flag of [['--next', ''], ['--next', ' '], []]) {
    const { out, requests } = await startNext(CLAIM_ROUTE, 'start', '31', '--as', 'groom', ...flag)
    assert.equal(out.status, 0, out.stderr)
    assert.equal(Object.hasOwn(requests[0].body, 'next'), false, JSON.stringify(flag))
  }
})

test('API mode: start --next refuses what is no issue number by name, before any request', async () => {
  const { out, requests } = await startNext({}, 'start', '31', '--as', 'groom', '--next', '1042,task-3')
  assert.equal(out.status, 1)
  assert.match(out.stderr, /task-3/)
  assert.deepEqual(requests, [])
})

// A list only means something on a groom's claim. Taken silently anywhere else, it would be a queue its author believes is published.
test('--next with no value, on another verb or without --as groom is a usage error in both kinds of project', async () => {
  const wrong = [
    ['start', '31', '--as', 'groom', '--next'],
    ['start', '31', '--as', 'execute', '--next', '1042'],
    ['start', '31', '--next', '1042'],
    ['stop', '31', '--next', '1042'],
  ]
  for (const args of wrong) {
    const { out, requests } = await startNext({}, ...args)
    assert.equal(out.status, 1, args.join(' '))
    assert.match(out.stderr, /^usage: backlog\.mjs start <id> \[--as groom\|execute\] \[--next "<ids>"\]$/m)
    assert.deepEqual(requests, [])

    const { dir, openBugPath } = boardFixture()
    const before = fs.readFileSync(openBugPath, 'utf8')
    const files = run(dir, ...args.map((a) => (a === '31' ? 'bug-7' : a)))
    assert.equal(files.status, 1, args.join(' '))
    assert.match(files.stderr, /^usage: backlog\.mjs start <id>/m)
    assert.equal(fs.readFileSync(openBugPath, 'utf8'), before)
  }
})

test('API mode: start --next leaves the rules about the list to the route, and prints its refusal', async () => {
  const refusal = { '/api/items/claim': { status: 400, body: { error: 'next names #31, the item being claimed' } } }
  const { out, requests } = await startNext(refusal, 'start', '31', '--as', 'groom', '--next', '31,1042,1042')
  assert.equal(out.status, 1)
  assert.match(out.stderr, /next names #31, the item being claimed/)
  assert.deepEqual(requests[0].body.next, [31, 1042, 1042])
})

// One command line serves both kinds of project, so the skill needs no second one: a files project has no other machine to tell.
test('CLI start --next in a files project writes the same file as without it', () => {
  const written = (...flag) => {
    const { dir, openBugPath } = boardFixture()
    const out = run(dir, 'start', 'bug-7', '--as', 'groom', ...flag)
    assert.equal(out.status, 0, out.stderr)
    return fs.readFileSync(openBugPath, 'utf8').replace(/^(started|updated): .*$/gm, '$1: <stamp>')
  }
  assert.equal(written('--next', 'bug-8,bug-9'), written())
})

// Without a session id the identity is `<user>@<host>` — stable across the two PROCESSES `start` and `stop` run in, and honest about who it names.
test('API mode: start falls back to user@host when there is no session id', async () => {
  const { dir } = trackerFixture()
  const env = apiEnv(0)
  delete env.CLAUDE_CODE_SESSION_ID
  const { requests } = await withApi({ '/api/items/claim': { status: 201, body: { commentId: 1, record: {} } } }, async (port) =>
    await runNode(dir, { ...env, BM_API_PORT: String(port) }, 'start', '31', '--as', 'groom'),
  )

  assert.match(requests[0].body.session, /^[^@]+@.+$/)
})

test('API mode: start reports a lost race with the holder-s session and the age of its heartbeat', async () => {
  const { dir } = trackerFixture()
  const { out } = await withApi(
    {
      '/api/items/claim': {
        status: 409,
        body: { error: '#31 is already in progress (session A)', holder: { session: 'A', heartbeat: '2026-09-18T10:00:00Z', ageMs: 4 * 60 * 1000, commentId: 100 } },
      },
    },
    async (port) => await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'start', '31', '--as', 'groom'),
  )

  assert.equal(out.status, 1)
  assert.match(out.stderr, /session A/)
  assert.match(out.stderr, /heartbeat 4m ago/)
  // And who THIS session is (bug-45) — without it the reader has the holder's id and no way to tell it apart from their own.
  assert.match(out.stderr, /this session is sess-mine/)
})

/* bug-46. A claim published a session id and nothing else, and a session id names a transcript on exactly one machine — so the one check a reader on another
   machine can run ("is there a session by that id here?") answers no for every foreign claim, live or dead, and that no was read as proof of death. The host
   is what the CLI knows and the server must not derive: the server may be in the compose stack, where `os.hostname()` is a container id. */
test('API mode: start sends the host beside the session, as user@host', async () => {
  const { dir } = trackerFixture()
  const { requests } = await withApi({ '/api/items/claim': { status: 201, body: { commentId: 1, record: {} } } }, async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'start', '31', '--as', 'groom'),
  )

  assert.match(requests[0].body.host, /^[^@]+@.+$/)
  // The session stays the identity and is NOT widened into it: three sites compare it raw.
  assert.equal(requests[0].body.session, 'sess-mine')
})

test('API mode: start names both machines when the holder-s claim recorded one', async () => {
  const { dir } = trackerFixture()
  const { out } = await withApi(
    {
      '/api/items/claim': {
        status: 409,
        body: {
          error: '#31 is already in progress (session A)',
          holder: { session: 'A', host: 'futin@linux-box', heartbeat: '2026-09-18T10:00:00Z', ageMs: 4 * 60 * 1000, commentId: 100 },
        },
      },
    },
    async (port) => await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'start', '31', '--as', 'groom'),
  )

  assert.equal(out.status, 1)
  assert.match(out.stderr, /session A on futin@linux-box, heartbeat 4m ago/)
  assert.match(out.stderr, /this session is sess-mine on [^@\s]+@\S+/)
})

/* And degrades to the old line, whole, when the holder recorded no host — never to `on unknown`, and never to naming OUR host beside their blank. The reader
   is comparing two sides: a line that says where we are and says nothing about them invites exactly the inference this bug is made of. */
test('API mode: start prints today-s refusal line when the holder recorded no host', async () => {
  const { dir } = trackerFixture()
  const { out } = await withApi(
    {
      '/api/items/claim': {
        status: 409,
        body: { error: '#31 is already in progress (session A)', holder: { session: 'A', heartbeat: '2026-09-18T10:00:00Z', ageMs: 4 * 60 * 1000, commentId: 100 } },
      },
    },
    async (port) => await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'start', '31', '--as', 'groom'),
  )

  assert.equal(out.status, 1)
  assert.equal(
    out.stderr.trim(),
    "#31 is already in progress (session A, heartbeat 4m ago) — this session is sess-mine — losing the race ends this session's work on this item",
  )
})

/* bug-47. This line is the ONE sentence a losing session reliably reads — whichever skill is driving it, or none — and it carried a heartbeat age and no
   rule. An age plus a readable `CLAIM_STALE_MS` is a deadline computable to the second, and a deadline with nothing said about it reads as a countdown: the
   session that produced this bug scheduled a re-claim for the moment the window closed and worked through the wait. The age STAYS — it is exactly what a
   person deciding whether to wait thirty seconds or walk away needs, and removing it stops nothing, since `show --json` prints the same heartbeat. What the
   line was missing is the rule, so the two now travel together and neither can be read without the other. */
test('API mode: start-s lost-race refusal ends with the rule, and still carries the age', async () => {
  const { dir } = trackerFixture()
  const { out } = await withApi(
    {
      '/api/items/claim': {
        status: 409,
        body: {
          error: '#31 is already in progress (session A)',
          holder: { session: 'A', host: 'futin@linux-box', heartbeat: '2026-09-18T10:00:00Z', ageMs: 4 * 60 * 1000, commentId: 100 },
        },
      },
    },
    async (port) => await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'start', '31', '--as', 'execute'),
  )

  assert.equal(out.status, 1)
  // Both halves, asserted separately: the rule is worthless without the evidence, and the evidence is what this bug is made of without the rule.
  assert.match(out.stderr, /heartbeat 4m ago/)
  assert.match(out.stderr, /— losing the race ends this session's work on this item$/m)
})

test('API mode: show names the machine beside each session, empty when the claim recorded none', async () => {
  const { dir } = trackerFixture()
  const claim = (record) => ({
    '/api/items': { body: { items: [apiItem({ projectPath: dir, started: '2026-09-18T10:00:00Z', phase: 'groom' })], errors: [] } },
    '/api/items/body': { body: '# body\n' },
    '/api/items/claim': { body: { commentId: 100, record } },
  })
  const held = { v: 1, session: 'e33d0074', phase: 'groom', at: '2026-09-18T10:00:00Z', heartbeat: '2026-09-18T10:05:00Z', counters: {} }

  const { out } = await withApi(claim({ ...held, host: 'futin@linux-box' }), async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'show', '31'),
  )
  assert.equal(out.status, 0)
  assert.match(out.stdout, /claim-host: futin@linux-box/)
  assert.match(out.stdout, /this-host: [^@\s]+@\S+/)

  // Empty rather than absent, the rule `claim-session:` already follows: a key that disappears is a second shape for every skill to handle.
  const { out: hostless } = await withApi(claim(held), async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'show', '31'),
  )
  assert.match(hostless.stdout, /claim-host: \n/)
})

/* ---------------------------------------------------------------------------
 * `BM_MACHINE_NAME` — the name this machine publishes.
 *
 * `hostIdentity()` is written onto a claim comment, and on a PUBLIC repository that comment publishes the OS username and the hostname of every machine that
 * ever touches an item. The nickname is the machine's own answer to "who are you" — chosen by the person who owns the box, compared for equality exactly as
 * `<user>@<host>` was, and readable to the next person the way a digest would not be.
 *
 * It is read where `BM_API_PORT` and `BM_REGISTRY_FILE` are read, from the environment and nowhere else, and it changes NOTHING when it is unset.
 * --------------------------------------------------------------------------- */

test('API mode: BM_MACHINE_NAME is the machine a claim names, in place of <user>@<host>', async () => {
  const { dir } = trackerFixture()
  const claim = {
    '/api/items': { body: { items: [apiItem({ projectPath: dir })], errors: [] } },
    '/api/items/body': { body: '# body\n' },
    '/api/items/claim': { body: null },
  }

  const { out } = await withApi(claim, async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine', BM_MACHINE_NAME: 'laptop' }), 'show', '31'),
  )

  assert.equal(out.status, 0)
  assert.match(out.stdout, /this-host: laptop\n/)
  // The username must not survive anywhere in the output: publishing it is the whole thing the nickname exists to stop.
  assert.ok(!out.stdout.includes(os.userInfo().username), 'a nicknamed machine must not print its OS username')
})

test('API mode: a blank BM_MACHINE_NAME falls back to <user>@<host> rather than naming nobody', async () => {
  const { dir } = trackerFixture()
  const claim = {
    '/api/items': { body: { items: [apiItem({ projectPath: dir })], errors: [] } },
    '/api/items/body': { body: '# body\n' },
    '/api/items/claim': { body: null },
  }

  const { out } = await withApi(claim, async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine', BM_MACHINE_NAME: '   ' }), 'show', '31'),
  )

  assert.equal(out.status, 0)
  // An empty machine name is the state `ClaimRecord.host`'s own doc refuses to invent a word for: absence must mean "not recorded", so a blank setting has to
  // read as no setting at all rather than as a claim held by the empty string.
  assert.match(out.stdout, new RegExp(`this-host: ${os.userInfo().username}@`))
})

// The billing semantics `stopItem` already has, reproduced against a claim comment instead of frontmatter: the seeded total plus this session's seconds, into
// the bucket the claim's own `phase` names.
test('API mode: stop bills the elapsed seconds on top of the claim-s seeded counters', async () => {
  const { dir } = trackerFixture()
  const at = new Date(Date.now() - 90_000).toISOString()
  const { out, requests } = await withApi(
    {
      '/api/items/claim': {
        body: { commentId: 100, record: { v: 1, session: 'sess-abc', phase: 'groom', at, heartbeat: new Date().toISOString(), counters: { groomElapsed: 10, executeElapsed: 0, groomTokens: 0, executeTokens: 0 } } },
      },
      '/api/items/release': { status: 201, body: { commentId: 100, record: {} } },
    },
    async (port) => await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-abc' }), 'stop', '31'),
  )

  assert.equal(out.status, 0)
  assert.equal(out.stdout.trim(), 'gh:futin/x#31')
  const release = requests.find((r) => r.path === '/api/items/release')
  assert.equal(release.body.commentId, 100)
  assert.equal(release.body.reason, 'stopped')
  // bug-42 gave `release` a second authority — the RUN that owns the claim — and a hand stop is deliberately not in it. `backlog.mjs` sends no `runId`,
  // so the only claim it can ever release is one it holds itself or one that is already dead; its own client-side refusal above stays the first gate.
  assert.ok(!('runId' in release.body), 'a hand stop must never assert run authority')
  // 10 seeded + 90 this session, with a second of tolerance for the clock between the two lines above.
  assert.ok(Math.abs(release.body.counters.groomElapsed - 100) <= 1, `billed ${release.body.counters.groomElapsed}`)
})

// `--abandon` sends NO counters key, which is not the same as sending zeros: zeros would OVERWRITE the seeded totals and erase every earlier session's work.
test('API mode: stop --abandon releases with no counters at all', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi(
    {
      '/api/items/claim': {
        body: { commentId: 100, record: { v: 1, session: 'sess-abc', phase: 'groom', at: new Date(Date.now() - 90_000).toISOString(), heartbeat: new Date().toISOString(), counters: { groomElapsed: 10, executeElapsed: 0, groomTokens: 0, executeTokens: 0 } } },
      },
      '/api/items/release': { status: 201, body: { commentId: 100, record: {} } },
    },
    async (port) => await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-abc' }), 'stop', '31', '--abandon'),
  )

  assert.equal(out.status, 0)
  const release = requests.find((r) => r.path === '/api/items/release')
  assert.equal(release.body.reason, 'abandoned')
  assert.ok(!('counters' in release.body), 'counters must be absent, never zeroed')
})

// `stop --why`: the reason travels on the release, cut here as the server would cut it, and a file that cannot give one never keeps the claim held.
const liveHandClaim = () => ({
  '/api/items/claim': {
    body: { commentId: 100, record: { v: 1, session: 'sess-abc', phase: 'execute', at: new Date().toISOString(), heartbeat: new Date().toISOString(), counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 } } },
  },
  '/api/items/release': { status: 201, body: { commentId: 100, record: {} } },
})

async function stopWith(args, fileText) {
  const { dir } = trackerFixture()
  if (fileText !== undefined) fs.writeFileSync(path.join(dir, 'why.txt'), fileText)
  const { out, requests } = await withApi(liveHandClaim(), async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-abc' }), 'stop', '31', ...args),
  )
  return { out, release: requests.find((r) => r.path === '/api/items/release') }
}

test('API mode: stop --why sends the reason, the branch and the uncommitted flag', async () => {
  const { out, release } = await stopWith(['--why', 'why.txt', '--branch', 'execute/31', '--uncommitted', '--keep-started'], '  waits for #437\n')
  assert.equal(out.status, 0)
  assert.doesNotMatch(out.stderr, /warning/)
  assert.equal(release.body.reason, 'stopped')
  assert.deepEqual(release.body.stopped, { why: 'waits for #437', branch: 'execute/31', uncommitted: true })
})

test('API mode: stop --why cuts a long reason before sending it', async () => {
  const { release } = await stopWith(['--why', 'why.txt'], 'x'.repeat(1001))
  assert.deepEqual(release.body.stopped, { why: `${'x'.repeat(999)}…` })
})

test('API mode: a plain stop sends no stopped key', async () => {
  const { release } = await stopWith([])
  assert.ok(!('stopped' in release.body))
})

test('API mode: stop --why with a file that gives no reason warns, releases without one and exits 0', async () => {
  for (const fileText of [undefined, '', ' \n ']) {
    const { out, release } = await stopWith(['--why', 'why.txt', '--branch', 'execute/31'], fileText)
    assert.equal(out.status, 0)
    assert.equal(out.stderr.split('\n').filter((line) => line.startsWith('warning:')).length, 1, out.stderr)
    assert.match(out.stderr, /warning: .*why\.txt.*without a reason/)
    assert.equal(release.body.reason, 'stopped')
    assert.ok(!('stopped' in release.body))
  }
})

test('stop refuses --why beside --abandon, --branch or --uncommitted without --why, a flag with no value, and any of them on start', async () => {
  const { dir } = trackerFixture()
  const bad = [
    ['stop', '31', '--why', 'why.txt', '--abandon'],
    ['stop', '31', '--why', '--abandon'],
    ['stop', '31', '--branch', 'execute/31'],
    ['stop', '31', '--uncommitted'],
    ['stop', '31', '--why'],
    ['stop', '31', '--why', 'why.txt', '--branch'],
    ['start', '31', '--as', 'execute', '--why', 'why.txt'],
    ['start', '31', '--as', 'execute', '--branch', 'b'],
    ['start', '31', '--as', 'execute', '--uncommitted'],
  ]
  for (const args of bad) {
    const out = run(dir, ...args)
    assert.equal(out.status, 1, args.join(' '))
    assert.match(out.stderr, /usage: backlog\.mjs start/, args.join(' '))
    assert.match(out.stderr, /\[--why <file>\] \[--branch <name>\] \[--uncommitted\]/)
  }
})

test('a files project warns that --why is not recorded and stops as usual', () => {
  const { dir, backlog } = backlogFixture()
  run(dir, 'init')
  fs.writeFileSync(path.join(backlog, 'tasks', 'open', 'task-1-a-title.md'), '---\nid: task-1\ntitle: a title\ncreated: 2026-09-01\n---\n')
  assert.equal(run(dir, 'start', 'task-1', '--as', 'execute').status, 0)
  const out = run(dir, 'stop', 'task-1', '--why', 'missing.txt')
  assert.equal(out.status, 0)
  assert.match(out.stderr, /warning: --why is not recorded in a files project/)
  assert.doesNotMatch(fs.readFileSync(out.stdout.trim(), 'utf8'), /^started:/m)
})

test('API mode: stop on an item with no live claim is exit 1 and releases nothing', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi({ '/api/items/claim': { body: null } }, async (port) =>
    await runNode(dir, apiEnv(port), 'stop', '31'),
  )

  assert.equal(out.status, 1)
  assert.match(out.stderr, /not in progress/)
  assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
})

/* ---------------------------------------------------------------------------
 * bug-48 — `abort`, the human sibling of `orchestrate.mjs abort`.
 *
 * A hand-run session killed mid-item passes through no terminal stage, so it releases nothing, and the old release triple answered about nobody who still
 * exists: the holder is gone, a hand claim carries no `run` by construction, and the claim is fresh because `heartbeat` was re-stamped seconds before the
 * kill. The item then read as in progress on every machine for fifteen minutes with no command anywhere to clear it.
 *
 * The PROOF that the holder is gone is this CLI's, not the server's — the server can see neither the caller's filesystem nor its process table — so the
 * three refusals below are where the narrowness lives, and they are what these cases pin.
 * --------------------------------------------------------------------------- */

/** What `hostIdentity()` computes inside the child: the same `<user>@<host>` this process would compute, since the child runs here. */
const THIS_HOST = `${os.userInfo().username}@${os.hostname()}`

/** A live claim held by a session that is not this one, on a machine the case names. */
const abortableClaim = (over = {}) => ({
  '/api/items/claim': {
    body: {
      commentId: 100,
      record: {
        v: 1,
        session: 'sess-gone',
        host: THIS_HOST,
        phase: 'execute',
        at: new Date(Date.now() - 600_000).toISOString(),
        heartbeat: new Date().toISOString(),
        counters: { groomElapsed: 0, executeElapsed: 40, groomTokens: 0, executeTokens: 900 },
        ...over,
      },
    },
  },
  '/api/items/release': { status: 201, body: { commentId: 100, record: {} } },
})

/* Claude Code's own process registry, `<configDir>/sessions/<pid>.json` — the evidence `abort` reads since bug-49. A temp config dir per case, never the
   real one: the real registry holds this machine's live sessions, and none of them is `sess-aborting`, so every case would read the self-check as failed. */
function registryFixture(entries = [], { self = true } = {}) {
  const config = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-registry-')))
  const sessions = path.join(config, 'sessions')
  fs.mkdirSync(sessions, { recursive: true })
  const all = self ? [{ pid: process.pid, sessionId: 'sess-aborting', procStart: selfProcStart() }, ...entries] : entries
  all.forEach((entry, i) => fs.writeFileSync(path.join(sessions, `${entry.pid ?? `x${i}`}-${i}.json`), JSON.stringify(entry)))
  return { config, sessions }
}

/** This process's start time the way the registry records it on Linux — field 22 of `/proc/<pid>/stat` — or a date string where there is no `/proc`,
 *  which is the shape macOS writes and which the CLI never compares.
 *
 *  Derived independently of `procStartOf`, which splits after the LAST `)`: an oracle copied from the code under test agrees with it whatever the index
 *  is. Here the prefix is rebuilt from what it is made of — the pid and `/proc/self/comm` — and stripped exactly, so the stat line is the fields in order
 *  and field 22 is 1-based field 22. */
function selfProcStart() {
  try {
    const stat = fs.readFileSync('/proc/self/stat', 'utf8')
    const comm = fs.readFileSync('/proc/self/comm', 'utf8').replace(/\n$/, '')
    const prefix = `${process.pid} (${comm}) `
    assert.ok(stat.startsWith(prefix), `unexpected /proc/self/stat prefix: ${stat.slice(0, 40)}`)
    const fields = [String(process.pid), `(${comm})`, ...stat.slice(prefix.length).trim().split(' ')]
    return fields[22 - 1]
  } catch (e) {
    if (e instanceof assert.AssertionError) throw e
    return new Date().toString()
  }
}

/** A pid that is certainly not running: a child spawned and reaped before the case reads it. */
const deadPid = () => spawnSync('node', ['-e', '']).pid

const abortEnv = (port, config, extra = {}) => apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-aborting', CLAUDE_CONFIG_DIR: config, ...extra })

test('API mode: abort releases a live claim whose holding session is gone from THIS machine', async () => {
  const { dir } = trackerFixture()
  const { config } = registryFixture()
  const { out, requests } = await withApi(abortableClaim(), async (port) => await runNode(dir, abortEnv(port, config), 'abort', '31'))

  assert.equal(out.status, 0, out.stderr)
  const releases = requests.filter((r) => r.path === '/api/items/release')
  assert.equal(releases.length, 1, 'abort must release the claim exactly once')
  const release = releases[0]
  assert.equal(release.body.commentId, 100)
  // The same word `orchestrate.mjs abort` writes (bug-40), because it is the same event: a session torn down without passing through a terminal stage.
  assert.equal(release.body.reason, 'aborted')
  assert.equal(release.body.session, 'sess-aborting')
  // The assertion the server's fourth clause is decided on — and never a `runId`, which a person at a terminal has no standing to claim.
  assert.equal(release.body.host, THIS_HOST)
  assert.ok(!('runId' in release.body), 'a hand abort must never assert run authority')
  // `--abandon`'s rule, for `--abandon`'s reason: the stretch between the last heartbeat and the kill is not work anybody did, and zeros would erase what
  // every earlier session accumulated. The key's ABSENCE is the assertion, not that it is zero.
  assert.ok(!('counters' in release.body), 'counters must be absent, never zeroed')
})

/* The regression case, and the repro of bug-49: the heartbeat that stamped the claim was a tool call INSIDE the holding session, whose `tool_result` lands in
   its transcript after the beat — so every session killed after its last heartbeat has a transcript newer than that beat. bug-48's mtime check refused
   exactly this, which is why the repro had to be cleared with a raw `POST /api/items/release`. A transcript is not evidence of a process. */
test('API mode: abort releases when the holder-s transcript is NEWER than the heartbeat but no registry file names it', async () => {
  const { dir } = trackerFixture()
  const { config } = registryFixture()
  const projects = path.join(config, 'projects')
  const beat = new Date(Date.now() - 60_000).toISOString()
  const file = writeTranscript(projects, 'proj-a', 'sess-gone.jsonl', [])
  const fresh = Date.now()
  fs.utimesSync(file, fresh / 1000, fresh / 1000)

  const { out, requests } = await withApi(abortableClaim({ heartbeat: beat }), async (port) => await runNode(dir, abortEnv(port, config), 'abort', '31'))

  assert.equal(out.status, 0, out.stderr)
  assert.equal(requests.filter((r) => r.path === '/api/items/release').length, 1)
})

/* The check that makes `abort` a repair rather than a seizure. Without it, a second session on the same laptop could take an item out from under the
   person holding it at a terminal. The registry file and its pid are named, because "something is still running" with no evidence attached is exactly the
   unanswerable refusal bug-48 was about. */
test('API mode: abort refuses while a registry file names the holding session and its pid is running', async () => {
  const { dir } = trackerFixture()
  const { config } = registryFixture([{ pid: process.pid, sessionId: 'sess-gone', procStart: selfProcStart() }])

  const { out, requests } = await withApi(abortableClaim(), async (port) => await runNode(dir, abortEnv(port, config), 'abort', '31'))

  assert.equal(out.status, 1)
  assert.ok(out.stderr.includes(`${process.pid}-1.json`), `the registry file must be named: ${out.stderr}`)
  assert.ok(out.stderr.includes(`pid ${process.pid}`), `the pid must be named: ${out.stderr}`)
  assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
})

// A hard kill leaves the registry file behind; its pid is what says the process is gone.
test('API mode: abort releases when the registry file naming the holder points at a pid that is not running', async () => {
  const { dir } = trackerFixture()
  const { config } = registryFixture([{ pid: deadPid(), sessionId: 'sess-gone', procStart: '1' }])

  const { out, requests } = await withApi(abortableClaim(), async (port) => await runNode(dir, abortEnv(port, config), 'abort', '31'))

  assert.equal(out.status, 0, out.stderr)
  assert.equal(requests.filter((r) => r.path === '/api/items/release').length, 1)
})

// A reused pid: running, but not the process the file was written for. Only Linux can tell, from `/proc/<pid>/stat`; elsewhere the pid test stands alone,
// and a running pid reads as the session — the safe direction, a refusal rather than a seizure. Run on every platform, asserting the one it is on, so a
// macOS run checks its own half instead of skipping.
test('API mode: abort releases when the holder-s pid is running but its procStart differs, and refuses where there is no /proc to tell', async () => {
  const hasProc = fs.existsSync('/proc/self/stat')
  const { dir } = trackerFixture()
  const { config } = registryFixture([{ pid: process.pid, sessionId: 'sess-gone', procStart: String(Number(selfProcStart()) + 1) }])

  const { out, requests } = await withApi(abortableClaim(), async (port) => await runNode(dir, abortEnv(port, config), 'abort', '31'))

  if (hasProc) {
    assert.equal(out.status, 0, out.stderr)
    assert.equal(requests.filter((r) => r.path === '/api/items/release').length, 1)
  } else {
    assert.equal(out.status, 1)
    assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
  }
})

// macOS's shape on any platform: `procStart` is a date string, never compared, so a running pid alone reads as the live session and `abort` refuses.
test('API mode: abort refuses when the holder-s pid is running and its procStart is the macOS date shape', async () => {
  const { dir } = trackerFixture()
  const { config } = registryFixture([{ pid: process.pid, sessionId: 'sess-gone', procStart: 'Mon Oct 26 2026 09:00:00 GMT+0000' }])

  const { out, requests } = await withApi(abortableClaim(), async (port) => await runNode(dir, abortEnv(port, config), 'abort', '31'))

  assert.equal(out.status, 1)
  assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
})

/* Fail CLOSED on a registry this build cannot read or does not understand: a misread there turns every live neighbour into a dead one. Three shapes of
   "cannot tell", each exit 1 with no request. */
test('API mode: abort refuses when the session registry directory is absent', async () => {
  const { dir } = trackerFixture()
  const config = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-registry-')))

  const { out, requests } = await withApi(abortableClaim(), async (port) => await runNode(dir, abortEnv(port, config), 'abort', '31'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /cannot tell/)
  assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
})

test('API mode: abort refuses when a registry file carries no sessionId', async () => {
  const { dir } = trackerFixture()
  const { config } = registryFixture([{ pid: deadPid(), procStart: '1' }])

  const { out, requests } = await withApi(abortableClaim(), async (port) => await runNode(dir, abortEnv(port, config), 'abort', '31'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /cannot tell/)
  assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
})

// The self-check: a session that cannot find ITSELF in the registry is reading a registry whose shape changed, and its "nothing names the holder" means
// nothing either.
test('API mode: abort refuses when the aborting session has no live entry of its own', async () => {
  const { dir } = trackerFixture()
  const { config } = registryFixture([], { self: false })

  const { out, requests } = await withApi(abortableClaim(), async (port) => await runNode(dir, abortEnv(port, config), 'abort', '31'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /cannot tell/)
  assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
})

/* Cross-machine is refused and the message says the honest thing. There is deliberately no remote path: a machine that cannot answer cannot prove
   anything, and the fifteen-minute window is the protocol's own repair for exactly that case. */
test('API mode: abort refuses a claim held on another machine, naming both hosts', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi(abortableClaim({ host: 'futin@other-box' }), async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-aborting' }), 'abort', '31'),
  )

  assert.equal(out.status, 1)
  assert.match(out.stderr, /futin@other-box/)
  assert.ok(out.stderr.includes(THIS_HOST), `this machine must be named too: ${out.stderr}`)
  assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
})

// A claim written before bug-46 recorded no machine, and absence means "the machine was not recorded", never "this one" — so there is nothing here to
// assert same-host on, and the server would refuse the release anyway.
test('API mode: abort refuses a claim that recorded no host at all', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi(abortableClaim({ host: undefined }), async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-aborting' }), 'abort', '31'),
  )

  assert.equal(out.status, 1)
  assert.match(out.stderr, /recorded no machine/)
  assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
})

test('API mode: abort on a released claim is exit 1 and releases nothing', async () => {
  const { dir } = trackerFixture()
  const routes = abortableClaim()
  routes['/api/items/claim'].body.record.released = { at: new Date().toISOString(), reason: 'stopped', by: 'sess-gone' }

  const { out, requests } = await withApi(routes, async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-aborting' }), 'abort', '31'),
  )

  assert.equal(out.status, 1)
  assert.match(out.stderr, /not in progress/)
  assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
})

/* A dead claim needs no abort at all: the next `start` retires it, which is the protocol's own repair. Exit 0, because the caller's goal — the item is
   not blocking anybody — is already true, and a release nobody needed would only add a second record of a session that did nothing. */
test('API mode: abort on a DEAD claim makes no request and says the next start retires it', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi(abortableClaim({ heartbeat: new Date(Date.now() - 16 * 60 * 1000).toISOString() }), async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-aborting' }), 'abort', '31'),
  )

  assert.equal(out.status, 0)
  assert.match(out.stdout, /start/)
  assert.deepEqual(requests.filter((r) => r.path === '/api/items/release'), [])
})

// The fourth verb that exists only in a tracker project, refused in files mode the way the other three are: the command IS known, it just has no meaning
// against a store on disk — and the files store's equivalent already exists.
test('files mode: abort is a usage refusal naming stop --abandon', async () => {
  const { dir, backlog } = backlogFixture()
  run(dir, 'init')
  fs.writeFileSync(path.join(backlog, 'bugs', 'open', 'bug-1-a.md'), '---\nid: bug-1\ntitle: a\ncreated: 2026-09-01\n---\n\nbody\n')

  const { out, requests } = await withApi({}, async (port) => await runNode(dir, apiEnv(port), 'abort', 'bug-1'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /stop <id> --abandon|stop bug-1 --abandon/)
  assert.deepEqual(requests, [])
})

test('API mode: heartbeat posts the claim-s comment id', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi(
    {
      '/api/items/claim': { body: { commentId: 100, record: { v: 1, session: 'A', phase: 'groom', at: '2026-09-18T10:00:00Z', heartbeat: '2026-09-18T10:05:00Z', counters: {} } } },
      '/api/items/heartbeat': { status: 201, body: { commentId: 100, record: {} } },
    },
    async (port) => await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-beat' }), 'heartbeat', '31'),
  )

  assert.equal(out.status, 0)
  // `session` is not decoration (bug-45): the route refuses a heartbeat from anyone but the holder, and a CLI that sent none could neither be refused nor
  // tell a session whether the claim it is beating is its own.
  assert.deepEqual(requests.find((r) => r.path === '/api/items/heartbeat').body, { project: dir, id: '#31', commentId: 100, session: 'sess-beat' })
})

/* bug-45. This is the case the incident turned on. A session that had already LOST the race ran `heartbeat` as an "is this claim mine?" oracle, got exit 0
   back, and groomed an issue another machine was executing. The answer has to be a refusal, and it has to name both sides — the holder, so the reader knows
   who to wait for, and THIS session, so "is it mine?" is answerable from the one line rather than from a variable nobody prints. */
test('API mode: heartbeat on another session-s claim is refused, naming the holder and this session', async () => {
  const { dir } = trackerFixture()
  const { out, requests } = await withApi(
    {
      '/api/items/claim': { body: { commentId: 100, record: { v: 1, session: 'e33d0074', phase: 'groom', at: '2026-09-18T10:00:00Z', heartbeat: '2026-09-18T10:05:00Z', counters: {} } } },
      '/api/items/heartbeat': {
        status: 409,
        body: { error: 'claim 100 on #31 belongs to session e33d0074', holder: { session: 'e33d0074', heartbeat: '2026-09-18T10:05:00Z', ageMs: 3 * 60 * 1000, commentId: 100 } },
      },
    },
    async (port) => await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'heartbeat', '31'),
  )

  assert.equal(out.status, 1)
  assert.match(out.stderr, /session e33d0074/)
  assert.match(out.stderr, /heartbeat 3m ago/)
  assert.match(out.stderr, /this session is sess-mine/)
  assert.equal(requests.find((r) => r.path === '/api/items/heartbeat').body.session, 'sess-mine')
})

test('API mode: comment posts the file-s bytes', async () => {
  const { dir } = trackerFixture()
  const file = path.join(dir, 'c.md')
  fs.writeFileSync(file, '## Outcome\n\nit failed\n')

  const { out, requests } = await withApi({ '/api/items/comment': { status: 201, body: { commentId: 101, url: 'https://github.com/futin/x/issues/31#issuecomment-101' } } }, async (port) =>
    await runNode(dir, apiEnv(port), 'comment', '31', '--body', file),
  )

  assert.equal(out.status, 0)
  assert.deepEqual(requests[0].body, { project: dir, id: '#31', body: '## Outcome\n\nit failed\n' })
})

test('API mode: body sends the caller-s ifUpdatedAt, and a 409 says to read it again', async () => {
  const { dir } = trackerFixture()
  const file = path.join(dir, 'b.md')
  fs.writeFileSync(file, '# new body\n')

  const ok = await withApi({ '/api/items/body': { status: 201, body: { id: '#31', updatedAt: '2026-09-18T11:00:00Z' } } }, async (port) =>
    await runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' }), 'body', '31', '--body', file, '--if-updated-at', '2026-09-18T10:00:00Z'),
  )
  assert.equal(ok.out.status, 0)
  // `session` rides every body write (#341): it is what the server pins the body to.
  assert.deepEqual(ok.requests[0].body, { project: dir, id: '#31', body: '# new body\n', ifUpdatedAt: '2026-09-18T10:00:00Z', session: 'sess-mine' })

  const stale = await withApi({ '/api/items/body': { status: 409, body: { error: 'changed', updatedAt: '2026-09-18T11:30:00Z' } } }, async (port) =>
    await runNode(dir, apiEnv(port), 'body', '31', '--body', file, '--if-updated-at', '2026-09-18T10:00:00Z'),
  )
  assert.equal(stale.out.status, 1)
  assert.match(stale.out.stderr, /show it again/)
  assert.match(stale.out.stderr, /2026-09-18T11:30:00Z/)
})

// `review <id> on|off` — the in-review guard's writer (spec decision 9). execute in `pr` mode runs `on` after a successful push; a person runs `off` when a
// PR closes without merging. The wire shape is the route's: `{ project, id, inReview }`, a real boolean, never the word.
test('API mode: review on posts inReview true, and off posts false', async () => {
  const { dir } = trackerFixture()
  const routes = { '/api/items/review': (body) => ({ status: 201, body: { id: body.id, inReview: body.inReview } }) }

  const on = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'review', '7', 'on'))
  assert.equal(on.out.status, 0, on.out.stderr)
  assert.equal(on.requests.length, 1)
  assert.equal(on.requests[0].method, 'POST')
  assert.equal(on.requests[0].path, '/api/items/review')
  assert.deepEqual(on.requests[0].body, { project: dir, id: '#7', inReview: true })

  const off = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'review', '#7', 'off'))
  assert.equal(off.out.status, 0, off.out.stderr)
  assert.deepEqual(off.requests[0].body, { project: dir, id: '#7', inReview: false })
})

test('API mode: review with neither on nor off is exit 1 and makes no request', async () => {
  const { dir } = trackerFixture()
  for (const args of [['7', 'maybe'], ['7'], []]) {
    const { out, requests } = await withApi({}, async (port) => await runNode(dir, apiEnv(port), 'review', ...args))
    assert.equal(out.status, 1, JSON.stringify(args))
    assert.match(out.stderr, /usage: backlog\.mjs review/, JSON.stringify(args))
    assert.deepEqual(requests, [], JSON.stringify(args))
  }
})

test('API mode: review with the stack down is exit 5', async () => {
  const { dir } = trackerFixture()
  const out = await runNode(dir, apiEnv(1), 'review', '7', 'on')
  assert.equal(out.status, 5)
  assert.match(out.stderr, /pnpm run dev/)
})

test('API mode: a refused review write is exit 1 with the server-s sentence', async () => {
  const { dir } = trackerFixture()
  const { out } = await withApi({ '/api/items/review': { status: 409, body: { error: 'sync is off for futin/x' } } }, async (port) =>
    await runNode(dir, apiEnv(port), 'review', '7', 'on'),
  )
  assert.equal(out.status, 1)
  assert.match(out.stderr, /sync is off for futin\/x/)
})

test('files mode: review is refused as tracker-only', () => {
  const { dir } = backlogFixture()
  run(dir, 'init')
  const out = run(dir, 'review', 'task-1', 'on')
  assert.equal(out.status, 1)
  assert.match(out.stderr, /review is for tracker projects/)
})

// `plan-review <id> on|off` — the unattended-groom guard's writer. A plan a tick wrote while nobody watched carries the `plan-review` label until a person
// approves it, and approval is the verb's `off`: there is deliberately no `--no-plan-review`. The wire shape is the route's `{ project, id, planReview }`,
// a real boolean, never the word.
test('API mode: plan-review on posts planReview true', async () => {
  const { dir } = trackerFixture()
  const routes = { '/api/items/plan-review': (body) => ({ status: 201, body: { id: body.id, planReview: body.planReview } }) }

  const on = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'plan-review', '7', 'on'))
  assert.equal(on.out.status, 0, on.out.stderr)
  assert.equal(on.requests.length, 1)
  assert.equal(on.requests[0].method, 'POST')
  assert.equal(on.requests[0].path, '/api/items/plan-review')
  assert.deepEqual(on.requests[0].body, { project: dir, id: '#7', planReview: true })
  assert.equal(on.out.stdout.trim(), 'gh:futin/x#7 awaiting plan review')
})

test('API mode: plan-review off posts planReview false', async () => {
  const { dir } = trackerFixture()
  const routes = { '/api/items/plan-review': (body) => ({ status: 201, body: { id: body.id, planReview: body.planReview } }) }

  const off = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'plan-review', '#7', 'off'))
  assert.equal(off.out.status, 0, off.out.stderr)
  assert.deepEqual(off.requests[0].body, { project: dir, id: '#7', planReview: false })
  assert.equal(off.out.stdout.trim(), 'gh:futin/x#7 plan approved')
})

test('API mode: plan-review with a bad state prints usage and makes no request', async () => {
  const { dir } = trackerFixture()
  for (const args of [['#3', 'maybe'], ['7'], []]) {
    const { out, requests } = await withApi({}, async (port) => await runNode(dir, apiEnv(port), 'plan-review', ...args))
    assert.equal(out.status, 1, JSON.stringify(args))
    assert.match(out.stderr, /usage: backlog\.mjs plan-review <id> on\|off/, JSON.stringify(args))
    assert.deepEqual(requests, [], JSON.stringify(args))
  }
})

test('API mode: plan-review with the stack down is exit 5', async () => {
  const { dir } = trackerFixture()
  const out = await runNode(dir, apiEnv(1), 'plan-review', '7', 'on')
  assert.equal(out.status, 5)
})

test('files mode: plan-review is refused, and the sentence names the frontmatter line', () => {
  const { dir } = backlogFixture()
  run(dir, 'init')
  const out = run(dir, 'plan-review', 'task-1', 'on')
  assert.equal(out.status, 1)
  assert.equal(
    out.stderr.trim(),
    'plan-review is for tracker projects: in a files project the mark is a `plan-review: true` frontmatter line — delete it and commit to approve',
  )
})

test('API mode: body --plan-review sends planReview true, and the key is absent without it', async () => {
  const { dir } = trackerFixture()
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, '## Plan\n\nreal work\n')
  const routes = { '/api/items/body': { status: 201, body: { id: '#7', updatedAt: '2026-09-19T10:00:00Z' } } }

  const marked = await withApi(routes, async (port) =>
    await runNode(dir, apiEnv(port), 'body', '7', '--body', bodyFile, '--if-updated-at', '2026-09-19T09:00:00Z', '--plan-review'),
  )
  assert.equal(marked.out.status, 0, marked.out.stderr)
  assert.equal(marked.requests[0].body.planReview, true)

  // Approval is `plan-review <id> off`, so a body patch that says nothing leaves the label exactly as it is.
  const plain = await withApi(routes, async (port) =>
    await runNode(dir, apiEnv(port), 'body', '7', '--body', bodyFile, '--if-updated-at', '2026-09-19T09:00:00Z'),
  )
  assert.equal(plain.out.status, 0, plain.out.stderr)
  assert.equal('planReview' in plain.requests[0].body, false)
})

/* #341. The server pins an issue's body to the writing session's live claim, and that pin is what vets an item filed from outside the repo — so `body` has to
   say WHICH session is writing, and it must be the very id `show` prints as `this-session` (the one `start` claimed under), or the server would compare a
   claim against a stranger. And a write that landed but could not be pinned is a 200 with `pinWarning`: one stderr line, exit 0, stdout untouched. */
test('API mode: body sends the session show prints, and a pinWarning is one stderr line on an exit 0', async () => {
  const { dir } = trackerFixture()
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, '## Plan\n\nreal work\n')
  const env = (port) => apiEnv(port, { CLAUDE_CODE_SESSION_ID: 'sess-mine' })
  const showRoutes = {
    '/api/items': { body: { items: [apiItem({ projectPath: dir })], errors: [] } },
    '/api/items/body': { body: '# body\n' },
    '/api/items/claim': { body: null },
  }
  const { out: shown } = await withApi(showRoutes, async (port) => await runNode(dir, env(port), 'show', '31', '--json'))
  assert.equal(shown.status, 0, shown.stderr)
  const session = JSON.parse(shown.stdout).session

  const pinned = await withApi({ '/api/items/body': { body: { id: '#31', updatedAt: '2026-09-19T10:00:00Z' } } }, async (port) =>
    await runNode(dir, env(port), 'body', '31', '--body', bodyFile, '--if-updated-at', '2026-09-19T09:00:00Z'),
  )
  assert.equal(pinned.out.status, 0, pinned.out.stderr)
  const post = pinned.requests.find((r) => r.method === 'POST' && r.path === '/api/items/body')
  assert.equal(post.body.session, session)
  assert.equal(post.body.session, 'sess-mine')
  assert.equal(pinned.out.stderr, '', 'a pinned write says nothing on stderr')

  const warning = "#31's body was written but not pinned (GitHub answered 502) — it stays unvetted if an outsider filed it"
  const unpinned = await withApi({ '/api/items/body': { body: { id: '#31', updatedAt: '2026-09-19T10:00:00Z', pinWarning: warning } } }, async (port) =>
    await runNode(dir, env(port), 'body', '31', '--body', bodyFile, '--if-updated-at', '2026-09-19T09:00:00Z'),
  )
  assert.equal(unpinned.out.status, 0, unpinned.out.stderr)
  assert.equal(unpinned.out.stdout.trim(), '2026-09-19T10:00:00Z')
  assert.equal(unpinned.out.stderr, `warning: ${warning}\n`)
})

test('API mode: new --plan-review sends planReview true, and the key is absent without it', async () => {
  const { dir } = trackerFixture()
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, '## Goal\n\npromoted unattended\n')
  const routes = { '/api/items/create': { status: 201, body: { id: '#77', urn: 'gh:futin/x#77', url: 'u', number: 77 } } }

  const marked = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'new', 'tasks', 't', '--body', bodyFile, '--plan-review'))
  assert.equal(marked.out.status, 0, marked.out.stderr)
  assert.equal(marked.requests[0].body.planReview, true)

  const plain = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'new', 'tasks', 't', '--body', bodyFile))
  assert.equal(plain.out.status, 0, plain.out.stderr)
  assert.equal('planReview' in plain.requests[0].body, false)
})

test('files mode: new --plan-review is refused by name, and makes no request', async () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const { out, requests } = await withApi({}, async (port) => await runNode(dir, apiEnv(port), 'new', 'tasks', 'a title', '--plan-review'))

  assert.equal(out.status, 1)
  assert.equal(
    out.stderr.trim(),
    '--plan-review is a tracker flag: in a files project the mark is a `plan-review: true` frontmatter line, written into the item file',
  )
  assert.deepEqual(requests, [])
})

test('files mode: the three tracker-only verbs are each refused with their own reason', async () => {
  const { dir } = backlogFixture()
  run(dir, 'init')
  const file = path.join(dir, 'x.md')
  fs.writeFileSync(file, 'x\n')

  const heartbeat = run(dir, 'heartbeat', 'bug-1')
  assert.equal(heartbeat.status, 1)
  assert.match(heartbeat.stderr, /files projects have no heartbeat/)

  const comment = run(dir, 'comment', 'bug-1', '--body', file)
  assert.equal(comment.status, 1)
  assert.match(comment.stderr, /files projects have no comment timeline/)

  const body = run(dir, 'body', 'bug-1', '--body', file, '--if-updated-at', 'x')
  assert.equal(body.status, 1)
  assert.match(body.stderr, /files projects have no body route/)
})

// Every request the CLI makes is the shape `SameOriginPostGuard` allows: `application/json`, and NO `Origin` at all — the guard permits an absent origin
// precisely because a non-browser caller cannot forge its way past a check only a browser enforces, and this is that caller.
test('API mode: every request is application/json with no origin header', async () => {
  const { dir } = trackerFixture()
  const file = path.join(dir, 'b.md')
  fs.writeFileSync(file, 'x\n')

  const { requests } = await withApi(
    {
      '/api/items/create': { status: 201, body: { id: '#77', urn: 'gh:futin/x#77', url: 'u', number: 77 } },
      '/api/items/claim': { status: 201, body: { commentId: 1, record: {} } },
    },
    async (port) => {
      await runNode(dir, apiEnv(port), 'new', 'bugs', 't', '--body', file)
      return await runNode(dir, apiEnv(port), 'start', '31', '--as', 'groom')
    },
  )

  assert.ok(requests.length >= 2)
  for (const req of requests) {
    assert.equal(req.headers['content-type'], 'application/json')
    assert.equal(req.headers.origin, undefined)
  }
})

// The other half of "files mode runs today's code byte for byte": a files project must make NO http request at all, on any verb. A fake API that records
// nothing is the only way to state that as a property rather than as an absence of evidence.
test('files mode makes no HTTP request on any verb', async () => {
  const { dir, backlog } = backlogFixture()
  const { requests } = await withApi({}, async (port) => {
    const env = apiEnv(port)
    spawnSync('node', [SCRIPT, 'init'], { encoding: 'utf8', cwd: dir, env })
    spawnSync('node', [SCRIPT, 'new', 'bugs', 'a title'], { encoding: 'utf8', cwd: dir, env })
    fs.writeFileSync(path.join(backlog, 'bugs', 'open', 'bug-1-a-title.md'), '---\nid: bug-1\ntitle: a title\ncreated: 2026-09-01\n---\n\nbody\n')
    spawnSync('node', [SCRIPT, 'board'], { encoding: 'utf8', cwd: dir, env })
    spawnSync('node', [SCRIPT, 'show', 'bug-1'], { encoding: 'utf8', cwd: dir, env })
    spawnSync('node', [SCRIPT, 'start', 'bug-1', '--as', 'groom'], { encoding: 'utf8', cwd: dir, env })
    spawnSync('node', [SCRIPT, 'stop', 'bug-1'], { encoding: 'utf8', cwd: dir, env })
    return spawnSync('node', [SCRIPT, 'move', 'bug-1', 'done'], { encoding: 'utf8', cwd: dir, env })
  })

  assert.deepEqual(requests, [])
})

// `--kind` exists only in API mode, and only because a tracker has nowhere else to put a refactor's flavour: a files capture adds a `kind:` line to the
// frontmatter `new` printed, and on a tracker there is no file to add it to. An unknown value is refused by the SERVER rather than dropped here — GitHub
// creates an unknown label silently on first use, so a dropped one would become a mystery grey label instead of a complaint.
test('API mode: new --kind rides along as the label field', async () => {
  const { dir } = trackerFixture()
  const file = path.join(dir, 'b.md')
  fs.writeFileSync(file, 'x\n')

  const { requests } = await withApi({ '/api/items/create': { status: 201, body: { id: '#77', urn: 'gh:futin/x#77', url: 'u', number: 77 } } }, async (port) =>
    await runNode(dir, apiEnv(port), 'new', 'refactors', 't', '--body', file, '--kind', 'debt'),
  )

  assert.equal(requests[0].body.kind, 'debt')
})

test('files mode: new --kind is refused, the same way --body is', async () => {
  const { dir, backlog } = backlogFixture()
  run(dir, 'init')

  const out = run(dir, 'new', 'refactors', 't', '--kind', 'debt')
  assert.equal(out.status, 1)
  assert.match(out.stderr, /usage: backlog.mjs new/)
  assert.deepEqual(fs.readdirSync(path.join(backlog, 'refactors', 'open')), [])
})

// --- task-46: the four skills' tracker prose ---------------------------------
//
// One section per skill, titled identically so a reader who has found it in one file knows what to look for in the others. Asserted here rather than left to
// review for the same reason every other prose case in this file exists: the skills are the only place a session learns what to do, and a section that
// silently stops being true is a session doing the wrong thing with no error anywhere.

const CAPTURE_SKILL_MD = fileURLToPath(new URL('../../backlog-capture/SKILL.md', import.meta.url))
const BACKLOG_SKILL_MD = fileURLToPath(new URL('./../SKILL.md', import.meta.url))

const TRACKER_SECTION = '## In a tracker project'

test('all four skills carry an identically titled tracker section', () => {
  for (const [name, file] of Object.entries({
    'backlog': BACKLOG_SKILL_MD,
    'backlog-capture': CAPTURE_SKILL_MD,
    'backlog-groom': GROOM_SKILL_MD,
    'backlog-execute': EXECUTE_SKILL_MD,
  })) {
    assert.ok(fs.readFileSync(file, 'utf8').includes(TRACKER_SECTION), `${name}/SKILL.md has no "${TRACKER_SECTION}" section`)
  }
})

// Exit 5 is the one failure mode that is entirely new and entirely outside the tool: no amount of retrying fixes it, and the fix is the same every time. It is
// documented where the tool's exit codes are documented, which is `backlog`'s own SKILL.md.
test('backlog/SKILL.md documents exit 5 and both ways to start the stack', () => {
  const text = fs.readFileSync(BACKLOG_SKILL_MD, 'utf8')
  assert.match(text, /exit `5`/)
  assert.match(text, /pnpm run dev/)
  assert.match(text, /pnpm run docker:up/)
})

// The pair that has to stay in step, and the reason this case is in THIS file rather than only in groom's: the line is printed for a files project and must
// NOT be printed for a tracker one, so the skill has to carry both halves. Asserting only the verbatim line (above) would pass with the tracker exception
// silently dropped, and a session would send somebody looking for a file to `git add` that does not exist.
test('backlog-groom says the on-disk-only line is not printed for a tracker project', () => {
  const text = flatQuoted(GROOM_SKILL_MD)
  assert.ok(text.includes(ON_DISK_LINE), 'the verbatim files-project line is still required')
  assert.ok(
    /`Groomed on disk only` is NOT printed for a tracker project/.test(text),
    'backlog-groom/SKILL.md no longer says the on-disk-only line is skipped for a tracker project',
  )
})

// Groom is the ONLY skill that patches a body (§6.4), and the `--if-updated-at` check is what stops two machines overwriting each other. Both halves asserted:
// the command, and what a refusal means — a session told only the command would retry it with the same stale stamp forever.
test('backlog-groom documents the body patch and what a refusal means', () => {
  const text = flat(GROOM_SKILL_MD)
  assert.match(text, /--if-updated-at/)
  assert.match(text, /re-read and re-apply/i)
})

// Execute's two Outcome paths, both of which change in a tracker project and neither of which may quietly become the other. Neither closes the issue: an
// in-place archive used to `move <id> done`, which shut #194 on GitHub while its fix was still an unpushed local commit, so every machine read the work as
// landed. The archive path now guards the item with `in-review`, comments and releases, and leaves the close to a `Closes #<n>` commit reaching the default
// branch; the failure path comments and moves nothing.
test('backlog-execute documents both tracker Outcome paths, and neither closes the issue', () => {
  const text = flat(EXECUTE_SKILL_MD)
  assert.doesNotMatch(text, /move <id> done --outcome/, 'an execute session closed a tracker issue before its work was pushed')
  assert.match(text, /review <id> on/)
  assert.match(text, /Closes #<n>/)
  assert.match(text, /comment <id> --body/)
  assert.match(text, /nothing moves/)
})

// The heartbeat, in the two skills that hold a claim for long enough to lose one. `backlog` documents the command; these two have to tell a session to USE it.
test('groom and execute both ask for a heartbeat between long steps', () => {
  for (const [name, file] of Object.entries({ 'backlog-groom': GROOM_SKILL_MD, 'backlog-execute': EXECUTE_SKILL_MD })) {
    assert.match(flat(file), /heartbeat between long steps/i, `${name}/SKILL.md no longer asks for a heartbeat between long steps`)
  }
})

// `--keep-started` is accepted and INERT in API mode: a claim's `at` is permanent, so there is nothing for it to preserve. Asserted rather than assumed
// (the review's gap) — "inert by construction" is a claim about the code, and the flag reaching a branch that behaved differently would be silent.
test('API mode: stop --keep-started is identical to a plain stop', async () => {
  const { dir } = trackerFixture()
  const at = new Date(Date.now() - 90_000).toISOString()
  const routes = {
    '/api/items/claim': {
      body: { commentId: 100, record: { v: 1, session: 'sess-abc', phase: 'groom', at, heartbeat: new Date().toISOString(), counters: { groomElapsed: 10, executeElapsed: 0, groomTokens: 0, executeTokens: 0 } } },
    },
    '/api/items/release': { status: 201, body: { commentId: 100, record: {} } },
  }
  const env = { CLAUDE_CODE_SESSION_ID: 'sess-abc' }

  const plain = await withApi(routes, async (port) => await runNode(dir, apiEnv(port, env), 'stop', '31'))
  const kept = await withApi(routes, async (port) => await runNode(dir, apiEnv(port, env), 'stop', '31', '--keep-started'))

  assert.equal(plain.out.status, 0)
  assert.equal(kept.out.status, 0)
  assert.equal(plain.out.stdout, kept.out.stdout)

  const bodyOf = (r) => r.requests.find((q) => q.path === '/api/items/release').body
  const a = bodyOf(plain)
  const b = bodyOf(kept)
  assert.equal(a.reason, b.reason)
  assert.equal(a.commentId, b.commentId)
  // The one number that could differ is the billed total, and it is computed from a clock — so compare it with the same tolerance the plain-stop case uses.
  assert.ok(Math.abs(a.counters.groomElapsed - b.counters.groomElapsed) <= 1)
})

// --- task-47: --runner-fix, the tracker spelling of a frontmatter marker -----
//
// A files capture writes `runner-fix: true` into the item's own frontmatter; a
// tracker item carries a `runner-fix` LABEL and has no file to write a line
// into. So the judgement travels as a flag — on `new` for a promotion, and on
// the one `body` call a groom makes.
//
// `create`'s `runnerFix` field has existed since task-46 with no caller at
// all, which is the carried item that Outcome names. These cases are the
// caller.

test('API mode: new --runner-fix sends runnerFix, and the key is absent without it', async () => {
  const { dir } = trackerFixture()
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, '## Goal\n\nrepair the runner\n')
  const routes = { '/api/items/create': { status: 201, body: { id: '#77', urn: 'gh:futin/x#77', url: 'u', number: 77 } } }

  const marked = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'new', 'tasks', 't', '--body', bodyFile, '--runner-fix'))
  assert.equal(marked.out.status, 0, marked.out.stderr)
  assert.equal(marked.requests[0].body.runnerFix, true)

  // Absent rather than `false`: the route reads it with a strict `=== true`,
  // so sending `false` on every unmarked capture would put a field in every
  // request body for a fact the absence already states.
  const plain = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'new', 'tasks', 't', '--body', bodyFile))
  assert.equal(plain.out.status, 0, plain.out.stderr)
  assert.equal('runnerFix' in plain.requests[0].body, false)
})

/* Its own sentence rather than the usage block `--body` and `--kind` take, and
   the difference is which mistake was made: those two are a caller using the
   tracker CALL SHAPE, where showing both shapes side by side is the answer,
   while this is a caller who knows what they want and is asking the wrong
   writer for it. */
test('files mode: new --runner-fix is refused by name, and makes no request', async () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const { out, requests } = await withApi({}, async (port) => await runNode(dir, apiEnv(port), 'new', 'tasks', 'a title', '--runner-fix'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /frontmatter line/)
  assert.deepEqual(requests, [])
})

test('API mode: body --no-runner-fix sends false, and the two flags together are a usage error', async () => {
  const { dir } = trackerFixture()
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, '## Plan\n\nreal work\n')
  const routes = { '/api/items/body': { status: 201, body: { id: '#7', updatedAt: '2026-09-19T10:00:00Z' } } }

  const off = await withApi(routes, async (port) =>
    await runNode(dir, apiEnv(port), 'body', '7', '--body', bodyFile, '--if-updated-at', '2026-09-19T09:00:00Z', '--no-runner-fix'),
  )
  assert.equal(off.out.status, 0, off.out.stderr)
  assert.equal(off.requests[0].body.runnerFix, false)

  // Opposite instructions about one label. Picking one for the caller would
  // silently add or remove the marker that decides whether an item hoists to
  // the front of a run's queue — so it is refused, before the store is even
  // resolved, with nothing sent.
  const both = await withApi(routes, async (port) =>
    await runNode(dir, apiEnv(port), 'body', '7', '--body', bodyFile, '--if-updated-at', 'x', '--runner-fix', '--no-runner-fix'),
  )
  assert.equal(both.out.status, 1)
  assert.match(both.out.stderr, /opposites/)
  assert.deepEqual(both.requests, [])
})

/* The third state, and the one a re-groom depends on: a body patch that says
   nothing about the marker must leave it exactly as it is. */
test('API mode: body with neither flag sends no runnerFix key at all', async () => {
  const { dir } = trackerFixture()
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, '## Plan\n\nreal work\n')

  const { out, requests } = await withApi(
    { '/api/items/body': { status: 201, body: { id: '#7', updatedAt: '2026-09-19T10:00:00Z' } } },
    async (port) => await runNode(dir, apiEnv(port), 'body', '7', '--body', bodyFile, '--if-updated-at', 'x'),
  )

  assert.equal(out.status, 0, out.stderr)
  assert.equal('runnerFix' in requests[0].body, false)
})

// --- task-47: the prose halves of the phase-4a seams -------------------------
//
// Read as text and never imported, for the reason the `Groomed on disk only`
// pair above gives: each of these is one rule that two files have to agree on,
// and a suite reading only one half cannot catch them drifting apart.

test('backlog-execute names the outcome path and forbids the five item writes under an orchestrator run', () => {
  const text = flat(EXECUTE_SKILL_MD)
  // The clause the orchestrator's own dispatch line writes, so the two files
  // agree on one spelling of the marker.
  assert.match(text, /outcome <absolute path>/)
  for (const verb of ['`start`', '`stop`', '`heartbeat`', '`move`', '`comment`']) {
    assert.ok(text.includes(verb), `backlog-execute no longer names ${verb} among the writes a tracker run forbids`)
  }
  assert.match(text, /Never run `start`, `stop`, `heartbeat`, `move` or `comment` on the item/)
})

test('the orchestrator dispatch line and backlog-execute agree on the outcome clause', () => {
  // One seam, two files: the driver writes `outcome <dir>/outcomes/<n>.md`
  // into the prompt, and the session reads the path back out of it.
  // The clause moved to references/tracker.md with the rest of the tracker-only dispatch text, so the whole orchestrator skill is read: the body plus every
  // `references/*.md`, the same text `skillText()` in orchestrate-prompts.test.mjs reads.
  const orchRoot = fileURLToPath(new URL('../../backlog-orchestrate/', import.meta.url))
  const orch = [path.join(orchRoot, 'SKILL.md'), ...fs.readdirSync(path.join(orchRoot, 'references')).filter((f) => f.endsWith('.md')).map((f) => path.join(orchRoot, 'references', f))]
    .map(flat)
    .join(' ')
  assert.match(orch, /outcome <dir>\/outcomes\/<n>\.md/)
  assert.match(flat(EXECUTE_SKILL_MD), /\[orchestrator-run <runId> item <n> of <m> branch backlog\/<n> outcome <absolute path>/)
})

test('the reviewer is told a tracker item file is a snapshot under the run-state directory', () => {
  const text = flat(fileURLToPath(new URL('../../../agents/backlog-reviewer.md', import.meta.url)))
  assert.match(text, /SNAPSHOT under the run-state directory/)
  assert.match(text, /<dir>\/items\/<n>\.md/)
})

test('backlog-groom names --runner-fix as the tracker spelling of the marker', () => {
  const text = flat(GROOM_SKILL_MD)
  assert.match(text, /--runner-fix/)
  assert.match(text, /--no-runner-fix/)
  // The third state, stated where a groomer will read it.
  assert.match(text, /Passing neither leaves the label exactly as it is/)
})

// --- task-50: import github --------------------------------------------------
// `import` is the one command that moves a project between sources: it writes the marker, creates one issue per item file through the local API, rewrites every
// cross-reference, and only then deletes the files. Two properties shape every case below, and both are §8.1's.
//
// First, a refusal leaves the project BYTE-IDENTICAL — no marker, no issue forms, no request. Between the marker write and the deletion the project is in a
// state where the board reads the tracker and the files are ignored, so a refusal that got half way there would hide every item in the store with nothing to
// say why. Each refusal case therefore snapshots the whole tree and compares it afterwards, rather than asserting on the one file the check is about.
//
// Second, the checks run cheap-and-local first and the API probe LAST, because the probe is the only one with an effect on somebody else. The cases assert that
// ordering the only way it can be asserted from outside: a fixture that is wrong in one way reports THAT way, never the next check's sentence.

/** `---\n<front>\n---\n<body>` — the fixture's item files are hand-shaped strings, never produced by the tool under test. */
function itemText(front, body) {
  return `---\n${front.trim()}\n---\n\n${body.trim()}\n`
}

/**
 * A committed files-mode store with a GitHub origin, which is the shape every `import` precondition reads.
 *
 * `push` writes `refs/remotes/origin/main` by hand with `update-ref`: `git branch -r --contains HEAD` reads remote-tracking refs out of this repository and
 * nothing else, so a real one can be made without a network and without a second repository. `push: false` is how the "HEAD is not on any origin/* branch"
 * refusal is reached — the interesting case, since the truncation link in every truncated issue body pins `backlog/` files at that exact commit.
 */
function importFixture({ originUrl = 'git@github.com:futin/x.git', items = [], push = true } = {}) {
  const { dir, backlog } = backlogFixture()
  fs.mkdirSync(backlog, { recursive: true })
  fs.writeFileSync(path.join(backlog, 'README.md'), '# Backlog\n')
  for (const item of items) {
    const abs = path.join(backlog, item.relPath)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, item.text)
  }
  const ident = ['-c', 'user.name=t', '-c', 'user.email=t@t']
  assert.equal(spawnSync('git', ['-C', dir, 'add', '-A'], { encoding: 'utf8' }).status, 0)
  const committed = spawnSync('git', ['-C', dir, ...ident, 'commit', '-qm', 'seed'], { encoding: 'utf8' })
  assert.equal(committed.status, 0, committed.stderr)
  if (originUrl !== null) {
    assert.equal(spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', originUrl], { encoding: 'utf8' }).status, 0)
  }
  const sha = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
  if (push) {
    assert.equal(spawnSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/main', sha], { encoding: 'utf8' }).status, 0)
  }
  return { dir, backlog, sha }
}

/** Every file under a fixture except git's own, as path → contents, so a refusal can be proved to have written nothing. */
function treeSnapshot(dir) {
  const seen = {}
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (rel === '' && entry.name === '.git') continue
      const next = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(path.join(abs, entry.name), next)
      else seen[next] = fs.readFileSync(path.join(abs, entry.name), 'utf8')
    }
  }
  walk(dir, '')
  return seen
}

const TASK_ONE = { relPath: 'tasks/open/task-1-one.md', text: itemText('id: task-1\ntitle: One\ncreated: 2026-08-01', '## Plan\n\nDo the thing.') }

test('import with no sub-command prints its own usage', () => {
  const { dir } = importFixture({ items: [TASK_ONE] })
  const before = treeSnapshot(dir)

  const out = run(dir, 'import')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /usage: backlog\.mjs import github/)
  assert.deepEqual(treeSnapshot(dir), before)
})

test('import names a platform this tool cannot write to rather than assuming github', () => {
  const { dir } = importFixture({ items: [TASK_ONE] })

  const out = run(dir, 'import', 'gitlab', 'a/b')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /usage: backlog\.mjs import github/)
})

test('import refuses a linked worktree, naming itself and the project root', () => {
  const { dir } = importFixture({ items: [TASK_ONE] })
  const worktree = path.join(dir, 'wt')
  const added = spawnSync('git', ['-C', dir, 'worktree', 'add', '-q', '-b', 'side', worktree], { encoding: 'utf8' })
  assert.equal(added.status, 0, added.stderr)

  const out = run(worktree, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /linked git worktree/)
  assert.match(out.stderr, /import writes the project's own committed source marker/)
  assert.ok(out.stderr.includes(dir), `the refusal must name the project root:\n${out.stderr}`)
})

test('import refuses an explicit files marker rather than overwriting it', () => {
  const { dir, backlog } = importFixture({
    items: [TASK_ONE, { relPath: 'source.json', text: '{ "kind": "files" }\n' }],
  })
  const before = treeSnapshot(dir)

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /delete it by hand/)
  assert.ok(out.stderr.includes(path.join(backlog, 'source.json')))
  assert.deepEqual(treeSnapshot(dir), before)
})

test('import refuses a tracker project that has no item files left', () => {
  const { dir } = importFixture({ items: [{ relPath: 'source.json', text: JSON.stringify({ kind: 'github', repo: 'futin/x' }, null, 2) + '\n' }] })
  const before = treeSnapshot(dir)

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /already tracker-backed/)
  assert.match(out.stderr, /nothing to import/)
  assert.deepEqual(treeSnapshot(dir), before)
})

test('import sends an empty store to connect, which is the command for it', () => {
  const { dir } = importFixture({ items: [] })
  const before = treeSnapshot(dir)

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /connect github/)
  assert.deepEqual(treeSnapshot(dir), before)
})

test('import with no origin and no positional names its own call shape', () => {
  const { dir } = importFixture({ items: [TASK_ONE], originUrl: null })

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  // The sentence names THIS command: a caller told to run `connect github <owner>/<repo>` here would connect the populated store this command exists to move.
  assert.match(out.stderr, /import github <owner>\/<repo>/)
})

test('import never prints a token carried in the origin address (#887)', () => {
  for (const origin of CREDENTIAL_ORIGINS) {
    const { dir } = importFixture({ items: [TASK_ONE], originUrl: origin })
    assertOriginRedacted(run(dir, 'import', 'github'), origin)
  }
})

test('import refuses a dirty backlog and prints the porcelain lines it read', () => {
  const { dir, backlog } = importFixture({ items: [TASK_ONE] })
  fs.appendFileSync(path.join(backlog, TASK_ONE.relPath), 'one more line\n')

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /uncommitted changes/)
  assert.match(out.stderr, / M backlog\/tasks\/open\/task-1-one\.md/)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)
})

test('import refuses an item file git is not tracking, even when the status is clean', () => {
  const { dir, backlog } = importFixture({ items: [TASK_ONE] })
  // Excluded rather than merely new, because `status --porcelain` would otherwise catch it first and report the dirty-tree refusal: the case under test is the
  // one where git is silent and the file would still be deleted at the end with no commit anywhere carrying it.
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), 'backlog/bugs/open/bug-9-*.md\n')
  fs.mkdirSync(path.join(backlog, 'bugs', 'open'), { recursive: true })
  fs.writeFileSync(path.join(backlog, 'bugs/open/bug-9-nine.md'), itemText('id: bug-9\ntitle: Nine\ncreated: 2026-08-02', '## Fix\n\nfix it'))

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /not tracked by git/)
  assert.match(out.stderr, /bugs\/open\/bug-9-nine\.md/)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)
})

test('import refuses a HEAD that is on no origin branch, naming the sha the truncation link would pin', () => {
  const { dir, backlog, sha } = importFixture({ items: [TASK_ONE], push: false })

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /not on any origin\/\* branch/)
  assert.ok(out.stderr.includes(sha.slice(0, 7)), `the refusal must name the sha7:\n${out.stderr}`)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)
})

test('import refuses an open item somebody is working, and ignores a started stamp on a done one', () => {
  const inProgress = { relPath: 'tasks/open/task-2-two.md', text: itemText('id: task-2\ntitle: Two\ncreated: 2026-08-03\nstarted: 2026-09-20T10:00:00Z', '## Plan\n\nwork') }
  const { dir, backlog } = importFixture({ items: [TASK_ONE, inProgress] })

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /in progress/)
  assert.match(out.stderr, /task-2/)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)

  // The same stamp on a `done/` item is history, not a session: that item is closed and nobody is holding it.
  const done = importFixture({
    items: [TASK_ONE, { relPath: 'tasks/done/task-3-three.md', text: itemText('id: task-3\ntitle: Three\ncreated: 2026-08-04\nstarted: 2026-09-01T10:00:00Z', '## Plan\n\nwork\n\n## Outcome\n\ndone') }],
  })
  const past = runWithEnv(done.dir, { ...process.env, BM_API_PORT: '1' }, 'import', 'github')
  assert.equal(past.status, 5, past.stderr)
})

test('import stops at the probe when the stack is not running, and writes no marker', () => {
  const { dir, backlog } = importFixture({ items: [TASK_ONE] })

  const out = runWithEnv(dir, { ...process.env, BM_API_PORT: '1' }, 'import', 'github')

  assert.equal(out.status, 5)
  assert.match(out.stderr, /the backlog-manager API is not running/)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)
  assert.equal(fs.existsSync(path.join(dir, '.github', 'ISSUE_TEMPLATE', 'bug.yml')), false)
})

test('import refuses a malformed item file by absolute path', () => {
  const { dir, backlog } = importFixture({ items: [TASK_ONE, { relPath: 'bugs/open/bug-4-four.md', text: 'no frontmatter here\n' }] })

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.ok(out.stderr.includes(path.join(backlog, 'bugs/open/bug-4-four.md')), `the refusal must name the file:\n${out.stderr}`)
})

test('import refuses a refactor kind the tracker has no label for, and accepts debt', () => {
  const bad = { relPath: 'refactors/open/ref-4-x.md', text: itemText('id: ref-4\ntitle: X\ncreated: 2026-08-05\nkind: cleanup', 'why') }
  const { dir, backlog } = importFixture({ items: [TASK_ONE, bad] })

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /ref-4/)
  assert.match(out.stderr, /cleanup/)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)

  // `debt` is one of the two the server maps to a label, so the same file with that value reaches the probe.
  const ok = importFixture({ items: [TASK_ONE, { relPath: 'refactors/open/ref-4-x.md', text: itemText('id: ref-4\ntitle: X\ncreated: 2026-08-05\nkind: debt', 'why') }] })
  const reached = runWithEnv(ok.dir, { ...process.env, BM_API_PORT: '1' }, 'import', 'github')
  assert.equal(reached.status, 5, reached.stderr)
})

/**
 * The routes an import talks to, answering the shapes the real server answers.
 *
 * Issue numbers start at `4` and count up per `create`, so a case can name `#4` without first reading the response: the numbers a real repository hands out are
 * arbitrary, and a fake that mirrored that would make every assertion below a lookup. The fake also HOLDS each issue's Markdown, because pass 2 reads a body
 * back before patching it — `GET /api/items/body` answers what the `create` (or the last patch) recorded, which is the only way a cross-link rewrite can be
 * asserted end to end.
 */
function githubRoutes({ projectPath = '', repo = 'futin/x', seed = [], firstNumber = 4, overrides = {} } = {}) {
  const bodies = new Map()
  const numbers = []
  const statuses = new Map()
  // The four counters a seeded issue's newest claim already carries, as the index reports them.
  const counted = new Map()
  // Seeded issues the server does not vouch for (#870). Everything else is `filedByUs: true`, which is what the real index says of an issue this import
  // created.
  const unvouched = new Set()
  let created = 0
  let claims = 0
  const numberOf = (ref) => Number(String(ref).replace(/^.*#/, ''))
  // Issues a PREVIOUS import created, for the resume cases: the fake holds their bodies, footers included, because the footer is what a resumed run reads to
  // decide which items already exist.
  for (const issue of seed) {
    numbers.push(issue.number)
    bodies.set(issue.number, issue.body)
    statuses.set(issue.number, issue.status ?? 'open')
    if (issue.counters !== undefined) counted.set(issue.number, issue.counters)
    if (issue.ours === false) unvouched.add(issue.number)
  }
  const routes = {
    '/api/items': () => ({
      body: {
        items: numbers.map((n) =>
          apiItem({
            id: `#${n}`,
            projectPath,
            path: `gh:${repo}#${n}`,
            updated: `2026-09-21T10:00:0${n}Z`,
            status: statuses.get(n) ?? 'open',
            // Absent, never `false`, by the server's own rule for the key.
            ...(unvouched.has(n) ? {} : { filedByUs: true }),
            ...counted.get(n),
          }),
        ),
        errors: [],
      },
    }),
    '/api/items/create': (body) => {
      const number = firstNumber + created
      created += 1
      numbers.push(number)
      bodies.set(number, body.body)
      // The real adapter closes an out-of-scope create `not_planned` inside the same call, so the fake records it closed — which is what lets the claim below
      // refuse it the way `GithubSource.claim` does (#219).
      statuses.set(number, body.section === 'out-of-scope' ? 'out-of-scope' : 'open')
      return { body: { id: `#${number}`, urn: `gh:${repo}#${number}`, url: `https://github.com/${repo}/issues/${number}`, number } }
    },
    '/api/items/claim': (body) => {
      if (statuses.get(numberOf(body.id)) !== 'open') return { status: 409, body: { error: `#${numberOf(body.id)} is done — nothing to start` } }
      return { body: { commentId: 900 + ++claims, record: {} } }
    },
    '/api/items/release': () => ({ body: { ok: true } }),
    '/api/items/state': (body) => {
      statuses.set(numberOf(body.id), body.status)
      return { body: { ok: true, url: `https://github.com/${repo}/issues/1` } }
    },
    '/api/items/body': (body, { method, query }) => {
      if (method === 'GET') return { body: bodies.get(numberOf(query.path)) ?? '' }
      bodies.set(numberOf(body.id), body.body)
      return { body: { ok: true, updatedAt: '2026-09-21T10:00:00Z' } }
    },
    ...overrides,
  }
  return { routes, bodies, numbers }
}

const posts = (requests, route) => requests.filter((r) => r.method === 'POST' && r.path === `/api/items/${route}`)

/** The four items every pass-1 and pass-2 case works from: two open, one done with counters and an Outcome, one rejected. */
const importItems = () => [
  {
    relPath: 'tasks/open/task-1-one.md',
    text: itemText('id: task-1\ntitle: one\ncreated: 2026-01-01\ntags: x, y\nrunner-fix: true', 'Blocked on bug-2 and task-99.\n\n```\nsee task-3\n```'),
  },
  { relPath: 'bugs/open/bug-2-two.md', text: itemText('id: bug-2\ntitle: two\ncreated: 2026-02-01\nfrom: task-1', '## Cause\n\nc\n\n## Fix\n\nf') },
  {
    relPath: 'tasks/done/task-3-three.md',
    text: itemText('id: task-3\ntitle: three\ncreated: 2026-01-15\nfrom: idea-9\nexecute-elapsed: 120\nexecute-tokens: 3400', '## Plan\n\nplan text\n\n## Outcome\n\nShipped it.'),
  },
  { relPath: 'out-of-scope/oos-5-five.md', text: itemText('id: oos-5\ntitle: five\ncreated: 2025-12-01', 'no ids here') },
]

test('import writes the marker and the forms before its first request, and the probe is that first request', async () => {
  const { dir, backlog } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.equal(fs.readFileSync(path.join(backlog, 'source.json'), 'utf8'), JSON.stringify({ kind: 'github', repo: 'futin/x' }, null, 2) + '\n')
  for (const form of FORM_FILES) assert.equal(fs.existsSync(formPath(dir, form)), true, `${form} was not written`)
  assert.equal(requests[0].method, 'GET')
  assert.equal(requests[0].path, '/api/items')
  assert.equal(requests[1].method, 'POST')
  assert.equal(requests[1].path, '/api/items/create')
})

test('import --no-forms writes the marker and no issue forms', async () => {
  const { dir, backlog } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github', '--no-forms'))

  assert.equal(out.status, 0, out.stderr)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), true)
  for (const form of FORM_FILES) assert.equal(fs.existsSync(formPath(dir, form)), false, `${form} was written under --no-forms`)
})

test('import creates issues open-first by created date, then done, then rejected', async () => {
  const { dir } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(
    posts(requests, 'create').map((r) => r.body.title),
    ['one', 'two', 'three', 'five'],
  )
})

test('import composes each create from the frontmatter the tracker has a field for, and puts the rest in the footer', async () => {
  const { dir } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const creates = posts(requests, 'create')
  const [one, two, , five] = creates.map((r) => r.body)

  assert.equal(one.section, 'tasks')
  assert.equal(one.runnerFix, true)
  assert.equal('from' in one, false, 'a create never carries from — the link is a body line pass 2 writes')
  assert.equal('kind' in one, false)
  assert.ok(one.body.endsWith('<!-- bm:imported from=task-1 created=2026-01-01 tags=x,y -->\n_Imported from backlog/tasks/open/task-1-one.md_'), one.body.slice(-200))
  assert.equal('runnerFix' in two, false)
  assert.equal(five.section, 'out-of-scope')
  // The label set is the closed seventeen the poller bootstraps, so free-text tags reach GitHub in the footer or not at all.
  for (const create of creates) assert.equal('labels' in create.body, false)
  const tagsOutsideFooter = one.body.replace(/<!-- bm:imported[^]*$/, '')
  assert.equal(/\bx, y\b/.test(tagsOutsideFooter), false, 'the tags line must not survive anywhere but the footer')
})

/** One import of `items`, answering its output and what each `create` sent, keyed by title. */
async function importedCreates(items) {
  const { dir } = importFixture({ items })
  const { routes } = githubRoutes({ projectPath: dir })
  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))
  return { out, creates: Object.fromEntries(posts(requests, 'create').map((r) => [r.body.title, r.body])) }
}

const FIX_BODY = '## Cause\n\nc\n\n## Fix\n\nf'
const bugWith = (n, title, line) => ({
  relPath: `bugs/open/bug-${n}-x.md`,
  text: itemText(`id: bug-${n}\ntitle: ${title}\ncreated: 2026-01-0${n}${line === '' ? '' : `\n${line}`}`, FIX_BODY),
})

// #1023. On a tracker the label is the whole of the mark, and the file that held it is deleted at the end of the import: a create without it is an unapproved
// plan every execute gate lets through.
test('import sends the plan-review mark with the create, by the presence rule every gate reads it with', async () => {
  const { out, creates } = await importedCreates([
    bugWith(1, 'true', 'plan-review: true'),
    bugWith(2, 'yes', 'plan-review: yes'),
    bugWith(3, 'bare', 'plan-review:'),
    bugWith(4, 'false', 'plan-review: false'),
    bugWith(5, 'capital', 'plan-review: False'),
    bugWith(6, 'none', ''),
  ])

  assert.equal(out.status, 0, out.stderr)
  for (const title of ['true', 'yes', 'bare']) assert.equal(creates[title].planReview, true, title)
  for (const title of ['false', 'capital', 'none']) assert.equal('planReview' in creates[title], false, title)
  assert.equal(out.stderr.includes('not carried over'), false, out.stderr)
})

test('import reads runner-fix: False as unmarked, as the gate does', async () => {
  const { out, creates } = await importedCreates([bugWith(1, 'off', 'runner-fix: False'), bugWith(2, 'on', 'runner-fix: yes')])

  assert.equal(out.status, 0, out.stderr)
  assert.equal('runnerFix' in creates.off, false)
  assert.equal(creates.on.runnerFix, true)
})

const ANCHOR_SHA = '0b7c742de03946ca842abd4a9bc61a3a88aca063'
const ANCHOR_LINE = `<!-- bm:groomed-at ${ANCHOR_SHA} -->`

test('import carries groomed-at as the body’s one bm:groomed-at line, above the import footer', async () => {
  const { out, creates } = await importedCreates([
    // The plan quotes the line itself: a reader takes the first one it meets, so a quote left above ours would become the anchor.
    {
      relPath: 'tasks/open/task-1-one.md',
      text: itemText(`id: task-1\ntitle: one\ncreated: 2026-01-01\ngroomed-at: ${ANCHOR_SHA}`, '## Plan\n\np\n\n<!-- bm:groomed-at abcdef1 -->'),
    },
    { relPath: 'ideas/open/idea-2-two.md', text: itemText(`id: idea-2\ntitle: two\ncreated: 2026-01-02\ngroomed-at: ${ANCHOR_SHA}`, 'x') },
  ])

  assert.equal(out.status, 0, out.stderr)
  assert.equal(
    creates.one.body.trimStart(),
    `## Plan\n\np\n\n${ANCHOR_LINE}\n\n<!-- bm:imported from=task-1 created=2026-01-01 -->\n_Imported from backlog/tasks/open/task-1-one.md_`,
  )
  assert.equal(creates.two.body.includes('bm:groomed-at'), false, 'an idea has no plan to drift')
  assert.equal(out.stderr.includes('not carried over'), false, out.stderr)
})

test('import leaves out a groomed-at that is no commit hash, and says so once', async () => {
  const { out, creates } = await importedCreates([bugWith(1, 'bad', 'groomed-at: nonsense')])

  assert.equal(out.status, 0, out.stderr)
  assert.equal(creates.bad.body.includes('bm:groomed-at'), false)
  assert.deepEqual(out.stderr.split('\n').filter((line) => line.includes('not carried over')), ['bug-1: not carried over: groomed-at'])
})

test('import drops a quoted bm:groomed-at line from a bug or a task that has no anchor of its own', async () => {
  // The quote would be the only such line in the issue, so `drift` would measure from a commit nobody groomed at instead of from `created`.
  const quoting = `## Plan\n\n\`\`\`\n${ANCHOR_LINE}\n\`\`\`\n\nq`
  const { out, creates } = await importedCreates([
    { relPath: 'tasks/open/task-1-absent.md', text: itemText('id: task-1\ntitle: absent\ncreated: 2026-01-01', quoting) },
    { relPath: 'bugs/open/bug-2-bad.md', text: itemText('id: bug-2\ntitle: bad\ncreated: 2026-01-01\ngroomed-at: nonsense', quoting) },
    { relPath: 'ideas/open/idea-3-idea.md', text: itemText('id: idea-3\ntitle: idea\ncreated: 2026-01-01', quoting) },
  ])

  assert.equal(out.status, 0, out.stderr)
  for (const title of ['absent', 'bad']) {
    assert.equal(creates[title].body.includes('bm:groomed-at'), false, title)
    assert.ok(creates[title].body.trimStart().startsWith('## Plan\n\n```\n\n```\n\nq\n\n<!-- bm:imported '), `${title}: only that line goes`)
  }
  assert.ok(creates.idea.body.includes(ANCHOR_LINE), 'an idea has no plan to drift, so its text is left alone')
})

test('import keeps both the groomed-at line and the footer on an over-cap body', async () => {
  // Sized so that the last section fits beside the footer alone and not beside the footer and the anchor: a cap that forgot the anchor would overshoot here.
  const footer = '<!-- bm:imported from=task-1 created=2026-01-01 -->\n_Imported from backlog/tasks/open/task-1-big.md_'
  const head = '## Goal\n\ng\n\n## Plan\n\n'
  const plan = head + 'a'.repeat(IMPORT_BODY_CAP - footer.length - 2 - head.length - 10)
  const { out, creates } = await importedCreates([
    { relPath: 'tasks/open/task-1-big.md', text: itemText(`id: task-1\ntitle: big\ncreated: 2026-01-01\ngroomed-at: ${ANCHOR_SHA}`, plan) },
  ])

  assert.equal(out.status, 0, out.stderr)
  const { body } = creates.big
  assert.ok(body.includes('## Goal'), 'the sections that fit are kept')
  assert.ok(body.length <= IMPORT_BODY_CAP, `body is ${body.length} characters`)
  assert.ok(body.endsWith(`${ANCHOR_LINE}\n\n${footer}`), body.slice(-300))
})

test('import names a frontmatter key it does not know before it creates anything, and still imports the item', async () => {
  const { out, creates } = await importedCreates([bugWith(1, 'owned', 'owner: x\ndue: friday'), bugWith(2, 'plain', '')])

  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(Object.keys(creates), ['owned', 'plain'])
  assert.deepEqual(out.stderr.split('\n').filter((line) => line.includes('not carried over')), ['bug-1: not carried over: owner, due'])

  // Said up front, for every item, so an import that stops at its first issue has already named what the files hold and the tracker will not.
  const { dir } = importFixture({ items: [bugWith(1, 'owned', 'owner: x'), bugWith(2, 'also', 'due: friday')] })
  const { routes } = githubRoutes({ projectPath: dir, overrides: { '/api/items/create': () => ({ status: 502, body: { error: 'github said no' } }) } })
  const stopped = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))
  assert.notEqual(stopped.out.status, 0)
  assert.match(stopped.out.stderr, /^bug-1: not carried over: owner\nbug-2: not carried over: due\n[^]*import stopped at bug-1/m)
})

test('import lifts a done item’s Outcome out of the body and sends it as the closing comment', async () => {
  const { dir } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const three = posts(requests, 'create')[2].body
  assert.equal(three.body.includes('Shipped it.'), false, 'the Outcome belongs in the closing comment, not the issue body')
  const states = posts(requests, 'state')
  assert.equal(states.length, 1, 'exactly one state request: done closes with a comment, rejected was closed by create, open is not closed')
  assert.deepEqual(states[0].body, { project: dir, id: '#6', status: 'done', outcome: 'Shipped it.' })
})

test('import bills an item’s counters as a released claim, before the issue is closed', async () => {
  const { dir } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const claims = posts(requests, 'claim')
  const releases = posts(requests, 'release')
  assert.equal(claims.length, 1, 'only the item with counters gets a claim')
  assert.equal(releases.length, 1)
  assert.equal(claims[0].body.id, '#6')
  assert.equal(claims[0].body.phase, 'execute')
  assert.match(claims[0].body.session, /^import-\d{4}-/)
  assert.equal(releases[0].body.session, claims[0].body.session)
  assert.equal(releases[0].body.reason, 'imported')
  assert.equal(releases[0].body.commentId, 901)
  assert.deepEqual(releases[0].body.counters, { groomElapsed: 0, executeElapsed: 120, groomTokens: 0, executeTokens: 3400 })
  // `claim` refuses a closed issue, so the pair has to land before the close — asserted as an ORDER, since both requests succeed either way.
  const writes = requests.filter((r) => r.method === 'POST').map((r) => r.path.replace('/api/items/', ''))
  assert.deepEqual(writes.slice(2, 7), ['create', 'claim', 'release', 'state', 'create'])
})

// A rejected item that started life as a bug, task, idea or refactor is born OPEN under its original section and closed by a later `state` — the same shape a
// `done/` item has — because `create` with `section: 'out-of-scope'` closes the issue at birth and the counters' claim then refuses it (#219).
const REJECTED_BUG = {
  relPath: 'out-of-scope/bug-9-x.md',
  text: itemText('id: bug-9\ntitle: x\ncreated: 2026-04-01\ngroom-elapsed: 100\ngroom-tokens: 500', '## Symptom\n\ns\n\n## Cause\n\nc\n\n## Fix\n\nf'),
}

test('import bills a rejected item’s counters on an open issue, then closes it out-of-scope', async () => {
  const { dir } = importFixture({ items: [REJECTED_BUG] })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const writes = requests.filter((r) => r.method === 'POST' && r.path !== '/api/items/body').map((r) => r.path.replace('/api/items/', ''))
  assert.deepEqual(writes, ['create', 'claim', 'release', 'state'])
  assert.equal(posts(requests, 'create')[0].body.section, 'bugs', 'born open under its original type, so the type label survives the rejection')
  assert.deepEqual(posts(requests, 'release')[0].body.counters, { groomElapsed: 100, executeElapsed: 0, groomTokens: 500, executeTokens: 0 })
  assert.deepEqual(posts(requests, 'state')[0].body, { project: dir, id: '#4', status: 'out-of-scope' })
})

test('import closes a rejected item with no counters through state, and claims nothing', async () => {
  const rejectedTask = { relPath: 'out-of-scope/task-3-y.md', text: itemText('id: task-3\ntitle: y\ncreated: 2026-04-02', '## Plan\n\np') }
  const { dir } = importFixture({ items: [rejectedTask] })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.equal(posts(requests, 'create')[0].body.section, 'tasks')
  assert.equal(posts(requests, 'claim').length, 0)
  assert.deepEqual(posts(requests, 'state').map((r) => r.body), [{ project: dir, id: '#4', status: 'out-of-scope' }])
})

test('import refuses an oos item that carries counters before the marker or any request', async () => {
  const bad = { relPath: 'out-of-scope/oos-7-z.md', text: itemText('id: oos-7\ntitle: z\ncreated: 2026-04-03\nexecute-elapsed: 30', 'why not') }
  const { dir, backlog } = importFixture({ items: [TASK_ONE, bad] })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /oos-7/)
  assert.match(out.stderr, /execute-elapsed/)
  assert.equal(requests.filter((r) => r.method === 'POST').length, 0)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), false)
})

test('import repairs a rejected item whose close failed, and claims nothing a second time', async () => {
  const { dir } = importFixture({
    items: [REJECTED_BUG, { relPath: 'source.json', text: JSON.stringify({ kind: 'github', repo: 'futin/x' }, null, 2) + '\n' }],
  })
  const body = '## Symptom\n\ns\n\n<!-- bm:imported from=bug-9 created=2026-04-01 -->\n_Imported from backlog/out-of-scope/bug-9-x.md_'
  // Billed by the run whose close failed, so the index reports a non-zero counter and the resume has nothing to add (#806).
  const seed = [{ number: 4, status: 'open', counters: { executeElapsed: 1 }, body }]
  const { routes } = githubRoutes({ projectPath: dir, seed, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(posts(requests, 'state').map((r) => r.body), [{ project: dir, id: '#4', status: 'out-of-scope' }])
  assert.equal(posts(requests, 'create').length, 0)
  assert.equal(posts(requests, 'claim').length, 0)
})

test('import cuts an over-cap body at a heading, links the rest at HEAD, and keeps the footer last', async () => {
  const big = '-'.repeat(500) + '\n\n## A\n' + 'a'.repeat(30000) + '\n\n## B\n' + 'b'.repeat(30000) + '\n\n## C\nCCC-MARKER\n' + 'c'.repeat(10000)
  const { dir, sha } = importFixture({ items: [{ relPath: 'tasks/open/task-7-big.md', text: itemText('id: task-7\ntitle: big\ncreated: 2026-03-01', big) }] })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const body = posts(requests, 'create')[0].body.body
  assert.ok(body.length <= IMPORT_BODY_CAP, `body is ${body.length} characters`)
  assert.ok(body.includes('## B'))
  assert.equal(body.includes('CCC-MARKER'), false)
  assert.ok(body.includes(`_Truncated. Full text: https://github.com/futin/x/blob/${sha}/backlog/tasks/open/task-7-big.md_`), 'the truncation link pins files at HEAD')
  assert.ok(body.endsWith('_Imported from backlog/tasks/open/task-7-big.md_'), 'the footer is appended after the trailer so it always survives')
  assert.match(out.stdout, /task-7 → #4 \(truncated\)/)
})

test('import prints the id map as it goes, one line per item', async () => {
  const { dir } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const lines = out.stdout.split('\n').filter((line) => line.includes(' → #'))
  assert.deepEqual(lines, ['task-1 → #4', 'bug-2 → #5', 'task-3 → #6', 'oos-5 → #7'])
})

test('import stops at the first refused request, keeping the marker and every item file', async () => {
  const { dir, backlog } = importFixture({ items: importItems() })
  const before = treeSnapshot(dir)
  const { routes } = githubRoutes({ projectPath: dir })
  let creates = 0
  const created = routes['/api/items/create']
  routes['/api/items/create'] = (body, req) => {
    creates += 1
    return creates === 2 ? { status: 502, body: { error: 'GitHub answered 502' } } : created(body, req)
  }

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /import stopped at bug-2: GitHub answered 502/)
  // The marker is the one thing a failure leaves behind, and that is spec §8.2: it had to be written before the first create, and a re-run resumes from it.
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), true)
  for (const [rel, text] of Object.entries(before)) {
    if (rel.endsWith('.md')) assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), text, `${rel} changed`)
  }
  const last = requests[requests.length - 1]
  assert.equal(last.path, '/api/items/create', 'nothing ran after the refused create')
})

test('import names the reset time the server sent when a request is rate-limited', async () => {
  const { dir } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })
  routes['/api/items/create'] = () => ({ status: 429, body: { error: 'GitHub rate limit', resetAt: '2026-09-21T11:05:00Z' } })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /import stopped at task-1: GitHub rate limit — retry after 2026-09-21T11:05:00Z/)
  assert.equal(posts(requests, 'create').length, 1)
  assert.equal(fs.existsSync(path.join(dir, 'backlog', 'tasks', 'open', 'task-1-one.md')), true)
})

test('the import pace defaults to one request a second', () => {
  // A source guard, the shape this repo already uses for the tailnet port: the default cannot be asserted behaviourally without making every case above ten
  // seconds slower, and the value is what keeps a whole-store import inside GitHub's secondary rate limits.
  const source = fs.readFileSync(SCRIPT, 'utf8')
  const line = source.split('\n').find((l) => l.includes('BM_IMPORT_PACE_MS') && l.includes('1000'))
  assert.ok(line !== undefined, 'no line reads BM_IMPORT_PACE_MS with a default of 1000')
})

test('import rewrites every cross-reference it can resolve, and leaves the ones it cannot', async () => {
  const { dir } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const patch = posts(requests, 'body').find((r) => r.body.id === '#4')
  assert.ok(patch !== undefined, 'task-1 cites two ids and must be patched')
  assert.match(patch.body.body, /Blocked on #5 and task-99\./)
  assert.match(patch.body.body, /```\nsee #6\n```/)
  assert.equal(patch.body.ifUpdatedAt, '2026-09-21T10:00:04Z')
  assert.equal('runnerFix' in patch.body, false, 'a pass-2 patch says nothing about the runner-fix label')
  // The footer's readable line carries the item's FILENAME, which contains an id; a rewrite that reached it would rename a file nobody can look up.
  assert.ok(patch.body.body.endsWith('_Imported from backlog/tasks/open/task-1-one.md_'), patch.body.body.slice(-120))
})

// #270 row 10, end to end: pass 1 maps the born-rejected `oos-5` like every other item, so pass 2 must resolve a citation of it too.
test('import rewrites a citation of a born-rejected oos- item to its issue number', async () => {
  const items = importItems().map((item) =>
    item.relPath === 'bugs/open/bug-2-two.md'
      ? { ...item, text: itemText('id: bug-2\ntitle: two\ncreated: 2026-02-01', '## Cause\n\nc, as oos-5 already said\n\n## Fix\n\nf') }
      : item,
  )
  const { dir } = importFixture({ items })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /oos-5 → #7/)
  const patch = posts(requests, 'body').find((r) => r.body.id === '#5')
  assert.ok(patch !== undefined, 'bug-2 cites oos-5 and must be patched')
  assert.match(patch.body.body, /c, as #7 already said/)
})

test('import turns a from: key into a body line, linked when the source was imported too', async () => {
  const { dir } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const bodies = posts(requests, 'body')
  assert.ok(bodies.find((r) => r.body.id === '#5').body.body.startsWith('_From #4._\n\n'))
  // idea-9 is not in this store, so the fact survives and only the link is missing.
  assert.ok(bodies.find((r) => r.body.id === '#6').body.body.startsWith('_From idea-9._\n\n'))
})

test('import patches nothing for an item whose body did not change', async () => {
  const { dir } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.equal(
    posts(requests, 'body').some((r) => r.body.id === '#7'),
    false,
    'oos-5 cites no id and has no from — a patch would be a no-op edit on somebody’s timeline',
  )
})

test('import deletes the item files last, keeps the store’s own furniture, and prints what to commit', async () => {
  const { dir, backlog } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(backlogItemFiles(backlog), [])
  assert.equal(fs.existsSync(path.join(backlog, 'README.md')), true)
  assert.equal(fs.existsSync(path.join(backlog, 'source.json')), true)
  assert.deepEqual(commitList(out.stdout), [
    'backlog/source.json',
    ...FORM_FILES.map((file) => `.github/ISSUE_TEMPLATE/${file}`),
    'backlog/tasks/open/task-1-one.md',
    'backlog/bugs/open/bug-2-two.md',
    'backlog/tasks/done/task-3-three.md',
    'backlog/out-of-scope/oos-5-five.md',
  ])
  assert.match(out.stdout, /imported 4 item\(s\) into github futin\/x/)
})

test('a pass-2 failure deletes nothing and names the old id', async () => {
  const { dir } = importFixture({ items: importItems() })
  const before = treeSnapshot(dir)
  const { routes } = githubRoutes({ projectPath: dir })
  const answer = routes['/api/items/body']
  routes['/api/items/body'] = (body, req) =>
    req.method === 'GET' ? answer(body, req) : { status: 409, body: { error: 'changed since read', updatedAt: '2026-09-21T12:00:00Z' } }

  const { out } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /import stopped at task-1: changed since read/)
  for (const [rel, text] of Object.entries(before)) {
    if (rel.endsWith('.md')) assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), text, `${rel} changed`)
  }
})

test('pass 2 makes no write but body patches', async () => {
  const { dir } = importFixture({ items: importItems() })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const lastCreate = requests.map((r) => r.path).lastIndexOf('/api/items/create')
  for (const request of requests.slice(lastCreate + 1)) {
    const isWrite = request.method === 'POST'
    assert.equal(isWrite && request.path !== '/api/items/body' && request.path !== '/api/items/state', false, `${request.method} ${request.path} ran after pass 1`)
  }
})

/**
 * A store whose marker is already down and whose item files are still there: an import that stopped part way through, which is the state resume is for.
 *
 * The marker is written AFTER the seed commit by default, untracked, because that is exactly what a stopped run leaves: `import` writes it before the first
 * `create` and nothing commits it. The fixture used to commit it with the items, and so never saw a resume refuse on the tool's own file (#218).
 * `marker: 'staged'` is the same file after a `git add`; `marker: 'committed'` is the old shape, a marker some commit already carries.
 */
function resumeFixture({ marker = 'untracked', extra = [] } = {}) {
  const markerItem = { relPath: 'source.json', text: JSON.stringify({ kind: 'github', repo: 'futin/x' }, null, 2) + '\n' }
  if (marker === 'committed') return importFixture({ items: [...importItems(), ...extra, markerItem] })
  const fixture = importFixture({ items: [...importItems(), ...extra] })
  fs.writeFileSync(path.join(fixture.backlog, markerItem.relPath), markerItem.text)
  if (marker === 'staged') {
    assert.equal(spawnSync('git', ['-C', fixture.dir, 'add', 'backlog/source.json'], { encoding: 'utf8' }).status, 0)
  }
  return fixture
}

const seededBody = (id, relPath, text) => `${text}\n\n<!-- bm:imported from=${id} created=2026-01-01 -->\n_Imported from backlog/${relPath}_`

const RESUME_SEED = [
  { number: 4, status: 'open', body: seededBody('task-1', 'tasks/open/task-1-one.md', 'Blocked on bug-2 and task-99.') },
  // Its close failed last time: the issue exists and is still open with its counters billed, while the file is under `done/`.
  {
    number: 6,
    status: 'open',
    counters: { executeElapsed: 120, executeTokens: 3400 },
    body: seededBody('task-3', 'tasks/done/task-3-three.md', '## Plan\n\nplan text'),
  },
]

/** The same stopped run, killed one step earlier: task-3's issue exists, and its counters never reached the tracker (#806). */
const UNBILLED_SEED = [RESUME_SEED[0], { ...RESUME_SEED[1], counters: undefined }]

test('import resumes from the bm:imported footers and creates only what is missing', async () => {
  const { dir } = resumeFixture()
  const { routes } = githubRoutes({ projectPath: dir, seed: RESUME_SEED, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /resuming: 2 of 4 item\(s\) already imported/)
  assert.deepEqual(
    posts(requests, 'create').map((r) => r.body.title),
    ['two', 'five'],
  )
})

test('import repairs a done item whose close failed, and claims nothing a second time', async () => {
  const { dir } = resumeFixture()
  const { routes } = githubRoutes({ projectPath: dir, seed: RESUME_SEED, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const states = posts(requests, 'state')
  assert.equal(states.length, 1)
  assert.equal(states[0].body.id, '#6')
  assert.equal(states[0].body.outcome, 'Shipped it.')
  // The counters were billed by the run that created the issue; a second claim would double them, and a duplicate is worse than a missing one.
  assert.equal(posts(requests, 'claim').length, 0)
  assert.equal(posts(requests, 'release').length, 0)
})

// #806: a run killed between an item's `create` and its `release` left an open issue with no counters, and the resume skipped it for good.
test('a resumed import bills an open item whose tracker counters are all zero, before it closes it', async () => {
  const { dir } = resumeFixture()
  const { routes } = githubRoutes({ projectPath: dir, seed: UNBILLED_SEED, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(
    requests.filter((r) => r.method === 'POST' && r.body.id === '#6').map((r) => r.path),
    ['/api/items/claim', '/api/items/release', '/api/items/state', '/api/items/body'],
  )
  const [claim] = posts(requests, 'claim')
  const [release] = posts(requests, 'release')
  assert.equal(posts(requests, 'claim').length, 1)
  assert.equal(posts(requests, 'release').length, 1)
  assert.equal(claim.body.phase, 'execute')
  assert.equal(release.body.session, claim.body.session)
  assert.equal(release.body.commentId, 901)
  assert.equal(release.body.reason, 'imported')
  assert.deepEqual(release.body.counters, { groomElapsed: 0, executeElapsed: 120, groomTokens: 0, executeTokens: 3400 })
  assert.match(out.stdout, /^task-3 → #6 \(already imported; counters billed\)$/m)
})

test('a resumed import leaves a closed issue unbilled, since no claim can be taken on it', async () => {
  const { dir } = resumeFixture()
  const seed = [UNBILLED_SEED[0], { ...UNBILLED_SEED[1], status: 'done' }]
  const { routes } = githubRoutes({ projectPath: dir, seed, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.equal(posts(requests, 'claim').length, 0)
  assert.match(out.stdout, /^task-3 → #6 \(already imported\)$/m)
})

// The killed run's own claim is live for 15 minutes. The rest of the import goes on, but the item is neither closed nor deleted: a closed issue takes no claim
// and a deleted file is the only copy of the counters, so either one would make the promised re-run unable to bill them.
test('a resumed import whose billing claim is still held leaves that item open, keeps every file and says when to re-run', async () => {
  const { dir, backlog } = resumeFixture()
  const held = { status: 409, body: { error: '#6 is already in progress', holder: { session: 'import-old', ageMs: 42_000, commentId: 7 } } }
  const { routes } = githubRoutes({ projectPath: dir, seed: UNBILLED_SEED, firstNumber: 8, overrides: { '/api/items/claim': () => held } })
  const before = backlogItemFiles(backlog)

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const lines = out.stderr.split('\n').filter((line) => line.includes('task-3'))
  assert.equal(lines.length, 1, out.stderr)
  assert.match(lines[0], /15 minutes/)
  assert.equal(posts(requests, 'release').length, 0)
  assert.equal(posts(requests, 'state').length, 0)
  assert.deepEqual(posts(requests, 'create').map((r) => r.body.title), ['two', 'five'])
  assert.ok(posts(requests, 'body').some((r) => r.body.id === '#4'), 'the second pass still runs')
  assert.deepEqual(backlogItemFiles(backlog), before)
  assert.doesNotMatch(out.stdout, /commit these files/)
})

// Only a live holder is worth waiting out. Any other refusal — sync switched off, GitHub saying no — is the import's ordinary stop.
test('a resumed import stops on a billing claim refused with no holder', async () => {
  const { dir, backlog } = resumeFixture()
  const refused = { status: 409, body: { error: 'sync is off for futin/x' } }
  const { routes } = githubRoutes({ projectPath: dir, seed: UNBILLED_SEED, firstNumber: 8, overrides: { '/api/items/claim': () => refused } })
  const before = backlogItemFiles(backlog)

  const { out } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /import stopped at task-3: sync is off for futin\/x/)
  assert.deepEqual(backlogItemFiles(backlog), before)
})

test('a resumed import names the item whose unbilled counters are malformed, and prints no stack', async () => {
  const bad = { relPath: 'tasks/open/task-1-one.md', text: itemText('id: task-1\ntitle: one\ncreated: 2026-01-01\nexecute-elapsed: soon', 'x') }
  const { dir } = importFixture({ items: [bad, { relPath: 'source.json', text: JSON.stringify({ kind: 'github', repo: 'futin/x' }, null, 2) + '\n' }] })
  const { routes } = githubRoutes({ projectPath: dir, seed: [RESUME_SEED[0]], firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 1)
  assert.equal(out.stderr.trim(), 'import stopped at task-1: execute-elapsed: expected a non-negative integer, got "soon"')
  assert.equal(posts(requests, 'claim').length, 0)
})

test('import’s second pass patches issues an earlier run created', async () => {
  const { dir } = resumeFixture()
  const { routes } = githubRoutes({ projectPath: dir, seed: RESUME_SEED, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  const patch = posts(requests, 'body').find((r) => r.body.id === '#4')
  assert.ok(patch !== undefined, 'the issue an earlier run created still cites an old id')
  assert.match(patch.body.body, /Blocked on #8 and task-99\./)
})

// A pass 2 that stopped part way leaves some issues already patched, `_From_` line included. The resume re-reads every body, and prepending unconditionally
// gave each of those issues a second `_From_` line per re-run.
test('a resumed second pass leaves an already-patched from: line alone', async () => {
  const { dir } = resumeFixture()
  const seed = [RESUME_SEED[0], { number: 6, status: 'closed', body: seededBody('task-3', 'tasks/done/task-3-three.md', '_From idea-9._\n\n## Plan\n\nplan text') }]
  const { routes } = githubRoutes({ projectPath: dir, seed, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.equal(posts(requests, 'body').find((r) => r.body.id === '#6'), undefined, 'an unchanged body is not patched')
})

test('import leaves the marker exactly as it found it, and honours --no-forms on a resume', async () => {
  const { dir, backlog } = resumeFixture()
  const before = fs.readFileSync(path.join(backlog, 'source.json'), 'utf8')
  const { routes } = githubRoutes({ projectPath: dir, seed: RESUME_SEED, firstNumber: 8 })

  const { out } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github', '--no-forms'))

  assert.equal(out.status, 0, out.stderr)
  assert.equal(fs.readFileSync(path.join(backlog, 'source.json'), 'utf8'), before)
  for (const form of FORM_FILES) assert.equal(fs.existsSync(formPath(dir, form)), false)
})

// #218: the marker a stopped run wrote is the tool's own state, not an operator's change, so the dirty check exempts it on a resume — and only while no commit
// carries it (`??` or `A `). Everything else in `backlog/` still refuses, and the exempt line is left out of the message too.
test('import resumes over the untracked marker a stopped run left behind', async () => {
  const { dir, backlog } = resumeFixture({ marker: 'untracked' })
  const before = fs.readFileSync(path.join(backlog, 'source.json'), 'utf8')
  const { routes } = githubRoutes({ projectPath: dir, seed: RESUME_SEED, firstNumber: 8 })

  const { out } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /resuming: 2 of 4 item\(s\) already imported/)
  assert.equal(fs.readFileSync(path.join(backlog, 'source.json'), 'utf8'), before)
})

test('import resumes over a staged-but-uncommitted marker', async () => {
  const { dir } = resumeFixture({ marker: 'staged' })
  const { routes } = githubRoutes({ projectPath: dir, seed: RESUME_SEED, firstNumber: 8 })

  const { out } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /resuming: 2 of 4 item\(s\) already imported/)
})

test('a resume still refuses a modified item file, and does not list its own marker as the problem', () => {
  const { dir, backlog } = resumeFixture({ marker: 'untracked' })
  fs.appendFileSync(path.join(backlog, 'tasks/open/task-1-one.md'), 'one more line\n')

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /uncommitted changes/)
  assert.match(out.stderr, / M backlog\/tasks\/open\/task-1-one\.md/)
  assert.doesNotMatch(out.stderr, /backlog\/source\.json/)
})

test('a resume still refuses a committed files marker hand-edited to github', () => {
  const { dir, backlog } = importFixture({ items: [...importItems(), { relPath: 'source.json', text: JSON.stringify({ kind: 'files' }) + '\n' }] })
  fs.writeFileSync(path.join(backlog, 'source.json'), JSON.stringify({ kind: 'github', repo: 'futin/x' }) + '\n')

  const out = run(dir, 'import', 'github')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /uncommitted changes/)
  assert.match(out.stderr, / M backlog\/source\.json/)
})

test('import refuses a repo that disagrees with the marker, before any request', async () => {
  const { dir } = resumeFixture()
  const { routes } = githubRoutes({ projectPath: dir, seed: RESUME_SEED, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github', 'futin/other'))

  assert.equal(out.status, 1)
  assert.match(out.stderr, /names futin\/x, not futin\/other/)
  assert.equal(requests.length, 0)
})

test('a resumed import still deletes every item file last', async () => {
  const { dir, backlog } = resumeFixture()
  const { routes } = githubRoutes({ projectPath: dir, seed: RESUME_SEED, firstNumber: 8 })

  const { out } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(backlogItemFiles(backlog), [])
  assert.deepEqual(commitList(out.stdout), [
    'backlog/source.json',
    ...FORM_FILES.map((file) => `.github/ISSUE_TEMPLATE/${file}`),
    'backlog/tasks/open/task-1-one.md',
    'backlog/bugs/open/bug-2-two.md',
    'backlog/tasks/done/task-3-three.md',
    'backlog/out-of-scope/oos-5-five.md',
  ])
})

// #870: the footer is text in a body anyone can write, so a resume believes one only where the import puts it and only on an issue the server says we filed. A
// footer it cannot believe STOPS the import: believed, the item is never created and its file is deleted; skipped, an issue of ours the server has not vouched
// for yet would be created a second time.
const TASK_SEVEN = { relPath: 'tasks/open/task-7-seven.md', text: itemText('id: task-7\ntitle: seven\ncreated: 2026-03-01', '## Plan\n\nseven') }
const PLANTED = seededBody('task-7', TASK_SEVEN.relPath, 'A stranger’s issue.')

/** Runs a resume that has to refuse, and proves the half every refusal shares: exit 1, no write request, no form written, every file still there. */
async function refusedResume(seed, overrides) {
  const { dir, backlog } = resumeFixture({ extra: [TASK_SEVEN] })
  const before = treeSnapshot(dir)
  const { routes } = githubRoutes({ projectPath: dir, seed, firstNumber: 8, overrides })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 1, out.stdout)
  assert.deepEqual(requests.filter((r) => r.method !== 'GET'), [], 'a refused resume sends no write')
  assert.equal(fs.existsSync(path.join(backlog, TASK_SEVEN.relPath)), true, 'the task-7 file is the only copy of that item')
  assert.deepEqual(treeSnapshot(dir), before)
  return out
}

test('a resumed import refuses an outsider’s issue whose last lines are a valid footer, and writes nothing', async () => {
  const out = await refusedResume([...RESUME_SEED, { number: 5, ours: false, body: PLANTED }])

  assert.match(out.stderr, /#5\b.*task-7/)
  assert.match(out.stderr, /without confirmed write access/)
  assert.match(out.stderr, /remove the footer/)
  assert.match(out.stderr, /once the server has synced/)
  assert.doesNotMatch(out.stderr, /#4\b|#6\b/, 'an issue of ours is not part of the refusal')
})

test('a resumed import refuses every footer when the server sends no filedByUs at all', async () => {
  const out = await refusedResume(RESUME_SEED.map((issue) => ({ ...issue, ours: false })))

  assert.match(out.stderr, /#4\b.*task-1/)
  assert.match(out.stderr, /#6\b.*task-3/)
})

test('a resumed import refuses two issues of ours that name the same item id, naming both', async () => {
  const out = await refusedResume([...RESUME_SEED, { number: 5, body: RESUME_SEED[0].body }])

  assert.match(out.stderr, /task-1\b.*#4.*#5/)
  assert.doesNotMatch(out.stderr, /task-3/)
})

test('a resumed import refuses an issue of ours whose footer is no longer last, instead of creating the item again', async () => {
  const out = await refusedResume([{ ...RESUME_SEED[0], body: `${RESUME_SEED[0].body}\n\na note added in the browser` }, RESUME_SEED[1]])

  assert.match(out.stderr, /#4\b.*task-1\b.*back to the end of the body/)
  assert.doesNotMatch(out.stderr, /#6\b/)
})

test('a resumed import ignores a footer quoted in an issue of ours when another issue of ours is that item’s import', async () => {
  const { dir } = resumeFixture()
  const seed = [{ number: 3, body: `${RESUME_SEED[0].body}\n\nis what the import wrote` }, ...RESUME_SEED]
  const { routes } = githubRoutes({ projectPath: dir, seed, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /resuming: 2 of 4 item\(s\) already imported/)
  assert.deepEqual(posts(requests, 'create').map((r) => r.body.title), ['two', 'five'])
})

test('a resumed import ignores a footer in the middle of an outsider’s issue, and creates that item', async () => {
  const { dir, backlog } = resumeFixture({ extra: [TASK_SEVEN] })
  const seed = [...RESUME_SEED, { number: 5, ours: false, body: `${PLANTED}\n\nand some more text` }]
  const { routes } = githubRoutes({ projectPath: dir, seed, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /resuming: 2 of 5 item\(s\) already imported/)
  assert.deepEqual(posts(requests, 'create').map((r) => r.body.title), ['two', 'seven', 'five'])
  assert.equal(requests.filter((r) => r.method === 'POST' && r.body.id === '#5').length, 0)
  assert.deepEqual(backlogItemFiles(backlog), [])
})

test('a resumed import ignores a footer naming an id outside this import, whoever filed it', async () => {
  const { dir } = resumeFixture()
  const planted = seededBody('task-99', 'tasks/open/task-99-x.md', 'x')
  const seed = [...RESUME_SEED, { number: 5, ours: false, body: planted }, { number: 7, body: planted }]
  const { routes } = githubRoutes({ projectPath: dir, seed, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /resuming: 2 of 4 item\(s\) already imported/)
  // task-1's body cites task-99, which must not become a link to an issue this import does not know.
  assert.match(posts(requests, 'body').find((r) => r.body.id === '#4').body.body, /and task-99\./)
})

test('a resumed import matches issues of ours that quote the format, were groomed since, or were saved with CRLF', async () => {
  const { dir } = resumeFixture({ extra: [TASK_SEVEN] })
  const quoting = seededBody('task-1', 'tasks/open/task-1-one.md', `Quoted:\n\n${PLANTED}\n\nend of quote`)
  const seed = [
    { ...RESUME_SEED[0], body: `${quoting}\n\n<!-- bm:groomed-at 73311ec1ffee -->\n` },
    { ...RESUME_SEED[1], body: RESUME_SEED[1].body.replaceAll('\n', '\r\n') },
  ]
  const { routes } = githubRoutes({ projectPath: dir, seed, firstNumber: 8 })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /resuming: 2 of 5 item\(s\) already imported/)
  assert.deepEqual(posts(requests, 'create').map((r) => r.body.title), ['two', 'seven', 'five'])
})

// --- import's prose (task-50) ---------------------------------------------
//
// `import` is a one-shot, irreversible-by-hand migration: it deletes a project's whole item store once the issues exist. A session reaching for it reads
// SKILL.md, not this file, so the command line has to be there in a copyable fence — and the two sentences that said phase 5 did not exist yet have to be
// gone, because both of them send a reader looking for a command that is now right there.
const SKILLS_RULES_MD = fileURLToPath(new URL('../../../.claude/rules/skills.md', import.meta.url))

test('backlog/SKILL.md documents the import command in a copyable fence', () => {
  const text = fs.readFileSync(BACKLOG_SKILL_MD, 'utf8')
  const fences = text.split('```').filter((_, i) => i % 2 === 1)
  assert.ok(
    fences.some((fence) => fence.includes('import github [owner/repo] [--no-forms]')),
    'backlog/SKILL.md does not carry the import usage line inside a fenced block',
  )
})

// #806: one paced write a second outlasts the two-minute Bash default on a store of some fifty items, and a killed run costs a resume.
test('backlog/SKILL.md tells a session to raise the Bash timeout for an import', () => {
  const text = fs.readFileSync(BACKLOG_SKILL_MD, 'utf8')
  const section = text.slice(text.indexOf('## Moving an existing project onto GitHub'), text.indexOf('## Next'))
  assert.ok(section.includes('`timeout: 600000`'), 'the import section names no Bash timeout')
})

test('neither backlog/SKILL.md nor backlog.mjs still calls import a later phase', () => {
  assert.ok(!fs.readFileSync(BACKLOG_SKILL_MD, 'utf8').includes("later phase's job"), 'backlog/SKILL.md still defers the import to a later phase')
  assert.ok(!fs.readFileSync(CLI_SOURCES['backlog.mjs'], 'utf8').includes('not built yet'), "backlog.mjs's connect refusal still says import is not built yet")
})

// The invariant bullet is where a session editing the skills meets the two rules that make the migration safe: the order the marker and the files are
// written in, and what makes a re-run resume instead of duplicating. It lives in `.claude/rules/skills.md` since 2026-11-02, when CLAUDE.md kept only the
// rules that matter whichever file is touched — `import` is `backlog.mjs`'s, under that file's `skills/**` fence.
test('.claude/rules/skills.md carries the import invariant bullet', () => {
  const bullets = fs
    .readFileSync(SKILLS_RULES_MD, 'utf8')
    .split('\n- ')
    .filter((bullet) => bullet.includes('marker first') && bullet.includes('bm:imported'))
  assert.equal(bullets.length, 1, '.claude/rules/skills.md has no single invariant bullet naming both `marker first` and `bm:imported`')
})

// ── Groom drift (#322): the `groomed-at` anchor and the `drift` verb ──────────────────────────────────────────────────────────────────────────────────────
//
// The anchor is written by this tool at the three points a plan can change — a files `new`, a groom `stop` on a bug or a task, a tracker `new`/`body` — and
// nowhere else; `import` only moves an anchor a file already has. `planDrift` itself is pinned in `drift-lib.test.mjs`; these cases pin who stamps, when, and
// that `drift` reads the same anchor back.

const headOf = (repo) => spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()

function commitFile(repo, rel, content, message = rel) {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
  fs.writeFileSync(path.join(repo, rel), content)
  assert.equal(spawnSync('git', ['-C', repo, 'add', '-A'], { encoding: 'utf8' }).status, 0)
  assert.equal(spawnSync('git', ['-C', repo, ...GIT_IDENT, 'commit', '-qm', message], { encoding: 'utf8' }).status, 0)
  return headOf(repo)
}

const FOOTER_RE = /<!-- bm:groomed-at ([0-9a-f]+) -->/g

test('files new prints groomed-at: <HEAD> for a task and a bug, none for an idea, and none at all before the first commit', () => {
  const { dir } = backlogFixture()
  assert.equal(run(dir, 'init').status, 0)

  const unborn = run(dir, 'new', 'tasks', 'before any commit')
  assert.equal(unborn.status, 0)
  assert.doesNotMatch(unborn.stdout, /groomed-at/)

  seedCommit(dir)
  const head = headOf(dir)
  for (const section of ['tasks', 'bugs']) {
    const out = run(dir, 'new', section, 'x')
    assert.equal(out.status, 0)
    const block = out.stdout.split('---')[1]
    assert.match(block, new RegExp(`^groomed-at: ${head}$`, 'm'), `${section}: the stamp sits inside the frontmatter block`)
  }
  assert.doesNotMatch(run(dir, 'new', 'ideas', 'x').stdout, /groomed-at/)
})

test('stop after phase: groom re-stamps groomed-at with the HEAD the plan was written against', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const first = commitFile(dir, 'a.txt', '1\n')
  const file = writeItemWithBody(backlog, 'tasks/open', 'task-1', 'x', '## Plan\n\nedit `a.txt`\n')
  withFrontmatter(file, { 'groomed-at': first, started: STAMP, phase: 'groom' })
  const second = commitFile(dir, 'a.txt', '2\n')

  stopItem(backlog, 'task-1', '2026-08-30T12:20:00Z')

  assert.notEqual(first, second)
  assert.equal(parseFrontmatter(fs.readFileSync(file, 'utf8')).data['groomed-at'], second)
})

test('stop --abandon, a stop after phase: execute, and a groom stop on an idea each leave groomed-at as it was', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const first = commitFile(dir, 'a.txt', '1\n')
  const task = writeItemWithBody(backlog, 'tasks/open', 'task-1', 'x', '## Plan\n\nedit `a.txt`\n')
  const idea = writeItemWithBody(backlog, 'ideas/open', 'idea-1', 'y', 'an idea\n')
  commitFile(dir, 'a.txt', '2\n')

  withFrontmatter(task, { 'groomed-at': first, started: STAMP, phase: 'groom' })
  stopItem(backlog, 'task-1', '2026-08-30T12:20:00Z', { abandon: true })
  assert.equal(parseFrontmatter(fs.readFileSync(task, 'utf8')).data['groomed-at'], first, '--abandon')

  withFrontmatter(task, { started: STAMP, phase: 'execute' })
  stopItem(backlog, 'task-1', '2026-08-30T12:20:00Z')
  assert.equal(parseFrontmatter(fs.readFileSync(task, 'utf8')).data['groomed-at'], first, 'phase: execute')

  withFrontmatter(idea, { started: STAMP, phase: 'groom' })
  stopItem(backlog, 'idea-1', '2026-08-30T12:20:00Z')
  assert.equal(parseFrontmatter(fs.readFileSync(idea, 'utf8')).data['groomed-at'], undefined, 'an idea')
})

test('API mode: body ends in exactly one groomed-at footer naming HEAD, replacing the one the caller copied', async () => {
  const { dir } = trackerFixture()
  seedCommit(dir)
  const head = headOf(dir)
  const file = path.join(dir, 'b.md')
  fs.writeFileSync(file, `## Plan\n\nedit \`a.ts\`\n\n<!-- bm:groomed-at ${'d'.repeat(40)} -->\n`)
  const routes = (section) => ({
    '/api/items': { body: { items: [apiItem({ id: '#31', section, projectPath: dir })] } },
    '/api/items/body': { status: 201, body: { id: '#31', updatedAt: '2026-09-18T11:00:00Z' } },
  })

  const task = await withApi(routes('tasks'), async (port) => await runNode(dir, apiEnv(port), 'body', '31', '--body', file, '--if-updated-at', 'x'))
  assert.equal(task.out.status, 0, task.out.stderr)
  const sent = task.requests.find((q) => q.method === 'POST').body.body
  assert.deepEqual([...sent.matchAll(FOOTER_RE)].map((m) => m[1]), [head])
  assert.ok(sent.endsWith(`<!-- bm:groomed-at ${head} -->\n`), 'the footer is the last line')
  assert.match(sent, /^## Plan\n\nedit `a.ts`\n\n<!--/)

  // An idea has no plan to drift, so its body goes out exactly as the caller wrote it — copied footer and all.
  const idea = await withApi(routes('ideas'), async (port) => await runNode(dir, apiEnv(port), 'body', '31', '--body', file, '--if-updated-at', 'x'))
  assert.equal(idea.out.status, 0, idea.out.stderr)
  assert.equal(idea.requests.find((q) => q.method === 'POST').body.body, fs.readFileSync(file, 'utf8'))
})

test('API mode: new stamps the footer on a task and a bug, and not on an idea', async () => {
  const { dir } = trackerFixture()
  seedCommit(dir)
  const head = headOf(dir)
  const bodyFile = path.join(dir, 'body.md')
  fs.writeFileSync(bodyFile, '## Plan\n\nx\n')
  const created = { '/api/items/create': { status: 201, body: { id: '#77', urn: 'gh:futin/x#77', url: 'https://github.com/futin/x/issues/77', number: 77 } } }

  for (const [section, stamped] of [['tasks', true], ['bugs', true], ['ideas', false]]) {
    const { out, requests } = await withApi(created, async (port) => await runNode(dir, apiEnv(port), 'new', section, 't', '--body', bodyFile))
    assert.equal(out.status, 0, out.stderr)
    const sent = requests[0].body.body
    assert.equal(sent, stamped ? `## Plan\n\nx\n\n<!-- bm:groomed-at ${head} -->\n` : '## Plan\n\nx\n', section)
  }
})

test('drift: files mode prints the drift line, --json carries the result, and an idea or an unknown id is exit 1', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const c1 = commitFile(dir, 'src/a.ts', '1\n')
  const file = writeItemWithBody(backlog, 'tasks/open', 'task-1', 'x', '## Plan\n\nedit `src/a.ts:3`\n')
  writeItemWithBody(backlog, 'ideas/open', 'idea-1', 'y', 'an idea\n')
  withFrontmatter(file, { 'groomed-at': c1 })

  assert.equal(run(dir, 'drift', 'task-1').stdout.trim(), 'none')

  commitFile(dir, 'src/a.ts', '2\n')
  const text = run(dir, 'drift', 'task-1')
  assert.equal(text.status, 0)
  assert.equal(text.stdout.trim(), `drifted — 1 commit since ${c1.slice(0, 7)} (groomed-at) touch: src/a.ts`)

  const json = JSON.parse(run(dir, 'drift', 'task-1', '--json', '--base', 'HEAD~1').stdout)
  assert.equal(json.id, 'task-1')
  assert.equal(json.base, 'HEAD~1')
  assert.equal(json.status, 'none')
  assert.equal(json.anchor, c1)

  const idea = run(dir, 'drift', 'idea-1')
  assert.equal(idea.status, 1)
  assert.match(idea.stderr, /drift measures a bug's ## Fix or a task's ## Plan/)
  assert.equal(run(dir, 'drift', 'task-99').status, 1)
  assert.equal(run(dir, 'drift').status, 1)
  assert.equal(run(dir, 'drift', 'task-1', '--base').status, 1)
})

test('API mode: drift reads the body as show does and takes the anchor from its footer', async () => {
  const { dir } = trackerFixture()
  const c1 = commitFile(dir, 'src/a.ts', '1\n')
  commitFile(dir, 'src/a.ts', '2\n')
  const body = `## Plan\n\nedit \`src/a.ts\`\n\n<!-- bm:groomed-at ${c1} -->\n`
  const { out, requests } = await withApi(
    {
      '/api/items': { body: { items: [apiItem({ id: '#31', section: 'tasks', projectPath: dir })] } },
      '/api/items/body': { body },
    },
    async (port) => await runNode(dir, apiEnv(port), 'drift', '31', '--json'),
  )
  assert.equal(out.status, 0, out.stderr)
  const result = JSON.parse(out.stdout)
  assert.equal(result.id, '#31')
  assert.equal(result.status, 'drifted')
  assert.equal(result.anchorSource, 'groomed-at')
  assert.equal(result.anchor, c1)
  assert.equal(result.commits, 1)
  assert.ok(requests.every((q) => q.method === 'GET'), 'drift writes nothing')
})

// ── `plan-check`: what a groomed item lacks, asked by the groom skill before it releases one ─────────────────────────────────────────────────────────────
//
// `planGaps` itself is pinned in `plan-check-lib.test.mjs`. These cases pin the exit codes, because a caller tells a thin plan (4) from a failed command by
// nothing else, and that the verb reads and never writes.

const COMPLETE_PLAN = '## Plan\n\nedit `src/a.ts:3`\n\n## Verify\n\n- it is sorted\n\n## Points\n\n2, one module\n'
const THIN_PLAN = '## Plan\n\nedit `src/a.ts:3`\n'
// Every file under a store with its bytes, so "nothing was written" is compared rather than assumed.
const storeBytes = (backlog) =>
  fs
    .readdirSync(backlog, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => [path.join(e.parentPath, e.name), fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')])
    .sort()

test('plan-check: files mode is exit 0 when complete, exit 4 with one line per gap, --json carries both, and nothing is written', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  commitFile(dir, 'src/a.ts', '1\n')
  writeItemWithBody(backlog, 'tasks/open', 'task-1', 'x', COMPLETE_PLAN)
  writeItemWithBody(backlog, 'tasks/open', 'task-2', 'y', THIN_PLAN)
  const before = storeBytes(backlog)
  assert.ok(before.length >= 2)

  const complete = run(dir, 'plan-check', 'task-1')
  assert.equal(complete.status, 0, complete.stderr)
  assert.equal(complete.stdout, 'plan-check task-1: complete\n')
  const completeJson = run(dir, 'plan-check', 'task-1', '--json')
  assert.equal(completeJson.status, 0)
  assert.deepEqual(JSON.parse(completeJson.stdout), { id: 'task-1', missing: [] })

  const thin = run(dir, 'plan-check', 'task-2')
  assert.equal(thin.status, 4, thin.stderr)
  const lines = thin.stdout.trimEnd().split('\n')
  assert.equal(lines.length, 2, thin.stdout)
  assert.match(lines[0], /## Verify/)
  assert.match(lines[1], /## Points/)
  const thinJson = run(dir, 'plan-check', 'task-2', '--json')
  assert.equal(thinJson.status, 4)
  assert.deepEqual(JSON.parse(thinJson.stdout), { id: 'task-2', missing: lines })

  assert.deepEqual(storeBytes(backlog), before)
})

test('plan-check: an unknown id, a missing id and a section with no plan are each exit 1, never 4', () => {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  writeItemWithBody(backlog, 'ideas/open', 'idea-1', 'x', 'an idea\n')
  writeItemWithBody(backlog, 'refactors/open', 'ref-1', 'y', 'a refactor\n')
  writeItemWithBody(backlog, 'out-of-scope', 'oos-1', 'z', 'a rejection\n')

  assert.equal(run(dir, 'plan-check', 'task-99').status, 1)
  for (const id of ['idea-1', 'ref-1', 'oos-1']) {
    const out = run(dir, 'plan-check', id)
    assert.equal(out.status, 1, id)
    assert.equal(out.stdout, '')
    assert.match(out.stderr, /only bugs and tasks have a plan/)
  }
  for (const args of [[], ['--json']]) {
    const none = run(dir, 'plan-check', ...args)
    assert.equal(none.status, run(dir, 'drift').status)
    assert.match(none.stderr, /^usage: backlog\.mjs plan-check <id> \[--json\]/)
  }
})

test('API mode: plan-check reads the issue body with GETs alone, exit 0 when complete and 4 with its gaps', async () => {
  const { dir } = trackerFixture()
  commitFile(dir, 'src/a.ts', '1\n')
  const routes = (body, section = 'tasks') => ({
    '/api/items': { body: { items: [apiItem({ id: '#31', section, projectPath: dir })] } },
    '/api/items/body': { body },
  })
  const footer = `\n<!-- bm:groomed-at ${headOf(dir)} -->\n`

  const complete = await withApi(routes(COMPLETE_PLAN + footer), async (port) => await runNode(dir, apiEnv(port), 'plan-check', '31'))
  assert.equal(complete.out.status, 0, complete.out.stderr)
  assert.equal(complete.out.stdout, 'plan-check #31: complete\n')

  const thin = await withApi(routes(THIN_PLAN + footer), async (port) => await runNode(dir, apiEnv(port), 'plan-check', '31', '--json'))
  assert.equal(thin.out.status, 4, thin.out.stderr)
  const result = JSON.parse(thin.out.stdout)
  assert.equal(result.id, '#31')
  assert.equal(result.missing.length, 2, thin.out.stdout)

  const idea = await withApi(routes('an idea\n', 'ideas'), async (port) => await runNode(dir, apiEnv(port), 'plan-check', '31'))
  assert.equal(idea.out.status, 1)
  assert.match(idea.out.stderr, /only bugs and tasks have a plan/)

  for (const { requests } of [complete, thin, idea]) {
    assert.ok(requests.length > 0)
    assert.ok(requests.every((q) => q.method === 'GET'), 'plan-check writes nothing')
  }
})

test('API mode: plan-check with the stack down gives the exit drift gives, never 4', async () => {
  const { dir } = trackerFixture()
  const [check, drift] = [await runNode(dir, apiEnv(1), 'plan-check', '31'), await runNode(dir, apiEnv(1), 'drift', '31')]
  assert.equal(check.status, 5)
  assert.equal(check.status, drift.status)
  assert.equal(check.stdout, '')
})

// `pr-stamp` (PR origin session): the one-line origin comment a PR-opening skill appends to its body. It needs no repo, no API and no registry — only the
// environment — so every case runs in an empty tmpdir with the child's env named outright (a bare inherited env would carry the developer's live session id).
const stampEnv = (extra = {}) => {
  const env = { PATH: process.env.PATH, BM_REGISTRY_FILE: process.env.BM_REGISTRY_FILE, ...extra }
  return env
}
const stampCwd = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pr-stamp-'))

test('pr-stamp prints the stamp', () => {
  const r = runWithEnv(stampCwd(), stampEnv({ CLAUDE_CODE_SESSION_ID: 's1', BM_MACHINE_NAME: 'linux' }), 'pr-stamp')
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '\n<!-- backlog-manager:origin session=s1 machine=linux -->\n')
})

test('pr-stamp appended to a body with no final newline still parses as its own line', () => {
  const r = runWithEnv(stampCwd(), stampEnv({ CLAUDE_CODE_SESSION_ID: 's1', BM_MACHINE_NAME: 'linux' }), 'pr-stamp')
  const lines = ("## What's new\n\n- x" + r.stdout).split('\n')
  assert.equal(lines.at(-2), '<!-- backlog-manager:origin session=s1 machine=linux -->')
  assert.equal(lines.at(-3), '- x')
})

test('pr-stamp without a session prints nothing', () => {
  const r = runWithEnv(stampCwd(), stampEnv(), 'pr-stamp')
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
})

test('pr-stamp with an out-of-charset session prints nothing', () => {
  const r = runWithEnv(stampCwd(), stampEnv({ CLAUDE_CODE_SESSION_ID: 'andreja@mac' }), 'pr-stamp')
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
})

test('pr-stamp --item 7:s7', () => {
  const r = runWithEnv(stampCwd(), stampEnv({ CLAUDE_CODE_SESSION_ID: 's1' }), 'pr-stamp', '--item', '7:s7')
  assert.equal(r.status, 0)
  assert.ok(r.stdout.endsWith('item=7:s7 -->\n'), r.stdout)
})

test('pr-stamp --item bad is a usage error', () => {
  const r = runWithEnv(stampCwd(), stampEnv({ CLAUDE_CODE_SESSION_ID: 's1' }), 'pr-stamp', '--item', 'bad')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /usage: backlog\.mjs pr-stamp/)
  assert.equal(r.stdout, '')
})

// --- points / points-refs -----------------------------------------------------

// `points <id> <n|none>` is the one command that changes a score, and in a files project it edits ONE raw line. Every case therefore compares whole files: the
// fixture carries what a parse-and-render would silently change — an `updated:` stamp it would move, an unknown key with odd spacing it would normalise.
const POINTS_FRONT = ['id: bug-1', 'title: a bug', 'created: 2026-01-02', 'updated: 2026-01-03T10:00:00Z', 'odd-key   :   kept   as is']
const POINTS_BODY = ['', '## Cause', '', 'points: 9', '', '## Fix', '', 'Do it.  ', '']
const pointsText = (extra = [], eol = '\n', front = POINTS_FRONT) => ['---', ...front, ...extra, '---', ...POINTS_BODY].join(eol)

function pointsFixture(text, rel = 'bugs/open/bug-1-a-bug.md') {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  const file = path.join(backlog, rel)
  fs.writeFileSync(file, text)
  return { dir, backlog, file, read: () => fs.readFileSync(file, 'utf8') }
}

const POINTS_WRITES = [
  ['adds the key as the last frontmatter line', pointsText(), '5', pointsText(['points: 5'])],
  ['replaces an existing line in place', pointsText(['points: 3', 'from: idea-1']), '5', pointsText(['points: 5', 'from: idea-1'])],
  ['none removes the line', pointsText(['points: 3', 'from: idea-1']), 'none', pointsText(['from: idea-1'])],
  ['none on an unscored item changes nothing', pointsText(), 'none', pointsText()],
  ['two lines become one', pointsText(['points: 3', 'from: idea-1', 'points: 8']), '5', pointsText(['points: 5', 'from: idea-1'])],
  ['none removes both of two lines', pointsText(['points: 3', 'from: idea-1', 'points: 8']), 'none', pointsText(['from: idea-1'])],
  ['a CRLF file stays CRLF, the new line included', pointsText([], '\r\n'), '5', pointsText(['points: 5'], '\r\n')],
  ['a CRLF line is replaced as CRLF', pointsText(['points: 3'], '\r\n'), '13', pointsText(['points: 13'], '\r\n')],
]

for (const [name, before, arg, after] of POINTS_WRITES) {
  test(`files mode: points ${name}`, () => {
    const { dir, read } = pointsFixture(before)

    const out = run(dir, 'points', 'bug-1', arg)

    assert.equal(out.status, 0, out.stderr)
    assert.equal(out.stdout, arg === 'none' ? 'bug-1 not scored\n' : `bug-1 points ${arg}\n`)
    assert.equal(read(), after)
  })
}

test('files mode: points keeps bytes that are not valid UTF-8', () => {
  const { dir, file } = pointsFixture('')
  const before = Buffer.concat([Buffer.from(pointsText()), Buffer.from([0xff, 0xfe, 0x0a])])
  fs.writeFileSync(file, before)

  assert.equal(run(dir, 'points', 'bug-1', '5').status, 0)

  assert.deepEqual(fs.readFileSync(file), Buffer.concat([Buffer.from(pointsText(['points: 5'])), Buffer.from([0xff, 0xfe, 0x0a])]))
})

test('files mode: points scores a done task', () => {
  const front = ['id: task-4', 'title: t', 'created: 2026-01-02']
  const { dir, read } = pointsFixture(pointsText([], '\n', front), 'tasks/done/task-4-t.md')

  const out = run(dir, 'points', 'task-4', '8')

  assert.equal(out.status, 0, out.stderr)
  assert.equal(read(), pointsText(['points: 8'], '\n', front))
})

for (const [id, rel] of [
  ['idea-1', 'ideas/open/idea-1-x.md'],
  ['ref-1', 'refactors/open/ref-1-x.md'],
  ['bug-1', 'out-of-scope/bug-1-x.md'],
]) {
  test(`files mode: points refuses a number on ${rel}, and none clears a stray line there`, () => {
    const front = [`id: ${id}`, 'title: x', 'created: 2026-01-02']
    const before = pointsText(['points: 3'], '\n', front)
    const { dir, read } = pointsFixture(before, rel)

    const refused = run(dir, 'points', id, '5')
    assert.equal(refused.status, 1)
    assert.equal(refused.stderr, `${id} is not a bug or a task\n`)
    assert.equal(read(), before)

    const cleared = run(dir, 'points', id, 'none')
    assert.equal(cleared.status, 0, cleared.stderr)
    assert.equal(read(), pointsText([], '\n', front))
  })
}

test('files mode: points refuses an unknown id, a bad number and an extra argument, and writes nothing', () => {
  const { dir, read } = pointsFixture(pointsText())

  const unknown = run(dir, 'points', 'bug-9', '5')
  assert.equal(unknown.status, 1)
  assert.equal(unknown.stderr, 'unknown id: bug-9\n')
  for (const args of [['bug-1', '4'], ['bug-1', '05'], ['bug-1', '5', '8'], ['bug-1'], []]) {
    const out = run(dir, 'points', ...args)
    assert.equal(out.status, 1, JSON.stringify(args))
    assert.match(out.stderr, /usage: backlog\.mjs points <id> <1\|2\|3\|5\|8\|13\|none>/, JSON.stringify(args))
  }
  assert.equal(read(), pointsText())
})

test('files mode: points on a file with no closing --- exits 1 and leaves it alone', () => {
  const before = '---\nid: bug-1\ntitle: a bug\n\n## Cause\n\nx\n'
  const { dir, read } = pointsFixture(before)

  const out = run(dir, 'points', 'bug-1', '5')

  assert.equal(out.status, 1)
  assert.match(out.stderr, /bug-1-a-bug\.md: frontmatter has no closing --- line/)
  assert.equal(read(), before)
})

test('files mode: points replaces the file by rename and leaves no temp file', () => {
  const { dir, file } = pointsFixture(pointsText())
  const inode = fs.statSync(file).ino

  assert.equal(run(dir, 'points', 'bug-1', '5').status, 0)

  assert.notEqual(fs.statSync(file).ino, inode, 'points must replace the file, not rewrite it in place')
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['bug-1-a-bug.md'])
})

// The rename itself fails here, after the temp file was written: `fs.renameSync` is replaced in the child before the tool loads. A read-only directory, the
// shape `start`'s own case uses, fails one step earlier and never reaches the clean-up of a temp file that exists.
test('files mode: points whose rename fails leaves the original bytes and no temp file', () => {
  const { dir, file, read } = pointsFixture(pointsText())
  const preload = path.join(dir, 'no-rename.cjs')
  fs.writeFileSync(preload, "require('node:fs').renameSync = () => { throw new Error('rename refused') }\n")

  const out = spawnSync('node', ['--require', preload, SCRIPT, 'points', 'bug-1', '5'], { encoding: 'utf8', cwd: dir })

  assert.notEqual(out.status, 0)
  assert.match(out.stderr, /rename refused/)
  assert.equal(read(), pointsText())
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['bug-1-a-bug.md'])
})

test('API mode: points posts the number, none posts null, and the answer names the item by its URN', async () => {
  const { dir } = trackerFixture()
  const routes = { '/api/items/points': (body) => ({ status: 201, body: { id: body.id, points: body.points } }) }

  const set = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'points', '31', '5'))
  assert.equal(set.out.status, 0, set.out.stderr)
  assert.deepEqual(set.requests.map((r) => [r.method, r.path, r.body]), [['POST', '/api/items/points', { project: dir, id: '#31', points: 5 }]])
  assert.equal(set.out.stdout, 'gh:futin/x#31 points 5\n')

  const cleared = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'points', '#31', 'none'))
  assert.equal(cleared.out.status, 0, cleared.out.stderr)
  assert.deepEqual(cleared.requests[0].body, { project: dir, id: '#31', points: null })
  assert.equal(cleared.out.stdout, 'gh:futin/x#31 not scored\n')
})

test('API mode: points prints the server refusal and exits 1, and a bad number makes no request', async () => {
  const { dir } = trackerFixture()
  const refusal = { '/api/items/points': { status: 409, body: { error: '#31 is not a bug or a task' } } }

  const refused = await withApi(refusal, async (port) => await runNode(dir, apiEnv(port), 'points', '31', '5'))
  assert.equal(refused.out.status, 1)
  assert.equal(refused.out.stderr, '#31 is not a bug or a task\n')

  const bad = await withApi(refusal, async (port) => await runNode(dir, apiEnv(port), 'points', '31', '4'))
  assert.equal(bad.out.status, 1)
  assert.match(bad.out.stderr, /usage: backlog\.mjs points /)
  assert.deepEqual(bad.requests, [])
})

test('API mode: points and points-refs with the stack down are exit 5', async () => {
  const { dir } = trackerFixture()
  for (const args of [['points', '31', '5'], ['points-refs'], ['points-refs', '--unscored']]) {
    assert.equal((await runNode(dir, apiEnv(1), ...args)).status, 5, args.join(' '))
  }
})

/* `unhold <id>` — a person's Clear, from a terminal. The comment id it sends is the row's own, so what is cleared is the stop the index showed; the server
   checks on a fresh read that it is still the stop there is. */
const HOLD = { kind: 'parked', at: '2026-12-20T09:00:00.000Z', commentId: 4711, run: 'run-1' }
const unholdRoutes = (dir, over = { hold: HOLD }, answer = (body) => ({ status: 201, body: { id: body.id } })) => ({
  '/api/items': () => ({
    status: 200,
    body: {
      projects: [],
      items: [
        // The same number in another project, held by another stop: a lookup by id alone would send this row's comment id.
        apiItem({ projectPath: '/elsewhere', hold: { ...HOLD, commentId: 1 } }),
        apiItem({ projectPath: dir, ...over }),
      ],
      errors: [],
    },
  }),
  '/api/items/unhold': answer,
})
const unholdPosts = (requests) => requests.filter((r) => r.method === 'POST')

test('API mode: unhold posts the row’s comment id and this session, for every spelling of the id', async () => {
  const { dir } = trackerFixture()
  for (const id of ['31', '#31', 'gh:futin/x#31']) {
    const { out, requests } = await withApi(unholdRoutes(dir), async (port) =>
      runNode(dir, apiEnv(port, { CLAUDE_CODE_SESSION_ID: 's-7' }), 'unhold', id),
    )
    assert.equal(out.status, 0, out.stderr)
    assert.equal(out.stdout, 'hold cleared: #31\n')
    assert.deepEqual(
      unholdPosts(requests).map((r) => [r.path, r.body]),
      [['/api/items/unhold', { project: dir, id: '#31', commentId: 4711, session: 's-7' }]],
      id,
    )
  }
})

test('API mode: unhold on an item with no hold, or on none at all, says so and posts nothing', async () => {
  const { dir } = trackerFixture()
  const free = await withApi(unholdRoutes(dir, {}), async (port) => runNode(dir, apiEnv(port), 'unhold', '31'))
  assert.equal(free.out.status, 1)
  assert.equal(free.out.stderr, '#31 is not on hold\n')
  assert.deepEqual(unholdPosts(free.requests), [])

  // While the server cannot tell the claims yet, "not on hold" would be a guess, and somebody would take it for an answer.
  const unread = await withApi(unholdRoutes(dir, { commentsUnread: true }), async (port) => runNode(dir, apiEnv(port), 'unhold', '31'))
  assert.equal(unread.out.status, 1)
  assert.equal(unread.out.stderr, 'the comments on this issue have not been read yet — try again in a moment\n')
  assert.deepEqual(unholdPosts(unread.requests), [])

  const gone = await withApi(unholdRoutes(dir), async (port) => runNode(dir, apiEnv(port), 'unhold', '32'))
  assert.equal(gone.out.status, 1)
  assert.equal(gone.out.stderr, `no item #32 in ${dir}\n`)
  assert.deepEqual(unholdPosts(gone.requests), [])
})

test('API mode: unhold prints the server refusal and exits 1, and with the stack down exits 5', async () => {
  const { dir } = trackerFixture()
  const error = '#31 was stopped again since — reload and read the new reason'
  const refused = await withApi(unholdRoutes(dir, undefined, () => ({ status: 409, body: { error } })), async (port) => runNode(dir, apiEnv(port), 'unhold', '31'))
  assert.equal(refused.out.status, 1)
  assert.equal(refused.out.stderr, `${error}\n`)
  assert.equal(refused.out.stdout, '')

  assert.equal((await runNode(dir, apiEnv(1), 'unhold', '31')).status, 5)
})

test('unhold is refused in a files project, prints usage without exactly one id, and is in the help', async () => {
  const { dir } = backlogFixture()
  run(dir, 'init')
  const files = run(dir, 'unhold', 'task-1')
  assert.equal(files.status, 1)
  assert.match(files.stderr, /^unhold is for tracker projects/)

  const tracker = trackerFixture()
  for (const args of [[], ['31', '32']]) {
    const { out, requests } = await withApi({}, async (port) => runNode(tracker.dir, apiEnv(port), 'unhold', ...args))
    assert.equal(out.status, 1)
    assert.match(out.stderr, /usage: backlog\.mjs unhold <id>/)
    assert.deepEqual(requests, [])
  }
  assert.match(run(dir, 'help').stderr + run(dir, 'help').stdout, /^ {2}unhold {6}\S/m)
})

const finishedItem = (n, points, executeTokens, created = '2026-01-01') => ({ id: `#${n}`, title: `t${n}`, points, executeTokens, created })
const idsOf = (items) => items.map((item) => item.id)

test('pickPointsRefs takes the two newest items of a value, whatever they cost', () => {
  const picked = pickPointsRefs([finishedItem(1, 3, 100), finishedItem(2, 3, 200), finishedItem(3, 3, 300), finishedItem(4, 3, 1000)])
  assert.deepEqual(picked.map(({ points, items }) => [points, idsOf(items)]), [[3, ['#4', '#3']]])
})

test('pickPointsRefs breaks a tie: a newer created wins over a higher id, and equal ones go by id number', () => {
  const byDate = pickPointsRefs([finishedItem(9, 5, 100), finishedItem(2, 5, 200), finishedItem(3, 5, 300, '2026-02-01')])
  assert.deepEqual(idsOf(byDate[0].items), ['#3', '#9'])
  // `#10` before `#9` as numbers; compared as text it would come second.
  const byId = pickPointsRefs([finishedItem(9, 5, 100), finishedItem(10, 5, 300), finishedItem(2, 5, 200)])
  assert.deepEqual(idsOf(byId[0].items), ['#10', '#9'])
})

test('pickPointsRefs treats an item with no recorded tokens like any other, and leaves out one with no score', () => {
  const picked = pickPointsRefs([
    finishedItem(1, 8, 700, '2026-01-01'),
    finishedItem(4, 8, 900, '2026-01-02'),
    finishedItem(5, 8, 0, '2026-03-01'),
    finishedItem(6, 2, 50),
    finishedItem(7, undefined, 60),
  ])
  assert.deepEqual(picked.map(({ points, items }) => [points, idsOf(items)]), [[2, ['#6']], [8, ['#5', '#4']]])
})

// The guard for #1006. What the counter covers depends on who ran the item and on whether a session was killed, so it must never choose an example again. The
// 8s start with the two numbers that showed it: one item whose first session was killed, and one that counted its own reviewers.
test('pickPointsRefs picks the same items when only the tokens change', () => {
  const recorded = [189021, 4005905, 700000, 448785, 1680493, 620617]
  const pickedWith = (tokens) =>
    pickPointsRefs([
      finishedItem(944, 8, tokens[0]),
      finishedItem(946, 8, tokens[1]),
      finishedItem(950, 8, tokens[2]),
      finishedItem(941, 5, tokens[3]),
      finishedItem(948, 5, tokens[4]),
      finishedItem(942, 5, tokens[5]),
    ]).map(({ points, items }) => [points, idsOf(items)])
  const expected = [[5, ['#948', '#942']], [8, ['#950', '#946']]]
  assert.deepEqual(pickedWith(recorded), expected, 'as recorded')
  assert.deepEqual(pickedWith(recorded.map(() => 0)), expected, 'all 0')
  assert.deepEqual(pickedWith([...recorded].reverse()), expected, 'reversed')
})

const unscoredRange = (count) => Array.from({ length: count }, (_, i) => finishedItem(i + 1, undefined, (i + 1) * 100))
const scoredRange = (count) => Array.from({ length: count }, (_, i) => finishedItem(500 + i, 3, 40))

test('pickUnscored samples from cheap to expensive, only as many as are missing to twelve scored', () => {
  const tokens = (unscored, scored) => pickUnscored([...unscoredRange(unscored).reverse(), ...scoredRange(scored)]).map((item) => item.executeTokens)
  assert.deepEqual(tokens(23, 0), [100, 300, 500, 700, 900, 1100, 1300, 1500, 1700, 1900, 2100, 2300])
  assert.deepEqual(tokens(23, 10), [100, 2300])
  assert.deepEqual(tokens(23, 11), [1200])
  assert.deepEqual(tokens(23, 12), [])
  assert.deepEqual(tokens(23, 15), [])
  assert.deepEqual(tokens(5, 0), [100, 200, 300, 400, 500])
})

test('pickUnscored never picks an item without tokens, and orders equal tokens by id number', () => {
  assert.deepEqual(idsOf(pickUnscored([finishedItem(10, undefined, 70), finishedItem(9, undefined, 70), finishedItem(8, undefined, 0)])), ['#9', '#10'])
})

const GROOMED_BUG = '\n## Cause\n\nc\n\n## Fix\n\nf\n'
const GROOMED_TASK = '\n## Plan\n\np\n'

/** One files store and one tracker index holding the same items, so each `points-refs` case states its expected output once per id shape. */
function refsFixture(rows) {
  const { dir, backlog } = backlogFixture()
  init(backlog)
  for (const [rel, id, fields, body] of rows) {
    fs.writeFileSync(path.join(backlog, rel, `${id}-x.md`), `${renderFrontmatter({ id, title: `title ${id}`, created: '2026-01-02', ...fields })}\n${body}`)
  }
  return dir
}

const SCORED = [
  ['tasks/done', 'task-1', { points: 5, 'execute-tokens': 4200 }, GROOMED_TASK],
  ['bugs/done', 'bug-2', { points: 1 }, GROOMED_BUG],
]
const NOT_FINISHED = [
  ['tasks/open', 'task-3', { points: 3, 'execute-tokens': 10 }, GROOMED_TASK],
  ['out-of-scope', 'bug-4', { points: 3, 'execute-tokens': 10 }, GROOMED_BUG],
  ['ideas/done', 'idea-5', { points: 3, 'execute-tokens': 10 }, ''],
]

test('files mode: points-refs prints this project’s finished bugs and tasks, makes no request and says when there are too few', async () => {
  const dir = refsFixture([...SCORED, ...NOT_FINISHED])

  const { out, requests } = await withApi({}, async (port) => await runNode(dir, apiEnv(port), 'points-refs'))

  assert.equal(out.status, 0, out.stderr)
  assert.equal(
    out.stdout,
    '1  bug-2  title bug-2\n5  task-1  title task-1\nscored finished items: 2\nfewer than 3: score by the fixed descriptions\n',
  )
  assert.deepEqual(requests, [])
})

test('files mode: points-refs counts every scored finished item, not only the printed ones', () => {
  const none = run(refsFixture([]), 'points-refs')
  assert.equal(none.status, 0, none.stderr)
  assert.equal(none.stdout, 'scored finished items: 0\nfewer than 3: score by the fixed descriptions\n')

  const three = run(refsFixture([1, 2, 3].map((n) => ['tasks/done', `task-${n}`, { points: 2, 'execute-tokens': n * 100 }, GROOMED_TASK])), 'points-refs')
  assert.equal(three.status, 0, three.stderr)
  assert.equal(three.stdout, '2  task-3  title task-3\n2  task-2  title task-2\nscored finished items: 3\n')
})

test('files mode: points-refs names an unreadable item on stderr and still prints the rest', () => {
  const dir = refsFixture(SCORED)
  fs.writeFileSync(path.join(dir, 'backlog/tasks/done/task-9-broken.md'), 'no frontmatter\n')

  const out = run(dir, 'points-refs')

  assert.equal(out.status, 0)
  assert.match(out.stderr, /task-9-broken\.md: frontmatter must start with a --- line/)
  assert.match(out.stdout, /^scored finished items: 2$/m)
})

test('files mode: points-refs --unscored prints the finished sample and the open groomed items', () => {
  const dir = refsFixture([
    ...SCORED,
    ['tasks/done', 'task-6', { 'execute-tokens': 900 }, GROOMED_TASK],
    ['bugs/done', 'bug-7', { 'execute-tokens': 300 }, GROOMED_BUG],
    ['bugs/done', 'bug-8', {}, GROOMED_BUG],
    ['bugs/open', 'bug-9', {}, GROOMED_BUG],
    ['bugs/open', 'bug-10', {}, '\n## Cause\n\nunknown\n\n## Fix\n\nf\n'],
    ['tasks/open', 'task-11', { points: 3 }, GROOMED_TASK],
    ['tasks/open', 'task-12', { points: 4 }, GROOMED_TASK],
    ['ideas/open', 'idea-13', {}, GROOMED_TASK],
  ])

  const out = run(dir, 'points-refs', '--unscored')

  assert.equal(out.status, 0, out.stderr)
  assert.equal(
    out.stdout,
    'finished:\n—  bug-7  300  title bug-7\n—  task-6  900  title task-6\nopen:\n—  bug-9  —  title bug-9\n—  task-12  —  title task-12\n',
  )
})

test('points-refs --unscored prints none under an empty heading, and any other argument is a usage error', () => {
  const dir = refsFixture([])
  assert.equal(run(dir, 'points-refs', '--unscored').stdout, 'finished:\nnone\nopen:\nnone\n')
  for (const args of [['--scored'], ['bug-1'], ['--unscored', '--json']]) {
    const out = run(dir, 'points-refs', ...args)
    assert.equal(out.status, 1, JSON.stringify(args))
    assert.match(out.stderr, /usage: backlog\.mjs points-refs \[--unscored\]/, JSON.stringify(args))
  }
})

test('API mode: points-refs reads this project’s rows only, in both forms', async () => {
  const { dir } = trackerFixture()
  const row = (n, over) => apiItem({ id: `#${n}`, title: `title ${n}`, projectPath: dir, path: `gh:futin/x#${n}`, ...over })
  const items = [
    row(1, { section: 'tasks', status: 'done', points: 5, executeTokens: 4200 }),
    row(2, { status: 'done', points: 1 }),
    row(3, { section: 'tasks', points: 3 }),
    row(4, { status: 'out-of-scope', points: 3 }),
    row(5, { section: 'ideas', status: 'done', points: 3, groomed: null }),
    row(6, { section: 'tasks', status: 'done', points: 3, projectPath: '/elsewhere' }),
    row(7, { status: 'done', executeTokens: 300 }),
    row(8, {}),
    row(9, { groomed: false }),
    row(10, { section: 'ideas', groomed: null }),
    row(11, { projectPath: '/elsewhere' }),
  ]
  const routes = { '/api/items': { body: { items, errors: [] } } }

  const refs = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'points-refs'))
  assert.equal(refs.out.status, 0, refs.out.stderr)
  assert.equal(
    refs.out.stdout,
    '1  #2  title 2\n5  #1  title 1\nscored finished items: 2\nfewer than 3: score by the fixed descriptions\n',
  )
  assert.deepEqual(refs.requests.map((r) => [r.method, r.path]), [['GET', '/api/items']])

  const unscored = await withApi(routes, async (port) => await runNode(dir, apiEnv(port), 'points-refs', '--unscored'))
  assert.equal(unscored.out.status, 0, unscored.out.stderr)
  assert.equal(unscored.out.stdout, 'finished:\n—  #7  300  title 7\nopen:\n—  #8  —  title 8\n')
})

test('import carries a valid points line in the create request and leaves an invalid one out', async () => {
  const { dir } = importFixture({
    items: [
      { relPath: 'tasks/open/task-1-one.md', text: itemText('id: task-1\ntitle: one\ncreated: 2026-01-01\npoints: 5', '## Plan\n\np') },
      { relPath: 'tasks/open/task-2-two.md', text: itemText('id: task-2\ntitle: two\ncreated: 2026-01-02\npoints: 4', '## Plan\n\np') },
      // A score belongs to a bug or a task: a stray line on an idea is not carried over as a label.
      { relPath: 'ideas/open/idea-3-three.md', text: itemText('id: idea-3\ntitle: three\ncreated: 2026-01-03\npoints: 5', 'x') },
    ],
  })
  const { routes } = githubRoutes({ projectPath: dir })

  const { out, requests } = await withApi(routes, (port) => runNode(dir, apiEnv(port, { BM_IMPORT_PACE_MS: '0' }), 'import', 'github'))

  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(posts(requests, 'create').map((r) => [r.body.title, r.body.points, 'points' in r.body]), [['one', 5, true], ['two', undefined, false], ['three', undefined, false]])
})

// Story points. The groom scores every plan it writes, and the prose is the only thing that makes a session do it: the tool sets whatever it is told.
const GROOM_POINTS_MD = fileURLToPath(new URL('../../backlog-groom/references/points.md', import.meta.url))
const GROOM_PR_MD = fileURLToPath(new URL('../../backlog-groom/references/pr-mode.md', import.meta.url))

/** Asserts that `needles` all occur in `text`, each one starting after the one before it. */
const assertInOrder = (text, needles, where) => {
  let from = 0
  for (const needle of needles) {
    const at = text.indexOf(needle, from)
    assert.notEqual(at, -1, `${where} lost \`${needle}\`, or says it before the step that has to come first`)
    from = at + needle.length
  }
}

test('backlog-groom scores a plan in both verdicts: references, then the plan with its Points line, then points, then stop', () => {
  const promote = proseSection(GROOM_SKILL_MD, '### Promote', '### Plan the fix')
  assertInOrder(
    promote,
    ['once the plan is drafted and before you write it', 'backlog.mjs" points-refs', '`## Verify`, `## Points`', 'backlog.mjs" points task-N <n>', 'backlog.mjs" stop idea-N'],
    'Promote',
  )
  assert.ok(promote.includes("the new task's id, never the idea's or the refactor's"), 'Promote no longer says which item carries the score')
  assert.ok(promote.includes('`points:` is added by the command, never by hand'), 'Promote no longer keeps a hand off the points line')

  assertInOrder(
    planTheFix(),
    ['once the fix is drafted and before you write it', 'backlog.mjs" points-refs', '`## Points` right after `## Verify`, in the same edit', 'backlog.mjs" points <id> <n>', 'backlog.mjs" stop <id>'],
    'Plan the fix',
  )

  // A tracker project writes the plan through `body` or `new`, so the score needs a place of its own between that write and the release.
  const tracker = proseSection(GROOM_SKILL_MD, '## In a tracker project', '## Refusals')
  assert.ok(tracker.includes('after `body` or `new` exits `0` and before `stop`'), 'the tracker section no longer places the points command')

  for (const [name, section] of [['Promote', promote], ['Plan the fix', planTheFix()]]) {
    assert.ok(section.includes('references/points.md'), `${name} no longer sends the session to references/points.md`)
  }
})

test('backlog-groom answers "score the backlog" with Score only, before it claims anything', () => {
  const pick = proseSection(GROOM_SKILL_MD, '## Pick an item', '## Several items in one session')
  assertInOrder(pick, ['"score the backlog"', '*Score only*', 'references/points.md', 'no `start`'], '"Pick an item"')
})

test('points.md holds the scale, the comparison and what happens when there is nothing to compare with', () => {
  const text = proseSection(GROOM_POINTS_MD, '## Score a plan', '## Score only')
  const TABLE = [
    [1, 'One obvious edit, such as a lockfile bump or a corrected sentence'],
    [2, 'One place, known fix, one test'],
    [3, 'A few files in one area, nothing unknown'],
    [5, 'Several files or two areas, or one real unknown'],
    [8, 'Crosses server, client and skills, or changes a shared contract'],
    [13, 'Too big for one session to do and prove'],
  ]
  for (const [points, meaning] of TABLE) assert.ok(text.includes(`| ${points} | ${meaning} |`), `points.md lost the fixed description of ${points}`)
  const RULES = [
    ['files and areas touched', 'comparison 1 of 4'],
    ['number of steps', 'comparison 2 of 4'],
    ['how much is still unknown', 'comparison 3 of 4'],
    ['how hard the result is to prove', 'comparison 4 of 4'],
    ['Do not repeat the number', 'an override would make the line wrong'],
    ['suggest a split', '13 is too big'],
    ['Unattended, write the suggestion on that same line', 'nobody is there to be told'],
    ['The item stays executable', 'a 13 is advice, not a refusal'],
    ["A limit you have seen, in a prompt or in a tick's reason, is never a reason for a lower score.", 'a score set to get an item through a limit measures nothing'],
    ['report it and finish the groom', 'a failed `points` never costs a finished plan'],
    ['fewer than three scored finished items, or when `points-refs` fails', 'when the fixed descriptions apply'],
  ]
  for (const [needle, rule] of RULES) assert.ok(text.includes(needle), `points.md lost the rule: ${rule} (${needle})`)
  assert.ok(flat(GROOM_POINTS_MD).includes('never has `${CLAUDE_PLUGIN_ROOT}` filled in'), 'points.md no longer warns that its commands carry an unfilled variable')
})

test('points.md: Score only scores what the tool lists, shows the finished items first, and writes nothing but points', () => {
  const raw = fs.readFileSync(GROOM_POINTS_MD, 'utf8')
  const at = raw.indexOf('\n## Score only')
  assert.notEqual(at, -1, 'points.md lost its Score only section')
  const text = raw.slice(at).replace(/\s+/g, ' ')
  const RULES = [
    ['backlog.mjs" points-refs --unscored', 'the tool picks the items'],
    ['evidence, not the answer', 'the tokens beside a finished item do not score it'],
    ['never compare two items by it', 'the count leaves out a killed session, and holds the reviewers only outside an orchestrated run'],
    ['Score only what it prints', 'a second run fills gaps and changes no score'],
    ['before you write any score', 'every later score leans on the finished ones'],
    ['Without a person to ask, write nothing', 'an unattended session must not set the scale'],
    ['When the finished list is `none`, score the open items by the fixed descriptions', 'a project with no recorded tokens'],
    ['no `start`, no `## Points`, no body edit', 'the bodies of finished items are records'],
    ['stay uncommitted', 'a files project is left with changed lines, and is told so'],
  ]
  for (const [needle, rule] of RULES) assert.ok(text.includes(needle), `Score only lost the rule: ${rule} (${needle})`)
})

test('the groom modes agree about points: pr mode scores in its tree before the commit, a tick scores and never runs Score only', () => {
  const write = proseSection(GROOM_PR_MD, '## 4. Write the item', '## 5. Commit')
  assert.ok(write.includes("`points` runs in `<tree>` before §5's commit"), 'pr-mode.md no longer puts a files score into the groom commit')
  assertInOrder(proseSection(GROOM_PR_MD, '## 6. Push', '## 7.'), ['`points <id> <n>`', 'a plain `stop <id>`'], 'pr-mode.md §6')

  const tick = flat(GROOM_TICK_MD)
  assert.ok(tick.includes('A tick scores its plan like any groom'), 'backlog-tick.md no longer says that a tick scores')
  assert.ok(tick.includes('never runs *Score only*'), 'backlog-tick.md no longer keeps a tick away from Score only')
})

// --- #913: no git call here can hang, and one that did not answer is never read as an answer ---------------------------------------------------------------

test('the runner in backlog.mjs refuses a call without a limit, kills a late child by name, and hands back a failure that came in time', () => {
  assert.throws(() => cli.runBounded('git', ['--version'], { encoding: 'utf8' }), /git was started without a time limit/)
  assert.throws(
    () => cli.runBounded('sleep', ['30'], { timeout: 300 }),
    (e) => e instanceof BacklogError && e.code === 1 && e.message === 'sleep 30 did not finish within 300 ms',
  )
  const failed = cli.runBounded('sh', ['-c', 'echo said >&2; exit 3'], { encoding: 'utf8', timeout: 20_000 })
  assert.equal(failed.status, 3)
  assert.equal(failed.stderr, 'said\n')
})

/** The CLI with a `git` first on PATH that hangs on any call containing `pattern` and hands the rest to the real one, under a 2 s limit. */
function runWithHangingGit(dir, pattern, ...args) {
  return runWithGitThat('exec sleep 30', dir, pattern, ...args)
}

/** As above, with any shell in place of the hang. */
function runWithGitThat(does, dir, pattern, ...args) {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-hanging-git-'))
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"${pattern}"*) ${does};; esac\nexec "${real}" "$@"\n`, { mode: 0o755 })
  try {
    return runWithEnv(dir, { ...process.env, PATH: `${bin}:${process.env.PATH}`, BM_SPAWN_TIMEOUT_MS: '2000' }, ...args)
  } finally {
    fs.rmSync(bin, { recursive: true, force: true })
  }
}

// The sharp one: `status` is what says there is nothing uncommitted under a directory this command goes on to delete, and a killed git prints nothing.
for (const pattern of ['status --porcelain', 'ls-files', 'branch -r --contains']) {
  test(`import refuses when \`git ${pattern}\` hangs, and writes nothing`, () => {
    const { dir } = importFixture({ items: [TASK_ONE] })
    const before = treeSnapshot(dir)
    const out = runWithHangingGit(dir, pattern, 'import', 'github')
    assert.equal(out.status, 1)
    assert.match(out.stderr, /^git .* did not finish within 2 s\n$/)
    assert.deepEqual(treeSnapshot(dir), before)
  })
}

// The limit is not the only thing that kills a git: one taken by the OOM killer has a null status, no `error` and an empty stdout, and one that failed has said
// nothing about the files either. The item is modified here, so an empty `dirty` read as "clean" would delete the only copy of the edit.
test('import refuses when a git read is killed or fails, and never reads its empty output as "nothing uncommitted"', () => {
  for (const [pattern, does, said] of [
    ['status --porcelain', 'kill -9 $$', /^git status --porcelain -- backlog gave no answer: was killed by SIGKILL — nothing was imported\n$/],
    ['status --porcelain', 'echo broken index >&2; exit 128', /^git status .* gave no answer: exited 128 \(broken index\) — nothing was imported\n$/],
    ['ls-files', 'kill -9 $$', /^git ls-files .* was killed by SIGKILL/],
    ['rev-parse HEAD', 'kill -9 $$', /^git rev-parse HEAD .* was killed by SIGKILL/],
    ['branch -r --contains', 'kill -9 $$', /^git branch -r .* was killed by SIGKILL/],
  ]) {
    const { dir } = importFixture({ items: [TASK_ONE] })
    if (pattern.startsWith('status')) {
      const open = path.join(dir, 'backlog', 'tasks', 'open')
      fs.appendFileSync(path.join(open, fs.readdirSync(open).find((f) => f.startsWith('task-1-'))), '\nnever committed\n')
    }
    const before = treeSnapshot(dir)
    const out = runWithGitThat(does, dir, pattern, 'import', 'github')
    assert.equal(out.status, 1, pattern)
    assert.match(out.stderr, said, pattern)
    assert.deepEqual(treeSnapshot(dir), before, pattern)
  }
})

test('connect says the remote read timed out, not that there is no origin', () => {
  const { dir } = importFixture()
  const before = treeSnapshot(dir)
  const out = runWithHangingGit(dir, 'remote get-url', 'connect', 'github')
  assert.equal(out.status, 1)
  assert.match(out.stderr, /^git .*remote get-url origin did not finish within 2 s\n$/)
  assert.deepEqual(treeSnapshot(dir), before)
})

test('new, stop and drift end with one sentence and exit 1 when git hangs on HEAD, and stop leaves the marker', () => {
  const { dir } = importFixture({ items: [TASK_ONE] })
  assert.equal(run(dir, 'start', 'task-1', '--as', 'groom').status, 0)
  const before = treeSnapshot(dir)
  for (const args of [['new', 'tasks', 'Two'], ['stop', 'task-1'], ['drift', 'task-1']]) {
    const out = runWithHangingGit(dir, 'HEAD^{commit}', ...args)
    assert.equal(out.status, 1, args.join(' '))
    assert.match(out.stderr, /^git .* did not finish within 2 s\n$/, args.join(' '))
    assert.equal(out.stdout, '', args.join(' '))
  }
  assert.deepEqual(treeSnapshot(dir), before)
})

// #1052: this file makes two throwaway folders while it loads, outside any case's own cleanup. The child is this same file with a name pattern no case matches,
// so it loads and ends without running one. What the cases themselves leave is not covered here: `test:skills` removes that with its temp root.
test('loading this suite directly leaves nothing in the temp directory', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-direct-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const { NODE_TEST_CONTEXT, ...env } = process.env
  const args = ['--test', '--test-name-pattern', '^no case has this name$', fileURLToPath(import.meta.url)]
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...env, TMPDIR: tmp }, timeout: 60_000 })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.deepEqual(fs.readdirSync(tmp), [])
})
