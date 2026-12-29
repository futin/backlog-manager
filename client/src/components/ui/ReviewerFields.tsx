import { useEffect, useRef, useState, type ReactNode } from 'react';

import { REVIEW_EFFORT_OPTIONS, REVIEW_MODE_OPTIONS, REVIEW_MODEL_OPTIONS, parseMaxGroups, parseSmallMaxLines } from '../../lib/agents';
import { REVIEW_MAX_GROUPS_MAX, REVIEW_MAX_GROUPS_MIN, REVIEW_SMALL_MAX_LINES_MAX, REVIEW_SMALL_MAX_LINES_MIN } from '../../../../shared/agent';
import type { ReviewConfig, ReviewEffort, ReviewModel, ReviewPair } from '../../../../shared/types';
import { Segmented } from './Segmented';
import { Select } from './Select';
import { SettingsRow } from './SettingsRow';

const LIMIT_HINT =
  'Groups with at most this many changed lines use the small pair. Small neighbours are joined first, and the first group always uses the big pair.';
const MAX_GROUPS_HINT = 'Max reviewers is how many group reviewers one review may run: with fewer, each reads more files. Empty means no limit.';

type PairName = 'same' | 'big' | 'small';

/**
 * ReviewerFields — the reviewer config's pickers (reviewer coverage task 11, spec §7), one component for the three surfaces that set it: Settings › General's
 * `Reviewer` card (`layout="rows"`, `.claude/DESIGN.md` §8.6 — `SettingsRow`s holding a pill `Segmented` and 36 px `Select`s) and the two launch sheets
 * (`layout="sheet"`, §8.7 Overlays — `.sheet-field` labels in a wrapping `.sheet-row`, the shape their own Model and Effort already take). One component so the
 * words, the option lists and the limit's validation cannot drift between the place a person saves the setting and the places they override it per launch.
 *
 * Controlled and stateless about the config: `value` is the whole `ReviewConfig` and every change hands `onChange` a whole new one, so `same` survives a switch
 * to split and back (spec: "stored so a mode switch keeps it") without this component remembering anything. `Same for all groups` draws `Model` and `Effort`;
 * `Big and small groups` draws the two pairs and the limit. `Max reviewers` is drawn last in both, since the cap holds in either mode; empty is no cap, and the
 * config then has no `maxGroups` key at all (`shared/types.ts` says why). The selects' `''` is the unset member, `null` on the wire.
 *
 * The two numbers are the fields with a draft of their own (`LimitField`): a number typed half-way — `1` on the way to `150` — must not be sent, and an out-of-range
 * one must say so rather than snap back. So it commits on blur or Enter, only a value its parser accepts, and draws `aria-invalid` otherwise.
 *
 * The draft stays local, but whether it parses is reported upward through `onLimitValidChange` (#509): the two launch sheets pass it so Launch / Start wait
 * on a red field instead of sending the last valid pick, which the person is no longer looking at — the screen and the request would disagree. Settings ›
 * General's card passes nothing: it saves on commit and has no launch to block. The callback speaks for both numbers at once: `red` holds which of them is
 * invalid now, so one field turning valid, or unmounting, cannot unlock a sheet whose other field is still red.
 */
export function ReviewerFields({
  value,
  onChange,
  layout = 'rows',
  disabled,
  onLimitValidChange
}: {
  value: ReviewConfig;
  onChange: (next: ReviewConfig) => void;
  layout?: 'rows' | 'sheet';
  /** Every control at once: the Settings card while the server's value is unknown. */
  disabled?: boolean;
  /** Told whether both number fields' drafts parse — `false` while either is red, `true` once neither is or the red one unmounts. */
  onLimitValidChange?: (valid: boolean) => void;
}) {
  const red = useRef(new Set<'limit' | 'max'>());
  const reportValid = (field: 'limit' | 'max') => (valid: boolean) => {
    if (valid) red.current.delete(field);
    else red.current.add(field);
    onLimitValidChange?.(red.current.size === 0);
  };
  const setCap = (cap: number | null) => {
    const { maxGroups: _maxGroups, ...uncapped } = value;
    onChange(cap === null ? uncapped : { ...uncapped, maxGroups: cap });
  };
  const setPair = (name: PairName, pair: ReviewPair) => onChange({ ...value, [name]: pair });
  const modelSelect = (name: PairName, label: string) => (
    <Select<'' | ReviewModel>
      label={label}
      disabled={disabled}
      value={value[name].model ?? ''}
      options={REVIEW_MODEL_OPTIONS}
      onChange={(m) => setPair(name, { ...value[name], model: m === '' ? null : m })}
    />
  );
  const effortSelect = (name: PairName, label: string) => (
    <Select<'' | ReviewEffort>
      label={label}
      disabled={disabled}
      value={value[name].effort ?? ''}
      options={REVIEW_EFFORT_OPTIONS}
      onChange={(e) => setPair(name, { ...value[name], effort: e === '' ? null : e })}
    />
  );
  const limit = (
    <LimitField
      label="Small group limit"
      disabled={disabled}
      value={value.smallMaxLines}
      min={REVIEW_SMALL_MAX_LINES_MIN}
      max={REVIEW_SMALL_MAX_LINES_MAX}
      parse={parseSmallMaxLines}
      onCommit={(n) => n !== null && onChange({ ...value, smallMaxLines: n })}
      onValidChange={reportValid('limit')}
    />
  );
  const maxGroups = (
    <LimitField
      optional
      label="Max reviewers"
      disabled={disabled}
      value={value.maxGroups ?? null}
      min={REVIEW_MAX_GROUPS_MIN}
      max={REVIEW_MAX_GROUPS_MAX}
      parse={parseMaxGroups}
      onCommit={setCap}
      onValidChange={reportValid('max')}
    />
  );
  const modes = (
    <Segmented<ReviewConfig['mode']>
      label="Models"
      skin="pill"
      disabled={disabled}
      value={value.mode}
      options={REVIEW_MODE_OPTIONS}
      onChange={(mode) => onChange({ ...value, mode })}
    />
  );

  // Each entry is one labelled control; the two layouts differ only in the frame they put around it, so the order and the words are written once.
  const fields: { name: string; control: ReactNode; hint?: string }[] = [
    ...(value.mode === 'same'
      ? [
          { name: 'Model', control: modelSelect('same', 'Model') },
          { name: 'Effort', control: effortSelect('same', 'Effort') }
        ]
      : [
          { name: 'Big groups — model', control: modelSelect('big', 'Big groups — model') },
          { name: 'Big groups — effort', control: effortSelect('big', 'Big groups — effort') },
          { name: 'Small groups — model', control: modelSelect('small', 'Small groups — model') },
          { name: 'Small groups — effort', control: effortSelect('small', 'Small groups — effort') },
          { name: 'Small group limit', control: limit, hint: LIMIT_HINT }
        ]),
    { name: 'Max reviewers', control: maxGroups, hint: MAX_GROUPS_HINT }
  ];

  if (layout === 'rows') {
    return (
      <>
        <SettingsRow name="Models">{modes}</SettingsRow>
        {fields.map((f) => (
          <SettingsRow key={f.name} name={f.name} hint={f.hint}>
            {f.control}
          </SettingsRow>
        ))}
      </>
    );
  }

  // The sheet frame: a named group, so a sheet that already has its own `Model` and `Effort` selects (both launch sheets do) keeps the two sets apart for a
  // screen reader and for a test's `within`. The numbers' hints go under the row, one `.sheet-note` each, the sheets' own small print.
  return (
    <div className="sheet-field reviewer-fields" role="group" aria-label="Reviewer">
      <span className="set-name">Reviewer</span>
      {modes}
      <div className="sheet-row">
        {fields.map((f) => (
          <label key={f.name} className="sheet-field">
            <span className="set-name">{f.name}</span>
            {f.control}
          </label>
        ))}
      </div>
      {fields.map((f) => f.hint && <span key={f.name} className="sheet-note">{f.hint}</span>)}
    </div>
  );
}

/**
 * One of the two numbers — the small-group limit or the reviewer cap — as a 36 px text field (`.set-text`, page CSS for the §8.6 family's text member) holding the string as typed. Not `ui/NumberField`: that
 * one commits whatever it is given on blur and re-seeds by key, with no state in which a value is shown but refused. The draft follows `value` when the
 * committed number changes from outside (a save's answer, a seed), adjusted during render so no frame shows the stale text.
 *
 * It also goes back to `value` when the field is disabled, and nothing is committed while it is (#1024). The attribute alone does not stop a commit: the field
 * may hold a half-typed draft and the focus when the Settings card locks, and the blur that follows would post a whole config built on a value nobody has
 * confirmed. Kept instead, the draft would stand after the unlock beside a sentence that calls it the server's.
 *
 * `optional` is the cap's half: empty is a valid draft that commits `null`. It is also why that one is `type="text"`: a number input reports `''` for text it
 * cannot read, so `abc` would look like an emptied field and quietly remove the cap.
 *
 * `onValidChange` hears the draft's validity from an effect keyed on the boolean — never during render, which would set a parent's state mid-render — and the
 * cleanup reports `true`. The cleanup is load-bearing: the limit field unmounts when Models goes to `Same for all groups`, and both do when the launch sheet's Finish leaves PR
 * and when the Orchestrate sheet steps back from step 3, and an unmounted field's discarded draft is not invalid — a sheet that kept the flag would stay locked.
 * The effect is keyed on validity alone, not on the callback: both sheets pass an inline arrow around a state setter, a new identity every render, so keying on
 * it would re-report on every keystroke. That is safe only because the arrow does nothing but call a stable setter, and `reportValid` adds only a ref — a caller
 * whose callback closes over changing state would have it read stale here.
 */
function LimitField({
  label,
  value,
  min,
  max,
  parse,
  optional = false,
  disabled,
  onCommit,
  onValidChange
}: {
  label: string;
  /** `null` is the optional field's empty; a required one never holds it. */
  value: number | null;
  min: number;
  max: number;
  parse: (text: string) => number | null;
  optional?: boolean;
  disabled?: boolean;
  onCommit: (n: number | null) => void;
  onValidChange: (valid: boolean) => void;
}) {
  const [draft, setDraft] = useState(String(value ?? ''));
  const [shown, setShown] = useState({ value, disabled });
  if (shown.value !== value || shown.disabled !== disabled) {
    setShown({ value, disabled });
    setDraft(String(value ?? ''));
  }
  const parsed = parse(draft);
  const valid = parsed !== null || (optional && draft.trim() === '');
  useEffect(() => {
    onValidChange(valid);
    return () => onValidChange(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on validity alone; see the doc comment
  }, [valid]);
  const commit = () => {
    if (!disabled && valid && parsed !== value) onCommit(parsed);
  };
  return (
    <input
      className="set-text reviewer-limit"
      {...(optional ? { type: 'text', placeholder: 'No limit' } : { type: 'number', min, max, step: 1 })}
      inputMode="numeric"
      aria-label={label}
      aria-invalid={valid ? undefined : true}
      title={valid ? undefined : `a whole number from ${min} to ${max}${optional ? ', or empty for no limit' : ''}`}
      value={draft}
      disabled={disabled}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
      }}
    />
  );
}
