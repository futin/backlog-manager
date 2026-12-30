// Groom drift (#322): `planDrift` and its helpers, cases 6–14 of the task's plan, each in a temp git repo with real commits.
//
// Every case runs against BOTH copies of the module — this one and `skills/backlog-orchestrate/tools/drift-lib.mjs` — and the first case asserts the two
// files are byte-identical. `orchestrate.mjs` is standalone by rule and imports the copy beside it (see the module's header), so the copies are the price
// of that rule and this file is what keeps them one function.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import * as here from './drift-lib.mjs'
import * as orchestrateCopy from '../../backlog-orchestrate/tools/drift-lib.mjs'

const HERE_FILE = fileURLToPath(new URL('./drift-lib.mjs', import.meta.url))
const COPY_FILE = fileURLToPath(new URL('../../backlog-orchestrate/tools/drift-lib.mjs', import.meta.url))

const COPIES = [
  ['backlog', here],
  ['backlog-orchestrate', orchestrateCopy],
]

test('the two drift-lib copies are byte-identical', () => {
  assert.equal(fs.readFileSync(COPY_FILE, 'utf8'), fs.readFileSync(HERE_FILE, 'utf8'), 'edit skills/backlog/tools/drift-lib.mjs, then copy it over the orchestrate copy')
})

// A repo whose every commit has a pinned committer date, so `created:` fallbacks (case 11) are deterministic.
function repo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-drift-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  spawnSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { encoding: 'utf8' })
  return dir
}

function commit(dir, files, message, date = '2026-05-01T12:00:00Z') {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    if (content === null) {
      fs.rmSync(abs, { force: true })
      continue
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  const env = { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date }
  assert.equal(spawnSync('git', ['-C', dir, 'add', '-A'], { encoding: 'utf8' }).status, 0)
  const out = spawnSync('git', ['-C', dir, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', message], { encoding: 'utf8', env })
  assert.equal(out.status, 0, out.stderr)
  return spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
}

// A `git` first on PATH that hangs on any call whose arguments contain `pattern` and hands every other call to the real one. `exec`, so the program the
// limit kills is the sleep itself and no orphan outlives the case.
function hangingGit(t, pattern) {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-drift-bin-'))
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"${pattern}"*) exec sleep 30;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 })
  const before = { PATH: process.env.PATH, BM_SPAWN_TIMEOUT_MS: process.env.BM_SPAWN_TIMEOUT_MS }
  process.env.PATH = `${bin}:${before.PATH}`
  process.env.BM_SPAWN_TIMEOUT_MS = '2000'
  t.after(() => {
    process.env.PATH = before.PATH
    if (before.BM_SPAWN_TIMEOUT_MS === undefined) delete process.env.BM_SPAWN_TIMEOUT_MS
    else process.env.BM_SPAWN_TIMEOUT_MS = before.BM_SPAWN_TIMEOUT_MS
    fs.rmSync(bin, { recursive: true, force: true })
  })
}

const taskBody = (plan) => `## Goal\n\nx\n\n## Plan\n\n${plan}\n\n## Test cases\n\n## Done when\n`

for (const [name, lib] of COPIES) {
  // GitHub stores a body edited in its web UI with CRLF, and nothing between there and this parser normalises it. It needs no CR in its own pattern: JS counts
  // `\r` as a line terminator, so a multiline `$` already matches before it. #806 filed the opposite as a bug, and this case is the record that it is not one.
  test(`[${name}] a CRLF body's footer is read, and re-stamped rather than doubled`, () => {
    const body = '## Plan\r\n\r\nx\r\n\r\n<!-- bm:groomed-at abc1234 -->\r\n'

    assert.equal(lib.parseGroomedAtFooter(body), 'abc1234')

    const stamped = lib.stampGroomedAt(body, 'def5678')
    assert.deepEqual(stamped.match(/^<!-- bm:groomed-at .*$/gm), ['<!-- bm:groomed-at def5678 -->'])
    assert.equal(lib.parseGroomedAtFooter(stamped), 'def5678')
  })

  test(`[${name}] case 6: no later commit touches the planned path → none, commits 0`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' }, 'c1')
    commit(dir, { 'src/b.ts': 'b2\n' }, 'touch b only')

    const r = lib.planDrift({ projectRoot: dir, body: taskBody('Edit `src/a.ts`.'), frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'main' })

    assert.equal(r.status, 'none')
    assert.equal(r.commits, 0)
    assert.equal(r.anchor, c1)
    assert.equal(r.anchorSource, 'groomed-at')
    assert.deepEqual(r.paths, [{ path: 'src/a.ts', commits: 0, missing: false }])
    assert.equal(lib.driftLine(r), 'none')
  })

  test(`[${name}] case 7: two later commits touch the planned path → drifted, commits 2`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n' }, 'c1')
    commit(dir, { 'src/a.ts': 'a2\n' }, 'a2')
    commit(dir, { 'src/a.ts': 'a3\n' }, 'a3')

    const r = lib.planDrift({ projectRoot: dir, body: taskBody('Edit `src/a.ts`.'), frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'main' })

    assert.equal(r.status, 'drifted')
    assert.equal(r.commits, 2)
    assert.equal(r.paths[0].commits, 2)
    assert.equal(lib.driftLine(r), `drifted — 2 commits since ${c1.slice(0, 7)} (groomed-at) touch: src/a.ts`)
  })

  test(`[${name}] case 8: the planned path was deleted after the anchor → drifted, missing`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n', 'keep.txt': 'k\n' }, 'c1')
    commit(dir, { 'src/a.ts': null }, 'delete a')

    const r = lib.planDrift({ projectRoot: dir, body: taskBody('Edit `src/a.ts`.'), frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'main' })

    assert.equal(r.status, 'drifted')
    assert.equal(r.paths[0].missing, true)
    assert.match(lib.driftLine(r), /missing: src\/a\.ts$/)
  })

  test(`[${name}] case 9: a :line suffix is stripped, a command is not a path, and a path at neither ref is dropped`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n' }, 'c1')

    assert.deepEqual(lib.pathTokens('See `src/a.ts:42`, `src/a.ts:4:2`, `orchestrate.mjs plan` and `src/gone.ts`.'), ['src/a.ts', 'src/gone.ts'])

    const r = lib.planDrift({
      projectRoot: dir,
      body: taskBody('See `src/a.ts:42`, run `orchestrate.mjs plan`, and mind `src/gone.ts`.'),
      frontmatter: { 'groomed-at': c1 },
      section: 'tasks',
      base: 'main',
    })
    assert.deepEqual(
      r.paths.map((p) => p.path),
      ['src/a.ts'],
    )
  })

  // #869: a location the suffix pattern could not read left the token whole, git knew no such path, and the file fell out of the check in silence — `none` for a
  // plan whose cited file had moved. The unchanged second path is what makes it `none` rather than `unknown`.
  test(`[${name}] a changed path cited with a line range is reported as drifted (#869)`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' }, 'c1')
    commit(dir, { 'src/a.ts': 'a2\n' }, 'a2')

    const body = taskBody('Edit `src/a.ts:10-20`, then read `src/b.ts`.')
    const r = lib.planDrift({ projectRoot: dir, body, frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'main' })

    assert.equal(r.status, 'drifted')
    assert.equal(lib.driftLine(r), `drifted — 1 commit since ${c1.slice(0, 7)} (groomed-at) touch: src/a.ts`)
  })

  test(`[${name}] a line location of any shape is cut off its path (#869)`, () => {
    const suffixes = [':12', ':4:2', ':12-20', ':12–20', ':12,20', ':12, 20', ':12-20,31', ':~40', '#L12', '#L12-L20']
    for (const suffix of suffixes) {
      assert.deepEqual(lib.pathTokens(`See \`src/a.ts${suffix}\`.`), ['src/a.ts'], suffix)
      // No slash: only the extension makes this a path, so it is one only when the cut comes before the shape test.
      assert.deepEqual(lib.pathTokens(`See \`a.ts${suffix}\`.`), ['a.ts'], `a.ts${suffix}`)
    }
  })

  test(`[${name}] a deleted path cited only with a line range is reported as missing (#869)`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' }, 'c1')
    commit(dir, { 'src/a.ts': null }, 'delete a')

    const body = taskBody('Edit `src/a.ts:10-20`, then read `src/b.ts`.')
    const r = lib.planDrift({ projectRoot: dir, body, frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'main' })

    assert.equal(r.status, 'drifted')
    assert.match(lib.driftLine(r), /missing: src\/a\.ts$/)
  })

  test(`[${name}] one path cited at two locations is one entry (#869)`, () => {
    assert.deepEqual(lib.pathTokens('`src/a.ts:1-2` and `src/a.ts:9`'), ['src/a.ts'])
  })

  test(`[${name}] a token that ends in no line location names no path git knows (#869)`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' }, 'c1')
    commit(dir, { 'src/a.ts': 'a2\n' }, 'a2')

    const body = taskBody('`src/a.ts:functionName`, `v1.2:3`, `curl http://localhost:4322` and `src/b.ts`.')
    const r = lib.planDrift({ projectRoot: dir, body, frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'main' })

    assert.deepEqual(
      r.paths.map((p) => p.path),
      ['src/b.ts'],
    )
  })

  test(`[${name}] case 10: one commit touching two planned paths counts once`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' }, 'c1')
    commit(dir, { 'src/a.ts': 'a2\n', 'src/b.ts': 'b2\n' }, 'both')

    const r = lib.planDrift({ projectRoot: dir, body: taskBody('`src/a.ts` and `src/b.ts`.'), frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'main' })

    assert.equal(r.status, 'drifted')
    assert.equal(r.commits, 1)
    assert.deepEqual(
      r.paths.map((p) => p.commits),
      [1, 1],
    )
  })

  test(`[${name}] case 11: no groomed-at → the last commit before created: (UTC midnight), anchorSource created`, (t) => {
    const dir = repo(t)
    const before = commit(dir, { 'src/a.ts': 'a\n' }, 'before', '2026-05-01T23:00:00Z')
    // After midnight of the `created` day: a bare date read as "now, that day" — which is what git does with one — would pick THIS commit instead.
    commit(dir, { 'src/a.ts': 'a2\n' }, 'after', '2026-05-02T00:30:00Z')

    const r = lib.planDrift({ projectRoot: dir, body: taskBody('Edit `src/a.ts`.'), frontmatter: { created: '2026-05-02' }, section: 'tasks', base: 'main' })

    assert.equal(r.anchor, before)
    assert.equal(r.anchorSource, 'created')
    assert.equal(r.status, 'drifted')
    assert.equal(r.commits, 1)
  })

  test(`[${name}] case 12: groomed-at names a sha this repo lacks, and no created → unknown`, (t) => {
    const dir = repo(t)
    commit(dir, { 'src/a.ts': 'a\n' }, 'c1')

    const r = lib.planDrift({ projectRoot: dir, body: taskBody('Edit `src/a.ts`.'), frontmatter: { 'groomed-at': 'deadbeef'.repeat(5) }, section: 'tasks', base: 'main' })

    assert.equal(r.status, 'unknown')
    assert.equal(r.anchor, null)
    assert.match(lib.driftLine(r), /^unknown — /)
  })

  // Cases 11 and 12 each hold one half: here the sha is one this clone lacks (a deleted branch, another machine) AND `created:` is there to fall back to.
  test(`[${name}] case 12b: groomed-at names a sha this repo lacks → falls back to created:`, (t) => {
    const dir = repo(t)
    const before = commit(dir, { 'src/a.ts': 'a\n' }, 'before', '2026-05-01T12:00:00Z')
    commit(dir, { 'src/a.ts': 'a2\n' }, 'after', '2026-05-03T12:00:00Z')
    const missing = 'deadbeef'.repeat(5)
    const args = { projectRoot: dir, body: taskBody('Edit `src/a.ts`.'), section: 'tasks', base: 'main' }

    const r = lib.planDrift({ ...args, frontmatter: { 'groomed-at': missing, created: '2026-05-02' } })
    assert.equal(r.status, 'drifted')
    assert.equal(r.anchor, before)
    assert.equal(r.anchorSource, 'created')
    assert.equal(r.commits, 1)

    // And when `created:` gives no commit either, the reason names the sha that could not be found.
    const none = lib.planDrift({ ...args, frontmatter: { 'groomed-at': missing, created: '2026-04-01' } })
    assert.equal(none.status, 'unknown')
    assert.equal(none.reason, 'groomed-at deadbee is not in this repository and created: gives no commit')
  })

  test(`[${name}] case 13: a plan naming no path → unknown, and the reason says so`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n' }, 'c1')

    const r = lib.planDrift({ projectRoot: dir, body: taskBody('Think hard and do the right thing.'), frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'main' })

    assert.equal(r.status, 'unknown')
    assert.match(r.reason, /names no path/)
  })

  // #714: three of planDrift's four `unknown` exits had no case — a wrong status or a crash on these inputs passed the suite. Each exit returns before any
  // path is measured, so `paths` is empty and `anchor` null, and the reason is the sentence the drift line prints.
  test(`[${name}] no plan to measure → unknown, for an absent, an empty and an "unknown" ## Plan, and a bug's absent ## Fix (#714)`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n' }, 'c1')
    const bodies = [
      ['absent', '## Goal\n\nEdit `src/a.ts`.\n'],
      ['empty', '## Goal\n\nx\n\n## Plan\n\n## Done when\n\nEdit `src/a.ts`.\n'],
      ['unknown', taskBody('unknown')],
    ]
    for (const [label, body] of bodies) {
      const r = lib.planDrift({ projectRoot: dir, body, frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'main' })
      assert.equal(r.status, 'unknown', label)
      assert.equal(r.reason, 'no ## Plan to measure', label)
      assert.equal(r.anchor, null, label)
      assert.deepEqual(r.paths, [], label)
    }
    const bug = lib.planDrift({ projectRoot: dir, body: '## Cause\n\n`src/a.ts`\n', frontmatter: { 'groomed-at': c1 }, section: 'bugs', base: 'main' })
    assert.equal(bug.status, 'unknown')
    assert.equal(bug.reason, 'no ## Fix to measure')
  })

  test(`[${name}] a base that does not resolve → unknown, and the reason names it (#714)`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n' }, 'c1')

    const r = lib.planDrift({ projectRoot: dir, body: taskBody('Edit `src/a.ts`.'), frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'no-such-branch' })

    assert.equal(r.status, 'unknown')
    assert.equal(r.reason, 'base no-such-branch does not resolve in this repository')
    assert.equal(r.anchor, null)
  })

  test(`[${name}] no groomed-at and no commit before created: → unknown (#714)`, (t) => {
    const dir = repo(t)
    commit(dir, { 'src/a.ts': 'a\n' }, 'c1', '2026-05-10T12:00:00Z')

    // Every commit postdates `created`, so the fallback finds nothing; and with no frontmatter at all the same sentence comes back.
    for (const frontmatter of [{ created: '2026-05-01' }, {}]) {
      const r = lib.planDrift({ projectRoot: dir, body: taskBody('Edit `src/a.ts`.'), frontmatter, section: 'tasks', base: 'main' })
      assert.equal(r.status, 'unknown')
      assert.equal(r.reason, 'no groomed-at and no commit before created:')
      assert.equal(r.anchor, null)
      assert.equal(r.anchorSource, null)
    }
  })

  test(`[${name}] case 14: groomed-at on a side branch → the anchor is its merge-base with base`, (t) => {
    const dir = repo(t)
    const fork = commit(dir, { 'src/a.ts': 'a\n' }, 'fork point')
    spawnSync('git', ['-C', dir, 'checkout', '-q', '-b', 'side'], { encoding: 'utf8' })
    const side = commit(dir, { 'side.txt': 's\n' }, 'side only')
    spawnSync('git', ['-C', dir, 'checkout', '-q', 'main'], { encoding: 'utf8' })
    commit(dir, { 'src/a.ts': 'a2\n' }, 'main moves a')

    const r = lib.planDrift({ projectRoot: dir, body: taskBody('Edit `src/a.ts`.'), frontmatter: { 'groomed-at': side }, section: 'tasks', base: 'main' })

    assert.equal(r.anchor, fork)
    assert.equal(r.anchorSource, 'groomed-at')
    assert.equal(r.commits, 1)
  })

  test(`[${name}] a bug measures ## Fix, not ## Plan`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' }, 'c1')
    commit(dir, { 'src/b.ts': 'b2\n' }, 'b')

    const body = '## Cause\n\n`src/a.ts`\n\n## Fix\n\nPatch `src/b.ts`.\n'
    const r = lib.planDrift({ projectRoot: dir, body, frontmatter: { 'groomed-at': c1 }, section: 'bugs', base: 'main' })

    assert.deepEqual(
      r.paths.map((p) => p.path),
      ['src/b.ts'],
    )
    assert.equal(r.status, 'drifted')
  })

  // Case 22a's pure half: the footer is stripped before a section is read, so a re-stamp moves neither the hash nor the path list.
  test(`[${name}] case 22a: re-stamping only the footer of a body ending in ## Plan leaves planHash and the path list unchanged`, () => {
    const once = lib.stampGroomedAt('## Goal\n\nx\n\n## Plan\n\nEdit `src/a.ts`.\n', 'a'.repeat(40))
    const twice = lib.stampGroomedAt(once, 'b'.repeat(40))

    assert.equal(twice.match(/bm:groomed-at/g).length, 1)
    assert.equal(lib.parseGroomedAtFooter(twice), 'b'.repeat(40))
    assert.ok(twice.endsWith(`<!-- bm:groomed-at ${'b'.repeat(40)} -->\n`))
    assert.equal(lib.planHash(lib.planSection(once, 'tasks')), lib.planHash(lib.planSection(twice, 'tasks')))
    assert.deepEqual(lib.pathTokens(lib.planSection(twice, 'tasks')), ['src/a.ts'])
    assert.doesNotMatch(lib.planSection(twice, 'tasks'), /groomed-at/)
  })

  // #639: the board and the tick match a section's start heading case-insensitively; drift has to read the same plan, or a `## plan` body hashes the
  // empty string and its path list is empty — drift measured against nothing.
  test(`[${name}] planSection finds ## plan / ## fix whatever the heading's case (#639)`, () => {
    const lower = lib.planSection('## Goal\n\ng\n\n## plan\n\nEdit `src/a.ts`.\n', 'tasks')
    const upper = lib.planSection('## Goal\n\ng\n\n## Plan\n\nEdit `src/a.ts`.\n', 'tasks')
    assert.notEqual(lower, undefined)
    assert.equal(lower, upper)
    assert.equal(lib.planHash(lower), lib.planHash(upper))
    assert.deepEqual(lib.pathTokens(lower), ['src/a.ts'])
    const fix = lib.planSection('## fix\n\nx\n', 'bugs')
    assert.notEqual(fix, undefined)
    assert.equal(fix.trim(), 'x')
    assert.equal(lib.extractSection('## Plan\n\nx\n', 'Missing'), undefined)
  })

  // #1045: a `## ` line inside a code fence is content. Cut there, a plan's hash covered only its first half, so a re-groom of the rest cleared no stale mark.
  for (const [shape, open, held, close] of [
    ['a top-level fence', '```sh', '## install\npnpm i', '```'],
    ['a fence in a list item', '- run:\n\n  ```sh', '  ## install\n  pnpm i', '  ```'],
  ]) {
    const section = (after) => `\nStep one.\n\n${open}\n${held}\n${close}\n\n${after}\n\n`
    const body = (after, done = 'It works.') => `## Plan\n${section(after)}## Done when\n\n${done}\n`
    const hash = (text) => lib.planHash(lib.planSection(text, 'tasks'))

    test(`[${name}] planSection reads past a ## line inside ${shape} (#1045)`, () => {
      assert.equal(`${lib.planSection(body('Step two.'), 'tasks')}\n`, section('Step two.'))
    })

    test(`[${name}] planHash covers what follows ${shape}, and nothing under the next heading (#1045)`, () => {
      assert.notEqual(hash(body('Step two.')), hash(body('Something else.')))
      assert.equal(hash(body('Step two.')), hash(body('Step two.', 'It works twice.')))
    })

    test(`[${name}] pathTokens finds a path cited only after ${shape} (#1045)`, () => {
      assert.deepEqual(lib.pathTokens(lib.planSection(body('Edit `src/a.ts`.'), 'tasks')), ['src/a.ts'])
    })
  }

  test(`[${name}] extractSection finds no heading that is only inside a fence (#1045)`, () => {
    const quoted = '## Goal\n\n```\n## Plan\n\nquoted\n```\n'
    assert.equal(lib.extractSection(quoted, 'Plan'), undefined)
    // An empty section is still not a missing one.
    assert.equal(lib.extractSection(`${quoted}\n## Plan\n`, 'Plan'), '')
  })

  test(`[${name}] planHash ignores CRLF and surrounding whitespace, and nothing else`, () => {
    assert.equal(lib.planHash('one\r\ntwo\r\n'), lib.planHash('\none\ntwo'))
    assert.notEqual(lib.planHash('one\ntwo'), lib.planHash('one\nthree'))
  })

  test(`[${name}] headSha is null in a repo with no commits`, (t) => {
    const dir = repo(t)
    assert.equal(lib.headSha(dir), null)
    const c1 = commit(dir, { 'x.txt': 'x\n' }, 'c1')
    assert.equal(lib.headSha(dir), c1)
  })

  // #913: the runner every git call here goes through.
  test(`[${name}] the runner refuses a call without a limit`, () => {
    assert.throws(() => lib.runBounded('git', ['--version'], { encoding: 'utf8' }), /git was started without a time limit/)
    assert.throws(() => lib.runBounded('git', ['--version'], { timeout: 0 }), /without a time limit/)
  })

  test(`[${name}] the runner kills a child past its limit and names the command and the limit`, () => {
    const started = Date.now()
    assert.throws(
      () => lib.runBounded('sleep', ['30'], { timeout: 300 }),
      (e) => e instanceof lib.SpawnTimeoutError && e.message === 'sleep 30 did not finish within 300 ms',
    )
    assert.ok(Date.now() - started < 15_000, 'the child was waited for past its limit')
  })

  test(`[${name}] the runner hands back a child that failed in time as it always was`, () => {
    const out = lib.runBounded('sh', ['-c', 'echo said >&2; exit 3'], { encoding: 'utf8', timeout: 20_000 })
    assert.equal(out.status, 3)
    assert.equal(out.stderr, 'said\n')
  })

  test(`[${name}] a git that hangs is an error from headSha and planDrift, never "no commit" or "no drift"`, (t) => {
    const dir = repo(t)
    const c1 = commit(dir, { 'src/a.ts': 'a\n' }, 'c1')
    commit(dir, { 'src/a.ts': 'b\n' }, 'c2')
    hangingGit(t, 'HEAD^{commit}')
    assert.throws(() => lib.headSha(dir), /rev-parse .* did not finish within 2 s/)
    hangingGit(t, 'rev-list --count')
    assert.throws(
      () => lib.planDrift({ projectRoot: dir, body: taskBody('Edit `src/a.ts`.'), frontmatter: { 'groomed-at': c1 }, section: 'tasks', base: 'main' }),
      /rev-list --count .* did not finish within 2 s/,
    )
  })
}
