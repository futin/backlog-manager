import type { GroomDraft } from '../../../hooks/useGroomDraft';
import type { PermissionMode } from '../../../../../shared/types';
import { RunOn } from '../../ui/RunOn';
import { Select } from '../../ui/Select';
import { Switch } from '../../ui/Switch';

/**
 * GroomModesStep — the Groom side's step 2, `modes` (.claude/DESIGN.md §8.7 Overlays): what a single groom launch offers and nothing more. No finish picker (a
 * group always leaves its plans in place), no desktop launch and no prompt, which the server composes from the ids alone.
 */
export function GroomModesStep({ draft }: { draft: GroomDraft }) {
  const { runOn, allowedModes, mode, setMode, remoteControl, setRemoteControl, error, refused } = draft;
  return (
    <div className="orchestrate-step-body" data-testid="groom-step-modes">
      {runOn.offers !== null && <RunOn offers={runOn.offers} value={runOn.machine} onChange={runOn.pick} />}
      {runOn.note !== null && <div className="sheet-note">{runOn.note}</div>}
      <div className="sheet-row">
        <label className="sheet-field">
          <span className="set-name">Permission mode</span>
          <Select<PermissionMode> label="Permission mode" value={mode} onChange={setMode} options={allowedModes.map((m) => ({ value: m, label: m }))} />
        </label>
        <label className="sheet-field">
          <span className="set-name">Model</span>
          <Select label="Model" value={runOn.model} onChange={runOn.setModel} options={runOn.modelOptions} />
        </label>
        <label className="sheet-field">
          <span className="set-name">Effort</span>
          <Select label="Effort" value={runOn.effort} onChange={runOn.setEffort} options={runOn.effortOptions} />
        </label>
      </div>
      <div className="sheet-check">
        <Switch checked={remoteControl} onChange={setRemoteControl} label="remote control" />
        <span>remote control — the Claude phone app can see and drive it</span>
      </div>
      {error !== null && <div className="sheet-error">{error}</div>}
      {refused.length > 0 && (
        <ul className="groom-refused" aria-label="refused items">
          {refused.map(({ id, reason }) => (
            <li key={id}>
              {id} — {reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
