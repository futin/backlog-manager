# The review procedure

The one description of how a change is reviewed: scope → dispatch every group → merge → one coverage retry → check each new finding and `[risk]` clean claim →
result. `/backlog-review`, `backlog-orchestrate` §7 and `backlog-execute`'s `pr`-mode §7 all follow this file with their own parameters, and none of them
describes dispatch itself — three copies of these steps would drift into three different reviews. Read it in full before the first review of a session.

A reference file is read with the Read tool and never has `${CLAUDE_PLUGIN_ROOT}` filled in: replace it in any command copied from here with the absolute
path the calling SKILL.md's own commands show (the plugin root is the directory that holds `skills/`). Every command below calls the tool as

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-review/tools/review.mjs" <subcommand> …
```

## Parameters

The caller fills these in; every `<name>` below is one of them.

| parameter | what it is |
| --- | --- |
| `tree` | absolute path of the tree under review — every git read and every reviewer is scoped to it |
| `base` | the branch the change is measured against (a local branch; the caller has already checked it resolves). Its short name: `scope` reads the branch, never a tag of the same name |
| `item` | absolute path of the item file, or of a snapshot of it; absent for a review with no item |
| `mode` | `full`, or absent — absent lets `scope` review incrementally from this branch's last complete review when it can |
| `report` | absolute path of the merged report, ending `.md`, outside the repo |
| `group report pattern` | where group `<n>` writes its report: `report` with `.md` replaced by `.g<n>.md` (`merge` reads the group number from that suffix) |
| `manifest path` | where `scope` writes the manifest, beside `report` |
| `config` | the reviewer config: the review flags as given (`--review-mode …`), or `--review-config <json>`, or nothing (then `scope` reads `review.json`) |
| `outcome` | `present` when the item has a `## Outcome` section to read, `none` when it has none (or there is no item) |
| `refused calls file` | absolute path of the list of calls the change's session was refused; only `backlog-orchestrate` sets it, and only when there were some |

## 1. Scope — `review.mjs scope`

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-review/tools/review.mjs" scope --tree <tree> --base <base> --out <manifest path> \
  [--item <item>] [--mode full] <config>
```

It prints one JSON line, `{"mode":…,"files":n,"review":r,"skip":s,"groups":g}`, and on stderr the reason a review fell back to full
(`full review: <reason>`). Exit `1` is a bad flag or a git failure, named on stderr: stop and hand that line to the caller — nothing was dispatched.

- **`"noChange":true`** (an incremental scope whose branch has not moved since its last review, and whose item, when there is one, is the one that review
  checked — another item, or an edited one, is a full review instead): stderr carries
  `no changes since the last review (<report path>) — its verdict stands: <verdict>`. Return that sentence to the caller and stop. Nothing is dispatched
  and nothing is merged.
- **`"files":0`** otherwise: the diff is empty. Return that to the caller and stop — what an empty diff means is the caller's call (standalone: nothing to
  review; orchestrate and execute: a failure, since they commit before they review).
- **`"groups":0`** with files: every file was skipped and there is no item and no earlier finding to re-check. Dispatch nothing and go straight to
  §3, with no `--reports`.

Read the groups out of the manifest — only what dispatch needs, never the whole file list:

```bash
node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify({from:m.from,to:m.to,mergeBase:m.mergeBase,mode:m.mode,config:m.config}));for(const g of m.groups)console.log(JSON.stringify(g))' <manifest path>
```

The first line is the pair every reviewer diffs, the mode and the resolved reviewer config; each group line after it carries `n`, `label`, `files`,
`model`, `effort`, `rerun` and `earlier` (the earlier findings handed to it).

`scope` decides how many groups there are; never join, split or drop one here. It folds neighbouring groups while the result stays within 10 files and 800
changed lines, then, when the config sets `maxGroups` (`--review-max-groups`), joins the smallest neighbours until that many are left. The cap wins over both
limits: a group past them is expected, and every reviewed file is still in exactly one group. In `split` mode the model is picked after the joining, so small
neighbours that together pass `smallMaxLines` go to the big pair, with or without a cap.

## 2. Dispatch every group in one message

Dispatch one `backlog-manager:backlog-reviewer` per group whose `rerun` is not `false`, **all of them in one message** — one assistant turn holding every
Agent call, so they run in parallel and the review takes as long as its slowest group, not the sum. Never one per turn, and never in the background: wait
for every one inside this turn. Each dispatch carries:

- the five fields the agent requires: `worktree` — `<tree>`; `base` — `<base>`; `from` and `to` — the manifest's; `report path` — the group report
  pattern with this group's `<n>`;
- `group` — `<n> of <N>`, then this group's `files`, one per line;
- `manifest path` — `<manifest path>`;
- `item file path` — `<item>`, when the caller has an item;
- `item checks: yes` — group 1 only, and only when there is an item;
- `earlier findings` — this group's `earlier` entries, each as `<id> — <path>:<line> — <severity>: <text>` (no location for an item-level
  one) with its `anchor:` line, or `none`. An earlier Minor (an incremental review and a §5 `--previous` round carry open Minors forward) is
  `<id> — <path>:<line> — Minor [<kind>]: <text>` with no `anchor:` line;
- `outcome: none` — when `outcome` is `none` and there is an item;
- `refused calls file` — `<refused calls file>`, group 1 only, and only when the caller set it. Never read that file here.

Pass the group's `model` and `effort` as the Agent tool's own `model` and `effort` parameters — never as prompt text, where nothing would act on them. A
`null` value is the agent's own default: omit that parameter. A dispatch refused for its `model` or its `effort` (the tool rejects the value) is re-sent
once without the refused field, and step 3 adds `--fallback <n>:model` or `--fallback <n>:effort` for it, so the merged report says which group ran on
what.

Read only each reviewer's returned verdict line, never a report file: `merge` reads the reports.

**When the dispatches come back as launched, not finished, hold the turn with short waits.** Where an Agent call blocks until its agent is done, this turn
already waited: skip this. Some hosts (the desktop app) start every agent in the background whatever the call says, and then wake the session once per finished
agent, each time at the price of the whole context. So never end the turn on a launched agent. In the next message send this Bash command 24 times, as 24
separate foreground calls, and nothing else in that message:

```bash
i=0; while n=$(grep -liE '^verdict:[[:space:]]*[a-z]' <the dispatched groups' reports> 2>/dev/null | wc -l); [ $n -lt <how many> ] && [ $i -lt 12 ]; do sleep 2; i=$((i+1)); done; echo $n of <how many>
```

Each call waits at most about 25 seconds, so one message holds the turn for at most 10 minutes; the calls run one after another, and once every file is finished
the rest return at once. The agents' notices then arrive together with the results. Never make it one long wait instead: a call that runs longer is moved to the
background soon after an agent reports, and the turn comes back. A report counts only when it holds its `verdict:` line, since a file can exist half-written,
and the command prints a count and never a line of a report. The reports share a prefix, so `<prefix>.{g1,g2,g3}.md` names them briefly (a single one is
written out: braces around one name do not expand).

When the last call still counts too few, look at which agents have not sent their notice. None: go on to `merge`, which reports a missing report as `uncovered`.
Some still running: send the same message once more, then go on to `merge` whatever the count.

## 3. Merge — `review.mjs merge`

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-review/tools/review.mjs" merge --manifest <manifest path> --out <report> \
  --reports <every dispatched group's report> [--carried <report> …] [--fallback <n>:<model|effort> …]
```

Its stdout is the only part of the review that enters this session's context: one JSON line,
`{"verdict":…,"mode":…,"uncovered":[…],"generated":[…],"itemChecks":…,"unanchored":n,"stillOpen":n,"minor":n,`
`"minorByKind":{"bug":n,"test":n,"docs":n,"trivial":n},"minorCarried":n,"minorUntouched":n,"minorResolved":n,`
`"check":[…],"checked":n,"refuted":n,"unchecked":n,`
`"claims":[…],"claimsChecked":n,"claimsRefuted":n,"claimsUnchecked":n,"claimsOverCap":n}`, then one line per Critical/Important finding as
`<path>:<line> — <Severity>: <text>` (earlier findings still open end `(earlier)`). `generated` lists what no reviewer read because `scope` took it for
generated, one `{"path":…,"files":n}` per folder (or per minified script or source map outside one), and never changes the verdict. `itemChecks`
says whether the change was checked against the item: `done`, `none` when there is no item, or `missing` when group 1's
reviewer left no report with a verdict — which makes the verdict `incomplete` exactly as an uncovered file does, whatever `uncovered` says. `stillOpen` counts earlier Critical/Important findings only. `minor` is
every open Minor in the merged report, fresh and carried, a finding the check refuted included (as a `bug`); `minorByKind` splits it by kind;
`minorCarried` is how many of those came from earlier rounds, `minorUntouched` the part of that carried without a reviewer (their file was not re-reviewed
this round), and `minorResolved` how many earlier Minors a reviewer marked resolved or whose file this increment deleted. Minors never print a line of
their own. The verdict is `approve`, `fix` or `incomplete`; `merge` computed it, so never re-derive it from a report. `check` lists the ids of this run's
fresh Critical/Important findings that have a location — what §4b checks — and is `[]` when there are none; the three counts stay `0` until §4b's merge.
`claims` lists what §4b checks besides `check`: the ids (`C<n>`) of the clean claims the reviewers tagged `[risk]`, at most 3 per report, `[]` when there
are none. It can be non-empty on an `approve`. `claimsOverCap` counts the tagged claims past that cap, which nothing checks; the other three claim counts
stay `0` until §4b's merge.
Exit `1` (a bad argument, an unreadable manifest, a report not named `.g<n>.md`, a check file not named `.check-F<n>.md` or `.check-C<n>.md`) is named on
stderr: stop and hand it to the caller. Do not read the merged report or a group report into context — the one exception is the caller reading the `## Minor`
entries of the kinds a person chose to fix (each entry carries its `[<kind>]` tag) from the merged report.

## 4. One coverage retry

When `uncovered` is non-empty **or** `itemChecks` is `missing`, dispatch ONE `backlog-manager:backlog-reviewer` for all of it together: the same five fields
with `report path` set to `<report>` with `.md` replaced by `.retry.md`, `group` — `retry`, then the uncovered files (none, when only the item checks are
missing), `manifest path`, and the big pair's model and effort (the manifest's `config.big`, or `config.same` when its `mode` is `same`) as the Agent tool's
parameters. No earlier findings: those stayed with their groups. When `itemChecks` is `missing`, and only then, the dispatch also carries what group 1's did:
`item file path` — `<item>`, `item checks: yes`, `outcome: none` when `outcome` is `none`, and `refused calls file` when the caller set it.
A retry that comes back as launched is waited for as in §2, on its own report.
Then run `merge` again with exactly the arguments of step 3 plus `--retry <report with .retry.md>`, and `--retry-item-checks` when the retry carried
`item checks: yes` — the report does not show that it did, so a forgotten flag leaves the review `incomplete`. Its stdout replaces the first one. Still
`incomplete` after that is the result — there is no second retry; the caller says so with the uncovered files, and with the missing item checks.

`maxGroups` caps group reviewers only. This retry, and §4b's checkers, are dispatched whatever the cap says.

## 4b. Check each new finding and each clean claim

A reviewer judges its own findings, and one wrong Critical or Important costs a whole fix loop — or parks a correct item after its last one. It judges its own
clean claims too, and a wrong one about a risk path ships the defect with a note saying somebody looked. So before the verdict stands, each new finding and each
`[risk]` claim gets a second, cheaper look. Run this after the last `merge` of §3/§4 when `check` or `claims` is non-empty and the verdict is not `incomplete` —
`approve` included, since an approve is exactly the verdict a wrong clean claim hides behind. Skip it only for `incomplete`, and when both lists are empty.

Read the findings to check out of the findings file `merge` wrote beside the manifest, and the claims out of the claims file beside it — only those ids, never
the report. Skip the line whose id list is empty:

```bash
node -e 'const ids=new Set(process.argv[2].split(","));for(const f of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")))if(ids.has(f.id))console.log(JSON.stringify(f))' <manifest path>.findings.json <check ids, comma-separated>
node -e 'const ids=new Set(process.argv[2].split(","));for(const c of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")))if(ids.has(c.id))console.log(JSON.stringify(c))' <manifest path>.claims.json <claims ids, comma-separated>
```

Dispatch one `backlog-manager:backlog-finding-checker` per id, findings and claims together, **all of them in one message**, never in the background — the same
rule as §2, and wait for every one inside this turn. Dispatches that come back as launched are waited for with §2's short waits, on the check paths and with
`^check:` in place of `^verdict:`; a check still missing after them is `merge`'s `unchecked`. Each dispatch carries `worktree` — `<tree>`; `from` and `to` — the manifest's; `finding id` — the id;
`finding` — the finding as `<path>:<line> — <severity>: <text>`, exactly as `merge` printed it; `anchor` — its `anchor`, or `none`; and `check path` —
`<report>` with `.md` replaced by `.check-F<n>.md`, `F<n>` being the id. A claim's dispatch is the same with four differences: `kind: claim`, written so;
`finding id` — its `C<n>`; `finding` — the claim as `<path>:<line> — Claim: <text>`; and `check path` ending `.check-C<n>.md`. Without `kind: claim` the agent
reads the claim as a finding and its answer means the opposite. No `model` or `effort` parameters: the agent's own frontmatter fixes its model.

Then run `merge` again with exactly the last merge's arguments plus `--checks <every check path>`. A refuted finding is demoted to a `bug` Minor in the merged report
and drops out of stdout, of the findings file `--previous` reads, and of the verdict; a checker that wrote nothing readable leaves its finding confirmed and
counted `unchecked`. A refuted claim becomes a new Important finding, `refuted clean claim: <claim> — <evidence>`: it prints as a finding line, joins the
findings file, and turns an `approve` into a `fix`. A claim whose checker wrote nothing readable stands, counted in `claimsUnchecked`. A finding born this way
is not checked again. Its stdout replaces the previous one and is what §Result hands back. One check pass per review — there is no retry.

## 5. Re-review after a fix

The two gates' fix loops — `backlog-orchestrate` §7 and `backlog-execute`'s `pr`-mode §7 — re-review with the previous round's manifest instead of a fresh
partition. A standalone `/backlog-review` never does: its re-review after a fix is a fresh incremental `scope` (§1 with `mode` absent), because after an
incremental first review `--previous` would put every file of the branch outside that increment into group 1.

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/backlog-review/tools/review.mjs" scope --tree <tree> --base <base> --out <new manifest path> \
  [--item <item>] --previous <the latest manifest> <config>
```

`<the latest manifest>` is the manifest of the round just merged (each round gets its own `report`, so its own manifest beside it). `scope` keeps that
round's groups and each group's model and effort, puts any newly changed file in group 1, hands every finding the round left open to a group to re-check,
carries the round's open Minors forward from the branch's state — or, when that state is not the round's own (its `merge` was incomplete and wrote
none), the earlier Minors the round's manifest recorded (one in a file the fix touched goes to its group when that group re-runs, one the fix
deleted is dropped, every other one is carried as it was), and marks each group `rerun: true` (group 1, and every group a fix touched) or `false`.
Then §2 for the `rerun` groups only (group 1 is always one, so a `refused calls file` the caller set for this round has a reader), and §3 with the other
groups' latest reports passed as `--carried <report>` — they count for coverage, while their findings come back through the re-run groups as earlier findings —
and §4 if anything is uncovered or `itemChecks` is `missing`, and §4b.

A `maxGroups` cap does not re-cut the groups here, even when `<config>` now carries a lower one: joining kept groups would renumber them, and a `--carried`
report would then count for files its reviewer never read. The number cannot grow in a fix loop, so a review that began under a cap stays under it. The one
exception is a previous round with no groups, which has nothing to keep: this round is then partitioned afresh, under the cap.

## Result

Hand the caller the last `merge` stdout and `<report>`. What happens next — show it, offer a fix, park an item, refuse a push — is the caller's.
