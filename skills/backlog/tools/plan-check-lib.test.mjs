// `planGaps`: what a groomed item's body lacks. Every case passes the REAL `deriveGroomed`, imported from `backlog.mjs` as `backlog.test.mjs` imports it: a stub
// would let this suite and the board disagree about what counts as a filled plan, which is the one question the first gap answers.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { deriveGroomed } from './backlog.mjs'
import { planGaps } from './plan-check-lib.mjs'

// The project sits one level inside the temporary directory, so a case can put a real file BESIDE it and prove that a path climbing out does not count.
function project(t) {
  const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-plan-check-')))
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }))
  const root = path.join(outer, 'project')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'export {}\n')
  fs.mkdirSync(path.join(outer, 'other'))
  fs.writeFileSync(path.join(outer, 'other/a.ts'), 'export {}\n')
  return root
}

const VERIFY = '## Verify\n\n- the list is sorted\n'
const POINTS = '## Points\n\n3, like task-4: one module and its suite\n'
const task = (plan, verify = VERIFY, points = POINTS) => `## Plan\n\n${plan}\n\n${verify}\n${points}`
const bug = (cause, fix) => `## Cause\n\n${cause}\n\n## Fix\n\n${fix}\n\n${VERIFY}\n${POINTS}`

const gaps = (projectRoot, section, body) => planGaps({ projectRoot, section, body, isGroomed: deriveGroomed })
const one = (list, needle) => assert.equal(list.filter((g) => g.includes(needle)).length, 1, `${needle} in ${JSON.stringify(list)}`)

test('a complete task has no gap', (t) => {
  assert.deepEqual(gaps(project(t), 'tasks', task('Change the sort in `src/a.ts:12`.')), [])
})

test('a complete bug has no gap, with its citation inside Fix', (t) => {
  assert.deepEqual(gaps(project(t), 'bugs', bug('The sort is unstable.', 'Sort by id in `src/a.ts:12`.')), [])
})

test('an empty Plan is one gap naming ## Plan, and the other gaps are still listed, in order', (t) => {
  const list = gaps(project(t), 'tasks', '## Plan\n\n## Verify\n\n## Points\n')
  assert.equal(list.length, 4, JSON.stringify(list))
  one(list, '## Plan')
  assert.match(list[0], /## Plan/)
  assert.match(list[1], /no file reference/)
  assert.match(list[2], /## Verify/)
  assert.match(list[3], /## Points/)
})

test('a Plan with nothing under it but the groomed-at footer is empty', (t) => {
  const list = gaps(project(t), 'tasks', `${VERIFY}\n${POINTS}\n## Plan\n\n<!-- bm:groomed-at ${'a'.repeat(40)} -->\n`)
  one(list, '## Plan')
})

test('a bug whose Fix is not decided is one gap naming both headings, beside the other gaps', (t) => {
  const list = gaps(project(t), 'bugs', `## Cause\n\nThe sort is unstable.\n\n## Fix\n\nNot decided\n\n${POINTS}`)
  assert.equal(list.length, 3, JSON.stringify(list))
  one(list, '## Cause')
  one(list, '## Fix')
  assert.match(list[0], /## Cause.*## Fix/)
  one(list, 'no file reference')
  one(list, '## Verify')
})

test('a new file counts when its directory exists, and not when it does not', (t) => {
  const root = project(t)
  assert.deepEqual(gaps(root, 'tasks', task('Create `src/new.ts`.')), [])
  const list = gaps(root, 'tasks', task('Create `nowhere/new.ts`.'))
  assert.equal(list.length, 1)
  assert.match(list[0], /no file reference/)
})

test('a command, a directory and a dotted name are not file references', (t) => {
  const root = project(t)
  for (const plan of ['Run `node x/y.mjs drift`.', 'Look in `src/`.', 'Set `process.exitCode`.', 'Change `src/*.ts`.']) {
    const list = gaps(root, 'tasks', task(plan))
    assert.equal(list.length, 1, `${plan} → ${JSON.stringify(list)}`)
    assert.match(list[0], /no file reference/)
  }
})

test('a token no file system would take is not a reference, and not a crash', (t) => {
  const list = gaps(project(t), 'tasks', task(`Change \`src/${'x'.repeat(5000)}.ts\`.`))
  assert.equal(list.length, 1)
  assert.match(list[0], /no file reference/)
})

test('a path that climbs out of the project does not count, although the file is there', (t) => {
  const root = project(t)
  assert.ok(fs.existsSync(path.join(root, '../other/a.ts')), 'the fixture must hold the file, or this proves nothing')
  const list = gaps(root, 'tasks', task('Change `../other/a.ts`.'))
  assert.equal(list.length, 1)
  assert.match(list[0], /no file reference/)
})

test('Verify and Points are each a gap when missing and when blank', (t) => {
  const root = project(t)
  const plan = 'Change `src/a.ts`.'
  for (const verify of ['', '## Verify\n\n  \n']) {
    const list = gaps(root, 'tasks', task(plan, verify))
    assert.equal(list.length, 1, JSON.stringify(list))
    assert.match(list[0], /## Verify/)
  }
  // The last section of a tracker body carries the tool's own footer, which is not a reason for a size.
  for (const points of ['', '## Points\n\n', `## Points\n\n<!-- bm:groomed-at ${'a'.repeat(40)} -->\n`]) {
    const list = gaps(root, 'tasks', task(plan, VERIFY, points))
    assert.equal(list.length, 1, JSON.stringify(list))
    assert.match(list[0], /## Points/)
  }
})
