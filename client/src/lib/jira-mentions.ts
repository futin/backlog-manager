/**
 * jira-mentions.ts — the shape guards and the refusal shape behind `hooks/useJiraMentions.ts` (Jira mentions phase 1, Task 7). The fetch/post helpers
 * themselves — the mentions reads and writes, the reply, the sweep and the thread read — moved to `jira-api.ts` in #696, the one `lib/jira*.ts` module that
 * calls the network; they read this file's guards and `JiraMentionsFailure`.
 *
 * No React. One `JiraMentionsFailure` shape for every refusal so the page reads one thing: every route answers `{ error }`, and the sweep's
 * two refusals (409, 429) are the board sweep's `SweepRefusal` — a 429 adds `retryAt`, the end of the wait, which the page words as "Jira asked to wait
 * until HH:MM".
 *
 * Since Task 8 it is also the one home of every derivation the Mentions page prints (every derivation has one home in `lib/`): the stored view
 * and Show-dismissed keys with their guards, the List's rows and search, the excerpt split around the user's own `@`, and the band's sub-line. Since Task 10
 * it holds the mention modal's too: the thread's guard, the walk over the view's order, the fold and the `@Name` chips.
 */
import { marked } from 'marked';

import { errorOf } from './http';
import { elapsedSince } from './item-age';
import { accessPhrase } from './jira-boards';
import { formatZonedClock } from './time-zone';
import {
  JIRA_MENTIONS_ISSUE_CAP,
  type JiraAccess,
  type JiraIssue,
  type JiraMention,
  type JiraMentionIssue,
  type JiraMentionsConfigured,
  type JiraMentionsPayload,
  type JiraThreadComment,
  type JiraThreadPayload,
  type SweepRefusal
} from '../../../shared/types';

export interface JiraMentionsFailure {
  message: string;
  /** The ISO end of a 429's wait, else `null`. */
  retryAt: string | null;
  /** The HTTP status, `0` for a network failure or a malformed 200. */
  status: number;
}

/**
 * A 200 body is trusted only when it can be drawn: `configured` is the discriminator, and a configured body must carry the two arrays the page maps over.
 * A wrong shape is a failed read, for `isJiraStatusPayload`'s reason — a throw inside a render would unmount the page.
 *
 * The check goes down to the ROWS, unlike the board's list (`parseJiraBoardIssues` filters a bad row out): `mentionRows` flat-maps every ticket's `mentions`,
 * the search lowercases the key, summary, author and excerpt, the type tile reads `type.name` (the server's `JiraIssueType` since #644 — a bare string
 * from an older server is refused), and the modal counts `boards` — each without a null-safe
 * expression, so a ticket missing one would throw inside the render this guard exists to protect. A whole answer is refused rather than a row dropped
 * because the server builds every row in one place; a malformed one means the body is not what this client was built against, and the page says so.
 */
export function isJiraMentionsPayload(value: unknown): value is JiraMentionsPayload {
  if (!isRecord(value)) return false;
  if (value.configured === false) return true;
  return (
    value.configured === true &&
    Array.isArray(value.issues) &&
    value.issues.every(isMentionIssue) &&
    Array.isArray(value.dismissed) &&
    value.dismissed.every(isMentionIssue)
  );
}

/**
 * A mentions body as the client reads it, or `null` for one the guard refuses — the one way a payload enters (#1025). The guard lets a ticket through without
 * `draft` and `session`, which an API from before them leaves out; every reader compares with `!== null`, so an absent field read as a draft on every ticket
 * and a live session that kept the poll at 15 s. Filled here with what a current API sends for "none", as `useGitlab`'s `withOlderApiDefaults` does.
 */
export function readJiraMentions(value: unknown): JiraMentionsPayload | null {
  if (!isJiraMentionsPayload(value)) return null;
  if (!value.configured) return value;
  const fill = (i: JiraMentionIssue): JiraMentionIssue => ({ ...i, draft: i.draft ?? null, session: i.session ?? null });
  return { ...value, issues: value.issues.map(fill), dismissed: value.dismissed.map(fill) };
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What a List row, a card and the modal's head read of a ticket — see `isJiraMentionsPayload`. */
function isMentionIssue(v: unknown): boolean {
  return (
    isRecord(v) &&
    typeof v.key === 'string' &&
    typeof v.summary === 'string' &&
    isRecord(v.type) &&
    typeof v.type.name === 'string' &&
    isRecord(v.status) &&
    Array.isArray(v.boards) &&
    Array.isArray(v.mentions) &&
    v.mentions.every(isMention) &&
    // `draft` and `session` are absent from an older server's answer (`readJiraMentions` fills them), but a present value must be an object or null: the modal reads
    // `draft.text` and `session.sessionId` without a null-safe expression.
    optionalRecord(v.draft) &&
    optionalRecord(v.session)
  );
}

const optionalRecord = (v: unknown): boolean => v === undefined || v === null || isRecord(v);

function isMention(v: unknown): boolean {
  return (
    isRecord(v) &&
    typeof v.commentId === 'string' &&
    typeof v.created === 'string' &&
    typeof v.excerpt === 'string' &&
    typeof v.url === 'string' &&
    isRecord(v.author) &&
    typeof v.author.name === 'string'
  );
}

/** The sentence and wait-end of a refusal body: `{ error }` through `errorOf`, else `fallback`, and a sweep 429's `retryAt`. */
export function failureOfMentions(status: number, body: unknown, fallback: string): JiraMentionsFailure {
  const rec = typeof body === 'object' && body !== null ? (body as Partial<Record<keyof SweepRefusal, unknown>>) : {};
  return { message: errorOf(body, fallback), retryAt: typeof rec.retryAt === 'string' ? rec.retryAt : null, status };
}

const isMentionsFailure = (e: unknown): e is JiraMentionsFailure =>
  typeof e === 'object' && e !== null && typeof (e as JiraMentionsFailure).message === 'string' && 'retryAt' in e;

/** What a failed READ of the mentions says. Never for a write (`test/guards/one-home.test.ts`): `mentionsWriteFailure` below is the write's. */
export const asMentionsFailure = (e: unknown): JiraMentionsFailure =>
  isMentionsFailure(e) ? e : { message: 'Jira unavailable', retryAt: null, status: 0 };

/** What a reply that got no answer says. Its own sentence, because pressing Post again over a comment that landed puts a second one on the ticket. */
export const UNANSWERED_REPLY = 'the server did not answer — the reply may have posted; check the thread before posting again';

/**
 * What a rejected mentions WRITE means (#1141) — `writeFailure`'s rule (`lib/agents.ts`, #1024) for these routes. `refused` is true only for a 4xx: the
 * server said no, so nothing changed. After anything else the write may have landed, so the caller reads again.
 *
 * A dropped connection, the write's deadline and a 2xx that is no payload all say `unanswered`, the caller's sentence for its own write: it was the board's
 * server that gave no answer, and the page used to blame Jira for it. A 5xx keeps its message, which is the server's own sentence (`replyUnconfirmed`
 * included) or, without one, `doubtfulWrite`'s (`postJiraMentions`, `postJiraReply`).
 */
export function mentionsWriteFailure(e: unknown, unanswered: string): { failure: JiraMentionsFailure; refused: boolean } {
  if (!isMentionsFailure(e) || e.status < 400) return { failure: { message: unanswered, retryAt: null, status: 0 }, refused: false };
  return { failure: e, refused: e.status < 500 };
}

// ── The page's stored picks (Task 8) ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The Mentions page's two views, behind the band's `List | Cards` track (spec "Goals — phase 1"; mocks `Main.dc.html`, `ListB.dc.html`). Declaration order is
 * the switch's order. A view of one page, never a `JIRA_PAGES` entry — the rail is the only page switch.
 */
export type JiraMentionsView = 'list' | 'cards';
export const JIRA_MENTIONS_VIEWS: readonly JiraMentionsView[] = ['list', 'cards'];
export const JIRA_MENTIONS_VIEW_KEY = 'backlog-manager.jira-mentions-view';

/** `unknown`, not `string`, for `isJiraView`'s reason: a stored value round-trips through `JSON.parse` and can be anything at all. */
export function isJiraMentionsView(v: unknown): v is JiraMentionsView {
  return typeof v === 'string' && (JIRA_MENTIONS_VIEWS as readonly string[]).includes(v);
}

/**
 * Show dismissed, remembered per browser. Stored as a word and not a boolean because `persistedStore` is a closed STRING store (its whole contract is one
 * member of a word list), and a second store shape for one toggle would be the drift that file exists to stop.
 */
export type JiraMentionsDismissedPick = 'shown' | 'hidden';
export const JIRA_MENTIONS_DISMISSED_KEY = 'backlog-manager.jira-mentions-dismissed';

export function isJiraMentionsDismissedPick(v: unknown): v is JiraMentionsDismissedPick {
  return v === 'shown' || v === 'hidden';
}

// ── The List's rows ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * One List row: one open mention, with the ticket it sits on. `dismissed` rows come from the payload's `dismissed` tickets and are drawn only while Show
 * dismissed is on. Dismiss and Restore act on the TICKET (spec: "Dismiss is per ticket in both views"), so a row carries its issue whole — the Dismiss on
 * either of a ticket's two rows posts both ids.
 */
export interface JiraMentionRow {
  issue: JiraMentionIssue;
  mention: JiraMention;
  dismissed: boolean;
}

/**
 * The rows in the server's order — tickets by their newest open mention, each ticket's mentions newest first — then, with `showDismissed`, the dismissed
 * tickets' rows after them, in their own order: a dimmed row never interleaves with the ones that still wait.
 */
export function mentionRows(data: JiraMentionsConfigured, showDismissed: boolean): JiraMentionRow[] {
  const rowsOf = (issues: readonly JiraMentionIssue[], dismissed: boolean): JiraMentionRow[] =>
    issues.flatMap((issue) => issue.mentions.map((mention) => ({ issue, mention, dismissed })));
  return [...rowsOf(data.issues, false), ...(showDismissed ? rowsOf(data.dismissed, true) : [])];
}

/**
 * One Cards-view card: a ticket and the mention it quotes. The quote, `earlier` and the Reply link are the TICKET's — computed over all its visible rows, the
 * search NOT applied — so a filter never changes what a card says: it only decides which tickets show.
 */
export interface JiraMentionCard {
  issue: JiraMentionIssue;
  mention: JiraMention;
  earlier: number;
  dismissed: boolean;
}

/**
 * Rows (Show dismissed applied, search not) grouped into one card per ticket, in the rows' own order (waiting tickets first, then the dismissed ones). The
 * quoted mention is the newest by `created`, not the first row, so the card does not lean on the server's ordering (an unparseable stamp sorts oldest).
 * `search` keeps a ticket when ANY of its rows matches; a card whose only matching comment is an older one still quotes the newer mention.
 */
export function mentionCards(rows: readonly JiraMentionRow[], search = ''): JiraMentionCard[] {
  const byKey = new Map<string, JiraMentionRow[]>();
  for (const row of rows) {
    const group = byKey.get(row.issue.key);
    if (group === undefined) byKey.set(row.issue.key, [row]);
    else group.push(row);
  }
  const time = (r: JiraMentionRow): number => {
    const t = Date.parse(r.mention.created);
    return Number.isNaN(t) ? -Infinity : t;
  };
  const cards: JiraMentionCard[] = [];
  for (const group of byKey.values()) {
    if (!group.some((r) => matchesMentionSearch(r, search))) continue;
    const newest = group.reduce((best, r) => (time(r) > time(best) ? r : best));
    cards.push({ issue: newest.issue, mention: newest.mention, earlier: group.length - 1, dismissed: newest.dismissed });
  }
  return cards;
}

/** `+1 earlier mention` / `+2 earlier mentions`; `null` when the ticket has only the one. */
export function earlierText(earlier: number): string | null {
  return earlier <= 0 ? null : `+${earlier} earlier mention${earlier === 1 ? '' : 's'}`;
}

/** The quote's age, spelled the way the mock does (`2 h ago`, `6 d ago`, `just now`) from the List's compact `2h`; `null` for an unparseable stamp. */
export function askedAge(created: string, now: number): string | null {
  const short = elapsedSince(created, now);
  if (short === null) return null;
  if (short === 'now') return 'just now';
  const m = /^(\d+)([mhd])$/.exec(short);
  return m === null ? short : `${m[1]} ${m[2]} ago`;
}

/** How many mentions wait — the List's count, one per row (the Cards' count is tickets, and the rail's). Dismissed tickets are not waiting. */
export function waitingCount(data: JiraMentionsConfigured): number {
  return data.issues.reduce((n, i) => n + i.mentions.length, 0);
}

/**
 * The search box: key, summary, author and excerpt, case-insensitive, on the loaded rows only (spec "A search box filters the loaded rows"). Blank keeps all.
 */
export function matchesMentionSearch(row: JiraMentionRow, search: string): boolean {
  const q = search.trim().toLowerCase();
  if (q === '') return true;
  return [row.issue.key, row.issue.summary, row.mention.author.name, row.mention.excerpt].some((s) => s.toLowerCase().includes(q));
}

/**
 * The excerpt cut around the user's own `@<me>`, so the cell can draw each one as a tinted chip IN PLACE (spec: "kept where the comment put it, not cut").
 * The server's excerpt words a mention as `@` + Jira's display text (`adfToText`), so a literal `@<me>` is the user's mention; anything else stays text.
 * Case-sensitive on purpose: Jira writes the display text it stored, and `@andreja` typed as plain text is not a mention. No `me` — nothing to mark.
 *
 * A match followed by a letter or digit is not one: with `me = "Ana"`, `@Anastasia` is someone else's name that happens to start with the user's. That is
 * `chipMentions`' own `(?![\p{L}\p{N}])` boundary, so the List's excerpt and the modal's thread cannot disagree about which `@` is the user.
 */
export function excerptParts(excerpt: string, me: string | null): { text: string; me: boolean }[] {
  if (me === null || me === '') return [{ text: excerpt, me: false }];
  const at = `@${me}`;
  const parts: { text: string; me: boolean }[] = [];
  let from = 0;
  // `seek` runs past a rejected match one character at a time, but past an accepted one whole, so two chips never overlap.
  for (let seek = 0, i = excerpt.indexOf(at); i !== -1; i = excerpt.indexOf(at, seek)) {
    if (/^[\p{L}\p{N}]/u.test(excerpt.slice(i + at.length))) {
      seek = i + 1;
      continue;
    }
    if (i > from) parts.push({ text: excerpt.slice(from, i), me: false });
    parts.push({ text: at, me: true });
    from = seek = i + at.length;
  }
  if (from < excerpt.length) parts.push({ text: excerpt.slice(from), me: false });
  return parts;
}

// ── The band ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * How long ago the mentions cache was stamped, in the mocks' words (`Main.dc.html`, `Sync.dc.html`): `40 s`, `1 min`, `2 h`, `3 d`, floored. Not `pollAge`'s
 * `1m`: the page's copy is fixed by the plan as `checked 1 min ago`, and the chip popover's Mentions row (Task 12) reads this same function, so the two say
 * one thing. `null` for no stamp or one that does not parse; a stamp ahead of `now` (clock skew) reads `0 s`, never a negative age.
 */
export function checkedAge(at: string | null, now: number): string | null {
  if (at === null) return null;
  const then = Date.parse(at);
  if (Number.isNaN(then)) return null;
  const ms = Math.max(0, now - then);
  if (ms < 60_000) return `${Math.floor(ms / 1000)} s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} h`;
  return `${Math.floor(ms / 86_400_000)} d`;
}

/**
 * The `access` values under which no check can run (spec "Sync now, two ways"): the token or the site is wrong, and a press would only be refused. Narrower
 * than the hook's own "blocked" (any non-`ok` access stops `checking` from being claimed), because `unreachable` is a blip the next tick may clear, and the
 * page must not take the Sync now chip away for it.
 */
const BLOCKING_ACCESS: ReadonlySet<JiraAccess> = new Set(['unauthorized', 'forbidden', 'unsupported']);

/** `Jira asked to wait until 14:32` while a 429's wait end is still ahead of `now`, in the board's zone; `null` otherwise. */
export function mentionsWait(retryAt: string | null, now: number, zone: string): string | null {
  const at = retryAt === null ? NaN : Date.parse(retryAt);
  return Number.isNaN(at) || at <= now ? null : `Jira asked to wait until ${formatZonedClock(at, zone)}`;
}

/**
 * Whether a check-now press can run, for BOTH of its controls — the page's Sync now chip (`mentionsBand`) and the Jira pill popover's Mentions row icon —
 * so the two cannot disagree about when a press is pointless. Off while a check is out, while a 429's wait is still ahead (the server's stored `retryAt`
 * first, then a refused press's own, which is known before the next answer has stored it), and under a blocking access; the tooltip names the wait's end or
 * the access sentence, else `Check mentions now`. `wait` and `blocking` come back too, because the band prints them.
 */
export function mentionsCheckGate(input: {
  checking: boolean;
  access: JiraAccess | undefined;
  /** Wait ends in precedence order: the stored one, then a refusal's. */
  retryAts: readonly (string | null)[];
  now: number;
  zone: string;
}): { wait: string | null; blocking: string | null; disabled: boolean; title: string } {
  const { checking, access, retryAts, now, zone } = input;
  let wait: string | null = null;
  for (const at of retryAts) {
    wait = mentionsWait(at, now, zone);
    if (wait !== null) break;
  }
  const blocking = access !== undefined && BLOCKING_ACCESS.has(access) ? accessPhrase(access) : null;
  return { wait, blocking, disabled: checking || wait !== null || blocking !== null, title: wait ?? blocking ?? 'Check mentions now' };
}

/**
 * The band's whole reading, as the page draws it (spec "The page header says how many are waiting…"; `Sync.dc.html` draws each state):
 *
 * - `lead`, plain: `3 waiting · last 30 days · checked 1 min ago` (`checking…` in place of the age while a check is out), then the 429 sentence while a wait
 *   is open. Before the first stamp there is no count to give: `checking…` while one is due, else whatever stops it — the wait sentence, or the access
 *   sentence `accessPhrase` gives the Connection card (the server's own words for a bad token), else the check's failure, else `not checked yet`.
 * - `fail`, red: the reason the last check could not run — a blocking access, the cache's own `detail`, or a refused write's message — kept beside the rows
 *   the last good check left (Review Focus 2: a failed check never reads as "Nothing waiting").
 * - `tail`: `newest 100 tickets checked` while the cap bit, always last, where the Board band puts its own cap fact (`first <JIRA_BOARD_CAP> shown`).
 *
 * `disabled` and `title` are the Sync now chip's: off while a check is out, while a wait is open (its tooltip names the end) or while access blocks every
 * check (its tooltip says why).
 */
export interface MentionsBand {
  lead: string;
  fail: string | null;
  tail: string | null;
  disabled: boolean;
  title: string;
}

export function mentionsBand(input: {
  data: JiraMentionsConfigured;
  checking: boolean;
  access: JiraAccess | undefined;
  error: JiraMentionsFailure | null;
  now: number;
  zone: string;
  /** The page's view: Cards counts tickets, the List counts mentions. Defaults to the List. */
  view?: JiraMentionsView;
}): MentionsBand {
  const { data, checking, access, error, now, zone, view = 'list' } = input;
  const { wait, blocking, disabled, title } = mentionsCheckGate({ checking, access, retryAts: [data.retryAt, error?.retryAt ?? null], now, zone });
  // A refused write (409 `Jira is not being polled`, a dismiss 400) or a failed read; a 429 is said by `wait` instead, and only while it is still ahead.
  const refused = error !== null && error.retryAt === null ? error.message : null;
  const fail = blocking ?? data.detail ?? refused;
  const tail = data.truncated ? `newest ${JIRA_MENTIONS_ISSUE_CAP} tickets checked` : null;

  if (data.polledAt === null) {
    if (checking) return { lead: 'checking…', fail: null, tail: null, disabled, title };
    if (wait !== null) return { lead: wait, fail: null, tail: null, disabled, title };
    const other = access !== undefined && access !== 'ok' ? accessPhrase(access) : null;
    if (fail !== null || other !== null) return { lead: '', fail: fail ?? other, tail: null, disabled, title };
    return { lead: 'not checked yet', fail: null, tail: null, disabled, title };
  }

  const age = checkedAge(data.polledAt, now);
  const waiting = view === 'cards' ? `${data.issues.length} ticket${data.issues.length === 1 ? '' : 's'} waiting` : `${waitingCount(data)} waiting`;
  const parts = [waiting, `last ${data.window} days`, checking ? 'checking…' : age === null ? 'checked at an unknown time' : `checked ${age} ago`];
  if (wait !== null) parts.push(wait);
  return { lead: parts.join(' · '), fail, tail, disabled, title };
}

// ── The mention modal (Task 10) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A 200 thread is trusted only when the modal can draw it: the comments array it maps over and the `total` it prints. Anything else is a failed read, for
 * `isJiraMentionsPayload`'s reason — a throw inside a render would unmount the page under the modal.
 */
export function isJiraThreadPayload(value: unknown): value is JiraThreadPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  return typeof p.key === 'string' && typeof p.total === 'number' && Array.isArray(p.comments);
}

/** One stop on the modal's prev/next walk: a List row or a Cards card, both of which carry the ticket and the mention they show. */
export interface MentionStep {
  issue: JiraMentionIssue;
  mention: JiraMention;
}

/**
 * Where `at` sits in the view's visible order, or `-1` when it has left it (answered, or dismissed with Show dismissed off). The List walks MENTIONS, so a
 * row is found by its comment id; the Cards walk TICKETS, so a card is found by its key — a poll may have changed which mention a card quotes, and the card is
 * still the one the reader opened.
 */
export function mentionStepIndex(order: readonly MentionStep[], at: MentionStep, byTicket: boolean): number {
  return order.findIndex((s) => (byTicket ? s.issue.key === at.issue.key : s.issue.key === at.issue.key && s.mention.commentId === at.mention.commentId));
}

/**
 * How many comments fold under `Show N earlier comments`: the ones before the user's own LATEST comment, which is where the conversation they owe an answer
 * to starts (an open mention is by definition newer than it). `0` when the user never commented — nothing is history to them yet.
 */
export function threadFold(comments: readonly JiraThreadComment[]): number {
  for (let i = comments.length - 1; i >= 0; i--) if (comments[i].mine) return i;
  return 0;
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * The thread's `@Name` mentions as tinted chips (spec "`@Name` mentions are tinted chips"; the List's `.jira-mentions-at`). A comment's markdown carries a
 * mention as plain `@<display name>` (`adfToMarkdown`), so the boundaries of a multi-word name are not in the text; `names` — the user and every author in
 * the thread — say which runs of text are mentions, longest first so `@Mara Ilić` beats `@Mara`.
 *
 * It works on the SANITISED html `renderMarkdown` produced, and only ever wraps text that is already there in a fixed `<span>`: it never inserts a byte a
 * comment wrote, so it cannot reopen what the renderer closed. Tags pass through untouched, text inside `<code>`/`<pre>` is left alone (a handle in a code
 * sample is not a mention), and a name followed by a letter or digit is not one either (`@Andrejas`). Names are matched as the renderer escapes them
 * (`O'Brien` is `O&#39;Brien` in its output).
 */
export function chipMentions(html: string, names: readonly string[]): string {
  const ats = [...new Set(names.filter((n) => n.trim() !== ''))]
    .map((n) => `@${n}`.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]))
    .sort((a, b) => b.length - a.length);
  if (ats.length === 0) return html;
  const re = new RegExp(`(?:${ats.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}])`, 'gu');
  let inCode = 0;
  return html
    .split(/(<[^>]*>)/)
    .map((part) => {
      if (part.startsWith('<')) {
        if (/^<(code|pre)\b/i.test(part)) inCode += 1;
        else if (/^<\/(code|pre)>/i.test(part)) inCode = Math.max(0, inCode - 1);
        return part;
      }
      return inCode > 0 ? part : part.replace(re, (m) => `<span class="jira-mentions-at">${m}</span>`);
    })
    .join('');
}

/** A display name without the `@` it may already carry, so a mention never reads `@@name` — the server's own rule for the node it posts. */
const bareName = (name: string): string => name.replace(/^@+/, '');

/**
 * The Markdown a reply becomes once Jira holds it: `@<to>` before the text, placed by the rule `replyDoc` (server/src/jira/adf-write.ts) applies to the ADF
 * it posts — opening the first paragraph, followed by a space, when the reply opens with a paragraph; in a paragraph of its own, a blank line before the
 * text, when it opens with a heading, a list, code, a quote, a rule or a table (a mention inside a heading would make the name a heading). The first block
 * is decided by `marked`'s lexer, the one the server uses, so the editor's preview and the posted comment place it where Jira will. `to` null — a mention
 * Jira sent without an author — is the text alone, as the server posts no mention node then.
 *
 * The text and the name are prepared as `replyDoc` prepares them (#881): CRLF is LF, blank lines at the start and whitespace at the end go, a leading `@` on
 * the name goes. The first line's own indent stays, because four spaces open a code block. `jira-mentions-lib.test.ts` runs one table through both sides.
 */
export function replyMarkdown(to: string | null, text: string): string {
  const source = text.replace(/\r\n?/g, '\n').replace(/^(?:[^\S\n]*\n)+/, '').trimEnd();
  if (to === null) return source;
  const at = `@${bareName(to)}`;
  const first = marked.lexer(source, { gfm: true }).find((t) => t.type !== 'space');
  if (first === undefined) return at;
  return first.type === 'paragraph' ? `${at} ${source}` : `${at}\n\n${source}`;
}

// ── Draft a reply ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Where a ticket's reply draft stands. `idle`: no session, no draft. `drafting`: a session (even one still starting, `sessionId: null`) and no draft.
 * `ready`: a draft and no session, or a draft the live session itself wrote. `replacing`: a draft from an older session while a newer one is live — the
 * old text stays editable and postable until the new one overwrites it.
 */
export function draftState(issue: JiraMentionIssue): 'idle' | 'drafting' | 'ready' | 'replacing' {
  const { draft, session } = issue;
  if (!draft) return session ? 'drafting' : 'idle';
  if (!session || session.sessionId === draft.sessionId) return 'ready';
  return 'replacing';
}

/**
 * Who a reply is addressed to: the author of the newest open mention (`mentions` is newest first), or `null` when none is left — or when that author has no
 * account id (an app, a deleted account): the server posts no mention then, so naming `Someone` would promise a notification nobody gets (#881).
 */
export function replyTo(issue: JiraMentionIssue): { accountId: string; name: string } | null {
  const a = issue.mentions[0]?.author;
  return a === undefined || a.accountId === '' ? null : { accountId: a.accountId, name: bareName(a.name) };
}

/** The `@ N` mark's words (§8.9.7): the chip's label and the sentence a screen reader and the hover title both say, singular for one. */
export function mentionMarkText(n: number): { label: string; title: string } {
  return { label: `@ ${n}`, title: `${n} ${n === 1 ? 'mention waits' : 'mentions wait'} for your answer` };
}
