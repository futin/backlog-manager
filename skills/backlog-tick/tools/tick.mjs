#!/usr/bin/env node
// tick: pick at most ONE unit of backlog work per scheduled tick — an execute of a ready bug or task, or a groom of an ungroomed bug or a refactor —
// when nothing else is in this project's pipeline, and remember what each tick did so a failure is not retried until the item changes.
//
//   tick.mjs decide [--max-prs M] [--max-plans N] [--max-usage P] [--max-points S] [--base <ref>] [--lock-ttl <minutes>] [--dry-run | --peek]
//   tick.mjs record <id> ok|failed --kind groom|execute [--reason <text>]
//   tick.mjs status [--json]
//   tick.mjs forget <id>
//
// `decide` prints ONE JSON line and exits 0 for every verdict — `execute`, `groom`, `recover`, `busy`, `idle` — because a verdict is an answer, not a failure:
// the `backlog-tick` skill reads it and acts. `--peek` is the scheduler's pre-spawn gate (the dashboard's routine `when:` key), never the session's: it is a
// dry run that still records its caps, and it exits 10 for `idle` / `busy` so a shell can test it — the gate must carry the same decide flags as the job's
// prompt, or it answers a question the session will not ask. Exit 1 is a usage error; exit 2 is the tool itself failing (an unreadable `state.json`, say),
// which the skill must stop on rather than read as "nothing to do"; exit 3 is `record` finding the lock held under another id — the outcome written, the lock
// left (see `cmdRecord`). An omitted `--max-prs` / `--max-plans` falls back to `tick.json`'s `maxPrs` / `maxPlans` (Runs › Settings › Backlog tick), then to
// 2 / 3: a flag is a fact about one schedule, the setting the machine's default for every job that does not say (#378). `--max-usage P` is the same shape for
// the five-hour usage cap (flag, else `maxUsage`, else off) and holds the tick as `idle` while the board's usage reading is at or over it (gate 3d,
// `cmdDecide`; docs/subsystems/skills.md, "Gate 3d"). `--max-points S` is that shape again (flag, else `maxPoints`, else off) and picks rather than holds: only
// an item scored S or below is executed, one nobody scored is not, and grooming is not limited (step 5). The design is
// docs/superpowers/specs/2026-10-22-backlog-tick-design.md; this header keeps only what the code needs.
//
// What this file never does, each for a reason worth keeping:
//   - **It never writes git.** Every git call is a read (`rev-parse`, `show`, `ls-tree`, `show-ref`, `symbolic-ref`, `worktree list`). The tick's
//     units do their own git — execute's `pr` finish owns its branch and worktree — and a scheduler that also wrote git would be a second hand on the
//     same refs.
//   - **It imports nothing from another skill's `tools/`, nor from `server/` or `shared/`**, and shells out to neither `orchestrate.mjs` nor `backlog.mjs`: an
//     install is a copy of whatever shipped, and a prune of one skill must never break another (CLAUDE.md Invariants). Every borrowed rule is a TWIN with a
//     comment naming its original, in `tick-lib.mjs`, `tick-hold.mjs` or below.
//   - **It never writes outside `tickHome()` — save one API write on a tracker project.** The lock, `state.json` and `last-decide.json` are
//     `tick-state.mjs`'s, and only there. The exception is #835's shared tick outcome: `record … failed`, the recovery of a killed tick (`recover`, #886) and
//     `forget` POST one comment to the issue through `/api/items/comment` (`apiPost`), because a failure recorded only on this machine let every other machine
//     run the same failed item again. Nothing else in this file writes, through the API or otherwise.
//
// Async on purpose, and safe to end with `process.exitCode = await main(...)` for the reason `backlog.mjs` and `jira.mjs` give (the skill-CLI exit invariant):
// every `fetch` is awaited to completion with `connection: close`, its timeout is an `AbortSignal.timeout` (an unref'd timer), and every child is `spawnSync`,
// so nothing holds the event loop open once `main` returns.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HALT_DEFAULT, MAX_PLANS_DEFAULT, MAX_PRS_DEFAULT, USAGE_MAX, USAGE_MIN, readTickSettings, streakOf } from './tick-breaker.mjs';
import { ownAccountUuid, readUsageHoldTwin } from './tick-hold.mjs';
import {
  CLAIM_STALE_MS,
  apiBase,
  deriveGroomed,
  executeBranchName,
  executeId,
  executeTreeName,
  hostIdentity,
  isMarked,
  orchHome,
  orderExecute,
  orderGroom,
  POINTS,
  pointsOf,
  projectDir,
  projectSource,
  readFrontmatter,
  renderTickOutcome,
  tickHome,
} from './tick-lib.mjs';
import {
  claimStaleLock,
  contentHash,
  dropClaim,
  forgetItem,
  isSkipped,
  lockSnapshot,
  readState,
  recordOutcome,
  releaseLock,
  restoreClaim,
  writeLastDecide,
  writeLock,
} from './tick-state.mjs';

const USAGE = `usage:
  tick.mjs decide [--max-prs M] [--max-plans N] [--max-usage P] [--max-points S] [--base <ref>] [--lock-ttl <minutes>] [--dry-run | --peek]
  tick.mjs record <id> ok|failed --kind groom|execute [--reason <text>]
  tick.mjs status [--json]
  tick.mjs forget <id>
an omitted --max-prs / --max-plans is tick.json's maxPrs / maxPlans (Runs › Settings › Backlog tick), else 2 / 3
--max-usage P (1-100) holds the tick while this machine's five-hour Claude usage is at or over P%; omitted, tick.json's maxUsage, else off
--max-points S (${POINTS.join(', ')}) executes only items scored S or below, never one with no score; omitted, tick.json's maxPoints, else no limit`;

// Three hours: comfortably above any sane job `timeout:`, so a lock this old belongs to a tick the dashboard killed (spec, "A tick the dashboard killed").
const DEFAULT_LOCK_TTL_MIN = 180;
// The floor for appending `--low-risk-auto-merge`: the default TTL, which covers an execute's wait of up to 45 minutes with room to spare.
const LOW_RISK_MIN_LOCK_TTL_MIN = 180;
const DEFAULT_BASE = 'main';

// The stack check is the one request with a deadline of its own: a tracker tick with the stack down must say `idle: stack down` promptly, not hang a
// scheduled step. Every other request gets a longer one only so a wedged server cannot hold a tick forever.
const HEALTH_TIMEOUT_MS = 2_000;
const API_TIMEOUT_MS = 15_000;
// The usage read (gate 3d). The route may have to wake its own cache cold — worst case 4 s for the health probe plus 5 s for the usage fetch — so 10 s is the
// smallest budget that does not turn a slow-but-working first read into a fail-open pass. Past it the tick proceeds as if uncapped, which is the gate's
// whole stance on a missing reading, so a longer budget would only delay that answer.
const USAGE_TIMEOUT_MS = 10_000;

// `gh pr list`'s ceiling, asked for explicitly because gh's default is 30. A result that REACHES it may have been cut, so it cannot be a count.
const GH_PR_LIMIT = 500;

// `gh pr list`'s bound (#586). It had none: a stalled GitHub, or a `gh` waiting on a prompt, held `decide` — and so the scheduled step — for as long as the
// stall lasted, while every API read beside it was already bounded by `API_TIMEOUT_MS`. The same 15 s, because it is the same kind of read. A timed-out
// `gh` is one more way the count cannot be trusted, so it lands in the `null` branch `openExecutePrs` already has, and execute is capped. `BM_GH_TIMEOUT_MS`
// exists for the tests alone, read per call and ignored unless it is a positive integer.
const GH_TIMEOUT_MS = 15_000;

function ghTimeoutMs() {
  const raw = Number(process.env.BM_GH_TIMEOUT_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : GH_TIMEOUT_MS;
}

// Every program this tool starts goes through `runBounded`, which refuses to start one without a limit (#913): a git waiting on a lock or a dead disk held
// `decide`, and the scheduled step with it, for as long as it liked. `BM_SPAWN_TIMEOUT_MS` exists for the tests alone, read per call and ignored unless it is a
// positive integer.
const SPAWN_TIMEOUT_MS = 60_000;

function spawnTimeoutMs() {
  const raw = Number(process.env.BM_SPAWN_TIMEOUT_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : SPAWN_TIMEOUT_MS;
}

const MARKER = '[backlog-tick]';

// Twin: `SECTIONS` in skills/backlog/tools/backlog.mjs — the directory under `backlog/` and the id prefix its files carry.
const SECTION_PREFIX = { bugs: 'bug', ideas: 'idea', tasks: 'task', refactors: 'ref', 'out-of-scope': 'oos' };
const PREFIX_SECTION = Object.fromEntries(Object.entries(SECTION_PREFIX).map(([s, p]) => [p, s]));
const ALL_SECTIONS = Object.keys(SECTION_PREFIX);

// A files item id, as a NAME under `.worktrees/` — the orchestrator's `<root>/.worktrees/<id>` and execute's `<root>/.worktrees/execute-<id>` are the two
// tree kinds the busy scan skips, and nothing else under `.worktrees/` is.
const FILE_ITEM_ID = /^(?:bug|idea|task|ref|oos)-\d+$/;

// A ref the tool will put after `git show` and into the skill's args. Shaped narrowly on purpose: a leading `-` would be read by git as an option.
// Twins, byte-equal since #343: `BASE_BRANCH_SHAPE` in `server/src/items/base-branch.util.ts` and `BASE_SHAPE` in `backlog-orchestrate/tools/orchestrate.mjs`.
const REF_SHAPE = /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/;

class UsageError extends Error {}

const shown = (value) => (value === undefined ? 'nothing' : JSON.stringify(value));

// --- child processes -----------------------------------------------------

/** A program that did not finish within its limit. It says nothing about what it was asked, so it is never read as "no": `main` exits 2 on it. */
class SpawnTimeoutError extends Error {}

// The one place this tool starts a program: `spawnSync`'s own result plus `timedOut`, null or the sentence naming the command and the limit. A timeout THROWS
// unless the caller says it reads `timedOut` itself, so forgetting is loud.
export function runBounded(command, args, { timeout, ...options } = {}, { timeoutAsResult = false } = {}) {
  if (!Number.isInteger(timeout) || timeout <= 0) throw new TypeError(`${command} was started without a time limit`);
  const result = spawnSync(command, args, { ...options, timeout });
  if (result.error?.code !== 'ETIMEDOUT') return { ...result, timedOut: null };
  const limit = timeout % 1000 === 0 ? `${timeout / 1000} s` : `${timeout} ms`;
  const timedOut = `${[command, ...args].join(' ').slice(0, 200)} did not finish within ${limit}`;
  if (!timeoutAsResult) throw new SpawnTimeoutError(timedOut);
  return { ...result, timedOut };
}

// --- git (read-only) -----------------------------------------------------

// `ok: false` is git's own "no". A git that never answered throws instead: as a "no" it would read as "no ready bug or task" about a backlog nobody read.

function git(root, args) {
  const r = runBounded('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: spawnTimeoutMs() });
  return { ok: r.status === 0, stdout: r.stdout ?? '' };
}

// Twin: `resolveProjectRoot` in skills/backlog-orchestrate/tools/orchestrate.mjs — the nearest directory at or above the (resolved, NEVER realpath'd) cwd that
// holds a `.git` entry. Not `git rev-parse --show-toplevel`, which realpaths (`/var` → `/private/var` on macOS): the registry's `projectPath` and the run-state
// key are compared as raw strings everywhere in this app, and a realpath'd root would match neither. `null` where orchestrate throws — here "not a project" is
// a verdict, not an error.
function findRoot(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// The four ways a cwd is not a project a tick may work, in the brief's order, or `{ root, source }`. For `decide` a linked worktree is refused rather than
// resolved to its main tree: a tick's state, lock and run-state key are the MAIN checkout's, and a tick fired inside a linked worktree is a misconfigured job,
// not a request to work somewhere else.
//
// `followLinked` is the other three verbs' answer (C1 of the final review). `record` runs at the end of a tick whose execute ran `--finish pr`, and that skill
// runs every command as `cd <tree> && …` — in a main session the Bash tool's cwd persists, so the session comes back sitting in `.worktrees/execute-<id>`.
// Refused there, `record` exited 2, the lock stayed held for the whole `--lock-ttl` and the recovery then recorded the PR it opened as `killed at timeout`.
// The refusal's reason is about where a tick is FIRED, not where it is recorded, so `record`, `status` and `forget` follow a linked worktree to its main
// tree: the parent of the common git dir, which is what orchestrate.mjs's `linkedWorktreeInfo` names as `projectRoot` — and, like it, only when that
// common dir is a `.git` directory, since a bare main repo's parent is not a checkout of anything. The main tree is then resolved from scratch, without
// `followLinked`, so every other refusal still applies to it and a chain of pointers cannot loop. The path is git's own, not realpath'd here; `findRoot`'s
// root comes from `process.cwd()`, which is already the physical path, so the two agree on the key `decide` wrote the lock under.
function resolveProject(cwd, { followLinked = false } = {}) {
  const root = findRoot(cwd);
  if (root === null) return { idle: 'not a git repository' };
  const r = git(root, ['rev-parse', '--git-dir', '--git-common-dir']);
  if (!r.ok) return { idle: 'not a git repository' };
  const [gitDir, commonDir] = r.stdout.trim().split('\n');
  if (path.resolve(root, gitDir) !== path.resolve(root, commonDir)) {
    const common = path.resolve(root, commonDir);
    if (!followLinked || path.basename(common) !== '.git') return { idle: 'not a main checkout' };
    return resolveProject(path.dirname(common));
  }
  const backlog = path.join(root, 'backlog');
  if (!fs.existsSync(backlog) || !fs.statSync(backlog).isDirectory()) return { idle: 'no backlog store' };
  const source = projectSource(root);
  if (source === 'unsupported') return { idle: 'unsupported backlog source' };
  return { root, source };
}

// `--base`, else the branch `origin/HEAD` points at, else `main`. The branch NAME, not `origin/<name>`: execute's worktree is cut from the local base, and
// that is what a candidate must be committed on.
function defaultBase(root) {
  const r = git(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  const prefix = 'refs/remotes/origin/';
  const ref = r.stdout.trim();
  if (r.ok && ref.startsWith(prefix) && ref.length > prefix.length) return ref.slice(prefix.length);
  return DEFAULT_BASE;
}

function commitOf(root, ref) {
  const r = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.ok ? r.stdout.trim() : null;
}

function branchExists(root, name) {
  return git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]).ok;
}

// The blob at `<ref>:<rel>`, or `null` when the ref or the path is absent there.
function blobAt(root, ref, rel) {
  const r = git(root, ['show', `${ref}:${rel}`]);
  return r.ok ? r.stdout : null;
}

// Every open item of `sections` as committed at `ref`: `{ id, section, rel }`. Used only to FIND a files item's blob at a recorded base when hashing a
// failure — `record` and a recovery have an id and a base, and the item may have moved on disk since. Never a candidate listing: `decide` lists off the
// working tree (`filesExecuteCandidate`), so an item rejected or archived on disk is not executed just because the move is not committed yet.
function itemsAtRef(root, ref, sections) {
  const dirs = sections.map((s) => `backlog/${s}/open`);
  const r = git(root, ['ls-tree', '-r', '-z', '--name-only', ref, '--', ...dirs]);
  if (!r.ok) return [];
  const out = [];
  for (const rel of r.stdout.split('\0')) {
    const parts = rel.split('/');
    if (parts.length !== 4) continue;
    const section = parts[1];
    const id = itemIdOf(section, parts[3]);
    if (id !== null) out.push({ id, section, rel });
  }
  return out;
}

// Twin: the `^<prefix>-<n>-` filename convention of `listOpenItems` in orchestrate.mjs and `openEntries` in backlog.mjs.
function itemIdOf(section, name) {
  const prefix = SECTION_PREFIX[section];
  if (prefix === undefined) return null;
  const m = new RegExp(`^(${prefix}-\\d+)-.*\\.md$`).exec(name);
  return m === null ? null : m[1];
}

// Every item in `<tree>/backlog/<section>/<state>/` for each section, off the working tree: `{ id, section, file }`.
function itemsOnDisk(tree, sections, state = 'open') {
  const out = [];
  for (const section of sections) {
    const dir = path.join(tree, 'backlog', section, state);
    let names;
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const id = itemIdOf(section, name);
      if (id !== null) out.push({ id, section, file: path.join(dir, name) });
    }
  }
  return out;
}

// One files item in the working tree by id: its open copy, else its done copy, else `null`.
function fileOnDisk(root, id) {
  const section = PREFIX_SECTION[id.split('-')[0]];
  if (section === undefined) return null;
  for (const state of ['open', 'done']) {
    const hit = itemsOnDisk(root, [section], state).find((it) => it.id === id);
    if (hit) return hit.file;
  }
  return null;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}


// --- the API -------------------------------------------------------------

// One GET. `{ ok, status, text }`, with every transport failure — refused, timed out, malformed base — as `ok: false, status: 0`: for a tick they all mean the
// same thing, that there is no answer to act on.
async function apiGet(route, timeoutMs = API_TIMEOUT_MS) {
  try {
    const res = await fetch(`${apiBase()}${route}`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch {
    return { ok: false, status: 0, text: '' };
  }
}

// One POST, `apiGet`'s shape and contract: a JSON body, no Origin header (the server's `SameOriginPostGuard` lets a request without one through — a CLI is
// not a browser), and every transport failure as `ok: false, status: 0`. The only caller is the shared tick outcome (#835), so the only route is
// `/api/items/comment`; a second caller is a second kind of write this file makes, and its header comment has to say so.
async function apiPost(route, body, timeoutMs = API_TIMEOUT_MS) {
  try {
    const res = await fetch(`${apiBase()}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch {
    return { ok: false, status: 0, text: '' };
  }
}

// Publish one tick outcome on a tracker issue (#835). Answers the `apiPost` result; the caller decides what a failure means — `publishFailure` warns, because
// the local record already stands, while `forget` fails, because a person who asked for a retry everywhere did not get one.
function publishTickOutcome({ root }, id, record) {
  return apiPost('/api/items/comment', { project: root, id, body: renderTickOutcome({ v: 1, ...record, host: hostIdentity(), at: new Date().toISOString() }) });
}

// #835: a tracker failure is published on the issue, so every other machine's `decide` skips it too. Only a `failed` WITH a hash — the record that skips
// something; a hashless one (the body could not be read) skips nothing here either. A publish that does not land costs the other machines one re-run, not
// this record, so it is one warning and the caller's answer and exit code stand. Its two callers are `cmdRecord` and `recover`.
async function publishFailure(ctx, id, { kind, hash, reason }) {
  if (!ctx.tracker || hash === undefined) return;
  const posted = await publishTickOutcome(ctx, id, { outcome: 'failed', kind, hash, reason });
  if (!posted.ok) process.stderr.write(`tick.mjs: could not publish the failure of ${id} to the tracker (${posted.status}); other machines may run it again\n`);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function apiJson(route, timeoutMs) {
  const r = await apiGet(route, timeoutMs);
  if (!r.ok) return null;
  return parseJson(r.text);
}

// Twin: the tracker URN `gh:<owner/repo>#<n>` the server's GithubSource gives a tracker item's `path`, and that `orchestrate.mjs`'s `writeSnapshot` builds the
// same way. Used where only an id is in hand (`record`, a recovery); `decide` has the item and reads its `path`.
const trackerUrn = (repo, id) => `gh:${repo}#${executeId(id)}`;

async function issueBody(urn) {
  const r = await apiGet(`/api/items/body?path=${encodeURIComponent(urn)}`);
  return r.ok ? r.text : null;
}

// The marker's repo. `projectSource` has already validated it, so this read cannot fail on shape.
function markerRepo(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'backlog', 'source.json'), 'utf8')).repo;
}

// --- open execute PRs ----------------------------------------------------

// Every open PR whose head starts with `execute/` — hand-run `--finish pr` PRs included, because the cap is about the review pile, not who made it. `null` for
// every way the count cannot be trusted: no `gh`, a non-zero exit, a `gh` killed at `GH_TIMEOUT_MS` (`timedOut`), output that is not a JSON
// list, or a list that reached the limit and may have been cut. The repo squash-merges, so a branch's merged state cannot be read from git alone, and no
// count is safer than a wrong one: execute is capped. `GH_PROMPT_DISABLED` makes a `gh` that wants input fail at once instead of waiting on a terminal no
// one is at.
function openExecutePrs(root) {
  const args = ['pr', 'list', '--state', 'open', '--limit', String(GH_PR_LIMIT), '--json', 'headRefName'];
  const options = { cwd: root, encoding: 'utf8', timeout: ghTimeoutMs(), env: { ...process.env, GH_PROMPT_DISABLED: '1' } };
  const r = runBounded('gh', args, options, { timeoutAsResult: true });
  if (r.timedOut || r.error || r.status !== 0) return null;
  let list;
  try {
    list = JSON.parse(r.stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(list) || list.length >= GH_PR_LIMIT) return null;
  return list.filter((pr) => pr && typeof pr.headRefName === 'string' && pr.headRefName.startsWith('execute/')).length;
}

// --- hashing -------------------------------------------------------------

// The text a hash is taken over, read at the moment it is called — never carried over from `decide` (controller ruling (a)): a tracker groom rewrites the issue
// body, and a later `decide` hashes the body as it is THEN, so `record` has to hash it after the session returned for the two to compare like with like.
//
//   files execute → the item's blob at `base` (absent → the empty string);
//   files groom   → the working-tree file (absent → the empty string);
//   tracker       → the issue body from `GET /api/items/body`; `undefined` when it cannot be read, so the record carries no hash and skips nothing — a
//                   failure the tool cannot fingerprint must not keep an item off the queue forever.
async function hashFor({ root, tracker, repo }, kind, id, base) {
  if (tracker) {
    const body = await issueBody(trackerUrn(repo, id));
    if (body === null) {
      process.stderr.write(`tick.mjs: could not read the body of ${id}; recorded without a hash\n`);
      return undefined;
    }
    return contentHash(body, { tracker: true });
  }
  if (kind === 'execute') {
    const section = PREFIX_SECTION[id.split('-')[0]];
    const hit = section === undefined ? undefined : itemsAtRef(root, base, [section]).find((it) => it.id === id);
    return contentHash(hit === undefined ? '' : (blobAt(root, base, hit.rel) ?? ''));
  }
  const file = fileOnDisk(root, id);
  return contentHash(file === null ? '' : (readText(file) ?? ''));
}

// --- decide --------------------------------------------------------------

function intFlag(name, value, min) {
  if (value === undefined || !/^\d+$/.test(value)) throw new UsageError(`${name} needs a non-negative integer, got ${shown(value)}`);
  const n = Number(value);
  if (n < min) throw new UsageError(`${name} must be at least ${min}`);
  return n;
}

// An unflagged cap is `null`, not a default: the default is `tick.json`'s, and that file is read only at step 3b, once the lock is settled (`cmdDecide`).
function parseDecide(argv) {
  const opts = { maxPrs: null, maxPlans: null, maxUsage: null, maxPoints: null, base: null, lockTtl: DEFAULT_LOCK_TTL_MIN, dryRun: false, peek: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--peek') opts.peek = true;
    else if (a === '--max-prs') opts.maxPrs = intFlag(a, argv[++i], 0);
    else if (a === '--max-plans') opts.maxPlans = intFlag(a, argv[++i], 0);
    else if (a === '--max-usage') {
      // Range-checked here, at parse time, so `--peek --max-usage 0` is a usage error (exit 1) and never an `idle` (exit 10): a gate that misread its own flag
      // must fail loudly rather than quietly skip the tick.
      const v = argv[++i];
      if (v === undefined || !/^\d+$/.test(v) || Number(v) < USAGE_MIN || Number(v) > USAGE_MAX) {
        throw new UsageError(`--max-usage needs an integer ${USAGE_MIN}-${USAGE_MAX}, got ${shown(v)}`);
      }
      opts.maxUsage = Number(v);
    } else if (a === '--max-points') {
      // Strict where the file's reader rounds down (`readPointsCap`): whoever typed the flag is there to be told, and a gate must fail loudly here too.
      const v = argv[++i];
      opts.maxPoints = pointsOf(v);
      if (opts.maxPoints === null) throw new UsageError(`--max-points needs one of ${POINTS.join(', ')}, got ${shown(v)}`);
    } else if (a === '--lock-ttl') opts.lockTtl = intFlag(a, argv[++i], 1);
    else if (a === '--base') {
      const v = argv[++i];
      if (v === undefined || !REF_SHAPE.test(v)) throw new UsageError(`--base needs a ref, got ${shown(v)}`);
      opts.base = v;
    } else throw new UsageError(`decide: unknown argument ${JSON.stringify(a)}`);
  }
  // A peek IS a dry run that also records its caps, so the two flags together say nothing a person could have meant; refuse rather than pick one.
  if (opts.peek && opts.dryRun) throw new UsageError('decide: --peek and --dry-run are mutually exclusive (a peek is already a dry run that records its caps)');
  // Every reader below that tests `dryRun` to mean "write nothing" is right for a peek; only step 7's `recordCaps` tells them apart, through `peek`.
  if (opts.peek) opts.dryRun = true;
  return opts;
}

// The halted verdict's reason. The skill prints it as its final message and a person follows it to the board, so the em dash and the `Runs › Ticks` path are
// exact — the tests pin the whole sentence.
function haltedReason(streak, haltAfter) {
  return `halted: ${streak} failures in a row (halt after ${haltAfter}) — reset on the board, Runs › Ticks`;
}

async function cmdDecide(argv) {
  const opts = parseDecide(argv);
  const caps = { openPrs: null, maxPrs: opts.maxPrs, planReview: null, maxPlans: opts.maxPlans };
  // `root` rides every verdict — the main checkout this tick resolved, `null` before there is one — because the skill runs `record` and its `show` read-back
  // as `cd '<root>' && …`: an execute's `--finish pr` leaves the session's cwd inside `.worktrees/execute-<id>`, and a path printed here is the one place that
  // cwd can be undone from without the session reasoning about git.
  let root = null;
  const say = (verdict, reason, extra = {}) => {
    process.stdout.write(`${JSON.stringify({ verdict, reason, ...extra, root, caps, dryRun: opts.dryRun, ...(opts.peek ? { peek: true } : {}) })}\n`);
    // 10 is the peek's "do not spawn": a shell can `tick.mjs decide --peek` as a `when:` test without parsing the line.
    return opts.peek && (verdict === 'idle' || verdict === 'busy') ? 10 : 0;
  };

  // 1. Not a project.
  const proj = resolveProject(process.cwd());
  if (proj.idle) return say('idle', proj.idle);
  root = proj.root;
  const tracker = proj.source === 'github';
  const ctx = { root, tracker, repo: tracker ? markerRepo(root) : null };

  // 2. Stack check, tracker only — before the lock and before anything else, because every read and every unit the tick would start needs the API.
  // The answer's `bootedAt` is kept for `act`, which writes it into the lock: `record … failed` compares it with a fresh answer to prove the API restarted
  // under the tick (`environmentOf`). A body that is not JSON, or has no string `bootedAt` (an older server), simply leaves it unset.
  if (tracker) {
    const health = await apiGet('/api/health', HEALTH_TIMEOUT_MS);
    if (!health.ok) return say('idle', 'stack down');
    const stamp = parseJson(health.text)?.bootedAt;
    if (typeof stamp === 'string') ctx.bootedAt = stamp;
  }

  // 3. The lock.
  const dir = projectDir(tickHome(), root);
  const now = Date.now();
  const snap = lockSnapshot(dir, now, opts.lockTtl * 60_000);
  if (snap.state === 'held') return say('busy', 'another tick');
  if (snap.state === 'stale') {
    const r = await recover(ctx, dir, snap, opts.dryRun);
    return say(r.verdict, r.reason, r.extra);
  }

  // 3b. The breaker. After the lock step, so a held lock is still `busy` and a killed tick is still recovered (recovery is cleanup, and it releases the lock),
  // and before any read of the world, so a halted project costs one tool call and no API traffic. `readState` moves up with it: a `state.json` that cannot
  // be read throws here exactly as it did below, so a broken file can never un-halt a project — nothing runs either way. Nothing stores "halted": it is
  // derived from `recent` and the settings on every call, which is why raising N or a Reset takes effect at the next tick with no record written.
  const settings = readTickSettings();
  if (!settings.ok) return say('idle', `${settings.file} unreadable — fix or remove it by hand`);
  // The caps resolve here, the first moment the settings are known: a job's flag, else the machine's setting (whose own fallback is 2 / 3). Every verdict
  // printed before this line carries the flag or `null` for a cap it never needed — none of them counts anything, and `last-decide.json` is written only after
  // counting, so the board always shows the cap the tick actually applied.
  caps.maxPrs = opts.maxPrs ?? settings.maxPrs;
  caps.maxPlans = opts.maxPlans ?? settings.maxPlans;
  // Not a member of `caps`: the board reads that object by shape, and the verdict's reason already says what the limit held back.
  const maxPoints = opts.maxPoints ?? settings.maxPoints;
  const state = readState(dir);
  const { streak } = streakOf(state.recent, settings.resetAt[root]);
  if (streak >= settings.haltAfter) return say('idle', haltedReason(streak, settings.haltAfter));

  // 3c. The usage hold. After the breaker, so a halted project keeps saying the thing only a person can clear; before any read of the world, so a held tick
  // costs one call and no API traffic, like a halted one. `idle`, never `busy`: nothing in this project is running, and `idle` writes no lock and records
  // nothing, so the hold never counts against the breaker.
  const account = ownAccountUuid();
  const hold = readUsageHoldTwin(now, account);
  if (hold) return say('idle', `held: Claude usage limit until ${hold.until}`);

  // 3d. The usage cap. After 3c, so a real limit already hit says so (its `until` is exact, this gate's is a percentage), and after the breaker for the reason
  // 3c gives; before any read of the world, so a capped tick costs one request. `idle` for 3c's reason: nothing runs, no lock is written and `recent` is
  // untouched, so being over the cap never counts toward the breaker. It runs only when a cap is in force (flag, else the setting), so an uncapped machine
  // makes no extra request. It FAILS OPEN: the route is the sole judge of freshness and answers `usage: null` for anything it will not vouch for, and a stack
  // that is down, a timeout, a non-200 or a body of the wrong shape are all "no reading" too — a gate that blocked on a missing reading would stop the
  // machine's ticks whenever the board is off, which is the usual state of a files project. Gating on a stale percentage is the failure being avoided, not
  // caused. It asks about the account this tick runs on, because the board's sessions may be on another; without one it asks for the dashboard's default.
  const usageCap = opts.maxUsage ?? settings.maxUsage;
  if (usageCap !== null) {
    const fiveHour = (await apiJson(`/api/dashboards/usage${account === null ? '' : `?account=${account}`}`, USAGE_TIMEOUT_MS))?.usage?.fiveHour;
    if (fiveHour && typeof fiveHour.pct === 'number' && Number.isFinite(fiveHour.pct) && fiveHour.pct >= usageCap) {
      const until = typeof fiveHour.resetsAt === 'string' ? ` until ${fiveHour.resetsAt}` : '';
      return say('idle', `held: five-hour usage ${Math.floor(fiveHour.pct)}% ≥ ${usageCap}%${until}`);
    }
  }

  // The tracker's three reads, taken once: the runs (busy), the items (busy, execute, groom) and the poller's row for this project (#332). Any of them
  // failing after a healthy `/api/health` is the stack going away mid-tick, and reads the same as it being down. A files project asks for the runs only to
  // see a board-started run, and only if the API answers — with the stack down there is no board to have started one.
  const runs = await apiJson('/api/orchestrator/runs', tracker ? API_TIMEOUT_MS : HEALTH_TIMEOUT_MS);
  let mine = [];
  if (tracker) {
    const index = await apiJson('/api/items');
    const trackers = await apiJson('/api/trackers');
    if (runs === null || index === null || !Array.isArray(index.items) || trackers === null || !Array.isArray(trackers.projects)) {
      return say('idle', 'stack down');
    }
    // `projectPath`, never the display name: two checkouts of one repo share a name but never a path.
    mine = index.items.filter((it) => it && it.projectPath === root);
    // The server's tracker cache is in memory and per repo, so every restart empties it until that repo's first sync lands — and in that window
    // `/api/items` lists no rows for this project, with no error. Read as it stands that is "nothing to do", and on 2026-10-22 an ixray tick spent itself
    // on exactly that false idle (#332). So ask the poller whether it has read this repo before believing the index, matched on `path` for the reason
    // above. `trackerPolledAt` in orchestrate.mjs is the precedent (bug-41) and not a twin: the orchestrator times a re-read off the stamp, while a tick
    // needs none — the next scheduled tick IS the retry. All three are `idle`, so nothing is locked and nothing is recorded, exactly like `stack down`.
    // Access before `polledAt`: a first sync that failed leaves both set, and "rate-limited" says more than "not polled yet".
    const row = trackers.projects.find((p) => p && p.path === root);
    if (!row) return say('idle', `tracker not polled yet: ${ctx.repo}`);
    if (row.access !== 'ok') return say('idle', `tracker ${row.access}: ${row.detail ?? ctx.repo}`);
    if (typeof row.polledAt !== 'string') return say('idle', `tracker not polled yet: ${ctx.repo}`);
    // Polled, and still not one row of any status. A repo with genuinely no issues lands here too, which costs nothing — the verdict is `idle` either way,
    // only the reason differs — while a cache that was stamped and never filled (the unexplained half of #332) stops passing for an empty backlog. One done
    // or out-of-scope row is enough to prove the read filled it.
    if (mine.length === 0) return say('idle', `tracker cache holds no items for ${ctx.repo} (polled ${row.polledAt})`);
  }

  // 4. Busy.
  const busy = busyReason(ctx, runs, mine, now);
  if (busy !== null) return say('busy', busy);

  const base = opts.base ?? defaultBase(root);

  // The plan-review count, always taken so `caps` reports it whichever way the tick goes.
  caps.planReview = tracker
    ? mine.filter((it) => it.status === 'open' && it.planReview === true).length
    : itemsOnDisk(root, ALL_SECTIONS).filter((it) => awaitsReview(readText(it.file) ?? '')).length;

  // 5. Execute, ahead of any groom because a ready item is worth more than another plan, when the review pile has room — and only from a base that is a local
  // branch (#886), because that is what execute's worktree is cut from. Asked here and not left to the candidates: against a missing base every files item
  // reads as uncommitted, which came out as "no ready bug or task", and a tracker item's execute was handed out only to stop on it and be recorded, and
  // published, as the item's own failure. Said before the PR caps, which clear by themselves: this one waits for a person. A groom needs no base, so step 6
  // still runs. With a largest item set (`maxPoints`) and nothing that fits it, the reason counts what the limit held back: "no ready bug or task" would send a
  // person looking for work that is there.
  caps.openPrs = openExecutePrs(root);
  const baseIsLocal = branchExists(root, base);
  let executeWhy;
  let pick = null;
  if (!baseIsLocal) executeWhy = `base ${base} is not a local branch — pass --base, or run git remote set-head origin -a`;
  else if (caps.openPrs === null) executeWhy = 'cannot count open PRs';
  else if (caps.openPrs >= caps.maxPrs) executeWhy = `${caps.openPrs} open execute PRs (cap ${caps.maxPrs})`;
  else {
    const found = tracker ? await trackerExecuteCandidate(ctx, mine, state, maxPoints) : filesExecuteCandidate(ctx, base, state, maxPoints);
    pick = found.item;
    if (pick === null) executeWhy = nothingReady(maxPoints, found);
  }
  if (pick !== null) {
    // The low-risk auto-merge flag rides only an execute, and only when the lock TTL can outlast the wait it starts: an armed execute holds this lock for up to
    // 45 minutes after opening its PR, so a job that passed a shorter `--lock-ttl` would see the lock recovered under a live session. The field tells the
    // skill (and the board's log) which of the three it got — `true`, `false` (setting off) or the veto sentence — and exists on no other verdict.
    let lowRisk = false;
    if (settings.lowRiskAutoMerge) {
      lowRisk = opts.lockTtl >= LOW_RISK_MIN_LOCK_TTL_MIN ? true : `off: lock TTL ${opts.lockTtl} min < ${LOW_RISK_MIN_LOCK_TTL_MIN}`;
    }
    const args = `${pick.id} --finish pr${opts.base === null ? '' : ` --base ${opts.base}`}${lowRisk === true ? ' --low-risk-auto-merge' : ''} ${MARKER}`;
    return act(dir, ctx, base, now, opts, caps, say, {
      kind: 'execute',
      id: pick.id,
      reason: `execute ${pick.id}`,
      skill: 'backlog-execute',
      args,
      extra: { lowRiskAutoMerge: lowRisk }
    });
  }

  // 6. Groom, when the plan-review pile has room.
  //
  // A groom of an item a repo writer filed (`filedByUs: true`, which only the server's `mapIssue` writes) skips the `plan-review` mark: the person who would
  // approve the plan is the person who filed it, and approving every own plan by hand had become a rubber stamp. But an UNMARKED plan never counts toward
  // `maxPlans` — that count reads the mark — so the pile cap alone would let a tick whose execute is capped groom one own item per tick with no bound,
  // stacking plans nobody executes. Hence the throttle: own items are groomed only while execute is NOT capped, i.e. step 5 counted the open PRs, found room
  // and simply had nothing ready (`ownAllowed`). A failed or untrustworthy count (`openPrs === null`) throttles too: it is the same "cannot prove room" that
  // stops execute; so does a base that is no local branch, since nothing can execute until a person fixes it. What it does NOT guarantee: one unexecuted own
  // plan at most. A tick that grooms one is followed by a tick that may execute it — or may not (the plan fails its own gates, execute is skipped by a failure
  // record), and then the next uncapped tick grooms another. It bounds the pile by the execute cap's own cadence, not by a count. And `maxPlans` still blocks
  // own grooms too, checked first and unchanged: a full pile of OUTSIDERS' plans says a person is behind on review, and adding even unmarked plans then only
  // adds to what they will find (spec, autopilot decision 4). The largest item (`maxPoints`) is deliberately NOT a throttle here: a plan over it waits for a
  // machine with a higher limit, not for this one, so own plans above it may collect without a bound, which is the behaviour the user chose with the limit.
  const ownAllowed = baseIsLocal && caps.openPrs !== null && caps.openPrs < caps.maxPrs;
  let groomWhy;
  let groom = null;
  if (caps.planReview >= caps.maxPlans) groomWhy = `${caps.planReview} plans awaiting review (cap ${caps.maxPlans})`;
  else {
    let throttled = false;
    if (tracker) ({ item: groom, throttled } = await trackerGroomCandidate(ctx, mine, state, ownAllowed));
    else groom = filesGroomCandidate(ctx, state);
    if (groom === null) groomWhy = throttled ? 'own-item grooms wait while execute is capped' : 'no ungroomed bug or refactor';
  }
  if (groom !== null) {
    // Strictly `=== true`, and only on a tracker project: an absent key (an older server, a fixture, a missed mapping), a string `'true'` and every files item
    // read as "not ours" and keep the mark — the failure mode of this flag is one extra review, never one missing. For a refactor `groom` is the refactor's own
    // row, so the REFACTOR's author decides, read before the promote creates the task. The token rides `args` (the skill omits `--plan-review` only on
    // seeing it) and `planReview` rides the verdict for the board's log; neither reaches the lock, which stores `{ kind, id }` alone.
    const planReview = !(tracker && groom.filedByUs === true);
    const own = planReview ? '' : ' --own-item';
    const args = groom.section === 'bugs' ? `${groom.id}, plan the fix${own} ${MARKER}` : `${groom.id}, promote it to a task${own} ${MARKER}`;
    const reason = `groom ${groom.id} (execute: ${executeWhy})`;
    return act(dir, ctx, base, now, opts, caps, say, { kind: 'groom', id: groom.id, reason, skill: 'backlog-groom', args, extra: { planReview } });
  }

  // 7. Nothing.
  if (!opts.dryRun || opts.peek) recordCaps(dir, 'idle', caps, now);
  return say('idle', `nothing to do: ${executeWhy}; ${groomWhy}`);
}

// The caps this decide counted, for the board (`last-decide.json`, tick-state.mjs). Written only where `caps.planReview` was counted and a verdict that
// is not a dry run is about to print — a taken unit or the final `idle` — so the board's "as of" is the last tick that actually looked at the pile. A display
// record must never cost a tick its verdict: a failed write is one stderr line, and the JSON line and the exit code are the ones it would have had anyway.
function recordCaps(dir, verdict, caps, now) {
  try {
    writeLastDecide(dir, { at: new Date(now).toISOString(), verdict, caps: { ...caps } });
  } catch (e) {
    process.stderr.write(`tick: could not record caps: ${e.message}\n`);
  }
}

// 8. Take the lock and hand out the unit. The lock covers the gap between choosing an item and the skill writing its marker or claim. A dry run takes nothing.
// `false` from `writeLock` is a second tick that got there between this one's read and its write: it holds the lock now, and this tick stands down.
function act(dir, ctx, base, now, opts, caps, say, unit) {
  if (!opts.dryRun) {
    // The base COMMIT, not its name (tick-state.mjs's `Lock`): `record` and a recovery hash the blob at the commit `decide` read, so an item committed between
    // the two cannot make a failure look like one on the new text. The name alone is left only for a groom whose base is no local branch, which hashes no blob.
    const lock = { host: os.hostname(), verdict: { kind: unit.kind, id: unit.id }, base: commitOf(ctx.root, base) ?? base, at: new Date(now).toISOString() };
    // The API's boot stamp as this tick saw it (tracker projects only, and only when the server sent one) — identity, never ordering: see `environmentOf`.
    if (typeof ctx.bootedAt === 'string') lock.bootedAt = ctx.bootedAt;
    if (!writeLock(dir, lock)) return say('busy', 'another tick');
    recordCaps(dir, unit.kind, caps, now);
  }
  return say(unit.kind, unit.reason, { id: unit.id, skill: unit.skill, args: unit.args, ...unit.extra });
}

// Step 4, each signal with its own reason, first match wins. `null` when nothing is in the pipeline.
function busyReason({ root, tracker, repo }, runs, mine, now) {
  // Twin: `runFilePath` in orchestrate.mjs — `<orchHome>/<project-key>/run.json`. A file that cannot be read is a run until proven otherwise: a tick that
  // read it as absent could start work under a live run, and the run file is written atomically, so unreadable means something is wrong there to look at.
  const runFile = path.join(projectDir(orchHome(), root), 'run.json');
  if (fs.existsSync(runFile)) {
    let run;
    try {
      run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
    } catch {
      return 'orchestrator run file unreadable';
    }
    if (run && (run.status === 'running' || run.status === 'paused')) return `orchestrator run ${run.status}`;
  }
  if (runs !== null && Array.isArray(runs.starting) && runs.starting.some((s) => s && s.project === root)) return 'orchestrator run starting';
  if (tracker && runs !== null && Array.isArray(runs.remote)) {
    if (runs.remote.some((r) => r && r.repo === repo && remoteRunHolds(r, now))) return 'remote run';
  }
  if (!tracker) return startedMarker(root);
  for (const it of mine) {
    const beat = it.holder && typeof it.holder.heartbeat === 'string' ? Date.parse(it.holder.heartbeat) : Number.NaN;
    if (!Number.isNaN(beat) && now - beat < CLAIM_STALE_MS) return `live claim on ${it.id}`;
  }
  // A grooming session holds one claim at a time, and none while it moves from one item to the next. What says that it is not over is the list of items it
  // will still come to: the server's `queuedGroom`, derived from that session's newest claim and gone 15 minutes after its last heartbeat. `dispatched` is not
  // looked at. It tells the board that its own group list answers for the item, and no such list reaches this tool.
  const queued = mine.find((it) => it.status === 'open' && it.queuedGroom);
  if (queued) return `groom queue on ${queued.id}`;
  return null;
}

// Whether another machine's run keeps this project busy. The server's `fresh` answers for a `running` run only: a finished one is never fresh, and `paused` is
// a finish status there (`statusOf` in server/src/orchestrator/remote-runs.util.ts, #878). A paused run is still in the pipeline and its queued items hold no
// claim, so it is judged by the age of its last stamp instead. That is bounded, unlike a local paused run's hold, because nothing on this machine can end a
// remote run: one abandoned while paused must not stop the ticks here for good. The window is the claim's, fifteen minutes, the same as the server's
// `RUN_STALE_MS`. An `updatedAt` that is missing or not a date is NaN, which holds nothing.
function remoteRunHolds(run, now) {
  if (run.status === 'running') return run.fresh === true;
  return run.status === 'paused' && now - Date.parse(run.updatedAt) < CLAIM_STALE_MS;
}

// Any open item with a non-empty `started:`, in the main checkout or in a linked worktree — an in-place groom or execute in a linked worktree writes its marker
// there. Three kinds of tree are skipped: the orchestrator's `<root>/.worktrees/<id>` (its run file speaks for it), execute's `<root>/.worktrees/execute-<id>`
// and a pr-mode groom's `<root>/.worktrees/groom-<id>` (the candidate exclusions and the lock speak for them, and a killed execute or pr-mode groom there
// would otherwise block the project for good — its marker lives in the tree it made, never in the main checkout).
function startedMarker(root) {
  const inTree = (tree) => itemsOnDisk(tree, ALL_SECTIONS).find((it) => readFrontmatter(readText(it.file) ?? '').fields.started);
  const main = inTree(root);
  if (main) return `started marker on ${main.id}`;
  const r = git(root, ['worktree', 'list', '--porcelain']);
  if (!r.ok) return null;
  const trees = r.stdout
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
  // The first entry is the main checkout, scanned above. Its path is compared under both spellings of the root: git may print the path it was given or the
  // one it resolved, and on macOS those differ by `/private`.
  const roots = [root];
  try {
    roots.push(fs.realpathSync(root));
  } catch {
    // the root exists — it was just found — so this is belt and braces
  }
  for (const tree of trees.slice(1)) {
    if (roots.some((r0) => isSkippedTree(r0, tree))) continue;
    const hit = inTree(tree);
    if (hit) return `started marker on ${hit.id} in ${tree}`;
  }
  return null;
}

function isSkippedTree(root, tree) {
  const rel = path.relative(root, tree).split(path.sep);
  if (rel.length !== 2 || rel[0] !== '.worktrees') return false;
  const name = rel[1].replace(/^(?:execute|groom)-/, '');
  return FILE_ITEM_ID.test(name);
}

// Two twins ask the same question of a files item before running it a second time: `executeHeld` in `orchestrate.mjs` and `executeHeldBlock` in
// `server/src/agents/execute-held.util.ts` (#427), with `localHold` in `server/src/items/held.util.ts` reading the same names for the Lift review
// confirmation. This one covers a tracker id too, hence the `#`-stripping inside `executeBranchName`/`executeTreeName`
// (`tick-lib.mjs`), and they do not. The names are pinned against both by `test/guards/execute-held-twin.test.ts`; a change to them is a change to all three.
const executeTaken = (root, id) => branchExists(root, executeBranchName(id)) || fs.existsSync(path.join(root, executeTreeName(id)));

// A pr-mode groom's own branch and tree (`groom/<id>`, `.worktrees/groom-<id>`): the plan lives on that branch, not on disk in the main checkout, so without
// this the item would look ungroomed on the next tick and be groomed again while its PR is still open. Same shape and same `#`-stripping as `executeTaken`.
const groomTaken = (root, id) => branchExists(root, `groom/${executeId(id)}`) || fs.existsSync(path.join(root, '.worktrees', `groom-${executeId(id)}`));

// Whether a files item counts against the plan-review cap: its mark says so, or its frontmatter could not be read whole and so nothing proves it does not.
function awaitsReview(text) {
  const { fields, complete } = readFrontmatter(text);
  return !complete || isMarked(fields['plan-review']);
}

// How an item stands against the largest item a tick may execute: `null` when it may run (or there is no limit), else which of the two reasons holds it. An
// item nobody scored is held too, since the limit is there to keep big work off this machine and an unknown size is no proof of a small one.
function heldByPoints(points, maxPoints) {
  if (maxPoints === null) return null;
  if (points === null) return 'unscored';
  return points > maxPoints ? 'above' : null;
}

// Why step 5 found nothing. A part that counts zero is left out, and with nothing held back the sentence is the one a tick without a limit prints.
function nothingReady(maxPoints, { above, unscored }) {
  if (above + unscored === 0) return 'no ready bug or task';
  const parts = [above > 0 ? `${above} over the limit` : null, unscored > 0 ? `${unscored} not scored` : null].filter((part) => part !== null);
  return `no ready bug or task scored ${maxPoints} or below (${above + unscored} held back: ${parts.join(', ')})`;
}

// Both execute candidates answer `{ item, above, unscored }`: the pick, or `null` with how many otherwise ready items the largest-item limit held back. The
// counts mean something only when `item` is null, since a pick ends the walk. The limit is asked after every check that says an item is not this tick's to
// run, so an item waiting for review or already in a PR is not blamed on it, and before the failure record, which on a tracker costs a body read.

// Files: LISTED off the working tree's `open/`, READ at `<base>` — the shape of orchestrate.mjs's `listOpenItems` plus its `<base>` read. Both halves are a
// veto. The listing is the working tree's because a groom's rejection or archive is uncommitted by design: an item moved out of `open/` on disk is decided
// against, and listing at `<base>` would execute it anyway. The bytes are `<base>`'s because they are what execute's worktree will hold — `groomed`,
// `runner-fix`, `plan-review`, `points` and the hash all come off that blob, so a `plan-review:` line deleted only on disk is not an approval yet, and an item with no
// blob at `<base>` (never committed there) is not a candidate. Neither is one whose frontmatter is not complete (#910): a byte-order mark or a stray blank line
// before the opening `---` hides every mark under it, and "no `plan-review` seen" is not "not marked". There is no files `in-review` marker; that guard is a
// tracker label.
function filesExecuteCandidate({ root }, base, state, maxPoints) {
  const items = [];
  for (const it of itemsOnDisk(root, ['bugs', 'tasks'])) {
    const rel = path.relative(root, it.file).split(path.sep).join('/');
    const text = blobAt(root, base, rel);
    if (text === null) continue;
    const { fields, body, complete } = readFrontmatter(text);
    if (!complete) continue;
    const groomed = deriveGroomed(it.section, body);
    const points = pointsOf(fields.points);
    items.push({ ...it, text, groomed, points, runnerFix: isMarked(fields['runner-fix']), planReview: isMarked(fields['plan-review']) });
  }
  const held = { above: 0, unscored: 0 };
  for (const it of orderExecute(items)) {
    if (it.groomed !== true || it.planReview) continue;
    if (executeTaken(root, it.id)) continue;
    const why = heldByPoints(it.points, maxPoints);
    if (why !== null) {
      held[why]++;
      continue;
    }
    if (isSkipped(state.items[it.id], contentHash(it.text), 'execute')) continue;
    return { item: it, ...held };
  }
  return { item: null, ...held };
}

// Tracker: the API's own rows for this project. The body is fetched only for an issue that passed every other check, and one whose body cannot be read is
// passed over this tick — its failure record cannot be checked against it. Five API marks take an issue out besides an ungroomed body: `planReview` (a plan
// nobody has approved), `inReview` (a PR already open), `unvetted` (#341 — filed from outside the repo and not yet pinned by a trusted groom, so its plan is
// a stranger's text; the server's `UNVETTED_REASON` gate says the same), and `hold` (a run stopped it for a person, who has not cleared it — skipped before the
// points counts, so it is never reported as held back by a limit), and `commentsUnread` beside it (the server has not read the comments a hold is derived
// from since it started, so the next tick asks again). An unvetted groomed bug is no groom candidate either (`groomed` is true), so a tick never vets one:
// that is a person's or a trusted session's groom.
async function trackerExecuteCandidate({ root }, mine, state, maxPoints) {
  const items = mine
    .filter((it) => it.status === 'open' && (it.section === 'bugs' || it.section === 'tasks'))
    .map((it) => ({ ...it, runnerFix: it.runnerFix === true }));
  const held = { above: 0, unscored: 0 };
  for (const it of orderExecute(items)) {
    if (it.groomed !== true || it.planReview === true || it.inReview === true || it.unvetted === true) continue;
    if (it.hold !== undefined || it.commentsUnread === true) continue;
    if (executeTaken(root, it.id)) continue;
    // A row with no `points` key (nobody scored it, or an older server) is not scored.
    const why = heldByPoints(pointsOf(it.points), maxPoints);
    if (why !== null) {
      held[why]++;
      continue;
    }
    const body = await issueBody(it.path);
    if (body === null) continue;
    // This machine's record, then the one another machine published on the issue (#835) — the same rule over both, so a failure anywhere skips the item
    // here until its body changes. The shared one is never copied into `state.json`: it is not this machine's history, and the breaker must not count it.
    const hash = contentHash(body, { tracker: true });
    if (isSkipped(state.items[it.id], hash, 'execute') || isSkipped(it.tickOutcome, hash, 'execute')) continue;
    return { item: it, ...held };
  }
  return { item: null, ...held };
}

// Files: the WORKING TREE, where step 5 read `<base>` — a tick's groom is uncommitted by design, so a `<base>` read would still see last night's bug as
// ungroomed and groom it again. An item a pr-mode groom already holds is skipped (`groomTaken`, above), and so is one whose frontmatter is not complete: a
// `started:` nobody can read is not proof that nobody started it, and `backlog.mjs` refuses such a file, so the groom could not write to it anyway.
function filesGroomCandidate({ root }, state) {
  const items = [];
  for (const it of itemsOnDisk(root, ['bugs', 'refactors'])) {
    const text = readText(it.file);
    if (text === null) continue;
    const { fields, body, complete } = readFrontmatter(text);
    if (!complete || fields.started) continue;
    if (groomTaken(root, it.id)) continue;
    if (it.section === 'bugs' && deriveGroomed('bugs', body) !== false) continue;
    items.push({ ...it, text });
  }
  for (const it of orderGroom(items)) {
    if (isSkipped(state.items[it.id], contentHash(it.text), 'groom')) continue;
    return it;
  }
  return null;
}

// `ownAllowed` false (execute capped, step 6 says why) drops every item a repo writer filed BEFORE `groomTaken`, the body read and the failure record, and
// `throttled` reports that at least one was dropped — so the idle reason names the throttle whenever an own item was waiting, even one those later checks
// would have skipped too. It answers `{ item, throttled }`; `item` is `null` when nothing qualified.
//
// `commentsUnread` is the one API mark this pick reads. A hold does not stop a groom, but a session at work on the issue does, and `busyReason` sees that
// session only through the `holder` such a row may be missing. The next tick asks again.
async function trackerGroomCandidate({ root }, mine, state, ownAllowed) {
  let items = mine.filter(
    (it) => it.status === 'open' && it.commentsUnread !== true && ((it.section === 'bugs' && it.groomed === false) || it.section === 'refactors')
  );
  let throttled = false;
  if (!ownAllowed) {
    const others = items.filter((it) => it.filedByUs !== true);
    throttled = others.length < items.length;
    items = others;
  }
  for (const it of orderGroom(items)) {
    if (groomTaken(root, it.id)) continue;
    const body = await issueBody(it.path);
    if (body === null) continue;
    const hash = contentHash(body, { tracker: true });
    if (isSkipped(state.items[it.id], hash, 'groom') || isSkipped(it.tickOutcome, hash, 'groom')) continue; // #835, as in trackerExecuteCandidate
    return { item: it, throttled };
  }
  return { item: null, throttled };
}

// --- recover -------------------------------------------------------------

// A stale lock is a tick the dashboard killed (or a step that ran out of turns). Its verdict is recorded `failed`, `killed at timeout`, and the lock released
// — and nothing else this tick: one unit per tick, and the recovery is this one's.
//
// The lock is CLAIMED, not removed (controller ruling (b) on Task 7): `claimStaleLock` renames it aside atomically and owns it only if the bytes it got are
// the bytes judged stale, so two ticks racing to recover one lock — or one recovering while another has just written a fresh lock — cannot both act. Losing
// that race is `busy: another tick`. A dry run claims nothing.
//
// `stop` asks the skill to run `backlog.mjs stop <id> --abandon`, and is true only where the marker is provably the dead tick's own: a files project, a groom
// verdict, and the item in the main checkout carrying `started:` with `phase: groom`. An execute's marker lives in its own `.worktrees/execute-<id>`, which
// the busy scan skips; a tracker claim goes stale on its own and the next `start` retires it.
//
// Every other marker stays. A `started:` line says when and never who, and a files project has no heartbeat, so any marker blocks the project; the one
// exception has to be proved by this tick's own stale lock. It exists because a groom writes into the main checkout the busy scan reads, and a dead one would
// block the project for good. A marker in a worktree sits in a tree another process may still own.
//
// On a tracker project the failure is also PUBLISHED on the issue (#886), as `record` publishes one: a killed session never reaches `record`, so without this
// every other machine picked the same unchanged item and burned a whole job timeout on it. After the claim is dropped, so a slow API holds no lock, and not
// when `environmentOf` answers something — the API went away under the killed tick, so the item may not be at fault, and one machine's guess must not skip it
// on all of them. The local record is the same either way: a `killed at timeout` counts here whatever killed it.
async function recover(ctx, dir, snap, dryRun) {
  const v = snap.lock && snap.lock.verdict;
  const usable = v && typeof v.id === 'string' && v.id !== '' && (v.kind === 'execute' || v.kind === 'groom');
  if (!usable) {
    if (!dryRun) {
      const claimed = claimStaleLock(dir, snap.raw);
      if (claimed === null) return { verdict: 'busy', reason: 'another tick' };
      dropClaim(claimed);
    }
    return { verdict: 'recover', reason: 'removed an unreadable lock', extra: { stop: false } };
  }
  const { id, kind } = v;
  let stop = false;
  if (!ctx.tracker && kind === 'groom') {
    const file = fileOnDisk(ctx.root, id);
    const fields = file === null ? {} : readFrontmatter(readText(file) ?? '').fields;
    stop = Boolean(fields.started) && fields.phase === 'groom';
  }
  if (!dryRun) {
    const claimed = claimStaleLock(dir, snap.raw);
    if (claimed === null) return { verdict: 'busy', reason: 'another tick' };
    const reason = 'killed at timeout';
    let hash;
    try {
      const base = typeof snap.lock.base === 'string' && snap.lock.base !== '' ? snap.lock.base : defaultBase(ctx.root);
      hash = await hashFor(ctx, kind, id, base);
      recordOutcome(dir, id, { outcome: 'failed', kind, reason, at: new Date().toISOString(), ...(hash === undefined ? {} : { hash }) });
    } catch (e) {
      // Nothing was recorded: put the lock back, so the next tick tries the recovery again rather than losing it.
      restoreClaim(dir, claimed);
      throw e;
    }
    dropClaim(claimed);
    if (ctx.tracker && hash !== undefined && (await environmentOf(snap.lock)) === null) await publishFailure(ctx, id, { kind, hash, reason });
  }
  return { verdict: 'recover', reason: `recovered a killed ${kind} on ${id}`, extra: { id, stop } };
}

// --- record --------------------------------------------------------------

function parseRecord(argv) {
  const [id, outcome, ...rest] = argv;
  if (!id || id.startsWith('--')) throw new UsageError('record needs an item id');
  if (outcome !== 'ok' && outcome !== 'failed') throw new UsageError(`record: the outcome is ok or failed, got ${shown(outcome)}`);
  let kind = null;
  let reason = '';
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--kind') kind = rest[++i];
    else if (a === '--reason') {
      reason = rest[++i];
      if (reason === undefined) throw new UsageError('--reason needs a text');
    } else throw new UsageError(`record: unknown argument ${JSON.stringify(a)}`);
  }
  if (kind !== 'groom' && kind !== 'execute') throw new UsageError('record needs --kind groom|execute');
  return { id, outcome, kind, reason };
}

// The key `decide` reads an item's record under: its API id, `#12`, for a tracker issue. A hand-typed `record 12` or `forget 12` would otherwise write or look
// for `12`, a key no `decide` ever reads — a failure recorded there would skip nothing, and a `forget` would find nothing to forget.
const stateKey = ({ tracker }, id) => (tracker && /^\d+$/.test(id) ? `#${id}` : id);

// `record`, `status` and `forget`: a linked worktree resolves to its main checkout (`followLinked`, above); only `decide` refuses one.
function requireProject() {
  const proj = resolveProject(process.cwd(), { followLinked: true });
  if (proj.idle) throw new Error(`${proj.idle} — run this from the project's main checkout`);
  const tracker = proj.source === 'github';
  return { root: proj.root, tracker, repo: tracker ? markerRepo(proj.root) : null };
}

// Did the stack go away under the tick that holds `lock`? `null` = no proof (the outcome stays whatever the session said); otherwise the kind, as the
// text after `environment: `. Called only for a tracker `failed` whose lock is ours — an `ok` and a files project never reach the API from `record` — and
// for a tracker recovery, over the killed tick's own lock.
//
//   - health unreachable, non-2xx or not JSON → `api down`;
//   - lock and answer both carry a string `bootedAt` and the two differ → `api restarted at <the answer's>`;
//   - anything else (an older tool's lock, an older server's answer, equal stamps) → `null`.
//
// Identity of the stamp, not ordering of two clocks: `bootedAt` is the container's clock and `lock.at` the host's, and the repo already knows those two drift
// (`server/src/tick/tick.service.ts`, `reset`). The tool decides this and the session's judgement plays no part — the skill records `failed` all the same.
// One release per item in a row (`cmdRecord`): an execute can itself restart the API, and an unbounded `released` would re-run that item forever, unseen by
// the breaker.
async function environmentOf(lock) {
  const health = await apiGet('/api/health', HEALTH_TIMEOUT_MS);
  const body = health.ok ? parseJson(health.text) : null;
  if (body === null || typeof body !== 'object') return 'api down';
  if (typeof lock.bootedAt === 'string' && typeof body.bootedAt === 'string' && body.bootedAt !== lock.bootedAt) return `api restarted at ${body.bootedAt}`;
  return null;
}

// Writes the outcome — with the hash, for `failed`, taken NOW — and releases the lock if it is this id's. The `<base>` a files execute is hashed at is the one
// the lock recorded; with no lock for this id (another tick already recovered it), it is resolved as `decide` resolves it without `--base`, and stderr says so.
async function cmdRecord(argv) {
  const parsed = parseRecord(argv);
  const ctx = requireProject();
  let { outcome, reason } = parsed;
  const { kind } = parsed;
  const id = stateKey(ctx, parsed.id);
  const dir = projectDir(tickHome(), ctx.root);
  const lock = lockSnapshot(dir, Date.now(), Number.POSITIVE_INFINITY).lock;
  const ours = Boolean(lock && lock.verdict && lock.verdict.id === id);

  // The environment proof (Fix 2): a tracker `failed` under our own lock, with the API down or restarted, is not the item's fault. Written `released` — no
  // hash, because `hashFor` may itself need the API — unless the item's current record is already `released`, in which case it is `failed` as usual with
  // `environment twice: ` in front of the reason.
  let environment = null;
  if (outcome === 'failed' && ctx.tracker && ours) {
    const found = await environmentOf(lock);
    if (found !== null) {
      const prior = readState(dir).items[id];
      const text = reason;
      if (prior && prior.outcome === 'released') reason = `environment twice: ${text}`;
      else {
        environment = found;
        outcome = 'released';
        reason = `environment: ${found} — ${text}`;
      }
    }
  }

  let hash;
  if (outcome === 'failed') {
    let base = ours && typeof lock.base === 'string' && lock.base !== '' ? lock.base : null;
    if (base === null && !ctx.tracker && kind === 'execute') {
      base = defaultBase(ctx.root);
      process.stderr.write(`tick.mjs: no lock for ${id}; hashing ${id} at the default base ${base}\n`);
    }
    hash = await hashFor(ctx, kind, id, base ?? defaultBase(ctx.root));
  }
  recordOutcome(dir, id, { outcome, kind, reason, at: new Date().toISOString(), ...(hash === undefined ? {} : { hash }) });

  const released = releaseLock(dir, id);
  process.stdout.write(`recorded ${id} ${outcome} (${kind})${released ? '; lock released' : ''}\n`);
  // `released` and `ok` are not failures, so only this outcome is published.
  if (outcome === 'failed') await publishFailure(ctx, id, { kind, hash, reason });
  if (environment !== null) process.stderr.write(`tick.mjs: recorded ${id} released, not failed — ${environment}, so the item is not at fault and runs again\n`);
  // Exit 3 when the lock names ANOTHER id (I3 of the final review). The record above stands — it is the outcome the caller saw — and the lock stays, because
  // it may be a live tick's. But the usual way here is the skill recording the wrong id: a promote prints a new task id, and recording that one left the
  // refactor's lock held for the whole `--lock-ttl` with exit 0, so the skill's "non-zero means stop" rule never fired and nothing reached the run log. No lock
  // at all (another tick already recovered it) and an unreadable one name no id, and stay 0.
  if (!released && lock && lock.verdict && typeof lock.verdict.id === 'string') {
    process.stderr.write(`tick.mjs: the lock is ${lock.verdict.id}'s, not ${id}'s; left in place\n`);
    return 3;
  }
  return 0;
}

// --- status and forget ---------------------------------------------------

function cmdStatus(argv) {
  const json = argv.length === 1 && argv[0] === '--json';
  if (!json && argv.length > 0) throw new UsageError(`status: unknown argument ${JSON.stringify(argv[0])}`);
  const { root } = requireProject();
  const dir = projectDir(tickHome(), root);
  const snap = lockSnapshot(dir, Date.now(), Number.POSITIVE_INFINITY);
  const lock = snap.state === 'free' ? null : Object.keys(snap.lock).length === 0 ? { unreadable: true } : snap.lock;
  const state = readState(dir);
  const recent = [...state.recent].reverse();
  // The same two reads `decide` makes. An unreadable settings file does not fail `status` — it is the command a person runs to find out what is wrong — so
  // it reports `settings: 'unreadable'`, with the default N and no reset, and never `halted` (the rule `decide` applies is "idle, name the file", not "halt").
  const settings = readTickSettings();
  const haltAfter = settings.ok ? settings.haltAfter : HALT_DEFAULT;
  // The machine's caps as a job with no cap flags would apply them — `status` takes no flags, so this is the setting, never a job's override.
  const capsSource = settings.ok ? settings.source : 'unreadable';
  const maxPlans = settings.ok ? settings.maxPlans : MAX_PLANS_DEFAULT;
  const maxPrs = settings.ok ? settings.maxPrs : MAX_PRS_DEFAULT;
  const maxPoints = settings.ok ? settings.maxPoints : null;
  const resetAt = settings.ok ? (settings.resetAt[root] ?? null) : null;
  const { streak, since } = streakOf(state.recent, resetAt);
  const halted = settings.ok && streak >= haltAfter;
  if (json) {
    const breaker = { streak, haltAfter, halted, resetAt, settings: settings.ok ? settings.source : 'unreadable' };
    process.stdout.write(`${JSON.stringify({ lock, recent, breaker, caps: { maxPlans, maxPrs, maxPoints, source: capsSource } })}\n`);
    return 0;
  }
  const lines = [];
  if (lock === null) lines.push('no lock');
  else if (lock.unreadable) lines.push('lock: unreadable');
  else lines.push(`lock: ${lock.verdict?.kind ?? '?'} ${lock.verdict?.id ?? '?'} on ${lock.host ?? '?'} since ${lock.at ?? '?'}`);
  const reset = resetAt === null ? '' : ` (reset ${resetAt})`;
  lines.push(
    halted
      ? `breaker: HALTED — ${streak} failures in a row (halt after ${haltAfter}) since ${since}${reset}`
      : `breaker: ${streak} of ${haltAfter} failures in a row${reset}`,
  );
  const points = maxPoints === null ? 'any' : `up to ${maxPoints}`;
  lines.push(`caps: plans ${maxPlans}, PRs ${maxPrs}, points ${points} (${capsSource === 'file' ? 'tick.json' : capsSource})`);
  if (recent.length === 0) lines.push('no outcomes recorded');
  for (const e of recent) lines.push(`${e.at}  ${e.outcome.padEnd(8)}  ${e.kind.padEnd(7)}  ${e.id}${e.reason ? `  ${e.reason}` : ''}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

// The escape hatch for a failure that was the environment's fault: the item's record goes, so the next tick may pick it again. History stays.
//
// On a tracker project the retry has to reach every machine (#835): when the issue's newest shared record is a `failed`, `forget` publishes `forgotten` —
// which skips nothing, and as the newer comment wins — with the shared record's kind and no hash. A local record alone, or a shared one already `forgotten`,
// posts nothing. Exit 1 `nothing recorded` only when neither machine-local nor shared has a record; a forgotten post that does not land is exit 1 too, since
// the person asked for a retry everywhere and did not get one — the local half is already gone by then, and saying so is the honest answer. The items read
// is `decide`'s own (`/api/items`, this root's row); an API that does not answer reads as "no shared record", so a forget with the stack down still clears
// this machine and says nothing it cannot know.
async function cmdForget(argv) {
  if (argv.length !== 1 || argv[0].startsWith('--')) throw new UsageError('forget needs exactly one item id');
  const ctx = requireProject();
  const id = stateKey(ctx, argv[0]);
  const local = forgetItem(projectDir(tickHome(), ctx.root), id);
  let sharedOutcome = null;
  if (ctx.tracker) {
    const index = await apiJson('/api/items');
    const row = Array.isArray(index?.items) ? index.items.find((it) => it && it.projectPath === ctx.root && it.id === id) : undefined;
    if (row?.tickOutcome?.outcome === 'failed') sharedOutcome = row.tickOutcome;
  }
  if (!local && sharedOutcome === null) {
    process.stderr.write(`tick.mjs: nothing recorded for ${id}\n`);
    return 1;
  }
  if (sharedOutcome !== null) {
    const posted = await publishTickOutcome(ctx, id, { outcome: 'forgotten', kind: sharedOutcome.kind, reason: 'forgotten by hand' });
    if (!posted.ok) {
      process.stderr.write(
        `tick.mjs: could not clear the shared record of ${id} (${posted.status})${local ? '; forgot it on this machine only' : ''} — other machines still skip it\n`,
      );
      return 1;
    }
  }
  process.stdout.write(`forgot ${id}${sharedOutcome !== null ? ' on every machine' : ''}\n`);
  return 0;
}

// --- main ----------------------------------------------------------------

async function main(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'decide') return await cmdDecide(rest);
    if (cmd === 'record') return await cmdRecord(rest);
    if (cmd === 'status') return cmdStatus(rest);
    if (cmd === 'forget') return await cmdForget(rest);
    throw new UsageError(cmd === undefined ? 'no command' : `unknown command ${JSON.stringify(cmd)}`);
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`tick.mjs: ${e.message}\n${USAGE}\n`);
      return 1;
    }
    process.stderr.write(`tick.mjs: ${e.message}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
