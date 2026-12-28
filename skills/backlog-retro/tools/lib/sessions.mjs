// Headless session transcripts -> `sessions[]`, and the join that attaches
// them to the items they executed.
//
// These are the `--output-format stream-json` logs `backlog-orchestrate`
// redirects each `claude -p` child into, not Claude Code's own transcripts:
// the tool never opens an execute transcript (spec 3.6), because the log
// already carries a `result` event with the cost the CLI actually billed.
// The one Claude Code transcript this tool opens is a run's DRIVER, and
// that lives in driver.mjs.
import fs from 'node:fs';
import path from 'node:path';

import { sidecarFiles, sidecarRunRoot } from './paths.mjs';

// `<id>.jsonl` | `<id>-fix-<n>.jsonl` | `<id>-retry-<n>.jsonl` |
// `<id>-limit-<n>.jsonl`, and nothing else — the four names orchestrate.mjs's
// `transcriptSlot` knows. The last is the continuation of a session the usage
// limit cut off (#628); a reader that skips it loses that spend, and misses
// that it was killed.
//
// The FILE NAME is the only thing that can classify these: `claude -p
// --resume` keeps the session id it was handed, so an item's execute
// transcript and its fix loop's report the same `session_id` (task-27's own
// note on `RunSessionUsage.sessionId`, verified on this machine's task-22
// pair). `null` for `.err`, `.pid` and anything else in the directory —
// deliberately strict, because a silent default of `execute` would file a
// stray file's cost against a real item forever.
//
// `<id>` has two shapes: a files project's `bug-26` / `task-6`, and a
// tracker project's bare issue number, `18`. A tracker id reaches the run
// file — and so every sidecar path — WITHOUT its `#` (`logs/18.jsonl`), so
// `#` is not accepted: a file carrying one is a file no writer produced.
// The two shapes cannot swallow the suffix, because a bare id is digits
// only and every suffix starts with `-` (#223).
const LOG_NAME = /^((?:[a-z]+-)?\d+)(?:-(fix|retry|limit)-(\d+))?\.jsonl$/;

export function classifyLog(basename) {
  const m = LOG_NAME.exec(basename);
  if (!m) return null;
  return { itemId: m[1], kind: m[2] ?? 'execute', loop: m[3] === undefined ? null : Number(m[3]) };
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// The first three context samples are where `floor` comes from, not the
// whole session: a session's floor is what it costs to say ANYTHING once
// the system prompt, CLAUDE.md, the skill and the memory index have loaded
// — the standing toll on every later turn. Taking the minimum over the
// whole run would just report turn one, before the skill was even read.
const FLOOR_SAMPLES = 3;

// How much context ONE transcript event carried — input + cache read +
// cache creation, a missing or non-finite term counting 0 — or `null` for an
// event that is not an assistant message carrying a `usage` object. `floor`
// and `peak` below are built from it. TWIN of `contextTokensOf` in
// skills/backlog-orchestrate/tools/orchestrate.mjs (its `peakContextTokens`,
// which fix-mode gates a loop on), held by
// test/guards/peak-context-twin.test.ts: a change to one is a change to both.
//
// The line framing differs on purpose: `readSession` reads every line of a
// finished transcript, while orchestrate reads a live stream and drops a
// final line with no trailing newline, which may be half-written. Over a
// newline-terminated transcript the two peaks are the same number.
export function contextTokensOf(event) {
  if (!event || typeof event !== 'object' || event.type !== 'assistant') return null;
  const u = event.message && event.message.usage;
  if (!u || typeof u !== 'object') return null;
  return (finiteOrNull(u.input_tokens) ?? 0) + (finiteOrNull(u.cache_read_input_tokens) ?? 0) + (finiteOrNull(u.cache_creation_input_tokens) ?? 0);
}

// One transcript -> one `session` row. Read line by line and forgiving of
// junk: these files are appended by a live child process, so a truncated
// final line and an interleaved hook event are both normal.
export function readSession(file, meta) {
  const text = fs.readFileSync(file, 'utf8');
  let result = null;
  let initSessionId = null;
  let lastAssistantError = null;
  const contexts = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'system' && event.subtype === 'init' && initSessionId === null && typeof event.session_id === 'string') {
      initSessionId = event.session_id;
    }
    const context = contextTokensOf(event);
    if (context !== null) contexts.push(context);
    // Overwritten by every assistant event, so a limit the session recovered
    // from does not name whatever ended it later.
    if (event.type === 'assistant') lastAssistantError = typeof event.error === 'string' ? event.error : null;
    // LAST result event wins: a resumed session appends a second one, and
    // the last is the one that describes how the transcript actually ended.
    if (event.type === 'result') result = event;
  }

  return {
    key: null,
    project: meta?.project ?? null,
    itemId: meta?.itemId ?? null,
    runId: null,
    kind: meta?.kind ?? null,
    loop: meta?.loop ?? null,
    file,
    sessionId: (result && typeof result.session_id === 'string' ? result.session_id : null) ?? initSessionId,
    result: result === null ? null : readResult(result, lastAssistantError),
    context:
      contexts.length === 0
        ? null
        : {
            floor: Math.min(...contexts.slice(0, FLOOR_SAMPLES)),
            peak: Math.max(...contexts),
            messages: contexts.length
          },
    joinedBy: 'none'
  };
}

function readResult(result, lastAssistantError) {
  const usage = result.usage && typeof result.usage === 'object' ? result.usage : {};
  const models = result.modelUsage && typeof result.modelUsage === 'object' ? Object.keys(result.modelUsage) : [];
  return {
    costUsd: finiteOrNull(result.total_cost_usd),
    turns: finiteOrNull(result.num_turns),
    durationMs: finiteOrNull(result.duration_ms),
    input: finiteOrNull(usage.input_tokens),
    output: finiteOrNull(usage.output_tokens),
    cacheRead: finiteOrNull(usage.cache_read_input_tokens),
    cacheCreation: finiteOrNull(usage.cache_creation_input_tokens),
    denials: Array.isArray(result.permission_denials) ? result.permission_denials.length : 0,
    // Four outcomes, not two: a spend limit is the run hitting a wall it
    // will hit again tomorrow, a usage limit is a wall that goes away at a
    // known time, and an API error is weather. Folding them together would
    // hide the ones worth acting on.
    terminated: terminationOf(result, lastAssistantError),
    model: models.length === 0 ? null : models.join(',')
  };
}

// `usage-limit` is a TWIN of `detectUsageLimit` in
// skills/backlog-orchestrate/tools/orchestrate.mjs (whose comment says what
// the CLI writes for one), held by test/guards/usage-limit-twin.test.ts: a
// change to one is a change to both. The spend limit is tested first, so one
// that also carries a 429 keeps its own name — the one place the two differ.
function terminationOf(result, lastAssistantError) {
  if (!result.is_error) return 'ok';
  if (/spend limit/i.test(String(result.result ?? ''))) return 'spend-limit';
  if (result.is_error === true && (result.api_error_status === 429 || lastAssistantError === 'rate_limit')) return 'usage-limit';
  return 'error';
}

// Every transcript under one project's run state, live and archived alike.
export function readSessions(projectDirPath, project) {
  const sessions = [];
  for (const { file, rel, name } of sidecarFiles(projectDirPath, 'logs')) {
    const meta = classifyLog(name);
    if (!meta) continue;
    let session;
    try {
      session = readSession(file, { ...meta, project });
    } catch {
      console.error(`skipping unreadable transcript: ${file}`);
      continue;
    }
    // The key is the path relative to the PROJECT, not the basename: two
    // archives can each hold a `bug-1.jsonl`, and a bare basename would
    // collapse two real sessions into one row.
    session.key = `${project}/${rel.split(path.sep).join('/')}`;
    sessions.push(session);
  }
  return sessions;
}

// Which run a transcript belongs to.
//
// The sidecar directories are keyed by item id and nothing else, so an item
// two runs dispatched has one transcript name per storage location and
// several candidate owners. Since task-31 the location answers most of it:
// the live run writes flat under the project directory, and `init` moves
// that into `runs/<stem>/` beside the `runs/<stem>.json` it archives. So a
// log under the sidecar root of a candidate run is that run's — it wrote
// the surviving bytes — and nothing is ambiguous enough to report (#345).
// Before this, every transcript went to the latest dispatching run, so an
// id reused across runs filed the older run's cost against the newer one,
// read the older usage entry as `unjoined` and compared each log against
// the wrong run's entry.
//
// The location settles nothing when no candidate's root holds the log: a
// run archived before task-31 left no directory of its own, and an archive
// can hold older runs' logs that had accumulated flat. There the rule is
// still the latest dispatching run — a later run's session overwrote an
// earlier one's file — bounded, when the archive is a known run's, by that
// run's start: the file was already in place when its archive was cut, so
// no run started after it can have written it. The ambiguity is reported
// rather than hidden, because a reader who sees a $6 session against a run
// that never ran it deserves to know why.
function dispatchIndex(items) {
  const index = new Map();
  for (const item of items) {
    if (!item.stageAt || item.stageAt.dispatched === undefined) continue;
    const key = `${item.project} ${item.id}`;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(item);
  }
  return index;
}

// A usage entry's identity is `kind` + `loop`, NOT its session id — three
// transcripts of one item all report the same session id (task-27's own
// note on RunSessionUsage.sessionId), so a sessionId match would attach a
// fix loop's log to the execute session's entry. The session id is used to
// CORROBORATE the match, never to make it.
//
// Exported for totals.mjs, which asks the same question the other way round:
// whether an item has an entry none of its sessions matched.
export function matchUsage(item, session) {
  if (!Array.isArray(item.usage)) return null;
  return item.usage.find((u) => u && u.kind === session.kind && (u.loop ?? null) === (session.loop ?? null)) ?? null;
}

// The project directory a session was read from, recovered from its own
// row: `readSessions` keys it `<project>/<path relative to the project
// directory>`, so the file path minus that relative part is the directory.
// No filesystem read — the join stays a pure function of the rows. `null`
// for a row that was not keyed that way, which simply skips the root match.
function sessionProjectDir(session) {
  if (typeof session.key !== 'string' || typeof session.file !== 'string') return null;
  const prefix = `${session.project}/`;
  if (!session.key.startsWith(prefix)) return null;
  const rel = session.key.slice(prefix.length).split('/').join(path.sep);
  const tail = `${path.sep}${rel}`;
  return session.file.endsWith(tail) ? session.file.slice(0, -tail.length) : null;
}

// `{ chosen, ambiguous }` for one session among the runs that dispatched
// its item — the rule is the comment above `dispatchIndex`. `ambiguous` is
// what raises the `collision` caveat: more than one candidate was left and
// the location did not pick between them.
function chooseRun(candidates, session, runsById, runsByFile) {
  const projectDirPath = sessionProjectDir(session);
  // The directory holding `logs/`: the project directory for a live log,
  // `runs/<stem>/` for an archived one.
  const root = path.dirname(path.dirname(session.file));
  if (projectDirPath !== null) {
    const owner = candidates.find((c) => {
      const run = runsById.get(runKey(c.project, c.runId));
      return run && typeof run.file === 'string' && sidecarRunRoot(projectDirPath, run) === root;
    });
    if (owner) return { chosen: owner, ambiguous: false };
  }

  let pool = candidates;
  const archivedBy = runsByFile.get(`${root}.json`);
  if (archivedBy && archivedBy.project === session.project) {
    const cut = Date.parse(archivedBy.startedAt ?? '');
    const bounded = Number.isFinite(cut) ? candidates.filter((c) => startedMs(runsById, c) <= cut) : [];
    if (bounded.length > 0) pool = bounded;
  }
  const chosen = pool
    .slice()
    .sort((a, b) => startedMs(runsById, a) - startedMs(runsById, b))
    .at(-1);
  return { chosen, ambiguous: pool.length > 1 };
}

export function attachSessions(items, sessions, runsById) {
  const caveats = [];
  const index = dispatchIndex(items);
  // Archived run rows by their file, so a session under `runs/<stem>/` can
  // find the run that archive was cut for (`chooseRun`'s fallback bound).
  const runsByFile = new Map();
  for (const run of runsById.values()) {
    if (run && !run.current && typeof run.file === 'string') runsByFile.set(run.file, run);
  }
  const collisionsReported = new Set();
  // Every usage entry a transcript matched, so the walk after the loop can
  // name the ones none did. Keyed by the entry object itself: `matchUsage`
  // returns the run file's own entry, and that identity is exactly `kind` +
  // `loop` on one item, never a session id.
  const joined = new Set();

  for (const session of sessions) {
    if (session.result === null) {
      caveats.push({
        kind: 'killed',
        detail: `no result event in ${session.key} — the session was killed or is still running; its cost is not measured`
      });
    }

    const key = `${session.project} ${session.itemId}`;
    const candidates = index.get(key) ?? [];
    if (candidates.length === 0) {
      // `joinedBy: 'none'` and `runId: null` — reported, never dropped. A
      // transcript with no run is usually a run file that was pruned, and
      // its cost is still real money this machine spent.
      continue;
    }
    const { chosen, ambiguous } = chooseRun(candidates, session, runsById, runsByFile);
    session.runId = chosen.runId;
    chosen.sessionKeys.push(session.key);

    if (ambiguous && !collisionsReported.has(key)) {
      collisionsReported.add(key);
      const ids = candidates.map((c) => c.runId).join(', ');
      caveats.push({
        kind: 'collision',
        detail: `${session.project} ${session.itemId} was dispatched by more than one run (${ids}); its transcripts are attributed to ${chosen.runId}, the latest`
      });
    }

    const usage = matchUsage(chosen, session);
    if (usage) {
      joined.add(usage);
      session.joinedBy = 'usage';
      if (session.result) {
        const diffs = [];
        if (
          usage.costUsd !== null &&
          usage.costUsd !== undefined &&
          session.result.costUsd !== null &&
          Math.abs(usage.costUsd - session.result.costUsd) > 1e-9
        ) {
          diffs.push(`costUsd ${usage.costUsd} vs ${session.result.costUsd}`);
        }
        if (usage.turns !== null && usage.turns !== undefined && session.result.turns !== null && usage.turns !== session.result.turns) {
          diffs.push(`turns ${usage.turns} vs ${session.result.turns}`);
        }
        if (diffs.length > 0) {
          // The run file wins, always. It is the archive that outlives the
          // log directory, and a historian that silently preferred the
          // shorter-lived copy would report different numbers next month.
          caveats.push({
            kind: 'usage-mismatch',
            detail: `${session.key} disagrees with the run file's usage entry (${diffs.join('; ')}); the run file's values are kept`
          });
        }
      }
    } else {
      session.joinedBy = 'item';
    }
  }

  // The reverse of `joinedBy: 'none'`: a run-file usage entry no transcript
  // joined. Its cost is real money, but `measured` stays sessions-only —
  // folding the run file's figure in here would make `measured` mean two
  // things. The caveat is what keeps the gap from being silent: before
  // #223 every tracker item's sessions vanished this way with nothing said.
  for (const item of items) {
    if (!Array.isArray(item.usage)) continue;
    for (const u of item.usage) {
      if (!u || joined.has(u)) continue;
      const loop = u.loop === null || u.loop === undefined ? '' : ` loop ${u.loop}`;
      const cost = typeof u.costUsd === 'number' && Number.isFinite(u.costUsd) ? `$${u.costUsd}` : 'cost unrecorded';
      caveats.push({
        kind: 'unjoined',
        detail: `${item.project} ${item.id} ${u.kind}${loop} (run ${item.runId}) has a usage entry (${cost}) but no transcript under logs/; its cost is not in measured`
      });
    }
  }
  return caveats;
}

// Run ids are minted from a UTC clock (`run-YYYYMMDD-HHMMSS`), so two
// projects swept on the same second genuinely can share one — the index is
// keyed by project AND id for that reason, never by id alone.
export function runKey(project, runId) {
  return `${project} ${runId}`;
}

function startedMs(runsById, item) {
  const run = runsById.get(runKey(item.project, item.runId));
  const ms = Date.parse(run?.startedAt ?? '');
  return Number.isFinite(ms) ? ms : 0;
}
