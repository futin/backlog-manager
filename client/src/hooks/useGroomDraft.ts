import { useState } from 'react';

import { clampMode, modesUpTo } from '../../../shared/agent';
import type { BacklogItem, GroomRefusal, PermissionMode, Section } from '../../../shared/types';
import { modelEffortFlags } from '../lib/agents';
import { eligibleCount, groomRows, groomWarning, openingSelection, sectionTicks, selectedIds, toggleRow, toggleSection } from '../lib/groom-draft';
import type { GroomRow, SectionTick } from '../lib/groom-draft';
import { GroomRefusedError, startGroom } from '../lib/groom-groups-api';
import { useAction } from './useAction';
import { useRunOn, type RunOnState } from './useRunOn';

/** Everything the Groom side's two step views and the sheet's footer read, `OrchestrateDraft`'s shape for the other side. */
export interface GroomDraft {
  rows: GroomRow[];
  sections: SectionTick[];
  /** The ids Start sends, in the order the rows are drawn. */
  ids: string[];
  eligible: number;
  warning: string | null;
  toggle: (id: string) => void;
  toggleAll: (section: Section) => void;
  runOn: RunOnState;
  allowedModes: PermissionMode[];
  mode: PermissionMode;
  setMode: (mode: PermissionMode) => void;
  remoteControl: boolean;
  setRemoteControl: (on: boolean) => void;
  busy: boolean;
  error: string | null;
  /** The items the last press was refused for, each with its reason; empty for any other failure. */
  refused: GroomRefusal[];
  start: () => void;
}

/**
 * The Groom side's state. It is held by the sheet, not by a step view, so switching to Execute and back keeps the ticks and the picks.
 *
 * Only the ticks are stored, seeded once from the first render's rows; every reading of them goes through the list as it is now (`lib/groom-draft.ts`). A sheet
 * opened while a run is starting therefore opens with nothing ticked, and stays that way when the run is up: by then other items are held than the ones a
 * person would have been shown.
 *
 * Its own `useRunOn` beside the Execute side's, so a machine or model picked for a groom does not become the run's.
 */
export function useGroomDraft({
  project,
  items,
  blockFor,
  isArchived,
  spawnMaxPermission,
  refresh,
  onClose
}: {
  project: string;
  items: BacklogItem[];
  blockFor: (item: BacklogItem) => string | null;
  isArchived: (item: BacklogItem) => boolean;
  spawnMaxPermission: PermissionMode | null;
  refresh: () => void;
  onClose: () => void;
}): GroomDraft {
  const rows = groomRows(items, blockFor, isArchived);
  const [ticked, setTicked] = useState<string[]>(() => openingSelection(rows));
  const [refused, setRefused] = useState<GroomRefusal[]>([]);
  const [pickedMode, setMode] = useState<PermissionMode>(clampMode('auto', spawnMaxPermission));
  const [remoteControl, setRemoteControl] = useState(true);
  const runOn = useRunOn(project, spawnMaxPermission);
  const { busy, error, run, clearError } = useAction();

  const mode = clampMode(pickedMode, runOn.ceiling);
  const ids = selectedIds(rows, ticked);

  // A refusal is about the list that was sent, so it goes with the first change to that list.
  const change = (next: string[]): void => {
    setTicked(next);
    setRefused([]);
    clearError();
  };

  const start = (): void => {
    if (ids.length === 0) return;
    setRefused([]);
    run(
      () =>
        startGroom({
          project,
          ids,
          permissionMode: mode,
          remoteControl,
          ...modelEffortFlags(runOn.model, runOn.effort),
          ...runOn.request
        }),
      {
        onSuccess: () => {
          refresh();
          onClose();
        },
        onError: (err) => {
          if (err instanceof GroomRefusedError) setRefused(err.refused);
          return false;
        }
      }
    );
  };

  return {
    rows,
    sections: sectionTicks(rows, ticked),
    ids,
    eligible: eligibleCount(rows),
    warning: groomWarning(ids.length),
    toggle: (id) => change(toggleRow(ticked, id)),
    toggleAll: (section) => change(toggleSection(rows, ticked, section)),
    runOn,
    allowedModes: modesUpTo(runOn.ceiling),
    mode,
    setMode,
    remoteControl,
    setRemoteControl,
    busy,
    error,
    refused,
    start
  };
}
