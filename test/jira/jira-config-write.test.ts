import {
  JIRA_JQL_MAX_CHARS,
  isJiraId,
  mintJiraId,
  normaliseRepoPath,
  parseBoardWrite,
  parseBuiltinModelsWrite,
  parseRepoDefaultsWrite,
  parseReposWrite,
  parseSkillOrder,
  parseSkillWrite
} from '../../server/src/jira/config.util';

// The pure half of the Jira writers: what each route's body is checked against before anything is stored. The merge itself (one entry, every other kept) is the
// repository's, against Mongo, in jira-config-repository.test.ts.

describe('parseBoardWrite', () => {
  const valid = { name: 'Payments', roots: ['PAY-1'], queries: [{ label: 'mine', jql: 'assignee = currentUser()' }], interval: '15s' };

  function bad(over: Record<string, unknown>, field: string): void {
    const r = parseBoardWrite({ ...valid, ...over });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(field);
  }

  it('round-trips a valid body, trimmed', () => {
    const r = parseBoardWrite({
      ...valid,
      name: '  Payments  ',
      roots: ['  PAY-1 '],
      queries: [{ id: 'q_deadbeef', label: ' mine ', jql: ' project = PAY ' }]
    });
    expect(r).toEqual({
      ok: true,
      value: { id: null, name: 'Payments', roots: ['PAY-1'], queries: [{ id: 'q_deadbeef', label: 'mine', jql: 'project = PAY' }], interval: '15s' }
    });
  });

  it('refuses a bad name, naming the field', () => {
    bad({ name: '' }, 'name');
    bad({ name: '   ' }, 'name');
    bad({ name: 'x'.repeat(81) }, 'name');
    expect(parseBoardWrite({ ...valid, name: 'x'.repeat(80) }).ok).toBe(true);
    expect(parseBoardWrite({ ...valid, name: undefined }).ok).toBe(false);
  });

  it('refuses an interval that is not a token', () => {
    bad({ interval: '2m' }, 'interval');
    bad({ interval: undefined }, 'interval');
  });

  it('refuses more than 20 roots and a root that is not an issue key', () => {
    bad({ roots: Array.from({ length: 21 }, (_, i) => `PAY-${i + 1}`) }, 'roots');
    expect(parseBoardWrite({ ...valid, roots: Array.from({ length: 20 }, (_, i) => `PAY-${i + 1}`) }).ok).toBe(true);
    bad({ roots: ['pay-1'] }, 'roots');
    bad({ roots: [7] }, 'roots');
    bad({ roots: 'PAY-1' }, 'roots');
  });

  it('reads a repeated root as one', () => {
    const r = parseBoardWrite({ ...valid, roots: ['PAY-1', 'PAY-1'] });
    expect(r.ok && r.value.roots).toEqual(['PAY-1']);
  });

  it('refuses more than 10 queries, an empty or long label, an empty or long jql', () => {
    const q = { label: 'l', jql: 'j' };
    bad({ queries: Array.from({ length: 11 }, () => q) }, 'queries');
    expect(parseBoardWrite({ ...valid, queries: Array.from({ length: 10 }, () => q) }).ok).toBe(true);
    bad({ queries: [{ label: '', jql: 'j' }] }, 'label');
    bad({ queries: [{ label: 'x'.repeat(81), jql: 'j' }] }, 'label');
    bad({ queries: [{ label: 'l', jql: '' }] }, 'jql');
    bad({ queries: [{ label: 'l', jql: 'j'.repeat(JIRA_JQL_MAX_CHARS + 1) }] }, 'jql');
    expect(parseBoardWrite({ ...valid, queries: [{ label: 'l', jql: 'j'.repeat(JIRA_JQL_MAX_CHARS) }] }).ok).toBe(true);
    bad({ queries: [null] }, 'queries');
  });

  it('refuses a board with no root and no query', () => {
    bad({ roots: [], queries: [] }, 'roots');
    expect(parseBoardWrite({ name: 'x', interval: '1m' }).ok).toBe(false);
    expect(parseBoardWrite({ name: 'x', interval: '1m', roots: ['PAY-1'] }).ok).toBe(true);
    expect(parseBoardWrite({ name: 'x', interval: '1m', queries: [{ label: 'l', jql: 'j' }] }).ok).toBe(true);
  });

  it('refuses a body that is not an object', () => {
    for (const body of [null, [], 'x', 7, undefined]) expect(parseBoardWrite(body).ok).toBe(false);
  });

  it('keeps an id as given, and refuses one that is not a string or null', () => {
    const r = parseBoardWrite({ ...valid, id: 'b_0000000z' });
    expect(r.ok && r.value.id).toBe('b_0000000z');
    const n = parseBoardWrite({ ...valid, id: null });
    expect(n.ok && n.value.id).toBeNull();
    bad({ id: 7 }, 'id');
    bad({ id: {} }, 'id');
    bad({ id: true }, 'id');
  });
});

describe('parseSkillWrite', () => {
  it('round-trips a valid body, trimmed, and keeps an id as given', () => {
    expect(parseSkillWrite({ name: '  Review  ', prompt: '  Review {key}\n' })).toEqual({ ok: true, value: { name: 'Review', prompt: 'Review {key}' } });
    expect(parseSkillWrite({ id: 's_00000001', name: 'n', prompt: 'p' })).toEqual({ ok: true, value: { id: 's_00000001', name: 'n', prompt: 'p' } });
    expect(parseSkillWrite({ id: null, name: 'n', prompt: 'p' })).toEqual({ ok: true, value: { name: 'n', prompt: 'p' } });
  });

  it('refuses a name that is empty, blank or over 60 trimmed characters, naming name, and takes exactly 60', () => {
    for (const name of ['', '   ', 'x'.repeat(61), 7, undefined]) {
      const r = parseSkillWrite({ name, prompt: 'p' });
      expect(r).toEqual({ ok: false, error: expect.stringContaining('name') });
    }
    expect(parseSkillWrite({ name: 'x'.repeat(60), prompt: 'p' }).ok).toBe(true);
    expect(parseSkillWrite({ name: `  ${'x'.repeat(60)}  `, prompt: 'p' }).ok).toBe(true);
  });

  it('refuses a prompt that is empty, blank or over 2 000 trimmed characters, naming prompt, and takes exactly 2 000', () => {
    for (const prompt of ['', '   ', 'x'.repeat(2001), 7, undefined]) {
      const r = parseSkillWrite({ name: 'n', prompt });
      expect(r).toEqual({ ok: false, error: expect.stringContaining('prompt') });
    }
    expect(parseSkillWrite({ name: 'n', prompt: 'x'.repeat(2000) }).ok).toBe(true);
  });

  it('takes group as optional: absent stays undefined, review is ok, and anything else is 400 group must be run or review', () => {
    const absent = parseSkillWrite({ name: 'n', prompt: 'p' });
    expect(absent).toEqual({ ok: true, value: { name: 'n', prompt: 'p' } });
    expect(parseSkillWrite({ name: 'n', prompt: 'p', group: 'review' })).toEqual({ ok: true, value: { name: 'n', prompt: 'p', group: 'review' } });
    for (const group of ['Review', '', 1]) {
      expect(parseSkillWrite({ name: 'n', prompt: 'p', group })).toEqual({ ok: false, error: 'group must be run or review' });
    }
  });

  it('takes model and effort as optional lists: a valid pair is kept, null, "" and absent leave no key, anything else is 400 naming the field', () => {
    expect(parseSkillWrite({ name: 'a', prompt: '/x', model: 'sonnet', effort: 'low' })).toEqual({
      ok: true,
      value: { name: 'a', prompt: '/x', model: 'sonnet', effort: 'low' }
    });
    for (const empty of [null, '', undefined]) {
      expect(parseSkillWrite({ name: 'a', prompt: '/x', model: empty, effort: empty })).toEqual({ ok: true, value: { name: 'a', prompt: '/x' } });
    }
    expect(parseSkillWrite({ name: 'a', prompt: '/x', model: 'gpt-4' })).toEqual({ ok: false, error: 'model must be one of opus, sonnet, haiku, fable' });
    expect(parseSkillWrite({ name: 'a', prompt: '/x', effort: 'huge' })).toEqual({ ok: false, error: 'effort must be one of low, medium, high, xhigh, max' });
    expect(parseSkillWrite({ name: 'a', prompt: '/x', model: 7 }).ok).toBe(false);
  });

  it('refuses a body that is not an object, and an id that is not a string or null, naming id', () => {
    expect(parseSkillWrite([])).toEqual({ ok: false, error: expect.stringContaining('object') });
    expect(parseSkillWrite(null).ok).toBe(false);
    expect(parseSkillWrite({ id: 7, name: 'n', prompt: 'p' })).toEqual({ ok: false, error: expect.stringContaining('id') });
  });
});

describe('parseSkillOrder', () => {
  it('accepts an array of non-empty strings, the empty one included', () => {
    expect(parseSkillOrder({ ids: ['s_00000001', 's_00000002'] })).toEqual({ ok: true, value: ['s_00000001', 's_00000002'] });
    expect(parseSkillOrder({ ids: [] })).toEqual({ ok: true, value: [] });
  });

  it.each([[{}], [{ ids: 's_00000001' }], [{ ids: [7] }], [{ ids: [''] }], [null]])('refuses %p with the array sentence', (body) => {
    expect(parseSkillOrder(body)).toEqual({ ok: false, error: 'ids must be an array of non-empty strings' });
  });

  it('refuses an id the body repeats, naming it', () => {
    expect(parseSkillOrder({ ids: ['s_00000001', 's_00000002', 's_00000001'] })).toEqual({ ok: false, error: 'ids holds s_00000001 twice' });
  });
});

// A user-set order (2026-11-17 skill-order spec): the seventh writer, and the first that rewrites the whole array's ORDER rather than merging one entry.
describe('normaliseRepoPath', () => {
  const home = '/Users/ada';

  it('expands ~, trims, and drops one trailing slash', () => {
    expect(normaliseRepoPath('~', home)).toBe('/Users/ada');
    expect(normaliseRepoPath('~/x/', home)).toBe('/Users/ada/x');
    expect(normaliseRepoPath('  /a/b/  ', home)).toBe('/a/b');
    expect(normaliseRepoPath('/', home)).toBe('/');
  });

  it('refuses everything that is not exactly one spelling', () => {
    for (const raw of ['/a//b', '/a/./b', '/a/../b', 'x/y', '~bob/x', '', '   ', '/a//', '//']) expect(normaliseRepoPath(raw, home)).toBeNull();
  });
});

describe('parseReposWrite', () => {
  const home = '/Users/ada';

  it('normalises and deduplicates after normalisation', () => {
    expect(parseReposWrite({ project: 'PAY', paths: ['/a/b', '/a/b/', '~/c'] }, home)).toEqual({
      ok: true,
      value: { project: 'PAY', paths: ['/a/b', '/Users/ada/c'] }
    });
  });

  it('refuses a project that is not a key, naming project', () => {
    for (const project of ['pay', 'P', 'PAY-1', 7, undefined]) {
      const r = parseReposWrite({ project, paths: [] }, home);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain('project');
    }
  });

  it('refuses more than 10 distinct paths, naming paths', () => {
    const r = parseReposWrite({ project: 'PAY', paths: Array.from({ length: 11 }, (_, i) => `/p${i}`) }, home);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('paths');
    expect(parseReposWrite({ project: 'PAY', paths: Array.from({ length: 10 }, (_, i) => `/p${i}`) }, home).ok).toBe(true);
    const notArray = parseReposWrite({ project: 'PAY', paths: '/a' }, home);
    expect(notArray.ok).toBe(false);
    if (!notArray.ok) expect(notArray.error).toContain('paths');
  });

  it('names a refused path as given', () => {
    expect(parseReposWrite({ project: 'PAY', paths: ['/a//b'] }, home)).toEqual({ ok: false, error: 'path must be absolute and normalised: /a//b' });
  });

  it('takes an empty list, and refuses a body that is not an object', () => {
    expect(parseReposWrite({ project: 'PAY', paths: [] }, home)).toEqual({ ok: true, value: { project: 'PAY', paths: [] } });
    for (const body of [null, [], 'x']) expect(parseReposWrite(body, home).ok).toBe(false);
  });
});

describe('mintJiraId', () => {
  it('mints ids of its own kind, all distinct', () => {
    expect(isJiraId('q', mintJiraId('q'))).toBe(true);
    expect(isJiraId('b', mintJiraId('b'))).toBe(true);
    expect(isJiraId('s', mintJiraId('s'))).toBe(true);
    expect(new Set(Array.from({ length: 1000 }, () => mintJiraId('q'))).size).toBe(1000);
  });
});

describe('parseRepoDefaultsWrite', () => {
  const home = '/Users/ada';
  const refuse = (body: unknown): string => {
    const r = parseRepoDefaultsWrite(body, home);
    expect(r.ok).toBe(false);
    return r.ok ? '' : r.error;
  };

  it('normalises the path and keeps both values, null for unset', () => {
    expect(parseRepoDefaultsWrite({ path: '~/x/', base: 'develop', namePattern: 'feature/{key}-{slug}' }, home)).toEqual({
      ok: true,
      value: { path: '/Users/ada/x', base: 'develop', namePattern: 'feature/{key}-{slug}' }
    });
    expect(parseRepoDefaultsWrite({ path: '/a', base: null, namePattern: null }, home)).toEqual({ ok: true, value: { path: '/a', base: null, namePattern: null } });
  });

  it('refuses a body that is not an object, and a path that is missing, blank, not a string or not normalisable', () => {
    expect(refuse([])).toBe('body must be a JSON object');
    for (const path of [undefined, '', '   ', 7, null]) expect(refuse({ path, base: null, namePattern: null })).toBe('path is required');
    expect(refuse({ path: '/a/../b', base: null, namePattern: null })).toContain('/a/../b');
  });

  it('refuses a base by Table A, naming base', () => {
    expect(refuse({ path: '/a', base: '', namePattern: null })).toBe('base is empty');
    expect(refuse({ path: '/a', base: 'a b', namePattern: null })).toBe('base may hold only A-Z a-z 0-9 . _ / -');
    expect(refuse({ path: '/a', base: '-x', namePattern: null })).toBe('base may not start with -');
    expect(refuse({ path: '/a', base: 'a'.repeat(201), namePattern: null })).toBe('base is longer than 200 characters');
  });

  // M1 (final review): the tool adds `origin/` itself, so a stored `origin/develop` made every Start exit 4.
  it('refuses a base with an origin/ prefix', () => {
    expect(refuse({ path: '/a', base: 'origin/develop', namePattern: null })).toBe('base is a branch name, without origin/');
  });

  it('refuses a pattern by Table E, naming namePattern', () => {
    expect(refuse({ path: '/a', base: null, namePattern: '{slug}' })).toBe('namePattern renders as sample-slug, which does not carry ABC-1');
    expect(refuse({ path: '/a', base: null, namePattern: '{foo}-{key}' })).toBe(
      'namePattern renders as {foo}-abc-1, which may hold only A-Z a-z 0-9 . _ / -'
    );
  });

  it('refuses a value that is neither a string nor null, a missing one included', () => {
    expect(refuse({ path: '/a', base: 7, namePattern: null })).toBe('base must be a string or null');
    expect(refuse({ path: '/a', namePattern: null })).toBe('base must be a string or null');
    expect(refuse({ path: '/a', base: null, namePattern: false })).toBe('namePattern must be a string or null');
    expect(refuse({ path: '/a', base: null })).toBe('namePattern must be a string or null');
  });
});


describe('parseBuiltinModelsWrite', () => {
  it('takes a built-in and a pair, null, "" and absent meaning unset, and answers only the keys that are set', () => {
    expect(parseBuiltinModelsWrite({ builtin: 'execute', model: 'opus', effort: null })).toEqual({ ok: true, value: { builtin: 'execute', model: 'opus' } });
    expect(parseBuiltinModelsWrite({ builtin: 'review', model: 'sonnet', effort: 'max' })).toEqual({
      ok: true,
      value: { builtin: 'review', model: 'sonnet', effort: 'max' }
    });
    for (const empty of [null, '', undefined]) {
      expect(parseBuiltinModelsWrite({ builtin: 'context', model: empty, effort: empty })).toEqual({ ok: true, value: { builtin: 'context' } });
    }
  });

  it('refuses a built-in that has no pair (reply, anything else), naming the three that do', () => {
    for (const builtin of ['reply', 'x', '', 7, null, undefined]) {
      expect(parseBuiltinModelsWrite({ builtin, model: null, effort: null })).toEqual({ ok: false, error: 'builtin must be execute, context or review' });
    }
  });

  it('refuses a model or effort outside the lists with the skills route\'s sentence, and a body that is not an object', () => {
    expect(parseBuiltinModelsWrite({ builtin: 'execute', model: 'gpt-4', effort: null })).toEqual({ ok: false, error: 'model must be one of opus, sonnet, haiku, fable' });
    expect(parseBuiltinModelsWrite({ builtin: 'execute', model: null, effort: 'huge' })).toEqual({
      ok: false,
      error: 'effort must be one of low, medium, high, xhigh, max'
    });
    expect(parseBuiltinModelsWrite({ builtin: 'execute', model: 7 }).ok).toBe(false);
    expect(parseBuiltinModelsWrite([]).ok).toBe(false);
    expect(parseBuiltinModelsWrite(null).ok).toBe(false);
  });
});
