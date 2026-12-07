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

- The weekly window. It keeps today's behaviour: gate 3c stops a tick only while `usage-hold.json` holds a future `until`, and only the orchestrator's
  `watch`/`inspect` write that file, after one of its sessions died on the limit (`orchestrate.mjs`); a limit reached by the user's own sessions never writes
  it, and the server's meter half of the hold (`UsageHoldService`) never reaches a tick. The cap is about headroom for the next few hours, not pacing the week.
- Orchestrator runs and the watchdog. The server's `UsageHoldService` hold is NOT changed; folding the threshold into it would block far more than ticks.
- Reusing the Dashboards `threshold` (default 80, `dashboards.json`). That one steers which machine is suggested; this one blocks. Separate settings so
  changing one never silently changes the other.
- Remote machines. The tick runs on this machine and spends this machine's account, so only the HOME dashboard's meter counts.

## Anti-goals

- A dashboard outage, a stopped stack or a stale reading must never stop every tick. No fresh reading = the tick runs (fail open), chosen by the user knowing
  the only backstop then is gate 3c's hold file, which exists only after an orchestrator session died on the limit.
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
   the tick behaves exactly as today. Default: off. A flag that is not an integer, or is outside 1–100 (`0`, `101`), is a `UsageError` (exit 1, under `--peek`
   too), the way a malformed `--max-prs` is. A job cannot switch a machine default off — no `off` value (YAGNI); `--max-usage 100` blocks only at a full window.
2. **Setting.** `maxUsage` in `settings/tick.json`, read by both readers of that file (`tick-breaker.mjs` in the skill, `tick-breaker.util.ts` on the server —
   twins). In the FILE: an integer clamps to 1–100; anything else (a float such as `79.5`, a string, `null`, absent) reads as off — a row added to both twin
   clamp tables. `POST /api/ticks/config` accepts `maxUsage` as an integer 1–100 or `null`; anything else is `400 maxUsage must be an integer 1–100 or null`.
   **Carry-over:** `writeTickFile` rebuilds the file from an explicit key list, so it gains `maxUsage`: a patch that omits it keeps the file's value (a Reset,
   a save of another key), `null` stores `"maxUsage": null` (off), an integer stores it. `TickConfig` and `GET /api/ticks`'s `config` carry
   `maxUsage: number | null`; an unreadable file shows `null`.
   **Card row:** on Settings › Backlog tick, after `Open execute PRs`, a row named `Five-hour usage cap` with a `Switch` (as `Auto-merge low-risk PRs` uses) and
   a `NumberField` 1–100, unit `% used`, disabled while the switch is off. Switch on writes `maxUsage: 80` (the Dashboards threshold's default, as a starting
   value); switch off writes `null`. The field is FREE mode, the shape of the Dashboards `Threshold` row (`SuggestCard.tsx`, the setting the user pointed
   at), not a ladder — 1–100 does not fit a stepper; the row rounds a typed value to an integer and clamps it to 1–100 before posting, so the card never draws
   the `400` (`150` → 100, `0` → 1, `79.5` → 80), and an unchanged value posts nothing. While off the field shows `80`, disabled. Hint: `A tick does no work while this machine’s
   five-hour window is at or over this much. Off, or no fresh reading, and ticks run. A job’s <code>--max-usage</code> overrides it.`
3. **Reading.** New read route `GET /api/dashboards/usage`, in `agents/dashboards/` (the module that already makes dashboard calls). It answers the HOME
   dashboard's five-hour window only: `{ usage: { fiveHour: { pct, resetsAt }, fetchedAt } }`, with `usage: null` (a wrapper, because Nest sends a bare `null` as an empty body) when the home dashboard is switched off, its health is not
   `enabled && reachable`, it sent no usage, the reading is older than `USAGE_FRESH_MS`, or its `resetsAt` is at or before now (a cached answer can outlive
   its window; the meter hold treats a past `until` as no hold, `usage-hold.util.ts`). The route is the ONE judge of freshness. It reads in `UsageHoldService.readMeter`'s order (health budget
   first, then `UsageService` and its 60 s cache) and never throws — every failure is `null`.
4. **Gate 3d** in `decide`, right after 3c (the 100 % hold), only when a cap is in force. A cap in force with `fiveHour.pct >= cap` →
   `idle` with reason `held: five-hour usage <pct>% ≥ <cap>%` plus ` until <resetsAt>` when known. The comparison uses the raw (float) `pct`; the string
   prints `Math.floor(pct)`, which can never read below the cap when the comparison held; `resetsAt` is printed as the ISO string the route sent, as 3c prints
   its `until`. Example: pct `87.4`, cap `80`, resetsAt `2026-12-07T14:05:00.000Z` →
   `held: five-hour usage 87% ≥ 80% until 2026-12-07T14:05:00.000Z`. Like 3c: `idle`, no lock, nothing recorded, so it never
   trips the breaker. With no cap in force the route is not called at all.
5. **No reading → run.** Stack down, a route error or timeout, or a `null` answer: the gate passes. This applies to files projects whose stack is down as well.
6. **The pre-spawn gate.** `decide --peek` exits 10 on `idle`, so a blocked tick starts no session. The schedule's `when:` gate must carry the same
   `--max-usage` flag as the job's prompt, as it already must for the other decide flags.
7. **Docs.** `skills/backlog-tick/SKILL.md`'s `idle` list and usage line, `tick.mjs`'s header and `USAGE` text, the tick and API subsystem docs, and the Ticks
   card's hint. The rule files that pin this contract change with it, matching text in `docs/subsystems/invariants.md`: `.claude/rules/tick.md` (the file's
   shape, "the four keys" → five, `maxUsage`'s read and POST rules), `.claude/rules/skills.md` (the tick bullet: gate 3d beside 3c's sentence),
   `.claude/rules/dispatch-watchdog.md` (the `dashboards.json` bullet's list of routes gains `GET /api/dashboards/usage`), and `shared/types.ts`'s `TickConfig`.
   `.claude/DESIGN.md` §8.6 (every number a ladder stepper, "the tick breaker's three", one control per row) and `TickGroup.tsx`'s header comment (four rows,
   three ladders and a switch) gain this row as the stated exception: a free 1–100 field paired with an off switch, because a percentage does not fit a ladder
   and the row clamps what it posts, so it offers no value the server will not keep.

## Constraints

- `tick.mjs` imports nothing from `server/`, `shared/` or another skill: the `maxUsage` clamp it needs is a twin with a comment naming the original. It judges
  no freshness — the route does (design 3).
- Every server route stays under `/api`; the new route is a read, needs no same-origin POST guard, and adds no outbound call outside `agents/`.
- Editing `skills/` takes effect only after commit, push and `pnpm run plugin:sync`.
- Read before editing: `.claude/rules/tick.md`, `skills.md`, `dispatch-watchdog.md` (`server/src/agents/**`), `items.md` (`shared/types.ts`), `tests.md`.

## Left to the builder

- Whether `last-decide.json` / the Ticks card also show the usage figure the last decide saw. Not required; the reason string in the run log is enough for v1.
- (Decided, not left:) the usage read in `tick.mjs` gets its own 10 s timeout. The route's cold worst case is home health 4 s
  (`dashboard-status.service.ts`) plus usage 5 s (`USAGE_TIMEOUT_MS`), so a 2 s budget like `HEALTH_TIMEOUT_MS` would silently disable the cap on every cold
  cache; 10 s covers it, and a dashboard slower than that reads as no reading (run), accepted under the fail-open choice.
- Test placement and the exact cases, per `tests.md` (jest for the server route and config validation, node suites beside `tick.mjs` for the gate).
