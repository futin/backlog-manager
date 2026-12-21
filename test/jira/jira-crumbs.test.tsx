/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

import { JiraCrumbs } from '../../client/src/components/jira/JiraCrumbs';
import type { JiraIssue, JiraParentRef } from '../../shared/types';
import { daysAgoStamp } from '../helpers/dates';

/*
  JiraCrumbs (Jira breadcrumbs spec, DESIGN.md §8.9.2): the one crumb line the Jira modal and the ticket page both draw — project tile and key, the parent
  when there is one, the issue. These cases pin the order, the parent button's busy marks (Review Focus 3) and the off-board stub (Review Focus 4).
*/

const PARENT: JiraParentRef = { key: 'PAY-120', summary: 'Refund flows', type: { name: 'Epic', level: 1, subtask: false }, status: null };

function issue(over: Partial<JiraIssue> = {}): JiraIssue {
  return {
    key: 'PAY-131',
    id: '1',
    url: 'https://example.atlassian.net/browse/PAY-131',
    summary: 'Refund the thing',
    project: { key: 'PAY', name: 'Payments' },
    type: { name: 'Story', level: 0, subtask: false },
    status: { name: 'To Do', category: 'new' },
    priority: null,
    assignee: null,
    reporter: null,
    parent: PARENT,
    subtasks: 0,
    labels: [],
    sprint: null,
    created: daysAgoStamp(3),
    updated: daysAgoStamp(1),
    resolved: null,
    ...over,
  } as JiraIssue;
}

function draw(over: Partial<JiraIssue> = {}, busy = false, children?: React.ReactNode) {
  const walk = { open: jest.fn(), busy };
  render(
    <JiraCrumbs issue={issue(over)} label="Issue path" className="x-frame" walk={walk}>
      {children}
    </JiraCrumbs>,
  );
  return { walk, nav: screen.getByRole('navigation', { name: 'Issue path' }) };
}

const text = (el: Element) => (el.textContent ?? '').replace(/\s+/g, '');

describe('JiraCrumbs', () => {
  it('names the nav by its label and carries the frame class', () => {
    const { nav } = draw();
    expect(nav).toHaveClass('jira-crumbs');
    expect(nav).toHaveClass('x-frame');
  });

  it('reads project / parent / issue in order', () => {
    const { nav } = draw();
    expect(text(nav)).toBe('PPAY/PAY-120/PAY-131');
    const tiles = nav.querySelectorAll('.ui-issue-type');
    expect(tiles).toHaveLength(3);
    expect(tiles[0]).toHaveAttribute('data-kind', 'project');
    expect(tiles[0]).not.toHaveAttribute('data-tone');
    expect(tiles[0]).toHaveAttribute('title', 'Payments');
    expect(tiles[0]).toHaveAttribute('aria-hidden', 'true');
    expect(tiles[0]).toHaveTextContent('P');
    expect(tiles[1]).toHaveAttribute('title', 'Epic');
    expect(tiles[2]).toHaveAttribute('title', 'Story');
  });

  it('the parent key is a button titled by the summary', () => {
    const { nav, walk } = draw();
    const button = screen.getByRole('button', { name: 'PAY-120' });
    expect(button).toHaveAttribute('title', 'Refund flows');
    expect(button).toHaveClass('jira-detail-parent');
    expect(nav.querySelectorAll('button')).toHaveLength(1);
    fireEvent.click(button);
    expect(walk.open).toHaveBeenCalledTimes(1);
  });

  it('busy marks the button', () => {
    draw({}, true);
    const busy = screen.getByRole('button', { name: 'PAY-120' });
    expect(busy).toHaveAttribute('aria-busy', 'true');
    expect(busy).toHaveAttribute('aria-disabled', 'true');
  });

  it('idle leaves the button unmarked', () => {
    draw({}, false);
    const idle = screen.getByRole('button', { name: 'PAY-120' });
    expect(idle).not.toHaveAttribute('aria-busy');
    expect(idle).not.toHaveAttribute('aria-disabled');
  });

  it('no parent: no button and one separator', () => {
    const { nav } = draw({ parent: null });
    expect(screen.queryByRole('button')).toBeNull();
    expect(text(nav)).toBe('PPAY/PAY-131');
    const hidden = Array.from(nav.querySelectorAll('[aria-hidden="true"]')).filter((el) => el.textContent === '/');
    expect(hidden).toHaveLength(1);
  });

  it('stub parent: no tile, no title', () => {
    const { nav } = draw({ parent: { key: 'PAY-120', summary: '', type: null, status: null } });
    expect(nav.querySelectorAll('.ui-issue-type')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'PAY-120' })).not.toHaveAttribute('title');
  });

  it('empty project name sets no title', () => {
    const { nav } = draw({ project: { key: 'PAY', name: '' } });
    expect(nav.querySelector('.ui-issue-type[data-kind="project"]')).not.toHaveAttribute('title');
    expect(screen.getByText('PAY')).not.toHaveAttribute('title');
  });

  it('children draw last, inside the nav', () => {
    const { nav } = draw({}, false, <span>· Sprint 42</span>);
    expect(nav.lastElementChild).toHaveTextContent('· Sprint 42');
  });

  it('separators are hidden from assistive tech', () => {
    const { nav } = draw();
    const seps = Array.from(nav.querySelectorAll('*')).filter((el) => el.children.length === 0 && el.textContent === '/');
    expect(seps.length).toBe(2);
    for (const s of seps) expect(s).toHaveAttribute('aria-hidden', 'true');
  });
});
