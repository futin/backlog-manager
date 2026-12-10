// The origin stamp a skill writes into the body of a PR it opens: one HTML comment, invisible when rendered, that names the Claude Code session that
// opened the PR (and, for an orchestrator run's one PR, the session of each item it carries) so the board can link the card back to it.
//
//   <!-- backlog-manager:origin session=<id> [machine=<name>] [item=<id>:<session>…] -->
//
// What it must never carry: a URL, or a `user@host` string. A PR body is public once the repo is, so the stamp holds only opaque ids and a short machine
// label (`BM_MACHINE_NAME`), and every value is checked against a strict grammar rather than escaped — a value that does not fit is dropped, never repaired.
// A missing or unusable session means no stamp at all (null): a half-stamp would link nowhere. A bad machine only costs the machine= key, and a bad item
// only costs that item.
//
// This file has TWO byte-identical copies, `skills/backlog/tools/` and `skills/backlog-orchestrate/tools/`, because a skill's `tools/` never imports
// another skill's; `origin-stamp.test.mjs` pins them equal. Edit the backlog copy and copy it over the other. Design:
// docs/superpowers/specs/2026-12-10-pr-origin-session-design.md.

const ITEM_ID = /^[A-Za-z0-9-]{1,64}$/
const SESSION_ID = /^[A-Za-z0-9-]{1,128}$/
// A label, not an address: the class excludes `@`, spaces, colons and slashes, so no `user@host` and no `host:port` or URL can match. Dots stay allowed for
// names like `home-mac.local`.
const MACHINE = /^[A-Za-z0-9._-]{1,64}$/
const MAX_ITEMS = 50

export function originStamp({ session, machine, items = [] } = {}) {
  const s = typeof session === 'string' ? session.trim() : ''
  if (!SESSION_ID.test(s)) return null
  const parts = [`session=${s}`]
  const m = typeof machine === 'string' ? machine.trim() : ''
  if (MACHINE.test(m)) parts.push(`machine=${m}`)
  const seen = new Set()
  for (const it of Array.isArray(items) ? items : []) {
    if (seen.size >= MAX_ITEMS) break
    if (!it || !ITEM_ID.test(it.id) || !SESSION_ID.test(it.session) || seen.has(it.id)) continue
    seen.add(it.id)
    parts.push(`item=${it.id}:${it.session}`)
  }
  return `<!-- backlog-manager:origin ${parts.join(' ')} -->`
}

export function stampFromEnv(env = process.env, items = []) {
  return originStamp({ session: env.CLAUDE_CODE_SESSION_ID, machine: env.BM_MACHINE_NAME, items })
}
