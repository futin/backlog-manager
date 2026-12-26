import type { JiraSkill, JiraStatusPayload } from '../../../shared/types';

/**
 * jira-config.ts — the stored half of `GET /api/jira`, as one of three states (#916).
 *
 * The boards, the repositories and their defaults, the skills and the built-ins' models live in the server's settings store. With that store down the route
 * still answers 200, configured, with every one of those fields EMPTY and the reason in `configUnreadable` — so a reader that took a field without the flag
 * said "No review skills yet." or "no repository mapped" of settings that were only unread, and a person invited to fill in an empty card would be writing
 * over data nobody can see. Two files checked the flag and a dozen did not, which is why this is a type and not a rule: `useJiraContext` strips these fields
 * from the `data` it returns (`JiraFacts`), and the only way to one is through `JiraConfig`, after a check of its `state`.
 *
 * "Not configured" is not a fourth state: callers branch on `data.configured` first, and an unconfigured site's fields are truly empty.
 */

/** The fields that come out of the settings store. `projects` is among them because the server derives it from the stored boards and mappings. */
type StoredKey = 'boards' | 'repos' | 'repoDefaults' | 'projects' | 'skills' | 'builtinModels';

export type JiraStored = Required<Pick<JiraStatusPayload, StoredKey>>;

/** The status without its stored half: what a component may read with no check. `configUnreadable` is gone too, because `config` is its one reading. */
export type JiraFacts = Omit<JiraStatusPayload, StoredKey | 'configUnreadable'>;

export type JiraConfig = { state: 'loading' } | { state: 'unreadable'; reason: string } | ({ state: 'ready' } & JiraStored);

/** The reason when `GET /api/jira` itself failed and no earlier answer is held. */
export const JIRA_NO_ANSWER = 'the server did not answer';

/**
 * The three states from what the shell's `useJira` holds. An answer that is held wins over a failed request after it: that hook keeps the last answer on
 * purpose, and calling it unreadable would blank every card on one dropped poll.
 */
export function jiraConfig(status: JiraStatusPayload | null, error: boolean): JiraConfig {
  if (status === null) return error ? { state: 'unreadable', reason: JIRA_NO_ANSWER } : { state: 'loading' };
  const reason = status.configUnreadable ?? null;
  if (reason !== null) return { state: 'unreadable', reason };
  const { boards, repos, repoDefaults, projects, skills, builtinModels } = status;
  // Absent from an older server's body, and it means "all unset" there (`shared/types.ts`), so this is a value and not a guess.
  return { state: 'ready', boards, repos, repoDefaults, projects, skills, builtinModels: builtinModels ?? {} };
}

/** The one sentence for unread settings, on every surface that has room for a sentence. */
export const jiraUnreadLine = (reason: string): string => `Jira settings cannot be read — ${reason}`;

/** The skills for `runLabel`, or `null` for "not known" — which it words as `a skill`, never as a deleted one. */
export const knownSkills = (config: JiraConfig): readonly JiraSkill[] | null => (config.state === 'ready' ? config.skills : null);
