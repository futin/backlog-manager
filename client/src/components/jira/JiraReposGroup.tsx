import { useId, useRef, useState } from 'react';

import { useJiraContext } from '../../hooks/JiraContext';
import { useJiraSessionsContext } from '../../hooks/JiraSessionsContext';
import { useAction } from '../../hooks/useAction';
import { useFetched } from '../../hooks/useFetched';
import { useLastReadConfig } from '../../hooks/useLastReadConfig';
import { useMountedRef } from '../../hooks/useMountedRef';
import { displayPath, repoWorktrees, treeLiveKey } from '../../lib/jira-branch-choice';
import { fetchJiraRefs, fetchJiraWorktrees, saveJiraRepos, saveRepoDefaults } from '../../lib/jira-api';
import { unmappedProjects } from '../../lib/jira-boards';
import type { JiraFacts } from '../../lib/jira-config';
import { liveTicketKeys } from '../../lib/jira-sessions';
import { defaultBaseProblem, patternProblem } from '../../../../shared/jira-branch';
import type { JiraRepoDefaults, JiraStatusPayload, JiraWorktree, JiraWorktreesPayload } from '../../../../shared/types';
import { Chip } from '../ui/Chip';
import { Pill } from '../ui/Pill';
import { Select } from '../ui/Select';
import { SettingsErrorRow, SettingsGroup, SettingsRow } from '../ui/SettingsRow';
import type { JiraProjectList } from './JiraBoardSheet';
import { JiraConfigRow } from './JiraConfigRow';
import { WorktreeRow } from './JiraWorktreeRow';

/** The card's subtitle, drawn with its list and with `JiraConfigRow` alike. */
const SCOPE = "this machine · which local checkouts a Jira project's tickets are worked in · set up front, before any ticket is on a board";

/**
 * Jira › Setup › Repositories (Jira phase 2, spec §6.4; DESIGN.md §8.9.3, and §8.6 for the card language) — which local checkouts a Jira project's tickets
 * are worked in. It is the Jira settings' `repos` map, one project key to a list of absolute paths, and the only thing on this page that is not about boards.
 *
 * - **One row per mapped path** (`RepoRow`, restyle spec §4.4): the project key as a `Pill` titled with the project's name, the path through `displayPath`
 *   (`$HOME` as `~`, from the status' own `home`), a worktree toggle chip under the path's first row, and a `×`. The names come from the STATUS' `projects`,
 *   the union of every key seen on a board and every mapped key, so a mapped project no board shows any more still reads by key.
 * - **A warning row per `unmappedProjects` entry** — a project with issues on some board and no path — in the words the spec gives, after the mapped rows.
 * - **The add row**: a project `Select` over `GET /api/jira/projects`, a path field and `Add`. That list is `JiraSetupView`'s ONE read, handed down: this card
 *   never fetches it, so a status reload (a save here, a focus, the poll) costs Jira nothing. A list that could not be read is said under the row, in the
 *   server's sentence, and the Select stays disabled — mapped rows above it still read and still remove.
 *
 * **A path's defaults** (Jira repo/branch, spec §5.1; DESIGN.md §8.9.3): under the FIRST row of each distinct path — the defaults belong to the path, not to a
 * project, so a checkout mapped to two projects has one line — two fields and `Save`: the base a New worktree is cut from (placeholder `e.g. develop`) and the
 * pattern its branch is named by (`{key}-{slug}`). Each is stored per PATH through `POST /api/jira/repo-defaults`, both values always sent and an empty field
 * as `null` (unset), and a refusal is the server's sentence in the SAME error slot the path writes use. The row reads the path's refs once on mount
 * (`fetchJiraRefs(path, null)`, never again on a status reload): readable, the branch names are offered on the base field; unreadable, the row says
 * `branches unavailable — <path> <reason>` and both fields stay usable, because a repo that cannot be listed from the board may still be fine on the host.
 * `patternProblem` is an instant HINT while the pattern is typed — the same rules the server applies, so the sentence is rarely a surprise — and it never
 * blocks Save: the server's sentence is the one that counts, and a client rule that drifted ahead of it would refuse a pattern the server accepts. The base
 * gets the same kind of hint from `defaultBaseProblem` (final review M1): it was `origin/HEAD` the old placeholder invited, and a stored `origin/` prefix is
 * a value the tool refuses at every Start, so the row says `base is a branch name, without origin/` as it is typed rather than after the first failed run.
 *
 * **A path's worktrees** (M7, the repo/branch final review; DESIGN.md §8.9.3): under the same first row, every tree the path has open beside its own checkout
 * (`repoWorktrees`), ticket or not, as the issue modal's `WorktreeRow` — branch, `~` path, a `Remove` that copies the command. The card and the modal find a
 * tree by the key its branch carries, so a Continue on `develop` or `hotfix/login` makes a tree neither ever shows; this is the one place it is still seen
 * and still removable. `GET /api/jira/worktrees` is read once on mount and again only when the set of mapped paths or of live keys changes (the moments a
 * tree can appear), never on a status reload; the last answer is kept while a re-read is out, so a mapping write does not blank every list for a frame. A
 * failed read draws no list anywhere, as on the card: the defaults row above already says when a path cannot be read. A row is disabled while a live key's
 * session is on it (`treeLiveKey`), which only a key-carrying branch can show — a key-less tree's `Remove` keeps the title that says so. The live keys are
 * `liveTicketKeys`': the shell's sessions, so one found on a branch or linked by hand holds its tree here as it does on the ticket page (#881).
 *
 * **A write replaces one project's whole list** (`POST /api/jira/repos` `{ project, paths }`, spec §5), so `×` sends the list minus that path and `Add` the
 * list plus the typed one. An emptied list removes the key, which is how a project becomes unmapped again. The typed path goes out TRIMMED but otherwise as
 * typed — `~/ops` stays `~/ops`: the SERVER expands `~` and normalises, so the browser holds no second normaliser to drift from it, and the one spelling
 * the server stores is what the status then reads back. A refusal (400 with the path's sentence, 503 while the Jira settings cannot be read, 409 when the settings changed while saving) is shown
 * under the add row in the server's words and changes nothing locally: the typed path stays in the field and a refused `×` removes no row — the card only
 * ever draws what the status says is stored. A landed write reloads the status even if this page has gone (`reload` is the shell's, which outlives it),
 * for the reason `JiraBoardSheet`'s save does.
 *
 * **After a landed path write the card waits for the status** (#587), the `JiraSkillsGroup` ↑/↓ way: `reload()` is not awaited and `busy` clears first, so
 * without the wait a second `×` or `Add` would build its list from the status drawn BEFORE the write and overwrite it on the server — resurrecting the path
 * just removed or dropping the one just added. Every control that issues a path write (each `×`, the project `Select`, the path field, `Add`, and Enter in
 * the field) is held while the context still holds the `data` object that was on screen when the write landed; a new object ends the hold, and so does a
 * failed status read, so a dead reload cannot lock the card for good — unless the status was ALREADY unreadable when the write landed, in which case the
 * error is not the reload's and the hold lasts until a read succeeds (`useJira`'s floor retry or a focus). A path's defaults `Save` is not held: it posts
 * that one path's two values, never a derived list, so it has nothing stale to send.
 *
 * **Before the settings were ever read** the card is `JiraConfigRow` alone (#916): no rows, no warning per project, no add row. Once they were, a store that
 * goes down leaves the rows as last read under that sentence (`useLastReadConfig`, #1025), so typed defaults and a typed path stay; every `×`, `Add` and
 * `Save` is held until it is back, and the fields are not.
 */
export function JiraReposGroup({ projects }: { projects: JiraProjectList }) {
  const { data, error: unreadable, reload } = useJiraContext();
  const { config, stale, data: readData } = useLastReadConfig();
  const { data: sessions } = useJiraSessionsContext();
  const mounted = useMountedRef();
  const [project, setProject] = useState('');
  const [path, setPath] = useState('');
  // One `useAction` for the path writes and the defaults saves alike (#822): one guard, so two clicks on `Add` in one tick post once, and one alert slot.
  const { busy, error, run } = useAction();
  // The `data` object on screen when the last path write LANDED, and whether the status was readable then. While the context still holds that very object
  // the reload has not answered, and the lists drawn are the pre-write ones — see the header's "waits for the status" paragraph (#587). The refs are the
  // latest render's, read when the POST answers rather than when it was sent, so a poll that landed mid-write does not end the hold before the reload it
  // triggers has answered. A failed read ends the hold only when the status was readable at landing: `useJira` keeps `error` set until a read succeeds, so
  // an error that PREDATES the write is not the reload failing, and letting it through would leave the race open exactly while the status is flaky.
  const [wroteAgainst, setWroteAgainst] = useState<{ data: JiraFacts | null; readable: boolean } | null>(null);
  const latest = useRef({ data, readable: !unreadable });
  latest.current = { data, readable: !unreadable };
  const held = wroteAgainst !== null && data === wroteAgainst.data && !(unreadable && wroteAgainst.readable);

  // `null` until the stored mapping was read. The values under it are only for the hooks below, which run in every state; the card itself returns before it
  // draws any of them (#916).
  const stored = config.state === 'ready' ? config : null;
  const repos = stored?.repos ?? {};
  const names = new Map((stored?.projects ?? []).map((p) => [p.key, p.name]));
  const mapped = Object.keys(repos)
    .sort()
    .map((key) => ({ key, paths: listOf(repos, key) }));
  const unmapped = stored === null ? [] : unmappedProjects(stored);
  const home = data?.home ?? null;
  const shownDefaults = new Set<string>();

  const distinctPaths = [...new Set(mapped.flatMap((m) => m.paths))].sort().join('\n');
  const liveKeys = liveTicketKeys(sessions, data?.live ?? {});
  const trees = useFetched(stored === null ? null : (signal) => fetchJiraWorktrees(signal), [distinctPaths, liveKeys.join(',')]);
  const keptTrees = useRef<JiraWorktreesPayload | null>(null);
  if (trees.status === 'ok' && trees.value !== null) keptTrees.current = trees.value;
  else if (trees.status === 'failed') keptTrees.current = null;
  const kept = keptTrees.current;

  /**
   * POST the project's whole new list. `onLanded` runs when the server stored it and the card is still mounted; the hold is recorded in the same batch of
   * updates as `busy` clearing, so no frame draws the card enabled and unheld.
   */
  function write(key: string, paths: string[], onLanded?: () => void): void {
    run(() => saveJiraRepos({ project: key, paths }), {
      onSuccess: () => {
        if (mounted.current) {
          setWroteAgainst(latest.current);
          onLanded?.();
        }
        reload();
      }
    });
  }

  /** POST one path's two defaults; `onLanded` runs when the server stored them. The refusal is the server's sentence, in the same slot as the path writes'. */
  function saveDefaults(target: string, base: string | null, namePattern: string | null, onLanded: () => void): void {
    run(
      () =>
        saveRepoDefaults(target, base, namePattern).catch((e: unknown) => {
          throw new Error(defaultsFailure(e));
        }),
      {
        onSuccess: () => {
          onLanded();
          reload();
        }
      }
    );
  }

  function add(): void {
    const typed = path.trim();
    if (held || stale !== null || project === '' || typed === '') return;
    write(project, [...listOf(repos, project), typed], () => setPath(''));
  }

  const options = [{ value: '', label: 'project…' }, ...(projects.list ?? []).map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))];

  if (config.state !== 'ready') {
    return (
      <SettingsGroup title="Repositories" scope={SCOPE}>
        <JiraConfigRow config={config} />
      </SettingsGroup>
    );
  }

  return (
    <SettingsGroup title="Repositories" scope={SCOPE}>
      {stale !== null && <JiraConfigRow config={stale} />}
      {mapped.flatMap(({ key, paths }) =>
        paths.map((p) => {
          // The defaults and the worktrees belong to the PATH: only its first appearance, in project-key order, draws them (and the toggle that opens them).
          const first = !shownDefaults.has(p);
          shownDefaults.add(p);
          return (
            <RepoRow
              key={`${key}\n${p}`}
              projectKey={key}
              projectName={names.get(key)}
              path={p}
              home={home}
              busy={busy || held || stale !== null}
              defaultsBusy={busy}
              storeDown={stale !== null}
              readData={readData}
              onRemove={() => {
                if (!held) write(key, paths.filter((q) => q !== p));
              }}
              own={first ? { trees: kept === null ? [] : repoWorktrees(p, kept), liveKeys, stored: config.repoDefaults?.[p], onSave: saveDefaults } : null}
            />
          );
        })
      )}
      {unmapped.map((p) => (
        <SettingsRow
          key={`unmapped ${p.key}`}
          name={projectLabel(p.key, names)}
          hint={<span className="jira-setup-warn">no repository yet — {p.key} cards cannot Start until a path is mapped</span>}
        />
      ))}
      <div className="set-row jira-setup-add">
        <Select label="Jira project" value={project} options={options} disabled={projects.list === null || busy || held} onChange={setProject} />
        <input
          className="set-text jira-setup-add-path"
          type="text"
          aria-label="Repository path"
          placeholder="~/work/payments-api"
          value={path}
          disabled={busy || held}
          onChange={(e) => setPath(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add();
          }}
        />
        <Chip size={28} disabled={busy || held || stale !== null || project === '' || path.trim() === ''} onClick={add}>
          Add
        </Chip>
      </div>
      {error !== null && (
        <SettingsErrorRow>{error}</SettingsErrorRow>
      )}
      {projects.error !== null && (
        <SettingsErrorRow alert={false}>{projects.error}</SettingsErrorRow>
      )}
      <div className="set-row">
        <span className="set-hint">a path the dashboard cannot see is refused at dispatch, not here</span>
      </div>
    </SettingsGroup>
  );
}

/** One project's stored list, or none for a hand-edited entry that is not an array — the card says less rather than throwing inside a render. */
function listOf(repos: JiraStatusPayload['repos'], key: string): string[] {
  const list: unknown = repos[key];
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : [];
}

function projectLabel(key: string, names: Map<string, string>): string {
  const name = names.get(key);
  return name === undefined ? key : `${key} · ${name}`;
}

/** The sentence a refused defaults write carries: the server's own, `HTTP <n>` dressed like the path writes' fallback, a dropped request said as such. */
function defaultsFailure(e: unknown): string {
  if (e instanceof TypeError) return 'the defaults were not saved — the server did not answer';
  const message = e instanceof Error ? e.message : String(e);
  return /^HTTP \d+$/.test(message) ? `the defaults were not saved (${message})` : message;
}

/**
 * One mapping's row (restyle spec §4.4): the project key as a `Pill` (the project's name is its title — the name once per row is noise beside a key every
 * Jira user reads), the path through `displayPath`, a toggle chip `N worktrees` when this is the path's FIRST row and it has trees, and the `×`. Under the
 * path's first row only (`own` is null on the later ones — the once-per-path rule `shownDefaults` keeps) come the two labelled fields and, expanded, the tree
 * list. The toggle is collapsed by default and is absent at zero trees; its state is this row's, and the row is keyed on project + path, so it survives the
 * re-reads that move trees in and out.
 */
function RepoRow({
  projectKey,
  projectName,
  path,
  home,
  busy,
  defaultsBusy,
  storeDown,
  readData,
  onRemove,
  own
}: {
  projectKey: string;
  projectName: string | undefined;
  path: string;
  home: string | null;
  /** Disables the `×`: a write is in flight, a landed path write is waiting for the status (#587), or the settings store is down. */
  busy: boolean;
  /** Disables the defaults fields and `Save`: a write in flight only — a defaults write posts one path's own values, so the path-list hold does not apply. */
  defaultsBusy: boolean;
  /** The settings store is down (#1025): holds the defaults' `Save` and leaves their fields editable. */
  storeDown: boolean;
  /** The status the drawn settings came with — see `RepoDefaults`' `sent`. */
  readData: JiraFacts | null;
  onRemove: () => void;
  own: {
    trees: readonly JiraWorktree[];
    liveKeys: readonly string[];
    stored: JiraRepoDefaults | undefined;
    onSave: (path: string, base: string | null, namePattern: string | null, onLanded: () => void) => void;
  } | null;
}) {
  const [open, setOpen] = useState(false);
  const count = own?.trees.length ?? 0;
  return (
    <div className="set-row set-row-stacked jira-setup-repo">
      <div className="jira-setup-repo-head">
        <Pill title={projectName}>{projectKey}</Pill>
        <span className="set-hint jira-setup-path jira-setup-code" title={path}>
          {displayPath(path, home)}
        </span>
        {own !== null && count > 0 && (
          <Chip size={28} aria-expanded={open} onClick={() => setOpen(!open)}>
            {count === 1 ? '1 worktree' : `${count} worktrees`}
          </Chip>
        )}
        <button type="button" className="jira-setup-x" aria-label={`Remove ${displayPath(path, home)}`} disabled={busy} onClick={onRemove}>
          ×
        </button>
      </div>
      {own !== null && <RepoDefaults path={path} home={home} stored={own.stored} busy={defaultsBusy} storeDown={storeDown} readData={readData} onSave={own.onSave} />}
      {own !== null && open && count > 0 && (
        <div className="jira-setup-trees">
          <div className="jira-setup-trees-head">Open worktrees beside this checkout</div>
          <ul className="jira-wt-list">
            {own.trees.map((t) => (
              <WorktreeRow key={t.path} tree={t} home={home} liveKey={treeLiveKey(t, own.liveKeys)} showRepo={false} projectKey={projectKey} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * One path's two fields (see the group's header), each under its name — `Base branch` and `Branch name` — with the default said in the placeholder after
 * the value an empty field means: the refs read's `defaultBase` when it lists one, else just `(default)`, and `{key}-{slug} (default)` for the pattern. A
 * field is a draft only once it is touched: `null` is untouched and shows what is stored NOW, so a value another browser saved while this page is open is
 * followed, and `Save` — which always sends both — sends that one rather than a copy taken at mount (#880). A landed save makes both untouched again; what it
 * sent is shown until the status answers anew, or the old values would flash back under a `Save` that is live again. The row is keyed
 * on project + path, and only a path's first row draws the fields, so another path's never inherit them. `Save` is off until a draft differs from what is
 * stored, trimmed, and a refused save leaves the drafts as typed.
 */
function RepoDefaults({
  path,
  home,
  stored,
  busy,
  storeDown,
  readData,
  onSave
}: {
  path: string;
  home: string | null;
  stored: JiraRepoDefaults | undefined;
  busy: boolean;
  storeDown: boolean;
  readData: JiraFacts | null;
  onSave: (path: string, base: string | null, namePattern: string | null, onLanded: () => void) => void;
}) {
  const mounted = useMountedRef();
  const listId = useId();
  const shown = displayPath(path, home);
  const latestData = useRef(readData);
  latestData.current = readData;
  const [baseDraft, setBaseDraft] = useState<string | null>(null);
  const [patternDraft, setPatternDraft] = useState<string | null>(null);
  // What the last landed save sent, standing in for `stored` while the settings drawn are still the ones that were on screen when it landed (the group's #587
  // test: a new object is a new answer). By the last READ status, not the context's: an answer with the store down is a new object that says nothing newer.
  const [sent, setSent] = useState<{ against: JiraFacts | null; base: string | null; namePattern: string | null } | null>(null);
  const current = sent !== null && sent.against === readData ? sent : { base: stored?.base ?? null, namePattern: stored?.namePattern ?? null };
  const base = baseDraft ?? current.base ?? '';
  const pattern = patternDraft ?? current.namePattern ?? '';
  // Typed back to what is stored is untouched again, so the field goes on following it.
  const touch = (typed: string, storedValue: string | null): string | null => (typed === (storedValue ?? '') ? null : typed);
  // The refs are read ONCE per mount of this row (deps: the path), so a status reload — a save, a focus, the poll — never costs the host a git call.
  const refs = useFetched((signal) => fetchJiraRefs(path, null, signal), [path]);
  const listed = refs.status === 'ok' && refs.value !== null && refs.value.available ? refs.value : null;
  const unavailable =
    refs.status === 'failed'
      ? `branches unavailable — ${shown}: ${refs.error instanceof Error ? refs.error.message : String(refs.error)}`
      : refs.status === 'ok' && refs.value !== null && !refs.value.available
        ? `branches unavailable — ${shown} ${refs.value.reason}`
        : null;

  const sentBase = base.trim() === '' ? null : base.trim();
  const sentPattern = pattern.trim() === '' ? null : pattern.trim();
  const changed = sentBase !== current.base || sentPattern !== current.namePattern;
  const problem = sentPattern === null ? null : patternProblem(sentPattern);
  // Prefixed with the field's name, as the server's 400 is, because the base's own rule reads as nothing on its own (`is a branch name, without origin/`).
  const baseProblem = sentBase === null ? null : defaultBaseProblem(sentBase);

  function save(): void {
    onSave(path, sentBase, sentPattern, () => {
      if (!mounted.current) return;
      setSent({ against: latestData.current, base: sentBase, namePattern: sentPattern });
      setBaseDraft(null);
      setPatternDraft(null);
    });
  }

  return (
    <div className="jira-setup-defaults">
      <div className="jira-setup-field jira-setup-defaults-base">
        <span className="jira-setup-field-name">Base branch</span>
        <input
          className="set-text"
          type="text"
          aria-label={`Default base for ${shown}`}
          placeholder={listed?.defaultBase ? `${listed.defaultBase} (default)` : '(default)'}
          list={listed === null ? undefined : listId}
          value={base}
          disabled={busy}
          onChange={(e) => setBaseDraft(touch(e.target.value, current.base))}
        />
      </div>
      {listed !== null && (
        <datalist id={listId}>
          {listed.branches.map((b) => (
            <option key={b.name} value={b.name} />
          ))}
        </datalist>
      )}
      <div className="jira-setup-field jira-setup-defaults-pattern">
        <span className="jira-setup-field-name">Branch name</span>
        <input
          className="set-text"
          type="text"
          aria-label={`Branch name pattern for ${shown}`}
          placeholder="{key}-{slug} (default)"
          value={pattern}
          disabled={busy}
          onChange={(e) => setPatternDraft(touch(e.target.value, current.namePattern))}
        />
      </div>
      <Chip size={28} disabled={busy || storeDown || !changed} aria-label={`Save defaults for ${shown}`} onClick={save}>
        Save
      </Chip>
      {baseProblem !== null && <span className="set-hint jira-setup-warn jira-setup-defaults-hint">base {baseProblem}</span>}
      {problem !== null && <span className="set-hint jira-setup-warn jira-setup-defaults-hint">{problem}</span>}
      {unavailable !== null && <span className="set-hint jira-setup-defaults-hint">{unavailable}</span>}
    </div>
  );
}
