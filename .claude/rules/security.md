---
paths: ["server/src/*.ts", "vite.config.ts", "vite.settings.ts", "docker-compose.yml", "server/src/jira/env.util.ts", "server/src/jira/refs.util.ts", "server/src/hub/**", "server/src/gitlab/**"]
---

# Rules scoped to these paths: what to do and the file that enforces it — the reason is at that code, or in docs/subsystems/invariants.md for a linked rule

- **Both processes bind `127.0.0.1` by default; loopback is the access control** (nothing has auth). `BM_BIND` is the single knob; compose sets `0.0.0.0`,
  where the loopback publish is the boundary. A bind does not stop a page in this machine's own browser. Pinned by `test/guards/vite-proxy.test.ts` and
  `test/guards/server-bind.test.ts`, which reads `server/src/main.ts`'s source.
- **Every route is gated by a Host allowlist, because a bind is no defence against DNS rebinding** (bug-22). `isAllowedHost` (`server/src/allowed-hosts.ts`)
  answers to any IP literal, `localhost`, `.ts.net` and `BM_ALLOWED_HOSTS` only, and refuses an absent or empty `Host`. It judges the hostname, never the port,
  and reads `BM_ALLOWED_HOSTS` from the environment per request, never cached.
  `applySecurityMiddleware` registers it before the CSP's headers, for every route and not the POSTs alone. The origin guard adds no copy of the list.
- **The server never writes git: every git call it makes is a read, and fetch, worktree add/remove and checkout are the session's.** Every command `runGit` is
  handed is a read. Nothing under `server/src` fetches, adds or removes a worktree, checks out, commits, merges or pushes: those are the session's (`jira.mjs
  worktree`, `orchestrate.mjs`, or a person), and the board's Remove only copies the command. Under compose both project roots are `:ro`; a host-run API has no
  such net. Why:
  [invariants.md](docs/subsystems/invariants.md#the-server-never-writes-git)
- **Every agents POST is guarded by content-type and origin** (`server/src/origin.guard.ts`), where loopback is not the access control. Every POST but `hub/`'s
  carries `SameOriginPostGuard`; `hub/` declares no action and needs the guard the day it does. `test/agents/agents-origin-guard.test.ts`'s `GUARDED` list,
  never a count in prose, names the guarded set, and a guarded POST not on it is pinned in its own route suite. Absent `Origin` stays allowed; host and port are
  compared, not the scheme. No `enableCors`.
- **Container mounts land on host paths, read-only**, because the registry stores absolute host paths — and so does the Jira settings' repository mapping (in MongoDB), whose mapped repos get a
  second root, `BM_JIRA_REPO_ROOT`. Compose passes both roots as `BM_REPO_ROOTS`, so the server can tell a path outside every mount from a missing one.
- **Editing `vite.config.ts` or `vite.settings.ts` needs `docker compose restart client`.**
- **`hub/` serves four read-only Lookout widgets at `/api/hub/widgets` via `lookout-widgets`, and no actions.**
- **Mongo is unauthenticated and loopback-only.** The compose `mongo` service publishes `127.0.0.1:${BM_MONGO_PORT:-27018}` and nothing wider, holds no secrets (tokens
  stay in `.env`), and is never published by `pnpm run tailnet`. `test/guards/compose-env.test.ts` pins the `mongo` service's `ports:` entry to `127.0.0.1`.
