# Home account selector — design

## Intent

One Mac can hold several Claude logins, and claude-agents-dashboard already lists them and starts a session on any of them. backlog-manager cannot choose: the
`Account` field in Settings › Edit Home is free text that is only displayed, and every launch runs on the dashboard's default account. The user wants to pick a
real account there and have this board's launches run on it, while their own dashboard sessions, routines and audit-manager stay on the dashboard's default.

## Goals

- `Account` on the Home sheet is a select of the accounts the home dashboard lists. Its first option, `Dashboard default`, is today's behaviour.
- Every new session this board starts on Home runs on the picked account: item, orchestrate, Jira, PR resolve, and the session a Stop starts to clean up.
- The meters, the usage hold and the tick's usage cap each read the limits of the account that work runs on.
- A resumed run stays on the account it was running on, whatever is picked by then.
- With nothing picked, every spawn body except a resume's is byte-identical to today's (a resume names its run's account, below).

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

**Setting.** The `dashboards` document's `home` gains `accountId`, the dashboard's `accountUuid`. On save the server also writes the account's name into the
existing `account`, so every place that shows the label keeps working while the dashboard is down. A later rename in the dashboard shows in the sheet at once
and elsewhere only when an account is next picked and saved. `POST /api/dashboards/home` takes `accountId`, checked against the dashboard's list:

| Body | Answer |
|---|---|
| a listed, signed-in id | stored, with its name |
| `null` | clears `accountId` and `account` |
| an id not listed, or a value that is no id | 400 `unknown account` |
| an account without a login | 400 `<name> has no login on this machine` |
| the list cannot be read | 502 `cannot check the account: the dashboard did not answer` |
| `account` text alone | stored as today, and clears `accountId` |
| `account` and `accountId` together | 400 `send account or accountId, not both` |

With the select drawn, the sheet never sends `account`, and sends `accountId` only when it changed, so a label or model edit keeps the pick and still saves while
the dashboard is down. With the text field drawn it sends `account` as today.

**Listing.** `GET /api/dashboards/accounts` proxies the home dashboard's `GET /api/accounts` (new outbound read, 5 s limit) as `{ accounts, defaultId }`: per
account the id, name, plan, signed-in and the two window percentages. `accounts` is `null` when BM_AGENTS is off, the dashboard is unreachable, or it is too old
to have the route.

**The sheet.** A select, with these texts; a part the dashboard does not know (plan, percentages) is left out with its separator:

| Option | Text |
|---|---|
| Account | `Studio Secondary · Max 5× · 5 h 15% · week 6%` |
| Default | `Dashboard default · Studio Main`, or `Dashboard default` when the dashboard names none |
| No login (disabled) | `Studio Secondary · no login`; still selected when it is the stored one |
| Stored, and missing from a list that was read | `Studio Secondary · not found`, still selected |
| Stored, and the list could not be read | `Studio Secondary`, still selected |

Hint: `New sessions this board starts on Home run on this account.` With fewer than two accounts, or `accounts: null`, the sheet draws today's text field and
hint. If an account is stored, it draws the select even then, with that account and `Dashboard default`, so the pick can always be undone.

**Launching.** Home's `POST /api/spawn` bodies gain `account: <accountId>` when one is stored, and no key otherwise. A remote's body never carries it.

- The dashboard's 409 (`account is not signed in`, `unknown account`, …) is relayed as `<name>: <the dashboard's sentence>`. Never retried without the account.
  Only a body that carried `account`, refused for its account, gets the name. For an account other than the picked one (a resume) the name is read from the
  dashboard's list then; if that read fails, the sentence goes out alone.
  On a watchdog resume it counts as any refused spawn does today.
- Settings unreadable (Mongo down): a new launch is refused with the store's 503. **Stop is the exception:** it goes out without an account, because ending a
  run must not depend on the store.
- `openDesktop` sends no account: it hands over an existing session, which stays on its own.
- A launch into the desktop app runs its first turn on the picked account; later turns use the login of the window that opens it. The dashboard cannot change that.

**Resuming a run.** A resume starts a new driver, but that driver continues item sessions with `claude -p --resume`, which Claude refuses on another login. So
`resume()` takes the account from the old driver's session: `run.driver.sessionId` → `GET /api/sessions/:id/row` → `accountUuid`. If the run has no driver or
the row names no account, it uses the picked account. In full:

| Row read | The resume's `account` |
|---|---|
| a uuid | that one, also with nothing picked: the dashboard's default may have changed since |
| no driver, a 404, `null` (Unknown), or no key (the dashboard knows one account) | the picked account; none when nothing is picked |
| any other failure | no resume: the 502 every unreachable-dashboard refusal gives |

Unknown cannot happen to a run this board started, because the dashboard records every launch. This holds for board and watchdog resumes. The first row needs no
settings, so Mongo being down adds no refusal there.

**Usage.** With an account picked, Home's reading comes from that account's entry in `GET /api/accounts` and from `GET /api/usage/profile?account=<id>`;
otherwise from the two routes used today. This is for the meters, the offers and the watchdog; the tick's route never follows the pick (below). The 60 s cache
is keyed by url and account, so a switch shows the new numbers at once. The watchdog judges a crashed run by the limits of the account that run will resume on:
one row read per stale run, then one usage read per account, per sweep. If a run's account cannot be read, every hold counts for it.

**The hold files.** `usage-hold.json` is written when a session dies on the limit, and names no account: a hold from the old account would block the new one
until its reset, which defeats switching at a limit. So each account gets its own file: `orchestrate.mjs` writes `usage-hold-<accountUuid>.json` beside it,
taking the id from `oauthAccount.accountUuid` in the login its own sessions use (`$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`), and
`usage-hold.json` when it finds none, or a value that is not letters, digits and dashes. The rule that a write never shortens a later hold applies within one file, so an item's `limit.until` is always its own
account's.

- A reader takes the later of `usage-hold.json`, which counts for every account, and the file of the account in question. When it does not know that account,
  every file counts.
- `orchestrate.mjs` and `tick.mjs` ask for the login they run on themselves; the watchdog for the run's account.
- The runs route, which draws the pill, asks for the picked account. With `Dashboard default` that is the default's id, which the sweep reads
  from the dashboard's account list whenever nothing is picked. With no such reading in the last 10 minutes, or with the settings unreadable, every file counts. If that
  account is free but the last sweep held a crashed run back for another one, the pill shows that hold. The route still calls no dashboard.

**The tick.** `tick.mjs` asks for its cap with `GET /api/dashboards/usage?account=<its own account>`. Without the parameter the route answers for the
dashboard's default, as today, so an older installed skill keeps working. `tick.mjs` leaves the parameter out when it cannot tell its own account. The value is
matched against the dashboard's list, and one that is not there is no reading, which leaves the cap open as every missing reading does. So is
a failed read of the list. A dashboard too old to have the list (404) knows one account, so there the route answers as without the parameter and the cap keeps
working.

## Constraints

- The skill change reaches runs only after merge, push and `pnpm run plugin:sync`. Until then holds go to
  `usage-hold.json` and block every account: too careful, never too loose. The other way round (skill synced, server not rebuilt) the server does not
  see the new files, and only the dashboard's percentages hold a run: rebuild the stack first.
- The browser gets no folder, e-mail, token or dashboard URL.
- Rules to follow and update: `.claude/rules/dispatch-watchdog.md`, `orchestrator.md`, `board.md`, `skills.md`, `tick.md`; docs `docs/subsystems/api.md`,
  `board.md` and `skills.md`; the skill's `references/usage-limit.md`.

## Tests that prove it

- Nothing picked: every home spawn body but a resume's equals today's. Picked: each of the launch paths carries the id; a remote's never does.
- Switch from A to B with a paused run on A: the resume carries A, the next new launch B.
- A hold in A's file: B's runs resume and dispatch, A's do not. In `usage-hold.json`: both are held. B's earlier limit beside A's later one: each keeps its own.
- With the board set to B, a tick on A is capped by A's percentage. It is held by A's file and not by B's.
- Every row of the save table and of the resume table.
- A refused account gives one 409 naming it, and one spawn call, not two. Mongo down: a launch answers 503, Stop still goes out.
- Sheet: two accounts, one account, no answer, stored account missing, account without a login.

## Left to the builder

Names of new types, and where the account is resolved (one helper beside the spawn).
