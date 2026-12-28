import { parseTickOutcome, tickOutcomesByIssue } from '../../server/src/tracker/tick-outcome';
import type { WriterLookup } from '../../server/src/tracker/trust.util';
import type { GithubComment } from '../../server/src/tracker/github.client';
import { TICK_OUTCOME_MARKER } from '../../shared/types';

/**
 * #835 — a tick's failed outcome, published on the issue so every machine ticking the project reads it. `parseTickOutcome` is the server's half: it turns
 * one comment into the record `mapIssue` spreads onto the row, or `null`. These rows pin what reads as "not a record", above all an outsider's comment —
 * on a public repository anyone can comment, and a forged `failed` would park an item on every machine at once.
 */

const HASH = 'a'.repeat(64);
const NO_WRITERS: WriterLookup = () => undefined;
const writers =
  (verdict: boolean | undefined): WriterLookup =>
  () =>
    verdict;

/** The body `tick.mjs` writes, built by hand here; the tool's own renderer is pinned against this parser by `test/guards/tick-outcome-twin.test.ts`. */
function body(json: Record<string, unknown>, marker = TICK_OUTCOME_MARKER): string {
  return `${marker}\n\n\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\`\n\ntick on me@box recorded execute failed\n`;
}

const RECORD = { v: 1, outcome: 'failed', kind: 'execute', hash: HASH, reason: 'tests red', host: 'me@box', at: '2026-12-18T10:00:00.000Z' };

function comment(over: Partial<GithubComment> = {}): GithubComment {
  return {
    id: 100,
    issue_url: 'https://api.github.com/repos/futin/x/issues/5',
    body: body(RECORD),
    html_url: 'https://github.com/futin/x/issues/5#issuecomment-100',
    user: { login: 'futin' },
    created_at: '2026-12-18T10:00:00Z',
    updated_at: '2026-12-18T10:00:00Z',
    ...over
  };
}

describe('parseTickOutcome', () => {
  it('reads a well-formed record', () => {
    expect(parseTickOutcome(comment(), NO_WRITERS)).toEqual(RECORD);
  });

  it('reads a forgotten record with no hash', () => {
    const forgotten = { v: 1, outcome: 'forgotten', kind: 'execute', reason: '', host: 'me@box', at: '2026-12-18T11:00:00.000Z' };
    expect(parseTickOutcome(comment({ body: body(forgotten) }), NO_WRITERS)).toEqual(forgotten);
  });

  it.each<[string, string]>([
    ['no marker', body(RECORD, '<!-- bm:claim -->')],
    ['no fence', `${TICK_OUTCOME_MARKER}\n\ntick on me@box recorded execute failed\n`],
    ['bad JSON', `${TICK_OUTCOME_MARKER}\n\n\`\`\`json\n{ nope\n\`\`\`\n`],
    ['v: 2', body({ ...RECORD, v: 2 })],
    ['an unknown outcome', body({ ...RECORD, outcome: 'ok' })],
    ['an unknown kind', body({ ...RECORD, kind: 'merge' })],
    ['a hash that is not 64 hex', body({ ...RECORD, hash: 'xyz' })],
    ['an upper-case hash', body({ ...RECORD, hash: 'A'.repeat(64) })],
    ['no at', body({ ...RECORD, at: undefined })],
    ['no host', body({ ...RECORD, host: undefined })],
    ['a JSON array', `${TICK_OUTCOME_MARKER}\n\n\`\`\`json\n[]\n\`\`\`\n`]
  ])('is null for %s', (_label, text) => {
    expect(parseTickOutcome(comment({ body: text }), NO_WRITERS)).toBeNull();
  });

  it('is null for an outsider, and for a member GitHub has not confirmed can write', () => {
    expect(parseTickOutcome(comment({ author_association: 'NONE' }), NO_WRITERS)).toBeNull();
    expect(parseTickOutcome(comment({ author_association: 'CONTRIBUTOR' }), writers(true))).toBeNull();
    expect(parseTickOutcome(comment({ author_association: 'MEMBER' }), writers(undefined))).toBeNull();
    expect(parseTickOutcome(comment({ author_association: 'MEMBER' }), writers(true))).toEqual(RECORD);
    expect(parseTickOutcome(comment({ author_association: 'OWNER' }), writers(false))).toEqual(RECORD);
  });
});

describe('tickOutcomesByIssue', () => {
  it('keeps the newest record per issue, so a forgotten posted after a failed clears it', () => {
    const forgotten = { v: 1, outcome: 'forgotten', kind: 'execute', reason: '', host: 'b@pc', at: '2026-12-18T11:00:00.000Z' };
    const byIssue = tickOutcomesByIssue([comment({ id: 20, body: body(forgotten) }), comment({ id: 10 })], NO_WRITERS);
    expect(byIssue.get(5)).toEqual(forgotten);
  });

  it('keeps issues apart, and an id the suffix rule tells apart (#5 vs #50)', () => {
    const on50 = comment({ id: 30, issue_url: 'https://api.github.com/repos/futin/x/issues/50', body: body({ ...RECORD, reason: 'other' }) });
    const byIssue = tickOutcomesByIssue([comment({ id: 10 }), on50], NO_WRITERS);
    expect(byIssue.get(5)?.reason).toBe('tests red');
    expect(byIssue.get(50)?.reason).toBe('other');
  });

  it('skips a newer comment that is not a record, rather than letting it hide an older one', () => {
    const outsider = comment({ id: 40, author_association: 'NONE', body: body({ ...RECORD, outcome: 'forgotten', hash: undefined }) });
    const byIssue = tickOutcomesByIssue([comment({ id: 10 }), outsider, comment({ id: 50, body: 'LGTM' })], NO_WRITERS);
    expect(byIssue.get(5)).toEqual(RECORD);
  });
});
