import { useCallback, useMemo, useRef, useState } from 'react';

import { fetchPrResolves, fetchPullRequests, refreshPullRequests } from '../lib/prs-api';
import { useMountedRef } from './useMountedRef';
import { usePrMergeStatus, type PrMergeStatus } from './usePrMergeStatus';
import { useRefreshing } from './useRefreshing';
import type { PrResolveState, PullRequestsPayload } from '../../../shared/types';

/**
 * How long after one `GET /api/prs` settles the next is asked (#277: from the answer, not the wall clock). A minute: each read is one GraphQL query per
 * registered repo against GitHub's separate GraphQL budget, and the page's own writes re-read the PR they touched, so a faster poll would spend that budget
 * on rows nobody changed.
 */
export const PRS_POLL_MS = 60_000;

/**
 * The one read of `GET /api/prs` (`.claude/DESIGN.md` §8.11). Mounted once, by the shell's `PullRequestsProvider` (`hooks/PullRequestsContext.tsx`, spec §4.9a)
 * while a GitHub project is registered; GitHub › PRs and Settings' `Access` card (`GithubAccessGroup`, §8.6) read its context. The rail counts open PRs
 * on every page, so the read is no longer a page's to arm. The server's PR cache has no timer of its own, so this mount is what arms it — `armed` is
 * constant `true`, as `useMachines`'s is — and it stops when no GitHub project is registered. Enters through `useRefreshing` (mount + focus + the coalesced
 * timer), so two `refresh()` calls during one read fold into one follow-up rather than two requests (#277).
 *
 * A failed read after a success keeps the last `data` and sets `error` beside it: the page draws the rows it has and says the refresh failed, instead of
 * blanking a list a person is part-way through reading. The next answer clears `error`. `refresh` resolves whatever happened — the task catches its own
 * failure — so a caller can `await` it after a write without a `try`. State is set only while mounted (`useMountedRef`): a read can land after the page is gone.
 *
 * What `refresh` resolves is the payload it just stored, or `null` when the read rejected (after `error` was set) or the page is already gone. A caller that
 * awaits a re-read and then judges it — the page's 30 s update timer asks whether the answer it just waited for carries a changed row — must judge THAT
 * answer: the hook's `data` as the caller's closure sees it is the render before the await, so reading it afterwards compares the old rows with themselves.
 * `null` is the one value for "there is no fresh answer to judge", so the caller needs neither a `try` nor a second look at `error` to tell it apart.
 *
 * **The resolve states ride the same tick** (spec 2026-11-17-pr-conflict-resolve-design.md, "The board"): `GET /api/agents/pr-resolve` is asked beside
 * `GET /api/prs`, in the one task `useRefreshing` coalesces, so a Resolve conflicts row and its status line are never a poll behind the PR they describe and
 * no second timer exists for them. The two reads are not equals: the PR read alone decides `error` and what `refresh` resolves, because the page's own error
 * line and the update timer's verdict are both about PRs. A failed resolves read keeps the last `resolves` and says nothing — the server answers it from
 * memory and a file scan, so a failure is the network or a proxy page, which the PR read beside it will already be reporting.
 *
 * **The merge job's status rides it too** (`usePrMergeStatus`, `GET /api/pr-merge`): the `Merge log` chip has no clock of its own. The task starts that read
 * and never waits for it, so a slow one delays nothing here.
 */
export interface PullRequestsRead {
  data: PullRequestsPayload | null;
  error: string | null;
  refresh: () => Promise<PullRequestsPayload | null>;
  /** Every PR with a live resolve session or an outcome file, from the last resolves read that answered; `[]` until one does. */
  resolves: PrResolveState[];
  /** The merge job's status and this device's last-seen number. */
  merge: PrMergeStatus;
  /**
   * Force a read through the same coalesced request (spec §4.7): `repo` names the repo to force, `null` forces every one. Resolves the payload it stored, or
   * `null` as `refresh` does. A press landing while a read is out starts nothing: it parks in one slot and the follow-up the flight queues turns into the
   * `POST /api/prs/refresh`, so there is never a second request in flight and a `refresh()` that arrived meanwhile resolves that POST's payload.
   */
  press: (repo: string | null) => Promise<PullRequestsPayload | null>;
  /** The press that is parked or in flight (`repo: null` = every repo, also what two different named presses merge into); `null` when none. */
  pressing: { repo: string | null } | null;
}

type Press = { repo: string | null };

export function usePullRequests(): PullRequestsRead {
  const [data, setData] = useState<PullRequestsPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resolves, setResolves] = useState<PrResolveState[]>([]);
  const [pressing, setPressing] = useState<Press | null>(null);
  const mountedRef = useMountedRef();
  const { payload: mergePayload, seen, markSeen, read: readMerge } = usePrMergeStatus();
  // The press waiting for the next request to start. The task takes it (and clears it) when it begins, so a press that lands during that request's flight
  // is a new slot for the follow-up, never lost and never merged into a POST already on the wire.
  const pendingPress = useRef<Press | null>(null);

  // `signal` is the poller's deadline (#758), handed to every request of the tick — a press's POST included: one that never answers is aborted, and the PR
  // read lands in the catch below.
  const load = useCallback(async (signal: AbortSignal): Promise<PullRequestsPayload | null> => {
    const press = pendingPress.current;
    pendingPress.current = null;
    if (press !== null && mountedRef.current) setPressing(press);
    // All three reads leave in the same tick, the PR read first. The other two turn a failure of their own into "keep the last", so neither can
    // ever land in `error`; the PR read's rejection still does. The flight waits for the resolves, whose line the rows draw, and not for the merge job's
    // status (`usePrMergeStatus`).
    const prsRead = press === null ? fetchPullRequests(signal) : refreshPullRequests(press.repo ?? undefined, signal);
    const resolvesRead = fetchPrResolves(signal).then(
      (payload) => {
        if (mountedRef.current) setResolves(payload.resolves);
      },
      () => undefined
    );
    readMerge();
    try {
      const [fresh] = await Promise.all([prsRead, resolvesRead]);
      // An unmounted page stored nothing, so it resolves nothing either: a payload handed back here would be one no `data` ever held.
      if (!mountedRef.current) return null;
      setData(fresh);
      setError(null);
      return fresh;
    } catch (e) {
      // `error` is set BEFORE the `null` resolves, so a caller that sees `null` finds the reason already stored.
      if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      // A press parked during this request is still pending, and the control it drives stays busy until that one answers.
      if (press !== null && mountedRef.current) setPressing(pendingPress.current);
    }
  }, [mountedRef, readMerge]);

  const refresh = useRefreshing(load, { armed: true, intervalMs: PRS_POLL_MS });

  const press = useCallback(
    (repo: string | null): Promise<PullRequestsPayload | null> => {
      const held = pendingPress.current;
      // Two presses for different repos, or any unnamed one, ask for every repo: one POST that covers both beats two.
      pendingPress.current = held === null || held.repo === repo ? { repo } : { repo: null };
      setPressing(pendingPress.current);
      return refresh();
    },
    [refresh]
  );

  const merge = useMemo(() => ({ payload: mergePayload, seen, markSeen }), [mergePayload, seen, markSeen]);

  return { data, error, refresh, resolves, merge, press, pressing };
}
