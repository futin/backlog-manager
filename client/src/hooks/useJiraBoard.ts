import { useCallback, useEffect, useRef, useState } from 'react';

import { sendGet } from '../lib/http';
import { parseJiraBoardIssues } from '../lib/jira-api';
import { newerStamp } from '../lib/newer-stamp';
import type { JiraBoardIssuesPayload, JiraIssue, SyncInterval } from '../../../shared/types';
import { useJiraContext } from './JiraContext';
import { BOARD_TRACKER_POLL_MS } from './useBoard';
import { useCoalescedFetch } from './useCoalescedFetch';
import { useMountedRef } from './useMountedRef';

/**
 * One Jira board's cached issue list — `GET /api/jira/boards/:id/issues` — for the Board page (Jira phase 2).
 *
 * **Polled on `BOARD_TRACKER_POLL_MS`, not on the board's own interval.** The server's sweep is what the board's interval paces; the route this reads
 * answers from that cache with no outbound call, so asking it every 15 s is cheap, and it is what keeps the page's rendered poll age close to the real
 * one (the reason `useBoard` gives for the same constant). The board's interval only decides whether there is anything to poll: `armed` while an id is
 * chosen and the board syncs. A board that is `off` — or whose interval is not known yet (`null`) — is read until one read succeeds and then only on `reload`,
 * because nothing on the server moves its cache. "Until one succeeds" is on the same timer (#880): with no timer at all, an `off` board first opened while the
 * API restarted stayed empty until the page was left and opened again. The first success disarms it; a `reload` that fails after that does not arm it again,
 * because the list is held and only the press was lost.
 *
 * Built on `useCoalescedFetch`, so the client poller rule holds: one request of its own in flight, the timer armed by an answer, and a trigger that lands
 * mid-flight (the id changing, `reload`, a tick) folded into ONE follow-up. The task reads the id through a ref, so that follow-up asks for the board the
 * id is NOW, not the one it was when the flight began. A change of id also aborts the flight (#1141): its list would be dropped, and the follow-up waits for
 * it to settle, so on a slow link the new board read `loading` for the rest of the old board's transfer, up to its 60 s deadline.
 *
 * **State belongs to an id.** The held list is stamped with the id it was read for, and only an answer for the CURRENT id may write: switching boards
 * never shows the old board's cards under the new name, and a late answer for the board the page has left is dropped rather than painted over. While the
 * held list is for another id the hook reads as empty and `loading`. A `null` id reads as empty and not loading — there is nothing to wait for.
 *
 * A failed read keeps the list already held (for the same id) and raises `error`, as `useBoard` does: one dropped poll is not "this board is empty".
 * A 404 is the one failure that is a fact, not a dropped poll: the board was deleted in another browser. The shell's status is re-read at once, so the page
 * falls to the first board by name now and not at that board's next poll (up to its whole interval, and never for a page of `off` boards).
 *
 * **A newer sweep in the status asks at once.** The shell's `GET /api/jira` carries each board's `polledAt`; when the one for the board on screen moves past
 * the stamp of the list held, the list is read now rather than at the next 15 s tick — and, for an `off` board, rather than never. The chip popover's `now`
 * (`POST /api/jira/boards/sweep`) re-reads the status when its sweep lands, so this is how a manual sweep reaches the cards without the chip knowing the
 * Board page exists. The scheduled sweeps ride it too, for free: the status is already polled at the soonest board's next sweep.
 *
 * **`nudge` is how a write elsewhere reaches this list** (Jira phase 3, plan ruling R7). The issue modal's landed write bumps a counter `JiraView` owns and
 * hands down; a CHANGE of that number asks at once, through the same coalesced `request` every other trigger uses, whatever the interval — `off` included,
 * because an `off` board is otherwise read only on mount and a write would never show on it (spec §6.1: every write reloads the board). The server spliced
 * the re-read issue into every cache holding it before the write's 200, so this one read is what moves the card now rather than at the next 15 s tick. A
 * counter rather than a callback the modal calls: the modal never reaches into the board's hook, and only the number's change means anything — mount is the
 * id effect's job, so the value the hook is mounted with asks for nothing of its own.
 */
export interface JiraBoardState {
  issues: JiraIssue[];
  polledAt: string | null;
  loading: boolean;
  error: boolean;
  /** Reads now, whatever the interval; resolves when that read settles and never rejects. */
  reload: () => Promise<unknown>;
}

interface Held {
  id: string;
  issues: JiraBoardIssuesPayload['issues'];
  polledAt: JiraBoardIssuesPayload['polledAt'];
  error: boolean;
  /** A read of this id has succeeded, so what is held is a list and not only a failure. */
  read: boolean;
}

const NO_ISSUES: JiraIssue[] = [];

export function useJiraBoard(id: string | null, interval: SyncInterval | null, nudge: number): JiraBoardState {
  const [held, setHeld] = useState<Held | null>(null);
  const mounted = useMountedRef();
  const idRef = useRef(id);
  idRef.current = id;
  const { config, reload: reloadStatus } = useJiraContext();
  const reloadStatusRef = useRef(reloadStatus);
  reloadStatusRef.current = reloadStatus;
  // The shell status's stamp for this board — see "A newer sweep in the status asks at once" in the header.
  const statusPolledAt = id === null || config.state !== 'ready' ? null : (config.boards.find((b) => b.id === id)?.polledAt ?? null);

  // The read that is out, and the board it asked for. `retired` is set by the id effect below when the page has left that board: such a read writes nothing,
  // not even if the id has come back by the time it settles, because the follow-up behind it asks for that board afresh.
  const out = useRef<{ id: string; retired: boolean; abort: AbortController } | null>(null);

  // `signal` is the poller's deadline (#758): a read that never answers is aborted and lands in the catch, like any other failed read.
  const load = useCallback(async (signal: AbortSignal): Promise<void> => {
    const asked = idRef.current;
    if (asked === null) return;
    const own = { id: asked, retired: false, abort: new AbortController() };
    const wanted = (): boolean => mounted.current && !own.retired && idRef.current === asked;
    const expire = (): void => own.abort.abort(signal.reason);
    signal.addEventListener('abort', expire, { once: true });
    out.current = own;
    try {
      const answer = await sendGet<unknown>(
        `/api/jira/boards/${encodeURIComponent(asked)}/issues`,
        (res) => {
          if (res.status === 404 && wanted()) reloadStatusRef.current();
          if (!res.ok) throw new Error(String(res.status));
          return res.json();
        },
        own.abort.signal
      );
      const parsed = parseJiraBoardIssues(answer);
      if (parsed === null) throw new Error('malformed board response');
      if (wanted()) setHeld({ id: asked, ...parsed, error: false, read: true });
    } catch {
      if (wanted()) {
        setHeld((prev) => {
          const same = prev !== null && prev.id === asked;
          return { id: asked, issues: same ? prev.issues : NO_ISSUES, polledAt: same ? prev.polledAt : null, error: true, read: same && prev.read };
        });
      }
    } finally {
      signal.removeEventListener('abort', expire);
      if (out.current === own) out.current = null;
    }
  }, [mounted]);

  const neverRead = held !== null && held.id === id && held.error && !held.read;
  const armed = id !== null && ((interval !== null && interval !== 'off') || neverRead);
  const request = useCoalescedFetch(load, { armed, intervalMs: BOARD_TRACKER_POLL_MS });

  // Mount, and a new id: end the read of a board the page has left, then ask at once. A null id asks for nothing.
  useEffect(() => {
    const left = out.current;
    if (left !== null && left.id !== id) {
      left.retired = true;
      left.abort.abort();
    }
    if (id !== null) void request();
  }, [id, request]);

  // A nudge: ask at once when the number MOVES. The ref remembers the last value acted on, so the mount (which the effect above already covers), an id
  // change and StrictMode's second effect pass all compare equal and ask nothing twice.
  const nudgeRef = useRef(nudge);
  useEffect(() => {
    if (nudgeRef.current === nudge) return;
    nudgeRef.current = nudge;
    if (id !== null) void request();
  }, [nudge, id, request]);

  // A newer sweep in the status: ask at once when the status's stamp for the board on screen is LATER than the stamp of the list held for it. An older one is
  // the list poll having seen the sweep first, and asking on it read the whole list a second time for nothing (#1141). Only once a
  // list for THIS id is held — before that the id effect's read is already out, and a second trigger would fold into a follow-up nobody needs. The deps
  // are the two strings, not `held`, so a read that comes back with the same stamp (the two caches can only disagree for one poll) asks nothing again.
  const heldId = held?.id ?? null;
  const heldPolledAt = held?.polledAt ?? null;
  useEffect(() => {
    if (id === null || heldId !== id || statusPolledAt === null || !newerStamp(statusPolledAt, heldPolledAt)) return;
    void request();
  }, [id, heldId, heldPolledAt, statusPolledAt, request]);

  if (id === null) return { issues: NO_ISSUES, polledAt: null, loading: false, error: false, reload: request };
  if (held === null || held.id !== id) return { issues: NO_ISSUES, polledAt: null, loading: true, error: false, reload: request };
  return { issues: held.issues, polledAt: held.polledAt, loading: false, error: held.error, reload: request };
}
