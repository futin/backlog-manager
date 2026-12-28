import { runBlockPhrase, runYields } from '../../../shared/jira-sessions';
import type { JiraAction, JiraIssue, JiraSessionsPayload, JiraStatusPayload, PermissionMode } from '../../../shared/types';
import type { JiraConfig } from './jira-config';

/**
 * jira-actions.ts — what a Run on a ticket is: the Run chip's state and its title, the skill a prompt names, and the permission mode
 * the launch sheet opens on.
 *
 * Split out of `lib/jira.ts` (#696), whose file header holds the rules every `lib/jira*.ts` module keeps — above all, nothing reads a clock of
 * its own: `now` is a required parameter wherever an age is printed.
 */

/** What the Run chip reads of the status: the project mapping, `null` when the settings holding it are not known, and the live map. */
export interface RunStatus {
  repos: JiraStatusPayload['repos'] | null;
  live: JiraStatusPayload['live'];
}

/** The two halves put together where a component holds `useJiraContext`'s answer. */
export const runStatus = (data: Pick<JiraStatusPayload, 'live'>, config: JiraConfig): RunStatus => ({
  repos: config.state === 'ready' ? config.repos : null,
  live: data.live
});

/**
 * The Run chip's states (spec §6.1, §7), for one issue against the status. Order is the spec's: a project with no mapped path is `no-repo` (dashed, the
 * title names Setup › Repositories) however the rest reads, so a `live` session on a project whose mapping was removed afterwards draws the dashed chip too —
 * the live STRIP beside it, which reads `status.live` alone, still carries the session and its Stop. Otherwise `ready`.
 *
 * **What `live` reads (Jira sessions §7.3; ruling 95; narrowed by the quiet-only Run gate, spec 2026-11-17-jira-quiet-run-gate-design.md, Design → Client).**
 * `live` means "the server would refuse a Run here", and it reads the same two sources ruling 95 unions — the sessions payload and `status.live` — because
 * each is ahead of the other in a window the chip must not offer a Start in. What changed is that a live `run` link no longer holds the key by being live:
 * the server lets a Run start beside live Runs that ALL yield (`runYields`, `shared/jira-sessions.ts` — quiet, and seen in the dashboard's latest good read),
 * so the chip does too. `live` is then any of:
 * - a `starting` reservation in `status.live` — the sessions payload cannot carry one, and the server refuses a second Start beside it;
 * - a confirmed `status.live` entry whose session the payload holds no live `run` link for — a Run the server has just confirmed and the 15 s sessions poll
 *   has not seen, which nobody can yet call quiet;
 * - a live `run` link on the key in the payload that does not yield — working, waiting on a person, not quiet yet, or unseen by the dashboard;
 * - no payload at all (not loaded yet, or a page mounted without the provider) and any `status.live` entry — so a first paint can never offer a Start the
 *   server would refuse.
 * What stays `ready` is a live `branch` or `manual` link (a session somebody started in a terminal, found by its branch), an ended link, and live Runs that
 * all yield. Reading a payload link's own `row` against the payload's own `reachable` is what keeps this the server's answer: the payload is the reconciler's
 * latest read, the same rows `reserve` reads.
 *
 * "Mapped" is the status' own `repos`: at least ONE path for the issue's project. An empty list (a hand-edited Jira settings the server kept) is unmapped, which
 * `unmappedProjects` (`jira-boards.ts`) does not say — it asks only whether the key is present, because the Repositories card's warning is about a key nobody has
 * touched, and the chip is about whether Start has a place to run.
 *
 * **`unread`** (#916): `repos` is `null` while the Jira settings could not be read, so whether the project is mapped is not known and `no-repo` would be a
 * guess. A Run that is known to hold the key still reads `live`: `status.live` and the sessions payload do not come from the settings store.
 */
export function runChipState(
  issue: JiraIssue,
  status: RunStatus,
  sessions: JiraSessionsPayload | null = null
): 'unread' | 'no-repo' | 'live' | 'ready' {
  if (status.repos === null) return runHold(issue.key, status, sessions) === null ? 'unread' : 'live';
  const paths: unknown = status.repos[issue.project.key];
  if (!Array.isArray(paths) || paths.length === 0) return 'no-repo';
  return runHold(issue.key, status, sessions) === null ? 'ready' : 'live';
}

/**
 * The disabled chip's `title` for a `live` state — `a Run on <KEY> is <why>`, ending in the words the server's 409 (`<KEY> has a Run <why>`) ends with — or
 * `null` when the chip is not `live`. First match wins, in `runChipState`'s order: a reservation is `starting`; a confirmed entry the payload has no live link
 * for, or no payload at all, is `not quiet yet` (nothing current says otherwise); else the phrase of the NEWEST live `run` link on the key that does not
 * yield, which is the one the server's `runBlock` names too.
 */
export function runBlockTitle(
  issue: JiraIssue,
  status: RunStatus,
  sessions: JiraSessionsPayload | null
): string | null {
  if (runChipState(issue, status, sessions) !== 'live') return null;
  return `a Run on ${issue.key} is ${runHold(issue.key, status, sessions)?.phrase}`;
}

/**
 * When the session a `live` chip is held by started, for its `Running · <age>`, or `null` when the chip is not `live`. The same hold `runBlockTitle` puts
 * into words, so the age and the title always speak of one session (#936): the chip once picked the newest open `run` link for its age, which a quiet Run
 * started after the working one made a different session from the one the title named.
 */
export function runHoldSince(issue: JiraIssue, status: RunStatus, sessions: JiraSessionsPayload | null): string | null {
  if (runChipState(issue, status, sessions) !== 'live') return null;
  return runHold(issue.key, status, sessions)?.since ?? null;
}

/** What holds a key: why a Run there would be refused, in `runBlockTitle`'s words, and when the holding session started. */
interface RunHold {
  phrase: string;
  since: string;
}

/**
 * What holds `key`, or `null` when nothing does. The one body behind the exports above. `since` is the holding link's own start, or the live entry's when no
 * link explains the hold (a reservation, or a confirmed Run the sessions payload has not seen).
 */
function runHold(key: string, status: Pick<JiraStatusPayload, 'live'>, sessions: JiraSessionsPayload | null): RunHold | null {
  const entry = status.live[key];
  if (entry?.starting === true) return { phrase: 'starting', since: entry.startedAt };
  if (sessions === null) return entry === undefined ? null : { phrase: 'not quiet yet', since: entry.startedAt };
  const runs = sessions.links.filter((l) => l.key === key && l.how === 'run' && l.endedAt === null);
  if (entry !== undefined && !runs.some((l) => l.sessionId === entry.sessionId)) return { phrase: 'not quiet yet', since: entry.startedAt };
  const newestFirst = [...runs].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  for (const l of newestFirst) {
    if (!runYields(l, l.row, sessions.reachable)) {
      return { phrase: runBlockPhrase(l, l.row, sessions.reachable) ?? 'not quiet yet', since: l.startedAt };
    }
  }
  return null;
}

/** The slash command a skill's prompt opens with (`/jira-groom {key}` → `/jira-groom`) — the menu's quiet right-hand hint — or `null` for a prompt that is prose. */
export function skillCommand(prompt: string): string | null {
  const first = prompt.trimStart().split(/\s/, 1)[0];
  return first.startsWith('/') && first.length > 1 ? first : null;
}

/**
 * Whether a Start's refusal says a Jira write landed before it failed. The server does assign, then transition, THEN the spawn, and a failure after a landed
 * write ends its own sentence `— the assign stands` (a transition that failed after the assign) or `— the Jira writes stand` (the re-read, the re-composition
 * or the spawn) — `ASSIGN_STANDS` and `WRITES_STAND` in `jira-dispatch.service.ts`. A refusal before any write (400, 409, 503) carries neither, so the sentence
 * is the only signal the client has that the ticket has changed under a sheet that is still showing a refusal.
 *
 * One thing may follow it: a spawn nobody knows the outcome of ends in advice to look for the session (`SPAWN_UNKNOWN_SUFFIX`, #877). The match stays anchored
 * to the end with that one tail spelled out, so a refusal that merely quotes the phrase is still not taken for it.
 */
export function jiraWritesStand(message: string): boolean {
  return /— the (?:assign stands|Jira writes stand)(?: — a session may have started; look for it in the dashboard before you start another)?$/.test(message);
}

/**
 * The permission mode the launch sheet's `Permissions` select opens on for an action (spec §7). `setting` is `Settings.jiraDefaultPermission`: a mode wins
 * for every action, `context` included; `''` (per action) gives `plan` for `context`, which opens a session to read and wait, and `acceptEdits` for `execute`
 * and for a skill, which are there to change things. NOT capped by the dashboard's ceiling — that is the sheet's job (`clampMode` over `modesUpTo`), because
 * the ceiling is a fact about the host and this is a pure function of the action and the setting. `setting` is required, so no caller can forget it and
 * quietly drop the reader's default.
 */
export function defaultModeFor(action: JiraAction, setting: '' | PermissionMode): PermissionMode {
  if (setting !== '') return setting;
  // `review` edits code and pushes like `execute`, so it takes the same default (CodeRabbit spec §5.2); only `context` reads and plans. `reply` takes
  // `acceptEdits` too, though its session writes nothing: it must run `jira.mjs` through Bash, which `plan` mode refuses, and read-only is the prompt's
  // own rule (plan ruling R3), as `review` and `execute` rely on theirs.
  return action === 'context' ? 'plan' : 'acceptEdits';
}
