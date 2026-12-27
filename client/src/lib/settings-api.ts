import { unwrap } from './agents';
import { errorOf, postJson, sendGet, sendJson } from './http';
import { parseHeadlessConfig, parseReviewConfig } from '../../../shared/agent';
import type { ColumnWidths, TableColumnsValue, TableColumnsWrite, TableId } from '../../../shared/table-columns';
import type { GitlabSyncRequest, HeadlessConfig, HeadlessSetting, ReviewConfig, ReviewSetting, SyncInterval, TimeZoneSetting } from '../../../shared/types';

/**
 * settings-api.ts — the board-wide display settings stored on the API host (#241). Today one: the shared time zone, the `timezone` settings document.
 *
 * Its own file rather than beside `fetchWatchdog` in `lib/agents.ts`: that file is the dashboard calls and the watchdog, and a display preference read by
 * every surface on the board has nothing to do with either.
 */

/** A body is a `TimeZoneSetting` when `timeZone` is a string or `null` — anything else fails the read rather than drawing a zone that is not one. */
function isTimeZoneSetting(data: unknown): data is TimeZoneSetting {
  if (typeof data !== 'object' || data === null) return false;
  const tz = (data as TimeZoneSetting).timeZone;
  return tz === null || typeof tz === 'string';
}

/** `GET /api/settings/timezone` — unguarded, a plain GET. */
export async function fetchTimeZone(signal?: AbortSignal): Promise<TimeZoneSetting> {
  const data = await sendGet('/api/settings/timezone', unwrap<TimeZoneSetting>, signal);
  if (!isTimeZoneSetting(data)) throw new Error('malformed /api/settings/timezone response');
  return data;
}

/**
 * `POST /api/settings/timezone` — the Settings card's one write path. A refusal rejects with the server's own `error` sentence (`unwrap`), exactly as
 * `updateWatchdogConfig` does, and the answer is the CANONICAL id the server wrote, which the caller shows instead of what it sent.
 */
export async function updateTimeZone(timeZone: string | null): Promise<TimeZoneSetting> {
  const data = await unwrap<TimeZoneSetting>(
    await sendJson('/api/settings/timezone', { timeZone } satisfies TimeZoneSetting)
  );
  if (!isTimeZoneSetting(data)) throw new Error('malformed /api/settings/timezone response');
  return data;
}

/** `GET /api/settings/table-columns` — the whole saved value, `{}` when nothing is stored. Each entry is read through `readEntry` by the caller, not here. */
export async function fetchTableColumns(signal?: AbortSignal): Promise<TableColumnsValue> {
  const data = await sendGet('/api/settings/table-columns', unwrap<unknown>, signal);
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new Error('malformed /api/settings/table-columns response');
  return data as TableColumnsValue;
}

/** `POST /api/settings/table-columns` — one table's widths, or `null` to reset it. The answer (the whole value) is discarded: local state already holds it. */
export async function updateTableColumns(tableId: TableId, widths: ColumnWidths | null): Promise<void> {
  await unwrap<unknown>(await sendJson('/api/settings/table-columns', { tableId, widths } satisfies TableColumnsWrite));
}

/**
 * `GET /api/settings/review` — the reviewer config (reviewer coverage task 11), `settings/review.json` on the API host. The body is the config plus an
 * optional `fileError: true` (the file exists but could not be read, so the server answered its defaults). Validated with the same strict
 * `parseReviewConfig` the server and the skill's twin use, after `fileError` is set aside: a body the board cannot read as a config fails the read rather than
 * drawing pickers over a shape nobody wrote.
 */
export async function fetchReviewSetting(signal?: AbortSignal): Promise<ReviewSetting> {
  const data = await sendGet('/api/settings/review', unwrap<unknown>, signal);
  if (typeof data !== 'object' || data === null) throw new Error('malformed /api/settings/review response');
  const { fileError, ...rest } = data as Record<string, unknown>;
  const parsed = parseReviewConfig(rest);
  if (!parsed.ok) throw new Error('malformed /api/settings/review response');
  return fileError === true ? { ...parsed.config, fileError: true } : parsed.config;
}

/**
 * `POST /api/settings/review` — the Settings card's one write path. A refusal rejects with the server's own `error` sentence
 * (`invalid review config: <member>`), and the answer is the config the server wrote, which the caller shows instead of what it sent — `updateTimeZone`'s
 * contract.
 */
export async function updateReviewSetting(config: ReviewConfig): Promise<ReviewConfig> {
  const data = await unwrap<unknown>(
    await sendJson('/api/settings/review', config)
  );
  const parsed = parseReviewConfig(data);
  if (!parsed.ok) throw new Error('malformed /api/settings/review response');
  return parsed.config;
}

/**
 * `GET /api/settings/headless` (#625) — the plugin allowlist an orchestrator run's per-item sessions are launched with, `settings/headless.json` on the API
 * host, plus where it came from. Validated with the strict `parseHeadlessConfig` the server and the tool's twin use, so a body the board cannot read as a
 * config fails the read rather than drawing chips over a shape nobody wrote.
 */
export async function fetchHeadlessSetting(signal?: AbortSignal): Promise<HeadlessSetting> {
  const data = await sendGet('/api/settings/headless', unwrap<unknown>, signal);
  if (typeof data !== 'object' || data === null) throw new Error('malformed /api/settings/headless response');
  const { config, source, error } = data as Record<string, unknown>;
  const parsed = parseHeadlessConfig(config);
  if (!parsed.ok || (source !== 'file' && source !== 'default' && source !== 'unreadable')) throw new Error('malformed /api/settings/headless response');
  // The card prints `error` for an unreadable file, so an answer without the key is refused here rather than drawn as a warning with nothing in it.
  if (error !== null && typeof error !== 'string') throw new Error('malformed /api/settings/headless response');
  return { config: parsed.config, source, error };
}

/**
 * `POST /api/settings/headless` — the card's one write path. A refusal rejects with the server's own `error` sentence (`invalid headless config: <member>`,
 * or the 409's `… fix or remove it by hand`), and the answer is the config the server wrote — `updateReviewSetting`'s contract.
 */
export async function updateHeadlessSetting(config: HeadlessConfig): Promise<HeadlessConfig> {
  const data = await unwrap<unknown>(
    await sendJson('/api/settings/headless', config)
  );
  const parsed = parseHeadlessConfig(data);
  if (!parsed.ok) throw new Error('malformed /api/settings/headless response');
  return parsed.config;
}

/**
 * `POST /api/gitlab/sync` — the GitLab card's one write, the machine's sweep interval (#822: lifted out of `GitlabSyncGroup` beside the other Settings cards'
 * writes, so the card's components call no route by hand). A refusal rejects with the server's sentence, else `could not save (HTTP n)`; a dropped request
 * with `could not save — <the network's error>` — the two sentences the card printed before.
 */
export async function updateGitlabSync(interval: SyncInterval): Promise<void> {
  let res: Awaited<ReturnType<typeof postJson>>;
  try {
    res = await postJson('/api/gitlab/sync', { interval } satisfies GitlabSyncRequest);
  } catch (e) {
    throw new Error(`could not save — ${(e as Error).message}`);
  }
  if (!res.ok) throw new Error(errorOf(res.body, `could not save (HTTP ${res.status})`));
}
