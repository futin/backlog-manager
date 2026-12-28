import { useCallback, useState } from 'react';

import { errorOf, sendGet } from '../lib/http';
import { useMountedRef } from './useMountedRef';
import { useRefreshing } from './useRefreshing';
import type { GitlabPayload } from '../../../shared/types';

/**
 * How long after one `GET /api/gitlab` settles the next is asked (#277: from the answer, not the wall clock). The route reads the server's in-memory MR cache
 * and costs GitLab nothing — the server's own sweep runs on the interval set in Jira › Setup › GitLab (the `gitlab-sync` setting, `1m` by default) — so this
 * period only decides how soon a finished sweep shows. 30 s keeps the Sources row and the MR badges within a half minute of it without a request that would
 * outpace the cache it reads.
 */
export const GITLAB_CLIENT_POLL_MS = 30_000;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/**
 * The fields this route has always sent and a surface dereferences: the Sources row switches on `state`, reads `user === null` and then `.username`, and walks
 * the two lists; the delivery index maps each MR's `keys` and names its repo by `project`. An answer without one is no older API but a foreign or damaged one,
 * so it is a failed read, which every surface already draws. A field added after the route shipped belongs in `withOlderApiDefaults` instead — or, when its
 * absence is itself the right answer, nowhere, as `GitlabStatus.interval` is — and `test/gitlab/gitlab-context.test.tsx` removes each field of the payload in
 * turn and states which of the two it is (#885).
 */
function isPayload(data: unknown): data is GitlabPayload {
  if (!isObject(data) || !isObject(data.status) || !isObject(data.jiraProjects) || !Array.isArray(data.mrs)) return false;
  const { state, user, foundHosts, problems } = data.status;
  if (typeof state !== 'string' || !(user === null || isObject(user)) || !Array.isArray(foundHosts) || !Array.isArray(problems)) return false;
  return data.mrs.every((mr: unknown) => isObject(mr) && typeof mr.project === 'string' && Array.isArray(mr.keys));
}

async function fetchGitlab(signal?: AbortSignal): Promise<GitlabPayload> {
  return sendGet(
    '/api/gitlab',
    async (res) => {
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        throw new Error(errorOf(body, `could not read GitLab (${res.status})`));
      }
      const data: unknown = await res.json().catch(() => null);
      if (!isPayload(data)) throw new Error('unexpected /api/gitlab response');
      return withOlderApiDefaults(data);
    },
    signal
  );
}

/**
 * Fills the fields added since the route shipped (`GitlabMr.review`, `.changes` and `.headSha`, `GitlabProjectView.repos`) where an older API leaves them out —
 * a client rebuilt against a stack that is not yet, or the reverse mid-`docker:sync`. `reviewState` dereferences `review` and `changesPhrase` dereferences
 * `changes`, so a missing one is not "no review" but a throw inside one MR chip that takes the whole Jira section down with it (/ui-verify, 2026-11-13; #885).
 * A missing `headSha` throws nowhere, but `samePush` asks `!== null` and would lapse every ignored pipeline step. `null` and `[]` are exactly what a current
 * API sends for "nothing read yet" and "no candidate repo", so every reader already draws them: no review word, no review button, no file count.
 *
 * `GitlabStatus.interval` (#548) is the one later field deliberately NOT filled: `GitlabSyncGroup` draws no card while it is absent, and any value put here
 * would show an interval the server never named, on a control that then writes to an API without the route.
 */
function withOlderApiDefaults(data: GitlabPayload): GitlabPayload {
  const jiraProjects: GitlabPayload['jiraProjects'] = {};
  for (const [key, views] of Object.entries(data.jiraProjects)) jiraProjects[key] = views.map((v) => (Array.isArray(v.repos) ? v : { ...v, repos: [] }));
  return { ...data, jiraProjects, mrs: data.mrs.map((mr) => ({ ...mr, review: mr.review ?? null, changes: mr.changes ?? null, headSha: mr.headSha ?? null })) };
}

/**
 * The one read of `GET /api/gitlab`, mounted once by the shell's `GitlabProvider` (`hooks/GitlabContext.tsx`). Shaped like `usePullRequests`, minus its enable
 * gate: the Sources row needs GitLab's status whatever the answer is (not configured, no mapped repos), so the poll is armed constant `true` and never stops.
 *
 * A failed read after a success keeps the last `data` and sets `error` beside it; a failed FIRST read leaves `data: null` and sets `error` — the failure
 * lands in this hook's state and nowhere else, so a sibling that reads other contexts renders its own content regardless (spec Review Focus 4). `refresh`
 * resolves the payload it stored, or `null` when the read rejected (after `error` was set) or the shell is gone, and never rejects.
 */
export function useGitlab(): { data: GitlabPayload | null; error: string | null; refresh: () => Promise<GitlabPayload | null> } {
  const [data, setData] = useState<GitlabPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useMountedRef();

  // `signal` is the poller's deadline (#758): a read that never answers is aborted and lands in the catch, like any other failed read.
  const load = useCallback(async (signal: AbortSignal): Promise<GitlabPayload | null> => {
    try {
      const fresh = await fetchGitlab(signal);
      if (!mountedRef.current) return null;
      setData(fresh);
      setError(null);
      return fresh;
    } catch (e) {
      // `error` is set BEFORE the `null` resolves, so a caller that sees `null` finds the reason already stored.
      if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  }, [mountedRef]);

  const refresh = useRefreshing(load, { armed: true, intervalMs: GITLAB_CLIENT_POLL_MS });

  return { data, error, refresh };
}
