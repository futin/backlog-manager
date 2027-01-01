import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isPrMergeRepoName, prMergeFile, prMergeHome, readPrMergeFile } from '../../server/src/pr-merge/pr-merge.util';
import { runMjs } from '../helpers/mjs-twin';

/**
 * `settings/pr-merge.json` is read twice: by `skills/pr-resolve/tools/pr-merge-lib.mjs`, which decides what a run may do, and by
 * `server/src/pr-merge/pr-merge.util.ts`, which the board draws. A skill's `tools/` may not import `server/`, so the reader is copied, and this suite RUNS both
 * over the same files. A red case means the board shows rules the script does not follow: change both.
 */

const FULL = { enabled: true, repos: ['acme/web', 'acme/api'], mergeUnstarted: true, quietMinutes: 120, limit: 10, stuckHours: 48 };
const NAMES = ['acme/web', 'acme/my__lib.js', 'acme', 'acme/web/x', 'acme_x/web', 'name_corp/my-repo', ' acme/api', 'acme/..', 'acme/.', 'acme/...', '../web', '', 7,
  null];

// `null` is no file, and `{ dir: true }` a directory in the file's place.
const BODIES: Array<[string, string | null | { dir: true }]> = [
  ['no file', null],
  ['a directory', { dir: true }],
  ['a full file', JSON.stringify(FULL)],
  ['empty', ''],
  ['an array', '[]'],
  ['null', 'null'],
  ['a string', '"on"'],
  ['a number', '7'],
  ['not JSON', '{"enabled": true'],
  ['one key', JSON.stringify({ enabled: true })],
  ['no keys', '{}'],
  ['values outside their sets', JSON.stringify({ enabled: 'true', mergeUnstarted: 1, quietMinutes: 45, limit: 0, stuckHours: '24', repos: 'acme/web' })],
  ['limit too high', JSON.stringify({ limit: 11 })],
  ['limit a float', JSON.stringify({ limit: 2.5 })],
  ['limit a string', JSON.stringify({ limit: '3' })],
  ['low ends', JSON.stringify({ quietMinutes: 15, stuckHours: 6, limit: 1 })],
  ['high ends', JSON.stringify({ quietMinutes: 120, stuckHours: 48, limit: 10 })],
  ['middle rungs', JSON.stringify({ quietMinutes: 60, stuckHours: 12 })],
  ['stuckHours outside its set', JSON.stringify({ stuckHours: 36 })],
  ['two spellings of one repo', JSON.stringify({ repos: ['acme/web', 'Acme/Web'] })],
  ['repos to sift', JSON.stringify({ repos: [...NAMES, 'acme/web', 'Acme/Web'] })]
];

describe('pr-merge.json reads the same in pr-merge-lib.mjs and server/src/pr-merge/pr-merge.util.ts', () => {
  let dir: string;
  let files: string[];
  let tool: { reads: Array<{ source: string; config: unknown; error?: string }>; names: boolean[]; paths: string[][] };
  const ENVS: NodeJS.ProcessEnv[] = [{}, { BM_PR_MERGE_FILE: '/x/s.json', BM_PR_MERGE_HOME: '/x' }];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'pr-merge-twin-'));
    files = BODIES.map(([, body], i) => {
      const file = join(dir, `pr-merge-${i}.json`);
      if (typeof body === 'string') writeFileSync(file, body);
      else if (body !== null) mkdirSync(file);
      return file;
    });
    tool = runMjs(
      { lib: 'skills/pr-resolve/tools/pr-merge-lib.mjs' },
      `return {
         reads: input.files.map((f) => m.lib.readSettings(f)),
         names: input.names.map((n) => m.lib.isRepoName(n)),
         paths: input.envs.map((e) => [m.lib.prMergeFile(e), m.lib.prMergeHome(e)])
       };`,
      { files, names: NAMES, envs: ENVS }
    );
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each(BODIES.map((c, i) => [c[0], i] as const))('the readers agree: %s', (_name, i) => {
    const mine = readPrMergeFile(files[i]);
    const theirs = tool.reads[i];
    expect({ source: mine.source, config: mine.config, failed: mine.error !== undefined }).toEqual({
      source: theirs.source,
      config: theirs.config,
      failed: theirs.error !== undefined
    });
  });

  // Agreement alone would pass two readers that are wrong alike.
  it('reads two spellings of one repo as the first one', () => {
    const i = BODIES.findIndex(([name]) => name === 'two spellings of one repo');
    expect(readPrMergeFile(files[i]).config.repos).toEqual(['acme/web']);
  });

  it('takes an owner with an underscore, as a managed GitHub account has', () => {
    expect(isPrMergeRepoName('name_corp/my-repo')).toBe(true);
  });

  it('agrees on what a repo name is', () => {
    expect(NAMES.map(isPrMergeRepoName)).toEqual(tool.names);
  });

  it('agrees on where the file and the home are', () => {
    expect(ENVS.map((e) => [prMergeFile(e), prMergeHome(e)])).toEqual(tool.paths);
  });
});
