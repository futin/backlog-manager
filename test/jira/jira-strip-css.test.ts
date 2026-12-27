import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The summary strip spreads its cells across the band (spec "Spread strip"). jsdom never lays anything out, so the contract is read from the sheet: the cell
 * grows, and nothing on the strip or the page frame becomes a container — a container would be the containing block of `Run ▾`'s and the Move-to panel's
 * `position: fixed` phone-shape panels.
 */
const css = readFileSync(join(__dirname, '../../client/src/styles.css'), 'utf8');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] }));

describe('Jira summary strip spread', () => {
  it('lets each .jira-strip-cell grow with flex: 1 1 auto', () => {
    const cell = rules.find((r) => r.selector === '.jira-strip-cell');
    expect(cell).toBeDefined();
    expect(cell!.body).toContain('flex: 1 1 auto');
  });

  it('sets no container-type on the strip, its frame, the ticket page or the boxes inside its tabs', () => {
    // The ticket's two frames are the page and the modal (`.jira-detail-head` / `-acts` hold its `Run ▾`), and the `container` shorthand sets the type too.
    // The modal's own boxes (`.ui-modal`, `-head`, `-body`) sit around both, so a container there catches the same panels. So do the tab panel and the Delivery
    // pane's boxes: its next-step row opens the review, `Run ▾` and session-open popovers from inside them.
    const framed = rules.filter((r) => /jira-strip|jira-page|jira-detail|jira-modal|jira-tabpanel|jira-dlv|\.ui-modal/.test(r.selector));
    expect(framed.map((r) => r.selector)).toEqual(
      expect.arrayContaining([
        '.jira-strip-cell',
        '.jira-page',
        '.jira-detail-head',
        '.jira-detail-acts',
        '.ui-modal',
        '.ui-modal-head',
        '.ui-modal-body',
        '.jira-tabpanel',
        '.jira-dlv',
        '.jira-dlv-next',
        '.jira-dlv-next-btns'
      ])
    );
    const hits = framed.filter((r) => /(^|[;\s])container(-type)?\s*:/.test(r.body.replace(/\/\*[\s\S]*?\*\//g, '')));
    expect(hits).toEqual([]);
  });
});

/** The page caps its single-column panes at a readable measure, but the Ticket tab is two columns and takes the main area's whole width (DESIGN.md §8.9.2). */
describe('Jira ticket page pane width', () => {
  const at = (selector: string): number => rules.findIndex((r) => r.selector === selector);
  const capped = '.jira-page-body .jira-tabpanel';
  const wide = '.jira-page-body .jira-tabpanel:has(> .jira-ticket-grid)';

  it('caps the panes at 900px and lifts the cap for the Ticket tab', () => {
    expect(rules[at(capped)]?.body).toContain('max-width: 900px');
    expect(rules[at(wide)]?.body).toContain('max-width: none');
  });

  it('gives the spare width to the description and keeps Details at 340px on the right', () => {
    expect(rules[at('.jira-ticket-grid')]?.body).toContain('grid-template-columns: minmax(0, 1fr) 340px');
  });
});

/** `overflow-x: auto` computes the y axis to `auto` as well, so a tab reaching one pixel past the row draws a vertical scrollbar at its right end. */
describe('Jira tab row overflow', () => {
  it('draws its rule without a tab overlapping the row by a negative margin', () => {
    expect(rules.find((r) => r.selector === '.jira-tabs')?.body).toContain('box-shadow: inset 0 -1px 0 var(--hairline)');
    expect(rules.find((r) => r.selector === '.jira-tab')?.body).not.toContain('margin-bottom');
  });
});
