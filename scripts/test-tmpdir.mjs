#!/usr/bin/env node
// `node scripts/test-tmpdir.mjs <test files…>` — runs `node --test` on those files with `TMPDIR` pointed at one directory for the whole run, and removes
// that directory when the run ends (#243). It also caps how many files run at once. `test:skills` is the only caller.
//
// The skill and script suites call `fs.mkdtempSync(path.join(os.tmpdir(), …))` throughout and did not reliably remove what they made; together with the
// jest side that filled `/tmp`'s inode budget on 2026-10-03 and broke every `Bash` call on the machine with `ENOSPC`. Pointing `TMPDIR` at one root fixes
// the class instead of the sites — `os.tmpdir()` re-reads it per call — and removing the root removes everything.
//
// This is the jest mechanism in `test/helpers/tmp-root.ts` again, for the other runner; the reasoning (why a dead pid's root is swept and a live one never
// is) lives in that file's header. Keep the two in step.
//
// A launcher rather than a hook, because node's runner offers no portable place to run one: `--import` loads only in the per-file child processes, never in
// the runner's own (measured on 24.20 — each child claimed a root of its own and deleted it under its siblings), and `--test-global-setup` does not exist on
// the 22.x line `engines` still admits. The parent of the runner is the one process that sees the whole run start and end.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PREFIX = 'bm-nodetest-'

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: the process exists and is somebody else's — alive, so not ours to sweep.
    return err.code === 'EPERM'
  }
}

export function sweepDeadRoots(base) {
  for (const name of fs.readdirSync(base)) {
    if (!name.startsWith(PREFIX)) continue
    const pid = Number(name.slice(PREFIX.length).split('-')[0])
    if (Number.isInteger(pid) && pid > 0 && !alive(pid)) fs.rmSync(path.join(base, name), { recursive: true, force: true })
  }
}

// Node's default is one test file per core minus one, 15 on a 16-core machine, and unattended sessions run this suite beside each other's. Four at most, the
// same cap as `maxWorkers` in jest.config.ts; a machine with fewer cores keeps node's own default.
export function testConcurrency(cores = os.availableParallelism()) {
  return Math.min(4, Math.max(1, cores - 1))
}

// How long the whole run may take before the launcher stops it. The node half took about 4 minutes in CI on 2026-12-28, so 30 leaves room for a loaded
// machine and still ends well before the orchestrator's 60-minute verify limit. Read the way `verifyTimeoutMs` in `orchestrate.mjs` reads its own variable:
// a positive integer of milliseconds, anything else the default.
const RUN_TIMEOUT_MS = 30 * 60_000

export function runTimeoutMs(env = process.env) {
  const raw = Number(env.BM_NODETEST_TIMEOUT_MS)
  return Number.isInteger(raw) && raw > 0 ? raw : RUN_TIMEOUT_MS
}

// "30 min" for the shipped limit, "2000 ms" for a test's.
function formatLimit(ms) {
  return ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms} ms`
}

// The run is bounded on this spawn (#1057) because the runner's own `--test-timeout` does not bound it: that flag fails the TEST on time, but the test's file
// process stays alive on its open handle and the runner waits for the process. A file that passes and leaves a server listening never trips it at all.
//
// SIGTERM, where `runVerifyCommand` in `orchestrate.mjs` sends SIGKILL: node's runner handles SIGTERM by killing its test files and exiting, while a SIGKILL
// gives it no chance to and leaves those files running as orphans. Measured on 24.20 and 22.23. The runner answers that SIGTERM with an ordinary exit code
// and no signal, so `error.code` is the only field that tells a timeout from a red run.
function main(files) {
  const base = os.tmpdir()
  sweepDeadRoots(base)
  const root = fs.mkdtempSync(path.join(base, `${PREFIX}${process.pid}-`))
  const timeout = runTimeoutMs()
  try {
    const run = spawnSync(process.execPath, ['--test', `--test-concurrency=${testConcurrency()}`, ...files], {
      stdio: 'inherit',
      env: { ...process.env, TMPDIR: root, BM_NODETEST_TMP_ROOT: root },
      timeout,
      killSignal: 'SIGTERM',
    })
    if (run.error?.code === 'ETIMEDOUT') {
      const why = 'a test file never ended (an open handle, a child that never exits)'
      console.error(`test-tmpdir: node --test timed out after ${formatLimit(timeout)} and was stopped — ${why}`)
      return 1
    }
    if (run.error) console.error(`test-tmpdir: could not run node --test — ${run.error.message}`)
    return run.status ?? 1
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

// Twin of `isMain` in `skills/backlog/tools/backlog.mjs`, which carries the reasoning; `scripts/run-as-main.test.mjs` pins every copy.
function isMain(url) {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(url))
  } catch {
    return false
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2))
