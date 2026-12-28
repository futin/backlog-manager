import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runMjs } from '../helpers/mjs-twin';

/**
 * #951: "is this session's process still running" is answered twice out of Claude Code's own registry (`<configDir>/sessions/<pid>.json`) —
 * `holdingSessionEvidence` in `skills/backlog/tools/backlog.mjs` (the original, behind `abort`) and `sessionProcessEvidence` in
 * `skills/backlog-orchestrate/tools/orchestrate.mjs`, behind `keepalive`, with `claudeConfigDir`, `procStartOf` and `registryEntryRunning` copied under it
 * because a skill's tools import nothing from another skill's. A copy that drifted would keep a dead driver's run reading as healthy (a reused pid taken for
 * the driver), or leave a long review uncovered (a live driver not found), and no other suite would notice.
 *
 * Two differences are deliberate and kept out of the comparison: the original's self-check, off here because the env it is handed names no session, and the
 * extra fields the copy returns (`entry`, and a `why` on `gone`). macOS has no `/proc`, so the child answers `/proc/<its own pid>/stat` itself — the running
 * pid of every case is the child's — which makes the start-time comparison run on both systems. A red case means the copies disagree: change BOTH.
 */
interface Evidence {
  state: string;
  file: string | null;
  isRunningPid: boolean | null;
  why: string | null;
}

/** A registry file. `pid: 'running'` is the child process itself, `'dead'` a process that has exited; `raw` writes those bytes instead of an entry. */
type RegistryFile = { name: string; sessionId?: string; pid?: 'running' | 'dead'; procStart?: string } | { name: string; raw: string };

interface Scenario {
  name: string;
  /** `null` is a config directory with no `sessions/` in it. */
  files: RegistryFile[] | null;
  /** The answer, stated by hand so a drift in the ORIGINAL goes red too, not only a disagreement between the two. */
  expected: Evidence;
}

/** The start time the child reports for its own pid, in field 22 of `/proc/<pid>/stat`. */
const STARTED = '4242';

const alive = (file: string): Evidence => ({ state: 'alive', file, isRunningPid: true, why: null });
const GONE: Evidence = { state: 'gone', file: null, isRunningPid: null, why: null };
const unknown = (why: string): Evidence => ({ state: 'unknown', file: null, isRunningPid: null, why });

const SCENARIOS: Scenario[] = [
  { name: 'a running entry', files: [{ name: 'a.json', sessionId: 'driver', pid: 'running', procStart: STARTED }], expected: alive('a.json') },
  { name: 'an entry whose pid is dead', files: [{ name: 'a.json', sessionId: 'driver', pid: 'dead', procStart: STARTED }], expected: GONE },
  { name: 'a running pid that started at another time', files: [{ name: 'a.json', sessionId: 'driver', pid: 'running', procStart: '999' }], expected: GONE },
  {
    name: 'a running pid whose procStart is a date string (macOS)',
    files: [{ name: 'a.json', sessionId: 'driver', pid: 'running', procStart: 'Sat Dec 27 10:00:00 2026' }],
    expected: alive('a.json')
  },
  { name: 'a running entry with no procStart at all', files: [{ name: 'a.json', sessionId: 'driver', pid: 'running' }], expected: alive('a.json') },
  {
    name: 'a dead entry beside a running one of the same session',
    files: [
      { name: 'a.json', sessionId: 'driver', pid: 'dead' },
      { name: 'b.json', sessionId: 'driver', pid: 'running', procStart: STARTED }
    ],
    expected: alive('b.json')
  },
  { name: 'no entry for the session', files: [{ name: 'a.json', sessionId: 'other', pid: 'running', procStart: STARTED }], expected: GONE },
  { name: 'an empty registry', files: [], expected: GONE },
  {
    name: 'an entry with no pid, beside a running one',
    files: [
      { name: 'a.json', sessionId: 'other' },
      { name: 'b.json', sessionId: 'driver', pid: 'running', procStart: STARTED }
    ],
    expected: unknown('<dir>/a.json carries no sessionId and pid this build understands')
  },
  { name: 'a file that is not JSON', files: [{ name: 'a.json', raw: '{"sessionId":' }], expected: unknown('<dir>/a.json could not be read as JSON') },
  { name: 'a file that is not *.json', files: [{ name: 'a.key', raw: 'not json' }], expected: GONE },
  { name: 'a missing directory', files: null, expected: unknown('<dir> could not be read') }
];

const BODY = `
  const fs = (await import('node:fs')).default;
  const path = (await import('node:path')).default;
  const { spawnSync } = await import('node:child_process');
  const dir = path.join(input.root, 'sessions');
  const pids = { running: process.pid, dead: spawnSync(process.execPath, ['-e', '']).pid };
  if (input.files !== null) {
    fs.mkdirSync(dir);
    for (const { name, raw, pid, ...entry } of input.files) {
      fs.writeFileSync(path.join(dir, name), raw ?? JSON.stringify({ ...entry, pid: pids[pid] }));
    }
  }
  const read = fs.readFileSync;
  fs.readFileSync = (file, ...rest) =>
    file === '/proc/' + process.pid + '/stat'
      ? process.pid + ' (node (a) b) S ' + Array.from({ length: 18 }, () => '0').join(' ') + ' ' + input.started + ' 0 0'
      : read(file, ...rest);
  const env = { CLAUDE_CONFIG_DIR: input.root };
  const seen = (e) => ({
    state: e.state,
    file: e.file === undefined ? null : path.relative(dir, e.file),
    isRunningPid: e.pid === undefined ? null : e.pid === process.pid,
    why: e.state === 'unknown' ? e.why.replaceAll(dir, '<dir>') : null
  });
  return { original: seen(m.backlog.holdingSessionEvidence('driver', env)), copy: seen(m.orchestrate.sessionProcessEvidence('driver', env)) };`;

function run(s: Scenario): { original: Evidence; copy: Evidence } {
  return runMjs({ backlog: 'skills/backlog/tools/backlog.mjs', orchestrate: 'skills/backlog-orchestrate/tools/orchestrate.mjs' }, BODY, {
    root: mkdtempSync(join(tmpdir(), 'session-registry-twin-')),
    files: s.files,
    started: STARTED
  });
}

describe('sessionProcessEvidence (backlog-orchestrate) twins holdingSessionEvidence (backlog)', () => {
  it.each(SCENARIOS.map((s) => [s.name, s] as const))('%s', (_name, s) => {
    const { original, copy } = run(s);
    expect(original).toEqual(s.expected);
    expect(copy).toEqual(original);
  });
});
