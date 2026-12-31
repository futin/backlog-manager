import { homedir } from 'node:os';
import { join } from 'node:path';

import { EFFORTS, MODELS, defaultBoardUrl } from '../../../../shared/agent';
import {
  DASHBOARD_MAX_REMOTES,
  DASHBOARD_THRESHOLD_LIMITS,
  dashboardAccountProblem,
  dashboardHostProblem,
  dashboardLabelProblem,
  dashboardNameProblem,
  dashboardOrigin,
  dashboardUrlProblem
} from '../../../../shared/types';
import type { DashboardEntry, DashboardsFile, HomeEntry, SuggestStrategy, Unchecked } from '../../../../shared/types';
import { isAccountId } from '../../settings/home-account.util';

/**
 * dashboards-file.util — the rules of the dashboards settings: the list of OTHER machines' dashboards this board can start work on, plus the strategy, threshold
 * and prefer order the server's suggestion reads (server-side because the server computes it, not the client). Spec: docs/superpowers/specs/2026-10-22-multi-dashboard-design.md.
 * Home — this machine, id `home` — is never stored as a URL: its URL and token stay `BM_AGENTS_URL` / `BM_AGENTS_TOKEN`, so a board with nothing stored behaves
 * exactly as it did before this feature existed.
 *
 * The bytes live in the `dashboards` settings document (`dashboards.repository.ts`); `~/.backlog-manager/settings/dashboards.json` (`BM_DASHBOARDS_FILE`) is only
 * what the first-boot import reads, and a file that does not parse is REFUSED there (the `refuse` rule: every write answers the import-refusal copy until the file
 * is fixed) rather than treated as empty, so a stray comma cannot be replaced by defaults with nothing left to recover the old list from. What stays here is
 * everything that judges a value: the validators, the reader's repair (`normaliseDashboards`), `keptRows` and the constants.
 *
 * Reading NORMALISES, writing does not: `normaliseDashboards` repairs what a hand edit can get wrong (clamps the threshold, drops an entry or a key that fails
 * its rule, completes the order) so every caller sees one shape, while a write stores exactly what a route hands it — the routes validate a POST body strictly
 * (a 400, not a repair) before they get here. The reader also enforces list-level rules by dropping (first name wins case-insensitively, at most 8 remotes); a
 * POST that breaks them is a 400 at the route, not here.
 *
 * The repair is a VIEW, never written back (#349). The repository hands back the raw stored object beside the normalised one, and every write edits the raw
 * object — exactly the keys and the one row it changes — and keeps everything else, rows the view dropped and unknown top-level keys included. That is
 * the Jira settings' writer contract (`jira/config.util.ts`'s header); before it, moving the threshold slider wrote the normalised list back and a hand-written row
 * the reader had dropped was gone for good. The one exception is a delete, which removes every raw row of that machine's name in any case — a duplicate the
 * view shadowed and a half-broken row included — because a name is one machine, and a row left behind under it would be promoted by the next read (#420).
 */

export const DEFAULT_STRATEGY: SuggestStrategy = 'prefer';
export const DEFAULT_THRESHOLD = 80;

export const STRATEGIES: readonly string[] = ['prefer', 'headroom', 'runway'];
export const HOME_ID = 'home';
// The remote cap, the threshold's bounds and every string rule are `DASHBOARD_*` and `dashboard*Problem` in `shared/types.ts` (#778, #824, #884, #935),
// because the Settings sheet enforces them too.

/** The first-boot import's source: `$BM_DASHBOARDS_FILE`, else `~/.backlog-manager/settings/dashboards.json`. `env` is a parameter so a test can hand a plain object — the `tickFile()` shape. */
export function dashboardsFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_DASHBOARDS_FILE || join(env.HOME || homedir(), '.backlog-manager', 'settings', 'dashboards.json');
}

/**
 * The env var that holds a remote's token: `BM_AGENTS_TOKEN_` + its name uppercased. The name rule keeps this a valid, collision-free identifier. A token is read
 * from the environment only and never saved with the entry: what a person saves in Settings is plain text they may paste into a bug report, and a process manager
 * already keeps the variable out of one.
 */
export function tokenVar(name: string): string {
  return `BM_AGENTS_TOKEN_${name.toUpperCase()}`;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * `ids` are the configured remote names. The result always holds `home` plus every id exactly once: unknown ids and repeats in `order` are dropped, and what it
 * left out is appended — `home` first, then the remotes in configured order — so a machine added after the person arranged the list lands at the end, not nowhere.
 */
export function normaliseOrder(order: unknown, ids: readonly string[]): string[] {
  const known = new Set<string>([HOME_ID, ...ids]);
  const out: string[] = [];
  for (const id of Array.isArray(order) ? order : []) {
    if (typeof id === 'string' && known.has(id) && !out.includes(id)) out.push(id);
  }
  for (const id of [HOME_ID, ...ids]) if (!out.includes(id)) out.push(id);
  return out;
}

// Absent, `null`, or a string of only whitespace: the shape a cleared form field arrives in, and the cue for `validateEntry` to store a default.
const isBlank = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

// A non-empty subset of `allowed`, deduplicated and in the order given; null when it is not one (not an array, empty, or holding a string outside the list).
// Exported for the home POST (`DashboardsService.setHome`), which applies the same rule to a body that `normaliseHome` applies to a file.
export function subsetOf(v: unknown, allowed: readonly string[]): string[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string' || !allowed.includes(x)) return null;
    if (!out.includes(x)) out.push(x);
  }
  return out;
}

/**
 * One remote entry's shape, and nothing about the list it sits in. Returns the entry as it is to be stored — urls reduced to origins, account trimmed — or the
 * message for a 400. The checks run in a fixed order so the first thing wrong is the one reported: name, reserved, url, bmUrl, host, account, models, efforts.
 * `null` for an optional key reads as absent, because a form that clears a field sends it that way.
 *
 * `bmUrl` and `host` may be left blank (absent, `null` or whitespace) and are then STORED as their defaults, not derived on every read: the board URL is
 * `defaultBoardUrl(url)` — the same host on the board's default web port, which is what a tailnet with both apps on their defaults needs — and the machine
 * name is the entry's own name. Storing them keeps the file saying what the server will call and what a claim's `host` is compared to, and a hand-edited entry
 * that leaves either out is completed by the reader the same way. An explicit value that fails its rule is still the 400 it always was.
 */
export function validateEntry(body: unknown): DashboardEntry | string {
  if (!isPlainObject(body)) return 'entry must be an object';
  const sent = body as Unchecked<DashboardEntry>;
  // A value that is not a string is judged as `''`, which fails both string rules with the sentence a wrong string gets.
  const name = typeof sent.name === 'string' ? sent.name : '';
  const nameProblem = dashboardNameProblem(name);
  if (nameProblem !== null) return nameProblem;
  const url = dashboardOrigin(sent.url);
  if (url === null) return dashboardUrlProblem('url', sent.url)!;
  const bmUrl = isBlank(sent.bmUrl) ? defaultBoardUrl(url) : dashboardOrigin(sent.bmUrl);
  if (bmUrl === null) return dashboardUrlProblem('bmUrl', sent.bmUrl)!;
  const host = isBlank(sent.host) ? name : typeof sent.host === 'string' ? sent.host : '';
  const hostProblem = dashboardHostProblem(host);
  if (hostProblem !== null) return hostProblem;
  const entry: DashboardEntry = { name, url, bmUrl, host };
  if (sent.account !== undefined && sent.account !== null) {
    if (typeof sent.account !== 'string') return 'account must be a string';
    const account = sent.account.trim();
    const accountProblem = dashboardAccountProblem(account);
    if (accountProblem !== null) return accountProblem;
    if (account) entry.account = account;
  }
  // Repaired, never refused: a malformed id is dropped as a key and the row kept (normaliseHome's rule for the same fact). The route's refusals for an id —
  // on an entry that is not on this machine, or one that has no login — are the route's (`DashboardsService.upsertEntry`), which reads the raw value.
  if (isAccountId(sent.accountId)) entry.accountId = sent.accountId;
  // Only the literal `false` is off: anything else a hand edit left there reads as on, the state every entry had before the switch existed.
  if (sent.enabled === false) entry.enabled = false;
  if (sent.models !== undefined && sent.models !== null) {
    const models = subsetOf(sent.models, MODELS);
    if (!models) return `models must be a non-empty subset of ${MODELS.join(', ')}`;
    entry.models = models;
  }
  if (sent.efforts !== undefined && sent.efforts !== null) {
    const efforts = subsetOf(sent.efforts, EFFORTS);
    if (!efforts) return `efforts must be a non-empty subset of ${EFFORTS.join(', ')}`;
    entry.efforts = efforts;
  }
  return entry;
}

// Home's presentation, repaired key by key: a key that fails its rule is dropped (so it falls back to its default) and the others survive.
function normaliseHome(v: unknown): HomeEntry | undefined {
  if (!isPlainObject(v)) return undefined;
  const home: HomeEntry = {};
  if (typeof v.label === 'string') {
    const label = v.label.trim();
    if (dashboardLabelProblem(label) === null) home.label = label;
  }
  if (typeof v.account === 'string') {
    const account = v.account.trim();
    if (account !== '' && dashboardAccountProblem(account) === null) home.account = account;
  }
  if (isAccountId(v.accountId)) home.accountId = v.accountId;
  const models = subsetOf(v.models, MODELS);
  if (models) home.models = models;
  const efforts = subsetOf(v.efforts, EFFORTS);
  if (efforts) home.efforts = efforts;
  return Object.keys(home).length ? home : undefined;
}

// An integer clamps into `DASHBOARD_THRESHOLD_LIMITS`; anything else (a string, a float, null, absent) is the default — `clampHaltAfter`'s rule.
function clampThreshold(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v)) return DEFAULT_THRESHOLD;
  return Math.min(DASHBOARD_THRESHOLD_LIMITS.max, Math.max(DASHBOARD_THRESHOLD_LIMITS.min, v));
}

/**
 * The rows the reader keeps, each with its index in the RAW `dashboards` array — so a writer can find the one raw row the view drew and change only that.
 *
 * An entry that fails `validateEntry` is dropped, not repaired and not fatal: one bad row in a hand-edited list must not take the good ones with it, and a
 * dropped remote is the fail-closed direction (work goes to home, never to a machine the rule did not vouch for). Two more rules, for the same reason: the
 * FIRST entry per lowercased name wins and a later one is dropped (names are machine ids and, uppercased, token env vars, so `Pro` and `pro` would share a
 * token and be indistinguishable on the wire), and only the first DASHBOARD_MAX_REMOTES valid entries are kept. Both run before `order` is normalised, so it sees
 * only the ids that survived. The routes refuse both as a 400 on a POST; this is the reader's repair for a file a person edited by hand, and it is never
 * written back — the dropped rows stay on disk until a delete of their name removes them with the kept row (see the header).
 */
export function keptRows(rows: unknown): { entry: DashboardEntry; at: number }[] {
  const kept: { entry: DashboardEntry; at: number }[] = [];
  const seen = new Set<string>();
  for (const [at, raw] of (Array.isArray(rows) ? rows : []).entries()) {
    if (kept.length >= DASHBOARD_MAX_REMOTES) break;
    const entry = validateEntry(raw);
    if (typeof entry === 'string' || seen.has(entry.name.toLowerCase())) continue;
    seen.add(entry.name.toLowerCase());
    kept.push({ entry, at });
  }
  return kept;
}

/** The reader's view of a stored (or hand-written) object: repaired key by key, never written back (see the header). */
export function normaliseDashboards(obj: Record<string, unknown>): DashboardsFile {
  const dashboards = keptRows(obj.dashboards).map((k) => k.entry);
  const value: DashboardsFile = { dashboards };
  const home = normaliseHome(obj.home);
  if (home) value.home = home;
  value.order = normaliseOrder(
    obj.order,
    dashboards.map((d) => d.name)
  );
  value.strategy = typeof obj.strategy === 'string' && STRATEGIES.includes(obj.strategy) ? (obj.strategy as SuggestStrategy) : DEFAULT_STRATEGY;
  value.threshold = clampThreshold(obj.threshold);
  return value;
}
