/**
 * Whether stamp `a` is strictly later than `b` — the one home of "this answer is newer than that one" for the server's ISO stamps (#1141). Read by the Jira
 * board's list (`useJiraBoard`), the band that names its age (`usePickedJiraBoard`) and the mentions page (`useJiraMentions`), each of which holds two
 * copies of one cache's stamp, and must act only when the other copy has moved PAST its own. A plain `!==` acts on an older one too, which re-read a whole
 * issue list that had just been read.
 *
 * Instants, not strings: the same moment can be spelled two ways. An absent or unreadable `b` is older than any real stamp; an unreadable `a` is newer than
 * nothing.
 */
export function newerStamp(a: string, b: string | null): boolean {
  const ta = Date.parse(a);
  if (Number.isNaN(ta)) return false;
  const tb = b === null ? NaN : Date.parse(b);
  return Number.isNaN(tb) || ta > tb;
}
