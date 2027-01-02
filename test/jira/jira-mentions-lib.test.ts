/**
 * @jest-environment jsdom
 */
import { accessPhrase } from '../../client/src/lib/jira-boards';
import {
  askedAge,
  checkedAge,
  draftState,
  excerptParts,
  failureOfMentions,
  isJiraMentionsPayload,
  mentionCards,
  mentionMarkText,
  mentionRows,
  mentionsBand,
  mentionsCheckGate,
  mentionsWriteFailure,
  readJiraMentions,
  replyMarkdown,
  replyTo,
  type JiraMentionsFailure
} from '../../client/src/lib/jira-mentions';
import { fetchJiraMentions, postJiraMentions, postJiraReply, sweepJiraMentions } from '../../client/src/lib/jira-api';
import { doubtfulWrite } from '../../client/src/lib/http';
import { JIRA_NO_ANSWER } from '../../client/src/lib/jira-config';
import { renderMarkdown } from '../../client/src/lib/markdown';
import { adfToMarkdown, replyDoc } from '../../server/src/jira/adf';
import { JIRA_MENTIONS_ISSUE_CAP, type JiraMentionDraft, type JiraMentionReplySession, type JiraMention, type JiraMentionIssue, type JiraMentionsConfigured } from '../../shared/types';

/*
  `lib/jira-mentions.ts` read directly (spec "The page", "Sync now, two ways"; DESIGN.md §8.9.7). The page, hook and chip suites reach these functions
  through a render and cover their main states; this suite holds the branches a render does not reach — the malformed-200 guard, the red text for a refused
  write beside rows, `checked at an unknown time`, the `@` boundary in an excerpt, the age spellings and the check-now gate the page chip and the pill's
  Mentions icon share. A `.ts` suite, so every instant is built from a `NOW` passed in explicitly (tests.md: the fixture-clock rule is the jsdom suites').
*/

const NOW = Date.parse('2026-11-16T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

function mention(commentId: string, agoMs: number, excerpt = '@Ana can you check?'): JiraMention {
  return {
    commentId,
    author: { accountId: `acc-${commentId}`, name: `Author ${commentId}` },
    created: ago(agoMs),
    excerpt,
    url: `https://acme.atlassian.net/browse/SUP-1?focusedCommentId=${commentId}`
  };
}

function issue(key: string, mentions: JiraMention[]): JiraMentionIssue {
  return { key, summary: `Summary ${key}`, type: { name: 'Bug', level: 0, subtask: false }, status: { name: 'To Do', category: 'new' }, boards: [], mentions, draft: null, session: null };
}

function data(over: Partial<JiraMentionsConfigured> = {}): JiraMentionsConfigured {
  return {
    configured: true,
    polledAt: ago(MIN),
    detail: null,
    truncated: false,
    retryAt: null,
    window: 30,
    me: 'Ana',
    issues: [issue('SUP-1', [mention('1', HOUR), mention('2', 2 * HOUR)]), issue('PAY-2', [mention('3', 3 * HOUR)])],
    dismissed: [],
    ...over
  };
}

const band = (over: Partial<Parameters<typeof mentionsBand>[0]> = {}) =>
  mentionsBand({ data: data(), checking: false, access: 'ok', error: null, now: NOW, zone: 'UTC', ...over });

describe('isJiraMentionsPayload', () => {
  // #644: the type is the board's `JiraIssueType` object now; an older server's bare string would reach the tile as a name-less value, so it is refused.
  it('refuses a ticket whose type is a bare string', () => {
    const old = { ...issue('SUP-1', [mention('1', HOUR)]), type: 'Bug' } as unknown as JiraMentionIssue;
    expect(isJiraMentionsPayload(data({ issues: [old] }))).toBe(false);
  });
  it('takes an unconfigured answer and a configured one that can be drawn', () => {
    expect(isJiraMentionsPayload({ configured: false, detail: null })).toBe(true);
    expect(isJiraMentionsPayload(data())).toBe(true);
    expect(isJiraMentionsPayload(data({ issues: [], dismissed: [issue('OPS-9', [mention('9', DAY)])] }))).toBe(true);
  });

  it('refuses a non-object, a missing discriminator, or a configured body without its two arrays', () => {
    for (const bad of [null, 'x', [], {}, { configured: 'yes' }, { ...data(), issues: undefined }, { ...data(), dismissed: {} }]) {
      expect(isJiraMentionsPayload(bad)).toBe(false);
    }
  });

  // The rows are what a render maps over without a null-safe expression: `mentionRows` flat-maps `mentions`, the search lowercases the strings.
  it('refuses a body whose ticket or mention a render would throw on', () => {
    const { mentions: _dropped, ...noMentions } = issue('SUP-1', []);
    expect(isJiraMentionsPayload(data({ issues: [noMentions as JiraMentionIssue] }))).toBe(false);
    expect(isJiraMentionsPayload(data({ issues: [{ ...issue('SUP-1', []), summary: 7 as unknown as string }] }))).toBe(false);
    expect(isJiraMentionsPayload(data({ issues: [{ ...issue('SUP-1', []), boards: null as unknown as string[] }] }))).toBe(false);
    expect(isJiraMentionsPayload(data({ issues: [issue('SUP-1', [{ ...mention('1', HOUR), author: {} as JiraMention['author'] }])] }))).toBe(false);
    expect(isJiraMentionsPayload(data({ issues: [issue('SUP-1', [{ ...mention('1', HOUR), excerpt: null as unknown as string }])] }))).toBe(false);
    expect(isJiraMentionsPayload(data({ dismissed: [noMentions as JiraMentionIssue] }))).toBe(false);
  });
});

describe('failureOfMentions', () => {
  it('reads `{ error }` (the sweep’s refusals included), then the fallback, keeping a 429’s wait end', () => {
    const until = ago(-5 * MIN);
    expect(failureOfMentions(409, { error: 'Jira is not being polled' }, 'x')).toEqual({ message: 'Jira is not being polled', retryAt: null, status: 409 });
    expect(failureOfMentions(429, { error: 'rate limited', retryAt: until }, 'x')).toEqual({ message: 'rate limited', retryAt: until, status: 429 });
    expect(failureOfMentions(400, { error: '1 is not an open mention on SUP-1' }, 'x')).toEqual({ message: '1 is not an open mention on SUP-1', retryAt: null, status: 400 });
    expect(failureOfMentions(500, null, 'Jira answered 500')).toEqual({ message: 'Jira answered 500', retryAt: null, status: 500 });
    expect(failureOfMentions(409, { error: '' }, 'fallback').message).toBe('fallback');
    // The old `{ message }` shape is no longer a sweep's: nothing reads it, so it falls back like any body without an `error`.
    expect(failureOfMentions(409, { message: 'Jira is not being polled' }, 'fallback').message).toBe('fallback');
  });
});

describe('mentionsBand', () => {
  const refused: JiraMentionsFailure = { message: '1 is not an open mention on SUP-1', retryAt: null, status: 400 };

  it('reads the count line, and a refused write in red beside the rows it left', () => {
    expect(band()).toEqual({ lead: '3 waiting · last 30 days · checked 1 min ago', fail: null, tail: null, disabled: false, title: 'Check mentions now' });
    expect(band({ error: refused })).toMatchObject({ lead: '3 waiting · last 30 days · checked 1 min ago', fail: refused.message, disabled: false });
  });

  it('puts a blocking access before the cache detail, and the detail before a refused write', () => {
    expect(band({ error: refused, data: data({ detail: 'Jira answered 503' }) }).fail).toBe('Jira answered 503');
    const blocked = band({ error: refused, access: 'unauthorized', data: data({ detail: 'Jira answered 503' }) });
    expect(blocked.fail).toBe(accessPhrase('unauthorized'));
    expect(blocked.disabled).toBe(true);
    expect(blocked.title).toBe(accessPhrase('unauthorized'));
  });

  it('says a 429 through its wait while it is ahead, never as a red refusal, and drops it once passed', () => {
    const waiting = band({ error: { message: 'rate limited', retryAt: ago(-150_000), status: 429 } });
    expect(waiting.lead).toBe('3 waiting · last 30 days · checked 1 min ago · Jira asked to wait until 12:02');
    expect(waiting.fail).toBeNull();
    expect(waiting.disabled).toBe(true);
    const passed = band({ error: { message: 'rate limited', retryAt: ago(1_000), status: 429 } });
    expect(passed.lead).toBe('3 waiting · last 30 days · checked 1 min ago');
    expect(passed.fail).toBeNull();
  });

  it('reads `checked at an unknown time` for a stamp that does not parse, `checking…` while a check is out', () => {
    expect(band({ data: data({ polledAt: 'not a date' }) }).lead).toBe('3 waiting · last 30 days · checked at an unknown time');
    expect(band({ checking: true })).toMatchObject({ lead: '3 waiting · last 30 days · checking…', disabled: true });
  });

  it('counts tickets in the Cards view, and ends on the cap tail when the search was truncated', () => {
    expect(band({ view: 'cards' }).lead).toBe('2 tickets waiting · last 30 days · checked 1 min ago');
    expect(band({ data: data({ truncated: true }) }).tail).toBe(`newest ${JIRA_MENTIONS_ISSUE_CAP} tickets checked`);
  });

  it('before the first stamp: checking, else the wait, else the reason, else `not checked yet` — never a count', () => {
    const first = data({ polledAt: null, issues: [] });
    expect(band({ data: first, checking: true }).lead).toBe('checking…');
    expect(band({ data: first, error: { message: 'rate limited', retryAt: ago(-150_000), status: 429 } }).lead).toBe('Jira asked to wait until 12:02');
    // `unreachable` does not block the chip (the next tick may clear it), but it is still the reason nothing has been checked.
    expect(band({ data: first, access: 'unreachable' })).toMatchObject({ lead: '', fail: accessPhrase('unreachable'), disabled: false });
    expect(band({ data: first, error: refused })).toMatchObject({ lead: '', fail: refused.message });
    expect(band({ data: first })).toMatchObject({ lead: 'not checked yet', fail: null });
  });
});

describe('mentionsCheckGate', () => {
  it('takes the first wait still ahead in the order given, then a blocking access, else the plain tooltip', () => {
    const gate = (over: Partial<Parameters<typeof mentionsCheckGate>[0]> = {}) =>
      mentionsCheckGate({ checking: false, access: 'ok', retryAts: [null, null], now: NOW, zone: 'UTC', ...over });
    expect(gate()).toEqual({ wait: null, blocking: null, disabled: false, title: 'Check mentions now' });
    expect(gate({ retryAts: [ago(-150_000), ago(-300_000)] }).title).toBe('Jira asked to wait until 12:02');
    expect(gate({ retryAts: [ago(1_000), ago(-300_000)] }).title).toBe('Jira asked to wait until 12:05');
    expect(gate({ access: 'forbidden' })).toMatchObject({ blocking: accessPhrase('forbidden'), disabled: true, title: accessPhrase('forbidden') });
    expect(gate({ access: 'unreachable' })).toMatchObject({ blocking: null, disabled: false });
    expect(gate({ checking: true })).toMatchObject({ disabled: true, title: 'Check mentions now' });
  });
});

describe('excerptParts', () => {
  it('chips the user’s own @ in place, and nothing without a name', () => {
    expect(excerptParts('ask @Ana about it', 'Ana')).toEqual([
      { text: 'ask ', me: false },
      { text: '@Ana', me: true },
      { text: ' about it', me: false }
    ]);
    expect(excerptParts('@Ana, @Ana.', 'Ana').filter((p) => p.me)).toHaveLength(2);
    expect(excerptParts('ask @Ana', null)).toEqual([{ text: 'ask @Ana', me: false }]);
    expect(excerptParts('ask @Ana', '')).toEqual([{ text: 'ask @Ana', me: false }]);
  });

  // `chipMentions`' boundary: a name that merely starts with the user's is someone else.
  it('does not chip the start of a longer name, and still finds the user after one', () => {
    expect(excerptParts('@Anastasia can you check', 'Ana')).toEqual([{ text: '@Anastasia can you check', me: false }]);
    expect(excerptParts('@Anastasia and @Ana', 'Ana')).toEqual([
      { text: '@Anastasia and ', me: false },
      { text: '@Ana', me: true }
    ]);
    expect(excerptParts('@Anaïs', 'Ana')).toEqual([{ text: '@Anaïs', me: false }]);
  });
});

describe('the ages', () => {
  it('checkedAge spells the band’s floored age, `0 s` for a stamp ahead, null for none or nonsense', () => {
    expect(checkedAge(null, NOW)).toBeNull();
    expect(checkedAge('nope', NOW)).toBeNull();
    expect(checkedAge(ago(-5_000), NOW)).toBe('0 s');
    expect(checkedAge(ago(59_999), NOW)).toBe('59 s');
    expect(checkedAge(ago(MIN), NOW)).toBe('1 min');
    expect(checkedAge(ago(2 * HOUR + 59 * MIN), NOW)).toBe('2 h');
    expect(checkedAge(ago(3 * DAY), NOW)).toBe('3 d');
  });

  it('askedAge spells the quote’s age the mock’s way', () => {
    expect(askedAge(ago(10_000), NOW)).toBe('just now');
    expect(askedAge(ago(2 * HOUR), NOW)).toBe('2 h ago');
    expect(askedAge(ago(6 * DAY), NOW)).toBe('6 d ago');
    expect(askedAge('nope', NOW)).toBeNull();
  });
});

describe('mentionCards', () => {
  it('quotes the newest mention by `created`, an unparseable stamp sorting oldest, and counts the rest as earlier', () => {
    const rows = mentionRows(data({ issues: [issue('SUP-1', [{ ...mention('1', HOUR), created: 'garbage' }, mention('2', 2 * HOUR)])] }), false);
    const [card] = mentionCards(rows);
    expect(card.mention.commentId).toBe('2');
    expect(card.earlier).toBe(1);
  });
});

describe('the reply draft shape and derivations', () => {
  const draft = (sessionId = 's-1'): JiraMentionDraft => ({ text: 'Hi', at: ago(MIN), sessionId });
  const session = (sessionId: string | null = 's-1'): JiraMentionReplySession => ({ sessionId, startedAt: ago(MIN), repo: '/r/a' });
  const withDS = (d: JiraMentionDraft | null, s: JiraMentionReplySession | null): JiraMentionIssue => ({ ...issue('SUP-1', [mention('1', HOUR)]), draft: d, session: s });

  it('the guard takes a ticket with or without draft/session (an older server) and refuses a draft that is not an object or null', () => {
    const { draft: _d, session: _s, ...older } = issue('SUP-1', [mention('1', HOUR)]);
    expect(isJiraMentionsPayload(data({ issues: [older as JiraMentionIssue] }))).toBe(true);
    expect(isJiraMentionsPayload(data({ issues: [withDS(draft(), session())] }))).toBe(true);
    expect(isJiraMentionsPayload(data({ issues: [{ ...issue('SUP-1', []), draft: 'x' as unknown as JiraMentionDraft }] }))).toBe(false);
    expect(isJiraMentionsPayload(data({ issues: [{ ...issue('SUP-1', []), session: 3 as unknown as JiraMentionReplySession }] }))).toBe(false);
  });

  describe('an older server’s tickets, with no `draft` and no `session` (#1025)', () => {
    const { draft: _d, session: _s, ...bare } = issue('SUP-1', [mention('1', HOUR)]);
    const older = bare as JiraMentionIssue;
    const live = withDS(draft(), session());
    const body = data({ issues: [older, live], dismissed: [{ ...older, key: 'SUP-2' }] });
    const filled = data({ issues: [{ ...older, draft: null, session: null }, live], dismissed: [{ ...older, key: 'SUP-2', draft: null, session: null }] });
    const realFetch = global.fetch;
    afterEach(() => {
      global.fetch = realFetch;
    });

    it('are filled with null in both lists, a present value is kept, and a body the guard refuses reads as null', () => {
      expect(readJiraMentions(body)).toStrictEqual(filled);
      expect(readJiraMentions({ configured: false, detail: null })).toEqual({ configured: false, detail: null });
      expect(readJiraMentions({ configured: true })).toBeNull();
      expect(readJiraMentions(data({ issues: [{ ...older, draft: 'x' as unknown as JiraMentionDraft }] }))).toBeNull();
    });

    it('leave every fetcher filled', async () => {
      const posted = { id: '9', url: 'https://acme.atlassian.net/browse/SUP-1?focusedCommentId=9' };
      global.fetch = jest.fn(() =>
        Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...body, posted }) } as Response)
      ) as unknown as typeof fetch;
      await expect(fetchJiraMentions()).resolves.toMatchObject({ issues: filled.issues, dismissed: filled.dismissed });
      await expect(postJiraMentions('restore', { key: 'SUP-1' })).resolves.toMatchObject({ issues: filled.issues, dismissed: filled.dismissed });
      await expect(postJiraReply('SUP-1', 'Hi')).resolves.toMatchObject({ payload: { issues: filled.issues, dismissed: filled.dismissed }, posted });
    });
  });

  it('draftState: idle, drafting (also while starting), ready (no session, or the live session wrote it), replacing (an older session wrote it)', () => {
    expect(draftState(withDS(null, null))).toBe('idle');
    expect(draftState(withDS(null, session()))).toBe('drafting');
    expect(draftState(withDS(null, session(null)))).toBe('drafting');
    expect(draftState(withDS(draft(), null))).toBe('ready');
    expect(draftState(withDS(draft('s-1'), session('s-1')))).toBe('ready');
    expect(draftState(withDS(draft('s-old'), session('s-new')))).toBe('replacing');
    expect(draftState(withDS(draft('s-old'), session(null)))).toBe('replacing');
  });

  it('replyTo is the newest mention’s author', () => {
    expect(replyTo(issue('SUP-1', [mention('9', MIN), mention('8', HOUR)]))).toEqual({ accountId: 'acc-9', name: 'Author 9' });
    expect(replyTo(issue('SUP-1', []))).toBeNull();
  });

  it('replyTo is null for an author without an id, whom the server posts no mention of (#881)', () => {
    expect(replyTo(issue('SUP-1', [{ ...mention('9', MIN), author: { accountId: '', name: 'Someone' } }]))).toBeNull();
  });
});

describe('mentionsWriteFailure (#1141)', () => {
  const until = ago(-5 * MIN);
  const fail = (message: string, status: number, retryAt: string | null = null): JiraMentionsFailure => ({ message, status, retryAt });
  it.each<[string, unknown, JiraMentionsFailure, boolean]>([
    ['a dropped connection', new TypeError('Failed to fetch'), fail('lost', 0), false],
    ['a malformed 200', fail('malformed response', 0), fail('lost', 0), false],
    ['a 400', fail('nope', 400), fail('nope', 400), true],
    ['a 429 with its wait', fail('wait', 429, until), fail('wait', 429, until), true],
    ['a 503 with a sentence and its wait', fail('Jira asked to wait', 503, until), fail('Jira asked to wait', 503, until), false],
    ['a bare 500', fail(doubtfulWrite(500), 500), fail(doubtfulWrite(500), 500), false]
  ])('%s', (_name, e, failure, refused) => {
    expect(mentionsWriteFailure(e, 'lost')).toEqual({ failure, refused });
  });
});

describe('a mentions write that failed with no sentence (#1141)', () => {
  const answer = (status: number) =>
    void (global.fetch = jest.fn(() => Promise.resolve({ ok: false, status, json: () => Promise.reject(new Error('html')) } as Response)) as unknown as typeof fetch);

  it('a 5xx says the change may be saved, a 4xx stays the status', async () => {
    answer(500);
    await expect(postJiraMentions('restore', { key: 'SUP-1' })).rejects.toMatchObject({ message: doubtfulWrite(500), status: 500 });
    await expect(postJiraReply('SUP-1', 'x')).rejects.toMatchObject({ message: doubtfulWrite(500), status: 500 });
    answer(404);
    await expect(postJiraMentions('restore', { key: 'SUP-1' })).rejects.toMatchObject({ message: 'Jira answered 404', status: 404 });
    await expect(postJiraReply('SUP-1', 'x')).rejects.toMatchObject({ message: 'Jira answered 404', status: 404 });
  });

  it('the chip’s sweep blames the server that did not answer, not Jira', async () => {
    global.fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch;
    await expect(sweepJiraMentions()).resolves.toEqual({ ok: false, failure: { message: JIRA_NO_ANSWER, retryAt: null, status: 0 } });
  });
});

describe('postJiraReply', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  const res = (body: unknown, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) } as Response);

  it('resolves the payload and the posted comment on a 200, sending { key, text }', async () => {
    fetchMock.mockReturnValueOnce(res({ ...data(), posted: { id: '77', url: 'https://x/browse/SUP-1?focusedCommentId=77' } }));
    const out = await postJiraReply('SUP-1', 'Thanks');
    expect(out.posted).toEqual({ id: '77', url: 'https://x/browse/SUP-1?focusedCommentId=77' });
    expect(out.payload.configured).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/jira/mentions/reply');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ key: 'SUP-1', text: 'Thanks' });
  });

  it('rejects with the server’s sentence on the 400, and keeps a 503’s retryAt', async () => {
    fetchMock.mockReturnValueOnce(res({ error: 'text too long' }, 400));
    await expect(postJiraReply('SUP-1', 'x')).rejects.toMatchObject({ message: 'text too long', status: 400, retryAt: null });
    const until = ago(-5 * MIN);
    fetchMock.mockReturnValueOnce(res({ error: 'Jira asked to wait', retryAt: until }, 503));
    await expect(postJiraReply('SUP-1', 'x')).rejects.toMatchObject({ message: 'Jira asked to wait', status: 503, retryAt: until });
  });

  it('rejects a 200 without a posted comment as malformed', async () => {
    fetchMock.mockReturnValueOnce(res(data()));
    await expect(postJiraReply('SUP-1', 'x')).rejects.toMatchObject({ status: 0 });
  });
});

/**
 * The Markdown the board shows for a reply: the same mention placement `replyDoc` (server/src/jira/adf-write.ts) applies to the ADF it posts — the mention
 * opens the first paragraph, or stands in a paragraph of its own before a reply that opens with a heading, a list or code — so the preview and the posted
 * comment are drawn from what Jira will hold.
 */
describe('replyMarkdown', () => {
  it('puts the mention inside a reply that opens with a paragraph', () => {
    expect(replyMarkdown('Boyan', 'Thanks')).toBe('@Boyan Thanks');
  });

  it('gives the mention a paragraph of its own before a heading or a list', () => {
    expect(replyMarkdown('Boyan', '# H')).toBe('@Boyan\n\n# H');
    expect(replyMarkdown('Boyan', '- a')).toBe('@Boyan\n\n- a');
  });

  it('is the text alone when the reply mentions nobody', () => {
    expect(replyMarkdown(null, '# H')).toBe('# H');
  });

  /*
    One table through both sides (#881): the board's own Markdown, and what `replyDoc` posts read back as a thread comment is (`adfToMarkdown`). The two
    must render to one HTML — the mention in the same place, before the same text — or the preview is not what posts.
  */
  const MARA = { accountId: 'acc-m', name: 'Mara' };
  it.each<[string, { accountId: string; name: string }, string, string]>([
    ['a paragraph', MARA, 'Hello there', '@Mara Hello there'],
    ['blank first lines', MARA, '\n \t\n\nHello there', '@Mara Hello there'],
    ['CRLF', MARA, '\r\n\r\nHello\r\nthere\r\n\r\nBye', '@Mara Hello\nthere\n\nBye'],
    ['spaces and lines at the end', MARA, 'Hello there  \n\n', '@Mara Hello there'],
    ['a heading first', MARA, '\n# Plan\n\nHello', '@Mara\n\n# Plan\n\nHello'],
    ['fenced code first', MARA, '\n```\nlet a;\n```', '@Mara\n\n```\nlet a;\n```'],
    ['indented code first, its four spaces kept', MARA, '\n    let a;', '@Mara\n\n    let a;'],
    ['a name that starts with @', { accountId: 'acc-m', name: '@Mara' }, 'Hello', '@Mara Hello'],
    ['an author without an id', { accountId: '', name: 'Someone' }, '\nHello', 'Hello']
  ])('mentions and prepares the text as replyDoc posts it: %s', (_name, author, text, expected) => {
    const to = replyTo(issue('SUP-1', [{ ...mention('9', MIN), author }]));
    const shown = replyMarkdown(to?.name ?? null, text);
    expect(shown).toBe(expected);
    const posted = adfToMarkdown(replyDoc(author, text)).markdown;
    expect(renderMarkdown(shown, { breaks: true })).toBe(renderMarkdown(posted, { breaks: true }));
  });
});

describe('renderMarkdown breaks', () => {
  it('keeps a single newline soft by default and makes it a <br> only when asked, as a reply posts it', () => {
    expect(renderMarkdown('a\nb')).not.toContain('<br');
    expect(renderMarkdown('a\nb', { breaks: true })).toContain('<br');
  });

  it('renders the converter’s hard break (two trailing spaces) as a <br> with breaks off, as a thread comment read back from Jira is rendered (#572)', () => {
    expect(renderMarkdown('a  \nb')).toContain('a<br>b');
  });
});

describe('mentionMarkText', () => {
  it('words one mention in the singular', () => {
    expect(mentionMarkText(1)).toEqual({ label: '@ 1', title: '1 mention waits for your answer' });
  });

  it('words several mentions in the plural', () => {
    expect(mentionMarkText(3)).toEqual({ label: '@ 3', title: '3 mentions wait for your answer' });
  });
});
