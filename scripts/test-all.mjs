#!/usr/bin/env node
// `pnpm test` — the union of this repo's TWO test runners, jest and node's own.
//
// It exists because they were never joined, and the gap was invisible: jest's
// `testMatch` (jest.config.ts) is `test/**/*.test.ts(x)`, which
// `skills/*/tools/*.test.mjs` can never match, so `pnpm test` said green while
// 4,711 LOC of single-writer tooling — orchestrate.mjs (the run file's only
// writer) and backlog.mjs (the registry's only writer) — went entirely
// unproven. `test:skills` covered them but was a separate word nobody typed:
// no SKILL.md, agent or tool names it, and an orchestrated run's own
// verification step resolves to `['test','typecheck','build']` off
// package.json. So a regression in either tool could pass every automated gate
// this repo has and merge to `main`.
//
// Joining them under `test` rather than under a `backlog/verify.json` is
// deliberate: verify.json would close the orchestrated-merge half and leave a
// human typing `pnpm test` with the same false green, and the human half is
// what the audit actually found. The cost, measured on a clean tree
// 2026-09-07: ~60s jest + ~59s node ≈ 143s sequential, against ~60s for jest
// alone — roughly +83s on every orchestrated item's verification step, not
// once per run. Judged worth it.
//
// This script has no test of its own, and that is a decision, not an
// omission: `scripts/*.test.mjs` is inside `test:skills`'s own glob, so
// `scripts/test-all.test.mjs` would spawn the whole suite from inside the
// suite. Its correctness was proved by hand — every runner broken in turn,
// singly and together — and the exit codes are pasted into task-22's
// `## Outcome`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { flakySummary, runJestWithRerun } from './jest-rerun.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Delegate to the two named scripts; never re-spell their commands here.
// That is what keeps `test:skills`'s glob pair
// (`skills/*/tools/*.test.mjs scripts/*.test.mjs`) a single copy — a second
// one in this file is exactly the thing that drifts, and losing the
// `scripts/*.test.mjs` half would silently stop testing sync-plugin.mjs.
//
// `pnpm` unqualified is safe: the repo is pnpm-only, pinned by
// `packageManager` and enforced via corepack in the image.
//
// Neither entry may ever be `test` — that is this script, and it would
// recurse until the machine gave up.
const RUNNERS = [
  // jest first so the top of a `pnpm test` log holds what a human's eye
  // already expects to find there.
  { name: 'jest', script: 'test:jest' },
  { name: 'node --test (skills)', script: 'test:skills' }
];

// Both runners always run, and neither short-circuits the other. `&&` would
// have hidden a skill-suite break behind any jest break — and a run where
// both are broken has to report both, or the second break surfaces only
// after someone fixes the first and runs again.
const results = RUNNERS.map(({ name, script }) => {
  // Inherited stdio: each runner's output reaches the terminal unbuffered and
  // unwrapped, which is why they run sequentially rather than concurrently —
  // each runner already parallelises its own files (jest's workers, node
  // --test's default concurrency), so running the two side by side would buy
  // little on a 4-core CI runner, and interleaved output from two runners
  // makes "reports both" unreadable in a real failure log.
  //
  // jest goes through runJestWithRerun: a red run reruns only its failed
  // suites, once, and a green rerun is a flake, not a failure
  // (scripts/jest-rerun.mjs has the measured run that made it worth doing).
  // Its two reports live in a directory of their own, removed straight after.
  if (script === 'test:jest') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-test-all-'));
    try {
      return { name, ...runJestWithRerun({ dir }) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const run = spawnSync('pnpm', ['run', script], { stdio: 'inherit', shell: process.platform === 'win32' });
  // A runner that could not be spawned at all (`error`) or died on a signal
  // has no exit code; both are failures, not passes.
  const ok = !run.error && run.status === 0;
  if (run.error) console.error(`\n${name}: could not run \`pnpm run ${script}\` — ${run.error.message}`);
  return { name, ok, flaky: [] };
});

// The summary. Without it "reports both" is true but unfindable: a failure
// that scrolled past 2,000 lines ago is a failure nobody acts on.
//
// STDERR, not stdout, and that is load-bearing — do not "tidy" it back.
// `runVerifyCommand` (orchestrate.mjs) records a 20-line TAIL of
// stdout-then-stderr, and jest writes its whole report to stderr. So anything
// this script prints to stdout lands ABOVE all of jest's output in that
// concatenation and never survives the tail: a skill-suite break would be
// recorded as `ok: false` with evidence reading "1469 passed … Ran all test
// suites.", handing the fix loop a red row whose own output says everything
// passed. On stderr the summary lands after jest's report and is the last
// thing in the tail, which is exactly where the verdict belongs.
const failed = results.filter((r) => !r.ok);
console.error(`\n${'─'.repeat(60)}`);
for (const { name, ok } of results) console.error(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
// A flake is named on its own line, below the runner it belongs to, so a
// green run that needed a rerun still says so in the tail verify records; in
// CI it is also a warning annotation on the run, so it is seen there too.
for (const { flaky } of results) {
  const line = flakySummary(flaky, ROOT);
  if (line === '') continue;
  console.error(line);
  if (process.env.GITHUB_ACTIONS === 'true') console.error(`::warning title=Flaky jest suites::${line}`);
}
console.error(failed.length === 0 ? `\npnpm test: both runners passed.` : `\npnpm test: FAILED in ${failed.map((r) => r.name).join(' and ')}.`);

// `1` for any failure — not the sum, not the last runner's code. Callers of
// this (a human, `resolveVerifyCommands`, any future CI) only ever ask
// pass-or-not, and a composed code would be a number nobody can look up.
process.exit(failed.length === 0 ? 0 : 1);
