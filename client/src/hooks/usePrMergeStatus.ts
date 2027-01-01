import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { fetchPrMerge, readSeen, seenState, writeSeen } from '../lib/pr-merge';
import type { PrMergePayload } from '../../../shared/types';

/** What GitHub › PRs knows about the merge job: the status read's last answer and this device's last-seen number. */
export interface PrMergeStatus {
  /** `null` until a read answers. A later failed read keeps the last answer. `unseen` is zero unless the answer still counts from what this device has seen. */
  payload: PrMergePayload | null;
  seen: number | null;
  /** Marks `seq` seen. The stored number never goes down. */
  markSeen: (seq: number) => void;
}

const NONE = { total: 0, needsPerson: 0 };

/**
 * `GET /api/pr-merge` for the `Merge log` chip (`.claude/DESIGN.md` §8.11). No timer and no trigger of its own: `usePullRequests` calls `read` on its one
 * coalesced tick, so the counts are on the PR poll's clock. Mounted there, by the shell, which is also what lets the in-memory copy of the seen number outlive
 * a page switch when storage throws.
 *
 * **Nothing waits for it.** The tick starts the read and does not await it: a status read that hangs would otherwise hold the PR poll's flight, and with it the
 * next poll, every re-read after a write and Refresh. So the one-request rule is kept here: `read` does nothing while one is out. That one ends by `sendGet`'s
 * own deadline or by the unmount's abort, and the tick after it asks from whatever has been seen by then.
 *
 * **Stale counts.** The server counts from the `since` it was asked with, so an answer asked for before the chip was pressed still counts the entries the press
 * marked seen. Each answer is therefore kept with its `since`, and its counts are drawn only while that is not below the seen number.
 */
export function usePrMergeStatus(): PrMergeStatus & { read: () => void } {
  const [answer, setAnswer] = useState<{ payload: PrMergePayload; since: number | null } | null>(null);
  const [seen, setSeen] = useState<number | null>(null);
  const flight = useRef<AbortController | null>(null);
  const memory = useRef<number | null>(null);

  // Storage is read on every use, so another tab's press reaches this one; memory covers a storage that throws, and the larger of the two wins.
  const current = useCallback((): number | null => {
    const stored = readSeen();
    if (stored !== null && (memory.current === null || stored > memory.current)) memory.current = stored;
    return memory.current;
  }, []);

  const keep = useCallback((seq: number): void => {
    memory.current = seq;
    writeSeen(seq);
  }, []);

  // The abort is also how a late answer is known to be unwanted. Clearing the ref lets a remount (StrictMode's) start its own.
  useEffect(
    () => () => {
      flight.current?.abort();
      flight.current = null;
    },
    []
  );

  const read = useCallback((): void => {
    if (flight.current !== null) return;
    const controller = new AbortController();
    flight.current = controller;
    const since = current();
    void fetchPrMerge(since, controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) return;
        // A log that was read and is empty has been seen up to 0, so its first entries count as new. One that could not be read says nothing about what is
        // in it.
        if (payload.error === null) {
          const { seed } = seenState(payload.newest ?? 0, current(), false);
          if (seed !== null) keep(seed);
        }
        setSeen(memory.current);
        setAnswer({ payload, since });
      })
      // The chip only decorates the page: the last answer stays, and the PR read beside this one reports a dead link.
      .catch(() => undefined)
      .finally(() => {
        if (flight.current === controller) flight.current = null;
      });
  }, [current, keep]);

  const markSeen = useCallback(
    (seq: number): void => {
      const { seed } = seenState(seq, current(), true);
      if (seed !== null) keep(seed);
      setSeen(memory.current);
    },
    [current, keep]
  );

  const payload = useMemo((): PrMergePayload | null => {
    if (answer === null) return null;
    const { since } = answer;
    const fresh = since !== null && seen !== null && since >= seen;
    return fresh && seenState(answer.payload.newest, seen, false).count ? answer.payload : { ...answer.payload, unseen: NONE };
  }, [answer, seen]);

  return useMemo(() => ({ payload, seen, markSeen, read }), [payload, seen, markSeen, read]);
}
