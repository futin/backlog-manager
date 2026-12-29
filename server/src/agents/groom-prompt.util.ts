import { COMMIT_RULE } from '../../../shared/agent';

/**
 * groom-prompt.util.ts — what a groom group's session is told, what it is called, and in which order it works. Pure, like `prompt.util.ts`, whose rules hold
 * here too: natural language naming the skill and never a slash command, and a name inside the dashboard's `NAME_RE` and cap.
 *
 * The prompt is composed here and nowhere else, and nothing in it is a caller's text: a kind out of two, ids the server has already proved against its own
 * items, and `COMMIT_RULE`. Titles are left out. They are a stranger's words on a GitHub-backed project, and without them even a large group stays far below
 * the dashboard's 4,000-character limit, which the launch measures against before it reserves anything.
 */

/** A group works unattended; a finish is the one more session its left items get, started by a person who is there to answer. */
export type GroomGroupKind = 'group' | 'finish';

/**
 * The marker each kind carries, matched byte for byte by `skills/backlog-groom/SKILL.md` ("Started from the board"). The sentence after it repeats the one rule
 * that must hold even in a session whose installed skill predates the marker: `skills/` reaches a session only through `pnpm run plugin:sync`.
 */
const RULE: Record<GroomGroupKind, string> = {
  group:
    '[backlog-group] This is a group started from the board, and nobody is there to answer: never ask a question. ' +
    'Leave an unclear item unclaimed, go on with the next one, and name it with its question in your last message.',
  finish:
    '[backlog-group-finish] These are the items a group left, and the user is there to answer: look at every item first, ' +
    'ask everything you need in one round before you claim any, then groom them with the answers.'
};

const items = (n: number): string => `${n} ${n === 1 ? 'item' : 'items'}`;

export function groupPrompt(ids: string[], kind: GroomGroupKind): string {
  const order = ids.length === 1 ? '' : ', in this order';
  const ask = `Use the backlog-manager:backlog-groom skill on ${items(ids.length)} of this repo's backlog${order}: ${ids.join(' ')}.`;
  return [ask, RULE[kind], COMMIT_RULE].join(' ');
}

/** The dashboard's `NAME_CAP`, and why a name over it matters: `sessionName` in `prompt.util.ts`. */
const NAME_CAP = 60;

/** `groom 3 items 1041 1040 1039`: the count always, then as many ids as fit whole. The `#` goes, since `NAME_RE` refuses it. */
export function groupSessionName(ids: string[]): string {
  let name = `groom ${items(ids.length)}`;
  for (const id of ids) {
    const next = `${name} ${id.replace(/^#/, '')}`;
    // Stops at the first one that does not fit rather than looking for a shorter one: the ids shown are then the first ones, with none missing between.
    if (next.length > NAME_CAP) break;
    name = next;
  }
  return name;
}

const EXTENSION = /\.[A-Za-z][A-Za-z0-9]*$/;
const LINE_SUFFIX = /(?::~?|#L)\d[\d\-–,:~L ]*$/;

/**
 * The backticked tokens of `text` that look like paths. A TWIN of `pathTokens` in `skills/backlog/tools/drift-lib.mjs`, which says what each step is for; the
 * server imports nothing from a skill's `tools/`, so `test/guards/path-tokens-twin.test.ts` runs both over one table. Change one, change both.
 */
export function pathTokens(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    let token = m[1].trim().replace(LINE_SUFFIX, '');
    if (!(token.includes('/') || EXTENSION.test(token))) continue;
    token = token.replace(/^\.\//, '').replace(/\/+$/, '');
    if (token !== '') seen.add(token);
  }
  return [...seen];
}

/**
 * The ids with items that cite the same file next to each other, so the second uses what the first one read. Starting from the first item, each next one is a
 * neighbour of the item just placed, else of any placed since this chain began, else the next in the input order, which starts a new chain. Ties go to the
 * input order throughout, so without shared paths the board's own order stands.
 *
 * Only the shape of a token is asked, never whether the file exists: a token that names no file, such as a command line, is shared only by items that quote
 * the same one, and putting those together costs nothing.
 */
export function orderByPaths(list: { id: string; body: string }[]): string[] {
  const left = list.map((item) => ({ id: item.id, paths: pathTokens(item.body) }));
  const out: string[] = [];
  let last = new Set<string>();
  let chain = new Set<string>();
  while (left.length > 0) {
    let at = left.findIndex((item) => item.paths.some((p) => last.has(p)));
    if (at === -1) at = left.findIndex((item) => item.paths.some((p) => chain.has(p)));
    if (at === -1) {
      at = 0;
      chain = new Set();
    }
    const [next] = left.splice(at, 1);
    out.push(next.id);
    last = new Set(next.paths);
    for (const p of next.paths) chain.add(p);
  }
  return out;
}
