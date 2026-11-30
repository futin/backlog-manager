import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { ItemHeld } from '../../../shared/types';
import { runGit } from '../git-run.util';

/**
 * The two names a `--finish pr` execute in a new tree leaves behind for item `id`: its branch `execute/<id>` and its tree `.worktrees/execute-<id>`, relative
 * to the project's main checkout. The server's ONE spelling of them — `localHold` below and `executeHeldBlock` (`agents/execute-held.util.ts`) both build
 * their probes from these, so the two server readers cannot drift apart (#657: they were two hand-written copies).
 *
 * TWIN, held by `test/guards/execute-held-twin.test.ts` because a skill's `tools/` imports nothing from `server/`: `executeBranchName`/`executeTreeName` in
 * `skills/backlog-orchestrate/tools/orchestrate.mjs` (read by `executeHeld`) and in `skills/backlog-tick/tools/tick-lib.mjs` (read by `tick.mjs`'s
 * `executeTaken`). A change to the names is a change to all three files. The one difference is the tick's: it strips a leading `#`, because it also asks of a
 * tracker item (`#12` → `execute/12`, the bare number execute's pr-mode names its branch with), while these two server readers and the orchestrator ask only
 * of a files id — and `localHold`'s caller passes a bare issue number — so no `#` ever reaches them, and they keep the id as given.
 */
export function executeBranchName(id: string): string {
  return `execute/${id}`;
}

export function executeTreeName(id: string): string {
  return join('.worktrees', `execute-${id}`);
}

/**
 * held.util.ts — what THIS machine still holds for tracker issue `n` under the names an in-place execute leaves: a local `execute/<n>` branch and a
 * `.worktrees/execute-<n>` directory (the in-review-without-PR spec). `GET /api/items/held` is its one caller, and the board's Lift review confirmation is
 * that route's one reader: before a person removes `in-review` from an issue no open PR references, it says whether unpushed work may still sit here.
 *
 * It reports and never decides. `executeHeldBlock` (`agents/execute-held.util.ts`) reads the same two names for a FILES item and refuses a dispatch on them;
 * a tracker item's guard is its label, so here a leftover branch only changes the sentence the confirmation shows, and Lift stays enabled in every state.
 *
 * The branch probe is `for-each-ref` over the one exact ref, never `show-ref --verify --quiet`: that answers "absent" with exit 1, which `runGit` cannot tell
 * from a failure, and the two must not read the same here — `false` tells a person their work is gone, while `null` (a timeout, a project that is not a
 * repository, git missing) is "could not check", which the confirmation words differently. `for-each-ref` exits 0 either way: empty output is absent.
 * An exact ref also keeps `execute/2140` from holding item 214. The tree probe is a plain `existsSync`, which cannot fail in a way worth reporting.
 *
 * Per request and memoised nowhere, for `executeHeldBlock`'s reason: a branch deleted a second ago has to read as gone on the next open.
 */
export async function localHold(projectPath: string, n: number): Promise<ItemHeld> {
  const tree = existsSync(join(projectPath, executeTreeName(String(n))));
  const refs = await runGit(['-C', projectPath, 'for-each-ref', '--format=%(refname)', `refs/heads/${executeBranchName(String(n))}`]);
  const branch = refs === null ? null : refs.trim() !== '';
  return { branch, tree };
}
