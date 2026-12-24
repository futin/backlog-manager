import { parseOriginStamp, resolveOrigin, type OriginView } from '../../shared/pr-origin';

const stamp = (rest: string) => `<!-- backlog-manager:origin ${rest} -->`;

describe('parseOriginStamp', () => {
  it('parses a full stamp', () => {
    const body = `## What's new\n\n- x\n${stamp('session=s1 machine=linux item=3:s3')}\n`;
    expect(parseOriginStamp(body)).toEqual({ session: 's1', machine: 'linux', items: [{ id: '3', session: 's3' }] });
  });
  it('no machine', () => {
    expect(parseOriginStamp(stamp('session=s1'))).toEqual({ session: 's1', machine: null, items: [] });
  });
  it('last stamp wins', () => {
    expect(parseOriginStamp(`${stamp('session=old')}\n${stamp('session=new')}\n`)?.session).toBe('new');
  });
  it('inline-quoted stamp is ignored', () => {
    expect(parseOriginStamp(`see \`${stamp('session=s1')}\` for details\n`)).toBeNull();
  });
  it('stamp inside a fenced block is ignored', () => {
    expect(parseOriginStamp(`\`\`\`\n${stamp('session=s1')}\n\`\`\`\n`)).toBeNull();
  });
  it('a stamp after a closed fence counts', () => {
    expect(parseOriginStamp(`\`\`\`\nx\n\`\`\`\n${stamp('session=s1')}\n`)?.session).toBe('s1');
  });
  it('unknown keys are ignored', () => {
    expect(parseOriginStamp(stamp('session=s1 foo=bar'))).toEqual({ session: 's1', machine: null, items: [] });
  });
  it('rejects a session id with a slash', () => {
    expect(parseOriginStamp(stamp('session=a/b'))).toBeNull();
  });
  it('no session key', () => {
    expect(parseOriginStamp(stamp('machine=linux'))).toBeNull();
  });
  it('bad item is dropped, the rest kept', () => {
    expect(parseOriginStamp(stamp('session=s1 item=3:s/3 item=5:s5'))?.items).toEqual([{ id: '5', session: 's5' }]);
  });
  it('parser caps and dedupes items', () => {
    const keys = Array.from({ length: 51 }, (_, i) => `item=${i}:s${i}`);
    keys.push('item=7:other');
    const items = parseOriginStamp(stamp(`session=s1 ${keys.join(' ')}`))?.items ?? [];
    expect(items).toHaveLength(50);
    expect(items.find((i) => i.id === '7')?.session).toBe('s7');
  });
  it('duplicate session key voids', () => {
    expect(parseOriginStamp(stamp('session=a session=b'))).toBeNull();
  });
  it('duplicate machine key voids, both values valid', () => {
    expect(parseOriginStamp(stamp('session=s1 machine=a machine=b'))).toBeNull();
  });
  it('duplicate machine key voids, first value invalid', () => {
    expect(parseOriginStamp(stamp('session=s1 machine=a@b machine=b'))).toBeNull();
  });
  it('token with no = is ignored', () => {
    expect(parseOriginStamp(stamp('session=s1 junk machine=linux'))).toEqual({ session: 's1', machine: 'linux', items: [] });
  });
  it('invalid machine dropped, stamp kept', () => {
    expect(parseOriginStamp(stamp('session=s1 machine=a@b'))).toEqual({ session: 's1', machine: null, items: [] });
  });
  it('65-char item id dropped', () => {
    expect(parseOriginStamp(stamp(`session=s1 item=${'a'.repeat(65)}:s`))?.items).toEqual([]);
  });
  it('malformed last stamp voids', () => {
    expect(parseOriginStamp(`${stamp('session=ok')}\n${stamp('session=a/b')}\n`)).toBeNull();
  });
  it('null, empty and stamp-less bodies', () => {
    expect(parseOriginStamp(null)).toBeNull();
    expect(parseOriginStamp('')).toBeNull();
    expect(parseOriginStamp('## What\'s new\n- x\n')).toBeNull();
  });
});

describe('resolveOrigin', () => {
  const remotes = [
    { name: 'linux', host: 'box-l', url: 'http://linux.tail:5174' },
    { name: 'win', host: 'box-w', url: 'http://win.tail:5174' },
  ];
  const view = (machine: string | null, dashboards = remotes): OriginView => ({ home: { label: 'Home', machine }, dashboards });
  const origin = (machine: string | null) => ({ session: 's1', machine, items: [] });

  it('matches home by BM_MACHINE_NAME', () => {
    expect(resolveOrigin(origin('mac'), view('mac'))).toEqual({ kind: 'home', label: 'Home' });
  });
  it('matches a remote by host', () => {
    expect(resolveOrigin(origin('box-w'), view(null))).toEqual({ kind: 'remote', label: 'win', linkBase: 'http://win.tail:5174' });
  });
  it('matches a remote by name', () => {
    expect(resolveOrigin(origin('linux'), view(null))).toEqual({ kind: 'remote', label: 'linux', linkBase: 'http://linux.tail:5174' });
  });
  it('Home alone, no machine -> home', () => {
    expect(resolveOrigin(origin(null), view('mac', []))).toEqual({ kind: 'home', label: 'Home' });
  });
  it('Home alone, unmatched name -> null', () => {
    expect(resolveOrigin(origin('gone'), view('mac', []))).toBeNull();
  });
  it('absence never matches', () => {
    expect(resolveOrigin(origin(null), view(null))).toBeNull();
  });
  // A second entry of THIS machine (`local`) is not another dashboard: its sessions run on Home's dashboard and stamp Home's machine name, so a stamp is
  // never routed to it, and a stamp with no machine still reads as Home's when it is the only other row.
  describe('a second entry of this machine', () => {
    const S = { name: 'S', host: 'S', url: 'http://home.tail:5174', local: true };
    it('never routes a stamp to it, by host or by name', () => {
      expect(resolveOrigin(origin('S'), view(null, [S, ...remotes]))).toBeNull();
    });
    it("reads a stamp naming Home's machine as home beside it", () => {
      expect(resolveOrigin(origin('mac'), view('mac', [S]))).toEqual({ kind: 'home', label: 'Home' });
    });
    it('does not count as another dashboard: no machine with only local rows is home', () => {
      expect(resolveOrigin(origin(null), view('mac', [S]))).toEqual({ kind: 'home', label: 'Home' });
    });
    it('still routes a remote beside it', () => {
      expect(resolveOrigin(origin('linux'), view(null, [S, ...remotes]))).toEqual({ kind: 'remote', label: 'linux', linkBase: 'http://linux.tail:5174' });
    });
  });
  it('unmatched machine with remotes configured', () => {
    expect(resolveOrigin(origin('mac'), view(null))).toBeNull();
  });
  it('null view', () => {
    expect(resolveOrigin(origin('mac'), null)).toBeNull();
  });
});
