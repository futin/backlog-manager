import { useMemo, useState } from 'react';

import { fetchWatchdog, updateWatchdogConfig } from '../lib/agents';
import { useRefreshingPoll, withFirstReadRetry } from './useRefreshing';
import { patchEdit, useSettingSave, type SaveError } from './useSettingSave';
import { useMountedRef } from './useMountedRef';
import type { WatchdogConfig, WatchdogStatus } from '../../../shared/types';

/**
 * How long after one `GET /api/agents/watchdog` settles the next is asked
 * (#277: from the answer, not the wall clock), while the sweeper reports
 * `armed` AND the caller asked to be live — `WatchdogMonitor`'s state line
 * ("next check in 42s") and its per-row heartbeat ages both have to move on
 * their own for either to be worth showing at all. 5s, the identical cadence
 * `useOrchestratorRuns`' own `POLL_MS` uses for the live run strip, and for
 * the same balancing act: fast enough that the card reads as live rather
 * than stale, slow enough that leaving Runs › Watchdog open all afternoon
 * costs a trickle of same-origin GETs rather than a flood. A slow answer slows
 * the poll rather than stacking requests behind it.
 *
 * task-18: this number used to be justified by a Settings row. It no longer
 * is — Settings passes `live: false` and prints nothing that moves — and the
 * monitor mounts only in watchdog mode, so the poll now exists exactly while
 * someone is looking at it.
 */
export const WATCHDOG_POLL_MS = 5_000;

/**
 * How long after one read settles the next is asked (#277) while the sweeper is NOT armed — `idle` or `off` — and the caller asked to be live (#270). It used
 * to be never: the poll existed only while the last reading was `armed`, so a monitor opened on an idle sweeper sat on "idle" through a run starting, because
 * the sweeper arms off a run.json the server reads and nothing on this page fires the focus event that was the only other way back in. A slow cadence rather
 * than the armed one because nothing on screen ticks while idle — the reading only has to notice the phase CHANGE, and the fast poll takes over on the render
 * that lands `armed`. 15 s, the same number `BOARD_TRACKER_POLL_MS` (useBoard.ts) uses for the app's other "something may move without an event here" poll — a
 * few GETs a minute for a tab left open all afternoon. This read alone does not put a new run on screen, nor arm the sweeper for one started from a terminal:
 * the route only reports. `WatchdogMonitor` asks for the runs payload on every reading that is not `armed` (#851), and THAT read does both, so a run that
 * starts is on screen within one cycle of its run file.
 */
export const WATCHDOG_IDLE_POLL_MS = 15_000;

/**
 * A `POST /api/agents/watchdog/config` that was refused or got no answer
 * (`SaveError`), carrying the field it was about (bug-24).
 *
 * A second state field rather than a second meaning for `error`, because the
 * two failures need two PLACES on screen and one field can only be rendered
 * in one of them. A failed GET is a group-level fact — there is no config to
 * bind a control to, so the whole group is replaced by a notice. A failed
 * POST is the opposite: `status` is intact and every control still reads a
 * real server value, so the only thing missing is a line saying THIS change
 * was refused, and that line belongs beside the control that was changed.
 * `field` is what buys that placement: without it a consumer can only render
 * a group-level banner, which is the shape that made the original defect
 * possible (the message rendered in the one branch a successful GET had
 * already made unreachable).
 *
 * `field` is `null` for a patch with no keys — an unattributable failure
 * still carries its message, because a `saveError` that renders nowhere is
 * exactly the bug this type exists to end.
 */
export type WatchdogSaveError = SaveError & { field: keyof WatchdogConfig | null };

/**
 * The watchdog's own status (design §4.2, §6.4) — the one hook both
 * `WatchdogMonitor` (Runs › Watchdog) and `WatchdogGroup` (Settings) read,
 * mount + focus (`useRefreshingPoll`), plus a live poll — fast while `armed`, slow
 * (`WATCHDOG_IDLE_POLL_MS`) otherwise, since #270: armed-only, the shape
 * `useOrchestratorRuns` established, left an idle monitor blind to a run
 * starting, because nothing on this page fires an event when one does.
 * #277: never two reads of its own in flight — a mount, focus, `reload` or
 * tick that lands mid-flight queues one follow-up behind it
 * (`lib/coalesced-poll.ts`); `save` is a write and stays outside that, except
 * that its answer retires a read asked before it.
 *
 * `live` (task-18) is the second half of that same "only poll when there is
 * something to poll FOR" argument, moved from the hook's own knowledge to
 * the caller's. The hook can see `phase === 'armed'`; it cannot see whether
 * anything it feeds actually renders a reading that changes on a clock.
 * Settings, after the monitor took its State row and Activity feed away,
 * renders four knobs and nothing else — a poll there redraws identical
 * output forever — so it passes `live: false`. The monitor takes the
 * default. `live: false` skips the poll and NOTHING else: the retry of a
 * failed first read (`withFirstReadRetry`, #1142), the mount fetch, the focus refetch, `save()` and the error posture below are
 * deliberately identical under both settings, because those are how a
 * Settings group learns the sweeper's config changed on another device, and
 * that has nothing to do with whether anything on screen ticks.
 *
 * Unlike `useAgents`/`useOrchestratorRuns`, this hook surfaces `error` as
 * its own field rather than keeping the last answer in silence, or a
 * synthesized "off" when there is none (#864). Those two hooks feed passive board chrome that says nothing
 * about a failed read: the last answer stays on screen, and before a first one
 * "couldn't reach the API" and "the feature is off" render identically. This
 * hook feeds a Settings group whose whole job is to report on ITSELF — a
 * silent fallback to some default status would tell an operator staring at
 * "off" that the watchdog is disabled when the truth is this tab simply
 * could not reach the server, which is a materially different fact to act
 * on. `status` therefore stays whatever it last WAS (or `null`, before the
 * first successful answer) on a failure, and `error` carries the reason
 * alongside it — the same "leave the last good value on screen" fallback
 * `useOrchestratorArchive`'s own `refresh` takes, but paired with a field a
 * caller can actually render a message from, because both of this hook's
 * consumers need to say something a plain silent no-op would not.
 *
 * `save` is `useSettingSave`'s, which owns the rules of the write (#1024), and
 * `status.config` carries the picks it has not settled yet.
 *
 * It posts the patch and replaces `status` directly from the POST's own
 * response — never a `reload()` call afterwards. `writeWatchdogConfig`
 * merges the patch it receives over the file's OWN current contents and
 * `POST /api/agents/watchdog/config` returns the full resulting
 * `WatchdogStatus` for exactly this reason (design §5.3): a second GET
 * immediately after the POST would answer the identical question the POST's
 * response already carried, at the cost of a second round trip the Settings
 * group's own redraw does not need.
 */
export function useWatchdog(opts: { live?: boolean } = {}): {
  status: WatchdogStatus | null;
  error: string | null;
  saveError: WatchdogSaveError | null;
  reload: () => Promise<void>;
  save: (patch: Partial<WatchdogConfig>) => Promise<string | null>;
} {
  const { live = true } = opts;

  const [held, setHeld] = useState<WatchdogStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Flipped false on unmount, checked before every setState below — a
  // request can land after the component is gone (see `useMountedRef` for the
  // mechanics, StrictMode included).
  const mountedRef = useMountedRef();

  // The read itself; what `reload` and the poll tick both run, through
  // `useRefreshingPoll` below so it is never in flight twice. `signal` is
  // the poller's deadline (#758): a read that never answers is aborted and
  // lands in the catch below.
  const load = async (signal: AbortSignal, isCurrent: () => boolean): Promise<void> => {
    try {
      const fresh = await fetchWatchdog(signal);
      if (mountedRef.current && isCurrent()) {
        install(fresh);
        readLanded();
        // `saveError` is deliberately NOT cleared here. This reload runs on
        // the window's schedule (mount, and every focus), not the user's: a
        // tab switch must not erase the one line telling them their change
        // never stuck. And the freshly-read `config` this very call just
        // installed is what makes that line TRUE rather than stale — the
        // values on screen are once again the server's own, which is
        // precisely what the message says. The next save attempt is the only
        // thing that clears it.
      }
    } catch (e) {
      // The last good status stays on screen (see the class comment above)
      // — only `error` changes, so a transient hiccup does not blank out a
      // State row that was reading real data a moment ago.
      if (mountedRef.current && isCurrent()) {
        setError(e instanceof Error ? e.message : 'failed to load watchdog status');
      }
    }
  };

  // The live poll: a timer chain that exists only while the caller asked to be live, re-armed `WATCHDOG_POLL_MS` after each answer while `status?.phase`
  // reads `'armed'` and `WATCHDOG_IDLE_POLL_MS` after it otherwise (#270 — it used to be armed-ONLY, and an idle monitor never noticed a run starting until
  // a focus event). `useOrchestratorRuns`' own polling makes the related trade — a surface left open and unattended must not spend that whole stretch
  // polling fast for a state that is not moving — but this one cannot go fully quiet, because the phase change it is waiting for has no event on this page.
  // So `live` alone is this hook's `armed` input to `useRefreshingPoll` (#277), and the phase picks only the period: the render that lands `'armed'`
  // re-arms the pending timer on the fast one, and the render that finds `'idle'`/`'off'` again re-arms it on the slow one. Before the first answer
  // (`status` null, or a failed first read) the slow period applies too, so a monitor whose first GET failed retries rather than sitting on its error until
  // focus. A read already in flight when the phase flips still lands; the timer it arms is the one the next render re-arms.
  //
  // `live` sits in the call rather than wrapping the hook, so a caller that ever flips the flag gets the timer armed or cleared on that render like any
  // other input. `live: false` still means no timer at either period once a status has been read; before that, a failed read is asked again (#1142).
  const { trigger: reload, supersede } = useRefreshingPoll(
    load,
    withFirstReadRetry(held === null && error !== null, {
      armed: live,
      intervalMs: held?.phase === 'armed' ? WATCHDOG_POLL_MS : WATCHDOG_IDLE_POLL_MS
    })
  );

  const install = (fresh: WatchdogStatus): void => {
    setHeld(fresh);
    setError(null);
  };

  // A failed save touches neither `held` nor `error`: `error` keeps meaning
  // "this tab could not READ the watchdog" for the consumer that renders it.
  const { pending, failure, save, readLanded } = useSettingSave<Partial<WatchdogConfig>, WatchdogStatus>({
    write: updateWatchdogConfig,
    install,
    supersede,
    reread: reload,
    shape: patchEdit(),
    holdsValue: held !== null
  });

  const status = useMemo(() => (held === null || pending === null ? held : { ...held, config: { ...held.config, ...pending.edit } }), [held, pending]);

  // The field is the failed patch's first key. Every control posts exactly one
  // key; only a follow-up that merged two quick picks holds more, and then the
  // message stands under the first of them. A patch with no keys at all
  // reports `null` rather than dropping the message.
  const saveError = useMemo<WatchdogSaveError | null>(() => {
    if (failure === null) return null;
    const { edit, ...why } = failure;
    const [first] = Object.keys(edit) as (keyof WatchdogConfig)[];
    return { field: first ?? null, ...why };
  }, [failure]);

  return { status, error, saveError, reload, save };
}
