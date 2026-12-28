import { pollAge, polledPhrase } from './tracker';
import { serviceTone } from './service-status';
import type { StateTone } from './tones';
import { JIRA_BOARD_CAP } from '../../../shared/types';
import type { JiraBoardFailure, JiraBoardStatus, JiraIssueDetail } from '../../../shared/types';
import type { JiraProgress } from './jira-lanes';

/**
 * jira-copy.ts — the sentences the Jira surfaces print about a board and its lanes: progress, lane counts, failures and the band's sub-line.
 *
 * Split out of `lib/jira.ts` (#696), whose file header holds the rules every `lib/jira*.ts` module keeps — above all, nothing reads a clock of
 * its own: `now` is a required parameter wherever an age is printed.
 */

// ── Sentences ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** `1 root`, `2 roots`; `queries` is the one plural that is not the noun plus `s`. */
const count = (n: number, noun: 'root' | 'query' | 'issue' | 'parent'): string => `${n} ${n === 1 ? noun : noun === 'query' ? 'queries' : `${noun}s`}`;

/** The same, or `null` for zero, which every sentence below omits rather than print. */
const countOrNull = (n: number, noun: 'root' | 'query' | 'issue'): string | null => (n > 0 ? count(n, noun) : null);

/**
 * A fold's spread as the caption under its bar (grouped-board spec §4): `2 done · 4 in progress · 3 to do`, done first — the order the bar's segments are
 * drawn in — with each zero part omitted. `null` when all three are zero, which draws no caption (and `SpreadBar` no bar).
 */
export function progressLine(p: JiraProgress): string | null {
  const parts = [p.done > 0 ? `${p.done} done` : null, p.doing > 0 ? `${p.doing} in progress` : null, p.todo > 0 ? `${p.todo} to do` : null];
  const said = parts.filter((s): s is string => s !== null);
  return said.length > 0 ? said.join(' · ') : null;
}

/**
 * A ticket's direct-children count, on the tab and on the fold: `12`, or `200+` when the server listed only the first of them (`childrenTruncated`), so a cut
 * list never reads as the whole (#881).
 */
export function childrenCount(detail: Pick<JiraIssueDetail, 'children' | 'childrenTruncated'>): string {
  return `${detail.children.length}${detail.childrenTruncated === true ? '+' : ''}`;
}

/** A lane header's count (parent-lanes spec §3.2): the matching issues of its subtree, `1 issue` / `n issues`. */
export function laneCountText(n: number): string {
  return count(n, 'issue');
}

/**
 * What the last sweep could not read, as one phrase: Jira's own message for the FIRST failure, `+N more` when there are several. `null` when there is
 * nothing to say. The one derivation behind the Band's red sub-line and the Setup row's red failure — Jira's sentence ("Field 'foo' does not exist") is
 * the one a person can act on, and two surfaces must not word one failure two ways.
 */
export function failurePhrase(failures: readonly JiraBoardFailure[]): string | null {
  if (failures.length === 0) return null;
  const more = failures.length - 1;
  return `${failures[0].message}${more > 0 ? ` +${more} more` : ''}`;
}

/**
 * The Board page's sub-line under the band: `acme.atlassian.net · 14 issues from 2 roots and 1 query · polled 12 s ago`. A zero source is omitted rather
 * than printed as `0 roots`, since a query-only board has no roots to count.
 *
 * `failing` is true whenever the last sweep could not read a root or a query, and the text then names Jira's own message for the FIRST failure (`+N more`
 * when there are several) — a partial list must never read as a whole one, and Jira's sentence ("Field 'foo' does not exist") is the one a person can act
 * on. A truncated list ends on the cap, always last, so it is never mistaken for the whole of the board either.
 *
 * `counts` is the loaded list's two numbers (parent-lanes spec §6.1): its issues and its lanes with a parent behind them, `No parent` not counted — on the
 * Board, what its filters keep (`matching`, `viewParents`), on the Sessions page, which filters sessions and not issues, the whole list (`laneParents`).
 * With it, the issue count is the list's own rather than the status
 * poll's `board.count` — a different poller that can disagree with the list for one interval, and a line that says "16 issues · 8 parents" has to count
 * one list — and an `M parents` part follows the sources whenever there is a parent to count (`1 parent` in the singular). `null` means the list has not
 * loaded, and reads today's line from `board.count`, with no parents part. Required, with no default, for `now`'s reason: a default is how the next call
 * site forgets it. The Board and the Sessions page both read it, so the two bands cannot word one count two ways.
 *
 * The band draws the line as pills (mock A, 2026-11-18; DESIGN.md §8.9.1), so the sentence also comes apart: `site`; `facts`, one pill each — the issue
 * count, the parents, each non-zero source, and the cap last; `failure`, the same phrase, drawn as its own red pill so a failed sweep reddens one pill and
 * not the counts beside it; `age` (`12 s ago`, or `null` before the first poll) beside a dot in `tone`; and `polled`, the age's whole phrase, for the
 * dot's title and the screen reader. `text` stays the full sentence, the row's `title`, built from the same parts so the two cannot disagree.
 *
 * `tone` is the shell's Jira chip's (`serviceTone`) over this one board — green on time, amber past twice its own interval, grey before the first poll and
 * for a board whose sync is off — except that a failed sweep is red whatever its age: a fresh poll that could not read a query is not on time.
 */
export function bandSub(
  board: JiraBoardStatus,
  site: string,
  now: number,
  counts: { issues: number; parents: number } | null
): { text: string; failing: boolean; site: string; facts: string[]; failure: string | null; age: string | null; polled: string; tone: StateTone } {
  const sourceList = [countOrNull(board.roots.length, 'root'), countOrNull(board.queries.length, 'query')].filter((s): s is string => s !== null);
  const issues = count(counts === null ? board.count : counts.issues, 'issue');
  const parents = counts !== null && counts.parents > 0 ? count(counts.parents, 'parent') : null;
  const polled = polledPhrase(board.polledAt, now);
  const failure = failurePhrase(board.failures);
  // The server's own cap, read from `shared/` so the band can never name a number the poller no longer keeps.
  const cap = board.truncated ? `first ${JIRA_BOARD_CAP} shown` : null;

  const sentence = [site, `${issues}${sourceList.length > 0 ? ` from ${sourceList.join(' and ')}` : ''}`, parents, polled, failure, cap];
  const facts = [issues, parents, ...sourceList, cap].filter((s): s is string => s !== null);
  const age = pollAge(board.polledAt, now);
  const tone: StateTone =
    failure !== null ? 'red' : serviceTone({ down: false, limited: false, rows: [{ polledAt: board.polledAt, interval: board.interval }] }, now);
  return {
    text: sentence.filter((s): s is string => s !== null).join(' · '),
    failing: failure !== null,
    site,
    facts,
    failure,
    age: age === null ? null : `${age} ago`,
    polled,
    tone
  };
}

/**
 * Setup's one line per board (and its `facts` / `age` halves, which the row draws as pills and a quiet age): `2 roots · 1 query · 14 issues · every 1m · polled 12 s ago`. Zero counts are omitted, and the failure travels beside the text
 * (`failure`, `failurePhrase`'s words) so Setup can draw it red without re-deriving it. An `off` board says `sync off` where the interval would be and `last
 * polled` where `polled` would, because for it the age is not a heartbeat but the date of the last time anyone looked.
 */
export function boardRowLine(
  board: JiraBoardStatus,
  now: number
): { text: string; facts: string[]; age: string | null; failing: boolean; failure: string | null } {
  const off = board.interval === 'off';
  // `facts` are the row's pills (`6 roots`, `every 1m`), `age` the polled phrase beside them — split so the row can draw the first as chips and the second as
  // a quiet word, while `text` (their join) stays the one sentence a screen reader or a test can read whole. `age` is null for a board never swept: the
  // row then says `not polled yet` itself, and `text` keeps that wording.
  const facts = [
    countOrNull(board.roots.length, 'root'),
    countOrNull(board.queries.length, 'query'),
    countOrNull(board.count, 'issue'),
    off ? 'sync off' : `every ${board.interval}`
  ].filter((s): s is string => s !== null);
  const polled = polledPhrase(board.polledAt, now, off);
  const age = pollAge(board.polledAt, now) === null ? null : polled;
  const failure = failurePhrase(board.failures);
  return { text: [...facts, age ?? polled].join(' · '), facts, age, failing: failure !== null, failure };
}
