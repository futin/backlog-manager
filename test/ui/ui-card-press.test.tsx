/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';

import { Contained, stopCardPress } from '../../client/src/components/ui/CardPress';

/**
 * #658: "keep a press off the enclosing card" — once re-typed at six sites. A card (or lane header, or list row) opens something on click, middle-click and
 * Enter/Space, so a control inside it stops exactly those: click, auxclick, and keydown for Enter and Space ONLY. Every other key must still bubble — stopping
 * all keys once broke Escape, since React 18 delegates at the root — and nothing is ever preventDefault-ed, so the control's own default (a link's
 * navigation, a button's activation) still happens.
 */
describe.each<[string, () => ReactElement]>([
  ['Contained', () => <Contained><button type="button">inner</button></Contained>],
  ['stopCardPress spread', () => <button type="button" {...stopCardPress}>inner</button>]
])('%s', (_name, inner) => {
  const setup = () => {
    const onClick = jest.fn();
    const onAuxClick = jest.fn();
    const onKeyDown = jest.fn();
    render(
      <div role="presentation" onClick={onClick} onAuxClick={onAuxClick} onKeyDown={onKeyDown}>
        {inner()}
      </div>
    );
    return { onClick, onAuxClick, onKeyDown, button: screen.getByRole('button', { name: 'inner' }) };
  };

  it('keeps click, auxclick and Enter/Space keydown off the parent, preventing no default', () => {
    const { onClick, onAuxClick, onKeyDown, button } = setup();
    expect(fireEvent.click(button)).toBe(true);
    expect(fireEvent(button, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))).toBe(true);
    expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(button, { key: ' ' })).toBe(true);
    expect(onClick).not.toHaveBeenCalled();
    expect(onAuxClick).not.toHaveBeenCalled();
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it('lets every other key reach the parent', () => {
    const { onKeyDown, button } = setup();
    expect(fireEvent.keyDown(button, { key: 'Escape' })).toBe(true);
    expect(fireEvent.keyDown(button, { key: 'a' })).toBe(true);
    expect(onKeyDown.mock.calls.map(([e]) => e.key)).toEqual(['Escape', 'a']);
  });
});
