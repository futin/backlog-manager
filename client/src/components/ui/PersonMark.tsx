import { initialsOf } from '../../lib/jira';

/**
 * PersonMark — an assignee as a 22 px initials disc and the name (.claude/DESIGN.md §8.9.1), drawn by the card's foot and by an on-board lane header.
 *
 * Initials only, never Jira's `avatarUrls`: an `<img>` would be a request to Atlassian from every reader's browser, with their cookies. Nobody draws the empty
 * dashed disc and `unassigned`, so a row does not shift by a disc's width between one issue and the next. `compact` drops the name and puts it in the
 * `title` — the lane header is one line and its title needs the width more than a second copy of who holds it.
 */
export function PersonMark({ name, compact = false }: { name: string | null; compact?: boolean }) {
  const word = name ?? 'unassigned';
  return (
    <span className="ui-person" title={compact ? word : undefined}>
      <InitialsDisc name={name} />
      {!compact && <span className="ui-person-name">{word}</span>}
    </span>
  );
}

/**
 * InitialsDisc — the disc alone, for a site whose name already sits in markup of its own: a mention's author line, the List's assignee cell (which keeps its
 * own truncation wrapper), the children tree, a comment's head. Until #658 those drew a page-local `.jira-card-av` copy of this exact look; one disc now, so
 * the tint, size and the dashed nobody-disc cannot drift between the card and the rest of the Jira section. Always `aria-hidden`: initials are a picture of a
 * name that is spelled out beside them.
 *
 * `size={28}` is the mention thread's comment disc, the lead mark of a 28 px grid column (a thread reads by who spoke). It is a modifier here rather than a
 * page rule sizing `.ui-person-av` from outside, because a page selector may lay a primitive out but never name its family (design guard 7).
 */
export function InitialsDisc({ name, size = 22 }: { name: string | null; size?: 22 | 28 }) {
  const className = ['ui-person-av', size === 28 ? 'ui-person-av-28' : null, name === null ? 'none' : null].filter(Boolean).join(' ');
  return (
    <span className={className} aria-hidden="true">
      {name === null ? '' : initialsOf(name)}
    </span>
  );
}
