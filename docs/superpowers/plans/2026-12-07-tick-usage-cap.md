# Tick usage cap Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Plan convention (overrides the writing-plans template):** this plan specifies behaviour, signatures, exact values and exact test cases — never literal
> code. Write the bodies yourself; where you think the plan is wrong, say so in your report rather than transcribing it. Any size hint is soft.

**Goal:** A scheduled backlog tick does no work while this machine's Claude five-hour usage window is at or over a cap set per job (`--max-usage N`) or on
Settings › Backlog tick (`tick.json` `maxUsage`), and runs as today when the cap is off or no fresh reading exists.

**Architecture:** `tick.json` gains `maxUsage` (server writer + both readers). A new read route `GET /api/dashboards/usage` serves the HOME dashboard's
five-hour reading, judged fresh by the server. `tick.mjs decide` gains `--max-usage` and a gate 3d after the usage-hold gate 3c that asks the route and
answers `idle` when over. The Ticks card gains a switch + free 1–100 field.

**Tech Stack:** NestJS server, React client, node CLI (`skills/backlog-tick/tools/`), jest + node:test.

**Spec:** `docs/superpowers/specs/2026-12-07-tick-usage-cap-design.md`

## Global Constraints

- Cap range: integer 1–100. Off = `maxUsage` absent or `null` in `tick.json`, no flag. Switch-on default value: `80`.
- `tick.json` FILE read: an integer clamps to 1–100; anything else (float, string, `null`, absent) reads as off (`null`).
- `POST /api/ticks/config` `maxUsage`: integer 1–100 or `null`, else `400` with error `maxUsage must be an integer 1–100 or null`. Out of range is a 400 in
  the POST (not clamped — the existing integer keys clamp in `writeTickFile`, but this key's message names the range; the spec's line wins).
- Carry-over: a patch that omits `maxUsage` keeps the file's value; `null` writes `"maxUsage": null`.
- Route answer: `{ usage: { fiveHour: { pct: number, resetsAt: string | null }, fetchedAt: string } | null }`. `usage: null` when home is off, health not
  `enabled && reachable`, no usage, reading older than `USAGE_FRESH_MS`, or `resetsAt` at or before now. Never throws, always 200.
- Gate 3d reason, exact: `held: five-hour usage ${Math.floor(pct)}% ≥ ${cap}%` plus ` until ${resetsAt}` when `resetsAt` is non-null. Compare raw `pct >= cap`.
- No reading (stack down, timeout, non-200, unparseable body, `usage: null`) → the gate passes. Usage read timeout in `tick.mjs`: 10 000 ms.
- `--max-usage` not an integer or outside 1–100 → `UsageError` (exit 1), `--peek` included.
- `tick.mjs` imports nothing from `server/`, `shared/` or another skill; the clamp is a twin whose comment names `server/src/tick/tick-breaker.util.ts`.
- Card row name `Five-hour usage cap`, after `Open execute PRs`; field unit `% used`; hint, exact (curly apostrophe):
  `A tick does no work while this machine’s five-hour window is at or over this much. Off, or no fresh reading, and ticks run. A job’s <code>--max-usage</code> overrides it.`
- Before editing, read `.claude/rules/tick.md`, `skills.md`, `dispatch-watchdog.md`, `items.md`, `board.md`, `tests.md` (CLAUDE.md's Rule files table).
- Comments explain why at the repo's existing density. Wrap new prose at 160 columns.

## Review Focus

1. A Reset or a save of another key while `maxUsage` is set must keep it — `writeTickFile` rebuilds from a key list (Task 1 test "carries maxUsage").
2. A dashboard reading whose `resetsAt` has passed (cached answer outliving its window) must not block (Task 3 test "past resetsAt is no reading").
3. A cap set but the stack down on a FILES project must still tick (Task 4 test "files project, stack down, cap set → not held").
4. A typed `150`, `0` or `79.5` on the card must post `100`, `1`, `80` and never surface the not-saved alert (Task 5 tests).
5. The pre-spawn gate (`--peek`) must exit `10` on a usage hold so no session starts (Task 4 test "peek exits 10 when held").

---

### Task 1: `maxUsage` in `tick.json` — shared type, server reader/writer, POST, GET

**Files:**
- Modify: `shared/types.ts` (`TickConfig` ~3405; add `TICK_USAGE_LIMITS` beside `TICK_CAP_LIMITS` ~3376)
- Modify: `server/src/tick/tick-breaker.util.ts` (`TickFileRead` ~93, reader ~141, `writeTickFile` ~171)
- Modify: `server/src/tick/tick.service.ts` (`TickConfigPatch`, `payload()` config build)
- Modify: `server/src/tick/tick.controller.ts` (`config()` ~36)
- Modify: `client/src/lib/ticks.ts` (`TickConfigPatch` ~15)
- Test: `test/tick/tick-breaker.test.ts`, `test/tick/tick-routes.test.ts`

**Interfaces:**
- Produces: `TICK_USAGE_LIMITS = { min: 1, max: 100, default: 80 }` (`default` is the card's switch-on value only, never a read fallback);
  `TickConfig.maxUsage: number | null`; `TickFileRead` ok branch `maxUsage: number | null`; `writeTickFile` patch accepts `maxUsage?: number | null`;
  server and client `TickConfigPatch` include `'maxUsage'`.

- [ ] **Step 1: Failing tests in `test/tick/tick-breaker.test.ts`**
  - `USAGE_CLAMP` table, `it.each`, marked PINNED to the same rows as Task 2's table: `[80, 80]`, `[1, 1]`, `[100, 100]`, `[0, 1]`, `[-5, 1]`, `[150, 100]`,
    `[79.5, null]`, `['80', null]`, `[null, null]`, `[true, null]`, `[undefined (key absent), null]` → `readTickFile(...).maxUsage`.
  - missing file → `maxUsage: null`.
  - "carries maxUsage": file `{ maxUsage: 70, haltAfter: 4 }`; `writeTickFile({ resetAt: { '/p': <iso> } })` → file still has `maxUsage: 70`;
    `writeTickFile({ maxPrs: 3 })` → still `70`; `writeTickFile({ maxUsage: null })` → raw JSON has `"maxUsage": null` and reads back `null`;
    `writeTickFile({ maxUsage: 90 })` → `90`.
- [ ] **Step 2: Failing tests in `test/tick/tick-routes.test.ts`**
  - `POST /api/ticks/config {maxUsage: 85}` → 200, `config.maxUsage === 85`, file has 85.
  - `{maxUsage: null}` → 200, `config.maxUsage === null`.
  - `{maxUsage: 0}`, `{maxUsage: 101}`, `{maxUsage: 79.5}`, `{maxUsage: '80'}` → 400 `{ error: 'maxUsage must be an integer 1–100 or null' }`, file unchanged.
  - `{maxUsage: 85}` against an unreadable file → 409, file byte-identical.
  - `GET /api/ticks` with no file → `config.maxUsage === null`; unreadable file → `config.maxUsage === null`.
- [ ] **Step 3: Run** `pnpm exec jest test/tick/tick-breaker.test.ts test/tick/tick-routes.test.ts` — expect the new cases FAIL.
- [ ] **Step 4: Implement** the reader rule (`readUsageCap(v: unknown): number | null` beside `clampSetting`), the writer carry-over (`'maxUsage' in patch`
  semantics: `undefined` keeps, `null` stores null), the controller branch (its own key check, not `CONFIG_KEYS`; still counts toward "nothing to set"), the
  payload field, and both `TickConfigPatch` types. Update `tick-breaker.util.ts`'s and `tick.service.ts`'s header comments where they list the keys.
- [ ] **Step 5: Run** the same command → PASS; `pnpm run typecheck` → clean.
- [ ] **Step 6: Commit** `feat(tick): store a five-hour usage cap in tick.json` (add the six files by path).

### Task 2: the skill's twin reader

**Files:**
- Modify: `skills/backlog-tick/tools/tick-breaker.mjs` (`readTickSettings` ~57-99)
- Test: `skills/backlog-tick/tools/tick-breaker.test.mjs` (beside `CAP_CLAMP` ~101)

**Interfaces:**
- Consumes: Task 1's rule (same table).
- Produces: `readTickSettings()` ok answer gains `maxUsage: number | null` (missing file → `null`); exports `USAGE_MIN = 1`, `USAGE_MAX = 100`.

- [ ] **Step 1: Failing test** — `USAGE_CLAMP` with exactly Task 1's rows, comment naming `test/tick/tick-breaker.test.ts` as its pinned twin; plus missing
  file → `maxUsage: null`.
- [ ] **Step 2: Run** `node --test skills/backlog-tick/tools/tick-breaker.test.mjs` → new cases FAIL.
- [ ] **Step 3: Implement** in `tick-breaker.mjs`, twin comment naming `readUsageCap` in `server/src/tick/tick-breaker.util.ts`. `status --json`'s `caps`
  gains `maxUsage` (check `tick.mjs`'s status builder reads it from settings; extend its existing status test if one asserts `caps` exactly).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(tick): read the usage cap in tick.mjs's settings twin`.

### Task 3: `GET /api/dashboards/usage`

**Files:**
- Modify: `shared/types.ts` (add `HomeUsageReading` near `MachineUsage` ~3000)
- Modify: `server/src/agents/dashboards/usage-hold.service.ts` (add a public method; share the health→usage read with `readMeter`)
- Modify: `server/src/agents/dashboards/dashboards.controller.ts` (new `@Get('usage')`)
- Test: `test/dashboards/usage-hold.test.ts` (service), `test/dashboards/dashboards-routes.test.ts` (route)

**Interfaces:**
- Produces: `interface HomeUsageReading { fiveHour: { pct: number; resetsAt: string | null }; fetchedAt: string }`;
  `UsageHoldService.homeFiveHour(nowMs: number): Promise<HomeUsageReading | null>`; route answers `{ usage: HomeUsageReading | null }`.

- [ ] **Step 1: Failing service tests** (stub `DashboardsService`, `DashboardStatusService`, `UsageService` the way the existing `usage-hold.test.ts` does):
  - home enabled + reachable, usage `fiveHour {pct: 87.4, resetsAt: now+1h}`, age 30 s → `{ fiveHour: { pct: 87.4, resetsAt }, fetchedAt: <now−30 s ISO> }`.
  - "past resetsAt is no reading": `resetsAt` = now − 1 s → `null`; `resetsAt` = now exactly → `null`.
  - `resetsAt: null` → reading returned with `resetsAt: null`.
  - home `cfg.enabled` false → `null`, and `healthOf` never called; health `reachable: false` → `null`, and `usage.read` never called.
  - `usage.read` answers `{ usage: null, ageMs: 700_000 }` (stale) → `null`; `usage.read` throws → `null`.
  - `readMeter`'s existing cases still pass unchanged.
- [ ] **Step 2: Failing route test** — `GET /api/dashboards/usage` with the service stubbed to a reading → 200 `{ usage: {...} }`; stubbed to `null` → 200
  `{ usage: null }`. Use `listenLoopback` (`test/helpers/app.ts`).
- [ ] **Step 3: Run** `pnpm exec jest test/dashboards/usage-hold.test.ts test/dashboards/dashboards-routes.test.ts` → FAIL.
- [ ] **Step 4: Implement.** Refactor so `readMeter` and `homeFiveHour` share one private home read (health budget `HOME_BUDGET.healthMs`, then
  `UsageService.read`); no new outbound call shape. Controller method is unguarded (a read), documented like `machines`.
- [ ] **Step 5: Run** → PASS; `pnpm run typecheck`.
- [ ] **Step 6: Commit** `feat(dashboards): serve the home five-hour usage reading`.

### Task 4: `tick.mjs decide --max-usage` and gate 3d

**Files:**
- Modify: `skills/backlog-tick/tools/tick.mjs` (header + `USAGE` ~5-16, ~67-72; arg parser ~364-370; `cmdDecide` after 3c ~471; a `USAGE_TIMEOUT_MS = 10_000`
  beside `HEALTH_TIMEOUT_MS` ~82)
- Modify: `skills/backlog-tick/SKILL.md` (decide usage line ~37, the `idle` list ~54-55)
- Test: `skills/backlog-tick/tools/tick.test.mjs` (fake API helper ~131; usage-hold cases ~1375)

**Interfaces:**
- Consumes: Task 2's `readTickSettings().maxUsage`; Task 3's route shape.
- Produces: verdict `idle` with the Global Constraints reason; `caps`-style echo is NOT required.

- [ ] **Step 1: Failing tests** (fake API answering `/api/health` and `/api/dashboards/usage`; pin `BM_TICK_FILE`):
  - flag 80, reading pct 87.4, resetsAt `2026-12-07T14:05:00.000Z` → `idle`, reason exactly `held: five-hour usage 87% ≥ 80% until 2026-12-07T14:05:00.000Z`.
  - flag 80, pct 80.0 → held, reason `held: five-hour usage 80% ≥ 80% until …`; pct 79.9 → not held (proceeds to the normal ladder).
  - flag 80, `resetsAt: null`, pct 90 → reason `held: five-hour usage 90% ≥ 80%` (no ` until`).
  - no flag, `tick.json` `maxUsage: 60`, pct 65 → held with `≥ 60%`; flag `--max-usage 90` with file 60, pct 65 → not held (flag wins).
  - no flag, no `maxUsage` → the usage route is never requested (fake API records paths; assert absent).
  - `usage: null` → not held; route answers 500 → not held; route hangs past the timeout → not held (use a short test override only if `tick.mjs` already
    exposes one for timeouts; otherwise a fake that closes the socket).
  - "files project, stack down, cap set → not held": files project, `DEAD_PORT`, flag 50 → verdict is not the usage hold.
  - held → no lock file written, `state.json` `recent` unchanged (never counts toward the breaker).
  - "peek exits 10 when held": `decide --peek --max-usage 80`, pct 90 → exit code 10, same reason.
  - ordering: a halted project with a cap and pct 99 → the `halted:` reason (3b first); a future `usage-hold.json` plus pct 99 → the `held: Claude usage
    limit` reason (3c first).
  - `--max-usage 0`, `101`, `abc`, `79.5` → exit 1, stderr names `--max-usage`.
- [ ] **Step 2: Run** `node --test skills/backlog-tick/tools/tick.test.mjs` → new cases FAIL.
- [ ] **Step 3: Implement.** Parse the flag into `opts.maxUsage` (null when absent; range-checked 1–100). Resolve the cap after `readTickSettings` (flag ??
  setting). Gate 3d runs only when a cap is in force, reads the route with `USAGE_TIMEOUT_MS`, and treats any non-reading as pass. Comment the step in the
  existing 3b/3c style: why after 3c, why `idle`, why fail open, why 10 s (route cold worst case 4 s health + 5 s usage). Update the header and `USAGE`
  text, and SKILL.md's usage line and `idle` list with the `held: five-hour usage …` reason.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(tick): hold a tick over the five-hour usage cap`.

### Task 5: the Ticks card row

**Files:**
- Modify: `client/src/components/settings/TickGroup.tsx` (row after `Open execute PRs` ~106-123; header comment ~8-12)
- Test: `test/settings/settings-tick.test.tsx`

**Interfaces:**
- Consumes: Task 1's `TickConfig.maxUsage`, `TickConfigPatch.maxUsage`, `TICK_USAGE_LIMITS`.

- [ ] **Step 1: Failing jsdom tests** (mock fetch as the suite already does; settle per `tests.md`):
  - `maxUsage: null` → row `Five-hour usage cap` shows switch unchecked and the field disabled showing `80`; hint text exact (Global Constraints).
  - switch on → POST body `{ maxUsage: 80 }`; with `maxUsage: 70` switch off → POST `{ maxUsage: null }`.
  - `maxUsage: 70`, type `85` + blur → POST `{ maxUsage: 85 }`; type `150` → `{ maxUsage: 100 }`; `0` → `{ maxUsage: 1 }`; `79.5` → `{ maxUsage: 80 }`;
    type `70` (unchanged) → no POST. None of these renders the not-saved alert.
  - unreadable config → switch and field both disabled.
- [ ] **Step 2: Run** `pnpm exec jest test/settings/settings-tick.test.tsx` → FAIL.
- [ ] **Step 3: Implement** with `Switch` and `NumberField` free mode (min 1, max 100, unit `% used`), the round-and-clamp in the commit handler, the
  `SuggestCard` `Threshold` row as the model. Header comment: five rows, three ladders, a switch, and this switch + free field, citing DESIGN.md §8.6's
  exception (Task 6).
- [ ] **Step 4: Run** → PASS; `pnpm run typecheck`.
- [ ] **Step 5: Commit** `feat(board): edit the tick usage cap on Settings`.

### Task 6: rule files and reference docs

**Files:**
- Modify: `.claude/rules/tick.md` (file shape, "the four keys" → five, `maxUsage` read/POST rules), `.claude/rules/skills.md` (tick bullet: gate 3d beside
  3c's sentence), `.claude/rules/dispatch-watchdog.md` (`dashboards.json` bullet: the route list gains `GET /api/dashboards/usage`), `.claude/DESIGN.md` §8.6
  (~531, the stated exception), `docs/subsystems/invariants.md` (matching text for each rule edit), `docs/subsystems/api.md` (route list),
  `docs/subsystems/skills.md` and `docs/subsystems/board.md` wherever `usage-hold.json` / `held: Claude usage limit` / the Ticks card rows are described.

- [ ] **Step 1:** `grep -rn "held: Claude usage limit\|usage-hold.json\|four keys\|dashboards/machines\|tick breaker's three" .claude docs/subsystems` and edit
  each hit that describes the gate ladder, the `tick.json` keys, the dashboards route list or the card's controls. Keep each rule-file bullet's anchor link.
- [ ] **Step 2: Run** `pnpm exec jest test/guards` → PASS (claude-rules byte budget, one-home, skill-descriptions guards).
- [ ] **Step 3: Commit** `docs(tick): document the five-hour usage cap`.

### Task 7: verify

- [ ] **Step 1:** `pnpm run typecheck`; the jest suites above plus every `test/` file a `grep -l` for `TickConfig`, `writeTickFile`, `readTickSettings`,
  `UsageHoldService`, `TickGroup` returns; `pnpm run test:skills`.
- [ ] **Step 2:** `/ui-verify` on Settings › Backlog tick: the new row beside the existing four, switch off and on, a 3-digit value, at desktop and phone width.
