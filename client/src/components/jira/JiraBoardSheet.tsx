import { useEffect, useRef, useState } from 'react';

import { useJiraContext } from '../../hooks/JiraContext';
import { REQUEST_IN_FLIGHT, useAction } from '../../hooks/useAction';
import { useMountedRef } from '../../hooks/useMountedRef';
import { useNow } from '../../hooks/useNow';
import { JIRA_CUSTOM_QUERY, JIRA_QUERY_PRESETS, type JiraQueryPreset } from '../../lib/jira';
import { checkJql, deleteJiraBoard, fetchJiraBoardIssuesFor, saveJiraBoard, searchJira } from '../../lib/jira-api';
import { createLimiter, type Limiter } from '../../lib/limiter';
import { pollAge } from '../../lib/tracker';
import {
  DEFAULT_JIRA_INTERVAL,
  SYNC_INTERVALS,
  type JiraBoard,
  type JiraIssue,
  type JiraProjectRef,
  type SyncInterval
} from '../../../../shared/types';
import { Chip } from '../ui/Chip';
import { Confirm } from '../ui/Confirm';
import { FormSheet } from '../ui/FormSheet';
import { Popover } from '../ui/Popover';
import { Segmented } from '../ui/Segmented';
import { Select } from '../ui/Select';
import { SettingsRow } from '../ui/SettingsRow';

/**
 * JiraBoardSheet — create or edit one board (Jira phase 2, spec §6.4; `BoardSheet.html`, `NewBoard.html`; DESIGN.md §8.9.3, and §8.7 for the shell).
 *
 * One sheet serves both: `board: null` is a new board — titled `New board`, interval `1m` (`DEFAULT_JIRA_INTERVAL`), its action `Create board` and no
 * `Delete board` — and a board is an edit of it, every field seeded from it once, at mount. Seeded ONCE on purpose: Save reloads `GET /api/jira`, and so does
 * the status poll while the sheet is open, so a sheet that re-read its board from every new status would throw away a person's half-typed edit the moment
 * the server's clock ticked. The status the sheet was opened from is the one it edits; the server is the judge of whether that board still exists (404).
 *
 * Three sections, in the mock's order:
 *
 * - **Name & sync** — two `SettingsRow`s (§8.6's row, the same one Setup's cards draw): the name in a `.set-text`, the interval as a `Segmented` pill over
 *   `SYNC_INTERVALS`, the same control GitHub › Settings' Sync card draws for a GitHub repo's interval, so the two read alike.
 * - **Roots** — the keys, one row each with ×, and a search field whose `Popover` lists `GET /api/jira/search` answers; a pick adds the key. Only the KEY is
 *   stored (`JiraBoard.roots` is `string[]`), so the summary a row reads beside it is display-only and comes from one of two places that cost no Jira call:
 *   the search answer a root was picked from, or — for an edited board — ONE read of the board's cached list (`GET /api/jira/boards/:id/issues`, served from the
 *   poller's cache), which holds every root the last sweep reached. Fetching each root fresh would be twenty Jira calls to decorate a list. A root the cache
 *   does not hold (not swept yet, or one Jira no longer knows — the Band names that failure) reads its key alone; the read is never retried and a failed one
 *   is silent, because a missing summary costs the person nothing the key does not already say.
 * - **Queries** — the four chips (`JIRA_QUERY_PRESETS` and `JIRA_CUSTOM_QUERY`; the leading `+ ` is drawn here, the presets store their chip text
 *   without it) and a row per query: label `.set-text`, JQL `.sheet-prompt` textarea, and the check line.
 *
 * **Every refusal keeps the sheet.** Save and Delete leave it open on any answer but a 200, with every edit where the person left it and the server's own
 * `error` sentence under the footer (Review Focus 2: a config the database could not serve while the sheet was open answers 503, and the sentence says what
 * to do about it — nothing was written, so nothing here may pretend it was). Validation is the server's alone (`parseBoardWrite`, which names the field);
 * the sheet repeats only the one rule a person cannot miss — a name and at least one root or query — as the disabled action, because a button that is
 * clickable and then refuses for an empty form teaches nothing.
 *
 * **A save waits for its sweep.** The route answers after the poller has swept the saved board, bounded at `JIRA_SAVE_SWEEP_WAIT_MS` (20 s), so the
 * action reads `saving…` for that long at most and the reload that follows shows the board already polled. The cap is the server's; the sheet adds no
 * timer of its own.
 *
 * **While a save or a delete is out the sheet cannot be closed** (#880): `busy` goes to the shell, which holds Escape, the scrim and ✕, and Cancel is
 * disabled. Closing it used to drop every edit, and the refusal arrived with no sheet to draw it. A server that never answers ends at the write's own
 * deadline (`WRITE_FETCH_TIMEOUT_MS`), which is a refusal like any other.
 *
 * **And its fields cannot be changed** (#1141): the three sections sit in one `<fieldset disabled={busy}>`. A save carries the fields as they were when it left
 * and then closes the sheet, so what was typed in those seconds was lost without a word. One fieldset and not a `disabled` per control, because a field added
 * later is then held too; the roots `Popover` is drawn in place, so its matches are inside it. A refusal enables everything again with what was typed.
 *
 * **Every stored row is checked when the sheet opens, two at a time** (#1141). Each check is a Jira call, so a board with twenty queries would otherwise send
 * twenty at once; the sheet makes one limiter and hands it to its rows (`JIRA_JQL_CHECKS_AT_ONCE`).
 *
 * Escape: the shell (`FormSheet`) is on `useDialogEscape`'s stack, and the two things this sheet opens over itself — the roots `Popover` and the delete
 * `Confirm` — each join the stack while drawn, so a press closes the topmost of them and nothing under it (CLAUDE.md "Escape has one owner…").
 */

/** How long the JQL check waits after the last keystroke — the spec's 500 ms (§6.4), the one home of the number. */
export const JIRA_JQL_CHECK_DEBOUNCE_MS = 500;

/** How many JQL checks one sheet has out at once. Two, so one slow query does not hold up the whole list, and no board's size decides how hard Jira is hit. */
export const JIRA_JQL_CHECKS_AT_ONCE = 2;

/**
 * The same wait for the roots search, shorter: a search is a pick a person is waiting to see, where the check line is a verdict they read once they stop.
 * Debounced at all because every keystroke would otherwise be one Jira search (`GET /api/jira/search` calls Jira per request; nothing caches it).
 */
export const JIRA_ROOT_SEARCH_DEBOUNCE_MS = 300;

/** A query row as the sheet holds it: the stored id (kept only for a row that came from the board), plus a local key React can reconcile on. */
interface QueryRowState {
  key: number;
  id: string | null;
  label: string;
  jql: string;
}

export type JiraProjectList = { list: JiraProjectRef[] | null; error: string | null };

const INTERVAL_OPTIONS = (Object.keys(SYNC_INTERVALS) as SyncInterval[]).map((value) => ({ value, label: value }));

export function JiraBoardSheet({
  board,
  projects,
  onClose,
  onSaved
}: {
  /** The board to edit, or `null` for a new one. Read once, at mount (see the header). */
  board: JiraBoard | null;
  /** `JiraSetupView`'s one `GET /api/jira/projects` read, for the `Unresolved in a project…` chip's `Select`. The sheet never fetches it itself. */
  projects: JiraProjectList;
  onClose: () => void;
  /** Called with the board as the server stored it, after the status reload has been asked for. The caller closes the sheet. */
  onSaved: (saved: JiraBoard) => void;
}) {
  const { reload } = useJiraContext();
  const mounted = useMountedRef();
  const nextKey = useRef(0);
  const [checks] = useState(() => createLimiter(JIRA_JQL_CHECKS_AT_ONCE));
  const [name, setName] = useState(board?.name ?? '');
  const [interval, setSyncInterval] = useState<SyncInterval>(board?.interval ?? DEFAULT_JIRA_INTERVAL);
  const [roots, setRoots] = useState<string[]>(board?.roots ?? []);
  const [summaries, setSummaries] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [rows, setRows] = useState<QueryRowState[]>(() => (board?.queries ?? []).map((q) => ({ key: nextKey.current++, ...q })));
  const [pickingProject, setPickingProject] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // The in-flight guard, `busy` and the rendered error are `useAction`'s (#642): a hand-rolled `busy` state cannot stop a second click dispatched before React
  // re-renders, and every create POST mints a fresh board id, so a fast double-click on Create wrote two identical boards. `busy` is a boolean there, so
  // which action is in flight — for the `saving…` / `deleting…` words — is `doing`, set just before each `run`.
  const { busy, error, run } = useAction();
  const [doing, setDoing] = useState<'save' | 'delete'>('save');

  const ready = name.trim() !== '' && (roots.length > 0 || rows.length > 0);

  // The edited board's roots' summaries, from its cached list — once, at mount, like every other seed here (see the header's Roots bullet). A pick made
  // before this answers keeps the summary it brought: the cache only fills keys the map does not hold yet.
  const boardId = board?.id ?? null;
  useEffect(() => {
    if (boardId === null) return;
    const request = new AbortController();
    void (async () => {
      try {
        const parsed = await fetchJiraBoardIssuesFor(boardId, request.signal);
        if (request.signal.aborted || parsed === null) return;
        setSummaries((prev) => {
          const next = new Map(prev);
          for (const i of parsed.issues) if (!next.has(i.key)) next.set(i.key, i.summary);
          return next;
        });
      } catch {
        // Silent: the rows read their keys, as they did before this answered. A sheet closed first lands here too, through the abort.
      }
    })();
    return () => request.abort();
  }, [boardId]);

  const addRoot = (picked: JiraIssue): void => {
    setRoots((rs) => (rs.includes(picked.key) ? rs : [...rs, picked.key]));
    setSummaries((prev) => new Map(prev).set(picked.key, picked.summary));
  };

  const addRow = (preset: JiraQueryPreset, projectKey?: string): void => {
    const fill = (s: string): string => (projectKey === undefined ? s : s.split('<KEY>').join(projectKey));
    setRows((rs) => [...rs, { key: nextKey.current++, id: null, label: fill(preset.label), jql: fill(preset.jql) }]);
  };
  const patchRow = (key: number, patch: Partial<Pick<QueryRowState, 'label' | 'jql'>>): void =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  // No hand-rolled guard here: `useAction`'s ref is assigned and read in the same synchronous turn, so a second click in one tick is dropped (bug-19, #642).
  // Every failure is thrown as the sentence the sheet shows, so `useAction`'s `errorMessage` renders it unchanged. `doing` is set as the thunk's FIRST
  // statement, never before `run`: `run` calls the thunk synchronously only once its guard has accepted the call, so a click the guard drops cannot relabel the
  // action that IS in flight (`deleting…` over a save that then closes the sheet, nothing deleted). The delete Confirm is held while a save is out, and closes
  // only once its own delete has started (#1043).
  const save = (): void => {
    run(
      async () => {
        setDoing('save');
        const saved = await saveJiraBoard({
          id: board?.id ?? null,
          name,
          interval,
          roots,
          queries: rows.map((r) => ({ id: r.id, label: r.label, jql: r.jql }))
        });
        // A landed save reloads the status even when the page under the sheet was left while it was in flight: the write happened, and the card under the
        // sheet would otherwise read the pre-save board until the next status poll — which, for a page of `off` boards, is never (the reason the route waits for the sweep at all).
        // Called inside the thunk, so the reload stays tied to the write rather than to whether the sheet is still mounted.
        reload();
        return saved;
      },
      // `useAction` calls its handlers after unmount too, and a sheet unmounted mid-save must not hand its caller a board to close it again.
      {
        onSuccess: (saved) => {
          if (mounted.current) onSaved(saved);
        }
      }
    );
  };

  const remove = (): void => {
    if (board === null) return;
    const started = run(
      async () => {
        setDoing('delete');
        await deleteJiraBoard(board.id);
        // Reloaded even if the sheet is already gone, for the reason Save gives.
        reload();
      },
      {
        onSuccess: () => {
          if (mounted.current) onClose();
        }
      }
    );
    if (started) setConfirming(false);
  };

  const unresolved = JIRA_QUERY_PRESETS.find((p) => p.label.includes('<KEY>'));

  return (
    <FormSheet
      label={board === null ? 'New board' : `Edit board ${board.name}`}
      title={
        <>
          <span className="sheet-kicker">{board === null ? 'new board' : 'edit board'}</span>
          <span className="sheet-title">{board === null ? 'New board' : board.name}</span>
        </>
      }
      busy={busy}
      onClose={onClose}
      footer={
        <div className="jira-sheet-foot">
          <div className="jira-sheet-actions">
            {board !== null &&
              (confirming ? (
                <Confirm
                  label="Delete board"
                  testId="jira-board-delete"
                  acceptLabel="Delete"
                  dismissLabel="Keep"
                  held={busy ? REQUEST_IN_FLIGHT : null}
                  onAccept={remove}
                  onDismiss={() => setConfirming(false)}
                >
                  Delete {board.name}? Its roots and queries go from this machine; Jira is untouched.
                </Confirm>
              ) : (
                <Chip size={28} variant="danger" disabled={busy} onClick={() => setConfirming(true)}>
                  {busy && doing === 'delete' ? 'deleting…' : 'Delete board'}
                </Chip>
              ))}
            <span className="jira-sheet-note">{board === null ? 'polled right after you create it' : 'polled again right after you save'}</span>
            <Chip size={28} variant="flat" disabled={busy} onClick={onClose}>
              Cancel
            </Chip>
            <Chip
              size={28}
              variant="ink"
              disabled={!ready || busy}
              title={ready ? undefined : 'needs a name and at least one root or query'}
              onClick={save}
            >
              {busy && doing === 'save' ? 'saving…' : board === null ? 'Create board' : 'Save'}
            </Chip>
          </div>
          {error !== null && (
            <div className="jira-sheet-error" role="alert">
              {error}
            </div>
          )}
        </div>
      }
    >
      <fieldset className="jira-sheet-fields" disabled={busy}>
        <section className="jira-sheet-sec" aria-label="Name & sync">
          <SettingsRow name="Name" hint="how the picker and this page call it">
            <input className="set-text jira-sheet-name" type="text" aria-label="Board name" value={name} onChange={(e) => setName(e.target.value)} />
          </SettingsRow>
          <SettingsRow name="Sync interval" hint="how often this machine asks Jira for this board">
            <Segmented skin="pill" label="Sync interval" value={interval} options={INTERVAL_OPTIONS} onChange={setSyncInterval} />
          </SettingsRow>
        </section>

        <section className="jira-sheet-sec" aria-label="Roots">
          <h4 className="jira-sheet-sec-title">Roots</h4>
          <p className="jira-sheet-why">
            An epic, story or task to follow with everything under it — three levels deep, so an epic brings its stories and their subtasks.
          </p>
          {roots.length === 0 ? (
            <p className="jira-sheet-empty">No roots yet — search below to add one. A board needs at least one root or one query.</p>
          ) : (
            roots.map((key) => (
              <div key={key} className="jira-sheet-root">
                <span className="jira-sheet-key">{key}</span>
                {summaries.has(key) && <span className="jira-sheet-match-summary">{summaries.get(key)}</span>}
                <button type="button" className="jira-sheet-x" aria-label={`Remove ${key}`} onClick={() => setRoots((rs) => rs.filter((r) => r !== key))}>
                  ×
                </button>
              </div>
            ))
          )}
          <RootSearch roots={roots} onPick={addRoot} />
        </section>

        <section className="jira-sheet-sec" aria-label="Queries">
          <h4 className="jira-sheet-sec-title">Queries</h4>
          <p className="jira-sheet-why">
            JQL, run as you on every poll. Start from a preset or write your own; the line under each one is Jira&apos;s answer, checked when you stop typing.
          </p>
          <div className="jira-sheet-presets">
            {JIRA_QUERY_PRESETS.map((preset) =>
              preset === unresolved && pickingProject ? (
                <ProjectPick key={preset.chip} projects={projects} onPick={(k) => {
                    setPickingProject(false);
                    addRow(preset, k);
                  }} />
              ) : (
                <Chip key={preset.chip} size={28} onClick={() => {
                    if (preset === unresolved) setPickingProject(true);
                    else addRow(preset);
                  }}>
                  {`+ ${preset.chip}`}
                </Chip>
              )
            )}
            <Chip size={28} onClick={() => addRow(JIRA_CUSTOM_QUERY)}>
              {`+ ${JIRA_CUSTOM_QUERY.chip}`}
            </Chip>
          </div>
          {rows.length === 0 && <p className="jira-sheet-empty">No queries yet.</p>}
          {rows.map((row) => (
            <QueryRow
              key={row.key}
              row={row}
              checks={checks}
              onChange={(patch) => patchRow(row.key, patch)}
              onRemove={() => setRows((rs) => rs.filter((r) => r.key !== row.key))}
            />
          ))}
        </section>
      </fieldset>
    </FormSheet>
  );
}

/**
 * The `Unresolved in a project…` chip's `Select`, drawn in the chip's place while open. Its first option is a placeholder so that picking the first
 * real project is a change; a pick adds the row and puts the chip back. The list is `JiraSetupView`'s one read; while it is still loading the `Select` is
 * disabled, and a failed read says so rather than offering an empty list that reads as "no projects".
 */
function ProjectPick({ projects, onPick }: { projects: JiraProjectList; onPick: (key: string) => void }) {
  if (projects.error !== null) return <span className="jira-sheet-error">{projects.error}</span>;
  const options = [
    { value: '', label: projects.list === null ? 'loading projects…' : 'pick a project…' },
    ...(projects.list ?? []).map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` }))
  ];
  return <Select label="Project" value="" options={options} disabled={projects.list === null} onChange={(k) => k !== '' && onPick(k)} />;
}

/**
 * The roots search: a field and, once Jira has answered for its text, a `Popover` of the matches (key and summary). The request carries the field's text,
 * trimmed and URL-encoded, `JIRA_ROOT_SEARCH_DEBOUNCE_MS` after the last keystroke; a blank field sends nothing. Only the newest request may write — a slow
 * answer for `pa` must not replace the list for `pay` — so the effect's cleanup ABORTS the one that is out when the text changes or the sheet closes (#882):
 * the browser frees the connection, and an aborted request writes nothing here, not even the failure line `searchJira` words it as.
 *
 * A refusal (Jira's 400 on a reserved character is the server's 409, spec §5) is the server's sentence under the field, with no popover. A request that gets
 * no answer at all (the server down, the network gone) closes the popover the same way (#808): the matches still up belong to the last term that answered, and
 * leaving them pickable under the failure line would add an issue the new term never found.
 *
 * The popover's anchor is the field's wrapper, so a press in the field does not count as "outside" and typing on keeps the list up; Escape closes the list
 * first, then (a second press) the sheet.
 */
function RootSearch({ roots, onPick }: { roots: readonly string[]; onPick: (picked: JiraIssue) => void }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [matches, setMatches] = useState<JiraIssue[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const term = text.trim();
    if (term === '') {
      setMatches(null);
      setError(null);
      setOpen(false);
      return;
    }
    const request = new AbortController();
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const answer = await searchJira(term, request.signal);
          if (request.signal.aborted) return;
          if (!answer.ok) {
            setError(answer.error);
            setOpen(false);
            return;
          }
          setError(null);
          // Malformed rows were dropped by `searchJira`'s guard, so the list renders only rows with a string key and summary (#822).
          setMatches(answer.issues);
          setOpen(true);
        } catch (e) {
          // `searchJira` throws only for no answer at all, with its own sentence (#822); the popover closes with it (#808). An abort lands here too.
          if (request.signal.aborted) return;
          setError((e as Error).message);
          setOpen(false);
        }
      })();
    }, JIRA_ROOT_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [text]);

  const pick = (picked: JiraIssue): void => {
    onPick(picked);
    setText('');
  };

  return (
    <div className="jira-sheet-search" ref={wrap}>
      <input
        className="set-text jira-sheet-search-field"
        type="text"
        aria-label="Search issues"
        placeholder="a key, or words from the summary"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {error !== null && <div className="jira-sheet-error">{error}</div>}
      {open && matches !== null && (
        <Popover label="Matches" width={420} anchor={wrap} onClose={() => setOpen(false)}>
          {matches.length === 0 ? (
            <p className="jira-sheet-empty">no matches</p>
          ) : (
            matches.map((m) => {
              const already = roots.includes(m.key);
              return (
                <button key={m.key} type="button" className="jira-sheet-match" disabled={already} onClick={() => pick(m)}>
                  <span className="jira-sheet-key">{m.key}</span>
                  <span className="jira-sheet-match-summary">{m.summary}</span>
                  {already && <span className="jira-sheet-match-meta">already a root</span>}
                </button>
              );
            })
          )}
        </Popover>
      )}
    </div>
  );
}

type Check = { kind: 'idle' } | { kind: 'checking' } | { kind: 'ok'; count: number; at: string } | { kind: 'bad'; message: string; at: string };

/**
 * One query row: label, JQL, and the check line — `GET /api/jira/jql/check` for the row's JQL, `JIRA_JQL_CHECK_DEBOUNCE_MS` after the last edit (so three
 * keystrokes 100 ms apart are ONE request), and again for a row that arrives with JQL (a preset, or an edited board's stored query), so every row says
 * whether Jira accepts it before Save is pressed. `4 issues match · checked 3 s ago` (the age through `pollAge`), or Jira's parse message in red — the
 * server folds a parse error and the count call's refusal of an unbounded query into one `{ ok: false, message }` (spec §5). A refused CHECK (400, 503) is
 * red too, with the server's sentence: a line that said nothing then would read as a JQL nobody had looked at. An edit, the row's removal and the sheet's close
 * each abort the check that is out (#882), and an aborted check changes nothing on the line: it stays `checking…` until the new text's own check answers.
 *
 * The check goes out through the sheet's limiter (`checks`, #1141). The row's first check waits in the sheet's order; one after an edit goes before the rows that
 * wait, because the person who just stopped typing is looking at this line. `checking…` covers the wait as well as the request: to the reader both are "not
 * known yet", and a line that said nothing would read as a JQL nobody had looked at. A row edited or removed while it waits sends nothing.
 */
function QueryRow({
  row,
  checks,
  onChange,
  onRemove
}: {
  row: QueryRowState;
  checks: Limiter;
  onChange: (patch: Partial<Pick<QueryRowState, 'label' | 'jql'>>) => void;
  onRemove: () => void;
}) {
  const [check, setCheck] = useState<Check>({ kind: 'idle' });
  const now = useNow(check.kind === 'ok' || check.kind === 'bad', 1_000);
  // Whether this row's JQL was ever edited in this sheet. Compared with the text it arrived with rather than counted by effect runs, which StrictMode doubles.
  const arrived = useRef(row.jql);
  const edited = useRef(false);

  useEffect(() => {
    if (row.jql !== arrived.current) edited.current = true;
    const jql = row.jql.trim();
    if (jql === '') {
      setCheck({ kind: 'idle' });
      return;
    }
    const request = new AbortController();
    const timer = setTimeout(() => {
      setCheck({ kind: 'checking' });
      void (async () => {
        try {
          const answer = await checks.run(() => checkJql(jql, request.signal), { signal: request.signal, ahead: edited.current });
          // An abort that reached the request comes back as `checkJql`'s `bad` sentence, which is about no JQL anybody is still looking at.
          if (request.signal.aborted) return;
          setCheck({ ...answer, at: new Date().toISOString() });
        } catch {
          // `checkJql` never rejects, so this is the limiter dropping a check that was aborted while it waited: nothing was sent, and nothing is said.
        }
      })();
    }, JIRA_JQL_CHECK_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [row.jql, checks]);

  const checked = (at: string): string => `checked ${pollAge(at, now) ?? '0 s'} ago`;

  return (
    <div className="jira-sheet-query">
      <div className="jira-sheet-query-head">
        <input className="set-text" type="text" aria-label="Query label" value={row.label} onChange={(e) => onChange({ label: e.target.value })} />
        <button type="button" className="jira-sheet-x" aria-label={`Remove query ${row.label}`} onClick={onRemove}>
          ×
        </button>
      </div>
      <textarea
        className={check.kind === 'bad' ? 'sheet-prompt jira-sheet-jql bad' : 'sheet-prompt jira-sheet-jql'}
        aria-label="JQL"
        rows={2}
        value={row.jql}
        onChange={(e) => onChange({ jql: e.target.value })}
      />
      {check.kind === 'checking' && <div className="jira-sheet-check">checking…</div>}
      {check.kind === 'ok' && (
        <div className="jira-sheet-check ok">{`${check.count} ${check.count === 1 ? 'issue matches' : 'issues match'} · ${checked(check.at)}`}</div>
      )}
      {check.kind === 'bad' && (
        <div className="jira-sheet-check bad">
          <span>{check.message}</span>
          <span className="jira-sheet-check-when">{checked(check.at)}</span>
        </div>
      )}
    </div>
  );
}
