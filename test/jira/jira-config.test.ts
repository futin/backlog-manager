import { JIRA_ID_RE, JIRA_JQL_MAX_CHARS, JIRA_PROJECT_KEY_RE, isJiraId, jiraConfigFile } from '../../server/src/jira/config.util';
import { configFromRaw } from '../helpers/jira-config';

// The validators every stored entry still goes through (`configFromRaw` runs the real per-entry readers over file-shaped raw data, as the repository does for
// each stored document on read). The importer runs none of them — it places raw entries and only sends a key of the wrong kind to importUnplaced — so a
// whole-file case belongs in jira-config-repository's "the import", not here. Nothing here touches a file or the database.
// The reader warns once per dropped entry; each case that expects drops counts that warning rather than letting it litter the run.

let warn: jest.SpyInstance;
let current: unknown = {};

beforeEach(() => {
  current = {};
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
});

const EMPTY = { boards: [], repos: {}, repoDefaults: {}, skills: [], builtinModels: {} };

function put(value: unknown): void {
  current = typeof value === 'string' ? JSON.parse(value) : value;
}

const readJiraConfig = (): ReturnType<typeof configFromRaw> => configFromRaw(current);

const validBoard = {
  id: 'b_0123abcd',
  name: 'Sprint 42',
  roots: ['PAY-120'],
  queries: [{ id: 'q_0123abcd', label: 'mine', jql: 'assignee = currentUser()' }],
  interval: '1m'
};

describe('config entries — the file as a whole', () => {
  it('reads {} and a file with only unknown keys as empty', () => {
    put({});
    expect(readJiraConfig()).toEqual(EMPTY);
    put({ boards: [], other: 1 });
    expect(readJiraConfig()).toEqual(EMPTY);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads a full valid file back equal, arrays in file order', () => {
    const repos = { PAY: ['/w/payments-api', '/w/payments-web'] };
    const skills = [{ id: 's_0123abcd', name: 'Groom', prompt: '/jira-groom {key}', group: 'run' }];
    put({ boards: [validBoard], repos, skills });
    expect(readJiraConfig()).toEqual({ boards: [validBoard], repos, repoDefaults: {}, skills, builtinModels: {} });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('config entries — boards', () => {
  it('drops a bad entry and keeps its neighbours, defaulting an unknown or missing interval', () => {
    put({
      boards: [
        validBoard,
        { id: 'b_x', name: 'bad id' },
        'a string',
        null,
        { id: 'b_0000ffff', name: '', roots: [] },
        { id: 'b_0000aaaa', name: 'no interval', roots: ['PAY-1'], queries: [] },
        { ...validBoard, id: 'b_0000bbbb', interval: '2h' }
      ]
    });
    const { boards } = readJiraConfig();
    expect(boards.map((b) => [b.id, b.interval])).toEqual([
      ['b_0123abcd', '1m'],
      ['b_0000aaaa', '1m'],
      ['b_0000bbbb', '1m']
    ]);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it('keeps a valid interval other than the default', () => {
    put({ boards: [{ ...validBoard, interval: '15s' }] });
    expect(readJiraConfig().boards[0].interval).toBe('15s');
  });

  it('drops a bad root or query and keeps its board, even when both lists end empty', () => {
    put({
      boards: [
        {
          ...validBoard,
          roots: ['PAY-1', 'pay-2', 7, 'PAY-3'],
          queries: [
            { id: 'q_0123abcd', label: 'ok', jql: 'x' },
            { id: 'q_1', label: 'bad id', jql: 'x' },
            { id: 'q_0123abce', label: '', jql: 'x' },
            { id: 'q_0123abcf', label: 'no jql' }
          ]
        },
        { id: 'b_0000cccc', name: 'all bad', roots: ['nope'], queries: [{}] }
      ]
    });
    const { boards } = readJiraConfig();
    expect(boards[0].roots).toEqual(['PAY-1', 'PAY-3']);
    expect(boards[0].queries).toEqual([{ id: 'q_0123abcd', label: 'ok', jql: 'x' }]);
    expect(boards[1]).toEqual({ id: 'b_0000cccc', name: 'all bad', roots: [], queries: [], interval: '1m' });
  });

  it('reads a board whose roots or queries are missing or not arrays as having none', () => {
    put({ boards: [{ id: 'b_0000dddd', name: 'bare' }, { id: 'b_0000eeee', name: 'odd', roots: 'PAY-1', queries: {} }] });
    expect(readJiraConfig().boards.map((b) => [b.roots, b.queries])).toEqual([
      [[], []],
      [[], []]
    ]);
  });
});

describe('config entries — repos', () => {
  it('dedups, drops bad keys, non-arrays, non-string and empty paths, and emptied lists', () => {
    put({ repos: { PAY: ['/a', '/a', '/b'], 'bad key': ['/x'], OPS: '/y', AM: ['/z', 7, ''], EMPTY: [] } });
    expect(readJiraConfig().repos).toEqual({ PAY: ['/a', '/b'], AM: ['/z'] });
  });

  it('skips __proto__ as a key without touching the result prototype', () => {
    put('{ "repos": { "__proto__": ["/evil"], "PAY": ["/a"] } }');
    const { repos } = readJiraConfig();
    expect(repos).toEqual({ PAY: ['/a'] });
    expect(Object.getPrototypeOf(repos)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(repos, '__proto__')).toBe(false);
  });

  it('reads an array "repos" as none', () => {
    put({ repos: [] });
    expect(readJiraConfig().repos).toEqual({});
  });
});

describe('config entries — repoDefaults', () => {
  it('keeps a path with a base and a pattern, and one with only one of them', () => {
    const repoDefaults = {
      '/r': { base: 'develop', namePattern: 'feature/{key}-{slug}' },
      '/only-base': { base: 'release/1.2' },
      '/only-pattern': { namePattern: '{KEY}_{slug}' }
    };
    put({ repoDefaults });
    expect(readJiraConfig().repoDefaults).toEqual(repoDefaults);
    expect(warn).not.toHaveBeenCalled();
  });

  it('drops an entry whose key is not an absolute normalised path, warning once each', () => {
    put({
      repoDefaults: {
        relative: { base: 'develop' },
        '~/home': { base: 'develop' },
        '/a/': { base: 'develop' },
        '/a//b': { base: 'develop' },
        '/a/../b': { base: 'develop' },
        '/keep': { base: 'develop' }
      }
    });
    expect(readJiraConfig().repoDefaults).toEqual({ '/keep': { base: 'develop' } });
    expect(warn).toHaveBeenCalledTimes(5);
  });

  it('drops a pattern that fails Table E but keeps that entry\'s valid base, and the reverse', () => {
    put({ repoDefaults: { '/a': { base: 'develop', namePattern: '{slug}' }, '/b': { base: '-x', namePattern: '{key}-{slug}' } } });
    expect(readJiraConfig().repoDefaults).toEqual({ '/a': { base: 'develop' }, '/b': { namePattern: '{key}-{slug}' } });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('drops a hand-written origin/ base the write route would refuse, keeping that entry\'s pattern', () => {
    put({ repoDefaults: { '/a': { base: 'origin/develop', namePattern: '{key}-{slug}' } } });
    expect(readJiraConfig().repoDefaults).toEqual({ '/a': { namePattern: '{key}-{slug}' } });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('drops an entry left with no value, and one that is not an object, and a non-string value', () => {
    put({ repoDefaults: { '/a': { base: 'a b' }, '/b': 'develop', '/c': [], '/d': { base: 7, namePattern: null }, '/e': {}, '/f': { base: 'ok' } } });
    expect(readJiraConfig().repoDefaults).toEqual({ '/f': { base: 'ok' } });
  });

  it('skips __proto__ without touching the result prototype, and reads a non-object repoDefaults as none', () => {
    put('{ "repoDefaults": { "__proto__": { "base": "x" }, "/a": { "base": "develop" } } }');
    const { repoDefaults } = readJiraConfig();
    expect(repoDefaults).toEqual({ '/a': { base: 'develop' } });
    expect(Object.getPrototypeOf(repoDefaults)).toBe(Object.prototype);
    put({ repoDefaults: [] });
    expect(readJiraConfig().repoDefaults).toEqual({});
    put({ repoDefaults: 'x' });
    expect(readJiraConfig().repoDefaults).toEqual({});
  });
});

describe('config entries — skills', () => {
  it('keeps only a skill with a valid id, a name and a prompt, and reads a non-array as none', () => {
    put({
      skills: [
        { id: 's_0123abcd', name: 'ok', prompt: 'p' },
        { id: 's_0123abce', name: 'no prompt' },
        { id: 's_0123abcf', name: '', prompt: 'p' },
        { id: 'b_0123abcf', name: 'wrong kind', prompt: 'p' }
      ]
    });
    expect(readJiraConfig().skills).toEqual([{ id: 's_0123abcd', name: 'ok', prompt: 'p', group: 'run' }]);
    put({ skills: 'x' });
    expect(readJiraConfig().skills).toEqual([]);
  });

  it('reads an entry without a group as run, keeps review, and drops (warned) a group that is not run or review while its siblings stay', () => {
    put({
      skills: [
        { id: 's_0123abcd', name: 'old', prompt: 'p' },
        { id: 's_0123abce', name: 'rev', prompt: 'p', group: 'review' },
        { id: 's_0123abcf', name: 'bad word', prompt: 'p', group: 'x' },
        { id: 's_0123abc0', name: 'bad type', prompt: 'p', group: 3 },
        { id: 's_0123abc1', name: 'explicit', prompt: 'p', group: 'run' }
      ]
    });
    expect(readJiraConfig().skills.map((s) => [s.name, s.group])).toEqual([
      ['old', 'run'],
      ['rev', 'review'],
      ['explicit', 'run']
    ]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('keeps a stored model and effort, and reads one outside the lists (or of the wrong type) as absent while the skill stays, with no warning', () => {
    put({
      skills: [
        { id: 's_0123abcd', name: 'both', prompt: 'p', model: 'sonnet', effort: 'max' },
        { id: 's_0123abce', name: 'old alias', prompt: 'p', model: 'gpt-4', effort: 'max' },
        { id: 's_0123abcf', name: 'not a string', prompt: 'p', model: 7 }
      ]
    });
    expect(readJiraConfig().skills).toEqual([
      { id: 's_0123abcd', name: 'both', prompt: 'p', group: 'run', model: 'sonnet', effort: 'max' },
      { id: 's_0123abce', name: 'old alias', prompt: 'p', group: 'run', effort: 'max' },
      { id: 's_0123abcf', name: 'not a string', prompt: 'p', group: 'run' }
    ]);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('jiraConfigFile', () => {
  it('is BM_JIRA_FILE when set, else the settings file under the home directory', () => {
    expect(jiraConfigFile({ BM_JIRA_FILE: '/x/y.json' })).toBe('/x/y.json');
    expect(jiraConfigFile({})).toMatch(/\/\.backlog-manager\/settings\/jira\.json$/);
  });
});

describe('ids and keys', () => {
  it('isJiraId checks the prefix against the kind, so a q_ or s_ id never passes as a board id', () => {
    expect(isJiraId('b', 'b_0123abcd')).toBe(true);
    expect(isJiraId('q', 'q_0123abcd')).toBe(true);
    expect(isJiraId('s', 's_0123abcd')).toBe(true);
    expect(isJiraId('b', 'q_0123abcd')).toBe(false);
    expect(isJiraId('b', 's_0123abcd')).toBe(false);
    expect(isJiraId('q', 'b_0123abcd')).toBe(false);
    expect(isJiraId('s', 'b_0123abcd')).toBe(false);
  });

  it('isJiraId rejects the wrong shape and any non-string', () => {
    for (const bad of ['b_0123ABCD', 'b_0123abc', 'b_0123abcde', 'b_0123abcg', 'b0123abcd', ' b_0123abcd', 'b_0123abcd\n', '', 7, null, undefined, {}]) {
      expect(isJiraId('b', bad)).toBe(false);
    }
    expect(JIRA_ID_RE.test('x_0123abcd')).toBe(false);
  });

  it('JIRA_PROJECT_KEY_RE is an upper-case key of two characters or more', () => {
    for (const ok of ['PAY', 'AM', 'A1', 'P_1']) expect(JIRA_PROJECT_KEY_RE.test(ok)).toBe(true);
    for (const bad of ['A', 'pay', '1AB', 'PAY-1', 'bad key', '']) expect(JIRA_PROJECT_KEY_RE.test(bad)).toBe(false);
  });

  it('JIRA_JQL_MAX_CHARS is the one home of the JQL length cap', () => {
    expect(JIRA_JQL_MAX_CHARS).toBe(2000);
  });
});
