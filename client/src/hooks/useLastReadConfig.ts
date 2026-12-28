import { useRef } from 'react';

import type { JiraConfig, JiraFacts } from '../lib/jira-config';
import { useJiraContext } from './JiraContext';

export interface LastReadConfig {
  /** The settings to draw: the live ones while they are `ready`, else the last `ready` ones this mount has seen, else the live state itself. */
  config: JiraConfig;
  /** The live state while `config` is an earlier read, for the sentence above it (`JiraConfigRow`); `null` while `config` is live. */
  stale: Exclude<JiraConfig, { state: 'ready' }> | null;
  /** The status `config` came with. Compare by THIS object, not the context's, to ask "has a newer read of the settings landed?". */
  data: JiraFacts | null;
}

/**
 * The stored settings for a surface that holds text a person is typing (#1025). While the settings store is down `GET /api/jira` answers with every stored
 * field empty and the reason beside them, and a surface that dropped its body for that one poll unmounted the open editor, whose draft is its own state: the
 * next good poll drew the stored text again. So the Skills and Repositories cards and the launch sheet go on drawing what was last read, under the sentence
 * that says it cannot be read now.
 *
 * Two rules for a caller. While `stale` is not `null`, every control that WRITES is disabled — the server refuses the write, and the list drawn may be old —
 * and text fields are not. And `config` still has to be checked: with nothing read yet it is `loading` or `unreadable`, drawn as everywhere else (#916).
 *
 * A surface that holds no typed text reads `useJiraContext().config`, where "unreadable" is the truer thing to draw.
 */
export function useLastReadConfig(): LastReadConfig {
  const { config, data } = useJiraContext();
  const last = useRef<{ config: JiraConfig; data: JiraFacts | null } | null>(null);
  if (config.state === 'ready') {
    last.current = { config, data };
    return { config, stale: null, data };
  }
  return last.current === null ? { config, stale: null, data } : { ...last.current, stale: config };
}
