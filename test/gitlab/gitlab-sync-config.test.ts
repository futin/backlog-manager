import { gitlabIntervalOf, gitlabSyncFile } from '../../server/src/gitlab/sync-config.util';

/**
 * The GitLab sync interval's pure pieces (#527): how a raw settings value reads, and the import file's path. The store itself — seed, write, outage, a bad
 * file — is `gitlab-routes.test.ts` on a real Mongo.
 */
describe('gitlabIntervalOf', () => {
  it.each([
    [{ interval: '5m' }, '5m'],
    [{ interval: 'off' }, 'off'],
    [{ interval: '15s', note: 'x' }, '15s']
  ])('%j reads as %s', (raw, expected) => {
    expect(gitlabIntervalOf(raw)).toBe(expected);
  });

  // A bare string is NOT the interval token, so a reader that accepted a top-level string as the value would answer `5m` and fail.
  it.each([undefined, null, [], '5m', {}, { interval: '2m' }, { interval: 15 }])('%j reads as the default, 1m', (raw) => {
    expect(gitlabIntervalOf(raw)).toBe('1m');
  });
});

describe('gitlabSyncFile', () => {
  it('is BM_GITLAB_SYNC_FILE when set, else the settings path under the home directory', () => {
    expect(gitlabSyncFile({ BM_GITLAB_SYNC_FILE: '/x/y.json' })).toBe('/x/y.json');
    expect(gitlabSyncFile({ BM_GITLAB_SYNC_FILE: '' })).toMatch(/\.backlog-manager\/settings\/gitlab-sync\.json$/);
  });
});
