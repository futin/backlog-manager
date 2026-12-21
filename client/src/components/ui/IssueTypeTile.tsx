import { typeTone } from '../../lib/jira';
import type { JiraIssueType } from '../../../../shared/types';
import { JiraTypeIcon } from './JiraTypeIcon';

/**
 * IssueTypeTile — a Jira issue's type as an 18 px tinted tile round its glyph (.claude/DESIGN.md §8.9.1, Card mock, parent-lanes spec §3.2).
 *
 * The card's head and a lane header both lead with it, which is why it lives here: the header is the issue's card laid out as a row, and a tile that drew
 * differently in the two would read as two kinds of thing. Bug and story are tinted marks (`typeTone`); every other type is the neutral tile. The type's
 * name is the tile's `title` rather than a word on the row: the key and the title need the width, and the type is the reading a person hovers for.
 *
 * `null` draws nothing — an off-board parent's stub carries a type only when Jira sent one, and a tile with a guessed glyph would state a fact nobody has.
 *
 * `hidden` takes the tile out of the accessibility tree and keeps the hover `title`. Detail, the List, Mentions and the ticket body each drew their own
 * `.jira-card-type` copy until #658, and where that copy sat beside a row whose accessible name already says the type (a list row's label, a mention card's
 * heading) it was `aria-hidden` so a screen reader does not read the type twice; the flag keeps that per site rather than guessing it here.
 */
export function IssueTypeTile({ type, hidden = false }: { type: JiraIssueType | null; hidden?: boolean }) {
  if (type === null) return null;
  return (
    <span className="ui-issue-type" data-tone={typeTone(type)} title={type.name} aria-hidden={hidden ? 'true' : undefined}>
      <JiraTypeIcon type={type} />
    </span>
  );
}

/**
 * ProjectTile — a Jira project as the same 18 px neutral tile, its key's first letter in place of a type glyph (.claude/DESIGN.md §8.9.1, §8.9.2).
 *
 * It lives beside `IssueTypeTile` and wears the same `.ui-issue-type` class, so the tile look has one home and design guard 7's family list needs no new entry;
 * `data-kind="project"` is only the letter's own size and weight. The browser never talks to Jira, so there is no project avatar image to draw: the letter is
 * the whole mark. No `data-tone` — a project has no bug/story tint. The project's name is the hover `title` when there is one (a board that knows a project
 * only by key carries the key as its name, so a non-empty name is the only case worth a tooltip). An empty key draws nothing rather than an empty box.
 * Always `aria-hidden`: the key text beside the tile already names the project.
 */
export function ProjectTile({ project }: { project: { key: string; name: string } }) {
  if (project.key === '') return null;
  return (
    <span className="ui-issue-type" data-kind="project" title={project.name !== '' ? project.name : undefined} aria-hidden="true">
      {project.key.charAt(0)}
    </span>
  );
}
