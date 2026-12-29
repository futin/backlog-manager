import { Injectable } from '@nestjs/common';

import { RUN_STALE_MS } from '../../../shared/types';
import type { OrchestratorRun, StartingRun } from '../../../shared/types';

/**
 * starting-runs.service.ts — the in-memory record of "this server spawned an
 * orchestrator session for that project, and no run file has appeared for it
 * yet" (task-14).
 *
 * The gap this closes: `GET /api/orchestrator/runs` can only see run files,
 * and the first one is written by `orchestrate.mjs init` (SKILL.md §2), so a
 * board-started run is invisible for the 1–5 minutes the dashboard spawn, the
 * session boot, the 1360-line SKILL.md read and the §1 `plan` turn take. This
 * makes that stretch VISIBLE; it does not make it shorter, and nothing here
 * is a latency fix.
 *
 * **This is not a cache, and it is not a second writer.** `OrchestratorService`
 * refuses to cache run files because a running orchestrator re-stamps
 * `run.json` on every heartbeat and the board's whole job is to watch that
 * happen live (see that service's own class comment). Nothing in here is a
 * copy of anything on disk: an entry is a record of a request THIS PROCESS
 * made, which no file on disk can answer at all until `init` lands. It is
 * never persisted — CLAUDE.md's "the run file has exactly one writer"
 * invariant is untouched, and the reason this whole design was chosen over
 * having the server call `init` itself is that doing so would make the
 * spawned session hit `init`'s exit `4` (lock held), whose documented answer
 * in SKILL.md is "never retry, go to `--resume`".
 *
 * Volatile on purpose, the same posture `WatchdogStateService` takes: a
 * server restart forgets every entry, and the real runs are unaffected —
 * the worst case is a board that goes back to showing nothing for the
 * remainder of a boot it was already showing nothing for before this feature
 * existed.
 *
 * **Pure/mutating split, and why the two halves must share one predicate.**
 * `list()` is the pure filter `OrchestratorService.runs()` calls (which is
 * documented as a pure read, its one side effect having been deliberately
 * moved out to the controller); `sweep()` is the mutation
 * `OrchestratorController.runs()` calls afterwards, beside
 * `watchdogState.observe()` and for the identical reason. They are the exact
 * counterparts of that service's `annotate()`/`observe()` pair. Both defer to
 * the SAME private `expired()` predicate rather than being two expressions
 * that agree, for the reason `watchdogStoodDown` (shared/agent.ts) is one
 * function rather than the strip's expression plus the sweeper's: a `list`
 * that could return an entry `sweep` would delete — or the reverse — is the
 * bug this shape makes impossible to write.
 *
 * **Correctness never depends on the sweep.** `list()` re-applies every
 * eviction rule on every call, so an entry nobody ever sweeps is filtered
 * out of every payload anyway: an unswept map leaks memory (bounded at one
 * entry per project), it never lies. That is what makes `AgentsService`'s own
 * direct `runs()` calls — the `RUN_IN_PROGRESS` lock check, and `resume()` —
 * safe despite bypassing the controller and therefore never sweeping. Do not
 * "fix" that by folding `sweep` back into `list`; the next
 * `GET /api/orchestrator/runs` clears whatever those calls left behind.
 *
 * No exception to that any more (bug-57): every rule reads local runs alone,
 * so a direct caller and the controller decide from the same inputs. bug-51
 * had added a remote-run retirement only the controller could apply; bug-57
 * withdrew it, for the reason rule 1's own comment below gives.
 */
@Injectable()
export class StartingRunsService {
  /**
   * Project path → the `Date.now()` at which its spawn resolved. One entry
   * per project, so a second POST for the same project overwrites rather
   * than accumulating. (A second POST while the first is still between its
   * locks and its spawn's answer — before this map holds anything — is
   * refused by `reserved` below, the reservation #719 added; overwriting here
   * is only the belt under it, refusing to grow a second card should two
   * marks ever arrive.)
   *
   * Keyed by project rather than by anything run-shaped because a project is
   * the only identity that exists at this point: there is no runId, no
   * startedAt and no queue until `init` writes one.
   */
  private readonly marks = new Map<string, number>();

  /**
   * Home orchestrates between their locks and their spawn's answer (#719), by project path. Moved here from `AgentsService` in #877 so that `POST
   * /api/trackers/sync` can see a run that is still being spawned: it used to read `marks` alone, which hold nothing until the spawn has answered, so a repo
   * could be switched off under a run on its way. A remote orchestrate's reservation stays in `AgentsService`, because it holds nothing on this machine open.
   *
   * Never in `list`: a reservation is a request that has not been answered, and the board draws only a session that was started, or may have been.
   */
  private readonly reserved = new Set<string>();

  /** Take `project` for one orchestrate call. The caller checks `isReserved` first, with no `await` in between, and calls `unreserve` in a `finally`. */
  reserve(project: string): void {
    this.reserved.add(project);
  }

  unreserve(project: string): void {
    this.reserved.delete(project);
  }

  isReserved(project: string): boolean {
    return this.reserved.has(project);
  }

  /** Record that a spawn for `project` has just succeeded, or that nobody can
   *  say whether it did (#877). Called from `AgentsController.orchestrate()`
   *  AFTER the awaited spawn has settled, so a spawn that is known to have
   *  started nothing leaves no entry behind. */
  mark(project: string): void {
    this.marks.set(project, Date.now());
  }

  /**
   * The live entries, given the real runs the caller has just read off disk.
   * **Pure — never touches the map**, so it is safe inside
   * `OrchestratorService.runs()`.
   *
   * `now` is injectable for the tests that pin the `RUN_STALE_MS` boundary in
   * both directions; `OrchestratorService` passes nothing, and the controller
   * passes one instant to this and to `sweep` so the pair decide at the same
   * moment. Local runs only, never another machine's (bug-57 — see rule 1).
   */
  list(realRuns: readonly OrchestratorRun[], now: number = Date.now()): StartingRun[] {
    const live: StartingRun[] = [];
    for (const [project, requestedAt] of this.marks) {
      if (this.expired(project, requestedAt, realRuns, now)) continue;
      live.push({ project, requestedAt: new Date(requestedAt).toISOString() });
    }
    return live;
  }

  /**
   * Delete every entry `list` would have filtered out. Called from
   * `OrchestratorController.runs()` once the payload is built — the same
   * layer, and the same reasoning, as `WatchdogStateService.observe()`.
   *
   * No timers and no background work: the prune still happens per request,
   * one layer up from where it used to sit in the approved design.
   */
  sweep(realRuns: readonly OrchestratorRun[], now: number = Date.now()): void {
    for (const [project, requestedAt] of [...this.marks]) {
      if (this.expired(project, requestedAt, realRuns, now)) this.marks.delete(project);
    }
  }

  /**
   * The ONE eviction predicate, shared by both methods above. An entry
   * stops being live when ANY of these holds — three rules, and the count is
   * spelled out because rule 3 arrived after the other two (bug-21) and the
   * word this sentence used to open with was "either":
   *
   *   1. **A real run for that project has landed.** A run in `realRuns`
   *      whose `project` matches and whose `startedAt` parses to at or after
   *      `requestedAt`. LOCAL runs only (bug-57, withdrawing bug-51's
   *      widening to remote runs): a board spawn can only ever land on THIS
   *      machine. `AgentsController.orchestrate` marks only after the local
   *      dashboard accepted the spawn, the dashboard spawns in the registry's
   *      absolute path — a path on this host — and the spawned session's first
   *      write is `init`, which writes a local run file before it claims
   *      anything. `deriveRemoteRuns` then excludes every run id this machine
   *      holds a file for, so a remote run is, by construction, never this
   *      machine's run, and never the landing a mark waits for. Counting one
   *      meant any other machine that happened to start between this board's
   *      spawn and its `init` evicted the placeholder of a spawn that was
   *      alive — a slow start then read as a launch that silently failed.
   *      `startedAt`, emphatically not "a run.json exists for
   *      this project": `cmdInit` archives the previous `run.json` into
   *      `runs/` and writes a fresh one, so a project that has ever run
   *      already has a file, and mere existence would evict the placeholder
   *      on the very first poll for every project but a first-ever run. An
   *      unparseable `startedAt` is NOT a match — `Date.parse` gives NaN and
   *      every comparison against NaN is false, which lands on "keep" by
   *      construction rather than by an explicit branch; a run file this
   *      reader cannot date cannot prove it is the run that was asked for.
   *
   *   2. **The entry is older than `RUN_STALE_MS`.** The app's one freshness
   *      number (shared/types.ts, whose own comment claims to be exactly
   *      that), reused rather than joined by a second one. A session that
   *      spawned but never reached `init` is a broken session, diagnosed at
   *      the dashboard where its transcript is — not by a card that claims
   *      it is still starting forever.
   *
   *      The accepted cost (bug-57): a board spawn that dies before `init`
   *      keeps its placeholder for up to `RUN_STALE_MS`, whether or not
   *      another machine is running — which is what bug-51 saw, and misread
   *      as a remote landing. Retiring such a mark early needs a signal about
   *      THIS spawn (the dashboard reporting the spawned session ended, say),
   *      never any other machine's run; that is its own item, not this rule.
   *
   *   3. **A run for that project already reads `status: 'running'`** — fresh
   *      or crashed. bug-21 moved this here from a render-time filter in
   *      `BoardView`, whose own comment worked the case through in full and
   *      is reproduced because it is still the whole justification: the
   *      server's pre-spawn lock refuses only a FRESH run, so pressing
   *      Orchestrate on a project whose last run crashed is allowed, the
   *      spawn succeeds and this service marks the project — but the spawned
   *      session's own `init` refuses any run file that still says
   *      `running`, stale or not, so no new run ever lands, rule 1 never
   *      matches, and the entry survives the full RUN_STALE_MS. The board
   *      subtracted it to avoid drawing two rows for one project; every gate
   *      bug-21 adds (a dispatch block, the sheet’s Execute side held, the endpoint's
   *      own lock) would each be wrong for fifteen minutes in exactly the
   *      same way, which is what makes "one expression the strip happens to
   *      own" the wrong home for it — and this is the only place the
   *      SERVER's lock can read it from at all.
   *
   *      Keyed on `status === 'running'` exactly, never on `!fresh` and
   *      never on "a run file exists": `cmdInit` archives a `done`,
   *      `aborted`, `failed` or `paused` run file before writing the next
   *      one, so a project whose last run holds any of those can
   *      legitimately start a new one and must keep its placeholder. That is
   *      the same distinction `BoardView` keeps as two separate lists
   *      (`runningRuns`, the `init` lock; `stripRuns`, which folds in
   *      `paused` because a paused run still draws a strip).
   *
   *      The cost of putting it in `expired()` rather than in `list()` alone
   *      is that `sweep()` now DELETES such an entry: a crashed run aborted
   *      seconds after a mark loses its placeholder for a session that had
   *      already hit `init` and died. That is the right trade — list and
   *      sweep agreeing by construction is the property this whole service
   *      is built around, and the alternative is the shape whose two halves
   *      merely agree.
   *
   *      LOCAL runs only, deliberately (bug-51 weighed widening it). The rule
   *      is sound because the spawned session's `init` refuses a local run
   *      file that says `running`; another machine's run blocks no `init`
   *      here — two machines draining one tracker project must not block each
   *      other (spec §7.4) — so the spawn this entry was marked for can still
   *      land, and its placeholder must survive a remote run already in
   *      flight. The same holds for one that started AFTER the mark, which is
   *      why rule 1 is local-only too (bug-57): no remote run, whenever it
   *      started, is this spawn's landing.
   */
  private expired(
    project: string,
    requestedAt: number,
    realRuns: readonly OrchestratorRun[],
    now: number
  ): boolean {
    if (now - requestedAt > RUN_STALE_MS) return true;
    if (realRuns.some((run) => run.project === project && run.status === 'running')) return true;
    const landed = (run: OrchestratorRun): boolean => run.project === project && Date.parse(run.startedAt) >= requestedAt;
    return realRuns.some(landed);
  }
}
