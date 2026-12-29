// What a groomed item's body lacks: the whole of `backlog.mjs plan-check`, in a module of its own so each rule is provable from a table of bodies. Tasks promoted
// in a batch had plans about a quarter as long as those promoted alone, and although the groom skill asks for full depth, nothing read the result back.
//
// It checks PRESENCE and never length, because a minimum length would only be padded. Nothing here writes, and nothing here starts git: the question is whether the
// file a plan names is there for the session that reads it, so the working tree is asked, not a commit.
//
// `deriveGroomed` arrives as a parameter. It lives in `backlog.mjs`, which imports this file, and "is the plan filled?" must have the one answer the board gives.

import fs from 'node:fs'
import path from 'node:path'

import { extractSection, pathTokens, planSection, stripGroomedAtFooter } from './drift-lib.mjs'

// Characters no single file's path holds in a plan: a space makes the token a command or a phrase, and the rest make it a pattern or a placeholder.
const NOT_ONE_FILE = /[\s*<>{}]/
// The longest name every file system this runs on accepts, so a backticked wall of text is not taken for a file somebody is about to create.
const NAME_LIMIT = 255

// `null` for a path that is not there and for one no file system would take (a token too long, or with a byte it refuses): both name no file, and the text of an
// item is not something to crash over.
function statOrNull(file) {
  try {
    return fs.statSync(file, { throwIfNoEntry: false }) ?? null
  } catch {
    return null
  }
}

/**
 * Whether one path token names a file a reader could open or is told to create: a file that exists, or a new one in a directory that exists. `pathTokens` tests
 * the shape alone, so a command line, a directory and a dotted name such as `process.exitCode` all reach this.
 *
 * A new file must be written with a directory. The project's own root always exists, so without that every dotted name would pass as a new file in the root and
 * the check would find a reference in nearly any text.
 */
function namesFile(projectRoot, token) {
  const file = path.resolve(projectRoot, token)
  const inside = path.relative(projectRoot, file)
  if (inside === '' || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return false
  const found = statOrNull(file)
  if (found !== null) return found.isFile()
  if (!token.includes('/') || NOT_ONE_FILE.test(token)) return false
  return NAME_LIMIT >= Buffer.byteLength(path.basename(file)) && statOrNull(path.dirname(file))?.isDirectory() === true
}

// An HTML comment draws as nothing on the board and on GitHub, so a section holding only one reads as empty to a person and is empty here.
const filled = (body, heading) => (extractSection(body, heading) ?? '').replace(/<!--[\s\S]*?-->/g, '').trim() !== ''

/**
 * One sentence per thing the item's body lacks, in reading order: the plan (a bug's cause and fix), a file reference, Verify, Points. `[]` means complete.
 *
 *   projectRoot  the working tree the plan's paths are looked up in
 *   section      `tasks` or `bugs`; the caller refuses every other section, which has no plan to check
 *   body         the item's body, a tracker footer included — it is stripped here, or it would count as a filled last section
 *   isGroomed    `deriveGroomed`: `(section, body) => boolean | null`
 *
 * Every gap is reported at once, never only the first, because the session that reads them fills them in one edit.
 */
export function planGaps({ projectRoot, section, body, isGroomed }) {
  const text = stripGroomedAtFooter(body)
  const isBug = section === 'bugs'
  const gaps = []
  if (isGroomed(section, text) !== true) {
    gaps.push(isBug ? '## Cause and ## Fix must both be filled, and neither may be a deferral such as "Not decided"' : '## Plan is missing or empty')
  }
  // A bug's cause is part of what grooming wrote, so a file named there counts as well.
  const cited = [planSection(text, section), isBug ? extractSection(text, 'Cause') : undefined].join('\n')
  if (!pathTokens(cited).some((token) => namesFile(projectRoot, token))) {
    gaps.push('no file reference: name in backticks at least one file that exists, or a new one in a directory that exists')
  }
  if (!filled(text, 'Verify')) gaps.push('## Verify is missing or empty')
  if (!filled(text, 'Points')) gaps.push('## Points is missing or empty: say in one line why the item is the size it is')
  return gaps
}
