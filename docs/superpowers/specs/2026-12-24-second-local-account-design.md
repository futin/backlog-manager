# A second dashboard entry for this machine — design

## Intent

One Mac holds two Claude accounts. Since #919 Home can run on either, but only one at a time, so using the other means editing Settings first. The user wants
both in the list and to choose per launch. An entry added for this today (`TimifySecondary`, Home's own address) is treated as another machine: its account is a
text label, and no launch gets through, because the board asks "that machine's" board for its projects and gets a 403.

## Goals

- An added entry whose Dashboard URL is Home's own is a **local entry**: this machine, on its own account. It has Home's account select.
- A launch on it does everything Home's does: files and tracker projects, every finish and merge mode, the desktop app. Only the account differs.
- `Run on` offers it beside Home with that account's usage, and the suggestion can choose between the two.
- Home and its local entries share one lock: one run per project on this machine, whichever account it runs on.
- The entry that already exists becomes one with no migration. Until an account is picked it runs on the dashboard's default, as Home does. Its stored text
  `account` ("Timify Secondary") is not a pick: a local entry reads `account` only beside an `accountId`, so until one is picked it shows what Home shows
  with nothing picked, and its select starts on the default.

**Anti-goal:** a session on an account other than the one shown. A refused account is a refused launch, never retried without it (#919's rule).

## Non-goals

- Entries on other machines keep the text label and today's rules. The Linux entry does not change.
- Jira runs and PR resolve have no `Run on`, so they stay on Home's account. So does the short session a Stop starts to clean up. Ticks stay on the dashboard's
  default.
- No switching by itself at a usage limit, and no change in claude-agents-dashboard.
- The Runs page does not name a run's account.
- A tailnet or LAN name for this Mac is not in the alias set below: such an entry stays a remote, with today's rules.

## Approaches

| Way | Trade-off |
|---|---|
| **A. An entry with Home's address counts as this machine — picked** | Works fully and reuses Home's launch path. Every place that reads "home" as "the one Home entry" has to be checked. |
| B. It stays another machine, plus the account and a fix for the 403 | Less code. But tracker projects and PR mode only, and it skips Home's lock: two runs could work in one checkout. |
| C. An account choice under Home on the launch sheet | No second entry, so not the list the user asked for. |

## Design

**What makes an entry local.** Its URL equals Home's effective URL — `BM_AGENTS_URL`, or `http://127.0.0.1:4173` when that is unset (`readAgentsConfig`) —
compared as origins. `localhost`, `127.0.0.1`, `[::1]` and `host.docker.internal` count as one
host, since the server in Docker and the person in a browser name this Mac differently. The test is one function in `shared/`, used by both sides. It is judged
on every read and never stored, so changing either address changes the answer. A Home URL that does not parse makes no entry local; the function never throws.
`GET /api/dashboards` marks each entry with `local`.

An entry that stops being local without an edit (Home's URL changes) is read as a remote: the reader keeps the row and its launches take the remote path with no
account. Its stored `accountId` is ignored, not dropped, so the pick returns if the address matches again, and while it is stored the `account` beside it is
not shown as a label either: a remote's text `account` is read only when no `accountId` sits beside it. Its next save stores no `accountId` (the save rules
below).

The reader never drops a row for its `accountId`. On read, an `accountId` that is not a well-formed id is dropped as a key and the row kept, as
`normaliseHome` does for Home; a well-formed one is kept on every row, local or not. The route's 400s below belong to the route alone, not to the shape
check the reader shares with it.

**The server's model.** `Machine.home` already decides nearly every branch, and from now on means "this machine". A local entry is `home: true` with its own id,
label, `accountId`, models and efforts (display-only, as Home's are: Home's path narrows nothing), and with Home's URL and token. It has no `host` and no
`bmUrl`. The Home entry itself is the one with id `home`. A request without `machine` is still Home's, byte for byte.

| Place | Change |
|---|---|
| Launch (item, orchestrate) | Home's path as it is; the body carries the entry's `accountId`, or no `account` key when none is picked |
| Locks and starting marks | the run file and the starting mark are per project already; the reservation between two clicks (`spawningKey`, #719) is per machine id, so every entry of this machine must share Home's key |
| Dispatch record | stores `home`, so Stop works with the database down and after the entry is deleted |
| Offers | a local entry is judged like Home. A files project now gets Home and every local entry; usage is read once there are two (today's shortcut in `offers()` returns Home alone for a files project or a single machine) |
| Health, usage | Home's time limits, one usage reading per account. Two entries on one account (a local entry on Home's account included) are allowed and share that reading |
| Usage-hold pill on Runs | stays Home's pick |
| Resume | none: it takes the account from the driver's session. A run whose driver cannot be placed resumes on Home's pick, as today; accepted, since the Runs page shows no account (non-goal) |
| PR origin links, remote claim badges | skip local entries: a claim or PR made on this machine is Home's |
| `DashboardsService.machine(id)` | finds a local entry by its id too (today it matches only `!m.home`) |
| Client `useRunOn` | sends `machine` for a local entry (today only for `!offer.home`), and still none for Home |

**Saving.** `POST /api/dashboards/entries` takes `accountId` on a local entry, by the rules and with the refusals `POST /home` has: checked against the
dashboard's list, stored with its name in `account`. Locality is judged on the URL in the request. Unlike the route's other optional keys, `accountId: null`
is not "absent": it clears, as on `POST /home`.

| Request | Local entry | Not local |
|---|---|---|
| `accountId` absent | keeps the stored `accountId` and its `account` name, so a rename saves while the dashboard is down; a stored text `account` with no `accountId` is dropped | stores none |
| `accountId: null` | clears both: back to the dashboard's default | stores none |
| `accountId: "<id>"` | checked, stored with its name | 400 `accountId is only for an entry on this machine's dashboard` |
| `account` with any value but absent or `null` | 400 `a dashboard on this machine picks its account; it takes no account text` | as today: the text label, whole-row replace |

An edit that moves the entry to another address is then a not-local save, so the pick is dropped.

**The sheet.** While the URL typed is Home's, `Account` is Home's select (same texts and options, except the hint). Where Home's sheet would draw its
free-text fallback (no list, or one account, and nothing stored), a local entry draws no Account field and its save sends neither key. Board URL and Machine
name are hidden because nothing reads them, and the token hint gives way to `This machine: uses Home's token.` The select's hint is `New sessions started on this entry run on
this account.` A local save sends Board URL and Machine name blank, so the stored row gets the defaults. Changing the URL to another machine brings the usual
fields back, blank.

**The list.** A local entry shows the `this machine` pill Home has, and its detail shows Home's token line. In `Run on` both cards show the `home` pill; the
label and the account tell them apart. Picking a local entry locks nothing.

## Constraints

- No route takes a URL to call: the account list is always Home's own (`GET /api/dashboards/accounts`).
- Rules and docs to update: `.claude/rules/dispatch-watchdog.md` (the stored row shape, "a machine id is `home` or a remote's `name`", "a remote's
  `Machine.accountId` is always `null`"), `board.md`; `docs/subsystems/api.md`, `board.md`, `invariants.md`. The "no document: home only, no usage fetched"
  clause stays true: with no document there is no local entry.

## Tests that prove it

- Same-address test: equal origins, each alias, another port, another host, `https` against `http`, a Home URL that does not parse (none local). With
  `BM_AGENTS_URL` unset, `http://localhost:4173` is local.
- Reader: a malformed `accountId` is dropped and the row kept; a well-formed one on a not-local row is kept and its `account` is not shown as a label.
- An entry with a text `account` and no `accountId` reads as nothing picked; its launch body has no `account` key.
- An entry with a stored pick whose URL no longer matches Home's: remote path, no `account` sent; matching again brings the pick back.
- A run started on a local entry whose driver cannot be placed resumes on Home's pick.
- Picked: item and orchestrate launches carry the entry's account, and in-place, merge and branch modes are accepted. A remote's body still never carries one.
- A run live or starting on Home refuses one on the local entry for that project, and the other way round. Two clicks at once give one spawn.
- A files project offers both; the suggestion follows usage. With only Home configured, and with Home plus a real remote on a files project, offers and
  spawn bodies equal today's and no usage is read.
- Stop on an item started on the local entry: with the store down, and with the entry deleted.
- Saving: every row of the saving table, each `POST /home` refusal, a move to another address that drops the pick.
- Sheet: local with two accounts; with no list and nothing stored, no Account field and a save that sends neither key; the URL switched both ways.
- `Run on`: `machine` is sent for a local entry and left out for Home.

## Left to the builder

The function's name and file, and whether `Machine` needs a helper to say "the Home entry" where `home` used to mean it.
