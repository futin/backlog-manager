import { Schema } from 'mongoose';

export const JIRA_LINK_MODEL = 'JiraLinkDoc';
export const JIRA_LINK_PAIR_MODEL = 'JiraLinkPair';

/** The two pair lists the file kept side by side; each has its own cap and its own `seq` order. */
export type JiraPairKind = 'suppressed' | 'neverLink';

/**
 * A link document: today's `JiraLink`, field for field, with timestamps as the ISO strings the file held. `strict: false` because the document is whatever
 * `readLink` produced and the validator, not this schema, decides what is usable — a document edited by hand into something invalid is skipped on load with
 * one warning rather than failing the whole read. Only the identity is declared: (key, sessionId) is unique, which is what makes the write-through's
 * `replaceOne(..., { upsert: true })` idempotent.
 */
export const jiraLinkSchema = new Schema(
  { key: { type: String, required: true }, sessionId: { type: String, required: true } },
  { collection: 'jiraLinks', strict: false, versionKey: false, minimize: false }
);
jiraLinkSchema.index({ key: 1, sessionId: 1 }, { unique: true });
jiraLinkSchema.index({ sessionId: 1 });
jiraLinkSchema.index({ key: 1, startedAt: -1 });

export interface JiraLinkPairDoc {
  kind: JiraPairKind;
  key: string;
  sessionId: string;
  /** A pair has no timestamp: its age is its position. `seq` is that position — the array index at import, max + 1 for each new pair — and the load sorts on it. */
  seq: number;
}

export const jiraLinkPairSchema = new Schema<JiraLinkPairDoc>(
  {
    kind: { type: String, enum: ['suppressed', 'neverLink'], required: true },
    key: { type: String, required: true },
    sessionId: { type: String, required: true },
    seq: { type: Number, required: true }
  },
  { collection: 'jiraLinkPairs', versionKey: false }
);
jiraLinkPairSchema.index({ kind: 1, key: 1, sessionId: 1 }, { unique: true });
jiraLinkPairSchema.index({ kind: 1, seq: 1 });
