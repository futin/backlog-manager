import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Source guard (#1066), in the shape `skill-plugin-root.test.ts` uses: read the skills' text, assert on it.
 *
 * git looks a short name up in `refs/tags/` before `refs/heads/`. So beside a tag that shares an item branch's name, `git merge --no-ff backlog/<id>` merges
 * the TAG, and when the tag's commit is already in the base it prints `Already up to date.` and exits 0: the item is recorded merged and its work is not in the
 * base. A range (`<base>..execute/<id>`) or a diff beside the tag comes back empty the same way, which reads as "this branch holds nothing". The full
 * `refs/heads/…` has one meaning. Nothing else fails when a short name comes back — every repository without such a tag behaves the same — so the text is
 * what has to be checked.
 *
 * What it reads: every `.md` under `skills/`, its fenced lines and its inline code spans (a span that wraps over a line end included), and the one command
 * the Runs page prints for a person to copy. What it flags: a git command whose subcommand takes a revision and resolves a short name tag-first (`SUBCOMMANDS`)
 * and which names `backlog/<…>`, `execute/<…>` or `groom/<…>` with no `refs/heads/` or `origin/` in front. `branch`, `push` and `worktree add` are not on the
 * list on purpose: `branch` only ever looks for a branch, and a push of an ambiguous name is refused aloud rather than answered from the tag.
 */
const ROOT = join(__dirname, '..', '..');
const SKILLS_DIR = join(ROOT, 'skills');
const RUN_DETAIL = 'client/src/components/runs/RunDetail.tsx';

/** `merge-base` stands before `merge` only for the reader: the lookahead in `GIT_CALL` already keeps one from matching as the other. */
const SUBCOMMANDS = ['merge-base', 'merge', 'log', 'diff', 'rev-list', 'rev-parse', 'rebase', 'cherry-pick'];

/** The lines that keep the short name, each with its reason. */
const EXCEPTIONS: { file: string; command: string; why: string }[] = [
  {
    file: 'skills/backlog-orchestrate/references/rationale.md',
    command: 'git -C "$PWD" merge --no-ff --no-edit backlog/<id>',
    why: 'quotes, word for word, what the runs of September 2026 issued'
  }
];

const GIT_CALL = new RegExp(String.raw`(?<![\w./-])git\s+(?:-[Cc]\s+(?:"[^"]*"|\S+)\s+)*(?:${SUBCOMMANDS.join('|')})(?=\s)([^;&|]*)`, 'g');
/** An inline span often leaves the `git` out: `rev-list a..b` is the same command to the session that types it. */
const BARE_CALL = new RegExp(String.raw`^(?:${SUBCOMMANDS.join('|')})(?=\s)([^;&|]*)`, 'g');
/** A `/` in front is `refs/heads/`, `origin/` or a directory; a word character or `-` in front is another name (`_base-…`). */
const SHORT_BRANCH = /(?<![\w/-])(?:backlog|execute|groom)\/</;

/** Whether `command` hands git the short name of an item branch. */
function namesShortBranch(command: string, inline = false): boolean {
  const text = command
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(\s-m )(?:"[^"]*"|'[^']*')/g, '$1""');
  const calls = [...text.matchAll(GIT_CALL), ...(inline ? text.matchAll(BARE_CALL) : [])];
  // Behind ` -- ` git reads paths, never revisions.
  return calls.some((m) => SHORT_BRANCH.test(m[1].split(' -- ')[0]));
}

interface Piece {
  line: number;
  text: string;
  inline: boolean;
}

/** The fenced lines of a markdown text and its inline code spans, with their 1-based line numbers. */
function codeOf(markdown: string): Piece[] {
  const pieces: Piece[] = [];
  const prose: string[] = [];
  let fence: string | null = null;
  let continued: Piece | null = null;
  markdown.split('\n').forEach((text, i) => {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence === null && mark) {
      fence = mark[1];
      prose.push('');
    } else if (fence !== null) {
      prose.push('');
      if (mark && mark[1].startsWith(fence) && mark[2].trim() === '') {
        fence = null;
        continued = null;
        return;
      }
      // A line ending in `\` goes on in the next one, so the two are one command.
      const piece: Piece = continued ?? { line: i + 1, text: '', inline: false };
      piece.text += ` ${text.replace(/\\$/, '')}`;
      if (continued === null) pieces.push(piece);
      continued = text.endsWith('\\') ? piece : null;
    } else prose.push(text);
  });
  // Per paragraph, so one unpaired backtick cannot turn the rest of the file inside out.
  let at = 1;
  for (const paragraph of prose.join('\n').split(/(\n[ \t]*\n)/)) {
    for (const m of paragraph.matchAll(/(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g)) {
      pieces.push({ line: at + paragraph.slice(0, m.index).split('\n').length - 1, text: m[2], inline: true });
    }
    at += paragraph.split('\n').length - 1;
  }
  return pieces;
}

function markdownUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const full = join(dir, d.name);
    if (d.isDirectory()) return d.name === 'fixtures' || d.name === 'node_modules' ? [] : markdownUnder(full);
    return d.name.endsWith('.md') ? [full] : [];
  });
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

function offendersIn(markdown: string): { line: number; command: string }[] {
  return codeOf(markdown)
    .filter((p) => namesShortBranch(p.text, p.inline))
    .map((p) => ({ line: p.line, command: oneLine(p.text) }));
}

describe('a git command names an item branch by its full ref', () => {
  it.each([
    ['git merge --no-ff backlog/<id>'],
    ['git -C "<base tree>" merge --no-ff --no-edit backlog/<id>'],
    ['git merge --no-ff -m "Merge backlog/<n>: x" backlog/<n>'],
    ['git rev-list --count <base>..execute/<id>'],
    ['git -C <root> rev-list --count <base>..groom/<id>'],
    ['git -C "$PWD" diff --name-only refs/heads/<base>...backlog/<id> | sort > "<dir>/verify/<id>.branch-paths"'],
    ['cd <tree> && git log --oneline backlog/<id>'],
    ['git merge-base <base> execute/<id>']
  ])('flags %s', (command) => {
    expect(namesShortBranch(command)).toBe(true);
  });

  it.each([
    ['git merge --no-ff refs/heads/backlog/<id>'],
    ['git merge --no-ff -m "Merge backlog/<n>: x" refs/heads/backlog/<n>'],
    ['git -C "$PWD" branch -D backlog/<id>'],
    ['git merge --no-edit origin/execute/<id>'],
    ['git -C <root> worktree add <root>/.worktrees/execute-<id> -b execute/<id> origin/<base>'],
    ['git push -u origin backlog/<n>'],
    ['git diff HEAD -- backlog/<section>/open'],
    ['orchestrate.mjs merge-check backlog/<id>']
  ])('lets %s pass', (command) => {
    expect(namesShortBranch(command)).toBe(false);
  });

  it('reads an inline span without its `git`, but a fenced line only from a `git` word on', () => {
    expect(namesShortBranch('rev-list origin/execute/<id> --not execute/<id>', true)).toBe(true);
    expect(namesShortBranch('rev-list origin/execute/<id> --not execute/<id>')).toBe(false);
  });

  it('finds a fenced line, a continued one and a span that wraps, each at its own line', () => {
    const text = [
      'Run `git merge',
      '--no-ff backlog/<id>` by hand.',
      '',
      '   ```bash',
      '   git status',
      '   git rev-list a \\',
      '     --not execute/<id>',
      '   ```',
      '',
      'An unpaired ` here.',
      '',
      'Then `git log groom/<id>`.'
    ].join('\n');
    expect(offendersIn(text)).toEqual([
      { line: 6, command: 'git rev-list a --not execute/<id>' },
      { line: 1, command: 'git merge --no-ff backlog/<id>' },
      { line: 12, command: 'git log groom/<id>' }
    ]);
  });

  it('holds for every skill text, the listed exceptions aside', () => {
    const files = markdownUnder(SKILLS_DIR);
    expect(files.length).toBeGreaterThan(11);
    const found = files.flatMap((file) =>
      offendersIn(readFileSync(file, 'utf8')).map((o) => ({ file: relative(ROOT, file).split('\\').join('/'), ...o }))
    );
    const excepted = (o: { file: string; command: string }): boolean => EXCEPTIONS.some((e) => e.file === o.file && e.command === o.command);
    expect(found.filter((o) => !excepted(o)).map((o) => `${o.file}:${o.line}: ${o.command}`)).toEqual([]);
    // An exception nothing matches any more would let the next short name in that file through unread.
    expect(EXCEPTIONS.filter((e) => !found.some((o) => o.file === e.file && o.command === e.command))).toEqual([]);
  });

  it('holds for the command the Runs page prints', () => {
    // The branch is a JSX expression there; it stands for the branch name, so it is read as one.
    const commands = [...readFileSync(join(ROOT, RUN_DETAIL), 'utf8').matchAll(/<code className="run-detail-branch-cmd">(.*?)<\/code>/g)].map((m) =>
      m[1].replace(/\{row\.branch \?\? `backlog\/\$\{row\.id\}`\}/, 'backlog/<id>')
    );
    expect(commands).toEqual([expect.stringMatching(/^git merge .*backlog\/<id>$/)]);
    expect(commands.filter((c) => namesShortBranch(c))).toEqual([]);
  });
});
