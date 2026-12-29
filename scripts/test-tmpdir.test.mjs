import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { runTimeoutMs, sweepDeadRoots, testConcurrency } from './test-tmpdir.mjs'

// #243, node-runner half: `test:skills` runs through scripts/test-tmpdir.mjs, which points TMPDIR at one root for the run and removes it afterwards. These
// cases guard that the redirect reaches a test file, that the sweep only takes dead runs' roots, and that the launcher leaves nothing behind.
const LAUNCHER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-tmpdir.mjs')

test('a test file under test:skills sees a bm-nodetest-<pid>- root as its tmpdir', () => {
  assert.match(path.basename(os.tmpdir()), /^bm-nodetest-\d+-/)
  assert.equal(process.env.BM_NODETEST_TMP_ROOT, os.tmpdir())
})

test('sweepDeadRoots removes a dead pid root and keeps a live one and an unrelated dir', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'))
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  for (const name of [`bm-nodetest-${dead}-a`, `bm-nodetest-${process.pid}-b`, 'bm-registry-c']) fs.mkdirSync(path.join(base, name))
  sweepDeadRoots(base)
  assert.deepEqual(fs.readdirSync(base).sort(), [`bm-nodetest-${process.pid}-b`, 'bm-registry-c'])
})

test('testConcurrency is four at most, and cores minus one below that', () => {
  assert.deepEqual([16, 5, 4, 2, 1].map(testConcurrency), [4, 4, 3, 1, 1])
})

// Without NODE_TEST_CONTEXT: this file itself runs as a node:test child, and an inherited value makes the nested runner speak the parent protocol on stdout
// instead of printing the probe's line.
const { NODE_TEST_CONTEXT, ...cleanEnv } = process.env

test('the launcher runs the files under its root, passes the exit code through, and removes the root afterwards', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-'))
  const file = path.join(work, 'probe.test.mjs')
  fs.writeFileSync(
    file,
    "import { test } from 'node:test'\nimport fs from 'node:fs'\nimport os from 'node:os'\nimport path from 'node:path'\n" +
      "test('p', () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-alpha-')); console.log('MADE=' + d); if (process.env.PROBE_FAIL) throw new Error('x') })\n"
  )
  const ok = spawnSync(process.execPath, [LAUNCHER, file], { encoding: 'utf8', env: { ...cleanEnv, TMPDIR: work } })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  const made = /MADE=(\S+)/.exec(ok.stdout)[1]
  assert.match(path.basename(path.dirname(made)), /^bm-nodetest-\d+-/)
  assert.equal(path.dirname(path.dirname(made)), work)
  assert.equal(fs.existsSync(path.dirname(made)), false)
  const bad = spawnSync(process.execPath, [LAUNCHER, file], { encoding: 'utf8', env: { ...cleanEnv, TMPDIR: work, PROBE_FAIL: '1' } })
  assert.notEqual(bad.status, 0)
  assert.deepEqual(fs.readdirSync(work), ['probe.test.mjs'])
})

// #346: the run-as-main guard once compared argv[1] with `new URL(import.meta.url).pathname`, which stays percent-encoded — so from a checkout whose path
// held a space or a non-ASCII character the launcher never called main(), spawned no `node --test`, and exited 0: `test:skills` and the node half of
// `pnpm test` reported PASS having run nothing. The launcher has no relative imports, so a copy of it runs standalone from such a directory. The passing
// probe must exit 0 AND name its test, so this case cannot pass merely because the launcher crashed; the failing probe must exit non-zero.
test('the launcher runs its files from a directory whose path holds a space and a non-ASCII character', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-'))
  const dir = path.join(work, 'dir with space é')
  fs.mkdirSync(dir)
  const copy = path.join(dir, 'test-tmpdir.mjs')
  fs.copyFileSync(LAUNCHER, copy)
  const file = path.join(dir, 'probe.test.mjs')
  fs.writeFileSync(file, "import { test } from 'node:test'\ntest('probe-under-space', () => { if (process.env.PROBE_FAIL) throw new Error('x') })\n")
  const ok = spawnSync(process.execPath, [copy, file], { encoding: 'utf8', env: { ...cleanEnv, TMPDIR: work } })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /probe-under-space/)
  const bad = spawnSync(process.execPath, [copy, file], { encoding: 'utf8', env: { ...cleanEnv, TMPDIR: work, PROBE_FAIL: '1' } })
  assert.notEqual(bad.status, 0, bad.stdout + bad.stderr)
  assert.match(bad.stdout, /probe-under-space/)
})

// The two calls main() makes besides the redirect, seen from outside: a dead run's root seeded under the launcher's TMPDIR is gone afterwards, and the runner
// the test file was spawned by carries the capped concurrency flag. The probe reads that off its parent's command line, the one place it always appears.
test('the launcher sweeps dead roots and caps how many files run at once', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-'))
  const dead = spawnSync(process.execPath, ['-e', '']).pid
  fs.mkdirSync(path.join(work, `bm-nodetest-${dead}-seed`))
  const file = path.join(work, 'probe.test.mjs')
  fs.writeFileSync(
    file,
    "import { test } from 'node:test'\nimport { execFileSync } from 'node:child_process'\n" +
      "test('p', () => { console.log('PARENT=' + execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(process.ppid)], { encoding: 'utf8' })) })\n"
  )
  const ok = spawnSync(process.execPath, [LAUNCHER, file], { encoding: 'utf8', env: { ...cleanEnv, TMPDIR: work } })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, new RegExp(`PARENT=.*--test-concurrency=${testConcurrency()}(\\s|$)`, 'm'))
  assert.deepEqual(fs.readdirSync(work), ['probe.test.mjs'])
})

// `spawnSync` answers `status: null` both for a runner a signal killed (the kernel's out-of-memory kill is a SIGKILL) and for one that never started. An exit
// code of `null` is 0 to node, so without the launcher's fallback either would report a suite that did not finish as passed. The probe kills its own parent,
// which is the `node --test` process; the second launcher is told its node binary is a path that does not exist.
test('the launcher exits 1 when the runner is killed by a signal or cannot be started', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-'))
  const file = path.join(work, 'probe.test.mjs')
  fs.writeFileSync(file, "process.kill(process.ppid, 'SIGKILL')\n")
  const env = { ...cleanEnv, TMPDIR: work }
  const killed = spawnSync(process.execPath, [LAUNCHER, file], { encoding: 'utf8', env })
  assert.deepEqual([killed.status, killed.signal], [1, null], killed.stdout + killed.stderr)
  assert.doesNotMatch(killed.stderr, /could not run node --test/)

  const noNode = `data:text/javascript,process.execPath=${JSON.stringify(path.join(work, 'no-such-node'))}`
  const unstarted = spawnSync(process.execPath, ['--import', noNode, LAUNCHER, file], { encoding: 'utf8', env })
  assert.deepEqual([unstarted.status, unstarted.signal], [1, null], unstarted.stdout + unstarted.stderr)
  assert.match(unstarted.stderr, /could not run node --test — .*ENOENT/)
  assert.deepEqual(fs.readdirSync(work), ['probe.test.mjs'])
})

test('runTimeoutMs is 30 minutes, or BM_NODETEST_TIMEOUT_MS when that is a positive integer', () => {
  assert.equal(runTimeoutMs({}), 1_800_000)
  assert.equal(runTimeoutMs({ BM_NODETEST_TIMEOUT_MS: '2000' }), 2000)
  for (const raw of ['', '0', '-5', '1.5', 'soon']) assert.equal(runTimeoutMs({ BM_NODETEST_TIMEOUT_MS: raw }), 1_800_000, JSON.stringify(raw))
})

// A test file that never ends: node's runner waits for the file's process, not for its tests, so an open handle holds the whole run (#1057). The outer
// `timeout` is what makes a regression fail this suite instead of hanging it.
function launchHung(source, limitMs) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-'))
  const file = path.join(work, 'probe.test.mjs')
  fs.writeFileSync(file, source)
  const env = { ...cleanEnv, TMPDIR: work, BM_NODETEST_TIMEOUT_MS: String(limitMs) }
  const run = spawnSync(process.execPath, [LAUNCHER, file], { encoding: 'utf8', env, timeout: 20_000, killSignal: 'SIGKILL' })
  assert.deepEqual([run.status, run.signal], [1, null], run.stdout + run.stderr)
  assert.ok(run.stderr.includes(`test-tmpdir: node --test timed out after ${limitMs} ms and was stopped`), run.stderr)
  assert.doesNotMatch(run.stderr, /could not run node --test/)
  assert.deepEqual(fs.readdirSync(work), ['probe.test.mjs'])
}

test('the launcher stops a run whose test file passes but leaves a server open', () => {
  launchHung("import net from 'node:net'\nimport { test } from 'node:test'\ntest('leaves a server', () => { net.createServer().listen(0) })\n", 2000)
})

// The limit is longer than the case above on purpose: the probe has to have started, and written its pid, before the limit strikes on a loaded machine.
test('the launcher stops a run whose test never settles, and leaves no test-file process behind', async () => {
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pid-')), 'pid')
  launchHung(
    "import fs from 'node:fs'\nimport net from 'node:net'\nimport { test } from 'node:test'\n" +
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))\n` +
      "test('never settles', async () => { net.createServer().listen(0); await new Promise(() => {}) })\n",
    5000
  )
  const pid = Number(fs.readFileSync(pidFile, 'utf8'))
  const gone = () => {
    try {
      process.kill(pid, 0)
      return false
    } catch (err) {
      return err.code === 'ESRCH'
    }
  }
  // Polled: the runner signals its files and exits, so the last of the file's own teardown can land just after the launcher returns.
  for (let i = 0; i < 50 && !gone(); i++) await new Promise((resolve) => setTimeout(resolve, 100))
  const survived = !gone()
  if (survived) process.kill(pid, 'SIGKILL')
  assert.equal(survived, false, `the test-file process ${pid} outlived the launcher`)
})
