import { readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

/**
 * Source and behaviour guard on `test/helpers/env.ts`, the one place every jest suite gets its paths from. A path that file forgets is not a red anywhere: a
 * suite that writes it changes the developer's real `~/.backlog-manager` while passing, and one that only reads it answers from whatever that machine holds.
 * The tick, review and headless files were missing exactly that way (audit finding, 2026-12-23), so the names come from the server's source and not from a
 * list kept here.
 */

/* Defaulted with `||=`, where a suite's own value is meant to survive. env.ts overwrites every other one even when the shell exports it, because the exported
   value is the real one. */
const DEFAULTED = ['BM_ORCH_CONTROL_HOME'];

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

  it('points every BM_*_FILE and BM_*_HOME variable server/src names at a temp path, over whatever the shell exported', () => {
    const named = [...new Set(sourceFiles(SERVER_SRC).flatMap((file) => readFileSync(file, 'utf8').match(/\bBM_[A-Z_]+_(?:FILE|HOME)\b/g) ?? []))];
    // A scan that finds nothing passes vacuously, so one known name of each kind is asserted first.
    expect(named).toEqual(expect.arrayContaining(['BM_TICK_FILE', 'BM_ORCH_HOME', ...DEFAULTED]));
    for (const name of named) {
      if (DEFAULTED.includes(name)) delete process.env[name];
      else process.env[name] = join(sep, 'real', name);
    }

    jest.isolateModules(() => {
      require('../helpers/env');
    });

    expect(named.filter((name) => !process.env[name]?.startsWith(tmpdir() + sep))).toEqual([]);
  });
});
