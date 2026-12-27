import { readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

/**
 * Source and behaviour guard on `test/helpers/env.ts`, the one place every jest suite gets its paths from. A store the server writes and that file forgets is
 * not a red anywhere: the suites that write it today set their own path, and the next one that does not writes the developer's real `~/.backlog-manager` while
 * passing. The tick, review and headless files were missing exactly that way (audit finding, 2026-12-23).
 */

/* Variables env.ts overwrites even when the shell already exports them, because the exported value is the real one. */
const OVERWRITTEN = [
  'BM_TRACKER_SYNC_FILE',
  'BM_GITLAB_SYNC_FILE',
  'BM_JIRA_FILE',
  'BM_JIRA_LINKS_FILE',
  'BM_JIRA_MENTIONS_FILE',
  'BM_DASHBOARDS_FILE',
  'BM_WATCHDOG_FILE',
  'BM_TIMEZONE_FILE',
  'BM_TABLE_COLUMNS_FILE',
  'BM_REVIEW_FILE',
  'BM_HEADLESS_FILE',
  'BM_TICK_FILE',
  'BM_TICK_HOME'
];
/* Defaulted with `||=`: a suite's own value is meant to survive. */
const DEFAULTED = ['BM_ORCH_CONTROL_HOME'];
/* Read by the server and written by the skills alone, so env.ts may leave them: a suite that needs one points it at its own fixture. */
const READ_ONLY = ['BM_ORCH_HOME', 'BM_PR_RESOLVE_HOME', 'BM_REGISTRY_FILE', 'BM_RESOLVE_PARKED_HOME'];

const SERVER_SRC = join(__dirname, '..', '..', 'server', 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return name.endsWith('.ts') ? [full] : [];
  });
}

describe('env.ts isolation of the server’s files', () => {
  const saved = { ...process.env };
  afterAll(() => {
    process.env = saved;
  });

  it('points every one at a temp path, over whatever the shell exported', () => {
    for (const name of OVERWRITTEN) process.env[name] = join(sep, 'real', name);
    for (const name of DEFAULTED) delete process.env[name];

    jest.isolateModules(() => {
      require('../helpers/env');
    });

    const outside = [...OVERWRITTEN, ...DEFAULTED].filter((name) => !process.env[name]?.startsWith(tmpdir() + sep));
    expect(outside).toEqual([]);
  });

  it('accounts for every BM_*_FILE and BM_*_HOME variable server/src names', () => {
    const named = new Set(sourceFiles(SERVER_SRC).flatMap((file) => readFileSync(file, 'utf8').match(/\bBM_[A-Z_]+_(?:FILE|HOME)\b/g) ?? []));
    // A scan that finds nothing passes vacuously, so one known name is asserted first.
    expect(named).toContain('BM_TICK_FILE');
    const known = new Set([...OVERWRITTEN, ...DEFAULTED, ...READ_ONLY]);
    expect([...named].filter((name) => !known.has(name))).toEqual([]);
  });
});
