import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * No text may say that execute labels a tracker issue `in-review` after just any push. Since #834 a `pr` mode execute pushes after every commit and every fix
 * round while it still holds the claim, and the label goes on only after its last push, the one in §8 of `skills/backlog-execute/references/pr-mode.md`. A
 * session that believed the old sentence would label an early push, and the label would keep the next session from taking over the branch that push exists for.
 *
 * The old sentence outlived #834 in several places. The review of #838 (F5) found the copy in the invariants doc and pinned that one file; #1117 then found
 * five more, so this suite reads every description instead of one.
 *
 * It reads paragraphs, not lines, because these files wrap at 160 columns and a phrase can break across two of them. A paragraph that says "the label" without
 * naming it is not seen: write `in-review` or `review <id> on` beside any statement of when it goes on.
 *
 * The quoted paths in the code below, `'docs/subsystems/…'` and `'docs/workflows/…'` included, are also how `scripts/ci-scope.mjs` picks this suite for a
 * docs-only PR, so keep them spelled out.
 */
const REPO_ROOT = join(__dirname, '..', '..');

const SCANNED = ['skills', 'docs', 'agents', '.claude/rules', 'server/src', 'client/src', 'shared', 'scripts', 'test'];
const ROOT_FILES = ['README.md', 'CLAUDE.md'];
const TEXT_FILE = /\.(?:md|mjs|tsx?)$/;

/** Specs and plans say what was true on the day they were written. */
const HISTORY = 'docs/superpowers';

/** The one exception: this suite has to spell the wordings it forbids. */
const SELF = 'test/guards/in-review-push.test.ts';

const LABEL = /\bin-review\b|\breview <id> on\b/;

/** Wordings that mean "whichever push it was". "After the push" is not one of them: beside the push that opens the PR it is right. */
const ANY_PUSH = new RegExp(
  [
    String.raw`\bright after it pushes\b`,
    String.raw`\bafter (?:a|any|every|each) (?:successful )?push\b`,
    String.raw`\b(?:the moment|as soon as|once) (?:pushed work exists|it pushes|the branch is pushed)\b`
  ].join('|'),
  'i'
);

interface Paragraph {
  /** 1-based line the paragraph starts on. */
  line: number;
  text: string;
}

/** The paragraphs of a file, comment leaders stripped and lines joined by one space. An empty line, a `- ` list item and a code fence each end one. */
function paragraphs(content: string): Paragraph[] {
  const found: Paragraph[] = [];
  let open: Paragraph | null = null;
  content.split('\n').forEach((raw, i) => {
    // A `*` counts as a leader only when it stands alone, so a markdown line that opens with `**bold**` keeps its text.
    const text = raw.replace(/^\s*(?:\/\/+|\/\*\*?|\*(?=[\s/]|$))?\s*/, '').trimEnd();
    if (text === '' || text.startsWith('```')) {
      open = null;
    } else if (open === null || text.startsWith('- ')) {
      open = { line: i + 1, text };
      found.push(open);
    } else {
      open.text += ` ${text}`;
    }
  });
  return found;
}

/** The paragraphs of `content` that tie the label to any push, each with the wording that does it. */
function anyPushClaims(content: string): { line: number; wording: string }[] {
  return paragraphs(content).flatMap(({ line, text }) => {
    const wording = LABEL.test(text) ? ANY_PUSH.exec(text)?.[0] : undefined;
    return wording === undefined ? [] : [{ line, wording }];
  });
}

const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8');

function filesUnder(dir: string): string[] {
  return readdirSync(join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === 'node_modules' || rel === HISTORY ? [] : filesUnder(rel);
    return entry.isFile() && TEXT_FILE.test(entry.name) ? [rel] : [];
  });
}

const scannedFiles = () => [...SCANNED.flatMap(filesUnder), ...ROOT_FILES].filter((file) => file !== SELF);

describe('when execute puts the in-review label on', () => {
  it('is never described as after any push', () => {
    const wrong = scannedFiles().flatMap((file) =>
      anyPushClaims(read(file)).map(
        ({ line, wording }) => `${file}:${line} says "${wording}" of the in-review label: say it goes on after the LAST push, the one in pr-mode.md §8`
      )
    );
    expect(wrong).toEqual([]);
  });

  it('is looked for in the skills, the docs and the tests, and not in the old specs and plans', () => {
    const files = scannedFiles();
    expect(files).toEqual(
      expect.arrayContaining([
        'skills/backlog/SKILL.md',
        'docs/subsystems/invariants.md',
        'docs/workflows/ci.md',
        'test/tracker/tracker-review-lift.test.ts'
      ])
    );
    expect(files.filter((file) => file.startsWith(`${HISTORY}/`))).toEqual([]);
    expect(files.length).toBeGreaterThan(500);
  });

  describe('the matcher', () => {
    const wordings = (content: string) => anyPushClaims(content).map(({ wording }) => wording);

    it.each([
      [
        'the sentence SKILL.md had',
        '- `review <id> on|off` sets or clears the `in-review` label.\n  `backlog-execute` in `pr` mode runs `on` right after it pushes, and in `in-place` mode',
        'right after it pushes'
      ],
      ['the sentence the invariants doc had', 'execute sets `in-review` right after a successful push, PR or not.', 'after a successful push'],
      ['the sentence pr-mode.md had', 'the `in-review` label takes over the moment pushed work exists', 'the moment pushed work exists'],
      ['a phrase broken across two comment lines', '// `in-review` is put on by `pr` mode after\n// every push, and taken off', 'after every push'],
      [
        'a phrase broken across two lines of a block comment',
        '/**\n * `review <id> on` runs as soon as\n * the branch is pushed.\n */',
        'as soon as the branch is pushed'
      ]
    ])('reports %s', (_name, content, wording) => {
      expect(wordings(content)).toEqual([wording]);
    });

    it.each([
      ["the PR's own push, by its section", '`in-review` goes on after §8’s push.'],
      ["the PR's own push, in words", '`in-review` goes on right after the push that opens its PR.'],
      ['the phrase about something else', 'The poller reads the branch again after a push.'],
      ['the label and the phrase in two list items', '- `in-review` guards an open PR.\n- CI runs after every push.']
    ])('passes %s', (_name, content) => {
      expect(wordings(content)).toEqual([]);
    });

    it('names the line the paragraph starts on', () => {
      expect(anyPushClaims('# Title\n\nThe `in-review` label\ngoes on after a push.')).toEqual([{ line: 3, wording: 'after a push' }]);
    });
  });

  it('is still stated where a session looks it up', () => {
    expect(read('docs/subsystems/invariants.md')).toContain('after §8’s push');
    const bullet = paragraphs(read('skills/backlog/SKILL.md')).find(({ text }) => text.startsWith('- `review <id> on|off`'));
    expect(bullet?.text).toContain('last push');
  });
});
