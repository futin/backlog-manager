import type { JSX } from 'react';

import { useAction } from '../../hooks/useAction';
import { useSettings } from '../../hooks/useSettings';
import { sessionUrl } from '../../lib/agents';
import { parkedAside, parkedHead, parkedPill, parkedPr, parkedText } from '../../lib/resolve-parked';
import type { ResolveParkedItem, ResolveParkedRequest, ResolveParkedRun } from '../../../../shared/types';
import { Chip } from '../ui/Chip';
import { Pill } from '../ui/Pill';

/**
 * The run detail's parked block (.claude/DESIGN.md §8.4.1, body item 5): what an ended run left parked, why, what a session would do with each, and the one
 * button that starts it for all of them.
 *
 * It decides nothing. Whether a run has a block is `parkedFor`'s answer, every word is `lib/resolve-parked.ts`'s, and whether a press may go out is the
 * dispatch gate the sheet already holds for `RunControls`, drawn the same way: no button while the dashboard can start nothing for anyone, and an
 * `aria-disabled` one with the reason as its title for a project it does not list. The item list stays in both cases, being worth reading without a button.
 *
 * With a session up the button is a link to it, gate or no gate: opening a session starts nothing. `Starting…` covers the press itself and the time the
 * server knows of a start but not yet of its session.
 */
export function ResolveParkedBlock({
  run,
  gate,
  onResolve
}: {
  run: ResolveParkedRun;
  gate: { canResume: boolean; blockedReason: string | null };
  /** `useResolveParked`'s: settles once the page has been read again, which is what keeps `Starting…` up until there is a session to open. */
  onResolve: (req: ResolveParkedRequest) => Promise<void>;
}): JSX.Element {
  const { settings } = useSettings();
  const { busy, error, run: act } = useAction();
  const { title, sub } = parkedHead(run);

  const control = (): JSX.Element | null => {
    const sessionId = run.live?.sessionId ?? null;
    if (sessionId !== null) {
      return (
        <Chip as="a" variant="ink" href={sessionUrl(settings.linkBase, sessionId)}>
          Open session
        </Chip>
      );
    }
    if (busy || run.live !== null) {
      return (
        <Chip variant="ink" disabled>
          Starting…
        </Chip>
      );
    }
    if (!gate.canResume) return null;
    const blocked = gate.blockedReason;
    return (
      <Chip
        variant="ink"
        aria-disabled={blocked !== null || undefined}
        title={blocked ?? undefined}
        onClick={() => {
          if (blocked === null) act(() => onResolve({ project: run.project, runId: run.runId }));
        }}
      >
        Resolve parked
      </Chip>
    );
  };

  return (
    <section className="parked-block" aria-label={title} data-testid="resolve-parked">
      <div className="parked-head">
        <div className="parked-head-text">
          <div className="parked-title">{title}</div>
          {/* A status region: "3 questions are waiting for you" arrives by a poll, while the reader may be anywhere on the page. */}
          <div className="parked-sub" role="status">
            {sub}
          </div>
        </div>
        {control()}
      </div>
      {error !== null && (
        <p className="parked-error" role="alert">
          {error}
        </p>
      )}
      <ul className="parked-rows">
        {run.items.map((item) => (
          <ParkedRow key={item.id} item={item} />
        ))}
      </ul>
    </section>
  );
}

function ParkedRow({ item }: { item: ResolveParkedItem }): JSX.Element {
  const pill = parkedPill(item);
  const pr = parkedPr(item);
  const text = parkedText(item);
  return (
    <li className="parked-row" data-testid={`resolve-parked-${item.id}`}>
      <span className="parked-row-id">{item.id}</span>
      <div className="parked-row-main">
        <div className="parked-row-title">{item.title}</div>
        {/* A session's own words, up to a few thousand characters: clamped in the stylesheet and whole in the title. */}
        {text !== null && (
          <div className="parked-row-reason" title={text}>
            {text}
          </div>
        )}
      </div>
      <div className="parked-row-end">
        {pill === null ? parkedAside(item) : <Pill tone={pill.tone}>{pill.text}</Pill>}
        {pr !== null && (
          <a className="sheet-link" href={pr.url} target="_blank" rel="noopener noreferrer">
            #{pr.number}
          </a>
        )}
      </div>
    </li>
  );
}
