import { readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

/**
 * Source and behaviour guard on `test/helpers/env.ts`, the one place every jest suite gets its paths from. A path that file forgets is not a red anywhere: a
 * suite that writes it changes the developer's real `~/.backlog-manager` while passing, and one that only reads it answers from whatever that machine holds.
 * The tick, review and headless files were missing exactly that way (audit finding, 2026-12-23), so the names come from the server's source and not from a
 * list kept here.
 *
 * The credentials are the same kind of gap from the other side (#1044): `ConfigModule.forRoot` sets every key of the checkout's `.env` that does not EXIST in the
 * process, so a token env.ts does not blank, or one a suite deletes to say "no token", comes back as the developer's real one when the app is built. `''` exists,
 * and every reader takes it as absent.
 */

/* Defaulted with `||=`, where a suite's own value is meant to survive. env.ts overwrites every other one even when the shell exports it, because the exported
   value is the real one. */
const DEFAULTED = ['BM_ORCH_CONTROL_HOME'];

const TEST_DIR = join(__dirname, '..');
const SERVER_SRC = join(TEST_DIR, '..', 'server', 'src');

/* Files that may hold a token `delete`, each with its reason. */
const DELETE_ALLOWED: Record<string, string> = {
  'guards/env-isolation.test.ts': 'the sample spellings below, which prove the scan recognises each one; nothing here runs them'
};

/* Every spelling the suites have used, the loop included. */
const DELETE_SAMPLES = [
  'delete process.env[GITHUB_TOKEN_ENV];',
  'delete process.env.BM_GITHUB_TOKEN;',
  "delete process.env['BM_GITLAB_TOKEN'];",
  "for (const k of ['BM_JIRA_SITE', 'BM_JIRA_TOKEN']) delete process.env[k];"
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

/** Every `BM_*_TOKEN` name in `server/src`. The closing `\b` leaves out the `BM_AGENTS_TOKEN_` prefix, which a dashboard's name completes. */
function tokenNames(): string[] {
  const names = [...new Set(sourceFiles(SERVER_SRC).flatMap((file) => readFileSync(file, 'utf8').match(/\bBM_[A-Z_]+_TOKEN\b/g) ?? []))];
  // As in the path case below: an empty scan would pass both token cases.
  expect(names).toEqual(expect.arrayContaining(['BM_GITHUB_TOKEN', 'BM_JIRA_TOKEN', 'BM_GITLAB_TOKEN']));
  return names;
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

  it('blanks every BM_*_TOKEN variable server/src names, over whatever the shell exported', () => {
    const named = tokenNames();
    for (const name of named) process.env[name] = 'fake-exported-token';

    jest.isolateModules(() => {
      require('../helpers/env');
    });

    expect(named.filter((name) => process.env[name] !== '')).toEqual([]);
  });

  it('no file under test/ deletes one of those tokens: "no token" is an empty string, because forRoot refills a deleted key from .env', () => {
    const token = new RegExp(`\\b(?:GITHUB_TOKEN_ENV|${tokenNames().join('|')})\\b`);
    const deletesToken = (line: string): boolean => /\bdelete process\.env\b/.test(line) && token.test(line);
    expect(DELETE_SAMPLES.filter((line) => !deletesToken(line))).toEqual([]);

    const found = sourceFiles(TEST_DIR).flatMap((full) => {
      const file = relative(TEST_DIR, full).split(sep).join('/');
      return readFileSync(full, 'utf8')
        .split('\n')
        .flatMap((line, i) => (deletesToken(line) ? [{ file, at: `${file}:${i + 1}` }] : []));
    });
    // An exception nothing uses any more goes. This also proves the walk reached the files.
    expect(Object.keys(DELETE_ALLOWED).filter((file) => !found.some((f) => f.file === file))).toEqual([]);
    expect(found.filter((f) => !(f.file in DELETE_ALLOWED)).map((f) => f.at)).toEqual([]);
  });
});
