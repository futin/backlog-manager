import { useTicks } from '../../hooks/useTicks';
import { SettingsGroup, SettingsLoadRow, SettingsNotSaved, SettingsRow } from '../ui/SettingsRow';
import { NumberField } from '../ui/NumberField';
import { Switch } from '../ui/Switch';
import { POINTS, TICK_CAP_LIMITS, TICK_HALT_LIMITS, TICK_POINTS_DEFAULT, TICK_USAGE_LIMITS, isPoints } from '../../../../shared/types';

/**
 * The tick breaker's Settings card (tick-breaker spec, "Settings"; drawn to `.claude/DESIGN.md` §8.6 — a `SettingsGroup` of six `SettingsRow`s, three ladder
 * steppers, one switch, one switch + free field and one switch + ladder, the composition `WatchdogGroup` makes of its ladders). Six knobs: how many failed
 * ticks in a row halt a project, the two caps a tick job applies when its prompt carries no `--max-plans` / `--max-prs` flag (#378) — how many plans may wait in `plan-review` before
 * a tick stops grooming, and how many `execute/*` PRs may be open before it stops executing — then the five-hour usage cap (tick-usage-cap spec, Design 2), the
 * one row that is not a ladder: a switch beside a FREE 1–100 `NumberField`, the shape of the Dashboards `Threshold` row, because 1–100 does not fit a stepper
 * (§8.6's exception to "a number is a stepper") — then the largest item a tick executes, in story points, a switch beside a ladder over the six scores, off
 * until a person sets it — and, last, the switch, whether a tick's execute may arm auto-merge on a low-risk diff. A job's flag still wins
 * over either cap, over the usage cap and over the largest item: a number written into one schedule's prompt is a fact about that schedule, and this card sets
 * the default for every job on this machine that does not say.
 *
 * It sits on Runs › Settings, under the watchdog, for the reason the watchdog does: `tick.json` is a file on the API host, read by the server and by `tick.mjs`
 * alike, so a phone and a laptop that open this board are editing the same settings. The card's pill says `this machine`, as the page's other host cards
 * do: the setting binds every tick job that runs on this machine, whichever process is asking.
 *
 * Ladder steppers over 1–10 (`NumberField` ladder mode, `−` / `+`, no textbox), not free number fields — except the usage row, whose exception DESIGN.md §8.6
 * states — for `WatchdogGroup`'s reason: the server clamps `haltAfter` to `TICK_HALT_LIMITS` and each cap to `TICK_CAP_LIMITS` quietly and a POST outside them
 * is a 400, so a free-text field could be typed past the bound and silently snap. The options are built from the same shared limits the server clamps against,
 * which leaves no value on offer that the server would have to correct. There is no "off-ladder current value" splice as in the watchdog's ladders, because
 * the server reads an out-of-range FILE value back already clamped into this very range — the payload cannot carry a number the list lacks.
 *
 * `useTicks({ live: false })`: nothing in this card changes on a clock, so the 15 s poll the Runs › Ticks page arms would redraw identical output forever.
 * The mount fetch and the focus refetch remain, and they are how the card learns the number changed on another device. A save redraws from the POST's own
 * answer (the hook's contract), never from a follow-up GET, so what the stepper shows after a pick is what the server holds — if it answered 6 to a pick of 5,
 * the card says 6.
 *
 * Three states beside the ordinary one, each with its own wording rather than a shared "something went wrong":
 *   - no answer yet: a one-line `SettingsLoadRow` and NO control — `Loading` while the first GET is still out, `Unavailable` with the error once it failed
 *     (#644; it read "could not reach" in both until then). There is no value to bind a stepper to either way, and a stepper defaulting to 3 would be
 *     a setting that was never read presented as one that was;
 *   - `source: "unreadable"`: `tick.json` exists and cannot be parsed. The server shows all three numbers (and the switch, off) at their defaults for display
 *     only and refuses every write (409, file untouched), so every stepper, field and switch is DISABLED together and the first row's hint names the file
 *     and says what to do — the one fix is by hand, and offering a control that can only fail would be the silent no-op this card exists to avoid. The Ticks
 *     page's own figures are unaffected: they read `state.json`, not this file;
 *   - a refused save (`saveError`): one `role="alert"` row under the controls, saying the pick was not saved and that the values shown are the ones still
 *     on the server. Each pick posts only its own key, so a refusal can leave no stepper off the server's value. `data` is intact in that state, which is why it is a field of its own beside the failed-GET `error` (`useTicks`' comment has the argument).
 */
function ladder(limits: { min: number; max: number }): number[] {
  return Array.from({ length: limits.max - limits.min + 1 }, (_, i) => limits.min + i);
}
const HALT_OPTIONS = ladder(TICK_HALT_LIMITS);
const PLANS_OPTIONS = ladder(TICK_CAP_LIMITS.maxPlans);
const PRS_OPTIONS = ladder(TICK_CAP_LIMITS.maxPrs);

/**
 * What the usage-cap field commits. A free field can be typed past the bound, and `POST /api/ticks/config` answers a `maxUsage` outside an integer 1–100 with
 * a 400 rather than clamping it (the spec's line wins over the integer keys' quiet clamp), so the row rounds and clamps BEFORE it posts and the card never
 * draws that refusal: `150` → 100, `0` → 1, `79.5` → 80.
 */
function normaliseUsageCap(v: number): number {
  return Math.min(TICK_USAGE_LIMITS.max, Math.max(TICK_USAGE_LIMITS.min, Math.round(v)));
}

export function TickGroup() {
  const { data, error, saveError, save } = useTicks({ live: false });

  // No `data` is two states, told apart by `error` alone: `useTicks` starts it `null` and sets it only from a failed read, so `null` here is the first GET
  // still out (Loading) and a string is that GET failed (Unavailable) — no loading flag needed on the hook (#644).
  if (data === null) {
    return (
      <SettingsGroup title="Backlog tick" pill="this machine">
        <SettingsLoadRow failed={error !== null}>
          Could not reach the tick settings{error ? ` — ${error}` : ''}. This group will fill in once the API answers <code>GET /api/ticks</code> again.
        </SettingsLoadRow>
      </SettingsGroup>
    );
  }

  const { config } = data;
  const unreadable = config.source === 'unreadable';

  return (
    <SettingsGroup title="Backlog tick" pill="this machine">
      <SettingsRow
        name="Halt after"
        hint={
          unreadable
            ? `${config.error ?? 'tick.json is unreadable'} — fix or remove the file by hand.`
            : 'A halted project stops ticking until reset on Runs › Ticks.'
        }
      >
        <NumberField
          label="Halt after"
          value={config.haltAfter}
          min={HALT_OPTIONS[0]}
          max={HALT_OPTIONS[HALT_OPTIONS.length - 1]}
          ladder={HALT_OPTIONS}
          unit="failures in a row"
          disabled={unreadable}
          onCommit={(v) => void save({ haltAfter: v })}
        />
      </SettingsRow>
      <SettingsRow
        name="Plans awaiting review"
        hint={
          <>
            A tick stops grooming once this many plans wait for review. A plan for an issue filed by a repo writer skips review and is not counted. A
            job’s <code>--max-plans</code> overrides it.
          </>
        }
      >
        <NumberField
          label="Plans awaiting review"
          value={config.maxPlans}
          min={PLANS_OPTIONS[0]}
          max={PLANS_OPTIONS[PLANS_OPTIONS.length - 1]}
          ladder={PLANS_OPTIONS}
          disabled={unreadable}
          onCommit={(v) => void save({ maxPlans: v })}
        />
      </SettingsRow>
      <SettingsRow
        name="Open execute PRs"
        hint={
          <>
            A tick stops executing once this many <code>execute/*</code> PRs are open. A job’s <code>--max-prs</code> overrides it.
          </>
        }
      >
        <NumberField
          label="Open execute PRs"
          value={config.maxPrs}
          min={PRS_OPTIONS[0]}
          max={PRS_OPTIONS[PRS_OPTIONS.length - 1]}
          ladder={PRS_OPTIONS}
          disabled={unreadable}
          onCommit={(v) => void save({ maxPrs: v })}
        />
      </SettingsRow>
      <SettingsRow
        name="Five-hour usage cap"
        hint={
          <>
            A tick does no work while this machine’s five-hour window is at or over this much. Off, or no fresh reading, and ticks run. A job’s{' '}
            <code>--max-usage</code> overrides it.
          </>
        }
      >
        <span className="tick-usage-cap">
          <Switch
            label="Five-hour usage cap"
            checked={config.maxUsage !== null}
            disabled={unreadable}
            // On starts at the Dashboards threshold's default rather than the last typed value: `null` carries none, and 80 is a figure the user already knows.
            onChange={(on) => void save({ maxUsage: on ? TICK_USAGE_LIMITS.default : null })}
          />
          {/* While off the field shows the default, disabled, so the switch's first press has an obvious number to land on. */}
          <NumberField
            label="Five-hour usage cap value"
            value={config.maxUsage ?? TICK_USAGE_LIMITS.default}
            min={TICK_USAGE_LIMITS.min}
            max={TICK_USAGE_LIMITS.max}
            unit="% used"
            disabled={unreadable || config.maxUsage === null}
            onCommit={(v) => {
              const next = normaliseUsageCap(v);
              if (next !== config.maxUsage) void save({ maxUsage: next });
            }}
          />
        </span>
      </SettingsRow>
      <SettingsRow
        name="Largest item to execute"
        hint={
          <>
            A tick executes only bugs and tasks scored at or below this many points, and skips those with no score. Grooming is not limited. A job’s{' '}
            <code>--max-points</code> overrides it.
          </>
        }
      >
        {/* The usage row's pair, so it is laid out by the same class; a ladder here, because the scores are six fixed values and a typed 4 would be a 400. */}
        <span className="tick-usage-cap">
          <Switch
            label="Largest item to execute"
            checked={config.maxPoints !== null}
            disabled={unreadable}
            onChange={(on) => void save({ maxPoints: on ? TICK_POINTS_DEFAULT : null })}
          />
          <NumberField
            label="Largest item to execute value"
            value={config.maxPoints ?? TICK_POINTS_DEFAULT}
            min={POINTS[0]}
            max={POINTS[POINTS.length - 1]}
            ladder={POINTS}
            unit="points"
            disabled={unreadable || config.maxPoints === null}
            onCommit={(v) => {
              // The ladder commits only its own rungs; the guard is what tells the compiler so.
              if (isPoints(v)) void save({ maxPoints: v });
            }}
          />
        </span>
      </SettingsRow>
      <SettingsRow
        name="Auto-merge low-risk PRs"
        hint="ticked executes arm auto-merge and fix when the PR is docs-only, tests-only or a small patch"
      >
        <Switch
          label="Auto-merge low-risk PRs"
          checked={config.lowRiskAutoMerge}
          disabled={unreadable}
          onChange={(lowRiskAutoMerge) => void save({ lowRiskAutoMerge })}
        />
      </SettingsRow>
      {saveError !== null && (
        <SettingsNotSaved error={saveError} plural />
      )}
    </SettingsGroup>
  );
}
