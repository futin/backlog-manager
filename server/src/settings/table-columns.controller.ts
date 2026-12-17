import { Body, Controller, Get, HttpCode, HttpException, Post, UseGuards } from '@nestjs/common';

import { DatabaseUnavailableError } from '../database/database-unavailable.error';
import { SameOriginPostGuard } from '../origin.guard';
import { TableColumnsRepository } from './table-columns.repository';
import { parseTableColumnsBody } from '../../../shared/table-columns';
import type { TableColumnsValue } from '../../../shared/table-columns';

/**
 * `GET` and `POST /api/settings/table-columns` — the resizable columns of the board's tables, kept on the API host so every device draws the same widths.
 *
 * The GET only decorates a display, so a failed read answers `{}` (every table keeps its default widths) rather than an error — `.claude/rules/database.md`'s
 * DECORATION rule. The POST is a write and fails closed: every error propagates, a database outage as the global 503.
 */
@Controller('api/settings')
export class TableColumnsController {
  constructor(private readonly tables: TableColumnsRepository) {}

  /** Set after a non-database failure was logged, cleared by the next good read — so a persistent fault logs once, not on every page load. */
  private readFailureLogged = false;

  @Get('table-columns')
  async get(): Promise<TableColumnsValue> {
    try {
      const value = await this.tables.read();
      this.readFailureLogged = false;
      return value;
    } catch (err) {
      if (!(err instanceof DatabaseUnavailableError) && !this.readFailureLogged) {
        this.readFailureLogged = true;
        console.warn(`table column widths could not be read, every table uses its default widths: ${err instanceof Error ? err.message : String(err)}`);
      }
      return {};
    }
  }

  /** Guarded like every other POST on this server. `@HttpCode(200)` because it redraws an existing setting; the answer is the whole stored value. */
  @UseGuards(SameOriginPostGuard)
  @Post('table-columns')
  @HttpCode(200)
  async set(@Body() body: unknown): Promise<TableColumnsValue> {
    const parsed = parseTableColumnsBody(body);
    if (!parsed.ok) throw new HttpException({ error: 'invalid table columns' }, 400);
    return this.tables.writeTable(parsed.tableId, parsed.widths);
  }
}
