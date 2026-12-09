import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentsService } from '../../server/src/agents/agents.service';
import { PrResolveService } from '../../server/src/agents/pr-resolve.service';
import * as util from '../../server/src/agents/pr-resolve.util';
import type { PullRequestsService } from '../../server/src/tracker/pulls.service';

/**
 * #747: `PrResolveService.list` parses each outcome file only when its stat moved. The service is built bare — `list` with no live entry reaches neither the
 * dashboard nor the PR read, so neither dependency is called — and `readOutcome` is spied on its module, so "parsed once" is counted, not inferred.
 */

let env: NodeJS.ProcessEnv;
let home: string;

beforeEach(() => {
  env = { ...process.env };
  home = join(mkdtempSync(join(tmpdir(), 'bm-pr-outcomes-')), 'home');
  mkdirSync(home, { recursive: true });
  process.env.BM_PR_RESOLVE_HOME = home;
  process.env.BM_AGENTS = 'off';
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env = env;
  rmSync(join(home, '..'), { recursive: true, force: true });
});

/** Written as the tool writes it: a temp file in the same directory, then `rename`. */
function outcome(repo: string, number: number, reason: string): void {
  const file = join(home, `${util.fileKey(repo, number)}.json`);
  const record = { sessionId: 's1', outcome: 'pushed', reason, fromSha: 'a'.repeat(40), headSha: 'b'.repeat(40), at: '2026-12-01T00:00:00.000Z' };
  writeFileSync(`${file}.tmp`, JSON.stringify(record));
  renameSync(`${file}.tmp`, file);
}

function service(): PrResolveService {
  return new PrResolveService({} as AgentsService, {} as PullRequestsService);
}

describe('PrResolveService.list outcome memo', () => {
  it('parses each outcome once across two calls over an unchanged home, with an identical payload', async () => {
    outcome('acme/web', 1, 'one');
    outcome('acme/web', 2, 'two');
    const spy = jest.spyOn(util, 'readOutcome');
    const svc = service();
    const first = await svc.list();
    const second = await svc.list();
    expect(first.resolves.map((r) => r.outcome?.reason)).toEqual(['one', 'two']);
    expect(second).toEqual(first);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('sees a rewritten outcome on the next call, parsing only that file again', async () => {
    outcome('acme/web', 1, 'one');
    outcome('acme/web', 2, 'two');
    const spy = jest.spyOn(util, 'readOutcome');
    const svc = service();
    await svc.list();
    outcome('acme/web', 2, 'rewritten');
    const again = await svc.list();
    expect(again.resolves.map((r) => r.outcome?.reason)).toEqual(['one', 'rewritten']);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('drops a removed outcome file from the payload', async () => {
    outcome('acme/web', 1, 'one');
    outcome('acme/web', 2, 'two');
    const svc = service();
    await svc.list();
    rmSync(join(home, `${util.fileKey('acme/web', 2)}.json`));
    const again = await svc.list();
    expect(again.resolves.map((r) => r.number)).toEqual([1]);
  });
});
