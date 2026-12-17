import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../server/src/app.module';
import { MigrationService } from '../../server/src/database/migration.service';
import { REGISTRY_FILE } from '../../server/src/registry/registry.service';
import { TableColumnsRepository } from '../../server/src/settings/table-columns.repository';
import { TABLE_COLUMNS } from '../../shared/table-columns';
import type { ColumnWidths, TableId } from '../../shared/table-columns';
import { listenLoopback } from '../helpers/app';
import { resetStore, seedStore, withMongoDown } from '../helpers/mongo';
import { makeRegistry } from '../helpers/store';

/**
 * `GET` and `POST /api/settings/table-columns` over the real `AppModule` and the test Mongo: a whole-table save merges into the stored value without losing the
 * other tables, a bad body is a 400 that writes nothing, the POST is guarded like every other one, and Mongo down is a silent `{}` for the GET (a decoration)
 * and a 503 for the POST (a write).
 */
function widthsFor(tableId: TableId, width: number): ColumnWidths {
  return Object.fromEntries(TABLE_COLUMNS[tableId].map((tableColumn) => [tableColumn.key, Math.max(width, tableColumn.floor)]));
}

describe('/api/settings/table-columns', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(REGISTRY_FILE).useValue(makeRegistry([])).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await listenLoopback(app);
    await app.get(MigrationService).whenReady('table-columns');
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => resetStore(app, 'table-columns'));
  afterEach(() => jest.restoreAllMocks());

  const get = () => request(app.getHttpServer()).get('/api/settings/table-columns');
  const post = (body: unknown) =>
    request(app.getHttpServer()).post('/api/settings/table-columns').set('content-type', 'application/json').send(JSON.stringify(body));

  it('answers {} with nothing stored', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({});
  });

  it('stores a table and the next GET agrees', async () => {
    const widths = widthsFor('runs-watchdog', 150);
    const res = await post({ tableId: 'runs-watchdog', widths });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ 'runs-watchdog': widths });
    expect((await get()).body).toEqual({ 'runs-watchdog': widths });
  });

  it('two tables saved at once both land', async () => {
    const issues = widthsFor('jira-issues', 200);
    const watchdog = widthsFor('runs-watchdog', 150);
    const results = await Promise.all([post({ tableId: 'jira-issues', widths: issues }), post({ tableId: 'runs-watchdog', widths: watchdog })]);
    expect(results.map((res) => res.status)).toEqual([200, 200]);
    expect((await get()).body).toEqual({ 'jira-issues': issues, 'runs-watchdog': watchdog });
  });

  it('writeTable keeps the other tables already stored', async () => {
    const issues = widthsFor('jira-issues', 200);
    const watchdog = widthsFor('runs-watchdog', 150);
    await seedStore(app, 'table-columns', { 'jira-issues': issues });
    const written = await app.get(TableColumnsRepository).writeTable('runs-watchdog', watchdog);
    expect(written).toEqual({ 'jira-issues': issues, 'runs-watchdog': watchdog });
  });

  it('a null widths resets one table and keeps the others', async () => {
    const issues = widthsFor('jira-issues', 200);
    await post({ tableId: 'jira-issues', widths: issues });
    await post({ tableId: 'runs-watchdog', widths: widthsFor('runs-watchdog', 150) });
    const res = await post({ tableId: 'runs-watchdog', widths: null });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ 'jira-issues': issues });
    expect((await get()).body).toEqual({ 'jira-issues': issues });
  });

  it('refuses an invalid body with a 400 and leaves the stored value alone', async () => {
    const watchdog = widthsFor('runs-watchdog', 150);
    await post({ tableId: 'runs-watchdog', widths: watchdog });
    const missingKey = { ...watchdog };
    delete missingKey.time;
    const res = await post({ tableId: 'runs-watchdog', widths: missingKey });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid table columns' });
    expect((await get()).body).toEqual({ 'runs-watchdog': watchdog });
  });

  it('refuses a non-JSON content type', async () => {
    const res = await request(app.getHttpServer()).post('/api/settings/table-columns').set('content-type', 'text/plain').send('{}');
    expect(res.status).toBe(403);
  });

  it('refuses a foreign origin', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/settings/table-columns')
      .set('content-type', 'application/json')
      .set('origin', 'http://evil.example')
      .send(JSON.stringify({ tableId: 'runs-watchdog', widths: null }));
    expect(res.status).toBe(403);
  });

  it('answers {} for a stored value that is not an object', async () => {
    await seedStore(app, 'table-columns', 'garbage');
    expect((await get()).body).toEqual({});
  });

  it('Mongo down: GET answers {} silently, POST answers 503', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await withMongoDown(app, async () => {
      const read = await get();
      expect(read.status).toBe(200);
      expect(read.body).toEqual({});
      const write = await post({ tableId: 'runs-watchdog', widths: null });
      expect(write.status).toBe(503);
      expect(write.body).toEqual({ error: 'database unavailable' });
    });
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('a non-outage read failure answers {} and is logged once', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(app.get(TableColumnsRepository), 'read').mockRejectedValue(new Error('boom'));
    expect((await get()).body).toEqual({});
    expect((await get()).body).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
