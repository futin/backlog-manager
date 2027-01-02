/*
 * Type-only, and deliberately so: `shared/agent.ts` imports a VALUE from this
 * file (`RUN_CLAIMED_STAGES`), so on paper the two now reference each other.
 * An `import type` is erased before any bundler, Nest build or runtime sees
 * it, so no cycle exists outside the type checker — and the alternative is
 * spelling the action union out by hand in the two request/response shapes
 * below, which is the exact duplication `deriveAction` living in one shared
 * module exists to rule out. Do not "break the cycle" by re-inlining the
 * union.
 */
import type { AgentAction } from './agent';
import type { JiraSessionState } from './jira-sessions';
import type { PrOrigin } from './pr-origin';

/** The registry file's shape — written only by skills/backlog/tools/backlog.mjs,
 *  read by the server. */
export interface RegistryProject {
  /** basename of the project's git root — display name on the board */
  name: string;
  /** absolute path of the project's git root */
  path: string;
  /** first registration, ISO string; never rewritten on later upserts */
  createdAt: string;
}

export interface Registry {
  projects: RegistryProject[];
}

/** The five store sections. Directory names, verbatim — these strings are the
 *  contract with backlog.mjs's SECTIONS map, not display labels.
 *
 *  `refactors` is a peer section, not a facet on ideas: ideas are NEW (a
 *  feature, an optimisation), refactors are EXISTING things that should be
 *  improved — not new, not broken, so neither an idea nor a bug. Its id prefix
 *  is `ref` (see SECTIONS in backlog.mjs for why the short form is
 *  load-bearing), and its lifecycle matches ideas exactly: open -> done,
 *  promotable to a task, rejectable to out-of-scope. */
export type Section = 'bugs' | 'ideas' | 'tasks' | 'refactors' | 'out-of-scope';

/** An item's status IS the directory it lives in (open/ vs done/), never a
 *  frontmatter field — backlog.mjs rejects a status: key outright. out-of-scope
 *  is flat and terminal. In progress is deliberately NOT a member here: it is a
 *  marker on an open item (see BacklogItem.started), not a fourth place a file
 *  can live — and neither is the board's `'started'` status-filter value
 *  (`StatusFilter` in BoardView.tsx). That string picks out a view over these
 *  same three members (open items where `isInProgress` holds); it does not
 *  name a fourth one. */
export type ItemStatus = 'open' | 'done' | 'terminal';

/**
 * Which adapter produced an item — the closed list of item sources THIS BUILD
 * ships, deliberately narrow: `'files'` and, since phase 2 of the
 * tracker-backed design registered the GitHub adapter
 * (docs/superpowers/specs/2026-09-17-tracker-backed-backlog-design.md §4.2 and
 * §5, task-43 then task-45), `'github'`.
 *
 * Closed and narrow because a kind named here without an adapter behind it
 * would be a lie the resolver could not keep: `resolveSource` answers
 * `unsupported` for a marker kind no registered adapter serves, and a type
 * that admitted a kind this build does not ship would let a caller write a
 * field the server could never produce. The union grows with each adapter,
 * never ahead of one — `'github'` arrived in the same commit that appended
 * `GithubSource` to `ITEM_SOURCES`, and the next kind (GitLab, Jira — spec
 * §10) waits for its own adapter the same way.
 */
export type SourceKind = 'files' | 'github';

export interface BacklogItem {
  id: string;
  title: string;
  /**
   * When the item was filed. Two shapes: a files item's is the `YYYY-MM-DD` from its frontmatter; a tracker item's is the issue's full `created_at`,
   * a second-precision UTC stamp (#237). '' when absent (still renderable).
   */
  created: string;
  /**
   * When the item was picked up (`backlog.mjs start`), '' when nobody has.
   * "Picked up" now spans two different callers, not one: `backlog-execute`
   * stamps it and holds it all the way to archive, while `backlog-groom`
   * stamps it too, holding it only for the length of one groom session and
   * clearing it again once a verdict lands. Either can stamp an idea —
   * deciding an idea's verdict (promote it, or reject it outright) is itself
   * the active work the marker exists to describe, so an idea is no longer
   * refused the way a done or out-of-scope item still is.
   *
   * Two shapes, both permanent. `start` writes a second-precision UTC timestamp
   * (`2026-08-28T14:03:07Z`); every file stamped before it did carries a bare
   * `YYYY-MM-DD`, and nothing rewrites an existing item's frontmatter, so both
   * are on disk forever. Readers accept both — the client ages a bare date in
   * days only, since UTC midnight is not the hour anyone started work.
   *
   * Surfaced verbatim, never interpreted here: an archived item keeps the moment
   * it was started as history, so "is this in progress" is `started !== ''` AND
   * `status === 'open'` — a question the client answers, since it is the only
   * side that renders it.
   */
  started: string;
  /**
   * Second-precision UTC timestamp (same shape as the newer `started`) of the
   * last `start` or `stop` on this item. Written by both, so it moves every
   * time work opens OR closes — unlike `started`, which is fixed at the
   * moment work opened and only clears on `stop`. '' when the item has never
   * been started or stopped. Surfaced verbatim, same as `started`: it is
   * history the client renders, not something this side interprets.
   */
  updated: string;
  /**
   * Committer date (`%cI`, so ISO 8601 with an offset — a third stamp shape
   * beside the bare date and the `Z` timestamp) of the last commit touching
   * this item's file. `''` for an untracked file, a project outside git, or an
   * unavailable git.
   *
   * Derived from git rather than the file, because `updated:` has one writer
   * and the file has several editors — a groom session that writes Cause/Fix
   * without `start --as groom` leaves it silent. Surfaced verbatim, same
   * contract as `created`/`updated`/`started`: the client owns the precedence
   * between the three (`lib/item-touched.ts`).
   */
  lastCommit: string;
  /**
   * Which clock is currently running: `'groom'` while a groom session holds
   * the item, `'execute'` while an execute session does. `stop` removes the
   * key entirely, so a stopped item legitimately has no `phase` — that state
   * is `''`, the same value an item that was never started has. There is no
   * way to tell "stopped" from "never started" from `phase` alone; that
   * distinction lives in `started`.
   *
   * Clamped, not validated: an unrecognised value on disk (a typo, a future
   * third phase this reader doesn't know about yet) becomes `''` rather than
   * throwing. A malformed `phase:` must not 500 the board or drop the item
   * from the index — `''` degrades to "in progress, phase unknown", the same
   * value an item that was never started carries, and it is up to the client
   * to render something sensible for that case (a generic in-progress bar
   * rather than a groom- or execute-specific one).
   */
  phase: '' | 'groom' | 'execute';
  /**
   * Whole seconds accumulated across every groom session on this item, kept
   * running by `start`/`stop`. `0` both when the key is absent (nobody has
   * groomed it yet) and when the value on disk isn't a plain non-negative
   * integer — the CLI never writes anything else, so a negative, fractional,
   * or non-numeric string only reaches here via a hand edit, and the read
   * side clamps it to `0` instead of surfacing NaN or throwing. A session
   * shorter than a second still bills, so `0` is also a legitimate accrued
   * value, not only the "absent" sentinel.
   */
  groomElapsed: number;
  /** Same accumulation and same clamping as `groomElapsed`, for time spent
   *  under `backlog-execute` instead of `backlog-groom`. */
  executeElapsed: number;
  /**
   * Tokens accumulated across every groom session on this item — the
   * token-shaped sibling of `groomElapsed`, kept running by the same
   * `start`/`stop` pair and clamped by the same reader (absent, negative,
   * fractional and non-numeric all read as `0`). Elapsed time says how long an
   * item took; this says roughly how much model work it took, and neither
   * implies the other.
   *
   * Two things a reader of this type must not re-decide, because both are
   * answers rather than oversights:
   *
   * 1. **Cache reads are excluded.** The number is
   *    `input + cache_creation + output`, never `cache_read_input_tokens`.
   *    Measured on one live session, fresh 89,210 against cache_read 804,246 —
   *    a raw total is ~90% re-read context floor, which scales with turn count
   *    and is nearly identical for a trivial item and a hard one. It would
   *    swamp the signal this number exists to carry.
   * 2. **Attribution is whole-session-within-the-window**, not per-item. The
   *    CLI bills every token the calling session spent between `start` and
   *    `stop`, so grooming an item and then chatting about something else in
   *    the same session counts both. Under `backlog-orchestrate` — the
   *    consumer that matters, and where the expensive items are — each item
   *    gets its own headless session and the window covers nothing else, so it
   *    is very nearly exact; for hand grooming in a shared terminal it is
   *    noisy by exactly as much as the unrelated work in the window.
   *
   * Treat it as a rough complexity signal: right for "which items were
   * expensive", wrong for anything claiming precision.
   */
  groomTokens: number;
  /** Same accumulation, same clamping and the same two caveats as
   *  `groomTokens`, for work done under `backlog-execute`. */
  executeTokens: number;
  /**
   * A refactor's flavour: `'chore'` (tidying that carries no risk anyone is
   * tracking) or `'debt'` (a shortcut taken deliberately, now due). `''` when
   * the key is absent, which is every non-refactor item and any refactor
   * nobody classified.
   *
   * Surfaced verbatim rather than clamped to the two known values, unlike
   * `phase` above — the difference is what each side does with the result.
   * `phase` drives a label the client has to choose between, so an
   * unrecognised value has to collapse to a known state. `kind` drives a
   * badge that is simply not rendered when the value isn't one it knows, so
   * passing the string through costs nothing and keeps the frontmatter
   * round-trip honest: an unknown `kind:` is preserved on disk by the CLI and
   * reported as-is here, so a third kind added later is one enum value in the
   * client rather than a change on this side.
   */
  kind: string;
  tags: string[];
  section: Section;
  status: ItemStatus;
  /** display name of the owning project (registry `name`) */
  project: string;
  /** registry `path` of the owning project — the stable key for filtering:
   *  two checkouts of one repo share a name but never a path */
  projectPath: string;
  /**
   * Derived, never stored. bugs: `## Cause` and `## Fix` both filled (not
   * "unknown"). tasks: `## Plan` non-empty (capture refuses a task without
   * one, so this is effectively always true). ideas / refactors /
   * out-of-scope: null — groomed is not a state they have. For a refactor as
   * for an idea, the state that matters is being PROMOTED, not being groomed;
   * `false` would claim a refactor is waiting on a groom it can never pass.
   */
  groomed: boolean | null;
  /** absolute path of the item's file — the key /api/items/body takes */
  path: string;
  /**
   * Which adapter produced this row — beside `path` because the two answer
   * one question together: where this row came from, and how to ask for its
   * body. `'files'` for a row off the store on disk, `'github'` for one the
   * tracker poller's cache produced (see `SourceKind`), and the two answer
   * `path` differently: a filesystem path against a URN.
   *
   * Required rather than optional, so the shape stays total: every fixture
   * literal in `test/` has to name its source and the compiler is the
   * checklist, the same reason `SectionCounts` spells out every section.
   *
   * `deriveAction` (`shared/agent.ts`) asks nothing about it, so dispatch is
   * offered on a tracker row too. The client components that do treat the two
   * kinds differently read it where they do (`git grep 'item.source'`).
   */
  source: SourceKind;
  /**
   * Where a person can open this item in the source's own UI — an issue's
   * `html_url` for a tracker row, `null` for a files row, which has no URL to
   * give (its `path` is a path on one machine's disk and means nothing on
   * another's). The client draws a link-out control exactly when this is set
   * (spec §5.5), which is why it is `null` rather than `''`: the question is
   * "is there somewhere to go", and an empty string is a value that has to be
   * checked for emptiness at every site instead of once at the type.
   *
   * Required, like `source` and for the same reason task-43 gave: the
   * compiler is the checklist for the fixture literals in `test/`.
   */
  url: string | null;
  /**
   * The login of the person the tracker says owns this item — the FIRST
   * assignee where a tracker allows several, because the board draws one name
   * and picking the first is an answer a reader can predict, while joining
   * them is a string nobody can scan at card width. `null` for a files item
   * (a file has no assignee) and for an unassigned issue; the two are
   * deliberately the same value, since neither has anyone to name.
   *
   * Not a claim. Phase 2 has no claim protocol at all — `started`/`phase` stay
   * `''` for a tracker row — so a surface that draws this must not draw it as
   * if someone were working the item (spec §5.5: the login renders only where
   * it does not imply a claim). Phase 3 is what gives the in-progress bar a
   * claim to stand on.
   */
  assignee: string | null;
  /**
   * A tracker issue carrying no `type:*` label: there is nothing on it saying
   * which section it belongs to, so the mapping puts it in `ideas` and sets
   * this, and the client draws a badge saying so (spec §5.3).
   *
   * **A rendered badge, and nothing derived reads it.** Not `deriveGroomed`,
   * not `isStale`, not `lastTouched`, not the orchestrator gate. An untyped
   * issue IS an idea to every predicate until someone labels it — that is the
   * whole point of choosing `ideas` as the fallback rather than inventing a
   * sixth section — and a predicate that branched on this would make the badge
   * a second, invisible status. `false` for every files item, which cannot be
   * untyped: its section is the directory it lives in.
   */
  untyped: boolean;
  /**
   * The `runner-fix` marker, for a TRACKER item only (task-47): the issue
   * carries the `runner-fix` label, which means what a files item's
   * `runner-fix: true` frontmatter line means — executing this item repairs
   * machinery the rest of the queue depends on, so the orchestrator's gate
   * hoists it to the front.
   *
   * **Optional, `true` or absent, and never `false`.** Absence is the negative,
   * for the same reason `ItemCreateRequest.runnerFix` is read with a strict
   * `=== true`: the mapper is the only writer, so every files item and every
   * unmarked issue carries no key at all and their payloads stay byte-identical
   * to what they were before this field existed. A `false` would put a new key
   * on every row in every fixture in `test/`, for a value that says nothing the
   * absence does not.
   *
   * Required nowhere and derived from nothing. The files half of the same fact
   * is read by `orchestrate.mjs`'s own `parseItemForGate` straight off the item
   * file, which never becomes a `BacklogItem` at all — so this field exists
   * because a tracker item has no file for the gate to read, not because the
   * gate wanted a field.
   */
  runnerFix?: true;
  /**
   * The `orchestrator:queued` label, for a TRACKER item only (task-52): a live
   * orchestrator run has this issue in its queue and has not picked it up yet.
   * The card reads it as a badge (live or stale, decided in
   * `client/src/lib/tracker.ts`); nothing else does. It is advisory — a plan,
   * not a claim — so no gate, queue builder or claim reads it, and a session
   * that claims a queued item by hand is doing nothing wrong.
   *
   * **Optional, `true` or absent, and never `false`,** for exactly the reason
   * `runnerFix` above gives: the mapper is the only writer, so every files
   * item and every unqueued issue carries no key at all, and `'queued' in item`
   * means what it says.
   */
  queued?: true;
  /**
   * The `in-review` label, for a TRACKER item only (execute pr-mode spec, decision 9): a PR for this item is open and the work lands when it merges, so
   * the issue stays open and unclaimed in the meantime. **Unlike `queued`, gates DO read it** — the board's two per-item dispatch ladders, the
   * orchestrator's queue and execute's refusal all skip such an item, because an open unclaimed issue otherwise looks ready to every machine. Absent despite
   * the label once the latest closed referencing PR merged into the default branch and none is open (#411, `TrackerPollerService.reviewLifted`) — the label outlives a
   * `Refs #<n>` merge, the review does not.
   *
   * **Optional, `true` or absent, and never `false`,** by the same rule as `queued` and `runnerFix`: the mapper is the only writer.
   */
  inReview?: true;
  /**
   * Set beside `inReview` when no PR that references this issue is OPEN (`TrackerPollerService.reviewPullOpen`): nothing referenced it, the latest one closed
   * unmerged, merged into a non-default base, or merged with its base not learned yet. The label then guards work no PR carries — unpushed on some machine,
   * or lost — so `inReviewBlock` says `IN_REVIEW_NO_PR_REASON` (and `reviewWork` below) instead of claiming a PR is open, and the item modal offers **Lift
   * review**. Never lifts by itself: in-place work unpushed on another machine leaves nothing here to see, and the label is the one guard that works across machines.
   *
   * **Optional, `true` or absent, and never `false`,** `inReview`'s rule; the mapper is the only writer, and never sets it without `inReview`.
   */
  inReviewNoPr?: true;
  /**
   * Where the work an `inReviewNoPr` label guards was last seen (#995) — what `inReviewBlock` ends its sentence with, so finished work nobody pushed does not
   * read the same as work that is lost. Present exactly when `inReviewNoPr` is, absent otherwise; the mapper is its only writer.
   *
   * `host` is the newest execute claim's machine as that claim spelled it (`newestExecuteClaim`), `null` when no execute claim recorded one. It is never
   * compared with this server's own name: the board is also read from other machines and from a phone, where "this machine" is ambiguous.
   *
   * `onOrigin` is whether `execute/<n>` is among origin's branches (`TrackerPollerService.executeOnOrigin`). **`null` means origin was not read, which is
   * never the same as `false`** — a failed read must not say a branch is missing. Origin is read for open issues only, so do not read this on a closed item;
   * `inReviewBlock` is null there.
   */
  reviewWork?: { host: string | null; onOrigin: boolean | null };
  /**
   * A plan written unattended (backlog-tick) that a human has not yet approved: a tracker issue carrying the `plan-review` label, or a files item whose
   * frontmatter has a `plan-review: true` line. Removing the label, or the line, is the approval. Gates will read it — the dispatch ladders, the queue
   * builders and execute's refusal skip such an item, with the reason `this plan awaits review` — but this field only reports it.
   *
   * **Optional, `true` or absent, and never `false`,** by the same rule as `inReview`, `queued` and `runnerFix`. **Unlike `inReview` it has TWO writers:**
   * `server/src/tracker/map-issue.ts` for a tracker item (from the label) and `server/src/items/scan.util.ts` for a files item (from the frontmatter line,
   * read by presence the way `runner-fix:` is). Each arranges the absence itself, by the same conditional spread, so `'planReview' in item` means what it says.
   */
  planReview?: true;
  /**
   * A TRACKER bug or task filed from outside the repository whose body no trusted groom has pinned (#341): the issue's author is untrusted — not `OWNER`,
   * and not a `MEMBER`/`COLLABORATOR` the poller has seen GitHub grant write access (#595) — and no claim on it carries a `pin` equal to the hash of the body
   * as it is now. On a public repo anybody can file an issue
   * and edit the body they filed, so `groomed` — derived from headings alone — would otherwise hand an outsider's `## Plan` to every execute gate. Every gate
   * that reads `planReview` reads this too, one rung before it (`unvettedBlock`), and a trusted groom's `body` write is the one thing that lifts it. So no
   * gate refuses a groom for it: the flag is set on an ungroomed item too, and only stops an execute.
   *
   * **Optional, `true` or absent, and never `false`,** by `planReview`'s rule, with ONE writer: `server/src/tracker/map-issue.ts`. A files item never carries
   * it — a file reaches `backlog/` only through a commit, and a commit is already the repository's own vetting.
   */
  unvetted?: true;
  /**
   * A TRACKER item an orchestrator run stopped for a person, and nobody has cleared since: what stopped it, when, and where the work was left. Derived on every
   * read from the claim comment the run already wrote (`server/src/tracker/hold.ts`), so it holds on every machine with no label to keep in step. Every
   * execute gate reads it — the dispatch ladders, the orchestrator's queue, a tick, and `backlog-execute`'s refusal — through `holdBlock` or a copy of its
   * sentence; a groom does not.
   *
   * **Optional, an object or absent, and never `false` or `null`,** by `unvetted`'s rule, with ONE writer: `server/src/tracker/map-issue.ts`. Only an open
   * issue carries it. It can stand beside a `holder`, when a session started by hand took the item after the stop, and never beside a run's.
   * A files item has no
   * claim to read, so it never carries it.
   */
  hold?: ItemHold;
  /**
   * An open TRACKER item whose claims this server cannot tell yet, so a missing `hold` or `holder` here means "not looked at" and not "none". Either the
   * repo's comments have not been read to the end since the server started — every open item of the repo then, for the seconds up to the first sync or for as
   * long as that read keeps failing — or this one issue has a claim comment by somebody whose permission is not known yet, which can outlast the read.
   * `commentsUnreadBlock` refuses an execute on it. The orchestrator waits one poll, then refuses to build a queue when every item carries it and gates only
   * the ones that do otherwise. A tick passes over the item, for an execute and for a groom.
   *
   * **Optional, `true` or absent, and never `false`,** by `unvetted`'s rule, with ONE writer: `GithubSource.markUnread`.
   */
  commentsUnread?: true;
  /**
   * A TRACKER item, in ANY section, whose issue author `trustedAssociation` trusts — `OWNER`, a `MEMBER`/`COLLABORATOR` with confirmed write access, or an
   * issue with no `author_association` at all (the shared "absent is trusted" rule). The bare authorship fact, distinct from `unvetted`: no pin changes it,
   * and it is set on ideas and refactors too, because a refactor's promote is judged by the REFACTOR's author (the promoted task is a new issue we author).
   *
   * Two readers. `tick.mjs decide` prints `planReview: false` on a groom verdict — and so lets the groom skip the `plan-review` mark — only when the picked
   * item carries this key. `backlog.mjs import`, resuming, believes a `bm:imported` footer only on an issue that carries it (#870). **Optional, `true` or
   * absent, and never `false`,** by `planReview`'s rule, with ONE writer:
   * `server/src/tracker/map-issue.ts`. Positive on purpose: an older server, a fixture or a missed mapping leaves the key absent, which reads "not ours" and
   * writes the mark — an `outsider: true` flag would have failed open. A files item never carries it; a files groom always marks.
   */
  filedByUs?: true;
  /**
   * The newest tick outcome a repo writer PUBLISHED on this TRACKER item's issue (#835) — a `TICK_OUTCOME_MARKER` comment `tick.mjs record … failed` posts,
   * or `decide` when it recovers a killed tick (#886),
   * and `tick.mjs forget` answers with a `forgotten` one. Tick records are per machine (`~/.backlog-manager/tick/`), while a tracker project's queue is shared
   * through the issue, so without this a failure one machine recorded was re-run by every other machine ticking the same project, on the same bytes.
   *
   * Its one reader is `tick.mjs decide`, which skips the item by the LOCAL record's rule (`isSkipped`: `failed`, the same kind or a groom, and `hash` equal to
   * the issue body's hash now) — so an edited body re-queues the item on every machine at once, and a `forgotten` record skips nothing. Spread-absent by
   * `planReview`'s rule, with ONE writer: `server/src/tracker/map-issue.ts`, from `tickOutcomesByIssue` (`server/src/tracker/tick-outcome.ts`). `reason` and
   * `v` stay in the comment: the row carries what a gate reads, and the person reading why opens the issue. A files item never carries it.
   */
  tickOutcome?: { outcome: TickOutcomeKind; kind: 'execute' | 'groom'; hash?: string; at: string; host: string };
  /**
   * The item's story points: how big its plan is next to the finished items of the same project. A tracker item reads it off its `points:<n>` label
   * (`map-issue.ts`), a files item off its `points:` frontmatter line (`scan.util.ts`), and both show a score wherever they find one, whatever the section.
   *
   * **A number or no key at all**, by `planReview`'s rule and each reader's own spread: absent is "not scored", drawn as `—` on the Orchestrate sheet and as
   * nothing on a card, and never read as `0`, because an item nobody has scored is not a small one. No dispatch or orchestrator gate reads it. Three limits a
   * person sets do: the Board's `Max points` filter, the Orchestrate sheet's points filter, and a tick's `maxPoints` (`TickConfig`), which leaves an item above
   * it, or one nobody has scored, unexecuted.
   *
   * No limit is built in, because a score is a guess made before the work: a gate nobody chose would turn a wrong guess into an item that never runs, or push a
   * groom to write the number that gets its item through, and the number would stop meaning anything.
   */
  points?: Points;
  /**
   * Who holds this TRACKER item's claim right now (#225) — the lowest-id unreleased claim (`heldClaim`, #348), which is the same claim `started` and `phase`
   * are read from. Absent for a files item, an unclaimed issue and a released claim, by the spread `runnerFix` uses, so `'holder' in item` means what it says.
   *
   * It carries the `heartbeat` rather than a liveness verdict because liveness is a function of the clock the READER holds: the client decides "live" against
   * `CLAIM_STALE_MS` at render time (`claimReading` in `client/src/lib/tracker.ts`, which `claimControl`, the card bar and the board rank all read — #227), the way it already ages `queued`. `dispatched` is `true` when this
   * server's own dispatch record names the holding session — the board started it, so the board can stop it — and absent otherwise. `run` is the holding
   * run's id, and a run-held claim offers no control at all.
   */
  holder?: ItemHolder;
  /**
   * The groom session that still means to come to this TRACKER item, on whichever machine it runs — read off that session's newest groom claim
   * (`ClaimRecord.next`), and set by `GithubSource` alone, on an open item whose next step is a groom. Spread-absent otherwise, like `holder`.
   *
   * A plan and never a claim: nobody holds the item, and a session that claims it anyway wins it. It is there to stop a second launch, not to exclude.
   * Whether it still counts is decided once, by the server's clock, so a reader only asks whether the field is there — unlike `holder`, which carries the
   * heartbeat for the reader to age.
   */
  queuedGroom?: QueuedGroom;
}

/**
 * Every value a score can have, ascending: the Fibonacci-like scale Jira story points use, whose gaps widen because a big item is guessed at more roughly than
 * a small one. The one home of the list for the server and the client; the skill tools hold a hand copy (a skill's `tools/` may import nothing from here),
 * pinned by `test/guards/item-reader-twin.test.ts`, and the tick's own by `test/guards/tick-breaker-twin.test.ts`.
 */
export const POINTS = [1, 2, 3, 5, 8, 13] as const;

export type Points = (typeof POINTS)[number];

/** Numbers only: `'5'` off a request body is a mistake worth hearing about, not a five. */
export function isPoints(value: unknown): value is Points {
  return (POINTS as readonly unknown[]).includes(value);
}

/** `BacklogItem.holder`'s shape. */
export interface ItemHolder {
  session: string;
  host?: string;
  heartbeat: string;
  run?: string;
  dispatched?: true;
}

/**
 * `BacklogItem.queuedGroom`'s shape. `host` is the claim's own `<user>@<host>`, absent when the claim has none; it is matched against the configured dashboards
 * for a machine name and never shown raw. `dispatched` is `true` when this server started that session, as on `ItemHolder`: this machine then knows more
 * exactly than the published list does whether the group is still running, so the launch checks and the card ignore the entry.
 */
export interface QueuedGroom {
  session: string;
  host?: string;
  dispatched?: true;
}

export interface ItemsIndex {
  items: BacklogItem[];
  /**
   * What the read could not make sense of, one message per cause, each
   * prefixed with the absolute path of the file that caused it — same
   * semantics as `backlog.mjs board` exiting 1 with a partial board.
   *
   * Three kinds of entry, all subject-prefixed and deliberately not
   * distinguished by shape: a malformed ITEM file skipped during a scan
   * (path-prefixed), a project whose `backlog/source.json` could not be
   * honoured (prefixed with the marker's path), which contributes this one
   * message and no items at all, and — since task-45 — a tracker issue this
   * build cannot map unambiguously, prefixed with its URN (`gh:owner/repo#31`)
   * rather than a path, because that is the handle that issue HAS. A reader
   * that needs to tell them apart has the prefix.
   */
  errors: string[];
}

/**
 * Body of `GET /api/items/uncommitted` (task-32) — which of a project's item files differ from the picked base (`main` unless chosen otherwise, #254), so the
 * Orchestrate sheet can flag the rows whose bytes on disk are not the bytes a run will act on. Answered by `uncommittedItemPaths`
 * (`server/src/items/uncommitted.util.ts`, whose header says why the question is deliberately the broad one) and read by the client's `fetchUncommitted`, which
 * shape-guards it (`isUncommittedItems`) because the answer feeds a render that asserts a fact about someone's repository.
 *
 * Not "the rows that run is going to skip": only the rows ABSENT from `main` are skipped, while a row present there and merely edited since is gated and
 * executed on `main`'s copy. The sheet's own note is the one place that states the fates, each only when a row has it (`absent` below says which).
 */
export interface UncommittedItems {
  /** Absolute item-file paths, built from the registry's own project path verbatim with the same construction `scanProject` uses, so they compare equal to
   *  `BacklogItem.path` without either side calling `realpath`. */
  paths: string[];
  /** The subset of `paths` whose path `main` does not hold at all, so a run refuses it with `not committed on main` and skips it (#235). Absolute, built
   *  with the same construction as `paths` from the same relative strings, so the two compare with `Set.has` byte for byte. Every other entry of `paths` is
   *  STALE — present at `main` with older bytes, which the run gates and executes — and is deliberately not named on the wire, so the two lists cannot
   *  disagree about it (Decision 3 in the util's header). */
  absent: string[];
  /** False whenever this read could not be made — no git, not a repo, the project is not the repo toplevel, no `main` ref, a timeout — and, since task-45,
   *  whenever it could not be ASKED: a tracker project has no item files, so `ItemsService.uncommitted` answers this shape without reaching the util at all.
   *  The client renders NOTHING on `known: false`: an absent answer must never read as "nothing is uncommitted", since this feeds a render that asserts a
   *  fact about someone's repo. */
  known: boolean;
}

export type SectionCounts = Record<Section, number>;

export interface ProjectSummary {
  name: string;
  path: string;
  createdAt: string;
  /** registered path no longer has a backlog/ directory (or is gone entirely).
   *  Reported rather than hidden: a disappeared backlog is information. */
  missing: boolean;
  /** open items per section (out-of-scope counts its terminal items) */
  counts: SectionCounts;
  /**
   * Which source owns this project's items, resolved per request from its
   * committed `backlog/source.json` (spec §3.2, task-43):
   *
   * - `null` exactly when `missing` is `true` — no store, so no source. Not a
   *   fifth string: "this project has no backlog at all" is already `missing`'s
   *   news, and a second spelling of it would be a second thing to keep true.
   * - `'unsupported'` when a marker IS present but cannot be honoured —
   *   malformed, no string `kind`, a kind no adapter in this build serves, or
   *   one its adapter refuses (a `github` marker with no valid `repo`).
   *   The reason travels in `ItemsIndex.errors`, prefixed with the marker's
   *   path like every other scan error; it never travels here, because a
   *   summary that carried it would be the second home of a message the index
   *   already owns.
   * - otherwise the kind of the adapter that produced this project's items.
   *
   * `unsupported` NEVER reads as `'files'`. A tracker project whose marker the
   * server cannot read would otherwise render whatever stale files a clone
   * still carries, as ghosts beside the real items on another machine's board
   * (spec §3.2).
   */
  source: SourceKind | 'unsupported' | null;
  /**
   * The four fields below are the tracker connection's live state (spec §5.4),
   * and all four are `null` for a files project, a project with no store and an
   * unsupported marker alike.
   *
   * `null` rather than optional, and decided once for all four: `source: null`
   * set that precedent in task-43 and the reason is the same — the shape stays
   * TOTAL, so every fixture literal in `test/` names every field and the
   * compiler is the checklist rather than a reviewer. An optional field is a
   * field a new call site can silently forget.
   *
   * `owner/name` of the connected repo, read off the project's marker.
   */
  repo: string | null;
  /**
   * When the poller last successfully read this repo, ISO, or `null` before
   * the first successful sync. The client renders its AGE — the tracker chip's
   * POLL countdown, the item modal's `polled 12 s ago` — which is what keeps the tracker cache honest: the items are at
   * most one poll interval old and the number says exactly how old.
   */
  polledAt: string | null;
  /**
   * Whether this app can currently read the connected repo, and if not, why —
   * `no-token` (nothing in `BM_GITHUB_TOKEN`), `forbidden` (the token cannot
   * see this repo), `not-found` (no such repo, or the token cannot see that it
   * exists — GitHub answers 404 for both and so does this), `rate-limited`,
   * or `error` for anything else. `null` for a non-tracker project, which has
   * no connection to have a state.
   *
   * A tracker project with no token is `access: 'no-token'` and **`missing:
   * false`** — `missing` keeps its one meaning, no `backlog/` directory at
   * all, and a connected project with an unreadable credential still has its
   * store (the marker) exactly where it belongs.
   */
  access: GithubAccess | null;
  /**
   * The human half of `access`: the rate limit's reset time, or the error
   * text. `null` when there is nothing to add — including when `access` is
   * `ok`.
   *
   * Note the asymmetry with `unsupported`, whose reason deliberately lives in
   * `ItemsIndex.errors` and NOT here. That reason is a per-read parse failure
   * of a file, which is what `errors` is for and where every other one of them
   * already travels; this is a LIVE CONNECTION STATE that moves on every tick
   * and belongs to the project rather than to any one read. Putting it here
   * therefore does not make `errors` a second home for anything, and putting
   * `unsupported`'s reason here would make this a second home for `errors`.
   */
  detail: string | null;
  /**
   * The connected repo's effective sync interval on this machine (#17) — the settings file's value after its defaults, so never absent for a `github`
   * project — and `null` for everything else, the same total-shape rule as the four fields above. Carried here, not only on the `/api/trackers` rows, because the
   * board's band line and the dispatch gate read this payload: an `off` repo reads `sync off` and its project refuses dispatch.
   */
  interval: SyncInterval | null;
}

/**
 * A connected GitHub repo's read state — `ProjectSummary.access` without its `null` (a project with no connection), which is also every PR repo view's
 * `access`. Named so a predicate over it (`githubDown`, `client/src/lib/service-status.ts`) takes the union itself: a member renamed or added here fails
 * typecheck at that predicate instead of quietly reading as "down".
 */
export type GithubAccess = 'ok' | 'no-token' | 'forbidden' | 'not-found' | 'rate-limited' | 'error';

/**
 * The refusal body of the four sweep routes — `POST /api/github/sweep`, `/api/jira/sweep`, `/api/gitlab/sweep` and `/api/jira/mentions/sweep`: a 409
 * `<Source> is not being polled` when nothing is armed, and a 429 `rate limited` inside a rate window, `retryAt` (ISO) its end — present on the 429 only.
 * `{ error }` like every other refusal this server answers (#778): the four used to answer `{ message }` while their own 400/404s said `error`, so the
 * client read both by hand; now `errorOf` (`client/src/lib/http.ts`) is the one reader.
 */
export interface SweepRefusal {
  error: string;
  retryAt?: string;
}

/** `POST /api/github/sweep`'s body: `repo` names the one repository to sweep, absent sweeps every connected one. The other three sweep routes take no fields. */
export interface GithubSweepRequest {
  repo?: string;
}

/** `POST /api/trackers/sync`'s body: one repo's sync interval on this machine (#17). */
export interface TrackerSyncRequest {
  repo: string;
  interval: SyncInterval;
}

/**
 * `GET /api/trackers` — everything the Sources card on Settings › General and
 * GitHub › Settings' Sync card draw (task-45, spec §5.6), and deliberately nothing else. There is no
 * connections file — a project is connected by committing `backlog/source.json`,
 * which is `backlog.mjs connect`'s job and nobody else's. The card's one write,
 * a repo's sync interval (#17), is `POST /api/trackers/sync`; its answer is a
 * `SourceSummary`, and this payload is re-read after it.
 *
 * **The token is not in this payload and never will be.** It is process-only
 * (spec §11): `hasToken` says whether one is configured and `login` says who
 * it authenticates as, which is what an operator needs in order to know
 * whether the right credential is loaded. `test/tracker/tracker-items.test.ts`'s
 * `never puts the token in a payload` asserts the value appears in no response
 * of any route this module serves — `/api/items`, `/api/projects` and
 * `/api/trackers` alike.
 */
export interface TrackersPayload {
  platforms: TrackerPlatform[];
  projects: TrackerProjectRow[];
}

/** One row per platform this build can talk to — `github` alone today, the
 *  same list `SourceKind` grows with. */
export interface TrackerPlatform {
  kind: SourceKind;
  /** Whether `BM_GITHUB_TOKEN` holds anything. Never the value. */
  hasToken: boolean;
  /** Who the token authenticates as, or `null` before the first poll — the
   *  login is read once per process inside a sweep that already holds the
   *  credential, never per card render. */
  login: string | null;
  /** The hourly rate limit as the last response reported it; every field is
   *  `null` until this process has made a request. */
  limit: number | null;
  remaining: number | null;
  /** Unix seconds, as GitHub sends it — the client formats it. */
  reset: number | null;
}

/** One row per registered project: where its items come from, and — for a
 *  files project whose `origin` is on GitHub — the exact command that would
 *  connect it. */
export interface TrackerProjectRow {
  name: string;
  path: string;
  source: SourceKind | 'unsupported' | null;
  repo: string | null;
  polledAt: string | null;
  access: ProjectSummary['access'];
  detail: string | null;
  /**
   * The copyable `backlog.mjs connect github <owner>/<name>` line, or `null`
   * when there is nothing to suggest — a project that is already connected, or
   * one whose `origin` is not on GitHub. The repo is read off `origin` per
   * request, the way `uncommitted` reads git per request, and joins no memo.
   */
  connect: string | null;
  /** The repo's effective sync interval on this machine, as `ProjectSummary.interval` carries it — `null` for every non-`github` row. */
  interval: SyncInterval | null;
  /**
   * Whether the poller's sweep now running still owes this repo a sync (`TrackerPollerService.syncing`) — always `false` for a non-`github` row. The
   * popover draws it as `syncing…`, and `useTrackers` re-reads at its floor while any row carries it, so a sweep's progress lands repo by repo.
   */
  syncing: boolean;
}

/**
 * The GitHub tracker poller's base tick: one sweep every fifteen seconds (spec §5.1). It lived in `server/src/tracker/poller.service.ts` until #657, and
 * the client restated it by hand as the number inside `TRACKER_CYCLE_MS` (`client/src/lib/tracker.ts`) — a module bundled into the browser cannot import a
 * file that imports Nest. Here, both sides read the one number: the poller (which re-exports it, so its importers are unchanged) and the client, which
 * DERIVES its cycle from it. The budget arithmetic in the spec — four repos at two requests per tick, 1,920 an hour before `304`s against a 5,000 limit
 * — is arithmetic over THIS number, so a second copy of it would make the spec wrong somewhere. `orchestrate.mjs` keeps a hand copy (`TRACKER_POLL_MS`,
 * with `TRACKER_POLL_WINDOW_MS` beside it) because a skill's tools import nothing from `shared/`.
 */
export const TRACKER_POLL_MS = 15_000;

/**
 * The Jira poller's base tick (`server/src/jira/poller.service.ts`, which re-exports it), the GitHub poller's length: every `SyncInterval` is a whole number of
 * these, so the tick is the resolution and no board needs its own timer. `JIRA_STATUS_FLOOR_MS` (`client/src/hooks/useJira.ts`) is derived from it (#657) —
 * nothing faster than the poller's own tick could show a new stamp.
 */
export const JIRA_POLL_MS = TRACKER_POLL_MS;

/**
 * How often the tracker poller syncs one repo, on THIS machine (#17). The one home of the enumeration: the server's validator, the poller's due-check and
 * GitHub › Settings' sync picker all read this record, and the picker's labels are its KEYS — there is no second list to drift. Declaration order is the picker's
 * order. Every value is a whole multiple of the poller's 15 s base tick (`TRACKER_POLL_MS`), so the tick is the resolution and no repo needs a timer of its
 * own; `off` has no milliseconds because it has no schedule — one cold-boot sync per process, then nothing.
 *
 * A fact about this machine's attention, not about the project, so it lives in the API host's database (the `trackerSync` collection) and never in the committed
 * `backlog/source.json`: two machines on one repo choose independently.
 */
export const SYNC_INTERVALS = {
  '15s': 15_000,
  '1m': 60_000,
  '5m': 300_000,
  off: null
} as const satisfies Record<string, number | null>;

export type SyncInterval = keyof typeof SYNC_INTERVALS;

/** Today's behaviour, and what every missing, malformed or unknown value in the settings file reads as. */
export const DEFAULT_SYNC_INTERVAL: SyncInterval = '15s';

/** Own-key check, so `toString` and `__proto__` — both "in" any object literal — are not tokens. */
export function isSyncInterval(value: unknown): value is SyncInterval {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SYNC_INTERVALS, value);
}

// ── Pull requests (GitHub › PRs) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Spec: docs/superpowers/specs/2026-10-29-source-sections-design.md, Goal 2 and "Left to the builder". One row per OPEN pull request of a registered GitHub
// repo, read by ONE GraphQL query per repo (`server/src/tracker/pulls.query.ts`, which holds the mapping from GitHub's enums to these words). The PR's GraphQL
// node id is deliberately absent: the auto-merge mutation needs it, the server reads it fresh for that one call, and it never leaves the server — a write names
// a PR as `<repo>#<number>`, which is also the write's serialisation key.

/** GitHub's three merge methods, in lower case. */
export type MergeMethod = 'squash' | 'merge' | 'rebase';

/** Every merge method, in the order a PR's default is picked from: the repo's first ALLOWED one in this order (spec, "Merge method"). */
export const MERGE_METHODS: readonly MergeMethod[] = ['squash', 'merge', 'rebase'];

/** One open pull request, as the PRs page draws it. Every enum is GitHub's, lower-cased or narrowed in `toRow`; nothing here is derived from two fields —
 *  `checkCounts` sums one connection's per-state tallies, which is a reading of one field, not a combination of two. */
export interface PullRequestRow {
  number: number;
  title: string;
  /** Where a person opens the PR on github.com. */
  url: string;
  /** The author's login, or `null` for a deleted account ("ghost") — GitHub answers `author: null` for one. */
  author: string | null;
  draft: boolean;
  /** The head branch's name (`headRefName`) — what the run-in-progress warning matches against `backlog/<id>` and `execute/<id>`. */
  head: string;
  /** The head commit's SHA. A merge and an update-branch both send it back, so a head that moved since the read is GitHub's 409/422, never a surprise. */
  headSha: string;
  base: string;
  /** The head lives in a fork. With `maintainerCanModify` false, GitHub refuses update-branch with a 422, so the page disables it with a reason. */
  crossRepository: boolean;
  maintainerCanModify: boolean;
  /** When the PR was opened (GitHub's `createdAt`, ISO 8601): the Cards' sort key, because `updatedAt` moves on every comment and push. */
  createdAt: string;
  updatedAt: string;
  /** `UNKNOWN` is GitHub still computing it — common for a few seconds after a push or an update-branch, so it is a state, not an error. */
  mergeable: 'mergeable' | 'conflicting' | 'unknown';
  /** `mergeStateStatus` lower-cased (`clean`, `behind`, `blocked`, `dirty`, `unstable`, `has_hooks`, `draft`, `unknown`) — kept as GitHub's open word list
   *  rather than narrowed, because GitHub has added values to it before and an unknown one should still render. */
  mergeState: string;
  /** `reviewDecision`; `null` when the repo requires no review. */
  review: 'approved' | 'changes-requested' | 'review-required' | null;
  /** The head commit's `statusCheckRollup.state`; `none` when the commit has no checks at all; `unknown` when the server could not read them. GitHub refuses
   *  that field to every fine-grained token on a private repo while delivering the rest of the PR, and the server then reads the Actions runs and commit
   *  statuses instead, which takes `Actions: Read-only` and `Commit statuses: Read-only` (`PrRepoView.checksDetail` carries the sentence). Not `none`: the
   *  commit may well have checks, so the page claims nothing either way. */
  checks: 'success' | 'failure' | 'pending' | 'none' | 'unknown';
  /** How many checks the head commit has, and how many of them fail or still run — GitHub's per-state tallies of check runs and status contexts summed
   *  (`checkCounts` in `pulls.query.ts`). `null` whenever `checks` is `none` or `unknown`, and when GitHub sent no tallies: the page then says the bare word.
   *  `checks` stays the verdict — a rollup can read `pending` while every tally is zero (a required check not created yet) — and the counts only size it. */
  checkCounts: { total: number; failing: number; running: number } | null;
  /** Armed auto-merge, or `null`. `enabledAt` is `''` in the one case GitHub's nullable `DateTime` comes back empty. */
  autoMerge: { method: MergeMethod; enabledAt: string } | null;
  /** GitHub's own `viewerCanUpdateBranch`: false when the head is already up to date with its base OR this token may not update it. */
  canUpdateBranch: boolean;
  /** The session stamp a skill wrote into the PR body, parsed (`parseOriginStamp`), or `null`. Only this goes on the wire: a PR body is public text, can be
   *  long, and is not the page's to draw.
   *  The tracker resolves no machine and builds no link: `AgentsModule` imports `TrackerModule`, so the tracker cannot inject `DashboardsService`, and the
   *  client joins the row with `GET /api/dashboards`. */
  origin: PrOrigin | null;
}

/**
 * One registered GitHub repo's slice of the PRs page, from the server's per-repo, on-demand PR cache (`server/src/tracker/pulls.service.ts`). One view per
 * DISTINCT repo: two checkouts of one repo are one view, because they are one list on GitHub and reading it twice would spend twice the budget.
 */
export interface PrRepoView {
  repo: string;
  /** When the rows below were last read successfully — the age the page renders. `null` before the first successful read. A failed read leaves it where
   *  it was, together with the rows, so the page keeps drawing the last answer beside the failure rather than an empty list. */
  polledAt: string | null;
  /** The last read's connection state, `ProjectSummary.access`'s vocabulary (`no-token` never appears here: no token is `token: false` on the payload). */
  access: GithubAccess;
  /** The human half of `access` — the error text, or the sleep a rate limit put the repo under, naming when it ends. */
  detail: string | null;
  /** `sync is off for <repo> — …` when the repo's sync is `off` (the poller's `syncOffBlock`, verbatim), else `null`. A field, never a filter: the rows
   *  are still read and drawn, and the page disables the writes with this as the reason. */
  syncOff: string | null;
  /** The merge methods the repo allows, in `MERGE_METHODS` order — the first is the page's default. Empty until the first successful read. */
  methods: MergeMethod[];
  /** The repo's own auto-merge setting; the page disables auto-merge where it is off. `false` until the first successful read. */
  autoMergeAllowed: boolean;
  /** Open PRs, newest update first, at most 100 (one GraphQL page). */
  prs: PullRequestRow[];
  /** How many open PRs the repo has in all. */
  total: number;
  /** `total > prs.length` — the page says how many it left out rather than paginating. */
  truncated: boolean;
  /** GitHub's sentence for the check runs and commit statuses this token may not read, from the last successful list read, else `null`. Set, every row's
   *  `checks` is `unknown` and the repo is still `access: 'ok'` — the PRs page keeps drawing it — and GitHub › Settings' Access card names the repo under
   *  `Checks not readable`, beside the two permissions that fix it. A field and never an `access` state, because the token reads the PRs fine. */
  checksDetail: string | null;
}


/** `GET /api/prs`'s answer. `token: false` means `BM_GITHUB_TOKEN` is unset, and then `repos` is empty and no request was made. */
export interface PullRequestsPayload {
  token: boolean;
  repos: PrRepoView[];
}

// ── PR conflict resolve ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Spec: docs/superpowers/specs/2026-11-17-pr-conflict-resolve-design.md. The board's Resolve conflicts action starts a headless `pr-resolve` session; the
// server keeps the in-memory live map (`agents/pr-resolve.service.ts`) and reads the skill's outcome files, and the client joins the two to the PR list.

/** `POST /api/agents/dispatch-pr-resolve`'s body — nothing else is read: the trigger is derived server-side from the PR read and the lock file. */
export interface PrResolveRequest {
  repo: string;
  number: number;
}

/** The skill's outcome file (`~/.backlog-manager/pr-resolve/<owner>__<repo>__<N>.json`) without its `at`. `sessionId` is `null` when the skill's session had no id. */
export interface PrResolveOutcome {
  outcome: 'pushed' | 'stopped' | 'up-to-date';
  reason: string;
  /** The PR head the resolve started from. */
  fromSha: string;
  /** The head after it: the pushed merge commit for `pushed`, `fromSha` for the other two. */
  headSha: string;
  sessionId: string | null;
}

/** One PR's resolve state: a live session (`sessionId` is `null` while the spawn is still answering) and/or the last outcome on disk. */
export interface PrResolveState {
  repo: string;
  number: number;
  live: { sessionId: string | null } | null;
  outcome: PrResolveOutcome | null;
}

/** `GET /api/agents/pr-resolve`'s answer: every PR with a live entry or an outcome file. */
export interface PrResolvePayload {
  resolves: PrResolveState[];
}

// ── Resolve parked items ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Resolve parked starts one `backlog-resolve` session on an ended run's parked items; the server keeps the in-memory reservation
// (`agents/resolve-parked.service.ts`) and reads the session's progress file and lock, and says of every parked item whether it still needs work.

/** Where a resolve session is with one item, as it writes it. `checking`, `asks` and `working` are the ones only a live session can be in. */
export type ResolveParkedState = 'checking' | 'asks' | 'working' | 'pr-open' | 'closed' | 'held' | 'left';

/** `POST /api/agents/dispatch-resolve-parked`'s body — nothing else is read: the trigger is composed server-side, and the items are the session's to find. */
export interface ResolveParkedRequest {
  project: string;
  runId: string;
}

/** One parked item, under the newest run that parked it. */
export interface ResolveParkedItem {
  /** The bare issue number. */
  id: string;
  title: string;
  /** Why it was parked, from the newest run that recorded a branch for it. */
  reason: string | null;
  /** What a session would do with it first. A guess made from the run file alone; the session decides after its own check. */
  hint: string;
  /** From the tracker's cache; `unknown` until this process has synced the repo once. */
  issue: 'open' | 'closed' | 'unknown';
  pr: { number: number; url: string } | null;
  /** Whether it still needs work: its issue is not closed and no pull request is open for it. */
  counts: boolean;
  /** The session's word for it; `stopped` when its session is gone and left it unfinished; `null` when no session touched it, or what one said is over. */
  state: ResolveParkedState | 'stopped' | null;
  note: string | null;
  loop: number | null;
  loops: number | null;
}

/** One ended run with parked items. A run is still listed when none of its items counts any more. */
export interface ResolveParkedRun {
  project: string;
  runId: string;
  /** The session working on this run's items; `sessionId` is `null` while the spawn is still answering, or when it never said. */
  live: { sessionId: string | null } | null;
  /** How many questions the live session asked in its one round. */
  questions: number;
  items: ResolveParkedItem[];
}

/** `GET /api/agents/resolve-parked`'s answer: this machine's ended runs of GitHub-backed projects that have a parked item no later run took over. */
export interface ResolveParkedPayload {
  runs: ResolveParkedRun[];
}

// ── GitLab connection (Jira › delivery) ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Spec: docs/superpowers/specs/2026-11-12-gitlab-connection-design.md §5–§6. Read-only, in memory, keyed by GitLab project; `server/src/gitlab/poller.service.ts`
// is the one writer of everything below.

/**
 * The GitLab sweep's cadence when the stored `gitlab-sync` setting says nothing usable (#527) — every missing, malformed or unknown value in
 * that file reads as this. One of `SYNC_INTERVALS`, so the old two-minute constant could not be kept: `1m` matches Jira's default and halves the review
 * latency that prompted #522, and a sweep is a few dozen GETs, which GitLab's 429 window (it still overrides any interval) bounds either way. The sweep is a
 * `setTimeout` chain, never a `setInterval`, plus an immediate sweep when the poller arms.
 */
export const DEFAULT_GITLAB_INTERVAL: SyncInterval = '1m';
/** How long the sweep route waits on the sweep it joined or started before answering anyway; the `JIRA_SAVE_SWEEP_WAIT_MS` precedent. */
export const GITLAB_SWEEP_WAIT_MS = 20_000;
/**
 * How long `POST /api/github/sweep` waits on the sweep it joined or started before answering anyway (#643) — the GitLab and Jira bound. A GitHub sweep walks
 * every connected repo, each request under the client's own deadline, so without it a stalled GitHub held one press for repos × deadline.
 */
export const GITHUB_SWEEP_WAIT_MS = 20_000;
/** The 429 window when GitLab sends no `Retry-After`. */
export const GITLAB_RATE_LIMIT_DEFAULT_MS = 60_000;
/** Page requests one project may spend per sweep, across all three states; past it the project is `capped` and says `first N shown`. */
export const GITLAB_PAGES_PER_PROJECT = 5;
/** Merged and closed MRs are read when updated within this many days; an older finished MR reads as no MR (spec §6.3, §7's `in the last 30 days`). */
export const GITLAB_FINISHED_DAYS = 30;
/** How long an unanswered or `unreachable` identity read waits before it is asked again — the tracker's `IDENTITY_RETRY_MS`, for the same reason. */
export const GITLAB_IDENTITY_RETRY_MS = 60_000;

/** A CodeRabbit finding's severity, parsed from its thread's first note; a thread whose severity did not parse counts under `other` (spec 4.2). */
export type ReviewSeverity = 'critical' | 'major' | 'minor' | 'trivial';

/**
 * The facts of one MR's CodeRabbit review (spec 4.2), and never a state: the state is `reviewState(review, now)` in `shared/review.ts`, derived against the
 * clock because a stuck review must stop reading `reviewing` on its own. `worst` is the worst severity among the unresolved threads (`null` for none or none
 * parsed); `triggeredAt`/`landedAt` are the latest trigger and landing; `commitsSince` sums the N of `added N commit(s)` notes after `landedAt`; `capped` says the
 * discussions ran past the page budget; `readAt` is the last successful read and `failed` says the latest attempt failed, so these are the last good facts.
 */
export interface GitlabReview {
  open: number;
  resolved: number;
  worst: ReviewSeverity | null;
  bySeverity: Record<ReviewSeverity | 'other', number>;
  triggeredAt: string | null;
  landedAt: string | null;
  commitsSince: number;
  capped: boolean;
  readAt: string;
  failed: boolean;
}

/**
 * One merge request, as the board draws it. `project` is the GitLab namespace path it lives in. `pipeline` is the head pipeline folded to five, read only
 * for an OPEN MR — a merged or closed one carries `null` (not read), never `none` (read, and there is no pipeline). `keys` are the Jira keys its source
 * branch and title carry, over the keys the Jira settings map its project to; never empty, because an MR that names no ticket is not kept. `headSha` is the MR's
 * head commit (GitLab's `sha` on the MR list), `null` when GitLab omits it: a push moves it, a comment, a label or an approval does not — unlike `updatedAt`,
 * which moves on all of them — so it is what a pipeline Ignore is keyed on (#588).
 */
export interface GitlabMr {
  project: string;
  iid: number;
  title: string;
  webUrl: string;
  state: 'opened' | 'merged' | 'closed';
  draft: boolean;
  sourceBranch: string;
  targetBranch: string;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  headSha: string | null;
  pipeline: GitlabPipeline | null;
  keys: string[];
  /** The CodeRabbit review's facts; `null` is NOT READ (merged, closed, not read yet, never read successfully) and never means "no review" (spec 4.2). A merged
   *  or closed MR is not read because it is not worth the three requests. */
  review: GitlabReview | null;
  /**
   * How many files the MR changes, from the detail read's `changes_count` (spec 2026-11-30 §1). `capped` is GitLab's `"1000+"`: the count is a floor. `null`
   * is NOT READ (merged, closed, never read successfully, or GitLab sent nothing usable) and never means "no files" — that is `{ files: 0 }`.
   */
  changes: { files: number; capped: boolean } | null;
}

/**
 * One mapped GitLab project as a Jira project key sees it. `polledAt` moves only on a successful read of its MR lists (`null` until one), `failed` is the
 * last sweep's verdict on it, and `capped` says its MRs stopped at the page budget — so a ticket with no MR in a capped project is unknown, not none.
 */
export interface GitlabProjectView {
  path: string;
  repo: string;
  polledAt: string | null;
  capped: boolean;
  failed: boolean;
  /** The local repos this project maps to — the review candidates the launch sheet offers (spec 5.2). */
  repos: string[];
}

/** A per-repository line under a `connected` Sources row (spec §5.2). Paths and basenames only — never a remote URL, which can carry a PAT. */
export type GitlabRepoProblem =
  | { kind: 'cannot-read'; path: string; status: 403 | 404 }
  | { kind: 'origin'; repo: string }
  | { kind: 'capped'; path: string; shown: number };

/** The connection state (spec §5.2). `rate-limited` is not one of them: it is `connected` with `retryAt` set. */
export type GitlabState = 'unconfigured' | 'checking' | 'rejected' | 'unreachable' | 'idle' | 'connected';

/**
 * The Sources row's facts, answered from memory and env with no outbound call. `site` is the configured hostname (`null` unconfigured), `user` the identity
 * read's answer, never the token. `httpStatus`/`reason` explain a `rejected` or `unreachable` state. `mappedRepos` counts distinct GitLab projects on the
 * site; `foundHosts` the other hosts mapped repos' remotes named; `retryAt` the 429 window's end as ISO while it is still ahead; `interval` the sweep
 * cadence this machine is set to.
 */
export interface GitlabStatus {
  state: GitlabState;
  site: string | null;
  malformedSite: boolean;
  user: { username: string; name: string } | null;
  httpStatus: number | null;
  /** Why the state is what it is. In `unconfigured` it is the setup sentence `gitlabEnv`'s `detail` names (`server/src/gitlab/env.util.ts`), which the
   *  Sources row prints verbatim — the client keeps no copy, so a variable renamed in `GITLAB_ENV` reaches the row with no client change (#778). */
  reason: string | null;
  armed: boolean;
  retryAt: string | null;
  mappedRepos: number;
  foundHosts: string[];
  problems: GitlabRepoProblem[];
  /** The EFFECTIVE sweep interval on this machine — the stored value, else `DEFAULT_GITLAB_INTERVAL` — present in every state, `unconfigured`
   *  included, because it is a fact about this machine that takes effect whenever GitLab is configured. */
  interval: SyncInterval;
}

/** `GET /api/gitlab`. `jiraProjects` is keyed by Jira project key — each the views of the GitLab projects that key maps on the site. */
export interface GitlabPayload {
  status: GitlabStatus;
  jiraProjects: Record<string, GitlabProjectView[]>;
  mrs: GitlabMr[];
}

/** `POST /api/gitlab/sync`'s body: this machine's GitLab sweep interval (#527). */
export interface GitlabSyncRequest {
  interval: SyncInterval;
}

/** `POST /api/prs/refresh`'s body: `repo` forces that one repository's read, absent forces every repo the list reads. */
export interface PrRefreshRequest {
  repo?: string;
}

/** `POST /api/prs/merge`. `headSha` is the head the page read (40 lowercase hex); GitHub refuses the merge with a 409 if the head has moved since. */
export interface PrMergeRequest {
  repo: string;
  number: number;
  method: MergeMethod;
  headSha: string;
}

/** `POST /api/prs/auto-merge`. `method` is required to arm (`enable: true`) and ignored to disarm. */
export interface PrAutoMergeRequest {
  repo: string;
  number: number;
  enable: boolean;
  method?: MergeMethod;
}

/** `POST /api/prs/update-branch` — GitHub's update-branch (base merged into head), never a rebase. `headSha` is sent as `expected_head_sha`. */
export interface PrUpdateBranchRequest {
  repo: string;
  number: number;
  headSha: string;
}

/** What a PR write did. `already-merged` is a merge that GitHub refused because the PR was merged already — by a second click serialised behind the first,
 *  or by somebody on github.com — which the re-read proves; `noop` is a disarm of a PR with no auto-merge armed, which makes no mutation at all. */
export type PrWriteOutcome = 'merged' | 'already-merged' | 'auto-merge-enabled' | 'auto-merge-disabled' | 'noop' | 'update-requested';

/**
 * How long after an accepted update-branch (`update-requested`) the PR's row says `updating…`, and when the page re-reads once. ONE number for two
 * processes: the client's mark (`UPDATING_MS`, `client/src/lib/prs.ts`) times its re-read by it, and the server makes that repo's PR-cache entry due again
 * at the same moment although its 60 s TTL has not run out — two literals would let the re-read land inside the TTL and be served the head the update
 * has since moved, with the row's actions enabled on it.
 */
export const PR_UPDATING_MS = 30_000;

/**
 * The answer of the three PR writes (`200`, or `202` for update-branch). The write landed — that is what the status says. `pr` is the PR as the write's own
 * single-PR re-read found it, or `null` when the PR is no longer open (merged, closed) or the re-read failed; `reread` says which. A failed re-read is never
 * an error, for the same reason as `JiraIssueWriteResult`'s: the write cannot be un-happened, and an error would invite a retry of one that already stood.
 */
export interface PrWriteResult {
  ok: true;
  outcome: PrWriteOutcome;
  pr: PullRequestRow | null;
  reread: boolean;
}

// ── Jira ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Spec §4 (docs/superpowers/specs/2026-10-15-jira-integration-design.md). Phase 1 typed two fields at their empty value so phase 5 could widen them without a
// rename: `JiraIssueDetail.session` is now `JiraLiveSession | null` and `JiraStatusPayload.live` a key → `JiraLiveSession` map, both filled by the controller from
// `JiraLiveService` (the poller never sees the map). `JiraAction` arrived with phase 5's prompt composer (below, after `JiraSkill`); `JiraDispatchRequest` and its
// result, the dispatch route's body and answer, sit after `AgentDispatchResult`, which the result extends.
// `JiraStatusPayload.tokenKind` is not in §4's list: it is the one extra boot probe's answer (§3, P14) and the Connection card needs it; §4 is amended to
// match.

/** Jira's status category key. Jira's fourth key, `undefined` ("No Category"), is mapped to `new` by the server (P5), so the client never sees it. */
export type JiraStatusCategory = 'new' | 'indeterminate' | 'done';

/**
 * What the last sweep (or the last route that met a 401 or a 429) concluded about the site, as one word. `unconfigured` is the three env vars missing;
 * `unsupported` is a site that is not Jira Cloud (P13). Every other value names the HTTP outcome the user can act on.
 */
export type JiraAccess = 'ok' | 'unconfigured' | 'unsupported' | 'unauthorized' | 'forbidden' | 'rate-limited' | 'unreachable';

/**
 * Which kind of API token the credentials are: `classic` answers on `https://<site>/rest/api/3/…` too, `scoped` only on the `api.atlassian.com` gateway (P14).
 * Decided once per process by a single `GET /myself` against the site itself.
 */
export type JiraTokenKind = 'classic' | 'scoped';

/**
 * A wire type with every key kept and every value made `unknown` and optional — what a client read of an UNTRUSTED body holds before its runtime guard has
 * proved anything (#375), and what a server route reads a REQUEST body as before validating it (#778: the Jira and mentions writes). Typing that read as `Unchecked<TheSharedType>` rather than a re-spelled `{ issues?: unknown; … }` couples the guard to the shared
 * declaration: rename a field there and the guard's `body.<old name>` stops typechecking, where a hand-spelled inline type would keep compiling and quietly
 * read `undefined` at runtime. A union is flattened, not distributed — the keys of every arm, each `unknown` — because a guard probes the body before it knows
 * which arm it holds, and a distributed union would refuse every key that is not on all the arms.
 */
export type Unchecked<T> = { [K in T extends unknown ? keyof T : never]?: unknown };

/** A Jira project as every surface of ours names one: its key and its display name (a project the board has only a key for carries the key as its name). */
export interface JiraProjectRef {
  key: string;
  name: string;
}

export type JiraIssueType = { name: string; level: number; subtask: boolean };
export type JiraIssueStatus = { name: string; category: JiraStatusCategory };

/** One issue as the board draws it. Filled by exactly the sweep's field list (§4), so a board render costs no per-issue call. */
export interface JiraIssue {
  key: string;
  id: string;
  /** `https://<site>/browse/<key>` — the one place the site rather than the gateway is a link target. */
  url: string;
  summary: string;
  project: JiraProjectRef;
  /** `level` is Jira's hierarchy level (-1 subtask, 0 standard, 1 epic, …); `subtask` is the flag Jira carries beside it. */
  type: JiraIssueType;
  status: JiraIssueStatus;
  priority: string | null;
  assignee: { accountId: string; name: string } | null;
  /** The reporter's display name only — nothing acts on a reporter, so no accountId is carried. */
  reporter: string | null;
  /**
   * The parent's type and status as Jira sends them nested in the child's `parent.fields`; `null` when Jira left one out. The priority is not carried — D3 asks
   * for type and status only.
   */
  parent: { key: string; summary: string; type: JiraIssueType | null; status: JiraIssueStatus | null } | null;
  /** A count, not the issues: the detail route fetches the children itself. */
  subtasks: number;
  labels: string[];
  /** The active sprint's name from the discovered sprint field, or `null`. */
  sprint: string | null;
  /** ISO instants, as Jira sends them. */
  created: string;
  updated: string;
  resolved: string | null;
}

/** A parent as an issue carries it: key, summary and, when Jira sent them, its type and status. */
export type JiraParentRef = NonNullable<JiraIssue['parent']>;

/** A saved JQL a board shows alongside its roots. A person's JQL, passed to Jira verbatim. */
export interface JiraQuery {
  id: string;
  label: string;
  jql: string;
}

/** One board: the issues it follows by root key (with their descendants) plus its saved queries. `interval` is the existing `SyncInterval`. */
export interface JiraBoard {
  id: string;
  name: string;
  roots: string[];
  queries: JiraQuery[];
  interval: SyncInterval;
}

/** Which menu a skill belongs to: a `run` skill starts from a ticket's Run ▾, a `review` skill runs against one open MR from its Review ▾. A field on one list
 *  and not a second list: one id space, one order the card slices per group, and a group change keeps the skill's id and position. The cost is that one id can
 *  be offered in the wrong menu, which is why every surface that starts a skill filters by group. */
export type JiraSkillGroup = 'run' | 'review';

/** A prompt template the Start sheet offers beside `execute` and `context`. `prompt` is the template itself, not a rendered prompt. */
export interface JiraSkill {
  id: string;
  name: string;
  prompt: string;
  group: JiraSkillGroup;
  /**
   * The Run sheet's preselected model and effort for this skill: a bare alias from `MODELS` / `EFFORTS` (`shared/agent.ts`). Absent means "Settings default".
   * A stored value outside the lists reads as absent, so an alias that later leaves `MODELS` never makes a skill vanish.
   */
  model?: string;
  effort?: string;
}

/**
 * What `POST /api/jira/boards` validated (`parseBoardWrite`, `server/src/jira/config.util.ts`): `id` is `null` for a create and whatever string the client
 * sent for an update; a query's `id` likewise. The board sheet types its save body against it, so the client cannot send a shape the server refuses.
 */
export interface JiraBoardWrite {
  id: string | null;
  name: string;
  roots: string[];
  queries: { id: string | null; label: string; jql: string }[];
  interval: SyncInterval;
}

/**
 * What `POST /api/jira/skills` validated (`parseSkillWrite`, `server/src/jira/config.util.ts`): `id` is absent for a create and whatever string the client
 * sent for an update. The Skills card types its add and save bodies against it.
 */
export interface JiraSkillWrite {
  id?: string;
  name: string;
  prompt: string;
  /** Absent on the wire: a create stores `run`, an update keeps whatever is stored. */
  group?: JiraSkillGroup;
  /** Absent (or `null` / `''` on the wire) clears the stored value: the editor always sends the full skill, so an update that omits them unsets them. */
  model?: string;
  effort?: string;
}

/**
 * A stored skill's length limits, one declaration each (#824). `parseSkillWrite` enforces them on the TRIMMED text and answers a 400 naming the number; the
 * Skills card reads the same two, so `Add` and `Save` are held before that 400 rather than after it. No reader enforces either: a longer stored value survives.
 */
export const JIRA_SKILL_NAME_MAX_CHARS = 60;
export const JIRA_SKILL_PROMPT_MAX_CHARS = 2000;

/**
 * The body of the three Jira routes that name one stored entry and say nothing else about it: `POST /api/jira/boards/delete`, `/boards/sweep` (a board's id) and
 * `/skills/delete` (a skill's). An `id` that is not a non-empty string is a 400; one the store does not hold is the route's 404.
 */
export interface JiraIdRequest {
  id: string;
}

/**
 * The built-ins that carry a model/effort pair (`reply` is a read-only draft and has none): a subset of `JIRA_BUILTINS`, held as a tuple so a reader asks
 * `isJiraBuiltinModelKey` rather than spelling the three words as a `!==` chain — the negated copy `test/jira/jira-builtins.test.ts` refuses since #811.
 */
export const JIRA_BUILTIN_MODEL_KEYS = ['execute', 'context', 'review'] as const satisfies readonly JiraBuiltin[];
export type JiraBuiltinModelKey = (typeof JIRA_BUILTIN_MODEL_KEYS)[number];

/** Whether `raw` is one of `JIRA_BUILTIN_MODEL_KEYS`. */
export function isJiraBuiltinModelKey(raw: unknown): raw is JiraBuiltinModelKey {
  return typeof raw === 'string' && (JIRA_BUILTIN_MODEL_KEYS as readonly string[]).includes(raw);
}

/** A stored model and effort, each the bare alias and each absent meaning "Settings default". */
export interface JiraModelEffort {
  model?: string;
  effort?: string;
}

/**
 * What `POST /api/jira/builtin-models` validated (`parseBuiltinModelsWrite`) and answers: only the keys that are set — a pair with neither is the delete,
 * answered as the bare `{ builtin }`. On the wire `null` (or `''`, or absent) means unset.
 */
export interface JiraBuiltinModelsWrite extends JiraModelEffort {
  builtin: JiraBuiltinModelKey;
}

/**
 * `POST /api/jira/builtin-models`'s body, a type of its own beside the validated answer above, as `JiraRepoDefaultsWrite` is beside its result: the Skills
 * card always sends both halves of the pair, `null` for "Settings default", which the answer spells as an absent key.
 */
export interface JiraBuiltinModelsRequest {
  builtin: JiraBuiltinModelKey;
  model: string | null;
  effort: string | null;
}

/** `POST /api/jira/issue/assign`'s body. The account is always the server's own `me` — a body carrying another is ignored. */
export interface JiraIssueAssignRequest {
  key: string;
}

/** `POST /api/jira/issue/transition`'s body: `transitionId` is the id Jira's fresh transitions list gave, a string of at most 64 characters. */
export interface JiraIssueTransitionRequest {
  key: string;
  transitionId: string;
}

/** `POST /api/jira/repos`'s body, and its answer with the paths as stored (normalised, deduplicated); `paths: []` removes the project's key. */
export interface JiraReposWrite {
  project: string;
  paths: string[];
}

/** `POST /api/jira/skills/order`'s body: every stored skill id, each once, in the new order. */
export interface JiraSkillOrderWrite {
  ids: string[];
}

/**
 * The one open MR a review skill runs against, as the launch sheet sends it and the server composes from it (spec §3, §6): the five values a `{mr.*}`
 * placeholder fills from. Dispatch re-checks `url`, `source` and `target` against the GitLab cache and composes from the cache's copy.
 */
export interface ReviewSkillMr {
  project: string;
  iid: number;
  url: string;
  source: string;
  target: string;
}

/**
 * What Run ▾ starts: one of the three built-ins (`review` is never a menu row), or one of this machine's skills by id. Spec §4. A SHAPE, not a lookup — whether the skill exists is the
 * server's question (`GET /api/jira/prompt` and `dispatch-jira` each answer 400 `unknown skill <id>` for an id the Jira settings lack).
 */
export type JiraAction = JiraBuiltin | { skill: string };

/**
 * The built-in Jira actions, the ONE list of them (#657). Until then the four words were spelt out at four sites — both parsers here, the List's run filter
 * label (`runOptionLabel`, `client/src/lib/jira-list.ts`) and the Sessions label (`client/src/lib/jira-sessions.ts`) — and `reply` arriving later had to find
 * every one. `JiraBuiltin`, `JiraAction` and `JIRA_BUILTIN_LABELS`'s key set all derive from this tuple, so a fifth built-in is one edit here plus the label
 * the Record then demands; `test/jira/jira-builtins.test.ts` pins that no hand-written chain of the words comes back.
 */
export const JIRA_BUILTINS = ['execute', 'context', 'review', 'reply'] as const;
export type JiraBuiltin = (typeof JIRA_BUILTINS)[number];

/** Whether `raw` is one of `JIRA_BUILTINS` — the guard every reader of a built-in name uses, never a chain of `===` (or its negation, a chain of `!==`). */
export function isJiraBuiltin(raw: unknown): raw is JiraBuiltin {
  return typeof raw === 'string' && (JIRA_BUILTINS as readonly string[]).includes(raw);
}

/**
 * The built-ins' full names (spec §7): the Run menu's rows, the Skills card's, and a link's label on Sessions and the List. The launch sheet's tiles are the
 * one surface with shorter words of its own, `JIRA_BUILTIN_TILE_LABELS`.
 */
export const JIRA_BUILTIN_LABELS: Record<JiraBuiltin, string> = {
  execute: 'Work it end to end',
  context: 'Open with the ticket loaded',
  // The label a review link shows on Sessions and the List. Never a menu row: Run ▾ does not offer review, the MR's own button does.
  review: 'Review the MR',
  // Like `review`, a link label and never a menu row: a reply draft starts from the mention on Jira › Mentions, not from Run ▾.
  reply: 'Draft a reply'
};

/**
 * The launch sheet's tile titles for the two built-ins it offers (DESIGN.md §8.9.5): shorter than the menu's names, because a tile draws a glyph over the title
 * and says the rest on its own line under it. `review` and `reply` have none — a review sheet's one tile is named by its half, and a reply never opens it.
 */
export const JIRA_BUILTIN_TILE_LABELS: Record<Extract<JiraBuiltin, 'execute' | 'context'>, string> = {
  execute: 'End to end',
  context: 'Ticket loaded'
};

/** Which half of the review a `review` Run does: ask CodeRabbit to review, or fix what it found (spec 6). The server derives it and 409s a mismatch.
 * `trigger` is the request half chosen when a session occupies the MR's source branch: it posts the review trigger and touches no git — no checkout,
 * edit, commit or push (spec 2026-11-30-review-gate-mr-changes §5); an MR with no changes blocks it like any review. `reviewHalf` never answers it. */
export type ReviewHalf = 'request' | 'fix' | 'trigger';

/**
 * The workspace a Jira Run is told to work in (spec §5.4, §5.6): `null` where it is carried means mode `none` — no branch, no worktree, no block. `branch`,
 * `base` and `target` have passed the §6 name checks, so they are shell-safe by construction. `worktree` is the EXPECTED path (5.4: the one 5.2 found holding
 * the branch, else `<repo>/.worktrees/<branch with / as ->`); the path `jira.mjs worktree` prints is the authoritative one. `base` is `null` for `continue`,
 * which cuts nothing; `target` is the MR's destination and is only ever set with `openMr` and `continue`. `review` asks the Run to hold its finish for a
 * grouped review of the change (the Execute Run's "Review before finishing" switch); like `openMr` it is only ever true for execute with a branch.
 */
export interface JiraWorkspace {
  mode: 'new' | 'continue';
  branch: string;
  base: string | null;
  worktree: string;
  openMr: boolean;
  review: boolean;
  target: string | null;
}

/** A skill id, as the server mints it: `s_` and eight lower-case hex digits. Anchored both ends, so `'s_0123abcd\n'` is not one. */
const JIRA_SKILL_ID_RE = /^s_[0-9a-f]{8}$/;

/**
 * `?action=` on `GET /api/jira/prompt`: `execute`, `context`, `review` or `skill:<s_ id>`. Anything else — including a `skill:` with no id or a `b_` id — is `null`. Shape
 * checks only; see `JiraAction`. The inverse is `jiraActionParam`.
 */
export function parseJiraActionParam(raw: unknown): JiraAction | null {
  if (isJiraBuiltin(raw)) return raw;
  if (typeof raw !== 'string' || !raw.startsWith('skill:')) return null;
  const id = raw.slice('skill:'.length);
  return JIRA_SKILL_ID_RE.test(id) ? { skill: id } : null;
}

/** `JiraAction` as a query-string value; `parseJiraActionParam`'s inverse. */
export function jiraActionParam(action: JiraAction): string {
  return typeof action === 'string' ? action : `skill:${action.skill}`;
}

/**
 * `action` in a JSON body: `'execute'`, `'context'`, `'review'`, or `{ skill: '<s_ id>' }` with no other key. The body shape and the query shape differ on purpose — a body
 * has structure, a query string does not — and neither accepts the other's spelling.
 */
export function parseJiraAction(raw: unknown): JiraAction | null {
  if (isJiraBuiltin(raw)) return raw;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  const skill = (raw as { skill?: unknown }).skill;
  return keys.length === 1 && keys[0] === 'skill' && typeof skill === 'string' && JIRA_SKILL_ID_RE.test(skill) ? { skill } : null;
}

/** One root or query that the last sweep could not read, kept beside the board so a partial list is never mistaken for a whole one. */
export interface JiraBoardFailure {
  kind: 'root' | 'query';
  id: string;
  message: string;
}

/** A board plus what its last sweep found. `polledAt` is `null` until the first sweep answers. */
export interface JiraBoardStatus extends JiraBoard {
  polledAt: string | null;
  count: number;
  truncated: boolean;
  failures: JiraBoardFailure[];
}

/** One workflow transition the issue offers right now. */
export interface JiraTransition {
  id: string;
  name: string;
  to: { name: string; category: JiraStatusCategory };
}

/**
 * One row of the dashboard's `/api/sessions` list, as the Jira reconciler keeps it. Only `id` and `status` are always there; every other field is the dashboard's
 * and may be absent. `desktopOwned` (the desktop app lists the session — a `dashboard` row it was handed, or a `local` one started or continued there) and
 * `processLive` are `true` or absent, never `false` — the dashboard does not send `false` — and `stopState` is absent
 * unless a stop is possible (`ready`) or underway (`stopping`). The dashboard never sends `processLive` beside a `stopState`, so whether a process has the
 * session is both fields' answer: `sessionProcessLive` (`server/src/agents/dashboard-sessions.util.ts`).
 */
export interface DashboardRow {
  id: string;
  status: string;
  surface?: string;
  desktopOwned?: true;
  stopState?: 'ready' | 'stopping';
  processLive?: true;
  remoteQuestion?: boolean;
  remotePlan?: boolean;
  remoteReply?: boolean;
  permissionWait?: boolean;
  projectPath?: string;
  gitBranch?: string;
  sessionName?: string;
  model?: string;
  effort?: string;
  contextPct?: number;
  /** The Claude account the session is on, by the dashboard's id. Absent when the dashboard cannot place it or is too old to say, and never an unsafe string. */
  accountUuid?: string;
}

/**
 * One subagent a session launched, as the dashboard's `GET /api/sessions/:id` reports it — a hand-copied contract like `DashboardRow`, mirroring `AgentJob` in
 * claude-agents-dashboard's `shared/types.ts`. The first ten fields are that type's today; the six optional ones after `resumed` are what the dashboard's own
 * item (futin/claude-agents-dashboard#547) adds, and every one of them is optional here because BM ships first: an older dashboard sends none, and every
 * derivation over this shape (`subagentState`, `isOrphan`, `waitingOnSubagent` in `shared/agent.ts`) reads an absent field as "proves nothing", never as a
 * value. Spec: docs/superpowers/specs/2026-11-24-subagent-visibility-design.md, "The dashboard contract".
 */
export interface SubagentJob {
  /** The Task tool_use id — or, on a `resumed` row, the id of the SendMessage call that woke the agent. */
  id: string;
  /** `subagent_type`, e.g. `Explore`; `''` when the record omits it. */
  type: string;
  description: string;
  /** `running` = no matching tool_result yet; `done` = result recorded. */
  status: 'running' | 'done';
  startedAt: string | null;
  endedAt: string | null;
  /** Run time in ms — the transcript's own figure when reported, else `endedAt − startedAt`; null while running or when neither is known. */
  durationMs: number | null;
  tokens: number | null;
  agentId: string | null;
  toolUses: number | null;
  /** Present only on a run started by SendMessage waking a stopped subagent. */
  resumed?: true;
  /** Background (`run_in_background`) launch; always `true` on a `resumed` row. Absent on an older dashboard, which is not the same as `false`. */
  background?: boolean;
  model?: string | null;
  /** ISO mtime of the subagent's own transcript; null without an `agentId` or a file. */
  lastWriteAt?: string | null;
  /** The subagent transcript's newest tool call, `Name(first arg)`, at most 80 chars. */
  lastTool?: string | null;
  /** The terminal status of a background/resumed run, `completed` for a sync result; null while running. */
  endStatus?: 'completed' | 'failed' | 'killed' | 'stopped' | null;
  /** Why a RUNNING subagent's last transcript entry says it stopped making progress; null when it says nothing of the kind. */
  blockedReason?: 'rate-limit' | 'rejected' | 'interrupted' | null;
}

/**
 * The body of `GET /api/agents/sessions/:id/subagents` — the dashboard's `SessionDetail` with its `id` and `error` dropped (the route answers those as status
 * codes). `parentLive` is the dashboard item's always-sent `true | false | null`: `false` only when the process table was read and no process carries the
 * session, `null` when the probe did not run. Absent means an older dashboard. It is deliberately NOT `DashboardRow.processLive`, which is absent for every
 * session the dashboard does not hold a handle for and would call each of those parents dead.
 */
export interface SubagentDetail {
  /** Newest first, as the dashboard sends them. */
  agents: SubagentJob[];
  running: number;
  finished: number;
  parentLive?: boolean | null;
}

/** One subagent's derived state (`subagentState`, `shared/agent.ts`). `stuck` is the spec's addition to the issue's five: running and silent past 20 min. */
export type SubagentState = 'working' | 'quiet' | 'stuck' | 'blocked' | 'ended' | 'killed';

/**
 * One live Run session on a ticket, as the board draws it (spec §4). `starting` is the window between `reserve` and the dashboard's answer, when the key is
 * claimed but there is no session id yet; `name` is `jiraSessionName(key)`, the title the dispatch gave the session, so the card and the dashboard agree.
 */
export interface JiraLiveSession {
  name: string;
  /** The dashboard's id for the session; `null` while `starting`. Stop needs it (the board has no other way to name the session it is stopping). */
  sessionId: string | null;
  /** ISO instant the key was reserved. */
  startedAt: string;
  /** The absolute repo path the session runs in. */
  repo: string;
  starting: boolean;
}

/** How a session came to be linked to a ticket (spec §5): started by Run ▾, detected from its branch, or linked by hand with `/jira link`. */
export type JiraLinkHow = 'run' | 'branch' | 'manual' | 'reply';

/**
 * Why a link ended (spec §5): the dashboard stopped reporting it busy (`idle`), Stop (`stopped`), the 8-hour backstop (`expired`), or an answered, non-full
 * dashboard list no longer carried the session (`gone`).
 */
export type JiraEndReason = 'idle' | 'stopped' | 'expired' | 'gone';

/**
 * One session linked to one ticket, live or ended — the unit the link store keeps (the `jiraLinks` collection, spec §5). The pair `(key, sessionId)`
 * is its identity, and a session that pauses and resumes re-opens its own entry rather than adding one. `snapshot` is the ticket as it stood when the link was
 * made, so the List can still draw a ticket that has since left the board; `parentKey` is the parent Jira reports, not the board's fold top. `action` is the
 * Run action and is `null` for a `branch` or `manual` link, which show the session's `name` instead.
 */
export interface JiraLink {
  key: string;
  /** `null` is never persisted: a `starting` Run lives in memory only and has no link yet. */
  sessionId: string | null;
  how: JiraLinkHow;
  action: JiraAction | null;
  name: string;
  repo: string;
  branch: string | null;
  /** This repo's own launch surface, NOT the dashboard row's `local | dashboard | cloud`. */
  surface: 'desktop' | 'dashboard' | null;
  model: string | null;
  effort: string | null;
  snapshot: { summary: string; type: string; parentKey: string | null };
  /** ISO instants. */
  startedAt: string;
  endedAt: string | null;
  endReason: JiraEndReason | null;
  /** The first reconcile tick that saw the session neither `working` nor `question`; cleared when one sees it active again. */
  quietSince: string | null;
  /** When a re-attach (C5) last re-opened this pair, or null while it never has. The 8-hour backstop counts from the later of this and `startedAt`. */
  reattachedAt: string | null;
  /**
   * The skill a `{ skill }` Run ran, as Settings named and grouped it at spawn; `null` for every other action, for a `branch` or `manual` link, and for a
   * link written before this field existed. Kept because a skill's id outlives nothing: delete or re-create the skill in Settings and the id in `action`
   * resolves to no name, so an ended Run's History row would read as an opaque `s_…` id. `runLabel` reads this first, the live skill list second.
   */
  skillAtSpawn: { name: string; group: JiraSkillGroup } | null;
  /**
   * A `review` link that only asked CodeRabbit to review (the `trigger` half) and so changes no code: it holds the key against another review but never a
   * branch, and it is not the ticket's live review on the client (`JiraTicketBody`). Written only as `true`; absent for every other link and for a link from
   * before the field (spec 2026-11-30-review-gate-mr-changes §5).
   */
  triggerOnly?: boolean;
}

/**
 * `GET /api/jira/sessions` — every linked session, live and ended, with the state `sessionState` derives for it (spec §6). `row` is the dashboard's row for a
 * live link (`null` once ended, or when the dashboard has none), `stateSince` is when THIS server first saw the link in that state (memory, reset on a change),
 * and `reachable` / `rowsAt` say whether the last tick could read the dashboard and when it last did. Served from memory, never from a call of its own.
 *
 * `saveError` is the link store's latest failed save — the error's message and when — or `null` once a save succeeds (and before any has failed). A save that
 * throws is logged and costs nothing else by contract, so without this the store can run memory-only for its whole life and a restart drops every link and
 * unlink with nobody told: 2026-11-04, a path in the compose stack's read-only mount. Optional in the type only so older fixtures stay valid; the route always
 * sends it, and the client reads an absent one as `null`.
 *
 * `folders` is every folder a live link's session counts for, once for the link's `repo` and once for its row's `projectPath` (`[]` with no row or no path):
 * the folder and those above it in the same repository, and the main checkout a linked worktree was cut from. The server lists them (`sessionFolders`)
 * because that takes reading `.git` on disk, and the review gate compares them with the MR's candidate repos. `null` for an ended link; absent only from a
 * server older than the field.
 */
export interface JiraSessionsPayload {
  links: (JiraLink & { state: JiraSessionState; row: DashboardRow | null; stateSince: string; folders?: { repo: string[]; row: string[] } | null })[];
  reachable: boolean;
  rowsAt: string | null;
  saveError?: JiraSaveError | null;
}

/** A failed save of the Jira link store: the error's message (`EROFS: read-only file system, …`) and the ISO time of the latest failure. */
export interface JiraSaveError {
  message: string;
  at: string;
}

/**
 * `GET /api/jira/issue/:key/transitions`, read fresh from one Jira call: what the board's drag needs to place its drop zones and nothing more. `status` is
 * Jira's current word on the issue, which `transitions` is relative to — the polled card's status may trail it.
 */
export interface JiraIssueTransitions {
  key: string;
  status: JiraIssue['status'];
  transitions: JiraTransition[];
}

/** `GET /api/jira/issue/:key`, read fresh. `session` is the live Run on this key (memory only), or `null`. */
export interface JiraIssueDetail extends JiraIssue {
  /** Markdown, converted from Jira's ADF (§8). */
  description: string;
  /** The direct children, at most the server's cap (`JIRA_ROOT_CAP`, 200). */
  children: JiraIssue[];
  /** Jira had more children than `children` lists (#881). Optional in the type because an older server sends none; absent reads as `false`. */
  childrenTruncated?: boolean;
  transitions: JiraTransition[];
  /** The ids of the boards whose cache holds this issue. */
  boards: string[];
  session: JiraLiveSession | null;
}

/**
 * `POST /api/jira/issue/assign` `{ key }` and `POST /api/jira/issue/transition` `{ key, transitionId }` — the key travels in the body (Jira phase 3, plan ruling R1). The write landed — that is what the 200
 * says. `reread` is whether the `GET issue/{key}` that follows it came back readable, so the issue could be spliced into every board cache holding it; a
 * `false` is still a 200, because the write cannot be un-happened and an error would invite a retry of a write that already stood. The next sweep catches
 * the cache up either way.
 */
export interface JiraIssueWriteResult {
  ok: true;
  reread: boolean;
}

/**
 * One mapped path's defaults (spec §5.1): the base a New worktree is cut from, and the pattern its branch is named by. Each is absent when unset — the base
 * then falls back to `origin/HEAD` and the checkout's own branch, the pattern to `DEFAULT_NAME_PATTERN`. Stored per PATH, not per project, because one checkout
 * can be mapped to two Jira projects and has one convention.
 */
export interface JiraRepoDefaults {
  base?: string;
  namePattern?: string;
}

/**
 * `GET /api/jira`. `configured: false` is the whole payload's "draw nothing Jira" signal — the other fields then carry their empty values. The credentials
 * never appear here: `site`, `me.name` and `me.accountId` are the only identity facts that leave the server (§10). `live` is the in-memory map of key → live Run session, `{}` while unconfigured.
 */
export interface JiraStatusPayload {
  configured: boolean;
  /** `null`, or why the Jira settings could not be read — `database unavailable`, or an import the server refused; either way nothing is replaced. */
  configUnreadable: string | null;
  site: string | null;
  me: { accountId: string; name: string } | null;
  tokenKind: JiraTokenKind | null;
  access: JiraAccess;
  detail: string | null;
  boards: JiraBoardStatus[];
  /** Project key → the absolute repo paths mapped to it. */
  repos: Record<string, string[]>;
  /** Normalised repo path → its defaults; only paths with at least one value are present. `{}` while unconfigured. */
  repoDefaults: Record<string, JiraRepoDefaults>;
  /** The union of project keys seen on any board cache and the mapped keys — no outbound call. */
  projects: JiraProjectRef[];
  skills: JiraSkill[];
  /**
   * Each built-in's stored model/effort pair; an absent key is both unset. OPTIONAL on the wire so an older server (and every status fixture) reads as "all
   * unset"; the server always sends it (`{}` while unconfigured or unreadable).
   */
  builtinModels?: Partial<Record<JiraBuiltinModelKey, JiraModelEffort>>;
  /** `sweep` is every call the last tick made, however many boards it swept; `last429At` is an ISO instant or `null`. */
  calls: { sweep: number; last429At: string | null };
  live: Record<string, JiraLiveSession>;
  /**
   * True while a tick is scheduled or a sweep is running. Not the poller's `armed` getter, which is false for the length of a sweep. The Connection row's
   * `every 15 s` / `idle` has no other source. Always `false` while unconfigured.
   */
  armed: boolean;
  /**
   * `os.homedir()`, read per call, `null` while unconfigured. The Repositories card shows a path under `$HOME` as `~` and the browser has no other way to
   * know `$HOME`; the compose stack passes the host's `HOME` through, so the container's `homedir()` is the host's.
   */
  home: string | null;
  /** The mentions cache's summary; `null` while no check is owed — unconfigured, or an `unsupported` site (`mentionsArmed()` false). */
  mentions: JiraMentionsSummary | null;
}

/**
 * Jira › Mentions cadence and bounds (spec "Routes and shapes"). The poller, the store and the client's refetch clock all read these, so none restates a
 * number.
 */
export const JIRA_MENTIONS_POLL_MS = 180_000;
/** How far back the mentions search looks, in days: long enough to cover a holiday, short enough that the list and the store stay small. */
export const JIRA_MENTIONS_WINDOW_DAYS = 30;
/** The most issues one mentions check keeps (one search page); `truncated` on the payload when it bites. */
export const JIRA_MENTIONS_ISSUE_CAP = 100;
/**
 * Issues kept per Jira board, after dedupe; the one cap `truncated` reports. The poller applies it and the board band renders it (`first <cap> shown`,
 * `bandSub` in `client/src/lib/jira-copy.ts`), so it lives here rather than in the poller, where the client could only restate it.
 */
export const JIRA_BOARD_CAP = 500;
/** The newest comments the thread route returns; `truncated` beyond. */
export const JIRA_THREAD_MAX = 100;
/** A mention excerpt is cut to this many characters on a word boundary, with `…`. */
export const JIRA_MENTIONS_EXCERPT_CHARS = 280;
/** The most comment ids one dismiss request may carry. */
export const JIRA_MENTIONS_DISMISS_MAX = 50;
/** The longest reply draft the board stores or shows, in characters. */
export const JIRA_REPLY_MAX_CHARS = 8000;

/** `POST /api/jira/mentions/dismiss`'s body: 1 to `JIRA_MENTIONS_DISMISS_MAX` decimal-string comment ids on one ticket. */
export interface JiraMentionsDismissRequest {
  key: string;
  commentIds: string[];
}

/** The body of the mentions writes that name only a ticket: `POST /api/jira/mentions/restore` and `/draft/discard`. */
export interface JiraMentionsKeyRequest {
  key: string;
}

/** `POST /api/jira/mentions/draft`'s body — `jira.mjs draft`'s, sent by the live reply session `sessionId` names. */
export interface JiraMentionDraftRequest {
  key: string;
  sessionId: string;
  text: string;
}

/** `POST /api/jira/mentions/reply`'s body: the text a person posts as the reply, at most `JIRA_REPLY_MAX_CHARS`. */
export interface JiraMentionReplyRequest {
  key: string;
  text: string;
}

/** The read-only session drafting a reply on a ticket: `sessionId` is `null` while it is still starting. */
export interface JiraMentionReplySession {
  sessionId: string | null;
  startedAt: string;
  repo: string;
}

/** A drafted reply the person has not posted yet: the text, when it was written, and the session that wrote it. */
export interface JiraMentionDraft {
  text: string;
  at: string;
  sessionId: string;
}

/** One open mention: a comment that @-mentions the user and that they have not answered since. `url` is the focused-comment link. */
export interface JiraMention {
  commentId: string;
  author: { accountId: string; name: string; avatarUrl?: string };
  /** ISO instant the comment was created. */
  created: string;
  /** Plain text, one line, cut at `JIRA_MENTIONS_EXCERPT_CHARS`. */
  excerpt: string;
  url: string;
  /**
   * The comment this one replies to, when Jira threads it under another (its "Reply" on a comment); absent on a top-level comment. Post reply threads the
   * answer under `parentId ?? commentId` — the thread's root — so it lands beside the mention, not at the bottom of the ticket.
   */
  parentId?: string;
}

/**
 * A ticket holding open mentions. `type` is the board's own `JiraIssueType`, mapped by the server's `mapType` from the same `issuetype` object a board sweep
 * reads, so a mention row and a board card wear one tile for one type (#644 — it was the name alone, and the client guessed the facts back from English
 * names). `boards` the names of the boards holding it (empty for none).
 */
export interface JiraMentionIssue {
  key: string;
  summary: string;
  type: JiraIssueType;
  status: { name: string; category: JiraStatusCategory };
  boards: string[];
  /** Newest first. */
  mentions: JiraMention[];
  /** The reply draft waiting on this ticket, or `null`. Filled from the draft store by the controller; the poller's payload carries `null`. */
  draft: JiraMentionDraft | null;
  /** The session drafting a reply now, or `null`. Filled from the live service by the controller; the poller's payload carries `null`. */
  session: JiraMentionReplySession | null;
}

/** `GET /api/jira/mentions` while Jira is not configured: the same "draw nothing Jira" signal `GET /api/jira` gives, with its reason. */
export interface JiraMentionsUnconfigured {
  configured: false;
  detail: string | null;
}

/**
 * `GET /api/jira/mentions`, served from the cache with no Jira call. `polledAt: null` is "not checked yet" — the page says it is checking, never "Nothing
 * waiting". `me` is the user's display name for the `@` chip. `issues` is ordered by each ticket's newest open mention; `dismissed` holds the tickets whose
 * open mentions are all dismissed.
 */
export interface JiraMentionsConfigured {
  configured: true;
  polledAt: string | null;
  detail: string | null;
  truncated: boolean;
  /** An ISO instant while a 429 keeps mentions from being checked, else `null`. */
  retryAt: string | null;
  /** The search window in days (`JIRA_MENTIONS_WINDOW_DAYS`). */
  window: number;
  me: string | null;
  issues: JiraMentionIssue[];
  dismissed: JiraMentionIssue[];
}
export type JiraMentionsPayload = JiraMentionsConfigured | JiraMentionsUnconfigured;

/** The comment `POST /api/jira/mentions/reply` just wrote: its Jira id and the focused-comment link to it. Named so the client's reply types share it. */
export interface JiraPostedComment {
  id: string;
  url: string;
}

/** `POST /api/jira/mentions/reply`'s answer: the mentions payload after the post, plus the new comment's id and focused-comment link. */
export type JiraMentionReplyAnswer = JiraMentionsConfigured & { posted: JiraPostedComment };

/**
 * The status payload's slice of the mentions cache, so the chip popover and the rail count draw from the read they already make. `count` is waiting tickets.
 */
export interface JiraMentionsSummary {
  polledAt: string | null;
  count: number | null;
  detail: string | null;
  truncated: boolean;
  retryAt: string | null;
}

/** One comment of a ticket's thread. `open` is the same judgement the mentions check makes; `markdown` is `adfToMarkdown`'s output. */
export interface JiraThreadComment {
  id: string;
  author: { accountId: string; name: string; avatarUrl?: string };
  created: string;
  markdown: string;
  mine: boolean;
  mentionsMe: boolean;
  open: boolean;
}

/** `GET /api/jira/issue/:key/thread` — oldest first, the newest `JIRA_THREAD_MAX` of `total`. */
export interface JiraThreadPayload {
  key: string;
  total: number;
  truncated: boolean;
  comments: JiraThreadComment[];
}

/** `GET /api/jira/boards/:id/issues` — a board's cached list, and when it was last swept (`null` before the first sweep lands). */
export interface JiraBoardIssuesPayload {
  issues: JiraIssue[];
  polledAt: string | null;
}

/**
 * `GET /api/jira/statuses?board=<id>` — every status the workflows of the board's projects can put a ticket in, for the Status filter's chips. Read
 * off Jira's `project/{key}/statuses`, not off the loaded issues, so a status no ticket on the board sits in today still gets a chip. Limited to the issue
 * types the board holds (every type while it holds none), unordered — the client sorts by category then name, as it sorts the loaded ones.
 */
export interface JiraBoardStatusesPayload {
  statuses: JiraIssueStatus[];
}

/**
 * `GET /api/jira/jql/check` — the board sheet's check line. A JQL Jira rejects is the `ok: false` arm of a 200, not a 4xx: the sheet shows it inline as an
 * answer, and a 4xx would read as the check itself having failed. `count` is Jira's approximate count, not a sweep.
 */
export type JiraJqlCheckResult = JiraJqlCheckOk | JiraJqlCheckBad;
export interface JiraJqlCheckOk {
  ok: true;
  count: number;
}
export interface JiraJqlCheckBad {
  ok: false;
  /** Jira's own parse errors, joined with `; `, or the 400 its count answered. */
  message: string;
}

/**
 * `POST /api/jira/repo-defaults`'s body (`parseRepoDefaultsWrite`, `server/src/jira/config.util.ts`). Every key is required and `null` means unset: the write
 * replaces the path's whole entry, so a key left out would not say whether to keep or clear what is stored.
 */
export interface JiraRepoDefaultsWrite {
  path: string;
  base: string | null;
  namePattern: string | null;
}

/** 200 body of `POST /api/jira/repo-defaults` — the entry as stored: the request's own shape, with the path normalised. */
export type JiraRepoDefaultsWriteResult = JiraRepoDefaultsWrite;

/** What a board with no `interval` of its own polls at. Jira allows more headroom than GitHub, so the default is `1m`, not `DEFAULT_SYNC_INTERVAL`. */
export const DEFAULT_JIRA_INTERVAL: SyncInterval = '1m';

/**
 * A Jira issue key: an upper-case project key (two characters or more, letters, digits and `_`) and a number. Anchored at both ends and with no `m` flag, so
 * a trailing newline cannot slip past `$` — `'PAY-1\n'` is not a key, which matters because a key is spliced into JQL double-quoted and into a URL path.
 */
export const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

export function isJiraKey(value: unknown): value is string {
  return typeof value === 'string' && JIRA_KEY_RE.test(value);
}

/**
 * Why the server cannot list a mapped repo's branches, in the order the checks run (spec §4): the path is outside every root compose mounts (only when the
 * server knows its roots), then it does not exist, then it is not the top of a git repository. Setup and the launch sheet say the sentence verbatim.
 */
export type JiraRepoUnavailable = 'not mounted into the board' | 'does not exist' | 'not a git repository';

/**
 * One branch of a mapped repo, local and `origin/` twin folded into one entry. `name` never carries `origin/`. `sync` is set whenever both sides exist — by
 * NAME, never by upstream, because a branch the board cuts is `--no-track` — and says where the LOCAL copy stands against `origin/<name>` as of the last fetch;
 * `null` when only one side exists or the comparison could not be made. `committedAt` is the newer tip's committer date, ISO. `worktree` is the absolute path
 * of the tree that has the branch checked out (the main tree included), `ticket` whether the branch carries the requested issue key (spec §5.2).
 */
export interface JiraRefBranch {
  name: string;
  local: boolean;
  remote: boolean;
  sync: 'same' | 'behind' | 'ahead' | 'diverged' | null;
  committedAt: string;
  worktree: string | null;
  ticket: boolean;
}

/**
 * `GET /api/jira/refs`. `fetchedAt` is `FETCH_HEAD`'s mtime (ISO), `null` when the repo was never fetched; `mainBranch` the branch the main working tree has
 * checked out (`null` on a detached HEAD); `defaultBase` the branch a New worktree is cut from unless the person says otherwise.
 */
export type JiraRepoRefs =
  | { repo: string; available: true; fetchedAt: string | null; mainBranch: string | null; defaultBase: string | null; branches: JiraRefBranch[] }
  | { repo: string; available: false; reason: JiraRepoUnavailable };

/** One working tree of a mapped repo (`git worktree list`). `main` is the first one git lists — the repo's own working tree. */
export interface JiraWorktree {
  repo: string;
  path: string;
  branch: string | null;
  main: boolean;
}

/** `GET /api/jira/worktrees`: every tree of every distinct mapped repo, and the repos that could not be read, each with its reason. */
export interface JiraWorktreesPayload {
  worktrees: JiraWorktree[];
  unavailable: { repo: string; reason: JiraRepoUnavailable }[];
}

/**
 * The choice, with the fields that do not belong to a mode absent from its type rather than carried as `null`s. `target` is `null` for "the MR goes to the
 * base".
 */
export type JiraBranchChoice =
  | { mode: 'none' }
  | { mode: 'new'; branch: string; base: string; openMr: boolean; review: boolean }
  | { mode: 'continue'; branch: string; openMr: boolean; review: boolean; target: string | null };

/** The title a Jira Run session carries in the dashboard: `jira <KEY>`, cut to 60 characters. Lives here, not in `agents/`, so `jira/` and `agents/` share it without an import between them. */
export function jiraSessionName(key: string): string {
  return `jira ${key}`.slice(0, 60);
}

/**
 * The dashboard's permission-mode ladder, lowest to highest. Re-declared here
 * rather than imported from ../claude-agents-dashboard: that repo is a sibling
 * checkout, not a dependency, and a cross-repo import would make this app
 * unbuildable without it. Four strings, pinned by test/agents/agents-shared.test.ts.
 */
export type PermissionMode = 'plan' | 'acceptEdits' | 'auto' | 'bypassPermissions';

/**
 * `GET /api/agents/status`. Every field is false/empty when `enabled` is false —
 * that case never leaves this process, so there is nothing to report about a
 * dashboard we did not call.
 */
export interface AgentsStatus {
  /** BM_AGENTS is on. False ⇒ no outbound request was made at all. */
  enabled: boolean;
  /** The dashboard answered GET /api/health. */
  reachable: boolean;
  /** Its remote-answer toggle. POST /api/spawn 404s without it. */
  remoteAnswer: boolean;
  /** Its CLAUDE_BIN probe. Also a 404 on spawn when false. */
  spawnAvailable: boolean;
  /** The ceiling every launch is clamped to; null when we could not read it. */
  spawnMaxPermission: PermissionMode | null;
  /**
   * Absolute project paths the dashboard can currently resolve to a session
   * directory — i.e. those with a Claude transcript inside its LOOKBACK_HOURS.
   * A registered project missing from this list cannot be spawned into.
   */
  projectPaths: string[];
  /** Why `reachable` is false. Rendered verbatim in Settings. */
  error?: string;
  /** The dashboard's `desktopAvailable`, see `MachineHealth`. */
  desktopAvailable?: true;
  /** The dashboard's `launchSurfaceDefault`, see `MachineHealth`. */
  launchSurfaceDefault?: LaunchSurface;
}

/**
 * `POST /api/agents/plan` — everything the launch sheet needs, and nothing the
 * client could have decided for itself. Deliberately carries no dashboard
 * `dirName`: that key is internal to the spawn call, the client has no use for
 * it, and dispatch re-resolves it from `itemPath` anyway.
 */
export interface AgentPlan {
  action: AgentAction;
  /**
   * The composed default. The sheet may edit it before dispatching. For an `execute` it is the body WITHOUT its closing clause: the sheet renders
   * `finishClause(action, finish, base, flags)` read-only beneath it and dispatch appends it, so an edit cannot contradict the finish picker. Groom's is
   * appended the same way; only capture keeps its `COMMIT_RULE` inside this text.
   */
  prompt: string;
  /** Display name of the project the session will run in. */
  project: string;
  /** The ladder truncated at the dashboard's ceiling — never wider. */
  allowedModes: PermissionMode[];
  defaultMode: PermissionMode;
  /**
   * Set when the item is dispatchable in principle but not right now (the
   * dashboard is off, unreachable, or cannot see the project). Re-checked here
   * rather than trusted from the board's older status read, which may be
   * minutes stale — the sheet renders this instead of a Launch button.
   */
  blocked?: string;
  /**
   * Present only when this launch may open in the Claude desktop app instead of the dashboard's headless `claude`: the item's step is an execute or a groom,
   * and HOME's dashboard says `desktopAvailable`. Its value is that dashboard's `launchSurfaceDefault`, which the sheet's Dashboard | Desktop control
   * preselects. Absent, the sheet draws no control and sends no `surface`. The sheet also hides it once a remote machine is picked: `desktopAvailable`
   * describes the Mac that answered, and only home's dashboard is asked (see `AgentDispatchRequest.surface`).
   */
  launchSurface?: LaunchSurface;
}

/**
 * Where a launch runs: the dashboard's own headless `claude -p`, or a session the Claude desktop app starts from the `claude://code/new` link the dashboard
 * opens on its Mac. The dashboard's own type, mirrored (`claude-agents-dashboard` `shared/types.ts`); this board builds no `claude://` link itself.
 */
export type LaunchSurface = 'dashboard' | 'desktop';

/** Body of `POST /api/agents/plan`: the absolute path of the item the launch sheet was opened for, in a body so it stays out of logs and history. */
export interface AgentPlanRequest {
  itemPath: string;
}

/**
 * Body of `POST /api/agents/pause`: the project whose run stops at its next item boundary. `cancel: true` withdraws the request, and only a literal `true`
 * does — anything else is read as a pause.
 */
export interface RunPauseRequest {
  project: string;
  cancel?: boolean;
}

/** Body of `POST /api/agents/stop`. `cancel` is here only to be refused: a stop cannot be withdrawn, so `cancel: true` is a 409 (bug-53) and the board never sends it. */
export interface RunStopRequest {
  project: string;
  cancel?: boolean;
}

/** Body of `POST /api/agents/resume`: the project whose crashed or paused run to resume. */
export interface RunResumeRequest {
  project: string;
}

/** Body of `POST /api/agents/dispatch`. */
export interface AgentDispatchRequest {
  itemPath: string;
  /** Checked against the server's own derivation, never obeyed. */
  action: AgentAction;
  prompt: string;
  permissionMode: PermissionMode;
  /**
   * `--model` / `--effort` for the spawned CLI. Optional, and plain `string`
   * rather than a literal union on purpose: the accepted names live in the
   * dashboard, not here, so the server validates against its own mirrored copy
   * (`pickFrom`, shared/agent.ts) and drops anything else. Absent means "send
   * no flag" — the CLI's own default, which is what the sheet's `default`
   * option submits.
   */
  model?: string;
  effort?: string;
  /**
   * How an `execute` or `groom` session ends (`ExecuteFinish`) and, for `pr`, the branch the PR targets. Both optional so a tab opened before the deploy —
   * which sends neither — reads as `in-place` rather than a 400; `base` is meaningful only beside `finish: 'pr'` — dispatch refuses
   * (400) a `base` sent with any other finish, or with none.
   */
  finish?: ExecuteFinish;
  base?: string;
  /**
   * `--finish pr` follow-ups (`FinishFlags`): arm GitHub auto-merge and wait for it, and, beside that, fix failing checks and conflicts meanwhile. Optional, so
   * a body that sends neither is today's. Meaningful only beside `finish: 'pr'`, and `fix` only beside `autoMerge` — dispatch 400s the rest.
   */
  autoMerge?: boolean;
  fix?: boolean;
  /**
   * `--low-risk-auto-merge` (`FinishFlags`): the skill arms auto-merge only if its classifier calls the PR docs-only, tests-only or a small patch. Execute
   * only, and only beside `finish: 'pr'`; the server owns the 400s for the rest.
   */
  lowRiskAutoMerge?: boolean;
  /**
   * The sheet's Reviewer picker. On Home it is sent only when it differs from the saved setting (`review.json`); a launch on another machine sends it either
   * way, because the skill there reads that machine's own `review.json` (#1043). Legal only for an `execute` whose DERIVED finish is `pr` —
   * a remote execute derives `pr` without sending `finish` — and a 400 on any other launch, groom included. Validated with `parseReviewConfig` and composed
   * into the finish clause's backticks by `reviewFlags`, never copied from caller text; absent leaves the clause byte-identical to what it was before.
   */
  review?: ReviewConfig;
  /**
   * The machine to start on: a configured remote's name. Absent or `home` is this machine and produces the spawn request it always has; the client omits it
   * for home. An unknown name is a 400.
   */
  machine?: string;
  remoteControl: boolean;
  /**
   * Where the session opens — sent only when the sheet drew its Dashboard | Desktop control (`AgentPlan.launchSurface`), and forwarded to the dashboard's
   * `POST /api/spawn` as it came. Absent is a dashboard launch and a spawn body without the key, byte for byte what it was before the control existed.
   * `desktop` is legal only for an execute or a groom on the home machine (a 400 otherwise), and only while home's dashboard says `desktopAvailable` (a 409).
   */
  surface?: LaunchSurface;
}

/**
 * Body of `POST /api/agents/dispatch-groom`: one session that grooms every item in `ids`, one after the other. It names no action and carries no prompt. The
 * server derives the first per item and refuses the whole group when any item's next step is not a groom, and it composes the second from the ids alone.
 */
export interface GroomDispatchRequest {
  project: string;
  /** Ids as the board shows them (`#1040`, `bug-7`), each once. The session works them in an order the server picks, by the files they cite. */
  ids: string[];
  permissionMode: PermissionMode;
  /** As on `AgentDispatchRequest`: dropped on the home machine when unknown, a 400 on a remote one. */
  model?: string;
  effort?: string;
  /** Absent or `home` is this machine. */
  machine?: string;
  remoteControl: boolean;
}

/** One item that kept a group from starting, with the sentence a launch of that item alone would have been refused with. */
export interface GroomRefusal {
  id: string;
  reason: string;
}

/** Where one item of a group is. `left` is every way of not being groomed: the session said why, stopped before it, or never got there. */
export type GroomItemState = 'done' | 'in-progress' | 'queued' | 'left';

/** One groom group as the board draws it: a line of `GET /api/agents/groom-groups`. */
export interface GroomGroup {
  id: string;
  project: string;
  /** `finish` is the session that asks about what a `group` left. */
  kind: 'group' | 'finish';
  /**
   * `unsure`: a session may or may not be working, and nothing can say. After a launch that was not answered it has no session to link or to stop, and it never
   * gets one. A group whose machine was taken out of Settings keeps its `sessionId`, and is `running` again once that machine is configured again.
   */
  phase: 'running' | 'unsure' | 'ended';
  /** Why a group is `unsure`, or `no-sign` for one that ended without a session and with nothing ever claimed or finished. */
  note: 'may-have-started' | 'machine-gone' | 'no-sign' | null;
  sessionId: string | null;
  /** The machine's id, `home` for this one. */
  machine: string;
  startedAt: number;
  /** In the order the session works them. An item a newer group took is not here any more. */
  items: { id: string; title: string; state: GroomItemState }[];
  /** Ids of a files project whose `started:` stamp the ended session left behind. The server may not write an item file, so the line names the command. */
  stamped: string[];
}

export interface GroomGroupsPayload {
  /** Newest first. */
  groups: GroomGroup[];
}

/** Body of `POST /api/agents/groom-stop`, `groom-dismiss` and `groom-finish`. */
export interface GroomGroupRequest {
  groupId: string;
}

/** `stopped` is false when the session was gone already. `released` is the item whose claim was let go, if the session held one. */
export interface GroomStopResult {
  stopped: boolean;
  released: string | null;
}

/** `sessionId` is null when no left item could be groomed any more, and nothing was started. `dropped` says why, per item. */
export interface GroomFinishResult {
  sessionId: string | null;
  dropped: GroomRefusal[];
}

/**
 * 201 body of a headless launch — the dashboard's minted session id. Every launch but a desktop item dispatch or Jira Run answers this: orchestrate, resume,
 * abort and the PR conflict resolve (`POST /api/agents/dispatch-pr-resolve`) never send a `surface`. `surface` is never present on the wire; it is typed so
 * `ItemDispatchResult` can be narrowed on it.
 */
export interface AgentDispatchResult {
  sessionId: string;
  surface?: 'dashboard';
}

/**
 * 201 body of `POST /api/agents/dispatch`: a headless launch's `{ sessionId }`, or `{ surface: 'desktop' }` for a launch the desktop app took. That one
 * carries no id — the app mints its own — so the board records no dispatch for it (abort and the holder claim key on the id) and the sheet says where it
 * went instead of linking to a session.
 */
export type ItemDispatchResult = AgentDispatchResult | { surface: 'desktop' };

/**
 * Body of `POST /api/agents/orchestrate` (Task 9), as the client composes it — the board's "drain the queue" call: one project, no item, no caller-supplied
 * prompt (the server composes the prompt itself; see `AgentsService.ORCHESTRATE_PROMPT`).
 *
 * This is the NARROW shape. The server's `AgentOrchestrateRequest` (`server/src/agents/agents.service.ts`) is derived from it with `permissionMode`,
 * `mergeMode` and `questionMode` widened to `string` and `fixLoopLimit`, `ids` and `review` to `unknown`, because it reads a body it cannot trust and its
 * `resolve*` methods are the one place each of those becomes the real type; a caller composing the request on the client already has the real types in scope,
 * so there is no reason to widen them just to send them over the wire. Every other field is this declaration's own on both sides, and a compile-time assertion
 * beside the server type fails the typecheck when the two key sets disagree in either direction.
 */
export interface StartOrchestrateRequest {
  /** The registered project's absolute path — `RegistryProject.path`, the same string `OrchestratorRun.project` carries. Never a dashboard dirName: that key
   *  is resolved from this one value, the same way dispatch resolves it from an item's projectPath. */
  project: string;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  /**
   * Sent on every launch, including when it equals the default (`'merge'`) — an absent field would mean the same thing today, but the request is the sheet's
   * explicit answer to "what should this run do", and inferring it server-side from an absent field would put that one decision in two places.
   */
  mergeMode?: MergeMode;
  /**
   * What the run should do with an item's open questions when nobody is there to answer them. Sent on every launch for `mergeMode`'s reason: absent resolves
   * to `'park'` server-side, so an omitted field would land on the same value an untouched sheet shows — but the value is written verbatim into `run.json` and
   * read out of the archive months later, where "the runner was told to park" and "nobody said" are different claims.
   */
  questionMode?: QuestionMode;
  /**
   * How many fix loops each item gets, `FIX_LOOP_LIMIT_MIN` to `FIX_LOOP_LIMIT_MAX`. Sent on every launch for `questionMode`'s reason: absent resolves to
   * `FIX_LOOP_LIMIT_DEFAULT`, the figure an untouched sheet shows, but the value is written into `run.json`, where "told 2" and "nobody said" differ.
   */
  fixLoopLimit?: number;
  /**
   * The branch this run gates at, cuts worktrees from and merges into. Absent means `main`.
   *
   * Plain `string`, not a union — unlike `mergeMode` and `questionMode`, whose vocabularies are fixed and compiled in. A branch list is a fact about one
   * project at one moment, so there is nothing for the client to narrow against; the server proves the value instead (`resolveBase`), against a closed
   * vocabulary it cannot enumerate in advance — the branches that exist in one registered project right now — so it is proved the way `ids` is, not clamped
   * the way a two-member enum is. That matters, because this is the first field whose CALLER-SUPPLIED TEXT reaches the composed prompt.
   *
   * Sent on every launch, including the untouched `'main'`, for the same reason its two neighbours are.
   */
  base?: string;
  /** The board's item selection, sent ONLY when it is a strict subset of the project's queue — an absent `ids` means "drain everything", and the two are
   *  genuinely different instructions rather than two spellings of one (see useOrchestrateDraft's `selected`). Never an empty array: the server 400s that
   *  rather than reading it as "everything", the same distinction `parseIdsArg` keeps in orchestrate.mjs, one layer down. Ids only — this request has no
   *  prompt field to widen, and the server composes the prompt itself. */
  ids?: string[];
  /**
   * The machine to run on: a configured remote's name (`ProjectOffers.machines[].machine`). Absent — or `home` in any case — means this machine, and such a
   * body walks today's path gate for gate to a byte-identical spawn; the client sends nothing rather than `'home'`, so a home-only board's request is
   * byte-identical to what it was before multi-dashboard. Anything else is resolved per request by `DashboardsService.machine`, and an unknown name is a 400.
   * A remote run is PR mode only (`mergeMode: 'pr'`), and `lockedFor` (`client/src/lib/dashboards.ts`) is what the sheet reads to enforce that before the
   * request is made.
   */
  machine?: string;
  /**
   * The sheet's Reviewer picker. On Home it is sent only when it differs from the saved setting; a run on another machine sends it either way, because the
   * skill there reads that machine's own `review.json` (#1043). The server validates it with `parseReviewConfig` (a 400 naming the bad
   * member otherwise) and appends `reviewFlags` after the ids, the mode flags and `--base` — the second caller-derived value in the prompt beside `base`, and
   * like it composed from a validated value, never from caller text. Absent appends nothing, so the prompt is byte-identical to what it was before.
   */
  review?: ReviewConfig;
}

/**
 * Body of `GET /api/agents/merge-check` (Task 6) — a read-only guess at whether a project's Claude Code settings already grant `git merge`, so the orchestrate
 * sheet can hint at the one-time setup that makes a `merge`-mode run's last step reliable. Answered by `mergeCheck` (`server/src/agents/merge-check.util.ts`,
 * whose header says what "covered" can and cannot promise) and shape-guarded on the client by `isMergeCheckResult`.
 */
export interface MergeCheckResult {
  covered: boolean;
  /** Absolute path of the settings file whose `permissions.allow` list covers the merge by itself, or `null` when none does — which includes `covered: true`
   *  from rules split across files, and is always the answer while a `blocked` rule is in the way, so read `covered` for the answer and never `source !== null`. Display-only data for the sheet's setup hint —
   *  the client only ever reads it, never writes it (the design's own non-goal: the sheet must never offer to write the file for the user). */
  source: string | null;
  /** The `mergeAllowRules` entries whose commands no settings file allows yet — what the setup hint lists. Empty whenever `covered` is true, and also under
   *  `covered: false` when the allow rules are complete and only a `blocked` rule is in the way. */
  missing: string[];
  /** The deny and ask rules, from any of the three files, that match a merge command of the run: each beats every allow rule, so one is enough for
   *  `covered: false`, and the hint names these instead of a rule to paste. The server always sends a list. One from before #1027 sends no such key, which the
   *  client reads as `null`: nobody looked, so `covered` speaks for the allow rules alone and the sheet says that. */
  blocked: string[] | null;
  /** Absolute paths of the settings files the server could not read, so whose rules are in none of the fields above: `covered: true` beside one is true only
   *  of the files that were read. In the Docker stack this always holds the user's own `~/.claude/settings.json`, which is not mounted there. */
  unread: string[];
}

/**
 * Body of `GET /api/agents/branches` — one registered project's local branch names, for the launch sheets' base pickers. Empty on every git failure (a
 * timeout included), never an error; the client's `fetchBranches` reads it as `Unchecked<AgentBranchesPayload>` and keeps only the non-empty strings.
 */
export interface AgentBranchesPayload {
  branches: string[];
}

/**
 * The dashboard's `PROMPT_CAP` (`claude-agents-dashboard/server/lib/spawn.ts:66`, which answers a longer prompt with a 400 and does not publish the number):
 * the cap `composeJiraPrompt` holds a composed Jira prompt to, and the cap the launch sheet counts an edited one against before the dispatch route refuses it.
 */
export const JIRA_PROMPT_MAX = 4000;

/**
 * Body of `POST /api/agents/dispatch-jira` (Jira phase 5; spec §5, §7) — the launch sheet's Start. `repo` is one of the paths the Jira settings map to the key's
 * project, in any spelling `normaliseRepoPath` accepts; `transitionId` is `null` for "leave as is", else an id from the transitions the sheet was drawn from,
 * checked again against a fresh read before anything is written. `permissionMode`, `model` and `effort` are treated exactly as `AgentDispatchRequest`'s: clamped
 * to the dashboard's ceiling and dropped when off the list, never refused.
 *
 * `mode` and the five fields after it are the branch choice (Jira repo/branch, spec §5.3), the same six `GET /api/jira/prompt` takes on its query: `mode` is
 * required — both routes 400 without it — and the rest ride only with the modes they belong to (`base` with `new`; `target` with `openMr` and `continue`;
 * `openMr` and `review` absent mean `false`; `review` is only for execute with a branch). The server checks the combinations; this is the wire shape.
 *
 * `surface` is the sheet's Open in pick, `AgentDispatchRequest.surface`'s rule for any Jira action: sent only when the sheet drew the control (home's
 * dashboard says `desktopAvailable`), forwarded to `POST /api/spawn` as it came, and absent is a dashboard launch byte for byte as before the control existed.
 */
export interface JiraDispatchRequest {
  key: string;
  repo: string;
  action: JiraAction;
  /**
   * With `action: 'review'`: the MR the button drew and the half the sheet previewed (spec 6), `{ project, iid }`. With a review skill's `{ skill }`: the five
   * values the sheet previewed (`ReviewSkillMr`), and no `half`. The server checks either against its own cache — a skill's `url`, `source` and `target` must
   * still equal the cached MR's, or the sheet is stale.
   */
  mr?: { project: string; iid: number } | ReviewSkillMr;
  half?: ReviewHalf;
  assign: boolean;
  transitionId: string | null;
  mode: 'new' | 'continue' | 'none';
  branch?: string;
  base?: string;
  openMr?: boolean;
  review?: boolean;
  target?: string;
  model?: string;
  effort?: string;
  permissionMode: PermissionMode;
  remoteControl: boolean;
  surface?: LaunchSurface;
  /**
   * The launch sheet's edited prompt, sent only once the person changed the textarea; absent is the server-composed prompt, as before the field existed. When
   * present it is spawned as written — no ticket fence, no recomposition after the assign or transition — and only its shape is checked (non-empty, at most
   * `JIRA_PROMPT_MAX`). The link, worktree choice and every write still follow the other fields.
   */
  prompt?: string;
}

/** Body of `POST /api/agents/jira-stop`, `/jira-link` and `/jira-unlink`: one session of one ticket, because a ticket can hold several live ones. */
export interface JiraSessionRequest {
  key: string;
  sessionId: string;
}

/** Body of `POST /api/agents/jira-open-desktop`. No key: the hand-over is about the session, not a ticket. */
export interface JiraOpenDesktopRequest {
  sessionId: string;
}

/**
 * 200 body of `POST /api/agents/dispatch-jira`. `assigned` is false when no assign was asked AND when the ticket was already the caller's (no call was sent);
 * `transitioned` is the NAME of the transition applied, or `null`. `session` is what `JiraStatusPayload.live` will show for the key, so the sheet can draw it
 * without waiting for the status reload.
 *
 * A desktop launch answers the same shape: the dashboard runs its first turn headless and hands it to the app after, so it has an id and a live entry like
 * any other, and the reconciler ends that link once the turn has ended and gone quiet. The `{ surface: 'desktop' }` arm is a dashboard from before that
 * hand-over, whose app minted the id — nothing to confirm, so `session` is `null`.
 */
export type JiraDispatchResult = { assigned: boolean; transitioned: string | null } & (
  | (AgentDispatchResult & { session: { name: string; startedAt: string; repo: string } })
  | { surface: 'desktop'; session: null }
);

/**
 * 200 body of `POST /api/agents/pause` (task-17) — whether a pause request
 * is now effective for this project's run, re-derived from what was just
 * written rather than echoed back from the request. A `cancel` answers
 * `false`; so does a request the predicate refuses for any reason, which is
 * what makes this a confirmation rather than an acknowledgement.
 */
export interface PauseResult {
  pauseRequested: boolean;
}

/**
 * 200 body of `POST /api/agents/stop` (bug-39) — three fields, because
 * recording the fact and ending the run are TWO outcomes and only the first
 * one is guaranteed.
 *
 * `stopRequested` is the guaranteed half, re-derived from what landed on
 * disk exactly as `PauseResult.pauseRequested` is. Once it is `true` the
 * watchdog is already standing down and `abort` will already take the lease,
 * whatever happened to the other two fields.
 *
 * `abortSession` is the id of the `/backlog-orchestrate --abort` session the
 * route spawned, or `null` when it spawned none. `abortRefused` carries the
 * refusal's own sentence when that happened, and `null` otherwise — the two
 * are never both non-null. There is no `cancel` answer any more (bug-53): the
 * route refuses one with a 409, because a stop cannot be withdrawn. A gate
 * refusal is deliberately NOT an error status here: the request is on disk,
 * so the honest answer is a 200 that says what did and did not happen, plus
 * the one command a person can run instead.
 */
export interface StopResult {
  stopRequested: boolean;
  abortSession: string | null;
  abortRefused: string | null;
  /**
   * The queue ids whose `orchestrator:queued` label the stop's server-side
   * sweep could NOT remove (the orchestrator:queued spec, §3.1 and §3.2),
   * spelled as `run.json` spells them — `'31'`, never `'#31'`.
   *
   * Present only when at least one removal was refused — or not confirmed within
   * the sweep's budget (`UNQUEUE_BUDGET_MS`, #708), which lists that id and every
   * never-claimed one after it — so a clean sweep and a
   * `files` project — which has no label to sweep — answer the same shape they
   * always did. A failure here is a warning and never fails the stop: the label
   * is advisory, and the `--abort` session the stop spawns repeats the sweep.
   * With `abortRefused` set no such session is coming, so the board then names
   * these ids beside the refusal and leaves the labels to a person (#883).
   *
   * Absent is NOT proof that every label is gone. The sweep asks only about never-claimed items, and a claim's own removal of the label is not
   * checked, so a claimed item can still carry it; and a tracker project the server has no writer for (unregistered, or a marker it cannot use) is
   * never asked about at all.
   */
  unqueueFailed?: string[];
}

/**
 * The app's machine-readable "a run is alive" 409 discriminator — a `code`
 * field alongside a 409's human-readable `error` string. One of two 409 codes
 * since #268 (`RESUME_LOCKED_CODE` below is the other, and states a different
 * fact). This one means exactly one thing:
 *
 *     a run for this project is alive right now.
 *
 * **One CODE, not one occasion, and that distinction is the whole rule.**
 * This comment used to enumerate the single refusal that sent it and list
 * that endpoint's other 409s by name, and it was falsified twice — by
 * bug-19, which gave `resume()`'s fresh-run refusal the same code, and by
 * bug-21, which gave `orchestrate()` a second lock (a `starting` entry: the
 * window in which no run file exists yet but the server holds the record
 * proving a session is booting into one) and the same code again. Both
 * reuses are correct and deliberate: every one of those refusals states the
 * identical fact, reached from a different direction, and every reader of
 * the code — `OrchestrateSheet`, `RunStrip`, `RunControls` — reacts to it
 * identically. Two codes for one fact is the drift this constant exists to
 * rule out; a THIRD sender of it is not drift at all.
 *
 * So no site in this repo enumerates where it appears or counts a route's
 * 409 reasons. That tally has now gone stale in five files across two
 * branches, which is the same failure the list of origin-guarded routes
 * once had. What a caller may rely on is the
 * MEANING above and nothing narrower; what a caller must never do is guess
 * from the `error` prose, which is the fragility this replaced
 * (OrchestrateSheet.tsx's own history: a message-substring match broke
 * silently the moment the wording changed).
 *
 * Deliberately still not a wider taxonomy. Every other 409 in this app —
 * dispatch's run claim, the environment and visibility refusals, the dirName
 * race — is uncoded, because nothing about them needs telling apart by a
 * machine, and none should gain a code without its own reason to exist.
 * `resume()`'s resume-spawn lock is the one that found its reason, and has a
 * code of its own, `RESUME_LOCKED_CODE` below (#268).
 *
 * Exported once here rather than declared as a bare string literal in both
 * agents.service.ts (which sends it) and useOrchestrateDraft.ts (which reads
 * it), so the two sides can never drift on the one string that has to
 * match exactly — the same "one implementation, every side imports it"
 * rule this file and shared/agent.ts already apply to everything else two
 * sides of this app have to agree on.
 */
export const RUN_IN_PROGRESS_CODE = 'run-in-progress';

/**
 * The `code` on `resume()`'s resume-lock 409 (bug-19's lock, coded by #268): "a resume for this run was already started and is believed to be on its
 * way — not yet". A different fact from `RUN_IN_PROGRESS_CODE`, which says the run is alive and which both resume callers read as a silent success; this
 * one must NOT be swallowed by the board, which still shows its sentence.
 *
 * The watchdog is the reader that needed a machine-readable answer. Its grace (5–10 min) is shorter than the lock (`RUN_STALE_MS`, 15 min), so its retry
 * after a resume that died before its first heartbeat lands inside the lock its own spawn took. Counted as a refusal, that spent the refusal ceiling on the
 * sweeper's own previous success — at `graceMs` 300000 and the default cap of 2, a run stood down as "stalled" after ONE real attempt. The watchdog reads
 * this code as "retry after the next grace window" and counts nothing.
 */
export const RESUME_LOCKED_CODE = 'resume-locked';

/**
 * What a successful run does with a verified item's work: merge it into the
 * run's base, leave its branch for a person to merge by hand, or drain every
 * item onto a run branch and open one pull request for the lot. Declared
 * beside `RunStage` because the two are the same feature — `branch` mode
 * exists to make `RunStage` need a second success exit (`branched`, below).
 *
 * - `merge` — today's behaviour, byte for byte. The run merges each verified
 *   item into its base (`main` unless the launch picked another;
 *   `git merge --no-ff`) and deletes its worktree and branch.
 * - `branch` — the run commits, reviews and verifies exactly as `merge`
 *   mode does, then removes the worktree and **keeps the branch**. The base
 *   is never touched. The branch is the deliverable a person merges by hand.
 * - `pr` — the run commits, reviews, verifies and merges exactly as `merge`
 *   mode does, but onto a RUN branch it cuts from the launch's base instead of
 *   onto the base itself, and ends by opening ONE pull request from that run
 *   branch into the base. The run file's `base` names the run branch and
 *   `prTarget` names where the PR goes (spec P4); `prUrl` records the PR once
 *   it exists (spec P5). A tracker project only — the server refuses `pr` for
 *   a files project. Like `merge` it is open to a classifier denial, which
 *   degrades `mergeModeEffective` to `branch`.
 */
export type MergeMode = 'merge' | 'branch' | 'pr';

/**
 * Every member of `MergeMode`, as a value — what a request body's
 * `mergeMode` and the CLI's `--merge-mode` flag are both checked against.
 * Exported so neither caller has to restate the union by hand, the same
 * reason `AGENT_ACTIONS` exists in `shared/agent.ts` beside `isAgentAction`.
 * The order is the picker's order: Settings and the Orchestrate sheet both
 * build their options from this list, so `pr` is third there too.
 */
export const MERGE_MODES: readonly MergeMode[] = ['merge', 'branch', 'pr'];

/**
 * How a dispatched `backlog-execute` session ends: `in-place` edits the tree it was started in and commits narrowly without pushing (today's `COMMIT_RULE`),
 * `pr` works in a worktree of its own, reviews, pushes and opens a PR into a base branch — and never merges. A per-run choice made on the launch sheet (seeded
 * from a Settings default), not a project property, so it is NOT a `MergeMode`: that vocabulary is the orchestrator's and has a `merge` the execute skill must
 * never reach. Absent anywhere reads as `in-place`.
 */
export type ExecuteFinish = 'in-place' | 'pr';

/**
 * The two actions whose prompt ends in `finishClause`: execute and groom. Capture is not one — it creates a new item and keeps its `COMMIT_RULE` in its
 * editable text. A subset of `AgentAction`, so the clause's one function can say "reviews" for the action that has a reviewer and drop it for the one that does
 * not.
 */
export type FinishAction = 'execute' | 'groom';

/**
 * The two optional `--finish pr` follow-ups a launch can add: arm GitHub auto-merge and wait for it (`autoMerge`), and, while waiting, fix failing checks and
 * conflicts with the base (`fix`). `fix` means something only beside `autoMerge`; dispatch 400s it alone, and `finishClause` ignores it alone.
 */
export interface FinishFlags {
  autoMerge?: boolean;
  fix?: boolean;
  /**
   * Arm GitHub auto-merge, and fix failing checks and base conflicts, only when the skill's diff classifier calls the PR docs-only, tests-only or a small
   * patch (`--low-risk-auto-merge`). The explicit `autoMerge` wins over it, so beside `autoMerge` it changes nothing; `finishClause` ignores it for in-place.
   */
  lowRiskAutoMerge?: boolean;
  /** A validated reviewer override (`parseReviewConfig`): its `reviewFlags` go inside the clause's backticks, after `--auto-merge [--fix]`. */
  review?: ReviewConfig;
}

/**
 * Every member of `ExecuteFinish`, as a value — what a dispatch body's `finish`, the `--finish` trigger flag and Settings' stored default are all checked
 * against, so no caller restates the union by hand (the reason `MERGE_MODES` exists above). The order is the picker's: In place first, PR second.
 */
export const EXECUTE_FINISHES: readonly ExecuteFinish[] = ['in-place', 'pr'];

/**
 * What a run does with an item's open questions when nobody can answer them.
 * Run-scoped, chosen per launch, and travelling the exact route `MergeMode`
 * above travels: Settings seed → sheet picker → `POST /api/agents/orchestrate`
 * → the server-composed spawn prompt → `orchestrate.mjs init` → `run.json`.
 *
 * - `park` — today's behaviour, byte for byte. The run records the questions
 *   (`attention --kind needs-answers`), stages the item `needs-answers` and
 *   moves on to the next one.
 * - `decide` — the run answers the questions itself, writes those answers
 *   into the item body through the same write path an answered question
 *   already uses (so they ride the worktree's commit and show up in the
 *   diff), records the pairs with `orchestrate.mjs assume`, and executes the
 *   item.
 *
 * The two modes are **identical whenever the question gets an answer** —
 * the ask itself is unchanged, once, best-effort, in both. The mode governs
 * only the unanswered branch, and the tool's absence is in practice the
 * "nobody is watching" signal, so this only ever takes effect in a headless
 * run. Which gives the whole feature its one-sentence doctrine: want control
 * over a question, start the run from a harness that has `AskUserQuestion`;
 * start it from the board and you are choosing between skipping the item and
 * letting the runner answer.
 *
 * The values name the outcome rather than the posture. `park` in an archived
 * run file says what happened to the item, where `manual` would need the
 * reader to already know what the run would have done instead.
 */
export type QuestionMode = 'decide' | 'park';

/**
 * Every member of `QuestionMode`, as a value — what a request body's
 * `questionMode`, the CLI's `--question-mode` flag and the Settings clamp are
 * all checked against, for the same reason `MERGE_MODES` above exists: no
 * caller restates the union by hand.
 */
export const QUESTION_MODES: readonly QuestionMode[] = ['decide', 'park'];

/**
 * How many fix loops one orchestrated item gets before the run hands it to a person: a whole number from MIN to MAX, DEFAULT when nobody said. Review findings
 * and failing checks spend the same count (`RunQueueItem.fixLoops`), so this is one limit per item and not one per kind.
 *
 * Three constants and not a list like `QUESTION_MODES` above, because this is a scale: the launch route and the tool ask whether a number is on it, and the
 * settings row steps along it. Each stays an `export const` on one line — `orchestrate.mjs` imports nothing from here and keeps a hand copy, and the test that
 * holds the two together reads these lines.
 */
export const FIX_LOOP_LIMIT_MIN = 1;
export const FIX_LOOP_LIMIT_MAX = 6;
export const FIX_LOOP_LIMIT_DEFAULT = 2;

/**
 * The orchestrator's one-way pipeline for a single queue item, pending
 * through merged, plus the terminal exits that leave the pipeline early.
 * Written out as a flat union rather than modelled as "pipeline stage" +
 * "terminal outcome" because a queue item's `stage` field is exactly one of
 * these strings at any moment — there is no second field to disagree with it,
 * so nothing is gained by splitting the type and a split type would let a
 * reader ask "which pipeline stage is `failed`?", a question with no answer.
 *
 * Order here is the pipeline order, not alphabetical, because Task 5's watch
 * loop and Task 6's client render a "how far along" indicator by finding a
 * stage's position in this list — the members exist as much for a reader
 * scanning the sequence as for the string values themselves. `pending` is
 * the only stage every item starts in; `merged` and `branched` are the two
 * success exits — same terminal position in the pipeline, one per
 * `MergeMode`, and a queue item reaches exactly one of them, never both;
 * `failed`, `skipped`, `needs-answers`, `ungroomed`, and `parked` are the
 * five ways an item leaves the pipeline without merging. `needs-answers` and
 * `ungroomed` are reachable straight from `pending` (a preflight question
 * with no answer, or an item the gate never queues past parse) without ever
 * touching `preflight` — the type does not encode reachability, only the
 * vocabulary; `orchestrate.mjs` (Task 3) owns which transitions are legal.
 *
 * `branched` is the `branch`-mode success exit, positioned beside `merged`
 * rather than off with the failure exits: it is what a *successful* item
 * reaches when the run was told to stop at a reviewed branch instead of
 * merging it, and it is a true exit like `merged` — the run holds nothing
 * once an item is there. See `MergeMode` above for what the two modes do
 * differently, and `RUN_HELD_STAGES` (shared/agent.ts) for why `branched`
 * counts as one of the exits and not one of the claims.
 */
export type RunStage =
  | 'pending'
  | 'preflight'
  | 'dispatched'
  | 'inspecting'
  | 'reviewing'
  | 'fixing'
  | 'verifying'
  | 'merging'
  | 'merged'
  | 'branched'
  | 'failed'
  | 'skipped'
  | 'needs-answers'
  | 'ungroomed'
  | 'parked';

/**
 * The six stages an item passes through under the orchestrator's hands, in pipeline order — from the moment its execute session is dispatched to the
 * moment its merge (or, in branch mode, its branch) is being made.
 *
 * This is the one hand-written spelling of the pipeline. Every other stage list that restates it — `RUN_CLAIMED_STAGES` below, the client's
 * `ACTIVE_RUN_STAGES` (lib/run-stage.ts), `MACHINE_STAGES` (lib/run-stats.ts) and `stepperStages` (lib/run-time.ts) — is built from it, because four
 * hand-written copies are four places a new stage has to be remembered and three of them would be forgotten. A new pipeline stage is added here and
 * nowhere else. `ATTENTION_RUN_STAGES` and `RUN_HELD_STAGES` (shared/agent.ts) are not restatements of the pipeline and are not built from it.
 */
export const PIPELINE_STAGES: readonly RunStage[] = ['dispatched', 'inspecting', 'reviewing', 'fixing', 'verifying', 'merging'];

/**
 * The stages at which a run still OWNS the item — the eight non-terminal
 * members of `RunStage` above, and the whole input to `runClaimBlock`
 * (shared/agent.ts), which is what disables a card's dispatch control while
 * an orchestrator run is working it.
 *
 * Lives here rather than beside that function because it is a partition of
 * `RunStage`, not a fact about dispatch: a new stage added to the union three
 * lines up has to be classified as claimed-or-finished in the same edit, and
 * the only place a reader will look for that decision is next to the union
 * itself. `test/agents/agents-shared.test.ts` pins the partition against a
 * `Record<RunStage, true>` literal, so the compiler forces a new member into
 * that test and the test then forces it into one of the two halves.
 *
 * `pending` and `preflight` are IN this list deliberately, which is the one
 * judgement call here. A pending item is already claimed — the run will reach
 * it without asking anyone — so a manual session that grooms or archives it
 * first leaves the run dispatching into an item that moved under it. The
 * seven members left out (`merged`, `branched`, `failed`, `skipped`,
 * `needs-answers`, `ungroomed`, `parked`) are the run's exits: it is finished
 * with that item and a human picking it up by hand is the intended next
 * move. `parked` most of all — a park exists precisely to hand the item back
 * to a person, so blocking it would break the one recovery path it was built
 * for. `branched` joins the exits for the same reason `merged` is one: a
 * branch-mode run that finished the item successfully has let go of it just
 * as completely as a merge-mode run has.
 *
 * NOT the same list as `ACTIVE_RUN_STAGES` (client lib/run-stage.ts), and the two
 * must not be unified: that one answers "does this card show a live stage
 * badge" and correctly EXCLUDES `pending`/`preflight` (a badge that flickers
 * on for the fraction of a poll cycle preflight takes is noise). They overlap
 * by six members today and are answering different questions.
 *
 * Built from `PIPELINE_STAGES` above — the two before-the-pipeline stages, then the pipeline itself — so a new pipeline stage reaches this list without
 * anyone remembering to add it here.
 */
export const RUN_CLAIMED_STAGES: readonly RunStage[] = ['pending', 'preflight', ...PIPELINE_STAGES];

/**
 * The two `RunStage` values that mean the run has STOPPED and will not restart
 * until a person does something. Together with `RUN_CLAIMED_STAGES` above they
 * are every stage a run still HOLDS the item at — `runHoldsItem`
 * (shared/agent.ts) is that union, and
 * `merged`/`branched`/`failed`/`skipped`/`ungroomed` are the five true exits
 * it leaves out.
 *
 * Moved here from `client/src/components/board/ItemCard.tsx` by bug-11, and
 * the move is the interesting part. On the card these two were a rendering
 * fact — which cards wear an amber bar rather than a cyan one, the theme's own
 * "a human is involved here" legend — and its sibling `ACTIVE_RUN_STAGES` is
 * still exactly that and still lives there. This list stopped being one the
 * moment `client/src/lib/item-stale.ts` began reading it to decide Board
 * versus Archive: a `lib/` module importing a React component to get a stage
 * partition would invert the layering both surfaces depend on, and the
 * partition is a fact about `RunStage` in any case. Which is the same argument
 * `RUN_CLAIMED_STAGES` makes directly above — a new member of the union three
 * dozen lines up has to be classified in the same edit, and the only place a
 * reader will look for that decision is next to the union itself. There are
 * now TWO such classifications, claimed-or-terminal and live-or-exited, and
 * `test/agents/agents-shared.test.ts` pins both against one `Record<RunStage, true>`
 * literal so a new stage cannot satisfy one and be forgotten by the other.
 *
 * `parked` belongs here rather than with the claimed stages and that
 * asymmetry is deliberate, not an oversight: a park exists precisely to hand
 * the item back to a person, so it must NOT block a manual dispatch
 * (`runClaimBlock` leaves it out for that reason) while it very much must keep
 * the card on the surface that person is looking at.
 */
export const ATTENTION_RUN_STAGES: readonly RunStage[] = ['needs-answers', 'parked'];

/**
 * One row of the verify step's output, kept verbatim rather than summarised
 * to a pass/fail count: `tail` is the last few lines of the command's own
 * output, which is what a human actually needs to tell a flaky test from a
 * real regression without re-running anything. `ok` is stored redundantly
 * alongside `tail` rather than derived from it (a green tail and a red tail
 * do not share a recognisable shape across arbitrary project test runners),
 * so the drawer can render a checkmark without parsing prose.
 */
export interface RunVerification {
  /** The exact command that ran, e.g. `pnpm test`. */
  cmd: string;
  /** Its exit status, already collapsed to pass/fail. */
  ok: boolean;
  /** The last few lines of its output — enough to diagnose, not the whole log. */
  tail: string;
}

/**
 * What one dispatched headless session cost, copied out of the `result`
 * event its `--output-format stream-json` transcript ends with (task-27).
 * Written by `orchestrate.mjs usage` and by nothing else, one entry per
 * transcript — so an item that took a retry or two fix loops carries three
 * or four of these, not one summed figure. The sum belongs to whoever is
 * reading (`runUsageTotals`/`itemUsageTotals`, client/src/lib/run-stats.ts);
 * what the run file stores is the per-session evidence, because "this run
 * cost $18" and "the fix loop cost more than the item did" are different
 * questions and only the second one survives an early fold.
 *
 * It is a COPY, deliberately, of numbers that already exist in the log
 * directory. The alternative — leave them there and parse on demand — is
 * what the 2026-09-06 cross-run sweep actually had to do: 43MB of
 * transcripts for this project alone, a purpose-written script, and a
 * fitted per-token rate because the logs are pruned long before the run
 * history is. A hundred bytes on the queue item makes the archive
 * self-contained for as long as the run file itself lives.
 *
 * EVERY NUMERIC FIELD IS NULLABLE, and that is the same rule the command's
 * own "no result event writes no entry at all" refusal follows, applied one
 * level down: a `0` here would read as "measured, and it was free", which
 * is a claim no absent field justifies. A transcript from a future CLI that
 * renames `total_cost_usd` must leave a hole, not a zero.
 */
export interface RunSessionUsage {
  /**
   * The session the transcript belongs to — the `result` event's own
   * `session_id`, falling back to the transcript's `init` event, `null` when
   * neither carries one.
   *
   * Deliberately NOT this entry's identity, which is the surprise worth
   * recording here: `claude -p --resume` keeps the id it was handed, so an
   * item's `<id>.jsonl`, `<id>-retry-1.jsonl` and `<id>-fix-1.jsonl` all
   * report the SAME session (verified against this machine's own
   * `task-22`/`task-22-fix-1` pair, 2026-09-07). Identity is `kind` + `loop`
   * — the transcript slot the caller named — because that is the thing there
   * is exactly one of per session segment. The plan for this task said
   * "idempotent by sessionId"; on real transcripts that would have made a
   * fix loop's entry OVERWRITE the execute session's, which is precisely
   * what the same plan's next sentence forbids.
   */
  sessionId: string | null;
  /**
   * Which dispatch produced this transcript: the item's first session, a
   * step-5 retry, a step-7 fix loop, or (#628) the continuation of a session
   * the Claude usage limit cut off. Derived from the file name the caller
   * passed (`<id>.jsonl`, `<id>-retry-<n>.jsonl`, `<id>-fix-<n>.jsonl`,
   * `<id>-limit-<n>.jsonl`) and never guessed from the content, for the
   * reason above — the content cannot tell them apart.
   */
  kind: 'execute' | 'retry' | 'fix' | 'limit';
  /** The `<n>` of a `retry`/`fix`/`limit` transcript; absent on an `execute` one, which has no loop to count. */
  loop?: number;
  /** `total_cost_usd`, in whatever the CLI billed — dollars, list price, as the transcript reports it. */
  costUsd: number | null;
  /** `num_turns` — assistant turns in this session segment, the cheapest proxy for "how hard was this item". */
  turns: number | null;
  /**
   * The four token counts, `usage.*` on the result event, kept SEPARATE
   * rather than summed. `cacheReadTokens` routinely runs ~90% of the total
   * (15.2M against 205k fresh on one measured session) and is billed at a
   * different rate, so a single "tokens" number would be dominated by
   * re-read context and say nothing about the work — the same reason
   * `backlog.mjs stop` excludes cache reads from `execute-tokens:`.
   */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  /** `duration_ms` — wall time of the session itself, which is NOT the item's stage time (`itemDurationMs` measures that, and it includes everything around the session). */
  durationMs: number | null;
  /**
   * The model the session ran on: the single key of the result event's
   * `modelUsage`, or every key joined when a session spanned more than one.
   * `null` when the transcript carries no `modelUsage` at all. A joined
   * string rather than an array because this is a label, not a breakdown —
   * the per-model split is in the transcript for anyone who needs it.
   */
  model: string | null;
  /**
   * The largest context any single turn of this session carried: over every assistant event with `message.usage`, the max of input + cache read + cache
   * creation tokens, a missing term counting 0 (#226). The same definition as the retro's `context.peak`
   * (`skills/backlog-retro/tools/lib/sessions.mjs`), so the runner and the retro agree about which sessions were long. `orchestrate.mjs fix-mode` reads it
   * to decide whether a fix loop resumes this session or starts a fresh one. `null` when no assistant event carried usage — "unmeasured", which fix-mode
   * treats as resumable, never as small. Optional because entries written before #226 do not have it.
   */
  peakContextTokens?: number | null;
  /** When the entry was written, not when the session ended — this command runs at inspect time, minutes after. Named for what a reader will do with it (order the entries) rather than promising a precision the source cannot give. */
  endedAt: string;
}

/**
 * One backlog item's full run record. Every field survives the item's whole
 * time in the queue rather than being cleared on a stage change, because the
 * run file is the only place this history exists once a worktree is removed
 * — `sessionId`/`worktree`/`branch` stay populated after `merged` so the
 * drawer (Task 6) can still say which session and branch produced a given
 * merge, and `verification`/`fixLoops` stay populated after a park so a
 * resumed run does not have to re-discover what already happened.
 */
export interface RunQueueItem {
  /** The backlog item's own id — the same id `backlog.mjs` uses. */
  id: string;
  title: string;
  /**
   * The item's story points when the run started, `null` for one nobody had scored. A snapshot, never re-read: the retro compares scores with what the items
   * cost, and a score corrected after the work would make that comparison agree with itself. It gates and orders nothing.
   *
   * Optional for the reason `usage` below is: `init` always writes it, and every run file older than the field has no such key.
   */
  points?: Points | null;
  stage: RunStage;
  /**
   * The headless `claude -p` session working this item, or `null` before
   * dispatch and for an item skipped before dispatch (`needs-answers` from a
   * preflight question, or `ungroomed`) — those two exits never reach the
   * point where a session would exist to record.
   *
   * Written by `stage --session` and by `watch`, and — since bug-52 — filled
   * by `abort` from `<dir>/logs/<id>.jsonl` when still `null`, because a stop
   * inside the dispatch block never reaches `watch`. Never overwritten there.
   */
  sessionId: string | null;
  /**
   * The dispatched child's process id, or `null` for every item that never
   * had one recorded (bug-39).
   *
   * **Mandatory in the TYPE and absent from every run file written before
   * bug-39, and those two facts do not contradict each other.** Required is
   * what makes the compiler the fixture checklist — the same argument
   * `BacklogItem.source` carries — so a constructor that could record a pid
   * and does not goes red rather than quietly writing `undefined`. At RUN
   * TIME, absent and `null` mean the identical thing ("this FIELD holds no
   * pid") and the one reader treats them identically: `resolveItemPid`
   * guards with `Number.isInteger` before anything goes near a signal, so an
   * old run file strands nothing. Since bug-43 that is no longer the same as
   * "nothing to kill" — a `null` here falls through to `<dir>/logs/<id>.pid`,
   * which is where the address actually is for the run a force stop exists
   * to clean up. Do not add a sanitiser for it the way `base` has one:
   * `base` is substituted into commands and must have a value, this one is
   * asked `is there a pid?` and absence is a perfectly good answer.
   *
   * It exists because `abort` is the run-ending command and, until this, the
   * only thing it could end was the run FILE: a driver killed by hand leaves
   * an orphaned `claude -p` executor that nothing anywhere holds an address
   * for, since `run.driver` is `{ sessionId, at }` and a session id is not a
   * process. A stop that cannot reach that child is a force stop in name
   * only. Read by `cmdAbort` alone, and only behind three guards (the item is
   * non-terminal, `pidAlive`, and `ps` naming a `claude` process) — see that
   * function for why a bare `kill` on a recorded pid is not good enough.
   *
   * bug-43 made it the SECOND of two sources rather than the only one, for
   * the run this whole field exists for: the stop gate refuses the
   * `stage <id> dispatched --pid <p>` call that writes it, so a force stop's
   * own run reaches `abort` with `null` here and a live child. `cmdAbort`
   * resolves `<dir>/logs/<id>.pid` first and writes back here whatever it
   * actually signalled, which is the one place anything but `stage` writes
   * this field.
   */
  pid: number | null;
  /** Absolute path of this item's git worktree, or `null` for the same reasons as `sessionId`. */
  worktree: string | null;
  /** The item's working branch name, or `null` for the same reasons as `sessionId`. */
  branch: string | null;
  /**
   * The full sha the item's worktree was cut at: the base's commit when `orchestrate.mjs worktree` made a NEW branch, so what a later session subtracts to
   * find the item's own change. `null` until then, for a branch that was only checked out again (its tip holds work), and when git could not say.
   *
   * Optional for `points`' reason: a run file older than the field has no such key, and a reader treats absent and `null` alike — the cut point is then worked
   * out from the run's pull request or its run branch.
   */
  cutCommit?: string | null;
  /**
   * The `--permission-mode` the headless session was dispatched under, or
   * `null` before dispatch and for an item skipped before it (same reasons
   * as `sessionId`). Recorded because the mode can now vary between runs: it
   * used to be a constant of the design — every session ran under one
   * hard-coded `--dangerously-skip-permissions` — and is now `auto`, a rung
   * whose classifier can genuinely refuse a call. A denial found in a
   * transcript is only interpretable next to the mode that produced it.
   * Deliberately a free string rather than `PermissionMode`: the CLI's own
   * `--permission-mode` accepts six values (`manual` and `dontAsk` among
   * them) and `PERMISSION_LADDER` names four, so narrowing this to the
   * ladder would make the field unable to record a mode that was actually
   * used.
   */
  permissionMode: string | null;
  /**
   * How many times this item has gone through the fix-and-re-review loop in
   * the *current* run attempt. Reset by a fresh `init`, not carried across a
   * park-then-resume from an earlier run — a past exhaustion is history that
   * belongs in `attention`, not a count this run's loop cap has to weigh.
   */
  fixLoops: number;
  /**
   * First-arrival timestamp for each stage this item has actually visited,
   * keyed by the stage name. `Partial` because an item's route through
   * `RunStage` is not the full member list even on a clean run (verify is
   * skipped along with merge for anything that exits early), and a
   * fix-and-re-review loop revisits `reviewing`/`fixing` without adding a
   * second key — only the first arrival is kept, so this is a shape record,
   * not a full event log.
   */
  stageAt: Partial<Record<RunStage, string>>;
  /** Verify-step output, oldest first; `[]` for an item that never reached verify. */
  verification: RunVerification[];
  /**
   * Unanswered preflight questions, verbatim, for a `needs-answers` item;
   * `[]` for every other stage. Kept as a plain array rather than folded
   * into `note` because the drawer (Task 6) renders these questions
   * verbatim as a list, not as prose it would have to re-split out of a
   * free-text field.
   */
  questions: string[];
  /**
   * A short free-text explanation for anything the other fields don't
   * already say on their own — why an `ungroomed` item was skipped, or what
   * a `parked` item is waiting on. `null` when the stage speaks for itself
   * (a plain `merged` or `pending` item has nothing to add).
   */
  note: string | null;
  /**
   * What this run decided on its own for this item, under
   * `questionMode: 'decide'` — the questions nobody was there to answer and
   * the answers the runner settled on. `[]` for every item that never had to
   * assume anything, which is every item of every `park` run.
   *
   * **Pairs, not bare strings**, unlike `questions` above. That field carries
   * bare strings because at the moment it is written there is no answer to
   * carry; this one exists so the archive can answer "what was asked, *and*
   * what did the runner decide", and half of that pair is useless on its own
   * — an archived question with no answer cannot be told apart from one the
   * run never got to.
   *
   * Written by `orchestrate.mjs assume` and by nothing else, appending rather
   * than replacing so a second question decided later in the same item's
   * pre-flight does not erase the first. `ArchiveQueueItem` is
   * `Omit<RunQueueItem, 'verification'> & {…}`, so this field reaches the
   * archive payload with no second declaration — which is the whole point of
   * putting it on the queue item rather than inventing a parallel structure
   * beside `attention`.
   */
  assumptions: { question: string; answer: string }[];
  /**
   * When `stage <n> merged` found this item's work pushed to a `pr` run's run branch, written before it asks for the issue to be closed (#1022). The stage
   * follows the close, so an item with this and another stage is one whose close was never confirmed: its issue may be closed, and the run's pull request
   * carries its work all the same. `orchestrate.mjs` alone reads it.
   *
   * Absent under every other merge mode, for an item that never landed, and in every run file older than the field.
   */
  landedAt?: string;
  /**
   * When `orchestrate.mjs reopen-merged` opened this merged item's issue again, because the run ended with no pull request (#1022). The stage stays `merged`:
   * that is what happened in the run. `pr-draft` reads it to add a `Closes #<n>` line, so a pull request opened later by hand closes the issue.
   *
   * Absent for every item whose issue was left closed, which is nearly all of them, and in every run file older than the field.
   */
  reopenedAt?: string;
  /**
   * What every session dispatched for this item cost (task-27), one entry
   * per transcript, oldest first. Written by `orchestrate.mjs usage` at
   * inspect time — see `RunSessionUsage` for the shape and for why identity
   * is the transcript slot rather than the session id.
   *
   * OPTIONAL, and it is the first field on this interface that is: every run
   * file written before this task exists on disk right now and is served
   * without the key by both archive endpoints, so the client must read a missing
   * key as "this run predates the feature" rather than as an empty run. That
   * is also why it is not `[]`-defaulted anywhere on the way through — the
   * distinction between "no sessions recorded" and "recorded nothing" is the
   * one the Runs view renders (absent usage renders nothing, never `$0.00`),
   * and a default at the seam would erase it before the view could ask. The
   * server does drop a malformed entry, and the key when it is no array (#885).
   */
  usage?: RunSessionUsage[];
  /**
   * The claim comment this run holds the item's issue with, on a TRACKER
   * project only (task-47). Present once `stage <n> preflight` has WON the
   * claim, and absent everywhere else — every files run, and every tracker
   * item the run has not reached or lost.
   *
   * Just the comment id, and deliberately nothing else. The claim's own
   * contents live on GitHub, where every machine can read them; what this
   * machine needs locally is the one number that says WHICH comment to edit
   * next — `heartbeat` and `release` both take it, and neither can rediscover
   * it without a request. Storing a copy of the record beside it would be a
   * second source of truth for a thing the protocol says is authoritative
   * exactly once, in the comment.
   *
   * Optional for the reason `usage` above is: every run file already on disk
   * predates it, and both archive endpoints leave an absent one absent.
   *
   * `handedOver` marks a claim this run HOLDS NO MORE: a resume found the stop's claim ended by somebody and did not take it back. The comment is still this
   * run's own, so the id stays: `finished` is stamped on it like on any other, and without that an item the run stopped last would leave other machines
   * showing the run as open. Nothing beats it, releases it or claims it again, save a `stage` that puts the item back to work or stops it for a person
   * again (`parked`, `needs-answers`), which stores a new claim.
   */
  claim?: { commentId: number; handedOver?: true };
  /**
   * How much of `usage` the current claim's counters already carry (#267), as the same billable totals `orchestrate.mjs` sums at release: wall-clock
   * milliseconds and non-cache-read tokens. Written by `stage` when it takes a claim on an item that already has usage — in practice the re-claim on leaving
   * `parked`, whose seed is the counters the park's release wrote — and subtracted at the next release, so the pre-park spend is billed once. Absent means
   * the claim's base carries none of it. Tool-internal bookkeeping: nothing on the server or the client reads it.
   */
  claimBilled?: { ms: number; tokens: number };
}

/**
 * One entry in the run's surfaced list of things a human should look at:
 * an unanswered preflight question, a merge left parked, or an item that
 * used up its fix-and-re-review loops without converging. Deliberately not
 * one-to-one with a *current* queue stage — `id` names the queue item this
 * is about, but the item may have since been resumed and moved on (a
 * `parked` merge that got checked out and merged by hand, say), so this list
 * is a log of what happened, not a live filter over `queue`.
 */
export interface RunAttention {
  /** The `RunQueueItem.id` this entry is about. */
  id: string;
  kind: 'needs-answers' | 'parked' | 'fix-exhausted';
  /** Human-readable detail — what happened and, where relevant, what unblocks it. */
  detail: string;
}

/**
 * Fifteen minutes. The orchestrator's watch loop (Task 5) heartbeats — i.e.
 * re-stamps `OrchestratorRun.updatedAt` — at most roughly every 9.5 minutes
 * even when nothing else changes, so any single missed beat still leaves the
 * run under this threshold; only two consecutive missed beats (a genuinely
 * wedged or crashed process, not a slow item) push `updatedAt` stale enough
 * for the UI to call the run dead and offer resume/abort. This is the one
 * freshness number in the app — every "is this run still alive" check reads
 * this constant rather than hard-coding its own guess.
 */
export const RUN_STALE_MS = 15 * 60 * 1000;

/**
 * The orchestrator's run-state file for one project, as written by
 * `orchestrate.mjs` (Task 3) at `~/.backlog-manager/orchestrator/<project
 * key>/run.json`. The server hands it on with its damaged entries repaired
 * (`sanitizeRun`, server/src/orchestrator/orchestrator.service.ts) and otherwise as written — this
 * app never writes one. `status` mirrors the run file's own lifecycle, not
 * any one item's: `running` until every queued item has left the pipeline
 * (merged or otherwise), then `done`; `aborted`/`failed` record how a
 * non-`running` run file got that way rather than staying `running` forever.
 */
export interface OrchestratorRun {
  /** Identifies one run's archived file among `runs/<runId>.json` siblings for the same project. */
  runId: string;
  /** The registered project's absolute path — the same string as `RegistryProject.path`. */
  project: string;
  /**
   * `paused` (task-17) is the fifth member and the only one with a future:
   * the run stopped itself at an item boundary because the board asked it
   * to, and `orchestrate.mjs unpause` — the sole writer of that transition —
   * is what puts it back to `running`. It is deliberately a status rather
   * than a flag beside one: everything that already branches on "is this run
   * still going" (the watchdog, which only ever walks `running`; `init`,
   * which archives any non-`running` file; `runClaimBlock`) gets the right
   * answer for free, where a `running` run carrying a `paused: true` flag
   * would have needed each of them taught about it separately.
   */
  status: 'running' | 'done' | 'aborted' | 'failed' | 'paused';
  startedAt: string;
  /** Re-stamped on every write to the run file — the heartbeat `RUN_STALE_MS` measures against. */
  updatedAt: string;
  /**
   * When this run last came back from `paused`, written by
   * `orchestrate.mjs unpause` and by nothing else — not `heartbeat`, which
   * stays a pure `updatedAt` stamp that never touches a status or this field.
   *
   * Optional because every run file written before task-17 lacks it, and
   * because a run that was never paused never gains one; both read as "this
   * run has only ever begun once", which is exactly what `startedAt` alone
   * already says.
   *
   * Read by both copies of the pause-effectiveness predicate (the tool's
   * `pauseRequestEffective` and the server's, `pause-control.util.ts`) as the
   * later of the two clocks a request must post-date: a request that paused
   * this run is retired the instant the run resumes, so the resumed session
   * does not immediately pause itself again on the same file.
   */
  unpausedAt?: string;
  /** The `--max` the run was started with, or `null` for "work the whole gated queue". */
  maxItems: number | null;
  /**
   * The branch this run gates its queue at, cuts each item worktree from, and
   * merges each finished item into — `init --base`'s value, or `'main'` when
   * the flag was omitted. It is the run's answer to "where did this work
   * land", and after the fact nothing else can answer it: the merge commits
   * themselves are on the base, not in any file this app keeps.
   *
   * **Required, not optional**, unlike `unpausedAt` and `driver` below, and
   * that is the whole reason it is declared this way. An optional `base`
   * would make every reader — the detail sheet, the archive, any predicate
   * that ever wants to know which branch a run wrote to — re-implement
   * `?? 'main'` for itself, and the first one to forget would silently read
   * a `feature/x` run as a `main` run. That is exactly the mistake
   * `mergeModeEffective` one field below exists to prevent, so this field
   * declines to repeat it.
   *
   * A run file written before task-44 has no `base` on disk. That absence is
   * resolved to `'main'` **once**, in the server's run reader
   * (`orchestrator.service.ts`), at the point it parses the file — which is
   * what makes this required field total for every consumer above that
   * layer. The mode those older runs actually had was `main` and nothing
   * else, so the resolution is a statement of fact rather than a default
   * papering over an unknown. Nothing rewrites an archived run on disk.
   *
   * There is deliberately no `baseEffective` and no `baseNote` beside it, the
   * three-field shape `mergeMode` needs directly below. Nothing degrades a
   * base mid-run: a base that cannot be merged into parks the item, and a
   * parked item is already a recorded state with its own detail. A second
   * field here would record a divergence that cannot occur.
   */
  base: string;
  /**
   * The working tree the run merges in, as `orchestrate.mjs merge-check` last resolved it — the tree that has `base`
   * checked out. **Absent until the first `merge-check`**, and absent for every run file written before it existed (and
   * for a branch-mode run, which never merges), so a reader treats absence as "nothing to clean up", never as an error.
   *
   * `created` is true only when THIS run made that worktree (`.worktrees/_base-<sanitised base>`), and once true it
   * stays true for that path: it is what lets §10's finishing step, and a resumed session that never saw the run's
   * earlier turns, remove exactly the base worktree the run made and nothing the person made.
   */
  baseTree?: { path: string; created: boolean };
  /**
   * What this run was ASKED to do — `init --merge-mode`'s value, or
   * `'merge'` when the flag was omitted. Never rewritten after `init`: it is
   * the answer to "what did the user request", and `mergeModeEffective`
   * below is the separate answer to "what is the run actually doing". The
   * two are split into two fields rather than one because an archive that
   * only kept the final effective mode could no longer tell a run that
   * *chose* branch mode up front apart from a run that started in merge
   * mode and was degraded into branch mode by a denied merge — exactly the
   * distinction a post-mortem on a run like that needs.
   */
  mergeMode: MergeMode;
  /**
   * What this run is actually doing right now. Starts equal to `mergeMode`
   * and only ever moves `merge` → `branch` or `pr` → `branch`, never back — a run can be
   * denied a merge mid-queue (§5.2 of the design) and fall back to leaving
   * branches for the rest of the queue, but nothing pushes it the other way:
   * once a run has proven the classifier will refuse it, retrying merge mode
   * on a later item would just repeat the four-hour failure this field
   * exists to prevent.
   */
  mergeModeEffective: MergeMode;
  /**
   * Why `mergeModeEffective` differs from `mergeMode`, or `null` when they
   * still agree. Set once, at the moment a merge is denied — see
   * `mergeModeEffective`'s own comment for why that move is one-directional
   * and this note is never cleared back to `null` afterwards.
   */
  mergeModeNote: string | null;
  /**
   * The branch the run's pull request is opened INTO under `pr` mode, or `null`
   * under `merge` and `branch` (and in any run file written before `pr`
   * existed). Spec P4: under `pr` the run's `base` is the RUN branch, so every
   * reader that already trusts `base` — the merge gate, the worktree cut,
   * `merge-check`, `cleanup`, `--resume`, the claim, remote runs — does the right
   * thing unchanged, and the one place that needs the original destination reads
   * this field instead. Written once by `init`; resolved by the server's
   * `sanitizeMergeFields`, which is why it is required here.
   */
  prTarget: string | null;
  /**
   * The URL of the pull request the run opened, or `null` until it has opened
   * one (and always under `merge` and `branch`). Spec P5: recorded in the run
   * file, and not only in the final summary text, so the Runs detail sheet can
   * link to it. It becomes an `href`, so `sanitizeMergeFields` only lets a
   * value through that `isPrUrl` (shared/agent.ts) accepts.
   */
  prUrl: string | null;
  /**
   * What this run does with an item's open questions when nobody can answer
   * them — `init --question-mode`'s value, or `'park'` when the flag was
   * omitted. Written once by `init` and never touched again by anything.
   *
   * **One field, not three**, deliberately unlike `mergeMode` directly above.
   * That one needs `mergeModeEffective` and `mergeModeNote` because a denied
   * merge moves a run from `merge` to `branch` mid-queue and the archive has
   * to answer "did this run merge, and was that the plan?". Nothing moves
   * `questionMode`: there is no mid-run event that degrades `decide` into
   * `park` or promotes the reverse. A second field would record a divergence
   * that cannot occur, and every later reader would spend real time working
   * out which of the two to trust.
   *
   * A run file written before this field existed simply lacks it, and absent
   * means `park` — the mode whose behaviour those runs actually had. The
   * archive endpoints leave the key absent, so tolerating that absence is
   * a display concern in `RunDetail`, not a migration.
   */
  questionMode: QuestionMode;
  /**
   * How many fix loops an item of this run gets — `init --fix-loops`' value, or `FIX_LOOP_LIMIT_DEFAULT` when the flag was omitted. Written once by `init`; a
   * resume keeps it. An item's own `fixLoops` is the count held against it, and may end up higher: a person at the keyboard can say "keep fixing".
   *
   * **Absent means a run on another machine**, and there it means unknown, never 2: a claim comment publishes an item's count and no limit. A LOCAL run always
   * has it, because `sanitizeMergeFields` reads a file without a usable one as the default — what every run before this field really had.
   */
  fixLoopLimit?: number;
  /**
   * Which session is driving this run (bug-19) — its `CLAUDE_CODE_SESSION_ID`
   * and when it took the run over — or `null` for a run nobody has claimed.
   *
   * Written by `orchestrate.mjs init` and `orchestrate.mjs claim`, read back
   * by every mutating command in that same tool, and by **nothing on this
   * side of the wire**: no server route derives anything from it and no view
   * renders it. It is declared here because the run file is a contract shared
   * with `shared/types.ts` (the tool's own key-set test asserts `init`'s
   * output against this repo's fixture), and because the archive endpoints
   * pass this field on unchecked — a field the type did not know about would be
   * dropped from nothing, but would also be invisible to anyone reading this
   * declaration to find out what a run file contains.
   *
   * `--resume` is not a command, it is a prose flow carried out with the
   * ordinary ones, so `init`'s lock never sees it and two resume sessions —
   * one from this app, one from the dashboard's own session-resume, which
   * this app can neither request nor observe — could both drive one run file
   * to a merge. The lease is what makes the survivor deterministic; see
   * `orchestrate.mjs`'s own "the driver lease" comment for the mechanism, and
   * why last-writer-wins is safe for `claim` alone.
   *
   * **Optional, and absent means unclaimed rather than locked.** Every run
   * file written before this existed lacks it, and a missing field must never
   * be able to strand a run.
   *
   * `aborting` (bug-54) is present only on a lease `orchestrate.mjs abort`
   * took, and equals its `at`: it is how a second abort — one board Stop
   * reaches a live run twice, once through the driver's `watch` and once
   * through the session the server spawns — sees that another session is
   * already ending the run and refuses with exit `7`. `claim` never writes it.
   * The server reads the run file but does nothing with this field.
   */
  driver?: { sessionId: string; at: string; aborting?: string } | null;
  /**
   * The reviewer this run's reviews used, as `init` recorded it from the run's review flags. Optional: a run file written before reviewer configuration
   * existed lacks it, and absent renders as "Reviewer: default". The server's run sanitiser keeps it only when `parseReviewConfig` accepts it, so a
   * hand-edited or half-written record reads back as absent rather than reaching the client in a shape `reviewerLabel` cannot name.
   */
  reviewConfig?: ReviewConfig;
  queue: RunQueueItem[];
  attention: RunAttention[];
}

/**
 * `GET /api/orchestrator/runs` (Task 8) — one entry per project with any run
 * history, each run annotated with what the run file alone cannot say:
 * `fresh` is the `RUN_STALE_MS` freshness check the server performs once so
 * every client doesn't re-implement it against its own clock, and
 * `pastRuns` is a count the client has no other way to obtain (it is a
 * count of the RUN FILES on the server's filesystem — `runs/*.json`, since
 * task-31 put each archived run's sidecar directory in that same listing —
 * not a field the run file carries about itself). `watchdog` (orchestrator-watchdog design, Task 2)
 * is optional for a reason distinct from `fresh`/`pastRuns` being mandatory:
 * every run this endpoint lists has a freshness fact and a history count
 * whether or not anyone is watching it, but a watchdog record only exists
 * once a run has actually BEEN a watchdog subject — `status === 'running'
 * && !fresh`, the crashed case (see `RunWatchdog` below). A fresh, healthy
 * run was never armed against, so there is nothing true to attach to it;
 * forcing the field to be present with some placeholder value would make
 * every caller branch on a default that means nothing, instead of on
 * absence, which means exactly "this run has never crashed."
 */
export interface OrchestratorRunsPayload {
  /**
   * `pauseRequested` (task-17, design §2.3) is mandatory like `fresh` and for
   * the same reason: it is a fact the server can state about EVERY run it
   * lists, not one that only some runs have ever had. It is derived per
   * request — the control file read and the effectiveness predicate applied
   * against this very run — and never stored anywhere, because a stored copy
   * would be a second answer to a question whose inputs (the file, the run's
   * `startedAt`/`unpausedAt`) both move underneath it. Same posture as
   * "Groomed is derived" and the watchdog's `exhausted`.
   *
   * `stopRequested` (bug-39) is its sibling in every one of those respects —
   * mandatory, derived per request, stored nowhere — and is read from the
   * SAME control-file read in the same loop, which is what makes the two
   * mutually exclusive rather than merely usually so.
   *
   * **Both sides read this ONE field; neither re-derives it, and it is
   * deliberately NOT a third input to `watchdogStoodDown`.** That predicate
   * answers "will the sweeper spawn a resume", and the board renders its hand
   * Resume on the same answer being TRUE — so folding a stop into it would
   * make the board offer a Resume on precisely the runs a person just
   * stopped. A stop must suppress BOTH sides, which one boolean read verbatim
   * by two readers does and two agreeing expressions do not.
   */
  runs: Array<OrchestratorRun & { fresh: boolean; pastRuns: number; pauseRequested: boolean; stopRequested: boolean; watchdog?: RunWatchdog }>;
  /**
   * Projects this server has spawned an orchestrator session for that have
   * not yet produced a run file — the starting-run placeholder (task-14).
   * See `StartingRun` below for what one entry is and how long it lives.
   *
   * **A separate top-level array, deliberately NOT a `status: 'starting'`
   * member of `runs` above.** `OrchestratorRun` is documented (its own
   * comment) as a read of a file `orchestrate.mjs` wrote, and
   * `runs` is iterated by `aggregateRuns` (client/src/lib/run-stats.ts), by
   * `ArchiveView` and by `RunsView`. A synthetic member of that array would
   * reach every one of those consumers plus every `RunStage`/`RunStatus`
   * exhaustiveness site, and each would have to learn to skip a run that
   * has no queue, no runId and no startedAt — for a card that exists for a
   * minute or two. A separate field reaches only what opts into reading it,
   * which today is the Board's claim gates (`runClaimBlock`) and the Runs page.
   */
  starting: StartingRun[];
  /**
   * Runs on a TRACKER project that another machine drove (task-48, spec
   * §7.3) — assembled from the tracker cache's claim comments, never from a
   * file. See `RemoteRun` for one entry.
   *
   * **A separate top-level array, never members of `runs`**, the precedent
   * `starting` set one field up, and for a stronger reason than that one's.
   * `runs` means "this machine's run files, one per project", and three
   * things lean on exactly that: the `RUN_IN_PROGRESS_CODE` lock, which would
   * 409 a local Orchestrate because another machine is draining the same
   * project (spec §7.4 says two machines must NOT block each other — the
   * claims keep them disjoint); `runClaimBlock`; and the watchdog, which must
   * never try to resume a run whose driver is on another machine. Keeping
   * remote runs out of `runs` leaves all three local-only with no change.
   *
   * Required rather than optional so the compiler finds every fixture that
   * builds a payload. `OrchestratorService.runs()` fills `[]` — the service is
   * the run-state directory's reader and knows nothing about claims — and the
   * controller overwrites it, so a direct caller of the service (the agents
   * lock, `resume()`) sees none.
   */
  remote: RemoteRun[];
  /**
   * Launches this server sent to a REMOTE machine's dashboard that no claim on the tracker shows yet (multi-dashboard task 6) — `RemoteStartingService`'s
   * live entries, listed by the controller, which is also what sweeps that map. See `RemoteStarting` for one entry.
   *
   * **A sibling of `starting`, never members of it**, for the reason `remote` is not in `runs`: `starting` is what `runClaimBlock`, the orchestrate lock and
   * the local expiry rules (bug-21, bug-57) read, and a remote launch must block none of them — remote runs never block this machine's own (spec, "Starting
   * on <machine>"). Required like `remote` so the compiler finds every fixture; `OrchestratorService.runs()` fills `[]`, so its direct callers see none.
   */
  remoteStarting: RemoteStarting[];
  /**
   * The machine's Claude usage hold (#628): the reset this machine is waiting for before any agent work starts again, or `null` when nothing holds. Set by the
   * controller, never by `OrchestratorService.runs()` (which fills `null`, so its direct callers — the orchestrate lock and `resume()` — never see one), from
   * two sources combined by `combineHolds` (`server/src/orchestrator/usage-hold.util.ts`): the hold file a limited transcript wrote, read per request, and
   * the home dashboard's usage meter as the watchdog's sweep last saw it, used only while that reading is fresh. The later `until` wins. Required like
   * `remoteStarting` so the compiler finds every fixture.
   */
  usageHold: UsageHold | null;
}

/**
 * One usage hold, whichever source said it (#628). `source: 'transcript'` is the hold file `orchestrate.mjs` writes when a session's transcript ends on the
 * usage limit, and carries the run and item it came from; `'meter'` is the home dashboard reporting a window at 100 %, and carries none. `resetKnown: false`
 * means the reset was not announced and `until` is a guess — the board says so with a `~`. `window` is the limit's window when it is one of the two the
 * account has, else `null`.
 */
export interface UsageHold {
  until: string;
  resetKnown: boolean;
  source: 'transcript' | 'meter';
  window: 'five_hour' | 'seven_day' | null;
  message: string | null;
  project: string | null;
  runId: string | null;
  itemId: string | null;
}

/**
 * A run derived from the claim comments one tracker repository carries
 * (task-48), for a run whose `run.json` is on some OTHER machine.
 *
 * An `OrchestratorRun` so every reader that draws a run can draw this one, plus
 * three facts the claims answer: `fresh` (`running`, and the newest heartbeat in
 * the group inside `RUN_STALE_MS`, as `runs` computes it from a file's `updatedAt`),
 * `remote: true` (the discriminator — a literal, so a narrowing reads it) and
 * `repo` (`owner/name`, the one thing a claim names that this machine's
 * `project` path does not).
 *
 * `project` is THIS machine's registry path for the repo, never anything the
 * claim said: a claim carries no path, and another machine's would mean
 * nothing here. A repo registered twice (a second checkout) has two such paths,
 * so `project` is only the first of `projects`, and "is this run that
 * project's" is `runIsOf` (`shared/agent.ts`), never a compare of `project`. `driver` is `null` and `mergeModeNote` is `null` — neither is
 * published — and `mergeMode` equals `mergeModeEffective`, because a claim
 * publishes only the effective mode (`ClaimRun.mergeMode`).
 *
 * The queue holds only the items the run has CLAIMED. An item the run has not
 * reached yet has no comment and cannot be seen from here, which the Runs page
 * says rather than hiding.
 */
export type RemoteRun = OrchestratorRun & {
  fresh: boolean;
  remote: true;
  repo: string;
  /**
   * Every registered path of the repo on this machine, in registry order, `project` first (#1028). A claim names a repo, not a checkout, so the run is each
   * checkout's alike: a reader that compared `project` answered "no run here" for the second one, and the launch lock let a second driver into the repo.
   * One entry in the common case; never empty. One row per checkout was the other option, and would have counted one run twice in every list and total.
   */
  projects: string[];
  /**
   * The machine the run is on (multi-dashboard task 6): the `host` of the NEWEST claim in the run that carries one — the remote's `BM_MACHINE_NAME`, or
   * `<user>@<hostname>` where that is unset — and `null` when none does, a claim written before `ClaimRecord.host` existed saying nothing about where it
   * was taken. Read by the orchestrate route, which refuses a second launch to the machine already draining the repo (`a run of <repo> is live on <label>`).
   */
  host: string | null;
  /**
   * The run's whole queue length, off the newest claim that publishes one (`ClaimRun.queueTotal`), and never less than `queue.length`. `queue` holds only the
   * items the run has CLAIMED, so a count must be read over this. `null` when no claim publishes it — an older driver — which a reader must say rather than
   * print the claimed count as the total.
   */
  queueTotal: number | null;
};

/**
 * Multi-dashboard (spec 2026-10-22-multi-dashboard-design.md). One board can start work on this machine ("home", id `home`, the dashboard `BM_AGENTS_URL` names)
 * or on another machine's dashboard (a "remote", id = its `name`). the `dashboards` settings document lists the remotes and carries the strategy,
 * threshold and prefer order too — server-side, because the server computes the suggestion. These shapes are the file's and the wire's; the reader/writer is
 * `server/src/agents/dashboards/dashboards-file.util.ts`.
 */

/** How the suggestion picks among offered machines: `prefer` — first in prefer order under the threshold; `headroom` — most headroom; `runway` — least likely to run out. */
export type SuggestStrategy = 'prefer' | 'headroom' | 'runway';

/**
 * One remote dashboard. `url` is its dashboard's origin (spawn/stop/health), `bmUrl` its backlog-manager's origin (read to decide "offered"), `host` the value
 * that machine's claims carry — it must equal `BM_MACHINE_NAME` there, because a stop after a restart routes by it. `models` / `efforts` narrow what that
 * account can run; absent means the whole list. The token is never stored: it is `BM_AGENTS_TOKEN_<NAME>` in the environment.
 */
export interface DashboardEntry {
  name: string;
  url: string;
  bmUrl: string;
  host: string;
  account?: string;
  /**
   * The Claude account an entry ON THIS MACHINE (its `url` is Home's own, `shared/local-dashboard.ts`) launches on: the dashboard's `accountUuid`, with
   * `account` holding its name. Read only while the entry is local; a row that is not local any more keeps it on disk and ignores it, so moving Home back
   * restores the pick. A remote never stores one — its account is the other machine's to choose, and its `account` is a free-text label.
   */
  accountId?: string;
  models?: string[];
  efforts?: string[];
  /**
   * The entry's off switch: `false` is off and absent is on, so an entry nobody switched off is stored as it always was. Off means the offers, the machines
   * read and a launch never contact it, while everything stored on it stays and a Stop still reaches it. Written by `POST /entries/enabled` alone.
   */
  enabled?: false;
}

/**
 * What an entry POST may send: `bmUrl` and `host` may be left out, and the server stores their defaults (`validateEntry`); what it reads back is a
 * `DashboardEntry`. `accountId: null` clears a local entry's pick (POST /home's rule for the same fact); absent keeps it. The off switch is not here: a save
 * keeps the stored one, so an edit never switches a dashboard back on. Every field but `accountId` is `DashboardEntry`'s own, because that is the type
 * `validateEntry` reads the body through: a field declared again here could be renamed here alone, and the server would store its default instead (#935).
 */
export type DashboardEntryInput = Omit<DashboardEntry, 'bmUrl' | 'host' | 'accountId' | 'enabled'> &
  Partial<Pick<DashboardEntry, 'bmUrl' | 'host'>> & { accountId?: string | null };

/** This machine's own presentation: everything optional, and home's URL and token stay `BM_AGENTS_URL` / `BM_AGENTS_TOKEN`, never in the file. */
export interface HomeEntry {
  label?: string;
  account?: string;
  /** The Claude account this board's launches on home run on: the dashboard's `accountUuid`. `account` holds its name then. Absent is the dashboard's default. */
  accountId?: string;
  models?: string[];
  efforts?: string[];
}

/**
 * `POST /api/dashboards/entries`'s body. An edit always sends `replaces`, the stored name of the entry it is about, renamed or not, and that entry keeps its
 * place in the prefer order. An add never does, and is refused when the name is taken (#1142).
 */
export interface DashboardEntryWrite {
  entry: DashboardEntryInput;
  replaces?: string;
}

/** `POST /api/dashboards/entries/delete`'s body: the remote's name, spelled exactly as the stored row. */
export interface DashboardNameRequest {
  name: string;
}

/** `POST /api/dashboards/entries/enabled`'s body: the off switch of one remote. */
export interface DashboardEnabledWrite {
  name: string;
  enabled: boolean;
}

/**
 * `POST /api/dashboards/home`'s body, a patch: an absent key keeps what is stored and `null` clears it back to its default. At most one of `account` and
 * `accountId` may ride, since they describe one fact.
 */
export type DashboardHomePatch = { [K in keyof HomeEntry]?: HomeEntry[K] | null };

/** `POST /api/dashboards/settings`'s body, a patch: an absent key keeps what is stored. `order` names every configured machine, `home` included, once each. */
export type DashboardSettingsPatch = Partial<Pick<DashboardsFile, 'order' | 'strategy' | 'threshold'>>;

/** The dashboards settings as the server reads them AFTER normalisation; every stored key but `dashboards` may be missing. */
export interface DashboardsFile {
  home?: HomeEntry;
  dashboards: DashboardEntry[];
  order?: string[];
  strategy?: SuggestStrategy;
  threshold?: number;
}

/** One Claude account of the home dashboard, as the Home sheet's select draws it. No folder and no e-mail address ever rides here. */
export interface HomeAccount {
  id: string;
  name: string;
  plan: string | null;
  signedIn: boolean;
  fiveHourPct: number | null;
  weekPct: number | null;
}

/** Answer to `GET /api/dashboards/accounts`. `accounts` is `null` when there is no list to read: agents off, the dashboard down, or one too old for the route. */
export interface HomeAccounts {
  accounts: HomeAccount[] | null;
  defaultId: string | null;
}

/** One machine's usage as the dashboard reports it: percent used (0–100) per window, the weekly projection and when it was fetched. */
export interface MachineUsage {
  fiveHour: { pct: number; resetsAt: string | null };
  week: { pct: number; resetsAt: string | null };
  projection: 'safe' | 'runs-out' | 'unknown';
  exhaustAt: string | null;
  fetchedAt: string;
}

/**
 * The HOME dashboard's five-hour usage reading as `GET /api/dashboards/usage` serves it to `tick.mjs decide`: the window's percent used and its reset, plus the
 * reading's OWN fetch time. The route is the one judge of freshness (stale, past-reset and unreachable are all `null` there), so a consumer trusts any reading.
 */
export interface HomeUsageReading {
  fiveHour: { pct: number; resetsAt: string | null };
  fetchedAt: string;
}

/**
 * What one dashboard's health probe answered — `AgentsStatus` minus `projectPaths`, which is a per-project fact about the HOME dashboard and has no meaning for a
 * remote machine's row. Kept as its own shape so the Dashboards page can draw one dot per machine from one predicate (`dispatchDotTone`, shared/agent.ts) with no
 * machine special-cased; `AgentsStatus` stays as it is and is assignable to this, so Home's existing status feeds the same reader unchanged.
 */
export interface MachineHealth {
  enabled: boolean;
  reachable: boolean;
  remoteAnswer: boolean;
  spawnAvailable: boolean;
  spawnMaxPermission: PermissionMode | null;
  /** Why `reachable` is false. Rendered verbatim. */
  error?: string;
  /**
   * The dashboard's own `desktopAvailable`: its Mac can open the Claude desktop app. **Absent, never `false`** — the dashboard's own encoding for a flag an
   * older build does not send — so a dashboard from before desktop launches reads exactly as one that says no. It describes only the Mac that answered.
   */
  desktopAvailable?: true;
  /** The dashboard's `launchSurfaceDefault` (its Shared setting), when it sent a known one. Only ever a preselection; see `AgentPlan.launchSurface`. */
  launchSurfaceDefault?: LaunchSurface;
}

/** One machine's health plus its usage and how old that usage is; `usage` is `null` past the freshness limit, `usageAgeMs` is `null` only when never obtained. */
export interface MachineStatus extends MachineHealth {
  machine: string;
  usage: MachineUsage | null;
  usageAgeMs: number | null;
}

/** The machines route's answer: one entry per machine, in the page's order. */
export interface MachinesStatus {
  machines: MachineStatus[];
}

/** One machine as a launch surface sees it for one project: offered or not (with the reason it is not), its usage, and what it can run. */
export interface MachineOffer {
  machine: string;
  label: string;
  home: boolean;
  /** The dashboard address a browser can open a session of this machine at. `null` on home (a second entry of this machine included): its own agents URL is
   *  Docker-internal, and the per-device Settings `linkBase` is the answer there (#849). */
  url: string | null;
  account: string | null;
  offered: boolean;
  reason: string | null;
  usage: MachineUsage | null;
  usageAgeMs: number | null;
  /** The highest permission mode this machine's dashboard grants a session it spawns, off the health answer the offer was judged from; `null` when the machine
   *  is not offered or its health named none. A launch sheet offers a remote's modes up to THIS and never up to Home's: the two dashboards are configured
   *  apart, and the remote one clamps whatever is above its own (#884). */
  maxPermission: PermissionMode | null;
  models: string[];
  efforts: string[];
}

/** The machine the board suggests; `basis` is `default` when no offered machine had usage figures. */
export interface Suggestion {
  machine: string;
  reason: string;
  basis: 'usage' | 'default';
}

/** Answer to `GET /api/dashboards/offers?project=`: every configured machine for that project, in prefer order, and the suggestion among the offered ones. */
export interface ProjectOffers {
  project: string;
  machines: MachineOffer[];
  suggestion: Suggestion | null;
}

/**
 * The dashboards setting's length and count limits, one declaration each (#778). The server's validators (`dashboards-file.util.ts`, `dashboards.service.ts`)
 * enforce them and answer a 400 naming the number; the client reads the same constants so Settings › Dashboards can stop typing at the limit (`maxLength`),
 * gate Save on a value already longer, and disable `Add dashboard` at the cap — before this they were a server constant plus a hand-kept client mirror of one of
 * the three, and the sheet only learned about the other two from the 400 after Save.
 *
 * Since #824 a remote's Name and Machine name are here too, and those two are more than a length, so each rule comes as a predicate answering the server's own
 * sentence (or `null`): `validateEntry` returns it as the 400 and the sheet draws it beside a held Save. Since #884 the two URLs have theirs as well,
 * `dashboardUrlProblem`: a typed `ftp://x` or `my host` used to reach the server and come back as a 400 the sheet could have said itself. Since #935 so do
 * the label and the account, whose sentences the sheet spelled by hand and, for the label, differently.
 */
export const DASHBOARD_LABEL_MAX = 24;
export const DASHBOARD_ACCOUNT_MAX = 40;
export const DASHBOARD_MAX_REMOTES = 8;
export const DASHBOARD_NAME_MAX = 24;
export const DASHBOARD_HOST_MAX = 64;

/**
 * The bounds of the suggestion's threshold, a whole percent. A request outside them is a 400, a stored value is clamped into them, and the Suggest card rounds
 * and clamps what was typed before it posts, so a person never meets that 400.
 */
export const DASHBOARD_THRESHOLD_LIMITS = { min: 1, max: 100 } as const;

/** Why `label` cannot be a machine's label, or `null`. Judges the text as given, so a caller trims first; that a BLANK one means "the default" is each caller's own rule. */
export function dashboardLabelProblem(label: string): string | null {
  return label.length < 1 || label.length > DASHBOARD_LABEL_MAX ? `label must be 1–${DASHBOARD_LABEL_MAX} characters` : null;
}

/** Why `account` cannot be an account label, or `null`. An empty one is no problem: it is how a form clears the label. */
export function dashboardAccountProblem(account: string): string | null {
  return account.length > DASHBOARD_ACCOUNT_MAX ? `account must be at most ${DASHBOARD_ACCOUNT_MAX} characters` : null;
}

/**
 * A letter, then letters, digits and underscores, up to `DASHBOARD_NAME_MAX` characters in all: the name becomes part of an env var (`BM_AGENTS_TOKEN_<NAME>`),
 * so it holds only what an env var name can — no hyphen, dot or space.
 */
const DASHBOARD_NAME_RULE = new RegExp(`^[A-Za-z][A-Za-z0-9_]{0,${DASHBOARD_NAME_MAX - 1}}$`);

/** Why `name` cannot name a remote dashboard, or `null`. `home` is this machine's own id in every list, so it is refused in any case. */
export function dashboardNameProblem(name: string): string | null {
  if (!DASHBOARD_NAME_RULE.test(name)) return `name must match ${DASHBOARD_NAME_RULE.source}`;
  return name.toLowerCase() === 'home' ? 'name "home" is reserved' : null;
}

/** Why `host` cannot be a machine name, or `null`. An empty one is a problem here; that a BLANK field means "use the name" is each caller's own rule. */
export function dashboardHostProblem(host: string): string | null {
  return host.length < 1 || host.length > DASHBOARD_HOST_MAX || /\s/.test(host) ? `host must be 1–${DASHBOARD_HOST_MAX} characters with no whitespace` : null;
}

/** A URL string as its http(s) origin (path, query and fragment dropped), else `null`. `new URL` throws on a string with no scheme or with whitespace in the host. */
export function dashboardOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * Why `value` cannot be an entry's Dashboard URL (`url`) or Board URL (`bmUrl`), or `null`. The key is a parameter because both keys have the same rule and the
 * sentence names the one that broke it. That a BLANK Board URL means "the default" is each caller's own rule, as it is for the machine name.
 */
export function dashboardUrlProblem(key: 'url' | 'bmUrl', value: unknown): string | null {
  return dashboardOrigin(value) === null ? `${key} must be an http(s) origin` : null;
}

/**
 * Answer to `GET /api/dashboards` — what Settings draws. Carries each entry's URLs (the card edits them) but never a token: `tokenSet` says whether
 * `tokenVar` is non-empty in this server's environment, and the value itself never leaves it. `source` is `file` when the dashboards settings document exists
 * and `default` when none has been saved; a store that cannot be reached is a 503, never a view. `file` is the first-boot import's source path, not where the values live.
 */
export interface DashboardsView {
  source: 'file' | 'default';
  file: string;
  home: { label: string; machine: string | null; url: string; account: string | null; accountId: string | null; models: string[]; efforts: string[]; tokenVar: 'BM_AGENTS_TOKEN'; tokenSet: boolean };
  /**
   * `local` is whether the entry is on this machine (judged now, never stored): a local entry reads Home's token (`tokenVar` is `BM_AGENTS_TOKEN`) and
   * `accountId` is its pick; on every other entry `accountId` is `null`. `account` is present only when it is a label worth showing — beside an `accountId` on
   * a local entry, and only with no `accountId` stored on a remote. `enabled` is the off switch as a plain boolean, always sent.
   */
  dashboards: Array<Omit<DashboardEntry, 'accountId' | 'enabled'> & { enabled: boolean; local: boolean; accountId: string | null; tokenVar: string; tokenSet: boolean; models: string[]; efforts: string[] }>;
  order: string[];
  strategy: SuggestStrategy;
  threshold: number;
}

/**
 * One "a launch was sent to a remote dashboard and has not shown up in that machine's claims yet" record, held in server memory only (never on disk) and for
 * `RUN_STALE_MS` at most. The remote counterpart of `StartingRun`, which is home's.
 */
export interface RemoteStarting {
  kind: 'dispatch' | 'orchestrate';
  project: string;
  machine: string;
  itemId: string | null;
  requestedAt: string;
}

/**
 * One "the board asked for a run and this server spawned it, but
 * `orchestrate.mjs init` has not written `run.json` yet" record (task-14).
 *
 * This exists because `GET /api/orchestrator/runs` can only see run files,
 * and the first one is written in SKILL.md §2 — so the dashboard spawning
 * `claude -p`, the session booting, the model reading a 1360-line SKILL.md
 * and the §1 `plan` turn are all invisible, 1–5 minutes of a board that
 * looks like the click did nothing. It closes the FEEDBACK gap only; boot
 * latency is unchanged and nothing here makes a run start sooner.
 *
 * Held in server memory (`StartingRunsService`), never written to disk and
 * in particular never into a run file — CLAUDE.md's single-writer invariant
 * is untouched by this feature, and this is not a cache of anything
 * `orchestrate.mjs` wrote. Consequences worth stating rather than
 * discovering: an API restart forgets every entry (the real run is
 * unaffected — this is a hint about a request this process made, not state
 * anything depends on), and an entry that never gets a matching run file
 * disappears after `RUN_STALE_MS` rather than lying forever.
 */
export interface StartingRun {
  /** The registered project's absolute path — the same string
   *  `OrchestratorRun.project` and `RegistryProject.path` carry, which is
   *  what lets eviction be a plain string compare against a real run. */
  project: string;
  /** ISO timestamp of the moment the spawn SETTLED (not of the request). A
   *  spawn known to have started nothing records nothing; one whose outcome
   *  is unknown (a timeout, a dropped connection, no session id) is recorded
   *  too, because its session may well be on its way (#877). */
  requestedAt: string;
}

/**
 * `GET /api/settings/timezone`'s answer and `POST /api/settings/timezone`'s body (#241): the ONE zone every clock, day group, week window and created date on
 * every device reads, stored on the API host in its database (the `timezone` settings document). `null` is "unset": each browser keeps its own zone, exactly as
 * before the setting existed. Here rather than on either side for the reason `WatchdogConfig` below gives — the server writes it and the client reads it.
 */
export interface TimeZoneSetting {
  timeZone: string | null;
}

/**
 * The orchestrator watchdog's own configuration — see
 * `docs/superpowers/specs/2026-09-04-orchestrator-watchdog-design.md` §5 for
 * the full "why". Lives beside the run-payload shapes above rather than in
 * `server/src/agents/config.util.ts` (which owns the OTHER three env vars
 * this repo has) because this one is not env-only: it is read and written by
 * both the server (`watchdog-config.util.ts`, the clamp and the file) and the
 * client (the Settings group's `<select>` ladders, design §6.4), and a shape
 * both sides must agree on can only have one definition — the same reason
 * `MergeMode`/`isMergeMode` live here rather than in either side alone.
 */
export interface WatchdogConfig {
  /**
   * The user's own switch (design §1's "Disabled"), orthogonal to the
   * sweeper's phase below: a disabled watchdog still arms, ticks and
   * reports the crashed run it would have resumed — it only ever withholds
   * the resume spawn itself. Watching stays cheap and honest even while
   * spawning is turned off.
   */
  enabled: boolean;
  /** How often the sweeper re-reads every project's run file for staleness, while armed. */
  tickMs: number;
  /**
   * How long a crashed run is left alone after any resume attempt OR
   * failure before the sweeper will try it again (design §1's "Grace") —
   * long enough for a resumed session to reach its first heartbeat even on
   * a bad day, short enough that a genuine crash is not left unattended for
   * the whole window.
   */
  graceMs: number;
  /** How many resume spawns a single crashed run gets before the sweeper marks it exhausted and stops trying. */
  maxAttempts: number;
}

/**
 * The floor, ceiling and default for each numeric `WatchdogConfig` field.
 * Lives here, in `shared/`, rather than as a server-only constant, because
 * BOTH the server's clamp (`clampWatchdogConfig`, `watchdog-config.util.ts`)
 * and the Settings group's `<select>` ladders (design §6.4 — `TICK_LADDER`
 * etc, each a small subset of the range below) read the same triples: if a
 * floor changed on only one side, the UI could offer a value the server
 * would silently clamp away, or the server could accept a value the UI
 * would never let anyone select. One definition rules that drift out rather
 * than relying on two files being edited together forever.
 *
 * The specific numbers are design §5.2's, not chosen here: `graceMs`'s
 * five-minute floor in particular is not a placeholder — the incident this
 * design responds to was an overload event, and a resume spawned into the
 * same overload can take several minutes just to run its first command,
 * against a measured ninety-second time-to-heartbeat on a good day.
 */
export const WATCHDOG_LIMITS = {
  tickMs: { min: 30_000, max: 600_000, default: 60_000 },
  graceMs: { min: 300_000, max: 3_600_000, default: 600_000 },
  maxAttempts: { min: 1, max: 5, default: 2 }
} as const;

/**
 * The config an unreadable, missing or non-object stored watchdog document degrades
 * to — the same "never a 500, always a default" posture the registry and
 * `run.json` readers both already take on a bad file. `enabled: true`
 * because the design's whole premise is a watchdog that watches unless a
 * person turns it off, not one a fresh install has to opt into by hand —
 * the same reasoning `BM_AGENTS` deliberately does NOT follow (that one
 * defaults off because it can spawn a session with file-write permission in
 * another repo; the watchdog can only ever resume a run `orchestrate.mjs`
 * itself already started).
 */
export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  enabled: true,
  tickMs: 60_000,
  graceMs: 600_000,
  maxAttempts: 2
};

/**
 * The sweeper's own three phases (design §1) — NOT the same axis as
 * `WatchdogConfig.enabled` above, which is the user's toggle. `'off'` means
 * `BM_AGENTS` is off (nothing on this server can spawn at all) or
 * `BM_WATCHDOG=off` (the operator's kill switch, §5.1) — either way no timer
 * ever exists. `'idle'` means no run file anywhere says `running`, so
 * nothing is being watched. `'armed'` means at least one does, fresh or
 * crashed alike: a crashed run is still `running` until a human or a
 * resumed session says otherwise, so arming does not wait for trouble, it
 * starts the moment there is anything to lose track of.
 */
export type WatchdogPhase = 'off' | 'idle' | 'armed';

/**
 * Every kind of line the Settings Activity feed (design §6.4) can print.
 * `'armed'`/`'idle'` are phase transitions, not spawn outcomes, logged so
 * the feed can answer "when did watching last start or stop" without a
 * viewer having polled `phase` at the right moment themselves. `'disabled'`
 * is not a phase — it is one tick observing a crashed run while
 * `config.enabled` is false, worth its own line because it is the one
 * situation where the sweeper is doing everything BUT the one thing anyone
 * actually wants from it, and that is worth surfacing on its own.
 */
/**
 * `'stopped'` (bug-39) is the eighth and is unlike the other seven in what it
 * reports: every other kind is something the sweeper did or found out about
 * ITSELF, while this one records that it declined to act because a PERSON
 * asked for this run to end. It is logged once per condition behind its own
 * per-entry flag, the same shape `'disabled'` and `'exhausted'` use and for
 * the identical reason — the event log is a ring buffer and cannot answer
 * "did I already say this".
 */
/**
 * `'stalled'` (bug-35) is the ninth: the sweeper standing down because this
 * run's resumes have been REFUSED `maxAttempts` times in a row, which is a
 * different fact from `'exhausted'` and deliberately not a reuse of it. Both
 * the Activity list and the strip render exhaustion as `exhausted after
 * ${attempts} attempts`, and the state this kind reports is reached with
 * `attempts` still at 0 — not one refusal started a session — so that sentence
 * would be false exactly when it mattered. Logged once per condition behind
 * its own flag, like the three above it.
 */
export type WatchdogEventKind =
  | 'armed'
  | 'idle'
  | 'spawned'
  | 'failed'
  | 'exhausted'
  | 'recovered'
  | 'disabled'
  | 'stopped'
  | 'stalled'
  /** #628 — a crashed run left alone because the machine's Claude usage limit is hit; logged once per outage, never counted against anything. */
  | 'held';

/**
 * One line of the watchdog's own history — entirely separate from a run
 * file's own contents, because nothing here is a fact `orchestrate.mjs`
 * ever records: this is the sweeper's memory of what IT did, not a change
 * to the run it acted on. `project`/`runId` are `null` for an event that is
 * not about one particular run (`'armed'`, `'idle'`). `detail` is the
 * pre-rendered sentence a person reads, not fields for the feed to
 * reassemble — the same choice `RunVerification.tail` makes: a history list
 * is for reading, not recomputing.
 */
export interface WatchdogEvent {
  at: string;
  project: string | null;
  runId: string | null;
  kind: WatchdogEventKind;
  detail: string;
}

/**
 * How many `WatchdogEvent`s the state service keeps before dropping the
 * oldest. A plain number here in `shared/`, rather than a constant private
 * to the server, because the Settings Activity list (design §6.4) is SIZED
 * to this exact cap — its own "showing all N" / empty-state wording reads
 * this constant rather than hard-coding a second `50` that could silently
 * drift from the one the ring buffer actually enforces.
 */
export const WATCHDOG_EVENT_CAP = 50;

/**
 * One crashed run's watchdog record, held by `WatchdogStateService`
 * in-memory (design §4) — never written into `run.json` itself, which stays
 * `orchestrate.mjs`'s alone to touch (design's own non-goals: no durable
 * per-run record of "auto-resumed"). `lastSessionId` is the id a resume
 * spawn returned, the same role `RunQueueItem.sessionId` plays for the
 * original dispatch, so the strip and drawer can link to whichever session
 * is (or was) actually doing the recovery work.
 *
 * `exhausted` rides alongside `attempts` and `maxAttempts` so the strip and
 * the Settings row can render a boolean directly instead of every reader
 * re-deriving the same comparison — but it is DERIVED from those same two
 * numbers at the one place this record is built
 * (`WatchdogStateService.annotate()`, through `watchdogExhausted` in
 * shared/agent.ts), never stored anywhere and never carried forward from an
 * earlier read. It used to be a flag the sweeper set once and never cleared,
 * which is how raising "Give up after" in Settings could restart the sweeper
 * while this field still said it had given up — see `watchdogExhausted`'s own
 * comment for the failure that produced, and `watchdogStoodDown` for why the
 * board and the sweeper must agree about this field to the letter.
 *
 * `failures`/`failing` (bug-35) are that pair's sibling over the other
 * counter: resumes REFUSED in a row since the last one that started a session,
 * and whether that count has reached the same `maxAttempts` ceiling. Derived
 * at the same single place from the same single config read, for the same
 * reason — a `POST /api/agents/watchdog/config` landing between two reads must
 * never be able to publish `failing: true` beside numbers that contradict it.
 * Both are required rather than optional: the compiler is the fixture
 * checklist here, exactly as it is for `BacklogItem.source`.
 */
export interface RunWatchdog {
  enabled: boolean;
  attempts: number;
  maxAttempts: number;
  lastSpawnAt: string | null;
  lastSessionId: string | null;
  lastError: string | null;
  exhausted: boolean;
  failures: number;
  failing: boolean;
}

/**
 * `GET /api/agents/watchdog` (design §4.2) — the whole state the Settings
 * group and the strip's watchdog clause read in one call. `config` rides
 * along rather than needing a second fetch, because every save in Settings
 * has to redraw the State row too: flipping `enabled` changes what the
 * phase-plus-config combination means without the phase itself moving.
 * `watching` (run ids currently `running`) and `events` (newest first, at
 * most `WATCHDOG_EVENT_CAP`) are independent axes on purpose — a viewer
 * needs both "what is being watched right now" and "what happened
 * recently", and a run that just recovered can leave the first list in the
 * same tick that produces the newest line in the second.
 */
export interface WatchdogStatus {
  phase: WatchdogPhase;
  reason?: string;
  nextTickAt: string | null;
  config: WatchdogConfig;
  watching: string[];
  events: WatchdogEvent[];
}

/**
 * The tick breaker's wire shapes (spec `2026-10-22-tick-breaker-design.md`, "Server"). `GET /api/ticks` answers one `TicksPayload`; nothing here is stored as
 * such — `streak`, `halted` and `haltedSince` are derived from a project's `recent` on every read (the server's `tick-breaker.util.ts`, the second copy of the
 * rule `skills/backlog-tick/tools/tick-breaker.mjs` carries), so there is no `halted` flag anywhere on disk to drift from the setting.
 */

/**
 * The bounds on `haltAfter`, "halt a project's ticks after this many failures in a row". Out of range clamps to the nearest bound; a non-integer in the FILE
 * reads as `default` (the `clampAttempts` rule), and in a POST body is a 400. Both the server and `tick-breaker.mjs` hold these three numbers.
 */
export const TICK_HALT_LIMITS = { min: 1, max: 10, default: 3 } as const;

/**
 * The bounds on the tick's two caps as machine-wide settings (#378): `maxPlans`, how many plans may wait in `plan-review` before a tick stops grooming, and
 * `maxPrs`, how many `execute/*` PRs may be open before it stops executing. Same clamp rule as `TICK_HALT_LIMITS`. The range is the SETTING's: a job's
 * `--max-plans 0` / `--max-prs 0` flag still means "this job never grooms / executes" and still wins over the setting, because a number written into one
 * schedule's prompt is a deliberate fact about that schedule. Both the server and `tick-breaker.mjs` hold these numbers.
 */
export const TICK_CAP_LIMITS = {
  maxPlans: { min: 1, max: 10, default: 3 },
  maxPrs: { min: 1, max: 10, default: 2 }
} as const;

/**
 * The bounds on `maxUsage`, the percentage of this machine's Claude five-hour usage window at or over which a tick refuses to do work. A whole number 1-100;
 * an integer outside the range clamps, and a non-integer in the FILE reads as `null` (the cap is off) — `default` is NOT a read fallback, it is only the
 * value the Settings card writes when a person switches the cap on. The skill's `tick-breaker.mjs` holds a hand copy of `min`/`max`.
 */
export const TICK_USAGE_LIMITS = { min: 1, max: 100, default: 80 } as const;

/**
 * What the Settings card writes when a person switches the tick's largest item (`maxPoints`) on. Like `TICK_USAGE_LIMITS.default` it is NOT a read fallback:
 * a file without the key has no limit. Three is the largest score that still means "a few files in one area, nothing unknown".
 */
export const TICK_POINTS_DEFAULT: Points = 3;

/** One finished tick, as `state.json`'s `recent` records it. Strings, not unions: the rule must survive a value a future `tick.mjs` writes that this build
 *  has never heard of (an unknown `outcome` neither counts nor stops a streak). */
export interface TickRecentEntry {
  at: string;
  id: string;
  kind: string;
  outcome: string;
  reason: string;
}

/** The lock a running tick holds — "a tick is running now". Whether it is stale is the reader's call: the TTL is a job flag the server cannot see. */
export interface TickLock {
  kind: string;
  id: string;
  host: string;
  at: string;
}

/**
 * `tick.json`, as the board shows it. `source: 'unreadable'` carries all three numbers — `haltAfter`, `maxPlans`, `maxPrs` — at their defaults for display only
 * and the reason in `error`: the file is never replaced while it is in that state, so the numbers on screen are not settings anyone can act on until a person
 * has fixed the file by hand. `lowRiskAutoMerge` is the one boolean beside them: whether an execute a tick launches in `pr` mode arms auto-merge when the diff
 * classifies as low-risk; absent from the file and in the unreadable state it is `false`, the opt-in default. `maxUsage` is the five-hour usage cap in percent
 * (`TICK_USAGE_LIMITS`), `null` when the cap is off — the file's absence, a non-integer in it, and the unreadable state all read `null`. `maxPoints` is the
 * highest score a tick executes, itself included, and `null` when there is no limit — read by the same absent-means-off rule, except that a whole number between
 * two scores reads as the lower one, so a hand-edited `4` does not switch the limit off. With a limit set, an item nobody has scored is not executed either.
 */
export interface TickConfig {
  haltAfter: number;
  maxPlans: number;
  maxPrs: number;
  lowRiskAutoMerge: boolean;
  maxUsage: number | null;
  maxPoints: Points | null;
  source: 'default' | 'file' | 'unreadable';
  error?: string;
}

/**
 * The six `TickConfig` keys `POST /api/ticks/config` sets, in the order its 400s check them. One list for both sides (#778): the server's controller walks
 * it to validate a body and the client's Settings card writes a `TickConfigPatch` built from it, so a new key is added here once and the compiler then
 * names every place that has to learn it — before this, the client and the server each spelled them out in their own `Pick`, free to drift apart.
 */
export const TICK_CONFIG_KEYS = ['haltAfter', 'maxPlans', 'maxPrs', 'lowRiskAutoMerge', 'maxUsage', 'maxPoints'] as const;
export type TickConfigKey = (typeof TICK_CONFIG_KEYS)[number];
/** The values the Settings card can set — any non-empty subset of `TICK_CONFIG_KEYS` in one write (an empty one is the route's `400 nothing to set`). */
export type TickConfigPatch = Partial<Pick<TickConfig, TickConfigKey>>;

/** `POST /api/ticks/reset`'s body: the halted project, as the absolute path its tick state is kept under. */
export interface TickResetRequest {
  project: string;
}

/**
 * `last-decide.json`: the caps the project's last COUNTING `tick.mjs decide` saw — one that printed `execute`, `groom` or the final `idle`, never a dry run,
 * a `busy`, a halted idle or a `recover`. A display record (#367): `maxPlans` is a dashboard job flag only `decide` sees, so this is the board's one way to
 * know the review cap. `openPrs` is `null` when the tick could not count open PRs.
 */
export interface TickLastDecide {
  at: string;
  verdict: string;
  caps: { openPrs: number | null; maxPrs: number; planReview: number; maxPlans: number };
}

/**
 * One project under the tick home. `streak`/`halted`/`haltedSince` are absent exactly when `error` is set (an unreadable `state.json` — nothing honest to
 * derive them from). `resetAt` is the stamp the project's last Reset wrote, present only when one is on file. `recent` is NEWEST FIRST, the reverse of how
 * `state.json` stores it. `lastDecide` is present only when `last-decide.json` exists AND has its shape — read independently of `state.json`, so an `error`
 * row still carries it, and a broken one never sets `error`: it is a display record, and must not hide the breaker state `error` exists for.
 */
export interface TickProject {
  root: string;
  name: string;
  streak?: number;
  halted?: boolean;
  haltedSince?: string;
  resetAt?: string;
  lock: TickLock | null;
  recent: TickRecentEntry[];
  lastDecide?: TickLastDecide;
  error?: string;
}

/** `GET /api/ticks`. */
export interface TicksPayload {
  config: TickConfig;
  projects: TickProject[];
}

/**
 * `~/.backlog-manager/settings/pr-merge.json`: what a `pr-merge.mjs` run may do. This server writes it and the script reads it; no file means
 * `PR_MERGE_DEFAULTS`, which are off. `repos` holds `owner/name` strings, and the script goes by that list alone, whether or not a project of it is still
 * registered. The script's own reader and the server's are held together by `test/guards/pr-merge-twin.test.ts`.
 */
export interface PrMergeConfig {
  enabled: boolean;
  repos: string[];
  mergeUnstarted: boolean;
  quietMinutes: number;
  limit: number;
  stuckHours: number;
}

/** The keys `POST /api/pr-merge/config` sets, in the order its 400s check them. */
export const PR_MERGE_CONFIG_KEYS = ['enabled', 'repos', 'mergeUnstarted', 'quietMinutes', 'limit', 'stuckHours'] as const;
export type PrMergeConfigKey = (typeof PR_MERGE_CONFIG_KEYS)[number];
export const PR_MERGE_DEFAULTS: Readonly<PrMergeConfig> = { enabled: false, repos: [], mergeUnstarted: false, quietMinutes: 30, limit: 3, stuckHours: 24 };
/** The values the two steppers step through, and the range of the third. */
export const PR_MERGE_QUIET: readonly number[] = [15, 30, 60, 120];
export const PR_MERGE_STUCK: readonly number[] = [6, 12, 24, 48];
export const PR_MERGE_LIMIT = { min: 1, max: 10 } as const;
/** `POST /api/pr-merge/config`'s body: any non-empty subset of the keys. */
export type PrMergeConfigPatch = Partial<PrMergeConfig>;

/** The settings as the board shows them. `unreadable` carries the defaults, which are off, and `<file>: <reason>` in `error`; the file is never replaced
 *  while it is in that state. */
export type PrMergeSettings = PrMergeConfig & { source: 'default' | 'file' | 'unreadable'; error?: string };

export type PrMergeOutcome = 'merged' | 'updated' | 'needs you' | 'not read';

/** One line of the merge log. `seq` only grows. `number` is `null` for `not read`, which is about a repo and not a PR. */
export interface PrMergeLogEntry {
  seq: number;
  at: string;
  outcome: PrMergeOutcome;
  repo: string;
  number: number | null;
  title: string;
  reason: string;
}

/** A PR that needs a person now, as of the last run. `since` is when it started to. */
export interface PrMergeNeed {
  repo: string;
  number: number;
  title: string;
  reason: string;
  since: string;
}

/** The last run, and how many repos it could read. */
export interface PrMergeLastRun {
  at: string;
  repos: number;
}

/** The last run a scheduler made (`--every`), and how often it said it calls. The page decides `not running` from these by its own clock. */
export interface PrMergeScheduled {
  at: string;
  everyMinutes: number;
}

/** `GET /api/pr-merge?since=<seq>`, and what a config POST answers (with no `since`, so its `unseen` counts nothing). `error` is about the script's state or
 *  log file, and while it is set the rest of the answer is that of a job that never ran; the settings file's own fault is `config.error`. */
export interface PrMergePayload {
  config: PrMergeSettings;
  lastRun: PrMergeLastRun | null;
  scheduled: PrMergeScheduled | null;
  newest: number | null;
  unseen: { total: number; needsPerson: number };
  error: string | null;
}

/** `GET /api/pr-merge/log`. `entries` are newest first. */
export interface PrMergeLogPayload {
  entries: PrMergeLogEntry[];
  needs: PrMergeNeed[];
  lastRun: PrMergeLastRun | null;
  error: string | null;
}

/** `GET /api/pr-merge/repos`: the GitHub repos of the registered projects, sorted, each once. */
export interface PrMergeReposPayload {
  repos: string[];
}

/**
 * `RunVerification` with `tail` removed. `tail` is the last few lines of a
 * verify command's own output — useful for diagnosing one run in the live
 * drawer, but it is also ~90% of a run file's bytes (a real 19KB file is
 * mostly test output), and `GET /api/orchestrator/archive` (Task 1) has to
 * hold every run a project has ever produced in one payload rather than
 * just its current run. Keeping `cmd`/`ok` and dropping `tail` is what makes
 * that payload's size grow with run *count* instead of run count times
 * average test-output size; the detail endpoint (Task 2) still serves the
 * full `RunVerification` with `tail` intact for the one run a user actually
 * opens.
 */
export type VerificationSummary = Pick<RunVerification, 'cmd' | 'ok'>;

/** `RunQueueItem` with its verification list summarised the same way. */
export type ArchiveQueueItem = Omit<RunQueueItem, 'verification'> & {
  verification: VerificationSummary[];
};

/**
 * `OrchestratorRun` as the archive listing returns it: tails stripped from
 * every queue item's verification list, plus `current`. `current` exists
 * because a finished run's own file is not proof of where it lives — the
 * latest run for a project stays in `run.json` until the *next* `init`
 * archives it into `runs/<runId>.json`, so `runId`/`status`/`startedAt`
 * alone cannot tell the client "this is the newest run" from "this is one
 * of however many came before it." Without this flag the archive view
 * (Task 4) would have no way to distinguish the entry it should treat as
 * live-until-superseded from ordinary history.
 */
export type OrchestratorArchiveRun = Omit<OrchestratorRun, 'queue'> & {
  queue: ArchiveQueueItem[];
  /** true when this entry came from run.json (the current/latest run),
   *  false for an archived runs/<runId>.json file. */
  current: boolean;
};

/**
 * `GET /api/orchestrator/archive` (Task 1) — every run the orchestrator
 * state directory has ever recorded, across every project, flat like
 * `OrchestratorRunsPayload`. Unlike that payload this carries no `fresh` or
 * `pastRuns` annotation: those exist for the live board strip's "is this
 * run still going" question, which an archive view (Task 4, built for
 * browsing history rather than watching a live run) does not ask.
 */
export interface OrchestratorArchivePayload {
  runs: OrchestratorArchiveRun[];
}

/* ===========================================================================
 * The write side of a tracker project (task-46, spec §6) — the claim protocol's
 * vocabulary and the twelve write routes' request/response shapes.
 *
 * It sits at the END of this file, after `RUN_STALE_MS`, for one mechanical
 * reason worth stating rather than rediscovering: `CLAIM_STALE_MS` is an ALIAS
 * of that constant, and a `const` that reads another `const` declared further
 * down the module hits the temporal dead zone at import time. Everything else
 * in this block is a type, which is erased and could live anywhere; keeping the
 * vocabulary in one place beat splitting it across two sections of the file.
 * =========================================================================== */

/**
 * The four accumulating counters a files item keeps in frontmatter
 * (`groom-elapsed:`, `execute-elapsed:`, `groom-tokens:`, `execute-tokens:`),
 * carried inside a tracker item's claim comment instead.
 *
 * They live in the CLAIM rather than in the issue body because spec §6.4 is
 * explicit that counters never live in the body: the body is the item's text,
 * groom rewrites it wholesale, and a number embedded in prose somebody edits in
 * the web UI is a number that silently resets. A claim comment is machine-owned
 * — this app writes it, this app reads it — which is exactly the property
 * frontmatter has for a files item.
 *
 * Four non-negative integers, always all four present, for the same reason
 * `SectionCounts` spells out every section: the totals are read as a group, and
 * an absent key would have to be defaulted at every one of the (server, CLI,
 * mapper) sites that touch them.
 */
export interface ClaimCounters {
  groomElapsed: number;
  executeElapsed: number;
  groomTokens: number;
  executeTokens: number;
}

/**
 * The fenced JSON inside a claim comment — the one machine-readable shape
 * phases 3 and 4 share (spec §6.3).
 *
 * A COMMENT rather than a label or an assignee because a comment is the only
 * thing GitHub gives that is append-only, timestamped, editable in place, and
 * ordered by an id every machine agrees on. That last property is the whole
 * protocol: two sessions on two machines both post a claim, both list the
 * comments, and both compute the same winner — the LOWEST live comment id —
 * without a lock, a lease server, or a clock they have to agree on.
 *
 * `run` and `state` are phase 4's (§7.1). Task-46 declared both as `unknown` so
 * the phase-4 shape would not force `v: 2`, and task-47 typed `run` when the
 * server began branching on its `runId` — see each field below for why exactly
 * one of the two moved. `state` is still round-tripped untouched, which is what
 * makes a mixed-version pair of machines safe rather than merely lucky.
 */
export interface ClaimRecord {
  /** The protocol version. `1` is the only value this build writes or accepts;
   *  `parseClaim` answers `null` for anything else, which reads as "not a
   *  claim" — deliberately, so a future version's comment is ignored by an old
   *  build rather than half-understood by it. */
  v: 1;
  /** Who holds it: `CLAUDE_CODE_SESSION_ID`, or `<user>@<host>` when a session
   *  has none. Never a GitHub login — two sessions on one machine under one
   *  account are two claimants, and the login cannot tell them apart. */
  session: string;
  /**
   * WHERE the holder is — `<user>@<host>`, written by whichever CLI took the
   * claim (bug-46). Never derived server-side: this server may be running in
   * the compose stack, where `os.hostname()` is a container id rather than the
   * machine anybody is sitting at.
   *
   * Optional because every claim stored before this field existed has none,
   * and **absent means "the machine was not recorded", never "local"** — a
   * reader must not infer that a hostless claim is its own. That inference is
   * the whole bug: `session` alone names a transcript under
   * `~/.claude/projects` on exactly one host, so the one check a remote reader
   * can actually run answers "no" for every foreign claim, live or dead, and
   * the "no" gets read as proof of death.
   *
   * No `v: 2` for it: `parseClaim` accepts `v: 1` and passes unknown fields
   * through, so an old build ignores `host` and a new build reading an old
   * claim says less rather than throwing — the precedent `run` and `state`
   * set. And `session` is NOT widened to carry it: three sites compare
   * `session` raw (`stop`'s holder check, `heartbeat`'s and `release`'s author
   * tests, `claim`'s same-run takeover), so a composite value would stop
   * matching across a version gap — a new build could not release a claim an
   * old build wrote.
   */
  host?: string;
  /** Which skill phase is running, the same vocabulary `BacklogItem.phase`
   *  carries and for the same reason: it decides which pair of counters a
   *  `release` bills into. */
  phase: 'groom' | 'execute';
  /** When the claim was made — ISO 8601. Becomes `BacklogItem.started`, so it
   *  is the moment work began and it never moves, not even across a heartbeat. */
  at: string;
  /** Re-stamped by `heartbeat`. `isLive` measures THIS against
   *  `CLAIM_STALE_MS`, never `at`: a groom that has run for an hour with
   *  heartbeats is alive, and one that stopped answering four minutes in is
   *  not. */
  heartbeat: string;
  counters: ClaimCounters;
  /** Set once, by `release`, and never unset — which is what makes a claim
   *  comment a permanent record of one session's work rather than a mutable
   *  flag. `by` is the session that released it, which is NOT always the
   *  holder: a dead claim may be retired by whoever next contests the issue,
   *  with `reason: 'stale'`. `reason: 'lost'` is a `claim` call retiring its own
   *  comment — a race loser whose delete GitHub refused (#807), or a call whose
   *  second list failed (#866): no work, so its counters are never read as the
   *  item's. */
  released?: { at: string; reason: string; by: string };
  /**
   * Which orchestrator run holds this claim (task-47, spec §7.1).
   *
   * Typed now, where task-46 reserved it as `unknown`, because the server
   * READS one field of it: `runId` is what makes a resumed driver's re-claim a
   * TAKEOVER of its own earlier claim rather than a contest with it (see
   * `GithubSource.claim`). A field the server branches on cannot stay an
   * opaque blob — parsing one at the moment a decision depends on it is how a
   * mis-shaped value becomes a wrong winner.
   *
   * Absent for a claim a SKILL made (`backlog.mjs start`), which is not a run
   * and has no run to name. That absence is load-bearing: a hand claim is
   * never same-run with anything, so it is never taken over and always has to
   * be contested or waited out.
   */
  run?: ClaimRun;
  /**
   * The item's machine state, published for other machines to read (§7.1) —
   * `ClaimState`, carried opaque HERE and typed at its one writer.
   *
   * Still `unknown` on the wire, deliberately, where `run` above became
   * typed. It is written by `orchestrate.mjs` through `heartbeat` and
   * round-tripped verbatim, and it has two readers: task-48's cross-machine
   * run assembly (`server/src/orchestrator/remote-runs.util.ts`) and the hold
   * (`server/src/tracker/hold.ts`). Both read it TOLERANTLY through `readClaimState` — keeping each field
   * only when it has the right shape and dropping the rest — rather than
   * trusting a type, so a claim from a newer build that carries more, or a
   * hand-edited one that carries nonsense, makes the drawn run say less rather
   * than making the read throw.
   *
   * ONE decision depends on it: `hold.ts` reads `stage`, through the same
   * tolerant reader, to see that a run stopped the item at `needs-answers` —
   * that claim is released as `finished` or `aborted`, so the release reason
   * does not say it. A stage that cannot be read means no hold.
   */
  state?: unknown;
  /**
   * How the RUN ended, stamped by `orchestrate.mjs finish` on the run's
   * last-touched claim (task-48, spec §7.3) — the one fact another machine
   * needs to tell a finished run from a crashed one, since a run file it
   * cannot see is the only other place that fact lives.
   *
   * Written through the `heartbeat` route rather than an eighth one, and
   * accepted on a RELEASED claim, where it moves nothing else: by the time a
   * run finishes, its last item's terminal stage has normally released that
   * claim already. It is a fact about the run riding on one of its items'
   * comments, not a fact about the item, so it never un-releases anything.
   *
   * Absent on every claim but that one, and on every claim a run that never
   * finished left behind — which is how a derived run reads as crashed rather
   * than done (see `deriveRemoteRuns`).
   */
  finished?: ClaimFinished;
  /**
   * A person said runs may take the item again after this claim's run stopped it (`parked` or `needs-answers`). Written once, by the `unhold` route, on the
   * claim that decides the hold; `release` and `heartbeat` spread the record, so they carry it unchanged. `isCleared` (`hold.ts`) reads it tolerantly.
   */
  cleared?: ClaimCleared;
  /**
   * The sha256 (`bodyHash`, 64 lowercase hex) of an issue body THIS SERVER wrote through `body` while the session holding this claim held it live (#341) —
   * the trusted record of which body a groom approved. It lives here because a claim comment is the one record on an issue that only a trusted author can
   * carry (`parseClaim` drops an outsider's), and because the `bm:groomed-at` footer lives IN the body, where the body's author can forge it.
   *
   * Read by two things, both through `pinOf` (`server/src/tracker/claim.ts`) and so only off a well-formed value: `mapIssue`'s `unvetted` derivation compares
   * it with the body, and `hold.ts` takes its presence as "this groom wrote the plan", which is what lifts a `needs-answers` hold. `wellFormed` does NOT
   * refuse a record whose `pin` is malformed, because the claim still governs who holds the item and a bad pin must not cost the holder that — both readers
   * ignore a pin that is not 64 lowercase hex, which leaves the item unvetted and held, the fail-closed direction. `release` and `heartbeat` spread the
   * record, so they carry it unchanged.
   */
  pin?: string;
  /**
   * The issue numbers this session still means to groom AFTER the claimed one, in order — how another machine learns that an item is waiting in a groom it
   * cannot see. Only a groom of several items writes it, and the claim of the last one has none: absent means "nothing is waiting behind this claim".
   *
   * A plan and never a claim: `groomQueueByIssue` (`server/src/tracker/groom-queue.ts`) is its one reader, and no part of the claim protocol asks it who
   * holds anything. It sits on the claim because the claim already has an owner and an age, so a session that dies takes its list with it.
   *
   * No `v: 2`, for `host`'s reason: an older build passes the unknown key through, and `heartbeat`, the pin and `release` spread the record. `wellFormed`
   * does not refuse a record whose `next` is malformed, for `pin`'s reason: the claim still governs who holds the item, and the reader ignores a bad list.
   */
  next?: number[];
}

/** `ClaimRecord.cleared` — when, by the server's clock, and by whom: the literal `board`, or the session identity the command line sends. */
export interface ClaimCleared {
  at: string;
  by: string;
}

/**
 * Why no run may take an item (`BacklogItem.hold`): the stop an orchestrator run recorded on its claim. `commentId` names that claim, so a clear can say which
 * stop it means. The optional facts are absent when the claim, or its attention comment, does not have them.
 */
export interface ItemHold {
  kind: 'parked' | 'needs-answers';
  /** When the item stopped, or when the claim was let go if the stage has no stamp. Another machine's text: it may not parse. */
  at: string;
  commentId: number;
  run: string;
  /** `<user>@<host>` as the claim records it. Absent means "not recorded", never "this machine". */
  host?: string;
  branch?: string;
  /** Relative to the project root on `host`, absent for a tree outside it (#1030). Absolute on a claim an older driver wrote. A fact to read, never a path to open. */
  worktree?: string;
  /** The run's own words from its attention comment, trusted authors only. */
  reason?: string;
}

/**
 * `ClaimRecord.finished` — the run's closing status and when it was reached.
 * `status` is `finish --status`'s vocabulary, i.e. every `OrchestratorRun`
 * status but `running`, which is the one a finished run cannot have.
 */
export interface ClaimFinished {
  at: string;
  status: ClaimFinishedStatus;
}

export type ClaimFinishedStatus = 'done' | 'aborted' | 'failed' | 'paused';

/** The four `ClaimFinished.status` values — the route validates against this
 *  list, never a hand-written comparison chain. */
export const CLAIM_FINISHED_STATUSES: readonly ClaimFinishedStatus[] = ['done', 'aborted', 'failed', 'paused'];

/**
 * Which run a claim belongs to (task-47, spec §7.1) — the facts about an
 * orchestrator run that ride in EVERY one of its claims, redundantly.
 *
 * Redundant on purpose. A run's items are claims on different issues, and the
 * only thing that groups them is this object; a reader that had to find "the
 * first claim of the run" to learn the run's mode would be a reader that
 * cannot start from any item it happens to have. §7.3's cross-machine
 * assembly (task-48) groups by `runId` and reads the rest off whichever claim
 * it saw — which works only while every claim carries all of it.
 *
 * `base` is this plan's addition to §7.1's list, and it is not decoration:
 * "where did this run's work land" has no other answer once the run file is on
 * a machine you are not sitting at. The merge commits are on the base branch
 * and in no file this app keeps.
 */
export interface ClaimRun {
  /** `run-YYYYMMDD-HHMMSS`, minted by `orchestrate.mjs init` — the grouping key. */
  runId: string;
  /** The run's `startedAt`, ISO 8601. */
  startedAt: string;
  /** What the run is actually doing, i.e. `mergeModeEffective` rather than what
   *  `init` was asked for: a reader on another machine wants to know whether
   *  this item will be merged, not what was hoped for before a classifier said
   *  no. */
  mergeMode: MergeMode;
  questionMode: QuestionMode;
  /** The run's `--max`, `null` for an uncapped run — the same value
   *  `OrchestratorRun.maxItems` carries, and `null` for the same reason. */
  maxItems: number | null;
  /** The ref every item of this run is cut from and merged into. */
  base: string;
  /**
   * How many items the run's queue holds, claimed or not. An item the run has not reached has no claim, so this is the only trace of it another machine can
   * read, and without it a run of ten that has claimed three drew as `2 of 3`. Never derived from `maxItems` (a cap, `null` when uncapped) or from the
   * `orchestrator:queued` labels (they carry no run id, and a crashed run leaves them behind). Optional because claims written before it exist and an older
   * driver still writes them; absent means "not published", never zero.
   */
  queueTotal?: number;
}

/**
 * What `orchestrate.mjs` publishes about ONE item through the `heartbeat`
 * route's `state` field (spec §7.1) — exactly the `RunQueueItem` fields a
 * reader needs to draw the item, and nothing else.
 *
 * It has two readers, both through `readClaimState`
 * (`server/src/tracker/claim-state.ts`), which reads it tolerantly — field by
 * field, dropping any that is mis-shaped. Task-48's cross-machine run assembly
 * only DRAWS a remote run from it. `hold.ts` also decides from it, on `stage`
 * or, for a `parked` item, on the release reason: that is what says a run
 * stopped the item for a person, so a build that renames a stage frees every
 * item held at it, and one that stops publishing `stage` frees the
 * `needs-answers` ones. It is declared here rather
 * than inside the tool because the tool cannot export a type at all (a plugin
 * skill's `tools/` is plain `.mjs`), and a shape whose whole purpose is to be
 * read by a second program needs one written-down home.
 *
 * The fields are `RunQueueItem`'s, restated rather than `Pick`ed. A `Pick`
 * would look tidier and would be wrong in the one way that matters: it would
 * make this shape MOVE whenever `RunQueueItem` moves, silently, across a
 * boundary that is a published comment on somebody's issue and therefore has
 * mixed-version readers by construction. What another machine reads has to be
 * a decision, not a consequence.
 *
 * Every field is optional for the same reason: this object is composed by a
 * tool reading a run file that may predate any of them, and a reader on the
 * other side of a version gap must degrade to "says less" rather than to a
 * crash.
 *
 * The comment is public on a public repository, so two fields say less than the run file (#1030): every `verification` row's `tail` is `''`, and `worktree`
 * is relative to the project root (`.worktrees/31`), `null` for a tree outside it. A claim an older driver wrote carries the output and an absolute path.
 */
export interface ClaimState {
  stage?: RunStage;
  stageAt?: Partial<Record<RunStage, string>>;
  worktree?: string | null;
  branch?: string | null;
  sessionId?: string | null;
  fixLoops?: number;
  verification?: RunVerification[];
  usage?: RunSessionUsage[];
  assumptions?: { question: string; answer: string }[];
  note?: string | null;
}

/**
 * The marker that makes a comment a claim. One constant, one home: a comment is
 * a claim only when this string is its first line and a repo writer posted it
 * (`readMarked`, `server/src/tracker/marker.util.ts`, #914). It is an HTML comment — invisible in GitHub's rendered view, so the claim comment
 * reads as the human sentence under it and nothing else.
 */
export const CLAIM_MARKER = '<!-- bm:claim -->';

/**
 * The marker that makes a comment a published TICK OUTCOME (#835) — `CLAIM_MARKER`'s sibling, and an HTML comment for the same reason: GitHub renders the
 * comment as the human sentence under it. `tick.mjs` writes it (its `tools/` import nothing from here, so `tick-lib.mjs` holds a hand copy, pinned by
 * `test/guards/tick-outcome-twin.test.ts`), `parseTickOutcome` reads it, and `keepsBody` keeps a cached comment's body for it.
 */
export const TICK_OUTCOME_MARKER = '<!-- bm:tick-outcome -->';

/** `failed` parks the item on every machine while its body hashes to `hash`; `forgotten` — what `tick.mjs forget` posts — is newer and so clears it. */
export type TickOutcomeKind = 'failed' | 'forgotten';

/**
 * The fenced JSON inside a tick-outcome comment (#835). `hash` is the sha256 hex of the issue body the unit failed on (`contentHash` in `tick-state.mjs`),
 * absent on `forgotten` — and on a `failed` whose body `record` could not read, though `record` publishes none of those, since a hashless failure skips
 * nothing. `host` is `hostIdentity()`'s `<user>@<host>`, or `BM_MACHINE_NAME`, as a claim's is.
 */
export interface TickOutcomeRecord {
  v: 1;
  outcome: TickOutcomeKind;
  kind: 'execute' | 'groom';
  hash?: string;
  reason: string;
  host: string;
  at: string;
}

/**
 * How long a claim stays live without a heartbeat.
 *
 * A named ALIAS of `RUN_STALE_MS`, deliberately not a second `15 * 60 * 1000`:
 * the two answer different questions — "is the orchestrator run alive" and "is
 * the session holding this issue alive" — and today's answer is the same
 * number. The alias exists so phase 4 can give a hand-driven skill claim a
 * longer window (nothing heartbeats a hand groom automatically; see the item's
 * Decision 8) without touching run semantics, which is exactly what a shared
 * literal would have made impossible to do safely.
 */
export const CLAIM_STALE_MS = RUN_STALE_MS;

/**
 * The write routes' request bodies (spec §6.2, the orchestrator:queued spec §2 for
 * the eighth, #225 for `abort`, the ninth, the execute pr-mode spec's decision 9 for `review`, the tenth). Declared here so the
 * server's validation and the CLI's expectations are checked against ONE
 * declaration rather than against each other.
 *
 * `skills/backlog/tools/backlog.mjs` cannot import them — a plugin skill's
 * `tools/` is installed as a standalone copy of what was pushed, with no build
 * step and no path back into this repo, which is the same boundary
 * `tracker/labels.ts` documents for the label list. It reads the fields by
 * name, and `backlog.test.mjs`'s API-mode suite asserts the exact bodies it
 * sends, which is the mechanical half of the same arrangement.
 *
 * Every one of them carries `project` — the registry `path` string, which the
 * server compares raw (never realpath), the same gate `uncommitted` and
 * `dispatchGate` use.
 */
export interface ItemWriteRequest {
  project: string;
}

/** `POST /api/items/create`. `section` is the store's own vocabulary, not
 *  GitHub's: the adapter turns it into the `type:*` label, and `out-of-scope`
 *  into a close with `state_reason: 'not_planned'` and no type label at all. */
export interface ItemCreateRequest extends ItemWriteRequest {
  section: Section;
  title: string;
  body: string;
  /** A refactor's flavour — `chore` or `debt`, becoming `kind:<kind>`. Any
   *  other value is a 400, never a dropped field: a caller that asked for a
   *  label this build does not know has made a mistake worth hearing about. */
  kind?: string;
  /** `true` adds the `runner-fix` label. Strictly `=== true`, the same parse
   *  rule `remoteControl` follows. */
  runnerFix?: boolean;
  /** `true` creates the issue already carrying `plan-review` (backlog-tick: a plan written unattended). Strictly `=== true`, `runnerFix`'s parse rule, and
   *  riding the create call itself so the issue is never born unlabelled. */
  planReview?: boolean;
  /** The score the item is born with, as its `points:<n>` label in the create call itself. Sent by `backlog.mjs import` alone, which carries a files item's
   *  `points:` line over: a second request would leave a stopped import with an unscored issue that its own idempotency check then skips. Anything but one of
   *  the six is a 400, `kind`'s rule. */
  points?: Points;
  /** The item this one came from — a promotion or a revive. Prepended to the
   *  body as `_From #<n>._`, which is the GitHub-native cross-link; nothing
   *  derived reads it, exactly as nothing derived read `from:` in frontmatter. */
  from?: string;
}

/** `POST /api/items/state` — the tracker spelling of `move <id> done|out-of-scope`, plus `open` (#1022): a finished issue given back because the run that closed
 *  it at its merge into the run branch opened no pull request. `orchestrate.mjs reopen-merged` is the one caller of `open`; no skill offers it as a move. */
export interface ItemStateRequest extends ItemWriteRequest {
  id: string;
  status: 'done' | 'out-of-scope' | 'open';
  /** Posted as a comment BEFORE the close, or before the reopen, so the
   *  issue's timeline reads in the order the work happened. Empty means no
   *  comment at all, and so does an `open` on an issue that is already open. */
  outcome?: string;
}

/** `POST /api/items/claim` — the protocol's entry point. */
export interface ItemClaimRequest extends ItemWriteRequest {
  id: string;
  phase: 'groom' | 'execute';
  session: string;
  /**
   * The machine the claiming session is on (bug-46), written verbatim into
   * `ClaimRecord.host`. **CLI-sent, never derived here**: this server may be
   * running in the compose stack, where `os.hostname()` is a container id
   * rather than the machine anybody is sitting at.
   *
   * Absent for any caller that does not send one, which is every build older
   * than this one — validated as a non-empty string when present, the shape
   * rule `session` already follows.
   */
  host?: string;
  /**
   * The orchestrator run taking the claim (task-47), written verbatim into
   * `ClaimRecord.run`. Absent for a skill claim — `backlog.mjs start` sends no
   * `run` key at all, and that is what makes a hand claim un-takeoverable.
   *
   * Validated field by field by the route rather than taken as a blob: it is
   * the one field on the claim routes the SERVER branches on (same-run
   * takeover), so a malformed one is a 400 naming the field rather than a
   * value that silently fails to match any `runId` and contests its own run.
   */
  run?: ClaimRun;
  /**
   * The issue numbers the session has not come to yet, written verbatim into `ClaimRecord.next`. Only with `phase: 'groom'`, and never empty: a session with
   * nothing left to come sends no key, so "no list" has one spelling on the wire and in the comment.
   */
  next?: number[];
}

/**
 * `POST /api/items/release`. `counters` are the CLI's totals, written
 * verbatim: the CLI is the biller (it holds the transcript and the clock), and
 * the server never computes a counter of its own.
 *
 * `runId` (bug-42) is the run ASSERTING it owns this claim — the SECOND clause
 * of "the holder always, the RUN that owns the claim, the HOST that holds the
 * claim once it can show the session is gone, ANYONE once the claim is dead"
 * (the third is bug-48's `host`, directly below). Nothing writes it into the
 * record; one line in `GithubSource.release`
 * compares it against the claim's stored `run.runId`, which is how a
 * `/backlog-orchestrate --abort` spawned by `POST /api/agents/stop` releases
 * claims its own run took while the driver that posted them is dead.
 *
 * Deliberately a bare `runId` rather than the whole `ClaimRun` that `claim`
 * takes: `claim` STORES the object, `release` only asks a question about one
 * already stored, and a second validated blob would be a second place
 * `ClaimRun`'s shape has to be kept true.
 */
export interface ItemReleaseRequest extends ItemWriteRequest {
  id: string;
  commentId: number;
  session: string;
  reason: string;
  counters?: ClaimCounters;
  runId?: string;
  /**
   * The machine the RELEASING caller is on (bug-48) — the fourth clause of the
   * release rule: **the holder always, the RUN that owns the claim, the HOST
   * that holds the claim once it can show the session is gone, ANYONE once the
   * claim is dead.**
   *
   * A hand-run session killed mid-item passes through no terminal stage, so it
   * releases nothing, and every clause of the old triple then answers about
   * somebody who no longer exists: the holder is gone, a hand claim carries no
   * `run` by construction (so a run can never evict a person at a terminal),
   * and `isLive` is true because `heartbeat` was re-stamped seconds before the
   * kill. The item reads as in progress on every machine for a full
   * `CLAIM_STALE_MS` with no command anywhere to clear it.
   *
   * Same shape and same validation as `runId` — a 400 on a present non-string,
   * and `typeof`/`length` guards at the comparison so a request with no `host`
   * against a claim with no `host` never compares `undefined === undefined`
   * into a match. **A claim with no `host` is never same-host with anything**,
   * the sentence `run` already carries, for the reason `ClaimRecord.host`
   * gives: absence means "the machine was not recorded", never "this one".
   *
   * **The PROOF that the holder is gone is the CLI's, not this server's.** The
   * server can see neither the caller's filesystem nor its process table, so
   * its clause is `sameHost` alone; `backlog.mjs abort` runs the liveness check
   * where the evidence is — Claude Code's process registry under
   * `<configDir>/sessions/` and the process table it names (bug-49) — exactly
   * as billing lives on the CLI side because that is where the clock and the
   * transcript are. That is a MISTAKE boundary
   * rather than a security one: `stop` has always let a caller send any
   * `session` it likes, and the holder's id is printed in the refusal.
   */
  host?: string;
  /**
   * The board's own authority to release (#225) — the fifth clause, set by `ItemsAbortService` and by NOTHING that reads an HTTP body.
   *
   * `POST /api/items/release` rebuilds its request field by field and never copies this one, so a caller that sends `authority: 'board'` is still a
   * stranger to somebody else's live claim (pinned in `test/tracker/tracker-abort.test.ts`). The abort route is the one writer: it sets it only after it has either
   * stopped the holding session through its dashboard (case A) or shown by a session list that the holder is not running (case B) — the two proofs a
   * caller of `release` cannot offer, because it has no dispatch record and no dashboard to ask.
   */
  authority?: 'board';
}

/** `POST /api/items/abort` (#225) — release a claim whose session was stopped, or died, without running its own closing `stop`. Which claim the item has and
 *  whether the board may release it are the server's to work out. */
export interface ItemAbortRequest extends ItemWriteRequest {
  id: string;
  /**
   * The full id of the session the caller means to let go of (#1142). The claim can change hands between the read a confirm was drawn from and the click, so
   * with it the server answers 409 when another session holds the claim by now, with nothing stopped and nothing released. Absent means no check, for a tab
   * left open over an upgrade; the board never leaves it out.
   */
  ifSession?: string;
}

/** The abort's answer. `stopped` is `true` only when the dashboard answered the stop with a 200 — a `no live session` 404 can still release (with a
 *  dispatch record, or once the remote's session list shows the holder is not running), but nothing was stopped by THIS request, and case B never stops anything. */
export interface ItemAbortResult {
  id: string;
  released: true;
  stopped: boolean;
}

/** `POST /api/items/heartbeat`. `state` is the `ClaimState` task-47's driver
 *  publishes, carried opaque here and round-tripped into the record when
 *  given — its readers are the remote-run assembly and the hold
 *  (`server/src/tracker/hold.ts`), both tolerant. `finished` (task-48) is `finish`'s stamp, validated field by
 *  field by the route and accepted on a released claim too — see
 *  `ClaimRecord.finished`. */
export interface ItemHeartbeatRequest extends ItemWriteRequest {
  id: string;
  commentId: number;
  /**
   * Who is beating (bug-45). Required, exactly as `release`'s is: a heartbeat
   * is an assertion that the CALLER still holds the claim, and a route that
   * took nobody's name could neither refuse a stranger nor answer the question
   * "is this claim mine?" — which is what a session on the losing side of a
   * race asked it, got a 201 for, and went on to groom an issue another
   * machine was already executing.
   */
  session: string;
  /** The same optional assertion `release` takes — "this is my run's claim" —
   *  and the reason a RESUMED driver, which has a new session id and the same
   *  `runId`, keeps heartbeating the items its run already holds (task-47
   *  §7.6). A bare `runId` rather than the whole `ClaimRun`, for the reason
   *  `ItemReleaseRequest` states. */
  runId?: string;
  state?: unknown;
  finished?: ClaimFinished;
}

/**
 * `POST /api/items/body` — groom's route, and the ONE route that rewrites an
 * issue body (§6.4). `ifUpdatedAt` is the optimistic-concurrency token: the
 * `updated_at` the caller read, checked against a FRESH `GET` before the patch,
 * so two grooms on two machines cannot silently overwrite each other. A moved
 * stamp alone is not a conflict (bug #220): the patch still goes through when
 * the body the poller recorded at exactly this stamp equals the fresh read,
 * because the claim protocol's own label and comment writes move the stamp
 * too — and that record outlives the poll that absorbs the move (bug #234).
 * `GithubSource.patchBody` carries the whole rule.
 */
export interface ItemBodyRequest extends ItemWriteRequest {
  id: string;
  body: string;
  ifUpdatedAt: string;
  /**
   * The `runner-fix` label, moved by the same call that rewrote the body
   * (task-47) — `true` adds it, `false` removes it, ABSENT leaves it exactly
   * as it is.
   *
   * Three states rather than two, and the third is the important one: a groom
   * that has an opinion says so, and every other body patch — a re-groom, a
   * plan rewrite, `import`'s second pass — must not silently clear a marker
   * somebody set deliberately. The files half of this is a frontmatter line
   * that survives every edit that does not name it, which is the behaviour
   * `undefined` reproduces here.
   *
   * It rides `body` rather than getting a route of its own because the
   * judgement is the groom's and the groom makes exactly one write: a
   * separate call would be a second request that can fail on its own, leaving
   * a body that says "this repairs the runner" on an issue that is not
   * labelled as one.
   */
  runnerFix?: boolean;
  /**
   * The `plan-review` label, moved by the same call that rewrote the body (backlog-tick) — `true` adds it, `false` removes it, ABSENT leaves it exactly as
   * it is. `runnerFix`'s three states for `runnerFix`'s reason: a tick's groom says "this plan awaits review" in the one write that wrote the plan, and every
   * other body patch — a person's re-groom, `import`'s second pass — must not silently clear (or set) a marker somebody else owns.
   */
  planReview?: boolean;
  /**
   * The calling session's id (#341) — `backlog.mjs body` sends its own. When that session holds a LIVE claim on the issue, the server pins the body it just
   * wrote into that claim (`ClaimRecord.pin`), which is what vets an issue filed from outside the repo. Absent, or no live claim held by it → no pin, and the
   * write still succeeds: a re-groom by hand is never refused, its item simply stays unvetted.
   */
  session?: string;
}

/** `POST /api/items/body`'s answer. `pinWarning` is present only when the body landed but the pin did not (#341) — a failed claim edit after a landed
 *  PATCH — so the caller can say once that an outsider's item stays unvetted; never a refusal, because the write it reports did happen. */
export interface ItemBodyResult {
  id: string;
  updatedAt: string;
  pinWarning?: string;
}

/** `POST /api/items/comment` — appends a comment and nothing else. Execute's
 *  failure path uses it: the Outcome is recorded and the item does not move. */
export interface ItemCommentRequest extends ItemWriteRequest {
  id: string;
  body: string;
}

/**
 * `POST /api/items/queue` — the eighth write route (the orchestrator:queued
 * spec, §2). `true` adds `orchestrator:queued`, `false` removes it, and there
 * is no third state: every caller is either a run's `init` saying "I intend to
 * work this" or a sweep saying "I no longer do", and both have an opinion.
 *
 * The label is advisory. Nothing that decides who works an item reads it —
 * the claim is the lock — so this route writes a plan, never a reservation.
 */
export interface ItemQueueRequest extends ItemWriteRequest {
  id: string;
  queued: boolean;
}

/**
 * `POST /api/items/review` — the tenth write route (the execute pr-mode spec,
 * decision 9). `true` adds `in-review`, `false` removes it, no third state: the
 * writer is execute in `pr` mode saying "a PR is open", and the remover is a
 * person saying "that PR is gone".
 *
 * Unlike `queue`'s label this one guards: gates read it, so a failed write
 * leaves the item looking ready, and the caller is told so.
 */
export interface ItemReviewRequest extends ItemWriteRequest {
  id: string;
  inReview: boolean;
}

/** What `review` answers on success: the item and the label as it now stands. `ItemPlanReviewResult`'s twin. */
export interface ItemReviewResult {
  id: string;
  inReview: boolean;
}

/**
 * `POST /api/items/plan-review` — the eleventh write route (backlog-tick). `review`'s twin for the `plan-review` label: `true` adds it, `false` removes
 * it, no third state. The writer is a tick's groom saying "this plan was written unattended"; the remover is a person approving it.
 */
export interface ItemPlanReviewRequest extends ItemWriteRequest {
  id: string;
  planReview: boolean;
  /**
   * The sha256 of the body the caller read, as `GET /api/items/body` named it in `BODY_HASH_HEADER` (#884). With it the server reads the issue fresh and
   * answers 409 when the body is another one by now, so an approval lifts the hold on the plan that was read and on no other. Absent means no check: the
   * CLI's `plan-review` sends none, and the board never leaves it out (`PlanApprove` offers no approval without one).
   */
  ifBodyHash?: string;
}

/**
 * The response header `GET /api/items/body` names its body's sha256 in (#884) — sent back as `ItemPlanReviewRequest.ifBodyHash`. The server hashes and not
 * the browser, because `crypto.subtle` does not exist on a page served over plain HTTP, which is how a tailnet phone opens the board. Lower case, as Node
 * reads header names.
 */
export const BODY_HASH_HEADER = 'x-bm-body-hash';

/** What `plan-review` answers on success: the item and the mark as it now stands. */
export interface ItemPlanReviewResult {
  id: string;
  planReview: boolean;
}

/**
 * `POST /api/items/points` — set an item's story points, or clear them with `null`; the twelfth write route. `points` is one of `POINTS` or a literal `null`,
 * and anything else, absence included, is a 400: "no value" must be said, because a caller that forgot the field must not clear a score. A number is refused
 * (409) for an issue that is not a bug or a task on the server's fresh read; `null` is accepted on any, so a stray score can always be cleared.
 */
export interface ItemPointsRequest extends ItemWriteRequest {
  id: string;
  points: Points | null;
}

/** What `points` answers on success: the item and the score as it now stands. */
export interface ItemPointsResult {
  id: string;
  points: Points | null;
}

/**
 * `POST /api/items/unhold` — a person ends the hold a run's stop put on an item (`BacklogItem.hold`); the thirteenth write route. `commentId` is that hold's
 * own, so what is cleared is the stop the person read: when the item was stopped again since, the server's fresh read answers 409 instead of clearing a
 * reason nobody has seen. `session` is who asked, stamped into `ClaimCleared.by`; the board has no session and sends none, which stamps `board`.
 */
export interface ItemUnholdRequest extends ItemWriteRequest {
  id: string;
  commentId: number;
  session?: string;
}

/** What `unhold` answers on success, the repeat of a clear that already landed included. */
export interface ItemUnholdResult {
  id: string;
}

/**
 * `GET /api/items/held`'s answer: whether THIS machine still holds an in-place execute's leftovers for one tracker issue (the in-review-without-PR spec).
 * `branch` is a local `execute/<n>` branch — `null` when git could not be asked (a timeout, not a repository), which the board words as "could not check",
 * never as "nothing here". `tree` is a `.worktrees/execute-<n>` directory. Read per request and stored nowhere; it never gates anything.
 */
export interface ItemHeld {
  branch: boolean | null;
  tree: boolean;
}

/** What `claim`, `release` and `heartbeat` answer on success: the comment that
 *  IS the claim, and the record now inside it. */
export interface ClaimResult {
  commentId: number;
  record: ClaimRecord;
}

/**
 * What `claim` answers with a 409, and what `release` answers when the claim it
 * names is live and held by someone else. `ageMs` is the heartbeat's age at the
 * moment of refusal — computed here rather than left to the caller, because the
 * caller's clock is not the one the liveness decision was made on.
 */
export interface ClaimRefused {
  error: string;
  holder: {
    session: string;
    /** Where the holder is, when the claim recorded it (bug-46). Absent means
     *  the claim was written before this field existed — never that the holder
     *  is on the reader's own machine. */
    host?: string;
    heartbeat: string;
    ageMs: number;
    commentId: number;
  };
}

/**
 * What a release is: `feat`, `fix` and `perf` cut one; `baseline` is the hand-cut tag versioning starts from. Field for field the dashboard's own type, so a
 * later reader of both apps' `/api/releases` (a Lookout widget, say) reads them alike (docs/superpowers/specs/2026-10-16-release-versioning-design.md §API).
 */
export type ReleaseType = 'feat' | 'fix' | 'perf' | 'baseline';

/** One PR inside a release. `title` is the full PR title on a per-PR tag's item, and the prefix-stripped one on a rollup's item that has no notes. */
export interface ReleaseItem {
  pr: number;
  type: Exclude<ReleaseType, 'baseline'>;
  scope?: string;
  breaking: boolean;
  title?: string;
  /** That PR's `## What's new` section, markdown; empty when it had none. */
  notes: string;
  /** The PR page, present only when `origin` is a GitHub remote. */
  url?: string;
}

/** One annotated `vX.Y.Z` tag of this app's own checkout, as release-kit's `parseTagMessage` reads its message (`docs/subsystems/releases.md`). */
export interface Release {
  /** No leading `v`: `0.2.0`. */
  version: string;
  /** Tag creation time, ISO. */
  date: string;
  /** The tag subject without its trailing `(#N)` — still carrying the Conventional Commits prefix, which the client strips for display. */
  title: string;
  type: ReleaseType;
  scope?: string;
  pr?: number;
  breaking: boolean;
  /** The PR's `## What's new` section, markdown; empty when it had none. */
  notes: string;
  /** The PR page, present only when `pr` is and `origin` is a GitHub remote. */
  url?: string;
  /** The PRs this release carries: none for the baseline, one for a per-PR tag, one per PR for a rollup tag — which has no `pr` or `scope` of its own. */
  items: ReleaseItem[];
}

/**
 * `GET /api/releases` — the board's own release history, read from this checkout's tags. `current` is `git describe --long` against those tags: on a tag
 * `ahead` is 0, three commits past one it is 3, and `null` when no release tag is reachable from HEAD even if `releases` is not empty. Never an error status.
 */
export interface ReleasesResponse {
  current: { version: string; ahead: number } | null;
  /** Newest first. */
  releases: Release[];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Reviewer config (`~/.backlog-manager/settings/review.json`, `/api/settings/review`). Its own block, apart from the pull-request and tracker shapes, because
// it belongs to the backlog-review skill and not to any board payload. `skills/backlog-review/tools/review.mjs` holds the twin of the validator and
// defaults that go with these (`parseReviewConfig` / `DEFAULT_REVIEW_CONFIG` in `shared/agent.ts`).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** A reviewer's model: one of the four named, or `null` for the agent's own default. */
export type ReviewModel = 'opus' | 'sonnet' | 'haiku' | 'fable';

/** A reviewer's effort: one of the five named, or `null` for the default. */
export type ReviewEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** One reviewer's model and effort; `null` in either member is "unset — the agent's default", never a missing key. */
export interface ReviewPair {
  model: ReviewModel | null;
  effort: ReviewEffort | null;
}

/**
 * What review.json holds: `same` runs one reviewer on the whole diff, `split` sends groups above `smallMaxLines` changed lines to `big` and the rest to
 * `small`. All three pairs are always stored, so switching mode in the UI loses nothing the person typed.
 */
export interface ReviewConfig {
  mode: 'same' | 'split';
  same: ReviewPair;
  big: ReviewPair;
  small: ReviewPair;
  /** An integer, 1–10000. */
  smallMaxLines: number;
  /**
   * The most group reviewers one review may run, an integer 1–50, in either mode; past it the smallest neighbouring groups are joined, however big that makes
   * them. Absent is no cap, and it is never stored as `null`: an installed skill older than this key refuses a review.json that carries it, so a machine that
   * sets no cap must keep a file without it.
   */
  maxGroups?: number;
}

/** `GET /api/settings/review`: the config in force, and `fileError` when review.json exists but could not be used (the defaults are what is shown). */
export type ReviewSetting = ReviewConfig & { fileError?: true };

/**
 * What `~/.backlog-manager/settings/headless.json` holds (`/api/settings/headless`): whether an orchestrator run's per-item sessions are launched with only
 * the plugins in `plugins` (by bare name, `caveman`, or full id, `caveman@caveman`) and every other enabled one switched off. `backlog-manager` and every
 * `@builtin` plugin are kept whatever the list says. Validated by `parseHeadlessConfig` (`shared/agent.ts`), whose twin `orchestrate.mjs` reads the file with.
 */
export interface HeadlessConfig {
  enabled: boolean;
  plugins: string[];
}

/**
 * `GET /api/settings/headless`: the config in force and where it came from — `file`, `default` (no file yet) or `unreadable` (a file that exists but is not
 * a valid config: the defaults are what is shown, the tool trims NOTHING while it stays, and a POST is refused 409 rather than overwrite it). `error` is
 * `<file>: <reason>` for an unreadable file and `null` otherwise: the path is `BM_HEADLESS_FILE`'s when that is set, which only the server knows (#884).
 */
export interface HeadlessSetting {
  config: HeadlessConfig;
  source: 'file' | 'default' | 'unreadable';
  error: string | null;
}

/**
 * A merge request's pipeline folded to the five states the board draws (GitLab connection spec §6.3). `none` covers both "no pipeline" and every status the
 * board has no word for (`skipped`, `manual`, `scheduled`, a status GitLab adds later) — an unknown status must read as absent, never as passing.
 */
export type GitlabPipeline = 'success' | 'failed' | 'running' | 'canceled' | 'none';
