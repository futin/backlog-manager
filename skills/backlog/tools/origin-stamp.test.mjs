// Origin stamp (PR origin session): `originStamp` and `stampFromEnv`, the one-line HTML comment a skill writes into a PR body.
//
// Every case runs against BOTH copies of the module — this one and `skills/backlog-orchestrate/tools/origin-stamp.mjs` — and the first case asserts the two
// files are byte-identical, as `drift-lib.test.mjs` does: a skill's `tools/` never imports another's, so the copies are the price of that rule.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

import * as here from './origin-stamp.mjs'
import * as orchestrateCopy from '../../backlog-orchestrate/tools/origin-stamp.mjs'

const HERE_FILE = fileURLToPath(new URL('./origin-stamp.mjs', import.meta.url))
const COPY_FILE = fileURLToPath(new URL('../../backlog-orchestrate/tools/origin-stamp.mjs', import.meta.url))

const COPIES = [
  ['backlog', here],
  ['backlog-orchestrate', orchestrateCopy],
]

test('the two origin-stamp copies are byte-identical', () => {
  assert.equal(
    fs.readFileSync(COPY_FILE, 'utf8'),
    fs.readFileSync(HERE_FILE, 'utf8'),
    'edit skills/backlog/tools/origin-stamp.mjs, then copy it over the orchestrate copy',
  )
})

for (const [name, lib] of COPIES) {
  const { originStamp, stampFromEnv } = lib
  const P = '<!-- backlog-manager:origin'

  test(`${name}: full stamp`, () => {
    const items = [{ id: '109', session: 's9' }, { id: '112', session: 's12' }]
    assert.equal(originStamp({ session: 'a1b2', machine: 'linux', items }), `${P} session=a1b2 machine=linux item=109:s9 item=112:s12 -->`)
  })

  test(`${name}: no session is null`, () => {
    for (const session of [undefined, '', '  ']) assert.equal(originStamp({ session, machine: 'linux' }), null)
  })

  test(`${name}: an unusable machine is omitted`, () => {
    for (const machine of [undefined, '', 'andreja@mac.local', 'a b', 'a'.repeat(65)]) {
      assert.equal(originStamp({ session: 's1', machine }), `${P} session=s1 -->`, JSON.stringify(machine))
    }
  })

  test(`${name}: an item with a bad id or session is dropped`, () => {
    const items = [{ id: '1 2', session: 's' }, { id: '3', session: '' }, { id: '4', session: 's4' }]
    assert.equal(originStamp({ session: 's1', items }), `${P} session=s1 item=4:s4 -->`)
  })

  test(`${name}: a session id with a slash is null`, () => {
    assert.equal(originStamp({ session: 'a/b' }), null)
  })

  test(`${name}: originStamp trims`, () => {
    assert.equal(originStamp({ session: ' s1 ', machine: ' linux ' }), `${P} session=s1 machine=linux -->`)
  })

  test(`${name}: a 65-char item id is dropped, a 64-char one stays`, () => {
    const long = 'a'.repeat(65)
    const ok = 'a'.repeat(64)
    assert.equal(originStamp({ session: 's1', items: [{ id: long, session: 's' }, { id: ok, session: 's' }] }), `${P} session=s1 item=${ok}:s -->`)
  })

  test(`${name}: items are capped at 50 and a duplicate id keeps the first`, () => {
    const items = Array.from({ length: 52 }, (_, i) => ({ id: String(i === 1 ? 7 : i + 7), session: `s${i}` }))
    items[0] = { id: '7', session: 'first' }
    const line = originStamp({ session: 's1', items })
    assert.equal(line.match(/ item=/g).length, 50)
    assert.ok(line.includes(' item=7:first '))
    assert.ok(!line.includes('item=7:s1'))
  })

  test(`${name}: stampFromEnv`, () => {
    assert.equal(stampFromEnv({ CLAUDE_CODE_SESSION_ID: ' s1 ', BM_MACHINE_NAME: 'home' }), `${P} session=s1 machine=home -->`)
    assert.equal(stampFromEnv({}), null)
  })
}
