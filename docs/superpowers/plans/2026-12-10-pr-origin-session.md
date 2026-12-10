# PR origin session Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan specifies behaviour and exact test cases, never literal code** (user rule). Signatures, values and edge cases are binding; bodies are yours.
> Disagree with the plan where the code proves it wrong, and say so in the task's commit body.

**Goal:** a PR opened by a backlog-manager skill carries a hidden stamp (session id + short machine name); the GitHub page's PR card links to that session.

**Architecture:** the skills write `<!-- backlog-manager:origin … -->` as the last line of the PR body. The tracker's PR query reads `body`, and `toRow` puts the
parsed stamp on `PullRequestRow.origin`. The client resolves the machine against `GET /api/dashboards` (already fetched by Settings), which gains
`home.machine` (the server's `BM_MACHINE_NAME`), and builds the link with `sessionUrl`.

**Tech Stack:** Node ESM CLIs (`node --test`), NestJS, React, jest.

**Spec:** `docs/superpowers/specs/2026-12-10-pr-origin-session-design.md`

**Deviation from the spec, decided here:** the spec puts the server-built `href` and the machine label on the PR row. `AgentsModule` imports `TrackerModule`
(`server/src/agents/agents.module.ts:109`), so the tracker cannot inject `DashboardsService` without a cycle. Instead the row carries the parsed stamp only,
and the client resolves it against the dashboards view `useDashboards()` already serves (`client/src/hooks/useDashboards.ts:17`). The user's rule holds
unchanged: no URL is ever written to GitHub. The spec's §2 now says this (spec review 1).

## Global Constraints

- The stamp is ONE line, the LAST line of the body: `<!-- backlog-manager:origin session=<id> machine=<name> item=<id>:<session> … -->`. Key order fixed:
  `session`, then `machine` (omitted when unset), then zero or more `item`.
- The stamp never carries a URL, host name, port, path or `<user>@<hostname>`. `machine` is `BM_MACHINE_NAME` only, trimmed, and only when it matches
  `^[A-Za-z0-9._-]{1,64}$`; otherwise the key is omitted.
- No session value (empty after trim — for execute/groom, `CLAUDE_CODE_SESSION_ID`; for a run PR, driver id then env) → no stamp line at all.
- Grammar (spec §1): a session id, `session` or an item's, is `^[A-Za-z0-9-]{1,128}$`; an item id `^[A-Za-z0-9-]{1,64}$`; at most 50 `item=` keys; a
  duplicate item id keeps its first. Writer: drop an invalid `machine`/`item`. Parser: `null` when `session` is missing or invalid; drop an invalid
  `machine` or `item` key; the LAST whole-line stamp outside a fence is the one parsed, even if it is malformed (→ `null`, never a fallback to an earlier one).
- `## What's new` stays first in every PR body (`ci / pr-title`).
- `orchestrate.mjs` imports nothing from `skills/backlog/tools/`: the stamp module is two byte-identical copies, pinned equal by a test, as `drift-lib.mjs` is
  (`docs/subsystems/skills.md:253`).
- Read `.claude/rules/skills.md`, `tracker.md`, `board.md`, `security.md`, `tests.md` before the tasks touching their paths.
- New prose wraps at 160 columns; comments explain why, at the repo's density.

## Review Focus

1. **A PR body edited by hand that holds two stamps** — the last one wins (Task 4 test `last stamp wins`).
2. **A stamp in a fenced code block or quoted in prose** (e.g. this repo's own spec PR, which quotes the format) — only a stamp that is a whole line on its
   own, outside a fence, counts; the LAST such line wins. A quoted example in backticks must not parse (Task 4 test `inline-quoted stamp is ignored`).
3. **`BM_MACHINE_NAME` unset on the server while remotes exist** — a stamp with `machine=home-mac` cannot match Home, resolves `null`, and the card shows the
   plain-text short id, never a wrong machine's link (Task 4 test `unmatched machine with remotes configured`).
4. **A session id with characters outside `[A-Za-z0-9-]`** in a forged body — the stamp is rejected whole (`null`), so no attacker-shaped string reaches an
   `href` (Task 4 test `rejects a session id with a slash`).
5. **The dashboards view failing to load** (store down, 503) — the card still draws, with the plain-text id; the PR list never waits on or errors from it
   (Task 6 test `dashboards view failure`).

---

### Task 1: The stamp module (two copies)

**Files:**
- Create: `skills/backlog/tools/origin-stamp.mjs`, `skills/backlog-orchestrate/tools/origin-stamp.mjs` (byte-identical)
- Test: `skills/backlog/tools/origin-stamp.test.mjs`

**Interfaces:**
- Produces: `originStamp({ session, machine, items }): string | null` — `session: string | undefined`, `machine: string | undefined`,
  `items: Array<{ id: string; session: string }>` (default `[]`). Returns the stamp line without a trailing newline, or `null`.
- Produces: `stampFromEnv(env = process.env, items = []): string | null` — reads `CLAUDE_CODE_SESSION_ID` and `BM_MACHINE_NAME`.

- [ ] **Step 1: Write the failing tests** (`node --test`, both copies run every case, as `drift-lib.test.mjs` does):
  - `copies are byte-identical` — the two files' bytes are equal.
  - `full stamp` — `{ session: 'a1b2', machine: 'linux', items: [{ id: '109', session: 's9' }, { id: '112', session: 's12' }] }` →
    `'<!-- backlog-manager:origin session=a1b2 machine=linux item=109:s9 item=112:s12 -->'`.
  - `no session` — `session` `undefined`, `''` and `'  '` → `null`.
  - `machine omitted` — `machine` `undefined`, `''`, `'andreja@mac.local'` (has `@`), `'a b'`, and a 65-char name → line has no `machine=`.
  - `item with a bad id or session is dropped` — `{ id: '1 2', session: 's' }` and `{ id: '3', session: '' }` are left out; the rest stay.
  - `session id with a slash` — `'a/b'` → `null`.
  - `originStamp trims` — `{ session: ' s1 ', machine: ' linux ' }` → `'<!-- backlog-manager:origin session=s1 machine=linux -->'`.
  - `65-char item id is dropped` — `{ id: 'a'.repeat(65), session: 's' }` is left out; a 64-char id stays.
  - `items capped at 50, duplicate id keeps first` — 52 items where items 0 and 1 share id `7` → 50 `item=` keys, the first `item=7:` carries item 0's session.
  - `stampFromEnv` — `{ CLAUDE_CODE_SESSION_ID: ' s1 ', BM_MACHINE_NAME: 'home' }` → `'<!-- backlog-manager:origin session=s1 machine=home -->'`; `{}` → `null`.

- [ ] **Step 2: Run** `node --test skills/backlog/tools/origin-stamp.test.mjs` — FAIL (module missing).
- [ ] **Step 3: Implement** both functions in `skills/backlog/tools/origin-stamp.mjs`; copy the file byte-for-byte to the orchestrate tools directory. Ids
  are valid at `^[A-Za-z0-9-]{1,64}$`, sessions at `^[A-Za-z0-9-]{1,128}$` (Global Constraints grammar). `originStamp` trims `session` and `machine`. The header comment names the format, the "no URL, no `user@host`" rule and the spec.
- [ ] **Step 4: Run** the suite — PASS. Run `pnpm run test:skills` to confirm the node glob picks the suite up.
- [ ] **Step 5: Commit** `feat(skills): origin stamp for PR bodies`.

### Task 2: `backlog.mjs pr-stamp`, and execute/groom append it

**Files:**
- Modify: `skills/backlog/tools/backlog.mjs` (new verb beside `drift`, ~line 2682), `skills/backlog-execute/references/pr-mode.md` (~line 262),
  `skills/backlog-groom/references/pr-mode.md` (~line 217), the `backlog.mjs` usage text, `docs/subsystems/skills.md` (verb list, near line 253)
- Test: `skills/backlog/tools/backlog.test.mjs`

**Interfaces:**
- Consumes: `stampFromEnv` (Task 1).
- Produces: `node backlog.mjs pr-stamp [--item <id>:<session>]…` — prints `\n<stamp>\n` (the leading newline makes `>> pr.md` safe when the session's
  body has no final newline; a blank line before an HTML comment renders nothing) and exits 0; prints nothing and exits 0 when `stampFromEnv` returns
  `null`. A malformed `--item` (no `:`) exits 1 with usage on stderr — 1 is every usage error in `backlog.mjs` (`:2686`); 2 means "no .git".

- [ ] **Step 1: Failing tests** in `backlog.test.mjs` (spawn the CLI with an explicit env, as the file's other env-sensitive cases do):
  - `pr-stamp prints the stamp` — env `CLAUDE_CODE_SESSION_ID=s1`, `BM_MACHINE_NAME=linux` → stdout `'\n<!-- backlog-manager:origin session=s1 machine=linux -->\n'`.
  - `pr-stamp appended to a body with no final newline still parses as its own line` — `'## What\'s new\n\n- x'` + stdout: the last line is the stamp.
  - `pr-stamp without a session prints nothing` — `CLAUDE_CODE_SESSION_ID` unset, run outside any git repo → stdout `''`, exit 0 (no request, no
    project root, never the `sessionIdentity()` fallback).
  - `pr-stamp with an out-of-charset session prints nothing` — `CLAUDE_CODE_SESSION_ID='andreja@mac'` → stdout `''`.
  - `pr-stamp --item 7:s7` — stdout ends `item=7:s7 -->\n`.
  - `pr-stamp --item bad` — exit 1, stderr names the usage.
- [ ] **Step 2: Run** them — FAIL.
- [ ] **Step 3: Implement** the verb. In both `pr-mode.md` files, add one line to the body recipe: after writing `<tmp>/pr.md`, run
  `node "${CLAUDE_PLUGIN_ROOT}/skills/backlog/tools/backlog.mjs" pr-stamp >> <tmp>/pr.md` — last, after every section, with one sentence on why (the board's
  PR card links to the session; the line is an HTML comment and carries only the session id and `BM_MACHINE_NAME`), and: any non-zero exit → open the PR
  unstamped. Document the verb in `skills.md`.
- [ ] **Step 4: Run** `node --test skills/backlog/tools/backlog.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(skills): execute and groom stamp their PR with the session`.

### Task 3: Orchestrate run PRs carry the driver and every item session

**Files:**
- Modify: `skills/backlog-orchestrate/tools/orchestrate.mjs` — `prBody(run, env = process.env)` (line 7537) and its caller `cmdPrDraft` (line 7620)
- Test: `skills/backlog-orchestrate/tools/orchestrate-pr.test.mjs`

**Interfaces:**
- Consumes: `originStamp({ session, machine, items })` from `./origin-stamp.mjs` (Task 1 copy); `machine` = `env.BM_MACHINE_NAME`.
- Produces: `prBody(run, env)` — today's body, plus the stamp as the final line when a session exists. `session` = `run.driver?.sessionId` when a
  non-empty string, else `env.CLAUDE_CODE_SESSION_ID` (spec §1: `pr-draft` runs lease-free, from an aborting session too). `items` = every `merged` queue
  item whose `sessionId` is a non-empty string, `{ id: item.id, session: item.sessionId }`, in queue order.

- [ ] **Step 1: Failing tests:**
  - `prBody ends with the stamp` — queue in order: merged `5` (`s5`), branched `4` (`sessionId: 's4'`), merged `3` (`s3`); `run.driver.sessionId: 'drv'`;
    env `CLAUDE_CODE_SESSION_ID=other`, `BM_MACHINE_NAME=linux` → last line `'<!-- backlog-manager:origin session=drv machine=linux item=5:s5 item=3:s3 -->'`
    (driver wins over env; branched left out; queue order kept); body still starts `## What's new`.
  - `no driver id → env session` — `run.driver` absent, env `CLAUDE_CODE_SESSION_ID=other` → `session=other`.
  - `driver id, empty env → driver session` (the abort path) — `run.driver.sessionId: 'drv'`, env `{}` → `session=drv`, no `machine=`.
  - `merged item with a null sessionId is left out of the stamp`.
  - `no driver session → body unchanged` — env `{}` → output equals today's body exactly (snapshot against the existing expected text).
  - Update the existing exact-body assertion (`orchestrate-pr.test.mjs:594-606`): the spawned CLI gets `CLAUDE_CODE_SESSION_ID=sess-test`
    (`orchestrate-test-lib.mjs:86`), so the expected body gains the stamp line. Pin `BM_MACHINE_NAME: ''` in that helper's env so a developer's own
    machine name never leaks into a test.
- [ ] **Step 2: Run** `node --test skills/backlog-orchestrate/tools/orchestrate-pr.test.mjs` — FAIL.
- [ ] **Step 3: Implement.** The existing `prBody` callers that pass no env keep working via the default.
- [ ] **Step 4: Run** the suite — PASS. Also `orchestrate-prompts.test.mjs` (it pins `gh pr create` text).
- [ ] **Step 5: Commit** `feat(orchestrate): stamp run PRs with the driver and item sessions`.

### Task 4: `shared/pr-origin.ts` — parse and resolve

**Files:**
- Create: `shared/pr-origin.ts`
- Test: `test/github/pr-origin.test.ts`

No `shared/types.ts` edit here: the row and view fields land in Task 5 with their producers, so every commit typechecks.

**Interfaces:**
- Produces: `interface PrOrigin { session: string; machine: string | null; items: Array<{ id: string; session: string }> }`.
- Produces: `parseOriginStamp(body: string | null): PrOrigin | null`.
- Produces: `interface OriginView { home: { label: string; machine: string | null }; dashboards: Array<{ name: string; host: string; url: string }> }` — the
  slice of `DashboardsView` the resolver reads, which `DashboardsView` satisfies once Task 5 adds `home.machine`.
- Produces: `type OriginTarget = { kind: 'home'; label: string } | { kind: 'remote'; label: string; linkBase: string } | null` and
  `resolveOrigin(origin: PrOrigin, view: OriginView | null): OriginTarget`.

Resolution rule (spec §2): `view === null` → `null`. `origin.machine` non-null and equal to `view.home.machine` (both non-empty) → home. Else a
`view.dashboards` entry with `host === origin.machine` or `name === origin.machine` → remote, `label: entry.name`, `linkBase: entry.url`. Else
`origin.machine === null` AND `view.dashboards` empty → home. Else `null` — a non-empty unmatched name is never guessed into Home.

- [ ] **Step 1: Failing tests** (`parseOriginStamp`):
  - `parses a full stamp` — body `"## What's new\n\n- x\n<!-- backlog-manager:origin session=s1 machine=linux item=3:s3 -->\n"` →
    `{ session: 's1', machine: 'linux', items: [{ id: '3', session: 's3' }] }`.
  - `no machine` → `machine: null`.
  - `last stamp wins` — two stamp lines, `session=old` then `session=new` → `'new'`.
  - `inline-quoted stamp is ignored` — the stamp inside backticks mid-sentence → `null`.
  - `stamp inside a fenced block is ignored` — the only stamp sits between triple-backtick fences → `null`.
  - `unknown keys are ignored` — `… session=s1 foo=bar -->` → `{ session: 's1', machine: null, items: [] }`.
  - `rejects a session id with a slash` — `session=a/b` → `null`.
  - `no session key` — `<!-- backlog-manager:origin machine=linux -->` → `null`.
  - `bad item is dropped, the rest kept` — `item=3:s/3 item=5:s5` → `items: [{ id: '5', session: 's5' }]`.
  - `parser caps and dedupes items` — 52 `item=` keys, ids `0`…`50` plus a second `item=7:other` → 50 items, `7` carries its first session.
  - `duplicate session key voids` — `session=a session=b` → `null`.
  - `token with no = is ignored` — `… session=s1 junk machine=linux -->` → `{ session: 's1', machine: 'linux', items: [] }`.
  - `invalid machine dropped, stamp kept` — `machine=a b` is not one token, so use `machine=a@b` → `{ session, machine: null, … }`.
  - `65-char item id dropped` — `item=<65 a's>:s` → `items: []`.
  - `malformed last stamp voids` — a valid stamp, then a later stamp line with `session=a/b` → `null`.
  - `null body`, `''`, body with no stamp → `null`.
- [ ] **Step 2: Failing tests** (`resolveOrigin`):
  - `matches home by BM_MACHINE_NAME` — `home.machine: 'mac'`, `origin.machine: 'mac'` → `{ kind: 'home', label: view.home.label }`.
  - Two remotes in every remote case: `{ name: 'linux', host: 'box-l', url: 'http://linux.tail:5174' }`, `{ name: 'win', host: 'box-w', url: 'http://win.tail:5174' }`.
  - `matches a remote by host` — `origin.machine: 'box-w'` → `{ kind: 'remote', label: 'win', linkBase: 'http://win.tail:5174' }`.
  - `matches a remote by name` — `origin.machine: 'linux'` → `{ kind: 'remote', label: 'linux', linkBase: 'http://linux.tail:5174' }`.
  - `Home alone, no machine → home` — `dashboards: []`, `origin.machine: null` → home.
  - `Home alone, unmatched name → null` — `dashboards: []`, `home.machine: 'mac'`, `origin.machine: 'gone'` → `null`.
  - `absence never matches` — `home.machine: null`, the two remotes, `origin.machine: null` → `null`.
  - `unmatched machine with remotes configured` — `home.machine: null`, the two remotes, `origin.machine: 'mac'` → `null`.
  - `null view` → `null`.
- [ ] **Step 3: Run** `pnpm exec jest test/github/pr-origin.test.ts` — FAIL.
- [ ] **Step 4: Implement.** A stamp line is a whole trimmed line matching `^<!-- backlog-manager:origin (.*) -->$`; outside a fence means an even count of
  lines starting with three backticks above it. Validation follows the Global Constraints grammar exactly.
- [ ] **Step 5: Run** — PASS, and `pnpm run typecheck`.
- [ ] **Step 6: Commit** `feat(shared): parse and resolve a PR's origin stamp`.

### Task 5: Server — read the body, expose Home's machine name

**Files:**
- Modify: `shared/types.ts` — `PullRequestRow.origin: PrOrigin | null` (import from `./pr-origin`), `DashboardsView.home.machine: string | null`
- Modify: `server/src/tracker/pulls.query.ts` — `PR_FIELDS` adds `body`; `GqlPullRequest` gains `body: string | null`; `toRow` sets
  `origin: parseOriginStamp(node.body)`
- Modify: `server/src/agents/dashboards/dashboards.service.ts` — `view()` sets `home.machine` from `env.BM_MACHINE_NAME` (trimmed; `''` → `null`)
- Test: `test/github/github-graphql.test.ts` (the `toRow` suite; fixtures in `test/helpers/github.ts`), `test/dashboards/dashboards-routes.test.ts`

**Interfaces:**
- Consumes: `parseOriginStamp`, `PrOrigin`, `DashboardsView.home.machine` (Task 4).

- [ ] **Step 1: Failing tests:**
  - `toRow carries the origin` — a fixture node with a stamped `body` → `row.origin` equals the parsed value; `body: null` → `origin: null`.
  - `the PR queries select body` — `PR_LIST_QUERY` matches `/\bbody\b/` (as `:236` asserts `createdAt`), and the query `readPull` sends
    (`pulls.query.ts:102`, captured as `sent.query` the way `:478` does) does too.
  - `view() home.machine` — env `BM_MACHINE_NAME=' mac '` → `'mac'`; unset → `null`.
- [ ] **Step 2: Run** those suites — FAIL.
- [ ] **Step 3: Implement.** Update every fixture that builds a `GqlPullRequest` or `PullRequestRow` (`grep -rl "headRefOid\|canUpdateBranch" test/`). The body
  never leaves `toRow` — only `origin` goes on the wire (comment says why: a PR body can be long and is not the page's to draw).
- [ ] **Step 4: Run** the touched suites, `pnpm run typecheck`, and every suite `grep -l "toRow\|PullRequestRow\|DashboardsView" test/` names — PASS.
- [ ] **Step 5: Commit** `feat(server): PR rows carry their origin stamp; dashboards view names Home's machine`.

### Task 6: Client — the `session ↗` link on the PR card

**Files:**
- Modify: `client/src/components/github/PrRow.tsx` (meta line, ~line 140), `client/src/components/github/PullRequestsView.tsx` (consume `useDashboards()`,
  pass it down), `client/src/components/github/pr-layout-props.ts` (`PrLayoutProps`, `:18`, gains the field), `.claude/DESIGN.md` §8.11 (the meta line's literal shape, `:1264-1266` — always, not only
  for a new class)
- Test: `test/github/pr-row.test.tsx` (row render), `test/github/prs-view.test.tsx` (the view's fetch and its failure)

**Interfaces:**
- Consumes: `resolveOrigin`, `OriginTarget`, `PullRequestRow.origin` (Tasks 4–5), `useDashboards()` (`client/src/hooks/useDashboards.ts:17` — the
  one home of that read, `board.md`; never a hand-rolled `fetchDashboards()`), `shortSession` (`client/src/lib/tracker.ts`),
  `sessionUrl(linkBase, id)` (`client/src/lib/agents.ts:510`), Settings `linkBase`.
- Produces: `dashboards: DashboardsView | null` on `PrLayoutProps`, the one name used from `PullRequestsView` down to `PrRow`.

Behaviour (spec §3): a meta item after `opened <age>`, styled `prs-textlink` as `PrResolveLine` is, `target="_blank" rel="noreferrer"`.

- [ ] **Step 1: Failing tests:**
  - `home origin links through linkBase` — origin `{ session: 's1', machine: 'mac' }`, view home machine `mac`, no remotes, Settings `linkBase`
    `http://127.0.0.1:5174` → an anchor `session ↗` with `href` `http://127.0.0.1:5174/?session=s1`; no label.
  - `home origin with a remote configured is labelled` — same, `home.label: 'Studio'`, one remote → text `session ↗ (Studio)`.
  - `remote origin links to that dashboard, labelled` — remote `linux` at `http://linux.tail:5174` → `href` `http://linux.tail:5174/?session=s1`, text
    `session ↗ (linux)`.
  - `unresolved origin is plain text` — id `7f3c2b1a-0d4e-4c55-9a1e-3b2f6c8d9e01`, `machine: 'gone'` → text `session 7f3c2b1a`, no anchor, `title`
    `session 7f3c2b1a-0d4e-4c55-9a1e-3b2f6c8d9e01 on gone`; with `machine: null` (and a remote, so it stays unresolved) → `title`
    `session 7f3c2b1a-0d4e-4c55-9a1e-3b2f6c8d9e01, machine not recorded`.
  - `link sits before the run-warning pill` — a row with both: the session item precedes the pill in DOM order.
  - `orchestrate items` — origin with two items → the driver link plus a disclosure listing `item 3 ↗`, `item 5 ↗`, each `href` `…/?session=<item session>`.
  - `no origin → meta line unchanged` — the existing snapshot of the meta line still matches.
  - `dashboards view failure` — `fetchDashboards` rejects (`prs-view.test.tsx`) → the list renders and the row shows the plain-text id.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** `PullRequestsView` reads `useDashboards().view`; a `null` view means unresolved, and nothing gates the PR list on it. Update
  DESIGN.md §8.11's meta-line shape to `… · opened <age> · session ↗ [(<label>)]`.
- [ ] **Step 4: Run** the touched suites, plus every suite `grep -l "PrRow\|PullRequestsView\|fetchDashboards" test/` names (source guards count symbols
  and callers — CLAUDE.md "Touched includes the source guards") — PASS. `pnpm run typecheck`.
- [ ] **Step 5: Commit** `feat(client): PR card links to its origin session`.

### Task 7: Docs

**Files:**
- Modify: `docs/subsystems/board.md` (GitHub page, PR card meta line), `docs/subsystems/api.md` (`PullRequestRow.origin`, `DashboardsView.home.machine`),
  the spec's §2 (record the deviation above in one paragraph)

- [ ] **Step 1:** Write the sections; cite `docs/subsystems/`, never `docs/superpowers/`, from lasting docs.
- [ ] **Step 2:** Run `pnpm run test:jest -- test/guards` (doc-link and docs guards) — PASS.
- [ ] **Step 3: Commit** `docs: PR origin session link`.

### Task 8: `/ui-verify`

- [ ] **Step 1:** Run `/ui-verify` against the spec's §3 sketch: a stamped PR (seed one fixture row, or point the board at a repo with a stamped PR), an
  unresolved one, an orchestrate PR with items, and an unstamped one. Live data has none until skills ship, so a fixture is expected.
- [ ] **Step 2:** Fix what it finds, re-run the touched suites, commit.

After merge: `pnpm run plugin:sync` on both machines — skills changes do nothing until then (CLAUDE.md invariant). Set `BM_MACHINE_NAME` on every machine
whose PRs should resolve when more than one dashboard is configured.
