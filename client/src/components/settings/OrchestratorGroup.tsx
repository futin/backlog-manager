import { SettingsGroup, SettingsRow } from '../ui/SettingsRow';
import { GlyphTile } from '../ui/GlyphTile';
import { Glyph, type GlyphName } from '../ui/Glyphs';
import { NumberField } from '../ui/NumberField';
import { Select } from '../ui/Select';
import { useSettings } from '../../hooks/useSettings';
import { mergeModeOptionLabels } from '../../lib/merge-mode';
import { FIX_LOOP_LADDER, LIMITS } from '../../lib/settings';
import { MERGE_MODES } from '../../../../shared/types';
import type { MergeMode, QuestionMode } from '../../../../shared/types';

/*
 * The Orchestrator card (.claude/DESIGN.md §8.6) — the three run-scoped defaults the Orchestrate sheet seeds its pickers from, saved in this browser. Moved
 * out of `SettingsView` (settings-by-product task 2) so Runs › Settings can draw it; its behaviour, copy and storage keys are unchanged.
 */

/**
 * The three merge modes as icon cards: the title, the glyph and the one line are the brief's own words, in `MERGE_MODES` order, so a mode added to the union
 * without a card here is a type error rather than a silent gap.
 */
const MERGE_CARDS: Record<MergeMode, { title: string; line: string; glyph: GlyphName }> = {
  merge: { title: 'Merge into base', line: "each item lands on the run's base", glyph: 'merge' },
  branch: { title: 'Leave branches', line: 'stop at a reviewed branch per item', glyph: 'branch' },
  pr: { title: 'Open a PR', line: 'one PR per run, tracker projects', glyph: 'pull-request' }
};

/**
 * The three run-scoped defaults the Orchestrate sheet seeds its own pickers
 * from. A group of its own rather than more rows on `AgentsGroup` below: that
 * group answers "how does dispatch behave on this device", and none of
 * these is a dispatch default. `Default model` and `Default effort` stayed
 * there for exactly that reason — they genuinely are dispatch defaults, and
 * the orchestrate sheet borrowing them is not a reason to move them.
 *
 * Placed above `WatchdogGroup` because the two are the same subject read at
 * two scopes and in the order a person meets them: this one is what a run is
 * started with, per device; the watchdog's is what happens to a run that has
 * already crashed, per server. Both say which in their titles, because the
 * distinction decides whether changing it here affects anyone else.
 */
export function OrchestratorGroup() {
  const { settings, update } = useSettings();

  /*
   * bug-36. `null`, and emphatically not `'main'`: this row picks a DEFAULT,
   * at a moment when no run and therefore no base exists, so there is no
   * destination for the label to name and the base-less wording is the honest
   * one. The same function serves the Orchestrate sheet, where a base IS
   * known and the label names it — which is the whole reason the words live
   * in one place now. The hint interpolates these same two values rather than
   * quoting them by hand; the hand-typed quote below is how the stale string
   * came to exist in four independent copies, one of which task-44 could not
   * have found by searching for the other.
   */
  const labels = mergeModeOptionLabels(null);

  return (
    <SettingsGroup title="Orchestrator" pill="this browser">
      {/* Three icon cards in place of the old select (spec §4.10): a choice that changes what a run DOES is worth seeing whole before it is made. The long
          doctrine moved behind `ⓘ more`; the labels in it still come from `mergeModeOptionLabels`, so the sheet's picker and this text cannot disagree. */}
      <SettingsRow
        stacked
        name="Default merge mode"
        hint="preselected in the Orchestrate sheet · overridable per launch"
        more={`“${labels.merge}” merges each item into the branch the run was started on, which is main unless the launch picked another; “${labels.branch}” stops at a reviewed git branch per item instead; “${labels.pr}” drains the run onto a branch of its own and opens one pull request for the lot (tracker projects only).`}
      >
        <div className="set-merge-cards" role="group" aria-label="Default merge mode">
          {MERGE_MODES.map((m) => {
            const on = settings.orchestrateDefaultMergeMode === m;
            const card = MERGE_CARDS[m];
            return (
              <button
                key={m}
                type="button"
                className={on ? 'set-merge-card on' : 'set-merge-card'}
                aria-pressed={on}
                // The name is the title alone; the one-liner is the description, so a reader's tool says "Open a PR, button, pressed" and then the line.
                aria-label={card.title}
                aria-describedby={`set-merge-${m}`}
                onClick={() => update({ orchestrateDefaultMergeMode: m })}
              >
                <span className="set-merge-card-top">
                  <GlyphTile glyph={card.glyph} tone={on ? 'green' : 'neutral'} />
                  {on && <Glyph name="tick" size={16} />}
                </span>
                <span className="set-merge-card-title">{card.title}</span>
                <span className="set-merge-card-line" id={`set-merge-${m}`}>
                  {card.line}
                </span>
              </button>
            );
          })}
        </div>
      </SettingsRow>

      {/* The doctrine lives behind `more`, because this is one of the four places a reader can arrive at this feature first (the others are the sheet's
          own picker, SKILL.md §3 and CLAUDE.md's invariants). The two modes are IDENTICAL whenever `AskUserQuestion` is reachable, so this setting only
          ever takes effect in a headless run, which is the only kind the board can start. */}
      <SettingsRow
        name="Default question mode"
        hint="what a run does with a question nobody can answer · headless runs only"
        more="Want control over a question, start the run from a harness that has AskUserQuestion; start it from the board and you are choosing between skipping the item and letting the runner answer. Overridable per launch."
      >
        <Select
          label="Default question mode"
          value={settings.orchestrateDefaultQuestionMode}
          options={[
            { value: 'decide' as QuestionMode, label: 'Decide and continue' },
            { value: 'park' as QuestionMode, label: 'Skip the item for me' }
          ]}
          onChange={(orchestrateDefaultQuestionMode) => update({ orchestrateDefaultQuestionMode })}
        />
      </SettingsRow>

      <SettingsRow
        name="Fix loops per item"
        hint="review and test failures share it · 1 to 6 · overridable per launch"
        more="Each time a review or the project's checks send an item back to be fixed is one loop. An item that still fails after its last loop is parked for you, and the run goes on with the next one. A single item you run from its card keeps its own two rounds."
      >
        <NumberField
          label="Fix loops per item"
          value={settings.orchestrateDefaultFixLoops}
          min={LIMITS.orchestrateDefaultFixLoops.min}
          max={LIMITS.orchestrateDefaultFixLoops.max}
          ladder={FIX_LOOP_LADDER}
          onCommit={(orchestrateDefaultFixLoops) => update({ orchestrateDefaultFixLoops })}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
