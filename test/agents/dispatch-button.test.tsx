/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';

import BoardView from '../../client/src/components/board/BoardView';
import { DispatchButton } from '../../client/src/components/board/DispatchButton';
import { ItemModal } from '../../client/src/components/board/ItemModal';
import { buildProjectHues } from '../../client/src/lib/project-hue';
import rawFixture from '../fixtures/orchestrator-run.json';
import { daysAgoDate, daysAgoStamp } from '../helpers/dates';
import type { AgentsStatus, BacklogItem, ItemHold, ItemsIndex, OrchestratorRun, OrchestratorRunsPayload, ProjectSummary, RunStage } from '../../shared/types';
import { OrchestratorRunsProvider } from '../../client/src/hooks/OrchestratorRunsContext';

/* Plain JSON, so TS widens its string fields to `string` rather than the
   literal unions (`RunStage`) the run-claim cases below turn on — the same
   cast every other suite reading this fixture makes. */
const runFixture = rawFixture as OrchestratorRun;
type RunPayload = OrchestratorRunsPayload['runs'][number];

/** One fresh run for `/abs/alpha` — the path `fakeItem` carries — holding
 *  exactly the ids given, all at one stage. Built off the contract fixture so
 *  the queue entries stay the real shape with only id and stage replaced. */
function runFor(ids: string[], stage: RunStage, over: Partial<RunPayload> = {}): RunPayload {
  return {
    ...runFixture,
    project: '/abs/alpha',
    queue: ids.map((id) => ({ ...runFixture.queue[0], id, stage })),
    fresh: true,
    pastRuns: 0,
    pauseRequested: false,
    stopRequested: false,
    ...over
  };
}

/*
 * Every `started:` fixture below is this one stamp, and it is RELATIVE (bug-44): `progressBlock` reads any stamp, fresh or stale, so the value is
 * arbitrary to the block being tested — but a literal here would have been one more fixture date drifting against the real clock, and the case that
 * asserts the stamp reaches the reason text reads this constant rather than repeating it.
 *
 * Module scope, unlike every other `daysAgo*` call in this tree, and deliberately: this file installs no fake clock, nothing here derives anything
 * from the stamp's AGE, and the one case that asserts it needs the fixture and the expectation to be the same characters — two calls a second apart
 * would not be.
 */
const STARTED = daysAgoStamp(24);

function fakeItem(over: Partial<BacklogItem> = {}): BacklogItem {
  const base: BacklogItem = {
    id: 'task-1',
    title: 'a task',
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
    path: '/abs/alpha/backlog/tasks/open/task-1.md',
    source: 'files',
    url: null,
    assignee: null,
    untyped: false
  };
  return { ...base, ...over };
}

const READY: AgentsStatus = {
  enabled: true,
  reachable: true,
  remoteAnswer: true,
  spawnAvailable: true,
  spawnMaxPermission: 'auto',
  projectPaths: ['/abs/alpha']
};

describe('DispatchButton', () => {
  it('labels the action the item actually has', () => {
    render(<DispatchButton item={fakeItem()} status={READY} onDispatch={() => {}} />);
    expect(screen.getByRole('button', { name: 'execute' })).toBeEnabled();
  });

  // Reads `groom`, not `groom → task`: where the item lands is the skill's
  // business, and one control should not look like two actions by column.
  it('labels an idea with the plain action word', () => {
    render(<DispatchButton item={fakeItem({ id: 'idea-1', section: 'ideas', groomed: null })} status={READY} onDispatch={() => {}} />);
    expect(screen.getByRole('button', { name: 'groom' })).toBeInTheDocument();
  });

  // The tone class IS the action, so the palette cannot drift from the
  // derivation — `.groom` is mustard and `.execute` cyan in styles.css, and
  // neither is amber, which the live strip on the same card owns.
  //
  // ONE shape since task-37: the card's tear-off `tab` went with the card's
  // edge (DESIGN.md §8.3 puts this control in the marker row as a 28 px
  // `Chip`), and the `variant` prop went with it. The tone moved with the
  // shape — it paints the WORD now, not the button, because the button is a
  // `ui/` primitive and a page may never restate a primitive's look
  // (`test/guards/design-guards.test.ts`'s guard 7).
  it('wears the action as its tone class on the word, inside a 28 px chip', () => {
    const { unmount } = render(<DispatchButton item={fakeItem()} status={READY} onDispatch={() => {}} />);
    const execute = screen.getByRole('button', { name: 'execute' });
    expect(execute).toHaveClass('ui-chip', 'ui-chip-28');
    expect(execute.querySelector('.dispatch-word')).toHaveClass('execute');
    unmount();

    render(<DispatchButton item={fakeItem({ section: 'bugs', groomed: false })} status={READY} onDispatch={() => {}} />);
    expect(screen.getByRole('button', { name: 'groom' }).querySelector('.dispatch-word')).toHaveClass('groom');
  });

  // The chevron is decoration. If it ever reaches the accessible name, every query in
  // this file that asks for 'groom' or 'execute' stops matching — and so does a
  // screen reader's rendering of the control.
  it('keeps the mark out of the accessible name', () => {
    render(<DispatchButton item={fakeItem()} status={READY} onDispatch={() => {}} />);
    expect(screen.getByRole('button', { name: 'execute' })).toBeInTheDocument();
  });

  it('offers groom on an ungroomed bug and execute on a groomed one', () => {
    const { unmount } = render(<DispatchButton item={fakeItem({ section: 'bugs', groomed: false })} status={READY} onDispatch={() => {}} />);
    expect(screen.getByRole('button', { name: 'groom' })).toBeEnabled();
    unmount();

    render(<DispatchButton item={fakeItem({ section: 'bugs', groomed: true })} status={READY} onDispatch={() => {}} />);
    expect(screen.getByRole('button', { name: 'execute' })).toBeEnabled();
  });

  it('renders nothing for an item with no next step', () => {
    const { container } = render(<DispatchButton item={fakeItem({ status: 'done' })} status={READY} onDispatch={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing while the status is still unknown', () => {
    const { container } = render(<DispatchButton item={fakeItem()} status={null} onDispatch={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  /*
   * The fourth kind of block, and the only one whose reason comes in as a prop
   * rather than being derived here: "an orchestrator run has already claimed
   * this item" lives in the run payload alone, which this leaf has no access to
   * (see runClaimBlock in shared/agent.ts for why the item file cannot say it).
   * It disables with the reason rather than hiding, exactly like the
   * project-visibility block: it IS about this card, and it names a state the
   * reader can go and look at in the run strip above.
   */
  it("disables with the run's reason when a run has claimed the item", () => {
    render(<DispatchButton item={fakeItem()} status={READY} onDispatch={() => {}} runBlock="an orchestrator run is working this item (reviewing)" />);
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn).toHaveAttribute('title', expect.stringContaining('reviewing'));
    // Same accessibility contract the project-visibility reason has: a tooltip
    // alone is announced unreliably, so the reason has to be a real description.
    const describedBy = btn.getAttribute('aria-describedby');
    expect(document.getElementById(String(describedBy))).toHaveTextContent('reviewing');
  });

  it('dispatches nothing when a run-claimed button is clicked', async () => {
    const onDispatch = jest.fn();
    render(<DispatchButton item={fakeItem()} status={READY} onDispatch={onDispatch} runBlock="an orchestrator run is working this item (reviewing)" />);
    await userEvent.click(screen.getByRole('button', { name: 'execute' }));
    expect(onDispatch).not.toHaveBeenCalled();
  });

  /* Order preserved: an ENVIRONMENT-level block still hides the control
     outright, and a run claim must not resurrect it as a disabled button. That
     ordering is the "an environment-level block hides the dispatch control; the
     per-item ones disable it" invariant (`.claude/rules/board.md`), and a new block folded in
     ahead of the hidden check is exactly how it would be lost. */
  it('still renders nothing when the environment hides the control, run claim or not', () => {
    const { container } = render(
      <DispatchButton
        item={fakeItem()}
        status={{ ...READY, enabled: false }}
        onDispatch={() => {}}
        runBlock="an orchestrator run is working this item (reviewing)"
      />
    );
    expect(container).toBeEmptyDOMElement();
  });

  /*
   * bug-12: the THIRD per-item block, and the only one derived from the item
   * file itself. `started:` is written by `backlog.mjs start` and cleared by
   * `stop`, so unlike the run claim it is right there on the item this leaf
   * already holds — hence a derivation and not a prop, and hence no signature
   * change at any of the three call sites.
   *
   * It disables rather than hides for the same reason the other two per-item
   * blocks do: it is a fact about THIS card, and the reason names something
   * the reader can act on (go find the session that holds it, or `stop` the
   * marker if nobody does).
   */
  it("disables with the session's reason when a local session already holds the item", () => {
    render(<DispatchButton item={fakeItem({ started: STARTED, phase: 'execute' })} status={READY} onDispatch={() => {}} />);
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn).toHaveAttribute('title', expect.stringContaining('executing'));
    const describedBy = btn.getAttribute('aria-describedby');
    expect(document.getElementById(String(describedBy))).toHaveTextContent(STARTED);
  });

  it('dispatches nothing when an in-progress button is clicked', async () => {
    const onDispatch = jest.fn();
    render(<DispatchButton item={fakeItem({ started: STARTED, phase: 'execute' })} status={READY} onDispatch={onDispatch} />);
    await userEvent.click(screen.getByRole('button', { name: 'execute' }));
    expect(onDispatch).not.toHaveBeenCalled();
  });

  /* Ordering, and the half of it this block introduces: the stamp is on the
     file this board is rendering, the run claim is a volatile fact about
     another worktree, so the file wins. The two coexist only pathologically —
     a run works in its own worktree, so main's copy of a claimed item normally
     carries no stamp at all — but when they do, the reason has to name the
     thing the reader can actually go and look at on disk. */
  it("prefers the session's reason over a run's when an item somehow carries both", () => {
    render(
      <DispatchButton
        item={fakeItem({ started: STARTED, phase: 'execute' })}
        status={READY}
        onDispatch={() => {}}
        runBlock="an orchestrator run is working this item (reviewing)"
      />
    );
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('title', expect.stringContaining('executing'));
    expect(btn.getAttribute('title')).not.toContain('reviewing');
  });

  /* The in-review rung (spec decision 9): a tracker issue whose PR is open carries the `in-review` label, and Run must not start a second execution of
     work that is already pushed and waiting on a reviewer. It sits after in-progress and before the run claim — the label is on the item this board is
     rendering, like the stamp, while a run claim is the volatile fact about another worktree. */
  it('disables with the in-review reason when a PR is open for the item', () => {
    render(<DispatchButton item={fakeItem({ source: 'github', inReview: true })} status={READY} onDispatch={() => {}} />);
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn).toHaveAttribute('title', expect.stringContaining('a PR is open for this item'));
    const describedBy = btn.getAttribute('aria-describedby');
    expect(document.getElementById(String(describedBy))).toHaveTextContent('a PR is open for this item');
  });

  /* ixray #214: the label held while no PR that references the issue is open. The sentence must not claim a PR exists. */
  it('disables with the no-open-PR reason when the item carries inReviewNoPr', () => {
    render(<DispatchButton item={fakeItem({ source: 'github', inReview: true, inReviewNoPr: true })} status={READY} onDispatch={() => {}} />);
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn).toHaveAttribute('title', expect.stringContaining('in review, but no open PR references this item'));
    expect(btn.getAttribute('title')).not.toContain('a PR is open for this item');
    const describedBy = btn.getAttribute('aria-describedby');
    expect(document.getElementById(String(describedBy))).toHaveTextContent('in review, but no open PR references this item');
  });

  it('dispatches nothing when an in-review button is clicked', async () => {
    const onDispatch = jest.fn();
    render(<DispatchButton item={fakeItem({ source: 'github', inReview: true })} status={READY} onDispatch={onDispatch} />);
    await userEvent.click(screen.getByRole('button', { name: 'execute' }));
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it("prefers the session's reason over the in-review one when an item carries both", () => {
    render(<DispatchButton item={fakeItem({ source: 'github', inReview: true, started: STARTED, phase: 'execute' })} status={READY} onDispatch={() => {}} />);
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('title', expect.stringContaining('executing'));
    expect(btn.getAttribute('title')).not.toContain('a PR is open');
  });

  it("prefers the in-review reason over a run's when an item carries both", () => {
    render(
      <DispatchButton
        item={fakeItem({ source: 'github', inReview: true })}
        status={READY}
        onDispatch={() => {}}
        runBlock="an orchestrator run is working this item (reviewing)"
      />
    );
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('title', expect.stringContaining('a PR is open for this item'));
    expect(btn.getAttribute('title')).not.toContain('reviewing');
  });

  /* The plan-review rung (backlog-tick): a plan written unattended carries `plan-review` until a person removes it, and Run must not execute it first. It
     follows the in-review rung in the same ladder, reusing its rendering — the reason is the button's title and its described-by text. */
  it('disables with the plan-review reason when the plan awaits review', () => {
    render(<DispatchButton item={fakeItem({ source: 'github', planReview: true })} status={READY} onDispatch={() => {}} />);
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn).toHaveAttribute('title', expect.stringContaining('this plan awaits review'));
    const describedBy = btn.getAttribute('aria-describedby');
    expect(document.getElementById(String(describedBy))).toHaveTextContent('this plan awaits review');
  });

  it('dispatches nothing when a plan-review button is clicked', async () => {
    const onDispatch = jest.fn();
    render(<DispatchButton item={fakeItem({ source: 'github', planReview: true })} status={READY} onDispatch={onDispatch} />);
    await userEvent.click(screen.getByRole('button', { name: 'execute' }));
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it('prefers the in-review reason over the plan-review one when an item carries both', () => {
    render(<DispatchButton item={fakeItem({ source: 'github', inReview: true, planReview: true })} status={READY} onDispatch={() => {}} />);
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('title', expect.stringContaining('a PR is open for this item'));
    expect(btn.getAttribute('title')).not.toContain('awaits review');
  });

  /* The unvetted rung (#341): an outsider's issue no trusted groom has pinned. Between in-review and plan-review, so an item holding plan-review too says
     the reason an approval would not clear. */
  it('disables with the unvetted reason, ahead of plan-review and behind in-review', () => {
    const { unmount } = render(<DispatchButton item={fakeItem({ source: 'github', unvetted: true, planReview: true })} status={READY} onDispatch={() => {}} />);
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn).toHaveAttribute('title', expect.stringContaining('filed from outside the repo — groom it to vet the plan'));
    unmount();
    render(<DispatchButton item={fakeItem({ source: 'github', inReview: true, unvetted: true })} status={READY} onDispatch={() => {}} />);
    expect(screen.getByRole('button', { name: 'execute' })).toHaveAttribute('title', expect.stringContaining('a PR is open for this item'));
  });

  /* The hold rung: a run stopped the item for a person, and only a clear lets the next one start. An ungroomed held item keeps its groom — that is one way
     to answer the questions the run stopped on. */
  describe('an item on hold', () => {
    const hold: ItemHold = { kind: 'parked', at: daysAgoStamp(1), commentId: 100, run: 'run-20261220-090000' };
    const SENTENCE = 'a run stopped this item for a person — clear the hold first';

    it('is disabled with the sentence, and a click dispatches nothing', async () => {
      const onDispatch = jest.fn();
      render(<DispatchButton item={fakeItem({ source: 'github', hold })} status={READY} onDispatch={onDispatch} />);
      const btn = screen.getByRole('button', { name: 'execute' });
      expect(btn).toHaveAttribute('aria-disabled', 'true');
      expect(document.getElementById(String(btn.getAttribute('aria-describedby')))).toHaveTextContent(SENTENCE);
      await userEvent.click(btn);
      expect(onDispatch).not.toHaveBeenCalled();
    });

    it('offers no Review plan: approving the plan would not clear the hold', () => {
      render(<DispatchButton item={fakeItem({ source: 'github', hold, planReview: true })} status={READY} onDispatch={() => {}} onReview={() => {}} />);
      expect(screen.queryByTestId('review-plan')).toBeNull();
      expect(screen.getByRole('button', { name: 'execute' })).toHaveAttribute('title', expect.stringContaining(SENTENCE));
    });

    it('still offers groom on an ungroomed bug', async () => {
      const onDispatch = jest.fn();
      render(<DispatchButton item={fakeItem({ source: 'github', section: 'bugs', groomed: false, hold })} status={READY} onDispatch={onDispatch} />);
      const btn = screen.getByRole('button', { name: 'groom' });
      expect(btn).not.toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(btn);
      expect(onDispatch).toHaveBeenCalledTimes(1);
    });
  });

  /* #1124: both marks are about a plan. An item with no plan yet is groomed next, and for an outsider's issue that groom is the vetting the reason asks for. */
  it('still offers groom on an ungroomed bug filed from outside the repo', async () => {
    const onDispatch = jest.fn();
    render(<DispatchButton item={fakeItem({ source: 'github', section: 'bugs', groomed: false, unvetted: true })} status={READY} onDispatch={onDispatch} />);
    const btn = screen.getByRole('button', { name: 'groom' });
    expect(btn).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(btn);
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });

  it('offers groom, not Review plan, on an ungroomed bug that carries the plan-review mark', async () => {
    const onDispatch = jest.fn();
    const item = fakeItem({ source: 'github', section: 'bugs', groomed: false, planReview: true });
    render(<DispatchButton item={item} status={READY} onDispatch={onDispatch} onReview={() => {}} />);
    expect(screen.queryByTestId('review-plan')).toBeNull();
    const btn = screen.getByRole('button', { name: 'groom' });
    expect(btn).not.toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(btn);
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });

  it("prefers the plan-review reason over a run's when an item carries both", () => {
    render(
      <DispatchButton
        item={fakeItem({ source: 'github', planReview: true })}
        status={READY}
        onDispatch={() => {}}
        runBlock="an orchestrator run is working this item (reviewing)"
      />
    );
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('title', expect.stringContaining('this plan awaits review'));
    expect(btn.getAttribute('title')).not.toContain('orchestrator run');
  });

  /* #367 — the card's FOURTH reading: given `onReview`, a plan awaiting review draws `Review plan`, which opens the item (where the plan and Approve are)
     instead of a disabled execute that only says why it will not run. It replaces only the plan-review rung; every rung above it still wins. */
  describe('Review plan (#367)', () => {
    it('draws Review plan for a plan awaiting review, and a click opens the item without dispatching or reaching the card', async () => {
      const onReview = jest.fn();
      const onDispatch = jest.fn();
      const onCard = jest.fn();
      render(
        <div onClick={onCard}>
          <DispatchButton item={fakeItem({ source: 'github', planReview: true })} status={READY} onDispatch={onDispatch} onReview={onReview} />
        </div>
      );
      const chip = screen.getByTestId('review-plan');
      expect(chip.textContent).toBe('Review plan');
      expect(screen.queryByRole('button', { name: 'execute' })).toBeNull();
      await userEvent.click(chip);
      expect(onReview).toHaveBeenCalledTimes(1);
      expect(onDispatch).not.toHaveBeenCalled();
      expect(onCard).not.toHaveBeenCalled();
    });

    it('offers no Review plan on an unvetted item — approving the plan would not vet it', () => {
      render(<DispatchButton item={fakeItem({ source: 'github', unvetted: true, planReview: true })} status={READY} onDispatch={() => {}} onReview={() => {}} />);
      expect(screen.queryByTestId('review-plan')).toBeNull();
      expect(screen.getByRole('button', { name: 'execute' })).toHaveAttribute('title', expect.stringContaining('filed from outside the repo'));
    });

    it('keeps the in-review reading when the item also has an open PR', () => {
      render(<DispatchButton item={fakeItem({ source: 'github', inReview: true, planReview: true })} status={READY} onDispatch={() => {}} onReview={() => {}} />);
      expect(screen.queryByTestId('review-plan')).toBeNull();
      expect(screen.getByRole('button', { name: 'execute' })).toHaveAttribute('title', expect.stringContaining('a PR is open for this item'));
    });

    it('keeps the in-progress reading when a session is working the item', () => {
      render(
        <DispatchButton item={fakeItem({ planReview: true, started: STARTED, phase: 'execute' })} status={READY} onDispatch={() => {}} onReview={() => {}} />
      );
      expect(screen.queryByTestId('review-plan')).toBeNull();
      expect(screen.getByRole('button', { name: 'execute' })).toHaveAttribute('aria-disabled', 'true');
    });

    // Review plan opens the item and dispatches nothing, so a project the dashboard cannot see is no reason to withhold it: it reads past the visibility gate.
    it('draws an enabled Review plan even when the dashboard cannot see the project', async () => {
      const onReview = jest.fn();
      render(
        <DispatchButton
          item={fakeItem({ source: 'github', planReview: true })}
          status={{ ...READY, projectPaths: ['/abs/other'] }}
          onDispatch={() => {}}
          onReview={onReview}
        />
      );
      const chip = screen.getByTestId('review-plan');
      expect(chip).not.toHaveAttribute('aria-disabled', 'true');
      expect(chip).toBeEnabled();
      await userEvent.click(chip);
      expect(onReview).toHaveBeenCalledTimes(1);
    });

    it('draws the plain execute chip for an item with no mark', () => {
      render(<DispatchButton item={fakeItem({ source: 'github' })} status={READY} onDispatch={() => {}} onReview={() => {}} />);
      expect(screen.queryByTestId('review-plan')).toBeNull();
      expect(screen.getByRole('button', { name: 'execute' })).not.toHaveAttribute('aria-disabled', 'true');
    });
  });

  /* And the other half: project visibility still outranks it. A reason naming
     a running session would send the reader to look for a session when what
     actually needs fixing is which projects the dashboard can see. */
  it('still names the dashboard, not the session, when the project is invisible too', () => {
    render(
      <DispatchButton
        item={fakeItem({ started: STARTED, phase: 'execute' })}
        status={{ ...READY, projectPaths: ['/abs/other'] }}
        onDispatch={() => {}}
      />
    );
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('title', expect.stringContaining('/abs/alpha'));
    expect(btn.getAttribute('title')).not.toContain('executing');
  });

  /* The environment level is still above all three: ".env off ⇒ the board
     looks exactly as it did before this feature" has to stay true of an
     in-progress card as well, or the new block resurrects a control the
     environment had hidden. */
  it('still renders nothing when the environment hides the control, in progress or not', () => {
    const { container } = render(
      <DispatchButton item={fakeItem({ started: STARTED, phase: 'execute' })} status={{ ...READY, enabled: false }} onDispatch={() => {}} />
    );
    expect(container).toBeEmptyDOMElement();
  });

  // The other side of the block, and the one that proves it is not simply
  // disabling everything: an item no session holds dispatches exactly as it
  // always did.
  it('dispatches normally for an open item no session holds', async () => {
    const onDispatch = jest.fn();
    render(<DispatchButton item={fakeItem()} status={READY} onDispatch={onDispatch} />);
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('aria-disabled', 'false');
    await userEvent.click(btn);
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });

  it('disables with the reason when the dashboard cannot see the project', () => {
    render(<DispatchButton item={fakeItem()} status={{ ...READY, projectPaths: ['/abs/other'] }} onDispatch={() => {}} />);
    const btn = screen.getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn).toHaveAttribute('title', expect.stringContaining('/abs/alpha'));
  });

  // `title` on a `disabled` button is unreachable: the element is out of the
  // tab order, so a keyboard user cannot land on it, and the tooltip is
  // announced unreliably even when they could. This is now the ONLY disabled
  // state the button has, and the reason it carries is the only place in the
  // whole UI that names which project the dashboard cannot see (Settings
  // reports a count). So the reason has to be in the accessibility tree, and
  // the control has to be focusable for anything to read it out.
  it('keeps a blocked button focusable and describes the reason to a screen reader', async () => {
    render(<DispatchButton item={fakeItem()} status={{ ...READY, projectPaths: ['/abs/other'] }} onDispatch={() => {}} />);
    const btn = screen.getByRole('button', { name: 'execute' });

    // Reachable: Tab lands on it. A `disabled` attribute would make this fail.
    await userEvent.tab();
    expect(btn).toHaveFocus();

    // And the reason is a real description, not just a tooltip.
    const describedBy = btn.getAttribute('aria-describedby');
    expect(describedBy).not.toBeNull();
    expect(document.getElementById(String(describedBy))).toHaveTextContent('/abs/alpha');
  });

  // aria-disabled is a label, not a behaviour: the browser happily fires a
  // click on it, so the handler's own guard is what makes the control inert.
  it('dispatches nothing when a blocked button is clicked or activated', async () => {
    const onDispatch = jest.fn();
    render(<DispatchButton item={fakeItem()} status={{ ...READY, projectPaths: ['/abs/other'] }} onDispatch={onDispatch} />);
    const btn = screen.getByRole('button', { name: 'execute' });
    await userEvent.click(btn);
    btn.focus();
    await userEvent.keyboard('{Enter}');
    expect(onDispatch).not.toHaveBeenCalled();
  });

  /*
   * bug-13. The project-visibility block is the ONE of the three a click is
   * allowed to clear, because it is the only one that can be silently stale.
   * While its reads succeed `useAgents` refetches on mount and window focus only (deliberately — see
   * its own comment), so a board in a window that never loses focus keeps
   * whatever `projectPaths` it last fetched; the launch sheet's own
   * server-side re-derivation corrects a stale ENABLE, but it sits behind the
   * control a stale DISABLE has just made inert, so the self-correcting path
   * is unreachable from exactly the state that needs it. Asking again on the
   * click is what closes that loop — and `reverify` returning the FRESH
   * status, rather than only setting state upstream, is what lets this one
   * click both re-render and decide.
   */
  it('re-asks the status when a project-visibility block is clicked, and dispatches once it clears', async () => {
    const onDispatch = jest.fn();
    const reverify = jest.fn(() => Promise.resolve(READY));
    render(<DispatchButton item={fakeItem()} status={{ ...READY, projectPaths: ['/abs/other'] }} onDispatch={onDispatch} reverify={reverify} />);

    await userEvent.click(screen.getByRole('button', { name: 'execute' }));

    expect(reverify).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onDispatch).toHaveBeenCalledTimes(1));
  });

  // The other half of the same behaviour, and the reason it is safe: a
  // re-check that agrees with what was already on screen changes nothing at
  // all except that it was actually asked. No sheet, same reason, same
  // disabled control — one wasted request is the whole downside.
  it('opens nothing when the re-asked status still cannot see the project', async () => {
    const stale: AgentsStatus = { ...READY, projectPaths: ['/abs/other'] };
    const onDispatch = jest.fn();
    const reverify = jest.fn(() => Promise.resolve(stale));
    render(<DispatchButton item={fakeItem()} status={stale} onDispatch={onDispatch} reverify={reverify} />);
    const btn = screen.getByRole('button', { name: 'execute' });

    await userEvent.click(btn);

    expect(reverify).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(btn).toHaveAttribute('aria-busy', 'false'));
    expect(onDispatch).not.toHaveBeenCalled();
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn).toHaveAttribute('title', expect.stringContaining('/abs/alpha'));
  });

  // aria-busy, not a spinner: the click has to be visibly answerable to the
  // reader ("it was asked, and the answer was the same"), and the button's
  // own accessible name is the action word — a two-state description folded
  // into it would announce the whole sentence as the control's name.
  it('marks itself busy while the re-ask is in flight', async () => {
    let settle = (_s: AgentsStatus) => {};
    const reverify = jest.fn(
      () =>
        new Promise<AgentsStatus>((res) => {
          settle = res;
        })
    );
    render(<DispatchButton item={fakeItem()} status={{ ...READY, projectPaths: ['/abs/other'] }} onDispatch={() => {}} reverify={reverify} />);
    const btn = screen.getByRole('button', { name: 'execute' });

    await userEvent.click(btn);
    expect(btn).toHaveAttribute('aria-busy', 'true');

    await act(async () => {
      settle(READY);
    });
    expect(btn).toHaveAttribute('aria-busy', 'false');
  });

  // Not a loop of requests: an impatient reader clicking a control that looks
  // like it did nothing must not queue one status fetch per click.
  it('asks once while a re-ask is already in flight', async () => {
    let settle = (_s: AgentsStatus) => {};
    const reverify = jest.fn(
      () =>
        new Promise<AgentsStatus>((res) => {
          settle = res;
        })
    );
    render(<DispatchButton item={fakeItem()} status={{ ...READY, projectPaths: ['/abs/other'] }} onDispatch={() => {}} reverify={reverify} />);
    const btn = screen.getByRole('button', { name: 'execute' });

    await userEvent.click(btn);
    await userEvent.click(btn);
    await userEvent.click(btn);

    expect(reverify).toHaveBeenCalledTimes(1);
    await act(async () => {
      settle(READY);
    });
  });

  /*
   * The scope line of the fix, stated as three cases. The run claim keeps
   * swallowing the click and asks nothing: it is fed by
   * `useOrchestratorRuns`, which polls every 5s while any run is fresh, so it
   * is fresh BY CONSTRUCTION and a claimed item genuinely must not be
   * hand-dispatched. The in-progress block is derived from the very file the
   * board is rendering, so a status refetch could not change it either. And
   * when a project-visibility block is accompanied by one of those two,
   * clearing the visibility half would still leave the click refused — so
   * there is nothing to ask about.
   */
  it.each([
    ['a run claim', { runBlock: 'task-1 is claimed by a run (implementing)' }],
    ['an in-progress stamp', { item: fakeItem({ started: STARTED }) }],
    [
      'a run claim over a project-visibility block',
      {
        runBlock: 'task-1 is claimed by a run (implementing)',
        status: { ...READY, projectPaths: ['/abs/other'] }
      }
    ],
    [
      'an in-progress stamp over a project-visibility block',
      {
        item: fakeItem({ started: STARTED }),
        status: { ...READY, projectPaths: ['/abs/other'] }
      }
    ]
  ])('asks nothing and opens nothing for %s', async (_why, over) => {
    const onDispatch = jest.fn();
    const reverify = jest.fn(() => Promise.resolve(READY));
    render(<DispatchButton item={fakeItem()} status={READY} onDispatch={onDispatch} reverify={reverify} {...over} />);

    await userEvent.click(screen.getByRole('button', { name: /execute|groom/ }));

    expect(reverify).not.toHaveBeenCalled();
    expect(onDispatch).not.toHaveBeenCalled();
  });

  // And the unblocked path is untouched: it dispatches straight through
  // without spending a status request on a question nothing is asking.
  it('dispatches an unblocked item without re-asking the status', async () => {
    const onDispatch = jest.fn();
    const reverify = jest.fn(() => Promise.resolve(READY));
    render(<DispatchButton item={fakeItem()} status={READY} onDispatch={onDispatch} reverify={reverify} />);

    await userEvent.click(screen.getByRole('button', { name: 'execute' }));

    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(reverify).not.toHaveBeenCalled();
  });

  // Environment-level blocks render NOTHING, which is what makes ".env off ⇒
  // the board looks exactly as it did before this feature" true rather than
  // aspirational. All four are properties of the host, not of this card: they
  // are true of every card at once, none is fixable from the board, and a dead
  // control on forty cards is noise the reader cannot act on. Settings is
  // where those four are reported, and it names the fix for each.
  it.each([
    ['dispatch is off', { enabled: false }],
    ['the dashboard is unreachable', { reachable: false, error: 'ECONNREFUSED' }],
    ['the dashboard has no CLAUDE_BIN', { spawnAvailable: false }],
    ['remote answers are off', { remoteAnswer: false }]
  ])('renders no button at all when %s', (_why, over) => {
    const { container } = render(<DispatchButton item={fakeItem()} status={{ ...READY, ...over }} onDispatch={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  // The button is a real <button>, so its own native Enter/Space activation
  // must be what fires — not the card's onKeyDown, which bubbles up from any
  // descendant and unconditionally opens the drawer. Proven at the board level
  // below (`opens the sheet from the keyboard...`), since that is where the
  // card's competing handler actually lives; this component alone has no card
  // to race against.
});

// Coverage gap the brief never touched: `ItemModal` gained the same two
// optional props as `ItemCard`, but no existing suite ever rendered it WITH
// them — `test/items/item-modal.test.tsx` only ever calls it bare. Direct-render it
// here, the same way that suite does, rather than going through `BoardView`:
// the question is only "does the modal render the button it was handed",
// which needs no board around it.
describe('ItemModal wiring', () => {
  const HUES = buildProjectHues([{ name: 'alpha', path: '/abs/alpha', createdAt: '2026-08-26T00:00:00.000Z' }]);

  const realFetch = global.fetch;

  beforeEach(() => {
    // The modal always fetches the item body on mount; a resolved stub
    // keeps that effect from rejecting into an unrelated "unavailable" state
    // that has nothing to do with what this test checks.
    global.fetch = jest.fn(() => Promise.resolve({ ok: true, text: () => Promise.resolve('') } as Response)) as jest.Mock;
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  /* Both cases await the body landing before asserting. The assertions
     themselves do not need it — the control is in the facts column, which
     renders immediately — but the fetch resolves either way, and a setState
     after the test has finished is exactly the un-acted update React warns
     about.
     The control moved with task-40: the old drawer drew it in a head bar, and
     the modal draws it at the foot of the facts column (§6.1 lists it there,
     last). Same button, same props, one slot over. */
  it('renders the dispatch control in the facts column when the board supplies one', async () => {
    render(<ItemModal item={fakeItem()} hues={HUES} onClose={() => {}} agents={READY} onDispatch={() => {}} />);
    await waitFor(() => expect(screen.queryByText('loading…')).not.toBeInTheDocument());
    const facts = document.querySelector('.item-facts') as HTMLElement;
    expect(within(facts).getByRole('button', { name: 'execute' })).toBeInTheDocument();
  });

  it('renders nothing extra when agents/onDispatch are absent, same as before this task', async () => {
    render(<ItemModal item={fakeItem()} hues={HUES} onClose={() => {}} />);
    await waitFor(() => expect(screen.queryByText('loading…')).not.toBeInTheDocument());
    const facts = document.querySelector('.item-facts') as HTMLElement;
    expect(within(facts).queryByRole('button', { name: /execute|groom/ })).not.toBeInTheDocument();
  });
});

// `title` is overridden on the idea fixture — the brief's version left it at
// the `fakeItem` default ('a task'), so the board rendered two cards with the
// identical text "a task" and `screen.getByText('a task')` in the tests below
// threw "found multiple elements" before either test's own assertions ran.
// Both items still exercise the board with a real mix of sections; only the
// title changed, so nothing about what these tests verify has moved.
const ITEMS: ItemsIndex = {
  items: [fakeItem(), fakeItem({ id: 'idea-1', title: 'an idea', section: 'ideas', groomed: null, path: '/abs/alpha/backlog/ideas/open/idea-1.md' })],
  errors: []
};
const PROJECTS: ProjectSummary[] = [
  {
    name: 'alpha',
    path: '/abs/alpha',
    createdAt: '2026-08-26T00:00:00.000Z',
    missing: false,
    counts: { bugs: 0, ideas: 1, tasks: 1, refactors: 0, 'out-of-scope': 0 },
    source: 'files',
    repo: null,
    polledAt: null,
    access: null,
    detail: null,
    interval: null
  }
];

describe('the board wiring', () => {
  const realFetch = global.fetch;
  /* What the stub answers `/api/orchestrator/runs` with, per case. Mutable
     rather than a parameter because every case below renders BoardView the
     same way and only this list varies; the default is the empty payload the
     endpoint itself returns for a project that has never run the
     orchestrator, so every pre-existing case in this describe keeps behaving
     exactly as it did before runs entered the picture. */
  let RUNS: RunPayload[] = [];
  /* What the stub answers `/api/agents/status` with, per case — mutable for
     the same reason `RUNS` above is, and for one case in particular: bug-13's
     repro needs the ANSWER to change between the board's mount fetch and the
     refetch a click provokes, with no window focus event in between. A
     constant body cannot express "the world changed while the tab kept
     focus", which is the entire failing condition. */
  let AGENTS: AgentsStatus = READY;

  beforeEach(() => {
    localStorage.clear();
    RUNS = [];
    AGENTS = READY;
    global.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = String(input);
      // `text`, not `json`, for this one route — ItemModal's effect calls
      // res.text(). A json-only stub made that effect throw a TypeError its
      // own .catch swallowed, so the drawer sat in its "item file
      // unavailable" state: the drawer test below then proved only that the
      // sheet layers over a BROKEN drawer, and the swallowed rejection landed
      // a setState after the assertions, which is where this file's two
      // act() warnings came from. Same shape test/drawer.test.tsx uses.
      if (url.includes('/api/items/body')) {
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('') } as Response);
      }
      const payload = url.includes('/api/agents/status')
        ? AGENTS
        : url.includes('/api/orchestrator/runs')
          ? ({ runs: RUNS, starting: [], remote: [], remoteStarting: [], usageHold: null } satisfies OrchestratorRunsPayload)
          : url.includes('/api/agents/plan')
            ? {
                action: 'execute',
                prompt: 'do it',
                project: 'alpha',
                allowedModes: ['plan', 'acceptEdits'],
                defaultMode: 'acceptEdits'
              }
            : url.includes('/api/agents/dispatch')
              ? { sessionId: 'sess-1' }
              : url.includes('/api/projects')
                ? PROJECTS
                : ITEMS;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) } as Response);
    }) as jest.Mock;
  });

  // Same hazard test/agents/agents-dispatch.test.ts guards against: a suite that
  // leaves a mock on global.fetch hands it to whatever runs next in the same
  // worker, where a forgotten stub passes on someone else's leftovers instead
  // of failing loudly.
  afterEach(() => {
    global.fetch = realFetch;
  });

  /*
   * bug-13's repro, end to end: a board that mounted while the dashboard
   * could not see the project, in a window that never loses focus, so
   * `useAgents` is never asked again by any of its own triggers. Before this
   * fix the card's button sat disabled with a confidently actionable reason
   * ("open a session there") that was simply no longer true, and nothing
   * short of a reload or a blur/focus cycle could clear it.
   *
   * Rendered through BoardView rather than against DispatchButton alone
   * because what it proves is the WIRING: `useAgents`' `reload` has existed
   * since Task 5 and was returned to nobody, so a component-level test with
   * a hand-written `reverify` would pass on a board that never threads one.
   */
  it('clears a stale project-visibility block on click, with the window never losing focus', async () => {
    AGENTS = { ...READY, projectPaths: [] };
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());
    const card = screen.getByText('a task').closest('.board-card') as HTMLElement;
    const btn = within(card).getByRole('button', { name: 'execute' });
    expect(btn).toHaveAttribute('aria-disabled', 'true');

    // The world changes. No focus event, no reload — only the click.
    AGENTS = READY;
    await userEvent.click(btn);

    await waitFor(() => expect(screen.getByRole('dialog', { name: /dispatch task-1/ })).toBeInTheDocument());
  });

  it('opens the sheet from a card without opening the item drawer', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());
    const card = screen.getByText('a task').closest('.board-card') as HTMLElement;
    await userEvent.click(within(card).getByRole('button', { name: 'execute' }));

    await waitFor(() => expect(screen.getByRole('dialog', { name: /dispatch task-1/ })).toBeInTheDocument());
    // The card's own onClick must not have fired: two overlapping dialogs is
    // the bug this assertion exists for.
    expect(screen.queryByRole('dialog', { name: 'a task' })).not.toBeInTheDocument();
  });

  it('closes the sheet on cancel', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());
    const card = screen.getByText('a task').closest('.board-card') as HTMLElement;
    await userEvent.click(within(card).getByRole('button', { name: 'execute' }));
    await userEvent.click(await screen.findByRole('button', { name: 'cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /dispatch task-1/ })).not.toBeInTheDocument());
  });

  // The card's whole surface is role="button" with its own onKeyDown, which
  // bubbles up from ANY descendant (including this button) and unconditionally
  // opens the drawer. Enter on a focused dispatch button must activate the
  // button, not the card underneath it — the mouse-click test above proves
  // stopPropagation on click; this proves the keyboard path independently,
  // since a keydown reaching the card is a different bug than a click reaching
  // it (preventDefault on keydown silently cancels the button's own activation
  // rather than triggering both handlers the way an unstopped click would).
  it('opens the sheet from the keyboard without opening the item drawer', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());
    const card = screen.getByText('a task').closest('.board-card') as HTMLElement;
    within(card).getByRole('button', { name: 'execute' }).focus();
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(screen.getByRole('dialog', { name: /dispatch task-1/ })).toBeInTheDocument());
    expect(screen.queryByRole('dialog', { name: 'a task' })).not.toBeInTheDocument();
  });

  // `open` and `dispatching` are two separate pieces of state in BoardView
  // specifically so the sheet can layer over an already-open item modal instead
  // of replacing it. Clicking a card's own dispatch button (proven above) only
  // ever exercises the modal-closed path; this is the other one, and the
  // only assertion that actually distinguishes "separate state" from "shared
  // state that happens to pass the simpler case".
  it('opens the sheet from inside the item modal, leaving the modal open behind it', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());
    await userEvent.click(screen.getByText('a task'));
    const drawer = await screen.findByRole('dialog', { name: 'a task' });
    // The drawer's own body fetch must have LANDED before anything else
    // happens here: otherwise this case proves the sheet layers over a drawer
    // stuck in its load-failed state, and the resolution arrives after the
    // last assertion as an un-acted state update.
    await waitFor(() => expect(within(drawer).queryByText('loading…')).not.toBeInTheDocument());
    expect(within(drawer).queryByText('item file unavailable')).not.toBeInTheDocument();

    await userEvent.click(within(drawer).getByRole('button', { name: 'execute' }));

    await waitFor(() => expect(screen.getByRole('dialog', { name: /dispatch task-1/ })).toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'a task' })).toBeInTheDocument();
  });

  // The bug this exists for: DispatchButton's onKeyDown used to call
  // stopPropagation for EVERY key. React delegates keydown at the root and
  // a synthetic stopPropagation also stops the native event, so nothing at
  // `window` ever saw it — and focus stays on this button after the sheet
  // opens, because nothing in the sheet takes it. Escape therefore never
  // reached the sheet's own window listener and the sheet would not close.
  // The standalone "closes on Escape" case in test/agents/launch-sheet.test.tsx
  // passed throughout, because it mounts the sheet with nothing focused.
  it('closes the sheet on Escape with focus still on the card button that opened it', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());
    const card = screen.getByText('a task').closest('.board-card') as HTMLElement;
    const btn = within(card).getByRole('button', { name: 'execute' });
    await userEvent.click(btn);
    await screen.findByRole('dialog', { name: /dispatch task-1/ });
    // Not re-focused by the test: this is where the click left it, which is
    // the whole point.
    expect(btn).toHaveFocus();

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /dispatch task-1/ })).not.toBeInTheDocument());
  });

  // LaunchSheet holds nine pieces of state and resets none of them on an
  // `item.path` change, so BoardView renders it with a `key`. Without that
  // key, re-targeting the sheet is a prop change: item A's `sessionId`
  // survives, and item B renders A's success panel under B's title with no
  // launch button at all — B reading as already launched and undispatchable.
  it('re-seeds the sheet when a different item is dispatched after a launch', async () => {
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());

    const taskCard = screen.getByText('a task').closest('.board-card') as HTMLElement;
    await userEvent.click(within(taskCard).getByRole('button', { name: 'execute' }));
    await userEvent.click(await screen.findByRole('button', { name: 'launch' }));
    // The launched panel — the state that must not survive the switch.
    expect(await screen.findByText(/launched · /)).toBeInTheDocument();

    const ideaCard = screen.getByText('an idea').closest('.board-card') as HTMLElement;
    await userEvent.click(within(ideaCard).getByRole('button', { name: 'groom' }));

    expect(await screen.findByRole('dialog', { name: /dispatch idea-1/ })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'launch' })).toBeEnabled();
    expect(screen.queryByText(/launched · /)).not.toBeInTheDocument();
  });

  /*
   * The bug's own repro, at the layer it was reported from: while a run holds
   * `task-1`, that card's tear-off tab must be dead. The idea card is the
   * control — the run's queue does not mention it, so it stays live, which is
   * what distinguishes "the claimed card is disabled" from "the board disabled
   * everything the moment any run appeared".
   */
  it('disables the tab of a card a fresh run has claimed, leaving an unqueued sibling live', async () => {
    RUNS = [runFor(['task-1'], 'reviewing')];
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());

    const taskCard = screen.getByText('a task').closest('.board-card') as HTMLElement;
    await waitFor(() => expect(within(taskCard).getByRole('button', { name: 'execute' })).toHaveAttribute('aria-disabled', 'true'));
    expect(within(taskCard).getByRole('button', { name: 'execute' })).toHaveAttribute('title', expect.stringContaining('reviewing'));

    const ideaCard = screen.getByText('an idea').closest('.board-card') as HTMLElement;
    expect(within(ideaCard).getByRole('button', { name: 'groom' })).toHaveAttribute('aria-disabled', 'false');
  });

  /* The second render site, from the same payload — the drawer chip was passed
     no run data at all, which is half of what made this bug three surfaces
     saying "go ahead" instead of one. */
  it('disables the drawer chip for a claimed item, from the same run payload', async () => {
    RUNS = [runFor(['task-1'], 'merging')];
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());

    await userEvent.click(screen.getByText('a task'));
    const drawer = await screen.findByRole('dialog', { name: 'a task' });
    await waitFor(() => expect(within(drawer).queryByText('loading…')).not.toBeInTheDocument());

    await waitFor(() => expect(within(drawer).getByRole('button', { name: 'execute' })).toHaveAttribute('aria-disabled', 'true'));
    expect(within(drawer).getByRole('button', { name: 'execute' })).toHaveAttribute('title', expect.stringContaining('merging'));
  });

  /* Staleness, at the board layer: a run that has stopped reporting renders no
     strip and badges no card, and it must not hold the dispatch control hostage
     either — recovering a crashed run is `--resume`/`--abort`'s job, and a
     permanently dead card is the worse failure. */
  it('leaves the tab live when the run holding the item has gone stale', async () => {
    RUNS = [runFor(['task-1'], 'reviewing', { fresh: false })];
    render(<OrchestratorRunsProvider><BoardView source="files" /></OrchestratorRunsProvider>);
    await waitFor(() => expect(screen.getByText('a task')).toBeInTheDocument());

    const taskCard = screen.getByText('a task').closest('.board-card') as HTMLElement;
    expect(within(taskCard).getByRole('button', { name: 'execute' })).toHaveAttribute('aria-disabled', 'false');
  });
});
