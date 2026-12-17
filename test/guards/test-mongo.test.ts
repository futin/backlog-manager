import { resolve } from 'node:path';

/**
 * The jest run's Mongo is the memory replica set `global-setup.ts` starts, never the developer's compose database (`127.0.0.1:27018`) and never a developer's
 * exported `BM_MONGO_URL`. The import renames real settings files, so the eight file variables are pinned off the real `~/.backlog-manager` too. Behaviour
 * cannot catch the regression this guards (an `||=` that lets a shell value through is green on every machine that has none), so it asserts the environment
 * a suite actually sees.
 */
describe('the test Mongo and the settings files', () => {
  it('points BM_MONGO_URL at this run\'s memory replica set, not a real one', () => {
    const base = process.env.BM_TEST_MONGO_BASE;
    expect(base).toBeTruthy();
    expect(process.env.BM_MONGO_URL).toBeTruthy();
    expect(process.env.BM_MONGO_URL).not.toContain(':27018');
    expect(process.env.BM_MONGO_URL!.startsWith(base!)).toBe(true);
  });

  it.each([
    'BM_JIRA_FILE',
    'BM_JIRA_LINKS_FILE',
    'BM_JIRA_MENTIONS_FILE',
    'BM_DASHBOARDS_FILE',
    'BM_TIMEZONE_FILE',
    'BM_TABLE_COLUMNS_FILE',
    'BM_TRACKER_SYNC_FILE',
    'BM_GITLAB_SYNC_FILE',
    'BM_WATCHDOG_FILE'
  ])('%s is set and sits outside the developer\'s real ~/.backlog-manager', (name) => {
    const value = process.env[name];
    expect(value).toBeTruthy();
    // The home `global-setup.ts` captured — a suite may have changed HOME since, and the real one is what must stay untouched.
    const realHome = process.env.BM_TEST_REAL_HOME;
    expect(realHome).toBeTruthy();
    expect(resolve(value!).startsWith(resolve(realHome!, '.backlog-manager'))).toBe(false);
  });
});
