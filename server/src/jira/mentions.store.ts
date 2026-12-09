import { Injectable } from '@nestjs/common';

import { DatabaseUnavailableError } from '../database/database-unavailable.error';
import { MigrationService } from '../database/migration.service';
import { JIRA_MENTIONS_WINDOW_DAYS } from '../../../shared/types';
import type { JiraMentionDraft } from '../../../shared/types';
import { PRUNE_GRACE_MS } from './mentions-file';
import type { JiraDismissal, JiraDraftEntry } from './mentions-file';
import { JiraMentionsRepository } from './mentions.repository';

// The format's names stay importable from here: the store is where callers have always found them.
export { JIRA_MENTIONS_VERSION, PRUNE_GRACE_MS, jiraMentionsFile } from './mentions-file';
export type { JiraDismissal, JiraDraftEntry } from './mentions-file';

/**
 * The mentions store (Jira › Mentions, spec Constraints "The mentions store is the server's own file"): which mention comments a person dismissed, and the
 * reply drafts held for them. Since the Mongo state store the documents live in `jiraMentionDismissals` and `jiraMentionDrafts` (`mentions.repository.ts`) and
 * `jira-mentions.json` is only the first-boot import's source: this module keeps the path, the version and the per-entry validators — `readEntry` and
 * `readDraft` are the one source of validity for an entry, used by the importer on the file and by the repository on every document it loads.
 *
 * **Memory is read, Mongo is written first.** The sync read API (`isDismissed`, `draftFor`, `dismissed`) answers from memory, loaded once at the import's
 * step 5, because the poller filters every payload through it. A write is the OPPOSITE of the link store's: the next list is built aside, the per-document
 * write is awaited, and memory is swapped only on success. A failed write throws `DatabaseUnavailableError` (a 503) with memory exactly as it was, so the
 * list never claims a dismissal Mongo does not hold — and a restart cannot bring back one the person never saw land. Until the store has loaded, memory is
 * empty and is NOT the truth: every write, and the routes that read it, refuse with the same 503.
 *
 * **A bad file imports nothing.** This is machine-written state whose loss costs a few re-appearing mentions, so a file that does not parse, or whose
 * `version` is not 1, is recorded `bad` (the migration's `empty` rule): the store starts empty and ready, and the file is left where it is — it can never be
 * imported later over newer data. An entry without a comment id, a valid key or two parseable instants costs only itself.
 *
 * **Prune on every write of its own list, never on load.** A dismissal exists to keep a comment out of the list, and the list only looks
 * `JIRA_MENTIONS_WINDOW_DAYS` back, so one whose COMMENT (`created`, not `dismissedAt`) is older than that can never matter again, relative to `Date.now()` at
 * that write — plus `PRUNE_GRACE_MS`, because "older than the window" is judged at two different instants. The cache's candidates were judged at CHECK time
 * and the route proves a dismissal against them; this prune runs at WRITE time. A mention whose `created` crosses `now - 30d` between the two would pass
 * the proof, be written, and be pruned by the very write that stored it: the route answers 200 while the ticket stays in `issues` until the next successful
 * check drops it as out of window — a Dismiss that looks ignored for up to a poll interval. A day's grace covers that many times over, and costs at most a
 * day's dismissals of extra documents — nothing the list can show, since applying a dismissal to a comment no cached ticket carries is a no-op. The pruned
 * documents are removed in the same write that stores the change.
 *
 * **Drafts are a second collection (plan ruling R5).** One `{ key, text, sessionId, at }` per ticket; a bad one (no valid key, no text or one past
 * `JIRA_REPLY_MAX_CHARS`, a session id that is not one, an `at` that does not parse) costs only itself. Drafts prune on their own writes by `at`, on the
 * dismissals' clock and with their grace, so a reply nobody posted does not outlive the mentions it answers. A dismiss no longer rewrites the drafts (it was
 * one file before), so each list is pruned by the writes that touch it.
 *
 * Validating ids and keys is the route's job; the store trusts its caller's shape.
 */

const pruneCutoff = (): number => Date.now() - JIRA_MENTIONS_WINDOW_DAYS * 86_400_000 - PRUNE_GRACE_MS;

@Injectable()
export class JiraMentionsStore {
  private list: JiraDismissal[] = [];
  private drafts: JiraDraftEntry[] = [];

  constructor(
    private readonly repo: JiraMentionsRepository,
    private readonly migration: MigrationService
  ) {
    // Built before any module init, so the repository's importer always finds these bound.
    this.repo.bind({
      fill: (dismissed, drafts) => {
        this.list = dismissed;
        this.drafts = drafts;
      },
      clear: () => {
        this.list = [];
        this.drafts = [];
      }
    });
  }

  /** Whether the store has loaded from Mongo. Until it has, memory is empty and is NOT the truth. */
  ready(): boolean {
    return this.migration.isReady('jira-mentions');
  }

  /** Throws `DatabaseUnavailableError` (a 503) while the store has not loaded. */
  assertReady(): void {
    this.migration.assertReady('jira-mentions');
  }

  dismissed(): readonly JiraDismissal[] {
    return this.list;
  }

  isDismissed(commentId: string): boolean {
    return this.list.some((d) => d.commentId === commentId);
  }

  /** Adds the entries, replacing any with the same comment id. Throws `DatabaseUnavailableError` when the write fails, memory unchanged. */
  async dismiss(entries: JiraDismissal[]): Promise<void> {
    const ids = new Set(entries.map((e) => e.commentId));
    await this.saveDismissals([...this.list.filter((d) => !ids.has(d.commentId)), ...entries]);
  }

  /** Drops every dismissal of the key and returns how many went; none means no write. Throws `DatabaseUnavailableError` when the write fails, memory unchanged. */
  async restore(key: string): Promise<number> {
    const next = this.list.filter((d) => d.key !== key);
    const dropped = this.list.length - next.length;
    if (dropped > 0) await this.saveDismissals(next);
    return dropped;
  }

  /** The ticket's waiting draft, or `null`. */
  draftFor(key: string): JiraMentionDraft | null {
    const d = this.drafts.find((e) => e.key === key);
    return d === undefined ? null : { text: d.text, at: d.at, sessionId: d.sessionId };
  }

  /** Stores the draft, replacing the ticket's earlier one. Throws `DatabaseUnavailableError` when the write fails, memory unchanged. */
  async setDraft(key: string, draft: JiraMentionDraft): Promise<void> {
    await this.saveDrafts([...this.drafts.filter((e) => e.key !== key), { key, text: draft.text, sessionId: draft.sessionId, at: draft.at }]);
  }

  /** Drops the ticket's draft; false (and no write) when there was none. Throws `DatabaseUnavailableError` when the write fails, memory unchanged. */
  async dropDraft(key: string): Promise<boolean> {
    if (!this.drafts.some((e) => e.key === key)) return false;
    await this.saveDrafts(this.drafts.filter((e) => e.key !== key));
    return true;
  }

  /**
   * Write-before-swap for the dismissals: prune, send the documents that changed (upserts, then the removes of everything memory no longer holds — replaced,
   * restored or pruned), and only then swap. Whatever the driver or a failing collection throws is the same 503, with the cause logged once.
   */
  private async saveDismissals(next: JiraDismissal[]): Promise<void> {
    this.assertReady();
    const cutoff = pruneCutoff();
    const kept = next.filter((d) => Date.parse(d.created) >= cutoff);
    const keptIds = new Set(kept.map((d) => d.commentId));
    const removeIds = this.list.map((d) => d.commentId).filter((id) => !keptIds.has(id));
    const current = new Map(this.list.map((d) => [d.commentId, JSON.stringify(d)]));
    const upserts = kept.filter((d) => current.get(d.commentId) !== JSON.stringify(d));
    await this.send(() => this.repo.writeDismissals(upserts, removeIds));
    this.list = kept;
  }

  private async saveDrafts(next: JiraDraftEntry[]): Promise<void> {
    this.assertReady();
    const cutoff = pruneCutoff();
    const kept = next.filter((d) => Date.parse(d.at) >= cutoff);
    const keptKeys = new Set(kept.map((d) => d.key));
    const removeKeys = this.drafts.map((d) => d.key).filter((k) => !keptKeys.has(k));
    const current = new Map(this.drafts.map((d) => [d.key, JSON.stringify(d)]));
    const upserts = kept.filter((d) => current.get(d.key) !== JSON.stringify(d));
    await this.send(() => this.repo.writeDrafts(upserts, removeKeys));
    this.drafts = kept;
  }

  private async send(write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (err) {
      console.warn(`jira mentions: could not save: ${err instanceof Error ? err.message : String(err)}`);
      throw err instanceof DatabaseUnavailableError ? err : new DatabaseUnavailableError();
    }
  }
}
