import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { USAGE_FRESH_MS } from '../../../shared/agent';
import type { MachineUsage, UsageHold } from '../../../shared/types';
import { combineHolds } from './combine-holds.util';
import { orchHome } from './orchestrator.service';

export { combineHolds };

/**
 * The Claude usage hold (#628), derived from its two sources: the hold FILES `orchestrate.mjs` writes when a session's transcript ends on the usage limit, and
 * the home dashboard's usage METER. Pure — no Nest, no outbound call — so the 5 s runs poll can apply it on every request and the watchdog can apply it on every
 * sweep without either one asking a dashboard anything; the meter reading it is handed was fetched by `UsageHoldService`, in `agents/`, which is where this
 * server's dashboard calls live.
 *
 * Both are one Claude account's: two accounts of one machine have two limits, so every read here says whose it asks for, and `null` — "cannot tell" — counts
 * every one, because work started on a spent account dies on its first turn while waiting costs a few minutes.
 *
 * Two sources because each misses what the other sees. A file is written only after a session has already died on the limit, so a run that has not yet
 * dispatched — or a limit hit by a person's own session in another window — never writes it; the meter sees the window fill whoever filled it, but only while
 * the dashboard is reachable and only as fresh as its last reading. Neither is trusted to outlive its own evidence: a past `until` is no hold, and a meter
 * reading older than `USAGE_FRESH_MS` is not consulted at all (`WatchdogStateService.meterHold`).
 */

/**
 * One file's path — the server's copy of `usageHoldPath()` in orchestrate.mjs, under the same `orchHome()` twin the run files are read through. `null` is the
 * file that names no account: an older installed skill writes it, and so does a session that could not tell its own login.
 */
export function usageHoldFile(accountId: string | null = null): string {
  return join(orchHome(), accountId === null ? 'usage-hold.json' : `usage-hold-${accountId}.json`);
}

/** The names a hold file can have; the id is `isAccountId`'s rule. A writer's temp file starts with a dot, so it never matches. */
const HOLD_FILE = /^usage-hold(-[A-Za-z0-9-]{1,64})?\.json$/;

/**
 * The hold the files put on one account: the later of its own and the one that names no account, which counts for all of them. `null` asks for no account in
 * particular, and then every file counts. A directory that cannot be listed is no hold, as a file that cannot be read is. The tick's `readUsageHoldTwin`
 * (`skills/backlog-tick/tools/tick-hold.mjs`) is the same rule; `test/guards/usage-hold-twin.test.ts` runs the two, and orchestrate.mjs's reader,
 * over one table.
 */
export function readHoldFiles(accountId: string | null, nowMs: number): UsageHold | null {
  let files = [usageHoldFile(), usageHoldFile(accountId)];
  if (accountId === null) {
    try {
      files = readdirSync(orchHome())
        .filter((name) => HOLD_FILE.test(name))
        .map((name) => join(orchHome(), name));
    } catch {
      return null;
    }
  }
  return files.reduce<UsageHold | null>((hold, file) => combineHolds(hold, readHoldFile(file, nowMs)), null);
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const stringOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const windowOf = (v: unknown): UsageHold['window'] => (v === 'five_hour' || v === 'seven_day' ? v : null);

/**
 * One hold file as a `UsageHold`, or `null` when it is missing, unreadable, wrongly shaped or already past. The shape check is `readUsageHold`'s in
 * orchestrate.mjs — an object with a parseable `until` and an object `source` — so a file the tool would ignore, the server ignores too. A read error is never
 * thrown: the runs route must answer whatever state this one file is in.
 */
export function readHoldFile(file: string, nowMs: number): UsageHold | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!isObject(parsed) || typeof parsed.until !== 'string' || !isObject(parsed.source)) return null;
  const untilMs = Date.parse(parsed.until);
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
  return {
    until: parsed.until,
    resetKnown: parsed.resetKnown === true,
    source: 'transcript',
    window: windowOf(parsed.rateLimitType),
    message: stringOrNull(parsed.message),
    project: stringOrNull(parsed.source.project),
    runId: stringOrNull(parsed.source.runId),
    itemId: stringOrNull(parsed.source.itemId)
  };
}

/**
 * The meter's hold: a window reported at 100 % holds until that window resets. Both full is the LATER reset — the five-hour window clearing does not help
 * while the weekly one is still spent. A full window whose reset the dashboard did not send holds for `USAGE_FRESH_MS` from the reading, `resetKnown: false`:
 * long enough that the next fresh reading decides, never a guess that outlives the evidence it came from. A past `until` is no hold. The meter names no run
 * and no item, so those and the message are `null`.
 */
export function meterHold(usage: MachineUsage | null, fetchedAtMs: number | null, nowMs: number): UsageHold | null {
  if (usage === null) return null;
  const full: Array<{ window: 'five_hour' | 'seven_day'; resetsAt: string | null }> = [];
  if (usage.fiveHour.pct >= 100) full.push({ window: 'five_hour', resetsAt: usage.fiveHour.resetsAt });
  if (usage.week.pct >= 100) full.push({ window: 'seven_day', resetsAt: usage.week.resetsAt });
  let best: UsageHold | null = null;
  for (const w of full) {
    const resetMs = w.resetsAt === null ? Number.NaN : Date.parse(w.resetsAt);
    const known = Number.isFinite(resetMs);
    const untilMs = known ? resetMs : (fetchedAtMs ?? nowMs) + USAGE_FRESH_MS;
    const hold: UsageHold = {
      until: new Date(untilMs).toISOString(),
      resetKnown: known,
      source: 'meter',
      window: w.window,
      message: null,
      project: null,
      runId: null,
      itemId: null
    };
    best = combineHolds(best, hold);
  }
  if (best === null || Date.parse(best.until) <= nowMs) return null;
  return best;
}
