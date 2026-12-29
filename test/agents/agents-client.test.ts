import {
  ApiError,
  dispatchAgent,
  fetchAgentPlan,
  fetchAgentsStatus,
  fetchArchivedRun,
  fetchBranches,
  fetchMergeCheck,
  fetchOrchestratorArchive,
  fetchOrchestratorRuns,
  fetchUncommitted,
  cancelPauseOrchestrate,
  parseMaxGroups,
  parseSmallMaxLines,
  pauseOrchestrate,
  readHeld,
  REVIEW_EFFORT_OPTIONS,
  REVIEW_MODEL_OPTIONS,
  sessionUrl,
  startOrchestrate,
  unwrap
} from '../../client/src/lib/agents';
import {
  REVIEW_EFFORTS,
  REVIEW_MAX_GROUPS_MAX,
  REVIEW_MAX_GROUPS_MIN,
  REVIEW_MODELS,
  REVIEW_SMALL_MAX_LINES_MAX,
  REVIEW_SMALL_MAX_LINES_MIN,
  reviewWord
} from '../../shared/agent';
import { expectAbortReachesFetch } from '../helpers/abort-reaches-fetch';
import rawFixture from '../fixtures/orchestrator-run.json';
import type {
  AgentDispatchRequest,
  OrchestratorArchivePayload,
  OrchestratorArchiveRun,
  OrchestratorRun,
  OrchestratorRunsPayload,
  VerificationSummary
} from '../../shared/types';

// Same translation orchestrator-shapes.test.ts (Task 8) uses: the fixture is
// plain JSON, so TS would otherwise widen its string fields to `string`
// instead of the narrower literal unions (`RunStage`, etc).
const fixture = rawFixture as OrchestratorRun;

// An OrchestratorArchiveRun built from the same OrchestratorRun fixture,
// tails summarised away the same way OrchestratorService.archive itself does
// (test/orchestrator/orchestrator-archive.test.ts's own service suite) — so a case
// asserting `fetchOrchestratorArchive` round-trips a payload is checking
// against the actual shape the real endpoint answers with, not a
// hand-rolled approximation of it.
function archiveRun(overrides: Partial<OrchestratorArchiveRun> = {}): OrchestratorArchiveRun {
  return {
    ...fixture,
    current: true,
    queue: fixture.queue.map((item) => ({
      ...item,
      verification: item.verification.map(({ cmd, ok }): VerificationSummary => ({ cmd, ok }))
    })),
    ...overrides
  };
}

const REQ: AgentDispatchRequest = {
  itemPath: '/abs/alpha/backlog/tasks/open/task-1.md',
  action: 'execute',
  prompt: 'do the thing',
  permissionMode: 'acceptEdits',
  remoteControl: true
};

function stub(res: { ok: boolean; status?: number; body: unknown }) {
  const calls: { url: string; init?: RequestInit }[] = [];
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return Promise.resolve({
      ok: res.ok,
      status: res.status ?? 200,
      json: () => Promise.resolve(res.body)
    } as Response);
  }) as jest.Mock;
  return calls;
}

const AGENTS_STATUS_BODY = {
  enabled: true,
  reachable: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'auto',
  projectPaths: ['/abs/alpha']
};

// Captured once and handed back after every case, the way
// test/agents/agents-dispatch.test.ts does it: a mock left on global.fetch is
// inherited by whatever runs next in this worker, where a case that forgot to
// stub passes on someone else's leftovers instead of failing loudly on a real
// network call.
const realFetch = global.fetch;

afterEach(() => {
  global.fetch = realFetch;
});

describe('the agents client', () => {
  it('reads status from the same-origin API', async () => {
    // A full, real-shaped body — this test is about the request
    // (URL, and an init carrying only a signal), not the response, but `fetchAgentsStatus` now validates
    // the shape before returning it (see the test below), so a partial body
    // here would throw before either assertion below ever ran.
    const calls = stub({ ok: true, body: AGENTS_STATUS_BODY });
    await fetchAgentsStatus();
    expect(calls[0].url).toBe('/api/agents/status');
    // A signal and nothing else: still a plain GET.
    expect(calls[0].init).toEqual({ signal: expect.any(AbortSignal) });
  });

  // `unwrap`'s cast to `AgentsStatus` is compile-time only; nothing before
  // this checked that a 200 body actually looked like one. Malformed here
  // means "missing what `dispatchBlock` (shared/agent.ts) dereferences" —
  // `enabled` alone, with none of `reachable`/`spawnAvailable`/`remoteAnswer`/
  // `projectPaths`, is exactly the shape an unrelated 200 (this repo's own
  // `/api/items` or `/api/projects`, say) could accidentally satisfy if ever
  // hit by mistake.
  it('rejects a malformed status body instead of returning it silently', async () => {
    stub({ ok: true, body: { enabled: true } });
    await expect(fetchAgentsStatus()).rejects.toThrow('malformed');
  });

  it('posts the item path as a body, never a query string', async () => {
    const calls = stub({ ok: true, body: { action: 'groom' } });
    await fetchAgentPlan('/abs/alpha/backlog/ideas/open/idea-1.md');
    expect(calls[0].url).toBe('/api/agents/plan');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      itemPath: '/abs/alpha/backlog/ideas/open/idea-1.md'
    });
  });

  it('returns the session id on a successful dispatch', async () => {
    stub({ ok: true, body: { sessionId: 'sess-9' } });
    await expect(dispatchAgent(REQ)).resolves.toEqual({ sessionId: 'sess-9' });
  });

  it('throws the server error string, not the status code', async () => {
    stub({ ok: false, status: 409, body: { error: "this item's next step is groom, not execute" } });
    await expect(dispatchAgent(REQ)).rejects.toThrow('next step is groom');
  });

  it('falls back to the status when the error body is unusable', async () => {
    global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.reject(new Error('not json')) } as Response)) as jest.Mock;
    await expect(dispatchAgent(REQ)).rejects.toThrow('500');
  });

  // Fix round 1 (Important): every rejection here used to be a plain Error,
  // so a caller that needed to distinguish two different non-2xx OUTCOMES
  // from each other (not just get some text to show) had nothing but the
  // server's free-text message to match against — see OrchestrateSheet's
  // own history with this (client/src/hooks/useOrchestrateDraft.ts),
  // where a substring match on "already in progress" would break silently
  // the moment the server's wording changed. `ApiError` is the fix: the
  // status code is a stable part of the contract, the message is prose.
  it('rejects with an ApiError carrying the response status, not just the message', async () => {
    stub({ ok: false, status: 409, body: { error: 'a run is already in progress for this project (run-9)' } });
    const err = await startOrchestrate({ project: '/abs/alpha' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).message).toContain('already in progress');
  });

  // The other half of the "falls back to the status when the error body is
  // unusable" case above: the FALLBACK message is not the only thing built
  // from `res.status` — the real status is still attached even when the
  // body could not be parsed into an `{ error }` string at all.
  it('preserves the response status even when the error body is unusable', async () => {
    global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.reject(new Error('not json')) } as Response)) as jest.Mock;
    const err = await dispatchAgent(REQ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(500);
  });

  // Fix round 2: `status === 409` alone turned out to be too coarse for
  // OrchestrateSheet's one caller, which has to tell "a run for this project
  // is alive right now" apart from that endpoint's other 409 reasons — see
  // RUN_IN_PROGRESS_CODE's own doc comment (shared/types.ts) for the full
  // story, and for why no site outside it enumerates those. These two cases
  // are `unwrap`'s own half of that fix: a `code` field, when the body
  // actually carries one, has to survive the same parse `error`/`status`
  // already do.
  it('carries an optional code through from the error body when present', async () => {
    stub({
      ok: false,
      status: 409,
      body: { error: 'a run is already in progress for this project (run-9)', code: 'run-in-progress' }
    });
    const err = await startOrchestrate({ project: '/abs/alpha' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('run-in-progress');
  });

  // The overwhelmingly common case — no server route sends a `code` on any
  // OTHER response today — has to stay silently absent rather than, say,
  // coercing to `null` or an empty string a caller's `=== someCode` check
  // could accidentally match.
  it('leaves code undefined when the error body carries none', async () => {
    stub({ ok: false, status: 409, body: { error: 'the dashboard cannot see this project' } });
    const err = await startOrchestrate({ project: '/abs/alpha' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBeUndefined();
  });

  // #376: `unwrap` reads its sentence through `errorOf` (lib/http.ts), so an empty `error` falls through to the status sentence instead of an empty
  // message, while a `code` beside it still survives.
  it('falls back to the status sentence on an empty error, keeping the code', async () => {
    stub({ ok: false, status: 409, body: { error: '', code: 'busy' } });
    const err = await startOrchestrate({ project: '/abs/alpha' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toBe('request failed (409)');
    expect((err as ApiError).code).toBe('busy');
  });
});

// The hook (test/orchestrator/orchestrator-hook.test.tsx) exercises fetchOrchestratorRuns
// end-to-end already, but only through the URL/method contract it happens to
// need; these two are the direct, function-level proof every other export in
// this file already gets (fetchAgentsStatus, fetchAgentPlan, dispatchAgent
// above), so a change to either call's shape fails here first rather than as
// a mystery in the hook suite.
describe('the orchestrator calls', () => {
  it('reads runs from the same-origin API', async () => {
    const body: OrchestratorRunsPayload = { runs: [{ ...fixture, fresh: true, pastRuns: 0, pauseRequested: false, stopRequested: false }], starting: [], remote: [], remoteStarting: [], usageHold: null };
    const calls = stub({ ok: true, body });
    await expect(fetchOrchestratorRuns()).resolves.toEqual(body);
    expect(calls[0].url).toBe('/api/orchestrator/runs');
    expect(calls[0].init).toEqual({ signal: expect.any(AbortSignal) });
  });

  /* task-14's own half of that same guard, which is deliberately asymmetric:
     an ABSENT `starting` is accepted (an older server, built before the
     field existed, must not blank the whole run strip over a field that only
     ever adds a card — the hook defaults it to []), while a present-but-
     wrong one is refused for exactly the reason `fresh` is. BoardView calls
     `.filter` on this array during render and StartingStrip reads
     `project`/`requestedAt` out of each entry; an unguarded throw there
     unmounts the tree to a blank page. */
  it('accepts a runs body with no starting field at all — an older server', async () => {
    const body = { runs: [{ ...fixture, fresh: true, pastRuns: 0, pauseRequested: false, stopRequested: false }] };
    stub({ ok: true, body });
    await expect(fetchOrchestratorRuns()).resolves.toEqual(body);
  });

  it('rejects a runs body whose starting is not an array', async () => {
    stub({ ok: true, body: { runs: [], starting: 'nope' } });
    await expect(fetchOrchestratorRuns()).rejects.toThrow(/malformed/);
  });

  it('rejects a starting entry missing its requestedAt', async () => {
    stub({ ok: true, body: { runs: [], starting: [{ project: '/abs/alpha' }] } });
    await expect(fetchOrchestratorRuns()).rejects.toThrow(/malformed/);
  });

  // Fix round 1 (IMPORTANT): fetchOrchestratorRuns now validates the shape
  // it gets back, the same way fetchAgentsStatus already does — see
  // isOrchestratorRunsPayload's own comment in client/src/lib/agents.ts for
  // why `fresh` specifically is the field worth guarding (it decides
  // whether useOrchestratorRuns polls at all, and a wrong-typed value is
  // read as a real answer rather than throwing). A string where a boolean
  // belongs is exactly that case, not a missing key.
  it('rejects a runs body whose fresh field is the wrong type instead of returning it silently', async () => {
    stub({ ok: true, body: { runs: [{ ...fixture, fresh: 'true', pastRuns: 0, pauseRequested: false }] } });
    await expect(fetchOrchestratorRuns()).rejects.toThrow('malformed');
  });

  // POST, not GET, for the same reason fetchAgentPlan is: `project` is an
  // absolute path on someone's disk, and a query string puts it in history
  // and in logs.
  it('posts the project as a body, never a query string', async () => {
    const calls = stub({ ok: true, body: { sessionId: 'sess-1' } });
    await startOrchestrate({ project: '/abs/alpha' });
    expect(calls[0].url).toBe('/api/agents/orchestrate');
    // model/effort/permissionMode all absent: JSON.stringify drops an
    // undefined value outright, which is what proves this request carries
    // no accidental extra key when the caller supplies only a project — the
    // same shape orchestrator-start.test.ts's own e2e case pins on the
    // server side of this same call.
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ project: '/abs/alpha' });
  });

  it('returns the session id on a successful start', async () => {
    stub({ ok: true, body: { sessionId: 'sess-9' } });
    await expect(startOrchestrate({ project: '/abs/alpha' })).resolves.toEqual({ sessionId: 'sess-9' });
  });

  // The 409-with-a-runId shape orchestrator-start.test.ts's own "fresh
  // running run" case answers with.
  it('throws the server error string on a fresh-run conflict', async () => {
    stub({ ok: false, status: 409, body: { error: `a fresh run already exists (${fixture.runId})` } });
    await expect(startOrchestrate({ project: '/abs/alpha' })).rejects.toThrow(fixture.runId);
  });

  /* task-17 — the two pause helpers. Both POST the same route; the only
     thing that distinguishes them on the wire is `cancel`, which is exactly
     why they are two named functions rather than one with a boolean
     parameter: the call sites read `pauseOrchestrate(p)` and
     `cancelPauseOrchestrate(p)`, and neither can be turned into the other by
     a misread argument. */

  it('posts a pause as a project body, never a query string', async () => {
    const calls = stub({ ok: true, body: { pauseRequested: true } });
    await expect(pauseOrchestrate('/abs/alpha')).resolves.toEqual({ pauseRequested: true });
    expect(calls[0].url).toBe('/api/agents/pause');
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ project: '/abs/alpha' });
  });

  it('posts cancel: true when withdrawing a pause', async () => {
    const calls = stub({ ok: true, body: { pauseRequested: false } });
    await expect(cancelPauseOrchestrate('/abs/alpha')).resolves.toEqual({ pauseRequested: false });
    expect(calls[0].url).toBe('/api/agents/pause');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ project: '/abs/alpha', cancel: true });
  });

  it('rejects with an ApiError carrying the server wording on a 409', async () => {
    stub({ ok: false, status: 409, body: { error: 'no running run to pause for this project' } });
    const err = await pauseOrchestrate('/abs/alpha').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).message).toContain('no running run to pause');
  });
});

/**
 * #1043: a 200 whose body is not JSON — a proxy's page, an answer cut off halfway — reached the caller as `null` under the type it asked for, and threw
 * wherever that was first read. It is a failed read. A body that IS JSON `null` is the server's own answer and still comes through.
 */
describe('unwrap — a 200 that is not JSON', () => {
  const html = (status = 200): Response =>
    ({ ok: status < 400, status, json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')) }) as unknown as Response;

  it('rejects, and is no ApiError: the server refused nothing', async () => {
    const err = await unwrap(html()).catch((e: unknown) => e);
    expect(err).toEqual(new Error('malformed response'));
    expect(err).not.toBeInstanceOf(ApiError);
  });

  it('keeps the status of a failure whose body is not JSON', async () => {
    await expect(unwrap(html(502))).rejects.toMatchObject({ status: 502, message: 'request failed (502)', worded: false });
  });

  it('passes a JSON null through', async () => {
    await expect(unwrap({ ok: true, status: 200, json: () => Promise.resolve(null) } as Response)).resolves.toBeNull();
  });

  it.each([
    ['fetchArchivedRun', () => fetchArchivedRun('/abs/alpha', 'run-1')],
    ['readHeld', () => readHeld('/abs/alpha', '#5')]
  ])('%s rejects', async (_name, call) => {
    global.fetch = jest.fn(() => Promise.resolve(html())) as jest.Mock;
    await expect(call()).rejects.toThrow('malformed response');
  });
});

// Task 4: the archive listing and per-run detail calls RunsView (Task 6/7)
// builds on. Same direct, function-level coverage the live calls above get —
// a change to either call's shape fails here first rather than as a mystery
// in the (not-yet-written) hook or component suites that consume them.
describe('the orchestrator archive calls', () => {
  it('reads the archive listing from the same-origin API', async () => {
    const body: OrchestratorArchivePayload = { runs: [archiveRun()] };
    const calls = stub({ ok: true, body });
    await expect(fetchOrchestratorArchive()).resolves.toEqual(body);
    expect(calls[0].url).toBe('/api/orchestrator/archive');
    expect(calls[0].init).toEqual({ signal: expect.any(AbortSignal) });
  });

  // isOrchestratorArchivePayload's own comment in client/src/lib/agents.ts
  // explains why this shallow a check earns its place: RunsView (Task 6)
  // dereferences `runId`/`project`/`current`/`queue` on every row of every
  // run in this list, so a payload missing all four is exactly the "lies
  // quietly in hook state" risk the existing guards already exist to rule
  // out for the live-run payload — this is the same rationale applied to
  // the archive one.
  it('throws on a malformed archive payload', async () => {
    stub({ ok: true, body: { runs: [{}] } });
    await expect(fetchOrchestratorArchive()).rejects.toThrow('malformed');
  });

  // GET, with the query string the controller actually reads
  // (server/src/orchestrator/orchestrator.controller.ts's `archivedRun`) —
  // unlike fetchAgentPlan/startOrchestrate above, this one has no body to
  // put an absolute path in, so the query string IS the transport. The
  // space in the fixture project path is deliberate: it is what proves this
  // assertion is checking real `encodeURIComponent` output rather than a
  // literal `%20` that happened to be typed correctly by hand.
  it('hits the right URL for a single archived run', async () => {
    const calls = stub({ ok: true, body: fixture });
    await fetchArchivedRun('/tmp/my project', 'run-20260901-150701');
    const project = encodeURIComponent('/tmp/my project');
    const runId = encodeURIComponent('run-20260901-150701');
    expect(calls[0].url).toBe(`/api/orchestrator/archive/run?project=${project}&runId=${runId}`);
    expect(calls[0].init).toEqual({ signal: expect.any(AbortSignal) });
  });

  // No shape guard on this call (see fetchArchivedRun's own comment): the
  // response is rendered once by the pane that fetched it, and a 404 already
  // arrives as an ApiError via `unwrap` — this pins that path specifically,
  // the same way `startOrchestrate`'s own 409 case above pins ApiError for
  // the live-run call.
  it('surfaces a 404 as an ApiError with status 404', async () => {
    stub({ ok: false, status: 404, body: { error: 'not found' } });
    const err = await fetchArchivedRun('/abs/alpha', 'run-20260901-150701').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
  });
});

describe('sessionUrl', () => {
  it('builds the dashboard deep link', () => {
    expect(sessionUrl('http://127.0.0.1:5174', 'sess-1')).toBe('http://127.0.0.1:5174/?session=sess-1');
  });

  it('tolerates a trailing slash on the base', () => {
    expect(sessionUrl('http://dash/', 'sess-1')).toBe('http://dash/?session=sess-1');
  });

  it('encodes the id rather than interpolating it raw', () => {
    expect(sessionUrl('http://dash', 'a b&c')).toBe('http://dash/?session=a%20b%26c');
  });
});

// The Settings field's parse must accept exactly what `parseReviewConfig` (shared/agent.ts) accepts — a whole number within the exported bounds, no coercion —
// because a value the client sends and the server refuses fails the save with nothing on screen to say why. A number input lets a sign, a decimal point and
// an exponent through, so `Number(text)` alone would take `1.5` and `1e3`; the bounds rows read the constants, so moving a bound moves the row with it.
describe('parseSmallMaxLines', () => {
  it.each<[string, number | null]>([
    [String(REVIEW_SMALL_MAX_LINES_MIN), REVIEW_SMALL_MAX_LINES_MIN],
    [String(REVIEW_SMALL_MAX_LINES_MAX), REVIEW_SMALL_MAX_LINES_MAX],
    [' 300 ', 300],
    [String(REVIEW_SMALL_MAX_LINES_MIN - 1), null],
    [String(REVIEW_SMALL_MAX_LINES_MAX + 1), null],
    ['-1', null],
    ['1.5', null],
    ['1e3', null],
    ['', null],
    ['   ', null],
    ['12a', null]
  ])('parses %j as %p', (input, expected) => {
    expect(parseSmallMaxLines(input)).toBe(expected);
  });
});

// The cap's field has the same grammar over its own bounds; empty is "no cap", which is the field's business, so here it is not a number.
describe('parseMaxGroups', () => {
  it.each<[string, number | null]>([
    [String(REVIEW_MAX_GROUPS_MIN), REVIEW_MAX_GROUPS_MIN],
    [String(REVIEW_MAX_GROUPS_MAX), REVIEW_MAX_GROUPS_MAX],
    [' 4 ', 4],
    [String(REVIEW_MAX_GROUPS_MIN - 1), null],
    [String(REVIEW_MAX_GROUPS_MAX + 1), null],
    ['2.5', null],
    ['1e1', null],
    ['', null],
    ['abc', null]
  ])('parses %j as %p', (input, expected) => {
    expect(parseMaxGroups(input)).toBe(expected);
  });
});

// The pickers print the same words as the Run detail line (#533): every option but the unset one is a member of the shared list, in its order, labelled by
// the shared `reviewWord` — a local word map would pass the render suites until the day the two spellings drift, and this row is what catches it first.
describe('the Reviewer picker options', () => {
  it.each([
    ['model', REVIEW_MODEL_OPTIONS, REVIEW_MODELS, 'Agent default (Opus)'],
    ['effort', REVIEW_EFFORT_OPTIONS, REVIEW_EFFORTS, 'Default']
  ] as [string, { value: string; label: string }[], readonly string[], string][])('labels every %s option with reviewWord', (_n, options, members, unset) => {
    expect(options[0]).toEqual({ value: '', label: unset });
    const rest = options.slice(1);
    expect(rest.map((o) => o.value)).toEqual([...members]);
    for (const o of rest) expect(o.label).toBe(reviewWord(o.value));
  });
});

// The hint pastes `missing` verbatim, so a body without it must read as "no answer" rather than draw a snippet of nothing.
describe('fetchMergeCheck', () => {
  it.each([
    ['absent', { covered: false, source: null }],
    ['not a list', { covered: false, source: null, missing: 'Bash(git merge --no-ff *)' }],
    ['a list holding a non-string', { covered: false, source: null, missing: [1] }]
  ])('rejects a body whose missing is %s', async (_label, body) => {
    global.fetch = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response)) as jest.Mock;
    await expect(fetchMergeCheck('/p')).rejects.toThrow('malformed');
  });

  // A page newer than its server: an answer from before #1027 has no `blocked`, and that is a server that did not look, not a broken body
  // and not an answer of "no such rule".
  it('reads a body without blocked as not looked at (null), passes one through, and rejects a malformed one', async () => {
    const answer = (body: unknown): void => {
      global.fetch = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response)) as jest.Mock;
    };
    const old = { covered: false, source: null, missing: ['Bash(git merge --no-ff *)'] };
    answer(old);
    await expect(fetchMergeCheck('/p')).resolves.toEqual({ ...old, blocked: null, unread: [] });
    const now = { ...old, blocked: ['Bash(git merge *)'], unread: ['/home/me/.claude/settings.json'] };
    answer(now);
    await expect(fetchMergeCheck('/p')).resolves.toEqual(now);
    for (const blocked of ['Bash(git merge *)', [1]]) {
      answer({ ...now, blocked });
      await expect(fetchMergeCheck('/p')).rejects.toThrow('malformed');
    }
    for (const unread of [undefined, null, '/home/me/.claude/settings.json', [1]]) {
      answer({ ...now, unread });
      await expect(fetchMergeCheck('/p')).rejects.toThrow('malformed');
    }
  });
});

// The caller's signal — a poller's deadline (#758), or `useFetched`'s "nobody waits for this any more" (#915) — ends the request, not only the wait for it.
describe('the caller’s signal reaches the request', () => {
  it.each([
    ['fetchAgentsStatus', '/api/agents/status', (s: AbortSignal) => fetchAgentsStatus(s)],
    ['fetchOrchestratorRuns', '/api/orchestrator/runs', (s: AbortSignal) => fetchOrchestratorRuns(s)],
    ['fetchOrchestratorArchive', '/api/orchestrator/archive', (s: AbortSignal) => fetchOrchestratorArchive(s)],
    ['fetchArchivedRun', '/api/orchestrator/archive/run?project=%2Fp&runId=r-1', (s: AbortSignal) => fetchArchivedRun('/p', 'r-1', s)],
    ['readHeld', '/api/items/held?project=%2Fp&id=%237', (s: AbortSignal) => readHeld('/p', '#7', s)],
    ['fetchBranches', '/api/agents/branches?project=%2Fp', (s: AbortSignal) => fetchBranches('/p', s)],
    ['fetchMergeCheck', '/api/agents/merge-check?project=%2Fp', (s: AbortSignal) => fetchMergeCheck('/p', s)],
    ['fetchUncommitted', '/api/items/uncommitted?project=%2Fp&base=main', (s: AbortSignal) => fetchUncommitted('/p', 'main', s)]
  ])('%s', async (_name, url, read) => {
    await expectAbortReachesFetch(read, url);
  });
});
