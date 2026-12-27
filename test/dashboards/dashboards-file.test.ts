import {
  dashboardsFile,
  normaliseDashboards,
  normaliseOrder,
  tokenVar,
  validateEntry
} from '../../server/src/agents/dashboards/dashboards-file.util';
import { dashboardAccountProblem, dashboardLabelProblem } from '../../shared/types';
import { BAD_DASHBOARD_URLS } from '../helpers/bad-dashboard-urls';

const entry = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  url: `https://${name.toLowerCase()}.ts.net:4173`,
  bmUrl: `https://${name.toLowerCase()}.ts.net:4322`,
  host: `${name.toLowerCase()}-mac`,
  ...extra
});

describe('dashboardsFile / tokenVar', () => {
  it('BM_DASHBOARDS_FILE wins', () => {
    expect(dashboardsFile({ BM_DASHBOARDS_FILE: '/x/d.json' })).toBe('/x/d.json');
  });
  it('defaults under HOME/.backlog-manager/settings', () => {
    expect(dashboardsFile({ HOME: '/h' })).toBe('/h/.backlog-manager/settings/dashboards.json');
  });
  it('tokenVar uppercases the name', () => {
    expect(tokenVar('Pro')).toBe('BM_AGENTS_TOKEN_PRO');
    expect(tokenVar('studio2')).toBe('BM_AGENTS_TOKEN_STUDIO2');
    expect(tokenVar('linux_secondary')).toBe('BM_AGENTS_TOKEN_LINUX_SECONDARY');
  });
});

describe('normaliseDashboards', () => {
  it('an empty object is the default: home only, prefer, 80', () => {
    expect(normaliseDashboards({})).toEqual({ dashboards: [], order: ['home'], strategy: 'prefer', threshold: 80 });
  });

  it.each([
    ['"x"', 80],
    [0, 1],
    [250, 100],
    [55.5, 80]
  ])('threshold %p reads as %p', (raw, want) => {
    expect(normaliseDashboards({ dashboards: [], threshold: raw }).threshold).toBe(want);
  });

  it('an unknown strategy reads as prefer', () => {
    const obj = { dashboards: [], strategy: 'bogus' };
    expect(normaliseDashboards(obj).strategy).toBe('prefer');
  });

  it('completes a hand-edited entry that leaves out bmUrl and host with their defaults', () => {
    expect(normaliseDashboards({ dashboards: [{ name: 'Pro', url: 'http://pro.ts.net:4173' }] }).dashboards).toEqual([{ name: 'Pro', url: 'http://pro.ts.net:4173', bmUrl: 'http://pro.ts.net:5177', host: 'Pro' }]);
  });
  it('drops an entry that fails validation and keeps the rest', () => {
    const obj = { dashboards: [entry('Pro'), { name: '2bad' }, 'junk', entry('Studio')] };
    const v = normaliseDashboards(obj);
    expect(v.dashboards.map((d) => d.name)).toEqual(['Pro', 'Studio']);
  });

  it('keeps the first entry per lowercased name and drops the rest', () => {
    const obj = { dashboards: [entry('Pro'), entry('Studio'), { ...entry('pro'), host: 'other' }, entry('Pro')], order: ['pro', 'Studio'] };
    const v = normaliseDashboards(obj);
    expect(v.dashboards.map((d) => d.name)).toEqual(['Pro', 'Studio']);
    expect(v.dashboards[0].host).toBe('pro-mac');
    expect(v.order).toEqual(['Studio', 'home', 'Pro']);
  });

  it('keeps at most the first 8 valid entries', () => {
    const names = ['A1', 'B1', 'C1', 'D1', 'E1', 'F1', 'G1', 'H1', 'I1'];
    const obj = { dashboards: [{ name: '2bad' }, ...names.map((n) => entry(n))] };
    const v = normaliseDashboards(obj);
    expect(v.dashboards.map((d) => d.name)).toEqual(names.slice(0, 8));
    expect(v.order).toEqual(['home', ...names.slice(0, 8)]);
  });

  it('normalises home: label trimmed, empty account absent', () => {
    const obj = { dashboards: [], home: { label: '  Max  ', account: '   ', models: ['opus', 'gpt'] } };
    const v = normaliseDashboards(obj);
    expect(v.home).toEqual({ label: 'Max' });
  });

  it('a home label over 24 characters is dropped', () => {
    const obj = { dashboards: [], home: { label: 'x'.repeat(25), account: 'Max x5' } };
    expect(normaliseDashboards(obj).home).toEqual({ account: 'Max x5' });
  });

  it('keeps a valid home accountId', () => {
    expect(normaliseDashboards({ dashboards: [], home: { account: 'Second', accountId: 'bbbb-1' } }).home).toEqual({ account: 'Second', accountId: 'bbbb-1' });
  });

  it.each(['', 7, '../x', null])('drops a home accountId of %p and keeps the account beside it', (accountId) => {
    expect(normaliseDashboards({ dashboards: [], home: { account: 'Second', accountId } }).home).toEqual({ account: 'Second' });
  });

  it('reads order with unknown ids dropped and missing ones appended, home first', () => {
    const obj = { dashboards: [entry('Pro'), entry('Studio')], order: ['Pro', 'ghost'] };
    const v = normaliseDashboards(obj);
    expect(v.order).toEqual(['Pro', 'home', 'Studio']);
  });
});


describe('normaliseOrder', () => {
  it('drops unknown, appends missing in configured order with home first', () => {
    expect(normaliseOrder(['Pro', 'ghost'], ['Pro', 'Studio'])).toEqual(['Pro', 'home', 'Studio']);
  });
  it('absent order is home then configured', () => {
    expect(normaliseOrder(undefined, ['Pro', 'Studio'])).toEqual(['home', 'Pro', 'Studio']);
  });
  it('holds each id exactly once', () => {
    expect(normaliseOrder(['Pro', 'Pro', 'home', 'home'], ['Pro'])).toEqual(['Pro', 'home']);
  });
  it('home alone when nothing is configured', () => {
    expect(normaliseOrder(['x'], [])).toEqual(['home']);
  });
});

// #935: one rule each for the sheet, the route and the reader of the stored document; every caller trims first.
describe('dashboardLabelProblem / dashboardAccountProblem', () => {
  it.each([
    ['', 'label must be 1–24 characters'],
    ['a', null],
    ['a'.repeat(24), null],
    ['a'.repeat(25), 'label must be 1–24 characters']
  ])('label %p → %p', (label, want) => expect(dashboardLabelProblem(label)).toBe(want));

  it.each([
    ['', null],
    ['a'.repeat(40), null],
    ['a'.repeat(41), 'account must be at most 40 characters']
  ])('account %p → %p', (account, want) => expect(dashboardAccountProblem(account)).toBe(want));
});

describe('validateEntry', () => {
  it('keeps a well-formed accountId, drops a malformed one as a key and keeps the row, and reads null as absent', () => {
    expect(validateEntry({ name: 'S', url: 'http://x:1', accountId: 'd2786c5b-92eb' })).toMatchObject({ name: 'S', accountId: 'd2786c5b-92eb' });
    const bad = validateEntry({ name: 'S', url: 'http://x:1', accountId: 'bad id!' });
    expect(typeof bad).toBe('object');
    expect(bad).not.toHaveProperty('accountId');
    expect(validateEntry({ name: 'S', url: 'http://x:1', accountId: null })).not.toHaveProperty('accountId');
  });
  it('keeps enabled: false, the one value that switches an entry off', () => {
    expect(validateEntry({ name: 'S', url: 'http://x:1', enabled: false })).toMatchObject({ name: 'S', enabled: false });
  });

  it.each([true, 'false', 0, null])('drops an enabled of %p as a key and keeps the row, so it reads as on', (enabled) => {
    const row = validateEntry({ name: 'S', url: 'http://x:1', enabled });
    expect(row).toMatchObject({ name: 'S' });
    expect(row).not.toHaveProperty('enabled');
  });

  it('accepts a full entry and stores origins', () => {
    expect(
      validateEntry({
        ...entry('Pro'),
        url: 'https://a.ts.net:4173/x?y',
        bmUrl: 'http://b.ts.net:4322/#z',
        account: ' Pro ',
        models: ['opus'],
        efforts: ['low']
      })
    ).toEqual({
      name: 'Pro',
      url: 'https://a.ts.net:4173',
      bmUrl: 'http://b.ts.net:4322',
      host: 'pro-mac',
      account: 'Pro',
      models: ['opus'],
      efforts: ['low']
    });
  });
  it('url path and query are dropped', () => {
    const r = validateEntry({ ...entry('Pro'), url: 'https://a.ts.net:4173/x?y' });
    expect((r as { url: string }).url).toBe('https://a.ts.net:4173');
  });
  it('takes an underscore after the first letter', () => {
    expect(validateEntry({ ...entry('Pro'), name: 'linux_secondary' })).toMatchObject({ name: 'linux_secondary' });
  });
  it.each(['2pro', '_pro', 'pro-2', 'pro 2'])('rejects the name %p, which does not match the rule', (name) => {
    expect(validateEntry({ ...entry('Pro'), name })).toBe('name must match ^[A-Za-z][A-Za-z0-9_]{0,23}$');
  });
  it('rejects a name over 24 characters', () => {
    expect(validateEntry({ ...entry('Pro'), name: 'A'.repeat(25) })).toBe('name must match ^[A-Za-z][A-Za-z0-9_]{0,23}$');
  });
  it('reserves home in any case', () => {
    expect(validateEntry({ ...entry('Pro'), name: 'HOME' })).toBe('name "home" is reserved');
  });
  it.each(BAD_DASHBOARD_URLS)('rejects %p as a url and as a board url, in the sentences the sheet shows', (bad) => {
    expect(validateEntry({ ...entry('Pro'), url: bad })).toBe('url must be an http(s) origin');
    expect(validateEntry({ ...entry('Pro'), bmUrl: bad })).toBe('bmUrl must be an http(s) origin');
  });
  it('rejects a non-http(s) url', () => {
    expect(validateEntry({ ...entry('Pro'), url: 'ftp://a' })).toBe('url must be an http(s) origin');
  });
  it('rejects a non-http(s) bmUrl', () => {
    expect(validateEntry({ ...entry('Pro'), bmUrl: 'not a url' })).toBe('bmUrl must be an http(s) origin');
  });
  it('rejects a host with whitespace', () => {
    expect(validateEntry({ ...entry('Pro'), host: 'a b' })).toBe('host must be 1–64 characters with no whitespace');
  });
  it('stores the name as the host when host is absent, null, empty or whitespace', () => {
    const { host: _host, ...noHost } = entry('Pro');
    for (const body of [noHost, { ...noHost, host: null }, { ...noHost, host: '' }, { ...noHost, host: '  ' }])
      expect((validateEntry(body) as { host: string }).host).toBe('Pro');
  });
  it('stores the dashboard host on http :5177 as bmUrl when bmUrl is absent, null, empty or whitespace — an https url too', () => {
    const { bmUrl: _bmUrl, ...noBoard } = entry('Pro');
    for (const body of [noBoard, { ...noBoard, bmUrl: null }, { ...noBoard, bmUrl: '' }, { ...noBoard, bmUrl: ' ' }])
      expect((validateEntry(body) as { bmUrl: string }).bmUrl).toBe('http://pro.ts.net:5177');
    expect((validateEntry({ ...noBoard, url: 'http://[fd7a::1]:4173' }) as { bmUrl: string }).bmUrl).toBe('http://[fd7a::1]:5177');
  });
  it('name + url alone is a whole entry', () => {
    expect(validateEntry({ name: 'Pro', url: 'http://pro.tail1.ts.net:4173' })).toEqual({
      name: 'Pro',
      url: 'http://pro.tail1.ts.net:4173',
      bmUrl: 'http://pro.tail1.ts.net:5177',
      host: 'Pro'
    });
  });
  it('an explicit bmUrl or host still wins over its default', () => {
    expect(validateEntry({ name: 'Pro', url: 'http://a:4173', bmUrl: 'http://b:6000', host: 'pro-mac' })).toMatchObject({
      bmUrl: 'http://b:6000',
      host: 'pro-mac'
    });
  });
  it('rejects a model outside the list', () => {
    expect(validateEntry({ ...entry('Pro'), models: ['gpt'] })).toBe('models must be a non-empty subset of opus, sonnet, haiku, fable');
  });
  it('rejects an empty models list', () => {
    expect(validateEntry({ ...entry('Pro'), models: [] })).toBe('models must be a non-empty subset of opus, sonnet, haiku, fable');
  });
  it('rejects an effort outside the list', () => {
    expect(validateEntry({ ...entry('Pro'), efforts: ['extreme'] })).toBe('efforts must be a non-empty subset of low, medium, high, xhigh, max');
  });
  it('rejects an account over 40 characters', () => {
    expect(validateEntry({ ...entry('Pro'), account: 'a'.repeat(41) })).toBe('account must be at most 40 characters');
  });
  it('rejects a body that is not an object', () => {
    expect(validateEntry(null)).toBe('entry must be an object');
    expect(validateEntry([])).toBe('entry must be an object');
  });
});
