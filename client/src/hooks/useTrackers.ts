import { useCallback, useMemo, useState } from 'react';

import { doubtfulWrite, errorOf, sendGet, sendJson, UNANSWERED_WRITE } from '../lib/http';
import { hasSyncingTracker, isTrackersPayload, syncCycleMs, TRACKER_CYCLE_MS } from '../lib/tracker';
import { isSyncInterval, type SyncInterval, type TrackerSyncRequest, type TrackersPayload } from '../../../shared/types';
import { useMountedRef } from './useMountedRef';
import { useNewestReadPoll } from './useNewestReadPoll';

/**
 * `GET /api/trackers` — the shell's one instance (the tracker strip spec, §4), provided through `TrackersContext` to the strip chip and to Settings ›
 * General's Sources card and GitHub › Settings' Sync card. Nothing else calls this hook directly: two instances would be two clocks.
 *
 * **On the server's poll clock.** After every answer there is exactly one pending timer, aimed at `newest polledAt + TRACKER_CYCLE_MS +
 * TRACKER_FETCH_SLACK_MS` — just after the server's next sweep should have stamped a fresh `polledAt`. That is what keeps the chip's poll ages honest:
 * the client asks right after the server has answered itself, rather than on a blind interval that drifts against the server's and shows an age up to a
 * cycle stale. The slack covers the sweep's own two requests per repo.
 *
 * - **The floor while a sweep is still landing** — see `nextDelay`: the server stamps repos one at a time, so an answer can catch half a sweep.
 * - **While the server says a repo is syncing** (`row.syncing`), the floor. The stamps cannot say it: after a restart the boot sweep reads repos one at a
 *   time and a cold one costs seconds, so an answer early in it held two stamps a cycle away and seven `null`s, and the deadline from those two left the
 *   popover reading `not polled yet` for five minutes after the sweep had finished them all (2026-12-04). The server knows which repos its running sweep
 *   still owes; while any is owed, the next ask is one second out.
 * - **A one-second floor.** A stamp already older than a cycle (a background tab, a server restarting) would put the deadline in the past; firing at
 *   once and getting the same stale stamp back would loop. One second is the chip's own tick, so nothing faster could show.
 * - **One cycle** from now when no github row has polled yet, and after an error — there is no stamp to aim at, and a failed read retried faster than the
 *   server polls would only hammer a server that is already not answering.
 * - **No timer at all without a github row that syncs.** One fetch, so the Settings card can say "files" or "none", and then nothing: there is no clock
 *   to follow. A row whose sync is `off` (#17) counts as none — nothing on the server moves it, and the one thing that can, this machine's own
 *   `POST /api/trackers/sync`, refetches through the card's own answer.
 * - **Each repo on its own interval** (#17). "The newest stamp plus a cycle" assumed one sweep restamps every repo; with `1m` and `5m` repos it does not,
 *   so the deadline is the EARLIEST next stamp still ahead, each row's stamp plus its own `syncCycleMs`, and a row is DUE for one base cycle after its own
 *   cycle ends — never for its whole second cycle, which for a `5m` repo would be five minutes of asking every second.
 * - **Focus still refetches at once**, and re-arms from that answer — the pending timer is cleared first, so there is never more than one.
 * - **Only the newest read may write** (#231). Two reads can be in flight at once — the focus refetch, the timer's read, `saveInterval`'s refetch — and
 *   they can settle out of order. Clearing the timer cancels no fetch, so an older answer landing last would repaint older stamps (a countdown jumps back
 *   up, a just-saved interval's pill snaps back), re-aim the timer from them, and, had it failed, raise `error` over a good answer. Each read takes a
 *   sequence number and a superseded one does nothing at all when it settles. The newest always settles and arms its own timer, so the one-timer rule
 *   holds. A counter rather than an `AbortController`: an abort rejects the fetch, and `catch` would then have to tell a superseded read from a real
 *   failure or every overlap would raise `error` and arm a cycle-long retry. The one controller here is the read's DEADLINE (`POLL_FETCH_TIMEOUT_MS`,
 *   #758), never supersession: a read with no answer in that time IS a failure, and the timer — set only once a read settles — needs it to re-arm.
 * - **A hidden tab parks the timer** (#822): a timer that fires while the page is hidden asks nothing, and the read runs the moment the tab is visible again.
 *
 * The counter, the timer, the deadline and the park are `lib/newest-read-poll.ts`'s, through `hooks/useNewestReadPoll.ts` (#822) — the shape this hook
 * had by hand, lifted into one home for it, `useJira` and `useJiraMentions`; this file keeps only the read, the guard, the state and `nextDelay`.
 *
 * A failed fetch keeps whatever is in state and raises `error`, exactly as `useBoard` does: a card that emptied itself on one failed poll would report
 * "no trackers" for a network blip, which is a stronger claim than the failure supports.
 */
export const TRACKER_FETCH_SLACK_MS = 500;

/** The schedule's floor — see the header. */
const MIN_DELAY_MS = 1_000;

export interface TrackersState {
  data: TrackersPayload | null;
  loading: boolean;
  error: boolean;
  reload: () => void;
  /**
   * GitHub › Settings' one write (#17): `POST /api/trackers/sync`, then a refetch, so the picker shows the value the SERVER now reads rather than the one
   * clicked. Resolves on every outcome and never throws — a refusal is a reading for the card, not an exception for its click handler. After a write the
   * server took, and after one it never answered, it resolves only once that refetch has settled (#884), so a control disabled for the save's length is
   * never judged against the value from before it.
   */
  saveInterval: (repo: string, interval: SyncInterval) => Promise<void>;
  /** The last refused `saveInterval` per repo — the answer's own `error`, shown as that repo's row hint — cleared by the next pick for that repo, or by a
   *  read in which that repo's interval has changed. NOT by any read: a scheduled poll or a focus refetch would wipe it within a second, and a refused pick
   *  does not move the pill, so the hint is the only sign the click was answered at all (final review M6). */
  refusals: Readonly<Record<string, string>>;
}

/**
 * How long to wait after this answer before asking again, or `null` for "don't".
 *
 * **A sweep is not an instant.** The server stamps repos one after another — about 0.8 s each, so five connected repos spread their stamps over ~4 s
 * (measured on the running stack while building the strip). An answer taken mid-sweep therefore holds some fresh stamps and some a whole cycle old, and
 * aiming only at the newest would leave the old ones' popover rows reading `0s` on a full bar until the NEXT answer, a cycle later. So while any healthy
 * repo is DUE — a cycle old but not yet two, i.e. its restamp is landing now — the next ask is the one-second floor, which collects the rest of the sweep
 * within a few answers. Overdue and failing repos never hurry it: an overdue stamp means the server is not polling that repo, a failing one's stamp does not
 * move, and fetching every second for either would be a loop that learns nothing.
 *
 * That includes the newest stamp itself. Its deadline passing with nothing due means every stamp is overdue or failing — a background tab, a stalled
 * poller, every repo forbidden — and the floor there would be a permanent 1 Hz loop (caught in the final review), so the next ask is one whole cycle
 * away instead, which is still often enough for the chip's `overdue` to stay true. The floor is only for a deadline that is near, never one already gone.
 */
function nextDelay(data: TrackersPayload, now: number): number | null {
  if (!hasSyncingTracker(data.projects)) return null;
  // A sweep the server is still walking: its next stamp lands within seconds, not a cycle — see "While the server says a repo is syncing" above.
  if (data.projects.some((p) => p.syncing)) return MIN_DELAY_MS;
  let stamped = false;
  let deadline = Infinity;
  let due = false;
  for (const p of data.projects) {
    const cycle = p.source === 'github' ? syncCycleMs(p.interval) : null;
    if (cycle === null || p.polledAt === null) continue;
    const ms = Date.parse(p.polledAt);
    if (Number.isNaN(ms)) continue;
    stamped = true;
    const next = ms + cycle + TRACKER_FETCH_SLACK_MS - now;
    if (next > 0 && next < deadline) deadline = next;
    const age = now - ms;
    if (p.access === 'ok' && age >= cycle && age < cycle + TRACKER_CYCLE_MS) due = true;
  }
  if (!stamped) return TRACKER_CYCLE_MS;
  if (due) return MIN_DELAY_MS;
  if (deadline === Infinity) return TRACKER_CYCLE_MS;
  return Math.max(deadline, MIN_DELAY_MS);
}

export function useTrackers(): TrackersState {
  const [state, setState] = useState<Pick<TrackersState, 'data' | 'loading' | 'error'>>({ data: null, loading: true, error: false });
  // Each refusal remembers the interval its repo had when it was refused, so a read can tell "still true" from "superseded".
  const [refused, setRefused] = useState<Readonly<Record<string, { error: string; interval: SyncInterval | null }>>>({});
  // Guards `saveInterval`'s refusal against a hook that unmounted while its POST was out; the poll's own reads are retired by `useNewestReadPoll`.
  const mounted = useMountedRef();

  // The scheduling — one timer, newest read wins (see "Only the newest read may write" in the header), the #758 deadline, the hidden-tab park and focus —
  // is `useNewestReadPoll`'s (#822); what is this hook's is the read, its guard, the state it writes and `nextDelay`.
  const { reload } = useNewestReadPoll(
    (signal) =>
      sendGet<unknown>(
        '/api/trackers',
        (res) => {
          if (!res.ok) throw new Error(String(res.status));
          return res.json();
        },
        signal
      )
        .then((data) => {
          // Checked here rather than trusted in the readers: both map over the
          // two arrays, so a wrong-shaped 200 would throw inside a render and
          // take the page down with it. A malformed body lands on the same
          // `error` path an unreachable API does — one "no usable answer"
          // state, not two.
          if (!isTrackersPayload(data)) throw new Error('malformed /api/trackers response');
          return data;
        }),
    {
      onAnswer: (data) => {
        setState({ data, loading: false, error: false });
        // A refusal survives a read that still shows the value it was refused against; one whose repo has since moved is about a setting that is gone.
        setRefused((prev) => {
          const next: Record<string, { error: string; interval: SyncInterval | null }> = {};
          for (const [repo, r] of Object.entries(prev)) {
            if (data.projects.some((p) => p.repo === repo && p.interval === r.interval)) next[repo] = r;
          }
          return next;
        });
        return nextDelay(data, Date.now());
      },
      onFailure: () => {
        setState((prev) => ({ data: prev.data, loading: false, error: true }));
        return TRACKER_CYCLE_MS;
      }
    }
  );

  /*
   * Refetch once the server took the write, and once its outcome is unknown — never after a plain refusal, which must leave the old value selected with the reason
   * beside it and has nothing to find out. `reload` is also what re-aims the schedule, which matters here: turning the last repo back on from `off` is the
   * one moment a card with no timer needs one again.
   *
   * A 2xx puts the saved interval into the held payload at once (#884). The server has confirmed it, so this is not the clicked value drawn on hope, and the
   * next answer replaces the payload whole, so a server that kept something else still wins. Without it, a refetch that failed would leave the old interval
   * drawn as current, and picking that old value again would be dropped as "no change" while the server ran the new one.
   *
   * No answer is not "no change" (#818's write deadline, `lib/http.ts`): the write may have landed. So the reason says that, and the refetch decides — one
   * that shows the interval moved clears the reason in `onAnswer`, one that shows the old value keeps it.
   *
   * One refusal DID change something (#1024): the 409 whose `off` was stored and could not be undone names that interval in its body. It goes into the held
   * payload and the refusal is stored against it, so the pill shows `off` and the sentence outlives the reads that say the same. The refetch after it is there
   * to retire a read that was already out with the older interval.
   *
   * So only a 4xx whose body was read whole says that nothing changed. A body lost on the way may have been that 409, and a 5xx may follow a write that landed
   * (`writeFailure` in `lib/agents.ts` has the cases), so both refetch like no answer does.
   */
  const saveInterval = useCallback(
    async (repo: string, interval: SyncInterval): Promise<void> => {
      // A new pick answers the old refusal, whatever this one's answer turns out to be.
      setRefused(({ [repo]: _dropped, ...rest }) => rest);
      const from = state.data?.projects.find((p) => p.repo === repo)?.interval ?? null;
      const refuse = (error: string, against: SyncInterval | null = from): void => {
        if (mounted.current) setRefused((prev) => ({ ...prev, [repo]: { error, interval: against } }));
      };
      const hold = (stored: SyncInterval): void => {
        if (!mounted.current) return;
        setState((prev) => ({
          ...prev,
          data: prev.data && { ...prev.data, projects: prev.data.projects.map((p) => (p.repo === repo ? { ...p, interval: stored } : p)) }
        }));
      };
      // The refusal, or `null` for a write the server took. Read inside the write's deadline, so a refusal cut off halfway is no answer either.
      let refusal: { error: string; stored: SyncInterval | null; unchanged: boolean } | null;
      try {
        refusal = await sendJson('/api/trackers/sync', { repo, interval } satisfies TrackerSyncRequest, async (res) => {
          if (res.ok) return null;
          const read: { body: unknown } | null = await res.json().then(
            (b: unknown) => ({ body: b }),
            () => null
          );
          const body = read?.body;
          const whole = read !== null && res.status < 500;
          const stored = typeof body === 'object' && body !== null ? (body as { interval?: unknown }).interval : undefined;
          return {
            error: errorOf(body, whole ? `refused (${res.status})` : doubtfulWrite(res.status)),
            stored: isSyncInterval(stored) ? stored : null,
            unchanged: whole && !isSyncInterval(stored)
          };
        });
      } catch {
        refuse(UNANSWERED_WRITE);
        await reload();
        return;
      }
      if (refusal !== null) {
        if (refusal.stored !== null) hold(refusal.stored);
        refuse(refusal.error, refusal.stored ?? from);
        if (!refusal.unchanged) await reload();
        return;
      }
      hold(interval);
      await reload();
    },
    [reload, state.data]
  );
  const refusals = useMemo(() => Object.fromEntries(Object.entries(refused).map(([repo, r]) => [repo, r.error])), [refused]);

  return { ...state, reload, saveInterval, refusals };
}
