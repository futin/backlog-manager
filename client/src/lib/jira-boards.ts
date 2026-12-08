import { countdownReading, pollAge, pollProgress, type PollReading } from './tracker';
import { JIRA_POLL_MS, SYNC_INTERVALS } from '../../../shared/types';
import type { JiraAccess, JiraBoardStatus, JiraProjectRef, JiraStatusPayload } from '../../../shared/types';
import { JIRA_429_RED_MS, JIRA_SWEEP_CALL_CEILING } from './jira';

/**
 * jira-boards.ts — the chip's meters and the board picks: the calls meter, the sweep and poll readings, which board the page opens on, and
 * Setup's board and project lists.
 *
 * Split out of `lib/jira.ts` (#696), whose file header holds the rules every `lib/jira*.ts` module keeps — above all, nothing reads a clock of
 * its own: `now` is a required parameter wherever an age is printed.
 */

// ── Meters and picks ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The chip popover's calls meter: how much of `JIRA_SWEEP_CALL_CEILING` the last tick spent (capped at full), and whether Jira refused a call inside
 * `JIRA_429_RED_MS`. An unparseable `last429At` is not red; a stamp in the future (a skewed clock) still is, being no older than the window.
 */
export function callsReading(calls: JiraStatusPayload['calls'], now: number): { fraction: number; red: boolean } {
  const at = calls.last429At === null ? NaN : Date.parse(calls.last429At);
  return {
    fraction: Math.min(calls.sweep / JIRA_SWEEP_CALL_CEILING, 1),
    red: !Number.isNaN(at) && now - at < JIRA_429_RED_MS
  };
}

/**
 * The Jira poller's base tick as the Connection card prints it — `15 s` today — derived from `JIRA_POLL_MS` (`shared/types.ts`) so the card cannot keep
 * saying 15 s after the poller's tick moves (#739: `sweepLine` and `JiraConnectionGroup` each typed the literal). Whole seconds only: `JIRA_POLL_MS` is a
 * whole number of them, pinned by a test, so this never prints `12.5 s`.
 */
export function jiraPollEvery(): string {
  return `${JIRA_POLL_MS / 1000} s`;
}

/**
 * The Connection card's last-sweep reading, in the two halves it draws: `lead` — `every <jiraPollEvery()> · 12 calls` while the poller is `armed` (a tick is
 * scheduled; the server's base tick is `JIRA_POLL_MS`), `idle · 12 calls` otherwise — and `rate`, the 429 clause: `last 429 4m ago` (through `pollAge`) or
 * `no 429 since start`, with `red` set by `callsReading`'s own window so this card and the chip's meter agree on when Jira "recently refused". An unparseable
 * `last429At` still says a 429 happened, but not when, and is never red.
 */
export function sweepLine(armed: boolean, calls: JiraStatusPayload['calls'], now: number): { lead: string; rate: string; red: boolean } {
  const lead = `${armed ? `every ${jiraPollEvery()}` : 'idle'} · ${calls.sweep} ${calls.sweep === 1 ? 'call' : 'calls'}`;
  if (calls.last429At === null) return { lead, rate: 'no 429 since start', red: false };
  const age = pollAge(calls.last429At, now);
  return { lead, rate: age === null ? 'last 429 at an unknown time' : `last 429 ${age} ago`, red: callsReading(calls, now).red };
}

/**
 * One sentence per `access` that is not `ok`, for the Connection card's red line (the server's own `detail` follows it). `ok` is `null`: nothing is wrong,
 * so nothing is drawn. `unconfigured` is here for completeness — the page is never drawn then, the rail hides it.
 */
export function accessPhrase(access: JiraAccess): string | null {
  switch (access) {
    case 'ok':
      return null;
    case 'unconfigured':
      return 'Jira is not configured on this server';
    case 'unsupported':
      return 'this site is not Jira Cloud';
    case 'unauthorized':
      return 'Jira rejected the credentials';
    case 'forbidden':
      return 'Jira refused a call (403)';
    case 'rate-limited':
      return 'Jira is rate-limiting this server (429)';
    case 'unreachable':
      return 'Jira did not answer';
  }
}

/**
 * The syncing board the chip's clock follows: the one whose NEXT poll (`polledAt` plus its interval) comes first. A board that has never polled is due
 * now and so outranks every other; an `off` board has no next poll at all and is never chosen. `null` when nothing syncs, which the chip reads as `sync
 * off`. `_now` is accepted for call-site symmetry with the other readings and deliberately unused: ordering by due instant needs no clock, since the same
 * `now` would shift every candidate equally.
 */
export function soonestBoard(boards: readonly JiraBoardStatus[], _now: number): JiraBoardStatus | null {
  let best: JiraBoardStatus | null = null;
  let bestDue = Infinity;
  for (const b of boards) {
    const ms: unknown = SYNC_INTERVALS[b.interval];
    if (typeof ms !== 'number') continue;
    const polled = b.polledAt === null ? NaN : Date.parse(b.polledAt);
    const due = Number.isNaN(polled) ? -Infinity : polled + ms;
    if (best === null || due < bestDue) {
      best = b;
      bestDue = due;
    }
  }
  return best;
}

/**
 * The Jira chip's POLL reading: `pollProgress` on the soonest syncing board's own interval (`SYNC_INTERVALS`, not the GitHub cycle — Jira has no slack constant to
 * add, and a board is restamped at its interval). An empty bar with no syncing board — `—` when there are no boards at all, `sync off` (amber, the state
 * `TrackerChip` names the same way) when every board is off — and `…` before the soonest one has polled, an empty bar because nothing has been read yet.
 * `overdue` is a full amber bar after two silent intervals, `pollProgress`' own threshold. Those last three rungs are `countdownReading` (lib/tracker.ts).
 */
export function jiraPollReading(boards: readonly JiraBoardStatus[], now: number): PollReading {
  const soonest = soonestBoard(boards, now);
  if (soonest === null) return boards.length === 0 ? { value: '—', fraction: null, tone: 'green' } : { value: 'sync off', fraction: null, tone: 'amber' };
  return boardPollReading(soonest, now, false);
}

/**
 * One board's `next` meter in the chip popover (its row beside the `now` button — the dashboard's sync row, carried over): `syncing…` on a full green bar
 * while that board's `now` is out, `sync off` (amber, empty) for a board with no interval, else the countdown to `polledAt` plus its own interval through
 * `countdownReading` — `…` before its first poll, `overdue` after two silent intervals. The chip's POLL meter is this reading on `soonestBoard`, so the
 * pill and the row it came from cannot count one board two ways. A failing board keeps its countdown: the failure is the row's red sub-line, worded by
 * `failurePhrase`, and a red bar would say the same thing a second time with fewer words.
 */
export function boardPollReading(board: JiraBoardStatus, now: number, syncing: boolean): PollReading {
  if (syncing) return { value: 'syncing…', fraction: 1, tone: 'green' };
  const interval: unknown = SYNC_INTERVALS[board.interval];
  if (typeof interval !== 'number') return { value: 'sync off', fraction: null, tone: 'amber' };
  return countdownReading(pollProgress(board.polledAt, now, interval), '…');
}

const byName = (a: JiraBoardStatus, b: JiraBoardStatus): number => a.name.localeCompare(b.name);

/**
 * The per-browser key holding which board the Board page draws (`usePersistedState`, so the value is JSON). What is stored there is only ever a PREFERENCE:
 * `pickBoard` below resolves it against the live list on every render, so a stale or hand-edited value can never become a request.
 */
export const JIRA_BOARD_KEY = 'backlog-manager.jira-board';

/** The boards by name — the picker's order, and the order `pickBoard`'s fallback takes the first of, so the two cannot disagree about "first". */
export function boardsByName(boards: readonly JiraBoardStatus[]): JiraBoardStatus[] {
  return [...boards].sort(byName);
}

/**
 * Which board the page draws: the one the browser stored when it is still there, else the first by name. The stored value is `unknown` because it is
 * persisted — a deleted board (here or in another browser), garbage, or a number all fall through to the first by name, and the caller never asks the
 * server for a board that is not in the list. `null` only when there are no boards at all.
 */
export function pickBoard(storedId: unknown, boards: readonly JiraBoardStatus[]): JiraBoardStatus | null {
  if (typeof storedId === 'string') {
    const stored = boards.find((b) => b.id === storedId);
    if (stored !== undefined) return stored;
  }
  return boardsByName(boards)[0] ?? null;
}

/** Setup's list order: by name, with boards that are not syncing (`off`) after every board that is. */
export function boardsForSetup(boards: readonly JiraBoardStatus[]): JiraBoardStatus[] {
  const rank = (b: JiraBoardStatus): number => (b.interval === 'off' ? 1 : 0);
  return [...boards].sort((a, b) => rank(a) - rank(b) || byName(a, b));
}

/** The projects Setup still owes a repository: every one the status carries whose key has no `repos` entry. */
export function unmappedProjects(status: Pick<JiraStatusPayload, 'projects' | 'repos'>): JiraProjectRef[] {
  return status.projects.filter((p) => !Object.prototype.hasOwnProperty.call(status.repos, p.key));
}
