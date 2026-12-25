/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

import BoardView from '../../client/src/components/board/BoardView';
import { liveBarFor } from '../../client/src/lib/live-bar';
import rawFixture from '../fixtures/orchestrator-run.json';
import { daysAgoDate } from '../helpers/dates';
import { pickStatus } from '../helpers/filter-bar';
import { CLAIM_STALE_MS } from '../../shared/types';
import type {
  AgentsStatus,
  BacklogItem,
  ItemHolder,
  OrchestratorRun,
  OrchestratorRunsPayload,
  ProjectSummary,
  RunQueueItem,
  RunStage,
  RunWatchdog
} from '../../shared/types';
import { OrchestratorRunsProvider } from '../../client/src/hooks/OrchestratorRunsContext';

/**
 * The card's live strip, driven through the real `BoardView` against the
 * contract run fixture — `liveBarFor`'s precedence, the elapsed reading it
 * anchors on, and the column order the same rank produces.
 *
 * This file was `orchestrator-strip.test.tsx` until task-37, and it carried
 * two more suites: `RunStrip`'s own (the live, crashed and paused strips) and
 * the board's rendering of them. Both went with the component (DESIGN.md
 * §8.3's "What leaves"). A one-chip replacement followed and was itself removed
 * later: the Runs page now owns every reading of a live run, and the Board band
 * carries none.
 *
 * Everything below is the half that did NOT move: the cards. task-9 pinned 13
 * cases here and every one of them still holds, because this task restyled
 * `liveBarFor`'s output and rederived none of it. The selectors moved
 * (`.board-card-live` is the strip; the cyan/amber `-run` modifier is gone,
 * one `--fill-live` hatched fill covering both readings) and the behaviour did
 * not.
 */

// Same translation orchestrator-hook.test.tsx (Task 10) already uses: the
// fixture file is plain JSON, so without this cast its string fields widen
// to `string` instead of the narrower literal unions (RunStage, etc) that
// BoardView actually keys its behaviour on.
const fixture = rawFixture as OrchestratorRun;

// `watchdog?` joins the wrapper shape here (orchestrator-watchdog design
// §4.1's own addition to `OrchestratorRunsPayload`'s run entries): no case
// below builds one, but the payload this board reads carries it and a type
// that dropped it would let a case hand `BoardView` a shape the endpoint
// never sends.
type Payload = OrchestratorRun & { fresh: boolean; pastRuns: number; pauseRequested: boolean; stopRequested: boolean; watchdog?: RunWatchdog };

describe('BoardView: card live strips', () => {
  const PROJECTS: ProjectSummary[] = [
    {
      name: 'alpha',
      path: '/abs/alpha',
      createdAt: '2026-08-26T00:00:00.000Z',
      missing: false,
      counts: { bugs: 0, ideas: 0, tasks: 1, refactors: 0, 'out-of-scope': 0 },
      source: 'files',
      repo: null,
      polledAt: null,
      access: null,
      detail: null,
      interval: null
    },
    {
      name: 'beta',
      path: '/abs/beta',
      createdAt: '2026-08-26T00:00:00.000Z',
      missing: false,
      counts: { bugs: 0, ideas: 0, tasks: 0, refactors: 0, 'out-of-scope': 0 },
      source: 'files',
      repo: null,
      polledAt: null,
      access: null,
      detail: null,
      interval: null
    }
  ];

  const AGENTS_STATUS: AgentsStatus = {
    enabled: true,
    reachable: true,
    remoteAnswer: true,
    spawnAvailable: true,
    spawnMaxPermission: 'auto',
    projectPaths: ['/abs/alpha', '/abs/beta']
  };

  function fakeItem(over: Partial<BacklogItem>): BacklogItem {
    const base: BacklogItem = {
      id: 'task-14',
      title: 'wire the heartbeat',
      created: daysAgoDate(2),
      started: '',
      tags: [],
      updated: '',
      lastCommit: '',
      phase: '',
      groomElapsed: 0,
      executeElapsed: 0,
      groomTokens: 0,
      executeTokens: 0,
      kind: '',
      section: 'tasks',
      status: 'open',
      project: 'alpha',
      projectPath: '/abs/alpha',
      groomed: true,
      path: '/abs/alpha/backlog/tasks/open/task-14-wire-the-heartbeat.md',
      source: 'files',
      url: null,
      assignee: null,
      untyped: false,
      ...over
    };
    return base;
  }

  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  /** Same URL-branching shape board.test.tsx's own stub uses, with one more
   *  branch for the orchestrator runs endpoint this task adds a consumer of. */
  function stub(runs: Payload[], items: BacklogItem[], projects: ProjectSummary[] = PROJECTS): jest.Mock {
    const fn = jest.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const payload: unknown = url.includes('/api/agents/status')
        ? AGENTS_STATUS
        : url.includes('/api/orchestrator/runs')
          ? ({ runs, starting: [], remote: [], remoteStarting: [], usageHold: null } satisfies OrchestratorRunsPayload)
          : url.includes('/api/projects')
            ? projects
            : { items, errors: [] };
      return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) } as Response);
    });
    global.fetch = fn as unknown as typeof fetch;
    return fn;
  }

  async function renderBoard(source: 'files' | 'github' = 'files'): Promise<void> {
    render(<OrchestratorRunsProvider><BoardView source={source} /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('Bugs')).toBeInTheDocument());
  }

  /* The status filter cases below drive the toolbar's Status select, and
     `usePersistedState` writes every such choice to localStorage — which jsdom
     keeps for the whole FILE, not the test. Without this, the first case to
     select "In progress" silently narrows every case declared after it. */
  beforeEach(() => {
    localStorage.clear();
  });

  /** The fixture's own queue entry for `id` — every run below is built from these. */
  function entry(id: string): RunQueueItem {
    const found = fixture.queue.find((q) => q.id === id);
    if (found === undefined) throw new Error(`fixture has no queue entry for ${id}`);
    return found;
  }

  /**
   * A stamp in the shape the run file writes, relative to the moment the suite
   * runs. The fixture's own stamps are literal August dates, which is right for
   * asserting WHICH stamp the bar anchors on (the unit cases below pin those
   * verbatim) and wrong for asserting what the bar READS: an elapsed off a
   * literal date is a different string every day the suite runs. Relative
   * values cannot drift the wrong way either — elapsed only grows between the
   * fixture being built and the assertion running, and every rung floors.
   */
  const agoISO = (ms: number): string => `${new Date(Date.now() - ms).toISOString().slice(0, 19)}Z`;
  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;

  /** One fresh alpha run over exactly the queue entries handed in. */
  function alphaRun(queue: RunQueueItem[], over: Partial<Payload> = {}): Payload {
    return { ...fixture, project: '/abs/alpha', fresh: true, pastRuns: 0, pauseRequested: false, stopRequested: false, queue, ...over };
  }

  /** The live strip on a card, found by the card's own title. */
  function barOf(title: string): HTMLElement | null {
    return screen.getByText(title).closest('.board-card')!.querySelector('.board-card-live');
  }

  /** Every card title in one column, in rendered order. */
  function titlesIn(colIndex: number): (string | null)[] {
    const cards = screen.getAllByTestId('board-col')[colIndex].querySelector('.board-col-cards');
    return Array.from(cards!.querySelectorAll('.board-card-title')).map((el) => el.textContent);
  }

  /** A task card in alpha, with a path derived from its id like the real index. */
  function task(id: string, title: string, over: Partial<BacklogItem> = {}): BacklogItem {
    return fakeItem({ id, title, path: `/abs/alpha/backlog/tasks/open/${id}.md`, ...over });
  }

  // The card half of this task: task-14 (this suite's own fixture item) sits at
  // `reviewing` in the fixture's queue, matched to the card by project PATH
  // (run.project === item.projectPath), not by the project's display name — see
  // BoardView's own comment on why.
  //
  // Task 9 moved what that match earns from a footer chip to the card's own
  // live bar, in cyan: the question "which of these twelve is being worked" is
  // asked of a whole column at once, and a 9.5px chip in a card's foot could no
  // more answer it than the 3px inset the hand-run bar replaced could. Both
  // halves of the tone are asserted — the bar's fill class and the card's own
  // border class — because a cyan bar on an amber-bordered card reads as two
  // different claims about one item.
  it("gives the card matching the fresh run's queue entry a live strip, then clears it once the run goes stale", async () => {
    stub([{ ...fixture, project: '/abs/alpha', fresh: true, pastRuns: 0, pauseRequested: false, stopRequested: false }], [fakeItem({})]);
    await renderBoard();

    const card = await screen.findByText('wire the heartbeat');
    await waitFor(() => {
      const bar = (card.closest('.board-card') as HTMLElement).querySelector('.board-card-live');
      expect(bar).toHaveTextContent('reviewing');
      // One hatched `--fill-live` strip, whatever the reading (DESIGN.md
      // §8.3): task-9's cyan/amber split is gone and the stage word carries
      // the distinction the second tone used to.
      expect(bar).toHaveClass('hatch');
      expect(bar).not.toHaveClass('board-card-live-bar-run');
    });
    // The card itself wears nothing: §8.3 gives it no stroke to recolour.
    expect(card.closest('.board-card')).not.toHaveClass('board-card-live');

    // Same mounted board, not a remount: swap the stub to answer a stale run
    // and drive the hook's own window-focus refetch path
    // (useOrchestratorRuns.ts fires `refresh()` unconditionally on focus),
    // proving the marker actually reacts to fresh data going stale under it
    // rather than merely being correct on first paint.
    stub([{ ...fixture, project: '/abs/alpha', fresh: false, pastRuns: 0, pauseRequested: false, stopRequested: false }], [fakeItem({})]);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => {
      const stillThere = screen.getByText('wire the heartbeat').closest('.board-card') as HTMLElement;
      expect(stillThere.querySelector('.board-card-live')).toBeNull();
    });
  });

  // IMPORTANT fix round 1 (Task 11), carried forward to the bar: the test above
  // only ever exercised the six-active-stage branch (task-14, `reviewing`). The
  // other two — a run BLOCKED on a person, and a stage that earns no marker at
  // all — had no coverage through BoardView. Both are pinned here against the
  // SAME contract fixture, needing no new fixture data: task-21 IS the
  // fixture's own needs-answers entry, and bug-27 IS its pending one. Combined
  // into one test (matching board.test.tsx's own "badges a refactor kind it
  // knows, and nothing else" precedent) because both cards have to be on the
  // board together for the negative half to mean anything — a marker that
  // rendered unconditionally would still pass a version of this split across
  // two separate, unrelated renders.
  it('gives a needs-answers card its own strip, and no strip at all to a pending one', async () => {
    stub(
      [{ ...fixture, project: '/abs/alpha', fresh: true, pastRuns: 0, pauseRequested: false, stopRequested: false }],
      [
        fakeItem({
          id: 'task-21',
          title: 'decide the archive question',
          path: '/abs/alpha/backlog/tasks/open/task-21-decide-the-archive-question.md'
        }),
        fakeItem({
          id: 'bug-27',
          title: 'hue swatch lag',
          section: 'bugs',
          path: '/abs/alpha/backlog/bugs/open/bug-27-hue-swatch-lag.md'
        }),
        // The terminal end of the same negative: bug-14 is the fixture's merged
        // entry. `pending` and `merged` bracket the live stages on either side,
        // and a marker that keyed off "the run mentions this item" rather than
        // off the stage would light up both.
        fakeItem({
          id: 'bug-14',
          title: 'already merged',
          section: 'bugs',
          groomed: true,
          path: '/abs/alpha/backlog/bugs/open/bug-14-already-merged.md'
        })
      ]
    );
    await renderBoard();

    // task-21: needs-answers — the run has stopped and will not restart until
    // a person answers. It used to be told from a working item by the strip's
    // colour (amber against cyan); since task-37 the WORD is the whole
    // distinction, which is exactly why this case asserts the word and that
    // the fill is the same one the active card above carries. Collapsing the
    // two tones was the change; collapsing the two READINGS would be the bug,
    // and the word is what catches it.
    const needsAnswersCard = (await screen.findByText('decide the archive question')).closest('.board-card') as HTMLElement;
    const warnBar = needsAnswersCard.querySelector('.board-card-live');
    expect(warnBar).not.toBeNull();
    expect(warnBar).toHaveTextContent('needs-answers');
    expect(warnBar).toHaveClass('hatch');

    // bug-27: pending — neither active nor attention, so no bar. Checked
    // against the card's own rendered content (its title, proving the card
    // rendered in full) rather than the container being empty, which would
    // prove nothing about this specific branch on a card that legitimately has
    // plenty of other content.
    const pendingCard = screen.getByText('hue swatch lag').closest('.board-card') as HTMLElement;
    expect(pendingCard.querySelector('.board-card-title')).toHaveTextContent('hue swatch lag');
    expect(pendingCard.querySelector('.board-card-live')).toBeNull();

    // bug-14: merged. No bar either, and its file-derived footer marker is
    // still exactly where it was — nothing about this task touches a card the
    // run is not currently working.
    const mergedCard = screen.getByText('already merged').closest('.board-card') as HTMLElement;
    expect(mergedCard.querySelector('.board-card-live')).toBeNull();
    expect(mergedCard.querySelector('.ui-marker-groomed')).toHaveTextContent('groomed');
  });

  // The negative case a same-project match alone cannot rule out: a run
  // whose queue happens to share an id with a DIFFERENT project's card must
  // not badge it. Ids are only sequential within one project's own store
  // (board.test.tsx's own fixture comment), so this is a real collision, not
  // a contrived one.
  it('does not mark a same-id card belonging to a different project', async () => {
    stub(
      [{ ...fixture, project: '/abs/alpha', fresh: true, pastRuns: 0, pauseRequested: false, stopRequested: false }],
      [fakeItem({ project: 'beta', projectPath: '/abs/beta', path: '/abs/beta/backlog/tasks/open/task-14.md' })]
    );
    await renderBoard();
    const card = await screen.findByText('wire the heartbeat');
    expect((card.closest('.board-card') as HTMLElement).querySelector('.board-card-live')).toBeNull();
  });

  /*
   * The anchor, pinned against the fixture's literal stamps and clock-free.
   * `stageAt` keeps FIRST arrivals only (shared/types.ts), which is the whole
   * reason `dispatched` is the preferred anchor rather than the current stage's
   * own arrival: a `fixing` → `reviewing` loop re-stamps neither, so anchoring
   * on the current stage would report a long item as "2m in reviewing" instead
   * of "40m in the orchestrator's hands" — the analogue of `started:`, and the
   * reading a person scanning a column actually wants.
   *
   * A unit case rather than a render, because this is the one assertion that can
   * name the fixture's exact stamps: an elapsed computed off a literal August
   * date reads as a different string every day the suite runs (board.test.tsx's
   * own header comment states that rule), so the RENDERED reading is pinned in
   * the case below this one, against relative stamps.
   */
  it('anchors the bar on stageAt.dispatched, falling back to the current stage', () => {
    const active = liveBarFor(fakeItem({}), entry('task-14'), Date.now());
    expect(active).toEqual({
      label: 'reviewing',
      tone: 'run',
      // dispatched (09:32:40Z), NOT the `reviewing` arrival (09:36:40Z).
      anchor: '2026-08-31T09:32:40Z',
      title: 'reviewing since 2026-08-31T09:32:40Z'
    });

    // task-21's route (pending → preflight → needs-answers) never visits
    // `dispatched` at all, so the fallback is not a defensive branch — it is
    // the only anchor an attention item has, and it reads as exactly the right
    // thing: how long this has been waiting on you.
    const attention = liveBarFor(fakeItem({ id: 'task-21' }), entry('task-21'), Date.now());
    expect(attention).toEqual({
      label: 'needs-answers',
      tone: 'human',
      anchor: '2026-08-31T09:00:42Z',
      title: 'needs-answers since 2026-08-31T09:00:42Z'
    });
  });

  // The bar drops the reading rather than printing `NaN` into it — the same
  // rule the hand-run bar already applies to an unageable `started`
  // (board.test.tsx pins that half). A queue entry with no stamp for the stage
  // it reports is the run-payload shape of the same problem.
  it('renders the words and no reading for a queue entry carrying no usable stamp', async () => {
    stub([alphaRun([{ ...entry('task-14'), stageAt: {} }])], [fakeItem({})]);
    await renderBoard();
    const bar = await waitFor(() => {
      const found = barOf('wire the heartbeat');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(bar).toHaveTextContent('reviewing');
    expect(bar.querySelector('.board-card-live-mark')).toBeNull();
    expect(bar.textContent).not.toContain('NaN');
  });

  // The rendered reading, against relative stamps so the expected string cannot
  // rot: `dispatched` three hours ago, `reviewing` five minutes ago. `3h` is
  // therefore the dispatched anchor and `5m` would be the current stage's — the
  // wrong one, asserted absent so a swapped anchor fails here rather than
  // reading plausibly and being off by hours.
  it('reads the elapsed since dispatch on an active card, not since the stage it is on', async () => {
    stub(
      [
        alphaRun([
          {
            ...entry('task-14'),
            stageAt: { ...entry('task-14').stageAt, dispatched: agoISO(3 * HOUR), reviewing: agoISO(5 * MIN) }
          }
        ])
      ],
      [fakeItem({})]
    );
    await renderBoard();
    const bar = await waitFor(() => {
      const found = barOf('wire the heartbeat');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    const mark = within(bar).getByText('3h');
    expect(mark).toHaveClass('board-card-live-mark');
    expect(bar.textContent).not.toContain('5m');
  });

  // The attention anchor, rendered: 45 minutes since the question was asked,
  // read off `stageAt['needs-answers']` because there is no `dispatched` key to
  // prefer. Amber, and the elapsed is the half a reader cannot guess from the
  // colour — "waiting on you" is very different at 45m and at 4d.
  it('reads the elapsed since the question was asked on an attention card', async () => {
    stub(
      [
        alphaRun([
          {
            ...entry('task-21'),
            stageAt: { ...entry('task-21').stageAt, 'needs-answers': agoISO(45 * MIN) }
          }
        ])
      ],
      [task('task-21', 'decide the archive question')]
    );
    await renderBoard();
    const bar = await waitFor(() => {
      const found = barOf('decide the archive question');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(bar).not.toHaveClass('board-card-live-bar-run');
    expect(within(bar).getByText('45m')).toBeInTheDocument();
  });

  /*
   * `parked` earns a marker it never had as a chip, and ranks with
   * `needs-answers` rather than with the six working stages. Both mean the
   * pipeline has stopped and will not restart on its own, which is the one thing
   * on this board worth surfacing above running work — so the parked card sorts
   * above the actively-reviewing one even though the sort in play (newest first,
   * the default) would put it second on its own.
   */
  it('treats parked as attention: amber, and above running work in the column', async () => {
    stub(
      [alphaRun([{ ...entry('task-14'), id: 'task-30', stage: 'parked' as RunStage, stageAt: { parked: agoISO(20 * MIN) } }, entry('task-14')])],
      [task('task-30', 'parked item', { created: daysAgoDate(5) }), task('task-14', 'wire the heartbeat', { created: daysAgoDate(2) })]
    );
    await renderBoard();
    const bar = await waitFor(() => {
      const found = barOf('parked item');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(bar).toHaveTextContent('parked');
    expect(bar).not.toHaveClass('board-card-live-bar-run');
    expect(titlesIn(3)).toEqual(['parked item', 'wire the heartbeat']);
  });

  /*
   * The bar replaced the footer chip; it did not join it. A card showing a cyan
   * bar reading `reviewing` must not also print `reviewing` two lines below in
   * the same colour — the second copy carries no information and costs the foot
   * the width its stable facts need. Counted rather than merely checking the
   * chip class is gone, because the ways that word could reappear are not
   * limited to the class this task deleted.
   *
   * The other footer markers are facts the item FILE holds, and Task 9 left
   * every one of them alone — asserted here on the same card, since "the chip
   * is gone" and "the foot is intact" is one claim. (`groomed` is the one of the
   * three an orchestrated card can actually carry: `kind` badges refactors,
   * which the orchestrator refuses outright, and a `done` item has left the
   * queue.) The queue entry is re-keyed onto a bug id precisely so the groomed
   * marker is in play — the fixture has no bug sitting at an active stage.
   */
  it('prints the stage once, on the bar, and leaves the file-derived footer markers alone', async () => {
    stub(
      [alphaRun([{ ...entry('task-14'), id: 'bug-9' }])],
      [
        fakeItem({
          id: 'bug-9',
          title: 'a groomed bug',
          section: 'bugs',
          groomed: true,
          path: '/abs/alpha/backlog/bugs/open/bug-9-a-groomed-bug.md'
        })
      ]
    );
    await renderBoard();
    const card = await waitFor(() => {
      const found = screen.getByText('a groomed bug').closest('.board-card') as HTMLElement;
      expect(found.querySelector('.board-card-live')).not.toBeNull();
      return found;
    });

    // Counted over the whole card MINUS the sr-only reason spans, which is
    // what "twice on one card" meant: the dispatch chip's own blocked-reason
    // span ("an orchestrator run is working this item (reviewing)") is not a
    // second copy of this marker — it answers a different question, why that
    // control is inert — and must not be counted as one. It was excluded by
    // reading `.board-card-main` until task-37 dropped that wrapper; the
    // exclusion is now by the class that makes those spans what they are,
    // which is the more honest statement of the rule anyway.
    const printed = Array.from(card.querySelectorAll('.sr-only')).reduce((text, el) => text.replace(el.textContent ?? '', ''), card.textContent ?? '');
    expect(printed.match(/reviewing/g) ?? []).toHaveLength(1);
    expect(card.querySelector('.board-card-stage')).toBeNull();
    expect(card.querySelector('.ui-marker-groomed')).toHaveTextContent('groomed');
  });

  /*
   * The whole ordering, in one column, under the default `created` sort — chosen
   * because a broken rank produces a plausible-looking wrong answer (plain
   * newest-on-top) there rather than an assertion that would pass either way.
   *
   * attention (task-21) first, then the rank-1 pair, then the idle pair. The
   * pair at rank 1 is the point of this fixture: an orchestrator-active card and
   * a hand-run `started:` card TIE, because both mean "somebody is on this", and
   * the selected sort orders them against each other — task-30 is newer, so it
   * leads, even though the other one is the one a run is holding. task-21 is the
   * OLDEST of the five, so newest-first alone would have put it last.
   */
  it('orders a column attention-first, then live work, then idle — sort breaking every tie', async () => {
    stub(
      [alphaRun([entry('task-21'), entry('task-14')])],
      [
        task('task-21', 'needs an answer', { created: daysAgoDate(20) }),
        task('task-14', 'orchestrator has it', { created: daysAgoDate(16) }),
        task('task-30', 'hand-run', { created: daysAgoDate(11), started: agoISO(HOUR) }),
        task('task-40', 'idle newest', { created: daysAgoDate(1) }),
        task('task-41', 'idle older', { created: daysAgoDate(6) })
      ]
    );
    await renderBoard();
    await waitFor(() => expect(barOf('needs an answer')).not.toBeNull());
    expect(titlesIn(3)).toEqual(['needs an answer', 'hand-run', 'orchestrator has it', 'idle newest', 'idle older']);
  });

  /*
   * The regression that keeps the pin from outliving the run that justified it.
   * `runEntriesByProject` is built from `freshRuns`, so a run whose heartbeat
   * has gone quiet contributes no stage to any card and both the bar and the
   * rank fall away on their own — there is deliberately no second `fresh` check
   * anywhere downstream, and nothing else in the suite would catch a future
   * refactor sourcing that map from `runs` instead. A dead run pinning three
   * cards to the top of a column forever is exactly what this pins against.
   */
  it('pins nothing at all once the run is stale: no bars, and pure sort order', async () => {
    stub(
      [alphaRun([entry('task-21'), entry('task-14')], { fresh: false })],
      [
        task('task-21', 'needs an answer', { created: daysAgoDate(20) }),
        task('task-14', 'orchestrator has it', { created: daysAgoDate(16) }),
        task('task-40', 'idle newest', { created: daysAgoDate(1) }),
        task('task-41', 'idle older', { created: daysAgoDate(6) })
      ]
    );
    await renderBoard();
    expect(document.querySelectorAll('.board-card-live-bar')).toHaveLength(0);
    expect(titlesIn(3)).toEqual(['idle newest', 'idle older', 'orchestrator has it', 'needs an answer']);
  });

  /*
   * The Status filter's "In progress" used to resolve through the item file's
   * `started:` alone, which hid exactly the items the orchestrator was working
   * — the precise opposite of what that view is for. Not one of these four items
   * carries a `started` stamp, so under the old predicate this list would have
   * been empty; it now matches the same rank-0-and-1 set the column order uses.
   */
  it('shows orchestrated work under the In progress filter, and only that', async () => {
    stub(
      [alphaRun([entry('task-14'), entry('task-21'), entry('bug-27'), entry('bug-14')])],
      [
        task('task-14', 'orchestrator has it'),
        task('task-21', 'needs an answer'),
        fakeItem({ id: 'bug-27', title: 'still pending', section: 'bugs', path: '/abs/alpha/backlog/bugs/open/bug-27.md' }),
        fakeItem({ id: 'bug-14', title: 'already merged', section: 'bugs', path: '/abs/alpha/backlog/bugs/open/bug-14.md' })
      ]
    );
    await renderBoard();
    await pickStatus('In progress');

    expect(screen.getByText('orchestrator has it')).toBeInTheDocument();
    expect(screen.getByText('needs an answer')).toBeInTheDocument();
    // pending is claimed but not yet being worked; merged is finished. Neither
    // is live work, and a filter that swept in the whole queue would be as
    // wrong as one that swept in none of it.
    expect(screen.queryByText('still pending')).not.toBeInTheDocument();
    expect(screen.queryByText('already merged')).not.toBeInTheDocument();
  });

  /*
   * #227 — a TRACKER card whose claim has gone stale. The mapper still sets `started`/`phase`/`holder` for it (an item shown as free while `claim` has to
   * fight for it is the other lie), so every reader that means "is somebody on this" has to ask the second question itself: a stale holder draws a muted
   * `stale` bar, not the amber `executing` one; sorts at rank 2; and is out of the "In progress" filter. What it does NOT do is leave the board — any
   * unreleased claim keeps an item where the release control is, so an old bug stays put past `staleDays`.
   */
  function claimedBug(id: string, title: string, holder: ItemHolder, over: Partial<BacklogItem> = {}): BacklogItem {
    return fakeItem({
      id,
      title,
      section: 'bugs',
      source: 'github',
      path: `gh:futin/x${id}`,
      created: daysAgoDate(60),
      updated: `${daysAgoDate(60)}T00:00:00Z`,
      started: agoISO(2 * HOUR),
      phase: 'execute',
      holder,
      ...over
    });
  }

  it('unit: a stale hand claim draws the stale bar with its age and host, and a live one is unchanged', () => {
    const now = Date.parse('2026-09-25T12:00:00Z');
    const beat = (ms: number): string => new Date(now - ms).toISOString();
    const started = beat(2 * HOUR);
    const item = (holder: ItemHolder): BacklogItem => claimedBug('#15', 'x', holder, { started });

    expect(liveBarFor(item({ session: 's', host: 'aj_linux', heartbeat: beat(42 * MIN) }), undefined, now)).toEqual({
      label: 'stale · no heartbeat 42m · aj_linux',
      tone: 'stale',
      anchor: null,
      title: `claim stale — no heartbeat since ${beat(42 * MIN)}`
    });
    expect(liveBarFor(item({ session: 's', heartbeat: beat(42 * MIN) }), undefined, now)?.label).toBe('stale · no heartbeat 42m');
    // A stale run-held claim reads stale too: the run surfaces already say crashed.
    expect(liveBarFor(item({ session: 's', heartbeat: beat(CLAIM_STALE_MS), run: 'run-9' }), undefined, now)?.tone).toBe('stale');
    expect(liveBarFor(item({ session: 's', host: 'aj_linux', heartbeat: beat(CLAIM_STALE_MS - 1) }), undefined, now)).toEqual({
      label: 'executing',
      tone: 'human',
      anchor: started,
      title: `in progress since ${started}`
    });
  });

  it('renders a stale claim as stale, ranks it with idle work, keeps it out of In progress, and keeps it on the board', async () => {
    stub(
      [],
      [
        claimedBug('#15', 'stale claim', { session: 's', host: 'aj_linux', heartbeat: agoISO(42 * MIN) }, { created: daysAgoDate(90) }),
        claimedBug('#16', 'live claim', { session: 't', host: 'aj_linux', heartbeat: agoISO(MIN) }, { created: daysAgoDate(91) }),
        fakeItem({ id: 'bug-9', title: 'idle newest', section: 'bugs', path: '/abs/alpha/backlog/bugs/open/bug-9.md', created: daysAgoDate(1) })
      ]
    );
    await renderBoard();

    const bar = barOf('stale claim');
    expect(bar).not.toBeNull();
    expect(bar!.getAttribute('data-tone')).toBe('stale');
    expect(bar!.textContent).toMatch(/^stale · no heartbeat 4\dm · aj_linux$/);
    expect(bar!.classList.contains('hatch')).toBe(false);
    expect(barOf('live claim')!.textContent).toMatch(/^executing/);
    // Bugs is column 2: the live claim floats, the stale one sorts by `created` among the idle — newest first, so it lands last.
    expect(titlesIn(2)).toEqual(['live claim', 'idle newest', 'stale claim']);

    await pickStatus('In progress');
    expect(screen.getByText('live claim')).toBeInTheDocument();
    expect(screen.queryByText('stale claim')).not.toBeInTheDocument();
  });

  /*
   * #850 — a run's queue holds a tracker item as its bare number (`31`) while the card's id is `#31` (`queueItemIs`, shared/agent.ts, says why). The board
   * once looked the entry up by the card's own spelling, so no GitHub card ever matched: at `needs-answers` it wore its claim's generic `executing`, and at
   * `parked`, with the claim released, it wore nothing and left In progress. Every case above uses a files item, where the two spellings are the same string.
   */
  describe('a GitHub card and the queue entry without the #', () => {
    const GITHUB_PROJECTS: ProjectSummary[] = PROJECTS.map((p) => ({ ...p, source: 'github', repo: `futin/${p.name}` }));
    const RUN_HOLDER = (): ItemHolder => ({ session: 's', host: 'aj_macbook', heartbeat: agoISO(MIN), run: fixture.runId });

    /** The queue entry of issue #31, spelled the way `orchestrate.mjs` writes it. */
    function entry31(stage: RunStage, stageAt: RunQueueItem['stageAt']): RunQueueItem {
      return { ...entry('task-14'), id: '31', stage, stageAt };
    }

    /** An issue nobody holds: what is left once the run parks the item and releases its claim. */
    function freeBug(id: string, title: string, over: Partial<BacklogItem> = {}): BacklogItem {
      return fakeItem({ id, title, section: 'bugs', source: 'github', path: `gh:futin/alpha${id}`, created: daysAgoDate(5), ...over });
    }

    async function barWhenDrawn(title: string): Promise<HTMLElement> {
      return waitFor(() => {
        const found = barOf(title);
        expect(found).not.toBeNull();
        return found as HTMLElement;
      });
    }

    it('shows the needs-answers stage of the entry, not the claim’s executing, and sorts first', async () => {
      stub(
        [alphaRun([entry31('needs-answers', { 'needs-answers': agoISO(45 * MIN) })])],
        [
          claimedBug('#32', 'hand-run and newer', { session: 't', host: 'aj_macbook', heartbeat: agoISO(MIN) }, { created: daysAgoDate(1) }),
          claimedBug('#31', 'the run asks', RUN_HOLDER(), { created: daysAgoDate(20) })
        ],
        GITHUB_PROJECTS
      );
      await renderBoard('github');
      const bar = await barWhenDrawn('the run asks');
      await waitFor(() => expect(bar).toHaveTextContent('needs-answers'));
      expect(bar).not.toHaveTextContent('executing');
      expect(within(bar).getByText('45m')).toBeInTheDocument();
      expect(titlesIn(2)).toEqual(['the run asks', 'hand-run and newer']);
    });

    it('shows parked once the claim is released, and In progress still lists the card', async () => {
      stub(
        [alphaRun([entry31('parked', { parked: agoISO(20 * MIN) })])],
        [freeBug('#31', 'the run gave up'), freeBug('#33', 'nobody on it')],
        GITHUB_PROJECTS
      );
      await renderBoard('github');
      expect(await barWhenDrawn('the run gave up')).toHaveTextContent('parked');

      await pickStatus('In progress');
      expect(screen.getByText('the run gave up')).toBeInTheDocument();
      expect(screen.queryByText('nobody on it')).not.toBeInTheDocument();
    });

    it('reads the elapsed of an item being built off the entry’s stageAt, not off the claim', async () => {
      // The claim's own `started` is two hours old (`claimedBug`), so `2h` would be the claim's clock and `3h` is the dispatch the run recorded.
      stub(
        [alphaRun([entry31('dispatched', { dispatched: agoISO(3 * HOUR) })])],
        [claimedBug('#31', 'being built', RUN_HOLDER())],
        GITHUB_PROJECTS
      );
      await renderBoard('github');
      const bar = await barWhenDrawn('being built');
      await waitFor(() => expect(bar).toHaveTextContent('dispatched'));
      expect(within(bar).getByText('3h')).toHaveClass('board-card-live-mark');
    });

    it('does not match a files item whose id is task-31 to the entry 31', async () => {
      stub([alphaRun([entry31('parked', { parked: agoISO(20 * MIN) }), entry('task-14')])], [task('task-31', 'same number, other store'), fakeItem({})]);
      await renderBoard();
      // task-14's strip proves the run has been read, so the missing one is an answer rather than a render caught early.
      await barWhenDrawn('wire the heartbeat');
      expect(barOf('same number, other store')).toBeNull();
    });

    it('does not match #31 of another project', async () => {
      stub(
        [alphaRun([entry31('parked', { parked: agoISO(20 * MIN) })])],
        [
          freeBug('#31', 'the one the run holds'),
          freeBug('#31', 'same number, other repo', { project: 'beta', projectPath: '/abs/beta', path: 'gh:futin/beta#31' })
        ],
        GITHUB_PROJECTS
      );
      await renderBoard('github');
      await barWhenDrawn('the one the run holds');
      expect(barOf('same number, other repo')).toBeNull();
    });
  });
});
