import { Injectable } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Connection, Model } from 'mongoose';

import { asUnavailable } from '../database/database-unavailable.error';
import { MigrationService } from '../database/migration.service';
import { recordUnplaced } from '../database/migration.schemas';
import { withOperationLimit } from '../database/mongo-url.util';
import { jiraMentionsFile, parseMentionsFile, placeMentionsFile, readDraft, readEntry } from './mentions-file';
import type { JiraDismissal, JiraDraftEntry, MentionsMemory, PlacedMentions } from './mentions-file';
import { JIRA_MENTION_DISMISSAL_MODEL, JIRA_MENTION_DRAFT_MODEL, JIRA_MENTION_MARK_MODEL } from './mentions.schemas';
import type { JiraMentionMarkDoc } from './mentions.schemas';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One mark as a document holds it, or `null` when it names no ticket or carries neither mark. A mark of the wrong type costs only itself. */
export function readMark(raw: unknown): JiraMentionMarkDoc | null {
  if (!isRecord(raw) || typeof raw.key !== 'string' || raw.key === '') return null;
  const out: JiraMentionMarkDoc = { key: raw.key };
  if (typeof raw.answeredAt === 'string' && Number.isFinite(Date.parse(raw.answeredAt))) out.answeredAt = raw.answeredAt;
  if (typeof raw.uncertainSince === 'number' && Number.isFinite(raw.uncertainSince)) out.uncertainSince = raw.uncertainSince;
  return out.answeredAt === undefined && out.uncertainSince === undefined ? null : out;
}

/** The poller's hooks into the import: fill its mark maps from a load, empty them, and re-send them whole after a lost volume (`resync`). */
export interface MarksMemory {
  fill(marks: JiraMentionMarkDoc[]): void;
  clear(): void;
  resync(timeoutMS?: number): Promise<void>;
}

/**
 * The mentions store's three collections — `jiraMentionDismissals`, `jiraMentionDrafts` and `jiraMentionMarks` — instead of `settings/jira-mentions.json`, ONE
 * import under the store name `jira-mentions`. A bad file imports nothing and is recorded `bad` (the store starts empty and ready: machine-written state).
 *
 * The dismissals and drafts are held in memory by `JiraMentionsStore` and written BEFORE its swap (`writeDismissals`, `writeDrafts`), so those errors
 * propagate: the store turns them into the 503. The marks are the poller's, written through a `WriteThrough` (`upsertMarks`, `removeMarks`). Every write is
 * IDEMPOTENT by its unique key — a failed batch is re-sent whole — so an upsert is a `replaceOne({ key }, doc, { upsert })` and a remove a `deleteMany` or
 * `deleteOne` by key, never an `insertMany`. The load is the one read, and it alone is mapped to `DatabaseUnavailableError`, because it gates the readiness.
 */
@Injectable()
export class JiraMentionsRepository implements OnModuleInit {
  private memory: MentionsMemory | undefined;
  private marks: MarksMemory | undefined;

  constructor(
    @InjectModel(JIRA_MENTION_DISMISSAL_MODEL) private readonly dismissals: Model<JiraDismissal>,
    @InjectModel(JIRA_MENTION_DRAFT_MODEL) private readonly drafts: Model<JiraDraftEntry>,
    @InjectModel(JIRA_MENTION_MARK_MODEL) private readonly markDocs: Model<JiraMentionMarkDoc>,
    @InjectConnection() private readonly connection: Connection,
    private readonly migration: MigrationService
  ) {}

  /** `JiraMentionsStore` calls this from its constructor, before any module init, so the first load always finds its memory. */
  bind(memory: MentionsMemory): void {
    this.memory = memory;
  }

  /** `JiraPollerService` calls this from its constructor, for the same reason. */
  bindMarks(marks: MarksMemory): void {
    this.marks = marks;
  }

  onModuleInit(): void {
    this.migration.register({
      store: 'jira-mentions',
      file: () => jiraMentionsFile(),
      badRule: 'empty',
      parse: parseMentionsFile,
      write: (raw, session) => this.importFile(placeMentionsFile(raw, jiraMentionsFile()), session),
      load: async () => {
        const loaded = await this.loadAll();
        this.memory?.fill(loaded.dismissed, loaded.drafts);
        this.marks?.fill(loaded.marks);
      },
      resync: (timeoutMS) => this.resync(timeoutMS),
      clearMemory: () => {
        this.memory?.clear();
        this.marks?.clear();
      },
      models: () => [this.dismissals, this.drafts, this.markDocs]
    });
  }

  /**
   * The store's record vanished under a running server (`MigrationService.resendLost`): re-sends the dismissals and drafts memory holds, and the poller's
   * marks, resolving once all of it landed and rejecting when any part did not — the repair records the store only after this resolves. `timeoutMS` reaches each
   * of the three writes, whose methods below take it for this caller alone: a live write leaves it out and keeps the connection's limit.
   */
  async resync(timeoutMS?: number): Promise<void> {
    await Promise.all([this.memory?.resync(timeoutMS), this.marks?.resync(timeoutMS)]);
  }

  /** Every document that passes its validator, per-entry like the file did: a bad one is skipped with one warning and the rest load. */
  async loadAll(): Promise<{ dismissed: JiraDismissal[]; drafts: JiraDraftEntry[]; marks: JiraMentionMarkDoc[] }> {
    const [d, dr, m] = await asUnavailable(
      async () => [await this.dismissals.find().lean(), await this.drafts.find().lean(), await this.markDocs.find().lean()] as const
    );
    const dismissed = d.flatMap((doc, i) => readEntry(doc, 'jiraMentionDismissals', i) ?? []);
    const drafts = dr.flatMap((doc, i) => readDraft(doc, 'jiraMentionDrafts', i) ?? []);
    const marks = m.flatMap((doc) => {
      const mark = readMark(doc);
      if (mark === null) console.warn(`jiraMentionMarks ${String((doc as { _id?: unknown })._id)} is not a usable mark — skipped, the rest load`);
      return mark ?? [];
    });
    return { dismissed, drafts, marks };
  }

  /**
   * One ordered call: the upserts, then the removes — a failure between them leaves an extra document for memory to drop, never a missing one. `removeKeys`
   * deletes every document of a ticket, whatever its id: a Restore's, because Mongo can hold a dismissal memory never did (a dismiss whose write committed
   * but answered 503 — the store's header allows it), and removing only the ids memory knew would leave that one to hide the mention again after a restart.
   */
  async writeDismissals(upserts: JiraDismissal[], removeIds: string[], removeKeys: string[] = [], timeoutMS?: number): Promise<void> {
    if (upserts.length === 0 && removeIds.length === 0 && removeKeys.length === 0) return;
    await this.dismissals.bulkWrite(
      [
        ...upserts.map((d) => ({ replaceOne: { filter: { commentId: d.commentId }, replacement: d, upsert: true } })),
        ...removeIds.map((commentId) => ({ deleteOne: { filter: { commentId } } })),
        ...removeKeys.map((key) => ({ deleteMany: { filter: { key } } }))
      ],
      withOperationLimit({}, timeoutMS)
    );
  }

  async writeDrafts(upserts: JiraDraftEntry[], removeKeys: string[], timeoutMS?: number): Promise<void> {
    if (upserts.length === 0 && removeKeys.length === 0) return;
    await this.drafts.bulkWrite(
      [
        ...upserts.map((d) => ({ replaceOne: { filter: { key: d.key }, replacement: d, upsert: true } })),
        ...removeKeys.map((key) => ({ deleteOne: { filter: { key } } }))
      ],
      withOperationLimit({}, timeoutMS)
    );
  }

  async upsertMarks(items: JiraMentionMarkDoc[], timeoutMS?: number): Promise<void> {
    if (items.length === 0) return;
    await this.markDocs.bulkWrite(
      items.map((m) => ({ replaceOne: { filter: { key: m.key }, replacement: m, upsert: true } })),
      withOperationLimit({ ordered: false }, timeoutMS)
    );
  }

  async removeMarks(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.markDocs.deleteMany({ key: { $in: keys } });
  }

  /**
   * The marks were memory only in the file, so the import has none to carry: dismissals and drafts, and a record of every entry it could not place.
   * One document per call, not a `bulkWrite`: each write then has the connection's own limit (`MONGO_CONNECT_OPTIONS`), however long the file is.
   */
  private async importFile(placed: PlacedMentions, session: ClientSession): Promise<{ imported: number; unplaced: number }> {
    const opts = { upsert: true, session };
    for (const d of placed.dismissed) await this.dismissals.replaceOne({ commentId: d.commentId }, d, opts);
    for (const d of placed.drafts) await this.drafts.replaceOne({ key: d.key }, d, opts);
    return {
      imported: placed.dismissed.length + placed.drafts.length,
      unplaced: await recordUnplaced(this.connection, 'jira-mentions', placed.unplaced, session)
    };
  }
}
