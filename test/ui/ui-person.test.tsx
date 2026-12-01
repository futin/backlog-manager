/**
 * @jest-environment jsdom
 */
import { render } from '@testing-library/react';
import '@testing-library/jest-dom';

import { InitialsDisc, PersonMark } from '../../client/src/components/ui/PersonMark';

describe('PersonMark', () => {
  it('draws the initials on a disc and the name beside it', () => {
    const { container } = render(<PersonMark name="Dana Novak" />);
    const who = container.firstElementChild as HTMLElement;
    expect(who).toHaveClass('ui-person');
    const disc = who.querySelector('.ui-person-av') as HTMLElement;
    expect(disc).toHaveTextContent('DN');
    expect(disc).toHaveAttribute('aria-hidden', 'true');
    expect(disc).not.toHaveClass('none');
    expect(who.querySelector('.ui-person-name')).toHaveTextContent('Dana Novak');
  });

  it('draws the empty dashed disc and `unassigned` for nobody, so a row keeps its shape', () => {
    const { container } = render(<PersonMark name={null} />);
    const disc = container.querySelector('.ui-person-av') as HTMLElement;
    expect(disc).toHaveClass('none');
    expect(disc).toBeEmptyDOMElement();
    expect(container.querySelector('.ui-person-name')).toHaveTextContent('unassigned');
  });

  it('draws the disc alone, the name as its title, when `compact`', () => {
    const { container } = render(<PersonMark name="Dana Novak" compact />);
    expect(container.querySelector('.ui-person-name')).toBeNull();
    expect(container.firstElementChild).toHaveAttribute('title', 'Dana Novak');
  });
});

/** #658: the bare disc Detail, the List, Mentions and the children tree drew by hand as `.jira-card-av` — one home beside the mark that composes it. */
describe('InitialsDisc', () => {
  it('draws the initials on the shared disc, hidden from assistive tech', () => {
    const { container } = render(<InitialsDisc name="Ada Lovelace" />);
    const disc = container.firstElementChild as HTMLElement;
    expect(disc).toHaveClass('ui-person-av');
    expect(disc).not.toHaveClass('none');
    expect(disc).toHaveTextContent('AL');
    expect(disc).toHaveAttribute('aria-hidden', 'true');
  });

  it('draws the empty dashed disc for nobody', () => {
    const { container } = render(<InitialsDisc name={null} />);
    const disc = container.firstElementChild as HTMLElement;
    expect(disc).toHaveClass('ui-person-av', 'none');
    expect(disc).toBeEmptyDOMElement();
  });

  it('draws 22 px by default and the 28 px size a comment thread leads with on `size={28}`', () => {
    const { container, rerender } = render(<InitialsDisc name="Ada Lovelace" />);
    expect(container.firstElementChild).not.toHaveClass('ui-person-av-28');
    rerender(<InitialsDisc name="Ada Lovelace" size={28} />);
    expect(container.firstElementChild).toHaveClass('ui-person-av', 'ui-person-av-28');
  });
});
