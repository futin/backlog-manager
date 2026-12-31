import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  anchorsOf,
  compareTable,
  compareTiers,
  freeProse,
  headlineOf,
  joinWrapped,
  LINKED_WORD_CAP,
  pathTableOf,
  ruleBulletOffenders,
  splitBullets,
  tierOne,
  tierTwo,
  UNLINKED_WORD_CAP,
  wordCount
} from '../helpers/rule-tiers';

/**
 * A `.claude/rules/*.md` file says what to obey for every rule scoped to its `paths:` glob, and is injected into a session the moment it reads a file under
 * that glob (tier two). The code holds the mechanism, and the reason is at the enforcing code or in `docs/subsystems/invariants.md` (tier three).
 * CLAUDE.md keeps only the headline and the link (tier one, loaded by every session). The split is
 * docs/superpowers/specs/2026-09-22-claude-md-three-tiers-design.md, amended by docs/superpowers/specs/2026-11-02-claude-md-floor-design.md: CLAUDE.md now
 * carries only the cross-cutting headlines, a subset of the rule files'; the parsers both tiers are read through are `test/helpers/rule-tiers.ts`.
 *
 * Every property this suite asserts fails silently in production if it breaks: a rule with no `paths:` is loaded into EVERY session at launch (a
 * context-floor increase for all of them, the one failure mode task-35 must never introduce); an anchor that no longer resolves lands the reader at the top
 * of a 3,000-line file; a glob that matches nothing never fires at all and nothing ever says so; detail that creeps back into CLAUDE.md is paid for by
 * every session, chat or headless, and nobody notices a file getting longer; a headline edited on one side only drifts the two tiers apart with no reader
 * positioned to see both. The three tier guards catch the last two: a rule file is bullets and nothing else, each anchored at most once and an unanchored one
 * short; tier one is a subset of tier two — every (anchor, headline) CLAUDE.md states is in a rule file — with one home per anchor, or per headline for an
 * unlinked bullet; a linked CLAUDE.md bullet is a headline and a link, and a bullet without a link — bold-led or plain — is short. Since 2026-11-02 a rule
 * whose files all sit under one fence lives in its rule file alone (docs/superpowers/specs/2026-11-02-claude-md-floor-design.md).
 *
 * The suite reads the files as SOURCE, the way `test/server/csp.test.ts` and `test/guards/compose-env.test.ts` read config files — there is no YAML parser in the
 * dependency tree, and the frontmatter under test is one inline array a parser would hand back verbatim anyway.
 *
 * `ruleFilesIn` still answers `[]` for an absent directory, and one case pins that, but the suite as a whole is no longer vacuous on an empty
 * `.claude/rules/` ON PURPOSE: task-35's pointer design had to stay green in the world where probe P3 came back negative and zero rule files was the right
 * deliverable, whereas under the three tiers a CLAUDE.md that carries linked headlines with no rule file behind them states rules that no session is handed
 * beside the code, and the tier guard says so by name.
 */
const REPO_ROOT = join(__dirname, '..', '..');
const RULES_DIR = join(REPO_ROOT, '.claude', 'rules');
const INVARIANTS_REL = 'docs/subsystems/invariants.md';
const CLAUDE_MD = readFileSync(join(REPO_ROOT, 'CLAUDE.md'), 'utf8');

/**
 * Tier one's line shape, exactly: the headline's bold span, one space, `Why:`, one space, the link, end of bullet. Anything after the link — a clause, a
 * second bold span, a sentence of mechanism — is what the split moved out of CLAUDE.md and what must not come back. Applied to the JOINED bullet, so a
 * headline that wraps at 160 columns compares like one that does not.
 */
const HEADLINE_ONLY = /^- \*\*(.+?)\*\* Why: \[invariants\.md\]\(docs\/subsystems\/invariants\.md#[\w-]+\)$/;


/**
 * Tier one's offenders, from the text of a CLAUDE.md: a linked bullet that is more than a headline and a link, or a bullet with no link — bold-led or plain —
 * over the cap. A function over text so the same predicate runs on the real file and on the fixture that proves it can see all three shapes.
 */
function tierOneOffenders(claudeMd: string): string[] {
  const tiers = tierOne(claudeMd);
  return [
    ...tiers.linked.filter((b) => !HEADLINE_ONLY.test(b.joined)).map((b) => `${b.line}: ${b.joined.slice(0, 80)}`),
    ...[...tiers.unlinked, ...tiers.plain].filter((b) => b.words > UNLINKED_WORD_CAP).map((b) => `${b.line}: ${b.words} words`)
  ];
}

type RuleFile = {
  name: string;
  text: string;
  lines: string[];
};

/**
 * Every `.md` under `.claude/rules/`, or `[]` when the directory is absent. The
 * absent case is the vacuous-pass path and is the reason this is a function over a
 * directory argument rather than a module-level constant: case 6 calls it against a
 * path that deliberately does not exist.
 */
function ruleFilesIn(dir: string): RuleFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => {
      const text = readFileSync(join(dir, name), 'utf8');
      return { name, text, lines: text.split('\n') };
    });
}

const RULES = ruleFilesIn(RULES_DIR);

/**
 * Bytes, not words: the floor is billed in tokens and bytes track them; words would let long identifiers through. The spec suggested 14 KB against an
 * ~11 KB target that assumed fourteen cross-cutting rules; the fence audit kept 38 + 2 (docs/superpowers/decisions/2026-11-02-claude-md-floor-fence-audit.md),
 * which measured 18.4 KB, so the budget is that plus ~1 KB of headroom. Raise it only in a reviewed change — the cheaper move is a rule down a tier,
 * and the first rules to re-check are the 24 the audit kept unverified (its Keep-list section), before any new rule is demoted.
 */
const CLAUDE_MD_BUDGET = 19 * 1024;

/**
 * The frontmatter block, or `null` when the file does not open with one. `null` is
 * the failure case 1 exists for: no frontmatter means no `paths:`, which means the
 * file is loaded at `session_start` in every session.
 */
function frontmatter(file: RuleFile): string | null {
  if (file.lines[0] !== '---') return null;
  const close = file.lines.indexOf('---', 1);
  if (close === -1) return null;
  return file.lines.slice(1, close).join('\n');
}

/** Index of the line after the closing `---`, or 0 when there is no frontmatter. */
function bodyStart(file: RuleFile): number {
  if (file.lines[0] !== '---') return 0;
  const close = file.lines.indexOf('---', 1);
  return close === -1 ? 0 : close + 1;
}

/** The rule file's body — everything after its frontmatter — as one string, the shape the tier parsers take. */
function bodyOf(file: RuleFile): string {
  return file.lines.slice(bodyStart(file)).join('\n');
}

/**
 * The quoted entries of the `paths:` array. The shape written by task-35 is a single
 * inline array — `paths: ["a/**", "b.ts"]` — so this reads that and nothing else: a
 * multi-line YAML list would come back empty and fail case 1 loudly, which is the
 * right outcome for a shape nobody has proved the loader accepts.
 */
function pathsOf(file: RuleFile): string[] {
  const fm = frontmatter(file);
  if (fm === null) return [];
  const line = fm.split('\n').find((l) => l.trimStart().startsWith('paths:'));
  if (!line) return [];
  return [...line.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2]);
}

/**
 * GitHub's heading → anchor rule: lowercase, drop everything that is not a word
 * character, space or hyphen, then spaces to hyphens. Backticks and `.` vanish
 * (`` `pnpm test` `` → `pnpm-test`), and an em dash surrounded by spaces leaves the
 * doubled hyphen the real anchors in CLAUDE.md carry.
 */
function slugify(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s/g, '-');
}

/** Every `##`/`###` heading of `docs/subsystems/invariants.md`, as anchors. */
function invariantAnchors(): Set<string> {
  const text = readFileSync(join(REPO_ROOT, INVARIANTS_REL), 'utf8');
  const anchors = new Set<string>();
  for (const line of text.split('\n')) {
    const m = /^(#{2,3})\s+(.*)$/.exec(line);
    if (m) anchors.add(slugify(m[2]));
  }
  return anchors;
}

/**
 * A `paths:` glob as a regex over repo-relative paths. Hand-rolled because there is
 * no matcher in the dependency tree (`minimatch` is not a direct dependency and pnpm's
 * layout does not expose transitive ones), and because the four shapes the rule files write
 * are the whole grammar: `dir/**`, `dir/*.ts`, a mid-filename star (`dir/watchdog-*.ts`, since 2026-11-02), and a literal path.
 *
 * `**` crosses directory separators, `*` does not — the same distinction the loader
 * itself documents. `dir/**` also matches `dir` itself, so a rule scoped to a
 * directory is not defeated by a glob that only matched its children.
 */
function globToRegExp(pattern: string): RegExp {
  // `dir/**` names the directory and everything under it, so the separator itself is
  // part of the optional tail — otherwise the pattern would fail to match `dir`.
  if (pattern.endsWith('/**')) {
    return new RegExp(`^${escapeLiteral(pattern.slice(0, -3))}(/.*)?$`);
  }
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*';
        i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeLiteral(ch);
    }
  }
  return new RegExp(`^${out}$`);
}

function escapeLiteral(text: string): string {
  return text.replace(/[.+^${}()|[\]\\*?]/g, '\\$&');
}

/**
 * Every file git would carry, repo-relative — the universe case 3 matches globs
 * against.
 *
 * Tracked files PLUS untracked-but-not-ignored ones (`--others
 * --exclude-standard`), which is the honest universe for a repo mid-change:
 * this case asks "does this glob name anything that exists", and a rule added
 * in the same commit as the directory it scopes is the ordinary way a rule
 * arrives (task-45 added `.claude/rules/tracker.md` beside
 * `server/src/tracker/`). Tracked-only made that a red suite until the commit
 * landed — a false negative on the one workflow this guard is most likely to
 * meet, with no matching gain: a typo'd or renamed glob still matches nothing
 * under either universe, and `--exclude-standard` keeps `node_modules` and
 * every other ignored path out.
 */
function trackedFiles(): string[] {
  const args = [['ls-files'], ['ls-files', '--others', '--exclude-standard']];
  const seen = new Set<string>();
  for (const argv of args) {
    for (const line of execFileSync('git', argv, { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n')) {
      if (line !== '') seen.add(line);
    }
  }
  return [...seen];
}

/*
 * The guards below are only as good as the parsers they read the two tiers through, and a parser that produced nothing would match nothing against nothing
 * and pass every guard while asserting exactly zero. So the parsers are pinned first, on strings, with the shapes the real files carry: wrapped bullets,
 * a second bold span inside the mechanism, a `Why:` link on the continuation line.
 */
describe('rule-tiers helpers', () => {
  it('joinWrapped folds continuation lines into one line', () => {
    expect(joinWrapped('- **A\n  b** c\n  d')).toBe('- **A b** c d');
  });

  it('splitBullets starts a bullet at a column-0 dash and ends it at a blank, a heading or the next start', () => {
    const bullets = splitBullets('intro\n- one\n  cont\n- two\n\n- three\n# h\n- four');
    expect(bullets.map((b) => b.raw)).toEqual(['- one\n  cont', '- two', '- three', '- four']);
    expect(bullets.map((b) => b.line)).toEqual([2, 4, 6, 8]);
  });

  it('headlineOf takes the first bold span of a bold-led bullet and nothing else', () => {
    expect(headlineOf('- **A** rest')).toBe('A');
    expect(headlineOf('- **A** and **B**')).toBe('A');
    expect(headlineOf('- plain')).toBeNull();
    expect(headlineOf('- **open')).toBeNull();
    expect(headlineOf('- **`code` and text** x')).toBe('`code` and text');
  });

  it('anchorsOf lists every invariants.md anchor in order', () => {
    expect(anchorsOf(`x ${INVARIANTS_REL}#a-b y ${INVARIANTS_REL}#c_d`)).toEqual(['a-b', 'c_d']);
    expect(anchorsOf('none')).toEqual([]);
  });

  it('wordCount counts whitespace-separated tokens after the dash', () => {
    expect(wordCount('- **A b** c d')).toBe(4);
  });

  it('tierOne reads from ## Invariants to the end of the file and sorts bullets by shape', () => {
    const text = [
      '## Layout',
      `- **Layout** bullet ${INVARIANTS_REL}#x`,
      '## Invariants',
      'intro sentence',
      `- **L** mechanism Why: [invariants.md](${INVARIANTS_REL}#l)`,
      '- **U** short',
      '- plain one',
      '## Conventions',
      `- **C** Why: [invariants.md](${INVARIANTS_REL}#c)`
    ].join('\n');
    const tiers = tierOne(text);
    expect(tiers.linked.map((b) => b.headline)).toEqual(['L', 'C']);
    expect(tiers.unlinked.map((b) => b.headline)).toEqual(['U']);
    expect(tiers.plain.map((b) => b.raw)).toEqual(['- plain one']);
    expect(() => tierOne('no heading here')).toThrow(/no ## Invariants heading/);
  });

  it('freeProse reports a line that is neither heading, bullet start nor continuation', () => {
    expect(freeProse('# h\n\n- **A** x\n  cont\nStray sentence.\n- **B** y', 5)).toEqual([{ line: 9, text: 'Stray sentence.' }]);
  });

  it('compareTiers names what tier one states and tier two lacks, and an anchor homed twice', () => {
    const b = (anchor: string, headline: string) => ({ raw: '', joined: '', headline, anchors: [anchor], words: 0, line: 0 });
    expect(
      compareTiers([b('X', 'H1'), b('Y', 'H2'), b('Y', 'H2')], [{ file: 'a', bullets: [b('X', 'H1'), b('Y', 'H2')] }])
    ).toEqual({ missingInRules: ['Y\tH2'], multiHomed: [] });
    expect(
      compareTiers([b('X', 'H1')], [
        { file: 'a', bullets: [b('X', 'H1')] },
        { file: 'b', bullets: [b('X', 'H1')] }
      ])
    ).toEqual({ missingInRules: [], multiHomed: ['X → a, b'] });
    expect(compareTiers([b('X', 'H1')], [{ file: 'a', bullets: [b('X', 'H1 ')] }])).toEqual({ missingInRules: ['X\tH1'], multiHomed: [] });
  });

  // Tier one is a declared SUBSET of tier two since 2026-11-02 (docs/superpowers/specs/2026-11-02-claude-md-floor-design.md): a subsystem rule lives in
  // its rule file alone, so tier two holding what tier one does not is the normal case, not drift.
  it('compareTiers treats tier one as a subset of tier two', () => {
    const b = (anchor: string, headline: string) => ({ raw: '', joined: '', headline, anchors: [anchor], words: 0, line: 0 });
    expect(compareTiers([b('A', 'Rule A')], [{ file: 'x', bullets: [b('A', 'Rule A'), b('B', 'Rule B')] }])).toEqual({
      missingInRules: [],
      multiHomed: []
    });
  });

  it('compareTiers sees a headline that drifted by one character on the tier-two side', () => {
    const b = (anchor: string, headline: string) => ({ raw: '', joined: '', headline, anchors: [anchor], words: 0, line: 0 });
    expect(compareTiers([b('A', 'Rule A.')], [{ file: 'x', bullets: [b('A', 'Rule A')] }]).missingInRules).toEqual(['A\tRule A.']);
  });

  // An unlinked rule-file bullet has no anchor to be homed by, so one-home keys on its headline — or the same rule pasted into two files would pass.
  it('compareTiers sees an unlinked headline homed in two rule files', () => {
    const [same] = tierTwo('- **Same rule** text');
    expect(compareTiers([], [{ file: 'x', bullets: [same] }, { file: 'y', bullets: [same] }])).toEqual({
      missingInRules: [],
      multiHomed: ['Same rule → x, y']
    });
  });

  it('pathTableOf reads the Rule files table and nothing outside it', () => {
    const doc = [
      '## Commands',
      '| `z.md` | `q/**` |',
      '## Rule files',
      '| Rule file | paths |',
      '| --- | --- |',
      '| `a.md` | `x/**`, `y.ts` |',
      '## Invariants',
      '| `b.md` | `w/**` |'
    ].join('\n');
    expect([...pathTableOf(doc)]).toEqual([['a.md', ['x/**', 'y.ts']]]);
  });

  it('compareTable names a file missing from the table, a row with no file, and globs that differ', () => {
    const table = new Map([['a.md', ['x/**']], ['b.md', ['y/**']]]);
    const rules = new Map([['a.md', ['x/**', 'z.ts']], ['c.md', ['w/**']]]);
    expect(compareTable(table, rules)).toEqual({ missingInTable: ['c.md'], missingOnDisk: ['b.md'], mismatched: ['a.md'] });
    expect(compareTable(rules, new Map(rules))).toEqual({ missingInTable: [], missingOnDisk: [], mismatched: [] });
  });

  it('ruleBulletOffenders allows an unlinked bullet up to the word cap, never two anchors', () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
    const link = (a: string) => `[invariants.md](docs/subsystems/invariants.md#${a})`;
    const bullets = tierTwo(
      [
        `- **Linked** text Why: ${link('a')}`,
        `- **${words(UNLINKED_WORD_CAP)}**`,
        `- **${words(UNLINKED_WORD_CAP + 1)}**`,
        `- **Twice** Why: ${link('a')} and ${link('b')}`
      ].join('\n')
    );
    expect(ruleBulletOffenders(bullets)).toEqual([`3: ${UNLINKED_WORD_CAP + 1} words, no anchor`, '4: Twice cites 2 anchors']);
  });

  // The link is part of what a session loads, so its two tokens (`Why:` and the link itself) count like any other word of the bullet.
  it('ruleBulletOffenders allows a linked bullet up to its own word cap, the Why: link counted', () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
    const why = `Why: [invariants.md](${INVARIANTS_REL}#a)`;
    const bullets = tierTwo([`- **${words(LINKED_WORD_CAP - 2)}** ${why}`, `- **${words(LINKED_WORD_CAP - 1)}** ${why}`].join('\n'));
    expect(LINKED_WORD_CAP).toBe(120);
    expect(bullets.map((b) => b.words)).toEqual([120, 121]);
    expect(ruleBulletOffenders(bullets)).toEqual(['2: 121 words, one anchor']);
  });
});

describe('.claude/rules', () => {
  it('every rule file declares a non-empty paths: list', () => {
    const offenders = RULES.filter((file) => pathsOf(file).length === 0).map((f) => f.name);
    expect(offenders).toEqual([]);
  });

  it('every invariants.md anchor a rule file cites resolves to a heading', () => {
    // Guard the guard: a slugifier that produced nothing would match nothing against
    // nothing and pass this case while asserting exactly zero.
    expect(slugify('Queue wait is not work')).toBe('queue-wait-is-not-work');

    const anchors = invariantAnchors();
    expect(anchors.size).toBeGreaterThan(0);

    const broken: string[] = [];
    for (const file of RULES) {
      const cited = [...file.text.matchAll(/docs\/subsystems\/invariants\.md#([\w-]+)/g)];
      for (const m of cited) {
        if (!anchors.has(m[1])) broken.push(`${file.name} → #${m[1]}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it('every paths: glob matches at least one tracked file today', () => {
    if (RULES.length === 0) return;
    const files = trackedFiles();
    const dead: string[] = [];
    for (const file of RULES) {
      for (const pattern of pathsOf(file)) {
        const re = globToRegExp(pattern);
        if (!files.some((f) => re.test(f))) dead.push(`${file.name} → ${pattern}`);
      }
    }
    expect(dead).toEqual([]);
  });

  it('a rule file is bullets and nothing else, each anchored at most once and an unanchored one short', () => {
    // The failure shapes — a stray paragraph, a long bullet with no link, a bullet with two — are pinned on fixtures by the `freeProse` and
    // `ruleBulletOffenders` cases above; this case is the real tree.
    const offenders: string[] = [];
    for (const file of RULES) {
      const body = bodyOf(file);
      const first = bodyStart(file) + 1;
      for (const prose of freeProse(body, first)) offenders.push(`${file.name}:${prose.line}: ${prose.text.slice(0, 60)}`);
      for (const offender of ruleBulletOffenders(tierTwo(body, first))) offenders.push(`${file.name}:${offender}`);
    }
    expect(offenders).toEqual([]);
  });

  it('every linked CLAUDE.md headline is in its rule file byte-equal, and every rule has one home', () => {
    const one = tierOne(CLAUDE_MD).linked;
    const two = RULES.map((file) => ({
      file: file.name,
      bullets: tierTwo(bodyOf(file), bodyStart(file) + 1).filter((b) => b.headline !== null)
    }));
    expect(compareTiers(one, two)).toEqual({ missingInRules: [], multiHomed: [] });
  });

  // The table is what covers the routes a glob never fires on (`codegraph_explore`, `Write`, `Grep`, `Glob`): a session that edits without reading first
  // learns from CLAUDE.md which rule file to open. A table that drifted from the frontmatter sends it to the wrong one.
  it('the rule-file table and .claude/rules are the same set both ways, globs equal to paths:', () => {
    expect(compareTable(pathTableOf(CLAUDE_MD), new Map(RULES.map((file) => [file.name, pathsOf(file)])))).toEqual({
      missingInTable: [],
      missingOnDisk: [],
      mismatched: []
    });
  });

  // The cap that keeps the floor cut from regrowing: CLAUDE.md fell to the cross-cutting rules on 2026-11-02 because the same-set guard had pulled every
  // rule's headline into it. Hitting this budget means a rule belongs one tier down, in the rule file whose fence covers it.
  it('CLAUDE.md stays under its budget', () => {
    const bytes = Buffer.byteLength(CLAUDE_MD);
    if (bytes > CLAUDE_MD_BUDGET) {
      throw new Error(`CLAUDE.md is ${bytes} B, over its ${CLAUDE_MD_BUDGET / 1024} KB budget — move a rule down a tier into its .claude/rules file; do not compress wording.`);
    }
  });

  it('a linked CLAUDE.md bullet is a headline and a link, and a bullet without a link is short', () => {
    expect(tierOneOffenders(CLAUDE_MD)).toEqual([]);
  });

  it('the tier-one predicate sees trailing mechanism and an over-cap bullet of either unlinked shape, and forgives a wrapped headline', () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
    const fixture = [
      '## Invariants',
      `- **H** Why: [invariants.md](${INVARIANTS_REL}#a)`,
      `- **H2** Why: [invariants.md](${INVARIANTS_REL}#b) More.`,
      '- **H3',
      '  tail** Why:',
      `  [invariants.md](${INVARIANTS_REL}#c)`,
      `- **${words(UNLINKED_WORD_CAP)}**`,
      `- **${words(UNLINKED_WORD_CAP + 1)}**`,
      `- ${words(UNLINKED_WORD_CAP)}`,
      `- ${words(UNLINKED_WORD_CAP + 1)}`
    ].join('\n');
    expect(tierOneOffenders(fixture)).toEqual([
      `3: - **H2** Why: [invariants.md](${INVARIANTS_REL}#b) More.`,
      `8: ${UNLINKED_WORD_CAP + 1} words`,
      `10: ${UNLINKED_WORD_CAP + 1} words`
    ]);
  });

  it('ruleFilesIn answers an empty list for an absent directory', () => {
    expect(ruleFilesIn(join(REPO_ROOT, '.claude', 'rules-does-not-exist'))).toEqual([]);
  });
});
