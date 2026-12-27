import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { controlFile, pauseRequestEffective, readPauseRequest, stopRequestEffective } from '../../server/src/orchestrator/pause-control.util';
import { runMjs } from '../helpers/mjs-twin';

/**
 * "Is this pause, or this stop, one the run must act on" is answered twice (task-17, bug-39): `pauseRequestEffective` and `stopRequestEffective`, with the
 * timeliness clauses they share, in `server/src/orchestrator/pause-control.util.ts` — which the board reads — and again in
 * `skills/backlog-orchestrate/tools/orchestrate.mjs`, which acts on it at the `stage` gates, in `watch` and in `abort`. A skill's `tools/` may not import from
 * `server/`, so the copy stays. A disagreement is a board saying a run is stopping while the run works on, or the reverse.
 *
 * Each case is one control FILE and one run, and each side reads the file with its own reader before asking its own predicates, so the two readers are held to
 * the same verdicts too (the server drops an unrecognised `kind`, the tool carries it through). The expected verdict is stated by hand, so a clause changed on
 * BOTH sides goes red as well. A red case means the copies disagree — change both, never only the side this suite reads.
 */
interface Verdict {
  pause: boolean;
  stop: boolean;
}

type Run = { runId: string; startedAt: string; unpausedAt?: string };

const at = (hour: number): string => `2026-09-05T${String(hour).padStart(2, '0')}:00:00.000Z`;
const RUN: Run = { runId: 'run-1', startedAt: at(10) };
const RESUMED: Run = { ...RUN, unpausedAt: at(12) };

const PAUSE: Verdict = { pause: true, stop: false };
const STOP: Verdict = { pause: false, stop: true };
const NEITHER: Verdict = { pause: false, stop: false };

const request = (over: Record<string, unknown> = {}): string => JSON.stringify({ runId: 'run-1', requestedAt: at(11), ...over });

/** `[name, the control file's bytes (`null`: no file), the run, the verdict]`. */
const CASES: Array<[string, string | null, Run, Verdict]> = [
  ['no file', null, RUN, NEITHER],
  ['not JSON', '{"runId":', RUN, NEITHER],
  ['an array', `[${request()}]`, RUN, NEITHER],
  ['an empty array', '[]', RUN, NEITHER],
  ['a bare null', 'null', RUN, NEITHER],
  ['no kind', request(), RUN, PAUSE],
  ['kind pause', request({ kind: 'pause' }), RUN, PAUSE],
  ['kind stop', request({ kind: 'stop' }), RUN, STOP],
  ['an unrecognised kind', request({ kind: 'STOP' }), RUN, PAUSE],
  ['a kind that is not a string', request({ kind: 42 }), RUN, PAUSE],
  ['no runId', JSON.stringify({ requestedAt: at(11), kind: 'stop' }), RUN, NEITHER],
  ['no requestedAt', JSON.stringify({ runId: 'run-1', kind: 'stop' }), RUN, NEITHER],
  ['a non-string requestedAt', request({ requestedAt: 4102444800000 }), RUN, NEITHER],
  ...(['pause', 'stop'] as const).flatMap((kind): Array<[string, string, Run, Verdict]> => {
    const yes = kind === 'stop' ? STOP : PAUSE;
    return [
      [`${kind} pinned to another run`, request({ kind, runId: 'run-2' }), RUN, NEITHER],
      [`${kind} before the run started`, request({ kind, requestedAt: at(9) }), RUN, NEITHER],
      [`${kind} at the instant the run started`, request({ kind, requestedAt: at(10) }), RUN, NEITHER],
      [`${kind} the resume has moved past`, request({ kind }), RESUMED, NEITHER],
      [`${kind} at the instant of the resume`, request({ kind, requestedAt: at(12) }), RESUMED, NEITHER],
      [`${kind} after the resume`, request({ kind, requestedAt: at(13) }), RESUMED, yes],
      [`${kind} with an unparseable requestedAt`, request({ kind, requestedAt: 'yesterday' }), RUN, NEITHER],
      [`${kind} against an unparseable startedAt`, request({ kind }), { ...RUN, startedAt: 'nonsense' }, NEITHER]
    ];
  })
];

describe('the pause and stop predicates are one rule in pause-control.util.ts and orchestrate.mjs', () => {
  let root: string;
  let tool: Verdict[];
  const project = (i: number): string => `/repo/case-${i}`;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'control-request-twin-'));
    CASES.forEach(([, body], i) => {
      if (body !== null) writeFileSync(controlFile(project(i), root), body);
    });
    tool = runMjs(
      { o: 'skills/backlog-orchestrate/tools/orchestrate.mjs' },
      `return input.map(([project, run]) => {
         const control = m.o.readPauseRequest(project);
         return { pause: m.o.pauseRequestEffective(control, run), stop: m.o.stopRequestEffective(control, run) };
       });`,
      CASES.map(([, , run], i) => [project(i), run]),
      { ...process.env, BM_ORCH_CONTROL_HOME: root }
    );
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each(CASES.map(([name], i) => [name, i] as const))('%s', (_name, i) => {
    const [, , run, expected] = CASES[i];
    const read = readPauseRequest(project(i), root);
    expect({ pause: pauseRequestEffective(read, run), stop: stopRequestEffective(read, run) }).toEqual(expected);
    expect(tool[i]).toEqual(expected);
  });
});
