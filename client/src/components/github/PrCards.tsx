import { Chip } from '../ui/Chip';
import { Glyph } from '../ui/Glyphs';
import { GlyphTile } from '../ui/GlyphTile';
import { Pill } from '../ui/Pill';
import { Sheet, SheetHead } from '../ui/Sheet';
import { PrRow } from './PrRow';
import { PrRepoNotes } from './PrRepoNotes';
import { PrTrackHeader } from './PrTrack';
import { useNow } from '../../hooks/useNow';
import type { PrLayoutProps } from './pr-layout-props';
import { byCreated, cardRepos, departedOutcomes, repoShortName, transientFailures } from '../../lib/pr-layouts';
import { mergedLine, receiptsByRepo, recordRepos } from '../../lib/pr-merge-flow';
import { parsePrKey, prKey } from '../../lib/prs';
import { pollAge } from '../../lib/tracker';
import type { PrRepoView, PullRequestRow } from '../../../../shared/types';

/**
 * `polled 12 s ago`, on a one-second clock of its own: the age is the only reading on the page that moves every second, so it owns its own `useNow` and
 * re-renders a span, not every row of every repo. Cards' repo heads draw it; the page's band says the newest shown repo's age through `PrBandSub`, which reads
 * the same `pollAge`. A repo never read says `not read yet` instead (spec 2026-12-02-prs-track-redesign-design.md §4.7): its head still carries a refresh
 * icon that works, so the slot says what that icon would change rather than standing empty.
 */
export function PolledAge({ polledAt }: { polledAt: string | null }) {
  const now = useNow(polledAt !== null, 1_000);
  if (polledAt === null) return <span>not read yet</span>;
  const age = pollAge(polledAt, now);
  return age === null ? null : <span>{`polled ${age} ago`}</span>;
}

/**
 * The repo's rows, oldest first (`byCreated`, spec §4.5 — a PR that updates does not move), with every held merge whose PR the payload no longer lists put
 * back from its snapshot (spec §4.3 step 3): a merged PR leaves the open list on the very re-read the merge asked for, and the row must not vanish under the
 * person who pressed Merge before the fold closes the held rows together. The snapshot goes through the same comparator as the listed rows, so it lands in
 * the slot it had rather than at the end. A held PR the payload still lists is already a row, and `PrRow` draws it merged from its record. The `N open` pill
 * keeps counting `repo.prs`: a held row is not open.
 */
function cardRows(repo: PrRepoView, held: PrLayoutProps['held']): PullRequestRow[] {
  const listed = new Set(repo.prs.map((pr) => pr.number));
  const missing = [...held.values()].filter((r) => r.repo === repo.repo && !listed.has(r.number)).map((r) => r.snapshot.pr);
  return [...repo.prs, ...missing].sort(byCreated);
}

/**
 * The head's refresh icon (spec §4.7, mock `B-Track.dc.html` `.chip.ic.ghost`): a flat 28 px icon chip named `Refresh <owner/name>` for a screen reader and
 * on hover, since it has no visible word. It presses the repo through the shell's one coalesced read, and its spin and disabled state are the page's
 * `pressing` slot's — this repo's own press, or an unnamed one, which reads every repo — never a busy flag of its own, so a card drawn mid-press is already
 * busy. The arc turns inside `.prs-spin`, the page's one spinner class, which stops under reduced motion.
 */
function RepoRefresh({ repo, busy, press }: { repo: string; busy: boolean; press: PrLayoutProps['press'] }) {
  return (
    <Chip variant="flat" size={28} aria-label={`Refresh ${repo}`} title={`Refresh ${repo}`} disabled={busy} onClick={() => void press(repo)}>
      <span className={busy ? 'prs-spin' : 'prs-refresh-glyph'}>
        <Glyph name="refresh" />
      </span>
    </Chip>
  );
}

/**
 * One repo's card: its head (a dark repo tile, the short repo name, an `N open` pill, then at the trailing edge the poll age and the refresh icon), the
 * track's column labels (`PrTrackHeader`, mock `B-Track.dc.html`'s per-card header), its rows (`PrRow`, minus the repo name the head already says), and at its
 * foot the receipts of its folded merges and a line for each PR a non-merge write of this page took off the list (.claude/DESIGN.md §8.11, "Repo heading"
 * and "Row anatomy"; spec §4.3 step 3, §4.5). A receipt is `✓ #12 <title> · Merged into main · squash · 2m ago` (`mergedLine`), the repo left out because
 * the head says it; the departed rule is `departedOutcomes'` — the same function the other layouts' notes call — so the plain `#n <text>` line has one home.
 * A card is drawn only for a repo `cardRepos` keeps, so it never says `no open pull requests`; and a repo that could not be read says so once, in the
 * `Can't read` line under the cards, not in red inside its own.
 */
function RepoSheet(props: PrLayoutProps & { repo: PrRepoView; shown: readonly string[]; receipts: PrLayoutProps['receipts'] }) {
  const { repo, outcomes, shown, receipts, pressing } = props;
  const departed = departedOutcomes(outcomes, [repo]);
  const rows = cardRows(repo, props.held);
  const busy = pressing !== null && (pressing.repo === null || pressing.repo === repo.repo);

  return (
    <Sheet as="section" className="prs-repo">
      <div className="prs-repo-inner" data-testid={`pr-repo-${repo.repo}`}>
        <div className="prs-repo-head" data-testid={`pr-head-${repo.repo}`}>
          <SheetHead
            title={
              <span className="prs-repo-title">
                <GlyphTile glyph="branch" tone="ink" size={28} />
                <span className="prs-repo-name" title={repo.repo}>
                  {repoShortName(repo.repo, shown)}
                </span>
                <span className="prs-repo-pills">
                  {repo.prs.length > 0 && <Pill>{`${repo.prs.length} open`}</Pill>}
                  {repo.syncOff !== null && <Pill tone="warn">sync off</Pill>}
                </span>
              </span>
            }
            right={
              <span className="prs-repo-trail">
                {busy ? <span>refreshing…</span> : <PolledAge polledAt={repo.polledAt} />}
                {repo.truncated && <span>{`showing ${repo.prs.length} of ${repo.total}`}</span>}
                <RepoRefresh repo={repo.repo} busy={busy} press={props.press} />
              </span>
            }
          />
          {repo.syncOff !== null && <p className="prs-note">{repo.syncOff}</p>}
        </div>
        {rows.length > 0 && (
          <>
            {/* A header row shaped like a row — the tile's column, the track, the keys' column — so each label sits over its cell (`.prs-cards-colhead`). */}
            <div className="prs-cards-colhead">
              <PrTrackHeader />
            </div>
            <ul className="prs-list" aria-label={`${repo.repo} pull requests`}>
              {rows.map((pr) => {
                const key = prKey(repo.repo, pr.number);
                return (
                  <PrRow
                    key={pr.number}
                    repo={repo}
                    pr={pr}
                    props={props}
                    tileSize={28}
                    showRepo={false}
                    actions="title"
                    merging={props.merging.has(key)}
                    held={props.held.get(key)}
                    onMerge={props.onMerge}
                  />
                );
              })}
            </ul>
          </>
        )}
        {receipts.map((r) => (
          <p key={r.key} className="prs-outcome prs-receipt" data-testid={`pr-receipt-${r.key}`}>
            <span className="prs-receipt-mark" aria-hidden="true">
              ✓
            </span>
            {` #${r.number} ${r.title} · ${mergedLine(r, props.now)}`}
          </p>
        ))}
        {departed.map(({ key, outcome }) => (
          <p key={key} className={outcome.kind === 'error' ? 'prs-outcome prs-outcome-error' : 'prs-outcome'}>
            {`#${parsePrKey(key)?.number} ${outcome.text}`}
          </p>
        ))}
      </div>
    </Sheet>
  );
}

/**
 * GitHub › PRs, Cards layout (.claude/DESIGN.md §8.11; specs `2026-10-29-prs-layouts-design.md`, "Cards", `2026-10-30-prs-page-fixes-design.md` and
 * `2026-12-02-prs-track-redesign-design.md` §4.5): one card per repo that has an open PR, a held row, a receipt or a departed outcome to show (`cardRepos`),
 * in the page's by-name order, then the `Can't read` lines (`PrRepoNotes` `failures`). An empty repo is counted in the toolbar's note instead of drawn as an
 * empty card. When there is no card and no failure, the page says `no open pull requests` once — the same two lists `emptyRepoNote` guards on, so the
 * sentence and the count never both draw. The cards flow in `.prs-cards-grid` (two-up when the pane has room, one column below); the `Can't read` lines stay
 * outside it so a note is never a grid cell beside a card.
 */
export function PrCards(props: PrLayoutProps) {
  const cards = cardRepos(props.repos, props.outcomes, recordRepos(props.held.values(), props.receipts));
  if (cards.length === 0 && transientFailures(props.repos).length === 0) return <p className="prs-status">no open pull requests</p>;
  // Every shown repo, drawn or not — the set the List hands `repoShortName` — so one repo is never shortened differently in two layouts.
  const shown = props.repos.map((repo) => repo.repo);
  const receipts = receiptsByRepo(props.receipts);
  return (
    <>
      <div className="prs-cards-grid">
        {cards.map((repo) => (
          <RepoSheet key={repo.repo} {...props} repo={repo} shown={shown} receipts={receipts.get(repo.repo) ?? []} />
        ))}
      </div>
      <PrRepoNotes repos={props.repos} outcomes={props.outcomes} part="failures" />
    </>
  );
}
