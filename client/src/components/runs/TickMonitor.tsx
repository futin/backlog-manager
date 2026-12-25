import { useRef, useState } from 'react';

import { useNow } from '../../hooks/useNow';
import { useResizableTable } from '../../hooks/useResizableTable';
import { useTicks } from '../../hooks/useTicks';
import { formatDatedClock } from '../../lib/run-time';
import { sortTickProjects, tickActivity, tickStrip, ticksLast24h } from '../../lib/ticks';
import { Band } from '../ui/Band';
import { Chip } from '../ui/Chip';
import { Figure, FigureStrip } from '../ui/Figure';
import { Ledger } from '../ui/Ledger';
import { Pill } from '../ui/Pill';
import { Sheet, SheetHead } from '../ui/Sheet';
import { TABLE_COLUMNS } from '../../../../shared/table-columns';
import type { TickProject } from '../../../../shared/types';
import { useTimeZone } from '../../hooks/TimeZoneContext';

const TICK_COLUMN_KEYS = TABLE_COLUMNS['runs-ticks'].map((tableColumn) => tableColumn.key);

/**
 * Runs › Ticks (tick-breaker spec, "Client"; .claude/DESIGN.md §8.4 and §8.4.2) — the third Runs page, built as the Watchdog page is: its own `Band`
 * (`Runs · Ticks`, the `section · destination` convention the rail's tree sets), three figures, a sheet of per-project rows and a sheet of activity. It reads
 * what the breaker has decided, per project, and carries the ONE write the breaker needs a person for: Reset.
 *
 * Its one prop is where the policy chip goes. Unlike `WatchdogMonitor` it takes no runs, because nothing here joins another payload: `useTicks({ live: true })`
 * is the only source, and it mounts only while this page is open, so the 15 s poll runs exactly while someone is looking. `streak`, `halted` and `haltedSince`
 * arrive already derived by the server (the breaker rule lives in `tick-breaker.util.ts` and nowhere on the client), so no row below recomputes a verdict — it
 * prints one.
 *
 * Why Reset lives on this page and the policy does not: the threshold is edited in Runs › Settings › Backlog tick, and a second editor for the same number is a
 * second thing to keep in agreement, so the band carries a flat `Policy in Settings ›` chip that opens that page through
 * `onOpenTickSettings`, `RunsView`'s own mode switch, as the Watchdog page's twin does through its callback (#588). A mount with no callback draws no chip
 * (#883): a control that looks pressable and does nothing is worse than none. A Reset, by contrast, is an act on one project's history and has no home in a
 * settings card.
 *
 * The Reset button's two guards are this component's own, not the hook's. `useTicks.reset` is a bare awaited call; a double-click would fire two POSTs
 * (two stamps, `max(now, newest at)` each) unless the button is closed before the first settles — and `disabled` alone is a re-render away, so the in-flight
 * set is a REF read synchronously by the handler, with state only to draw the disabled button. A refusal is shown under the row it belongs to and no other,
 * so the component keeps one error per root, written from each call's OWN answer (`reset` resolves to its error, or `null`). The hook-wide `saveError` cannot
 * do that (#808): it is one slot for both writes, so with two Resets in flight the first to fail lands under whichever row was clicked last — and the Settings
 * card is now its only reader.
 *
 * Every row, figure and sheet is drawn from ONE payload, so a figure and the rows under it cannot disagree. The 24 h figure is the one reading that moves
 * with no new payload (a tick ages out of the window), so the clock is enabled at a minute — the cadence the figure's own resolution deserves. Every stamp
 * on the page is read against that same clock (`formatDatedClock`, #883): ticks are kept for weeks, so one that is not from today names its day.
 */
export function TickMonitor({ onOpenTickSettings }: { onOpenTickSettings?: () => void }) {
  const { zone } = useTimeZone();
  const { data, error, reset } = useTicks({ live: true });
  const now = useNow(true, 60_000);
  const { tableProps, headerProps, handle } = useResizableTable('runs-ticks', TICK_COLUMN_KEYS);

  // Synchronous guard first, drawn state second — see the header for why one cannot stand in for the other.
  const inFlight = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map());

  /** Keyed by root, so each call writes only its own row: cleared before the await (a retry must not sit under its last attempt's message, the posture
   *  `useTicks`' `write` has), then set or cleared from what THIS call answered — in whatever order two calls settle. */
  function setFailure(root: string, failure: string | null): void {
    setFailures((prev) => {
      if (failure === null && !prev.has(root)) return prev;
      const next = new Map(prev);
      if (failure === null) next.delete(root);
      else next.set(root, failure);
      return next;
    });
  }

  async function onReset(root: string): Promise<void> {
    if (inFlight.current.has(root)) return;
    inFlight.current.add(root);
    setPending(new Set(inFlight.current));
    setFailure(root, null);
    try {
      setFailure(root, await reset(root));
    } finally {
      inFlight.current.delete(root);
      setPending(new Set(inFlight.current));
    }
  }

  // `useTicks` never throws, and `data` is null in two states told apart by `error` alone (#808, the reading #644 gave the Settings cards): the first GET
  // still out, which is loading, and a first GET that failed, which lands in `error`. There is nothing honest to draw from either: a page of "none halted"
  // would tell someone the breaker is quiet when this tab has no reading. But only the second is an outage — saying "could not reach" while the first read is
  // merely in flight reported a false one on every mount. The band stays, because the page still has to say which page it is.
  if (data === null) {
    return (
      <div className="watchdog-monitor" data-testid="tick-monitor">
        <Band title="Runs · Ticks" />
        <Sheet>
          {error === null ? (
            <span className="watchdog-hint" data-testid="tick-loading">
              Loading the tick history…
            </span>
          ) : (
            <span className="watchdog-hint" data-testid="tick-unreachable">
              Could not reach the tick history — {error}. This page will fill in once the API answers <code>GET /api/ticks</code> again.
            </span>
          )}
        </Sheet>
      </div>
    );
  }

  const { config, projects } = data;
  const sorted = sortTickProjects(projects);
  const halted = projects.filter((p) => p.halted === true);
  // "With tick history": a project whose `recent` is empty has a state directory but nothing to count, and the band and the policy figure both state this
  // one number so they cannot disagree.
  const withHistory = projects.filter((p) => p.recent.length > 0).length;
  const day = ticksLast24h(projects, now);
  const activity = tickActivity(projects);

  return (
    <div className="watchdog-monitor" data-testid="tick-monitor">
      <Band
        title="Runs · Ticks"
        sub={<span data-testid="tick-band-sub">{`${halted.length > 0 ? `${halted.length} halted · ` : ''}${withHistory} with tick history`}</span>}
      >
        {/* Flat: the threshold is read here and edited in one place, so this navigates and changes nothing. */}
        {onOpenTickSettings && (
          <Chip variant="flat" data-testid="tick-policy-link" title="Runs › Settings › Backlog tick" onClick={onOpenTickSettings}>
            Policy in Settings ›
          </Chip>
        )}
      </Band>

      <FigureStrip cols={3}>
        <Figure
          testId="tick-figure-breaker"
          label="breaker"
          value={halted.length > 0 ? halted.length : 'none'}
          unit="halted"
          tone={halted.length > 0 ? 'bad' : 'ink'}
          line={halted.length > 0 ? halted.map((p) => p.name).join(', ') : `after ${config.haltAfter} failures in a row`}
        />
        <Figure testId="tick-figure-24h" label="last 24 h" value={day.total} unit="ticks" line={`${day.ok} ok · ${day.failed} failed`} />
        <Figure testId="tick-figure-policy" label="policy">
          {/* The same label/value rows the Watchdog page's policy figure draws, from `config` rather than a literal. */}
          <div className="watchdog-policy">
            <span className="watchdog-policy-label">halt after</span>
            <span className="watchdog-policy-value">{`${config.haltAfter} failures`}</span>
            <span className="watchdog-policy-label">history on</span>
            <span className="watchdog-policy-value">{`${withHistory} projects`}</span>
          </div>
          {/* An unreadable `tick.json` still renders every figure — the number above is the default, for display only, and this line is what says so. */}
          <span className="watchdog-policy-line">
            {config.source === 'unreadable' ? 'tick.json cannot be read — showing the default' : 'a reset clears the count, not the item records'}
          </span>
        </Figure>
      </FigureStrip>

      {projects.length === 0 ? (
        // Replaces both sheets rather than heading two empty ones — the band and the figures above already say everything a zero can.
        <Sheet>
          <span className="watchdog-hint" data-testid="tick-empty">
            No project has ticked yet. A tick starts from a scheduled job running /backlog-tick.
          </span>
        </Sheet>
      ) : (
        // The frame is the container the split measures (`.tick-frame` in styles.css): on a board wide enough, Projects and Activity stand side by side
        // and each scrolls itself, so the Activity ledger stops bottoming out at its floor under a tall Projects sheet (DESIGN.md §8.4, 2026-12-17).
        <div className="tick-frame">
          <div className="tick-split" data-testid="tick-split">
          <Sheet className="tick-projects">
            <SheetHead title="Projects" />
            <div className="watchdog-rows" data-testid="tick-rows">
              {sorted.map((p) => (
                <TickRow
                  now={now}
                  key={p.root}
                  project={p}
                  pending={pending.has(p.root)}
                  failure={failures.get(p.root) ?? null}
                  onReset={() => void onReset(p.root)}
                />
              ))}
            </div>
          </Sheet>

          <Sheet className="watchdog-activity">
            <SheetHead title="Activity" sub="Newest first, across every project" />
            <Ledger label="Tick activity">
              <table className="watchdog-table" data-testid="tick-events" {...tableProps}>
                <thead>
                  <tr>
                    <th scope="col" {...headerProps('time')}>
                      time
                      {handle('time')}
                    </th>
                    <th scope="col" {...headerProps('outcome')}>
                      outcome
                      {handle('outcome')}
                    </th>
                    <th scope="col" {...headerProps('project')}>
                      project
                      {handle('project')}
                    </th>
                    <th scope="col" {...headerProps('did')}>
                      did
                      {handle('did')}
                    </th>
                    <th scope="col" {...headerProps('item')}>
                      item
                      {handle('item')}
                    </th>
                    <th scope="col" {...headerProps('detail')}>
                      what happened
                      {handle('detail')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {activity.map((e, i) => (
                    <tr key={`${e.root}-${e.at}-${i}`}>
                      <td>
                        <time dateTime={e.at}>{formatDatedClock(e.at, now, zone) ?? '—:—'}</time>
                      </td>
                      <td>
                        {/* Pill carries the word, so the tone is never the only carrier; an outcome this build has no name for prints as it came. */}
                        <Pill tone={e.outcome === 'ok' ? 'done' : e.outcome === 'failed' ? 'bad' : 'neutral'}>{e.outcome}</Pill>
                      </td>
                      <td>{e.project}</td>
                      <td>{e.kind}</td>
                      <td>{e.id}</td>
                      <td className="watchdog-table-detail">{e.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Ledger>
          </Sheet>
          </div>
        </div>
      )}
    </div>
  );
}

/** One project's row — a `<div>` for the reason `WatchdogMonitor`'s rows are: the body and the Reset are two controls' worth of layout, never nested. */
function TickRow({
  project: p,
  now,
  pending,
  failure,
  onReset
}: {
  project: TickProject;
  now: number;
  pending: boolean;
  failure: string | null;
  onReset: () => void;
}) {
  const { zone } = useTimeZone();
  if (p.error !== undefined) {
    // Muted and button-less: an unreadable `state.json` has no verdict to reset, and a Reset on it would clear nothing a person could see.
    return (
      <div className="watchdog-row tick-row-error" data-testid="tick-row">
        <div className="tick-row-body">
          <span className="watchdog-row-project" data-testid="tick-row-name">
            {p.name}
          </span>
          <span>{p.error}</span>
        </div>
      </div>
    );
  }

  const last = p.recent[0];
  const isHalted = p.halted === true;
  const streak = p.streak ?? 0;
  const cells = tickStrip(p, now, zone);
  const ok = cells.filter((c) => c.tone === 'ok').length;
  const failed = cells.filter((c) => c.tone === 'failed').length;
  return (
    <div className="watchdog-row" data-testid="tick-row">
      <div className="tick-row-body">
        <span className="watchdog-card-head">
          <span className="watchdog-row-project" data-testid="tick-row-name">
            {p.name}
          </span>
          {/* The streak is the verdict: red once the breaker halted the project, amber while it is merely running toward the limit. The row itself is no
              longer tinted — the strip below shows the failing run. */}
          {isHalted ? (
            <Pill tone="bad">{`${streak} failures in a row`}</Pill>
          ) : (
            streak > 0 && <Pill tone="warn">{`${streak} failures in a row`}</Pill>
          )}
          {/* Only while a lock is held: "a tick is running now". Whether that lock is stale is the reader's call and not this page's. */}
          {p.lock !== null && (
            <Pill tone="live" title={`${p.lock.kind} ${p.lock.id} on ${p.lock.host}`}>
              ticking
            </Pill>
          )}
        </span>
        {isHalted && (
          <span className="watchdog-card-item">
            {`since ${formatDatedClock(p.haltedSince, now, zone) ?? '—:—'}`}
            {last !== undefined && ` · last: ${last.reason} on ${last.id}`}
          </span>
        )}
        {cells.length > 0 && (
          <>
            {/* Marks, not text: the cells are hidden from the accessibility tree and one summary stands in for them, so a screen reader hears counts
                rather than twelve unlabeled boxes. The titles are the sighted reader's hover. */}
            <span className="tick-strip" aria-hidden="true" data-testid="tick-strip">
              {cells.map((c, i) => (
                <span key={i} className="tick-strip-cell" data-tone={c.tone} title={c.title} />
              ))}
            </span>
            <span className="sr-only">{`last ${cells.length} ticks: ${ok} ok, ${failed} failed`}</span>
          </>
        )}
        {last === undefined ? (
          <span className="watchdog-card-beat">no tick yet</span>
        ) : (
          <span className="watchdog-card-item">{`last tick ${formatDatedClock(last.at, now, zone) ?? '—:—'} · ${last.kind} ${last.id} → ${last.outcome}`}</span>
        )}
        {/* #367 — the caps the last `decide` saw, which is the one place a tick that keeps answering `idle` says why: grooming waits while the plans
            awaiting review fill `--max-plans`. Absent until a tick has recorded them (`last-decide.json` is written by `decide`, not `record`). */}
        {p.lastDecide !== undefined && (
          <span className="watchdog-card-beat" data-testid="tick-row-caps">
            {`plans awaiting review ${p.lastDecide.caps.planReview}/${p.lastDecide.caps.maxPlans} · open PRs ${p.lastDecide.caps.openPrs ?? '?'}/${p.lastDecide.caps.maxPrs} · as of ${formatDatedClock(p.lastDecide.at, now, zone) ?? '—:—'}`}
            {p.lastDecide.caps.planReview >= p.lastDecide.caps.maxPlans && ' · grooming blocked'}
          </span>
        )}
        {failure !== null && (
          <span className="tick-row-fail" role="alert">
            {failure}
          </span>
        )}
      </div>
      {isHalted && (
        <div className="watchdog-row-resume">
          <Chip size={28} disabled={pending} onClick={onReset}>
            Reset
          </Chip>
        </div>
      )}
    </div>
  );
}
