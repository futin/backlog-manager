#!/usr/bin/env node
// orchestrate: the run-state core for backlog-orchestrate. This tool owns
// EVERY write to a project's run file — the same single-writer discipline
// skills/backlog/tools/backlog.mjs keeps for the registry and for item
// files, applied here to `~/.backlog-manager/orchestrator/<project
// key>/run.json`. Task 3 built init/lock, stage, heartbeat, attention,
// finish and status; Task 4 added `plan` — the queue builder and refusal
// gate that decides which backlog items are executable, in what order, and
// which are refused as ungroomed or flagged as carrying open questions —
// and wired that same gate into `init`'s own queue builder; Task 5 (this
// one) adds `watch` (survive a long headless child across the orchestrator
// loop's own Bash-tool ceiling), `verify` (run the project's proof
// commands and record them), `reconcile` (read-only crash-recovery report)
// and `abort` (tear down worktrees/branches and mark the run over) on top
// of the same run file.
//
//   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" init --project /abs/path/to/repo
//   node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-orchestrate/tools/orchestrate.mjs" status --json
//
// Deliberately standalone: this file imports nothing from skills/backlog/
// tools/backlog.mjs, even though a couple of things below (the git-root
// walk, an ISO timestamp helper) are close cousins of functions already
// written there. Plugin skill directories are installed as independent
// copies of whatever shipped at sync time, and a later prune of one
// skill's tools/ must never break
// another's — so the two tools duplicate a few small helpers on purpose
// rather than share a module neither can safely assume the other has.
// Anywhere this file re-derives something backlog.mjs already has, the
// function's own comment says so and says why.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
// Groom drift (#322): the plan's hash, its section and `planDrift`, from a BYTE-IDENTICAL copy of skills/backlog/tools/drift-lib.mjs that ships beside
// this file. Beside, not imported from there, for the reason the header above gives — a static import of another skill's tools/ that an install pruned
// would fail this whole module at load, and a run whose every command dies over a drift preview is far worse than a stale copy. drift-lib.test.mjs (in
// skills/backlog/tools/) asserts the two files are identical and runs every case against both.
// `extractSection` comes from there too (#705): the gate and the plan hash read sections through one function, so a fix to it cannot reach one and miss the
// other.
import { SpawnTimeoutError, extractSection, planSection, planHash, planDrift, parseGroomedAtFooter, driftLine } from './drift-lib.mjs';
// The PR origin stamp: this tools dir's own byte-identical copy of skills/backlog/tools/origin-stamp.mjs (a skill never imports another skill's tools).
import { originStamp } from './origin-stamp.mjs';

// --- errors -------------------------------------------------------------
// Carries the intended process exit code so `main`'s one try/catch (see the
// bottom of this file) never has to re-classify an error after the fact —
// the same pattern backlog.mjs's BacklogError uses, duplicated rather than
// imported for the standalone reason above. The contract other tasks quote
// verbatim: 0 success, 1 bad args / unknown item / unknown stage / missing
// input, 3 no run exists, 4 lock held (a fresh OR stale `status: "running"`
// run.json — see cmdInit's own long comment on why both refuse
// identically), 5 `verify` found nothing resolvable to prove itself with
// (that command's own "cannot verify" exit, never used anywhere else), 6
// `stage <id> preflight`/`dispatched` refused because a pause request is
// effective for this run and the call would start work on an item (nothing
// written; the run finishes `paused`; a retry is never refused with it). One
// number is deliberately overloaded: `watch` also exits 3 when its own
// budget elapses with the child still alive — see cmdWatch's own comment
// for why reusing "3" there (rather than minting a new code) is
// intentional, not a collision this file failed to notice.
export class OrchestrateError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'OrchestrateError';
    this.code = code;
  }
}

// --- child processes ------------------------------------------------------
// Every program this file starts goes through `runBounded`, and every one has a limit (#913). Before it, only the network calls and the worktree adds had one:
// a `git` waiting on a lock, a filter driver or a dead network mount held this synchronous process, and the run's lease with it, forever. The one exception is
// `runVerifyCommand`, whose command is a shell string with an hour's limit of its own; `test/guards/skill-spawn-bound.test.ts` names it, and fails on the next
// child started anywhere else.
//
// 60 s for a read of git or the process table, which takes milliseconds when it works at all: the limit says "stuck", never "slow". 300 s for a worktree
// add or remove, which writes or deletes a whole checkout and may run a hook or fetch LFS objects. The env names exist for the suites, as
// `BM_VERIFY_TIMEOUT_MS` does: no test may wait a real minute.
const SPAWN_TIMEOUT_MS = 60_000;
const WORKTREE_TIMEOUT_MS = 300_000;

function limitFrom(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isInteger(raw) && raw > 0 ? raw : fallback;
}

const spawnTimeoutMs = () => limitFrom('BM_SPAWN_TIMEOUT_MS', SPAWN_TIMEOUT_MS);
const worktreeTimeoutMs = () => limitFrom('BM_WORKTREE_TIMEOUT_MS', WORKTREE_TIMEOUT_MS);

// `abort` runs one teardown per item inside ONE Bash call, whose ceiling is 600 s, and writes what it found only once the loop is over: cut off by that
// ceiling it records nothing, releases no claim and leaves the run `running`. So its children share a budget. Each gets its ordinary limit until the budget is
// spent, and then ten seconds, which is still plenty for a tree that is not stalled. The three minutes left under the ceiling are for the claim releases and
// `finish`. `BM_ABORT_BUDGET_MS` is for the suites, like the two above.
const ABORT_BUDGET_MS = 420_000;
const ABORT_FLOOR_MS = 10_000;

const abortBudgetMs = () => limitFrom('BM_ABORT_BUDGET_MS', ABORT_BUDGET_MS);

/** The limit of `abort`'s next child: `full`, or what is left of the budget, never under the floor and never over `full`. Exported for its unit case. */
export const abortLimit = (full, remaining) => Math.min(full, Math.max(ABORT_FLOOR_MS, remaining));

// `60 s` for a whole number of seconds, else `300 ms`, so a sentence never rounds the limit it reports.
const formatLimit = (ms) => (ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`);

/**
 * `spawnSync` with a limit it cannot be called without. A child that finished, whatever its exit status, comes back as `spawnSync`'s own result with
 * `timedOut: null`. One that hit the limit THROWS, because its `status` is `null` and every `status !== 0` branch in this file would read that as an answer:
 * "no such branch", "not in the worktree". A call site that has a real branch for a failure asks for the result with `timeoutAsResult` instead, and gets the
 * sentence in `timedOut` — so it handles the timeout by name rather than by accident. Exported for its unit case.
 *
 * The kill is SIGTERM, on which git removes its lock files; `readPluginInventory` passes SIGKILL.
 */
export function runBounded(command, args, { timeout, ...options } = {}, { timeoutAsResult = false } = {}) {
  if (!Number.isInteger(timeout) || timeout <= 0) throw new TypeError(`${command} was started without a time limit`);
  const result = spawnSync(command, args, { ...options, timeout });
  if (result.error?.code !== 'ETIMEDOUT') return { ...result, timedOut: null };
  const timedOut = `${[command, ...args].join(' ').slice(0, 200)} did not finish within ${formatLimit(timeout)}`;
  if (!timeoutAsResult) throw new OrchestrateError(timedOut, 1);
  return { ...result, timedOut };
}

// --- the API, for a tracker project (task-47) ------------------------------
//
// A project whose committed `backlog/source.json` says `github` has NO ITEM
// FILES: its queue comes from `GET /api/items`, and its claim — the thing that
// stops two machines working one issue — is a comment the API writes. Both go
// through the local backlog-manager server, which holds the credential; this
// tool never talks to GitHub and never holds a token.
//
// **Every one of these calls is a CHILD PROCESS.** `fetch` is asynchronous and
// `main` below is not, deliberately — see `api-call.mjs`'s own header for the
// whole argument, and the `process.exitCode` rule in
// `.claude/rules/skills.md` for what it protects. `spawnSync` reaps the
// child before this function returns, so nothing asynchronous ever exists in
// THIS process.
//
// **In files mode nothing below is ever reached.** Not one command in this
// tool spawns the helper for a project with no marker or a `files` one; test
// case O-1 pins that by running the whole stage sequence twice: against a
// recording server that must see no request, and with `BM_API_PORT` pointed at
// a closed port, expecting exit `0` and an empty stderr at every step.

// The stack is not running. A code of its own rather than a `1`, for the
// reason `backlog.mjs`'s own exit `5` has one: "the store said no" and "there
// is no store reachable at all" are different things to a caller, and the
// second has the same fix every time. `5` was already taken here (`verify`:
// nothing to verify with) and so was `3` (`watch`: budget elapsed), and
// SKILL.md branches on both — so this tool's number is `8`, not the helper's.
const EXIT_API_DOWN = 8;

// An API refusal the command cannot absorb — a 500 on the route that closes an
// issue, a 400 naming a field this tool composed wrong. Distinct from `1`,
// which means "this call was wrong": a `9` means the call was right and the
// other side would not do it, and the reaction is a park rather than a fix.
// Commands that CAN absorb a refusal do — a `claim` 409 naming another holder is
// exit `0` and a skipped item, because a refusal is information.
const EXIT_API_REFUSED = 9;

const API_CALL = fileURLToPath(new URL('./api-call.mjs', import.meta.url));

// The helper's own private exit codes, named here because this is the only
// place that reads them. They are deliberately NOT this tool's: `api-call.mjs`
// answers `3`/`5` and knows nothing about `watch`'s budget or `verify`'s
// nothing-to-prove, and this function is the one-way mapping between the two
// vocabularies.
const HELPER_EXIT_NON_2XX = 3;
const HELPER_EXIT_NO_API = 5;
const HELPER_EXIT_TIMEOUT = 6;

// The helper bounds its own request at `API_CALL_TIMEOUT_MS` in `api-call.mjs` (30 s) and exits `6`; this is the backstop for a child that cannot reach
// its own timer — a node that hangs before `fetch` is even made — so no `apiCall` can hold this synchronous process past it (#586). It sits five seconds
// above the helper's bound so the helper's own sentence, which names the request, is what a person reads in the ordinary case.
const API_CALL_TIMEOUT_MS = 30_000;
const API_CALL_SPAWN_TIMEOUT_MS = API_CALL_TIMEOUT_MS + 5_000;

// One request. `{ ok, status, data }` for a 2xx and for an ordinary refusal
// alike — a 409's body is what the caller needs in order to skip an item
// rather than fail — and a throw only for the stack being down, which no
// command can proceed past.
//
// `status` is `null` for a non-2xx, and that is honest rather than lazy: the
// helper prints the status to stderr for a human and hands the BODY to stdout,
// and every branch in this file that cares reads the body's own `error` or
// `holder`. A caller that genuinely needs the number can read it off `stderr`.
// Carrying a parsed-out copy would be a second decoding of the same fact.
//
// The body goes to the child on STDIN, never on argv: a `state` heartbeat
// carries a whole queue item — verification rows, usage entries, assumptions
// — and argv has a length ceiling (`E2BIG`) that a long item would cross
// silently at the worst moment.
function apiCall(method, requestPath, body) {
  const argv = [API_CALL, method, requestPath, body === undefined ? undefined : '-'].filter((a) => a !== undefined);
  const options = {
    encoding: 'utf8',
    input: body === undefined ? undefined : JSON.stringify(body),
    maxBuffer: GIT_BLOB_MAX_BUFFER,
    timeout: API_CALL_SPAWN_TIMEOUT_MS
  };
  const res = runBounded(process.execPath, argv, options, { timeoutAsResult: true });

  if (res.status === HELPER_EXIT_NO_API) {
    throw new OrchestrateError((res.stderr || '').trim() || 'the backlog-manager API is not running', EXIT_API_DOWN);
  }
  // An API that did not answer in time is a refusal the command cannot absorb, not the stack being down: something is listening, and a write may have
  // landed, so the reaction is the one `9` already asks for — a park and a re-read — never `8`'s "start the stack". The helper's timeout and this spawn's
  // backstop read the same.
  if (res.status === HELPER_EXIT_TIMEOUT || res.timedOut !== null) {
    const said = (res.stderr || '').trim();
    const stalled = new OrchestrateError(
      said || `the backlog-manager API did not answer ${method} ${requestPath} within ${API_CALL_SPAWN_TIMEOUT_MS / 1000} s — a write may have landed; re-read before retrying`,
      EXIT_API_REFUSED
    );
    // Beside the code, never a code of its own: every command still exits `9` on a stall, and only a loop over many requests needs to tell it from a
    // one-item refusal (`trackerQueueLabel`, #806).
    stalled.timedOut = true;
    throw stalled;
  }
  // A child that could not be spawned at all, or died on a signal. Neither is
  // an API answer, and treating it as one would let a broken node install read
  // as an empty queue.
  if (res.status !== 0 && res.status !== HELPER_EXIT_NON_2XX) {
    throw new OrchestrateError(`api-call.mjs ${method} ${requestPath} failed to run (${res.error ? res.error.message : `exit ${res.status}`})`, EXIT_API_REFUSED);
  }

  let data = null;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    // The helper always writes one JSON line, so this is a child that died
    // before it could. Left `null`; the caller reports what it was doing.
    data = null;
  }
  return { ok: res.status === 0, status: res.status === 0 ? 200 : null, data, stderr: (res.stderr || '').trim() };
}

// The sentence a refusal becomes. The server composes every one of them (it is
// the only side that knows what GitHub said), so this copies the sentence
// rather than inventing a second wording for one fact — the same posture
// `backlog.mjs`'s `apiPost` takes.
function apiErrorText(res, fallback) {
  if (res.data !== null && typeof res.data === 'object' && typeof res.data.error === 'string') return res.data.error;
  return res.stderr || fallback;
}

// Which mode a project is in, read from its committed marker and nothing else
// — this tool's copy of `backlog.mjs`'s `sourceMode`, which is itself a copy of
// the server's `resolveSource`. Restated rather than imported for the reason
// this file's header gives: a plugin skill's `tools/` is installed as a
// standalone copy of what was pushed, and one skill's tools may never import
// another's.
//
// Three answers, and the load-bearing one is the third. Absent or
// `{"kind":"files"}` is `files` — the implicit case is every project on this
// machine today. `{"kind":"github"}` with a usable repo is `github`. Anything
// else is a REFUSAL, never a fallback to files: falling back would make this
// tool build a queue by scanning `backlog/` in a project whose items live on
// GitHub, dispatch sessions for files that are not there, and report every one
// of them as ungroomed.
//
// Read per call and cached nowhere, the same posture the server takes toward
// the same file. Exported only for `test/guards/source-marker-twin.test.ts`
// (#657), which runs this, `tick-lib.mjs`'s `projectSource`, `backlog.mjs`'s
// `sourceMode` and the server's `resolveSource` over the same markers: four
// hand copies of one rule, and a change to one is a change to all four.
export function projectSource(projectRoot) {
  const marker = path.join(projectRoot, 'backlog', 'source.json');
  if (!fs.existsSync(marker)) return 'files';

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch (e) {
    throw new OrchestrateError(`${marker}: cannot be read as JSON (${e.message})`, 1);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OrchestrateError(`${marker}: expected an object with a string "kind"`, 1);
  }
  if (parsed.kind === 'files') return 'files';
  if (parsed.kind === 'github') {
    // GitHub's own character set for an owner and a name, the same class the
    // server's `isRepo` and `backlog.mjs`'s `isValidRepo` enforce, neither
    // half `.` or `..` (#887). A `github`
    // marker with no usable repo is a refusal rather than a files fallback,
    // for the reason above.
    if (typeof parsed.repo !== 'string' || !/^(?!\.{1,2}\/)[A-Za-z0-9._-]+\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/.test(parsed.repo)) {
      throw new OrchestrateError(`${marker}: names kind "github" with no valid "repo" (expected "owner/name")`, 1);
    }
    return 'github';
  }
  throw new OrchestrateError(`${marker} names source kind ${JSON.stringify(String(parsed.kind))}, which this tool cannot orchestrate`, 1);
}

// --- freshness ------------------------------------------------------------
// Fifteen minutes, exactly mirroring shared/types.ts's own RUN_STALE_MS.
// That file is TypeScript and this file is a plugin skill tool that must
// stand alone (see the header comment above), so importing one constant
// from the other is not on the table — the two are kept from silently
// drifting apart the cheap way instead: both test suites (this one and the
// jest suite over shared/types.ts) assert the literal 900000, not just
// "equal to whatever the other file says today," so an edit to either
// constant without the other fails a test immediately rather than months
// later when a run gets declared stale nine minutes early or nine minutes
// late.
export const RUN_STALE_MS = 15 * 60 * 1000;

// True when `updatedAt` is within RUN_STALE_MS of `now` — the one freshness
// check every "is this run still alive" decision in this file reads,
// rather than five call sites each re-deriving the comparison.
function isFresh(updatedAt, now = Date.now()) {
  const t = Date.parse(updatedAt);
  return Number.isFinite(t) && now - t < RUN_STALE_MS;
}

// --- timestamps -------------------------------------------------------------
// Millisecond-precision ISO-8601 — deliberately NOT backlog.mjs's own
// nowISO(), which truncates to the second because ITS timestamps land in a
// human-read frontmatter block where three extra digits are pure noise.
// This file's timestamps live only in a machine-only JSON state file no one
// hand-edits, and two commands here can legitimately run less than a second
// apart in the same process (`init` immediately followed by `stage`, or two
// `heartbeat`s back to back) — keeping the millisecond field is what lets
// `updatedAt` stay strictly monotonic across back-to-back writes instead of
// occasionally colliding on the same whole second and breaking anything
// that compares two heartbeats to prove time actually passed.
function nowISO() {
  return new Date().toISOString();
}

// The run id's own shape, `run-YYYYMMDD-HHMMSS` — matches
// test/fixtures/orchestrator-run.json's own example verbatim. Built from a
// Date's UTC calendar fields rather than by stripping non-digits out of
// `stamp` itself, because `stamp` (see nowISO above) carries millisecond
// digits and a trailing `Z`; a blind digit-strip would fold the
// milliseconds into the id and change its width unpredictably. Second
// resolution is enough: a run id only has to be unique enough to name one
// archived file among a project's `runs/` siblings, and two runs starting
// in the same second is not a case this tool needs to defend against (the
// lock already prevents two runs existing for one project at once).
function makeRunId(stamp) {
  const d = new Date(stamp);
  const pad = (n) => String(n).padStart(2, '0');
  return `run-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

// --- where state lives ---------------------------------------------------

// `$BM_ORCH_HOME` when set, else `~/.backlog-manager/orchestrator/` — the
// override exists solely so a test process (or a developer poking at the
// tool by hand) never touches a real machine's orchestrator state, the same
// escape hatch backlog.mjs's own BM_REGISTRY_FILE provides for the
// registry.
export function orchHome() {
  return process.env.BM_ORCH_HOME || path.join(os.homedir(), '.backlog-manager', 'orchestrator');
}

// Project key = encodeURIComponent(<abs project path>) — reversible with
// decodeURIComponent, no lookup table to keep in sync with the registry or
// with anything else. encodeURIComponent turns every `/` in the path into
// `%2F`, which is what makes the result safe as a single path SEGMENT
// (mkdirSync never has to create intermediate directories for the key
// itself, only for `root` and for `runs/` beneath it) — a plain
// `path.join` of the raw absolute path would instead try to recreate the
// project's entire directory structure underneath `root`, which is not
// what "one directory per project" means here.
export function projectDir(root, project) {
  return path.join(root, encodeURIComponent(project));
}

// --- the pause request (task-17) -----------------------------------------
// This file travels the OTHER way: most of `~/.backlog-manager/` is written by a skill tool and read by the server, and this is written by the SERVER
// (`POST /api/agents/pause`, via `server/src/orchestrator/pause-control.util.ts`) and read here. `settings/tick.json`, `review.json` and `headless.json`
// travel the same way as standing settings; this one alone is addressed to a single run.
//
// It lives under `settings/` because that subdirectory is already the
// read-write nested mount inside the otherwise read-only
// `~/.backlog-manager` (docker-compose.yml) — the server's only writable
// ground. It is emphatically not a *setting*: it is one control request
// about one run, deleted the moment it is cancelled and retired by the
// run's own `unpausedAt` stamp otherwise.
//
// Why a file at all, and not a field on `run.json`: that file has exactly
// one writer, this tool. A pause request originates in a browser, reaches a
// server, and has to arrive at a headless session that may be several
// minutes into a `claude -p` child — there is no channel between those two
// processes except the filesystem, and adding a second writer to `run.json`
// would trade a well-understood single-writer invariant for a lost-update
// race against a run heart-beating every few turns.
//
// `$BM_ORCH_CONTROL_HOME` exists for exactly the reason `$BM_ORCH_HOME`
// does: so a test process never reads (or writes) a real machine's control
// directory and pauses somebody's actual run.
export function controlHome() {
  return process.env.BM_ORCH_CONTROL_HOME || path.join(os.homedir(), '.backlog-manager', 'settings', 'orchestrator-control');
}

// One flat file per project, keyed the same reversible encodeURIComponent
// way `projectDir` keys its directories — but flat rather than a directory,
// because there is only ever one control fact per project and nothing else
// to keep beside it. The server's own `controlFile` computes this identical
// path; the two are duplicated by comment rather than shared by import, for
// the same reason `orchHome()` is duplicated there (a skill's `tools/` may
// never import from the server, and vice versa).
export function controlFilePath(root, project) {
  return path.join(root, `${encodeURIComponent(project)}.json`);
}

// Reads this project's pause request, or `null` for every way there isn't
// one: no file, unreadable file, unparseable JSON, or a parse that isn't an
// object. Deliberately total — a malformed control file must never wedge a
// run, because the process that writes it is not this one and a
// half-written or hand-edited file is not a reason to stop working. The
// same posture `readRun` takes toward an unparseable run.json, minus the
// refusal: a missing pause request is the normal case, not an error.
export function readPauseRequest(project) {
  let text;
  try {
    text = fs.readFileSync(controlFilePath(controlHome(), project), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Is this request one THIS run must act on? Two clauses, both necessary:
//
//   - `runId` pins the request to one run, so a request that outlived the
//     run it was made for (a `cancel` that never arrived, a crash) can never
//     pause the next run of the same project.
//   - `requestedAt` must post-date the run's most recent START — `unpausedAt`
//     when the run has been resumed, `startedAt` otherwise. This is what
//     retires a request: the resume stamp moves past it, and the same file
//     that paused the run stops being effective without anyone having to
//     delete it. Without this clause a resumed run would re-pause itself on
//     its very first dispatch gate, forever.
//
// Derived, never stored — on this side and on the server's alike. A stored
// verdict would be a second answer to a question whose inputs both move
// underneath it, which is the exact bug class the watchdog's `exhausted`
// flag was (a flag written once, never cleared, while the sweeper re-read
// its inputs every tick).
//
// Every malformed input answers `false`: a request this function cannot
// understand is not one a run should stop for.
export function pauseRequestEffective(control, run) {
  if (!controlRequestTimely(control, run)) return false;
  // bug-39's one added clause, and what makes the two predicates DISJOINT
  // rather than nested: a stop is not a stronger pause, it is a different
  // request with a different gate. A `stop` file must never make
  // `stage <id> preflight` exit `6`, because the run would then take the
  // cooperative path (`finish --status paused`) for a request whose whole
  // point is that the cooperative path is not reaching it.
  return control.kind !== 'stop';
}

// Is this request an effective STOP for this run (bug-39)? The same two
// clauses `pauseRequestEffective` applies, plus `kind === 'stop'` — which an
// ABSENT `kind` can never satisfy, so every control file written before this
// key existed goes on meaning exactly the pause it has always meant.
//
// The same rule as the server's own `stopRequestEffective`
// (`server/src/orchestrator/pause-control.util.ts`), duplicated rather than
// imported for the boundary reason `pauseRequestEffective` above already
// gives: a skill's `tools/` may never import from the server.
// `test/guards/control-request-twin.test.ts` runs both pairs of predicates,
// each through its own `readPauseRequest`, over one table of control files.
//
// Read by `stage` and `unpause` (refuse), `inspect` (refuse a usage-limit transcript), `status` (print it), `watch` (kill the child, exit `10`), `keepalive`
// (end) and `abort` (take the lease from a driver that may still hold it). Nothing stores the verdict, the pause's rule for the pause's reason: the inputs all
// move underneath it.
export function stopRequestEffective(control, run) {
  if (!controlRequestTimely(control, run)) return false;
  return control.kind === 'stop';
}

// The two clauses both predicates share. Private on purpose: what makes a
// request EFFECTIVE is one of the two exported answers, never this half of
// it — a caller that reached for this alone would be acting on a request
// without knowing which of the two things it asked for.
function controlRequestTimely(control, run) {
  if (control === null || control === undefined || typeof control !== 'object') return false;
  if (typeof control.runId !== 'string' || typeof control.requestedAt !== 'string') return false;
  if (control.runId !== run.runId) return false;

  const requestedAt = Date.parse(control.requestedAt);
  const since = Date.parse(typeof run.unpausedAt === 'string' ? run.unpausedAt : run.startedAt);
  if (!Number.isFinite(requestedAt) || !Number.isFinite(since)) return false;
  return requestedAt > since;
}

function runFilePath(dir) {
  return path.join(dir, 'run.json');
}

function runsArchiveDir(dir) {
  return path.join(dir, 'runs');
}

// Picks the archive STEM for a finished run — `<runId>` unless
// `<archiveDir>/<runId>.json` is already taken, which makeRunId's
// second-precision shape makes a real possibility, not a theoretical one:
// `finish` followed immediately by `init` (a human clearing a done run and
// starting the next one, or a test doing the same two calls back to back)
// can easily land two runs' worth of archiving in the same wall-clock
// second. Falling through to `-2`, `-3`, … on a collision means the second
// archive can never silently overwrite the first and destroy a finished
// run's only surviving record — the alternative, a bare renameSync straight
// to `<runId>.json`, would make that data loss possible on nothing more
// exotic than a fast human or a fast test.
//
// A STEM rather than a path because a finished run now has TWO archived
// artefacts sharing one name: `<archiveDir>/<stem>.json` (the run file) and
// `<archiveDir>/<stem>/` (that run's sidecar directories — see
// archiveSidecars below). Both are minted from this one answer to "which
// name is free"; deriving the directory by stripping `.json` off a returned
// path at the call site would be a second, weaker copy of the same rule,
// and the sibling-name convention is exactly what lets a reader find a
// run's evidence without any field in the run file recording where it went.
//
// The collision check is on `<stem>.json` ALONE, deliberately not "either
// `<stem>.json` or `<stem>/` is free". The only way to reach a free `.json`
// beside an existing directory of that name is an archive interrupted
// between its two moves (cmdInit moves the sidecars first, then renames
// run.json) — and in that state REUSING the stem is the repair: the next
// init merges whatever sidecars remain into the directory already there and
// completes the rename. Widening the check would instead split one run's
// evidence across `<stem>/` and `<stem>-2.json` permanently.
export function archiveStem(archiveDir, runId) {
  let stem = runId;
  for (let suffix = 2; fs.existsSync(path.join(archiveDir, `${stem}.json`)); suffix++) {
    stem = `${runId}-${suffix}`;
  }
  return stem;
}

// Moves a finished run's SIDECAR artefacts out of the flat, project-scoped
// state directory and into `destDir` (`runs/<stem>/`, the sibling of that
// run's archived `<stem>.json`). Sidecars are keyed by item id, so left flat a
// later run's dispatch of the same item overwrites the first attempt's
// transcript, reviewer report and verify output without a word; that has lost
// all but the last log of an item three runs took. Everything under `<dir>` moves EXCEPT three
// names: `run.json`, which cmdInit renames itself moments later, `runs`, the
// archive folder this would otherwise bury inside its own newest entry, and
// `stale-plans.json` (#322), which is not a run's sidecar at all but
// project-level state that has to OUTLIVE the run that wrote it — its whole
// job is to refuse the next run's dispatch of the same stale plan, so
// archiving it with the previous run would erase every mark at the very
// `init` that was meant to read them.
//
// A DENYLIST of three, not an allowlist of the five names known today
// (`logs`, `reviews`, `verify`, `questions`, `prompts`). Those directories
// are created by DRIVERS following SKILL.md prose (`mkdir -p
// "<dir>/logs"`), never by this tool, so the set is open by construction —
// `prompts/` began as a directory one driver invented unprompted on one
// project, and bug-31 later made it prescribed in SKILL.md §5 and §7 without
// this list needing an edit. An allowlist minted today would silently
// drop whatever the next prose edit names, which is precisely the evidence
// loss this whole mechanism exists to close. `runs/` being off limits to
// drivers is already SKILL.md §2's rule ("stay out of `<dir>/runs/`"), so
// excluding it enforces an existing rule rather than inventing one.
//
// Best-effort throughout, and never fatal. `init`'s contract is that a bad
// call writes nothing and a good call ends with a valid run.json; failing a
// real run over evidence bookkeeping would trade the run for a filing
// error. Every failure warns to stderr naming the entry and continues.
//
// A mover only: what it moves is kept, but not forever — `init` follows it
// with `pruneArchivedSidecars` below, which keeps the newest
// ARCHIVED_SIDECARS_KEPT (20) sidecar directories and every run file.
function archiveSidecars(dir, destDir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    process.stderr.write(`warning: could not read ${dir} to archive its sidecars: ${err.message}\n`);
    return;
  }

  const movable = entries.filter((entry) => entry.name !== 'run.json' && entry.name !== 'runs' && entry.name !== STALE_PLANS_FILE);
  // Created only when there is something to put in it. An unconditional
  // mkdir would leave an empty `runs/<stem>/` after every init, and an
  // empty directory claims evidence exists where none does.
  if (movable.length === 0) return;
  try {
    fs.mkdirSync(destDir, { recursive: true });
  } catch (err) {
    process.stderr.write(`warning: could not create ${destDir} to archive sidecars: ${err.message}\n`);
    return;
  }

  for (const entry of movable) {
    const target = path.join(destDir, entry.name);
    // Reachable only through the interrupted-archive path (sidecars already
    // moved, run.json not renamed yet, a live run since recreating the same
    // name). renameSync onto an existing name is an error on some platforms
    // and a silent replace of an empty directory on others; neither is a
    // thing to do to archived evidence, so the newer copy is left flat and
    // says so rather than being merged in over the top.
    if (fs.existsSync(target)) {
      process.stderr.write(`warning: ${target} already exists — leaving ${entry.name} where it is rather than overwriting archived evidence\n`);
      continue;
    }
    try {
      fs.renameSync(path.join(dir, entry.name), target);
    } catch (err) {
      process.stderr.write(`warning: could not archive ${entry.name} into ${destDir}: ${err.message}\n`);
    }
  }
}

// How many archived SIDECAR directories (`runs/<stem>/`) `init` keeps per
// project, newest first. Run files (`runs/<stem>.json`) are never counted
// and never pruned.
export const ARCHIVED_SIDECARS_KEPT = 20;

// The archive-stem shape: `makeRunId`'s `run-YYYYMMDD-HHMMSS` plus the
// optional `-<n>` collision suffix `archiveStem` mints. Capture 1 is the
// timestamp part, capture 2 the suffix.
const ARCHIVE_STEM_DIR = /^(run-\d{8}-\d{6})(?:-(\d+))?$/;

// Bounds the archive. `archiveSidecars` above was built as a mover and the
// pruning half was never written (#710), while three places — SKILL.md's
// usage note, references/recovery.md and a test comment in
// orchestrate-usage.test.mjs — already said "the logs are pruned long
// before the run history is". Measured on one machine on 2026-12-07:
// backlog-manager's `runs/` was 143 MB for 20 archived runs, the run files
// 400 KB of it and `logs/` 25 MB, and one sidecar directory alone 111 MB —
// a driver had used `<dir>/tmp` as scratch, and the denylist mover
// (correctly, by its own design) carried it into `runs/` where nothing ever
// removed it. Left alone the home grows until the disk is full, and then
// `init`'s own run-file write and the server's settings writes fail.
//
// What is bounded is the SIDECAR directories, never the run files. A run
// file is about 20 KB, and it is what the server reads — `archivedRunFiles`
// lists only `runs/*.json` for `pastRuns`, the run history and
// `archive/run` — so the board's history outlives the evidence, which is
// what those three comments promised. Sidecars are the bulk, and their one
// other reader, backlog-retro's `sidecarRoots`, already catches a missing
// root and only totals less for an old run.
//
// A COUNT rather than an age: a project that runs rarely keeps its last
// runs' evidence however old it is, and a count is the simplest bound to
// state and test. Only directories whose name is stem-shaped are considered
// — a run file, a stray file, or a directory a person put there under
// another name is never touched. Newest first is the timestamp part
// compared as a string (fixed width, so lexicographic is chronological),
// then the suffix compared as a NUMBER, the bare stem being suffix 1:
// `-10` is newer than `-9`, which a string compare would get backwards.
//
// Best effort and never fatal, in `archiveSidecars`' posture: a failed read
// or removal is one `warning:` line naming the entry, and `init` still ends
// with a valid run.json.
export function pruneArchivedSidecars(archiveDir, keep) {
  let entries;
  try {
    entries = fs.readdirSync(archiveDir, { withFileTypes: true });
  } catch (err) {
    process.stderr.write(`warning: could not read ${archiveDir} to prune archived sidecars: ${err.message}\n`);
    return;
  }

  const stems = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const m = ARCHIVE_STEM_DIR.exec(entry.name);
    if (m) stems.push({ name: entry.name, stamp: m[1], suffix: m[2] === undefined ? 1 : Number(m[2]) });
  }
  stems.sort((a, b) => (a.stamp === b.stamp ? b.suffix - a.suffix : a.stamp < b.stamp ? 1 : -1));

  for (const { name } of stems.slice(Math.max(0, keep))) {
    try {
      fs.rmSync(path.join(archiveDir, name), { recursive: true, force: true });
    } catch (err) {
      process.stderr.write(`warning: could not prune archived sidecars ${path.join(archiveDir, name)}: ${err.message}\n`);
    }
  }
}

// --- the stale-plan mark (#322) --------------------------------------------
//
// `<dir>/stale-plans.json`, one per project: `{ "<itemId>": { planHash,
// detail, runId, at } }`. Written ONLY by `stage <id> ungroomed --plan-stale`,
// which §5 calls when an execute session's Outcome opened with the marker line
// `Plan no longer holds: …`; read ONLY by `buildGatedQueue`, which turns the
// item `ungroomed` for as long as its plan still hashes the same. Without it
// the item stays groomed on disk, so the next run dispatches the same stale
// plan, the session spends itself discovering the same thing, and the run
// pays for it again — once per run, forever.
//
// Keyed by the PLAN's hash rather than cleared by anybody, and that is the
// whole of how a mark goes away: a re-groom rewrites `## Plan`, the hash moves,
// and the entry — still on disk — simply stops matching. The hash leaves out the
// line endings and the `bm:groomed-at` footer, so re-stamping or rewriting the
// same plan clears nothing. There is no "clear" verb, which would be a second
// way to dispatch the same stale plan, and no second writer for one to need. The next `--plan-stale` for the
// same id replaces the entry, which is the prune.
//
// Project-level state rather than a run's sidecar, so `archiveSidecars` leaves
// it in place — see the denylist there.
const STALE_PLANS_FILE = 'stale-plans.json';

// The marker line's fixed opening, shared by `inspect` (which recognises it)
// and `stage --plan-stale` (which re-reads it and strips it to get the detail).
// backlog-execute's SKILL.md states the same words as its half of the contract.
const PLAN_STALE_PREFIX = 'Plan no longer holds:';

// Fail-open by design: absent, unreadable, empty or malformed all read as "no
// marks". A lost mark costs one execute session that re-runs `drift`, finds
// the same breakage and writes the same marker again — backlog-execute's
// re-check is the backstop — whereas a read that threw would take `plan` and
// `init` down over a file that only ever narrows a queue. Creates nothing:
// `plan` calls this, and `plan` writes nothing anywhere.
function readStalePlans(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, STALE_PLANS_FILE), 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Temp file + rename in the same directory, the shape `writeRunAtomic` gives
// for the same reason. A malformed file read as `{}` above is replaced here
// rather than preserved: unlike the registry, nothing in it is anybody's only
// copy of anything — every mark is re-derivable by the next execute session.
function writeStalePlanMark(dir, itemId, mark) {
  const marks = readStalePlans(dir);
  marks[itemId] = mark;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${STALE_PLANS_FILE}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(marks, null, 2) + '\n');
  fs.renameSync(tmp, path.join(dir, STALE_PLANS_FILE));
}

// The gate's half: the reason a marked item is refused with, or `null` when
// there is no mark for it or the mark was filed against a different plan.
function staleMarkReason(marks, itemId, hash) {
  const mark = Object.hasOwn(marks, itemId) ? marks[itemId] : null;
  if (mark === null || typeof mark !== 'object' || mark.planHash !== hash) return null;
  const day = typeof mark.at === 'string' ? mark.at.slice(0, 10) : 'unknown date';
  return `plan no longer holds (run ${mark.runId}, ${day}): ${mark.detail} — re-groom it`;
}

// `inspect`'s half: the marker line when it is the Outcome's first non-empty
// line, else `null`. A tracker outcome file may open with its own
// `## Outcome` heading, which is skipped; nothing else is. Mechanical on
// purpose, so the driver never has to judge whether an Outcome "means" stale.
function planStaleLine(outcome) {
  if (typeof outcome !== 'string') return null;
  const lines = outcome
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const first = lines[0] !== undefined && /^##\s+Outcome$/.test(lines[0]) ? lines[1] : lines[0];
  return first !== undefined && first.startsWith(PLAN_STALE_PREFIX) ? first : null;
}

// The Outcome a session left for one item, from where `inspect` reads it:
// `<dir>/outcomes/<n>.md` in a tracker project, the item file's `## Outcome`
// IN THE WORKTREE in a files one (the main tree's copy has not changed and
// will not until the merge; a worktree the run recorded wins over the
// conventional path). `text` is `undefined` when there is none. One function
// so `inspect`'s `planStale` and `stage --plan-stale` can never read two
// different files and disagree about whether a session said its plan broke.
function readItemOutcome(dir, root, run, item) {
  if (projectSource(run.project) === 'github') {
    const outcomePath = outcomeFilePath(dir, item.id);
    return { text: fs.existsSync(outcomePath) ? fs.readFileSync(outcomePath, 'utf8') : '', path: outcomePath, found: null };
  }
  const recorded = item.worktree;
  const worktree = recorded && fs.existsSync(recorded) ? recorded : path.join(root, '.worktrees', item.id);
  const found = fs.existsSync(worktree) ? findItemFilePath(worktree, item.id) : null;
  const text = found === null ? undefined : extractSection(fs.readFileSync(found.path, 'utf8'), 'Outcome');
  return { text, path: found === null ? null : found.path, found };
}

// Is `dir` the top of a LINKED GIT WORKTREE? Returns a
// `{ worktree, gitdir, projectRoot }` description if so, or null for
// anything else — an ordinary clone, a main working tree, a submodule
// working tree, or a directory with no `.git` at all.
//
// The whole discriminator is what `<dir>/.git` IS, and it takes two small
// reads rather than a `git rev-parse` subprocess in front of every command:
//
//   - a DIRECTORY — ordinary clone or main tree. Not a worktree.
//   - a FILE whose `gitdir:` target contains a `commondir` entry — a linked
//     worktree. This is the case that has to be refused.
//   - a FILE whose target has NO `commondir` — a submodule working tree.
//     Not a worktree, and resolving it to itself is the correct answer.
//
// That last case is why "`.git` is a file" is not on its own a sufficient
// test, and the distinction was verified against real git plumbing rather
// than assumed: a worktree gitdir (`<main>/.git/worktrees/<name>`) carries
// `HEAD commondir gitdir index logs refs`, a submodule gitdir
// (`<super>/.git/modules/<name>`) carries `HEAD config description hooks
// index info logs objects packed-refs refs`. `commondir` is present in
// exactly one of them. The test suite builds a real submodule for exactly
// this case, so a future git that changes the layout fails loudly here
// instead of silently refusing inside every submodule.
//
// Both pointers can be relative, and both are resolved against the right
// base: the `.git` file's `gitdir:` against the directory holding that file
// (a submodule's is written relative, and git can be configured to write
// relative worktree pointers too), and `commondir` against the gitdir
// itself (`../..` in practice). `projectRoot` — the main working tree,
// i.e. the common git dir's parent — is best-effort and may come back null:
// a bare main repo has no working tree to name, and refusing while naming
// only the worktree and its gitdir still beats answering wrongly.
export function linkedWorktreeInfo(dir) {
  const gitEntry = path.join(dir, '.git');
  let stat;
  try {
    stat = fs.statSync(gitEntry);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  let pointer;
  try {
    pointer = fs.readFileSync(gitEntry, 'utf8');
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
  if (!match) return null;
  const gitdir = path.resolve(dir, match[1]);

  let commonRaw;
  try {
    commonRaw = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim();
  } catch {
    // No commondir — a submodule (or a gitdir this process cannot read, in
    // which case refusing on a guess would be worse than the status quo).
    return null;
  }
  const commonDir = path.resolve(gitdir, commonRaw);

  // The main tree is the common git dir's parent, but only when that common
  // dir actually IS a `.git` directory inside a working tree. A bare main
  // repo's common dir is the repository itself (`/srv/foo.git`), whose
  // parent is not a checkout of anything.
  let projectRoot = null;
  if (path.basename(commonDir) === '.git') {
    try {
      if (fs.statSync(commonDir).isDirectory()) projectRoot = path.dirname(commonDir);
    } catch {
      projectRoot = null;
    }
  }

  return { worktree: dir, gitdir, projectRoot };
}

// The one refusal message, shared by the two entry points that can arrive
// at a worktree (cwd-derived, in resolveProjectRoot below, and
// `--project`-derived, in cmdInit). Actionable by construction: the
// operator who trips this is mid-run and possibly unattended, so the
// message names the directory that is wrong AND the directory to re-run
// from, without shelling out to git for either.
//
// Exit 1, never 3. Code 3 means "no run exists," which is exactly the
// answer this bug used to give for a perfectly healthy run — an unattended
// loop treating 3 as "nothing to do" would read the run as absent. Code 1
// is "a problem with THIS call, independent of run state; nothing is ever
// written," which is precisely what this is.
function refuseLinkedWorktree(info) {
  const where = info.projectRoot
    ? `its project root is ${info.projectRoot} — re-run this command from there`
    : `its shared git dir is ${info.gitdir}, whose main working tree could not be determined (a bare main repo?) — re-run this command from the project root`;
  throw new OrchestrateError(
    `${info.worktree} is a linked git worktree, not a project root; ${where}. orchestrate.mjs keys a run under the project's own path, so a worktree would write to a location nothing else ever reads`,
    1
  );
}

// Walks up from `startDir` looking for a `.git` entry, exactly the git-root
// walk backlog.mjs's own resolveRoot does. Duplicated rather than imported
// for the standalone reason in this file's header comment — and no longer
// byte-identical to it: this walk refuses a linked worktree (see
// linkedWorktreeInfo above) where backlog.mjs's deliberately resolves one
// to itself. The two tools want opposite answers from the same shape,
// because the headless `backlog-execute` sessions this orchestrator
// dispatches run backlog.mjs INSIDE a worktree on purpose — the item file
// they read and stamp is the worktree's own copy.
//
// Every command but `init`, `plan` and `denials` uses this — not a `--project` flag — to decide
// which project's run.json it means. That asymmetry is deliberate, not an
// oversight: `init` is the one command that can plausibly run from
// somewhere other than the project itself (a server endpoint spawning the
// orchestrator, say, before its child process has even changed into the
// project directory), so it takes the path explicitly. Every other command
// — `stage`, `heartbeat`, `attention`, `finish`, `status`, and (Task 5)
// `watch`/`abort` — is only ever invoked BY the orchestrator loop itself,
// whose own cwd IS the project root for the run's entire lifetime (the
// per-item worktrees Task 5 creates are a separate concern: the headless
// sessions that do the actual item work run `backlog.mjs` inside those
// worktrees, never `orchestrate.mjs` — this tool's own commands never run
// from inside one).
//
// bug-2 is why that contract is now enforced here rather than only stated
// in the skill. The contract used to be prose alone, and prose can only
// bind the commands it knows about: the trap was armed by anything at all
// that left the session's cwd inside a worktree — in the run that surfaced
// it, an ad-hoc `pnpm exec jest --version` probe, a command the skill has
// no reason to mention. Every later call then resolved to the worktree,
// whose `.git` is a file the old `existsSync` test could not tell from a
// directory, and reported exit 3, "no run exists," for a live and healthy
// run. Nothing was corrupted and nothing said the project had been
// misidentified; the run simply appeared to vanish. Refusing on cwd here
// costs two small reads on a path already being stat'ed and turns that
// silent wrong answer into a loud, actionable one.
//
// What is deliberately NOT checked: `stage --worktree`, `stage --branch`
// and `verify --cwd`. Those name a per-item worktree on purpose — they are
// the very mechanism that keeps this tool's own cwd in the main tree — so
// the check belongs on cwd-derived and `--project`-derived roots only.
export function resolveProjectRoot(startDir = process.cwd()) {
  const resolvedStart = path.resolve(startDir);
  let dir = resolvedStart;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      const worktree = linkedWorktreeInfo(dir);
      if (worktree) refuseLinkedWorktree(worktree);
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new OrchestrateError(
        `no .git found in ${resolvedStart} or any parent directory — orchestrate.mjs resolves "which project" from its own cwd for every command except init, plan and denials, so this must run from inside the project being orchestrated`,
        1
      );
    }
    dir = parent;
  }
}

// --- reading and writing the run file --------------------------------------

// Reads and parses the project's run.json, or throws a code-3 OrchestrateError
// ("no run exists") for either of the two ways that can be true: the file is
// genuinely missing, or it is present but doesn't parse as JSON. The two are
// folded into the same exit code deliberately — code 3 is documented as "no
// run exists," and a run file this tool cannot even read back is not a run
// this tool can act on, whatever put it in that state. (This tool is the
// run file's only writer, so an unparseable run.json is not a shape this
// tool itself ever produces via a completed write — atomic rename means a
// reader never observes a half-written file — but a hand-edit or a
// truncated disk write from outside this tool's control is not impossible,
// and refusing cleanly beats crashing on a JSON.parse exception with a
// bare stack trace.)
export function readRun(dir) {
  const file = runFilePath(dir);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw new OrchestrateError('no run exists for this project — run `orchestrate.mjs init --project <path>` first', 3);
    }
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new OrchestrateError(`${file}: exists but does not parse as JSON (${e.message}) — nothing this tool can act on`, 3);
  }
}

// The one place any run.json is ever written. Atomic by construction: the
// full new content is written to a temp file in the SAME directory (so the
// eventual rename is on the same filesystem and therefore atomic at the OS
// level — a temp file on a different filesystem would make renameSync fall
// back to a copy, which is not atomic), then renameSync replaces run.json
// in one step. A reader can only ever observe the old complete file or the
// new complete file, never a partial write — and there is never a leftover
// temp file to clean up afterward, because renameSync's whole job is
// removing the temp name by giving its content the target name instead.
// The random suffix (rather than just the pid) guards against two writes
// racing inside the same process across two commands run back to back in a
// test, where the pid alone is constant.
//
// Atomic per write is not serialised across writes: two processes that each
// read, mutate and write leave whichever wrote last (#349). So every write
// happens under the run lock below, and this function refuses one that does
// not (#1119). The rule used to be a list, kept here, of the commands known to
// overlap, with every other one called safe on a bare read and write; the same
// defect then came back for the next pair three times (#349, #427, #951),
// because a board Stop starts `--abort` beside a live driver at any moment and
// so overlaps anything that driver runs. A new writer uses `mutateRun`. The few
// functions that write any other way, each with its reason, are the list in
// `orchestrate-control.test.mjs`. The throw is a plain `Error`, not an
// `OrchestrateError`: no call a person can make causes it, only a missing lock
// in this file. Exported for its suite only.
export function writeRunAtomic(dir, run) {
  if (lockedDir !== dir) throw new Error(`run.json in ${dir} was about to be written without its run lock — write it through mutateRun`);
  fs.mkdirSync(dir, { recursive: true });
  const file = runFilePath(dir);
  const tmp = path.join(dir, `.run.json.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(run, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// --- the run lock (#349) ----------------------------------------------------
//
// `<dir>/run.json.lock`, created with `wx` so exactly one process holds it,
// holding the holder's pid and an ISO time. It guards a read-modify-write of
// run.json and nothing longer: a read, an in-memory change and one
// `writeRunAtomic` — never a test suite, a network call or a subprocess —
// so a holder keeps it for milliseconds and a waiter's 20 ms retry is cheap.
//
// A lock is broken, not waited out, when its holder pid is not alive (a
// process killed mid-section can never release it) or its mtime is older
// than RUN_LOCK_STALE_MS — far longer than any critical section, so an aged
// lock is a dead one whose pid has been reused. A leftover lock therefore
// needs no cleanup from `abort` or `init`: the next acquire breaks it.
// Nothing else reads it: `archivedRunFiles` reads only `runs/`, and a lock a
// killed holder left behind is moved by `init`'s `archiveSidecars` into
// `runs/<stem>/` like any other sidecar — harmless, since `init` archives
// only a finished run, which no writer is touching, and nothing reads it there.
//
// The lock is created by `link`ing a fully written temp stamp into place,
// never by `open(wx)` then `write`: between those two syscalls the file exists
// and is empty, and a waiter reading it then would judge the torn stamp
// breakable and break a live lock. A break renames the lock aside first and
// deletes it only if the aside holds the bytes it judged — two waiters that
// both judged the same dead lock cannot have the slower one delete the lock
// the faster one has just created; that one is put back instead.
//
// A deadline miss is exit 1 naming the lock file, with run.json untouched:
// a writer that cannot get the lock must not write around it, or the lock
// guarantees nothing. `BM_RUN_LOCK_TIMEOUT_MS` shortens the deadline so the
// tests that pin it stay fast.
const RUN_LOCK_RETRY_MS = 20;
const RUN_LOCK_STALE_MS = 30_000;

// Its own class so `keepalive`, the one caller that has a next tick to retry on, can tell "the lock was busy" from every other exit 1.
class RunLockTimeout extends OrchestrateError {}

function runLockPath(dir) {
  return path.join(dir, 'run.json.lock');
}

function runLockTimeoutMs() {
  const raw = Number(process.env.BM_RUN_LOCK_TIMEOUT_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : 5_000;
}

// The stamp at `file` when the lock can be broken — its holder is dead, its
// stamp is unreadable, or it is older than any critical section can be —
// else `null`. The stamp is what `breakRunLock` checks it is removing. Exported
// for its suite only, as `breakRunLock` is: the race they close has no CLI path.
export function runLockBreakable(file) {
  let text;
  let mtimeMs;
  try {
    text = fs.readFileSync(file, 'utf8');
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch (e) {
    // Released between our failed create and this read: nothing to break,
    // and the next create attempt will simply succeed.
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  if (Date.now() - mtimeMs > RUN_LOCK_STALE_MS) return text;
  const pid = Number(String(text).split('\n')[0]);
  // A hand-written stamp names no process to wait for. Only a stamp naming a
  // positive integer pid is waited on, and only while it is alive.
  if (!Number.isInteger(pid) || pid <= 0) return text;
  return pidAlive(pid) ? null : text;
}

// Removes the lock only if it still holds `judged`: renamed aside under a
// name unique to this process, compared, then deleted — or linked back when
// another waiter broke the judged lock first and this rename took the fresh
// one it created. A link refused with EEXIST means a third process holds the
// lock now; the aside is then dropped, as the stale lock it replaced was.
export function breakRunLock(file, judged) {
  const aside = `${file}.broken-${process.pid}-${Date.now()}`;
  try {
    fs.renameSync(file, aside);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  try {
    if (fs.readFileSync(aside, 'utf8') !== judged) {
      try {
        fs.linkSync(aside, file);
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
  } finally {
    fs.rmSync(aside, { force: true });
  }
}

// The directory whose run lock this process holds right now, or `null`: what `writeRunAtomic` checks. One variable and not a set, because the lock is not
// re-entrant. Nothing called from inside a `withRunLock` or `mutateRun` callback may take it again: it would wait on its own live pid until the deadline.
let lockedDir = null;

function withRunLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true });
  const file = runLockPath(dir);
  const deadline = Date.now() + runLockTimeoutMs();
  const stamp = `${file}.${process.pid}`;
  fs.writeFileSync(stamp, `${process.pid}\n${nowISO()}\n`);
  try {
    for (;;) {
      try {
        fs.linkSync(stamp, file);
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      const judged = runLockBreakable(file);
      if (judged !== null) {
        breakRunLock(file, judged);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new RunLockTimeout(`${file}: held by another process past ${runLockTimeoutMs()} ms — run.json was not written`, 1);
      }
      sleepSync(RUN_LOCK_RETRY_MS);
    }
  } finally {
    // The link, once made, is the lock; the temp name was only its source.
    fs.rmSync(stamp, { force: true });
  }
  try {
    lockedDir = dir;
    return fn();
  } finally {
    lockedDir = null;
    // Unlink only our own lock: if this one was broken as stale and taken by
    // another process, deleting it would release THEIR critical section.
    try {
      if (Number(fs.readFileSync(file, 'utf8').split('\n')[0]) === process.pid) fs.rmSync(file, { force: true });
    } catch {
      /* already gone — nothing to release */
    }
  }
}

// lock → readRun → assertDriver → mutate(run) → writeRunAtomic → unlock, and
// answers the run as written. `mutate` returning `false` (exactly) skips the
// write — the stop path in `watch` that has nothing to persist — so the read
// and the decision still happen under the lock. `mutate` must make no
// network or subprocess call: the lock is held for its whole length.
function mutateRun(dir, mutate) {
  return withRunLock(dir, () => {
    const run = readRun(dir);
    assertDriver(run);
    if (mutate(run) !== false) writeRunAtomic(dir, run);
    return run;
  });
}

// --- the driver lease (bug-19) ---------------------------------------------
//
// `--resume` is not a command. It is a prose flow in references/recovery.md
// that a session carries out with the ordinary commands below, and `init` —
// the one command that refuses a run already going — is deliberately never part
// of it, since exit 4 is what `init` answers for the very run file a resume exists to
// take over. The run lock does not settle this: it orders two processes' writes,
// so neither is lost, and says nothing about which of two drivers may write at
// all. Each would go on staging and merging over the other's decisions, one
// well-ordered write at a time. `run.json`'s single-writer
// guarantee is a statement about which PROGRAM writes it, which two instances
// of that program satisfy while destroying each other's state.
//
// That is not hypothetical: on 2026-09-05 two live sessions held one crashed
// run — one spawned by this app's own `POST /api/agents/resume`, one by the
// dashboard's session-resume, which nothing in backlog-manager requested and
// no server-side lock could ever refuse. Both were heading for a merge to
// `main`. This is the only layer both spawn shapes pass through, which is why
// the durable half of the fix lives here rather than only in the server.
//
// The lease gives a DETERMINISTIC SINGLE SURVIVOR with no cross-process
// locking primitive: on a crashed run both resumers may claim, the later write
// wins, and the loser's very next write refuses and stops it. Last-writer-wins
// — the property that makes a racing `stage` dangerous — is exactly what makes
// `claim` safe: precisely one of the two claims is visible afterwards, and
// every subsequent write is checked against it.

// Exit code for "another session has taken this run over". Its own number
// rather than a `1` for `6`'s reason: the reaction is not "fix this call and
// retry", it is STOP — write nothing more and exit.
const EXIT_FOREIGN_DRIVER = 7;

// bug-39. Exit code for "a stop was requested for this run" — `6`'s sibling,
// and its own number for the reason `6` and `7` each have one: the reaction
// is neither a fix nor a retry. A `6` says "stop at the next item boundary,
// then `finish --status paused`"; a `10` says "stop NOW and go to `--abort`",
// which is a different command and a different ending. Collapsing the two
// would make a run that was told to end finish its item first, which is
// precisely the request a stop is not.
const EXIT_STOP_REQUESTED = 10;

// bug-253. Exit code for "`verify` refused a tracker item's `## Done when`
// command the gate never approved". A tracker item's snapshot is re-fetched
// from the live issue after every fix loop, so its commands are whatever the
// issue says NOW, and whoever can edit the issue can edit them. Its own number
// rather than a `1` or a `5`: a `1` reads as "this call was wrong" and a `5` as
// "nothing to verify with", and both send the driver somewhere else — this one
// means the item has an open question (is this command meant to run?) and is
// staged `needs-answers`, never fixed and never retried.
const EXIT_UNAPPROVED_COMMAND = 11;

// #628. Exit code for "the child is gone because the Claude usage limit stopped it" — `watch`'s alone. Its own number because every existing reaction
// is wrong for it: a `0` sends the driver to Inspect, which would read the empty Outcome as a dead session and spend a retry; a `1` reads as "this call
// was wrong". The work is fine and only has to wait, so the driver stages nothing, records no attention entry, and ends its turn while the hold is in
// the future (SKILL.md, `watch`'s exits; references/usage-limit.md).
const EXIT_USAGE_LIMIT = 12;

// This session's identity, or `null` when there is none.
//
// `CLAUDE_CODE_SESSION_ID` is the same variable `backlog.mjs` reads for token
// accounting, and deliberately NOT a synthetic per-process id: each invocation
// of this tool is its own process, so a generated id would present a different
// identity on every command and the run would lock itself out of its own file
// on the second one.
function sessionIdentity() {
  const raw = process.env.CLAUDE_CODE_SESSION_ID;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed === '' ? null : trimmed;
}

// WHERE this driver is (bug-46), for the claim protocol. Its own two lines rather than an import: a skill's `tools/` may never import another's, so the
// duplication with `backlog.mjs`'s `hostIdentity` is the rule rather than a shortcut. Sent beside the session, never folded into it — the session id is an
// equality key three separate checks compare raw.
// `BM_MACHINE_NAME` overrides it, for the reason and with the blank-is-unset rule `backlog.mjs`'s copy states in full. It is read HERE as well as there
// because the two tools claim on the same machine and the server's release clause compares the strings for equality: a driver that published the hostname
// while a hand `abort` published the nickname could not release its own run's claim.
function hostIdentity(env = process.env) {
  const nickname = env.BM_MACHINE_NAME;
  if (typeof nickname === 'string' && nickname.trim() !== '') return nickname.trim();
  return `${os.userInfo().username}@${os.hostname()}`;
}

// The lease a run file carries, or `null` for one that carries none.
// **Absent means unclaimed, never locked**: every run file written before this
// feature existed lacks the key, and a missing field must never be able to
// strand a run.
function runDriver(run) {
  const driver = run.driver;
  if (!driver || typeof driver !== 'object') return null;
  return typeof driver.sessionId === 'string' && driver.sessionId !== '' ? driver : null;
}

// Refuses a mutating command whose run is leased to a DIFFERENT session.
//
// Called by every command that writes and by none that only reads: `status`,
// `plan`, `denials`, `fix-mode` and `reconcile` are what a session evicted from a run
// should still be able to run in order to understand what happened to it.
//
// An unidentified caller (no CLAUDE_CODE_SESSION_ID — a hand-run terminal)
// proceeds with a warning rather than being refused. Refusing would strand the
// one person recovering a run by hand, which is the situation this whole
// feature exists to leave open; the warning is there so nobody reads a
// successful command as proof the lease held.
// Once per process, not once per call: `watch` runs `assertDriver` on every
// poll of its interval, so an unidentified caller printed this line for the
// whole length of a dispatch. The fact does not change within a process — the
// env var is read at every call and cannot appear mid-run — so saying it again
// only buries whatever else that session wrote to stderr.
let leaseWarned = false;

function assertDriver(run) {
  const me = sessionIdentity();
  const driver = runDriver(run);
  if (me === null) {
    if (!leaseWarned) {
      leaseWarned = true;
      console.error(
        "warning: CLAUDE_CODE_SESSION_ID is not set, so this run's driver lease cannot be enforced for this command" +
          (driver ? ` (run.json names ${driver.sessionId} as its driver)` : '')
      );
    }
    return;
  }
  if (driver === null || driver.sessionId === me) return;
  throw new OrchestrateError(
    `this run is being driven by session ${driver.sessionId} (since ${driver.at}), not this one — another session has ` +
      'taken it over. Stop immediately: write nothing more, and exit. See references/recovery.md.',
    EXIT_FOREIGN_DRIVER
  );
}

const CLAIM_USAGE = 'usage: orchestrate.mjs claim';

// `claim` — take this run over, and heartbeat it in the same write.
//
// The first thing a `--resume` session does, replacing the unconditional
// `heartbeat` recovery.md used to open with: same position, same purpose (shrink
// the window in which two resumes can both believe they are alone), now also
// recording WHO, which is what makes the shrinking into a guarantee rather than
// a narrowing.
//
// It refuses exactly one situation: a run that is `running`, FRESH, and leased
// to another session — one that is actively heartbeating already has a driver
// and needs no second one. A crashed run is claimable by anybody, which is the
// point: that is the state a resume exists for, and refusing there would make
// this lease the thing that strands a run instead of the thing that protects it.
// The takeover itself, shared by `claim` and by `abort` (review round 1).
//
// `abort` takes the run over rather than asserting the lease because of what
// abort IS: the run-ending command, whose entire premise is that the driver is
// gone. A crashed run carries the lease of the dead `init` session, so
// asserting it there refused every abort with exit `7` — "another session has
// taken it over", which was false — and `init` then refused the project with
// exit `4` forever, since it refuses any `running` run file fresh or stale.
// That is the lease becoming the thing that strands a run, the one outcome it must never produce.
//
// It lives in the TOOL rather than in an extra `claim` step in
// references/recovery.md's `--abort` section, for the reason SKILL.md's own
// exit-code table gives about prose: recovery.md is read once by a session that
// then makes several hundred turns, and a step it skips is a brick. A rule the
// command applies to itself cannot be skipped.
//
// The refusal rule is the one `claim` has always had, unchanged and applied
// identically here: only a run that is `running`, FRESH and led by another
// session is refused, because that is the one state where somebody else really
// is driving. So aborting a crashed or paused run always works, and aborting a
// live one that another session is actively heartbeating is refused and says
// whose it is — pause it first (a pause is server-side and needs no lease),
// then abort the paused run.
//
// bug-39 added the THIRD PARAMETER, `force`, and it is required with no
// default — the rule `runClaimBlock` follows for `starting` (bug-21) and for
// the identical reason: a default would let a future caller silently opt out
// of the lease check by forgetting an argument, which is the one mistake this
// parameter exists to make impossible.
//
// `force` is passed as `stopRequestEffective(readPauseRequest(run.project), run)`
// by `cmdAbort` and as a literal `false` by `cmdClaim`, and that split IS the
// design. What the refusal below actually measures is the freshness of the run
// FILE, never the liveness of the driver PROCESS — the lease records a session
// id and no pid, and the one process check there is, `keepalive`'s, answers
// only for a driver on the machine it runs on — and a session killed one
// second ago therefore leaves a lease that reads live for fifteen minutes. A recorded control-file request is the evidence this tool
// has no other way to get: a human act that passed the server's origin guard,
// naming this run, made after it started. It is deliberately not a flag: a
// flag is available to every automated caller, including a confused `--resume`
// session, and would reduce the lease to a suggestion.
//
// A stop does NOT open `claim` the same way. A resume taking a live run over
// on the strength of a stop would be the resume fighting the stop, which is
// the one pairing this feature must never produce.
//
// This is also what un-strands the hand-run terminal. The refusal's condition
// is `driver.sessionId !== me`, and an unidentified caller has `me === null`,
// so a person typing the command was refused where `assertDriver` — same file,
// same lease — deliberately warns and proceeds. With a stop on file, `me ===
// null` no longer refuses.
//
// bug-54 added the FOURTH, `aborting`, required for `force`'s reason: `true`
// from `cmdAbort` alone, it stamps the lease this write takes as an ABORT's
// lease — `driver.aborting`, the same instant as `driver.at`. That mark is what
// lets a second abort tell "another session is already ending this run" from
// "another session is driving it", which `force` cannot: a stop is on file in
// both. `cmdAbort` reads the mark before calling here; this function only
// writes it, and a `claim` lease never carries one.
//
// It does not take the run lock itself: both callers call it inside their own
// `withRunLock` section, with the read it judges taken in that same section.
function takeOverRun(dir, run, force, aborting) {
  const me = sessionIdentity();
  const driver = runDriver(run);
  if (!force && driver !== null && driver.sessionId !== me && run.status === 'running' && isFresh(run.updatedAt)) {
    throw new OrchestrateError(
      `run ${run.runId} is alive (last heartbeat ${run.updatedAt}) and driven by session ${driver.sessionId} — ` +
        'nothing to take over. Stop immediately: write nothing, and exit. If that session is gone and this run has ' +
        'to end, request a stop from the board first, then re-run `--abort`.',
      EXIT_FOREIGN_DRIVER
    );
  }

  // One clock reading for both stamps, the same rule `unpause` follows: the
  // lease's `at` and the heartbeat are the same instant, so nothing can land
  // between them and be judged against the wrong one.
  const at = nowISO();
  // `null` for an unidentified caller rather than a placeholder string: a
  // hand-run terminal cannot hold a lease, and writing a made-up id would let
  // it lock out the very session that comes to recover the run afterwards.
  run.driver = me === null ? null : aborting ? { sessionId: me, at, aborting: at } : { sessionId: me, at };
  run.updatedAt = at;
  writeRunAtomic(dir, run);
  if (me === null) {
    console.error('warning: CLAUDE_CODE_SESSION_ID is not set — this run is now unclaimed, and the lease cannot be enforced');
  }
}

function cmdClaim(argv) {
  if (argv.length > 0) {
    throw new OrchestrateError(CLAIM_USAGE, 1);
  }
  const dir = projectDir(orchHome(), resolveProjectRoot());
  // `false`, never a stop's verdict: a resume must never be able to take a
  // live run over. See `takeOverRun`'s own comment for why only `abort` gets
  // the escape hatch.
  let run = withRunLock(dir, () => {
    const read = readRun(dir);
    takeOverRun(dir, read, false, false);
    return read;
  });

  /* task-47, and only for a tracker project: taking the RUN over is not the
     same as taking its ITEMS over. Each in-flight item's issue carries a claim
     posted by the session that just died — still live, still holding the
     lowest comment id — and under the plain protocol this session would lose
     every one of them to a process that no longer exists, once per item, for
     fifteen minutes each.

     So each is re-claimed here, at the one command a `--resume` session opens
     with. The SERVER makes that succeed: a live claim carrying this same
     `runId` is a takeover rather than a contest (`GithubSource.claim`), which
     is why `run` rides every claim and not only the first.

     A claim now held by ANOTHER HOLDER is the one case that is not
     recoverable, and it is not an error either — somebody else picked the
     item up while this run was down. The item goes to `skipped`, and its
     worktree and branch are LEFT IN PLACE and named in the note: the run did
     not lose them, it lost the item, and whatever that session built is still
     on disk for a person to look at. Removing them here would be this run
     deleting work on the strength of somebody else's claim. */
  const reclaimed = [];
  if (projectSource(run.project) === 'github') {
    /* #1119: the requests run outside the run lock, and each answer goes onto a fresh read by a write of its own. One write per item rather than one at the
       end, so a claim id is on file as soon as it exists, and a lease lost during a request (exit `7`) stops the loop before the next item is claimed. A
       claim comment posted just before that is left as it is: it goes stale like any claim nobody beats. `run` is always the run as last written. */
    const answered = (id, apply) => {
      run = mutateRun(dir, (current) => {
        apply(findQueueItem(current, id));
        current.updatedAt = nowISO();
      });
      return findQueueItem(run, id);
    };
    for (const { id } of run.queue) {
      const item = findQueueItem(run, id);
      if (!holdsClaim(item)) continue;
      if (item.stage === 'needs-answers' && stopHandedOver(run, item)) {
        // Marked and not deleted: the comment is still this run's, and `trackerFinish` stamps `finished` on it. With the id gone, a run whose only claimed item
        // this is would never be seen to end on another machine.
        answered(id, (fresh) => {
          fresh.claim = { ...fresh.claim, handedOver: true };
        });
        console.error(`${id} is not claimed again: its claim was released since this run stopped it, so what holds it now is for the issue to say`);
        continue;
      }
      const taken = trackerClaim(run, item);
      if (taken.won) {
        const won = answered(id, (fresh) => {
          fresh.claim = { commentId: taken.commentId };
        });
        reclaimed.push({ id, stage: won.stage });
        continue;
      }
      const lost = answered(id, (fresh) => {
        const where = fresh.worktree === null ? '' : ` — worktree ${fresh.worktree} left in place`;
        applyQueueItemFields(fresh, { stage: 'skipped', note: `${taken.note}${where}` });
      });
      reclaimed.push({ id, stage: 'skipped', note: lost.note });
    }
    // The takeover posted a new comment per item, and a new claim carries no stage. A `needs-answers` item may never be touched again by this run, so its stop
    // would stay on the retired comment and the item would read as free once the run ends: `deriveHold` reads the newest claim's stage and no other.
    heartbeatHeldClaims(run);
    console.log(JSON.stringify({ runId: run.runId, driver: run.driver, updatedAt: run.updatedAt, reclaimed }));
    return 0;
  }

  console.log(JSON.stringify({ runId: run.runId, driver: run.driver, updatedAt: run.updatedAt }));
  return 0;
}

// --- queue items -------------------------------------------------------

// The full RunStage vocabulary, verbatim from shared/types.ts's own
// RunStage union — duplicated for the same standalone reason as
// RUN_STALE_MS above (see that constant's comment). `stage` validates
// against this list; an unrecognized string is a code-1 usage error, never
// silently accepted. `branched` sits right after `merged` — same terminal
// position in the pipeline as the union itself documents: one success exit
// per MergeMode, and a queue item reaches exactly one of the two, never
// both. Pinned equal to the union, order included, by
// test/guards/run-vocabulary-twin.test.ts, as the two lists below are.
const RUN_STAGES = [
  'pending',
  'preflight',
  'dispatched',
  'inspecting',
  'reviewing',
  'fixing',
  'verifying',
  'merging',
  'merged',
  'branched',
  'failed',
  'skipped',
  'needs-answers',
  'ungroomed',
  'parked'
];

// The stages of an item whose work has started and not ended: `cmdStage`'s pause gate lets `dispatched` through from these alone, because there it is a
// retry and not a start (#1121). A list of what is let through, so a stage added to RUN_STAGES later is refused under a pause until somebody decides.
const IN_FLIGHT_STAGES = new Set(['dispatched', 'inspecting', 'reviewing', 'fixing', 'verifying', 'merging']);

// The MergeMode vocabulary, verbatim from shared/types.ts's own MergeMode
// union and its MERGE_MODES const — duplicated for the exact same
// standalone reason RUN_STAGES just above already is (this file may not
// import from shared/, even though the two lists are one feature: `branch`
// mode is the entire reason RUN_STAGES needed a second success exit).
// `merge` is today's behaviour, byte for byte — merge each verified item
// into main and clean up its worktree and branch. `branch` commits, reviews
// and verifies exactly the same way, then removes the worktree and KEEPS
// the branch; main is never touched. `pr` (tracker projects only, spec P3) is
// `merge` aimed at a branch `init` mints for the run — `backlog/run-<local
// date>-<n>`, recorded as the run's `base` — with `--base` naming the PR's
// target instead, recorded as `prTarget`; the run ends by opening one PR from
// the one into the other. Everything downstream reads `base`, so to every
// merge-side command a `pr` run is a `merge` run on an unusual base (spec P4).
// `init --merge-mode` and the `merge-mode` command below both validate
// against this exact list, rather than a hand-written `=== 'merge' || ===
// 'branch'` chain, for the same "one copy of the vocabulary" reason
// RUN_STAGES is a list and not a scattered set of string literals — and
// test/guards/run-vocabulary-twin.test.ts pins it equal to shared/types.ts's
// copy by reading both sources, since an import is not available to do it.
const MERGE_MODES = ['merge', 'branch', 'pr'];

// The QuestionMode vocabulary, verbatim from shared/types.ts's own
// QuestionMode union and its QUESTION_MODES const — the same standalone
// duplication MERGE_MODES just above and RUN_STAGES before it already are,
// for the same reason (this file may not import from shared/). `park` is
// today's behaviour, byte for byte: an item whose preflight questions
// nobody answered gets an `attention --kind needs-answers` row, is staged
// `needs-answers`, and the run moves on. `decide` is permission for the run
// to answer those questions itself, write the answers into the item body
// and record what it assumed via the `assume` command below — permission,
// not obligation, which is why `attention --kind needs-answers` stays legal
// under it. `init --question-mode` validates against this exact list rather
// than a hand-written `=== 'decide' || === 'park'` chain, for the "one copy
// of the vocabulary" reason MERGE_MODES' own comment gives, and the same
// guard pins it.
const QUESTION_MODES = ['decide', 'park'];

// The fix-loop limit's range and default, by hand from shared/types.ts like the two lists above and pinned to it by the same suite. The limit is how many fix
// loops the driver gives one item, review findings and failing checks counted together, before it parks the item. The default is also what a run file with no
// `fixLoopLimit` means: every run begun before the field existed was promised two.
const FIX_LOOP_LIMIT_MIN = 1;
const FIX_LOOP_LIMIT_MAX = 6;
const FIX_LOOP_LIMIT_DEFAULT = 2;

// `--fix-loops`' text as the limit it names, or null when it names none. Matched as text and never handed to `Number()`, which reads `''` as 0, `' 3 '` and
// `3.0` as 3 and `0x2` as 2: the flag is one digit by contract, so another spelling is a hand call that did not mean what it typed.
function parseFixLoopLimit(text) {
  if (typeof text !== 'string' || !/^\d$/.test(text)) return null;
  const limit = Number.parseInt(text, 10);
  return limit >= FIX_LOOP_LIMIT_MIN && limit <= FIX_LOOP_LIMIT_MAX ? limit : null;
}

// Builds one full RunQueueItem from just an id and a title, with every
// other field at the shape's own documented default: `pending` is the
// stage every item starts in (shared/types.ts's own words), the three
// session/worktree/branch fields are null until dispatch actually happens,
// fixLoops starts at zero, stageAt records this first (and so far only)
// arrival, and verification/questions/note are each the shape's own "no
// verify yet / no questions / nothing to add" value. This is the ONLY place
// a queue item is constructed, so every queue item this tool ever writes
// has the exact same key set by construction — which is what Test case 1's
// key-set comparison against the contract fixture is actually checking.
//
// `points` is the third argument and the one gate reading that IS baked in, where the verdict is deliberately not (see `cmdInit`): it decides nothing in the
// run, and a retro asking what a 5 cost needs the score the item had when the work was done, not one somebody corrected afterwards.
function makeQueueItem(id, title, points, stamp) {
  return {
    id,
    title,
    points,
    stage: 'pending',
    sessionId: null,
    // bug-39. Null until `stage <id> dispatched --pid <p>` records the child
    // this run actually started. It sits beside `sessionId` because it
    // answers the same question about the same process from the other side:
    // `sessionId` is what the dashboard and the transcript call it, `pid` is
    // what this machine's kernel calls it, and only the second one can be
    // signalled.
    pid: null,
    worktree: null,
    branch: null,
    // Null until `worktree <id>` cuts a new tree for this item, and still null for one whose branch was only checked out again: see `recordCutCommit`.
    cutCommit: null,
    fixLoops: 0,
    stageAt: { pending: stamp },
    verification: [],
    questions: [],
    // Null until a dispatch actually chooses one. Before bug-3 there was
    // nothing to record: every session ran under the one hard-coded flag,
    // so the mode was a constant of the design rather than a property of a
    // run. Now that it can vary, a denial found in a transcript needs the
    // mode that produced it recorded next to it.
    permissionMode: null,
    note: null,
    // Empty until the `assume` command writes into it, which only ever
    // happens on a run whose questionMode is 'decide'. Present on every
    // queue item regardless of mode — the key set this function produces is
    // the run file's contract (see this function's own comment above), and
    // a field that appeared only on some items would make every reader
    // branch on its absence rather than on its emptiness.
    assumptions: []
  };
}

// --- the gate: deciding which items are executable -------------------------
// This is the mechanical twin of skills/backlog-execute/SKILL.md's own "The
// refusal gate" section — the prose there is the load-bearing rule ("refuse
// any item whose plan isn't real yet"), and everything below exists only to
// answer the same question without a human reading the file by hand: does
// this task's `## Plan` say anything real, does this bug's `## Fix` say
// anything beyond the `unknown` placeholder backlog-capture writes for every
// bug nobody has diagnosed yet. Kept in exact agreement with that prose on
// purpose — a queue that gates more strictly (or more loosely) than the
// skill that actually does the work would either block groomed items for no
// reason, or hand the orchestrator loop something backlog-execute would
// refuse the moment it got there.
//
// Deliberately reads item files with its own small, purpose-built
// frontmatter and section reader rather than importing skills/backlog/
// tools/backlog.mjs's parseFrontmatter — see this file's header comment for
// why the two tools stand alone rather than sharing a module. The reader
// below is intentionally narrower than backlog.mjs's own: it only ever needs
// an item's `title` and its raw body text (to find `## Plan`/`## Fix`/
// `## Done when`), plus the few keys the gate itself reads, never `tags` or any other key
// backlog.mjs's version round-trips for a full read-modify-write — this file
// never writes an item back, so there is nothing here to round-trip.

// Only bugs and tasks are ever orchestrable, exactly mirroring
// backlog-execute's own Hard limits ("Never touches ideas/, refactors/ or
// out-of-scope/"): an idea or a refactor has nothing to execute yet — that
// is what promoting one via backlog-groom is for — and out-of-scope is
// already closed. There is no third prefix here for the same reason
// backlog-execute has no third case in its own gate: an id from any other
// section is simply never a candidate, the same way that skill's own "Pick
// an item" step turns one away before its refusal gate ever runs.
const GATE_SECTIONS = { bugs: 'bug', tasks: 'task' };

// The placeholder backlog-capture writes for a bug nobody has diagnosed yet
// (`## Cause`/`## Fix` both start as this), and the value a task's own
// `## Plan` is treated as equivalent to "nothing here" when it's all that is
// present — matching the brief's own wording for the task rule ("non-empty
// content ... that is not just unknown/whitespace").
const PLACEHOLDER = 'unknown';

// What a bug's `## Fix` must not be (#494): `unknown` or any other deferral — `Not decided`, `TBD`, `To be determined`, `Needs design` … — under the shape
// rules the server's `UNKNOWN` (server/src/items/parse.util.ts) carries: emphasis stripped, the word alone or followed by punctuation and a tail, or ending its
// line with a paragraph below it, but never a sentence that merely opens with the word ("Not decided by the caller, so default to X" is a real fix). This was
// `fix.trim() === PLACEHOLDER`, an exact match stricter than even the server's shape leniency, so a groom that deferred in its own words (ixray #58's
// `Not decided — …`) was queued and parked when execute refused it. A HAND COPY rather than an import, because this tool imports nothing from the server or
// another skill (see the header); orchestrate.test.mjs reads parse.util.ts as text and fails if this `.source` is not in it, the guard tick-lib.mjs's twin has.
// Exported only for that guard and the gate's own cases.
export const UNKNOWN =
  /^[\s*_`#]*(?:unknown|not[ \t]+(?:yet[ \t]+)?(?:known|decided)|undecided|tbd|to[ \t]+be[ \t]+(?:decided|determined)|needs[ \t]+(?:design|grooming))[ \t*_`]*(?:$|\r?\n[\s\S]*$|[.,:;!?\-–—][\s\S]*$)/i;

// Every open item in one section (bugs or tasks), each as its id, its
// numeric id (for the oldest-first sort below — ids are minted as a
// monotonic max+1 per store, so the number IS creation order, unlike file
// mtime), and the absolute path it was found at. Same `^prefix-digits-`
// filename convention as skills/backlog/tools/backlog.mjs's own
// openEntries, re-derived here for the standalone reason given above.
// Returns [] rather than throwing when the section's open/ directory (or
// backlog/ itself) doesn't exist at all — a project with no backlog store
// yet, or a fresh clone that has never run `backlog.mjs init`, has no
// candidates to gate, not an error; `plan`/`init` both read that as "nothing
// here yet," never as a reason to fail the whole command.
function listOpenItems(backlogDir, section) {
  const dir = path.join(backlogDir, section, 'open');
  if (!fs.existsSync(dir)) return [];
  const prefix = GATE_SECTIONS[section];
  const idPattern = new RegExp(`^(${prefix}-(\\d+))-`);
  const items = [];
  for (const name of fs.readdirSync(dir)) {
    const m = idPattern.exec(name);
    if (m) items.push({ id: m[1], num: Number(m[2]), section, path: path.join(dir, name) });
  }
  return items;
}

// A narrow read: `title` and the `runner-fix:` marker off the frontmatter
// fence, plus the raw body
// text after it, via the same `key:` line-splitter parseFrontmatter uses
// (see this section's own header comment for why a full parse is not worth
// duplicating here). A file that doesn't even open the fence the way
// backlog.mjs always writes one is treated as titleless and bodyless rather
// than thrown on — this tool never refuses to gate the REST of a store over
// one file some other process wrote badly; that item just reads as
// ungroomed by construction (no recognizable `## Plan`/`## Fix` will ever be
// found in a body of `''`).
function readItemForGate(absPath) {
  return parseItemForGate(fs.readFileSync(absPath, 'utf8'));
}

// Twin: `POINTS` in shared/types.ts, a hand copy for the reason this file's header gives; `test/guards/item-reader-twin.test.ts` runs it.
const POINTS = [1, 2, 3, 5, 8, 13];

// A score as an item file spells it, or as the API sends it, and `null` for anything off the scale. Compared as text, so `05` and `5.0` are not scores.
// `null` rather than an absent key, because it goes straight into the run file, where every queue item has the same keys.
function pointsOrNull(raw) {
  return POINTS.find((p) => String(p) === String(raw)) ?? null;
}

// The same narrow read, applied to bytes that never came off the working
// tree at all: the gate below hands this a blob read out of `<base>` with
// `git show`, because the content a dispatched session will actually see is
// whatever the worktree gets from that ref, not the file sitting on disk
// here. Split out of readItemForGate rather than copied so the two can never
// drift into parsing the same item two different ways.
//
// `runnerFix` is the task-13 marker: *executing this item repairs machinery
// this run itself depends on*, so buildGatedQueue hoists it to the front of
// the queue rather than letting it sit behind the very items it unblocks.
// It is read HERE, in the one function both the working-copy and the
// `<base>` blob path funnel through, so an item's marker always comes off
// the same bytes its gate verdict did — a `runner-fix:` present only in the
// working copy must not reorder a run whose worktree will not contain it.
//
// Presence hoists; only `false` opts out. `runner-fix: true`,
// `runner-fix: yes` and a bare `runner-fix:` all hoist, deliberately: a key
// that hoisted on `true` alone would let `runner-fix: yes` silently not
// hoist, which is the exact failure this marker exists to remove — a queue
// in the wrong order with nobody told. The `false` compare is
// case-insensitive because `False` and `FALSE` are the same YAML boolean a
// human meant to write, and reading one of them as "hoist" would be the
// mistake in the direction that actually reorders a run.
//
// `planReview` is the backlog-tick marker — a plan written unattended that no
// person has approved yet — and is read here for the same two reasons, by the
// same presence rule: off the same bytes as the verdict, so `<base>` decides
// it and a line sitting only in the working copy gates nothing, and with only
// `false` opting out, because a `plan-review: yes` that silently did not gate
// would let an unreviewed plan run, the failure the marker exists to prevent.
//
// `\r\n` is `\n` before anything is split (#910): a file saved with Windows line endings is a valid item, and its first line read as `---\r` used to answer an
// empty body, so the gate refused a groomed plan. Twins: `readFrontmatter` in skills/backlog-tick/tools/tick-lib.mjs, and `parseFrontmatter` in both
// skills/backlog/tools/backlog.mjs and server/src/items/parse.util.ts. `test/guards/item-reader-twin.test.ts` runs them, and `itemFrontmatterHasKey` below,
// over one table — which is what the export is for — so a change to one is a change to all five.
//
// `points` rides along for the run file's snapshot and gates nothing. It is assigned on every `points:` line, so the last one wins and an unreadable last one
// means not scored — the answer the two `parseFrontmatter` readers give, held to them by a second table in that same guard.
export function parseItemForGate(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') return { title: '', body: '', runnerFix: false, planReview: false, points: null, frontmatter: {} };
  let i = 1;
  let title = '';
  let runnerFix = false;
  let planReview = false;
  let points = null;
  // The two keys `planDrift` anchors on (#322), read by this same narrow
  // splitter rather than a second parser: `groomed-at:` (written by
  // backlog.mjs) and `created:`, its fallback. Only `plan` uses them.
  // `started:` and `phase:` are here for a second reader, `progressBlock`,
  // which `buildGatedQueue` hands the WORKING COPY's pair and never
  // `<base>`'s. Absent when the file has none, like the other two.
  const frontmatter = {};
  for (; i < lines.length; i++) {
    if (lines[i] === '---') break;
    const sep = lines[i].indexOf(':');
    if (sep === -1) continue;
    const key = lines[i].slice(0, sep).trim();
    if (key === 'title') title = lines[i].slice(sep + 1).trim();
    else if (key === 'groomed-at' || key === 'created' || key === 'started' || key === 'phase') frontmatter[key] = lines[i].slice(sep + 1).trim();
    else if (key === 'points') points = pointsOrNull(lines[i].slice(sep + 1).trim());
    else if (key === 'runner-fix')
      runnerFix =
        lines[i]
          .slice(sep + 1)
          .trim()
          .toLowerCase() !== 'false';
    else if (key === 'plan-review')
      planReview =
        lines[i]
          .slice(sep + 1)
          .trim()
          .toLowerCase() !== 'false';
  }
  if (i === lines.length) return { title, body: '', runnerFix, planReview, points, frontmatter };
  return { title, body: lines.slice(i + 1).join('\n'), runnerFix, planReview, points, frontmatter };
}

// The task half of the gate: `## Plan` must exist and hold something beyond
// whitespace or the `unknown` placeholder. Each reason is its own string
// (rather than one combined message) so a caller — `plan`'s own human-
// readable printer, or a future UI — can list them as separate bullets.
// `questionSection` carries the section text forward for detectQuestions
// below, so that function never has to re-derive "which section did this
// item's own gate actually look at."
export function gateTask(body) {
  const plan = extractSection(body, 'Plan');
  if (plan === undefined) {
    return { reasons: ['## Plan heading is missing — nothing for backlog-execute to work'], questionSection: undefined };
  }
  const trimmed = plan.trim();
  if (trimmed === '') {
    return { reasons: ['## Plan has no content under it — it is still empty'], questionSection: plan };
  }
  if (trimmed === PLACEHOLDER) {
    return { reasons: [`## Plan is still the "${PLACEHOLDER}" placeholder`], questionSection: plan };
  }
  return { reasons: [], questionSection: plan };
}

// The bug half: `## Fix` must not be the `unknown` placeholder or another
// deferral — `UNKNOWN` above. Mirrors backlog-execute's own wording ("Refuse
// if its content is still `unknown` or another deferral") — that skill does
// not separately call out a missing `## Fix` heading, because
// backlog-capture's bug template always writes one; a heading that is missing
// anyway is refused here too, rather than silently read as "ready," since
// there is equally nothing there for backlog-execute to work. Cause is not
// gated here, and never was.
export function gateBug(body) {
  const fix = extractSection(body, 'Fix');
  if (fix === undefined) {
    return { reasons: ['## Fix heading is missing'], questionSection: undefined };
  }
  // `UNKNOWN` does not match blank text, so an empty section needs its own refusal, as in `gateTask` above and in both `deriveGroomed` twins.
  if (fix.trim() === '') {
    return { reasons: ['## Fix has no content under it — it is still empty'], questionSection: fix };
  }
  if (UNKNOWN.test(fix)) {
    return { reasons: [`## Fix is still a placeholder ("${PLACEHOLDER}", "Not decided", "TBD", …) — nobody has decided it yet`], questionSection: fix };
  }
  return { reasons: [], questionSection: fix };
}

// Pulls each command line out of a fenced code block under `## Done when` —
// the same convention this repo's own archived items already use in their
// `## Outcome`'s "Verification" block (a fenced block, one shell invocation
// per line, sometimes prefixed with a `$ ` prompt marker, which is stripped
// here). Deliberately narrower than "any backtick span in the section": a
// task's `## Done when` prose routinely names a command or a file in
// backticks without meaning "run this to prove I'm done" (e.g. "matches the
// plan command's own output"), and treating every such mention as a command
// to verify would flag ordinary prose as a question. A fenced block is the
// one shape in this section that unambiguously means "here is something to
// run."
function extractDoneWhenCommands(doneWhenText) {
  const commands = [];
  let inFence = false;
  for (const line of doneWhenText.split('\n')) {
    const t = line.trim();
    if (t.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (!inFence || t === '') continue;
    commands.push(t.startsWith('$ ') ? t.slice(2).trim() : t);
  }
  return commands;
}

// Resolves each `## Done when` command against the same two places Task 5's
// own `verify` will (per the plan doc): `<project>/backlog/verify.json`'s
// `commands` array, or a `pnpm`/`npm`/`yarn run <script>` naming a real
// `package.json` script. Neither file existing, or either failing to parse,
// is read as "nothing known" rather than an error — a project with no
// verify.json and no package.json at all is a normal thing for this gate to
// see (this tool's own fixtures/store/ is exactly that), and at the gate the
// whole point of this check is a soft warning, never a reason to fail the
// command. bug-253 gave it a second caller that is NOT soft: `cmdVerify`
// re-runs it against a tracker item's live-fetched snapshot and refuses with
// exit 11 on anything it returns — see the comment there.
function findUnresolvedCommands(doneWhenText, projectRoot) {
  const commands = extractDoneWhenCommands(doneWhenText);
  if (commands.length === 0) return [];

  let verifyCommands = [];
  try {
    const verifyJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'backlog', 'verify.json'), 'utf8'));
    if (Array.isArray(verifyJson.commands)) verifyCommands = verifyJson.commands;
  } catch {
    // no backlog/verify.json here, or it doesn't parse — package.json
    // scripts (below) is the only other place a command can be "known"
  }

  let scripts = {};
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    if (pkg.scripts && typeof pkg.scripts === 'object') scripts = pkg.scripts;
  } catch {
    // no package.json here, or it doesn't parse
  }

  return commands.filter((cmd) => {
    if (verifyCommands.includes(cmd)) return false;
    const m = /^(?:pnpm|npm|yarn)\s+(?:run\s+)?([\w:-]+)$/.exec(cmd);
    // Own names only: `scripts` inherits `constructor`, `toString` and the rest from Object.prototype, and a plain lookup would approve a script nobody declared.
    return !(m && Object.hasOwn(scripts, m[1]));
  });
}

// Layers the "needs-answers" overlay on top of an otherwise-ready item: a
// plan or fix that passed the primary gate can still be hiding an open
// question, and surfacing that is softer than refusing outright — the item
// is still listed (see the brief's own case 5: "still listed, not
// dropped"), just flagged rather than handed straight to a dispatch. Three
// independent triggers, all additive into one `questions` array:
//   1. `TBD` anywhere in the body at all — not just Plan/Fix — because a TBD
//      left in, say, `## Test cases` is just as much an open question as
//      one left in the plan itself.
//   2. A line ending in `?` inside the section the primary gate just read
//      (`## Plan` for a task, `## Fix` for a bug) — that line already reads
//      as a question, so it is used verbatim rather than paraphrased.
//   3. A `## Done when` command this project can't actually resolve (see
//      findUnresolvedCommands above) — phrased as a question because that
//      is literally what it is ("is this command real?"), and it is a
//      WARNING only: it can only ever add a question, never a reason, so it
//      can never by itself turn a ready item into an ungroomed one.
function detectQuestions(body, questionSection, projectRoot) {
  const questions = [];
  if (body.includes('TBD')) {
    questions.push('There is a TBD in this item — what still needs deciding before it can run?');
  }
  if (questionSection) {
    for (const line of questionSection.split('\n')) {
      const t = line.trim();
      if (t.endsWith('?')) questions.push(t);
    }
  }
  const doneWhen = extractSection(body, 'Done when');
  if (doneWhen !== undefined) {
    for (const cmd of findUnresolvedCommands(doneWhen, projectRoot)) {
      questions.push(`## Done when references \`${cmd}\` — is that command actually runnable (not found in verify.json or package.json)?`);
    }
  }
  return questions;
}

// One item's full gate result: `reasons` is non-empty only for `ungroomed`,
// `questions` only for `needs-answers` — the two never overlap, because an
// item whose primary gate already failed has nothing further worth asking:
// its plan or fix isn't real yet, so whether it ALSO contains a TBD is not
// the more useful thing to tell whoever is looking at this queue.
function gateItem(section, body, projectRoot) {
  const { reasons, questionSection } = section === 'tasks' ? gateTask(body) : gateBug(body);
  if (reasons.length > 0) {
    return { gate: 'ungroomed', reasons, questions: [] };
  }
  const questions = detectQuestions(body, questionSection, projectRoot);
  if (questions.length > 0) {
    return { gate: 'needs-answers', reasons: [], questions };
  }
  return { gate: 'ready', reasons: [], questions: [] };
}

// Comma-separated --ids, trimmed — the one flag `plan` and `init` both
// accept and parse identically, so a caller who validated a list against
// one command can hand the exact same string to the other. `undefined` (the
// flag was never given at all) is preserved as `undefined`, not folded into
// `[]`: buildGatedQueue (below) reads the two very differently — no
// restriction at all, vs. an explicit, if empty, selection — and collapsing
// them here would make `--ids ''` silently mean "give me everything"
// instead of "give me nothing," the opposite of what a caller building this
// flag from a possibly-empty list would expect.
//
// A repeated id is dropped, first-seen order kept — what the server's orchestrate-args.service.ts does with its own list. Queued twice, the second row could
// never leave `pending`, because every later command finds an item by its first match, and it would take a `--max` slot too.
function parseIdsArg(idsArg) {
  if (idsArg === undefined) return undefined;
  const ids = idsArg
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return [...new Set(ids)];
}

// For `init` and `plan` alike. A trailing `--ids`, `--max` or `--base` leaves its value `undefined`, which every reader below takes for "flag not given": the
// whole queue, uncapped, at `main`. Refused for the same reason as an argument neither command knows: a limit dropped without a word starts more than was
// asked for, unattended. An explicit empty value (`--ids ''`) is not this case and keeps its own meaning.
function refuseBareNarrowingFlag(argv, usage) {
  const last = argv.at(-1);
  if (['--ids', '--max', '--base'].includes(last)) throw new OrchestrateError(`${last} needs a value\n${usage}`, 1);
}

// The ref the gate reads, the item worktree is cut from, and the finished
// item is merged into — a run's base. `main` for a run that asked for nothing
// else, which is every run started before task-44.
//
// **This value IS recorded in run.json, as `OrchestratorRun.base`** (task-44).
// The comment that stood here until then said the opposite — "deliberately NOT
// recorded … a value the loop can just pass on each `plan` call" — and that was
// right for as long as the base was a queue gate and nothing else: a gate is
// re-derivable from the flag on every call, so storing it bought nothing but a
// schema change. It stopped being right the moment the base became the ref the
// merge targets. Which branch a run wrote to is not re-derivable from anything
// afterwards — the merge commits are on the base, not in any file this tool
// keeps — so a run that did not record it could not tell anyone where its work
// landed, and `--resume` would have to take the base on trust from whoever
// resumed it rather than from the run's own file. See shared/types.ts's
// `OrchestratorRun.base` for the reader-side half of the same argument.
//
// Still a constant rather than a per-call default: `buildGatedQueue` keeps it
// for a direct hand call, but every command belonging to a RUN reads the
// recorded value out of run.json instead of re-deriving this one.
const BASE_REF_DEFAULT = 'main';

// Generous, because the failure mode of the default 1MB is a truncated blob
// silently gating as ungroomed rather than a loud error. An item file this
// size would be pathological; the ceiling exists so that if one ever is, the
// gate still reads all of it.
const GIT_BLOB_MAX_BUFFER = 16 * 1024 * 1024;

// The revision to hand git for a base that is a branch: the full ref. For a short name git reads `refs/tags/` before `refs/heads/`, so beside a tag of the same
// name `<base>` means the tag: the gate judged that tree, and `worktree add -b` refused the name as ambiguous (#1027). Messages and the run file keep the short
// name.
function branchRef(branch) {
  return `refs/heads/${branch}`;
}

// The same for a base nobody has proved to be a branch: `plan` takes any ref, so a name no branch has is passed on as typed. A branch HEAD is on without a commit
// yet counts as a branch, so a tag of its name cannot stand in for it.
function baseRevision(projectRoot, base) {
  return branchExists(projectRoot, base) || isUnbornHead(projectRoot, base) ? branchRef(base) : base;
}

// Returns a `(repo-relative path) => string | null` reader for `<base>`, or
// null when this projectRoot has no usable git view to read from at all — in
// which case buildGatedQueue falls back to the working copy exactly as it
// always did (`plan` stays usable against a bare store; this tool's own
// fixtures/store/ is precisely that, and so is a fresh `git init` with no
// commits yet, where `main` resolves to nothing). The fallback is not a hole
// in the fix: SKILL.md §4's post-checkout probe runs unconditionally and
// catches every case this layer cannot see.
//
// `--show-toplevel` is compared against projectRoot rather than trusting
// `--is-inside-work-tree`: a --project path that merely SITS INSIDE some
// other repository (a scratch directory under one, say) would answer "yes,
// a work tree" and then have every repo-relative path computed against the
// wrong root — silently gating each item against a blob that has nothing to
// do with it. Only a directory that is itself the top of a work tree is
// accepted; anything else takes the fallback.
//
// Every git call here is a read: `rev-parse` and `show` never touch the
// index or the working tree, which is what keeps `plan`'s "writes nothing"
// guarantee true now that it covers git state too.
function blobReaderAt(projectRoot, base) {
  const top = runBounded('git', ['-C', projectRoot, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (top.status !== 0) return null;
  let toplevel;
  let root;
  try {
    toplevel = fs.realpathSync(top.stdout.trim());
    root = fs.realpathSync(projectRoot);
  } catch {
    return null;
  }
  if (toplevel !== root) return null;
  const revision = baseRevision(projectRoot, base);
  const resolved = runBounded('git', ['-C', projectRoot, 'rev-parse', '--verify', '--quiet', `${revision}^{commit}`], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (resolved.status !== 0) return null;
  return (relPath) => {
    const shown = runBounded('git', ['-C', projectRoot, 'show', `${revision}:${relPath}`], { encoding: 'utf8', maxBuffer: GIT_BLOB_MAX_BUFFER, timeout: spawnTimeoutMs() });
    return shown.status === 0 ? shown.stdout : null;
  };
}

// The queue builder itself: reads every open bug and task under
// `<projectRoot>/backlog`, gates each one, and returns them in the exact
// order the brief specifies (bugs oldest-first, then tasks oldest-first).
// This one function is the queue's only builder: `plan` (below) calls it to
// preview a run and writes nothing at all; `cmdInit` calls this SAME
// function to decide what actually goes into a new run's queue — the brief's
// own words are "the UI's queue preview and init's builder are the same
// code path." Never throws for "no backlog store" (see listOpenItems) —
// only for an --ids entry that names nothing this store has, which is a
// usage error regardless of which caller asked.
function buildGatedQueue(projectRoot, { ids, maxItems = null, base = BASE_REF_DEFAULT, drift = false } = {}) {
  // #322: the project's stale-plan marks, read once per queue and only ever
  // READ here — `readStalePlans` creates nothing, and `orchHome()` is a pure
  // environment read, so `plan` stays side-effect free. Applied by
  // `applyStaleMarks` below to BOTH sources, after the per-item gate and
  // before the hoist and the cap, so a marked item never takes a `--max` slot.
  const marks = readStalePlans(projectDir(orchHome(), projectRoot));

  // task-47. Read per call, never recorded in run.json and never passed down
  // from a caller: a project's source is a COMMITTED marker, so re-deriving it
  // is one `existsSync` and cannot go stale, while a copy on the run would
  // have to be kept true across a `connect` that happened mid-run.
  if (projectSource(projectRoot) === 'github') {
    return orderGatedQueue(applyStaleMarks(trackerCandidates(projectRoot, { ids, drift, base }), marks), maxItems);
  }

  const backlogDir = path.join(projectRoot, 'backlog');
  const bugs = listOpenItems(backlogDir, 'bugs').sort((a, b) => a.num - b.num);
  const tasks = listOpenItems(backlogDir, 'tasks').sort((a, b) => a.num - b.num);
  const byId = new Map([...bugs, ...tasks].map((item) => [item.id, item]));

  let ordered;
  if (ids !== undefined) {
    ordered = ids.map((id) => {
      const found = byId.get(id);
      if (!found) throw new OrchestrateError(`unknown item id: ${id}`, 1);
      return found;
    });
  } else {
    ordered = [...bugs, ...tasks];
  }

  // `readyCount` is read BEFORE it is possibly incremented for the item
  // currently being examined, so an item only ever counts as "beyond max"
  // once `maxItems` ready items have ALREADY been placed ahead of it — the
  // maxItems-th ready item itself lands exactly on the cap, not past it.
  // Once that line is crossed, every later item is beyond it too, whatever
  // its OWN gate says: a run capped at 2 items is not going to dispatch a
  // 3rd or 4th ready item, and it is equally not going to spend a preflight
  // cycle discovering that the item after the cap happens to be ungroomed
  // either — the cap bounds how much of the queue this run will ever look
  // at, not just how many items it will end up dispatching.
  // One gate verdict for one candidate, read from the bytes the worktree
  // this run would create is actually going to hold — see blobReaderAt above
  // for why that is the ref and not the file on disk. Three outcomes:
  //
  //   - no git view at all (readBlob === null) → the working copy, exactly
  //     as this function always did, and no extra reason;
  //   - the item is absent from <base> → refused before its content is ever
  //     looked at, because there is no content to look at: the session
  //     dispatched into that worktree would find nothing there. The reason
  //     names the path rather than just the condition, since "not committed"
  //     alone leaves the reader guessing which of their items it means;
  //   - present → gated through the UNCHANGED gateItem, on those bytes. That
  //     also closes the sibling case: an item committed while ungroomed and
  //     groomed only in the working copy used to read `ready` and dispatch
  //     into a worktree holding the ungroomed version, where backlog-execute
  //     refuses it and the whole item is spent for nothing.
  //
  // The verdict stays `ungroomed` rather than a new stage value: a new one
  // would mean a new member in RUN_STAGES here, in shared/types.ts's
  // RunStage, in the server's view of it, in the run drawer and in docs/,
  // for a state whose handling is byte-identical to the one that already
  // exists (record it with a note, move to the next item). "Groomed but
  // uncommitted" genuinely is not ungroomed — the distinction lives in the
  // reason string, which is the thing the drawer actually shows.
  //
  // The title for a missing blob comes off the working copy, the only copy
  // that exists; for a present one it comes off the blob, so that everything
  // this function reports about an item describes the same bytes.
  const readBlob = blobReaderAt(projectRoot, base);
  const now = Date.now();
  // #322: what the gate adds to a verdict it read the content of — the plan's
  // hash, for `applyStaleMarks`, and, only when `plan` asked, its drift. Both
  // off the SAME bytes the verdict came from, so a mark is matched against the
  // plan the worktree would hold, not a working-copy edit nobody committed.
  // A store with no git view gets no drift at all rather than an `unknown`
  // one: there is no history to measure, and that fallback says nothing
  // about commits by design (its own case pins it).
  const planFacts = (entry, body, frontmatter) => ({
    planHash: planHash(planSection(body, entry.section) ?? ''),
    ...(drift && readBlob !== null ? { drift: planDrift({ projectRoot, body, frontmatter, section: entry.section, base: baseRevision(projectRoot, base) }) } : {})
  });
  const gateEntry = (entry) => {
    if (readBlob === null) {
      const { title, body, runnerFix, planReview, points, frontmatter } = readItemForGate(entry.path);
      return {
        title,
        points,
        hoisted: runnerFix,
        ...inProgressGate(
          progressBlock(frontmatter, now),
          executeHeldGate(executeHeld(projectRoot, entry.id), planReviewGate(planReview, gateItem(entry.section, body, projectRoot)))
        ),
        ...planFacts(entry, body, frontmatter)
      };
    }
    const relPath = path.relative(projectRoot, entry.path).split(path.sep).join('/');
    const committed = readBlob(relPath);
    if (committed === null) {
      return {
        title: readItemForGate(entry.path).title,
        // Not the working copy's score, for the reason `hoisted` below gives.
        points: null,
        // Deliberately NOT the working copy's marker, even though the title
        // right above it is: an item the run cannot see the content of is
        // not an item whose frontmatter gets to reorder the queue. The title
        // is a label on a row that will be printed either way; the marker
        // moves other items.
        hoisted: false,
        gate: 'ungroomed',
        reasons: [`not committed on ${base} — the worktree this run creates from ${base} would not contain ${relPath}`],
        questions: [],
        ...(drift ? { drift: { status: 'unknown', anchor: null, anchorSource: null, commits: 0, paths: [], reason: `not committed on ${base}` } } : {})
      };
    }
    const { title, body, runnerFix, planReview, points, frontmatter } = parseItemForGate(committed);
    // The one fact about a committed item that comes off the working copy: a
    // stamp says what is happening now and is normally never committed, so
    // `<base>` cannot show it. Only the two keys — the verdict, the score and
    // the hoist stay `<base>`'s, which is what the run's worktree will hold.
    const { started, phase } = readItemForGate(entry.path).frontmatter;
    return {
      title,
      points,
      hoisted: runnerFix,
      ...inProgressGate(
        progressBlock({ started, phase }, now),
        executeHeldGate(executeHeld(projectRoot, entry.id), planReviewGate(planReview, gateItem(entry.section, body, projectRoot)))
      ),
      ...planFacts(entry, body, frontmatter)
    };
  };

  // Gate everything first, THEN reorder, THEN count the cap. The marker is
  // one of the things gateEntry reads off the item, so it cannot be known
  // before this walk; and `--max` has to be counted over the hoisted order
  // rather than the natural one, which is most of the point — a runner fix
  // that was going to fall outside the cap now lands inside it.
  const gated = ordered.map((entry) => ({ id: entry.id, ...gateEntry(entry) }));

  // The hoist partition and the cap are `orderGatedQueue`'s, shared with the
  // tracker path below — see that function for the rules, which are the
  // queue's rather than either source's.
  return orderGatedQueue(applyStaleMarks(gated, marks), maxItems);
}

// #322: a stale-plan mark whose hash still matches the plan turns the verdict
// `ungroomed`, its reason first. Only a verdict that would otherwise let the
// item through (`ready`, or `needs-answers` — answering the questions would
// still dispatch a plan its last session reported broken); an item already
// `ungroomed` has nothing to gain from a second reason. Drift is never a
// verdict input — only the mark is, because a mark is a session's finding and
// a drift count is only a hint. Strips `planHash`, which never leaves this
// file's queue builder.
function applyStaleMarks(gated, marks) {
  return gated.map(({ planHash: hash, ...entry }) => {
    if (hash === undefined || entry.gate === 'ungroomed') return entry;
    const reason = staleMarkReason(marks, entry.id, hash);
    return reason === null ? entry : { ...entry, gate: 'ungroomed', reasons: [reason, ...entry.reasons], questions: [] };
  });
}

// The hoist partition and the `--max` count, over an already-gated list —
// shared by the files walk above and the tracker read below (task-47).
//
// It is one function rather than two identical tails because these are the
// queue's ORDERING rules, and they are the same rules whatever the items came
// out of: a run capped at two items works two items, and a runner fix goes
// first, on GitHub exactly as on disk. The two sources differ in where an
// item's text and marker are READ from, and that is all they differ in — which
// is the whole shape of this phase.
//
// A stable partition, not a sort: every item keeps its relative position
// inside its own half, so the hoisted items stay bugs-before-tasks and
// oldest-first among themselves (or, under `--ids`, in the order the caller
// gave) and everything else keeps the order it already had. The partition
// OUTRANKS the bugs-then-tasks rule rather than sorting inside it — a marked
// task hoists ahead of an unmarked bug, because "repairs the thing about to
// execute the rest of this queue" is a property of the item, not of its
// section.
//
// This applies to `--ids` too, narrowing SKILL.md §1's old "in the order
// given" promise on purpose: OrchestrateSheet sends `ids` for any strict
// subset of its checkbox list, so that list is a *selection*, not an ordering
// — nobody chose the order it arrives in, and exempting `--ids` would defeat
// the hoist on the one surface CLAUDE.md tells you to start runs from.
//
// An order a person did arrange on that sheet is hoisted over too: executing a marked item repairs machinery the rest of the run depends on, whoever arranged
// the queue.
//
// The gate itself is untouched: membership and verdicts are decided before
// this function is reached, and this only reorders. An ungroomed marked item
// therefore hoists too and appears first in the preview labelled `ungroomed` —
// "the thing that would fix your runner is not groomed" is information, and
// the top of the list is where it will be read.
function orderGatedQueue(gated, maxItems) {
  const hoistedOrder = [...gated.filter((item) => item.hoisted), ...gated.filter((item) => !item.hoisted)];

  // `readyCount` is read BEFORE it is possibly incremented for the item
  // currently being examined — see the long comment above `gateEntry`.
  let readyCount = 0;
  return hoistedOrder.map(({ id, title, points, gate, reasons, questions, hoisted, drift, bodyHash }) => {
    const beyondMax = maxItems !== null && readyCount >= maxItems;
    if (gate === 'ready') readyCount++;
    // `drift` and a tracker item's `bodyHash` (#887) only when `plan` asked for
    // them (#322), so `init`'s queue — and the run file it seeds — carries
    // exactly the keys it always did.
    const extras = { ...(drift === undefined ? {} : { drift }), ...(bodyHash === undefined ? {} : { bodyHash }) };
    return { id, title, points, gate, reasons, questions, beyondMax, hoisted, ...extras };
  });
}

// --- bug-41: how old the cache a tracker queue was built from is ------------
//
// `GET /api/items` is served from the poller's in-memory cache for a tracker
// project, and that is deliberate: the hourly rate limit makes a per-request
// fetch to GitHub impossible, and `polledAt` is what keeps the age honest.
// Everything in this block exists to say that age out loud, because an issue
// GitHub accepted after the last tick is absent from the queue for up to one
// interval and nothing used to report it.
//
// `TRACKER_POLL_MS` mirrors `TRACKER_POLL_MS` in
// `server/src/tracker/poller.service.ts`, restated rather than imported for
// the reason this file's header gives: a plugin skill's `tools/` is installed
// as a standalone copy and may not import the server. A drift makes the retry
// wait the wrong amount and nothing else — it is a comfort margin, never a
// correctness boundary, which is why the copy is acceptable here where
// `RUN_STALE_MS`'s copy already set the precedent.
const TRACKER_POLL_MS = 15_000;

/** One poll interval plus the slack a tick's own work takes. A wait of this
 *  length starting at a fresh `polledAt` lands after the NEXT tick. */
export const TRACKER_POLL_WINDOW_MS = TRACKER_POLL_MS + 2_000;

/**
 * How long to wait before re-reading the index after a miss: until the next
 * tick is due, and never longer than one whole window.
 *
 * Timing it off `polledAt` rather than sleeping a flat interval is what keeps
 * the wait proportional — a cache polled 14 seconds ago is one second from
 * answering — and an OVERDUE stamp deliberately waits not at all: a poller
 * that is disarmed (no token, nothing connected) will not answer a longer
 * wait either, so the second read happens at once and the refusal arrives
 * with the age that explains it. `null` (never polled, or the API could not
 * say) waits the whole window, since there is nothing to time from.
 */
export function trackerRetryDelayMs(polledAtMs, nowMs = Date.now()) {
  if (polledAtMs === null) return TRACKER_POLL_WINDOW_MS;
  return Math.min(TRACKER_POLL_WINDOW_MS, Math.max(0, polledAtMs + TRACKER_POLL_WINDOW_MS - nowMs));
}

/** The age as a person reads it — the board's own `polled 12 s ago` wording,
 *  copied so the CLI and the card say the same thing about the same number.
 *  Never negative: a server clock a little ahead of this process is skew, not
 *  a poll in the future. */
export function trackerPollAgeText(polledAtMs, nowMs = Date.now()) {
  if (polledAtMs === null) return 'never polled';
  return `polled ${Math.max(0, Math.round((nowMs - polledAtMs) / 1000))} s ago`;
}

/**
 * When the poller last successfully read THIS project's repo, in ms, or `null`
 * when the API cannot say (no poll yet, no such row, the API down or
 * refusing). Read off `GET /api/trackers` — the same posture `trackerLogin`
 * takes toward the same route: the server already knows, and the token never
 * leaves it. Matched by the registry path with a RAW string compare, the rule
 * every membership check in this app follows.
 *
 * Never throws. Every caller is composing a message or a wait, and neither is
 * worth failing a command over.
 */
function trackerPolledAt(projectRoot) {
  try {
    const res = apiCall('GET', '/api/trackers');
    if (!res.ok || res.data === null || !Array.isArray(res.data.projects)) return null;
    const row = res.data.projects.find((p) => p && p.path === projectRoot);
    if (!row || typeof row.polledAt !== 'string') return null;
    const at = Date.parse(row.polledAt);
    return Number.isNaN(at) ? null : at;
  } catch {
    return null;
  }
}

/** This project's open bugs and tasks, as one read of the index. Pulled out of
 *  `trackerCandidates` by bug-41 because the miss path reads it twice, and two
 *  spellings of one filter is how the two reads would come to disagree. */
function trackerIndexItems(projectRoot) {
  const index = apiCall('GET', '/api/items');
  if (!index.ok) throw new OrchestrateError(apiErrorText(index, 'GET /api/items was refused'), EXIT_API_REFUSED);
  const all = index.data !== null && Array.isArray(index.data.items) ? index.data.items : [];
  return all.filter((item) => item.projectPath === projectRoot && item.status === 'open' && (item.section === 'bugs' || item.section === 'tasks'));
}

/** The index keyed by the id a run uses — the bare issue number. */
function trackerById(mine) {
  return new Map(mine.map((item) => [String(item.id).replace(/^#/, ''), item]));
}

// A tracker project's candidates, gated (task-47) — the queue builder's other
// half, and deliberately the ONLY thing about the queue that differs.
//
// Four differences from the files walk above, and each one is the absence of
// something rather than a new rule:
//
//   * The candidates come from `GET /api/items` rather than from a directory
//     walk. Filtered to THIS project by the registry path, raw string compare
//     — the same not-realpath rule every membership check in this app follows.
//   * **There is no `<base>` read and no "not committed on `<base>`" reason.**
//     An issue is not in git; there is no blob for the worktree to be missing,
//     so the skip that exists for one cannot fire. This is also why the tracker
//     path takes no `base` parameter at all.
//   * Each candidate's body comes from `GET /api/items/body`, and goes through
//     the UNCHANGED `gateItem`. A bug still needs Cause and Fix, a task still
//     needs a Plan; the gate never learns where the bytes came from.
//   * `hoisted` reads `item.runnerFix`, the label, where the files walk reads
//     a frontmatter key.
//
// And four additions the files walk has no counterpart for: `item.inReview`, the
// `in-review` label, gates the item through `inReviewGate` (execute `pr` mode),
// `item.hold`, a stop a person has not cleared, gates it through `holdGate`,
// `item.commentsUnread`, claims the server cannot tell yet, through
// `commentsUnreadGate`, and `item.unvetted`, an outsider-filed issue no trusted groom has pinned, gates it
// through `unvettedGate` (#341).
//
// Ordering is bugs then tasks, oldest ISSUE NUMBER first — the same rule the
// files walk applies to its own `<prefix>-<n>` numbers, and for the same
// reason: the oldest open thing has been waiting longest.
function trackerCandidates(projectRoot, { ids, drift = false, base = BASE_REF_DEFAULT }) {
  let mine = trackerIndexItems(projectRoot);
  // A server that has not read the repo's comments since it started knows no holds and no claims, so every gate below would pass an item a run stopped for a
  // person. That is the state for a few seconds after a restart, so it buys one re-read at the next poll, exactly as a missing `--ids` entry does below. When
  // every item is still unread after that, the queue is refused at once: a list with each item gated would say nothing more. When only some are, the comments
  // were read and those issues wait for the permission of whoever claimed them; that can last, so they are gated one by one (`commentsUnreadGate`) and the
  // rest of the queue goes on.
  if (mine.some((item) => item.commentsUnread === true)) {
    sleepSync(trackerRetryDelayMs(trackerPolledAt(projectRoot)));
    mine = trackerIndexItems(projectRoot);
    if (mine.length > 0 && mine.every((item) => item.commentsUnread === true)) {
      throw new OrchestrateError(
        `the tracker cache (${trackerPollAgeText(trackerPolledAt(projectRoot))}) has not read this repo's issue comments since the server started, or not ` +
          'learned who may write the claims in them, on two reads a poll apart, so items on hold or already claimed cannot be told from free ones. ' +
          'No queue was built; re-run once the board shows the repo synced.',
        1
      );
    }
  }
  // The bare issue number is the id INSIDE a run, and `#31` is the id
  // everywhere else. `#` opens a comment in every shell SKILL.md's fenced
  // blocks use, and this id is substituted into dozens of them — so the `#`
  // comes off once, here, at the one place a run's queue is built.
  // `shared/agent.ts`'s `queueItemIs` is the reader-side half of the same
  // decision.
  let byId = trackerById(mine);

  const ordered = [];
  if (ids !== undefined) {
    /* A tracker run names items by bare number and nothing else. `#31`, a
       URN and a files id are each refused rather than normalised, and the
       refusal names the shape: a caller typing `#31` at a terminal has the
       board's spelling in mind and needs to be told the run's, and a caller
       passing `task-3` is carrying a habit across from a files project.
       Normalising them silently would leave `--ids '#31'` working here and
       failing in every later `stage`/`verify` call that takes the same
       string.

       Every id's SHAPE is checked before any of them is looked up — bug-41
       moved this loop out ahead of the lookups — because a miss below now
       costs a sleep, and a malformed list has nothing to wait for. */
    for (const id of ids) {
      if (!/^\d+$/.test(id)) {
        throw new OrchestrateError(`tracker items are named by issue number inside a run — got ${id}`, 1);
      }
    }

    // bug-41, part 1. A named id the cache has not seen yet is the ordinary
    // case for an issue filed at GitHub seconds ago — `gh issue create`, or
    // the web UI — and for at most one poll interval it is indistinguishable
    // from an id that names nothing. So a miss buys ONE re-read, timed to land
    // after the next tick is due, and only a second miss is a refusal: two
    // reads a poll apart is genuine evidence, one read is not.
    //
    // One retry, never a loop, and never a fresh `GET` to GitHub — the
    // groomer rejected giving this READ path `issueNow`'s per-id fallback as
    // disproportionate (a new route and a new way for a preview to spend rate
    // limit, to save at most fifteen seconds). The sleep is `sleepSync`,
    // `watch`'s own `Atomics.wait`, because this file holds no asynchronous
    // work and must stay on `process.exitCode = main(...)`.
    if (ids.some((id) => !byId.has(id))) {
      sleepSync(trackerRetryDelayMs(trackerPolledAt(projectRoot)));
      mine = trackerIndexItems(projectRoot);
      byId = trackerById(mine);
    }

    for (const id of ids) {
      const found = byId.get(id);
      // bug-41, part 2. The old refusal was `unknown item id: <n>` and nothing
      // else, which reads as "that issue does not exist" for the one case that
      // brings a user here — an issue that plainly does exist and is one tick
      // from being visible. The age is what makes the sentence actionable:
      // it says which cache answered and how stale that answer was.
      if (!found) {
        throw new OrchestrateError(
          `unknown item id: ${id} — the tracker cache (${trackerPollAgeText(trackerPolledAt(projectRoot))}) holds no open bug or task numbered ${id} in this project, on two reads a poll apart. An issue filed in the last few seconds is not in it yet; check the number, or re-run once the cache has polled again.`,
          1
        );
      }
      ordered.push(found);
    }
  } else {
    // bug-41, part 2, and the half that matters: the whole-queue case has no
    // refusal to improve. An issue the cache has not polled yet is simply
    // absent from the queue, silently, and a run drains what it believes is
    // the backlog with the newest item missing. The age is the only thing that
    // can be said without a second request, so it is said every time — at
    // `plan` and at `init` alike, on stderr so `--json` stdout is untouched.
    console.error(`queue built from the tracker cache (${trackerPollAgeText(trackerPolledAt(projectRoot))}) — an issue filed since that poll is not in it yet`);
    const num = (item) => Number(String(item.id).replace(/^#/, ''));
    const bugs = mine.filter((item) => item.section === 'bugs').sort((a, b) => num(a) - num(b));
    const tasks = mine.filter((item) => item.section === 'tasks').sort((a, b) => num(a) - num(b));
    ordered.push(...bugs, ...tasks);
  }

  const now = Date.now();
  return ordered.map((item) => {
    const id = String(item.id).replace(/^#/, '');
    const body = apiCall('GET', `/api/items/body?path=${encodeURIComponent(item.path)}`);
    if (!body.ok) throw new OrchestrateError(apiErrorText(body, `GET /api/items/body was refused for ${item.path}`), EXIT_API_REFUSED);
    // The route answers `text/plain`, and `api-call.mjs` carries a non-JSON
    // body through as a string for exactly this read.
    const text = typeof body.data === 'string' ? body.data : '';
    // #322: the plan's hash (footer stripped by `planSection`, so a re-stamp
    // alone never moves it) and, for `plan`, its drift — the anchor is the
    // body's `bm:groomed-at` footer, `created` its fallback, the same two
    // inputs `backlog.mjs drift` reads for the same issue.
    const groomedAt = parseGroomedAtFooter(text);
    const frontmatter = { created: item.created, ...(groomedAt === null ? {} : { 'groomed-at': groomedAt }) };
    return {
      id,
      title: item.title,
      points: pointsOrNull(item.points),
      hoisted: item.runnerFix === true,
      // Six per-item marks, innermost applied first so each outer one puts its reason in front: plan-review, then unvetted (#341), then claims not known, then
      // the hold, then in-review, then in progress. The reasons therefore read in progress, in-review, hold, comments unread, unvetted, plan-review — the order
      // the card's Run button checks them in.
      ...inProgressGate(
        progressBlock(item, now),
        inReviewGate(
          item,
          holdGate(item, commentsUnreadGate(item, unvettedGate(item, planReviewGate(item.planReview === true, gateItem(item.section, text, projectRoot)))))
        )
      ),
      planHash: planHash(planSection(text, item.section) ?? ''),
      // `plan`'s two extras. `bodyHash` (#887) says which body this verdict is about, for `stage <id> preflight --body-hash` (`recordGateDoneWhen`).
      ...(drift ? { bodyHash: bodyHash(text), drift: planDrift({ projectRoot, body: text, frontmatter, section: item.section, base: baseRevision(projectRoot, base) }) } : {})
    };
  });
}

// Why an OPEN item must not be started now, because a session is already grooming or executing it, or `null` — a HAND-KEPT copy of `progressBlock` in
// `client/src/lib/item-progress.ts`, sentences included, because this file imports nothing from the board. `test/guards/progress-block-twin.test.ts` runs both
// over one table, so a change there is a change here. Any field may be missing: a files item's come off its frontmatter, a tracker item's off the API row.
//
// A files stamp blocks however old it is, as `backlog.mjs start` refuses it. A tracker claim silent for `RUN_STALE_MS` does not, because any `start` may retire
// it — unless a run holds it (a crashed run's items are its own `--resume`'s) or the board's own session does, which sends no heartbeat while it waits for an
// answer. A heartbeat that does not parse is stale. A claimed row with no `holder` cannot be aged, so it blocks.
export function progressBlock(item, nowMs) {
  const { started = '', phase = '', holder } = item;
  if (started === '') return null;
  if (holder && holder.run === undefined && !isFresh(holder.heartbeat, nowMs)) {
    return holder.dispatched === true ? `the board's own session ${holder.session} holds this item — Stop & release it first` : null;
  }
  const label = phase === 'groom' ? 'grooming' : phase === 'execute' ? 'executing' : 'in progress';
  return `a session is already working this item (${label} since ${started})`;
}

// Puts `progressBlock`'s reason on a verdict, in the shape of the gates below: `ungroomed`, the reason first, `questions` emptied, and the item gated rather
// than dropped, so `--ids` naming one says why. It is the outermost gate in both sources: it is the one that clears by itself.
function inProgressGate(reason, verdict) {
  if (reason === null) return verdict;
  return { ...verdict, gate: 'ungroomed', reasons: [reason, ...verdict.reasons], questions: [] };
}

// The in-review guard's sentence (execute `pr` mode, spec decision 9) — a HAND-KEPT copy of `IN_REVIEW_REASON` in `shared/agent.ts`, because this file
// is installed as a standalone copy of what was pushed and cannot import it. One string everywhere is a global constraint of that spec: the board's Run
// button, the server's dispatch ladder, this gate and execute's own refusal all say it, so a change there is a change here.
const IN_REVIEW_REASON = 'a PR is open for this item';

// A tracker issue labelled `in-review` has a pushed branch and an open PR, and sits open and UNCLAIMED until the PR merges and `Closes #<n>` shuts it —
// or, for a `Refs #<n>` PR that closes nothing, until the server's mapper sees it merged into the default branch and stops sending `inReview` (#411).
// To every other gate it reads ready, so without this a run on any machine would execute it a second time. It turns the verdict `ungroomed` with the
// reason first — the shape `applyStaleMarks` gives a stale-plan mark — so no new verdict reaches `RunStage`, the run file or anything that reads one, and
// the driver skips it at pre-flight like any other ungroomed item. Unlike a stale mark it applies to an already-ungroomed item too: "a PR is open" is the
// reason a reader needs first whatever else the plan lacks, because grooming it would not make it dispatchable. Membership is untouched — an in-review
// item is gated, never dropped, so `--ids` naming one says why rather than silently running nothing.
function inReviewGate(item, verdict) {
  if (item.inReview !== true) return verdict;
  return { ...verdict, gate: 'ungroomed', reasons: [IN_REVIEW_REASON, ...verdict.reasons], questions: [] };
}

// The plan-review guard's sentence (backlog-tick) — the other HAND-KEPT copy, of `PLAN_REVIEW_REASON` in `shared/agent.ts`, for the same reason as the one
// above: this file cannot import it. The board's Run button, the server's plan/dispatch ladder, this gate and backlog-tick's own skip reason all say it, and
// `test/agents/agents-shared.test.ts` pins this line to that constant, so a change there is a change here.
const PLAN_REVIEW_REASON = 'this plan awaits review';

// A groomed item whose plan the tick wrote unattended carries `plan-review` (a tracker label, a files frontmatter line) until a person removes it to approve
// the plan; to every other gate it reads ready, so without this a run would execute a plan nobody has read. `inReviewGate`'s twin and shaped like it —
// `ungroomed`, the reason first, `questions` emptied, membership untouched — so no new verdict reaches `RunStage`, the run file or anything that reads one,
// and `--ids` naming such an item says why instead of running nothing. It takes the flag rather than the item because the files path reads the mark off a
// parsed blob (`parseItemForGate`) where the tracker path reads it off the API item. Where an item carries both marks the caller applies this one FIRST and
// `inReviewGate` over it, so the reasons read in-review, then plan-review: a PR is the stronger fact (the plan was already approved and executed), the same
// order `planReviewBlock` sits behind `inReviewBlock` in `shared/agent.ts`.
function planReviewGate(flag, verdict) {
  if (flag !== true) return verdict;
  return { ...verdict, gate: 'ungroomed', reasons: [PLAN_REVIEW_REASON, ...verdict.reasons], questions: [] };
}

// The execute-held guard's sentence (#427) — a HAND-KEPT copy of `EXECUTE_HELD_REASON` in `shared/agent.ts`, for the same reason as the two above: this file
// cannot import it. It says what is known, a branch or a tree, and never that a PR is open: nothing here asked GitHub.
const EXECUTE_HELD_REASON = 'an execute branch or worktree already holds this item';

// The two names a `--finish pr` execute in a new tree leaves for item `id`: its branch and its tree, relative to the project root. TWIN of
// `executeBranchName`/`executeTreeName` in `server/src/items/held.util.ts` (read there by `localHold` and `executeHeldBlock`) and in
// `skills/backlog-tick/tools/tick-lib.mjs` (read by `tick.mjs`'s `executeTaken`); a skill's `tools/` imports neither, so
// `test/guards/execute-held-twin.test.ts` runs all three over the same ids and a change to one is a change to every one. The id is kept as given: this file
// asks only of a files id, which never starts with `#` — only the tick's copy strips one, because only the tick asks of a tracker item.
export function executeBranchName(id) {
  return `execute/${id}`;
}

export function executeTreeName(id) {
  return path.join('.worktrees', `execute-${id}`);
}

// Whether a `--finish pr` execute in a new tree, by hand or a tick's, holds this files item: `execute/<id>` or `.worktrees/execute-<id>`, each an exact name
// (`executeBranchName`/`executeTreeName`, above). One that reused a linked worktree on its own branch makes neither and is not caught: nothing on disk ties
// that branch to the item. TWIN of `executeTaken` in `skills/backlog-tick/tools/tick.mjs` and of `executeHeldBlock` in
// `server/src/agents/execute-held.util.ts`. Its item stays in `open/` on the base until the PR merges, and a tracker item's `in-review` label has nothing to
// ride on here, so these two names are the only record on this machine that the work has been done. Files only: `trackerCandidates` never calls this, because
// a tracker item's guard is its label, which a person clears after a closed PR without being asked to delete a branch.
function executeHeld(projectRoot, id) {
  return branchExists(projectRoot, executeBranchName(id)) || fs.existsSync(path.join(projectRoot, executeTreeName(id)));
}

// Shaped like `planReviewGate` — `ungroomed`, the reason first, `questions` emptied, membership untouched — so no new verdict reaches `RunStage`, and `--ids`
// naming a held item says why rather than running nothing. The caller applies it over `planReviewGate`, so the reasons read held, then plan-review, which is
// `inReviewGate`'s order for the same reason: work already done is the stronger fact. A leftover branch blocks until a person deletes it, and the reason is
// where they learn that.
function executeHeldGate(held, verdict) {
  if (!held) return verdict;
  return { ...verdict, gate: 'ungroomed', reasons: [EXECUTE_HELD_REASON, ...verdict.reasons], questions: [] };
}

// The unvetted guard's sentence (#341) — a third HAND-KEPT copy, of `UNVETTED_REASON` in `shared/agent.ts`, for the same reason as the two above: this file
// cannot import it. The board's Run button, the server's plan/dispatch ladder, this gate and backlog-execute's own refusal all say it.
const UNVETTED_REASON = 'filed from outside the repo — groom it to vet the plan';

// A tracker issue filed by someone outside the repo (not OWNER or a writing MEMBER/COLLABORATOR, #595) whose body no trusted groom has pinned carries
// `unvetted` on the API item. Its plan is text a stranger wrote, and a run that executes it hands a stranger's instructions to a headless session with this
// machine's tools — so it reads ready to `gateItem` and must not reach dispatch. Shaped exactly like `planReviewGate` — `ungroomed`, the reason first,
// `questions` emptied, membership untouched — so no new verdict reaches `RunStage`, and `--ids` naming one says why rather than silently running nothing.
// It reads the item, not a flag, because only the tracker path can carry it: a files item is written into the repo by somebody with commit access, so the
// files walk never calls it. The caller applies it OVER `planReviewGate` and UNDER `commentsUnreadGate`, `holdGate` and `inReviewGate`, so an item with those
// marks reads in-review, then the hold, then comments unread, then unvetted, then plan-review: an open PR is the strongest fact, and "a stranger wrote
// this" outranks "a person has not read it yet" because approving a plan-review mark does not vet the body — only a trusted groom's `body` write, which pins
// it, does.
function unvettedGate(item, verdict) {
  if (item.unvetted !== true) return verdict;
  return { ...verdict, gate: 'ungroomed', reasons: [UNVETTED_REASON, ...verdict.reasons], questions: [] };
}

// The fifth HAND-KEPT copy, of `COMMENTS_UNREAD_REASON` in `shared/agent.ts`, pinned to it by the same jest twin suite as the others.
const COMMENTS_UNREAD_REASON = 'the comments on this issue have not been read yet — try again in a moment';

// An item whose claims the server cannot tell yet: it may be on hold or taken, and the row cannot say so. Tracker only, and shaped like `holdGate`, its silence
// on an ungroomed item included, because it stands in for a hold nobody can see. It is what lets one issue wait for its claimant's permission while the rest
// of the queue runs; `trackerCandidates` refuses the queue instead when no item could be read. Applied OVER `unvettedGate` and UNDER `holdGate`: a hold that
// IS known says more.
function commentsUnreadGate(item, verdict) {
  if (item.commentsUnread !== true || (item.groomed !== true && verdict.gate === 'ungroomed')) return verdict;
  return { ...verdict, gate: 'ungroomed', reasons: [COMMENTS_UNREAD_REASON, ...verdict.reasons], questions: [] };
}

// The hold's sentence — the fourth HAND-KEPT copy, of `HOLD_REASON` in `shared/agent.ts`, for the same reason as the three above: this file cannot import it.
// The board's Run button, the server's plan/dispatch ladder, this gate and backlog-execute's own refusal all say it.
const HOLD_REASON = 'a run stopped this item for a person — clear the hold first';

// An item an earlier run stopped for a person (`parked`, `needs-answers`) carries `hold` on the API item until that person clears it. Its plan is still
// groomed and nobody holds its claim, so it reads ready to `gateItem`, and a second run would spend itself on the decision the first one could not make.
// Shaped like `unvettedGate` — `ungroomed`, the reason first, `questions` emptied, membership untouched — and, like it, tracker only: the hold is read off
// the claim comment a files item does not have. It is silent only on an ungroomed item this gate refuses anyway, because grooming that one is a way to answer
// what it stopped on. `groomed: false` alone is not enough to stay silent: `gateBug` asks a bug for its Fix and the server asks for its Cause too, so a held
// bug with no Cause reads ready here and only this line keeps it out of the run.
// The caller applies it OVER `commentsUnreadGate` and UNDER `inReviewGate`: an open
// PR is what the work became after the stop, so it is the stronger fact, and a mark on the plan matters only once a person has said the item may run at all.
function holdGate(item, verdict) {
  if (item.hold === undefined || (item.groomed !== true && verdict.gate === 'ungroomed')) return verdict;
  return { ...verdict, gate: 'ungroomed', reasons: [HOLD_REASON, ...verdict.reasons], questions: [] };
}

// --- the claim, as this machine's state on a tracker item (task-47) ------
//
// Everything in this section runs in TRACKER MODE ONLY. A files run reaches
// none of it, and O-1 pins that by driving a whole stage sequence against a
// server that counts requests, then with the API port closed.
//
// ## Who owns the claim
//
// **The driver does, for the whole item.** It claims at `stage <n> preflight`
// — before the worktree exists — and releases at the terminal stage. A parked
// item carried forward by hand claims again on leaving `parked` (#250), since
// the park released it. The
// dispatched `backlog-execute` session never runs `start`, `stop`, `move` or
// `heartbeat` on a tracker item (its SKILL.md says so, and W-3 pins the
// sentence), which is the opposite of the files arrangement where execute
// stamps the item file itself.
//
// The reason is the worktree. A files item's marker is a line in a file the
// execute session has in its own tree; a tracker item's marker is a comment on
// an issue, and the session that would post it lives in a directory with no
// `run.json`, no run id and no way to say which run it belongs to. The driver
// has all three. So the driver claims, and the session does the work.
//
// ## What the claim carries
//
// `run` — the fields identifying the run, on every claim, redundantly (see
// `ClaimRun` in shared/types.ts for why redundantly). `state` — the queue
// item, published so another machine can draw it. Neither is read by anything
// in this build: `run.runId` is read by the SERVER, to decide a same-run
// takeover, and `state` is read by task-48 and by nothing before it.
//
// ## Why a failed heartbeat is never a failure
//
// `run.json` is the journal of record on this machine. The claim's `state` is
// a published COPY of it, and a copy that failed to publish costs a reader on
// another machine one stale reading — where failing the command would cost
// this machine an item mid-flight, over a write nothing local depends on. The
// known trade is that a claim can go stale, and be retired by the next
// contestant, if the API is down for fifteen minutes; that is the protocol
// working as designed rather than a hole in it. That contestant is a
// `backlog.mjs start`, never another run: `progressBlock` gates a run's claim
// at any age.

// The stages at which the driver has finished with the item and gives the
// issue back. `needs-answers` is deliberately NOT here: the run is waiting on
// an answer and will come back to the item, so it keeps the claim — the same
// split `RUN_HELD_STAGES` makes on the client side, where a `needs-answers`
// item is still held. Only while the run lives, though: `cmdFinish` gives
// back every claim a run still holds when it ends on any status but `paused`
// (#240), because a finished run comes back to nothing.
const CLAIM_RELEASE_STAGES = new Set(['merged', 'branched', 'failed', 'skipped', 'parked', 'ungroomed']);

// The registry path a write route gates on. `resolveProjectRoot` already
// refuses a linked worktree (exit 1), so the root this tool resolved IS the
// tree the registry holds — which is what makes a raw string compare on the
// server side correct without a realpath here.
function claimProjectOf(run) {
  return run.project;
}

// A queue id (`31`) as the id the routes take (`#31`). The one place the two
// spellings meet inside this tool — see `trackerCandidates` for why the queue
// holds the bare number at all.
function claimItemId(itemId) {
  return `#${itemId}`;
}

// The run facts every claim carries. `mergeModeEffective` rather than
// `mergeMode`: a reader on another machine wants to know whether this item
// will be merged, not what was hoped for before a classifier said no.
// `queueTotal` is the whole queue, claimed or not: an unclaimed item has no
// comment, so this count is all another machine can know of it.
function claimRunOf(run) {
  return {
    runId: run.runId,
    startedAt: run.startedAt,
    mergeMode: run.mergeModeEffective ?? run.mergeMode ?? 'merge',
    questionMode: run.questionMode ?? 'park',
    maxItems: run.maxItems ?? null,
    base: run.base ?? BASE_REF_DEFAULT,
    queueTotal: run.queue.length
  };
}

// The queue item, as `ClaimState` (shared/types.ts). Field by field rather
// than a spread of the item, and deliberately: the item is this machine's
// record and this is a PUBLISHED shape with mixed-version readers by
// construction, so what crosses that boundary has to be a decision rather than
// a consequence of whatever `RunQueueItem` grew this week.
//
// **It is a comment on the issue, and on a public repository anybody reads it (#1030).** So two fields say less than the run file does:
//
//   * `verification` keeps each row's `cmd` and `ok` — the evidence behind a merge — and publishes no output. The commands run with this driver's whole
//     environment, so their last lines can hold a token or a connection string, and removing secrets by pattern misses whatever nobody listed. `tail` stays as
//     `''` rather than going, because `isRunVerification` (server/src/tracker/claim-state.ts) drops a row without a string there.
//   * paths are relative to the project root (`publishedPath`), because an absolute one carries the OS user name. The note is cut the same way: the tool
//     itself writes the path of a tree it left in place into one.
function claimStateOf(run, item) {
  return {
    stage: item.stage,
    stageAt: item.stageAt,
    worktree: publishedPath(run.project, item.worktree),
    branch: item.branch,
    sessionId: item.sessionId,
    fixLoops: item.fixLoops,
    verification: (item.verification ?? []).map(({ cmd, ok }) => ({ cmd, ok, tail: '' })),
    usage: item.usage,
    assumptions: item.assumptions,
    note: typeof item.note === 'string' ? item.note.replaceAll(`${run.project}${path.sep}`, '') : item.note
  };
}

// A path as another machine may read it: relative to the project root, and `null` for one outside it, or for none. Only the board's hold note draws it, and
// nothing resolves it as a path, so a lost one costs a reader one fact and never a wrong tree.
function publishedPath(root, target) {
  if (typeof target !== 'string' || target === '') return null;
  const relative = path.relative(root, path.resolve(root, target));
  return relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? null : relative;
}

/**
 * Publish this item's state onto its claim. Best-effort, always.
 *
 * Called by every command that changes an item's fields — `stage`, `usage`,
 * `verify`, `assume`, and `watch`'s tick — and, for every held claim at once,
 * by `heartbeat` and `keepalive` (`heartbeatHeldClaims` below), AFTER the run
 * file is written, so what it publishes is what this machine actually recorded
 * rather than what it was about to.
 *
 * A failure is one stderr line and never a failure of the command. See this
 * section's header for why; the short version is that `run.json` is the
 * journal of record and this is a copy of it.
 *
 * No claim on the item means nothing to heartbeat — an item the run reached
 * before `preflight`, or one whose claim was lost — and that is silence rather
 * than a complaint: there is no failure to report.
 *
 * `session` and `runId` are sent for the same reason `trackerRelease` sends
 * them (bug-45): the route now refuses a beat from anyone but the holder or
 * the claim's own run, and a driver beating an item it claimed is regularly
 * NOT the holder — a resumed driver is a new session against the crashed
 * one's claim. `runId` is what makes it the same RUN, and it is an assertion
 * the server checks against the claim comment rather than a field it stores,
 * so another machine's run asserting ours is still a 409.
 */
function trackerHeartbeat(run, item) {
  if (item.claim === undefined || item.claim.handedOver === true) return;
  try {
    const res = apiCall('POST', '/api/items/heartbeat', {
      project: claimProjectOf(run),
      id: claimItemId(item.id),
      commentId: item.claim.commentId,
      session: sessionIdentity() ?? run.runId,
      runId: run.runId,
      state: claimStateOf(run, item)
    });
    if (!res.ok) console.error(`heartbeat for ${item.id} was refused: ${apiErrorText(res, 'the API refused it')}`);
  } catch (e) {
    console.error(`heartbeat for ${item.id} could not be sent: ${e.message}`);
  }
}

/**
 * Whether a `needs-answers` item's claim has been ended by somebody else since this run took it, asked once per such item on a resume.
 *
 * A run that is down for a while loses that claim: any `start` retires a stale one, and the person who then groomed the item or cleared its hold has answered
 * the stop. A re-claim would post a NEWER run claim and publish the old stage on it, which is a stop nobody made, and the item would be on hold again. There
 * is nothing to win by taking it either way: while nobody decided anything, the released claim still carries the stop and so still holds the item.
 *
 * Only an answer that names another claim, or this run's own claim released, says so. A read that failed, or found no claim, is `false`, and the re-claim
 * goes ahead as it does for every other item.
 */
function stopHandedOver(run, item) {
  const res = apiCall('GET', `/api/items/claim?project=${encodeURIComponent(claimProjectOf(run))}&id=${encodeURIComponent(claimItemId(item.id))}`);
  const record = res.ok && res.data !== null && typeof res.data === 'object' ? res.data.record : undefined;
  if (record === undefined || record === null) return false;
  return record.run?.runId !== run.runId || record.released !== undefined;
}

/**
 * Does this run still hold the item's claim? `claim` set, not marked as handed over by a resume, and the stage not one that released it. A `needs-answers` item
 * is held: the run keeps that claim (see `CLAIM_RELEASE_STAGES`).
 */
function holdsClaim(item) {
  return item.claim !== undefined && item.claim.handedOver !== true && !CLAIM_RELEASE_STAGES.has(item.stage);
}

/**
 * Heartbeat every claim the run still HOLDS — `cmdHeartbeat` and `keepalive`'s one loop.
 *
 * task-48, tracker only: before it, `heartbeat` stamped only `run.json`, so a review or a merge longer than fifteen minutes let the in-flight item's claim go
 * stale — and another machine then read the run as crashed, and was entitled to contest and retire the claim.
 * "Still holds" is `holdsClaim`. Best-effort per item, through
 * `trackerHeartbeat`; a files run makes no request. Never under the run lock: each beat is a network call.
 */
function heartbeatHeldClaims(run) {
  if (projectSource(run.project) !== 'github') return;
  for (const item of run.queue) {
    if (holdsClaim(item)) trackerHeartbeat(run, item);
  }
}

/**
 * This run's bill for one item, added to what the claim already carries.
 *
 * The counters are the ITEM's running totals across every session that has
 * ever worked it, so they are READ first and added to — never recomputed.
 * `GET /api/items/claim` answers the holder — the lowest live claim — or, when
 * nothing is live, the newest claim, released or not, which is where those
 * totals live. A race's two live claims were both seeded from the same prior
 * claim, so either one's counters are the same base.
 *
 * What this run spent is the sum over its own `usage` entries, less what the
 * claim's base already carries (`claimBilled`, #267 — set when a re-claim on
 * leaving `parked` is seeded from the park's own release): seconds of
 * wall-clock, and the three token kinds that are actually BILLED. Cache READS
 * are excluded, exactly as `backlog.mjs stop` excludes them for a files item —
 * they routinely run an order of magnitude above everything else and including
 * them would make the counter a measure of context size rather than of work.
 *
 * A `null` field contributes nothing, and if EVERY field of every entry is
 * `null` the read counters are sent back unchanged. That is the same
 * distinction `usage` itself keeps: "nothing was recorded" is not "it cost
 * zero", and writing zeros over a total somebody else accumulated would erase
 * their work to record the absence of ours.
 */
function claimCountersFor(run, item) {
  const held = apiCall('GET', `/api/items/claim?project=${encodeURIComponent(claimProjectOf(run))}&id=${encodeURIComponent(claimItemId(item.id))}`);
  /* A FAILED read sends no `counters` key at all, which is not the same as
     four zeros — the route treats an absent key as "nothing to bill" and
     leaves the claim's totals alone, where zeros would overwrite every earlier
     session's work on the item. The same distinction `--abandon` relies on in
     `backlog.mjs stop`. A SUCCESSFUL read answering `null` is a different
     thing and is zeros: nobody has ever claimed this item, so there is nothing
     to carry forward. */
  if (!held.ok) {
    console.error(`could not read ${claimItemId(item.id)}'s counters — releasing without billing rather than overwriting them with zeros`);
    return undefined;
  }
  const base =
    held.data !== null && held.data.record && held.data.record.counters
      ? held.data.record.counters
      : { groomElapsed: 0, executeElapsed: 0, groomTokens: 0, executeTokens: 0 };

  // Only what the claim's base does not already carry (#267). A re-claim on leaving `parked` is seeded from the counters the park's release just wrote,
  // and those already include every entry `usage` held at the time — so `claimBilled` records that total when the claim is taken, and is taken off
  // here. A total rather than an entry index because `usage` replaces an entry by slot: a resumed driver re-recording a pre-park transcript changes no
  // index, and only a difference of totals bills that correctly, which is nothing. Floored at zero — a re-recorded entry that shrank is not a refund.
  const spent = usageTotals(item.usage);
  const ms = Math.max(0, spent.ms - (item.claimBilled?.ms ?? 0));
  const tokens = Math.max(0, spent.tokens - (item.claimBilled?.tokens ?? 0));

  return {
    groomElapsed: base.groomElapsed ?? 0,
    // A run is EXECUTION, which is why the claim's `phase` is `'execute'` and
    // why the bill lands in this pair. `ClaimRecord.phase` has two values and
    // a driver is never grooming.
    executeElapsed: (base.executeElapsed ?? 0) + Math.floor(ms / 1000),
    groomTokens: base.groomTokens ?? 0,
    executeTokens: (base.executeTokens ?? 0) + tokens
  };
}

// The billable sum over an item's `usage` entries: wall-clock milliseconds, and the three token kinds that are BILLED — cache reads excluded, see
// `claimCountersFor`. A `null` field contributes nothing.
function usageTotals(usage) {
  let ms = 0;
  let tokens = 0;
  for (const entry of usage ?? []) {
    if (Number.isFinite(entry.durationMs)) ms += entry.durationMs;
    for (const key of ['inputTokens', 'outputTokens', 'cacheCreationTokens']) {
      if (Number.isFinite(entry[key])) tokens += entry[key];
    }
  }
  return { ms, tokens };
}

/**
 * Give the issue back, billing this run's spend — the terminal half of the
 * claim's life.
 *
 * Best-effort like the heartbeat, and for a sharper version of the same
 * reason: by the time this runs the item has REACHED its terminal stage, and
 * on the `merged` path the issue is already closed. Failing the command would
 * report a finished item as unfinished. A dangling live claim goes stale on
 * its own within `CLAIM_STALE_MS`, which is the protocol's own repair — of the
 * PROTOCOL only. Going stale entitles the next `backlog.mjs start` to retire
 * the claim; it does not clear what the board reads off it (bug-40), nor what
 * the next run's gate reads (`progressBlock`), so the repair is
 * worth relying on for a rare failed call and was never worth relying on for a
 * release nobody makes. `cmdFinish` is this function's second caller for that
 * reason — the release of every claim a finished or aborted run still holds.
 */
function trackerRelease(run, item, reason, counters = undefined) {
  if (item.claim === undefined || item.claim.handedOver === true) return;
  try {
    // Read here unless the caller already read them. `stage <n> merged` reads
    // them BEFORE it closes the issue, so the three requests that path makes
    // arrive in the order `GET claim`, `state`, `release` — the counters are
    // the item's running totals and are read while the claim is plainly still
    // the newest thing on the issue, rather than after a close has put a
    // comment on it.
    const billed = counters === undefined ? claimCountersFor(run, item) : counters;
    /* `runId` is sent UNCONDITIONALLY, not only on the abort path (bug-42).
       Every release this function sends is a run releasing a claim its own run
       took, so the assertion is always true — and the server needs it whenever
       the releasing SESSION is not the one that posted the claim comment. That
       is the abort session's case, and equally the resumed driver's: an item
       reaching a terminal stage after a resume is released by a session that
       is not the one whose crash the resume replaced. A conditional would
       leave that second case quietly on the path the server refuses.

       It is an assertion the server CHECKS, not a field it stores: it must
       equal the `run.runId` inside the claim comment, so a second machine's
       run asserting ours is still a 409. */
    const payload = {
      project: claimProjectOf(run),
      id: claimItemId(item.id),
      commentId: item.claim.commentId,
      // Deliberately NOT the holder's session — the release records who
      // actually did it, and `released.by` would otherwise impersonate a
      // driver that may well be dead.
      session: sessionIdentity() ?? run.runId,
      runId: run.runId,
      reason
    };
    // Omitted rather than sent as zeros when the read failed — see
    // `claimCountersFor`.
    if (billed !== undefined) payload.counters = billed;
    const res = apiCall('POST', '/api/items/release', payload);
    if (!res.ok) console.error(`release of ${item.id} was refused: ${apiErrorText(res, 'the API refused it')}`);
  } catch (e) {
    console.error(`release of ${item.id} could not be sent: ${e.message}`);
  }
}

/**
 * Put `orchestrator:queued` on, or take it off, each of `items`' issues —
 * the run's PLAN made visible on the tracker, so a person on another machine
 * reading the issue list can see which items a live run means to reach before
 * any of them is claimed (spec 2026-09-23-orchestrator-queued-label §3).
 *
 * Advisory, and so best-effort in the strongest sense this file has (§3.2):
 * the label is not state the run ever reads back — no gate, queue builder or
 * claim looks at it, and it is not the assignee, which says who last worked
 * the issue and would make a planned item look like a worked one — so a write
 * that did not land costs a reader one wrong hint, where failing or parking
 * over it would trade real work for that hint. This function never throws and
 * never changes a command's exit code.
 *
 * Four shapes of failure, reported differently on purpose:
 *
 *   * **A refusal** (non-2xx) is one line per item, naming it: the next item
 *     may well succeed, and whoever reads stderr wants to know which issue
 *     still carries the wrong label.
 *   * **The stack being down** (`EXIT_API_DOWN`) is ONE line for the whole
 *     batch, and the loop stops. Every later request would fail the same way,
 *     and a `finish` sweep over a twelve-item queue printing twelve copies of
 *     "the API is not running" buries the one line that matters.
 *   * **A stall** (`timedOut` — the API took the request and did not finish answering it) is ONE line for the whole batch too, and the loop stops. A
 *     wedged server stalls every next request the same way, up to 35 s each, so going on would hold the driver past its ten-minute Bash cap on a queue
 *     of some eighteen items (#806). This item's own write may have landed; it is counted with the rest, because nothing here can tell.
 *   * **Anything else the helper throws** (it could not be spawned) is treated
 *     as a per-item refusal, so the "never throws" contract holds for it too.
 *
 * Sequential, one request per item, never a batch: the route serialises per
 * item behind the same lock the claim uses, and GitHub has no batch label
 * call to hand a batch to anyway.
 *
 * A removal of a label that is not there is a 200 — the ROUTE maps GitHub's
 * 404 to success (§2), because every `false` is a sweep and a sweep's
 * contract is "the label is not there". That is why a skip whose item a human
 * already claimed by hand, which removed the label through the claim swap,
 * prints nothing here.
 */
function trackerQueueLabel(run, items, queued) {
  const verb = queued ? 'add' : 'remove';
  for (const [index, item] of items.entries()) {
    try {
      const res = apiCall('POST', '/api/items/queue', { project: claimProjectOf(run), id: claimItemId(item.id), queued });
      if (!res.ok) console.error(`orchestrator:queued: ${verb} failed for ${item.id} — ${apiErrorText(res, 'the API refused it')}`);
    } catch (e) {
      // The count is what is LEFT, this item included: the ones before it
      // were answered, and naming the whole batch would overstate the damage.
      if (e instanceof OrchestrateError && e.code === EXIT_API_DOWN) {
        console.error(`orchestrator:queued: API down — label not ${queued ? 'added' : 'removed'} on ${items.length - index} item(s)`);
        return;
      }
      if (e instanceof OrchestrateError && e.timedOut === true) {
        console.error(`orchestrator:queued: API not answering — label not ${queued ? 'added' : 'removed'} on ${items.length - index} item(s)`);
        return;
      }
      console.error(`orchestrator:queued: ${verb} failed for ${item.id} — ${e.message}`);
    }
  }
}

// The queue items a sweep takes the label off: every one this run never
// claimed. A claimed item needs nothing — the server's claim swap removed the
// label the moment the claim was won (§3.3) — so `claim === undefined` is the
// whole test, the same one `cmdFinish`'s release loop is the complement of.
function unclaimedQueueItems(run) {
  return run.queue.filter((item) => item.claim === undefined);
}

/**
 * Take the issue for this run: at `preflight`, on a resume, on leaving `parked`, and on a stop for a person when the run holds no claim yet.
 *
 * Three outcomes, and the middle one is the whole point of the phase:
 *
 *   * **Won** — `{ won: true, commentId }`. The caller stores it on the queue
 *     item and carries on.
 *   * **Another holder has it** — `{ won: false, note }`. A refusal here is
 *     INFORMATION, not a failure: somebody else is working this item, and
 *     the right answer is to skip it and move to the next one. Exit `0`.
 *   * **Anything else** — a throw with exit `9`. A 503 with no token, a 502
 *     from GitHub: the run cannot know whether it holds the item, and
 *     proceeding on that would be two sessions on one issue. `cmdStage` catches
 *     this one for a stop, which proceeds with nothing and must be written.
 *
 * The 409 is told from the rest by its `holder`, which only the claim route's
 * conflict answer carries — never by parsing the sentence.
 *
 * A resumed driver's re-claim succeeds against its OWN run's live claim
 * because the SERVER treats a matching `run.runId` as a takeover rather than a
 * contest (`GithubSource.claim`). That is why `run` is sent on every claim and
 * not only the first.
 */
function trackerClaim(run, item) {
  const res = apiCall('POST', '/api/items/claim', {
    project: claimProjectOf(run),
    id: claimItemId(item.id),
    phase: 'execute',
    session: sessionIdentity() ?? run.runId,
    // CLI-sent, never derived server-side: the server may be running in the
    // compose stack, where `os.hostname()` is a container id rather than the
    // machine anybody is sitting at.
    host: hostIdentity(),
    run: claimRunOf(run)
  });
  if (res.ok) return { won: true, commentId: res.data.commentId };

  const holder = res.data !== null && typeof res.data === 'object' ? res.data.holder : undefined;
  if (holder !== undefined && holder !== null) {
    const age = Number.isFinite(holder.ageMs) ? `${Math.round(holder.ageMs / 1000)}s` : 'unknown';
    /* The holder's machine when the claim recorded one, and nothing where it did not (bug-46) — the note is read off a board by somebody deciding whether
       the item was really taken, and a session id alone is the one identifier they cannot check. Absent stays absent rather than becoming `unknown`: it
       means the claim predates the field, not that the holder is local. */
    const where = typeof holder.host === 'string' && holder.host.trim() !== '' ? ` on ${holder.host}` : '';
    return { won: false, note: `claimed elsewhere (session ${holder.session}${where}, heartbeat ${age} ago)` };
  }
  throw new OrchestrateError(`claiming ${claimItemId(item.id)} was refused: ${apiErrorText(res, 'the API refused it')}`, EXIT_API_REFUSED);
}

/**
 * Close the issue with the Outcome as its closing comment — `stage <n> merged`
 * and nothing else calls this.
 *
 * Comment first, then close, which is task-46's `state` route doing it in one
 * call: the issue's timeline then reads in the order the work happened.
 *
 * A failure THROWS with exit `9` and the caller writes nothing. That is the
 * one place in this section where a refusal is fatal, and the asymmetry with
 * the heartbeat and the release is deliberate: those two publish a copy of
 * something already true locally, while this one is the only record anywhere
 * that the item is done. An item staged `merged` whose issue is still open
 * would be an issue nobody ever closes, because the run has moved on and no
 * later command looks back. Under `pr` the item's `landedAt` is on file by then
 * (the caller's comment), and it is not a stage.
 */
function trackerClose(run, item, outcome) {
  const res = apiCall('POST', '/api/items/state', {
    project: claimProjectOf(run),
    id: claimItemId(item.id),
    status: 'done',
    outcome
  });
  if (!res.ok) {
    throw new OrchestrateError(
      `${claimItemId(item.id)} was merged and pushed, but closing the issue was refused: ${apiErrorText(res, 'the API refused it')}. Nothing was written.`,
      EXIT_API_REFUSED
    );
  }
}

// The two sidecar directories a TRACKER run writes (task-47), and the reason
// they are directories under `<dir>` rather than files in the worktree:
//
//   * `outcomes/<n>.md` — created empty by the driver before dispatch, written
//     by the execute session, read by `snapshot` and by `stage merged`. It is
//     NOT in the worktree because the driver's own `git add -A` (§6) would
//     commit it into the project's history — an execute session's report
//     landing as a file on the item's branch, in a repo whose items are
//     issues.
//   * `items/<n>.md` — the snapshot the reviewer is handed where a files run
//     hands the item file. Under `<dir>` for the same reason, and so that the
//     existing archive mover carries both away with the run: `archiveSidecars`
//     is a DENYLIST of three (`run.json`, `runs/`, `stale-plans.json`), so a new sidecar directory
//     needs no change to it at all.
function outcomeFilePath(dir, itemId) {
  return path.join(dir, 'outcomes', `${itemId}.md`);
}

function snapshotFilePath(dir, itemId) {
  return path.join(dir, 'items', `${itemId}.md`);
}

// bug-253: the `## Done when` commands the issue carried when this run took it
// at pre-flight — the body the gate and §3's question hunt both read. `verify`
// refuses a command that is neither on the allowlist nor in this record, which
// is exactly "added to the live issue after the gate saw it". A command the gate
// DID see but could not resolve was already raised as a question there, and a
// human answer or `questionMode: decide` cleared it, so it must still run.
function gateRecordPath(dir, itemId) {
  return path.join(dir, 'items', `${itemId}.gate.json`);
}

// The identity of an issue body, as the gate read it: sha256 over the text exactly as `/api/items/body` answered it, nothing trimmed or normalised. Any edit at
// all is a different body, because the record below vouches for commands and a normalisation is a place to hide one.
function bodyHash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// #887: the record vouches for commands `verify` will hand to a shell, so it may only be written from the body the GATE read — `gatedHash`, which
// `plan --json` printed as `bodyHash` and the driver passed back. This is a second read of an issue its author can edit in between, and without the comparison
// a command added between the two calls was recorded as one the gate had seen. `unvetted` is asked again for the same reason: the gate's index read and its
// body read are two requests, so an outsider's edit can land between THOSE and be gated under the old body's vetting.
//
// Every call decides the record afresh: the old one goes first, so whatever stops this call leaves none behind.
//
// Best-effort, like the heartbeat: the claim is already won and written, and a
// failure here must not undo it. A missing record fails CLOSED rather than open
// — `verify` then approves by the allowlist alone, so the worst a lost record
// costs is an exit `11` on a command the gate flagged, never a command nobody
// saw reaching a shell.
function recordGateDoneWhen(dir, run, itemId, gatedHash) {
  const notWritten = (why) => console.error(`the gate record for ${itemId} was not written: ${why}`);
  try {
    const target = gateRecordPath(dir, itemId);
    fs.rmSync(target, { force: true });
    if (gatedHash === undefined) {
      notWritten("no --body-hash was given, so nothing says which body the gate read — pass the gate's own `bodyHash`");
      return;
    }
    const body = apiCall('GET', `/api/items/body?path=${encodeURIComponent(`gh:${trackerRepoOf(run)}#${itemId}`)}`);
    if (!body.ok) {
      notWritten(apiErrorText(body, 'GET /api/items/body was refused'));
      return;
    }
    const text = typeof body.data === 'string' ? body.data : '';
    if (bodyHash(text) !== gatedHash) {
      notWritten('the issue body has changed since the gate read it');
      return;
    }
    const item = trackerById(trackerIndexItems(run.project)).get(itemId);
    if (item === undefined || item.unvetted === true) {
      notWritten(item === undefined ? 'the tracker cache holds no open item with that number' : UNVETTED_REASON);
      return;
    }
    const doneWhen = extractSection(text, 'Done when');
    const commands = doneWhen === undefined ? [] : extractDoneWhenCommands(doneWhen);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify({ commands }, null, 2)}\n`);
  } catch (e) {
    notWritten(e.message);
  }
}

// The record's commands, or `[]` for a missing or unreadable one — see
// `recordGateDoneWhen` for why absent means "approve by the allowlist alone".
function readGateDoneWhen(dir, itemId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(gateRecordPath(dir, itemId), 'utf8'));
    return Array.isArray(parsed.commands) ? parsed.commands.filter((c) => typeof c === 'string') : [];
  } catch {
    return [];
  }
}

// bug-43: the dispatched child's pid, at the name SKILL.md's launcher writes
// it under. Unlike the two above, this file is written by the SKILL rather
// than by this tool — `echo $! > "<dir>/logs/<id>.pid"`, in the same Bash
// invocation that backgrounds the child, because `$!` is only readable in the
// call that backgrounded it. Named here, in one place, because `cmdAbort` now
// DEPENDS on it: until bug-43 nothing read `logs/` at all, so a rename in
// SKILL.md's prose was free. `orchestrate-control.test.mjs` guards the seam from the
// other side by asserting every launch line still writes this exact name.
function dispatchPidPath(dir, itemId) {
  return path.join(dir, 'logs', `${itemId}.pid`);
}

// bug-52: the dispatched child's stream-json log, the pid file's sibling — SKILL.md's §4 dispatch line redirects the child's stdout here, and `watch` is
// handed this path as `--jsonl`. Only that one line: §5's retry writes `<id>-retry-<n>.jsonl` instead, and its id reaches the run file through the retry's
// own `watch`. Named here for the reason `dispatchPidPath` is — `cmdAbort` reads it, so a rename in SKILL.md's prose is no longer free, and
// `orchestrate-control.test.mjs` asserts the dispatch line still writes this exact name.
function dispatchJsonlPath(dir, itemId) {
  return path.join(dir, 'logs', `${itemId}.jsonl`);
}

const SNAPSHOT_USAGE = 'usage: orchestrate.mjs snapshot <itemId>';

/**
 * Write the item, as one file, for the things that expect an item file
 * (task-47) — the reviewer, and `verify`'s `## Done when` read.
 *
 * `<dir>/items/<n>.md` is the issue's body, then `## Outcome`, then whatever
 * the execute session wrote to `<dir>/outcomes/<n>.md`. That is exactly what a
 * files run's item file looks like at this point in the loop: the item's text
 * with the session's Outcome appended.
 *
 * **Why a file at all, when the API could answer the same question.** The
 * reviewer's input contract is "here is the item file path", and it is an
 * agent with `Read` — handing it a URN would mean a new code path, a running
 * stack, and a contract that differs by project source. `itemDoneWhenCommands`
 * is the same story one layer down. A snapshot keeps both contracts byte-identical
 * and costs one write.
 *
 * Re-run after each fix loop, deliberately: the Outcome grows with every loop,
 * and a reviewer reading the first loop's snapshot would be reviewing a report
 * that no longer describes the branch.
 *
 * Exit `1` in files mode. Not a silent no-op: a driver calling this against a
 * files project has misread which loop it is in, and the item file it should
 * be pointing the reviewer at already exists.
 */
function cmdSnapshot(argv) {
  const itemId = argv[0];
  if (!itemId) throw new OrchestrateError(SNAPSHOT_USAGE, 1);

  const dir = projectDir(orchHome(), resolveProjectRoot());
  const run = readRun(dir);
  const item = findQueueItem(run, itemId);
  const target = writeSnapshot(dir, run, itemId);
  console.log(JSON.stringify({ id: itemId, snapshot: target, title: item.title }));
  return 0;
}

// The write itself, shared with `inspect`, which runs it as the last step of §5 for a tracker project. Returns the path written.
function writeSnapshot(dir, run, itemId) {
  if (projectSource(run.project) !== 'github') {
    throw new OrchestrateError('snapshot is for a tracker project — a files item already has a file, in the worktree the session wrote it in', 1);
  }

  const body = apiCall('GET', `/api/items/body?path=${encodeURIComponent(`gh:${trackerRepoOf(run)}#${itemId}`)}`);
  if (!body.ok) throw new OrchestrateError(apiErrorText(body, `GET /api/items/body was refused for ${claimItemId(itemId)}`), EXIT_API_REFUSED);
  const text = typeof body.data === 'string' ? body.data : '';

  // A missing outcome file is an EMPTY Outcome, not a refusal. §5's inspect
  // step has already decided what an empty one means (the session left
  // nothing, which is the same evidence as an unmoved item file in a files
  // run) and taken its own branch on it; this command's job is to record what
  // is there.
  const outcomePath = outcomeFilePath(dir, itemId);
  const outcome = fs.existsSync(outcomePath) ? fs.readFileSync(outcomePath, 'utf8') : '';

  const target = snapshotFilePath(dir, itemId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${text.replace(/\s*$/, '')}\n\n## Outcome\n\n${outcome.replace(/^\s*/, '')}`);
  return target;
}

// The repo a tracker project is connected to, read from the same committed
// marker `projectSource` reads — needed because a body is fetched by URN and
// a URN names the repository. Read per call and cached nowhere, like every
// other reader of this file.
function trackerRepoOf(run) {
  const marker = path.join(run.project, 'backlog', 'source.json');
  const parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
  return parsed.repo;
}

// --- shared queue-item lookup + field application ---------------------
// Factored out of what used to be cmdStage's own inline body so Task 5's
// `watch` can write a session id it discovers mid-run through the EXACT
// SAME code path `stage --session` uses, rather than a second
// implementation that could silently drift from it (e.g. forgetting the
// first-arrival stageAt guard below, or the field undefined-vs-explicit-
// value distinction this function's callers both rely on). Neither
// function touches `run.updatedAt` or writes the file — every caller does
// both itself, since a plain stage transition and a heartbeat-driven
// session-id write want that timestamp bump for different reasons and at
// different points in their own control flow.

function findQueueItem(run, itemId) {
  const item = run.queue.find((q) => q.id === itemId);
  if (!item) {
    throw new OrchestrateError(`unknown item id: ${itemId}`, 1);
  }
  return item;
}

function applyQueueItemFields(item, { stage, session, pid, worktree, branch, note, permissionMode, fixLoop = false } = {}) {
  if (stage !== undefined) {
    item.stage = stage;
    // First-arrival only — see shared/types.ts's own RunQueueItem.stageAt
    // comment: a fix-and-re-review loop revisiting `reviewing`/`fixing`
    // must not move that stage's timestamp forward a second time.
    if (!(stage in item.stageAt)) {
      item.stageAt[stage] = nowISO();
    }
  }
  // `fixLoops` is the ONLY counter in a queue item, and this is the only
  // place it ever moves. It exists because the skill's own ceiling (the run's
  // recorded `fixLoopLimit`, per item) has to survive the thing most likely
  // to break it: a crash and a `--resume`, after which the session enforcing
  // that ceiling from memory is gone and a brand-new one takes over. Counted
  // in the run file, the ceiling is still there after the resume; counted in
  // the orchestrator's head, an item could loop forever, one full limit at a
  // time. Counted, never refused: this tool moves the number past the limit
  // when asked, because the limit is where the DRIVER stops on its own and a
  // person reading a parked item may still say "keep fixing" — a refusal here
  // would leave that loop out of the count, not stop it. Deliberately a
  // separate boolean rather than being inferred from `stage === 'fixing'`:
  // the run file records first ARRIVAL at a stage (see stageAt above), so a
  // second visit to `fixing` is indistinguishable from the first by stage
  // alone, and a caller that re-stages an item for any other reason must not
  // silently spend one of its loops.
  if (fixLoop) {
    // Guarded rather than a bare `+ 1` because a non-integer would go
    // through JSON.stringify as `null` (NaN has no JSON form) and silently
    // disarm the ceiling on the next read — this file writes no NaN
    // anywhere, and this is the one arithmetic site where it could sneak in
    // from a run.json that reached us some other way (a hand-edit, a
    // restored backup).
    item.fixLoops = Number.isInteger(item.fixLoops) ? item.fixLoops + 1 : 1;
  }
  if (session !== undefined) item.sessionId = session;
  // bug-39, and `undefined`-guarded exactly like every field around it: a
  // `stage` call that does not pass `--pid` must leave whatever is already
  // recorded alone. Every later stage of the same item re-stages it without
  // the flag, and clearing the pid at `inspecting` would take the address of
  // the child away from an abort at precisely the point the child is most
  // likely to still be running.
  if (pid !== undefined) item.pid = pid;
  if (worktree !== undefined) item.worktree = worktree;
  if (branch !== undefined) item.branch = branch;
  if (permissionMode !== undefined) item.permissionMode = permissionMode;
  if (note !== undefined) item.note = note;
}

// --- Task 5 shared helpers: item files inside a worktree, git plumbing ----
// `verify`, `reconcile`, and `abort` all need to find one backlog item's
// file inside an arbitrary directory (a worktree, or `--cwd`) and ask
// whether it currently carries an in-progress marker — two small, narrow
// readers in the same spirit as readItemForGate above (see that section's
// own header comment for why this file keeps rolling its own tiny readers
// instead of importing backlog.mjs's parseFrontmatter).

// Finds one backlog item's file by id under `<dir>/backlog/{bugs,tasks}/
// {open,done}` — broader than listOpenItems' open-only search (used by the
// gate above) because by the time verify/reconcile/abort run, backlog-
// execute has typically already moved the item to done/ inside the
// worktree (see the design spec's own per-item loop, step 2 — the archive
// move happens INSIDE the headless session, before review/verify/merge
// ever run against the branch). Same `^<id>-` prefix convention as
// listOpenItems; returns null rather than throwing when nothing matches —
// "no item file here" is a normal thing for a crashed or pre-dispatch item
// to report, not an error.
function findItemFilePath(dir, itemId) {
  const idPattern = new RegExp(`^${itemId}-`);
  for (const section of ['bugs', 'tasks']) {
    for (const state of ['open', 'done']) {
      const sectionDir = path.join(dir, 'backlog', section, state);
      if (!fs.existsSync(sectionDir)) continue;
      const found = fs.readdirSync(sectionDir).find((name) => idPattern.test(name));
      if (found) return { path: path.join(sectionDir, found), section, state };
    }
  }
  return null;
}

// True when the item file at `absPath` carries a `<key>:` line inside its
// frontmatter fence — a one-key version of readItemForGate's own line
// splitter, reused below for both `started` (reconcile reports it, purely
// as information) and `phase` (reconcile/abort's actual decision signal —
// see itemHasPhaseMarker's own comment for why the two are not
// interchangeable).
//
// `\r\n` is `\n` first, as in `parseItemForGate` and its twins (#910): a CRLF item used to answer `false` for every key, so a crashed one was not recognised.
// One deliberate difference from them: a block that never closes still reports a key it saw. `abort` force-removes a worktree whose item has no `phase:`, so
// "no" for a file this could not finish reading would destroy uncommitted work, and "yes" leaves the tree for a person.
export function itemFrontmatterHasKey(absPath, key) {
  const lines = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') return false;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') break;
    const sep = lines[i].indexOf(':');
    if (sep === -1) continue;
    if (lines[i].slice(0, sep).trim() === key) return true;
  }
  return false;
}

// Deliberately `phase:` alone, not `started:` too, even though a live item
// carries both. The two mean different things once `--keep-started` enters the picture:
// `backlog-execute`'s SUCCESSFUL archive
// path calls `stop --keep-started`, which removes `phase:` but
// deliberately leaves `started:` behind for provenance — so a plain
// `started:` with no `phase:` is a NORMAL completed item, not a crash.
// Only `phase:` still being present means a session was genuinely live
// when whatever holds this worktree stopped updating it — which is exactly
// the thing reconcile/abort need to tell apart from "finished cleanly, the
// orchestrator just hasn't gotten to it yet."
function itemHasPhaseMarker(absPath) {
  return itemFrontmatterHasKey(absPath, 'phase');
}

// `git show-ref` rather than `git branch --list` — a plumbing command with
// a stable, script-friendly exit code (0 found, 1 not found) instead of
// parsing porcelain output for presence. Run against `projectRoot` (the
// MAIN tree, always — see resolveProjectRoot's own comment on why every
// command in this file runs from there): a linked worktree's branch is a
// branch in the SAME repository, visible from the main tree regardless of
// whether the worktree directory itself still exists on disk. A read that hit its
// limit throws (`runBounded`): "not found" is what sends a caller on to create the
// branch, or to report that there is nothing to merge.
function branchExists(projectRoot, branch) {
  if (!branch) return false;
  return runBounded('git', ['-C', projectRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { timeout: spawnTimeoutMs() }).status === 0;
}

// task-44: the checks a run-scoped base must pass, in this order, before
// `init` writes anything. A base is not just a gate any more — it is the ref
// item worktrees are cut from and finished items are merged INTO — so only an
// existing LOCAL branch will do. A tag and a SHA cannot move; a
// remote-tracking ref like `origin/main` is not a thing this repository can
// merge into; and a branch that does not exist is a typo, not an instruction
// to create one (creating the base is a stated non-goal of the design).
//
// The order is deliberate, and the reason is worth stating accurately rather
// than flatteringly. It is NOT that `branchExists` below would otherwise read
// the value as an option — it interpolates into `refs/heads/${base}`, which
// can never begin with a `-`, and measuring confirms that check alone refuses
// every value the format check does. The format check runs first because the
// base this function accepts goes on to be substituted for `<base>` in
// SKILL.md's own shell commands (`git worktree add … <base>`, `git -C …
// merge --no-edit <base>`), where a leading `-` or embedded whitespace WOULD
// be read as an option or split an argument. Proving the string is well
// formed before anything records it is what keeps that safe, and running it
// first is also what makes the refusal say "not a ref name" rather than "no
// such branch".
//
// Measured on this machine's git before any of it was relied on: `--branch`
// refuses `''`, `-x`, `has space`, `a..b` and `a~1` with exit 128, and
// ACCEPTS `origin/main`, a 40-hex SHA and any unknown name with exit 0 — all
// three of which are then refused by `branchExists`. So neither check alone
// is the rule; the pair is.
//
// A leading `-` is refused here in JS as well, rather than left to git. That
// same probe showed git treats `--branch`'s value positionally and so already
// rejects `-x`, but the guarantee we want is "this function never hands git an
// argument that could be read as a flag", and a guarantee borrowed from
// another program's argument parser is one that can be revised by that
// program's next release. `git check-ref-format` has no `--` separator to fall
// back on (it exits 129 on one), so this is the only way to own the property.
//
// A third check since #343, between those two: `BASE_SHAPE`. Well-formed as a
// ref is not the same as inert in a shell, and the shell is where the value
// ends up — SKILL.md's templates paste `<base>` bare (`pull --ff-only origin
// <base>`, `push origin <base>`, `merge --no-edit <base>`). Measured on this
// machine's git (2026-10-27): `check-ref-format --branch` ACCEPTS `feat$(id)`,
// `a;b`, a backtick, both quotes, `&`, `|`, `<`, `>`, `!`, `#` and `{}`, and
// refuses only spaces, `~^:?*[\`, control characters, `..` and `@{`. So a
// collaborator's branch named `feat$(cmd)`, fetched and picked, passed every
// check here and was then expanded by the driver. The shape is an allowlist,
// not a denylist of metacharacters, because a denylist is wrong the first time
// it misses one; it runs before git is spawned, so git never sees such a value.
// A hand copy, byte-equal with `BASE_BRANCH_SHAPE` in
// `server/src/items/base-branch.util.ts` (the board's gate) and `REF_SHAPE` in
// `skills/backlog-tick/tools/tick.mjs` — a skill's tools import neither.
const BASE_SHAPE = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/;

function assertUsableBase(projectRoot, base) {
  if (typeof base !== 'string' || base === '' || base.startsWith('-')) {
    throw new OrchestrateError(`--base must be an existing local branch: ${JSON.stringify(base ?? null)} is not a valid branch name`, 1);
  }
  if (!BASE_SHAPE.test(base)) {
    throw new OrchestrateError(
      `--base must be an existing local branch: ${JSON.stringify(base)} is not a valid branch name (only letters, digits, . _ / - are allowed)`,
      1
    );
  }
  if (runBounded('git', ['check-ref-format', '--branch', base], { timeout: spawnTimeoutMs() }).status !== 0) {
    throw new OrchestrateError(`--base must be an existing local branch: ${JSON.stringify(base)} is not a valid branch name`, 1);
  }
  if (!branchExists(projectRoot, base) && !isUnbornHead(projectRoot, base)) {
    throw new OrchestrateError(
      `--base must be an existing local branch: ${JSON.stringify(base)} is not a branch in ${projectRoot} ` +
        `(a tag, a commit SHA and a remote-tracking ref such as origin/main are all refused — a run merges INTO its base, and only a local branch can move)`,
      1
    );
  }
}

// The third accepted case, and the one a two-line version of this rule gets
// wrong: a branch that HEAD already points at but which has no commit yet.
//
// `git init` leaves HEAD at `refs/heads/main` (or whatever `init.defaultBranch`
// says) with no such ref on disk, so `show-ref` correctly answers "no" for a
// repository nobody has committed to. Refusing that would change `init`'s
// behaviour in a fresh repository from "write a run with an empty queue" —
// which is tested, and is the state every `orchestrate*.test.mjs` fixture is in
// — to exit 1, for a base nobody chose and that names the branch the
// repository is literally on. That is a regression dressed up as strictness.
//
// It stays narrow on purpose: the base must be the branch HEAD points at, not
// merely absent. `--base feature/x` in a commitless repo is still refused,
// because HEAD is on `main`; `--base main` in a repo whose HEAD is on `master`
// is still refused, for the mirror-image reason. So the typo this check exists
// to keep catching is still caught.
//
// Honest about what it does NOT promise: an unborn base cannot actually be
// merged into, and a run that reached §9 with one would fail there. Nothing
// about task-44 made that worse — `worktree add` from an unborn `main` has
// always failed the same way — and pretending otherwise by refusing at `init`
// would trade a clear late failure for a confusing early one in the one case
// where the base is not the user's choice at all.
function isUnbornHead(projectRoot, base) {
  const head = runBounded('git', ['-C', projectRoot, 'symbolic-ref', '--quiet', 'HEAD'], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  return head.status === 0 && head.stdout.trim() === `refs/heads/${base}`;
}

// The working tree that has `<branch>` checked out, or `null` (task-47).
//
// The same `worktree list --porcelain` scan SKILL.md §9 spells out, in the
// tool because `init` needs the answer too — and it needs it for the same
// reason §9 does: "the main tree" and "the tree holding `main`" are not
// synonyms, and on a `--base feature/x` run they are different directories.
// A command aimed at the wrong one silently acts on the wrong branch.
//
// Repo-wide and HEAD-independent, so it is correct from the project root:
// `worktree list` reports the repository's trees whichever of them it is
// typed in.
//
// `null` covers the two states §9 enumerates as outcomes 2 and 3 — no tree
// holds the base, and a tree holds it but is mid-rebase and reports
// `detached`. Neither is distinguishable here and neither needs to be: both
// mean "there is nothing checked out on this branch to fast-forward". A scan that
// hit its limit is neither of them, and throws.
function treeHoldingBranch(projectRoot, branch) {
  const listed = runBounded('git', ['-C', projectRoot, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (listed.status !== 0) return null;
  let current = null;
  for (const line of listed.stdout.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}` && current !== null) return current;
  }
  return null;
}

/**
 * `init`'s pull, for a TRACKER project only (task-47, spec §7.5).
 *
 * A tracker project is shared by definition — that is the whole point of the
 * phase — so the machine starting a run may be behind a base another machine
 * pushed. Every item this run merges lands on that base and is then pushed
 * back, and a push from a tree that never caught up is rejected at the end of
 * the first item, after the whole pipeline has been spent on it. Pulling at
 * `init` moves that failure to the one moment when nothing has been built yet
 * and nothing has been written.
 *
 * **A failure refuses the init**: exit `1`, nothing written, git's own stderr
 * quoted. Not a warning, because the thing that cannot fast-forward is the
 * branch every item of this run is about to be cut from — a run that started
 * anyway would produce worktrees from a commit that is not what anybody else's
 * `main` means.
 *
 * `plan` never calls this. `plan` writes nothing, and git state counts as
 * state: a preview that quietly moved a branch would be the one command in
 * this tool whose "writes nothing at all" promise was false.
 *
 * Two skips, and each is an absence rather than a tolerance:
 *
 *   * **No `origin`.** There is nothing to pull from — a repo with a tracker
 *     marker and no remote is odd but not this command's business to refuse.
 *   * **No tree holds `<base>`.** Nothing is checked out on it, so there is no
 *     fast-forward to attempt. §9 creates a base worktree from the local ref
 *     when it needs one, and SKILL.md §8's per-item pull runs in whatever tree
 *     that resolution settled on — which is where the miss is caught.
 *
 * `origin refs/heads/<base>` explicitly rather than a bare `pull`: a bare one needs
 * upstream tracking configured, which a fresh clone of somebody else's branch
 * does not necessarily have, and would otherwise fail with a message about
 * tracking information that has nothing to do with what went wrong.
 */
function pullBaseAtInit(projectRoot, base) {
  if (runBounded('git', ['-C', projectRoot, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: spawnTimeoutMs() }).status !== 0) return;
  const tree = treeHoldingBranch(projectRoot, base);
  if (tree === null) return;

  const { args, options } = pullBaseArgs(tree, base);
  const failure = pullFailure(tree, base, runBounded('git', args, options, { timeoutAsResult: true }));
  if (failure !== null) throw failure;
}

// The pull's bound (#586). Before it, the pull had none: an `origin` that wanted credentials prompted on the terminal of a headless run that has no
// terminal, and a stalled network held `init` for git's own connect timeout, which over ssh can be minutes. 60 s is four times `LS_REMOTE_TIMEOUT_MS`
// because this call moves objects rather than listing refs, and a pull of a busy `main` on a slow link is legitimately slower than a ref listing.
const PULL_TIMEOUT_MS = 60_000;

/**
 * The init pull as `spawnSync` arguments — split out, as `runBranchLsRemote` is, so a unit case can pin the `timeout` and the prompt switch without a
 * network. `GIT_TERMINAL_PROMPT=0` makes an `origin` that wants credentials fail at once instead of prompting a terminal no one is at. The base goes as its
 * full ref: a fetch looks a short name up on the remote as a tag before a branch, and an older tag of that name answers "Already up to date" for a stale base
 * (#1027).
 */
export function pullBaseArgs(tree, base) {
  return {
    args: ['-C', tree, 'pull', '--ff-only', 'origin', branchRef(base)],
    options: { encoding: 'utf8', timeout: PULL_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }
  };
}

// The checkout's bound (#760). `git worktree add` runs the repo's `post-checkout` hook and any smudge filter — git-lfs fetching objects over the network — so
// a hung hook, a dead LFS remote or a credential prompt used to block this synchronous driver forever while it held the run's lease. A checkout can
// legitimately pull LFS objects for minutes, so the bound is five times the pull's: the goal is "not forever", not "fast". It is `worktreeTimeoutMs()`.

/**
 * A `git worktree add` as `spawnSync` arguments — the same split `pullBaseArgs` makes, so a unit case can pin the bound and the prompt switch without a hook
 * to hang. `addArgs` is everything after `-C <root>` (`['worktree', 'add', …]`). Every worktree add in this file goes through it, which
 * `orchestrate.test.mjs` pins by reading the source: a bare spawn would be green in every behavioural case, since nothing in a test hangs a checkout.
 */
export function worktreeAddArgs(root, addArgs) {
  return {
    args: ['-C', root, ...addArgs],
    options: { encoding: 'utf8', timeout: worktreeTimeoutMs(), env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }
  };
}

/**
 * True when `spawnSync` killed the checkout — the timeout, or any signal — rather than git finishing it. Checked before a site's `status !== 0` branch,
 * because "git refused" sends a person looking for a held branch, while a killed checkout may have left a partial tree behind. Exported for its unit case.
 */
export function worktreeAddTimedOut(result) {
  return result.error?.code === 'ETIMEDOUT' || Boolean(result.signal);
}

/**
 * What a finished pull means for `init`: `null` for a pull that landed, else the `OrchestrateError` (exit `1`, nothing written) to refuse with. A pull
 * that `spawnSync` killed — the timeout, or any signal — is its own sentence, because "cannot fast-forward" would send a person looking for a diverged
 * branch that is not there. Exported for its unit case.
 */
export function pullFailure(tree, base, result) {
  if (result.error?.code === 'ETIMEDOUT' || result.signal) {
    return new OrchestrateError(
      `git pull --ff-only origin ${branchRef(base)} in ${tree} did not finish within ${PULL_TIMEOUT_MS / 1000} s — the network or origin is stalled. ` +
        'Nothing was written; run init again once origin answers.',
      1
    );
  }
  if (result.status === 0) return null;
  return new OrchestrateError(
    `git pull --ff-only origin ${branchRef(base)} failed in ${tree} — another machine has pushed something this tree cannot fast-forward onto. ` +
      `Nothing was written. git said: ${(result.stderr || result.stdout || '').trim()}`,
    1
  );
}

// --- the run branch (pr mode, spec §2) ------------------------------------
//
// A `pr` run merges into a branch of its own, `backlog/run-<YYYY-MM-DD>-<n>`, and ends by opening one PR from it into the
// target `--base` named. The name sits under `backlog/` beside the item branches and cannot collide with one: an item id
// is a bare number or `<section>-<n>`, and no section is called `run`.

/**
 * The machine's LOCAL calendar date as `YYYY-MM-DD`. Local rather than UTC because the date is for the person reading a
 * branch list, and a run started at 01:00 in Belgrade belongs to that day, not the one UTC is still on. Read from the
 * `Date` getters, which follow `TZ`, and from nothing else — a `toISOString().slice(0, 10)` here would be the UTC date
 * wearing a local name. Exported for its unit case; `mintRunBranch` is its only caller.
 */
export function localDate(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The next free run branch name for `date`, given every branch name already in use (local and remote alike, as short
 * names — `backlog/run-…`, no `refs/heads/`). Pure, so the numbering rule has a test that needs no repository.
 *
 * Only a name matching `^backlog/run-<date>-\d+$` counts: a hand-made `…-wip` beside a real run branch, another day's
 * run, or a longer name that merely contains the shape is not a number this mint has to step over. The answer is the
 * highest number in use plus one, never the first gap — a gap is most likely a run branch somebody deleted after its PR
 * landed, and handing its number to a second run the same day would give two different PRs one head-branch name in
 * GitHub's history.
 */
export function nextRunBranchName(date, existing) {
  const shape = new RegExp(`^backlog/run-${date.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`);
  let highest = 0;
  for (const name of existing) {
    const m = shape.exec(name);
    if (m !== null) highest = Math.max(highest, Number(m[1]));
  }
  return `backlog/run-${date}-${highest + 1}`;
}

// Long enough for a slow VPN round trip, short enough that an `init` on a train does not sit there for git's own
// connect timeout (which over ssh can be minutes) before falling back.
const LS_REMOTE_TIMEOUT_MS = 15_000;

/**
 * The mint's one network call, as `spawnSync` arguments — split out so a unit case can pin the `timeout` without
 * waiting on a network. HEAD-independent and repo-wide, so correct from the project root. The pattern is matched by git
 * against the tail of each ref, so it may also return a `refs/heads/x/backlog/run-…`; `nextRunBranchName`'s anchored
 * shape is what discards that.
 *
 * `GIT_TERMINAL_PROMPT=0` because an `origin` that wants credentials would otherwise prompt on the terminal of a
 * hand-run `init`, for a read that has a perfectly good fallback; with it, git fails at once and the fallback runs.
 */
export function runBranchLsRemote(projectRoot, date) {
  return {
    args: ['-C', projectRoot, 'ls-remote', '--heads', 'origin', `backlog/run-${date}-*`],
    options: { encoding: 'utf8', timeout: LS_REMOTE_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }
  };
}

/**
 * Mints the run branch and creates it at `target`'s tip; returns its name. `init`'s LAST git write before the run file,
 * and called only after every refusal `init` can make — so a refused `init` leaves no branch, and a branch exists only
 * for an `init` that passed every check. (If that write then fails the empty branch stays behind; it is
 * harmless, and the next mint steps over its number.)
 *
 * The numbers in use are read from local refs AND from `origin`, because a tracker project is multi-machine by
 * definition and two machines starting a run the same day must not mint one name — the second one's first push would be
 * rejected and its item parked. The remote read is best-effort: ANY non-zero or timed-out `ls-remote` (no `origin`,
 * offline, an `origin` path that does not exist, auth) falls back to local refs with one stderr line saying so. It keys
 * on the call failing, never on "no origin configured", because the failure modes worth falling back from are the ones a
 * config check cannot see.
 *
 * Every git call here is HEAD-independent (bug-38): `for-each-ref` over a ref prefix, `ls-remote`, and `branch` with an
 * explicit start point. The start point is `refs/heads/<target>`, fully qualified, so a tag that happens to share the
 * branch's name cannot be what the run branch is cut from; and `--no-track`, so a user's `branch.autoSetupMerge=always`
 * cannot give the run branch `main` as its upstream, which would aim a later bare `pull` in the base tree at the target.
 */
function mintRunBranch(projectRoot, target) {
  const date = localDate();
  const names = [];

  const local = runBounded('git', ['-C', projectRoot, 'for-each-ref', '--format=%(refname)', 'refs/heads/backlog/'], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (local.status !== 0) {
    throw new OrchestrateError(
      `git for-each-ref failed in ${projectRoot} while minting the run branch. Nothing was written. git said: ${(local.stderr || '').trim()}`,
      1
    );
  }
  for (const line of local.stdout.split('\n')) {
    if (line.startsWith('refs/heads/')) names.push(line.slice('refs/heads/'.length));
  }

  const { args, options } = runBranchLsRemote(projectRoot, date);
  const remote = runBounded('git', args, options, { timeoutAsResult: true });
  if (remote.status === 0) {
    for (const line of remote.stdout.split('\n')) {
      const ref = line.split('\t')[1];
      if (ref !== undefined && ref.startsWith('refs/heads/')) names.push(ref.slice('refs/heads/'.length));
    }
  } else {
    const why = remote.timedOut !== null ? `timed out after ${LS_REMOTE_TIMEOUT_MS} ms` : `exit ${remote.status ?? remote.signal}`;
    console.error(
      `warning: git ls-remote origin failed (${why}) — minting the run branch from local refs only, so a run another machine started today may hold the same name`
    );
  }

  const name = nextRunBranchName(date, names);
  const created = runBounded('git', ['-C', projectRoot, 'branch', '--no-track', name, `refs/heads/${target}`], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (created.status !== 0) {
    throw new OrchestrateError(
      `could not create the run branch ${name} at ${target} in ${projectRoot}. Nothing was written. git said: ${(created.stderr || created.stdout || '').trim()}`,
      1
    );
  }
  return name;
}

// --- commands ----------------------------------------------------------
// Each cmdXxx function is the CLI's own contract for one command: parse
// this command's flags, validate everything that can be validated before
// touching disk, then do the one thing this command does. `main` (bottom of
// file) is deliberately thin — a plain command-name dispatch plus one
// try/catch around all of them — rather than backlog.mjs's inline-per-
// command style, so the contract for "what does `stage` do" lives entirely
// inside cmdStage and not spread across a bigger switch.

const INIT_USAGE =
  'usage: orchestrate.mjs init --project <abs path> [--ids a,b,c] [--max N] [--base <ref>] [--merge-mode <merge|branch|pr>] [--question-mode <decide|park>] [--fix-loops <1-6>] [--review-config <json>]';

function cmdInit(argv) {
  let project;
  let idsArg;
  let maxArg;
  // Defaulted at the flag rather than left undefined for buildGatedQueue to
  // fill in, so that an ABSENT `--base` and an EXPLICIT one are the same value
  // by the time anything reads it. `--base ''` is no longer the "resolves to
  // nothing and takes the fallback" case this comment used to describe: since
  // task-44 the base is merged into, not merely read at, so `assertUsableBase`
  // below refuses `''` outright (exit 1, nothing written) rather than letting
  // it silently mean `main`. The server never sends that value — it treats an
  // empty `base` in a request as absent and appends no flag at all — so the
  // refusal is aimed at a hand call, which is exactly the caller that benefits
  // from being told its flag had no argument.
  let base = BASE_REF_DEFAULT;
  // Same reasoning as `base` above: defaulted right here so an absent flag
  // reads as the literal value 'merge' everywhere below rather than as
  // undefined needing its own fallback later — and so this run's very
  // first `mergeMode`/`mergeModeEffective` pair is byte-identical to a run
  // started before this flag existed at all (design §2.5: "a new key must
  // not silently change the behaviour of a board that has been working for
  // a fortnight").
  let mergeMode = 'merge';
  // Same defaulting reasoning as `mergeMode` directly above, with the
  // default inverted: 'park' is what every run did before this flag
  // existed, so an absent flag has to read as the literal 'park' here for a
  // board that has been working for a fortnight to keep behaving the way it
  // always has.
  let questionMode = 'park';
  // Held as text until the check below: `undefined` from a flag with no value has to stay distinguishable from a flag that was never given, so the default is
  // spelled here in the flag's own form instead of being filled in afterwards.
  let fixLoopsArg = String(FIX_LOOP_LIMIT_DEFAULT);
  // NOT defaulted, unlike the four above: an absent flag leaves `reviewConfig` off the run file altogether, which is how SKILL.md §7 and the board tell a
  // run begun before the reviewer config existed (review on the defaults, show `Reviewer: default`) from one that recorded its config.
  let reviewConfigArg;
  let reviewConfigGiven = false;
  refuseBareNarrowingFlag(argv, INIT_USAGE);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--project') project = argv[++i];
    else if (argv[i] === '--ids') idsArg = argv[++i];
    else if (argv[i] === '--max') maxArg = argv[++i];
    else if (argv[i] === '--base') base = argv[++i];
    else if (argv[i] === '--merge-mode') mergeMode = argv[++i];
    else if (argv[i] === '--question-mode') questionMode = argv[++i];
    else if (argv[i] === '--fix-loops') fixLoopsArg = argv[++i];
    else if (argv[i] === '--review-config') {
      reviewConfigGiven = true;
      reviewConfigArg = argv[++i];
    } else throw new OrchestrateError(`unknown argument: ${argv[i]}\n${INIT_USAGE}`, 1);
  }

  // Validated before anything else touches disk: an unusable --project is a
  // shape problem with the call itself, and init must write nothing at all
  // when it refuses (same "validate first, mutate last" order backlog.mjs
  // uses for its own section/--from checks). Absolute, specifically,
  // because the project key downstream (projectDir/encodeURIComponent) and
  // every other command's cwd-based resolveProjectRoot() must agree on
  // exactly the same string — a relative path here would key a run under a
  // string no other command could ever reproduce from its own cwd.
  if (!project || !path.isAbsolute(project)) {
    throw new OrchestrateError(INIT_USAGE, 1);
  }

  // The same worktree refusal resolveProjectRoot applies to a cwd-derived
  // root, applied here to the `--project`-derived one — bug-2's second
  // entry point. init never walks up from cwd, so
  // without this a worktree path handed straight to `--project` would key a
  // run under a directory nothing else ever reads, and every subsequent
  // command (correctly resolving the real project root) would report exit 3
  // for a run that was written successfully. Checked here, before --max is
  // even parsed, so the "nothing written when init refuses" guarantee holds.
  const projectWorktree = linkedWorktreeInfo(project);
  if (projectWorktree) refuseLinkedWorktree(projectWorktree);

  // Validated in this SAME block, immediately after the two checks above —
  // the task-3 brief pins this exact ordering, and the reason is the same
  // "validate first, mutate last" guarantee those two already give: a
  // caller cannot tell from the outside whether --merge-mode was checked
  // before or after --project, but a bug that checked it AFTER
  // buildGatedQueue (which does real filesystem/git work) could leave a
  // half-built queue's side effects behind an eventual throw. An
  // unrecognized --merge-mode is a shape problem with the call itself,
  // exactly like a non-absolute --project or a linked-worktree --project,
  // so it is refused the same way: exit 1, nothing written. Checked
  // against MERGE_MODES rather than `mergeMode !== 'merge' && mergeMode
  // !== 'branch'` for the "one copy of the vocabulary" reason that
  // constant's own comment gives.
  if (!MERGE_MODES.includes(mergeMode)) {
    throw new OrchestrateError(`--merge-mode must be one of ${MERGE_MODES.join(', ')} (got ${mergeMode === undefined ? 'no value' : mergeMode})`, 1);
  }

  // Spec P3: `pr` is for tracker projects only. A files project has never been pushed by this tool and has no remote ruleset
  // to route a PR around, so the mode would be an opt-in exception to "never pushes a files project" with nothing to gain.
  // The server refuses the same request with a 400 before it spawns anything (`resolveMergeMode`); this is the copy a
  // terminal reaches. Right after the membership test, in the pre-write block, so a refusal archives no done run and
  // mints no branch.
  if (mergeMode === 'pr' && projectSource(project) !== 'github') {
    throw new OrchestrateError(
      `--merge-mode pr needs a tracker project (backlog/source.json with kind "github"): ${project} keeps its items in files. Nothing was written.`,
      1
    );
  }

  // Checked in the same pre-write block, immediately after --merge-mode,
  // and the ordering carries more weight here than the message shape does:
  // cmdInit ARCHIVES any existing run.json before writing the new one, so a
  // validation that ran after that point would destroy a real run's file on
  // behalf of a call that was never going to succeed. Exit 1 with nothing
  // written is the same posture --merge-mode takes, and the `(got no
  // value)` branch is the same one, because a flag whose argv slot does not
  // exist is a different mistake from a flag whose value is misspelled and
  // the caller has to be able to tell them apart.
  if (!QUESTION_MODES.includes(questionMode)) {
    throw new OrchestrateError(
      `--question-mode must be one of ${QUESTION_MODES.join(', ')} (got ${questionMode === undefined ? 'no value' : questionMode})`,
      1
    );
  }

  // Here with the other flags for the reason --question-mode's comment gives: `init` archives the old run before it writes the new one. Never clamped: a clamp
  // would start an unattended run on a limit nobody chose.
  const fixLoopLimit = parseFixLoopLimit(fixLoopsArg);
  if (fixLoopLimit === null) {
    throw new OrchestrateError(
      `--fix-loops must be a whole number from ${FIX_LOOP_LIMIT_MIN} to ${FIX_LOOP_LIMIT_MAX} (got ${fixLoopsArg === undefined ? 'no value' : fixLoopsArg})`,
      1
    );
  }

  // The reviewer config `review.mjs config` printed, recorded so every `scope` of this run — a resumed driver's included — reviews on the models the run
  // began with. Checked here, in the pre-write block, for the reason --question-mode's comment above gives: init archives an existing run before writing.
  // Only "is a JSON object" is checked: `review.mjs scope` validates the members on every use, and this tool imports nothing from another skill's tools,
  // so a member check here would be a third copy of the validator (shared/agent.ts and review.mjs hold the other two) kept in step for nothing.
  let reviewConfig;
  if (reviewConfigGiven) {
    try {
      reviewConfig = reviewConfigArg === undefined ? undefined : JSON.parse(reviewConfigArg);
    } catch {
      reviewConfig = undefined;
    }
    if (reviewConfig === null || typeof reviewConfig !== 'object' || Array.isArray(reviewConfig)) {
      throw new OrchestrateError(
        `--review-config must be a JSON object, as review.mjs config prints it (got ${reviewConfigArg === undefined ? 'no value' : reviewConfigArg})`,
        1
      );
    }
  }

  // task-44, and in this same pre-write block for the reason --question-mode's
  // comment directly above gives in full: cmdInit ARCHIVES any existing
  // run.json before it writes the new one, so a base validated after that
  // point would destroy a real run's file on behalf of a call that was never
  // going to succeed. It goes last because it is the only one of them that
  // runs git — the flag checks above only look at the value they were
  // given — and there is no reason to shell out to git twice before a
  // misspelled --merge-mode has even been caught.
  //
  // Re-checked here rather than trusted from the caller because this tool is
  // driven by hand as well as by POST /api/agents/orchestrate. The endpoint
  // runs its own copy of the same checks (`resolveBase`,
  // agents.service.ts) and that is not redundancy to be collapsed: the
  // endpoint's copy exists to refuse a bad request BEFORE it spawns a headless
  // session, and this one exists because a terminal is not the endpoint.
  assertUsableBase(project, base);

  let maxItems = null;
  if (maxArg !== undefined) {
    const n = Number(maxArg);
    if (!Number.isInteger(n) || n < 0) {
      throw new OrchestrateError(`--max must be a non-negative integer: ${maxArg}`, 1);
    }
    maxItems = n;
  }

  // The queue is built — and, critically, FULLY VALIDATED — before this
  // function does anything to the filesystem: before orchHome()/projectDir
  // are even consulted, before any directory is created, before an
  // existing run.json is read for the lock check, and before that existing
  // run.json is archived away. This ordering fixes a real bug a reviewer
  // reproduced live: with validation done LATER (as an earlier version of
  // this function had it), a bad queue build arriving after a prior `done`
  // run would archive the done run to runs/<runId>.json and THEN throw —
  // leaving the project with no run.json at all. The data wasn't lost (it
  // survived under runs/), but `status` would then wrongly report exit 3
  // ("no run exists"), and a fresh project's `init` would even leave behind
  // a stray empty directory (see writeRunAtomic/archiveStem below, both of
  // which now create their own directories on demand instead of this
  // function pre-creating one). Validating first — today that means
  // buildGatedQueue throwing on an --ids entry this store doesn't have —
  // means a bad call can never destroy or hide state that already existed;
  // the failure is confined to "nothing written," the same guarantee every
  // other error path in this file already gives.
  // task-47, and BEFORE the queue is built rather than after: a queue built
  // from `GET /api/items` is already current, but the WORKTREES this run will
  // cut come from the local base, and every later item merges into it. Still
  // inside the "nothing written" block — the pull moves git state, which is
  // the project's, and writes nothing of this tool's. A files project never
  // reaches this call, which is why the source is asked first.
  if (projectSource(project) === 'github') pullBaseAtInit(project, base);

  const stamp = nowISO();
  // buildGatedQueue is the exact function `plan` (below) calls to preview a
  // run — see its own comment for the ordering/gate/max rules, kept in one
  // place. init deliberately does NOT carry an ungroomed or needs-answers
  // item's reasons/questions into the queue item it writes here: those are
  // a snapshot of the gate at THIS instant, and a run can span hours during
  // which a human might groom the very item this instant found wanting.
  // Baking a stale verdict into run.json would give the orchestrator loop
  // (a later task) no reason to ever look again — so init only uses the
  // gate to decide MEMBERSHIP (excluding whatever --max pushed past the
  // cap) and ORDER, and leaves the per-item gate re-check, right before
  // that item is actually dispatched, to whichever later task drives the
  // loop. Every item that makes the cut starts exactly like every queue
  // item always has: `pending`, via the same makeQueueItem every other
  // caller already uses.
  const gated = buildGatedQueue(project, { ids: parseIdsArg(idsArg), maxItems, base });
  const queue = gated.filter((item) => !item.beyondMax).map((item) => makeQueueItem(item.id, item.title, item.points, stamp));

  const root = orchHome();
  const dir = projectDir(root, project);

  const file = runFilePath(dir);
  let existing = null;
  const fileExists = fs.existsSync(file);
  if (fileExists) {
    try {
      existing = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      // A run.json that exists but doesn't parse is left alone rather than
      // silently clobbered: this tool is the file's only writer, so a
      // corrupt file here was hand-edited or damaged by something outside
      // this tool's control, and overwriting it would destroy whatever
      // diagnostic value it still has for a human sorting out what
      // happened. Reported as a usage-shaped error (code 1: this init call
      // cannot proceed as given) rather than code 4 (lock held) — this is
      // not a running lock refusing a legitimate overwrite, it is a file
      // this tool cannot make sense of at all.
      throw new OrchestrateError(`${file} exists but does not parse as JSON — resolve or remove it by hand before running init again: ${e.message}`, 1);
    }
  }

  // --- the lock: a `status: "running"` run.json is never overwritten by a
  // plain `init`, whether its heartbeat is fresh or stale --------------
  //
  // A FRESH running run is the easy case: another orchestrator invocation
  // (or this same one, re-run by mistake) is actively working this
  // project's queue right now, and a second `init` stomping its run.json
  // out from under it would corrupt live state — lost queue progress, a
  // session id nobody could find again, an item silently re-dispatched
  // into a worktree another process already owns. That case is refused
  // outright, and it must be: there is no way to proceed safely.
  //
  // A STALE running run — `status: "running"` but `updatedAt` older than
  // RUN_STALE_MS — looks, at a glance, like nothing is actually holding it:
  // no live heartbeat suggests no live process. It would be tempting to
  // let plain `init` treat a stale lock as "as good as free" and quietly
  // start over on top of it. That temptation is exactly what this comment
  // exists to head off: a stale `status: "running"` run is not an idle
  // lock, it is the last known state of a run that CRASHED mid-item — a
  // worktree may still exist on disk, a branch may still be checked out, an
  // item's file may still carry a `started:`/`phase:` marker nobody
  // stopped, and the run's own history (which items already merged, which
  // one was mid-review when the process died) exists ONLY in this file.
  // Silently discarding it on the next `init` would bury that crash without
  // a trace: the next run starts from an empty queue as if nothing had ever
  // happened, the orphaned worktree and branch leak forever, and the
  // abandoned marker keeps billing wall-clock time into `execute-elapsed:`
  // until a human notices by hand.
  //
  // So both cases refuse identically at this call site — same exit code,
  // same "nothing is written" guarantee — and only the message differs, to
  // tell whoever is looking at this error which situation they are
  // actually in. Recovering a stale run is deliberately NOT plain `init`'s
  // job: `--resume` (Task 5) reconciles the crashed state against reality
  // (does the worktree still exist, does the branch, is there a dead
  // marker that needs a `backlog.mjs stop` before re-dispatch) and
  // continues the SAME run; `--abort` tears it down cleanly and marks it
  // `aborted`. Naming both by name in the refusal message means the person
  // staring at this error is never left to guess what to do next.
  if (existing && existing.status === 'running') {
    const reason = isFresh(existing.updatedAt)
      ? `a run is already in progress for this project (last heartbeat ${existing.updatedAt})`
      : `this project's run.json is still marked "running" but its last heartbeat (${existing.updatedAt}) is stale — this looks like a crashed run, not an active lock`;
    throw new OrchestrateError(`${reason}. Use \`orchestrate.mjs status\` to inspect it, then --resume or --abort (never plain init) to take it over.`, 4);
  }

  // A file that parses and is no run: `{}`, `[]`, `null`, a run with its `runId` gone. The archive below files a run under its `runId`, so there is nothing to
  // archive it as, and starting over on top of it would destroy what a person could still read in it. The same refusal as a file that does not parse, after the
  // lock so a `running` one keeps its exit 4, and before the mint so nothing is left behind. `OrchestratorService.damagedRunFile` asks the same question before
  // a board launch spawns anything (#1027).
  if (fileExists && !(typeof existing?.runId === 'string' && existing.runId !== '')) {
    throw new OrchestrateError(`${file} is not a run (it has no runId) — resolve or remove it by hand before running init again`, 1);
  }

  // Spec §2 step 4: under `pr` the run's base is a branch minted HERE — after the queue gate above (which read `base`, the
  // target, at the same commit the run branch is about to be cut from) and after the exit-4 check, so no refusal leaves a
  // branch behind; and before the archive below, so a failed mint archives nothing. From here on `base` keeps its one
  // meaning for every later command, "the branch this run merges into", and the target moves to `prTarget`.
  const runBranch = mergeMode === 'pr' ? mintRunBranch(project, base) : null;

  // A non-running existing run (done/aborted/failed/paused) is archived rather
  // than discarded: `runs/<stem>.json` is the only place a finished run's
  // full history survives once run.json itself is about to be replaced, and
  // `runs/<stem>/` beside it is the only place that run's SIDECARS survive
  // once the next run starts writing to the same flat paths — for the
  // newest ARCHIVED_SIDECARS_KEPT (20) runs: older sidecar directories are
  // pruned at the end of this block, while every run file is kept. `pastRuns`
  // (the server payload, Task 8) is a listing of this folder filtered to
  // `.json` — the directory entries are one run's evidence, not runs of
  // their own. By the time execution reaches here, `queue` above has
  // already been built and validated successfully — so none of this can run
  // only to be followed by a throw that leaves the project without any
  // run.json at all. With no run.json there is no run to name, so flat
  // sidecars left by a run that never wrote one are not moved, a deliberate
  // non-goal: `runs/orphan-<new runId>/` would file them under a run that
  // never produced them.
  if (existing) {
    const archiveDir = runsArchiveDir(dir);
    fs.mkdirSync(archiveDir, { recursive: true });
    const stem = archiveStem(archiveDir, existing.runId);
    // Sidecars FIRST, run.json LAST, and the order is the design. A crash
    // between the two leaves the sidecars under `runs/<stem>/` with
    // run.json still flat and still `done` — so the next init resolves the
    // SAME stem (archiveStem checks the .json, which is still free), merges
    // whatever sidecars remain into the directory already there, and
    // completes the rename. Self-repairing. The other order is not:
    // renaming run.json first and crashing leaves `existing === null` next
    // time, so this whole block never runs again and the sidecars are
    // overwritten by the very run that was supposed to preserve them.
    archiveSidecars(dir, path.join(archiveDir, stem));
    fs.renameSync(file, path.join(archiveDir, `${stem}.json`));
    // AFTER the rename, never between the two moves: an interrupted archive
    // (sidecars moved, run.json still flat) is repaired by the next init
    // reusing the same stem, and a prune run mid-repair could remove the
    // very directory that repair is about to complete. Only an init that
    // archived something prunes — the one place a new entry appears.
    pruneArchivedSidecars(archiveDir, ARCHIVED_SIDECARS_KEPT);
  }

  const runId = makeRunId(stamp);
  // Read once for the one field it fills — two reads of one env var for one
  // value is two chances for them to disagree, however small.
  const initDriver = sessionIdentity();
  const newRun = {
    runId,
    project,
    status: 'running',
    startedAt: stamp,
    updatedAt: stamp,
    maxItems,
    // The branch this run gates at, cuts each item worktree from, and merges
    // each finished item into — proved by `assertUsableBase` above to be an
    // existing local branch before this object was built, so every later
    // command can read it without re-checking. Recorded once and never
    // rewritten: unlike `mergeMode` directly below, nothing degrades a base
    // mid-run, because a base that cannot be merged into parks the item and a
    // parked item is already a recorded state with its own detail. See
    // shared/types.ts's OrchestratorRun.base for the fuller rationale this
    // file may not import but still has to uphold byte for byte, and
    // BASE_REF_DEFAULT's own comment for why this is recorded at all when the
    // gate-only version of the flag deliberately was not.
    //
    // Under `pr` it is the minted run branch instead, and what `--base` named is `prTarget` (spec P4): every merge-side
    // reader — the worktree cut, `merge-check`'s base-tree resolution, `cleanup`, the claim's `ClaimRun.base` — already
    // reads `base`, and each does the right thing once `base` names the run branch. Under `merge` and `branch` there is no
    // PR, so `prTarget` is `null` rather than a copy of `base` a reader could mistake for one. `prUrl` is written later,
    // once, by `pr --url`, after the driver has opened the PR.
    base: runBranch ?? base,
    prTarget: runBranch === null ? null : base,
    prUrl: null,
    // What this run was ASKED to do (never rewritten after this line — see
    // the `merge-mode` command below, which only ever moves the EFFECTIVE
    // field) and what it is actually doing right now. The two start equal,
    // by construction, at every init: a run that opens in 'branch' mode
    // chose that from the start, no different from one that will only
    // reach 'branch' later via a denied merge — the note is what tells
    // those two apart in the archive, and it starts null because nothing
    // has diverged yet. See shared/types.ts's OrchestratorRun fields of the
    // same names for the fuller rationale this file may not import but
    // still has to uphold byte for byte.
    mergeMode,
    mergeModeEffective: mergeMode,
    mergeModeNote: null,
    // Written once, here, and never moved by anything — deliberately ONE
    // field where mergeMode above needs three. Nothing degrades or promotes
    // a question mode mid-run the way a denied merge degrades merge->branch,
    // so a `questionModeEffective` beside this would record a divergence
    // that cannot occur and leave every later reader working out which of
    // the two to trust. See shared/types.ts's OrchestratorRun.questionMode
    // for the fuller rationale this file may not import but must uphold byte
    // for byte.
    questionMode,
    // How many fix loops the driver gives each item before it parks it, a number. One field for `questionMode`'s reason: nothing moves it mid-run, and a loop a
    // person asks for past it moves the item's `fixLoops`, not this.
    fixLoopLimit,
    // Absent when init was given no --review-config (spread, never `undefined`, so the key is not written at all): see the flag's parse above.
    ...(reviewConfig === undefined ? {} : { reviewConfig }),
    queue,
    attention: [],
    // bug-19: the initiating session is a driver like any other, stamped from
    // the same `stamp` the run's own clock readings all come from. `null` when
    // this process has no identity to record (a hand-run terminal), which
    // reads as "unclaimed" everywhere the lease is checked — see
    // `runDriver`/`assertDriver` above.
    driver: initDriver === null ? null : { sessionId: initDriver, at: stamp }
  };

  // A new file rather than a change to one, so there is no read here to go stale; the lock is what lets `writeRunAtomic` hold with no exception. When a run was
  // just archived its lock file moved with its sidecars, so nothing is left here to wait for. An `--abort` of the `paused` run this replaces can still lose to
  // it: `init` decided on that run long before this line, and git and the archive moves in between may not run under the lock.
  withRunLock(dir, () => writeRunAtomic(dir, newRun));
  // The plan, published: every item this run will attempt — the queue as
  // built, already cut to `--max` — gets `orchestrator:queued`. AFTER the run
  // file is written, so a label never appears for a run that failed to start,
  // and advisory, so a failed add is a stderr line and `init` still exits 0.
  if (projectSource(project) === 'github') trackerQueueLabel(newRun, queue, true);
  // bug-19: said out loud rather than left to be inferred from a `null` in the
  // file. A run started without an identity can never enforce its own driver
  // lease, and the one place that is worth knowing is here — at the start,
  // where whoever launched it is still watching — not three hours later when a
  // second `--resume` session walks in and nothing refuses it.
  if (newRun.driver === null) {
    console.error('warning: CLAUDE_CODE_SESSION_ID is not set — this run records no driver, so its lease cannot be enforced');
  }
  console.log(JSON.stringify({ runId, dir }));
  return 0;
}

const PLAN_USAGE = 'usage: orchestrate.mjs plan --project <abs path> [--ids a,b,c] [--max N] [--base <ref>] [--json]';

// Previews a run without starting one: the exact queue `init` would build
// for these flags, printed rather than written. This is what lets a human
// (or the board's own launch UI, later) see which items are ready, which
// are ungroomed, and which are flagged with open questions BEFORE
// committing to a run — and what lets `init` itself stay a thin wrapper
// around buildGatedQueue instead of duplicating its own copy of the gate.
function cmdPlan(argv) {
  let project;
  let idsArg;
  let maxArg;
  let base = BASE_REF_DEFAULT;
  let json = false;
  refuseBareNarrowingFlag(argv, PLAN_USAGE);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--project') project = argv[++i];
    else if (argv[i] === '--ids') idsArg = argv[++i];
    else if (argv[i] === '--max') maxArg = argv[++i];
    else if (argv[i] === '--base') base = argv[++i];
    else if (argv[i] === '--json') json = true;
    else throw new OrchestrateError(`unknown argument: ${argv[i]}\n${PLAN_USAGE}`, 1);
  }

  // Same absolute-path requirement as init, for the same reason: whatever
  // this prints must describe the identical project a matching `init` call
  // would act on, and a relative path here could silently mean a different
  // directory than the one a human typing the same string into `init`
  // right after would get.
  if (!project || !path.isAbsolute(project)) {
    throw new OrchestrateError(PLAN_USAGE, 1);
  }

  let maxItems = null;
  if (maxArg !== undefined) {
    const n = Number(maxArg);
    if (!Number.isInteger(n) || n < 0) {
      throw new OrchestrateError(`--max must be a non-negative integer: ${maxArg}`, 1);
    }
    maxItems = n;
  }

  // Side-effect free by construction, not just by convention: everything
  // above is argument validation and everything below is buildGatedQueue's
  // own read-only walk of <project>/backlog — plus, since #322, ONE read of
  // the project's `stale-plans.json` under its run-state directory, which is
  // the only thing this command ever touches there: no `mkdir`, no run file,
  // nothing opened for writing, and an absent or malformed file reads as "no
  // marks". `orchHome()` itself is a pure environment read. That is what lets
  // a caller (a UI's queue preview, or a human sanity-checking a run before
  // committing to it) call this as many times as it wants without ever
  // risking a run's own state. `drift: true` is this caller's alone — `init`
  // builds the same queue without it — and drift never changes a verdict.
  const queue = buildGatedQueue(project, { ids: parseIdsArg(idsArg), maxItems, base, drift: true });

  if (json) {
    console.log(JSON.stringify(queue));
  } else {
    for (const item of queue) {
      // Two independent suffixes that concatenate rather than exclude each
      // other: `--max 0` puts even a hoisted item beyond the cap, and a row
      // that was moved to the front AND will not be dispatched needs to say
      // both. Hoist first, because it explains why this row is where it is.
      const hoist = item.hoisted ? '  (runner fix — hoisted)' : '';
      const flag = item.beyondMax ? '  (beyond --max)' : '';
      console.log(`${item.gate.padEnd(13)} ${item.id}  ${item.title}${hoist}${flag}`);
      for (const reason of item.reasons) console.log(`    - ${reason}`);
      for (const question of item.questions) console.log(`    ? ${question}`);
      // #322: a hint, never a verdict — printed only when there is something
      // to look at, so a clean queue reads exactly as it did before.
      if (item.drift !== undefined && item.drift.status !== 'none') console.log(`    ~ ${driftLine(item.drift)}`);
    }
  }
  return 0;
}

const STAGE_USAGE =
  'usage: orchestrate.mjs stage <itemId> <stage> [--session S] [--pid P] [--worktree W] [--branch B] [--permission-mode M] [--note S] [--fix-loop] [--outcome <file>] [--plan-stale] [--body-hash <sha256>]';

// #322: the hash of the plan a stale-plan mark is filed against — read from
// the same bytes the gate will read it from next time, so the mark matches on
// the very next `plan`/`init` and on nothing a re-groom produces. Files: the
// item at the run's `<base>` through `blobReaderAt` (the working copy when no
// git view exists, which is the gate's own fallback). Tracker: the issue body
// from the API, as `trackerCandidates` reads it. Throws exit `1` (files) or
// `9` (tracker) for an item it cannot read, BEFORE `cmdStage` writes anything.
function currentPlanHash(run, itemId) {
  if (projectSource(run.project) === 'github') {
    const item = trackerIndexItems(run.project).find((it) => String(it.id).replace(/^#/, '') === itemId);
    if (item === undefined) throw new OrchestrateError(`--plan-stale: no open item ${itemId} in the tracker cache to hash the plan of`, 1);
    const body = apiCall('GET', `/api/items/body?path=${encodeURIComponent(item.path)}`);
    if (!body.ok) throw new OrchestrateError(apiErrorText(body, `GET /api/items/body was refused for ${item.path}`), EXIT_API_REFUSED);
    return planHash(planSection(typeof body.data === 'string' ? body.data : '', item.section) ?? '');
  }
  const found = findItemFilePath(run.project, itemId);
  if (found === null) throw new OrchestrateError(`--plan-stale: no item file for ${itemId} under ${run.project}/backlog to hash the plan of`, 1);
  const readBlob = blobReaderAt(run.project, run.base ?? BASE_REF_DEFAULT);
  const relPath = path.relative(run.project, found.path).split(path.sep).join('/');
  const text = (readBlob === null ? null : readBlob(relPath)) ?? fs.readFileSync(found.path, 'utf8');
  return planHash(planSection(parseItemForGate(text).body, found.section) ?? '');
}

// `out` is where the one-line result goes. `merge-check` composes this command and prints a verdict of its own, so it
// passes a no-op; every other caller takes the default and the output is byte-identical to what it always was.
function cmdStage(argv, out = console.log) {
  const itemId = argv[0];
  const stage = argv[1];
  let session;
  // bug-39: the dispatched child's process id, written through the same
  // `applyQueueItemFields` path `--session` uses. §4's dispatch already
  // records this number into `logs/<id>.pid` for `watch --pid`; this is that
  // same number put where `status --json` and a person reading the run can
  // see it.
  //
  // bug-43 demoted this from the only address an abort has to the SECOND copy
  // of one: `cmdAbort` now resolves a pid through `resolveItemPid`, which
  // reads `dispatchPidPath` first and falls back to this field. It had to,
  // because the stop gate above refuses THIS call — so the field stays null
  // for exactly the run a force stop exists to clean up. Do not restore any
  // claim that `logs/` is a place nothing reads.
  let pidArg;
  let worktree;
  let branch;
  let note;
  let permissionMode;
  // task-47: the Outcome text that becomes the issue's closing comment.
  // Required by `stage <n> merged` in a tracker project and refused in a files
  // one — a files item's Outcome is already in the item file the branch
  // carries, and there is no timeline to post it to.
  let outcomeFile;
  // #887: the `bodyHash` the gate printed for this item. Read by `preflight` in a tracker project and by nothing else — anywhere else there is no record to
  // tie to a body, so it is ignored there rather than refused.
  let gatedHash;
  // The two valueless flags on this command: neither consumes an argv slot,
  // so neither does the `argv[++i]` step the others all take.
  let fixLoop = false;
  // #322: also file a stale-plan mark for this item. `ungroomed` only, and it
  // takes no `--note`: the marker line is the SESSION's prose, and prose this
  // run did not compose never rides a command line (bug-31's rule — one
  // apostrophe or backtick in it and the driver's shell call breaks or runs
  // something). So the tool re-reads the line itself, from the Outcome
  // `inspect` read, and that line becomes both the note and the mark's detail.
  let planStale = false;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--session') session = argv[++i];
    else if (argv[i] === '--pid') pidArg = argv[++i];
    else if (argv[i] === '--worktree') worktree = argv[++i];
    else if (argv[i] === '--branch') branch = argv[++i];
    else if (argv[i] === '--permission-mode') permissionMode = argv[++i];
    else if (argv[i] === '--note') note = argv[++i];
    else if (argv[i] === '--outcome') outcomeFile = argv[++i];
    else if (argv[i] === '--body-hash') gatedHash = argv[++i];
    else if (argv[i] === '--fix-loop') fixLoop = true;
    else if (argv[i] === '--plan-stale') planStale = true;
  }

  if (!itemId || !stage) {
    throw new OrchestrateError(STAGE_USAGE, 1);
  }
  // Validated before the run is even read: an unrecognized stage name is a
  // problem with the command line itself, independent of whether a run
  // exists at all, so it is refused the same way regardless of run state.
  if (!RUN_STAGES.includes(stage)) {
    throw new OrchestrateError(`unknown stage: ${stage} (expected one of ${RUN_STAGES.join(', ')})`, 1);
  }
  // Same place and the same reason: which stage a flag belongs to is a fact
  // about the command line. Only `ungroomed` — the stage that already means
  // "this item wants a groom pass" — and never anything a mark would contradict.
  if (planStale && stage !== 'ungroomed') {
    throw new OrchestrateError(`--plan-stale is only for \`stage <id> ungroomed\` — got '${stage}'. Nothing was written.`, 1);
  }
  if (planStale && note !== undefined) {
    throw new OrchestrateError("--plan-stale takes no --note — the tool reads the Outcome's `Plan no longer holds:` line itself. Nothing was written.", 1);
  }
  // Validated here, beside the stage name and before the run is read, for the
  // same reason: a malformed `--pid` is a problem with this call. Refused
  // rather than dropped, because the one thing worse than no recorded pid is
  // a WRONG one — `cmdAbort` signals what it finds here, and a number that
  // came from a typo names somebody else's process.
  let pid;
  if (pidArg !== undefined) {
    pid = Number(pidArg);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new OrchestrateError(`--pid must be a positive integer: ${pidArg}`, 1);
    }
  }

  const root = resolveProjectRoot();
  const dir = projectDir(orchHome(), root);
  const seen = readRun(dir);
  assertDriver(seen);

  // Design §3: enforcement lives in the TOOL, not in SKILL.md's prose — a
  // prose reminder has to survive several hundred turns of a headless
  // session re-reading its own body across a whole run, and a tool refusal
  // does not drift the way prose can. A branch-mode run has already
  // decided `main` is never touched this run (see `mergeModeEffective`'s
  // own comment on the run skeleton above), so `stage <id> merged` — the
  // literal shape of "an item just landed on main" — cannot be allowed to
  // write that lie into the run file, no matter what called it or why.
  // Checked here: after the stage name itself is validated (a bad stage
  // string is a problem with THIS call regardless of run state, see the
  // comment above) but before the queue item is touched at all, so a
  // refusal leaves run.json byte-identical, exactly like every other exit-1
  // path in this function. The converse is deliberately NOT enforced:
  // `stage <id> branched` stays legal under `merge` mode too, because that
  // is precisely what a merge denied mid-queue degrades an item to (design
  // §5.2) — see the `merge-mode` command below for the run-level half of
  // that same degrade.
  if (stage === 'merged' && seen.mergeModeEffective === 'branch') {
    throw new OrchestrateError(
      `this run's merge mode is 'branch' — an item cannot be staged 'merged' under branch mode. Use \`stage ${itemId} branched\` instead.`,
      1
    );
  }

  const seenItem = findQueueItem(seen, itemId);

  // task-17's dispatch gate, in the tool for the same reason the branch-mode
  // `merged` refusal one screen up is: SKILL.md is re-read on every one of a
  // run's several hundred turns and prose drifts across them; an exit code
  // does not.
  //
  // Exactly two stages, and exactly when the call STARTS work on an item:
  //
  //   - `preflight` and `dispatched` are the two calls that START work on an
  //     item — the first creates the worktree, the second spawns the child.
  //     Every stage past them describes an item already in flight, and
  //     refusing one of those would strand half-finished work in a worktree
  //     nobody is coming back to. "Stop at the next item boundary" is
  //     precisely the boundary these two calls sit on.
  //   - The item's CURRENT stage says whether the call starts anything.
  //     `preflight` does from every stage but itself. `dispatched` does from
  //     every stage outside `IN_FLIGHT_STAGES`: at `dispatched` the call
  //     records a session id or a pid (§4), and from `inspecting` on it is a
  //     §5 retry (#1121). Neither may be refused: there would then be a live
  //     `claude -p` process the run file has no id for — strictly worse than
  //     letting the item run to its own end, which is what the run does
  //     before it finishes paused. Not keyed on `--pid`, because a retry with
  //     no session to resume stages `dispatched --worktree` before its child
  //     exists.
  //
  // Placed after `findQueueItem` (the gate needs the item's current stage)
  // and before `applyQueueItemFields`, so a refusal leaves run.json
  // byte-identical like every other refusal in this function.
  //
  // bug-39 reads the control file ONCE here and asks it two disjoint
  // questions, in the order of how wide each refusal is.
  const control = readPauseRequest(seen.project);

  // The STOP gate, and it is deliberately wider than the pause gate below in
  // both dimensions: every stage, and every call rather than only one that
  // starts work. A stop is allowed to abandon a half-finished worktree —
  // that is the whole difference between it and a pause — and `abort`'s
  // existing marker-preservation rule is what keeps that safe: an item whose
  // worktree still carries an in-progress `phase:` marker is LEFT IN PLACE
  // with an `attention` entry naming it, rather than force-removed.
  //
  // It exempts no item in flight either, and bug-43 replaced the
  // reason rather than narrowing the gate. The original reason was that under
  // a stop the child "is about to be killed by `watch` (or is already gone)"
  // — false, and the falsification is the whole of bug-43: `watch` kills the
  // child only while a live driver is polling it, and a force stop exists
  // precisely for the run whose driver is not. What holds now is that the
  // re-stamp this refuses is no longer load-bearing: the pid a killed child
  // needs to be reachable by reaches `abort` through `<dir>/logs/<id>.pid`
  // (`resolveItemPid`), written before this call and surviving its refusal,
  // so refusing it costs a field on the run file rather than the child's
  // address. Narrowing the gate to exempt a re-stamp was considered and
  // declined: it would only help the driver that survives long enough to make
  // the call, which is the less dangerous half, at the cost of a hole in a
  // rule currently stated in one sentence.
  if (stopRequestEffective(control, seen)) {
    throw new OrchestrateError(
      `a stop was requested for this run — ${itemId} is not being staged '${stage}'. Nothing was written. End the run with \`--abort\` (\`references/stopping.md\`, "Stopping").`,
      EXIT_STOP_REQUESTED
    );
  }

  const startsWork = stage === 'preflight' ? seenItem.stage !== 'preflight' : stage === 'dispatched' && !IN_FLIGHT_STAGES.has(seenItem.stage);
  if (startsWork && pauseRequestEffective(control, seen)) {
    throw new OrchestrateError(
      `a pause was requested for this run — ${itemId} is not being staged '${stage}'. Nothing was written. Finish the run with \`finish --status paused\` (\`references/stopping.md\`, "Pausing").`,
      6
    );
  }

  /* --- task-47: the claim, in tracker mode only -------------------------
     Everything from here to `applyQueueItemFields` is skipped outright for a
     files project — `projectSource` is asked once, off the committed marker,
     and O-1 pins that a files run makes no request on any stage. */
  const tracker = projectSource(seen.project) === 'github';

  // `--outcome` belongs to exactly one (mode, stage) pair, and both halves of
  // that are refused here — before the queue item is touched, so a refusal
  // leaves run.json byte-identical like every other exit 1 in this function.
  if (outcomeFile !== undefined && !(tracker && stage === 'merged')) {
    throw new OrchestrateError('--outcome is only for `stage <id> merged` in a tracker project — a files item carries its Outcome in the item file', 1);
  }
  if (tracker && stage === 'merged' && outcomeFile === undefined) {
    throw new OrchestrateError(
      'a tracker item is closed by `stage <id> merged --outcome <file>` — the file becomes the issue-s closing comment, and there is no item file carrying it',
      1
    );
  }

  // What a claim taken here adds to the item, applied with everything else in the one write below.
  let newClaim;
  let newClaimBilled;

  /* **`preflight` is where a tracker run takes the issue**, before the
     worktree exists and before anything is spent on the item. On a TRANSITION
     only, as the pause gate above treats `preflight`: a re-stamp of a stage
     the item already occupies must not post a second claim comment on an
     issue this run already holds. */
  /* **Leaving `parked` re-claims** (#250), because parking RELEASED the
     claim — `parked` is in `CLAIM_RELEASE_STAGES` — and a parked item is
     carried forward by hand once its cause is fixed, often after the run has
     finished. Neither of the other two claim sites sees that path: the one
     above is `preflight`'s transition, and `cmdClaim` (`--resume`) skips every
     item in a release stage. Without this the item ran review and
     verification on an issue whose only claim was released, every heartbeat
     refused, and another machine free to take it. Same transition-only rule
     and same won/held/throw handling as `preflight`; a move from `parked` to
     another release stage holds nothing, so claims nothing. */
  const leavingParked = seenItem.stage === 'parked' && !CLAIM_RELEASE_STAGES.has(stage);
  // The same for a `needs-answers` item whose claim a resume did not take back (`stopHandedOver`): work must not go on under no claim. One that still has its
  // claim holds the issue already.
  const unclaimed = seenItem.claim === undefined || seenItem.claim.handedOver === true;
  const leavingUnclaimedStop =
    seenItem.stage === 'needs-answers' && unclaimed && stage !== 'needs-answers' && !CLAIM_RELEASE_STAGES.has(stage);
  /* **A stop for a person claims too**, when this run never claimed the item: a parked leftover or an unanswered question is staged straight from
     `pending`. The hold every later run, tick and execute reads is derived from the claim comment, so a stop that leaves none holds nothing, and the next
     run stops on the same decision again. Holding no claim is the whole condition — a claimed item's stop is already on its comment, and a handed-over
     claim can take no more writes — and an item whose claim was refused at `preflight` and is then parked gets its one retry here. */
  const stopping = stage === 'parked' || stage === 'needs-answers';
  if (tracker && ((stage === 'preflight' && seenItem.stage !== stage) || leavingParked || leavingUnclaimedStop || (stopping && unclaimed))) {
    let claimed = null;
    try {
      claimed = trackerClaim(seen, seenItem);
    } catch (e) {
      /* A stop must never fail because the tracker does: an item left `pending` would be dispatched next, on the very question the driver stopped for. So
         the stage is written as asked and the line says what is missing. Any other stage lets this through to exit `9`, because it is about to spend work on
         an item it does not know it holds. */
      if (!stopping || !(e instanceof OrchestrateError)) throw e;
      // An item that was parked before has a released claim, and the hold that one left is still there; it only says the older thing.
      const consequence =
        unclaimed
          ? 'without a claim, so this stop puts no hold on the issue for later runs'
          : 'without a new claim, so the issue still shows the stop before this one';
      console.error(`${itemId} is staged '${stage}' ${consequence}: ${e.message}`);
    }
    if (claimed !== null && !claimed.won) {
      /* Another holder has it. The item is SKIPPED and the loop moves on, exit
         `0` — a refusal here is information about the world, not a failure of
         this call. This is the one place a `stage` command writes a stage
         other than the one it was given, and it says so in the note. An item
         leaving `parked`, or being stopped, can already have a worktree and a
         branch, which this leaves in place and names, so whoever reads the
         skip knows what is still on disk. */
      const kept = [seenItem.worktree ?? worktree, seenItem.branch ?? branch].filter((v) => typeof v === 'string' && v !== '');
      const note = (leavingParked || leavingUnclaimedStop || stopping) && kept.length > 0 ? `${claimed.note}; left in place: ${kept.join(', ')}` : claimed.note;
      const skipped = mutateRun(dir, (current) => {
        applyQueueItemFields(findQueueItem(current, itemId), { stage: 'skipped', note });
        current.updatedAt = nowISO();
      });
      // Out of this run's plan, so off the label. Usually a no-op the route
      // answers 200 for: the winner's claim already removed it (§3.3).
      trackerQueueLabel(skipped, [findQueueItem(skipped, itemId)], false);
      out(JSON.stringify({ id: itemId, stage: 'skipped', note }));
      return 0;
    }
    if (claimed !== null) newClaim = { commentId: claimed.commentId };
    /* #267: what the new claim's seed already carries of this item's spend. The server seeds a claim from the newest claim's counters, which on leaving
       `parked` are the ones the park's release wrote — this item's `usage` as it stood then — so the release that ends this claim must bill only what
       comes after. Recorded on every claim this command takes, so a second park and re-claim moves it forward rather than keeping the first. Only
       here and never in `cmdClaim`: a resumed driver's re-claim takes over a claim that was never released, whose seed has billed none of it. Nor for a
       claim that was not taken, or for one taken by an item with no claim before it, or one that was handed over: that seed is another session's bill, so this
       item's spend is still unbilled in it. */
    if (claimed !== null && !unclaimed && seenItem.usage !== undefined && seenItem.usage.length > 0) newClaimBilled = usageTotals(seenItem.usage);
  }

  /* **`merged` closes the issue, and it happens BEFORE the stage is written.**
     The order is the design (Decision 3 of the item's plan): the tool cannot
     see the push, so SKILL.md calls this only after the push succeeded, and
     the close is tied to the stage rather than to the merge. A failure throws
     exit `9` with nothing written — see `trackerClose` for why this one
     refusal is fatal where the heartbeat's and the release's are not. */
  let mergedCounters;
  if (tracker && stage === 'merged') {
    let outcome;
    try {
      outcome = fs.readFileSync(outcomeFile, 'utf8');
    } catch (e) {
      throw new OrchestrateError(`--outcome ${outcomeFile}: could not be read (${e.message})`, 1);
    }
    // Read before the close, so this path's three requests go out as
    // `GET claim`, `state`, `release` — see `trackerRelease` for why.
    mergedCounters = claimCountersFor(seen, seenItem);
    // #1022: under `pr` the landing is recorded before the close is asked for. This call comes after the push, so the work is on the run branch now whatever
    // the request answers, while the stage is written only after it: a close that landed without its answer, or an abort that took the lease meanwhile, would
    // leave a closed issue on an item nothing counts as owed to the PR. `updatedAt` stays, since this is not the write the command is for.
    if (seen.mergeMode === 'pr') {
      mutateRun(dir, (current) => {
        findQueueItem(current, itemId).landedAt = nowISO();
      });
    }
    trackerClose(seen, seenItem, outcome);
  }

  // #322: the marker and the mark's hash are both read BEFORE the run file is
  // written — an Outcome with no marker line, or an item whose plan cannot be
  // read, refuses here with nothing written — and the mark itself is filed
  // right after it, so a stop or pause refusal above never leaves a mark
  // behind for a stage that was not recorded.
  let staleMark = null;
  if (planStale) {
    const marker = planStaleLine(readItemOutcome(dir, root, seen, seenItem).text);
    if (marker === null) {
      throw new OrchestrateError(
        `${itemId}'s Outcome does not open with a \`${PLAN_STALE_PREFIX}\` line — \`inspect ${itemId}\` reports planStale null, ` +
          'so there is no mark to file. Nothing was written.',
        1
      );
    }
    note = marker;
    staleMark = { planHash: currentPlanHash(seen, itemId), detail: marker.slice(PLAN_STALE_PREFIX.length).trim() || marker, runId: seen.runId, at: nowISO() };
  }

  // Everything above decided; the change itself is applied here, to a fresh read under the run lock (#951). A review's `keepalive` writes this same file beside
  // this command, and between the first read and here lie git reads, an Outcome file and, on a tracker project, a claim or a close — so writing that first read
  // back would undo whatever landed meanwhile. The lock cannot cover the whole command for the same reason: `mutateRun` allows no request and no subprocess
  // under it. `fixLoops` is counted inside for the same reason `claim` is applied inside: the count that matters is the one on disk now.
  let item;
  const run = mutateRun(dir, (current) => {
    item = findQueueItem(current, itemId);
    if (newClaim !== undefined) item.claim = newClaim;
    if (newClaimBilled !== undefined) item.claimBilled = newClaimBilled;
    applyQueueItemFields(item, { stage, session, pid, worktree, branch, note, permissionMode, fixLoop });
    // #628: a new session id is the continuation the usage limit was waiting for (references/usage-limit.md re-stages with `--session` once the
    // transcript names it), so the item's `limit` stamp ends here. Here and not in applyQueueItemFields: `watch` writes a session id through that
    // function on every tick that first reads one, and the stamp must survive the watch that RECORDED it.
    if (session !== undefined) delete item.limit;
    current.updatedAt = nowISO();
  });
  if (staleMark !== null) writeStalePlanMark(dir, itemId, staleMark);

  /* The claim's two ends, after the run file is written so that what is
     published is what this machine actually recorded. A terminal stage
     releases — with this run's bill — and every other stage publishes the
     item's state. Both are best-effort; neither can fail this command. */
  if (tracker) {
    if (CLAIM_RELEASE_STAGES.has(stage)) trackerRelease(run, item, stage, mergedCounters);
    else trackerHeartbeat(run, item);
    // bug-253: what the gate saw, recorded before any session is spent on the
    // item. On a re-stamp too (#887): the hash, not the transition, is what
    // keeps a body edited since out of the record, and a bare re-stamp takes
    // the record away rather than leaving one nothing vouches for.
    if (stage === 'preflight') recordGateDoneWhen(dir, run, itemId, gatedHash);
    // An item that leaves the plan WITHOUT ever being claimed — `skipped` or
    // `ungroomed` by the driver before `preflight` — takes its label off now
    // rather than carrying it until `finish`. A claimed item needs nothing:
    // the claim swap already removed it.
    if (CLAIM_RELEASE_STAGES.has(stage) && item.claim === undefined) trackerQueueLabel(run, [item], false);
  }
  // The new count is echoed back only when this call actually incremented it,
  // so the caller enforcing the run's fix-loop limit reads it straight off the
  // command that spent the loop rather than making a second `status --json`
  // round trip (and rather than counting in its own head, which a crash and
  // a `--resume` would reset). The limit goes out beside it, so both halves of
  // that comparison come off one line. A run file without one, begun before the
  // field existed, reads as the default and is not repaired here. Every other
  // stage call keeps the exact two-key line it has always printed.
  out(
    JSON.stringify(
      fixLoop ? { id: itemId, stage, fixLoops: item.fixLoops, fixLoopLimit: run.fixLoopLimit ?? FIX_LOOP_LIMIT_DEFAULT } : { id: itemId, stage }
    )
  );
  return 0;
}

// Records the one degrade design §5.2 allows: a run that started (or was
// previously left) in `merge` mode gives up on merging for the REST of the
// queue, because the evidence this whole feature is built on (§ "Why this
// exists" at the top of the design doc) is that the classifier's verdict on
// an identical merge command is a per-call coin flip — once one merge has
// been denied, retrying merge mode on a later item just repeats the same
// four-hour failure this command exists to head off. `mergeMode` itself
// (what was asked for at `init`) is never touched here; only
// `mergeModeEffective` (what the run is actually doing) and the note move,
// and they always move together — a note with no mode change, or a mode
// change with no note, would both leave the archive unable to answer "why
// did this run stop merging" months later.
//
// The one-way rule (`merge` -> `branch`, never back) is enforced by
// CONSTRUCTION here, not by trusting the caller to only ever ask for the
// right thing: the sole transition this function will ever perform is
// `target === 'branch'` from a `mergeModeEffective` of `merge` or `pr`. A
// `pr` run merges exactly as a `merge` run does — into its run branch rather
// than its target — so a classifier denial degrades it the same way (spec
// §1), and because `mergeMode` keeps `pr` a degraded PR run is still
// recognisably one: finish still opens the PR for what merged before the
// denial.
// Everything else is refused untouched — including trying to move back to
// `merge` (case 9 of the task-3 brief: the downgrade is one-way) AND
// re-recording a downgrade that has already happened. That second refusal
// is deliberate too: `mergeModeNote`'s own contract (shared/types.ts) is
// "set once, at the moment a merge is denied, and never cleared back to
// null afterwards" — letting a second call silently overwrite an existing
// note would erase the very post-mortem detail this field exists to keep.
function cmdMergeMode(argv) {
  const target = argv[0];
  let note;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--note') note = argv[++i];
  }

  // Validated before the run is even read, same "a problem with THIS call"
  // reasoning `stage`'s own unknown-stage check uses: a target outside
  // MERGE_MODES, or a missing --note, is wrong regardless of what run
  // exists. Split into two throws, each naming the half that failed and
  // echoing the value actually received, in the same register cmdInit's own
  // --merge-mode check uses just above (`` `--merge-mode must be one of ...
  // (got ...)` ``) — a single bare usage string here told the reader THAT
  // the call was wrong but not WHICH of the two required pieces of argv was
  // the problem, unlike every other validation failure in this file.
  if (!MERGE_MODES.includes(target)) {
    throw new OrchestrateError(`merge-mode target must be one of ${MERGE_MODES.join(', ')} (got ${target === undefined ? 'no value' : target})`, 1);
  }
  if (note === undefined) {
    throw new OrchestrateError('merge-mode requires --note <text> (got no value)', 1);
  }

  const dir = projectDir(orchHome(), resolveProjectRoot());
  const run = mutateRun(dir, (current) => {
    if (!((current.mergeModeEffective === 'merge' || current.mergeModeEffective === 'pr') && target === 'branch')) {
      throw new OrchestrateError(
        `merge mode cannot move from '${current.mergeModeEffective}' to '${target}' — the only move this command ever allows is merge or pr -> branch, and only once per run`,
        1
      );
    }

    current.mergeModeEffective = target;
    current.mergeModeNote = note;
    current.updatedAt = nowISO();
  });
  console.log(JSON.stringify({ mergeModeEffective: run.mergeModeEffective, mergeModeNote: run.mergeModeNote }));
  return 0;
}

function cmdHeartbeat() {
  const dir = projectDir(orchHome(), resolveProjectRoot());
  const run = mutateRun(dir, (current) => {
    current.updatedAt = nowISO();
  });
  heartbeatHeldClaims(run);
  console.log(run.updatedAt);
  return 0;
}

const ATTENTION_USAGE = 'usage: orchestrate.mjs attention <itemId> --kind <needs-answers|parked|fix-exhausted> --detail <text> [--questions-json <file>]';
const ATTENTION_KINDS = ['needs-answers', 'parked', 'fix-exhausted'];

// Line 1 of an attention COMMENT on a tracker item's issue (task-48). The
// server parses it with `ATTENTION_LINE` (`server/src/tracker/
// attention.ts`) to put the entry on the run another machine sees, and
// this file cannot import that — a plugin skill's `tools/` stands alone — so
// the two agree through a source-reading guard (`test/runs/remote-runs.test.ts`,
// G-1) that substitutes into THIS declaration. Keep it one arrow function
// returning one template literal, or the guard cannot find it.
const ATTENTION_MARKER = (kind, runId) => `<!-- bm:attention kind=${kind} run=${runId} -->`;

// Who the token authenticates as, for the `@mention` that makes a phone buzz,
// or `null` when the API cannot say (no poll yet, no token, API down). Read off
// `GET /api/trackers` rather than asked of GitHub: the token never leaves the
// server, and the server already knows the answer.
function trackerLogin() {
  try {
    const res = apiCall('GET', '/api/trackers');
    if (!res.ok || res.data === null || !Array.isArray(res.data.platforms)) return null;
    const github = res.data.platforms.find((p) => p && p.kind === 'github');
    return github && typeof github.login === 'string' && /^[A-Za-z0-9-]+$/.test(github.login) ? github.login : null;
  } catch {
    return null;
  }
}

/**
 * Post one attention entry as a comment on the item's issue (task-48).
 * Best-effort, exactly like `trackerHeartbeat`: `run.json` already holds the
 * entry, and it is the journal of record, so a failure is one stderr line and
 * never a failure of the command. The comment is what turns the board's strip
 * badge into a phone notification, through the `@mention` — omitted, rather
 * than guessed, when no login is known. Known risk: the token is the user's own,
 * and GitHub may not notify a user of their own mention; the fix for that is a
 * GitHub App identity, not a workaround here.
 */
function trackerAttention(run, itemId, kind, detail) {
  try {
    const login = trackerLogin();
    const body = `${ATTENTION_MARKER(kind, run.runId)}\n\n${login === null ? '' : `@${login} `}${detail}\n`;
    const res = apiCall('POST', '/api/items/comment', { project: claimProjectOf(run), id: claimItemId(itemId), body });
    if (!res.ok) console.error(`attention comment on ${claimItemId(itemId)} was refused: ${apiErrorText(res, 'the API refused it')}`);
  } catch (e) {
    console.error(`attention comment on ${claimItemId(itemId)} could not be sent: ${e.message}`);
  }
}

// `out`: see cmdStage — `merge-check` composes this and prints its own verdict.
// `published`: what the issue's comment says instead of `--detail`, for a park this tool words itself. Only `parkWithTexts` passes one; the driver's own
// `--detail` is written to be published (SKILL.md's rule: its own words, never a quote) and goes out as it is.
function cmdAttention(argv, out = console.log, published = undefined) {
  const itemId = argv[0];
  let kind;
  let detail;
  let questionsJsonFile;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--kind') kind = argv[++i];
    else if (argv[i] === '--detail') detail = argv[++i];
    else if (argv[i] === '--questions-json') questionsJsonFile = argv[++i];
  }

  if (!itemId || !kind || detail === undefined) {
    throw new OrchestrateError(ATTENTION_USAGE, 1);
  }
  if (!ATTENTION_KINDS.includes(kind)) {
    throw new OrchestrateError(`unknown kind: ${kind} (expected one of ${ATTENTION_KINDS.join(', ')})`, 1);
  }

  const dir = projectDir(orchHome(), resolveProjectRoot());
  const seen = readRun(dir);
  assertDriver(seen);
  findQueueItem(seen, itemId);

  // --questions-json only ever means something for kind needs-answers — the
  // field it mirrors onto the queue item (RunQueueItem.questions) is
  // documented as "[] for every other stage," so a --parked or
  // --fix-exhausted call carrying the flag anyway is read and validated
  // (a bad file should still fail loudly) but its content is deliberately
  // never applied — see the `kind === 'needs-answers'` guard below.
  let questions;
  if (questionsJsonFile !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(questionsJsonFile, 'utf8'));
    } catch (e) {
      throw new OrchestrateError(`--questions-json ${questionsJsonFile}: ${e.message}`, 1);
    }
    if (!Array.isArray(parsed) || !parsed.every((q) => typeof q === 'string')) {
      throw new OrchestrateError(`--questions-json must be a JSON array of strings: ${questionsJsonFile}`, 1);
    }
    questions = parsed;
  }

  // Everything above validated this call; only the change itself runs under the run lock, on a fresh read, because a review's `keepalive` writes this same file
  // beside it (#951).
  const run = mutateRun(dir, (current) => {
    current.attention.push({ id: itemId, kind, detail });
    if (kind === 'needs-answers' && questions !== undefined) {
      findQueueItem(current, itemId).questions = questions;
    }
    current.updatedAt = nowISO();
  });
  // AFTER the write, as every tracker publish in this file is: the comment is
  // a copy of an entry this machine has already recorded.
  if (projectSource(run.project) === 'github') trackerAttention(run, itemId, kind, published ?? detail);
  out(JSON.stringify({ id: itemId, kind }));
  return 0;
}

/**
 * Park an item with a detail this TOOL composed, in two texts (#1030).
 *
 * `local` goes to the run file, which is this machine's: it names paths, files and git's own words, because the person at this machine needs them. `published`
 * goes to the comment on the issue, which on a public repository anybody reads. It names the branch, the base, this machine and what a person has to do, and
 * never holds a path, a file name, or a line git or the system printed.
 *
 * Both are required, and this is the one place in the file that may hand `cmdAttention` a detail: with an optional second text a new caller that forgot it
 * would publish its local one, which is the defect this replaced. `orchestrate-merge.test.mjs` fails on any other such call.
 */
export function parkWithTexts(itemId, local, published) {
  for (const text of [local, published]) {
    if (typeof text !== 'string' || text.trim() === '') throw new TypeError('parkWithTexts needs a local and a published text');
  }
  cmdAttention([itemId, '--kind', 'parked', '--detail', local], () => {}, published);
}

/* --- merge-check: the base tree and both merge preconditions ----------------
   SKILL.md §9 used to spell this sequence out as prose for a model to run command by command: find the tree that has
   `<base>` checked out, create one when none does, ask that tree two questions, and park on either "no". It is
   deterministic, so it lives here and the body keeps only the verdict table.

   What it deliberately does NOT do is the merge. `git merge` into the base and every push stay literal Bash calls in
   the body, each its own call — the auto-mode classifier judges the call it sees, and the merge's wording is what the
   §2 probe is byte-identical to. */

const MERGE_CHECK_USAGE = 'usage: orchestrate.mjs merge-check <itemId> [--park-on-overlap]';

// Precondition 1: the base tree must actually have `<base>` checked out. Re-asked here although the scan that chose the
// tree just answered it, because the seconds between the two are enough for the person whose repo this is to switch
// branches. Two failures, one answer: `symbolic-ref` printing another ref, and `symbolic-ref` EXITING NON-ZERO with
// nothing printed (a detached HEAD — mid-rebase, mid-bisect, a tag). The exit status is read, never just the output: an
// empty string compared against `refs/heads/<base>` reads as a mismatch you handled rather than a command that failed.
// A `symbolic-ref` that never answered is a third thing and says so: "a detached HEAD" would send a person to a tree that may be fine.
//
// Returns `null` when the tree is on the base, else the park verdict with the §9 template filled, and `published`, the text for the issue's comment
// (`parkWithTexts`). The template has no wording of its own for a detached HEAD; `<ref>` is filled as "a detached HEAD", which is the defined fill.
//
// Exported because the full command can no longer reach it with a bad tree: `treeHoldingBranch` only matches `branch
// refs/heads/<base>`, so a detached or switched tree is never chosen, and the command creates `_base-<base>` instead.
// What this guards now is the window inside one process, so it is tested directly on a prepared tree.
export function baseTreePrecondition(tree, base, itemId) {
  const head = runBounded('git', ['-C', tree, 'symbolic-ref', 'HEAD'], { encoding: 'utf8', timeout: spawnTimeoutMs() }, { timeoutAsResult: true });
  const byHand = `then merge backlog/${itemId} into ${base} by hand`;
  if (head.timedOut !== null) {
    return {
      verdict: 'park',
      detail: `${head.timedOut} — branch backlog/${itemId} kept for a manual merge`,
      published: `git did not answer in the base checkout on ${hostIdentity()} — find what stalled it, ${byHand}`
    };
  }
  const printed = head.status === 0 ? head.stdout.trim() : null;
  if (printed === `refs/heads/${base}`) return null;
  const ref = printed === null || printed === '' ? 'a detached HEAD' : printed;
  return {
    verdict: 'park',
    detail: `base tree ${tree} is on ${ref}, not refs/heads/${base} — branch backlog/${itemId} kept for a manual merge`,
    published: `the base checkout on ${hostIdentity()} is not on ${base} any more — switch it back, ${byHand}`
  };
}

// `-z` so a path with a newline or a non-ASCII byte comes back as itself rather than quoted, and `--no-renames` so a
// rename reports BOTH names: the merge touches the old path as well as the new one, and a probe that saw only the new
// name would read clean over a staged `git mv`.
function changedPaths(tree, args) {
  const options = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: spawnTimeoutMs() };
  const out = runBounded('git', ['-C', tree, 'diff', '--name-only', '--no-renames', '-z', ...args], options, { timeoutAsResult: true });
  if (out.timedOut !== null) return { error: out.timedOut };
  if (out.status !== 0) return { error: (out.stderr || '').trim().split('\n')[0] || `git diff exited ${out.status}` };
  return { paths: out.stdout.split('\0').filter((p) => p !== '') };
}

function samePath(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

function cmdMergeCheck(argv) {
  const itemId = argv[0];
  let parkOnOverlap = false;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--park-on-overlap') parkOnOverlap = true;
    else throw new OrchestrateError(MERGE_CHECK_USAGE, 1);
  }
  if (!itemId || itemId.startsWith('-')) throw new OrchestrateError(MERGE_CHECK_USAGE, 1);

  // Everything that can refuse for a reason of THIS call does so before the first write, and a stop already on file refuses in `stage merging` (exit `10`)
  // with nothing written. After that every later write of the run file — the `baseTree` record and the two park steps, the attention entry and `stage parked` —
  // is a locked write of its own and can refuse too: exit `7` when the lease moved while git was working, `1` when the lock is not had in time, and `10` from
  // `stage parked` when a stop came in meanwhile. What was written before the refusal stays on file: `merging`, and any `baseTree` and attention entry. A base
  // worktree this call had just created and could not record is named on stderr.
  const root = resolveProjectRoot();
  const dir = projectDir(orchHome(), root);
  const first = readRun(dir);
  assertDriver(first);
  findQueueItem(first, itemId);
  const branch = `backlog/${itemId}`;
  if (!branchExists(root, branch)) {
    throw new OrchestrateError(`merge-check ${itemId}: there is no branch ${branch} in ${root} — nothing to merge. Nothing was written.`, 1);
  }
  const base = first.base ?? BASE_REF_DEFAULT;

  // The same effect as `stage <id> merging`, by construction rather than by copy: it is the same function.
  cmdStage([itemId, 'merging'], () => {});

  // `baseTree` is recorded as soon as it is known, BEFORE the preconditions, so a parked item still leaves §10 the path
  // of a worktree this run created. `created` is true only when this run created that path, and stays true across calls.
  const prior = readRun(dir).baseTree;
  const host = hostIdentity();
  const byHand = `then merge ${branch} into ${base} by hand`;
  const park = (detail, published, baseTree, created) => {
    parkWithTexts(itemId, detail, published);
    cmdStage([itemId, 'parked'], () => {});
    console.log(JSON.stringify({ verdict: 'park', baseTree, created, detail }));
    return 0;
  };

  let tree;
  try {
    tree = treeHoldingBranch(root, base);
  } catch (e) {
    // The scan hit its limit. Not outcome 2: "no tree holds the base" would go on to create one, over a tree that may well hold it. Parked rather than
    // thrown, because the item is already staged `merging` and an error here would leave it there.
    if (!(e instanceof OrchestrateError)) throw e;
    return park(
      `${e.message} — branch ${branch} kept for a manual merge`,
      `git did not say which checkout on ${host} holds ${base} — find what stalled it, ${byHand}`,
      null,
      false
    );
  }
  let created;
  let createdNow = false;
  if (tree !== null) {
    // Outcome 1 — a tree already holds the base. A worktree the person made is theirs, so `created` is only ever
    // carried forward for the very path this run made.
    created = prior !== undefined && prior.created === true && samePath(prior.path, tree);
  } else {
    // Outcome 2 — none does. The name is sanitised because a branch may contain `/`: every character outside
    // `A-Za-z0-9._-` becomes a single `-`. The `_base-` prefix cannot collide with an item worktree (`.worktrees/<id>`,
    // and no minted id begins with `_`).
    const target = path.join(root, '.worktrees', `_base-${base.replace(/[^A-Za-z0-9._-]/g, '-')}`);
    if (fs.existsSync(target)) {
      // Two branches that sanitise to one name, or a leftover from a crashed run on another base. A leftover holding
      // `<base>` itself never gets here: outcome 1 found it. Park rather than guess.
      return park(
        `cannot create the base worktree for ${base}: ${target} already exists and does not hold ${base} — branch ${branch} kept for a manual merge`,
        `a leftover directory on ${host} is where the checkout of ${base} for this merge would go — look at it and remove it, ${byHand}`,
        null,
        false
      );
    }
    // The one short name left on purpose: `worktree add <path> <name>` looks for a BRANCH of that name itself, tag or no tag, and the full ref would detach HEAD.
    const { args: addArgv, options: addOptions } = worktreeAddArgs(root, ['worktree', 'add', target, base]);
    const added = runBounded('git', addArgv, addOptions, { timeoutAsResult: true });
    if (worktreeAddTimedOut(added)) {
      // Killed by the bound, not refused by git: a hook, a smudge filter or a prompt stalled. Nothing is deleted — a run never removes a tree whose state
      // it cannot prove — so the park names the target for a person to inspect, the same shape as the outcome-2/3 parks around it.
      return park(
        `git worktree add for ${base} did not finish within ${formatLimit(worktreeTimeoutMs())} — a post-checkout hook, a smudge filter (git-lfs) or a ` +
          `credential prompt is stalled; ${target} may hold a partial checkout — inspect it and remove it with \`git worktree remove --force\`. ` +
          `Branch ${branch} kept for a manual merge`,
        `checking out ${base} for this merge did not finish on ${host} and may have left a partial checkout — look at it and remove it, ${byHand}`,
        null,
        false
      );
    }
    if (added.status !== 0) {
      // Outcome 3 — the branch is held by a tree that is mid-rebase / mid-bisect, which reports `detached` and so is
      // invisible to the scan above, while git still knows it owns the branch. Detected by the CREATE failing, never
      // by the scan. Same class as a detached base tree, same answer: park, quoting git, which names the tree.
      // git prints a progress line ("Preparing worktree …") before the refusal, so the line quoted is the `fatal:` one.
      const stderrLines = (added.stderr || '').split('\n').filter((l) => l.trim() !== '');
      const message = stderrLines.find((l) => l.startsWith('fatal:')) ?? stderrLines[stderrLines.length - 1] ?? `git worktree add exited ${added.status}`;
      const held = /(?:already used by worktree|already checked out) at '([^']*)'/.exec(message);
      return park(
        held
          ? `${base} is checked out at ${held[1]} but not cleanly (git: ${message}) — branch ${branch} kept for a manual merge`
          : `could not create a base worktree for ${base} at ${target} (git: ${message}) — branch ${branch} kept for a manual merge`,
        held
          ? `another checkout on ${host} is in the middle of a git operation on ${base} — finish or abort it, ${byHand}`
          : `git refused to check out ${base} for this merge on ${host} — the reason is in the run's record there; settle it, ${byHand}`,
        null,
        false
      );
    }
    tree = target;
    created = true;
    createdNow = true;
  }

  try {
    mutateRun(dir, (current) => {
      current.baseTree = { path: tree, created };
      current.updatedAt = nowISO();
    });
  } catch (e) {
    // The lease moved while git was working (exit `7`), or the lock could not be had. A tree this call just made is then on no record, so its path is said here.
    // Never removed: a run removes a base tree on the strength of the run file, and that file now belongs to another session.
    if (createdNow) console.error(`merge-check ${itemId}: created the base worktree ${tree} but could not record it — the run file does not name it`);
    throw e;
  }

  const failedPrecondition = baseTreePrecondition(tree, base, itemId);
  if (failedPrecondition !== null) return park(failedPrecondition.detail, failedPrecondition.published, tree, created);

  // Precondition 2: the base tree's uncommitted paths must not overlap the branch's. A dirty base tree is fine — the run
  // does not get to demand a clean one — but only while the dirt sits where the branch does not. Both halves run in the
  // BASE tree: the dirt that can refuse this merge is the dirt in the tree being written to. `--cached` is not optional:
  // a staged change refuses a merge exactly as an unstaged one does.
  const branchSide = changedPaths(tree, [`${branchRef(base)}...${branchRef(branch)}`]);
  const unstaged = changedPaths(tree, []);
  const staged = changedPaths(tree, ['--cached']);
  const failed = [branchSide, unstaged, staged].find((side) => side.error !== undefined);
  if (failed !== undefined) {
    return park(
      `could not compare ${branch} with the uncommitted paths in ${tree} (git: ${failed.error}) — ` + `branch ${branch} kept for a manual merge`,
      `git could not compare ${branch} with the uncommitted edits in the base checkout on ${host} — the reason is in the run's record there; settle it, ${byHand}`,
      tree,
      created
    );
  }
  const branchPaths = [...new Set(branchSide.paths)].sort();
  const dirtyPaths = [...new Set([...unstaged.paths, ...staged.paths])].sort();
  const verifyDir = path.join(dir, 'verify');
  fs.mkdirSync(verifyDir, { recursive: true });
  const lines = (paths) => (paths.length === 0 ? '' : `${paths.join('\n')}\n`);
  fs.writeFileSync(path.join(verifyDir, `${itemId}.branch-paths`), lines(branchPaths));
  fs.writeFileSync(path.join(verifyDir, `${itemId}.dirty-paths`), lines(dirtyPaths));

  const dirty = new Set(dirtyPaths);
  const overlap = branchPaths.filter((p) => dirty.has(p));
  if (overlap.length === 0) {
    console.log(JSON.stringify({ verdict: 'merge', baseTree: tree, created }));
    return 0;
  }
  // The body may still resolve on the worktree side, which is why the default parks nothing here.
  if (!parkOnOverlap) {
    console.log(JSON.stringify({ verdict: 'overlap', baseTree: tree, created, paths: overlap }));
    return 0;
  }
  return park(
    `merge would be refused: ${overlap.join(', ')} are uncommitted in ${tree} and this branch also touches them — ` +
      `commit or stash them, then merge ${branch} by hand`,
    `merge would be refused: ${overlap.length} ${overlap.length === 1 ? 'file' : 'files'} this branch changes have uncommitted edits in the base checkout on ` +
      `${host} — commit or stash them, then merge ${branch} by hand`,
    tree,
    created
  );
}

/* --- leftover and worktree: what an earlier run left for an item, and creating its worktree ----------------------
   SKILL.md §3 and §4 each spelled out the same three probes (branch, registered worktree, directory) as shell a model ran
   and read twice per item, then §4 created the worktree, proved the item survived the checkout and appended two lines to
   `info/exclude`. All of that is deterministic, so it lives here and the body keeps the judgement: ask or park on
   `resume-or-park`, write a pre-flight answer into the worktree's item file, and `stage <id> dispatched`.

   `leftover` only reads. `worktree` re-runs the same probe itself before acting rather than trusting an earlier answer,
   because the seconds between the two are enough for a leftover to appear, and it refuses anything but `none` or
   `reattach`. Neither prunes, deletes or forces anything: this run's authority stops at worktrees it created itself. */

const LEFTOVER_USAGE = 'usage: orchestrate.mjs leftover <itemId>';
const WORKTREE_USAGE = 'usage: orchestrate.mjs worktree <itemId>';

// Whole lines, fixed strings. `node_modules` is bare on purpose: a worktree gets a SYMLINK to the main tree's directory, git
// stores a symlink as a blob, and a directory-only pattern (`node_modules/`) cannot match one (bug-37).
const WORKTREE_EXCLUDES = ['.worktrees/', 'node_modules'];

const BACKLOG_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'backlog', 'tools', 'backlog.mjs');

// The verdict table, from the three probes and the archive check. The archive check is only meaningful for a branch with
// no worktree and no directory — the shape a FINISHED branch-mode item leaves behind — so no other verdict depends on it.
// Anything not named here is a state this skill never creates, so it does not get to guess what it means.
export function classifyLeftover({ branch, worktree, dir, archived }) {
  if (!branch && !worktree && !dir) return 'none';
  if (branch && !worktree && !dir) return archived === true ? 'archived' : 'reattach';
  if (branch && worktree && dir) return 'resume-or-park';
  return 'park';
}

// The three probes, each answering present/absent. The directory is probed apart from git's own registration because the
// two can disagree: a pruned registration leaves a plain directory git no longer knows about, and `worktree add` refuses
// that exactly as hard as one it does know about. `worktree list` reports realpaths, so the target is compared in both its
// spellings.
function probeLeftover(root, itemId, base) {
  const branchName = `backlog/${itemId}`;
  const target = path.join(root, '.worktrees', itemId);
  const spellings = new Set([target]);
  try {
    spellings.add(path.join(fs.realpathSync(root), '.worktrees', itemId));
  } catch {
    // the project root is always resolvable here; the plain spelling stands
  }
  const listed = runBounded('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (listed.status !== 0) {
    throw new OrchestrateError(`could not list the worktrees of ${root} (git: ${(listed.stderr || '').trim().split('\n')[0] || `exit ${listed.status}`})`, 1);
  }
  const branch = branchExists(root, branchName);
  const worktree = listed.stdout.split('\n').some((line) => line.startsWith('worktree ') && spellings.has(line.slice('worktree '.length)));
  const dir = fs.existsSync(target);

  let archived = null;
  if (branch && !worktree && !dir) {
    const diff = changedPaths(root, [`${branchRef(base)}...${branchRef(branchName)}`]);
    if (diff.error !== undefined) {
      return {
        branch,
        worktree,
        dir,
        archived,
        verdict: 'park',
        // Fixed words only: the body puts `detail` on an `attention --detail` command line, and a captured error never rides one
        // (SKILL.md, the no-prose-in-argv rule). Git's own line travels beside it in `gitError`, which the body never quotes.
        detail: `could not tell whether ${branchName} is a finished item: the comparison with ${base} failed`,
        gitError: diff.error
      };
    }
    archived = diff.paths.some((p) => p.includes(`/done/${itemId}-`));
  }
  const verdict = classifyLeftover({ branch, worktree, dir, archived });
  const probe = { branch, worktree, dir, archived, verdict };
  if (verdict === 'park') {
    // From the project root, never absolute: the body puts this text on an `attention --detail` line, and a tracker project publishes that (#1030).
    const shown = `.worktrees/${itemId}`;
    probe.detail =
      `unexpected leftover state for ${itemId}: branch ${branchName} ${branch ? 'exists' : 'does not exist'}; ` +
      `worktree ${shown} is ${worktree ? 'registered' : 'not registered'}; directory ${shown} ${dir ? 'exists' : 'does not exist'}`;
  }
  return probe;
}

function leftoverItemArg(argv, usage) {
  const itemId = argv[0];
  if (!itemId || itemId.startsWith('-') || argv.length > 1) throw new OrchestrateError(usage, 1);
  return itemId;
}

function cmdLeftover(argv) {
  const itemId = leftoverItemArg(argv, LEFTOVER_USAGE);
  const root = resolveProjectRoot();
  const run = readRun(projectDir(orchHome(), root));
  assertDriver(run);
  findQueueItem(run, itemId);
  console.log(JSON.stringify(probeLeftover(root, itemId, run.base ?? BASE_REF_DEFAULT)));
  return 0;
}

// Appends each pattern that is not already a whole line of `<commonDir>/info/exclude`, and returns what it appended. The
// common dir, because `info/exclude` is one shared file for the repo and every worktree of it: a blind append grows
// duplicates in a file the user owns. Whole-line equality, never a substring test: `node_modules_old` must not stand in for
// `node_modules`. A final line with no newline gets one first, or the first append would glue itself onto it.
// `info/exclude`, never `.gitignore`: `.gitignore` is tracked, and a stray commit would ride a merge into the base.
export function ensureExcludeLines(commonDir, patterns) {
  const file = path.join(commonDir, 'info', 'exclude');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const present = new Set(text.split('\n'));
  const missing = patterns.filter((p) => !present.has(p));
  if (missing.length === 0) return [];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${text !== '' && !text.endsWith('\n') ? '\n' : ''}${missing.map((p) => `${p}\n`).join('')}`);
  return missing;
}

// The commit a freshly cut item branch started at, on its queue item. A session that continues a parked item needs it to tell the item's own change from what
// the base already held: the run branch may be gone by then, its name may belong to a later run, and a squash merge leaves none of its commits on the target.
// Read inside the new tree, before anything is committed there, so it is the base as it was at the add and not as it was at `init`. Only for a NEW branch: a
// reattached one carries the item's work, and its tip recorded here would hide that work. The field helps a later reader and nothing in this run, so a failure
// is one stderr line and never fails the item.
function recordCutCommit(dir, itemId, target) {
  try {
    const head = runBounded('git', ['-C', target, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: spawnTimeoutMs() });
    const sha = (head.stdout || '').trim();
    if (head.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw new Error((head.stderr || '').trim().split('\n')[0] || `git rev-parse exited ${head.status}`);
    mutateRun(dir, (run) => {
      findQueueItem(run, itemId).cutCommit = sha;
    });
  } catch (e) {
    console.error(`orchestrate: could not record the commit ${itemId} was cut from (${e.message}) — the worktree stands`);
  }
}

function cmdWorktree(argv) {
  const itemId = leftoverItemArg(argv, WORKTREE_USAGE);
  const root = resolveProjectRoot();
  const dir = projectDir(orchHome(), root);
  const run = readRun(dir);
  assertDriver(run);
  findQueueItem(run, itemId);
  const base = run.base ?? BASE_REF_DEFAULT;
  const branch = `backlog/${itemId}`;

  const probe = probeLeftover(root, itemId, base);
  if (probe.verdict !== 'none' && probe.verdict !== 'reattach') {
    throw new OrchestrateError(
      `worktree ${itemId}: the leftover verdict is ${probe.verdict}${probe.detail ? ` (${probe.detail})` : ''} — ` +
        'only none and reattach may be given a worktree. Nothing was changed.',
      1
    );
  }

  const target = path.join(root, '.worktrees', itemId);
  const created = probe.verdict === 'none' ? 'new' : 'reattached';
  const addArgs = created === 'new' ? ['worktree', 'add', target, '-b', branch, branchRef(base)] : ['worktree', 'add', target, branch];
  const { args: addArgv, options: addOptions } = worktreeAddArgs(root, addArgs);
  const added = runBounded('git', addArgv, addOptions, { timeoutAsResult: true });
  if (worktreeAddTimedOut(added)) {
    // Nothing is deleted automatically: the server and the run never remove a tree whose state they cannot prove.
    throw new OrchestrateError(
      `worktree ${itemId}: git worktree add did not finish within ${formatLimit(worktreeTimeoutMs())} — a post-checkout hook, a smudge filter (git-lfs) ` +
        `or a credential prompt is stalled. Nothing was recorded; ${target} may hold a partial checkout — inspect it, remove it with ` +
        '`git worktree remove --force`, then re-run.',
      1
    );
  }
  if (added.status !== 0) {
    const lines = (added.stderr || '').split('\n').filter((l) => l.trim() !== '');
    const said = lines.find((l) => l.startsWith('fatal:')) ?? lines[lines.length - 1] ?? `exit ${added.status}`;
    throw new OrchestrateError(`worktree ${itemId}: git ${addArgs.join(' ')} failed (git: ${said}). Nothing was recorded.`, 1);
  }
  if (created === 'new') recordCutCommit(dir, itemId, target);

  // Prove the item survived the checkout: the worktree holds `<base>`'s COMMIT, not the working copy, so an item groomed
  // but never committed — the normal state of an item the moment grooming finishes — exists only in the main tree, and a
  // session with no item file in its tree wanders off and works the main tree's copy: a silent success over a branch with
  // no lifecycle move on it. Asked from INSIDE the worktree, so `backlog.mjs`'s own `.git`-ancestor walk resolves to it.
  // A tracker item is an issue, not a file, and no tree holds one for a session to find, so the probe is skipped there.
  if (projectSource(run.project) !== 'github') {
    const shown = runBounded('node', [BACKLOG_CLI, 'show', itemId], { cwd: target, encoding: 'utf8', timeout: spawnTimeoutMs() }, { timeoutAsResult: true });
    if (shown.status !== 0) {
      // Worktree and branch are kept, as every park path keeps them: nothing is deleted, pruned or forced.
      // A `show` that never answered said nothing about the item, so its park names the check that stalled and not a commit nobody forgot.
      const detail =
        shown.timedOut !== null
          ? `could not check that ${itemId} is in the worktree ${target}: backlog.mjs show did not finish within ${formatLimit(spawnTimeoutMs())} — find what stalled it, then re-run`
          : `${itemId} is not present in the worktree checked out from ${base} — commit backlog/ on ${base}, then re-run`;
      // A files project publishes nothing, so nobody reads the second text today; it is here so that this caller is not the one that publishes a path the day
      // the check above changes.
      const published =
        shown.timedOut !== null
          ? `could not check that the item is on ${branch}: the check did not finish on ${hostIdentity()} — find what stalled it, then re-run`
          : `the item is not committed on ${base}, so ${branch} does not have it — commit it there, then re-run`;
      parkWithTexts(itemId, detail, published);
      cmdStage([itemId, 'parked'], () => {});
      console.log(JSON.stringify({ verdict: 'park', worktree: target, branch, created, detail }));
      return 0;
    }
  }

  // Keep the new directory, and anything the run later puts in a worktree to make verification possible, out of everybody's
  // `git status`. Resolved against the project root: `--git-common-dir` prints a path relative to the cwd.
  const common = runBounded('git', ['-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', timeout: spawnTimeoutMs() }, { timeoutAsResult: true });
  if (common.status !== 0) {
    throw new OrchestrateError(
      `worktree ${itemId}: the worktree exists at ${target}, but git could not name its common directory (${common.timedOut ?? (common.stderr || '').trim()})`,
      1
    );
  }
  try {
    ensureExcludeLines(path.resolve(root, common.stdout.trim()), WORKTREE_EXCLUDES);
  } catch (e) {
    throw new OrchestrateError(`worktree ${itemId}: the worktree exists at ${target}, but info/exclude could not be written (${e.message})`, 1);
  }

  console.log(JSON.stringify({ worktree: target, branch, created }));
  return 0;
}

/* --- cleanup: what follows a merge (or a branch-mode stop) ---------------------------------------------------------
   SKILL.md §9's tail spelled out, for a model to run command by command, the plain `git worktree remove` and its exit-code
   split (two different failures that need opposite answers), the `branch -d` from the BASE tree, and the `diff HEAD^1 HEAD`
   that tells the run whether it just merged a fix to its own runner. All of it is deterministic, so it lives here, and the
   body keeps the judgement: the call itself, the runner-fix switch, and how to read a `branch -d` refusal.

   Authority is unchanged. It never forces anything: `worktree remove` is plain, and the one destructive filesystem verb in the
   skill — finishing a delete git began and could not complete — is licensed by git's own "failed to delete" message and by
   the literal path this run created, exactly as the prose licensed it. It runs no `git merge` and no `git push`: both stay
   literal Bash calls in the body, and `cleanup` is only ever called after them. */

const CLEANUP_USAGE = 'usage: orchestrate.mjs cleanup <itemId>';

// Which of git's `worktree remove` outcomes this is. Decided by git's own MESSAGE and never by what is left in the directory —
// the leftovers of a half-finished delete are whatever the pass happened to miss, which carries no information — and the exit
// status is no evidence either way (128 and 255 are what the two failures print today, not a contract). Recorded on git 2.50.1,
// both from real runs and pinned by the cases beside this tool:
//   `fatal: '<path>' contains modified or untracked files, use --force to delete it`  (exit 128) → 'leftovers'. The clean check
//     refused: nothing was deleted, the worktree is still registered, and what stopped it was never committed, reviewed or merged.
//   `error: failed to delete '<path>': Directory not empty`                            (exit 255) → 'failed-delete'. The clean check
//     PASSED; git dropped the admin entry first and could not finish the directory, so the worktree is already unregistered.
// Anything else is 'other', and gets no licence to delete anything.
export function classifyWorktreeRemove({ status, stderr }) {
  if (status === 0) return 'ok';
  const text = stderr ?? '';
  if (text.includes('contains modified or untracked files')) return 'leftovers';
  if (/failed to delete/.test(text)) return 'failed-delete';
  return 'other';
}

// Whether a refused `worktree remove` refused only because there is nothing left to remove: git no longer knows the tree AND its directory is not there. Both
// halves, because either alone is a real refusal — a directory git has unregistered is still on the disk, and a locked tree whose directory somebody deleted is
// still registered and still holds its branch. `cleanup` and `abort` both ask it, so the two cannot come to disagree about what "already gone" means.
function worktreeAlreadyGone({ stderr }, target) {
  return /is not a working tree/.test(stderr ?? '') && !fs.existsSync(target);
}

// Finishes the delete git began and could not complete, and PROVES it: the directory is checked for afterwards, because `rm -rf`
// exiting 0 is not the question — whether the path is gone is. Only ever called with the literal `<root>/.worktrees/<id>` path
// this run created and only after `classifyWorktreeRemove` said 'failed-delete'; never a path read back from anywhere else.
export function finishFailedDelete(target) {
  let error = null;
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (e) {
    error = e.message;
  }
  const gone = !fs.existsSync(target);
  return { gone, error: gone ? null : (error ?? 'the directory is still there after the delete') };
}

// Whether `branch` is reachable from `base`, asked of `tree`. Used only to read a `branch -d` refusal: from the base tree it is
// real evidence of a missing merge, and from anywhere else evidence only of a misaimed command, so the answer is reported and the
// body's one-line reading decides what it means. `--format` so a `*`/`+` marker never has to be stripped off a line, and `lstrip=2`
// so the line is the branch's name: `:short` answers `heads/<name>` beside a tag of that name, which equals no branch.
function branchMergedInto(tree, base, branch) {
  const listed = runBounded('git', ['-C', tree, 'branch', '--merged', branchRef(base), '--format=%(refname:lstrip=2)'], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  return listed.status === 0 && listed.stdout.split('\n').some((line) => line.trim() === branch);
}

const RUNNER_FIX_SKILL = 'skills/backlog-orchestrate/SKILL.md';
const RUNNER_FIX_CLI = 'skills/backlog-orchestrate/tools/orchestrate.mjs';

function cmdCleanup(argv) {
  const itemId = leftoverItemArg(argv, CLEANUP_USAGE);
  const root = resolveProjectRoot();
  const dir = projectDir(orchHome(), root);
  const run = readRun(dir);
  assertDriver(run);
  const item = findQueueItem(run, itemId);

  // Everything that can refuse for a reason of THIS call does so before anything is removed. The stage is what says which half
  // of §9 this item took: `merged` is the merge path, `branched` the branch path (and the classifier-denial path, which stages
  // `branched` on a run that is still nominally in merge mode). Nothing else has a cleanup to run.
  if (item.stage !== 'merged' && item.stage !== 'branched') {
    throw new OrchestrateError(`cleanup ${itemId}: the stage is ${item.stage}; only merged and branched have a cleanup to run. Nothing was changed.`, 1);
  }
  const merged = item.stage === 'merged';
  // "The base tree" is the one `merge-check` recorded — NEVER the project root, which on a `--base` run is sitting on `main`,
  // where `branch -d` refuses a branch that merged perfectly and `diff HEAD^1 HEAD` reads some unrelated earlier merge (bug-38).
  // Refused, not defaulted: falling back to the root is exactly that bug, and a merged item with no `baseTree` means nothing
  // ever told this run which tree the merge happened in.
  const baseTree = run.baseTree?.path;
  if (merged && (typeof baseTree !== 'string' || baseTree === '')) {
    throw new OrchestrateError(
      `cleanup ${itemId}: the item is merged but the run file records no base tree — merge-check never ran for this run, so there is no ` +
        'tree to delete the branch in and no tree to read the merge from. Nothing was changed.',
      1
    );
  }
  // A recorded tree that is no longer there answers nothing either, and finding that out after the worktree is gone would leave a
  // branch -d that quietly reads as a refusal.
  if (merged && !fs.existsSync(baseTree)) {
    throw new OrchestrateError(`cleanup ${itemId}: the recorded base tree ${baseTree} no longer exists. Nothing was changed.`, 1);
  }

  const base = run.base ?? BASE_REF_DEFAULT;
  const branch = `backlog/${itemId}`;
  const target = path.join(root, '.worktrees', itemId);
  const result = {};

  // Plain `worktree remove`, run from the project root: worktree administration is repo-wide, so the root is correct for it and
  // the only command here that may stay there. NEVER `--force` — the one state it would work in, a tree holding something never
  // committed, is the one state it must never be used in.
  const removeOptions = { encoding: 'utf8', timeout: worktreeTimeoutMs() };
  const removed = runBounded('git', ['-C', root, 'worktree', 'remove', target], removeOptions, { timeoutAsResult: true });
  const kind = removed.timedOut !== null ? 'timed-out' : classifyWorktreeRemove({ status: removed.status, stderr: removed.stderr });
  const said = (removed.stderr || '').split('\n').find((l) => l.trim() !== '') ?? `git worktree remove exited ${removed.status}`;
  // Asked again, so a second call over a finished cleanup is a no-op rather than a failure.
  const alreadyGone = kind === 'other' && worktreeAlreadyGone(removed, target);
  const word = merged ? 'merged' : 'branched';
  const host = hostIdentity();
  // What a person has to know about the item itself comes first: the work is safe, and only the directory is left.
  const settled = merged ? `${branch} is merged into ${base}` : `${branch} is kept, not merged into ${base}`;
  const lookAndRemove = 'look at what is in it, then remove it by hand';

  // The stage never moves in this command: `stage <id> merged` already landed and was true — the branch is in the base — and a
  // park here would tell the board an item that merged did not. What differs between the outcomes is only whether a human is paged.
  let removeSettled = true;
  if (kind === 'ok' || alreadyGone) {
    result.removed = 'ok';
  } else if (kind === 'leftovers') {
    result.removed = 'leftovers';
    removeSettled = false;
    parkWithTexts(
      itemId,
      `${word}; worktree ${target} would not remove cleanly — uncommitted leftovers to look at`,
      `${settled}; its worktree on ${host} holds uncommitted leftovers — ${lookAndRemove}`
    );
  } else if (kind === 'failed-delete') {
    // Nothing here needs a human unless the directory survives: the item merged green, git certified the tree clean before it
    // began deleting, and the run finished a cleanup git left half-done. Paging someone over that is the defect this branch
    // exists to remove.
    const finished = finishFailedDelete(target);
    if (finished.gone) {
      result.removed = 'deleted';
    } else {
      result.removed = 'failed';
      parkWithTexts(
        itemId,
        `${word}; worktree ${target} would not remove — git could not finish deleting it and neither could rm (${finished.error})`,
        `${settled}; its worktree on ${host} could not be deleted completely — ${lookAndRemove}`
      );
    }
  } else if (kind === 'timed-out') {
    // git was killed at the limit, somewhere between its clean check and the last file. It printed neither message, so nothing licenses `finishFailedDelete`:
    // the clean check may never have passed. What is left on disk is the only fact, and it decides who hears about it — a directory that is gone needs nobody.
    result.gitError = removed.timedOut;
    if (fs.existsSync(target)) {
      result.removed = 'failed';
      removeSettled = false;
      parkWithTexts(
        itemId,
        `${word}; worktree ${target} would not remove — ${removed.timedOut}`,
        `${settled}; removing its worktree on ${host} did not finish — ${lookAndRemove}`
      );
    } else {
      result.removed = 'deleted';
    }
  } else {
    // Not a failure this tool has a response for. Nothing is deleted on a hunch, and the worktree may still be registered, so
    // the branch is left alone too.
    result.removed = 'failed';
    removeSettled = false;
    parkWithTexts(
      itemId,
      `${word}; worktree ${target} would not remove (git: ${said})`,
      `${settled}; git refused to remove its worktree on ${host} — ${lookAndRemove}`
    );
    result.gitError = said;
  }

  // Merge path only: a branch-mode branch is the deliverable, the only copy of the item's work anywhere. Skipped while the
  // worktree is still registered (leftovers), because git refuses to delete a branch a worktree has checked out.
  result.branchDeleted = false;
  if (merged && removeSettled) {
    try {
      if (!branchExists(root, branch)) {
        result.branchDeleted = true;
      } else {
        const deleted = runBounded('git', ['-C', baseTree, 'branch', '-d', branch], { encoding: 'utf8', timeout: spawnTimeoutMs() });
        if (deleted.status === 0) {
          result.branchDeleted = true;
        } else {
          // A refusal carries information only about the tree it ran in, and this one ran in the base tree: `--merged` settles
          // whether the merge is real. git's own text rides beside it, never in a string the body puts on a command line.
          result.branchError = (deleted.stderr || '').split('\n').find((l) => l.trim() !== '') ?? `git branch -d exited ${deleted.status}`;
          result.branchMergedIntoBase = branchMergedInto(baseTree, base, branch);
        }
      }
    } catch (e) {
      // One of the three git calls hit its limit. The merge stands and the worktree is already dealt with, so the command still reports; and with no
      // refusal to read, `branchMergedIntoBase` stays absent — `false` there means a merge that is not real, and stops the run.
      if (!(e instanceof OrchestrateError)) throw e;
      result.branchError = result.branchError === undefined ? e.message : `${result.branchError}; ${e.message}`;
    }
  }

  // The runner-fix pickup: what did the merge bring in? `HEAD^1 HEAD` is relative to the HEAD of the tree it runs in, so it runs
  // in the base tree, where HEAD is the merge commit.
  result.runnerFix = { skill: false, cli: false };
  if (merged) {
    const diff = changedPaths(baseTree, ['HEAD^1', 'HEAD']);
    if (diff.error !== undefined) {
      result.runnerFixError = diff.error;
    } else {
      result.runnerFix = { skill: diff.paths.includes(RUNNER_FIX_SKILL), cli: diff.paths.includes(RUNNER_FIX_CLI) };
    }
  }

  console.log(JSON.stringify(result));
  return 0;
}

/* --- inspect: SKILL.md §5's four steps as one call --------------------------------------------------------------------
   `stage <id> inspecting`, `usage`, `denials` and the item-file location check were four commands a model ran and read in turn,
   and every one of them is deterministic. This runs them in that order and prints what each found; the body keeps the one thing
   that is judgement — whether an Outcome is real verification output — and what to do about a denial or a failure shape.

   It composes the existing internals rather than copying them: `cmdStage` (so a stop request still exits `10`, and a pause is not
   a gate here; a usage-limit transcript skips the stage and checks the stop itself), `applyUsageEntry`, `sortDenials`, `findItemFilePath` and, for a tracker project, `writeSnapshot`.
   Of the refused calls it prints how many there are, how many are `blocking`, and `refusedFile`, where their texts were saved for the reviewer.
   Everything that can refuse for a reason of THIS call — argv, the lease, the item, the transcript's name and readability, saving that file — does so
   before the first write, so an unreadable transcript is exit `1` with the stage untouched, as `denials` is today. After `stage`
   (or a usage limit's stamp) two steps can still refuse. The usage entry is a locked write of its own: exit `7` when the lease moved
   since, `1` when the lock is not had in time, and either leaves that first write on file and no usage entry. The snapshot can end in
   a tracker API refusal, which leaves both written. A re-run after the `1` or the API refusal is safe (replace-by-slot, and a re-stamp
   of a stage the item already occupies); a `7` is never re-run, because the run is another session's. */
const INSPECT_USAGE = 'usage: orchestrate.mjs inspect <itemId> [--jsonl <file>]';

function cmdInspect(argv) {
  const itemId = argv[0];
  let jsonlFile;
  if (!itemId || itemId.startsWith('-')) throw new OrchestrateError(INSPECT_USAGE, 1);
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--jsonl' && argv[i + 1] !== undefined) jsonlFile = argv[++i];
    else throw new OrchestrateError(INSPECT_USAGE, 1);
  }

  const root = resolveProjectRoot();
  const dir = projectDir(orchHome(), root);
  const first = readRun(dir);
  assertDriver(first);
  findQueueItem(first, itemId); // an unknown id refuses before anything is staged
  // The first dispatch's transcript is where §4 sent it; a retry or a fix loop names its own.
  const named = jsonlFile !== undefined;
  jsonlFile ??= path.join(dir, 'logs', `${itemId}.jsonl`);
  const slot = transcriptSlotOrThrow(itemId, jsonlFile);

  // `init` archives the previous run's `logs/` beside its run file, so an item a reattach or a resume routes straight to Inspect has no
  // default transcript in THIS run — absent, not unreadable. Only that exact case (the default name, ENOENT) proceeds: the stage and the
  // item read still happen and the output says what was not read (`usage: "no-transcript"`, `denials: null`, which the body reads as
  // "unknown", never "clean"). A transcript the caller NAMED that is missing, or a default one that exists and cannot be read, stays exit `1`.
  let noTranscript = false;
  if (!named) {
    try {
      fs.statSync(jsonlFile);
    } catch (e) {
      noTranscript = e.code === 'ENOENT';
    }
  }

  let parsed = null;
  let denials = null;
  if (!noTranscript) {
    try {
      parsed = readSessionUsage(jsonlFile);
      denials = sortDenials(jsonlFile);
    } catch (e) {
      // An unreadable transcript answering "no denials" would be indistinguishable from a clean run, and §5 merges on clean.
      throw new OrchestrateError(`--jsonl ${jsonlFile}: could not be read (${e.message})`, 1);
    }
  }

  // #628: before the stage, because a session the usage limit cut off is not one to inspect — its empty Outcome would read as a death and spend a
  // retry. A limited transcript is recorded (hold and stamp) and the item keeps the stage it had; the driver reads `limit` and reacts as it does to
  // `watch`'s exit 12. The verdict is printed even when the hold is already past: the driver decides by `until`, and a resumed driver re-reading an old
  // limit transcript must continue the item, which only it knows how to do.
  const detected = noTranscript ? { limited: false } : detectUsageLimit(jsonlFile);

  // Before the first run-file write, so a list that could not be saved leaves the item where it was; and not under a stop, which both branches below
  // refuse with "nothing was written".
  const stopped = stopRequestEffective(readPauseRequest(first.project), first);
  const refusedFile = denials === null || stopped ? null : saveRefusals(jsonlFile, denials);

  let limit = null;
  if (detected.limited) {
    // The limit branch skips `cmdStage`, which was inspect's only stop gate, so it carries its own: a stop on file refuses here with the same exit `10` and
    // the same "nothing was written" promise `stage` makes, and before the hold or the stamp lands. Without it a stopped run whose child hit the limit
    // would read `limit` back with a past `until` and launch a `--resume` continuation under the stop — the one thing a stop exists to prevent. `watch`
    // already checks the stop before its limit; this is the same order.
    if (stopped) {
      throw new OrchestrateError(
        `a stop was requested for this run — ${itemId}'s usage-limit transcript is not being recorded. Nothing was written. End the run with \`--abort\` (\`references/stopping.md\`, "Stopping").`,
        EXIT_STOP_REQUESTED
      );
    }
    const hold = recordUsageLimit(dir, itemId, jsonlFile, detected);
    limit = { until: hold.until, resetKnown: hold.resetKnown };
  } else {
    // The same effect as `stage <id> inspecting`, by construction: it is the same function. A stop request refuses here, exit `10`,
    // and nothing below it runs.
    cmdStage([itemId, 'inspecting'], () => {});
  }

  if (parsed !== null) applyUsageEntry(dir, itemId, slot, parsed);
  // Read after both writes above, never `first`: the rest of this command reports the run as it now is.
  const run = readRun(dir);
  const item = findQueueItem(run, itemId);

  const result = {
    id: itemId,
    usage: noTranscript ? 'no-transcript' : parsed === null ? 'no-result' : 'recorded',
    denials: denials === null ? null : denials.length,
    blocking: denials === null ? null : blockingCount(denials),
    refusedFile,
    refused: denials === null ? null : printedRefusals(denials),
    limit
  };

  if (projectSource(run.project) === 'github') {
    // The evidence is `<dir>/outcomes/<n>.md`: non-empty is a success OR a failure (the body reads which), empty or absent is a
    // session that died. The snapshot is written either way — §5's next steps read it, and an empty Outcome in it is accurate.
    result.snapshot = writeSnapshot(dir, run, itemId);
    const outcome = readItemOutcome(dir, root, run, item);
    const hasOutcome = outcome.text.trim() !== '';
    result.item = hasOutcome ? 'outcome' : 'no-outcome';
    result.itemPath = hasOutcome ? outcome.path : null;
    result.planStale = planStaleLine(outcome.text);
  } else {
    // In the WORKTREE (`readItemOutcome` says why); an absent worktree is the same answer as an item with no Outcome — the session
    // left nothing.
    const outcome = readItemOutcome(dir, root, run, item);
    const hasOutcome = outcome.text !== undefined && outcome.text.trim() !== '';
    result.item = !hasOutcome ? 'no-outcome' : outcome.found.state === 'done' ? 'done' : 'open-with-outcome';
    result.itemPath = outcome.path;
    result.planStale = planStaleLine(outcome.text);
  }

  console.log(JSON.stringify(result));
  return 0;
}

const ASSUME_USAGE = 'usage: orchestrate.mjs assume <itemId> --json <file of [{question, answer}, …]>';

// The one writer of RunQueueItem.assumptions — what this run decided on its
// own for an item whose pre-flight questions nobody was there to answer.
//
// Placed beside cmdAttention because the two are the two halves of the same
// fork: `attention --kind needs-answers` records that a question could not
// be answered and the item was skipped; this records that it was answered
// by the runner and the item went ahead. They are NOT alternatives the tool
// picks between — SKILL.md §3 does that — and deliberately neither one
// disables the other under `decide` (see the refusal below for the single
// direction that IS enforced).
//
// `--json <file>` rather than inline argv, matching --questions-json's own
// convention for the same reason: the content is prose the run composed,
// and prose does not survive shell quoting intact.
function cmdAssume(argv) {
  const itemId = argv[0];
  let jsonFile;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--json') jsonFile = argv[++i];
  }

  if (!itemId || jsonFile === undefined) {
    throw new OrchestrateError(ASSUME_USAGE, 1);
  }

  const dir = projectDir(orchHome(), resolveProjectRoot());
  const seen = readRun(dir);
  assertDriver(seen);

  // Checked BEFORE the file is opened, let alone parsed, so a refused call
  // reports exactly one thing: that this run parks its unanswerable items.
  // A refusal that also complained about a malformed file would invite the
  // caller to fix the file and retry, which is the one reaction that must
  // never work here.
  //
  // This is the enforcement point design §5 calls for, and it is the same
  // division of labour `stage <id> merged` under branch mode already keeps:
  // SKILL.md is re-read on every one of a run's several hundred turns and
  // prose drifts across them, where a tool refusal does not. A run told to
  // park an item and found writing assumptions about it is a run whose
  // prose has drifted — precisely the failure worth making impossible
  // rather than merely discouraged.
  //
  // Absent reads as 'park' for the same reason cmdInit defaults it there:
  // a run file written before this field existed had park's behaviour.
  if ((seen.questionMode ?? 'park') !== 'decide') {
    throw new OrchestrateError(
      `assume is refused: this run's questionMode is '${seen.questionMode ?? 'park'}', so an item whose questions ` +
        `nobody answered is parked, not decided — record it with ` +
        `\`attention ${itemId} --kind needs-answers --questions-json <file>\` and stage it 'needs-answers' instead`,
      1
    );
  }

  // Through the shared lookup rather than a second `run.queue.find`, which
  // is what that helper exists for: a new writer must not become a second
  // code path that can drift from the one `stage` and `watch` already use.
  findQueueItem(seen, itemId);

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  } catch (e) {
    throw new OrchestrateError(`--json ${jsonFile}: ${e.message}`, 1);
  }
  if (!Array.isArray(parsed)) {
    throw new OrchestrateError(`--json must be a JSON array of {question, answer} objects: ${jsonFile}`, 1);
  }
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new OrchestrateError(`--json entries must be {question, answer} objects: ${jsonFile}`, 1);
    }
    // Named individually rather than as one "malformed entry" message: the
    // pair is the whole point of the field (shared/types.ts spells out why
    // half of it is useless), so a caller that wrote only one of the two
    // keys needs to be told WHICH one it left out.
    if (typeof entry.question !== 'string') {
      throw new OrchestrateError(`--json entry is missing a string 'question' key: ${jsonFile}`, 1);
    }
    if (typeof entry.answer !== 'string') {
      throw new OrchestrateError(`--json entry is missing a string 'answer' key: ${jsonFile}`, 1);
    }
  }

  // Appends. A second question decided later in the same item's pre-flight
  // must not erase the first — the archive's question is "what did this run
  // assume about this item", and a replace answers it with whatever
  // happened to be decided last.
  //
  // `?? []` covers a queue item written before this field existed, which a
  // `--resume` against an older run file can genuinely produce.
  //
  // On a fresh read under the run lock, for `attention`'s reason (#951).
  let item;
  const run = mutateRun(dir, (current) => {
    item = findQueueItem(current, itemId);
    item.assumptions = [...(item.assumptions ?? []), ...parsed];
    current.updatedAt = nowISO();
  });
  // task-47, as in `stage` and `usage`: the item's fields changed, so the
  // published copy follows. Best-effort; a files project never reaches it.
  if (projectSource(run.project) === 'github') trackerHeartbeat(run, item);
  console.log(JSON.stringify({ id: itemId, assumptions: item.assumptions.length }));
  return 0;
}

// `paused` (task-17) is a finish like any other as far as this command is
// concerned — the run stops writing, the file stops being `running`, and
// `init` will archive it. What makes it different is only that it has an
// exit: `unpause` below, which no other finished status has.
const FINISH_USAGE = 'usage: orchestrate.mjs finish --status <done|aborted|failed|paused>';
const FINISH_STATUSES = ['done', 'aborted', 'failed', 'paused'];

/**
 * `finish`'s one git write, for a `pr` run only (spec §4, *Nothing merged*): the run branch of a run that merged nothing is deleted, so a
 * run that did nothing leaves no `backlog/run-*` branch behind to push the mint's numbers up for nothing.
 *
 * Both conditions are read first and either one keeps the branch: `rev-list --count <prTarget>..<base>` must be `0` (a merge that landed
 * locally with its push refused leaves commits here and no item `merged`, and that work is not this command's to destroy), and
 * `treeHoldingBranch` must find nobody (an aborted run can leave its `_base-` tree in place, and `update-ref -d`, unlike `branch -d`,
 * deletes a checked-out branch without a word, so this check is the only thing that keeps that tree off a dangling ref). The delete is
 * `update-ref -d refs/heads/<base> <sha it read>` — a compare-and-delete that depends on no tree's HEAD, where `branch -d` from the project
 * root would judge "merged" against whatever the root has checked out, the HEAD-relative shape bug-38
 * removed from `cleanup`. The ranges and refs are fully qualified for the same reason.
 *
 * **Never fails the command.** The run file is already written, so a git refusal is one stderr line and the branch stays. That is the
 * same posture as the tracker publishes around it: the journal of record is `run.json`, not the branch.
 */
function removeEmptyRunBranch(projectRoot, run) {
  try {
    removeIfEmpty(projectRoot, run);
  } catch (e) {
    // A git call that hit its limit. Neither condition is known, so the branch stays, on the same one line every other refusal gets.
    if (!(e instanceof OrchestrateError)) throw e;
    console.error(`run branch ${run.base} was kept: ${e.message}`);
  }
}

function removeIfEmpty(projectRoot, run) {
  const branch = run.base;
  const ref = `refs/heads/${branch}`;
  const tip = runBounded('git', ['-C', projectRoot, 'rev-parse', '--verify', '-q', `${ref}^{commit}`], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (tip.status !== 0) {
    console.error(`run branch ${branch} was not removed: it could not be read (${(tip.stderr || 'no such branch').trim()})`);
    return;
  }
  const sha = tip.stdout.trim();
  const ahead = runBounded('git', ['-C', projectRoot, 'rev-list', '--count', `refs/heads/${run.prTarget}..${ref}`], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (ahead.status !== 0) {
    console.error(`run branch ${branch} was kept: its commits beyond ${run.prTarget} could not be counted (${(ahead.stderr || '').trim()})`);
    return;
  }
  if (ahead.stdout.trim() !== '0') {
    console.error(`run branch ${branch} was kept: it has ${ahead.stdout.trim()} commit(s) beyond ${run.prTarget}, and no item is merged`);
    return;
  }
  const tree = treeHoldingBranch(projectRoot, branch);
  if (tree !== null) {
    console.error(`run branch ${branch} was kept: ${tree} has it checked out`);
    return;
  }
  const del = runBounded('git', ['-C', projectRoot, 'update-ref', '-d', ref, sha], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (del.status !== 0) console.error(`run branch ${branch} was kept: git refused to delete it (${(del.stderr || '').trim()})`);
}

function cmdFinish(argv) {
  let status;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--status') status = argv[++i];
  }
  if (!FINISH_STATUSES.includes(status)) {
    throw new OrchestrateError(FINISH_USAGE, 1);
  }

  const projectRoot = resolveProjectRoot();
  const dir = projectDir(orchHome(), projectRoot);
  const run = mutateRun(dir, (read) => {
    read.status = status;
    read.updatedAt = nowISO();
  });
  // PR mode, spec §4: a run that ends with nothing merged has no PR to open, so its empty run branch goes. After the status write because
  // the run file is the record and this is housekeeping; never on `paused`, which means to come back to that branch. A degraded run (its
  // effective mode moved to `branch`) is still a `pr` run here — its branched items were cut from the run branch while it equalled the
  // target, so the branch is empty and goes the same way.
  if (status !== 'paused' && run.mergeMode === 'pr' && typeof run.prTarget === 'string' && !run.queue.some((item) => item.stage === 'merged')) {
    removeEmptyRunBranch(projectRoot, run);
  }
  // task-48, tracker only: another machine can only tell a finished run from
  // a crashed one if the outcome is on a claim, so it is stamped on the run's
  // last-touched claimed item. Best-effort like every publish here.
  //
  // Then the sweep (spec §3): every item the run never claimed loses
  // `orchestrator:queued`, because a finished run plans nothing. NOT on
  // `paused` — a paused run still means to reach those items, and a resume
  // re-adds nothing. `abort` reaches this through its own `cmdFinish` call,
  // after its claim releases, which is the one sweep it makes: the backstop
  // for a board Stop whose server-side sweep partly failed (§3.1).
  //
  // Before either of those, #240: every claim the run still holds is given
  // back, on every status but `paused`. "Still holds" is `cmdHeartbeat`'s
  // predicate, and what it catches on an ordinary `done` or `failed` finish is
  // a `needs-answers` item — kept out of `CLAIM_RELEASE_STAGES` because a LIVE
  // run comes back to it, and a finished one never does. Without this the
  // claim outlived the run, and since going stale does not clear what the
  // board reads (bug-40, the abort comment below), the item's dispatch control
  // stayed disabled on every machine until someone ran `backlog.mjs stop` by
  // hand. `paused` keeps them for the reason it keeps the queued label: a
  // resume returns to those items. This is also `abort`'s release (bug-40) —
  // it reaches here through `cmdFinish(['--status', 'aborted'])`, after its
  // lease take, which is what authorises a `runId`-only release (bug-42).
  //
  // The reason is `aborted` for an abort and `finished` otherwise, and both
  // are deliberately NOT a `RunStage`: `claim-state.ts` reads a release
  // reason as the item's stage when it is one, so either spelling leaves the
  // item's last reported stage — `needs-answers`, say — intact on every other
  // machine's Runs page. The releases land before `trackerFinish`'s stamp,
  // which the heartbeat route accepts on a released claim, so the stamp is
  // never on a claim this run was about to hand back.
  if (projectSource(run.project) === 'github') {
    if (status !== 'paused') {
      const reason = status === 'aborted' ? 'aborted' : 'finished';
      for (const item of run.queue) {
        if (!holdsClaim(item)) continue;
        // The last chance to say why the item stopped: the hold is read off this claim's stage, and every heartbeat since the stop may have failed.
        if (item.stage === 'needs-answers') trackerHeartbeat(run, item);
        trackerRelease(run, item, reason);
      }
    }
    trackerFinish(run, status);
    if (status !== 'paused') trackerQueueLabel(run, unclaimedQueueItems(run), false);
  }
  console.log(JSON.stringify({ status }));
  return 0;
}

// The queue item carrying `claim` whose newest `stageAt` stamp is latest —
// "the item this run touched last", read off the one per-item clock the run
// file keeps. `null` for a run that never claimed anything.
function lastTouchedClaimedItem(run) {
  let best = null;
  let bestAt = -Infinity;
  for (const item of run.queue) {
    if (item.claim === undefined) continue;
    let latest = -Infinity;
    for (const stamp of Object.values(item.stageAt ?? {})) {
      const t = Date.parse(stamp);
      if (!Number.isNaN(t) && t > latest) latest = t;
    }
    if (best === null || latest > bestAt) {
      best = item;
      bestAt = latest;
    }
  }
  return best;
}

/**
 * Stamp `finished: { at, status }` on the run's last-touched claim (task-48,
 * spec §7.3) through the heartbeat route, which accepts that one field on a
 * RELEASED claim too — by now that item's terminal stage has normally
 * released it. `at` is read here, AFTER the sweep, and is not the run file's
 * `updatedAt`: the sweep publishes a `needs-answers` stage first, a heartbeat
 * on another claim, and `statusOf` (`remote-runs.util.ts`) reads any heartbeat
 * later than `at` as a run that was resumed. A stamp older than its own
 * sweep would show every such finished run as running, then as crashed.
 *
 * A run with no claimed item stamps nothing and says nothing: there is no
 * comment another machine could have found it by, which the Runs page states.
 *
 * `session` and `runId` ride along exactly as they do on every other beat
 * (bug-45). They matter more here than anywhere: `finish` normally runs in a
 * DIFFERENT session from the one that took the claim — a resumed driver, or
 * the abort session a board force stop spawns — so `runId` is the only thing
 * that makes this the same RUN, and without it the last act of a run would be
 * refused by the route that authenticates a beat.
 */
function trackerFinish(run, status) {
  const item = lastTouchedClaimedItem(run);
  if (item === null) return;
  try {
    const res = apiCall('POST', '/api/items/heartbeat', {
      project: claimProjectOf(run),
      id: claimItemId(item.id),
      commentId: item.claim.commentId,
      session: sessionIdentity() ?? run.runId,
      runId: run.runId,
      finished: { at: nowISO(), status }
    });
    if (!res.ok) console.error(`finished stamp on ${item.id} was refused: ${apiErrorText(res, 'the API refused it')}`);
  } catch (e) {
    console.error(`finished stamp on ${item.id} could not be sent: ${e.message}`);
  }
}

// The one way a `paused` run gets back to `running`, and a `--resume` session's FIRST write
// (task-17). Separate from `heartbeat` on purpose: heartbeat is a pure
// `updatedAt` re-stamp that a run makes hundreds of times and that must
// never change a status — folding "and also un-pause if paused" into it
// would mean every routine heartbeat carried the power to resurrect a run,
// including one a person paused deliberately thirty seconds ago.
//
// The single clock reading is load-bearing: `unpausedAt` and `updatedAt` are
// the SAME instant, because the first is what the pause-effectiveness
// predicate compares a request against and the second is what freshness is
// measured from. Two readings would open a window in which a request landing
// between them is judged against the wrong one.
// **It TAKES the lease rather than asserting it** (review round 1) — the one
// writing command besides `claim` and `abort` that does.
//
// A paused run carries the lease of the session that paused it, and that
// session is by definition gone: `finish --status paused` is the last thing it
// did before exiting. Asserting the lease here made a board Resume of a paused
// run exit `7` on its very first write and stop there per SKILL.md, abandoning
// the rest of that run's queue — task-17's whole pause → resume round trip,
// broken.
//
// Taking it, rather than merely skipping the check, is what makes this
// independent of the order `references/recovery.md` prints. `claim` refuses a
// run that is `running`, FRESH and led by another session, and an `unpause`
// that left the old lease in place produces exactly that state — so
// unpause-then-claim would have died one command later than it used to. Now
// either order works: whichever of the two this session runs first, it is the
// driver afterwards.
//
// It costs the guarantee nothing. Two racing resume sessions both reach
// `unpause`; the first succeeds and the second exits `1` ("this run is running,
// not paused"), which is a message, not a divergence — nothing is staged,
// dispatched or merged on the strength of an unpause. The one that got through
// holds the lease until the other's `claim` takes it, and then the later claim
// settles it exactly as it does for two resumers of a crashed run.
//
// The read, both checks and the write are ONE run-lock section (#1119): a write
// from a read that said `paused` would set a run back to `running` after an
// abort had ended it. `withRunLock` and not `mutateRun`, because this command
// takes the lease and does not assert it.
function cmdUnpause() {
  const dir = projectDir(orchHome(), resolveProjectRoot());
  const me = sessionIdentity();
  const run = withRunLock(dir, () => {
    // Read BEFORE the control file: a stop requested after the check below is then later than `unpausedAt`, so it stays effective instead of being retired by
    // a stamp that never saw it.
    const at = nowISO();
    const read = readRun(dir);

    if (read.status !== 'paused') {
      throw new OrchestrateError(`this run is ${read.status}, not paused — nothing to unpause`, 1);
    }
    // A stop on file fences the unpause (#305). The board can stop a PAUSED run, whose driver has already exited, and the stop is retired by exactly the
    // stamp this command is about to write: `unpausedAt` past the request's `requestedAt` makes it untimely, so an unpause that went through would cancel a
    // person's stop without a word. The server already refuses the board's Resume on it; this is the terminal's `--resume`. Exit `10`, the stop code, and
    // not `1`: the call is not wrong and must not be retried — the reaction is `--abort` (references/stopping.md).
    if (stopRequestEffective(readPauseRequest(read.project), read)) {
      throw new OrchestrateError(`run ${read.runId} has a stop request on file — nothing resumes a stopped run; run \`abort\` instead`, 10);
    }

    read.status = 'running';
    read.unpausedAt = at;
    read.updatedAt = at;
    // Same single clock reading as the two stamps above, and the same rule
    // `takeOverRun` follows for an unidentified caller: no id, no lease, rather
    // than a made-up one that would lock out the session that comes next.
    read.driver = me === null ? null : { sessionId: me, at };
    writeRunAtomic(dir, read);
    return read;
  });
  if (me === null) {
    console.error('warning: CLAUDE_CODE_SESSION_ID is not set — this run is now unclaimed, and the lease cannot be enforced');
  }
  console.log(JSON.stringify({ status: 'running', unpausedAt: run.unpausedAt, driver: run.driver }));
  return 0;
}

// The human-readable "queue: N/M merged" line's mode-aware replacement.
// Under `merge` mode the headline count is still `merged`, byte-identical
// to what this line has always printed when nothing has branched — that is
// the task-3 brief's case-2 regression guard. Under `branch` mode the
// headline flips to `branched`, because that is THIS run's own definition
// of "finished successfully" (design §4's `branched` is the branch-mode
// success exit, same terminal position `merged` occupies).
//
// The secondary count is never folded away, in either direction: a run
// that degraded mid-queue via `merge-mode` (see that command's own
// comment) carries items that reached `merged` before the degrade AND
// items that reached `branched` after it, and hiding either number would
// make a partially-degraded run's history unreadable — exactly the kind of
// silent loss the design doc's own post-mortem (§ "Why this exists")
// complains about. So whichever count is not the mode's own headline is
// still named, in parentheses, whenever it is nonzero.
function queueSummaryLine(run) {
  const total = run.queue.length;
  const merged = run.queue.filter((q) => q.stage === 'merged').length;
  const branched = run.queue.filter((q) => q.stage === 'branched').length;

  if (run.mergeModeEffective === 'branch') {
    const mergedBefore = merged > 0 ? ` (${merged} merged before the mode changed)` : '';
    return `${branched}/${total} branched${mergedBefore}`;
  }
  const branchedSince = branched > 0 ? ` (${branched} branched)` : '';
  return `${merged}/${total} merged${branchedSince}`;
}

function cmdStatus(argv) {
  const json = argv.includes('--json');

  const dir = projectDir(orchHome(), resolveProjectRoot());
  const run = readRun(dir);

  if (json) {
    console.log(JSON.stringify(run));
  } else {
    console.log(`${run.runId}  ${run.project}  ${run.status}`);
    console.log(`updated: ${run.updatedAt}`);
    // Only when EFFECTIVE, not merely present: a stale control file naming a
    // previous run would otherwise make every `status` call of the next run
    // read as "about to pause", which is the opposite of what it means.
    // `--json` above deliberately says nothing about it — that branch is a
    // verbatim print of the run file, and the request is not part of the run.
    const control = readPauseRequest(run.project);
    if (pauseRequestEffective(control, run)) {
      console.log(`pause requested at ${control.requestedAt}`);
    }
    // bug-39, on the same terms as the pause line above — only when
    // EFFECTIVE, and absent from `--json` for the same reason: that branch is
    // a verbatim print of the run file, and a control request is not part of
    // the run. The two lines can never both print: the predicates are
    // disjoint over one file.
    if (stopRequestEffective(control, run)) {
      console.log(`stop requested at ${control.requestedAt}`);
    }
    console.log(`queue: ${queueSummaryLine(run)}`);
    console.log(`attention: ${run.attention.length}`);
  }
  return 0;
}

// --- watch ------------------------------------------------------------
// Blocks synchronously for up to `--budget-ms`, polling once every
// `--interval-ms`: heartbeat, look for the child's session id in its own
// jsonl transcript (once — see findSessionIdInJsonl below), check whether
// the pid is still alive. Exits the moment the pid is gone (0 — the caller
// inspects what actually happened next), or once the budget elapses with
// the child still alive (3 — see OrchestrateError's own comment for why
// reusing "3" here is deliberate: the orchestrator loop's reaction to
// either "no run exists yet" or "still running, try again" is the same
// shape of retry, so this file does not mint a fresh number for a
// distinction no caller needs to act on differently). Budget default
// 540000ms (9 minutes) stays under a 10-minute Bash-tool ceiling with
// slack, which is the entire reason this command loops internally instead
// of blocking for the child's whole lifetime in one call — a caller whose
// own tool call has a wall-clock cap survives an item that runs longer than
// that cap simply by calling `watch` again.

// A synchronous sleep via `Atomics.wait` on a throwaway SharedArrayBuffer —
// Node (unlike a browser main thread) allows blocking the main thread this
// way. Chosen over shelling out to a `sleep` binary (not portable) or an
// async setTimeout loop (would require every cmdXxx function in this file,
// and `main` itself, to become promise-aware for the sake of this one
// command); this keeps cmdWatch a plain synchronous function like every
// other command here, at the cost of genuinely blocking the process for
// `ms` — which is exactly what a dedicated watch-loop child process is FOR.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// A zombie (defunct — already exited, but not yet reaped by its parent)
// process reports state `Z` from `ps -o stat=`, sometimes with a modifier
// suffix (`Z+` in the foreground process group is the common shape). Pulled
// out as its own tiny, dependency-free string check — and exported — so it
// can be unit-tested directly against known `ps` output without having to
// deterministically manufacture a real zombie process in a test. A real one
// IS constructible (this file's own test suite hit one by accident early in
// Task 5: a child reaped by a parent whose event loop was itself blocked —
// see that test's own comment), but only by relying on exactly the kind of
// timing window this fallback exists to defend against, which makes it a
// racy, platform-sensitive thing to pin a test to on purpose. Testing the
// classification directly is deterministic and just as convincing that the
// STRING CHECK itself is right; see this file's test suite for where that
// trade-off is made explicitly.
export function isZombieStatState(stat) {
  return stat.trim().startsWith('Z');
}

// `process.kill(pid, 0)` sends no signal at all, just probes whether the
// pid could be signaled — but succeeding only proves the pid is still an
// ENTRY in the process table. It does NOT distinguish a genuinely running
// process from an unreaped ZOMBIE, and `watch` is never the parent of the
// pid it polls (that pid belongs to a `claude -p` child spawned by whatever
// invoked this tool — a shell, or a later task's own supervising process —
// not by this Node process itself), so whether, and when, that pid
// actually gets reaped depends on a process tree this file has no control
// over. A zombie reading as "alive" would hang a watch loop at its own
// budget every single call, forever — the caller just keeps re-invoking
// `watch` on a pid that can never again become "not alive" by this check
// alone, since the OS keeps the table entry until something reaps it.
//
// The fallback: once `kill(pid, 0)` confirms the pid exists, confirm its
// process STATE via `ps -o stat= -p <pid>` and treat a leading `Z` (see
// isZombieStatState above) as actually dead. `ps` itself failing — not
// installed, still running at its limit, the pid raced away between the two checks, unexpected output —
// is treated as "still alive," never as "dead": the bias is deliberately
// one-directional. Worst case on a flaky `ps` probe, a truly-dead zombie
// gets reported alive for one more `watch` interval (the run just waits a
// little longer before declaring the item done) — but this function must
// NEVER report a genuinely LIVE child as dead, which would make the
// orchestrator loop move on and merge or park an item whose session is
// still actually running. Losing time is recoverable; a false "gone" is not.
//
// Residual risk this does not close: a pid can be reused by an unrelated
// process by the time this check runs (a classic TOCTOU on any pid-based
// liveness probe, not specific to this function), and a live-but-hung
// process (state `S`/`D`, not `Z`) is indistinguishable from a live-and-
// working one — this function answers "does the OS still consider this pid
// occupied by a real process," not "is the claude session making progress."
function pidAlive(pid, timeout = spawnTimeoutMs()) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code !== 'ESRCH';
  }
  const probe = runBounded('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout }, { timeoutAsResult: true });
  if (probe.error || probe.status !== 0 || !probe.stdout) return true;
  return !isZombieStatState(probe.stdout);
}

// bug-43: where `abort` gets an item's pid from, and the precedence between
// its two sources.
//
// `<dir>/logs/<id>.pid` FIRST. That file is written by the same Bash
// invocation that backgrounds the child, so it is the freshest address that
// exists for this item's live child, and the run file's copy is only ever a
// copy of it made one command later — a command the stop gate refuses, which
// is the hole this closes. The two can disagree only when a `stage --pid` was
// refused after a relaunch rewrote the file, and there the run file names a
// child that has already exited (a retry line runs only once `watch` has
// returned on the previous one). It cannot be a PREVIOUS run's file:
// `archiveSidecars` moves the whole of `logs/` into `runs/<stem>/` at the
// next `init`, and `init` refuses any run still reading `running`, so
// `<dir>/logs/` always belongs to the run being aborted.
//
// `item.pid` second, for the run whose `logs/` a person has cleared by hand.
//
// Every failure of the file — missing, unreadable, empty, whitespace-only,
// non-numeric, zero, negative, fractional — is "no answer from the file" and
// falls through to the field, never a throw. That is the posture the rest of
// `abort` takes toward sidecar evidence, and it matters more here than
// elsewhere: this runs inside a teardown that must reach its worktree
// removals whatever it finds on disk. `Number` rather than `parseInt` on
// purpose — `parseInt('12abc')` is 12, and a pid is either the whole of the
// file's contents or not a pid at all.
//
// The three guards in `cmdAbort` are unchanged and apply to whatever this
// returns: a number that came out of a file has earned them at least as much
// as one that came out of the run file.
function resolveItemPid(dir, item) {
  let fromFile;
  try {
    fromFile = Number(fs.readFileSync(dispatchPidPath(dir, item.id), 'utf8').trim());
  } catch {
    fromFile = NaN;
  }
  if (Number.isInteger(fromFile) && fromFile > 0) return fromFile;
  return Number.isInteger(item.pid) && item.pid > 0 ? item.pid : null;
}

// bug-52: the session-id half of what `resolveItemPid` does for the pid, with the precedence the other way round — and the reason it is reversed is the
// whole design. A pid file can be rewritten by a relaunch, so the freshest copy wins. A session id cannot be superseded that way: the run file's copy was
// written by `stage --session` or a `watch` tick, both of which read it out of a transcript this run dispatched, and a retry's id lives in its own
// `<id>-retry-<n>.jsonl`, not in the file read here. So a recorded id is always at least as good as anything this file could say, and is never overwritten;
// the file is read only when the field is empty, which is every stop that landed before `watch`'s first tick — the dispatch-block stop never reaches `watch`
// at all, because the second `stage --pid` refuses with `10`.
//
// Every failure of the file — missing, a directory, empty, no init event, the init event on an unterminated last line — is "no answer" and leaves the field
// null, never a throw, for `resolveItemPid`'s reason: this runs inside a teardown that must reach its worktree removals whatever it finds on disk.
// `findSessionIdInJsonl` is `watch`'s own parser, reused rather than copied, so the two readers cannot disagree about what an init event looks like.
function resolveItemSessionId(dir, item) {
  if (typeof item.sessionId === 'string' && item.sessionId !== '') return item.sessionId;
  try {
    return findSessionIdInJsonl(dispatchJsonlPath(dir, item.id));
  } catch {
    return null;
  }
}

// Pulls the session id out of the FIRST `{"type":"system","subtype":
// "init",...}` event in a `claude -p --output-format stream-json`
// transcript, tolerating a partial trailing line: the file is being
// appended to live by the very child process this command is watching, so
// the last "line" in it at any given instant may not have its trailing
// newline yet. `text.split('\n')` always puts that in-progress tail (or, if
// the file happens to currently end in a newline, a harmless empty string)
// in the array's last slot, so dropping it via `slice(0, -1)` is correct
// either way — a genuinely complete file's last real line is never the one
// being discarded. A line that fails to parse as JSON is skipped, not
// fatal — the one deliberately lenient spot in this parse, since an
// interleaved non-JSON line some future `claude` version might emit is not
// this tool's problem to solve. An outright failure to READ the file at all
// (see the caller, which is the thing that decides what counts as a wedge)
// is different from a bad line and is never swallowed here.
function findSessionIdInJsonl(file) {
  const text = fs.readFileSync(file, 'utf8');
  const completeLines = text.split('\n').slice(0, -1);
  for (const line of completeLines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (event && event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') {
      return event.session_id;
    }
  }
  return null;
}

// Pulls `permission_denials` off the LAST `{"type":"result",...}` event in
// the same kind of transcript findSessionIdInJsonl reads, and shares that
// function's two disciplines for the same two reasons: `slice(0, -1)` drops
// a possibly-partial trailing line (this file is appended to live), and an
// unparseable line is skipped rather than fatal.
//
// Why this reader exists at all: the dispatch runs under
// `--permission-mode auto` rather than `--dangerously-skip-permissions`, so
// a call the classifier refuses is now a thing that can happen. Measured on
// this machine against CLI 2.1.250, a refused call is invisible in every
// signal an orchestrator would naturally check — the tool_result comes back
// `is_error: true`, the session reads it and carries on, and the run's final
// result event still reports `subtype: "success"` and `is_error: false`
// while the process exits `0`. The ONLY machine-readable trace is this
// array. Without it, step 5 would happily merge a diff the session built
// around a command that never ran.
//
// The LAST result event, not the first, because a `--resume` retry appends
// a second one to the same transcript: reading the first would clear a run
// whose retry was the half that got refused.
//
// An absent `permission_denials` key reads as `[]` — that is a transcript
// from a CLI that predates the field, or simply a run with nothing to
// report, and neither is a reason to treat the run as unreadable. A
// transcript with no result event at all is also `[]`: that is the crashed
// session watch already has a shape for, judged by the item file as it
// always has been. Failing to READ the file, by contrast, is never
// swallowed — see cmdDenials, which turns it into an exit 1 rather than
// letting "unreadable" masquerade as "clean".
export function readPermissionDenials(file) {
  const text = fs.readFileSync(file, 'utf8');
  const completeLines = text.split('\n').slice(0, -1);
  let denials = [];
  for (const line of completeLines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (event && event.type === 'result') {
      denials = Array.isArray(event.permission_denials) ? event.permission_denials : [];
    }
  }
  return denials;
}

// Who refused a call, told by how its refusal starts. A permission check refuses a command's FORM (a multi-part command it cannot match to a rule) and a
// hook enforces a rule the user wrote, and both tell the session what to do instead; a session that then finished did so another way, and the review and
// the verify judge the result. The classifier's refusal is a verdict that the call was dangerous, so a person looks. Everything else is `unrecognised` and
// blocks too: a deny rule, a classifier that gave no verdict, and any wording Claude Code changes later.
//
// The START of the text only: hook and classifier messages quote commands, so the same phrase further in proves nothing.
//
// Never move a wording to the harmless side because it is common — only because it says nothing about the call being dangerous.
//
// The permission check words one refusal two ways: "part requires", and "parts require" as soon as two parts of the command need approval (#967).
const PERMISSION_CHECK_OPENING = /^This Bash command contains multiple operations\. The following (?:part requires|parts require) approval: /;
const REFUSAL_KINDS = [
  { kind: 'permission-check', blocking: false, opening: PERMISSION_CHECK_OPENING },
  { kind: 'hook', blocking: false, opening: /^PreToolUse:\S+ hook error: / },
  { kind: 'classifier', blocking: true, opening: /^Permission for this action was denied by the Claude Code auto mode classifier\./ }
];
const REFUSAL_MESSAGE_MAX = 500;

// `readPermissionDenials`' entries, each with the `kind` and `blocking` above and the refusal's own text as `message` — cut, because a hook can print a
// page. The text is not on the denial: it is the `tool_result` the session read, found by `tool_use_id`. A denial with no such result has a `null`
// message and blocks, because nothing says who refused it.
export function sortDenials(file) {
  const denials = readPermissionDenials(file);
  if (denials.length === 0) return [];
  const texts = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split('\n').slice(0, -1)) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const content = event?.type === 'user' ? event.message?.content : undefined;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === 'tool_result') texts.set(block.tool_use_id, toolResultText(block.content));
    }
  }
  return denials.map((denial) => {
    const text = texts.get(denial.tool_use_id) ?? null;
    const { kind, blocking } = REFUSAL_KINDS.find((k) => text !== null && k.opening.test(text)) ?? { kind: 'unrecognised', blocking: true };
    return { ...denial, kind, blocking, message: text === null ? null : text.slice(0, REFUSAL_MESSAGE_MAX) };
  });
}

// A `tool_result`'s content is a string or an array of blocks.
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  return content
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

// What `inspect` and `denials` print of the sorted refusals. The texts stay out: they are for the reviewer, who reads the saved file, not for the driver.
function printedRefusals(sorted) {
  return sorted.map(({ message, ...printed }) => printed);
}

const blockingCount = (sorted) => sorted.filter((d) => d.blocking).length;

// Writes the refused calls beside their transcript, `<name>.jsonl` → `<name>.refused.json`, for the reviewer of the diff the session built without them.
// Returns the path, or `null` when nothing was refused — and then removes what an earlier session left under that name, so a reviewer never reads a list
// that is not this session's.
function saveRefusals(jsonlFile, sorted) {
  if (!jsonlFile.endsWith('.jsonl')) throw new OrchestrateError(`--jsonl ${jsonlFile}: the refused calls are saved beside a .jsonl file only`, 1);
  const file = path.resolve(`${jsonlFile.slice(0, -'.jsonl'.length)}.refused.json`);
  try {
    if (sorted.length === 0) {
      fs.rmSync(file, { force: true });
      return null;
    }
    fs.writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`);
    return file;
  } catch (e) {
    throw new OrchestrateError(`${file}: the refused calls could not be saved (${e.message})`, 1);
  }
}

const DENIALS_USAGE = 'usage: orchestrate.mjs denials --jsonl <file> [--jsonl <file> ...] [--save]';

// Deliberately run-independent: it takes no item id, reads no run.json, and
// needs no lock. A crashed run whose run file is in whatever state a crash
// left it in must still be able to answer "did the session get refused
// anything?", and the transcript on disk is the whole of the evidence.
//
// Prints `count`, `blocking` (how many of them park the item) and the sorted refusals. `--save` also writes them down for the reviewer, as `inspect`
// does, and prints where; without it nothing is written.
//
// `--jsonl` repeats, oldest first, for one session written to several transcripts: a usage-limit continuation resumes the session in a new file, whose
// result event names only the calls refused since. The refusals are printed and counted as one list, saved beside the last file named.
function cmdDenials(argv) {
  const files = [];
  let save = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--jsonl') files.push(argv[++i]);
    else if (argv[i] === '--save') save = true;
  }
  if (files.length === 0 || files.includes(undefined)) {
    throw new OrchestrateError(DENIALS_USAGE, 1);
  }
  const sorted = files.flatMap((file) => {
    try {
      return sortDenials(file);
    } catch (e) {
      // An unreadable transcript answering "no denials" would be
      // indistinguishable from a clean run, and step 5 merges on clean. Exit
      // 1 instead, so the caller has to look.
      throw new OrchestrateError(`--jsonl ${file}: could not be read (${e.message})`, 1);
    }
  });
  const refusedFile = save ? saveRefusals(files.at(-1), sorted) : null;
  console.log(JSON.stringify({ count: sorted.length, blocking: blockingCount(sorted), refusedFile, denials: printedRefusals(sorted) }));
  return 0;
}

// --- task-27: what each dispatched session cost --------------------------
//
// The same transcript readPermissionDenials reads, asked a different
// question, and sharing that function's two disciplines for the same two
// reasons: `slice(0, -1)` drops a possibly-partial trailing line, and an
// unparseable line is skipped rather than fatal. The LAST result event, not
// the first, for readPermissionDenials' own reason — a `--resume` can append
// a second one to the same transcript, and the last is the one that
// describes the segment that just ended.
//
// Returns `null` when the transcript carries no result event at all. That is
// a killed session, and it is NOT the same thing as a session that cost
// nothing — see cmdUsage, which writes no entry for it.
//
// Every number is read through `finiteOrNull`: a field a future CLI renames
// leaves a hole rather than a `0`, because a `0` would claim the session was
// free (shared/types.ts, RunSessionUsage's own doc comment).
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// #226 / #657: how much context ONE transcript event carried — input + cache read + cache creation, a missing or non-finite term counting 0 — or `null`
// for an event that is not an assistant message carrying a `usage` object. TWIN of `contextTokensOf` in skills/backlog-retro/tools/lib/sessions.mjs (the
// retro's `context.peak` and `floor` are built from it), held by `test/guards/peak-context-twin.test.ts`: a skill's `tools/` imports no other skill's, so
// the runner's fix-mode gate and the retro's report each keep a copy, and the guard runs both over the same events so they can never disagree about which
// sessions were long. A change to one is a change to both.
export function contextTokensOf(event) {
  if (!event || typeof event !== 'object' || event.type !== 'assistant') return null;
  const u = event.message && event.message.usage;
  if (!u || typeof u !== 'object') return null;
  return (finiteOrNull(u.input_tokens) ?? 0) + (finiteOrNull(u.cache_read_input_tokens) ?? 0) + (finiteOrNull(u.cache_creation_input_tokens) ?? 0);
}

export function readSessionUsage(file) {
  const text = fs.readFileSync(file, 'utf8');
  const completeLines = text.split('\n').slice(0, -1);
  let result = null;
  // The init event's session id is the fallback for a result event that
  // carries none — read in the same pass rather than by a second call to
  // findSessionIdInJsonl, which would re-read and re-parse the whole file
  // (these transcripts run to tens of megabytes).
  let initSessionId = null;
  // #226: the largest context any one turn carried, which `fix-mode` gates a
  // fix loop on — the max of `contextTokensOf` (above) over the events, the
  // same per-event definition the retro's `context.peak` uses. `null`, not 0,
  // when no assistant event carries usage: "unmeasured" must stay
  // distinguishable from "small", because fix-mode resumes on the first.
  //
  // The LINE FRAMING differs from the retro's on purpose: this reads only
  // `completeLines`, dropping a final line with no trailing newline, because
  // it runs against a LIVE stream where that line can be half-written; the
  // retro reads finished transcripts and takes every line. Over a transcript
  // that ends in a newline the two peaks are the same number.
  let peakContextTokens = null;
  for (const line of completeLines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string' && initSessionId === null) {
      initSessionId = event.session_id;
    }
    const context = contextTokensOf(event);
    if (context !== null && (peakContextTokens === null || context > peakContextTokens)) peakContextTokens = context;
    if (event.type === 'result') result = event;
  }
  if (result === null) return null;

  const usage = result.usage && typeof result.usage === 'object' ? result.usage : {};
  // One key -> that model; several -> all of them joined, since a session
  // that spanned two models is honestly described by neither alone. No key
  // at all -> null, the same hole every numeric field leaves.
  const models = result.modelUsage && typeof result.modelUsage === 'object' ? Object.keys(result.modelUsage) : [];

  return {
    sessionId: typeof result.session_id === 'string' ? result.session_id : initSessionId,
    costUsd: finiteOrNull(result.total_cost_usd),
    turns: finiteOrNull(result.num_turns),
    inputTokens: finiteOrNull(usage.input_tokens),
    outputTokens: finiteOrNull(usage.output_tokens),
    cacheReadTokens: finiteOrNull(usage.cache_read_input_tokens),
    cacheCreationTokens: finiteOrNull(usage.cache_creation_input_tokens),
    durationMs: finiteOrNull(result.duration_ms),
    model: models.length === 0 ? null : models.join(', '),
    peakContextTokens
  };
}

// --- #628: the Claude usage limit, and the hold it records, one per account ---
//
// A child session that hits the usage limit ends looking like a crash: the process is gone, the item file is untouched, and every reader before this
// one spent a retry, a fix loop or a watchdog attempt on it — each of which hit the same wall, because the limit is per ACCOUNT, not per session. The
// work was fine; it only had to wait for the reset. So the limit is detected here, from the transcript the child already writes, and recorded once in a
// file every other spender (the watchdog, the tick) reads before it spends.
//
// What Claude Code writes when the limit is hit (CLI 2.1.x, `-p --output-format stream-json`, captured from this machine's own runs, 2026-10-19): a
// `rate_limit_event` whose `rate_limit_info.status` is `rejected`, carrying `resetsAt` in epoch SECONDS and `rateLimitType` (`five_hour`, `seven_day`, …);
// a synthetic assistant message with a top-level `error: 'rate_limit'` whose text is the human sentence; and a final `result` with `is_error: true` and
// `api_error_status: 429`. `allowed` and `allowed_warning` events ride along in every healthy session and are never a limit.
//
// The LAST result decides whether the session is limited, for readSessionUsage's reason — a `--resume` appends a second segment to the same transcript,
// and a segment that recovered is not limited by the one before it. The reset comes from the LAST `rejected` event for the same reason. The 429 or the
// `rate_limit` assistant error is required beside `is_error`, so an ordinary error result is never read as a limit. The same two line disciplines as the
// readers above: a possibly-partial last line is dropped, an unparseable line skipped. Unlike them, an unreadable file is NOT thrown: "could not tell"
// must read as "not limited", because every caller already has a failure path for a dead session and a limit is only ever a narrower answer than that.
//
// The retro counts the same limits, as `terminated: 'usage-limit'`, by a hand copy of the `limited` rule — `terminationOf` in
// `skills/backlog-retro/tools/lib/sessions.mjs`, held by `test/guards/usage-limit-twin.test.ts` — so a change to one is a change to both.
export function detectUsageLimit(file) {
  const none = { limited: false, resetsAt: null, rateLimitType: null, message: null, sessionId: null };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return none;
  }
  let sessionId = null;
  let result = null;
  let lastAssistantError = null;
  let lastAssistantText = null;
  let rejected = null;
  for (const line of text.split('\n').slice(0, -1)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string' && sessionId === null) {
      sessionId = event.session_id;
    } else if (event.type === 'rate_limit_event') {
      const info = event.rate_limit_info;
      if (info && typeof info === 'object' && info.status === 'rejected') rejected = info;
    } else if (event.type === 'assistant') {
      lastAssistantError = typeof event.error === 'string' ? event.error : null;
      const content = event.message && Array.isArray(event.message.content) ? event.message.content : [];
      const textPart = content.find((part) => part && part.type === 'text' && typeof part.text === 'string');
      lastAssistantText = textPart ? textPart.text : null;
    } else if (event.type === 'result') {
      result = event;
    }
  }
  if (result === null || result.is_error !== true) return { ...none, sessionId };
  if (result.api_error_status !== 429 && lastAssistantError !== 'rate_limit') return { ...none, sessionId };
  const resetSeconds = rejected ? finiteOrNull(rejected.resetsAt) : null;
  return {
    limited: true,
    resetsAt: resetSeconds === null ? null : new Date(resetSeconds * 1000).toISOString(),
    rateLimitType: rejected && typeof rejected.rateLimitType === 'string' ? rejected.rateLimitType : null,
    message: typeof result.result === 'string' && result.result !== '' ? result.result : lastAssistantText,
    sessionId
  };
}

// The Claude account this process runs on, or `null` when it cannot tell: `oauthAccount.accountUuid` in Claude Code's own `.claude.json` — inside
// `$CLAUDE_CONFIG_DIR` when that is set, else in the home. A folder that is set and holds no usable file is `null` and never the home's login: that login is
// another account, and a hold filed under it would stop the wrong work and leave the right work running. The id becomes part of a file name, so it is
// proved here; the rule is the server's `isAccountId` (server/src/settings/home-account.util.ts), kept by hand because `skills/` imports nothing from it.
// The tick has a twin of this function (skills/backlog-tick/tools/tick-hold.mjs); `test/guards/usage-hold-twin.test.ts` pins all three.
const ACCOUNT_ID = /^[A-Za-z0-9-]{1,64}$/;
export function ownAccountUuid(env = process.env) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR || env.HOME || os.homedir(), '.claude.json'), 'utf8'));
    const id = config?.oauthAccount?.accountUuid;
    return typeof id === 'string' && ACCOUNT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

// Beside the project directories, not inside one: the limit is the ACCOUNT's, so a hold one project's run detected holds every project's work on that
// account. One file per account, because two accounts on one machine have two limits: with one file, the later reset of one stopped the work of the other.
// `null` is `usage-hold.json`, for a login this process cannot name; readers count it for every account. orchestrate.mjs is the files' one writer
// (writeUsageHold); the server and the tick read them through twins of readUsageHold (`readHoldFiles`,
// usage-hold.util.ts; `readUsageHoldTwin`, tick-hold.mjs), which `test/guards/usage-hold-twin.test.ts` runs beside it and over what the writer writes.
export function usageHoldPath(accountUuid = null) {
  return path.join(orchHome(), accountUuid === null ? 'usage-hold.json' : `usage-hold-${accountUuid}.json`);
}

// The hold when no reset time was published: 30 minutes, the back-off the design borrowed from a tool that has lived with the same limit. Short on
// purpose — the watchdog re-checks after it, and a second limit simply writes another.
const USAGE_HOLD_FALLBACK_MS = 30 * 60 * 1000;
// The longest a hold may be: the weekly window plus a day. A reset further out than that is a bad clock or a misread field, and a hold that long would
// stall the machine until someone found the file.
const USAGE_HOLD_MAX_MS = 8 * 24 * 60 * 60 * 1000;
const USAGE_HOLD_MESSAGE_MAX = 300;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringOrNull(value) {
  return typeof value === 'string' ? value : null;
}

// The file as a hold, or `null` for anything that is not one — missing, unparseable, not an object, an `until` that is not a date, no `source`. Every
// reader treats a broken file as NO hold, never as a hold of unknown length: a corrupt file that held the machine would stall every run with nothing on
// the board saying why. A past hold is returned as it is — `nowMs` is in the signature for the twins' sake, and the callers decide what a past `until`
// means (the driver resumes; the writer replaces it).
export function readUsageHold(nowMs, accountUuid = null) {
  void nowMs;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(usageHoldPath(accountUuid), 'utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || typeof parsed.until !== 'string' || !Number.isFinite(Date.parse(parsed.until))) return null;
  if (!isPlainObject(parsed.source)) return null;
  return {
    until: parsed.until,
    resetKnown: parsed.resetKnown === true,
    detectedAt: stringOrNull(parsed.detectedAt),
    rateLimitType: stringOrNull(parsed.rateLimitType),
    message: stringOrNull(parsed.message),
    source: {
      project: stringOrNull(parsed.source.project),
      runId: stringOrNull(parsed.source.runId),
      itemId: stringOrNull(parsed.source.itemId),
      transcript: stringOrNull(parsed.source.transcript)
    }
  };
}

// The one writer. `detectedAt` is the transcript's mtime, never `nowMs`: a driver that resumes hours later and re-reads the old limit transcript must
// derive the SAME hold — already past — not a fresh 30 minutes from now. A write never shortens a hold that is later and still in the future (another
// session hit a longer window, say the weekly one, and this one only knows its five-hour reset): that file is left byte for byte and returned. Only THIS
// account's file is compared, written and returned: another account's later reset says nothing about when this one is free. Temp file + rename in the same
// directory, writeRunAtomic's shape, so a reader never sees half a hold.
export function writeUsageHold(input, nowMs, accountUuid = ownAccountUuid()) {
  let detectedMs;
  try {
    detectedMs = fs.statSync(input.transcript).mtimeMs;
  } catch {
    detectedMs = nowMs;
  }
  const resetMs = input.resetsAt === null ? NaN : Date.parse(input.resetsAt);
  const resetKnown = Number.isFinite(resetMs);
  // A clamped reset is no longer the published one, so it is shown as an estimate (`~`) like the fallback is.
  const clamped = resetKnown && resetMs > detectedMs + USAGE_HOLD_MAX_MS;
  const untilMs = !resetKnown ? detectedMs + USAGE_HOLD_FALLBACK_MS : clamped ? detectedMs + USAGE_HOLD_MAX_MS : resetMs;

  const existing = readUsageHold(nowMs, accountUuid);
  if (existing !== null) {
    const existingMs = Date.parse(existing.until);
    if (existingMs > nowMs && existingMs > untilMs) return existing;
  }

  const hold = {
    until: new Date(untilMs).toISOString(),
    resetKnown: resetKnown && !clamped,
    detectedAt: new Date(detectedMs).toISOString(),
    rateLimitType: input.rateLimitType,
    message: input.message === null ? null : input.message.slice(0, USAGE_HOLD_MESSAGE_MAX),
    source: { project: input.project, runId: input.runId, itemId: input.itemId, transcript: input.transcript }
  };
  const dir = orchHome();
  fs.mkdirSync(dir, { recursive: true });
  const target = usageHoldPath(accountUuid);
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(hold, null, 2) + '\n');
  fs.renameSync(tmp, target);
  return hold;
}

// What `watch` and `inspect` both do on a limited transcript: write (or keep) this account's hold, then stamp the queue item with `limit`, the record
// `reconcile` reads to suggest `resume-after-limit` after a crash or a resume. The stamp is the run file's own copy of the outage, beside the hold file
// rather than instead of it: the hold is the account's (another project's run may have written it, and a person may delete it), the stamp is this
// item's. `until` is the hold now on disk for this account, which is never earlier than this transcript's own reset. `stage --session` drops the stamp (cmdStage).
function recordUsageLimit(dir, itemId, jsonlFile, detected) {
  const run = readRun(dir);
  const hold = writeUsageHold(
    {
      resetsAt: detected.resetsAt,
      rateLimitType: detected.rateLimitType,
      message: detected.message,
      transcript: path.resolve(jsonlFile),
      project: run.project,
      runId: run.runId,
      itemId
    },
    Date.now()
  );
  mutateRun(dir, (current) => {
    findQueueItem(current, itemId).limit = { at: nowISO(), until: hold.until, transcript: path.resolve(jsonlFile) };
    current.updatedAt = nowISO();
  });
  return hold;
}

// Which dispatch a transcript belongs to, from its FILE NAME and never from
// its content — SKILL.md names three shapes (`<id>.jsonl`,
// `<id>-retry-<n>.jsonl`, `<id>-fix-<n>.jsonl`), `references/usage-limit.md`
// the fourth (`<id>-limit-<n>.jsonl`), and the content genuinely
// cannot tell them apart: `claude -p --resume` keeps the session id it was
// handed, so an item's first transcript and its fix loop's report the same
// session (verified against this machine's own task-22 pair, 2026-09-07).
//
// `null` for a name matching none of the four, which cmdUsage turns into an
// exit 1. Deliberately strict rather than defaulting to `execute`: the
// realistic way to get here is passing ANOTHER item's transcript, and a
// silent default would file that item's cost against this one forever.
function transcriptSlot(itemId, file) {
  const base = path.basename(file).replace(/\.jsonl$/, '');
  if (base === itemId) return { kind: 'execute' };
  const retry = new RegExp(`^${escapeForRegExp(itemId)}-retry-(\\d+)$`).exec(base);
  if (retry) return { kind: 'retry', loop: Number(retry[1]) };
  const fix = new RegExp(`^${escapeForRegExp(itemId)}-fix-(\\d+)$`).exec(base);
  if (fix) return { kind: 'fix', loop: Number(fix[1]) };
  // #628: the continuation of a session the usage limit cut off — `references/usage-limit.md` launches it under the next free `<n>`. A slot of its own,
  // never a reuse of `retry`/`fix`: a continuation is neither a failure nor a review round, and filing its cost under one of those would bump a counter
  // that the limit, by the rule this feature exists for, never touches.
  const limit = new RegExp(`^${escapeForRegExp(itemId)}-limit-(\\d+)$`).exec(base);
  if (limit) return { kind: 'limit', loop: Number(limit[1]) };
  return null;
}

// Item ids are `^[a-z]+-\d+$` (backlog.mjs enforces it), so nothing that
// reaches here can carry a metacharacter today. Escaped anyway, because the
// alternative is a regex whose safety depends on a rule enforced in another
// tool's file.
function escapeForRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// An entry's identity: the transcript slot, not the session id. See
// transcriptSlot above and RunSessionUsage's own doc comment for why the
// obvious key does not work.
function usageSlotKey(entry) {
  return `${entry.kind}#${entry.loop ?? ''}`;
}

// A transcript's slot from its file name, or the refusal that tells the caller which three names are legal.
function transcriptSlotOrThrow(itemId, jsonlFile) {
  const slot = transcriptSlot(itemId, jsonlFile);
  if (slot === null) {
    throw new OrchestrateError(
      `--jsonl ${jsonlFile}: a transcript for ${itemId} must be named ` +
        `${itemId}.jsonl, ${itemId}-retry-<n>.jsonl, ${itemId}-fix-<n>.jsonl or ${itemId}-limit-<n>.jsonl — ` +
        `the file name is what says which dispatch this is, and the transcript itself cannot`,
      1
    );
  }
  return slot;
}

// The write half of `usage`, shared with `inspect`. It takes the item's id and never a caller's read of the run, so the entry always lands on the read
// `mutateRun` takes under the lock. Returns the entry.
function applyUsageEntry(dir, itemId, slot, parsed) {
  const entry = { ...parsed, kind: slot.kind, endedAt: nowISO() };
  if (slot.loop !== undefined) entry.loop = slot.loop;
  const key = usageSlotKey(entry);

  const run = mutateRun(dir, (current) => {
    const item = findQueueItem(current, itemId);
    // `?? []` covers a queue item written before this field existed, which a
    // `--resume` against an older run file genuinely produces. Replace-by-slot
    // rather than append-always, so a resumed driver re-running this over a
    // transcript it already recorded (references/recovery.md) leaves one entry
    // rather than two; every OTHER slot is copied through untouched, which is
    // what keeps a fix loop's entry beside the first session's.
    const existing = item.usage ?? [];
    const replaced = existing.some((e) => usageSlotKey(e) === key);
    item.usage = replaced ? existing.map((e) => (usageSlotKey(e) === key ? entry : e)) : [...existing, entry];
    current.updatedAt = nowISO();
  });
  // task-47: a command that changed the item's fields publishes them. After
  // the write and outside the lock, best-effort, and a no-op for a files project.
  if (projectSource(run.project) === 'github') trackerHeartbeat(run, findQueueItem(run, itemId));
  return entry;
}

// Named `usage` for the command, which collides awkwardly with this file's
// `<CMD>_USAGE` convention for help strings. Kept anyway: the command name a
// person types matters more than the constant name nobody does.
const USAGE_USAGE = 'usage: orchestrate.mjs usage <itemId> --jsonl <file>';

// The one writer of RunQueueItem.usage. Run at inspect time (SKILL.md §5),
// on the same Bash invocation as `stage <id> inspecting`, so it costs the
// driver no extra turn — which is the whole reason it is a command of its
// own rather than something `stage` grew a flag for: `stage` is called from
// a dozen places that have no transcript to point at.
//
// Subject to the driver lease like every other mutating command (exit 7).
// Unlike `denials`, which is deliberately run-independent because a crashed
// run must still be able to answer "was anything refused", this one WRITES
// the run file — so it is exactly as bound by the lease as `stage` is.
function cmdUsage(argv) {
  const itemId = argv[0];
  let jsonlFile;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--jsonl') jsonlFile = argv[++i];
  }
  if (!itemId || jsonlFile === undefined) {
    throw new OrchestrateError(USAGE_USAGE, 1);
  }

  // Before the run file is opened: a bad file name is a problem with this
  // call, and the caller has to be told which of the four shapes it should
  // have used rather than being told the item is fine and the entry landed.
  const slot = transcriptSlotOrThrow(itemId, jsonlFile);

  const dir = projectDir(orchHome(), resolveProjectRoot());
  // Refusals only, so a bad call is refused before the transcript is read. The write takes its own read.
  const seen = readRun(dir);
  assertDriver(seen);
  findQueueItem(seen, itemId);

  let parsed;
  try {
    parsed = readSessionUsage(jsonlFile);
  } catch (e) {
    // An unreadable transcript is exit 1 for cmdDenials' reason restated:
    // "could not read it" must never be recorded as, or mistaken for, "there
    // was nothing to record".
    throw new OrchestrateError(`--jsonl ${jsonlFile}: could not be read (${e.message})`, 1);
  }

  // A killed session: the transcript stops mid-flight and never reaches its
  // result event. Nothing is written and the run file is left byte-identical
  // — an absent entry is the honest record, where a zero-valued one would
  // claim the session was free. Exit 0 rather than 1 because the caller did
  // nothing wrong and has nothing to retry: the inspect step that follows is
  // already about to notice the session died.
  if (parsed === null) {
    console.error(`no result event in ${jsonlFile}: nothing recorded for ${itemId} (the session did not finish)`);
    return 0;
  }

  const entry = applyUsageEntry(dir, itemId, slot, parsed);
  console.log(JSON.stringify({ id: itemId, usage: entry }));
  return 0;
}

const WATCH_USAGE = 'usage: orchestrate.mjs watch <itemId> --pid <p> --jsonl <file> [--interval-ms 30000] [--budget-ms 540000]';

function cmdWatch(argv) {
  const itemId = argv[0];
  let pidArg;
  let jsonlFile;
  let intervalMs = 30_000;
  let budgetMs = 540_000;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--pid') pidArg = argv[++i];
    else if (argv[i] === '--jsonl') jsonlFile = argv[++i];
    else if (argv[i] === '--interval-ms') intervalMs = Number(argv[++i]);
    else if (argv[i] === '--budget-ms') budgetMs = Number(argv[++i]);
  }

  if (!itemId || pidArg === undefined || jsonlFile === undefined) {
    throw new OrchestrateError(WATCH_USAGE, 1);
  }
  const pid = Number(pidArg);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new OrchestrateError(`--pid must be a positive integer: ${pidArg}`, 1);
  }
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) {
    throw new OrchestrateError(`--interval-ms must be a positive integer: ${intervalMs}`, 1);
  }
  if (!Number.isInteger(budgetMs) || budgetMs <= 0) {
    throw new OrchestrateError(`--budget-ms must be a positive integer: ${budgetMs}`, 1);
  }

  const dir = projectDir(orchHome(), resolveProjectRoot());

  // Fail fast, before any sleeping happens: an unknown item (or no run at
  // all — readRun's own code-3 "no run exists") is a problem with THIS
  // call, independent of how long the loop below would otherwise run.
  findQueueItem(readRun(dir), itemId);

  let sessionId = null;
  // The budget is wall time, not a count of intervals slept (#586). Each tick does real work between sleeps — a jsonl scan, a run-file write and, on a
  // tracker project, an `apiCall` heartbeat that can take up to `API_CALL_TIMEOUT_MS` against a stuck server — so summing `intervalMs` undercounted the
  // budget by every tick's own cost, and a `watch --budget-ms 480000` whose heartbeat hung could hold the driver's Bash call far past the eight minutes it
  // was promised. Reading the clock each pass makes the promise hold whatever a tick costs.
  const startedAt = Date.now();
  let checks = 0;
  for (;;) {
    const jsonlExists = fs.existsSync(jsonlFile);
    let newlyFoundSessionId = null;
    if (jsonlExists) {
      if (sessionId === null) {
        try {
          newlyFoundSessionId = findSessionIdInJsonl(jsonlFile);
        } catch (e) {
          // Anything but ENOENT here (existsSync above already ruled that
          // out) — e.g. `--jsonl` naming a directory — is the "parse
          // wedge" the exit-code contract names: fatal on whichever check
          // hits it, unlike a merely MISSING file below, which gets one
          // interval of grace.
          throw new OrchestrateError(`--jsonl ${jsonlFile}: could not be read (${e.message}) — this is a parse wedge, not a transient miss`, 1);
        }
        if (newlyFoundSessionId !== null) sessionId = newlyFoundSessionId;
      }
    } else if (checks > 0) {
      throw new OrchestrateError(`--jsonl file not found after the first interval: ${jsonlFile}`, 1);
    }
    checks++;

    // One read-modify-write per tick: the heartbeat's updatedAt bump and a
    // freshly-discovered session id (if any) land in the SAME write, via
    // applyQueueItemFields — the exact function `stage --session` itself
    // uses (see that function's own header comment for why that reuse
    // matters, not just that it is convenient). Under the run lock (#349),
    // because `verify` writes this same file concurrently: a tick that read
    // before verify's write and wrote after it used to put back the item's
    // old `verification` array. The stop check reads inside the lock too;
    // the kill and the tracker heartbeat run after it is released.
    let stopRequested = false;
    let run;
    try {
      run = mutateRun(dir, (current) => {
        /* bug-39: the tick that keeps the run alive is also the tick that learns
           a person ended it — within one `--interval-ms` rather than at the next
           item boundary, which a session forty minutes into a build never
           reaches.

           **This is the one place in the system that holds a live child's pid**,
           which is why the kill belongs here and nowhere else. It is the pid this
           very command was GIVEN (`--pid`), recorded by the dispatch that started
           the child — never a pattern. A `pkill -f`-shaped teardown matches every
           process on the machine and a headless run has no way to know which of
           them belong to the person at the keyboard.

           Before the heartbeat write, deliberately: a run being stopped should
           not have its `updatedAt` pushed forward by the very tick that noticed,
           because that freshness is read by `takeOverRun` and would extend the
           window in which an abort from anywhere else is refused.

           `SIGTERM`, not `SIGKILL`: the child is a `claude -p` process that owns
           a transcript it is still appending to, and `usage`/`denials` read that
           file afterwards. A refusal to signal (the child raced away, or the pid
           is no longer ours) is swallowed — the exit code is what the caller acts
           on, and a stop that could not reach the child still has to reach
           `--abort`. */
        if (stopRequestEffective(readPauseRequest(current.project), current)) {
          stopRequested = true;
          if (newlyFoundSessionId === null) return false;
          applyQueueItemFields(findQueueItem(current, itemId), { session: newlyFoundSessionId });
          return true;
        }
        if (newlyFoundSessionId !== null) {
          applyQueueItemFields(findQueueItem(current, itemId), { session: newlyFoundSessionId });
        }
        current.updatedAt = nowISO();
        return true;
      });
    } catch (e) {
      // Only the stop path's session-id write is best-effort (bug-50 below); a
      // lock timeout, a foreign driver or a failed heartbeat write still ends
      // the watch, exactly as before the lock existed.
      if (!stopRequested) throw e;
      console.error(`could not record ${itemId}'s session id ${newlyFoundSessionId} before stopping: ${e.message}`);
    }

    if (stopRequested) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* already gone, or not ours any more — the exit code below is what the caller acts on */
      }
      /* bug-50, the sibling of bug-43's null pid: this tick may be the one that FIRST read the child's session id out of the jsonl, and returning here would
         discard a fact already read off disk — there is no later tick, and `stage --session` never runs again on a run that is ending. So the id is
         persisted on the way out, as its own write. (Since bug-52 `cmdAbort` also fills an EMPTY field from `logs/<id>.jsonl`, but only the dispatch's own
         log — this write is still the one that holds for a `watch` pointed at any other file, a retry's among them.)

         The `updatedAt` bump is deliberately NOT repeated: that is the one property the early return above exists to protect, since `takeOverRun` reads the
         run's freshness to decide whether an abort from elsewhere is refused, and a stop that pushed it forward would extend the window in which the abort
         that ends this run is turned away. A session id is not a freshness signal and no predicate branches on it, so writing it costs that protection
         nothing. Best-effort in the same spirit as the kill above: a run file that cannot be written is not a reason to withhold EXIT_STOP_REQUESTED from a
         caller whose child has already been signalled. Written inside the `mutateRun` above, before this kill, so the lock is never held across it. */
      console.error(`a stop was requested for this run — signalled pid ${pid} and stopped watching ${itemId}. End the run with \`--abort\` (\`references/stopping.md\`, "Stopping").`);
      return EXIT_STOP_REQUESTED;
    }

    /* task-47: the tick that keeps the RUN alive keeps the CLAIM alive too.
       This is the one heartbeat that matters most — a dispatched session can
       run for an hour with nothing else calling a command, and a claim with no
       heartbeat is retired by the next contestant after fifteen minutes. Every
       other caller in this file publishes state because the item changed; this
       one publishes it because time passed.

       Still best-effort, and still after the local write. A tick that cannot
       reach the API prints one line and keeps watching the child, which is
       what it is actually for. */
    if (projectSource(run.project) === 'github') trackerHeartbeat(run, findQueueItem(run, itemId));

    if (!pidAlive(pid)) {
      // #628: only once the child is gone, and only after this tick's stop check above — a stop still wins over a limit, because a person ending the
      // run is not a reason to wait for a reset. A limited transcript is recorded and answered with exit 12 and ONE stdout line, the JSON the driver
      // forks on (a future `until` ends its turn; a past one continues the item). Anything else is today's exit 0, the transcript left to Inspect.
      const detected = detectUsageLimit(jsonlFile);
      if (detected.limited) {
        const hold = recordUsageLimit(dir, itemId, jsonlFile, detected);
        console.log(JSON.stringify({ limit: { until: hold.until, resetKnown: hold.resetKnown } }));
        return EXIT_USAGE_LIMIT;
      }
      return 0;
    }

    const left = budgetMs - (Date.now() - startedAt);
    if (left <= 0) return 3;

    sleepSync(Math.min(intervalMs, left));
  }
}

// --- keepalive (#951) -------------------------------------------------------
//
// A driver in a review makes no call to this tool: SKILL.md §7 dispatches its reviewers in the foreground and waits, and a review can take longer than
// RUN_STALE_MS. Nothing else stamps run.json then — `watch` belongs to a dispatched session and `verify` to its commands — so a healthy run read as crashed,
// and the board's watchdog resumed it: a second driver, handed a lease `takeOverRun` had every reason to call dead. `keepalive` is the helper the driver
// starts in the background beside the review, stamping the run on the driver's behalf.
//
// It stamps for a driver that is THERE, never instead of one: an unconditional beat would keep a run whose driver died reading as healthy, which is the one
// thing `updatedAt` exists to rule out. So it finds the driver's own process first, and stops the moment that process is gone.

// The three functions below are TWINS of the ones in `skills/backlog/tools/backlog.mjs` — `claudeConfigDir`, `procStartOf` and
// `registryEntryRunning` — copied because a skill's tools import nothing from another skill's. That file carries the reasoning (bug-48, bug-49);
// `test/guards/session-registry-twin.test.ts` runs both over one table, so a change to one copy is a change to both.
function claudeConfigDir(env) {
  return env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
}

// Field 22 of `/proc/<pid>/stat`, the start time Claude Code records as `procStart` on Linux; `null` where there is no `/proc`.
function procStartOf(pid) {
  let stat;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return fields[19] ?? null;
}

// `kill(pid, 0)` answers for the pid; where `/proc` can say when it started, the entry's all-digits `procStart` must match, so a reused pid is not the session.
function registryEntryRunning(entry) {
  try {
    process.kill(entry.pid, 0);
  } catch (e) {
    if (e.code !== 'EPERM') return false;
  }
  const recorded = String(entry.procStart ?? '');
  if (!/^\d+$/.test(recorded)) return true;
  const actual = procStartOf(entry.pid);
  return actual === null || actual === recorded;
}

// The running process of `session`, out of Claude Code's own registry (`<configDir>/sessions/<pid>.json`). Twin of `holdingSessionEvidence`, less its
// self-check: that one asks about ANOTHER session and first proves it can find its own, and here the session asked about is this one, so not finding it is
// already the refusal. The same three answers, `unknown` for anything in the registry this build does not understand; `alive` carries the entry itself, which
// `keepalive` re-tests on every tick. Exported for the guard alone.
export function sessionProcessEvidence(session, env = process.env) {
  const dir = path.join(claudeConfigDir(env), 'sessions');
  let names;
  try {
    names = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .sort();
  } catch {
    return { state: 'unknown', why: `${dir} could not be read` };
  }
  const entries = [];
  for (const name of names) {
    const file = path.join(dir, name);
    let entry;
    try {
      entry = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return { state: 'unknown', why: `${file} could not be read as JSON` };
    }
    if (entry === null || typeof entry !== 'object' || typeof entry.sessionId !== 'string' || !Number.isInteger(entry.pid)) {
      return { state: 'unknown', why: `${file} carries no sessionId and pid this build understands` };
    }
    entries.push({ file, entry });
  }
  for (const { file, entry } of entries) {
    if (entry.sessionId === session && registryEntryRunning(entry)) return { state: 'alive', file, pid: entry.pid, entry };
  }
  return { state: 'gone', why: `${dir} holds no running entry for this session (${session})` };
}

const KEEPALIVE_USAGE = 'usage: orchestrate.mjs keepalive <itemId> [--interval-ms 60000] [--max-ms 3600000]';

// Beats until the review it was started for is over, then prints one line, `{ id, beats, ended }`, and exits 0. Nothing waits for it and nothing stops it: it
// ends itself, and `ended` says on what —
//   `driver-gone`  the driver's process is not running any more. Checked first, so a dead driver gets no further beat.
//   `run`          the run is not `running` (or is not the run this started on): finished, paused or archived.
//   `stop`         a stop is effective. No stamp, for `watch`'s reason: `takeOverRun` reads that freshness and would refuse the abort.
//   `stage`        the item is not `reviewing`: the driver moved it on.
//   `cap`          `--max-ms` has passed since the start. The one bound on a driver that is running and doing nothing, which no process check can see.
// A PAUSE ends nothing: a paused run still finishes the item it has.
//
// The checks and the stamp are one `mutateRun`, so a beat can only land on a run file that says `reviewing` right then, and never puts an older one back. The
// claims are heartbeated after it, outside the lock. A lock this tick could not get is one stderr line and the next tick's business — ending on it would leave
// the rest of the review uncovered — while a foreign lease (7) or a run file that is gone (3) ends the helper like any other command.
function cmdKeepalive(argv) {
  const itemId = argv[0];
  let intervalMs = 60_000;
  let maxMs = 3_600_000;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--interval-ms') intervalMs = Number(argv[++i]);
    else if (argv[i] === '--max-ms') maxMs = Number(argv[++i]);
    else throw new OrchestrateError(KEEPALIVE_USAGE, 1);
  }
  if (!itemId || itemId.startsWith('--')) throw new OrchestrateError(KEEPALIVE_USAGE, 1);
  for (const [flag, value] of [
    ['--interval-ms', intervalMs],
    ['--max-ms', maxMs]
  ]) {
    if (!Number.isInteger(value) || value <= 0) throw new OrchestrateError(`${flag} must be a positive integer: ${value}`, 1);
  }

  const dir = projectDir(orchHome(), resolveProjectRoot());
  const started = readRun(dir);
  findQueueItem(started, itemId);

  const session = sessionIdentity();
  if (session === null) {
    throw new OrchestrateError('keepalive needs CLAUDE_CODE_SESSION_ID to find the driver it beats for — nothing was written', 1);
  }
  const driver = sessionProcessEvidence(session);
  if (driver.state !== 'alive') {
    throw new OrchestrateError(`keepalive cannot find its driver's process: ${driver.why} — nothing was written`, 1);
  }

  const startedAt = Date.now();
  let beats = 0;
  let ended = null;
  while (ended === null) {
    if (!registryEntryRunning(driver.entry)) {
      ended = 'driver-gone';
      break;
    }
    try {
      const run = mutateRun(dir, (current) => {
        if (current.status !== 'running' || current.runId !== started.runId) ended = 'run';
        else if (stopRequestEffective(readPauseRequest(current.project), current)) ended = 'stop';
        else if (findQueueItem(current, itemId).stage !== 'reviewing') ended = 'stage';
        if (ended !== null) return false;
        current.updatedAt = nowISO();
        return true;
      });
      if (ended !== null) break;
      beats++;
      heartbeatHeldClaims(run);
    } catch (e) {
      if (!(e instanceof RunLockTimeout)) throw e;
      console.error(e.message);
    }
    if (Date.now() - startedAt >= maxMs) ended = 'cap';
    else sleepSync(intervalMs);
  }
  console.log(JSON.stringify({ id: itemId, beats, ended }));
  return 0;
}

// --- verify -------------------------------------------------------------
// Resolves the project's own proof commands (backlog/verify.json, else
// package.json's test/typecheck/build scripts) plus the item's own fenced
// `## Done when` commands (Task 4's own extractDoneWhenCommands, reused
// verbatim rather than re-parsed — see that function's own comment for the
// convention it recognizes), runs every one of them in `--cwd` regardless
// of an earlier failure (a red command must never hide a second one), and
// records `{cmd, ok, tail}` rows onto the queue item's `verification`
// array. `--cwd` names the WORKTREE to run in and to read
// `backlog/verify.json` / `package.json` / the item file from; it is a
// completely separate directory from the one resolveProjectRoot() walks up
// from (this process's own cwd, always the project root) — see
// resolveProjectRoot's own long comment for exactly why that split exists,
// and why `verify` takes `--cwd` explicitly instead of being run from
// inside the worktree the way a naive port of `stage`'s style might do.

function isPnpmManaged(cwd, pkg) {
  if (fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))) return true;
  return typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('pnpm');
}

// The "obvious" package.json scripts, in the fixed order the brief names:
// test, typecheck, build. Only scripts that actually exist are included —
// a project with just a `test` script gets exactly one command, never two
// more that are guaranteed to fail as "missing script."
function packageJsonVerifyCommands(cwd) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  } catch {
    return [];
  }
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const runner = isPnpmManaged(cwd, pkg) ? 'pnpm run' : 'npm run';
  return ['test', 'typecheck', 'build'].filter((name) => scripts[name] !== undefined).map((name) => `${runner} ${name}`);
}

// The item's own `## Done when` fenced commands, read from `cwd`'s copy of
// the item file (open/ or done/ — see findItemFilePath's own comment for
// why both are searched). A missing item file, or a body with no `## Done
// when` section at all, both resolve to "nothing extra" rather than an
// error — mirroring findUnresolvedCommands' own tolerant style in the gate
// section above.
// `snapshotPath` (task-47) is where a TRACKER item's text is: there is no item
// file in the worktree to find, so the `## Done when` block is read from the
// snapshot `snapshot <n>` wrote under the run-state directory. `null` — every
// files call — keeps the search exactly as it was.
//
// A missing snapshot resolves to "nothing extra" rather than an error, the
// same tolerance a missing item file already gets: the caller's own exit `5`
// ("nothing resolvable to verify with") is the right answer for an item that
// has no proof commands anywhere, and it says so far better than a throw here
// would.
function itemDoneWhenCommands(cwd, itemId, snapshotPath = null) {
  const doneWhen = itemDoneWhenSection(cwd, itemId, snapshotPath);
  return doneWhen === undefined ? [] : extractDoneWhenCommands(doneWhen);
}

// The `## Done when` section's text itself, or `undefined` for every case the
// function above reads as "nothing extra". Split out for bug-253's re-check in
// `cmdVerify`, which needs the text — `findUnresolvedCommands` takes a
// section, not a command list — and must read the SAME bytes the commands come
// from, never a second fetch that could differ from the first.
function itemDoneWhenSection(cwd, itemId, snapshotPath) {
  let body;
  if (snapshotPath !== null) {
    if (!fs.existsSync(snapshotPath)) return undefined;
    // The WHOLE file is the body. A snapshot has no frontmatter fence — an
    // issue has no frontmatter to snapshot — so running it through
    // `parseItemForGate` would answer `body: ''` for every well-formed one.
    body = fs.readFileSync(snapshotPath, 'utf8');
  } else {
    const found = findItemFilePath(cwd, itemId);
    if (!found) return undefined;
    ({ body } = readItemForGate(found.path));
  }
  return extractSection(body, 'Done when');
}

// Base commands (verify.json's own `commands` array when it resolves to
// one, else the package.json fallback) unioned with the item's own
// Done-when commands, de-duplicated while preserving first-occurrence
// order — a Done-when block routinely repeats the project's own baseline
// command (`pnpm test` is the obvious one), and running the identical
// command twice would only double the wall-clock cost of every verify call
// for zero extra proof.
function resolveVerifyCommands(cwd, itemId, snapshotPath = null) {
  let base;
  const verifyJsonPath = path.join(cwd, 'backlog', 'verify.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(verifyJsonPath, 'utf8'));
    if (Array.isArray(parsed.commands)) {
      // Every entry must be a string BEFORE it ever reaches runVerifyCommand
      // below — that function hands `cmd` straight to `spawnSync(cmd, ...)`,
      // which throws a raw, uncaught TypeError ("The argument must be of
      // type string") for anything else. That would blow straight through
      // main()'s own try/catch (it only converts OrchestrateError instances
      // to a clean exit code — see main's own comment) and dump a Node
      // stack trace at whoever ran this command, for what is really just a
      // malformed project file. Same "validate before mutate" ordering as
      // everywhere else in this file: this check runs before verify has
      // touched run.json at all, so a bad verify.json still writes nothing.
      const badEntry = parsed.commands.find((c) => typeof c !== 'string');
      if (badEntry !== undefined) {
        throw new OrchestrateError(`${verifyJsonPath}: "commands" must be an array of strings, found ${JSON.stringify(badEntry)}`, 1);
      }
      base = parsed.commands;
    } else {
      base = packageJsonVerifyCommands(cwd);
    }
  } catch (e) {
    // Our OWN deliberate throw above must escape this catch untouched — it
    // is not "verify.json doesn't parse," it is "verify.json parses fine
    // and is wrong," and those two need different outcomes (a clean error
    // vs. a silent fallback to package.json).
    if (e instanceof OrchestrateError) throw e;
    // no backlog/verify.json here, or it doesn't parse at all — package.json
    // scripts is the only other place a baseline command can come from.
    base = packageJsonVerifyCommands(cwd);
  }

  const seen = new Set();
  const all = [];
  for (const cmd of [...base, ...itemDoneWhenCommands(cwd, itemId, snapshotPath)]) {
    if (seen.has(cmd)) continue;
    seen.add(cmd);
    all.push(cmd);
  }
  return all;
}

// 64 MiB, against Node's own 1 MiB default — see runVerifyCommand for the
// measured failure that number exists to prevent. Generous rather than
// unbounded on purpose: a bound this far past any real test suite's console
// output still stops a runaway command from taking this process's memory
// down with it, which `maxBuffer: Infinity` would not.
const VERIFY_MAX_BUFFER = 64 * 1024 * 1024;

// "Last 20 lines" stops bounding anything when a command emits no newlines —
// a progress bar rewriting itself with \r, or a single enormous JSON blob, is
// ONE line, and with the buffer above raised to 64 MiB that one line could
// now be 64 MiB long in a file the board loads on every poll. So the row is
// clamped by characters as well as by lines, from the END (a failure's last
// words are the diagnostic ones). 8 KiB is roughly 20 lines of very long
// output — wide enough that no realistic 20-line tail is touched by this,
// narrow enough that run.json stays a state file rather than a log.
const VERIFY_TAIL_MAX_CHARS = 8 * 1024;

// The longest one verify command may run before it is killed and recorded
// red (#585; runVerifyCommand has the failure it prevents). An hour, because
// the bound exists to end a command that will NEVER exit, not to judge a
// slow one: this repo's whole `pnpm test` is minutes, a large project's suite
// or build can be tens of minutes, and a bound that cut a healthy suite short
// would send a fix loop after code that was never broken — the ENOBUFS
// lesson above, again. Per command, not per verify: the commands run one
// after another, so a verify of N commands is bounded at N hours.
// `BM_VERIFY_TIMEOUT_MS` overrides it — the seam the test that pins it uses,
// as `BM_RUN_LOCK_TIMEOUT_MS` is for the run lock.
const VERIFY_TIMEOUT_MS = 60 * 60 * 1000;

function verifyTimeoutMs() {
  const raw = Number(process.env.BM_VERIFY_TIMEOUT_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : VERIFY_TIMEOUT_MS;
}

// "60 min" for the shipped bound, "400 ms" for a test's — whole minutes only
// when the value is one, so the row never rounds a bound it reports.
function formatVerifyTimeout(ms) {
  return ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms} ms`;
}

// Runs one command through a shell (so a plain string like `pnpm run test`
// or a `## Done when` line works exactly as typed, with no argv-splitting
// of this tool's own to get wrong), captures combined stdout+stderr, and
// keeps only the last 20 lines and at most VERIFY_TAIL_MAX_CHARS of them —
// shared/types.ts's own RunVerification doc comment: "enough to diagnose,
// not the whole log."
//
// `maxBuffer` is passed explicitly because Node's default is 1 MiB and what
// it does at that limit is not an error but a lie. Measured on this machine,
// on a command that exits 0 and prints ~1.6 MiB:
//
//   default : {"status":null,"signal":"SIGTERM","err":"ENOBUFS","len":1049598}
//   64 MiB  : {"status":0,"signal":null,"len":1620000}
//
// The child is KILLED, so `result.status === 0` evaluates `null === 0` and a
// green suite is recorded red — with a tail of perfectly ordinary passing
// output. Unattended that is worse than a crash: backlog-orchestrate's §8
// feeds the "failure" into a fix loop, asks the executor session to fix tests
// that were never broken, spends every loop the run allows the same way, and
// parks the item on a healthy tree. And it would do that to EVERY item in the queue,
// because the cause is the project's output volume, not the item's code.
//
// `result.error` is then its own outcome, never folded into "the command
// failed". ENOENT/EACCES (the shell itself could not be spawned), E2BIG (a
// command string past the OS argument limit) and a still-conceivable ENOBUFS
// all mean *we could not run this command*, which is a different thing to
// hand a fix loop than *the command ran and reported failure*. Both stay
// `ok: false` — neither is proof the item works, and the merge gate must be
// shut for either — but the recorded row now says which one happened, so
// nobody is sent to debug a suite that never executed.
//
// `env` is `verifyEnv(process.env)`, never the driver's environment verbatim
// (#294). Measured in run-20261017-190335 on #285: a driver launched from the
// claude-agents-dashboard inherited `COREPACK_ROOT` from that server's own
// `pnpm`, and with Homebrew's pnpm 11 ahead of the nvm corepack shim on PATH,
// pnpm read the variable as "corepack invoked me" and refused the
// `packageManager` pin (`Corepack invoked pnpm with this version`) instead of
// switching to it — `test`, `typecheck` and `build` all red before a line of
// them ran, on code that had nothing to do with it. With the variable gone
// pnpm's own version management switches and the checks run. PATH itself is
// deliberately left alone: reordering a person's PATH from `engines` or
// `.nvmrc` is guessing at their toolchain, and the leaked variable — not the
// PATH order — is what turned "wrong pnpm first" into "every check red".
//
// `timeout` bounds every command at `verifyTimeoutMs()` (#585). Without it a
// command that never exits — a Jest open handle, a watch-mode script, a dev
// server a `## Done when` line starts — blocked here forever, and nothing
// noticed: SKILL.md §8 polls the detached verify with `watch`, each `watch`
// tick freshens the run, and the server watchdog acts only on a run that is
// `running` and NOT fresh. A timed-out command is a red row whose tail begins
// `timed out after`, never "could not run this command": it did run, it just
// never finished, and that is no proof the item works. `killSignal` is
// SIGKILL because spawnSync sends its signal once and then waits — a child
// that ignores SIGTERM would put the hang straight back. What SIGKILL reaches
// is the shell's own child only: a grandchild (pnpm → jest) is reparented and
// may keep running. spawnSync still returns on time — measured: it does not
// wait for an orphan holding the inherited pipes — so the run moves on; the
// orphan is the leftover of a command that was already hung.
function runVerifyCommand(cmd, cwd) {
  const timeoutMs = verifyTimeoutMs();
  const result = spawnSync(cmd, {
    shell: true,
    cwd,
    encoding: 'utf8',
    maxBuffer: VERIFY_MAX_BUFFER,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    env: verifyEnv(process.env)
  });
  const combined = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const lines = combined.split('\n');
  const trimmedLines = lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
  const tail = trimmedLines.slice(-20).join('\n').slice(-VERIFY_TAIL_MAX_CHARS);
  if (result.error?.code === 'ETIMEDOUT') {
    const why = `timed out after ${formatVerifyTimeout(timeoutMs)} and was killed — a check that never exits (an open handle, watch mode, a server) proves nothing`;
    return { cmd, ok: false, tail: tail === '' ? why : `${why}\n${tail}` };
  }
  if (result.error) {
    const why = `could not run this command (${result.error.code ?? 'spawn failed'}): ${result.error.message}`;
    return { cmd, ok: false, tail: tail === '' ? why : `${why}\n${tail}` };
  }
  return { cmd, ok: result.status === 0, tail };
}

// A copy of `env` without what a parent package-manager invocation leaves
// behind to describe ITSELF (#294): `COREPACK_ROOT` (set by corepack's shim,
// read by pnpm as "corepack invoked me"), `npm_execpath`, `npm_node_execpath`,
// `npm_config_user_agent`, and every `npm_lifecycle_*` and `npm_package_*` key
// a `pnpm run`/`npm run` injects. A check spawned with those describes the
// driver's parent, not the project being verified. Everything else stays —
// PATH, PNPM_HOME, COREPACK_HOME, COREPACK_ENABLE_*, and every other
// `npm_config_*` key, which are the person's own configuration (a registry,
// a cache dir), not a parent's identity. Pure: the argument is never mutated.
const VERIFY_ENV_DROP = new Set(['COREPACK_ROOT', 'npm_execpath', 'npm_node_execpath', 'npm_config_user_agent']);
const VERIFY_ENV_DROP_PREFIXES = ['npm_lifecycle_', 'npm_package_'];

export function verifyEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (VERIFY_ENV_DROP.has(key)) continue;
    if (VERIFY_ENV_DROP_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    out[key] = value;
  }
  return out;
}

const VERIFY_USAGE = 'usage: orchestrate.mjs verify <itemId> --cwd <dir> [--json]';

function cmdVerify(argv) {
  const itemId = argv[0];
  let cwd;
  let json = false;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--cwd') cwd = argv[++i];
    else if (argv[i] === '--json') json = true;
  }
  if (!itemId || cwd === undefined) {
    throw new OrchestrateError(VERIFY_USAGE, 1);
  }

  const dir = projectDir(orchHome(), resolveProjectRoot());
  // Validated here and the object then DISCARDED: no run at all (readRun's
  // code 3) and an unknown item id (findQueueItem's code 1) must both fail
  // before a single command is spawned, exactly like every other command in
  // this file — but nothing is held across the suite. See the re-read below
  // for why that distinction is not pedantry.
  const checked = readRun(dir);
  findQueueItem(checked, itemId);

  // task-47: in a tracker project the item's `## Done when` block is in the
  // snapshot `snapshot <n>` wrote, not in any file under the worktree's
  // `backlog/` — there is none. Everything else about verify is unchanged:
  // the commands still run in `--cwd`, the rows still land on the queue item.
  const snapshotPath = projectSource(checked.project) === 'github' ? snapshotFilePath(dir, itemId) : null;

  // bug-253: the gate's allowlist, applied again to the snapshot right before
  // anything is spawned. The gate ran `findUnresolvedCommands` once, against
  // the body as it was then; the snapshot is re-fetched from the LIVE issue
  // after every fix loop, so without this whoever can edit the issue — its
  // author, on a public repo anybody — could add a fenced line and have this
  // machine run it unattended. Re-checking closes that without pinning the
  // body: an edit can still reword prose or drop a command, it just can never
  // ADD one the gate did not see.
  //
  // "Did not see", not "would not approve": at the gate an unresolved command
  // is only a QUESTION, which a human answer or `questionMode: decide` clears,
  // and such an item must still verify. So a command passes if the allowlist
  // approves it OR it is in the record `stage <id> preflight` wrote of the
  // commands the issue carried then (`recordGateDoneWhen`).
  //
  // The allowlist is read at the PROJECT ROOT, where the gate read it — not at
  // `--cwd`. The worktree's `backlog/verify.json` and `package.json` are files
  // the execute session can write, so approving against them would let the
  // branch widen its own allowlist.
  //
  // Refused before the first spawn, not just the bad one: a verify that ran
  // half its rows would leave a partial answer for the merge gate. Nothing is
  // written either — the driver records the question and stages the item
  // `needs-answers` itself (SKILL.md §8). Files projects are untouched: their
  // `## Done when` comes from the committed item file the gate read, not from
  // a live body.
  if (snapshotPath !== null) {
    const doneWhen = itemDoneWhenSection(cwd, itemId, snapshotPath);
    const seen = new Set(readGateDoneWhen(dir, itemId));
    const unapproved = doneWhen === undefined ? [] : findUnresolvedCommands(doneWhen, resolveProjectRoot()).filter((cmd) => !seen.has(cmd));
    if (unapproved.length > 0) {
      throw new OrchestrateError(
        `verify refused: ## Done when for ${itemId} names ${unapproved.length === 1 ? 'a command' : 'commands'} neither approved by ` +
          `backlog/verify.json or package.json scripts at the project root nor among the commands the issue carried at pre-flight ` +
          `(${fs.existsSync(gateRecordPath(dir, itemId)) ? 'added since' : 'no pre-flight record exists for this item'}) — nothing was run: ` +
          unapproved.map((cmd) => `\`${cmd}\``).join(', '),
        EXIT_UNAPPROVED_COMMAND
      );
    }
  }

  const commands = resolveVerifyCommands(cwd, itemId, snapshotPath);
  if (commands.length === 0) {
    // Exit 5: nothing this tool could find to prove the item works — no
    // backlog/verify.json, no package.json test/typecheck/build script, and
    // no fenced command under the item's own `## Done when`. Nothing is
    // written: an item that cannot prove itself has nothing to record, and
    // the caller (the orchestrator loop) parks it rather than merging code
    // nobody has verified — see the design spec's own "Verify" step.
    if (json) console.log(JSON.stringify([]));
    else console.log('nothing to verify: no backlog/verify.json, no package.json test/typecheck/build script, and no fenced command under ## Done when');
    return 5;
  }

  // Every command runs regardless of an earlier one failing — a red first
  // command must never hide a second, independent failure. The overall
  // exit is 1 the moment any row is red, computed after every row has run.
  const rows = commands.map((cmd) => runVerifyCommand(cmd, cwd));

  // Re-read HERE, after the commands, instead of reusing the object from the
  // validation above. `verify` is the one command in this tool whose middle
  // can last many minutes, and backlog-orchestrate's §8 runs it detached
  // with `watch` heartbeating the SAME run file every 30s alongside it —
  // holding a run object across the whole suite would make this write quietly
  // revert every heartbeat that landed while the tests ran. The re-read and
  // the write happen under the run lock (`mutateRun`, #349), and the lock —
  // not the shortness of the window — is the guarantee: a short window is
  // still a window, and a `watch` tick that read before this write and wrote
  // after it used to put back the old `verification`, dropping every row the
  // suite just produced. The suite itself runs OUTSIDE the lock.
  // Still one atomic write of all the rows at once, never a row at a time:
  // an interrupted verify must leave the run file exactly as it found it, so
  // the merge gate can never read a half-written verification.
  let item;
  const run = mutateRun(dir, (current) => {
    item = findQueueItem(current, itemId);
    item.verification = item.verification.concat(rows);
    current.updatedAt = nowISO();
  });
  // task-47, as in `stage`, `usage` and `assume`. The verification rows are
  // the one part of a queue item another machine most wants to see — they are
  // the evidence behind a merge — so publishing them is the point rather than
  // completeness for its own sake. Each command and its result, that is: what
  // the command printed stays in this run file (`claimStateOf`, #1030).
  if (projectSource(run.project) === 'github') trackerHeartbeat(run, item);

  if (json) {
    console.log(JSON.stringify(rows));
  } else {
    for (const row of rows) console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.cmd}`);
  }
  return rows.every((row) => row.ok) ? 0 : 1;
}

// --- reconcile ----------------------------------------------------------
// Read-only crash-recovery report: for every queue item still IN the
// pipeline (not one of the terminal stages below), compares the run file's
// own record against what is actually on disk/in git right now, and prints
// one of a fixed set of suggested next actions. Never writes run.json — a
// human, or the backlog-orchestrate skill's own `--resume` flow (Task 7),
// decides what to actually DO with each suggestion; this command's only job
// is to tell them accurately what it found.

// RunStage's own doc comment (shared/types.ts — restated here since this
// file cannot import it): "`merged` and `branched` are the two success
// exits — one per MergeMode, and a queue item reaches exactly one of them,
// never both — and `failed`, `skipped`, `needs-answers`, `ungroomed`, and
// `parked` are the five ways an item leaves the pipeline without merging."
// An item already in one of these seven has already left the pipeline by
// definition — reconciling it against a possibly-gone worktree would tell
// a human nothing they don't already know from its stage alone.
//
// `branched` belongs here for the exact reason `merged` always has: a
// branch-mode run that finished the item successfully has let go of it
// just as completely as a merge-mode run that reached `main` has (the same
// argument shared/types.ts's `RUN_HELD_STAGES`/`runHoldsItem` make on the
// server/client side of this same feature). Leaving it out would be a real
// bug, not a cosmetic one: `--resume`'s whole job is telling a crashed run
// apart from one that finished cleanly, and without `branched` here it
// would read an already-delivered branch as unfinished work and dispatch
// straight back into it — redoing an item whose result is already sitting
// on disk as the deliverable.
// #264: the stages whose worktree and branch `abort` keeps whole — work that was committed and never merged. See `cmdAbort`'s THIRD exemption.
const KEPT_BY_ABORT_STAGES = new Set(['parked', 'failed']);

const RECONCILE_TERMINAL_STAGES = new Set(['merged', 'branched', 'failed', 'skipped', 'needs-answers', 'ungroomed', 'parked']);

// The fixed suggestion vocabulary the brief names, in priority order:
//   1. Neither the worktree directory nor the branch survive at all —
//      nothing to resume, redispatch onto, or even inspect. `park`: a
//      human decides whether this item re-enters the queue from scratch.
//   2. The branch survives but the worktree directory does not — no live
//      file to read a marker from, and no checkout to resume a session
//      inside even with a known session id. `inspect`: a human decides
//      whether to re-create the worktree from the branch tip or abandon it.
//   3. The worktree is here and its own copy of the item file is mid-
//      activity (see itemHasPhaseMarker's own comment for why `phase:`
//      specifically, not `started:` alone, is what "in progress" means). A
//      known session id means the SAME claude session can be resumed in
//      place (`resume-session`); no session id means dispatch crashed
//      before ever getting far enough to have one recorded, so the skill's
//      job is `backlog.mjs stop` (bill the dead interval) followed by a
//      FRESH dispatch on the same worktree/branch (`redispatch-after-stop`).
//   4. Worktree present, no in-progress marker: either it never started
//      real work, or it finished and stopped cleanly but the orchestrator
//      itself died before committing/reviewing/merging. Reconcile cannot
//      tell those two apart from the outside, so a human looks (`inspect`).
//
// #628 puts one rung between 2 and 3: the worktree is here and the item's
// newest transcript ended in the usage limit (`limit`, from
// `reconcileLimitOf`) → `resume-after-limit`. Above the marker on purpose: a
// session the limit cut off still carries its `phase:` marker, and rung 3
// would hand it to `resume-session` — which resumes the EXECUTE session id,
// the wrong one when the fix loop was what hit the limit — or to
// `redispatch-after-stop`, which throws the session's context away and bills
// a retry the limit never earned. Below the worktree rungs, because a
// continuation runs INSIDE the worktree and there is none to run in.
export function suggestReconcileAction({ worktreeExists, itemBranchExists, marker, sessionId, claim, limit = null }) {
  // task-48: another holder's LIVE claim outranks everything the worktree says —
  // whatever is on disk here, the item is somebody else's now, and the one
  // thing this run must not do is resume or re-dispatch it. `references/
  // recovery.md` maps `skip` to `stage <n> skipped --note "claimed elsewhere …"`.
  if (claim === 'other') return 'skip';
  if (!worktreeExists && !itemBranchExists) return 'park';
  if (!worktreeExists) return 'inspect';
  if (limit !== null) return 'resume-after-limit';
  if (marker) return sessionId ? 'resume-session' : 'redispatch-after-stop';
  return 'inspect';
}

/**
 * Who holds a tracker item's issue, as `reconcile` reports it (task-48) — read
 * from `GET /api/items/claim`, which answers the HOLDER — the lowest live claim,
 * as the protocol resolves it (bug-58) — and the newest claim, released or not,
 * only when nothing is live.
 *
 *   * `this-run` — unreleased and carrying this run's `runId`, stale or not: a
 *     crashed driver's own claim, which a resume takes over.
 *   * `other`    — LIVE and carrying another `runId`, or none at all (a hand
 *     `start`). The one value that changes the suggestion.
 *   * `released` — the newest claim was given back.
 *   * `none`     — nobody has ever claimed it.
 *   * `unknown`  — the API could not say. One stderr line; the other columns
 *     are computed exactly as before, because a reconcile that failed outright
 *     over a published copy would hide the local evidence it exists to show.
 *
 * A STALE claim from another run reads as `released`-like freedom in the
 * protocol (it can be retired by the next contestant), so it is not `other`:
 * a resume will win that item, and the suggestion should not stop it.
 */
function reconcileClaimOf(run, item) {
  let res;
  try {
    res = apiCall('GET', `/api/items/claim?project=${encodeURIComponent(claimProjectOf(run))}&id=${encodeURIComponent(claimItemId(item.id))}`);
  } catch (e) {
    console.error(`could not read the claim on ${claimItemId(item.id)}: ${e.message}`);
    return 'unknown';
  }
  if (!res.ok) {
    console.error(`could not read the claim on ${claimItemId(item.id)}: ${apiErrorText(res, 'the API refused it')}`);
    return 'unknown';
  }
  const record = res.data !== null && typeof res.data === 'object' ? res.data.record : null;
  if (record === null || record === undefined) return 'none';
  if (record.released !== undefined) return 'released';
  const runId = record.run && typeof record.run === 'object' ? record.run.runId : undefined;
  if (runId === run.runId) return 'this-run';
  const beat = Date.parse(record.heartbeat);
  const live = !Number.isNaN(beat) && Date.now() - beat < RUN_STALE_MS;
  return live ? 'other' : 'released';
}

/**
 * #628: whether an item's LATEST session ended in the usage limit, read from its transcripts and never from the run file alone — reconcile is how a
 * resume finds the session a crashed driver never watched to the end, so the queue item's `limit` stamp may not exist, and when it does it may name a
 * transcript a later continuation has already superseded.
 *
 * The candidates are every file in `<dir>/logs/` that `transcriptSlot` names for this item, plus the stamp's own transcript (a `watch` may have been
 * pointed elsewhere); the newest by mtime is the session that ran last. Only that one is read: an older limit followed by a clean continuation is a
 * limit already resumed, and suggesting a second resume over it would replay finished work.
 *
 * `null` unless that transcript is a limit AND carries an `init` session id — a continuation is `claude -p --resume <id>`, and with no id there is
 * nothing to resume, so the item falls through to the suggestion it would have had anyway. `slot` is the `<n>` of the next `<id>-limit-<n>.jsonl`,
 * one past the highest already in `logs/`, so a chain of outages never overwrites the transcript of the one before.
 */
function reconcileLimitOf(dir, item) {
  const logs = path.join(dir, 'logs');
  let names = [];
  try {
    names = fs.readdirSync(logs);
  } catch {
    /* no logs directory — no transcripts, so no limit */
  }
  const candidates = names.filter((name) => name.endsWith('.jsonl') && transcriptSlot(item.id, name) !== null).map((name) => path.join(logs, name));
  if (item.limit && typeof item.limit.transcript === 'string') {
    const stamped = path.resolve(item.limit.transcript);
    if (!candidates.includes(stamped)) candidates.push(stamped);
  }

  let newest = null;
  let newestMtime = -Infinity;
  for (const file of candidates) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.mtimeMs > newestMtime) {
      newest = file;
      newestMtime = stat.mtimeMs;
    }
  }
  if (newest === null) return null;

  const detected = detectUsageLimit(newest);
  if (!detected.limited || detected.sessionId === null) return null;

  let highest = 0;
  for (const name of names) {
    const slot = name.endsWith('.jsonl') ? transcriptSlot(item.id, name) : null;
    if (slot !== null && slot.kind === 'limit' && slot.loop > highest) highest = slot.loop;
  }
  return { transcript: newest, sessionId: detected.sessionId, slot: highest + 1 };
}

function cmdReconcile(argv) {
  const json = argv.includes('--json');

  const projectRoot = resolveProjectRoot();
  const dir = projectDir(orchHome(), projectRoot);
  const run = readRun(dir); // never written back — see this function's own header comment

  const tracker = projectSource(run.project) === 'github';
  const report = run.queue
    .filter((item) => !RECONCILE_TERMINAL_STAGES.has(item.stage))
    .map((item) => {
      const worktreeExists = !!item.worktree && fs.existsSync(item.worktree);
      const itemBranchExists = branchExists(projectRoot, item.branch);
      let itemFileLocation = null;
      let started = false;
      let marker = false;
      if (worktreeExists) {
        const found = findItemFilePath(item.worktree, item.id);
        if (found) {
          itemFileLocation = `${found.section}/${found.state}`;
          started = itemFrontmatterHasKey(found.path, 'started');
          marker = itemHasPhaseMarker(found.path);
        }
      }
      const row = {
        id: item.id,
        stage: item.stage,
        worktreeExists,
        branchExists: itemBranchExists,
        itemFileLocation,
        started,
        marker,
        sessionId: item.sessionId
      };
      // Only a tracker run carries the key at all, so a files run's report is
      // byte-identical to what it was.
      const claim = tracker ? reconcileClaimOf(run, item) : undefined;
      if (claim !== undefined) row.claim = claim;
      // Read only where it can change the answer — the limit rung sits below both worktree rungs — so a row with no worktree costs no transcript scan.
      const limit = worktreeExists ? reconcileLimitOf(dir, item) : null;
      row.suggestion = suggestReconcileAction({ worktreeExists, itemBranchExists, marker, sessionId: item.sessionId, claim, limit });
      // The three fields the continuation launch needs, on that row only, so every other row — and a files run with no limit anywhere — is
      // byte-identical to what it was.
      if (row.suggestion === 'resume-after-limit') {
        row.limitTranscript = limit.transcript;
        row.limitSessionId = limit.sessionId;
        row.limitSlot = limit.slot;
      }
      return row;
    });

  if (json) {
    console.log(JSON.stringify(report));
  } else {
    for (const row of report) {
      // The resume procedure runs this command without `--json`, so the fields its continuation launch needs are printed here too.
      const limit =
        row.suggestion === 'resume-after-limit'
          ? `limitTranscript=${row.limitTranscript}  limitSessionId=${row.limitSessionId}  limitSlot=${row.limitSlot}  `
          : '';
      console.log(
        `${row.id}  stage=${row.stage}  worktree=${row.worktreeExists}  branch=${row.branchExists}  ` +
          `marker=${row.marker}  ${row.claim === undefined ? '' : `claim=${row.claim}  `}session=${row.sessionId ?? '(none)'}  ${limit}-> ${row.suggestion}`
      );
    }
  }
  return 0;
}

// --- abort ----------------------------------------------------------------
// Tears down every queue item's worktree and branch, then finishes the run
// as `aborted` via the SAME cmdFinish this file's own `finish` command
// uses.
//
// Best-effort, and a failed git call is harmless in ONE case only: git no
// longer knows the worktree or the branch, which is exactly the state abort
// is trying to reach. Any other refusal — a locked worktree, a file that
// cannot be deleted, a ref another process holds — leaves something on the
// disk, so it is answered the way a call that hit its time limit is (#1139):
// one `attention` entry quoting git, the item counted as unfinished instead
// of removed, and on to the next item. Never a second `--force` and never an
// `unlock`: a lock is somebody's decision. None of it stops the run ending.
//
// ONE exemption to that teardown, and it is deliberate: an item whose
// worktree copy still carries an in-progress `phase:` marker has its
// worktree AND branch left COMPLETELY ALONE — neither `git worktree
// remove` nor `git branch -D` runs for that item at all. Three reasons, all
// pointing the same direction:
//   1. Item files have exactly ONE writer family (CLAUDE.md's own
//      invariant): the backlog skills, via `backlog.mjs start`/`stop`. This
//      tool is not one of them and never will be — it cannot clear the
//      marker itself before discarding the worktree that carries it.
//   2. A live `phase:` marker means a real `claude -p` session was working
//      when whatever holds this worktree stopped updating it, and its most
//      recent work is very likely NOT yet committed — `backlog-execute`
//      never commits; the orchestrator does, as a LATER pipeline step (see
//      the design spec's per-item loop). `git worktree remove --force`
//      does not ask; it deletes the working directory outright, uncommitted
//      changes included, with no undo — nothing was ever a commit for `git
//      revert` (or a reflog entry) to reach.
//   3. An earlier version of this function recorded the marker in
//      `attention` with instructions to run `backlog.mjs stop` "before the
//      worktree is discarded" and then discarded the worktree in the SAME
//      loop iteration — making that instruction impossible to follow by the
//      time anyone could read it. An abort that quietly destroys unbilled
//      time AND uncommitted code, while telling a human to do something it
//      already made impossible, is worse than one that leaves a directory
//      behind: a leftover worktree is an annoyance a human can clean up by
//      hand; destroyed uncommitted work has no recovery path at all.
//
// A SECOND, narrower exemption, added once branch mode made the existing
// unconditional `git branch -D` destructive in a way it never was before:
// an item that has already reached the `branched` terminal stage (design
// §5.3) keeps its branch. Before branch mode existed, deleting a completed
// item's branch here was always safe — a `merged` item's commits already
// live on `main`, so the branch is redundant by the time abort runs, and
// deleting it destroys nothing. Branch mode broke that assumption: a
// `branched` item's branch is never folded into anything, `main` is never
// touched (§5.3, "no `git branch -d`. The branch is the deliverable."), so
// this file's own single unconditional `branch -D` call would, for a
// `branched` item, be the ONLY copy of that item's work anywhere — force-
// deleted with `-D`, which bypasses git's "not fully merged" safety check
// with no reflog-reachable backup, exactly the class of loss CLAUDE.md's
// own `git revert -m 1` (never `reset --hard`) invariant exists to head
// off for the merge side of this same file. Unlike the phase:-marker
// exemption above, the worktree teardown itself is NOT skipped here — the
// directory serves no further purpose once the branch exists as a ref, and
// leaving `git worktree remove` ungated also still clears a stale
// `.git/worktrees/` admin entry for a `branched` item exactly as it does
// for every other stage. Only the `branch -D` call is gated, and the kept
// branch gets its own `attention` entry (same reasoning as the marker
// case: a human may never see this process's own stdout, so the run file
// is the only durable record that this branch still exists and where).
// Every OTHER terminal stage keeps today's behaviour exactly — most
// notably `merged`, whose branch was already deleted by the run itself at
// merge time (§9), so attempting `branch -D` again here is a harmless
// no-op, not a second case needing a guard.
//
// A THIRD exemption, #264: an item staged `parked` or `failed` keeps its
// worktree AND its branch, exactly as the marker case does. Every park path
// in SKILL.md keeps both on purpose (a merge conflict, an exhausted fix
// loop), and a failed item's branch is the same shape: committed work that
// never reached the base, and in merge mode never pushed either, so the
// branch is the only copy. Such an item has already run `stop
// --keep-started`, so it carries no `phase:` marker and the first exemption
// never sees it — which is how abort used to `worktree remove --force` and
// `branch -D` it as "disposable". Keyed on the stage, not the marker, and
// recorded in `attention` for the same stdout-may-go-unread reason.
//
// The marker itself, in a TRACKER project (#265): there is no item file, and
// the execute session under the run marker runs no `start`, so no `phase:`
// line can exist to be found. There an item whose worktree exists and whose
// stage is still `dispatched` is the marked one — the stage an execute
// session is writing in, with nothing yet committed — and it gets the first
// exemption's treatment, with an attention entry that names no
// `backlog.mjs stop` because there is nothing to stop.
//
// This does NOT stop abort from finishing overall: every OTHER item's
// worktree and branch still get torn down, `run.status` still becomes
// `aborted`, and the run still ends — only the marked item's own git
// objects are skipped. Its attention entry names the exact worktree path
// and the exact `backlog.mjs stop <id>` command a human (or a resumed
// skill run — Task 7) needs, so nothing is left silently untracked either.
function cmdAbort() {
  const projectRoot = resolveProjectRoot();
  const dir = projectDir(orchHome(), projectRoot);
  const run = withRunLock(dir, () => {
    const read = readRun(dir);

    /* bug-54: one board Stop reaches a live run TWICE — the server spawns an
       `--abort` session unconditionally (the only thing that ends a run whose
       driver is dead), and the live driver's `watch` returns `10` and runs its
       own. Each is right on its own, and nothing reconciled them: observed on
       2026-09-22, the spawned session ran `git status` on a worktree the
       driver's abort was halfway through removing, read "51 deletions" as the
       child's work, and made its call on that. The server cannot gate its spawn
       without stranding a run whose driver dies after the stop (the client
       draws no second Stop once one is on file), so the TOOL excludes itself,
       in two halves, both before this command writes anything:

         - a run already `aborted` is finished with. A late second abort used
           to re-run the teardown and `finish`; now it says so in one line and
           touches nothing — no write, no signal, no git.
         - a `running` run whose lease is a FRESH abort's, taken by another
           identified session, is being ended right now. Exit `7`, whose meaning
           is already "this call was right, another session holds this run". The
           `force` a stop gives the takeover below overrides a DRIVER's lease,
           never an abort's — a stop is on file for both aborts, so it cannot be
           what separates them.

       Three exemptions, each deliberate. The SAME session proceeds, so an abort
       that lost its process mid-teardown can finish its own work. A hand-run
       terminal (`me === null`) proceeds, because a person at the keyboard is the
       authority SKILL.md says a stuck run is never refused to, and nothing
       automated has a null identity. A mark past `RUN_STALE_MS` is an abort that
       died, and no longer refuses — the window every other lease uses, rather
       than a second one. All of this is one `withRunLock` section with the
       takeover below (#427), so two aborts whose reads land in the same few
       milliseconds cannot both see no mark: the second waits, and reads the
       first's. Not `mutateRun`: abort takes the lease rather than asserting it. */
    if (read.status === 'aborted') {
      const lease = runDriver(read);
      const by = lease === null ? 'by an unidentified session' : `by session ${lease.sessionId}, since ${lease.at}`;
      console.log(`abort: run ${read.runId} is already aborted (${by}) — nothing to do`);
      return null;
    }
    const me = sessionIdentity();
    const lease = runDriver(read);
    if (read.status === 'running' && me !== null && lease !== null && lease.sessionId !== me && typeof lease.aborting === 'string' && isFresh(lease.aborting)) {
      throw new OrchestrateError(
        `run ${read.runId} is already being aborted by session ${lease.sessionId} (since ${lease.aborting}) — another session is ending this run. ` +
          'Stop immediately: write nothing, do not read, `git status` or otherwise inspect any worktree, and end the turn.',
        EXIT_FOREIGN_DRIVER
      );
    }

    // A takeover, not an assertion — see `takeOverRun` for why abort of all
    // commands may not be refused on a dead session's lease. It also has to be a
    // real write rather than an in-memory pass: `cmdFinish` below re-reads the
    // file and runs `assertDriver` on what it finds, so a takeover that never
    // landed on disk would refuse this run's own ending.
    // bug-39: the one caller that may take the lease from a driver the run file
    // still believes in. Read here rather than inside `takeOverRun` so the
    // control file has exactly one reader per command and the parameter states,
    // at the call site, which commands are allowed the escape hatch.
    // bug-54: `true` — the lease this takes is an abort's, and says so.
    takeOverRun(dir, read, stopRequestEffective(readPauseRequest(read.project), read), true);
    return read;
  });
  if (run === null) return 0;

  const removedIds = [];
  const preservedIds = [];
  const keptBranchIds = [];
  const keptItemIds = [];
  // Items a git call of the teardown refused or hit its limit on, or whose live pid `ps` did not name: neither removed nor kept on purpose, so in neither count.
  const unfinishedIds = [];
  const deadline = Date.now() + abortBudgetMs();
  const within = (full) => abortLimit(full, deadline - Date.now());
  const gitSaid = (result) => (result.stderr ?? '').trim() || result.error?.message || `it ended with ${result.status ?? result.signal}`;
  const signalledIds = [];

  // #427: what the teardown below decides, collected rather than written. The teardown is all subprocesses, so it runs outside the lock (`mutateRun` forbids
  // one under it), and for its whole length a `watch` or a `verify` beside this command can write the file. `run` above is that one read: nothing in this
  // function may write it back.
  const attention = [];
  const pids = new Map();
  const sessionIds = new Map();

  // bug-52: recover every item's session id before anything else in this command reads the item — the claim releases below among them. Over the whole
  // queue rather than the non-terminal items the signal loop walks: an id is a record of which session did the work, not an address to act on, so a finished
  // item with an empty field has as much to recover as the stopped one, and `resolveItemSessionId` never replaces an id already recorded. Picked up by the
  // single `mutateRun` at the end of this command.
  //
  // `finish --status paused` deliberately does NOT do this, and `cmdFinish` stays free of the harvest (it is no longer a pure
  // status write: since PR mode it also deletes a `pr` run's empty branch, and that is the only git it runs). A park is decided from `watch`'s own exits, so the
  // parked item's tick has normally already read the id; abort is the exit that ends a run on the path where `watch` never ran at all — the stop inside the
  // dispatch block. One harvest at the one exit that needs it, rather than a second copy on an exit that usually would not.
  for (const item of run.queue) sessionIds.set(item.id, resolveItemSessionId(dir, item));

  /* bug-39: end the CHILDREN before the teardown touches their worktrees.
     Until this, `abort` ended the run FILE and nothing else — a driver killed
     by hand leaves an orphaned `claude -p` executor that nothing anywhere
     held an address for, and a "force stop" that leaves the process it was
     supposed to stop still writing into a worktree this loop is about to
     remove is a force stop in name only.

     Three guards before any signal, and each closes a different way of
     killing the wrong thing:

       - the item is NON-TERMINAL, by `RECONCILE_TERMINAL_STAGES` — the set
         this file already means by "this item is finished with", reused
         rather than joined by a second list. A merged item's child exited
         long ago and its recorded pid has had every chance to be reused
         since.
       - `pidAlive(pid)`. Cheap, and it is also the zombie check — see that
         function for why a `Z` state reads as dead.
       - `ps -o args= -p <pid>` names a `claude` process. This is the guard
         against the pid-reuse TOCTOU `pidAlive`'s own comment documents:
         between the dispatch and this abort the OS may have handed the number
         to something else entirely, and the one thing this tool must never do
         is signal a process it did not start. A `ps` that fails, or that
         names something else, is a decision NOT to signal — the bias is the
         opposite of `pidAlive`'s, deliberately, because the cost of not
         killing is a stray process a person can find and the cost of killing
         wrongly is somebody else's work.

     A `ps` that named NOTHING — it hit its limit, could not start, failed or
     printed an empty line — is neither answer, unless the pid has ended since
     (the one failure a healthy `ps` has here, so it is asked again): the pid
     is alive and may well be this item's session. It is not signalled, and
     its worktree and branch are not torn down either, because a forced remove
     under a session still writing there is the loss this whole loop exists to
     prevent. A person gets the pid and the two commands instead (#913).

     `SIGTERM` for `watch`'s reason: the child owns a transcript that
     `usage`/`denials` still read. Best-effort per item — a refusal is one
     stderr line and never fails the abort, which is the same posture the
     claim release below takes, and for the same reason: `run.json` is the
     journal of record. */
  const unidentified = new Set();
  for (const item of run.queue) {
    if (RECONCILE_TERMINAL_STAGES.has(item.stage)) continue;
    // bug-43: two sources, the log file first — see `resolveItemPid` for why
    // the file outranks the field, and why an item staged `dispatched` with
    // `pid: null` is the normal shape of the run this command exists for
    // rather than a run with no child.
    const pid = resolveItemPid(dir, item);
    if (pid === null) continue;
    if (!pidAlive(pid, within(spawnTimeoutMs()))) continue;
    const probeOptions = { encoding: 'utf8', timeout: within(spawnTimeoutMs()) };
    const probe = runBounded('ps', ['-o', 'args=', '-p', String(pid)], probeOptions, { timeoutAsResult: true });
    let unnamed = probe.timedOut;
    if (unnamed === null && (probe.error || probe.status !== 0 || probe.stdout.trim() === '')) {
      if (!pidAlive(pid, within(spawnTimeoutMs()))) continue;
      const ended = probe.status === 0 ? 'it printed nothing' : `it ended with ${probe.status ?? probe.signal}`;
      const said = probe.error?.message ?? (probe.stderr.trim() || ended);
      unnamed = `\`ps -o args= -p ${pid}\` gave no name (${said})`;
    }
    if (unnamed !== null) {
      unidentified.add(item.id);
      attention.push({
        id: item.id,
        kind: 'parked',
        detail:
          `abort could not tell whether pid ${pid} is this item's session: ${unnamed}. It was NOT signalled and may still be running, so worktree ` +
          `${item.worktree ?? '(none recorded)'} and branch ${item.branch ?? '(none recorded)'} were left in place. Run \`ps -o args= -p ${pid}\`; if it names ` +
          `claude, end it with \`kill ${pid}\`. Then keep what you want from the worktree and remove it ` +
          `(\`git -C ${projectRoot} worktree remove ${item.worktree}\`) and the branch (\`git -C ${projectRoot} branch -D ${item.branch}\`) by hand.`
      });
      continue;
    }
    if (!/claude/.test(probe.stdout)) continue;
    try {
      process.kill(pid, 'SIGTERM');
      signalledIds.push(`${item.id} (pid ${pid})`);
      // The journal of record holds the address that was actually used, so
      // `signalledIds` stays reconcilable from `run.json` alone after this
      // process is gone. Written here rather than above the guards on
      // purpose: a number that FAILED them is what `--pid`'s own validation
      // calls worse than no pid at all, and recording it would put a wrong
      // address in the field deliberately. Picked up by the single
      // `mutateRun` at the end of this command.
      pids.set(item.id, pid);
    } catch (e) {
      console.error(`abort: could not signal pid ${pid} for ${item.id} (${e.message}) — continuing`);
    }
  }

  // #265: a tracker item has no file, and the execute session under the run marker runs no `start`, so the `phase:` marker below could never be found in a
  // tracker project — every Stop mid-execute fell through to the forced teardown and destroyed the session's uncommitted edits. There the STAGE is the
  // marker: `dispatched` is the one stage an execute session is writing into the worktree, the same window a file's `phase: execute` covers. Read once,
  // like `cmdReconcile` reads it, and from `run.project` rather than the cwd for the same reason.
  const tracker = projectSource(run.project) === 'github';
  for (const item of run.queue) {
    let marker = false;
    if (item.worktree && fs.existsSync(item.worktree)) {
      if (tracker) {
        marker = item.stage === 'dispatched';
      } else {
        const found = findItemFilePath(item.worktree, item.id);
        marker = !!(found && itemHasPhaseMarker(found.path));
      }
    }

    if (marker && tracker) {
      // No `backlog.mjs stop` in this entry, unlike the file case below: there is no marker to clear, and the claim is released by `cmdFinish` with every
      // other one this run holds — so the only thing left for a person is the work itself.
      attention.push({
        id: item.id,
        kind: 'parked',
        detail:
          `worktree ${item.worktree} belongs to an item still staged 'dispatched' — its execute session may have been mid-way, and its edits are not ` +
          `committed — LEFT IN PLACE (not removed), since removing it would destroy uncommitted work this tool has no way to save first. Keep what you ` +
          `want from it, then remove the worktree (\`git -C ${projectRoot} worktree remove ${item.worktree}\`) and branch ` +
          `(\`git -C ${projectRoot} branch -D ${item.branch}\`) by hand — a second abort on this run finds it aborted and does nothing.`
      });
      preservedIds.push(item.id);
      continue;
    }

    if (marker) {
      // See this function's own header comment for why this item's git
      // teardown is skipped entirely rather than run "before" recording
      // this — there is no "before" once the worktree is gone. The
      // attention entry is this item's only durable record of what
      // happened; it has to stand alone (a human may never see this
      // process's own stdout), so it carries the absolute path and the
      // exact command, not just the item id.
      attention.push({
        id: item.id,
        kind: 'parked',
        detail:
          `worktree ${item.worktree} still carries an in-progress phase: marker — LEFT IN PLACE (not removed), ` +
          `since removing it would destroy uncommitted work this tool has no way to save first. Run ` +
          `\`backlog.mjs stop ${item.id}\` in ${item.worktree} to bill the dead interval and clear the marker, ` +
          `then remove the worktree (\`git -C ${projectRoot} worktree remove ${item.worktree}\`) and branch ` +
          `(\`git -C ${projectRoot} branch -D ${item.branch}\`) by hand — a second abort on this run finds it aborted and does nothing.`
      });
      preservedIds.push(item.id);
      continue;
    }

    // After the marker cases, whose entries say what else a person has to do there. This item's own entry was written by the signal loop above.
    if (unidentified.has(item.id)) {
      unfinishedIds.push(item.id);
      continue;
    }

    if (KEPT_BY_ABORT_STAGES.has(item.stage)) {
      // #264 — the THIRD exemption in this function's header comment. A parked or failed item already ran `stop --keep-started`, so it has no marker
      // and would otherwise fall through to the forced teardown below, deleting the only copy of committed work that never reached the base.
      attention.push({
        id: item.id,
        kind: 'parked',
        detail:
          `worktree ${item.worktree ?? '(none recorded)'} and branch ${item.branch ?? '(none recorded)'} were KEPT by abort (not removed) — this item ` +
          `finished as '${item.stage}', so its branch holds committed work that was never merged into ${run.base ?? BASE_REF_DEFAULT}. Merge or inspect it by ` +
          `hand; once it is no longer wanted, remove the worktree (\`git -C ${projectRoot} worktree remove ${item.worktree}\`) and branch ` +
          `(\`git -C ${projectRoot} branch -D ${item.branch}\`) yourself.`
      });
      keptItemIds.push(item.id);
      continue;
    }

    if (item.worktree) {
      // Always attempted, not gated on fs.existsSync above — this also
      // cleans up a worktree whose directory was already deleted
      // out-of-band (a stale admin entry under .git/worktrees/). Never
      // `git reset --hard` anywhere in this teardown: Task 1 proved
      // empirically that `reset --hard` silently destroys unrelated
      // uncommitted modifications, a risk `worktree remove`/`branch -D`
      // (which only ever touch THIS item's own worktree/branch, never the
      // main tree's own working copy) simply do not carry.
      const removeArgs = ['-C', projectRoot, 'worktree', 'remove', '--force', item.worktree];
      const removed = runBounded('git', removeArgs, { encoding: 'utf8', timeout: within(worktreeTimeoutMs()) }, { timeoutAsResult: true });
      if (removed.timedOut !== null || (removed.status !== 0 && !worktreeAlreadyGone(removed, item.worktree))) {
        // Killed at its limit, so the tree may be whole, half deleted or gone, or refused, so something of it is still there; either way it may still hold the
        // branch. The item is not reported as removed, its branch is left alone, and the loop goes on: one stalled filesystem or one locked tree must not leave
        // the other items' trees behind and the run unended.
        const branchLine =
          item.stage === 'branched'
            ? `Branch ${item.branch} was KEPT: the item finished as 'branched', so that branch is the deliverable and was never merged into main.`
            : item.branch
              ? `Branch ${item.branch} was left alone; once the worktree is gone, delete it with \`git -C ${projectRoot} branch -D ${item.branch}\`.`
              : 'No branch is recorded for it.';
        let problem;
        if (removed.timedOut !== null) {
          problem =
            `abort could not finish removing worktree ${item.worktree}: ${removed.timedOut}. It may be partly deleted. Find what stalled it, then run ` +
            `\`git -C ${projectRoot} worktree remove --force ${item.worktree}\` by hand.`;
        } else if (classifyWorktreeRemove(removed) === 'failed-delete' || /is not a working tree/.test(removed.stderr ?? '')) {
          // Already unregistered, so the command above would only answer "is not a working tree": what is left is a plain directory. `finishFailedDelete` is not
          // called on it, because its licence covers only the literal path `cleanup` builds, and this path was read back from the run file.
          problem =
            `abort could not remove worktree ${item.worktree}: ${gitSaid(removed)}. git no longer tracks that directory, and something of it is still there: ` +
            `look at what is in it, then delete it by hand.`;
        } else {
          problem =
            `abort could not remove worktree ${item.worktree}: git refused (${gitSaid(removed)}). Nothing was forced. Clear what git names, then run ` +
            `\`git -C ${projectRoot} worktree remove --force ${item.worktree}\` by hand.`;
        }
        attention.push({ id: item.id, kind: 'parked', detail: `${problem} ${branchLine}` });
        unfinishedIds.push(item.id);
        continue;
      }
    }
    if (item.branch) {
      if (item.stage === 'branched') {
        // See this function's own header comment (the SECOND exemption)
        // for why this branch — and only this branch — survives abort's
        // otherwise-unconditional `branch -D`: it is the item's whole
        // deliverable under branch mode (design §5.3), never merged into
        // `main`, so deleting it here would be the one and only copy of
        // that item's work gone for good. Recorded in `attention`, not
        // just this function's own console summary below, for the same
        // "a human may never see this process's own stdout" reason the
        // marker exemption above already gives.
        attention.push({
          id: item.id,
          kind: 'parked',
          detail:
            `branch ${item.branch} was KEPT by abort (not deleted) — this item finished as 'branched', ` +
            `branch mode's own terminal stage (design §5.3), so its branch is the deliverable and was never ` +
            `merged into main. The worktree at ${item.worktree ?? '(none recorded)'} was still removed since it ` +
            `serves no further purpose once the branch exists as a ref; the branch itself needs no action — it ` +
            `is simply waiting to be reviewed or merged by hand.`
        });
        keptBranchIds.push(item.id);
      } else {
        // Every other stage that reaches this line — `parked` and
        // `failed` never do (#264, the THIRD exemption) — has a branch that
        // is genuinely disposable here: most notably `merged`, whose branch
        // was already deleted by the run itself at merge time (§9), which
        // makes this call a harmless no-op for that stage rather than a
        // second case needing its own guard.
        const deleteArgs = ['-C', projectRoot, 'branch', '-D', item.branch];
        const deleted = runBounded('git', deleteArgs, { encoding: 'utf8', timeout: within(spawnTimeoutMs()) }, { timeoutAsResult: true });
        if (deleted.timedOut !== null) {
          attention.push({
            id: item.id,
            kind: 'parked',
            detail: `abort removed this item's worktree but could not finish deleting branch ${item.branch}: ${deleted.timedOut}. Run it again by hand.`
          });
          unfinishedIds.push(item.id);
          continue;
        }
        if (deleted.status !== 0) {
          // "No such branch" and a real refusal both exit 1, so the ref itself is asked. Only its own exit 1 says the branch is gone; no answer is not that. Not
          // `branchExists`, which throws on a timeout, and here that would end the abort half way through the queue and outside the shared budget.
          const refArgs = ['-C', projectRoot, 'show-ref', '--verify', '--quiet', branchRef(item.branch)];
          const ref = runBounded('git', refArgs, { timeout: within(spawnTimeoutMs()) }, { timeoutAsResult: true });
          if (ref.timedOut !== null || ref.status !== 1) {
            attention.push({
              id: item.id,
              kind: 'parked',
              detail:
                `abort could not delete branch ${item.branch}: git refused (${gitSaid(deleted)}). ${item.worktree ? "The item's worktree is gone; the branch is not. " : ''}` +
                `Clear what git names, then run \`git -C ${projectRoot} branch -D ${item.branch}\` by hand.`
            });
            unfinishedIds.push(item.id);
            continue;
          }
        }
      }
    }
    if (item.worktree || (item.branch && item.stage !== 'branched')) removedIds.push(item.id);
  }

  // bug-40, tracker only: give back every claim this run still holds, before
  // `cmdFinish` below stamps its outcome on one of them. Until this, the only
  // caller of `trackerRelease` was the `stage` path's `CLAIM_RELEASE_STAGES`
  // check, and an abort ends the RUN rather than walking each item through a
  // terminal stage — so every claimed item was stranded with an unreleased
  // claim, the `in-progress` label and the assignee still on the issue.
  //
  // "Goes stale on its own in 15 minutes" (task-48's stated reason for making
  // this a non-goal) is true of the claim protocol's CONTEST rule and false of
  // the board: the mapper reads `started`/`phase` off any unreleased claim,
  // fresh or stale, and `progressBlock` gates on `started` being present
  // rather than on its age. So the dispatch control stayed disabled on every
  // machine indefinitely, not for `CLAIM_STALE_MS` and then clear.
  //
  // "Still holds" is the same predicate `cmdHeartbeat` uses, including the
  // marker-preserved items above: their worktree was left in place, but the
  // run that claimed the issue is over either way. The reason is `'aborted'`
  // and deliberately NOT a `RunStage` — `claim-state.ts` reads a release
  // reason as the item's stage when it happens to be one, so this spelling
  // leaves the item's last reported stage intact on every other machine's
  // Runs page. Counters are billed the ordinary way (no `counters` argument,
  // so `trackerRelease` reads them through `claimCountersFor`): the session
  // did the work it did up to the abort. Best-effort per item, so a refusal
  // is one stderr line and this command still exits 0 having written
  // `{"status":"aborted"}` — `run.json` is the journal of record and the
  // claim is a published copy.
  //
  // bug-42: the ORDER above is load-bearing and not merely historical. This
  // session is not the holder of any of these claims — the driver that posted
  // them is, and on the path this exists for it is dead — so each release is
  // authorised by `runId` alone, the server's "the RUN that owns the claim"
  // clause. `takeOverRun` ran at the top of this command, so the session
  // making that assertion demonstrably holds the run's lease by the time it
  // makes it. Moving these releases above the lease take would turn the
  // assertion into a lie.
  //
  // #240 moved the loop itself into `cmdFinish`, which this command ends with:
  // an ordinary `done` or `failed` finish strands a `needs-answers` item's
  // claim the same way, and one loop in the command both paths reach is one
  // release per claim rather than two. Everything above still holds of it —
  // the release set, the `'aborted'` reason, and the order: `cmdFinish` runs
  // after `takeOverRun`, and releases before it stamps `finished` and before
  // its `orchestrator:queued` sweep over the items this run never claimed.

  // #427: the one write the teardown makes, onto a fresh read, of only what it decided. Everything else on the file survives — a `verification` array a
  // `verify` beside this wrote, a heartbeat. A session id fills an empty field and never replaces one, the rule `resolveItemSessionId` applied to the older
  // read: the file's value is the newer fact. `mutateRun`'s `assertDriver` can still refuse here, when a teardown outlasted this lease's freshness window and another
  // session took the run over meanwhile. That is exit `7` with the run still `running` and these entries dropped, and ending the run is then that session's. A
  // live driver's own command cannot cause it: every write is under the lock, so one that comes after the takeover reads this lease and is refused (#1119).
  const ended = mutateRun(dir, (fresh) => {
    for (const entry of attention) fresh.attention.push(entry);
    for (const item of fresh.queue) {
      if (pids.has(item.id)) item.pid = pids.get(item.id);
      if (typeof item.sessionId !== 'string' || item.sessionId === '') item.sessionId = sessionIds.get(item.id) ?? null;
    }
    fresh.updatedAt = nowISO();
  });

  // #1022: the merged items of a PR run whose issues are closed and whose work no PR carries yet. The PR itself is the session's to open, after this command
  // has returned: ending a run must not wait for the network. The late `already aborted` abort returned above, so only one session is ever told.
  const owed = prOwedItems(ended).length;

  // A one-line human-readable summary, printed BEFORE cmdFinish's own
  // `{"status":"aborted"}` JSON line, so a human watching this run does not
  // have to separately run `status --json` and cross-reference `attention`
  // by hand just to learn what abort actually did. A THIRD clause joined
  // the original two once branch mode gave abort something else worth
  // calling out on its own: a `branched` item's kept branch is neither a
  // full "removed" (its worktree went, its branch didn't) nor the marker
  // case's "left completely alone" (its worktree DID go) — silently
  // folding it into either existing count would misreport what abort
  // actually did to it.
  console.log(
    `abort: signalled ${signalledIds.length} live session(s)${signalledIds.length ? ` (${signalledIds.join(', ')})` : ''}; ` +
      `removed ${removedIds.length} item(s)${removedIds.length ? ` (${removedIds.join(', ')})` : ''}; ` +
      `kept ${keptBranchIds.length} branch(es) already staged 'branched'${keptBranchIds.length ? ` (${keptBranchIds.join(', ')} — see attention)` : ''}; ` +
      `kept ${keptItemIds.length} parked/failed item(s)${keptItemIds.length ? ` (${keptItemIds.join(', ')} — see attention)` : ''}; ` +
      `left ${preservedIds.length} in place with an in-progress marker${preservedIds.length ? ` (${preservedIds.join(', ')} — see attention)` : ''}` +
      // Only when there is one: a git that hung or a session `ps` would not name is rare enough that a "0" here on every abort would be noise.
      (unfinishedIds.length ? `; could not finish ${unfinishedIds.length} item(s) (${unfinishedIds.join(', ')} — see attention)` : '') +
      (owed > 0 ? `; ${owed} merged item(s) have no PR yet: open it now (SKILL.md §10)` : '')
  );

  return cmdFinish(['--status', 'aborted']);
}

// #226: the context a fix loop's resumable session may have peaked at and
// still be resumed. At or above it, §7 starts a fresh fixer instead. The
// 2026-09-24 retro put 69% of measured spend on sessions that peaked above
// 200k — the tier the rate fit does not model — and a resumed fix loop only
// ever grows the context it inherits, so 150k leaves that growth a margin.
// One constant rather than a flag or a BM_* variable: SKILL.md's env-var
// allowlist test exists to stop a knob nothing tunes, and the retro's
// resumed/fresh split is what should move this number, by an edit here.
const FRESH_FIX_PEAK_TOKENS = 150000;

const FIX_MODE_USAGE = 'usage: orchestrate.mjs fix-mode <itemId>';

// Whether §7's next fix loop resumes the item's last session or starts a
// fresh one, as one JSON line the driver copies instead of doing arithmetic
// (spec: docs/superpowers/specs/2026-09-25-fresh-session-fix-loop-design.md).
//
// "The last session" is the LAST entry of `item.usage` in array order, which
// is recording order: `usage` appends, and its replace-by-slot keeps an
// entry's position. So a second fix loop after a fresh first one resumes the
// first fixer — small context, and the reasoning that produced the current
// diff — rather than the long execute session behind it.
//
// Fresh when that entry has no session id (nothing to resume) or its peak is
// a finite number at or above the threshold. A missing peak — an entry
// written before #226, or a transcript with no per-turn usage — resumes:
// "unmeasured" is today's behaviour, never a guess in the expensive
// direction. No usage at all falls back to `item.sessionId`, the one watch
// records, with the same no-id-means-fresh rule.
//
// Read-only, so no lease (assertDriver's own comment): a resumed driver must
// get the answer the crashed one would have, from the run file alone, and it
// answers on a stopped or paused run exactly as on a running one.
function cmdFixMode(argv) {
  const itemId = argv[0];
  if (!itemId) throw new OrchestrateError(FIX_MODE_USAGE, 1);

  const dir = projectDir(orchHome(), resolveProjectRoot());
  const run = readRun(dir);
  const item = findQueueItem(run, itemId);

  const usage = Array.isArray(item.usage) ? item.usage : [];
  const last = usage.length > 0 ? usage[usage.length - 1] : null;
  const sessionId = last !== null ? last.sessionId : item.sessionId;
  const resumable = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
  const peak = last !== null ? finiteOrNull(last.peakContextTokens) : null;
  const fresh = resumable === null || (peak !== null && peak >= FRESH_FIX_PEAK_TOKENS);

  console.log(
    JSON.stringify({
      id: itemId,
      mode: fresh ? 'fresh' : 'resume',
      from: last !== null ? last.kind : 'execute',
      loop: last !== null && typeof last.loop === 'number' ? last.loop : null,
      sessionId: resumable,
      peak,
      threshold: FRESH_FIX_PEAK_TOKENS
    })
  );
  return 0;
}

// --- the pull request (pr mode, spec §4) ----------------------------------
//
// A `pr` run ends by opening one PR from its run branch into `prTarget`. The tool composes it and records where it landed;
// the driver runs `gh` between the two, and the tool itself makes no GitHub call — `pr-draft` reads the run file and git and
// writes one file under `<dir>`, `pr --url` writes one field. Splitting it this way keeps the one network write in the
// driver's own Bash call, where a classifier denial or a refused `gh` is seen and handled (it is not a park), and keeps
// everything that decides WHAT the PR says in code a test can run.

// Verbatim from shared/agent.ts's `PR_URL_PATTERN`, duplicated for the standalone reason MERGE_MODES' comment gives; a
// node test pins the two sources equal. The server reads `prUrl` back through its own copy and nulls anything else, so a
// drift would show up as a link the board silently drops — which is why the copy is guarded, not trusted.
const PR_URL_PATTERN = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

// The types a PR title may carry, highest rank first. `feat`/`fix`/`perf` are the three `ci / pr-title` lets carry a `!`
// and the three that cut a release; everything else a Conventional Commit can say folds into `chore`.
const PR_TITLE_TYPES = ['feat', 'fix', 'perf', 'chore'];
const PR_BREAKING_TYPES = new Set(['feat', 'fix', 'perf']);

// The terminal stages the `## Run` line counts, in the order it prints them (spec §4, *Body*).
const PR_RUN_COUNT_STAGES = ['merged', 'branched', 'parked', 'failed', 'skipped', 'ungroomed', 'needs-answers'];

const PR_DRAFT_USAGE = 'usage: orchestrate.mjs pr-draft';
const PR_USAGE = 'usage: orchestrate.mjs pr --url <https://github.com/<owner>/<repo>/pull/<n>>';

/**
 * The PR title for the merged items, given each one's §6 commit subject (`null` when its merge commit was not found).
 * `<type>(backlog)<!?>: <N> item(s)`. The type is the highest-ranked one any item's subject carries; an unparseable or
 * missing subject ranks `chore`, which is the floor, so it can never lower another item's type. The `!` goes on only when
 * some subject is breaking AND the winning type may carry one — a lone `refactor!` gives a plain `chore`, by design.
 */
export function prTitle(items) {
  let rank = PR_TITLE_TYPES.length - 1;
  let breaking = false;
  for (const { subject } of items) {
    const m = typeof subject === 'string' ? /^([a-z]+)(\([^)]*\))?(!)?: /.exec(subject) : null;
    if (m === null) continue;
    const index = PR_TITLE_TYPES.indexOf(m[1]);
    if (index !== -1) rank = Math.min(rank, index);
    if (m[3] === '!') breaking = true;
  }
  const type = PR_TITLE_TYPES[rank];
  const bang = breaking && PR_BREAKING_TYPES.has(type) ? '!' : '';
  return `${type}(backlog)${bang}: ${items.length} ${items.length === 1 ? 'item' : 'items'}`;
}

/**
 * The PR body: `## What's new` (merged items, queue order, by their run-file title), then `## Run`. The brief named a
 * second `subjects` parameter; nothing in the body reads a subject, so it takes the run alone.
 *
 * A title becomes ONE list line: a line break inside it would end the item and could start a heading or a new block, so
 * every break (and the whitespace around it) collapses to one space. Nothing else is escaped — backticks and the like are
 * Markdown the reader wants. The `- ` prefix keeps a title line from matching `^## `, the pattern a Phase C tag-message reader stops
 * at, so a title that begins `## ` cannot cut the section short. `## What's new` is the section Phase C's tag message takes verbatim
 * up to the next `^## `, which is why `## Run` is its own heading rather than a line.
 */
export function prBody(run, env = process.env) {
  const oneLine = (text) => String(text).replace(/\s*[\r\n]+\s*/g, ' ').trim();
  const merged = run.queue.filter(landedOnRunBranch);
  const counts = PR_RUN_COUNT_STAGES.map((stage) => [stage, run.queue.filter((item) => item.stage === stage).length])
    .filter(([, n]) => n > 0)
    .map(([stage, n]) => `${n} ${stage}`);

  const lines = ["## What's new", '', ...merged.map((item) => `- ${oneLine(item.title)} (#${item.id})`), '', '## Run', ''];
  // #1022: an aborted run's PR carries what had merged by then, and the reviewer has to know that the rest of the queue is not in it.
  const cutShort = run.status === 'aborted' ? ' The run was aborted, so its queue is incomplete.' : '';
  lines.push(`\`${run.runId}\` drained onto \`${run.base}\` from \`${run.prTarget}\`: ${counts.join(', ')}.${cutShort}`);

  // A degraded run (merge-mode branch after a denial) leaves the rest of its items as branches cut from the run branch, so
  // each one carries this PR's commits too: merging one into the target before this PR lands would ship part of it twice.
  const branched = run.queue.filter((item) => item.stage === 'branched');
  if (branched.length > 0) {
    const names = branched.map((item) => `\`${typeof item.branch === 'string' && item.branch !== '' ? item.branch : `backlog/${item.id}`}\``);
    lines.push('', `Left as branches, not in this PR: ${names.join(', ')} — merge them into \`${run.prTarget}\` only after this PR lands.`);
  }

  // #1022: an issue `reopen-merged` opened again waits for this PR, so its merge has to close it, and so does one whose close was never confirmed (landed, not
  // `merged`). Only those: every other merged item's issue is closed already.
  const reopened = merged.filter((item) => typeof item.reopenedAt === 'string' || item.stage !== 'merged');
  if (reopened.length > 0) lines.push('', ...reopened.map((item) => `Closes #${item.id}`));

  // The origin stamp is the body's last line (spec §1), so the board can link this run's PR back to the driver and to each merged item's session. The
  // driver's id wins over the env's: `pr-draft` takes no lease and may run from the session that aborted the run, whose own id is then the env's, but
  // the run still belongs to the driver it names. An item without a session id (merged by hand, or before sessions were recorded) is simply left out,
  // and no session at all means no stamp — originStamp returns null and the body is exactly what it was before.
  const driverSession = typeof run.driver?.sessionId === 'string' && run.driver.sessionId !== '' ? run.driver.sessionId : env.CLAUDE_CODE_SESSION_ID;
  const stamp = originStamp({
    session: driverSession,
    machine: env.BM_MACHINE_NAME,
    items: merged.filter((item) => typeof item.sessionId === 'string' && item.sessionId !== '').map((item) => ({ id: item.id, session: item.sessionId }))
  });
  if (stamp !== null) lines.push('', stamp);
  return `${lines.join('\n')}\n`;
}

/**
 * Each merged item's §6 commit subject, or `null` where it cannot be found. One `log` lists the first-parent commits of
 * `<prTarget>..<base>` — the run's own merges, newest first — and an item's merge commit is the first whose subject begins
 * `Merge backlog/<id>: ` (SKILL.md §9's message). Its §6 commit is the first that `rev-list --reverse --topo-order
 * M^1..M^2` prints: topological, so a fix-loop commit with a skewed clock still comes after the commit it fixes.
 *
 * Every call is HEAD-independent (bug-38): explicit, fully-qualified ranges, run from the project root. A missing merge
 * commit (merged by hand, then staged) is `null`, never a refusal; a range git cannot read at all is exit `1`, because a
 * title composed without it would be a guess presented as a fact.
 */
function mergedSubjects(projectRoot, run, merged) {
  const range = `refs/heads/${run.prTarget}..refs/heads/${run.base}`;
  const log = runBounded('git', ['-C', projectRoot, 'log', '--first-parent', '--format=%H %s', range], { encoding: 'utf8', timeout: spawnTimeoutMs() });
  if (log.status !== 0) {
    throw new OrchestrateError(`git log ${range} failed in ${projectRoot}. Nothing was written. git said: ${(log.stderr || '').trim()}`, 1);
  }
  const firstParents = log.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => ({ sha: line.slice(0, line.indexOf(' ')), subject: line.slice(line.indexOf(' ') + 1) }));

  return merged.map((item) => {
    const merge = firstParents.find((c) => c.subject.startsWith(`Merge backlog/${item.id}: `));
    if (merge === undefined) return null;
    const work = runBounded('git', ['-C', projectRoot, 'rev-list', '--reverse', '--topo-order', `${merge.sha}^1..${merge.sha}^2`], { encoding: 'utf8', timeout: spawnTimeoutMs() });
    const first = work.status === 0 ? work.stdout.split('\n')[0] : '';
    if (first === '') return null;
    const subject = runBounded('git', ['-C', projectRoot, 'log', '-1', '--format=%s', first], { encoding: 'utf8', timeout: spawnTimeoutMs() });
    return subject.status === 0 ? subject.stdout.trim() : null;
  });
}

// spec §4 step 1. Composes the PR and prints `{ title, bodyFile, head, target }` as one JSON line; the driver copies those
// into `gh pr create`. `head` is the run branch and `target` is `prTarget` — never `base` as a target, because in every
// SKILL.md command `<base>` means the run branch.
//
// Refuses (exit 1, nothing written) unless the run is a `pr` run with something `merged` and no `prUrl` yet. The mode is
// `mergeMode`, not `mergeModeEffective`: a run degraded to `branch` part-way still merged its earlier items onto the run
// branch, and those still need their PR. `prUrl` set means the PR exists, and a resumed session must not draft a second.
//
// Writes only `<dir>/pr/body.md`, never run.json, so it takes no driver lease (assertDriver's comment). An ended run
// drafts here too (#1022): the session that aborted it, to open its PR, and any session that has to give a person the `gh pr create` line. The body is
// written temp + rename in the same directory, as `writeRunAtomic` does, so `gh` never reads half a body.
function cmdPrDraft(argv) {
  if (argv.length > 0) throw new OrchestrateError(PR_DRAFT_USAGE, 1);

  const projectRoot = resolveProjectRoot();
  const dir = projectDir(orchHome(), projectRoot);
  const run = readRun(dir);

  if (run.mergeMode !== 'pr' || typeof run.prTarget !== 'string') {
    throw new OrchestrateError(`pr-draft is for a pr-mode run — this one's merge mode is '${run.mergeMode}'. Nothing was written.`, 1);
  }
  if (typeof run.prUrl === 'string') {
    throw new OrchestrateError(`this run's PR already exists (${run.prUrl}) — there is nothing to draft. Nothing was written.`, 1);
  }
  const merged = run.queue.filter(landedOnRunBranch);
  if (merged.length === 0) {
    throw new OrchestrateError('no item in this run is merged, so there is no PR to open. Nothing was written.', 1);
  }

  const subjects = mergedSubjects(projectRoot, run, merged);
  const title = prTitle(subjects.map((subject) => ({ subject })));
  const body = prBody(run);

  const prDir = path.join(dir, 'pr');
  fs.mkdirSync(prDir, { recursive: true });
  const bodyFile = path.join(prDir, 'body.md');
  const tmp = path.join(prDir, `.body.md.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, bodyFile);

  console.log(JSON.stringify({ title, bodyFile, head: run.base, target: run.prTarget }));
  return 0;
}

/**
 * True for an item whose work is on a `pr` run's run branch: `merged`, or `landedAt` on file without that stage. The second is an item whose merge was pushed
 * and whose close was sent, and whose stage was never written because the answer or the lease was lost; the driver then parks it, with its issue perhaps closed.
 */
function landedOnRunBranch(item) {
  return item.stage === 'merged' || typeof item.landedAt === 'string';
}

/**
 * The items a pull request is owed for: everything that landed in a run that asked for `pr` and has recorded no PR. Their issues closed at the merge into the
 * run branch, and only the run's PR carries that work to `prTarget`. Keyed on `mergeMode`, never `mergeModeEffective`, for the reason `pr-draft` is.
 */
function prOwedItems(run) {
  if (run.mergeMode !== 'pr' || typeof run.prUrl === 'string') return [];
  return run.queue.filter(landedOnRunBranch);
}

const REOPEN_MERGED_USAGE = 'usage: orchestrate.mjs reopen-merged';

/**
 * `reopen-merged` (#1022) — open the issues of an ended PR run again, because no pull request was opened for what it merged.
 *
 * An issue closes at the item's merge into the run branch, and only the run's PR carries that work to `prTarget`. A run that ends without one therefore leaves
 * issues that read completed on every machine while the work is on no branch anybody merges: `run-20261224-232300` lost seven fixes that way for four days.
 *
 * Refused with exit `1`, and no request made, unless the run is a `pr` run that has ended, has something `merged` and has no `prUrl`. A `paused` run has not
 * ended: it resumes onto the same run branch and opens its PR then. The driver lease is asserted before the first request, not only at the first write, because
 * the requests are the part another session must not repeat.
 *
 * Each item is its own request and its own `reopenedAt`, written as soon as the API has answered, so a call that dies half way is finished by the next one. An
 * item already stamped is passed over. One the API would not reopen gets an `attention` entry — this session's stdout may go unread — and the loop goes on;
 * the exit is then `9`. An API that is down or does not answer is asked once: the items after it get the same entry without another wait.
 * The server is safe to ask twice: it posts the comment once and writes nothing to an issue that is open.
 *
 * The stage stays `merged`. That is what happened in the run, and `pr-draft` still has to find the item. `updatedAt` stays too: the board reads it as the time
 * an ended run finished, and this command can run hours after that.
 */
function cmdReopenMerged(argv) {
  if (argv.length > 0) throw new OrchestrateError(REOPEN_MERGED_USAGE, 1);

  const dir = projectDir(orchHome(), resolveProjectRoot());
  const run = readRun(dir);
  assertDriver(run);
  if (run.mergeMode !== 'pr' || typeof run.prTarget !== 'string') {
    throw new OrchestrateError(`reopen-merged is for a pr-mode run — this one's merge mode is '${run.mergeMode}'. Nothing was written.`, 1);
  }
  if (typeof run.prUrl === 'string') {
    throw new OrchestrateError(`this run's PR exists (${run.prUrl}) and carries its merged items — there is nothing to reopen. Nothing was written.`, 1);
  }
  if (!FINISH_STATUSES.includes(run.status) || run.status === 'paused') {
    throw new OrchestrateError(`this run has not ended (it is '${run.status}'), so its PR can still be opened. Nothing was written.`, 1);
  }
  const merged = prOwedItems(run);
  if (merged.length === 0) {
    throw new OrchestrateError('no item in this run is merged, so there is no issue to reopen. Nothing was written.', 1);
  }

  const outcome =
    `The work on this item is finished on \`${run.base}\`, but it is not on \`${run.prTarget}\`, and no pull request was opened. ` +
    `Run \`${run.runId}\` closed this issue when it merged the item into that branch, so the issue is open again until the work reaches \`${run.prTarget}\`. ` +
    `Open a pull request from \`${run.base}\` before anyone does this work a second time.`;
  const reopened = [];
  const failed = [];
  let unreachable = null;
  for (const item of merged) {
    if (typeof item.reopenedAt === 'string') continue;
    let why = unreachable;
    if (why === null) {
      try {
        const res = apiCall('POST', '/api/items/state', { project: claimProjectOf(run), id: claimItemId(item.id), status: 'open', outcome });
        if (!res.ok) why = apiErrorText(res, 'the API refused it');
      } catch (e) {
        if (!(e instanceof OrchestrateError)) throw e;
        why = e.message;
        if (e.code === EXIT_API_DOWN || e.timedOut === true) unreachable = why;
      }
    }
    mutateRun(dir, (current) => {
      if (why === null) {
        findQueueItem(current, item.id).reopenedAt = nowISO();
      } else {
        current.attention.push({
          id: item.id,
          kind: 'parked',
          detail:
            `${claimItemId(item.id)} is closed, but its work is only on ${run.base} and no PR was opened — reopening the issue failed: ${why}. ` +
            'Run `orchestrate.mjs reopen-merged` again, or reopen it by hand.'
        });
      }
    });
    if (why === null) {
      reopened.push(item.id);
    } else {
      failed.push(item.id);
      console.error(`${claimItemId(item.id)} was not reopened: ${why}`);
    }
  }
  console.log(JSON.stringify({ reopened, failed }));
  return failed.length > 0 ? EXIT_API_REFUSED : 0;
}

// --- headless-settings: the plugin allowlist for a per-item session ----------------------------------------------------------------------------------
// Every per-item session SKILL.md launches (the execute, retry and fix lines) used to load every plugin enabled on the machine, which is a preamble of
// skills, hooks and agents a headless execute never uses — paid again on every turn. This verb writes the ONE settings file such a session is handed:
// the main tree's `.claude/settings.local.json` (which the worktree has no copy of) plus `enabledPlugins: { <plugin>: false }` for every enabled plugin
// the allowlist does not name. One file, never a second `--settings` flag beside the first, because `claude` keeps only the LAST `--settings` it is
// given — a separate allowlist file would silently drop the person's local permissions. The measurements and the probe that found that are in
// `references/rationale.md` ("Why a per-item session loads only an allowlist of plugins").
//
// The allowlist is `~/.backlog-manager/settings/headless.json`, written only by the server (`POST /api/settings/headless`) and only read here. The
// default list, the name shape and the cap below are a hand TWIN of `DEFAULT_HEADLESS_PLUGINS`, `HEADLESS_PLUGIN_SHAPE` and `HEADLESS_PLUGINS_MAX` in
// `shared/agent.ts` — a skill's tools import nothing from `shared/` — and `test/guards/headless-twin.test.ts` imports this module and fails when the
// two drift. Change both or neither.
//
// The verb never fails a launch. Every way it can go wrong — the setting off, the file unreadable, `claude plugin list` failing or slow, nothing to
// disable, the write refused — prints nothing on stdout and exits 0, and the launcher falls back to `settings.local.json` alone, which is exactly the
// session it launched before this verb existed. A misread allowlist trims NOTHING rather than falling back to the default list: guessing which plugins
// a person meant to keep is how a run loses one it needed. Each failure leaves one stderr line, which the launcher sends to `logs/<id>.headless.err`.
// The one non-zero exit is the linked-worktree refusal every verb that walks up from cwd shares (exit 1) — the launcher reads it like an empty answer.
//
// Synchronous throughout (`spawnSync`, `fs.*Sync`), so the `process.exitCode = main(...)` rule at the bottom of this file still holds.

export const HEADLESS_DEFAULT_PLUGINS = ['backlog-manager', 'superpowers'];
export const HEADLESS_PLUGIN_SHAPE = /^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/;
export const HEADLESS_PLUGINS_MAX = 32;
// Always kept, whatever the list says: the session's own skill (`/backlog-execute`) lives in this plugin, so trimming it would launch a session that
// cannot run the one command its prompt starts with. The hand twin of `HEADLESS_ALWAYS_KEPT_PLUGIN` (`shared/agent.ts`), exported only so
// `test/guards/headless-twin.test.ts` can hold the two together.
export const HEADLESS_ALWAYS_KEPT = 'backlog-manager';
// The id suffix of the desktop app's own plugins (security, privacy, telemetry). Never switched off, recognised by the id rather than by `scope`,
// because `claude plugin list --json` does not report them at all today — this rule is defensive, for the day it does.
const HEADLESS_BUILTIN_SUFFIX = '@builtin';
// The item id is substituted into a file name, so it is held to a shell- and path-inert shape: no `/`, no leading `-` or `.`.
const HEADLESS_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HEADLESS_LIST_TIMEOUT_MS = 15000;
const HEADLESS_USAGE = 'usage: orchestrate.mjs headless-settings <itemId>';

// `$BM_HEADLESS_FILE` when set — the variable the server's `headlessFile()` reads, so one test points both at one temp file — else the default path.
export function headlessFile() {
  return process.env.BM_HEADLESS_FILE || path.join(os.homedir(), '.backlog-manager', 'settings', 'headless.json');
}

// The twin of `parseHeadlessConfig` (shared/agent.ts): exactly the two keys, `enabled` a boolean, `plugins` at most HEADLESS_PLUGINS_MAX strings of
// the shape, duplicates dropped in first-seen order. Returns `{ ok, config }` or `{ ok: false, member }`, the shared parser's own answer.
export function parseHeadlessConfigTwin(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, member: 'headless' };
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, 'enabled') || !Object.hasOwn(value, 'plugins')) return { ok: false, member: 'headless' };
  if (typeof value.enabled !== 'boolean') return { ok: false, member: 'enabled' };
  const list = value.plugins;
  if (!Array.isArray(list) || list.length > HEADLESS_PLUGINS_MAX) return { ok: false, member: 'plugins' };
  const plugins = [];
  for (const [i, name] of list.entries()) {
    if (typeof name !== 'string' || !HEADLESS_PLUGIN_SHAPE.test(name)) return { ok: false, member: `plugins[${i}]` };
    if (!plugins.includes(name)) plugins.push(name);
  }
  return { ok: true, config: { enabled: value.enabled, plugins } };
}

// Which enabled plugins to switch off: every `enabled: true` entry of the inventory whose id is not `@builtin`, not `backlog-manager`, and matched by no
// allowlist entry — an entry matching by the full id (`caveman@caveman`) or by the bare name before the `@` (`caveman`). A plugin already disabled is
// not written: the file only ever ADDS `false`, so it can never turn something on the person turned off.
export function headlessDenyMap(inventory, allow) {
  const deny = {};
  for (const entry of inventory) {
    if (entry === null || typeof entry !== 'object' || entry.enabled !== true || typeof entry.id !== 'string') continue;
    const id = entry.id;
    if (id.endsWith(HEADLESS_BUILTIN_SUFFIX)) continue;
    const name = id.includes('@') ? id.slice(0, id.indexOf('@')) : id;
    if (name === HEADLESS_ALWAYS_KEPT) continue;
    if (allow.includes(id) || allow.includes(name)) continue;
    deny[id] = false;
  }
  return deny;
}

// The allowlist in force, or `null` when nothing should be trimmed (the setting off, or the file unreadable — the latter with its stderr line).
function readHeadlessAllowlist() {
  const file = headlessFile();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [...HEADLESS_DEFAULT_PLUGINS];
    console.error(`headless-settings: ${file} could not be read (${e.code ?? e.message}) — trimming nothing`);
    return null;
  }
  let parsed;
  try {
    parsed = parseHeadlessConfigTwin(JSON.parse(text));
  } catch {
    parsed = { ok: false, member: 'headless' };
  }
  if (!parsed.ok) {
    console.error(`headless-settings: ${file} is not a valid headless config (${parsed.member}) — trimming nothing`);
    return null;
  }
  return parsed.config.enabled ? parsed.config.plugins : null;
}

// `claude plugin list --json`, or `null` with one stderr line. Bounded: a CLI that hangs must not hold a launch, so the child is SIGKILLed at the
// timeout (`BM_HEADLESS_LIST_TIMEOUT_MS` shortens it, for the test that proves the bound).
function readPluginInventory(cwd) {
  const timeout = limitFrom('BM_HEADLESS_LIST_TIMEOUT_MS', HEADLESS_LIST_TIMEOUT_MS);
  const options = { cwd, encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 };
  const r = runBounded('claude', ['plugin', 'list', '--json'], options, { timeoutAsResult: true });
  if (r.error || r.status !== 0) {
    const why = r.timedOut !== null ? `timed out after ${timeout} ms` : r.error ? r.error.message : `exited ${r.status ?? r.signal}`;
    console.error(`headless-settings: claude plugin list --json ${why} — trimming nothing`);
    return null;
  }
  let list;
  try {
    list = JSON.parse(r.stdout);
  } catch {
    list = null;
  }
  if (!Array.isArray(list)) {
    console.error('headless-settings: claude plugin list --json did not print a JSON array — trimming nothing');
    return null;
  }
  return list;
}

// The main tree's `settings.local.json` as an object: absent is `{}` silently, anything that is not a JSON object is `{}` with a stderr line (the
// deny map is still worth writing — the launch would otherwise have passed that same broken file, and claude would have refused it either way).
function readLocalSettings(root) {
  const file = path.join(root, '.claude', 'settings.local.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`headless-settings: ${file} could not be read (${e.code ?? e.message}) — writing the plugin list alone`);
    return {};
  }
  try {
    const value = JSON.parse(text);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // fall through to the one stderr line below
  }
  console.error(`headless-settings: ${file} is not a JSON object — writing the plugin list alone`);
  return {};
}

/**
 * `headless-settings <itemId>` — print the path of the settings file SKILL.md's launch lines hand a per-item session, or nothing. See the section
 * comment above for why every failure is "print nothing, exit 0".
 *
 * Written to `<dir>/headless/<id>.json` (overwritten each launch, archived with the run as an ordinary sidecar), temp + rename in that directory, mode
 * 0600 — it is a copy of `settings.local.json`, which can carry an `env` block with secrets in it.
 */
function cmdHeadlessSettings(argv) {
  if (argv.length !== 1 || !HEADLESS_ID_SHAPE.test(argv[0])) throw new OrchestrateError(HEADLESS_USAGE, 1);
  const itemId = argv[0];
  const root = resolveProjectRoot();

  const allow = readHeadlessAllowlist();
  if (allow === null) return 0;
  const inventory = readPluginInventory(root);
  if (inventory === null) return 0;
  const deny = headlessDenyMap(inventory, allow);
  if (Object.keys(deny).length === 0) return 0;

  const settings = structuredClone(readLocalSettings(root));
  const local = settings.enabledPlugins;
  if (local !== undefined && (local === null || typeof local !== 'object' || Array.isArray(local))) {
    console.error('headless-settings: settings.local.json carries an enabledPlugins that is not an object — replaced by the plugin list');
  }
  const kept = local !== null && typeof local === 'object' && !Array.isArray(local) ? local : {};
  // A deny always wins; an allowlisted plugin keeps whatever the local file said about it.
  settings.enabledPlugins = { ...kept, ...deny };

  const outDir = path.join(projectDir(orchHome(), root), 'headless');
  const target = path.join(outDir, `${itemId}.json`);
  const tmp = path.join(outDir, `.${itemId}.json.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    console.error(`headless-settings: could not write ${target} (${e.code ?? e.message}) — trimming nothing`);
    return 0;
  }
  console.log(target);
  return 0;
}

// spec §4 step 3. Records the PR's URL on the run — the one piece of `gh` output that ever reaches a tool argument, and
// only through PR_URL_PATTERN. Validated before the run is read, like every "a problem with THIS call" check. A run not in
// `pr` mode is refused too: `prUrl` is `null` under `merge`/`branch` by contract, and this is its only writer.
function cmdPr(argv) {
  let url;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url') url = argv[++i];
    else throw new OrchestrateError(PR_USAGE, 1);
  }
  if (url === undefined) throw new OrchestrateError(PR_USAGE, 1);
  if (!PR_URL_PATTERN.test(url)) {
    throw new OrchestrateError(`--url must be a GitHub pull request URL matching ${PR_URL_PATTERN} (got ${JSON.stringify(url)}). Nothing was written.`, 1);
  }

  const dir = projectDir(orchHome(), resolveProjectRoot());
  const run = mutateRun(dir, (current) => {
    if (current.mergeMode !== 'pr') {
      throw new OrchestrateError(`pr --url is for a pr-mode run — this one's merge mode is '${current.mergeMode}'. Nothing was written.`, 1);
    }

    current.prUrl = url;
    // Only while the run is live: the board reads `updatedAt` as the time an ended run finished, and the PR of an aborted one is recorded after that (#1022).
    if (current.status === 'running') current.updatedAt = nowISO();
  });
  console.log(JSON.stringify({ prUrl: run.prUrl }));
  return 0;
}

const USAGE = `usage: orchestrate.mjs <command>

commands:
  init         create and lock a new run for a project
  claim        take a crashed run over as its driver, and heartbeat it
  plan         preview the gated queue init would build, without writing
  stage        move a queue item to a new stage
  merge-mode   record a merge mode downgrade (merge|pr -> branch only)
  merge-check  find the base tree and test both merge preconditions (never merges)
  leftover     say what an earlier run left for an item (read-only)
  worktree     create an item's worktree, refusing any leftover but a bare branch
  cleanup      after a merge or a branch-mode stop: remove the worktree, delete the merged branch, report a runner fix
  inspect      §5 in one call: stage inspecting (or, on a usage-limit transcript, record the hold and print its limit instead), record the session's cost, count and save the calls it was refused and how many of them block, say where the item stands
  heartbeat    re-stamp the run's updatedAt
  keepalive    re-stamp it on an interval while an item is reviewing and this session's process is alive (started in the background)
  attention    record something a human should look at
  assume       record a question this run answered itself (decide mode only)
  finish       set the run's final status
  unpause      mark a paused run running again (a --resume session's first write)
  status       print the current run
  watch        survive a long headless child across the loop's own Bash cap
  denials      list the permission denials a session's transcript recorded and how many of them block (--save writes them beside it)
  usage        record what one dispatched session cost, from its transcript
  fix-mode     say whether the next fix loop resumes the last session or starts fresh
  verify       run the project's proof commands and record them
  snapshot     write a tracker item + its Outcome to one file (tracker projects only)
  reconcile    read-only crash-recovery report
  pr-draft     compose a pr-mode run's pull request title and body (writes only <dir>/pr/body.md)
  pr           record the pull request's url on a pr-mode run (pr --url <url>)
  reopen-merged  open the issues of an ended pr-mode run again when it opened no pull request
  headless-settings  write the settings file a per-item session is launched with (prints its path, or nothing)
  abort        tear down worktrees/branches and end the run`;

// --- CLI dispatch --------------------------------------------------------
// Thin by design (see the "commands" section comment above): main only maps
// a command name to its cmdXxx function and turns any OrchestrateError it
// throws into the matching exit code. Every cmdXxx function validates
// everything it can before its first write, so an error thrown from inside
// one is, by construction, thrown before that command has touched
// run.json — which is what makes "errors must write nothing at all" true
// without main having to enforce it itself.
//
// The full exit-code contract, in one place — the backlog-orchestrate
// SKILL's own prose quotes this verbatim, so it must stay accurate here
// first:
//   0  success.
//   1  bad args, an unknown item id, an unknown stage/kind string, or
//      missing required input — a problem with THIS call, independent of
//      run state. Nothing is ever written when a command exits 1. Three
//      exit 1s are the deliberate exceptions to "independent of run state":
//      `stage <id> merged` under a branch-mode run (see cmdStage's own
//      comment) and `merge-mode` refusing anything but a merge|pr -> branch
//      move (see cmdMergeMode's own comment) both depend on the run file's
//      own mergeModeEffective, and `assume` under a park-mode run (see
//      cmdAssume's own comment) depends on its questionMode — none of the
//      three on the call's args alone. Listed here so this contract doc
//      doesn't quietly go stale on the cases where it isn't quite true. The
//      "nothing written" half of the guarantee still holds for all three.
//      pr mode adds three more of the same shape: `pr-draft` refuses a run that
//      is not `pr`, has nothing `merged` or already has a `prUrl`, and `pr
//      --url` refuses a run that is not `pr` (see cmdPrDraft and cmdPr) —
//      nothing written by either, `<dir>/pr/` included. `reopen-merged` (#1022)
//      is the third: it refuses a run that is not `pr`, has not ended, has
//      nothing `merged` or already has a `prUrl`. `keepalive` (#951)
//      is `1` too when it cannot find the process of the session that started
//      it: no CLAUDE_CODE_SESSION_ID, or no running entry in Claude Code's
//      registry. Its other ends are all exit `0`, named in `ended`.
//      A run lock that cannot be had in time is a `1` as well, and there
//      "nothing written" covers only the refused write: a command of several
//      writes keeps what it wrote before it.
//   3  no run exists for this project (readRun's own refusal) — EXCEPT for
//      `watch`, which also exits 3 when its own `--budget-ms` elapses with
//      the child still alive. That second meaning is a deliberate reuse of
//      the same number, not a collision this file failed to notice: see
//      cmdWatch's own comment for why "no run yet" and "still running, try
//      again" are the same shape of retry from the caller's point of view.
//   4  lock held — a fresh OR stale `status: "running"` run.json refusing a
//      plain `init` (see cmdInit's own long comment on why both refuse
//      identically).
//   5  `verify` found nothing it could resolve to prove the item works —
//      that command's own exit alone; no other command ever returns it.
//   6  `stage <id> preflight` and `stage <id> dispatched` alone: a pause
//      request is effective for this run and the call would start work on an
//      item (see cmdStage's own comment for why exactly those two, and why an
//      item already in flight, a retry included, is exempt). Nothing is
//      written. It is not a `1` because a `1` means "fix this call and
//      retry" and this one must never be retried: the reaction is a
//      DIFFERENT command entirely, `finish --status paused` —
//      `references/stopping.md`, "Pausing".
//   7  another session holds this run's driver lease (bug-19): every mutating
//      command refuses it, and `claim`/`abort` refuse to take over a run that
//      is `running`, FRESH and already led. The refused write writes nothing;
//      a command of several writes (`merge-check`, `inspect` and a tracker
//      run's `claim` among them) keeps those it made before the lease moved.
//      Its own number rather than a `1` for the same reason `6` is: the
//      reaction is not "fix this call and retry" but STOP — another session is
//      driving this run, so write nothing more and exit
//      (references/recovery.md). `unpause` is the
//      one writing command exempt from it; see cmdUnpause for why.
//   8  the backlog-manager API is not running (task-47), on a TRACKER project
//      only — a files project makes no request on any path and can never see
//      this. Nothing is written. Its own number rather than a `1` for the
//      reason backlog.mjs's own exit `5` has one: "the store said no" and
//      "there is no store reachable at all" are different things, and the
//      second has the same fix every time (`pnpm run dev`, `pnpm run
//      docker:up`). It is `8` rather than `5` only because `5` and `3` were
//      already taken here and SKILL.md branches on both.
//   9  an API refusal this command could not absorb (task-47) — a 503 with no
//      token, a 502 from GitHub, a 400 naming a field this tool composed.
//      Nothing is written. Distinct from `1`, which means "this call was
//      wrong": a `9` means the call was right and the other side would not do
//      it, so the reaction is a park rather than a fix. Refusals a command CAN
//      absorb never reach it — a `claim` 409 naming another holder is exit `0`
//      and a `skipped` item, because a refusal is information.
//      `reopen-merged` (#1022) is the one exception to "nothing is written": it
//      asks per item, keeps what was reopened, records the rest in `attention`,
//      and exits `9` for them — for an API that is down too, never `8`.
//  10  a stop was requested for this run (bug-39) — `stage` refuses EVERY
//      transition with it, and `watch` returns it after signalling the child
//      it was given the pid of. Nothing is written by the `stage` refusal.
//      `unpause` refuses with it too (#305), writing nothing: an unpause would
//      retire the stop by stamping `unpausedAt` past it.
//      `6`'s sibling and deliberately not `6` itself: a `6` means "stop at
//      the next item boundary, then `finish --status paused`", a `10` means
//      "stop now and go to `--abort`". Those are different commands and
//      different endings, and a run that collapsed them would finish the item
//      a person just asked it to abandon.
export function main(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'init') return cmdInit(rest);
    if (cmd === 'claim') return cmdClaim(rest);
    if (cmd === 'plan') return cmdPlan(rest);
    if (cmd === 'stage') return cmdStage(rest);
    if (cmd === 'merge-mode') return cmdMergeMode(rest);
    if (cmd === 'merge-check') return cmdMergeCheck(rest);
    if (cmd === 'leftover') return cmdLeftover(rest);
    if (cmd === 'worktree') return cmdWorktree(rest);
    if (cmd === 'cleanup') return cmdCleanup(rest);
    if (cmd === 'inspect') return cmdInspect(rest);
    if (cmd === 'heartbeat') return cmdHeartbeat(rest);
    if (cmd === 'keepalive') return cmdKeepalive(rest);
    if (cmd === 'attention') return cmdAttention(rest);
    if (cmd === 'assume') return cmdAssume(rest);
    if (cmd === 'finish') return cmdFinish(rest);
    if (cmd === 'unpause') return cmdUnpause();
    if (cmd === 'status') return cmdStatus(rest);
    if (cmd === 'watch') return cmdWatch(rest);
    if (cmd === 'denials') return cmdDenials(rest);
    if (cmd === 'usage') return cmdUsage(rest);
    if (cmd === 'fix-mode') return cmdFixMode(rest);
    if (cmd === 'verify') return cmdVerify(rest);
    if (cmd === 'snapshot') return cmdSnapshot(rest);
    if (cmd === 'reconcile') return cmdReconcile(rest);
    if (cmd === 'pr-draft') return cmdPrDraft(rest);
    if (cmd === 'pr') return cmdPr(rest);
    if (cmd === 'reopen-merged') return cmdReopenMerged(rest);
    if (cmd === 'headless-settings') return cmdHeadlessSettings(rest);
    if (cmd === 'abort') return cmdAbort();
    console.error(`unknown command: ${cmd ?? '(none)'}\n\n${USAGE}`);
    return 1;
  } catch (e) {
    // drift-lib's own runner throws its own error (`plan` reads drift through it), with the same `code` contract.
    if (!(e instanceof OrchestrateError || e instanceof SpawnTimeoutError)) throw e;
    console.error(e.message);
    return e.code;
  }
}

// Twin of `isMain` in `skills/backlog/tools/backlog.mjs`, which carries the reasoning; `scripts/run-as-main.test.mjs` pins every copy.
function isMain(url) {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

// `process.exitCode`, NOT `process.exit()` — the same rule all three skill
// CLIs follow; retro.mjs's own entry guard carries the full record of the
// incident (a `--json` payload silently cut at exactly 65,536 bytes, because
// writing to a PIPE is asynchronous and `process.exit()` never drains it,
// while a `> file.json` redirect is synchronous on POSIX and always looked
// fine). `status --json` prints the run file verbatim, so this tool has a
// payload that outgrows the buffer as soon as a queue is long.
//
// This file looks like the one that might need the forced exit and does not:
// every child process is `spawnSync` (reaped before the call returns), and
// `watch` and `keepalive` sleep through `sleepSync`, an `Atomics.wait` that BLOCKS the
// thread rather than scheduling a timer. There is no `setTimeout`, no
// `setInterval`, no async/await, no server and no stdin read here, so `main`
// returning leaves no live handle. A future edit that introduces one must
// close it rather than restore `process.exit()`, which would bring the
// truncation back with it.
if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
