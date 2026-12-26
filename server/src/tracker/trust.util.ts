/**
 * trust.util.ts — who counts as inside the repository (#266, #341, #595). Pure: the permission verdicts are handed in as a `WriterLookup`.
 *
 * Its own file rather than a part of `claim.ts` since #914: the marker reader (`marker.util.ts`) applies this rule for `claim.ts`, so the rule living there
 * would have made the two import each other.
 */

/**
 * The authors whose comments can carry a claim (#266): every account a token this app holds can belong to, since writing a claim needs write access.
 *
 * Read off `author_association`, which GitHub sets on every comment, rather than compared with the token's own login: two machines on one repo may hold
 * two people's tokens, and both are legitimate claimants. An absent field is trusted — it means the comment was built here, not received — because every
 * comment the API returns carries one, so the case this check exists for always states its association.
 *
 * `OWNER` is trusted on its say-so. `MEMBER` and `COLLABORATOR` are NOT (#595): on an organisation-owned repo `MEMBER` is any member of the org, whose base
 * permission may be read or none, and `COLLABORATOR` includes outside collaborators granted read or triage — so the association names a relationship, not
 * write access, and a read-only account could post a claim with a `pin` (vetting a stranger's plan), a fresh live claim (blocking every real session), or
 * an attention marker. Those two are trusted only once the server has READ the account's repository permission as write or admin — `writers(login)`,
 * `TrackerPollerService.writer`, filled by `resolveWriters` from `GET /repos/{repo}/collaborators/{login}/permission`.
 */
const OWNER_ASSOCIATION = 'OWNER';

/** The two associations that say "related to the repository" without saying "may write to it" (#595) — trusted only behind a permission read. */
const VERIFIED_ASSOCIATIONS: ReadonlySet<string> = new Set(['MEMBER', 'COLLABORATOR']);

/**
 * The verdict a permission read left for one login (#595): `true` write or admin, `false` read, none or not a collaborator, `undefined` not resolved yet.
 * A REQUIRED parameter of every reader of the trust rule, never defaulted, so no caller can quietly keep the association-only rule this replaced.
 */
export type WriterLookup = (login: string) => boolean | undefined;

/**
 * The one trust rule over an `author_association` (#341), for a comment and an issue alike: absent, `OWNER`, or `MEMBER`/`COLLABORATOR` whose repository
 * permission `writers` answers as write (#595). Absent is trusted for the reason above — every comment and every issue the API returns states one, so only an
 * object built here carries none. `mapIssue` reads it on the issue's author to decide `unvetted`; `readMarked` (`marker.util.ts`) reads it on the author of
 * every comment a marker is read from. One function, so an issue and a comment can never disagree about who is inside.
 *
 * FAIL CLOSED: a `MEMBER`/`COLLABORATOR` whose verdict is `false` or not resolved yet (`undefined`), or who carries no login to look up, is untrusted.
 * Fail-open would reopen the hole whenever GitHub is slow to answer the permission read, and the cost of closed is bounded — the poller resolves every such
 * login on its next sync, and `GithubSource.allClaims` resolves before it parses and refuses outright while a claimant stays unresolved (`unresolvedClaimants`), so a real claimant
 * never loses — or silently wins — a race on an unresolved cache.
 */
export function trustedAssociation(assoc: string | undefined, login: string | null | undefined, writers: WriterLookup): boolean {
  if (assoc === undefined || assoc === OWNER_ASSOCIATION) return true;
  if (!VERIFIED_ASSOCIATIONS.has(assoc)) return false;
  return typeof login === 'string' && login !== '' && writers(login) === true;
}

/**
 * The logins among `authors` whose trust waits on a permission read (#595): every distinct login whose association is `MEMBER` or `COLLABORATOR`. `OWNER`,
 * absent and outsider associations never cost a request, so a user-owned repo whose comments are all the owner's asks GitHub nothing.
 */
export function writerLogins(authors: Iterable<{ author_association?: string; user?: { login: string } | null }>): Set<string> {
  const out = new Set<string>();
  for (const author of authors) {
    const login = author.user?.login;
    if (author.author_association !== undefined && VERIFIED_ASSOCIATIONS.has(author.author_association) && typeof login === 'string' && login !== '') {
      out.add(login);
    }
  }
  return out;
}
