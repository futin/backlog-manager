/**
 * @jest-environment jsdom
 */
import { render } from '@testing-library/react';
import '@testing-library/jest-dom';

import { IssueTypeTile } from '../../client/src/components/ui/IssueTypeTile';

describe('IssueTypeTile', () => {
  it('draws the type glyph on a tile toned by the type, with the type name as its title', () => {
    const { container } = render(<IssueTypeTile type={{ name: 'Bug', level: 0, subtask: false }} />);
    const tile = container.firstElementChild as HTMLElement;
    expect(tile).toHaveClass('ui-issue-type');
    expect(tile).toHaveAttribute('data-tone', 'bug');
    expect(tile).toHaveAttribute('title', 'Bug');
    expect(tile.querySelector('svg.ui-type-icon')).not.toBeNull();
  });

  it('tones a story green-family and anything else neutral', () => {
    const { container, rerender } = render(<IssueTypeTile type={{ name: 'Story', level: 0, subtask: false }} />);
    expect(container.firstElementChild).toHaveAttribute('data-tone', 'story');
    rerender(<IssueTypeTile type={{ name: 'Epic', level: 1, subtask: false }} />);
    expect(container.firstElementChild).toHaveAttribute('data-tone', 'neutral');
    expect(container.firstElementChild).toHaveAttribute('title', 'Epic');
  });

  it('is hidden from assistive tech with `hidden`, keeping the hover title, and announced by default (#658)', () => {
    const { container, rerender } = render(<IssueTypeTile type={{ name: 'Task', level: 0, subtask: false }} />);
    expect(container.firstElementChild).not.toHaveAttribute('aria-hidden');
    rerender(<IssueTypeTile type={{ name: 'Task', level: 0, subtask: false }} hidden />);
    expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true');
    expect(container.firstElementChild).toHaveAttribute('title', 'Task');
  });

  it('draws nothing for a type Jira did not send', () => {
    const { container } = render(<IssueTypeTile type={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});
