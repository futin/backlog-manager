import type { ReactNode } from 'react';

/**
 * Segmented — one of the 36 px control family (.claude/DESIGN.md §8.6).
 *
 * Moved here from `settings/SettingsRow.tsx` unchanged in behaviour (the design
 * spec's §12.1): it was a Settings-local component that the launch and
 * orchestrate sheets already wanted, which is the drift this directory exists
 * to stop. Its markup and its props are the ones Settings has been shipping —
 * only the class family moved, from `.set-seg` to this file's own `.ui-seg`, so
 * the look has exactly one home.
 *
 * Used instead of a `<select>` wherever there are three or four options and
 * seeing them all at once is worth the width — density, text scale, on/off.
 * The Board's `Max points` holds seven, because its labels are one to three
 * characters and the scale reads best as a scale.
 *
 * `aria-pressed` rather than a radio group: these are buttons that apply
 * immediately, and a radiogroup would promise a form submit that never comes.
 */
export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  disabled,
  label,
  skin = 'chips'
}: {
  value: T;
  /** `readonly`: the component only maps it, so a module-level constant list (GitHub › PRs' `PR_LAYOUT_OPTIONS`) can be handed in as is. */
  options: readonly {
    value: T;
    label: string;
    disabled?: boolean;
    count?: number;
    /**
     * The largest number `count` can reach while the control is on screen: the count reserves that many digits, so a count that gains or loses one cannot move
     * the segments after it. The merge log's, whose counts follow a repo picker. Absent, the count is as wide as its number.
     */
    countMax?: number;
    /** What the short label drops (a repository's full path). */
    title?: string;
    /**
     * A node drawn BEFORE the label — GitHub › PRs' triage leads `Needs you` and `Worth a look` with their level's `Dot` (mock `PRs.dc.html`). Wrapped in an
     * `aria-hidden` span because it is decoration beside a visible word: the accessible name stays `label` + `count`. A prop on the primitive, not a page rule
     * over `.ui-seg button`, which design guard 7 forbids.
     */
    leading?: ReactNode;
  }[];
  onChange: (v: T) => void;
  /**
   * For a setting the server can't act on — the switch would flip and do nothing. One option can be disabled on its own (`options[].disabled`) for a member
   * that is declared but not yet usable — Jira's List view until it lands — which is why the member stays drawn and does not simply leave the list.
   */
  disabled?: boolean;
  label?: string;
  /**
   * Which skin draws the control — one prop with three values, not one boolean per look. It used to be `pill` and `track` booleans, which let a caller pass
   * both and get a silent tie-break (`pill` won); a union makes "exactly one skin" something the type checker holds instead of a doc comment.
   *
   * - `chips` (the default): the row of stroked chips — §8.4.1's Runs-band range control.
   * - `pill` (DESIGN.md §8.6): a recessed `--steel` track under a raised `--strip` option, the same shape `Switch` draws — Settings' pickers, which must
   *   read like `Switch`.
   * - `track` (DESIGN.md §8.11): the dashboard's own `.seg` — a recessed `--hairline2` ground at 12 px radius under a raised `--strip` option at 9, the
   *   shape `FilterBar` already draws on the Board's band — for GitHub › PRs' layout switch, which must read like the dashboard page it was ported from.
   *   Pill and track are different radii on purpose.
   *
   * A variant PROP rather than a restyle of the one class family, which is the design spec's §12.1 ("a surface that needs a variant adds a prop, never a
   * second class family") and is load-bearing here rather than ceremonial: two surfaces disagreeing about a look is precisely what a prop settles and what
   * a second family would let drift.
   */
  skin?: 'chips' | 'pill' | 'track';
}) {
  const cls = skin === 'chips' ? 'ui-seg' : `ui-seg ui-seg-${skin}`;
  return (
    <div className={cls} role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          className={o.value === value ? 'on' : undefined}
          aria-pressed={o.value === value}
          title={o.title}
          disabled={disabled === true || o.disabled === true}
          onClick={() => onChange(o.value)}
        >
          {o.leading !== undefined && (
            <span className="ui-seg-lead" aria-hidden="true">
              {o.leading}
            </span>
          )}
          {o.label}
          {/* A space before the span, so the accessible name reads "Needs you 1"; absent `count` leaves today's markup exactly. */}
          {o.count !== undefined && (
            <>
              {' '}
              {/* `ch` is a digit's width here, the count's figures being tabular. */}
              <span className="ui-seg-count" style={o.countMax === undefined ? undefined : { display: 'inline-block', minWidth: `${String(o.countMax).length}ch` }}>
                {o.count}
              </span>
            </>
          )}
        </button>
      ))}
    </div>
  );
}
