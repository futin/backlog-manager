import { useJiraContext } from '../../hooks/JiraContext';
import { useSettings } from '../../hooks/useSettings';
import { JIRA_DEFAULT_PERMISSIONS, type JiraDefaultPermission } from '../../lib/settings';
import { Select } from '../ui/Select';
import { SettingsGroup, SettingsRow } from '../ui/SettingsRow';

/**
 * Jira › Setup's `Launch defaults` card (.claude/DESIGN.md §8.6's settings card, applied; §8.9.3 for the page) — the Jira launch-sheet default, `Jira default
 * permission`. It sat on Settings › General › Dispatch until the settings-by-product reorganisation: a default for a Jira card's Run menu belongs with the
 * rest of Jira's setup, and Dispatch's other rows are not Jira's. The card had a `Jira default action` row beside it until the per-skill model and effort
 * (spec 2026-12-11-skill-model-effort-design.md, Removal): Run is one button opening the menu now, so there is no action for a default to point at, and a
 * value an old browser blob still holds for it is simply never read.
 *
 * Its scope is `this browser` while the Connection, Boards, Repositories, GitLab and Skills cards here are `this machine`: the value lives in `localStorage`
 * through `useSettings`, not in a file under `~/.backlog-manager/settings/`. The scope line says so, and the band's sub-line names it too, so the page never reads as one storage place.
 *
 * **It renders nothing until Jira is configured.** `data` null (the status has not answered), `configured: false` and an error each draw no card: a default
 * for a menu nobody can open is a setting with no reader (§8.9.2's rule for the rail entry).
 */
export function JiraLaunchDefaultsGroup() {
  const { data } = useJiraContext();
  const { settings, update } = useSettings();
  if (data === null || data.configured !== true) return null;

  return (
    <SettingsGroup title="Launch defaults" scope="this browser">
      {/* Not clamped to the ceiling here — this value is per browser and the ceiling is the host's; the sheet clamps at render, so the hint says so rather than
          this select hiding modes a raised ceiling would give back. */}
      <SettingsRow
        name="Jira default permission"
        hint="what a Jira launch's Permissions starts on"
        more="Per action is plan for Open with the ticket loaded, acceptEdits for the rest; a mode applies to every action. Capped by the host's ceiling at launch."
      >
        <Select<JiraDefaultPermission>
          label="Jira default permission"
          value={settings.jiraDefaultPermission}
          options={JIRA_DEFAULT_PERMISSIONS.map((m) => ({ value: m, label: m === '' ? 'Per action' : m }))}
          onChange={(jiraDefaultPermission) => update({ jiraDefaultPermission })}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
