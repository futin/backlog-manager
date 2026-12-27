// The tick's view of the Claude usage hold (gate 3c in `tick.mjs`): which account this tick runs on, and whether that account is held now, and until when.
// Read-only — nothing here writes a byte. It is a file of its own for the reason `tick-breaker.mjs` is: `tick.mjs` runs its command on import, so a copy
// written there could be held to its originals only by spawning a tick, and `test/guards/usage-hold-twin.test.ts` runs these functions beside the others.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { orchHome } from './tick-lib.mjs';

// Twin: `ownAccountUuid` in skills/backlog-orchestrate/tools/orchestrate.mjs — the Claude account this process runs on, `null` when it cannot tell. A config
// folder that is set but holds no usable login is `null`, never the home's: that one is another account. Pinned by `test/guards/usage-hold-twin.test.ts`.
const ACCOUNT_ID = /^[A-Za-z0-9-]{1,64}$/;
export function ownAccountUuid(env = process.env) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR || env.HOME || os.homedir(), '.claude.json'), 'utf8'));
    const id = config?.oauthAccount?.accountUuid;
    return typeof id === 'string' && ACCOUNT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

// Twin: `readUsageHold` in skills/backlog-orchestrate/tools/orchestrate.mjs, narrowed to the one field a tick reads. The hold files are the orchestrator's —
// `<orchHome>/usage-hold-<accountUuid>.json`, one per Claude account, written by its `watch` and `inspect` when a session ends on the usage limit (#628) — and
// read-only from here, as `run.json` is. They sit beside the projects on purpose: the limit belongs to the account, not to the project whose session hit it, so
// a tick in any project that started a unit before the reset would spend its whole session on one error and record a failure against the breaker for a cause no
// item has. The shape check is the original's — an object with a parseable `until` and an object `source` — so a file either tool would ignore, both ignore;
// anything that cannot be read is no hold, never a throw, because a tick that refused to run over a broken file nobody is watching would stop the machine's
// ticks for good. Only a FUTURE `until` holds: a past one is history the next limit overwrites, and nothing ever deletes it.
// The server reads the same files a third time (`server/src/orchestrator/usage-hold.util.ts`); `test/guards/usage-hold-twin.test.ts` runs all three.
function readHoldFileTwin(name, nowMs) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(orchHome(), name), 'utf8'));
  } catch {
    return null;
  }
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(parsed) || typeof parsed.until !== 'string' || !isObject(parsed.source)) return null;
  const untilMs = Date.parse(parsed.until);
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
  return { until: parsed.until, untilMs };
}

// The hold a tick on this account waits for: the later of its own account's file and `usage-hold.json`, which names no account — an older installed
// orchestrator wrote it, or one that could not tell its login — and so counts for every one. A tick that cannot tell its OWN account counts every file: it may
// be on the held one, and waiting costs a tick while guessing wrong costs a session.
const SHARED_HOLD = 'usage-hold.json';
const HOLD_NAME = /^usage-hold(-[A-Za-z0-9-]{1,64})?\.json$/;
export function readUsageHoldTwin(nowMs, accountUuid) {
  let names = [SHARED_HOLD, `usage-hold-${accountUuid}.json`];
  if (accountUuid === null) {
    try {
      names = fs.readdirSync(orchHome()).filter((name) => HOLD_NAME.test(name));
    } catch {
      return null;
    }
  }
  const holds = names.map((name) => readHoldFileTwin(name, nowMs)).filter((hold) => hold !== null);
  return holds.reduce((best, hold) => (best === null || hold.untilMs > best.untilMs ? hold : best), null);
}
