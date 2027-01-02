import { useEffect, useRef, useState } from 'react';

import { fetchJiraWorktrees } from '../lib/jira-api';
import { useCoalescedFetch } from './useCoalescedFetch';
import { useMountedRef } from './useMountedRef';
import type { JiraWorktreesPayload } from '../../../shared/types';

/**
 * How long after one `GET /api/jira/worktrees` settles the next is asked, while a session is live. The server answers it with one `git worktree list` per mapped
 * path, so it is not a read to repeat every few seconds, and a tree is a thing a reader looks for some time after starting a Run: half a minute is soon enough.
 */
export const JIRA_WORKTREES_POLL_MS = 30_000;

/**
 * The mapped repos' working trees, for the three surfaces that draw them (#1141): the ticket's Worktrees fold (`JiraTicketBody`), the board cards' chips
 * (`JiraBoardView`) and Setup's list per path (`JiraReposGroup`). The one caller of `fetchJiraWorktrees` (`test/guards/one-home.test.ts`), so the three cannot
 * again differ on when the trees are read.
 *
 * **When.** On mount, when `key` changes, and every `JIRA_WORKTREES_POLL_MS` while `live`. The clock is there because a Run's session cuts its own tree
 * (`jira.mjs worktree`) some time AFTER it goes live: the read that its start triggers lands before the tree exists, and nothing else about the session changes
 * until it ends, so without the clock the tree of a working session was never drawn. With none live there is no timer, and a focus asks nothing either: trees
 * then change only from a terminal, and the next mount is soon enough for those. `useCoalescedFetch` is what keeps a key change during a read to one follow-up.
 *
 * - `on: false` is "not yet": no read and no timer. Turning it on reads.
 * - `key` is what the caller wants a fresh answer for: which sessions are live, which paths are mapped.
 * - `subject` is whose answer it is, for a caller that swaps what it shows in place, as the ticket does on a walk. An answer asked for under another subject
 *   is never returned, so the swapped-in ticket draws nothing until its own read lands. That is why a new subject also aborts the read that is out: the next one
 *   waits for it to settle, which on a stalled link is the whole 60 s deadline, for an answer nobody would draw. A new `key` aborts nothing, since the answer
 *   on its way is still this subject's, and the follow-up behind it is what asks again.
 *
 * **What is held.** The last answer stays through a re-read and after a failed one: a chip that blinked off on every tick, or on one slow `git`, would say a tree
 * had gone. A first read that fails leaves `null`, which every caller draws as no trees, without a word: Setup's rows are where a path's health is said.
 */
export function useJiraWorktrees({
  on,
  key,
  live,
  subject = ''
}: {
  on: boolean;
  key: string;
  live: boolean;
  subject?: string;
}): JiraWorktreesPayload | null {
  const [held, setHeld] = useState<{ subject: string; payload: JiraWorktreesPayload } | null>(null);
  const mounted = useMountedRef();
  // The read that is out, and the subject it was asked for: what the effect below ends when the subject has changed.
  const out = useRef<{ subject: string; abort: AbortController } | null>(null);

  const read = useCoalescedFetch(
    async (signal) => {
      const own = { subject, abort: new AbortController() };
      // The poller's deadline ends the request too, as if `signal` had been handed on itself.
      const expire = (): void => own.abort.abort(signal.reason);
      signal.addEventListener('abort', expire, { once: true });
      out.current = own;
      try {
        // `subject` is this closure's, the one on screen when the read went out, which is the one its answer may be drawn for.
        const payload = await fetchJiraWorktrees(own.abort.signal);
        if (mounted.current) setHeld({ subject, payload });
      } catch {
        // Silent, and what is held stays: see the header. A read ended for a new subject lands here too.
      } finally {
        signal.removeEventListener('abort', expire);
        if (out.current === own) out.current = null;
      }
    },
    { armed: on && live, intervalMs: JIRA_WORKTREES_POLL_MS }
  );

  useEffect(() => {
    if (out.current !== null && out.current.subject !== subject) out.current.abort.abort();
    if (on) void read();
  }, [on, key, subject, read]);

  return held !== null && held.subject === subject ? held.payload : null;
}
