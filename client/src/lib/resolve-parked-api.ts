import { errorOf, postJson, sendGet } from './http';
import type { AgentDispatchResult, ResolveParkedPayload, ResolveParkedRequest } from '../../../shared/types';

/**
 * The parked block's two calls (.claude/DESIGN.md §8.4.1), one fetch helper each and nothing else: `hooks/useResolveParked.ts` owns when they happen. A refused
 * press rejects with the server's own sentence, which the block shows as it is.
 */

/** `GET /api/agents/resolve-parked`. Rejects with the abort's reason when `signal` aborts (the poller's deadline, #758). */
export async function fetchResolveParked(signal?: AbortSignal): Promise<ResolveParkedPayload> {
  return sendGet(
    '/api/agents/resolve-parked',
    async (res) => {
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) throw new Error(errorOf(data, `could not read the parked items (${res.status})`));
      if (typeof data !== 'object' || data === null || !Array.isArray((data as { runs?: unknown }).runs)) {
        throw new Error('unexpected /api/agents/resolve-parked response');
      }
      return data as ResolveParkedPayload;
    },
    signal
  );
}

/** `POST /api/agents/dispatch-resolve-parked`: start one session on everything still parked in this run. */
export async function dispatchResolveParked(req: ResolveParkedRequest): Promise<AgentDispatchResult> {
  const res = await postJson('/api/agents/dispatch-resolve-parked', req);
  const sessionId = (res.body as { sessionId?: unknown } | null)?.sessionId;
  if (!res.ok || typeof sessionId !== 'string') throw new Error(errorOf(res.body, `could not start the session (${res.status})`));
  return { sessionId };
}
