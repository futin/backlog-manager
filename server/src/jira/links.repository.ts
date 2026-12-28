import { Injectable } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { ClientSession, Connection, Model } from 'mongoose';

import { asUnavailable } from '../database/database-unavailable.error';
import { MigrationService } from '../database/migration.service';
import { recordUnplaced } from '../database/migration.schemas';
import { withOperationLimit } from '../database/mongo-url.util';
import type { JiraLink } from '../../../shared/types';
import { JIRA_LINK_MODEL, JIRA_LINK_PAIR_MODEL } from './jira-links.schemas';
import type { JiraLinkPairDoc, JiraPairKind } from './jira-links.schemas';
import { jiraLinksFile, parseLinksFile, placeLinksFile, readLink, readPair } from './links.store';
import type { ParsedLinksFile } from './links.store';

/** A pair in memory: the key, the session and the position the load sorts on (see `JiraLinkPairDoc.seq`). */
export interface SeqPair {
  key: string;
  sessionId: string;
  seq: number;
}

/** What a load from Mongo hands `JiraLiveService`: every valid link, and each kind's pairs in `seq` order. */
export interface LoadedLinks {
  links: JiraLink[];
  suppressed: SeqPair[];
  neverLink: SeqPair[];
}

/**
 * The service's hooks into the import: fill memory from a load (step 5), empty it (`resetStore` in tests), and re-send the whole of it when the store's record
 * vanished under a running server (`MigrationService.resendLost`).
 */
export interface LinksMemory {
  fill(state: LoadedLinks): void;
  clear(): void;
  resync(timeoutMS?: number): Promise<void>;
}

/** One (key, session) as a single string: the write-through's key and the id `removeLinks` takes back apart. */
export const linkId = (key: string, sessionId: string): string => `${key}\u0000${sessionId}`;

/**
 * The link store's two collections, `jiraLinks` and `jiraLinkPairs`, instead of `settings/jira-links.json`. The file is only the first-boot import source, and a
 * bad one imports nothing and is recorded `bad` (the store starts empty — it is machine-written history, see `links.store.ts`).
 *
 * Unlike the tier-2 repositories this one keeps no read of its own: the link store is tier 1, held in memory by `JiraLiveService` and loaded once, at the
 * import's step 5, through `LinksMemory`. What the service writes back goes through `upsert*` / `remove*`, handed to its `WriteThrough`s. Both are IDEMPOTENT by
 * key — a failed batch is re-sent whole, and the write-through's sentinel can send one twice — so an upsert is a `replaceOne({ unique key }, doc, { upsert })`
 * and a remove a `deleteMany` by key; never an `insertMany`. Errors are NOT mapped to `DatabaseUnavailableError` here: the driver's own message is what
 * `saveError` shows. Only the load is (it gates the store's readiness).
 */
@Injectable()
export class JiraLinksRepository implements OnModuleInit {
  private memory: LinksMemory | undefined;

  constructor(
    @InjectModel(JIRA_LINK_MODEL) private readonly links: Model<JiraLink>,
    @InjectModel(JIRA_LINK_PAIR_MODEL) private readonly pairs: Model<JiraLinkPairDoc>,
    @InjectConnection() private readonly connection: Connection,
    private readonly migration: MigrationService
  ) {}

  /** `JiraLiveService` calls this from its constructor, before any module init, so the first load always finds its memory. */
  bind(memory: LinksMemory): void {
    this.memory = memory;
  }

  onModuleInit(): void {
    this.migration.register({
      store: 'jira-links',
      file: () => jiraLinksFile(),
      badRule: 'empty',
      parse: parseLinksFile,
      write: (raw, session) => this.importFile(placeLinksFile(raw, jiraLinksFile()), session),
      load: async () => this.memory?.fill(await this.loadAll()),
      resync: async (timeoutMS) => this.memory?.resync(timeoutMS),
      clearMemory: () => this.memory?.clear(),
      models: () => [this.links, this.pairs]
    });
  }

  /** Every document that passes its validator, per-entry like the file did: a bad one is skipped with one warning and the rest load. */
  async loadAll(): Promise<LoadedLinks> {
    const [linkDocs, pairDocs] = await asUnavailable(async () => [await this.links.find().lean(), await this.pairs.find().lean()] as const);
    const links: JiraLink[] = [];
    for (const doc of linkDocs) {
      const link = readLink(doc, `jiraLinks ${String((doc as { _id?: unknown })._id)}`);
      if (link !== null) links.push(link);
    }
    const pairsOf = (kind: JiraPairKind): SeqPair[] => {
      const out: SeqPair[] = [];
      for (const doc of pairDocs) {
        if (doc.kind !== kind) continue;
        const pair = readPair(doc);
        if (pair === null || typeof doc.seq !== 'number' || !Number.isFinite(doc.seq)) {
          console.warn(`jiraLinkPairs ${String((doc as { _id?: unknown })._id)} is not a usable ${kind} pair — skipped, the rest load`);
          continue;
        }
        out.push({ ...pair, seq: doc.seq });
      }
      // Ties cannot happen for documents this code wrote; the key and session make the order total for hand-made ones.
      return out.sort((a, b) => a.seq - b.seq || linkId(a.key, a.sessionId).localeCompare(linkId(b.key, b.sessionId)));
    };
    return { links, suppressed: pairsOf('suppressed'), neverLink: pairsOf('neverLink') };
  }

  /** `timeoutMS`, here and in `upsertPairs`: a resend's own limit (`StoreImporter.resync`); a live write leaves it out and keeps the connection's. */
  async upsertLinks(items: JiraLink[], timeoutMS?: number): Promise<void> {
    if (items.length === 0) return;
    await this.links.bulkWrite(
      items.map((l) => ({ replaceOne: { filter: { key: l.key, sessionId: l.sessionId }, replacement: l, upsert: true } })),
      withOperationLimit({ ordered: false }, timeoutMS)
    );
  }

  /** `ids` are `linkId`s. */
  async removeLinks(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.links.deleteMany({ $or: ids.map(splitId) });
  }

  async upsertPairs(kind: JiraPairKind, items: SeqPair[], timeoutMS?: number): Promise<void> {
    if (items.length === 0) return;
    await this.pairs.bulkWrite(
      items.map((p) => ({ replaceOne: { filter: { kind, key: p.key, sessionId: p.sessionId }, replacement: { kind, ...p }, upsert: true } })),
      withOperationLimit({ ordered: false }, timeoutMS)
    );
  }

  async removePairs(kind: JiraPairKind, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.pairs.deleteMany({ kind, $or: ids.map(splitId) });
  }

  /** One document per call, not a `bulkWrite`: each write then has the connection's own limit (`MONGO_CONNECT_OPTIONS`), however long the file is. */
  private async importFile(raw: ParsedLinksFile, session: ClientSession): Promise<{ imported: number; unplaced: number }> {
    const opts = { upsert: true, session };
    for (const l of raw.links) await this.links.replaceOne({ key: l.key, sessionId: l.sessionId }, l, opts);
    let imported = raw.links.length;
    for (const kind of ['suppressed', 'neverLink'] as const) {
      // `seq` is the file's array index: the order the lists' "oldest out" cap has always worked on.
      for (const [seq, p] of raw[kind].entries()) await this.pairs.replaceOne({ kind, key: p.key, sessionId: p.sessionId }, { kind, ...p, seq }, opts);
      imported += raw[kind].length;
    }
    return { imported, unplaced: await recordUnplaced(this.connection, 'jira-links', raw.unplaced, session) };
  }
}

function splitId(id: string): { key: string; sessionId: string } {
  const at = id.indexOf('\u0000');
  return { key: id.slice(0, at), sessionId: id.slice(at + 1) };
}
