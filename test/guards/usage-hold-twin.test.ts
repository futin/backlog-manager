import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readHoldFiles } from '../../server/src/orchestrator/usage-hold.util';
import { ACCOUNT_A as OWN, ACCOUNT_B as OTHER } from '../helpers/accounts';
import { runMjs } from '../helpers/mjs-twin';

/**
 * The usage hold (#628) is read three times: `readUsageHold` in `skills/backlog-orchestrate/tools/orchestrate.mjs`, the files' one writer; `readUsageHoldTwin`
 * in `skills/backlog-tick/tools/tick-hold.mjs`, because one skill's tools import nothing from another's; and `readHoldFiles` in
 * `server/src/orchestrator/usage-hold.util.ts`, because the server imports nothing from a skill. A file the writer honours and the tick ignores starts a
 * session straight into the limit, recorded as a failure against the breaker; the reverse stops the machine's ticks over a file the orchestrator calls nothing; and a
 * server that disagrees with either shows a board nobody's work matches.
 *
 * The three differ ON PURPOSE, so the guard compares the question every caller asks — is this account held now, and until when — and not what each returns. The
 * orchestrator's reader gives a past hold back as it is (its callers decide) and reads one account's file; the others answer nothing for a past one and take
 * the later of the account's file and the shared one. So its answer counts as held only when `until` is after now, and the many-file table states its answer in
 * a column of its own. Every answer is written by hand, so a clause changed in all three goes red too. A red case means the copies disagree — change every
 * copy, never only the side this suite reads.
 *
 * That `decide` acts on what `readUsageHoldTwin` says is `tick.test.mjs`'s to prove, through the CLI.
 */
const ORCHESTRATE = 'skills/backlog-orchestrate/tools/orchestrate.mjs';
const TICK_HOLD = 'skills/backlog-tick/tools/tick-hold.mjs';
const REPO = join(__dirname, '..', '..');

// Fixed instants: every reader takes `nowMs`, so nothing here meets the real clock.
const NOW_ISO = '2027-01-15T07:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const PAST = '2027-01-15T06:59:00.000Z';
const SOON = '2027-01-15T08:00:00.000Z';
const LATER = '2027-01-15T09:00:00.000Z';

const SHARED = 'usage-hold.json';
const fileOf = (account: string | null): string => (account === null ? SHARED : `usage-hold-${account}.json`);
const hold = (over: Record<string, unknown> = {}): string => JSON.stringify({ until: SOON, source: {}, ...over });

/** `[name, the hold file's bytes (`null`: no file), the `until` the account is held to (`null`: not held)]`. */
const SHAPES: Array<[string, string | null, string | null]> = [
  ['a whole hold', hold({ resetKnown: true, detectedAt: PAST, rateLimitType: 'five_hour', message: 'limit', source: { itemId: 'bug-3' } }), SOON],
  ['only the two required keys', hold(), SOON],
  ['a past until', hold({ until: PAST }), null],
  ['an until equal to now', hold({ until: NOW_ISO }), null],
  ['an until that is not a date', hold({ until: 'soon' }), null],
  ['an until that is a small number', hold({ until: 5 }), null],
  // `Date.parse(2099)` is the year 2099, so only the string check refuses this one.
  ['an until that is a number and parses to a future date', hold({ until: 2099 }), null],
  ['no until', JSON.stringify({ source: {} }), null],
  ['no source', JSON.stringify({ until: SOON }), null],
  ['a null source', hold({ source: null }), null],
  ['an array source', hold({ source: [] }), null],
  ['a string source', hold({ source: 'run-1' }), null],
  ['an array', `[${hold()}]`, null],
  ['a bare null', 'null', null],
  ['broken JSON', '{"until":', null],
  ['no file', null, null]
];

interface Case {
  name: string;
  /** Whose hold is asked for; `null` is a process that cannot tell its own login. */
  account: string | null;
  files: Record<string, string>;
  orchestrate: string | null;
  /** The tick's answer and the server's, which are one rule. */
  readers: string | null;
}

const ONE_FILE: Case[] = [OWN, null].flatMap((account) =>
  SHAPES.map(([name, body, until]) => ({
    name: `${account === null ? 'usage-hold.json, no account known' : 'the account’s own file'}: ${name}`,
    account,
    files: body === null ? {} : { [fileOf(account)]: body },
    orchestrate: until,
    readers: until
  }))
);

const MANY_FILES: Case[] = [
  {
    name: 'the own file later than the shared one',
    account: OWN,
    files: { [fileOf(OWN)]: hold({ until: LATER }), [SHARED]: hold() },
    orchestrate: LATER,
    readers: LATER
  },
  {
    name: 'the shared file later than the own one',
    account: OWN,
    files: { [fileOf(OWN)]: hold(), [SHARED]: hold({ until: LATER }) },
    orchestrate: SOON,
    readers: LATER
  },
  { name: 'the shared file alone', account: OWN, files: { [SHARED]: hold() }, orchestrate: null, readers: SOON },
  { name: 'another account’s file alone', account: OWN, files: { [fileOf(OTHER)]: hold() }, orchestrate: null, readers: null },
  {
    name: 'no account known and two accounts’ files',
    account: null,
    files: { [fileOf(OWN)]: hold(), [fileOf(OTHER)]: hold({ until: LATER }) },
    orchestrate: null,
    readers: LATER
  },
  {
    name: 'no account known, and a later file whose name is not a hold’s',
    account: null,
    files: { [fileOf(OWN)]: hold(), '.usage-hold.json.12.ab.tmp': hold({ until: LATER }), 'usage-hold-a.b.json': hold({ until: LATER }) },
    orchestrate: null,
    readers: SOON
  }
];

const CASES = [...ONE_FILE, ...MANY_FILES];

/** `[name, the account written for, the published reset, the `until` every reader must report]`. No transcript exists, so the write dates itself by `NOW`. */
const WRITES: Array<[string, string | null, string | null, string]> = [
  ['the account’s own file', OWN, SOON, SOON],
  ['usage-hold.json', null, SOON, SOON],
  ['a limit that published no reset', OWN, null, '2027-01-15T07:30:00.000Z']
];

const LONG_ID = 'a'.repeat(65);
const login = (accountUuid: string): string => JSON.stringify({ oauthAccount: { accountUuid } });

/** `[name, the home's .claude.json, whether `CLAUDE_CONFIG_DIR` names an empty folder, the id]`. */
const LOGINS: Array<[string, string, boolean, string | null]> = [
  ['a valid id', login(OWN), false, OWN],
  ['no login', '{}', false, null],
  ['an id that would leave the directory', login('../x/y'), false, null],
  ['an id of 65 characters', login(LONG_ID), false, null],
  // The home's login is another account, so it is never the answer for a config folder that has none.
  ['a config folder with no login, over a home that has one', login(OWN), true, null]
];

describe('the usage hold is one rule in orchestrate.mjs, tick-hold.mjs and usage-hold.util.ts', () => {
  let base: string;
  let tools: Array<{ orchestrate: string | null; tick: string | null }>;
  let written: Array<{ orchestrate: string | null; tick: string | null }>;
  let ids: Array<{ orchestrate: string | null; tick: string | null }>;
  const ORCH_HOME = process.env.BM_ORCH_HOME;

  const caseHome = (i: number): string => join(base, `case-${i}`);
  const writeHome = (i: number): string => join(base, `write-${i}`);
  const configs = LOGINS.map(([, , configDir], i) => ({ home: `login-${i}`, config: configDir ? 'empty-config' : '' }));

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'usage-hold-twin-'));
    CASES.forEach(({ files }, i) => {
      mkdirSync(caseHome(i));
      for (const [name, body] of Object.entries(files)) writeFileSync(join(caseHome(i), name), body);
    });
    mkdirSync(join(base, 'empty-config'));
    LOGINS.forEach(([, body], i) => {
      mkdirSync(join(base, configs[i].home));
      writeFileSync(join(base, configs[i].home, '.claude.json'), body);
    });

    const out = runMjs<{ cases: typeof tools; writes: typeof written; ids: typeof ids }>(
      { o: ORCHESTRATE, t: TICK_HOLD },
      `const both = (home, account) => {
         process.env.BM_ORCH_HOME = home;
         const read = m.o.readUsageHold(input.now, account);
         return {
           orchestrate: read !== null && Date.parse(read.until) > input.now ? read.until : null,
           tick: m.t.readUsageHoldTwin(input.now, account)?.until ?? null
         };
       };
       return {
         cases: input.cases.map(({ home, account }) => both(home, account)),
         writes: input.writes.map(({ home, account, resetsAt }) => {
           process.env.BM_ORCH_HOME = home;
           m.o.writeUsageHold(
             { resetsAt, rateLimitType: 'five_hour', message: 'limit', transcript: home + '/none.jsonl', project: '/p', runId: 'run-1', itemId: 'bug-3' },
             input.now,
             account
           );
           return both(home, account);
         }),
         ids: input.logins.map((env) => ({ orchestrate: m.o.ownAccountUuid(env), tick: m.t.ownAccountUuid(env) }))
       };`,
      {
        now: NOW,
        cases: CASES.map(({ account }, i) => ({ home: caseHome(i), account })),
        writes: WRITES.map(([, account, resetsAt], i) => ({ home: writeHome(i), account, resetsAt })),
        logins: configs.map(({ home, config }) => ({ HOME: join(base, home), CLAUDE_CONFIG_DIR: config && join(base, config) }))
      }
    );
    tools = out.cases;
    written = out.writes;
    ids = out.ids;
  });

  afterEach(() => {
    if (ORCH_HOME === undefined) delete process.env.BM_ORCH_HOME;
    else process.env.BM_ORCH_HOME = ORCH_HOME;
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  function server(home: string, account: string | null): string | null {
    process.env.BM_ORCH_HOME = home;
    return readHoldFiles(account, NOW)?.until ?? null;
  }

  it.each(CASES.map((c, i) => [c.name, i] as const))('%s', (_name, i) => {
    const { account, orchestrate, readers } = CASES[i];
    expect({ ...tools[i], server: server(caseHome(i), account) }).toEqual({ orchestrate, tick: readers, server: readers });
  });

  // The case that catches a changed file SHAPE: the tables above are written by hand, so a key the writer renames would leave every one of them green.
  it.each(WRITES.map(([name], i) => [name, i] as const))('every reader reports what writeUsageHold wrote: %s', (_name, i) => {
    const [, account, , until] = WRITES[i];
    expect({ ...written[i], server: server(writeHome(i), account) }).toEqual({ orchestrate: until, tick: until, server: until });
  });

  it.each(LOGINS.map(([name], i) => [name, i] as const))('ownAccountUuid agrees: %s', (_name, i) => {
    const expected = LOGINS[i][3];
    expect(ids[i]).toEqual({ orchestrate: expected, tick: expected });
  });

  // The id names a file on both sides and a query string on the server's, so all three hold one pattern, read as text because none of them exports it.
  it.each([ORCHESTRATE, TICK_HOLD, 'server/src/settings/home-account.util.ts'])('the account id pattern in %s is the one rule', (file) => {
    const declared = /^const ACCOUNT_ID = (.+);$/m.exec(readFileSync(join(REPO, file), 'utf8'));
    expect(declared?.[1]).toBe('/^[A-Za-z0-9-]{1,64}$/');
  });
});
