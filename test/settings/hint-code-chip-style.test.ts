import { readStyles, ruleBlocks } from '../helpers/css-rule';

/**
 * #731: a code chip inside a Settings hint split at its hyphen — `--max-usage` on Settings › Backlog tick wrapped as `--` at the end of one line and
 * `max-usage` at the start of the next, reading as two tokens. A hyphen is a line-break opportunity (UAX #14, class HY), and an inline `<code>` takes part in
 * its paragraph's line breaking like any other run of text, so nothing in a plain inline chip stops the split.
 *
 * The fix makes the chip an atomic inline box: an `inline-block` is placed on a line as one unit, so a chip that does not fit what is left of the line moves
 * whole to the next one. `max-width: 100%` plus `overflow-wrap: anywhere` keeps a chip longer than the whole line (a settings path at phone width) wrapping
 * inside its own box rather than pushing the hint past the card — which is why `white-space: nowrap` was rejected. The item modal's `.item-body code` had the
 * same gap and takes the same rule; `.item-body pre code` resets it so a fenced block's `<code>` stays a plain run inside `<pre>`'s horizontal scroll.
 *
 * jsdom does no layout, so the rule text is the contract this suite can check; the rendering was proved in the browser when the fix landed.
 */
const css = readStyles();

/** Every declaration across every rule that names `selector`, so a split across two rules still reads as one contract. */
function declarations(selector: string): string {
  const blocks = ruleBlocks(css, selector);
  expect(blocks.length).toBeGreaterThan(0);
  return blocks.join(';').replace(/\s+/g, ' ');
}

describe('hint code chips stay one token (#731)', () => {
  it.each(['.set-hint code', '.item-body code'])('%s is an atomic inline box that still wraps when longer than the line', (selector) => {
    const block = declarations(selector);
    expect(block).toMatch(/display:\s*inline-block/);
    expect(block).toMatch(/max-width:\s*100%/);
    expect(block).toMatch(/overflow-wrap:\s*anywhere/);
    // nowrap would overflow the card at phone width on a long path chip — the shape the capture guessed and the groom rejected.
    expect(block).not.toMatch(/white-space:\s*nowrap/);
  });

  it('.item-body pre code stays a plain inline run inside the fenced block', () => {
    const block = declarations('.item-body pre code');
    expect(block).toMatch(/display:\s*inline(?!-)/);
    expect(block).toMatch(/max-width:\s*none/);
    expect(block).toMatch(/overflow-wrap:\s*normal/);
  });
});
