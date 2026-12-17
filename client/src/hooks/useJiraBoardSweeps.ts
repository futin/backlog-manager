import { useSyncExternalStore } from 'react';

import { errorOf, postJson } from '../lib/http';
import type { JiraIdRequest } from '../../../shared/types';

/**
 * useJiraBoardSweeps / sweepJiraBoard — the one home of a single board's manual sync (`POST /api/jira/boards/sweep { id }`, #472), read by every surface that
 * offers it: the shell Jira chip's per-board icons and the Board page band's `Sync now`. A module store rather than state in either component, because the two
 * must say the same thing about one sweep: a press on the Board page has to read `syncing…` in the chip's popover opened a second later, and the popover
 * unmounts on close while the chip outlives every section — so neither owner could hold it for the other.
 *
 * `sweeping` is the set of board ids whose sweep is out. A second press on a board already out starts nothing (the double click the state alone cannot
 * guard). It is a set, not one slot, because two boards' sweeps are independent: the server serialises them itself (`boardSaved` waits for the sweep in
 * flight). `refused` keeps the server's sentence per board until that board's next press. A settled sweep — refused or not — calls the caller's `then`,
 * which is the shell status's `reload`: that moves the board's age everywhere and, through `useJiraBoard`'s `polledAt` watch, the Board page's cards. A
 * refused sweep re-reads too, because a board deleted elsewhere is exactly the case where the list is stale.
 *
 * Not a sweep of the whole site (`useSweep('jira')`, the chip head's `Sync now`) and not the Mentions check (`sweepJiraMentions`): those are refused in a
 * 429 window, this one is not — a manual-only (`off`) board is the one a per-board sync exists for.
 */
export interface JiraBoardSweeps {
  sweeping: ReadonlySet<string>;
  refused: ReadonlyMap<string, string>;
}

const EMPTY: JiraBoardSweeps = { sweeping: new Set(), refused: new Map() };
let snapshot: JiraBoardSweeps = EMPTY;
const listeners = new Set<() => void>();

function publish(next: JiraBoardSweeps): void {
  snapshot = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function sweepJiraBoard(id: string, then: () => void): void {
  if (snapshot.sweeping.has(id)) return;
  publish({ sweeping: new Set(snapshot.sweeping).add(id), refused: without(snapshot.refused, id) });
  void postJson('/api/jira/boards/sweep', { id } satisfies JiraIdRequest)
    .then(
      (answer) => (answer.ok ? null : errorOf(answer.body, `sweep failed (${answer.status})`)),
      () => 'API unreachable'
    )
    .then((refusal) => {
      const sweeping = new Set(snapshot.sweeping);
      sweeping.delete(id);
      publish({ sweeping, refused: refusal === null ? snapshot.refused : new Map(snapshot.refused).set(id, refusal) });
      then();
    });
}

export function useJiraBoardSweeps(): JiraBoardSweeps {
  return useSyncExternalStore(subscribe, () => snapshot);
}

/** Tests only: a module store outlives a test's render, so a suite that presses a sync drops what it left behind. */
export function resetJiraBoardSweeps(): void {
  publish(EMPTY);
}

/** A copy of `map` without `key` — the same map back when it holds no such key. */
function without(map: ReadonlyMap<string, string>, key: string): ReadonlyMap<string, string> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}
