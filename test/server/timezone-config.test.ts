import { canonicalTimeZone, tableColumnsFile, timeZoneFile } from '../../server/src/settings/timezone-config.util';

/**
 * The time zone setting's two pure pieces (#241): the id check and the import file's path. What the store does with them — read, write, import, outage — is
 * `timezone.controller.test.ts`, on a real Mongo.
 */
describe('timezone-config.util', () => {
  it('canonicalises case and aliases', () => {
    expect(canonicalTimeZone('europe/belgrade')).toBe('Europe/Belgrade');
    expect(canonicalTimeZone('etc/utc')).toBe('UTC');
    expect(canonicalTimeZone('UTC')).toBe('UTC');
  });

  it.each([['Mars/Olympus'], [''], [42], [null], [undefined], [{}]])('%j names no zone', (value) => {
    expect(canonicalTimeZone(value)).toBeNull();
  });

  it('honours BM_TIMEZONE_FILE', () => {
    expect(timeZoneFile({ BM_TIMEZONE_FILE: '/x/tz.json' })).toBe('/x/tz.json');
    expect(timeZoneFile({})).toMatch(/\.backlog-manager\/settings\/timezone\.json$/);
  });

  it('honours BM_TABLE_COLUMNS_FILE', () => {
    expect(tableColumnsFile({ BM_TABLE_COLUMNS_FILE: '/x/y.json' })).toBe('/x/y.json');
    expect(tableColumnsFile({})).toMatch(/\.backlog-manager\/settings\/table-columns\.json$/);
  });
});
