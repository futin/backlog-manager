import { useState } from 'react';

import { fetchReviewSetting, updateReviewSetting } from '../lib/settings-api';
import type { ReviewConfig, ReviewSetting } from '../../../shared/types';
import type { SaveError } from './useSettingSave';
import { useWholeSetting } from './useWholeSetting';

export interface ReviewSettingState {
  /** `loading` until the GET answers (or while `enabled` is false), `failed` when it could not be read as a config. */
  status: 'loading' | 'ok' | 'failed';
  /** The config on screen: the newest save's while it is in flight, else the newest saved answer, else the GET's; `null` until the read lands. */
  config: ReviewConfig | null;
  /** The server answered its defaults because `review.json` exists but could not be read. Cleared by a successful save, which rewrote the file. */
  fileError: boolean;
  loadError: string | null;
  save: (config: ReviewConfig) => Promise<string | null>;
  /** Why the last save is not simply done, cleared before each new one. */
  saveError: SaveError | null;
  /** The last save got no answer and nothing has shown what the server holds: no edit may be built on `config` until a read has succeeded. */
  locked: boolean;
}

/**
 * The reviewer config on the API host (`~/.backlog-manager/settings/review.json`, reviewer coverage task 11): one GET on mount, and the Settings card's save.
 *
 * A one-shot read (`useWholeSetting`) rather than `useRefreshing`'s mount-and-focus refetch (which `TimeZoneContext` uses): the time zone is read by every
 * clock
 * on the board and has to follow an edit made on another device, while this is read by three surfaces that each want it ONCE — the Settings card, and the two
 * launch sheets, which seed their picker from it and must not have the seed move under a pick the person already made.
 *
 * `save` is `useSettingSave`'s, where every rule of the write is told: the edit is shown at once, one POST goes at a time with the edits made meanwhile merged
 * into one follow-up (bug #508 — this hook is where that was learnt), and a refusal puts the server's value back, the limit field's draft included, since its
 * value moves (task-11 review, Minor 2: the field and the error row must not disagree). `locked` is the card's half: the card posts the whole config, so after
 * an unanswered save it takes no edit until a read has shown what the server holds (#1024). `enabled` false is no request at all. The LaunchSheet reaches this
 * through `useReviewPick`'s latch, so its GET starts at the sheet's first execute PR finish and is not repeated by later Finish flips (#534). `retryFirstRead`
 * is the Settings card's alone: it asks a failed first GET again, which a sheet must not (`useWholeSetting`).
 */
export function useReviewSetting(enabled = true, { retryFirstRead = false }: { retryFirstRead?: boolean } = {}): ReviewSettingState {
  const { value, fetched, pending, failure, unsure, save } = useWholeSetting<ReviewSetting, ReviewConfig>({
    read: enabled ? fetchReviewSetting : null,
    write: updateReviewSetting,
    // No `fileError`: the save rewrote the file.
    saved: (config) => config,
    retryFirstRead
  });
  const config: ReviewConfig | null = pending !== null ? pending.edit : value === null ? null : stripFileError(value);
  return {
    status: config !== null ? 'ok' : fetched.status === 'failed' ? 'failed' : 'loading',
    config,
    fileError: value?.fileError === true,
    loadError: fetched.status === 'failed' ? (fetched.error instanceof Error ? fetched.error.message : 'could not read the reviewer') : null,
    save,
    saveError: failure,
    locked: unsure
  };
}

// Drops the one key that is not the config's, rather than listing the ones that are: a list here is how a new config member is lost on read and then on save.
function stripFileError({ fileError: _fileError, ...config }: ReviewConfig & { fileError?: true }): ReviewConfig {
  return config;
}

/**
 * A launch sheet's reviewer pick: seeded ONCE from the saved setting the moment it lands, then the person's own. `seed` is what `reviewOverride` compares the
 * pick against, so an untouched sheet sends no `review` key for Home. Both stay `null` until the read lands — and forever if it fails — and the sheets draw
 * no section while they are, so a pick can never be made that the request would then silently drop. The seed is never re-taken from a later read, as with the
 * sheet's model and effort: seeded from Settings and never moved under the person.
 *
 * `enabled` means "start reading once this is first true", not "read while true" (#534). The hook latches it: the first render it is true sets `asked`, which
 * never goes back, and `asked` — not `enabled` — is what reaches `useReviewSetting`. So the `useFetched` key changes exactly once, and a sheet makes at most
 * ONE GET for its whole life, however often the execute sheet's Finish flips between PR and In place; a sheet is mounted per open, so that is one GET per open.
 * Gating the loader on `enabled` re-issued the GET on every flip back to PR and threw the answer away, since the seed was already taken; gating it on
 * `seed === null` instead would still re-issue it when a flip beat the first answer. Two consequences, both intended — do not "fix" either back:
 *  - A GET still in flight when `enabled` drops is kept: it lands and seeds the pick while the caller draws nothing, and the next time `enabled` is true the
 *    section is drawn already seeded, with no loading frame.
 *  - A failed GET is not retried by toggling `enabled`. The pick stays `null` forever on a failure, as said above; before the latch a flip away and back
 *    re-read by accident. Callers gate what they draw and send on their own condition (the LaunchSheet on `reviewerOffered`), never on this hook.
 */
export function useReviewPick(enabled: boolean): { seed: ReviewConfig | null; pick: ReviewConfig | null; setPick: (c: ReviewConfig) => void } {
  const [asked, setAsked] = useState(enabled);
  // Set during render, like the seed below, so the first frame with `enabled` true already starts the read — no extra commit waiting on an effect.
  if (enabled && !asked) setAsked(true);
  const { config } = useReviewSetting(asked);
  const [seed, setSeed] = useState<ReviewConfig | null>(null);
  const [pick, setPick] = useState<ReviewConfig | null>(null);
  // Adjusted during render rather than in an effect (React's "storing information from previous renders"), so the first frame that has a config already
  // draws the section seeded — no flash of an empty section, and no render that sends a launch with a seed but no pick.
  if (seed === null && config !== null) {
    setSeed(config);
    setPick(config);
  }
  return { seed, pick, setPick };
}
