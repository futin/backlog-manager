import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Three closed vocabularies are written twice: the run stages, the question modes and the merge modes, in `shared/types.ts` for the board and the server, and
 * in `skills/backlog-orchestrate/tools/orchestrate.mjs`, which refuses any word its own copy lacks and may not import `shared/`. A stage only the type knows is
 * one `stage` answers with a usage error in the middle of a run; one only the tool knows reaches the board as a string no list there has.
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

describe('the run vocabularies are the same lists in orchestrate.mjs and shared/types.ts', () => {
  it.each(LISTS)('$name', ({ tool, types, words }) => {
    expect({ tool: wordsOf(TOOL, tool), types: wordsOf(TYPES, types) }).toEqual({ tool: words, types: words });
  });

  it('a declaration the pattern cannot find is an error, not an empty list', () => {
    expect(() => wordsOf(TOOL, /^const NO_SUCH_LIST = \[([^\]]*)\];$/m)).toThrow('no declaration matching');
  });
});
