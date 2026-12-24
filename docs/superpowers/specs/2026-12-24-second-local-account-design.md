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
- The entry that already exists becomes one with no migration. Until an account is picked it runs on the dashboard's default, as Home does.

**Anti-goal:** a session on an account other than the one shown. A refused account is a refused launch, never retried without it (#919's rule).

## Non-goals

- Entries on other machines keep the text label and today's rules. The Linux entry does not change.
- Jira runs and PR resolve have no `Run on`, so they stay on Home's account. So does the short session a Stop starts to clean up. Ticks stay on the dashboard's
  default.
- No switching by itself at a usage limit, and no change in claude-agents-dashboard.
- The Runs page does not name a run's account.

## Approaches

| Way | Trade-off |
|---|---|
| **A. An entry with Home's address counts as this machine — picked** | Works fully and reuses Home's launch path. Every place that reads "home" as "the one Home entry" has to be checked. |
| B. It stays another machine, plus the account and a fix for the 403 | Less code. But tracker projects and PR mode only, and it skips Home's lock: two runs could work in one checkout. |
| C. An account choice under Home on the launch sheet | No second entry, so not the list the user asked for. |

## Design

**What makes an entry local.** Its URL equals `BM_AGENTS_URL`, compared as origins. `localhost`, `127.0.0.1`, `[::1]` and `host.docker.internal` count as one
host, since the server in Docker and the person in a browser name this Mac differently. The test is one function in `shared/`, used by both sides. It is judged
on every read and never stored, so changing either address changes the answer. `GET /api/dashboards` marks each entry with `local`.

**The server's model.** `Machine.home` already decides nearly every branch, and from now on means "this machine". A local entry is `home: true` with its own id,
label, `accountId`, models and efforts, and with Home's URL and token. It has no `host` and no `bmUrl`. The Home entry itself is the one with id `home`. A
request without `machine` is still Home's, byte for byte.

| Place | Change |
|---|---|
| Launch (item, orchestrate) | Home's path as it is; the body carries the entry's `accountId`, or no `account` key when none is picked |
| Locks and starting marks | the run file and the starting mark are per project already; the reservation between two clicks (`spawningKey`, #719) is per machine id, so every entry of this machine must share Home's key |
| Dispatch record | stores `home`, so Stop works with the database down and after the entry is deleted |
| Offers | a local entry is judged like Home. A files project now gets Home and every local entry; usage is read once there are two |
| Health, usage | Home's time limits, one usage reading per account |
| Resume | none: it already takes the account from the driver's session |
| PR origin links, remote claim badges | skip local entries: a claim or PR made on this machine is Home's |

**Saving.** `POST /api/dashboards/entries` takes `accountId` on a local entry, by the rules and with the refusals `POST /home` has: checked against the
dashboard's list, stored with its name in `account`, never sent together with `account`. On an entry that is not local it is a 400. An edit that sends neither
key keeps the stored pick, so a rename saves while the dashboard is down. An edit that moves the entry to another address drops the pick.

**The sheet.** While the URL typed is Home's, `Account` is Home's select (same texts and fallbacks), Board URL and Machine name are hidden because nothing reads
them, and the token hint gives way to `This machine: uses Home's token.` The select's hint is `New sessions started on this entry run on this account.` Changing
the URL to another machine brings the usual fields back.

**The list.** A local entry shows the `this machine` pill Home has, and its detail shows Home's token line. In `Run on` both cards show the `home` pill; the
label and the account tell them apart. Picking a local entry locks nothing.

## Constraints

- No route takes a URL to call: the account list is always Home's own (`GET /api/dashboards/accounts`).
- Rules and docs to update: `.claude/rules/dispatch-watchdog.md`, `board.md`; `docs/subsystems/api.md`, `board.md`, `invariants.md`.

## Tests that prove it

- Same-address test: equal origins, each alias, another port, another host, a Home URL that is not set.
- Picked: item and orchestrate launches carry the entry's account, and in-place, merge and branch modes are accepted. A remote's body still never carries one.
- A run live or starting on Home refuses one on the local entry for that project, and the other way round. Two clicks at once give one spawn.
- A files project offers both; the suggestion follows usage. With only Home configured, offers and spawn bodies equal today's.
- Stop on an item started on the local entry: with the store down, and with the entry deleted.
- Saving: each refusal, an edit that keeps the pick, a move to another address that drops it.
- Sheet: local with two accounts, with no list, and the URL switched both ways. `Run on`: `machine` is sent for a local entry and left out for Home.

## Left to the builder

The function's name and file, and whether `Machine` needs a helper to say "the Home entry" where `home` used to mean it.
