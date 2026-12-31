import { runMjs } from '../helpers/mjs-twin';

/**
 * #251: where a project's run files live is `orchestrate.mjs`'s rule — `$BM_ORCH_HOME`, else `~/.backlog-manager/orchestrator`, then the project path as one
 * encoded segment. A skill's tools import nothing from another skill's, so `skills/backlog-execute/tools/carry.mjs` and
 * `skills/backlog-resolve/tools/resolve-lib.mjs` each hold a copy of `orchHome` and `projectDir`. A copy that drifted would read an empty directory: every
 * parked item would look like one no run had ever recorded. Each answer is stated by hand, so a drift in the original goes red too. A red case means the copies
 * disagree: change EVERY copy. Retro's `lib/paths.mjs` and `tick-lib.mjs` hold the rule too and are not run here: change them by hand.
 */
const COPIES = ['skills/backlog-orchestrate/tools/orchestrate.mjs', 'skills/backlog-execute/tools/carry.mjs', 'skills/backlog-resolve/tools/resolve-lib.mjs'];

const CASES: { name: string; env: Record<string, string>; home: string }[] = [
  { name: 'the override', env: { BM_ORCH_HOME: '/state/runs' }, home: '/state/runs' },
  { name: 'an empty override, which is none', env: { BM_ORCH_HOME: '' }, home: '/people/t/.backlog-manager/orchestrator' },
  { name: 'no override', env: {}, home: '/people/t/.backlog-manager/orchestrator' }
];

const BODY = `
  return Object.values(m).map((tool) => ({ home: tool.orchHome(), dir: tool.projectDir(input.home, input.project) }));`;

function answers(env: Record<string, string>, home: string, project: string): { home: string; dir: string }[] {
  const { BM_ORCH_HOME: _drop, ...rest } = process.env;
  const modules = Object.fromEntries(COPIES.map((file) => [file, file]));
  return runMjs(modules, BODY, { home, project }, { ...rest, HOME: '/people/t', ...env });
}

describe('the run-state home and project directory have one rule in every copy', () => {
  it.each(CASES)('$name', ({ env, home }) => {
    const dir = `${home}/%2Fwork%2Fmy%20app%20%23%201`;
    expect(answers(env, home, '/work/my app # 1')).toEqual(COPIES.map(() => ({ home, dir })));
  });
});
