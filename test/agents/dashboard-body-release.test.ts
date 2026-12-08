import { HttpException } from '@nestjs/common';

import type { AgentsConfig } from '../../server/src/agents/config.util';
import { dashboardSessionDetail, dashboardSessionRow, dashboardSessions } from '../../server/src/agents/dashboard-sessions.util';
import { DashboardStatusService } from '../../server/src/agents/dashboard-status.service';

/**
 * #705: every dashboard read that answers without reading the body releases it first — an unread body holds its socket until the collector gets to it
 * (#643). The answers themselves are pinned elsewhere (`agents-jira-link`, `agents-subagents`, `agents-status`); these cases pin the release, and that the
 * sentence or `null` each read gives is the one it gave before the release was added.
 *
 * `global.fetch` answers every call with one stubbed response whose `body.cancel` is a spy and whose `json` must never be called on a non-ok answer.
 */

const CFG: AgentsConfig = { enabled: true, url: 'http://dash.test:4173', token: 's3cret' };
const realFetch = global.fetch;

let cancel: jest.Mock;
let json: jest.Mock;

function answer(status: number): void {
  cancel = jest.fn(() => Promise.resolve());
  json = jest.fn(() => Promise.resolve({}));
  const res = { ok: status >= 200 && status < 300, status, body: { cancel }, json } as unknown as Response;
  global.fetch = jest.fn(() => Promise.resolve(res)) as jest.Mock;
}

/** The thrown HttpException's `{ error }` sentence and status, or a failure naming what came back instead. */
async function refusal(p: Promise<unknown>): Promise<{ status: number; error: unknown }> {
  const e: unknown = await p.then(
    () => new Error('expected a refusal'),
    (err: unknown) => err
  );
  if (!(e instanceof HttpException)) throw e;
  return { status: e.getStatus(), error: (e.getResponse() as { error?: unknown }).error };
}

afterEach(() => {
  global.fetch = realFetch;
});

describe('dashboard reads release a body they never read (#705)', () => {
  it('the session list: a 500 is the same 502 sentence, with the body released once', async () => {
    answer(500);
    expect(await refusal(dashboardSessions(CFG))).toEqual({ status: 502, error: 'the dashboard session list answered 500' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
  });

  it("one session's row: a 404 is still null, with the body released once", async () => {
    answer(404);
    await expect(dashboardSessionRow(CFG, 'sess-1')).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
  });

  it("one session's row: a 500 is the same 502 sentence, with the body released once", async () => {
    answer(500);
    expect(await refusal(dashboardSessionRow(CFG, 'sess-1'))).toEqual({ status: 502, error: 'the dashboard session list answered 500' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
  });

  it("one session's detail: a 404 is still null, with the body released once", async () => {
    answer(404);
    await expect(dashboardSessionDetail(CFG, 'sess-1')).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
  });

  it("one session's detail: a 500 is the same 502 sentence, with the body released once", async () => {
    answer(500);
    expect(await refusal(dashboardSessionDetail(CFG, 'sess-1'))).toEqual({ status: 502, error: 'the dashboard session detail answered 500' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
  });

  it('the health read: a 503 is the same unreachable answer, with the body released once', async () => {
    answer(503);
    const health = await new DashboardStatusService().healthOf(CFG, 1_000);
    expect(health).toMatchObject({ enabled: true, reachable: false, error: '/api/health answered 503' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
  });

  it('a 200 is read, never released — the release is for the answers that skip the body', async () => {
    answer(200);
    json.mockImplementation(() => Promise.resolve({ sessions: [{ id: 'sess-1', status: 'working' }] }));
    await expect(dashboardSessions(CFG)).resolves.toEqual(new Map([['sess-1', 'working']]));
    expect(cancel).not.toHaveBeenCalled();
  });
});
