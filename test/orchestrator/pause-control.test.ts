import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ControlFileUnreadableError,
  EffectiveStopError,
  clearPauseRequest,
  controlFile,
  controlHome,
  pauseRequestEffective,
  readPauseRequest,
  stopRequestEffective,
  writePauseRequest
} from '../../server/src/orchestrator/pause-control.util';

/**
 * pause-control.util.ts is the SECOND file this server writes (the watchdog
 * config was the first), and the only one a skill's own tool reads back —
 * `orchestrate.mjs` opens exactly this path at its two dispatch gates. That
 * makes two things worth pinning directly here rather than through the route
 * that calls them: the PATH, byte for byte, because the tool computes it
 * from its own duplicated copy of these two functions and a divergence would
 * be silent (a pause that simply never arrives), and the PREDICATE, because
 * both processes derive it independently and a disagreement means one of
 * them thinks a run is pausing while the other works on.
 *
 * Every case passes `env`/`root` explicitly, so nothing here mutates
 * `process.env` or touches the real control directory even by accident.
 */

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'bm-pause-control-'));
}

/** The minimum a run needs to be judged against — the same `Pick` the
 *  predicate itself takes, so a test can never hand it more context than
 *  the real caller has. */
function fakeRun(over: Partial<{ runId: string; startedAt: string; unpausedAt?: string }> = {}) {
  return { runId: 'run-20260905-100000', startedAt: '2026-09-05T10:00:00.000Z', ...over };
}

describe('controlHome', () => {
  it('defaults under the settings/ directory the compose mount makes writable', () => {
    expect(controlHome({})).toBe(join(homedir(), '.backlog-manager', 'settings', 'orchestrator-control'));
  });

  it('honours BM_ORCH_CONTROL_HOME, the escape hatch every test and the tool share', () => {
    expect(controlHome({ BM_ORCH_CONTROL_HOME: '/x' })).toBe('/x');
  });
});

describe('controlFile', () => {
  // The exact string `orchestrate.mjs`'s `controlFilePath` produces. A flat
  // file per project, encodeURIComponent-keyed like every other project key
  // in this system — pinned as a literal because the tool's copy is pinned
  // as a literal too, and two literals that disagree fail loudly where two
  // implementations that disagree would not.
  it('is one encodeURIComponent-keyed file per project, flat under the root', () => {
    expect(controlFile('/a/b', '/r')).toBe(join('/r', '%2Fa%2Fb.json'));
  });
});

describe('readPauseRequest', () => {
  it('answers null when no request has ever been written', () => {
    expect(readPauseRequest('/a/b', tempRoot())).toBeNull();
  });

  // Total by construction: this file is written by one process and read by
  // another, and a malformed one must never throw into a request handler or
  // wedge a run at its dispatch gate.
  it.each([
    ['unparseable JSON', 'not json'],
    ['no requestedAt', JSON.stringify({ runId: 'r' })],
    ['no runId', JSON.stringify({ requestedAt: '2026-09-05T11:00:00.000Z' })],
    ['a non-string runId', JSON.stringify({ runId: 1, requestedAt: '2026-09-05T11:00:00.000Z' })],
    ['an array', JSON.stringify([{ runId: 'r', requestedAt: '2026-09-05T11:00:00.000Z' }])]
  ])('answers null, without throwing, for %s', (_label, body) => {
    const root = tempRoot();
    writeFileSync(controlFile('/a/b', root), body);
    expect(readPauseRequest('/a/b', root)).toBeNull();
  });

  it('returns the request when the file is well-formed', () => {
    const root = tempRoot();
    const request = { runId: 'run-1', requestedAt: '2026-09-05T11:00:00.000Z' };
    writeFileSync(controlFile('/a/b', root), JSON.stringify(request));
    expect(readPauseRequest('/a/b', root)).toEqual(request);
  });

  it.each(['stop', 'pause'] as const)('carries a recognised kind %s through', (kind) => {
    const root = tempRoot();
    const request = { runId: 'run-1', requestedAt: '2026-09-05T11:00:00.000Z', kind };
    writeFileSync(controlFile('/a/b', root), JSON.stringify(request));
    expect(readPauseRequest('/a/b', root)).toEqual(request);
  });

  // An unrecognised `kind` is DROPPED, not a reason to refuse the file (pause-control.util.ts, readPauseRequest): refusing would turn a hand-edited
  // request into no request at all, cancelling something a person asked for. Dropped, it reads as the absent case — a pause — which is the safe
  // direction. `'STOP'` is here because the match is case-sensitive.
  it.each([
    ['resume', 'resume'],
    ['STOP', 'STOP'],
    ['42', 42],
    ['null', null]
  ])('drops an unrecognised kind %s and keeps the request', (_label, kind) => {
    const root = tempRoot();
    writeFileSync(controlFile('/a/b', root), JSON.stringify({ runId: 'run-1', requestedAt: '2026-09-05T11:00:00.000Z', kind }));
    const read = readPauseRequest('/a/b', root);
    expect(read).toEqual({ runId: 'run-1', requestedAt: '2026-09-05T11:00:00.000Z' });
    expect(read).not.toHaveProperty('kind');
  });
});

describe('pauseRequestEffective', () => {
  it('is false for no request at all', () => {
    expect(pauseRequestEffective(null, fakeRun())).toBe(false);
  });

  // The runId clause: a request that outlived the run it was made for must
  // never pause the NEXT run of the same project.
  it('is false for a request pinned to another run', () => {
    expect(pauseRequestEffective({ runId: 'run-other', requestedAt: '2026-09-05T11:00:00.000Z' }, fakeRun())).toBe(false);
  });

  it('is false for a request made before the run started', () => {
    expect(pauseRequestEffective({ runId: 'run-20260905-100000', requestedAt: '2026-09-05T09:00:00.000Z' }, fakeRun())).toBe(false);
  });

  it('is true for a request made after the run started, when it has never been resumed', () => {
    expect(pauseRequestEffective({ runId: 'run-20260905-100000', requestedAt: '2026-09-05T11:00:00.000Z' }, fakeRun())).toBe(true);
  });

  // `unpausedAt` outranks `startedAt` once it exists — this is what retires
  // the very request that paused the run, so a resumed run does not stop
  // itself again at its first dispatch gate.
  it('is false for a request the resume has already moved past', () => {
    const run = fakeRun({ unpausedAt: '2026-09-05T12:00:00.000Z' });
    expect(pauseRequestEffective({ runId: run.runId, requestedAt: '2026-09-05T11:00:00.000Z' }, run)).toBe(false);
  });

  it('is true for a request made after the resume', () => {
    const run = fakeRun({ unpausedAt: '2026-09-05T12:00:00.000Z' });
    expect(pauseRequestEffective({ runId: run.runId, requestedAt: '2026-09-05T13:00:00.000Z' }, run)).toBe(true);
  });

  it.each([
    ['an unparseable requestedAt', { runId: 'run-20260905-100000', requestedAt: 'yesterday' }, fakeRun()],
    ['an unparseable startedAt', { runId: 'run-20260905-100000', requestedAt: '2026-09-05T11:00:00.000Z' }, fakeRun({ startedAt: 'nonsense' })]
  ])('is false for %s', (_label, request, run) => {
    expect(pauseRequestEffective(request, run)).toBe(false);
  });
});

// The mirror of the block above. A stop refuses every stage transition and kills the live child, so each clause that says NO matters as much as the one yes.
describe('stopRequestEffective', () => {
  const stop = (requestedAt: string, runId = 'run-20260905-100000') => ({ runId, requestedAt, kind: 'stop' as const });
  const after = '2026-09-05T11:00:00.000Z';

  it('is true for a stop made against this run after it started', () => {
    expect(stopRequestEffective(stop(after), fakeRun())).toBe(true);
  });

  it.each([
    ['no request at all', null, fakeRun()],
    ['a pause', { runId: 'run-20260905-100000', requestedAt: after, kind: 'pause' as const }, fakeRun()],
    ['a request with no kind, which means a pause', { runId: 'run-20260905-100000', requestedAt: after }, fakeRun()],
    ['a stop pinned to another run', stop(after, 'run-other'), fakeRun()],
    ['a stop made before the run started', stop('2026-09-05T09:00:00.000Z'), fakeRun()],
    ['a stop made at the very instant the run started', stop('2026-09-05T10:00:00.000Z'), fakeRun()],
    ['a stop the resume has already moved past', stop(after), fakeRun({ unpausedAt: '2026-09-05T12:00:00.000Z' })],
    ['an unparseable requestedAt', stop('yesterday'), fakeRun()],
    ['an unparseable startedAt', stop(after), fakeRun({ startedAt: 'nonsense' })]
  ])('is false for %s', (_label, request, run) => {
    expect(stopRequestEffective(request, run)).toBe(false);
  });
});

describe('writePauseRequest / clearPauseRequest', () => {
  const RUN = fakeRun({ runId: 'run-1' });

  it('creates the directory and the file, and returns what it wrote', () => {
    const root = join(tempRoot(), 'nested');
    const now = new Date('2026-09-05T11:00:00.000Z');

    const result = writePauseRequest('/a/b', RUN, now, root);

    // `kind` is written even for a pause (bug-39): the absent-means-pause
    // default exists to READ files written before that key, not to go on
    // writing ambiguous ones.
    expect(result).toEqual({ runId: 'run-1', requestedAt: '2026-09-05T11:00:00.000Z', kind: 'pause' });
    expect(JSON.parse(readFileSync(controlFile('/a/b', root), 'utf8'))).toEqual(result);
  });

  // The atomic write's own guarantee, which is only a guarantee if the
  // rename actually happened: a leftover `.tmp` sibling means the temp file
  // was written and never swapped in, and the tool would read the old one.
  it('leaves no temp file behind', () => {
    const root = tempRoot();
    writePauseRequest('/a/b', RUN, new Date(), root);
    expect(readdirSync(root).filter((name) => name.includes('tmp'))).toEqual([]);
  });

  it('replaces an existing request rather than appending a second one', () => {
    const root = tempRoot();
    writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:00:00.000Z'), root);
    writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:05:00.000Z'), root);

    expect(readdirSync(root)).toHaveLength(1);
    expect(readPauseRequest('/a/b', root)?.requestedAt).toBe('2026-09-05T11:05:00.000Z');
  });

  it('removes the file, and is a no-op when there is nothing to remove', () => {
    const root = tempRoot();
    writePauseRequest('/a/b', RUN, new Date(), root);

    clearPauseRequest('/a/b', RUN, root);
    expect(existsSync(controlFile('/a/b', root))).toBe(false);
    expect(() => clearPauseRequest('/a/b', RUN, root)).not.toThrow();
  });

  // #877 — a resume removes the request it read, after a spawn that took seconds. The file has room for one, so whatever was written meanwhile replaced it.
  it('given a request, removes the file only while it still holds that one', () => {
    const root = tempRoot();
    const read = writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:00:00.000Z'), root);

    const stop = writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:00:00.000Z'), root, 'stop');
    clearPauseRequest('/a/b', RUN, root, read);
    expect(readPauseRequest('/a/b', root)).toEqual(stop);
    rmSync(controlFile('/a/b', root));

    const later = writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:00:05.000Z'), root);
    clearPauseRequest('/a/b', RUN, root, read);
    expect(readPauseRequest('/a/b', root)).toEqual(later);

    clearPauseRequest('/a/b', RUN, root, later);
    expect(existsSync(controlFile('/a/b', root))).toBe(false);
    expect(() => clearPauseRequest('/a/b', RUN, root, later)).not.toThrow();
  });

  // The rule lives in the writers, not in the route that first needed it: a later caller cannot un-end a run by not knowing about it.
  it('refuses to write a pause over, or clear, a stop this run must act on — and lets the stop route write', () => {
    const root = tempRoot();
    const stop = writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:00:00.000Z'), root, 'stop');

    expect(() => writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:05:00.000Z'), root)).toThrow(EffectiveStopError);
    expect(() => clearPauseRequest('/a/b', RUN, root)).toThrow(EffectiveStopError);
    expect(readPauseRequest('/a/b', root)).toEqual(stop);

    const again = writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:06:00.000Z'), root, 'stop');
    expect(readPauseRequest('/a/b', root)).toEqual(again);
  });

  // A link to itself: reading it fails (ELOOP) for root too, while the rename and the unlink of the two writers would both succeed and take the file away.
  it('refuses both over a file it cannot read, which may hold a stop, and leaves it there — the stop route still writes', () => {
    const root = tempRoot();
    const file = controlFile('/a/b', root);
    symlinkSync(file, file);

    expect(() => writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:05:00.000Z'), root)).toThrow(ControlFileUnreadableError);
    expect(() => clearPauseRequest('/a/b', RUN, root)).toThrow(ControlFileUnreadableError);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);

    const stop = writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:06:00.000Z'), root, 'stop');
    expect(readPauseRequest('/a/b', root)).toEqual(stop);
  });

  it('writes over, and clears, a file that reads but holds no request', () => {
    const root = tempRoot();
    const file = controlFile('/a/b', root);
    writeFileSync(file, '{ not json');
    clearPauseRequest('/a/b', RUN, root);
    expect(existsSync(file)).toBe(false);

    writeFileSync(file, '{ not json');
    const pause = writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:05:00.000Z'), root);
    expect(readPauseRequest('/a/b', root)).toEqual(pause);
  });

  it.each([
    ['an older run left', fakeRun({ runId: 'run-2' })],
    ['the run has since been resumed past', fakeRun({ runId: 'run-1', unpausedAt: '2026-09-05T12:00:00.000Z' })]
  ])('writes over, and clears, a stop %s', (_label, run) => {
    const root = tempRoot();
    const stop = () => writePauseRequest('/a/b', RUN, new Date('2026-09-05T11:00:00.000Z'), root, 'stop');

    stop();
    writePauseRequest('/a/b', run, new Date('2026-09-05T13:00:00.000Z'), root);
    expect(readPauseRequest('/a/b', root)).toMatchObject({ runId: run.runId, kind: 'pause' });

    stop();
    clearPauseRequest('/a/b', run, root);
    expect(existsSync(controlFile('/a/b', root))).toBe(false);
  });
});
