import { priorityTone } from '../../lib/jira';
import { Glyph } from './Glyphs';

/**
 * PriorityPill — a Jira priority as an 18 px pill (.claude/DESIGN.md §8.9.1, Card mock, spec §4.2), drawn by the card's head, an on-board lane header, the
 * List's Priority column and Detail's facts.
 *
 * Jira's five names fold to three tones through `priorityTone`, each with its arrow glyph; a custom name like `P1` is the quiet pill with no glyph, because
 * an arrow would claim a weight the name does not say. A null or empty priority draws nothing — the row keeps its other parts and no `none` pill stands in —
 * unless the caller gives a `fallback`: a table column whose cell must never be blank (the List's `Not prioritised`) gets those words in the grey pill, with no
 * glyph. An empty name counts as none here, for every caller, because Jira sends both (#936: the List's own copy drew an empty pill for `''`).
 */
export function PriorityPill({ priority, fallback }: { priority: string | null; fallback?: string }) {
  const tone = priorityTone(priority === '' ? null : priority);
  if (priority === null || tone === null) {
    return fallback === undefined ? null : (
      <span className="ui-prio" data-tone="low" title="priority none">
        {fallback}
      </span>
    );
  }
  return (
    <span className="ui-prio" data-tone={tone} title={`priority ${priority}`}>
      {tone !== 'other' && <Glyph name={tone === 'high' ? 'up' : tone === 'med' ? 'equals' : 'down'} size={10} />}
      {priority}
    </span>
  );
}
