import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { RUN_STALE_MS } from '../../shared/types';
import type { OrchestratorRun, RunStage } from '../../shared/types';
import rawFixture from '../fixtures/orchestrator-run.json';

// The fixture is authored as plain JSON (it is also loaded by the standalone
// orchestrate.mjs tool and by a later jest suite — see the fixture's own
// header comment once shared/types.ts exists), so TypeScript infers its
// shape from the literal JSON rather than from OrchestratorRun — string
// fields come back as `string`, not as the narrower `RunStage` etc. The
// assertion below is that translation, not a way to dodge real checking:
// every property this test or a consumer actually reads is still the real
// parsed JSON value, and the queue-stage case below is what catches a typo'd stage
// string that the assertion alone could never catch.
const fixture = rawFixture as OrchestratorRun;

describe('RUN_STALE_MS', () => {
  it('is fifteen minutes, in milliseconds', () => {
    expect(RUN_STALE_MS).toBe(900000);
  });
});

describe('the orchestrator-run fixture', () => {
  // Spelled out here, and held to the union by the compiler: `Record<RunStage, true>` fails the type check (ts-jest's, and `pnpm run typecheck`'s) for a
  // member this list lacks and for one it invents. The list was a bare array once and lost `branched` without anything going red. What the run-time case
  // below still catches is the other drift — a typo'd stage string in the fixture, which the `as` cast above can never see.
  const KNOWN_STAGES = Object.keys({
    pending: true,
    preflight: true,
    dispatched: true,
    inspecting: true,
    reviewing: true,
    fixing: true,
    verifying: true,
    merging: true,
    merged: true,
    branched: true,
    failed: true,
    skipped: true,
    'needs-answers': true,
    ungroomed: true,
    parked: true
  } satisfies Record<RunStage, true>);

  it('gives every queue item a stage from the known RunStage set', () => {
    expect(fixture.queue.length).toBeGreaterThan(0);
    for (const item of fixture.queue) {
      expect(KNOWN_STAGES).toContain(item.stage);
    }
  });

  // The fixture is the cross-language schema pin: the standalone .mjs tool loads the same file, so what is written there must be what a parser hands over.
  // Compared against the file's own TEXT, since a value that already came out of a parser round-trips whatever the file said. A key written twice (the
  // parser keeps the last one, silently) or a number not in its canonical spelling is lost on the way through; only whitespace and string escapes may differ.
  it('loses nothing of the file’s own text in a JSON.parse / JSON.stringify round trip', () => {
    const text = readFileSync(join(__dirname, '..', 'fixtures', 'orchestrator-run.json'), 'utf8');
    const written = text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (token) => (token.startsWith('"') ? JSON.stringify(JSON.parse(token)) : ''));
    expect(JSON.stringify(JSON.parse(text))).toBe(written);
  });
});
