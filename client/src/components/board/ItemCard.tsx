import { elapsedSince, formatCreated } from '../../lib/item-age';
import { heldStripFor, liveBarFor, queuedStripFor, type RunCardState } from '../../lib/live-bar';
import { pointsText } from '../../lib/orchestrate-draft';
import type { ProjectHues } from '../../lib/project-hue';
import { stopCardPress } from '../ui/CardPress';
import { Dot } from '../ui/Dot';
import { LiveStrip } from '../ui/LiveStrip';
import { Marker, type MarkerTone } from '../ui/Marker';
import { DispatchButton, dispatchAvailable } from './DispatchButton';
import type { AgentsStatus, BacklogItem } from '../../../../shared/types';
import { useTimeZone } from '../../hooks/TimeZoneContext';

/**
 * The two `kind:` values a refactor may carry. An enum here rather than a
 * clamp on the read side (see BacklogItem.kind in shared/types.ts): the server
 * passes the frontmatter value through verbatim, and this list is the only
 * place that decides whether it means anything. A third kind is one entry
 * here — never a new directory, and never a change to the scanner.
 */
export const REFACTOR_KINDS: readonly string[] = ['chore', 'debt'];

/**
 * The board's card, redrawn at the design's scale (DESIGN.md §8.3, "The card"):
 * `--strip`, 12 px radius, no stroke and no shadow, hover changing the cursor
 * and nothing else — a card is a button by role (§5), and this design marks
 * nothing by hover. Face padding 14/16/12 with a 10 px internal gap, a title
 * that wraps, a foot of project dot + name against `id · date`, and a marker
 * row whose right end is the dispatch chip.
 *
 * Archive renders this same card (§5.1), which is why nothing here reads the
 * run payload, the clock or the staleness window for itself: every one of
 * those arrives as a prop from whichever view is doing the deciding.
 */
export function ItemCard({
  item,
  hues,
  onOpen,
  agents,
  onDispatch,
  now,
  stale,
  run,
  runBlock,
  reverify,
  queued,
  queuedMachine,
  machine,
  holdMachine
}: {
  item: BacklogItem;
  hues: ProjectHues;
  onOpen: () => void;
  /** null until the status probe answers; absent when the board is rendered
   *  without dispatch at all (older tests, and any future read-only view). */
  agents?: AgentsStatus | null;
  onDispatch?: () => void;
  /**
   * The clock, passed in rather than read here, so this stays a pure function
   * of its props: the board owns the one ticking timer (`useNow`) and every
   * card renders against the same instant. Defaulted so a card can still be
   * rendered on its own.
   */
  now?: number;
  /**
   * Task 5: whether nobody has touched this item inside the staleness
   * window. Decided by BoardView (`isStale`, lib/item-stale.ts) and handed
   * down, never computed here — the window is a setting and the age needs a
   * clock, and this component owns neither, the same discipline `now` and
   * `run` already follow.
   *
   * In practice this is only ever true on a task: every other stale section
   * has already left the Board by the time a card renders (`leavesBoard`).
   * The prop is not narrowed to tasks anyway, because the rule about which
   * sections survive belongs to the board's filter, not to the card's
   * markup.
   *
   * ArchiveView renders this same card for the sections that DID leave and
   * deliberately passes nothing here — every card in its three stale columns
   * is stale by construction, so a marker on all of them carries no
   * information, exactly as `groomed` on a task would not. Its column
   * headings say it once instead. The prop stays open to that surface all
   * the same; what it does not have is a caller that always sets it.
   */
  stale?: boolean;
  /**
   * This card's entry in a fresh orchestrator run's queue, or undefined when
   * no such run currently says anything about it. Looked up by BoardView, not
   * derived here — this component stays a pure function of whatever it is
   * handed, the same discipline `now` above already follows, and `liveBarFor`
   * (lib/live-bar.ts) carries the long version of why the source is a run payload rather than
   * anything on `item` itself.
   *
   * The stage AND its stamps, in one prop rather than two: they are two
   * halves of a single volatile fact, and a card handed a stage from one poll
   * with stamps from another would print an elapsed for a stage it is not
   * showing. `runBlock` below is a genuinely different question off the same
   * payload and stays its own prop for the reason stated there.
   */
  run?: RunCardState;
  /**
   * Why a run forbids dispatching this item, or null/undefined when none
   * does — passed straight through to `DispatchButton`.
   *
   * Deliberately a SECOND prop rather than something derived from `run`
   * beside it: the two answer different questions off the same payload.
   * `run` decides whether this card shows a live strip and reads
   * `ACTIVE_RUN_STAGES`/`ATTENTION_RUN_STAGES` (lib/run-stage.ts, shared/types.ts), which correctly exclude
   * `pending` and `preflight`; the block reads `RUN_CLAIMED_STAGES`
   * (shared/types.ts),
   * which must INCLUDE them — a pending item is already claimed even though
   * a badge for it would be noise. Collapsing the two would break one rule
   * or the other. See `runClaimBlock` (shared/agent.ts) for who computes it.
   */
  runBlock?: string | null;
  /** Re-ask the dashboard status, resolving to the fresh answer — passed
   *  straight through to `DispatchButton`, which spends it on the one block
   *  a click may clear (bug-13; its own prop comment carries the reasoning).
   *  Threaded rather than derived for the same reason `agents` is: the
   *  status belongs to one hook per view, not to forty cards. */
  reverify?: () => Promise<AgentsStatus>;
  /**
   * The `orchestrator:queued` reading (`queuedReading`, `lib/tracker.ts`), decided by BoardView and handed down for the same reason `stale` and `run` are:
   * it needs the run payload and the clock, and this component owns neither; or `groom`, a groom that has not reached the item yet, this board's group or
   * another machine's session. Drawn as the card's top band through `queuedStripFor`. Absent and `null`
   * both draw nothing — ArchiveView passes nothing, because a
   * card that has left the Board is not in anyone's queue worth reading.
   */
  queued?: 'live' | 'stale' | 'groom' | null;
  /** The label of the other machine whose groom has the item queued; null for this board's own group and for a machine nobody can name. Ends the `groom` band. */
  queuedMachine?: string | null;
  /**
   * Which remote machine holds or is starting this card (multi-dashboard task 10): `running on Pro` or `Starting on Pro`, decided by BoardView (`remoteBadge`
   * over the dashboards view, else the item's own `remoteStarting` entry) and handed down for the reason `queued` is — it needs the dashboards view, the run
   * payload and the clock, and this component owns none. Drawn as a marker (§8.3). Absent and `null` draw nothing, and ArchiveView passes nothing.
   */
  machine?: string | null;
  /**
   * The label of the machine whose run put this item on hold, or null when it is this one, unknown or unrecorded (`machineLabelByHost`). Not `machine` above:
   * that one says where the work IS, and a held item is being worked nowhere. The hold itself is on the item, so an absent label only shortens the band.
   */
  holdMachine?: string | null;
}) {
  const { zone } = useTimeZone();
  const at = now ?? Date.now();
  /* One derivation for the whole strip — see `liveBarFor` (lib/live-bar.ts) for the
     precedence and for why a run's stage outranks the item file's own stamp.
     `isInProgress` is no longer read directly here: it is row 4 of that
     precedence, and reading it separately is how a card ends up wearing one
     state and printing another. */
  const bar = liveBarFor(item, run, at);
  /* One band per card: live, else held, else queued. Each of the two functions is null under what outranks it, so the order is stated there and not here. */
  const heldStrip = heldStripFor(item.hold, holdMachine ?? null, bar, at);
  const queuedStrip = queuedStripFor(queued, bar, heldStrip, queuedMachine);
  /* null when the anchor is not a value this can age — a hand-edited `started`
     (the CLI writes a UTC timestamp, and older files a bare date), or a queue
     entry carrying no stamp for the stage it reports. The strip still renders;
     it just drops the reading rather than printing NaN into it. */
  const elapsed = bar === null || bar.anchor === null ? null : elapsedSince(bar.anchor, at);
  const created = formatCreated(item.created, at, zone);

  /* The marker row's own contents, built before the JSX rather than inside it,
     because whether the row exists at all is a question about this list's
     length and about the dispatch control beside it — and the row's rule
     (DESIGN.md §8.3) is "whenever a marker applies OR dispatch is available",
     which cannot be written as a chain of `&&`s in the markup without stating
     each marker's condition twice.

     The points lead every other word: a score is compared card against card down a column, so it has to start at the same x whatever else a card carries. It is
     drawn wherever the item has one and says nothing where it has none — `pointsText` would word a missing score as `not scored`, and nearly every open item is
     unscored, so that would be the same words on almost every card.

     After it, order is the same one the footer markers had and for the same
     reasons: a refactor's `kind` is what the item IS rather than where it has
     got to, so it comes first of them; `groomed` is on bugs only, because a task is groomed by
     construction and a marker that is always on says nothing; `done` is
     history; `stale` reads last among them because it is the only one derived
     against a clock and a setting rather than read straight off a key.

     `kind` is gated on the section as well as the value: it is meaningless on
     a bug or a task, and a hand-added `kind: debt` on one of those should not
     sprout a marker the rest of the system has no notion of. An unrecognised
     value renders nothing at all — it stays on disk (the CLI round-trips every
     unknown key) and is reported by the API verbatim, so the only thing a new
     kind needs is an entry in REFACTOR_KINDS above. Silence, not a fallback
     marker: one reading `kind: whatevr` would present a typo as a category. */
  type CardMarker = { tone: MarkerTone; word: string; title?: string };
  const markers = (
    [
      item.points !== undefined ? { tone: 'points' as const, word: pointsText(item.points) } : null,
      item.section === 'refactors' && REFACTOR_KINDS.includes(item.kind) ? { tone: 'kind' as const, word: item.kind } : null,
      item.section === 'bugs' && item.groomed ? { tone: 'groomed' as const, word: 'groomed' } : null,
      /* task-45: a tracker issue with no `type:*` label. It leads the two
       history markers and follows `kind`/`groomed` for the same reason the
       order already has: this says what the item IS (or rather, what nobody
       has said it is), and the two below say where it has got to. It is a
       RENDERED BADGE and nothing more — `untyped` reaches no predicate on
       this board, which is the rule shared/types.ts states and this is the
       one place that reads the field at all. */
      item.untyped ? { tone: 'untyped' as const, word: 'untyped' } : null,
      /* No `queued` marker: the orchestrator:queued label is drawn as the card's top band now (`queuedStripFor`, lib/live-bar.ts), and a word here as well would
       draw one fact twice. */
      item.status === 'done' ? { tone: 'done' as const, word: 'done' } : null,
      stale ? { tone: 'stale' as const, word: 'stale' } : null,
      machine ? { tone: 'machine' as const, word: machine } : null
    ] as (CardMarker | null)[]
  ).filter((m): m is CardMarker => m !== null);

  /* Asked through `dispatchAvailable` rather than by re-deriving the action and
     the gate here: the row has to reserve its space exactly when the control
     will draw itself, and two expressions that agree today are the shape this
     repo pins tests against everywhere else. `onDispatch` is part of the
     question because a caller that passes none renders no control whatever the
     status says. */
  const dispatchable = onDispatch !== undefined && dispatchAvailable(item, agents ?? null);

  return (
    <div
      className="board-card"
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      {/* The live strip: 24 px across the card's top edge, `--fill-live` under
          the `.hatch` utility, the stage word left and the elapsed reading
          right (DESIGN.md §8.3). It sits OUTSIDE .board-card-face precisely so
          it can reach the card's own left and right edges — a strip inset by
          the face's padding reads as a chip, not as a state the whole card is
          in.
          One fill, where task-9's bar had two. The word carries the
          distinction now: `data-tone` keeps the precedence's verdict in the
          markup for anything that needs it, but nothing in the stylesheet
          reads it, because this design marks state by ink and never by accent
          (DESIGN.md §5, §8.3) — except `stale` (#227), which is not a live
          state at all: no hatch, and the stylesheet mutes it by that value. */}
      {bar !== null && (
        <LiveStrip
          tone={bar.tone}
          title={bar.title}
          /* Either the run's own stage word (`reviewing`, `needs-answers`) or which skill a hand-run session holds the item with ('grooming' /
             'executing') — see `liveBarFor` for the precedence, and item-progress.ts for why an empty phase falls back to the old generic wording
             instead of rendering nothing. */
          label={bar.label}
          /* Absent rather than blank when the value cannot be aged: the words beside it already carry the fact, and half a marker beats a lie. The
             exact stored value is in the title and spelled out in the drawer — the card never has room for it. */
          mark={elapsed}
        />
      )}
      {/* The held band: a run stopped this item for a person, and nothing will take it until somebody clears that. The queued band's size in the warn pill's
          pair (DESIGN.md §8.3) — never the live strip's solid amber, which says somebody is on it. */}
      {heldStrip !== null && (
        <div className="board-card-held" title={heldStrip.title}>
          <span>{heldStrip.word}</span>
        </div>
      )}
      {/* The queued band: the live strip's geometry as a neutral ink band (DESIGN.md §8.3), outside the face for the same reason, and never beside it —
          `queuedStripFor` returns null under any live bar and under a hold. The word is the whole reading; `data-state` is what the stylesheet dims the stale one by. */}
      {queuedStrip !== null && (
        <div className="board-card-queued" data-state={queuedStrip.state} title={queuedStrip.title}>
          <span>{queuedStrip.word}</span>
        </div>
      )}
      <div className="board-card-face">
        <div className="board-card-title">{item.title}</div>
        <div className="board-card-foot">
          {/* Both the dot and the text are the project: the card's column and
              the id's prefix beside the date already say which type this is, so
              this pair spends everything it has on the one thing position
              cannot tell you. The dot is `Dot`'s own `hue`, which resolves to a
              CLASS (never a style attribute), so a theme swap recolours every
              card for free — DESIGN.md §8.2's bargain, the same one the outline
              pill it replaces was already making. */}
          <span className="board-card-proj">
            <Dot hue={hues.hueFor(item.project)} />
            <span className="board-card-proj-name">{item.project}</span>
          </span>
          {/* The tracker's assignee (task-45), beside the project and NOT on
              the live strip: an assignee is someone's name against an issue
              and not a statement that anyone is working it right now. Drawing
              it where the in-progress bar goes would make it exactly that
              claim — spec §5.5 says the login renders only where it does not
              imply one. Since task-46 the bar HAS something to stand on for a
              tracker item, and it is the live claim (`started`/`phase`, filled
              by the mapper), not this. `null` for every files item. */}
          {item.assignee !== null && <span className="board-card-assignee">@{item.assignee}</span>}
          {/* Pushed right and `flex: none` (CSS). The date is short (`aug 20`,
              not `2026-08-20`) because this line is nowrap-with-ellipsis at the
              real column width, and the stored form left no room for the id
              beside it. The separator goes with the date when there is no date,
              so an undated item does not trail off into nothing. */}
          <span className="board-card-meta">
            {item.id}
            {created === '' ? '' : ` · ${created}`}
          </span>
          {/* The link out to the issue, drawn exactly when the item has a URL
              — every tracker row, no files row (task-45). `rel="noreferrer"`
              with `target="_blank"` for the usual reason, and an aria-label
              because the glyph is the only content.

              The card-press guard (`ui/CardPress.tsx`, which holds the reasoning): click, auxclick and Enter/Space stopped, so the press opens the issue
              and not the modal too. Enter matters most here: unstopped, the card's own keydown handler would preventDefault the ANCHOR'S activation and
              GitHub would never be reached from the keyboard. */}
          {item.url !== null && (
            <a
              className="board-card-link"
              href={item.url}
              target="_blank"
              rel="noreferrer"
              aria-label={`open ${item.id} in the tracker`}
              {...stopCardPress}
            >
              ↗
            </a>
          )}
        </div>
        {(markers.length > 0 || dispatchable) && (
          <div className="board-card-markers" data-testid="marker-row">
            {markers.map((m) => (
              <Marker key={m.tone} tone={m.tone} title={m.title}>
                {m.word}
              </Marker>
            ))}
            {/* Always drawn once the environment allows dispatch at all, never
                hover-revealed: a disabled control a user can click to re-ask
                its status (bug-13) has to be visible to be clicked, and this
                design marks nothing by hover. `dispatchable` above is the same
                predicate the control itself returns null on, so the row and the
                chip can never disagree about whether there is one. */}
            {onDispatch && (
              // `onOpen` as `onReview` (#367): a plan awaiting review is read and approved in the item modal, so its chip opens the modal.
              <DispatchButton item={item} status={agents ?? null} onDispatch={onDispatch} runBlock={runBlock} reverify={reverify} onReview={onOpen} />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
