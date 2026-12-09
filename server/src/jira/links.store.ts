import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ParseResult } from '../database/store-importer';
import { isJiraKey, parseJiraAction } from '../../../shared/types';
import type { JiraEndReason, JiraLink, JiraLinkHow } from '../../../shared/types';

/**
 * The link store's FILE FORMAT (Jira sessions, spec §5): which Jira ticket each agent session is linked to, live and ended. Since the Mongo state store the
 * file is only the first-boot import's source (`links.repository.ts`): this module keeps the path, the version and the per-entry validators — `readLink` and
 * `readPairs` are the one source of validity for an entry, used by the importer on the file and by the repository on every document it loads. Every rule about
 * WHAT is kept (the Run gate, retention, the TTL) is `JiraLiveService`'s, which holds the state in memory and writes each change through to Mongo.
 *
 * `BM_JIRA_LINKS_FILE` overrides the path, as `BM_JIRA_FILE` overrides the Jira file's.
 *
 * **A bad file is not refused.** This is machine-written history whose loss costs only past lines in the List, so a file that does not parse, or whose `version`
 * is not 1, imports NOTHING and is recorded `bad` (the migration's `empty` rule): the store starts empty and ready, and the file is left where it is — it can
 * never be imported later over newer data.
 *
 * The fallback is per ENTRY, one level finer, the way `readBoard` and `readSkill` fall back: an entry missing its key, its session id or a known `how` costs
 * only itself, with one warning. At import such an entry is not dropped but kept raw in `importUnplaced`; on load from Mongo it is skipped.
 */

/** The only schema version this code reads or writes. */
export const JIRA_LINKS_VERSION = 1;

/** A `(key, sessionId)` pair: the suppressed list and the never-link list both hold these. */
export interface JiraLinkPair {
  key: string;
  sessionId: string;
}

/** Everything the file holds. */
export interface JiraLinksState {
  links: JiraLink[];
  /** Pairs a person unlinked: detection never re-adds them (spec C9). */
  suppressed: JiraLinkPair[];
  /** Pairs Jira answered 404 for: detection never asks again (spec §5). */
  neverLink: JiraLinkPair[];
}

/**
 * The file, or `BM_JIRA_LINKS_FILE` when set — `jiraConfigFile()`'s shape, `env` a parameter for the same reason. It lives in `settings/`, beside `jira.json`,
 * because that is the one subtree of `~/.backlog-manager` the compose stack mounts read-write: the rest is `:ro`. It first sat at the top of the directory,
 * where every save in the stack failed with EROFS (logged, so nothing else broke) and the store was memory only — a restart dropped every link, every
 * unlink's suppression and every never-link pair, and detection re-added what a person had removed. 2026-11-04. A host-run server could write the old path, so
 * a file left there is not read: it holds history only, and the next Run or detection tick rebuilds what is live.
 */
export function jiraLinksFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_JIRA_LINKS_FILE || join(homedir(), '.backlog-manager', 'settings', 'jira-links.json');
}

const HOWS: readonly JiraLinkHow[] = ['run', 'branch', 'manual', 'reply'];
const REASONS: readonly JiraEndReason[] = ['idle', 'stopped', 'expired', 'gone'];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const parses = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

/** The skill a Run ran, as it was named at spawn — or `null` when absent (a link from before the field, or no skill) or unreadable: a label is all it feeds. */
function readSkillAtSpawn(v: unknown): JiraLink['skillAtSpawn'] {
  if (!isRecord(v)) return null;
  const name = str(v.name);
  if (name === null || name === '' || (v.group !== 'run' && v.group !== 'review')) return null;
  return { name, group: v.group };
}

/** One persisted entry, or `null` when it is unusable. Required: a key, a session id, a known `how`, a start. Every other field falls back to its empty value. */
export function readLink(raw: unknown, where: string): JiraLink | null {
  const drop = (why: string): null => {
    console.warn(`${where} ${why} — skipped, the rest load`);
    return null;
  };
  if (!isRecord(raw)) return drop('is not an object');
  if (!isJiraKey(raw.key)) return drop('has no valid key');
  const sessionId = str(raw.sessionId);
  if (sessionId === null || sessionId === '') return drop('has no session id');
  if (!HOWS.includes(raw.how as JiraLinkHow)) return drop('has no known `how`');
  if (!parses(raw.startedAt)) return drop('has no valid startedAt');
  if (raw.endedAt !== null && raw.endedAt !== undefined && !parses(raw.endedAt)) return drop('has an unreadable endedAt');
  const ended = typeof raw.endedAt === 'string';
  const snap = isRecord(raw.snapshot) ? raw.snapshot : {};
  const surface = raw.surface === 'desktop' || raw.surface === 'dashboard' ? raw.surface : null;
  return {
    key: raw.key,
    sessionId,
    how: raw.how as JiraLinkHow,
    action: parseJiraAction(raw.action),
    name: str(raw.name) ?? '',
    repo: str(raw.repo) ?? '',
    branch: str(raw.branch),
    surface,
    model: str(raw.model),
    effort: str(raw.effort),
    snapshot: { summary: str(snap.summary) ?? '', type: str(snap.type) ?? '', parentKey: str(snap.parentKey) },
    startedAt: raw.startedAt,
    endedAt: ended ? (raw.endedAt as string) : null,
    // An ended entry whose reason is unreadable still ended; `gone` is the one reason that claims nothing about what the session was doing.
    endReason: ended ? (REASONS.includes(raw.endReason as JiraEndReason) ? (raw.endReason as JiraEndReason) : 'gone') : null,
    quietSince: parses(raw.quietSince) ? raw.quietSince : null,
    reattachedAt: parses(raw.reattachedAt) ? raw.reattachedAt : null,
    skillAtSpawn: readSkillAtSpawn(raw.skillAtSpawn),
    // Only a literal `true` survives; anything else reads as absent, which is the safe side (the link then holds its branch).
    ...(raw.triggerOnly === true ? { triggerOnly: true } : {})
  };
}

/** A pair as the file or a document holds it, or `null` when it names no key or no session. */
export function readPair(p: unknown): JiraLinkPair | null {
  return isRecord(p) && isJiraKey(p.key) && typeof p.sessionId === 'string' && p.sessionId !== '' ? { key: p.key, sessionId: p.sessionId } : null;
}

/** An entry the import cannot give a document of its own: kept raw in `importUnplaced`, with the reason. */
export interface UnplacedEntry {
  entry: unknown;
  reason: string;
}

/** What `parseLinksFile` hands the importer: the usable entries, in file order, and every entry it set aside. */
export interface ParsedLinksFile extends JiraLinksState {
  unplaced: UnplacedEntry[];
}

/** The file's text, or why it cannot be imported at all (does not parse, not an object, another `version`, no `links` array). The entries are placed later. */
export function parseLinksFile(text: string): ParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'does not parse as JSON' };
  }
  if (!isRecord(raw)) return { ok: false, reason: 'is not a JSON object' };
  if (raw.version !== JIRA_LINKS_VERSION) return { ok: false, reason: `has version ${JSON.stringify(raw.version)}, not ${JIRA_LINKS_VERSION}` };
  if (!Array.isArray(raw.links)) return { ok: false, reason: 'has no links array' };
  return { ok: true, raw };
}

/**
 * The entries of a parsed file, validated one by one: the usable ones in file order (the first of a repeated identity wins) and every other entry set aside
 * with its reason, for `importUnplaced`. `raw` is what `parseLinksFile` accepted — and what a test's seed hands `MigrationService.importFromValue`.
 */
export function placeLinksFile(raw: unknown, file: string = jiraLinksFile()): ParsedLinksFile {
  const body = isRecord(raw) ? raw : {};
  const unplaced: UnplacedEntry[] = [];
  const seen = new Set<string>();
  const links: JiraLink[] = [];
  (Array.isArray(body.links) ? body.links : []).forEach((entry, i) => {
    const link = readLink(entry, `${file}: link #${i}`);
    if (link === null) {
      unplaced.push({ entry, reason: 'not a usable link' });
      return;
    }
    const id = `${link.key}\n${link.sessionId}`;
    if (seen.has(id)) {
      unplaced.push({ entry, reason: 'a second link for the same (key, session id); the first wins' });
      return;
    }
    seen.add(id);
    links.push(link);
  });
  const pairs = (list: unknown, kind: string): JiraLinkPair[] => {
    if (!Array.isArray(list)) return [];
    const out: JiraLinkPair[] = [];
    const ids = new Set<string>();
    for (const p of list) {
      const pair = readPair(p);
      const id = pair === null ? '' : `${pair.key}\n${pair.sessionId}`;
      if (pair === null || ids.has(id)) {
        unplaced.push({ entry: p, reason: pair === null ? `not a usable ${kind} pair` : `a second ${kind} pair for the same key and session` });
      } else {
        ids.add(id);
        out.push(pair);
      }
    }
    return out;
  };
  return { links, suppressed: pairs(body.suppressed, 'suppressed'), neverLink: pairs(body.neverLink, 'neverLink'), unplaced };
}
