import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

/**
 * Source guard (#1027): nothing that lists branches asks git for `%(refname:short)`.
 *
 * `:short` is the shortest name that is not AMBIGUOUS, not the branch's name. Beside a tag `release` the branch `release` comes back as `heads/release`, so a
 * list built from it offers a name no branch check accepts, and a comparison against it answers "not there" for a branch that is. `%(refname:lstrip=2)` is the
 * name as `refs/heads/` holds it, whatever else exists.
 *
 * Behaviour cannot be the guard: a call with `:short` is right in every repository that has no tag named like a branch, which is every fixture but the one
 * nobody wrote. So this reads the source, and it parses it, because the comments that explain the rule spell the atom too. Every string is read, not only the
 * arguments of a `for-each-ref` or a `branch --format`, so a format kept in a constant is caught as well.
 */

const ROOT = join(__dirname, '..', '..');
const ATOM = 'refname:short';

/** The one exception: the skill suites' fixture library, whose repositories hold no tag. */
const EXCEPTIONS = new Set(['skills/backlog-orchestrate/tools/orchestrate-test-lib.mjs']);

/** The lines of `source` whose string or template text holds the atom. */
function shortNames(source: string): number[] {
  const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && node.text.includes(ATOM)) {
      lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

function sources(): string[] {
  const under = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && /\.(ts|mjs)$/.test(e.name))
      .map((e) => relative(ROOT, join(e.parentPath, e.name)));
  const tools = readdirSync(join(ROOT, 'skills'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && readdirSync(join(ROOT, 'skills', e.name)).includes('tools'))
    .flatMap((e) => under(join('skills', e.name, 'tools')));
  return [...under(join('server', 'src')), ...tools];
}

describe('a listed branch name', () => {
  it('is never git’s ambiguity-dependent short form', () => {
    const read = sources();
    // The two files the defect was in: a walk that missed either would be green for the wrong reason.
    expect(read).toEqual(expect.arrayContaining(['server/src/agents/orchestrate-args.service.ts', 'skills/backlog-orchestrate/tools/orchestrate.mjs']));
    const hits = read.filter((f) => !EXCEPTIONS.has(f)).flatMap((f) => shortNames(readFileSync(join(ROOT, f), 'utf8')).map((line) => `${f}:${line}`));
    expect(hits).toEqual([]);
  });

  it('is found in every spelling of a format, and not in a comment', () => {
    expect(shortNames("run(['for-each-ref', '--format=%(refname:short)', 'refs/heads/']);")).toEqual([1]);
    expect(shortNames('const FORMAT = `%(refname:short)`;\nrun(["branch", `--format=%(refname:short)${x}`]);')).toEqual([1, 2]);
    expect(shortNames("// never `%(refname:short)`\nrun(['branch', '--format=%(refname:lstrip=2)']);")).toEqual([]);
  });
});
