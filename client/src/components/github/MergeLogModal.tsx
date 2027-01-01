import { useEffect, useRef, useState, type ReactNode } from 'react';

import { Chip } from '../ui/Chip';
import { Figure, FigureStrip } from '../ui/Figure';
import { Modal } from '../ui/Modal';
import { Pill } from '../ui/Pill';
import { Segmented } from '../ui/Segmented';
import { Select } from '../ui/Select';
import { Sheet, SheetHead } from '../ui/Sheet';
import { useTimeZone } from '../../hooks/TimeZoneContext';
import { usePrMergeLog } from '../../hooks/usePrMergeLog';
import { logView, sameRepo, uniqueRepos } from '../../lib/pr-merge';
import { repoShortName } from '../../lib/pr-layouts';
import type { PillTone } from '../../lib/tones';
import { zonedDatedClock } from '../../lib/time-zone';
import type { PrMergeLogEntry, PrMergeOutcome } from '../../../../shared/types';

const PAGE = 20;

const TONES: Record<PrMergeOutcome, PillTone> = { merged: 'done', updated: 'neutral', 'needs you': 'bad', 'not read': 'warn' };

const FILTERS: { value: 'all' | PrMergeOutcome; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'needs you', label: 'Needs you' },
  { value: 'merged', label: 'Merged' },
  { value: 'updated', label: 'Updated' },
  { value: 'not read', label: 'Not read' }
];

/**
 * The merge log (`.claude/DESIGN.md` §8.11): what unattended merging did, in `ui/Modal`'s tall single shape. Mounted only while open, which is what makes
 * both filters and the page size start over on every opening and keeps the log's read off the page otherwise.
 *
 * **A filter change moves nothing but the rows.** The panel has one height, the bar and the figures stand above the list, and a change goes back to the first
 * page and to the top of the scroll. What is offered is decided by the whole log, not the picked repo, so picking one cannot add or drop a segment.
 *
 * `openedSeen` is the newest number this device had seen when the chip was pressed: rows above it are drawn first, as new, until the modal closes. `null` is
 * a device that had stored nothing, which draws none as new.
 */
export function MergeLogModal({
  openedSeen,
  markSeen,
  now,
  onClose
}: {
  openedSeen: number | null;
  markSeen: (seq: number) => void;
  now: number;
  onClose: () => void;
}) {
  const { log, error } = usePrMergeLog();
  const { zone } = useTimeZone();
  const [repo, setRepo] = useState('all');
  const [outcome, setOutcome] = useState<'all' | PrMergeOutcome>('all');
  const [shown, setShown] = useState(PAGE);
  const root = useRef<HTMLDivElement>(null);

  /** Every filter change: back to the first page, and the scroller (the shell's body, this element's parent) to its top. */
  const restart = (): void => {
    setShown(PAGE);
    const scroller = root.current?.parentElement;
    if (scroller) scroller.scrollTop = 0;
  };

  const lastRun = log?.lastRun ?? null;
  // A state or log file that cannot be read answers as never run with its reason, which takes the one line's place. No `lastRun` alone is not "never run": the
  // script logs each write as it makes it and records the run at its end, so a first run, and a killed one, leave entries with no finished run.
  const unread = log !== null && (log.error !== null || (lastRun === null && log.entries.length === 0));
  const sub =
    log === null
      ? undefined
      : lastRun === null
        ? unread
          ? 'never run'
          : 'no finished run on record'
        : `last run ${zonedDatedClock(Date.parse(lastRun.at), now, zone)} · ${lastRun.repos} ${lastRun.repos === 1 ? 'repo' : 'repos'}`;
  const view = log === null || unread ? null : logView({ entries: log.entries, needs: log.needs, repo, outcome, shown, seenSeq: openedSeen, now });
  // What this log read has drawn counts as seen. Never the status read's newest, which can be ahead: closing then would lose an entry nobody was shown.
  const drawn = view === null ? null : (log?.entries[0]?.seq ?? null);
  useEffect(() => {
    if (drawn !== null) markSeen(drawn);
  }, [drawn, markSeen]);

  // One choice per repo, whatever its spellings, under the newest entry's. A pick stays on its repo when a newer entry brings another spelling.
  const logged = log === null ? [] : uniqueRepos([...log.entries.map((e) => e.repo), ...(repo === 'all' ? [] : [repo])]);
  const repos = [...logged].sort();
  const picked = repo === 'all' ? 'all' : (repos.find((r) => sameRepo(r, repo)) ?? repo);
  // Every repo the modal can name, whatever is picked, so a pick never changes what a repo is called. The needs list counts: its line names one too.
  const named = log === null ? [] : uniqueRepos([...repos, ...log.needs.map((n) => n.repo)]);
  // The listed spelling is what gets shortened: `repoShortName` compares exactly.
  const short = (full: string): string => repoShortName(named.find((r) => sameRepo(r, full)) ?? full, named);
  const offerNotRead = outcome === 'not read' || (log?.entries.some((e) => e.outcome === 'not read') ?? false);

  const row = (e: PrMergeLogEntry) => (
    <tr key={e.seq}>
      <td className="mlog-t">
        <time dateTime={e.at}>{zonedDatedClock(Date.parse(e.at), now, zone)}</time>
      </td>
      <td className="mlog-o">
        <Pill tone={TONES[e.outcome]}>{e.outcome}</Pill>
      </td>
      <td className="mlog-r" title={e.repo}>
        {short(e.repo)}
      </td>
      <td className="mlog-n">
        {e.number !== null && (
          <a className="prs-num" href={`https://github.com/${e.repo}/pull/${e.number}`} target="_blank" rel="noreferrer">
            #{e.number}
          </a>
        )}
      </td>
      <td className="watchdog-table-detail mlog-d">
        {e.title}
        {e.reason !== '' && <span className="mlog-why">{e.reason}</span>}
      </td>
    </tr>
  );
  const divider = (key: string, children: ReactNode) => (
    <tr key={key} className="mlog-div">
      <th colSpan={5} scope="rowgroup">
        {children}
      </th>
    </tr>
  );
  const line = (text: string) => <span className="mlog-fig-line">{text}</span>;
  const longest = view?.stats.needs.longest ?? null;

  return (
    <Modal label="Merge log" tall head={<SheetHead title="Merge log" sub={sub} />} onClose={onClose}>
      <div className="mlog" ref={root}>
        {view !== null && (
          <div className="mlog-bar">
            <Select
              label="Repo"
              title={picked === 'all' ? undefined : picked}
              value={picked}
              options={[{ value: 'all', label: 'All repos' }, ...repos.map((r) => ({ value: r, label: short(r) }))]}
              onChange={(v) => {
                setRepo(v);
                restart();
              }}
            />
            <div className="prs-list-show">
              <Segmented<'all' | PrMergeOutcome>
                label="Outcome"
                skin="track"
                value={outcome}
                options={FILTERS.filter((f) => f.value !== 'not read' || offerNotRead).map((f) => ({ ...f, count: view.counts[f.value], countMax: view.most[f.value] }))}
                onChange={(v) => {
                  setOutcome(v);
                  restart();
                }}
              />
            </div>
          </div>
        )}
        <div className="mlog-content">
          {error !== null && (
            <p className="prs-status prs-status-error mlog-note" role="alert">
              {`${log === null ? 'log unavailable' : 'refresh failed'} — ${error}`}
            </p>
          )}
          {log === null && error === null && <p className="mlog-none">loading…</p>}
          {unread && (
            <Sheet as="section" className="mlog-card">
              <p className="mlog-none">
                {log?.error ?? (
                  <>
                    No run yet. A run starts from a scheduled job running <code>pr-merge</code>, or by hand.
                  </>
                )}
              </p>
            </Sheet>
          )}
          {view !== null && (
            <>
              <FigureStrip cols={3} compact className="mlog-figs">
                <Figure
                  testId="mlog-fig-needs"
                  label="needs you"
                  value={view.stats.needs.count}
                  unit={view.stats.needs.count === 1 ? 'PR' : 'PRs'}
                  tone={view.stats.needs.count > 0 ? 'bad' : 'ink'}
                  line={
                    longest === null ? (
                      line('nothing is stuck')
                    ) : (
                      <span className="mlog-fig-line mlog-fig-need" title={`${longest.repo} #${longest.number}`}>
                        <span className="mlog-fig-repo">{short(longest.repo)}</span> <span className="mlog-fig-num">#{longest.number}</span>
                      </span>
                    )
                  }
                />
                <Figure testId="mlog-fig-day" label="last 24 h" value={view.stats.day.merged} unit="merged" line={line(`${view.stats.day.updated} updated`)} />
                <Figure testId="mlog-fig-week" label="last 7 days" value={view.stats.week.merged} unit="merged" line={line(`${view.stats.week.updated} updated`)} />
              </FigureStrip>
              <Sheet as="section" className="mlog-card">
                <table className="watchdog-table">
                  <colgroup>
                    <col className="t" />
                    <col className="o" />
                    <col className="r" />
                    <col className="n" />
                    <col />
                  </colgroup>
                  <tbody>
                    {view.fresh.length > 0 &&
                      divider(
                        'new',
                        <>
                          <span className="mlog-dot" aria-hidden="true" />
                          New since you last looked
                        </>
                      )}
                    {view.fresh.map(row)}
                    {view.fresh.length > 0 && view.earlier.length > 0 && divider('earlier', 'Earlier')}
                    {view.earlier.map(row)}
                    {view.total === 0 && (
                      <tr>
                        <td className="mlog-d" colSpan={5}>
                          Nothing in the log matches.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
                <div className="mlog-more">
                  {view.total > PAGE && (
                    <>
                      {shown < view.total && (
                        <Chip size={28} onClick={() => setShown((n) => n + PAGE)}>
                          Load more
                        </Chip>
                      )}
                      <span className="mlog-why">{`${Math.min(shown, view.total)} of ${view.total}`}</span>
                    </>
                  )}
                </div>
              </Sheet>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
