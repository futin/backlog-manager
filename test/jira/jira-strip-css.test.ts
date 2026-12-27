import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

/**
 * The summary strip spreads its cells across the band (spec "Spread strip"). jsdom never lays anything out, so the contract is read from the sheet: the cell
 * grows.
 */
const SRC = join(__dirname, '../../client/src');
const css = readFileSync(join(SRC, 'styles.css'), 'utf8');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] }));

describe('Jira summary strip spread', () => {
  it('lets each .jira-strip-cell grow with flex: 1 1 auto', () => {
    const cell = rules.find((r) => r.selector === '.jira-strip-cell');
    expect(cell).toBeDefined();
    expect(cell!.body).toContain('flex: 1 1 auto');
  });
});

/**
 * The only boxes allowed to be containers, each with why nothing `position: fixed` is caught under it. A container is the containing block of every fixed
 * descendant, so on any box above a menu, a sheet or a modal — the ticket's head, a modal's body, the page itself — it pins that panel to the box instead of
 * the viewport, which no test that never lays out can see. A new container needs its reason here; the longer ones are the comments beside each rule.
 */
const CONTAINERS: Record<string, string> = {
  '.jira-list-frame': 'holds only the session table, and goes back to normal at 700px, where the row menus become fixed bottom sheets',
  '.jira-issues-frame': 'holds only the issue table, and goes back to normal at 700px for the same menus; the item modal and launch sheet render outside it',
  '.watchdog-monitor > .tick-frame': 'its rows hold a plain Reset button, and nothing under it is fixed',
  '.runs-frame': 'wraps the Runs section alone, and whatever becomes fixed under it portals to body',
  '.ui-subagents': 'a list of read-only rows behind a disclosure, with nothing fixed under it'
};

/** The selector of every rule in `source` that makes its box a container, by `container-type` or by the type in the `container` shorthand. */
function containerSelectors(source: string): string[] {
  const sheet = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...sheet.matchAll(/(?<=[;{\s])container(-type)?\s*:([^;}]*)/gi)]
    .filter(([, longhand, value]) => {
      const type = (longhand ? value : (value.split('/')[1] ?? 'normal')).replace(/!\s*important/i, '').trim();
      return type.toLowerCase() !== 'normal';
    })
    .map(({ index }) => {
      // Back to the brace that opened this declaration's own block, past any nested block closed before it.
      let open = index;
      for (let depth = 1; depth > 0 && open > 0; ) {
        open--;
        if (sheet[open] === '}') depth++;
        else if (sheet[open] === '{') depth--;
      }
      return sheet.slice(0, open).split(/[{};]/).pop()!.trim().replace(/\s+/g, ' ');
    });
}

describe('containers in the stylesheets', () => {
  it('makes a container of the listed boxes and of nothing else', () => {
    const sheets = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.css'));
    expect(sheets).toContain('styles.css');
    const found = new Set(sheets.flatMap((f) => containerSelectors(readFileSync(join(SRC, f), 'utf8'))));
    // Both ways: a box that is not listed fails, and so does a listed one that no rule makes a container any more.
    expect([...found].sort()).toEqual(Object.keys(CONTAINERS).sort());
  });

  it('reads the shorthand and nested rules, and leaves names and `normal` alone', () => {
    const sheet = `
      .a { container: head / inline-size }
      .b { color: red; .c { gap: 0 } container-type: size !important }
      @media (max-width: 1px) { .d { container-type: scroll-state } .e { container-type: normal } }
      .f { container: head } .g { container-name: head } .h { container: head / normal }
      /* .i { container-type: size } */
      @container (max-width: 1px) { .j { gap: 0 } }`;
    expect(containerSelectors(sheet)).toEqual(['.a', '.b', '.d']);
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
