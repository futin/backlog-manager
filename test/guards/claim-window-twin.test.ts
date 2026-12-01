import { CLAIM_STALE_MS } from '../../shared/types';
import { runMjs } from '../helpers/mjs-twin';

/**
 * #657: how long a tracker claim stays live without a heartbeat is written three times. `CLAIM_STALE_MS` in `shared/types.ts` is the original — read through
 * `claimHeartbeatLive` (`shared/agent.ts`) by the server's `isLive` (`server/src/tracker/claim.ts`), `itemClaimBlock` and the board's `claimReading` — and two
 * skills hold hand copies because a skill's `tools/` imports nothing from `shared/`: `backlog.mjs`, which decides whether a contested claim is still somebody's
 * property, and `tick-lib.mjs`, whose `decide` answers `busy` for a live claim. Before this guard the tick's copy was named `CLAIM_LIVE_MS` and its comment
 * pointed at a constant that never existed, so a change to the window would have found two of the three copies and left a tick that waits a different time.
 *
 * Exact equality, not "close enough": a tick that thinks a claim is dead one minute before the server does will start an execute the server then refuses.
 * A red case means the copies disagree — change ALL THREE, never only the side this suite reads.
 */
describe('the claim window is one number in shared/types.ts, backlog.mjs and tick-lib.mjs', () => {
  const tools = runMjs<{ backlog: unknown; tick: unknown }>(
    { backlog: 'skills/backlog/tools/backlog.mjs', tick: 'skills/backlog-tick/tools/tick-lib.mjs' },
    'return { backlog: m.backlog.CLAIM_STALE_MS, tick: m.tick.CLAIM_STALE_MS };'
  );

  it('backlog.mjs exports the same window', () => {
    expect(tools.backlog).toBe(CLAIM_STALE_MS);
  });

  it('tick-lib.mjs exports the same window', () => {
    expect(tools.tick).toBe(CLAIM_STALE_MS);
  });
});
