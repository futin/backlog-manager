import type { ReactNode } from 'react';

import type { JiraIssue } from '../../../../shared/types';
import { IssueTypeTile, ProjectTile } from '../ui/IssueTypeTile';

/**
 * JiraCrumbs — the Jira-style path to one issue: `[P] PAY / [type] PAY-120 / [type] PAY-131` (.claude/DESIGN.md §8.9.2, Jira breadcrumbs spec).
 *
 * The modal's head and the ticket page's top bar both draw it, so the order, the parent button's busy marks and the off-board stub's rules live here once.
 * It owns its look (`.jira-crumbs`) rather than taking it from the frame's class: the page's `.jira-page-crumbs` is `--ink3` with baseline alignment and still
 * dresses the pre-issue frame (`styles.css`), so a frame's `className` adds placement only — never colour, alignment or weight.
 *
 * The project is plain text, not a link: the browser never builds a Jira URL. The parent is a button because stepping to it pushes onto the walk and there is no
 * URL to follow; `walk.busy` marks it `aria-busy` and `aria-disabled` while the parent read is out, so a second click is visibly inert. An off-board parent's
 * stub (`type: null`, `summary: ''`) draws no tile and no `title` — a guessed glyph or an empty tooltip would state a fact nobody has. `children` draw last, inside
 * the nav, for whatever a frame appends to the path (the modal's sprint, say).
 */
export function JiraCrumbs({
  issue,
  label,
  className,
  walk,
  children,
}: {
  issue: JiraIssue;
  label: string;
  className?: string;
  walk: { open: () => void; busy: boolean };
  children?: ReactNode;
}) {
  const { project, parent } = issue;
  return (
    <nav aria-label={label} className={className ? `jira-crumbs ${className}` : 'jira-crumbs'}>
      <ProjectTile project={project} />
      <span className="jira-crumbs-project" title={project.name !== '' ? project.name : undefined}>
        {project.key}
      </span>
      <span className="jira-crumbs-sep" aria-hidden="true">
        /
      </span>
      {parent !== null && (
        <>
          <IssueTypeTile type={parent.type} />
          <button
            type="button"
            className="jira-detail-parent"
            title={parent.summary !== '' ? parent.summary : undefined}
            aria-busy={walk.busy ? 'true' : undefined}
            aria-disabled={walk.busy ? 'true' : undefined}
            onClick={walk.open}
          >
            {parent.key}
          </button>
          <span className="jira-crumbs-sep" aria-hidden="true">
            /
          </span>
        </>
      )}
      <IssueTypeTile type={issue.type} />
      <span className="jira-crumbs-key">{issue.key}</span>
      {children}
    </nav>
  );
}
