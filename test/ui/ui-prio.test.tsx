/**
 * @jest-environment jsdom
 */
import { render } from '@testing-library/react';
import '@testing-library/jest-dom';

import { PriorityPill } from '../../client/src/components/ui/PriorityPill';
import { glyphSvg } from '../helpers/glyph-svg';

describe('PriorityPill', () => {
  it('draws the priority name toned by its weight, a glyph for Jira’s own names, and `priority <name>` as its title', () => {
    const { container } = render(<PriorityPill priority="High" />);
    const pill = container.firstElementChild as HTMLElement;
    expect(pill).toHaveClass('ui-prio');
    expect(pill).toHaveAttribute('data-tone', 'high');
    expect(pill).toHaveAttribute('title', 'priority High');
    expect(pill).toHaveTextContent('High');
    expect(pill.querySelector('svg')?.outerHTML).toBe(glyphSvg('up', 10));
  });

  // Compared by markup: "some svg" stayed green with the arrows swapped (#936).
  it.each([
    ['Highest', 'up'],
    ['High', 'up'],
    ['Medium', 'equals'],
    ['Low', 'down'],
    ['Lowest', 'down']
  ] as const)('draws %s with the `%s` glyph', (priority, glyph) => {
    const { container } = render(<PriorityPill priority={priority} />);
    expect(container.querySelector('svg')?.outerHTML).toBe(glyphSvg(glyph, 10));
  });

  it('draws a custom name as the quiet pill with no glyph', () => {
    const { container } = render(<PriorityPill priority="P1" />);
    const pill = container.firstElementChild as HTMLElement;
    expect(pill).toHaveAttribute('data-tone', 'other');
    expect(pill).toHaveTextContent('P1');
    expect(pill.querySelector('svg')).toBeNull();
  });

  it('draws nothing for a null or empty priority', () => {
    expect(render(<PriorityPill priority={null} />).container).toBeEmptyDOMElement();
    expect(render(<PriorityPill priority="" />).container).toBeEmptyDOMElement();
  });

  // The List's column has a cell to fill either way, so it hands in the words for "none"; Jira sends an empty name as well as null (#936).
  it.each([null, ''])('draws the fallback as the quiet low pill with no glyph for %p', (priority) => {
    const { container } = render(<PriorityPill priority={priority} fallback="Not prioritised" />);
    const pill = container.firstElementChild as HTMLElement;
    expect(pill).toHaveTextContent('Not prioritised');
    expect(pill).toHaveAttribute('data-tone', 'low');
    expect(pill).toHaveAttribute('title', 'priority none');
    expect(pill.querySelector('svg')).toBeNull();
  });

  it('ignores the fallback while there is a priority', () => {
    const { container } = render(<PriorityPill priority="Medium" fallback="Not prioritised" />);
    expect(container.firstElementChild).toHaveTextContent('Medium');
  });
});
