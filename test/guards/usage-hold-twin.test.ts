import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runMjs } from '../helpers/mjs-twin';

/**
 * The usage hold (#628) is read twice: `readUsageHold` in `skills/backlog-orchestrate/tools/orchestrate.mjs`, the files' one writer, and `readUsageHoldTwin`
 * in `skills/backlog-tick/tools/tick.mjs`, because one skill's tools import nothing from another's. A file the writer honours and the tick ignores starts a
 * session straight into the limit, recorded as a failure against the breaker; the reverse stops the machine's ticks over a file the orchestrator calls nothing.
 *
 * The tick's reader is not exported and the module runs its `main` on import, so its side is asked through the CLI: `decide --peek` in an empty files project
 * answers `idle` with the hold's `until`, or `idle` for some other reason. `--peek` takes no lock and writes nothing. The tool's side is the function itself,
 * at the path its own `usageHoldPath` gives. A red case means the copies disagree — change both, never only the side this suite reads.
 */
const REPO = join(__dirname, '..', '..');
const TICK = join(REPO, 'skills/backlog-tick/tools/tick.mjs');
const ACCOUNT = 'aaaaaaaa-0000-4000-8000-00000000000a';

const FUTURE = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const PAST = new Date(Date.now() - 60 * 1000).toISOString();
const hold = (over: Record<string, unknown> = {}): string => JSON.stringify({ until: FUTURE, source: {}, ...over });

/** `[name, the hold file's bytes, the `until` a tick waits for (`null`: no hold)]`. */
const CASES: Array<[string, string, string | null]> = [
  ['a whole hold', hold({ resetKnown: true, detectedAt: PAST, rateLimitType: 'five_hour', message: 'limit', source: { itemId: 'bug-3' } }), FUTURE],
  ['only the two required keys', hold(), FUTURE],
  // A past hold is returned by the tool's reader — its callers decide — and holds no tick.
  ['a past until', hold({ until: PAST }), null],
  ['not JSON', '{"until":', null],
  ['an array', `[${hold()}]`, null],
  ['a bare null', 'null', null],
  ['no until', JSON.stringify({ source: {} }), null],
  ['an until that is a number', hold({ until: 4102444800000 }), null],
  ['an until that is not a date', hold({ until: 'tomorrow' }), null],
  ['no source', JSON.stringify({ until: FUTURE }), null],
  ['a null source', hold({ source: null }), null],
  ['an array source', hold({ source: [] }), null],
  ['a string source', hold({ source: 'run-1' }), null]
];

/** The two names the writer files a hold under: the account's own, and the shared one for a login it cannot name. */
const ACCOUNTS: Array<[string, string | null]> = [
  ['the account’s own file', ACCOUNT],
  ['usage-hold.json', null]
];

const ALL = ACCOUNTS.flatMap(([file, account]) => CASES.map(([name, body, until]) => ({ name: `${file}: ${name}`, account, body, until })));

describe('the usage hold is read the same way by orchestrate.mjs and tick.mjs', () => {
  let base: string;
  let tool: Array<string | null>;
  const dir = (...parts: string[]): string => join(base, ...parts);

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'usage-hold-twin-'));
    mkdirSync(dir('project', 'backlog'), { recursive: true });
    spawnSync('git', ['-C', dir('project'), 'init', '-q', '-b', 'main']);
    mkdirSync(dir('user'));
    writeFileSync(dir('user', '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: ACCOUNT } }));
    tool = runMjs(
      { o: 'skills/backlog-orchestrate/tools/orchestrate.mjs' },
      `const fs = (await import('node:fs')).default;
       return input.cases.map(({ account, body }, i) => {
         process.env.BM_ORCH_HOME = input.base + '/orch-' + i;
         fs.mkdirSync(process.env.BM_ORCH_HOME);
         fs.writeFileSync(m.o.usageHoldPath(account), body);
         return m.o.readUsageHold(Date.now(), account)?.until ?? null;
       });`,
      { base, cases: ALL }
    );
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  /** The `until` a tick on `ACCOUNT` says it is held until, reading the hold directory the tool's side wrote for case `i`. */
  function tickHeldUntil(i: number): string | null {
    const r = spawnSync(process.execPath, [TICK, 'decide', '--peek'], {
      cwd: dir('project'),
      encoding: 'utf8',
      env: {
        ...process.env,
        BM_ORCH_HOME: dir(`orch-${i}`),
        BM_TICK_HOME: dir('tick'),
        BM_TICK_FILE: dir('tick.json'),
        BM_API_PORT: '1',
        HOME: dir('user'),
        CLAUDE_CONFIG_DIR: ''
      }
    });
    // 10 is a peek's "do not spawn": an empty project is idle whether or not anything holds it.
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 10, stderr: '' });
    const { reason } = JSON.parse(r.stdout) as { reason: string };
    return /^held: Claude usage limit until (.+)$/.exec(reason)?.[1] ?? null;
  }

  it.each(ALL.map((c, i) => [c.name, i] as const))('%s', (_name, i) => {
    const { until } = ALL[i];
    expect(tickHeldUntil(i)).toBe(until);
    const read = tool[i];
    expect(read !== null && Date.parse(read) > Date.now() ? read : null).toBe(until);
  });
});
