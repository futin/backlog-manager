import { useJiraContext } from '../../hooks/JiraContext';
import { useSettings } from '../../hooks/useSettings';
import { jiraSettingOf, resolveJiraAction } from '../../lib/jira-actions';
import { JIRA_DEFAULT_PERMISSIONS, type JiraDefaultPermission } from '../../lib/settings';
import { JIRA_BUILTIN_LABELS } from '../../../../shared/types';
import { Select } from '../ui/Select';
import { SettingsGroup, SettingsRow } from '../ui/SettingsRow';

/**
 * Jira › Setup's `Launch defaults` card (.claude/DESIGN.md §8.6's settings card, applied; §8.9.3 for the page) — the two Jira launch-sheet defaults, `Jira
 * default action` and `Jira default permission`. They sat on Settings › General › Dispatch until the settings-by-product reorganisation: a default for a Jira
 * card's Run menu belongs with the rest of Jira's setup, and Dispatch's other rows are not Jira's. Moved verbatim — the same two settings keys, the same
 * options, the same hints; only the page changed.
 *
 * Its scope is `this browser` while the Connection, Boards, Repositories, GitLab and Skills cards here are `this machine`: both values live in `localStorage`
 * through `useSettings`, not in a file under `~/.backlog-manager/settings/`. The scope line says so, and the band's sub-line names it too, so the page never reads as one storage place.
 *
 * **It renders nothing until Jira is configured.** `data` null (the status has not answered), `configured: false` and an error each draw no card: a default
 * for a menu nobody can open is a setting with no reader (§8.9.2's rule for the rail entry). The shown action goes through `resolveJiraAction`, so a stored
 * skill id that has since been deleted reads as `Work it end to end` — the fall-back the card's own menu applies — while the stored string is left alone: a
 * skill re-added under the same id (a hand-restored Jira settings) takes the setting back without anyone re-picking it.
 */
export function JiraLaunchDefaultsGroup() {
  const { data } = useJiraContext();
  const { settings, update } = useSettings();
  if (data === null || data.configured !== true) return null;
  const skills = data.skills;

  return (
    <SettingsGroup title="Launch defaults" scope="this browser">
      <SettingsRow
        name="Jira default action"
        hint="listed first in a Jira card's Run menu"
        more="Marked default. A skill that has since been deleted reads as Work it end to end. Saved in this browser."
      >
        <Select
          label="Jira default action"
          value={jiraSettingOf(resolveJiraAction(settings.jiraDefaultAction, skills))}
          options={[
            { value: 'execute', label: JIRA_BUILTIN_LABELS.execute },
            { value: 'context', label: JIRA_BUILTIN_LABELS.context },
            ...skills.filter((k) => k.group === 'run').map((k) => ({ value: k.id, label: k.name }))
          ]}
          onChange={(jiraDefaultAction) => update({ jiraDefaultAction })}
        />
      </SettingsRow>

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
