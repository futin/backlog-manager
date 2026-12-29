/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import { StageTrack } from '../../client/src/components/runs/StageTrack';
import { stepperStages } from '../../client/src/lib/run-time';
import type { RunQueueItem, RunStage } from '../../shared/types';

/**
 * `StageTrack` renders `stepperDots`'/`itemStageSpans`'s already-tested
 * output (run-time.ts, run-stats.ts) as the full-width, per-node-duration
 * stepper the design doc calls for. This suite exercises the RENDERING
 * decisions layered on top of that data — which of four sources fills a
 * node's value span, the segment-state algebra (`data-in`/`data-out`), the
 * fix-loop badge — against hand-built fixtures; it does not re-derive or
 * re-pin `stepperDots`'/`itemStageSpans`'s own arithmetic, which already has
 * its own suite in run-time.test.ts/run-stats.test.ts.
 *
 * Same fixed-clock convention as run-time.test.ts: `T0` and `at(offset)`,
 * with `now` always passed to the component explicitly rather than read
 * from the real clock — case 9 below is the one that pins that directly,
 * by rerendering with an advanced `now` and checking the reading advances
 * by exactly that much.
 *
 * `live` is passed explicitly too, for the same reason it has no default in
 * `stepperDots` (run-time.ts): whether the run holding this item is still
 * alive is not something the item can answer, and bug-15 was exactly the
 * caller never being asked. Every case below states `live={true}` — the
 * pre-bug-15 behaviour, so those assertions are unchanged — except the two
 * stalled cases at the end.
 *
 * `mergeModeEffective` is passed explicitly for the identical reason:
 * `stepperDots`'s own third parameter, `terminal`, has no default either
 * (this file's own two `mergeModeEffective` cases near the end are the
 * dedicated pin for that), and StageTrack derives `terminal` from this run
 * field rather than the item, since which success exit a run is aiming for
 * is a fact about the RUN, not the item. Every other case below states
 * `mergeModeEffective="merge"` — today's only mode, and the value that
 * reproduces `STEPPER_STAGES`'s old fixed 'merged' ending byte for byte —
 * so none of those assertions changes meaning.
 *
 * `fixLoopLimit` is the RUN's too, and is `undefined` for a remote run, whose claim comments publish no limit. Every case states it as `undefined` — the
 * badge as it always read — except the table at the end, which is the pin for the limit.
 */
const T0 = Date.parse('2026-08-31T09:20:45Z');

function at(offsetMs: number): string {
  return new Date(T0 + offsetMs).toISOString();
}

/**
 * The local `HH:MM` `formatClock` (run-time.ts) would print for this stamp,
 * built the same hand way the drawer suite's own clock assertions
 * already are, rather than importing the function under (indirect) test.
 */
function clockOf(iso: string): string {
  const local = new Date(Date.parse(iso));
  const hh = `${local.getHours()}`.padStart(2, '0');
  const mm = `${local.getMinutes()}`.padStart(2, '0');
  return `${hh}:${mm}`;
}

/** Just the four fields StageTrack reads — never a whole RunQueueItem, which would bury them. */
function trackItem(
  id: string,
  stage: RunStage,
  stageAt: Partial<Record<RunStage, string>>,
  fixLoops = 0
): Pick<RunQueueItem, 'id' | 'stage' | 'stageAt' | 'fixLoops'> {
  return { id, stage, stageAt, fixLoops };
}

describe('StageTrack', () => {
  it('renders seven nodes, one per stepperStages entry, in pipeline order, each named for its own stage', () => {
    const { container } = render(
      <StageTrack
        item={trackItem('bug-1', 'pending', { pending: at(0) })}
        now={T0}
        live={true}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );

    const nodes = Array.from(container.querySelectorAll('.run-track-node'));
    expect(nodes).toHaveLength(7);
    // Order asserted structurally, not just by count — same reasoning
    // stage-bars.test.tsx pins its own row order on: the seven columns only
    // stay meaningful if `fixing` sits at the same position every render.
    // `stepperStages('merged')` because this render is merge mode
    // (`mergeModeEffective="merge"` above) — the same seven-entry list the
    // old fixed `STEPPER_STAGES` constant used to be.
    expect(nodes.map((n) => n.getAttribute('data-testid'))).toEqual(stepperStages('merged').map((stage) => `run-track-bug-1-${stage}`));
    nodes.forEach((node, i) => {
      expect(node.querySelector('.run-track-name')).toHaveTextContent(stepperStages('merged')[i]);
    });

    // The grid container's own class, asserted nowhere else in this file. A
    // typo in that one string silently drops the whole track LAYOUT while
    // every per-node assertion above keeps passing, because they all resolve
    // through `data-testid` rather than through the CSS.
    expect(screen.getByTestId('run-track-bug-1')).toHaveClass('run-track');

    // Every dot is decorative: the sibling `.run-track-name` span carries the
    // stage word, so a dot with an accessible name of its own would make a
    // screen reader read each stage twice. `aria-hidden` is what makes that
    // true, and until now nothing pinned it.
    const dots = container.querySelectorAll('.run-track-dot');
    expect(dots).toHaveLength(7);
    dots.forEach((dot) => expect(dot).toHaveAttribute('aria-hidden', 'true'));
  });

  // Regression guard: merge mode must render exactly as it does today. This
  // and the branch-mode case right after it are the dedicated pin the brief
  // calls for — every other case in this file already renders in merge mode
  // implicitly, but none of them asserts the seventh node's own TEXT the way
  // these two do.
  it("names the seventh node `merged` when the run's effective mode is merge", () => {
    const stageAt = {
      pending: at(0),
      dispatched: at(10_000),
      inspecting: at(20_000),
      reviewing: at(30_000),
      verifying: at(40_000),
      merging: at(50_000),
      merged: at(60_000)
    };
    render(<StageTrack item={trackItem('bug-10', 'merged', stageAt)} now={T0 + 100_000} live={true} mergeModeEffective="merge" fixLoopLimit={undefined} />);
    expect(screen.getByTestId('run-track-bug-10-merged').querySelector('.run-track-name')).toHaveTextContent('merged');
  });

  // The branch-mode counterpart: same shape of run, `mergeModeEffective`
  // flipped to 'branch' — the seventh node's own word has to follow, not
  // just its stage key. `stage: 'branched'` on the item itself is what a
  // branch-mode run actually stamps a finished item with (RunStage's own doc
  // comment, shared/types.ts); StageTrack has no other way to learn which
  // word to print, since the item alone cannot say what mode the run around
  // it is in.
  it("names the seventh node `branched` when the run's effective mode is branch", () => {
    const stageAt = {
      pending: at(0),
      dispatched: at(10_000),
      inspecting: at(20_000),
      reviewing: at(30_000),
      verifying: at(40_000),
      merging: at(50_000),
      branched: at(60_000)
    };
    render(<StageTrack item={trackItem('bug-11', 'branched', stageAt)} now={T0 + 100_000} live={true} mergeModeEffective="branch" fixLoopLimit={undefined} />);
    expect(screen.getByTestId('run-track-bug-11-branched').querySelector('.run-track-name')).toHaveTextContent('branched');
  });

  // The mixed-run disagreement a run-time review found (design §5.2): a
  // merge-mode run denied a merge partway through the queue flips
  // `mergeModeEffective` to `'branch'` for the REST of the run, but an
  // earlier item that already reached `merged` before the denial keeps its
  // own finished stage forever — the run's field moves on, this item does
  // not. Rendering that earlier item's row with the run's now-`'branch'`
  // field taken at face value would derive `terminal: 'branched'`, so the
  // seventh dot would look for a `branched` key this item's `stageAt` never
  // got: hollow, with its genuine finish time gone, directly beneath a stage
  // chip elsewhere on the row still printing `merged`. This item's own
  // `stage` must win instead — filled, not hollow, and still showing when it
  // finished.
  it("renders a merged item's seventh node as merged, filled with its finish time, even when the run has since moved to branch mode", () => {
    const stageAt = {
      pending: at(0),
      dispatched: at(10_000),
      inspecting: at(20_000),
      reviewing: at(30_000),
      verifying: at(40_000),
      merging: at(50_000),
      merged: at(60_000)
    };
    render(<StageTrack item={trackItem('bug-12', 'merged', stageAt)} now={T0 + 100_000} live={true} mergeModeEffective="branch" fixLoopLimit={undefined} />);

    const node = screen.getByTestId('run-track-bug-12-merged');
    expect(node.querySelector('.run-track-name')).toHaveTextContent('merged');
    expect(node.querySelector('.run-track-dot')).toHaveClass('run-track-dot-filled');

    const val = screen.getByTestId('run-track-bug-12-merged-val');
    expect(val).toHaveClass('run-track-val-when');
    expect(val).toHaveTextContent(clockOf(at(60_000)));

    // No stray eighth `branched` node was invented for this render, and no
    // dangling hollow `merged` slot sits unrendered either — the track is
    // still exactly seven nodes, `merged` occupying the one terminal slot.
    expect(screen.queryByTestId('run-track-bug-12-branched')).not.toBeInTheDocument();
  });

  it("prints each visited node's own stage span, the finish clock on merged, and leaves a cleanly-skipped stage hollow on a green line", () => {
    const stageAt = {
      pending: at(0),
      preflight: at(15_000),
      dispatched: at(60_000),
      inspecting: at(360_000),
      reviewing: at(380_000),
      verifying: at(700_000),
      merging: at(760_000),
      merged: at(772_000)
    };
    render(<StageTrack item={trackItem('bug-2', 'merged', stageAt)} now={T0 + 1_000_000} live={true} mergeModeEffective="merge" fixLoopLimit={undefined} />);

    expect(screen.getByTestId('run-track-bug-2-dispatched-val')).toHaveTextContent('5m 00s');
    expect(screen.getByTestId('run-track-bug-2-inspecting-val')).toHaveTextContent('20s');
    expect(screen.getByTestId('run-track-bug-2-reviewing-val')).toHaveTextContent('5m 20s');
    expect(screen.getByTestId('run-track-bug-2-verifying-val')).toHaveTextContent('1m 00s');
    expect(screen.getByTestId('run-track-bug-2-merging-val')).toHaveTextContent('12s');

    // `fixing` was never visited, but sits between two visited neighbours
    // (reviewing, verifying) — an unbroken line straight through it, and
    // since task-38 the SKIPPED dot rather than the hollow one: the item went
    // past this stage without needing it, which is a different fact from "not
    // there yet" and is drawn with a dashed ring rather than the plain one.
    // `data-node` carries the same verdict as an attribute so a reader (and
    // the stylesheet) has one value to key on rather than a class list.
    const fixingNode = screen.getByTestId('run-track-bug-2-fixing');
    expect(fixingNode.querySelector('.run-track-dot')).toHaveClass('run-track-dot-skipped');
    expect(fixingNode).toHaveAttribute('data-node', 'skipped');
    const fixingVal = screen.getByTestId('run-track-bug-2-fixing-val');
    expect(fixingVal).toHaveTextContent('—');
    expect(fixingVal).toHaveClass('run-track-val-none');
    expect(fixingNode).toHaveAttribute('data-in', 'done');
    expect(fixingNode).toHaveAttribute('data-out', 'done');

    const mergedVal = screen.getByTestId('run-track-bug-2-merged-val');
    expect(mergedVal).toHaveClass('run-track-val-when');
    expect(mergedVal).toHaveTextContent(clockOf(at(772_000)));

    expect(screen.getByTestId('run-track-bug-2-dispatched')).toHaveAttribute('data-in', 'none');
    expect(screen.getByTestId('run-track-bug-2-merged')).toHaveAttribute('data-out', 'none');
  });

  it('rings the current node, ticks its value from `now`, hollows what is still ahead, and carries the fix-loop badge', () => {
    const stageAt = {
      pending: at(0),
      dispatched: at(10_000),
      inspecting: at(20_000),
      reviewing: at(30_000),
      fixing: at(40_000)
    };
    render(<StageTrack item={trackItem('bug-3', 'fixing', stageAt, 1)} now={T0 + 684_000} live={true} mergeModeEffective="merge" fixLoopLimit={undefined} />);

    const fixingNode = screen.getByTestId('run-track-bug-3-fixing');
    expect(fixingNode.querySelector('.run-track-dot')).toHaveClass('run-track-dot-current');
    expect(fixingNode).toHaveAttribute('data-in', 'live');
    // The OUT segment of a current node, checked on a current node for the
    // first time here: `segmentState` only paints a segment `done` once the
    // node is strictly behind `lastVisited`, so the line LEAVING the node the
    // run is sitting on is `idle` — nothing has happened past it yet. Asserted
    // beside `data-in` because the pair is what draws the seam between done
    // and not-yet, and only half of it was pinned.
    expect(fixingNode).toHaveAttribute('data-out', 'idle');
    expect(screen.getByTestId('run-track-bug-3-fixing-val')).toHaveTextContent('10m 44s');

    for (const stage of ['verifying', 'merging', 'merged']) {
      const node = screen.getByTestId(`run-track-bug-3-${stage}`);
      expect(node.querySelector('.run-track-dot')).toHaveClass('run-track-dot-hollow');
      expect(node).toHaveAttribute('data-in', 'idle');
      expect(screen.getByTestId(`run-track-bug-3-${stage}-val`)).toHaveTextContent('—');
    }

    const badge = screen.getByTestId('run-track-bug-3-loops');
    expect(badge).toHaveTextContent('×1');
    expect(badge).toHaveAttribute('title', '1 fix loop');
    expect(badge).toHaveAttribute('aria-label', '1 fix loop');
    // A roleless <span> maps to `generic`, on which ARIA 1.2 prohibits an
    // accessible name — so without this role the `aria-label` right above is
    // not reliably announced. `title` stays the sighted-hover affordance.
    expect(badge).toHaveAttribute('role', 'img');
  });

  it('pluralises the fix-loop badge at 2 and renders no badge at all when fixLoops is 0', () => {
    const stageAt = { pending: at(0), dispatched: at(10_000), fixing: at(40_000) };

    const { rerender } = render(
      <StageTrack
        item={trackItem('bug-4', 'fixing', stageAt, 2)}
        now={T0 + 100_000}
        live={true}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );
    const badge = screen.getByTestId('run-track-bug-4-loops');
    expect(badge).toHaveTextContent('×2');
    expect(badge).toHaveAttribute('aria-label', '2 fix loops');

    rerender(<StageTrack item={trackItem('bug-4', 'fixing', stageAt, 0)} now={T0 + 100_000} live={true} mergeModeEffective="merge" fixLoopLimit={undefined} />);
    expect(screen.queryByTestId('run-track-bug-4-loops')).not.toBeInTheDocument();
  });

  it('renders a fully hollow track for a pending item, with no live segment anywhere', () => {
    const { container } = render(
      <StageTrack
        item={trackItem('bug-5', 'pending', { pending: at(0) })}
        now={T0}
        live={true}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );

    expect(screen.getByTestId('run-track-bug-5')).toBeInTheDocument();

    const dots = container.querySelectorAll('.run-track-dot');
    expect(dots).toHaveLength(7);
    dots.forEach((dot) => expect(dot).toHaveClass('run-track-dot-hollow'));

    container.querySelectorAll('.run-track-node').forEach((node) => {
      expect(['none', 'idle']).toContain(node.getAttribute('data-in'));
      expect(['none', 'idle']).toContain(node.getAttribute('data-out'));
    });
    expect(container.querySelectorAll('[data-in="live"]')).toHaveLength(0);
  });

  it('renders nothing for an ungroomed item', () => {
    const { container } = render(
      <StageTrack
        item={trackItem('bug-6', 'ungroomed', {})}
        now={T0}
        live={true}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );

    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId('run-track-bug-6')).not.toBeInTheDocument();
  });

  // #1043: seven empty dots for an item the run never worked read as a pipeline that is about to start. `ungroomed` was the only one of these left out.
  it.each(['skipped', 'ungroomed'] as const)('renders nothing for a %s item whose only stamps come before the track’s first stage', (stage) => {
    const { container } = render(
      <StageTrack
        item={trackItem('bug-61', stage, { pending: at(0), preflight: at(1_000), [stage]: at(2_000) })}
        now={T0}
        live={false}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );

    expect(container).toBeEmptyDOMElement();
  });

  it.each(['skipped', 'ungroomed'] as const)('keeps the track of a %s item that was dispatched first: the stages it reached are a fact', (stage) => {
    render(
      <StageTrack
        item={trackItem('bug-62', stage, { pending: at(0), dispatched: at(5_000), [stage]: at(9_000) })}
        now={T0 + 9_000}
        live={false}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );

    expect(screen.getByTestId('run-track-bug-62')).toBeInTheDocument();
  });

  it('keeps the hollow track of an item that is only waiting in a live run', () => {
    render(
      <StageTrack item={trackItem('bug-63', 'pending', { pending: at(0) })} now={T0} live={true} mergeModeEffective="merge" fixLoopLimit={undefined} />
    );

    expect(screen.getByTestId('run-track-bug-63')).toBeInTheDocument();
  });

  it('fills through the last-visited stage on a parked item, rings nothing, and reads the merged value as — rather than a clock', () => {
    const stageAt = { pending: at(0), dispatched: at(5_000), inspecting: at(10_000) };
    const { container } = render(
      <StageTrack
        item={trackItem('bug-7', 'parked', stageAt)}
        now={T0 + 500_000}
        live={true}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );

    expect(screen.getByTestId('run-track-bug-7-dispatched').querySelector('.run-track-dot')).toHaveClass('run-track-dot-filled');
    // `inspecting` is visited (filled) but, unlike bug-2's `fixing` gap, it is
    // the item's own LAST recorded arrival — nothing came after it for
    // `itemStageSpans` to measure it against, so it reads — same as a hollow
    // node despite being filled. Visited and "has a value" are not the same
    // fact, and this is the case that tells them apart.
    expect(screen.getByTestId('run-track-bug-7-inspecting').querySelector('.run-track-dot')).toHaveClass('run-track-dot-filled');
    expect(screen.getByTestId('run-track-bug-7-inspecting-val')).toHaveTextContent('—');
    expect(container.querySelectorAll('.run-track-dot-current')).toHaveLength(0);

    const mergedVal = screen.getByTestId('run-track-bug-7-merged-val');
    expect(mergedVal).toHaveTextContent('—');
    expect(mergedVal).toHaveClass('run-track-val-none');
    expect(mergedVal).not.toHaveClass('run-track-val-when');
  });

  // The FILLED counterpart of the parked case right above, and the one node
  // rung 2 used to get wrong. `bug-7` reaches `-none` through rung 4 because
  // its terminal node is HOLLOW; this item's terminal node is filled — the
  // item is `merged` — and rung 2 therefore fires for it. When the stamp will
  // not parse there is no clock to print, and printing `—` in the `-when`
  // register would claim `--ink2` ("a real fact, a different one") for a fact
  // the node does not have. It falls through to rung 4 instead, so `--ink3`
  // ("nothing was recorded") is the single register every `—` on the track
  // uses.
  it('reads the terminal node as — with -none, not -when, when its own stamp will not parse', () => {
    const stageAt = {
      pending: at(0),
      dispatched: at(10_000),
      inspecting: at(20_000),
      reviewing: at(30_000),
      verifying: at(40_000),
      merging: at(50_000),
      merged: 'garbage'
    };
    render(<StageTrack item={trackItem('bug-9', 'merged', stageAt)} now={T0 + 100_000} live={true} mergeModeEffective="merge" fixLoopLimit={undefined} />);

    const node = screen.getByTestId('run-track-bug-9-merged');
    // Filled, not hollow — otherwise this would be the parked case again and
    // would pass without rung 2 ever being reached.
    expect(node.querySelector('.run-track-dot')).toHaveClass('run-track-dot-filled');

    const val = screen.getByTestId('run-track-bug-9-merged-val');
    expect(val).toHaveTextContent('—');
    expect(val).toHaveClass('run-track-val-none');
    expect(val).not.toHaveClass('run-track-val-when');
  });

  it("reads a hollow — with -none when the current stage's own stamp will not parse", () => {
    const stageAt = { dispatched: at(0), inspecting: at(10_000), reviewing: at(20_000), fixing: 'garbage' };
    render(<StageTrack item={trackItem('bug-8', 'fixing', stageAt)} now={T0 + 100_000} live={true} mergeModeEffective="merge" fixLoopLimit={undefined} />);

    const fixingVal = screen.getByTestId('run-track-bug-8-fixing-val');
    expect(fixingVal).toHaveTextContent('—');
    expect(fixingVal).toHaveClass('run-track-val-none');
  });

  /**
   * bug-15, on the surface it was filed from. An aborted run's in-flight item
   * is frozen at a non-terminal stage: the node it died on must read as
   * STALLED — amber, static — and not as `run-track-dot-current`, the cyan
   * pulsing dot that is this app's one "happening right now" signal. Its
   * segment must not sweep either: `data-in="stalled"`, never `"live"`.
   *
   * The value under the node is still printed, and that is deliberate: with
   * the clock clamped at the run's last heartbeat it is a bounded, honest
   * reading — "it died 7m 24s into dispatch" — which is the single most
   * useful thing the track can say about a run that stopped.
   */
  it('renders the stage a stopped run died on as a stalled node with a frozen reading', () => {
    const stageAt = { pending: at(0), preflight: at(10_911), dispatched: at(30_436) };
    // The clamped clock a stopped run hands down (`runClockMs`): its own last
    // heartbeat, not `now` — here 7m 24s after the item reached `dispatched`.
    const frozenClock = T0 + 30_436 + 444_000;
    render(<StageTrack item={trackItem('bug-2', 'dispatched', stageAt)} now={frozenClock} live={false} mergeModeEffective="merge" fixLoopLimit={undefined} />);

    const node = screen.getByTestId('run-track-bug-2-dispatched');
    expect(node.querySelector('.run-track-dot')).toHaveClass('run-track-dot-stalled');
    expect(node.querySelector('.run-track-dot')).not.toHaveClass('run-track-dot-current');
    // `dispatched` is the FIRST node, so it has no incoming segment at all
    // (`data-in="none"`, the same as on a live run) — what matters here is
    // that it is not the animated `"live"` lead-in. The mid-track case below
    // is the one that pins the stalled segment itself.
    expect(node.getAttribute('data-in')).toBe('none');
    expect(screen.getByTestId('run-track-bug-2-dispatched-val')).toHaveTextContent('7m 24s');
  });

  // The stalled segment, on a node that actually has one: a static amber
  // lead-in (`data-in="stalled"`), never the `run-track-sweep` gradient the
  // `"live"` value animates — a sweep is a claim about right now.
  it('leads into a stalled node with a static segment rather than the animated sweep', () => {
    const stageAt = { dispatched: at(0), inspecting: at(60_000), reviewing: at(120_000) };
    const { container } = render(
      <StageTrack
        item={trackItem('bug-4', 'reviewing', stageAt)}
        now={T0 + 180_000}
        live={false}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );

    expect(screen.getByTestId('run-track-bug-4-reviewing').getAttribute('data-in')).toBe('stalled');
    expect(container.querySelectorAll('[data-in="live"]')).toHaveLength(0);
    expect(container.querySelectorAll('.run-track-dot-current')).toHaveLength(0);
    // The two nodes it passed through are still plain green: only the stage
    // it died ON changes state, never its history.
    expect(screen.getByTestId('run-track-bug-4-dispatched').querySelector('.run-track-dot')).toHaveClass('run-track-dot-filled');
  });

  // A null clock is what `runClockMs` answers for a stopped run whose own
  // heartbeat will not parse: the node is still stalled (the item IS there),
  // but there is no instant to measure the span against, so the value reads
  // the honest dash rather than a number nobody can source.
  it('reads a stalled node as — when the run can prove no instant at all', () => {
    const stageAt = { pending: at(0), dispatched: at(30_000) };
    render(<StageTrack item={trackItem('bug-3', 'dispatched', stageAt)} now={null} live={false} mergeModeEffective="merge" fixLoopLimit={undefined} />);

    expect(screen.getByTestId('run-track-bug-3-dispatched').querySelector('.run-track-dot')).toHaveClass('run-track-dot-stalled');
    const val = screen.getByTestId('run-track-bug-3-dispatched-val');
    expect(val).toHaveTextContent('—');
    expect(val).toHaveClass('run-track-val-none');
  });

  it('reads its current-stage value from the `now` prop, never the real clock', () => {
    const stageAt = { dispatched: at(0), inspecting: at(5_000), reviewing: at(10_000), fixing: at(15_000) };
    const item = trackItem('bug-9', 'fixing', stageAt);

    const { rerender } = render(<StageTrack item={item} now={T0 + 135_000} live={true} mergeModeEffective="merge" fixLoopLimit={undefined} />);
    expect(screen.getByTestId('run-track-bug-9-fixing-val')).toHaveTextContent('2m 00s');

    rerender(<StageTrack item={item} now={T0 + 195_000} live={true} mergeModeEffective="merge" fixLoopLimit={undefined} />);
    expect(screen.getByTestId('run-track-bug-9-fixing-val')).toHaveTextContent('3m 00s');
  });
});

/**
 * task-38's fourth drawn node state (DESIGN.md §8.4.3). `StageTrack` derives
 * `skipped` for itself rather than `stepperDots` growing a member, because it
 * is a PRESENTATION state: the lib answers "did this item arrive at this
 * stage" from `stageAt`, and for a fix-free item at `fixing` the honest answer
 * is `hollow`. What turns that into `skipped` is the hollow-on-green boundary
 * this component already computes, plus the fix-loop count.
 *
 * The pair these cases exist to keep apart is `skipped` and not-reached. Both
 * are unfilled and both read `—` underneath, so if the component ever stopped
 * distinguishing them nothing else in this suite would notice.
 */
describe('StageTrack — the skipped node', () => {
  it('draws a fix-free `fixing` node the item has passed as skipped, not as not-reached', () => {
    render(
      <StageTrack
        item={trackItem('s-1', 'merged', {
          dispatched: at(0),
          inspecting: at(1_000),
          reviewing: at(2_000),
          verifying: at(3_000),
          merging: at(4_000),
          merged: at(5_000)
        })}
        now={T0 + 10_000}
        live={false}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );
    expect(screen.getByTestId('run-track-s-1-fixing')).toHaveAttribute('data-node', 'skipped');
  });

  /*
    The condition that keeps the two apart. An item still at `reviewing` has
    not reached `fixing` either, and drawing THAT as "never needed" would be
    the component asserting an outcome the run has not had yet.
  */
  it('draws a `fixing` node the item has not reached yet as not-reached', () => {
    render(
      <StageTrack
        item={trackItem('s-2', 'reviewing', { dispatched: at(0), inspecting: at(1_000), reviewing: at(2_000) })}
        now={T0 + 10_000}
        live={true}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );
    expect(screen.getByTestId('run-track-s-2-fixing')).toHaveAttribute('data-node', 'hollow');
  });

  /*
    A non-zero count on a hollow `fixing` node is a run file that disagrees
    with itself. The honest rendering of that is the plain not-reached ring —
    never a claim the stage was never needed, which the count contradicts.
  */
  it('refuses to call a `fixing` node skipped when the item recorded fix loops', () => {
    render(
      <StageTrack
        item={trackItem(
          's-3',
          'merged',
          { dispatched: at(0), inspecting: at(1_000), reviewing: at(2_000), verifying: at(3_000), merging: at(4_000), merged: at(5_000) },
          2
        )}
        now={T0 + 10_000}
        live={false}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );
    expect(screen.getByTestId('run-track-s-3-fixing')).toHaveAttribute('data-node', 'hollow');
  });

  /*
    Only `fixing` is ever skipped — that is the design's own scope, and it
    matters because every other stage on the track is one the pipeline either
    ran or has not reached. `inspecting` passed without a stamp is
    hollow-on-green, which the track already draws as an unbroken line; a
    dashed ring there would say "never needed" about a stage that is always
    needed.
  */
  it('never calls any other passed-but-unstamped node skipped', () => {
    render(
      <StageTrack
        item={trackItem('s-4', 'merged', { dispatched: at(0), reviewing: at(2_000), verifying: at(3_000), merging: at(4_000), merged: at(5_000) })}
        now={T0 + 10_000}
        live={false}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );
    expect(screen.getByTestId('run-track-s-4-inspecting')).toHaveAttribute('data-node', 'hollow');
  });

  /*
    The `×N` badge is a property of the stage it counts and of no other, and
    it only exists at all above zero — `run-track-<id>-loops` is emitted on
    the `fixing` node alone.
  */
  it('badges the fixing node with ×N only when the item ran fix loops', () => {
    const stamps = { dispatched: at(0), fixing: at(1_000), merged: at(5_000) };
    const { unmount } = render(
      <StageTrack
        item={trackItem('s-5', 'merged', stamps, 3)}
        now={T0 + 10_000}
        live={false}
        mergeModeEffective="merge"
        fixLoopLimit={undefined}
      />
    );
    const badge = screen.getByTestId('run-track-s-5-loops');
    expect(badge).toHaveTextContent('×3');
    expect(screen.getByTestId('run-track-s-5-fixing')).toContainElement(badge);
    // Last in its column, under the duration: beside the dot it would reach the next node's (run-track-style.test.ts has the widths).
    expect(screen.getByTestId('run-track-s-5-fixing').lastElementChild).toBe(badge);
    unmount();

    render(<StageTrack item={trackItem('s-6', 'merged', stamps, 0)} now={T0 + 10_000} live={false} mergeModeEffective="merge" fixLoopLimit={undefined} />);
    expect(screen.queryByTestId('run-track-s-6-loops')).toBeNull();
  });

  /*
    With the run's limit known the badge is a reading against it, `2 of 4`; with none it stays the bare count, because a figure this board only guessed must
    not be drawn as if the run had recorded it. A count past the limit is real — a person who answers the hand-over with "keep fixing" earns another loop — and
    `3 of 2` would read as a mistake, so there the badge is the count and the hover text names the limit. The plural follows the limit where one is shown.
  */
  it.each([
    { fixLoops: 2, fixLoopLimit: 4, text: '2 of 4', name: '2 of 4 fix loops' },
    { fixLoops: 1, fixLoopLimit: 2, text: '1 of 2', name: '1 of 2 fix loops' },
    { fixLoops: 1, fixLoopLimit: 1, text: '1 of 1', name: '1 of 1 fix loop' },
    { fixLoops: 3, fixLoopLimit: 2, text: '×3', name: '3 fix loops, limit 2' },
    { fixLoops: 2, fixLoopLimit: undefined, text: '×2', name: '2 fix loops' },
    { fixLoops: 1, fixLoopLimit: undefined, text: '×1', name: '1 fix loop' }
  ])('reads $fixLoops loops against a limit of $fixLoopLimit as "$text"', ({ fixLoops, fixLoopLimit, text, name }) => {
    const item = trackItem('l-1', 'fixing', { dispatched: at(0), fixing: at(1_000) }, fixLoops);
    render(<StageTrack item={item} now={T0 + 10_000} live={true} mergeModeEffective="merge" fixLoopLimit={fixLoopLimit} />);

    const badge = screen.getByTestId('run-track-l-1-loops');
    expect(badge.textContent).toBe(text);
    expect(badge).toHaveAttribute('title', name);
    expect(badge).toHaveAttribute('aria-label', name);
  });

  it('draws no badge for an item with no fix loop, whatever the limit', () => {
    const item = trackItem('l-2', 'dispatched', { dispatched: at(0) });
    render(<StageTrack item={item} now={T0 + 10_000} live={true} mergeModeEffective="merge" fixLoopLimit={4} />);

    expect(screen.queryByTestId('run-track-l-2-loops')).not.toBeInTheDocument();
  });
});
