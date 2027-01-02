import { HttpException, Injectable } from '@nestjs/common';

import { EFFORTS, MODELS } from '../../../../shared/agent';
import {
  DASHBOARD_ACCOUNT_MAX,
  DASHBOARD_MAX_REMOTES,
  DASHBOARD_THRESHOLD_LIMITS,
  dashboardAccountProblem,
  dashboardLabelProblem
} from '../../../../shared/types';
import type {
  DashboardEnabledWrite,
  DashboardEntry,
  DashboardEntryInput,
  DashboardEntryWrite,
  DashboardHomePatch,
  DashboardNameRequest,
  DashboardSettingsPatch,
  DashboardsFile,
  DashboardsView,
  HomeEntry,
  SuggestStrategy,
  Unchecked
} from '../../../../shared/types';
import { readAgentsConfig, type AgentsConfig } from '../config.util';
import {
  DEFAULT_STRATEGY,
  DEFAULT_THRESHOLD,
  HOME_ID,
  STRATEGIES,
  dashboardsFile,
  keptRows,
  normaliseOrder,
  subsetOf,
  tokenVar,
  validateEntry
} from './dashboards-file.util';
import { isAccountId } from '../../settings/home-account.util';
import { isThisMachine } from '../../../../shared/local-dashboard';
import { DispatchRecordsService } from '../../items/dispatch-records.service';
import { RemoteStartingService } from '../../orchestrator/remote-starting.service';
import { DashboardsRepository } from './dashboards.repository';
import { HomeAccountsService } from './home-accounts.service';

/**
 * One machine a launch can be sent to, as every later server task sees it: home (this machine, id `home`, the dashboard `BM_AGENTS_URL` names) or a remote (id =
 * its `name`). `cfg` is the AgentsConfig a call to that machine's dashboard is made THROUGH — the same shape every existing spawn/stop call already takes, so a
 * remote launch is the home launch with a different `cfg` and nothing else forked. `host` and `bmUrl` are a remote's only (home has neither: its claims carry
 * this machine's own identity and its board is this one). `accountId` is home's only: the Claude account picked for this board's launches, which `account` then
 * names; `null` is the dashboard's own default, and a remote's is always `null` because its label is free text. A LOCAL entry — a row whose url is Home's own
 * (`isThisMachine`) — is this machine again: `home: true` with its own id, label and `accountId`, Home's `cfg` (url and token), and no `host` or `bmUrl`, so
 * every `m.home` branch launches, budgets and stops it as Home; only the places that need "the one Home entry" look at `id`. `models` / `efforts` are what that account can run, the whole list when the entry does not narrow it.
 *
 * The pick is stored here and not set on the dashboard, so that picking one never changes the default the dashboard's own sessions and the scheduled ticks run
 * on.
 */
export interface Machine {
  id: string;
  label: string;
  home: boolean;
  host: string | null;
  account: string | null;
  accountId: string | null;
  models: string[];
  efforts: string[];
  /**
   * Switched off in Settings › Dashboards: the offers, the machines read and a launch leave it alone. The list keeps it, because a Stop has to reach a session
   * that already runs there. Not `cfg.enabled`, which is `BM_AGENTS` and the same for every machine: folding the two would tell a person to set an environment
   * variable for a switch they pressed themselves. Always false for Home, which has no switch.
   */
  off: boolean;
  cfg: AgentsConfig;
  bmUrl: string | null;
}

const bad = (error: string): HttpException => new HttpException({ error }, 400);
const settingsOf = (v: DashboardsFile): { order: string[]; strategy: SuggestStrategy; threshold: number } => ({
  order: v.order ?? [HOME_ID],
  strategy: v.strategy ?? DEFAULT_STRATEGY,
  threshold: v.threshold ?? DEFAULT_THRESHOLD
});
/**
 * The account label an entry shows, by the locality rule: on a local entry `account` names its `accountId` and means nothing without one (a text label saved
 * before local entries existed is not a pick — showing it would name an account the launch does not use); on a remote it is the free-text label, shown only
 * when no `accountId` is stored beside it (a row that was local and is not any more: its label names the pick it no longer uses).
 */
function accountLabel(d: DashboardEntry, local: boolean): string | undefined {
  if (local) return d.accountId !== undefined ? d.account : undefined;
  return d.accountId === undefined ? d.account : undefined;
}
const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The machine list (spec 2026-10-22-multi-dashboard-design.md, "Settings" and "Left to the builder"; edited from the Settings › Dashboards page of
 * 2026-10-23-dashboards-settings-page-design.md), and the one place the `dashboards` settings document is edited from a
 * route. Every read goes to the repository per call and the token env var is read per call too — nothing here is cached, so an edit or an exported token is
 * seen by the next request, and a test overriding either between cases needs no reset.
 *
 * While the store is unavailable (Mongo down, not yet imported, or its file refused) a launch, an offer and a Settings read or write answer 503 — EXCEPT for a
 * caller that passes `homeAloneWhileDown` and can do without the remotes: Stop and release above all, a run's abort launch, and reads of home or of a label.
 * A resume whose driver's account is known does not need the list (`AgentsService.resumeAccount`).
 * Those read the list as home alone (a remote is only ever ignored, never invented), so a session this machine started can still be stopped with the database
 * down while one dispatched to a remote answers its "no longer configured" 409.
 *
 * The reader silently DROPS a duplicate name and a ninth entry (a hand-edited file must not take its good rows down with it), which makes the write routes the
 * only place a person ever learns of either — so the upsert refuses both as a 400 and never writes such a file. Body checks that need nothing from the file run
 * BEFORE it is read (a malformed request is a 400 whatever state the file is in, as `tick.controller.ts` orders it); the ones that compare against the list run
 * after the unreadable check, because they cannot be answered without it.
 */
@Injectable()
export class DashboardsService {
  constructor(
    private readonly repo: DashboardsRepository,
    private readonly homeAccounts: HomeAccountsService,
    /** The two in-memory maps that remember a launch by its machine's name, for `upsertEntry`'s rename and nothing else. */
    private readonly dispatches: DispatchRecordsService,
    private readonly remoteStarting: RemoteStartingService
  ) {}

  /** The stored view, or the 503 an unavailable store is (the refusal copy for a refused one). */
  private async stored(): Promise<{ source: 'stored' | 'default'; value: DashboardsFile }> {
    const read = await this.repo.read();
    if (read.source === 'unavailable') throw read.error;
    return read;
  }

  /** Home first, then the remotes in CONFIGURED order — prefer order is `settings().order`'s, applied by the offers, not here. */
  async machines(env: NodeJS.ProcessEnv = process.env, opts: { homeAloneWhileDown?: boolean } = {}): Promise<Machine[]> {
    const read = opts.homeAloneWhileDown ? await this.repo.read() : await this.stored();
    return this.machinesOf(read.source === 'unavailable' ? null : read.value, env);
  }

  /** The machine list derived from ONE document already read (`null` = home alone), so a caller that also needs the settings derives both from the same revision. */
  private machinesOf(file: DashboardsFile | null, env: NodeJS.ProcessEnv): Machine[] {
    const homeCfg = readAgentsConfig(env);
    const home: Machine = {
      id: HOME_ID,
      label: file?.home?.label ?? 'Home',
      home: true,
      host: null,
      account: file?.home?.account ?? null,
      accountId: file?.home?.accountId ?? null,
      models: file?.home?.models ?? [...MODELS],
      efforts: file?.home?.efforts ?? [...EFFORTS],
      off: false,
      cfg: homeCfg,
      bmUrl: null
    };
    const remotes: Machine[] = (file?.dashboards ?? []).map((d) => {
      if (isThisMachine(d.url, homeCfg.url)) {
        return {
          id: d.name,
          label: d.name,
          home: true,
          host: null,
          account: accountLabel(d, true) ?? null,
          accountId: d.accountId ?? null,
          models: d.models ?? [...MODELS],
          efforts: d.efforts ?? [...EFFORTS],
          off: d.enabled === false,
          // Home's own cfg, token included: it IS Home's dashboard, and its `BM_AGENTS_TOKEN_<NAME>` is never read — a stale one left in the env must not
          // send health and usage reads to Home with the wrong bearer.
          cfg: homeCfg,
          bmUrl: null
        };
      }
      return {
        id: d.name,
        label: d.name,
        home: false,
        host: d.host,
        account: accountLabel(d, false) ?? null,
        accountId: null,
        models: d.models ?? [...MODELS],
        efforts: d.efforts ?? [...EFFORTS],
        off: d.enabled === false,
        // A remote is enabled exactly when home is (`BM_AGENTS` is the one switch for the whole feature), and a missing token is data, not an error: the request
        // goes without `Authorization`, as home's does today when `BM_AGENTS_TOKEN` is unset. Trimmed like home's, so a stray newline in an export is no header.
        cfg: { enabled: homeCfg.enabled, url: d.url, token: (env[tokenVar(d.name)] ?? '').trim() },
        bmUrl: d.bmUrl
      };
    });
    return [home, ...remotes];
  }

  /** `undefined` and `home` (any case — the name is reserved in every case) are home; any other entry, remote or local, is found by its exact id; anything else is `null`. */
  async machine(id: string | undefined, env: NodeJS.ProcessEnv = process.env, opts: { homeAloneWhileDown?: boolean } = {}): Promise<Machine | null> {
    const all = await this.machines(env, opts);
    if (id === undefined || id.toLowerCase() === HOME_ID) return all[0];
    return all.slice(1).find((m) => m.id === id) ?? null;
  }

  /**
   * Every remote whose claims carry `host`, exact match, in stored order — how a stop after a restart finds the dashboard a session runs on. Never home, and
   * never a local entry: neither has a `host`, because their claims carry this machine's own name (`ItemsAbortService.abort` adds home when `host` is that name).
   * A list because two dashboards may run on one machine, a WSL and a Windows one say, and a claim names only the machine (#877): the first match used to be
   * taken for the only one, so a stop could release the claim of a session the other dashboard was still running.
   */
  async byHost(host: string | undefined, env: NodeJS.ProcessEnv = process.env, opts: { homeAloneWhileDown?: boolean } = {}): Promise<Machine[]> {
    if (host === undefined) return [];
    return (await this.machines(env, opts)).filter((m) => !m.home && m.host === host);
  }

  /** The strategy, threshold and prefer order the suggestion reads; the defaults when nothing is stored. */
  async settings(): Promise<{ order: string[]; strategy: SuggestStrategy; threshold: number }> {
    return settingsOf((await this.stored()).value);
  }

  /** The machine list AND the settings from one store read — an `await` between two reads lets a concurrent delete or rename land between them (a list paired with another revision's order). */
  async machinesAndSettings(env: NodeJS.ProcessEnv = process.env): Promise<{ machines: Machine[]; settings: { order: string[]; strategy: SuggestStrategy; threshold: number } }> {
    const { value } = await this.stored();
    return { machines: this.machinesOf(value, env), settings: settingsOf(value) };
  }

  /**
   * What Settings draws. URLs ride along (the card edits them); a token never does — only whether its env var is non-empty here. `source` keeps the wire's
   * `file` / `default` words for the stored / no-document answers, and `file` is still the import's source path; an unavailable store is a 503, never a view.
   */
  async view(env: NodeJS.ProcessEnv = process.env): Promise<DashboardsView> {
    const read = await this.stored();
    const value: DashboardsFile = read.value;
    // Derived from the one read above, never from a second `stored()`: `value.dashboards[i]` is zipped with `remotes[i]` below, and two reads across an `await`
    // could straddle a concurrent delete or rename and pair one machine's url with another's token and models.
    const [home, ...remotes] = this.machinesOf(value, env);
    const { order, strategy, threshold } = settingsOf(value);
    return {
      source: read.source === 'stored' ? 'file' : 'default',
      file: dashboardsFile(env),
      home: {
        label: home.label,
        // This server's own BM_MACHINE_NAME, which a PR's origin stamp carries as `machine=`: the client matches it to say which dashboard a session lives on.
        machine: (env.BM_MACHINE_NAME ?? '').trim() || null,
        url: home.cfg.url,
        account: home.account,
        accountId: home.accountId,
        models: home.models,
        efforts: home.efforts,
        tokenVar: 'BM_AGENTS_TOKEN',
        tokenSet: home.cfg.token !== ''
      },
      dashboards: remotes.map((m, i) => {
        // The stored row, minus the two account keys: which of them the view shows is the locality rule's (`accountLabel`), never the raw spread's — a remote's
        // stored `accountId` (left there when Home moved away) must not reach the sheet as if it were a pick.
        // `enabled` leaves the spread too: it is stored as `false` or not at all, and the view always says which.
        const { account: _account, accountId: _accountId, enabled, ...row } = value.dashboards[i] as DashboardEntry;
        const account = accountLabel(value.dashboards[i], m.home);
        return {
          ...row,
          ...(account !== undefined ? { account } : {}),
          enabled: enabled !== false,
          local: m.home,
          accountId: m.home ? m.accountId : null,
          tokenVar: m.home ? ('BM_AGENTS_TOKEN' as const) : tokenVar(m.id),
          tokenSet: m.cfg.token !== '',
          models: m.models,
          efforts: m.efforts
        };
      }),
      order,
      strategy,
      threshold
    };
  }

  /**
   * One route for an add and an edit, told apart by `replaces`: with it, the entry of that name is replaced in place (on a rename too, and its id in `order`
   * becomes the new name); without it, the entry is new. A name another entry holds, in any case, is a 400 either way: names are machine ids and, uppercased,
   * token env vars, so two that differ only in case would share a token and be indistinguishable on the wire. An add under a taken name was stored as an update
   * until #1142, so a page with a stale list overwrote the entry a second device had just added. An edit holds `deleteEntry`'s rule (#420) for the old name:
   * every other raw row of it, in any case, leaves the file with the kept row (#588).
   *
   * A rename also moves what this server remembers of launches sent there (#1027): both maps name the machine by its id, and a record left under the old one
   * made Stop & release answer "no longer configured" for a dashboard that still is. After the write and only then — a refused or failed save renamed nothing —
   * and outside the mutate, which must stay pure, and before the view is read back, so a failed read cannot skip it. A delete is not a rename: there is no new
   * name for its records to follow, and they stay on purpose, because the work is still on that machine and a refusal naming it is true.
   */
  async upsertEntry(body: unknown): Promise<DashboardsView> {
    if (!isPlainObject(body)) throw bad('bad body');
    const { entry: rawEntry, replaces } = body as Unchecked<DashboardEntryWrite>;
    const valid = validateEntry(rawEntry);
    if (typeof valid === 'string') throw bad(valid);
    if (replaces !== undefined && replaces !== null && typeof replaces !== 'string') throw bad('replaces must be a string');
    // The account half of the saving table, judged on the REQUEST's url (a move to another address is a save that is not local, so its pick goes). The raw
    // `accountId` is read, not `valid`'s: the reader's repair drops a malformed id silently, while a person who sends one must hear `unknown account`. A local
    // entry takes no account text, because a typed name would label an account no launch runs on; a remote takes no `accountId`, which names an account of
    // this machine's dashboard.
    const sent = rawEntry as Unchecked<DashboardEntryInput>;
    const local = isThisMachine(valid.url, readAgentsConfig(process.env).url);
    if (local && sent.account !== undefined && sent.account !== null) throw bad('a dashboard on this machine picks its account; it takes no account text');
    if (!local && sent.accountId !== undefined && sent.accountId !== null) throw bad("accountId is only for an entry on this machine's dashboard");
    // `null` clears a pick here, unlike the route's other optional keys where it reads as absent: it is POST /home's rule for the same fact, and the sheet's
    // "Account default" must be able to say "no pick" while "absent" keeps the stored one. The check is an outbound call, so it runs BEFORE `edit` — the
    // compare-and-set's mutate must stay pure (it may run twice).
    const pick = !local || sent.accountId === undefined ? undefined : sent.accountId === null ? null : await this.checkedAccount(sent.accountId);
    // A sent `enabled` is dropped: the switch's one writer is `setEntryEnabled`, and a sheet opened before the switch moved must not put the old state back.
    const { account: _text, accountId: _id, enabled: _enabled, ...bare } = valid;
    await this.repo.update((cur, raw) => {
      const list = cur.dashboards;
      // -1 is an add: it takes over no row, so the clash test below sees every name.
      const at = typeof replaces === 'string' ? list.findIndex((d) => d.name === replaces) : -1;
      // Absent keeps the pick of the row this save replaces — and only a real pick: a text `account` with no `accountId` beside it was never one.
      const kept = pick === undefined && local && at >= 0 && list[at].accountId !== undefined ? { id: list[at].accountId, name: list[at].account } : null;
      const chosen = pick ?? kept;
      // An entry that is off stays off through an edit or a rename: the row is rebuilt from the body here, so the stored switch has to be carried over.
      const switched: DashboardEntry = at >= 0 && list[at].enabled === false ? { ...bare, enabled: false } : bare;
      const entry: DashboardEntry = !local
        ? { ...switched, ...(valid.account !== undefined ? { account: valid.account } : {}) }
        : chosen !== null
          ? { ...switched, accountId: chosen.id, ...(chosen.name ? { account: chosen.name } : {}) }
          : switched;
      if (typeof replaces === 'string' && at < 0) throw new HttpException({ error: `no dashboard named "${replaces}"` }, 404);
      // The clash test skips the entry being replaced: `Pro` → `PRO` is that entry changing case, not a second one.
      if (list.some((d, i) => i !== at && d.name.toLowerCase() === entry.name.toLowerCase())) throw bad(`a dashboard named "${entry.name}" already exists`);
      if (at < 0 && list.length >= DASHBOARD_MAX_REMOTES) throw bad(`at most ${DASHBOARD_MAX_REMOTES} dashboards`);
      const dashboards = at < 0 ? [...list, entry] : list.map((d, i) => (i === at ? entry : d));
      const order = (cur.order ?? []).map((id) => (at >= 0 && id === list[at].name ? entry.name : id));
      // On disk: the raw row the view drew is replaced where it stands, or the new row goes after every raw row — invalid and past-the-cap rows of other
      // names left where they were (#349). An update or a rename also drops every OTHER raw row of the old name in any case, valid or not — #420's delete
      // rule, by `deleteEntry`'s own predicate. A duplicate the kept row shadowed was hidden only by that row, so renaming `Box` → `Cox` over
      // `[Box, box]` and leaving `box` behind let the next read draw both (#588).
      const rawAt = typeof replaces === 'string' ? keptRowAt(raw, replaces) : -1;
      const lower = typeof replaces === 'string' ? replaces.toLowerCase() : null;
      const rows =
        rawAt < 0
          ? [...rawRows(raw), entry]
          : rawRows(raw).flatMap((r, i) => (i === rawAt ? [entry] : isPlainObject(r) && typeof r.name === 'string' && r.name.toLowerCase() === lower ? [] : [r]));
      return {
        ...raw,
        dashboards: rows,
        order: normaliseOrder(
          order,
          dashboards.map((d) => d.name)
        )
      };
    });
    if (typeof replaces === 'string') {
      this.dispatches.renameMachine(replaces, valid.name);
      this.remoteStarting.renameMachine(replaces, valid.name);
    }
    return this.view();
  }

  /**
   * Drops the machine — every raw row of its name, in any case — and its id in `order`. An unknown name is a 404 — the card only offers a delete for a row
   * it drew, and the name must be that row's exact spelling.
   */
  async deleteEntry(body: unknown): Promise<DashboardsView> {
    if (!isPlainObject(body)) throw bad('bad body');
    const { name } = body as Unchecked<DashboardNameRequest>;
    if (typeof name !== 'string') throw bad('name must be a string');
    return this.edit((cur, raw) => {
      if (!cur.dashboards.some((d) => d.name === name)) throw new HttpException({ error: `no dashboard named "${name}"` }, 404);
      const dashboards = cur.dashboards.filter((d) => d.name !== name);
      // A name is one machine case-insensitively — the reader's first-wins rule, the upsert's clash 400 and the shared token variable all say so — so the
      // delete removes every raw row of that name, wherever it sits and whether or not it validates: the kept row, a duplicate the reader shadowed, one past
      // the cap, a half-broken one. Removing only the kept row (#349) let the next read promote a shadowed `box` into the slot a deleted `Box` left, so the
      // delete looked like it did nothing (#420). the Jira settings' `deleteBoard`/`deleteSkill` have the same contract. A row of ANOTHER name stays where it
      // was, past the cap included — that is a different machine nobody asked to delete, and the freed slot drawing it is the cap working.
      const lower = name.toLowerCase();
      const rows = rawRows(raw).filter((r) => !(isPlainObject(r) && typeof r.name === 'string' && r.name.toLowerCase() === lower));
      return {
        ...raw,
        dashboards: rows,
        order: normaliseOrder(
          cur.order,
          dashboards.map((d) => d.name)
        )
      };
    });
  }

  /**
   * The off switch, and its only writer. It changes one key of the raw row the view drew — `enabled: false` for off, no key for on — so an unknown key, an
   * invalid row and a shadowed duplicate all stay as they were. Nothing is asked of the machine itself: the switch exists for one that does not answer, and
   * a save that waited on it would be the very stall it removes. Before it, one shut laptop held every launch sheet and the Settings page for the whole time
   * budget, and the only way out was Remove, which forgets the entry. Nothing flips the switch but a person: skipping a machine after a timeout would hide one
   * that had just come back. Exact name or a 404, `deleteEntry`'s rule; Home has no row, so it cannot be switched off.
   */
  async setEntryEnabled(body: unknown): Promise<DashboardsView> {
    if (!isPlainObject(body)) throw bad('bad body');
    const { name, enabled } = body as Unchecked<DashboardEnabledWrite>;
    if (typeof name !== 'string') throw bad('name must be a string');
    if (typeof enabled !== 'boolean') throw bad('enabled must be true or false');
    return this.edit((cur, raw) => {
      if (!cur.dashboards.some((d) => d.name === name)) throw new HttpException({ error: `no dashboard named "${name}"` }, 404);
      const at = keptRowAt(raw, name);
      const dashboards = rawRows(raw).map((r, i) => {
        if (i !== at || !isPlainObject(r)) return r;
        const { enabled: _was, ...row } = r;
        return enabled ? row : { ...row, enabled: false };
      });
      return { ...raw, dashboards };
    });
  }

  /**
   * Home's presentation, as a patch: an omitted key keeps what is stored, `null` clears it back to its default, anything else must pass the rule the reader
   * applies to the same key in a file (`normaliseHome`). `account: ''` clears too — a form that empties the field sends the empty string.
   *
   * `accountId` picks one of the home dashboard's accounts and stores its name as `account`, so every surface that shows the label keeps working while the
   * dashboard is down. The two keys describe one fact, so a body naming both is refused and either one alone replaces the other: free text clears the id, or the
   * label would name an account the launches do not run on. The dashboard is asked only for an id to check — a label or model edit saves while it is down — and
   * the list is read BEFORE `edit`, because the compare-and-set runs its mutate again on a lost race and must stay pure.
   */
  async setHome(body: unknown): Promise<DashboardsView> {
    if (!isPlainObject(body)) throw bad('bad body');
    const sent = body as Unchecked<DashboardHomePatch>;
    if (sent.account !== undefined && sent.accountId !== undefined) throw bad('send account or accountId, not both');
    const patch: Partial<Record<keyof HomeEntry, HomeEntry[keyof HomeEntry] | null>> = {};
    if (sent.label !== undefined) {
      // A value that is not a string is judged as `''`, which gets the sentence a blank label gets.
      const label = sent.label === null ? null : typeof sent.label === 'string' ? sent.label.trim() : '';
      const problem = label === null ? null : dashboardLabelProblem(label);
      if (problem !== null) throw bad(problem);
      patch.label = label;
    }
    if (sent.account !== undefined) {
      if (sent.account !== null && typeof sent.account !== 'string') throw bad('account must be a string');
      const account = sent.account === null ? null : sent.account.trim();
      const problem = account === null ? null : dashboardAccountProblem(account);
      if (problem !== null) throw bad(problem);
      patch.account = account || null;
      patch.accountId = null;
    }
    if (sent.models !== undefined) {
      const models = sent.models === null ? null : subsetOf(sent.models, MODELS);
      if (sent.models !== null && !models) throw bad(`models must be a non-empty subset of ${MODELS.join(', ')}`);
      patch.models = models;
    }
    if (sent.efforts !== undefined) {
      const efforts = sent.efforts === null ? null : subsetOf(sent.efforts, EFFORTS);
      if (sent.efforts !== null && !efforts) throw bad(`efforts must be a non-empty subset of ${EFFORTS.join(', ')}`);
      patch.efforts = efforts;
    }
    if (sent.accountId !== undefined) {
      const picked = sent.accountId === null ? null : await this.checkedAccount(sent.accountId);
      patch.accountId = picked?.id ?? null;
      patch.account = picked?.name ?? null;
    }
    return this.edit((_cur, raw) => {
      // From the RAW home, so a key the reader does not know (or one it dropped) survives a patch that did not name it.
      const home: Record<string, unknown> = isPlainObject(raw.home) ? { ...raw.home } : {};
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete home[key];
        else home[key] = value;
      }
      const next: Record<string, unknown> = { ...raw };
      if (Object.keys(home).length) next.home = home;
      else delete next.home;
      return next;
    });
  }

  /** A picked id proved against the home dashboard's own list, with the name to store — or the 400/502 that says why it cannot be picked. */
  private async checkedAccount(accountId: unknown): Promise<{ id: string; name: string }> {
    if (!isAccountId(accountId)) throw bad('unknown account');
    // An unavailable store is a 503 before the outbound call, as for every other POST here: the save could not land whatever the dashboard answered.
    await this.stored();
    const list = await this.homeAccounts.read();
    if (list.kind !== 'ok') throw new HttpException({ error: 'cannot check the account: the dashboard did not answer' }, 502);
    const entry = list.entries.find((e) => e.id === accountId);
    if (!entry) throw bad('unknown account');
    if (!entry.signedIn) throw bad(`${entry.name} has no login on this machine`);
    return { id: entry.id, name: entry.name.slice(0, DASHBOARD_ACCOUNT_MAX).trim() };
  }

  /**
   * Strategy, threshold and prefer order. Every one is a 400 when malformed rather than repaired — the file reader's clamp is for a hand edit, and an
   * out-of-range number from a client is a bug to show, not to hide. `order` must name every configured machine, `home` included, exactly once, so a saved
   * order is always complete and the reader's append-what-is-missing repair is never what a person's arrangement depends on.
   */
  async setSettings(body: unknown): Promise<DashboardsView> {
    if (!isPlainObject(body)) throw bad('bad body');
    const { strategy, threshold, order } = body as Unchecked<DashboardSettingsPatch>;
    const { min, max } = DASHBOARD_THRESHOLD_LIMITS;
    if (strategy !== undefined && (typeof strategy !== 'string' || !STRATEGIES.includes(strategy)))
      throw bad(`strategy must be one of ${STRATEGIES.join(', ')}`);
    if (threshold !== undefined && (typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < min || threshold > max))
      throw bad(`threshold must be an integer ${min}–${max}`);
    if (order !== undefined && (!Array.isArray(order) || order.some((id) => typeof id !== 'string')))
      throw bad('order must list configured machines once each');
    return this.edit((cur, raw) => {
      const next: Record<string, unknown> = { ...raw };
      if (strategy !== undefined) next.strategy = strategy as SuggestStrategy;
      if (threshold !== undefined) next.threshold = threshold;
      if (order !== undefined) {
        const ids = [HOME_ID, ...cur.dashboards.map((d) => d.name)];
        const ok = order.length === ids.length && ids.every((id) => order.includes(id));
        if (!ok) throw bad('order must list configured machines once each');
        next.order = order as string[];
      }
      return next;
    });
  }

  // The one write path: the repository's compare-and-set reads the document as it is NOW (an unavailable store is a 503, a refused one with the import copy),
  // lets `mutate` decide against the normalised view — the clash test, DASHBOARD_MAX_REMOTES, the 404s, the complete-order rule — and produce the next RAW object, or throw
  // its 400/404; the write answers the fresh view so the card draws the server's value and not an optimistic one. `mutate` gets the raw object and changes only
  // what it was asked to (the file util's header). Two POSTs racing re-apply against each other's result; one lost twice is the repository's 409.
  private async edit(mutate: (cur: DashboardsFile, raw: Record<string, unknown>) => Record<string, unknown>): Promise<DashboardsView> {
    await this.repo.update(mutate);
    return this.view();
  }
}

// The raw `dashboards` array, copied — or a fresh one when the file has none (or a hand edit made it a non-array, which holds no row to keep).
function rawRows(raw: Record<string, unknown>): unknown[] {
  return Array.isArray(raw.dashboards) ? [...(raw.dashboards as unknown[])] : [];
}

// The raw index of the row the view drew under `name` — `keptRows`' own walk, so it is the row the reader kept and never a shadowed duplicate. -1 when absent.
function keptRowAt(raw: Record<string, unknown>, name: string): number {
  return keptRows(raw.dashboards).find((k) => k.entry.name === name)?.at ?? -1;
}
