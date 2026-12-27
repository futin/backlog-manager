import type { RefObject } from 'react';

import { reviewBlockedTail, reviewGateText, reviewNoChangesTail, reviewTriggerTail } from '../../lib/review-copy';
import type { GitlabMr, JiraIssue, JiraSessionsPayload, JiraStatusPayload } from '../../../../shared/types';
import { Chevron } from '../ui/Chevron';
import { Glyph } from '../ui/Glyphs';

/**
 * ReviewRow — the review button's rules and its two drawn pieces, for the Delivery tab's next row (Jira detail tabs spec §4.4, §4.5; CodeRabbit review spec
 * §5.2; DESIGN.md §8.9.6, Delivery › the next row). `NextRow` composes them on its `request` and `fix` branches; this file keeps what was the CodeRabbit
 * row's own — the live-session gate, the split and the reason line — so the rules did not change when the row became one branch of a larger one.
 *
 * - **`ReviewSplit`** — an ink `ui-split-28` with the play glyph. With no review skill on this machine it is a lone half of the Run split, no chevron,
 *   since there is no menu behind it — exactly what it was before review skills. With at least one (`more`, passed by `ReviewMenu`, Jira review skills spec
 *   §4) it gains the chevron half, `More reviewers`, which opens the `Review menu`: the bot row (this half's own action) and then the skills. The left half
 *   opens the Run launch sheet pre-set to the review; it dispatches nothing itself. Blocked, BOTH halves are DISABLED, the pill wears the dashed skin
 *   (`.ui-split-dashed`, as `Run ▾` with no repo and a blocked Merge do — the ink skin has no :disabled look of its own, so a disabled ink split read as
 *   clickable, 2026-11-16), carries the gate's sentence as its title on each button and on its wrapper (a disabled button takes no hover), and points
 *   (`aria-describedby`) at the reason line. The chevron is held with the half because a skill session on the MR's branch collides with the review exactly
 *   as the bot's would: one gate, one sentence, for every way of starting a review on this MR (under a `branch` gate on a request row the split stays
 *   enabled and only the skill rows are held — see `NextRow`'s trigger paragraph).
 * - **`ReviewWhy`** — the reason on screen, under the row rather than inside its pill: the session's name in bold, where it is live, and that the button
 *   waits until it ends or is stopped. The pill ellipsises and a branch name is long; this line wraps instead. Its tail names the control that waits — the
 *   split's own label, or `Review` for the ghost `Review ▾` that offers the skills where the split is not drawn (`ReviewMenu.tsx`).
 *
 * Whether the split draws at all is the caller's (hidden, not disabled, where it can never work: no candidate repo, agents off or not yet answered, no
 * `onReview`), because only the caller knows all three; `reviewGate` is the disabled half, and dispatch's 409s stay the authority for what this view cannot
 * see.
 */

/**
 * Whether a session sits in one of the candidates. `checkout` is the server's answer (`JiraSessionsPayload`): the path folded to its main checkout, from a
 * subfolder or from a linked worktree wherever it sits, which the browser cannot work out. Beside it the path as given, for a project that maps a checkout
 * which is itself a linked worktree. A session in a SUBFOLDER of such a mapped worktree is the one place this misses and dispatch's `branchBusy` does not:
 * the button is offered there and the click answers 409. Only a payload without the field, from an older server, falls back to the path prefix, which finds
 * the `.worktrees/` trees a Jira worktree is laid out in and no other.
 */
function inCandidate(path: string | undefined, checkout: string | null | undefined, repos: readonly string[]): boolean {
  if (path === undefined) return false;
  if (checkout === undefined) return repos.some((r) => path === r || path.startsWith(`${r}/`));
  return repos.includes(path) || (checkout !== null && repos.includes(checkout));
}

/**
 * The live-session gate (review-gate-mr-changes spec §3, §4): the session that blocks the button, where it is live (`null` for the ticket, the MR's source
 * branch otherwise) and `kind` — `ticket` or `branch` — or `null` when nothing blocks. Structured rather than a sentence so the reason line can set the
 * name apart (`reviewGateText` words it) and so a caller can tell a `branch` gate, which leaves a trigger-only review, from a `ticket` one, which leaves
 * nothing.
 *
 * The narrowing is per link and applies only where a FRESH dashboard row says where the session is: `rows.reachable && rowsAt !== null` (the sessions
 * payload's own pair) and a row carrying both `gitBranch` and `projectPath` make a link *located*, whatever its status (an idle session on the branch can
 * still push when it wakes). Then the row decides: on the MR's branch in a candidate checkout is `branch`; elsewhere it blocks nothing — the 28671 case, a
 * Run started from the MR's branch and since moved on — except a live `review` link on the key, which is `ticket` located or not (one reviewer per MR). A
 * link that is NOT located keeps today's rules: a `run` link on the key is `ticket`, a stored `branch` on the MR's source branch in a candidate repo — or a
 * `working`/`question` row on it in a candidate checkout — is `branch`. Beside the links, a `starting` reservation on the key is `ticket`, and so is a `live`
 * entry no link in `links` accounts for (the sessions payload absent or behind the status poll: location unknown blocks); an entry whose link IS in `links`
 * defers to the per-link table — `live` carries a `starting: false` entry for every live `run` link. Any `ticket` blocker wins over any `branch` one, whatever
 * the links' order.
 * The client sees only the links and rows it already reads; dispatch's 409 covers an in-flight reservation and an unlinked active row.
 */
export function reviewGate(
  issue: JiraIssue,
  mr: GitlabMr,
  repos: readonly string[],
  live: JiraStatusPayload['live'],
  links: JiraSessionsPayload['links'],
  rows: { reachable: boolean; rowsAt: string | number | null }
): { name: string; where: string | null; kind: 'branch' | 'ticket' } | null {
  const open = links.filter((l) => l.endedAt === null);
  const usable = rows.reachable && rows.rowsAt !== null;
  const ticket = (name: string) => ({ name, where: null, kind: 'ticket' as const });
  let branch: { name: string; where: string | null; kind: 'branch' } | null = null;
  const entry = live[issue.key];
  if (entry !== undefined && (entry.starting || !open.some((l) => l.key === issue.key && l.how === 'run' && l.sessionId === entry.sessionId))) {
    return ticket(entry.name);
  }
  for (const l of open) {
    const row = l.row;
    const located = usable && row !== null && !!row.gitBranch && !!row.projectPath;
    const onKeyRun = l.key === issue.key && l.how === 'run';
    if (located) {
      if (onKeyRun && l.action === 'review') return ticket(l.name);
      if (row.gitBranch === mr.sourceBranch && inCandidate(row.projectPath, l.checkout, repos))
        branch ??= { name: l.name, where: mr.sourceBranch, kind: 'branch' };
    } else if (onKeyRun) return ticket(l.name);
    else if (
      (l.branch === mr.sourceBranch && (l.checkout === undefined ? repos.includes(l.repo) : inCandidate(l.repo, l.checkout, repos))) ||
      // An unlocated link's ACTIVE row on the branch still blocks (unknown location blocks), as the server's `branchBusy` does for it. `checkout` is the
      // link's own folder here, not the row's, so the row's path is judged by its prefix.
      (row !== null &&
        (row.status === 'working' || row.status === 'question') &&
        row.gitBranch === mr.sourceBranch &&
        inCandidate(row.projectPath, undefined, repos))
    )
      branch ??= { name: l.name, where: mr.sourceBranch, kind: 'branch' };
  }
  return branch;
}

/**
 * The review play-button split; `blocked` is `reviewGateText`'s sentence while the gate holds, `whyId` the reason line it points at. `more` draws the chevron
 * half — its open state, its toggle and the ref the `Review menu` popover anchors to (and hands Escape's focus back to); absent, the split is one half.
 */
export function ReviewSplit({
  label,
  blocked,
  whyId,
  onClick,
  more
}: {
  label: 'Fix review' | 'Request review';
  blocked: string | null;
  whyId: string;
  onClick: () => void;
  more?: { open: boolean; onToggle: () => void; anchor: RefObject<HTMLButtonElement> };
}) {
  return (
    <span className={blocked === null ? 'ui-split ui-split-28' : 'ui-split ui-split-28 ui-split-dashed'} title={blocked ?? undefined}>
      <button
        type="button"
        className="ui-split-main"
        disabled={blocked !== null}
        title={blocked ?? undefined}
        aria-describedby={blocked === null ? undefined : whyId}
        onClick={onClick}
      >
        <span className="ui-split-icon" aria-hidden="true">
          <Glyph name="play" />
        </span>
        {label}
      </button>
      {more !== undefined && (
        <button
          type="button"
          ref={more.anchor}
          className="ui-split-more"
          aria-label="More reviewers"
          aria-haspopup="dialog"
          aria-expanded={more.open}
          disabled={blocked !== null}
          title={blocked ?? undefined}
          aria-describedby={blocked === null ? undefined : whyId}
          onClick={more.onToggle}
        >
          <Chevron dir={more.open ? 'up' : 'down'} />
        </button>
      )}
    </span>
  );
}

/**
 * The blocked split's (or ghost's) reason line, in one of three voices (review-gate-mr-changes spec §4, §5): a gate that holds the button — the session's
 * name in bold, where it is live, and that the button waits until it ends or is stopped; the same gate as a `trigger` (`trigger`: a `branch` gate on a
 * `Request review` row, whose button stays enabled and only posts the trigger — `withSkills` words the tail for the menu's disabled skill rows); or, with
 * `noChanges`, the MR's own empty diff, which is no session's and so has no bold name. Its tail names the control that waits — the split's own label, or
 * `Review` for the ghost.
 */
export function ReviewWhy({
  gate,
  label,
  id,
  trigger,
  withSkills,
  noChanges
}: {
  gate: { name: string; where: string | null; kind?: 'branch' | 'ticket' } | null;
  label: 'Fix review' | 'Request review' | 'Review';
  id: string;
  trigger?: boolean;
  withSkills?: boolean;
  noChanges?: string;
}) {
  if (noChanges !== undefined) {
    return (
      <p className="jira-dlv-next-why" id={id}>
        <span>
          {noChanges}
          {reviewNoChangesTail(label === 'Review' ? 'Review' : 'Request review')}
        </span>
      </p>
    );
  }
  if (gate === null) return null;
  return (
    <p className="jira-dlv-next-why" id={id}>
      <span>
        <strong>{gate.name}</strong>
        {reviewGateText(gate).slice(gate.name.length)}
        {trigger === true ? reviewTriggerTail(withSkills === true) : reviewBlockedTail(label)}
      </span>
    </p>
  );
}
