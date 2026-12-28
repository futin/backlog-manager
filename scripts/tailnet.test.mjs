import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

import { CLI_CANDIDATES, listening, main, offArgs, readEnvVar, resolveWebPort, serveArgs, shownCli } from './tailnet.mjs';

// scripts/tailnet.mjs publishes the Vite dev server onto the tailnet, and the
// whole reason it exists rather than a hand-typed `tailscale serve` is that the
// port number must live in exactly one place. compose reads BM_WEB_PORT from
// .env; so does this script; nothing else knows the number. A literal typed
// into either side is the drift this suite exists to prevent — and the failure
// it produces is a 502 from Tailscale on the phone, which reads as a Tailscale
// problem rather than a config one, so it is worth catching here.
//
// Three parts. The pure helpers are imported and called directly. The argv
// parsing is driven as a CLI with `--dry-run`, which prints the command instead
// of running it — a test that reconfigured this machine's network to prove a
// string would be a worse test than no test. The real paths call `main` with a
// fake world, further down.
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'tailnet.mjs');

// The script's own environment, minus anything the ambient shell may have set.
// BM_WEB_PORT leaking in from the developer's own env would make the fallback
// cases pass or fail depending on whose machine ran them — and on this machine
// .env holds a non-default port, so that is not a hypothetical.
function run(args, env = {}) {
  const clean = { ...process.env };
  delete clean.BM_WEB_PORT;
  delete clean.BM_ENV_FILE;
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...clean, ...env } });
}

// An .env holding just the lines a case cares about.
function envFile(body) {
  const file = join(mkdtempSync(join(tmpdir(), 'bm-tailnet-')), '.env');
  writeFileSync(file, body);
  return file;
}

test('serves the port BM_WEB_PORT names, from the tailnet to loopback', () => {
  const { status, stdout } = run(['up', '--dry-run'], { BM_WEB_PORT: '5187' });

  assert.equal(status, 0);
  // The listen port and the target port are deliberately the same number on
  // two different addresses: tailscaled answers the tailnet address and
  // forwards to the loopback socket compose publishes. That symmetry is the
  // feature — one number per project, the same wherever you type it.
  assert.match(stdout, /serve --bg --http=5187 http:\/\/127\.0\.0\.1:5187/);
});

test('reads the port out of .env when the variable is not exported', () => {
  // How this actually runs: compose resolves ${BM_WEB_PORT} from .env, and
  // nobody exports it into their shell first. A script that only read the
  // environment would silently serve the default while the stack listened
  // somewhere else.
  const file = envFile('# comment\nBM_WEB_PORT=5199\nPORT=4322\n');
  const { status, stdout } = run(['up', '--dry-run'], { BM_ENV_FILE: file });

  assert.equal(status, 0);
  assert.match(stdout, /--http=5199 http:\/\/127\.0\.0\.1:5199/);
});

test('prefers an exported variable over the file, as compose does', () => {
  const file = envFile('BM_WEB_PORT=5199\n');
  const { stdout } = run(['up', '--dry-run'], { BM_ENV_FILE: file, BM_WEB_PORT: '5187' });

  assert.match(stdout, /--http=5187 http:\/\/127\.0\.0\.1:5187/);
});

test('falls back to the same default compose does', () => {
  const { status, stdout } = run(['up', '--dry-run'], { BM_ENV_FILE: envFile('') });

  assert.equal(status, 0);
  // Read out of the compose file, not typed a second time here: if the compose default moves alone, a clone with no .env serves a dead port.
  const compose = readFileSync(join(dirname(CLI), '..', 'docker-compose.yml'), 'utf8');
  const defaults = compose
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .flatMap((line) => [...line.matchAll(/\$\{BM_WEB_PORT:-(\d+)\}/g)].map((match) => match[1]));
  assert.ok(defaults.length > 0, 'docker-compose.yml no longer writes a BM_WEB_PORT default');
  for (const port of defaults) assert.ok(stdout.includes(`--http=${port} http://127.0.0.1:${port}`), `compose defaults to ${port}, the script printed ${stdout}`);
});

test('tears down the same port it brought up', () => {
  const { status, stdout } = run(['down', '--dry-run'], { BM_WEB_PORT: '5187' });

  assert.equal(status, 0);
  assert.match(stdout, /serve --http=5187 off/);
});

test('refuses a port that is not a port', () => {
  // A typo'd .env would otherwise reach the tailscale CLI as an argument and
  // fail there, with an error about flags rather than about the port.
  for (const bad of ['not-a-number', '0', '70000', '-1']) {
    const { status, stderr } = run(['up', '--dry-run'], { BM_WEB_PORT: bad });
    assert.notEqual(status, 0);
    assert.match(stderr, /port/i);
  }
});

test('rejects an unknown subcommand instead of guessing', () => {
  const { status, stderr } = run(['sideways'], { BM_WEB_PORT: '5187' });

  assert.notEqual(status, 0);
  assert.match(stderr, /sideways/);
});

test('defaults to up, so `pnpm run tailnet` with no argument publishes', () => {
  const { status, stdout } = run(['--dry-run'], { BM_WEB_PORT: '5187' });

  assert.equal(status, 0);
  assert.match(stdout, /serve --bg --http=5187/);
});

test('drops the bare -- pnpm forwards, rather than reading it as the command', () => {
  // `pnpm run tailnet -- --dry-run` is how a flag reaches the script through
  // pnpm, and the separator arrives as its own argv entry. Reading it as the
  // subcommand made the documented invocation exit 2.
  const { status, stdout } = run(['--', '--dry-run'], { BM_WEB_PORT: '5187' });

  assert.equal(status, 0);
  assert.match(stdout, /serve --bg --http=5187/);
});

test('readEnvVar ignores comments, blank lines and other keys', () => {
  const file = envFile('\n# BM_WEB_PORT=1111\nBM_API_PORT=4322\nBM_WEB_PORT="5199"\n');

  assert.equal(readEnvVar(file, 'BM_WEB_PORT'), '5199');
  assert.equal(readEnvVar(file, 'BM_MISSING'), undefined);
  // A file that is not there is not an error: .env is gitignored and a fresh
  // clone has none, which is precisely when the compose default has to apply.
  assert.equal(readEnvVar(join(tmpdir(), 'bm-tailnet-absent', '.env'), 'BM_WEB_PORT'), undefined);
});

// #720: compose reads `BM_WEB_PORT=5180 # web` as 5180 and binds it, so this reader has to agree or `pnpm run tailnet` refuses a file compose accepted.
// Compose's dialect: an unquoted value ends at whitespace + `#`; a quoted value ends at its closing quote, whatever follows. A `#` glued to the value is
// part of it in compose too, so `5180#web` must still fail loudly rather than read as 5180.
test('readEnvVar honours an inline comment and a quoted value the way compose does', () => {
  const read = (line) => readEnvVar(envFile(`${line}\n`), 'BM_WEB_PORT');

  assert.equal(read('BM_WEB_PORT=5180 # web'), '5180');
  assert.equal(read('BM_WEB_PORT="5180" # x'), '5180');
  assert.equal(read("BM_WEB_PORT='5180'"), '5180');
  assert.equal(read('BM_WEB_PORT=5180\t# tab'), '5180');
  assert.equal(read('BM_WEB_PORT=5180#web'), '5180#web');

  assert.equal(resolveWebPort({ BM_ENV_FILE: envFile('BM_WEB_PORT=5180 # web\n') }), 5180);
  assert.throws(() => resolveWebPort({ BM_ENV_FILE: envFile('BM_WEB_PORT=5180#web\n') }), /BM_WEB_PORT is not a usable port/);
});

// #1029: compose's `${BM_WEB_PORT:-5177}` takes the default for an EMPTY value too, and of a repeated key it keeps the last. Every expected port below is what
// `docker compose config` publishes for the same input.
test('resolveWebPort takes the default for an empty value, as compose does', () => {
  const port = (body, env = {}) => resolveWebPort({ BM_ENV_FILE: envFile(body), ...env });

  assert.equal(port('BM_WEB_PORT=\n'), 5177);
  assert.equal(port('BM_WEB_PORT=""\n'), 5177);
  // Exported but empty still beats the file, so the answer is the default and never the file's 5187.
  assert.equal(port('BM_WEB_PORT=5187\n', { BM_WEB_PORT: '' }), 5177);
  // Empty is the only value the default replaces: one that is not a port is still refused.
  assert.throws(() => port('BM_WEB_PORT=abc\n'), /BM_WEB_PORT is not a usable port: "abc"/);
});

test('a repeated BM_WEB_PORT key resolves to its last line, as compose does', () => {
  const port = (body) => resolveWebPort({ BM_ENV_FILE: envFile(body) });

  assert.equal(port('BM_WEB_PORT=5177\nBM_WEB_PORT=5187\n'), 5187);
  assert.equal(port('BM_WEB_PORT=5187\nBM_WEB_PORT=\n'), 5177);
});

test('resolveWebPort returns a number, and the args builders agree on it', () => {
  const port = resolveWebPort({ BM_WEB_PORT: '5187', BM_ENV_FILE: envFile('') });

  assert.equal(port, 5187);
  // Both sides of the registration, and its undo, read the one number: `off`
  // takes the listener's port, so a mismatch here would leave a serve up that
  // `pnpm run tailnet down` could never remove.
  assert.deepEqual(serveArgs(port), ['serve', '--bg', '--http=5187', 'http://127.0.0.1:5187']);
  assert.deepEqual(offArgs(port), ['serve', '--http=5187', 'off']);
});

test('finds the Windows-side CLI under WSL, after every native one, and prints its path quoted', () => {
  const windows = '/mnt/c/Program Files/Tailscale/tailscale.exe';

  assert.equal(CLI_CANDIDATES.at(-1), windows);
  assert.equal(shownCli(windows), `"${windows}"`);
  assert.equal(shownCli('/usr/bin/tailscale'), '/usr/bin/tailscale');
  assert.equal(shownCli(undefined), 'tailscale');
});

// The real `up`, `down` and `status`, called in this process with a fake world: `run` records every CLI call and answers as told, `isListening` is told what to
// say, and the output is captured. Neither the real tailscale nor a port is ever touched. `find` is how the fake CLI gets in, and `cli: undefined` is a machine
// without one.
const FAKE_CLI = '/fake/tailscale';

async function runMain(args, { port = 5177, listening: alive = true, serve = { status: 0 }, statusJson = { status: 0, stdout: '{}' }, ...world } = {}) {
  const calls = [];
  const out = { stdout: '', stderr: '' };
  const sink = (name) => ({ write: (text) => (out[name] += text) });
  const cli = 'cli' in world ? world.cli : FAKE_CLI;
  const status = await main(args, {
    find: () => cli,
    run: (file, argv) => {
      assert.equal(file, FAKE_CLI);
      calls.push(argv);
      return argv.join(' ') === 'status --json' ? statusJson : serve;
    },
    isListening: async (asked) => {
      assert.equal(asked, port);
      return alive;
    },
    stdout: sink('stdout'),
    stderr: sink('stderr'),
    env: { BM_WEB_PORT: String(port) }
  });
  return { status, calls, ...out };
}

const statusAnswer = (self) => ({ status: 0, stdout: JSON.stringify({ Self: self }) });

// Read from what a refused serve PRINTS, section by section: the script's source holds every one of these strings whether or not the message does. Both
// remedies have to be present because the failure this hit on a fresh WSL node was the single word `Logged out.`, and a message offering only `--operator`
// sends you after a permission problem you do not have; `tailscale status` is what tells the two apart.
function assertRemedies(stderr, port) {
  assert.ok(stderr.includes(`tailscale refused to serve port ${port}.`), stderr);
  const section = (from, to) => stderr.slice(stderr.indexOf(from), stderr.indexOf(to));
  const loggedOut = section('If it said `Logged out.`', 'If it complained about access');
  const access = section('If it complained about access', 'If it complained about the port');
  for (const remedy of ['tailscale status', 'sudo tailscale set --operator=$USER', 'tailscale up']) {
    assert.ok(loggedOut.includes(remedy), `the logged-out section lost its ${remedy} remedy:\n${stderr}`);
  }
  assert.ok(access.includes('sudo tailscale set --operator=$USER'), `the access section lost its remedy:\n${stderr}`);
}

test('up registers the serve and prints the MagicDNS URL, without its trailing dot', async () => {
  const statusJson = statusAnswer({ DNSName: 'box.tail1.ts.net.', TailscaleIPs: ['100.64.0.1'] });
  const { status, stdout, stderr, calls } = await runMain(['up'], { statusJson });

  assert.equal(status, 0, stderr);
  assert.deepEqual(calls, [serveArgs(5177), ['status', '--json']]);
  assert.ok(stdout.includes('serving http://box.tail1.ts.net:5177 to your tailnet'), stdout);
  assert.doesNotMatch(stdout, /warning/);
  assert.equal(stderr, '');
});

test('up falls back to the tailnet IP without MagicDNS, and to a placeholder when the status read fails', async () => {
  const byIp = await runMain(['up'], { statusJson: statusAnswer({ TailscaleIPs: ['100.64.0.1'] }) });
  assert.equal(byIp.status, 0);
  assert.ok(byIp.stdout.includes('serving http://100.64.0.1:5177 '), byIp.stdout);

  for (const statusJson of [
    { ...statusAnswer({ DNSName: 'ignored.' }), status: 1 },
    { status: 0, stdout: 'not json' }
  ]) {
    const { status, stdout } = await runMain(['up'], { statusJson });
    assert.equal(status, 0);
    assert.ok(stdout.includes('serving http://<this-machine>.<your-tailnet>.ts.net:5177 '), stdout);
  }
});

test('up warns when nothing is listening on the port, and still registers it', async () => {
  const { status, stdout, calls } = await runMain(['up'], { listening: false });

  assert.equal(status, 0);
  assert.match(stdout, /^warning: nothing is listening on 127\.0\.0\.1:5177 .*`pnpm run docker:up`/);
  assert.deepEqual(calls[0], serveArgs(5177));
});

test('a refused serve passes the exit code on, prints the remedies and claims nothing is served', async () => {
  const { status, stdout, stderr, calls } = await runMain(['up'], { serve: { status: 3 } });

  assert.equal(status, 3);
  assertRemedies(stderr, 5177);
  assert.doesNotMatch(stdout, /serving/);
  assert.deepEqual(calls, [serveArgs(5177)]);
});

test('a CLI that never exited by itself (killed, or not startable) is an exit 1, never a success', async () => {
  for (const command of ['up', 'down']) {
    const { status, stderr } = await runMain([command], { serve: { status: null } });
    assert.equal(status, 1, command);
    assertRemedies(stderr, 5177);
  }
});

test('down unregisters the same port, and passes a refusal on', async () => {
  const ok = await runMain(['down']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(ok.calls, [offArgs(5177)]);
  assert.equal(ok.stderr, '');

  // Another port than the default, so a `main` that ignored the injected `env` cannot pass here.
  const refused = await runMain(['down'], { port: 5199, serve: { status: 2 } });
  assert.equal(refused.status, 2);
  assert.deepEqual(refused.calls, [offArgs(5199)]);
  assertRemedies(refused.stderr, 5199);
});

test('status asks the CLI and says whether the port has anything behind it', async () => {
  for (const [alive, verdict] of [
    [true, 'listening'],
    [false, 'nothing there']
  ]) {
    const { status, stdout, calls } = await runMain(['status'], { listening: alive });
    assert.equal(status, 0);
    assert.deepEqual(calls, [['serve', 'status']]);
    assert.ok(stdout.includes(`127.0.0.1:5177: ${verdict}\n`), stdout);
  }
});

test('without a CLI every command exits 2, says where it looked and runs nothing; --dry-run still works', async () => {
  for (const command of ['up', 'down', 'status']) {
    const { status, stderr, calls } = await runMain([command], { cli: undefined });
    assert.equal(status, 2, command);
    assert.match(stderr, /tailscale CLI not found/);
    for (const path of CLI_CANDIDATES) assert.ok(stderr.includes(`  ${path}\n`), `${command} does not list ${path}:\n${stderr}`);
    assert.deepEqual(calls, []);
  }

  const dry = await runMain(['up', '--dry-run'], { cli: undefined });
  assert.equal(dry.status, 0);
  assert.equal(dry.stdout, `tailscale ${serveArgs(5177).join(' ')}\n`);
  assert.deepEqual(dry.calls, []);
});

test('listening is true for an open loopback port and false once it has closed', async () => {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    assert.equal(await listening(port), true);
  } finally {
    await new Promise((done) => server.close(done));
  }
  assert.equal(await listening(port), false);
});

// The cases above replace `run`, `isListening` and the streams, so this one leaves all of them at their defaults: a child process, a CLI that is a shell script,
// and a port this test opened. CLI_CANDIDATES is emptied first, so a `main` that ignored the injected `find` would find no CLI rather than this machine's real
// tailscale.
const DRIVER = `
const { CLI_CANDIDATES, main } = await import(process.env.FAKE_SCRIPT);
CLI_CANDIDATES.length = 0;
process.exitCode = await main(['up'], { find: () => process.env.FAKE_CLI });
`;

test('up spawns the CLI it found, shows the output of its own and probes the real port', async (t) => {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const { port } = server.address();
  const cli = join(mkdtempSync(join(tmpdir(), 'bm-tailnet-fake-')), 'tailscale');
  writeFileSync(cli, `#!/bin/sh\nif [ "$1" = status ]; then echo '{"Self":{"DNSName":"box.tail1.ts.net."}}'; else echo "fake: $*"; fi\n`);
  chmodSync(cli, 0o755);
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', DRIVER], {
    encoding: 'utf8',
    env: { ...process.env, BM_WEB_PORT: String(port), FAKE_SCRIPT: pathToFileURL(CLI).href, FAKE_CLI: cli }
  });

  assert.equal(status, 0, stderr);
  assert.ok(stdout.includes(`fake: ${serveArgs(port).join(' ')}\n`), stdout);
  assert.ok(stdout.includes(`serving http://box.tail1.ts.net:${port} to your tailnet`), stdout);
  assert.doesNotMatch(stdout, /warning/);
});

test('hardcodes no port of its own', () => {
  // The one invariant worth asserting against the source text: any literal
  // port in here is a second place the number lives.
  const source = readFileSync(CLI, 'utf8');
  const code = source
    .split('\n')
    .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
    .join('\n');

  // 5177 appears exactly once, as DEFAULT_WEB_PORT — the compose default.
  assert.equal(code.match(/\b5177\b/g).length, 1);
  // And the number this machine's own .env happens to hold is not in here at
  // all: a developer's local port is never the script's business.
  assert.equal(code.match(/\b5187\b/), null);
  // Nor is the API port: this script publishes the web port and only that one.
  assert.equal(code.match(/\b4322\b/), null);
});
