import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ParseResult } from '../database/store-importer';
import { JIRA_REPLY_MAX_CHARS, isJiraKey } from '../../../shared/types';
import type { JiraMentionDraft } from '../../../shared/types';
import { isSessionId } from './session-id.util';

/**
 * The mentions store's FILE FORMAT (Jira › Mentions): the path, the version and the per-entry validators of `jira-mentions.json`, which since the Mongo state
 * store is only the first-boot import's source. `readEntry` and `readDraft` are the one source of validity for an entry, used by the importer on the file and
 * by `mentions.repository.ts` on every document it loads. The store itself, and its write-before-swap rule, are in `mentions.store.ts`.
 *
 * A bad file (does not parse, or a `version` other than 1) imports nothing and is recorded `bad` — the migration's `empty` rule. The fallback is per ENTRY, one
 * level finer: an entry without a comment id, a valid key or two parseable instants costs only itself, with one warning; at import it is kept raw in
 * `importUnplaced`, on load from Mongo it is skipped.
 */

/** The only schema version this code reads or writes. */
export const JIRA_MENTIONS_VERSION = 1;

/** How far past the window a dismissal is kept before the prune drops it (header: the window is judged at check time, the prune at save time). */
export const PRUNE_GRACE_MS = 86_400_000;

/** One dismissed mention comment. `created` is the comment's own instant (what the prune reads), `dismissedAt` when the person dismissed it. */
export interface JiraDismissal {
  commentId: string;
  key: string;
  created: string;
  dismissedAt: string;
}

/** The file, or `BM_JIRA_MENTIONS_FILE` when set — in `settings/`, the one subtree of `~/.backlog-manager` the compose stack mounts read-write. */
export function jiraMentionsFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_JIRA_MENTIONS_FILE || join(homedir(), '.backlog-manager', 'settings', 'jira-mentions.json');
}

/** One stored draft: the payload's `JiraMentionDraft` plus the ticket it belongs to (one per key). */
export interface JiraDraftEntry extends JiraMentionDraft {
  key: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const parses = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

export function readEntry(raw: unknown, file: string, index: number): JiraDismissal | null {
  const drop = (why: string): null => {
    console.warn(`${file}: dismissal #${index} ${why} — dropped, the rest load`);
    return null;
  };
  if (!isRecord(raw)) return drop('is not an object');
  if (typeof raw.commentId !== 'string' || raw.commentId === '') return drop('has no commentId');
  if (!isJiraKey(raw.key)) return drop('has no valid key');
  if (!parses(raw.created)) return drop('has no valid created');
  if (!parses(raw.dismissedAt)) return drop('has no valid dismissedAt');
  return { commentId: raw.commentId, key: raw.key, created: raw.created, dismissedAt: raw.dismissedAt };
}

export function readDraft(raw: unknown, file: string, index: number): JiraDraftEntry | null {
  const drop = (why: string): null => {
    console.warn(`${file}: draft #${index} ${why} — dropped, the rest load`);
    return null;
  };
  if (!isRecord(raw)) return drop('is not an object');
  if (!isJiraKey(raw.key)) return drop('has no valid key');
  if (typeof raw.text !== 'string' || raw.text.trim() === '' || raw.text.length > JIRA_REPLY_MAX_CHARS) return drop('has no valid text');
  if (!isSessionId(raw.sessionId)) return drop('has no valid sessionId');
  if (!parses(raw.at)) return drop('has no valid at');
  return { key: raw.key, text: raw.text, sessionId: raw.sessionId, at: raw.at };
}

/** An entry the import cannot place: kept raw in `importUnplaced`, with the reason. */
export interface MentionsUnplaced {
  entry: unknown;
  reason: string;
}

/** What `placeMentionsFile` hands the importer: the usable entries in file order, and every entry it set aside. */
export interface PlacedMentions {
  dismissed: JiraDismissal[];
  drafts: JiraDraftEntry[];
  unplaced: MentionsUnplaced[];
}

/** The file's text, or why it cannot be imported at all (does not parse, not an object, another `version`, no `dismissed` array). The entries are placed later. */
export function parseMentionsFile(text: string): ParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'does not parse as JSON' };
  }
  if (!isRecord(raw)) return { ok: false, reason: 'is not a JSON object' };
  if (raw.version !== JIRA_MENTIONS_VERSION) return { ok: false, reason: `has version ${JSON.stringify(raw.version)}, not ${JIRA_MENTIONS_VERSION}` };
  if (!Array.isArray(raw.dismissed)) return { ok: false, reason: 'has no dismissed array' };
  return { ok: true, raw };
}

/**
 * The entries of a parsed file, validated one by one: the usable ones in file order (a repeated comment id, or a second draft for one key, loses to the first)
 * and every other entry set aside with its reason. `drafts` is optional (R5): absent, or not an array, is no drafts and never costs the dismissals.
 */
export function placeMentionsFile(raw: unknown, file: string = jiraMentionsFile()): PlacedMentions {
  const body = isRecord(raw) ? raw : {};
  const unplaced: MentionsUnplaced[] = [];
  const seen = new Set<string>();
  const dismissed: JiraDismissal[] = [];
  (Array.isArray(body.dismissed) ? body.dismissed : []).forEach((e, i) => {
    const d = readEntry(e, file, i);
    if (d === null) unplaced.push({ entry: e, reason: 'not a usable dismissal' });
    else if (seen.has(d.commentId)) unplaced.push({ entry: e, reason: 'a second dismissal of the same comment; the first wins' });
    else {
      seen.add(d.commentId);
      dismissed.push(d);
    }
  });
  const keys = new Set<string>();
  const drafts: JiraDraftEntry[] = [];
  (Array.isArray(body.drafts) ? body.drafts : []).forEach((e, i) => {
    const d = readDraft(e, file, i);
    if (d === null) unplaced.push({ entry: e, reason: 'not a usable draft' });
    else if (keys.has(d.key)) unplaced.push({ entry: e, reason: 'a second draft for the same ticket; the first wins' });
    else {
      keys.add(d.key);
      drafts.push(d);
    }
  });
  return { dismissed, drafts, unplaced };
}

/**
 * The store's hooks into the import: fill memory from a load (step 5), empty it (`resetStore` in tests), and re-send the whole of it when the store's record
 * vanished under a running server (`MigrationService.resendLost`).
 */
export interface MentionsMemory {
  fill(dismissed: JiraDismissal[], drafts: JiraDraftEntry[]): void;
  clear(): void;
  resync(timeoutMS?: number): Promise<void>;
}

