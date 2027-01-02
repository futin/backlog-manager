import { useState } from 'react';

import { useAction } from '../../hooks/useAction';
import { useDoneNote } from '../../hooks/useDoneNote';
import { abortClaim } from '../../lib/agents';
import { claimControl, shortSession } from '../../lib/tracker';
import { elapsedSince } from '../../lib/item-age';
import { Chip } from '../ui/Chip';
import { Confirm } from '../ui/Confirm';
import type { BacklogItem } from '../../../../shared/types';

/** What one open confirm is about, as it stood when it opened. */
type Asked = {
  holder: NonNullable<BacklogItem['holder']>;
  control: NonNullable<ReturnType<typeof claimControl>>;
  queuedBehind: number;
};

/**
 * ClaimRelease — the item modal's **Stop & release** / **Release claim** (#225), drawn under the facts column's dispatch control (.claude/DESIGN.md §8.7:
 * the confirmation is `ui/Confirm`, inline in place of the chip, never a second overlay).
 *
 * A board-dispatched groom or execute session releases its tracker claim only by running its own closing `stop`, so a session stopped from the dashboard,
 * or dead, left the item reading as in progress on every machine until the claim went stale. This is the board's way to let go of it. Which of the two
 * labels is drawn, and whether either is, is `claimControl`'s (`lib/tracker.ts`) — nothing for a files item or a run-held claim. A STALE hand claim draws
 * Release claim too (#227): before it, a claim past its heartbeat window drew nothing here and left the item reading as held with no way to let go of it
 * but a new `start`. Its confirm is its own sentence — what the user is weighing there is not "has it ended" but "is it really dead".
 *
 * `remoteHosts` (multi-dashboard task 10) is the hosts the configured remotes own: a live claim held on one of them offers **Stop & release** — the server
 * routes the stop to that machine's dashboard by the holder's host — where it would otherwise offer a plain Release that leaves the remote's session running.
 *
 * Both are confirm-gated, because both end somebody's claim on work in flight. The Release claim confirm says the one thing the server cannot see for it:
 * a board-dispatched session waiting on a reply has no process between turns, so it reads as stopped to the dashboard too. The server re-checks every
 * condition at click time and its refusal is printed verbatim — it is the only side that can see the dispatch record and the dashboard.
 *
 * **The confirm is about one session, and stays about it (#1142).** The board's next read can hand this component another holder while the question is on
 * screen, so what it asks about is kept from the moment it opened, and that session's id goes with the request. The server refuses when another session holds
 * the claim by then; without it, an accept given for a dead session's claim stopped the live one that had taken it.
 *
 * `queuedBehind` is how many other items the holding session was still to groom (`queuedBehind`, `lib/groom-groups.ts`): ending the session of a groom group
 * takes their turn too, and the item on screen shows nothing of them.
 *
 * `onReleased` lets the board re-read its payload; the chip is replaced by a `claim released` note meanwhile, because the item this modal holds still
 * carries the released claim until that read lands and would otherwise offer the control again. The note ends at the next claim: the item was seen without
 * one and has one again, or another session holds it (`useDoneNote`, #1043).
 */
export function ClaimRelease({
  item,
  onReleased,
  remoteHosts,
  queuedBehind
}: {
  item: BacklogItem;
  onReleased?: () => void;
  remoteHosts: ReadonlySet<string>;
  queuedBehind: number;
}) {
  // What the open confirm asks about; `null` is no confirm.
  const [asked, setAsked] = useState<Asked | null>(null);
  const note = useDoneNote(item.holder !== undefined, item.holder?.session ?? null);
  // The in-flight guard, `busy` and the refusal's message are `useAction`'s (#286). `busy` was a stage here once, which the second click of one tick never
  // saw — both clicks sent `abortClaim`.
  const { busy, error, run } = useAction();

  if (note.done) {
    return (
      <p className="item-claim-note" data-testid="claim-released">
        claim released
      </p>
    );
  }
  const control = claimControl(item, Date.now(), remoteHosts);
  if (control === null || item.holder === undefined) return null;

  const current: Asked = { holder: item.holder, control, queuedBehind };
  // The same session's facts stay live under an open confirm, so its heartbeat age is today's; another session's never replace them.
  const about = asked === null || asked.holder.session === item.holder.session ? current : asked;
  const session = shortSession(about.holder.session);
  const label = about.control === 'stop-release' ? 'Stop & release' : 'Release claim';
  const host = about.holder.host === undefined || about.holder.host === '' ? '' : ` on ${about.holder.host}`;
  const age = elapsedSince(about.holder.heartbeat, Date.now());

  const others = about.queuedBehind === 0 ? '' : ` This ends the session for ${about.queuedBehind} more ${about.queuedBehind === 1 ? 'item' : 'items'}.`;

  // The confirm closes at once and the chip comes back disabled while the request is out. A refusal needs no handler: the confirm is already gone, and the
  // chip and the printed message belong in its place.
  const accept = (): void => {
    setAsked(null);
    run(() => abortClaim(item.projectPath, item.id, about.holder.session), {
      onSuccess: () => {
        note.finish(about.holder.session);
        onReleased?.();
      }
    });
  };

  return (
    <div className="item-facts-claim">
      {asked !== null ? (
        <Confirm
          label={`confirm ${label.toLowerCase()}`}
          testId="claim-release-confirm"
          acceptLabel={label}
          dismissLabel="Keep claim"
          onDismiss={() => setAsked(null)}
          onAccept={accept}
        >
          {about.control === 'stop-release'
            ? `Stop session ${session} and release its claim on ${item.id}? The session ends mid-work; its edits stay where it left them.${others}`
            : about.control === 'release-stale'
              ? `Release session ${session}'s stale claim on ${item.id}? No heartbeat${age === null ? '' : ` for ${age}`}${host}. If that session is still running, its next heartbeat is refused and it stops.`
              : `Release session ${session}'s claim on ${item.id}? Only if that session has ended — a board-dispatched session waiting on a reply also looks stopped.`}
        </Confirm>
      ) : (
        <Chip
          size={28}
          data-testid="claim-release"
          title={
            control === 'stop-release'
              ? 'the board started this session — stop it, then release its claim'
              : control === 'release-stale'
                ? 'release a claim with no heartbeat inside the stale window'
                : 'release a claim whose session has ended'
          }
          disabled={busy}
          onClick={() => setAsked(current)}
        >
          {label}
        </Chip>
      )}
      {error !== null && (
        <span className="run-controls-error" data-testid="claim-release-error">
          {error}
        </span>
      )}
    </div>
  );
}
