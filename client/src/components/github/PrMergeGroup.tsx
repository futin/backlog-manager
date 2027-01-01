import { usePrMergeSettings } from '../../hooks/usePrMergeSettings';
import { useFetched } from '../../hooks/useFetched';
import { fetchPrMergeRepos, sameRepo } from '../../lib/pr-merge';
import { repoShortName } from '../../lib/pr-layouts';
import { SettingsErrorRow, SettingsGroup, SettingsLoadRow, SettingsNotSaved, SettingsRow } from '../ui/SettingsRow';
import { Chip } from '../ui/Chip';
import { NumberField } from '../ui/NumberField';
import { Switch } from '../ui/Switch';
import { PR_MERGE_LIMIT, PR_MERGE_QUIET, PR_MERGE_STUCK } from '../../../../shared/types';

const LIMIT_OPTIONS = Array.from({ length: PR_MERGE_LIMIT.max - PR_MERGE_LIMIT.min + 1 }, (_, i) => PR_MERGE_LIMIT.min + i);

/**
 * GitHub › Settings' `PR merge rules` card (.claude/DESIGN.md §8.6's settings card). **Rules only**: what a run of `pr-merge` may do, whoever starts it.
 * Nothing on it starts a run, sets a schedule, or shows a log or a last run — a card that promised a schedule it does not set was the mistake to avoid, and
 * the first row's hint says so.
 *
 * While the switch is off only its row is drawn; the other values stay in the file and are shown again when it is turned on. With a settings file that cannot
 * be read the server answers the defaults and refuses every write, so the controls are disabled and the first hint names the file.
 *
 * The repos offered are the registered projects' GitHub repos. One already listed that no project registers any more stays drawn, pressed, because the run
 * goes on covering it until it is taken off. They are read only while the card is on: the server runs git once per project to find them.
 */
export function PrMergeGroup() {
  const { data, error, saveError, unsure, save } = usePrMergeSettings();
  const on = data?.config.enabled === true;
  const found = useFetched(on ? fetchPrMergeRepos : null, []);

  if (data === null) {
    return (
      <SettingsGroup title="PR merge rules" pill="this machine">
        <SettingsLoadRow failed={error !== null}>
          Could not reach the PR merge rules{error ? ` — ${error}` : ''}. This group will fill in once the API answers <code>GET /api/pr-merge</code> again.
        </SettingsLoadRow>
      </SettingsGroup>
    );
  }

  const { config } = data;
  const unreadable = config.source === 'unreadable';
  const registered = found.value?.repos ?? [];
  // The stored spelling need not be the one the server lists now: one repo is one chip.
  const holds = (list: string[], repo: string): boolean => list.some((r) => sameRepo(r, repo));
  const offered = [...registered, ...config.repos.filter((r) => !holds(registered, r))];
  const toggle = (repo: string): void => {
    const repos = holds(config.repos, repo) ? config.repos.filter((r) => !sameRepo(r, repo)) : [...config.repos, repo];
    void save({ repos });
  };

  return (
    <SettingsGroup title="PR merge rules" pill="this machine">
      <SettingsRow
        name="Allow merging"
        hint={
          unreadable ? (
            `${config.error ?? 'pr-merge.json is unreadable'} — fix or remove the file by hand.`
          ) : (
            <>
              These rules do not start anything. A run of <code>pr-merge</code>, from a scheduled job or by hand, follows them. While this is off, a run changes
              nothing.
            </>
          )
        }
      >
        <Switch label="Allow merging" checked={config.enabled} disabled={unreadable} onChange={(enabled) => void save({ enabled })} />
      </SettingsRow>
      {on && (
        <>
          <SettingsRow
            name="Repos"
            stacked
            hint={
              <>
                A run merges green PRs here, and updates one that is behind. A <code>hold</code> label keeps a PR back.
              </>
            }
          >
            <span className="set-plugins">
              {/* A press posts the whole list, so none is built on one that may be stale: locked after an unanswered save until a read succeeds. */}
              {offered.map((repo) => (
                <Chip key={repo} clip pressed={holds(config.repos, repo)} disabled={unreadable || unsure} title={repo} onClick={() => toggle(repo)}>
                  {repoShortName(repo, offered)}
                </Chip>
              ))}
            </span>
          </SettingsRow>
          {found.status === 'failed' && (
            <SettingsErrorRow>
              Could not read the registered repos — {found.error instanceof Error ? found.error.message : String(found.error)}.
            </SettingsErrorRow>
          )}
          <SettingsRow name="Merge without CI" hint="On private repos, when GitHub does not start the jobs.">
            <Switch
              label="Merge without CI"
              checked={config.mergeUnstarted}
              disabled={unreadable}
              onChange={(mergeUnstarted) => void save({ mergeUnstarted })}
            />
          </SettingsRow>
          <SettingsRow name="Wait after a push" hint="Merges only once nobody has pushed for this long, so a session can finish.">
            <NumberField
              label="Wait after a push"
              value={config.quietMinutes}
              min={PR_MERGE_QUIET[0]}
              max={PR_MERGE_QUIET[PR_MERGE_QUIET.length - 1]}
              ladder={PR_MERGE_QUIET}
              unit="min"
              disabled={unreadable}
              onCommit={(quietMinutes) => void save({ quietMinutes })}
            />
          </SettingsRow>
          <SettingsRow name="Notify at" hint="A run fails when this many PRs need you. A Routine sends that to your phone.">
            <NumberField
              label="Notify at"
              value={config.limit}
              min={PR_MERGE_LIMIT.min}
              max={PR_MERGE_LIMIT.max}
              ladder={LIMIT_OPTIONS}
              unit="PRs"
              disabled={unreadable}
              onCommit={(limit) => void save({ limit })}
            />
          </SettingsRow>
          <SettingsRow name="Notify after" hint="A run also fails when one PR has needed you this long.">
            <NumberField
              label="Notify after"
              value={config.stuckHours}
              min={PR_MERGE_STUCK[0]}
              max={PR_MERGE_STUCK[PR_MERGE_STUCK.length - 1]}
              ladder={PR_MERGE_STUCK}
              unit="hours"
              disabled={unreadable}
              onCommit={(stuckHours) => void save({ stuckHours })}
            />
          </SettingsRow>
        </>
      )}
      {saveError !== null && <SettingsNotSaved error={saveError} />}
    </SettingsGroup>
  );
}
