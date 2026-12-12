import { Schema } from 'mongoose';

export const JIRA_BOARD_MODEL = 'JiraBoard';
export const JIRA_REPO_MODEL = 'JiraRepo';
export const JIRA_REPO_DEFAULTS_MODEL = 'JiraRepoDefaults';
export const JIRA_SKILL_MODEL = 'JiraSkill';
export const JIRA_BUILTIN_MODELS_MODEL = 'JiraBuiltinModels';

/**
 * A board or skill document: the file's raw entry (minus `id`, which is `_id`) plus its position. `strict: false` because the file is hand-edited and an entry
 * may carry keys this code does not know — they must survive a write that touches only the keys it owns, exactly as the file's writers spread the raw entry.
 * The shape is NOT validated here: `readBoard` / `readSkill` stay the one source of validity, so a document edited into something invalid is skipped on read
 * with a warning instead of failing the whole list.
 */
export interface JiraEntryDoc {
  _id: string;
  /** Position in the list: the file's index at import, max + 1 for each new entry. Ties (two concurrent creates) break on `_id`, so the read is total. */
  order: number;
  [key: string]: unknown;
}

function entrySchema(collection: string): Schema<JiraEntryDoc> {
  return new Schema<JiraEntryDoc>(
    { _id: { type: String, required: true }, order: { type: Number, required: true } },
    { collection, strict: false, versionKey: false, minimize: false }
  );
}

export const jiraBoardSchema = entrySchema('jiraBoards');
export const jiraSkillSchema = entrySchema('jiraSkills');

/** One project's repo list. `paths` is whatever the file held (`Mixed`): `readRepos` decides what is usable, so a hand-edited non-array costs only its key. */
export interface JiraRepoDoc {
  project: string;
  paths: unknown;
  order: number;
}

export const jiraRepoSchema = new Schema<JiraRepoDoc>(
  { project: { type: String, required: true, unique: true }, paths: { type: Schema.Types.Mixed }, order: { type: Number, required: true } },
  { collection: 'jiraRepos', versionKey: false, minimize: false }
);

/** One path's defaults, the raw `{ base?, namePattern? }` — `readRepoDefaults` validates per value. */
export interface JiraRepoDefaultsDoc {
  path: string;
  value: unknown;
}

export const jiraRepoDefaultsSchema = new Schema<JiraRepoDefaultsDoc>(
  { path: { type: String, required: true, unique: true }, value: { type: Schema.Types.Mixed } },
  { collection: 'jiraRepoDefaults', versionKey: false, minimize: false }
);

/**
 * One built-in's model/effort pair, the raw `{ model?, effort? }` — `readBuiltinModels` validates per field. Its own collection, never rows of `jiraSkills`:
 * `readSkill` would refuse them on every read and `/skills/delete` could remove them.
 */
export interface JiraBuiltinModelsDoc {
  builtin: string;
  value: unknown;
}

export const jiraBuiltinModelsSchema = new Schema<JiraBuiltinModelsDoc>(
  { builtin: { type: String, required: true, unique: true }, value: { type: Schema.Types.Mixed } },
  { collection: 'jiraBuiltinModels', versionKey: false, minimize: false }
);
