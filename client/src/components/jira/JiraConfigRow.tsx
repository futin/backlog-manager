import { jiraUnreadLine, type JiraConfig } from '../../lib/jira-config';
import { SettingsErrorRow } from '../ui/SettingsRow';

/**
 * JiraConfigRow — what a Setup card draws in place of its whole body while the settings it would list were never read (.claude/DESIGN.md §8.9.3; #916):
 * `loading…`, or `Jira settings cannot be read — <reason>` in red. Boards, Repositories and Skills share it, so the three cards say one thing about one
 * store, and it takes only the two states that are NOT `ready`: a card cannot reach it, or its own list, without having checked. No list, no form and no
 * "none yet" text sits beside it then, because a form saved then would be saved over data nobody can see.
 *
 * Repositories and Skills hold text a person types, so once they HAVE read the settings they keep their body when the store goes down, with this row above it
 * and every control that writes disabled (`useLastReadConfig`, #1025). Boards holds none — its sheet is the page's — and stays the row alone.
 *
 * Not an alert: it is the state of the page as drawn, not the answer to a press.
 */
export function JiraConfigRow({ config }: { config: Exclude<JiraConfig, { state: 'ready' }> }) {
  if (config.state === 'unreadable') return <SettingsErrorRow alert={false}>{jiraUnreadLine(config.reason)}</SettingsErrorRow>;
  return (
    <div className="set-row">
      <span className="set-hint">loading…</span>
    </div>
  );
}
