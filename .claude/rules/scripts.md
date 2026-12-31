---
paths: ["scripts/**", "package.json", "pnpm-workspace.yaml", "docker-compose*.yml"]
---

# Rules scoped to these paths — CLAUDE.md repeats only the cross-cutting ones' headlines; a reason is at the enforcing code or in docs/subsystems/invariants.md

- **The tailnet serve is a script, and its port is read where compose reads it.** `scripts/tailnet.mjs` is the one sanctioned way past the loopback bind
  (`security.md`). Resolve `BM_WEB_PORT` as compose does (an exported value beats `.env` even when empty, empty takes the default, last repeated line wins),
  serve that same number over plain HTTP, never `funnel` or `--set-path`, and write `5177` once (`scripts/tailnet.test.mjs`).
- **`pnpm test` is the union of BOTH runners** — `scripts/test-all.mjs` runs `test:jest` then `test:skills`, always both, and exits `1` if either failed. Never
  "simplify" `test` to bare jest, which cannot reach the skill tools' suites. Those two scripts stay the single copy of what each runs. Failed jest suites rerun
  once, and a green rerun passes, reported as `flaky:` (`scripts/jest-rerun.mjs`); `scripts/test-tmpdir.mjs` bounds the node half.
- **The compose `mongo` service is a one-member replica set, published on loopback only, and `server` never waits for it** (`depends_on` is `service_started`).
  Why: [invariants.md](docs/subsystems/invariants.md#the-state-store-is-mongodb-and-the-server-boots-without-it)
- **`allowBuilds` in `pnpm-workspace.yaml` names every dependency that has an install script**, `true` to run it or `false` to skip it; an unnamed one fails the
  install.
