import { executeBranchName } from '../../shared/agent';
import { executeTreeName } from '../../server/src/items/held.util';
import { runMjs } from '../helpers/mjs-twin';

/**
 * #657: the two names a `--finish pr` execute leaves behind — branch `execute/<id>` and tree `.worktrees/execute-<id>` — are asked about from three places
 * before an item is run a second time: the server (`localHold` and `executeHeldBlock`, through `server/src/items/held.util.ts`), the orchestrator's
 * `executeHeld` (`orchestrate.mjs`) and the tick's `executeTaken` (`tick.mjs`, through `tick-lib.mjs`). A skill's `tools/` imports nothing from `server/` and
 * nothing from another skill, so the builders are written three times. Before this guard they were five inline template strings, and a renamed prefix in one
 * would have let that reader run an item whose branch the other two still saw — two PRs for one item.
 *
 * Every side's answer is stated by hand in `EXPECTED`, never derived from another side, so a red case names the copy that moved. The one designed difference
 * is the tick's `#` strip: the tick also asks of a tracker item (`#12`), whose execute branch carries the bare number, while the server and the orchestrator
 * only ever see a files id or a bare number and keep the id as given. A red case means the copies disagree — change ALL THREE, never only the side this suite
 * reads.
 *
 * Since #739 the server's branch builder is `shared/agent.ts`'s, which the client's Lift review sentence (`client/src/lib/review-lift.ts`) also spells its
 * branch with — so the `server` column here is the client's spelling too, on a bare number. `held.util.ts` re-exports it and keeps `executeTreeName`.
 */
type Names = { branch: string; tree: string };
type Sides = Record<'server' | 'orchestrate' | 'tick', Names>;

const IDS = ['12', 'bug-7', 'task-40', '#12', '2140', '214'] as const;

const kept = (id: string): Names => ({ branch: `execute/${id}`, tree: `.worktrees/execute-${id}` });

const EXPECTED: Record<(typeof IDS)[number], Sides> = {
  '12': { server: kept('12'), orchestrate: kept('12'), tick: kept('12') },
  'bug-7': { server: kept('bug-7'), orchestrate: kept('bug-7'), tick: kept('bug-7') },
  'task-40': { server: kept('task-40'), orchestrate: kept('task-40'), tick: kept('task-40') },
  // The tick strips the `#`; the other two never receive one and keep what they are given.
  '#12': { server: kept('#12'), orchestrate: kept('#12'), tick: kept('12') },
  '2140': { server: kept('2140'), orchestrate: kept('2140'), tick: kept('2140') },
  '214': { server: kept('214'), orchestrate: kept('214'), tick: kept('214') },
};

describe('the execute branch and tree names are one rule in shared/agent.ts + held.util.ts, orchestrate.mjs and tick-lib.mjs', () => {
  const tools = runMjs<Record<string, Omit<Sides, 'server'>>>(
    { orchestrate: 'skills/backlog-orchestrate/tools/orchestrate.mjs', tick: 'skills/backlog-tick/tools/tick-lib.mjs' },
    `const out = {};
     for (const id of input) {
       out[id] = {
         orchestrate: { branch: m.orchestrate.executeBranchName(id), tree: m.orchestrate.executeTreeName(id) },
         tick: { branch: m.tick.executeBranchName(id), tree: m.tick.executeTreeName(id) },
       };
     }
     return out;`,
    IDS
  );

  it.each(IDS)('%s names the same branch and tree on every side', (id) => {
    const got: Sides = { server: { branch: executeBranchName(id), tree: executeTreeName(id) }, ...tools[id] };
    expect(got).toEqual(EXPECTED[id]);
  });

  it('no side folds 2140 and 214 into one name', () => {
    for (const side of ['server', 'orchestrate', 'tick'] as const) {
      const a = side === 'server' ? { branch: executeBranchName('2140') } : tools['2140'][side];
      const b = side === 'server' ? { branch: executeBranchName('214') } : tools['214'][side];
      expect(a.branch).not.toBe(b.branch);
    }
  });
});
