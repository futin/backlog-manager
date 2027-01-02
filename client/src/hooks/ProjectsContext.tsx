import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

import type { ProjectSummary } from '../../../shared/types';
import { sendGet } from '../lib/http';
import { drawnSources, type DrawnSources } from '../lib/sources';
import { useAnsweredAt } from './useAnsweredAt';
import { useMountedRef } from './useMountedRef';
import { useRefreshing, withFirstReadRetry } from './useRefreshing';

/**
 * The shell's one answer to "which projects are registered, and from which sources" (source-sections spec) — read once above `AppShell` so the rail can
 * draw a Files and a GitHub row only for a source that owns a project, and the shell can settle a section whose row has just vanished. Same posture as
 * `TrackersContext` and `JiraContext`: one instance, handed to every reader, because two instances would be two clocks that could hold two answers. The
 * rows come from here and not from `TrackersPayload.projects`, which is the tracker's view of the projects on its own read schedule.
 *
 * `data` and `drawn` are `null` while unknown — nothing has answered yet, or every read so far failed — and a reader must treat `null` as "do not
 * decide", never as "no projects": drawing no rows, or settling away from a section, on an absent answer would move a person off the page they are on
 * because of a hiccup. After a first success a later failure keeps the last answer, the `useJira` rule: a transient 500 must not make the rail lose rows.
 *
 * Built on `useRefreshing`, with a timer only while nothing has been read yet (`withFirstReadRetry`, #1142): the registry is a fact of this MACHINE, not of this tab, and changes only when someone runs
 * `backlog.mjs register` somewhere else. Mount plus window focus is exactly when a person comes back to look, which is the cadence `useBoard` and
 * `TimeZoneProvider` already use for the same reason. `reload` is the layer's own trigger, so reloads that land mid-flight fold into one follow-up.
 * `useProjectSources` (Runs) stays as it is: it reads a different fact (path → source) once per mount and is not the shell's answer.
 *
 * The default value — no provider mounted — is the unknown state with a no-op `reload`, so a component rendered bare draws what it drew before; it never
 * fetches, only the provider does.
 */
export interface ProjectsState {
  data: ProjectSummary[] | null;
  drawn: DrawnSources | null;
  reload: () => void;
  /** When `data` last landed (`useAnsweredAt`, #588) — Settings › General's `Last read` foot. Optional: a hand-built value may leave it out. */
  answeredAt?: number | null;
}

const UNKNOWN: ProjectsState = { data: null, drawn: null, reload: () => {} };

export const ProjectsContext = createContext<ProjectsState>(UNKNOWN);

export function ProjectsProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<ProjectSummary[] | null>(null);
  // The last read failed. Only a FIRST one is asked again by the clock, so this is read beside `data` being null.
  const [failed, setFailed] = useState(false);
  const mountedRef = useMountedRef();

  // `signal` is the poller's deadline (#758): a read that never answers is aborted and lands in the catch, like any other failed read.
  const load = useCallback(async (signal: AbortSignal) => {
    try {
      const body = await sendGet<unknown>('/api/projects', (res) => (res.ok ? res.json() : null), signal);
      // A refusal or a non-array body is a failed read, not an empty registry: only an array may replace the last answer.
      if (!mountedRef.current) return;
      if (Array.isArray(body)) setData(body as ProjectSummary[]);
      setFailed(!Array.isArray(body));
    } catch {
      // The last good answer stays — see the header.
      if (mountedRef.current) setFailed(true);
    }
  }, [mountedRef]);
  const trigger = useRefreshing(load, withFirstReadRetry(data === null && failed));
  const reload = useCallback(() => {
    void trigger();
  }, [trigger]);

  const answeredAt = useAnsweredAt(data);
  const value = useMemo<ProjectsState>(() => ({ data, drawn: data ? drawnSources(data) : null, reload, answeredAt }), [data, reload, answeredAt]);
  return <ProjectsContext.Provider value={value}>{children}</ProjectsContext.Provider>;
}

export function useProjectsContext(): ProjectsState {
  return useContext(ProjectsContext);
}
