import { Chip } from '../ui/Chip';
import { Pill } from '../ui/Pill';
import { pillOf } from '../../lib/pr-merge';
import type { PrMergePayload } from '../../../../shared/types';

/**
 * The band's `Merge log` chip (`.claude/DESIGN.md` §8.11), left of Refresh. Nothing is drawn before a status answer, while the switch is off, or while the
 * settings file cannot be read: the page is then the one without a merge job. The span is the page's own hook for the phone, where this chip and Refresh take
 * the line above the layout switch.
 */
export function MergeLogButton({ payload, now, onOpen }: { payload: PrMergePayload | null; now: number; onOpen: () => void }) {
  if (payload === null || !payload.config.enabled || payload.config.source === 'unreadable') return null;
  const pill = pillOf({ scheduled: payload.scheduled, unseen: payload.unseen, now });
  return (
    <span className="prs-log">
      <Chip size={28} data-testid="pr-merge-log" onClick={onOpen}>
        Merge log
        {pill !== null && <Pill tone={pill.tone}>{pill.text}</Pill>}
      </Chip>
    </span>
  );
}
