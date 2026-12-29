import { DashboardsService } from '../../server/src/agents/dashboards/dashboards.service';
import type { DashboardsRepository } from '../../server/src/agents/dashboards/dashboards.repository';
import type { HomeAccountsService } from '../../server/src/agents/dashboards/home-accounts.service';
import { DispatchRecordsService } from '../../server/src/items/dispatch-records.service';
import { RemoteStartingService } from '../../server/src/orchestrator/remote-starting.service';
import { normaliseDashboards } from '../../server/src/agents/dashboards/dashboards-file.util';

/**
 * A dashboard entry whose URL is Home's own is a *local entry*: this machine again, on its own Claude account. The server builds it as a `home: true`
 * machine with its own id, label and pick, and Home's URL, token and budgets, so every `m.home` branch treats it as Home. Locality is judged per read against
 * Home's effective URL, so the same stored row flips between local and remote when `BM_AGENTS_URL` changes — with nothing migrated.
 */

const DOCKER_ENV = { BM_AGENTS: '1', BM_AGENTS_URL: 'http://host.docker.internal:4173', BM_AGENTS_TOKEN: 'home-token', BM_AGENTS_TOKEN_S: 's-token', BM_AGENTS_TOKEN_LINUX: 'linux-token' };

const linux = { name: 'Linux', url: 'http://linux:4173', bmUrl: 'http://linux:5177', host: 'linux', account: 'Pro' };
const local = { name: 'S', url: 'http://localhost:4173', accountId: 'acc-s', account: 'Secondary' };

function service(rows: unknown[]): DashboardsService {
  const repo = { read: async () => ({ source: 'stored' as const, value: normaliseDashboards({ dashboards: rows }) }) } as unknown as DashboardsRepository;
  return new DashboardsService(repo, {} as HomeAccountsService, new DispatchRecordsService(), new RemoteStartingService());
}

describe('a dashboard entry at Home’s address', () => {
  it('is built as this machine with its own pick, and Home’s url and token', async () => {
    const svc = service([linux, local]);
    const [home, l, s] = await svc.machines(DOCKER_ENV);
    expect(home.id).toBe('home');
    expect(l).toMatchObject({ id: 'Linux', home: false, host: 'linux', accountId: null, account: 'Pro' });
    expect(l.cfg).toMatchObject({ url: 'http://linux:4173', token: 'linux-token' });
    expect(s).toMatchObject({ id: 'S', label: 'S', home: true, host: null, bmUrl: null, accountId: 'acc-s', account: 'Secondary' });
    expect(s.cfg.url).toBe(home.cfg.url);
    expect(s.cfg.token).toBe('home-token');
  });

  it('is found by its id, and never by host', async () => {
    const svc = service([linux, local]);
    expect((await svc.machine('S', DOCKER_ENV))?.id).toBe('S');
    expect((await svc.machine('home', DOCKER_ENV))?.id).toBe('home');
    expect((await svc.machine(undefined, DOCKER_ENV))?.id).toBe('home');
    expect(await svc.byHost('S', DOCKER_ENV)).toEqual([]);
    expect((await svc.byHost('linux', DOCKER_ENV)).map((m) => m.id)).toEqual(['Linux']);
  });

  it('is marked local in the view, with its pick and Home’s token var', async () => {
    const view = await service([linux, local]).view(DOCKER_ENV);
    const [l, s] = view.dashboards;
    expect(s).toMatchObject({ name: 'S', local: true, accountId: 'acc-s', account: 'Secondary', tokenVar: 'BM_AGENTS_TOKEN', tokenSet: true });
    expect(l).toMatchObject({ name: 'Linux', local: false, accountId: null, account: 'Pro', tokenVar: 'BM_AGENTS_TOKEN_LINUX' });
  });

  it('reads a stored text account with no accountId as no pick (the entry saved before this change)', async () => {
    const old = { name: 'S', url: 'http://host.docker.internal:4173', bmUrl: 'http://host.docker.internal:5177', host: 'TimifySecondary', account: 'Timify Secondary' };
    const svc = service([old]);
    const s = (await svc.machines(DOCKER_ENV))[1];
    expect(s).toMatchObject({ home: true, accountId: null, account: null, host: null, bmUrl: null });
    const v = (await svc.view(DOCKER_ENV)).dashboards[0];
    expect(v.local).toBe(true);
    expect(v.accountId).toBeNull();
    expect(v).not.toHaveProperty('account');
  });

  it('turns remote, with its pick ignored but kept, when Home moves away; and local again when it moves back', async () => {
    const svc = service([local]);
    const away = { ...DOCKER_ENV, BM_AGENTS_URL: 'http://elsewhere:4173' };
    const s = (await svc.machines(away))[1];
    expect(s).toMatchObject({ home: false, accountId: null, account: null, host: 'S' });
    expect(s.cfg.token).toBe('s-token');
    const v = (await svc.view(away)).dashboards[0];
    expect(v.local).toBe(false);
    expect(v.accountId).toBeNull();
    expect(v).not.toHaveProperty('account');
    expect((await svc.machines(DOCKER_ENV))[1]).toMatchObject({ home: true, accountId: 'acc-s' });
  });

  it('is local at localhost:4173 when BM_AGENTS_URL is unset', async () => {
    const { BM_AGENTS_URL: _drop, ...unset } = DOCKER_ENV;
    expect((await service([local]).machines(unset))[1].home).toBe(true);
  });
});
