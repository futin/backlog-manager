import { fetchHeadlessSetting, updateHeadlessSetting } from '../lib/settings-api';
import type { HeadlessConfig, HeadlessSetting } from '../../../shared/types';
import type { SaveError } from './useSettingSave';
import { useWholeSetting } from './useWholeSetting';

export interface HeadlessSettingState {
  /** `loading` until the GET answers, `failed` when it could not be read. */
  status: 'loading' | 'ok' | 'failed';
  /** The setting on screen: the save in flight, else the newest saved answer, else the GET's; `null` until the read lands. */
  setting: HeadlessSetting | null;
  loadError: string | null;
  /** True while a save is out, and after an unanswered one until a read has shown what the server holds. The card disables its controls meanwhile. */
  locked: boolean;
  save: (config: HeadlessConfig) => Promise<string | null>;
  /** Why the last save is not simply done, cleared before each new one. */
  saveError: SaveError | null;
}

/**
 * The plugin allowlist on the API host (`~/.backlog-manager/settings/headless.json`, #625): one GET on mount, asked again until one lands
 * (`retryFirstRead`), and the Settings card's save, both through `useWholeSetting` — `useReviewSetting`'s twin, with the same rules for a save
 * (`useSettingSave`).
 *
 * The card differs in one point: it has a switch, a remove per chip and one add field, not several fields a person edits in quick succession, so `locked` also
 * covers the save in flight. A successful save clears an `unreadable` source, since the server only writes over a file it could read.
 */
export function useHeadlessSetting(): HeadlessSettingState {
  const { value, fetched, pending, failure, unsure, save } = useWholeSetting<HeadlessSetting, HeadlessConfig>({
    read: fetchHeadlessSetting,
    write: updateHeadlessSetting,
    saved: (config) => ({ config, source: 'file', error: null }),
    retryFirstRead: true
  });

  const setting: HeadlessSetting | null = pending === null ? value : { source: 'file', error: null, ...value, config: pending.edit };
  return {
    status: setting !== null ? 'ok' : fetched.status === 'failed' ? 'failed' : 'loading',
    setting,
    loadError: fetched.status === 'failed' ? (fetched.error instanceof Error ? fetched.error.message : 'could not read the plugin list') : null,
    locked: pending !== null || unsure,
    save,
    saveError: failure
  };
}
