import { pageClickProps, wantsPage, wantsPageAux } from '../../client/src/lib/open-intent';

/**
 * #644: the two halves of the open-intent rule. `wantsPage` is the CLICK rule (a held Cmd or Ctrl, or the middle button); `wantsPageAux` is the AUXCLICK
 * rule, the middle button alone — `auxclick` fires for the right button too, so a modifier read there turns a Ctrl-right-click into "open the page".
 */
describe('wantsPageAux', () => {
  const ev = (over: Partial<{ metaKey: boolean; ctrlKey: boolean; button: number }>) => ({ metaKey: false, ctrlKey: false, button: 0, ...over });

  it('is true for the middle button', () => {
    expect(wantsPageAux(ev({ button: 1 }))).toBe(true);
  });

  it.each([
    ['right + Cmd', ev({ button: 2, metaKey: true })],
    ['right + Ctrl', ev({ button: 2, ctrlKey: true })],
    ['primary', ev({ button: 0 })],
    ['right', ev({ button: 2 })]
  ])('is false for %s', (_n, e) => {
    expect(wantsPageAux(e)).toBe(false);
  });

  it('leaves the click rule as it was', () => {
    expect(wantsPage(ev({ metaKey: true }))).toBe(true);
    expect(wantsPage(ev({ ctrlKey: true }))).toBe(true);
    expect(wantsPage(ev({ button: 1 }))).toBe(true);
    expect(wantsPage(ev({}))).toBe(false);
  });
});

/** #936: the trio every ticket-opening element spreads, so a surface cannot have the click and miss the middle-click. */
describe('pageClickProps', () => {
  const ev = (over: Partial<{ metaKey: boolean; ctrlKey: boolean; button: number }> = {}) => ({ metaKey: false, ctrlKey: false, button: 0, ...over });
  let onOpen: jest.Mock;
  let onOpenPage: jest.Mock;
  beforeEach(() => {
    onOpen = jest.fn();
    onOpenPage = jest.fn();
  });

  it('a plain click opens, a Cmd- or Ctrl-click opens the page, each exactly one of the two', () => {
    const props = pageClickProps(onOpen, onOpenPage);
    props.onClick(ev());
    expect([onOpen.mock.calls.length, onOpenPage.mock.calls.length]).toEqual([1, 0]);
    props.onClick(ev({ metaKey: true }));
    props.onClick(ev({ ctrlKey: true }));
    expect([onOpen.mock.calls.length, onOpenPage.mock.calls.length]).toEqual([1, 2]);
  });

  it('a middle-click opens the page; a right click, with or without Ctrl, opens neither', () => {
    const props = pageClickProps(onOpen, onOpenPage);
    props.onAuxClick(ev({ button: 2 }));
    props.onAuxClick(ev({ button: 2, ctrlKey: true }));
    expect(onOpenPage).not.toHaveBeenCalled();
    props.onAuxClick(ev({ button: 1 }));
    expect(onOpenPage).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('names the modifier in its title', () => {
    expect(pageClickProps(onOpen, onOpenPage).title).toMatch(/^(⌘|Ctrl)-click: full page$/);
  });

  it('with no page to open every click opens, a middle-click does nothing, and there is no title', () => {
    const props = pageClickProps(onOpen, undefined);
    props.onClick(ev({ metaKey: true }));
    props.onAuxClick(ev({ button: 1 }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(props.title).toBeUndefined();
  });
});
