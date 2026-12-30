// The fold: rows -> the headline numbers a report and a delta are built on.
//
// Every number here comes from the sweep's own rows and nothing is a
// literal — that is a global constraint of this task, and it is what makes
// a record comparable to the one before it. Where a measure cannot be
// derived the answer is `null`, never `0`: "no fix loops ran" and "nobody
// recorded whether a fix loop ran" are different facts, and a report that
// prints `0` for the second is lying with a straight face.
import fs from 'node:fs';
import path from 'node:path';

import { matchUsage } from './sessions.mjs';

// An item that reached one of these ended the pipeline successfully.
// `branched` is here for the same reason CLAUDE.md's own invariant puts it
// in RECONCILE_TERMINAL_STAGES: `merged` is no longer the only success exit,
// and a retro that counted merges alone would report every branch-mode run
// as having achieved nothing.
const SUCCESS_STAGES = new Set(['merged', 'branched']);

// ONE convention for a median, used everywhere one appears: the mean of the
// two middle values on an even-length list, so two 30-minute items and two
// 60-minute ones report 45 rather than an arbitrary one of them.
export function median(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : round2((sorted[mid - 1] + sorted[mid]) / 2);
}

// ONE convention for a p90: the NEAREST-RANK value, at index
// ceil(0.9 * n) - 1. Nearest rank rather than interpolation because every
// figure it reports is then a real observation somebody can go and look at
// — "the 90th percentile item took 61 minutes" names an item.
export function p90(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return sorted[Math.ceil(0.9 * sorted.length) - 1];
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// ONE place that adds up recorded costs, and it says whether that was all of them. A session that was killed has no recorded cost, so `sum` alone cannot tell
// "this is what it cost" from "this is the part somebody wrote down" (#1007). `complete` is that difference: every value a finite number, and at least one of
// them. A recorded `0` is a measurement. A total of recorded spend reads `sum`; anything that calls the sum the whole cost of something must read `complete`
// too. Not rounded here: the callers round where they print, as they did when each had its own copy of this.
export function sumCosts(costs) {
  const recorded = costs.filter((c) => Number.isFinite(c));
  return { sum: recorded.reduce((a, b) => a + b, 0), complete: costs.length > 0 && recorded.length === costs.length };
}

function tally(values) {
  const out = {};
  for (const v of values) {
    if (v === null || v === undefined) continue;
    out[v] = (out[v] ?? 0) + 1;
  }
  return out;
}

// preflight -> terminal stamp, in minutes: how long the item took from the
// runner picking it up to the run being done with it. `null` for an item
// that never reached a success stamp, which is why a parked item pulls the
// median neither up nor down — it has no wall time, not a wall time of zero.
export function itemWallMin(item) {
  const start = Date.parse(item.stageAt?.preflight ?? '');
  if (!Number.isFinite(start)) return null;
  for (const stage of SUCCESS_STAGES) {
    const end = Date.parse(item.stageAt?.[stage] ?? '');
    if (Number.isFinite(end)) return round2((end - start) / 60000);
  }
  return null;
}

// Where a session or review file is stored: its key with the last two
// segments (`logs/<file>` or `reviews/<file>`) cut off, so `<project>` for
// the live run and `<project>/runs/<stem>` for an archived one. Reviews
// carry no run id, and this is the one thing a review and the sessions it
// judged are guaranteed to share — `init` moves a run's logs and reviews
// together, into the same directory (task-31).
function storageRoot(key) {
  return typeof key === 'string' ? key.split('/').slice(0, -2).join('/') : null;
}

// Execute first, then retries, then fix loops in loop order: the order the
// runner dispatches them in, which is what "an earlier session" means below.
const KIND_ORDER = { execute: 0, retry: 1, fix: 2 };

// #226: every fix loop classified as RESUMED (it kept a session id some
// earlier session of the same item already had — `claude --resume` keeps
// the id it was handed) or FRESH (a session id nothing before it had, which
// is what a new `claude -p` is given). No new field records the mode: the
// ids alone derive it, and a run from before #226 therefore reads as all
// resumed, which is what it was. A fix session with no id is in neither —
// unknown is not a mode.
//
// Each loop is credited with the review that judged its work, pass `loop +
// 1` of the same item in the same storage location, so the two modes can be
// compared on what came of them and not only on what they cost. A loop
// with no such review (the run ended, or the review was never written)
// still counts in `loops` and in neither verdict.
function fixLoopsByMode(sessions, reviews) {
  const groups = new Map();
  const groupOf = (project, itemId, root) => {
    const key = JSON.stringify([project, itemId, root]);
    if (!groups.has(key)) groups.set(key, { sessions: [], reviews: new Map() });
    return groups.get(key);
  };
  for (const s of sessions) {
    if (s.itemId === null || s.itemId === undefined || !(s.kind in KIND_ORDER)) continue;
    groupOf(s.project, s.itemId, storageRoot(s.key)).sessions.push(s);
  }
  for (const r of reviews) {
    groupOf(r.project, r.itemId, storageRoot(r.file)).reviews.set(r.pass, r.verdict);
  }

  const modes = { resumed: [], fresh: [] };
  for (const group of groups.values()) {
    const ordered = [...group.sessions].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.loop ?? 0) - (b.loop ?? 0));
    const seen = new Set();
    for (const s of ordered) {
      const id = typeof s.sessionId === 'string' && s.sessionId !== '' ? s.sessionId : null;
      if (s.kind === 'fix' && id !== null) {
        const verdict = Number.isFinite(s.loop) ? group.reviews.get(s.loop + 1) : undefined;
        modes[seen.has(id) ? 'resumed' : 'fresh'].push({ session: s, verdict });
      }
      if (id !== null) seen.add(id);
    }
  }

  const fold = (loops) => ({
    loops: loops.length,
    costUsd: round2(sumCosts(loops.map((l) => l.session.result?.costUsd)).sum),
    peakMedian: median(loops.map((l) => l.session.context?.peak)),
    nextPass: {
      approve: loops.filter((l) => l.verdict === 'approve').length,
      fix: loops.filter((l) => l.verdict === 'fix').length
    }
  });
  return { resumed: fold(modes.resumed), fresh: fold(modes.fresh) };
}

// What each story-points score turned out to cost, one row per score that was actually dispatched, ascending, with "not scored" last. This is the scale's
// only check: a 5 that does not cost more than a 2 says the scores measure nothing.
//
// Dispatched items only, for the reason `items.dispatched` gives below. The MEDIAN and not the mean, because one runaway item would otherwise speak for its
// whole row.
//
// An item enters the median only when its WHOLE cost is recorded (`wholeCost`); every other item still counts in `items` and `fixLoopShare`. Unknown spend is
// not free spend, and a sum that is short by one killed session is a lower bound: one of those in the median put 8 points below 5 (#1007). `costed` is how many
// items the median was taken over, so a row that rests on fewer than it counts says so.
function costByPoints(items, sessions) {
  const sessionOf = new Map(sessions.map((s) => [s.key, s]));
  const groups = new Map();
  for (const item of items) {
    if (item.stageAt?.dispatched === undefined) continue;
    const points = item.points ?? null;
    if (!groups.has(points)) groups.set(points, []);
    groups.get(points).push(item);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a ?? Infinity) - (b ?? Infinity))
    .map(([points, group]) => {
      const costs = group.map((item) => wholeCost(item, sessionOf)).filter((c) => c !== null);
      return {
        points,
        items: group.length,
        costed: costs.length,
        medianCostUsd: median(costs),
        fixLoopShare: group.filter((item) => item.fixLoops > 0).length / group.length
      };
    });
}

// What one item cost, or `null` when some of it is not recorded: a session with no cost (killed, or a result event that names none), or a run-file `usage`
// entry no transcript joined — the `unjoined` caveat's case, matched by the join's own rule. An older run has no `usage` and is judged by its sessions alone.
// Sessions are looked up by the keys the join gave the item, never by item id, so an id two runs or two projects share cannot mix its costs.
function wholeCost(item, sessionOf) {
  const own = item.sessionKeys.map((key) => sessionOf.get(key));
  const { sum, complete } = sumCosts(own.map((s) => s?.result?.costUsd));
  const joined = new Set(own.map((s) => s && matchUsage(item, s)));
  const unjoined = (item.usage ?? []).some((u) => u && !joined.has(u));
  return complete && !unjoined ? round2(sum) : null;
}

export function computeTotals(sweep) {
  const { runs, items, sessions, reviews, drivers } = sweep;

  const measured = sumCosts(sessions.map((s) => s.result?.costUsd)).sum;

  // The driver's spend is estimated from fitted rates, never measured — the
  // orchestrating session is a live Claude Code session and nothing writes
  // a `result` event for it. `null` rather than 0 when there is no fit:
  // an unpriced driver is unknown spend, not free spend.
  const driverEstimates = drivers.map((d) => d.estimatedCostUsd).filter((c) => Number.isFinite(c));
  const driverEstimated = drivers.some((d) => d.driver !== null) && driverEstimates.length > 0 ? round2(sumCosts(driverEstimates).sum) : null;
  const allIn = driverEstimated === null ? null : round2(measured + driverEstimated);

  const merged = items.filter((i) => SUCCESS_STAGES.has(i.stage)).length;

  const stageMinutes = {};
  for (const item of items) {
    for (const [stage, minutes] of Object.entries(item.stages)) {
      stageMinutes[stage] = round2((stageMinutes[stage] ?? 0) + minutes);
    }
  }

  const queueWaits = items.map((i) => i.queueWaitMin).filter((v) => Number.isFinite(v));

  // The two dispatch slots that are rework. `execute` is the work; a `retry`
  // is the runner going again after a crash and a `fix` is the reviewer
  // sending it back, and both cost money the item was not supposed to need.
  // A `limit` continuation is neither: it is the same work going on after a
  // usage limit, so it counts in `measured` and never as rework.
  //
  // Two figures and never one (#1029): only a `fix` raises an item's
  // `fixLoops`, so a retry's cost inside `fixLoops.costUsd` printed as
  // "0 loop(s), $5.00". Rework as a whole is the two added up.
  const costOfKind = (kind) => round2(sumCosts(sessions.filter((s) => s.kind === kind).map((s) => s.result?.costUsd)).sum);
  const retries = { count: sessions.filter((s) => s.kind === 'retry').length, costUsd: costOfKind('retry') };

  const withFixLoop = items.filter((i) => i.fixLoops > 0);
  const fixLoops = {
    count: items.reduce((a, i) => a + i.fixLoops, 0),
    itemsAffected: withFixLoop.length,
    costUsd: costOfKind('fix'),
    minutes: round2(items.reduce((a, i) => a + (i.stages.fixing ?? 0), 0)),
    byMode: fixLoopsByMode(sessions, reviews)
  };

  // Verdicts by pass, because "reviews that came back `fix`" and "items that
  // needed a second pass" are different questions and the second one is the
  // one a fix-loop budget is spent on. Every pass seen gets both keys, so a
  // pass with no `fix` reads `fix: 0` rather than going missing.
  const byPass = {};
  for (const review of reviews) {
    if (review.verdict !== 'approve' && review.verdict !== 'fix') continue;
    if (!byPass[review.pass]) byPass[review.pass] = { approve: 0, fix: 0 };
    byPass[review.pass][review.verdict] += 1;
  }
  const verdicts = {
    approve: reviews.filter((r) => r.verdict === 'approve').length,
    fix: reviews.filter((r) => r.verdict === 'fix').length,
    byPass
  };

  // Context by project over EXECUTE sessions only. A resumed fix loop starts
  // from a context that is already grown, so folding its floor in would
  // report a number nobody ever paid at turn one — and the floor is exactly
  // the figure worth acting on, being the standing toll on every turn. A
  // fresh fix loop (#226) is a different job with a different prompt, and
  // its peak is reported per mode in `fixLoops.byMode` instead.
  const byProject = {};
  for (const project of sweep.projects) {
    const own = sessions.filter((s) => s.project === project.path && s.kind === 'execute' && s.context);
    byProject[project.path] = {
      floorMedian: median(own.map((s) => s.context.floor)),
      peakMedian: median(own.map((s) => s.context.peak))
    };
  }

  // Every failing verification entry, with the file/test/error lines already
  // extracted — the rows a report cites when it says the pipeline's own
  // proof step is where the time went.
  const firstVerifyFailures = [];
  for (const item of items) {
    for (const entry of item.verification) {
      if (entry.ok || !entry.failures) continue;
      firstVerifyFailures.push({
        project: item.project,
        itemId: item.id,
        cmd: entry.cmd,
        tests: entry.failures.tests,
        errors: entry.failures.errors
      });
    }
  }

  // The prose-only drift reviewers demoted to Minor (#559), per project, so the retro can draft a sweep where it piles up. Only projects with a count
  // above zero are keyed: the candidate rule reads `byProject` for its threshold and a zero row would just be noise in the record.
  const driftByProject = {};
  let driftTotal = 0;
  for (const review of reviews) {
    const n = review.driftMinors?.length ?? 0;
    if (n === 0) continue;
    driftTotal += n;
    driftByProject[review.project] = (driftByProject[review.project] ?? 0) + n;
  }

  const walls = items.map(itemWallMin).filter((v) => Number.isFinite(v));
  const wallsWithFix = items
    .filter((i) => i.fixLoops > 0)
    .map(itemWallMin)
    .filter((v) => Number.isFinite(v));
  const wallsWithoutFix = items
    .filter((i) => i.fixLoops === 0)
    .map(itemWallMin)
    .filter((v) => Number.isFinite(v));

  return {
    runs: { total: runs.length, byStatus: tally(runs.map((r) => r.status)) },
    items: {
      total: items.length,
      byStage: tally(items.map((i) => i.stage)),
      // "Reached the runner", which is the denominator a fix-loop RATE has
      // to use: an item that was queued and never dispatched had no chance
      // to need a fix loop, and counting it would flatter every rate.
      dispatched: items.filter((i) => i.stageAt?.dispatched !== undefined).length
    },
    sessions: {
      byKind: tally(sessions.map((s) => s.kind)),
      byTerminated: tally(sessions.map((s) => s.result?.terminated ?? null)),
      killed: sessions.filter((s) => s.result === null).length
    },
    costUsd: { measured: round2(measured), driverEstimated, allIn },
    merged,
    costPerMerged: {
      measured: merged === 0 ? null : round2(measured / merged),
      allIn: merged === 0 || allIn === null ? null : round2(allIn / merged)
    },
    byPoints: costByPoints(items, sessions),
    stageMinutes,
    queueWaitMin: {
      total: round2(queueWaits.reduce((a, b) => a + b, 0)),
      median: median(queueWaits),
      p90: p90(queueWaits)
    },
    fixLoops,
    retries,
    verdicts,
    driftMinors: { total: driftTotal, byProject: driftByProject },
    context: { byProject },
    firstVerifyFailures,
    itemWallMin: {
      median: median(walls),
      p90: p90(walls),
      withFix: median(wallsWithFix),
      withoutFix: median(wallsWithoutFix)
    }
  };
}

// --- the previous record, and the deltas against it ----------------------

// The four labels a session may assign to a fix-verdict review (spec 1).
// A CLOSED set, and `record` refuses anything outside it, so a typo can
// never become a fifth category the next sweep dutifully counts. `other` is there so there is always a correct answer that is not a new word.
export const LABELS = ['drift', 'red-proof', 'defect', 'other'];

// The newest record in the retro home — or, given `{ scope }`, the newest one whose sweep was taken at that same scope.
//
// Stems are filesystem-safe ISO stamps (`record`, Task 7), so LEXICAL order
// is time order — no parsing, and no way for a record's name and its
// content to disagree about when it was taken. An absent directory is
// `null`, not an error: the first sweep on a machine has no previous.
//
// The scope filter is #270's. `sweep` differences its totals against this record, and a `--project` sweep and a machine-wide one count different
// populations — comparing the two reported the gap between scopes as movement (a machine-wide sweep after a one-project retro "grew" by every other
// project's runs). So `sweep` passes its own scope, and only a record taken at the same one is a previous. `null` is machine-wide, and a record with no
// `scope` key reads as `null`. Without the option (`last`) the newest record of any scope is still the answer, exactly as before; with it, an unreadable
// newer record is skipped rather than ending the search, because the question is now "which record matches" and a corrupt file matches nothing.
export function newestRecord(home, options) {
  let entries;
  try {
    entries = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    return null;
  }
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => e.name)
    .sort();
  if (files.length === 0) return null;
  const scoped = options !== undefined && 'scope' in options;
  if (!scoped) {
    const file = path.join(home, files.at(-1));
    try {
      return { file, record: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch {
      return null;
    }
  }
  const want = options.scope ?? null;
  for (const name of files.reverse()) {
    const file = path.join(home, name);
    let record;
    try {
      record = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if ((record?.sweep?.scope ?? null) === want) return { file, record };
  }
  return null;
}

function ratio(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return round2(numerator / denominator);
}

// The eleven measures a retro is actually judged on. Each is a function of a
// `totals` object, so "then" and "now" are computed by the SAME expression
// — a delta between two differently-derived numbers would be noise.
const MEASURES = {
  runs: (t) => t?.runs?.total ?? null,
  items: (t) => t?.items?.total ?? null,
  merged: (t) => t?.merged ?? null,
  costMeasured: (t) => t?.costUsd?.measured ?? null,
  costPerMergedMeasured: (t) => t?.costPerMerged?.measured ?? null,
  // Rework as a share of what actually reached the runner, not of the whole
  // queue — see `items.dispatched`.
  fixLoopRate: (t) => ratio(t?.fixLoops?.itemsAffected, t?.items?.dispatched),
  // FIRST-pass fix verdicts only: a second pass exists precisely because
  // the first came back `fix`, so counting every pass would fold the
  // consequence into the cause.
  fixVerdictRate: (t) => {
    const first = t?.verdicts?.byPass?.[1];
    if (!first) return null;
    return ratio(first.fix, first.approve + first.fix);
  },
  // How many fix loops ran in each mode (#226). A record written before
  // the split has no `byMode`, which reads as `null` — not comparable —
  // rather than as "no loops", which would report every loop since as new.
  fixLoopsResumed: (t) => t?.fixLoops?.byMode?.resumed?.loops ?? null,
  fixLoopsFresh: (t) => t?.fixLoops?.byMode?.fresh?.loops ?? null,
  itemWallMedianMin: (t) => t?.itemWallMin?.median ?? null,
  queueWaitMedianMin: (t) => t?.queueWaitMin?.median ?? null
};

export function computePrevious(sweep, newest) {
  if (!newest || !newest.record) return null;
  const thenTotals = newest.record.sweep?.totals ?? null;
  const nowTotals = sweep.totals;

  const deltas = {};
  for (const [key, of] of Object.entries(MEASURES)) {
    const then = of(thenTotals);
    const now = of(nowTotals);
    // A delta needs both sides. `null` here means "not comparable", which
    // is a different statement from "did not move" and must never be
    // rendered as an improvement.
    const delta = Number.isFinite(then) && Number.isFinite(now) ? round2(now - then) : null;
    deltas[key] = { then, now, delta };
  }

  // What the previous session's judgments came to, as shares. `null` when
  // the record carries no labels: a retro that labelled nothing did not
  // find "0% drift".
  const values = Object.values(newest.record.labels?.reviews ?? {});
  let labelRates = null;
  if (values.length > 0) {
    labelRates = {};
    for (const label of LABELS) {
      labelRates[label] = round2(values.filter((v) => v === label).length / values.length);
    }
  }

  return {
    generatedAt: newest.record.sweep?.generatedAt ?? null,
    file: newest.file,
    deltas,
    labelRates,
    // Verbatim, so the next session can skip a candidate already declined
    // and check on one already filed (spec 3.4) without re-reading the
    // record itself.
    candidates: newest.record.labels?.candidates ?? []
  };
}
