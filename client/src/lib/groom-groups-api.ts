import { errorOf, postJson, sendGet } from './http';
import type { GroomDispatchRequest, GroomFinishResult, GroomGroupRequest, GroomGroupsPayload, GroomRefusal, GroomStopResult } from '../../../shared/types';

/**
 * The groom groups' calls, one fetch helper each and nothing else. A refused press rejects with the server's own sentence.
 */

/** A group the server would not start because of some of its items. `refused` names each with the sentence a launch of it alone would have been given. */
export class GroomRefusedError extends Error {
  constructor(
    message: string,
    public readonly refused: GroomRefusal[]
  ) {
    super(message);
    this.name = 'GroomRefusedError';
  }
}

function isRefusal(value: unknown): value is GroomRefusal {
  const row = value as Partial<GroomRefusal> | null;
  return typeof row === 'object' && row !== null && typeof row.id === 'string' && typeof row.reason === 'string';
}

/** `POST /api/agents/dispatch-groom`: start one session on every item in `req.ids`. Resolves with its id. */
export async function startGroom(req: GroomDispatchRequest): Promise<string> {
  const res = await postJson('/api/agents/dispatch-groom', req);
  const body = res.body as { sessionId?: unknown; refused?: unknown } | null;
  if (res.ok && typeof body?.sessionId === 'string') return body.sessionId;
  const message = errorOf(res.body, `could not start the session (${res.status})`);
  const refused = Array.isArray(body?.refused) ? body.refused.filter(isRefusal) : [];
  throw refused.length > 0 ? new GroomRefusedError(message, refused) : new Error(message);
}

/** `GET /api/agents/groom-groups`. Rejects with the abort's reason when `signal` aborts (the poller's deadline, #758). */
export async function fetchGroomGroups(signal?: AbortSignal): Promise<GroomGroupsPayload> {
  return sendGet(
    '/api/agents/groom-groups',
    async (res) => {
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) throw new Error(errorOf(data, `could not read the groom groups (${res.status})`));
      if (typeof data !== 'object' || data === null || !Array.isArray((data as { groups?: unknown }).groups)) {
        throw new Error('unexpected /api/agents/groom-groups response');
      }
      return data as GroomGroupsPayload;
    },
    signal
  );
}

/** `POST /api/agents/groom-stop`: end the group's session and release the claim it holds. */
export async function stopGroom(groupId: string): Promise<GroomStopResult> {
  const res = await postJson('/api/agents/groom-stop', { groupId } satisfies GroomGroupRequest);
  if (!res.ok) throw new Error(errorOf(res.body, `could not stop the session (${res.status})`));
  return res.body as GroomStopResult;
}

/** `POST /api/agents/groom-dismiss`: take the line away. */
export async function dismissGroom(groupId: string): Promise<void> {
  const res = await postJson('/api/agents/groom-dismiss', { groupId } satisfies GroomGroupRequest);
  if (!res.ok) throw new Error(errorOf(res.body, `could not dismiss the group (${res.status})`));
}

/** `POST /api/agents/groom-finish`: start one session on what the group left. Its answer is checked, because the line draws `dropped` as it stands. */
export async function finishGroom(groupId: string): Promise<GroomFinishResult> {
  const res = await postJson('/api/agents/groom-finish', { groupId } satisfies GroomGroupRequest);
  const body = res.body as Partial<GroomFinishResult> | null;
  if (!res.ok || !Array.isArray(body?.dropped) || (body.sessionId !== null && typeof body.sessionId !== 'string')) {
    throw new Error(errorOf(res.body, `could not start the session (${res.status})`));
  }
  return { sessionId: body.sessionId, dropped: body.dropped.filter(isRefusal) };
}
