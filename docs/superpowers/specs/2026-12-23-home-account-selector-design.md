# Home account selector — design

## Intent

One Mac can hold several Claude logins, and claude-agents-dashboard already lists them and starts a session on any of them. backlog-manager cannot choose: the
`Account` field in Settings › Edit Home is free text that is only displayed, and every launch runs on the dashboard's default account. The user wants to pick a
real account there and have this board's launches run on it, while their own dashboard sessions, routines and audit-manager stay on the dashboard's default.

## Goals

- `Account` on the Home sheet is a select of the accounts the home dashboard lists. Its first option, `Dashboard default`, is today's behaviour.
- Every new session this board starts on Home runs on the picked account: item, orchestrate, Jira, PR resolve, stop.
- The meters, the usage hold and the tick's usage cap each read the limits of the account that work runs on.
- A resumed run stays on the account it was running on, whatever is picked by then.
- With nothing picked, the spawn bodies are byte-identical to today's.

## Non-goals

- Ticks do not move. A tick works inside its own session, which a dashboard routine starts, so it stays on the dashboard's account for routines.
- No account choice per launch, and no switching by itself at a usage limit.
- Remote machines keep their free-text label. The dashboard's own default is never written.
- No change in claude-agents-dashboard. Adding or signing in an account stays in its Settings.

**Anti-goal:** work running on an account other than the one shown, without a word. Where the account cannot be honoured, the launch is refused.

## Approaches

| Way | Trade-off |
|---|---|
| **A. The board stores its choice and sends it per launch — picked** | Moves only this board's work. Touches the launch, usage and resume code. |
| B. The select writes the dashboard's default (`POST /api/accounts/default`) | Far less code, but also moves routines, audit-manager and sessions started in the dashboard. |
| C. As A, with the account also kept in each run file | Needs a run-file field for something the dashboard already answers per session. |

## Design

**Setting.** The `dashboards` document's `home` gains `accountId`, the dashboard's `accountUuid`. On save the server also writes the account's name into the existing
`account`, so every place that shows the label keeps working and still has a name while the dashboard is down. Picking `Dashboard default` clears both.

**Listing.** `GET /api/dashboards/accounts` proxies the home dashboard's `GET /api/accounts` (new outbound read, 5 s limit), reduced to id, name, plan, signed-in and the
two window percentages, plus the default's id. It answers `null` when BM_AGENTS is off, the dashboard is unreachable, or it is too old to have the route.

**The sheet.** An option reads like `Studio Secondary · Max 5× · 5 h 15 % · week 6 %`; `Dashboard default` names the account it currently means. An account with no login is
listed but disabled. A stored account the dashboard no longer lists stays selected and is marked `not found`. With fewer than two accounts, or no answer, the sheet draws
today's text field; if an account is stored, it draws the select with that one and `Dashboard default`, so the pick can always be undone.

    Account
    [ Studio Secondary · Max 5× · 5 h 15 % · week 6 %   v ]
    New sessions this board starts on Home run on this account.

**Launching.** Home's `POST /api/spawn` bodies gain `account: <accountId>` when one is stored, and no key otherwise. A remote's body never carries it.

- The dashboard's 409 (`account is not signed in`, `unknown account`, …) is relayed as other refusals are, with the account's name. Never retried without the account.
- Settings unreadable (Mongo down): a new launch is refused with the store's 503. **Stop is the exception:** it goes out without an account, because ending a run must
  not depend on the store.
- `openDesktop` sends no account: it hands over an existing session, which stays on its own.
- A launch into the desktop app runs its first turn on the picked account; later turns use the login of the window that opens it. The dashboard cannot change that.

**Resuming a run.** A resume starts a new driver, but that driver continues item sessions with `claude -p --resume`, which Claude refuses on another login. So `resume()`
takes the account from the old driver's session: `run.driver.sessionId` → `GET /api/sessions/:id/row` → `accountUuid`. If the run has no driver or the row names no
account, it uses the picked account. If the row cannot be read at all, the resume fails like any other unreachable-dashboard refusal. This holds for board and watchdog.

**Usage.** With an account picked, Home's reading comes from that account's entry in `GET /api/accounts` and from `GET /api/usage/profile?account=<id>`; otherwise from the
two routes used today. The 60 s cache is keyed by url and account, so a switch shows the new numbers at once. The watchdog judges a crashed run by the limits of the
account that run will resume on, so it reads once per account per sweep instead of once per sweep.

**The hold file.** `usage-hold.json` is written when a session dies on the limit, and names no account: a hold from the old account would block the new one until its reset,
which defeats switching at a limit. `orchestrate.mjs` therefore stamps `accountUuid`, read from the login its own sessions use (`$CLAUDE_CONFIG_DIR/.claude.json`, else
`~/.claude.json`). `orchestrate.mjs`, `tick.mjs` and the server ignore a hold stamped with another account than the one in question; for the two tools that is the
login they run on themselves. A hold without a stamp, or a tool that cannot tell its own account, keeps today's rule: the hold counts.

**The tick.** `tick.mjs` asks for its cap with `GET /api/dashboards/usage?account=<its own account>`. Without the parameter the route answers for the dashboard's default,
as today, so an older installed skill keeps working. An account the dashboard does not list is no reading, which leaves the cap open, as every missing reading does.

## Constraints

- The skill change reaches runs only after merge, push and `pnpm run plugin:sync`. Until then holds carry no stamp and block every account: too careful, never too loose.
- The browser gets no folder, e-mail, token or dashboard URL.
- Rules to follow and update: `.claude/rules/dispatch-watchdog.md`, `orchestrator.md`, `board.md`, `skills.md`; docs `docs/subsystems/api.md` and `board.md`.

## Tests that prove it

- Nothing picked: every home spawn body equals today's. Picked: each of the launch paths carries the id; a remote's never does.
- Switch from A to B with a paused run on A: the resume carries A, the next new launch B.
- Hold stamped A: B's runs resume and dispatch, A's do not. Unstamped: both are held.
- A tick on A with the board set to B is capped and held by A's numbers only.
- A refused account gives one 409 naming it, and one spawn call, not two. Mongo down: a launch answers 503, Stop still goes out.
- Sheet: two accounts, one account, no answer, stored account missing, account without a login.

## Left to the builder

Names of new types, where the account is resolved (one helper beside the spawn), and what happens to one account's hold when another's overwrites the single file: the
meter still covers it, so replacing it is acceptable.
