import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import { hasTracker } from '../lib/tracker';
import type { PrResolveState, PullRequestsPayload } from '../../../shared/types';
import { useTrackersContext } from './TrackersContext';
import { usePullRequests } from './usePullRequests';
import type { PrMergeStatus } from './usePrMergeStatus';

export interface PullRequestsContextValue {
  data: PullRequestsPayload | null;
  error: string | null;
  refresh: () => Promise<PullRequestsPayload | null>;
  /**
   * Every PR's resolve state (spec 2026-11-17-pr-conflict-resolve-design.md, "The board"), read on the same tick as `data`; `[]` while disabled or before
   * the first resolves read answers. It is not judged by `error`: a failed resolves read keeps the last answer (`usePullRequests`).
   */
  resolves: PrResolveState[];
  /** The merge job's status, read on the same tick (`usePrMergeStatus`); no answer while disabled. */
  merge: PrMergeStatus;
  /** Force a read of one repo (`null` = all) through the shell's one coalesced request (`usePullRequests`); resolves `null` while disabled, asking nothing. */
  press: (repo: string | null) => Promise<PullRequestsPayload | null>;
  /** The press parked or in flight; `repo: null` is every repo. */
  pressing: { repo: string | null } | null;
  /** Whether the shell is reading PRs at all: a GitHub project is registered. `false` means `data` and `error` are `null` because nothing was asked. */
  enabled: boolean;
}

const PullRequestsContext = createContext<PullRequestsContextValue | null>(null);

type Read = Pick<PullRequestsContextValue, 'data' | 'error' | 'refresh' | 'resolves' | 'merge' | 'press' | 'pressing'>;

const DISABLED: PullRequestsContextValue = {
  data: null,
  error: null,
  refresh: () => Promise.resolve(null),
  resolves: [],
  merge: { payload: null, seen: null, markSeen: () => {} },
  press: () => Promise.resolve(null),
  pressing: null,
  enabled: false
};

/** The one mounted `usePullRequests()`: it renders nothing and reports its answer up, so toggling `enabled` never remounts the tree under the provider. */
function PullRequestsReader({ onRead }: { onRead: (read: Read) => void }) {
  const read = usePullRequests();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `read` is these seven parts
  useEffect(() => onRead(read), [onRead, read.data, read.error, read.refresh, read.resolves, read.merge, read.press, read.pressing]);
  return null;
}

/**
 * The shell's one read of `GET /api/prs` (spec §4.9a): the rail counts open PRs on every page, so the read can no longer belong to the two pages
 * that draw PRs. It is on while a GitHub project is registered (`hasTracker`) — the PRs page's own no-token message keeps working, because a registered
 * project with no token still answers `{ token: false }` — and nothing mounts, so nothing is requested, while there is none. The server's PR cache stays on
 * demand with no timer of its own: this reader's 60 s poll is what arms it, and it is armed only while a GitHub project exists. GitHub › PRs and Settings'
 * `Access` card read this answer instead of each running a poll, so there is one request a minute however many readers there are.
 */
export function PullRequestsProvider({ children }: { children: ReactNode }) {
  const { data: trackers } = useTrackersContext();
  const enabled = trackers !== null && hasTracker(trackers.projects);
  const [read, setRead] = useState<Read | null>(null);
  // A disable → enable flip must not expose the previous read (old data, a `refresh` bound to an unmounted hook) before the new reader reports.
  useEffect(() => {
    if (!enabled) setRead(null);
  }, [enabled]);
  const value = useMemo<PullRequestsContextValue>(() => (enabled && read !== null ? { ...read, enabled } : { ...DISABLED, enabled }), [enabled, read]);
  return (
    <PullRequestsContext.Provider value={value}>
      {enabled && <PullRequestsReader onRead={setRead} />}
      {children}
    </PullRequestsContext.Provider>
  );
}

/** Throws outside the provider: a bare render must fail loudly rather than draw an empty PR list that looks like "no PRs". */
export function usePullRequestsContext(): PullRequestsContextValue {
  const value = useContext(PullRequestsContext);
  if (value === null) throw new Error('usePullRequestsContext must be used inside <PullRequestsProvider>');
  return value;
}
