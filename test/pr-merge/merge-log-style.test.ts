import { mediaBlocks, readStyles, ruleBlock, ruleBlocks } from '../helpers/css-rule';

/**
 * A filter change in the merge log moves nothing but the rows, and most of that is geometry jsdom cannot lay out, so the declarations are the contract here:
 * `ui/Modal`'s `tall` option holds one height and a reserved gutter, the log's table holds its columns, and no other composer of the single shape gets either.
 */
describe('the tall modal', () => {
  const css = readStyles();

  it('holds one height, the screen less 48 px at the most', () => {
    expect(ruleBlock(css, '.ui-modal-tall:not(.ui-modal-narrow)')).toMatch(/(^|;)\s*height:\s*min\(820px, calc\(100dvh \/ var\(--font-scale, 1\) - 48px\)\)/);
  });

  it('reserves the scrollbar’s gutter on its body', () => {
    expect(ruleBlock(css, '.ui-modal-tall .ui-modal-body')).toMatch(/scrollbar-gutter:\s*stable/);
  });

  it('leaves the single shape, Jira Detail’s, with neither', () => {
    const blocks = ruleBlocks(css, '.ui-modal-single', { compound: true });
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) expect(block).not.toMatch(/(^|;)\s*height:|scrollbar-gutter/);
    // The body rule reached through the single shape is a descendant selector, which the search above reads as part of it too.
    expect(ruleBlock(css, '.ui-modal-single .ui-modal-body')).not.toMatch(/scrollbar-gutter/);
  });

  it('keeps the filters in view and the columns fixed on a desktop', () => {
    const desktop = mediaBlocks(css, '@media (min-width: 701px)').join('\n');
    expect(ruleBlock(desktop, '.mlog-bar')).toMatch(/position:\s*sticky;\s*top:\s*0/);
    expect(ruleBlock(desktop, '.mlog table')).toMatch(/table-layout:\s*fixed/);
    for (const [col, width] of [
      ['t', 108],
      ['o', 92],
      ['r', 184],
      ['n', 60]
    ]) {
      expect(ruleBlock(desktop, `.mlog col.${col}`)).toMatch(new RegExp(`width:\\s*${width}px`));
    }
  });

  it('cuts a long repo name with an ellipsis', () => {
    expect(ruleBlock(css, '.mlog td.mlog-r')).toMatch(/overflow:\s*hidden;\s*text-overflow:\s*ellipsis/);
  });

  it('reserves both lines of a figure’s line at every width, so a long repo name cannot grow the strip', () => {
    // The first block of that selector is the one outside every media query.
    expect(ruleBlock(css, '.mlog-fig-line')).toMatch(/-webkit-line-clamp:\s*2[^}]*min-height:\s*2lh/);
  });

  it('gives the failed-read note a margin that `.prs p` cannot take back', () => {
    expect(ruleBlock(css, '.mlog .mlog-note')).toMatch(/margin:\s*0 0 12px/);
  });

  it('draws a `SheetHead` in the modal’s head with no margin under it', () => {
    expect(ruleBlock(css, '.ui-modal-head > .ui-sheet-head')).toMatch(/margin-bottom:\s*0/);
  });

  it('caps the repo picker, so a long name cannot push the outcome switch off its line', () => {
    expect(ruleBlock(css, '.mlog-bar > select')).toMatch(/max-width:\s*240px/);
  });

  it('draws the needs line as the name over the number, and cuts the name only when it does not fit its own line', () => {
    expect(ruleBlock(css, '.mlog-fig-need')).toMatch(/display:\s*block/);
    // After `.mlog-fig-line`, whose `display` it has to take back.
    expect(css.indexOf('.mlog-fig-need {')).toBeGreaterThan(css.indexOf('.mlog-fig-line {'));
    expect(ruleBlock(css, '.mlog-fig-repo')).toMatch(/display:\s*block;\s*overflow:\s*hidden;\s*text-overflow:\s*ellipsis;\s*white-space:\s*nowrap/);
    expect(ruleBlock(css, '.mlog-fig-num')).toMatch(/display:\s*block/);
  });

  it('lets a repo name take two lines on a phone, and reserves the number’s line under them in every figure', () => {
    const phone = mediaBlocks(css, '@media (max-width: 700px)').join('\n');
    expect(ruleBlock(phone, '.mlog-fig-repo')).toMatch(
      /display:\s*-webkit-box;\s*-webkit-box-orient:\s*vertical;\s*-webkit-line-clamp:\s*2;\s*white-space:\s*normal/
    );
    expect(ruleBlock(phone, '.mlog-fig-line')).toMatch(/min-height:\s*3lh/);
    // After the one-line rules, which have the same specificity.
    for (const name of ['.mlog-fig-repo', '.mlog-fig-line']) {
      const base = css.indexOf(`\n${name} {`);
      expect(base).toBeGreaterThan(-1);
      expect(css.indexOf(ruleBlock(phone, name) as string)).toBeGreaterThan(base);
    }
  });

  it('keeps the three figures side by side on a phone', () => {
    const phone = mediaBlocks(css, '@media (max-width: 700px)').join('\n');
    expect(ruleBlock(phone, '.ui-figure-strip-compact')).toMatch(/grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/);
    // After the rule that folds every strip to two, which it has the same specificity as.
    expect(css.indexOf('.ui-figure-strip-compact {')).toBeGreaterThan(css.indexOf('.ui-figure-strip, .ui-figure-strip-3 { grid-template-columns: repeat(2'));
  });
});
