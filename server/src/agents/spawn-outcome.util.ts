import { HttpException } from '@nestjs/common';

import type { Machine } from './dashboards/dashboards.service';

/**
 * spawn-outcome.util.ts — what a failed `POST /api/spawn` says about whether a session started (#877).
 *
 * Every launch reserves the work it is about to start (an item, a project, a resume lock, a Jira key and its branch, a pull request) and drops the
 * reservation when the spawn fails, so the next click is free. That is right for a failure that proves nothing started: a non-2xx answer, which is the
 * dashboard saying no, and a connection that was never made. It is wrong for the rest. A call that timed out, a connection that dropped after the request
 * went out, and a 2xx carrying no session id all leave the question open, and dropping the reservation on one of them let the next click start a second
 * session on the same work. `AgentsService.launch` tells the two apart, and `SpawnOutcomeUnknown` carries the open answer to whoever holds a reservation,
 * which keeps it for at most `RUN_STALE_MS`. The accepted price is that wait after a launch that did die; the alternative was two sessions.
 */

/** Ends every unknown outcome's sentence, because the reader is the only one who can go and look. */
export const SPAWN_UNKNOWN_SUFFIX = ' — a session may have started; look for it in the dashboard before you start another';

/** The machine a launch was judged for, as much of it as a starting entry records: never its `cfg`, which holds the token. */
export type LaunchedOn = Pick<Machine, 'id' | 'label' | 'host' | 'home'>;

/**
 * A spawn that failed without saying whether a session started. Still the 502 `{ error }` such a failure has always been. It is a class and not a phrase in the
 * message because every launch path decides on it, and a reworded sentence must not change what they decide.
 */
export class SpawnOutcomeUnknown extends HttpException {
  /** What `spawnOutcomeUnknown` reads: a property rather than `instanceof`, for the realm boundary `dashboardError`'s comment describes. */
  readonly spawnOutcomeUnknown = true;

  /** `reason` is the failure's own sentence, without the suffix, so a caller that rewords it keeps the suffix last. */
  constructor(
    readonly reason: string,
    /** Set by `orchestrate` alone: the controller marks this machine as starting, and it never resolves the request's machine itself. */
    readonly launchedOn: LaunchedOn | null = null
  ) {
    super({ error: `${reason}${SPAWN_UNKNOWN_SUFFIX}` }, 502);
  }
}

export function spawnOutcomeUnknown(e: unknown): e is SpawnOutcomeUnknown {
  return typeof e === 'object' && e !== null && (e as { spawnOutcomeUnknown?: unknown }).spawnOutcomeUnknown === true;
}

/**
 * The `cause.code`s undici's `fetch` rejects with before a connection exists. A closed list, so an unlisted failure counts as unknown: the cost of that
 * mistake is a wait or a look at the dashboard, and the cost of the other one is two sessions on one piece of work. `ETIMEDOUT` is left out on purpose,
 * because an established socket can die with it too.
 */
const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** Whether a rejected `fetch` never reached the dashboard at all, so it cannot have started anything. */
export function neverConnected(e: unknown): boolean {
  const cause = typeof e === 'object' && e !== null ? (e as { cause?: unknown }).cause : undefined;
  const code = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  return typeof code === 'string' && NEVER_CONNECTED.has(code);
}
