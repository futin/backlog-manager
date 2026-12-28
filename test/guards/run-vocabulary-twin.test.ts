import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Three closed vocabularies and one scale are written twice: the run stages, the question modes, the merge modes and the fix-loop limit's range, in
 * `shared/types.ts` for the board and the server, and in `skills/backlog-orchestrate/tools/orchestrate.mjs`, which refuses any word its own copy lacks and may
 * not import `shared/`. A stage only the type knows is one `stage` answers with a usage error in the middle of a run; one only the tool knows reaches the board
 * as a string no list there has.
 *
 * Read as TEXT, because neither side can hand all three over: the tool exports none of its lists, and `RunStage` is a type, with no value beside it. Each pair
 * is compared with a list written out here, order included — `shared/types.ts` says the stages' order is the pipeline's and the modes' the picker's — so a word
 * dropped from both sides goes red too. A declaration the pattern cannot find fails, never skips. A red case means the copies disagree: change both.
 */
const REPO = join(__dirname, '..', '..');
const TOOL = 'skills/backlog-orchestrate/tools/orchestrate.mjs';
const TYPES = 'shared/types.ts';

/** The quoted words of the one declaration `pattern` finds in `file`, in the order they are written. */
function wordsOf(file: string, pattern: RegExp): string[] {
  const m = pattern.exec(readFileSync(join(REPO, file), 'utf8'));
  if (m === null) throw new Error(`${file}: no declaration matching ${pattern}`);
  return [...m[1].matchAll(/'([^']+)'/g)].map((word) => word[1]);
}

/** The one number `pattern` finds declared in `file`. */
function numberOf(file: string, pattern: RegExp): number {
  const m = pattern.exec(readFileSync(join(REPO, file), 'utf8'));
  if (m === null) throw new Error(`${file}: no declaration matching ${pattern}`);
  return Number(m[1]);
}

const LISTS: Array<{ name: string; tool: RegExp; types: RegExp; words: string[] }> = [
  {
    name: 'RUN_STAGES and the RunStage union',
    tool: /^const RUN_STAGES = \[([^\]]*)\];$/m,
    types: /^export type RunStage =((?:\s*\| '[^']+')+);$/m,
    words: [
      'pending',
      'preflight',
      'dispatched',
      'inspecting',
      'reviewing',
      'fixing',
      'verifying',
      'merging',
      'merged',
      'branched',
      'failed',
      'skipped',
      'needs-answers',
      'ungroomed',
      'parked'
    ]
  },
  {
    name: 'QUESTION_MODES',
    tool: /^const QUESTION_MODES = \[([^\]]*)\];$/m,
    types: /^export const QUESTION_MODES: readonly QuestionMode\[\] = \[([^\]]*)\];$/m,
    words: ['decide', 'park']
  },
  {
    name: 'MERGE_MODES',
    tool: /^const MERGE_MODES = \[([^\]]*)\];$/m,
    types: /^export const MERGE_MODES: readonly MergeMode\[\] = \[([^\]]*)\];$/m,
    words: ['merge', 'branch', 'pr']
  }
];

describe('the run vocabularies and the fix-loop scale are the same in orchestrate.mjs and shared/types.ts', () => {
  it.each(LISTS)('$name', ({ tool, types, words }) => {
    expect({ tool: wordsOf(TOOL, tool), types: wordsOf(TYPES, types) }).toEqual({ tool: words, types: words });
  });

  // The scale's three numbers. The server refuses a launch outside them and `init` refuses the flag, so copies that drifted would have the board offer a limit
  // the runner turns down; and the default is also what both sides read in a run file with no limit in it. Written out here too, like the lists above.
  it.each([
    { name: 'FIX_LOOP_LIMIT_MIN', value: 1 },
    { name: 'FIX_LOOP_LIMIT_MAX', value: 6 },
    { name: 'FIX_LOOP_LIMIT_DEFAULT', value: 2 }
  ])('$name', ({ name, value }) => {
    const tool = numberOf(TOOL, new RegExp(`^const ${name} = (\\d+);$`, 'm'));
    const types = numberOf(TYPES, new RegExp(`^export const ${name} = (\\d+);$`, 'm'));
    expect({ tool, types }).toEqual({ tool: value, types: value });
  });

  it('a declaration the pattern cannot find is an error, not an empty list', () => {
    expect(() => wordsOf(TOOL, /^const NO_SUCH_LIST = \[([^\]]*)\];$/m)).toThrow('no declaration matching');
  });
});
