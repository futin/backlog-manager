import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The redesign's source guards (task-36; the design spec's §9).
 *
 * These read `client/src/styles.css`, `shared/theme.css`, `client/src/main.tsx`
 * and `package.json` AS TEXT, and that is the point rather than a shortcut.
 * Every rule below is a claim about what the sheet may contain, not about what
 * a rendered element looks like: "no rule anywhere sets a second face", "no
 * type is smaller than 11 px", "exactly one rule uppercases anything". A
 * behavioural test can only ever check the elements it happens to render, so a
 * new rule added in the wrong place next month would pass it — the failure
 * mode these exist for.
 *
 * Spec §9 heads this list "six source guards" and then lists seven. That
 * mismatch is the spec's own text; all seven are implemented here.
 *
 * Guard 8 is the one below that spec §9 does not ask for at all: it comes from `ref-4`, a stylesheet comment that claimed `--magenta` had no job here while the
 * capture dispatch control was reading it. Its own docblock carries the reasoning.
 */

const ROOT = join(__dirname, '..', '..');
const STYLES = join(ROOT, 'client', 'src', 'styles.css');
const THEME = join(ROOT, 'shared', 'theme.css');
const MAIN = join(ROOT, 'client', 'src', 'main.tsx');
const PACKAGE = join(ROOT, 'package.json');

const styles = readFileSync(STYLES, 'utf8');
const theme = readFileSync(THEME, 'utf8');

/**
 * Comments are blanked rather than deleted, so a declaration's offset — and so
 * the line number in a failure message — still matches the real file. Every
 * guard below reads this and never the raw text: `--mono` appears in the
 * stylesheets' prose describing why it was removed, and a guard that counted
 * those would be unfixable without deleting the explanation.
 */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

/** Every `selector { declarations }` pair, comments already blanked. */
function rules(css: string): { selector: string; body: string }[] {
  const out: { selector: string; body: string }[] = [];
  const re = /([^{}]*)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripComments(css))) !== null) {
    out.push({ selector: m[1].trim().replace(/\s+/g, ' '), body: m[2] });
  }
  return out;
}

const styleRules = rules(styles);

/**
 * A theme block is one that declares `--board`: the palette blocks and nothing
 * else. Selector alone cannot tell them apart, because `shared/theme.css`
 * reuses the same five selectors further down for the `--proj-N` sets, and a
 * guard keyed on the selector would count each theme twice and then fail for a
 * reason that has nothing to do with what it is checking.
 */
const themeBlocks = rules(theme).filter((r) => /--board:/.test(r.body));

describe('guard 1 — no second face is named anywhere', () => {
  it('neither stylesheet declares or reads --mono or --display', () => {
    const offenders: string[] = [];
    for (const [name, css] of [
      ['styles.css', styles],
      ['theme.css', theme]
    ] as const) {
      for (const token of ['--mono', '--display']) {
        if (stripComments(css).includes(token)) offenders.push(`${name} still mentions ${token}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  /**
   * task-41's half of the same guard: the families the redesign STOPPED
   * drawing, which is the other way a second look survives a rewrite. The run
   * strip's rules went with the three components task-37 deleted, the item
   * drawer's panel geometry with the modal task-40 replaced it by, and the
   * launch sheet's shell with `FormSheet` — in each case the components went
   * first and the CSS sat unreferenced behind them, which renders as nothing
   * and reads as a live alternative to whoever finds it next.
   *
   * Stated as SELECTORS, not as text: every one of these names is still in
   * this file's prose, explaining where the surface went, and a guard that
   * counted those could only be satisfied by deleting the explanation — the
   * same trap the `--mono` check above documents.
   *
   * The survivors are listed one by one rather than matched by shape, because
   * "which `.sheet-*` classes are still drawn" is a fact about two components
   * and not a pattern: `.drawer-empty` is the one line left of the drawer, and
   * the twelve `.sheet-*` below are the field/row/note vocabulary both sheets
   * write their bodies in, inside a `FormSheet` that owns the shell. A name
   * removed from a component belongs off this list and out of the sheet.
   */
  const REMOVED_PREFIXES = ['.run-strip', '.drawer', '.sheet'];
  const SURVIVORS = [
    '.drawer-empty',
    '.sheet-kicker',
    '.sheet-title',
    '.sheet-field',
    '.sheet-static',
    '.sheet-prompt',
    '.sheet-row',
    '.sheet-check',
    '.sheet-error',
    '.sheet-blocked',
    '.sheet-ok',
    '.sheet-link',
    '.sheet-note'
  ];

  it('no rule in styles.css draws a surface the redesign deleted', () => {
    const offenders: string[] = [];
    for (const rule of styleRules) {
      for (const token of rule.selector.match(/\.[\w-]+/g) ?? []) {
        if (SURVIVORS.includes(token)) continue;
        const prefix = REMOVED_PREFIXES.find((p) => token === p || token.startsWith(`${p}-`));
        if (prefix) offenders.push(`${rule.selector} (${token}, a ${prefix}* rule)`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('guard 2 — one --font stack, and nothing else picks a face', () => {
  it('every theme block in theme.css declares exactly one --font stack', () => {
    expect(themeBlocks).toHaveLength(5);
    for (const block of themeBlocks) {
      const decls = block.body.match(/--font: *[^;]+/g) ?? [];
      expect({ selector: block.selector, count: decls.length }).toEqual({
        selector: block.selector,
        count: 1
      });
      expect(decls[0]).toContain("'Hanken Grotesk'");
    }
  });

  /**
   * §9's wording is "styles.css declares no other font-family but `inherit`".
   * One declaration necessarily names the face — `body`, which is where the
   * app's own font is applied — so the guard is stated as the rule that
   * sentence means: exactly one `font-family: var(--font)`, on `body`, and
   * every other `font-family` in the sheet is `inherit`. A second
   * `var(--font)` would be a second place to edit the face; anything else at
   * all would be a second face.
   */
  it('styles.css names the face once, on body, and inherits everywhere else', () => {
    const decls = styleRules.flatMap((r) =>
      (r.body.match(/font-family: *[^;}]+/g) ?? []).map((d) => ({
        selector: r.selector,
        value: d.replace(/font-family: */, '').trim()
      }))
    );
    const named = decls.filter((d) => d.value !== 'inherit');
    expect(named).toEqual([{ selector: 'body', value: 'var(--font)' }]);
    for (const d of decls) expect(['var(--font)', 'inherit']).toContain(d.value);
  });

  /**
   * "Inherits everywhere else" is false by default for exactly four elements: the UA sheet gives `button`, `input`, `select` and `textarea` their own `font`
   * shorthand, so a rule that sets only a size and a weight on one of them — `.rail-link`, `.ui-chip` — renders the system face at that size. It shipped that
   * way: every rail row and all 31 card chips drew in Arial beside the dashboard's Hanken Grotesk, and no guard above could see it, because a missing
   * declaration is not a declaration. The shorthand also resets `font-variant-numeric`, which is how a figure inside a button loses body's tabular digits.
   */
  it('the four form controls are told to inherit the face and its figures', () => {
    const reset = styleRules.find((r) =>
      ['button', 'input', 'select', 'textarea'].every((tag) => r.selector.split(',').map((s) => s.trim()).includes(tag))
    );
    expect(reset?.body).toMatch(/font-family: *inherit/);
    expect(reset?.body).toMatch(/font-variant-numeric: *inherit/);
  });
});

describe('guard 3 — 11 px is the floor', () => {
  /**
   * The three legal non-px sizes, each with the reason it cannot be a px
   * literal. A selector not on this list may not use `em`, `calc()` or any
   * other non-px value at all: the point of the guard is that a size which
   * cannot be read off the scale has to be argued for here, in the test, where
   * the next person changing it will see the argument.
   */
  const NON_PX_ALLOWED: Record<string, string> = {
    '.board-card-stage-glyph': 'sized off the chip’s own font (1.15em) so a ✓ matches the word beside it at any scale',
    '.watchdog-verdict-glyph': 'same bargain as the stage glyph: 1.05em keeps the mark level with its row’s type',
    '.set-control input[type=number], .set-control input[type=text]': 'iOS Safari’s 16 px no-zoom floor, stated in declared px by dividing out --font-scale'
  };

  it('every px-literal font-size in styles.css is at least 11 px', () => {
    const tooSmall = styleRules.flatMap((r) =>
      (r.body.match(/font-size: *([0-9.]+)px/g) ?? [])
        .map((d) => Number(/([0-9.]+)px/.exec(d)?.[1]))
        .filter((px) => px < 11)
        .map((px) => `${r.selector} → ${px}px`)
    );
    expect(tooSmall).toEqual([]);
  });

  it('a non-px font-size is legal only for an allowlisted selector', () => {
    const nonPx = styleRules
      .filter((r) => (r.body.match(/font-size: *([^;}]+)/g) ?? []).some((d) => !/^font-size: *[0-9.]+px$/.test(d.trim())))
      .map((r) => r.selector);
    expect(nonPx.sort()).toEqual(Object.keys(NON_PX_ALLOWED).sort());
  });
});

describe('guard 4 — one rule uppercases anything', () => {
  it('text-transform: uppercase appears in exactly one rule, .rail-kicker', () => {
    const shouting = styleRules.filter((r) => /text-transform: *uppercase/.test(r.body));
    expect(shouting.map((r) => r.selector)).toEqual(['.rail-kicker']);
  });
});

describe('guard 5 — the daylight palette and the two fill tokens', () => {
  /**
   * `.claude/DESIGN.md` §8.2's daylight table, verbatim. It was the design spec's §2.2 until the AA pass (dashboard-redesign-ports task 1) darkened
   * `--ink2`/`--ink3` and the three status text hues and split each hue's mark from its text; §8.2 is now the one place those values are written down, and
   * `test/guards/daylight-contrast.test.ts` is what holds them to 4.5:1.
   */
  const DAYLIGHT: Record<string, string> = {
    '--board': '#f4f4f3',
    '--steel': '#ededec',
    '--strip': '#ffffff',
    '--strip-hi': '#f2f2f1',
    '--tile-hover': '#e8e8e6',
    '--frame': '#e8e8e6',
    '--edge': 'rgba(0,0,0,.03)',
    '--hairline': '#eaeae8',
    '--hairline2': '#dcdcda',
    '--ink': '#131313',
    '--ink2': '#525252',
    '--ink3': '#6b6b6b',
    '--green': '#38631a',
    '--green-solid': '#7dc242',
    '--amber': '#c4761f',
    '--amber-solid': '#c4761f',
    '--amber-text': 'var(--ink)',
    '--amber-ink': '#8a5214',
    '--mustard': '#5f530b',
    '--cyan': '#306c0f',
    '--red': '#b03b28',
    '--magenta': '#6b52a8',
    '--on-accent': '#ffffff',
    '--scrim': 'rgba(19,19,19,.28)',
    '--shadow': 'rgba(0,0,0,.06)',
    '--shadow2': 'rgba(0,0,0,.1)',
    '--fill-live': '#F5A15C',
    '--fill-progress': '#7DC242'
  };

  it('the daylight block carries §8.2’s values exactly', () => {
    const daylight = themeBlocks.find((b) => b.selector.includes('daylight'));
    expect(daylight).toBeDefined();
    const actual: Record<string, string> = {};
    for (const token of Object.keys(DAYLIGHT)) {
      const m = new RegExp(`${token}: *([^;\\n]+)`).exec((daylight as { body: string }).body);
      actual[token] = m ? m[1].trim() : '(absent)';
    }
    expect(actual).toEqual(DAYLIGHT);
  });

  /**
   * Both fill tokens, and the ink that goes on them. `--on-fill` joined them in
   * task-37 for the reason `shared/theme.css`'s own comment records: the card's
   * live strip sets 11 px type on `--fill-live`, `--ink` is near-white in four
   * of the five palettes, and 1.4:1 on the `:root` palette is not a contrast. A
   * token declared in four blocks out of five is the failure this guards —
   * every miss resolves to nothing and paints the inherited colour, which on a
   * dark theme is exactly the unreadable pairing it was added to fix.
   */
  it('every theme block declares both fill tokens and the ink for them', () => {
    for (const block of themeBlocks) {
      expect({
        selector: block.selector,
        live: /--fill-live: *[^;]+/.test(block.body),
        progress: /--fill-progress: *[^;]+/.test(block.body),
        onFill: /--on-fill: *[^;]+/.test(block.body)
      }).toEqual({ selector: block.selector, live: true, progress: true, onFill: true });
    }
  });
});

describe('guard 6 — one font package, four weights', () => {
  const main = readFileSync(MAIN, 'utf8');
  const pkg = JSON.parse(readFileSync(PACKAGE, 'utf8')) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };

  it('main.tsx imports Hanken Grotesk at 400/500/600/700 and no other @fontsource', () => {
    const imports = (main.match(/@fontsource\/[^']+/g) ?? []).sort();
    expect(imports).toEqual([
      '@fontsource/hanken-grotesk/400.css',
      '@fontsource/hanken-grotesk/500.css',
      '@fontsource/hanken-grotesk/600.css',
      '@fontsource/hanken-grotesk/700.css'
    ]);
  });

  it('package.json lists exactly one @fontsource package', () => {
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((d) => d.startsWith('@fontsource'));
    expect(deps).toEqual(['@fontsource/hanken-grotesk']);
  });
});

describe('guard 7 — one home per primitive', () => {
  /**
   * The families owned by `client/src/components/ui/`, one per component in the
   * design spec's §12.2 table — `Modal` and `FormSheet` included since task-40
   * landed the two overlays the table withheld until task 5. The pairs that
   * ship together share a family on purpose: a `SheetHead` outside a `Sheet` is
   * not a thing, and neither is a `Figure` outside a `FigureStrip`.
   *
   * `.ui-form-sheet` is its own family and not a `.ui-sheet` variant, which the
   * prefix rule below would otherwise read it as: a sheet is the page's card
   * (borderless, no lift) and a form sheet is an overlay shell (scrim, the one
   * shell lift, full-screen under 700 px). They share four letters and nothing
   * else.
   */
  const FAMILIES = [
    '.ui-band',
    '.ui-sheet',
    '.ui-modal',
    '.ui-form-sheet',
    '.ui-popover',
    '.ui-figure',
    '.ui-chip',
    '.ui-pill',
    '.ui-dot',
    '.ui-marker',
    '.ui-progress',
    '.ui-spread',
    '.ui-type-icon',
    '.ui-meter',
    '.ui-ledger',
    '.ui-seg',
    '.ui-select',
    '.ui-number',
    '.ui-switch',
    '.ui-run-on',
    '.ui-split',
    '.ui-stripe',
    '.ui-status',
    '.ui-poll',
    '.ui-glyph-tile',
    '.ui-fold',
    '.ui-issue-type',
    '.ui-prio',
    '.ui-person',
    '.ui-issue-status',
    '.ui-repo',
    '.ui-tree',
    '.ui-subagents',
    '.ui-resize-handle',
    '.chev'
  ];

  const HEADER = '/* ── ui primitives';
  const FOOTER = '/* ── end ui primitives';
  const blockStart = styles.indexOf(HEADER);
  const blockEnd = styles.indexOf(FOOTER);

  /**
   * The block is delimited at BOTH ends, and the closing marker is the half
   * that matters: the block sits last in the sheet, so "after the header"
   * would mean "anywhere below it" and a rule appended to the file — the
   * single likeliest way a page comes to restate a primitive's look — would
   * have read as part of the block and passed.
   */
  const inside = (at: number): boolean => at > blockStart && at < blockEnd;

  it('the ui primitives block is delimited at both ends', () => {
    expect(blockStart).toBeGreaterThan(-1);
    expect(blockEnd).toBeGreaterThan(blockStart);
  });

  it('each family is declared exactly once, as a bare base selector, inside the block', () => {
    for (const family of FAMILIES) {
      const bare = styleRules.filter((r) => r.selector === family);
      expect({ family, count: bare.length }).toEqual({ family, count: 1 });
      expect({ family, inside: inside(styles.indexOf(`\n${family} {`)) }).toEqual({ family, inside: true });
    }
  });

  /**
   * A page may LAY a primitive out — grid, gap, width, from its own class — and
   * may never restate its look. Any selector outside the block whose own
   * classes start with a family name would be exactly that restatement, which
   * is how two surfaces come to disagree about a radius.
   */
  it('no selector outside the block starts with a family name', () => {
    const offenders: string[] = [];
    for (const rule of styleRules) {
      const at = styles.indexOf(`${rule.selector.split(',')[0].trim()} {`);
      if (inside(at)) continue;
      // Prefix matching, not equality: `.ui-chip-quiet` declared on a page is
      // the restatement this guard exists to catch, and it is not the family
      // name on the nose. Every class token in the selector is checked, so a
      // descendant selector cannot smuggle one in on its right-hand side.
      for (const token of rule.selector.match(/\.[\w-]+/g) ?? []) {
        const family = FAMILIES.find((f) => token.startsWith(f));
        if (family) offenders.push(`${rule.selector} (family ${family})`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * Guard 8 is NOT one of spec §9's seven — it comes from `ref-4`, which was filed against a stylesheet comment claiming `--magenta` had "no job on this screen"
 * while the capture dispatch control was reading it. The comment has since been corrected, but the hazard the item was really about survives a comment fix:
 * someone reads a stale "this token has no job here" line — `task-42` corrected the ones that existed, and prose drifts again — deletes `--magenta` from
 * `shared/theme.css`, and silently unstyles `.dispatch-word.capture` in all five themes. Prose cannot stop that; this can.
 */
describe('guard 8 — --magenta has a reader here, and a value in every theme (ref-4)', () => {
  /**
   * The rule's PRESENCE and its declared value, deliberately not a count of `var(--magenta)` in the sheet: a count goes red the day someone legitimately adds a
   * second use, and what this pins is that the token is not orphaned rather than that it is used exactly once. The rule is rendered into the expected string so
   * an absent rule fails as a sentence saying it is absent, rather than as a crash reading `.body` off `undefined`.
   */
  it('.dispatch-word.capture is styles.css’s reader of --magenta', () => {
    const rule = styleRules.find((r) => r.selector === '.dispatch-word.capture');
    const found = rule ? `.dispatch-word.capture {${rule.body}}` : '(no .dispatch-word.capture rule in client/src/styles.css)';
    expect(found).toContain('color: var(--magenta)');
  });

  /**
   * The same failure guard 5's fill-token case documents, for the same reason: a token declared in four blocks out of five resolves to nothing in the fifth and
   * paints whatever was inherited. Guard 5 pins `--magenta` in the daylight block alone, by value, so four of the five were unguarded until this. The block's
   * SELECTOR rides in the failure so a miss names the theme (`[data-theme="graphite"]`) rather than reporting a number, and the block count rides with it so
   * this cannot pass vacuously on a `themeBlocks` that found nothing.
   */
  it('every theme block declares --magenta', () => {
    const missing = themeBlocks.filter((b) => !/--magenta: *[^;]+/.test(b.body)).map((b) => b.selector);
    expect({ blocks: themeBlocks.length, missing }).toEqual({ blocks: 5, missing: [] });
  });

  /**
   * `--merged` is the same hazard one token over: GitHub › PRs' merged-in-place row (`.prs-row-merged`) and its receipt mark (`.prs-receipt-mark`) read it,
   * and it is declared per palette because `--magenta` is pink in most of them. A block that loses it leaves both uncoloured in that theme, and no other
   * guard would notice. Kept in this describe because the failure, and the reason prose cannot prevent it, are guard 8's.
   */
  it('every theme block declares --merged', () => {
    const missing = themeBlocks.filter((b) => !/--merged: *[^;]+/.test(b.body)).map((b) => b.selector);
    expect({ blocks: themeBlocks.length, missing }).toEqual({ blocks: 5, missing: [] });
  });
});

/**
 * Guard 9 — the tracker strip spec's one-token rule (§1.1, §7). The strip's height and the gap the well used to leave with `margin-top` are the same
 * 50 px, and the Runs page subtracts it to fill the viewport exactly; three literals kept in step by hand is how a page gains a scrollbar of precisely the
 * strip's height. So the token is declared twice — the default and the phone's `0px`, where the strip is not drawn — and read in exactly two places.
 */
describe('guard 9 — the strip’s height and the well’s gap are one token', () => {
  it('--main-gap is declared on :root exactly twice: the default and the narrow override', () => {
    const decls = styleRules.filter((r) => /--main-gap:/.test(r.body));
    expect(decls.map((r) => r.selector)).toEqual([':root', ':root']);
    expect(decls.map((r) => /--main-gap: *([^;]+)/.exec(r.body)?.[1]?.trim())).toEqual(['50px', '0px']);
  });

  it('no .main rule declares margin-top', () => {
    const mains = styleRules.filter((r) => r.selector === '.main');
    expect(mains.length).toBeGreaterThan(0);
    expect(mains.filter((r) => /margin-top/.test(r.body)).map((r) => r.body.trim())).toEqual([]);
  });

  it('.topstrip and .runs-board read the token, and nothing else does', () => {
    const topstrip = styleRules.filter((r) => r.selector === '.topstrip').map((r) => r.body);
    const runsBoard = styleRules.filter((r) => r.selector === '.runs-board').map((r) => r.body);
    expect(topstrip.some((b) => /height: *var\(--main-gap\)/.test(b))).toBe(true);
    expect(runsBoard.some((b) => /- *var\(--main-gap\)/.test(b))).toBe(true);
    const readers = styleRules.reduce((n, r) => n + (r.body.match(/var\(--main-gap\)/g) ?? []).length, 0);
    expect(readers).toBe(2);
  });

  /**
   * jsdom never sees layout, so the two CSS facts the List's Run menu depends on are pinned as text. (1) The action cell must out-rank
   * `.jira-issues-row td { overflow: hidden }` or the menu hanging under the cell is clipped on every row. (2) `.jira-issues-scroll` may scroll only inside
   * the `@container` block: an `overflow-x: auto` anywhere else clips the menu's panel on the bottom rows even where the table fits. The one exception is a
   * table the person has resized: its inline width can exceed the box at any frame width, so its box scrolls keyed on the table's `data-resized`, accepting
   * the clipped menus the narrow fold already accepts.
   */
  it('the issue List keeps its Run menu visible: the action cell out-ranks the td rule and the scroll box scrolls only in the container query', () => {
    const act = styleRules.find((r) => r.selector.includes('.jira-issues-act') && /overflow:\s*visible/.test(r.body ?? ''));
    expect(act?.selector).toMatch(/\.jira-issues-row\s+td\.jira-issues-act/);
    const at = styles.indexOf('@container (max-width', styles.indexOf('.jira-issues-frame { container-type'));
    expect(at).toBeGreaterThan(-1);
    // Two homes: the container query, and the phone fold, where the frame is not a container (its `container-type` would be the containing block of the
    // Run menu's fixed bottom sheet) and the box scrolls unconditionally — a fixed panel is not clipped by a scroll box.
    const hits = [...styles.matchAll(/\.jira-issues-scroll\s*\{[^}]*overflow-x:\s*auto/g)];
    expect(hits).toHaveLength(2);
    expect(styles).toMatch(/@media \(max-width: 700px\) \{\s*\.jira-issues-frame \{ container-type: normal \}\s*\.jira-issues-scroll \{ overflow-x: auto \}/);
    const block = styles.slice(at, styles.indexOf('\n}', at));
    expect(block).toContain('.jira-issues-scroll { overflow-x: auto }');
    // GitLab's Delivery column (spec §7.3) widens the table only while it is drawn, keyed on the box's `data-delivery`; that box scrolls under the same rule
    // — once, inside a container query of its own whose threshold is the wider table's `min-width` plus one, so it scrolls exactly when the table cannot fit.
    const dlv = [...styles.matchAll(/\.jira-issues-scroll\[data-delivery\]\s*\{[^}]*overflow-x:\s*auto/g)];
    expect(dlv).toHaveLength(1);
    const dlvAt = styles.lastIndexOf('@container (max-width: ', dlv[0].index);
    const threshold = Number(/^@container \(max-width: (\d+)px\) \{/.exec(styles.slice(dlvAt))?.[1]);
    expect(styles.slice(dlvAt, dlv[0].index)).not.toMatch(/\n\}/);
    const minWidth = Number(/\.jira-issues-scroll\[data-delivery\] \.jira-issues-table \{ min-width: (\d+)px \}/.exec(styles)?.[1]);
    expect(threshold).toBe(minWidth + 1);
    // The resized case is the only other scroll rule, keyed on the table's `data-resized` and outside every container query.
    const resized = [...styles.matchAll(/\.jira-issues-scroll:has\(> table\[data-resized\]\)\s*\{[^}]*overflow-x:\s*auto/g)];
    expect(resized).toHaveLength(1);
    expect(styles.slice(styles.lastIndexOf('\n@', resized[0].index), resized[0].index)).toMatch(/\n\}/);
  });

  /**
   * The Sessions table's twin of the guard above, plus the fit: its action cell holds `Session actions` and Run's panel, so it must out-rank
   * `.jira-list-row td { overflow: hidden }`, its box may scroll only inside the `@container` block, and its columns must leave the table's `min-width`
   * (1120) at or under the 1150 px a 1440 viewport gives it, so nothing scrolls sideways there. As on the issue table, a resized table is the one
   * exception to the container-query-only scroll: its box scrolls keyed on `data-resized`.
   */
  it('the Sessions table keeps its menus visible and fits a 1440 px viewport', () => {
    const act = styleRules.find((r) => r.selector.includes('.jira-list-act') && /overflow:\s*visible/.test(r.body ?? ''));
    expect(act?.selector).toMatch(/\.jira-list-row\s+td\.jira-list-act/);
    expect(styles).toMatch(/\.jira-list-frame\s*\{\s*container-type:\s*inline-size/);
    const hits = [...styles.matchAll(/\.jira-list-scroll\s*\{[^}]*overflow-x:\s*auto/g)];
    expect(hits).toHaveLength(2);
    expect(styles).toMatch(/@media \(max-width: 700px\) \{\s*\.jira-list-frame \{ container-type: normal \}\s*\.jira-list-scroll \{ overflow-x: auto \}/);
    const at = styles.indexOf('.jira-list-scroll { overflow-x: auto }');
    expect(styles.lastIndexOf('@container (max-width', at)).toBeGreaterThan(styles.indexOf('.jira-list-frame'));
    const min = Number(/\.jira-list-table\s*\{[^}]*min-width:\s*(\d+)px/.exec(styles)?.[1]);
    const widths = [...styles.matchAll(/\.jira-list-table thead th:nth-child\(\d+\)\s*\{\s*width:\s*(\d+)px/g)].map((m) => Number(m[1]));
    expect(widths).toHaveLength(9);
    expect(min).toBeLessThanOrEqual(1150);
    // Ticket is the auto column: it must keep room for a key and a summary at the table's own minimum. 170, not the 210 it was: Open grew 124 → 192 so the split
    // `Open in Desktop` stops overlapping For and an ended row's Reopen + Run fit (ui-verify D13), Where 80 → 88 so `Dashboard` is not clipped (N1), and the table's
    // minimum rose to the 1150 a 1440 viewport gives it — Ticket keeps 176 px there, more as the viewport widens.
    expect(min - widths.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(170);
    // State (column 2) must hold `Waiting for plan approval` whole, or wrap it: never hard-clip.
    expect(widths[0]).toBeGreaterThanOrEqual(190);
    const resized = [...styles.matchAll(/\.jira-list-scroll:has\(> table\[data-resized\]\)\s*\{[^}]*overflow-x:\s*auto/g)];
    expect(resized).toHaveLength(1);
    expect(styles.slice(styles.lastIndexOf('\n@', resized[0].index), resized[0].index)).toMatch(/\n\}/);
  });

  /**
   * GitHub PRs ui-verify (2026-11-06): in a two-up Cards card (~480-520 px inner) the keys must stay at each row's right, as the mock draws them, so Cards' text
   * takes a basis under 320 px (the title wraps instead); Inbox keeps the 320 px rule that never squeezes a title.
   */
  it('lets a Cards row keep its keys beside the text, and Inbox keep its 320 px basis', () => {
    const body = (selector: string): string => styleRules.find((r) => r.selector === selector)?.body ?? '';
    const basis = (text: string): number => Number(/flex:\s*1 1 (\d+)px/.exec(text)?.[1] ?? NaN);
    expect(basis(body('.prs-row-main'))).toBe(320);
    expect(basis(body('.prs-list .prs-row-main'))).toBeLessThan(320);
    expect(basis(body('.prs-list .prs-row-main'))).toBeGreaterThan(0);
  });

  /**
   * The Jira ui-verify fixes that are pure geometry, pinned as the rule text that carries them (jsdom measures nothing; the browser re-measure is the proof):
   * D9 the priority pill carries no push of its own (the card's slot does), so the Detail fact's sits at the left, D16 the deck's crumb is the 12 px ink3
   * line, D19 the setup tree list and its branch can shrink, D20 a skill row stays a row under the phone fold, D21 the add-path field sizes by content there,
   * D18 the launch tiles are one column there.
   */
  it('keeps the Jira ui-verify geometry fixes', () => {
    const body = (selector: string): string => styleRules.find((r) => r.selector === selector)?.body ?? '';
    expect(body('.ui-prio')).not.toMatch(/margin/);
    expect(body('.jira-card-prio-slot')).toMatch(/margin-left:\s*auto/);
    expect(body('.jira-deck-face .jira-card-crumb')).toMatch(/font-size:\s*12px[^}]*color:\s*var\(--ink3\)/);
    expect(body('.jira-setup-trees')).toMatch(/min-width:\s*0/);
    expect(body('.jira-wt-branch')).toMatch(/min-width:\s*0[^}]*text-overflow:\s*ellipsis/);
    expect(body('.jira-setup-skill')).toMatch(/flex-direction:\s*row/);
    expect(styles).toMatch(/@media \(max-width: 700px\) \{ \.jira-setup-add-path \{ flex: 1 1 auto; align-self: stretch \} \}/);
    expect(styles).toMatch(/@media \(max-width: 700px\) \{ \.launch-tiles \{ grid-template-columns: minmax\(0, 1fr\) \} \}/);
    expect(body('.jira-issues-under')).toMatch(/flex:\s*none/);
    expect(body('.jira-issues-age')).toMatch(/flex:\s*none/);
  });

  /**
   * The Jira parent-lanes ui-verify fixes (2026-11-18, D1–D5), pinned as rule text for the same reason: the on-board
   * lane header's right-hand cluster is one wrapping row, not a column that put `Run ▾` on a second line (D1), and under the phone fold it takes its own line
   * so it cannot squeeze the title (D4); a cell tile's count sits beside its name (D2); a List header row's Summary line wraps with a floor under the
   * title, which 116 px of Summary squeezed to 0 (D3); an indented key cell gives its right padding to the indent so a twelve-character key stays whole (D5).
   */
  it('keeps the parent-lanes ui-verify geometry fixes', () => {
    const body = (selector: string): string => styleRules.find((r) => r.selector === selector)?.body ?? '';
    expect(body('.jira-lane-side')).toMatch(/flex-wrap:\s*wrap/);
    expect(body('.jira-lane-side')).not.toMatch(/flex-direction:\s*column/);
    // The second `.jira-lane-side` rule is the one inside the 700 px block (the first is the base rule read above).
    expect(styleRules.filter((r) => r.selector === '.jira-lane-side')[1]?.body).toMatch(/flex:\s*1 1 100%/);
    expect(body('.jira-cell-count')).not.toMatch(/margin-left:\s*auto/);
    expect(body('.jira-issues-lane .jira-issues-summary .jira-issues-flex')).toMatch(/flex-wrap:\s*wrap/);
    const floor = '.jira-issues-lane .jira-issues-summary .jira-issues-title, .jira-issues-lane .jira-issues-summary .jira-issues-label';
    expect(body(floor)).toMatch(/flex:\s*1 1 0;\s*min-width:\s*min\(/);
    expect(body('.jira-issues-summary .jira-lane-tag')).toMatch(/min-width:\s*0[^}]*text-overflow:\s*ellipsis/);
    // D5 retired 2026-11-20: the indent moved from the Key cell to Summary, so every key starts at one edge and Key is a plain 110 px column again.
    expect(styles).not.toMatch(/td\.jira-issues-key\[data-depth/);
    expect(styles).toMatch(/td\.jira-issues-summary\[data-depth='1'\] \{ padding-left: 42px \}/);
    expect(styles).toMatch(/thead th:nth-child\(3\) \{ width: 110px \}/);
  });
});
