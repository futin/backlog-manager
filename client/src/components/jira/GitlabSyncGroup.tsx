import { SettingsGroup, SettingsRow } from '../ui/SettingsRow';
import { Segmented } from '../ui/Segmented';
import { useGitlabContext } from '../../hooks/GitlabContext';
import { useAction } from '../../hooks/useAction';
import { updateGitlabSync } from '../../lib/settings-api';
import { SYNC_INTERVALS, isSyncInterval } from '../../../../shared/types';
import type { SyncInterval } from '../../../../shared/types';

/** The picker's options: the shared constant's keys, in its order — never a second list, the same derivation `GithubSyncGroup` makes. */
const INTERVAL_OPTIONS = (Object.keys(SYNC_INTERVALS) as SyncInterval[]).map((value) => ({ value, label: value }));

/**
 * Jira › Setup's `GitLab` card (.claude/DESIGN.md §8.6's settings card, applied; §8.9.3 for the page; #527) — how often this machine's GitLab poller sweeps,
 * the one setting GitLab has. It is `GithubSyncGroup`'s card with one row instead of one per repo, because the GitLab poller reads every mapped project in
 * ONE sweep: there is no per-repo cadence to pick, so the value is per machine (the `gitlab-sync` settings document, written by `POST /api/gitlab/sync` alone) and
 * the card carries the page's `this machine` scope. It sits on Jira › Setup rather than on a GitLab page because GitLab has none — the MRs it reads are drawn
 * on Jira tickets, and the repos it reads are the ones this page's Repositories card maps.
 *
 * **It renders nothing until there is something true to say.** No answer yet, GitLab `unconfigured` (no site or token in the environment, so no poller to
 * pace), or an answer with no `interval` — an API one release older than this client, the `withOlderApiDefaults` situation in `useGitlab.ts` — each draws no
 * card, rather than a pill holding a value the server never said. A wrong selected value would be worse than an absent card: it would read as the setting.
 *
 * The pill shows the server's answer, never the value clicked — `GithubSyncGroup`'s rule, for its reason: a save the server refused (a
 * `database unavailable` 503 that writes nothing) must leave the old value selected, and only the server knows which happened. A save it TOOK is such an
 * answer, so the interval goes into the held status at once (`confirmInterval`, #1025) and a refetch that then fails cannot leave the old one drawn. A refusal's
 * sentence replaces the row's hint until the next pick, and a request that never reached the server reads `could not save — <message>`. The pill is
 * disabled while a save and its refetch are out, so a second click cannot race the first one's answer.
 *
 * It owns no fetch of its own: the shell's `GitlabProvider` does, so this card, the Sources row and the ticket MR rows read one answer on one clock.
 */
export function GitlabSyncGroup() {
  const { data, refresh, confirmInterval } = useGitlabContext();
  // `useAction` (#822): its guard keeps two picks in one tick from posting twice, and `busy` holds the control until the status re-read lands too.
  const { busy, error, run } = useAction();

  if (data === null || data.status.state === 'unconfigured' || !isSyncInterval(data.status.interval)) return null;
  const current = data.status.interval;

  // The status is re-read whether the write landed or not, so the control shows what is stored; a refusal still reaches the hint, the re-read's own
  // failure never replaces it.
  const save = (interval: SyncInterval): void => {
    run(async () => {
      try {
        await updateGitlabSync(interval);
        confirmInterval?.(interval);
      } finally {
        await refresh().catch(() => undefined);
      }
    });
  };

  return (
    <SettingsGroup title="GitLab" scope="this machine">
      <SettingsRow name="Sync interval" hint={error ?? `${data.status.site ?? 'GitLab'} · every mapped repo, one sweep`}>
        <Segmented
          value={current}
          options={INTERVAL_OPTIONS}
          onChange={(interval) => {
            // With an error standing, the value drawn may not be the server's: a write that never answered may have landed. So picking the drawn value is then
            // a real request, not "no change" (`GithubSyncGroup`'s #884 rule).
            if (interval !== current || error !== null) save(interval);
          }}
          disabled={busy}
          label="Sync interval"
          skin="pill"
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
