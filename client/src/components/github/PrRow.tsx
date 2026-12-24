import type { ReactNode } from 'react';
import { Glyph } from '../ui/Glyphs';
import { GlyphTile } from '../ui/GlyphTile';
import { Pill } from '../ui/Pill';
import { PrActions } from './PrActions';
import { PrSubLines } from './PrSubLines';
import { PrTrack } from './PrTrack';
import { useSettings } from '../../hooks/useSettings';
import { sessionUrl } from '../../lib/agents';
import { shortSession } from '../../lib/tracker';
import { resolveOrigin } from '../../../../shared/pr-origin';
import type { PrLayoutProps } from './pr-layout-props';
import { mergedLine, type MergeRecord } from '../../lib/pr-merge-flow';
import { ageText, checksGlyph, checksTone } from '../../lib/pr-layouts';
import { prRunWarning } from '../../lib/pr-run';
import { trackCells } from '../../lib/pr-track';
import { prKey } from '../../lib/prs';
import type { MergeMethod, PrRepoView, PrWriteResult, PullRequestRow } from '../../../../shared/types';

/**
 * One pull request's row, the anatomy every GitHub › PRs layout with rows shares (.claude/DESIGN.md §8.11, "Row anatomy"; spec
 * `2026-12-02-prs-track-redesign-design.md` §4.1, §4.3 step 2 and §4.4; mocks `B-Track.dc.html`, `F-Kept.dc.html`): the status tile, the `#n` link and title,
 * the four-cell track (`PrTrack`), the meta line, then the sub-line stack; the next-move split sits where `actions` puts it. It decides nothing — the cells are
 * `trackCells`', the split `nextMove`'s, the tile `checksTone` / `checksGlyph`, the warning `prRunWarning` — so the layouts that draw it cannot read one PR
 * two ways.
 *
 * **No pills.** The wrap of fact pills (`prPills`) is gone from rows: every fact it carried now has a cell (auto-merge in Merge, draft in Review and Merge).
 * The one pill left is the run warning, at the meta line's end, because a run working the branch is not a fact about the PR and has no cell.
 *
 * **Meta line.** `repo · author · head → base · opened <age>`, each `·` trailing inside the item before it so a wrap can never strand one. The age is from
 * `createdAt`, matching the page's sort (oldest first, `byCreated`); an unreadable stamp drops the part rather than printing a wrong one. The repo label leads
 * only with `showRepo` (the List, whose rows are a list across repos; a Cards row sits under its repo's head).
 *
 * **Merging and merged in place** (spec §4.3). While `merging`, the tile is a turning arc instead of the checks mark and the cells and split say so
 * (`merging…`, `Merging…`), both read off the same flag. Once the page holds a `MergeRecord` for the row (`held`), the row is drawn from that record alone:
 * the merged tint, the merged glyph for a tile, the title, and `mergedLine`'s sentence across where the cells were — no cells and no actions, because
 * nothing on a merged PR can be pressed, and the PR may already be gone from the payload the cells would read.
 *
 * **What the layout hands in.** `tileSize` is 40 or 28 (the mocks' `.tile.lg` and `.tile`): the row does not guess which layout drew it. `repoLabel` is the
 * short name the layout computed from the shown set. `onMerge` is the row's own, carrying the method, so a menu's method row merges with what it says.
 *
 * **Where the keys sit** (`actions`, spec §4.4: same parts, layout-specific placement). `side` puts the split and the GitHub link last in the row, after the
 * text (the List's table gives them its last column, mock `E-List.dc.html`). `title` puts them at the end of the title line (Cards, mock `B-Track.dc.html` `.pr-top > .acts`), so the track spans the whole text column under
 * the title, every row's track is the same width as its card's column labels, and none shifts with the width of its own next move. It is the same
 * `PrActions` either way: only its parent changes, so no layout forks the split, its menu or its busy state.
 *
 * The row is keyed by the caller on `<repo>#<number>`, never by index, so a re-read that reorders the list cannot remount a row under the person's eye — nor
 * hand a held record's merged-in-place drawing to the row that now sits in its slot.
 */
export function PrRow({
  repo,
  pr,
  props,
  tileSize,
  merging,
  held,
  showRepo,
  repoLabel,
  actions,
  onMerge
}: {
  repo: PrRepoView;
  pr: PullRequestRow;
  props: PrLayoutProps;
  tileSize: 28 | 40;
  /** A merge of this PR is in flight (the page's `merging` set, spec §4.3 step 1). */
  merging: boolean;
  /** The page's record of this PR's merge, once the answer said merged: the row draws merged in place from it. */
  held: MergeRecord | undefined;
  /** Lead the meta line with the repo label — the List's rows span repos; a Cards row sits under its repo's head. */
  showRepo: boolean;
  repoLabel?: string;
  /** Where the keys sit: `title` at the end of the title line (Cards), `side` in a column beside the text. Required, so no layout inherits the other's. */
  actions: 'title' | 'side';
  onMerge: (repo: PrRepoView, pr: PullRequestRow, method: MergeMethod) => void;
}) {
  const key = prKey(repo.repo, pr.number);

  if (held !== undefined) {
    return (
      <li className="prs-row prs-row-merged" data-testid={`pr-row-${key}`}>
        <span className="prs-tile prs-tile-merged" data-tile="merged" data-size={tileSize}>
          <Glyph name="merge" size={tileSize === 40 ? 16 : 14} />
        </span>
        <div className="prs-row-main">
          <div className="prs-row-title">
            <a className="prs-num" href={pr.url} target="_blank" rel="noreferrer noopener">
              #{pr.number}
            </a>
            <span className="prs-title" title={held.title}>
              {held.title}
            </span>
          </div>
          {/* `role="status"`: the sentence appears in place of the controls a keyboard reader may have just pressed, so it is announced, not found. */}
          <p className="prs-merged-line" role="status">
            {mergedLine(held, props.now)}
          </p>
        </div>
      </li>
    );
  }

  // The mark's presence, not its clock: `Update` frees, and `updating…` leaves the row, only when the page's timer has judged the re-read.
  const updating = props.marks[key] !== undefined;
  const outcome = props.outcomes[key];
  const resolveState = props.resolves.get(key);
  const warning = prRunWarning(pr, repo.repo, props.ctx, props.now);
  const author = pr.author ?? 'ghost';
  const age = ageText(pr.createdAt, props.now);
  const metaItems: { key: string; node: ReactNode }[] = [];
  if (showRepo && repoLabel !== undefined) {
    metaItems.push({
      key: 'repo',
      // The full name on hover: the short form drops the owner, which is the one thing two same-named repos would differ by.
      node: (
        <span className="prs-row-repo" title={repo.repo}>
          {repoLabel}
        </span>
      )
    });
  }
  metaItems.push({
    key: 'author',
    node: (
      <span className="prs-author">
        {/* The mock's initials disc (`.av`, as the Jira card's foot draws one): one letter, uppercased HERE, because design guard 4 allows exactly one
            `text-transform` rule. Decoration — the login is written beside it. */}
        <span className="prs-av" aria-hidden="true">
          {Array.from(author)[0].toUpperCase()}
        </span>
        <span>{author}</span>
      </span>
    )
  });
  metaItems.push({
    key: 'branches',
    node: (
      <span className="prs-branch-pair">
        <Glyph name="branch" />
        <span className="prs-branches">{`${pr.head} → ${pr.base}`}</span>
      </span>
    )
  });
  if (age !== null) metaItems.push({ key: 'age', node: <span>{`opened ${age}`}</span> });
  if (pr.origin !== null) metaItems.push({ key: 'origin', node: <PrOrigin origin={pr.origin} dashboards={props.dashboards} /> });
  const write = (call: () => Promise<PrWriteResult>) => props.write(key, repo.repo, pr.headSha, call);
  const keys = (
    <PrActions
      repo={repo}
      pr={pr}
      updating={updating}
      busy={props.inFlight.has(key)}
      merging={merging}
      onMerge={(method) => onMerge(repo, pr, method)}
      onWrite={write}
      warning={warning}
      gate={props.gateFor(repo.repo)}
      resolveState={resolveState}
      onResolve={() => void props.resolve(key, repo.repo, pr.number)}
    />
  );
  return (
    <li className="prs-row" data-testid={`pr-row-${key}`}>
      {merging ? (
        // The spinner tile (spec §4.1): a page-own box rather than `GlyphTile`, whose tones are fixed marks; the arc turns inside `.prs-spin`, which owns the
        // motion. Under reduced motion CSS hides the arc and shows the merge glyph beside it (spec §4.9: a frozen arc reads as a stalled spinner), so both are in
        // the DOM and both `aria-hidden` (`Glyph` always is) — the row's words and the disabled `Merging…` split carry the meaning.
        <span className="prs-tile" data-tile="merging" data-size={tileSize}>
          <span className="prs-spin">
            <Glyph name="spin" size={tileSize === 40 ? 16 : 14} />
          </span>
          <span className="prs-merge-rest">
            <Glyph name="merge" size={tileSize === 40 ? 16 : 14} />
          </span>
        </span>
      ) : (
        <GlyphTile glyph={checksGlyph(pr.checks)} tone={checksTone(pr.checks)} size={tileSize} />
      )}
      <div className="prs-row-main">
        <div className={actions === 'title' ? 'prs-row-title prs-row-top' : 'prs-row-title'}>
          <a className="prs-num" href={pr.url} target="_blank" rel="noreferrer noopener">
            #{pr.number}
          </a>
          {/* The full title on hover: the line ellipsises (`.prs-title`, both mocks' `.ttl`), and this is where the cut-off end can still be read. */}
          <span className="prs-title" title={pr.title}>
            {pr.title}
          </span>
          {actions === 'title' && keys}
        </div>
        <PrTrack cells={trackCells(pr, repo, { merging, updating })} />
        <div className="prs-line">
          <div className="prs-meta">
            {metaItems.map((item, i) => (
              // Each separator is the TRAILING child of the item before it, so a wrap can never strand a `·` at the start of a line or leave one alone at the
              // end of one: the item and its dot are one flex item and break together. The last item has none.
              <span key={item.key} className="prs-meta-item">
                {item.node}
                {i < metaItems.length - 1 && (
                  <span className="prs-sep" aria-hidden="true">
                    ·
                  </span>
                )}
              </span>
            ))}
            {warning !== null && <Pill tone="warn">{warning}</Pill>}
          </div>
        </div>
        <div className="prs-subs">
          <PrSubLines repo={repo} pr={pr} updating={updating} outcome={outcome} resolveState={resolveState} />
        </div>
      </div>
      {actions === 'side' && keys}
    </li>
  );
}

/**
 * The session that opened the PR (stamp parsed server-side, `resolveOrigin` picks the dashboard). A resolved origin is a `session ↗` text link, as the
 * resolve line's is: Home's through the per-device Settings `linkBase` (Home's own agents URL is Docker-internal, unreachable from a browser), a remote's
 * through its entry's `url`. The label names the dashboard only when there is more than one to confuse. Unresolved — no view, an unknown machine, or a
 * stamp without one beside remotes — is the short id as plain text, never a guessed link: a wrong one opens another machine's session list. An orchestrate
 * PR's item sessions sit behind a disclosure, since a run's PR can name dozens and the line must stay a line; they live on the driver's dashboard.
 */
function PrOrigin({ origin, dashboards }: { origin: NonNullable<PullRequestRow['origin']>; dashboards: PrLayoutProps['dashboards'] }) {
  const { settings } = useSettings();
  const target = resolveOrigin(origin, dashboards);
  if (target === null) {
    const where = origin.machine === null ? ', machine not recorded' : ` on ${origin.machine}`;
    return (
      <span className="prs-origin" title={`session ${origin.session}${where}`}>
        {`session ${shortSession(origin.session)}`}
      </span>
    );
  }
  const base = target.kind === 'home' ? settings.linkBase : target.linkBase;
  // Labelled once another machine exists to tell it from; a second entry of this machine is not one (`resolveOrigin` skips it the same way).
  const labelled = target.kind === 'remote' || (dashboards !== null && dashboards.dashboards.some((d) => !d.local));
  return (
    <span className="prs-origin">
      <a className="prs-textlink" href={sessionUrl(base, origin.session)} target="_blank" rel="noreferrer">
        session ↗
      </a>
      {labelled && ` (${target.label})`}
      {origin.items.length > 0 && (
        <details className="prs-origin-items">
          <summary>{`${origin.items.length} item${origin.items.length === 1 ? '' : 's'}`}</summary>
          {origin.items.map((it) => (
            <a key={it.id} className="prs-textlink" href={sessionUrl(base, it.session)} target="_blank" rel="noreferrer">
              {`item ${it.id} ↗`}
            </a>
          ))}
        </details>
      )}
    </span>
  );
}
