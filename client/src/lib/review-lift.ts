import { executeBranchName } from '../../../shared/agent';
import type { ItemHeld } from '../../../shared/types';

/**
 * review-lift.ts — the Lift review confirmation's sentence, from what `GET /api/items/held` answered (the in-review-without-PR spec). Its one home, so the
 * four readings cannot drift apart between the component and anything that later words the same fact.
 *
 * `held` is `'pending'` while the read is out and `'failed'` when it was refused or never answered. A present worktree wins over a branch git could not be
 * asked about: the tree is a plain directory check that cannot fail, so `{ branch: null, tree: true }` is a known hold, not an unknown. "Not found" says what
 * it cannot see — uncommitted work in some other checkout, or another machine's — because a person reading it is deciding whether work may be lost.
 *
 * `host` is the machine that last executed the item (`BacklogItem.reviewWork`, #995), named only in the two answers where this machine cannot vouch for the
 * work; with none recorded both read as they did. When the work IS here, or the read is still out, another machine's name would only distract.
 *
 * The branch is `executeBranchName` (`shared/agent.ts`, #739), the server's own spelling of what `GET /api/items/held` probed for, called on the bare number
 * — a tracker id's `#` stripped here, as the tick strips it — so the sentence can never name a branch the server did not look for.
 */
export type HeldReading = ItemHeld | 'pending' | 'failed';

export function reviewLiftText(id: string, held: HeldReading, host: string | null): string {
  const branch = executeBranchName(id.replace(/^#/, ''));
  const last = host === null ? '' : `It was last executed on ${host}. `;
  if (held === 'pending') return `Checking this machine for ${branch}…`;
  if (held !== 'failed' && (held.branch === true || held.tree)) {
    return `${branch} still holds work for ${id} on this machine — push it and open a PR instead. Lift anyway?`;
  }
  if (held !== 'failed' && held.branch === false) {
    return `No ${branch} branch or worktree here. ${last}Work left uncommitted in a checkout, or on another machine, does not show up — lift only once you know it is gone or pushed.`;
  }
  return `Could not check this machine for ${branch}. ${last}Lift only once you know the work is gone or pushed.`;
}
