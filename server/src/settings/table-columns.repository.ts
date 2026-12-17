import { Injectable } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';

import { MigrationService } from '../database/migration.service';
import { parseJsonObject, settingsImporter } from './settings-importer';
import { SettingsRepository } from './settings.repository';
import { tableColumnsFile } from './timezone-config.util';
import type { ColumnWidths, TableColumnsValue, TableId } from '../../../shared/table-columns';

/**
 * The board tables' saved column widths (`.claude/DESIGN.md` §8.12, `docs/subsystems/api.md`): the `table-columns` settings document, `{ [tableId]: { [column]:
 * px } }`, shared by every device like the time zone. The document is stored as the route validated it and returned as stored; the client's `readEntry` repairs
 * whatever a hand-edited value got wrong, so this side never second-guesses it beyond "is it an object".
 *
 * Both methods throw `DatabaseUnavailableError` while Mongo or the import is not ready. The GET route degrades that to `{}` (a decoration); the POST fails closed.
 */
@Injectable()
export class TableColumnsRepository implements OnModuleInit {
  constructor(
    private readonly settings: SettingsRepository,
    private readonly migration: MigrationService
  ) {}

  onModuleInit(): void {
    this.migration.register(
      settingsImporter({
        store: 'table-columns',
        id: 'table-columns',
        file: () => tableColumnsFile(),
        badRule: 'empty',
        parse: parseJsonObject,
        model: this.settings.model
      })
    );
  }

  /** Every saved table, or `{}` for a missing document and for any stored value that is not an object. */
  async read(): Promise<TableColumnsValue> {
    const doc = await this.settings.get('table-columns');
    return asTableColumnsValue(doc?.value);
  }

  /**
   * Sets or (`null`) removes one table's entry and returns the whole value written. The merge is inside `apply`, so a lost compare-and-set race re-applies it to
   * the winner's document instead of overwriting the other table's save.
   */
  async writeTable(tableId: TableId, widths: ColumnWidths | null): Promise<TableColumnsValue> {
    return this.settings.update('table-columns', (raw) => {
      const next = { ...asTableColumnsValue(raw) };
      if (widths === null) delete next[tableId];
      else next[tableId] = widths;
      return next;
    });
  }
}

function asTableColumnsValue(raw: unknown): TableColumnsValue {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as TableColumnsValue) : {};
}
