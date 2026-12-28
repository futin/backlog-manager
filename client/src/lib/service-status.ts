import type { StateTone } from './tones';
import { pollAge } from './tracker';
import type { JiraConfig } from './jira-config';
import {
  DEFAULT_SYNC_INTERVAL,
  SYNC_INTERVALS,
  type GithubAccess,
  type GitlabStatus,
  type JiraAccess,
  type SyncInterval,
  type TrackerProjectRow
} from '../../../shared/types';

/**
 * What the shell's two status pills (GitHub, Jira) say, in one place so the pill's dot, its accessible name and the popover cannot disagree about "late".
 *
 * **Late is judged against each row's OWN interval, never the 15 s tick.** A `5m` repo polled four minutes ago is on time; a `15s` one polled 31 s ago is not.
 * The threshold is twice the interval, so one slow sweep (a sweep makes two requests per repo and stamps a little after the interval fires) is not an alarm,
 * and a row set to `off` is not judged at all — nothing was asked of it. A row never polled is not "late" either: a fresh process has not had its first
 * sweep, and grey ("nothing polled yet") is the honest reading until one lands.
 */
export interface ServiceRow {
  polledAt: string | null;
  /** `null` for a row that carries no interval of its own (a Jira row always has one); read as the default, the poller's own 15 s. */
  interval: SyncInterval | null;
}

export interface ServiceInput {
  /** The service cannot be reached at all: no token, or access refused. Decided by the caller, because what "down" means differs per service. */
  down: boolean;
  rows: readonly ServiceRow[];
  /** The service is inside a rate-limit window — alive, but behind. */
  limited: boolean;
}

/** Twice a sync interval, in ms, or `null` for `off`. */
const lateAfter = (interval: SyncInterval | null): number | null => {
  const ms = SYNC_INTERVALS[interval ?? DEFAULT_SYNC_INTERVAL];
  return ms === null ? null : 2 * ms;
};

export function serviceTone(input: ServiceInput, now: number): StateTone {
  if (input.down) return 'red';
  const live = input.rows.filter((r) => (r.interval ?? DEFAULT_SYNC_INTERVAL) !== 'off');
  if (!live.some((r) => r.polledAt !== null)) return 'grey';
  if (input.limited) return 'amber';
  const late = live.some((r) => {
    const limit = lateAfter(r.interval);
    const at = r.polledAt === null ? NaN : Date.parse(r.polledAt);
    return limit !== null && !Number.isNaN(at) && now - at > limit;
  });
  return late ? 'amber' : 'green';
}

/** How long ago the newest of the rows was polled, in `pollAge`'s vocabulary (`12 s`, `3m`), or `null` before any poll. Off rows count: a manual sync is a poll. */
export function newestAge(rows: readonly Pick<ServiceRow, 'polledAt'>[], now: number): string | null {
  let newest: string | null = null;
  for (const r of rows) {
    if (r.polledAt !== null && (newest === null || Date.parse(r.polledAt) > Date.parse(newest))) newest = r.polledAt;
  }
  return pollAge(newest, now);
}

/** The word a screen reader hears for a tone — the pill's dot never carries the state on colour alone. */
export const TONE_WORD: Record<StateTone, string> = { green: 'on time', amber: 'late', red: 'down', grey: 'not polled yet' };

/**
 * The word for a whole service. Grey has four causes and `serviceTone` drops the `off` rows before it looks, so the tone alone cannot tell them apart: a repo
 * polled for weeks and then switched off read `not polled yet` (#884). `words` is the caller's own vocabulary for the tones — the Sources card says
 * `connected` where the pills say `on time`.
 *
 * `unread` is the fourth: an EMPTY list is not always a count of none. It is the word for whatever fills the list and could not be read (`jiraUnread`,
 * `githubUnread`), or `null` when it was read. Required, so a caller has to say which; read only where the list is empty, because rows that are there speak for
 * themselves. It changes the word and never the tone: nothing can be judged late or down off a list nobody could read, so grey stays the honest colour.
 *
 * GitLab has no list here. Its card reads the state the server decided (`gitlabTone`), and its grey idle word, `not polled yet`, claims nothing about a count.
 */
export function serviceWord(
  tone: StateTone,
  rows: readonly Pick<ServiceRow, 'interval'>[],
  unread: string | null,
  words: Record<StateTone, string> = TONE_WORD
): string {
  if (tone !== 'grey') return words[tone];
  if (rows.length === 0) return unread ?? 'nothing connected';
  return rows.every((r) => r.interval === 'off') ? 'sync off' : words.grey;
}

/**
 * Jira's `unread`. The boards live in the server's settings store while the credentials are in its environment, so with the store down `GET /api/jira` still
 * answers 200, configured, with an empty board list and the reason in `configUnreadable` — `lib/jira-config.ts`'s `unreadable` state.
 */
export const jiraUnread = (config: JiraConfig): string | null => (config.state === 'unreadable' ? 'settings unreadable' : null);

/**
 * GitHub's `unread`. An unreadable REGISTRY never gets here (`GET /api/trackers` is a 503, and the card says `unavailable`), and a store that is down only
 * costs the rows their stored intervals. What an answered payload can hide is one project's `backlog/source.json`: a marker this build cannot read makes the
 * row `unsupported`, not `github`, so it is missing from the GitHub rows whatever it was meant to say.
 */
export const githubUnread = (projects: readonly Pick<TrackerProjectRow, 'source'>[]): string | null =>
  projects.some((p) => p.source === 'unsupported') ? 'marker unreadable' : null;

/**
 * Which access states count as "up" — reachable, if perhaps behind. A `Record` over each union rather than a `!==` chain, so a member added to or renamed in
 * `GithubAccess`/`JiraAccess` (`shared/types.ts`) fails typecheck here until its row is written, instead of quietly reading as down (#778).
 */
const GITHUB_UP: Record<GithubAccess, boolean> = { ok: true, 'rate-limited': true, 'no-token': false, forbidden: false, 'not-found': false, error: false };
const JIRA_UP: Record<JiraAccess, boolean> = {
  ok: true,
  'rate-limited': true,
  unconfigured: false,
  unsupported: false,
  unauthorized: false,
  forbidden: false,
  unreachable: false
};

/** GitHub is down when there is no token, or every row's access is something other than ok, rate-limited or unknown (`null`: not read yet). */
export function githubDown(hasToken: boolean, accesses: readonly (GithubAccess | null)[]): boolean {
  if (!hasToken) return true;
  return accesses.length > 0 && accesses.every((a) => a !== null && !GITHUB_UP[a]);
}

/** Jira is down when access is anything but ok or rate-limited. */
export const jiraDown = (access: JiraAccess): boolean => !JIRA_UP[access];

/** The shortest non-off interval among the rows, as the popover's "every …", or `off` when all are. */
export function fastestInterval(rows: readonly ServiceRow[]): SyncInterval {
  let best: SyncInterval = 'off';
  for (const r of rows) {
    const i = r.interval ?? DEFAULT_SYNC_INTERVAL;
    const ms = SYNC_INTERVALS[i];
    if (ms !== null && (SYNC_INTERVALS[best] === null || ms < (SYNC_INTERVALS[best] as number))) best = i;
  }
  return best;
}

/**
 * The Sources GitLab pill's tone (spec §5.2). Grey while there is nothing to judge — unconfigured, checking, or idle (no mapped repo on the site, so the
 * poller never armed); red when the site refused the token or did not answer; green once connected, amber (`late`) inside a stored 429 window — alive, but
 * behind. Judged from the status alone, never from a poll age: GitLab's poll is one site-wide sweep, not a per-repo interval, so `serviceTone`'s
 * twice-the-interval rule has no row to apply to.
 */
export function gitlabTone(status: GitlabStatus, now: number): StateTone {
  if (status.state === 'rejected' || status.state === 'unreachable') return 'red';
  if (status.state !== 'connected') return 'grey';
  const until = status.retryAt === null ? NaN : Date.parse(status.retryAt);
  return !Number.isNaN(until) && until > now ? 'amber' : 'green';
}

/**
 * The Sources GitLab row's hint lines, one per element, in the words of spec §5.2's table verbatim. The hint names no scope (the server never reads a token's
 * scopes) and a per-repo problem sits under a `connected` row only: one unreadable project does not make the source down. Paths and basenames only — the
 * payload carries no remote URL, which could carry a PAT.
 *
 * An `unconfigured` row prints the server's own setup sentence, `status.reason` — `gitlabEnv`'s `detail` (`server/src/gitlab/env.util.ts`), which names the
 * variables from `GITLAB_ENV` — so a renamed variable reaches the row with no client change (#778). The client kept two hard-coded copies of it before; the
 * generic fallback is only for a payload with no reason at all.
 */
export function gitlabLines(status: GitlabStatus, now: number): string[] {
  const site = status.site ?? '';
  switch (status.state) {
    case 'unconfigured':
      return [typeof status.reason === 'string' && status.reason !== '' ? status.reason : 'GitLab is not configured'];
    case 'checking':
      return [site];
    case 'rejected':
      return [`${site} refused the token (${status.httpStatus ?? '?'})${status.reason ? ` — ${status.reason}` : ''}`];
    case 'unreachable':
      return [`${site} did not answer${status.reason ? ` — ${status.reason}` : ''}`];
    case 'idle': {
      const who = status.user === null ? site : `${status.user.username} · ${site}`;
      const found = status.foundHosts.length === 0 ? '' : ` — found ${status.foundHosts.join(', ')}`;
      return [who, `no mapped repository is on ${site}${found}`];
    }
    case 'connected': {
      const lines = [
        status.user === null ? site : `${status.user.username} · ${site}`,
        `${status.mappedRepos} ${status.mappedRepos === 1 ? 'repo' : 'repos'} mapped via Jira › Setup › Repositories`
      ];
      for (const p of status.problems) {
        if (p.kind === 'cannot-read') lines.push(`cannot read ${p.path} (${p.status})`);
        else if (p.kind === 'origin') lines.push(`${p.repo}: could not read origin`);
        else lines.push(`${p.path}: first ${p.shown} shown`);
      }
      const until = status.retryAt === null ? NaN : Date.parse(status.retryAt);
      if (!Number.isNaN(until) && until > now) {
        // `pollAge` counts backwards from a past stamp, so the window's remaining length is mirrored to one: 90 s ahead reads as the same `90 s`/`1m` an age would.
        lines.push(`rate limited — next read in ${pollAge(new Date(now - (until - now)).toISOString(), now)}`);
      }
      return lines;
    }
  }
}
