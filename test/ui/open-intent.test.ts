import { wantsPage, wantsPageAux } from '../../client/src/lib/open-intent';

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
