import { DatabaseUnavailableError } from '../../server/src/database/database-unavailable.error';
import { readBoard, readRepoDefaults, readRepos, readSkill, type JiraConfig } from '../../server/src/jira/config.util';
import type { JiraConfigRepository } from '../../server/src/jira/jira-config.repository';

/**
 * A `JiraConfigRepository` stand-in for the suites that construct a poller or a reconciler by hand, with no Nest context and so no Mongo. Only `read()` is
 * needed there: the double builds a `JiraConfig` from FILE-shaped raw data (`{ boards, repos, repoDefaults, skills }`, the shape the importer takes) through
 * the real per-entry validators, so a malformed entry is dropped exactly as the repository drops it. `set` replaces the data, `down()` makes `read` throw the
 * error a down store throws (or `error` when given). The repository's own behaviour against Mongo is covered where an `AppModule` is built.
 */
export interface FakeJiraConfig {
  /** Pass this where the constructor wants a `JiraConfigRepository`. */
  repo: JiraConfigRepository;
  /** Replaces the whole data, as if the file had been rewritten. */
  set(raw: unknown): void;
  /** `read` throws `DatabaseUnavailableError` while down, `error` instead when given. */
  down(error?: unknown): void;
  up(): void;
  /** How many times `read` was asked, for the cases that pin "no read" or "one read". */
  readonly reads: () => number;
}

export function configFromRaw(raw: unknown): JiraConfig {
  const o = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const boards = list(o.boards).flatMap((b, i) => readBoard(b, 'jiraBoards', `board ${i}`) ?? []);
  const skills = list(o.skills).flatMap((s, i) => readSkill(s, 'jiraSkills', `skill ${i}`) ?? []);
  return { boards, repos: readRepos(o.repos, 'jiraRepos'), repoDefaults: readRepoDefaults(o.repoDefaults, 'jiraRepoDefaults'), skills, builtinModels: {} };
}

export function fakeJiraConfig(initial: unknown = {}): FakeJiraConfig {
  let raw: unknown = initial;
  let failure: unknown;
  let reads = 0;
  const repo = {
    read: async (): Promise<JiraConfig> => {
      reads += 1;
      if (failure !== undefined) throw failure;
      return configFromRaw(raw);
    },
    whenReady: async (): Promise<void> => undefined
  } as unknown as JiraConfigRepository;
  return {
    repo,
    set: (next) => void (raw = next),
    down: (error) => void (failure = error ?? new DatabaseUnavailableError()),
    up: () => void (failure = undefined),
    reads: () => reads
  };
}
