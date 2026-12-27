import { useCallback, useEffect, useRef, useState } from 'react';

import { MOVE_SETTLE_MS, type JiraMove } from '../lib/jira-moves';
import { postJiraWrite } from '../lib/jira-api';
import type { JiraIssue, JiraIssueTransitionRequest, JiraTransition } from '../../../shared/types';

/** How long a refused drop's sentence stays under its card before it clears itself (DESIGN.md §8.9.1 — the card's own failure line). */
export const MOVE_FAILURE_MS = 6_000;

export interface JiraMoves {
  /** Every card moved and not yet confirmed: key → the status it was dropped into. Laid over the polled list by `usePickedJiraBoard`. */
  moves: ReadonlyMap<string, JiraMove>;
  /** Key → the sentence a refused write carried; present for `MOVE_FAILURE_MS` or until `clearFailure`. */
  failures: ReadonlyMap<string, string>;
  /** Drops `issue` into `t.to` at once and writes the transition; a key already moving is left alone. */
  move: (issue: JiraIssue, t: JiraTransition) => void;
  /** Hands the hook each polled list: an entry whose issue already reads its destination `name` is confirmed and goes. */
  reconcile: (raw: readonly JiraIssue[]) => void;
  clearFailure: (key: string) => void;
}

/**
 * The optimistic half of the board's drag-and-drop (spec §4.6): what is held between a drop and the poll that confirms it.
 *
 * **One entry per key, ended three ways.** A write that FAILS removes it (the card snaps back) and leaves the server's sentence in `failures`. A poll that
 * reports the destination status removes it (`reconcile`). A write that LANDED but is never confirmed removes it `MOVE_SETTLE_MS` after its own landing —
 * Jira's search index trails a transition by seconds, so a poll right after the write can still say the OLD status and must not snap the card back, yet a
 * move nobody confirms (a workflow post-function moved the issue on again) cannot be pinned forever. Each landing starts its own clock, so two cards
 * dropped ten seconds apart clear ten seconds apart.
 *
 * Any 2xx is a landing, whatever the body says: `reread: false` is the server's re-read failing AFTER the write stood (`postJiraWrite`).
 *
 * The maps live in refs as well as state: `move`'s "already moving" test and `reconcile`'s "was it dropped meanwhile" test must read the latest map, not the
 * one a closure captured, and a write that settles after the entry was reconciled away must not bring it back. A write that settles after UNMOUNT still
 * calls `onWrote` (the write happened; the page's counter should move) but sets no state and arms no timer.
 */
export function useJiraMoves(onWrote: () => void): JiraMoves {
  const [moves, setMoves] = useState<ReadonlyMap<string, JiraMove>>(() => new Map());
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(() => new Map());
  const movesRef = useRef(moves);
  const failuresRef = useRef(failures);
  const settleTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const failureTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const mounted = useRef(true);
  const onWroteRef = useRef(onWrote);
  onWroteRef.current = onWrote;

  // `true` in the body, not only in the initializer — StrictMode's mount → cleanup → remount (`useMountedRef` says why).
  useEffect(() => {
    mounted.current = true;
    const settle = settleTimers.current;
    const fail = failureTimers.current;
    return () => {
      mounted.current = false;
      settle.forEach(clearTimeout);
      fail.forEach(clearTimeout);
      settle.clear();
      fail.clear();
    };
  }, []);

  const commitMoves = useCallback((next: ReadonlyMap<string, JiraMove>) => {
    movesRef.current = next;
    if (mounted.current) setMoves(next);
  }, []);
  const commitFailures = useCallback((next: ReadonlyMap<string, string>) => {
    failuresRef.current = next;
    if (mounted.current) setFailures(next);
  }, []);

  /** Removes a key's entry and the settle clock that would have removed it again (a later move of the same key must not inherit it). */
  const drop = useCallback(
    (keys: readonly string[]) => {
      const next = new Map(movesRef.current);
      for (const k of keys) {
        next.delete(k);
        clearTimeout(settleTimers.current.get(k));
        settleTimers.current.delete(k);
      }
      commitMoves(next);
    },
    [commitMoves]
  );

  const clearFailure = useCallback(
    (key: string) => {
      clearTimeout(failureTimers.current.get(key));
      failureTimers.current.delete(key);
      if (!failuresRef.current.has(key)) return;
      const next = new Map(failuresRef.current);
      next.delete(key);
      commitFailures(next);
    },
    [commitFailures]
  );

  const move = useCallback(
    (issue: JiraIssue, t: JiraTransition) => {
      const key = issue.key;
      if (movesRef.current.has(key)) return;
      clearFailure(key);
      // The handlers below answer for THIS entry object, never for whatever the key holds when the write settles. A poll can confirm the move before its
      // write answers (the entry goes), and the user can then drag the same card again (a new entry under the same key): matching by key alone let the
      // first write's late answer stamp `landedAt` on, or delete, the second move — and a late refusal would print a failure under a card whose current
      // move is fine. Identity is the token because the map is only ever replaced through `commitMoves`, never mutated in place.
      const mine: JiraMove = { to: t.to, landedAt: null };
      commitMoves(new Map(movesRef.current).set(key, mine));
      postJiraWrite('transition', { key, transitionId: t.id } satisfies JiraIssueTransitionRequest).then(
        () => {
          onWroteRef.current();
          // Not ours any more: reconciled away mid-flight (and perhaps moved again since), or the page is gone.
          if (!mounted.current || movesRef.current.get(key) !== mine) return;
          commitMoves(new Map(movesRef.current).set(key, { to: t.to, landedAt: Date.now() }));
          settleTimers.current.set(
            key,
            setTimeout(() => drop([key]), MOVE_SETTLE_MS)
          );
        },
        (err: unknown) => {
          if (!mounted.current || movesRef.current.get(key) !== mine) return;
          drop([key]);
          commitFailures(new Map(failuresRef.current).set(key, err instanceof Error ? err.message : String(err)));
          failureTimers.current.set(
            key,
            setTimeout(() => clearFailure(key), MOVE_FAILURE_MS)
          );
        }
      );
    },
    [clearFailure, commitFailures, commitMoves, drop]
  );

  const reconcile = useCallback(
    (raw: readonly JiraIssue[]) => {
      if (movesRef.current.size === 0) return;
      // Statuses compare by `name` only: the category is Jira's grouping and two workflows can share a name across categories.
      const done = raw.filter((i) => movesRef.current.get(i.key)?.to.name === i.status.name).map((i) => i.key);
      if (done.length > 0) drop(done);
    },
    [drop]
  );

  return { moves, failures, move, reconcile, clearFailure };
}
