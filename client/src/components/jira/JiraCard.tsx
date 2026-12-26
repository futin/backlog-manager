import type { DraggableSyntheticListeners } from '@dnd-kit/core';

import { useAction } from '../../hooks/useAction';
import { useDeliveryIndex } from '../../hooks/useDeliveryIndex';
import { useJiraContext } from '../../hooks/JiraContext';
import { useNarrow } from '../../hooks/useNarrow';
import { ticketDelivery } from '../../lib/delivery';
import { cardAgeStamp, crumbOf, crumbText } from '../../lib/jira';
import { openDesktopJira } from '../../lib/jira-api';
import { endedLine, type SessionCell } from '../../lib/jira-deck';
import { openButtons, stripTitle, type SessionLink } from '../../lib/jira-sessions';
import { sessionTone } from '../../lib/tones';
import { pollAge } from '../../lib/tracker';
import { STATE_LABEL } from '../../../../shared/jira-sessions';
import type { JiraAction, JiraBoard, JiraIssue, JiraParentRef, JiraWorktree } from '../../../../shared/types';
import { Contained, stopCardPress } from '../ui/CardPress';
import { IssueStatus } from '../ui/IssueStatus';
import { IssueTypeTile } from '../ui/IssueTypeTile';
import { PersonMark } from '../ui/PersonMark';
import { PriorityPill } from '../ui/PriorityPill';
import { RepoMark } from '../ui/RepoMark';
import { TreeMark } from '../ui/TreeMark';
import { browserPlatform, fullPageTitle, wantsPage, wantsPageAux } from '../../lib/open-intent';
import { JiraMentionMarkFor } from './JiraMentionMarkFor';
import { JiraRunMenu } from './JiraRunMenu';
import { MrChip } from './MrChip';
import { OpenChip, SessionOpen } from './SessionOpen';

/**
 * JiraCard — one issue in a lane cell of the Jira board (parent-lanes spec §3.4; Jira phase 2, spec §6.2; DESIGN.md §8.9.1, which applies §8.3's card to a
 * Jira issue).
 *
 * **It is the Board's card, not a second one.** The ground, the radius, the face's padding and gap, the title's 14/500 and the marker row are `.board-card`,
 * `.board-card-face`, `.board-card-title`, `.board-card-foot`, `.board-card-meta` and `.board-card-markers` — composed, never restated — so a density or
 * theme change to the Board's card moves this one with it. What a Jira issue has that a backlog item does not — the type tile, the priority pill, the
 * initials disc, the raw status, the mapped repo and the worktree chip — are `components/ui/` primitives (`IssueTypeTile`, `PriorityPill`, `PersonMark`,
 * `IssueStatus`, `RepoMark`, `TreeMark`), because an on-board lane header draws the same issue as a row (`JiraLaneHeader`) and the two must not drift.
 *
 * **Everything the card prints comes from `lib/`.** The crumb's words are `crumbText`'s, the age `cardAgeStamp`'s (aged against the page's `now` so every
 * card shares one clock), the ended line `endedLine`'s — this file holds no copy of any of them (spec §6.1's one-home rule).
 *
 * **The `@ N` mention mark** (DESIGN.md §8.9.7; Jira mentions <-> board link, Task 5): in the head, after the key and before the crumb, a `JiraMentionMarkFor`
 * that draws only while the ticket has open mentions and a `MentionOpenContext` opener exists above. Its press is stopped inside `MentionMark`, so it never
 * also opens Detail.
 *
 * **The crumb never names the parent** (parent-lanes spec §3.4). The lane the card sits in already says it, so `crumbOf`'s `parent` kind draws nothing here;
 * the precedence — root, then parent, then mine — is unchanged, so a followed root still reads `root` and a parentless issue assigned to me reads
 * `Assigned to me`, while a card under a parent draws no crumb even when it is mine. Dropping the rung instead would print `Assigned to me` on every card of
 * a "my tasks" board. `parent` is the parent the lane model KEPT (`JiraLanes.parentOf`), not the raw field, so a link dropped to break a cycle is no parent.
 *
 * **No fold block and no match ring any more.** A card has no children on the board by definition — an issue with one is a lane header — and filters match
 * per issue, so nothing is folded under a card for a ring to explain.
 *
 * **A card with a live session stays in its cell** (D7, §3.4). `session` is `sessionCells`' answer for this card's OWN key: with a `lead`, the card wears
 * the `ui-stripe` leading edge in the state's tone (`data-tone`, plus `data-state` for the reading), a state line — the deck card's `STATE_LABEL · age`,
 * `+N` for the key's other live sessions — and `SessionOpen` as the deck card mounts it, with the hand-over error under it. An ended cell (`lead` null)
 * draws none of that: the ended line says it. `Run ▾` stays on a live card and draws what `runChipState` says, untouched.
 *
 * **The browser never talks to Jira.** The person is initials on a disc, never Jira's `avatarUrls`. The one link out is the issue's `url` exactly as the
 * SERVER built it, in a new tab with no referrer; the card never composes a Jira URL of its own.
 *
 * The whole card is a `role="button"` that opens the issue (`onOpen`) on a click or Enter. Space is the drag's since the Board drag (spec §4.4: Space lifts,
 * and a key cannot both lift and open), so unlike `ItemCard` it opens nothing — on every card, draggable or not, so one card never answers Space two ways.
 * The link out, `Run ▾`, the session's open control and Reopen each stop both the click and Enter and Space — without that one press opens Jira AND the
 * modal, and the card's `preventDefault()` on Enter would cancel the inner control's own activation.
 *
 * **Modal or page** (Jira detail tabs spec §2.3). Given `onOpenPage`, a Cmd-, Ctrl- or middle-click on the card opens the full ticket page instead of the
 * modal (`wantsPage`), and the card's title names the modifier. The inner controls stop `auxclick` as they stop `click`: a middle-click on the `↗` link is
 * the browser's own new tab, and a middle-click on `Run ▾` is nobody's, so neither may also move the section to the page.
 *
 * **Drag** (Jira board drag-and-drop spec §4.2–§4.4; DESIGN.md §8.9.1; mock `drag-over-zones.jpg`).
 * The card does not know dnd-kit's rules — `JiraLaneBoard` owns the context, the sensors and which cards may lift — it only wears what it is handed: `drag`
 * puts the draggable's ref and the sensors' press listeners on the root (the whole card is the handle, as the whole card is the button), and `lifted` marks
 * the origin slot, which stays in its tile faded with a dashed outline so the tile does not reflow under the pointer. `float` is the copy the drag overlay
 * draws under the pointer, tilted, with no handle and no listeners. The keyboard sensor's `onKeyDown` activator is one of those listeners, and the card has
 * its own `onKeyDown` for Enter, so the two are composed in the one handler rather than spread (a spread before it would be silently replaced): the sensor
 * sees every key first, and Enter opens the issue only while no drag is `busy` — anywhere on the board, since the keys of a drag in progress land on the
 * card that started it. `describedBy` points the card at dnd-kit's hidden instructions, which say Space lifts and Escape cancels. A press that starts on an
 * inner control never lifts: the sensors refuse it, so `Run ▾`, the link out and the session controls keep their clicks.
 * `moving` is the `moving…` mark beside the status word, which `withMoves` has already patched to
 * the landing status; `failure` is the sentence a refused drop carried, set verbatim under the title as a `role="status"` line — readable without hovering
 * (§4.3.4), and gone on its own after `MOVE_FAILURE_MS` or on the card's next lift (`useJiraMoves`).
 */
export function JiraCard({
  issue,
  board,
  me,
  now,
  parent,
  session,
  ended,
  trees,
  onOpen,
  onOpenPage,
  onRun,
  drag,
  float = false,
  moving = false,
  failure = null
}: {
  issue: JiraIssue;
  board: JiraBoard;
  me: { accountId: string } | null;
  now: number;
  parent: JiraParentRef | null;
  session: SessionCell | null;
  ended: readonly SessionLink[];
  trees: readonly JiraWorktree[];
  onOpen: (issue: JiraIssue) => void;
  /** A Cmd-, Ctrl- or middle-click: the ticket page on this issue. Absent, every click opens the modal. */
  onOpenPage?: (issue: JiraIssue) => void;
  onRun: (issue: JiraIssue, action: JiraAction) => void;
  /** The draggable's handle on the root, from `JiraLaneBoard`; absent, the card cannot be dragged (a lane header's row, the overlay's copy). */
  drag?: {
    ref: (el: HTMLElement | null) => void;
    listeners: DraggableSyntheticListeners;
    /** This card is the one lifted. */
    lifted: boolean;
    /** Some card on the board is being dragged: Enter opens nothing until it ends. */
    busy: boolean;
    /** The id of dnd-kit's hidden instructions. */
    describedBy: string;
  };
  /** The drag overlay's copy under the pointer. */
  float?: boolean;
  /** Dropped and not yet confirmed: the `moving…` mark. */
  moving?: boolean;
  /** The sentence a refused drop carried, under the title. */
  failure?: string | null;
}) {
  const kind = crumbOf(issue, board, me, parent);
  const crumb = kind?.kind === 'parent' ? null : crumbText(kind);
  const open = (): void => onOpen(issue);
  const lead = session?.lead ?? null;
  const tone = lead === null ? undefined : sessionTone(lead.state);

  return (
    <div
      className={lead === null ? 'board-card' : 'board-card ui-stripe'}
      data-tone={tone}
      data-state={lead?.state}
      data-key={issue.key}
      data-drag={float ? 'float' : drag?.lifted === true ? 'lifted' : undefined}
      ref={drag?.ref}
      {...drag?.listeners}
      role="button"
      // The overlay's copy sits under `aria-hidden` and `inert` for the length of a drag: it must not also be a tab stop.
      tabIndex={float ? -1 : 0}
      aria-describedby={drag?.describedBy}
      title={onOpenPage === undefined ? undefined : fullPageTitle(browserPlatform())}
      onClick={(e) => (onOpenPage !== undefined && wantsPage(e) ? onOpenPage(issue) : open())}
      onAuxClick={(e) => {
        if (onOpenPage !== undefined && wantsPageAux(e)) onOpenPage(issue);
      }}
      onKeyDown={(e) => {
        drag?.listeners?.onKeyDown?.(e);
        // A card that cannot lift (`moving…`, or no drag wired) gets no sensor listener from dnd-kit, so Space would fall through to the browser and
        // scroll the page; before the drag existed Space opened the card, and it must not open one now (Enter opens). When the sensor did lift, its
        // activator already prevented the default, so this is harmless there. Only the card's own Space: one that bubbles up from a control inside the
        // card (the session row's open buttons) is that control's to activate, and preventing it here would swallow the press.
        if (e.key === ' ' && e.target === e.currentTarget) e.preventDefault();
        if (e.key !== 'Enter' || drag?.busy === true) return;
        e.preventDefault();
        open();
      }}
    >
      <div className="board-card-face">
        {session !== null && lead !== null && <SessionStateLine cell={session} now={now} />}
        <div className="jira-card-head">
          <IssueTypeTile type={issue.type} />
          <span className="jira-card-key">{issue.key}</span>
          <JiraMentionMarkFor issueKey={issue.key} />
          {crumb !== null && <span className="jira-card-crumb">{crumb}</span>}
          {/* The slot is page-owned so the push right lives on a page class (guard 7 keeps page rules off `ui-*`), and it is drawn only when the pill is —
              PriorityPill draws nothing for a null or empty name, and an empty slot would still be the head's last child. */}
          {issue.priority !== null && issue.priority !== '' && (
            <span className="jira-card-prio-slot">
              <PriorityPill priority={issue.priority} />
            </span>
          )}
        </div>
        <div className="board-card-title">{issue.summary}</div>
        {failure !== null && (
          <p className="jira-card-fail" role="status">
            {failure}
          </p>
        )}
        <div className="board-card-foot">
          <PersonMark name={issue.assignee?.name ?? null} />
          <IssueStatus status={issue.status} />
          {moving && <span className="jira-card-moving">moving…</span>}
          <span className="board-card-meta">{cardAgeStamp(issue, now)}</span>
          <IssueLinkOut issueKey={issue.key} url={issue.url} />
        </div>
        <div className="board-card-markers" data-testid="marker-row">
          <IssueMarks issue={issue} trees={trees} now={now} onRun={onRun} />
        </div>
        {lead !== null && <SessionControl cell={session as SessionCell} />}
        <EndedLine ended={ended} now={now} />
      </div>
    </div>
  );
}

/** The `↗` link out — the server's `url` for an on-board issue, or the one an off-board header composes from the site. */
export function IssueLinkOut({ issueKey, url }: { issueKey: string; url: string }) {
  return (
    <a
      className="board-card-link"
      href={url}
      target="_blank"
      rel="noreferrer"
      aria-label={`open ${issueKey} in Jira`}
      {...stopCardPress}
    >
      ↗
    </a>
  );
}

/**
 * The issue's marks and its one action, in the order the card's marker row draws them: the mapped repo (the status' own mapping for the project, which
 * `runChipState` reads too — a non-array is unmapped there and here), the worktree chip, the lead MR (`ticketDelivery`, read from the shell's GitLab
 * answer, `null` while GitLab is not shown), and `Run ▾` last. The card and an on-board lane header both mount this, so the two cannot disagree about
 * what an issue carries; `Run ▾` is never hidden on either.
 */
export function IssueMarks({
  issue,
  trees,
  now,
  onRun
}: {
  issue: JiraIssue;
  trees: readonly JiraWorktree[];
  now: number;
  onRun: (issue: JiraIssue, action: JiraAction) => void;
}) {
  const { config } = useJiraContext();
  // No mark while the mapping is not known: the mark's absence says nothing, and `Run ▾` beside it says why.
  const mapped: unknown = config.state === 'ready' ? config.repos[issue.project.key] : undefined;
  const paths = Array.isArray(mapped) ? (mapped as string[]) : [];
  const index = useDeliveryIndex();
  const delivery = index === null ? null : ticketDelivery(issue, index);
  return (
    <>
      <RepoMark paths={paths} />
      <TreeMark trees={trees} />
      {delivery !== null && <MrChip delivery={delivery} now={now} />}
      <JiraRunMenu issue={issue} onPick={onRun} />
    </>
  );
}

/** A live session's state line — the deck card's words (`STATE_LABEL · age`) with its dot, plus `+N` for the key's other live sessions. */
export function SessionStateLine({ cell, now }: { cell: SessionCell; now: number }) {
  const age = pollAge(cell.since, now);
  const words = age === null ? STATE_LABEL[cell.state] : `${STATE_LABEL[cell.state]} · ${age}`;
  return (
    <div className="jira-card-live" data-testid="session-line" title={stripTitle(cell.state)}>
      <i className="ui-stripe-dot" data-tone={sessionTone(cell.state)} aria-hidden="true" />
      <span>{words}</span>
      {cell.more > 0 && <span className="jira-card-live-more">{`+${cell.more}`}</span>}
    </div>
  );
}

/**
 * The lead session's open control, mounted exactly as the deck card mounts it (`openButtons`' narrow reading, the hand-over through `useAction` with its
 * error under it). A reservation (`starting`) has no link yet and so no control — the state line still says it.
 */
export function SessionControl({ cell }: { cell: SessionCell }) {
  const phone = useNarrow();
  const handover = useAction();
  const lead = cell.lead;
  const link = lead?.link ?? null;
  const sessionId = link?.sessionId ?? null;
  if (lead === null || link === null || sessionId === null) return null;
  const row = link.row ?? null;
  return (
    <>
      <Contained className="jira-card-open">
        <SessionOpen
          issueKey={lead.issue.key}
          sessionId={sessionId}
          row={row}
          launch={link.surface ?? null}
          state={lead.state}
          buttons={openButtons(link, row, lead.state, { phone, wide: false })}
          onHandover={(id) => handover.run(() => openDesktopJira(id))}
        />
      </Contained>
      {handover.error !== null && (
        <p className="jira-modal-error" role="alert">
          {handover.error}
        </p>
      )}
    </>
  );
}

/**
 * The extra line (Jira sessions spec §7.1): the ticket's OWN ended sessions, newest first — `run ended 2h ago` with a Reopen for one, `N sessions` for
 * several, nothing for a ticket never run. Reopen stops the click and the two keys for the reason the link out does.
 */
export function EndedLine({ ended, now }: { ended: readonly SessionLink[]; now: number }) {
  const phone = useNarrow();
  const last = endedLine(ended, now);
  if (last === null) return null;
  return (
    <div className="jira-card-ended" data-testid="ended-line">
      <span>{last.text}</span>
      {last.reopen !== null && last.reopen.sessionId !== null && (
        <Contained>
          <OpenChip
            button={openButtons(last.reopen, null, 'ended', { phone, wide: false }).primary}
            sessionId={last.reopen.sessionId}
            row={null}
            launch={last.reopen.surface}
            primary={false}
            onHandover={() => {}}
          />
        </Contained>
      )}
    </div>
  );
}
