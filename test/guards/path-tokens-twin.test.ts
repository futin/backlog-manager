import { pathTokens } from '../../server/src/agents/groom-prompt.util';
import { runMjs } from '../helpers/mjs-twin';

/**
 * Which backticked tokens of an item body name a file is decided twice: `pathTokens` in `skills/backlog/tools/drift-lib.mjs` (the original, behind `drift` and
 * `plan-check`) and its copy in `server/src/agents/groom-prompt.util.ts`, which orders a groom group by shared files. The server may not import a skill's tool,
 * so the copy is held to the original by running both over the token shapes `drift-lib.test.mjs` covers. The expected value is stated by hand beside each, so
 * two copies that drift the same way still go red.
 */
const LOCATIONS = [':12', ':4:2', ':12-20', ':12–20', ':12,20', ':12, 20', ':12-20,31', ':~40', '#L12', '#L12-L20'];

const CASES: [string, string[]][] = [
  ['See `src/a.ts:42`, `src/a.ts:4:2`, `orchestrate.mjs plan` and `src/gone.ts`.', ['src/a.ts', 'src/gone.ts']],
  ...LOCATIONS.flatMap((s): [string, string[]][] => [
    [`See \`src/a.ts${s}\`.`, ['src/a.ts']],
    [`See \`a.ts${s}\`.`, ['a.ts']]
  ]),
  ['`src/a.ts:1-2` and `src/a.ts:9`', ['src/a.ts']],
  ['`src/a.ts:functionName`, `v1.2:3`, `curl http://localhost:4322` and `src/b.ts`.', ['src/a.ts:functionName', 'curl http://localhost', 'src/b.ts']],
  ['`./src/a.ts` and `src/dir/` and `/`', ['src/a.ts', 'src/dir']],
  ['`v1.2`, `0.5`, `plain` and src/unquoted.ts', []],
  ['`src/a.ts\nsrc/b.ts`', []],
  ['`node skills/x/y.mjs drift <id>`', ['node skills/x/y.mjs drift <id>']],
  ['', []]
];

describe('pathTokens: the server copy and the skill original', () => {
  const texts = CASES.map(([text]) => text);
  const original = runMjs<string[][]>({ drift: 'skills/backlog/tools/drift-lib.mjs' }, 'return input.map((t) => m.drift.pathTokens(t));', texts);

  it.each(CASES.map(([text, want], i) => ({ text, want, i })))('$text', ({ text, want, i }) => {
    expect(original[i]).toEqual(want);
    expect(pathTokens(text)).toEqual(want);
  });
});
