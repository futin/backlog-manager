import { failOpenProject, freshOpenItem, itemRunBlock, surfaceWarnings, titleMatches, titleNeedle } from '../../client/src/lib/item-surface';
import type { BacklogItem, OrchestratorRunsPayload, ProjectSummary } from '../../shared/types';

/**
 * #739: the derivations Board and Archive each restated by hand, now one home each in `client/src/lib/item-surface.ts`. Pure functions, so no view is
 * mounted here; the Board and Archive suites (`test/board/board.test.tsx`, `test/items/archive.test.tsx`) cover the two views drawing them.
 */

const item = (projectPath: string, id: string, title = 'A title'): BacklogItem => ({ projectPath, id, title }) as BacklogItem;
const project = (over: Partial<ProjectSummary>): ProjectSummary => ({ name: 'p', path: '/p', missing: false, repo: null, interval: '15s', ...over }) as ProjectSummary;
const noRuns: OrchestratorRunsPayload['runs'] = [];
const starting = (path: string): OrchestratorRunsPayload['starting'] => [{ project: path }] as OrchestratorRunsPayload['starting'];

describe('freshOpenItem', () => {
  it('is null while nothing is open', () => {
    expect(freshOpenItem([item('/a', 'bug-1')], null)).toBeNull();
  });

  it('answers the payload copy, not the snapshot, when the payload still carries the item', () => {
    const snapshot = item('/a', 'bug-1', 'old title');
    const fresh = item('/a', 'bug-1', 'new title');
    expect(freshOpenItem([item('/b', 'bug-1'), fresh], snapshot)).toBe(fresh);
  });

  it('matches by project AND id, so the same id in another checkout is not the item', () => {
    const snapshot = item('/a', 'bug-1');
    expect(freshOpenItem([item('/b', 'bug-1')], snapshot)).toBe(snapshot);
  });

  it('keeps the snapshot once the payload no longer carries the item', () => {
    const snapshot = item('/a', 'bug-1');
    expect(freshOpenItem([], snapshot)).toBe(snapshot);
  });
});

describe('failOpenProject', () => {
  const registered = [project({ path: '/a' }), project({ path: '/b' })];

  it('keeps a stored project a registered path still matches', () => {
    expect(failOpenProject(registered, '/b', 'all')).toBe('/b');
  });

  it('fails open to the sentinel for a project unregistered since, and for the sentinel itself', () => {
    expect(failOpenProject(registered, '/gone', 'all')).toBe('all');
    expect(failOpenProject(registered, 'all', 'all')).toBe('all');
    expect(failOpenProject([], '/a', 'all')).toBe('all');
  });
});

describe('titleNeedle and titleMatches', () => {
  it('trims and lower-cases the query', () => {
    expect(titleNeedle('  Fix The Board ')).toBe('fix the board');
  });

  it('matches everything on an empty needle, a whitespace-only query included', () => {
    expect(titleMatches(item('/a', 'x', 'Anything'), titleNeedle(''))).toBe(true);
    expect(titleMatches(item('/a', 'x', 'Anything'), titleNeedle('   '))).toBe(true);
  });

  it('hits case-insensitively and misses what the title does not carry', () => {
    expect(titleMatches(item('/a', 'x', 'Crash on the Archive page'), titleNeedle('ARCHIVE'))).toBe(true);
    expect(titleMatches(item('/a', 'x', 'Crash on the Archive page'), titleNeedle('board'))).toBe(false);
  });
});

describe('surfaceWarnings', () => {
  it('lists every missing project first, then the index errors, in order', () => {
    const registered = [project({ name: 'one', path: '/one', missing: true }), project({ name: 'two', path: '/two' }), project({ name: 'three', path: '/three', missing: true })];
    expect(surfaceWarnings(registered, { errors: ['bad file: x.md', 'bad file: y.md'] })).toEqual([
      'unreachable: one — no backlog/ at /one',
      'unreachable: three — no backlog/ at /three',
      'bad file: x.md',
      'bad file: y.md'
    ]);
  });

  it('is empty with nothing missing and no index yet', () => {
    expect(surfaceWarnings([project({})], null)).toEqual([]);
  });
});

describe('itemRunBlock', () => {
  const syncOff = [project({ path: '/a', repo: 'o/r', interval: 'off' })];
  const queuedGroup = {
    project: '/a',
    items: [
      { id: 'bug-1', state: 'queued' as const },
      { id: 'bug-2', state: 'in-progress' as const }
    ]
  };

  /** Settings with one remote, `Pro`. */
  const byHost = (host: string | undefined): string | null => (host === 'pro-mac' ? 'Pro' : null);
  const queuedOn = (host: string, over: object = {}): BacklogItem => ({ ...item('/a', '#6'), queuedGroom: { session: 's', host, ...over } });

  it('says the run block over the sync-off one when both hold', () => {
    expect(itemRunBlock(item('/a', 'bug-1'), noRuns, starting('/a'), [queuedGroup], byHost, syncOff)).toBe('an orchestrator run is starting for this project');
  });

  it('says the groom group’s block after the run’s and before the sync-off one', () => {
    expect(itemRunBlock(item('/a', 'bug-1'), noRuns, [], [queuedGroup], byHost, syncOff)).toBe('bug-1 is queued in a groom of 2 items');
  });

  it('leaves an item the group already reached, and the same id in another project, alone', () => {
    expect(itemRunBlock(item('/a', 'bug-2'), noRuns, [], [queuedGroup], byHost, null)).toBeNull();
    expect(itemRunBlock(item('/b', 'bug-1'), noRuns, [], [queuedGroup], byHost, null)).toBeNull();
  });

  it('says the sync-off block alone', () => {
    expect(itemRunBlock(item('/a', 'bug-1'), noRuns, [], [], byHost, syncOff)).toBe('sync is off for o/r — turn it on in GitHub › Settings');
  });

  it('is null with neither, and with no project list yet', () => {
    expect(itemRunBlock(item('/a', 'bug-1'), noRuns, [], [], byHost, [project({ path: '/a' })])).toBeNull();
    expect(itemRunBlock(item('/a', 'bug-1'), noRuns, [], [], byHost, null)).toBeNull();
  });

  it('names the machine whose groom has the item queued, and says another session for a host Settings does not list', () => {
    expect(itemRunBlock(queuedOn('pro-mac'), noRuns, [], [], byHost, null)).toBe('#6 is queued in a groom on Pro');
    expect(itemRunBlock(queuedOn('other-mac'), noRuns, [], [], byHost, null)).toBe("#6 is queued in another session's groom");
  });

  it('leaves the queue of a session this server started to the groups', () => {
    expect(itemRunBlock(queuedOn('pro-mac', { dispatched: true }), noRuns, [], [], byHost, null)).toBeNull();
  });

  it('says another machine’s queue after the run’s and this board’s own group’s, and before the sync-off one', () => {
    const own = { project: '/a', items: [{ id: '#6', state: 'queued' as const }] };
    expect(itemRunBlock(queuedOn('pro-mac'), noRuns, starting('/a'), [own], byHost, syncOff)).toBe('an orchestrator run is starting for this project');
    expect(itemRunBlock(queuedOn('pro-mac'), noRuns, [], [own], byHost, syncOff)).toBe('#6 is queued in a groom of 1 item');
    expect(itemRunBlock(queuedOn('pro-mac'), noRuns, [], [], byHost, syncOff)).toBe('#6 is queued in a groom on Pro');
  });
});
