import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';

import { asUnavailable } from '../database/database-unavailable.error';
import { MigrationService } from '../database/migration.service';
import type { StoreName } from '../database/store-importer';
import { SettingsConflictError } from './settings-conflict.error';
import { SETTINGS_MODEL } from './settings.schema';
import type { SettingsDoc, SettingsId } from './settings.schema';

/**
 * Which store's import gate guards each document. Almost the identity; `jira-extra` (the keys of the imported Jira file the typed Jira store does not own) is written by
 * the Jira store's import, so it is ready exactly when `jira` is.
 */
const STORE_OF: Record<SettingsId, StoreName> = {
  timezone: 'timezone',
  'table-columns': 'table-columns',
  dashboards: 'dashboards',
  watchdog: 'watchdog',
  'gitlab-sync': 'gitlab-sync',
  'jira-extra': 'jira'
};

/** True for the duplicate-key error two concurrent first writes of one document produce — the loser lost a compare-and-set, nothing more. */
function isDuplicateKey(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
}

/**
 * The `settings` collection: one document per store, read whole and changed by compare-and-set. There is no lock and no transaction — two sessions saving
 * different keys of one document (dashboards, say) is exactly the case this exists for, and a lost race is re-applied against the winner's value rather than
 * overwriting it.
 *
 * `update` reads, applies the caller's function to the raw value, and writes conditional on the `rev` it read. A lost race re-reads and re-applies ONCE; a
 * second loss throws `SettingsConflictError` (409) and the document is left as the competing writer left it. Every call is gated on the store's import
 * (`assertReady`), so a store whose file was refused never answers from, or writes into, a half-imported document.
 */
@Injectable()
export class SettingsRepository {
  constructor(
    @InjectModel(SETTINGS_MODEL) readonly model: Model<SettingsDoc>,
    private readonly migration: MigrationService
  ) {}

  /** The document's raw value and revision, or `null` when no document exists (nothing imported, nothing written yet). */
  async get(id: SettingsId): Promise<{ value: unknown; rev: number } | null> {
    this.migration.assertReady(STORE_OF[id]);
    const doc = await asUnavailable(() => this.model.findById(id).lean<SettingsDoc>().exec());
    return doc ? { value: doc.value, rev: doc.rev } : null;
  }

  /**
   * Replaces the document's value with `apply(current raw value)` and returns what `apply` returned. `apply` runs again on a retry, so it must be a pure
   * function of its argument. With no document yet it is called with `undefined` and the document is created at `rev: 1`.
   */
  async update<T>(id: SettingsId, apply: (raw: unknown) => T): Promise<T> {
    this.migration.assertReady(STORE_OF[id]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await asUnavailable(() => this.model.findById(id).lean<SettingsDoc>().exec());
      const next = apply(current?.value);
      if (await asUnavailable(() => this.write(id, current, next))) return next;
    }
    throw new SettingsConflictError();
  }

  /** One conditional write; false when the document moved on (or, for a first write, appeared) since it was read. */
  private async write(id: SettingsId, current: SettingsDoc | null, value: unknown): Promise<boolean> {
    if (!current) {
      try {
        await this.model.create({ _id: id, value, rev: 1 });
        return true;
      } catch (err) {
        if (isDuplicateKey(err)) return false;
        throw err;
      }
    }
    const won = await this.model.findOneAndUpdate({ _id: id, rev: current.rev }, { $set: { value, rev: current.rev + 1 } }).exec();
    return won !== null;
  }
}
