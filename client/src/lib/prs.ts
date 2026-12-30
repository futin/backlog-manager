import { MERGE_METHODS, PR_UPDATING_MS } from '../../../shared/types';
import type { MergeMethod, PrRepoView, PrWriteResult, PullRequestRow } from '../../../shared/types';

/**
 * What the GitHub › PRs page says about a pull request, derived once (`.claude/DESIGN.md` §8.11). Pure and clock-free except where a caller hands `now` in:
 * the chips on a row, the reason a write control is disabled, the repo order, and the sentence a finished write leaves behind all come from here, so the row,
 * its action menu and the page's status line cannot describe one PR three ways.
 *
 * Every reason is a value a control can hang a `title` on and a caller can test for `null` — a block is never thrown and never a boolean, because a disabled
 * button that cannot say why reads as a broken one. Each `*Block` lists its reasons in precedence order, first match wins: a person who cannot act at all (sync
 * off) is told that, not the narrower thing behind it.
 */

/** The one line a row says about its last write: a finished outcome, the server's refusal verbatim, or the `updating…` an update-branch leaves. */
export interface PrOutcome {
  text: string;
  kind: 'ok' | 'error' | 'updating';
}

/**
 * An `update-requested` mark: the head SHA the update was asked at. Its PRESENCE is `updating…` — no clock of its own, so a render never frees Update before a
 * read has judged the update; the page's timer and its reads decide when it goes. Here rather than in the page because every layout reads it, and a layout
 * switch mid-update must keep the mark.
 */
export interface UpdateMark {
  sha: string;
}

/**
 * A pull request's identity on the page, `<repo>#<number>`: what outcomes, update marks, the in-flight set and the open Confirm are held under, and what every
 * layout keys a row by. Two repos can each have a `#7`, so the number alone never names a PR. A plain string because all of those are `Record`s and `Set`s of
 * one; this pair is the only code that knows its shape.
 */
export function prKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

/**
 * `prKey` read back, or `null` for anything it could not have built: no `#`, an empty repo, or a number part that is not a positive integer in decimal digits.
 * Split at the LAST `#`, because the number never holds one. A caller compares `repo` exactly, so `a/x` cannot claim `a/xy#1` the way a bare prefix test would.
 */
export function parsePrKey(key: string): { repo: string; number: number } | null {
  const at = key.lastIndexOf('#');
  if (at <= 0) return null;
  const digits = key.slice(at + 1);
  if (!/^[1-9][0-9]*$/.test(digits)) return null;
  return { repo: key.slice(0, at), number: Number(digits) };
}

/** The repo and PR a `<repo>#<number>` key names in a read, or `undefined` when that read does not list it, or the key is not one. */
export function findPr(repos: readonly PrRepoView[], key: string): { repo: PrRepoView; pr: PullRequestRow } | undefined {
  const parsed = parsePrKey(key);
  if (parsed === null) return undefined;
  const repo = repos.find((r) => r.repo === parsed.repo);
  const pr = repo?.prs.find((p) => p.number === parsed.number);
  return repo === undefined || pr === undefined ? undefined : { repo, pr };
}

/**
 * How much of the head commit's checks the `checks` word is about, for a cell to say `2 of 7 failing` instead of `failing`: the failing ones on
 * `failure`, the FINISHED ones on `pending` (total less running, so the number climbs toward the total as checks land — `2 of 3 done`, a progress reading,
 * where counting the running ones made it fall), all of them on `success`, and `count` drops the `of` when the part is the whole (`7 passing`, never `7 of 7`).
 * A pending count may be `0 of 3` — nothing finished yet is still progress — so `0` is allowed there and only there.
 * `null` — say the bare word — when there are no counts (`checks` is `none` or `unknown`, or GitHub sent no tallies), when there are no checks to count, and
 * when the tallies do not back the word: a rollup can read `PENDING` before its required check exists, and with nothing running `3 of 3 done` would
 * contradict the cell it sits in. The word is GitHub's verdict; the count only sizes it, never overrides it. `noun` is `check` for a commit with exactly one.
 */
export function checkTally(pr: PullRequestRow): { count: string; noun: 'check' | 'checks' } | null {
  const c = pr.checkCounts;
  if (c === null || c.total <= 0) return null;
  if (pr.checks === 'pending') {
    if (c.running <= 0) return null;
    return { count: `${Math.max(0, c.total - c.running)} of ${c.total}`, noun: c.total === 1 ? 'check' : 'checks' };
  }
  const part = pr.checks === 'failure' ? c.failing : pr.checks === 'success' ? c.total : 0;
  if (part <= 0) return null;
  return { count: part >= c.total ? `${c.total}` : `${part} of ${c.total}`, noun: c.total === 1 ? 'check' : 'checks' };
}

/**
 * Why Merge is disabled, or `null`. `sync off` is a short label, not the repo's sentence: the view draws `repo.syncOff` (the server's `syncOffBlock`, its
 * one home) once in the repo's heading, so three copies of it per row would only repeat the fix. `checks failing` is the page's courtesy, not GitHub's rule:
 * a repo whose branch protection lets a red PR through still gets the reason before the click rather than after it. The way past it is `canOverrideChecks`
 * below, which opens the menu's merge rows and nothing else — this answer stays `checks failing`, so no single press merges a red PR.
 */
export function mergeBlock(pr: PullRequestRow, repo: PrRepoView): string | null {
  if (repo.syncOff !== null) return 'sync off';
  if (pr.draft) return 'draft';
  if (pr.mergeable === 'conflicting') return 'conflicts';
  if (pr.checks === 'failure') return 'checks failing';
  if (repo.methods.length === 0) return 'no merge method allowed';
  return null;
}

/**
 * Whether a red PR may still be merged from this page, as a deliberate second step: failing checks are the reason Merge is closed, and GitHub itself would
 * take the merge. `mergeState` is what tells the two kinds of red apart. `unstable` is GitHub's word for "mergeable, with a check that failed and that nothing
 * requires"; a failure a branch rule does require reads `blocked`, and there GitHub would refuse the write, so the page keeps its reason and offers nothing.
 * Every other word (`behind`, `dirty`, `unknown`, one GitHub adds later) is not a yes, so it is a no.
 *
 * It asks `mergeBlock` rather than repeating its ladder, so a draft, a conflict or a sync-off repo closes this too. The method test is its own because
 * `mergeBlock` says `checks failing` before it looks at the methods. A stale `unstable` costs nothing: the merge route sends the head SHA and GitHub decides.
 */
export function canOverrideChecks(pr: PullRequestRow, repo: PrRepoView): boolean {
  return mergeBlock(pr, repo) === 'checks failing' && pr.mergeState === 'unstable' && repo.methods.length > 0;
}

/**
 * Why Update branch is disabled, or `null`. A conflicting PR is refused first, after `sync off` and `updating…`: GitHub's update-branch merges the base in
 * and fails on a conflict, so the key is closed for as long as the conflict stands — the Resolve conflicts row
 * (`lib/pr-resolve.ts`) is what starts clearing it — and it says `conflicts`, never `already up to date` (GitHub reports a conflicting PR `DIRTY`, not `BEHIND`, and its `viewerCanUpdateBranch` is false, which this
 * function used to read as up to date).
 *
 * A PR GitHub says is BEHIND its base is updatable whatever `canUpdateBranch` says. `canUpdateBranch` is GitHub's `viewerCanUpdateBranch`, and it answers
 * false on a behind PR the token CAN update: on a repo whose "Always suggest updating pull request branches" (`allow_update_branch`) is off and whose
 * up-to-date rule comes from a ruleset rather than classic branch protection, it stayed false while `PUT /pulls/<n>/update-branch` would have worked
 * (claude-agents-dashboard#493, 2026-11-16 — the page said `no permission to update` on a PR the owner's token could update). So the write is the authority:
 * a token that really may not update gets GitHub's 401/403, which the server already answers as `the token lacks permission for this — <message>`. On any
 * other state `canUpdateBranch` is still asked — true there means GitHub offers an update the page has no reason to hide — and false reads up to date.
 *
 * `updating` is the PRESENCE of the row's update mark, and it is asked second: GitHub answers an update-branch with a 202 and does
 * the merge later, and the moment the branch lands `viewerCanUpdateBranch` turns false — so without the mark the row would flip from a disabled `Update` to
 * `already up to date` for the whole of the wait, a claim the page cannot yet make. Asking after `sync off` (the repo's say outranks everything) and before the
 * conflict and fork rules (a mark only exists because an update was accepted, so neither can have held) makes `updating…` the answer for the mark's whole life, whatever
 * `canUpdateBranch` says. Presence rather than the clock so a page tick can never free the key before the timer's own judgement lands.
 */
export function updateBlock(pr: PullRequestRow, repo: PrRepoView, updating: boolean): string | null {
  if (repo.syncOff !== null) return 'sync off';
  if (updating) return 'updating…';
  if (pr.mergeable === 'conflicting') return 'conflicts';
  if (pr.crossRepository && !pr.maintainerCanModify) return 'fork does not allow edits';
  if (!pr.canUpdateBranch && pr.mergeState !== 'behind') return 'already up to date';
  return null;
}

/**
 * Why the auto-merge toggle is disabled, or `null`. Only ENABLING needs the PR to be in a state GitHub would merge, and the repo's setting: disarming an armed
 * one must stay possible whatever the PR has become since and after somebody turns the repo setting off, or a PR would be left armed with no way to take it
 * back from this page. So an armed PR answers `sync off` or nothing — `sync off` blocks both directions, as it blocks every write.
 *
 * An unarmed PR is asked in `mergeBlock`'s own order — draft, conflicting, failing checks, no merge method — and the repo's auto-merge setting last, so the
 * two keys agree on which reason a person should fix first: arming a draft, a conflicting or a failing PR is refused because GitHub would not merge it as
 * things stand and the key would lie. A repo that allows no method cannot be armed at all — an enable needs one and the server refuses a request without it
 * (#884) — and turning the setting on would not help, so it is said before the setting, which is the one reason `mergeBlock` does not share.
 */
export function autoMergeBlock(pr: PullRequestRow, repo: PrRepoView): string | null {
  if (repo.syncOff !== null) return 'sync off';
  if (pr.autoMerge !== null) return null;
  if (pr.draft) return 'draft';
  if (pr.mergeable === 'conflicting') return 'conflicts';
  if (pr.checks === 'failure') return 'checks failing';
  if (repo.methods.length === 0) return 'no merge method allowed';
  if (!repo.autoMergeAllowed) return 'auto-merge not enabled on the repo';
  return null;
}

/**
 * The strip's keys, in the order they are drawn — one list for every layout, so Inbox, Matrix and Cards cannot disagree on what comes first. `open` is the link
 * to the PR on GitHub; the other three are the write controls, each with a block above (`open` has none, a link is never disabled).
 */
export const PR_KEYS = ['merge', 'auto-merge', 'update', 'open'] as const;

/** One of the strip's keys. */
export type PrKey = (typeof PR_KEYS)[number];

/**
 * The reasons a row's why-line may carry: the ones that come from the REPO or from the token's permissions, rather than from the PR's own facts. A closed set
 * and not a rule over the block's text so that a new reason is a deliberate choice about whether the line says it — `draft`, `conflicts`,
 * `checks failing` and `already up to date` are the row's facts, which its chips, cells and verdict already draw or imply, so repeating them under the keys
 * would say the same thing twice. `updating…` is in the set because it is not on a chip: the line is where it is said, unless the row's outcome says it.
 */
export const REPO_REASONS: ReadonlySet<string> = new Set([
  'sync off',
  'no merge method allowed',
  'auto-merge not enabled on the repo',
  'fork does not allow edits',
  'updating…'
]);

/**
 * The reasons the row writes under its keys, in key order — Merge's, auto-merge's, Update's — each once, so a sync-off repo, which blocks all three, says
 * `sync off` a single time, and so does a repo with no merge method, which stops both Merge and auto-merge. It reads the three blocks and never the repo's own fields, so it says exactly what the keys' titles say: a draft PR on a repo with no merge
 * method has `draft` on Merge, which is not on the line, and the line is empty rather than telling a second story about a key that already has one.
 *
 * `updating…` is dropped when the row's last outcome is the `updating` one: that outcome line already says it, and two copies of one word on a row read as two
 * updates. A later write (`auto-merge armed`, say) replaces the outcome, and the line then carries `updating…` again for as long as the mark holds — which is
 * why the caller hands in the outcome's `kind` and not a boolean about the mark alone. `outcomeKind` is `undefined` for a row with no outcome.
 */
export function whyLine(pr: PullRequestRow, repo: PrRepoView, updating: boolean, outcomeKind: PrOutcome['kind'] | undefined): string[] {
  const reasons: string[] = [];
  for (const reason of [mergeBlock(pr, repo), autoMergeBlock(pr, repo), updateBlock(pr, repo, updating)]) {
    if (reason === null || !REPO_REASONS.has(reason) || reasons.includes(reason)) continue;
    if (reason === 'updating…' && outcomeKind === 'updating') continue;
    reasons.push(reason);
  }
  return reasons;
}

/** The method the merge control starts on: the first the repo allows, in `MERGE_METHODS` order (squash, merge, rebase), or `null` when it allows none. */
export function defaultMethod(methods: readonly MergeMethod[]): MergeMethod | null {
  return MERGE_METHODS.find((method) => methods.includes(method)) ?? null;
}

/**
 * How long a row waits on an update-branch before the page re-reads once and judges it. GitHub answers 202 and does the merge later; the row stays marked
 * until a read shows the head moved (the poll saw it land) or this timer's read says it did not, so a slow update does not leave the spinner up forever. The
 * number lives in `shared/`
 * (`PR_UPDATING_MS`) because the server makes the repo's cache entry due again at the same moment — the page's one re-read must reach GitHub, not the TTL.
 */
export const UPDATING_MS = PR_UPDATING_MS;

/** What a PR whose head moved under its update mark says: the update landed, whichever read saw it first. */
const BRANCH_UPDATED: PrOutcome = { text: 'branch updated', kind: 'ok' };

/**
 * What one read means for one update mark — the one statement of "the head moved, so the branch was updated". The page owns the effects (the timers, the React
 * state, the rule that the mark stays until the timer's read is in); this owns the decision, so a test can ask it without rendering the page.
 *
 * `read` is the payload's repos, `null` for a failed read. `final` says who is asking, because GitHub answers update-branch with 202 and merges later, and the
 * two readers owe different things. The poll's reads (`false`) may only end a mark early: a head that has not moved yet says nothing, nor does a read that
 * failed. The timer's one re-read after `UPDATING_MS` (`true`) must end it whatever it sees, or a slow update would leave the row waiting forever — so the same
 * head, or a failed read, drops the mark and takes the `updating…` line with it. Either way a head that moved says `branch updated`, and a read that no longer
 * lists the PR drops the mark alone: it has no row left to say anything on.
 */
export function updateTransition(
  read: readonly PrRepoView[] | null,
  key: string,
  sha: string,
  final: boolean
): { dropMark: boolean; outcome: 'updated' | 'clear-updating' | null } {
  const unmoved = final ? ({ dropMark: true, outcome: 'clear-updating' } as const) : ({ dropMark: false, outcome: null } as const);
  if (read === null) return unmoved;
  const found = findPr(read, key);
  if (found === undefined) return { dropMark: true, outcome: null };
  return found.pr.headSha !== sha ? { dropMark: true, outcome: 'updated' } : unmoved;
}

/**
 * The outcome record after `updateTransition`'s answer. The SAME object when nothing changes, so a `setOutcomes` updater keeps React's bail-out. `clear-updating`
 * removes the key only while it still says `updating…`: a finished or refused outcome that arrived while the update waited answers a later write, and stays.
 */
export function applyUpdateOutcome(outcomes: Record<string, PrOutcome>, key: string, outcome: 'updated' | 'clear-updating' | null): Record<string, PrOutcome> {
  if (outcome === 'updated') return outcomes[key] === BRANCH_UPDATED ? outcomes : { ...outcomes, [key]: BRANCH_UPDATED };
  if (outcome === null || outcomes[key]?.kind !== 'updating') return outcomes;
  const next = { ...outcomes };
  delete next[key];
  return next;
}

function newest(prs: readonly PullRequestRow[]): number {
  return prs.reduce((max, pr) => Math.max(max, Date.parse(pr.updatedAt) || 0), 0);
}

/**
 * The page's repo order: repos with open PRs first, the one touched most recently on top; then the empty ones by name. Inside a repo the PRs are newest
 * update first. The server already sorts a repo's rows that way, but the page does not trust a payload's order for what it shows people. Returns copies.
 */
export function groupRepos(repos: readonly PrRepoView[]): PrRepoView[] {
  const sorted = repos.map((repo) => ({ ...repo, prs: [...repo.prs].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)) }));
  const withPrs = sorted.filter((repo) => repo.prs.length > 0).sort((a, b) => newest(b.prs) - newest(a.prs));
  const empty = sorted.filter((repo) => repo.prs.length === 0).sort((a, b) => a.repo.localeCompare(b.repo));
  return [...withPrs, ...empty];
}

/** The one line a finished write leaves on the page. `pr` and `reread` are the row's business; this is only what happened. */
export function outcomeLine(result: PrWriteResult): string {
  switch (result.outcome) {
    case 'merged':
      return 'merged';
    case 'already-merged':
      return 'already merged';
    case 'auto-merge-enabled':
      return 'auto-merge armed';
    case 'auto-merge-disabled':
      return 'auto-merge off';
    case 'noop':
      return 'no auto-merge was armed';
    case 'update-requested':
      return 'updating…';
  }
}
