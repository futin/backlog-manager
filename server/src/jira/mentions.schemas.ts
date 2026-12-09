import { Schema } from 'mongoose';

export const JIRA_MENTION_DISMISSAL_MODEL = 'JiraMentionDismissal';
export const JIRA_MENTION_DRAFT_MODEL = 'JiraMentionDraft';
export const JIRA_MENTION_MARK_MODEL = 'JiraMentionMark';

/**
 * One reply mark per ticket: what the poller keeps in its `answeredAt` and `uncertain` maps, as one document keyed by the issue. Either field may be absent (a
 * ticket can hold only one of them); a document with neither is never written — the key is removed instead. `uncertainSince` is the epoch-ms start of a reply
 * POST Jira did not confirm, `answeredAt` Jira's own `created` of a reply that landed, as the ISO string the map holds.
 */
export interface JiraMentionMarkDoc {
  key: string;
  answeredAt?: string;
  /** Epoch ms, as the poller holds it in memory (ruling R17): the ISO-timestamp rule covers data imported from files, and marks were never in a file. */
  uncertainSince?: number;
}

/**
 * All three schemas are `strict: false` with only the identity declared, as the link store's are: the validators in `mentions-file.ts` (and `readMark`) decide
 * what is usable, so a document edited by hand into something invalid is skipped on load with one warning rather than failing the whole read. The unique
 * identity is what makes every write an idempotent `replaceOne(..., { upsert: true })`.
 */
export const jiraMentionDismissalSchema = new Schema(
  { commentId: { type: String, required: true } },
  { collection: 'jiraMentionDismissals', strict: false, versionKey: false }
);
jiraMentionDismissalSchema.index({ commentId: 1 }, { unique: true });
jiraMentionDismissalSchema.index({ key: 1 });

export const jiraMentionDraftSchema = new Schema({ key: { type: String, required: true } }, { collection: 'jiraMentionDrafts', strict: false, versionKey: false });
jiraMentionDraftSchema.index({ key: 1 }, { unique: true });

export const jiraMentionMarkSchema = new Schema({ key: { type: String, required: true } }, { collection: 'jiraMentionMarks', strict: false, versionKey: false });
jiraMentionMarkSchema.index({ key: 1 }, { unique: true });
