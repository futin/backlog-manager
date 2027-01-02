import { useCallback, useMemo, useState } from 'react';

import { fetchPrMerge, updatePrMergeConfig } from '../lib/pr-merge';
import { useMountedRef } from './useMountedRef';
import { useRefreshingPoll, withFirstReadRetry } from './useRefreshing';
import { patchEdit, useSettingSave, type SaveError } from './useSettingSave';
import type { PrMergeConfigPatch, PrMergePayload } from '../../../shared/types';

/**
 * The PR merge rules for GitHub › Settings' card. Read on mount and on focus, and on a clock only while nothing has been read yet (`withFirstReadRetry`): nothing
 * on the card changes by itself, and focus is how it learns of a change made on another device. `save` is `useSettingSave`'s; `data` carries the picks it has not settled, so a second chip press builds on the
 * first one's list rather than repeating it.
 */
export function usePrMergeSettings(): {
  data: PrMergePayload | null;
  error: string | null;
  saveError: SaveError | null;
  /** An unanswered save that no read has settled yet: the repo list on screen may not be the server's. */
  unsure: boolean;
  save: (patch: PrMergeConfigPatch) => Promise<string | null>;
} {
  const [held, setHeld] = useState<PrMergePayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useMountedRef();

  const load = async (signal: AbortSignal, isCurrent: () => boolean): Promise<void> => {
    try {
      const fresh = await fetchPrMerge(null, signal);
      if (!mountedRef.current || !isCurrent()) return;
      install(fresh);
      readLanded();
    } catch (e) {
      if (mountedRef.current && isCurrent()) setError(e instanceof Error ? e.message : 'failed to load the PR merge rules');
    }
  };

  const { trigger: reload, supersede } = useRefreshingPoll(load, withFirstReadRetry(held === null && error !== null));

  const install = useCallback((fresh: PrMergePayload): void => {
    setHeld(fresh);
    setError(null);
  }, []);

  const {
    pending,
    failure: saveError,
    unsure,
    save,
    readLanded
  } = useSettingSave<PrMergeConfigPatch, PrMergePayload>({
    write: updatePrMergeConfig,
    install,
    supersede,
    reread: reload,
    shape: patchEdit(),
    holdsValue: held !== null
  });

  const data = useMemo(() => (held === null || pending === null ? held : { ...held, config: { ...held.config, ...pending.edit } }), [held, pending]);

  return { data, error, saveError, unsure, save };
}
