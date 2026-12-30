import type { GithubComment } from './github.client';
import { trustedAssociation, type WriterLookup } from './trust.util';

/**
 * marker.util.ts — the one reader of a `bm:` comment marker (#914). Pure, like every parser that calls it.
 *
 * A comment is one of this app's records only when BOTH of these hold, and this file is the only place either is decided:
 *
 * 1. **A repo writer wrote it** — `trustedAssociation`. On a public repository anybody can comment.
 * 2. **The marker is line 1**, which is where every writer of ours puts it. The author check alone is not enough: our own comments carry text we did not
 *    write (an Outcome that quotes an issue, a note pasted by a person), so a stranger's complete `bm:claim` record quoted under one sentence of ours has a
 *    trusted author and, read "anywhere in the body", was a valid claim — `pin` included, which vets the stranger's plan for execution.
 *
 * Before this file each marker had its own parser, and two of the three had forgotten the second check. `test/guards/marker-readers.test.ts` lists every file
 * that names a marker and fails on one that tests for it by hand, so the next marker cannot get its own parser either.
 *
 * Line 1 means line 1: no blank line and no space before it. One trailing `\r` is ignored, because an edit in GitHub's web form saves CRLF line endings.
 */

/** A fixed line, or a pattern for a marker that carries fields. Either has to account for the WHOLE line; a pattern must not be global or sticky. */
export type Marker = string | RegExp;

/** Any marker of this app's, known to this build or not. For a writer refusing free text that would open like a record, never for reading one. */
export const ANY_MARKER_LINE = /^<!-- bm:[\s\S]*$/;

/** Line 1 without its `\r`, and everything after its line break. */
function splitFirstLine(text: string): { first: string; rest: string } {
  const newline = text.indexOf('\n');
  if (newline === -1) return { first: text.replace(/\r$/, ''), rest: '' };
  return { first: text.slice(0, newline).replace(/\r$/, ''), rest: text.slice(newline + 1) };
}

/** The match over a whole line, or `null`. The length test is what keeps a pattern written without `^` or `$` from accepting a marker mid-line. */
function matchLine(line: string, marker: Marker): readonly string[] | null {
  if (typeof marker === 'string') return line === marker ? [line] : null;
  const match = marker.exec(line);
  return match !== null && match[0].length === line.length ? match : null;
}

/**
 * Is `marker` on line 1 of this text? The position half alone, for the callers whose question is not "is this a record": which authors a claim read has to
 * ask GitHub about (`claimantLogins`, `unresolvedClaimants`), and which free text a write route refuses. Anything that ACTS on a comment's content goes through
 * `readMarked`.
 *
 * One caller hands it no comment at all: `sectionText` (`server/src/items/parse.util.ts`) asks it about each line of an item's section, to drop the
 * `bm:groomed-at` line. So this also decides whether an empty `## Plan` or `## Fix` over that line counts as groomed on the board (#1045).
 */
export function hasMarkerLine(text: string | null | undefined, marker: Marker): boolean {
  return matchLine(splitFirstLine(text ?? '').first, marker) !== null;
}

export interface MarkedComment {
  /** The line, then the pattern's groups when `marker` is one. */
  match: readonly string[];
  /** Everything after line 1, untouched. */
  rest: string;
}

/** The marker's match and the text under it, or `null` — "an ordinary comment" — when the author is not a repo writer or the marker is not line 1. */
export function readMarked(
  comment: Pick<GithubComment, 'body' | 'author_association' | 'user'>,
  writers: WriterLookup,
  marker: Marker
): MarkedComment | null {
  const { first, rest } = splitFirstLine(comment.body ?? '');
  const match = matchLine(first, marker);
  if (match === null) return null;
  if (!trustedAssociation(comment.author_association, comment.user?.login, writers)) return null;
  return { match, rest };
}

/** A fenced JSON block with nothing but blank lines above it. Non-greedy, so it ends at the first closing fence and a later block is never read. */
const OPENING_JSON = /^(?:[ \t]*\r?\n)*```json[ \t]*\r?\n([\s\S]*?)\r?\n```/;

/**
 * The text of the JSON block that OPENS `rest`, or `null`. Both JSON records are written as marker, blank line, block, so text between the marker and the
 * block means a person or another tool wrote the comment, and it is not our record.
 */
export function openingJson(rest: string): string | null {
  return OPENING_JSON.exec(rest)?.[1] ?? null;
}
