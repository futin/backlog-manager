import { Injectable } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Connection, Model } from 'mongoose';

import { boundedTransaction } from '../database/bounded-transaction.util';
import { asUnavailable } from '../database/database-unavailable.error';
import { MigrationService } from '../database/migration.service';
import { recordUnplaced } from '../database/migration.schemas';
import { REQUEST_TRANSACTION_LIMIT_MS } from '../database/mongo-url.util';
import type { ParseResult } from '../database/store-importer';
import { SettingsRepository } from '../settings/settings.repository';
import {
  type JiraBoard,
  type JiraBoardWrite,
  type JiraBuiltinModelKey,
  type JiraModelEffort,
  type JiraQuery,
  type JiraRepoDefaults,
  type JiraSkill,
  type JiraSkillWrite
} from '../../../shared/types';
import {
  JiraSkillOrderStaleError,
  JiraUnknownIdError,
  jiraConfigFile,
  mintJiraId,
  readBoard,
  readBuiltinModels,
  readRepoDefaults,
  readRepos,
  readSkill,
  warnNow,
  type JiraConfig,
  type Warn
} from './config.util';
import {
  JIRA_BOARD_MODEL,
  JIRA_BUILTIN_MODELS_MODEL,
  JIRA_REPO_DEFAULTS_MODEL,
  JIRA_REPO_MODEL,
  JIRA_SKILL_MODEL
} from './jira-config.schemas';
import type { JiraBuiltinModelsDoc, JiraEntryDoc, JiraRepoDefaultsDoc, JiraRepoDoc } from './jira-config.schemas';

/** The top-level keys of `jira.json` this code owns; every other key of the file is carried into the `jira-extra` settings document. */
const OWNED_KEYS = ['boards', 'repos', 'repoDefaults', 'skills'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The file's text, refused only when it does not parse: today's reader called that `unreadable` and every writer refused it, while a parsed non-object read as
 * empty (and the next write replaced it), so it is imported — its value kept in `importUnplaced`.
 */
function parseJiraFile(text: string): ParseResult {
  try {
    return { ok: true, raw: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'does not parse as JSON' };
  }
}

function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
}

/** A stored board or skill as the file's raw entry: its keys, with `_id` handed back as `id` and the position dropped. */
function entryOf(doc: JiraEntryDoc): Record<string, unknown> {
  const { _id, order: _order, ...rest } = doc;
  return { ...rest, id: _id };
}

/** The collection names a skipped document's warning carries (`drop` prints `<collection>: <what> dropped — <why>`). */
const BOARDS = 'jiraBoards';
const REPOS = 'jiraRepos';
const DEFAULTS = 'jiraRepoDefaults';
const SKILLS = 'jiraSkills';

/**
 * The Jira configuration (boards, repo mappings, per-path defaults, skills, built-in model pairs) in five collections instead of `settings/jira.json`, plus the `jira-extra` settings
 * document for the file's keys this code does not know. The file is only the first-boot import source (spec "First-boot import"): a file that does not parse is
 * REFUSED rather than recorded empty: a page drawn empty over an unreadable file invites a person to create a board, and that one write would have erased every
 * board, query and mapping (#270).
 *
 * Every method throws `DatabaseUnavailableError` while Mongo or the import is not ready — a refusing store answers with the import-refusal copy. Which call
 * site degrades (no boards, no repos) and which gates (503) is decided at each site, never here.
 *
 * Each document is one entry, so a write touches only the entry it targets: a malformed neighbour (or a key this code does not know on an entry) is never
 * rewritten or dropped, which is the file writers' "keep everything else" rule by construction. Validity stays `readBoard` / `readSkill` / `readRepos` /
 * `readRepoDefaults` — a document edited into something invalid is skipped on every read, with one warning naming the collection and the id when the fault
 * appears, not one per read (`logNewFaults`).
 */
@Injectable()
export class JiraConfigRepository implements OnModuleInit {
  /** The lines the last completed `read()` produced (`logNewFaults`). Memory only: a restart logs every fault that still stands once more. */
  private lastFaults: ReadonlySet<string> = new Set();

  constructor(
    @InjectModel(JIRA_BOARD_MODEL) private readonly boards: Model<JiraEntryDoc>,
    @InjectModel(JIRA_REPO_MODEL) private readonly repos: Model<JiraRepoDoc>,
    @InjectModel(JIRA_REPO_DEFAULTS_MODEL) private readonly defaults: Model<JiraRepoDefaultsDoc>,
    @InjectModel(JIRA_SKILL_MODEL) private readonly skills: Model<JiraEntryDoc>,
    @InjectModel(JIRA_BUILTIN_MODELS_MODEL) private readonly builtins: Model<JiraBuiltinModelsDoc>,
    @InjectConnection() private readonly connection: Connection,
    private readonly settings: SettingsRepository,
    private readonly migration: MigrationService
  ) {}

  onModuleInit(): void {
    this.migration.register({
      store: 'jira',
      file: () => jiraConfigFile(),
      badRule: 'refuse',
      parse: parseJiraFile,
      write: (raw, session) => this.importFile(raw, session),
      models: () => [this.boards, this.repos, this.defaults, this.skills, this.builtins]
    });
  }

  /** Resolves once the first-boot import has settled, for the callers that must not read before it (a boot-time arm). */
  whenReady(): Promise<void> {
    return this.migration.whenReady('jira');
  }

  /** Everything the readers returned from the file, sorted by `order`. Throws when the store is not ready. */
  async read(): Promise<JiraConfig> {
    this.migration.assertReady('jira');
    const [boardDocs, repoDocs, defaultDocs, skillDocs, builtinDocs] = await asUnavailable(() =>
      Promise.all([
        this.boards.find().lean<JiraEntryDoc[]>().exec(),
        this.repos.find().lean<JiraRepoDoc[]>().exec(),
        this.defaults.find().lean<JiraRepoDefaultsDoc[]>().exec(),
        this.skills.find().lean<JiraEntryDoc[]>().exec(),
        this.builtins.find().lean<JiraBuiltinModelsDoc[]>().exec()
      ])
    );
    // Nothing below awaits, so collecting this read's faults and comparing them with the last read's is one step no overlapping read can land inside.
    const faults = new Set<string>();
    const warn: Warn = (line) => faults.add(line);
    const boards: JiraBoard[] = [];
    for (const doc of sortEntries(boardDocs, BOARDS, warn)) {
      const board = readBoard(entryOf(doc), BOARDS, `board "${doc._id}"`, warn);
      if (board !== null) boards.push(board);
    }
    const skills: JiraSkill[] = [];
    for (const doc of sortEntries(skillDocs, SKILLS, warn)) {
      const skill = readSkill(entryOf(doc), SKILLS, `skill "${doc._id}"`, warn);
      if (skill !== null) skills.push(skill);
    }
    const repoMap = Object.fromEntries(usable(repoDocs, REPOS, (d) => d.project, warn).map((d) => [d.project, d.paths]));
    const defaultMap = Object.fromEntries(defaultDocs.map((d) => [d.path, d.value]));
    const builtinMap = Object.fromEntries(builtinDocs.map((d) => [d.builtin, d.value]));
    const read: JiraConfig = {
      boards,
      repos: readRepos(repoMap, REPOS, warn),
      repoDefaults: readRepoDefaults(defaultMap, DEFAULTS, warn),
      skills,
      builtinModels: readBuiltinModels(builtinMap)
    };
    this.logNewFaults(faults);
    return read;
  }

  /**
   * Logs only the faults the previous completed read did not have, then remembers this read's in its place (#1049). Every sweep, route and dispatch reads the
   * settings, so a line per read repeated for as long as a document stayed bad. Replacing the set is what forgets a repaired document, so the same fault
   * coming back is logged again — `RunFileWarnings`' rule for run files. A read that throws never gets here and leaves the memory as it was. The writers read
   * one document per press of a button and keep the readers' own default, a line each time.
   */
  private logNewFaults(faults: ReadonlySet<string>): void {
    for (const line of faults) if (!this.lastFaults.has(line)) warnNow(line);
    this.lastFaults = faults;
  }

  /**
   * Create a board (`input.id === null`) or update the one holding `input.id`, and return it as stored. A create ignores every id the client sent and mints
   * fresh ones for the board and each query. An update keeps a query's id only when the STORED board holds it — once each — and mints for every other
   * query, so a client cannot choose an id. An update whose id is not stored (or is stored as a document the reader would skip) throws
   * `JiraUnknownIdError` before anything is written; a new board's `order` is the current max + 1, so it reads last.
   */
  async writeBoard(input: JiraBoardWrite): Promise<JiraBoard> {
    this.migration.assertReady('jira');
    const taken = await this.takenIds();
    let held = new Set<string>();
    if (input.id !== null) {
      const doc = await asUnavailable(() => this.boards.findById(input.id).lean<JiraEntryDoc>().exec());
      const stored = doc === null ? null : readBoard(entryOf(doc), BOARDS, `board "${input.id}"`);
      if (stored === null) throw new JiraUnknownIdError(input.id);
      held = new Set(stored.queries.map((q) => q.id));
    }
    // What a client sent is reserved even when it is not kept, so the id minted for such a query is provably not the one it asked for.
    for (const q of input.queries) if (q.id !== null) taken.add(q.id);
    const kept = new Set<string>();
    const queries: JiraQuery[] = input.queries.map((q) => {
      const id = q.id !== null && held.has(q.id) && !kept.has(q.id) ? q.id : mintUnique('q', taken);
      kept.add(id);
      return { id, label: q.label, jql: q.jql };
    });
    const board: JiraBoard = {
      id: input.id !== null ? input.id : mintUnique('b', taken),
      name: input.name,
      roots: input.roots,
      queries,
      interval: input.interval
    };
    const fields = { name: board.name, roots: board.roots, queries: board.queries, interval: board.interval };
    if (input.id !== null) {
      // `$set` of the owned fields only: any other key the document carries (a hand-added one) stays, as the file's `{ ...raw, ...board }` kept it.
      const res = await asUnavailable(() => this.boards.updateOne({ _id: board.id }, { $set: fields }).exec());
      if (res.matchedCount === 0) throw new JiraUnknownIdError(board.id);
    } else {
      await asUnavailable(async () => this.boards.create({ _id: board.id, ...fields, order: (await this.maxOrder(this.boards)) + 1 }));
    }
    return board;
  }

  /** Remove the board with this id (a malformed one included: removing a half-broken entry by its id is harmless). An id not stored throws `JiraUnknownIdError`. */
  async deleteBoard(id: string): Promise<void> {
    this.migration.assertReady('jira');
    const res = await asUnavailable(() => this.boards.deleteOne({ _id: id }).exec());
    if (res.deletedCount === 0) throw new JiraUnknownIdError(id);
  }

  /**
   * Set one path's defaults, or remove its document when `value` holds neither. The value is REPLACED whole — the route's body carries both fields, `null`
   * meaning unset — and every other path's document is untouched, an invalid hand-written one included.
   */
  async writeRepoDefaults(path: string, value: JiraRepoDefaults): Promise<void> {
    this.migration.assertReady('jira');
    if (value.base === undefined && value.namePattern === undefined) {
      await asUnavailable(() => this.defaults.deleteOne({ path }).exec());
      return;
    }
    const entry: JiraRepoDefaults = {};
    if (value.base !== undefined) entry.base = value.base;
    if (value.namePattern !== undefined) entry.namePattern = value.namePattern;
    await asUnavailable(() => this.defaults.updateOne({ path }, { $set: { value: entry } }, { upsert: true }).exec());
  }

  /**
   * Set one built-in's model/effort pair, or remove its document when `value` holds neither. Whole replacement, as `writeRepoDefaults` is: the route's body
   * carries both fields, so a field it omits is cleared. An upsert on the built-in key, so two built-ins are two documents and every other one is untouched.
   */
  async writeBuiltinModels(builtin: JiraBuiltinModelKey, value: JiraModelEffort): Promise<void> {
    this.migration.assertReady('jira');
    if (value.model === undefined && value.effort === undefined) {
      await asUnavailable(() => this.builtins.deleteOne({ builtin }).exec());
      return;
    }
    const entry: JiraModelEffort = {};
    if (value.model !== undefined) entry.model = value.model;
    if (value.effort !== undefined) entry.effort = value.effort;
    await asUnavailable(() => this.builtins.updateOne({ builtin }, { $set: { value: entry } }, { upsert: true }).exec());
  }

  /**
   * Set one project's repository list, or remove its document when `paths` is empty. `paths` arrive normalised and deduplicated (`parseReposWrite`). An upsert
   * on the project key, so two saves for different projects are two documents and both land; a new project's `order` is max + 1 and an existing one keeps its
   * place. Two first saves of the SAME key race on the unique index; the loser re-runs as an update.
   */
  async writeRepos(project: string, paths: string[]): Promise<void> {
    this.migration.assertReady('jira');
    if (paths.length === 0) {
      await asUnavailable(() => this.repos.deleteOne({ project }).exec());
      return;
    }
    await asUnavailable(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const order = (await this.maxOrder(this.repos)) + 1;
          await this.repos.updateOne({ project }, { $set: { paths }, $setOnInsert: { order } }, { upsert: true }).exec();
          return;
        } catch (err) {
          if (!isDuplicateKey(err) || attempt >= 1) throw err;
        }
      }
    });
  }

  /**
   * Create a skill (`input.id` absent) or update the one holding `input.id`, and return it as stored: `writeBoard`'s rule for skills. A create mints a fresh
   * `s_` id unique across every id stored and always writes its `group` out (`run` included); an update keeps the id and the position, replaces `name` and
   * `prompt` (trimmed again here, so what is stored is trimmed whoever called) and changes `group` only when the write carries one — injecting a default
   * would flip a stored review skill to run on every rename. `model` and `effort` are the opposite: the editor always sends the full skill, so an update that
   * carries none CLEARS them (`$unset`, never a `$set` of `undefined`, which Mongoose would drop or store as null), in the same `updateOne` as the rest.
   */
  async writeSkill(input: JiraSkillWrite): Promise<JiraSkill> {
    this.migration.assertReady('jira');
    const fields = { name: input.name.trim(), prompt: input.prompt.trim() };
    const pair = { ...(input.model !== undefined ? { model: input.model } : {}), ...(input.effort !== undefined ? { effort: input.effort } : {}) };
    if (input.id === undefined) {
      const id = mintUnique('s', await this.takenIds());
      const skill: JiraSkill = { id, ...fields, group: input.group ?? 'run', ...pair };
      await asUnavailable(async () => this.skills.create({ _id: id, ...fields, ...pair, group: skill.group, order: (await this.maxOrder(this.skills)) + 1 }));
      return skill;
    }
    const id = input.id;
    const doc = await asUnavailable(() => this.skills.findById(id).lean<JiraEntryDoc>().exec());
    if (doc === null || readSkill(entryOf(doc), SKILLS, `skill "${id}"`) === null) throw new JiraUnknownIdError(id, 'skill');
    const set = { ...fields, ...pair, ...(input.group !== undefined ? { group: input.group } : {}) };
    const unset = { ...(input.model === undefined ? { model: '' } : {}), ...(input.effort === undefined ? { effort: '' } : {}) };
    const update = Object.keys(unset).length > 0 ? { $set: set, $unset: unset } : { $set: set };
    const res = await asUnavailable(() => this.skills.updateOne({ _id: id }, update).exec());
    if (res.matchedCount === 0) throw new JiraUnknownIdError(id, 'skill');
    const group = set.group ?? doc.group;
    return { id, ...fields, group: group === 'review' ? 'review' : 'run', ...pair };
  }

  /** Remove the skill with this id, a half-broken one included; an id not stored throws `JiraUnknownIdError('skill')`. */
  async deleteSkill(id: string): Promise<void> {
    this.migration.assertReady('jira');
    const res = await asUnavailable(() => this.skills.deleteOne({ _id: id }).exec());
    if (res.deletedCount === 0) throw new JiraUnknownIdError(id, 'skill');
  }

  /**
   * Put the skills in the order `ids` names. `ids` must be exactly the distinct ids `readSkill` ACCEPTS, which is what `GET /api/jira` showed the page: a
   * document the reader skips is never asked for, so it can never wedge the route behind a "reload" the page cannot act on. Any other set is
   * `JiraSkillOrderStaleError`, nothing written. The check and every `order` update are ONE transaction, so a skill DELETED meanwhile aborts the reorder (the
   * update hits a document changed since the snapshot: a WriteConflict, retried, and the re-run check is stale) instead of landing half of it. A skill
   * CREATED meanwhile does not: a transaction locks documents, not the predicate `find()` matched, so the new one goes unseen and the reorder commits without
   * the 409. Harmless today — a create takes `maxOrder + 1`, so it still reads last — and a guarantee would need creates and this to write one shared
   * document. Accepted skills get their index in `ids`; the skipped ones keep their relative order after them (`ids.length + k`). An order already stored
   * writes nothing.
   */
  async writeSkillOrder(ids: string[]): Promise<void> {
    this.migration.assertReady('jira');
    await asUnavailable(() =>
      boundedTransaction(this.connection, REQUEST_TRANSACTION_LIMIT_MS, async (session) => {
        const docs = sortEntries(await this.skills.find().session(session).lean<JiraEntryDoc[]>().exec(), SKILLS);
        const accepted: string[] = [];
        const rejected: string[] = [];
        for (const doc of docs) (readSkill(entryOf(doc), SKILLS, `skill "${doc._id}"`) !== null ? accepted : rejected).push(doc._id);
        if (ids.length !== accepted.length || !ids.every((id) => accepted.includes(id))) throw new JiraSkillOrderStaleError();
        if (ids.every((id, i) => id === accepted[i])) return;
        const placed = [...ids, ...rejected];
        // One update per call, not a `bulkWrite`: each then has the connection's own limit (`MONGO_CONNECT_OPTIONS`). The transaction's is short on purpose, a
        // request waits on it; the attempt under way when it ends, and its abort, still finish.
        for (const [order, id] of placed.entries()) await this.skills.updateOne({ _id: id }, { $set: { order } }, { session });
      })
    );
  }

  /** Every id stored — boards, their queries and skills, malformed documents' ids included — so a minted id can never collide with one. */
  private async takenIds(): Promise<Set<string>> {
    const [boardDocs, skillDocs] = await asUnavailable(() =>
      Promise.all([this.boards.find().lean<JiraEntryDoc[]>().exec(), this.skills.find().select('_id').lean<JiraEntryDoc[]>().exec()])
    );
    const ids = new Set<string>();
    for (const doc of boardDocs) {
      ids.add(doc._id);
      if (Array.isArray(doc.queries)) for (const q of doc.queries) if (isRecord(q) && typeof q.id === 'string') ids.add(q.id);
    }
    for (const doc of skillDocs) ids.add(doc._id);
    return ids;
  }

  /**
   * The highest NUMERIC `order` stored, or -1. Numbers only: BSON sorts a string, boolean, date or object above every number, so one document inserted by
   * hand with `order: "3"` would top a bare sort, and every new entry would land at 0 beside the first instead of last (`orderOf` reads it as Infinity).
   * Finite ones only, for the same reason: a hand-written `Infinity` would make every later entry `Infinity` too, and `$lt` also leaves `NaN` out.
   */
  private async maxOrder(model: Model<any>): Promise<number> {
    const top = await model.findOne({ order: { $type: 'number', $lt: Number.POSITIVE_INFINITY } }).sort({ order: -1 }).select('order').lean<{ order?: number }>().exec();
    return typeof top?.order === 'number' ? top.order : -1;
  }

  /**
   * The import: the file's four lists become documents (the file's index is `order`), upserted on their unique key so a re-run after a crash is idempotent;
   * every other top-level key goes to `jira-extra`. An entry with no usable identity — not an object, no string id, an id already imported — cannot have a
   * document and goes raw to `importUnplaced`, as does a list that is the wrong kind of value; nothing is dropped.
   */
  private async importFile(raw: unknown, session: ClientSession): Promise<{ imported: number; unplaced: number }> {
    const unplaced: { entry: unknown; reason: string }[] = [];
    let imported = 0;
    if (!isRecord(raw)) {
      // A parsed non-object read as empty before (and the next write replaced it); the value is kept rather than lost.
      unplaced.push({ entry: raw, reason: 'not a JSON object' });
      raw = {};
    }
    const file = raw as Record<string, unknown>;
    const extra: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(file)) {
      if (key === '__proto__') unplaced.push({ entry: { [key]: value }, reason: 'reserved key' });
      else if (!OWNED_KEYS.includes(key)) extra[key] = value;
    }
    for (const [key, model] of [['boards', this.boards] as const, ['skills', this.skills] as const]) {
      const list = file[key];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        unplaced.push({ entry: { [key]: list }, reason: `${key} is not an array` });
        continue;
      }
      const seen = new Set<string>();
      for (const [index, entry] of list.entries()) {
        if (!isRecord(entry)) unplaced.push({ entry, reason: `${key} #${index} is not an object` });
        else if (typeof entry.id !== 'string' || entry.id === '') unplaced.push({ entry, reason: `${key} #${index} has no string id` });
        else if (seen.has(entry.id)) unplaced.push({ entry, reason: `${key} #${index} repeats the id ${entry.id}` });
        else {
          seen.add(entry.id);
          const { id, ...rest } = entry;
          await model.replaceOne({ _id: id }, { ...rest, _id: id, order: index }, { upsert: true, session });
          imported += 1;
        }
      }
    }
    imported += await this.importMap(file.repos, 'repos', unplaced, (project, paths, order) =>
      this.repos.replaceOne({ project }, { project, paths, order }, { upsert: true, session })
    );
    imported += await this.importMap(file.repoDefaults, 'repoDefaults', unplaced, (path, value) =>
      this.defaults.replaceOne({ path }, { path, value }, { upsert: true, session })
    );
    await this.settings.model.replaceOne({ _id: 'jira-extra' }, { _id: 'jira-extra', value: extra, rev: 1 }, { upsert: true, session });
    return { imported, unplaced: await recordUnplaced(this.connection, 'jira', unplaced, session) };
  }

  private async importMap(
    value: unknown,
    key: string,
    unplaced: { entry: unknown; reason: string }[],
    put: (name: string, entry: unknown, order: number) => Promise<unknown>
  ): Promise<number> {
    if (value === undefined) return 0;
    if (!isRecord(value)) {
      unplaced.push({ entry: { [key]: value }, reason: `${key} is not an object` });
      return 0;
    }
    let count = 0;
    for (const [index, [name, entry]] of Object.entries(value).entries()) {
      if (name === '__proto__') {
        unplaced.push({ entry: { [name]: entry }, reason: `${key} entry with a reserved key` });
        continue;
      }
      await put(name, entry, index);
      count += 1;
    }
    return count;
  }
}

/** A stored position, or `Infinity` for a document inserted by hand with none (or a non-number): it sorts after every ordered one rather than breaking the sort. */
function orderOf(doc: { order?: unknown }): number {
  return typeof doc.order === 'number' && Number.isFinite(doc.order) ? doc.order : Infinity;
}

/** Position, then id as text — total and stable, so documents tied on `Infinity` keep one order from read to read. */
function byOrder(a: { order?: unknown }, b: { order?: unknown }, aKey: string, bKey: string): number {
  const x = orderOf(a);
  const y = orderOf(b);
  if (x !== y) return x < y ? -1 : 1;
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
}

/**
 * Keeps the documents whose key field is a string (a hand insert in mongosh gets an ObjectId `_id`, or no `project`), handing `warn` one line each with the
 * collection and the document's id, then sorts them. Validation comes first so the comparator never sees a value it cannot compare.
 */
function usable<T extends { order?: unknown }>(docs: T[], collection: string, keyOf: (d: T) => unknown, warn: Warn = warnNow): T[] {
  const kept = docs.filter((d) => {
    if (typeof keyOf(d) === 'string' && keyOf(d) !== '') return true;
    warn(`${collection}: document "${String((d as { _id?: unknown })._id)}" dropped — it has no usable key`);
    return false;
  });
  return kept.sort((a, b) => byOrder(a, b, String(keyOf(a)), String(keyOf(b))));
}

function sortEntries(docs: JiraEntryDoc[], collection: string, warn: Warn = warnNow): JiraEntryDoc[] {
  return usable(docs, collection, (d) => d._id, warn);
}

function mintUnique(kind: 'b' | 'q' | 's', taken: Set<string>): string {
  let id = mintJiraId(kind);
  while (taken.has(id)) id = mintJiraId(kind);
  taken.add(id);
  return id;
}
