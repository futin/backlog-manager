import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

/**
 * Checks the reference docs that comments, strings and other docs point at. A path of the overview, of a doc under `docs/subsystems/` or `docs/workflows/`,
 * of a rule file or of the DESIGN doc must be a file, and a section named right after it must be in that doc. A markdown link between two reference docs
 * must resolve to a heading. Renaming a heading or deleting a doc breaks these silently: the reader opens the doc and finds nothing, or lands at its top.
 *
 * A section is `#anchor`, which must be a heading's anchor; `§name`, which must start a heading or a bold lead-in; or a quoted title after a comma, a space
 * or a possessive `'s`, or in parentheses, which reads as `§name`. A `§name` ends at the first `.` `,` `;` `:` `)`, at a blank line or where its comment
 * ends, so end it there: "§Map lists every doc" is read as a section called that. After a DESIGN path, `§` and a number names a numbered heading.
 *
 * Not checked: a path put together from parts or by a template, a doc named without its folder (but for `DESIGN.md`), a section that does not follow a path
 * directly ("§Map of the overview"), and paths into any other folder of `docs/`. Only the first section after a path is read, so in "§8.2/§8.6" the second
 * number is not.
 *
 * The suite reads the files as SOURCE. The quoted file and folder names below are also how `scripts/ci-scope.mjs` picks this suite for a docs-only PR.
 */
const REPO_ROOT = join(__dirname, '..', '..');

/** The folders whose text files are read, recursively. */
const SCANNED = ['server', 'client', 'shared', 'skills', 'scripts', 'agents', 'test', '.github'];

/**
 * The files read at the repo root. A list of what is read, not of what is skipped, so that `.env`, which holds this machine's secrets, is never opened.
 * `.claude/` is listed one level at a time for the same kind of reason: its `worktrees/` holds whole checkouts.
 */
const ROOT_FILE = /^(?:CLAUDE\.md|\.env\.example|Dockerfile|docker-compose[\w.-]*\.ya?ml)$/;

/** A reference in one file that is right although nothing is there, and why. `reference` is spelled as the failure prints it. */
interface Exception {
  file: string;
  reference: string;
  why: string;
}

const EXCEPTIONS: Exception[] = [
  {
    file: 'scripts/ci-scope.test.mjs',
    reference: ['docs', 'subsystems', 'b.md'].join('/'),
    why: 'a made-up changed file in the cases of the suite-selection rule'
  },
  {
    file: 'skills/backlog-execute/tools/low-risk.test.mjs',
    reference: ['.claude', 'rules', 'x.md'].join('/'),
    why: 'a made-up rule file in the list of paths that are never low-risk'
  }
];

/** A doc path in a text, on its 1-based line, and the section named after it: `#anchor` with its `#`, a `§` name or a quoted title without its marks. */
interface DocRef {
  line: number;
  path: string;
  section: string | null;
}

type SourceFile = { file: string; content: string };

/** A doc's text by its repo-relative path, or `null` when there is no such file. */
type DocOf = (rel: string) => string | null;

const DOC_PATH = /(?<![\w-])(?:docs\/(?:overview|(?:subsystems|workflows)\/\w[\w.-]*?)\.md|\.claude\/(?:rules\/\w[\w.-]*?|DESIGN)\.md|DESIGN\.md)(?![\w-])/g;

// Between a path and its section there may be the mark that closes the path. Digits alone after a `#` are an issue number.
const AFTER_PATH = /^[`'"”’)\]]?/;
const HASH_OR_SIGN = /^\s*(?:§([^.,;:)]*)|(#(?!\d+(?![\w-]))[\w-]+))/;
// The title follows the path, or the path's `'s`, after a comma, a parenthesis or a space.
const QUOTED_TITLE = /^[`'"”’)\]]?(?:['’]s)?(?:,\s*|\s*\(\s*|\s+)["“]([^"”]+)["”]/;
const DESIGN_NUMBER = /^\s*§(\d+(?:\.\d+)*)/;

/** `text` without quotes and backticks, each run of whitespace one space. */
const plain = (text: string) => text.replace(/[`'"“”‘’]/g, '').replace(/\s+/g, ' ').trim();

const isDesign = (path: string) => path.endsWith('DESIGN.md');

/** A bare `DESIGN.md` is the one under `.claude/`. */
const fileOf = (path: string) => (path === 'DESIGN.md' ? '.claude/DESIGN.md' : path);

/** The text from `at` to the end of its comment or paragraph, each line break with the comment leader after it read as one space. */
function textAfter(content: string, at: number): string {
  const [first, ...rest] = content.slice(at).split('\n');
  // Code follows a `//` or `#` comment without a blank line between, so there a line without the mark ends the text.
  const mark = /(?:^|\s)(\/\/|#(?=\s))/.exec(content.slice(content.lastIndexOf('\n', at) + 1, at))?.[1];
  const read = [first];
  for (const line of rest) {
    const [lead, leader] = /^\s*(\/\/+|[*#](?=\s|$))?\s*/.exec(line)!;
    const body = line.slice(lead.length);
    if (body === '' || (mark && !leader?.startsWith(mark))) break;
    read.push(body);
  }
  return read.join(' ').split(/\*\/|-->/)[0];
}

function sectionAfter(path: string, after: string): string | null {
  const text = after.replace(AFTER_PATH, '');
  const number = isDesign(path) ? DESIGN_NUMBER.exec(text) : null;
  if (number) return number[1];
  const marked = HASH_OR_SIGN.exec(text);
  if (marked) return marked[2] ?? plain(marked[1]);
  // A path that is a whole string in double quotes is followed by the next string of its list or command, which is no title.
  const title = /^"[,\s]/.test(after) ? null : QUOTED_TITLE.exec(after);
  // An ellipsis marks a title cut short; the start of a name is what has to match.
  return title && plain(title[1]).replace(/\s*(?:…|\.{3})$/, '');
}

/** Every doc path in a text, each with the section named right after it. A glob or a template is no path. */
function docRefs(content: string): DocRef[] {
  return [...content.matchAll(DOC_PATH)].map((m) => ({
    line: content.slice(0, m.index).split('\n').length,
    path: m[0],
    section: sectionAfter(m[0], textAfter(content, m.index + m[0].length))
  }));
}

/** `markdown` with the lines of its code fences, and the fences, left empty. Line numbers stay. */
function outsideFences(markdown: string): string {
  let open: string | null = null;
  return markdown
    .split('\n')
    .map((line) => {
      const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
      if (open === null) {
        if (!fence) return line;
        open = fence[1];
      } else if (fence && fence[1].startsWith(open) && fence[2].trim() === '') {
        open = null;
      }
      return '';
    })
    .join('\n');
}

/** `text` with each markdown link read as its label, which is what a reader sees and what GitHub builds an anchor from. */
const unlinked = (text: string) => text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');

function headings(markdown: string): string[] {
  return [...outsideFences(markdown).matchAll(/^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*\r?$/gm)].map((m) => unlinked(m[1]));
}

/** GitHub's heading to anchor rule, as `slugify` in `claude-rules.test.ts`. */
const slugify = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s/g, '-');

/** What a `§` name may point at: the text of each heading, and of each bold lead-in at the start of a line or a list item, outside code fences. */
function sectionNames(markdown: string): string[] {
  const leadIns = outsideFences(markdown).matchAll(/^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?\*\*(?=\S)((?:(?!\*\*|\n[ \t]*\r?\n)[^])+)\*\*/gm);
  return [...headings(markdown), ...[...leadIns].map((m) => unlinked(m[1]))].map(plain);
}

/** Whether a `§` name is the start of one of `names`, ending where a word ends there; case is ignored. */
function namesSection(section: string, names: string[]): boolean {
  const start = section.toLowerCase();
  return start !== '' && names.some((name) => name.toLowerCase().startsWith(start) && !/^\w/.test(name.slice(start.length)));
}

/** Whether a heading of the DESIGN doc carries this number: `8.9` is neither `8.90` nor `8.9.1`. */
function hasNumber(markdown: string, number: string): boolean {
  const start = new RegExp(`^${number.replace(/\./g, '\\.')}(?!\\w|\\.\\d)`);
  return headings(markdown).some((heading) => start.test(heading));
}

function hasSection(markdown: string, path: string, section: string): boolean {
  if (section.startsWith('#')) return headings(markdown).map(slugify).includes(section.slice(1));
  if (isDesign(path) && /^\d+(\.\d+)*$/.test(section)) return hasNumber(markdown, section);
  return namesSection(section, sectionNames(markdown));
}

/** A reference as a failure prints it, and as an exception spells it. */
function spell({ path, section }: DocRef): string {
  if (section === null) return path;
  return section.startsWith('#') ? `${path}${section}` : `${path} §${section}`;
}

/** The documents whose markdown links to one another are checked. */
const REFERENCE_DOC =
  /^(?:README\.md|CLAUDE\.md|docs\/(?:overview|(?:subsystems|workflows)\/[^/]+)\.md|\.claude\/(?:DESIGN|rules\/[^/]+)\.md)$/;

/**
 * The `#anchor` links of one reference doc that lead nowhere. A target is read from the linking file's folder, and failing that from the repo root, which is
 * how the rule files and CLAUDE.md spell `invariants.md`. A target that is another kind of document is not this suite's.
 */
function deadLinks({ file, content }: SourceFile, docOf: DocOf): { read: number; dead: { line: number; reference: string }[] } {
  const dead: { line: number; reference: string }[] = [];
  let read = 0;
  outsideFences(content)
    .split('\n')
    .forEach((text, index) => {
      // A code span is emptied first: a link written inside one is a sample.
      for (const [, target, anchor] of text.replace(/`[^`]*`/g, '``').matchAll(/\]\(([^()\s#]*)#([^()\s]*)\)/g)) {
        if (/^[a-z][a-z+.-]*:/i.test(target)) continue;
        const near = target === '' ? file : posix.normalize(posix.join(posix.dirname(file), target));
        const rel = docOf(near) === null && REFERENCE_DOC.test(target) ? target : near;
        if (!REFERENCE_DOC.test(rel)) continue;
        read++;
        const markdown = docOf(rel);
        if (markdown === null || !headings(markdown).map(slugify).includes(anchor)) {
          dead.push({ line: index + 1, reference: `${target}#${anchor}` });
        }
      }
    });
  return { read, dead };
}

/** What leads nowhere in `files` and in the links of `linked`, how many paths and links were read, and the exceptions that excused nothing. */
function check(files: SourceFile[], linked: SourceFile[], docOf: DocOf, exceptions: Exception[]) {
  const used = new Set<Exception>();
  const dead = new Set<string>();
  let read = 0;
  let links = 0;
  const report = (file: string, line: number, reference: string) => {
    const exception = exceptions.find((e) => e.file === file && e.reference === reference);
    if (exception) used.add(exception);
    else dead.add(`${file}:${line} ${reference}`);
  };
  for (const { file, content } of files) {
    for (const ref of docRefs(content)) {
      read++;
      const markdown = docOf(fileOf(ref.path));
      if (markdown === null) report(file, ref.line, ref.path);
      else if (ref.section !== null && !hasSection(markdown, ref.path, ref.section)) report(file, ref.line, spell(ref));
    }
  }
  for (const source of linked) {
    const found = deadLinks(source, docOf);
    links += found.read;
    for (const { line, reference } of found.dead) report(source.file, line, reference);
  }
  return { read, links, dead: [...dead], unused: exceptions.filter((e) => !used.has(e)) };
}

/** The entries of one folder, or none when it is absent. */
const entriesOf = (dir: string) => (existsSync(join(REPO_ROOT, dir)) ? readdirSync(join(REPO_ROOT, dir), { withFileTypes: true }) : []);

const readRel = (file: string): SourceFile => ({ file, content: readFileSync(join(REPO_ROOT, file), 'utf8') });

/** The markdown files directly in one folder. */
const markdownIn = (dir: string) =>
  entriesOf(dir)
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => (dir === '' ? e.name : `${dir}/${e.name}`));

/** Every text file read for doc paths. A file with a NUL byte is no text. */
function scannedFiles(): SourceFile[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of entriesOf(dir)) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isFile()) found.push(rel);
      else if (entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'dist'].includes(entry.name)) walk(rel);
    }
  };
  SCANNED.forEach(walk);
  found.push(...readdirSync(REPO_ROOT).filter((name) => ROOT_FILE.test(name)));
  found.push(...markdownIn('.claude'), ...markdownIn(join('.claude', 'rules')));
  return found.map(readRel).filter(({ content }) => !content.includes('\0'));
}

/** Every reference doc, for the links between them. */
function referenceDocs(): SourceFile[] {
  const folders = ['docs', join('docs', 'subsystems'), join('docs', 'workflows'), '.claude', join('.claude', 'rules')];
  return ['CLAUDE.md', 'README.md', ...folders.flatMap(markdownIn)].filter((file) => REFERENCE_DOC.test(file)).map(readRel);
}

const readDoc: DocOf = (rel) => (existsSync(join(REPO_ROOT, rel)) ? readRel(rel).content : null);

// The fixtures' paths are built from parts, because this file is scanned too.
const doc = (name: string) => ['docs', 'subsystems', `${name}.md`].join('/');
const A = doc('a');
const B = doc('b');
const INVARIANTS = doc('invariants');
const DESIGN = ['DESIGN', 'md'].join('.');
const CLAUDE_DESIGN = ['.claude', DESIGN].join('/');

/** A `DocOf` over made-up docs. */
const docsOf = (docs: Record<string, string>): DocOf => (rel) => docs[rel] ?? null;
const sectionsOf = (content: string) => docRefs(content).map((ref) => ref.section);
/** The dead references of one made-up source file against made-up docs. */
const deadIn = (content: string, docs: Record<string, string>) => check([{ file: 'x.ts', content }], [], docsOf(docs), []).dead;

describe('doc paths and section names', () => {
  it('a path in a line comment, in a string and in a block comment is read, with its line', () => {
    const workflow = ['docs', 'workflows', 'ci.md'].join('/');
    const overview = ['docs', 'overview.md'].join('/');
    const rule = ['.claude', 'rules', 'board.md'].join('/');
    const text = `// see ${A}\nconst doc = '${workflow}';\n/**\n * Why: \`${overview}\`, ${rule}\n * and ${CLAUDE_DESIGN} or ${DESIGN}\n */\n`;
    expect(docRefs(text)).toEqual(
      [[1, A], [2, workflow], [4, overview], [4, rule], [5, CLAUDE_DESIGN], [5, DESIGN]].map(([line, path]) => ({ line, path, section: null }))
    );
  });

  it('a glob, a template and a bare folder are no reference', () => {
    expect(docRefs([doc('*'), doc('usage-*'), doc('${name}'), doc('<name>'), 'docs/subsystems/', `${A}x`, `my${A}`].join('\n'))).toEqual([]);
  });

  it('a missing doc is reported as file:line path, whatever section it names', () => {
    const files = [{ file: 'server/x.ts', content: `\n// ${A} and\n// ${B} §Gone.\n` }];
    expect(check(files, [], docsOf({ [A]: '' }), []).dead).toEqual([`server/x.ts:3 ${B}`]);
    expect(deadIn(`// ${DESIGN}`, { [CLAUDE_DESIGN]: '' })).toEqual([]);
  });

  it('an #anchor must be a heading’s, never a lead-in’s, and an issue number is no anchor', () => {
    const content = `// ${A}#first-part`;
    expect(deadIn(content, { [A]: '# A\n\n## First part\n' })).toEqual([]);
    expect(deadIn(content, { [A]: '##### First part\n' })).toEqual([]);
    expect(deadIn(content, { [A]: '## [First](b.md) part\n' })).toEqual([]);
    expect(deadIn(content, { [A]: '# A\n\n**First part** is bold.\n' })).toEqual([`x.ts:1 ${A}#first-part`]);
    expect(sectionsOf(`// ${A} #376\n// ${A}#2-steps`)).toEqual([null, '#2-steps']);
  });

  it('a § name passes for a heading and a bold lead-in, up to a word’s end', () => {
    const content = `// ${A} §First part`;
    expect(deadIn(content, { [A]: '## First part\n' })).toEqual([]);
    expect(deadIn(content, { [A]: '- **first Part, and why.** Text\n' })).toEqual([]);
    expect(deadIn(content, { [A]: '```\n## First part\n```\n' })).toEqual([`x.ts:1 ${A} §First part`]);
    expect(deadIn(`// ${A} §Plug.`, { [A]: '## Plugin trim\n' })).toEqual([`x.ts:1 ${A} §Plug`]);
    for (const end of ['.', ', then', '; x', ': x', ')', '\n\nmore', '\n *\n * more', ' */\nexport']) {
      expect([end, sectionsOf(` * \`${A}\` §First part${end}`)]).toEqual([end, ['First part']]);
    }
  });

  it('a § name wrapped over comment lines reads as one, and a // comment’s name ends before the code below it', () => {
    expect(sectionsOf(` * asked in \`${A}\` §Which account\n * a session belongs to. Accounts`)).toEqual(['Which account a session belongs to']);
    expect(sectionsOf(`  // ${A}\n  // §Which account\n  // a session, x`)).toEqual(['Which account a session']);
    expect(sectionsOf(`  go(); // ${A} §First part\n  stop();`)).toEqual(['First part']);
    expect(sectionsOf(`# ${A} §First part\nexit 0`)).toEqual(['First part']);
  });

  it('a number after a DESIGN path must be a numbered heading', () => {
    const content = `// ${DESIGN} §8.9.1 and ${CLAUDE_DESIGN} §8.9.1.`;
    expect(deadIn(content, { [CLAUDE_DESIGN]: '### 8.9 Jira\n#### 8.9.1 Board\n' })).toEqual([]);
    expect(deadIn(content, { [CLAUDE_DESIGN]: '### 8.9 Jira\n' })).toEqual([`x.ts:1 ${DESIGN} §8.9.1`, `x.ts:1 ${CLAUDE_DESIGN} §8.9.1`]);
    expect(deadIn(`// ${DESIGN} §8.9`, { [CLAUDE_DESIGN]: '### 8.90 Other\n#### 8.9.1 Board\n' })).toEqual([`x.ts:1 ${DESIGN} §8.9`]);
    expect(deadIn(`// ${DESIGN} §2`, { [CLAUDE_DESIGN]: '## 2. Color\n' })).toEqual([]);
  });

  it('a markdown link between reference docs must resolve to a heading of its target', () => {
    const docs = { [A]: '## Here\n```\n## Fenced\n```\n', [INVARIANTS]: '## Kept\n' };
    const links = (file: string, content: string) => check([], [{ file, content }], docsOf({ ...docs, [file]: content }), []).dead;
    expect(links(B, '[x](invariants.md#gone)')).toEqual([`${B}:1 invariants.md#gone`]);
    expect(links(B, '[x](invariants.md#kept) [y](a.md#here)')).toEqual([]);
    expect(links('CLAUDE.md', `[x](${INVARIANTS}#kept)`)).toEqual([]);
    expect(links(['.claude', 'rules', 'x.md'].join('/'), `[x](${INVARIANTS}#gone)`)).toHaveLength(1);
    expect(links(B, '## Here\n\n[x](#here) [y](#there)')).toEqual([`${B}:3 #there`]);
    expect(links(B, '[x](a.md#fenced)')).toEqual([`${B}:1 a.md#fenced`]);
    expect(links(B, '[x](gone.md#here)')).toEqual([`${B}:1 gone.md#here`]);
    expect(links(B, '`[x](#sample)`\n```\n[x](#sample)\n```\n[y](../../skills/z.md#a) [z](https://example.org/p#a)')).toEqual([]);
  });

  it('a quoted title after a comma, a space, a possessive or in parentheses names a section, and other quotes name none', () => {
    expect(sectionsOf(`// ${A}, "First part"\n\n// \`${A}\` ("First part").`)).toEqual(['First part', 'First part']);
    expect(sectionsOf(`// ${A},\n// "First\n// part" says so`)).toEqual(['First part']);
    expect(sectionsOf(` * ${A} (\n * "First part")`)).toEqual(['First part']);
    expect(sectionsOf(`// ${A} "First part"\n\n// \`${A}\` "First part"`)).toEqual(['First part', 'First part']);
    expect(sectionsOf(`// ${A}'s "First part"\n\n// \`${A}\`’s\n// "First part"`)).toEqual(['First part', 'First part']);
    // A title cut short with an ellipsis is the start of the name.
    expect(sectionsOf(`// ${A} "First part…"\n\n// ${A}, "First part..."`)).toEqual(['First part', 'First part']);
    expect(sectionsOf(`// ${A} says "x"\n\n["${A}", "${B}"]\n\ncp "${A}" "there"`)).toEqual([null, null, null, null]);
    expect(deadIn(`// ${A}, "Gone"`, { [A]: '## First part\n' })).toEqual([`x.ts:1 ${A} §Gone`]);
  });

  it('an exception excuses one reference in one file, and one that excuses nothing is reported', () => {
    const made = { file: 'test/one.test.ts', reference: A, why: 'made up' };
    const files = [
      { file: 'test/one.test.ts', content: `'${A}'\n'${B}'` },
      { file: 'test/two.test.ts', content: `'${A}'` }
    ];
    expect(check(files, [], docsOf({}), [made])).toEqual({ read: 3, links: 0, dead: [`test/one.test.ts:2 ${B}`, `test/two.test.ts:1 ${A}`], unused: [] });
    expect(check(files, [], docsOf({ [A]: '', [B]: '' }), [made])).toEqual({ read: 3, links: 0, dead: [], unused: [made] });
  });

  it('reads .env.example and no other .env file, every scanned root, nothing under .claude/worktrees/, and the references and links the tree holds', () => {
    // On a list of names, because CI and a fresh worktree have no `.env` for the walk below to leave out.
    const rootNames = ['.env', '.env.local', '.env.example', '.env.example.bak'];
    expect(rootNames.filter((name) => ROOT_FILE.test(name))).toEqual(['.env.example']);
    const files = scannedFiles();
    const names = files.map(({ file }) => file);
    expect(names.filter((name) => posix.basename(name).startsWith('.env'))).toEqual(['.env.example']);
    expect(names.filter((name) => name.startsWith('.claude/worktrees/'))).toEqual([]);
    // One known file for each root, so that a root dropped from the scan cannot hide behind the floor below.
    expect(names).toEqual(
      expect.arrayContaining([
        'server/src/main.ts',
        'client/src/main.tsx',
        'shared/types.ts',
        'skills/backlog/tools/backlog.mjs',
        'scripts/ci-scope.mjs',
        'agents/backlog-reviewer.md',
        'test/guards/claude-rules.test.ts',
        '.github/workflows/ci.yml',
        'CLAUDE.md',
        'Dockerfile',
        'docker-compose.yml',
        CLAUDE_DESIGN,
        '.claude/rules/board.md'
      ])
    );
    // A scan that reads nothing would pass the case below, and so would a link check that reads no doc.
    const { read, links } = check(files, referenceDocs(), readDoc, EXCEPTIONS);
    expect(read).toBeGreaterThan(300);
    expect(links).toBeGreaterThan(50);
  });

  it('every doc path names a doc, every section after one is in it, and every anchored link resolves', () => {
    const { dead, unused } = check(scannedFiles(), referenceDocs(), readDoc, EXCEPTIONS);
    expect(dead).toEqual([]);
    // An exception that excuses nothing any more is deleted.
    expect(unused).toEqual([]);
  });
});
