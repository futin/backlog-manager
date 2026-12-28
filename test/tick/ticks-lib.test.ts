import { fetchTicks, resetTicks, sortTickProjects, tickActivity, tickStrip, ticksLast24h, updateTickConfig } from '../../client/src/lib/ticks';
import type { TickConfig, TickProject, TickRecentEntry, TicksPayload } from '../../shared/types';
import { expectAbortReachesFetch } from '../helpers/abort-reaches-fetch';

/**
 * `client/src/lib/ticks.ts` — the Runs › Ticks page's derivations and its three fetchers. Fixture times are offsets from a `NOW` this suite pins itself (the
 * repo's "a fixture date is relative to the clock the assertion runs under" rule), so none of it can rot into the past.
 */

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const HOUR = 3_600_000;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

function entry(agoMs: number, outcome = 'ok', id = 'bug-1'): TickRecentEntry {
  return { at: ago(agoMs), id, kind: 'execute', outcome, reason: '' };
}

function proj(name: string, over: Partial<TickProject> = {}): TickProject {
  return { root: `/r/${name}`, name, lock: null, recent: [], ...over };
}

describe('sortTickProjects', () => {
  it('puts halted first, then ticking, then empty, then error — newest last tick first inside a group', () => {
    const haltedOlder = proj('halted-older', { halted: true, streak: 3, recent: [entry(5 * HOUR, 'failed')] });
    const haltedNewer = proj('halted-newer', { halted: true, streak: 3, recent: [entry(1 * HOUR, 'failed')] });
    const ticking = proj('ticking', { halted: false, streak: 0, recent: [entry(30 * 60_000)] });
    const empty = proj('empty');
    const broken = proj('broken', { error: 'state.json unreadable' });
    const sorted = sortTickProjects([broken, empty, ticking, haltedOlder, haltedNewer]);
    expect(sorted.map((p) => p.name)).toEqual(['halted-newer', 'halted-older', 'ticking', 'empty', 'broken']);
  });

  it('orders two ticking projects by newest last tick, newest first', () => {
    const a = proj('a', { recent: [entry(3 * HOUR)] });
    const b = proj('b', { recent: [entry(1 * HOUR)] });
    expect(sortTickProjects([a, b]).map((p) => p.name)).toEqual(['b', 'a']);
  });

  it('breaks ties by name — two empty rows, and two rows with the same last tick', () => {
    const at = entry(HOUR);
    expect(sortTickProjects([proj('zeta'), proj('alpha')]).map((p) => p.name)).toEqual(['alpha', 'zeta']);
    expect(sortTickProjects([proj('zeta', { recent: [at] }), proj('alpha', { recent: [at] })]).map((p) => p.name)).toEqual(['alpha', 'zeta']);
    expect(sortTickProjects([proj('zeta', { error: 'x' }), proj('alpha', { error: 'x' })]).map((p) => p.name)).toEqual(['alpha', 'zeta']);
  });

  it('does not mutate its input', () => {
    const input = [proj('b'), proj('a')];
    sortTickProjects(input);
    expect(input.map((p) => p.name)).toEqual(['b', 'a']);
  });

  it('sinks a project whose newest entry has an unparseable time below the ones that parse, rather than throwing', () => {
    const bad = proj('bad', { recent: [{ ...entry(HOUR), at: 'not a date' }] });
    const good = proj('good', { recent: [entry(10 * HOUR)] });
    expect(sortTickProjects([bad, good]).map((p) => p.name)).toEqual(['good', 'bad']);
  });
});

describe('tickActivity', () => {
  it('merges projects newest first, tagging each row with its project name and root', () => {
    const a = proj('a', { recent: [entry(1 * HOUR, 'ok', 'a-new'), entry(4 * HOUR, 'failed', 'a-old')] });
    const b = proj('b', { recent: [entry(2 * HOUR, 'ok', 'b-new'), entry(5 * HOUR, 'ok', 'b-old')] });
    const rows = tickActivity([a, b]);
    expect(rows.map((r) => r.id)).toEqual(['a-new', 'b-new', 'a-old', 'b-old']);
    expect(rows[1]).toMatchObject({ project: 'b', root: '/r/b', outcome: 'ok' });
  });

  it('caps at max', () => {
    const a = proj('a', { recent: [entry(1 * HOUR, 'ok', '1'), entry(4 * HOUR, 'ok', '3')] });
    const b = proj('b', { recent: [entry(2 * HOUR, 'ok', '2'), entry(5 * HOUR, 'ok', '4')] });
    expect(tickActivity([a, b], 3).map((r) => r.id)).toEqual(['1', '2', '3']);
  });

  it('defaults the cap to 50', () => {
    const many = proj('many', { recent: Array.from({ length: 80 }, (_, i) => entry(i * 60_000, 'ok', String(i))) });
    expect(tickActivity([many])).toHaveLength(50);
  });

  it('puts an unparseable time last instead of dropping or throwing', () => {
    const a = proj('a', { recent: [{ ...entry(HOUR), at: 'garbage', id: 'bad' }, entry(2 * HOUR, 'ok', 'good')] });
    expect(tickActivity([a]).map((r) => r.id)).toEqual(['good', 'bad']);
  });
});

describe('tickStrip', () => {
  const many = (n: number, outcome = 'ok'): TickProject => proj('p', { recent: Array.from({ length: n }, (_, i) => ({ ...entry(i * HOUR, outcome), id: `t${i}` })) });

  it('takes the newest twelve of fifty, oldest first, so the last cell is the newest entry', () => {
    const cells = tickStrip(many(50), NOW, 'UTC');
    expect(cells).toHaveLength(12);
    expect(cells[11].title).toContain('execute t0 ');
    expect(cells[0].title).toContain('execute t11 ');
  });

  it('draws only as many cells as there are entries', () => {
    expect(tickStrip(many(3), NOW, 'UTC')).toHaveLength(3);
    expect(tickStrip(many(0), NOW, 'UTC')).toEqual([]);
  });

  it('maps ok and failed to their tones and everything else to other', () => {
    const p = proj('p', { recent: [entry(3 * HOUR, 'skipped'), entry(2 * HOUR, 'failed'), entry(1 * HOUR, 'ok')] });
    expect(tickStrip(p, NOW, 'UTC').map((c) => c.tone)).toEqual(['ok', 'failed', 'other']);
  });

  it('titles a cell `<clock> · <kind> <id> · <outcome>`', () => {
    const at = '2026-11-05T19:45:00.000Z';
    const p = proj('p', { recent: [{ at, id: '#49', kind: 'execute', outcome: 'ok', reason: '' }] });
    expect(tickStrip(p, Date.parse('2026-11-05T21:00:00.000Z'), 'UTC')[0].title).toBe('19:45 · execute #49 · ok');
  });

  it('dates a cell that is not from today, so twelve cells spread over a month do not all read as this morning’s', () => {
    const at = '2026-11-05T19:45:00.000Z';
    const p = proj('p', { recent: [{ at, id: '#49', kind: 'execute', outcome: 'ok', reason: '' }] });
    expect(tickStrip(p, Date.parse('2026-11-08T12:00:00.000Z'), 'UTC')[0].title).toBe('Thu 19:45 · execute #49 · ok');
    expect(tickStrip(p, Date.parse('2026-11-30T12:00:00.000Z'), 'UTC')[0].title).toBe('5 nov 19:45 · execute #49 · ok');
  });
});

describe('ticksLast24h', () => {
  it('counts only entries newer than now - 24h, splitting ok and failed, and other outcomes only in total', () => {
    const a = proj('a', {
      recent: [entry(1 * HOUR, 'ok'), entry(2 * HOUR, 'failed'), entry(3 * HOUR, 'idle'), entry(24 * HOUR + 1, 'ok'), entry(30 * HOUR, 'failed')]
    });
    const b = proj('b', { recent: [entry(23 * HOUR, 'ok'), entry(25 * HOUR, 'ok')] });
    expect(ticksLast24h([a, b], NOW)).toEqual({ total: 4, ok: 2, failed: 1 });
  });

  it('excludes an entry exactly 24h old and ignores an unparseable time', () => {
    const a = proj('a', { recent: [entry(24 * HOUR, 'ok'), { ...entry(HOUR), at: 'nope' }] });
    expect(ticksLast24h([a], NOW)).toEqual({ total: 0, ok: 0, failed: 0 });
  });

  it('is zero for no projects', () => {
    expect(ticksLast24h([], NOW)).toEqual({ total: 0, ok: 0, failed: 0 });
  });
});

describe('fetchers', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  const payload: TicksPayload = { config: { haltAfter: 3, maxPlans: 3, maxPrs: 2, lowRiskAutoMerge: false, maxUsage: null, maxPoints: null, source: 'default' }, projects: [proj('a')] };
  function stub(body: unknown, ok = true, status = 200): jest.Mock {
    const fn = jest.fn(() => Promise.resolve({ ok, status, json: () => Promise.resolve(body) } as Response));
    global.fetch = fn as unknown as typeof fetch;
    return fn;
  }

  it.each([
    ['lacks lowRiskAutoMerge', undefined],
    ['carries "true"', 'true']
  ])('fetchTicks rejects a payload whose config %s', async (_l, v) => {
    const config = { ...payload.config, ...(v === undefined ? {} : { lowRiskAutoMerge: v }) } as Record<string, unknown>;
    if (v === undefined) delete config.lowRiskAutoMerge;
    stub({ ...payload, config });
    await expect(fetchTicks()).rejects.toThrow();
  });

  /**
   * The entrance's field table (#885): every field the payload's type requires, removed one at a time from a complete one. `Record<keyof …>` over the type is
   * the guard — a field added to `TickConfig` does not compile here until somebody says what a payload without it is, which is the step `maxUsage` skipped: the
   * card reads `maxUsage !== null`, so an answer without it drew the usage hold as switched on, with no value.
   */
  const CONFIG_WITHOUT: Record<keyof Omit<TickConfig, 'error'>, 'malformed'> = {
    haltAfter: 'malformed',
    maxPlans: 'malformed',
    maxPrs: 'malformed',
    lowRiskAutoMerge: 'malformed',
    maxUsage: 'malformed',
    maxPoints: 'malformed',
    source: 'malformed'
  };
  it.each(Object.keys(CONFIG_WITHOUT))('fetchTicks rejects a config without `%s`', async (key) => {
    const config = { ...payload.config } as Record<string, unknown>;
    delete config[key];
    stub({ ...payload, config });
    await expect(fetchTicks()).rejects.toThrow('malformed /api/ticks response');
  });

  /** The keys of `T` that are not optional — so a required field added to a project row needs an answer here, as one added to `TickConfig` does above. */
  type RequiredKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T];
  const PROJECT_WITHOUT: Record<RequiredKeys<TickProject>, 'malformed'> = {
    root: 'malformed',
    name: 'malformed',
    lock: 'malformed',
    recent: 'malformed'
  };
  it.each(Object.keys(PROJECT_WITHOUT))('fetchTicks rejects a project row without `%s`', async (key) => {
    const row = { ...proj('a') } as Record<string, unknown>;
    delete row[key];
    stub({ ...payload, projects: [row] });
    await expect(fetchTicks()).rejects.toThrow('malformed /api/ticks response');
  });

  it('fetchTicks takes a `maxUsage` that is a number or null, and rejects any other', async () => {
    for (const maxUsage of [80, null]) {
      const good = { ...payload, config: { ...payload.config, maxUsage } };
      stub(good);
      await expect(fetchTicks()).resolves.toEqual(good);
    }
    stub({ ...payload, config: { ...payload.config, maxUsage: '80' } });
    await expect(fetchTicks()).rejects.toThrow('malformed /api/ticks response');
  });

  it('fetchTicks takes a `maxPoints` that is a number or null, and rejects any other', async () => {
    for (const maxPoints of [5, null] as const) {
      const good = { ...payload, config: { ...payload.config, maxPoints } };
      stub(good);
      await expect(fetchTicks()).resolves.toEqual(good);
    }
    stub({ ...payload, config: { ...payload.config, maxPoints: '5' } });
    await expect(fetchTicks()).rejects.toThrow('malformed /api/ticks response');
  });

  it('fetchTicks GETs /api/ticks and returns the payload', async () => {
    const fn = stub(payload);
    await expect(fetchTicks()).resolves.toEqual(payload);
    // A signal and nothing else: still a plain GET.
    expect(fn).toHaveBeenCalledWith('/api/ticks', { signal: expect.any(AbortSignal) });
  });

  // The hook's half is in `test/board/poll-coalescing.test.tsx`.
  it('aborting the poller’s signal aborts the fetchTicks request (#804)', async () => {
    await expectAbortReachesFetch(fetchTicks, '/api/ticks');
  });

  it('updateTickConfig POSTs {haltAfter} as JSON', async () => {
    const fn = stub(payload);
    await updateTickConfig({ haltAfter: 5 });
    expect(fn).toHaveBeenCalledWith('/api/ticks/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ haltAfter: 5 }),
      signal: expect.any(AbortSignal)
    });
  });

  it('updateTickConfig posts exactly the keys it was given, so one pick never resends the other two numbers', async () => {
    const fn = stub(payload);
    await updateTickConfig({ maxPrs: 3 });
    expect((fn.mock.calls[0] as unknown as [string, RequestInit])[1].body).toBe('{"maxPrs":3}');
  });

  it('resetTicks POSTs {project} as JSON', async () => {
    const fn = stub(payload);
    await resetTicks('/r/a');
    expect(fn).toHaveBeenCalledWith('/api/ticks/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: '/r/a' }),
      signal: expect.any(AbortSignal)
    });
  });

  it('rejects a malformed body from all three', async () => {
    for (const bad of [
      null,
      {},
      { config: { haltAfter: 'x', source: 'file' }, projects: [] },
      { config: payload.config, projects: 'no' },
      { config: { ...payload.config, source: 'nope' }, projects: [] },
      // a server from before #378 sends no caps; the Settings card would bind its Selects to `undefined`
      { config: { haltAfter: 3, maxPrs: 2, source: 'file' }, projects: [] },
      { config: { haltAfter: 3, maxPlans: '3', maxPrs: 2, source: 'file' }, projects: [] },
      { config: { haltAfter: 3, maxPlans: 3, source: 'file' }, projects: [] }
    ]) {
      stub(bad);
      await expect(fetchTicks()).rejects.toThrow('malformed /api/ticks response');
      await expect(updateTickConfig({ haltAfter: 3 })).rejects.toThrow('malformed /api/ticks/config response');
      await expect(resetTicks('/r/a')).rejects.toThrow('malformed /api/ticks/reset response');
    }
  });

  it('rejects a project row missing its recent array or lock key shape', async () => {
    stub({ config: payload.config, projects: [{ root: '/r/a', name: 'a', lock: null }] });
    await expect(fetchTicks()).rejects.toThrow('malformed');
  });

  it("surfaces the server's own error wording on a non-2xx", async () => {
    stub({ error: 'haltAfter must be an integer' }, false, 400);
    await expect(updateTickConfig({ haltAfter: 3 })).rejects.toThrow('haltAfter must be an integer');
  });
});
