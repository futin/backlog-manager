// Task 1 of task-50 (tracker phase 5): the table cases for `import-lib.mjs`, the pure half of `backlog.mjs import`.
//
// Every export here is a text transformation with no filesystem and no network, which is why it is a module of its own and why these cases are a table: a
// truncation rule, an id-rewrite boundary and an outcome split are all decided by exactly where a character sits, and the only honest way to pin one is to
// state the input and the expected output side by side. The CLI cases in `backlog.test.mjs` prove the requests; these prove the strings inside them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import {
  IMPORT_BODY_CAP,
  splitOutcome,
  renderImportFooter,
  parseImportFooter,
  strayImportMarkers,
  blobLink,
  fitBody,
  rewriteOldIds,
  importOrder,
  countersOf,
  COUNTER_KEYS,
  IMPORT_KEYS,
  isMarked,
  groomedAtSha,
  notCarriedOver,
} from './import-lib.mjs'

// --- splitOutcome ------------------------------------------------------------
// The Outcome leaves the body because on a tracker the outcome is the CLOSING COMMENT (spec §8.3 step 1), so an imported done item reads like a natively
// closed one rather than one carrying its own epitaph in the description.

test('splitOutcome lifts a middle ## Outcome section out of the body', () => {
  const { rest, outcome } = splitOutcome('# T\n\n## Plan\nx\n\n## Outcome\nShipped.\n\n## Notes\ny\n')
  assert.equal(rest, '# T\n\n## Plan\nx\n\n## Notes\ny\n')
  assert.equal(outcome, 'Shipped.')
})

test('splitOutcome handles an Outcome that is the last section', () => {
  const { rest, outcome } = splitOutcome('## Plan\nx\n\n## Outcome\nDone\nand more\n')
  assert.equal(outcome, 'Done\nand more')
  assert.equal(rest, '## Plan\nx\n')
})

test('splitOutcome leaves a body with no Outcome heading identical', () => {
  const body = '## Plan\nx\n\nsome prose about task-1\n'
  const { rest, outcome } = splitOutcome(body)
  assert.equal(rest, body)
  assert.equal(outcome, '')
})

test('splitOutcome reads an empty Outcome section as an empty outcome', () => {
  const { rest, outcome } = splitOutcome('## Outcome\n\n')
  assert.equal(outcome, '')
  assert.equal(rest, '')
})

test('splitOutcome ignores a level-three ### Outcome', () => {
  const body = '## Plan\nx\n\n### Outcome\nnot the heading\n'
  const { rest, outcome } = splitOutcome(body)
  assert.equal(rest, body)
  assert.equal(outcome, '')
})

// #1029: item text quotes the format it is written in, so a plan can hold a fenced `## Outcome` template. Read as the heading, the template was posted as the
// closing comment and the body kept an unclosed fence plus the real Outcome.

test('splitOutcome skips a fenced ## Outcome and lifts the real one', () => {
  const fence = '```\n## Outcome\ntemplate\n```'
  const { rest, outcome } = splitOutcome(`## Plan\n${fence}\n\n## Outcome\nreal\n`)
  assert.equal(outcome, 'real')
  assert.equal(rest, `## Plan\n${fence}\n`)
})

test('splitOutcome takes the last of two unfenced ## Outcome headings', () => {
  const { rest, outcome } = splitOutcome('## Outcome\nfirst try\n\n## Outcome\nsecond try\n')
  assert.equal(outcome, 'second try')
  assert.equal(rest, '## Outcome\nfirst try\n')
})

test('splitOutcome leaves a body whose only ## Outcome is fenced identical', () => {
  const body = '## Plan\n```md\n## Outcome\ntemplate\n```\nafter\n'
  assert.deepEqual(splitOutcome(body), { rest: body, outcome: '' })
})

test('splitOutcome does not end the Outcome at a ## line inside a fence', () => {
  const { rest, outcome } = splitOutcome('## Outcome\n```\n## not a heading\n```\ntail\n\n## Notes\ny\n')
  assert.equal(outcome, '```\n## not a heading\n```\ntail')
  assert.equal(rest, '## Notes\ny\n')
})

test('splitOutcome reads a tilde fence, and closes a fence only on its own character at its own length', () => {
  for (const [open, inner, close] of [
    ['~~~ md', 'x', '~~~'],
    ['~~~', '```', '~~~'],
    ['````', '```', '````'],
    ['   ```js', '~~~', '  `````'],
    ['```', '``` not a close', '```'],
  ]) {
    // The fenced template comes AFTER the real heading, so the last-heading rule alone would pick it.
    const notes = `## Notes\n${open}\n${inner}\n## Outcome\ntemplate\n${close}\n`
    const { rest, outcome } = splitOutcome(`## Outcome\nreal\n\n${notes}`)
    assert.equal(outcome, 'real', open)
    assert.equal(rest, notes, open)
  }
})

test('splitOutcome does not read inline code or a four-space indent as an opening fence', () => {
  for (const line of ['```inline``` code', '    ```']) {
    assert.equal(splitOutcome(`## Plan\n${line}\n\n## Outcome\nreal\n`).outcome, 'real', line)
  }
})

// A fence in a list item or a blockquote ends with its container, and a `## ` line at column 0 ends every container, so none of these may hide the Outcome.
// The rows that went wrong had one cause: a fence line indented one to three spaces, to its item's content, was read as a top-level opening.
for (const [shape, plan] of [
  ['a fence on a bullet line', '- ```sh\n  pnpm test\n  ```'],
  ['a fence on a * line, blank line inside', '* ~~~\n  a\n\n  b\n  ~~~'],
  ['a fence on a + line', '+ ```\n  a\n  ```'],
  ['a fence on a 1. line', '1. ```sh\n   pnpm test\n   ```'],
  ['a fence on a 1) line', '1) ```sh\n   pnpm test\n   ```'],
  ['a fence on a 10. line, closed at four spaces', '10. ```sh\n    pnpm test\n    ```'],
  ['a list fence with a shorter fence inside', '- ````md\n  ```\n  ````'],
  ['tab-indented text in a list fence', '- ```make\n\tcc x.c\n  ```'],
  ['a tab after the marker', '-\t```sh\n\tpnpm test\n\t```'],
  ['a fence on its own line in an item', '- run:\n\n  ```sh\n  pnpm test\n  ```'],
  ['a fence on its own line at four spaces', '10. run:\n\n    ```sh\n    pnpm test\n    ```'],
  ['a fence in a nested item', '- a\n  - ```sh\n    pnpm test\n    ```\n- b'],
  ['a fence on its own line in a nested item', '1. a\n   - b\n     ```sh\n     pnpm test\n     ```'],
  ['a fence in a blockquote', '> ```sh\n> pnpm test\n> ```'],
  ['a fence in a blockquote in an item', '- > ```sh\n  > pnpm test\n  > ```'],
  ['a list fence never closed', '- ```sh\n  pnpm test'],
  ['an own-line list fence never closed', '- run:\n  ```sh\n  pnpm test'],
  ['a list fence never closed, in an item that starts with indented code', '-     code\n\n  ```sh\n  pnpm test'],
  ['a blockquote fence never closed', '> ```sh\n> pnpm test'],
]) {
  test(`splitOutcome finds the Outcome after ${shape}`, () => {
    const { rest, outcome } = splitOutcome(`## Plan\n\n${plan}\n\n## Outcome\nreal\n`)
    assert.equal(outcome, 'real')
    assert.equal(rest, `## Plan\n\n${plan}\n`)
  })
}

test('splitOutcome still skips a top-level fence that follows a list', () => {
  // The first item's fence is never closed; the paragraph ends the item, so the template's fence is a top-level one, indented or not.
  for (const fence of ['```', '  ```']) {
    const notes = `## Notes\n- \`\`\`sh\n  pnpm test\n\ntext\n\n${fence}\n- x\n## Outcome\ntemplate\n${fence}\n`
    assert.deepEqual(splitOutcome(`## Outcome\nreal\n\n${notes}`), { rest: notes, outcome: 'real' }, fence)
  }
})

test('splitOutcome reads a top-level fence that is never closed as running to the end', () => {
  const body = '## Plan\n```sh\npnpm test\n\n## Outcome\nreal\n'
  assert.deepEqual(splitOutcome(body), { rest: body, outcome: '' })
})

// --- renderImportFooter / parseImportFooter ----------------------------------
// Two lines doing two different jobs: the HTML comment is the idempotency key a resume reads (§8.6) and the readable line is for a human scrolling the issue.
// Keeping them separate is what lets the parser match only the marker, so a body that merely mentions an old id is never mistaken for an imported one.

test('renderImportFooter renders the marker comment and the readable line', () => {
  assert.equal(
    renderImportFooter({ id: 'task-1', created: '2026-08-30', tags: ['a', 'b'], relPath: 'tasks/open/task-1-foo.md' }),
    '<!-- bm:imported from=task-1 created=2026-08-30 tags=a,b -->\n_Imported from backlog/tasks/open/task-1-foo.md_',
  )
})

test('renderImportFooter omits the tags key entirely when there are no tags', () => {
  const footer = renderImportFooter({ id: 'bug-2', created: '2026-01-01', tags: [], relPath: 'bugs/open/bug-2-two.md' })
  assert.ok(!footer.includes('tags='), footer)
  assert.equal(footer, '<!-- bm:imported from=bug-2 created=2026-01-01 -->\n_Imported from backlog/bugs/open/bug-2-two.md_')
})

test('parseImportFooter needs the marker, and the readable line alone is no footer', () => {
  const footer = renderImportFooter({ id: 'task-1', created: '2026-08-30', tags: ['a', 'b'], relPath: 'tasks/open/task-1-foo.md' })
  assert.equal(parseImportFooter(footer), 'task-1')
  assert.equal(parseImportFooter('_Imported from backlog/tasks/open/task-1-foo.md_'), null)
  assert.equal(parseImportFooter(''), null)
})

test('parseImportFooter answers the marker id, not the first old id the body mentions', () => {
  const footer = renderImportFooter({ id: 'task-1', created: '2026-08-30', tags: [], relPath: 'tasks/open/task-1-foo.md' })
  assert.equal(parseImportFooter(`## Plan\n\nBlocked on bug-3.\n\n${footer}`), 'task-1')
})

// This repo's own task-50 is the plan for `import`, and its body quotes the marker it specifies — `<!-- bm:imported from=<id> … -->` — well above its real
// footer. Read from the top, that quote won: every resume mapped `<id>` instead of `task-50`, missed the issue it had already made, and created task-50 again.
test('parseImportFooter answers the footer at the end, so a body quoting the footer format is not mistaken for it', () => {
  const footer = renderImportFooter({ id: 'task-50', created: '2026-09-20', tags: [], relPath: 'tasks/done/task-50-import.md' })
  const body = `## Plan\n\n6. **Resume**: rebuild the map from \`<!-- bm:imported from=<id> … -->\` footers.\n\n${footer}`
  assert.equal(parseImportFooter(body), 'task-50')
})

// #870: anyone can write a marker into an issue on a public repository, so one counts only where `renderImportFooter` puts it — the body's last two lines.
const FOOTER = renderImportFooter({ id: 'task-7', created: '2026-08-30', tags: ['a b', 'c'], relPath: 'tasks/open/task-7-foo.md' })

test('parseImportFooter answers null for a quoted footer with text after it', () => {
  assert.equal(parseImportFooter(`Look:\n\n${FOOTER}\n\nis what the import writes.`), null)
})

test('parseImportFooter answers null for a marker without its readable line, or not on a line of its own', () => {
  const [marker, readable] = FOOTER.split('\n')
  assert.equal(parseImportFooter(`x\n\n${marker}`), null)
  assert.equal(parseImportFooter(`x\n\n${marker}\n\n${readable}`), null)
  assert.equal(parseImportFooter(`x\n\n${readable}\n${marker}`), null)
  assert.equal(parseImportFooter(`x\n\n> ${marker}\n${readable}`), null)
  assert.equal(parseImportFooter(`x\n\n${marker}\n${readable} and more`), null)
})

test('parseImportFooter reads a groomed footer: a bm:groomed-at line and blank lines after it are dropped first', () => {
  assert.equal(parseImportFooter(`x\n\n${FOOTER}\n\n<!-- bm:groomed-at 73311ec1ffee934e4942bc8fbf51dc3acedbda46 -->\n`), 'task-7')
  assert.equal(parseImportFooter(`x\n\n${FOOTER}\n \n\n`), 'task-7')
})

test('parseImportFooter reads a footer with CRLF line endings, groomed or not', () => {
  const crlf = (text) => text.replaceAll('\n', '\r\n')
  assert.equal(parseImportFooter(crlf(`x\n\n${FOOTER}\n`)), 'task-7')
  assert.equal(parseImportFooter(crlf(`x\n\n${FOOTER}\n\n<!-- bm:groomed-at 73311ec1ffee -->\n`)), 'task-7')
})

test('strayImportMarkers names every marker line once, wherever it sits, and no marker inside a sentence', () => {
  const [marker, readable] = FOOTER.split('\n')
  assert.deepEqual(strayImportMarkers(`x\n\n${FOOTER}\n\na note`), ['task-7'])
  assert.deepEqual(strayImportMarkers(`x\r\n${marker}\r\na note\r\n${marker}`), ['task-7'])
  assert.deepEqual(strayImportMarkers(`${marker}\n${marker.replace('task-7', 'bug-2')}`), ['task-7', 'bug-2'])
  assert.deepEqual(strayImportMarkers(`see \`${marker}\`\n${readable}`), [])
  assert.deepEqual(strayImportMarkers(undefined), [])
})

// --- blobLink / fitBody ------------------------------------------------------
// GitHub caps a body at 65,536 characters and the survey found a real item over it (guide-manager task-1, 69,883 bytes). The cut is at a `## ` boundary so
// what survives is whole sections rather than a sentence stopping mid-word, and the trailer links the file at HEAD — which is what makes "HEAD is on an
// origin/* ref" a precondition (§8.1).

const LINK = 'https://github.com/futin/x/blob/abc123/backlog/tasks/open/task-1-foo.md'

test('blobLink pins the file under backlog/ at a sha', () => {
  assert.equal(blobLink('futin/x', 'abc123', 'tasks/open/task-1-foo.md'), LINK)
})

test('fitBody leaves a text of exactly cap unchanged', () => {
  const text = 'x'.repeat(500)
  const fitted = fitBody(text, 500, LINK)
  assert.equal(fitted.text, text)
  assert.equal(fitted.truncated, false)
})

test('fitBody keeps whole ## sections from the top and appends the trailer', () => {
  // 400 characters each, heading line included, so two of them plus the trailer fit under 900 and three do not.
  const section = (heading) => `## ${heading}\n` + heading.toLowerCase().repeat(395)
  const a = section('A')
  const b = section('B')
  const c = section('C')
  assert.equal(a.length, 400)
  const fitted = fitBody([a, b, c].join('\n'), 900, LINK)
  assert.equal(fitted.truncated, true)
  assert.ok(fitted.text.includes('## A'), fitted.text)
  assert.ok(fitted.text.includes('## B'), fitted.text)
  assert.ok(!fitted.text.includes('## C'), 'the third section must not survive')
  assert.ok(!fitted.text.includes('ccc'), 'the third section’s text must not survive')
  assert.equal(fitted.text.endsWith(`_Truncated. Full text: ${LINK}_`), true)
  assert.ok(fitted.text.length <= 900, `${fitted.text.length} > 900`)
})

test('fitBody answers the trailer alone when the preamble itself is over cap', () => {
  const fitted = fitBody('p'.repeat(1000), 500, LINK)
  assert.equal(fitted.truncated, true)
  assert.ok(fitted.text.startsWith('_Truncated. Full text:'), fitted.text)
  assert.equal(fitted.text, `_Truncated. Full text: ${LINK}_`)
})

test('fitBody keeps a fence whole or drops it whole when the cap falls inside a fenced ## line', () => {
  const a = `## A\n${'a'.repeat(300)}`
  const b = `## B\n\`\`\`\n${'b'.repeat(200)}\n## fenced\n${'c'.repeat(200)}\n\`\`\``
  const d = `## D\n${'d'.repeat(600)}`
  // Room for A and the top of B, up to the fenced line: B goes as one piece.
  const dropped = fitBody([a, b, d].join('\n'), 700, LINK)
  assert.equal(dropped.text, `${a}\n\n_Truncated. Full text: ${LINK}_`)
  // Room for A and all of B, and the fence is still closed.
  const kept = fitBody([a, b, d].join('\n'), 1000, LINK)
  assert.equal(kept.text, `${a}\n${b}\n\n_Truncated. Full text: ${LINK}_`)
})

test('fitBody still cuts at the headings after a fence in a list item', () => {
  const b = `## B\n${'b'.repeat(300)}`
  const c = `## C\n${'c'.repeat(900)}`
  for (const plan of ['- ```sh\n  pnpm test\n  ```', '10. ```sh\n    pnpm test\n    ```', '- run:\n  ```sh\n  pnpm test']) {
    const a = `## A\n${plan}\n`
    assert.equal(fitBody([a, b, c].join('\n'), 700, LINK).text, `${a}\n${b}\n\n_Truncated. Full text: ${LINK}_`, plan)
  }
})

test('fitBody cuts a 70,000-character body to under IMPORT_BODY_CAP', () => {
  const fitted = fitBody('z'.repeat(70000), IMPORT_BODY_CAP, LINK)
  assert.equal(fitted.truncated, true)
  assert.ok(fitted.text.length <= IMPORT_BODY_CAP, `${fitted.text.length} > ${IMPORT_BODY_CAP}`)
})

// --- rewriteOldIds -----------------------------------------------------------
// Pass 2's whole job (§8.4). The lookbehind and lookahead are the load-bearing part: without them the readable footer line and the truncation link — both of
// which carry an item's FILENAME — would be rewritten into nonsense, and `sub-task-1` would become `sub-#4`.

const MAP = new Map([['task-1', 4], ['idea-12', 7]])

test('rewriteOldIds replaces a known id wherever it stands alone', () => {
  assert.equal(rewriteOldIds('see task-1 and (task-1).', MAP), 'see #4 and (#4).')
})

test('rewriteOldIds keeps the punctuation around an id', () => {
  assert.equal(rewriteOldIds('task-1:', MAP), '#4:')
  assert.equal(rewriteOldIds('task-1,', MAP), '#4,')
  assert.equal(rewriteOldIds('`task-1`', MAP), '`#4`')
})

test('rewriteOldIds leaves an id inside a longer word, a slug or a path alone', () => {
  assert.equal(rewriteOldIds('sub-task-1', MAP), 'sub-task-1')
  assert.equal(rewriteOldIds('idea-12-tracker-backed', MAP), 'idea-12-tracker-backed')
  assert.equal(rewriteOldIds('backlog/tasks/open/task-1-foo.md', MAP), 'backlog/tasks/open/task-1-foo.md')
})

test('rewriteOldIds leaves an unknown id and a differently-cased one alone', () => {
  assert.equal(rewriteOldIds('task-99', MAP), 'task-99')
  assert.equal(rewriteOldIds('Task-1', MAP), 'Task-1')
})

test('rewriteOldIds rewrites inside a code fence too', () => {
  assert.equal(rewriteOldIds('```\ntask-1\n```', MAP), '```\n#4\n```')
})

test('rewriteOldIds rewrites every known id in one line', () => {
  assert.equal(rewriteOldIds('idea-12 → task-1', MAP), '#7 → #4')
})

// The footer's `from=<id>` is the idempotency key, and it carries a bare old id — word-bounded on both sides, exactly the shape pass 2 rewrites. Before `=`
// was excluded, pass 2 turned `from=task-1` into `from=#4`, so every issue it had already patched lost its key: the next resume recognised none of them and
// created all 72 again (this repo's own import, #146–#217).
// #270 row 10. A born-rejected item's id is `oos-N` — out-of-scope's own id space — and pass 1 maps it like any other (`oos-5 → #7`), but the pattern only
// knew the four open-able prefixes, so every `see oos-5` in another body survived the import as a dead link to a file the import had just deleted.
test('rewriteOldIds rewrites a born-rejected oos- id, with the same neighbour rules as the other prefixes', () => {
  const map = new Map([...MAP, ['oos-5', 9]])
  assert.equal(rewriteOldIds('declined as oos-5.', map), 'declined as #9.')
  assert.equal(rewriteOldIds('backlog/out-of-scope/oos-5-five.md', map), 'backlog/out-of-scope/oos-5-five.md')
  assert.equal(rewriteOldIds('<!-- bm:imported from=oos-5 -->', map), '<!-- bm:imported from=oos-5 -->')
  assert.equal(rewriteOldIds('oos-6', map), 'oos-6')
})

test('rewriteOldIds leaves the footer marker alone, so a patched issue is still recognised on resume', () => {
  const footer = renderImportFooter({ id: 'task-1', created: '2026-08-30', tags: [], relPath: 'tasks/open/task-1-foo.md' })
  const patched = rewriteOldIds(`Blocked on idea-12.\n\n${footer}`, MAP)
  assert.equal(patched, `Blocked on #7.\n\n${footer}`)
  assert.equal(parseImportFooter(patched), 'task-1')
})

// --- importOrder -------------------------------------------------------------
// Open items first, in `created` order, so the issue numbers a reader sees most — the open queue — run in the same order the board does. Status rank beats
// `created` because an open item is the one somebody may be about to work.

const item = (id, section, status, created) => ({ id, section, status, created })

test('importOrder ranks status above created', () => {
  const ordered = importOrder([
    item('bug-1', 'bugs', 'done', '2026-01-01'),
    item('task-2', 'tasks', 'open', '2026-03-01'),
    item('bug-3', 'bugs', 'open', '2026-02-01'),
    item('oos-4', 'out-of-scope', 'out-of-scope', '2025-01-01'),
  ])
  assert.deepEqual(ordered.map((it) => it.id), ['bug-3', 'task-2', 'bug-1', 'oos-4'])
})

test('importOrder breaks a created tie by section then by numeric id', () => {
  const ordered = importOrder([
    item('task-1', 'tasks', 'open', '2026-01-01'),
    item('bug-10', 'bugs', 'open', '2026-01-01'),
    item('bug-2', 'bugs', 'open', '2026-01-01'),
  ])
  assert.deepEqual(ordered.map((it) => it.id), ['bug-2', 'bug-10', 'task-1'])
})

// --- countersOf --------------------------------------------------------------
// The four permanent counters, which ride a synthetic released claim rather than a footer (decision §14.13). `null` for an item that has none is what keeps
// `import` from posting a claim comment on every issue it creates.

test('countersOf answers null when every counter is absent or zero', () => {
  assert.equal(countersOf({}), null)
  assert.equal(countersOf({ 'groom-elapsed': '0', 'execute-tokens': '0' }), null)
})

test('countersOf fills every key, absent ones as zero', () => {
  assert.deepEqual(countersOf({ 'execute-elapsed': '120', 'execute-tokens': '3400' }), {
    groomElapsed: 0,
    executeElapsed: 120,
    groomTokens: 0,
    executeTokens: 3400,
  })
})

test('countersOf throws naming the key when a counter is not an integer', () => {
  assert.throws(() => countersOf({ 'groom-elapsed': 'abc' }), /groom-elapsed/)
})

// --- the frontmatter keys (#1023) --------------------------------------------
// `import` copies keys one by one and then deletes the file, so a key nobody wired up was lost without a word: `plan-review` was, and with it the gate on an
// unapproved plan. The table names every key and what happens to it, and the guard below holds it to the keys the readers read.

test('isMarked reads a marker by presence, and only false opts out', () => {
  for (const value of ['true', 'yes', '', ' True ']) assert.equal(isMarked(value), true, JSON.stringify(value))
  for (const value of ['false', 'False', ' FALSE ', undefined]) assert.equal(isMarked(value), false, JSON.stringify(value))
})

test('groomedAtSha answers a commit hash of 7 to 64 characters, lower-cased, and null for anything else', () => {
  assert.equal(groomedAtSha({ 'groomed-at': 'a'.repeat(40) }), 'a'.repeat(40))
  assert.equal(groomedAtSha({ 'groomed-at': ' ABCDEF1 ' }), 'abcdef1')
  assert.equal(groomedAtSha({ 'groomed-at': 'a'.repeat(64) }), 'a'.repeat(64))
  for (const value of ['nonsense', '', 'abcdef', 'a'.repeat(65), 'abcdef1 -->']) assert.equal(groomedAtSha({ 'groomed-at': value }), null, value)
  assert.equal(groomedAtSha({}), null)
})

test('the import key table says for every key either how it is carried or why it is dropped', () => {
  for (const [key, entry] of Object.entries(IMPORT_KEYS)) {
    assert.deepEqual(Object.keys(entry).length, 1, `${key} must be carried or dropped, not both`)
    assert.match(entry.carried ?? entry.dropped ?? '', /\S/, `${key} has no reason`)
  }
  for (const key of ['updated', 'started', 'phase', 'promoted-to', 'rejected']) assert.ok(IMPORT_KEYS[key]?.dropped, `${key} is dropped on purpose`)
  for (const key of ['plan-review', 'groomed-at', ...COUNTER_KEYS.map(([name]) => name)]) assert.ok(IMPORT_KEYS[key]?.carried, `${key} is carried`)
})

test('notCarriedOver names the keys outside the import key table, and no key inside it', () => {
  const known = Object.fromEntries(Object.keys(IMPORT_KEYS).map((key) => [key, 'x']))
  assert.deepEqual(notCarriedOver({ ...known, 'groomed-at': 'abcdef1' }, true), [])
  assert.deepEqual(notCarriedOver({ id: 'task-1', owner: 'x', tags: [], 'due-by': '' }, true), ['owner', 'due-by'])
  assert.deepEqual(notCarriedOver({ constructor: 'x' }, true), ['constructor'], 'a name every object has is still not in the table')
})

test('notCarriedOver names a groomed-at that is no commit hash, but only where a plan has an anchor', () => {
  assert.deepEqual(notCarriedOver({ 'groomed-at': 'nonsense' }, true), ['groomed-at'])
  assert.deepEqual(notCarriedOver({ 'groomed-at': 'nonsense' }, false), [], 'an idea has no plan to drift, so nothing is lost')
})

// Each reader is found by the way it spells a key. `has` is a key that reader is known to read: a reader rewritten so that its pattern matches nothing would
// otherwise leave this guard passing over an empty list.
const KEY_READERS = [
  {
    file: './backlog.mjs',
    patterns: [
      /\bdata\.([a-z]+)\b/g,
      /\bdata\['([\w-]+)'\]/g,
      /'([\w-]+)' in (?:\w+\.)?data\b/g,
      /\bkey === '([\w-]+)'/g,
      /\.\.\.(?:data|kept), '?([\w-]+)'?:/g,
    ],
    has: ['started', 'updated', 'plan-review', 'runner-fix', 'groomed-at', 'execute-tokens', 'tags'],
  },
  {
    file: '../../backlog-orchestrate/tools/orchestrate.mjs',
    from: 'export function parseItemForGate(',
    patterns: [/\bkey === '([\w-]+)'/g],
    has: ['title', 'points', 'plan-review', 'runner-fix', 'groomed-at'],
  },
  {
    file: '../../backlog-tick/tools/tick.mjs',
    patterns: [/\bfields\.([a-z]+)\b/g, /\bfields\['([\w-]+)'\]/g],
    has: ['started', 'phase', 'points', 'plan-review', 'runner-fix'],
  },
  {
    file: '../../../server/src/items/scan.util.ts',
    patterns: [/\bfm\.fields\.([a-z]+)\b/g, /\bfm\.fields\['([\w-]+)'\]/g, /\bfm\.(tags)\b/g],
    has: ['id', 'kind', 'tags', 'points', 'plan-review', 'groom-elapsed'],
  },
]

// Read by a reader and rightly absent from the table, each with its reason.
const NOT_IMPORTED = { status: 'parseFrontmatter refuses a file that carries it, so no import ever sees one' }

test('guard: every frontmatter key a reader reads is in the import key table', () => {
  const missing = []
  for (const { file, from, patterns, has } of KEY_READERS) {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
    const start = from === undefined ? 0 : source.indexOf(from)
    assert.notEqual(start, -1, `${file} no longer has ${from}`)
    const text = from === undefined ? source : source.slice(start, source.indexOf('\n}\n', start))
    // Whole-line comments out: they cite keys and code that no longer exist.
    const code = text.replace(/^\s*\/\/.*$/gm, '')
    const keys = new Set(patterns.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[1])))
    for (const key of has) assert.ok(keys.has(key), `the guard no longer finds ${key} in ${file} — its patterns have to follow the reader`)
    for (const key of keys) if (!Object.hasOwn(IMPORT_KEYS, key) && !Object.hasOwn(NOT_IMPORTED, key)) missing.push(`${key} (${file})`)
  }
  assert.deepEqual(missing, [], 'say in IMPORT_KEYS what import does with each of these, and carry it if a reader acts on it')
})
