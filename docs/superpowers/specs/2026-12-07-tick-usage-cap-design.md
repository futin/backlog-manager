# Tick usage cap — design

Date: 2026-12-07. Size: a small feature. Approved in conversation; this is the short design doc.

## Intent

A scheduled backlog tick should leave headroom in the Claude **five-hour** usage window for the user's own interactive sessions. Today the tick stops only once
the limit has already been hit: step 3c of `tick.mjs decide` reads `<orchHome>/usage-hold.json`, which the orchestrator writes after a session died on the
limit. Nothing stops a tick at 95 %, so ticks keep spending the window the user wants for their own work.

The ask: a "max usage" threshold for ticks, like the threshold Settings › Dashboards already has — over it, the tick is blocked.

## Goals

- A tick whose machine is at or over the cap on the five-hour window does no work, and says why.
- The cap is per job when the schedule's prompt says so, and a machine default otherwise — the same shape `--max-prs` / `--max-plans` already have.
- A blocked tick costs no session: the check rides `decide`, which the dashboard's routine `when:` gate already runs as `decide --peek` before spawning one.

## Non-goals

- The weekly window. It keeps today's behaviour: the existing hold stops ticks at 100 %. The cap is about headroom for the next few hours, not pacing the week.
- Orchestrator runs and the watchdog. The server's `UsageHoldService` hold is NOT changed; folding the threshold into it would block far more than ticks.
- Reusing the Dashboards `threshold` (default 80, `dashboards.json`). That one steers which machine is suggested; this one blocks. Separate settings so
  changing one never silently changes the other.
- Remote machines. The tick runs on this machine and spends this machine's account, so only the HOME dashboard's meter counts.

## Anti-goals

- A dashboard outage, a stopped stack or a stale reading must never stop every tick. No fresh reading = the tick runs (fail open); the 100 % hold still
  catches a real limit hit.
- A blocked tick must never count against the breaker or take the lock.

## Approaches

| | How the figure reaches the tick | Trade-off |
| --- | --- | --- |
| **A. Flag + setting, home-meter read route, compare in `tick.mjs` (picked)** | `GET /api/dashboards/usage` returns the home meter; `decide` compares it with `--max-usage` / `tick.json` | One cheap home-only call; the threshold can come from the prompt, so the CLI must compare |
| B. Server-side gate route | `GET /api/ticks/usage-gate` compares meter vs `tick.json` and answers `blocked` | Comparison in one place, but cannot honour a per-job flag from the prompt |
| C. `tick.mjs` reads `GET /api/dashboards/machines` | Existing route, no new one | Probes EVERY dashboard (remote too) on every tick, including the pre-spawn gate |
| D. Fold into `UsageHoldService`'s hold | Threshold becomes part of the machine hold | Dropped: that hold also gates orchestrator runs and the watchdog |

The user first asked whether the check could ride the prompt and be run by the session or dashboard before work starts. It does: the flag is in the prompt and
the pre-spawn gate runs `decide`. A Claude session cannot read its own usage percentage, though — the figure only exists in the dashboard's meter, which this
server already reads — so one API read is still needed. That turned B into A.

## Design (decided)

1. **Threshold.** `tick.mjs decide --max-usage N`, an integer 1–100. When omitted, `tick.json`'s `maxUsage`; when that is absent or `null`, the cap is OFF and
   the tick behaves exactly as today. Default: off.
2. **Setting.** `maxUsage` in `settings/tick.json`, read by both readers of that file (`tick-breaker.mjs` in the skill, `tick-breaker.util.ts` on the server —
   twins). A hand-edited out-of-range value is clamped to 1–100 the way `maxPrs` / `maxPlans` are; a non-number reads as off. `POST /api/ticks/config` accepts
   `maxUsage` as an integer 1–100 or `null` (clears it); anything else is a 400. Shown and edited on the Ticks card in Settings › Backlog tick beside Max PRs /
   Max plans, empty meaning off.
3. **Reading.** New read route `GET /api/dashboards/usage`, in `agents/dashboards/` (the module that already makes dashboard calls). It answers the HOME
   dashboard's five-hour window only: `{ fiveHour: { pct, resetsAt }, fetchedAt }`, or `null` when the home dashboard is switched off, its health is not
   `enabled && reachable`, it sent no usage, or the reading is older than `USAGE_FRESH_MS`. It reads in `UsageHoldService.readMeter`'s order (health budget
   first, then `UsageService` and its 60 s cache) and never throws — every failure is `null`.
4. **Gate 3d** in `decide`, right after 3c (the 100 % hold), only when a cap is in force. A cap in force with `fiveHour.pct >= cap` →
   `idle` with reason `held: five-hour usage <pct>% ≥ <cap>%` plus ` until <resetsAt>` when known. Like 3c: `idle`, no lock, nothing recorded, so it never
   trips the breaker. With no cap in force the route is not called at all.
5. **No reading → run.** Stack down, a route error or timeout, or a `null` answer: the gate passes. This applies to files projects whose stack is down as well.
6. **The pre-spawn gate.** `decide --peek` exits 10 on `idle`, so a blocked tick starts no session. The schedule's `when:` gate must carry the same
   `--max-usage` flag as the job's prompt, as it already must for the other decide flags.
7. **Docs.** `skills/backlog-tick/SKILL.md`'s `idle` list and usage line, `tick.mjs`'s header and `USAGE` text, the tick and API subsystem docs, and the Ticks
   card's hint.

## Constraints

- `tick.mjs` imports nothing from `server/`, `shared/` or another skill: the freshness and clamp rules it needs are twins with a comment naming the original.
- Every server route stays under `/api`; the new route is a read, needs no same-origin POST guard, and adds no outbound call outside `agents/`.
- Editing `skills/` takes effect only after commit, push and `pnpm run plugin:sync`.
- Read before editing: `.claude/rules/tick.md`, `skills.md`, `dispatch-watchdog.md` (`server/src/agents/**`), `items.md` (`shared/types.ts`), `tests.md`.

## Left to the builder

- Whether `last-decide.json` / the Ticks card also show the usage figure the last decide saw. Not required; the reason string in the run log is enough for v1.
- The exact timeout for the usage read in `tick.mjs` (it must stay well inside the routine gate's patience; the stack check's `HEALTH_TIMEOUT_MS` is the
  model).
- Test placement and the exact cases, per `tests.md` (jest for the server route and config validation, node suites beside `tick.mjs` for the gate).
