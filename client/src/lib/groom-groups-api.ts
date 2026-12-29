import { errorOf, postJson } from './http';
import type { GroomDispatchRequest, GroomRefusal } from '../../../shared/types';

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
