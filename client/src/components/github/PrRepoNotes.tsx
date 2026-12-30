import { transientFailures } from '../../lib/pr-layouts';
import type { PrRepoView } from '../../../../shared/types';

/**
 * The page-level notes about repos rather than rows (.claude/DESIGN.md §8.11, "What every layout carries"; specs `2026-10-29-prs-layouts-design.md`,
 * `2026-10-30-prs-page-fixes-design.md` and `2026-12-02-prs-track-redesign-design.md` §4.6). Cards says most of this in each repo's own card; the List has
 * no card per repo, so these lines are drawn once, here, and a layout that re-wrote them would be a second place to forget one.
 *
 * `part="above"` is what a person should read before the table: each sync-off repo's server sentence once (`repo.syncOff`, never a client copy; drawn as text
 * and not in a `title`, because a phone has no hover; every disabled action already says the short `sync off`, and the repo's chip carries the pill). The
 * departed outcomes used to lead it; since the track redesign they sit in the List table's bottom block beside the receipts (`PrList`, spec §4.6: "departed
 * lines MOVE to the bottom block"), so everything that left the list is read in one place. `part="below"` is each truncated repo's `<repo>: showing n of total`
 * — the page says what it left out rather than paginating, and a note under the table cannot be mistaken for a row — then each repo that could not be read, as
 * one `Can't read · <repo> — <detail>` line (`access` when the server gave no detail). A repo that failed is not a pull request, so it is never drawn as one.
 *
 * `part="failures"` is those `Can't read` lines alone, for Cards: its card head already says `showing n of total` and `sync off`, and its departed outcomes
 * stay in the card where the row was, so the only thing it has no place of its own for is a repo it could not read.
 *
 * Nothing is drawn when there is nothing to say.
 */
export function PrRepoNotes({ repos, part }: { repos: readonly PrRepoView[]; part: 'above' | 'below' | 'failures' }) {
  if (part !== 'above') {
    const truncated = part === 'below' ? repos.filter((repo) => repo.truncated) : [];
    const failures = transientFailures(repos);
    if (truncated.length === 0 && failures.length === 0) return null;
    return (
      <div className="prs-notes">
        {truncated.map((repo) => (
          <p key={repo.repo} className="prs-notes-line" data-testid={`pr-truncated-${repo.repo}`}>
            {`${repo.repo}: showing ${repo.prs.length} of ${repo.total}`}
          </p>
        ))}
        {failures.map((repo) => (
          <p key={repo.repo} className="prs-notes-line" data-testid={`pr-cantread-${repo.repo}`}>
            {`Can't read · ${repo.repo} — ${repo.detail ?? repo.access}`}
          </p>
        ))}
      </div>
    );
  }
  const syncOff = repos.filter((repo) => repo.syncOff !== null);
  if (syncOff.length === 0) return null;
  return (
    <div className="prs-notes">
      {syncOff.map((repo) => (
        <p key={repo.repo} className="prs-notes-line" data-testid={`pr-syncoff-${repo.repo}`}>
          {repo.syncOff}
        </p>
      ))}
    </div>
  );
}
