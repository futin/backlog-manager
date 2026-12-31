import { useEffect, useRef, useState, type JSX } from 'react';

import { useAgents } from '../../hooks/useAgents';
import { useDashboards } from '../../hooks/useDashboards';
import { elapsedSince } from '../../lib/item-age';
import { useOrchestratorArchive } from '../../hooks/useOrchestratorArchive';
import { useOrchestratorRunsContext } from '../../hooks/OrchestratorRunsContext';
import { useNow } from '../../hooks/useNow';
import { useProjectSources } from '../../hooks/useProjectSources';
import { machineLabelByHost } from '../../lib/dashboards';
import { projectLabel } from '../../lib/project-label';
import { parkedFor, parkedMarker } from '../../lib/resolve-parked';
import { pickAuthority } from '../../lib/run-authority';
import { runInvisibleElsewhere } from '../../lib/remote-run';
import { startingOnText } from '../../lib/remote-starting';
import { STATUS_ORDER, freshRunKey, mergeRuns, pickSelected, queueCounts, runKey, scopeRuns, windowHistory } from '../../lib/runs-list';
import type { MergedRun } from '../../lib/runs-list';
import { runTone } from '../../lib/tones';
import type { StateTone } from '../../lib/tones';
import { RANGE_BUTTON, RANGE_SCOPE, RUN_RANGES } from '../../lib/run-range';
import { RUN_STATUS_GLYPH, runDotTone, runStatusChip } from '../../lib/run-stage';
import { useResolveParked } from '../../hooks/useResolveParked';
import { useRunsMode } from '../../hooks/useRunsMode';
import { aggregateRuns, formatUsd, runStageTotals, runUsageTotals, runWallMs, sumStageTotals } from '../../lib/run-stats';
import { formatSpanCompact, lastReportedEntry } from '../../lib/run-time';
import { isCrashed, watchdogClause } from '../../lib/run-watchdog';
import { usageHoldChipText, usageHoldChipTitle } from '../../lib/usage-hold';
import { Band } from '../ui/Band';
import { Chip } from '../ui/Chip';
import { DayKicker } from '../ui/Ledger';
import { Dot } from '../ui/Dot';
import { Figure, FigureStrip } from '../ui/Figure';
import { Glyph } from '../ui/Glyphs';
import { Meter } from '../ui/Meter';
import { Pill } from '../ui/Pill';
import { Segmented } from '../ui/Segmented';
import { Sheet, SheetHead } from '../ui/Sheet';
import { RunDetail } from './RunDetail';
import { StageBars } from './StageBars';
import { TickMonitor } from './TickMonitor';
import { RunsSettings } from './RunsSettings';
import { WatchdogMonitor } from './WatchdogMonitor';
import type { RunRange } from '../../lib/run-range';
import { resumeGate } from '../../../../shared/agent';
import type { DashboardsView, RemoteStarting, ResolveParkedRun, StartingRun } from '../../../../shared/types';
import { useTimeZone } from '../../hooks/TimeZoneContext';

/**
 * Runs — the board's third surface: history of every backlog-orchestrate run
 * across every registered project. It answers "what has this project's
 * orchestrator ever done" — and, since task-37 took the board's strip and
 * drawer away (and a later change its run chip), every reading of a live run
 * too: on its card in the Live sheet and in the detail sheet beside the list (§8.4.1).
 *
 * Task 5 landed only the shell (a heading and the fixed "no runs yet" empty
 * state, wired into the rail). This task fills it in: a project filter, five
 * aggregate stat tiles, and a day-grouped run list with a persistent detail
 * slot beside it. The empty state stays exactly the string Task 5 shipped —
 * it was already the final copy for the genuinely-empty case, not
 * placeholder text — and is now reached by an actual check over both
 * payloads instead of being the only thing this file could render.
 *
 * `RunDetail` (Task 7) renders behind `data-testid="run-detail-slot"` below,
 * fed by `selected` — a click sets it, the newest visible run is the
 * default — because `RunDetail` consumes that state rather than owning it:
 * the list has to know what is selected to draw the `aria-current` row
 * highlight and the live marker regardless of which component renders the
 * detail pane behind it.
 *
 * Fix round 1: a live run leads the page, not merely sorted first by
 * `startedAt` — see `splitLive`'s own comment for the case a pure
 * chronological sort gets backwards (a run still going since days ago beside
 * a different project's run that merely finished more recently). This was the
 * approved design doc's decision from the start; the task brief that drove
 * this file's first version dropped it in transcription, and it is restored
 * here rather than left as a filed discrepancy — as the Live sheet, since
 * task-38.
 *
 * Fix round 2: a whole-branch review caught this file disagreeing with
 * itself and with `RunDetail` about which source describes a live-backed
 * run. Two symptoms, one cause. The cause: `mergeRuns` used to drop the live
 * payload's queue entirely and read every row's merged/total, status and
 * wall time off the (possibly minutes-stale) archive snapshot, while
 * `RunDetail` sitting beside the selected row read the 5s live poll — same
 * run, two different merged counts, on one screen. The other symptom was
 * this list never noticing a run that started (or finished) while the tab
 * stayed open and focused, because `useOrchestratorArchive`'s own refresh
 * was fetched and thrown away. Both are fixed together: `MergedRun` now
 * carries the live entry itself (not just a boolean), `RunRow` reads
 * its numbers through `pickAuthority` (`lib/run-authority.ts`) — the same
 * function `RunDetail` uses, so the two surfaces can no longer independently
 * pick different winners — and an effect below re-fetches the archive
 * listing the moment the live poll's own set of fresh runs changes.
 *
 * Fix round 3: round 2 fixed the ROW but left the aggregate stat tiles
 * behind — a follow-up re-review found `aggregateRuns` still fed the raw
 * archive record for every run, live-backed included, so a run's row could
 * tick `1/6 -> 2/6` on the live poll while the "completed / queued" tile
 * beside it (labelled "merged / queued" at the time; relabelled by the final
 * whole-branch review's finding 1) stayed frozen on the stale archive count
 * for the run's entire duration. Same cause as round 2 (a call site reading
 * `m.run` instead of asking `pickAuthority` who the current authority is),
 * just a second call site that had not been touched yet. See the comment
 * immediately above `aggregateRuns`'s own call below for the specifics.
 *
 * Task 7 adds the range control (design doc: "Range") — a segmented Today /
 * This week / This month / All group in the toolbar (`RUN_RANGES`-driven,
 * `lib/run-range.ts`), component state exactly like `projectFilter` (not
 * persisted, so a reload always opens back on "all runs" rather than
 * silently reopening on whatever a person left it on). It scopes the tiles,
 * the list, AND a new sixth tile together, composed with — not instead of —
 * the existing project filter: range narrows `merged` down to its in-scope
 * rows first, then the project filter narrows those down to `filtered`
 * (both inside `scopeRuns`, lib/runs-list.ts, since #376)
 * exactly as it always narrowed `merged` before this task, so "this
 * project, this week" and "everything, today" are both just the same two
 * filters applied in the same fixed order. The sixth cell (`Figure wide`,
 * `data-testid="runs-tile-machine"`) sums `runStageTotals` (Task 2) across
 * every run `filtered` currently holds through `StageBars` (Task 4) — the
 * identical "where did the time go" reading `RunDetail`'s own rollup gives
 * for one run, now folded across however many runs the range/project
 * combination leaves in view, and reading its stat off the SAME
 * `pickAuthority`-resolved authority `aggregates` above already reads, for
 * the identical fix-round-2/3 reason: a live-backed run's still-open span
 * has to come from its fresh live queue, never a stale archive snapshot
 * frozen mid-run.
 *
 * task-18 gives the section two PAGES, not one: History is everything
 * described above, and Watchdog is `WatchdogMonitor` — the sweeper's state,
 * the runs it is watching, and its activity feed, all of which used to sit on
 * the Settings page nobody has open while a run is going. Both read this
 * component's OWN payload (the monitor takes `liveRuns` as a prop rather than
 * fetching runs itself), so moving between them adds no poller; an open
 * Watchdog only asks for that same payload to be read again (#851).
 *
 * task-38 (DESIGN.md §8.4, shape D of `03-runs-shape.html`) redraws that into
 * what this file is now, and four of its decisions are worth stating here
 * because each replaces something a reader of the older comments above would
 * otherwise go looking for:
 *
 *  1. **The mode switch is gone from this page.** task-36 gave the rail a
 *     sub-nav tree naming these same two views, and two controls doing one
 *     job is exactly what that rail work was for. `useRunsMode` is still the
 *     shared value; this component only reads it (and writes it once, for the
 *     Watchdog page's own jump back to History).
 *  2. **The figures LEAD the page** — band, then the strip, then the split
 *     (§8.4.1's "the statistics lead"). The six cells are the same six
 *     readings the old toolbar tiles carried, off the same `aggregateRuns`,
 *     which is why they keep their `runs-tile-*` test hooks: the tile became
 *     a `Figure`, the reading did not change, and renaming thirty assertions
 *     would have churned the suite without pinning anything new.
 *  3. **Live runs are a SHEET of their own, above history, not a pinned
 *     region inside it.** `splitPinned` became `splitLive` (lib/runs-list.ts), and its
 *     gate moved with it: the Live sheet holds every run this payload still
 *     lists as `running` or `paused`, freshness NOT considered, because a
 *     crashed run is precisely the row a person came here to see (§8.4.1's
 *     moved rules). The old pinned region gated on `isLive` (fresh),
 *     which is what used to drop a crashed run into history among finished
 *     ones; `MergedRun.isLive` survives as what it always was, the
 *     PRESENTATION flag, and is now read only for the breathing dot.
 *  4. **The detail is a sheet beside the list, never behind a click**, and
 *     its head offers a Resume, crashed and paused alike, through `RunControls`
 *     — the component the Watchdog page's crashed rows draw too, so the two
 *     cannot disagree.
 *
 * Emptying the range (or the range-and-project combination) does not empty
 * this whole section the way `merged.length === 0` does: the band and its
 * controls stay mounted (a range is a VIEW over an unchanged corpus, not a
 * reason to hide that the corpus exists — and a person needs the controls
 * still on screen to widen back out of the empty combination they just
 * created), and the figure strip hides with the list, which swaps its sheets
 * for one `no runs in this range` note.
 */


/**
 * `RUN_STATUS_GLYPH`/`RUN_STATUS_CLASS` key on the whole
 * RUN's own `status`, deliberately not `lib/run-stage.ts`'s `STAGE_TONE`/
 * `stageChipClass`, which key on one ITEM's `RunStage` — a different union
 * that shares only one spelling (`failed`) and means something different
 * even there. Both pairs now live in `lib/run-stage.ts` itself (fix round 1
 * hoisted these two out of here — `RunDetail.tsx` needed the identical pair
 * for its own header and had, at first, duplicated rather than shared them);
 * see that file's own comment, right beside `STAGE_TONE`, for the full
 * reasoning on why the two vocabularies cannot be merged into one map.
 *
 * The ROW no longer reads either record directly — bug-29 put
 * `runStatusChip` (same file) in front of both, so a `running` run with a
 * dead heartbeat prints `crashed` in the Board strip's own word rather than
 * the live cyan `running` it used to. The tiles' by-status substat below
 * still reads `RUN_STATUS_GLYPH` straight, and deliberately: that is a tally
 * over the archived corpus, not a claim about any run right now.
 */


/**
 * The two-tone count §7 gives every "spent over a ceiling" reading on this
 * board — `1 / 5`, the completed figure in `--ink` and the queue length in
 * `--ink3` at the same size. One component because more than one row kind drew it (the Live card now draws `N of M items` over a meter instead) and
 * §12.1's rule is that a shape more than one surface draws has one home; a
 * page-level composition rather than a `ui/` primitive because §12.2's table
 * does not list it and a task may not add one without amending that section.
 *
 * `claimedOnly` words the total as claimed items, for a remote run that published none (`queueCounts`): a bare `3 / 3` there would pass off what the run got as
 * far as claiming as its whole queue (#1043). The Live card says the same in its own sentence.
 */
function CountPair({ completed, total, claimedOnly }: { completed: number; total: number; claimedOnly: boolean }): JSX.Element {
  return (
    <span className="runs-count">
      <span className="runs-count-done">{completed}</span>
      <span className="runs-count-total">
        {` / ${total}`}
        {claimedOnly && ' claimed'}
      </span>
    </span>
  );
}

/**
 * One LIVE card (spec §4.6; task-38's row before it) — a run this payload still lists as `running` or `paused`, drawn as a button card with a
 * `ui-stripe` edge in the run's tone (`runTone`, red when crashed), compact enough for the 420 px list column.
 *
 * What it carries: the project at 14/500, `⚠ N` in amber when the run has attention entries, a state pill (`running` live, `paused` warn with the pause
 * glyph, `crashed` warn), the run id as a code span, the machine tag and the elapsed reading, and `N of M items` over a 4 px progress fill. What the
 * detail sheet beside it holds and this card does not: the start clock, the heartbeat word, `$ · turns · sessions`, the mode pill, `paused after <id>`
 * and the current item's stage track.
 *
 * **A crashed run's three readings travel together or this row says less than
 * the strip it replaces did** (§8.4.1's moved rules): a `--red` dot, a
 * `crashed` pill, and a second amber line carrying `no heartbeat for <age>`,
 * then `last reported <id> at <stage>` or `all items at rest`, then
 * `watchdogClause`'s own sentence. All three are in ONE element (`data-testid`
 * `runs-live-crashed-<runId>`) precisely so a later edit cannot drop one of
 * them silently — the suite asserts the line, not three independent nodes.
 *
 * Every number comes off `pickAuthority([row.live], run)` — the same
 * freshest-wins rule the detail sheet applies — so a row and the sheet beside
 * it can never print different counts for one run (fix rounds 2 and 3).
 */
function LiveRow({ row, now, isSelected, onSelect }: { row: MergedRun; now: number; isSelected: boolean; onSelect: () => void }): JSX.Element {
  const { zone } = useTimeZone();
  const { run } = row;
  const authority = pickAuthority([row.live], run);
  // bug-29: the status word, glyph and class, with `running` + a dead
  // heartbeat substituted to `crashed`. Derived from `row.live`, never from
  // `authority` — `authority` can be the archive record, which carries no
  // `fresh` field. See `runStatusChip` (lib/run-stage.ts) for why `crashed`
  // stays derived rather than becoming a sixth `RunStatus`.
  const status = runStatusChip(authority.status, row.live);
  const crashed = row.live !== null && isCrashed(row.live);
  const { completed, total, claimedOnly } = queueCounts(authority);
  const wall = runWallMs(authority, now);
  const attention = authority.attention.length;
  // The crashed row's own second line, composed once. `elapsedSince` is the
  // same ladder the card's in-progress bar and the old strip both read, so
  // "2m" means the same thing on every surface that prints an age.
  const age = row.live === null ? null : elapsedSince(row.live.updatedAt, now);
  // `lastReportedEntry` (lib/run-time.ts), never a hand-written scan: it is
  // the one implementation of "the entry a crashed run was last working", and
  // it is what the old crashed strip printed from too.
  const reported = row.live === null ? null : lastReportedEntry(row.live.queue);
  const clause = crashed && row.live !== null ? watchdogClause(row.live.watchdog, now, zone) : '';

  // The card's one tone, for the stripe and the progress fill alike. A crashed run is `running` on disk, so `runTone` alone would draw it green; red is the
  // crashed reading everywhere else on this board. A finished run's `grey` has no meter tone, and the fill borrows green for a bar that is just a count.
  const edge: StateTone = crashed ? 'red' : runTone(authority.status);

  return (
    <button
      type="button"
      className="runs-row runs-card ui-stripe"
      data-tone={edge}
      data-testid={`runs-row-${run.runId}`}
      aria-current={isSelected ? 'true' : undefined}
      onClick={onSelect}
    >
      <span className="runs-row-head">
        <span className="runs-row-project">{projectLabel(run.project)}</span>
        {attention > 0 && (
          <span className="runs-row-attn" data-testid={`runs-row-attn-${run.runId}`}>
            <span aria-hidden="true">⚠ </span>
            {attention}
          </span>
        )}
        {/* The state pill (spec §4.6): `running` live, `paused` warn with the pause glyph, `crashed` as before. `crashed` is `warn`, not `bad` — the run may
            still be recovered unattended, the same call the old strip made for its amber border. The pulse the old dot carried is gone with the dot: the
            stripe says the state and the pill says the word. */}
        {crashed ? (
          <Pill tone="warn">
            <span aria-hidden="true">⚠ </span>
            {status.label}
          </Pill>
        ) : authority.status === 'paused' ? (
          <Pill tone="warn">
            <Glyph name="pause" size={10} />
            paused
          </Pill>
        ) : (
          authority.status === 'running' && <Pill tone="live">running</Pill>
        )}
      </span>
      <span className="runs-card-meta">
        <code className="runs-card-id">{run.runId}</code>
        {row.remote && <RemoteTag runId={run.runId} machine={row.machine} />}
        <span className="runs-row-wall">{wall === null ? '—' : formatSpanCompact(wall)}</span>
      </span>
      {/* `N of M items` over the 4 px fill. The words ride in the Meter's label slot and its value stays empty: the Meter's head is a space-between flex row, so
          a label-only head keeps the sentence at the leading edge. A queue of none has nothing to be a fraction of, and draws the empty track.
          `claimed` for `items` on a remote run whose driver published no total: that count is only what the run has reached, and grows as it goes. */}
      <Meter
        label={`${completed} of ${total} ${claimedOnly ? 'claimed' : 'items'}`}
        value=""
        fraction={total === 0 ? null : completed / total}
        tone={edge === 'grey' ? 'green' : edge}
        width="fill"
        height={4}
      />
      {crashed && (
        <span className="runs-row-crashed" data-testid={`runs-live-crashed-${run.runId}`}>
          {[
            `no heartbeat for ${age ?? '—'}`,
            reported === null ? 'all items at rest' : `last reported ${reported.id} at ${reported.stage}`,
            clause === '' ? null : clause
          ]
            .filter((part) => part !== null)
            .join(' · ')}
        </span>
      )}
    </button>
  );
}

/**
 * task-21's placeholder row: a run this server spawned whose `run.json` does
 * not exist yet. The Live sheet's first rows, above every real one — a run
 * nobody can see yet is the most recent thing that happened by construction,
 * and it is the row a person is actively waiting on.
 *
 * Everything `LiveRow` above prints comes off a run file, and the whole point
 * of this row is the 1–5 minutes in which that file does not exist: no status
 * chip, no `completed/total`, no wall time. The two facts that DO exist —
 * which project was asked, and how long ago — are the only two it carries,
 * because a `0/0` count or an empty stage would be a claim about a queue
 * nothing has computed yet.
 *
 * **A `<div>`, not the `<button>` `LiveRow` is, and it CANNOT be selected**
 * (§8.4.1's moved rules state that outright). There is no run to show:
 * `RunDetail` is keyed on project + runId and this row has no runId to give
 * it, so making it focusable would put a stop in the tab order that does
 * nothing when a keyboard reader reaches it. That is also why it takes no
 * `isSelected`/`onSelect` — it is outside `orderedRows` entirely, and nothing
 * about the selection can name it.
 */
function StartingRow({ starting, now }: { starting: StartingRun; now: number }): JSX.Element {
  // `null` — an unparseable or future `requestedAt` — prints an em dash
  // rather than `NaNm`, matching the `wall !== null` guard one component up.
  const age = elapsedSince(starting.requestedAt, now);

  return (
    <div className="runs-row runs-row-starting" data-testid={`runs-starting-${starting.project}`}>
      <span className="runs-row-head">
        {/* No tone: `.ui-dot`'s base `--ink3` is the honest paint for a run
            that has not reported anything at all yet. Never the live fill,
            which means "heartbeating right now" everywhere in this app, and
            never amber — starting is the most ordinary thing a run can be
            doing, not a state anyone needs to look at. */}
        <Dot size={10} />
        <span className="runs-row-project">{projectLabel(starting.project)}</span>
        {/* Its OWN class, not `.runs-row-wall`: what a real row prints there
            is a wall time off a run file, and this row's whole point is the
            window in which that file does not exist. An age is a different
            reading and says so. */}
        <span className="runs-row-starting-age">{`starting… · ${age ?? '—'}`}</span>
      </span>
    </div>
  );
}

/**
 * One HISTORY row (task-38, DESIGN.md §8.4.1) — a past run, at 44 px: the dot
 * **and the status word** from `runStatusChip`, the project at 14/500, the
 * two-tone count, the wall time and the cost beside it when usage exists.
 *
 * The word is not decoration and this is the one row where that has to be said
 * outright: a dot alone cannot tell `done`, `aborted` and `failed` apart, and
 * three colours of the same dot is the encoding §5 rules out — so the dot
 * carries only whether the run is still a going concern (`runDotTone` returns
 * no tone for every finished run) and the word carries which ending it was.
 *
 * A row **selects** the run into the detail sheet. Nothing opens: there is no
 * run modal on this page and none anywhere in this redesign.
 */
function HistoryRow({
  row,
  now,
  isSelected,
  onSelect,
  parked = null
}: {
  row: MergedRun;
  now: number;
  isSelected: boolean;
  onSelect: () => void;
  /** What this run left parked, or `null` for no marker (`parkedOf` below). Text only: the row is a button, and the press is in the detail it opens. */
  parked?: ResolveParkedRun | null;
}): JSX.Element {
  const { run } = row;
  const authority = pickAuthority([row.live], run);
  const status = runStatusChip(authority.status, row.live);
  const tone = runDotTone(authority.status, row.live);
  const { completed, total, claimedOnly } = queueCounts(authority);
  const wall = runWallMs(authority, now);
  // task-27. Off `authority` like every other number on this row, for the
  // same reason: a live-backed row must not print a total the sheet beside it
  // has already moved past. `null` for every run archived before the feature
  // existed — those runs carry no `usage` key at all, and this row renders
  // nothing extra for them rather than a `$0.00` that would read as a claim.
  // Cost alone here, not cost AND turns: the row has one slot's worth of
  // room, and "what did it cost" is the question this list is scanned for.
  // Turns are in the detail sheet, per item and per run.
  const usage = runUsageTotals(authority);
  const cost = usage === null || usage.costUsd === null ? null : formatUsd(usage.costUsd);

  return (
    <button
      type="button"
      className="runs-row runs-row-past"
      data-testid={`runs-row-${run.runId}`}
      aria-current={isSelected ? 'true' : undefined}
      onClick={onSelect}
    >
      <span className="runs-row-head">
        {tone === undefined ? <Dot /> : <Dot tone={tone} />}
        {/* aria-hidden on the glyph alone: the status word right beside it is
            the accessible answer, the same "colour and glyph restate the
            word, never replace it" rule run-stage.ts states for every chip
            in this app. */}
        <span className={`runs-status ${status.className}`} data-testid={`runs-row-status-${run.runId}`}>
          <span aria-hidden="true">{status.glyph}</span>
          {status.label}
        </span>
        <span className="runs-row-project">{projectLabel(run.project)}</span>
        {row.remote && <RemoteTag runId={run.runId} machine={row.machine} />}
        <CountPair completed={completed} total={total} claimedOnly={claimedOnly} />
        {/* The row's right-hand reading: wall time, and what the run cost.
            Either half can be known without the other — a run with a corrupt
            `startedAt` has no honest wall time and still has its transcripts'
            cost, and every pre-task-27 run is the reverse — so this joins
            whichever halves exist rather than gating the second on the
            first. */}
        {(wall !== null || cost !== null) && (
          <span className="runs-row-wall" data-testid={`runs-row-foot-${run.runId}`}>
            {[wall === null ? null : formatSpanCompact(wall), cost].filter((part) => part !== null).join(' · ')}
          </span>
        )}
      </span>
      {parked !== null && <span className="runs-row-parked">{parkedMarker(parked)}</span>}
    </button>
  );
}
/**
 * A launch sent to another machine that has not claimed anything yet (multi-dashboard task 10) — `StartingRow`'s remote sibling, on the same terms: a plain
 * `div`, not a button, because there is no run to select, no sheet to open and nothing here that could be stopped (the machine owns it; Stop is its own).
 * Its own testid, keyed by machine AND project, because two machines can each be starting a run on one project. The words are `startingOnText`'s — the same
 * `Starting on Pro` the card prints — and the age beside it is the same `elapsedSince` reading `StartingRow` gives, `—` when it will not
 * parse.
 * Only an orchestrate launch is drawn: a card dispatch has no run behind it and belongs to its card (`orchestrateStarting`, `lib/remote-starting.ts`).
 */
function RemoteStartingRow({ entry, view, now }: { entry: RemoteStarting; view: DashboardsView | null; now: number }): JSX.Element {
  const age = elapsedSince(entry.requestedAt, now);
  return (
    <div className="runs-row runs-row-starting" data-testid={`runs-starting-remote-${entry.machine}-${entry.project}`}>
      <span className="runs-row-head">
        <Dot size={10} />
        <span className="runs-row-project">{projectLabel(entry.project)}</span>
        <span className="runs-row-starting-age">{`${startingOnText(view, entry)} · ${age ?? '—'}`}</span>
      </span>
    </div>
  );
}

/**
 * The `remote` tag on a row (task-48) — `ui/Pill`'s neutral tone, .claude/
 * DESIGN.md §1's status micro-label as §8 applies it: a pill states a fact and
 * is never clickable, and "another machine ran this" is a fact, not a state
 * anyone is waiting on, so it takes the tone that carries no urgency.
 */
function RemoteTag({ runId, machine }: { runId: string; machine?: string | null }): JSX.Element {
  return (
    <>
      <span data-testid={`runs-row-remote-${runId}`}>
        <Pill tone="neutral" title="Driven from another machine — seen through its claim comments">
          remote
        </Pill>
      </span>
      {/* Multi-dashboard task 10: WHICH other machine. A sibling of the tag, not text inside it, so `runs-row-remote-*` keeps meaning "this row is remote";
          absent for a run whose claims recorded no host, because a blank would read as a machine called nothing. */}
      {machine !== undefined && machine !== null && machine !== '' && (
        <span className="runs-row-machine" data-testid={`runs-row-machine-${runId}`}>
          {machine}
        </span>
      )}
    </>
  );
}

/** Which run is selected — `project` disambiguates a `runId` that, in principle, could collide across two different projects' state directories (the id is a second-precision timestamp, not a global counter). */
interface Selection {
  project: string;
  runId: string;
}

/**
 * How many history rows the list renders before `load more` (task-16), and
 * how many each click of that control adds.
 *
 * Exported so the suite can assert the RELATION ("renders exactly
 * RUNS_PAGE_SIZE rows") rather than pinning a bare 25 in two files that can
 * then drift apart — the same reason MACHINE_STAGES is a named export rather
 * than a list retyped at each call site.
 *
 * 25 is roughly a week and a half of history at the ~2–3 runs/day this
 * machine's busiest project actually produces: enough that a first visit to
 * `all` reads as a complete picture rather than a truncated one, short enough
 * that the bounded box above scrolls a few times over rather than dozens.
 */
export const RUNS_PAGE_SIZE = 25;

/**
 * `onOpenWatchdogSettings` is App's "open Runs › Settings" pair, handed to the Watchdog page's `Policy in Settings ›` chip — the reverse of the `Live view`
 * link Settings' watchdog card carries into this page (#588). Optional so a bare render (a test) draws no chip rather than an inert one.
 */
export default function RunsView({ onOpenWatchdogSettings }: { onOpenWatchdogSettings?: () => void } = {}) {
  const { zone } = useTimeZone();
  const { runs: archiveRuns, refresh: refreshArchive } = useOrchestratorArchive();
  // task-21: `starting` rides the same payload and the same poll `liveRuns`
  // does — the hook already ORs `starting.length > 0` into its own "keep
  // polling" predicate, so reading it here adds no request. It is taken
  // straight, with NO client-side collision filter beside it: the rule that
  // a project with a `running` run file (fresh or crashed) carries no
  // starting entry at all lives in `StartingRunsService.expired()` on the
  // server (bug-21's third eviction rule, tested in
  // test/orchestrator/orchestrator-starting.test.ts), which is exactly why BoardView
  // deleted the filter it used to have. Restating that rule here would be a
  // second expression agreeing with the first — the shape `watchdogStoodDown`
  // and `isStale` are each one function to avoid, and the one this repo has
  // already been bitten by twice.
  const { runs: liveRuns, starting, remote: remoteRuns, remoteStarting, usageHold, refresh: refreshRuns, noteResume, resuming } = useOrchestratorRunsContext();
  // A clock tick while a usage-limit hold is on (#628), for one job: re-render this view so the hold pill drops once `until` passes. The runs poll is armed
  // only while a run is `running`, and a hold can outlive every running run (the tick and the meter hold too), so without this a pill could keep saying
  // "held until" a time already behind the reader until something else re-rendered the page. The value is unused — the render reads `Date.now()` below, the
  // one clock every derivation here shares — and with neither reason `useNow(false)` installs no interval at all.
  //
  // A crashed run is the second reason (#883). Its row says `no heartbeat for <age>` and dates the last resume attempt against that same clock, and the runs
  // poll re-renders the page only when an answer LANDS: with the API down every poll fails, and both readings would stand still past midnight.
  useNow(usageHold !== null || liveRuns.some(isCrashed), 15_000);
  // Multi-dashboard task 10: the remotes' names, for a remote row's machine and a remote launch's `Starting on <machine>`. `null` until the first answer, which
  // both read as "no remote owns it" — a raw host or machine id is printed rather than nothing.
  const { view: dashboards } = useDashboards();
  // `liveRuns`, never the merged rows below: those fold remote runs in, and another machine's run is not this cursor's to blink for.
  // task-48: which projects are tracker-backed, for the one line a local run
  // that has not claimed an issue yet carries in its detail sheet.
  const projectSources = useProjectSources();
  // task-17: the environment half of the resume gate. Read here rather than
  // inside `RunControls` so that component stays free of a data source —
  // `resumeGate` (shared/agent.ts) is the single implementation, and a
  // component that reached for the hook itself would be a second place the
  // gate could be derived.
  const { status: agents } = useAgents();
  // The parked items of this machine's ended runs, read once for the page: the selected run's block and every row's marker come from the same answer.
  const { runs: parkedRuns, resolve: resolveParked } = useResolveParked();
  const parkedOf = (row: MergedRun): ResolveParkedRun | null =>
    parkedFor(parkedRuns, { project: row.run.project, runId: row.run.runId, remote: row.remote, status: pickAuthority([row.live], row.run).status });
  // Which of the section's two PAGES is showing. Persisted, unlike the two
  // filters below it — see `lib/runs-mode.ts` for why a view is section-like
  // where a filter is not — and read back through `isRunsMode` because
  // localStorage can hand back anything at all (an older build, a hand edit,
  // a `JSON.parse` of a number); the one outcome this section must never have
  // is rendering neither page. That guard lives inside `useRunsMode`.
  //
  // task-38 took the in-page segmented control that used to WRITE this away:
  // the rail's sub-nav tree (task-36, DESIGN.md §8.0) is where the two views
  // are named, and two controls doing one job is exactly what that rail work
  // was for. The setter survives for one caller — the Watchdog page's own row
  // click, which jumps to History and selects the run there, because under
  // shape D the run's detail IS that page's sheet and there is nowhere else
  // for it to go.
  const [mode, setStoredMode] = useRunsMode();
  const [projectFilter, setProjectFilter] = useState<string>('all');
  // Component state, not persisted — same as `projectFilter` immediately
  // above, and for the same reason: a saved range would silently reopen the
  // section scoped to whatever a person last looked at instead of the
  // default "all runs" view a fresh visit should show.
  const [range, setRange] = useState<RunRange>('all');
  const [selected, setSelected] = useState<Selection | null>(null);
  // task-16's window over `history`. Component state and NOT persisted, for
  // exactly the reason the two above already state for themselves: a saved
  // window would silently reopen this section at whatever height someone
  // last left it, so the same view would have two different heights
  // depending on a decision made in a previous visit nobody remembers
  // making.
  const [windowSize, setWindowSize] = useState(RUNS_PAGE_SIZE);
  // The scroll container `load more` hands focus back to when the click that
  // exhausts the list unmounts the button under the pointer (see the control
  // itself below).
  const listRef = useRef<HTMLDivElement | null>(null);

  // Both the range control and the project filter NARROW the corpus, so both
  // reset the window to its first page. Carrying a raised window across a
  // change would mean all -> today -> all leaves the list taller than a
  // first visit to `all` ever did — the same view at two heights depending
  // on the path taken to it.
  //
  // An effect keyed on the two values, deliberately not a changing `key` on
  // the list that would remount it: a remount would also destroy `selected`,
  // and a reset must leave a selection whose run is still in range alone
  // (see `selectedRow` below — it is resolved against the UNWINDOWED
  // `orderedRows` precisely so the pane keeps describing a run whose row the
  // reset pushed below the window).
  useEffect(() => {
    setWindowSize(RUNS_PAGE_SIZE);
  }, [range, projectFilter]);

  // I3's fix: the one signal that tells this view "run history just moved"
  // without adding a poll of its own — `useOrchestratorArchive`'s own doc
  // comment explains why it deliberately has none, and a whole-branch review
  // found the consequence of taking that at face value: this view held onto
  // `refresh` and never called it, so a run that started (or finished)
  // while the tab stayed open and focused never showed up here at all — for
  // a project's very first run, the page kept reading "no runs yet" while
  // the Board showed it live a click away.
  //
  // The fresh runs' key — lib/runs-list.ts's `freshRunKey` says why a string and not the array.
  const freshKey = freshRunKey(liveRuns);

  // Skips the call this effect would otherwise make on the very FIRST
  // render: `useOrchestratorArchive`'s own mount-time fetch already covers
  // "what does history look like right now", so re-fetching again before
  // `freshKey` has had any chance to actually CHANGE would just be a
  // second, redundant request for the same instant. `useRef`'s initializer
  // captures whatever `freshKey` is on this component's first call, so
  // the effect's own first run always finds `lastFreshKey.current`
  // already equal to it and does nothing; only a LATER render, where
  // `freshKey` has moved on from that captured value, updates the ref and
  // fires the refresh.
  const lastFreshKey = useRef(freshKey);
  useEffect(() => {
    if (lastFreshKey.current === freshKey) return;
    lastFreshKey.current = freshKey;
    refreshArchive();
  }, [freshKey, refreshArchive]);

  // One clock reading for the whole render, threaded into every derivation
  // that needs "now" below (the aggregate tiles and every row's own wall
  // time) — RunDrawer.tsx's own comment states the reason once for the whole
  // app: two readings taken a millisecond apart can print durations that do
  // not agree with each other at a rung boundary, and a view rendering
  // several such numbers off one instant must actually share that instant
  // rather than let each derivation call Date.now() for itself.
  const now = Date.now();

  const merged = mergeRuns(archiveRuns, liveRuns, remoteRuns, (host) => machineLabelByHost(dashboards, host));

  // The page's two controls over its corpus, in the one correct order — lib/runs-list.ts's `scopeRuns` holds the four rules and why.
  const { projects, filtered, startingRows, remoteStartingRows, live: liveRows, history } = scopeRuns({
    merged,
    starting,
    remoteStarting,
    range,
    projectFilter,
    now,
    zone
  });
  // task-16's window, over `history` alone — `windowHistory` says which lists are windowed and which must not be.
  const { groups, hiddenCount } = windowHistory(history, windowSize, zone);

  // Reading order top to bottom, and the selection resolved against it UNWINDOWED — `pickSelected` says why the visible list and not `merged`.
  const orderedRows = [...liveRows, ...history];
  const selectedRow = pickSelected(orderedRows, selected);
  const selectedParked = selectedRow === undefined ? null : parkedOf(selectedRow);

  // Fix round 3: this used to be `filtered.map((m) => m.run)` — the
  // ARCHIVE record for every run, live-backed or not. A re-review caught
  // the consequence: the row (above) had already been fixed to read
  // merged/total and status off `pickAuthority([row.live], row.run)`, but
  // the tiles below still summed the raw archive snapshot, so an item
  // merging mid-run ticked the Live row's own count up (1/6 -> 2/6) while
  // this "completed / queued" tile a few tiles away stayed frozen at
  // whatever the last archive fetch saw — the exact I2 defect class (row and
  // tile disagreeing about one run's numbers), relocated from the detail
  // pane to the aggregate tiles rather than fixed everywhere at once. Mapping
  // through the same `pickAuthority` call the rows already use closes it
  // the same way: every run in scope contributes its freshest known queue,
  // not whichever snapshot happened to be sitting in the archive payload.
  const aggregates = aggregateRuns(
    filtered.map((m) => pickAuthority([m.live], m.run)),
    now
  );

  // Task 7's own generalization of the identical fix-round-3 rule
  // immediately above: the wide "machine time by stage" tile sums
  // `runStageTotals` (lib/run-stats.ts, Task 2) over the SAME
  // `pickAuthority`-resolved authority every other cross-run number on this
  // page already reads, for the identical reason — a live-backed run's
  // still-open span has to come from its fresh live queue, not a stale
  // archive snapshot frozen mid-run. `runStageTotals` itself gates that open
  // span on `status === 'running'` (that function's own doc comment has the
  // full reasoning for why an archived, stopped run must never contribute
  // one), which is exactly why `pickAuthority`'s result — carrying a real
  // `status`, live or archived — is what gets passed to it, never a bare
  // `.queue` plucked out on its own.
  const machine = sumStageTotals(filtered.map((m) => runStageTotals(pickAuthority([m.live], m.run), now)));

  // Shared by the Live sheet and every day group below: both render a list of
  // rows against the one `selectedRow` and `now` this render already
  // computed, and factoring the `.map` out once is what keeps the two render
  // sites from drifting on the `isSelected` comparison.
  //
  // `key` is `runKey(...)`, not bare `run.runId` — the same M3 fix as
  // `mergeRuns`' own dedupe, and for the identical reason: two different
  // projects' runs could in principle share a `runId` (a second-precision
  // timestamp, not a global counter), and React's own reconciliation reads
  // `key` for identity exactly the way this list already treats it
  // everywhere else.
  //
  // It takes the row COMPONENT rather than branching inside, because the two
  // rows are genuinely different shapes at the same width (§8.4.1) and a
  // single component forking on "am I live" would be one element carrying
  // both designs — the thing this redraw split apart.
  const renderRows = (rows: readonly MergedRun[], Row: typeof HistoryRow | typeof LiveRow): JSX.Element[] =>
    rows.map((row) => (
      <Row
        key={runKey(row.run.project, row.run.runId)}
        row={row}
        now={now}
        isSelected={selectedRow !== undefined && selectedRow.run.project === row.run.project && selectedRow.run.runId === row.run.runId}
        onSelect={() => setSelected({ project: row.run.project, runId: row.run.runId })}
        parked={parkedOf(row)}
      />
    ));

  // The band's count line over every state (§8.4.1) — `3 live · 1 starting · 28
  // past`, and each count is a list actually on this page, so
  // the line can never disagree with what is under it. A zero segment is
  // dropped rather than printed: `0 starting` is a fact nobody needs, and the
  // empty states below already say when there is nothing at all.
  const countLine =
    [
      liveRows.length === 0 ? null : `${liveRows.length} live`,
      startingRows.length === 0 ? null : `${startingRows.length} starting`,
      remoteStartingRows.length === 0 ? null : `${remoteStartingRows.length} launching elsewhere`,
      history.length === 0 ? null : `${history.length} past`
    ]
      .filter((part) => part !== null)
      .join(' · ') || undefined;

  if (mode === 'ticks') {
    // The third page, and the first that needs no run from this component: it reads `GET /api/ticks` through its own hook, so switching to it adds one
    // request. The one thing handed over is where its policy chip goes — the Settings page below, a mode of this same component (#883).
    return (
      <div className="board runs-board">
        <TickMonitor onOpenTickSettings={() => setStoredMode('settings')} />
      </div>
    );
  }

  if (mode === 'settings') {
    // The fourth page: the cards that decide how runs start and what the watchdog and the tick may do. Like Ticks it needs nothing from this component's
    // run lists; the one thing it asks for is the `Live view in Runs` link's destination, which is this page's own mode store. Plain `.board`, not
    // `.runs-board`: that one is bounded to one viewport for History's inner scroll boxes, and this column of cards is taller than a 1000 px screen,
    // so inside it the last card would overflow the box and lose its bottom gap. The page scrolls instead, as Settings › General does.
    return (
      <div className="board">
        <RunsSettings onOpenWatchdog={() => setStoredMode('watchdog')} />
      </div>
    );
  }

  if (mode === 'watchdog') {
    // Its own PAGE, with its own band — not a body swapped in under a shared
    // header (§8.4.2). `liveRuns` is this component's own array, handed down
    // with this view's own `refresh`, so the page adds no second poller: what
    // it asks for is this same array, read again (#851).
    return (
      <div className="board runs-board">
        <WatchdogMonitor
          runs={liveRuns}
          onRunsStale={refreshRuns}
          /* The same three props the detail sheet hands `RunControls`, from
             the same `resumeGate` call and the same `resuming` mark — so the
             Resume the Watching sheet draws and the one the detail head draws
             are one control reading one gate, never two that agree. */
          gateFor={(project) => resumeGate(agents, project)}
          resuming={resuming}
          onOpenWatchdogSettings={onOpenWatchdogSettings}
          onChanged={(project, kind) => {
            if (kind === 'resume') noteResume(project);
            refreshRuns();
          }}
          onSelectRun={(project, runId) => {
            // Back to History, on that run's detail sheet: a monitor row IS a
            // run in that list. A key that names no row right now (a
            // filtered-out or archive-less run) resolves through
            // `selectedRow`'s existing lookup exactly as any other stale
            // selection does — the page still switches, and the sheet falls
            // back to the default row.
            setStoredMode('runs');
            setSelected({ project, runId });
          }}
        />
      </div>
    );
  }

  const empty = merged.length === 0 && startingRows.length === 0 && remoteStartingRows.length === 0;
  // The machine-wide usage-limit hold (#628), off the payload this view already reads. `null` once `until` is behind `now` — the render's own clock, so the
  // pill and every row's wall time agree about what has passed.
  const holdText = usageHold === null ? null : usageHoldChipText(usageHold, now, zone);

  return (
    // `runs-frame` (2026-09-17, DESIGN.md §8.4, "The wide board") is a measuring element and nothing else: no padding, no background, no border. It carries
    // `container-type: inline-size` so the rule below it can ask how wide this SECTION actually is — which a media query cannot answer here, because the
    // board's width is the window minus a 240 px rail, minus `--body-pad` twice, minus whatever `.wrap`'s cap is doing, all of it divided by `.shell`'s
    // `zoom`. At 120% text a 1920 px window leaves at most 1312 CSS px of board (1600 − 240 − 48), and a media query would happily lay three columns into it.
    //   It wraps History alone. Watchdog returns above this point and renders no frame: it has no figure strip to stand as a rail, and a container nobody
    // queries is a containment boundary for free.
    //   The frame is HERE rather than on `.wrap` or `.main` for a reason worth stating where someone might "simplify" it: `container-type: inline-size`
    // applies layout containment, and a layout-contained element becomes the containing block for every `position: fixed` descendant. The item modal and
    // the form sheets are fixed and render inside `.wrap` with no portal, so a container up there would pin them to the section instead of the viewport.
    // Nothing under Runs positions itself fixed today; whatever does must portal to `body`.
    <div className="runs-frame">
      {/* `runs-board` (task-16) is the modifier that bounds this section to one
          viewport — see its rule in styles.css for why the height is derived
          from layout rather than a `calc(100vh - <chrome>px)` constant.
          BoardView and ArchiveView keep rendering a bare `.board`. */}
      <div className="board runs-board">
        <Band title="Runs" sub={countLine} className="runs-band">
          {/* The usage-limit hold (#628, DESIGN.md §8.4): a `warn` Pill, not a Chip, because nothing here is clickable — §1's pill states a fact, and the
              fact is that this machine starts no agent work until the reset. It leads the right slot and is drawn whether or not the list has rows: a
              hold matters most when the run it stopped is the only thing on the page. Its `title` says where the hold came from — a transcript that hit
              the limit or the usage meter — because a person deciding whether to trust it needs to know which. */}
          {holdText !== null && usageHold !== null && (
            <span data-testid="runs-usage-hold">
              <Pill tone="warn" title={usageHoldChipTitle(usageHold)}>
                {holdText}
              </Pill>
            </span>
          )}
          {/* The controls appear exactly when there is a corpus for them to
              scope. With none, the band is a title over the empty state below —
              a range control over nothing is an instrument with no subject. */}
          {merged.length > 0 && (
            <>
              {/* `RUN_RANGES`' four steps as ONE segmented control, not a fifth
                  `<select>`: a select is right for the open-ended list of
                  project names nobody has memorised the position of, and wrong
                  for four FIXED choices a person flips between constantly while
                  reading history — and "always visible" also means the active
                  range reads at a glance, which a collapsed select cannot
                  offer. */}
              <Segmented value={range} options={RUN_RANGES.map((r) => ({ value: r, label: RANGE_BUTTON[r] }))} onChange={setRange} label="Range" />
              {/* A `Chip` wrapping its own native `<select>` — so a filter
                  looks like a filter on every page. `as: 'label'` is what makes
                  the chip the select's label rather than a button around it. */}
              <Chip as="label" data-testid="runs-project-chip">
                <select className="runs-project" aria-label="Project" value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)}>
                  <option value="all">All projects</option>
                  {projects.map((p) => (
                    <option key={p} value={p}>
                      {projectLabel(p)}
                    </option>
                  ))}
                </select>
              </Chip>
            </>
          )}
        </Band>

        {empty ? (
          // Task 5's own final copy for the genuinely-empty case, verbatim.
          //
          // task-21 added the second half of the condition, and it is the whole
          // point of that task: a project's FIRST run, in the 1–5 minutes before
          // `init` writes `run.json`, has an empty archive and an empty live
          // payload, so this string was what someone saw right after pressing
          // Orchestrate — "the click did nothing", stated by the one surface a
          // run is meant to be watched from.
          <p className="board-note">no runs yet</p>
        ) : (
          <>
            {/* The figure strip, directly under the band — the statistics lead
                the page (§8.4.1). Six cells reading `aggregateRuns` and nothing
                else: no prior-period delta (nothing computes one), no parked
                count (the aggregate does not keep it), no invented ratio. It
                hides with the list when the range or project filter empties it,
                because a row of zeros over `no runs in this range` would be
                six readings about a set the page has just said is empty. */}
            {filtered.length > 0 && (
              <FigureStrip testId="runs-tiles" className="runs-stats">
                <Figure
                  testId="runs-tile-runs"
                  label="runs"
                  value={aggregates.runs}
                  line={
                    <>
                    {/* One segment per status with runs, in STATUS_ORDER, width = its share of the runs, toned by `runTone`: the tile states a distribution,
                        and a row of five counts makes a reader do the division. Decoration over the glyph line below, which states the same counts in words.
                        Width is the `style` prop (CSSOM), never a markup attribute. */}
                    <span className="runs-status-bar" aria-hidden="true">
                      {STATUS_ORDER.filter((status) => aggregates.byStatus[status] > 0).map((status) => (
                        <span
                          key={status}
                          data-tone={runTone(status)}
                          style={{ width: `${((aggregates.byStatus[status] / Math.max(1, aggregates.runs)) * 100).toFixed(1)}%` }}
                        />
                      ))}
                    </span>
                    <span className="runs-figure-breakdown" data-testid="runs-figure-runs-line">
                      {STATUS_ORDER.map((status) => (
                        <span key={status} className="runs-figure-breakdown-item">
                          <span aria-hidden="true">{RUN_STATUS_GLYPH[status]}</span> {aggregates.byStatus[status]} {status}
                        </span>
                      ))}
                    </span>
                    </>
                  }
                />
                {/* "completed", not "merged": `itemsMerged` counts `branched`
                    alongside `merged` per spec §4, so a fully successful
                    branch-mode run (nothing reached `main`) used to render
                    "4/4 merged" over a queue that merged nothing at all — the
                    exact failure `branched` was invented to stop, reappearing
                    in a label. The line states the definition rather than
                    glossing it. */}
                <Figure
                  testId="runs-tile-merged"
                  label="completed / queued"
                  value={`${aggregates.itemsMerged}/${aggregates.itemsQueued}`}
                  line="merged or branched"
                />
                {/* "avg item work", not "avg item": `avgItemWorkMs` is
                    `itemDurationMs` averaged over completed items, first
                    non-pending arrival to the terminal stamp, which
                    deliberately EXCLUDES the queue-wait interval a bare "avg
                    item" reading would leave a person assuming is included. The
                    line states the exclusion outright. */}
                <Figure
                  testId="runs-tile-avg-item"
                  label="avg item work"
                  value={aggregates.avgItemWorkMs === null ? '—' : formatSpanCompact(aggregates.avgItemWorkMs)}
                  line="queue wait excluded"
                />
                <Figure
                  testId="runs-tile-fixloops"
                  label="rework / completed"
                  value={aggregates.fixLoopsPerMerged === null ? '—' : aggregates.fixLoopsPerMerged.toFixed(1)}
                  line="fix loops per completed item"
                  title="Total fix loops across every queued item, including ones that never finished, divided by how many completed — merged or branched — what each completion cost in rework."
                />
                {/* A rate over verification RUNS, not items, and the line says
                    which — the unit is the whole claim. */}
                <Figure
                  testId="runs-tile-verify"
                  label="verify pass"
                  value={aggregates.verifyPassRate === null ? '—' : `${Math.round(aggregates.verifyPassRate * 100)}%`}
                  line="of every verification run"
                />
                {/* The sixth cell, full width: the same `StageBars` widget the
                    detail sheet's own per-run rollup uses, so the two read as
                    one visual vocabulary at two scopes — one run there, however
                    many runs the range/project combination leaves in view here.
                    `RANGE_SCOPE[range]` names which scope this rendering is,
                    since — unlike the sheet's rollup, which is always "this one
                    run" — this cell's meaning changes every time the range
                    control does. No `value`: at full width the chart is the
                    cell's subject rather than a sparkline beside a number. */}
                <Figure wide testId="runs-tile-machine" label="machine time by stage" line={`${RANGE_SCOPE[range]} · queue wait excluded`}>
                  <div className="runs-figure-bars">
                    <StageBars totals={machine} testId="runs-tile-machine-bars" />
                  </div>
                </Figure>
              </FigureStrip>
            )}

            <div className="runs-split">
              {/* The 420 px list column: the Live sheet, then the History
                  sheet. `tabIndex={-1}` earns its place twice over (task-16):
                  the History sheet inside it is a scroll region and a scroll
                  region needs a programmatic focus target — both for the
                  exhausting-click handoff below and because a keyboard reader
                  who scrolls it needs somewhere for focus to be. It is -1, not
                  0: the row buttons inside are what keep the region operable
                  via Tab, so adding it to the tab order would only insert an
                  extra stop before them. */}
              <div className="runs-list" data-testid="runs-list" ref={listRef} tabIndex={-1}>
                {/* The Live sheet, drawn only when it has rows. An empty one
                    would be a heading over nothing — and "nothing is running"
                    is already what its absence says. Starting placeholders sit
                    above every real row: a run nobody can see yet is the most
                    recent thing that happened by construction. */}
                {(liveRows.length > 0 || startingRows.length > 0 || remoteStartingRows.length > 0) && (
                  <Sheet className="runs-live-sheet">
                    <SheetHead
                      title="Live"
                      sub={[
                        liveRows.length === 0 ? null : `${liveRows.length} ${liveRows.length === 1 ? 'run' : 'runs'}`,
                        startingRows.length === 0 ? null : `${startingRows.length} starting`,
                        remoteStartingRows.length === 0 ? null : `${remoteStartingRows.length} launching elsewhere`
                      ]
                        .filter((part) => part !== null)
                        .join(' · ')}
                    />
                    <div className="runs-rows" data-testid="runs-live-rows">
                      {startingRows.map((entry) => (
                        <StartingRow key={`starting:${entry.project}`} starting={entry} now={now} />
                      ))}
                      {remoteStartingRows.map((entry) => (
                        <RemoteStartingRow key={`starting-remote:${entry.machine}:${entry.project}`} entry={entry} view={dashboards} now={now} />
                      ))}
                      {renderRows(liveRows, LiveRow)}
                    </div>
                  </Sheet>
                )}

                <Sheet className="runs-history-sheet">
                  <SheetHead title="History" sub={`${history.length} ${history.length === 1 ? 'run' : 'runs'} · ${RANGE_SCOPE[range]}`} />
                  {/* Three states, and the ORDER of the checks is the whole
                      rule: an empty History sheet has to say WHY it is empty,
                      and only one of the three reasons is the range.
                        `merged.length === 0` is first because it is the one
                      case where the range cannot possibly be the reason —
                      there is no corpus to filter. It is reachable only
                      alongside a starting placeholder (with nothing at all the
                      page shows `no runs yet` instead), which is exactly the
                      window task-21 exists for: a project's FIRST run, before
                      `run.json` is written. Printing `no runs in this range`
                      there would send a person hunting through a range control
                      for runs that do not exist yet.
                        Then the range/project combination, and last the case
                      where every run in scope is still going. */}
                  {merged.length === 0 ? (
                    <div className="drawer-empty" data-testid="runs-empty-history">
                      nothing has finished yet
                    </div>
                  ) : filtered.length === 0 ? (
                    // A DIFFERENT fact from "no runs yet" above
                    // (`merged.length === 0`), which stays reachable only for a
                    // project with a genuinely empty history. This one fires
                    // when the range/project combination leaves nothing in
                    // `filtered` even though `merged` is not empty — the band
                    // and its controls stay mounted around it, because a person
                    // needs them on screen to widen back out of the empty
                    // combination they just created.
                    <div className="drawer-empty" data-testid="runs-empty-range">
                      no runs in this range
                    </div>
                  ) : history.length === 0 ? (
                    // Third: there IS a corpus and the filters left something in
                    // scope, but every one of those runs is still going. The
                    // Live sheet above is showing them; this one has nothing to
                    // show yet, and the range is not why.
                    <div className="drawer-empty" data-testid="runs-empty-history">
                      nothing has finished yet
                    </div>
                  ) : (
                    <>
                      {groups.map((group) => (
                        <div key={group.key} className="runs-day" data-testid={`runs-day-${group.key}`}>
                          <DayKicker>{group.label}</DayKicker>
                          <div className="runs-rows">{renderRows(group.rows, HistoryRow)}</div>
                        </div>
                      ))}
                      {/* task-16's `load more`, at the FOOT of the sheet and
                          INSIDE its scroll box — it is the end of the list, not
                          a fixture beside it. The label states the remaining
                          count rather than saying "more", so the button says
                          what it will do, and it is also what tells a reader
                          that a selection whose row sits below the window still
                          has list underneath it.
                            The exhausting click is the case worth handling: it
                          unmounts this control from under the pointer, which
                          drops focus to <body> and strands a keyboard reader at
                          the top of the document. Handing focus to the list
                          container puts them back at the region they were
                          reading. The check is `hiddenCount <= RUNS_PAGE_SIZE`,
                          evaluated against the value this click is about to
                          consume, not a re-read of state that has not updated
                          yet. */}
                      {hiddenCount > 0 && (
                        <div className="runs-load-more">
                          <Chip
                            variant="flat"
                            data-testid="runs-load-more"
                            onClick={() => {
                              setWindowSize((n) => n + RUNS_PAGE_SIZE);
                              if (hiddenCount <= RUNS_PAGE_SIZE) listRef.current?.focus();
                            }}
                          >
                            load more ({hiddenCount} older)
                          </Chip>
                        </div>
                      )}
                    </>
                  )}
                </Sheet>
              </div>

              {/* The detail sheet — one run, whole, BESIDE the list rather than
                  behind a click. `RunDetail` owns everything inside it,
                  including the head; the sheet and its layout class stay here,
                  since it is this file's own `.runs-split` grid that sizes it.
                    `selectedRow` is typed `MergedRun | undefined`, and since
                  task-21 the guard below is a REAL case rather than defensive
                  typing: a project whose only entry is a starting placeholder
                  reaches here with `orderedRows` genuinely empty, so
                  `orderedRows[0]` is `undefined` and this sheet renders
                  nothing. That is the designed outcome — `RunDetail` is keyed on
                  project + runId and a placeholder has no runId to give it, so
                  an empty sheet beside a starting row is strictly better than
                  one inventing a run to describe.
                    `selectedRow.live` (fix round 2) — not a fresh lookup into
                  `liveRuns` — is where the LIVE object comes from: `mergeRuns`
                  already did the project-AND-runId-matched lookup once, when it
                  built this row, and carries the result on `MergedRun` itself.
                  Re-deriving the same match here would be a second place that
                  lookup could drift from the first. */}
              <Sheet as="aside" className="runs-detail">
                <div data-testid="run-detail-slot">
                  {selectedRow !== undefined && (
                    // The `key` is load-bearing, not tidiness (#344). Without it React reused this one `RunDetail` — and the `RunControls` inside it —
                    // across a selection change and swapped only the props, so run A's open Stop confirm was drawn on run B's sheet, and its accept,
                    // closing over the current props, stopped B. Keyed, a new selection remounts the sheet and every piece of per-run state in it starts
                    // over, including any added later. `runKey` is the builder the list rows key on, so the sheet and its row cannot key differently;
                    // and it is project + runId alone, so the same run re-rendered by a poll, or moving from live to archived, keeps an open confirm.
                    <RunDetail
                      key={runKey(selectedRow.run.project, selectedRow.run.runId)}
                      summary={selectedRow.run}
                      live={selectedRow.live}
                      remote={selectedRow.remote}
                      machine={selectedRow.machine}
                      invisibleElsewhere={runInvisibleElsewhere(
                        pickAuthority([selectedRow.live], selectedRow.run),
                        projectSources.get(selectedRow.run.project)
                      )}
                      agentsOn={agents !== null && agents.enabled}
                      parked={selectedParked === null ? null : { run: selectedParked, onResolve: resolveParked }}
                      gate={resumeGate(agents, selectedRow.run.project)}
                      resuming={resuming.has(selectedRow.run.project)}
                      onChanged={(kind) => {
                        // `refreshRuns` alone is enough for a pause or a cancel:
                        // both flip `pauseRequested` on the live entry and change
                        // nothing the archive holds. A resume additionally needs
                        // the mark, since a paused run polls nothing by the
                        // ordinary rule. The archive's own refresh already fires
                        // when the fresh set changes.
                        if (kind === 'resume') noteResume(selectedRow.run.project);
                        refreshRuns();
                      }}
                    />
                  )}
                </div>
              </Sheet>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
