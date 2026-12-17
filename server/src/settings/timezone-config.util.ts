import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * timezone-config.util.ts — the time zone setting's file name and id check (#241).
 *
 * Since the Mongo state store the value lives in the `timezone` settings document (`timezone.repository.ts`); `~/.backlog-manager/settings/timezone.json` is
 * only what the first-boot import reads. This file keeps the two pure pieces both sides need.
 *
 * The one zone every clock, day group, week window and created date on the board is drawn in, so a phone, a laptop and a tailnet browser looking at the same
 * run read the same times.
 *
 * The default is `null` — "unset", each browser keeps its own zone — and NOT this host's zone: the API runs in a container whose zone is `UTC` unless somebody
 * set `TZ`, so defaulting to it would move every reading by hours for the person who never opened Settings.
 *
 * The server never formats or buckets a date itself. It only stores, validates and canonicalises the id; every reading is the client's
 * (`client/src/lib/time-zone.ts`).
 */

/** The import's file, or `BM_TIMEZONE_FILE` when set; `env` a parameter so a test can resolve the default path. */
export function timeZoneFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_TIMEZONE_FILE || join(homedir(), '.backlog-manager', 'settings', 'timezone.json');
}

/**
 * The canonical IANA id for a zone the platform accepts, else `null`.
 *
 * The check is constructing a formatter in that zone — it throws `RangeError` for an id the platform does not know — and the answer is the formatter's own
 * `resolvedOptions().timeZone`, which canonicalises case and aliases (`europe/belgrade` → `Europe/Belgrade`, `Etc/UTC` → `UTC`), so two spellings of one zone
 * can never be stored as two settings. Not `Intl.supportedValuesOf('timeZone')`: that list leaves out `UTC`, which every engine accepts.
 */
export function canonicalTimeZone(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** The table column widths' import file, or `BM_TABLE_COLUMNS_FILE` when set. Nothing writes it; it exists so a hand-placed file is imported once, like the others. */
export function tableColumnsFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_TABLE_COLUMNS_FILE || join(homedir(), '.backlog-manager', 'settings', 'table-columns.json');
}
