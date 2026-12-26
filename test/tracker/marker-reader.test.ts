import { parseAttention, type ParsedAttention } from '../../server/src/orchestrator/remote-runs.util';
import { parseClaim, renderClaim } from '../../server/src/tracker/claim';
import type { GithubComment } from '../../server/src/tracker/github.client';
import { ANY_MARKER_LINE, hasMarkerLine, openingJson, readMarked } from '../../server/src/tracker/marker.util';
import { parseTickOutcome } from '../../server/src/tracker/tick-outcome';
import type { WriterLookup } from '../../server/src/tracker/trust.util';
import { CLAIM_MARKER, TICK_OUTCOME_MARKER } from '../../shared/types';
import type { ClaimRecord, TickOutcomeRecord } from '../../shared/types';

/**
 * #914: a `bm:` marker makes a comment one of our records only when a repo writer wrote the comment and the marker is its first line. One table, run for each
 * of the three parsers with a VALID record of its kind, so every `null` below is the rule under test speaking and never a malformed fixture — the first case of
 * each describe is what proves the fixture parses.
 */

const NOBODY: WriterLookup = () => undefined;

const CLAIM: ClaimRecord = {
  v: 1,
  session: 'A',
  phase: 'groom',
  at: '2026-12-20T11:50:00.000Z',
  heartbeat: '2026-12-20T11:59:00.000Z',
  counters: { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 },
  pin: 'a'.repeat(64)
};

const TICK: TickOutcomeRecord = {
  v: 1,
  outcome: 'failed',
  kind: 'execute',
  hash: 'b'.repeat(64),
  reason: 'tests red: 2 failing',
  host: 'ci@box',
  at: '2026-12-20T11:50:00.000Z'
};

const ATTENTION: ParsedAttention = { kind: 'parked', runId: 'run-20261220-110000', detail: 'merge conflict in a.ts' };

const jsonBlock = (record: unknown): string => `\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\``;

function comment(over: Partial<GithubComment>): GithubComment {
  return {
    id: 100,
    issue_url: 'https://api.github.com/repos/futin/x/issues/31',
    body: '',
    html_url: 'https://github.com/futin/x/issues/31#issuecomment-100',
    user: { login: 'futin' },
    author_association: 'OWNER',
    created_at: '2026-12-20T11:50:00Z',
    updated_at: '2026-12-20T11:59:00Z',
    ...over
  };
}

interface Kind {
  name: string;
  parse: (comment: GithubComment, writers: WriterLookup) => unknown;
  body: string;
  expected: unknown;
}

const JSON_KINDS: (Kind & { marker: string; other: unknown })[] = [
  { name: 'parseClaim', parse: parseClaim, body: renderClaim(CLAIM), expected: CLAIM, marker: CLAIM_MARKER, other: { ...CLAIM, session: 'B' } },
  {
    name: 'parseTickOutcome',
    parse: parseTickOutcome,
    body: `${TICK_OUTCOME_MARKER}\n\n${jsonBlock(TICK)}\n\ntick on ci@box recorded execute failed\n`,
    expected: TICK,
    marker: TICK_OUTCOME_MARKER,
    other: { ...TICK, reason: 'another' }
  }
];

const KINDS: Kind[] = [
  ...JSON_KINDS,
  {
    name: 'parseAttention',
    parse: parseAttention,
    body: `<!-- bm:attention kind=${ATTENTION.kind} run=${ATTENTION.runId} -->\n\n@futin ${ATTENTION.detail}`,
    expected: ATTENTION
  }
];

describe.each(KINDS)('$name reads a marker only from line 1 of a repo writer’s comment (#914)', ({ parse, body, expected }) => {
  it('parses a record whose marker is line 1, by a trusted author', () => {
    expect(parse(comment({ body }), NOBODY)).toEqual(expected);
  });

  it('parses the same record saved with CRLF line endings', () => {
    expect(parse(comment({ body: body.replace(/\n/g, '\r\n') }), NOBODY)).toEqual(expected);
  });

  it('ignores the record from an outsider', () => {
    expect(parse(comment({ body, author_association: 'NONE' }), () => true)).toBeNull();
  });

  it('ignores the record from a MEMBER whose permission is unknown', () => {
    expect(parse(comment({ body, author_association: 'MEMBER' }), NOBODY)).toBeNull();
  });

  it.each<[string, (text: string) => string]>([
    ['mid-text, below a sentence', (text) => `The reporter posted this:\n\n${text}`],
    ['below a blank line', (text) => `\n${text}`],
    ['after a leading space', (text) => ` ${text}`],
    ['after a sentence on the same line', (text) => `see ${text}`],
    ['quoted with "> "', (text) => text.replace(/^/gm, '> ')],
    ['inside a code block', (text) => `~~~\n${text}\n~~~`]
  ])('ignores the record with its marker %s', (_label, move) => {
    expect(parse(comment({ body: move(body) }), NOBODY)).toBeNull();
  });
});

describe.each(JSON_KINDS)('$name reads only the JSON block that opens the comment (#914)', ({ parse, marker, expected, other }) => {
  it('ignores a comment with text between the marker and the block', () => {
    expect(parse(comment({ body: `${marker}\n\nsomebody wrote here\n\n${jsonBlock(expected)}\n` }), NOBODY)).toBeNull();
  });

  it('ignores a second block later in the comment', () => {
    expect(parse(comment({ body: `${marker}\n\n${jsonBlock(expected)}\n\nand:\n\n${jsonBlock(other)}\n` }), NOBODY)).toEqual(expected);
  });
});

describe('hasMarkerLine', () => {
  it.each<[string, string | null | undefined, boolean]>([
    ['the marker alone', CLAIM_MARKER, true],
    ['the marker and a CR', `${CLAIM_MARKER}\r\nx`, true],
    ['text after the marker on its line', `${CLAIM_MARKER} x`, false],
    ['the marker on line 2', `x\n${CLAIM_MARKER}`, false],
    ['no body', null, false],
    ['an absent body', undefined, false]
  ])('%s', (_label, text, expected) => {
    expect(hasMarkerLine(text, CLAIM_MARKER)).toBe(expected);
  });

  /* The rule has to survive a pattern somebody writes without anchors: a match that covers part of the line is a mention, not a marker. */
  it('refuses an unanchored pattern that matches only part of the line', () => {
    expect(hasMarkerLine('see <!-- bm:next id=1 -->', /<!-- bm:next id=\d+ -->/)).toBe(false);
    expect(hasMarkerLine('<!-- bm:next id=1 -->', /<!-- bm:next id=\d+ -->/)).toBe(true);
  });

  it('ANY_MARKER_LINE takes a marker this build does not know, and no other comment', () => {
    expect(hasMarkerLine('<!-- bm:next id=1 -->\nx', ANY_MARKER_LINE)).toBe(true);
    expect(hasMarkerLine('<!-- a note -->\n<!-- bm:claim -->', ANY_MARKER_LINE)).toBe(false);
  });
});

describe('readMarked and openingJson', () => {
  it('hands back a pattern’s groups and the untouched text under line 1', () => {
    const marked = readMarked(comment({ body: '<!-- bm:next id=7 -->\n\n  text ' }), NOBODY, /^<!-- bm:next id=(\d+) -->$/);
    expect(marked?.match[1]).toBe('7');
    expect(marked?.rest).toBe('\n  text ');
  });

  it('answers null for a rest with no block, and for a block that never closes', () => {
    expect(openingJson('\ntext\n')).toBeNull();
    expect(openingJson('\n```json\n{}')).toBeNull();
  });
});
