import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { EFFORTS, MODELS } from '../../../shared/agent';
import { defaultBaseProblem, patternProblem } from '../../../shared/jira-branch';
import {
  DEFAULT_JIRA_INTERVAL,
  JIRA_BUILTIN_MODEL_KEYS,
  JIRA_SKILL_NAME_MAX_CHARS,
  JIRA_SKILL_PROMPT_MAX_CHARS,
  SYNC_INTERVALS,
  isJiraKey,
  isSyncInterval,
  type JiraBoard,
  type JiraBoardWrite,
  type JiraBuiltinModelKey,
  type JiraBuiltinModelsRequest,
  type JiraBuiltinModelsWrite,
  type JiraModelEffort,
  type JiraQuery,
  type JiraRepoDefaults,
  type JiraRepoDefaultsWrite,
  type JiraRepoDefaultsWriteResult,
  type JiraReposWrite,
  type JiraSkill,
  type JiraSkillGroup,
  type JiraSkillOrderWrite,
  type JiraSkillWrite,
  type SyncInterval,
  type Unchecked
} from '../../../shared/types';

/**
 * config.util.ts — the Jira configuration's validators, write-side parsers, id helpers and errors. The data itself lives in Mongo (`JiraConfigRepository`);
 * `~/.backlog-manager/settings/jira.json` is only the first-boot import's source (`jiraConfigFile`, `BM_JIRA_FILE` overriding it).
 *
 * The fallback is per ENTRY, one level finer than spec §2 by design: a board with a mistyped id is not a reason to lose the next one, and a bad ROOT costs the
 * root and a bad QUERY the query, not the board they sit in. `readBoard`, `readQuery`, `readRepos`, `readRepoDefaults` and `readSkill` each validate one
 * entry kind and hand one line per dropped entry to `warn`, naming the collection and the entry's id (the first argument is the label a warning prints, which
 * was the file's path when these read a file). Unless a caller passes its own `warn` the line is logged on every call; `JiraConfigRepository.read()`, the one
 * caller that repeats, passes one and logs each fault once (#1049).
 *
 * The write-side parsers (`parseBoardWrite`, `parseReposWrite`, …) validate with the same helpers (`isJiraKey`, `isSyncInterval`, `JIRA_PROJECT_KEY_RE`,
 * `JIRA_JQL_MAX_CHARS`) and add spec §5's stricter WRITE-time rules (lengths, counts) on top — the reader accepts whatever is well-formed, because refusing
 * a long-but-valid entry on read would make a hand-edit the writers would also have accepted vanish from the board.
 */

/** The import's source file, or `BM_JIRA_FILE` when set — `syncConfigFile()`'s shape, `env` a parameter for the same reason. */
export function jiraConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_JIRA_FILE || join(homedir(), '.backlog-manager', 'settings', 'jira.json');
}

/** An id this server mints: a one-letter kind (`b`oard, `q`uery, `s`kill), an underscore and eight lower-case hex digits. */
export const JIRA_ID_RE = /^(b|q|s)_[0-9a-f]{8}$/;

/**
 * Whether `value` is an id of exactly this kind. The prefix is checked against `kind`, not merely against the three that exist: a route that validates a
 * board id with the bare `JIRA_ID_RE` would accept a query's or a skill's id, and the lookup that follows would then miss it for the wrong reason.
 */
export function isJiraId(kind: 'b' | 'q' | 's', value: unknown): value is string {
  return typeof value === 'string' && JIRA_ID_RE.test(value) && value.startsWith(`${kind}_`);
}

/** A Jira project key, the part of an issue key before the dash: upper-case, two characters or more, letters, digits and `_`. */
export const JIRA_PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]+$/;

/**
 * The longest JQL this server takes from a person, in characters. The ONE home of this number: `GET /api/jira/jql/check` (phase 1, the board sheet's check
 * line) is its first consumer and phase 2's save route will be the second, so the cap cannot be spelled two ways. The Jira settings READER does not enforce
 * it (see the header): a stored query that is already longer still loads, and the rule is applied where a person's text ENTERS the server, not where it
 * is read back.
 */
export const JIRA_JQL_MAX_CHARS = 2000;

/**
 * R3: the longest `transitionId` a route will pass on. Jira's ids are short integers; this bounds a paste accident, not a format. Here rather than in
 * `jira-write.controller.ts`, its first consumer, because `POST /api/agents/dispatch-jira` checks the same field and a service never imports a controller.
 */
export const JIRA_TRANSITION_ID_MAX_CHARS = 64;

export interface JiraConfig {
  boards: JiraBoard[];
  /** Project key → absolute repository paths, in file order, deduplicated. */
  repos: Record<string, string[]>;
  /** Normalised repo path → its default base and name pattern, each already past Table A / Table E; a path with neither is absent. */
  repoDefaults: Record<string, JiraRepoDefaults>;
  skills: JiraSkill[];
  /** Each built-in's stored model/effort pair, an unset or out-of-list field left out and a built-in with neither absent; `{}` when nothing is stored. */
  builtinModels: Partial<Record<JiraBuiltinModelKey, JiraModelEffort>>;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Where a dropped entry's line goes. */
export type Warn = (line: string) => void;

/** The default of every reader here. `console.warn` is looked up per call, not captured when this module loads, so a test's spy on it is the one called. */
export const warnNow: Warn = (line) => console.warn(line);

function drop(warn: Warn, file: string, what: string, why: string): null {
  warn(`${file}: ${what} dropped — ${why}`);
  return null;
}

/** One saved query, or `null` (warned) when its id is not a `q_` id or its label or JQL is empty or not a string. `where` names the entry for the warning. */
export function readQuery(value: unknown, file: string, where: string, warn: Warn = warnNow): JiraQuery | null {
  if (!isRecord(value)) return drop(warn, file, where, 'not an object');
  if (!isJiraId('q', value.id)) return drop(warn, file, where, 'its id is not a q_ id');
  if (!nonEmptyString(value.label)) return drop(warn, file, where, 'its label is empty');
  if (!nonEmptyString(value.jql)) return drop(warn, file, where, 'its jql is empty');
  return { id: value.id, label: value.label, jql: value.jql };
}

/**
 * One board, or `null` (warned) when it is not an object, its id is not a `b_` id or its name is empty. Everything inside a valid board degrades alone: roots
 * that are not issue keys and queries that fail `readQuery` are dropped one by one, a `roots` or `queries` that is not an array reads as none, and an
 * interval that is missing or not one of the four tokens reads as `DEFAULT_JIRA_INTERVAL`.
 */
export function readBoard(value: unknown, file: string, where: string, warn: Warn = warnNow): JiraBoard | null {
  if (!isRecord(value)) return drop(warn, file, where, 'not an object');
  if (!isJiraId('b', value.id)) return drop(warn, file, where, 'its id is not a b_ id');
  if (!nonEmptyString(value.name)) return drop(warn, file, where, 'its name is empty');
  const roots: string[] = [];
  if (Array.isArray(value.roots)) {
    value.roots.forEach((root, i) => {
      if (isJiraKey(root)) roots.push(root);
      else drop(warn, file, `${where} root #${i}`, 'not an issue key');
    });
  }
  const queries: JiraQuery[] = [];
  if (Array.isArray(value.queries)) {
    value.queries.forEach((query, i) => {
      const read = readQuery(query, file, `${where} query #${i}`, warn);
      if (read !== null) queries.push(read);
    });
  }
  return {
    id: value.id,
    name: value.name,
    roots,
    queries,
    interval: isSyncInterval(value.interval) ? value.interval : DEFAULT_JIRA_INTERVAL
  };
}

/**
 * The repository map, whole: project key → absolute paths. A key that fails `JIRA_PROJECT_KEY_RE`, a value that is not an array, a path that is not a non-empty
 * string and a list that ends empty each cost only themselves; paths dedup in file order. A `repos` that is not an object (an array included) reads as `{}`.
 * `__proto__` is skipped by name — `JSON.parse` makes it an own key, and assigning it would set the result's prototype instead of adding an entry — though the
 * key regex would refuse it anyway; the explicit skip keeps that safety from resting on a regex someone may later loosen.
 */
export function readRepos(value: unknown, file: string, warn: Warn = warnNow): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!isRecord(value)) return out;
  for (const [key, list] of Object.entries(value)) {
    if (key === '__proto__') continue;
    if (!JIRA_PROJECT_KEY_RE.test(key)) {
      drop(warn, file, `repos entry "${key}"`, 'not a project key');
      continue;
    }
    if (!Array.isArray(list)) {
      drop(warn, file, `repos entry "${key}"`, 'not an array of paths');
      continue;
    }
    const paths: string[] = [];
    for (const path of list) {
      if (!nonEmptyString(path)) drop(warn, file, `repos entry "${key}" path`, 'not a non-empty string');
      else if (!paths.includes(path)) paths.push(path);
    }
    if (paths.length === 0) drop(warn, file, `repos entry "${key}"`, 'no usable path');
    else out[key] = paths;
  }
  return out;
}

/**
 * The per-path defaults (spec §5.1), whole: absolute normalised path → `{ base?, namePattern? }`. The fallback is per VALUE, one level finer than the entry: a
 * key that is not an absolute, already-normalised path (`normaliseRepoPath` with no home returns it unchanged — a `~` key would expand to something else and a
 * relative one is refused) costs the entry; a value that is not a string or fails the same check the write route applies — `defaultBaseProblem` for the base,
 * `patternProblem` for the pattern — costs only itself, so a hand-edited bad pattern leaves that path's good base working; an entry left with neither is
 * dropped. Each drop is warned once. A `repoDefaults` that is not an object reads as `{}`. `__proto__` is skipped by name, as `readRepos` does, though the
 * absolute-path test would refuse it anyway.
 */
export function readRepoDefaults(value: unknown, file: string, warn: Warn = warnNow): Record<string, JiraRepoDefaults> {
  const out: Record<string, JiraRepoDefaults> = {};
  if (!isRecord(value)) return out;
  for (const [path, entry] of Object.entries(value)) {
    if (path === '__proto__') continue;
    const what = `repoDefaults entry "${path}"`;
    if (!path.startsWith('/') || normaliseRepoPath(path, '') !== path) {
      drop(warn, file, what, 'not an absolute normalised path');
      continue;
    }
    if (!isRecord(entry)) {
      drop(warn, file, what, 'not an object');
      continue;
    }
    const defaults: JiraRepoDefaults = {};
    if (entry.base !== undefined) {
      const problem = typeof entry.base !== 'string' ? 'is not a string' : defaultBaseProblem(entry.base);
      if (problem === null) defaults.base = entry.base as string;
      else drop(warn, file, `${what} base`, problem);
    }
    if (entry.namePattern !== undefined) {
      const problem = typeof entry.namePattern !== 'string' ? 'is not a string' : patternProblem(entry.namePattern);
      if (problem === null) defaults.namePattern = entry.namePattern as string;
      else drop(warn, file, `${what} namePattern`, problem);
    }
    if (defaults.base === undefined && defaults.namePattern === undefined) drop(warn, file, what, 'no usable value');
    else out[path] = defaults;
  }
  return out;
}

/** One skill, or `null` (warned) when its id is not an `s_` id or its name or prompt is empty or not a string. */
export function readSkill(value: unknown, file: string, where: string, warn: Warn = warnNow): JiraSkill | null {
  if (!isRecord(value)) return drop(warn, file, where, 'not an object');
  if (!isJiraId('s', value.id)) return drop(warn, file, where, 'its id is not an s_ id');
  if (!nonEmptyString(value.name)) return drop(warn, file, where, 'its name is empty');
  if (!nonEmptyString(value.prompt)) return drop(warn, file, where, 'its prompt is empty');
  // An absent group is a run skill: every file written before groups existed keeps working with no migration, and nothing is rewritten on read. A PRESENT
  // group that is not one of the two words is a damaged entry and dropped like any other bad field, rather than guessed at.
  if (value.group !== undefined && !isSkillGroup(value.group)) return drop(warn, file, where, 'its group is not run or review');
  // model and effort are NOT a drop reason, unlike group: they are preferences layered on a working skill, and an alias that later leaves `MODELS` must not
  // make the skill vanish from the board. A bad one reads as absent, silently.
  return { id: value.id, name: value.name, prompt: value.prompt, group: value.group === undefined ? 'run' : value.group, ...readModelEffort(value) };
}

/**
 * The model and effort of a stored entry (a skill, or a built-in's pair): each kept only when it is one of the current `MODELS` / `EFFORTS`, otherwise the key is
 * left out so the caller falls back to Settings. Never warns and never rejects the entry it sits in.
 */
export function readModelEffort(value: unknown): { model?: string; effort?: string } {
  const out: { model?: string; effort?: string } = {};
  if (!isRecord(value)) return out;
  if (typeof value.model === 'string' && MODELS.includes(value.model)) out.model = value.model;
  if (typeof value.effort === 'string' && EFFORTS.includes(value.effort)) out.effort = value.effort;
  return out;
}

/**
 * The built-ins' pairs, whole: built-in id → `{ model?, effort? }`. Per entry like every reader here: a key that is not one of the three built-ins that carry a pair
 * (`reply` has none, and anything else is a hand edit) is skipped, and `readModelEffort` drops a field outside the current lists without costing its sibling; an
 * entry left with neither is absent. Silent, as `readModelEffort` is — a pair is a preference, never a reason to warn.
 */
export function readBuiltinModels(value: unknown): Partial<Record<JiraBuiltinModelKey, JiraModelEffort>> {
  const out: Partial<Record<JiraBuiltinModelKey, JiraModelEffort>> = {};
  if (!isRecord(value)) return out;
  for (const key of JIRA_BUILTIN_MODEL_KEYS) {
    const pair = readModelEffort(value[key]);
    if (pair.model !== undefined || pair.effort !== undefined) out[key] = pair;
  }
  return out;
}

function isSkillGroup(value: unknown): value is JiraSkillGroup {
  return value === 'run' || value === 'review';
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Write-side errors and parsers. The writers themselves are `JiraConfigRepository`'s, called by the eight config POST routes under `/api/jira` and nothing else.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Thrown by `writeBoard` (an update), `deleteBoard`, `writeSkill` (an update) and `deleteSkill` when the store holds no entry of that kind with the id; the
 * routes map it to a 404, and nothing was written. It carries the entry `kind` it was thrown for, so one `writing()` can answer `unknown board` or
 * `unknown skill` — the sentence names what the caller asked about, and an id of the other kind is simply an id this kind does not hold.
 */
export class JiraUnknownIdError extends Error {
  constructor(
    readonly id: string,
    readonly kind: 'board' | 'skill' = 'board'
  ) {
    super(`no ${kind} with id ${id}`);
    this.name = 'JiraUnknownIdError';
  }
}

/**
 * Thrown by `writeSkillOrder` when the ids it was handed are not exactly the set of skills the store holds, and mapped to a 409 by the route. A 409 and not
 * `JiraUnknownIdError`'s per-id 404, because what is wrong is the whole list the page drew from — another tab added or removed a skill since — not one id,
 * and the only cure is to reload. Nothing was written.
 */
export class JiraSkillOrderStaleError extends Error {
  constructor() {
    super('the skill list changed since this page loaded — reload and try again; nothing was written');
    this.name = 'JiraSkillOrderStaleError';
  }
}

/** Spec §5's write-time bounds. The reader enforces none of them (see the header). A skill's two are in `shared/types.ts` (#824): the Skills card reads them too. */
const JIRA_NAME_MAX_CHARS = 80;
const JIRA_ROOTS_MAX = 20;
const JIRA_QUERIES_MAX = 10;
const JIRA_REPO_PATHS_MAX = 10;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function trimmedLengthWithin(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= max;
}

/**
 * Validate a `POST /api/jira/boards` body (spec §5) and return it trimmed. The error names the offending field, because the route returns it as the 400's
 * `error` and the board sheet puts the sentence under the field. Whether an `id` EXISTS is not asked here — `writeBoard` knows the file; a malformed id on an
 * update is the 404 the route gives, and only a value that is not a string or `null` is a 400 here.
 */
export function parseBoardWrite(body: unknown): Parsed<JiraBoardWrite> {
  if (!isRecord(body)) return { ok: false, error: 'body must be a JSON object' };
  const sent = body as Unchecked<JiraBoardWrite>;
  let id: string | null = null;
  if (typeof sent.id === 'string') id = sent.id;
  else if (sent.id !== undefined && sent.id !== null) return { ok: false, error: 'id must be a string or null' };
  if (!trimmedLengthWithin(sent.name, JIRA_NAME_MAX_CHARS)) return { ok: false, error: `name must be 1–${JIRA_NAME_MAX_CHARS} characters` };
  if (!isSyncInterval(sent.interval)) return { ok: false, error: `interval must be one of ${Object.keys(SYNC_INTERVALS).join(', ')}` };
  const rawRoots = sent.roots === undefined ? [] : sent.roots;
  if (!Array.isArray(rawRoots)) return { ok: false, error: 'roots must be an array of issue keys' };
  const roots: string[] = [];
  for (const root of rawRoots) {
    const key = typeof root === 'string' ? root.trim() : root;
    if (!isJiraKey(key)) return { ok: false, error: `roots must hold issue keys like PAY-1: ${JSON.stringify(root)}` };
    if (!roots.includes(key)) roots.push(key);
  }
  if (roots.length > JIRA_ROOTS_MAX) return { ok: false, error: `roots holds at most ${JIRA_ROOTS_MAX} issue keys` };
  const rawQueries = sent.queries === undefined ? [] : sent.queries;
  if (!Array.isArray(rawQueries)) return { ok: false, error: 'queries must be an array' };
  if (rawQueries.length > JIRA_QUERIES_MAX) return { ok: false, error: `queries holds at most ${JIRA_QUERIES_MAX} queries` };
  const queries: JiraBoardWrite['queries'] = [];
  for (const [i, q] of rawQueries.entries()) {
    if (!isRecord(q)) return { ok: false, error: `queries[${i}] must be an object` };
    if (!trimmedLengthWithin(q.label, JIRA_NAME_MAX_CHARS)) return { ok: false, error: `queries[${i}].label must be 1–${JIRA_NAME_MAX_CHARS} characters` };
    if (!trimmedLengthWithin(q.jql, JIRA_JQL_MAX_CHARS)) return { ok: false, error: `queries[${i}].jql must be 1–${JIRA_JQL_MAX_CHARS} characters` };
    // A query id that is not a string is no id at all (an id only matters when the stored board holds it), so it reads as `null`, not as a 400.
    queries.push({ id: typeof q.id === 'string' ? q.id : null, label: q.label.trim(), jql: q.jql.trim() });
  }
  if (roots.length === 0 && queries.length === 0) return { ok: false, error: 'a board needs at least one of roots or queries' };
  return { ok: true, value: { id, name: sent.name.trim(), roots, queries, interval: sent.interval } };
}

/**
 * Validate a `POST /api/jira/skills` body (spec §5) and return it trimmed: `name` of 1–60 and `prompt` of 1–2 000 characters, measured after trimming, so a
 * paste with a trailing newline is not charged for it and an all-blank one is empty. The error names the field, as `parseBoardWrite`'s does. As there, whether
 * an `id` EXISTS is `writeSkill`'s question; only a value that is neither a string nor absent/`null` is a 400 here. A `null` id reads as no id, the create.
 */
export function parseSkillWrite(body: unknown): Parsed<JiraSkillWrite> {
  if (!isRecord(body)) return { ok: false, error: 'body must be a JSON object' };
  const sent = body as Unchecked<JiraSkillWrite>;
  let id: string | undefined;
  if (typeof sent.id === 'string') id = sent.id;
  else if (sent.id !== undefined && sent.id !== null) return { ok: false, error: 'id must be a string or null' };
  if (!trimmedLengthWithin(sent.name, JIRA_SKILL_NAME_MAX_CHARS)) return { ok: false, error: `name must be 1–${JIRA_SKILL_NAME_MAX_CHARS} characters` };
  if (!trimmedLengthWithin(sent.prompt, JIRA_SKILL_PROMPT_MAX_CHARS)) {
    return { ok: false, error: `prompt must be 1–${JIRA_SKILL_PROMPT_MAX_CHARS} characters` };
  }
  if (sent.group !== undefined && !isSkillGroup(sent.group)) return { ok: false, error: 'group must be run or review' };
  const pair = parseModelEffort(sent.model, sent.effort);
  if (!pair.ok) return pair;
  const { model, effort } = pair.value;
  const value: JiraSkillWrite = { name: sent.name.trim(), prompt: sent.prompt.trim() };
  if (id !== undefined) value.id = id;
  if (sent.group !== undefined) value.group = sent.group;
  if (model !== undefined) value.model = model;
  if (effort !== undefined) value.effort = effort;
  return { ok: true, value };
}

/**
 * The `model` / `effort` of a write body, shared by the skills route and the built-ins' one so both answer the same sentences. `null` and `''` are the editor's
 * "Settings default" and read as absent, like a missing key; anything else must be one of `MODELS` / `EFFORTS`. It takes the two VALUES, not the body: each caller
 * reads them through its own request type, so a rename in either type breaks that caller, where a parameter both bodies fit would drop the value in silence.
 */
function parseModelEffort(rawModel: unknown, rawEffort: unknown): Parsed<{ model?: string; effort?: string }> {
  const model = rawModel === null || rawModel === '' ? undefined : rawModel;
  const effort = rawEffort === null || rawEffort === '' ? undefined : rawEffort;
  if (model !== undefined && !(typeof model === 'string' && MODELS.includes(model))) return { ok: false, error: `model must be one of ${MODELS.join(', ')}` };
  if (effort !== undefined && !(typeof effort === 'string' && EFFORTS.includes(effort))) {
    return { ok: false, error: `effort must be one of ${EFFORTS.join(', ')}` };
  }
  const value: { model?: string; effort?: string } = {};
  if (model !== undefined) value.model = model as string;
  if (effort !== undefined) value.effort = effort as string;
  return { ok: true, value };
}

/**
 * Validate a `POST /api/jira/builtin-models` body: `builtin` is `execute`, `context` or `review` (400 otherwise — `reply` has no pair), then the pair as the
 * skills route checks it. The value carries only the keys that are set, so both unset is the writer's delete.
 */
export function parseBuiltinModelsWrite(body: unknown): Parsed<JiraBuiltinModelsWrite> {
  if (!isRecord(body)) return { ok: false, error: 'body must be a JSON object' };
  const sent = body as Unchecked<JiraBuiltinModelsRequest>;
  const builtin = JIRA_BUILTIN_MODEL_KEYS.find((k) => k === sent.builtin);
  if (builtin === undefined) return { ok: false, error: 'builtin must be execute, context or review' };
  const pair = parseModelEffort(sent.model, sent.effort);
  if (!pair.ok) return pair;
  return { ok: true, value: { builtin, ...pair.value } };
}

/**
 * Validate a `POST /api/jira/skills/order` body: `ids`, an array of non-empty strings with no id twice. Only the SHAPE is checked here — whether the ids are
 * the file's skills is `writeSkillOrder`'s question, answered against the file it is about to write. No length bound of its own: the writer refuses any set
 * that is not exactly the stored one, which bounds it.
 */
export function parseSkillOrder(body: unknown): Parsed<JiraSkillOrderWrite['ids']> {
  const ids = isRecord(body) ? (body as Unchecked<JiraSkillOrderWrite>).ids : undefined;
  if (!Array.isArray(ids) || !ids.every(nonEmptyString)) return { ok: false, error: 'ids must be an array of non-empty strings' };
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) return { ok: false, error: `ids holds ${id} twice` };
    seen.add(id);
  }
  return { ok: true, value: ids };
}

/**
 * One spelling per path, or `null` when `raw` has none. The dashboard compares repository paths as raw strings, so the server stores exactly one
 * spelling: `~` and a leading `~/` expand to `home`, `~user/…` is refused, the result must be absolute with no empty, `.` or `..` segment, and one trailing
 * `/` is dropped (`/` alone stays `/`).
 */
export function normaliseRepoPath(raw: string, home: string): string | null {
  let path = raw.trim();
  if (path === '~' || path.startsWith('~/')) path = home + path.slice(1);
  else if (path.startsWith('~')) return null;
  if (!path.startsWith('/')) return null;
  // `/` alone is the root and is kept; it is checked BEFORE the trailing slash is dropped, because `//` would otherwise shrink to `/` and pass for it
  // without ever reaching the empty-segment check below.
  if (path === '/') return path;
  if (path.endsWith('/')) path = path.slice(0, -1);
  return path
    .slice(1)
    .split('/')
    .some((segment) => segment === '' || segment === '.' || segment === '..')
    ? null
    : path;
}

/** Validate a `POST /api/jira/repos` body: a project key and at most ten paths, normalised and deduplicated AFTER normalisation. `[]` is valid — it removes the key. */
export function parseReposWrite(body: unknown, home: string): Parsed<JiraReposWrite> {
  if (!isRecord(body)) return { ok: false, error: 'body must be a JSON object' };
  // Read through the shared request type's keys (#778), so a renamed field breaks this read at compile time rather than the 400 firing on every save.
  const { project, paths: rawPaths } = body as Unchecked<JiraReposWrite>;
  if (typeof project !== 'string' || !JIRA_PROJECT_KEY_RE.test(project)) return { ok: false, error: 'project must be a Jira project key like PAY' };
  if (!Array.isArray(rawPaths) || rawPaths.some((p) => typeof p !== 'string')) return { ok: false, error: 'paths must be an array of strings' };
  const paths: string[] = [];
  for (const raw of rawPaths as string[]) {
    const path = normaliseRepoPath(raw, home);
    if (path === null) return { ok: false, error: `path must be absolute and normalised: ${raw}` };
    if (!paths.includes(path)) paths.push(path);
  }
  if (paths.length > JIRA_REPO_PATHS_MAX) return { ok: false, error: `paths holds at most ${JIRA_REPO_PATHS_MAX} paths per project` };
  return { ok: true, value: { project, paths } };
}

/**
 * Validate a `POST /api/jira/repo-defaults` body: `{ path, base, namePattern }`, where `null` is "unset". The path is normalised as `parseReposWrite` does; the
 * 400 sentences are the field's name and the shared rule's own wording (`base <Table A problem>`, `namePattern <Table E problem>`), so the Setup row can put
 * them under the field. A missing value is refused like a wrong one (`base must be a string or null`): the body replaces the path's whole entry, and a client
 * that left a field out has not said whether to keep or clear it. Nothing is trimmed — Table A refuses a space, so a padded value is a refusal, not a silent
 * fix. Whether the path is MAPPED, and whether the base exists, are not decided here: the first needs the file (the route reads it), the second is deliberately
 * never checked (spec §5.1 — the branch may exist only on `origin`).
 *
 * A base is Table A plus one rule of its own (`defaultBaseProblem`, final review M1): `base is a branch name, without origin/`. The tool adds `origin/`
 * itself, so a stored prefix made every Start exit 4.
 */
export function parseRepoDefaultsWrite(body: unknown, home: string): Parsed<JiraRepoDefaultsWriteResult> {
  if (!isRecord(body)) return { ok: false, error: 'body must be a JSON object' };
  // Read through the shared request type's keys (#824), as `parseReposWrite` reads its own.
  const { path: rawPath, base, namePattern } = body as Unchecked<JiraRepoDefaultsWrite>;
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return { ok: false, error: 'path is required' };
  const path = normaliseRepoPath(rawPath, home);
  if (path === null) return { ok: false, error: `path must be absolute and normalised: ${rawPath}` };
  if (base !== null && typeof base !== 'string') return { ok: false, error: 'base must be a string or null' };
  if (namePattern !== null && typeof namePattern !== 'string') return { ok: false, error: 'namePattern must be a string or null' };
  if (base !== null) {
    const problem = defaultBaseProblem(base);
    if (problem !== null) return { ok: false, error: `base ${problem}` };
  }
  if (namePattern !== null) {
    const problem = patternProblem(namePattern);
    if (problem !== null) return { ok: false, error: `namePattern ${problem}` };
  }
  return { ok: true, value: { path, base, namePattern } };
}

/** A fresh id of one kind: the prefix and eight lower-case hex digits from four random bytes. Uniqueness among the stored ids is `JiraConfigRepository`'s job. */
export function mintJiraId(kind: 'b' | 'q' | 's'): string {
  return `${kind}_${randomBytes(4).toString('hex')}`;
}
