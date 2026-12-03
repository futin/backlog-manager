import { TRACK_CELLS, TRACK_LABEL, type TrackCell, type TrackValue } from '../../lib/pr-track';

/**
 * The four-cell track every GitHub › PRs row draws (.claude/DESIGN.md §8.11, "Row anatomy"; spec `2026-12-02-prs-track-redesign-design.md` §4.1, mock
 * `B-Track.dc.html` `.track` / `.c`): Checks, Review, Base and Merge, in that fixed order and in a fixed column, so a reader scanning down a list compares like
 * with like — the one thing a wrap of pills could never give. Each cell is a tone and a short word, and both are `trackCells`' (`lib/pr-track.ts`); this
 * component only places them, so Cards and List cannot word one PR two ways.
 *
 * **Hue is never the only carrier.** The word is always text, and each cell also carries its column's name as a visually hidden lead (`Checks: 9 passed`),
 * because the visible column labels live in a separate header row (`PrTrackHeader`) a screen reader walking one row never meets. The dot is decoration —
 * the word says the same — and so is `aria-hidden`.
 *
 * `data-tone` is the stylesheet's hook (`.prs-track-cell[data-tone=…]`) and the tests' handle: one attribute rather than six modifier classes, as the board's
 * other toned marks do (`.jira-dlv-word[data-tone]`).
 */
export function PrTrack({ cells }: { cells: Record<TrackCell, TrackValue> }) {
  return (
    <div className="prs-track">
      {TRACK_CELLS.map((cell) => (
        <span key={cell} className="prs-track-cell" data-cell={cell} data-tone={cells[cell].tone}>
          <span className="prs-track-dot" aria-hidden="true" />
          <span className="sr-only">{`${TRACK_LABEL[cell]}: `}</span>
          <span className="prs-track-word">{cells[cell].word}</span>
        </span>
      ))}
    </div>
  );
}

/**
 * The track's column labels (mock `B-Track.dc.html`, the per-card header over the cells; `E-List.dc.html`, the table head): the same four-column grid as
 * `PrTrack`, so a label sits over its cell at any width. `aria-hidden`, because every cell already names its column to a screen reader, and a header read
 * once at the top of a list of rows says nothing a reader can still place by the tenth row.
 */
export function PrTrackHeader() {
  return (
    <div className="prs-track prs-track-head" aria-hidden="true">
      {TRACK_CELLS.map((cell) => (
        <span key={cell} className="prs-track-cell">
          {TRACK_LABEL[cell]}
        </span>
      ))}
    </div>
  );
}
