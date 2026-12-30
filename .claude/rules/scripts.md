---
paths: ["scripts/**", "package.json", "pnpm-workspace.yaml", "docker-compose*.yml"]
---

# Rules scoped to these paths, mechanism included — CLAUDE.md repeats only the cross-cutting ones' headlines; the reasoning is in docs/subsystems/invariants.md

- **The tailnet serve is a script, and its port is read where compose reads it.** `scripts/tailnet.mjs` (`pnpm run tailnet`, `up`/`status`/`down`) is the one
  sanctioned way past the loopback bind (`security.md`); it resolves `BM_WEB_PORT` the way compose does — exported variable over `.env`
  over the compose default, an empty value taking the default (an exported empty one too) and a repeated key its last line (#1029) — because
  a hand-typed `tailscale serve` stores a second copy of the port inside tailscaled, which drifts and surfaces as a bare 502 on the phone. The tailnet port and
  the loopback port are always the same number (which is why HTTPS serve is out: `--https` takes only 443/8443/10000); plain HTTP is deliberate and rides inside
  WireGuard; `funnel` and `--set-path` are never used. `5177` appears once in the script, asserted against its source text by `scripts/tailnet.test.mjs`. Why:
  [invariants.md](docs/subsystems/invariants.md#the-tailnet-serve-is-a-script-and-its-port-is-read-where-compose-reads-it)
- **`pnpm test` is the union of BOTH runners** — `scripts/test-all.mjs` runs `test:jest` and then `test:skills`, always both, and exits `1` if either failed. Do
  not "simplify" `test` back to bare jest: jest's `testMatch` can never reach `skills/*/tools/*.test.mjs`, the whole of this repo's single-writer tooling. The
  two named scripts stay the single copy of what each runner runs; neither runner short-circuits the other; the script has no test of its own on purpose. A
  red jest run reruns only the suites its `--json` report names as failed, once, through `scripts/jest-rerun.mjs` (tested by `scripts/jest-rerun.test.mjs`
  with a fake spawn); a green rerun passes the jest half and prints a `flaky:` line (a `::warning::` in CI), and no report, no failed suite or an
  interrupted run means no rerun. The node half is bounded on the launcher's own spawn (`scripts/test-tmpdir.mjs`, 30 minutes, `BM_NODETEST_TIMEOUT_MS`), with
  SIGTERM so the runner kills its files, because `--test-timeout` does not end a file that never exits. Why:
  [invariants.md](docs/subsystems/invariants.md#pnpm-test-is-the-union-of-both-runners)
- **The compose `mongo` service is a one-member replica set, published on loopback only, and `server` never waits for it** (`depends_on` is `service_started`).
  Why: [invariants.md](docs/subsystems/invariants.md#the-state-store-is-mongodb-and-the-server-boots-without-it)
- **`allowBuilds` in `pnpm-workspace.yaml` names every dependency that has an install script**, `true` to run it or `false` to skip it; an unnamed one fails the install.
