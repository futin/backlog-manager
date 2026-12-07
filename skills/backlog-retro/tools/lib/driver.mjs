// The one Claude Code transcript this tool ever opens: a run's DRIVER.
//
// The driver is the orchestrating session — the one that built the queue,
// spawned every `claude -p` child, dispatched the reviewers and did the
// merges. It is the only actor in the pipeline whose spend nothing records:
// the execute sessions write a `result` event with `total_cost_usd`, and
// the driver writes nothing about itself at all. On the 2026-09-06 hand
// sweep it came to roughly a third of the bill.
//
// It is opened by RECORDED SESSION ID (bug-19's driver lease) and never by
// a search over transcript CONTENT, which is what keeps this within the
// spec's "no walk over transcripts" non-goal: one file, named by the run
// file itself. Finding WHICH project directory holds `<sessionId>.jsonl`
// may stat one candidate per directory (`findDriverTranscript`, below), but
// it opens nothing but that one file. Every run from before the lease
// landed reads `no-lease`, and the report says that once rather than per
// run.
import fs from 'node:fs';
import path from 'node:path';

import { claudeProjectKey } from './paths.mjs';
import { priceTokens } from './rates.mjs';

// The exact tokens a dispatched subagent reported back. Claude Code puts
// this on the task-notification line the parent receives when an agent
// finishes; an agent that was dispatched and never reported leaves nothing,
// and is counted as UNMEASURED rather than as zero — it ran, so it cost
// something nobody wrote down.
const SUBAGENT_TOKENS = /<subagent_tokens>(\d+)<\/subagent_tokens>/g;

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

// Recursively count `Agent` tool_use blocks in an assistant message's
// content. Written against the block shape rather than a text search so a
// prompt that merely mentions the word "Agent" is never counted as one.
function countAgentBlocks(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return 0;
  return content.filter((b) => b && b.type === 'tool_use' && b.name === 'Agent').length;
}

// Where `<sessionId>.jsonl` lives under the projects root, or `null`.
//
// Twin: `transcriptFiles` in skills/backlog/tools/backlog.mjs, which finds a
// session's transcript by TESTING EACH PROJECT DIRECTORY rather than by
// deriving the directory name, for the reasons its comment gives: the slug
// rule is undocumented and Claude Code owns it, and a session run with its
// cwd in a linked worktree has a slug that is not the main tree's — so a
// driver started from one is filed under a directory `run.project` never
// names. This retro derived the name alone, and on a checkout whose path
// held `_` the derived directory never existed, so every driver read
// `not-found` (#707). It is a twin, not an import — the retro depends on no
// other skill's tool (the `sumFreshTokens` note below gives the same rule).
//
// Probe first, then scan: the derived key is right almost every time and
// costs one stat, and the scan — sorted, directories only, one stat each —
// is what makes a miss impossible whatever the slug rule turns out to be.
// The probe accepts anything at that path, a directory included, so a
// transcript path that exists but cannot be read is still reported as
// `unreadable` by the caller rather than scanned past. A missing or
// unreadable root is `null`, never a throw: a sweep must not die on a
// directory nobody here owns. The driver's `<sessionId>/subagents/` files
// are out of scope — its subagents are counted from `<subagent_tokens>`.
export function findDriverTranscript(projectsRoot, project, sessionId) {
  const name = `${sessionId}.jsonl`;
  const probe = path.join(projectsRoot, claudeProjectKey(project), name);
  if (fs.existsSync(probe)) return probe;

  let entries;
  try {
    entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(projectsRoot, entry.name, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function readDriver(run, projectsRoot, rates) {
  const base = { runId: run.runId, project: run.project };
  if (!run.driverSessionId) return { ...base, driver: null, reason: 'no-lease' };

  // Two different facts, kept apart: a transcript that is under no project
  // directory at all (a run driven from another machine, or one Claude Code
  // has pruned) versus one that is there and cannot be read. Only the second
  // is a problem somebody can fix.
  const file = findDriverTranscript(projectsRoot, run.project, run.driverSessionId);
  if (file === null) return { ...base, driver: null, reason: 'not-found' };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { ...base, driver: null, reason: 'unreadable' };
  }

  const tokens = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  const contexts = [];
  let turns = 0;
  let agentCount = 0;
  // One API request is one turn, however many records it was written as.
  // Claude Code writes a turn as one record PER CONTENT BLOCK (thinking,
  // text, tool_use), each repeating the request's `usage` verbatim — 25 of
  // 28 measured turns were split — so a per-record sum counted the driver
  // two to three times over, and the dollar figure and `allIn` with it
  // (#345). The key is `requestId ?? uuid` and a record with neither is
  // counted: the rule `sumFreshTokens` in skills/backlog/tools/backlog.mjs
  // already ships. It is a twin, not an import — the retro depends on no
  // other skill's tool, and that function also drops cache reads and
  // windows by time, neither of which a priced driver may do.
  const seen = new Set();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || event.type !== 'assistant' || !event.message) continue;
    // Before the dedupe, on every record: each content block lives in
    // exactly one record of a split turn, so counting only a request's first
    // record would drop an Agent dispatched in a later block of it.
    agentCount += countAgentBlocks(event.message);
    const u = event.message.usage;
    if (!u) continue;
    const key = event.requestId ?? event.uuid;
    if (key !== undefined && key !== null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    turns += 1;
    tokens.input += finite(u.input_tokens);
    tokens.output += finite(u.output_tokens);
    tokens.cacheRead += finite(u.cache_read_input_tokens);
    tokens.cacheCreation += finite(u.cache_creation_input_tokens);
    // The same three fields the execute logs use for "context at this turn"
    // (sessions.mjs), so the two figures are comparable.
    contexts.push(finite(u.cache_read_input_tokens) + finite(u.cache_creation_input_tokens) + finite(u.input_tokens));
  }

  const reported = [...text.matchAll(SUBAGENT_TOKENS)].map((m) => Number(m[1]));
  const cost = priceTokens(tokens, rates);

  return {
    ...base,
    sessionId: run.driverSessionId,
    transcript: file,
    turns,
    context:
      contexts.length === 0
        ? null
        : {
            avg: Math.round(contexts.reduce((a, b) => a + b, 0) / contexts.length),
            max: Math.max(...contexts)
          },
    tokens,
    subagents: {
      count: agentCount,
      tokens: reported.reduce((a, b) => a + b, 0),
      unmeasured: Math.max(0, agentCount - reported.length)
    },
    // `null` when there is no fit — the tokens are still measured, only the
    // dollars are unknown, and an unpriced driver is unknown spend rather
    // than free spend.
    estimatedCostUsd: cost,
    // Present on every measured driver, always, so no caller can print this
    // figure without having had the chance to mark it (spec 3.6).
    estimated: true,
    driver: run.driverSessionId
  };
}
