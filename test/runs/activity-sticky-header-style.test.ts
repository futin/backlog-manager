import { readStyles, ruleBlocks } from '../helpers/css-rule';

/**
 * Runs › Ticks and Runs › Watchdog: the Activity table's header sticks (ui-verify D1, 2026-12-17). It never did after task-38 put the table inside `Ledger`:
 * `.ui-ledger`'s `overflow-x: auto` computes `overflow-y` to `auto` too, so the ledger is the `th`'s sticky scrollport, and a ledger sized to its rows never
 * scrolls vertically — the header rode away with the rows while the sheet around it scrolled.
 *
 * The fix is all layout, which jsdom does not perform: the sheet is a flex column, and the ledger carries a definite `min-height` so it can shrink to the
 * height under the sheet head and scroll both ways itself. So, like `runs-list-scroll-style.test.ts`, this asserts the stylesheet's TEXT — each
 * declaration below reads like noise beside its neighbours and deleting any one of them puts the bug back without a single render test noticing.
 * Comments are stripped first: the rules' own comments quote these declarations.
 */
const css = readStyles().replace(/\/\*[\s\S]*?\*\//g, '');

function declares(selector: string, pattern: RegExp): boolean {
  return ruleBlocks(css, selector).some((block) => pattern.test(block));
}

describe('the Runs Activity header sticks to the box that scrolls (ui-verify D1)', () => {
  it('keeps the header sticky', () => {
    expect(declares('.watchdog-table th', /(^|[\s;])position\s*:\s*sticky\b/)).toBe(true);
    expect(declares('.watchdog-table th', /(^|[\s;])top\s*:\s*0\b/)).toBe(true);
  });

  it('lays the Activity sheet out as a flex column, still scrolling its own floor', () => {
    expect(declares('.watchdog-activity', /(^|[\s;])display\s*:\s*flex\b/)).toBe(true);
    expect(declares('.watchdog-activity', /(^|[\s;])flex-direction\s*:\s*column\b/)).toBe(true);
    expect(declares('.watchdog-activity', /(^|[\s;])overflow\s*:\s*auto\b/)).toBe(true);
  });

  it('lets the ledger shrink under the sheet head, floored at a header and two rows, and keeps its sideways scroll', () => {
    expect(declares('.ui-ledger', /(^|[\s;])overflow-x\s*:\s*auto\b/)).toBe(true);
    // `min(7rem, 100%)`, not `0`: at 0 a sheet on its 120 px floor squeezed the ledger to 9 px with no header in it, and the percentage is what keeps the
    // floor from padding a short table in an unbounded parent (it behaves as `auto` there).
    expect(declares('.ui-ledger', /(^|[\s;])min-height\s*:\s*min\(\s*7rem\s*,\s*100%\s*\)/)).toBe(true);
  });
});
