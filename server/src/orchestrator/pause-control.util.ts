import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { writeJsonAtomic } from '../atomic-write.util';
import type { OrchestratorRun } from '../../../shared/types';

/**
 * pause-control.util.ts — `~/.backlog-manager/settings/orchestrator-control/
 * <encodeURIComponent(project)>.json`, the pause request (task-17).
 *
 * This is one of the few files this server still writes (the watchdog
 * config and the other settings live in Mongo now), and it is unlike them in the way that matters: they are written
 * here and read here, while this file is written here and read by
 * `skills/backlog-orchestrate/tools/orchestrate.mjs` at its two dispatch
 * gates. `settings/tick.json`, `review.json` and `headless.json` travel server → tool too, as standing settings; this is the one addressed to a single run.
 * `registry.json` and `run.json` travel tool → server.
 *
 * **Why under `settings/`, when this is emphatically not a setting.**
 * `settings/` is the read-write nested mount inside the otherwise read-only
 * `~/.backlog-manager` bind (docker-compose.yml) — it is the only ground
 * this process can write at all in the container. A control directory
 * anywhere else would either be unwritable there or would need a second
 * nested mount for one small file, and a second mount is a deployment fact a
 * future reader has to discover the hard way. So the directory is chosen for
 * writability, and this comment is the record that its NAME overstates what
 * it holds: one per-run control request, deleted on cancel and retired by
 * the run's own `unpausedAt` stamp otherwise.
 *
 * **Why a file and not a field on `run.json`.** That file has exactly one
 * writer, `orchestrate.mjs` (CLAUDE.md's invariant). A pause request starts
 * in a browser and has to reach a headless session that may be minutes into
 * a `claude -p` child; the filesystem is the only channel between them. A
 * second writer on `run.json` would trade a well-understood single-writer
 * guarantee for a lost-update race against a run that re-stamps its own
 * heartbeat every few turns — and `run.json`'s single writer is not a
 * convention here, it is the thing the whole orchestrator's crash recovery
 * rests on.
 *
 * **Why the effectiveness predicate is duplicated rather than shared.**
 * `orchestrate.mjs` carries its own `pauseRequestEffective`, the same rule
 * as the one below (`test/guards/control-request-twin.test.ts` runs both
 * copies of both predicates over one table of control files). A skill's `tools/` may never import from this server
 * (nor the reverse) — the same boundary that already forces `orchHome()` to
 * exist twice, and `linkedWorktreeInfo` to exist twice. The predicate is
 * DERIVED on both sides and stored on neither: a stored verdict would be a
 * second answer to a question whose inputs (the file, `startedAt`,
 * `unpausedAt`) all move underneath it, which is precisely the bug class the
 * watchdog's `exhausted` flag was.
 *
 * Read fresh on every call and never cached, for the reason
 * `readWatchdogConfig` gives: the writer here is a browser request seconds
 * old, the reader is a poll a few seconds later, and there is nothing a
 * cache could save that is worth an answer this stale.
 */

/** The shape written to, and expected back from, the control file — the
 *  whole file, not a fragment of a larger one. `orchestrate.mjs` reads the
 *  same three keys and ignores nothing else, because there is nothing else. */
export interface PauseRequest {
  runId: string;
  requestedAt: string;
  /**
   * Which control fact this file records (bug-39).
   *
   * **Absent means `'pause'`**, and that default is not a convenience: every
   * control file this server has already written lacks the key, and every one
   * of them means a pause. A reader that treated absence as anything else
   * would re-interpret bytes written before the key existed.
   *
   * One control fact per project stays ONE FILE. A stop overwrites a pause,
   * and nothing overwrites or deletes a stop its run must still act on: both
   * writers below refuse (`EffectiveStopError`). Two files would be two
   * facts to reconcile ("stopped but also paused"), and the reconciliation
   * would be a third rule nobody reads.
   *
   * The two predicates below are DISJOINT by construction: a `'stop'` file
   * is never an effective pause, and anything that is not `'stop'` is never
   * an effective stop.
   */
  kind?: 'pause' | 'stop';
}

/**
 * `~/.backlog-manager/settings/orchestrator-control`, or
 * `$BM_ORCH_CONTROL_HOME` when set — the same override-a-computed-default
 * shape `watchdogFile()` uses, and the same variable `orchestrate.mjs`'s own
 * `controlHome()` reads. `env` is a parameter rather than a bare
 * `process.env` read so a test can hand it a plain object without mutating
 * the process-wide environment.
 */
export function controlHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.BM_ORCH_CONTROL_HOME || join(homedir(), '.backlog-manager', 'settings', 'orchestrator-control');
}

/**
 * One flat file per project, keyed `encodeURIComponent(<abs path>)` — the
 * same reversible key `orchestrate.mjs`'s `projectDir` uses for its run
 * directories, but flat, because there is exactly one control fact per
 * project and nothing to keep beside it.
 */
export function controlFile(project: string, root: string = controlHome()): string {
  return join(root, `${encodeURIComponent(project)}.json`);
}

/**
 * This project's pause request, or `null` for every way there isn't one:
 * no file, unreadable file, unparseable JSON, a non-object parse, or either
 * required field missing or not a string.
 *
 * Total by construction. The file is written by one process and read by
 * another; a malformed one must never throw out of a request handler, and
 * the tool's own copy of this function takes the identical posture at its
 * dispatch gate, where throwing would wedge a run.
 *
 * "Could not be read" is therefore not told apart from "no request" here. The two writers below must tell them apart, and ask `refuseOverStop`.
 */
export function readPauseRequest(project: string, root: string = controlHome()): PauseRequest | null {
  let text: string;
  try {
    text = readFileSync(controlFile(project, root), 'utf8');
  } catch {
    return null;
  }
  return parsePauseRequest(text);
}

/** The request in a control file's text, or `null` for text that is not one. */
function parsePauseRequest(text: string): PauseRequest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { runId, requestedAt, kind } = parsed as Partial<PauseRequest>;
  if (typeof runId !== 'string' || typeof requestedAt !== 'string') return null;
  // `kind` is carried through only when it is one of the two words. An
  // unrecognised one is DROPPED rather than refusing the whole file, which
  // makes it read as the absent case — a pause. That direction is the safe
  // one: the worst a misread stop can do under this rule is stop at the next
  // item boundary instead of immediately, where refusing the file outright
  // would make a hand-edited `kind` cancel a request somebody made.
  return kind === 'stop' || kind === 'pause' ? { runId, requestedAt, kind } : { runId, requestedAt };
}

/**
 * Is this request one THIS run must act on? Two clauses, both load-bearing:
 *
 *   - `runId` pins a request to one run, so a request that outlived the run
 *     it was made for — a cancel that never arrived, a crash — can never
 *     pause the NEXT run of the same project.
 *   - `requestedAt` must post-date the run's most recent start:
 *     `unpausedAt` when the run has been resumed, `startedAt` otherwise.
 *     This is what RETIRES a request. Without it, a resumed run would read
 *     the very file that paused it at its first dispatch gate and pause
 *     itself again, forever — and no one deletes that file, because the
 *     resume path's `clearPauseRequest` is tidiness (a spawn that never
 *     reaches the session leaves the file behind) rather than correctness.
 *
 * Every malformed or unparseable input answers `false`: a request this
 * function cannot understand is not one a run should stop for.
 *
 * Takes a `Pick`, not a whole run, so a caller can never be tempted to make
 * the answer depend on anything but these three fields — the tool's copy has
 * only these three to work with.
 */
export function pauseRequestEffective(request: PauseRequest | null, run: Pick<OrchestratorRun, 'runId' | 'startedAt' | 'unpausedAt'>): boolean {
  if (request === null) return false;
  // bug-39's one added clause, and the reason the two predicates below are
  // disjoint rather than nested: a STOP is not a stronger pause, it is a
  // different request with a different gate, and a file that says `stop`
  // must not also make `stage <id> preflight` exit `6` — the run would then
  // take the cooperative path (`finish --status paused`) for a request whose
  // whole point is that the cooperative path is not reaching it.
  if (request.kind === 'stop') return false;
  return controlRequestTimely(request, run);
}

/**
 * Is this request an effective STOP for this run (bug-39)? The same two
 * clauses `pauseRequestEffective` applies — `runId` pins it to one run,
 * `requestedAt` must post-date that run's most recent start — plus
 * `kind === 'stop'`, which absence can never satisfy.
 *
 * A separate exported predicate rather than a `kind` argument on the one
 * above: three of the four readers ask only one of the two questions, and a
 * shared entry point with a mode parameter is one call site away from asking
 * the wrong one. `orchestrate.mjs` carries its own copy, for the boundary
 * reason this file's header gives, held to this one by the same guard.
 */
export function stopRequestEffective(request: PauseRequest | null, run: Pick<OrchestratorRun, 'runId' | 'startedAt' | 'unpausedAt'>): boolean {
  if (request === null) return false;
  if (request.kind !== 'stop') return false;
  return controlRequestTimely(request, run);
}

/** The two clauses both predicates share — pinned to this run, and newer than
 *  its most recent start. Private: what makes a request EFFECTIVE is one of
 *  the two exported answers above, never this half of it. */
function controlRequestTimely(request: PauseRequest, run: Pick<OrchestratorRun, 'runId' | 'startedAt' | 'unpausedAt'>): boolean {
  if (request.runId !== run.runId) return false;

  const requestedAt = Date.parse(request.requestedAt);
  const since = Date.parse(run.unpausedAt ?? run.startedAt);
  if (!Number.isFinite(requestedAt) || !Number.isFinite(since)) return false;
  return requestedAt > since;
}

/** What judging a control request needs of a run — the `Pick` both predicates take, and what both writers below ask for. */
export type ControlledRun = Pick<OrchestratorRun, 'runId' | 'startedAt' | 'unpausedAt'>;

/** The sentence for a request that would undo a stop. The pause route answers it as it stands; the stop route's `cancel` adds what to do instead. */
export const STOP_IS_FINAL = 'a stop cannot be withdrawn — the run is already being ended';

/**
 * Thrown by the two writers below in place of undoing a stop that `run` must act on. The rule sits in the writers rather than in the route that first needed
 * it, so a later caller cannot bring an ended run back by not knowing about it. A stop pinned to another run, or one this run has been resumed past, is no
 * longer effective and is written over like any old request.
 */
export class EffectiveStopError extends Error {
  constructor() {
    super(STOP_IS_FINAL);
    this.name = 'EffectiveStopError';
  }
}

/** Thrown by the same two writers when a control file is there and cannot be read, so whether it holds a stop is unknown. */
export class ControlFileUnreadableError extends Error {
  constructor(file: string, reason: string) {
    super(`could not check whether a stop is on file, so nothing was changed — ${file}: ${reason}`);
    this.name = 'ControlFileUnreadableError';
  }
}

/**
 * Throws unless the file may be replaced or deleted on `run`'s behalf. It fails closed on a read error: neither the rename that writes the file nor the unlink
 * that clears it needs to read it, so a stop behind a failed read would be gone without anybody having seen it. A file that reads but holds no valid request
 * is no such unknown: the driver reads those same bytes as no stop, so there is none to protect.
 */
function refuseOverStop(project: string, run: ControlledRun, root: string): void {
  const file = controlFile(project, root);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new ControlFileUnreadableError(file, (err as Error).message);
  }
  if (stopRequestEffective(parsePauseRequest(text), run)) throw new EffectiveStopError();
}

/**
 * Records a pause request for `project` against `run`, returning exactly
 * what landed on disk so the caller can re-derive the verdict from the same
 * bytes rather than echo its own request back.
 *
 * Written through `writeJsonAtomic`, and being atomic matters more here than
 * for the watchdog config: the reader is a DIFFERENT process, polling this path at
 * every dispatch gate, and a half-written file it happened to catch would
 * read as no request at all — a pause silently dropped.
 *
 * `now` is a parameter for the reason every other clock in this codebase is:
 * a test needs one reading it controls, and the stamp is compared against a
 * run's own timestamps rather than merely displayed.
 *
 * `kind: 'stop'` is how a caller says it is the stop route, and is the one
 * write an effective stop gives way to; a pause over it throws, and so does a
 * pause over a file that cannot be read.
 */
export function writePauseRequest(
  project: string,
  run: ControlledRun,
  now: Date = new Date(),
  root: string = controlHome(),
  kind: 'pause' | 'stop' = 'pause'
): PauseRequest {
  if (kind !== 'stop') refuseOverStop(project, run, root);
  // Written even for a `'pause'`, rather than relying on the absent-means-
  // pause default: the default exists to read files this server wrote BEFORE
  // bug-39, not to let it go on writing ambiguous ones. A file whose kind is
  // spelled out says what a person asked for to anyone who opens it, which is
  // the only reason this file is on disk at all.
  const request: PauseRequest = { runId: run.runId, requestedAt: now.toISOString(), kind };
  writeJsonAtomic(controlFile(project, root), request);
  return request;
}

/**
 * Deletes the request, if there is one. `force: true` makes an absent file a
 * no-op rather than a throw, which is the behaviour every caller wants: a
 * cancel for a project that was never paused is a request the user is
 * entitled to make, and the resume path clears the file speculatively.
 *
 * **`only` is the resume path's half (#877).** With it, the file is removed only while it still holds THAT request — not a stop, and the same `requestedAt`.
 * One file holds both kinds and the resume's spawn takes seconds, so a Stop pressed meanwhile has overwritten the pause the resume read; deleting whatever is
 * there threw that Stop away. The read and the delete are both synchronous, and this server is the file's only writer, so nothing can land between them.
 * Without `only` whatever is there goes, which is what `pause`'s own `cancel` means — except a stop `run` must act on, which throws: a stop is final. A file that
 * cannot be read throws too, since it may hold one.
 */
export function clearPauseRequest(project: string, run: ControlledRun, root: string = controlHome(), only?: PauseRequest): void {
  if (only !== undefined) {
    const held = readPauseRequest(project, root);
    if (held === null || held.kind === 'stop' || held.requestedAt !== only.requestedAt) return;
  }
  refuseOverStop(project, run, root);
  rmSync(controlFile(project, root), { force: true });
}
