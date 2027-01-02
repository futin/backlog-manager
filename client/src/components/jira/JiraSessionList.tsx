import { useMemo, type MouseEvent, type ReactNode } from 'react';

import { useJiraContext } from '../../hooks/JiraContext';
import { useJiraSessionsContext } from '../../hooks/JiraSessionsContext';
import { useJiraListFilters } from '../../hooks/useJiraListFilters';
import { useTimeZone } from '../../hooks/TimeZoneContext';
import { useAction } from '../../hooks/useAction';
import { useNarrow } from '../../hooks/useNarrow';
import { useResizableTable } from '../../hooks/useResizableTable';
import { openDesktopJira } from '../../lib/jira-api';
import { runChipState, runStatus } from '../../lib/jira-actions';
import { knownSkills } from '../../lib/jira-config';
import { type JiraChildrenIndex } from '../../lib/jira-lanes';
import {
  LIST_CHIPS,
  DEFAULT_LIST_WINDOW,
  LIST_WINDOWS,
  applyListFilters,
  buildListRows,
  forLabel,
  rowOpens,
  sessionsEmptyTitle,
  sessionsUnreadLine,
  startedLabel,
  type ListChip,
  type ListRow,
  type ListWindow
} from '../../lib/jira-list';
import { openButtons, runLabel, stripTitle, surfaceWord } from '../../lib/jira-sessions';
import type { JiraPage } from '../../lib/jira-page';
import { browserPlatform, fullPageTitle, pageClickProps, wantsPage, wantsPageAux } from '../../lib/open-intent';
import { projectLabel } from '../../lib/project-label';
import { sessionTone } from '../../lib/tones';
import { pollAge } from '../../lib/tracker';
import { STATE_LABEL } from '../../../../shared/jira-sessions';
import { TABLE_COLUMNS } from '../../../../shared/table-columns';
import type { JiraAction, JiraIssue, JiraLiveSession } from '../../../../shared/types';
import { FilterBar, FilterSection } from '../FilterBar';
import { Chip } from '../ui/Chip';
import { Segmented } from '../ui/Segmented';
import { JiraRunMenu } from './JiraRunMenu';
import { SessionOpen } from './SessionOpen';

const SESSION_COLUMN_KEYS = TABLE_COLUMNS['jira-sessions'].map((tableColumn) => tableColumn.key);
const NO_LIVE: Readonly<Record<string, JiraLiveSession>> = {};

const CHIP_LABEL: Record<ListChip, string> = { all: 'All', 'needs-you': 'Needs you', working: 'Working', ended: 'Ended' };

/**
 * JiraSessionList — the Sessions page's table (it was the Board page's List view until the Sessions-page spec): one row per session, live above ended (Jira sessions spec §7.2, C7; DESIGN.md §8.9.1). It is the same sessions
 * the deck draws, as a table a person can scan, filter and search — and the only place a session on a ticket off the board, or one that has ended, is a row.
 *
 * **It draws what `lib/jira-list.ts` derived** — which sessions are in scope, which ended rows the window hides, the counts and both orders — and holds no
 * copy of any. The page hands in the loaded list's `issues`, the band's search text and the lanes' `childrenOf`; everything else it reads from the shell
 * (`useJiraContext`: the Starting reservations, the skills, the site) and from the ONE sessions answer (`useJiraSessionsContext` — this view starts no poll of
 * its own, so the List, the deck and `Run ▾` can never disagree for a tick). The List's own filters are `hooks/useJiraListFilters`'s, shared with the rail
 * badge (C4), which sets `needs-you` and All tickets from outside the page.
 *
 * **The bar.** Four chips with their counts (All, Needs you, Working, Ended — each count is what the chip WOULD show under the other filters, so a pressed
 * chip does not shrink its neighbours), the Filters popover (Repository, Run, the window for ended rows — 24 h, 7 d, 30 d, All; live rows are never hidden by age — and the
 * All tickets toggle that widens the scope from the picked board's tickets to every linked one.
 *
 * **The row.** State · Ticket · Run · Repo and branch · Where · Model · Context · Started · For · Open. The ticket cell is the type glyph, the key and the
 * summary as a button that opens Detail (§8.9.2) — with the lanes' `childrenOf` for a ticket on the board, and none for one drawn from its link's snapshot,
 * which has no lanes to hand the Children tree. A row in scope only as the parent of a board sub-task (`row.via`, `lib/jira-list.ts`) adds `· via <SUB-TASK>`
 * after its key in `jira-list-mark`'s quiet ink, so the person sees why their parent-story session sits on a board that does not hold the story.
 * **The whole row opens Detail too** (`rowOpens`): a summary-only target read as plain text until hovered, so
 * nobody found it. The summary button stays the keyboard's way in — a `tr` takes no focus — and a click on any control inside the row (`Open`, `Reopen`,
 * `Run ▾` and its panel, which is drawn inside the cell, not in a portal) is that control's alone, as is a click that ends a text selection.
 * A row that needs a person wears the amber wash the deck's strip does; an ended row is set in the quiet ink.
 * **Open** is the deck's: `openButtons(..., { wide: false })` through `SessionOpen.tsx`'s `OpenChip`, so C2's Desktop rule lives in one place and its refusal draws
 * in the alert line under the table. An ended row's is `Reopen` — and `Run ▾`, but ONLY while `runChipState` is not `live` (no Starting reservation and no
 * live `run` link on the ticket that is not quiet — the quiet-only Run gate): a Start there is exactly what the server would refuse. A Starting row has no
 * buttons, because every one needs a session id.
 *
 * **Sessions nobody has read are not no sessions** (#1025): while no answer is held, `sessionsUnreadLine` stands where the empty title would and the foot counts
 * nothing. A Starting row is still drawn under it, since the status knows that one.
 */
export function JiraSessionList({
  issues,
  search,
  now,
  childrenOf,
  onOpenIssue,
  onOpenPage,
  onRun,
  unavailable,
  boardName,
  onOpenJiraPage
}: {
  /** The picked board's loaded list — every issue, folded or not. */
  issues: readonly JiraIssue[];
  search: string;
  now: number;
  childrenOf: JiraChildrenIndex;
  onOpenIssue: (issue: JiraIssue, childrenOf: JiraChildrenIndex | null) => void;
  /** A row's Cmd-, Ctrl- or middle-click: the ticket page on that issue (Jira detail tabs spec §2.3). */
  onOpenPage?: (issue: JiraIssue) => void;
  onRun: (issue: JiraIssue, action: JiraAction) => void;
  /**
   * What the board cannot give (the Jira settings unreadable, no board, still loading, load failed), or `null`. The bar and the link-store warning draw whatever
   * this is, so `All tickets` stays reachable; the body under them gives way to this line while `All tickets` is off — with it on, the table is scoped to
   * every linked ticket and needs no board (spec C8), so the prop is ignored.
   */
  unavailable: ReactNode | null;
  /** The picked board's name, for the empty state's title (`No sessions on <board> …`). */
  boardName: string;
  /** The empty state's way back to the board. */
  onOpenJiraPage: (p: JiraPage) => void;
}) {
  const { data, config } = useJiraContext();
  const { data: payload, error: sessionsError } = useJiraSessionsContext();
  const { zone } = useTimeZone();
  const [want, setFilters] = useJiraListFilters();
  const handover = useAction();
  const { tableProps, headerProps, handle } = useResizableTable('jira-sessions', SESSION_COLUMN_KEYS);
  const live = data?.live ?? NO_LIVE;
  const skills = knownSkills(config);
  const site = data?.site ?? '';

  const board = useMemo(() => new Map(issues.map((i) => [i.key, i])), [issues]);
  // Rebuilt on the payload, the status and the scope — never on `now`, so the minute tick re-ages the rows without rebuilding them.
  const rows = useMemo(() => buildListRows(payload, live, board, want.allTickets, site), [payload, live, board, want.allTickets, site]);
  const view = useMemo(() => applyListFilters(rows, want, search, skills, now), [rows, want, search, skills, now]);
  const { filters } = view;

  const total = view.live.length + view.ended.length;
  const scoped = unavailable === null || filters.allTickets;
  const unread = sessionsUnreadLine(payload, sessionsError);
  const saveError = payload?.saveError ?? null;
  // What FilterBar's badge counts: the popover's own four, never the chip (it has its own control) and never the search.
  const nonDefaults = [filters.repo !== null, filters.run !== null, filters.window !== DEFAULT_LIST_WINDOW, filters.allTickets].filter(Boolean).length;
  // Nothing the empty title leaves unsaid is narrowing the page. The title is a claim about the board ("No sessions on <board> in the last 7 days"), and it names
  // the window and All tickets itself, so those two stay out of this; a Repository or a Run filter it does not name, so the page says `No sessions match` (#1141).
  const plain = filters.chip === 'all' && filters.repo === null && filters.run === null && search.trim() === '';
  return (
    <section className="jira-list" aria-label="Sessions">
      <div className="jira-list-bar">
        <Segmented<ListChip>
          skin="track"
          label="Show"
          value={filters.chip}
          options={LIST_CHIPS.map((c) => ({ value: c, label: CHIP_LABEL[c], count: view.counts[c] }))}
          onChange={(c) => setFilters({ chip: c })}
        />
        <FilterBar
          count={nonDefaults}
          onClear={() => setFilters({ repo: null, run: null, window: DEFAULT_LIST_WINDOW, allTickets: false })}
          showing={{ shown: total, total: rows.length }}
        >
          <FilterSection title="Repository">
            <div className="filter-bar-picks" role="group" aria-label="Repository">
              <Chip size={28} pressed={filters.repo === null} onClick={() => setFilters({ repo: null })}>
                All repos
              </Chip>
              {view.repos.map((r) => (
                <Chip key={r} size={28} pressed={filters.repo === r} onClick={() => setFilters({ repo: r })}>
                  {r}
                </Chip>
              ))}
            </div>
          </FilterSection>
          <FilterSection title="Run">
            <div className="filter-bar-picks" role="group" aria-label="Run">
              <Chip size={28} pressed={filters.run === null} onClick={() => setFilters({ run: null })}>
                Any run
              </Chip>
              {view.runs.map((r) => (
                <Chip key={r.value} size={28} pressed={filters.run === r.value} onClick={() => setFilters({ run: r.value })}>
                  {r.label}
                </Chip>
              ))}
            </div>
          </FilterSection>
          <FilterSection title="Ended within">
            <div className="filter-bar-picks" role="group" aria-label="Ended within">
              {LIST_WINDOWS.map((w) => (
                <Chip key={w.value} size={28} pressed={filters.window === w.value} onClick={() => setFilters({ window: w.value })}>
                  {w.value === 'all' ? 'All' : w.label}
                </Chip>
              ))}
            </div>
          </FilterSection>
          <FilterSection title="Tickets">
            <div className="filter-bar-picks" role="group" aria-label="Tickets">
              <Chip size={28} pressed={filters.allTickets} title="Include sessions on tickets that are not on this board" onClick={() => setFilters({ allTickets: !filters.allTickets })}>
                All tickets
              </Chip>
            </div>
          </FilterSection>
        </FilterBar>
      </div>

      {/* The link store's last save failed: every row here is memory only, and a restart drops them and every unlink with them. A save that throws costs
          nothing else by contract, so this line is the one place that says so (2026-11-04: a store in the compose stack's read-only mount, never saved). */}
      {saveError !== null && (
        <p className="jira-list-warn" role="status" aria-label="Link store">
          Jira links are not being saved — a server restart will drop them. <span className="jira-list-warn-detail">{saveError.message}</span>
        </p>
      )}

      {scoped && unread !== null && <div className="board-empty">{unread}</div>}
      {!scoped ? (
        <div className="board-empty">{unavailable}</div>
      ) : unread !== null && total === 0 ? null : total === 0 && !plain ? (
        <div className="board-empty">No sessions match</div>
      ) : total === 0 ? (
        <div className="jira-list-empty">
          <h2 className="jira-list-empty-title">{sessionsEmptyTitle(boardName, filters.window, filters.allTickets)}</h2>
          <p className="jira-list-empty-line">Sessions started from this board&apos;s tickets show here.</p>
          <div className="jira-list-empty-ways">
            <Chip size={28} onClick={() => onOpenJiraPage('board')}>
              Go to the board
            </Chip>
            {filters.window !== '30d' && filters.window !== 'all' && (
              <Chip size={28} onClick={() => setFilters({ window: '30d' })}>
                Show 30 days
              </Chip>
            )}
          </div>
        </div>
      ) : (
        <div className="jira-list-frame">
          <div className="jira-list-scroll">
          <table className="jira-list-table" {...tableProps}>
            <thead>
              <tr>
                <th scope="col" {...headerProps('ticket')}>
                  Ticket
                  {handle('ticket')}
                </th>
                <th scope="col" {...headerProps('state')}>
                  State
                  {handle('state')}
                </th>
                <th scope="col" {...headerProps('run')}>
                  Run
                  {handle('run')}
                </th>
                <th scope="col" {...headerProps('repository')}>
                  Repository
                  {handle('repository')}
                </th>
                <th scope="col" {...headerProps('where')}>
                  Where
                  {handle('where')}
                </th>
                <th scope="col" {...headerProps('model')}>
                  Model
                  {handle('model')}
                </th>
                <th scope="col" {...headerProps('context')}>
                  Context
                  {handle('context')}
                </th>
                <th scope="col" {...headerProps('started')}>
                  Started
                  {handle('started')}
                </th>
                <th scope="col" {...headerProps('for')}>
                  For
                  {handle('for')}
                </th>
                <th scope="col" aria-label="Open" {...headerProps('open')} />
              </tr>
            </thead>
            {view.live.length > 0 && (
              <ListGroup title="Live" count={view.live.length}>
                {view.live.map((r) => (
                  <ListRowView
                    key={r.id}
                    row={r}
                    now={now}
                    zone={zone}
                    childrenOf={childrenOf}
                    onOpenIssue={onOpenIssue}
                    onOpenPage={onOpenPage}
                    onRun={onRun}
                    onHandover={(id) => handover.run(() => openDesktopJira(id))}
                  />
                ))}
              </ListGroup>
            )}
            {view.ended.length > 0 && (
              <ListGroup title="Ended" count={view.ended.length}>
                {view.ended.map((r) => (
                  <ListRowView
                    key={r.id}
                    row={r}
                    now={now}
                    zone={zone}
                    childrenOf={childrenOf}
                    onOpenIssue={onOpenIssue}
                    onOpenPage={onOpenPage}
                    onRun={onRun}
                    onHandover={(id) => handover.run(() => openDesktopJira(id))}
                  />
                ))}
              </ListGroup>
            )}
          </table>
          </div>
        </div>
      )}
      {handover.error !== null && (
        <p className="jira-modal-error" role="alert">
          {handover.error}
        </p>
      )}
      {scoped && unread === null && (
        <p className="jira-list-foot">
          {total} {total === 1 ? 'session' : 'sessions'}
          {filters.window !== 'all' && ` · ended sessions older than ${LIST_WINDOWS.find((w) => w.value === filters.window)?.label ?? ''} are hidden`}
          {!filters.allTickets && ' · this board only'}
        </p>
      )}
    </section>
  );
}

/** One group of the table: its own `<tbody>` so the header row and the rows under it stay one unit, and a header that says how many it holds. */
function ListGroup({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <tbody aria-label={title}>
      <tr className="jira-list-group">
        <th scope="rowgroup" colSpan={10}>
          {title} · {count}
        </th>
      </tr>
      {children}
    </tbody>
  );
}

function ListRowView({
  row,
  now,
  zone,
  childrenOf,
  onOpenIssue,
  onOpenPage,
  onRun,
  onHandover
}: {
  row: ListRow;
  now: number;
  zone: string;
  childrenOf: JiraChildrenIndex;
  onOpenIssue: (issue: JiraIssue, childrenOf: JiraChildrenIndex | null) => void;
  onOpenPage?: (issue: JiraIssue) => void;
  onRun: (issue: JiraIssue, action: JiraAction) => void;
  onHandover: (sessionId: string) => void;
}) {
  const { data, config } = useJiraContext();
  const { data: payload } = useJiraSessionsContext();
  const phone = useNarrow();
  const { issue, link, starting, state } = row;
  const sessionRow = link?.row ?? null;
  const tone = sessionTone(state);
  const age = row.ended ? null : pollAge(row.since, now);
  const pct = sessionRow?.contextPct;
  const model = sessionRow?.model ?? link?.model ?? null;
  const effort = sessionRow?.effort ?? link?.effort ?? null;
  const where = link === null ? null : surfaceWord(link, sessionRow);
  const run = link !== null ? runLabel(link, knownSkills(config)) : (starting?.name ?? '');
  const sessionId = link?.sessionId ?? null;
  const buttons = link !== null && sessionId !== null ? openButtons(link, sessionRow, state, { phone, wide: false }) : null;
  // The Run gate, read where the deck's and Detail's are: a Starting reservation or a live Run that is not quiet hides `Run ▾`; a quiet Run or a branch link does not.
  const canRun = row.ended && data !== null && runChipState(issue, runStatus(data, config), payload) !== 'live';
  // A Cmd-, Ctrl- or middle-click opens the ticket page instead of Detail (spec §2.3); the row's middle-click passes `rowOpens` as its click does, with no
  // selection to read, so one on `Open`, `Run ▾` or the title button stays that control's — the title button takes its own.
  const openModal = (): void => onOpenIssue(issue, row.onBoard ? childrenOf : null);
  const open = (e: MouseEvent): void => (onOpenPage !== undefined && wantsPage(e) ? onOpenPage(issue) : openModal());
  const onRowClick = (e: MouseEvent<HTMLTableRowElement>): void => {
    if (rowOpens(e.currentTarget, e.target, window.getSelection()?.toString() ?? '')) open(e);
  };
  const onRowAux = (e: MouseEvent<HTMLTableRowElement>): void => {
    if (onOpenPage !== undefined && wantsPageAux(e) && rowOpens(e.currentTarget, e.target, '')) onOpenPage(issue);
  };
  const pageTitle = onOpenPage === undefined ? undefined : fullPageTitle(browserPlatform());

  return (
    <tr
      className="jira-list-row ui-stripe"
      data-tone={tone}
      data-state={state}
      data-key={row.key}
      data-ended={row.ended ? 'true' : undefined}
      aria-label={`Session on ${row.key}`}
      title={pageTitle}
      onClick={onRowClick}
      onAuxClick={onRowAux}
    >
      <td className="jira-list-ticket">
        <span className="jira-list-key">
          {row.key}
          {row.via !== null && <span className="jira-list-mark">{` · via ${row.via}`}</span>}
        </span>
        <button
          type="button"
          className="jira-list-title"
          {...pageClickProps(openModal, onOpenPage && (() => onOpenPage(issue)))}
          title={pageTitle === undefined ? issue.summary : `${issue.summary}\n${pageTitle}`}
        >
          {issue.summary}
        </button>
      </td>
      <td className="jira-list-state" title={stripTitle(state)}>
        <div className="jira-list-flex">
          <span className="ui-stripe-dot" data-tone={tone} aria-hidden="true" />
          <span>{STATE_LABEL[state]}</span>
        </div>
      </td>
      <td className="jira-list-run" title={run === '' ? undefined : run}>{run}</td>
      <td className="jira-list-repo" title={row.branch !== null && row.branch !== '' ? `${projectLabel(row.repo)} · ${row.branch}` : projectLabel(row.repo)}>
        <span>{projectLabel(row.repo)}</span>
        {row.branch !== null && row.branch !== '' && <span className="jira-list-branch">{row.branch}</span>}
      </td>
      <td>{where ?? '—'}</td>
      <td title={effort ?? undefined}>{model ?? '—'}</td>
      <td className="jira-list-ctx">
        {pct === undefined ? (
          '—'
        ) : (
          <>
            <span className="jira-list-ctx-bar" aria-hidden="true">
              <i style={{ width: `${Math.min(Math.max(pct, 0), 100)}%` }} />
            </span>
            {Math.round(pct)}%
          </>
        )}
      </td>
      <td title={age === null ? startedLabel(row.startedAt, now, zone) : `${startedLabel(row.startedAt, now, zone)} · ${age}`}>
        {startedLabel(row.startedAt, now, zone)}
        {age !== null && <span className="jira-list-mark"> · {age}</span>}
      </td>
      <td>{forLabel(row, now)}</td>
      <td className="jira-list-open jira-list-act">
        <div className="jira-list-flex">
          {buttons !== null && sessionId !== null && (
            <SessionOpen issueKey={row.key} sessionId={sessionId} row={sessionRow} launch={link?.surface ?? null} state={state} buttons={buttons} onHandover={onHandover} />
          )}
          {canRun && <JiraRunMenu issue={issue} onPick={onRun} />}
        </div>
      </td>
    </tr>
  );
}
