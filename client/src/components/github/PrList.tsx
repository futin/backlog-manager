import { useState } from 'react';
import { Chip } from '../ui/Chip';
import { Glyph } from '../ui/Glyphs';
import { Pill } from '../ui/Pill';
import { Segmented } from '../ui/Segmented';
import { PolledAge } from './PrCards';
import { PrRepoNotes } from './PrRepoNotes';
import { PrRow } from './PrRow';
import type { PrLayoutProps } from './pr-layout-props';
import {
  byCreated,
  byRepoName,
  departedOutcomes,
  prGroup,
  PR_GROUPS,
  PR_GROUP_HINT,
  PR_GROUP_LABEL,
  pressBusy,
  repoShortName,
  trackCounts,
  transientFailures,
  type PrGroup
} from '../../lib/pr-layouts';
import { mergedLine, receiptsBlock, shownRecords, unlistedHeld, type MergeRecord } from '../../lib/pr-merge-flow';
import { TRACK_CELLS, TRACK_LABEL, type TrackTone } from '../../lib/pr-track';
import { prKey } from '../../lib/prs';
import type { PrRepoView, PullRequestRow } from '../../../../shared/types';

/** One drawn row: the PR and its repo (from the payload, or from a held record's snapshot), the group it sits in, and the record when it is held. */
interface ListRow {
  key: string;
  repo: PrRepoView;
  pr: PullRequestRow;
  group: PrGroup;
  held: MergeRecord | undefined;
}

/** The tone legend under the table (spec §4.6, mock `E-List.dc.html` `.lg`): the six cell tones in the words the spec gives them. */
const LEGEND: readonly { tone: TrackTone; word: string }[] = [
  { tone: 'ok', word: 'fine' },
  { tone: 'warn', word: 'yours to fix' },
  { tone: 'bad', word: 'broken' },
  { tone: 'run', word: 'moving' },
  { tone: 'go', word: 'ready' },
  { tone: 'na', word: 'not yet' }
];

/**
 * Every row the List draws: each listed PR in the group `prGroup` puts it in — or, while the page holds its merge, the group its record kept (spec §4.6 rule 1,
 * edges 3 and 22: a re-read that would re-classify a merged PR cannot move it) — plus each held record whose PR the payload no longer lists, drawn from its
 * snapshot in the same group (`unlistedHeld`, the rule Cards draws by too, so a record on a repo no longer shown is drawn by neither), so the row does not
 * vanish under the person who pressed Merge. An update mark's presence is what puts a row In motion, as it is what makes the row say `updating…`.
 */
function listRows(props: PrLayoutProps): ListRow[] {
  const rows: ListRow[] = [];
  for (const repo of props.repos) {
    for (const pr of repo.prs) {
      const key = prKey(repo.repo, pr.number);
      const held = props.held.get(key);
      rows.push({ key, repo, pr, held, group: held?.group ?? prGroup(pr, repo, { updating: props.marks[key] !== undefined }) });
    }
  }
  for (const record of unlistedHeld(props.held.values(), props.repos)) {
    rows.push({ key: record.key, repo: record.snapshot.repo, pr: record.snapshot.pr, held: record, group: record.group });
  }
  return rows;
}

/**
 * A repo chip in the List's bar (spec §4.6, §4.7, mock `E-List.dc.html` `.chip.repo`, `F-Kept.dc.html` for the sync-off pill): `<short> N open · <polled
 * age>` with the refresh icon, the whole chip being the repo's refresh press — the List has no repo head to carry an icon of its own. Its spin, disabled state
 * and `refreshing…` are the page's `pressing` slot's (this repo's press, or an unnamed one, which reads every repo), never a busy flag of its own. The full
 * name is the title, as the Cards icon's, because the visible short name drops the owner. The accessible name is set apart from the visible text, which
 * carries the poll age and so would change every tick under a screen reader's cursor: `Refresh <owner/name> · N open`, the age left to the eye.
 */
function RepoChip({ repo, short, busy, press }: { repo: PrRepoView; short: string; busy: boolean; press: PrLayoutProps['press'] }) {
  return (
    <Chip
      size={28}
      title={`Refresh ${repo.repo}`}
      aria-label={`Refresh ${repo.repo} · ${repo.prs.length} open`}
      data-testid={`pr-chip-${repo.repo}`}
      disabled={busy}
      onClick={() => void press(repo.repo)}
      icon={
        <span className={busy ? 'prs-spin' : 'prs-refresh-glyph'}>
          <Glyph name="refresh" />
        </span>
      }
    >
      <span className="prs-list-chip-name">{short}</span>
      {`${repo.prs.length} open · `}
      {busy ? <span>refreshing…</span> : <PolledAge polledAt={repo.polledAt} />}
      {repo.syncOff !== null && <Pill tone="warn">sync off</Pill>}
    </Chip>
  );
}

/**
 * GitHub › PRs, List layout (.claude/DESIGN.md §8.11, "List"; spec `2026-12-02-prs-track-redesign-design.md` §4.6, §4.3 step 3, §4.7, edges 3, 13, 23 and
 * 24; mocks `E-List.dc.html`, `F-Kept.dc.html`): one table across every shown repo, replacing Inbox (ranked cards) and Matrix (a fact table with an expansion
 * row). A row is the shared `PrRow` with its keys in the table's last column (`actions="side"`), so the cells, the split and the sub-lines are the same parts
 * Cards draws — only the placement differs (§4.4).
 *
 * **Groups by next move** (`prGroup`, drawn in `PR_GROUPS` order with `PR_GROUP_HINT`'s words): Ready to merge, Needs you, Update, In motion, Parked. Inside a
 * group the rows are oldest first (`byCreated`), across repos, so a PR that updates does not move. An empty group is not drawn; its Show segment stays with
 * count 0. The segment counts include held rows (they are drawn in their group); the header's count pills (`trackCounts`) read only the rows drawn under the
 * filter and never a held row, whose cells are no longer on screen.
 *
 * **Show filter.** A track `Segmented` over the five groups; a second click on the selected one clears it (Inbox's rule kept). No `All` segment: with nothing
 * pressed every group is drawn. The filter is this layout's own state and the fold is the page's, so a filter that hides a held row neither cancels nor delays
 * its fold (edge 3) — the row is back in its group, or folded into a receipt, when the filter is cleared.
 *
 * **The bottom block** of the table holds what left the list: the receipts of folded merges (`receiptsBlock`: landing order across repos, each repo cut to its
 * newest `DEPARTED_KEEP`), each `✓ #n <title> · <mergedLine> · <owner/name>` — the full name, because the List's rows span repos and a receipt has no row
 * left to borrow a label from — then each PR a non-merge write took off the list (`departedOutcomes`, `<owner/name>#n <outcome>`). Above the table only the
 * sync-off sentences remain (`PrRepoNotes part="above"`); `showing n of total` and `Can't read` sit below it with the tone legend.
 *
 * **Empty.** No row, no receipt and no departed line → `no open pull requests`, and not even that while a shown repo failed to read (its `Can't read` line
 * says what the page does not know). A held row or a receipt keeps the table, header included, so the last merge's receipt is not orphaned (edge 23). A
 * selected group with nothing in it says `No pull request in this group.` inside the table.
 *
 * No expansion and no row focus: every action is on the row and the cells say why, so a row is not a toggle (Matrix's `aria-expanded` rows are gone).
 */
export function PrList(props: PrLayoutProps) {
  const [filter, setFilter] = useState<PrGroup | null>(null);
  const rows = listRows(props);
  const byGroup = new Map<PrGroup, ListRow[]>(PR_GROUPS.map((g) => [g, []]));
  for (const row of rows) byGroup.get(row.group)?.push(row);
  for (const list of byGroup.values()) list.sort((a, b) => byCreated(a.pr, b.pr));

  const drawnGroups = PR_GROUPS.filter((g) => (filter === null || filter === g) && (byGroup.get(g)?.length ?? 0) > 0);
  const counts = trackCounts(drawnGroups.flatMap((g) => byGroup.get(g) ?? []).filter((row) => row.held === undefined));
  const receipts = receiptsBlock(shownRecords(props.receipts, props.repos));
  const departed = departedOutcomes(props.outcomes, props.repos);

  // A chip per repo with something on screen (spec §4.5): an open PR, a held row or a receipt; by full name, as every per-repo thing on the page is.
  const kept = new Set<string>([...rows.map((row) => row.repo.repo), ...receipts.map((r) => r.repo)]);
  const chipRepos = [...props.repos].sort(byRepoName).filter((repo) => repo.prs.length > 0 || kept.has(repo.repo));
  const names = props.repos.map((repo) => repo.repo);

  const empty = rows.length === 0 && receipts.length === 0 && departed.length === 0;

  return (
    <div className="prs-list-layout" data-testid="pr-list">
      <PrRepoNotes repos={props.repos} part="above" />
      <div className="prs-list-bar">
        {/* The mock's `Show` lead-in; the group's own `aria-label` says it to a screen reader, so the visible word is not read twice. */}
        <span className="prs-list-lbl" aria-hidden="true">
          Show
        </span>
        {/* The page's box around the primitive, so a phone scrolls the five segments sideways instead of wrapping each label (`.prs-list-show`). */}
        <div className="prs-list-show">
          <Segmented<PrGroup | 'all'>
            label="Show"
            skin="track"
            value={filter ?? 'all'}
            options={PR_GROUPS.map((g) => ({ value: g, label: PR_GROUP_LABEL[g], count: byGroup.get(g)?.length ?? 0 }))}
            onChange={(v) => setFilter((current) => (v === 'all' || current === v ? null : v))}
          />
        </div>
        {chipRepos.length > 0 && (
          <div className="prs-list-chips">
            {chipRepos.map((repo) => (
              <RepoChip key={repo.repo} repo={repo} short={repoShortName(repo.repo, names)} busy={pressBusy(props.pressing, repo.repo)} press={props.press} />
            ))}
          </div>
        )}
      </div>
      {empty ? (
        transientFailures(props.repos).length === 0 && <p className="prs-status">no open pull requests</p>
      ) : (
        <>
          <div className="prs-list-table" data-testid="pr-list-table">
            <div className="prs-list-head" data-testid="pr-list-head">
              <span aria-hidden="true" />
              <span>Pull request</span>
              {TRACK_CELLS.map((cell) => (
                <span key={cell} className="prs-list-head-cell" data-testid={`pr-list-head-${cell}`}>
                  {TRACK_LABEL[cell]}
                  {counts[cell].bad > 0 && <Pill tone="bad">{counts[cell].bad}</Pill>}
                  {counts[cell].warn > 0 && <Pill tone="warn">{counts[cell].warn}</Pill>}
                  {/* Green on Merge only (spec §4.6): a `go` cell is a ready merge, and the other cells have no ready state worth counting. */}
                  {cell === 'merge' && counts[cell].go > 0 && <Pill tone="done">{counts[cell].go}</Pill>}
                </span>
              ))}
              <span aria-hidden="true" />
            </div>
            {filter !== null && drawnGroups.length === 0 && <p className="prs-list-none">No pull request in this group.</p>}
            {drawnGroups.map((g) => {
              const list = byGroup.get(g) ?? [];
              return (
                <section key={g} className="prs-list-section" data-testid={`pr-group-${g}`} aria-label={PR_GROUP_LABEL[g]}>
                  <div className="prs-list-group">
                    <span className="prs-list-group-name">{PR_GROUP_LABEL[g]}</span>
                    <Pill tone="neutral">{list.length}</Pill>
                    <span className="prs-list-group-hint">{PR_GROUP_HINT[g]}</span>
                  </div>
                  <ul className="prs-list-rows">
                    {list.map((row) => (
                      <PrRow
                        key={row.key}
                        repo={row.repo}
                        pr={row.pr}
                        props={props}
                        tileSize={28}
                        merging={props.merging.has(row.key)}
                        held={row.held}
                        showRepo
                        repoLabel={repoShortName(row.repo.repo, names)}
                        actions="side"
                        onMerge={props.onMerge}
                      />
                    ))}
                  </ul>
                </section>
              );
            })}
            {(receipts.length > 0 || departed.length > 0) && (
              <div className="prs-list-foot" data-testid="pr-list-foot">
                {receipts.map((r) => (
                  <p key={r.key} className="prs-outcome prs-receipt" data-testid={`pr-receipt-${r.key}`}>
                    <span className="prs-receipt-mark" aria-hidden="true">
                      ✓
                    </span>
                    {` #${r.number} ${r.title} · ${mergedLine(r, props.now)} · ${r.repo}`}
                  </p>
                ))}
                {departed.map(({ key, outcome }) => (
                  <p
                    key={key}
                    className={outcome.kind === 'error' ? 'prs-outcome prs-outcome-error' : 'prs-outcome'}
                    role="status"
                    data-testid={`pr-departed-${key}`}
                  >
                    {`${key} ${outcome.text}`}
                  </p>
                ))}
              </div>
            )}
          </div>
          <div className="prs-list-legend" data-testid="pr-list-legend">
            {LEGEND.map(({ tone, word }) => (
              <span key={tone} className="prs-track-cell" data-tone={tone}>
                <span className="prs-track-dot" aria-hidden="true" />
                {word}
              </span>
            ))}
          </div>
        </>
      )}
      <PrRepoNotes repos={props.repos} part="below" />
    </div>
  );
}
