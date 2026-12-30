import { useId } from 'react';

import type { GroomDraft } from '../../../hooks/useGroomDraft';

/**
 * GroomItemsStep — the Groom side's step 1, `items` (.claude/DESIGN.md §8.7 Overlays): a box per section, the count, then one row per item whose next step is a
 * groom. Presentational over the `GroomDraft` it is handed; the rules are `lib/groom-draft.ts`'s.
 *
 * The boxes and the count are pinned to the top of the sheet's scrolling body (`.groom-pinned`): a project can list dozens of items, and "11 of 28 selected" is
 * the one number a person needs in view while they tick.
 */
export function GroomItemsStep({ draft, starting }: { draft: GroomDraft; starting: boolean }) {
  const { rows, sections, ids, eligible, warning, toggle, toggleAll } = draft;
  const noteIds = useId();
  // The run check blocks every item of the project for these minutes, so the list would be nothing but disabled rows under one sentence.
  if (starting) {
    return (
      <div className="orchestrate-step-body" data-testid="groom-step-items">
        <div className="drawer-empty">An orchestrator run is starting, and until it has, every item of this project is held. The list comes back by itself.</div>
      </div>
    );
  }
  return (
    <div className="orchestrate-step-body" data-testid="groom-step-items">
      <div className="sheet-note">
        One session grooms the ticked items in order. It leaves an item it cannot settle without you, and you answer those together at the end.
      </div>
      {rows.length === 0 ? (
        <div className="drawer-empty">nothing on this project’s board is waiting for a groom</div>
      ) : (
        <>
          <div className="groom-pinned">
            <div className="groom-sections" role="group" aria-label="sections">
              {sections.map(({ section, label, total, ticked, disabled }) => (
                <label key={section} className={disabled ? 'groom-section off' : 'groom-section'}>
                  <input type="checkbox" className="orchestrate-select" checked={ticked} disabled={disabled} onChange={() => toggleAll(section)} />
                  {label} <span className="groom-section-count">{total}</span>
                </label>
              ))}
            </div>
            <span className="sheet-note" role="status">
              {ids.length} of {eligible} selected · 1 session
            </span>
          </div>
          {warning !== null && <div className="groom-warning">{warning}</div>}
          <div className="run-drawer-queue groom-queue" data-testid="groom-queue">
            {rows.map(({ item: { id, path, title }, block }, index) => {
              const noteId = `${noteIds}-${index}`;
              return (
                <div key={path} className="run-drawer-item">
                  <div className="run-drawer-item-head">
                    <input
                      type="checkbox"
                      className="orchestrate-select"
                      aria-label={`select ${id}`}
                      checked={ids.includes(id)}
                      disabled={block !== null}
                      aria-describedby={block === null ? undefined : noteId}
                      onChange={() => toggle(id)}
                    />
                    <span className="run-drawer-item-id">{id}</span>
                    <span className="run-drawer-item-title">
                      {title}
                      {block !== null && (
                        <span id={noteId} className="orchestrate-held-note">
                          {block}
                        </span>
                      )}
                    </span>
                    <span className="orchestrate-preview-action groom">groom</span>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
