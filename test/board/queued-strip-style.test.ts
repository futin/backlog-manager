import { readStyles, ruleBlock, ruleBlocks } from '../helpers/css-rule';

/**
 * The card's queued strip is a stylesheet fact for the reason live-bar-style.test.ts gives: the component suites never load styles.css, so they can prove
 * the class lands on the element and nothing about what it paints.
 *
 * What is pinned is the strip's one difference from the live strip. Same band — height, inline padding — so the two read as one family across a column;
 * a different fill, because `--fill-live` under the hatch means "somebody is on this right now" and `orchestrator:queued` is a plan, never a claim
 * (docs/subsystems/invariants.md). The markers it replaced are pinned as gone, so the label cannot be drawn twice.
 */
describe('queued strip stylesheet rules', () => {
  const css = readStyles();

  it('is the live strip’s band as an ink band, --strip text on --ink2', () => {
    const band = ruleBlock(css, '.board-card-queued') as string;
    expect(band).not.toBeNull();
    expect(band).toMatch(/height\s*:\s*24px/);
    expect(band).toMatch(/padding\s*:\s*0 var\(--card-pad-x\)/);
    // Not `--strip-hi`: on daylight that is #f2f2f1 on a white card, which is the band nobody could see.
    expect(band).toMatch(/background\s*:\s*var\(--ink2\)/);
    expect(band).toMatch(/(^|[^-])color\s*:\s*var\(--strip\)/);
  });

  it('borrows neither the live fill nor the hatch', () => {
    const band = ruleBlock(css, '.board-card-queued') as string;
    expect(band).not.toMatch(/--fill-live/);
    expect(band).not.toMatch(/gradient/);
  });

  it('steps the stale variant back to --ink2 on --hairline2, the pair that holds contrast on daylight', () => {
    const stale = ruleBlock(css, '.board-card-queued[data-state="stale"]') as string;
    expect(stale).toMatch(/background\s*:\s*var\(--hairline2\)/);
    expect(stale).toMatch(/(^|[^-])color\s*:\s*var\(--ink2\)/);
  });

  // The band names the machine a groom runs on, and a machine's name is as long as its owner made it. Wrapped, it left the 24 px band at both edges.
  it('cuts a long machine name with an ellipsis on one line', () => {
    const text = ruleBlock(css, '.board-card-queued > span') as string;
    expect(text).toMatch(/min-width\s*:\s*0/);
    expect(text).toMatch(/overflow\s*:\s*hidden/);
    expect(text).toMatch(/text-overflow\s*:\s*ellipsis/);
    expect(text).toMatch(/white-space\s*:\s*nowrap/);
  });

  it('has no queued marker rules left', () => {
    expect(ruleBlocks(css, '.ui-marker-queued')).toEqual([]);
    expect(ruleBlocks(css, '.ui-marker-queued-stale')).toEqual([]);
  });
});

/* A group line sits between the toolbar and the columns as one more card, so it is measured against the card; its text is cut before its buttons are. */
describe('groom group line stylesheet rules', () => {
  const css = readStyles();

  it('is a card: the card’s ground and radius', () => {
    const line = ruleBlock(css, '.groom-line') as string;
    expect(line).toMatch(/background\s*:\s*var\(--strip\)/);
    expect(line).toMatch(/border-radius\s*:\s*12px/);
  });

  it('wraps, so a narrow window puts the buttons under the text and never off the screen', () => {
    expect(ruleBlock(css, '.groom-line')).toMatch(/flex-wrap\s*:\s*wrap/);
    const words = ruleBlock(css, '.groom-line-words') as string;
    expect(words).toMatch(/min-width\s*:\s*0/);
    expect(words).toMatch(/overflow-wrap\s*:\s*anywhere/);
  });
});

/* The held band takes the same place, so it takes the same measurements; its paint is the warn pill's, because the item is waiting for the reader. */
describe('held strip stylesheet rules', () => {
  const css = readStyles();
  const held = (): string => ruleBlock(css, '.board-card-held') as string;
  const decl = (block: string, prop: string): string | undefined => block.match(new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;}]+)`))?.[1].trim();

  it.each(['height', 'padding', 'font-size', 'font-weight'])('has the queued band’s %s', (prop) => {
    const queued = decl(ruleBlock(css, '.board-card-queued') as string, prop);
    expect(queued).toBeDefined();
    expect(decl(held(), prop)).toBe(queued);
  });

  it.each(['color', 'background'])('has the warn pill’s %s', (prop) => {
    const pill = decl(ruleBlock(css, '.ui-pill-warn') as string, prop);
    expect(pill).toBeDefined();
    expect(decl(held(), prop)).toBe(pill);
  });

  // Every block that names the class, a grouped or compound one too: the hatch is a shared rule, so a held band would pick it up outside its own block.
  it('wears neither the live fill nor a gradient: nobody is on a held item', () => {
    const blocks = ruleBlocks(css, '.board-card-held', { compound: true });
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) expect(block).not.toMatch(/--fill-live|gradient/);
  });

  it('is a flex row, which is what lets its text shrink to the ellipsis', () => {
    expect(decl(held(), 'display')).toBe('flex');
  });

  it('cuts a long machine name with an ellipsis on one line', () => {
    const text = ruleBlock(css, '.board-card-held > span') as string;
    expect(text).toMatch(/text-overflow\s*:\s*ellipsis/);
    expect(text).toMatch(/white-space\s*:\s*nowrap/);
    expect(text).toMatch(/overflow\s*:\s*hidden/);
  });
});
