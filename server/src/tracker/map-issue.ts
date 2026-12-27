import { deriveGroomed } from '../items/parse.util';
import type { AttentionEntry } from './attention';
import { heldClaim, newestClaim, newestExecuteClaim, type ParsedClaim } from './claim';
import { deriveHold } from './hold';
import { bodyHash } from './poller.service';
import { IN_REVIEW_LABEL, PLAN_REVIEW_LABEL, POINTS_LABELS, QUEUED_LABEL, pointsLabel, pointsOnIssue } from './labels';
import type { GithubIssue } from './github.client';
import { trustedAssociation, type WriterLookup } from './trust.util';
import type { BacklogItem, ClaimCounters, ItemStatus, RegistryProject, Section, TickOutcomeRecord } from '../../../shared/types';

/**
 * One GitHub issue → one `BacklogItem`, per the table in spec §5.3 (task-45).
 * A pure function over an issue, the repo it came from and the registry entry
 * that owns it: no cache, no client, no clock. That is what lets the mapping
 * table be tested row by row against fixture JSON, which is how the spec asks
 * for it (§12.2) and the only way the awkward rows — two type labels, a
 * `not_planned` close — get a case each.
 *
 * ## The two rows worth reading twice
 *
 * **Section comes from the one `type:*` label.** None is not an error: it is
 * an ordinary state (someone filed a blank issue in the web UI), so the item
 * lands in `ideas` and carries `untyped: true` for the badge. TWO is an error,
 * because the issue is claiming to be two things and picking one silently
 * would move an item between columns on a tie-break nobody can see; the item
 * is still produced — first label alphabetically — and an entry naming the
 * issue joins `ItemsIndex.errors`, exactly as a malformed FILE does. Producing
 * nothing would hide the issue from the board entirely, which is the one
 * outcome worse than showing it in the wrong column with a complaint attached.
 *
 * **A closed issue's section can change; its labels never do.** Closed with
 * `state_reason: 'completed'` (or none, which GitHub sends for an issue closed
 * before it had reasons) is `done` and keeps its section. Closed with any
 * other reason — `not_planned`, `duplicate` — is `terminal` and moves to
 * `out-of-scope`, which is what the file store does with a rejected item. The
 * `type:*` label STAYS on the issue, so the original type is recoverable: the
 * file store loses that (the file moves into a flat directory) and the tracker
 * does not have to.
 */

/** `gh:<owner>/<repo>#<n>` — the URN that stands in for a filesystem path on a
 *  tracker row. `/api/items/body` takes it, `ItemsService.body` dispatches on
 *  its shape, and since task-46 the dispatch request carries it. */
export const URN_PREFIX = 'gh:';

export function issueUrn(repo: string, number: number): string {
  return `${URN_PREFIX}${repo}#${number}`;
}

/**
 * The parsed halves of a URN, or `null` for anything that is not one — which
 * includes every filesystem path, and that is the point: this function IS the
 * shape test `ItemsService.body` dispatches on.
 */
export function parseUrn(ref: string): { repo: string; number: number } | null {
  if (!ref.startsWith(URN_PREFIX)) return null;
  const rest = ref.slice(URN_PREFIX.length);
  const hash = rest.lastIndexOf('#');
  if (hash <= 0) return null;
  const repo = rest.slice(0, hash);
  const number = Number(rest.slice(hash + 1));
  // `isRepo`'s rule (`github.client.ts`), `.` and `..` halves refused with it (#887).
  if (!/^(?!\.{1,2}\/)[A-Za-z0-9._-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/.test(repo)) return null;
  if (!Number.isInteger(number) || number <= 0) return null;
  return { repo, number };
}

/**
 * The issue number a write route's `id` names, or `null` (task-46).
 *
 * Three spellings mean one issue, because three different callers reach these
 * routes with three different handles: a person types `31`, a skill's prose
 * says `#31`, and the board posts `BacklogItem.path`, which is the URN. One
 * function rather than each route being tolerant in its own way — that is how
 * two routes end up disagreeing about whether `31` is an id.
 *
 * A URN for ANOTHER repo is `null`, not the number inside it, and that is the
 * load-bearing case: the route has already resolved which project (and so which
 * repo) it is writing to from the registry, so a URN naming a different repo is
 * a caller asking this project's credential to write somewhere else. Refusing
 * it here means no route has to remember to compare.
 */
export function issueNumberFor(id: string, repo: string): number | null {
  if (id.startsWith(URN_PREFIX)) {
    const parsed = parseUrn(id);
    return parsed === null || parsed.repo !== repo ? null : parsed.number;
  }
  const digits = id.startsWith('#') ? id.slice(1) : id;
  if (!/^\d+$/.test(digits)) return null;
  const number = Number(digits);
  return Number.isInteger(number) && number > 0 ? number : null;
}

/**
 * The mapper's answer. `item` is what the board renders; the other two are
 * facts about the mapping itself that do not belong on `BacklogItem`:
 *
 * - `runnerFix` — the `runner-fix` label, which means what the file store's
 *   `runner-fix:` frontmatter key means (CLAUDE.md: presence hoists an item to
 *   the front of an orchestrator run's queue). It rode here and ONLY here
 *   until task-47, when the consumer arrived: `orchestrate.mjs`'s gate builds
 *   a tracker queue out of `GET /api/items` and has no file to read the
 *   marker off, so the item now carries `runnerFix: true` as well. This field
 *   stays — it is a `boolean` where the item's is `true | absent`, and it is
 *   what `list`'s own error/count bookkeeping reads — but the two are set from
 *   the same `names.includes('runner-fix')` one line apart, so they cannot
 *   disagree. The label is still CONSUMED here, so it never shows up as a tag.
 * - `errors` — the per-issue complaints that belong in `ItemsIndex.errors`,
 *   collected rather than thrown for the reason `scanProject` gives: one bad
 *   row must not blind the board to the other nine.
 */
export interface MappedIssue {
  item: BacklogItem;
  runnerFix: boolean;
  errors: string[];
}

/** `type:bug` → `bugs`. The four labels the bootstrap creates, and nothing
 *  else: a repo may carry any other label and none of them is a section. */
const SECTION_BY_LABEL: Record<string, Section> = {
  'type:bug': 'bugs',
  'type:idea': 'ideas',
  'type:task': 'tasks',
  'type:refactor': 'refactors'
};

/**
 * Which section an issue belongs to, off its labels and its close reason, with the type labels it was read from — ONE rule for the mapper and for the write
 * route that has to know whether an issue is a bug or a task before it scores it (`GithubSource.points`). A second copy there would let a score land on an
 * item the board draws in another column.
 */
export function sectionOf(issue: GithubIssue): { section: Section; status: ItemStatus; types: string[] } {
  // Sorted so "the first alphabetically" is a fact about the label set rather
  // than about the order GitHub happened to return it in.
  const types = labelNames(issue)
    .filter((n) => n in SECTION_BY_LABEL)
    .sort();

  const closed = issue.state === 'closed';
  const reason = typeof issue.state_reason === 'string' ? issue.state_reason : null;
  // `completed` and no reason at all are both `done`: GitHub only started
  // sending reasons in 2022, and an issue closed before that carries none.
  // Treating "no reason" as `not_planned` would retroactively reject every
  // issue closed in the repo's first years.
  const status = !closed ? 'open' : reason === null || reason === 'completed' ? 'done' : 'terminal';
  // No type label at all is `ideas`, and the caller marks it `untyped`, which is the one place the
  // two differ: an item can be in `ideas` because someone said so.
  const section = status === 'terminal' ? 'out-of-scope' : types.length === 0 ? 'ideas' : SECTION_BY_LABEL[types[0]];
  return { section, status, types };
}

/**
 * `null` for a pull request, which the issues endpoint returns alongside real
 * issues. Dropped rather than rendered: a PR has no section, no plan and no
 * lifecycle this board knows, and one arriving as an untyped idea would put a
 * row on the board that nobody filed.
 */
/** A pin worth comparing: `bodyHash`'s shape, 64 lowercase hex. Anything else in `ClaimRecord.pin` is ignored rather than trusted (#341). */
const PIN_SHAPE = /^[0-9a-f]{64}$/;

/**
 * Is this issue a bug or a task whose body no trusted session has vouched for (#341)?
 *
 * `groomed` is derived from headings alone, and on a public repo anybody may file an issue — through the forms `connect` installs, which apply `type:*`
 * themselves — and fill those headings in. Every execute gate trusts `groomed`, so without this an outsider's `## Plan` ran on the operator's machine. The
 * rule is narrow on purpose: only the author and write-access accounts can edit an issue body, so a TRUSTED author means every possible editor is trusted, and
 * only an untrusted author's issue needs a pin at all. Trusted is `trustedAssociation`'s answer over the author's login (#595): a `MEMBER` or `COLLABORATOR`
 * author counts only once `writers` has read their permission as write, so a read-only org member's issue needs a pin like an outsider's. Gating every
 * issue instead would have locked every already-groomed item on the board until a re-groom.
 *
 * The pin is the newest PARSED claim carrying a well-shaped one — released claims included, because a groom's claim is released by its own `stop` and the
 * pin must outlive that. `claims` arrive through `parseClaim`, which has already dropped every claim comment an outsider wrote, so an outsider cannot forge
 * one; and the comparison is against the body as it is NOW, so an edit made after the groom hashes differently and gates every reader off until a trusted
 * groom pins it again. Ideas, refactors and out-of-scope never carry it: nothing executes them, and a refactor's promotion writes a new, trusted issue.
 */
function isUnvetted(section: Section, issue: GithubIssue, claims: readonly ParsedClaim[], writers: WriterLookup): boolean {
  if (section !== 'bugs' && section !== 'tasks') return false;
  if (trustedAssociation(issue.author_association, issue.user?.login, writers)) return false;
  let pinned: ParsedClaim | null = null;
  for (const claim of claims) {
    const pin = claim.record.pin;
    if (typeof pin !== 'string' || !PIN_SHAPE.test(pin)) continue;
    if (pinned === null || claim.commentId > pinned.commentId) pinned = claim;
  }
  return pinned === null || pinned.record.pin !== bodyHash(issue.body);
}

/** The machine that last executed the item, or `null` when no execute claim names one. A blank name is no name: it would end the sentence in "on ". */
function executeHost(claims: readonly ParsedClaim[]): string | null {
  const host = newestExecuteClaim(claims)?.record.host?.trim();
  return host === undefined || host === '' ? null : host;
}

/**
 * `reviewLifted` is the poller's answer for this issue (#411, `TrackerPollerService.reviewLifted`): the work the `in-review` label guards has merged into
 * the default branch and no referencing PR is open. It overrides the label rather than removing it — this function writes nothing — and defaults to `false`
 * so a caller with no poller reads the label as it stands.
 *
 * `reviewPullOpen` is the poller's other answer (`TrackerPollerService.reviewPullOpen`): whether a PR referencing this issue is open. With the label held and
 * no PR open, the item carries `inReviewNoPr`. It defaults to `true` — "a PR is open" — so a caller with no poller keeps today's sentence and draws no Lift.
 *
 * `executeOnOrigin` is the poller's third (`TrackerPollerService.executeOnOrigin`, #995): whether the item's `execute/<n>` branch is on origin, `null` for not
 * read — the default, so a caller with no poller never says a branch is missing.
 *
 * `attention` is this issue's attention comments (`attentionByIssue`), read only for the reason on a `hold`. Without them the item is held all the same.
 */
export function mapIssue(
  issue: GithubIssue,
  repo: string,
  project: RegistryProject,
  claims: readonly ParsedClaim[],
  writers: WriterLookup,
  reviewLifted = false,
  reviewPullOpen = true,
  tickOutcome: TickOutcomeRecord | null = null,
  executeOnOrigin: boolean | null = null,
  attention: readonly AttentionEntry[] = []
): MappedIssue | null {
  if (issue.pull_request !== undefined && issue.pull_request !== null) return null;

  const errors: string[] = [];
  const names = labelNames(issue);

  const { section, status, types } = sectionOf(issue);
  const untyped = types.length === 0;
  if (types.length > 1) {
    errors.push(`${issueUrn(repo, issue.number)}: ${types.length} type labels (${types.join(', ')}) — using ${types[0]}`);
  }

  const kindLabel = names.filter((n) => n.startsWith('kind:')).sort()[0];
  const kind = kindLabel === undefined ? '' : kindLabel.slice('kind:'.length);
  const runnerFix = names.includes('runner-fix');
  const queued = names.includes(QUEUED_LABEL);
  // The label, unless the poller has seen its review end (#411): a `Refs #<n>` PR merged into the default branch closes nothing, so the label outlived it
  // and every gate read "a PR is open for this item" with none open. Still CONSUMED below either way — a lifted label is not a tag.
  const inReview = names.includes(IN_REVIEW_LABEL) && !reviewLifted;
  const inReviewNoPr = inReview && !reviewPullOpen;
  const planReview = names.includes(PLAN_REVIEW_LABEL);
  // Two scores on one issue is a write of ours that half landed, or a person adding one on GitHub without removing the other. The HIGHER one counts, because
  // the score decides what a person lets into a run and the mistake to avoid is letting in something too big; the error says which labels to settle.
  const scores = pointsOnIssue(names);
  const points = scores.at(-1);
  if (points !== undefined && scores.length > 1) {
    errors.push(`${issueUrn(repo, issue.number)}: ${scores.length} points labels (${scores.map(pointsLabel).join(', ')}) — using ${pointsLabel(points)}`);
  }

  // Every label that is not a type, a kind, the runner-fix marker, the
  // in-progress flag, the queued label, the in-review label, the plan-review label or a points label. All eight are CONSUMED — they are
  // structure, and leaving one in `tags` would draw it twice on a card, once as
  // the thing it means and once as a word.
  //
  // `in-progress` joined them in task-46 and only then. In phase 2 nothing read
  // it, so hiding it would have been hiding a label this build had no other way
  // to show; now the claim protocol sets it and `started`/`phase` below render
  // it as the in-progress bar every other item gets. `orchestrator:queued`
  // joined in task-52 for the same reason: the card draws it as its own badge. `in-review` joined with the pr-mode spec: gates read the `inReview` flag
  // below (the disabled Run's reason is the surface — no badge), so a tag would say it twice. `plan-review` joined with backlog-tick for the same reason: gates read `planReview` and the reason on a disabled Run is the surface.
  // The six points labels joined with story points: the Orchestrate sheet and the item modal draw the score. Six exact names, not the prefix, so somebody's own `points:4` stays a tag.
  const tags = names.filter((n) => !(n in SECTION_BY_LABEL) && !n.startsWith('kind:') && n !== 'runner-fix' && n !== 'in-progress' && n !== QUEUED_LABEL && n !== IN_REVIEW_LABEL && n !== PLAN_REVIEW_LABEL && !POINTS_LABELS.includes(n));

  // Two independent questions, and keeping them apart is the rule (task-46). Since #348 they also read two different claims:
  //
  //   * **Is somebody holding this right now?** `heldClaim` — the LOWEST-id
  //     UNRELEASED claim — fills `started`/`phase`/`holder`. Lowest, not newest,
  //     because that is who the protocol says holds it: in a race window the
  //     loser's comment is newer and still unreleased until the loser deletes
  //     it, so reading the newest named the loser (a groom's phase on an item an
  //     execute holds), and a newer RELEASED claim hid an older unreleased
  //     holder outright. bug-58 fixed the same mistake for the read route with
  //     `currentClaim`. Heartbeat age is deliberately NOT consulted: the board's
  //     rule for a files item is "ANY stamp, fresh or stale" (see
  //     `progressBlock`), and the thing that retires a stale claim is the
  //     protocol, at the moment another session contests the issue. A mapper
  //     that expired claims on its own would show an item as free while the
  //     next `claim` call still had to fight for it.
  //   * **What has this item accumulated?** The counters come off the NEWEST
  //     claim — highest comment id — whether or not it is released (`lost` ones
  //     excepted, see `newestClaim`), because they
  //     are the item's running totals, seeded forward claim to claim — the
  //     tracker's answer to the four frontmatter counters, which a files item
  //     keeps after a `stop` too.
  const held = heldClaim(claims);
  const newest = newestClaim(claims);
  // A third question over the same claims: did a run stop this item for a person? `deriveHold` answers `null` whenever `held` is set. A closed issue waits for
  // nobody, and reopening it brings the hold back because nothing was written.
  const hold = status === 'open' ? deriveHold(claims, attention) : null;
  const counters: ClaimCounters = newest?.record.counters ?? { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 };

  const item: BacklogItem = {
    id: `#${issue.number}`,
    title: issue.title,
    // The full stamp, verbatim (#237) — the same second-precision UTC shape
    // `updated` and `started` carry. It used to be cut to the date part to
    // match the `YYYY-MM-DD` `backlog.mjs new` writes, and every same-day
    // issue then tied under "Newest first" and kept the API's order, oldest
    // issue first. Files items keep the bare date, so every reader takes both
    // shapes: the card's date (`formatCreated`) and the CLI's `ageDays`
    // (`ageDaysSince`) derive the UTC day from the stamp, and the board's
    // string comparator orders the two shapes as they are.
    created: issue.created_at,
    // Filled from the claim since task-46 — see `held` above for which
    // question each of these answers. An issue nobody has ever claimed reads
    // exactly as it did in phase 2: `''`, `''`, four zeros.
    started: held !== null ? held.record.at : '',
    updated: issue.updated_at,
    // Always `''`. There is no commit behind an issue, so the client's
    // `lastTouched` precedence (`updated ?? lastCommit ?? created`) falls
    // through this middle rung — which is exactly why the rung reads `''`
    // rather than, say, `created_at`: a value here would be a git date that
    // no git ever produced.
    lastCommit: '',
    phase: held !== null ? held.record.phase : '',
    groomElapsed: counters.groomElapsed,
    executeElapsed: counters.executeElapsed,
    groomTokens: counters.groomTokens,
    executeTokens: counters.executeTokens,
    kind,
    tags,
    section,
    status,
    project: project.name,
    projectPath: project.path,
    // Unchanged from the file store's rule, over the issue body instead of the
    // file body: a bug needs Cause and Fix filled, a task a non-empty Plan,
    // and everything else derives null. That is why `connect` writes issue
    // forms carrying those headings — so an issue filed in the web UI has the
    // skeleton this reads.
    groomed: deriveGroomed(section, issue.body ?? ''),
    path: issueUrn(repo, issue.number),
    source: 'github',
    url: issue.html_url,
    // The FIRST assignee, and `null` for none — see BacklogItem.assignee for
    // why one name rather than a joined list, and why this is not a claim.
    assignee: issue.assignees?.[0]?.login ?? null,
    untyped,
    // Spread rather than assigned, so an unmarked issue carries NO KEY at all
    // (task-47). `BacklogItem.runnerFix` is `true | absent` and never `false`
    // — see its own declaration for why — and `runnerFix: undefined` would
    // still put the key on the object, which `'runnerFix' in item` sees and
    // `JSON.stringify` does not. One of those two readings would be wrong
    // wherever the payload is compared as a whole, and the mapper is the one
    // writer of this field, so the absence is arranged here rather than
    // cleaned up later.
    ...(runnerFix ? { runnerFix: true as const } : {}),
    // The same spread, for the same reason (task-52). No `queued` field on
    // `MappedIssue` beside it: `runnerFix` rides there because `list`'s
    // bookkeeping reads it, and nothing reads `queued` but the card.
    ...(queued ? { queued: true as const } : {}),
    // The same spread (pr-mode spec, decision 9) — but unlike `queued`, gates read this one: the dispatch ladders, the orchestrator's queue and execute's
    // refusal. Still absent, never `false`, so `'inReview' in item` means what it says.
    ...(inReview ? { inReview: true as const } : {}),
    // Only ever beside `inReview`: the label held while no referencing PR is open. Absent, never `false`, by the same rule.
    ...(inReviewNoPr ? { inReviewNoPr: true as const } : {}),
    // Exactly when the flag above is (#995): it is that flag's sentence, and the Lift review it draws, that say where the work is.
    ...(inReviewNoPr ? { reviewWork: { host: executeHost(claims), onOrigin: executeOnOrigin } } : {}),
    // The same spread (backlog-tick). `planReview` has a second writer, `scan.util.ts`, for a files item's `plan-review: true` line, so the absence is
    // arranged in both places and `'planReview' in item` means the same on either source.
    ...(planReview ? { planReview: true as const } : {}),
    // The same spread again, with `scan.util.ts` as the second writer: an unscored item has no key, because "not scored" must never read as a zero.
    ...(points !== undefined ? { points } : {}),
    // #341 — the same spread, one writer (this one), and read by every gate that reads `planReview`, one rung before it. See `isUnvetted` for the rule.
    ...(isUnvetted(section, issue, claims, writers) ? { unvetted: true as const } : {}),
    // The same spread, one writer, read by every execute gate one rung before `unvetted`. An object rather than `true`: the board says why and since when.
    ...(hold !== null ? { hold } : {}),
    // The bare authorship fact `tick.mjs decide` reads to let a groom of OUR item skip the `plan-review` mark. Positive, by the same spread: the tool reads
    // an absent key as "not ours" and marks, so an older server or a missed mapping fails closed — an `outsider: true` flag would have failed open. Every
    // section, not only bugs and tasks like `unvetted`: a refactor's promote is judged by the REFACTOR's author, read before the promote, because the task
    // it creates is a new issue we author. And no pin changes it — `unvetted` asks "has a trusted groom vouched for this body", which a pin answers; this
    // asks "who filed it", which nothing after the filing can change.
    ...(trustedAssociation(issue.author_association, issue.user?.login, writers) ? { filedByUs: true as const } : {}),
    // #835 — the newest tick outcome a repo writer published on this issue (`tickOutcomesByIssue`, already trust-checked), spread-absent by the same rule.
    // Only what `tick.mjs decide` reads rides on the row; the reason stays in the comment, where a person reading why finds it.
    ...(tickOutcome !== null
      ? {
          tickOutcome: {
            outcome: tickOutcome.outcome,
            kind: tickOutcome.kind,
            ...(tickOutcome.hash === undefined ? {} : { hash: tickOutcome.hash }),
            at: tickOutcome.at,
            host: tickOutcome.host
          }
        }
      : {}),
    // #225 — the holding claim, off the same `held` reading `started` and `phase` use, spread-absent for the reason the two above give. Optional keys
    // inside it are spread too, so a claim with no `host` or `run` carries no such key. `dispatched` is not set here: the mapper knows claims, not which
    // sessions this server spawned — `GithubSource.list` adds it.
    ...(held !== null
      ? {
          holder: {
            session: held.record.session,
            ...(typeof held.record.host === 'string' && held.record.host.length > 0 ? { host: held.record.host } : {}),
            heartbeat: held.record.heartbeat,
            ...(held.record.run !== undefined ? { run: held.record.run.runId } : {})
          }
        }
      : {})
  };

  return { item, runnerFix, errors };
}

/** GitHub sends labels as objects; older payloads and some fixtures send bare
 *  strings. Both are accepted because neither is wrong, and a mapper that
 *  threw on the string form would fail a whole repo over a shape nobody
 *  controls. */
export function labelNames(issue: GithubIssue): string[] {
  const out: string[] = [];
  for (const label of issue.labels ?? []) {
    if (typeof label === 'string') out.push(label);
    else if (label !== null && typeof label.name === 'string') out.push(label.name);
  }
  return out;
}
