import { POINTS, type Points, type Section } from '../../../shared/types';

/** Signals a malformed item file. The scanner catches exactly this type and
 *  reports the file instead of failing the whole index. */
export class ItemParseError extends Error {}

export interface Frontmatter {
  fields: Record<string, string>;
  tags: string[];
}

/**
 * TypeScript port of parseFrontmatter in skills/backlog/tools/backlog.mjs —
 * the same `key: value` line splitter, deliberately NOT a YAML parser. Kept
 * behaviour-identical so a file the tool wrote is always a file this can read:
 * tags is the one key that becomes a list (split on commas); a status: key is
 * rejected outright because the directory a file lives in is its status;
 * unknown keys (from:, promoted-to:, rejected:) are preserved as strings.
 *
 * `\r\n` is `\n` before anything is split (#910): a file saved with Windows line endings is a valid item, and the body comes back LF. The other readers of an
 * item file — that one, `parseItemForGate` and `itemFrontmatterHasKey` in orchestrate.mjs, `readFrontmatter` in tick-lib.mjs — do the same, and
 * `test/guards/item-reader-twin.test.ts` runs all five over one table: a change to one is a change to all.
 */
export function parseFrontmatter(text: string): { fm: Frontmatter; body: string } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') {
    throw new ItemParseError('frontmatter must start with a --- line');
  }

  const fields: Record<string, string> = {};
  let tags: string[] = [];
  let i = 1;
  for (; i < lines.length; i++) {
    if (lines[i] === '---') break;
    const sep = lines[i].indexOf(':');
    if (sep === -1) continue;
    const key = lines[i].slice(0, sep).trim();
    const value = lines[i].slice(sep + 1).trim();
    if (key === 'status') {
      throw new ItemParseError('frontmatter must not carry a status: key — the directory a file lives in is its status');
    }
    if (key === 'tags') {
      tags =
        value === ''
          ? []
          : value
              .split(',')
              .map((t) => t.trim())
              .filter((t) => t !== '');
    } else {
      fields[key] = value;
    }
  }
  if (i === lines.length) {
    throw new ItemParseError('frontmatter has no closing --- line');
  }

  return { fm: { fields, tags }, body: lines.slice(i + 1).join('\n') };
}

/**
 * The text under one `## Heading`, up to the next `## ` line or end of body,
 * trimmed. Case-insensitive on the heading because these files are written by
 * skills following prose instructions, and "## cause" must not read as
 * ungroomed. Returns '' both for a missing heading and an empty section —
 * callers cannot tell the two apart, and for grooming they mean the same.
 *
 * The END boundary is matched after `trimStart`, like the start (#348): an indented `  ## Fix` found as a start but read past as a boundary was swallowed
 * by the section above it, which then read as filled. `extractSection` in both `drift-lib.mjs` copies — the one the orchestrate gate imports (#705) —
 * already ends there, so without this the board called a bug groomed that the orchestrate gate refused.
 *
 * `extractSection` matches the START case-insensitively too (#639), so the readers — this one, the tick's twin and drift-lib's — agree on both ends.
 */
export function sectionText(body: string, heading: string): string {
  const lines = body.split('\n');
  const wanted = `## ${heading}`.toLowerCase();
  const start = lines.findIndex((l) => l.trim().toLowerCase() === wanted);
  if (start === -1) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.trimStart().startsWith('## '));
  return rest
    .slice(0, end === -1 ? undefined : end)
    .join('\n')
    .trim();
}

/**
 * A Cause or Fix that still says "I don't know yet", any case.
 *
 * Not an exact match on the sentinel backlog-capture writes. That is what this
 * used to be (`/^unknown\.?$/i`) and it read every real ungroomed bug on the
 * board as groomed, because nobody stops at the word: the two live examples
 * when this was found were `unknown — likely just that SessionList receives…`
 * and `**Unknown — gated on the repro above.**`. Both got an execute button,
 * and execute is exactly what backlog-execute refuses on a bug whose Fix is
 * unknown — so the board promised work the skill would bounce.
 *
 * Hence four parts. Markdown emphasis is stripped from both ends, so
 * `**Unknown**` is the same answer as `Unknown`. The bare word alone still
 * matches, which is the sentinel backlog-capture actually writes. The word may
 * be followed by punctuation or a dash and then keep going for a whole
 * paragraph — `[\s\S]*` rather than `.*` because `^`/`$` are not multiline
 * here and that tail routinely spans lines. And the word may *end its line*
 * and be followed by a paragraph starting on the next one, which is the shape
 * a careful capture actually writes: the sentinel on its own line, then prose
 * explaining why the answer is deliberately deferred. That shape is what the
 * first version of this pattern missed: it had only the same-line
 * continuation, so two open bugs whose Cause read `unknown\n\nThe mechanism is
 * not in doubt …` both derived as groomed and both showed an execute button
 * that backlog-execute refuses.
 *
 * What it deliberately does NOT match is a sentence that merely opens with the
 * word: "Unknown option passed to X" is a real cause, so more prose on the
 * SAME line as the word means this is not the sentinel. That is why the run
 * between the word and the alternation is `[ \t*_`]*` and not `[\s*_`]*` —
 * it must not swallow the newline the third branch exists to see, and spaces
 * or tabs trailing the word are the only thing allowed to sit in front of it.
 * The bias runs one way on purpose: a false "ungroomed" costs a groom that had
 * little to do, while a false "groomed" spends a whole session to be refused.
 *
 * The word is a VOCABULARY, not one word (#494). `unknown` is what
 * backlog-capture writes, but a groom that defers a Fix on purpose writes it
 * in its own words — ixray #58's Fix opened `Not decided — this is a
 * spec-level gap…`, derived as groomed, and a tick picked it for execute (and,
 * being "groomed", could never pick it for groom) only for backlog-execute to
 * refuse it after a whole session. So the word is any of the deferrals —
 * unknown, not (yet) known, not (yet) decided, undecided, TBD, to be decided,
 * to be determined, needs design, needs grooming — with any run of spaces or
 * tabs between a phrase's words. Widening the vocabulary is safe only because
 * every shape rule above still applies to it unchanged, the same-line rule
 * above all: `Not decided by the caller, so default to X` and `TBD markers are
 * stripped first` keep prose on the word's own line, so they stay real fixes.
 * The pattern has two hand copies, each pinned to this source by a text guard:
 * `UNKNOWN` in skills/backlog-tick/tools/tick-lib.mjs and the bug gate's in
 * skills/backlog-orchestrate/tools/orchestrate.mjs.
 */
const UNKNOWN =
  /^[\s*_`#]*(?:unknown|not[ \t]+(?:yet[ \t]+)?(?:known|decided)|undecided|tbd|to[ \t]+be[ \t]+(?:decided|determined)|needs[ \t]+(?:design|grooming))[ \t*_`]*(?:$|\r?\n[\s\S]*$|[.,:;!?\-–—][\s\S]*$)/i;

/**
 * `phase` frontmatter is `groom` | `execute` while work is live, and the key
 * is absent once `stop` clears it. Clamped rather than validated: a value
 * this reader doesn't recognise (a typo, a future phase written by a newer
 * CLI) must not fail the scan or drop the item from the index — see
 * `BacklogItem.phase` in shared/types.ts for what the board does with the
 * empty-string result.
 */
export function clampPhase(value: string | undefined): '' | 'groom' | 'execute' {
  return value === 'groom' || value === 'execute' ? value : '';
}

/**
 * The four accumulating counters the CLI stamps on every billable `stop`, two
 * per activity: `groom-elapsed` / `execute-elapsed` in whole seconds, and
 * `groom-tokens` / `execute-tokens` in tokens. One parser rather than two
 * because the clamp is the only thing either needs and it is identical — a
 * second copy would be a second place for the refusal rule to drift, and the
 * token keys are unsigned integers for exactly the same reason the seconds
 * are. Only a plain string of digits is trusted — no sign, no decimal point,
 * no exponent — so `parseInt` is never given the chance to silently truncate
 * `"1.5"` to `1` or turn `""`/`"abc"` into `NaN`: anything that isn't
 * `/^\d+$/` reads as `0`, the same as the key being absent. The CLI itself
 * refuses to write a bad value; this only matters for a file edited by hand.
 */
export function parseElapsed(value: string | undefined): number {
  return value !== undefined && /^\d+$/.test(value) ? parseInt(value, 10) : 0;
}

/**
 * A `points:` line's score, or `undefined` for "not scored". Compared as TEXT with the six values rather than parsed: `05` and `5.0` are numbers equal to 5 that
 * nothing of ours ever writes, and a value a person typed that way is a question, not a score. Absent and malformed read the same, as they do for the counters
 * above — but the answer is `undefined` and never `0`, because an item nobody has scored is not a small one.
 *
 * Twins: `parsePoints` in `skills/backlog/tools/backlog.mjs` and the `points` of `parseItemForGate` in `orchestrate.mjs`, all three over one table in
 * `test/guards/item-reader-twin.test.ts`.
 */
export function parsePoints(raw: string | undefined): Points | undefined {
  const text = raw?.trim();
  return POINTS.find((p) => String(p) === text);
}

/**
 * Groomed is derived, never stored — see the spec. bugs: Cause and Fix both
 * filled and neither a deferral (`unknown`, `Not decided`, `TBD`, … — the
 * `UNKNOWN` vocabulary above; that emptiness is precisely what backlog-execute
 * refuses to work on). tasks: a non-empty Plan (capture
 * refuses a task without one, so false only ever means a hand-made file).
 * ideas, refactors and out-of-scope: null — grooming is not a state they have.
 *
 * Refactors reach that null through the same fall-through ideas do, and for the
 * same reason: what a refactor is waiting on is being PROMOTED into a task, not
 * being groomed, so `false` would advertise a gate it can never pass. Note this
 * is a fall-through and not a listed case — a section added later lands on null
 * by default, which is the safe direction (no false "ungroomed" badge, and
 * `deriveAction` in shared/agent.ts still routes it to groom).
 */
export function deriveGroomed(section: Section, body: string): boolean | null {
  if (section === 'bugs') {
    const filled = (t: string): boolean => t !== '' && !UNKNOWN.test(t);
    return filled(sectionText(body, 'Cause')) && filled(sectionText(body, 'Fix'));
  }
  if (section === 'tasks') {
    return sectionText(body, 'Plan') !== '';
  }
  return null;
}
