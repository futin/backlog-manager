// The pure half of `backlog.mjs import` (task-50, spec §8) — every text transformation the migration makes, and nothing else.
//
// What this module is. `import` moves a files project's whole `backlog/` store onto GitHub issues: one issue per item file, the `## Outcome` lifted out to be
// the closing comment, a footer carrying what the tracker has no field for, an over-cap body cut at a heading, and — in a second pass — every `bug-7`-shaped
// cross-reference rewritten to the `#<n>` it became. The requests live in `backlog.mjs`; the strings live here.
//
// Why it is pure, in a file of its own. Each function below is decided by exactly where a character sits — which line the Outcome heading is on, which byte the
// cap falls in, which neighbour a `-` has — and a table of inputs and expected outputs is the only honest way to prove one. Mixed into the command it would be
// provable only through a fake API and a git fixture, which is the shape that makes people write two cases instead of twenty-five. It imports NOTHING from
// `backlog.mjs` (one direction, no cycle) and nothing from node at all: no filesystem, no network, no clock.
//
// Why `rewriteOldIds` excludes `/` and `-` neighbours. The footer's readable line and the truncation link both carry an item's FILENAME
// (`backlog/tasks/open/task-1-foo.md`), so a rewrite that did not look at its neighbours would turn this module's own output into nonsense on the second pass —
// `backlog/tasks/open/#4-foo.md` — and would turn `sub-task-1` into `sub-#4` and `idea-12-tracker-backed` into `#7-tracker-backed`. Those are the cases the
// lookbehind and lookahead exist for, and they are pinned in `import-lib.test.mjs`.

/**
 * The body cap, with named headroom under GitHub's own 65,536 characters.
 *
 * The headroom is for PASS 2, which edits bodies after they are created and can only make them longer: a `_From #<n>._` line prepended to the top, and every
 * rewrite that grows (`ref-9` → `#123` is two characters more). A body created at exactly GitHub's limit would therefore be un-patchable, and pass 2's failure
 * mode is the expensive one — the issues already exist.
 */
export const IMPORT_BODY_CAP = 65000

const OUTCOME_HEADING = /^## Outcome\s*$/
const ANY_HEADING = /^## /
// A backtick fence's info string can hold no backtick, which keeps a line starting with inline code (three backticks, text, three more) from opening one.
const FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/

// A list marker and the spaces after it: the match's length is the column the item's content starts at. Five spaces or more after a marker are one space and
// an indented code block, which is CommonMark's rule too.
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?: {1,4}(?! )| )/

// A number other than 1 cannot interrupt a paragraph, so right under one it is that paragraph's text and starts no item.
const NUMBER_PAST_ONE = /^ {0,3}(?!0*1[.)])\d/
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/
const QUOTE_OR_HEADING = /^ {0,3}(?:>|#{1,6}(?: |$))/
// Far past any real list. Without a limit one line of `- - - -` in an item's text would nest until the stack ran out.
const MAX_NESTING = 20

/** A line with each tab widened to the next multiple of four, which is how CommonMark measures an indent. */
const expandTabs = (line) => line.split('\t').reduce((out, part) => out.padEnd(out.length + 4 - (out.length % 4)) + part)

const newBlock = () => ({ fence: null, paragraph: false, item: 0, inner: null })

/**
 * Reads one line into `block`, and answers whether it stands outside every fence and list item. An item's own lines are read the same way into the block inside
 * it, for one reason: only an item that ends in an open paragraph is continued by unindented text.
 */
function readLine(block, line, depth = 0) {
  if (block.fence !== null) {
    const close = FENCE_CLOSE.exec(line)?.[1]
    if (close !== undefined && close[0] === block.fence[0] && close.length >= block.fence.length) block.fence = null
    return false
  }
  const blank = line.trim() === ''
  if (block.inner !== null && (blank || line.search(/\S/) >= block.item)) {
    readLine(block.inner, line.slice(block.item), depth + 1)
    return false
  }
  if (blank) {
    block.paragraph = false
    return false
  }
  const rule = RULE.test(line)
  const noItem = rule || depth === MAX_NESTING || (block.paragraph && NUMBER_PAST_ONE.test(line))
  const marker = noItem ? undefined : LIST_ITEM.exec(line)?.[0]
  const fence = FENCE_OPEN.exec(line)?.[1] ?? null
  const text = !rule && marker === undefined && fence === null && !QUOTE_OR_HEADING.test(line)
  let last = block
  while (last.inner !== null) last = last.inner
  // Text under an open paragraph goes on with it, at any indent and however deep in a list the paragraph is, so nothing ends.
  if (text && last.paragraph) return true
  block.fence = fence
  block.paragraph = text && !line.startsWith('    ')
  block.item = marker?.length ?? 0
  block.inner = null
  if (marker !== undefined) {
    block.inner = newBlock()
    readLine(block.inner, line.slice(marker.length), depth + 1)
  }
  return true
}

/**
 * The index of every `## ` line that is a heading, in order: the ones outside a code fence.
 *
 * Item text quotes the item format — a plan holding a template, an outcome holding a diff — so a `## ` line inside a fence is content (#1029). Only a fence at
 * the TOP LEVEL can hold one: a fence in a list item or a blockquote ends with its container, and a `## ` line at column 0 ends every container. So a fence in
 * a container is not followed at all. It only has to be kept from reading as a top-level one, or its closing line opens a fence that hides every later heading:
 *
 * - A top-level fence is CommonMark's: three or more backticks or tildes, indented three spaces at most, closed only by a bare line of the same character, at
 *   least as long. One that is never closed runs to the end of the text, as the tracker renders it.
 * - A list item runs from its marker line to the first non-blank line indented less than its content, and every line in it is skipped, nested items included.
 *   Its fence ends there too, so the closing line of a list fence whose text was not indented opens a top-level fence, as the tracker renders it.
 *   Text at column 0 does not end an item whose last line is an open paragraph: it continues that paragraph.
 *   A number other than 1 right under a paragraph starts no item: it is that paragraph's text, and a fence below it is a top-level one.
 * - A blockquote needs no rule: its lines start with `>`, so none of them reads as a fence.
 *
 * Not covered, because this is no Markdown parser: a marker alone on its line starts no item, and text that continues a blockquote, a table row or the
 * underline of a heading counts as a paragraph, so a number other than 1 right under one starts no item. An indented fence below then reads as top-level, which
 * matters only when it is never closed or holds a `## ` line. A raw HTML block is not followed either, so a fence line inside one opens a fence.
 *
 * The readers of an item's sections carry this rule too, with an indented heading allowed: `headingLines` in both `drift-lib.mjs` files, in `tick-lib.mjs` and
 * in `server/src/items/parse.util.ts` (#1045). Exported for `test/guards/item-reader-twin.test.ts`, which runs them all: a change to one is a change to all.
 */
export function headingLines(lines) {
  const top = newBlock()
  // An issue body can hold CRLF, and `---\r` is a rule all the same: read as text it would keep a list open and hide the fence below it.
  return lines.flatMap((raw, i) => (readLine(top, expandTabs(raw.replace(/\r$/, ''))) && ANY_HEADING.test(raw) ? [i] : []))
}

/**
 * Lift the `## Outcome` section out of an item body.
 *
 * Returns `{ rest, outcome }`: `rest` is the body without that section, `outcome` is the section's text with its heading removed and trimmed. The section runs
 * from its heading to the next `## ` line or the end of the text, which is the same "level two, exactly" rule `deriveGroomed` reads a `## Cause` with — a
 * `### Outcome` is somebody's sub-heading and is left where it is.
 *
 * The LAST such heading wins, and one inside a code fence is no heading: execute appends the section at the end, so an earlier one is an older attempt's or a
 * quote, and `import` posts whatever this answers as the closing comment before it deletes the file.
 *
 * Only `done/` items are split (the caller decides that): an open item has no outcome, and an `out-of-scope/` one is closed by `create` with no comment at all.
 */
export function splitOutcome(body) {
  const lines = body.split('\n')
  const headings = headingLines(lines)
  const last = headings.findLastIndex((i) => OUTCOME_HEADING.test(lines[i]))
  if (last === -1) return { rest: body, outcome: '' }
  const start = headings[last]
  const end = headings[last + 1] ?? lines.length

  const outcome = lines.slice(start + 1, end).join('\n').trim()
  const before = lines.slice(0, start)
  const after = lines.slice(end)
  // At most one blank line where the section was. The heading is usually preceded by a blank line AND followed by one, so a naive splice leaves two — visible
  // in the issue as a gap nobody wrote.
  while (before.length >= 2 && before[before.length - 1] === '' && before[before.length - 2] === '') before.pop()
  return { rest: [...before, ...after].join('\n'), outcome }
}

/**
 * The two-line footer every imported issue ends with.
 *
 * Line one is an HTML comment and is the IDEMPOTENCY KEY: a re-run lists the repo's issues, reads `from=<id>` out of it and skips those items (§8.6). Line two
 * is the same fact for a human scrolling the issue. They are two different things on purpose — the id is read only from the comment, so an issue whose body
 * merely mentions an old id is never mistaken for an imported one. `parseImportFooter` still wants BOTH lines, in this order and last in the body, so
 * rewording either one breaks the resume of every import already part way through.
 *
 * `tags=` carries what the tracker has no field for: the label set is a closed seventeen (`server/src/tracker/labels.ts`), so free-text `tags:` become no label at
 * all, and the key is omitted entirely rather than written empty when an item has none.
 */
export function renderImportFooter({ id, created, tags, relPath }) {
  const parts = [`from=${id}`, `created=${created}`]
  if (Array.isArray(tags) && tags.length > 0) parts.push(`tags=${tags.join(',')}`)
  return `<!-- bm:imported ${parts.join(' ')} -->\n_Imported from backlog/${relPath}_`
}

const FOOTER_MARKER = /^<!-- bm:imported from=(\S+) (?:.* )?-->[ \t]*$/
const FOOTER_READABLE = /^_Imported from backlog\/.+_[ \t]*$/
// `drift-lib.mjs` writes this line and has its own pattern for it; repeated here because that module spawns git and this one imports nothing.
const GROOMED_AT_LINE = /^<!-- bm:groomed-at [0-9a-f]{7,64} -->[ \t]*$/

/**
 * The old id out of the footer a body ENDS with, or `null`.
 *
 * Only the end counts: the marker line and its readable line have to be the last two lines, which is where `renderImportFooter`'s output always goes. A marker
 * anywhere else is somebody quoting the format — the item that specified this command does, and read from the top it resolved to `<id>`, so every resume
 * re-created that item as a fresh issue. It can also be a real footer that text was added below; `strayImportMarkers` is how the caller notices. Where the
 * footer sits says nothing about who wrote it: the caller checks the author (#870).
 *
 * Two things can happen to an issue between the stopped import and the resume, and neither may hide its footer: a groom puts a `bm:groomed-at` line below it,
 * and an edit in the browser saves the body with CRLF.
 */
export function parseImportFooter(body) {
  const lines = (typeof body === 'string' ? body : '').split(/\r?\n/)
  const dropBlank = () => {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  }
  dropBlank()
  if (lines.length > 0 && GROOMED_AT_LINE.test(lines[lines.length - 1])) {
    lines.pop()
    dropBlank()
  }
  if (lines.length < 2 || !FOOTER_READABLE.test(lines[lines.length - 1])) return null
  return FOOTER_MARKER.exec(lines[lines.length - 2])?.[1] ?? null
}

/**
 * Every old id a marker line names, wherever that line sits, for a body `parseImportFooter` answered `null` for.
 *
 * Never evidence of an import, only a reason to ask: text added below the footer of an issue an import created hides it from `parseImportFooter`, and from here
 * that issue looks the same as one quoting a footer. The marker has to be a line of its own, which leaves out a mention inside a sentence. Its readable line is
 * not required, because an edit that removed it hides the footer just as well.
 */
export function strayImportMarkers(body) {
  const lines = (typeof body === 'string' ? body : '').split(/\r?\n/)
  return [...new Set(lines.map((line) => FOOTER_MARKER.exec(line)?.[1]).filter((id) => id !== undefined))]
}

/** The SHA-pinned blob link §6.6 uses, which is what makes "HEAD is on an `origin/*` ref" a precondition of the whole command. */
export function blobLink(repo, sha, relPath) {
  return `https://github.com/${repo}/blob/${sha}/backlog/${relPath}`
}

/**
 * Cut a body to `cap`, at a `## ` boundary, and say whether it was cut.
 *
 * Whole sections from the top, never a character count: a body stopping mid-sentence reads as corruption, while a body that ends after its last whole section
 * and says so reads as what it is. A `## ` line inside a code fence is no boundary (`headingLines`), so a fence is kept whole or dropped
 * whole. The trailer links the full text at HEAD, so nothing is lost — the repository keeps the file in its own history.
 *
 * The preamble (everything before the first `## `) is segment zero and is kept or dropped like any other. A preamble that alone exceeds `cap` yields the
 * trailer ALONE, without its leading blank lines: there is nothing for them to separate it from.
 */
export function fitBody(text, cap, link) {
  if (text.length <= cap) return { text, truncated: false }

  const trailer = `\n\n_Truncated. Full text: ${link}_`
  const lines = text.split('\n')
  const starts = [...new Set([0, ...headingLines(lines)])]
  const segments = starts.map((start, i) => lines.slice(start, starts[i + 1]).join('\n'))

  let kept = ''
  for (const segment of segments) {
    const candidate = kept === '' ? segment : `${kept}\n${segment}`
    if (candidate.length + trailer.length > cap) break
    kept = candidate
  }

  return { text: kept === '' ? trailer.trimStart() : kept + trailer, truncated: true }
}

// The five id shapes an item file can cite, word-bounded on both sides. `oos` is the fifth (#270): out-of-scope's own id space, minted only for an item
// captured already rejected, and imported — and mapped by pass 1 — like any other, so a citation of it is a cross-link pass 2 must resolve too. Leaving
// it out left every `oos-N` reference pointing at a file the import itself deletes.
//
// `-` and `/` are excluded as left neighbours and `-` as a right one because a filename and a slug both carry an id in the middle of them; see this file's
// header comment for the three cases that proves.
//
// `=` is excluded as a left neighbour for the footer marker: `from=task-1` is the idempotency key a resume reads, and rewritten to `from=#4` it keys nothing —
// every issue pass 2 had already patched was invisible to the next resume, which created each of them again.
const OLD_ID = /(?<![\w/=-])(bug|task|idea|ref|oos)-(\d+)(?![\w-])/g

/** Rewrite every old id the map knows to `#<n>`; leave every other match — an unknown id, a different casing — exactly as it was. */
export function rewriteOldIds(text, map) {
  return text.replace(OLD_ID, (match) => (map.has(match) ? `#${map.get(match)}` : match))
}

// Open first, because the open queue is what a reader scrolls; then done, then out-of-scope. Issue numbers are handed out in call order, so this ordering is
// the one thing `import` can do to make the numbers a human sees line up with the board.
const STATUS_RANK = { open: 0, done: 1, 'out-of-scope': 2 }
const SECTION_RANK = ['bugs', 'ideas', 'tasks', 'refactors']

const idNumber = (id) => {
  const match = /-(\d+)$/.exec(id)
  return match === null ? 0 : Number(match[1])
}

/**
 * Pass 1's order: status rank, then `created` ascending, then section, then numeric id.
 *
 * `created` is compared as a STRING because the frontmatter value is `YYYY-MM-DD`, which sorts correctly that way and needs no clock; a malformed one sorts
 * where its characters put it rather than throwing, since the import has already read the file and a date nobody can parse is not a reason to refuse the
 * migration. The last two keys exist only to make the order TOTAL: two items captured the same day would otherwise land in directory-read order, which differs
 * between machines and would make this function untestable.
 */
export function importOrder(items) {
  return [...items].sort((a, b) => {
    const status = (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3)
    if (status !== 0) return status
    const created = String(a.created ?? '').localeCompare(String(b.created ?? ''))
    if (created !== 0) return created
    const section = (SECTION_RANK.indexOf(a.section) + 1 || 9) - (SECTION_RANK.indexOf(b.section) + 1 || 9)
    if (section !== 0) return section
    return idNumber(a.id) - idNumber(b.id)
  })
}

export const COUNTER_KEYS = [
  ['groom-elapsed', 'groomElapsed'],
  ['execute-elapsed', 'executeElapsed'],
  ['groom-tokens', 'groomTokens'],
  ['execute-tokens', 'executeTokens'],
]

/**
 * The four permanent counters out of an item's frontmatter, or `null` when it has none.
 *
 * `null` is the load-bearing answer: counters ride a synthetic `claim`+`release` pair (decision §14.13), so an item without them must get no claim comment at
 * all — two extra writes and a stray assignee on every issue in the repo would be the alternative.
 *
 * A non-integer value THROWS rather than reading as zero. The caller wraps the message with the file's path: the counters are a permanent record of work
 * somebody did, and silently importing `abc` as `0` would erase it with nothing to say so.
 */
export function countersOf(data) {
  const counters = {}
  let any = false
  for (const [key, field] of COUNTER_KEYS) {
    const raw = data[key]
    if (raw === undefined || raw === '') {
      counters[field] = 0
      continue
    }
    if (!/^\d+$/.test(String(raw).trim())) throw new Error(`${key}: expected a non-negative integer, got ${JSON.stringify(String(raw))}`)
    const value = Number(String(raw).trim())
    counters[field] = value
    if (value !== 0) any = true
  }
  return any ? counters : null
}

/**
 * Every frontmatter key the store knows, and what `import` does with it: `carried` says where it goes, `dropped` why it is left behind.
 *
 * The import copies keys one by one and deletes the file at the end, so a key added to the store later used to vanish without a word — `plan-review` did, and
 * an unapproved plan became an issue every gate let through (#1023). `notCarriedOver` names a key that is not here, and a guard in `import-lib.test.mjs` reads
 * the keys out of the tools and the server's scan and fails on one this table is missing. An entry copies nothing by itself: a `carried` key still needs its
 * line in `backlog.mjs`.
 */
export const IMPORT_KEYS = {
  id: { carried: 'the import footer’s `from=`' },
  title: { carried: 'the issue title' },
  created: { carried: 'the import footer' },
  tags: { carried: 'the import footer' },
  from: { carried: 'a `_From #<n>._` line at the top of the body, written by pass 2' },
  kind: { carried: 'a label' },
  'runner-fix': { carried: 'a label' },
  'plan-review': { carried: 'a label' },
  points: { carried: 'a label, on a bug or a task; a value that is no score is left out' },
  'groomed-at': { carried: 'the `bm:groomed-at` line of a bug’s or a task’s body' },
  'groom-elapsed': { carried: 'the synthetic claim' },
  'execute-elapsed': { carried: 'the synthetic claim' },
  'groom-tokens': { carried: 'the synthetic claim' },
  'execute-tokens': { carried: 'the synthetic claim' },
  updated: { dropped: 'the time of the last start or stop; an issue has its own' },
  started: { dropped: 'an open item that has one is refused, and on a closed item it is history' },
  phase: { dropped: 'means nothing without `started`' },
  'promoted-to': { dropped: 'the task it names carries the link, as its own `from`' },
  rejected: { dropped: 'the issue is closed as not planned, which says it' },
}

/**
 * The presence rule `runner-fix:` and `plan-review:` are read by: any value but `false` marks the item, trimmed and case-insensitive, a bare key included.
 * Twins: `isMarked` in skills/backlog-tick/tools/tick-lib.mjs, which says why only `false` opts out, and `parseItemForGate` in orchestrate.mjs.
 */
export function isMarked(value) {
  return value !== undefined && value.trim().toLowerCase() !== 'false'
}

/**
 * The commit a `groomed-at:` names, or `null` when its value is no commit hash. Lower-cased, because the `bm:groomed-at` line it becomes is only ever matched
 * in lower case, while git reads either.
 */
export function groomedAtSha(data) {
  const sha = (data['groomed-at'] ?? '').trim().toLowerCase()
  return /^[0-9a-f]{7,64}$/.test(sha) ? sha : null
}

/**
 * The keys of one item that the import loses and nobody decided it should: those `IMPORT_KEYS` does not name, and a `groomed-at` that is no commit hash.
 *
 * `anchored` is whether the item is a bug or a task. Nothing else has a plan to drift, so nothing else loses anything with that key.
 */
export function notCarriedOver(data, anchored) {
  return Object.keys(data).filter((key) => !Object.hasOwn(IMPORT_KEYS, key) || (key === 'groomed-at' && anchored && groomedAtSha(data) === null))
}
